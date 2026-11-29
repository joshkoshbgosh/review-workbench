import { execFileSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import { afterEach, describe, expect, it } from "vitest"
import * as AgentHandoff from "review-workbench/AgentHandoff"
import * as Contracts from "review-workbench/Contracts"
import * as DiffReviewAdapter from "review-workbench/DiffReviewAdapter"
import * as OrchestrationStore from "review-workbench/OrchestrationStore"
import * as ReviewOrchestrator from "review-workbench/ReviewOrchestrator"

const tempDirs: Array<string> = []

const HUMAN: Contracts.Participant = {
  id: "user:josh",
  displayName: "Josh",
  kind: "human"
}

const AGENT: Contracts.Participant = {
  id: "agent:claude-1",
  displayName: "Claude",
  kind: "agent"
}

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Agent Dev",
      GIT_AUTHOR_EMAIL: "agent@example.com",
      GIT_COMMITTER_NAME: "Agent Dev",
      GIT_COMMITTER_EMAIL: "agent@example.com"
    }
  }).trim()

const makeFixture = async () => {
  const repo = await Fs.mkdtemp(Path.join(Os.tmpdir(), "review-workbench-orch-repo-"))
  const stateDir = await Fs.mkdtemp(Path.join(Os.tmpdir(), "review-workbench-orch-state-"))
  tempDirs.push(repo, stateDir)

  git(repo, "init", "-b", "main")
  await Fs.writeFile(
    Path.join(repo, "calc.ts"),
    [
      "export function divide(a: number, b: number): number {",
      "  return a / b",
      "}",
      ""
    ].join("\n"),
    "utf8"
  )
  await Fs.writeFile(Path.join(repo, "notes.md"), "# Notes\n", "utf8")
  git(repo, "add", ".")
  git(repo, "commit", "-m", "init")

  // Agent creates changes on dedicated branch
  git(repo, "checkout", "-b", "agent/safe-divide")
  await Fs.writeFile(
    Path.join(repo, "calc.ts"),
    [
      "export function divide(a: number, b: number): number {",
      "  if (b === 0) return 0",
      "  return a / b",
      "}",
      ""
    ].join("\n"),
    "utf8"
  )
  await Fs.writeFile(Path.join(repo, "notes.md"), "# Notes\nAdded zero check.\n", "utf8")
  git(repo, "commit", "-am", "handle divide by zero")
  const commit1 = git(repo, "rev-parse", "HEAD")

  return { repo, stateDir, commit1 }
}

const buildOrchestratorLayer = (
  stateDir: string,
  fakeAgent: AgentHandoff.FakeAgentHandle
) =>
  ReviewOrchestrator.ReviewOrchestratorLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        DiffReviewAdapter.DiffReviewEngineLive,
        OrchestrationStore.fileOrchestrationStoreLayer(stateDir),
        fakeAgent.layer
      )
    )
  )

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await Fs.rm(dir, { recursive: true, force: true })
  }
})

describe("ReviewOrchestrator full acceptance scenario & restart durability", () => {
  it("runs the full human-agent loop, invalidates on new commit, survives runtime restart, and approves exact commit", async () => {
    const { repo, stateDir, commit1 } = await makeFixture()
    const fakeAgent = AgentHandoff.makeFakeAgentHandoffPort([
      {
        harness: "claude-code",
        sessionId: "sess-42",
        bufferName: "*agent-shell:claude-safe-divide*",
        cwd: repo,
        status: "ready",
        initialized: true
      }
    ])

    const layer1 = buildOrchestratorLayer(stateDir, fakeAgent)

    const { reviewId, blockingCommentId, handoffId } = await Effect.runPromise(
      Effect.gen(function*() {
        const orch = yield* ReviewOrchestrator.ReviewOrchestrator

        // 1. Register branch review associated with agent session & worktree
        const reg = yield* orch.registerBranchReview({
          repoRoot: repo,
          branch: "agent/safe-divide",
          baseRef: "main",
          sessionRef: {
            harness: "claude-code",
            sessionId: "sess-42",
            bufferName: "*agent-shell:claude-safe-divide*",
            worktreePath: repo,
            branch: "agent/safe-divide"
          }
        })
        expect(reg.meta.workflowState).toBe("awaiting_review")
        expect(reg.snapshot.headSha).toBe(commit1)
        expect(reg.snapshot.totalFiles).toBe(2)

        // 2. Mark files viewed
        yield* orch.setFileViewed(reg.meta.reviewId, "calc.ts", true)
        const afterViewed = yield* orch.setFileViewed(reg.meta.reviewId, "notes.md", true)
        expect(afterViewed.snapshot.viewedCount).toBe(2)

        // 3. Add blocking change request and nonblocking question
        const blocking = yield* orch.addThread({
          reviewId: reg.meta.reviewId,
          path: "calc.ts",
          lines: [2, 2],
          body: "Throw RangeError instead of silently returning 0 on divide by zero.",
          author: HUMAN,
          interactionKind: "change_request",
          blocking: true,
          idempotencyKey: "req-1"
        })
        // Retried event with same idempotencyKey must NOT duplicate comment (Invariant 4)
        const blockingRetry = yield* orch.addThread({
          reviewId: reg.meta.reviewId,
          path: "calc.ts",
          lines: [2, 2],
          body: "Throw RangeError instead of silently returning 0 on divide by zero.",
          author: HUMAN,
          interactionKind: "change_request",
          blocking: true,
          idempotencyKey: "req-1"
        })
        expect(blockingRetry.deduplicated).toBe(true)
        expect(blockingRetry.commentId).toBe(blocking.commentId)

        const question = yield* orch.addThread({
          reviewId: reg.meta.reviewId,
          path: "notes.md",
          lines: [2, 2],
          body: "Should we mention the thrown error type in notes?",
          author: HUMAN,
          interactionKind: "question",
          blocking: false
        })
        expect(question.review.snapshot.unresolvedCount).toBe(2)
        expect(question.review.snapshot.blockingUnresolvedCount).toBe(1)

        // 4. Open nonblocking exploratory tangent without instructing implementation agent
        const exp = yield* orch.openExploratoryContext({
          reviewId: reg.meta.reviewId,
          title: "IEEE-754 vs RangeError",
          question: "Does any caller rely on divide(x, 0) returning 0?",
          anchor: {
            repositoryId: reg.snapshot.repositoryId,
            path: "calc.ts",
            blobSha: reg.snapshot.files.find((f) => f.path === "calc.ts")?.blobSha ?? null,
            startLine: 2,
            endLine: 2
          },
          initialCards: [
            {
              kind: "summary",
              title: "Call-site audit",
              body: "No existing call sites expect 0."
            }
          ]
        })
        expect(fakeAgent.deliveries.length).toBe(0)
        expect(exp.review.meta.exploratoryContexts.length).toBe(1)

        // 5. Human requests changes on commit1 and hands off to agent
        yield* orch.submitVerdict({
          reviewId: reg.meta.reviewId,
          state: "changes",
          expectedHeadSha: commit1,
          actor: HUMAN
        })
        const delivered = yield* orch.createAndDeliverHandoff({
          reviewId: reg.meta.reviewId,
          summary: "Please throw RangeError on division by zero.",
          includeNonblocking: true,
          idempotencyKey: "handoff-c1"
        })
        expect(delivered.deduplicated).toBe(false)
        expect(delivered.handoff.status).toBe("delivered")
        expect(fakeAgent.deliveries.length).toBe(1)
        expect(fakeAgent.deliveries[0]!.formattedMessage).toContain(commit1)
        expect(fakeAgent.deliveries[0]!.formattedMessage).toContain("BLOCKING CHANGE_REQUEST")
        expect(fakeAgent.deliveries[0]!.formattedMessage).toContain("NONBLOCKING QUESTION")

        // Duplicate handoff attempt with same idempotencyKey must NOT deliver twice (Invariant 4)
        const dupHandoff = yield* orch.createAndDeliverHandoff({
          reviewId: reg.meta.reviewId,
          summary: "Please throw RangeError on division by zero.",
          includeNonblocking: true,
          idempotencyKey: "handoff-c1"
        })
        expect(dupHandoff.deduplicated).toBe(true)
        expect(fakeAgent.deliveries.length).toBe(1)

        // 6. Agent acknowledges receipt (does NOT resolve threads or approve review)
        const acked = yield* orch.acknowledgeHandoff(reg.meta.reviewId, delivered.handoff.id)
        expect(acked.meta.workflowState).toBe("agent_working")
        expect(acked.snapshot.unresolvedCount).toBe(2)
        expect(acked.snapshot.verdict?.state).toBe("changes")

        return {
          reviewId: reg.meta.reviewId,
          blockingCommentId: blocking.commentId,
          handoffId: delivered.handoff.id
        }
      }).pipe(Effect.provide(layer1))
    )

    // 7. Agent commits a fix on the branch
    await Fs.writeFile(
      Path.join(repo, "calc.ts"),
      [
        "export function divide(a: number, b: number): number {",
        "  if (b === 0) throw new RangeError('Division by zero')",
        "  return a / b",
        "}",
        ""
      ].join("\n"),
      "utf8"
    )
    git(repo, "commit", "-am", "throw RangeError on divide by zero")
    const commit2 = git(repo, "rev-parse", "HEAD")

    // 8. Simulate full UI runtime / Emacs restart by constructing a brand new layer
    //    pointing at the same durable stateDir (Invariant 7)
    const layer2 = buildOrchestratorLayer(stateDir, fakeAgent)

    await Effect.runPromise(
      Effect.gen(function*() {
        const orch = yield* ReviewOrchestrator.ReviewOrchestrator

        // Persisted review & acknowledged handoff survived restart
        const loaded = yield* orch.listReviews()
        expect(loaded.length).toBe(1)
        expect(loaded[0]!.meta.reviewId).toBe(reviewId)
        expect(loaded[0]!.meta.handoffs[0]!.status).toBe("acknowledged")

        // Agent reports fix and replies to thread; system refreshes and returns review to queue
        const afterFix = yield* orch.reportAgentFix({
          reviewId,
          handoffId,
          report: "Updated divide() to throw RangeError in new commit.",
          agent: AGENT,
          replyToCommentId: blockingCommentId,
          replyIdempotencyKey: "fix-reply-1"
        })
        expect(afterFix.meta.workflowState).toBe("awaiting_re_review")
        expect(afterFix.snapshot.headSha).toBe(commit2)
        // Stale verdict invalidated
        expect(afterFix.snapshot.verdict?.isCurrent).toBe(false)
        // calc.ts viewed mark invalidated, notes.md viewed mark still valid!
        const calcFile = afterFix.snapshot.files.find((f) => f.path === "calc.ts")!
        const notesFile = afterFix.snapshot.files.find((f) => f.path === "notes.md")!
        expect(calcFile.viewed).toBe(false)
        expect(calcFile.viewedStale).toBe(true)
        expect(notesFile.viewed).toBe(true)
        // Edited line 2 anchor marked outdated, never silently relocated
        const t1 = afterFix.snapshot.threads.find((t) => t.id === blockingCommentId)!
        expect(t1.anchor?.status).toBe("outdated")
        expect(t1.replies.length).toBe(1)
        expect(t1.replies[0]!.authorKind).toBe("agent")

        // Invariant 6: Agent cannot impersonate human approval!
        const agentApproveExit = yield* Effect.exit(
          orch.submitVerdict({
            reviewId,
            state: "approved",
            expectedHeadSha: commit2,
            actor: AGENT
          })
        )
        expect(Exit.isFailure(agentApproveExit)).toBe(true)
        if (Exit.isFailure(agentApproveExit)) {
          expect(String(agentApproveExit.cause)).toContain("UnauthorizedReviewActionError")
        }

        // Human resolves thread and approves exact commit2
        yield* orch.setThreadResolved(reviewId, blockingCommentId, true)
        const approved = yield* orch.submitVerdict({
          reviewId,
          state: "approved",
          expectedHeadSha: commit2,
          actor: HUMAN
        })
        expect(approved.meta.workflowState).toBe("complete")
        expect(approved.snapshot.verdict?.state).toBe("approved")
        expect(approved.snapshot.verdict?.headSha).toBe(commit2)
        expect(approved.snapshot.verdict?.isCurrent).toBe(true)
      }).pipe(Effect.provide(layer2))
    )
  })

  it("handles session disappearance, deferral/resumption without active agent, exploratory promotion, and branch movement during review", async () => {
    const { repo, stateDir, commit1 } = await makeFixture()
    const fakeAgent = AgentHandoff.makeFakeAgentHandoffPort([])
    const layer = buildOrchestratorLayer(stateDir, fakeAgent)

    await Effect.runPromise(
      Effect.gen(function*() {
        const orch = yield* ReviewOrchestrator.ReviewOrchestrator

        // Manual review with NO agent session (must remain fully usable!)
        const reg = yield* orch.registerBranchReview({
          repoRoot: repo,
          branch: "agent/safe-divide",
          baseRef: "main",
          sessionRef: null
        })

        // Defer and resume independently of chat history
        const deferred = yield* orch.deferReview(reg.meta.reviewId, "Waiting for CI")
        expect(deferred.meta.workflowState).toBe("deferred")
        expect(deferred.meta.deferredReason).toBe("Waiting for CI")

        const resumed = yield* orch.resumeReview(reg.meta.reviewId)
        expect(resumed.meta.workflowState).toBe("awaiting_review")

        // Exploratory conclusion promoted into formal suggestion comment
        const { context } = yield* orch.openExploratoryContext({
          reviewId: reg.meta.reviewId,
          title: "Naming check",
          question: "Should divide be named safeDivide?",
          anchor: {
            repositoryId: reg.snapshot.repositoryId,
            path: "calc.ts",
            blobSha: reg.snapshot.files.find((f) => f.path === "calc.ts")?.blobSha ?? null,
            startLine: 1,
            endLine: 1
          }
        })
        yield* orch.concludeExploratoryContext({
          reviewId: reg.meta.reviewId,
          contextId: context.id,
          conclusion: "Recommend keeping divide() and throwing RangeError."
        })
        const promoted = yield* orch.promoteExploratoryToComment({
          reviewId: reg.meta.reviewId,
          contextId: context.id,
          author: HUMAN,
          interactionKind: "suggestion",
          blocking: false
        })
        expect(promoted.review.snapshot.threads.some((t) => t.id === promoted.commentId)).toBe(true)
        expect(
          promoted.review.meta.exploratoryContexts.find((c) => c.id === context.id)?.status
        ).toBe("promoted")

        // Bind to an agent session that then disappears before delivery
        yield* orch.associateSession(reg.meta.reviewId, {
          harness: "claude-code",
          sessionId: "gone-99",
          bufferName: "*dead-agent*",
          worktreePath: repo
        })
        fakeAgent.setMode({ kind: "unavailable", reason: "Agent buffer was killed" })

        const handoffExit = yield* Effect.exit(
          orch.createAndDeliverHandoff({
            reviewId: reg.meta.reviewId,
            summary: "Check suggestion",
            includeNonblocking: true
          })
        )
        expect(Exit.isFailure(handoffExit)).toBe(true)
        if (Exit.isFailure(handoffExit)) {
          expect(String(handoffExit.cause)).toContain("AgentSessionUnavailableError")
        }

        // Failed handoff is durably recorded and workflow safely returned to feedback_ready
        const afterFail = yield* orch.getReview(reg.meta.reviewId)
        expect(afterFail.meta.handoffs[0]?.status).toBe("failed")
        expect(afterFail.meta.handoffs[0]?.error).toContain("Agent buffer was killed")
        expect(afterFail.meta.workflowState).toBe("feedback_ready")

        // Branch movement during review: stale approval attempt fails cleanly
        yield* Effect.promise(() => Fs.appendFile(Path.join(repo, "notes.md"), "Extra commit\n", "utf8"))
        git(repo, "commit", "-am", "concurrent branch move")
        const staleExit = yield* Effect.exit(
          orch.submitVerdict({
            reviewId: reg.meta.reviewId,
            state: "approved",
            expectedHeadSha: commit1,
            actor: HUMAN
          })
        )
        expect(Exit.isFailure(staleExit)).toBe(true)
        if (Exit.isFailure(staleExit)) {
          expect(String(staleExit.cause)).toContain("StaleRevisionError")
        }
      }).pipe(Effect.provide(layer))
    )
  })
})

describe("Workflow & Handoff state machine invariants", () => {
  it("keeps state machines separate and validates every transition", () => {
    expect(Contracts.isValidWorkflowTransition("awaiting_review", "feedback_ready")).toBe(true)
    expect(Contracts.isValidWorkflowTransition("complete", "awaiting_re_review")).toBe(true)
    expect(Contracts.isValidWorkflowTransition("cancelled", "complete")).toBe(false)
    expect(Contracts.isValidHandoffTransition("pending", "delivered")).toBe(true)
    expect(Contracts.isValidHandoffTransition("delivered", "acknowledged")).toBe(true)
    expect(Contracts.isValidHandoffTransition("cancelled", "acknowledged")).toBe(false)
    expect(Contracts.isValidHandoffTransition("acknowledged", "failed")).toBe(false)
  })
})
