# ADR-003: Language and Runtime Boundary

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

The system combines:
1. Pure domain logic, versioned schemas, concurrency/idempotency protocols, Git inspection, durable storage, and Effect UI supervisory applications (`@effect/ui-emacs`).
2. Native Emacs editor interactions: opening real source buffers in `diff-review-file-mode` with major modes/LSP/Evil/xref, and interacting with live `agent-shell` buffers via Elisp APIs (`agent-shell-buffers`, `agent-shell-subscribe-to`, `agent-shell-prompt-queue`).

## Decision

Adopt a clean two-runtime split connected by a **capability-scoped NDJSON RPC boundary** over `effect-ui-emacs`:

| Concern | Runtime / Language | Location |
|---|---|---|
| Schemas, branded IDs, typed errors, ports | TypeScript + Effect v4 | `src/Contracts.ts`, `src/Ports.ts` |
| Git + `diff-review/1` engine adapter | TypeScript + Effect v4 (calling `git` CLI via `execFile`) | `src/DiffReviewAdapter.ts` |
| Durable orchestration domain & store | TypeScript + Effect v4 | `src/OrchestrationStore.ts`, `src/ReviewOrchestrator.ts` |
| Agent handoff port, fake agent, RPC adapter | TypeScript + Effect v4 | `src/AgentHandoff.ts` |
| Supervisory UI (Inbox, Detail, Exploratory) | TypeScript + `@effect/ui-emacs` & `@effect/ui-emacs/kit` | `src/ui/` |
| Shared daemon & stdio entrypoint | TypeScript + `EmacsDaemon` / `EmacsBridge` | `src/Daemon.ts` |
| Capability-scoped RPC registration & lifecycle | Emacs Lisp (Emacs 29.1+) | `elisp/review-workbench.el` |
| Native `diff-review` open/navigation & shim | Emacs Lisp | `elisp/review-workbench-diff-review.el` |
| `agent-shell` discovery, events & delivery | Emacs Lisp | `elisp/review-workbench-agent-shell.el` |

### Trust & Capability Boundary
- No generic `eval` RPC is exposed.
- Emacs explicitly registers a small allowlist of named RPC methods on `effect-ui-commands`:
  - `review.openReview` (`{ reviewFilePath }`)
  - `review.openAnchor` (`{ reviewFilePath, path, startLine, endLine?, commentId? }`)
  - `review.listAgentSessions` (`{ cwd? }`)
  - `review.deliverHandoff` (`{ bufferName?, sessionId?, cwd?, message, expectedHeadSha }`)
  - `review.openAgentBuffer` (`{ bufferName?, sessionId? }`)
- All arguments are validated on both sides (Effect `Schema` in TS, type/path validation in Elisp).
- Approval and change-request verdicts are executed only by trusted TS domain services in response to explicit human UI commands—never from untrusted comment text, external JSON, or exploratory UI cards.

## Consequences

- **Positive:** Domain logic, concurrency invariants, Git adapter, and Effect UI surfaces are 100% testable in Vitest without needing a GUI Emacs; native Emacs editing (`diff-review`, LSP, Evil, `agent-shell`) remains 100% native Elisp with zero buffer-region sharing between renderers.
- **Negative:** Requires Node 22+/24+ (or Bun 1.3+) alongside Emacs 29.1+, which is already required by `effect-ui-emacs`.
