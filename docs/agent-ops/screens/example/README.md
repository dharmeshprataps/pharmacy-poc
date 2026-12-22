# Illustrative screenshot evidence example (NOT app evidence)

This directory is a **format example only**. It contains:

- `counter-billing.png` — a generated placeholder image, clearly marked "ILLUSTRATIVE EXAMPLE ONLY";
- `screens.json` — an example capture descriptor;
- `manifest.json` — generated from the above by `scripts/agent-screens.mjs manifest`;
- `approval.json` — the payload shape of a `dsh:screens` conductor approval marker.

It uses the fake PR number `999` and a placeholder capture head
`0123456789abcdef0123456789abcdef01234567`. It must never be cited as evidence
for a real PR and must never be copied into `docs/agent-ops/screens/pr-<N>/`
for a real PR.

Real UI PR evidence goes in `docs/agent-ops/screens/pr-<actual PR number>/`:

1. Capture real screenshots from the running app at the stated route + viewport.
2. Write `screens.json` describing each screen.
3. Run `node scripts/agent-screens.mjs manifest --pr <N> --dir docs/agent-ops/screens/pr-<N>`.
4. Commit the manifest + images and apply the `screens:required` label.
5. The conductor inspects the images and runs `node scripts/agent-screens.mjs approve --pr <N> --all`.

The example manifest is validated by the test suite (`scripts/agent-screens.test.mjs`)
against the same validator the merge gate uses. See
[`docs/agent-ops/SCREEN-APPROVAL.md`](../../SCREEN-APPROVAL.md).
