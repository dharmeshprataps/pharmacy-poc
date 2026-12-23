// Repository-level invariants for the agent operating system deliverables:
// required files, docs links, workflow safeguards, templates and role docs.
// Run: node --test scripts/agent-*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { REPO_ROOT, loadConfig, loadTaxonomy } from './agent-lib/runtime.mjs';
import { flattenTaxonomy } from './agent-lib/labels-core.mjs';

const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(REPO_ROOT, rel));
const config = loadConfig();
const taxonomy = loadTaxonomy();

const REQUIRED_FILES = [
  'AGENTS.md',
  'docs/agent-ops/README.md',
  'docs/agent-ops/ROLES.md',
  'docs/agent-ops/LOOP.md',
  'docs/agent-ops/GITHUB-WORKFLOW.md',
  'docs/agent-ops/SCREEN-APPROVAL.md',
  'docs/agent-ops/LABELS.md',
  'docs/agent-ops/BLOCKERS.md',
  'docs/agent-ops/board.json',
  'docs/agent-ops/config.json',
  'docs/agent-ops/labels.json',
  'docs/agent-ops/screens/registry.json',
  'docs/agent-ops/screens/schema/manifest.schema.json',
  'docs/agent-ops/screens/schema/approval.schema.json',
  'docs/agent-ops/screens/schema/registry.schema.json',
  'docs/agent-ops/screens/example/README.md',
  'docs/agent-ops/screens/example/manifest.json',
  'docs/agent-ops/screens/example/approval.json',
  'docs/agent-ops/screens/example/screens.json',
  'docs/agent-ops/screens/example/counter-billing.png',
  '.agents/README.md',
  '.agents/conductor.md',
  '.agents/coder.md',
  '.agents/reviewer.md',
  '.agents/architect.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/ISSUE_TEMPLATE/incident-blocker.yml',
  '.github/ISSUE_TEMPLATE/config.yml',
  '.github/workflows/ci.yml',
  '.github/workflows/pr-policy.yml',
  '.github/workflows/auto-merge.yml',
  'scripts/agent-gate.mjs',
  'scripts/agent-review.mjs',
  'scripts/agent-screens.mjs',
  'scripts/agent-board.mjs',
  'scripts/agent-labels.mjs',
];

test('repo: every required agent-ops file exists', () => {
  for (const rel of REQUIRED_FILES) assert.ok(exists(rel), `missing ${rel}`);
});

test('repo: JSON artifacts parse and the screenshot registry starts empty', () => {
  for (const rel of [
    'docs/agent-ops/board.json', 'docs/agent-ops/config.json', 'docs/agent-ops/labels.json',
    'docs/agent-ops/screens/registry.json', 'docs/agent-ops/screens/example/manifest.json',
    'docs/agent-ops/screens/example/approval.json', 'docs/agent-ops/screens/example/screens.json',
    'docs/agent-ops/screens/schema/manifest.schema.json',
    'docs/agent-ops/screens/schema/approval.schema.json',
    'docs/agent-ops/screens/schema/registry.schema.json',
  ]) {
    assert.doesNotThrow(() => JSON.parse(read(rel)), rel);
  }
  const registry = JSON.parse(read('docs/agent-ops/screens/registry.json'));
  assert.equal(registry.schemaVersion, 1);
  assert.equal(registry.updatedAt, null);
  assert.deepEqual(registry.entries, []);
});

// ---------------------------------------------------------------------------
// Docs content requirements from the conductor brief
// ---------------------------------------------------------------------------

test('ROLES.md: four roles, exact DSH invocation settings and spawn boundaries', () => {
  const doc = read('docs/agent-ops/ROLES.md');
  for (const role of ['conductor', 'coder', 'reviewer', 'architect']) {
    assert.ok(new RegExp(`\\b${role}\\b`, 'i').test(doc), `ROLES.md missing ${role}`);
  }
  for (const needle of ['deepseek-account', 'deepseek-flash', 'reasoning_effort', 'V4.1-Flash', 'high', 'low', 'team_task_', 'architect']) {
    assert.ok(doc.includes(needle), `ROLES.md missing ${needle}`);
  }
  assert.match(doc, /only (be )?woken|only when|only on/i);
});

test('LOOP.md: references the board CLI, shared task tools, gate, screenshots and blockers', () => {
  const doc = read('docs/agent-ops/LOOP.md');
  for (const needle of [
    'agent-board.mjs', 'agent-review.mjs', 'agent-screens.mjs', 'agent-gate.mjs',
    'team_task_get', 'team_task_create', 'team_task_update', 'send_message',
    'screens:required', 'merge:approved', 'BLOCK-001', 'deepseek-account', 'deepseek-flash', 'reasoning_effort',
  ]) {
    assert.ok(doc.includes(needle), `LOOP.md missing ${needle}`);
  }
});

test('GITHUB-WORKFLOW.md: documents single-account evidence gate, exact head, markers and auto-merge', () => {
  const doc = read('docs/agent-ops/GITHUB-WORKFLOW.md');
  for (const needle of [
    'single account', 'self-approval', 'branch protection', 'merge:approved', 'review:approved',
    'architecture:required', 'architecture:approved', 'screens:required', 'screens:approved',
    'dsh:review', 'dsh:architecture-signoff', 'dsh:screens', 'dsh:merge-approval',
    '--match-head-commit', 'pull_request_target', 'GH_TOKEN', 'github.token', 'BLOCK-001',
  ]) {
    assert.ok(doc.includes(needle), `GITHUB-WORKFLOW.md missing ${needle}`);
  }
});

test('SCREEN-APPROVAL.md: defines manifest fields, per-screen hash/route/viewport/head/timestamp and rejection', () => {
  const doc = read('docs/agent-ops/SCREEN-APPROVAL.md');
  for (const needle of ['manifest.json', 'sha256', 'route', 'viewport', 'head', 'decision', 'timestamp', 'screens:required', 'screens:approved', 'reject', 'agent-screens.mjs', 'registry.json']) {
    assert.ok(doc.includes(needle), `SCREEN-APPROVAL.md missing ${needle}`);
  }
});

test('BLOCKERS.md + board: BLOCK-001 is recorded as resolved and Project sync is active', () => {
  const doc = read('docs/agent-ops/BLOCKERS.md');
  for (const needle of ['BLOCK-001', 'read:project', 'gh auth refresh', 'labels', 'board.json', 'Never claim', 'Resolved']) {
    assert.ok(doc.includes(needle), `BLOCKERS.md missing ${needle}`);
  }
  const board = JSON.parse(read('docs/agent-ops/board.json'));
  assert.equal(board.projectSync.status, 'active');
  assert.equal(board.projectSync.blocker, null);
  assert.equal(board.projectSync.previousBlocker, 'BLOCK-001');
  assert.equal(board.projectSync.updated, true);
  assert.equal(board.blockers[0].status, 'resolved');
  assert.equal(board.mergeState.auditSnapshot.mainCommit, '566f36561ea344826c6d974eb44863edacc24cd1');
  assert.equal(board.mergeState.mainCommit, '566f36561ea344826c6d974eb44863edacc24cd1');
  assert.equal(board.mergeState.previousAudit.mainCommit, '4d525ce8e77a1167a9e6b0f2c44400b1819aedce');
  assert.deepEqual(board.mergeState.notCoveredByAudit, ["#130", "#131", "#132", "#133", "#134", "#135", "#136", "#141", "#142", "#143", "#144", "#145", "#147", "#149", "#150", "#151", "#152", "#154", "#155", "#156", "#157"]);
  assert.equal(board.pilotStockist.mustCount, 35);
  assert.equal(board.pilotStockist.nextCount, 9);
  assert.equal(board.pilotStockist.source, 'docs/agent-ops/STOCKIST-PILOT.md');
  assert.equal(board.ownerUxUpdate.updatedIssues.length, 17);
  assert.equal(board.ownerUxUpdate.gapsReport, 'docs/agent-ops/audits/2026-12-22-owner-ux-acceptance-update.md');
  assert.equal(board.postUxAudit.report, 'docs/agent-ops/audits/2026-12-22-post-ux-followup-audit.md');
  assert.deepEqual(board.postUxAudit.newlyDone, [35]);
  assert.equal(board.finalWaveAudit.report, 'docs/agent-ops/audits/2026-12-22-final-wave-audit.md');
  assert.deepEqual(board.finalWaveAudit.newlyDone, [2]);
  assert.equal(board.fullWaveAudit.report, 'docs/agent-ops/audits/2026-12-23-full-wave-audit.md');
  assert.deepEqual(board.fullWaveAudit.movedTodoToInProgress, [17, 85, 65, 59, 86, 41, 3]);
});

test('AGENTS.md: links the agent operating system and role loop', () => {
  const doc = read('AGENTS.md');
  assert.ok(doc.includes('docs/agent-ops/README.md'));
  assert.ok(doc.includes('docs/agent-ops/LOOP.md'));
  assert.ok(doc.includes('docs/agent-ops/ROLES.md'));
  assert.ok(doc.includes('BLOCK-001'));
});

test('merge ownership docs: reviewer owns merge after acceptance; marker technical role stays conductor', () => {
  const workflow = read('docs/agent-ops/GITHUB-WORKFLOW.md');
  for (const needle of [
    'Merge ownership', 'reviewer-owned', 'user-delegated merge authority', 'approve-merge',
    'technical gate role', 'does not merge by default', 'never merge',
  ]) {
    assert.ok(workflow.includes(needle), `GITHUB-WORKFLOW.md missing ${needle}`);
  }
  assert.ok(!workflow.includes('approve-merge/approve-merge'), 'duplicated approve-merge typo');
  assert.ok(!/Only the conductor[^\n]*(approve-merge|merge approval)/i.test(workflow));

  for (const rel of [
    'docs/agent-ops/LOOP.md', 'docs/agent-ops/ROLES.md', 'docs/agent-ops/README.md', 'AGENTS.md',
    '.agents/reviewer.md', '.agents/conductor.md', '.agents/README.md', 'docs/agent-ops/LABELS.md',
  ]) {
    const doc = read(rel);
    assert.match(doc, /reviewer/i, `${rel} should describe the reviewer's role`);
    assert.match(doc, /merge/i, `${rel} should describe merge ownership`);
    assert.ok(!doc.includes('approve-merge/approve-merge'), `${rel} still has the duplicated approve-merge typo`);
  }

  const reviewer = read('.agents/reviewer.md');
  for (const needle of ['approve-merge', 'agent-gate.mjs merge', 'user-delegated', 'merge approval']) {
    assert.ok(reviewer.includes(needle), `.agents/reviewer.md missing ${needle}`);
  }
  const conductor = read('.agents/conductor.md');
  assert.ok(/do(es)? not merge by default/.test(conductor), 'conductor brief must say it does not merge by default');

  const agents = read('AGENTS.md');
  assert.ok(agents.includes('reviewer-owned merge'));
  assert.ok(agents.includes('technical gate role `conductor`'));

  const labelsDoc = read('docs/agent-ops/LABELS.md');
  assert.ok(labelsDoc.includes('user-delegated merge authority'));
  assert.ok(labelsDoc.includes('technical gate role `conductor`'));
});

test('gate config: required checks are pinned to their actual workflow names', () => {
  assert.deepEqual(config.requiredCheckWorkflows, { verify: 'CI', 'pr-policy': 'PR policy' });
  assert.match(read('.github/workflows/ci.yml'), /^name: CI$/m);
  assert.match(read('.github/workflows/pr-policy.yml'), /^name: PR policy$/m);
});

test('role briefs: each .agents brief is spawnable, self-contained and names its model settings', () => {
  const briefs = {
    conductor: { effort: 'low', needle: 'team_task_create' },
    coder: { effort: 'low', needle: 'screens:required' },
    reviewer: { effort: 'low', needle: 'request-architecture' },
    architect: { effort: 'high', needle: 'architect-signoff' },
  };
  for (const [role, { effort, needle }] of Object.entries(briefs)) {
    const doc = read(`.agents/${role}.md`);
    for (const required of ['deepseek-account', 'deepseek-flash', `reasoning_effort: "${effort}"`, needle, 'team_task_']) {
      assert.ok(doc.includes(required), `.agents/${role}.md missing ${required}`);
    }
  }
  const readme = read('.agents/README.md');
  assert.ok(readme.includes('subagent'));
  assert.ok(readme.includes('team_task_create'));
});

// ---------------------------------------------------------------------------
// Workflow + template safeguards
// ---------------------------------------------------------------------------

test('workflows: CI always runs agent-ops tests and only runs app checks when package.json exists', () => {
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /^name: CI$/m);
  assert.match(ci, /^  verify:$/m);
  assert.match(ci, /node --test scripts\/agent-\*\.test\.mjs/);
  assert.ok(ci.includes("fs.existsSync('package.json')"));
  assert.ok(ci.includes('steps.detect.outputs.has_app') || ci.includes("steps.detect.outputs.has_app == 'true'"));
  for (const script of ['typecheck', 'lint', 'test', 'build']) assert.ok(ci.includes(`npm run ${script}`), `ci.yml missing ${script}`);
  assert.ok(ci.includes('pull_request:'));
  assert.ok(ci.includes('permissions:'));
  assert.ok(!ci.includes('secrets.'));
});

test('workflows: CI uses Node 24 (app needs node:sqlite), skips Playwright browser download and keeps the build step', () => {
  // App baseline (lead decision 2026-12-22): Node >=24 for node:sqlite;
  // Playwright browsers must not be downloaded during npm ci; the build step
  // stays even before the UI PR lands (build:web skips gracefully without sources).
  const ci = read('.github/workflows/ci.yml');
  assert.match(ci, /node-version: 24/);
  assert.ok(!/node-version: 22/.test(ci));
  assert.ok(ci.includes('PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"'));
  assert.ok(ci.includes('npm ci'));
  assert.ok(ci.includes('npm run build'));
  assert.ok(ci.includes("'build'"));
  for (const workflow of ['.github/workflows/auto-merge.yml', '.github/workflows/pr-policy.yml']) {
    assert.match(read(workflow), /node-version: 24/, `${workflow} should use Node 24 for consistency`);
  }
});

test('workflows: pr-policy is a read-only required check running agent-gate policy', () => {
  const yml = read('.github/workflows/pr-policy.yml');
  assert.match(yml, /^  pr-policy:$/m);
  assert.ok(yml.includes('node scripts/agent-gate.mjs policy'));
  assert.ok(yml.includes('GH_TOKEN: ${{ github.token }}'));
  assert.ok(!yml.includes('write') || yml.includes('pull-requests: read'));
  assert.ok(!yml.includes('contents: write'));
});

test('workflows: auto-merge uses trusted main code, merge:approved label, exact-head guard and GITHUB_TOKEN', () => {
  const yml = read('.github/workflows/auto-merge.yml');
  assert.ok(yml.includes('pull_request_target:'));
  assert.ok(yml.includes('merge:approved'));
  assert.ok(yml.includes('ref: main'));
  assert.ok(yml.includes('node scripts/agent-gate.mjs auto-merge'));
  assert.ok(yml.includes('GH_TOKEN: ${{ github.token }}'));
  // Private-repo statusCheckRollup workflow metadata needs actions: read in
  // addition to checks: read; without it the label-triggered run fails before
  // evaluating the gate (PR #97 review, run 51124026070).
  for (const permission of ['contents: write', 'pull-requests: write', 'issues: write', 'actions: read', 'checks: read', 'statuses: read']) {
    assert.ok(new RegExp(`^  ${permission}$`, 'm').test(yml), `auto-merge.yml missing permission: ${permission}`);
  }
  assert.ok(read('docs/agent-ops/GITHUB-WORKFLOW.md').includes('actions: read'), 'workflow docs must document actions: read');
  assert.ok(!yml.includes('secrets.'));
  assert.ok(!yml.includes('github.event.pull_request.head'), 'auto-merge must never check out PR head code');
  assert.ok(!yml.includes('pull_request_target:\n    types: [opened'), 'auto-merge must not trigger on PR opened');
  const gate = read('scripts/agent-gate.mjs');
  assert.ok(gate.includes('--match-head-commit'));
  assert.ok(gate.includes('auto-merge'));
  assert.ok(gate.includes('revokeOnEvaluationError'), 'evaluation errors must revoke stale merge:approved');
});

test('PR template: contains every required policy section and the agent checklist', () => {
  const template = read('.github/PULL_REQUEST_TEMPLATE.md');
  for (const section of config.requiredBodySections) {
    assert.ok(new RegExp(`^## .*${section}`, 'im').test(template), `PR template missing section ${section}`);
  }
  assert.match(template, /^## Agent checklist$/m);
  assert.match(template, /screens:required/);
  assert.match(template, /fabricated/i);
});

test('issue template: incident/blocker form has BLOCK id, evidence, impact, workaround, next action and checks', () => {
  const form = read('.github/ISSUE_TEMPLATE/incident-blocker.yml');
  for (const needle of ['BLOCK-xxx', 'Evidence', 'Impact', 'Workaround', 'Next action and owner', 'incident:blocker', 'BLOCK-001']) {
    assert.ok(form.includes(needle), `incident-blocker.yml missing ${needle}`);
  }
});

// ---------------------------------------------------------------------------
// Docs link integrity + script references
// ---------------------------------------------------------------------------

function collectMarkdownFiles() {
  const files = [];
  for (const rel of ['AGENTS.md', 'README.md', '.github/PULL_REQUEST_TEMPLATE.md', '.agents/README.md']) {
    if (exists(rel)) files.push(rel);
  }
  for (const dir of ['docs/agent-ops', '.agents']) {
    const abs = path.join(REPO_ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) files.push(`${dir}/${entry.name}`);
    }
  }
  for (const extra of ['docs/agent-ops/screens/example/README.md']) {
    if (exists(extra)) files.push(extra);
  }
  return [...new Set(files)];
}

test('docs: relative markdown links resolve to existing files/directories', () => {
  const problems = [];
  for (const rel of collectMarkdownFiles()) {
    const content = read(rel).replace(/```[\s\S]*?```/g, '');
    const linkRe = /\]\(([^)\s]+)\)/g;
    let match;
    while ((match = linkRe.exec(content)) !== null) {
      const target = match[1];
      if (/^(https?:|mailto:|#)/i.test(target)) continue;
      if (/[<>{}$*]/.test(target)) continue;
      const clean = target.split('#')[0];
      if (!clean) continue;
      const resolved = path.resolve(REPO_ROOT, path.dirname(rel), clean);
      if (!fs.existsSync(resolved)) problems.push(`${rel} -> ${target}`);
    }
  }
  assert.deepEqual(problems, [], `broken relative links:\n${problems.join('\n')}`);
});

test('docs: every scripts/agent-*.mjs reference points to an existing script', () => {
  const problems = [];
  for (const rel of collectMarkdownFiles()) {
    const content = read(rel);
    const refs = content.match(/scripts\/agent-[a-z0-9-]+\.mjs/g) ?? [];
    for (const ref of new Set(refs)) {
      if (!exists(ref)) problems.push(`${rel} -> ${ref}`);
    }
  }
  assert.deepEqual(problems, [], `unknown script references:\n${problems.join('\n')}`);
});

test('labels: docs/LABELS.md covers all taxonomy labels and gate evidence wording', () => {
  const doc = read('docs/agent-ops/LABELS.md');
  for (const label of flattenTaxonomy(taxonomy)) {
    assert.ok(doc.includes(`\`${label.name}\``), `LABELS.md missing ${label.name}`);
  }
  for (const needle of ['no status label', 'new commit', 'merge:approved', 'status:done', 'status:blocked']) {
    assert.ok(doc.toLowerCase().includes(needle.toLowerCase()), `LABELS.md missing ${needle}`);
  }
});

test('workflow docs do not claim the GitHub Project was updated', () => {
  for (const rel of ['docs/agent-ops/README.md', 'docs/agent-ops/LOOP.md', 'docs/agent-ops/GITHUB-WORKFLOW.md', 'docs/agent-ops/BLOCKERS.md']) {
    const doc = read(rel);
    assert.match(doc, /BLOCK-001|read:project|Project/, `${rel} should mention the GitHub Project blocker`);
    // Mentioning the Project being updated is only allowed in negated form
    // ("never claim the GitHub Project was updated", "has NOT been updated").
    for (const line of doc.split('\n')) {
      if (/project (was|has been|is) updated/i.test(line)) {
        assert.match(line, /never|not |do not|must not|don't|no agent/i, `${rel} appears to claim the Project was updated: ${line}`);
      }
    }
  }
});
