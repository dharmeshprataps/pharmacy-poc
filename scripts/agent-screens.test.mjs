// Tests for screenshot manifest validation, builds and per-screen approval
// matching. Run: node --test scripts/agent-*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  validateManifest, buildManifest, hashLocalImages, evaluateScreenApprovals, manifestPathFor,
  sha256Hex, isSafeRelativeImage,
} from './agent-lib/screens-core.mjs';
import { formatMarker, parseMarkers, collectMarkers } from './agent-lib/markers.mjs';
import { readJson, REPO_ROOT, loadConfig } from './agent-lib/runtime.mjs';

const config = loadConfig();
const PR = 42;
const HEAD = 'a'.repeat(40);
const OLD_HEAD = 'b'.repeat(40);
const AT = '2026-12-22T10:00:00.000Z';
const LATER = '2026-12-22T11:00:00.000Z';
const CONDUCTOR = 'dharmeshprataps';
const OUTSIDER = 'mallory';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const MANIFEST_PATH = `docs/agent-ops/screens/pr-${PR}/manifest.json`;

const goodScreen = (over = {}) => ({
  id: 'counter-billing',
  title: 'Counter billing',
  route: '/billing',
  viewport: '1366x768',
  image: 'counter-billing.png',
  sha256: SHA_A,
  capturedAt: AT,
  ...over,
});

const goodManifest = (over = {}) => ({
  schemaVersion: 1,
  pr: PR,
  head: HEAD,
  generatedAt: AT,
  generator: 'scripts/agent-screens.mjs manifest',
  screens: [goodScreen()],
  ...over,
});

const hashes = (screens = [goodScreen()]) => Object.fromEntries(screens.map((screen) => [screen.image, screen.sha256]));
const validate = (data, over = {}) => validateManifest(data, { pr: PR, imageHashes: hashes(data?.screens), ...over });

// ---------------------------------------------------------------------------
// validateManifest
// ---------------------------------------------------------------------------

test('manifest: a valid manifest with matching image hash passes', () => {
  const result = validate(goodManifest());
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.screens.length, 1);
});

test('manifest: wrong PR number fails', () => {
  const result = validate(goodManifest({ pr: 99 }));
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /does not match PR #42/);
});

test('manifest: empty screens and non-object data fail', () => {
  assert.equal(validate(goodManifest({ screens: [] })).ok, false);
  assert.equal(validate(null).ok, false);
  assert.equal(validate([]).ok, false);
});

test('manifest: duplicate screen ids are rejected', () => {
  const screens = [goodScreen(), goodScreen({ image: 'two.png', sha256: SHA_B })];
  const result = validate(goodManifest({ screens }), { imageHashes: { ...hashes(screens), 'two.png': SHA_B } });
  assert.equal(result.ok, false);
  assert.match(result.errors.join(' '), /duplicated/);
});

test('manifest: bad id / viewport / route / sha / timestamps are reported', () => {
  const result = validate(goodManifest({
    generatedAt: 'not-a-date',
    screens: [goodScreen({ id: 'Bad ID', viewport: 'wide', route: '/bill ing', sha256: 'xyz', capturedAt: 'yesterday' })],
  }));
  const text = result.errors.join('\n');
  assert.match(text, /generatedAt/);
  assert.match(text, /id must match/);
  assert.match(text, /viewport must look like/);
  assert.match(text, /route must not contain whitespace/);
  assert.match(text, /sha256 must be a 64-character/);
  assert.match(text, /capturedAt/);
});

test('manifest: unsafe image paths are rejected', () => {
  for (const image of ['../secret.png', '/etc/passwd.png', 'a/../../b.png', 'notes.txt', 'a//b.png', 'C:\\x.png']) {
    assert.equal(isSafeRelativeImage(image), false, image);
    const result = validate(goodManifest({ screens: [goodScreen({ image })] }));
    assert.equal(result.ok, false, image);
  }
  assert.equal(isSafeRelativeImage('screens/counter-billing.png'), true);
});

test('manifest: unknown fields are rejected (schema parity)', () => {
  assert.ok(validate(goodManifest({ extra: true })).errors.some((error) => error.includes('unknown field "extra"')));
  assert.ok(validate(goodManifest({ screens: [goodScreen({ extra: true })] })).errors.some((error) => error.includes('unknown field "extra"')));
});

test('manifest: missing or mismatched image hash fails', () => {
  const missing = validateManifest(goodManifest(), { pr: PR, imageHashes: {} });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join(' '), /was not found next to the manifest/);

  const mismatch = validateManifest(goodManifest(), { pr: PR, imageHashes: { 'counter-billing.png': SHA_B } });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.errors.join(' '), /sha256 mismatch/);
});

test('manifest: bad head SHA fails', () => {
  assert.equal(validate(goodManifest({ head: 'abc123' })).ok, false);
  assert.equal(validate(goodManifest({ head: 'A'.repeat(40) })).ok, false);
});

test('manifest: requirement of images can be turned off for shape-only validation', () => {
  const result = validateManifest(goodManifest(), { pr: PR, requireImages: false });
  assert.equal(result.ok, true, result.errors.join('; '));
});

// ---------------------------------------------------------------------------
// buildManifest / hashLocalImages
// ---------------------------------------------------------------------------

test('buildManifest: hashes real image bytes and produces a valid manifest', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-screens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const png = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'agent-ops', 'screens', 'example', 'counter-billing.png'));
  fs.writeFileSync(path.join(dir, 'billing.png'), png);
  const manifest = buildManifest({
    pr: 7,
    head: HEAD,
    dir,
    now: AT,
    input: {
      screens: [{ id: 'billing', title: 'Billing', route: '/billing', viewport: '1366x768', image: 'billing.png', capturedAt: AT, evidence: 'test' }],
    },
  });
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.pr, 7);
  assert.equal(manifest.head, HEAD);
  assert.equal(manifest.generatedAt, AT);
  assert.equal(manifest.screens[0].sha256, sha256Hex(png));
  assert.equal(manifest.screens[0].evidence, 'test');
  const validation = validateManifest(manifest, { pr: 7, imageHashes: hashLocalImages(manifest, dir) });
  assert.equal(validation.ok, true, validation.errors.join('; '));
});

test('buildManifest: rejects bad head, empty input and missing images', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-screens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = { screens: [{ id: 'billing', title: 'Billing', route: '/billing', viewport: '1366x768', image: 'missing.png' }] };
  assert.throws(() => buildManifest({ pr: 7, head: HEAD, dir, input }), /image not found/);
  assert.throws(() => buildManifest({ pr: 7, head: 'short', dir, input }), /40-character/);
  assert.throws(() => buildManifest({ pr: 7, head: HEAD, dir, input: [] }), /non-empty/);
  fs.writeFileSync(path.join(dir, 'empty.png'), '');
  assert.throws(
    () => buildManifest({ pr: 7, head: HEAD, dir, input: { screens: [{ id: 'billing', title: 'Billing', route: '/billing', viewport: '1366x768', image: 'empty.png' }] } }),
    /image is empty/,
  );
});

test('buildManifest: sibling directory traversal image is rejected', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-screens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(
    () => buildManifest({ pr: 7, head: HEAD, dir, input: { screens: [{ id: 'billing', title: 'Billing', route: '/billing', viewport: '1366x768', image: '../x.png' }] } }),
    /safe relative/,
  );
});

test('manifestPathFor: substitutes the PR number', () => {
  assert.equal(manifestPathFor(42, config), 'docs/agent-ops/screens/pr-42/manifest.json');
});

// ---------------------------------------------------------------------------
// evaluateScreenApprovals
// ---------------------------------------------------------------------------

const screenA = goodScreen();
const screenB = goodScreen({ id: 'invoice-history', title: 'Invoice history', route: '/invoices', image: 'invoice-history.png', sha256: SHA_B });
const twoScreenManifest = goodManifest({ screens: [screenA, screenB] });
const allHashes = hashes([screenA, screenB]);

function decision(screen, over = {}) {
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

function markersFor(items) {
  return collectMarkers(items).markers;
}

function screenComment(decisions, { head = HEAD, at = AT, role = 'conductor', author = CONDUCTOR } = {}) {
  return {
    author,
    body: formatMarker('screens', { v: 1, pr: PR, head, role, at, screens: decisions }),
    createdAt: at,
    url: 'https://example.test/pr-comment',
  };
}

test('approvals: every manifest screen approved at the exact head passes', () => {
  const result = evaluateScreenApprovals({
    manifest: twoScreenManifest,
    markers: markersFor([screenComment([decision(screenA), decision(screenB)])]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.approvedCount, 2);
  assert.equal(result.total, 2);
});

test('approvals: a screen with no approval is missing and blocks', () => {
  const result = evaluateScreenApprovals({
    manifest: twoScreenManifest,
    markers: markersFor([screenComment([decision(screenA)])]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(result.ok, false);
  assert.equal(result.screens.find((screen) => screen.id === 'invoice-history').status, 'missing');
  assert.match(result.errors.join(' '), /invoice-history: no conductor approval/);
});

test('approvals: latest decision per screen wins (later rejection overrides earlier approval)', () => {
  const markers = markersFor([
    screenComment([decision(screenA), decision(screenB)], { at: AT }),
    screenComment([decision(screenB, { decision: 'rejected', at: LATER, note: 'Wrong totals' })], { at: LATER }),
  ]);
  const result = evaluateScreenApprovals({ manifest: twoScreenManifest, markers, pr: PR, head: HEAD, authorizedActors: [CONDUCTOR] });
  assert.equal(result.ok, false);
  assert.equal(result.screens.find((screen) => screen.id === 'counter-billing').status, 'approved');
  assert.equal(result.screens.find((screen) => screen.id === 'invoice-history').status, 'rejected');
  assert.match(result.errors.join(' '), /Wrong totals/);
});

test('approvals: later approval overrides an earlier rejection', () => {
  const markers = markersFor([
    screenComment([decision(screenA, { decision: 'rejected', at: AT })], { at: AT }),
    screenComment([decision(screenA, { at: LATER })], { at: LATER }),
  ]);
  const result = evaluateScreenApprovals({ manifest: goodManifest(), markers, pr: PR, head: HEAD, authorizedActors: [CONDUCTOR] });
  assert.equal(result.ok, true, result.errors.join('; '));
});

test('approvals: hash, route or viewport mismatch is not an approval', () => {
  for (const over of [{ sha256: SHA_B }, { route: '/elsewhere' }, { viewport: '1920x1080' }]) {
    const result = evaluateScreenApprovals({
      manifest: goodManifest(),
      markers: markersFor([screenComment([decision(screenA, over)])]),
      pr: PR,
      head: HEAD,
      authorizedActors: [CONDUCTOR],
    });
    assert.equal(result.ok, false, JSON.stringify(over));
    assert.equal(result.screens[0].status, 'mismatch');
  }
});

test('approvals: markers for another head or another PR are ignored', () => {
  const otherHead = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([screenComment([decision(screenA)], { head: OLD_HEAD })]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(otherHead.ok, false);
  assert.equal(otherHead.screens[0].status, 'missing');

  const otherPr = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([{ ...screenComment([decision(screenA)]), body: formatMarker('screens', { v: 1, pr: 99, head: HEAD, role: 'conductor', at: AT, screens: [decision(screenA)] }) }]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(otherPr.ok, false);
});

test('approvals: unauthorized authors and non-conductor roles are ignored with a warning', () => {
  const unauthorized = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([screenComment([decision(screenA)], { author: OUTSIDER })]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(unauthorized.ok, false);
  assert.ok(unauthorized.warnings.some((warning) => /authorized conductor role/.test(warning)));

  const wrongRole = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([screenComment([decision(screenA)], { role: 'reviewer' })]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(wrongRole.ok, false);
});

test('approvals: approvals for screens not in the manifest are ignored with a warning', () => {
  const result = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([screenComment([decision(screenA), decision({ ...screenA, id: 'ghost' })])]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.ok(result.warnings.some((warning) => /"ghost" ignored/.test(warning)));
});

test('approvals: per-screen timestamp is required (falls back to marker at; otherwise invalid)', () => {
  const missingAt = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([screenComment([decision(screenA, { at: undefined })])]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  // falls back to the marker's valid `at`
  assert.equal(missingAt.ok, true, missingAt.errors.join('; '));

  const noTimes = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([{ ...screenComment([decision(screenA, { at: undefined })]), body: formatMarker('screens', { v: 1, pr: PR, head: HEAD, role: 'conductor', screens: [decision(screenA, { at: undefined })] }) }]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(noTimes.ok, false);
  assert.equal(noTimes.screens[0].status, 'invalid');
});

test('approvals: unknown decision value is invalid', () => {
  const result = evaluateScreenApprovals({
    manifest: goodManifest(),
    markers: markersFor([screenComment([decision(screenA, { decision: 'maybe' })])]),
    pr: PR,
    head: HEAD,
    authorizedActors: [CONDUCTOR],
  });
  assert.equal(result.ok, false);
  assert.equal(result.screens[0].status, 'invalid');
});

test('approvals: a comment with multiple markers is processed in order', () => {
  const comment = {
    author: CONDUCTOR,
    body: `${formatMarker('screens', { v: 1, pr: PR, head: HEAD, role: 'conductor', at: AT, screens: [decision(screenA, { decision: 'rejected' })] })}\n${formatMarker('screens', { v: 1, pr: PR, head: HEAD, role: 'conductor', at: LATER, screens: [decision(screenA)] })}`,
    createdAt: AT,
    url: 'https://example.test/multi',
  };
  const result = evaluateScreenApprovals({ manifest: goodManifest(), markers: markersFor([comment]), pr: PR, head: HEAD, authorizedActors: [CONDUCTOR] });
  assert.equal(result.ok, true, result.errors.join('; '));
});

test('approvals: empty manifest never passes', () => {
  const result = evaluateScreenApprovals({ manifest: goodManifest({ screens: [] }), markers: [], pr: PR, head: HEAD, authorizedActors: [CONDUCTOR] });
  assert.equal(result.ok, false);
});

// ---------------------------------------------------------------------------
// Example artifacts: must be valid under the same validator (clearly illustrative)
// ---------------------------------------------------------------------------

test('example: manifest + approval are valid and mutually consistent (illustrative PR 999)', () => {
  const exampleDir = path.join(REPO_ROOT, 'docs', 'agent-ops', 'screens', 'example');
  const manifest = readJson(path.join(exampleDir, 'manifest.json'));
  const imageHashes = hashLocalImages(manifest, exampleDir);
  const validation = validateManifest(manifest, { pr: 999, imageHashes });
  assert.equal(validation.ok, true, validation.errors.join('; '));
  assert.equal(manifest.pr, 999);

  const approval = readJson(path.join(exampleDir, 'approval.json'));
  assert.equal(approval.role, 'conductor');
  assert.equal(approval.pr, 999);
  assert.equal(approval.head, manifest.head);
  const marker = formatMarker('screens', approval);
  const parsed = parseMarkers(marker);
  assert.equal(parsed.malformed.length, 0);
  const markers = markersFor([{ author: CONDUCTOR, body: marker, createdAt: approval.at, url: 'https://example.test/example' }]);
  const result = evaluateScreenApprovals({ manifest, markers, pr: 999, head: approval.head, authorizedActors: [CONDUCTOR] });
  assert.equal(result.ok, true, result.errors.join('; '));
  assert.equal(result.screens[0].status, 'approved');
});

test('example: README and placeholder clearly mark the example as non-evidence', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'agent-ops', 'screens', 'example', 'README.md'), 'utf8');
  assert.match(readme, /NOT app evidence/i);
  assert.match(readme, /ILLUSTRATIVE/i);
  const manifest = readJson(path.join(REPO_ROOT, 'docs', 'agent-ops', 'screens', 'example', 'manifest.json'));
  assert.match(manifest.screens[0].notes, /ILLUSTRATIVE/);
});
