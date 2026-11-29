# ADR-004: Upstream Integration Strategy (`diff-review` and `effect-ui-emacs`)

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

Both `diff-review` (`49cba292`) and `effect-ui-emacs` (`b78b3625`) have small, concrete API gaps identified in the M0 audit. We must not fork `diff-review`, must not leak agent/Effect concepts into `diff-review`, and must not block downstream work on upstream PR acceptance.

## Decision

### 1. Focused Upstream Patches for `diff-review`
Prepare two small, independently useful patches under `patches/diff-review/` following `diff-review/AGENTS.md`:
- **`0001-atomic-write-and-json-false-preservation.patch`**:
  - Write JSON via sibling temp file + atomic `rename-file` in `diff-review--write`.
  - Parse/serialize JSON booleans losslessly (`:false-object :false`) so external JSON `false` values are not corrupted into `null`, while keeping `resolved` omitted when false.
  - Fix pre-revert captures in `diff-review--add-comment`, `diff-review--set-viewed`, and `diff-review--set-verdict` so mutations re-read fresh state after an external-modtime reload.
- **`0002-public-programmatic-api-and-hooks.patch`**:
  - Small documented public API useful to any Emacs package (including `diff-review-magit.el`):
    - `diff-review-branch-file`, `diff-review-range-file`
    - `diff-review-snapshot` (headless or buffer-backed plist)
    - `diff-review-add-comment`, `diff-review-reply-comment`, `diff-review-set-resolved`, `diff-review-set-viewed`, `diff-review-set-verdict`
    - `diff-review-goto-file`, `diff-review-goto-comment`
  - Three lightweight hooks:
    - `diff-review-after-change-hook` (runs after persisted mutations with `(file kind details)`)
    - `diff-review-after-refresh-hook` (runs after load/revert/scan)
    - `diff-review-verdict-hook` (runs on verdict transitions)
  - Zero agent-shell or Effect UI references; full ERT compatibility tests included.

### 2. Isolated Downstream Compatibility Shim
In `elisp/review-workbench-diff-review.el`:
- Prefer the upstream public API whenever `(fboundp 'diff-review-goto-comment)` / `(fboundp 'diff-review-goto-file)` / `(fboundp 'diff-review-branch-file)` is available.
- Otherwise isolate the exact private symbol fallbacks (`diff-review--branch-file`, `diff-review--open`, `diff-review--goto-comment`, `diff-review--goto-line`, `diff-review--file-index`) inside one clearly documented compatibility section with removal criteria tied to upstream release.
- Never advise private buffer-rendering or overlay mutation functions.

### 3. Minimal Core Seam in `effect-ui-emacs`
Add a capability-scoped custom RPC handler registry (`effect-ui-commands-register`, `effect-ui-commands-unregister`) to `elisp/effect-ui-commands.el` (plus ERT tests in `elisp/test/effect-ui-commands-test.el`). Unknown methods continue to return `UNKNOWN_METHOD`; arbitrary evaluation remains impossible.

## Consequences

- **Positive:** Works immediately against unmodified `diff-review` `49cba292`, automatically upgrades to public APIs once upstream patches are merged, and gives `effect-ui-emacs` a clean host-extension seam for all future Emacs apps.
- **Negative:** Temporary private fallback shim must be maintained until upstream `diff-review` accepts Patch 2 (mitigated by keeping the shim tiny and covered by compatibility tests).
