# ADR-006: AG-UI and A2UI Protocol Boundaries and Interoperability

- **Status:** Accepted
- **Date:** 2026-11-29

## Context

In addition to `diff-review` (canonical Git-aware review), `effect-ui-emacs` (Emacs rendering host), and `agent-shell` / `acp.el` (ACP coding-agent sessions), two external agent–UI interoperability protocols are candidates at the outer boundaries:

1. **AG-UI (Agent-User Interaction Protocol)** — [docs.ag-ui.com](https://docs.ag-ui.com/introduction) / `ag-ui-protocol/ag-ui`
   - **Pinned spec & SDK audit (2026-11-29):** Spec **v1.0** (frozen JSON Schema Draft 2020-12), **MIT** license. Official TypeScript SDKs: `@ag-ui/core` (`~1.0.5`, optional Zod peer dep) and `@ag-ui/client` (`HttpAgent`, SSE/HTTP event streaming). Eight event families: Lifecycle (`RUN_*`, `STEP_*`), Text Messages (`TEXT_MESSAGE_*`), Tool Calls (`TOOL_CALL_*`), Reasoning (`REASONING_*`), State (`STATE_SNAPSHOT`, `STATE_DELTA` via RFC 6902 JSON Patch, `MESSAGES_SNAPSHOT`), Activity (`ACTIVITY_*`), Subagents (`SUBAGENT_*`), and Special (`RAW`, `CUSTOM`).
   - **Effect-TS integration status:** No official Effect-TS / Effect v4 SDK or adapter exists on npm.
2. **A2UI (Agent-to-User Interface)** — [github.com/google/A2UI](https://github.com/google/A2UI) / `a2ui-project/a2ui`
   - **Pinned spec & SDK audit (2026-11-29):** Spec evolution **v0.8 -> v0.9 -> v1.0** (JSONL unidirectional component/data stream + async client `userAction` events), **Apache-2.0** license. Core JS/TS SDK: `@a2ui/web_core` (`~0.15.0`) and `@a2ui/react`. Uses a flat adjacency-list component graph (`createSurface` / `surfaceUpdate`), separate state model (`dataModelUpdate` / `updateDataModel`), catalog-based widget registries, `beginRendering`, `deleteSurface`, and client-to-server `userAction`.
   - **Effect-TS integration status:** No official Effect-TS or `@effect/ui-emacs` renderer exists; existing bindings target web/React/Angular/Flutter/native mobile.

---

## ACP vs. AG-UI Capability & Mapping Matrix

Comparing `agent-shell` (`6bb0e283`) / `acp.el` (`041470ec`) against AG-UI v1.0:

| Dimension | ACP / `agent-shell` | AG-UI v1.0 | Classification | Notes & Guardrails |
|---|---|---|---|---|
| **Session / Thread / Run identity** | Long-lived ACP `session/id` + per-prompt `session/prompt` turn | `threadId` + `runId` per HTTP/SSE run | **Lossy** | One ACP session spans many AG-UI runs; correlate via explicit `{ reviewId, repositoryId, headSha, sessionId, runId, handoffId }`. |
| **Lifecycle** | `init-*`, `input-submitted`, `turn-complete`, `idle`, `clean-up` | `RUN_STARTED`, `RUN_FINISHED`, `RUN_ERROR`, `STEP_STARTED`, `STEP_FINISHED` | **Lossy** | ACP `turn-complete` only fires on `:on-success`; errors emit `'error'`. Map `turn-complete` -> `RUN_FINISHED`, `'error'` -> `RUN_ERROR`. |
| **Message streaming** | `agent-message-chunk` (`:text-chunk`) | `TEXT_MESSAGE_START` / `CONTENT` / `END` | **Lossless (ephemeral)** | Transient stream only; never stored in durable review store. Disconnected frontends recover via `STATE_SNAPSHOT`. |
| **Tool calls** | `tool-call-update` (`tool_call`, `tool_call_update`, diffs, locations) | `TOOL_CALL_START` / `ARGS` / `END` / `RESULT` | **Lossy** | ACP carries editor locations and native diff hunks (`:diffs`, `:locations`); AG-UI tool payloads are generic JSON. Preserve original `toolCallId`. |
| **State synchronization** | None (review state lives in `diff-review/1` + orchestration store) | `STATE_SNAPSHOT`, `STATE_DELTA` (RFC 6902) | **Extension-required / Asymmetric** | Domain exports read-only `STATE_SNAPSHOT` projections. Incoming AG-UI `STATE_DELTA` patches are **untrusted** and NEVER mutate canonical verdicts/comments directly. |
| **Permissions & human intervention** | `session/request_permission` with agent-supplied `optionId`s; experimental `elicitation/create` | No native ACP permission option protocol; modeled via tool calls / `CUSTOM` | **Unsupported (lossy if flattened)** | Must preserve original ACP `requestId` and `optionId`s. Never conflate permission approval with code-review acceptance. |
| **Interruption / cancellation** | `shell-maker-interrupt` / ACP `session/cancel` | Client disconnects / cancels run | **Lossy** | Explicit cancellation state tracked in handoff/workflow state machines; stale post-cancel callbacks are rejected. |
| **Session branching / steering** | Unstable `session/fork` (capability-gated) and `_session/steering` (harness-specific) | Not standardized in AG-UI 1.0 | **Unsupported** | Do not synthesize unsupported steering or branching across harnesses. |
| **Errors** | `'error'` (`:code`, `:message`) + JSON-RPC error codes | `RUN_ERROR` (`code`, `message`) | **Lossless** | Map cleanly without dropping ACP error codes. |
| **Extensions** | ACP `_` prefixed methods, MCP servers (`agent-shell-mcp-servers`) | `CUSTOM` (`name`, `value`), `RAW` | **Extension-required** | Namespace review domain events under `review-workbench.v1.<event>`. |

---

## Decision

1. **Adopt as mandatory dependency? NO (Defer full SDK adoption).**
   - Neither AG-UI nor A2UI has an official Effect v4 / `@effect/ui-emacs` integration, and our Emacs supervisory UI already communicates directly with the Effect v4 runtime over `@effect/ui-emacs`'s typed NDJSON protocol.
   - Neither `diff-review` core nor `@effect/ui-emacs` core will depend on AG-UI, A2UI, or Zod.
   - A full generic ACP-to-AG-UI HTTP/SSE gateway and a full A2UI widget catalog are explicitly deferred out of scope for this release.
2. **Deliver isolated, optional, zero-dependency protocol boundaries in `review-workbench/protocols/`:**
   - **`AgUiAdapter.ts` (optional):**
     - Projects authoritative `SupervisedReview` read models and `ReviewDomainEvent`s into pinned AG-UI v1.0 `STATE_SNAPSHOT` and namespaced `CUSTOM` (`review-workbench.v1.*`) envelopes, with full correlation metadata (`reviewId`, `repositoryId`, `headSha`, `sessionId`, `handoffId`).
     - Validates incoming untrusted AG-UI v1.0 events (`STATE_DELTA`, `TOOL_CALL_RESULT`, `CUSTOM`, `RUN_*`) through pinned Effect Schemas, rejecting malformed events, deduplicating replayed event IDs, detecting out-of-order sequences and stale-revision intents, and **strictly blocking** any state patch or agent event from modifying canonical verdicts, approvals, or viewed marks.
     - Supports full reconnect/snapshot recovery from authoritative domain state without replaying ephemeral token streams.
   - **`A2UiInterpreter.ts` (optional, restricted to nonblocking exploratory explanations):**
     - Parses and validates A2UI v0.9/v1.0 adjacency-list messages (`createSurface`/`surfaceUpdate`, `updateDataModel`/`dataModelUpdate`, `beginRendering`, `deleteSurface`) against a pinned Effect Schema and a small allowlisted component catalog (`Column`, `Row`, `Text`, `Heading`, `CodeBlock`, `Checklist`, `Callout`, `Button`).
     - Enforces strict resource bounds (max 128 components, max nesting depth 8, max 16 KB text fields, max 64 data-model entries, explicit cycle detection).
     - Renders unsupported components as explicit, inert fallback notices (never silently drops or executes).
     - Maps `userAction` events strictly to an allowlist of nonblocking typed intents (`navigate_anchor`, `draft_feedback`, `toggle_item`, `dismiss_surface`) and explicitly rejects privileged actions (`approve`, `submit_verdict`, `merge`, `exec_elisp`, `grant_permission`).
     - Keeps generated exploratory surfaces visually and structurally separated from trusted developer-authored review controls (`ReviewInbox`, `ReviewDetail`).
3. **Complete Independence:**
   - The native review workflow (`DiffReviewAdapter` + `ReviewOrchestrator` + `ReviewApp` + `review-workbench*.el`) operates with zero reliance on `AgUiAdapter` or `A2UiInterpreter`.

## Consequences

- **Positive:** Zero supply-chain bloat or Zod/Effect schema mismatch; strict defense-in-depth against untrusted agent UI or state-patch privilege escalation; clean, schema-pinned, tested seams ready if external AG-UI frontends or A2UI-emitting agents are later connected.
- **Negative:** Connecting a live HTTP/SSE AG-UI transport or expanding the A2UI catalog beyond exploratory explanation widgets will require an optional companion package (e.g., `@effect/review-ag-ui`) in a future milestone.
