# `review-workbench`

A dedicated, durable human–agent code review workbench built on:
- **`diff-review`** for Git-aware `diff-review/1` review artifacts, blob-bound viewed marks, line-anchor mapping, and native source-buffer editing (major modes, LSP, xref, Evil).
- **`@effect/ui-emacs`** for structured supervisory UI surfaces (`*Review Workbench*`: Inbox, Detail, Nonblocking Exploratory Panel).
- **`agent-shell`** for ACP session correlation and structured revision-bound feedback delivery (strictly separated from ACP mid-turn permission prompts).

## Architecture Overview

- **Canonical review facts (`diff-review/1`):** Owned exclusively by `diff-review` JSON files (`<git-common-dir>/review/<branch>.json` or explicit file paths) + Git. Never duplicated in a second verdict/comment store.
- **Durable orchestration metadata (`review-workbench-meta/1`):** Stored separately under `$XDG_STATE_HOME/review-workbench` (or `REVIEW_WORKBENCH_STATE_DIR`) with cross-repo `index.json` + per-review `reviews/<reviewId>.json`. Survives UI closure, Emacs restart, worktree deletion, and agent-session loss.
- **Write & concurrency protocol (ADR-002):** Advisory per-file `.lock` (`O_CREAT | O_EXCL` with stale-lock reclamation) + SHA-256 revision checks (OCC) + atomic temp-file + `fsync` + `rename` + idempotency keys for comments, replies, and handoffs.
- **Trust boundary (ADR-003 & ADR-006):** No generic `eval` RPC. Emacs registers only 5 named capability-scoped handlers (`review.openReview`, `review.openAnchor`, `review.listAgentSessions`, `review.deliverHandoff`, `review.openAgentBuffer`). Human verdicts are rejected for `actor.kind !== "human"`, and optional AG-UI / A2UI adapters cannot mutate canonical verdicts or execute arbitrary code.

## Setup & Development

```sh
pnpm install
pnpm check
pnpm build
pnpm test
EMACS=/path/to/emacs pnpm test:elisp
```

## Emacs Configuration

```elisp
(add-to-list 'load-path "~/Work/effect-ui-emacs/elisp")
(add-to-list 'load-path "~/Work/review-workbench/elisp")
(require 'review-workbench)

;; Optional: use emacs-state for Effect UI supervisory buffers when using Evil
;; (with-eval-after-load 'evil
;;   (evil-set-initial-state 'effect-ui-mode 'emacs))
```

### Running the Workbench

1. **Subprocess stdio mode:** Run `M-x review-workbench` inside Emacs.
2. **Shared Unix-socket daemon mode:**
   ```sh
   pnpm start
   ```
   Then run `M-x review-workbench-connect-daemon` in Emacs.

### Keybindings in `*Review Workbench*`
- `1` / `2` / `3`: Switch between **Inbox**, **Detail**, and **Exploratory** tabs
- `n` / `p`: Select next / previous review
- `RET`: Inspect selected review detail
- `o`: Open native `diff-review` buffer (preserves major modes, LSP, Evil)
- `d`: Defer / resume review independently of agent chat history
- `g`: Refresh all reviews from Git + `diff-review/1`
- `q`: Quit workbench (all acknowledged state remains durable on disk)

## Extension Points

- **Additional agent harnesses:** Implement `Ports.AgentHandoffPort` (`listSessions`, `deliverHandoff`) and provide it as an Effect `Layer`.
- **Additional supervisory views:** Subscribe to `ReviewOrchestrator.reviewsRef` (`SubscriptionRef`) and `ReviewOrchestrator.events` (`Stream<ReviewDomainEvent>`) and mount additional `EmacsHost.mountEffect` surfaces.
- **Optional AG-UI / A2UI interoperability (ADR-006):**
  - `review-workbench/protocols/AgUiAdapter`: Projects authoritative snapshots and namespaced `review-workbench.v1.*` events; validates and guards inbound AG-UI v1.0 events.
  - `review-workbench/protocols/A2UiInterpreter`: Validates restricted A2UI adjacency-list surfaces with allowlisted components, resource/depth/cycle bounds, and nonblocking typed user actions.
  - Both adapters are completely optional; disabling them does not affect the native review workflow.

## Metadata Migration & Rollback Strategy

- **Existing `diff-review/1` files:** Opened in place with zero format migration. Unknown JSON fields are preserved verbatim. Unresolved comments omit `"resolved"` to remain 100% compatible with unpatched `diff-review` (`49cba292`).
- **Orchestration store (`review-workbench-meta/1`):** Additive and completely isolated from Git repositories and `diff-review/1` JSON files.
- **Rollback:** Stopping `review-workbench` and removing `$XDG_STATE_HOME/review-workbench` leaves every Git repository and every `diff-review/1` file intact and immediately usable with plain `diff-review`.

## Documentation & ADRs

- [Repository Audit & Gap Matrix](docs/00-repository-audit.md)
- [ADR-001: State Ownership](docs/adr/001-state-ownership.md)
- [ADR-002: Persistence & Concurrency](docs/adr/002-persistence-and-concurrency.md)
- [ADR-003: Language & Runtime Boundary](docs/adr/003-language-and-runtime-boundary.md)
- [ADR-004: Upstream Integration Strategy](docs/adr/004-upstream-integration-strategy.md)
- [ADR-005: Repository & Package Layout](docs/adr/005-repository-and-package-layout.md)
- [ADR-006: AG-UI & A2UI Interoperability](docs/adr/006-ag-ui-and-a2ui-interoperability.md)
- [Progress Report & Invariant Verification Matrix](docs/progress-report.md)
- [Upstream `diff-review` Patches](patches/diff-review/README.md)
