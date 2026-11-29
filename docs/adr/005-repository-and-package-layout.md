# ADR-005: Repository Location, Package Name, and Release Strategy

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

We need a descriptive, collision-free name and clean standalone repository layout that keeps the generic rendering backend (`effect-ui-emacs`) decoupled from the code review application, while avoiding symbol collisions with `diff-review`, `agent-shell`, `effect-ui`, and the already-installed `nineluj/agent-review`.

## Decision

1. **Package & Prefix Names:**
   - Repository & npm package: **`review-workbench`** (`~/Work/review-workbench`)
   - Emacs Lisp feature & symbol prefix: **`review-workbench`** (`review-workbench-*`)
   - Durable state directory: `$XDG_STATE_HOME/review-workbench` (override via `REVIEW_WORKBENCH_STATE_DIR`)
2. **Standalone Repository Layout:**
   ```
   review-workbench/
     package.json
     tsconfig.base.json / tsconfig.json / tsconfig.src.json / tsconfig.test.json
     vitest.config.ts
     README.md
     docs/
       00-repository-audit.md
       progress-report.md
       adr/001..006-*.md
     src/
       index.ts
       Contracts.ts           # Versioned schemas, IDs, errors, state machine models
       Ports.ts               # ReviewEngine, OrchestrationStore, AgentHandoffPort, HostNavigator
       FileLock.ts            # Advisory .lock + atomic temp-file/fsync/rename
       DiffReviewAdapter.ts   # Git + diff-review/1 engine
       OrchestrationStore.ts  # Durable JSON orchestration store
       ReviewOrchestrator.ts  # Workflow, handoff, invalidation, conflict & exploratory services
       AgentHandoff.ts        # Deterministic fake agent + structured formatter + RPC adapter
       protocols/
         AgUiAdapter.ts       # Optional AG-UI v1.0 boundary adapter
         A2UiInterpreter.ts   # Optional restricted A2UI exploratory surface interpreter
       ui/
         ReviewApp.ts         # Effect UI Inbox, Detail & Exploratory supervisory components
       Daemon.ts              # Shared EmacsDaemon / stdio runner
     test/
       ...
     elisp/
       review-workbench.el
       review-workbench-diff-review.el
       review-workbench-agent-shell.el
       test/review-workbench-test.el
     patches/diff-review/
       0001-Write-review-JSON-atomically-preserve-false-and-relo.patch
       0002-Add-minimal-public-programmatic-API-and-change-hooks.patch
   ```
3. **Dependency & Release Strategy:**
   - Consumes `@effect/ui-emacs` via local sibling path (`file:../effect-ui-emacs/packages/ui-emacs`) during local development, switchable to a published version once `@effect/ui-emacs` is published to npm.
   - Elisp files live under `elisp/*.el`, ready for `straight.el` (`:files ("elisp/*.el")`) or MELPA.

## Consequences

- **Positive:** Clean separation of concerns between `effect-ui-emacs` (generic renderer) and `review-workbench` (dedicated human–agent code review application); descriptive, host-agnostic name; zero symbol collisions.
- **Negative:** Requires sibling checkout `../effect-ui-emacs` until `@effect/ui-emacs` is published to npm.
