/**
 * SYS-15 — offline update signing trust anchors.
 *
 * Update packages are authenticated with an Ed25519 signature whose public key
 * must be present in this compiled-in trust anchor list. There is **no**
 * unsigned/`--allow-unsigned` path: a package signed by any other key, or with
 * an unknown key id, is rejected before its payload is interpreted.
 *
 * The default anchor below is a **synthetic POC vendor key**. Its matching
 * private key lives in `tests/fixtures/updates/synthetic-vendor-private-key.pem`
 * so the demo/CI/evidence fixtures are reproducible; it is NOT a production
 * secret and must be replaced by the real vendor key (public key compiled into
 * the app; private key kept by the vendor) before any real deployment. Trust
 * anchor rotation is supported: add a new `{keyId, publicKeyPem}` entry, sign
 * new packages with the new key, and retire the old anchor when no longer
 * needed. `notBefore`/`notAfter` (ISO timestamps) optionally bound an anchor's
 * validity.
 */
export interface UpdateTrustAnchor {
  keyId: string
  publicKeyPem: string
  label: string
  notBefore?: string
  notAfter?: string
}

export const UPDATE_SIGNATURE_ALGORITHM = 'ed25519'

export const SYNTHETIC_POC_VENDOR_KEY_ID = 'poc-vendor-2026'

export const DEFAULT_UPDATE_TRUST_ANCHORS: readonly UpdateTrustAnchor[] = [
  {
    keyId: SYNTHETIC_POC_VENDOR_KEY_ID,
    label: 'Pharmacy POC synthetic vendor signing key (development/demo only — replace with the real vendor key)',
    publicKeyPem: [
      '-----BEGIN PUBLIC KEY-----',
      'MCowBQYDK2VwAyEAgarYXeQ+/FAgqfi02Ci+nSNCdUCKbs0UGNcYD6dQQQg=',
      '-----END PUBLIC KEY-----',
      '',
    ].join('\n'),
  },
]
