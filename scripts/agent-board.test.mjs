// Tests for ISSUE_INDEX parsing, board generation/validation and conductor
// state transitions (+ CLI read/write smoke tests with --no-github).
// Run: node --test scripts/agent-*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  parseIssueIndex, buildBoard, validateBoard, eligibleIssues, withNext, claimIssue, reviewIssue,
  blockIssue, unblockIssue, completeIssue, statusLabel, nextBlockerId,
} from './agent-lib/board-core.mjs';
import { readJson, REPO_ROOT, parseArgs, loadIssueIndexMarkdown } from './agent-lib/runtime.mjs';

const INDEX = loadIssueIndexMarkdown(REPO_ROOT);
const parsed = parseIssueIndex(INDEX);
const rows = parsed.rows;
// Expected index totals are derived from the raw ISSUE_INDEX.md rows so that
// adding requirements (e.g. STK-01..03 → 91 issues) does not break these
// tests. Mirrors the parser's expected table shape with an independent regex.
const RAW_INDEX_ROWS = [...INDEX.matchAll(/^\|\s*(\d+)\s*\|\s*\[#(\d+)\s+([A-Z]{2,4}-\d{2})[^\]]*\]\([^)]*\)\s*\|\s*(P[012])\s*\|/gm)];
const EXPECTED_ISSUE_COUNT = RAW_INDEX_ROWS.length;
const EXPECTED_PRIORITY_COUNTS = RAW_INDEX_ROWS.reduce((counts, match) => {
  counts[match[4]] = (counts[match[4]] ?? 0) + 1;
  return counts;
}, { P0: 0, P1: 0, P2: 0 });
const T0 = '2026-12-22T10:00:00.000Z';
const T1 = '2026-12-22T11:00:00.000Z';
const T2 = '2026-12-22T12:00:00.000Z';
const freshBoard = () => buildBoard(rows, { now: T0 });
const issueOf = (board, number) => board.issues.find((issue) => issue.issue === number);

function row(issue, req, order, prereqCell, extra = {}) {
  return `| ${order} | [#${issue} ${req} Title ${issue}](https://github.com/o/r/issues/${issue}) | ${extra.priority ?? 'P0'} | ${extra.milestone ?? 'A — Foundation'} | ${prereqCell} |`;
}
function miniIndex(rowsLines) {
  return ['| Order | Issue | Priority | Milestone | Prerequisite issues |', '| ---: | --- | --- | --- | --- |', ...rowsLines].join('\n');
}

// ---------------------------------------------------------------------------
// ISSUE_INDEX.md parsing
// ---------------------------------------------------------------------------

test(`parse: real ISSUE_INDEX.md yields ${EXPECTED_ISSUE_COUNT} unique issues, requirement IDs and dependency order`, () => {
  assert.deepEqual(parsed.errors, []);
  assert.equal(rows.length, EXPECTED_ISSUE_COUNT);
  assert.equal(new Set(rows.map((r) => r.issue)).size, EXPECTED_ISSUE_COUNT);
  assert.equal(new Set(rows.map((r) => r.requirementId)).size, EXPECTED_ISSUE_COUNT);
  assert.deepEqual(rows.map((r) => r.order), Array.from({ length: EXPECTED_ISSUE_COUNT }, (_, index) => index + 1));
  for (const r of rows) {
    assert.ok(r.title.length > 0, `title for #${r.issue}`);
    assert.match(r.requirementId, /^[A-Z]{2,4}-\d{2}$/);
    assert.ok(['P0', 'P1', 'P2'].includes(r.priority));
    assert.ok(r.milestone.length > 0);
  }
});

test('parse: spot-check dependencies and priority counts', () => {
  const byIssue = new Map(rows.map((r) => [r.issue, r]));
  assert.deepEqual(byIssue.get(71).dependsOn, []);
  assert.equal(byIssue.get(71).prerequisiteNote, 'Foundation');
  assert.equal(byIssue.get(71).requirementId, 'SYS-01');
  assert.deepEqual(byIssue.get(1).dependsOn, [71]);
  assert.deepEqual(byIssue.get(1).prerequisiteIds, ['SYS-01']);
  assert.deepEqual(byIssue.get(4).dependsOn, [71]);
  assert.deepEqual(byIssue.get(5).dependsOn, [4, 71]);
  assert.deepEqual(byIssue.get(24).dependsOn, [10, 11, 20, 21, 23, 30, 76, 82]);
  assert.deepEqual(byIssue.get(24).prerequisiteIds, ['INV-01', 'INV-02', 'POS-03', 'POS-04', 'POS-06', 'RX-02', 'SYS-06', 'SYS-12']);
  const counts = { P0: 0, P1: 0, P2: 0 };
  for (const r of rows) counts[r.priority] += 1;
  assert.deepEqual(counts, EXPECTED_PRIORITY_COUNTS);
});

test('parse: synthetic two-row index with "Foundation" note and a linked prerequisite', () => {
  const { rows: mini, errors } = parseIssueIndex(miniIndex([
    row(1, 'SYS-01', 1, 'Foundation'),
    row(2, 'ON-01', 2, '[SYS-01](https://github.com/o/r/issues/1)'),
  ]));
  assert.deepEqual(errors, []);
  assert.deepEqual(mini[0].dependsOn, []);
  assert.equal(mini[0].prerequisiteNote, 'Foundation');
  assert.deepEqual(mini[1].dependsOn, [1]);
  assert.deepEqual(mini[1].prerequisiteIds, ['SYS-01']);
});

test('parse: unknown prerequisite, duplicate issue, self-dependency and cycles are reported', () => {
  const unknown = parseIssueIndex(miniIndex([row(1, 'SYS-01', 1, '[ON-01](https://github.com/o/r/issues/9)')]));
  assert.ok(unknown.errors.some((error) => /not in ISSUE_INDEX/.test(error)));

  const duplicate = parseIssueIndex(miniIndex([row(1, 'SYS-01', 1, 'Foundation'), row(1, 'ON-01', 2, 'Foundation')]));
  assert.ok(duplicate.errors.some((error) => /duplicate issue #1/.test(error)));

  const selfDep = parseIssueIndex(miniIndex([row(1, 'SYS-01', 1, '[SYS-01](https://github.com/o/r/issues/1)')]));
  assert.ok(selfDep.errors.some((error) => /depends on itself/.test(error)));

  const cycle = parseIssueIndex(miniIndex([
    row(1, 'SYS-01', 1, '[ON-01](https://github.com/o/r/issues/2)'),
    row(2, 'ON-01', 2, '[SYS-01](https://github.com/o/r/issues/1)'),
  ]));
  assert.ok(cycle.errors.some((error) => /Dependency cycle/.test(error)));

  const orderGap = parseIssueIndex(miniIndex([row(5, 'SYS-01', 5, 'Foundation')]));
  assert.ok(orderGap.errors.some((error) => /contiguous/.test(error)));
});

test('parse: prerequisite ID must match the linked issue requirement', () => {
  const mismatch = parseIssueIndex(miniIndex([
    row(1, 'SYS-01', 1, 'Foundation'),
    row(2, 'ON-01', 2, '[SYS-01](https://github.com/o/r/issues/2)'),
  ]));
  assert.ok(mismatch.errors.some((error) => /depends on itself|links to/.test(error)));
});

// ---------------------------------------------------------------------------
// Board generation / validation
// ---------------------------------------------------------------------------

test(`board: fresh board has all ${EXPECTED_ISSUE_COUNT} issues open, next eligible [71, 76, 79] and the resolved BLOCK-001 seed`, () => {
  const board = freshBoard();
  assert.equal(board.issues.length, EXPECTED_ISSUE_COUNT);
  assert.ok(board.issues.every((issue) => issue.status === 'open' && issue.owner === null));
  assert.deepEqual(board.next, [71, 76, 79]);
  assert.deepEqual(board.blockers.map((blocker) => blocker.id), ['BLOCK-001']);
  assert.equal(board.blockers[0].status, 'resolved');
  assert.equal(board.projectSync.status, 'active');
  assert.equal(board.projectSync.blocker, null);
  assert.equal(board.projectSync.previousBlocker, 'BLOCK-001');
  assert.equal(board.projectSync.updated, true);
  assert.match(board.projectSync.note, /Never claim a Project change without an actual verified write/);
  assert.equal(validateBoard(board, rows).ok, true, validateBoard(board, rows).errors.join('; '));
});

test('board: next eligible order is dependency-respecting by ISSUE_INDEX order', () => {
  let board = freshBoard();
  board = claimIssue(board, { issue: 71, owner: 'coder', taskId: 'task-7', now: T0 }).board;
  assert.deepEqual(board.next, [76, 79]);

  board = completeIssue(board, { issue: 71, pr: 5, now: T1 }).board;
  assert.equal(issueOf(board, 71).status, 'done');
  assert.deepEqual(board.next, [1, 4, 34, 74, 75, 76, 79]);
  assert.ok(eligibleIssues(board).every((issue) => issue.status === 'open'));
});

test('board: issue eligibility requires all prerequisites done', () => {
  const board = freshBoard();
  const one = issueOf(board, 1);
  assert.deepEqual(eligibleIssues(board).map((issue) => issue.issue), [71, 76, 79]);
  assert.ok(!eligibleIssues(board).some((issue) => issue.issue === one.issue));
});

test('board: real docs/agent-ops/board.json is in sync with ISSUE_INDEX.md and reflects the post-merge audit', () => {
  const board = readJson(path.join(REPO_ROOT, 'docs', 'agent-ops', 'board.json'));
  const validation = validateBoard(board, rows);
  assert.equal(validation.ok, true, validation.errors.join('; '));
  assert.equal(board.issues.length, EXPECTED_ISSUE_COUNT);
  const done = board.issues.filter((issue) => issue.status === 'done').map((issue) => issue.issue);
  assert.deepEqual(done, [2, 76, 30, 32, 35, 37, 40, 14], 'final post-wave audit accepted ON-02 (#2) + prior PUR-02/SYS-06/PUR-04/PUR-07/RX-02/RX-04/INV-05');
  assert.equal(issueOf(board, 14).pr, 91);
  assert.equal(issueOf(board, 2).pr, 116);
  assert.equal(issueOf(board, 35).pr, 111);
  for (const [issue, pr] of [[76, 96], [30, 96], [32, 96], [37, 95], [40, 95]]) assert.equal(issueOf(board, issue).pr, pr);
  assert.equal(board.issues.filter((issue) => issue.status === 'open').length, EXPECTED_ISSUE_COUNT - done.length - 1);
  assert.equal(issueOf(board, 145).status, 'in-progress');
  assert.equal(issueOf(board, 145).owner, 'coder-integration');
  assert.equal(issueOf(board, 145).taskId, 'task-161');
  assert.equal(issueOf(board, 82).status, 'open');
  assert.equal(issueOf(board, 82).pr, null);
  assert.equal(issueOf(board, 137).status, 'open');
  assert.equal(issueOf(board, 137).pr, null);
  assert.equal(issueOf(board, 80).status, 'open');
  assert.equal(issueOf(board, 80).owner, null);
  assert.equal(issueOf(board, 80).taskId, null);
  assert.equal(issueOf(board, 138).status, 'open');
  assert.equal(issueOf(board, 138).owner, null);
  assert.equal(issueOf(board, 138).taskId, null);
  assert.deepEqual(board.next, [71, 79]);
  assert.equal(board.blockers[0].id, 'BLOCK-001');
  assert.equal(board.blockers[0].status, 'resolved');
  assert.equal(board.projectSync.mode, 'github-project+labels+board.json');
  assert.equal(board.projectSync.status, 'active');
  assert.equal(board.projectSync.updated, true);
  assert.ok(board.blockers[0].evidence.some((line) => /read:project/.test(line)));
  assert.deepEqual(board.mergeState.merged, ['#90', '#97', '#89', '#91', '#92', '#93', '#94', '#95', '#96', '#98', '#99', '#100', '#101', '#102', '#103', '#104', '#105', '#106', '#107', '#108', '#109', '#110', '#111', '#112', '#113', '#114', '#115', '#116', '#117', '#118', '#119', '#120', '#122', '#121', '#125', '#126', '#124', '#127', '#128', '#129', '#130', '#140', '#131', '#132', '#134', '#135', '#136', '#141', '#143', '#145', '#133', '#144', '#147', '#142', '#149', '#150', '#152', '#151', '#154', '#155', '#156', '#157']);
  assert.equal(board.mergeState.mainCommit, '566f36561ea344826c6d974eb44863edacc24cd1');
  assert.equal(board.mergeState.auditSnapshot.mainCommit, '566f36561ea344826c6d974eb44863edacc24cd1');
  assert.equal(board.mergeState.previousAudit.mainCommit, '4d525ce8e77a1167a9e6b0f2c44400b1819aedce');
  assert.deepEqual(board.mergeState.inReview, []);
  assert.deepEqual(board.mergeState.notCoveredByAudit, ["#130", "#131", "#132", "#133", "#134", "#135", "#136", "#141", "#142", "#143", "#144", "#145", "#147", "#149", "#150", "#151", "#152", "#154", "#155", "#156", "#157"]);
  assert.match(board.mergeState.note, /Final post-#157 delivery-focus board fold at main 566f365/);
  assert.match(board.blockers[0].title, /RESOLVED/);
  assert.deepEqual(board.projectSync.lastAudit.done, [2, 14, 30, 32, 35, 37, 40, 76]);
  assert.deepEqual(board.projectSync.lastAudit.statusCounts, { done: 8, 'in-progress': 1, todo: 83 });
  assert.equal(board.projectSync.lastAudit.inProgress.length, 1);
  assert.deepEqual(board.projectSync.lastAudit.inProgress, [145]);
  assert.deepEqual(board.projectSync.lastAudit.todo, [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 31, 33, 34, 36, 38, 39, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 137, 138, 139]);
  assert.equal(board.projectSync.lastAudit.report, 'docs/agent-ops/audits/2026-12-23-full-wave-audit.md');
  assert.equal(board.pilotStockist.mustCount, 35);
  assert.equal(board.pilotStockist.must.length, 35);
  assert.equal(board.pilotStockist.nextCount, 9);
  assert.equal(board.pilotStockist.next.length, 9);
  assert.deepEqual(board.pilotStockist.must.slice(-3), [137, 138, 145]);
  assert.ok(board.pilotStockist.next.includes(139));
  assert.match(board.pilotStockist.nextPriority, /#79 SYS-09 installer/);
  assert.match(board.pilotStockist.nextPriority, /#80 SYS-10, #82 SYS-12, #72 SYS-02/);
  assert.deepEqual(board.fullWaveAudit.newlyDone, []);
  assert.deepEqual(board.fullWaveAudit.movedTodoToInProgress, [17, 85, 65, 59, 86, 41, 3]);
  assert.deepEqual(board.fullWaveAudit.counts, { done: 8, 'in-progress': 66, todo: 14 });
  assert.equal(board.fullWaveAudit.report, 'docs/agent-ops/audits/2026-12-23-full-wave-audit.md');
  assert.deepEqual(board.postUxAudit.newlyDone, [35]);
  assert.deepEqual(board.postUxAudit.counts, { done: 7, 'in-progress': 55, todo: 26 });
  assert.deepEqual(board.finalWaveAudit.newlyDone, [2]);
  assert.deepEqual(board.finalWaveAudit.movedTodoToInProgress, [84, 83, 73, 80]);
  assert.deepEqual(board.finalWaveAudit.counts, { done: 8, 'in-progress': 59, todo: 21 });
  assert.equal(board.finalWaveAudit.report, 'docs/agent-ops/audits/2026-12-22-final-wave-audit.md');
  assert.equal(board.ownerUxUpdate.updatedIssues.length, 17);
  assert.ok(board.ownerUxUpdate.updatedIssues.includes(72));
  assert.deepEqual(board.ownerUxUpdate.followUpTasks, [50, 51, 52, 53]);
  assert.match(board.ownerUxUpdate.decision, /partial slices/);
});

test('board: validation detects stale next, dependency drift, bad status/blocker and count mismatch', () => {
  const board = freshBoard();

  const staleNext = structuredClone(board);
  staleNext.next = [76, 79];
  assert.ok(validateBoard(staleNext, rows).errors.some((error) => /board.next is stale/.test(error)));

  const drift = structuredClone(board);
  issueOf(drift, 1).dependsOn = [];
  assert.ok(validateBoard(drift, rows).errors.some((error) => /#1.dependsOn differs/.test(error)));

  const badStatus = structuredClone(board);
  issueOf(badStatus, 71).status = 'banana';
  assert.ok(validateBoard(badStatus, rows).errors.some((error) => /invalid status/.test(error)));

  const badBlocker = structuredClone(board);
  issueOf(badBlocker, 71).status = 'blocked';
  issueOf(badBlocker, 71).blockedBy = ['BLOCK-999'];
  assert.ok(validateBoard(badBlocker, rows).errors.some((error) => /unknown blocker BLOCK-999/.test(error)));

  const missing = structuredClone(board);
  missing.issues.pop();
  assert.ok(validateBoard(missing, rows).errors.some((error) => new RegExp(`board has ${EXPECTED_ISSUE_COUNT - 1} issues`).test(error)));
});

test('board: refresh preserves workflow state while updating index fields and blockers', () => {
  let board = freshBoard();
  board = claimIssue(board, { issue: 71, owner: 'coder', taskId: 'task-7', now: T0 }).board;
  board = blockIssue(board, { issue: 71, blocker: 'BLOCK-002', note: 'waiting on hardware', now: T1 }).board;
  const refreshed = buildBoard(rows, { now: T2, existingBoard: board });
  const item = issueOf(refreshed, 71);
  assert.equal(item.status, 'blocked');
  assert.equal(item.owner, 'coder');
  assert.equal(item.taskId, 'task-7');
  assert.deepEqual(item.blockedBy, ['BLOCK-002']);
  assert.equal(item.startedAt, T0);
  assert.ok(refreshed.blockers.some((blocker) => blocker.id === 'BLOCK-002' && blocker.status === 'open'));
  assert.ok(refreshed.blockers.some((blocker) => blocker.id === 'BLOCK-001'));
  assert.equal(validateBoard(refreshed, rows).ok, true);
});

// ---------------------------------------------------------------------------
// claim / review / block / unblock / complete
// ---------------------------------------------------------------------------

test('claim: eligible issue is claimed with owner, task, timestamp and labels', () => {
  const result = claimIssue(freshBoard(), { issue: 71, owner: 'coder', taskId: 'task-7', note: 'first', now: T0 });
  assert.equal(result.ok, true);
  assert.equal(result.issue.status, 'in-progress');
  assert.equal(result.issue.owner, 'coder');
  assert.equal(result.issue.taskId, 'task-7');
  assert.equal(result.issue.startedAt, T0);
  assert.equal(result.issue.updatedAt, T0);
  assert.deepEqual(result.board.next, [76, 79]);
  assert.equal(validateBoard(result.board, rows).ok, true);
  assert.equal(statusLabel(result.issue.status), 'status:in-progress');
  assert.equal(statusLabel('open'), null);
});

test('claim: unmet prerequisites block unless --force; unknown/done issues rejected', () => {
  const board = freshBoard();
  const unmet = claimIssue(board, { issue: 1, owner: 'coder', now: T0 });
  assert.equal(unmet.ok, false);
  assert.match(unmet.errors[0], /unmet prerequisites: #71 \(SYS-01, open\)/);

  const forced = claimIssue(board, { issue: 1, owner: 'coder', now: T0, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.issue.status, 'in-progress');

  assert.equal(claimIssue(board, { issue: 999, owner: 'coder', now: T0 }).ok, false);
  const done = completeIssue(board, { issue: 71, pr: 5, now: T1, force: true }).board;
  assert.equal(claimIssue(done, { issue: 71, owner: 'coder', now: T2 }).ok, false);
});

test('claim: an already in-progress issue cannot be claimed again without force', () => {
  const board = claimIssue(freshBoard(), { issue: 71, owner: 'coder', now: T0 }).board;
  const again = claimIssue(board, { issue: 71, owner: 'coder-2', now: T1 });
  assert.equal(again.ok, false);
  assert.match(again.errors[0], /is in-progress/);
  const forced = claimIssue(board, { issue: 71, owner: 'coder-2', now: T1, force: true });
  assert.equal(forced.ok, true);
  assert.equal(forced.issue.owner, 'coder-2');
});

test('review: moves claimed issue to in-review and links the PR; from open gives an owner', () => {
  let board = claimIssue(freshBoard(), { issue: 71, owner: 'coder', now: T0 }).board;
  const reviewed = reviewIssue(board, { issue: 71, pr: 12, now: T1 });
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.issue.status, 'in-review');
  assert.equal(reviewed.issue.pr, 12);
  assert.equal(reviewed.issue.owner, 'coder');
  assert.equal(reviewed.issue.inReviewAt, T1);
  assert.equal(validateBoard(reviewed.board, rows).ok, true);

  const fromOpen = reviewIssue(freshBoard(), { issue: 76, pr: 13, now: T0 });
  assert.equal(fromOpen.ok, true);
  assert.equal(fromOpen.issue.owner, 'coder');
  assert.equal(reviewIssue(board, { issue: 71, pr: 'nope', now: T1 }).ok, false);
});

test('block: sets blocked state, records a new blocker and removes the issue from next', () => {
  const result = blockIssue(freshBoard(), {
    issue: 76, blocker: 'BLOCK-002', title: 'SDK unavailable', note: 'Android SDK download blocked', now: T0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.issue.status, 'blocked');
  assert.deepEqual(result.issue.blockedBy, ['BLOCK-002']);
  assert.equal(result.issue.blockedFrom, 'open');
  assert.equal(result.blocker.status, 'open');
  assert.deepEqual(result.blocker.affects, [76]);
  assert.deepEqual(result.board.next, [71, 79]);
  assert.equal(validateBoard(result.board, rows).ok, true);
  assert.equal(nextBlockerId(result.board), 'BLOCK-003');
});

test('block: auto-allocates the next BLOCK id when omitted; validates ids and requires a reason', () => {
  const auto = blockIssue(freshBoard(), { issue: 76, note: 'waiting on an external decision', now: T0 });
  assert.equal(auto.ok, true);
  assert.equal(auto.blocker.id, 'BLOCK-002');
  assert.ok(auto.blocker.title.length > 0);

  const bad = blockIssue(freshBoard(), { issue: 76, blocker: 'bad', note: 'x', now: T0 });
  assert.equal(bad.ok, false);
  assert.match(bad.errors[0], /BLOCK-002/);

  const done = completeIssue(freshBoard(), { issue: 71, pr: 5, now: T1, force: true }).board;
  assert.equal(blockIssue(done, { issue: 71, note: 'x', now: T2 }).ok, false);
});

test('block/unblock: in-progress state and owner are restored; project blocker stays open', () => {
  let board = claimIssue(freshBoard(), { issue: 71, owner: 'coder', taskId: 'task-7', now: T0 }).board;
  board = blockIssue(board, { issue: 71, blocker: 'BLOCK-002', note: 'waiting', now: T1 }).board;
  assert.equal(issueOf(board, 71).status, 'blocked');
  assert.equal(issueOf(board, 71).owner, 'coder');
  assert.deepEqual(board.next, [76, 79]);

  const unblocked = unblockIssue(board, { issue: 71, blocker: 'BLOCK-002', note: 'resolved', now: T2 });
  assert.equal(unblocked.ok, true);
  assert.equal(unblocked.issue.status, 'in-progress');
  assert.equal(unblocked.issue.owner, 'coder');
  assert.deepEqual(unblocked.issue.blockedBy, []);
  assert.equal(unblocked.blocker.status, 'resolved');
  assert.deepEqual(unblocked.blocker.affects, []);
  assert.deepEqual(unblocked.board.next, [76, 79]);
  assert.equal(validateBoard(unblocked.board, rows).ok, true);

  const blockedByProject = blockIssue(freshBoard(), { issue: 76, blocker: 'BLOCK-001', note: 'project scope', now: T0 });
  assert.equal(blockedByProject.ok, true);
  const projectUnblocked = unblockIssue(blockedByProject.board, { issue: 76, blocker: 'BLOCK-001', now: T1 });
  assert.equal(projectUnblocked.ok, true);
  assert.equal(projectUnblocked.blocker.status, 'open', 'project-wide blockers are not auto-resolved by unblocking one issue');
  assert.equal(projectUnblocked.issue.status, 'open');

  assert.equal(unblockIssue(freshBoard(), { issue: 76, blocker: 'BLOCK-002', now: T0 }).ok, false);
});

test('complete: only after claim/review (or force); records PR, timestamp and closes out blockedBy', () => {
  let board = claimIssue(freshBoard(), { issue: 71, owner: 'coder', now: T0 }).board;
  assert.equal(completeIssue(freshBoard(), { issue: 71, pr: 5, now: T1 }).ok, false);
  board = reviewIssue(board, { issue: 71, pr: 5, now: T1 }).board;
  const completed = completeIssue(board, { issue: 71, pr: 5, note: 'merged', now: T2 });
  assert.equal(completed.ok, true);
  assert.equal(completed.issue.status, 'done');
  assert.equal(completed.issue.pr, 5);
  assert.equal(completed.issue.completedAt, T2);
  assert.equal(validateBoard(completed.board, rows).ok, true);
  assert.equal(completeIssue(completed.board, { issue: 71, pr: 5, now: T2 }).ok, false);

  assert.equal(completeIssue(freshBoard(), { issue: 76, now: T0, force: true }).ok, true);
  const blocked = blockIssue(freshBoard(), { issue: 76, note: 'x', now: T0 }).board;
  assert.equal(completeIssue(blocked, { issue: 76, pr: 5, now: T1 }).ok, false);
});

// ---------------------------------------------------------------------------
// CLI smoke tests (offline: --no-github + temp board file)
// ---------------------------------------------------------------------------

function runBoard(args) {
  return execFileSync(process.execPath, ['scripts/agent-board.mjs', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('CLI: next --json and sync --check work read-only against the real board', () => {
  const next = JSON.parse(runBoard(['next', '--json']));
  assert.deepEqual(next.next.map((entry) => entry.issue), [71, 79]);
  assert.equal(next.recommended, 71);
  assert.equal(next.boardNextStale, false);

  const check = runBoard(['sync', '--check']);
  assert.match(check, new RegExp(`Board OK: ${EXPECTED_ISSUE_COUNT} issues`));
});

test('CLI: claim → review → complete → block → unblock on a temp board with --no-github', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const boardPath = path.join(dir, 'board.json');
  fs.copyFileSync(path.join(REPO_ROOT, 'docs', 'agent-ops', 'board.json'), boardPath);

  const claimed = runBoard(['claim', '--issue', '71', '--owner', 'coder', '--task', 'task-7', '--note', 'first round', '--board', boardPath, '--no-github']);
  assert.match(claimed, /Claimed #71 SYS-01 for coder \(task-7\)/);
  let board = readJson(boardPath);
  assert.equal(issueOf(board, 71).status, 'in-progress');
  assert.equal(issueOf(board, 71).taskId, 'task-7');
  assert.deepEqual(board.next, [79]);

  const reviewed = runBoard(['review', '--issue', '71', '--pr', '12', '--board', boardPath, '--no-github']);
  assert.match(reviewed, /in review as PR #12/);
  board = readJson(boardPath);
  assert.equal(issueOf(board, 71).status, 'in-review');

  const completed = runBoard(['complete', '--issue', '71', '--pr', '12', '--note', 'merged', '--board', boardPath, '--no-github']);
  assert.match(completed, /Completed #71 SYS-01 via PR #12/);
  board = readJson(boardPath);
  assert.equal(issueOf(board, 71).status, 'done');
  assert.deepEqual(board.next, [1, 4, 34, 74, 75, 79]);

  const blocked = runBoard(['block', '--issue', '79', '--note', 'waiting on scanner hardware', '--board', boardPath, '--no-github']);
  assert.match(blocked, /BLOCK-002/);
  board = readJson(boardPath);
  assert.equal(issueOf(board, 79).status, 'blocked');
  assert.deepEqual(board.next, [1, 4, 34, 74, 75]);

  const unblocked = runBoard(['unblock', '--issue', '79', '--blocker', 'BLOCK-002', '--note', 'hardware arrived', '--board', boardPath, '--no-github']);
  assert.match(unblocked, /status is now open/);
  board = readJson(boardPath);
  assert.equal(issueOf(board, 79).status, 'open');
  assert.equal(board.blockers.find((blocker) => blocker.id === 'BLOCK-002').status, 'resolved');
  assert.equal(validateBoard(board, rows).ok, true);
});

test('CLI: claim refuses an unmet dependency and exits non-zero (no board mutation)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const boardPath = path.join(dir, 'board.json');
  fs.copyFileSync(path.join(REPO_ROOT, 'docs', 'agent-ops', 'board.json'), boardPath);
  let error;
  try {
    runBoard(['claim', '--issue', '1', '--owner', 'coder', '--board', boardPath, '--no-github']);
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'expected non-zero exit');
  assert.match(String(error.stderr), /unmet prerequisites/);
  const board = readJson(boardPath);
  assert.equal(issueOf(board, 1).status, 'open');
});

// ---------------------------------------------------------------------------
// parseArgs helper used by all CLIs
// ---------------------------------------------------------------------------

test('parseArgs: flags, values, repeated list flags, comma lists and positionals', () => {
  const args = parseArgs(['claim', '--issue', '71', '--owner=coder', '--force', '--screen', 'a,b', '--screen', 'c', '--no-github']);
  assert.deepEqual(args._, ['claim']);
  assert.equal(args.issue, '71');
  assert.equal(args.owner, 'coder');
  assert.equal(args.force, true);
  assert.deepEqual(args.screen, ['a', 'b', 'c']);
  assert.equal(args['no-github'], true);
  assert.equal(args.missing, undefined);
});
