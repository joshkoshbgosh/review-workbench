/**
 * Effect UI Supervisory Surfaces for `review-workbench` (M3 & M5).
 *
 * Renders into dedicated Effect UI buffers (`*Review Workbench*`), NEVER
 * mutating native `diff-review` source buffers. Authoritative review state
 * lives exclusively in `ReviewOrchestrator` (`SubscriptionRef`) and flows into
 * the view via Effect subscriptions; mutations execute through typed
 * `Command.Service` services.
 *
 * Trusted human verdict controls (`Approve`, `Request Changes`) are visibly
 * separated from nonblocking exploratory explanation panels.
 *
 * @since 0.1.0
 */
import * as Command from "@effect/ui/Command"
import * as Subscription from "@effect/ui/Subscription"
import * as UiSchema from "@effect/ui/UiSchema"
import * as Emacs from "@effect/ui-emacs/Emacs"
import * as EmacsCommand from "@effect/ui-emacs/EmacsCommand"
import * as EmacsSubscription from "@effect/ui-emacs/EmacsSubscription"
import { Button, Checkbox, Toaster, ToastMessage } from "@effect/ui-emacs/kit"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import * as Contracts from "../Contracts.ts"
import * as Ports from "../Ports.ts"
import * as ReviewOrchestrator from "../ReviewOrchestrator.ts"

const DEFAULT_HUMAN_REVIEWER: Contracts.Participant = {
  id: "human:emacs-reviewer",
  displayName: process.env.USER || "Reviewer",
  kind: "human"
}

const formatError = (err: Contracts.ReviewDomainError): string => {
  switch (err._tag) {
    case "StaleRevisionError":
      return `Stale revision: ${err.reason}`
    case "ReviewConflictError":
      return `Conflict: ${err.reason}`
    case "WorktreeVerdictError":
      return err.reason
    case "UnauthorizedReviewActionError":
      return `Unauthorized: ${err.reason}`
    case "AgentSessionUnavailableError":
      return `Agent session unavailable: ${err.reason}`
    case "HostRpcError":
      return `Emacs host error (${err.method}): ${err.message}`
    case "MissingGitObjectError":
      return `Missing Git object (${err.ref}): ${err.reason}`
    case "GitCommandError":
      return `Git failed: ${err.stderr || err.args.join(" ")}`
    case "InvalidPathError":
      return `Invalid path (${err.path}): ${err.reason}`
    case "InvalidReviewFormatError":
      return `Invalid review JSON: ${err.reason}`
    case "ReviewNotFoundError":
      return `Not found: ${err.reason}`
    case "LockTimeoutError":
      return `Lock timeout: ${err.lockPath}`
    case "InvalidStateTransitionError":
      return `Invalid transition: ${err.reason}`
  }
}

const CommandOutcome = Schema.Struct({
  ok: Schema.Boolean,
  message: Schema.String
})
type CommandOutcome = typeof CommandOutcome.Type

const runDomain = <A>(
  effect: Effect.Effect<A, Contracts.ReviewDomainError>,
  successMessage: (a: A) => string
): Effect.Effect<CommandOutcome> =>
  effect.pipe(
    Effect.map((a): CommandOutcome => ({ ok: true, message: successMessage(a) })),
    Effect.catch((err) =>
      Effect.succeed<CommandOutcome>({ ok: false, message: formatError(err) })
    ),
    Effect.catchCause((cause) =>
      Effect.succeed<CommandOutcome>({ ok: false, message: Cause.pretty(cause) })
    )
  )

// -----------------------------------------------------------------------------
// Typed Domain & Navigation Commands
// -----------------------------------------------------------------------------

export class RefreshAllReviewsCmd extends Command.Service<RefreshAllReviewsCmd>()(
  "review-workbench/RefreshAllReviews",
  { args: {}, success: CommandOutcome }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => () =>
      runDomain(orch.refreshAll(), (list) => `Refreshed ${list.length} review(s)`)
    )
  )
}

export class ToggleViewedCmd extends Command.Service<ToggleViewedCmd>()(
  "review-workbench/ToggleViewed",
  {
    args: { reviewId: Schema.String, path: Schema.String, viewed: Schema.Boolean },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ path, reviewId, viewed }) =>
      runDomain(
        orch.setFileViewed(reviewId, path, viewed),
        () => `${viewed ? "Marked viewed" : "Unmarked viewed"}: ${path}`
      )
    )
  )
}

export class ToggleResolvedCmd extends Command.Service<ToggleResolvedCmd>()(
  "review-workbench/ToggleResolved",
  {
    args: { reviewId: Schema.String, commentId: Schema.String, resolved: Schema.Boolean },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ commentId, resolved, reviewId }) =>
      runDomain(
        orch.setThreadResolved(reviewId, commentId, resolved),
        () => `${resolved ? "Resolved" : "Reopened"} thread #${commentId}`
      )
    )
  )
}

export class AddThreadCmd extends Command.Service<AddThreadCmd>()(
  "review-workbench/AddThread",
  {
    args: {
      reviewId: Schema.String,
      path: Schema.NullOr(Schema.String),
      body: Schema.String,
      interactionKind: Contracts.InteractionKind
    },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => (args) =>
      runDomain(
        orch.addThread({
          reviewId: args.reviewId,
          path: args.path,
          lines: args.path !== null ? [1, 1] : null,
          body: args.body,
          author: DEFAULT_HUMAN_REVIEWER,
          interactionKind: args.interactionKind
        }),
        ({ commentId }) => `Added ${args.interactionKind} #${commentId}`
      )
    )
  )
}

export class ReplyThreadCmd extends Command.Service<ReplyThreadCmd>()(
  "review-workbench/ReplyThread",
  {
    args: { reviewId: Schema.String, commentId: Schema.String, body: Schema.String },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ body, commentId, reviewId }) =>
      runDomain(
        orch.replyToThread({
          reviewId,
          commentId,
          body,
          author: DEFAULT_HUMAN_REVIEWER
        }),
        () => `Replied to thread #${commentId}`
      )
    )
  )
}

export class SubmitVerdictCmd extends Command.Service<SubmitVerdictCmd>()(
  "review-workbench/SubmitVerdict",
  {
    args: {
      reviewId: Schema.String,
      state: Contracts.VerdictState,
      expectedHeadSha: Schema.String
    },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ expectedHeadSha, reviewId, state }) =>
      runDomain(
        orch.submitVerdict({
          reviewId,
          state,
          expectedHeadSha,
          actor: DEFAULT_HUMAN_REVIEWER
        }),
        () =>
          state === "approved"
            ? `Approved exact commit ${expectedHeadSha.slice(0, 7)} (no merge/push triggered)`
            : `Requested changes on ${expectedHeadSha.slice(0, 7)}`
      )
    )
  )
}

export class DeliverHandoffCmd extends Command.Service<DeliverHandoffCmd>()(
  "review-workbench/DeliverHandoff",
  {
    args: { reviewId: Schema.String, summary: Schema.String },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ reviewId, summary }) =>
      runDomain(
        orch.createAndDeliverHandoff({
          reviewId,
          summary,
          includeNonblocking: true
        }),
        ({ deduplicated, handoff }) =>
          deduplicated
            ? `Handoff ${handoff.id} already active (deduplicated)`
            : `Delivered handoff ${handoff.id} for ${handoff.headSha.slice(0, 7)}`
      )
    )
  )
}

export class DeferOrResumeCmd extends Command.Service<DeferOrResumeCmd>()(
  "review-workbench/DeferOrResume",
  {
    args: { reviewId: Schema.String, defer: Schema.Boolean, reason: Schema.optionalKey(Schema.String) },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ defer, reason, reviewId }) =>
      runDomain(
        defer ? orch.deferReview(reviewId, reason) : orch.resumeReview(reviewId),
        () => (defer ? "Deferred review" : "Resumed review")
      )
    )
  )
}

export class OpenExploratoryCmd extends Command.Service<OpenExploratoryCmd>()(
  "review-workbench/OpenExploratory",
  {
    args: { reviewId: Schema.String, title: Schema.String, question: Schema.String },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ question, reviewId, title }) =>
      runDomain(
        orch.openExploratoryContext({ reviewId, title, question }),
        ({ context }) => `Opened nonblocking tangent "${context.title}"`
      )
    )
  )
}

export class PromoteExploratoryCmd extends Command.Service<PromoteExploratoryCmd>()(
  "review-workbench/PromoteExploratory",
  {
    args: { reviewId: Schema.String, contextId: Schema.String },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    ReviewOrchestrator.ReviewOrchestrator.useSync((orch) => ({ contextId, reviewId }) =>
      runDomain(
        orch.promoteExploratoryToComment({
          reviewId,
          contextId,
          author: DEFAULT_HUMAN_REVIEWER,
          interactionKind: "suggestion",
          blocking: false
        }),
        ({ commentId }) => `Promoted tangent to formal comment #${commentId}`
      )
    )
  )
}

export class OpenNativeReviewCmd extends Command.Service<OpenNativeReviewCmd>()(
  "review-workbench/OpenNativeReview",
  { args: { reviewFilePath: Schema.String }, success: CommandOutcome }
) {
  static readonly layer = this.toLayer(
    Ports.HostNavigator.useSync((nav) => ({ reviewFilePath }) =>
      runDomain(nav.openReview(reviewFilePath), () => `Opened native diff-review`)
    )
  )
}

export class OpenNativeAnchorCmd extends Command.Service<OpenNativeAnchorCmd>()(
  "review-workbench/OpenNativeAnchor",
  {
    args: {
      reviewFilePath: Schema.String,
      path: Schema.String,
      startLine: Schema.Number,
      endLine: Schema.optionalKey(Schema.Number),
      commentId: Schema.optionalKey(Schema.String)
    },
    success: CommandOutcome
  }
) {
  static readonly layer = this.toLayer(
    Ports.HostNavigator.useSync((nav) => (args) =>
      runDomain(
        nav.openAnchor(args),
        () => `Opened native buffer ${args.path}:${args.startLine}`
      )
    )
  )
}

export class OpenAgentBufferCmd extends Command.Service<OpenAgentBufferCmd>()(
  "review-workbench/OpenAgentBuffer",
  { args: { sessionRef: Contracts.SessionRef }, success: CommandOutcome }
) {
  static readonly layer = this.toLayer(
    Ports.HostNavigator.useSync((nav) => ({ sessionRef }) =>
      runDomain(nav.openAgentBuffer(sessionRef), () => `Switched to agent buffer`)
    )
  )
}

export const ReviewCommandsLayer = Layer.mergeAll(
  RefreshAllReviewsCmd.layer,
  ToggleViewedCmd.layer,
  ToggleResolvedCmd.layer,
  AddThreadCmd.layer,
  ReplyThreadCmd.layer,
  SubmitVerdictCmd.layer,
  DeliverHandoffCmd.layer,
  DeferOrResumeCmd.layer,
  OpenExploratoryCmd.layer,
  PromoteExploratoryCmd.layer,
  OpenNativeReviewCmd.layer,
  OpenNativeAnchorCmd.layer,
  OpenAgentBufferCmd.layer
)

// -----------------------------------------------------------------------------
// Supervisory UI Component
// -----------------------------------------------------------------------------

const ActiveTab = Schema.Literals(["inbox", "detail", "exploratory"])
type ActiveTab = typeof ActiveTab.Type

const WorkbenchMessage = UiSchema.TaggedEnum({
  ReviewsUpdated: { reviews: Schema.Array(Contracts.SupervisedReview) },
  SetTab: { tab: ActiveTab },
  SetFilter: { query: Schema.String },
  SelectReview: { reviewId: Schema.String, openDetail: Schema.Boolean },
  StepSelection: { delta: Schema.Number },
  TriggerRefresh: {},
  OpenNativeReview: { reviewFilePath: Schema.String },
  OpenNativeAnchor: {
    reviewFilePath: Schema.String,
    path: Schema.String,
    startLine: Schema.Number,
    commentId: Schema.optionalKey(Schema.String)
  },
  OpenAgentBuffer: { sessionRef: Contracts.SessionRef },
  ToggleViewed: { reviewId: Schema.String, path: Schema.String, viewed: Schema.Boolean },
  ToggleResolved: { reviewId: Schema.String, commentId: Schema.String, resolved: Schema.Boolean },
  RequestAddThread: { reviewId: Schema.String },
  PickedThreadKind: { reviewId: Schema.String, kind: Schema.Option(Schema.String) },
  SubmittedThreadBody: {
    reviewId: Schema.String,
    kind: Contracts.InteractionKind,
    body: Schema.Option(Schema.String)
  },
  RequestReply: { reviewId: Schema.String, commentId: Schema.String },
  SubmittedReply: { reviewId: Schema.String, commentId: Schema.String, body: Schema.Option(Schema.String) },
  RequestApprove: { reviewId: Schema.String, headSha: Schema.String },
  ConfirmedApprove: { reviewId: Schema.String, headSha: Schema.String, accepted: Schema.Option(Schema.Boolean) },
  RequestChanges: { reviewId: Schema.String, headSha: Schema.String },
  RequestHandoff: { reviewId: Schema.String },
  SubmittedHandoffSummary: { reviewId: Schema.String, summary: Schema.Option(Schema.String) },
  ToggleDefer: { reviewId: Schema.String, currentlyDeferred: Schema.Boolean },
  RequestNewExploratory: { reviewId: Schema.String },
  SubmittedExploratoryQuestion: { reviewId: Schema.String, question: Schema.Option(Schema.String) },
  PromoteExploratory: { reviewId: Schema.String, contextId: Schema.String },
  CommandCompleted: { outcome: CommandOutcome },
  QuitWorkbench: {}
})

const shortSha = (sha: string | null): string =>
  sha !== null ? sha.slice(0, 7) : "worktree"

const workflowFace = (state: Contracts.WorkflowState): string => {
  switch (state) {
    case "complete":
      return "success"
    case "awaiting_re_review":
    case "feedback_ready":
      return "warning"
    case "agent_working":
    case "handoff_pending":
      return "font-lock-keyword-face"
    case "deferred":
    case "cancelled":
      return "shadow"
    default:
      return "bold"
  }
}

const anchorBadge = (anchor: Contracts.ResolvedAnchor | null): string => {
  if (anchor === null) return "[review-wide]"
  switch (anchor.status) {
    case "current":
      return `${anchor.original.path}:${anchor.original.startLine}`
    case "shifted":
      return `${anchor.original.path}:${anchor.mappedStartLine} (shifted from ${anchor.original.startLine})`
    case "outdated":
      return `${anchor.original.path}:${anchor.original.startLine} [OUTDATED]`
    case "missing_blob":
      return `${anchor.original.path}:${anchor.original.startLine} [MISSING BLOB]`
    case "missing_file":
      return `${anchor.original.path}:${anchor.original.startLine} [MISSING FILE]`
  }
}

const ReviewWorkbenchInner = Emacs.component({
  name: "ReviewWorkbench",
  model: Schema.Struct({
    reviews: Schema.Array(Contracts.SupervisedReview),
    selectedReviewId: Schema.NullOr(Schema.String),
    activeTab: ActiveTab,
    filter: Schema.String,
    lastError: Schema.NullOr(Schema.String)
  }),
  message: WorkbenchMessage
}).make({
  init: () => ({
    reviews: [],
    selectedReviewId: null,
    activeTab: "inbox" as const,
    filter: "",
    lastError: null
  }),
  update: {
    ReviewsUpdated: ($, { reviews }) => {
      const stillExists =
        $.model.selectedReviewId !== null &&
        reviews.some((r) => r.meta.reviewId === $.model.selectedReviewId)
      const nextSelected = stillExists
        ? $.model.selectedReviewId
        : (reviews[0]?.meta.reviewId ?? null)
      return $.evolve({
        reviews: [...reviews],
        selectedReviewId: nextSelected
      })
    },
    SetTab: ($, { tab }) => $.evolve({ activeTab: tab }),
    SetFilter: ($, { query }) => $.evolve({ filter: query }),
    SelectReview: ($, { openDetail, reviewId }) =>
      $.evolve({
        selectedReviewId: reviewId,
        activeTab: openDetail ? ("detail" as const) : $.model.activeTab
      }),
    StepSelection: ($, { delta }) => {
      if ($.model.reviews.length === 0) return $.model
      const idx = $.model.reviews.findIndex(
        (r) => r.meta.reviewId === $.model.selectedReviewId
      )
      const nextIdx =
        idx < 0
          ? 0
          : (idx + delta + $.model.reviews.length) % $.model.reviews.length
      return $.evolve({
        selectedReviewId: $.model.reviews[nextIdx]!.meta.reviewId
      })
    },
    TriggerRefresh: ($) =>
      $.run(
        Command.map(RefreshAllReviewsCmd.make({}), (outcome) =>
          WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    OpenNativeReview: ($, { reviewFilePath }) =>
      $.run(
        Command.map(OpenNativeReviewCmd.make({ reviewFilePath }), (outcome) =>
          WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    OpenNativeAnchor: ($, { commentId, path, reviewFilePath, startLine }) =>
      $.run(
        Command.map(
          OpenNativeAnchorCmd.make({
            reviewFilePath,
            path,
            startLine,
            ...(commentId !== undefined ? { commentId } : {})
          }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    OpenAgentBuffer: ($, { sessionRef }) =>
      $.run(
        Command.map(OpenAgentBufferCmd.make({ sessionRef }), (outcome) =>
          WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    ToggleViewed: ($, { path, reviewId, viewed }) =>
      $.run(
        Command.map(ToggleViewedCmd.make({ reviewId, path, viewed }), (outcome) =>
          WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    ToggleResolved: ($, { commentId, resolved, reviewId }) =>
      $.run(
        Command.map(
          ToggleResolvedCmd.make({ reviewId, commentId, resolved }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    RequestAddThread: ($, { reviewId }) =>
      $.run(
        EmacsCommand.completingRead(
          {
            prompt: "Feedback kind: ",
            candidates: ["change_request", "question", "suggestion", "exploratory"],
            requireMatch: true
          },
          (kind) => WorkbenchMessage.PickedThreadKind({ reviewId, kind })
        )
      ),
    PickedThreadKind: ($, { kind, reviewId }) => {
      if (Option.isNone(kind)) return $.model
      const validKind = kind.value as Contracts.InteractionKind
      return $.run(
        EmacsCommand.readString(
          { prompt: `New ${validKind} comment: ` },
          (body) => WorkbenchMessage.SubmittedThreadBody({ reviewId, kind: validKind, body })
        )
      )
    },
    SubmittedThreadBody: ($, { body, kind, reviewId }) => {
      if (Option.isNone(body) || body.value.trim().length === 0) return $.model
      return $.run(
        Command.map(
          AddThreadCmd.make({
            reviewId,
            path: null,
            body: body.value.trim(),
            interactionKind: kind
          }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      )
    },
    RequestReply: ($, { commentId, reviewId }) =>
      $.run(
        EmacsCommand.readString({ prompt: `Reply to #${commentId}: ` }, (body) =>
          WorkbenchMessage.SubmittedReply({ reviewId, commentId, body })
        )
      ),
    SubmittedReply: ($, { body, commentId, reviewId }) => {
      if (Option.isNone(body) || body.value.trim().length === 0) return $.model
      return $.run(
        Command.map(
          ReplyThreadCmd.make({ reviewId, commentId, body: body.value.trim() }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      )
    },
    RequestApprove: ($, { headSha, reviewId }) =>
      $.run(
        EmacsCommand.yOrNP(
          { prompt: `Approve exact commit ${headSha.slice(0, 7)} (no automatic merge/push)? ` },
          (accepted) => WorkbenchMessage.ConfirmedApprove({ reviewId, headSha, accepted })
        )
      ),
    ConfirmedApprove: ($, { accepted, headSha, reviewId }) => {
      if (Option.isNone(accepted) || !accepted.value) return $.model
      return $.run(
        Command.map(
          SubmitVerdictCmd.make({ reviewId, state: "approved", expectedHeadSha: headSha }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      )
    },
    RequestChanges: ($, { headSha, reviewId }) =>
      $.run(
        Command.map(
          SubmitVerdictCmd.make({ reviewId, state: "changes", expectedHeadSha: headSha }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    RequestHandoff: ($, { reviewId }) =>
      $.run(
        EmacsCommand.readString(
          { prompt: "Handoff summary for agent: ", defaultValue: "Please address the review feedback." },
          (summary) => WorkbenchMessage.SubmittedHandoffSummary({ reviewId, summary })
        )
      ),
    SubmittedHandoffSummary: ($, { reviewId, summary }) => {
      if (Option.isNone(summary)) return $.model
      return $.run(
        Command.map(
          DeliverHandoffCmd.make({ reviewId, summary: summary.value }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      )
    },
    ToggleDefer: ($, { currentlyDeferred, reviewId }) =>
      $.run(
        Command.map(
          DeferOrResumeCmd.make({
            reviewId,
            defer: !currentlyDeferred,
            ...(currentlyDeferred ? {} : { reason: "Deferred from workbench" })
          }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    RequestNewExploratory: ($, { reviewId }) =>
      $.run(
        EmacsCommand.readString(
          { prompt: "Nonblocking exploratory question (does NOT instruct agent): " },
          (question) => WorkbenchMessage.SubmittedExploratoryQuestion({ reviewId, question })
        )
      ),
    SubmittedExploratoryQuestion: ($, { question, reviewId }) => {
      if (Option.isNone(question) || question.value.trim().length === 0) return $.model
      const q = question.value.trim()
      return $.run(
        Command.map(
          OpenExploratoryCmd.make({
            reviewId,
            title: q.slice(0, 40),
            question: q
          }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      )
    },
    PromoteExploratory: ($, { contextId, reviewId }) =>
      $.run(
        Command.map(
          PromoteExploratoryCmd.make({ reviewId, contextId }),
          (outcome) => WorkbenchMessage.CommandCompleted({ outcome })
        )
      ),
    CommandCompleted: ($, { outcome }) =>
      $.evolve({
        lastError: outcome.ok ? null : outcome.message
      }).send(
        Toaster,
        ToastMessage.Show({
          id: `cmd-${Date.now()}`,
          text: outcome.ok ? outcome.message : `Error: ${outcome.message}`
        })
      ),
    QuitWorkbench: ($) => $.run(EmacsCommand.quit())
  },
  subscriptions: ($) => {
    const selected = $.model.reviews.find(
      (r) => r.meta.reviewId === $.model.selectedReviewId
    )
    return [
      Subscription.make(
        "review-orchestrator-stream",
        Stream.unwrap(
          ReviewOrchestrator.ReviewOrchestrator.use((orch) =>
            Effect.succeed(
              SubscriptionRef.changes(orch.reviewsRef).pipe(
                Stream.map((reviews) => WorkbenchMessage.ReviewsUpdated({ reviews }))
              )
            )
          )
        )
      ),
      EmacsSubscription.shortcuts([
        { key: "g", message: WorkbenchMessage.TriggerRefresh() },
        { key: "n", message: WorkbenchMessage.StepSelection({ delta: 1 }) },
        { key: "p", message: WorkbenchMessage.StepSelection({ delta: -1 }) },
        { key: "1", message: WorkbenchMessage.SetTab({ tab: "inbox" }) },
        { key: "2", message: WorkbenchMessage.SetTab({ tab: "detail" }) },
        { key: "3", message: WorkbenchMessage.SetTab({ tab: "exploratory" }) },
        ...(selected !== undefined
          ? [
              {
                key: "o",
                message: WorkbenchMessage.OpenNativeReview({
                  reviewFilePath: selected.meta.reviewFilePath
                })
              }
            ]
          : []),
        { key: "q", message: WorkbenchMessage.QuitWorkbench() }
      ])
    ]
  },
  view: (h, model) => {
    const query = model.filter.trim().toLowerCase()
    const visibleReviews =
      query.length === 0
        ? model.reviews
        : model.reviews.filter(
            (r) =>
              r.meta.title.toLowerCase().includes(query) ||
              (r.meta.branch ?? "").toLowerCase().includes(query) ||
              r.meta.workflowState.toLowerCase().includes(query)
          )
    const selected =
      model.reviews.find((r) => r.meta.reviewId === model.selectedReviewId) ??
      visibleReviews[0] ??
      null

    const tabButton = (tab: ActiveTab, label: string) =>
      Button(h, { onPress: WorkbenchMessage.SetTab({ tab }) })
        .face(model.activeTab === tab ? "bold" : "shadow")
        .children(model.activeTab === tab ? `[${label}]` : ` ${label} `)

    return h.col.children(
      h.headerLine(
        h.b(" Review Workbench "),
        " ",
        tabButton("inbox", "1:Inbox"),
        " ",
        tabButton("detail", "2:Detail"),
        " ",
        tabButton("exploratory", "3:Exploratory"),
        h.spacer.align("right"),
        `${model.reviews.length} review(s) `
      ),
      model.lastError !== null &&
        h.row.face("error").children(`! ${model.lastError}`),
      h.row(
        "Filter: ",
        h.input
          .value(model.filter)
          .placeholder("filter by repo, branch, state...")
          .on("input", ({ value }) => WorkbenchMessage.SetFilter({ query: value })),
        "  ",
        Button(h, { onPress: WorkbenchMessage.TriggerRefresh() }).children("[Refresh (g)]")
      ),
      h.separator,
      model.activeTab === "inbox" &&
        h.col.children(
          h.heading.face("bold").children("Review Queue"),
          visibleReviews.length === 0
            ? h.row.face("shadow").children("(no reviews registered)")
            : visibleReviews.map((item) => {
                const isSelected = selected?.meta.reviewId === item.meta.reviewId
                const verdictTag =
                  item.snapshot.verdict === null
                    ? "no verdict"
                    : `${item.snapshot.verdict.state}${item.snapshot.verdict.isCurrent ? "" : " (STALE)"}`
                return h.row
                  .key(item.meta.reviewId)
                  .face(isSelected ? "highlight" : "default")
                  .keymap({
                    RET: WorkbenchMessage.SelectReview({
                      reviewId: item.meta.reviewId,
                      openDetail: true
                    }),
                    o: WorkbenchMessage.OpenNativeReview({
                      reviewFilePath: item.meta.reviewFilePath
                    }),
                    d: WorkbenchMessage.ToggleDefer({
                      reviewId: item.meta.reviewId,
                      currentlyDeferred: item.meta.workflowState === "deferred"
                    })
                  })
                  .children(
                    isSelected ? "> " : "  ",
                    Button(h, {
                      onPress: WorkbenchMessage.SelectReview({
                        reviewId: item.meta.reviewId,
                        openDetail: true
                      })
                    })
                      .face("bold")
                      .children(item.meta.title),
                    "  ",
                    h.badge.face(workflowFace(item.meta.workflowState)).children(
                      `[${item.meta.workflowState}]`
                    ),
                    "  ",
                    h.span.face("shadow").children(
                      `${item.meta.branch ?? "worktree"}@${shortSha(item.snapshot.headSha)}`
                    ),
                    "  ",
                    `viewed:${item.snapshot.viewedCount}/${item.snapshot.totalFiles}`,
                    "  ",
                    `open:${item.snapshot.unresolvedCount}`,
                    item.snapshot.staleAnchorCount > 0 &&
                      h.span.face("warning").children(` stale:${item.snapshot.staleAnchorCount}`),
                    "  ",
                    h.span.face("shadow").children(`verdict:${verdictTag}`)
                  )
              })
        ),
      model.activeTab === "detail" &&
        (selected === null
          ? h.row.face("shadow").children("Select a review from the Inbox first.")
          : h.col.children(
              h.row(
                h.b(selected.meta.title),
                "  ",
                h.badge.face(workflowFace(selected.meta.workflowState)).children(
                  `[${selected.meta.workflowState}]`
                ),
                "  ",
                `${selected.meta.branch ?? "worktree"} @ ${shortSha(selected.snapshot.headSha)} (base: ${selected.snapshot.baseRef})`
              ),
              h.row(
                Button(h, {
                  onPress: WorkbenchMessage.OpenNativeReview({
                    reviewFilePath: selected.meta.reviewFilePath
                  })
                }).children("[Open Native diff-review (o)]"),
                " ",
                selected.meta.sessionRef !== null &&
                  Button(h, {
                    onPress: WorkbenchMessage.OpenAgentBuffer({
                      sessionRef: selected.meta.sessionRef
                    })
                  }).children(`[Agent: ${selected.meta.sessionRef.harness}]`),
                " ",
                Button(h, {
                  onPress: WorkbenchMessage.ToggleDefer({
                    reviewId: selected.meta.reviewId,
                    currentlyDeferred: selected.meta.workflowState === "deferred"
                  })
                }).children(
                  selected.meta.workflowState === "deferred" ? "[Resume]" : "[Defer]"
                )
              ),
              h.separator,
              h.heading.face("bold").children(
                `Trusted Human Verdict & Handoff Controls (${shortSha(selected.snapshot.headSha)})`
              ),
              selected.snapshot.headSha !== null
                ? h.row(
                    Button(h, {
                      onPress: WorkbenchMessage.RequestApprove({
                        reviewId: selected.meta.reviewId,
                        headSha: selected.snapshot.headSha
                      })
                    })
                      .face("success")
                      .children(`[Approve ${shortSha(selected.snapshot.headSha)}]`),
                    " ",
                    Button(h, {
                      onPress: WorkbenchMessage.RequestChanges({
                        reviewId: selected.meta.reviewId,
                        headSha: selected.snapshot.headSha
                      })
                    })
                      .face("warning")
                      .children("[Request Changes]"),
                    " ",
                    Button(h, {
                      onPress: WorkbenchMessage.RequestHandoff({
                        reviewId: selected.meta.reviewId
                      })
                    }).children("[Deliver Handoff]"),
                    " ",
                    Button(h, {
                      onPress: WorkbenchMessage.RequestAddThread({
                        reviewId: selected.meta.reviewId
                      })
                    }).children("[+ Thread]")
                  )
                : h.row.face("warning").children(
                    "Uncommitted worktree review: commit changes before submitting a revision-bound verdict or handoff."
                  ),
              h.separator,
              h.heading.face("bold").children(
                `Files (${selected.snapshot.viewedCount}/${selected.snapshot.totalFiles} viewed)`
              ),
              selected.snapshot.files.map((f) =>
                h.row.key(f.path).children(
                  Checkbox(h, {
                    checked: f.viewed,
                    onToggle: WorkbenchMessage.ToggleViewed({
                      reviewId: selected.meta.reviewId,
                      path: f.path,
                      viewed: !f.viewed
                    })
                  }),
                  " ",
                  h.span.face("bold").children(f.status),
                  " ",
                  Button(h, {
                    onPress: WorkbenchMessage.OpenNativeAnchor({
                      reviewFilePath: selected.meta.reviewFilePath,
                      path: f.path,
                      startLine: 1
                    })
                  }).children(f.path),
                  " ",
                  h.span.face("shadow").children(`+${f.added}/-${f.removed}`),
                  f.viewedStale && h.span.face("warning").children(" [VIEWED STALE]")
                )
              ),
              h.separator,
              h.heading.face("bold").children(
                `Threads (${selected.snapshot.unresolvedCount} open, ${selected.snapshot.blockingUnresolvedCount} blocking)`
              ),
              selected.snapshot.threads.length === 0
                ? h.row.face("shadow").children("(no threads yet)")
                : selected.snapshot.threads.map((t) =>
                    h.col.key(t.id).indent(2).children(
                      h.row(
                        h.b(`#${t.id}`),
                        " ",
                        h.badge
                          .face(t.blocking ? "warning" : "shadow")
                          .children(`[${t.blocking ? "BLOCKING " : ""}${t.interactionKind}]`),
                        " ",
                        t.resolved ? h.span.face("success").children("[RESOLVED]") : "[OPEN]",
                        " ",
                        h.span.face("shadow").children(anchorBadge(t.anchor)),
                        " ",
                        t.path !== null &&
                          Button(h, {
                            onPress: WorkbenchMessage.OpenNativeAnchor({
                              reviewFilePath: selected.meta.reviewFilePath,
                              path: t.path,
                              startLine: t.anchor?.mappedStartLine ?? t.lines?.[0] ?? 1,
                              commentId: t.id
                            })
                          }).children("[Jump]"),
                        " ",
                        Button(h, {
                          onPress: WorkbenchMessage.RequestReply({
                            reviewId: selected.meta.reviewId,
                            commentId: t.id
                          })
                        }).children("[Reply]"),
                        " ",
                        Button(h, {
                          onPress: WorkbenchMessage.ToggleResolved({
                            reviewId: selected.meta.reviewId,
                            commentId: t.id,
                            resolved: !t.resolved
                          })
                        }).children(t.resolved ? "[Reopen]" : "[Resolve]")
                      ),
                      h.row.indent(4).children(`${t.author} (${t.authorKind}): ${t.body}`),
                      t.replies.map((r, idx) =>
                        h.row
                          .key(`${t.id}-r-${idx}`)
                          .indent(6)
                          .face("shadow")
                          .children(`-> ${r.author}: ${r.body}`)
                      )
                    )
                  ),
              h.separator,
              h.heading.face("bold").children(`Handoffs (${selected.meta.handoffs.length})`),
              selected.meta.handoffs.length === 0
                ? h.row.face("shadow").children("(no handoffs yet)")
                : selected.meta.handoffs.map((ho) =>
                    h.row.key(ho.id).children(
                      `${ho.id} [${ho.status}] @ ${ho.headSha.slice(0, 7)} — ${ho.summary}`,
                      ho.error !== undefined && h.span.face("error").children(` (${ho.error})`)
                    )
                  )
            )),
      model.activeTab === "exploratory" &&
        (selected === null
          ? h.row.face("shadow").children("Select a review from the Inbox first.")
          : h.col.children(
              h.row.face("shadow").children(
                "NONBLOCKING EXPLORATORY SURFACE — Tangents never instruct the implementation agent or change review verdicts."
              ),
              h.row(
                Button(h, {
                  onPress: WorkbenchMessage.RequestNewExploratory({
                    reviewId: selected.meta.reviewId
                  })
                }).children("[+ Open Nonblocking Tangent]")
              ),
              h.separator,
              selected.meta.exploratoryContexts.length === 0
                ? h.row.face("shadow").children("(no exploratory tangents)")
                : selected.meta.exploratoryContexts.map((ctx) =>
                    h.col.key(ctx.id).indent(2).children(
                      h.row(
                        h.b(ctx.title),
                        " ",
                        h.badge.face("shadow").children(`[${ctx.status}]`),
                        " ",
                        ctx.status !== "promoted" &&
                          Button(h, {
                            onPress: WorkbenchMessage.PromoteExploratory({
                              reviewId: selected.meta.reviewId,
                              contextId: ctx.id
                            })
                          }).children("[Promote to Formal Comment]")
                      ),
                      h.row.indent(4).children(`Q: ${ctx.question}`),
                      ctx.conclusion !== undefined &&
                        h.row.indent(4).face("success").children(`Conclusion: ${ctx.conclusion}`),
                      ctx.cards.map((card, idx) =>
                        h.col.key(`${ctx.id}-card-${idx}`).indent(4).children(
                          h.row.face("bold").children(`[${card.kind}] ${card.title}`),
                          card.body !== undefined &&
                            (card.kind === "code_snippet"
                              ? h.code.source(card.body).language(card.language ?? "text")
                              : h.row.indent(6).children(card.body))
                        )
                      )
                    )
                  )
            )),
      h.br,
      h.row.face("shadow").children(
        "Keys: 1/2/3 switch tab · n/p select · RET inspect · o open native diff-review · g refresh · q quit"
      )
    )
  }
})

export const ReviewWorkbenchApp = Emacs.component({
  name: "ReviewWorkbenchApp",
  model: Schema.Null,
  message: Schema.Never
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    Toaster(h, {
      props: { echoArea: true },
      view: (toaster) =>
        toaster.root(h.col).children(
          ReviewWorkbenchInner(h, {}),
          toaster.toasts.map((t) =>
            h.row.key(t.id).face("highlight").children(`• ${t.text}`)
          )
        )
    })
})
