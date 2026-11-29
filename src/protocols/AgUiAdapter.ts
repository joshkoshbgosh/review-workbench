/**
 * Optional AG-UI v1.0 Interoperability Boundary Adapter (ADR-006).
 *
 * Completely optional — the native review system works 100% with this module
 * disabled. Never mutates canonical `diff-review/1` state directly.
 *
 * Outbound (Domain -> AG-UI v1.0):
 * - Projects authoritative `SupervisedReview` read models into `STATE_SNAPSHOT`
 *   for reconnect / snapshot recovery without replaying ephemeral token streams.
 * - Maps durable `ReviewDomainEvent`s into namespaced `CUSTOM` events
 *   (`review-workbench.v1.<event>`), preserving correlation IDs.
 *
 * Inbound (Untrusted AG-UI v1.0 -> Validated Intents):
 * - Validates raw JSON events against pinned Effect Schemas.
 * - Deduplicates repeated event IDs and rejects out-of-order / stale-revision
 *   requests.
 * - Explicitly BLOCKS any `STATE_DELTA` or `CUSTOM` / `TOOL_CALL` event
 *   attempting to alter canonical verdicts, approvals, viewed marks, or
 *   privileged permissions.
 *
 * @since 0.1.0
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as Contracts from "../Contracts.ts"

export const AG_UI_PROTOCOL_VERSION = "1.0" as const
export const AG_UI_EVENT_NAMESPACE = "review-workbench.v1" as const

// -----------------------------------------------------------------------------
// Pinned AG-UI v1.0 Event Schemas (Subset Relevant to Review Interop)
// -----------------------------------------------------------------------------

export const AgUiCorrelation = Schema.Struct({
  reviewId: Schema.String,
  repositoryId: Schema.String,
  headSha: Schema.NullOr(Schema.String),
  sessionId: Schema.NullOr(Schema.String),
  runId: Schema.optionalKey(Schema.String),
  handoffId: Schema.optionalKey(Schema.String)
})
export type AgUiCorrelation = typeof AgUiCorrelation.Type

export const JsonPatchOp = Schema.Struct({
  op: Schema.Literals(["add", "remove", "replace", "move", "copy", "test"]),
  path: Schema.String,
  value: Schema.optionalKey(Schema.Unknown),
  from: Schema.optionalKey(Schema.String)
})
export type JsonPatchOp = typeof JsonPatchOp.Type

export const AgUiInboundEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("RUN_STARTED"),
    eventId: Schema.String,
    sequence: Schema.Number,
    threadId: Schema.String,
    runId: Schema.String,
    protocolVersion: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    type: Schema.Literal("RUN_FINISHED"),
    eventId: Schema.String,
    sequence: Schema.Number,
    threadId: Schema.String,
    runId: Schema.String
  }),
  Schema.Struct({
    type: Schema.Literal("RUN_ERROR"),
    eventId: Schema.String,
    sequence: Schema.Number,
    message: Schema.String,
    code: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({
    type: Schema.Literal("STATE_DELTA"),
    eventId: Schema.String,
    sequence: Schema.Number,
    delta: Schema.Array(JsonPatchOp)
  }),
  Schema.Struct({
    type: Schema.Literal("CUSTOM"),
    eventId: Schema.String,
    sequence: Schema.Number,
    name: Schema.String,
    value: Schema.Record(Schema.String, Schema.Unknown)
  }),
  Schema.Struct({
    type: Schema.Literal("TEXT_MESSAGE_CONTENT"),
    eventId: Schema.String,
    sequence: Schema.Number,
    messageId: Schema.String,
    delta: Schema.String
  })
])
export type AgUiInboundEvent = typeof AgUiInboundEvent.Type

export interface AgUiOutboundStateSnapshot {
  readonly type: "STATE_SNAPSHOT"
  readonly protocolVersion: typeof AG_UI_PROTOCOL_VERSION
  readonly correlation: AgUiCorrelation
  readonly snapshot: {
    readonly reviewId: string
    readonly title: string
    readonly branch: string | null
    readonly headSha: string | null
    readonly workflowState: Contracts.WorkflowState
    readonly turn: Contracts.ReviewTurn
    readonly viewedCount: number
    readonly totalFiles: number
    readonly unresolvedCount: number
    readonly blockingUnresolvedCount: number
    readonly staleAnchorCount: number
    readonly verdict: Contracts.ReviewVerdict | null
    readonly handoffCount: number
  }
}

export interface AgUiOutboundCustomEvent {
  readonly type: "CUSTOM"
  readonly protocolVersion: typeof AG_UI_PROTOCOL_VERSION
  readonly name: `${typeof AG_UI_EVENT_NAMESPACE}.${string}`
  readonly value: Readonly<Record<string, unknown>>
}

// -----------------------------------------------------------------------------
// Typed Adapter Errors & Safe Validated Intents
// -----------------------------------------------------------------------------

export class AgUiMalformedEventError extends Data.TaggedError("AgUiMalformedEventError")<{
  readonly reason: string
}> {}

export class AgUiUnsupportedEventError extends Data.TaggedError("AgUiUnsupportedEventError")<{
  readonly eventType: string
  readonly reason: string
}> {}

export class AgUiForbiddenMutationError extends Data.TaggedError("AgUiForbiddenMutationError")<{
  readonly eventId: string
  readonly pathOrAction: string
  readonly reason: string
}> {}

export class AgUiStaleOrOutOfOrderError extends Data.TaggedError("AgUiStaleOrOutOfOrderError")<{
  readonly eventId: string
  readonly reason: string
}> {}

export type AgUiAdapterError =
  | AgUiMalformedEventError
  | AgUiUnsupportedEventError
  | AgUiForbiddenMutationError
  | AgUiStaleOrOutOfOrderError

export type AgUiValidatedIntent =
  | { readonly kind: "duplicate_ignored"; readonly eventId: string }
  | { readonly kind: "ephemeral_stream_ignored"; readonly eventId: string }
  | { readonly kind: "run_lifecycle"; readonly status: "started" | "finished" | "error"; readonly runId?: string | undefined; readonly message?: string | undefined }
  | { readonly kind: "acknowledge_handoff"; readonly reviewId: string; readonly handoffId: string; readonly headSha: string }
  | { readonly kind: "propose_agent_reply"; readonly reviewId: string; readonly commentId: string; readonly headSha: string; readonly body: string }

const decodeInbound = Schema.decodeUnknownSync(AgUiInboundEvent)

const PROTECTED_STATE_PATH_PREFIXES = [
  "/verdict",
  "/approved",
  "/viewed",
  "/permissions",
  "/merge",
  "/comments"
] as const

const FORBIDDEN_CUSTOM_ACTIONS = new Set([
  "approve",
  "submit_verdict",
  "request_changes",
  "merge",
  "grant_permission",
  "exec_elisp"
])

// -----------------------------------------------------------------------------
// Outbound Projection Helpers (Authoritative Domain -> AG-UI v1.0)
// -----------------------------------------------------------------------------

export const toStateSnapshot = (
  review: Contracts.SupervisedReview
): AgUiOutboundStateSnapshot => ({
  type: "STATE_SNAPSHOT",
  protocolVersion: AG_UI_PROTOCOL_VERSION,
  correlation: {
    reviewId: review.meta.reviewId,
    repositoryId: review.snapshot.repositoryId,
    headSha: review.snapshot.headSha,
    sessionId: review.meta.sessionRef?.sessionId ?? null,
    ...(review.meta.handoffs.length > 0
      ? { handoffId: review.meta.handoffs[review.meta.handoffs.length - 1]!.id }
      : {})
  },
  snapshot: {
    reviewId: review.meta.reviewId,
    title: review.meta.title,
    branch: review.meta.branch,
    headSha: review.snapshot.headSha,
    workflowState: review.meta.workflowState,
    turn: review.snapshot.turn,
    viewedCount: review.snapshot.viewedCount,
    totalFiles: review.snapshot.totalFiles,
    unresolvedCount: review.snapshot.unresolvedCount,
    blockingUnresolvedCount: review.snapshot.blockingUnresolvedCount,
    staleAnchorCount: review.snapshot.staleAnchorCount,
    verdict: review.snapshot.verdict,
    handoffCount: review.meta.handoffs.length
  }
})

export const toCustomEvent = (
  event: Contracts.ReviewDomainEvent
): AgUiOutboundCustomEvent => ({
  type: "CUSTOM",
  protocolVersion: AG_UI_PROTOCOL_VERSION,
  name: `${AG_UI_EVENT_NAMESPACE}.${event._tag}`,
  value: { ...event }
})

// -----------------------------------------------------------------------------
// Stateful Inbound Guard (Deduplication, Ordering, Revision & Trust Boundary)
// -----------------------------------------------------------------------------

export interface AgUiInboundProcessor {
  readonly processRaw: (
    rawEvent: unknown,
    context: {
      readonly currentReviewId: string
      readonly currentHeadSha: string | null
      readonly cancelled?: boolean | undefined
    }
  ) => Effect.Effect<AgUiValidatedIntent, AgUiAdapterError>
  readonly resetForReconnect: () => void
}

export const makeAgUiInboundProcessor = (): AgUiInboundProcessor => {
  const seenEventIds = new Set<string>()
  let lastSequence = -1

  return {
    resetForReconnect: () => {
      // On reconnect, client recovers from authoritative STATE_SNAPSHOT;
      // reset sequence high-water mark while retaining seenEventIds for dedupe.
      lastSequence = -1
    },

    processRaw: (rawEvent, context) =>
      Effect.gen(function*() {
        if (typeof rawEvent !== "object" || rawEvent === null || Array.isArray(rawEvent)) {
          return yield* Effect.fail(new AgUiMalformedEventError({
            reason: "AG-UI event must be a JSON object"
          }))
        }
        const rawType = (rawEvent as Record<string, unknown>).type
        if (typeof rawType !== "string") {
          return yield* Effect.fail(new AgUiMalformedEventError({
            reason: "Missing string 'type' field"
          }))
        }
        const supportedTypes = new Set([
          "RUN_STARTED",
          "RUN_FINISHED",
          "RUN_ERROR",
          "STATE_DELTA",
          "CUSTOM",
          "TEXT_MESSAGE_CONTENT"
        ])
        if (!supportedTypes.has(rawType)) {
          return yield* Effect.fail(new AgUiUnsupportedEventError({
            eventType: rawType,
            reason: `Unsupported AG-UI event type "${rawType}"`
          }))
        }

        const event = yield* Effect.try({
          try: () => decodeInbound(rawEvent),
          catch: (err) =>
            new AgUiMalformedEventError({
              reason: `Schema validation failed for ${rawType}: ${String(err)}`
            })
        })

        // Deduplicate retried event IDs cleanly.
        if (seenEventIds.has(event.eventId)) {
          return { kind: "duplicate_ignored", eventId: event.eventId } satisfies AgUiValidatedIntent
        }

        // Reject out-of-order sequences before recording side effects.
        if (event.sequence <= lastSequence) {
          return yield* Effect.fail(new AgUiStaleOrOutOfOrderError({
            eventId: event.eventId,
            reason: `Out-of-order sequence ${event.sequence} <= ${lastSequence}`
          }))
        }

        if (context.cancelled === true && event.type !== "RUN_ERROR") {
          return yield* Effect.fail(new AgUiStaleOrOutOfOrderError({
            eventId: event.eventId,
            reason: "Ignored event for cancelled handoff/run"
          }))
        }

        // Untrusted STATE_DELTA patches must NEVER mutate canonical review state!
        if (event.type === "STATE_DELTA") {
          for (const op of event.delta) {
            const normalizedPath = op.path.toLowerCase()
            if (
              PROTECTED_STATE_PATH_PREFIXES.some((prefix) =>
                normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`)
              )
            ) {
              return yield* Effect.fail(new AgUiForbiddenMutationError({
                eventId: event.eventId,
                pathOrAction: op.path,
                reason: `Untrusted AG-UI STATE_DELTA cannot mutate protected canonical review path "${op.path}"`
              }))
            }
          }
          // Even non-protected state deltas are rejected unless explicitly allowlisted
          // — authoritative review state flows domain -> frontend, never via raw patches.
          return yield* Effect.fail(new AgUiForbiddenMutationError({
            eventId: event.eventId,
            pathOrAction: "STATE_DELTA",
            reason: "Direct STATE_DELTA mutations from external agents are disabled; submit typed review intents instead"
          }))
        }

        if (event.type === "TEXT_MESSAGE_CONTENT") {
          seenEventIds.add(event.eventId)
          lastSequence = event.sequence
          // Transient token streams are never durably stored.
          return { kind: "ephemeral_stream_ignored", eventId: event.eventId } satisfies AgUiValidatedIntent
        }

        if (event.type === "RUN_STARTED") {
          seenEventIds.add(event.eventId)
          lastSequence = event.sequence
          return { kind: "run_lifecycle", status: "started", runId: event.runId }
        }
        if (event.type === "RUN_FINISHED") {
          seenEventIds.add(event.eventId)
          lastSequence = event.sequence
          return { kind: "run_lifecycle", status: "finished", runId: event.runId }
        }
        if (event.type === "RUN_ERROR") {
          seenEventIds.add(event.eventId)
          lastSequence = event.sequence
          return { kind: "run_lifecycle", status: "error", message: event.message }
        }

        // CUSTOM event handling: strict namespace, action allowlist, and revision check.
        const actionName = event.name.startsWith(`${AG_UI_EVENT_NAMESPACE}.`)
          ? event.name.slice(AG_UI_EVENT_NAMESPACE.length + 1)
          : event.name

        if (FORBIDDEN_CUSTOM_ACTIONS.has(actionName)) {
          return yield* Effect.fail(new AgUiForbiddenMutationError({
            eventId: event.eventId,
            pathOrAction: event.name,
            reason: `Agent-originated AG-UI action "${event.name}" cannot perform privileged review decision`
          }))
        }

        const val = event.value
        const evHeadSha = typeof val.headSha === "string" ? val.headSha : null
        if (
          context.currentHeadSha !== null &&
          evHeadSha !== null &&
          evHeadSha !== context.currentHeadSha
        ) {
          return yield* Effect.fail(new AgUiStaleOrOutOfOrderError({
            eventId: event.eventId,
            reason: `Stale revision intent: event headSha ${evHeadSha} !== current ${context.currentHeadSha}`
          }))
        }

        if (actionName === "acknowledge_handoff") {
          if (typeof val.handoffId !== "string" || typeof val.headSha !== "string") {
            return yield* Effect.fail(new AgUiMalformedEventError({
              reason: "acknowledge_handoff requires string handoffId and headSha"
            }))
          }
          seenEventIds.add(event.eventId)
          lastSequence = event.sequence
          return {
            kind: "acknowledge_handoff",
            reviewId: context.currentReviewId,
            handoffId: val.handoffId,
            headSha: val.headSha
          }
        }

        if (actionName === "propose_agent_reply") {
          if (
            typeof val.commentId !== "string" ||
            typeof val.body !== "string" ||
            typeof val.headSha !== "string"
          ) {
            return yield* Effect.fail(new AgUiMalformedEventError({
              reason: "propose_agent_reply requires string commentId, body, and headSha"
            }))
          }
          seenEventIds.add(event.eventId)
          lastSequence = event.sequence
          return {
            kind: "propose_agent_reply",
            reviewId: context.currentReviewId,
            commentId: val.commentId,
            headSha: val.headSha,
            body: val.body
          }
        }

        return yield* Effect.fail(new AgUiUnsupportedEventError({
          eventType: event.name,
          reason: `Unsupported CUSTOM review action "${event.name}"`
        }))
      })
  }
}
