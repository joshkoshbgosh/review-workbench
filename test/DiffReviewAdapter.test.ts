import { execFileSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { afterEach, describe, expect, it } from "vitest"
import * as Contracts from "review-workbench/Contracts"
import * as DiffReviewAdapter from "review-workbench/DiffReviewAdapter"

const tempDirs: Array<string> = []

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Reviewer",
      GIT_AUTHOR_EMAIL: "reviewer@example.com",
      GIT_COMMITTER_NAME: "Test Reviewer",
      GIT_COMMITTER_EMAIL: "reviewer@example.com"
    }
  }).trim()

const makeTempRepo = async (): Promise<string> => {
  const dir = await Fs.mkdtemp(Path.join(Os.tmpdir(), "review-workbench-git-"))
  tempDirs.push(dir)
  git(dir, "init", "-b", "main")
  await Fs.writeFile(
    Path.join(dir, "app.ts"),
    [
      "export function greet(name: string): string {",
      "  const trimmed = name.trim()",
      "  return `Hello, ${trimmed}!`",
      "}",
      "",
      "export function add(a: number, b: number): number {",
      "  return a + b",
      "}",
      ""
    ].join("\n"),
    "utf8"
  )
  await Fs.writeFile(Path.join(dir, "README.md"), "# Demo Repo\n", "utf8")
  git(dir, "add", ".")
  git(dir, "commit", "-m", "initial commit")
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await Fs.rm(dir, { recursive: true, force: true })
  }
})

describe("DiffReviewAdapter pure helpers", () => {
  it("validates repo-relative paths and rejects escapes", async () => {
    const ok = await Effect.runPromise(
      DiffReviewAdapter.validateRepoRelativePath("src/foo/bar.ts")
    )
    expect(ok).toBe("src/foo/bar.ts")

    for (const bad of ["", "../secret", "/etc/passwd", ".git/config", "a\0b", "src/../../outside"]) {
      const exit = await Effect.runPromiseExit(
        DiffReviewAdapter.validateRepoRelativePath(bad)
      )
      expect(Exit.isFailure(exit)).toBe(true)
    }
  })

  it("maps lines identically to diff-review--map-lines semantics", () => {
    const hunks = DiffReviewAdapter.parseUnifiedDiffHunks(
      [
        "@@ -2,0 +3,3 @@",
        "@@ -10,2 +13,1 @@"
      ].join("\n")
    )
    // Strictly below hunk 1 (at line 2) and above hunk 2 (lines 10-11): shifts by +3
    expect(DiffReviewAdapter.mapLinesThroughHunks(hunks, 5, 7)).toEqual({
      status: "shifted",
      startLine: 8,
      endLine: 10
    })
    // Below both hunks: +3 - 1 = +2
    expect(DiffReviewAdapter.mapLinesThroughHunks(hunks, 15, 16)).toEqual({
      status: "shifted",
      startLine: 17,
      endLine: 18
    })
    // Overlaps hunk 2 (lines 10-11): outdated, never silently relocated
    const overlapped = DiffReviewAdapter.mapLinesThroughHunks(hunks, 9, 10)
    expect(overlapped.status).toBe("outdated")
    expect(overlapped.startLine).toBeNull()
    expect(overlapped.endLine).toBeNull()
    // Pure insertion strictly inside [1, 4] after line 2: outdated
    const insertedInside = DiffReviewAdapter.mapLinesThroughHunks(hunks, 1, 4)
    expect(insertedInside.status).toBe("outdated")
  })
})

describe("DiffReviewAdapter real temporary Git repository integration", () => {
  it("opens branch review, tracks blob-bound viewed marks, shifts/invalidates anchors, and enforces commit-bound verdicts", async () => {
    const repo = await makeTempRepo()
    git(repo, "checkout", "-b", "feat/review-test")
    await Fs.writeFile(
      Path.join(repo, "app.ts"),
      [
        "export function greet(name: string): string {",
        "  const trimmed = name.trim()",
        "  if (trimmed.length === 0) return 'Hello!'",
        "  return `Hello, ${trimmed}!`",
        "}",
        "",
        "export function add(a: number, b: number): number {",
        "  return a + b",
        "}",
        ""
      ].join("\n"),
      "utf8"
    )
    git(repo, "commit", "-am", "handle empty name")
    const commit1 = git(repo, "rev-parse", "HEAD")

    const engine = DiffReviewAdapter.makeDiffReviewEngine()
    const snap1 = await Effect.runPromise(
      engine.openOrCreateBranchReview({
        repoRoot: repo,
        branch: "feat/review-test",
        baseRef: "main"
      })
    )

    expect(snap1.format).toBe(Contracts.DIFF_REVIEW_FORMAT)
    expect(snap1.reviewFilePath).toBe(
      Path.join(repo, ".git", "review", "feat/review-test.json")
    )
    expect(snap1.headSha).toBe(commit1)
    expect(snap1.files.length).toBe(1)
    expect(snap1.files[0]?.path).toBe("app.ts")
    expect(snap1.files[0]?.viewed).toBe(false)

    // Mark file viewed for commit1 blob
    await Effect.runPromise(
      engine.setViewed({
        reviewFilePath: snap1.reviewFilePath,
        path: "app.ts",
        viewed: true
      })
    )

    // Add two comments: one on line 3 (will be edited), one on line 8 (will only shift)
    const c1 = await Effect.runPromise(
      engine.addComment({
        reviewFilePath: snap1.reviewFilePath,
        path: "app.ts",
        lines: [3, 3],
        body: "Use double quotes for consistency",
        author: "Josh"
      })
    )
    const c2 = await Effect.runPromise(
      engine.addComment({
        reviewFilePath: snap1.reviewFilePath,
        path: "app.ts",
        lines: [8, 8],
        body: "Check overflow behavior?",
        author: "Josh"
      })
    )

    // Reply and resolve/reopen
    await Effect.runPromise(
      engine.replyComment({
        reviewFilePath: snap1.reviewFilePath,
        commentId: c2.commentId,
        body: "Numbers are bounded here.",
        author: "Agent"
      })
    )
    await Effect.runPromise(
      engine.setResolved({
        reviewFilePath: snap1.reviewFilePath,
        commentId: c2.commentId,
        resolved: true
      })
    )
    await Effect.runPromise(
      engine.setResolved({
        reviewFilePath: snap1.reviewFilePath,
        commentId: c2.commentId,
        resolved: false
      })
    )
    // Verify `"resolved"` is omitted rather than written as `false`
    const rawJsonAfterReopen = JSON.parse(
      await Fs.readFile(snap1.reviewFilePath, "utf8")
    )
    const rawC2 = rawJsonAfterReopen.comments.find((c: any) => c.id === c2.commentId)
    expect("resolved" in rawC2).toBe(false)

    // Submit verdict on commit1
    const v1 = await Effect.runPromise(
      engine.submitVerdict({
        reviewFilePath: snap1.reviewFilePath,
        state: "changes",
        expectedHeadSha: commit1,
        by: "Josh"
      })
    )
    expect(v1.verdict.isCurrent).toBe(true)

    const snapBeforeFix = await Effect.runPromise(
      engine.readSnapshot(snap1.reviewFilePath)
    )
    expect(snapBeforeFix.viewedCount).toBe(1)
    expect(snapBeforeFix.turn).toBe("author")

    // Agent commits a fix: adds 2 header lines + edits line 3 (now line 5)
    await Fs.writeFile(
      Path.join(repo, "app.ts"),
      [
        "// Greeting utilities",
        "// Updated per review",
        "export function greet(name: string): string {",
        "  const trimmed = name.trim()",
        "  if (trimmed.length === 0) return \"Hello!\"",
        "  return `Hello, ${trimmed}!`",
        "}",
        "",
        "export function add(a: number, b: number): number {",
        "  return a + b",
        "}",
        ""
      ].join("\n"),
      "utf8"
    )
    git(repo, "commit", "-am", "address review comment")
    const commit2 = git(repo, "rev-parse", "HEAD")

    const snap2 = await Effect.runPromise(
      engine.readSnapshot(snap1.reviewFilePath)
    )
    expect(snap2.headSha).toBe(commit2)
    // Invariant 1: verdict from commit1 does not apply to commit2
    expect(snap2.verdict?.isCurrent).toBe(false)
    expect(snap2.turn).toBe("reviewer")
    // Invariant 2: viewed mark invalidated on blob change
    expect(snap2.files[0]?.viewed).toBe(false)
    expect(snap2.files[0]?.viewedStale).toBe(true)
    // Invariant 3: edited anchor is marked outdated; untouched anchor shifted cleanly (+2 lines: 8 -> 10)
    const thread1 = snap2.threads.find((t) => t.id === c1.commentId)!
    const thread2 = snap2.threads.find((t) => t.id === c2.commentId)!
    expect(thread1.anchor?.status).toBe("outdated")
    expect(thread1.anchor?.mappedStartLine).toBeNull()
    expect(thread2.anchor?.status).toBe("shifted")
    expect(thread2.anchor?.mappedStartLine).toBe(10)
    expect(thread2.anchor?.mappedEndLine).toBe(10)

    // Invariant 1 (failure scenario): stale approval attempt for commit1 must fail
    const staleExit = await Effect.runPromiseExit(
      engine.submitVerdict({
        reviewFilePath: snap1.reviewFilePath,
        state: "approved",
        expectedHeadSha: commit1,
        by: "Josh"
      })
    )
    expect(Exit.isFailure(staleExit)).toBe(true)
    if (Exit.isFailure(staleExit)) {
      const err = staleExit.cause.reasons[0]
      expect(String(err)).toContain("StaleRevisionError")
    }

    // Approval for exact commit2 succeeds
    const v2 = await Effect.runPromise(
      engine.submitVerdict({
        reviewFilePath: snap1.reviewFilePath,
        state: "approved",
        expectedHeadSha: commit2,
        by: "Josh"
      })
    )
    expect(v2.verdict.state).toBe("approved")
    expect(v2.verdict.headSha).toBe(commit2)
  })

  it("preserves unknown diff-review fields, surfaces missing blobs, rejects worktree verdicts, and handles concurrent writes safely", async () => {
    const repo = await makeTempRepo()
    git(repo, "checkout", "-b", "feat/compat")
    await Fs.appendFile(Path.join(repo, "README.md"), "Extra line\n", "utf8")
    git(repo, "commit", "-am", "update readme")
    const commitSha = git(repo, "rev-parse", "HEAD")

    // Pre-existing diff-review/1 file with unknown fields and a comment pointing to a missing blob
    const reviewFile = Path.join(repo, ".git", "review", "feat/compat.json")
    await Fs.mkdir(Path.dirname(reviewFile), { recursive: true })
    await Fs.writeFile(
      reviewFile,
      JSON.stringify(
        {
          format: "diff-review/1",
          root: `${repo}/`,
          base: "main",
          head: "feat/compat",
          customTopLevel: { preserved: true },
          viewed: {},
          comments: [
            {
              id: "dead01",
              path: "README.md",
              lines: [1, 1],
              blob: "0000000000000000000000000000000000000000",
              author: "ExternalTool",
              at: "2026-11-29T00:00:00Z",
              body: "Old blob comment",
              customCommentField: 42
            }
          ]
        },
        null,
        2
      ) + "\n",
      "utf8"
    )

    const engine = DiffReviewAdapter.makeDiffReviewEngine()
    const snap = await Effect.runPromise(engine.readSnapshot(reviewFile))
    expect(snap.threads[0]?.anchor?.status).toBe("missing_blob")
    expect(snap.staleAnchorCount).toBe(1)

    // 8 simultaneous comment writes must all persist with zero lost updates (Invariant 5)
    await Effect.runPromise(
      Effect.all(
        Array.from({ length: 8 }, (_, i) =>
          engine.addComment({
            reviewFilePath: reviewFile,
            path: "README.md",
            lines: [1, 1],
            body: `Concurrent comment ${i}`,
            author: "Reviewer"
          })
        ),
        { concurrency: "unbounded" }
      )
    )

    const persisted = JSON.parse(await Fs.readFile(reviewFile, "utf8"))
    expect(persisted.customTopLevel).toEqual({ preserved: true })
    expect(persisted.comments[0].customCommentField).toBe(42)
    expect(persisted.comments.length).toBe(9)

    // Explicit conflictPolicy: "fail" detects stale revisionToken
    const conflictExit = await Effect.runPromiseExit(
      engine.addComment({
        reviewFilePath: reviewFile,
        path: "README.md",
        lines: [1, 1],
        body: "Should conflict",
        author: "Reviewer",
        expectedRevision: snap.revisionToken,
        conflictPolicy: "fail"
      })
    )
    expect(Exit.isFailure(conflictExit)).toBe(true)

    // Worktree review (no `head`) rejects commit-bound verdict
    const wtReview = Path.join(repo, ".git", "review", "worktree.json")
    await Fs.writeFile(
      wtReview,
      JSON.stringify({
        format: "diff-review/1",
        root: `${repo}/`,
        base: "main",
        viewed: {}
      }) + "\n",
      "utf8"
    )
    const wtExit = await Effect.runPromiseExit(
      engine.submitVerdict({
        reviewFilePath: wtReview,
        state: "approved",
        expectedHeadSha: commitSha,
        by: "Josh"
      })
    )
    expect(Exit.isFailure(wtExit)).toBe(true)
    if (Exit.isFailure(wtExit)) {
      expect(String(wtExit.cause)).toContain("WorktreeVerdictError")
    }
  })
})
