// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 用途の Policy の ${NAME} を文字列として扱う
// 用途の Policy の中の ${NAME} を、アカウントごとの値で置き換える。純粋関数だけ。
// エラー文には名前と理由だけを入れ、値は入れない（ARN やアカウント ID を含むため）。

export type ValueEmptyPolicy = "omitStatement" | "fail";
export type AccountValue = string | string[];
export interface ExpandContext {
  declared: Readonly<Record<string, ValueEmptyPolicy>>;
  values: Readonly<Record<string, AccountValue>>;
}

export class ExpandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExpandError";
  }
}

const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]*)\}/g;
const WHOLE = /^\$\{([A-Z][A-Z0-9_]*)\}$/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 木の中の文字列に現れる ${NAME} の名前を集める。名前の形でない "${" と、鍵の中の "${" は失敗。 */
export function placeholdersOf(node: unknown): Set<string> {
  const names = new Set<string>();
  const walk = (n: unknown) => {
    if (typeof n === "string") {
      for (const m of n.matchAll(PLACEHOLDER)) names.add(m[1] as string);
      if (n.replace(PLACEHOLDER, "").includes("${")) throw new ExpandError("${ の形が不正");
      return;
    }
    if (Array.isArray(n)) {
      for (const v of n) walk(v);
      return;
    }
    if (!isObj(n)) return;
    for (const [k, v] of Object.entries(n)) {
      if (k.includes("${")) throw new ExpandError("鍵に ${ は使えない");
      walk(v);
    }
  };
  walk(node);
  return names;
}

/** 名前の値を取り出して形を見る。 */
function readValue(ctx: ExpandContext, name: string): AccountValue {
  const value: unknown = Object.hasOwn(ctx.values, name) ? ctx.values[name] : undefined;
  if (value === undefined) throw new ExpandError(`${name} の値が無い`);
  if (typeof value === "string") {
    // 文字列は ARN の一部に埋めるので、範囲を広げる文字を通さない
    if (value !== "" && !/^[^*?$\s]+$/.test(value))
      throw new ExpandError(`${name} の文字列に使えない文字がある`);
    return value;
  }
  if (
    Array.isArray(value) &&
    value.every(
      (v) =>
        typeof v === "string" &&
        v.startsWith("arn:") &&
        /^[\x21-\xFF]+$/.test(v) &&
        !v.includes("${"),
    )
  )
    return value as string[];
  throw new ExpandError(`${name} の値は文字列か ARN の配列にする`);
}

function substitute(node: unknown, ctx: ExpandContext): unknown {
  if (typeof node === "string")
    return node.replace(PLACEHOLDER, (_, name: string) => {
      const v = readValue(ctx, name);
      if (typeof v !== "string") throw new ExpandError(`${name} の配列は配列の要素にだけ書ける`);
      return v;
    });
  if (Array.isArray(node))
    return node.flatMap((item) => {
      const whole = typeof item === "string" ? WHOLE.exec(item) : null;
      if (!whole) return [substitute(item, ctx)];
      const v = readValue(ctx, whole[1] as string);
      if (typeof v === "string")
        throw new ExpandError(`${whole[1]} は配列の要素なので、値も配列にする`);
      return v;
    });
  if (!isObj(node)) return node;
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, substitute(v, ctx)]));
}

/**
 * 文の列を展開する。値が空の名前を使う文は、omitStatement なら文ごと省き、fail なら失敗にする。
 * 入力は書き換えない。
 */
export function expandStatements(statements: unknown[], ctx: ExpandContext): unknown[] {
  return statements.flatMap((statement) => {
    let omit = false;
    for (const name of placeholdersOf(statement)) {
      if (!Object.hasOwn(ctx.declared, name))
        throw new ExpandError(`${name} は accountValues に無い`);
      if (readValue(ctx, name).length > 0) continue;
      if (ctx.declared[name] !== "omitStatement") throw new ExpandError(`${name} の値が空`);
      omit = true;
    }
    return omit ? [] : [substitute(statement, ctx)];
  });
}
