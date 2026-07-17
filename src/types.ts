/**
 * md-rpg v2 — Headless story engine for linear-first interactive fiction.
 *
 * v2 is a deliberate pivot from v1's ChoiceScript-style branching model
 * toward the model described in GAME_DESIGN.md / NARRATIVE_DESIGN.md /
 * PRODUCTION_GUIDELINES.md: a mostly-linear novel where player agency comes
 * from tone, memory, and relationships rather than branching plot.
 *
 * What changed from v1, and why:
 *
 * - Story → Chapter → Scene (v1 only had Story → Scene). Each chapter is
 *   still one standalone Markdown file, exactly as already authored.
 * - Scenes with no choice block (the common case in a linear novel) no
 *   longer end the story — they expose a single implicit "continue reading"
 *   affordance to the next scene, chapter, or the true story end.
 * - Affinity, Memories, and Echo Choices get their own save-shape identity
 *   instead of being generic variables — but they're implemented as
 *   *namespaced* variables (`affinity.*`, `memory.*`, `echo.*`) so the
 *   existing `@set`/`@if`/`{{interpolation}}` machinery needs no changes at
 *   all to support them; the engine just routes writes to the right store
 *   at commit time and merges all stores into one scope before evaluating
 *   any expression.
 * - Keepsakes are a genuinely new concept (a de-duplicated collection, not
 *   a scalar), so they get one new node type.
 * - Reading Flow is a hidden metric, adjusted only by explicit `@flow`
 *   directives and by an optional `reportSkip()` call from the
 *   presentation layer — the engine never measures wall-clock time itself,
 *   which keeps it deterministic and free of any UI/timing knowledge.
 * - The event bus grows from 2 events ("change"/"ended") to the named
 *   events ENGINE_SPEC.md asks for (sceneEntered, choiceSelected,
 *   keepsakeUnlocked, chapterCompleted, storyCompleted).
 *
 * What did NOT change: the scene-body directive syntax (`@set`, `@if /
 * @elseif / @else / @endif`, `- [Label](#target)`, `@once`, `@goto`) and
 * the expression grammar are all unchanged from v1. Existing chapter files
 * keep working; they just gain new capabilities available to use.
 */

/** Any scalar value a story can store in a variable-like slot. */
export type VarValue = string | number | boolean;

/** A flat bag of scalar variables (the existing, general-purpose store). */
export type VarBag = Record<string, VarValue>;

// ---------------------------------------------------------------------------
// AST produced by the parser (per-chapter)
// ---------------------------------------------------------------------------

export interface TextNode {
  type: "text";
  content: string;
}

/** `@set name = expr`. If `name` starts with `affinity.`, `memory.`, or
 *  `echo.`, the engine routes the write to that dedicated store instead of
 *  the generic `vars` bag — see `runNodes` in engine.ts. */
export interface SetNode {
  type: "set";
  name: string;
  expression: string;
}

export interface ConditionalBranch {
  condition?: string;
  body: StoryNode[];
}

export interface ConditionalNode {
  type: "conditional";
  branches: ConditionalBranch[];
}

/** `@keepsake "Bell Fragment"` — a de-duplicated collectible, not a scalar. */
export interface KeepsakeNode {
  type: "keepsake";
  /** Slugified from the title; stable across re-runs. */
  id: string;
  title: string;
}

/** `@flow +1` / `@flow -1` — an explicit, author-placed Reading Flow nudge. */
export interface FlowNode {
  type: "flow";
  delta: number;
}

export interface ChoiceNode {
  type: "choice";
  label: string;
  target: string;
  /** Guard controlling visibility; choice is hidden if this evaluates falsy. */
  condition?: string;
  /** `@set` assignments applied only when this specific choice is picked.
   *  `@echo key=value` on a choice desugars into an entry here targeting
   *  `echo.key`, so Echo Choices need no separate mechanism. */
  sets: { name: string; expression: string }[];
  /** `@once` — choice disappears (and can't be re-selected) after first pick. */
  once: boolean;
  /** Stable id for tracking `@once` choices across saves: `sceneId::index`. */
  id: string;
}

export interface ChoiceGroupNode {
  type: "choices";
  choices: ChoiceNode[];
}

export interface GotoNode {
  type: "goto";
  target: string;
}

export type StoryNode =
  | TextNode
  | SetNode
  | ConditionalNode
  | KeepsakeNode
  | FlowNode
  | ChoiceGroupNode
  | GotoNode;

/** One scene, i.e. one `#` heading section of a chapter's markdown file. */
export interface Scene {
  id: string;
  title: string;
  body: StoryNode[];
}

/** Chapter-level frontmatter. */
export interface ChapterMeta {
  title?: string;
  /** Explicit entry scene id; defaults to the chapter's first scene. */
  start?: string;
  /**
   * Explicit id of the chapter that follows this one. If omitted,
   * `loadStory()` defaults it to "whichever chapter comes next in the
   * array you passed in" — so authors usually never need to set this by
   * hand; it exists as an escape hatch for reordering without renaming.
   */
  next?: string;
  [key: string]: string | undefined;
}

/** One parsed chapter — still just one standalone Markdown file. */
export interface Chapter {
  id: string;
  meta: ChapterMeta;
  startSceneId: string;
  /** Scene ids in file order — this is what powers linear fallthrough. */
  sceneOrder: string[];
  scenes: Map<string, Scene>;
  initialVars: VarBag;
  /** Resolved at `loadStory()` time; undefined for the last chapter. */
  next?: string;
}

/** The full, multi-chapter story, as assembled by `loadStory()`. */
export interface Story {
  chapters: Map<string, Chapter>;
  /** Chapter ids in play order. */
  chapterOrder: string[];
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------

/**
 * Everything about "where the player is and what they've done." This is
 * exactly what gets serialized by `save()` — mirrors ENGINE_SPEC.md's save
 * shape, plus a `vars` bag for general-purpose flavor bookkeeping (e.g.
 * `noticed = "eyes"`) that doesn't fit the affinity/memory/echo/keepsake
 * vocabulary but is still needed by the "which paragraph did they see"
 * pattern from NARRATIVE_DESIGN.md.
 */
export interface StoryState {
  vars: VarBag;
  affinity: Record<string, number>;
  memories: Record<string, VarValue>;
  echoChoices: Record<string, VarValue>;
  /** Ordered ids of collected keepsakes (insertion order preserved). */
  keepsakes: string[];
  /** id -> display title, for whatever "journal" UI lists them. */
  keepsakeTitles: Record<string, string>;
  /**
   * Ids of tap-puzzles (see NARRATIVE_DESIGN.md §8) solved so far, reported
   * via `GameEngine.reportPuzzleSolved()`. Exposed in scope as `puzzle.<id>`
   * (same pattern as `keepsake.<id>`) so chapters can author `@if puzzle.x`
   * callbacks — the puzzle's *narrative* effects stay in-story, the engine
   * only owns the boolean fact of "was this solved."
   */
  solvedPuzzles: string[];
  /** Hidden immersion metric. Clamped to [0, 10]. */
  readingFlow: number;
  completedChapters: string[];
}

export function createInitialState(initialVars: VarBag = {}): StoryState {
  return {
    vars: { ...initialVars },
    affinity: {},
    memories: {},
    echoChoices: {},
    keepsakes: [],
    keepsakeTitles: {},
    solvedPuzzles: [],
    readingFlow: 5,
    completedChapters: [],
  };
}

/** Serializable snapshot for persistence — matches ENGINE_SPEC.md's shape.
 *  Note: `vars`/`affinity`/.../`completedChapters` are the state *at scene
 *  entry* (before the current scene's body directives ran), not the live
 *  post-body state — see `GameEngine`'s `stateAtEntry` field for why. */
export interface SaveData {
  chapterId: string;
  sceneId: string;
  vars: VarBag;
  affinity: Record<string, number>;
  memories: Record<string, VarValue>;
  echoChoices: Record<string, VarValue>;
  keepsakes: string[];
  keepsakeTitles: Record<string, string>;
  solvedPuzzles: string[];
  readingFlow: number;
  completedChapters: string[];
  history: string[];
  /** Ids of `@once` choices already picked, so they stay hidden across a
   *  save/load. Optional for backward compatibility with saves written
   *  before this field existed — missing/undefined means "none used yet". */
  usedOnce?: string[];
}

// ---------------------------------------------------------------------------
// Runtime-facing (post-evaluation) shapes — what the UI actually renders
// ---------------------------------------------------------------------------

export interface RenderedChoice {
  index: number;
  id: string;
  label: string;
}

export interface RenderedScene {
  chapterId: string;
  chapterTitle: string;
  sceneId: string;
  title: string;
  /** Markdown text with directives stripped and {{...}} interpolated. */
  text: string;
  /** Authored choices, already filtered to only the visible/available ones. */
  choices: RenderedChoice[];
  /**
   * True when the player can advance with a single implicit "continue
   * reading" action — either because the scene authored no choices at all,
   * or because every authored choice is currently hidden (this is the
   * engine-level guarantee that stat-gating can never dead-end a reader).
   */
  canContinue: boolean;
  /** True when this is the last scene of its chapter. */
  isChapterEnd: boolean;
  /** True when this is the last scene of the last chapter. */
  isStoryEnd: boolean;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type EngineEventMap = {
  sceneEntered: RenderedScene;
  choiceSelected: { sceneId: string; choice: RenderedChoice };
  keepsakeUnlocked: { id: string; title: string };
  chapterCompleted: { chapterId: string };
  storyCompleted: RenderedScene;
};

export type EngineEventName = keyof EngineEventMap;
export type EngineListener<E extends EngineEventName> = (
  payload: EngineEventMap[E]
) => void;
