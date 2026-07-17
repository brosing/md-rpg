import { parseChapter } from "./parser";
import { loadStory } from "./engine";
import type { Chapter, Story } from "./types";

export { parseChapter } from "./parser";
export { loadStory, GameEngine } from "./engine";
export type { GameEngineOptions } from "./engine";
export { evaluate, evaluateBoolean } from "./expression";
export type {
  Chapter,
  ChapterMeta,
  ChoiceGroupNode,
  ChoiceNode,
  ConditionalBranch,
  ConditionalNode,
  EngineEventMap,
  EngineEventName,
  EngineListener,
  FlowNode,
  GotoNode,
  KeepsakeNode,
  RenderedChoice,
  RenderedScene,
  SaveData,
  Scene,
  SetNode,
  Story,
  StoryNode,
  StoryState,
  TextNode,
  VarBag,
  VarValue,
} from "./types";
export { createInitialState } from "./types";

/**
 * Convenience one-shot helper: parse a set of chapter markdown sources
 * (in play order) and stitch them straight into a `Story`. Equivalent to
 * calling `parseChapter` per file and passing the results to `loadStory`
 * yourself — reach for that instead if you need to inspect/modify
 * individual `Chapter`s before assembling the story (e.g. lazy-loading
 * chapters one at a time).
 */
export function parseStory(chapterSources: { id?: string; markdown: string }[]): Story {
  const chapters: Chapter[] = chapterSources.map((source) =>
    parseChapter(source.markdown, source.id)
  );
  return loadStory(chapters);
}
