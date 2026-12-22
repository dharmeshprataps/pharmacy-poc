#!/usr/bin/env node
// Record reviewer / architect decisions on a PR as head-bound comment markers.
//
//   node scripts/agent-review.mjs approve --pr 12 [--summary "..."]
//   node scripts/agent-review.mjs request-changes --pr 12 --summary "..."
//   node scripts/agent-review.mjs request-architecture --pr 12 --reason "..."
//   node scripts/agent-review.mjs architect-signoff --pr 12 [--summary "..."] [--scope "..."]
//   node scripts/agent-review.mjs architect-changes --pr 12 --summary "..."
//
// Roles: reviewer (low effort) uses approve / request-changes /
// request-architecture. Architect (high effort, only woken on reviewer request)
// uses architect-signoff / architect-changes. These commands are the only
// supported way to create the approval evidence the merge gate reads.
//
// Every marker binds the exact current PR head SHA. A new commit invalidates
// all existing approvals. The coder must never run these commands.

import {
  parseArgs, loadConfig, loadTaxonomy, printJson, fail, asInt,
} from './agent-lib/runtime.mjs';
import {
  ghJson, resolveRepo, ensureNamedLabels, editPrLabels, postPrComment,
} from './agent-lib/github.mjs';
import { formatMarker } from './agent-lib/markers.mjs';
import { escapeCommentText, isoNow, shortSha } from './agent-lib/common.mjs';

const USAGE = `Usage: node scripts/agent-review.mjs <command> --pr <number> [options]

Commands:
  approve               Reviewer approval (posts dsh:review approved + adds review:approved)
  request-changes       Reviewer changes requested (posts dsh:review changes-requested; clears review/merge labels)
  request-architecture  Reviewer requests architecture review (posts dsh:architecture-request; adds architecture:required)
  architect-signoff     Architect approves (posts dsh:architecture-signoff approved; swaps to architecture:approved)
  architect-changes     Architect requests changes (posts dsh:architecture-signoff changes-requested)

Options:
  --pr <number>         Pull request number (required)
  --summary <text>      Reviewer/architect summary (required for request-*; optional for approve/signoff)
  --reason <text>       Reason for the architecture request (alias: --summary)
  --scope <text>        Architecture signoff scope (optional)
  --repo <owner/name>   Repository (default: docs/agent-ops/config.json)
  --json                Machine-readable output
  --help                Show this help
`;

function getPr(repo, pr, { requireReady = false } = {}) {
  const meta = ghJson([
    'pr', 'view', String(pr), '--repo', repo, '--json',
    'number,url,state,isDraft,headRefOid,headRefName,baseRefName,title,labels',
  ]);
  if (!meta) throw new Error(`PR #${pr} was not found`);
  if (meta.state !== 'OPEN') throw new Error(`PR #${pr} is ${meta.state}; approval evidence can only be recorded on an open PR.`);
  if (requireReady && meta.isDraft === true) {
    throw new Error(`PR #${pr} is a draft; mark it ready for review before recording approval evidence (approvals bind the final head).`);
  }
  meta.labels = (meta.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name));
  return meta;
}

function requiredText(value, flag) {
  if (value === undefined || value === true || String(value).trim().length === 0) {
    throw new Error(`${flag} is required`);
  }
  return String(value).trim();
}

function recordFor({ repo, pr, meta, kind, payload, comment, labelsAdd = [], labelsRemove = [] }) {
  const marker = formatMarker(kind, payload);
  postPrComment(repo, pr, `${comment}\n\n${marker}\n`);
  const labelResult = editPrLabels(repo, pr, { add: labelsAdd, remove: labelsRemove });
  return { labels: labelResult };
}

function decisionComment({ title, pr, meta, rows, summary, footer }) {
  const lines = [
    `## ${title}`,
    '',
    `PR #${pr} · head \`${meta.headRefOid}\` · ${meta.url}`,
    '',
  ];
  if (summary) lines.push(escapeCommentText(summary), '');
  lines.push('| Field | Value |', '| --- | --- |');
  for (const [key, value] of Object.entries(rows)) {
    lines.push(`| ${key} | ${String(value).replaceAll('|', '\\|')} |`);
  }
  lines.push('', footer, '');
  return lines.join('\n');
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
  const modelLine = 'DeepSeek V4.1-Flash (`deepseek-account/deepseek-flash`, reasoning_effort low)';
  const footer = 'This comment is head-bound approval evidence for the single-account merge gate (`docs/agent-ops/GITHUB-WORKFLOW.md`). Any new commit invalidates it.';

  if (command === 'approve') {
    const meta = getPr(repo, pr, { requireReady: true });
    const summary = args.summary && args.summary !== true
      ? String(args.summary).trim()
      : `Reviewer reviewed the diff at head ${shortSha(meta.headRefOid)} against the linked issue, acceptance criteria and tests; no blocking findings.`;
    const payload = {
      v: 1, pr, head: meta.headRefOid, decision: 'approved', role: 'reviewer', at: now, summary,
    };
    ensureNamedLabels(repo, taxonomy, [config.reviewLabel]);
    const comment = decisionComment({
      title: 'Reviewer approval — APPROVED',
      pr,
      meta,
      rows: {
        Role: '`reviewer`',
        Decision: '`approved`',
        'PR head': `\`${meta.headRefOid}\``,
        Timestamp: `\`${now}\``,
        Model: modelLine,
      },
      summary,
      footer,
    });
    recordFor({ repo, pr, meta, kind: 'review', payload, comment, labelsAdd: [config.reviewLabel] });
    if (args.json) printJson({ ok: true, action: 'review-approved', pr, head: meta.headRefOid, summary });
    else process.stdout.write(`Reviewer approval recorded for PR #${pr} at head ${meta.headRefOid}.\nNext: conductor approves screenshots (if screens:required); then, once every pre-merge condition passes, the reviewer records merge approval (approve-merge) and executes the gate merge under user-delegated merge authority.\n`);
    return;
  }

  if (command === 'request-changes') {
    const meta = getPr(repo, pr);
    const summary = requiredText(args.summary, '--summary');
    const payload = {
      v: 1, pr, head: meta.headRefOid, decision: 'changes-requested', role: 'reviewer', at: now, summary,
    };
    const comment = decisionComment({
      title: 'Reviewer decision — CHANGES REQUESTED',
      pr,
      meta,
      rows: {
        Role: '`reviewer`',
        Decision: '`changes-requested`',
        'PR head': `\`${meta.headRefOid}\``,
        Timestamp: `\`${now}\``,
        Model: modelLine,
      },
      summary,
      footer,
    });
    const result = recordFor({
      repo, pr, meta, kind: 'review', payload, comment,
      labelsRemove: [config.reviewLabel, config.mergeLabel],
    });
    if (args.json) printJson({ ok: true, action: 'review-changes-requested', pr, head: meta.headRefOid, summary, labels: result.labels });
    else process.stdout.write(`Changes requested on PR #${pr} at head ${meta.headRefOid}. Review/merge labels cleared; coder must push a new commit and re-request review.\n`);
    return;
  }

  if (command === 'request-architecture') {
    const meta = getPr(repo, pr);
    const reason = requiredText(args.reason ?? args.summary, '--reason');
    const payload = {
      v: 1, pr, head: meta.headRefOid, decision: 'requested', role: 'reviewer', at: now, reason,
    };
    ensureNamedLabels(repo, taxonomy, [config.architectureRequiredLabel]);
    const comment = decisionComment({
      title: 'Architecture review requested',
      pr,
      meta,
      rows: {
        Role: '`reviewer`',
        Decision: '`requested`',
        'PR head': `\`${meta.headRefOid}\``,
        Timestamp: `\`${now}\``,
        Model: modelLine,
      },
      summary: reason,
      footer: 'Architect (high reasoning effort) is woken only for this request. Signoff is recorded with `agent-review.mjs architect-signoff --pr <N>`. The merge gate now requires an architect signoff at the exact head.',
    });
    const result = recordFor({
      repo, pr, meta, kind: 'architecture-request', payload, comment,
      labelsAdd: [config.architectureRequiredLabel],
      labelsRemove: [config.architectureApprovedLabel, config.mergeLabel],
    });
    if (args.json) printJson({ ok: true, action: 'architecture-requested', pr, head: meta.headRefOid, reason, labels: result.labels });
    else process.stdout.write(`Architecture review requested on PR #${pr} at head ${meta.headRefOid}. Label architecture:required added, architecture:approved/merge:approved cleared.\nConductor: wake the architect (high effort) and assign it the review task.\n`);
    return;
  }

  if (command === 'architect-signoff') {
    const meta = getPr(repo, pr, { requireReady: true });
    const archLabels = [config.architectureRequiredLabel, config.architectureApprovedLabel];
    if (!meta.labels.some((label) => archLabels.includes(label))) {
      throw new Error(
        `Architecture review was not requested on PR #${pr} (no architecture:required / architecture:approved label). The architect must only be woken when the reviewer requests a major-change review.`,
      );
    }
    const summary = args.summary && args.summary !== true
      ? String(args.summary).trim()
      : `Architect reviewed the major change at head ${shortSha(meta.headRefOid)}; boundaries, contracts and data-integrity risks are acceptable.`;
    const payload = {
      v: 1, pr, head: meta.headRefOid, decision: 'approved', role: 'architect', at: now, summary,
    };
    if (args.scope && args.scope !== true) payload.scope = String(args.scope).trim();
    ensureNamedLabels(repo, taxonomy, [config.architectureApprovedLabel]);
    const comment = decisionComment({
      title: 'Architect signoff — APPROVED',
      pr,
      meta,
      rows: {
        Role: '`architect`',
        Decision: '`approved`',
        'PR head': `\`${meta.headRefOid}\``,
        Timestamp: `\`${now}\``,
        Scope: payload.scope ?? '(whole change)',
        Model: 'DeepSeek V4.1-Flash (`deepseek-account/deepseek-flash`, reasoning_effort high)',
      },
      summary,
      footer,
    });
    const result = recordFor({
      repo, pr, meta, kind: 'architecture-signoff', payload, comment,
      labelsAdd: [config.architectureApprovedLabel],
      labelsRemove: [config.architectureRequiredLabel],
    });
    if (args.json) printJson({ ok: true, action: 'architecture-signoff', pr, head: meta.headRefOid, summary, labels: result.labels });
    else process.stdout.write(`Architect signoff recorded for PR #${pr} at head ${meta.headRefOid}. Labels swapped to architecture:approved.\n`);
    return;
  }

  if (command === 'architect-changes') {
    const meta = getPr(repo, pr);
    const archLabels = [config.architectureRequiredLabel, config.architectureApprovedLabel];
    if (!meta.labels.some((label) => archLabels.includes(label))) {
      throw new Error(`Architecture review was not requested on PR #${pr}; the architect must not act without a reviewer request.`);
    }
    const summary = requiredText(args.summary, '--summary');
    const payload = {
      v: 1, pr, head: meta.headRefOid, decision: 'changes-requested', role: 'architect', at: now, summary,
    };
    ensureNamedLabels(repo, taxonomy, [config.architectureRequiredLabel]);
    const comment = decisionComment({
      title: 'Architect decision — CHANGES REQUESTED',
      pr,
      meta,
      rows: {
        Role: '`architect`',
        Decision: '`changes-requested`',
        'PR head': `\`${meta.headRefOid}\``,
        Timestamp: `\`${now}\``,
        Model: 'DeepSeek V4.1-Flash (`deepseek-account/deepseek-flash`, reasoning_effort high)',
      },
      summary,
      footer,
    });
    const result = recordFor({
      repo, pr, meta, kind: 'architecture-signoff', payload, comment,
      labelsAdd: [config.architectureRequiredLabel],
      labelsRemove: [config.architectureApprovedLabel, config.mergeLabel],
    });
    if (args.json) printJson({ ok: true, action: 'architecture-changes-requested', pr, head: meta.headRefOid, summary, labels: result.labels });
    else process.stdout.write(`Architecture changes requested on PR #${pr} at head ${meta.headRefOid}. architecture:required remains; architecture:approved and merge:approved cleared.\n`);
    return;
  }

  fail(`Unknown command: ${command}\n\n${USAGE}`);
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exit(1);
});
