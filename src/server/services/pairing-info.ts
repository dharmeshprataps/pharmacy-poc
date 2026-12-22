/**
 * Host pairing info: which local address should the operator type into the
 * Android scanner app, and is that address actually reachable from the phone?
 *
 * The Android HostClient accepts only loopback / RFC1918 / link-local numeric
 * IPv4 hosts (see android HostClient.isLocalHost). This endpoint mirrors that
 * allow-list so the pairing screen never tells the operator to type an address
 * the phone will reject.
 *
 * Security: authenticated + `device.manage` only (owner / stock clerk). It
 * exposes this PC's own interface addresses to the local operator, never device
 * tokens, pairing codes or anything outside this app's local API.
 */
import { networkInterfaces as osNetworkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { assertPermission, type ServiceContext } from '../context'

export type PairingBindMode = 'loopback' | 'lan' | 'specific'

export interface PairingAddress {
  address: string
  port: number
  /** `http://<address>:<port>` (the phone accepts the host:port form too). */
  url: string
  kind: 'lan' | 'loopback'
  /** Interface name reported by the OS (or "this PC only" for loopback). */
  interface: string | null
  /** Likely a VM/VPN/container adapter — not recommended as the phone target. */
  virtual: boolean
  /** True when a phone on the same local network can currently reach this address. */
  reachableForPhone: boolean
  recommended: boolean
  note: string | null
}

export interface PairingInfo {
  bind: {
    host: string
    port: number
    mode: PairingBindMode
    /** True when the server is configured to accept connections from the LAN. */
    lanReachable: boolean
  }
  /** Reachable LAN address(es) first, then any detected-but-unreachable ones, then loopback. */
  addresses: PairingAddress[]
  recommended: PairingAddress | null
  loopback: PairingAddress
  /** True when the server is bound to loopback only and must be restarted for real-phone pairing. */
  needsRestart: boolean
  warning: string | null
  restartHint: string | null
  /** Plain-language note about which address forms the phone app accepts. */
  phoneAccepts: string
}

export interface PairingInfoOptions {
  listenHost?: string | null
  listenPort?: number | null
  /** Injectable for tests; defaults to os.networkInterfaces(). */
  interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>
}

interface DetectedAddress {
  address: string
  interface: string
  virtual: boolean
}

const VIRTUAL_INTERFACE = /^(docker|br-|veth|virbr|vmnet|vboxnet|utun|tun|tap|wg|zt|tailscale|awdl|llw|bridge)/i

/** Normalise loopback bind hosts (127.0.0.1, ::1, localhost, ::ffff:127.0.0.1). */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true
  const mapped = h.startsWith('::ffff:') ? h.slice('::ffff:'.length) : h
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped)
}

/**
 * Mirror of android HostClient.isLocalHost for IPv4: loopback, RFC1918 and
 * link-local only. Anything else (public IPs, CGNAT 100.64/10, IPv6) is not
 * accepted by the phone app and must not be recommended here.
 */
export function isPhoneReachableIpv4(address: string): boolean {
  const parts = address.trim().split('.')
  if (parts.length !== 4) return false
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false
    const value = Number(part)
    if (value < 0 || value > 255) return false
    octets.push(value)
  }
  const [a, b] = octets
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254)
}

function isPrivateLanIpv4(address: string): boolean {
  // LAN candidates exclude loopback; link-local is kept as a last resort.
  if (address.startsWith('127.')) return false
  return isPhoneReachableIpv4(address)
}

function detectLanAddresses(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): DetectedAddress[] {
  const out: DetectedAddress[] = []
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      // Node reports 'IPv4' (string) or 4 (older typings); accept both.
      const family = String(entry.family)
      if (family !== 'IPv4' && family !== '4') continue
      if (entry.internal) continue
      if (!isPrivateLanIpv4(entry.address)) continue
      if (out.some((item) => item.address === entry.address)) continue
      out.push({ address: entry.address, interface: name, virtual: VIRTUAL_INTERFACE.test(name) })
    }
  }
  // Keep the OS interface order within each class: real Wi-Fi/Ethernet first,
  // link-local last-resort next, likely virtual/VPN/container adapters last.
  // (A stable sort preserves interface enumeration order inside a class.)
  const rank = (item: DetectedAddress) => (item.virtual ? 2 : item.address.startsWith('169.254.') ? 1 : 0)
  return out.sort((a, b) => rank(a) - rank(b))
}

/**
 * Build the pairing info for this server. Pure apart from the injected
 * interfaces/env; `listenHost`/`listenPort` come from the actual server that is
 * serving the request (not from request headers, which a client controls).
 */
export function getPairingInfo(ctx: ServiceContext, options: PairingInfoOptions = {}): PairingInfo {
  assertPermission(ctx, 'device.manage')
  const rawHost = String(options.listenHost ?? '127.0.0.1').trim() || '127.0.0.1'
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '')
  const port = Number.isInteger(options.listenPort) && (options.listenPort as number) > 0 ? (options.listenPort as number) : 4310
  const loopbackBind = isLoopbackHost(host)
  const wildcard = host === '0.0.0.0' || host === '::' || host === '0:0:0:0:0:0:0:0'
  const specificBind = !loopbackBind && !wildcard
  const interfaces = options.interfaces ?? osNetworkInterfaces
  const detected = detectLanAddresses(interfaces())

  let recommendedAddress: string | null = null
  if (wildcard) {
    recommendedAddress = (detected.find((item) => !item.virtual) ?? detected[0])?.address ?? null
  } else if (specificBind && isPrivateLanIpv4(host)) {
    recommendedAddress = host
  } else if (specificBind && !detected.some((item) => item.address === host)) {
    recommendedAddress = null
  }

  const lanAddresses: PairingAddress[] = detected.map((item) => ({
    address: item.address,
    port,
    url: `http://${item.address}:${port}`,
    kind: 'lan',
    interface: item.interface,
    virtual: item.virtual,
    reachableForPhone: wildcard || (specificBind && host === item.address),
    recommended: item.address === recommendedAddress,
    note: item.virtual ? 'Looks like a virtual/VPN adapter — use only if the phone is on that network.' : null,
  }))
  // A specific bind address may not appear in the OS list (e.g. DHCP/NAT setups);
  // still show it because the operator explicitly configured it.
  if (specificBind && isPrivateLanIpv4(host) && !lanAddresses.some((item) => item.address === host)) {
    lanAddresses.unshift({
      address: host,
      port,
      url: `http://${host}:${port}`,
      kind: 'lan',
      interface: 'configured PHARMACY_HOST',
      virtual: false,
      reachableForPhone: true,
      recommended: true,
      note: null,
    })
  }
  lanAddresses.sort((a, b) => Number(b.recommended) - Number(a.recommended) || Number(a.virtual) - Number(b.virtual) || a.address.localeCompare(b.address))

  const loopback: PairingAddress = {
    address: '127.0.0.1',
    port,
    url: `http://127.0.0.1:${port}`,
    kind: 'loopback',
    interface: 'this PC only',
    virtual: false,
    reachableForPhone: false,
    recommended: false,
    note: `Works on this PC; the Android emulator reaches the host via 10.0.2.2:${port}.`,
  }
  const recommended = lanAddresses.find((item) => item.recommended) ?? null

  let warning: string | null = null
  let restartHint: string | null = null
  let needsRestart = false
  if (loopbackBind) {
    needsRestart = true
    warning =
      `This PC is listening only on ${host === 'localhost' ? 'localhost' : host}, so a phone on Wi-Fi cannot reach it yet. ` +
      (recommendedAddress ? '' : 'Connect this PC to the same Wi-Fi or hotspot as the phone. ')
    restartHint =
      'Stop Pharmacy POC and start it again with PHARMACY_HOST=0.0.0.0 (or this PC’s LAN address) to accept pairing from a real phone. ' +
      `Until then, only this PC and the Android emulator (10.0.2.2:${port}) can reach the server.`
  } else if (specificBind && recommendedAddress === null) {
    warning = `This server is bound to ${host}, which is not a private LAN address the phone app accepts. Bind 0.0.0.0 or a 192.168.x.x / 10.x.x.x / 172.16–31.x.x address instead.`
  } else if (wildcard && recommendedAddress === null) {
    warning = 'This server accepts local-network connections, but no private Wi-Fi/LAN IPv4 address was found on this PC. Connect this PC to the same Wi-Fi or hotspot as the phone, then refresh.'
  }

  return {
    bind: { host, port, mode: loopbackBind ? 'loopback' : wildcard ? 'lan' : 'specific', lanReachable: !loopbackBind },
    addresses: [...lanAddresses, loopback],
    recommended,
    loopback,
    needsRestart,
    warning,
    restartHint,
    phoneAccepts:
      'The phone app accepts a private local address only: 192.168.x.x, 10.x.x.x, 172.16–31.x.x or link-local 169.254.x.x, plus the port. It rejects public internet addresses.',
  }
}
