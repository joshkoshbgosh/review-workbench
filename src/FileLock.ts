/**
 * Advisory per-file lockfile, SHA-256 content fingerprinting, and atomic
 * temp-file + fsync + rename persistence primitives.
 *
 * Implements ADR-002 to eliminate partial JSON reads and serialize concurrent
 * writers within the supported writer model.
 *
 * @since 0.1.0
 */
import * as Crypto from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import * as Effect from "effect/Effect"
import * as Contracts from "./Contracts.ts"

export interface LockOptions {
  readonly timeoutMs?: number | undefined
  readonly retryMs?: number | undefined
  readonly staleMs?: number | undefined
}

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_RETRY_MS = 15
const DEFAULT_STALE_MS = 15_000

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Computes a deterministic SHA-256 revision token for raw UTF-8 text or bytes.
 */
export const sha256Hex = (content: string | Uint8Array): string =>
  Crypto.createHash("sha256").update(content).digest("hex")

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling temp file, `fsync`,
 * and POSIX `rename`. Creates parent directories if missing.
 */
export const atomicWriteText = async (
  filePath: string,
  content: string
): Promise<string> => {
  const dir = Path.dirname(filePath)
  await Fs.mkdir(dir, { recursive: true })
  const base = Path.basename(filePath)
  const rand = Crypto.randomBytes(6).toString("hex")
  const tmpPath = Path.join(dir, `.${base}.tmp.${process.pid}.${rand}`)
  let handle: Fs.FileHandle | undefined
  try {
    handle = await Fs.open(tmpPath, "w", 0o644)
    await handle.writeFile(content, "utf8")
    await handle.sync()
    await handle.close()
    handle = undefined
    await Fs.rename(tmpPath, filePath)
    return sha256Hex(content)
  } catch (err) {
    if (handle !== undefined) {
      await handle.close().catch(() => {})
    }
    await Fs.unlink(tmpPath).catch(() => {})
    throw err
  }
}

const tryReclaimStaleLock = async (
  lockPath: string,
  staleMs: number
): Promise<boolean> => {
  try {
    const stat = await Fs.stat(lockPath)
    if (Date.now() - stat.mtimeMs > staleMs) {
      await Fs.unlink(lockPath)
      return true
    }
  } catch {
    return false
  }
  return false
}

/**
 * Acquires `<targetPath>.lock` using `O_CREAT | O_EXCL` (`wx`), runs `effect`,
 * and always releases the lock even on failure or interruption.
 */
export const withFileLock = <A, E, R>(
  targetPath: string,
  effect: Effect.Effect<A, E, R>,
  options?: LockOptions | undefined
): Effect.Effect<A, E | Contracts.LockTimeoutError, R> => {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retryMs = options?.retryMs ?? DEFAULT_RETRY_MS
  const staleMs = options?.staleMs ?? DEFAULT_STALE_MS
  const lockPath = `${targetPath}.lock`

  const acquire = Effect.tryPromise({
    try: async () => {
      await Fs.mkdir(Path.dirname(lockPath), { recursive: true })
      const deadline = Date.now() + timeoutMs
      while (true) {
        try {
          const handle = await Fs.open(lockPath, "wx")
          try {
            await handle.writeFile(
              JSON.stringify({
                pid: process.pid,
                acquiredAt: new Date().toISOString()
              }) + "\n",
              "utf8"
            )
            await handle.sync()
          } finally {
            await handle.close()
          }
          return lockPath
        } catch (err: any) {
          if (err?.code !== "EEXIST") {
            throw err
          }
          await tryReclaimStaleLock(lockPath, staleMs)
          if (Date.now() >= deadline) {
            throw new Contracts.LockTimeoutError({ lockPath, timeoutMs })
          }
          const jitter = Math.floor(Math.random() * retryMs)
          await sleep(retryMs + jitter)
        }
      }
    },
    catch: (err) =>
      err instanceof Contracts.LockTimeoutError
        ? err
        : new Contracts.LockTimeoutError({ lockPath, timeoutMs })
  })

  const release = (path: string) =>
    Effect.promise(() => Fs.unlink(path).catch(() => {}))

  return Effect.acquireUseRelease(acquire, () => effect, release)
}
