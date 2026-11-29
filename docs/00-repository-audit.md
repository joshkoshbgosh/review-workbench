# Repository Audit & API/Ownership Matrix (M0)

Audited on 2026-11-29 directly against local checkouts before any implementation edits.

## 1. Audited Revisions

| Repository | Local Path | Branch | Exact Commit SHA | Version | License | Tests |
|---|---|---|---|---|---|---|
| `diff-review` | `dotfiles/.../straight/repos/diff-review` | `main` | `49cba292bb933e2a1a90f61145e29311636544ae` | `0.1.0` | GPL-3.0 | 81 ERT (`make check`: 76 core + 5 magit) |
| `effect-ui-emacs` | `~/Work/effect-ui-emacs` | `master` | `b78b362537c792f19903b429d94c1d32ab2d9b2f` | `0.0.0` (`@effect/ui-emacs`, Effect `4.1.7`, TS `7.0.2`) | MIT (`packages/ui-emacs/package.json`) | 15 Vitest files + 5 ERT suites |
| `agent-shell` | `dotfiles/.../straight/repos/agent-shell` | `main` | `6bb0e283d5a80688b451ce72ad1ff4034be3f3a3` | `0.99.5` | GPL-3.0-or-later | 1,066 ERT (`make test`, 22 files) |
| `acp.el` | `dotfiles/.../straight/repos/acp.el` | `main` | `041470ecff003630e03f061584d41071c36f0124` | `0.20.3` | GPL-3.0-or-later | 30 ERT (`tests/acp-test.el`) |
| `dotfiles` | `~/Work/dotfiles` | `master` | `cf82f2c59af85d39c484c13b48e2568df6e0290a` | — | — | Dirty working tree (`init.el`, `ui/effect-ui.el`, `handoff.md` preserved) |

### Local Prior Art & Naming Collision Discovery

- `dotfiles/config/emacs/.config/emacs/agents/agent-review.el` already loads `nineluj/agent-review` (`agent-review-*`). Therefore our system uses `review-workbench` (TypeScript) and `review-workbench-*` (Elisp) to avoid any symbol or package collision.
- `dotfiles/config/emacs/.config/emacs/org/lifeos-delegate.el` previously wrote `diff-review/1` files to `<git-common-dir>/diff-review/<slug>.json`. Upstream `diff-review` actually stores branch reviews at `<git-common-dir>/review/<branch>.json` and commit-range reviews at `<git-common-dir>/review/<short-old>..<short-new>.json` (`diff-review--branch-file:2404`, `diff-review--range-file:2409`). Our adapter supports both canonical `<git-common-dir>/review/` paths and arbitrary explicit `diff-review/1` file paths without migration.
- Local Emacs is installed via Nix at `~/Work/emacs-nix/result/bin/emacs` (see `dotfiles/config/bin/.local/bin/emacs-daemon`).

---

## 2. Dependency & Contract Gap Matrix

### A. `diff-review` (`49cba292`)

Contributor philosophy (`AGENTS.md`): small single core file (`diff-review.el`) + optional integrations (`diff-review-magit.el`); Git is source of truth; ordinary buffer contract; no speculative options or external framework dependencies.

| Needed Port Operation | Existing Public API | Existing Private Seam | Audited Gap & Critical Findings |
|---|---|---|---|
| Locate / open review | `diff-review-find-file`, `diff-review-branch` (always display buffer) | `diff-review--branch-file`, `diff-review--range-file`, `diff-review--review-buffer` | No public path resolver or headless buffer lookup. |
| Read snapshot (files, viewed, comments, anchors, verdict, moved tip) | **None** | `diff-review--read`, `diff-review--scan`, `diff-review--viewed-p`, `diff-review--turn`, `diff-review--hunks-between`, `diff-review--map-lines`, `diff-review--thread-lines` | Zero public read API. Even `diff-review-magit.el` calls 13+ private symbols. `diff-review--thread-lines` requires a live buffer (`diff-review--last-line`). |
| Add / reply / resolve / delete thread | Interactive-only (`diff-review-comment`, `diff-review-reply`, `diff-review-toggle-resolved`, `diff-review-delete-comment`) | `diff-review--add-comment`, `diff-review--modify-comments`, `diff-review--change-comment` | No programmatic CRUD functions; reply/resolve/delete logic lives inline in interactive commands; no idempotent `set-resolved`. |
| Mark viewed | Interactive toggle (`diff-review-toggle-viewed`, `diff-review-viewed-and-next`) | `diff-review--set-viewed` | No idempotent `(diff-review-set-viewed review path flag)`. |
| Submit verdict | Interactive (`diff-review-approve`, `diff-review-request-changes`) | `diff-review--set-verdict`, `diff-review--turn` | Commit-bound only (worktree reviews error at `:628-629`). No programmatic `set-verdict` with explicit expected head SHA. |
| Navigate to file / anchor / comment | Relative only (`diff-review-next-file`, `diff-review-next-comment`, `diff-review-next-hunk`) | `diff-review--open` (by index), `diff-review--goto-comment` (by id), `diff-review--goto-line` | No public `goto-file(path, line)` or `goto-comment(id)` or `goto-anchor(path, lines, blob)`. |
| Observe changes | **None** | `auto-revert-mode` → `diff-review--revert`; window hook → `diff-review--check-tip` | Zero hooks/notifications for writes, refreshes, verdict transitions, or branch movement. |
| Concurrent / safe persistence | `diff-review--write` (`write-region` in-place) | `verify-visited-file-modtime` check before mutate | **4 critical persistence issues:** (1) non-atomic in-place `write-region`; (2) no lockfile/CAS; (3) `json-parse-string :false-object nil` + `json-serialize :null-object nil` turns every JSON `false` into `null` on write; (4) `add-comment` (`:587`), `set-viewed` (`:508`), and `set-verdict` (`:628`) capture values *before* reload-on-mismatch revert. |

### B. `effect-ui-emacs` (`b78b3625`)

| Needed Capability | Audited Status | Gap / Action |
|---|---|---|
| TypeScript host & TEA components | `Emacs.component`, `EmacsHost.mountEffect`, `EmacsDaemon.listen`, `EmacsBridge.stdioLayer` | Ready. Supports multi-buffer shared state via `SubscriptionRef` + `Command.Service`. |
| UI kit primitives | 52 kit modules (`Accordion`, `Tabs`, `ListNavigation`, `VirtualList`, `Select`, `Combobox`, `Dialog`, `ConfirmDialog`, `Toaster`, `Button`, `Checkbox`, etc.) | Ready. |
| Invoking Emacs host actions (open `diff-review`, navigate anchor, query `agent-shell`) | TS `Emacs.Host.call(method, args)` already sends `{ op: "cmd", reqId, mountId, method, args }` | `elisp/effect-ui-commands.el:197-268` has a closed `pcase`. Add capability-scoped `effect-ui-commands-register` / `effect-ui-commands-unregister` registry (no `eval`). |
| Push notifications from Emacs | Wire `GlobalEventMessage` + `EmacsBridge.onMessage` / `onMountEvent` exist | Sufficient for custom Emacs-to-TS notifications via `EmacsBridge.onMessage` or domain service RPC/polling. |
| GUI/TTY & Evil seams | Pure text properties, `childFrame` degrades to side-window on TTY, `effect-ui-active-keymap` + `effect-ui-editable-at-point-p` | Ready; document `evil-emacs-state` recommendation for supervisory buffers. |
| Testing | `MemoryBridge.make()`, `TestEmacsEvents.make()`, Vitest + ERT | Ready. |

### C. `agent-shell` (`6bb0e283`) & `acp.el` (`041470ec`)

| Needed Capability | Audited Public API | Caveats / Constraints |
|---|---|---|
| Discover active sessions | `agent-shell-buffers`, `agent-shell-project-buffers`, `agent-shell-session-id`, `agent-shell-initialized-p`, `agent-shell-status` (`'ready` / `'busy` / `'blocked`), `agent-shell-cwd`, `agent-shell-get-config` | `agent-shell-cwd` takes no `:shell-buffer` arg — must be called inside `with-current-buffer`. |
| Subscribe to session lifecycle | `agent-shell-subscribe-to` (`'turn-complete`, `'input-submitted`, `'tool-call-update`, `'file-write`, `'permission-request`, `'permission-response`, `'error`, `'idle`, `'clean-up`, `'init-finished`, `'session-title-changed`), `agent-shell-unsubscribe` | `agent-shell-unsubscribe` must be called inside `with-current-buffer`. `'turn-complete` fires only on success (`'error` fires on failure). |
| Deliver review feedback | `agent-shell-prompt-queue` (queues if busy, submits if idle) and `agent-shell-insert` | **Critical viewport gotcha**: calling `agent-shell-insert` outside `agent-shell-mode` when `agent-shell-prefer-viewport-interaction` is non-nil throws `"Not yet supported"` on `:submit t` / `:no-focus t`. Always wrap in `(with-current-buffer shell-buffer ...)`. `agent-shell-insert :submit t` errors when busy; prefer `agent-shell-prompt-queue` or explicit status check. |
| Permission responder | `agent-shell-permission-responder-function` | Permission-only (agent-initiated mid-turn `session/request_permission` picking an agent-supplied `option-id`). **Must remain strictly separate from post-edit code review and verdicts.** |
| Session forking & MCP | `acp-make-session-fork-request` (unstable RFD, capability-gated), `agent-shell-mcp-servers` | Do not assume all harnesses support `session/fork` or structured review callbacks. Use structured text handoff messages over supported prompt delivery, with optional MCP/tool-interface seam documented for future harnesses. |
| Crashed/closed session handling | Killed buffer emits `'clean-up`; crashed subprocess leaves stale `(:session :id)` | Adapter must verify `(buffer-live-p buf)` AND live client process before delivery, surfacing explicit unavailable/session-lost errors instead of silently re-spawning with a stale session ID. |

---

## 3. Ownership Matrix

| Layer | Owns | Must Not Own |
|---|---|---|
| **Git** | Commits, branches, blobs, diffs, worktrees | Review workflow state or agent sessions |
| **`diff-review` (`diff-review/1`)** | Canonical review artifact (`root`, `base`, `head`, `viewed`, `comments`, `verdict`), line-anchor mapping semantics, native Emacs source-buffer overlays | Agent orchestration, workflow states, handoffs, Effect dependencies |
| **Review Engine Port & Adapter (`review-workbench`)** | Typed `ReviewEngine` port, Git + `diff-review/1` reader/writer with lockfile + OCC + atomic rename, blob-to-blob line mapping matching `diff-review--map-lines`, anchor staleness & missing-blob surfacing | UI rendering, agent session management |
| **Orchestration Domain (`review-workbench`)** | Review identity, workflow state machine, handoff state machine + idempotency, thread classification (`change_request`/`question`/`suggestion`/`exploratory`), participant/attribution model (`human`/`agent`), exploratory context links, durable orchestration store | Duplicate authoritative verdicts/comments/viewed maps, Git diff algorithms, Elisp buffer mutations |
| **Effect UI Surfaces (`review-workbench`)** | Supervisory buffers (`*Review Inbox*`, `*Review Detail*`, `*Review Exploratory*`), local view/filter state, structured user actions | Authoritative persistence, silent approval/merge, arbitrary Elisp execution |
| **Elisp Host & `agent-shell` Adapter (`review-workbench*.el`)** | Capability-scoped RPC handlers, native `diff-review` opening/navigation shim, `agent-shell` buffer discovery, event subscription, prompt delivery | Review persistence, workflow policy, permission-responder hijacking |
