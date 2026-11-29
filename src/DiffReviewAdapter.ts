/**
 * Git + `diff-review/1` ReviewEngine adapter.
 *
 * Preserves 100% format compatibility with upstream `diff-review` (`49cba292`):
 * - Branch review files live at `<git-common-dir>/review/<branch>.json`
 * - Unknown JSON fields are preserved verbatim across reads and writes
 * - Unresolved threads omit `"resolved"` (matching `diff-review.el`'s `remhash`)
 * - Blob-to-blob line mapping replicates `diff-review--map-lines` semantics
 * - Stale anchors and missing Git blobs are surfaced explicitly, never silently
 *   relocated to unrelated code
 * - Verdicts are strictly commit-bound (`expectedHeadSha === resolvedHeadSha`)
 * - Every write uses lockfile + OCC + atomic temp-file + fsync + rename
 *
 * @since 0.1.0
 */
import { execFile } from "node:child_process"
import * as Crypto from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Contracts from "./Contracts.ts"
import * as FileLock from "./FileLock.ts"
import * as Ports from "./Ports.ts"

// -----------------------------------------------------------------------------
// Pure Helpers: Path Validation & Line Mapping (Matching diff-review--map-lines)
// -----------------------------------------------------------------------------

/**
 * Validates that `relPath` is a safe repo-relative path (no traversal, no NUL,
 * no leading slash, no `.git` escape).
 */
export const validateRepoRelativePath = (
  relPath: string
): Effect.Effect<string, Contracts.InvalidPathError> => {
  if (relPath.length === 0) {
    return Effect.fail(new Contracts.InvalidPathError({
      path: relPath,
      reason: "Path must not be empty"
    }))
  }
  if (relPath.includes("\0")) {
    return Effect.fail(new Contracts.InvalidPathError({
      path: relPath,
      reason: "Path contains NUL byte"
    }))
  }
  if (Path.isAbsolute(relPath) || relPath.startsWith("/") || relPath.startsWith("\\")) {
    return Effect.fail(new Contracts.InvalidPathError({
      path: relPath,
      reason: "Path must be repository-relative, not absolute"
    }))
  }
  const normalized = Path.posix.normalize(relPath.replaceAll("\\", "/"))
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized === ".git" ||
    normalized.startsWith(".git/")
  ) {
    return Effect.fail(new Contracts.InvalidPathError({
      path: relPath,
      reason: `Unsafe repository-relative path: ${relPath}`
    }))
  }
  return Effect.succeed(normalized)
}

export interface UnifiedDiffHunk {
  readonly oldStart: number
  readonly oldCount: number
  readonly newStart: number
  readonly newCount: number
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm

/**
 * Parses `git diff -U0` hunk headers into structured hunks.
 */
export const parseUnifiedDiffHunks = (
  diffOutput: string
): ReadonlyArray<UnifiedDiffHunk> => {
  const hunks: Array<UnifiedDiffHunk> = []
  HUNK_HEADER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = HUNK_HEADER_RE.exec(diffOutput)) !== null) {
    const oldStart = Number(match[1])
    const oldCount = match[2] !== undefined ? Number(match[2]) : 1
    const newStart = Number(match[3])
    const newCount = match[4] !== undefined ? Number(match[4]) : 1
    hunks.push({ oldStart, oldCount, newStart, newCount })
  }
  return hunks
}

export interface LineMapResult {
  readonly status: "current" | "shifted" | "outdated"
  readonly startLine: number | null
  readonly endLine: number | null
  readonly reason?: string | undefined
}

/**
 * Replicates `diff-review--map-lines` (`diff-review.el:661`) faithfully:
 * - Shifts `[first, last]` by net line delta for hunks strictly above `first`.
 * - Returns `outdated` (`null` mapped lines) when any hunk edits/deletes lines
 *   overlapping `[first, last]` or inserts strictly inside `[first, last]`.
 * - Never silently relocates an outdated anchor to unrelated lines.
 */
export const mapLinesThroughHunks = (
  hunks: ReadonlyArray<UnifiedDiffHunk>,
  first: number,
  last: number
): LineMapResult => {
  let delta = 0
  for (const { oldStart, oldCount, newCount } of hunks) {
    if (oldCount === 0) {
      // Pure insertion after `oldStart`.
      if (oldStart < first) {
        delta += newCount
      } else if (oldStart < last) {
        return {
          status: "outdated",
          startLine: null,
          endLine: null,
          reason: `Lines inserted inside anchored range [${first}, ${last}] after line ${oldStart}`
        }
      } else {
        // Insertion at or after `last` does not touch `[first, last]`.
        break
      }
    } else {
      const oldEnd = oldStart + oldCount - 1
      if (oldEnd < first) {
        delta += newCount - oldCount
      } else if (oldStart <= last) {
        return {
          status: "outdated",
          startLine: null,
          endLine: null,
          reason: `Anchored range [${first}, ${last}] overlapped by diff hunk [${oldStart}, ${oldEnd}]`
        }
      } else {
        break
      }
    }
  }
  const mappedStart = first + delta
  const mappedEnd = last + delta
  return {
    status: delta === 0 ? "current" : "shifted",
    startLine: mappedStart,
    endLine: mappedEnd
  }
}

// -----------------------------------------------------------------------------
// Git Subprocess Helpers
// -----------------------------------------------------------------------------

interface GitResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

const runGitRaw = (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin?: string | undefined
): Effect.Effect<GitResult, Contracts.GitCommandError> =>
  Effect.tryPromise({
    try: () =>
      new Promise<GitResult>((resolve, reject) => {
        const child = execFile(
          "git",
          args,
          { cwd, maxBuffer: 32 * 1024 * 1024, encoding: "utf8" },
          (err: any, stdout, stderr) => {
            if (err && typeof err.code !== "number") {
              reject(err)
              return
            }
            resolve({
              stdout: typeof stdout === "string" ? stdout : String(stdout),
              stderr: typeof stderr === "string" ? stderr : String(stderr),
              exitCode: typeof err?.code === "number" ? err.code : 0
            })
          }
        )
        if (stdin !== undefined && child.stdin) {
          child.stdin.write(stdin)
          child.stdin.end()
        }
      }),
    catch: (err) =>
      new Contracts.GitCommandError({
        args,
        cwd,
        exitCode: null,
        stderr: String(err)
      })
  })

const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
  stdin?: string | undefined
): Effect.Effect<string, Contracts.GitCommandError> =>
  runGitRaw(cwd, args, stdin).pipe(
    Effect.flatMap((res) =>
      res.exitCode === 0
        ? Effect.succeed(res.stdout)
        : Effect.fail(
            new Contracts.GitCommandError({
              args,
              cwd,
              exitCode: res.exitCode,
              stderr: res.stderr.trim()
            })
          )
    )
  )

const resolveGitDirs = (
  dir: string
): Effect.Effect<{ readonly repoRoot: string; readonly gitCommonDir: string }, Contracts.GitCommandError> =>
  Effect.gen(function*() {
    const toplevel = (yield* runGit(dir, ["rev-parse", "--show-toplevel"])).trim()
    const commonRaw = (yield* runGit(toplevel, ["rev-parse", "--git-common-dir"])).trim()
    const gitCommonDir = Path.resolve(toplevel, commonRaw)
    return { repoRoot: toplevel, gitCommonDir }
  })

const detectDefaultBase = (
  repoRoot: string
): Effect.Effect<string, Contracts.GitCommandError> =>
  Effect.gen(function*() {
    const originHead = yield* runGitRaw(repoRoot, [
      "symbolic-ref",
      "--quiet",
      "--short",
      "refs/remotes/origin/HEAD"
    ])
    if (originHead.exitCode === 0 && originHead.stdout.trim().length > 0) {
      return originHead.stdout.trim()
    }
    for (const candidate of ["main", "master"]) {
      const check = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", candidate])
      if (check.exitCode === 0) return candidate
    }
    return "HEAD"
  })

const gitObjectExists = (
  repoRoot: string,
  sha: string
): Effect.Effect<boolean, Contracts.GitCommandError> =>
  runGitRaw(repoRoot, ["cat-file", "-e", sha]).pipe(
    Effect.map((r) => r.exitCode === 0)
  )

// -----------------------------------------------------------------------------
// Raw `diff-review/1` JSON Representation (Unknown-Field Preserving)
// -----------------------------------------------------------------------------

interface RawDiffReviewReply extends Record<string, unknown> {
  author?: string
  at?: string
  body?: string
}

interface RawDiffReviewComment extends Record<string, unknown> {
  id?: string
  path?: string
  lines?: Array<number>
  blob?: string
  author?: string
  at?: string
  body?: string
  replies?: Array<RawDiffReviewReply>
  resolved?: boolean | null
}

interface RawDiffReviewVerdict extends Record<string, unknown> {
  state?: string
  head?: string
  by?: string
  at?: string
}

interface RawDiffReviewFile extends Record<string, unknown> {
  format?: string
  root?: string
  base?: string
  head?: string
  viewed?: Record<string, string>
  comments?: Array<RawDiffReviewComment>
  verdict?: RawDiffReviewVerdict
}

const readRawReviewFile = (
  reviewFilePath: string
): Effect.Effect<
  { readonly raw: RawDiffReviewFile; readonly revisionToken: string },
  Contracts.ReviewNotFoundError | Contracts.InvalidReviewFormatError
> =>
  Effect.tryPromise({
    try: () => Fs.readFile(reviewFilePath, "utf8"),
    catch: (err: any) =>
      err?.code === "ENOENT"
        ? new Contracts.ReviewNotFoundError({
            identifier: reviewFilePath,
            reason: `Review file does not exist: ${reviewFilePath}`
          })
        : new Contracts.InvalidReviewFormatError({
            filePath: reviewFilePath,
            reason: `Failed to read review file: ${String(err)}`
          })
  }).pipe(
    Effect.flatMap((text) =>
      Effect.try({
        try: () => {
          const parsed = JSON.parse(text) as unknown
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("Review JSON must be an object")
          }
          const raw = parsed as RawDiffReviewFile
          if (raw.format !== Contracts.DIFF_REVIEW_FORMAT) {
            throw new Error(
              `Unsupported review format: ${String(raw.format)} (expected ${Contracts.DIFF_REVIEW_FORMAT})`
            )
          }
          return { raw, revisionToken: FileLock.sha256Hex(text) }
        },
        catch: (err) =>
          new Contracts.InvalidReviewFormatError({
            filePath: reviewFilePath,
            reason: err instanceof Error ? err.message : String(err)
          })
      })
    )
  )

const serializeRawReviewFile = (raw: RawDiffReviewFile): string =>
  `${JSON.stringify(raw, null, 2)}\n`

const generateCommentId = (existing: ReadonlySet<string>): string => {
  for (let i = 0; i < 64; i++) {
    const id = Crypto.randomBytes(3).toString("hex")
    if (!existing.has(id)) return id
  }
  return Crypto.randomBytes(6).toString("hex")
}

// -----------------------------------------------------------------------------
// Git Diff & Blob Scanning (Matching diff-review--scan)
// -----------------------------------------------------------------------------

interface ScannedFile {
  readonly path: string
  readonly status: string
  readonly oldPath?: string | undefined
  readonly added: number
  readonly removed: number
  readonly blobSha: string | null
}

const parseNameStatusZ = (
  output: string
): ReadonlyArray<{ readonly status: string; readonly path: string; readonly oldPath?: string | undefined }> => {
  if (output.length === 0) return []
  const parts = output.split("\0")
  const out: Array<{ status: string; path: string; oldPath?: string | undefined }> = []
  let i = 0
  while (i < parts.length) {
    const statusRaw = parts[i]
    if (!statusRaw) {
      i++
      continue
    }
    const code = statusRaw[0] ?? "M"
    if (code === "R" || code === "C") {
      const oldPath = parts[i + 1]
      const newPath = parts[i + 2]
      if (oldPath !== undefined && newPath !== undefined) {
        out.push({ status: code, path: newPath, oldPath })
      }
      i += 3
    } else {
      const filePath = parts[i + 1]
      if (filePath !== undefined) {
        out.push({ status: code, path: filePath })
      }
      i += 2
    }
  }
  return out
}

const parseNumstatZ = (
  output: string
): ReadonlyMap<string, { readonly added: number; readonly removed: number }> => {
  const map = new Map<string, { added: number; removed: number }>()
  if (output.length === 0) return map
  const parts = output.split("\0")
  let i = 0
  while (i < parts.length) {
    const entry = parts[i]
    if (!entry) {
      i++
      continue
    }
    const tab1 = entry.indexOf("\t")
    const tab2 = entry.indexOf("\t", tab1 + 1)
    if (tab1 === -1 || tab2 === -1) {
      i++
      continue
    }
    const addedStr = entry.slice(0, tab1)
    const removedStr = entry.slice(tab1 + 1, tab2)
    const rest = entry.slice(tab2 + 1)
    const added = addedStr === "-" ? 0 : Number.parseInt(addedStr, 10) || 0
    const removed = removedStr === "-" ? 0 : Number.parseInt(removedStr, 10) || 0
    if (rest.length === 0) {
      // Rename/copy format in `-z`: `added\tremoved\t\0old\0new\0`
      const newPath = parts[i + 2]
      if (newPath !== undefined) {
        map.set(newPath, { added, removed })
      }
      i += 3
    } else {
      map.set(rest, { added, removed })
      i += 1
    }
  }
  return map
}

const computeBlobShaForFile = (
  repoRoot: string,
  headSha: string | null,
  mergeBaseSha: string,
  filePath: string,
  status: string
): Effect.Effect<string | null, Contracts.GitCommandError> =>
  Effect.gen(function*() {
    if (status === "D") {
      const res = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", `${mergeBaseSha}:${filePath}`])
      return res.exitCode === 0 ? res.stdout.trim() : null
    }
    if (headSha !== null) {
      const res = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", `${headSha}:${filePath}`])
      return res.exitCode === 0 ? res.stdout.trim() : null
    }
    // Uncommitted worktree review: hash working-tree file directly.
    const abs = Path.join(repoRoot, filePath)
    const exists = yield* Effect.promise(() =>
      Fs.stat(abs).then(
        (s) => s.isFile(),
        () => false
      )
    )
    if (!exists) return null
    const res = yield* runGitRaw(repoRoot, ["hash-object", "--", abs])
    return res.exitCode === 0 ? res.stdout.trim() : null
  })

const resolveAnchor = (
  repoRoot: string,
  repositoryId: string,
  comment: RawDiffReviewComment,
  currentBlobByPath: ReadonlyMap<string, string | null>
): Effect.Effect<Contracts.ResolvedAnchor | null, Contracts.GitCommandError> =>
  Effect.gen(function*() {
    if (typeof comment.path !== "string" || !Array.isArray(comment.lines) || comment.lines.length < 2) {
      return null
    }
    const startLine = Number(comment.lines[0])
    const endLine = Number(comment.lines[1])
    const commentBlob = typeof comment.blob === "string" && comment.blob.length > 0
      ? comment.blob
      : null
    const original: Contracts.CodeAnchor = {
      repositoryId,
      path: comment.path,
      blobSha: commentBlob,
      startLine,
      endLine
    }
    const hasPath = currentBlobByPath.has(comment.path)
    const currentBlob = currentBlobByPath.get(comment.path) ?? null

    if (!hasPath || currentBlob === null) {
      return {
        original,
        status: "missing_file" as const,
        mappedStartLine: null,
        mappedEndLine: null,
        currentBlobSha: null,
        reason: `File "${comment.path}" is not present in the reviewed revision`
      }
    }

    if (commentBlob === null) {
      return {
        original,
        status: "current" as const,
        mappedStartLine: startLine,
        mappedEndLine: endLine,
        currentBlobSha: currentBlob
      }
    }

    if (commentBlob === currentBlob) {
      return {
        original,
        status: "current" as const,
        mappedStartLine: startLine,
        mappedEndLine: endLine,
        currentBlobSha: currentBlob
      }
    }

    // Verify both blobs exist in git object store before diffing.
    const oldExists = yield* gitObjectExists(repoRoot, commentBlob)
    if (!oldExists) {
      return {
        original,
        status: "missing_blob" as const,
        mappedStartLine: null,
        mappedEndLine: null,
        currentBlobSha: currentBlob,
        reason: `Original comment blob ${commentBlob} is missing from Git object store`
      }
    }
    const newExists = yield* gitObjectExists(repoRoot, currentBlob)
    if (!newExists) {
      return {
        original,
        status: "missing_blob" as const,
        mappedStartLine: null,
        mappedEndLine: null,
        currentBlobSha: currentBlob,
        reason: `Current blob ${currentBlob} is missing from Git object store`
      }
    }

    // `git diff --no-index` is not needed for two blob SHAs; `git diff -U0 <old> <new>`
    // exits 0 when identical, 1 when different (normal), or >1 on error.
    const diffRes = yield* runGitRaw(repoRoot, ["diff", "-U0", commentBlob, currentBlob])
    if (diffRes.exitCode > 1) {
      return {
        original,
        status: "missing_blob" as const,
        mappedStartLine: null,
        mappedEndLine: null,
        currentBlobSha: currentBlob,
        reason: `git diff failed for blobs ${commentBlob}..${currentBlob}: ${diffRes.stderr.trim()}`
      }
    }
    const hunks = parseUnifiedDiffHunks(diffRes.stdout)
    const mapped = mapLinesThroughHunks(hunks, startLine, endLine)
    return {
      original,
      status: mapped.status,
      mappedStartLine: mapped.startLine,
      mappedEndLine: mapped.endLine,
      currentBlobSha: currentBlob,
      ...(mapped.reason !== undefined ? { reason: mapped.reason } : {})
    }
  })

// -----------------------------------------------------------------------------
// Adapter Implementation
// -----------------------------------------------------------------------------

const deriveRepositoryId = (gitCommonDir: string): string =>
  FileLock.sha256Hex(Path.resolve(gitCommonDir)).slice(0, 16)

export const makeDiffReviewEngine = (): Ports.ReviewEngineShape => {
  const branchReviewPath: Ports.ReviewEngineShape["branchReviewPath"] = (
    repoRoot,
    branch
  ) =>
    Effect.gen(function*() {
      if (branch.trim().length === 0 || branch.includes("..") || branch.includes("\0")) {
        return yield* Effect.fail(new Contracts.InvalidPathError({
          path: branch,
          reason: `Invalid branch name for review path: ${branch}`
        }))
      }
      const { gitCommonDir } = yield* resolveGitDirs(repoRoot)
      return Path.join(gitCommonDir, "review", `${branch}.json`)
    })

  const readSnapshot: Ports.ReviewEngineShape["readSnapshot"] = (
    reviewFilePath,
    options
  ) =>
    Effect.gen(function*() {
      const absReviewPath = Path.resolve(reviewFilePath)
      const { raw, revisionToken } = yield* readRawReviewFile(absReviewPath)
      const candidateRoot = typeof raw.root === "string" && raw.root.length > 0
        ? Path.resolve(raw.root)
        : Path.dirname(absReviewPath)
      const { repoRoot, gitCommonDir } = yield* resolveGitDirs(candidateRoot)
      const repositoryId = deriveRepositoryId(gitCommonDir)

      const baseRef = typeof raw.base === "string" && raw.base.length > 0
        ? raw.base
        : yield* detectDefaultBase(repoRoot)
      const baseRes = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`])
      if (baseRes.exitCode !== 0) {
        return yield* Effect.fail(new Contracts.MissingGitObjectError({
          ref: baseRef,
          cwd: repoRoot,
          reason: `Base ref "${baseRef}" could not be resolved`
        }))
      }
      const baseSha = baseRes.stdout.trim()

      const headRef = typeof raw.head === "string" && raw.head.length > 0 ? raw.head : null
      let headSha: string | null = null
      if (headRef !== null) {
        const headRes = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", `${headRef}^{commit}`])
        if (headRes.exitCode !== 0) {
          return yield* Effect.fail(new Contracts.MissingGitObjectError({
            ref: headRef,
            cwd: repoRoot,
            reason: `Head ref "${headRef}" could not be resolved`
          }))
        }
        headSha = headRes.stdout.trim()
      }

      const mergeBaseTarget = headSha ?? "HEAD"
      const mbRes = yield* runGitRaw(repoRoot, ["merge-base", baseSha, mergeBaseTarget])
      const mergeBaseSha = mbRes.exitCode === 0 ? mbRes.stdout.trim() : baseSha

      const diffRangeArgs = headSha !== null ? [mergeBaseSha, headSha] : [mergeBaseSha]
      const nameStatusOut = yield* runGit(repoRoot, ["diff", "--name-status", "-M", "-z", ...diffRangeArgs])
      const numstatOut = yield* runGit(repoRoot, ["diff", "--numstat", "-M", "-z", ...diffRangeArgs])

      const parsedStatus = parseNameStatusZ(nameStatusOut)
      const numstats = parseNumstatZ(numstatOut)

      const scannedMap = new Map<string, ScannedFile>()
      for (const item of parsedStatus) {
        const stat = numstats.get(item.path) ?? { added: 0, removed: 0 }
        const blobSha = yield* computeBlobShaForFile(
          repoRoot,
          headSha,
          mergeBaseSha,
          item.path,
          item.status
        )
        scannedMap.set(item.path, {
          path: item.path,
          status: item.status,
          ...(item.oldPath !== undefined ? { oldPath: item.oldPath } : {}),
          added: stat.added,
          removed: stat.removed,
          blobSha
        })
      }

      // Include commented paths outside the diff that still exist in git/worktree
      // (matching `diff-review--commented-paths`).
      const rawComments = Array.isArray(raw.comments) ? raw.comments : []
      for (const c of rawComments) {
        if (typeof c.path === "string" && c.path.length > 0 && !scannedMap.has(c.path)) {
          const blobSha = yield* computeBlobShaForFile(repoRoot, headSha, mergeBaseSha, c.path, " ")
          if (blobSha !== null) {
            scannedMap.set(c.path, {
              path: c.path,
              status: " ",
              added: 0,
              removed: 0,
              blobSha
            })
          }
        }
      }

      const viewedObj = typeof raw.viewed === "object" && raw.viewed !== null && !Array.isArray(raw.viewed)
        ? raw.viewed
        : {}

      const files: Array<Contracts.DiffFileEntry> = []
      const currentBlobByPath = new Map<string, string | null>()
      for (const sf of Array.from(scannedMap.values()).sort((a, b) => a.path.localeCompare(b.path))) {
        currentBlobByPath.set(sf.path, sf.blobSha)
        const recorded = typeof viewedObj[sf.path] === "string" ? viewedObj[sf.path] : undefined
        const viewed = recorded !== undefined && sf.blobSha !== null && recorded === sf.blobSha
        const viewedStale = recorded !== undefined && sf.blobSha !== null && recorded !== sf.blobSha
        files.push({
          path: sf.path,
          status: sf.status,
          ...(sf.oldPath !== undefined ? { oldPath: sf.oldPath } : {}),
          added: sf.added,
          removed: sf.removed,
          blobSha: sf.blobSha,
          viewed,
          ...(recorded !== undefined ? { viewedBlobSha: recorded } : {}),
          viewedStale
        })
      }

      const threadMetaMap = options?.threadMeta ?? {}
      const threads: Array<Contracts.ReviewThread> = []
      for (const c of rawComments) {
        const id = typeof c.id === "string" ? c.id : ""
        const path = typeof c.path === "string" ? c.path : null
        const lines: readonly [number, number] | null =
          Array.isArray(c.lines) && c.lines.length >= 2
            ? [Number(c.lines[0]), Number(c.lines[1])]
            : null
        const blobSha = typeof c.blob === "string" ? c.blob : null
        const anchor = yield* resolveAnchor(repoRoot, repositoryId, c, currentBlobByPath)
        const meta = threadMetaMap[id]
        const rawReplies = Array.isArray(c.replies) ? c.replies : []
        const replies: Array<Contracts.ReviewReply> = rawReplies.map((r, idx) => {
          const replyKind = meta?.replyAuthorKinds?.[idx]
          return {
            author: typeof r.author === "string" ? r.author : "unknown",
            at: typeof r.at === "string" ? r.at : "",
            body: typeof r.body === "string" ? r.body : "",
            ...(replyKind !== undefined ? { authorKind: replyKind } : {})
          }
        })
        const interactionKind = meta?.interactionKind ?? "change_request"
        const blocking = meta?.blocking ?? (interactionKind === "change_request")
        threads.push({
          id,
          path,
          lines,
          blobSha,
          anchor,
          author: typeof c.author === "string" ? c.author : "unknown",
          authorKind: meta?.authorKind ?? "human",
          at: typeof c.at === "string" ? c.at : "",
          body: typeof c.body === "string" ? c.body : "",
          replies,
          resolved: c.resolved === true,
          interactionKind,
          blocking,
          exploratoryContextIds: meta?.exploratoryContextIds ?? []
        })
      }

      let verdict: Contracts.ReviewVerdict | null = null
      if (
        raw.verdict !== undefined &&
        raw.verdict !== null &&
        typeof raw.verdict === "object" &&
        (raw.verdict.state === "approved" || raw.verdict.state === "changes") &&
        typeof raw.verdict.head === "string"
      ) {
        const isCurrent = headSha !== null && raw.verdict.head === headSha
        verdict = {
          state: raw.verdict.state,
          headSha: raw.verdict.head,
          by: typeof raw.verdict.by === "string" ? raw.verdict.by : "unknown",
          at: typeof raw.verdict.at === "string" ? raw.verdict.at : "",
          isCurrent
        }
      }

      const turn: Contracts.ReviewTurn =
        verdict !== null && verdict.isCurrent
          ? verdict.state === "approved"
            ? "merge"
            : "author"
          : "reviewer"

      const viewedCount = files.filter((f) => f.viewed).length
      const unresolvedCount = threads.filter((t) => !t.resolved).length
      const blockingUnresolvedCount = threads.filter((t) => !t.resolved && t.blocking).length
      const staleAnchorCount = threads.filter(
        (t) =>
          t.anchor !== null &&
          (t.anchor.status === "outdated" ||
            t.anchor.status === "missing_blob" ||
            t.anchor.status === "missing_file")
      ).length

      return {
        reviewFilePath: absReviewPath,
        revisionToken,
        format: Contracts.DIFF_REVIEW_FORMAT,
        repositoryId,
        repoRoot,
        gitCommonDir,
        baseRef,
        baseSha,
        mergeBaseSha,
        headRef,
        headSha,
        isWorktreeReview: headRef === null,
        files,
        threads,
        verdict,
        turn,
        viewedCount,
        totalFiles: files.length,
        unresolvedCount,
        blockingUnresolvedCount,
        staleAnchorCount
      }
    })

  const openOrCreateBranchReview: Ports.ReviewEngineShape["openOrCreateBranchReview"] = (
    input
  ) =>
    Effect.gen(function*() {
      const { repoRoot } = yield* resolveGitDirs(input.repoRoot)
      const reviewFilePath = input.reviewFilePath
        ? Path.resolve(input.reviewFilePath)
        : yield* branchReviewPath(repoRoot, input.branch)
      const baseRef = input.baseRef ?? (yield* detectDefaultBase(repoRoot))

      // Verify branch ref exists before creating review file.
      const headCheck = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", `${input.branch}^{commit}`])
      if (headCheck.exitCode !== 0) {
        return yield* Effect.fail(new Contracts.MissingGitObjectError({
          ref: input.branch,
          cwd: repoRoot,
          reason: `Branch or commit "${input.branch}" not found`
        }))
      }

      yield* FileLock.withFileLock(
        reviewFilePath,
        Effect.tryPromise({
          try: async () => {
            try {
              await Fs.access(reviewFilePath)
              // Already exists — open without format migration!
            } catch {
              const payload: RawDiffReviewFile = {
                format: Contracts.DIFF_REVIEW_FORMAT,
                root: repoRoot.endsWith("/") ? repoRoot : `${repoRoot}/`,
                base: baseRef,
                head: input.branch,
                viewed: {}
              }
              await FileLock.atomicWriteText(reviewFilePath, serializeRawReviewFile(payload))
            }
          },
          catch: (err) =>
            new Contracts.InvalidReviewFormatError({
              filePath: reviewFilePath,
              reason: `Failed to initialize review file: ${String(err)}`
            })
        })
      )

      return yield* readSnapshot(reviewFilePath)
    })

  const mutateReviewFile = <A>(
    reviewFilePath: string,
    expectedRevision: string | undefined,
    conflictPolicy: "merge" | "fail",
    mutate: (
      raw: RawDiffReviewFile,
      repoRoot: string,
      headSha: string | null,
      mergeBaseSha: string
    ) => Effect.Effect<A, Contracts.ReviewEngineError>
  ): Effect.Effect<{ readonly value: A; readonly revisionToken: string }, Contracts.ReviewEngineError> =>
    FileLock.withFileLock(
      Path.resolve(reviewFilePath),
      Effect.gen(function*() {
        const absPath = Path.resolve(reviewFilePath)
        const { raw, revisionToken } = yield* readRawReviewFile(absPath)
        if (
          conflictPolicy === "fail" &&
          expectedRevision !== undefined &&
          revisionToken !== expectedRevision
        ) {
          return yield* Effect.fail(new Contracts.ReviewConflictError({
            target: absPath,
            expectedRevision,
            actualRevision: revisionToken,
            reason: "Review file changed concurrently on disk"
          }))
        }
        const candidateRoot = typeof raw.root === "string" && raw.root.length > 0
          ? Path.resolve(raw.root)
          : Path.dirname(absPath)
        const { repoRoot } = yield* resolveGitDirs(candidateRoot)
        const baseRef = typeof raw.base === "string" && raw.base.length > 0
          ? raw.base
          : yield* detectDefaultBase(repoRoot)
        const baseRes = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`])
        const baseSha = baseRes.exitCode === 0 ? baseRes.stdout.trim() : baseRef
        const headRef = typeof raw.head === "string" && raw.head.length > 0 ? raw.head : null
        let headSha: string | null = null
        if (headRef !== null) {
          const headRes = yield* runGitRaw(repoRoot, ["rev-parse", "--verify", "--quiet", `${headRef}^{commit}`])
          if (headRes.exitCode !== 0) {
            return yield* Effect.fail(new Contracts.MissingGitObjectError({
              ref: headRef,
              cwd: repoRoot,
              reason: `Head ref "${headRef}" could not be resolved`
            }))
          }
          headSha = headRes.stdout.trim()
        }
        const mbRes = yield* runGitRaw(repoRoot, ["merge-base", baseSha, headSha ?? "HEAD"])
        const mergeBaseSha = mbRes.exitCode === 0 ? mbRes.stdout.trim() : baseSha

        const value = yield* mutate(raw, repoRoot, headSha, mergeBaseSha)
        const nextToken = yield* Effect.tryPromise({
          try: () => FileLock.atomicWriteText(absPath, serializeRawReviewFile(raw)),
          catch: (err) =>
            new Contracts.InvalidReviewFormatError({
              filePath: absPath,
              reason: `Failed to persist review file: ${String(err)}`
            })
        })
        return { value, revisionToken: nextToken }
      })
    )

  const addComment: Ports.ReviewEngineShape["addComment"] = (input) =>
    Effect.gen(function*() {
      const validatedPath = input.path !== null
        ? yield* validateRepoRelativePath(input.path)
        : null
      if (input.lines !== null) {
        const [start, end] = input.lines
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
          return yield* Effect.fail(new Contracts.InvalidPathError({
            path: input.path ?? "<review>",
            reason: `Invalid line range [${start}, ${end}]`
          }))
        }
      }
      const res = yield* mutateReviewFile(
        input.reviewFilePath,
        input.expectedRevision,
        input.conflictPolicy ?? "merge",
        (raw, repoRoot, headSha, mergeBaseSha) =>
          Effect.gen(function*() {
            const comments = Array.isArray(raw.comments) ? raw.comments : []
            const existingIds = new Set(
              comments
                .map((c) => (typeof c.id === "string" ? c.id : ""))
                .filter((id) => id.length > 0)
            )
            const id = input.commentId ?? generateCommentId(existingIds)
            let blobSha: string | null = input.blobSha ?? null
            if (blobSha === null && validatedPath !== null) {
              blobSha = yield* computeBlobShaForFile(
                repoRoot,
                headSha,
                mergeBaseSha,
                validatedPath,
                "M"
              )
            }
            const entry: RawDiffReviewComment = {
              id,
              ...(validatedPath !== null ? { path: validatedPath } : {}),
              ...(input.lines !== null ? { lines: [input.lines[0], input.lines[1]] } : {}),
              ...(blobSha !== null ? { blob: blobSha } : {}),
              author: input.author,
              at: new Date().toISOString(),
              body: input.body
            }
            raw.comments = [...comments, entry]
            return { commentId: id, blobSha }
          })
      )
      return {
        commentId: res.value.commentId,
        blobSha: res.value.blobSha,
        revisionToken: res.revisionToken
      }
    })

  const replyComment: Ports.ReviewEngineShape["replyComment"] = (input) =>
    mutateReviewFile(
      input.reviewFilePath,
      input.expectedRevision,
      input.conflictPolicy ?? "merge",
      (raw) =>
        Effect.gen(function*() {
          const comments = Array.isArray(raw.comments) ? raw.comments : []
          const target = comments.find((c) => c.id === input.commentId)
          if (target === undefined) {
            return yield* Effect.fail(new Contracts.ReviewNotFoundError({
              identifier: input.commentId,
              reason: `Comment "${input.commentId}" not found in ${input.reviewFilePath}`
            }))
          }
          const replies = Array.isArray(target.replies) ? target.replies : []
          const reply: RawDiffReviewReply = {
            author: input.author,
            at: new Date().toISOString(),
            body: input.body
          }
          target.replies = [...replies, reply]
          return replies.length
        })
    ).pipe(
      Effect.map(({ value, revisionToken }) => ({
        replyIndex: value,
        revisionToken
      }))
    )

  const setResolved: Ports.ReviewEngineShape["setResolved"] = (input) =>
    mutateReviewFile(
      input.reviewFilePath,
      input.expectedRevision,
      input.conflictPolicy ?? "merge",
      (raw) =>
        Effect.gen(function*() {
          const comments = Array.isArray(raw.comments) ? raw.comments : []
          const target = comments.find((c) => c.id === input.commentId)
          if (target === undefined) {
            return yield* Effect.fail(new Contracts.ReviewNotFoundError({
              identifier: input.commentId,
              reason: `Comment "${input.commentId}" not found in ${input.reviewFilePath}`
            }))
          }
          if (input.resolved) {
            target.resolved = true
          } else {
            // Omit `resolved` when reopening to match `diff-review.el` (`remhash`)
            // and avoid its `:false-object nil` -> `null` quirk.
            delete target.resolved
          }
        })
    ).pipe(Effect.map(({ revisionToken }) => ({ revisionToken })))

  const setViewed: Ports.ReviewEngineShape["setViewed"] = (input) =>
    Effect.gen(function*() {
      const validatedPath = yield* validateRepoRelativePath(input.path)
      const res = yield* mutateReviewFile(
        input.reviewFilePath,
        input.expectedRevision,
        input.conflictPolicy ?? "merge",
        (raw, repoRoot, headSha, mergeBaseSha) =>
          Effect.gen(function*() {
            const viewed =
              typeof raw.viewed === "object" && raw.viewed !== null && !Array.isArray(raw.viewed)
                ? raw.viewed
                : {}
            raw.viewed = viewed
            if (!input.viewed) {
              delete viewed[validatedPath]
              return null
            }
            const blobSha =
              input.expectedBlobSha ??
              (yield* computeBlobShaForFile(repoRoot, headSha, mergeBaseSha, validatedPath, "M")) ??
              (yield* computeBlobShaForFile(repoRoot, headSha, mergeBaseSha, validatedPath, "D"))
            if (blobSha === null) {
              return yield* Effect.fail(new Contracts.MissingGitObjectError({
                ref: validatedPath,
                cwd: repoRoot,
                reason: `Cannot mark "${validatedPath}" viewed: no Git blob exists for path`
              }))
            }
            viewed[validatedPath] = blobSha
            return blobSha
          })
      )
      return { revisionToken: res.revisionToken, blobSha: res.value }
    })

  const submitVerdict: Ports.ReviewEngineShape["submitVerdict"] = (input) =>
    mutateReviewFile(
      input.reviewFilePath,
      input.expectedRevision,
      input.expectedRevision !== undefined ? "fail" : "merge",
      (raw, _repoRoot, headSha) =>
        Effect.gen(function*() {
          if (headSha === null) {
            return yield* Effect.fail(new Contracts.WorktreeVerdictError({
              reviewFilePath: input.reviewFilePath,
              reason: "Commit-bound verdicts cannot be submitted on an uncommitted worktree review"
            }))
          }
          if (headSha !== input.expectedHeadSha) {
            return yield* Effect.fail(new Contracts.StaleRevisionError({
              expectedHeadSha: input.expectedHeadSha,
              actualHeadSha: headSha,
              reason: `Cannot submit verdict "${input.state}": branch head moved from ${input.expectedHeadSha} to ${headSha}`
            }))
          }
          const at = new Date().toISOString()
          // Mutate existing verdict object if present to preserve any unknown fields.
          const existing =
            typeof raw.verdict === "object" && raw.verdict !== null && !Array.isArray(raw.verdict)
              ? raw.verdict
              : {}
          existing.state = input.state
          existing.head = headSha
          existing.by = input.by
          existing.at = at
          raw.verdict = existing
          const verdict: Contracts.ReviewVerdict = {
            state: input.state,
            headSha,
            by: input.by,
            at,
            isCurrent: true
          }
          return verdict
        })
    ).pipe(
      Effect.map(({ value, revisionToken }) => ({
        verdict: value,
        revisionToken
      }))
    )

  return {
    branchReviewPath,
    openOrCreateBranchReview,
    readSnapshot,
    addComment,
    replyComment,
    setResolved,
    setViewed,
    submitVerdict
  }
}

export const DiffReviewEngineLive: Layer.Layer<Ports.ReviewEngine> = Layer.succeed(
  Ports.ReviewEngine,
  makeDiffReviewEngine()
)
