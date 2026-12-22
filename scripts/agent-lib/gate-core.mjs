// Pure merge-gate + PR-policy evaluation.
// No network access: the caller builds the context (see scripts/agent-gate.mjs)
// and these functions decide whether the evidence is complete at the exact
// PR head SHA. The same rules run locally and in the auto-merge workflow.

import { isHex40, isIsoTimestamp, shortSha } from './common.mjs';
import { collectMarkers, latestMarkerFor, otherHeadMarkers } from './markers.mjs';
import { evaluateCaptureHead, evaluateScreenApprovals, manifestPathFor, validateManifest } from './screens-core.mjs';

function pushCheck(checks, id, ok, detail, extra = {}) {
  checks.push({ id, ok: Boolean(ok), detail, ...extra });
}

function validateDecision({ latest, kind, expectRole, expectDecision, authorizedActors, head }) {
  if (!latest) return { ok: false, detail: null };
  if (!authorizedActors.has(latest.author)) {
    return {
      ok: false,
      detail: `latest dsh:${kind} marker at head ${shortSha(head)} is by @${latest.author}, who is not an authorized owner/collaborator`,
    };
  }
  if (latest.data.v !== 1) {
    return { ok: false, detail: `latest dsh:${kind} marker uses unsupported version ${JSON.stringify(latest.data.v)} (expected 1)` };
  }
  if (expectRole && latest.data.role !== expectRole) {
    return {
      ok: false,
      detail: `latest dsh:${kind} marker at head ${shortSha(head)} has role ${JSON.stringify(latest.data.role)}; expected ${JSON.stringify(expectRole)}`,
    };
  }
  if (!isIsoTimestamp(latest.data.at)) {
    return { ok: false, detail: `latest dsh:${kind} marker at head ${shortSha(head)} has no valid ISO-8601 timestamp` };
  }
  if (latest.data.decision !== expectDecision) {
    return {
      ok: false,
      detail: `latest ${kind} decision at head ${shortSha(head)} is ${JSON.stringify(latest.data.decision)}; expected ${JSON.stringify(expectDecision)}`,
    };
  }
  return { ok: true, detail: `decision approved at head ${shortSha(head)} by @${latest.author}` };
}

function normalizeChecks(checks) {
  return (checks ?? []).map((check) => ({
    name: String(check.name ?? check.context ?? ''),
    status: String(check.status ?? '').toUpperCase(),
    conclusion: check.conclusion === null || check.conclusion === undefined
      ? null
      : String(check.conclusion).toUpperCase(),
    workflowName: check.workflowName ?? null,
    startedAt: check.startedAt ?? null,
    completedAt: check.completedAt ?? null,
  }));
}

function checkMatches(check, required) {
  return check.name === required
    || check.name.endsWith(` / ${required}`)
    || check.name === `(${required})`;
}

function checkRecency(check) {
  const completed = Date.parse(check.completedAt ?? '');
  if (Number.isFinite(completed)) return completed;
  const started = Date.parse(check.startedAt ?? '');
  return Number.isFinite(started) ? started : null;
}

// Choose the authoritative run among same-name checks from the expected
// workflow. Duplicate runs happen legitimately (a cancelled superseded run and
// a newer successful run), so the most recent run wins — but only when the
// timestamps make the winner unambiguous. Missing/unordered timestamps fail
// closed rather than letting an arbitrary duplicate pass.
function latestRun(matches) {
  if (matches.length === 1) return { check: matches[0], ambiguous: false };
  const stamped = matches.map((check) => ({ check, at: checkRecency(check) }));
  if (stamped.some((entry) => entry.at === null)) return { check: null, ambiguous: true };
  stamped.sort((a, b) => a.at - b.at);
  if (stamped.at(-1).at === stamped.at(-2).at) return { check: null, ambiguous: true };
  return { check: stamped.at(-1).check, ambiguous: false };
}

// M1: a required check only counts when it comes from the pinned workflow
// (config.requiredCheckWorkflows), not merely from any check/app that happens
// to use the same name. Same-name checks from any other workflow are treated as
// spoofed/ambiguous and fail the gate even if an expected-source success exists.
export function evaluateChecks(checks, requiredChecks, { workflowMap = {} } = {}) {
  const normalized = normalizeChecks(checks);
  const parts = [];
  let allOk = true;
  for (const required of requiredChecks) {
    const matches = normalized.filter((check) => checkMatches(check, required));
    if (matches.length === 0) {
      allOk = false;
      parts.push(`${required}: missing`);
      continue;
    }
    const expectedWorkflow = workflowMap?.[required];
    if (!expectedWorkflow) {
      allOk = false;
      parts.push(`${required}: no expected workflow pinned (add it to config.requiredCheckWorkflows)`);
      continue;
    }
    const expected = matches.filter((check) => check.workflowName === expectedWorkflow);
    const unexpected = matches.filter((check) => check.workflowName !== expectedWorkflow);
    if (unexpected.length > 0) {
      allOk = false;
      const sources = [...new Set(unexpected.map((check) => check.workflowName ?? '(no workflow/app)'))].join(', ');
      parts.push(
        `${required}: ambiguous same-name check from ${sources} (expected workflow ${JSON.stringify(expectedWorkflow)}); refusing spoofed/duplicate check`,
      );
      continue;
    }
    if (expected.length === 0) {
      allOk = false;
      parts.push(`${required}: missing from expected workflow ${JSON.stringify(expectedWorkflow)}`);
      continue;
    }
    const picked = latestRun(expected);
    if (picked.ambiguous || !picked.check) {
      allOk = false;
      parts.push(`${required}: ambiguous duplicate checks from workflow ${JSON.stringify(expectedWorkflow)} (${expected.length} runs, latest cannot be determined)`);
      continue;
    }
    const check = picked.check;
    if (check.status === 'COMPLETED' && check.conclusion === 'SUCCESS') {
      parts.push(`${required}: success`);
      continue;
    }
    allOk = false;
    if (check.status !== 'COMPLETED') parts.push(`${required}: ${check.status.toLowerCase() || 'pending'}`);
    else parts.push(`${required}: completed/${check.conclusion ?? 'unknown'}`);
  }
  return { ok: allOk, detail: parts.join('; ') };
}

export function evaluatePolicy(pr, config) {
  const checks = [];
  const warnings = [];
  const body = typeof pr?.body === 'string' ? pr.body : '';
  const labels = Array.isArray(pr?.labels) ? pr.labels : [];

  const headings = [...body.matchAll(/^#{2,3}\s+(.+?)\s*$/gm)].map((match) => match[1].toLowerCase());
  const requiredSections = config.requiredBodySections ?? ['Summary', 'Linked issue', 'Tests', 'Risks'];
  const missingSections = requiredSections.filter(
    (section) => !headings.some((heading) => heading.includes(section.toLowerCase())),
  );
  pushCheck(
    checks,
    'body-sections',
    missingSections.length === 0,
    missingSections.length === 0
      ? `Required PR body sections present: ${requiredSections.join(', ')}.`
      : `PR body is missing required section(s): ${missingSections.join(', ')}. Use .github/PULL_REQUEST_TEMPLATE.md.`,
  );

  const referencePattern = /\btask-\d+\b/i;
  const issuePattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|ref(?:erence)?s?|related|relates to|linked issue|related issue)\b[^\n]{0,80}#\d+/i;
  const hasReference = referencePattern.test(body) || issuePattern.test(body);
  pushCheck(
    checks,
    'work-reference',
    hasReference,
    hasReference
      ? 'PR body references a DSH task and/or an issue.'
      : 'PR body must reference a DSH task (e.g. "Task: task-7") or an issue (e.g. "Refs #71").',
  );

  pushCheck(
    checks,
    'title',
    typeof pr?.title === 'string' && pr.title.trim().length >= 8,
    typeof pr?.title === 'string' && pr.title.trim().length >= 8
      ? 'PR title is present.'
      : 'PR title must be descriptive (at least 8 characters).',
  );

  pushCheck(
    checks,
    'base-branch',
    pr?.baseRefName === config.baseBranch,
    pr?.baseRefName === config.baseBranch
      ? `PR targets ${config.baseBranch}.`
      : `PR targets ${JSON.stringify(pr?.baseRefName)}; the gate only operates on PRs targeting ${config.baseBranch}.`,
  );

  pushCheck(
    checks,
    'head-branch',
    typeof pr?.headRefName === 'string' && pr.headRefName.length > 0 && pr.headRefName !== config.baseBranch,
    typeof pr?.headRefName === 'string' && pr.headRefName.length > 0 && pr.headRefName !== config.baseBranch
      ? `PR head branch is ${pr.headRefName}.`
      : 'PR must come from a dedicated branch, not the base branch.',
  );

  const changedFiles = Number.isFinite(pr?.changedFiles) ? pr.changedFiles : 0;
  pushCheck(
    checks,
    'changed-files',
    changedFiles >= (config.minChangedFiles ?? 1),
    changedFiles >= (config.minChangedFiles ?? 1)
      ? `PR changes ${changedFiles} file(s).`
      : `PR must change at least ${config.minChangedFiles ?? 1} file.`,
  );

  if (!labels.some((label) => label.startsWith('type:'))) {
    warnings.push('No type:* label on the PR (recommended: type:feature, type:bug, type:docs, type:process, type:test or type:chore).');
  }

  const failures = checks.filter((check) => !check.ok);
  return { ok: failures.length === 0, checks, failures, warnings };
}

// stage: 'merge' (default; full evidence, used by auto-merge/merge) or
// 'pre-merge' (everything except the gate merge approval, used by
// `agent-gate.mjs approve-merge`).
export function evaluateGate(ctx, { stage = 'merge' } = {}) {
  const activeStage = stage === 'pre-merge' ? 'pre-merge' : 'merge';
  const { pr, config } = ctx;
  const head = pr?.headRefOid;
  const labels = new Set(Array.isArray(pr?.labels) ? pr.labels : []);
  const authorizedActors = new Set(ctx.authorizedActors ?? []);
  const checks = [];
  const { markers } = collectMarkers(ctx.commentItems ?? []);
  const manifest = ctx.manifest ?? { exists: false };

  pushCheck(
    checks,
    'pr-open',
    pr?.state === 'OPEN' && pr?.isDraft !== true,
    pr?.state !== 'OPEN'
      ? `PR state is ${pr?.state ?? 'unknown'}, not OPEN.`
      : pr?.isDraft === true
        ? 'PR is a draft; mark it ready for review before evidence is recorded.'
        : 'PR is open and ready for review.',
  );

  pushCheck(
    checks,
    'base-branch',
    pr?.baseRefName === config.baseBranch,
    pr?.baseRefName === config.baseBranch
      ? `PR targets ${config.baseBranch}.`
      : `PR targets ${JSON.stringify(pr?.baseRefName)}; expected ${config.baseBranch}.`,
  );

  pushCheck(
    checks,
    'head-sha',
    isHex40(head),
    isHex40(head)
      ? `Evidence is bound to head ${head}; approval markers for any other head are ignored.`
      : `PR head SHA is missing or malformed (${JSON.stringify(head)}).`,
  );

  const authorLogin = pr?.author?.login ?? '';
  const authorAuthorized = authorizedActors.has(authorLogin) && pr?.isCrossRepository !== true;
  pushCheck(
    checks,
    'authorized-author',
    authorAuthorized,
    authorAuthorized
      ? `PR author @${authorLogin} is an authorized owner/collaborator.`
      : pr?.isCrossRepository === true
        ? 'PR comes from a fork; fork PRs are not part of the agent workflow.'
        : `PR author @${authorLogin || 'unknown'} is not an authorized owner/collaborator (${[...authorizedActors].join(', ') || 'none'}).`,
  );

  let mergeableOk = false;
  let mergeableDetail;
  if (pr?.mergeable === 'MERGEABLE' && pr?.mergeStateStatus !== 'DIRTY') {
    mergeableOk = true;
    mergeableDetail = `GitHub reports the PR mergeable (mergeStateStatus: ${pr?.mergeStateStatus ?? 'unknown'}).`;
  } else if (pr?.mergeable === 'CONFLICTING' || pr?.mergeStateStatus === 'DIRTY') {
    mergeableDetail = 'PR has merge conflicts with the base branch.';
  } else {
    mergeableDetail = `Mergeability is not confirmed yet (mergeable: ${pr?.mergeable ?? 'unknown'}, mergeStateStatus: ${pr?.mergeStateStatus ?? 'unknown'}); retry after GitHub recomputes it.`;
  }
  pushCheck(checks, 'mergeable', mergeableOk, mergeableDetail);

  // --- Reviewer approval (single-account, comment-marker based) ------------
  const reviewPick = latestMarkerFor(markers, { kind: 'review', pr: pr?.number, head });
  let reviewOk = false;
  let reviewDetail;
  if (!reviewPick.latest) {
    const stale = otherHeadMarkers(markers, { kind: 'review', pr: pr?.number, head }).length;
    reviewDetail = `No dsh:review marker at head ${shortSha(head)}${stale ? `; ${stale} stale marker(s) for other heads are ignored` : ''}.`;
  } else {
    const result = validateDecision({
      latest: reviewPick.latest,
      kind: 'review',
      expectRole: 'reviewer',
      expectDecision: 'approved',
      authorizedActors,
      head,
    });
    reviewOk = result.ok;
    reviewDetail = result.detail;
  }
  pushCheck(checks, 'review-marker', reviewOk, reviewDetail);
  pushCheck(
    checks,
    'review-label',
    labels.has(config.reviewLabel),
    labels.has(config.reviewLabel)
      ? `Label ${config.reviewLabel} present.`
      : `Label ${config.reviewLabel} missing; reviewer must run agent-review.mjs approve --pr ${pr?.number} at head ${shortSha(head)}.`,
  );

  // --- Architecture review, only when the reviewer asked for it ------------
  const archRequestAtHead = markers.some(
    (marker) => marker.kind === 'architecture-request'
      && marker.data?.pr === pr?.number
      && marker.data?.head === head
      && marker.data?.v === 1
      && marker.data?.role === 'reviewer'
      && authorizedActors.has(marker.author),
  );
  const archLabelPresent = labels.has(config.architectureRequiredLabel) || labels.has(config.architectureApprovedLabel);
  const architectureRequired = archLabelPresent || archRequestAtHead;
  if (!architectureRequired) {
    pushCheck(checks, 'architecture', true, 'Architecture review was not requested by the reviewer; the architect is not woken.', { skipped: true });
  } else {
    const archLabelsOk = labels.has(config.architectureApprovedLabel) && !labels.has(config.architectureRequiredLabel);
    pushCheck(
      checks,
      'architecture-labels',
      archLabelsOk,
      archLabelsOk
        ? `Label ${config.architectureApprovedLabel} present and ${config.architectureRequiredLabel} cleared.`
        : `Architecture review is required: expected ${config.architectureApprovedLabel} present and ${config.architectureRequiredLabel} cleared. Architect must sign off with agent-review.mjs architect-signoff --pr ${pr?.number}.`,
    );
    const archPick = latestMarkerFor(markers, { kind: 'architecture-signoff', pr: pr?.number, head });
    let archOk = false;
    let archDetail;
    if (!archPick.latest) {
      const stale = otherHeadMarkers(markers, { kind: 'architecture-signoff', pr: pr?.number, head }).length;
      archDetail = `No dsh:architecture-signoff marker at head ${shortSha(head)}${stale ? `; ${stale} stale signoff(s) for other heads are ignored` : ''}.`;
    } else {
      const result = validateDecision({
        latest: archPick.latest,
        kind: 'architecture-signoff',
        expectRole: 'architect',
        expectDecision: 'approved',
        authorizedActors,
        head,
      });
      archOk = result.ok;
      archDetail = result.detail;
    }
    pushCheck(checks, 'architecture-signoff', archOk, archDetail);
  }

  // --- Screenshot manifest + per-screen conductor approval (UI PRs) -------
  const manifestPath = manifest.path ?? manifestPathFor(pr?.number, config);
  const screenLabelPresent = labels.has(config.screensRequiredLabel) || labels.has(config.screensApprovedLabel);
  const screensRequired = screenLabelPresent || manifest.exists === true;
  if (!screensRequired) {
    pushCheck(checks, 'screens', true, 'Screenshots are not required: no screens:* label and no manifest at the expected path.', { skipped: true });
  } else {
    let validation = null;
    if (manifest.exists !== true) {
      pushCheck(
        checks,
        'screens-manifest',
        false,
        `Screenshot manifest missing at ${manifestPath} (head ${shortSha(head)}). UI PRs need a manifest + images, or the screens:required label must be removed by the reviewer/coder if the PR is not a UI change.`,
      );
    } else if (manifest.error) {
      pushCheck(checks, 'screens-manifest', false, `Screenshot manifest at ${manifestPath} could not be read/parsed at head ${shortSha(head)}: ${manifest.error}`);
    } else {
      validation = validateManifest(manifest.data, { pr: pr?.number, imageHashes: manifest.imageHashes ?? {} });
      pushCheck(
        checks,
        'screens-manifest',
        validation.ok,
        validation.ok
          ? `Manifest valid at head ${shortSha(head)}: ${validation.screens.length} screen(s); image SHA-256 values match.`
          : `Manifest invalid: ${validation.errors.join('; ')}`,
      );
    }

    if (validation?.ok) {
      const capture = evaluateCaptureHead({ manifest: manifest.data, relation: manifest.capture, manifestPath });
      pushCheck(checks, 'screens-capture-head', capture.ok, capture.detail);
    } else {
      pushCheck(checks, 'screens-capture-head', false, 'Capture-head binding cannot be evaluated until the manifest is valid.');
    }

    const screenLabelsOk = labels.has(config.screensApprovedLabel) && !labels.has(config.screensRequiredLabel);
    pushCheck(
      checks,
      'screens-labels',
      screenLabelsOk,
      screenLabelsOk
        ? `Label ${config.screensApprovedLabel} present and ${config.screensRequiredLabel} cleared.`
        : `Screenshot approval is required: expected ${config.screensApprovedLabel} present and ${config.screensRequiredLabel} cleared. Conductor approves every screen with agent-screens.mjs approve --pr ${pr?.number}.`,
    );

    if (validation?.ok) {
      const approval = evaluateScreenApprovals({
        manifest: manifest.data,
        markers,
        pr: pr?.number,
        head,
        authorizedActors,
      });
      pushCheck(
        checks,
        'screens-approval',
        approval.ok,
        approval.ok
          ? `All ${approval.total} screen(s) approved by the conductor at head ${shortSha(head)}.`
          : `Per-screen approval incomplete: ${approval.errors.join('; ')}`,
        { screens: approval.screens.map((screen) => ({ id: screen.id, status: screen.status })) },
      );
    } else {
      pushCheck(checks, 'screens-approval', false, 'Per-screen approvals cannot be evaluated until the manifest is valid.');
    }
  }

  // --- Required CI checks --------------------------------------------------
  const ci = evaluateChecks(ctx.checks ?? [], config.requiredChecks ?? [], {
    workflowMap: config.requiredCheckWorkflows ?? {},
  });
  pushCheck(
    checks,
    'ci-green',
    ci.ok,
    ci.ok
      ? `Required checks green at head ${shortSha(head)}: ${ci.detail}.`
      : `Required checks are not green at head ${shortSha(head)}: ${ci.detail || 'no checks reported'}.`,
  );

  // --- Merge approval (only needed for the final merge stage) ---------------
  // The marker keeps its technical gate role "conductor" (single-account gate
  // semantics); the reviewer records it under user-delegated merge authority
  // after every pre-merge condition passes. See docs/agent-ops/GITHUB-WORKFLOW.md.
  if (activeStage === 'merge') {
    pushCheck(
      checks,
      'merge-label',
      labels.has(config.mergeLabel),
      labels.has(config.mergeLabel)
        ? `Label ${config.mergeLabel} present.`
        : `Label ${config.mergeLabel} missing; the reviewer (under user-delegated merge authority) must pass pre-merge checks and run agent-gate.mjs approve-merge --pr ${pr?.number}.`,
    );
    const mergePick = latestMarkerFor(markers, { kind: 'merge-approval', pr: pr?.number, head });
    let mergeOk = false;
    let mergeDetail;
    if (!mergePick.latest) {
      const stale = otherHeadMarkers(markers, { kind: 'merge-approval', pr: pr?.number, head }).length;
      mergeDetail = `No dsh:merge-approval marker at head ${shortSha(head)}${stale ? `; ${stale} stale marker(s) for other heads are ignored` : ''}.`;
    } else {
      const result = validateDecision({
        latest: mergePick.latest,
        kind: 'merge-approval',
        expectRole: 'conductor',
        expectDecision: 'approved',
        authorizedActors,
        head,
      });
      mergeOk = result.ok;
      mergeDetail = result.detail;
    }
    pushCheck(checks, 'merge-approval', mergeOk, mergeDetail);
  } else {
    pushCheck(checks, 'merge-approval', true, 'Not required at the pre-merge stage; approve-merge records it after every other check passes.', { skipped: true });
  }

  const failures = checks.filter((check) => !check.ok && !check.skipped);
  return {
    eligible: failures.length === 0,
    stage: activeStage,
    pr: pr?.number ?? null,
    head: head ?? null,
    evaluatedAt: new Date().toISOString(),
    checks,
    failures,
  };
}

export function formatGateResult(result, { verbose = true } = {}) {
  const lines = [];
  const verdict = result.eligible ? 'ELIGIBLE' : 'NOT ELIGIBLE';
  const stageLabel = result.stage === 'pre-merge' ? 'Pre-merge gate' : 'Merge gate';
  lines.push(`${stageLabel}: PR #${result.pr} head ${result.head} — ${verdict}`);
  for (const check of result.checks) {
    const mark = check.skipped ? 'SKIP' : check.ok ? 'PASS' : 'FAIL';
    if (!verbose && check.skipped) continue;
    lines.push(`  [${mark}] ${check.id}: ${check.detail}`);
  }
  if (!result.eligible) {
    lines.push(`Blocked by: ${result.failures.map((failure) => failure.id).join(', ')}`);
  }
  return lines.join('\n');
}
