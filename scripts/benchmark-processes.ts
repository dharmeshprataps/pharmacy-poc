/**
 * SYS-10 — OS process-tree working-set sampling for the Node server and the real Chromium browser.
 *
 * POSIX: one `ps` snapshot (pid/ppid/rss/comm) per tick, attributed by parent/child graph.
 * Windows: one PowerShell `Get-CimInstance Win32_Process` snapshot (WorkingSetSize per process).
 * The harness Node process (runner) is excluded from the app footprint; server tree + browser tree
 * are summed. This measures real OS working sets / RSS, not a synthetic number or V8 heap estimate.
 */
import { execFileSync } from 'node:child_process'
import { attributeProcessTree, type ProcessSample, type ProcessTreeMemory } from './benchmark-lib'

export interface TimedTreeSample extends ProcessTreeMemory {
  at: string
}

function listPosixProcesses(): ProcessSample[] {
  const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,comm='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 8000 })
  const samples: ProcessSample[] = []
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    samples.push({ pid: Number(match[1]), ppid: Number(match[2]), rssMb: Number(match[3]) / 1024, name: match[4].trim().slice(0, 120) })
  }
  return samples
}

function listWindowsProcesses(): ProcessSample[] {
  const command =
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name | ConvertTo-Json -Compress'
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 20000,
    windowsHide: true,
  })
  const parsed = JSON.parse(out.trim() || '[]') as
    | Array<{ ProcessId: number; ParentProcessId: number; WorkingSetSize: number; Name: string }>
    | { ProcessId: number; ParentProcessId: number; WorkingSetSize: number; Name: string }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows.map((row) => ({
    pid: Number(row.ProcessId),
    ppid: Number(row.ParentProcessId),
    rssMb: Number(row.WorkingSetSize ?? 0) / (1024 * 1024),
    name: String(row.Name ?? '').slice(0, 120),
  }))
}

export function listProcesses(): ProcessSample[] {
  try {
    return process.platform === 'win32' ? listWindowsProcesses() : listPosixProcesses()
  } catch {
    return []
  }
}

/**
 * Windows does not expose a reliable parent/child graph for Chromium renderer processes after
 * launcher hand-off, and the runner/server/browser are the only Node + Chromium processes we own
 * on a hosted Windows runner. Attribute every non-runner Node process to the server tree and every
 * Chromium-family process to the browser tree; POSIX uses the exact parent/child graph.
 */
function attributeWindows(processes: ProcessSample[], runnerPid: number, serverPid: number): ProcessTreeMemory {
  const excluded = new Set([runnerPid])
  let serverRss = 0
  let browserRss = 0
  let serverCount = 0
  let browserCount = 0
  for (const proc of processes) {
    if (excluded.has(proc.pid)) continue
    const lower = proc.name.toLowerCase()
    if (lower.includes('node')) {
      if (proc.pid === serverPid || !processes.some((p) => p.pid === serverPid)) {
        serverRss += proc.rssMb
        serverCount += 1
      }
    } else if (lower.includes('chrom') || lower.includes('msedge') || lower.includes('headless')) {
      browserRss += proc.rssMb
      browserCount += 1
    }
  }
  return {
    runnerRssMb: 0,
    serverRssMb: Math.round(serverRss * 10) / 10,
    browserRssMb: Math.round(browserRss * 10) / 10,
    appRssMb: Math.round((serverRss + browserRss) * 10) / 10,
    serverProcessCount: serverCount,
    browserProcessCount: browserCount,
  }
}

export class MemorySampler {
  private timer: NodeJS.Timeout | null = null
  private busy = false
  private phase = 'startup'
  private readonly perPhase: Record<string, TimedTreeSample[]> = {}
  private readonly intervalMs: number
  constructor(
    private readonly runnerPid: number,
    private readonly serverPid: number,
    intervalMs?: number,
  ) {
    this.intervalMs = intervalMs ?? (process.platform === 'win32' ? 450 : 100)
  }

  setPhase(phase: string): void {
    this.phase = phase
  }

  private sample(): void {
    if (this.busy) return
    this.busy = true
    try {
      const processes = listProcesses()
      if (processes.length === 0) return
      const tree =
        process.platform === 'win32'
          ? attributeWindows(processes, this.runnerPid, this.serverPid)
          : attributeProcessTree(processes, this.runnerPid, this.serverPid)
      const bucket = this.perPhase[this.phase] ?? []
      bucket.push({ ...tree, at: new Date().toISOString() })
      this.perPhase[this.phase] = bucket
    } finally {
      this.busy = false
    }
  }

  start(): void {
    if (this.timer) return
    this.sample()
    this.timer = setInterval(() => this.sample(), this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  /** Take one immediate sample, e.g. right before/after a short spike-prone request. */
  sampleNow(): void {
    this.sample()
  }

  getPerPhase(): Record<string, TimedTreeSample[]> {
    return this.perPhase
  }
}
