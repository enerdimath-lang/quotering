# ADR-0008: Git workflow and phase gating

Status: accepted (2026-12-09)

## Context

The build brief says to stop after every phase and wait for approval. The product owner's instruction when starting the
work was to finish all phases, phase by phase, committing each one. The direct instruction takes precedence for
pacing; the brief's safety rules still apply.

## Decision

- `main` holds the Phase 0 commit (planning documents) and is not moved again without approval.
- Each phase gets a short-lived branch `feature/phase-NN-name`, created from the previous phase's branch. This keeps
  one reviewable commit range per phase while work continues.
- A phase is committed only after lint, typecheck, tests and build pass. The phase log records the commands and results.
- Conventional Commit messages. Small follow-up fixes within a phase are separate commits on that phase's branch.
- No push, no merge into `main`, no force-push, no history rewriting without explicit approval.
- No secrets, `.env` files or real customer data are committed. The the earlier platform reference folders are ignored.

## Merging

When a phase is approved, fast-forward `main` to that phase's branch:

```
git switch main
git merge --ff-only feature/phase-NN-name
```

Because the branches are stacked, approving phase N approves everything before it.
