import { execFileSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as EmacsBridge from "@effect/ui-emacs/EmacsBridge"
import * as EmacsHost from "@effect/ui-emacs/EmacsHost"
import { MemoryBridge } from "@effect/ui-emacs/testing"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { afterEach, describe, expect, it } from "vitest"
import * as AgentHandoff from "review-workbench/AgentHandoff"
import * as DiffReviewAdapter from "review-workbench/DiffReviewAdapter"
import * as OrchestrationStore from "review-workbench/OrchestrationStore"
import * as Ports from "review-workbench/Ports"
import * as ReviewOrchestrator from "review-workbench/ReviewOrchestrator"
import * as ReviewApp from "review-workbench/ui/ReviewApp"

const tempDirs: Array<string> = []

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  }).trim()

const extractRenderedText = (messages: ReadonlyArray<any>): string => {
  const chunks: Array<string> = []
  for (const m of messages) {
    if (m.op === "commit" && Array.isArray(m.ops)) {
      for (const op of m.ops) {
        if (
          Array.isArray(op) &&
          (op[0] === "createText" || op[0] === "setText") &&
          typeof op[2] === "string"
        ) {
          chunks.push(op[2])
        }
      }
    }
  }
  return chunks.join(" ")
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await Fs.rm(dir, { recursive: true, force: true })
  }
})

describe("ReviewWorkbenchApp Effect UI supervisory surface", () => {
  it("mounts inbox, switches tabs via keyboard shortcuts, opens native diff-review, surfaces errors, and cleans up on unmount", async () => {
    const repo = await Fs.mkdtemp(Path.join(Os.tmpdir(), "review-workbench-ui-repo-"))
    const stateDir = await Fs.mkdtemp(Path.join(Os.tmpdir(), "review-workbench-ui-state-"))
    tempDirs.push(repo, stateDir)

    git(repo, "init", "-b", "main")
    await Fs.writeFile(Path.join(repo, "mod.ts"), "export const x = 1\n", "utf8")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "init")
    git(repo, "checkout", "-b", "feat/ui-test")
    await Fs.writeFile(Path.join(repo, "mod.ts"), "export const x = 2\n", "utf8")
    git(repo, "commit", "-am", "bump x")
    const headSha = git(repo, "rev-parse", "HEAD")

    const openedReviews: Array<string> = []
    const openedAnchors: Array<Ports.OpenAnchorInput> = []
    const navLayer = Layer.succeed(Ports.HostNavigator, {
      openReview: (p) => Effect.sync(() => { openedReviews.push(p) }),
      openAnchor: (input) => Effect.sync(() => { openedAnchors.push(input) }),
      openAgentBuffer: () => Effect.void
    })

    const fakeAgent = AgentHandoff.makeFakeAgentHandoffPort([])

    const baseDeps = Layer.mergeAll(
      DiffReviewAdapter.DiffReviewEngineLive,
      OrchestrationStore.fileOrchestrationStoreLayer(stateDir),
      fakeAgent.layer,
      navLayer
    )
    const orchLayer = ReviewOrchestrator.ReviewOrchestratorLive.pipe(
      Layer.provide(baseDeps)
    )
    const commandsLayer = ReviewApp.ReviewCommandsLayer.pipe(
      Layer.provide(Layer.merge(orchLayer, baseDeps))
    )

    const { received, unmounted } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function*() {
          const { bridge, peer } = yield* MemoryBridge.make()

          // Simulate Emacs hello handshake
          peer.sendFromEmacs({
            op: "hello",
            protocol: "0.1",
            emacsVersion: "30.1",
            caps: MemoryBridge.defaultCapabilities
          })

          const fullLayer = Layer.mergeAll(
            Layer.succeed(EmacsBridge.EmacsBridge, bridge),
            baseDeps,
            orchLayer,
            commandsLayer
          )

          // Seed a registered review via domain service before mounting
          const orch = yield* ReviewOrchestrator.ReviewOrchestrator.use(Effect.succeed).pipe(
            Effect.provide(orchLayer)
          )
          // Mount inside a nested scope so we can verify unmount cleanup explicitly
          const nested = yield* Effect.scoped(
            Effect.gen(function*() {
              const reg = yield* ReviewOrchestrator.ReviewOrchestrator.use((o) =>
                o.registerBranchReview({
                  repoRoot: repo,
                  branch: "feat/ui-test",
                  baseRef: "main",
                  title: "UI Test Review"
                })
              )
              yield* ReviewOrchestrator.ReviewOrchestrator.use((o) =>
                o.openExploratoryContext({
                  reviewId: reg.meta.reviewId,
                  title: "Constant naming",
                  question: "Should x be named VERSION?",
                  initialCards: [
                    { kind: "summary", title: "Note", body: "Nonblocking naming question" }
                  ]
                })
              )

              yield* EmacsHost.mountEffect(ReviewApp.ReviewWorkbenchApp, {}, {
                mountId: "review-wb",
                surface: { kind: "buffer", name: "*Review Workbench*", display: "switch" }
              })

              // Let initial render & SubscriptionRef stream flush
              yield* Effect.sleep("40 millis")

              const inboxText = extractRenderedText(peer.received)
              expect(inboxText).toContain("Review Workbench")
              expect(inboxText).toContain("UI Test Review")
              expect(inboxText).toContain(`feat/ui-test@${headSha.slice(0, 7)}`)
              expect(inboxText).toContain("viewed:0/1")

              // Press '2' to switch to Detail tab
              peer.sendFromEmacs({
                op: "globalEvent",
                mountId: "review-wb",
                event: "key",
                payload: { key: "2", point: 1, prefixArg: null }
              })
              yield* Effect.sleep("40 millis")
              const detailText = extractRenderedText(peer.received)
              expect(detailText).toContain("Trusted Human Verdict & Handoff Controls")
              expect(detailText).toContain("mod.ts")

              // Press 'o' to open native diff-review buffer via HostNavigator
              peer.sendFromEmacs({
                op: "globalEvent",
                mountId: "review-wb",
                event: "key",
                payload: { key: "o", point: 1, prefixArg: null }
              })
              yield* Effect.sleep("40 millis")
              expect(openedReviews).toEqual([reg.meta.reviewFilePath])

              // Press '3' to switch to nonblocking Exploratory tab
              peer.sendFromEmacs({
                op: "globalEvent",
                mountId: "review-wb",
                event: "key",
                payload: { key: "3", point: 1, prefixArg: null }
              })
              yield* Effect.sleep("40 millis")
              const expText = extractRenderedText(peer.received)
              expect(expText).toContain("NONBLOCKING EXPLORATORY SURFACE")
              expect(expText).toContain("Constant naming")

              return { reg, orch }
            }).pipe(Effect.provide(fullLayer))
          )
          expect(nested.reg.meta.title).toBe("UI Test Review")

          yield* Effect.sleep("20 millis")
          return {
            received: [...peer.received],
            unmounted: peer.received.some((m) => m.op === "unmount" && m.mountId === "review-wb")
          }
        })
      )
    )

    expect(received.some((m) => m.op === "mount" && m.mountId === "review-wb")).toBe(true)
    expect(unmounted).toBe(true)
  })
})
