// Live GitHub adapter built on the `gh` CLI (no extra npm dependencies).
// Used by the conductor CLIs and by scripts/agent-gate.mjs. All non-pure
// gh/network interaction lives here; decision logic lives in *-core.mjs.

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { isHex40, isoNow } from './common.mjs';
import { flattenTaxonomy, diffLabels } from './labels-core.mjs';
import { isSafeRelativeImage, manifestPathFor, sha256Hex } from './screens-core.mjs';

// ---------------------------------------------------------------------------
// gh process helpers
// ---------------------------------------------------------------------------

export function runGh(args, { cwd = process.cwd(), env = process.env, buffer = false } = {}) {
  try {
    const stdout = execFileSync('gh', args, {
      cwd,
      env,
      encoding: buffer ? 'buffer' : 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 128 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr: '', status: 0 };
  } catch (error) {
    const toText = (value) => {
      if (value === undefined || value === null) return '';
      return Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
    };
    const stderr = toText(error.stderr);
    const stdout = toText(error.stdout);
    return {
      ok: false,
      stdout,
      stderr: stderr || String(error.message ?? error),
      status: typeof error.status === 'number' ? error.status : 1,
    };
  }
}

export function ghText(args, opts = {}) {
  const result = runGh(args, opts);
  if (!result.ok) {
    const stderr = String(result.stderr ?? '').trim();
    throw new Error(`gh ${args.slice(0, 2).join(' ')} failed${stderr ? `: ${stderr.split('\n')[0]}` : ''}`);
  }
  return String(result.stdout ?? '').trimEnd();
}

export function ghJson(args, opts = {}) {
  const text = ghText(args, opts);
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`gh ${args.slice(0, 2).join(' ')} returned non-JSON output: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// Repository / PR helpers
// ---------------------------------------------------------------------------

export function resolveRepo(explicitRepo, config) {
  return explicitRepo || process.env.GH_REPO || config?.repository || 'dharmeshprataps/pharmacy-poc';
}

export function getPrMeta(repo, pr, opts = {}) {
  const raw = ghJson(
    ['pr', 'view', String(pr), '--repo', repo, '--json', 'number,url,state,isDraft,headRefOid,headRefName,baseRefName,mergedAt,mergeCommit,labels,title,isCrossRepository,headRepositoryOwner,changedFiles'],
    opts,
  );
  return {
    ...raw,
    labels: (raw.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)).filter(Boolean),
  };
}

function normalizeStatusChecks(rollup) {
  return (rollup ?? []).map((check) => {
    if (check && typeof check === 'object' && ('context' in check) && !('name' in check)) {
      const state = String(check.state ?? '').toUpperCase();
      return {
        name: check.context ?? '',
        status: state === 'SUCCESS' || state === 'FAILURE' || state === 'ERROR' ? 'COMPLETED' : 'IN_PROGRESS',
        conclusion: state === 'SUCCESS' ? 'SUCCESS' : state === 'PENDING' ? null : state || null,
        workflowName: null,
        detailsUrl: check.targetUrl ?? null,
        startedAt: null,
        completedAt: null,
      };
    }
    return {
      name: check?.name ?? '',
      status: check?.status ?? '',
      conclusion: check?.conclusion ?? null,
      workflowName: check?.workflowName ?? null,
      detailsUrl: check?.detailsUrl ?? null,
      startedAt: check?.startedAt ?? null,
      completedAt: check?.completedAt ?? null,
    };
  });
}

// Compare two commits through the GitHub API. The merge gate uses this to bind
// the manifest's capture head to the current PR head: the capture commit must
// be a real ancestor, and only screenshot evidence may have changed since.
// Returns `{ ok: false, error }` instead of throwing so the gate fails closed
// with a visible check detail when the API/commit is unavailable.
export function compareCommits(repo, base, head, opts = {}) {
  if (!isHex40(base) || !isHex40(head)) {
    return { ok: false, base, head, error: 'compare requires two 40-character lowercase commit SHAs' };
  }
  try {
    const raw = ghJson(['api', `repos/${repo}/compare/${base}...${head}`], opts);
    const files = Array.isArray(raw?.files) ? raw.files.map((file) => file?.filename).filter(Boolean) : [];
    return {
      ok: true,
      base,
      head,
      status: String(raw?.status ?? ''),
      aheadBy: raw?.ahead_by ?? null,
      behindBy: raw?.behind_by ?? null,
      totalCommits: raw?.total_commits ?? null,
      files,
      // The compare API returns at most 300 files; a full page cannot prove
      // that no UI-relevant file changed, so the gate fails closed.
      filesTruncated: files.length >= 300,
    };
  } catch (error) {
    return { ok: false, base, head, error: error.message };
  }
}

function normalizeCommentItems(raw) {
  const items = [];
  for (const comment of raw.comments ?? []) {
    items.push({
      source: 'issue-comment',
      author: comment.author?.login ?? '',
      authorAssociation: comment.authorAssociation ?? null,
      body: comment.body ?? '',
      createdAt: comment.createdAt ?? null,
      url: comment.url ?? null,
    });
  }
  for (const review of raw.reviews ?? []) {
    items.push({
      source: 'review',
      author: review.author?.login ?? '',
      authorAssociation: review.authorAssociation ?? null,
      body: review.body ?? '',
      createdAt: review.submittedAt ?? null,
      url: review.url ?? null,
    });
  }
  for (const review of raw.latestReviews ?? []) {
    // latestReviews is not requested by default; kept for forward compatibility.
    if (!review || !review.body) continue;
    const exists = items.some((item) => item.source === 'review' && item.author === (review.author?.login ?? '') && item.body === review.body);
    if (!exists) {
      items.push({
        source: 'review',
        author: review.author?.login ?? '',
        authorAssociation: review.authorAssociation ?? null,
        body: review.body ?? '',
        createdAt: review.submittedAt ?? null,
        url: review.url ?? null,
      });
    }
  }
  // Stable chronological order; marker `at` timestamps are the primary sort key.
  items.sort((a, b) => {
    const timeA = Date.parse(a.createdAt ?? '') || 0;
    const timeB = Date.parse(b.createdAt ?? '') || 0;
    return timeA - timeB;
  });
  return items;
}

// Owner + collaborators with push + commenters whose GitHub-verified
// authorAssociation is OWNER/MEMBER/COLLABORATOR. All approvals must come from
// this set.
export function getAuthorizedActors(repo, { prRaw = null, commentItems = [], warnings = [] } = {}, opts = {}) {
  const actors = new Set();
  try {
    const info = ghJson(['api', `repos/${repo}`], opts);
    const owner = info?.owner?.login;
    if (owner) actors.add(owner);
  } catch (error) {
    const fallback = String(repo).split('/')[0];
    if (fallback) actors.add(fallback);
    warnings.push(`Could not read repository owner via API (${error.message}); using ${fallback} from the repository slug.`);
  }
  let collaboratorsOk = false;
  try {
    const collaborators = ghJson(['api', '--paginate', `repos/${repo}/collaborators?permission=push&per_page=100`], opts);
    for (const user of collaborators ?? []) {
      if (user?.login) actors.add(user.login);
    }
    collaboratorsOk = true;
  } catch (error) {
    warnings.push(`Could not list push collaborators (${error.message}); falling back to owner + authorAssociation + same-repo PR author.`);
  }
  for (const item of commentItems) {
    const association = String(item.authorAssociation ?? '').toUpperCase();
    if (item.author && ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association)) actors.add(item.author);
  }
  if (!collaboratorsOk && prRaw && prRaw.isCrossRepository !== true && prRaw.author?.login) {
    actors.add(prRaw.author.login);
  }
  return actors;
}

export function fetchFileAtRef(repo, filePath, ref, opts = {}) {
  const encoded = String(filePath).split('/').map(encodeURIComponent).join('/');
  const result = runGh(
    ['api', '-H', 'Accept: application/vnd.github.raw', '--method', 'GET', `repos/${repo}/contents/${encoded}?ref=${ref}`],
    { ...opts, buffer: true },
  );
  if (result.ok) {
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(String(result.stdout ?? ''), 'utf8');
  }
  const stderr = String(result.stderr ?? '');
  if (/HTTP 404|Not Found|no such file/i.test(stderr)) return null;
  throw new Error(`gh api contents failed for ${filePath}@${ref}: ${stderr.trim().split('\n')[0] ?? 'unknown error'}`);
}

export function fetchManifest(repo, pr, head, config, opts = {}) {
  const manifestPath = manifestPathFor(pr, config);
  const dir = path.posix.dirname(manifestPath);
  const bytes = fetchFileAtRef(repo, manifestPath, head, opts);
  if (bytes === null) {
    return { path: manifestPath, exists: false, data: null, error: null, rawSha256: null, imageHashes: {} };
  }
  const rawSha256 = sha256Hex(bytes);
  let data = null;
  let error = null;
  try {
    data = JSON.parse(bytes.toString('utf8'));
  } catch (parseError) {
    error = parseError.message;
  }
  const imageHashes = {};
  if (data && Array.isArray(data.screens)) {
    for (const screen of data.screens) {
      if (!isSafeRelativeImage(screen?.image)) continue;
      const normalized = path.posix.normalize(`${dir}/${screen.image}`);
      if (!normalized.startsWith(`${dir}/`)) continue;
      try {
        const imageBytes = fetchFileAtRef(repo, normalized, head, opts);
        imageHashes[screen.image] = imageBytes === null ? null : sha256Hex(imageBytes);
      } catch {
        imageHashes[screen.image] = null;
      }
    }
  }
  return { path: manifestPath, exists: true, data, error, rawSha256, imageHashes };
}

export const PR_CONTEXT_FIELDS = [
  'number', 'title', 'body', 'url', 'state', 'isDraft', 'baseRefName', 'headRefName',
  'headRefOid', 'isCrossRepository', 'headRepositoryOwner', 'author', 'labels',
  'mergeable', 'mergeStateStatus', 'mergedAt', 'changedFiles', 'comments', 'reviews',
  'statusCheckRollup',
].join(',');

export function buildPrContext({ repo, pr, config, cwd = process.cwd() } = {}) {
  const warnings = [];
  const prRaw = ghJson(['pr', 'view', String(pr), '--repo', repo, '--json', PR_CONTEXT_FIELDS], { cwd });
  const labels = (prRaw.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)).filter(Boolean);
  const commentItems = normalizeCommentItems(prRaw);
  const authorizedActors = getAuthorizedActors(repo, { prRaw, commentItems, warnings }, { cwd });
  let manifest;
  try {
    manifest = fetchManifest(repo, prRaw.number, prRaw.headRefOid, config, { cwd });
  } catch (error) {
    warnings.push(`Could not fetch screenshot manifest: ${error.message}`);
    manifest = { path: manifestPathFor(prRaw.number, config), exists: false, data: null, error: error.message, rawSha256: null, imageHashes: {} };
  }
  if (manifest.exists && manifest.data) {
    // Capture-head binding (M2): compare the manifest's capture SHA with the
    // current PR head. Kept on the manifest object so gate-core stays pure.
    manifest.capture = isHex40(manifest.data.head)
      ? compareCommits(repo, manifest.data.head, prRaw.headRefOid, { cwd })
      : { ok: false, base: manifest.data.head ?? null, head: prRaw.headRefOid, error: 'manifest.head is not a 40-character lowercase commit SHA' };
  }
  const context = {
    repository: repo,
    fetchedAt: isoNow(),
    pr: {
      number: prRaw.number,
      title: prRaw.title,
      body: prRaw.body ?? '',
      url: prRaw.url,
      state: prRaw.state,
      isDraft: prRaw.isDraft === true,
      baseRefName: prRaw.baseRefName,
      headRefName: prRaw.headRefName,
      headRefOid: prRaw.headRefOid,
      isCrossRepository: prRaw.isCrossRepository === true,
      author: { login: prRaw.author?.login ?? '' },
      labels,
      mergeable: prRaw.mergeable ?? null,
      mergeStateStatus: prRaw.mergeStateStatus ?? null,
      mergedAt: prRaw.mergedAt ?? null,
      changedFiles: prRaw.changedFiles ?? 0,
      headRepositoryOwner: prRaw.headRepositoryOwner?.login ?? null,
    },
    commentItems,
    checks: normalizeStatusChecks(prRaw.statusCheckRollup),
    authorizedActors: [...authorizedActors],
    manifest,
    config,
    warnings,
  };
  return context;
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export function ensureNamedLabels(repo, taxonomy, names, { cwd = process.cwd(), dryRun = false } = {}) {
  const definitions = new Map(flattenTaxonomy(taxonomy).map((label) => [label.name, label]));
  const existing = new Map(
    (ghJson(['label', 'list', '--repo', repo, '--limit', '200', '--json', 'name,color,description'], { cwd }) ?? [])
      .map((label) => [label.name, label]),
  );
  const created = [];
  for (const name of [...new Set(names)]) {
    const def = definitions.get(name);
    if (!def) throw new Error(`Label ${JSON.stringify(name)} is not declared in docs/agent-ops/labels.json`);
    if (existing.has(name)) continue;
    created.push(name);
    if (!dryRun) {
      const result = runGh(
        ['label', 'create', name, '--repo', repo, '--color', def.color, '--description', def.description, '--force'],
        { cwd },
      );
      if (!result.ok) throw new Error(`Could not create label ${name}: ${String(result.stderr).trim().split('\n')[0]}`);
    }
  }
  return { created };
}

export function ensureTaxonomy(repo, taxonomy, { cwd = process.cwd(), dryRun = false } = {}) {
  const existing = ghJson(['label', 'list', '--repo', repo, '--limit', '200', '--json', 'name,color,description'], { cwd }) ?? [];
  const diff = diffLabels(taxonomy, existing);
  const changed = [...diff.missing, ...diff.outdated.map((entry) => entry.label)];
  if (!dryRun) {
    for (const label of changed) {
      const result = runGh(
        ['label', 'create', label.name, '--repo', repo, '--color', label.color, '--description', label.description, '--force'],
        { cwd },
      );
      if (!result.ok) throw new Error(`Could not create/update label ${label.name}: ${String(result.stderr).trim().split('\n')[0]}`);
    }
  }
  return { diff, changed, dryRun };
}

// ---------------------------------------------------------------------------
// Mutations: labels, comments, merge
// ---------------------------------------------------------------------------

function currentLabels(kind, repo, number, cwd) {
  const raw = ghJson(['pr', 'view', String(number), '--repo', repo, '--json', 'labels'], { cwd });
  const list = (raw?.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)).filter(Boolean);
  return new Set(list);
}

export function editPrLabels(repo, pr, { add = [], remove = [] } = {}, { cwd = process.cwd() } = {}) {
  const existing = currentLabels('pr', repo, pr, cwd);
  const toAdd = [...new Set(add)].filter((name) => !existing.has(name));
  const toRemove = [...new Set(remove)].filter((name) => existing.has(name));
  if (toAdd.length === 0 && toRemove.length === 0) return { added: [], removed: [] };
  const args = ['pr', 'edit', String(pr), '--repo', repo];
  if (toAdd.length > 0) args.push('--add-label', toAdd.join(','));
  if (toRemove.length > 0) args.push('--remove-label', toRemove.join(','));
  const result = runGh(args, { cwd });
  if (!result.ok) throw new Error(`Could not update labels on PR #${pr}: ${String(result.stderr).trim().split('\n')[0]}`);
  return { added: toAdd, removed: toRemove };
}

export function editIssueLabels(repo, issue, { add = [], remove = [] } = {}, { cwd = process.cwd() } = {}) {
  const raw = ghJson(['issue', 'view', String(issue), '--repo', repo, '--json', 'labels'], { cwd });
  const existing = new Set((raw?.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)).filter(Boolean));
  const toAdd = [...new Set(add)].filter((name) => !existing.has(name));
  const toRemove = [...new Set(remove)].filter((name) => existing.has(name));
  if (toAdd.length === 0 && toRemove.length === 0) return { added: [], removed: [] };
  const args = ['issue', 'edit', String(issue), '--repo', repo];
  if (toAdd.length > 0) args.push('--add-label', toAdd.join(','));
  if (toRemove.length > 0) args.push('--remove-label', toRemove.join(','));
  const result = runGh(args, { cwd });
  if (!result.ok) throw new Error(`Could not update labels on issue #${issue}: ${String(result.stderr).trim().split('\n')[0]}`);
  return { added: toAdd, removed: toRemove };
}

export function postPrComment(repo, pr, body, { cwd = process.cwd() } = {}) {
  const result = runGh(['pr', 'comment', String(pr), '--repo', repo, '--body', body], { cwd });
  if (!result.ok) throw new Error(`Could not comment on PR #${pr}: ${String(result.stderr).trim().split('\n')[0]}`);
  return String(result.stdout ?? '').trim();
}

export function postIssueComment(repo, issue, body, { cwd = process.cwd() } = {}) {
  const result = runGh(['issue', 'comment', String(issue), '--repo', repo, '--body', body], { cwd });
  if (!result.ok) throw new Error(`Could not comment on issue #${issue}: ${String(result.stderr).trim().split('\n')[0]}`);
  return String(result.stdout ?? '').trim();
}

export function mergePr({ repo, pr, sha, method = 'squash', deleteBranch = false, headRefName = null, cwd = process.cwd() }) {
  const flag = method === 'merge' ? '--merge' : method === 'rebase' ? '--rebase' : '--squash';
  const args = ['pr', 'merge', String(pr), '--repo', repo, flag, '--match-head-commit', sha];
  const result = runGh(args, { cwd });
  if (!result.ok) {
    throw new Error(`gh pr merge failed: ${String(result.stderr).trim().split('\n').slice(0, 3).join(' | ')}`);
  }
  const meta = ghJson(['pr', 'view', String(pr), '--repo', repo, '--json', 'state,mergedAt,mergeCommit,headRefOid,url'], { cwd });
  let branchDeleted = false;
  if (deleteBranch && headRefName && meta?.state === 'MERGED') {
    // Best-effort remote branch cleanup; never fail the merge because of it.
    const del = runGh(['api', '--method', 'DELETE', `repos/${repo}/git/refs/heads/${encodeURIComponent(headRefName)}`], { cwd });
    branchDeleted = del.ok;
  }
  return {
    merged: meta?.state === 'MERGED',
    state: meta?.state ?? null,
    mergeCommit: meta?.mergeCommit?.oid ?? null,
    mergedAt: meta?.mergedAt ?? null,
    url: meta?.url ?? null,
    branchDeleted,
  };
}
