#!/usr/bin/env node
// Screenshot manifest + per-screen conductor approval registry for UI PRs.
//
//   node scripts/agent-screens.mjs manifest --pr 12 [--dir docs/agent-ops/screens/pr-12] [--force]
//   node scripts/agent-screens.mjs validate --pr 12 [--local-dir <dir>]
//   node scripts/agent-screens.mjs status --pr 12
//   node scripts/agent-screens.mjs approve --pr 12 --all [--note "..."]
//   node scripts/agent-screens.mjs approve --pr 12 --screen counter-billing [--note "..."]
//   node scripts/agent-screens.mjs reject --pr 12 --screen counter-billing --note "reason"
//   node scripts/agent-screens.mjs register --pr 12        # after merge: append to registry.json
//
// Manifest: docs/agent-ops/screens/pr-<N>/manifest.json (+ PNGs in the same dir).
// Approvals: `dsh:screens` PR comments bound to the exact PR head SHA and each
// screen's sha256 + route + viewport. See docs/agent-ops/SCREEN-APPROVAL.md.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseArgs, loadConfig, loadTaxonomy, printJson, fail, asInt, readJson, writeJson,
  REPO_ROOT, splitList,
} from './agent-lib/runtime.mjs';
import {
  resolveRepo, ensureNamedLabels, editPrLabels, postPrComment, buildPrContext,
  fetchManifest, getPrMeta, compareCommits,
} from './agent-lib/github.mjs';
import {
  buildManifest, validateManifest, hashLocalImages, evaluateScreenApprovals,
  describeScreenStatuses, evaluateCaptureHead,
} from './agent-lib/screens-core.mjs';
import { formatMarker, collectMarkers } from './agent-lib/markers.mjs';
import { escapeCommentText, isHex40, isoNow, shortSha } from './agent-lib/common.mjs';

const USAGE = `Usage: node scripts/agent-screens.mjs <command> --pr <number> [options]

Commands:
  manifest   Build manifest.json + sha256 values from screens.json + images in the screen dir
  validate   Validate manifest + image hashes (remote at PR head, or --local-dir)
  status     Show per-screen approval status for the current PR head
  approve    Conductor approval for one screen or --all (posts dsh:screens marker)
  reject     Conductor rejection for named screen(s); requires --note
  register   After merge, append the approved evidence to screens/registry.json

Options:
  --pr <number>        Pull request number (required)
  --dir <path>         Screen directory (default: docs/agent-ops/screens/pr-<N>)
  --input <file>       Capture descriptor for manifest (default: <dir>/screens.json)
  --head <sha>         Capture commit SHA (default: git rev-parse HEAD)
  --force              manifest: overwrite an existing manifest.json
  --local-dir <path>   validate: validate a local screen directory instead of GitHub
  --all                approve: approve every screen in the manifest
  --screen <id>        approve/reject: screen id (repeatable or comma-separated)
  --note <text>        approve/reject: human note recorded with the decision
  --registry <path>    register: registry file (default: docs/agent-ops/screens/registry.json)
  --repo <owner/name>  Repository (default: docs/agent-ops/config.json)
  --json               Machine-readable output
  --help               Show this help
`;

function gitHead() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

function resolveScreenDir(args, pr) {
  if (args.dir && args.dir !== true) return path.resolve(process.cwd(), String(args.dir));
  return path.join(REPO_ROOT, 'docs', 'agent-ops', 'screens', `pr-${pr}`);
}

function openPr(repo, pr, { requireReady = false } = {}) {
  const meta = getPrMeta(repo, pr);
  if (!meta) throw new Error(`PR #${pr} was not found`);
  if (meta.state !== 'OPEN') throw new Error(`PR #${pr} is ${meta.state}; screenshot approvals can only be recorded on an open PR.`);
  if (requireReady && meta.isDraft === true) {
    throw new Error(`PR #${pr} is a draft; mark it ready for review before approving screenshots (approvals bind the exact head).`);
  }
  return meta;
}

function validateRemote({ repo, pr, head, config }) {
  const manifest = fetchManifest(repo, pr, head, config);
  if (!manifest.exists) {
    return { manifest, validation: { ok: false, errors: [`manifest not found at ${manifest.path} on head ${shortSha(head)}`], screens: [] } };
  }
  if (manifest.error) {
    return { manifest, validation: { ok: false, errors: [`manifest is not valid JSON: ${manifest.error}`], screens: [] } };
  }
  const validation = validateManifest(manifest.data, { pr, imageHashes: manifest.imageHashes });
  const relation = isHex40(manifest.data.head)
    ? compareCommits(repo, manifest.data.head, head)
    : { ok: false, base: manifest.data.head ?? null, head, error: 'manifest.head is not a 40-character lowercase commit SHA' };
  const capture = evaluateCaptureHead({ manifest: manifest.data, relation, manifestPath: manifest.path });
  return { manifest, validation, capture };
}

function decisionEntries(screens, decision, now, note) {
  return screens.map((screen) => {
    const entry = {
      id: screen.id,
      sha256: screen.sha256,
      route: screen.route,
      viewport: screen.viewport,
      decision,
      at: now,
    };
    if (note) entry.note = note;
    return entry;
  });
}

function approvalComment({ title, pr, url, head, entries, note, footer }) {
  const lines = [
    `## ${title}`,
    '',
    `PR #${pr} · head \`${head}\` · ${url}`,
    '',
    '| Screen | Route | Viewport | sha256 | Decision | Decided at |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const entry of entries) {
    lines.push(`| \`${entry.id}\` | \`${entry.route}\` | \`${entry.viewport}\` | \`${entry.sha256.slice(0, 16)}…\` | ${entry.decision} | ${entry.at} |`);
  }
  lines.push('');
  if (note) lines.push(`Conductor note: ${escapeCommentText(note)}`, '');
  lines.push(footer, '');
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

  if (command === 'manifest') {
    const dir = resolveScreenDir(args, pr);
    const inputPath = args.input && args.input !== true ? path.resolve(dir, String(args.input)) : path.join(dir, 'screens.json');
    const outputPath = path.join(dir, 'manifest.json');
    if (fs.existsSync(outputPath) && args.force !== true) {
      throw new Error(`${outputPath} already exists; pass --force to regenerate it (this changes the evidence and invalidates approvals if committed).`);
    }
    if (!fs.existsSync(inputPath)) throw new Error(`capture descriptor not found: ${inputPath}`);
    const input = readJson(inputPath);
    const head = args.head && args.head !== true ? String(args.head) : gitHead();
    const now = args.now && args.now !== true ? String(args.now) : isoNow();
    const manifest = buildManifest({
      pr,
      head,
      input,
      dir,
      now,
      generator: 'scripts/agent-screens.mjs manifest',
    });
    writeJson(outputPath, manifest);
    const rel = path.relative(process.cwd(), outputPath) || outputPath;
    process.stdout.write(`Wrote ${rel} (${manifest.screens.length} screen(s), capture head ${shortSha(head)}).\n`);
    for (const screen of manifest.screens) {
      process.stdout.write(`  ${screen.id.padEnd(28)} ${screen.route.padEnd(28)} ${screen.viewport}  sha256=${screen.sha256.slice(0, 16)}…\n`);
    }
    process.stdout.write(`Next: commit the manifest + images, apply label ${config.screensRequiredLabel} to PR #${pr}, then conductor runs: node scripts/agent-screens.mjs status --pr ${pr}\n`);
    return;
  }

  if (command === 'validate') {
    if (args['local-dir'] && args['local-dir'] !== true) {
      const dir = path.resolve(process.cwd(), String(args['local-dir']));
      const manifestPath = path.join(dir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) throw new Error(`manifest not found: ${manifestPath}`);
      const data = readJson(manifestPath);
      const imageHashes = hashLocalImages(data, dir);
      const validation = validateManifest(data, { pr, imageHashes });
      if (args.json) printJson({ pr, dir, validation });
      else if (validation.ok) process.stdout.write(`Manifest OK: ${validation.screens.length} screen(s), local image hashes match (${manifestPath}).\n`);
      else {
        process.stderr.write(`Manifest INVALID (${manifestPath}):\n`);
        for (const error of validation.errors) process.stderr.write(`  - ${error}\n`);
      }
      if (!validation.ok) process.exitCode = 1;
      return;
    }
    const meta = getPrMeta(repo, pr);
    if (!meta) throw new Error(`PR #${pr} was not found`);
    const { manifest, validation, capture } = validateRemote({ repo, pr, head: meta.headRefOid, config });
    if (args.json) printJson({ pr, head: meta.headRefOid, manifestPath: manifest.path, validation, capture });
    else if (validation.ok && capture.ok) process.stdout.write(`Manifest OK at PR #${pr} head ${shortSha(meta.headRefOid)}: ${validation.screens.length} screen(s), image hashes match (${manifest.path}).\n${capture.detail}\n`);
    else if (validation.ok) {
      process.stderr.write(`Manifest content OK, but capture-head binding FAILED at PR #${pr} head ${shortSha(meta.headRefOid)}:\n`);
      for (const error of capture.errors) process.stderr.write(`  - ${error}\n`);
    }
    else {
      process.stderr.write(`Manifest INVALID at PR #${pr} head ${shortSha(meta.headRefOid)}:\n`);
      for (const error of validation.errors) process.stderr.write(`  - ${error}\n`);
    }
    if (!validation.ok || !capture.ok) process.exitCode = 1;
    return;
  }

  if (command === 'status') {
    const meta = getPrMeta(repo, pr);
    if (!meta) throw new Error(`PR #${pr} was not found`);
    const ctx = buildPrContext({ repo, pr, config });
    const head = ctx.pr.headRefOid;
    const manifest = ctx.manifest;
    let validation = { ok: false, errors: ['manifest missing'], screens: [] };
    if (manifest.exists) {
      validation = manifest.error
        ? { ok: false, errors: [`manifest is not valid JSON: ${manifest.error}`], screens: [] }
        : validateManifest(manifest.data, { pr, imageHashes: manifest.imageHashes });
    } else {
      validation.errors = [`manifest not found at ${manifest.path}`];
    }
    const approval = validation.ok
      ? evaluateScreenApprovals({ manifest: manifest.data, markers: collectMarkers(ctx.commentItems).markers, pr, head, authorizedActors: ctx.authorizedActors })
      : { ok: false, screens: [], errors: [], approvedCount: 0, total: 0, warnings: [] };
    const capture = validation.ok
      ? evaluateCaptureHead({ manifest: manifest.data, relation: manifest.capture, manifestPath: manifest.path })
      : { ok: false, detail: 'Capture-head binding cannot be evaluated until the manifest is valid.', errors: [] };
    const labels = ctx.pr.labels;
    if (args.json) {
      printJson({
        pr,
        head,
        manifestPath: manifest.path,
        manifestExists: manifest.exists,
        validation,
        capture,
        labels,
        screensRequired: labels.includes(config.screensRequiredLabel) || labels.includes(config.screensApprovedLabel) || manifest.exists,
        approval,
      });
    } else {
      process.stdout.write(`Screenshot status for PR #${pr} at head ${head}\n`);
      process.stdout.write(`Manifest: ${manifest.path} — ${validation.ok ? `valid, ${validation.screens.length} screen(s)` : 'INVALID'}\n`);
      if (!validation.ok) for (const error of validation.errors) process.stdout.write(`  - ${error}\n`);
      if (manifest.exists) process.stdout.write(`Capture head: ${capture.ok ? 'OK' : 'FAIL'} — ${capture.detail}\n`);
      if (validation.ok) {
        process.stdout.write(`Approval: ${approval.approvedCount}/${approval.total} screen(s) approved at this head\n`);
        process.stdout.write(`${describeScreenStatuses(approval)}\n`);
      }
      const state = labels.includes(config.screensApprovedLabel)
        ? config.screensApprovedLabel
        : labels.includes(config.screensRequiredLabel)
          ? config.screensRequiredLabel
          : '(no screens:* label)';
      process.stdout.write(`Labels: ${state}\n`);
    }
    if (!validation.ok || !approval.ok || !capture.ok) process.exitCode = 1;
    return;
  }

  if (command === 'approve') {
    const meta = openPr(repo, pr, { requireReady: true });
    const ctx = buildPrContext({ repo, pr, config });
    const head = ctx.pr.headRefOid;
    if (meta.headRefOid !== head) throw new Error('PR head changed while reading evidence; re-run the command.');
    const manifest = ctx.manifest;
    if (!manifest.exists) {
      throw new Error(`No screenshot manifest at ${manifest.path} on head ${shortSha(head)}; the coder must add one before screenshots can be approved.`);
    }
    if (manifest.error) throw new Error(`Screenshot manifest is not valid JSON: ${manifest.error}`);
    const validation = validateManifest(manifest.data, { pr, imageHashes: manifest.imageHashes });
    if (!validation.ok) throw new Error(`Screenshot manifest is invalid:\n  - ${validation.errors.join('\n  - ')}`);
    const capture = evaluateCaptureHead({ manifest: manifest.data, relation: manifest.capture, manifestPath: manifest.path });
    if (!capture.ok) {
      throw new Error(`Screenshot capture head is stale; refusing to approve screens until the coder re-captures at the current head:\n  - ${capture.errors.join('\n  - ')}`);
    }

    const requested = splitList(args.screen);
    let targets;
    if (args.all === true) {
      targets = manifest.data.screens;
    } else {
      if (requested.length === 0) throw new Error('pass --all or one or more --screen <id> values.');
      const byId = new Map(manifest.data.screens.map((screen) => [screen.id, screen]));
      const unknown = requested.filter((id) => !byId.has(id));
      if (unknown.length > 0) throw new Error(`Unknown screen id(s): ${unknown.join(', ')}. Manifest has: ${manifest.data.screens.map((s) => s.id).join(', ')}`);
      targets = requested.map((id) => byId.get(id));
    }
    const now = isoNow();
    const note = args.note && args.note !== true ? String(args.note).trim() : '';
    const entries = decisionEntries(targets, 'approved', now, note);
    const payload = { v: 1, pr, head, role: 'conductor', at: now, screens: entries };
    if (note) payload.note = note;
    const comment = approvalComment({
      title: 'Conductor screenshot approval — APPROVED',
      pr,
      url: meta.url,
      head,
      entries,
      note,
      footer: 'Per-screen approval evidence for the single-account merge gate. Each decision binds the exact PR head and the screen sha256/route/viewport. Any new commit invalidates these approvals; re-capture and re-approve. See `docs/agent-ops/SCREEN-APPROVAL.md`.',
    });
    ensureNamedLabels(repo, taxonomy, [config.screensRequiredLabel, config.screensApprovedLabel]);
    postPrComment(repo, pr, `${comment}\n\n${formatMarker('screens', payload)}\n`);

    // Re-read comments so the new approval counts, then update labels.
    const after = buildPrContext({ repo, pr, config });
    if (after.pr.headRefOid !== head) {
      throw new Error(`PR head changed from ${shortSha(head)} to ${shortSha(after.pr.headRefOid)} while approving; the approval just posted is stale. Re-capture at the new head.`);
    }
    const approval = evaluateScreenApprovals({
      manifest: manifest.data,
      markers: collectMarkers(after.commentItems).markers,
      pr,
      head,
      authorizedActors: after.authorizedActors,
    });
    let labelResult;
    if (approval.ok) {
      labelResult = editPrLabels(repo, pr, { add: [config.screensApprovedLabel], remove: [config.screensRequiredLabel] });
    } else {
      labelResult = editPrLabels(repo, pr, { add: [config.screensRequiredLabel], remove: [config.screensApprovedLabel] });
    }
    const remaining = approval.screens.filter((screen) => screen.status !== 'approved').map((screen) => screen.id);
    if (args.json) {
      printJson({ ok: true, action: 'screens-approved', pr, head, approvedNow: entries.map((entry) => entry.id), approval, labels: labelResult });
    } else {
      process.stdout.write(`Recorded conductor approval for ${entries.length} screen(s) on PR #${pr} at head ${head}.\n`);
      process.stdout.write(`Approval status: ${approval.approvedCount}/${approval.total} approved at this head.\n`);
      if (remaining.length > 0) process.stdout.write(`Still awaiting approval: ${remaining.join(', ')}. Label ${config.screensRequiredLabel} remains.\n`);
      else process.stdout.write(`All screens approved. Labels: ${config.screensApprovedLabel} added, ${config.screensRequiredLabel} removed.\nNext: the reviewer runs the pre-merge gate and approve-merge under user-delegated merge authority (conductor may precheck).\n`);
    }
    return;
  }

  if (command === 'reject') {
    const meta = openPr(repo, pr);
    const ctx = buildPrContext({ repo, pr, config });
    const head = ctx.pr.headRefOid;
    const manifest = ctx.manifest;
    if (!manifest.exists) throw new Error(`No screenshot manifest at ${manifest.path} on head ${shortSha(head)}.`);
    if (manifest.error) throw new Error(`Screenshot manifest is not valid JSON: ${manifest.error}`);
    const validation = validateManifest(manifest.data, { pr, imageHashes: manifest.imageHashes });
    if (!validation.ok) throw new Error(`Screenshot manifest is invalid:\n  - ${validation.errors.join('\n  - ')}`);
    const requested = splitList(args.screen);
    if (requested.length === 0) throw new Error('--screen <id> is required for rejection.');
    const byId = new Map(manifest.data.screens.map((screen) => [screen.id, screen]));
    const unknown = requested.filter((id) => !byId.has(id));
    if (unknown.length > 0) throw new Error(`Unknown screen id(s): ${unknown.join(', ')}.`);
    const note = args.note && args.note !== true ? String(args.note).trim() : '';
    if (!note) throw new Error('--note "<what is wrong>" is required when rejecting a screen.');
    const now = isoNow();
    const entries = decisionEntries(requested.map((id) => byId.get(id)), 'rejected', now, note);
    const payload = { v: 1, pr, head, role: 'conductor', at: now, screens: entries, note };
    const comment = approvalComment({
      title: 'Conductor screenshot approval — REJECTED',
      pr,
      url: meta.url,
      head,
      entries,
      note,
      footer: 'Rejected screens are not approved for merge. Coder: fix, push a new commit, recapture the manifest at the new head and ask the conductor to re-review. See `docs/agent-ops/SCREEN-APPROVAL.md`.',
    });
    ensureNamedLabels(repo, taxonomy, [config.screensRequiredLabel, config.screensApprovedLabel]);
    postPrComment(repo, pr, `${comment}\n\n${formatMarker('screens', payload)}\n`);
    const labelResult = editPrLabels(repo, pr, {
      add: [config.screensRequiredLabel],
      remove: [config.screensApprovedLabel, config.mergeLabel],
    });
    if (args.json) printJson({ ok: true, action: 'screens-rejected', pr, head, rejected: requested, labels: labelResult });
    else process.stdout.write(`Rejected screen(s) ${requested.join(', ')} on PR #${pr} at head ${head}. Label ${config.screensRequiredLabel} kept; ${config.screensApprovedLabel} and ${config.mergeLabel} cleared.\n`);
    return;
  }

  if (command === 'register') {
    const meta = getPrMeta(repo, pr);
    if (!meta) throw new Error(`PR #${pr} was not found`);
    if (meta.state !== 'MERGED') throw new Error(`PR #${pr} is ${meta.state}; register only runs after the PR is merged.`);
    const ctx = buildPrContext({ repo, pr, config });
    const head = ctx.pr.headRefOid;
    const manifest = ctx.manifest;
    if (!manifest.exists || manifest.error) throw new Error(`Cannot register: manifest missing or unreadable at ${manifest.path}@${shortSha(head)}.`);
    const validation = validateManifest(manifest.data, { pr, imageHashes: manifest.imageHashes });
    if (!validation.ok) throw new Error(`Cannot register: manifest invalid: ${validation.errors.join('; ')}`);
    const approval = evaluateScreenApprovals({
      manifest: manifest.data,
      markers: collectMarkers(ctx.commentItems).markers,
      pr,
      head,
      authorizedActors: ctx.authorizedActors,
    });
    if (!approval.ok) throw new Error(`Cannot register: per-screen approvals are incomplete at the merged head: ${approval.errors.join('; ')}`);
    const approvalById = new Map(approval.screens.map((screen) => [screen.id, screen]));
    const now = isoNow();
    const registryArg = args.registry && args.registry !== true ? String(args.registry) : config.screenRegistryPath;
    const registryPath = path.isAbsolute(registryArg) ? registryArg : path.join(REPO_ROOT, registryArg);
    let registry = { schemaVersion: 1, updatedAt: null, entries: [] };
    if (fs.existsSync(registryPath)) {
      registry = readJson(registryPath);
      if (!Array.isArray(registry.entries)) registry.entries = [];
    }
    const entry = {
      pr,
      title: meta.title,
      prUrl: meta.url,
      head,
      mergeCommit: meta.mergeCommit?.oid ?? null,
      mergedAt: meta.mergedAt ?? null,
      manifestPath: manifest.path,
      manifestSha256: manifest.rawSha256,
      approvedAt: approval.screens.map((screen) => screen.approvedAt).filter(Boolean).sort().at(-1) ?? null,
      recordedAt: now,
      screens: manifest.data.screens.map((screen) => {
        const status = approvalById.get(screen.id);
        return {
          id: screen.id,
          title: screen.title,
          route: screen.route,
          viewport: screen.viewport,
          image: screen.image,
          sha256: screen.sha256,
          decision: 'approved',
          approvedAt: status?.approvedAt ?? null,
          approvedBy: status?.approvedBy ?? null,
          commentUrl: status?.commentUrl ?? null,
        };
      }),
    };
    registry.schemaVersion = 1;
    registry.entries = registry.entries.filter((existing) => existing.pr !== pr);
    registry.entries.push(entry);
    registry.entries.sort((a, b) => a.pr - b.pr);
    registry.updatedAt = now;
    writeJson(registryPath, registry);
    const rel = path.relative(process.cwd(), registryPath) || registryPath;
    if (args.json) printJson({ ok: true, action: 'screens-registered', pr, head, registry: rel, entry });
    else process.stdout.write(`Registered screenshot evidence for merged PR #${pr} in ${rel} (${entry.screens.length} screen(s)). Commit the registry update on main via the next housekeeping PR.\n`);
    return;
  }

  fail(`Unknown command: ${command}\n\n${USAGE}`);
}

main().catch((error) => {
  process.stderr.write(`error: ${error.message}\n`);
  process.exit(1);
});
