// Pure helpers for the label taxonomy in docs/agent-ops/labels.json.

export const GATE_LABEL_KEYS = Object.freeze([
  'reviewLabel',
  'mergeLabel',
  'architectureRequiredLabel',
  'architectureApprovedLabel',
  'screensRequiredLabel',
  'screensApprovedLabel',
]);

export function flattenTaxonomy(taxonomy) {
  if (!taxonomy || !Array.isArray(taxonomy.groups)) {
    throw new Error('labels.json must contain a groups array');
  }
  const out = [];
  const seen = new Set();
  for (const group of taxonomy.groups) {
    if (!group?.id || !Array.isArray(group.labels)) {
      throw new Error('Each label group needs an id and a labels array');
    }
    for (const label of group.labels) {
      if (!label?.name || !label.color || !label.description) {
        throw new Error(`Label in group ${group.id} needs name, color and description`);
      }
      if (seen.has(label.name)) throw new Error(`Duplicate label in taxonomy: ${label.name}`);
      seen.add(label.name);
      out.push({ name: label.name, color: label.color, description: label.description, group: group.id });
    }
  }
  return out;
}

function normalizeColor(color) {
  return String(color ?? '').replace(/^#/, '').toLowerCase();
}

export function diffLabels(taxonomy, existingLabels) {
  const wanted = flattenTaxonomy(taxonomy);
  const existing = new Map(
    (existingLabels ?? []).map((label) => [label.name, label]),
  );
  const missing = [];
  const outdated = [];
  const ok = [];
  for (const label of wanted) {
    const current = existing.get(label.name);
    if (!current) {
      missing.push(label);
      continue;
    }
    const sameColor = normalizeColor(current.color) === normalizeColor(label.color);
    const sameDescription = String(current.description ?? '') === label.description;
    if (sameColor && sameDescription) ok.push(label);
    else {
      outdated.push({
        label,
        existing: { color: current.color ?? null, description: current.description ?? '' },
        differences: [
          ...(sameColor ? [] : ['color']),
          ...(sameDescription ? [] : ['description']),
        ],
      });
    }
  }
  return { missing, outdated, ok, wanted };
}

export function taxonomyNames(taxonomy) {
  return flattenTaxonomy(taxonomy).map((label) => label.name);
}

// Every label the gate cares about must be declared in labels.json.
export function validateConfigLabels(config, taxonomy) {
  const names = new Set(taxonomyNames(taxonomy));
  const errors = [];
  for (const key of GATE_LABEL_KEYS) {
    const value = config?.[key];
    if (typeof value !== 'string' || value.length === 0) {
      errors.push(`config.${key} is missing`);
    } else if (!names.has(value)) {
      errors.push(`config.${key}=${value} is not declared in labels.json`);
    }
  }
  return { ok: errors.length === 0, errors };
}
