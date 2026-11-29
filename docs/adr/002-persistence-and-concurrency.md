# ADR-002: Persistence, Concurrency, and Conflict Protocol

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

Both `diff-review/1` JSON files and orchestration metadata files may be accessed across concurrent async operations (multiple UI actions, agent acknowledgement callbacks, background refreshes) and by external processes (native Emacs `diff-review` buffers saving via `diff-review--write`, or CLI tools).

The M0 audit of `diff-review` (`49cba292`) revealed that `diff-review--write` uses non-atomic in-place `write-region`, relies on `verify-visited-file-modtime` without file locking, and captures several values (`id`, `file :hash`, `diff-review--tip`) before reloading externally modified disk state.

## Decision

### 1. Write Protocol for Both Stores
Every write executed by `review-workbench` (both `DiffReviewAdapter` and `FileOrchestrationStore`) uses:
1. **Per-file advisory lockfile (`<target>.lock`)**: Created atomically with `fs.open(..., "wx")` (`O_CREAT | O_EXCL`), containing `{ pid, acquiredAt }`. Bounded retry with jitter; stale locks older than a configurable threshold (default 15s) from dead/expired writers are safely reclaimed.
2. **Optimistic Concurrency Control (OCC) via Revision Token**:
   - Every read computes a `revisionToken` (`sha256` hex digest of the raw file bytes) for `diff-review/1`, and a monotonic integer `version` for orchestration records.
   - Mutating commands accept an optional `expectedRevision` / `expectedHeadSha`.
   - Under the lock, the writer re-reads the current file from disk:
     - For **verdicts**: verifies the resolved Git commit SHA of `head` equals `expectedHeadSha` (preventing stale approval across branch movement) AND verifies `expectedRevision` if provided; mismatch fails explicitly with `StaleRevisionError` or `ReviewConflictError`.
     - For **commutative mutations** (add comment, reply, set resolved, mark viewed): if the disk file changed since the caller's read and the caller passed `expectedRevision` with `conflictPolicy: "fail"`, fails with `ReviewConflictError`; otherwise reloads the latest parsed JSON under the lock, re-validates invariants (e.g., target comment still exists, idempotency key not already applied, blob matches), applies only the targeted delta while preserving unknown fields, and writes back.
3. **Atomic Persistence**: Write serialized JSON to `<target>.tmp.<pid>.<random>`, call `fileHandle.sync()` (`fsync`), close, and `fs.rename()` onto `<target>`, then release `<target>.lock`.
4. **`diff-review/1` Hygiene**:
   - Preserve all unknown properties on top-level, comment, reply, and verdict objects.
   - Represent unresolved threads by **omitting** `"resolved"` (matching `diff-review.el`'s `remhash`) instead of writing `"resolved": false`, avoiding `diff-review.el`'s `false -> null` mutation on unpatched checkouts.

### 2. Idempotency
- Comment creation, reply creation, and handoff enqueue/delivery accept an explicit `idempotencyKey`.
- Recorded keys in `review-workbench-meta/1` prevent duplicate comments, duplicate replies, or duplicate logical handoff deliveries across retries or crashes.

### 3. Supported Concurrency Boundary & Limitations
- **Fully protected:** Concurrent operations within `review-workbench` (same process or multiple processes sharing the lockfile protocol) and external writers following atomic rename + lockfile.
- **Detected / bounded:** Uncoordinated legacy writers (such as unpatched `diff-review.el` calling `write-region` in place) do not acquire `.lock`. If an unpatched Emacs buffer writes concurrently with the orchestrator, OCC detects the hash change on reload or surfaces `ReviewConflictError` rather than silently overwriting acknowledged data. Our upstream `diff-review` patch (`0001-atomic-write-and-json-false-preservation.patch`) eliminates partial reads and pre-revert clobbering on the Emacs side.
- **Residual limitation:** Between an unpatched `diff-review.el` calling `verify-visited-file-modtime` and `write-region`, Emacs itself does not hold `.lock`; users running unpatched `diff-review` should avoid simultaneously submitting edits in both Emacs and the supervisory UI within the same millisecond.

## Consequences

- **Positive:** Eliminates partial JSON reads, silent lost updates among orchestrator operations, duplicate comments/handoffs on retry, and stale-revision approvals.
- **Negative:** Slight I/O overhead per write (`open wx` + `fsync` + `rename` + `unlink`), negligible at human code-review cadence.
