/**
 * Versioned domain schemas, branded identifiers, state machines, and typed
 * errors for `review-workbench`.
 *
 * All untrusted external data (diff-review JSON, agent handoff replies, RPC
 * payloads, declarative explanation cards) is validated through these schemas.
 *
 * @since 0.1.0
 */
import * as Data from "effect/Data"
import * as Schema from "effect/Schema"

// -----------------------------------------------------------------------------
// Format Versions
// -----------------------------------------------------------------------------

export const DIFF_REVIEW_FORMAT = "diff-review/1" as const
export const ORCHESTRATION_META_FORMAT = "review-workbench-meta/1" as const
export const ORCHESTRATION_INDEX_FORMAT = "review-workbench-index/1" as const

// -----------------------------------------------------------------------------
// Core Domain Value Objects
// -----------------------------------------------------------------------------

export const ParticipantKind = Schema.Literals(["human", "agent"])
export type ParticipantKind = typeof ParticipantKind.Type

export const Participant = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  kind: ParticipantKind
})
export type Participant = typeof Participant.Type

export const RevisionKind = Schema.Literals(["commit", "branch", "worktree"])
export type RevisionKind = typeof RevisionKind.Type

export const RevisionRef = Schema.Struct({
  kind: RevisionKind,
  ref: Schema.String,
  commitSha: Schema.NullOr(Schema.String)
})
export type RevisionRef = typeof RevisionRef.Type

export const CodeAnchor = Schema.Struct({
  repositoryId: Schema.String,
  path: Schema.String,
  blobSha: Schema.NullOr(Schema.String),
  startLine: Schema.Number,
  endLine: Schema.Number
})
export type CodeAnchor = typeof CodeAnchor.Type

export const AnchorStatus = Schema.Literals([
  "current",
  "shifted",
  "outdated",
  "missing_blob",
  "missing_file"
])
export type AnchorStatus = typeof AnchorStatus.Type

export const ResolvedAnchor = Schema.Struct({
  original: CodeAnchor,
  status: AnchorStatus,
  mappedStartLine: Schema.NullOr(Schema.Number),
  mappedEndLine: Schema.NullOr(Schema.Number),
  currentBlobSha: Schema.NullOr(Schema.String),
  reason: Schema.optionalKey(Schema.String)
})
export type ResolvedAnchor = typeof ResolvedAnchor.Type

export const SessionRef = Schema.Struct({
  harness: Schema.String,
  sessionId: Schema.optionalKey(Schema.String),
  bufferName: Schema.optionalKey(Schema.String),
  worktreePath: Schema.String,
  branch: Schema.optionalKey(Schema.String)
})
export type SessionRef = typeof SessionRef.Type

export const InteractionKind = Schema.Literals([
  "change_request",
  "question",
  "suggestion",
  "exploratory"
])
export type InteractionKind = typeof InteractionKind.Type

export const VerdictState = Schema.Literals(["approved", "changes"])
export type VerdictState = typeof VerdictState.Type

export const ReviewTurn = Schema.Literals(["reviewer", "author", "merge"])
export type ReviewTurn = typeof ReviewTurn.Type

export const ReviewVerdict = Schema.Struct({
  state: VerdictState,
  headSha: Schema.String,
  by: Schema.String,
  at: Schema.String,
  isCurrent: Schema.Boolean
})
export type ReviewVerdict = typeof ReviewVerdict.Type

export const DiffFileEntry = Schema.Struct({
  path: Schema.String,
  status: Schema.String,
  oldPath: Schema.optionalKey(Schema.String),
  added: Schema.Number,
  removed: Schema.Number,
  blobSha: Schema.NullOr(Schema.String),
  viewed: Schema.Boolean,
  viewedBlobSha: Schema.optionalKey(Schema.String),
  viewedStale: Schema.Boolean
})
export type DiffFileEntry = typeof DiffFileEntry.Type

export const ReviewReply = Schema.Struct({
  author: Schema.String,
  at: Schema.String,
  body: Schema.String,
  authorKind: Schema.optionalKey(ParticipantKind)
})
export type ReviewReply = typeof ReviewReply.Type

export const ReviewThread = Schema.Struct({
  id: Schema.String,
  path: Schema.NullOr(Schema.String),
  lines: Schema.NullOr(Schema.Tuple([Schema.Number, Schema.Number])),
  blobSha: Schema.NullOr(Schema.String),
  anchor: Schema.NullOr(ResolvedAnchor),
  author: Schema.String,
  authorKind: ParticipantKind,
  at: Schema.String,
  body: Schema.String,
  replies: Schema.Array(ReviewReply),
  resolved: Schema.Boolean,
  interactionKind: InteractionKind,
  blocking: Schema.Boolean,
  exploratoryContextIds: Schema.Array(Schema.String)
})
export type ReviewThread = typeof ReviewThread.Type

export const ReviewSnapshot = Schema.Struct({
  reviewFilePath: Schema.String,
  revisionToken: Schema.String,
  format: Schema.Literal(DIFF_REVIEW_FORMAT),
  repositoryId: Schema.String,
  repoRoot: Schema.String,
  gitCommonDir: Schema.String,
  baseRef: Schema.String,
  baseSha: Schema.String,
  mergeBaseSha: Schema.String,
  headRef: Schema.NullOr(Schema.String),
  headSha: Schema.NullOr(Schema.String),
  isWorktreeReview: Schema.Boolean,
  files: Schema.Array(DiffFileEntry),
  threads: Schema.Array(ReviewThread),
  verdict: Schema.NullOr(ReviewVerdict),
  turn: ReviewTurn,
  viewedCount: Schema.Number,
  totalFiles: Schema.Number,
  unresolvedCount: Schema.Number,
  blockingUnresolvedCount: Schema.Number,
  staleAnchorCount: Schema.Number
})
export type ReviewSnapshot = typeof ReviewSnapshot.Type

// -----------------------------------------------------------------------------
// Separate State Machines: Workflow, Handoff, Exploratory
// -----------------------------------------------------------------------------

export const WorkflowState = Schema.Literals([
  "awaiting_review",
  "feedback_ready",
  "handoff_pending",
  "agent_working",
  "awaiting_re_review",
  "deferred",
  "complete",
  "cancelled"
])
export type WorkflowState = typeof WorkflowState.Type

export const HandoffStatus = Schema.Literals([
  "pending",
  "delivered",
  "acknowledged",
  "failed",
  "cancelled"
])
export type HandoffStatus = typeof HandoffStatus.Type

export const HandoffRecord = Schema.Struct({
  id: Schema.String,
  idempotencyKey: Schema.String,
  reviewId: Schema.String,
  headSha: Schema.String,
  targetSession: Schema.NullOr(SessionRef),
  status: HandoffStatus,
  createdAt: Schema.String,
  deliveredAt: Schema.optionalKey(Schema.String),
  acknowledgedAt: Schema.optionalKey(Schema.String),
  summary: Schema.String,
  threadIds: Schema.Array(Schema.String),
  error: Schema.optionalKey(Schema.String),
  agentReport: Schema.optionalKey(Schema.String)
})
export type HandoffRecord = typeof HandoffRecord.Type

/**
 * Trusted declarative card schema for nonblocking interactive explanations.
 * Contains data only — never executable code or arbitrary Elisp.
 */
export const DeclarativeCard = Schema.Struct({
  kind: Schema.Literals([
    "summary",
    "callout",
    "code_snippet",
    "checklist",
    "comparison"
  ]),
  title: Schema.String,
  body: Schema.optionalKey(Schema.String),
  language: Schema.optionalKey(Schema.String),
  items: Schema.optionalKey(Schema.Array(Schema.String)),
  leftLabel: Schema.optionalKey(Schema.String),
  left: Schema.optionalKey(Schema.String),
  rightLabel: Schema.optionalKey(Schema.String),
  right: Schema.optionalKey(Schema.String)
})
export type DeclarativeCard = typeof DeclarativeCard.Type

export const ExploratoryNote = Schema.Struct({
  id: Schema.String,
  author: Participant,
  at: Schema.String,
  body: Schema.String
})
export type ExploratoryNote = typeof ExploratoryNote.Type

export const ExploratoryStatus = Schema.Literals([
  "open",
  "concluded",
  "promoted",
  "dismissed"
])
export type ExploratoryStatus = typeof ExploratoryStatus.Type

export const ExploratoryContext = Schema.Struct({
  id: Schema.String,
  reviewId: Schema.String,
  anchor: Schema.NullOr(CodeAnchor),
  threadId: Schema.NullOr(Schema.String),
  title: Schema.String,
  question: Schema.String,
  status: ExploratoryStatus,
  notes: Schema.Array(ExploratoryNote),
  cards: Schema.Array(DeclarativeCard),
  conclusion: Schema.optionalKey(Schema.String),
  promotedCommentId: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String
})
export type ExploratoryContext = typeof ExploratoryContext.Type

// -----------------------------------------------------------------------------
// Durable Orchestration Metadata Store Schemas
// -----------------------------------------------------------------------------

export const ThreadMetadata = Schema.Struct({
  commentId: Schema.String,
  interactionKind: InteractionKind,
  blocking: Schema.Boolean,
  authorKind: ParticipantKind,
  replyAuthorKinds: Schema.optionalKey(Schema.Array(ParticipantKind)),
  exploratoryContextIds: Schema.Array(Schema.String)
})
export type ThreadMetadata = typeof ThreadMetadata.Type

export const ReviewOrchestrationMeta = Schema.Struct({
  format: Schema.Literal(ORCHESTRATION_META_FORMAT),
  version: Schema.Number,
  reviewId: Schema.String,
  title: Schema.String,
  reviewFilePath: Schema.String,
  repositoryId: Schema.String,
  repoRoot: Schema.String,
  gitCommonDir: Schema.String,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.String,
  sessionRef: Schema.NullOr(SessionRef),
  workflowState: WorkflowState,
  lastObservedHeadSha: Schema.NullOr(Schema.String),
  deferredReason: Schema.optionalKey(Schema.String),
  threadMeta: Schema.Record(Schema.String, ThreadMetadata),
  handoffs: Schema.Array(HandoffRecord),
  exploratoryContexts: Schema.Array(ExploratoryContext),
  idempotencyMap: Schema.Record(Schema.String, Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String
})
export type ReviewOrchestrationMeta = typeof ReviewOrchestrationMeta.Type

export const ReviewIndexEntry = Schema.Struct({
  reviewId: Schema.String,
  title: Schema.String,
  reviewFilePath: Schema.String,
  repoRoot: Schema.String,
  branch: Schema.NullOr(Schema.String),
  workflowState: WorkflowState,
  updatedAt: Schema.String
})
export type ReviewIndexEntry = typeof ReviewIndexEntry.Type

export const ReviewIndex = Schema.Struct({
  format: Schema.Literal(ORCHESTRATION_INDEX_FORMAT),
  version: Schema.Number,
  entries: Schema.Record(Schema.String, ReviewIndexEntry)
})
export type ReviewIndex = typeof ReviewIndex.Type

export const SupervisedReview = Schema.Struct({
  meta: ReviewOrchestrationMeta,
  snapshot: ReviewSnapshot,
  headMovedSinceLastObservation: Schema.Boolean,
  previousObservedHeadSha: Schema.NullOr(Schema.String)
})
export type SupervisedReview = typeof SupervisedReview.Type

export const AgentSessionInfo = Schema.Struct({
  harness: Schema.String,
  sessionId: Schema.NullOr(Schema.String),
  bufferName: Schema.String,
  cwd: Schema.String,
  status: Schema.Literals(["ready", "busy", "blocked", "unavailable"]),
  initialized: Schema.Boolean
})
export type AgentSessionInfo = typeof AgentSessionInfo.Type

// -----------------------------------------------------------------------------
// Review Events (Domain Event Stream)
// -----------------------------------------------------------------------------

export type ReviewDomainEvent =
  | { readonly _tag: "ReviewRegistered"; readonly reviewId: string }
  | { readonly _tag: "ReviewRefreshed"; readonly reviewId: string; readonly headSha: string | null; readonly headMoved: boolean }
  | { readonly _tag: "ThreadAdded"; readonly reviewId: string; readonly commentId: string }
  | { readonly _tag: "ThreadReplied"; readonly reviewId: string; readonly commentId: string }
  | { readonly _tag: "ThreadResolvedChanged"; readonly reviewId: string; readonly commentId: string; readonly resolved: boolean }
  | { readonly _tag: "FileViewedChanged"; readonly reviewId: string; readonly path: string; readonly viewed: boolean }
  | { readonly _tag: "VerdictSubmitted"; readonly reviewId: string; readonly state: VerdictState; readonly headSha: string }
  | { readonly _tag: "WorkflowChanged"; readonly reviewId: string; readonly from: WorkflowState; readonly to: WorkflowState }
  | { readonly _tag: "HandoffUpdated"; readonly reviewId: string; readonly handoffId: string; readonly status: HandoffStatus }
  | { readonly _tag: "ExploratoryUpdated"; readonly reviewId: string; readonly contextId: string }

// -----------------------------------------------------------------------------
// Typed Domain Errors
// -----------------------------------------------------------------------------

export class ReviewNotFoundError extends Data.TaggedError("ReviewNotFoundError")<{
  readonly identifier: string
  readonly reason: string
}> {}

export class InvalidReviewFormatError extends Data.TaggedError("InvalidReviewFormatError")<{
  readonly filePath: string
  readonly reason: string
}> {}

export class InvalidPathError extends Data.TaggedError("InvalidPathError")<{
  readonly path: string
  readonly reason: string
}> {}

export class GitCommandError extends Data.TaggedError("GitCommandError")<{
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly exitCode: number | null
  readonly stderr: string
}> {}

export class MissingGitObjectError extends Data.TaggedError("MissingGitObjectError")<{
  readonly ref: string
  readonly cwd: string
  readonly reason: string
}> {}

export class ReviewConflictError extends Data.TaggedError("ReviewConflictError")<{
  readonly target: string
  readonly expectedRevision: string
  readonly actualRevision: string
  readonly reason: string
}> {}

export class StaleRevisionError extends Data.TaggedError("StaleRevisionError")<{
  readonly expectedHeadSha: string
  readonly actualHeadSha: string | null
  readonly reason: string
}> {}

export class WorktreeVerdictError extends Data.TaggedError("WorktreeVerdictError")<{
  readonly reviewFilePath: string
  readonly reason: string
}> {}

export class UnauthorizedReviewActionError extends Data.TaggedError("UnauthorizedReviewActionError")<{
  readonly actor: Participant
  readonly action: string
  readonly reason: string
}> {}

export class LockTimeoutError extends Data.TaggedError("LockTimeoutError")<{
  readonly lockPath: string
  readonly timeoutMs: number
}> {}

export class AgentSessionUnavailableError extends Data.TaggedError("AgentSessionUnavailableError")<{
  readonly sessionRef: SessionRef | null
  readonly reason: string
}> {}

export class InvalidStateTransitionError extends Data.TaggedError("InvalidStateTransitionError")<{
  readonly machine: "workflow" | "handoff" | "exploratory"
  readonly from: string
  readonly to: string
  readonly reason: string
}> {}

export class HostRpcError extends Data.TaggedError("HostRpcError")<{
  readonly method: string
  readonly code: string
  readonly message: string
}> {}

export type ReviewEngineError =
  | ReviewNotFoundError
  | InvalidReviewFormatError
  | InvalidPathError
  | GitCommandError
  | MissingGitObjectError
  | ReviewConflictError
  | StaleRevisionError
  | WorktreeVerdictError
  | LockTimeoutError

export type ReviewDomainError =
  | ReviewEngineError
  | UnauthorizedReviewActionError
  | AgentSessionUnavailableError
  | InvalidStateTransitionError
  | HostRpcError

// -----------------------------------------------------------------------------
// Workflow Transition Rules (Pure)
// -----------------------------------------------------------------------------

const ALLOWED_WORKFLOW_TRANSITIONS: Readonly<Record<WorkflowState, ReadonlySet<WorkflowState>>> = {
  awaiting_review: new Set(["awaiting_review", "feedback_ready", "deferred", "complete", "cancelled"]),
  feedback_ready: new Set(["feedback_ready", "handoff_pending", "awaiting_review", "deferred", "complete", "cancelled"]),
  handoff_pending: new Set(["handoff_pending", "agent_working", "feedback_ready", "deferred", "cancelled"]),
  agent_working: new Set(["agent_working", "awaiting_re_review", "feedback_ready", "deferred", "cancelled"]),
  awaiting_re_review: new Set(["awaiting_re_review", "feedback_ready", "handoff_pending", "deferred", "complete", "cancelled"]),
  deferred: new Set(["deferred", "awaiting_review", "feedback_ready", "awaiting_re_review", "cancelled"]),
  complete: new Set(["complete", "awaiting_re_review", "awaiting_review"]),
  cancelled: new Set(["cancelled", "awaiting_review"])
}

export const isValidWorkflowTransition = (
  from: WorkflowState,
  to: WorkflowState
): boolean => ALLOWED_WORKFLOW_TRANSITIONS[from].has(to)

const ALLOWED_HANDOFF_TRANSITIONS: Readonly<Record<HandoffStatus, ReadonlySet<HandoffStatus>>> = {
  pending: new Set(["delivered", "failed", "cancelled"]),
  delivered: new Set(["acknowledged", "failed", "cancelled"]),
  acknowledged: new Set(["acknowledged"]),
  failed: new Set(["pending", "cancelled"]),
  cancelled: new Set(["cancelled"])
}

export const isValidHandoffTransition = (
  from: HandoffStatus,
  to: HandoffStatus
): boolean => ALLOWED_HANDOFF_TRANSITIONS[from].has(to)
