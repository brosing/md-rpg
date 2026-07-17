/**
 * A tiny, dependency-free, side-effect-free expression evaluator.
 *
 * Deliberately NOT `eval`/`new Function` — story files may come from
 * untrusted authors, so expressions are parsed into an AST and evaluated
 * against a plain variable bag with no access to globals/host objects.
 *
 * Supported grammar (roughly, highest to lowest precedence):
 *   primary   := number | string | true | false | identifier | '(' expr ')'
 *   unary     := ('!' | '-')? primary
 *   mul       := unary (('*' | '/' | '%') unary)*
 *   add       := mul (('+' | '-') mul)*
 *   compare   := add (('<' | '<=' | '>' | '>=') add)*
 *   equality  := compare (('==' | '!=') compare)*
 *   and       := equality ('&&' equality)*
 *   or        := and ('||' and)*
 *   expr      := or
 */

import type { VarBag, VarValue } from "./types";

type TokenType =
  | "num"
  | "str"
  | "ident"
  | "op"
  | "lparen"
  | "rparen"
  | "eof";

interface Token {
  type: TokenType;
  value: string;
}

const OPS = ["==", "!=", "<=", ">=", "&&", "||", "<", ">", "+", "-", "*", "/", "%", "!"];

function tokenize(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    if (c === undefined) break;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "(") {
      tokens.push({ type: "lparen", value: c });
      i++;
      continue;
    }
    if (c === ")") {
      tokens.push({ type: "rparen", value: c });
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const quote = c;
      let j = i + 1;
      let out = "";
      while (j < n && src[j] !== quote) {
        out += src[j];
        j++;
      }
      tokens.push({ type: "str", value: out });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i;
      while (j < n && /[0-9.]/.test(src[j] as string)) j++;
      tokens.push({ type: "num", value: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_.]/.test(src[j] as string)) j++;
      const word = src.slice(i, j);
      tokens.push({ type: "ident", value: word });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (OPS.includes(two)) {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if (OPS.includes(c)) {
      tokens.push({ type: "op", value: c });
      i += 1;
      continue;
    }
    throw new Error(`md-rpg: unexpected character '${c}' in expression: ${src}`);
  }
  tokens.push({ type: "eof", value: "" });
  return tokens;
}

class Parser {
  private pos = 0;
  constructor(private tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos] as Token;
  }
  private next(): Token {
    return this.tokens[this.pos++] as Token;
  }
  private expectOp(value: string) {
    const t = this.next();
    if (t.type !== "op" || t.value !== value) {
      throw new Error(`md-rpg: expected operator '${value}'`);
    }
  }

  parseExpr(): () => VarValue {
    return this.parseOr();
  }

  private parseOr(): () => VarValue {
    let left = this.parseAnd();
    while (this.peek().type === "op" && this.peek().value === "||") {
      this.next();
      const right = this.parseAnd();
      const l = left;
      left = () => (truthy(l()) ? true : truthy(right()));
    }
    return left;
  }

  private parseAnd(): () => VarValue {
    let left = this.parseEquality();
    while (this.peek().type === "op" && this.peek().value === "&&") {
      this.next();
      const right = this.parseEquality();
      const l = left;
      left = () => (truthy(l()) ? truthy(right()) : false);
    }
    return left;
  }

  private parseEquality(): () => VarValue {
    let left = this.parseCompare();
    while (
      this.peek().type === "op" &&
      (this.peek().value === "==" || this.peek().value === "!=")
    ) {
      const opTok = this.next();
      const right = this.parseCompare();
      const l = left;
      left =
        opTok.value === "=="
          ? () => l() === right()
          : () => l() !== right();
    }
    return left;
  }

  private parseCompare(): () => VarValue {
    let left = this.parseAdd();
    while (
      this.peek().type === "op" &&
      ["<", "<=", ">", ">="].includes(this.peek().value)
    ) {
      const opTok = this.next();
      const right = this.parseAdd();
      const l = left;
      const op = opTok.value;
      left = () => {
        const a = l();
        const b = right();
        if (op === "<") return a < b;
        if (op === "<=") return a <= b;
        if (op === ">") return a > b;
        return a >= b;
      };
    }
    return left;
  }

  private parseAdd(): () => VarValue {
    let left = this.parseMul();
    while (
      this.peek().type === "op" &&
      (this.peek().value === "+" || this.peek().value === "-")
    ) {
      const opTok = this.next();
      const right = this.parseMul();
      const l = left;
      left =
        opTok.value === "+"
          ? () => (l() as any) + (right() as any)
          : () => (l() as any) - (right() as any);
    }
    return left;
  }

  private parseMul(): () => VarValue {
    let left = this.parseUnary();
    while (
      this.peek().type === "op" &&
      ["*", "/", "%"].includes(this.peek().value)
    ) {
      const opTok = this.next();
      const right = this.parseUnary();
      const l = left;
      const op = opTok.value;
      left = () => {
        const a = Number(l());
        const b = Number(right());
        if (op === "*") return a * b;
        if (op === "/") return a / b;
        return a % b;
      };
    }
    return left;
  }

  private parseUnary(): () => VarValue {
    if (this.peek().type === "op" && this.peek().value === "!") {
      this.next();
      const operand = this.parseUnary();
      return () => !truthy(operand());
    }
    if (this.peek().type === "op" && this.peek().value === "-") {
      this.next();
      const operand = this.parseUnary();
      return () => -Number(operand());
    }
    return this.parsePrimary();
  }

  private parsePrimary(): () => VarValue {
    const t = this.next();
    if (t.type === "num") {
      const v = Number(t.value);
      return () => v;
    }
    if (t.type === "str") {
      const v = t.value;
      return () => v;
    }
    if (t.type === "ident") {
      if (t.value === "true") return () => true;
      if (t.value === "false") return () => false;
      const name = t.value;
      return () => resolveIdent(name, currentVars);
    }
    if (t.type === "lparen") {
      const inner = this.parseExpr();
      const closing = this.next();
      if (closing.type !== "rparen") {
        throw new Error("md-rpg: missing closing parenthesis in expression");
      }
      return inner;
    }
    throw new Error(`md-rpg: unexpected token '${t.value}' in expression`);
  }
}

// The evaluator above closes over `currentVars` rather than threading a vars
// argument through every combinator — simpler code, and evaluation is always
// synchronous/single-threaded per call to `evaluate`.
let currentVars: VarBag = {};

function resolveIdent(name: string, vars: VarBag): VarValue {
  if (Object.prototype.hasOwnProperty.call(vars, name)) {
    return vars[name] as VarValue;
  }
  // Unknown variables default to `false` / falsy rather than throwing, so
  // authors can reference not-yet-set flags in @if guards.
  return false;
}

function truthy(v: VarValue): boolean {
  return !!v;
}

/** Evaluate a boolean/arithmetic expression string against a variable bag. */
export function evaluate(expression: string, vars: VarBag): VarValue {
  currentVars = vars;
  const tokens = tokenize(expression);
  const parser = new Parser(tokens);
  const thunk = parser.parseExpr();
  return thunk();
}

/** Convenience: evaluate and coerce to boolean, treating parse errors as false. */
export function evaluateBoolean(expression: string | undefined, vars: VarBag): boolean {
  if (!expression) return true;
  try {
    return truthy(evaluate(expression, vars));
  } catch {
    return false;
  }
}
