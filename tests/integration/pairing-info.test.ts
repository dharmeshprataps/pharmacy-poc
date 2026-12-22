import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import type { NetworkInterfaceInfo } from 'node:os'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup(options: Parameters<typeof makeHarness>[0] = {}): TestHarness {
  const h = makeHarness(options)
  cleanups.push(h.close)
  return h
}

/**
 * Deterministic interface listing. Each entry is [address, internal?].
 * (IPv6 entries are included where noted; only IPv4 is eligible for phone pairing.)
 */
function fakeInterfaces(entries: Record<string, Array<[string, boolean?]>>): () => NodeJS.Dict<NetworkInterfaceInfo[]> {
  return () => {
    const out: Record<string, NetworkInterfaceInfo[]> = {}
    for (const [name, list] of Object.entries(entries)) {
      out[name] = list.map(([address, internal]) => ({
        address,
        netmask: address.includes(':') ? 'ffff:ffff:ffff:ffff::' : '255.255.255.0',
        family: address.includes(':') ? 'IPv6' : 'IPv4',
        mac: '00:00:00:00:00:00',
        internal: Boolean(internal),
        cidr: address.includes(':') ? `${address}/64` : `${address}/24`,
        scopeid: 0,
      })) as NetworkInterfaceInfo[]
    }
    return out
  }
}

const LOOPBACK_ONLY = fakeInterfaces({ lo0: [['127.0.0.1', true]] })
const TYPICAL_PC = fakeInterfaces({
  lo0: [['127.0.0.1', true], ['::1', true]],
  en0: [
    ['192.168.1.20'],
    ['fe80::1c2a:9bff:fe00:1234'],
  ],
  utun2: [['100.110.33.72']],
  docker0: [['172.17.0.1']],
})

describe('GET /api/devices/pairing-info — host pairing address discovery', () => {
  it('warns when the server is bound to loopback only, shows the local port and detected-but-unreachable LAN adapters', async () => {
    const h = setup({ networkInterfaces: TYPICAL_PC })
    const owner = await login(h.app, ...DEMO.owner)
    const res = await request(h.app).get('/api/devices/pairing-info').set(authHeaders(owner))
    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body.bind).toMatchObject({ host: '127.0.0.1', mode: 'loopback', lanReachable: false })
    expect(res.body.bind.port).toBeGreaterThan(0)
    expect(res.body.recommended).toBeNull()
    expect(res.body.needsRestart).toBe(true)
    expect(res.body.warning).toMatch(/listening only on 127\.0\.0\.1/)
    expect(res.body.warning).not.toMatch(/192\.168\.1\.20/)
    expect(res.body.restartHint).toMatch(/PHARMACY_HOST=0\.0\.0\.0/)
    expect(res.body.restartHint).toContain(`10.0.2.2:${res.body.bind.port}`)

    // Loopback is reachable on this PC only; the phone cannot use 127.0.0.1.
    expect(res.body.loopback).toMatchObject({
      address: '127.0.0.1',
      port: res.body.bind.port,
      url: `http://127.0.0.1:${res.body.bind.port}`,
      kind: 'loopback',
      reachableForPhone: false,
      recommended: false,
    })
    // The real LAN adapter is listed but explicitly not reachable while bound to loopback.
    const lan = res.body.addresses.find((item: { address: string }) => item.address === '192.168.1.20')
    expect(lan).toMatchObject({
      kind: 'lan',
      port: res.body.bind.port,
      url: `http://192.168.1.20:${res.body.bind.port}`,
      reachableForPhone: false,
      recommended: false,
    })
  })

  it('recommends the reachable non-virtual LAN address when bound to 0.0.0.0 and filters out addresses the phone app rejects', async () => {
    const h = setup({
      listenHost: '0.0.0.0',
      listenPort: 4321,
      networkInterfaces: fakeInterfaces({
        lo0: [['127.0.0.1', true]],
        en0: [['192.168.1.20'], ['fe80::1']],
        utun2: [['100.110.33.72']],
        docker0: [['172.17.0.1']],
        wlan0: [['10.0.0.5']],
        en9: [['8.8.8.8']],
        en8: [['169.254.10.2']],
      }),
    })
    const owner = await login(h.app, ...DEMO.owner)
    const res = await request(h.app).get('/api/devices/pairing-info').set(authHeaders(owner))
    expect(res.status).toBe(200)
    expect(res.body.bind).toMatchObject({ host: '0.0.0.0', port: 4321, mode: 'lan', lanReachable: true })
    expect(res.body.recommended).toMatchObject({
      address: '192.168.1.20',
      port: 4321,
      url: 'http://192.168.1.20:4321',
      kind: 'lan',
      reachableForPhone: true,
      recommended: true,
    })
    expect(res.body.addresses[0].address).toBe('192.168.1.20')
    expect(res.body.warning).toBeNull()
    expect(res.body.needsRestart).toBe(false)

    // Reachable private addresses are listed (virtual adapters last / flagged, but still reachable).
    const byAddress = new Map<string, { address: string; reachableForPhone: boolean; recommended: boolean; virtual: boolean; note: string | null }>(
      res.body.addresses.map((item: { address: string; reachableForPhone: boolean; recommended: boolean; virtual: boolean; note: string | null }) => [item.address, item]),
    )
    expect(byAddress.get('10.0.0.5')).toMatchObject({ reachableForPhone: true, recommended: false, virtual: false })
    expect(byAddress.get('172.17.0.1')).toMatchObject({ reachableForPhone: true, virtual: true, recommended: false })
    expect(byAddress.get('172.17.0.1')?.note).toMatch(/virtual\/VPN adapter/)
    expect(byAddress.get('169.254.10.2')).toMatchObject({ reachableForPhone: true, recommended: false })
    // Public, CGNAT/VPN and IPv6 addresses are not offered to the phone (its HostClient rejects them).
    expect(byAddress.has('8.8.8.8')).toBe(false)
    expect(byAddress.has('100.110.33.72')).toBe(false)
    expect(byAddress.has('fe80::1')).toBe(false)
    // Loopback stays available for this PC / the Android emulator (10.0.2.2).
    expect(res.body.loopback).toMatchObject({ address: '127.0.0.1', port: 4321, reachableForPhone: false })
    expect(res.body.loopback.note).toContain('10.0.2.2:4321')
    expect(res.body.phoneAccepts).toMatch(/192\.168\.x\.x/)
  })

  it('is honest when no private LAN address exists or when bound to a specific address', async () => {
    // LAN-bound but the PC has only loopback (e.g. Wi-Fi is off).
    const h1 = setup({ listenHost: '0.0.0.0', listenPort: 4330, networkInterfaces: LOOPBACK_ONLY })
    const owner = await login(h1.app, ...DEMO.owner)
    const none = await request(h1.app).get('/api/devices/pairing-info').set(authHeaders(owner))
    expect(none.status).toBe(200)
    expect(none.body.recommended).toBeNull()
    expect(none.body.warning).toMatch(/no private Wi-Fi\/LAN IPv4 address/)
    expect(none.body.needsRestart).toBe(false)

    // Specific private bind: that address is the recommendation; other LAN addresses are not bound.
    const h2 = setup({
      listenHost: '10.0.0.5',
      listenPort: 4331,
      networkInterfaces: fakeInterfaces({ lo0: [['127.0.0.1', true]], en0: [['192.168.1.20']] }),
    })
    const owner2 = await login(h2.app, ...DEMO.owner)
    const specific = await request(h2.app).get('/api/devices/pairing-info').set(authHeaders(owner2))
    expect(specific.status).toBe(200)
    expect(specific.body.bind).toMatchObject({ host: '10.0.0.5', port: 4331, mode: 'specific', lanReachable: true })
    expect(specific.body.recommended).toMatchObject({ address: '10.0.0.5', port: 4331, recommended: true, reachableForPhone: true, interface: 'configured PHARMACY_HOST' })
    const other = specific.body.addresses.find((item: { address: string }) => item.address === '192.168.1.20')
    expect(other).toMatchObject({ reachableForPhone: false, recommended: false })

    // Binding a public address cannot be used by the phone app: warning, no recommendation.
    const h3 = setup({
      listenHost: '203.0.113.9',
      listenPort: 4332,
      networkInterfaces: fakeInterfaces({ lo0: [['127.0.0.1', true]], en0: [['192.168.1.20']] }),
    })
    const owner3 = await login(h3.app, ...DEMO.owner)
    const publicBind = await request(h3.app).get('/api/devices/pairing-info').set(authHeaders(owner3))
    expect(publicBind.status).toBe(200)
    expect(publicBind.body.recommended).toBeNull()
    expect(publicBind.body.warning).toMatch(/not a private LAN address/)
  })

  it('is restricted to device.manage and never exposes pairing secrets or device tokens', async () => {
    const h = setup({ listenHost: '0.0.0.0', listenPort: 4340, networkInterfaces: TYPICAL_PC })

    const anon = await request(h.app).get('/api/devices/pairing-info')
    expect(anon.status).toBe(401)

    const deniedUsers = [DEMO.cashier, DEMO.pharmacist, DEMO.accountant] as const
    for (const who of deniedUsers) {
      const [username, password] = who
      const user = await login(h.app, username, password)
      const denied = await request(h.app).get('/api/devices/pairing-info').set(authHeaders(user))
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('FORBIDDEN')
    }

    const owner = await login(h.app, ...DEMO.owner)
    const ownerRes = await request(h.app).get('/api/devices/pairing-info').set(authHeaders(owner))
    expect(ownerRes.status).toBe(200)
    const body = JSON.stringify(ownerRes.body)
    expect(body).not.toMatch(/token|qrPayload|pairing code|code_hash/i)
    expect(body).not.toContain('imageBase64')

    // Stock clerk also holds device.manage in the demo roles.
    const stock = await login(h.app, ...DEMO.stock)
    const stockRes = await request(h.app).get('/api/devices/pairing-info').set(authHeaders(stock))
    expect(stockRes.status).toBe(200)
  })
})
