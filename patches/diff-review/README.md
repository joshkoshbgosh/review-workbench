# Upstream-Ready Patches for `diff-review`

Base commit: `49cba292bb933e2a1a90f61145e29311636544ae` (`main` of `xiaoxinghu/diff-review`).
Both patches follow `diff-review/AGENTS.md`: small single core file, zero external or agent/Effect dependencies, useful to ordinary `diff-review` users and Emacs integrations (including `diff-review-magit.el`).

## Patch Series

### 1. `0001-Write-review-JSON-atomically-preserve-false-and-relo.patch`
- **Problem:**
  1. `diff-review--write` writes directly to `buffer-file-name` via `write-region`, exposing concurrent external readers to partial/truncated JSON.
  2. `diff-review--read` parses JSON with `:false-object nil` and `diff-review--write` serializes with `:null-object nil` (default `:false-object :false`), silently converting any external JSON `false` value into `null` on write.
  3. `diff-review--set-viewed`, `diff-review--add-comment`, and `diff-review--set-verdict` capture `file` hash, new comment `id`, or `diff-review--tip` *before* reloading externally modified files via `diff-review--revert`.
- **Change:**
  - Write to a sibling temp file and atomically `rename-file` over the target in `diff-review--write`.
  - Parse/serialize JSON `false` as `:false` and check resolved status via `diff-review--resolved-p`.
  - Reload via `diff-review--revert` before generating comment IDs, looking up fresh file hashes, or validating `diff-review--tip`.
  - Updates `diff-review-test-agent-comment-as-written` to assert `"resolved": false` is preserved intact.

### 2. `0002-Add-minimal-public-programmatic-API-and-change-hooks.patch`
- **Problem:**
  External Emacs integrations (including `diff-review-magit.el`) must currently call 13+ private `diff-review--*` symbols and cannot observe persisted changes without advising private functions.
- **Change:**
  - Adds a minimal documented public Lisp API: `diff-review-branch-file`, `diff-review-range-file`, `diff-review-snapshot`, `diff-review-set-viewed`, `diff-review-add-comment`, `diff-review-reply-comment`, `diff-review-set-resolved`, `diff-review-set-verdict` (with optional `expected-head` guard), `diff-review-goto-file`, and `diff-review-goto-comment`.
  - Adds three lightweight hooks: `diff-review-after-change-hook`, `diff-review-after-refresh-hook`, and `diff-review-verdict-hook`.
  - Adds `diff-review-test-programmatic-api-and-hooks` ERT test.

## Applying & Testing Locally

```sh
git clone https://github.com/xiaoxinghu/diff-review /tmp/diff-review-check
cd /tmp/diff-review-check
git checkout 49cba292bb933e2a1a90f61145e29311636544ae
git am /path/to/packages/review-emacs/patches/diff-review/*.patch
EMACS=/path/to/emacs make check
```

> Do not open upstream PRs or push remote branches without explicit authorization.
