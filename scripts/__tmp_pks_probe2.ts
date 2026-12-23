import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness } from '../tests/helpers/app'
const h = makeHarness()
try {
  const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
  const pre = await request(h.app).post('/api/migrations/pks/preflight').set(authHeaders(owner)).send({ sourcePath: '/Users/dharmesh/Downloads/PK_DATA.ZIP' })
  const s = pre.body.summary
  console.log('preflight fp', s.source.sourceFingerprint.slice(0,20), 'counts', JSON.stringify(s.counts.items), JSON.stringify(s.counts.lots), JSON.stringify(s.counts.suppliers), JSON.stringify(s.counts.customers))
  console.log('files', s.files.map((f:any)=>`${f.dataset}:${f.rowCount}`).join(','), 'exceptionsByCode', JSON.stringify(s.exceptionsByCode))
  const dry = await request(h.app).post('/api/migrations/pks/dry-run').set(authHeaders(owner)).send({ sourcePath: '/Users/dharmesh/Downloads/PK_DATA.ZIP' })
  console.log('dry1', dry.status, dry.body.migration?.id, dry.body.migration?.sourceFingerprint?.slice(0,20), 'msg', JSON.stringify(dry.body.error??'').slice(0,200))
  const rows = h.db.prepare('SELECT id,preset_id,source_fingerprint,status FROM migration_runs ORDER BY created_at, id').all() as any[]
  console.log('runs after dry1', rows.map(r=>({id:r.id.slice(0,8),preset:r.preset_id,fp:r.source_fingerprint.slice(0,20),status:r.status})))
  const dry2 = await request(h.app).post('/api/migrations/pks/dry-run').set(authHeaders(owner)).send({ sourcePath: '/Users/dharmesh/Downloads/PK_DATA.ZIP' })
  console.log('dry2', dry2.status, dry2.body.migration?.id, dry2.body.migration?.sourceFingerprint?.slice(0,20))
  const rows2 = h.db.prepare('SELECT id,preset_id,source_fingerprint,status FROM migration_runs ORDER BY created_at, id').all() as any[]
  console.log('runs after dry2', rows2.length, rows2.map(r=>({id:r.id.slice(0,8),preset:r.preset_id,fp:r.source_fingerprint.slice(0,20)})))
  const detail = await request(h.app).get('/api/migrations/'+dry.body.migration.id).set(authHeaders(owner))
  const pv = detail.body.preview
  console.log('preview keys', Object.keys(pv||{}))
  for (const [ds, d] of Object.entries(pv?.datasets ?? {})) {
    const anyd = d as any
    const codes: Record<string, number> = {}
    for (const r of anyd.rows ?? []) for (const i of r.issues ?? []) codes[i.code] = (codes[i.code] ?? 0) + 1
    console.log(' dataset', ds, 'rowCount', anyd.rowCount, 'ready', anyd.ready, 'counts', JSON.stringify(anyd.counts), 'issueCodes', JSON.stringify(codes))
    if (ds === 'customers') for (const r of anyd.rows ?? []) for (const i of r.issues ?? []) console.log('  customer issue', i.code, 'matchedOn', i.details?.matchedOn, 'hasExisting', Boolean(i.details?.existingId), 'row', r.rowNo)
  }
  console.log('batchIssues', (pv?.batchIssues ?? []).map((i:any)=>i.code))
  console.log('blocking', detail.body.blockingIssues?.map((i:any)=>i.code))
  console.log('recon rows', detail.body.reconciliation?.rows?.map((r:any)=>({k:r.key,actual:r.actual,status:r.status,expected:r.expected})))
  const preflight = await request(h.app).get('/api/migrations/'+dry.body.migration.id+'/pks-preflight').set(authHeaders(owner))
  console.log('get preflight', preflight.status, 'review', preflight.body.summary?.review?.status)
} finally { h.close() }
