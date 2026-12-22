// Structured, head-bound approval markers stored in PR comments.
//
// A marker is a single HTML comment:
//   <!-- dsh:<kind> {"v":1,"pr":12,"head":"<40-hex>","at":"<ISO>",...} -->
//
// HTML comments are hidden in rendered PRs, survive edits, and are trivial to
// parse. The JSON is escaped so it can never contain `-->` or `<`/`>`.
// Only machine-generated markers (via agent-review.mjs, agent-screens.mjs and
// agent-gate.mjs) should be posted.

export const MARKER_KINDS = Object.freeze([
  'review',
  'architecture-request',
  'architecture-signoff',
  'screens',
  'merge-approval',
]);

const MARKER_RE = /<!--\s*dsh:([a-z][a-z0-9-]*)\s+(\{[\s\S]*?\})\s*-->/g;

function escapeForHtmlComment(json) {
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function formatMarker(kind, data) {
  if (!MARKER_KINDS.includes(kind)) {
    throw new Error(`Unknown marker kind: ${kind}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('Marker payload must be a plain object');
  }
  const json = JSON.stringify(data);
  if (typeof json !== 'string') {
    throw new Error('Marker payload is not JSON-serializable');
  }
  return `<!-- dsh:${kind} ${escapeForHtmlComment(json)} -->`;
}

export function parseMarkers(body) {
  const text = typeof body === 'string' ? body : '';
  const markers = [];
  const malformed = [];
  MARKER_RE.lastIndex = 0;
  let match;
  while ((match = MARKER_RE.exec(text)) !== null) {
    try {
      const data = JSON.parse(match[2]);
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('marker payload must be a JSON object');
      }
      markers.push({ kind: match[1], data, index: match.index });
    } catch (error) {
      malformed.push({ kind: match[1], raw: match[0], error: error.message });
    }
  }
  return { markers, malformed };
}

// Flatten marker-bearing comments/reviews into ordered marker records.
// commentItems: [{ author, body, createdAt, url }]
export function collectMarkers(commentItems = []) {
  const out = [];
  const malformed = [];
  let order = 0;
  commentItems.forEach((item, commentIndex) => {
    const body = typeof item?.body === 'string' ? item.body : '';
    const parsed = parseMarkers(body);
    for (const marker of parsed.markers) {
      out.push({
        kind: marker.kind,
        data: marker.data,
        author: item?.author ?? null,
        commentUrl: item?.url ?? null,
        commentCreatedAt: item?.createdAt ?? null,
        commentIndex,
        order: order++,
      });
    }
    for (const bad of parsed.malformed) {
      malformed.push({ ...bad, author: item?.author ?? null, commentIndex });
    }
  });
  return { markers: out, malformed };
}

function markerTime(marker) {
  const raw = marker?.data?.at ?? marker?.commentCreatedAt;
  const parsed = typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

// Chronological order: the marker's own `at` timestamp first, then the order
// in which comments were read. The last item is the latest decision.
export function sortMarkersByTime(markers) {
  return [...markers].sort(
    (a, b) => markerTime(a) - markerTime(b) || (a.order ?? 0) - (b.order ?? 0),
  );
}

export function latestMarkerFor(markers, { kind, pr, head }) {
  const candidates = (markers ?? []).filter(
    (marker) => marker.kind === kind && marker.data?.pr === pr && marker.data?.head === head,
  );
  const sorted = sortMarkersByTime(candidates);
  return { latest: sorted.at(-1) ?? null, candidates: sorted };
}

export function otherHeadMarkers(markers, { kind, pr, head }) {
  return (markers ?? []).filter(
    (marker) => marker.kind === kind && marker.data?.pr === pr && marker.data?.head !== head,
  );
}
