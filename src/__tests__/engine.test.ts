import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { GameEngine, parseStory } from "../index";

const FLOW_CHAPTER = `---
title: Flow Test
chapter: ch1
---

# Scene One {#s1}
Hello.

- [Go](#s2)

# Scene Two {#s2}
@flow +1
World.

# Scene Three {#s3}
The end.
`;

const ONCE_CHAPTER = `---
title: Once Test
chapter: ch1
---

# Loop {#loop}
Loop text.

- [Once path](#loop) @once
- [Stay](#done)

# Done {#done}
Done.
`;

const INTERPOLATE_CHAPTER = `---
title: Interpolate Test
chapter: ch1
vars:
  name: Wanderer
---

# Interp {#interp}
Text.

- [Skip](#interp) @once
- [Greet {{name}}](#interp)
`;

describe("GameEngine save/load — state-at-entry semantics (C1)", () => {
  it("does not double-apply a scene body's @flow when resuming from a save", () => {
    const story = parseStory([{ id: "ch1", markdown: FLOW_CHAPTER }]);
    const engine = new GameEngine(story);

    assert.equal(engine.storyState.readingFlow, 5, "starts at the default flow");

    engine.choose(0); // s1 -> s2, running s2's `@flow +1`
    assert.equal(engine.storyState.readingFlow, 6, "flow bumped once on first entry");

    const save = engine.save();

    // Resuming from this save must reproduce the same post-body state —
    // not re-run s2's body on top of state that already reflects it.
    const resumed = new GameEngine(story, { resumeFrom: save });
    assert.equal(
      resumed.storyState.readingFlow,
      6,
      "resuming replays the landing scene's body exactly once",
    );
  });

  it("stays stable across repeated load() calls on the same save (simulated relaunches)", () => {
    const story = parseStory([{ id: "ch1", markdown: FLOW_CHAPTER }]);
    const engine = new GameEngine(story);
    engine.choose(0);
    const save = engine.save();

    for (let i = 0; i < 5; i++) {
      engine.load(save);
      assert.equal(
        engine.storyState.readingFlow,
        6,
        `flow stable after load() #${i + 1}`,
      );
      assert.deepEqual(
        engine.save(),
        save,
        `re-saving immediately after load() #${i + 1} reproduces the same save`,
      );
    }
  });
});

describe("GameEngine @once persistence (M1)", () => {
  it("keeps a used @once choice hidden after save/resume", () => {
    const story = parseStory([{ id: "ch1", markdown: ONCE_CHAPTER }]);
    const engine = new GameEngine(story);

    assert.equal(engine.currentScene.choices.length, 2);
    engine.choose(0); // "Once path" — self-loops back to "loop"

    assert.equal(engine.currentScene.sceneId, "loop");
    assert.equal(
      engine.currentScene.choices.length,
      1,
      "once-used choice is hidden immediately",
    );
    assert.equal(engine.currentScene.choices[0]?.label, "Stay");

    const save = engine.save();
    assert.ok(save.usedOnce?.includes("loop::0"), "usedOnce is persisted in the save");

    const resumed = new GameEngine(story, { resumeFrom: save });
    assert.equal(
      resumed.currentScene.choices.length,
      1,
      "once-used choice stays hidden after resuming from a save",
    );
    assert.equal(resumed.currentScene.choices[0]?.label, "Stay");
  });

  it("old saves without a usedOnce field still load (backward compatibility)", () => {
    const story = parseStory([{ id: "ch1", markdown: ONCE_CHAPTER }]);
    const engine = new GameEngine(story);
    engine.choose(0);
    const save = engine.save();
    delete (save as { usedOnce?: string[] }).usedOnce;

    const resumed = new GameEngine(story, { resumeFrom: save });
    // Without usedOnce persisted, the once choice reappears — that's the
    // expected (pre-M1) behavior for a legacy save, not a crash.
    assert.equal(resumed.currentScene.sceneId, "loop");
    assert.equal(resumed.currentScene.choices.length, 2);
  });
});

describe("GameEngine choice-label interpolation under @once filtering (M2)", () => {
  it("interpolates {{vars}} in labels even when a sibling @once choice is filtered out", () => {
    const story = parseStory([{ id: "ch1", markdown: INTERPOLATE_CHAPTER }]);
    const engine = new GameEngine(story);

    assert.equal(engine.currentScene.choices.length, 2);
    engine.choose(0); // "Skip" (@once) — self-loops back to "interp"

    assert.equal(
      engine.currentScene.choices.length,
      1,
      "the @once choice is now filtered, triggering the filtered render path",
    );
    assert.equal(
      engine.currentScene.choices[0]?.label,
      "Greet Wanderer",
      "sibling choice label is interpolated, not left as literal {{name}}",
    );
  });
});
