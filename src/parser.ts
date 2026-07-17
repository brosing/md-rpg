/**
 * Parses one chapter's markdown into a `Chapter` AST. Multiple parsed
 * chapters are then stitched into a `Story` by `loadStory()` in engine.ts.
 *
 * Everything from v1 still applies (see the syntax table in README.md):
 * scenes (`# Heading {#id}`), text, `@set`, `@if/@elseif/@else/@endif`,
 * `@goto`, choices (`- [Label](#target)`) with `@if`/`@set`/`@once`
 * modifiers.
 *
 * New in v2:
 *   `@keepsake "Title"`          — collect a de-duplicated keepsake
 *   `@flow +1` / `@flow -1`       — nudge the hidden Reading Flow metric
 *   `@echo key=value` (on a choice) — sugar for `@set echo.key = "value"`
 */

import type {
  Chapter,
  ChapterMeta,
  ChoiceNode,
  ConditionalBranch,
  ConditionalNode,
  FlowNode,
  GotoNode,
  KeepsakeNode,
  Scene,
  SetNode,
  StoryNode,
  TextNode,
  VarBag,
  VarValue,
} from "./types";

const HEADING_RE = /^#\s+(.*?)\s*(?:\{#([\w-]+)\})?\s*$/;
const CHOICE_RE = /^-\s*\[(.+?)\]\(#([\w-]+)\)(.*)$/;
const IF_RE = /^@if\s+(.+)$/;
const ELSEIF_RE = /^@elseif\s+(.+)$/;
const ELSE_RE = /^@else\s*$/;
const ENDIF_RE = /^@endif\s*$/;
const SET_RE = /^@set\s+([A-Za-z_][\w.]*)\s*=\s*(.+)$/;
const GOTO_RE = /^@goto\s+([\w-]+)\s*$/;
const KEEPSAKE_RE = /^@keepsake\s+"(.+)"\s*$/;
const FLOW_RE = /^@flow\s+([+-]?\d+(?:\.\d+)?)\s*$/;

function slugify(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

// --- frontmatter -----------------------------------------------------------

function parseFrontmatter(source: string): {
  meta: ChapterMeta;
  initialVars: VarBag;
  rest: string;
} {
  const meta: ChapterMeta = {};
  const initialVars: VarBag = {};
  if (!source.startsWith("---")) {
    return { meta, initialVars, rest: source };
  }
  const end = source.indexOf("\n---", 3);
  if (end === -1) return { meta, initialVars, rest: source };
  const block = source.slice(3, end).trim();
  const rest = source.slice(end + 4).replace(/^\r?\n/, "");

  const lines = block.split(/\r?\n/);
  let inVars = false;
  for (const rawLine of lines) {
    if (/^\s*$/.test(rawLine)) continue;
    if (/^vars:\s*$/.test(rawLine)) {
      inVars = true;
      continue;
    }
    const indented = /^\s+/.test(rawLine);
    if (inVars && indented) {
      const m = /^\s+([\w]+)\s*:\s*(.+)$/.exec(rawLine);
      if (m) initialVars[m[1] as string] = coerceScalar((m[2] as string).trim());
      continue;
    }
    inVars = false;
    const m = /^([\w]+)\s*:\s*(.*)$/.exec(rawLine);
    if (m) meta[m[1] as string] = (m[2] as string).trim();
  }
  return { meta, initialVars, rest };
}

function coerceScalar(raw: string): VarValue {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw !== "" && !Number.isNaN(Number(raw))) return Number(raw);
  return raw.replace(/^["']|["']$/g, "");
}

// --- scene splitting ---------------------------------------------------------

function splitScenes(markdown: string): { title: string; id?: string; lines: string[] }[] {
  const lines = markdown.split(/\r?\n/);
  const scenes: { title: string; id?: string; lines: string[] }[] = [];
  let current: { title: string; id?: string; lines: string[] } | null = null;

  for (const line of lines) {
    const h = HEADING_RE.exec(line);
    if (h) {
      if (current) scenes.push(current);
      current = { title: (h[1] as string).trim(), id: h[2], lines: [] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) scenes.push(current);
  return scenes;
}

// --- choice modifier parsing -------------------------------------------------

function parseChoiceModifiers(rest: string): {
  condition?: string;
  sets: { name: string; expression: string }[];
  once: boolean;
} {
  const sets: { name: string; expression: string }[] = [];
  let condition: string | undefined;
  let once = false;

  const re = /@(if|set|once|echo)\b\s*([^@]*)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(rest))) {
    const kind = match[1];
    const arg = (match[2] ?? "").trim();
    if (kind === "if") {
      condition = arg;
    } else if (kind === "once") {
      once = true;
    } else if (kind === "set") {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        sets.push({ name: arg.slice(0, eq).trim(), expression: arg.slice(eq + 1).trim() });
      }
    } else if (kind === "echo") {
      // `@echo fear=forgotten` or `@echo fear="a longer phrase"` desugars
      // into an assignment on the echo.* namespace, so Echo Choices reuse
      // the exact same runtime path as any other @set.
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        const key = arg.slice(0, eq).trim();
        let valueToken = arg.slice(eq + 1).trim();
        let literal: string;
        if (valueToken.startsWith('"')) {
          const m2 = /^"([^"]*)"/.exec(valueToken);
          literal = m2 ? m2[1] as string : valueToken.replace(/^"|"$/g, "");
        } else {
          // Bare word (no spaces) — take up to the first whitespace.
          literal = (/^(\S+)/.exec(valueToken)?.[1] ?? valueToken);
        }
        sets.push({ name: `echo.${key}`, expression: JSON.stringify(literal) });
      }
    }
  }
  return { condition, sets, once };
}

// --- block parsing ------------------------------------------------------------

function parseBlocks(
  lines: string[],
  sceneId: string,
  cursor: { pos: number; choiceCounter: number }
): StoryNode[] {
  const nodes: StoryNode[] = [];
  let textBuffer: string[] = [];
  let choiceBuffer: ChoiceNode[] = [];

  const flushText = () => {
    if (textBuffer.length) {
      const content = textBuffer.join("\n").trim();
      if (content.length) nodes.push({ type: "text", content } satisfies TextNode);
      textBuffer = [];
    }
  };
  const flushChoices = () => {
    if (choiceBuffer.length) {
      nodes.push({ type: "choices", choices: choiceBuffer });
      choiceBuffer = [];
    }
  };

  while (cursor.pos < lines.length) {
    const line = lines[cursor.pos] as string;

    if (ELSEIF_RE.test(line) || ELSE_RE.test(line) || ENDIF_RE.test(line)) break;

    if (IF_RE.test(line)) {
      flushText();
      flushChoices();
      nodes.push(parseConditional(lines, sceneId, cursor));
      continue;
    }

    const setMatch = SET_RE.exec(line);
    if (setMatch) {
      flushText();
      flushChoices();
      nodes.push({
        type: "set",
        name: setMatch[1] as string,
        expression: (setMatch[2] as string).trim(),
      } satisfies SetNode);
      cursor.pos++;
      continue;
    }

    const keepsakeMatch = KEEPSAKE_RE.exec(line);
    if (keepsakeMatch) {
      flushText();
      flushChoices();
      const title = (keepsakeMatch[1] as string).trim();
      nodes.push({ type: "keepsake", id: slugify(title), title } satisfies KeepsakeNode);
      cursor.pos++;
      continue;
    }

    const flowMatch = FLOW_RE.exec(line);
    if (flowMatch) {
      flushText();
      flushChoices();
      nodes.push({ type: "flow", delta: Number(flowMatch[1]) } satisfies FlowNode);
      cursor.pos++;
      continue;
    }

    const gotoMatch = GOTO_RE.exec(line);
    if (gotoMatch) {
      flushText();
      flushChoices();
      nodes.push({ type: "goto", target: gotoMatch[1] as string } satisfies GotoNode);
      cursor.pos++;
      continue;
    }

    const choiceMatch = CHOICE_RE.exec(line);
    if (choiceMatch) {
      flushText();
      const { condition, sets, once } = parseChoiceModifiers((choiceMatch[3] as string) ?? "");
      const index = cursor.choiceCounter++;
      choiceBuffer.push({
        type: "choice",
        label: (choiceMatch[1] as string).trim(),
        target: choiceMatch[2] as string,
        condition,
        sets,
        once,
        id: `${sceneId}::${index}`,
      });
      cursor.pos++;
      continue;
    }

    if (line.trim() === "" && choiceBuffer.length) {
      flushChoices();
      cursor.pos++;
      continue;
    }
    textBuffer.push(line);
    cursor.pos++;
  }

  flushText();
  flushChoices();
  return nodes;
}

function parseConditional(
  lines: string[],
  sceneId: string,
  cursor: { pos: number; choiceCounter: number }
): ConditionalNode {
  const branches: ConditionalBranch[] = [];

  const ifMatch = IF_RE.exec(lines[cursor.pos] as string) as RegExpExecArray;
  cursor.pos++;
  branches.push({ condition: (ifMatch[1] as string).trim(), body: parseBlocks(lines, sceneId, cursor) });

  while (cursor.pos < lines.length) {
    const line = lines[cursor.pos] as string;
    const elseifMatch = ELSEIF_RE.exec(line);
    if (elseifMatch) {
      cursor.pos++;
      branches.push({ condition: (elseifMatch[1] as string).trim(), body: parseBlocks(lines, sceneId, cursor) });
      continue;
    }
    if (ELSE_RE.test(line)) {
      cursor.pos++;
      branches.push({ body: parseBlocks(lines, sceneId, cursor) });
      continue;
    }
    if (ENDIF_RE.test(line)) {
      cursor.pos++;
      break;
    }
    break; // malformed input (missing @endif) — bail rather than loop forever
  }

  return { type: "conditional", branches };
}

// --- top-level entry point ---------------------------------------------------

/** Parse a single chapter's markdown file into a `Chapter` AST. */
export function parseChapter(markdown: string, fallbackId?: string): Chapter {
  const { meta, initialVars, rest } = parseFrontmatter(markdown);
  const rawScenes = splitScenes(rest);

  if (rawScenes.length === 0) {
    throw new Error(
      "md-rpg: no scenes found — every chapter needs at least one `# Heading` section."
    );
  }

  const scenes = new Map<string, Scene>();
  const sceneOrder: string[] = [];
  for (const raw of rawScenes) {
    const id = raw.id ?? slugify(raw.title);
    if (scenes.has(id)) {
      throw new Error(`md-rpg: duplicate scene id "${id}" — give one an explicit {#id}.`);
    }
    const cursor = { pos: 0, choiceCounter: 0 };
    const body = parseBlocks(raw.lines, id, cursor);
    scenes.set(id, { id, title: raw.title, body });
    sceneOrder.push(id);
  }

  const chapterId = meta.chapter ?? fallbackId ?? slugify(meta.title ?? rawScenes[0]?.title ?? "chapter");
  const startSceneId = meta.start ?? (sceneOrder[0] as string);
  if (!scenes.has(startSceneId)) {
    throw new Error(`md-rpg: start scene "${startSceneId}" was not found in chapter "${chapterId}".`);
  }

  return { id: chapterId, meta, startSceneId, sceneOrder, scenes, initialVars, next: meta.next };
}
