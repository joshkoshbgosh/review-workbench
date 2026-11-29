/**
 * Review Orchestration Domain Service (`ReviewOrchestrator`).
 *
 * Coordinates canonical `diff-review/1` facts (`ReviewEngine`), durable
 * orchestration metadata (`OrchestrationStore`), and agent handoff delivery
 * (`AgentHandoffPort`) while enforcing all 8 core invariants:
 *
 * 1. Commit-bound verdicts: branch movement invalidates current acceptance.
 * 2. Blob-bound viewed marks (delegated to `ReviewEngine`).
 * 3. Stale/missing anchors surfaced explicitly, never silently relocated.
 * 4. Idempotent comment, reply, and handoff delivery across retries.
 * 5. Concurrency protection via lockfiles + OCC + atomic writes.
 * 6. Explicit human vs agent identity: agents cannot submit human verdicts.
 * 7. Durable state survives UI closure, restart, and agent-session loss.
 * 8. Exploratory cards are strictly Schema-validated data (zero executable code).
 *
 * @since 0.1.0
 */
import * as Crypto from "node:crypto"
import * as Path from "node:path"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as PubSub from "effect/PubSub"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as AgentHandoff from "./AgentHandoff.ts"
import * as Contracts from "./Contracts.ts"
import * as Ports from "./Ports.ts"

const decodeCards = Schema.decodeUnknownSync(Schema.Array(Contracts.DeclarativeCard))

// -----------------------------------------------------------------------------
// Command Input Types
// -----------------------------------------------------------------------------

export interface RegisterBranchReviewInput {
  readonly reviewId?: string | undefined
  readonly title?: string | undefined
  readonly repoRoot: string
  readonly branch: string
  readonly baseRef?: string | undefined
  readonly reviewFilePath?: string | undefined
  readonly worktreePath?: string | undefined
  readonly sessionRef?: Contracts.SessionRef | null | undefined
}

export interface AddThreadInput {
  readonly reviewId: string
  readonly path: string | null
  readonly lines: readonly [number, number] | null
  readonly body: string
  readonly author: Contracts.Participant
  readonly interactionKind: Contracts.InteractionKind
  readonly blocking?: boolean | undefined
  readonly idempotencyKey?: string | undefined
}

export interface ReplyThreadInput {
  readonly reviewId: string
  readonly commentId: string
  readonly body: string
  readonly author: Contracts.Participant
  readonly idempotencyKey?: string | undefined
}

export interface SubmitVerdictCommand {
  readonly reviewId: string
  readonly state: Contracts.VerdictState
  readonly expectedHeadSha: string
  readonly actor: Contracts.Participant
}

export interface DeliverHandoffCommand {
  readonly reviewId: string
  readonly summary: string
  readonly threadIds?: ReadonlyArray<string> | undefined
  readonly idempotencyKey?: string | undefined
  readonly includeNonblocking?: boolean | undefined
}

export interface OpenExploratoryInput {
  readonly reviewId: string
  readonly title: string
  readonly question: string
  readonly anchor?: Contracts.CodeAnchor | null | undefined
  readonly threadId?: string | null | undefined
  readonly initialCards?: ReadonlyArray<Contracts.DeclarativeCard> | undefined
}

// -----------------------------------------------------------------------------
// Service Interface
// -----------------------------------------------------------------------------

export interface ReviewOrchestratorShape {
  readonly reviewsRef: SubscriptionRef.SubscriptionRef<ReadonlyArray<Contracts.SupervisedReview>>
  readonly events: Stream.Stream<Contracts.ReviewDomainEvent>

  readonly listReviews: () => Effect.Effect<
    ReadonlyArray<Contracts.SupervisedReview>,
    Contracts.ReviewDomainError
  >

  readonly getReview: (
    reviewId: string
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly registerBranchReview: (
    input: RegisterBranchReviewInput
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly associateSession: (
    reviewId: string,
    sessionRef: Contracts.SessionRef | null
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly refreshReview: (
    reviewId: string
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly refreshAll: () => Effect.Effect<
    ReadonlyArray<Contracts.SupervisedReview>,
    Contracts.ReviewDomainError
  >

  readonly setFileViewed: (
    reviewId: string,
    path: string,
    viewed: boolean
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly addThread: (
    input: AddThreadInput
  ) => Effect.Effect<{
    readonly review: Contracts.SupervisedReview
    readonly commentId: string
    readonly deduplicated: boolean
  }, Contracts.ReviewDomainError>

  readonly replyToThread: (
    input: ReplyThreadInput
  ) => Effect.Effect<{
    readonly review: Contracts.SupervisedReview
    readonly deduplicated: boolean
  }, Contracts.ReviewDomainError>

  readonly setThreadResolved: (
    reviewId: string,
    commentId: string,
    resolved: boolean
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly submitVerdict: (
    input: SubmitVerdictCommand
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly deferReview: (
    reviewId: string,
    reason?: string | undefined
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly resumeReview: (
    reviewId: string
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly cancelReview: (
    reviewId: string
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly createAndDeliverHandoff: (
    input: DeliverHandoffCommand
  ) => Effect.Effect<{
    readonly review: Contracts.SupervisedReview
    readonly handoff: Contracts.HandoffRecord
    readonly deduplicated: boolean
  }, Contracts.ReviewDomainError>

  readonly acknowledgeHandoff: (
    reviewId: string,
    handoffId: string
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly reportAgentFix: (input: {
    readonly reviewId: string
    readonly handoffId: string
    readonly report: string
    readonly agent: Contracts.Participant
    readonly replyToCommentId?: string | undefined
    readonly replyIdempotencyKey?: string | undefined
  }) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly cancelHandoff: (
    reviewId: string,
    handoffId: string
  ) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly openExploratoryContext: (
    input: OpenExploratoryInput
  ) => Effect.Effect<{
    readonly review: Contracts.SupervisedReview
    readonly context: Contracts.ExploratoryContext
  }, Contracts.ReviewDomainError>

  readonly appendExploratoryNote: (input: {
    readonly reviewId: string
    readonly contextId: string
    readonly author: Contracts.Participant
    readonly body: string
    readonly cards?: ReadonlyArray<Contracts.DeclarativeCard> | undefined
  }) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly concludeExploratoryContext: (input: {
    readonly reviewId: string
    readonly contextId: string
    readonly conclusion: string
  }) => Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewDomainError>

  readonly promoteExploratoryToComment: (input: {
    readonly reviewId: string
    readonly contextId: string
    readonly author: Contracts.Participant
    readonly interactionKind: Contracts.InteractionKind
    readonly blocking?: boolean | undefined
    readonly bodyOverride?: string | undefined
  }) => Effect.Effect<{
    readonly review: Contracts.SupervisedReview
    readonly commentId: string
  }, Contracts.ReviewDomainError>
}

export class ReviewOrchestrator extends Context.Service<
  ReviewOrchestrator,
  ReviewOrchestratorShape
>()("review-workbench/ReviewOrchestrator") {}

// -----------------------------------------------------------------------------
// Implementation
// -----------------------------------------------------------------------------

const slugify = (text: string): string => {
  const clean = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  return clean.length > 0 ? clean.slice(0, 48) : "review"
}

const assertWorkflowTransition = (
  from: Contracts.WorkflowState,
  to: Contracts.WorkflowState
): Effect.Effect<void, Contracts.InvalidStateTransitionError> =>
  Contracts.isValidWorkflowTransition(from, to)
    ? Effect.void
    : Effect.fail(new Contracts.InvalidStateTransitionError({
        machine: "workflow",
        from,
        to,
        reason: `Illegal workflow transition from "${from}" to "${to}"`
      }))

const assertHandoffTransition = (
  from: Contracts.HandoffStatus,
  to: Contracts.HandoffStatus
): Effect.Effect<void, Contracts.InvalidStateTransitionError> =>
  Contracts.isValidHandoffTransition(from, to)
    ? Effect.void
    : Effect.fail(new Contracts.InvalidStateTransitionError({
        machine: "handoff",
        from,
        to,
        reason: `Illegal handoff transition from "${from}" to "${to}"`
      }))

export const makeReviewOrchestrator = Effect.gen(function*() {
  const engine = yield* Ports.ReviewEngine
  const store = yield* Ports.OrchestrationStore
  const agentPort = yield* Ports.AgentHandoffPort

  const reviewsRef = yield* SubscriptionRef.make<ReadonlyArray<Contracts.SupervisedReview>>([])
  const eventPubSub = yield* PubSub.unbounded<Contracts.ReviewDomainEvent>()

  const publish = (ev: Contracts.ReviewDomainEvent) =>
    PubSub.publish(eventPubSub, ev).pipe(Effect.asVoid)

  const hydrate = (
    meta: Contracts.ReviewOrchestrationMeta
  ): Effect.Effect<Contracts.SupervisedReview, Contracts.ReviewEngineError> =>
    engine.readSnapshot(meta.reviewFilePath, { threadMeta: meta.threadMeta }).pipe(
      Effect.map((snapshot) => {
        const prevHead = meta.lastObservedHeadSha
        const headMoved =
          prevHead !== null &&
          snapshot.headSha !== null &&
          prevHead !== snapshot.headSha
        return {
          meta,
          snapshot,
          headMovedSinceLastObservation: headMoved,
          previousObservedHeadSha: prevHead
        }
      })
    )

  const syncCache = (): Effect.Effect<
    ReadonlyArray<Contracts.SupervisedReview>,
    Contracts.ReviewDomainError
  > =>
    Effect.gen(function*() {
      const entries = yield* store.listIndex()
      const loaded: Array<Contracts.SupervisedReview> = []
      for (const entry of entries) {
        const meta = yield* store.getMeta(entry.reviewId)
        if (meta === null) continue
        const supervised = yield* hydrate(meta).pipe(
          Effect.catch(() => Effect.succeed(null))
        )
        if (supervised !== null) {
          loaded.push(supervised)
        }
      }
      yield* SubscriptionRef.set(reviewsRef, loaded)
      return loaded
    })

  const upsertCacheItem = (item: Contracts.SupervisedReview) =>
    SubscriptionRef.update(reviewsRef, (list) => {
      const filtered = list.filter((r) => r.meta.reviewId !== item.meta.reviewId)
      return [item, ...filtered].sort((a, b) =>
        b.meta.updatedAt.localeCompare(a.meta.updatedAt)
      )
    })

  const requireMeta = (
    reviewId: string
  ): Effect.Effect<Contracts.ReviewOrchestrationMeta, Contracts.ReviewEngineError> =>
    store.getMeta(reviewId).pipe(
      Effect.flatMap((meta) =>
        meta !== null
          ? Effect.succeed(meta)
          : Effect.fail(new Contracts.ReviewNotFoundError({
              identifier: reviewId,
              reason: `Review "${reviewId}" not found`
            }))
      )
    )

  const listReviews: ReviewOrchestratorShape["listReviews"] = () => syncCache()

  const getReview: ReviewOrchestratorShape["getReview"] = (reviewId) =>
    Effect.gen(function*() {
      const meta = yield* requireMeta(reviewId)
      const supervised = yield* hydrate(meta)
      yield* upsertCacheItem(supervised)
      return supervised
    })

  const registerBranchReview: ReviewOrchestratorShape["registerBranchReview"] = (input) =>
    Effect.gen(function*() {
      const snapshot = yield* engine.openOrCreateBranchReview({
        repoRoot: input.repoRoot,
        branch: input.branch,
        ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
        ...(input.reviewFilePath !== undefined ? { reviewFilePath: input.reviewFilePath } : {})
      })
      const repoBase = Path.basename(snapshot.repoRoot)
      const reviewId =
        input.reviewId ??
        `${slugify(repoBase)}-${slugify(input.branch)}-${Crypto.randomBytes(2).toString("hex")}`
      const now = new Date().toISOString()
      const meta = yield* store.createMeta({
        format: Contracts.ORCHESTRATION_META_FORMAT,
        version: 1,
        reviewId,
        title: input.title ?? `${repoBase}: ${input.branch}`,
        reviewFilePath: snapshot.reviewFilePath,
        repositoryId: snapshot.repositoryId,
        repoRoot: snapshot.repoRoot,
        gitCommonDir: snapshot.gitCommonDir,
        branch: input.branch,
        worktreePath: Path.resolve(input.worktreePath ?? snapshot.repoRoot),
        sessionRef: input.sessionRef ?? null,
        workflowState: "awaiting_review",
        lastObservedHeadSha: snapshot.headSha,
        threadMeta: {},
        handoffs: [],
        exploratoryContexts: [],
        idempotencyMap: {},
        createdAt: now,
        updatedAt: now
      })
      const supervised: Contracts.SupervisedReview = {
        meta,
        snapshot,
        headMovedSinceLastObservation: false,
        previousObservedHeadSha: meta.lastObservedHeadSha
      }
      yield* upsertCacheItem(supervised)
      yield* publish({ _tag: "ReviewRegistered", reviewId })
      return supervised
    })

  const associateSession: ReviewOrchestratorShape["associateSession"] = (
    reviewId,
    sessionRef
  ) =>
    Effect.gen(function*() {
      const meta = yield* store.updateMeta(reviewId, (cur) =>
        Effect.succeed({ ...cur, sessionRef })
      )
      const supervised = yield* hydrate(meta)
      yield* upsertCacheItem(supervised)
      return supervised
    })

  const refreshReview: ReviewOrchestratorShape["refreshReview"] = (reviewId) =>
    Effect.gen(function*() {
      const currentMeta = yield* requireMeta(reviewId)
      const snapshot = yield* engine.readSnapshot(currentMeta.reviewFilePath, {
        threadMeta: currentMeta.threadMeta
      })
      const prevHead = currentMeta.lastObservedHeadSha
      const headMoved =
        prevHead !== null &&
        snapshot.headSha !== null &&
        prevHead !== snapshot.headSha

      let nextMeta = currentMeta
      if (headMoved || prevHead !== snapshot.headSha) {
        nextMeta = yield* store.updateMeta(reviewId, (cur) => {
          let nextWorkflow = cur.workflowState
          // If branch moved after handoff/agent_working/complete, return review to queue
          // for re-review (verdict invalidation is already reflected by snapshot.verdict.isCurrent).
          if (
            headMoved &&
            (cur.workflowState === "agent_working" ||
              cur.workflowState === "handoff_pending" ||
              cur.workflowState === "complete")
          ) {
            nextWorkflow = "awaiting_re_review"
          }
          return Effect.succeed({
            ...cur,
            workflowState: nextWorkflow,
            lastObservedHeadSha: snapshot.headSha
          })
        })
      }

      const supervised: Contracts.SupervisedReview = {
        meta: nextMeta,
        snapshot,
        headMovedSinceLastObservation: headMoved,
        previousObservedHeadSha: prevHead
      }
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "ReviewRefreshed",
        reviewId,
        headSha: snapshot.headSha,
        headMoved
      })
      return supervised
    })

  const refreshAll: ReviewOrchestratorShape["refreshAll"] = () =>
    Effect.gen(function*() {
      const entries = yield* store.listIndex()
      const results: Array<Contracts.SupervisedReview> = []
      for (const e of entries) {
        const r = yield* refreshReview(e.reviewId).pipe(
          Effect.catch(() => Effect.succeed(null))
        )
        if (r !== null) results.push(r)
      }
      yield* SubscriptionRef.set(reviewsRef, results)
      return results
    })

  const setFileViewed: ReviewOrchestratorShape["setFileViewed"] = (
    reviewId,
    path,
    viewed
  ) =>
    Effect.gen(function*() {
      const meta = yield* requireMeta(reviewId)
      yield* engine.setViewed({
        reviewFilePath: meta.reviewFilePath,
        path,
        viewed
      })
      const supervised = yield* hydrate(meta)
      yield* upsertCacheItem(supervised)
      yield* publish({ _tag: "FileViewedChanged", reviewId, path, viewed })
      return supervised
    })

  const addThread: ReviewOrchestratorShape["addThread"] = (input) =>
    Effect.gen(function*() {
      const current = yield* requireMeta(input.reviewId)
      const dedupeKey =
        input.idempotencyKey !== undefined ? `comment:${input.idempotencyKey}` : undefined
      if (dedupeKey !== undefined && current.idempotencyMap[dedupeKey] !== undefined) {
        const existingId = current.idempotencyMap[dedupeKey]
        const supervised = yield* hydrate(current)
        return { review: supervised, commentId: existingId, deduplicated: true }
      }

      const blocking = input.blocking ?? (input.interactionKind === "change_request")
      const created = yield* engine.addComment({
        reviewFilePath: current.reviewFilePath,
        path: input.path,
        lines: input.lines,
        body: input.body,
        author: input.author.displayName
      })

      const updatedMeta = yield* store.updateMeta(input.reviewId, (cur) => {
        const shouldMarkFeedbackReady =
          input.author.kind === "human" &&
          (input.interactionKind === "change_request" || blocking) &&
          (cur.workflowState === "awaiting_review" ||
            cur.workflowState === "awaiting_re_review")
        return Effect.succeed({
          ...cur,
          workflowState: shouldMarkFeedbackReady ? "feedback_ready" : cur.workflowState,
          threadMeta: {
            ...cur.threadMeta,
            [created.commentId]: {
              commentId: created.commentId,
              interactionKind: input.interactionKind,
              blocking,
              authorKind: input.author.kind,
              replyAuthorKinds: [],
              exploratoryContextIds: []
            }
          },
          ...(dedupeKey !== undefined
            ? { idempotencyMap: { ...cur.idempotencyMap, [dedupeKey]: created.commentId } }
            : {})
        })
      })

      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "ThreadAdded",
        reviewId: input.reviewId,
        commentId: created.commentId
      })
      return { review: supervised, commentId: created.commentId, deduplicated: false }
    })

  const replyToThread: ReviewOrchestratorShape["replyToThread"] = (input) =>
    Effect.gen(function*() {
      const current = yield* requireMeta(input.reviewId)
      const dedupeKey =
        input.idempotencyKey !== undefined ? `reply:${input.idempotencyKey}` : undefined
      if (dedupeKey !== undefined && current.idempotencyMap[dedupeKey] !== undefined) {
        const supervised = yield* hydrate(current)
        return { review: supervised, deduplicated: true }
      }

      const res = yield* engine.replyComment({
        reviewFilePath: current.reviewFilePath,
        commentId: input.commentId,
        body: input.body,
        author: input.author.displayName
      })

      const updatedMeta = yield* store.updateMeta(input.reviewId, (cur) => {
        const existingTm = cur.threadMeta[input.commentId] ?? {
          commentId: input.commentId,
          interactionKind: "change_request" as const,
          blocking: true,
          authorKind: "human" as const,
          replyAuthorKinds: [],
          exploratoryContextIds: []
        }
        const kinds = [...(existingTm.replyAuthorKinds ?? [])]
        while (kinds.length < res.replyIndex) {
          kinds.push("human")
        }
        kinds[res.replyIndex] = input.author.kind
        return Effect.succeed({
          ...cur,
          threadMeta: {
            ...cur.threadMeta,
            [input.commentId]: {
              ...existingTm,
              replyAuthorKinds: kinds
            }
          },
          ...(dedupeKey !== undefined
            ? {
                idempotencyMap: {
                  ...cur.idempotencyMap,
                  [dedupeKey]: `${input.commentId}:${res.replyIndex}`
                }
              }
            : {})
        })
      })

      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "ThreadReplied",
        reviewId: input.reviewId,
        commentId: input.commentId
      })
      return { review: supervised, deduplicated: false }
    })

  const setThreadResolved: ReviewOrchestratorShape["setThreadResolved"] = (
    reviewId,
    commentId,
    resolved
  ) =>
    Effect.gen(function*() {
      const meta = yield* requireMeta(reviewId)
      yield* engine.setResolved({
        reviewFilePath: meta.reviewFilePath,
        commentId,
        resolved
      })
      const supervised = yield* hydrate(meta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "ThreadResolvedChanged",
        reviewId,
        commentId,
        resolved
      })
      return supervised
    })

  const submitVerdict: ReviewOrchestratorShape["submitVerdict"] = (input) =>
    Effect.gen(function*() {
      // Invariant 6: Agent-authored feedback cannot impersonate human approval
      // or submit privileged review verdicts.
      if (input.actor.kind !== "human") {
        return yield* Effect.fail(new Contracts.UnauthorizedReviewActionError({
          actor: input.actor,
          action: `submitVerdict:${input.state}`,
          reason: "Only a human reviewer may submit a review verdict"
        }))
      }
      const current = yield* requireMeta(input.reviewId)
      // Invariant 1: Commit-bound verdict verified against exact Git HEAD SHA.
      yield* engine.submitVerdict({
        reviewFilePath: current.reviewFilePath,
        state: input.state,
        expectedHeadSha: input.expectedHeadSha,
        by: input.actor.displayName
      })
      const targetWorkflow: Contracts.WorkflowState =
        input.state === "approved" ? "complete" : "feedback_ready"
      const updatedMeta = yield* store.updateMeta(input.reviewId, (cur) =>
        Effect.gen(function*() {
          yield* assertWorkflowTransition(cur.workflowState, targetWorkflow)
          return {
            ...cur,
            workflowState: targetWorkflow,
            lastObservedHeadSha: input.expectedHeadSha
          }
        })
      )
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "VerdictSubmitted",
        reviewId: input.reviewId,
        state: input.state,
        headSha: input.expectedHeadSha
      })
      return supervised
    })

  const deferReview: ReviewOrchestratorShape["deferReview"] = (reviewId, reason) =>
    Effect.gen(function*() {
      const prev = yield* requireMeta(reviewId)
      const updated = yield* store.updateMeta(reviewId, (cur) =>
        Effect.gen(function*() {
          yield* assertWorkflowTransition(cur.workflowState, "deferred")
          return {
            ...cur,
            workflowState: "deferred" as const,
            ...(reason !== undefined ? { deferredReason: reason } : {})
          }
        })
      )
      const supervised = yield* hydrate(updated)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "WorkflowChanged",
        reviewId,
        from: prev.workflowState,
        to: "deferred"
      })
      return supervised
    })

  const resumeReview: ReviewOrchestratorShape["resumeReview"] = (reviewId) =>
    Effect.gen(function*() {
      const prev = yield* requireMeta(reviewId)
      const snapshot = yield* engine.readSnapshot(prev.reviewFilePath, {
        threadMeta: prev.threadMeta
      })
      const target: Contracts.WorkflowState =
        snapshot.blockingUnresolvedCount > 0 ? "feedback_ready" : "awaiting_review"
      const updated = yield* store.updateMeta(reviewId, (cur) =>
        Effect.gen(function*() {
          yield* assertWorkflowTransition(cur.workflowState, target)
          const { deferredReason: _drop, ...rest } = cur
          return {
            ...rest,
            workflowState: target,
            lastObservedHeadSha: snapshot.headSha
          }
        })
      )
      const supervised = yield* hydrate(updated)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "WorkflowChanged",
        reviewId,
        from: prev.workflowState,
        to: target
      })
      return supervised
    })

  const cancelReview: ReviewOrchestratorShape["cancelReview"] = (reviewId) =>
    Effect.gen(function*() {
      const prev = yield* requireMeta(reviewId)
      const updated = yield* store.updateMeta(reviewId, (cur) =>
        Effect.gen(function*() {
          yield* assertWorkflowTransition(cur.workflowState, "cancelled")
          return { ...cur, workflowState: "cancelled" as const }
        })
      )
      const supervised = yield* hydrate(updated)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "WorkflowChanged",
        reviewId,
        from: prev.workflowState,
        to: "cancelled"
      })
      return supervised
    })

  const createAndDeliverHandoff: ReviewOrchestratorShape["createAndDeliverHandoff"] = (
    input
  ) =>
    Effect.gen(function*() {
      const current = yield* requireMeta(input.reviewId)
      const snapshot = yield* engine.readSnapshot(current.reviewFilePath, {
        threadMeta: current.threadMeta
      })
      if (snapshot.headSha === null) {
        return yield* Effect.fail(new Contracts.WorktreeVerdictError({
          reviewFilePath: current.reviewFilePath,
          reason: "Handoffs require a committed revision SHA; uncommitted worktree reviews must be committed first"
        }))
      }
      const headSha = snapshot.headSha

      const selectedThreads =
        input.threadIds !== undefined
          ? snapshot.threads.filter((t) => input.threadIds!.includes(t.id))
          : snapshot.threads.filter(
              (t) =>
                !t.resolved &&
                (input.includeNonblocking === true ? true : t.blocking || t.interactionKind !== "exploratory")
            )
      const threadIds = selectedThreads.map((t) => t.id).sort()
      const idempotencyKey =
        input.idempotencyKey ??
        `${input.reviewId}:${headSha}:${threadIds.join(",")}`

      // Invariant 4: Duplicate handoff detection via idempotencyKey.
      const existingHandoff = current.handoffs.find(
        (h) => h.idempotencyKey === idempotencyKey && h.status !== "failed" && h.status !== "cancelled"
      )
      if (existingHandoff !== undefined) {
        const supervised = yield* hydrate(current)
        return { review: supervised, handoff: existingHandoff, deduplicated: true }
      }

      const handoffId = `ho-${Crypto.randomBytes(4).toString("hex")}`
      const now = new Date().toISOString()
      const pendingRecord: Contracts.HandoffRecord = {
        id: handoffId,
        idempotencyKey,
        reviewId: input.reviewId,
        headSha,
        targetSession: current.sessionRef,
        status: "pending",
        createdAt: now,
        summary: input.summary,
        threadIds
      }

      // Persist pending handoff durably BEFORE attempting external delivery.
      yield* store.updateMeta(input.reviewId, (cur) =>
        Effect.succeed({
          ...cur,
          workflowState: "handoff_pending" as const,
          lastObservedHeadSha: headSha,
          handoffs: [...cur.handoffs, pendingRecord]
        })
      )

      if (current.sessionRef === null) {
        const errMsg = "No agent session is associated with this review"
        yield* store.updateMeta(input.reviewId, (cur) =>
          Effect.succeed({
            ...cur,
            workflowState: "feedback_ready" as const,
            handoffs: cur.handoffs.map((h) =>
              h.id === handoffId ? { ...h, status: "failed" as const, error: errMsg } : h
            )
          })
        )
        return yield* Effect.fail(new Contracts.AgentSessionUnavailableError({
          sessionRef: null,
          reason: errMsg
        }))
      }

      const formattedMessage = AgentHandoff.formatStructuredHandoff({
        handoffId,
        idempotencyKey,
        reviewId: input.reviewId,
        reviewFilePath: current.reviewFilePath,
        branch: current.branch,
        headSha,
        summary: input.summary,
        threads: selectedThreads
      })

      const deliveryEither = yield* Effect.result(
        agentPort.deliverHandoff({
          handoffId,
          idempotencyKey,
          reviewId: input.reviewId,
          reviewFilePath: current.reviewFilePath,
          headSha,
          branch: current.branch,
          sessionRef: current.sessionRef,
          formattedMessage,
          threads: selectedThreads
        })
      )

      if (deliveryEither._tag === "Failure") {
        const reason =
          deliveryEither.failure._tag === "AgentSessionUnavailableError"
            ? deliveryEither.failure.reason
            : deliveryEither.failure.message
        const failedMeta = yield* store.updateMeta(input.reviewId, (cur) =>
          Effect.succeed({
            ...cur,
            workflowState: "feedback_ready" as const,
            handoffs: cur.handoffs.map((h) =>
              h.id === handoffId
                ? { ...h, status: "failed" as const, error: reason }
                : h
            )
          })
        )
        const supervised = yield* hydrate(failedMeta)
        yield* upsertCacheItem(supervised)
        yield* publish({
          _tag: "HandoffUpdated",
          reviewId: input.reviewId,
          handoffId,
          status: "failed"
        })
        return yield* Effect.fail(deliveryEither.failure)
      }

      const receipt = deliveryEither.success
      const deliveredRecord: Contracts.HandoffRecord = {
        ...pendingRecord,
        status: "delivered",
        deliveredAt: receipt.deliveredAt
      }
      const updatedMeta = yield* store.updateMeta(input.reviewId, (cur) =>
        Effect.succeed({
          ...cur,
          workflowState: "agent_working" as const,
          handoffs: cur.handoffs.map((h) => (h.id === handoffId ? deliveredRecord : h))
        })
      )
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "HandoffUpdated",
        reviewId: input.reviewId,
        handoffId,
        status: "delivered"
      })
      return { review: supervised, handoff: deliveredRecord, deduplicated: false }
    })

  const acknowledgeHandoff: ReviewOrchestratorShape["acknowledgeHandoff"] = (
    reviewId,
    handoffId
  ) =>
    Effect.gen(function*() {
      const updatedMeta = yield* store.updateMeta(reviewId, (cur) =>
        Effect.gen(function*() {
          const target = cur.handoffs.find((h) => h.id === handoffId)
          if (target === undefined) {
            return yield* Effect.fail(new Contracts.ReviewNotFoundError({
              identifier: handoffId,
              reason: `Handoff "${handoffId}" not found`
            }))
          }
          yield* assertHandoffTransition(target.status, "acknowledged")
          const acknowledgedAt = new Date().toISOString()
          return {
            ...cur,
            workflowState: "agent_working" as const,
            handoffs: cur.handoffs.map((h) =>
              h.id === handoffId
                ? { ...h, status: "acknowledged" as const, acknowledgedAt }
                : h
            )
          }
        })
      )
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "HandoffUpdated",
        reviewId,
        handoffId,
        status: "acknowledged"
      })
      return supervised
    })

  const reportAgentFix: ReviewOrchestratorShape["reportAgentFix"] = (input) =>
    Effect.gen(function*() {
      if (input.replyToCommentId !== undefined) {
        yield* replyToThread({
          reviewId: input.reviewId,
          commentId: input.replyToCommentId,
          body: input.report,
          author: input.agent,
          ...(input.replyIdempotencyKey !== undefined
            ? { idempotencyKey: input.replyIdempotencyKey }
            : {})
        })
      }
      yield* store.updateMeta(input.reviewId, (cur) =>
        Effect.succeed({
          ...cur,
          workflowState: "awaiting_re_review" as const,
          handoffs: cur.handoffs.map((h) =>
            h.id === input.handoffId
              ? {
                  ...h,
                  status: h.status === "delivered" ? ("acknowledged" as const) : h.status,
                  acknowledgedAt: h.acknowledgedAt ?? new Date().toISOString(),
                  agentReport: input.report
                }
              : h
          )
        })
      )
      return yield* refreshReview(input.reviewId)
    })

  const cancelHandoff: ReviewOrchestratorShape["cancelHandoff"] = (
    reviewId,
    handoffId
  ) =>
    Effect.gen(function*() {
      const updatedMeta = yield* store.updateMeta(reviewId, (cur) =>
        Effect.gen(function*() {
          const target = cur.handoffs.find((h) => h.id === handoffId)
          if (target === undefined) {
            return yield* Effect.fail(new Contracts.ReviewNotFoundError({
              identifier: handoffId,
              reason: `Handoff "${handoffId}" not found`
            }))
          }
          yield* assertHandoffTransition(target.status, "cancelled")
          return {
            ...cur,
            workflowState:
              cur.workflowState === "handoff_pending" || cur.workflowState === "agent_working"
                ? ("feedback_ready" as const)
                : cur.workflowState,
            handoffs: cur.handoffs.map((h) =>
              h.id === handoffId ? { ...h, status: "cancelled" as const } : h
            )
          }
        })
      )
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "HandoffUpdated",
        reviewId,
        handoffId,
        status: "cancelled"
      })
      return supervised
    })

  // ---------------------------------------------------------------------------
  // Nonblocking Exploratory Contexts (M5)
  // ---------------------------------------------------------------------------

  const openExploratoryContext: ReviewOrchestratorShape["openExploratoryContext"] = (
    input
  ) =>
    Effect.gen(function*() {
      const validatedCards = yield* Effect.try({
        try: () => decodeCards(input.initialCards ?? []),
        catch: (err) =>
          new Contracts.InvalidReviewFormatError({
            filePath: input.reviewId,
            reason: `Invalid declarative explanation cards: ${String(err)}`
          })
      })
      const id = `exp-${Crypto.randomBytes(4).toString("hex")}`
      const now = new Date().toISOString()
      const context: Contracts.ExploratoryContext = {
        id,
        reviewId: input.reviewId,
        anchor: input.anchor ?? null,
        threadId: input.threadId ?? null,
        title: input.title,
        question: input.question,
        status: "open",
        notes: [],
        cards: validatedCards,
        createdAt: now,
        updatedAt: now
      }
      // Opening an exploratory context NEVER modifies workflowState or instructs
      // the implementation agent!
      const updatedMeta = yield* store.updateMeta(input.reviewId, (cur) => {
        const nextThreadMeta = { ...cur.threadMeta }
        if (input.threadId != null) {
          const existing = nextThreadMeta[input.threadId] ?? {
            commentId: input.threadId,
            interactionKind: "exploratory" as const,
            blocking: false,
            authorKind: "human" as const,
            replyAuthorKinds: [],
            exploratoryContextIds: []
          }
          nextThreadMeta[input.threadId] = {
            ...existing,
            exploratoryContextIds: [...existing.exploratoryContextIds, id]
          }
        }
        return Effect.succeed({
          ...cur,
          threadMeta: nextThreadMeta,
          exploratoryContexts: [...cur.exploratoryContexts, context]
        })
      })
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "ExploratoryUpdated",
        reviewId: input.reviewId,
        contextId: id
      })
      return { review: supervised, context }
    })

  const appendExploratoryNote: ReviewOrchestratorShape["appendExploratoryNote"] = (
    input
  ) =>
    Effect.gen(function*() {
      const validatedCards = input.cards !== undefined
        ? yield* Effect.try({
            try: () => decodeCards(input.cards),
            catch: (err) =>
              new Contracts.InvalidReviewFormatError({
                filePath: input.reviewId,
                reason: `Invalid declarative explanation cards: ${String(err)}`
              })
          })
        : undefined
      const now = new Date().toISOString()
      const note: Contracts.ExploratoryNote = {
        id: `note-${Crypto.randomBytes(3).toString("hex")}`,
        author: input.author,
        at: now,
        body: input.body
      }
      const updatedMeta = yield* store.updateMeta(input.reviewId, (cur) => {
        const exists = cur.exploratoryContexts.some((c) => c.id === input.contextId)
        if (!exists) {
          return Effect.fail(new Contracts.ReviewNotFoundError({
            identifier: input.contextId,
            reason: `Exploratory context "${input.contextId}" not found`
          }))
        }
        return Effect.succeed({
          ...cur,
          exploratoryContexts: cur.exploratoryContexts.map((c) =>
            c.id === input.contextId
              ? {
                  ...c,
                  notes: [...c.notes, note],
                  cards: validatedCards !== undefined ? [...c.cards, ...validatedCards] : c.cards,
                  updatedAt: now
                }
              : c
          )
        })
      })
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "ExploratoryUpdated",
        reviewId: input.reviewId,
        contextId: input.contextId
      })
      return supervised
    })

  const concludeExploratoryContext: ReviewOrchestratorShape["concludeExploratoryContext"] = (
    input
  ) =>
    Effect.gen(function*() {
      const now = new Date().toISOString()
      const updatedMeta = yield* store.updateMeta(input.reviewId, (cur) => {
        const exists = cur.exploratoryContexts.some((c) => c.id === input.contextId)
        if (!exists) {
          return Effect.fail(new Contracts.ReviewNotFoundError({
            identifier: input.contextId,
            reason: `Exploratory context "${input.contextId}" not found`
          }))
        }
        return Effect.succeed({
          ...cur,
          exploratoryContexts: cur.exploratoryContexts.map((c) =>
            c.id === input.contextId
              ? { ...c, status: "concluded" as const, conclusion: input.conclusion, updatedAt: now }
              : c
          )
        })
      })
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      yield* publish({
        _tag: "ExploratoryUpdated",
        reviewId: input.reviewId,
        contextId: input.contextId
      })
      return supervised
    })

  const promoteExploratoryToComment: ReviewOrchestratorShape["promoteExploratoryToComment"] = (
    input
  ) =>
    Effect.gen(function*() {
      const cur = yield* requireMeta(input.reviewId)
      const ctx = cur.exploratoryContexts.find((c) => c.id === input.contextId)
      if (ctx === undefined) {
        return yield* Effect.fail(new Contracts.ReviewNotFoundError({
          identifier: input.contextId,
          reason: `Exploratory context "${input.contextId}" not found`
        }))
      }
      const body = input.bodyOverride ?? ctx.conclusion ?? ctx.question
      const added = yield* addThread({
        reviewId: input.reviewId,
        path: ctx.anchor?.path ?? null,
        lines: ctx.anchor !== null ? [ctx.anchor.startLine, ctx.anchor.endLine] : null,
        body,
        author: input.author,
        interactionKind: input.interactionKind,
        ...(input.blocking !== undefined ? { blocking: input.blocking } : {}),
        idempotencyKey: `promote:${ctx.id}`
      })
      const now = new Date().toISOString()
      const updatedMeta = yield* store.updateMeta(input.reviewId, (m) => {
        const tm = m.threadMeta[added.commentId]
        return Effect.succeed({
          ...m,
          ...(tm !== undefined
            ? {
                threadMeta: {
                  ...m.threadMeta,
                  [added.commentId]: {
                    ...tm,
                    exploratoryContextIds: Array.from(
                      new Set([...tm.exploratoryContextIds, ctx.id])
                    )
                  }
                }
              }
            : {}),
          exploratoryContexts: m.exploratoryContexts.map((c) =>
            c.id === ctx.id
              ? {
                  ...c,
                  status: "promoted" as const,
                  promotedCommentId: added.commentId,
                  updatedAt: now
                }
              : c
          )
        })
      })
      const supervised = yield* hydrate(updatedMeta)
      yield* upsertCacheItem(supervised)
      return { review: supervised, commentId: added.commentId }
    })

  // Load persisted reviews on service startup (Invariant 7: restart durability)
  yield* syncCache().pipe(Effect.catch(() => Effect.succeed([])))

  return {
    reviewsRef,
    events: Stream.fromPubSub(eventPubSub),
    listReviews,
    getReview,
    registerBranchReview,
    associateSession,
    refreshReview,
    refreshAll,
    setFileViewed,
    addThread,
    replyToThread,
    setThreadResolved,
    submitVerdict,
    deferReview,
    resumeReview,
    cancelReview,
    createAndDeliverHandoff,
    acknowledgeHandoff,
    reportAgentFix,
    cancelHandoff,
    openExploratoryContext,
    appendExploratoryNote,
    concludeExploratoryContext,
    promoteExploratoryToComment
  } satisfies ReviewOrchestratorShape
})

export const ReviewOrchestratorLive: Layer.Layer<
  ReviewOrchestrator,
  never,
  Ports.ReviewEngine | Ports.OrchestrationStore | Ports.AgentHandoffPort
> = Layer.effect(ReviewOrchestrator, makeReviewOrchestrator)
