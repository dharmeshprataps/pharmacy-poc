## Summary

<!-- What changed and why, in 2–5 bullets. Reference the requirement ID(s). -->

## Linked issue / task

<!-- Required by the PR policy: reference a DSH Team task and/or an issue. Use "Closes #<n>" only when the PR fully satisfies that issue's Definition of Done. -->

- Task: task-<n>
- Issue: Refs #<n> (or "Closes #<n>")

## Changes

<!-- Key files / behaviour changes. Note anything intentionally out of scope. -->

## Tests

<!-- Required: commands actually run and their real results (copy the relevant output). Do not paste fabricated or unrun results. -->

```text
$ <command>
<actual output>
```

## Screenshots / evidence

<!-- If the PR changes any user-visible screen, dialog, report, print layout or mobile screen:
     - [ ] `screens:required` label applied
     - [ ] manifest committed at docs/agent-ops/screens/pr-<N>/manifest.json with real PNG captures
     - [ ] every changed screen listed below (id · route · viewport)
     If not a UI change: write "Not applicable — no user-visible UI change." and attach the relevant non-UI evidence. -->

Not applicable — no user-visible UI change.

| Screen id | Route | Viewport | Image (in manifest) |
| --- | --- | --- | --- |
| | | | |

## Risks / decisions

<!-- Known limitations, unresolved risks, decisions that need the conductor/user, and follow-ups. State unmet acceptance criteria explicitly. -->

- 

## Agent checklist

- [ ] Issue acceptance criteria / Definition of Done addressed, or gaps listed above
- [ ] Tests were run and results copied verbatim (plus evidence required by the issue, e.g. Windows/Android hardware)
- [ ] No secrets, real patient data, or fabricated evidence
- [ ] No `review:approved`, `architecture:*`, `screens:*` or `merge:approved` labels added by the coder
- [ ] UI PRs: `screens:required` label + manifest covering every screen; non-UI PRs: stated above
- [ ] Merge evidence follows `docs/agent-ops/GITHUB-WORKFLOW.md` (CI `verify` + `pr-policy` green from their pinned workflows, reviewer approval, architecture signoff when requested, screenshots when required, reviewer-recorded merge approval under user-delegated merge authority)
