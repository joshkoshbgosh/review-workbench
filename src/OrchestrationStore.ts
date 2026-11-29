/**
 * File-backed durable `OrchestrationStore` implementation (ADR-001 & ADR-002).
 *
 * Stores orchestration-only metadata (`review-workbench-meta/1`) and cross-session
 * inbox index (`review-workbench-index/1`) in a configurable state directory using
 * advisory lockfiles, monotonic version numbers, Schema validation, and atomic
 * temp-file + fsync + rename persistence.
 *
 * Never duplicates canonical `diff-review/1` verdicts, viewed maps, or comment
 * bodies.
 *
 * @since 0.1.0
 */
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Contracts from "./Contracts.ts"
import * as FileLock from "./FileLock.ts"
import * as Ports from "./Ports.ts"

const decodeMeta = Schema.decodeUnknownSync(Contracts.ReviewOrchestrationMeta)
const decodeIndex = Schema.decodeUnknownSync(Contracts.ReviewIndex)

export const defaultStateDir = (): string => {
  if (process.env.REVIEW_WORKBENCH_STATE_DIR && process.env.REVIEW_WORKBENCH_STATE_DIR.length > 0) {
    return Path.resolve(process.env.REVIEW_WORKBENCH_STATE_DIR)
  }
  const xdgState = process.env.XDG_STATE_HOME
  if (xdgState && xdgState.length > 0) {
    return Path.join(xdgState, "review-workbench")
  }
  return Path.join(Os.homedir(), ".local", "state", "review-workbench")
}

const validateReviewId = (
  reviewId: string
): Effect.Effect<string, Contracts.InvalidPathError> => {
  if (!/^[a-zA-Z0-9._-]+$/.test(reviewId) || reviewId === "." || reviewId === "..") {
    return Effect.fail(new Contracts.InvalidPathError({
      path: reviewId,
      reason: `Invalid reviewId "${reviewId}": must match [a-zA-Z0-9._-]+`
    }))
  }
  return Effect.succeed(reviewId)
}

const toIndexEntry = (meta: Contracts.ReviewOrchestrationMeta): Contracts.ReviewIndexEntry => ({
  reviewId: meta.reviewId,
  title: meta.title,
  reviewFilePath: meta.reviewFilePath,
  repoRoot: meta.repoRoot,
  branch: meta.branch,
  workflowState: meta.workflowState,
  updatedAt: meta.updatedAt
})

export const makeFileOrchestrationStore = (
  stateDir: string = defaultStateDir()
): Ports.OrchestrationStoreShape => {
  const rootDir = Path.resolve(stateDir)
  const indexPath = Path.join(rootDir, "index.json")
  const reviewsDir = Path.join(rootDir, "reviews")
  const metaPathOf = (reviewId: string): string => Path.join(reviewsDir, `${reviewId}.json`)

  const readIndexUnsafe = (): Effect.Effect<Contracts.ReviewIndex, Contracts.InvalidReviewFormatError> =>
    Effect.tryPromise({
      try: async () => {
        try {
          const text = await Fs.readFile(indexPath, "utf8")
          return decodeIndex(JSON.parse(text))
        } catch (err: any) {
          if (err?.code === "ENOENT") {
            return {
              format: Contracts.ORCHESTRATION_INDEX_FORMAT,
              version: 0,
              entries: {}
            } satisfies Contracts.ReviewIndex
          }
          throw err
        }
      },
      catch: (err) =>
        new Contracts.InvalidReviewFormatError({
          filePath: indexPath,
          reason: `Failed to read orchestration index: ${String(err)}`
        })
    })

  const upsertIndexEntry = (
    entry: Contracts.ReviewIndexEntry
  ): Effect.Effect<void, Contracts.InvalidReviewFormatError | Contracts.LockTimeoutError> =>
    FileLock.withFileLock(
      indexPath,
      Effect.gen(function*() {
        const current = yield* readIndexUnsafe()
        const next: Contracts.ReviewIndex = {
          format: Contracts.ORCHESTRATION_INDEX_FORMAT,
          version: current.version + 1,
          entries: {
            ...current.entries,
            [entry.reviewId]: entry
          }
        }
        yield* Effect.tryPromise({
          try: () => FileLock.atomicWriteText(indexPath, `${JSON.stringify(next, null, 2)}\n`),
          catch: (err) =>
            new Contracts.InvalidReviewFormatError({
              filePath: indexPath,
              reason: `Failed to write orchestration index: ${String(err)}`
            })
        })
      })
    )

  const readMetaUnsafe = (
    filePath: string
  ): Effect.Effect<Contracts.ReviewOrchestrationMeta | null, Contracts.InvalidReviewFormatError> =>
    Effect.tryPromise({
      try: async () => {
        try {
          const text = await Fs.readFile(filePath, "utf8")
          return decodeMeta(JSON.parse(text))
        } catch (err: any) {
          if (err?.code === "ENOENT") return null
          throw err
        }
      },
      catch: (err) =>
        new Contracts.InvalidReviewFormatError({
          filePath,
          reason: `Failed to read orchestration metadata: ${String(err)}`
        })
    })

  const listIndex: Ports.OrchestrationStoreShape["listIndex"] = () =>
    readIndexUnsafe().pipe(
      Effect.map((idx) =>
        Object.values(idx.entries).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      )
    )

  const getMeta: Ports.OrchestrationStoreShape["getMeta"] = (reviewId) =>
    Effect.gen(function*() {
      const validId = yield* validateReviewId(reviewId)
      return yield* readMetaUnsafe(metaPathOf(validId))
    })

  const createMeta: Ports.OrchestrationStoreShape["createMeta"] = (meta) =>
    Effect.gen(function*() {
      const validId = yield* validateReviewId(meta.reviewId)
      const filePath = metaPathOf(validId)
      const persisted = yield* FileLock.withFileLock(
        filePath,
        Effect.gen(function*() {
          const existing = yield* readMetaUnsafe(filePath)
          if (existing !== null) {
            return yield* Effect.fail(new Contracts.ReviewConflictError({
              target: filePath,
              expectedRevision: "0",
              actualRevision: String(existing.version),
              reason: `Orchestration metadata already exists for review "${validId}"`
            }))
          }
          const validated = decodeMeta({
            ...meta,
            format: Contracts.ORCHESTRATION_META_FORMAT,
            version: 1
          })
          yield* Effect.tryPromise({
            try: () => FileLock.atomicWriteText(filePath, `${JSON.stringify(validated, null, 2)}\n`),
            catch: (err) =>
              new Contracts.InvalidReviewFormatError({
                filePath,
                reason: `Failed to persist orchestration metadata: ${String(err)}`
              })
          })
          return validated
        })
      )
      yield* upsertIndexEntry(toIndexEntry(persisted))
      return persisted
    })

  const updateMeta: Ports.OrchestrationStoreShape["updateMeta"] = (
    reviewId,
    updater
  ) =>
    Effect.gen(function*() {
      const validId = yield* validateReviewId(reviewId)
      const filePath = metaPathOf(validId)
      const persisted = yield* FileLock.withFileLock(
        filePath,
        Effect.gen(function*() {
          const current = yield* readMetaUnsafe(filePath)
          if (current === null) {
            return yield* Effect.fail(new Contracts.ReviewNotFoundError({
              identifier: validId,
              reason: `Review "${validId}" not found in orchestration store`
            }))
          }
          const updated = yield* updater(current)
          const next = decodeMeta({
            ...updated,
            format: Contracts.ORCHESTRATION_META_FORMAT,
            version: current.version + 1,
            updatedAt: new Date().toISOString()
          })
          yield* Effect.tryPromise({
            try: () => FileLock.atomicWriteText(filePath, `${JSON.stringify(next, null, 2)}\n`),
            catch: (err) =>
              new Contracts.InvalidReviewFormatError({
                filePath,
                reason: `Failed to persist orchestration metadata: ${String(err)}`
              })
          })
          return next
        })
      )
      yield* upsertIndexEntry(toIndexEntry(persisted))
      return persisted
    })

  return {
    listIndex,
    getMeta,
    createMeta,
    updateMeta
  }
}

export const fileOrchestrationStoreLayer = (
  stateDir?: string | undefined
): Layer.Layer<Ports.OrchestrationStore> =>
  Layer.succeed(Ports.OrchestrationStore, makeFileOrchestrationStore(stateDir))
