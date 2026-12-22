// Tests for the pure gate logic, PR policy and comment-marker parsing.
// Run: node --test scripts/agent-*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { loadConfig, REPO_ROOT } from './agent-lib/runtime.mjs';
import { formatMarker, parseMarkers, collectMarkers } from './agent-lib/markers.mjs';
import { evaluateGate, evaluatePolicy, evaluateChecks } from './agent-lib/gate-core.mjs';

const config = loadConfig();
const ACTOR = 'dharmeshprataps';
const OUTSIDER = 'mallory';
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const AT = '2026-12-22T10:00:00.000Z';
const LATER = '2026-12-22T11:00:00.000Z';
const PR = 42;
const MANIFEST_PATH = `docs/agent-ops/screens/pr-${PR}/manifest.json`;
const IMG_SHA = '1'.repeat(64);
const WORKFLOW_MAP = config.requiredCheckWorkflows;

const defaultChecks = () => [
  {
    name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI',
    startedAt: '2026-12-22T09:59:00Z', completedAt: '2026-12-22T10:00:00Z',
  },
  {
    name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy',
    startedAt: '2026-12-22T09:59:00Z', completedAt: '2026-12-22T10:00:00Z',
  },
];

function ciResult(checks) {
  return evaluateChecks(checks, ['verify', 'pr-policy'], { workflowMap: WORKFLOW_MAP });
}

function capture(over = {}) {
  return {
    ok: true,
    base: HEAD,
    head: HEAD,
    status: 'identical',
    aheadBy: 0,
    behindBy: 0,
    files: [],
    filesTruncated: false,
    ...over,
  };
}

function comment(body, { author = ACTOR, at = AT } = {}) {
  return { author, body, createdAt: at, url: `https://github.com/dharmeshprataps/pharmacy-poc/pull/${PR}#issuecomment-1` };
}

function reviewMarker(over = {}) {
  return formatMarker('review', {
    v: 1, pr: PR, head: HEAD, decision: 'approved', role: 'reviewer', at: AT, summary: 'Reviewed; no blocking findings.', ...over,
  });
}

function mergeMarker(over = {}) {
  return formatMarker('merge-approval', {
    v: 1, pr: PR, head: HEAD, decision: 'approved', role: 'conductor', at: AT, ...over,
  });
}

function archSignoff(over = {}) {
  return formatMarker('architecture-signoff', {
    v: 1, pr: PR, head: HEAD, decision: 'approved', role: 'architect', at: AT, summary: 'Architecture acceptable.', ...over,
  });
}

function archRequest(over = {}) {
  return formatMarker('architecture-request', {
    v: 1, pr: PR, head: HEAD, decision: 'requested', role: 'reviewer', at: AT, reason: 'Major data-model change.', ...over,
  });
}

function screenManifest(overrides = {}) {
  const screen = {
    id: 'counter-billing',
    title: 'Counter billing',
    route: '/billing',
    viewport: '1366x768',
    image: 'counter-billing.png',
    sha256: IMG_SHA,
    capturedAt: AT,
    ...overrides.screen,
  };
  return {
    path: MANIFEST_PATH,
    exists: true,
    error: null,
    data: {
      schemaVersion: 1,
      pr: PR,
      head: HEAD,
      generatedAt: AT,
      generator: 'scripts/agent-screens.mjs manifest',
      screens: [screen],
      ...overrides.data,
    },
    imageHashes: { [screen.image]: screen.sha256, ...overrides.imageHashes },
    capture: overrides.capture ?? capture(),
  };
}

function screenDecision(over = {}) {
  const screen = screenManifest().data.screens[0];
  return {
    id: screen.id,
    sha256: screen.sha256,
    route: screen.route,
    viewport: screen.viewport,
    decision: 'approved',
    at: AT,
    ...over,
  };
}

function screensMarker(decisions, over = {}) {
  return formatMarker('screens', {
    v: 1, pr: PR, head: HEAD, role: 'conductor', at: AT, screens: decisions, ...over,
  });
}

function makeCtx({
  pr = {}, labels = [], comments = [], checks = defaultChecks(), manifest = null, authorizedActors = [ACTOR],
} = {}) {
  return {
    repository: 'dharmeshprataps/pharmacy-poc',
    pr: {
      number: PR,
      title: 'Task: example PR title',
      body: '',
      url: 'https://github.com/dharmeshprataps/pharmacy-poc/pull/42',
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'main',
      headRefName: 'feat/example',
      headRefOid: HEAD,
      isCrossRepository: false,
      author: { login: ACTOR },
      labels,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      changedFiles: 3,
      ...pr,
    },
    commentItems: comments,
    checks,
    authorizedActors,
    manifest: manifest ?? { path: MANIFEST_PATH, exists: false, data: null, imageHashes: {} },
    config,
    warnings: [],
  };
}

// Context that satisfies every non-UI gate check at HEAD.
function approvedCtx({
  labels = [], comments = [], checks = defaultChecks(), pr = {}, manifest = null, stage = 'merge', authorizedActors = [ACTOR],
} = {}) {
  const items = [comment(reviewMarker()), ...(stage === 'merge' ? [comment(mergeMarker())] : []), ...comments];
  const baseLabels = ['review:approved', ...(stage === 'merge' ? ['merge:approved'] : []), ...labels];
  return makeCtx({ pr: { ...pr, labels: baseLabels }, comments: items, checks, manifest, authorizedActors });
}

function failedIds(result) {
  return result.failures.map((failure) => failure.id);
}

function checkById(result, id) {
  return result.checks.find((check) => check.id === id);
}

// ---------------------------------------------------------------------------
// Marker parsing
// ---------------------------------------------------------------------------

test('markers: round-trip preserves data and escapes HTML comment delimiters', () => {
  const payload = { v: 1, pr: 7, head: HEAD, at: AT, decision: 'approved', role: 'reviewer', summary: 'a --> b <!-- c <script>' };
  const marker = formatMarker('review', payload);
  assert.ok(marker.startsWith('<!-- dsh:review '));
  assert.ok(!marker.slice(0, -3).includes('-->'));
  const parsed = parseMarkers(`some text\n${marker}\nmore text`);
  assert.equal(parsed.malformed.length, 0);
  assert.equal(parsed.markers.length, 1);
  assert.deepEqual(parsed.markers[0].data, payload);
});

test('markers: multiple markers in one body, unknown kinds parsed, malformed ignored', () => {
  const body = [
    'human text',
    formatMarker('review', { v: 1, pr: PR, head: HEAD, at: AT, decision: 'approved', role: 'reviewer' }),
    '<!-- dsh:review {not json} -->',
    '<!-- dsh:future-kind {"v":1} -->',
    formatMarker('merge-approval', { v: 1, pr: PR, head: HEAD, at: AT, decision: 'approved', role: 'conductor' }),
    'trailing',
  ].join('\n');
  const parsed = parseMarkers(body);
  assert.equal(parsed.markers.length, 3);
  assert.deepEqual(parsed.markers.map((marker) => marker.kind), ['review', 'future-kind', 'merge-approval']);
  assert.equal(parsed.malformed.length, 1);
  assert.equal(parsed.malformed[0].kind, 'review');
});

test('markers: unsupported kinds and non-object payloads are rejected by formatMarker', () => {
  assert.throws(() => formatMarker('nope', { v: 1 }), /Unknown marker kind/);
  assert.throws(() => formatMarker('review', null), /plain object/);
  assert.throws(() => formatMarker('review', []), /plain object/);
  assert.throws(() => formatMarker('review', { v: 1, bad: 1n }), /serialize|JSON|BigInt/);
});

test('markers: collectMarkers assigns chronological order and author metadata', () => {
  const items = [
    { author: OUTSIDER, body: reviewMarker({ head: OLD_HEAD }), createdAt: AT, url: 'u1' },
    { author: ACTOR, body: reviewMarker({ at: LATER }), createdAt: AT, url: 'u2' },
  ];
  const { markers } = collectMarkers(items);
  assert.equal(markers.length, 2);
  assert.equal(markers[0].author, OUTSIDER);
  assert.equal(markers[0].order, 0);
  assert.equal(markers[1].order, 1);
  assert.equal(markers[1].commentUrl, 'u2');
});

// ---------------------------------------------------------------------------
// Fully-approved baseline + stage differences
// ---------------------------------------------------------------------------

test('gate: fully approved non-UI PR is eligible at merge stage', () => {
  const result = evaluateGate(approvedCtx());
  assert.equal(result.eligible, true, JSON.stringify(result.failures));
  assert.equal(result.stage, 'merge');
  assert.equal(result.head, HEAD);
  assert.ok(result.checks.every((check) => check.ok || check.skipped));
  assert.equal(checkById(result, 'architecture').skipped, true);
  assert.equal(checkById(result, 'screens').skipped, true);
});

test('gate: pre-merge stage passes without merge approval; merge stage requires it', () => {
  const pre = evaluateGate(approvedCtx({ stage: 'pre-merge' }), { stage: 'pre-merge' });
  assert.equal(pre.eligible, true, JSON.stringify(pre.failures));
  assert.equal(checkById(pre, 'merge-approval').skipped, true);

  const merge = evaluateGate(approvedCtx({ stage: 'pre-merge' }), { stage: 'merge' });
  assert.equal(merge.eligible, false);
  assert.ok(failedIds(merge).includes('merge-label'));
  assert.ok(failedIds(merge).includes('merge-approval'));
});

// ---------------------------------------------------------------------------
// Reviewer approval
// ---------------------------------------------------------------------------

test('review: missing marker fails review-marker but keeps label check diagnostic', () => {
  const ctx = approvedCtx();
  ctx.commentItems = ctx.commentItems.filter((item) => !item.body.includes('dsh:review'));
  const result = evaluateGate(ctx);
  assert.equal(result.eligible, false);
  assert.ok(failedIds(result).includes('review-marker'));
  assert.match(checkById(result, 'review-marker').detail, /No dsh:review marker/);
});

test('review: approval for an earlier head is stale and ignored', () => {
  const ctx = makeCtx({
    labels: ['review:approved', 'merge:approved'],
    comments: [comment(reviewMarker({ head: OLD_HEAD })), comment(mergeMarker({ head: OLD_HEAD }))],
  });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('review-marker'));
  assert.ok(failedIds(result).includes('merge-approval'));
  assert.match(checkById(result, 'review-marker').detail, /stale marker/i);
});

test('review: latest changes-requested at the same head overrides an earlier approval', () => {
  const ctx = approvedCtx({ comments: [comment(reviewMarker({ decision: 'changes-requested', at: LATER }))] });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('review-marker'));
  assert.match(checkById(result, 'review-marker').detail, /changes-requested/);
});

test('review: unauthorized actor marker does not count', () => {
  const ctx = makeCtx({
    labels: ['review:approved', 'merge:approved'],
    comments: [
      comment(reviewMarker(), { author: OUTSIDER }),
      comment(mergeMarker()),
    ],
  });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('review-marker'));
  assert.match(checkById(result, 'review-marker').detail, /not an authorized owner\/collaborator/);
});

test('review: wrong role and unsupported marker version are rejected', () => {
  const wrongRole = makeCtx({
    labels: ['review:approved', 'merge:approved'],
    comments: [comment(reviewMarker({ role: 'coder' })), comment(mergeMarker())],
  });
  assert.ok(failedIds(evaluateGate(wrongRole)).includes('review-marker'));

  const wrongVersion = makeCtx({
    labels: ['review:approved', 'merge:approved'],
    comments: [comment(reviewMarker({ v: 2 })), comment(mergeMarker())],
  });
  assert.ok(failedIds(evaluateGate(wrongVersion)).includes('review-marker'));
});

test('review: marker in a review body counts; missing review label fails review-label', () => {
  const withReview = makeCtx({
    labels: ['merge:approved'],
    comments: [comment(reviewMarker()), comment(mergeMarker())],
  });
  const result = evaluateGate(withReview);
  assert.equal(checkById(result, 'review-marker').ok, true);
  assert.ok(failedIds(result).includes('review-label'));
});

// ---------------------------------------------------------------------------
// Required CI checks
// ---------------------------------------------------------------------------

test('ci: both required checks from their pinned workflows must be SUCCESS on the head', () => {
  assert.equal(ciResult(defaultChecks()).ok, true);
  assert.equal(ciResult([defaultChecks()[0]]).ok, false);
  assert.equal(
    ciResult([
      defaultChecks()[0],
      { name: 'pr-policy', status: 'IN_PROGRESS', conclusion: null, workflowName: 'PR policy', startedAt: '2026-12-22T10:00:00Z' },
    ]).ok,
    false,
  );
  assert.equal(
    ciResult([
      defaultChecks()[0],
      { name: 'pr-policy', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'PR policy', completedAt: '2026-12-22T10:00:00Z' },
    ]).ok,
    false,
  );
  // A same-name check without workflow metadata is not trusted (M1).
  assert.equal(
    ciResult([
      { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ]).ok,
    false,
  );
});

test('ci: workflow-qualified names with the matching workflowName are accepted; extra checks ignored', () => {
  const checks = [
    { name: 'CI / verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI' },
    { name: 'PR policy / pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy' },
    { name: 'some optional check', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'Other workflow' },
    { name: 'Windows x64 build and test', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'Windows build and test' },
  ];
  assert.equal(ciResult(checks).ok, true);
  // A qualified-looking name does not substitute for the workflowName pin.
  assert.equal(
    ciResult([
      { name: 'CI / verify', status: 'COMPLETED', conclusion: 'SUCCESS' },
      { name: 'PR policy / pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS' },
    ]).ok,
    false,
  );
});

test('ci: spoofed same-name check from another workflow fails even when the real check is green', () => {
  // Reviewer reproduction from the PR #90 review (M1):
  // [{verify SUCCESS from "Attacker workflow"}, {verify FAILURE from "CI"}, {pr-policy SUCCESS}] must not pass.
  const spoofed = ciResult([
    { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'Attacker workflow' },
    { name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'CI' },
    { name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy' },
  ]);
  assert.equal(spoofed.ok, false);
  assert.match(spoofed.detail, /verify: ambiguous same-name check from Attacker workflow/);
  assert.match(spoofed.detail, /expected workflow "CI"/);

  // An unexpected-source success does not stand in for a missing real check either.
  const attackerOnly = ciResult([
    { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'Attacker workflow' },
    { name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy' },
  ]);
  assert.equal(attackerOnly.ok, false);
  assert.match(attackerOnly.detail, /Attacker workflow/);
});

test('ci: real GitHub rollup shapes pass (PR #94, and PR #90 duplicate pr-policy runs)', () => {
  // Shape of `gh pr view 94 --json statusCheckRollup` at head 5401b5c.
  const pr94 = [
    { __typename: 'CheckRun', name: 'auto-merge', status: 'COMPLETED', conclusion: 'SKIPPED', workflowName: 'Auto-merge (evidence gate)', startedAt: '2026-12-22T17:19:46Z', completedAt: '2026-12-22T17:19:46Z' },
    { __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI', startedAt: '2026-12-22T17:19:35Z', completedAt: '2026-12-22T17:19:54Z' },
    { __typename: 'CheckRun', name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy', startedAt: '2026-12-22T17:19:37Z', completedAt: '2026-12-22T17:19:44Z' },
    { __typename: 'CheckRun', name: 'Windows x64 build and test', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'Windows build and test', startedAt: '2026-12-22T17:19:31Z', completedAt: '2026-12-22T17:19:48Z' },
  ];
  assert.equal(ciResult(pr94).ok, true);

  // Shape of PR #90: an earlier cancelled pr-policy run followed by a newer successful one.
  const pr90 = [
    { __typename: 'CheckRun', name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI', startedAt: '2026-12-22T17:01:38Z', completedAt: '2026-12-22T17:01:54Z' },
    { __typename: 'CheckRun', name: 'pr-policy', status: 'COMPLETED', conclusion: 'CANCELLED', workflowName: 'PR policy', startedAt: '2026-12-22T17:01:38Z', completedAt: '2026-12-22T17:01:39Z' },
    { __typename: 'CheckRun', name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy', startedAt: '2026-12-22T17:01:48Z', completedAt: '2026-12-22T17:01:57Z' },
  ];
  assert.equal(ciResult(pr90).ok, true);
});

test('ci: duplicate expected-workflow runs fail closed when the latest is ambiguous; a newer run wins', () => {
  const ambiguous = ciResult([
    { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI' },
    { name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'CI' },
    { name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy' },
  ]);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.detail, /verify: ambiguous duplicate checks from workflow "CI"/);

  // An old success must not mask a newer failure or a newer pending rerun.
  const newerFailure = ciResult([
    { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI', startedAt: '2026-12-22T10:00:00Z', completedAt: '2026-12-22T10:01:00Z' },
    { name: 'verify', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'CI', startedAt: '2026-12-22T10:02:00Z', completedAt: '2026-12-22T10:03:00Z' },
    { name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy' },
  ]);
  assert.equal(newerFailure.ok, false);
  assert.match(newerFailure.detail, /verify: completed\/FAILURE/);

  const newerPending = ciResult([
    { name: 'verify', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'CI', startedAt: '2026-12-22T10:00:00Z', completedAt: '2026-12-22T10:01:00Z' },
    { name: 'verify', status: 'IN_PROGRESS', conclusion: null, workflowName: 'CI', startedAt: '2026-12-22T10:02:00Z' },
    { name: 'pr-policy', status: 'COMPLETED', conclusion: 'SUCCESS', workflowName: 'PR policy' },
  ]);
  assert.equal(newerPending.ok, false);
  assert.match(newerPending.detail, /verify: in_progress/);
});

test('gate: pending or failed CI blocks eligibility', () => {
  const pending = approvedCtx({ checks: [
    { name: 'verify', status: 'IN_PROGRESS', conclusion: null, workflowName: 'CI', startedAt: '2026-12-22T10:00:00Z' },
    { ...defaultChecks()[1] },
  ] });
  const pendingResult = evaluateGate(pending);
  assert.ok(failedIds(pendingResult).includes('ci-green'));
  assert.match(checkById(pendingResult, 'ci-green').detail, /verify: in_progress/);

  const failed = approvedCtx({ checks: [
    { ...defaultChecks()[0] },
    { name: 'pr-policy', status: 'COMPLETED', conclusion: 'FAILURE', workflowName: 'PR policy', completedAt: '2026-12-22T10:00:00Z' },
  ] });
  const failedResult = evaluateGate(failed);
  assert.ok(failedIds(failedResult).includes('ci-green'));
  assert.match(checkById(failedResult, 'ci-green').detail, /pr-policy: completed\/FAILURE/);
});

// ---------------------------------------------------------------------------
// Architecture signoff (only when reviewer requests it)
// ---------------------------------------------------------------------------

test('architecture: not requested → skipped and not required', () => {
  const result = evaluateGate(approvedCtx());
  const check = checkById(result, 'architecture');
  assert.equal(check.skipped, true);
  assert.equal(result.eligible, true);
});

test('architecture: request label without signoff blocks merge', () => {
  const ctx = approvedCtx({
    labels: ['architecture:required'],
    comments: [comment(archRequest())],
  });
  const result = evaluateGate(ctx);
  assert.equal(result.eligible, false);
  assert.ok(failedIds(result).includes('architecture-labels'));
  assert.ok(failedIds(result).includes('architecture-signoff'));
});

test('architecture: request marker alone (without label) still requires signoff', () => {
  const ctx = approvedCtx({ comments: [comment(archRequest())] });
  const result = evaluateGate(ctx);
  assert.equal(result.eligible, false);
  assert.ok(failedIds(result).includes('architecture-labels'));
  assert.ok(failedIds(result).includes('architecture-signoff'));
});

test('architecture: valid architect signoff + swapped labels passes; role reviewer signoff does not count', () => {
  const good = approvedCtx({
    labels: ['architecture:approved'],
    comments: [comment(archRequest()), comment(archSignoff())],
  });
  assert.equal(evaluateGate(good).eligible, true, JSON.stringify(evaluateGate(good).failures));

  const badRole = approvedCtx({
    labels: ['architecture:approved'],
    comments: [comment(archRequest()), comment(archSignoff({ role: 'reviewer' }))],
  });
  const result = evaluateGate(badRole);
  assert.equal(result.eligible, false);
  assert.ok(failedIds(result).includes('architecture-signoff'));
});

test('architecture: stale signoff for an earlier head does not count', () => {
  const ctx = approvedCtx({
    labels: ['architecture:approved'],
    comments: [comment(archRequest()), comment(archSignoff({ head: OLD_HEAD }))],
  });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('architecture-signoff'));
  assert.match(checkById(result, 'architecture-signoff').detail, /stale signoff/i);
});

test('architecture: architecture:required still present blocks even with a signoff', () => {
  const ctx = approvedCtx({
    labels: ['architecture:required', 'architecture:approved'],
    comments: [comment(archRequest()), comment(archSignoff())],
  });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('architecture-labels'));
});

test('architecture: architect changes-requested at the current head blocks', () => {
  const ctx = approvedCtx({
    labels: ['architecture:required'],
    comments: [comment(archRequest()), comment(archSignoff({ decision: 'changes-requested' }))],
  });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('architecture-signoff'));
});

// ---------------------------------------------------------------------------
// Screenshot manifest + per-screen approvals
// ---------------------------------------------------------------------------

function screensApprovedCtx({ screenOverrides = {}, decisions = null, manifestOverrides = {}, approvalOverrides = {}, labels = ['screens:approved'], extraComments = [] } = {}) {
  const manifest = screenManifest({ screen: screenOverrides, ...manifestOverrides });
  const entries = decisions ?? [screenDecision()];
  return approvedCtx({
    labels,
    comments: [comment(screensMarker(entries, approvalOverrides)), ...extraComments],
    manifest,
  });
}

test('screens: valid manifest + every screen approved at head passes', () => {
  const result = evaluateGate(screensApprovedCtx());
  assert.equal(result.eligible, true, JSON.stringify(result.failures));
  assert.equal(checkById(result, 'screens-manifest').ok, true);
  assert.equal(checkById(result, 'screens-approval').ok, true);
  assert.equal(checkById(result, 'screens-labels').ok, true);
});

test('screens: no manifest and no screens label → skipped', () => {
  const result = evaluateGate(approvedCtx());
  assert.equal(checkById(result, 'screens').skipped, true);
  assert.equal(result.eligible, true);
});

test('screens: screens:required label without manifest blocks', () => {
  const ctx = approvedCtx({ labels: ['screens:required'] });
  const result = evaluateGate(ctx);
  assert.equal(result.eligible, false);
  assert.ok(failedIds(result).includes('screens-manifest'));
  assert.ok(failedIds(result).includes('screens-labels'));
  assert.ok(failedIds(result).includes('screens-approval'));
});

test('screens: manifest without approval blocks; screens:approved label alone does not satisfy', () => {
  const manifest = screenManifest();
  const ctx = approvedCtx({ labels: ['screens:approved'], manifest });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('screens-approval'));
  assert.match(checkById(result, 'screens-approval').detail, /counter-billing: no conductor approval/);
});

test('screens: a rejected screen overrides an earlier approval at the same head', () => {
  const ctx = screensApprovedCtx({
    extraComments: [comment(screensMarker([screenDecision({ decision: 'rejected', at: LATER, note: 'Wrong state shown' })], { at: LATER }))],
  });
  const result = evaluateGate(ctx);
  assert.equal(result.eligible, false);
  assert.ok(failedIds(result).includes('screens-approval'));
  assert.match(checkById(result, 'screens-approval').detail, /counter-billing: rejected by conductor: Wrong state shown/);
});

test('screens: approval hash/route/viewport must match the manifest', () => {
  const hashMismatch = evaluateGate(screensApprovedCtx({ decisions: [screenDecision({ sha256: '2'.repeat(64) })] }));
  assert.ok(failedIds(hashMismatch).includes('screens-approval'));
  assert.match(checkById(hashMismatch, 'screens-approval').detail, /sha256/);

  const routeMismatch = evaluateGate(screensApprovedCtx({ decisions: [screenDecision({ route: '/other' })] }));
  assert.ok(failedIds(routeMismatch).includes('screens-approval'));

  const viewportMismatch = evaluateGate(screensApprovedCtx({ decisions: [screenDecision({ viewport: '1920x1080' })] }));
  assert.ok(failedIds(viewportMismatch).includes('screens-approval'));
});

test('screens: approval for an earlier head is stale and ignored', () => {
  const ctx = screensApprovedCtx({ approvalOverrides: { head: OLD_HEAD } });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('screens-approval'));
  assert.match(checkById(result, 'screens-approval').detail, /no conductor approval/);
});

test('screens: manifest image hash mismatch / missing image fails the manifest check', () => {
  const badHash = screenManifest({ imageHashes: { 'counter-billing.png': '9'.repeat(64) } });
  const ctx = approvedCtx({ labels: ['screens:approved'], comments: [comment(screensMarker([screenDecision()]))], manifest: badHash });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('screens-manifest'));
  assert.match(checkById(result, 'screens-manifest').detail, /sha256 mismatch/);

  const missingImage = screenManifest({ imageHashes: { 'counter-billing.png': null } });
  const ctx2 = approvedCtx({ labels: ['screens:approved'], comments: [comment(screensMarker([screenDecision()]))], manifest: missingImage });
  assert.ok(failedIds(evaluateGate(ctx2)).includes('screens-manifest'));
});

test('screens: manifest pr mismatch is invalid', () => {
  const ctx = approvedCtx({ labels: ['screens:approved'], comments: [comment(screensMarker([screenDecision()]))], manifest: screenManifest({ data: { pr: 99 } }) });
  assert.ok(failedIds(evaluateGate(ctx)).includes('screens-manifest'));
});

test('screens: capture head may be an earlier commit when only screenshot evidence changed since', () => {
  const ctx = screensApprovedCtx({
    manifestOverrides: {
      data: { head: OLD_HEAD },
      capture: capture({
        base: OLD_HEAD,
        status: 'ahead',
        aheadBy: 1,
        files: [MANIFEST_PATH, 'docs/agent-ops/screens/pr-42/counter-billing.png'],
      }),
    },
  });
  const result = evaluateGate(ctx);
  assert.equal(result.eligible, true, JSON.stringify(result.failures));
  assert.equal(checkById(result, 'screens-capture-head').ok, true);
  assert.match(checkById(result, 'screens-capture-head').detail, /ancestor of the current PR head/);
});

test('screens: UI-relevant files changed after the capture head fail screens-capture-head', () => {
  const ctx = screensApprovedCtx({
    manifestOverrides: {
      data: { head: OLD_HEAD },
      capture: capture({
        base: OLD_HEAD,
        status: 'ahead',
        aheadBy: 2,
        files: ['src/client/App.tsx', MANIFEST_PATH, 'docs/agent-ops/screens/pr-42/counter-billing.png'],
      }),
    },
  });
  const result = evaluateGate(ctx);
  assert.equal(result.eligible, false);
  assert.ok(failedIds(result).includes('screens-capture-head'));
  assert.match(checkById(result, 'screens-capture-head').detail, /src\/client\/App\.tsx/);
  assert.match(checkById(result, 'screens-capture-head').detail, /Re-capture at the current head/);
});

test('screens: capture head must be a real ancestor commit; diverged, unknown, truncated or missing compare data fails closed', () => {
  const relations = [
    capture({ base: OLD_HEAD, status: 'diverged', aheadBy: 2, behindBy: 1, files: ['src/client/App.tsx'] }),
    capture({ base: OLD_HEAD, status: 'behind', aheadBy: 0, behindBy: 2, files: [] }),
    { ok: false, base: OLD_HEAD, head: HEAD, error: 'HTTP 404: Not Found' },
    capture({ base: OLD_HEAD, status: 'ahead', aheadBy: 1, files: Array.from({ length: 300 }, (_, i) => `docs/agent-ops/screens/pr-42/f-${i}.png`), filesTruncated: true }),
  ];
  for (const relation of relations) {
    const ctx = screensApprovedCtx({ manifestOverrides: { data: { head: OLD_HEAD }, capture: relation } });
    const result = evaluateGate(ctx);
    assert.ok(failedIds(result).includes('screens-capture-head'), JSON.stringify(relation));
  }

  // No compare data at all: fail closed, never silently pass.
  const manifestWithoutCapture = screenManifest({ data: { head: OLD_HEAD } });
  delete manifestWithoutCapture.capture;
  const ctx = approvedCtx({
    labels: ['screens:approved'],
    comments: [comment(screensMarker([screenDecision()]))],
    manifest: manifestWithoutCapture,
  });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('screens-capture-head'));
  assert.match(checkById(result, 'screens-capture-head').detail, /no compare data|could not be verified/i);
});

test('screens: second manifest screen without approval blocks; approving both passes', () => {
  const twoScreens = {
    data: {
      screens: [
        screenManifest().data.screens[0],
        { ...screenManifest().data.screens[0], id: 'invoice-history', title: 'Invoice history', route: '/invoices', image: 'invoice-history.png', sha256: '3'.repeat(64) },
      ],
    },
    imageHashes: { 'counter-billing.png': IMG_SHA, 'invoice-history.png': '3'.repeat(64) },
  };
  const manifest = screenManifest(twoScreens);
  const partial = approvedCtx({
    labels: ['screens:approved'],
    comments: [comment(screensMarker([screenDecision()]))],
    manifest,
  });
  const partialResult = evaluateGate(partial);
  assert.ok(failedIds(partialResult).includes('screens-approval'));
  assert.match(checkById(partialResult, 'screens-approval').detail, /invoice-history: no conductor approval/);

  const both = approvedCtx({
    labels: ['screens:approved'],
    comments: [comment(screensMarker([
      screenDecision(),
      screenDecision({ id: 'invoice-history', sha256: '3'.repeat(64), route: '/invoices' }),
    ]))],
    manifest,
  });
  assert.equal(evaluateGate(both).eligible, true, JSON.stringify(evaluateGate(both).failures));
});

test('screens: screens:required remains / screens:approved missing fails labels', () => {
  const requiredStill = evaluateGate(screensApprovedCtx({ labels: ['screens:required'] }));
  assert.ok(failedIds(requiredStill).includes('screens-labels'));

  const noLabel = evaluateGate(screensApprovedCtx({ labels: [] }));
  assert.ok(failedIds(noLabel).includes('screens-labels'));
});

test('screens: unauthorized or wrong-role approval is ignored', () => {
  const manifest = screenManifest();
  const unauthorized = approvedCtx({
    labels: ['screens:approved'],
    comments: [comment(screensMarker([screenDecision()]), { author: OUTSIDER })],
    manifest,
  });
  assert.ok(failedIds(evaluateGate(unauthorized)).includes('screens-approval'));

  const wrongRole = approvedCtx({
    labels: ['screens:approved'],
    comments: [comment(screensMarker([screenDecision()], { role: 'reviewer' }))],
    manifest,
  });
  assert.ok(failedIds(evaluateGate(wrongRole)).includes('screens-approval'));
});

test('screens: approving a screen not in the manifest is ignored', () => {
  const manifest = screenManifest();
  const ctx = approvedCtx({
    labels: ['screens:approved'],
    comments: [comment(screensMarker([screenDecision({ id: 'not-in-manifest' })]))],
    manifest,
  });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('screens-approval'));
});

// ---------------------------------------------------------------------------
// Merge approval + PR preconditions
// ---------------------------------------------------------------------------

test('merge: label alone or marker alone is insufficient', () => {
  const labelOnly = approvedCtx();
  labelOnly.commentItems = labelOnly.commentItems.filter((item) => !item.body.includes('dsh:merge-approval'));
  const labelOnlyResult = evaluateGate(labelOnly);
  assert.ok(failedIds(labelOnlyResult).includes('merge-approval'));

  const markerOnly = approvedCtx();
  markerOnly.pr.labels = markerOnly.pr.labels.filter((label) => label !== 'merge:approved');
  const markerOnlyResult = evaluateGate(markerOnly);
  assert.ok(failedIds(markerOnlyResult).includes('merge-label'));
});

test('merge: stale merge approval at an earlier head does not count', () => {
  const ctx = approvedCtx();
  ctx.commentItems = ctx.commentItems.filter((item) => !item.body.includes('dsh:merge-approval'));
  ctx.commentItems.push(comment(mergeMarker({ head: OLD_HEAD })));
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('merge-approval'));
  assert.match(checkById(result, 'merge-approval').detail, /stale marker/);
});

test('merge: unauthorized or wrong-role merge approval does not count', () => {
  for (const [author, role] of [[OUTSIDER, 'conductor'], [ACTOR, 'reviewer']]) {
    const ctx = approvedCtx();
    ctx.commentItems = ctx.commentItems.filter((item) => !item.body.includes('dsh:merge-approval'));
    ctx.commentItems.push(comment(mergeMarker({ role }), { author }));
    const result = evaluateGate(ctx);
    assert.ok(failedIds(result).includes('merge-approval'), `expected failure for ${author}/${role}`);
  }
});

test('gate: draft, closed, conflicting, fork and wrong-base PRs are not eligible', () => {
  assert.ok(failedIds(evaluateGate(approvedCtx({ pr: { isDraft: true } }))).includes('pr-open'));
  assert.ok(failedIds(evaluateGate(approvedCtx({ pr: { state: 'CLOSED' } }))).includes('pr-open'));
  assert.ok(failedIds(evaluateGate(approvedCtx({ pr: { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' } }))).includes('mergeable'));
  assert.ok(failedIds(evaluateGate(approvedCtx({ pr: { isCrossRepository: true } }))).includes('authorized-author'));
  assert.ok(failedIds(evaluateGate(approvedCtx({ pr: { baseRefName: 'dev' } }))).includes('base-branch'));
  assert.ok(failedIds(evaluateGate(approvedCtx({ pr: { mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' } }))).includes('mergeable'));
});

test('gate: unauthorized PR author is rejected', () => {
  const ctx = approvedCtx({ pr: { author: { login: OUTSIDER } } });
  const result = evaluateGate(ctx);
  assert.ok(failedIds(result).includes('authorized-author'));
});

test('gate: a commenter with OWNER association can be added to authorized actors by the collector; plain set membership is authoritative here', () => {
  const ctx = approvedCtx({ authorizedActors: [ACTOR, 'second-reviewer'] });
  assert.equal(evaluateGate(ctx).eligible, true);
  const outsiderCtx = approvedCtx({ authorizedActors: [ACTOR] });
  outsiderCtx.commentItems = outsiderCtx.commentItems.map((item) => ({ ...item, authorAssociation: 'NONE' }));
  assert.equal(evaluateGate(outsiderCtx).eligible, true); // markers from ACTOR still valid
});

// ---------------------------------------------------------------------------
// PR policy
// ---------------------------------------------------------------------------

const goodBody = `
## Summary
Adds the gate.

## Linked issue / task
- Task: task-1
- Issue: Refs #71 (control plane only; does not close #71)

## Changes
- scripts/agent-gate.mjs

## Tests
\`\`\`text
$ node --test scripts/agent-*.test.mjs
pass 50
\`\`\`

## Screenshots / evidence
Not applicable — no user-visible UI change.

## Risks / decisions
- Procedural gate only.

## Agent checklist
- [x] Tests run
`;

function policyPr(overrides = {}) {
  return {
    number: PR,
    title: 'Agent ops: evidence gate and review workflow',
    body: goodBody,
    isDraft: false,
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: 'chore/agent-workflow',
    headRefOid: HEAD,
    changedFiles: 12,
    labels: ['type:process'],
    ...overrides,
  };
}

test('policy: a template-conforming body with a task/issue reference passes', () => {
  const result = evaluatePolicy(policyPr(), config);
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.equal(result.warnings.length, 0);
});

test('policy: missing required sections are listed', () => {
  const result = evaluatePolicy(policyPr({ body: '## Summary\nX\n\nTask: task-1\n' }), config);
  assert.equal(result.ok, false);
  const sections = result.failures.find((check) => check.id === 'body-sections');
  assert.ok(sections);
  assert.match(sections.detail, /Linked issue/);
  assert.match(sections.detail, /Tests/);
  assert.match(sections.detail, /Risks/);
});

test('policy: body must reference a DSH task or an issue', () => {
  const noRef = goodBody
    .replace('- Task: task-1', '- Task: none')
    .replace('- Issue: Refs #71 (control plane only; does not close #71)', '- Issue: none');
  assert.ok(!/#\d+/.test(noRef.replace('$ node', '')));
  const result = evaluatePolicy(policyPr({ body: noRef }), config);
  assert.ok(result.failures.some((check) => check.id === 'work-reference'));
});

test('policy: a plain issue reference with "Closes #N" is accepted', () => {
  const body = goodBody.replace('Task: task-1', 'Closes #71').replace('Refs #71 (control plane only; does not close #71)', 'Closes #71');
  assert.equal(evaluatePolicy(policyPr({ body }), config).ok, true);
});

test('policy: wrong base, main as head branch, empty body, missing type label warning', () => {
  assert.ok(evaluatePolicy(policyPr({ baseRefName: 'other' }), config).failures.some((check) => check.id === 'base-branch'));
  assert.ok(evaluatePolicy(policyPr({ headRefName: 'main' }), config).failures.some((check) => check.id === 'head-branch'));
  assert.ok(evaluatePolicy(policyPr({ body: '' }), config).failures.some((check) => check.id === 'body-sections'));
  const noType = evaluatePolicy(policyPr({ labels: [] }), config);
  assert.equal(noType.ok, true);
  assert.equal(noType.warnings.length, 1);
  assert.match(noType.warnings[0], /type:\*/);
});

// ---------------------------------------------------------------------------
// Auto-merge error recovery (trusted workflow permissions regression)
// ---------------------------------------------------------------------------

test('auto-merge: evaluation errors revoke merge:approved and comment instead of leaving a stale label', { skip: process.platform === 'win32' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-gate-eval-error-'));
  try {
    const log = path.join(tmp, 'gh-calls.log');
    const stub = [
      '#!/bin/sh',
      'printf "%s\\n" "$*" >> "$GH_STUB_LOG"',
      'case "$*" in',
      '  "pr view"*statusCheckRollup*)',
      '    echo "GraphQL: Resource not accessible by integration (repository.pullRequest.statusCheckRollup...checkSuite.workflowRun)" >&2',
      '    exit 1',
      '    ;;',
      'esac',
      'case "$*" in',
      '  *"--json labels"*)',
      '    echo \'{"labels":[{"name":"merge:approved"},{"name":"type:process"}]}\'',
      '    ;;',
      '  *"pr view"*)',
      `    echo '{"number":123,"url":"https://github.com/test/repo/pull/123","state":"OPEN","isDraft":false,"headRefOid":"${HEAD}","headRefName":"feat/x","baseRefName":"main","mergedAt":null,"mergeCommit":null,"labels":[{"name":"merge:approved"}],"title":"Example","isCrossRepository":false,"headRepositoryOwner":{"login":"test"},"changedFiles":1}'`,
      '    ;;',
      '  *"pr edit"*)',
      '    echo "https://github.com/test/repo/pull/123"',
      '    ;;',
      '  *"pr comment"*)',
      '    echo "https://github.com/test/repo/pull/123#issuecomment-1"',
      '    ;;',
      '  *)',
      '    echo "unexpected gh call: $*" >&2',
      '    exit 2',
      '    ;;',
      'esac',
      '',
    ].join('\n');
    const stubPath = path.join(tmp, 'gh');
    fs.writeFileSync(stubPath, stub, { mode: 0o755 });
    const run = spawnSync(process.execPath, [
      'scripts/agent-gate.mjs', 'auto-merge', '--pr', '123', '--event', 'labeled', '--repo', 'test/repo',
    ], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${tmp}${path.delimiter}${process.env.PATH ?? ''}`,
        GH_TOKEN: 'test-token',
        GH_STUB_LOG: log,
        GITHUB_STEP_SUMMARY: path.join(tmp, 'summary.md'),
      },
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    assert.notEqual(run.status, 0, 'evaluation error must fail the auto-merge run');
    assert.match(run.stderr, /Resource not accessible by integration/);
    assert.match(calls, /pr edit 123 --repo test\/repo --remove-label merge:approved/);
    assert.match(calls, /pr comment 123 --repo test\/repo --body/);
    assert.match(calls, /Auto-merge could not evaluate the gate/);
    assert.match(calls, /actions: read/);
    assert.ok(!/pr merge/.test(calls), 'must not attempt to merge after an evaluation error');
    assert.match(run.stderr, /evaluation failed; removed merge:approved/);
    const summary = fs.readFileSync(path.join(tmp, 'summary.md'), 'utf8');
    assert.match(summary, /Gate evaluation error/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
