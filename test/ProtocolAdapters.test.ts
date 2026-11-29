import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { describe, expect, it } from "vitest"
import * as A2UiInterpreter from "review-workbench/protocols/A2UiInterpreter"
import * as AgUiAdapter from "review-workbench/protocols/AgUiAdapter"

describe("AgUiAdapter optional boundary conformance & negative tests", () => {
  it("projects snapshots/events, deduplicates duplicates, handles reconnect, and blocks unauthorized mutations", async () => {
    const processor = AgUiAdapter.makeAgUiInboundProcessor()
    const ctx = {
      currentReviewId: "rev-1",
      currentHeadSha: "abc1234",
      cancelled: false
    }

    // Valid acknowledge_handoff
    const ack = await Effect.runPromise(
      processor.processRaw(
        {
          type: "CUSTOM",
          eventId: "ev-1",
          sequence: 1,
          name: "review-workbench.v1.acknowledge_handoff",
          value: { handoffId: "ho-1", headSha: "abc1234" }
        },
        ctx
      )
    )
    expect(ack).toEqual({
      kind: "acknowledge_handoff",
      reviewId: "rev-1",
      handoffId: "ho-1",
      headSha: "abc1234"
    })

    // Duplicate eventId is safely ignored
    const dup = await Effect.runPromise(
      processor.processRaw(
        {
          type: "CUSTOM",
          eventId: "ev-1",
          sequence: 1,
          name: "review-workbench.v1.acknowledge_handoff",
          value: { handoffId: "ho-1", headSha: "abc1234" }
        },
        ctx
      )
    )
    expect(dup).toEqual({ kind: "duplicate_ignored", eventId: "ev-1" })

    // Ephemeral text stream is ignored (never durably persisted)
    const streamEv = await Effect.runPromise(
      processor.processRaw(
        {
          type: "TEXT_MESSAGE_CONTENT",
          eventId: "ev-2",
          sequence: 2,
          messageId: "m-1",
          delta: "thinking..."
        },
        ctx
      )
    )
    expect(streamEv).toEqual({ kind: "ephemeral_stream_ignored", eventId: "ev-2" })

    // Out-of-order sequence is rejected
    const outOfOrder = await Effect.runPromiseExit(
      processor.processRaw(
        {
          type: "RUN_FINISHED",
          eventId: "ev-old",
          sequence: 1,
          threadId: "t1",
          runId: "r1"
        },
        ctx
      )
    )
    expect(Exit.isFailure(outOfOrder)).toBe(true)
    if (Exit.isFailure(outOfOrder)) {
      expect(String(outOfOrder.cause)).toContain("AgUiStaleOrOutOfOrderError")
    }

    // Reconnect resets sequence floor while retaining eventId dedupe
    processor.resetForReconnect()
    const afterReconnect = await Effect.runPromise(
      processor.processRaw(
        {
          type: "RUN_STARTED",
          eventId: "ev-reconnect-1",
          sequence: 0,
          threadId: "t1",
          runId: "r2"
        },
        ctx
      )
    )
    expect(afterReconnect).toEqual({ kind: "run_lifecycle", status: "started", runId: "r2" })

    // Malformed & unsupported events are rejected cleanly
    const malformed = await Effect.runPromiseExit(processor.processRaw("not-an-object", ctx))
    expect(Exit.isFailure(malformed)).toBe(true)

    const unsupported = await Effect.runPromiseExit(
      processor.processRaw({ type: "UNKNOWN_EVENT", eventId: "ev-3", sequence: 3 }, ctx)
    )
    expect(Exit.isFailure(unsupported)).toBe(true)
    if (Exit.isFailure(unsupported)) {
      expect(String(unsupported.cause)).toContain("AgUiUnsupportedEventError")
    }

    // Attempted verdict mutation via STATE_DELTA MUST BE BLOCKED (Invariant 6 & 8)
    const patchApproval = await Effect.runPromiseExit(
      processor.processRaw(
        {
          type: "STATE_DELTA",
          eventId: "ev-evil-1",
          sequence: 4,
          delta: [{ op: "replace", path: "/verdict/state", value: "approved" }]
        },
        ctx
      )
    )
    expect(Exit.isFailure(patchApproval)).toBe(true)
    if (Exit.isFailure(patchApproval)) {
      expect(String(patchApproval.cause)).toContain("AgUiForbiddenMutationError")
    }

    // Attempted agent-originated approval via CUSTOM MUST BE BLOCKED
    const customApproval = await Effect.runPromiseExit(
      processor.processRaw(
        {
          type: "CUSTOM",
          eventId: "ev-evil-2",
          sequence: 5,
          name: "review-workbench.v1.approve",
          value: { headSha: "abc1234" }
        },
        ctx
      )
    )
    expect(Exit.isFailure(customApproval)).toBe(true)
    if (Exit.isFailure(customApproval)) {
      expect(String(customApproval.cause)).toContain("AgUiForbiddenMutationError")
    }

    // Stale revision intent is rejected
    const staleRev = await Effect.runPromiseExit(
      processor.processRaw(
        {
          type: "CUSTOM",
          eventId: "ev-stale",
          sequence: 6,
          name: "review-workbench.v1.propose_agent_reply",
          value: { commentId: "c1", headSha: "old9999", body: "Fixed" }
        },
        ctx
      )
    )
    expect(Exit.isFailure(staleRev)).toBe(true)
    if (Exit.isFailure(staleRev)) {
      expect(String(staleRev.cause)).toContain("AgUiStaleOrOutOfOrderError")
    }

    // Cancelled run rejects subsequent non-error events
    const cancelledEv = await Effect.runPromiseExit(
      processor.processRaw(
        {
          type: "RUN_FINISHED",
          eventId: "ev-cancel",
          sequence: 7,
          threadId: "t1",
          runId: "r2"
        },
        { ...ctx, cancelled: true }
      )
    )
    expect(Exit.isFailure(cancelledEv)).toBe(true)
  })
})

describe("A2UiInterpreter optional restricted exploratory surface tests", () => {
  it("renders allowlisted components with data binding, safely degrades unsupported components, and blocks privileged actions/cycles/limits", async () => {
    const interp = A2UiInterpreter.makeA2UiInterpreter()

    await Effect.runPromise(
      Effect.gen(function*() {
        yield* interp.applyMessage({
          op: "dataModelUpdate",
          surfaceId: "exp-1",
          contents: { explanation: "Division by zero now throws RangeError." }
        })
        yield* interp.applyMessage({
          op: "surfaceUpdate",
          surfaceId: "exp-1",
          components: [
            { id: "root", component: "Column", children: ["h1", "t1", "bad1", "btn1"] },
            { id: "h1", component: "Heading", props: { text: "Why RangeError?" } },
            { id: "t1", component: "Text", props: { text: { path: "/explanation" } } },
            { id: "bad1", component: "ArbitraryScriptWidget", props: { code: "(shell-command \"rm\")" } },
            { id: "btn1", component: "Button", props: { label: "Draft suggestion" }, action: "draft_feedback" }
          ]
        })
        yield* interp.applyMessage({
          op: "beginRendering",
          surfaceId: "exp-1",
          rootId: "root"
        })

        const surface = yield* interp.renderSurface("exp-1")
        expect(surface).not.toBeNull()
        expect(surface!.unsupportedComponents).toEqual(["ArbitraryScriptWidget"])
        expect(surface!.root.children[1]?.text).toBe("Division by zero now throws RangeError.")
        expect(surface!.root.children[2]?.kind).toBe("UnsupportedFallback")

        const cards = yield* interp.toDeclarativeCards("exp-1")
        expect(cards.length).toBeGreaterThanOrEqual(3)

        // Allowlisted nonblocking intent succeeds
        const intent = yield* interp.interpretUserAction({
          surfaceId: "exp-1",
          sourceComponentId: "btn1",
          actionName: "draft_feedback",
          context: { body: "Consider adding a JSDoc note for RangeError." }
        })
        expect(intent).toEqual({
          kind: "draft_feedback",
          body: "Consider adding a JSDoc note for RangeError."
        })
      })
    )

    // Forbidden privileged actions MUST fail on both surface definition and userAction
    const forbiddenComp = await Effect.runPromiseExit(
      interp.applyMessage({
        op: "surfaceUpdate",
        surfaceId: "exp-evil",
        components: [
          { id: "b", component: "Button", props: { label: "Auto-approve" }, action: "approve" }
        ]
      })
    )
    expect(Exit.isFailure(forbiddenComp)).toBe(true)
    if (Exit.isFailure(forbiddenComp)) {
      expect(String(forbiddenComp.cause)).toContain("A2UiForbiddenActionError")
    }

    const forbiddenAction = await Effect.runPromiseExit(
      interp.interpretUserAction({
        surfaceId: "exp-1",
        sourceComponentId: "btn1",
        actionName: "exec_elisp",
        context: { form: "(message \"pwned\")" }
      })
    )
    expect(Exit.isFailure(forbiddenAction)).toBe(true)

    // Cycle detection
    const cyclic = await Effect.runPromiseExit(
      Effect.gen(function*() {
        yield* interp.applyMessage({
          op: "surfaceUpdate",
          surfaceId: "exp-cycle",
          components: [
            { id: "a", component: "Column", children: ["b"] },
            { id: "b", component: "Column", children: ["a"] }
          ]
        })
        yield* interp.applyMessage({ op: "beginRendering", surfaceId: "exp-cycle", rootId: "a" })
        yield* interp.renderSurface("exp-cycle")
      })
    )
    expect(Exit.isFailure(cyclic)).toBe(true)
    if (Exit.isFailure(cyclic)) {
      const err = Cause.squash(cyclic.cause) as A2UiInterpreter.A2UiValidationError
      expect(err._tag).toBe("A2UiValidationError")
      expect(err.reason).toContain("Cycle detected")
    }

    // Component count limit enforcement
    const oversized = await Effect.runPromiseExit(
      interp.applyMessage({
        op: "surfaceUpdate",
        surfaceId: "exp-huge",
        components: Array.from({ length: 130 }, (_, i) => ({
          id: `n-${i}`,
          component: "Text",
          props: { text: "x" }
        }))
      })
    )
    expect(Exit.isFailure(oversized)).toBe(true)
    if (Exit.isFailure(oversized)) {
      expect(String(oversized.cause)).toContain("A2UiResourceLimitError")
    }
  })
})
