# Progress Report & Invariant Verification Matrix

Date: 2026-11-29

## 1. Audited Baseline Revisions

| Dependency | Commit SHA | Status |
|---|---|---|
| `diff-review` | `49cba292bb933e2a1a90f61145e29311636544ae` | Clean; 2 upstream-ready patches exported under `patches/diff-review/` |
| `effect-ui-emacs` | `b78b362537c792f19903b429d94c1d32ab2d9b2f` | Added capability-scoped custom RPC registry in `elisp/effect-ui-commands.el` |
| `agent-shell` | `6bb0e283d5a80688b451ce72ad1ff4034be3f3a3` | Clean; integrated via audited public APIs in `elisp/review-workbench-agent-shell.el` |
| `acp.el` | `041470ecff003630e03f061584d41071c36f0124` | Clean; audited for ACP capabilities and AG-UI mapping matrix |
| `dotfiles` | `cf82f2c59af85d39c484c13b48e2568df6e0290a` | Untouched (existing uncommitted changes preserved) |

---

## 2. Milestone Delivery Status (M0–M6)

| Milestone | Status | Key Deliverables |
|---|---|---|
| **M0 — Audit & design** | Complete | `docs/00-repository-audit.md`, `docs/adr/001..006-*.md` (including evidence-based AG-UI v1.0 & A2UI v0.9/v1.0 audit, ACP↔AG-UI mapping matrix, and pinned versions) |
| **M1 — Review engine boundary** | Complete | `src/Contracts.ts`, `src/Ports.ts`, `src/FileLock.ts`, `src/DiffReviewAdapter.ts`, `test/DiffReviewAdapter.test.ts` (real temp Git repo tests + pure line-mapping + path validation) |
| **M2 — Durable orchestration** | Complete | `src/OrchestrationStore.ts`, `src/ReviewOrchestrator.ts`, `src/AgentHandoff.ts`, `test/ReviewOrchestrator.test.ts` (full human–agent acceptance scenario, restart durability, deferral/resumption, fake agent failure modes) |
| **M3 — Effect UI supervision** | Complete | `src/ui/ReviewApp.ts`, `src/Daemon.ts`, `test/ReviewApp.test.ts` (Inbox, Detail, Exploratory tabs, keyboard navigation, native `diff-review` launch, unmount cleanup) |
| **M4 — Agent-shell integration** | Complete | `elisp/review-workbench-agent-shell.el`, `elisp/review-workbench-diff-review.el`, `elisp/review-workbench.el`, `elisp/test/review-workbench-test.el`, plus `effect-ui-commands-register` in `elisp/effect-ui-commands.el` |
| **M5 — Exploratory & extensibility** | Complete | Nonblocking `ExploratoryContext` + `DeclarativeCard` domain & UI promotion flow + optional `src/protocols/AgUiAdapter.ts`, `src/protocols/A2UiInterpreter.ts`, and `test/ProtocolAdapters.test.ts` |
| **M6 — Hardening & upstream delivery** | Complete | `patches/diff-review/0001-*.patch` & `0002-*.patch` (verified via sequential `git am`), `README.md` with installation & rollback strategy, full build/typecheck/test verification |

---

## 3. Invariant Verification Matrix

| # | Required Invariant | Implementation Enforcement | Test Evidence |
|---|---|---|---|
| **1** | Approval refers to exact reviewed revision; branch movement cannot transfer approval | `DiffReviewAdapter.submitVerdict` verifies resolved Git HEAD === `expectedHeadSha` under `.lock` (fails with `StaleRevisionError`); `readSnapshot` sets `verdict.isCurrent = (verdict.headSha === headSha)` | `test/DiffReviewAdapter.test.ts` ("enforces commit-bound verdicts"), `test/ReviewOrchestrator.test.ts` ("branch movement during review") |
| **2** | Viewed mark applies only to matching blob | `DiffReviewAdapter.readSnapshot` computes `viewed = (recorded === blobSha)` and `viewedStale = (recorded !== blobSha)` | `test/DiffReviewAdapter.test.ts`, `test/ReviewOrchestrator.test.ts` (`calc.ts` invalidated while untouched `notes.md` stays viewed) |
| **3** | Stale anchors & missing Git objects surfaced, never silently relocated | `mapLinesThroughHunks` returns `outdated` (`null` lines) on overlap/inner insert; `resolveAnchor` checks `git cat-file -e` and returns `missing_blob` / `missing_file` | `test/DiffReviewAdapter.test.ts` (outdated, shifted, and `missing_blob` tests) |
| **4** | Retried events cannot duplicate comments or handoffs | `ReviewOrchestrator.addThread` / `replyToThread` check `idempotencyMap`; `createAndDeliverHandoff` deduplicates by `idempotencyKey` | `test/ReviewOrchestrator.test.ts` (`blockingRetry.deduplicated === true`, `dupHandoff.deduplicated === true`, `fakeAgent.deliveries.length === 1`) |
| **5** | Concurrent updates cannot silently erase acknowledged review changes | `FileLock.withFileLock` + `atomicWriteText` (`fsync` + `rename`) + OCC `revisionToken` / `conflictPolicy: "fail"` | `test/DiffReviewAdapter.test.ts` (8 concurrent `addComment` fibers persist all 9 comments; stale `expectedRevision` returns `ReviewConflictError`) |
| **6** | Agent-authored feedback cannot impersonate human approval or grant permissions | `ReviewOrchestrator.submitVerdict` rejects `actor.kind !== "human"` with `UnauthorizedReviewActionError`; `AgUiAdapter` blocks `STATE_DELTA` and `approve`/`merge`/`grant_permission`; `agent-shell-permission-responder-function` untouched | `test/ReviewOrchestrator.test.ts` (`UnauthorizedReviewActionError`), `test/ProtocolAdapters.test.ts` (`AgUiForbiddenMutationError`) |
| **7** | Review state survives UI closure, process restart, and agent-session loss | `OrchestrationStore` persists `index.json` + `reviews/<id>.json` atomically; `ReviewOrchestrator` reloads on startup; manual/sessionless reviews remain usable | `test/ReviewOrchestrator.test.ts` (fresh `layer2` constructed after simulated restart retains review & acknowledged handoff) |
| **8** | Untrusted agent-generated UI cannot execute arbitrary Elisp, access credentials, or issue privileged decisions | `effect-ui-commands.el` has no `eval`, only explicit `effect-ui-commands-register`; `A2UiInterpreter` enforces allowlisted components/actions + resource/depth/cycle limits | `test/ProtocolAdapters.test.ts` (`A2UiForbiddenActionError`, cycle/limit tests), `elisp/test/review-workbench-test.el` & `elisp/test/effect-ui-commands-test.el` |

---

## 4. Executed Verification Results

- **TypeScript build & typecheck (`pnpm build && pnpm check`):** Passed with 0 errors (`tsc -b tsconfig.json`, TypeScript 7.0.2, Effect 4.1.7).
- **Vitest suites (11 test files, 26 tests):** 26/26 passed (`DiffReviewAdapter.test.ts` 4/4, `ReviewOrchestrator.test.ts` 3/3, `ProtocolAdapters.test.ts` 2/2, `ReviewApp.test.ts` 1/1, plus all 7 `@effect/ui-emacs` unit suites 16/16).
- **Real Emacs ERT suites (`effect-ui` + `review-workbench`):** 18/18 passed in batch Emacs (`review-workbench-test.el` 3/3 + all 5 `effect-ui-*-test.el` suites 15/15, including `effect-ui-commands-custom-registry-and-unknown-rejection`).
- **Patched `diff-review` ERT suite (applied via sequential `git am` onto `49cba292`):** 75 passed, 0 unexpected, 2 skipped (`evil` not loaded in `-Q` batch mode), including updated `diff-review-test-agent-comment-as-written` and new `diff-review-test-programmatic-api-and-hooks`.

## 5. Known Limitations, Blockers & Unverified Behavior

1. **Live ACP agent harness (Claude Code / OpenCode / Antigravity) end-to-end execution:** Tested with deterministic fakes in Vitest and mocked `agent-shell` public functions in ERT (`elisp/test/review-workbench-test.el`). Live interactive `agent-shell` + real LLM execution requires live credentials/network and was not executed automatically; it is tracked separately from the deterministic suites.
2. **Uncoordinated legacy external writers (unpatched `diff-review.el`):** Unpatched `diff-review` (`49cba292`) does not acquire `.lock` and writes via in-place `write-region`. Applying `patches/diff-review/0001-*.patch` upgrades Emacs writes to atomic temp-file + rename and fixes pre-revert stale captures.
3. **Evil modal keymap interaction:** `effect-ui-mode` uses `use-local-map` (`effect-ui-active-keymap`), which sits below Evil normal-state maps unless `effect-ui-mode` is configured in `evil-emacs-state` (documented in `README.md`).
4. **Upstream PR publication:** Per `handoff (1).md` §2, no PRs have been opened and no remotes have been pushed. Standalone `review-workbench` lives in `~/Work/review-workbench` (ADR-005), and ready-to-push local `diff-review` PR branches live in `~/Work/diff-review`.
