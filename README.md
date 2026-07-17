# md-rpg

Headless runtime for interactive novels authored entirely in Markdown. Parses Markdown chapters into an AST, runs them through a state machine (`GameEngine`) that handles choice gates, variables, and saves, and emits events for a presentation layer to render — no UI, audio, or platform code included.

Built for [_The Boy Who Collected Silence_](https://github.com/brosing/the-boy-who-collected-silence); factored out as a standalone package so the engine can drive other Markdown-authored interactive fiction too.

## Install

```bash
npm install md-rpg
```

## Usage

```ts
import { parseStory, GameEngine } from "md-rpg";

const story = parseStory([{ id: "ch1", markdown: chapterOneSource }]);
const engine = new GameEngine(story);

engine.on("sceneEntered", (scene) => {
  // render scene.text, scene.choices, ...
});

engine.selectChoice(choiceId);
```

## Authoring model

Chapters are Markdown with YAML frontmatter. Scenes are `# Heading {#anchor}` blocks. Directives: `@set`, `@if/@elseif/@else/@endif`, `@goto`, `@once`, `@keepsake "..."`, `@echo`, `@flow`. Choices: `- [Label](#target) @set ...`. State is namespaced (`affinity.*`, `memory.*`, `echo.*` route to dedicated stores; everything else lands in a generic vars bag).

Full spec, including save/load semantics and the event contract: see [`ENGINE_SPEC.md`](https://github.com/brosing/the-boy-who-collected-silence/blob/main/docs/ENGINE_SPEC.md) in the game repo this engine was extracted from.

## Development

This package is consumed as workspace source (`src/`) by its host app during development — no build step required there. `pnpm build` (plain `tsc`) only matters for producing the `dist/` that gets published to npm.

```bash
pnpm test    # node:test, via tsx
pnpm build   # emit dist/ (ESM + .d.ts)
```
