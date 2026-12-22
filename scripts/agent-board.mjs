#!/usr/bin/env node
// Conductor work-board CLI. docs/agent-ops/board.json is generated from
// ISSUE_INDEX.md (issue numbers + dependency IDs) and carries workflow state.
//
//   node scripts/agent-board.mjs sync [--check]
//   node scripts/agent-board.mjs next [--limit 5]
//   node scripts/agent-board.mjs show
//   node scripts/agent-board.mjs claim --issue 71 --owner coder --task task-7
//   node scripts/agent-board.mjs review --issue 71 --pr 12
//   node scripts/agent-board.mjs block --issue 71 --blocker BLOCK-002 --note "..."
//   node scripts/agent-board.mjs unblock --issue 71 --blocker BLOCK-002
//   node scripts/agent-board.mjs complete --issue 71 --pr 12
//   node scripts/agent-board.mjs comment --issue 71 --body "..."
//
// Every mutating command mirrors the state as a GitHub issue comment + status
// label, then writes board.json. Use --no-github for a local-only smoke test
// (e.g. with --board /tmp/board.json). See docs/agent-ops/LOOP.md.

import fs from 'node:fs';
import path from 'node:path';
import {
  parseArgs, loadConfig, loadTaxonomy, loadBoard, saveBoard, loadIssueIndexMarkdown,
  printJson, fail, asInt, REPO_ROOT,
} from './agent-lib/runtime.mjs';
import {
  resolveRepo, ensureNamedLabels, editIssueLabels, postIssueComment, getPrMeta, runGh,
} from './agent-lib/github.mjs';
import {
  parseIssueIndex, buildBoard, validateBoard, eligibleIssues, withNext,
  claimIssue, reviewIssue, blockIssue, unblockIssue, completeIssue,
  statusLabel,
} from './agent-lib/board-core.mjs';
import { isoNow } from './agent-lib/common.mjs';

const ALL_STATUS_LABELS = ['status:in-progress', 'status:in-review', 'status:blocked', 'status:done'];

const USAGE = `Usage: node scripts/agent-board.mjs <command> [options]

Commands:
  sync       Rebuild board.json from ISSUE_INDEX.md (preserves workflow state); --check validates only
  next       List eligible issues (open, unowned, unblocked, prerequisites done) in dependency order
  show       Summarise board state (alias: status)
  claim      Claim the next eligible issue for an owner / DSH task (--issue, --owner, --task)
  review     Move an issue to in-review with its PR number (--issue, --pr)
  block      Block an issue with a BLOCK-xxx id (--issue, [--blocker], [--title], --note)
  unblock    Remove a blocker from an issue (--issue, --blocker)
  complete   Mark an issue done after its PR merged (--issue, [--pr]); closes the issue
  comment    Post a comment on an issue without changing state (--issue, --body | --body-file)

Options:
  --repo <owner/name>  Repository (default: docs/agent-ops/config.json)
  --board <path>       Board file override (default: docs/agent-ops/board.json)
  --no-github          Do not call gh (local-only; for tests/dry runs)
  --json               Machine-readable output
  --force              Override dependency/state/merge checks deliberately (recorded in the comment)
  --help               Show this help
`;

function loadState(args) {
  const config = loadConfig();
  const taxonomy = loadTaxonomy();
  const repo = resolveRepo(args.repo, config);
  const boardArg = args.board && args.board !== true ? String(args.board) : null;
  const { board, filePath } = loadBoard(REPO_ROOT, boardArg);
  return { config, taxonomy, repo, board, boardPath: filePath };
}

function oldStatusLabels(issue) {
  return ALL_STATUS_LABELS.filter((label) => label === statusLabel(issue.status));
}

function boardFooter(issue, extra = '') {
  const lines = [
    '',
    '---',
    `_Agent work-board mirror · DSH shared Team task board is the live channel; this issue + \`docs/agent-ops/board.json\` are the durable mirror._`,
  ];
  if (extra) lines.push(extra);
  if (issue) lines.push(`_Board state: \`${issue.status}\` · owner: ${issue.owner ? `\`${issue.owner}\`` : 'none'} · task: ${issue.taskId ? `\`${issue.taskId}\`` : 'none'} · PR: ${issue.pr ? `#${issue.pr}` : 'none'} · updated: ${issue.updatedAt ?? 'n/a'}_`);
  lines.push('_Open work: `node scripts/agent-board.mjs next`. Board semantics: `docs/agent-ops/LOOP.md`._');
  return lines.join('\n');
}

// Mirror state to issue labels + a durable comment. Labels are added/removed
// only after being diffed against the issue's current labels.
function mirrorIssueState({ repo, taxonomy, noGithub, issueNumber, oldIssue, newIssue, comment }) {
  if (noGithub) return { skipped: true };
  const add = newIssue.status === 'open' ? [] : [statusLabel(newIssue.status)];
  const remove = oldStatusLabels(oldIssue);
  if (add.length > 0) ensureNamedLabels(repo, taxonomy, add);
  const labels = editIssueLabels(repo, issueNumber, { add, remove });
  if (comment) postIssueComment(repo, issueNumber, comment);
  return { labels };
}

function normalizeIssueArg(args) {
  if (args.issue === undefined) throw new Error('--issue <number> is required.');
  return asInt(args.issue, '--issue');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const noGithub = args['no-github'] === true;

  // ---- sync --------------------------------------------------------------
  if (command === 'sync') {
    const markdown = loadIssueIndexMarkdown(REPO_ROOT);
    const { rows, errors } = parseIssueIndex(markdown);
    if (errors.length > 0) {
      for (const error of errors) process.stderr.write(`  - ${error}\n`);
      fail(`ISSUE_INDEX.md could not be parsed cleanly (${errors.length} error(s)); board not written.`);
    }
    const boardArg = args.board && args.board !== true ? String(args.board) : null;
    const filePath = boardArg ? path.resolve(boardArg) : path.join(REPO_ROOT, 'docs', 'agent-ops', 'board.json');
    let currentBoard = null;
    try {
      currentBoard = loadBoard(REPO_ROOT, boardArg).board;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (args.check === true) {
      if (currentBoard === null) fail(`Board file not found at ${filePath}; run: node scripts/agent-board.mjs sync`);
      const validation = validateBoard(currentBoard, rows);
      if (validation.ok) {
        const first = eligibleIssues(currentBoard).slice(0, 3).map((issue) => `#${issue.issue}`).join(', ');
        process.stdout.write(`Board OK: ${currentBoard.issues.length} issues match ISSUE_INDEX.md; next eligible: ${first || '(none)'}.\n`);
      } else {
        for (const error of validation.errors) process.stderr.write(`  - ${error}\n`);
        fail(`Board check failed with ${validation.errors.length} error(s). Run: node scripts/agent-board.mjs sync`);
      }
      return;
    }
    const nextBoard = buildBoard(rows, { now: isoNow(), existingBoard: currentBoard });
    const validation = validateBoard(nextBoard, rows);
    if (!validation.ok) {
      for (const error of validation.errors) process.stderr.write(`  - ${error}\n`);
      fail('Rebuilt board failed validation; not written.');
    }
    saveBoard(nextBoard, filePath);
    const counts = {};
    for (const issue of nextBoard.issues) counts[issue.status] = (counts[issue.status] ?? 0) + 1;
    if (args.json) printJson({ ok: true, path: filePath, count: nextBoard.issues.length, counts, next: nextBoard.next });
    else process.stdout.write(`Board synced: ${nextBoard.issues.length} issues (${Object.entries(counts).map(([status, count]) => `${status} ${count}`).join(', ')}).\nNext eligible: ${nextBoard.next.map((number) => `#${number}`).join(', ') || '(none)'}\n`);
    return;
  }

  // ---- read-only views ---------------------------------------------------
  if (command === 'next') {
    const { board } = loadState(args);
    const eligible = eligibleIssues(board);
    const limit = args.limit && args.limit !== true ? asInt(args.limit, '--limit') : eligible.length;
    const shown = eligible.slice(0, limit);
    const stale = JSON.stringify(board.next) !== JSON.stringify(eligible.map((issue) => issue.issue));
    if (args.json) {
      printJson({
        next: shown.map((issue) => ({
          issue: issue.issue,
          requirementId: issue.requirementId,
          title: issue.title,
          priority: issue.priority,
          milestone: issue.milestone,
          order: issue.order,
          dependsOn: issue.dependsOn,
        })),
        eligibleCount: eligible.length,
        recommended: eligible[0]?.issue ?? null,
        boardNextStale: stale,
      });
    } else {
      process.stdout.write(`Next eligible issues (open, unowned, unblocked, prerequisites done) — ${eligible.length} ready:\n`);
      if (shown.length === 0) process.stdout.write('  (none — check blocked / in-progress / in-review items with `show`)\n');
      for (const issue of shown) {
        process.stdout.write(`  ${String(issue.order).padStart(2)}. #${issue.issue} ${issue.requirementId} — ${issue.title} [${issue.priority}; ${issue.milestone}]${issue.dependsOn.length ? ` ← ${issue.dependsOn.map((dep) => `#${dep}`).join(', ')}` : ''}\n`);
      }
      const active = board.issues.filter((issue) => ['in-progress', 'in-review', 'blocked'].includes(issue.status));
      if (active.length > 0) {
        process.stdout.write(`Active: ${active.map((issue) => `#${issue.issue} ${issue.status}${issue.owner ? ` (${issue.owner})` : ''}`).join('; ')}\n`);
      }
      if (stale) process.stdout.write('Note: board.next is stale — run `node scripts/agent-board.mjs sync --check` / `sync`.\n');
      if (eligible.length > 0) process.stdout.write(`Recommended: claim #${eligible[0].issue} ${eligible[0].requirementId} next.\n`);
    }
    return;
  }

  if (command === 'show' || command === 'status') {
    const { board } = loadState(args);
    const counts = {};
    for (const issue of board.issues) counts[issue.status] = (counts[issue.status] ?? 0) + 1;
    const active = board.issues.filter((issue) => ['in-progress', 'in-review', 'blocked'].includes(issue.status));
    if (args.json) {
      printJson({ counts, next: board.next, active, blockers: board.blockers, projectSync: board.projectSync });
      return;
    }
    process.stdout.write(`Board: ${board.issues.length} issues — ${Object.entries(counts).map(([status, count]) => `${status}: ${count}`).join(', ')}\n`);
    process.stdout.write(`Next eligible: ${board.next.map((number) => `#${number}`).join(', ') || '(none)'}\n`);
    if (active.length > 0) {
      process.stdout.write('Active:\n');
      for (const issue of active) {
        process.stdout.write(`  #${issue.issue} ${issue.requirementId} — ${issue.status} — owner ${issue.owner ?? 'none'}${issue.pr ? ` — PR #${issue.pr}` : ''}${issue.blockedBy?.length ? ` — blocked by ${issue.blockedBy.join(', ')}` : ''}\n`);
      }
    }
    const openBlockers = (board.blockers ?? []).filter((blocker) => blocker.status === 'open');
    if (openBlockers.length > 0) {
      process.stdout.write('Open blockers:\n');
      for (const blocker of openBlockers) process.stdout.write(`  ${blocker.id} [${blocker.scope}] ${blocker.title}\n`);
    }
    process.stdout.write(`Project sync: ${board.projectSync?.status ?? 'unknown'}${board.projectSync?.blocker ? ` (${board.projectSync.blocker})` : ''} — canonical mode: ${board.projectSync?.mode ?? 'n/a'}\n`);
    return;
  }

  // ---- mutations ---------------------------------------------------------
  if (command === 'claim') {
    const issueNumber = normalizeIssueArg(args);
    const { taxonomy, repo, board, boardPath } = loadState(args);
    const owner = args.owner && args.owner !== true ? String(args.owner) : 'coder';
    const taskId = args.task && args.task !== true ? String(args.task) : null;
    const note = args.note && args.note !== true ? String(args.note).trim() : '';
    const force = args.force === true;
    const oldIssue = board.issues.find((item) => item.issue === issueNumber);
    const result = claimIssue(board, { issue: issueNumber, owner, taskId, note, now: isoNow(), force });
    if (!result.ok) fail(`Cannot claim #${issueNumber}: ${result.errors.join(' ')}`);
    const normalized = withNext(result.board);
    const comment = [
      `### Agent work-board update — claimed`,
      '',
      `- **Issue:** #${issueNumber} (${oldIssue?.requirementId ?? '?'})`,
      `- **Status:** \`in-progress\``,
      `- **Owner:** \`${owner}\``,
      `- **DSH task:** ${taskId ? `\`${taskId}\`` : '_not linked yet_'}`,
      `- **At:** ${normalized.issues.find((item) => item.issue === issueNumber)?.updatedAt ?? isoNow()}`,
      force ? '- **Force:** dependency/state checks were overridden deliberately.' : null,
      note ? `- **Note:** ${note}` : null,
      boardFooter(normalized.issues.find((item) => item.issue === issueNumber)),
    ].filter((line) => line !== null).join('\n');
    mirrorIssueState({ repo, taxonomy, noGithub, issueNumber, oldIssue, newIssue: result.issue, comment });
    saveBoard(normalized, boardPath);
    if (args.json) printJson({ ok: true, action: 'claimed', issue: result.issue, next: normalized.next });
    else process.stdout.write(`${result.message}\nNext eligible: ${normalized.next.map((number) => `#${number}`).join(', ') || '(none)'}\n`);
    return;
  }

  if (command === 'review') {
    const issueNumber = normalizeIssueArg(args);
    const { taxonomy, repo, board, boardPath } = loadState(args);
    const oldIssue = board.issues.find((item) => item.issue === issueNumber);
    const owner = args.owner && args.owner !== true ? String(args.owner) : null;
    const result = reviewIssue(board, { issue: issueNumber, pr: args.pr, owner, now: isoNow(), force: args.force === true });
    if (!result.ok) fail(`Cannot move #${issueNumber} to in-review: ${result.errors.join(' ')}`);
    const normalized = withNext(result.board);
    const comment = [
      '### Agent work-board update — in review',
      '',
      `- **Issue:** #${issueNumber} (${oldIssue?.requirementId ?? '?'})`,
      `- **Status:** \`in-review\``,
      `- **PR:** #${result.issue.pr}`,
      `- **Owner:** \`${result.issue.owner}\``,
      `- **At:** ${result.issue.updatedAt}`,
      '',
      'Reviewer, architecture (on request) and screenshot approvals are all bound to the exact PR head SHA. Any new commit invalidates them; see `docs/agent-ops/LOOP.md`.',
      boardFooter(result.issue),
    ].join('\n');
    mirrorIssueState({ repo, taxonomy, noGithub, issueNumber, oldIssue, newIssue: result.issue, comment });
    saveBoard(normalized, boardPath);
    if (args.json) printJson({ ok: true, action: 'in-review', issue: result.issue, next: normalized.next });
    else process.stdout.write(`${result.message}\n`);
    return;
  }

  if (command === 'block') {
    const issueNumber = normalizeIssueArg(args);
    const { taxonomy, repo, board, boardPath } = loadState(args);
    const oldIssue = board.issues.find((item) => item.issue === issueNumber);
    const blocker = args.blocker && args.blocker !== true ? String(args.blocker) : null;
    const title = args.title && args.title !== true ? String(args.title).trim() : null;
    const note = args.note && args.note !== true ? String(args.note).trim() : '';
    if (!note && !title) fail('block requires --note "<what is blocked and why>" (and/or --title).');
    const result = blockIssue(board, {
      issue: issueNumber,
      blocker,
      title,
      note,
      scope: args.scope === 'project' ? 'project' : 'issue',
      now: isoNow(),
    });
    if (!result.ok) fail(`Cannot block #${issueNumber}: ${result.errors.join(' ')}`);
    const normalized = withNext(result.board);
    const comment = [
      '### Agent work-board update — BLOCKED',
      '',
      `- **Issue:** #${issueNumber} (${oldIssue?.requirementId ?? '?'})`,
      `- **Status:** \`blocked\``,
      `- **Blocker:** \`${result.blocker.id}\` — ${result.blocker.title}`,
      `- **Impact:** ${note || '_see blocker record_'}`,
      `- **At:** ${result.issue.updatedAt}`,
      `- **Escalation:** ${result.blocker.owner ? `\`${result.blocker.owner}\`` : 'conductor'} — see \`docs/agent-ops/BLOCKERS.md\` and \`board.json\` \`blockers\` for evidence, workaround, resolution and next action.`,
      '',
      'The conductor reports user-action blockers in the round report. The issue stays out of `next` until unblocked. Use `node scripts/agent-board.mjs unblock --issue ' + issueNumber + ' --blocker ' + result.blocker.id + '` when resolved.',
      boardFooter(result.issue),
    ].join('\n');
    mirrorIssueState({ repo, taxonomy, noGithub, issueNumber, oldIssue, newIssue: result.issue, comment });
    saveBoard(normalized, boardPath);
    if (args.json) printJson({ ok: true, action: 'blocked', issue: result.issue, blocker: result.blocker, next: normalized.next });
    else process.stdout.write(`${result.message}\n`);
    return;
  }

  if (command === 'unblock') {
    const issueNumber = normalizeIssueArg(args);
    const { taxonomy, repo, board, boardPath } = loadState(args);
    const oldIssue = board.issues.find((item) => item.issue === issueNumber);
    const blocker = args.blocker && args.blocker !== true ? String(args.blocker) : null;
    if (!blocker) fail('--blocker BLOCK-xxx is required for unblock.');
    const note = args.note && args.note !== true ? String(args.note).trim() : '';
    const result = unblockIssue(board, { issue: issueNumber, blocker, note, now: isoNow() });
    if (!result.ok) fail(`Cannot unblock #${issueNumber}: ${result.errors.join(' ')}`);
    const normalized = withNext(result.board);
    const comment = [
      '### Agent work-board update — unblocked',
      '',
      `- **Issue:** #${issueNumber} (${oldIssue?.requirementId ?? '?'})`,
      `- **Blocker removed:** \`${blocker}\``,
      `- **Status:** \`${result.issue.status}\``,
      `- **At:** ${result.issue.updatedAt}`,
      note ? `- **Note:** ${note}` : null,
      boardFooter(result.issue),
    ].filter((line) => line !== null).join('\n');
    mirrorIssueState({ repo, taxonomy, noGithub, issueNumber, oldIssue, newIssue: result.issue, comment });
    saveBoard(normalized, boardPath);
    if (args.json) printJson({ ok: true, action: 'unblocked', issue: result.issue, next: normalized.next });
    else process.stdout.write(`${result.message}\n`);
    return;
  }

  if (command === 'complete') {
    const issueNumber = normalizeIssueArg(args);
    const { taxonomy, repo, board, boardPath } = loadState(args);
    const oldIssue = board.issues.find((item) => item.issue === issueNumber);
    if (!oldIssue) fail(`Issue #${issueNumber} is not on the board.`);
    const force = args.force === true;
    const prNumber = args.pr !== undefined && args.pr !== true
      ? asInt(args.pr, '--pr')
      : oldIssue.pr ?? null;
    const note = args.note && args.note !== true ? String(args.note).trim() : '';
    if (!noGithub) {
      if (prNumber === null) {
        if (!force) fail(`Issue #${issueNumber} has no linked PR. Complete only after a merged PR, or pass --force for an administrative close.`);
      } else {
        const meta = getPrMeta(repo, prNumber);
        if (!meta) fail(`PR #${prNumber} was not found.`);
        if (meta.state !== 'MERGED' && !force) {
          fail(`PR #${prNumber} is ${meta.state}, not MERGED. Complete only after merge, or pass --force for an administrative close.`);
        }
      }
    }
    const result = completeIssue(board, { issue: issueNumber, pr: prNumber, note, now: isoNow(), force });
    if (!result.ok) fail(`Cannot complete #${issueNumber}: ${result.errors.join(' ')}`);
    const normalized = withNext(result.board);
    const comment = [
      '### Agent work-board update — done',
      '',
      `- **Issue:** #${issueNumber} (${oldIssue.requirementId})`,
      `- **Status:** \`done\``,
      `- **PR:** ${result.issue.pr ? `#${result.issue.pr} (merged)` : '_none (administrative close)_'}`,
      `- **At:** ${result.issue.completedAt}`,
      force && prNumber === null ? '- **Force:** administrative close without a linked PR.' : null,
      note ? `- **Note:** ${note}` : null,
      '',
      'Completion is recorded only after the evidence gate merged the PR. Any screenshot evidence for a UI PR is registered with `agent-screens.mjs register --pr <N>` on the merged commit.',
      boardFooter(result.issue),
    ].filter((line) => line !== null).join('\n');
    if (!noGithub) {
      ensureNamedLabels(repo, taxonomy, ['status:done']);
      editIssueLabels(repo, issueNumber, {
        add: [statusLabel('done')],
        remove: oldStatusLabels(oldIssue),
      });
      const closeResult = runGh([
        'issue', 'close', String(issueNumber), '--repo', repo, '--reason', 'completed', '--comment', comment,
      ]);
      if (!closeResult.ok) {
        throw new Error(`Could not close issue #${issueNumber} with completion comment: ${String(closeResult.stderr).trim().split('\n')[0]}`);
      }
    }
    saveBoard(normalized, boardPath);
    if (args.json) printJson({ ok: true, action: 'completed', issue: result.issue, next: normalized.next });
    else process.stdout.write(`${result.message}\nNext eligible: ${normalized.next.map((number) => `#${number}`).join(', ') || '(none)'}\n`);
    return;
  }

  if (command === 'comment') {
    const issueNumber = normalizeIssueArg(args);
    const { repo } = loadState(args);
    let body = args.body && args.body !== true ? String(args.body) : '';
    if (args['body-file'] && args['body-file'] !== true) {
      body = fs.readFileSync(String(args['body-file']), 'utf8');
    }
    if (!body.trim()) fail('comment requires --body "<text>" or --body-file <file>.');
    if (noGithub) {
      process.stdout.write(`[no-github] would comment on #${issueNumber}:\n${body}\n`);
      return;
    }
    const url = postIssueComment(repo, issueNumber, body);
    if (args.json) printJson({ ok: true, action: 'commented', issue: issueNumber, url });
    else process.stdout.write(`Comment posted on issue #${issueNumber}: ${url}\n`);
    return;
  }

  fail(`Unknown command: ${command}\n\n${USAGE}`);
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exit(1);
});
