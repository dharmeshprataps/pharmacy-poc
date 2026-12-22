#!/usr/bin/env node
// Evidence gate for the single-account pharmacy-poc workflow.
//
//   node scripts/agent-gate.mjs policy --pr 12
//   node scripts/agent-gate.mjs evaluate --pr 12 [--pre-merge]
//   node scripts/agent-gate.mjs approve-merge --pr 12 [--note "..."]
//   node scripts/agent-gate.mjs merge --pr 12
//   node scripts/agent-gate.mjs auto-merge --pr 12 --event labeled   # CI workflow entrypoint
//
// `approve-merge` runs every pre-merge check and, only if all pass, records the
// gate merge approval marker at the exact head and adds `merge:approved`.
// Under user-delegated merge authority the reviewer runs this after review
// approval, any requested architecture signoff, conductor screenshot approval
// (UI PRs) and green required checks; the conductor may precheck with
// `evaluate --pre-merge` but does not merge by default. The marker keeps the
// technical gate role "conductor" (single-account gate semantics). The
// auto-merge workflow (or `merge`) then re-evaluates ALL checks and merges with
// `--match-head-commit <sha>`. Evidence is never trusted from the PR branch:
// the auto-merge workflow checks out the trusted gate code from main.

import fs from 'node:fs';
import {
  parseArgs, loadConfig, loadTaxonomy, printJson, fail, asInt,
} from './agent-lib/runtime.mjs';
import {
  ghJson, resolveRepo, ensureNamedLabels, editPrLabels, postPrComment, buildPrContext,
  getPrMeta, mergePr,
} from './agent-lib/github.mjs';
import {
  evaluateGate, evaluatePolicy, formatGateResult,
} from './agent-lib/gate-core.mjs';
import { formatMarker } from './agent-lib/markers.mjs';
import { escapeCommentText, isoNow, shortSha } from './agent-lib/common.mjs';

const USAGE = `Usage: node scripts/agent-gate.mjs <command> --pr <number> [options]

Commands:
  policy         Evaluate PR body/template policy (the pr-policy required check)
  evaluate       Evaluate the merge gate at the exact current PR head (--pre-merge omits merge approval)
  approve-merge  Run pre-merge checks and, only if all pass, record merge approval + merge:approved label
                 (reviewer under user-delegated merge authority; marker keeps technical gate role "conductor")
  merge          Re-evaluate the full gate and merge with --match-head-commit (manual path / workflow fallback)
  auto-merge     Workflow entrypoint: handle synchronize/reopen revocation, verify, merge, revoke stale approval on failure

Options:
  --pr <number>        Pull request number (required)
  --repo <owner/name>  Repository (default: docs/agent-ops/config.json)
  --note <text>        approve-merge: human note in the merge approval comment
  --pre-merge          evaluate: evaluate everything except the gate merge approval
  --event <action>     auto-merge: labeled | synchronize | reopened | ready_for_review | workflow_dispatch
  --json               Machine-readable output
  --help               Show this help
`;

function appendStepSummary(markdown) {
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (!target) return;
  try {
    fs.appendFileSync(target, `${markdown}\n`);
  } catch {
    // Step summaries are best-effort only; never fail the gate because of them.
  }
}

function gateMarkdown(result, heading) {
  const lines = [`### ${heading}`, '', `PR #${result.pr} · head \`${result.head}\` · **${result.eligible ? 'ELIGIBLE' : 'NOT ELIGIBLE'}**`, ''];
  for (const check of result.checks) {
    if (check.skipped) continue;
    lines.push(`- ${check.ok ? '✅' : '❌'} \`${check.id}\`: ${check.detail}`);
  }
  lines.push('');
  return lines.join('\n');
}

function failuresList(result) {
  return result.failures.map((failure) => `- \`${failure.id}\`: ${failure.detail}`).join('\n');
}

// If the gate throws while evaluating (e.g. an API/token permission error),
// revoke `merge:approved` and comment the error. Without this, an auto-merge
// run could crash before the normal "not eligible" cleanup and leave a stale
// approval label on the PR. Best-effort only: the caller still rethrows.
function revokeOnEvaluationError({ repo, pr, config, auto, error }) {
  const label = config.mergeLabel;
  const heading = auto
    ? 'Auto-merge could not evaluate the gate — approval revoked'
    : 'Merge could not evaluate the gate — approval revoked';
  try {
    const current = getPrMeta(repo, pr);
    if (!current || current.state !== 'OPEN' || !current.labels.includes(label)) return;
    editPrLabels(repo, pr, { remove: [label] });
    const message = [
      `## ${heading}`,
      '',
      `The evidence gate threw an error while evaluating PR #${pr} at head \`${current.headRefOid}\`; \`${label}\` was removed and the PR was **not merged**.`,
      '',
      `Error: ${escapeCommentText(error.message)}`,
      '',
      'If this was the auto-merge workflow, confirm it has `actions: read` in addition to `checks: read` (needed to read statusCheckRollup workflow metadata on this private repo). Fix the API/CI state, then re-run `agent-gate.mjs evaluate --pr ' + pr + '` and re-approve only if the full gate passes. Do not bypass the gate.',
      '',
    ].join('\n');
    postPrComment(repo, pr, message);
    appendStepSummary(`### Gate evaluation error\n\nPR #${pr}: ${escapeCommentText(error.message)}\n\n\`${label}\` removed; PR not merged.\n`);
    process.stderr.write(`PR #${pr}: evaluation failed; removed ${label} and posted the error.\n`);
  } catch (cleanupError) {
    process.stderr.write(`warning: could not revoke ${label} after evaluation error: ${cleanupError.message}\n`);
  }
}

function loadGateContext(repo, pr) {
  const config = loadConfig();
  const context = buildPrContext({ repo, pr, config });
  return { config, context };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (!command || args.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (args.pr === undefined) fail('--pr <number> is required.');
  const pr = asInt(args.pr, '--pr');
  const config = loadConfig();
  const taxonomy = loadTaxonomy();
  const repo = resolveRepo(args.repo, config);
  const now = isoNow();

  if (command === 'policy') {
    const raw = ghJson([
      'pr', 'view', String(pr), '--repo', repo, '--json',
      'number,title,body,url,state,isDraft,baseRefName,headRefName,headRefOid,changedFiles,labels',
    ]);
    if (!raw) throw new Error(`PR #${pr} was not found`);
    const prView = { ...raw, labels: (raw.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)) };
    const result = evaluatePolicy(prView, config);
    if (args.json) {
      printJson({ ...result, pr, head: raw.headRefOid });
    } else {
      process.stdout.write(`PR policy: PR #${pr} head ${shortSha(raw.headRefOid)} — ${result.ok ? 'PASS' : 'FAIL'}\n`);
      for (const check of result.checks) process.stdout.write(`  [${check.ok ? 'PASS' : 'FAIL'}] ${check.id}: ${check.detail}\n`);
      for (const warning of result.warnings) process.stdout.write(`  [WARN] ${warning}\n`);
    }
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (command === 'evaluate') {
    const { context } = loadGateContext(repo, pr);
    const stage = args['pre-merge'] === true ? 'pre-merge' : 'merge';
    const result = evaluateGate(context, { stage });
    if (args.json) {
      printJson({ ...result, warnings: context.warnings });
    } else {
      process.stdout.write(`${formatGateResult(result)}\n`);
      for (const warning of context.warnings) process.stdout.write(`  [WARN] ${warning}\n`);
    }
    if (!result.eligible) process.exitCode = 1;
    return;
  }

  if (command === 'approve-merge') {
    const meta = getPrMeta(repo, pr);
    if (!meta) throw new Error(`PR #${pr} was not found`);
    if (meta.state !== 'OPEN') throw new Error(`PR #${pr} is ${meta.state}; cannot approve merge.`);
    if (meta.isDraft === true) throw new Error(`PR #${pr} is a draft; mark it ready for review first.`);
    const { context } = loadGateContext(repo, pr);
    const result = evaluateGate(context, { stage: 'pre-merge' });
    if (!result.eligible) {
      if (args.json) printJson({ ...result, warnings: context.warnings });
      else {
        process.stdout.write(`${formatGateResult(result)}\n`);
        for (const warning of context.warnings) process.stdout.write(`  [WARN] ${warning}\n`);
      }
      process.stderr.write('\nMerge approval NOT recorded: the pre-merge gate is not satisfied at this head. Fix the failures, then retry.\n');
      process.exitCode = 1;
      return;
    }
    const head = context.pr.headRefOid;
    const note = args.note && args.note !== true ? String(args.note).trim() : '';
    const payload = { v: 1, pr, head, decision: 'approved', role: 'conductor', at: now };
    if (note) payload.note = note;
    const passed = result.checks.filter((check) => !check.skipped).map((check) => check.id).join(', ');
    const commentLines = [
      '## Merge approval — APPROVED',
      '',
      `PR #${pr} · head \`${head}\` · ${context.pr.url}`,
      '',
      'Recorded under user-delegated merge authority. The `dsh:merge-approval` marker keeps the technical gate role `conductor` (single-account gate semantics); the reviewer is authorized to run `agent-gate.mjs approve-merge` after every pre-merge condition passes.',
      '',
      'All pre-merge gate checks passed at this exact head:',
      '',
      `\`${passed}\``,
      '',
    ];
    if (note) commentLines.push(`Merge note: ${escapeCommentText(note)}`, '');
    commentLines.push(
      'This records the gate merge approval (`dsh:merge-approval`) and adds the `merge:approved` label. Only the reviewer (under user-delegated merge authority) records it after review approval, any requested architecture signoff, conductor per-screen screenshot approval for UI PRs and green required checks. The auto-merge workflow will independently re-evaluate every check against this exact head and merge with `--match-head-commit`; any new commit invalidates this approval and the workflow clears approval labels on synchronize. No human or agent may bypass the gate. See `docs/agent-ops/GITHUB-WORKFLOW.md`.',
      '',
    );
    ensureNamedLabels(repo, taxonomy, [config.mergeLabel]);
    postPrComment(repo, pr, `${commentLines.join('\n')}\n${formatMarker('merge-approval', payload)}\n`);
    editPrLabels(repo, pr, { add: [config.mergeLabel] });
    if (args.json) {
      printJson({ ok: true, action: 'merge-approved', pr, head, note, checks: result.checks });
    } else {
      process.stdout.write(`Merge approval recorded for PR #${pr} at head ${head}; label ${config.mergeLabel} added.\n`);
      process.stdout.write('The auto-merge workflow will verify the full gate and merge at this head. If the workflow is not active yet (bootstrap before this workflow is on main), run:\n');
      process.stdout.write(`  node scripts/agent-gate.mjs merge --pr ${pr}\n`);
    }
    return;
  }

  if (command === 'merge' || command === 'auto-merge') {
    const auto = command === 'auto-merge';
    const event = auto && args.event && args.event !== true ? String(args.event) : 'workflow_dispatch';
    const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null;

    // On a push/reopen the head changed: clear head-bound approval labels and
    // never merge in the same run. Reviewer must re-approve at the new head;
    // conductor re-approves screenshots for UI PRs.
    if (auto && ['synchronize', 'reopened'].includes(event)) {
      const meta = getPrMeta(repo, pr);
      if (!meta) throw new Error(`PR #${pr} was not found`);
      if (meta.state !== 'OPEN') {
        process.stdout.write(`PR #${pr} is ${meta.state}; nothing to revoke.\n`);
        return;
      }
      const approvalLabels = [
        config.reviewLabel, config.architectureApprovedLabel, config.screensApprovedLabel, config.mergeLabel,
      ];
      const present = meta.labels.filter((label) => approvalLabels.includes(label));
      if (present.length === 0) {
        process.stdout.write(`PR #${pr}: no approval labels to clear on ${event}.\n`);
        return;
      }
      editPrLabels(repo, pr, { remove: present });
      const message = [
        '## Approvals reset — new head',
        '',
        `A ${event === 'synchronize' ? 'new commit was pushed to' : 'reopened'} PR #${pr} (now at head \`${meta.headRefOid}\`).`,
        '',
        `Removed head-bound approval labels: ${present.map((label) => `\`${label}\``).join(', ')}.`,
        '',
        'Previous review, screenshot and merge approvals are stale and are ignored by the gate. Re-run review at the new head, re-approve screenshots if the manifest covers a UI change, then the reviewer runs `agent-gate.mjs approve-merge --pr ' + pr + '`.',
        '',
      ].join('\n');
      postPrComment(repo, pr, message);
      process.stdout.write(`PR #${pr}: cleared approval labels [${present.join(', ')}] after ${event}; re-approval required at head ${meta.headRefOid}.\n`);
      return;
    }

    let context;
    let result;
    try {
      const meta = getPrMeta(repo, pr);
      if (!meta) throw new Error(`PR #${pr} was not found`);
      const loaded = loadGateContext(repo, pr);
      context = loaded.context;
      result = evaluateGate(context, { stage: 'merge' });
    } catch (error) {
      revokeOnEvaluationError({ repo, pr, config, auto, error });
      throw error;
    }
    const head = context.pr.headRefOid;

    if (!result.eligible) {
      const mergeLabelPresent = context.pr.labels.includes(config.mergeLabel);
      if (mergeLabelPresent) {
        editPrLabels(repo, pr, { remove: [config.mergeLabel] });
        const message = [
          '## Auto-merge declined — evidence incomplete',
          '',
          `The merge gate is **not satisfied** at head \`${head}\`; \`${config.mergeLabel}\` was removed. PR #${pr} was **not merged**.`,
          '',
          failuresList(result),
          '',
          'Reviewer / merger: fix the evidence at this head (or ask the coder for a fix commit, then re-approve at the new head) and run `agent-gate.mjs approve-merge --pr ' + pr + '` again. Do not bypass the gate.',
          '',
        ].join('\n');
        postPrComment(repo, pr, message);
        appendStepSummary(gateMarkdown(result, 'Auto-merge declined'));
        process.stdout.write(`PR #${pr}: gate not satisfied; removed ${config.mergeLabel} and posted the blocking reasons.\n${formatGateResult(result)}\n`);
      } else {
        appendStepSummary(gateMarkdown(result, 'Merge gate evaluated'));
        process.stdout.write(`PR #${pr}: gate not satisfied and no ${config.mergeLabel} label; nothing to merge.\n${formatGateResult(result)}\n`);
      }
      if (!auto) process.exitCode = 1;
      return;
    }

    // Eligible. Merge with an atomic head-SHA guard.
    let merge;
    try {
      merge = mergePr({
        repo,
        pr,
        sha: head,
        method: config.mergeMethod ?? 'squash',
        deleteBranch: config.deleteBranchOnMerge === true,
        headRefName: context.pr.headRefName,
      });
    } catch (error) {
      // Head may have moved between evaluation and merge, or a conflicting state appeared.
      try {
        const currentMeta = getPrMeta(repo, pr);
        if (currentMeta?.state === 'OPEN' && currentMeta.labels.includes(config.mergeLabel)) {
          editPrLabels(repo, pr, { remove: [config.mergeLabel] });
          postPrComment(repo, pr, [
            '## Auto-merge failed — approval revoked',
            '',
            `The gate passed at head \`${head}\`, but merging failed: ${escapeCommentText(error.message)}`,
            '',
            `\`${config.mergeLabel}\` was removed. Re-evaluate at the current head and re-approve: \`agent-gate.mjs evaluate --pr ${pr}\` then \`agent-gate.mjs approve-merge --pr ${pr}\`.`,
            '',
          ].join('\n'));
        }
      } catch {
        // Best-effort cleanup only; surface the original merge error below.
      }
      throw error;
    }
    if (!merge.merged) throw new Error(`Merge command returned without a MERGED state for PR #${pr}.`);
    const commentLines = [
      '## Merged by evidence gate',
      '',
      `PR #${pr} was merged at head \`${head}\` (merge commit \`${merge.mergeCommit ?? 'n/a'}\`, strategy ${config.mergeMethod ?? 'squash'}).`,
      '',
      'Verified at the exact head:',
      '',
      ...result.checks.filter((check) => !check.skipped && check.ok).map((check) => `- \`${check.id}\`: ${check.detail}`),
      '',
    ];
    if (runUrl) commentLines.push(`Workflow run: ${runUrl}`, '');
    commentLines.push('Next: conductor runs `agent-board.mjs complete` for the linked issue and registers screenshot evidence if this was a UI PR.', '');
    postPrComment(repo, pr, commentLines.join('\n'));
    appendStepSummary(gateMarkdown(result, 'Merged by evidence gate'));
    if (args.json) {
      printJson({ ok: true, action: 'merged', pr, head, merge, checks: result.checks });
    } else {
      process.stdout.write(`PR #${pr} merged at head ${head} (merge commit ${merge.mergeCommit ?? 'n/a'}).\n`);
    }
    return;
  }

  fail(`Unknown command: ${command}\n\n${USAGE}`);
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exit(1);
});
