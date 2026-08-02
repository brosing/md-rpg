# md-rpg

Headless runtime for interactive fictions authored entirely in Markdown, aim to capable of building from simple interactive fictions to text based RPG. Parses Markdown chapters into an AST, runs them through a state machine (`GameEngine`) that handles choice gates, variables, and saves, and emits events for a presentation layer to render — no UI, audio, or platform code included.

Built for [_The Boy Who Collected Silence_](https://bellwood.mnmls.net); factored out as a standalone package so the engine can drive other Markdown-authored interactive fiction too.

## Usage

```ts
import { parseStory, GameEngine } from "md-rpg";

const story = parseStory([{ id: "ch1", markdown: chapterOneSource }]);
const engine = new GameEngine(story);

engine.on("sceneEntered", (scene) => {
  // render scene.text, scene.choices, ...
});

engine.choose(0); // pick a rendered choice by index
engine.continueReading(); // or advance the implicit "keep reading" affordance
```

## Authoring model

Chapters are Markdown with YAML frontmatter. Scenes are `# Heading {#anchor}` blocks. Directives: `@set`, `@if/@elseif/@else/@endif`, `@goto`, `@once`, `@keepsake "..."`, `@echo`, `@flow`. Choices: `- [Label](#target) @set ...`. State is namespaced (`affinity.*`, `memory.*`, `echo.*` route to dedicated stores; everything else lands in a generic vars bag).

Save/load semantics and the event contract are summarized in the next section; the authoritative definitions are the doc comments in `src/types.ts` and `src/engine.ts`.

## Save/load & the event contract

The engine emits five named events (subscribe with `engine.on(name, listener)`; each returns an unsubscribe function):

| Event | Payload |
| --- | --- |
| `sceneEntered` | The `RenderedScene` just entered — text with directives stripped and `{{...}}` interpolated, visible choices, `canContinue`/chapter-end/story-end flags |
| `choiceSelected` | `{ sceneId, choice }` — the picked `RenderedChoice` |
| `keepsakeUnlocked` | `{ id, title }` — first-time collection only (deduped) |
| `chapterCompleted` | `{ chapterId }` |
| `storyCompleted` | The final `RenderedScene` |

`engine.save()` returns a `SaveData` snapshot: current position (`chapterId`, `sceneId`), the full story state (`vars`, `affinity`, `memories`, `echoChoices`, `keepsakes` + titles, `solvedPuzzles`, `readingFlow`, `completedChapters`), the scene `history`, and the ids of `@once` choices already used. Pass it back via `engine.load(save)` or `new GameEngine(story, { resumeFrom: save })`.

Replay safety: saves serialize the state *as it was when the reader entered the current scene* (`stateAtEntry`), not the live post-body state — so resuming replays the scene's directives exactly once total and never double-applies non-idempotent effects like `@flow ±1`. See the `stateAtEntry` field doc in `src/engine.ts` for the full rationale. Persistence itself (where the save blob lives, versioning, migrations) is the host app's responsibility.

## Strengths

- **Human-authorable, diffable content.** Stories are plain Markdown — writers edit `.md` files directly, no DSL/IDE required, and every content change is a clean git diff.
- **Headless and platform-agnostic.** Zero React/DOM/Capacitor knowledge in `src/`; the same engine can drive a web app, a native WebView shell, a CLI, or a terminal client — it only emits events and reads Markdown.
- **Safe expression evaluation.** `expression.ts` is a hand-rolled tokenizer/parser, deliberately not `eval`/`new Function` — untrusted or community-authored story files can't reach host objects or globals.
- **No dead ends by construction.** `computeRender`'s `canContinue` guarantee means stat-gating can shrink a scene's choice list but can never strand the reader with zero options — a real design invariant, not just a convention.
- **Correct, replay-safe saves.** `GameEngine` snapshots `stateAtEntry` separately from live `state` specifically so `load()`/resume never double-applies a scene body's directives (see the `stateAtEntry` field doc in `engine.ts`) — a subtlety most homegrown VN engines get wrong.
- **Build-time content validation.** `loadStory()` rejects dangling `@goto`/choice targets and duplicate scene/chapter ids before a single scene is ever rendered — authoring mistakes surface at build time, not mid-playthrough.
- **Structured relationship/memory primitives for free.** The `affinity.*`/`memory.*`/`echo.*`/`keepsake.*` namespaces give you NPC-affinity tracking, flag memories, dialogue-echo callbacks, and a de-duplicated collectibles list, all reusing the same `@set`/`@if`/`{{interpolation}}` machinery — no extra API surface.
- **Tiny and dependency-free.** No runtime dependencies at all (`tsx`/`typescript` are dev-only); easy to audit, easy to tree-shake, cheap to embed inside a larger engine.

## Limitations

- **Scalar-only state.** `VarValue` is `string | number | boolean` — no arrays, objects, or nested records. Anything list-like (an inventory, a party roster) has to be flattened into individually-named vars (`item.sword.qty`); the engine has no notion of iterating "every item the player owns."
- **No loops or generative content.** There's no `@each`/`@for` over story nodes or expressions — every choice and branch is hand-authored. Dynamic-length menus (equip screens, loot tables, shop lists) aren't expressible without generating Markdown ahead of time.
- **No randomness.** The expression grammar has no RNG primitive — dice rolls or randomized outcomes have to be computed outside the engine and piped in via `@set`, which breaks the "engine owns all game logic" boundary and makes saves non-reproducible unless the caller manages a seed itself.
- **No numeric helper functions.** No `min`/`max`/`floor`/`clamp`/`round` in expressions — any damage formula or stat clamping (beyond the hardcoded `[0, 10]` Reading Flow clamp) has to happen outside the engine.
- **No first-class combat/inventory/turn model.** `affinity` is a per-NPC feelings score, not a combat stat; there's no HP, turn order, or battle loop primitive of any kind.
- **Global scene-id namespace.** Scene ids must be unique across the *entire* story, not just within a chapter (`validateStory` enforces this) — a burden once a game has hundreds of rooms across many acts.
- **Re-entering a scene re-runs its body.** `@goto`/choices back into an already-visited scene re-execute its `@set`/`@keepsake`/`@flow` directives unless the author remembers `@once` — fine for a linear novel visited once per scene, risky for a hub map (town square, shop) meant to be revisited freely.
- **No user-defined functions/macros.** A repeated formula (e.g. a damage calculation) has to be copy-pasted inline into every `@set`/`@if` that needs it — no way to define it once.
- **Single save shape, no versioning.** `SaveData` has one fixed shape with no schema version field; forward-compatible save migrations are entirely the host app's problem.

## How to use this package

As shipped, currently `md-rpg` is a strong fit for anything closer to a **visual novel / branching-dialogue game** than a stat-heavy RPG: relationship sims (`affinity.*` is a ready-made NPC-feelings tracker), memory-driven narratives (`memory.*`, `echo.*` for callback dialogue), collectible/journal mechanics (`keepsake.*`), or any story-first mobile/web app that needs to ship as static, offline-first content.

Typical integration:

```ts
import { parseStory, GameEngine } from "md-rpg";

const story = parseStory(chapterFiles); // read at build time, ship as static text
const engine = new GameEngine(story, { resumeFrom: savedGame });
engine.on("sceneEntered", render);
engine.on("keepsakeUnlocked", showToast);
```

- **Embed it as a narrative layer inside a bigger engine.** Because it's headless and dependency-free, you can use `md-rpg` purely for dialogue/cutscenes/relationship state inside a larger game (Phaser, PixiJS, a custom canvas engine) while movement, combat, and rendering live elsewhere — `GameEngine`'s events are the seam.
- **Reuse the namespace pattern generally.** `affinity`/`memory`/`echo` aren't specific to this story; they're a decent lightweight relationship-and-memory system for any dialogue-heavy project, even outside pure interactive fiction.
- **Lean on it for testable, deterministic content.** Since evaluation is synchronous and side-effect-free, full playthroughs are snapshot-testable — see `src/__tests__/engine.test.ts` for the pattern this repo already uses (state-at-entry semantics, `@once` persistence, interpolation-under-filtering).

## Roadmap: what it would take to support a text-based RPG

The engine's philosophy — "expose primitives, don't hardcode game concepts" (see `ChoiceNode`'s doc comment: no generic external variable-poking method) — is worth preserving. The additions below are in that spirit: give authors more primitives, don't bake in "combat" or "inventory" as engine-level concepts unless doing so is the only way to make the primitive usable.

1. **Richer value types.** Extend beyond scalar `VarValue`, or add a parallel keyed-collection store (item id → `{ qty, ...meta }`), with expression-grammar support for property/index access. This unlocks a real inventory and party stat blocks instead of flattened var names.
2. **Seeded RNG as an expression primitive.** A `roll(n, sides)` / `random(min, max)` function, with the seed captured in `SaveData` — keeps combat/loot randomness in-engine (so it stays deterministic and replay-safe) instead of pushed out to the presentation layer.
3. **Numeric helper functions in the expression grammar.** `min`, `max`, `floor`, `ceil`, `clamp`, `round` — table stakes for damage formulas and stat bounds once you're past a single hardcoded Reading Flow clamp.
4. **A stats/attributes namespace with built-in bounds**, mirroring how `readingFlow` is already clamped to `[0, 10]` in `commitFlow` — e.g. `stat.<name>` with an author-declared min/max instead of every HP/mana var needing manual clamping in every `@set`.
5. **An items/inventory store next to `keepsake`** — same dedup-list pattern `keepsake.*` already uses, but with quantities and metadata (`@item add "sword" x1`, `item.sword.qty` in scope) instead of a boolean membership check.
6. **A loop/generator construct for choices** (`@each item in inventory` rendering one choice per entry) — needed for any dynamically-sized menu (equip screen, shop, loot list) without hand-authoring every possible combination.
7. **Chapter-scoped or zone-scoped scene ids**, and an explicit way to mark a scene "revisitable" so re-entering it (a hub, a shop) doesn't re-fire one-time `@set`/`@keepsake` effects unless the author opts in with `@once` — today the global id namespace and re-run-on-reentry behavior both assume a mostly-linear novel, not a freely-explorable map.
8. **User-defined expression macros** (`@def damage = strength * 2 - enemy.defense`) so a formula used across many scenes is written once, not copy-pasted.
9. **Save-data versioning.** A `SaveData.version` field plus a migration hook — a long-lived RPG's save shape will evolve; today that's entirely the host app's problem.

None of these require abandoning the current architecture — the parser/AST/event-bus shape and the "engine never assumes real-world time or reaches into the UI" boundary (see `types.ts`'s module doc) hold up fine; it's the expression grammar and the state-shape vocabulary (scalars + four fixed namespaces) that would need to grow.

## Development

This package ships raw TypeScript: `main`/`types`/`exports` point at `src/index.ts`, so consumers can pull it straight from git (e.g. `"md-rpg": "github:brosing/md-rpg#<commit>"` in `package.json`) and transpile it themselves — in Next.js that means adding `transpilePackages: ["md-rpg"]`. No build step is needed to consume it from git. `pnpm build` (plain `tsc`) only matters for producing the `dist/` that `publishConfig` points npm consumers at when the package is published.

```bash
pnpm test    # node:test, via tsx
pnpm build   # emit dist/ (ESM + .d.ts)
```
