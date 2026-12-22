// Screenshot manifest + per-screen conductor approval logic.
// The manifest lives in the PR at docs/agent-ops/screens/pr-<N>/manifest.json
// with images next to it. Conductor approvals are `dsh:screens` PR comments
// bound to the exact PR head SHA and each screen's sha256/route/viewport.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isHex40, isIsoTimestamp, isPlainObject } from './common.mjs';

export const SCREEN_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const VIEWPORT_RE = /^\d{3,4}x\d{3,4}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const IMAGE_EXT_RE = /\.(png|jpe?g|webp)$/i;

const MANIFEST_KEYS = ['schemaVersion', 'pr', 'head', 'generatedAt', 'generator', 'screens'];
const SCREEN_KEYS = ['id', 'title', 'route', 'viewport', 'image', 'sha256', 'capturedAt', 'evidence', 'notes'];

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function manifestPathFor(pr, config) {
  return String(config.screenManifestPattern).replaceAll('{pr}', String(pr));
}

export function isSafeRelativeImage(image) {
  if (typeof image !== 'string' || image.length === 0) return false;
  if (image.startsWith('/') || image.startsWith('./') || image.includes('\\')) return false;
  const parts = image.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  return IMAGE_EXT_RE.test(image);
}

function unknownKeys(object, allowed) {
  return Object.keys(object).filter((key) => !allowed.includes(key));
}

// Validate a manifest's shape and, when imageHashes are supplied, that every
// image file exists and its sha256 matches. `imageHashes` is keyed by the
// manifest's `image` value (relative to the manifest directory); a null value
// means the image could not be read.
export function validateManifest(data, { pr = null, imageHashes = {}, requireImages = true } = {}) {
  const errors = [];
  const warnings = [];
  const screens = [];

  if (!isPlainObject(data)) {
    return { ok: false, errors: ['manifest must be a JSON object'], warnings, screens };
  }
  for (const key of unknownKeys(data, MANIFEST_KEYS)) {
    errors.push(`manifest has unknown field "${key}"`);
  }
  if (data.schemaVersion !== 1) errors.push('manifest.schemaVersion must be 1');
  if (!Number.isInteger(data.pr) || data.pr < 1) errors.push('manifest.pr must be a positive integer');
  if (pr !== null && data.pr !== pr) errors.push(`manifest.pr=${data.pr} does not match PR #${pr}`);
  if (!isHex40(data.head)) errors.push('manifest.head must be a 40-character lowercase commit SHA');
  if (!isIsoTimestamp(data.generatedAt)) errors.push('manifest.generatedAt must be an ISO-8601 timestamp');
  if (data.generator !== undefined && (typeof data.generator !== 'string' || data.generator.length === 0)) {
    errors.push('manifest.generator must be a non-empty string when present');
  }
  if (!Array.isArray(data.screens) || data.screens.length === 0) {
    errors.push('manifest.screens must be a non-empty array');
    return { ok: false, errors, warnings, screens };
  }

  const seenIds = new Set();
  data.screens.forEach((screen, index) => {
    const where = `screens[${index}]${isPlainObject(screen) && typeof screen.id === 'string' ? ` (${screen.id})` : ''}`;
    if (!isPlainObject(screen)) {
      errors.push(`${where} must be an object`);
      return;
    }
    for (const key of unknownKeys(screen, SCREEN_KEYS)) {
      errors.push(`${where} has unknown field "${key}"`);
    }
    if (typeof screen.id !== 'string' || !SCREEN_ID_RE.test(screen.id)) {
      errors.push(`${where}.id must match ${SCREEN_ID_RE}`);
    } else if (seenIds.has(screen.id)) {
      errors.push(`${where}.id is duplicated`);
    } else {
      seenIds.add(screen.id);
    }
    if (typeof screen.title !== 'string' || screen.title.trim().length === 0) {
      errors.push(`${where}.title must be a non-empty string`);
    }
    if (typeof screen.route !== 'string' || screen.route.trim().length === 0) {
      errors.push(`${where}.route must be a non-empty string`);
    } else if (/\s/.test(screen.route)) {
      errors.push(`${where}.route must not contain whitespace`);
    }
    if (typeof screen.viewport !== 'string' || !VIEWPORT_RE.test(screen.viewport)) {
      errors.push(`${where}.viewport must look like 1366x768`);
    }
    if (!isSafeRelativeImage(screen.image)) {
      errors.push(`${where}.image must be a safe relative .png/.jpg/.jpeg/.webp path inside the manifest directory`);
    }
    if (typeof screen.sha256 !== 'string' || !SHA256_RE.test(screen.sha256)) {
      errors.push(`${where}.sha256 must be a 64-character lowercase hex SHA-256`);
    }
    if (!isIsoTimestamp(screen.capturedAt)) {
      errors.push(`${where}.capturedAt must be an ISO-8601 timestamp`);
    }
    for (const optional of ['evidence', 'notes']) {
      if (screen[optional] !== undefined && typeof screen[optional] !== 'string') {
        errors.push(`${where}.${optional} must be a string when present`);
      }
    }

    if (isSafeRelativeImage(screen.image) && typeof screen.sha256 === 'string') {
      if (requireImages) {
        if (!(screen.image in imageHashes) || imageHashes[screen.image] === null || imageHashes[screen.image] === undefined) {
          errors.push(`${where}: image "${screen.image}" was not found next to the manifest at the reviewed head`);
        } else if (imageHashes[screen.image] !== screen.sha256) {
          errors.push(
            `${where}: sha256 mismatch for "${screen.image}" (manifest ${screen.sha256.slice(0, 12)}…, actual ${String(imageHashes[screen.image]).slice(0, 12)}…)`,
          );
        }
      }
    }
    screens.push(screen);
  });

  if (Array.isArray(data.screens) && data.screens.length > 0) {
    const declaredImages = new Set(data.screens.map((s) => s?.image).filter(Boolean));
    for (const key of Object.keys(imageHashes)) {
      if (!declaredImages.has(key)) warnings.push(`image "${key}" is present in the manifest directory but not referenced`);
    }
  }

  return { ok: errors.length === 0, errors, warnings, screens };
}

function cleanOptional(value) {
  return value === undefined || value === null || value === '' ? undefined : value;
}

// Build manifest data from a capture descriptor (screens.json) and a local
// directory containing the image files. Throws on invalid input.
export function buildManifest({ pr, head, input, dir, now = new Date().toISOString(), generator = 'agent-screens.mjs' }) {
  const list = Array.isArray(input) ? input : input?.screens;
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('screens input must be a non-empty array or { "screens": [...] }');
  }
  if (!Number.isInteger(Number(pr)) || Number(pr) < 1) throw new Error('--pr must be a positive integer');
  if (!isHex40(head)) throw new Error('--head must be a 40-character lowercase commit SHA (default: git rev-parse HEAD)');

  const screens = list.map((raw, index) => {
    if (!isPlainObject(raw)) throw new Error(`screens[${index}] must be an object`);
    const screen = {
      id: raw.id,
      title: raw.title,
      route: raw.route,
      viewport: raw.viewport,
      image: raw.image,
      capturedAt: isIsoTimestamp(raw.capturedAt) ? raw.capturedAt : now,
    };
    const evidence = cleanOptional(raw.evidence);
    const notes = cleanOptional(raw.notes);
    if (evidence !== undefined) screen.evidence = evidence;
    if (notes !== undefined) screen.notes = notes;
    if (!isSafeRelativeImage(screen.image)) {
      throw new Error(`screens[${index}].image must be a safe relative .png/.jpg/.jpeg/.webp path: ${String(raw.image)}`);
    }
    const imagePath = path.join(dir, ...screen.image.split('/'));
    let bytes;
    try {
      bytes = fs.readFileSync(imagePath);
    } catch {
      throw new Error(`image not found for screen ${screen.id}: ${screen.image} (looked in ${dir})`);
    }
    if (bytes.length === 0) throw new Error(`image is empty for screen ${screen.id}: ${screen.image}`);
    screen.sha256 = sha256Hex(bytes);
    return screen;
  });

  const manifest = {
    schemaVersion: 1,
    pr: Number(pr),
    head,
    generatedAt: now,
    generator,
    screens,
  };
  const imageHashes = Object.fromEntries(screens.map((screen) => [screen.image, screen.sha256]));
  const validation = validateManifest(manifest, { pr: Number(pr), imageHashes });
  if (!validation.ok) throw new Error(`generated manifest is invalid: ${validation.errors.join('; ')}`);
  return manifest;
}

// Hash every image referenced by a manifest from a local directory.
export function hashLocalImages(manifest, dir) {
  const hashes = {};
  if (!isPlainObject(manifest) || !Array.isArray(manifest.screens)) return hashes;
  for (const screen of manifest.screens) {
    if (!isSafeRelativeImage(screen?.image)) continue;
    try {
      hashes[screen.image] = sha256Hex(fs.readFileSync(path.join(dir, ...screen.image.split('/'))));
    } catch {
      hashes[screen.image] = null;
    }
  }
  return hashes;
}

const isAuthorized = (author, authorizedActors) =>
  authorizedActors instanceof Set ? authorizedActors.has(author) : (authorizedActors ?? []).includes(author);

// Capture-head binding (M2): the manifest's `head` is the commit the screenshots
// were captured at. It is normally an ancestor of the current PR head because
// the screenshot/manifest commit comes after the code commit. The relation is
// computed by the GitHub adapter (`compareCommits`); this pure function decides
// whether that relation is safe:
//   - the capture commit must exist and be an ancestor of the current head
//     (compare status "ahead" or "identical"), and
//   - files changed after the capture commit must be screenshot evidence only
//     (inside the PR's `docs/agent-ops/screens/pr-<N>/` directory).
// Any UI-relevant file changed after capture makes the screenshots stale and
// blocks the gate until the coder re-captures at the current head.
export function evaluateCaptureHead({ manifest, relation, manifestPath }) {
  const captureHead = manifest?.head;
  const screenDir = `${path.posix.dirname(manifestPath)}/`;
  if (!relation || typeof relation !== 'object') {
    return {
      ok: false,
      detail: 'Capture-head binding could not be verified: the GitHub adapter returned no compare data for manifest.head.',
      errors: ['no compare data'],
    };
  }
  if (relation.ok !== true) {
    return {
      ok: false,
      detail: `Capture-head binding could not be verified for manifest.head ${String(captureHead)}: ${relation.error ?? 'compare failed'}.`,
      errors: [relation.error ?? 'compare failed'],
    };
  }
  const errors = [];
  if (relation.status !== 'ahead' && relation.status !== 'identical') {
    errors.push(
      `manifest.head ${captureHead} is not an ancestor of the current PR head (compare status ${JSON.stringify(relation.status)}; expected "ahead" or "identical"). Re-capture at the current head.`,
    );
  }
  if (relation.filesTruncated === true) {
    errors.push('the compare file list between manifest.head and the current PR head was truncated, so post-capture changes cannot be verified; re-capture at the current head.');
  }
  const files = Array.isArray(relation.files) ? relation.files.map(String) : [];
  const disallowed = files.filter((file) => !file.startsWith(screenDir));
  if (disallowed.length > 0) {
    const shown = disallowed.slice(0, 10).join(', ');
    const more = disallowed.length > 10 ? ` (+${disallowed.length - 10} more)` : '';
    errors.push(
      `UI-relevant file(s) outside ${screenDir} changed between capture head ${captureHead} and the current PR head: ${shown}${more}. Re-capture at the current head.`,
    );
  }
  if (errors.length > 0) {
    return { ok: false, detail: `Capture head is stale: ${errors.join('; ')}`, errors };
  }
  return {
    ok: true,
    detail: relation.status === 'identical'
      ? `Manifest capture head ${captureHead} equals the current PR head.`
      : `Manifest capture head ${captureHead} is an ancestor of the current PR head; only screenshot evidence under ${screenDir} changed since capture (${files.length} file(s)).`,
    errors: [],
  };
}

// Evaluate per-screen conductor approval comments against the manifest at the
// exact PR head. The latest decision per screen id (at this head) wins.
export function evaluateScreenApprovals({ manifest, markers, pr, head, authorizedActors }) {
  const warnings = [];
  const screens = Array.isArray(manifest?.screens) ? manifest.screens : [];
  const decisions = new Map();
  let ignored = 0;

  for (const marker of markers ?? []) {
    if (marker.kind !== 'screens') continue;
    if (marker.data?.pr !== pr || marker.data?.head !== head) continue;
    if (!isAuthorized(marker.author, authorizedActors) || marker.data?.role !== 'conductor') {
      if (Array.isArray(marker.data?.screens) && marker.data.screens.length > 0) ignored += 1;
      continue;
    }
    if (!Array.isArray(marker.data.screens)) continue;
    marker.data.screens.forEach((entry, entryIndex) => {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || entry.id.length === 0) return;
      const entryAt = isIsoTimestamp(entry.at) ? entry.at : isIsoTimestamp(marker.data.at) ? marker.data.at : null;
      const sortKey = [entryAt ? Date.parse(entryAt) : 0, marker.order ?? 0, entryIndex];
      const previous = decisions.get(entry.id);
      const newer = !previous
        || sortKey[0] > previous.sortKey[0]
        || (sortKey[0] === previous.sortKey[0] && (sortKey[1] > previous.sortKey[1]
          || (sortKey[1] === previous.sortKey[1] && sortKey[2] >= previous.sortKey[2])));
      if (newer) {
        decisions.set(entry.id, {
          entry,
          entryAt,
          sortKey,
          author: marker.author,
          commentUrl: marker.commentUrl,
          markerAt: marker.data.at,
        });
      }
    });
  }

  if (ignored > 0) {
    warnings.push(`Ignored ${ignored} screen approval marker(s) at this head that were not from an authorized conductor role.`);
  }

  const manifestIds = new Set(screens.map((screen) => screen?.id));
  for (const id of decisions.keys()) {
    if (!manifestIds.has(id)) warnings.push(`Approval for screen "${id}" ignored: screen is not in the manifest.`);
  }

  const results = screens.map((screen) => {
    const decision = decisions.get(screen.id);
    if (!decision) {
      return { id: screen.id, status: 'missing', detail: 'no conductor approval at this head' };
    }
    const { entry, entryAt, author, commentUrl } = decision;
    const base = {
      id: screen.id,
      approvedAt: entryAt,
      approvedBy: author,
      commentUrl,
      note: typeof entry.note === 'string' ? entry.note : undefined,
    };
    if (entry.decision === 'rejected') {
      return { ...base, status: 'rejected', detail: `rejected by conductor${entry.note ? `: ${entry.note}` : ''}` };
    }
    if (entry.decision !== 'approved') {
      return { ...base, status: 'invalid', detail: `unknown decision "${String(entry.decision)}"` };
    }
    if (!entryAt) {
      return { ...base, status: 'invalid', detail: 'approval decision has no ISO-8601 timestamp' };
    }
    const mismatches = [];
    if (entry.sha256 !== screen.sha256) mismatches.push(`sha256 (approved ${String(entry.sha256).slice(0, 12)}…, manifest ${String(screen.sha256).slice(0, 12)}…)`);
    if (entry.route !== screen.route) mismatches.push(`route (approved ${JSON.stringify(entry.route)}, manifest ${JSON.stringify(screen.route)})`);
    if (entry.viewport !== screen.viewport) mismatches.push(`viewport (approved ${JSON.stringify(entry.viewport)}, manifest ${JSON.stringify(screen.viewport)})`);
    if (mismatches.length > 0) {
      return { ...base, status: 'mismatch', detail: `approval does not match the manifest: ${mismatches.join('; ')}` };
    }
    return { ...base, status: 'approved', detail: 'approved' };
  });

  const errors = results
    .filter((result) => result.status !== 'approved')
    .map((result) => `${result.id}: ${result.detail}`);
  return {
    ok: results.length > 0 && errors.length === 0,
    screens: results,
    errors,
    warnings,
    approvedCount: results.filter((result) => result.status === 'approved').length,
    total: results.length,
  };
}

export function describeScreenStatuses(approval) {
  return approval.screens
    .map((screen) => {
      const when = screen.approvedAt ? ` at ${screen.approvedAt}` : '';
      return `  ${screen.status === 'approved' ? 'PASS' : 'FAIL'} ${screen.id} — ${screen.status}${when}`;
    })
    .join('\n');
}
