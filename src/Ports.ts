/**
 * Typed port definitions (Effect Context.Service tags) decoupling the review
 * orchestration domain from `diff-review` persistence, `agent-shell`, and
 * Emacs UI / navigation implementations.
 *
 * @since 0.1.0
 */
import * as Context from "effect/Context"
import type * as Effect from "effect/Effect"
import type * as Contracts from "./Contracts.ts"

// -----------------------------------------------------------------------------
// Review Engine Port (backed by Git + diff-review/1 JSON)
// -----------------------------------------------------------------------------

export interface OpenBranchReviewInput {
  readonly repoRoot: string
  readonly branch: string
  readonly baseRef?: string | undefined
  readonly reviewFilePath?: string | undefined
}

export interface ReadSnapshotOptions {
  readonly threadMeta?: Readonly<Record<string, Contracts.ThreadMetadata>> | undefined
}

export interface AddCommentInput {
  readonly reviewFilePath: string
  readonly path: string | null
  readonly lines: readonly [number, number] | null
  readonly body: string
  readonly author: string
  readonly blobSha?: string | null | undefined
  readonly commentId?: string | undefined
  readonly expectedRevision?: string | undefined
  readonly conflictPolicy?: "merge" | "fail" | undefined
}

export interface AddCommentResult {
  readonly commentId: string
  readonly revisionToken: string
  readonly blobSha: string | null
}

export interface ReplyCommentInput {
  readonly reviewFilePath: string
  readonly commentId: string
  readonly body: string
  readonly author: string
  readonly expectedRevision?: string | undefined
  readonly conflictPolicy?: "merge" | "fail" | undefined
}

export interface SetResolvedInput {
  readonly reviewFilePath: string
  readonly commentId: string
  readonly resolved: boolean
  readonly expectedRevision?: string | undefined
  readonly conflictPolicy?: "merge" | "fail" | undefined
}

export interface SetViewedInput {
  readonly reviewFilePath: string
  readonly path: string
  readonly viewed: boolean
  readonly expectedBlobSha?: string | undefined
  readonly expectedRevision?: string | undefined
  readonly conflictPolicy?: "merge" | "fail" | undefined
}

export interface SubmitVerdictInput {
  readonly reviewFilePath: string
  readonly state: Contracts.VerdictState
  readonly expectedHeadSha: string
  readonly by: string
  readonly expectedRevision?: string | undefined
}

export interface ReviewEngineShape {
  readonly branchReviewPath: (
    repoRoot: string,
    branch: string
  ) => Effect.Effect<string, Contracts.ReviewEngineError>

  readonly openOrCreateBranchReview: (
    input: OpenBranchReviewInput
  ) => Effect.Effect<Contracts.ReviewSnapshot, Contracts.ReviewEngineError>

  readonly readSnapshot: (
    reviewFilePath: string,
    options?: ReadSnapshotOptions | undefined
  ) => Effect.Effect<Contracts.ReviewSnapshot, Contracts.ReviewEngineError>

  readonly addComment: (
    input: AddCommentInput
  ) => Effect.Effect<AddCommentResult, Contracts.ReviewEngineError>

  readonly replyComment: (
    input: ReplyCommentInput
  ) => Effect.Effect<{ readonly revisionToken: string; readonly replyIndex: number }, Contracts.ReviewEngineError>

  readonly setResolved: (
    input: SetResolvedInput
  ) => Effect.Effect<{ readonly revisionToken: string }, Contracts.ReviewEngineError>

  readonly setViewed: (
    input: SetViewedInput
  ) => Effect.Effect<{ readonly revisionToken: string; readonly blobSha: string | null }, Contracts.ReviewEngineError>

  readonly submitVerdict: (
    input: SubmitVerdictInput
  ) => Effect.Effect<{ readonly revisionToken: string; readonly verdict: Contracts.ReviewVerdict }, Contracts.ReviewEngineError>
}

export class ReviewEngine extends Context.Service<
  ReviewEngine,
  ReviewEngineShape
>()("review-workbench/ReviewEngine") {}

// -----------------------------------------------------------------------------
// Durable Orchestration Metadata Store Port
// -----------------------------------------------------------------------------

export interface OrchestrationStoreShape {
  readonly listIndex: () => Effect.Effect<ReadonlyArray<Contracts.ReviewIndexEntry>, Contracts.ReviewEngineError>

  readonly getMeta: (
    reviewId: string
  ) => Effect.Effect<Contracts.ReviewOrchestrationMeta | null, Contracts.ReviewEngineError>

  readonly createMeta: (
    meta: Contracts.ReviewOrchestrationMeta
  ) => Effect.Effect<Contracts.ReviewOrchestrationMeta, Contracts.ReviewEngineError>

  readonly updateMeta: (
    reviewId: string,
    updater: (current: Contracts.ReviewOrchestrationMeta) => Effect.Effect<Contracts.ReviewOrchestrationMeta, Contracts.ReviewDomainError>
  ) => Effect.Effect<Contracts.ReviewOrchestrationMeta, Contracts.ReviewDomainError>
}

export class OrchestrationStore extends Context.Service<
  OrchestrationStore,
  OrchestrationStoreShape
>()("review-workbench/OrchestrationStore") {}

// -----------------------------------------------------------------------------
// Agent Handoff Port (backed by agent-shell RPC or deterministic fake)
// -----------------------------------------------------------------------------

export interface DeliverHandoffPayload {
  readonly handoffId: string
  readonly idempotencyKey: string
  readonly reviewId: string
  readonly reviewFilePath: string
  readonly headSha: string
  readonly branch: string | null
  readonly sessionRef: Contracts.SessionRef
  readonly formattedMessage: string
  readonly threads: ReadonlyArray<Contracts.ReviewThread>
}

export interface DeliverHandoffReceipt {
  readonly deliveredAt: string
  readonly transport: string
  readonly queued: boolean
  readonly sessionId: string | null
  readonly bufferName: string | null
}

export interface AgentHandoffPortShape {
  readonly listSessions: (
    cwd?: string | undefined
  ) => Effect.Effect<ReadonlyArray<Contracts.AgentSessionInfo>, Contracts.ReviewDomainError>

  readonly deliverHandoff: (
    payload: DeliverHandoffPayload
  ) => Effect.Effect<DeliverHandoffReceipt, Contracts.AgentSessionUnavailableError | Contracts.HostRpcError>
}

export class AgentHandoffPort extends Context.Service<
  AgentHandoffPort,
  AgentHandoffPortShape
>()("review-workbench/AgentHandoffPort") {}

// -----------------------------------------------------------------------------
// Native Host Navigation Port (opens native Emacs diff-review & agent buffers)
// -----------------------------------------------------------------------------

export interface OpenAnchorInput {
  readonly reviewFilePath: string
  readonly path: string
  readonly startLine: number
  readonly endLine?: number | undefined
  readonly commentId?: string | undefined
}

export interface HostNavigatorShape {
  readonly openReview: (
    reviewFilePath: string
  ) => Effect.Effect<void, Contracts.HostRpcError>

  readonly openAnchor: (
    input: OpenAnchorInput
  ) => Effect.Effect<void, Contracts.HostRpcError>

  readonly openAgentBuffer: (
    sessionRef: Contracts.SessionRef
  ) => Effect.Effect<void, Contracts.HostRpcError | Contracts.AgentSessionUnavailableError>
}

export class HostNavigator extends Context.Service<
  HostNavigator,
  HostNavigatorShape
>()("review-workbench/HostNavigator") {}
