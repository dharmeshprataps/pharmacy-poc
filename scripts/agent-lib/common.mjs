// Shared small helpers for the pharmacy-poc agent-ops tooling.
// Pure functions only: no GitHub or filesystem side effects here.

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isHex40(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

export function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value));
}

export function shortSha(value) {
  return typeof value === 'string' ? value.slice(0, 12) : String(value ?? '');
}

export function isoNow() {
  return new Date().toISOString();
}

export function unique(values) {
  return [...new Set(values)];
}

export function deepClone(value) {
  return structuredClone(value);
}

export function formatList(values) {
  return values.length === 0 ? '(none)' : values.join(', ');
}

// Human-authored text (review summaries, notes) is rendered into PR comments.
// Neutralise HTML comment delimiters so free text can never forge a marker.
export function escapeCommentText(text) {
  return String(text ?? '').replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;');
}
