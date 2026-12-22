// Tests for the label taxonomy helpers + config/labels consistency.
// Run: node --test scripts/agent-*.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { flattenTaxonomy, diffLabels, validateConfigLabels, taxonomyNames, GATE_LABEL_KEYS } from './agent-lib/labels-core.mjs';
import { loadConfig, loadTaxonomy, REPO_ROOT } from './agent-lib/runtime.mjs';

const config = loadConfig();
const taxonomy = loadTaxonomy();
const labels = flattenTaxonomy(taxonomy);
const existing = labels.map(({ name, color, description }) => ({ name, color, description }));

test('taxonomy: labels flatten with unique names, valid 6-hex colors and descriptions', () => {
  assert.equal(labels.length, 18);
  assert.equal(new Set(labels.map((label) => label.name)).size, 18);
  for (const label of labels) {
    assert.match(label.color, /^[0-9a-f]{6}$/i, label.name);
    assert.ok(label.description.trim().length > 0, label.name);
    assert.ok(label.group.length > 0, label.name);
  }
  assert.deepEqual(
    taxonomyNames(taxonomy).filter((name) => name.startsWith('status:')),
    ['status:in-progress', 'status:in-review', 'status:blocked', 'status:done'],
  );
  assert.deepEqual(
    taxonomyNames(taxonomy).filter((name) => name.startsWith('type:')).sort(),
    ['type:bug', 'type:chore', 'type:docs', 'type:feature', 'type:process', 'type:test'],
  );
});

test('taxonomy: duplicate labels or missing fields are rejected', () => {
  assert.throws(() => flattenTaxonomy({ groups: [{ id: 'g', labels: [{ name: 'a', color: 'ffffff', description: 'x' }, { name: 'a', color: 'ffffff', description: 'x' }] }] }), /Duplicate label/);
  assert.throws(() => flattenTaxonomy({ groups: [{ id: 'g', labels: [{ name: 'a' }] }] }), /name, color and description/);
  assert.throws(() => flattenTaxonomy({}), /groups/);
});

test('diff: matching repository labels produce no missing/outdated entries', () => {
  const diff = diffLabels(taxonomy, existing);
  assert.equal(diff.missing.length, 0);
  assert.equal(diff.outdated.length, 0);
  assert.equal(diff.ok.length, labels.length);
});

test('diff: missing labels, color drift and description drift are detected; shorthand hex is normalised', () => {
  const partial = existing.filter((label) => label.name !== 'status:done' && label.name !== 'review:approved').map((label) => (
    label.name === 'merge:approved'
      ? { ...label, color: '00ff00', description: 'stale description' }
      : { ...label, color: `#${label.color}` }
  ));
  const diff = diffLabels(taxonomy, partial);
  assert.deepEqual(diff.missing.map((label) => label.name).sort(), ['review:approved', 'status:done']);
  assert.equal(diff.outdated.length, 1);
  assert.equal(diff.outdated[0].label.name, 'merge:approved');
  assert.deepEqual(diff.outdated[0].differences, ['color', 'description']);
});

test('config: every gate label is declared in labels.json and the required checks are named', () => {
  const validation = validateConfigLabels(config, taxonomy);
  assert.equal(validation.ok, true, validation.errors.join('; '));
  assert.equal(GATE_LABEL_KEYS.length, 6);
  assert.deepEqual(config.requiredChecks, ['verify', 'pr-policy']);
  assert.deepEqual(config.requiredCheckWorkflows, { verify: 'CI', 'pr-policy': 'PR policy' });
  assert.equal(config.baseBranch, 'main');
  assert.equal(config.mergeMethod, 'squash');
  assert.equal(config.allowSameAccountApproval, true);
});

test('config: validateConfigLabels reports undeclared and missing labels', () => {
  const bad = { ...config, reviewLabel: 'nope:approved', mergeLabel: undefined };
  const result = validateConfigLabels(bad, taxonomy);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => /config.mergeLabel is missing/.test(error)));
  assert.ok(result.errors.some((error) => /config.reviewLabel=nope:approved is not declared/.test(error)));
});

test('docs/LABELS.md documents every label in labels.json', () => {
  const docPath = path.join(REPO_ROOT, 'docs', 'agent-ops', 'LABELS.md');
  assert.ok(fs.existsSync(docPath), 'docs/agent-ops/LABELS.md must exist');
  const doc = fs.readFileSync(docPath, 'utf8');
  for (const label of labels) {
    assert.ok(doc.includes(`\`${label.name}\``), `LABELS.md is missing ${label.name}`);
  }
});
