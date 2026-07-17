import { evaluate, evaluateBoolean } from "./expression";
import type {
  Chapter,
  ChoiceNode,
  EngineEventName,
  EngineListener,
  RenderedChoice,
  RenderedScene,
  SaveData,
  Scene,
  Story,
  StoryNode,
  StoryState,
  VarBag,
  VarValue,
} from "./types";
import { createInitialState } from "./types";

const INTERPOLATE_RE = /\{\{\s*([\w.]+)\s*\}\}/g;

function interpolate(text: string, scope: VarBag): string {
  return text.replace(INTERPOLATE_RE, (_, name: string) =>
    Object.prototype.hasOwnProperty.call(scope, name) ? String(scope[name]) : ""
  );
}

/**
 * Merge every namespaced store into one flat lookup for expression
 * evaluation and interpolation, so `@if`/`@set`/`{{...}}` never need to
 * know that `affinity`, `memory`, and `echo` are stored separately from
 * generic `vars` — see the module doc in types.ts for why.
 */
function buildScope(state: StoryState): VarBag {
  const scope: VarBag = { ...state.vars };
  for (const [k, v] of Object.entries(state.affinity)) scope[`affinity.${k}`] = v;
  for (const [k, v] of Object.entries(state.memories)) scope[`memory.${k}`] = v;
  for (const [k, v] of Object.entries(state.echoChoices)) scope[`echo.${k}`] = v;
  for (const id of state.keepsakes) scope[`keepsake.${id}`] = true;
  // Puzzle ids are hyphenated slugs (e.g. "ch04-signpost"), but the
  // expression tokenizer's identifier grammar doesn't include `-` (it's the
  // subtraction operator), so a bare `@if puzzle.ch04-signpost` would
  // silently parse as `puzzle.ch04 - signpost` and always evaluate falsy.
  // Expose puzzle facts under an underscored key instead — authors write
  // `@if puzzle.ch04_signpost`.
  for (const id of state.solvedPuzzles) scope[`puzzle.${id.replace(/-/g, "_")}`] = true;
  scope.flow = state.readingFlow;
  return scope;
}

/** Route a `@set name = ...` write to the right store based on its prefix. */
function commitSet(state: StoryState, name: string, value: VarValue): void {
  if (name.startsWith("affinity.")) {
    state.affinity[name.slice("affinity.".length)] = Number(value);
  } else if (name.startsWith("memory.")) {
    state.memories[name.slice("memory.".length)] = value;
  } else if (name.startsWith("echo.")) {
    state.echoChoices[name.slice("echo.".length)] = value;
  } else {
    state.vars[name] = value;
  }
}

function commitKeepsake(state: StoryState, id: string, title: string): boolean {
  if (state.keepsakes.includes(id)) return false; // already collected — no-op, no duplicate event
  state.keepsakes.push(id);
  state.keepsakeTitles[id] = title;
  return true;
}

function commitPuzzleSolved(state: StoryState, id: string): boolean {
  if (state.solvedPuzzles.includes(id)) return false; // already solved — no-op
  state.solvedPuzzles.push(id);
  return true;
}

function commitFlow(state: StoryState, delta: number): void {
  state.readingFlow = Math.max(0, Math.min(10, state.readingFlow + delta));
}

// ---------------------------------------------------------------------------
// Walking a scene's node tree
// ---------------------------------------------------------------------------

interface WalkResult {
  text: string[];
  choices: ChoiceNode[] | null;
  redirectTo: string | null;
  unlockedKeepsakes: { id: string; title: string }[];
}

function runNodes(nodes: StoryNode[], state: StoryState, out: WalkResult): void {
  for (const node of nodes) {
    if (out.redirectTo || out.choices) return;
    const scope = buildScope(state);

    switch (node.type) {
      case "text":
        out.text.push(interpolate(node.content, scope));
        break;
      case "set":
        commitSet(state, node.name, evaluate(node.expression, scope) as VarValue);
        break;
      case "keepsake":
        if (commitKeepsake(state, node.id, node.title)) {
          out.unlockedKeepsakes.push({ id: node.id, title: node.title });
        }
        break;
      case "flow":
        commitFlow(state, node.delta);
        break;
      case "goto":
        out.redirectTo = node.target;
        return;
      case "conditional": {
        const branch =
          node.branches.find((b) => b.condition === undefined || evaluateBoolean(b.condition, scope)) ??
          null;
        if (branch) runNodes(branch.body, state, out);
        break;
      }
      case "choices":
        out.choices = node.choices;
        return;
    }
  }
}

// ---------------------------------------------------------------------------
// Validation — run once at load time so authoring mistakes surface early
// ---------------------------------------------------------------------------

function walkAllNodes(nodes: StoryNode[], visit: (n: StoryNode) => void): void {
  for (const node of nodes) {
    visit(node);
    if (node.type === "conditional") {
      for (const branch of node.branches) walkAllNodes(branch.body, visit);
    }
  }
}

function validateStory(story: Story): void {
  const allSceneIds = new Set<string>();
  for (const chapter of story.chapters.values()) {
    for (const id of chapter.sceneOrder) {
      if (allSceneIds.has(id)) {
        throw new Error(
          `md-rpg: scene id "${id}" is used in more than one chapter — scene ids must be unique across the whole story.`
        );
      }
      allSceneIds.add(id);
    }
  }

  for (const chapter of story.chapters.values()) {
    if (chapter.next !== undefined && !story.chapters.has(chapter.next)) {
      throw new Error(
        `md-rpg: chapter "${chapter.id}" declares next="${chapter.next}", which does not exist.`
      );
    }
    for (const scene of chapter.scenes.values()) {
      walkAllNodes(scene.body, (node) => {
        if (node.type === "goto" && !allSceneIds.has(node.target)) {
          throw new Error(
            `md-rpg: @goto target "${node.target}" (in chapter "${chapter.id}", scene "${scene.id}") does not exist.`
          );
        }
        if (node.type === "choices") {
          for (const choice of node.choices) {
            if (!allSceneIds.has(choice.target)) {
              throw new Error(
                `md-rpg: choice "${choice.label}" (in chapter "${chapter.id}", scene "${scene.id}") points to "#${choice.target}", which does not exist.`
              );
            }
          }
        }
      });
    }
  }
}

/** Stitch parsed chapters into a playable `Story`, in the given order. */
export function loadStory(chapters: Chapter[]): Story {
  if (chapters.length === 0) {
    throw new Error("md-rpg: loadStory() needs at least one chapter.");
  }
  const chapterMap = new Map<string, Chapter>();
  const chapterOrder: string[] = [];
  for (let i = 0; i < chapters.length; i++) {
    const chapter = chapters[i] as Chapter;
    if (chapterMap.has(chapter.id)) {
      throw new Error(`md-rpg: duplicate chapter id "${chapter.id}".`);
    }
    // Default `next` to positional order unless the author overrode it.
    const resolvedNext = chapter.next ?? chapters[i + 1]?.id;
    chapterMap.set(chapter.id, { ...chapter, next: resolvedNext });
    chapterOrder.push(chapter.id);
  }
  const story: Story = { chapters: chapterMap, chapterOrder };
  validateStory(story);
  return story;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function findChapterOf(story: Story, sceneId: string): Chapter | undefined {
  for (const chapter of story.chapters.values()) {
    if (chapter.scenes.has(sceneId)) return chapter;
  }
  return undefined;
}

interface ComputedRender {
  rendered: RenderedScene;
  liveChoiceNodes: ChoiceNode[];
  unlockedKeepsakes: { id: string; title: string }[];
  justCompletedChapters: string[];
}

function computeRender(story: Story, sceneId: string, state: StoryState, depth = 0): ComputedRender {
  if (depth > 50) {
    throw new Error("md-rpg: too many chained @goto redirects (possible infinite loop).");
  }
  const chapter = findChapterOf(story, sceneId);
  if (!chapter) throw new Error(`md-rpg: scene "${sceneId}" does not exist in any chapter.`);
  const scene = chapter.scenes.get(sceneId) as Scene;

  const out: WalkResult = { text: [], choices: null, redirectTo: null, unlockedKeepsakes: [] };
  runNodes(scene.body, state, out);

  if (out.redirectTo) {
    const next = computeRender(story, out.redirectTo, state, depth + 1);
    const mergedText = [out.text.join("\n\n"), next.rendered.text].filter((s) => s.length > 0).join("\n\n");
    return {
      ...next,
      rendered: { ...next.rendered, text: mergedText },
      unlockedKeepsakes: [...out.unlockedKeepsakes, ...next.unlockedKeepsakes],
    };
  }

  const liveChoiceNodes = (out.choices ?? []).filter((c) => evaluateBoolean(c.condition, buildScope(state)));

  const choices: RenderedChoice[] = liveChoiceNodes.map((c, index) => ({
    index,
    id: c.id,
    label: interpolate(c.label, buildScope(state)),
  }));

  const idx = chapter.sceneOrder.indexOf(sceneId);
  const isChapterEnd = idx === chapter.sceneOrder.length - 1;
  const isStoryEnd = isChapterEnd && !chapter.next;

  // Linear-fallthrough guarantee: a scene "can continue" whenever there's
  // somewhere to go and either no authored choices exist, or all of them
  // are currently hidden — stat-gating can shrink the choice list, but it
  // can never dead-end the reader.
  const canContinue = choices.length === 0 && !isStoryEnd;

  const justCompletedChapters =
    isChapterEnd && !state.completedChapters.includes(chapter.id) ? [chapter.id] : [];

  return {
    rendered: {
      chapterId: chapter.id,
      chapterTitle: chapter.meta.title ?? chapter.id,
      sceneId: scene.id,
      title: scene.title,
      text: out.text.join("\n\n"),
      choices,
      canContinue,
      isChapterEnd,
      isStoryEnd,
    },
    liveChoiceNodes,
    unlockedKeepsakes: out.unlockedKeepsakes,
    justCompletedChapters,
  };
}

function nextSceneAfter(story: Story, chapter: Chapter, sceneId: string): string | undefined {
  const idx = chapter.sceneOrder.indexOf(sceneId);
  const nextInChapter = chapter.sceneOrder[idx + 1];
  if (nextInChapter) return nextInChapter;
  if (chapter.next) return story.chapters.get(chapter.next)?.startSceneId;
  return undefined;
}

/**
 * Wraps `computeRender` with the one piece of filtering it can't do on its
 * own: `@once` identity lives on the `GameEngine` instance (it must survive
 * independently of any single render pass), not inside `StoryState`.
 */
function computeRenderFiltered(
  story: Story,
  sceneId: string,
  state: StoryState,
  usedOnce: ReadonlySet<string>
): ComputedRender {
  const first = computeRender(story, sceneId, state);
  const filteredLive = first.liveChoiceNodes.filter((c) => !c.once || !usedOnce.has(c.id));

  if (filteredLive.length === first.liveChoiceNodes.length) return first;

  const canContinue = filteredLive.length === 0 && !first.rendered.isStoryEnd;
  const scope = buildScope(state);
  const choices: RenderedChoice[] = filteredLive.map((c, index) => ({
    index,
    id: c.id,
    label: interpolate(c.label, scope),
  }));

  return {
    ...first,
    liveChoiceNodes: filteredLive,
    rendered: { ...first.rendered, choices, canContinue },
  };
}

// ---------------------------------------------------------------------------
// GameEngine
// ---------------------------------------------------------------------------

export interface GameEngineOptions {
  startChapterId?: string;
  startSceneId?: string;
  initialState?: Partial<StoryState>;
  resumeFrom?: SaveData;
}

type EventPayload<E extends EngineEventName> = Parameters<EngineListener<E>>[0];

/**
 * Drives a `Story` end to end. Public API is intentionally small — per
 * GAME_DESIGN.md's "less is more" pillar, there is no generic
 * external variable-poking method; every state change flows through an
 * authored choice or an in-story directive, so "the story remembers the
 * player" rather than "the UI reached in and changed something."
 */
export class GameEngine {
  private readonly story: Story;
  private state: StoryState;
  private sceneId: string;
  private history: string[];
  private usedOnce: Set<string>;
  private liveChoiceNodes: ChoiceNode[] = [];
  private rendered!: RenderedScene;
  private listeners: { [K in EngineEventName]?: Set<EngineListener<K>> } = {};
  /**
   * A clone of `state` taken immediately before the *current* scene's body
   * last ran — i.e. "state as it was when the reader arrived here," before
   * any `@set`/`@flow`/`@keepsake` in this scene's body (or a `@goto` chain
   * off it) executed. `save()` serializes this instead of the live `state`
   * so that `load()`/`resumeFrom` replay the scene body exactly once total:
   * without this, every "Continue reading" re-ran the landing scene's body
   * on top of state that already reflected it, double-applying anything
   * non-idempotent (most concretely `@flow ±1`, drifting Reading Flow by
   * one full point per relaunch on any scene that uses it).
   */
  private stateAtEntry!: StoryState;

  constructor(story: Story, options: GameEngineOptions = {}) {
    this.story = story;

    if (options.resumeFrom) {
      const save = options.resumeFrom;
      this.state = {
        vars: { ...save.vars },
        affinity: { ...save.affinity },
        memories: { ...save.memories },
        echoChoices: { ...save.echoChoices },
        keepsakes: [...save.keepsakes],
        keepsakeTitles: { ...save.keepsakeTitles },
        solvedPuzzles: [...save.solvedPuzzles],
        readingFlow: save.readingFlow,
        completedChapters: [...save.completedChapters],
      };
      this.sceneId = save.sceneId;
      this.history = [...save.history];
      this.usedOnce = new Set(save.usedOnce ?? []);
    } else {
      const startChapter = options.startChapterId
        ? (story.chapters.get(options.startChapterId) as Chapter)
        : (story.chapters.get(story.chapterOrder[0] as string) as Chapter);
      if (!startChapter) throw new Error("md-rpg: could not resolve a start chapter.");
      this.sceneId = options.startSceneId ?? startChapter.startSceneId;
      this.state = createInitialState({ ...startChapter.initialVars, ...(options.initialState?.vars ?? {}) });
      this.history = [this.sceneId];
      this.usedOnce = new Set();
    }

    this.stateAtEntry = this.snapshotState();
    this.recompute();
  }

  /** Shallow-clone every store in `state` into a new, independent snapshot.
   *  Shallow is enough: every commit* helper writes through to the *current*
   *  store objects (e.g. `state.affinity[key] = x`), never reassigns them,
   *  so a snapshot's per-store copies are safe from later in-place edits. */
  private snapshotState(): StoryState {
    return {
      vars: { ...this.state.vars },
      affinity: { ...this.state.affinity },
      memories: { ...this.state.memories },
      echoChoices: { ...this.state.echoChoices },
      keepsakes: [...this.state.keepsakes],
      keepsakeTitles: { ...this.state.keepsakeTitles },
      solvedPuzzles: [...this.state.solvedPuzzles],
      readingFlow: this.state.readingFlow,
      completedChapters: [...this.state.completedChapters],
    };
  }

  get currentScene(): RenderedScene {
    return this.rendered;
  }

  get storyState(): StoryState {
    return JSON.parse(JSON.stringify(this.state)) as StoryState;
  }

  get path(): string[] {
    return [...this.history];
  }

  /** Pick an authored choice by its rendered index. */
  choose(index: number): void {
    const node = this.liveChoiceNodes[index];
    if (!node) throw new Error(`md-rpg: no choice at index ${index} in scene "${this.sceneId}".`);

    this.emit("choiceSelected", {
      sceneId: this.sceneId,
      choice: { index, id: node.id, label: node.label },
    });

    for (const s of node.sets) {
      commitSet(this.state, s.name, evaluate(s.expression, buildScope(this.state)) as VarValue);
    }
    if (node.once) this.usedOnce.add(node.id);
    this.navigate(node.target);
  }

  /** Advance via the implicit "keep reading" affordance. Only valid when `currentScene.canContinue`. */
  continueReading(): void {
    if (!this.rendered.canContinue) {
      throw new Error(`md-rpg: scene "${this.sceneId}" has no implicit continue available.`);
    }
    const chapter = findChapterOf(this.story, this.sceneId) as Chapter;
    const next = nextSceneAfter(this.story, chapter, this.sceneId);
    if (!next) throw new Error("md-rpg: nowhere to continue to (this should be unreachable).");
    this.navigate(next);
  }

  /** Jump directly to a scene id — e.g. a chapter-select / table-of-contents UI. */
  goto(sceneId: string): void {
    if (!findChapterOf(this.story, sceneId)) {
      throw new Error(`md-rpg: scene "${sceneId}" does not exist.`);
    }
    this.navigate(sceneId);
  }

  /**
   * Report that the presentation layer detected rushed/skipped reading
   * (e.g. several very fast advances in a row). The engine — not the UI —
   * owns the scoring rule for what that costs; this keeps the engine
   * deterministic and free of any real wall-clock/timing knowledge.
   */
  reportSkip(): void {
    commitFlow(this.state, -1);
  }

  /**
   * Report that the presentation layer's `<TapPuzzle>` confirmed a correct
   * solve for the puzzle with this id. Fixed `+1` Reading Flow, deduped —
   * see the "Reading Flow" section of ENGINE_SPEC.md for why this doesn't
   * take an arbitrary vars payload: puzzle *narrative* effects stay
   * authored in-story via `@if puzzle.<id>`, not injected from outside.
   */
  reportPuzzleSolved(id: string): void {
    if (!commitPuzzleSolved(this.state, id)) return;
    commitFlow(this.state, 1);
  }

  /** Serializes `stateAtEntry` (not the live, post-body `state`) — see the
   *  field doc on `stateAtEntry` for why. */
  save(): SaveData {
    return {
      chapterId: this.rendered.chapterId,
      sceneId: this.sceneId,
      vars: { ...this.stateAtEntry.vars },
      affinity: { ...this.stateAtEntry.affinity },
      memories: { ...this.stateAtEntry.memories },
      echoChoices: { ...this.stateAtEntry.echoChoices },
      keepsakes: [...this.stateAtEntry.keepsakes],
      keepsakeTitles: { ...this.stateAtEntry.keepsakeTitles },
      solvedPuzzles: [...this.stateAtEntry.solvedPuzzles],
      readingFlow: this.stateAtEntry.readingFlow,
      completedChapters: [...this.stateAtEntry.completedChapters],
      history: [...this.history],
      usedOnce: [...this.usedOnce],
    };
  }

  load(save: SaveData): void {
    this.state = {
      vars: { ...save.vars },
      affinity: { ...save.affinity },
      memories: { ...save.memories },
      echoChoices: { ...save.echoChoices },
      keepsakes: [...save.keepsakes],
      keepsakeTitles: { ...save.keepsakeTitles },
      solvedPuzzles: [...save.solvedPuzzles],
      readingFlow: save.readingFlow,
      completedChapters: [...save.completedChapters],
    };
    this.sceneId = save.sceneId;
    this.history = [...save.history];
    this.usedOnce = new Set(save.usedOnce ?? []);
    this.stateAtEntry = this.snapshotState();
    this.recompute();
  }

  /** Restart the story from the top, clearing variables and history. */
  restart(options: { startChapterId?: string; startSceneId?: string; initialState?: Partial<StoryState> } = {}): void {
    const startChapter = options.startChapterId
      ? (this.story.chapters.get(options.startChapterId) as Chapter)
      : (this.story.chapters.get(this.story.chapterOrder[0] as string) as Chapter);
    if (!startChapter) throw new Error("md-rpg: could not resolve a start chapter.");
    this.sceneId = options.startSceneId ?? startChapter.startSceneId;
    this.state = createInitialState({ ...startChapter.initialVars, ...(options.initialState?.vars ?? {}) });
    this.history = [this.sceneId];
    this.usedOnce = new Set();
    this.stateAtEntry = this.snapshotState();
    this.recompute();
  }


  on<E extends EngineEventName>(event: E, listener: EngineListener<E>): () => void {
    const set = (this.listeners[event] ??= new Set() as never);
    (set as Set<EngineListener<E>>).add(listener);
    return () => {
      (this.listeners[event] as Set<EngineListener<E>> | undefined)?.delete(listener);
    };
  }

  private navigate(sceneId: string): void {
    this.sceneId = sceneId;
    this.history.push(sceneId);
    // Snapshot before recompute() runs the new scene's body — this becomes
    // "state at entry" for save() until the next navigate()/load()/restart().
    this.stateAtEntry = this.snapshotState();
    this.recompute();
  }

  private recompute(): void {
    const { rendered, liveChoiceNodes, unlockedKeepsakes, justCompletedChapters } = computeRenderFiltered(
      this.story,
      this.sceneId,
      this.state,
      this.usedOnce
    );
    this.sceneId = rendered.sceneId;
    this.rendered = rendered;
    this.liveChoiceNodes = liveChoiceNodes;

    for (const k of unlockedKeepsakes) this.emit("keepsakeUnlocked", k);

    for (const chapterId of justCompletedChapters) {
      this.state.completedChapters.push(chapterId);
      this.emit("chapterCompleted", { chapterId });
    }

    this.emit("sceneEntered", rendered);

    if (rendered.isStoryEnd) this.emit("storyCompleted", rendered);
  }

  private emit<E extends EngineEventName>(event: E, payload: EventPayload<E>): void {
    const set = this.listeners[event] as Set<EngineListener<E>> | undefined;
    if (!set) return;
    for (const listener of set) listener(payload as never);
  }
}
