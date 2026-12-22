// Pure work-board logic for the pharmacy-poc conductor.
// docs/agent-ops/board.json is the durable board; it is generated from
// ISSUE_INDEX.md (issue numbers + dependency IDs, not issue bodies) and then
// carries workflow state (status, owner, taskId, PR, blockers, timestamps).

import { isPlainObject, isoNow, deepClone } from './common.mjs';

export const BOARD_SCHEMA_VERSION = 1;
export const BOARD_STATUSES = Object.freeze(['open', 'in-progress', 'in-review', 'blocked', 'done']);
export const BLOCKER_ID_RE = /^BLOCK-\d{3}$/;

export const PROJECT_SYNC = Object.freeze({
  target: 'https://github.com/users/dharmeshprataps/projects/1',
  status: 'active',
  blocker: null,
  previousBlocker: 'BLOCK-001',
  mode: 'github-project+labels+board.json',
  updated: true,
  note: 'GitHub Project V2 sync is active (gh token has project scope; BLOCK-001 resolved 2026-12-22). Issue labels + this board mirror the Project. Never claim a Project change without an actual verified write.',
});

export const DEFAULT_BLOCKERS = Object.freeze([
  {
    id: 'BLOCK-001',
    title: 'GitHub Project v2 inaccessible: gh token lacked read:project scope (RESOLVED)',
    status: 'resolved',
    scope: 'project',
    area: 'github-project-sync',
    detectedAt: '2026-12-22',
    detectedBy: 'conductor',
    resolvedAt: '2026-12-22',
    description:
      'The authenticated gh account dharmeshprataps originally had repo + workflow scopes but no read:project/project scope, so https://github.com/users/dharmeshprataps/projects/1 could not be read or updated. The user granted the project scope on 2026-12-22; the post-merge acceptance audit then read all 88 Project items and wrote Project Status via gh project item-edit.',
    evidence: [
      "Original: gh auth status scopes were 'gist', 'read:org', 'repo', 'workflow' (no read:project); gh project view/list 1 failed with missing scopes",
      'Resolved: gh auth status now includes the project scope; gh project view 1 --owner dharmeshprataps succeeds',
      'Audit write: gh project item-edit set INV-05 (#14) to Done; counts after audit: 1 Done / 61 In Progress / 26 Todo',
    ],
    impact: 'Resolved — the Project is readable and writable and is kept in step with the repo board after the post-merge audit.',
    workaround: 'No longer needed. Issue labels + docs/agent-ops/board.json remain the durable mirror.',
    resolution: 'User granted the project scope; Project sync restored and the post-merge acceptance audit updated Project Statuses (docs/agent-ops/audits/2026-12-22-post-merge.md).',
    owner: 'user',
    nextAction: 'None — Project sync is active; update Project statuses in each audit.',
    affects: [],
    affectedPrs: [],
  },
]);

export function nextBlockerId(board) {
  const ids = (board?.blockers ?? []).map((blocker) => Number(String(blocker.id).replace(/^BLOCK-/, ''))).filter(Number.isFinite);
  const next = Math.max(0, ...ids) + 1;
  return `BLOCK-${String(next).padStart(3, '0')}`;
}

// ---------------------------------------------------------------------------
// ISSUE_INDEX.md parsing
// ---------------------------------------------------------------------------

const ISSUE_CELL_RE = /^\[#(\d+)\s+([A-Z]{2,4}-\d{2})\s+(.+)\]\((\S+)\)$/;
const ISSUE_URL_RE = /\/issues\/(\d+)$/;
const PREREQ_LINK_RE = /\[([A-Z]{2,4}-\d{2})\]\((\S+?)\)/g;

export function parseIssueIndex(markdown) {
  const rows = [];
  const errors = [];
  const lines = String(markdown ?? '').split(/\r?\n/);
  for (const [lineIndex, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length !== 7 || cells[0] !== '' || cells[6] !== '') continue; // header / separator / non-table
    if (!/^\d+$/.test(cells[1])) continue;
    const where = `ISSUE_INDEX.md line ${lineIndex + 1}`;
    const order = Number(cells[1]);
    const issueMatch = ISSUE_CELL_RE.exec(cells[2]);
    if (!issueMatch) {
      errors.push(`${where}: cannot parse issue cell ${JSON.stringify(cells[2])}`);
      continue;
    }
    const issue = Number(issueMatch[1]);
    const requirementId = issueMatch[2];
    const title = issueMatch[3].trim();
    const url = issueMatch[4];
    const urlIssue = ISSUE_URL_RE.exec(url);
    if (!urlIssue || Number(urlIssue[1]) !== issue) {
      errors.push(`${where}: issue URL does not match #${issue}: ${url}`);
    }
    const priority = cells[3];
    if (!/^P[0-2]$/.test(priority)) errors.push(`${where}: unexpected priority ${JSON.stringify(priority)}`);
    const milestone = cells[4];
    if (!milestone) errors.push(`${where}: missing milestone`);

    const prereqCell = cells[5];
    const prerequisiteIds = [];
    const dependsOn = [];
    PREREQ_LINK_RE.lastIndex = 0;
    let link;
    while ((link = PREREQ_LINK_RE.exec(prereqCell)) !== null) {
      const prereqIssue = ISSUE_URL_RE.exec(link[2]);
      if (!prereqIssue) {
        errors.push(`${where}: prerequisite link has no issue number: ${link[2]}`);
        continue;
      }
      prerequisiteIds.push(link[1]);
      dependsOn.push(Number(prereqIssue[1]));
    }
    const leftover = prereqCell.replace(PREREQ_LINK_RE, '').replace(/[,\s]+/g, ' ').replace(/^[\s,]+|[\s,]+$/g, '');
    if (leftover) {
      // Free text such as "Foundation" is a note, not a dependency.
      if (/^[A-Za-z][A-Za-z0-9 /()-]*$/.test(leftover)) {
        // allowed note
      } else {
        errors.push(`${where}: cannot parse prerequisite cell remainder ${JSON.stringify(leftover)}`);
      }
    }

    rows.push({
      order,
      issue,
      requirementId,
      title,
      priority,
      milestone,
      dependsOn,
      prerequisiteIds,
      prerequisiteNote: leftover || null,
      url,
    });
  }

  if (rows.length === 0) errors.push('ISSUE_INDEX.md contained no issue rows');

  rows.sort((a, b) => a.order - b.order);

  // Structural integrity checks.
  const orders = rows.map((row) => row.order);
  if (new Set(orders).size !== orders.length) errors.push('ISSUE_INDEX.md has duplicate order numbers');
  if (orders.some((order, index) => order !== index + 1)) {
    errors.push(`ISSUE_INDEX.md order numbers must be contiguous 1..${rows.length}`);
  }
  const issueSeen = new Set();
  const reqSeen = new Map();
  const byIssue = new Map();
  for (const row of rows) {
    if (issueSeen.has(row.issue)) errors.push(`ISSUE_INDEX.md has duplicate issue #${row.issue}`);
    issueSeen.add(row.issue);
    if (reqSeen.has(row.requirementId)) errors.push(`ISSUE_INDEX.md has duplicate requirement ID ${row.requirementId}`);
    reqSeen.set(row.requirementId, row.issue);
    byIssue.set(row.issue, row);
  }

  for (const row of rows) {
    row.dependsOn = [...new Set(row.dependsOn)];
    row.prerequisiteIds = [...new Set(row.prerequisiteIds)];
    if (row.dependsOn.length !== row.prerequisiteIds.length) {
      errors.push(`#${row.issue}: prerequisite IDs and issue links count differ`);
    }
    row.prerequisiteIds.forEach((reqId, index) => {
      const linkedIssue = row.dependsOn[index];
      if (!byIssue.has(linkedIssue)) {
        errors.push(`#${row.issue}: prerequisite issue #${linkedIssue} (${reqId}) is not in ISSUE_INDEX.md`);
      } else if (byIssue.get(linkedIssue).requirementId !== reqId) {
        errors.push(`#${row.issue}: prerequisite ${reqId} links to #${linkedIssue} which is ${byIssue.get(linkedIssue).requirementId}`);
      }
    });
    for (const dep of row.dependsOn) {
      if (dep === row.issue) errors.push(`#${row.issue}: depends on itself`);
    }
  }

  // Cycle detection (DFS).
  const state = new Map();
  const hasCycleFrom = (issue, stack = []) => {
    if (state.get(issue) === 'done') return null;
    if (state.get(issue) === 'visiting') return [...stack, issue];
    state.set(issue, 'visiting');
    for (const dep of byIssue.get(issue)?.dependsOn ?? []) {
      const cycle = hasCycleFrom(dep, [...stack, issue]);
      if (cycle) return cycle;
    }
    state.set(issue, 'done');
    return null;
  };
  for (const row of rows) {
    const cycle = hasCycleFrom(row.issue);
    if (cycle) {
      errors.push(`Dependency cycle: ${cycle.map((id) => `#${id}`).join(' -> ')}`);
      break;
    }
  }

  return { rows, errors };
}

// ---------------------------------------------------------------------------
// Board construction / validation
// ---------------------------------------------------------------------------

function freshWorkflowState() {
  return {
    status: 'open',
    owner: null,
    taskId: null,
    pr: null,
    blockedBy: [],
    blockedFrom: null,
    blockedNote: null,
    startedAt: null,
    inReviewAt: null,
    completedAt: null,
    updatedAt: null,
  };
}

function preservedWorkflowState(previous) {
  const base = freshWorkflowState();
  if (!isPlainObject(previous)) return base;
  const status = BOARD_STATUSES.includes(previous.status) ? previous.status : 'open';
  return {
    status,
    owner: previous.owner ?? null,
    taskId: previous.taskId ?? null,
    pr: previous.pr ?? null,
    blockedBy: Array.isArray(previous.blockedBy) ? [...previous.blockedBy] : [],
    blockedFrom: previous.blockedFrom ?? null,
    blockedNote: previous.blockedNote ?? null,
    startedAt: previous.startedAt ?? null,
    inReviewAt: previous.inReviewAt ?? null,
    completedAt: previous.completedAt ?? null,
    updatedAt: previous.updatedAt ?? null,
  };
}

export function eligibleIssues(board) {
  const byIssue = new Map(board.issues.map((issue) => [issue.issue, issue]));
  return board.issues
    .filter((issue) => issue.status === 'open' && !issue.owner && (issue.blockedBy ?? []).length === 0)
    .filter((issue) => (issue.dependsOn ?? []).every((dep) => byIssue.get(dep)?.status === 'done'))
    .sort((a, b) => a.order - b.order);
}

export function unmetDependencies(board, issue) {
  const byIssue = new Map(board.issues.map((item) => [item.issue, item]));
  return (issue.dependsOn ?? [])
    .map((dep) => byIssue.get(dep))
    .filter((dep) => dep && dep.status !== 'done');
}

export function withNext(board) {
  return { ...board, next: eligibleIssues(board).map((issue) => issue.issue) };
}

export function buildBoard(rows, { now = isoNow(), existingBoard = null } = {}) {
  const previousById = new Map((existingBoard?.issues ?? []).map((issue) => [issue.issue, issue]));
  const issues = rows.map((row) => ({
    issue: row.issue,
    requirementId: row.requirementId,
    title: row.title,
    priority: row.priority,
    milestone: row.milestone,
    order: row.order,
    dependsOn: [...row.dependsOn],
    prerequisiteIds: [...row.prerequisiteIds],
    prerequisiteNote: row.prerequisiteNote ?? null,
    ...preservedWorkflowState(previousById.get(row.issue)),
  }));
  const board = {
    schemaVersion: BOARD_SCHEMA_VERSION,
    project: 'pharmacy-poc',
    source: 'ISSUE_INDEX.md',
    generatedAt: now,
    sourceIssueCount: issues.length,
    statusModel: {
      open: 'No status label. Not claimed; may or may not have satisfied prerequisites (eligibility is computed in `next`).',
      'in-progress': 'status:in-progress — claimed by a coder; DSH task active.',
      'in-review': 'status:in-review — PR open, reviewer/gate evidence being collected.',
      blocked: 'status:blocked — blockedBy lists active BLOCK-* ids; see board.blockers and docs/agent-ops/BLOCKERS.md.',
      done: 'status:done — PR merged, issue closed, evidence recorded.',
    },
    projectSync: existingBoard?.projectSync ? deepClone(existingBoard.projectSync) : deepClone(PROJECT_SYNC),
    mergeState: existingBoard?.mergeState ? deepClone(existingBoard.mergeState) : null,
    next: [],
    blockers: existingBoard?.blockers ? deepClone(existingBoard.blockers) : deepClone(DEFAULT_BLOCKERS),
    issues,
  };
  return withNext(board);
}

// Validate that the durable board still matches ISSUE_INDEX.md and is
// internally consistent. Returns { ok, errors }.
export function validateBoard(board, rows) {
  const errors = [];
  if (!isPlainObject(board)) return { ok: false, errors: ['board.json is not an object'] };
  if (board.schemaVersion !== BOARD_SCHEMA_VERSION) errors.push(`board.schemaVersion must be ${BOARD_SCHEMA_VERSION}`);
  if (!Array.isArray(board.issues)) return { ok: false, errors: [...errors, 'board.issues must be an array'] };
  if (!Array.isArray(board.blockers)) errors.push('board.blockers must be an array');
  if (board.issues.length !== rows.length) errors.push(`board has ${board.issues.length} issues but ISSUE_INDEX.md has ${rows.length}`);

  const rowByIssue = new Map(rows.map((row) => [row.issue, row]));
  const boardByIssue = new Map(board.issues.map((issue) => [issue.issue, issue]));
  const blockerIds = new Set((board.blockers ?? []).map((blocker) => blocker.id));

  for (const row of rows) {
    const item = boardByIssue.get(row.issue);
    if (!item) {
      errors.push(`board is missing issue #${row.issue} (${row.requirementId} latest in ISSUE_INDEX.md)`);
      continue;
    }
    for (const field of ['order', 'requirementId', 'title', 'priority', 'milestone']) {
      if (item[field] !== row[field]) errors.push(`#${row.issue}.${field} differs from ISSUE_INDEX.md`);
    }
    if (JSON.stringify(item.dependsOn) !== JSON.stringify(row.dependsOn)) errors.push(`#${row.issue}.dependsOn differs from ISSUE_INDEX.md`);
    if (JSON.stringify(item.prerequisiteIds) !== JSON.stringify(row.prerequisiteIds)) errors.push(`#${row.issue}.prerequisiteIds differs from ISSUE_INDEX.md`);
    if (!BOARD_STATUSES.includes(item.status)) errors.push(`#${row.issue} has invalid status ${JSON.stringify(item.status)}`);
    if (item.status === 'open' && item.owner) errors.push(`#${row.issue} is open but has owner ${item.owner}`);
    if (item.status !== 'open' && !item.owner && item.status !== 'blocked') errors.push(`#${row.issue} is ${item.status} without an owner`);
    for (const blocker of item.blockedBy ?? []) {
      if (!blockerIds.has(blocker)) errors.push(`#${row.issue}.blockedBy references unknown blocker ${blocker}`);
    }
    if (item.status === 'blocked' && (item.blockedBy ?? []).length === 0) errors.push(`#${row.issue} is blocked without blockedBy entries`);
    if (item.status === 'done' && !item.completedAt) errors.push(`#${row.issue} is done without completedAt`);
    for (const dep of item.dependsOn ?? []) {
      if (!boardByIssue.has(dep)) errors.push(`#${row.issue} depends on unknown issue #${dep}`);
    }
  }
  for (const item of board.issues) {
    if (!rowByIssue.has(item.issue)) errors.push(`board has issue #${item.issue} which is not in ISSUE_INDEX.md`);
  }
  const actualNext = eligibleIssues(board).map((issue) => issue.issue);
  if (JSON.stringify(board.next) !== JSON.stringify(actualNext)) {
    errors.push(`board.next is stale: expected [${actualNext.join(', ')}], found [${(board.next ?? []).join(', ')}]`);
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// State transitions. Each returns { ok, board, message } or { ok:false, errors }.
// ---------------------------------------------------------------------------

function errorResult(errors) {
  return { ok: false, errors: Array.isArray(errors) ? errors : [errors] };
}

function findIssue(board, issueNumber) {
  return board.issues.find((issue) => issue.issue === Number(issueNumber)) ?? null;
}

export function claimIssue(board, { issue, owner = 'coder', taskId = null, note = '', now = isoNow(), force = false } = {}) {
  const next = deepClone(board);
  const item = findIssue(next, issue);
  if (!item) return errorResult(`Issue #${issue} is not on the board`);

  const wasEligible = eligibleIssues(board).some((candidate) => candidate.issue === item.issue);
  if (!wasEligible && !force) {
    if (item.status === 'done') return errorResult(`Issue #${item.issue} is already done.`);
    if (item.status !== 'open') {
      return errorResult(`Issue #${item.issue} is ${item.status}${item.owner ? ` (owner: ${item.owner})` : ''}, not open. Use --force only to reassign deliberately.`);
    }
    if ((item.blockedBy ?? []).length > 0) {
      return errorResult(`Issue #${item.issue} is blocked by ${item.blockedBy.join(', ')}.`);
    }
    const unmet = unmetDependencies(board, item);
    if (unmet.length > 0) {
      return errorResult(
        `Issue #${item.issue} has unmet prerequisites: ${unmet.map((dep) => `#${dep.issue} (${dep.requirementId}, ${dep.status})`).join(', ')}. Use --force only for a deliberate hotfix.`,
      );
    }
  }
  if (item.status === 'done' && !force) return errorResult(`Issue #${item.issue} is already done.`);
  if (!owner || typeof owner !== 'string') return errorResult('--owner is required (e.g. coder or the teammate name).');

  item.status = 'in-progress';
  item.owner = owner;
  item.taskId = taskId ?? item.taskId ?? null;
  item.blockedBy = [];
  item.blockedFrom = null;
  item.blockedNote = null;
  item.startedAt = item.startedAt ?? now;
  item.updatedAt = now;

  const message = `Claimed #${item.issue} ${item.requirementId} for ${owner}${item.taskId ? ` (${item.taskId})` : ''}${note ? ` — ${note}` : ''}.`;
  return { ok: true, board: withNext(next), issue: item, message };
}

export function reviewIssue(board, { issue, pr, owner = null, now = isoNow(), force = false } = {}) {
  const next = deepClone(board);
  const item = findIssue(next, issue);
  if (!item) return errorResult(`Issue #${issue} is not on the board`);
  const prNumber = Number(pr);
  if (!Number.isInteger(prNumber) || prNumber < 1) return errorResult('--pr <number> is required for the review transition.');
  if (item.status === 'done') return errorResult(`Issue #${item.issue} is already done.`);
  if (item.status === 'blocked' && !force) return errorResult(`Issue #${item.issue} is blocked by ${item.blockedBy.join(', ')}; unblock it first.`);
  if (!['open', 'in-progress', 'in-review'].includes(item.status) && !force) {
    return errorResult(`Issue #${item.issue} is ${item.status}; cannot move it to in-review without --force.`);
  }
  item.status = 'in-review';
  item.owner = item.owner ?? owner ?? 'coder';
  item.pr = prNumber;
  item.inReviewAt = item.inReviewAt ?? now;
  item.updatedAt = now;
  return { ok: true, board: withNext(next), issue: item, message: `Issue #${item.issue} ${item.requirementId} is in review as PR #${prNumber} (head evidence still required).` };
}

export function blockIssue(board, { issue, blocker = null, title = null, note = '', scope = 'issue', now = isoNow() } = {}) {
  const next = deepClone(board);
  const item = findIssue(next, issue);
  if (!item) return errorResult(`Issue #${issue} is not on the board`);
  if (item.status === 'done') return errorResult(`Issue #${item.issue} is already done; open a new issue/blocker instead of blocking closed work.`);

  const blockerId = blocker ?? nextBlockerId(next);
  if (!BLOCKER_ID_RE.test(blockerId)) return errorResult(`Blocker id must look like BLOCK-002 (got ${JSON.stringify(blockerId)}).`);
  if (!next.blockers) next.blockers = [];
  let record = next.blockers.find((entry) => entry.id === blockerId);
  if (!record) {
    record = {
      id: blockerId,
      title: title ?? (note ? note.slice(0, 100) : `Blocker ${blockerId} affecting #${item.issue}`),
      status: 'open',
      scope: scope === 'project' ? 'project' : 'issue',
      area: null,
      detectedAt: now,
      detectedBy: 'conductor',
      description: note || title || '',
      evidence: [],
      impact: '',
      workaround: '',
      resolution: '',
      owner: null,
      nextAction: '',
      affects: [],
      affectedPrs: [],
      resolvedAt: null,
    };
    next.blockers.push(record);
  } else if (record.status === 'resolved') {
    record.status = 'open';
    record.resolvedAt = null;
  }
  if (!Array.isArray(record.affects)) record.affects = [];
  if (!record.affects.includes(item.issue)) record.affects.push(item.issue);

  if (item.status !== 'blocked') item.blockedFrom = item.status;
  item.status = 'blocked';
  item.blockedBy = [...new Set([...(item.blockedBy ?? []), blockerId])];
  item.blockedNote = note || item.blockedNote || null;
  item.updatedAt = now;

  return {
    ok: true,
    board: withNext(next),
    issue: item,
    blocker: record,
    message: `Blocked #${item.issue} ${item.requirementId} by ${blockerId}${note ? `: ${note}` : ''}.`,
  };
}

export function unblockIssue(board, { issue, blocker, note = '', now = isoNow() } = {}) {
  const next = deepClone(board);
  const item = findIssue(next, issue);
  if (!item) return errorResult(`Issue #${issue} is not on the board`);
  if (!blocker || !(item.blockedBy ?? []).includes(blocker)) {
    return errorResult(`Issue #${item.issue} is not blocked by ${blocker ?? '(missing --blocker)'}.`);
  }
  item.blockedBy = item.blockedBy.filter((id) => id !== blocker);
  const record = (next.blockers ?? []).find((entry) => entry.id === blocker);
  if (record) {
    record.affects = (record.affects ?? []).filter((number) => number !== item.issue);
    if (record.scope !== 'project' && record.affects.length === 0) {
      record.status = 'resolved';
      record.resolvedAt = now;
    }
  }
  if (item.blockedBy.length === 0) {
    const restore = ['in-progress', 'in-review'].includes(item.blockedFrom) ? item.blockedFrom : 'open';
    item.status = restore;
    if (restore === 'open') {
      item.owner = null;
      item.taskId = null;
    }
    item.blockedFrom = null;
    item.blockedNote = null;
  }
  item.updatedAt = now;
  return {
    ok: true,
    board: withNext(next),
    issue: item,
    blocker: record ?? null,
    message: `Unblocked #${item.issue} from ${blocker}${note ? `: ${note}` : ''}; status is now ${item.status}.`,
  };
}

export function completeIssue(board, { issue, pr = null, note = '', now = isoNow(), force = false } = {}) {
  const next = deepClone(board);
  const item = findIssue(next, issue);
  if (!item) return errorResult(`Issue #${issue} is not on the board`);
  if (item.status === 'done' && !force) return errorResult(`Issue #${item.issue} is already done.`);
  if (!['in-progress', 'in-review', 'done'].includes(item.status) && !force) {
    return errorResult(`Issue #${item.issue} is ${item.status}; claim it / open a PR before completing (or pass --force for an administrative close).`);
  }
  if (item.status === 'blocked' && !force) {
    return errorResult(`Issue #${item.issue} is blocked by ${item.blockedBy.join(', ')}; unblock it before completing.`);
  }
  const prNumber = pr === null || pr === undefined ? item.pr : Number(pr);
  if (prNumber !== null && (!Number.isInteger(prNumber) || prNumber < 1)) return errorResult('--pr must be a positive PR number.');
  item.status = 'done';
  item.pr = prNumber ?? null;
  item.completedAt = now;
  item.updatedAt = now;
  item.blockedBy = [];
  item.blockedFrom = null;
  item.blockedNote = null;
  return {
    ok: true,
    board: withNext(next),
    issue: item,
    message: `Completed #${item.issue} ${item.requirementId}${item.pr ? ` via PR #${item.pr}` : ''}${note ? ` — ${note}` : ''}.`,
  };
}

// Convenience for the CLI: status label that mirrors a board status.
export function statusLabel(status) {
  return status === 'open' ? null : `status:${status}`;
}
