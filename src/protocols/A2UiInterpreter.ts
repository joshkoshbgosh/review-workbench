/**
 * Optional Restricted A2UI v0.9/v1.0 Declarative Surface Interpreter (ADR-006).
 *
 * Scoped strictly to nonblocking exploratory explanations. Completely optional
 * and isolated from `@effect/ui-emacs` core and canonical review persistence.
 *
 * Security & correctness guarantees (Invariant 8):
 * - Validates every message against pinned Effect Schemas.
 * - Strict component allowlist: `Column`, `Row`, `Text`, `Heading`, `CodeBlock`,
 *   `Checklist`, `Callout`, `Button`.
 * - Unsupported component types are rendered as explicit, inert fallback notices
 *   (never silently executed or crashing the host).
 * - Strict resource bounds: max components (128), max nesting depth (8), max
 *   text length (16 KB), max data-model entries (64), explicit cycle detection.
 * - `userAction` events resolve strictly to an allowlist of nonblocking typed
 *   intents (`navigate_anchor`, `draft_feedback`, `toggle_item`, `dismiss_surface`)
 *   and NEVER execute Elisp/TypeScript/shell or submit verdicts/approvals.
 *
 * @since 0.1.0
 */
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type * as Contracts from "../Contracts.ts"

export const A2UI_SCHEMA_VERSION = "0.9-restricted" as const

export const A2UI_LIMITS = {
  maxComponents: 128,
  maxDepth: 8,
  maxTextLength: 16_384,
  maxDataModelEntries: 64
} as const

export const ALLOWED_A2UI_COMPONENTS: ReadonlySet<string> = new Set([
  "Column",
  "Row",
  "Text",
  "Heading",
  "CodeBlock",
  "Checklist",
  "Callout",
  "Button"
])

export const ALLOWED_A2UI_ACTIONS: ReadonlySet<string> = new Set([
  "navigate_anchor",
  "draft_feedback",
  "toggle_item",
  "dismiss_surface"
])

// -----------------------------------------------------------------------------
// Pinned A2UI Adjacency-List Message Schemas
// -----------------------------------------------------------------------------

export const A2UiComponentNode = Schema.Struct({
  id: Schema.String,
  component: Schema.String,
  props: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  children: Schema.optionalKey(Schema.Array(Schema.String)),
  action: Schema.optionalKey(Schema.String)
})
export type A2UiComponentNode = typeof A2UiComponentNode.Type

export const A2UiServerMessage = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("surfaceUpdate"),
    surfaceId: Schema.String,
    components: Schema.Array(A2UiComponentNode)
  }),
  Schema.Struct({
    op: Schema.Literal("dataModelUpdate"),
    surfaceId: Schema.String,
    contents: Schema.Record(Schema.String, Schema.Unknown)
  }),
  Schema.Struct({
    op: Schema.Literal("beginRendering"),
    surfaceId: Schema.String,
    rootId: Schema.String
  }),
  Schema.Struct({
    op: Schema.Literal("deleteSurface"),
    surfaceId: Schema.String
  })
])
export type A2UiServerMessage = typeof A2UiServerMessage.Type

export const A2UiUserAction = Schema.Struct({
  surfaceId: Schema.String,
  sourceComponentId: Schema.String,
  actionName: Schema.String,
  context: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown))
})
export type A2UiUserAction = typeof A2UiUserAction.Type

// -----------------------------------------------------------------------------
// Typed Errors & Interpreted Safe Tree
// -----------------------------------------------------------------------------

export class A2UiValidationError extends Data.TaggedError("A2UiValidationError")<{
  readonly reason: string
}> {}

export class A2UiResourceLimitError extends Data.TaggedError("A2UiResourceLimitError")<{
  readonly limit: string
  readonly actual: number
  readonly max: number
}> {}

export class A2UiForbiddenActionError extends Data.TaggedError("A2UiForbiddenActionError")<{
  readonly actionName: string
  readonly reason: string
}> {}

export type A2UiError =
  | A2UiValidationError
  | A2UiResourceLimitError
  | A2UiForbiddenActionError

export interface InterpretedA2UiNode {
  readonly id: string
  readonly kind:
    | "Column"
    | "Row"
    | "Text"
    | "Heading"
    | "CodeBlock"
    | "Checklist"
    | "Callout"
    | "Button"
    | "UnsupportedFallback"
  readonly originalComponent: string
  readonly text?: string | undefined
  readonly language?: string | undefined
  readonly items?: ReadonlyArray<string> | undefined
  readonly action?: string | undefined
  readonly children: ReadonlyArray<InterpretedA2UiNode>
}

export interface InterpretedA2UiSurface {
  readonly surfaceId: string
  readonly root: InterpretedA2UiNode
  readonly unsupportedComponents: ReadonlyArray<string>
  readonly dataModel: Readonly<Record<string, unknown>>
}

export type SafeExploratoryIntent =
  | { readonly kind: "navigate_anchor"; readonly path: string; readonly startLine: number }
  | { readonly kind: "draft_feedback"; readonly body: string }
  | { readonly kind: "toggle_item"; readonly itemId: string }
  | { readonly kind: "dismiss_surface"; readonly surfaceId: string }

const decodeServerMsg = Schema.decodeUnknownSync(A2UiServerMessage)
const decodeUserAction = Schema.decodeUnknownSync(A2UiUserAction)

const resolveBinding = (
  value: unknown,
  dataModel: Readonly<Record<string, unknown>>
): string | undefined => {
  if (typeof value === "string") return value
  if (typeof value === "object" && value !== null && "path" in value) {
    const p = (value as { path?: unknown }).path
    if (typeof p === "string") {
      const key = p.startsWith("/") ? p.slice(1) : p
      const resolved = dataModel[key]
      return resolved !== undefined ? String(resolved) : undefined
    }
  }
  return undefined
}

const enforceTextLimit = (
  text: string | undefined
): Effect.Effect<string | undefined, A2UiResourceLimitError> => {
  if (text !== undefined && text.length > A2UI_LIMITS.maxTextLength) {
    return Effect.fail(new A2UiResourceLimitError({
      limit: "maxTextLength",
      actual: text.length,
      max: A2UI_LIMITS.maxTextLength
    }))
  }
  return Effect.succeed(text)
}

// -----------------------------------------------------------------------------
// Interpreter Implementation
// -----------------------------------------------------------------------------

export interface A2UiSurfaceInterpreter {
  readonly applyMessage: (raw: unknown) => Effect.Effect<void, A2UiError>
  readonly renderSurface: (surfaceId: string) => Effect.Effect<InterpretedA2UiSurface | null, A2UiError>
  readonly toDeclarativeCards: (surfaceId: string) => Effect.Effect<ReadonlyArray<Contracts.DeclarativeCard>, A2UiError>
  readonly interpretUserAction: (raw: unknown) => Effect.Effect<SafeExploratoryIntent, A2UiError>
}

interface MutableSurfaceState {
  readonly components: Map<string, A2UiComponentNode>
  readonly dataModel: Record<string, unknown>
  rootId: string | null
  ready: boolean
}

export const makeA2UiInterpreter = (): A2UiSurfaceInterpreter => {
  const surfaces = new Map<string, MutableSurfaceState>()

  const getOrCreate = (surfaceId: string): MutableSurfaceState => {
    let s = surfaces.get(surfaceId)
    if (s === undefined) {
      s = { components: new Map(), dataModel: {}, rootId: null, ready: false }
      surfaces.set(surfaceId, s)
    }
    return s
  }

  const applyMessage: A2UiSurfaceInterpreter["applyMessage"] = (raw) =>
    Effect.gen(function*() {
      const msg = yield* Effect.try({
        try: () => decodeServerMsg(raw),
        catch: (err) => new A2UiValidationError({ reason: `Invalid A2UI message: ${String(err)}` })
      })

      if (msg.op === "deleteSurface") {
        surfaces.delete(msg.surfaceId)
        return
      }

      const state = getOrCreate(msg.surfaceId)

      if (msg.op === "surfaceUpdate") {
        if (state.components.size + msg.components.length > A2UI_LIMITS.maxComponents) {
          return yield* Effect.fail(new A2UiResourceLimitError({
            limit: "maxComponents",
            actual: state.components.size + msg.components.length,
            max: A2UI_LIMITS.maxComponents
          }))
        }
        for (const comp of msg.components) {
          if (comp.action !== undefined && !ALLOWED_A2UI_ACTIONS.has(comp.action)) {
            return yield* Effect.fail(new A2UiForbiddenActionError({
              actionName: comp.action,
              reason: `Action "${comp.action}" is not allowed on untrusted A2UI exploratory surfaces`
            }))
          }
          state.components.set(comp.id, comp)
        }
        return
      }

      if (msg.op === "dataModelUpdate") {
        const nextKeys = new Set([
          ...Object.keys(state.dataModel),
          ...Object.keys(msg.contents)
        ])
        if (nextKeys.size > A2UI_LIMITS.maxDataModelEntries) {
          return yield* Effect.fail(new A2UiResourceLimitError({
            limit: "maxDataModelEntries",
            actual: nextKeys.size,
            max: A2UI_LIMITS.maxDataModelEntries
          }))
        }
        Object.assign(state.dataModel, msg.contents)
        return
      }

      if (msg.op === "beginRendering") {
        state.rootId = msg.rootId
        state.ready = true
      }
    })

  const buildNode = (
    state: MutableSurfaceState,
    id: string,
    depth: number,
    ancestors: ReadonlySet<string>,
    unsupported: Array<string>
  ): Effect.Effect<InterpretedA2UiNode, A2UiError> =>
    Effect.gen(function*() {
      if (depth > A2UI_LIMITS.maxDepth) {
        return yield* Effect.fail(new A2UiResourceLimitError({
          limit: "maxDepth",
          actual: depth,
          max: A2UI_LIMITS.maxDepth
        }))
      }
      if (ancestors.has(id)) {
        return yield* Effect.fail(new A2UiValidationError({
          reason: `Cycle detected in A2UI adjacency list at component "${id}"`
        }))
      }
      const node = state.components.get(id)
      if (node === undefined) {
        return yield* Effect.fail(new A2UiValidationError({
          reason: `Missing A2UI component id "${id}"`
        }))
      }

      const nextAncestors = new Set(ancestors)
      nextAncestors.add(id)

      const props = node.props ?? {}
      const text = yield* enforceTextLimit(
        resolveBinding(props.text ?? props.body ?? props.label ?? props.title, state.dataModel)
      )
      const language = typeof props.language === "string" ? props.language : undefined
      const items = Array.isArray(props.items)
        ? props.items.map((x) => String(x)).slice(0, 64)
        : undefined

      if (!ALLOWED_A2UI_COMPONENTS.has(node.component)) {
        unsupported.push(node.component)
        return {
          id: node.id,
          kind: "UnsupportedFallback",
          originalComponent: node.component,
          text: `[Unsupported A2UI component "${node.component}" skipped safely]`,
          children: []
        }
      }

      const children: Array<InterpretedA2UiNode> = []
      for (const childId of node.children ?? []) {
        const child = yield* buildNode(state, childId, depth + 1, nextAncestors, unsupported)
        children.push(child)
      }

      return {
        id: node.id,
        kind: node.component as InterpretedA2UiNode["kind"],
        originalComponent: node.component,
        ...(text !== undefined ? { text } : {}),
        ...(language !== undefined ? { language } : {}),
        ...(items !== undefined ? { items } : {}),
        ...(node.action !== undefined ? { action: node.action } : {}),
        children
      }
    })

  const renderSurface: A2UiSurfaceInterpreter["renderSurface"] = (surfaceId) =>
    Effect.gen(function*() {
      const state = surfaces.get(surfaceId)
      if (state === undefined || !state.ready || state.rootId === null) {
        return null
      }
      const unsupported: Array<string> = []
      const root = yield* buildNode(state, state.rootId, 0, new Set(), unsupported)
      return {
        surfaceId,
        root,
        unsupportedComponents: unsupported,
        dataModel: { ...state.dataModel }
      }
    })

  const toDeclarativeCards: A2UiSurfaceInterpreter["toDeclarativeCards"] = (surfaceId) =>
    renderSurface(surfaceId).pipe(
      Effect.map((surface) => {
        if (surface === null) return []
        const cards: Array<Contracts.DeclarativeCard> = []
        const walk = (n: InterpretedA2UiNode) => {
          if (n.kind === "Heading" || n.kind === "Text") {
            if (n.text) cards.push({ kind: "summary", title: n.id, body: n.text })
          } else if (n.kind === "Callout" || n.kind === "UnsupportedFallback") {
            cards.push({ kind: "callout", title: n.originalComponent, body: n.text ?? "" })
          } else if (n.kind === "CodeBlock") {
            cards.push({
              kind: "code_snippet",
              title: n.id,
              body: n.text ?? "",
              ...(n.language !== undefined ? { language: n.language } : {})
            })
          } else if (n.kind === "Checklist") {
            cards.push({
              kind: "checklist",
              title: n.text ?? n.id,
              items: n.items ?? []
            })
          }
          for (const c of n.children) walk(c)
        }
        walk(surface.root)
        return cards
      })
    )

  const interpretUserAction: A2UiSurfaceInterpreter["interpretUserAction"] = (raw) =>
    Effect.gen(function*() {
      const action = yield* Effect.try({
        try: () => decodeUserAction(raw),
        catch: (err) => new A2UiValidationError({ reason: `Invalid A2UI userAction: ${String(err)}` })
      })
      if (!ALLOWED_A2UI_ACTIONS.has(action.actionName)) {
        return yield* Effect.fail(new A2UiForbiddenActionError({
          actionName: action.actionName,
          reason: `Generated A2UI surface cannot trigger privileged or unknown action "${action.actionName}"`
        }))
      }
      const ctx = action.context ?? {}
      if (action.actionName === "dismiss_surface") {
        return { kind: "dismiss_surface", surfaceId: action.surfaceId }
      }
      if (action.actionName === "navigate_anchor") {
        if (typeof ctx.path !== "string" || typeof ctx.startLine !== "number") {
          return yield* Effect.fail(new A2UiValidationError({
            reason: "navigate_anchor requires string path and number startLine"
          }))
        }
        return { kind: "navigate_anchor", path: ctx.path, startLine: ctx.startLine }
      }
      if (action.actionName === "draft_feedback") {
        if (typeof ctx.body !== "string") {
          return yield* Effect.fail(new A2UiValidationError({
            reason: "draft_feedback requires string body"
          }))
        }
        return { kind: "draft_feedback", body: ctx.body }
      }
      if (typeof ctx.itemId !== "string") {
        return yield* Effect.fail(new A2UiValidationError({
          reason: "toggle_item requires string itemId"
        }))
      }
      return { kind: "toggle_item", itemId: ctx.itemId }
    })

  return {
    applyMessage,
    renderSurface,
    toDeclarativeCards,
    interpretUserAction
  }
}
