/**
 * Runnable `review-workbench` host entrypoint supporting both:
 * - Shared Unix-socket daemon mode (`--daemon` or default): serves multiple
 *   Emacs clients and shares durable review state across buffers.
 * - Subprocess stdio mode (`--stdio`): spawned directly by `review-workbench.el`
 *   via `effect-ui-start-process`.
 *
 * @since 0.1.0
 */
import * as EmacsBridge from "@effect/ui-emacs/EmacsBridge"
import * as EmacsDaemon from "@effect/ui-emacs/EmacsDaemon"
import * as EmacsHost from "@effect/ui-emacs/EmacsHost"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as AgentHandoff from "./AgentHandoff.ts"
import * as DiffReviewAdapter from "./DiffReviewAdapter.ts"
import * as OrchestrationStore from "./OrchestrationStore.ts"
import * as Ports from "./Ports.ts"
import * as ReviewOrchestrator from "./ReviewOrchestrator.ts"
import * as ReviewApp from "./ui/ReviewApp.ts"

const makeBridgeRpcCaller = (
  bridge: EmacsBridge.EmacsBridgeShape,
  mountId: string
): AgentHandoff.EmacsRpcCaller => ({
  call: (method, args) =>
    bridge.call(mountId, method, args).pipe(
      Effect.mapError((err) => ({ code: err.code, message: err.message }))
    )
})

const mountForBridge = (
  bridge: EmacsBridge.EmacsBridgeShape,
  stateDir?: string | undefined
) =>
  Effect.gen(function*() {
    const mountId = "review-workbench"
    const rpc = makeBridgeRpcCaller(bridge, mountId)
    const baseDeps = Layer.mergeAll(
      DiffReviewAdapter.DiffReviewEngineLive,
      OrchestrationStore.fileOrchestrationStoreLayer(stateDir),
      Layer.succeed(Ports.AgentHandoffPort, AgentHandoff.makeEmacsAgentHandoffPort(rpc)),
      Layer.succeed(Ports.HostNavigator, AgentHandoff.makeEmacsHostNavigator(rpc))
    )
    const orchLayer = ReviewOrchestrator.ReviewOrchestratorLive.pipe(
      Layer.provide(baseDeps)
    )
    const commandsLayer = ReviewApp.ReviewCommandsLayer.pipe(
      Layer.provide(Layer.merge(orchLayer, baseDeps))
    )
    const fullLayer = Layer.mergeAll(
      Layer.succeed(EmacsBridge.EmacsBridge, bridge),
      baseDeps,
      orchLayer,
      commandsLayer
    )

    yield* EmacsHost.mountEffect(ReviewApp.ReviewWorkbenchApp, {}, {
      mountId,
      surface: { kind: "buffer", name: "*Review Workbench*", display: "switch" }
    }).pipe(Effect.provide(fullLayer))

    yield* Effect.never
  })

export const runStdio = (stateDir?: string | undefined): Effect.Effect<void, unknown> =>
  Effect.scoped(
    Effect.gen(function*() {
      const bridge = yield* EmacsBridge.EmacsBridge
      yield* mountForBridge(bridge, stateDir)
    }).pipe(
      Effect.provide(EmacsBridge.stdioLayer({ serverName: "review-workbench" }))
    )
  )

export const runDaemon = (options?: {
  readonly socketPath?: string | undefined
  readonly stateDir?: string | undefined
}): Effect.Effect<void, unknown> =>
  Effect.scoped(
    Effect.gen(function*() {
      const listener = yield* EmacsDaemon.listen({
        ...(options?.socketPath !== undefined ? { socketPath: options.socketPath } : {}),
        serverName: "review-workbench-daemon"
      })
      console.error(`review-workbench daemon listening on ${listener.socketPath}`)
      yield* listener.serve((bridge) => mountForBridge(bridge, options?.stateDir))
    })
  )

// Direct CLI execution guard
const isMain =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("/Daemon.ts") || process.argv[1].endsWith("/Daemon.js"))

if (isMain) {
  const args = process.argv.slice(2)
  const useStdio = args.includes("--stdio")
  const stateIdx = args.indexOf("--state-dir")
  const stateDir = stateIdx >= 0 ? args[stateIdx + 1] : undefined
  const sockIdx = args.indexOf("--socket")
  const socketPath = sockIdx >= 0 ? args[sockIdx + 1] : undefined

  const program = useStdio
    ? runStdio(stateDir)
    : runDaemon({ socketPath, stateDir })
  void Effect.runPromise(program)
}
