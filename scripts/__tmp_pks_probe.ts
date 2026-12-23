import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness } from '../tests/helpers/app'
const h = makeHarness()
try {
  const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
  const t0 = Date.now()
  const pre = await request(h.app).post('/api/migrations/pks/preflight').set(authHeaders(owner)).send({ sourcePath: '/Users/dharmesh/Downloads/PK_DATA.ZIP' })
  console.log('preflight status', pre.status, 'ms', Date.now()-t0)
  if (pre.status !== 200) { console.log('ERROR', JSON.stringify(pre.body).slice(0,600)); process.exit(1) }
  const s = pre.body.summary
  console.log('source', {kind:s.source.kind,label:s.source.label,fp:s.source.sourceFingerprint.slice(0,16),sha:(s.source.archiveSha256||'').slice(0,16),backupDate:s.source.backupDate,latest:s.source.latestBusinessDate,entries:s.source.entriesSeen,crc:s.source.crcVerifiedEntries,ignored:s.source.ignoredFileCount,ignoredDbf:s.source.ignoredDbfTableCount})
  console.log('counts', JSON.stringify(s.counts))
  console.log('exceptionsByCode', JSON.stringify(s.exceptionsByCode))
  console.log('recon', JSON.stringify({ip:s.reconciliation.itemPartition,lp:s.reconciliation.lotPartition,q:s.reconciliation.quantity,acceptedStock:s.reconciliation.acceptedStock,eq:s.reconciliation.exactBalanceEquation,rep:s.reconciliation.repeatedBatches,silent:s.reconciliation.silentLoss}))
  console.log('balances', JSON.stringify(s.partyBalances))
  console.log('history', JSON.stringify(s.historyCoverage))
  console.log('files', s.files.map((f:any)=>`${f.dataset}:${f.rowCount}`).join(','), 'exceptions', pre.body.exceptions.length)
  const t1 = Date.now()
  const dry = await request(h.app).post('/api/migrations/pks/dry-run').set(authHeaders(owner)).send({ sourcePath: '/Users/dharmesh/Downloads/PK_DATA.ZIP' })
  console.log('dryrun status', dry.status, 'ms', Date.now()-t1)
  if (dry.status !== 200) { console.log('ERROR', JSON.stringify(dry.body).slice(0,800)); process.exit(1) }
  console.log('dryrun', JSON.stringify({migration:dry.body.migration,on03:dry.body.on03,verification:dry.body.dryRunVerification,review:dry.body.summary.review}))
  const t2 = Date.now()
  const dry2 = await request(h.app).post('/api/migrations/pks/dry-run').set(authHeaders(owner)).send({ sourcePath: '/Users/dharmesh/Downloads/PK_DATA.ZIP' })
  console.log('dryrun repeat status', dry2.status, 'ms', Date.now()-t2, 'same migration', dry2.body.migration?.id === dry.body.migration?.id, 'verification', dry2.body.dryRunVerification)
  const migs = await request(h.app).get('/api/migrations').set(authHeaders(owner))
  console.log('migration list', migs.body.total, migs.body.items?.[0] && {id:migs.body.items[0].id, preset:migs.body.items[0].presetName, status:migs.body.items[0].status, rows:migs.body.items[0].rowCount})
  const detail = await request(h.app).get('/api/migrations/'+dry.body.migration.id).set(authHeaders(owner))
  console.log('detail', detail.status, {status:detail.body.migration?.status, blocking:detail.body.blockingIssues?.length, canApprove:detail.body.canApprove, previewCounts: detail.body.preview?.counts, recKeys:detail.body.reconciliation?.rows?.length})
  if (detail.body.preview?.files) console.log('preview files', detail.body.preview.files.map((f:any)=>({dataset:f.dataset,rows:f.dataRowCount,issues:f.issueCount??f.issues?.length})))
} finally { h.close() }
