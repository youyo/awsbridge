import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";

export const TEMPLATE_PATH = resolve(import.meta.dirname, "../../infra/aws/awsbridge.yaml");

// biome-ignore lint/suspicious/noExplicitAny: CloudFormation テンプレートは任意の形をとる
export type Json = any;

export const TEAM_TEMPLATE_PATH = resolve(
  import.meta.dirname,
  "../../infra/aws/awsbridge-team.yaml",
);

export function loadTemplate(path = TEMPLATE_PATH): Json {
  return parse(readFileSync(path, "utf8"), { customTags: [] });
}

const NO_VALUE = Symbol("AWS::NoValue");

/** Fn::Sub / Fn::Join / Ref だけを擬似的に評価する（テスト用の小さな評価器）。 */
export function evaluate(node: Json, params: Record<string, string | string[]>): Json {
  if (Array.isArray(node))
    return node.map((n) => evaluate(n, params)).filter((n) => n !== NO_VALUE);
  if (node === null || typeof node !== "object") return node;
  const keys = Object.keys(node);
  if (keys.length === 1) {
    const key = keys[0] as string;
    const arg = node[key];
    if (key === "Ref") return arg === "AWS::NoValue" ? NO_VALUE : resolveRef(arg, params);
    if (key === "Fn::Join") {
      const [sep, list] = arg as [string, Json];
      const items = evaluate(list, params);
      return (Array.isArray(items) ? items : [items]).join(sep);
    }
    if (key === "Fn::Split") {
      const [sep, str] = arg as [string, Json];
      return (evaluate(str, params) as string).split(sep);
    }
    if (key === "Fn::Select") {
      const [index, list] = arg as [Json, Json];
      const items = evaluate(list, params) as Json[];
      const i = Number(evaluate(index, params));
      if (!Array.isArray(items) || i < 0 || i >= items.length)
        throw new Error(`Fn::Select の範囲外: ${i}`);
      return items[i];
    }
    if (key === "Fn::If") {
      // 条件名は params に "true" / "false" で渡す
      const [cond, yes, no] = arg as [string, Json, Json];
      return evaluate(params[cond] === "true" ? yes : no, params);
    }
    if (key === "Fn::Sub") {
      const [template, vars] = Array.isArray(arg) ? arg : [arg, {}];
      const local: Record<string, string | string[]> = { ...params };
      for (const [k, v] of Object.entries(vars as Record<string, Json>))
        local[k] = evaluate(v, params);
      return (template as string).replace(/\$\{([^}]+)\}/g, (_, name: string) => {
        const v = resolveRef(name, local);
        return Array.isArray(v) ? v.join(",") : String(v);
      });
    }
  }
  return Object.fromEntries(
    keys.map((k) => [k, evaluate(node[k], params)]).filter(([, v]) => v !== NO_VALUE),
  );
}

function resolveRef(name: string, params: Record<string, string | string[]>): string | string[] {
  const v = params[name];
  if (v === undefined) throw new Error(`未解決の参照: ${name}`);
  return v;
}

/** デプロイの前に CloudFormation が拒否する入力（パターン・許す値・必須・Rules）。 */
export class TemplateInputError extends Error {}

export type Rendered = {
  resources: Record<string, { Type: string; Properties: Json }>;
  outputs: Record<string, Json>;
  /** リソースごとの、直接の依存先（選ばれた条件の枝の参照と DependsOn）。 */
  dependencies: Record<string, string[]>;
};

/**
 * パラメーターを渡してテンプレート全体を展開する（既定値 → 入力の検査 → Rules → 条件 → リソース）。
 * 条件で消えたリソースへの参照が残っていれば「未解決の参照」で失敗する。
 */
export function renderTemplate(
  tpl: Json,
  input: Record<string, string>,
  options: { account: string; stackName: string; partition?: string | undefined },
): Rendered {
  const values: Record<string, string> = {
    "AWS::Partition": options.partition ?? "aws",
    "AWS::AccountId": options.account,
    "AWS::StackName": options.stackName,
  };
  for (const name of Object.keys(input))
    if (!tpl.Parameters[name]) throw new TemplateInputError(`未知のパラメーター: ${name}`);
  for (const [name, def] of Object.entries<Json>(tpl.Parameters)) {
    const v = input[name] ?? def.Default;
    if (v === undefined) throw new TemplateInputError(`必須のパラメーター: ${name}`);
    if (def.AllowedValues && !def.AllowedValues.includes(v))
      throw new TemplateInputError(`許さない値: ${name}`);
    if (def.AllowedPattern && !new RegExp(`^(?:${def.AllowedPattern})$`).test(v))
      throw new TemplateInputError(`パターンに合わない: ${name}`);
    if (def.MaxLength && v.length > Number(def.MaxLength))
      throw new TemplateInputError(`長すぎる: ${name}`);
    values[name] = v;
  }

  const test = (node: Json): boolean => {
    const [key] = Object.keys(node) as [string];
    const arg = node[key];
    if (key === "Condition") return test(tpl.Conditions[arg]);
    if (key === "Fn::Equals") return evaluate(arg[0], values) === evaluate(arg[1], values);
    if (key === "Fn::Not") return !test(arg[0]);
    if (key === "Fn::And") return arg.every(test);
    if (key === "Fn::Or") return arg.some(test);
    throw new Error(`未対応の条件: ${key}`);
  };
  for (const [name, rule] of Object.entries<Json>(tpl.Rules ?? {})) {
    if (rule.RuleCondition && !test(rule.RuleCondition)) continue;
    for (const a of rule.Assertions)
      if (!test(a.Assert)) throw new TemplateInputError(`Rules ${name}: ${a.AssertDescription}`);
  }
  for (const name of Object.keys(tpl.Conditions ?? {})) {
    if (values[name] !== undefined) throw new Error(`条件とパラメーターの名前が重なる: ${name}`);
    values[name] = String(test({ Condition: name }));
  }

  const enabled = (r: Json) => !r.Condition || values[r.Condition] === "true";
  const present = Object.entries<Json>(tpl.Resources).filter(([, r]) => enabled(r));
  const roleName: Record<string, string> = {};
  const arns: Record<string, string> = {};
  const prefix = `arn:${values["AWS::Partition"]}:iam::${options.account}`;
  for (const [id, r] of present) {
    if (r.Type === "AWS::IAM::Role") {
      roleName[id] = evaluate(r.Properties.RoleName, values);
      arns[id] = `${prefix}:role${evaluate(r.Properties.Path, values)}${roleName[id]}`;
    }
    if (r.Type === "AWS::IAM::OIDCProvider") {
      const url: string = evaluate(r.Properties.Url, values);
      arns[id] = `${prefix}:oidc-provider/${url.replace("https://", "")}`;
    }
  }
  // Ref はロールなら名前、プロバイダーなら ARN を返す
  const refs = { ...values };
  for (const [id] of present) refs[id] = roleName[id] ?? arns[id] ?? id;

  /** evaluate が知らない Fn::FindInMap と Fn::GetAtt を先に値へ置き換える。 */
  const lower = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(lower);
    if (node === null || typeof node !== "object") return node;
    const map = node["Fn::FindInMap"];
    if (map) {
      const found = tpl.Mappings[map[0]]?.[map[1]]?.[map[2]];
      if (found === undefined) throw new Error(`Mappings に無い: ${map.join(".")}`);
      return found;
    }
    const att = node["Fn::GetAtt"];
    if (att) {
      const id = Array.isArray(att) ? att[0] : att.split(".")[0];
      if (!tpl.Resources[id]) throw new Error(`未知のリソース: ${id}`);
      return { Ref: `${id}.Arn` };
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, lower(v)]));
  };
  for (const [id, arn] of Object.entries(arns)) refs[`${id}.Arn`] = arn;

  /** 参照しているリソースを集める。Fn::If は選ばれる枝だけを見る。 */
  const references = (node: Json): string[] => {
    if (Array.isArray(node)) return node.flatMap(references);
    if (node === null || typeof node !== "object") return [];
    return Object.entries<Json>(node).flatMap(([key, arg]) => {
      if (key === "Ref") return [arg];
      if (key === "Fn::GetAtt") return [Array.isArray(arg) ? arg[0] : arg.split(".")[0]];
      if (key === "Fn::If") return references(values[arg[0]] === "true" ? arg[1] : arg[2]);
      if (key === "Fn::Sub") {
        const [text, vars] = Array.isArray(arg) ? arg : [arg, {}];
        const names = [...(text as string).matchAll(/\$\{([^}.]+)[^}]*\}/g)].map((m) => m[1] ?? "");
        return [...names.filter((n) => !(n in vars)), ...references(vars)];
      }
      return references(arg);
    });
  };

  const parsePolicies = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(parsePolicies);
    if (node === null || typeof node !== "object") return node;
    return Object.fromEntries(
      Object.entries(node).map(([k, v]) => [
        k,
        k.endsWith("PolicyDocument") && typeof v === "string" ? JSON.parse(v) : parsePolicies(v),
      ]),
    );
  };
  return {
    resources: Object.fromEntries(
      present.map(([id, r]) => [
        id,
        { Type: r.Type, Properties: parsePolicies(evaluate(lower(r.Properties), refs)) },
      ]),
    ),
    dependencies: Object.fromEntries(
      present.map(([id, r]) => [
        id,
        [...new Set([...references(r.Properties), ...[r.DependsOn ?? []].flat()])].filter(
          (n) => tpl.Resources[n],
        ),
      ]),
    ),
    outputs: Object.fromEntries(
      Object.entries<Json>(tpl.Outputs)
        .filter(([, o]) => enabled(o))
        .map(([id, o]) => [id, evaluate(lower(o.Value), refs)]),
    ),
  };
}

export type IamRequest = {
  action: string;
  resource: string;
  /** 要求の文脈。無いキーは「キーが無い」として評価する。配列は多値のキー。 */
  context: Record<string, string | string[]>;
};

const list = (v: Json): string[] => (Array.isArray(v) ? v : [v]);
const wildcard = (pattern: string, value: string, flags = "") =>
  new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
    flags,
  ).test(value);

/** IAM の日時（UTC、秒まで）。Date.parse は 2 月 31 日などを別の日に補正するので、書き戻して確かめる。 */
function instant(value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms) || new Date(ms).toISOString().replace(".000Z", "Z") !== value)
    throw new Error(`実在しない日時: ${value}`);
  return ms;
}

function conditionHolds(operator: string, key: string, wanted: string[], req: IamRequest): boolean {
  const found = Object.entries(req.context).find(([k]) => k.toLowerCase() === key.toLowerCase());
  const actual = found ? list(found[1]) : undefined;
  if (operator === "Null") return wanted[0] === String(actual === undefined);
  // キーが無いとき: ふつうの演算子は偽、否定形は真、ForAllValues は真
  if (operator === "ForAllValues:StringEquals")
    return (actual ?? []).every((v) => wanted.includes(v));
  if (operator === "StringNotEquals")
    return actual === undefined || !actual.some((v) => wanted.includes(v));
  if (actual === undefined) return false;
  if (operator === "StringEquals") return actual.some((v) => wanted.includes(v));
  if (operator === "StringLike") return actual.some((v) => wanted.some((w) => wildcard(w, v)));
  if (operator === "DateLessThan")
    return actual.some((v) => wanted.some((w) => instant(v) < instant(w)));
  throw new Error(`未対応の演算子: ${operator}`);
}

/** 要求に当てはまる文を返す（Principal は見ない。信頼ポリシーでは呼び出し側が確かめる）。 */
export function matchingStatements(statements: Json[], req: IamRequest): Json[] {
  return statements.filter((s) => {
    const inList = (patterns: Json, value: string, flags?: string) =>
      list(patterns).some((p) => wildcard(p, value, flags));
    const action = s.Action
      ? inList(s.Action, req.action, "i")
      : !inList(s.NotAction, req.action, "i");
    const resource = s.Resource
      ? inList(s.Resource, req.resource)
      : s.NotResource
        ? !inList(s.NotResource, req.resource)
        : true;
    const condition = Object.entries<Json>(s.Condition ?? {}).every(([op, keys]) =>
      Object.entries(keys).every(([k, v]) => conditionHolds(op, k, list(v), req)),
    );
    return action && resource && condition;
  });
}
