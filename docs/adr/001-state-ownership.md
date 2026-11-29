# ADR-001: State Ownership and Single Source of Truth

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

The review system spans two distinct classes of state:
1. **Canonical code review facts:** repository root, base/head refs, blob-bound viewed marks, code-anchored comment threads + replies + resolution, and commit-bound verdicts (`approved` | `changes`).
2. **Orchestration & supervision metadata:** stable cross-session `ReviewId`, worktree/agent-session association (`SessionRef`), review workflow state (`awaiting_review`, `feedback_ready`, `handoff_pending`, `agent_working`, `awaiting_re_review`, `deferred`, `complete`, `cancelled`), handoff records with idempotency keys and delivery/acknowledgement status, thread classification (`change_request` | `question` | `suggestion` | `exploratory`), explicit participant/author role (`human` | `agent`), and nonblocking exploratory context attachments.

During the M0 audit of `diff-review` (`49cba292`), we discovered two concrete constraints:
- `diff-review--read` parses JSON with `:false-object nil` and `diff-review--write` serializes with `:null-object nil` (default `:false-object :false`), which silently converts **any JSON `false`** anywhere in the `diff-review/1` file into `null` on the next native Emacs write.
- `diff-review/AGENTS.md` explicitly mandates a small core where the JSON file holds only what Git cannot derive, with no agent or framework metadata.

## Decision

1. **`diff-review/1` JSON is the single authoritative store for canonical review facts.**
   - Viewed marks, comment bodies, replies, resolved flags, anchors (`path`, `lines`, `blob`), and revision-bound verdicts are read from and written to the `diff-review/1` file exclusively.
   - We never mirror or cache a second authoritative verdict, viewed map, or comment body collection in the orchestration store.
2. **Orchestration metadata lives in a separate durable JSON store.**
   - Default location: `$XDG_STATE_HOME/review-workbench` (falling back to `~/.local/state/review-workbench`), overridable via `REVIEW_WORKBENCH_STATE_DIR` or service configuration.
   - Structure:
     - `index.json`: versioned (`review-workbench-index/1`) cross-repository/cross-session index mapping `reviewId -> { reviewFilePath, repoRoot, branch, updatedAt }`.
     - `reviews/<reviewId>.json`: versioned (`review-workbench-meta/1`) per-review orchestration record containing `sessionRef`, `workflowState`, `threadMeta` (keyed by `diff-review` comment `id`), `handoffs`, `exploratoryContexts`, `idempotencyKeys`, and a monotonic `version` counter.
3. **Attribution vs Authorization:**
   - Self-reported `author` strings in `diff-review/1` are treated as attribution only.
   - The orchestration domain records explicit `Participant { id, displayName, kind: "human" | "agent" }` and enforces that only `kind: "human"` actions initiated through trusted host commands may submit or clear verdicts.

## Consequences

- **Positive:** 100% backward compatible with existing `diff-review/1` files; immune to `diff-review.el`'s `false -> null` quirk; cross-session inbox survives worktree deletion, branch rename, Emacs restart, and agent-session loss; clean upstream alignment with `diff-review`.
- **Negative:** Reading a full supervised review requires joining the canonical `diff-review/1` snapshot (plus Git resolution) with its orchestration metadata record by `reviewId` / `commentId`. Orphaned `threadMeta` entries (if a comment is deleted externally in Emacs) are tolerated and surfaced or pruned cleanly on reconciliation.
