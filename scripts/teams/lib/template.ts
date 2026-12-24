// チーム方式のテンプレートを、CloudFormation に渡さずに手元で展開する（静的な検査用）。
// このテンプレートが使う組み込み関数だけを扱い、知らない形は黙って通さず TemplateError にする。
// エラー文にはパラメーターの名前と理由だけを入れ、値は入れない。
import { parseDocument } from "yaml";

// biome-ignore lint/suspicious/noExplicitAny: CloudFormation テンプレートは任意の形をとる
export type Json = any;

export class TemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export interface TemplateContext {
  partition: string;
  accountId: string;
  stackName: string;
}

export interface RenderedTemplate {
  /** 既定値を含む、実際に使う全パラメーター。 */
  parameters: Record<string, string>;
  /** 条件で残ったリソース。ポリシーの文字列は JSON として読んである。 */
  resources: Record<string, { type: string; properties: Json }>;
}

export function loadTeamTemplate(text: string): Json {
  const doc = parseDocument(text, { customTags: [] });
  // 短い形のタグ（!Sub など）は警告になり、ただの文字列として読まれてしまう
  if (doc.errors.length > 0 || doc.warnings.length > 0)
    throw new TemplateError("テンプレートを YAML として読めない");
  const tpl = doc.toJS() as Json;
  if (!tpl?.Parameters || !tpl.Resources) throw new TemplateError("Parameters か Resources が無い");
  return tpl;
}

const NO_VALUE = Symbol("AWS::NoValue");

const isObject = (v: unknown): v is Record<string, Json> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** 組み込み関数の形（鍵が 1 つで Ref・Fn::*・Condition）なら名前と引数を返す。 */
function intrinsic(node: Record<string, Json>): [string, Json] | undefined {
  const [key, ...rest] = Object.keys(node);
  if (key === undefined) return undefined;
  if (key !== "Ref" && !key.startsWith("Fn::")) return undefined;
  if (rest.length > 0) throw new TemplateError("組み込み関数の形が不正");
  return [key, node[key]];
}

export function renderTeamTemplate(
  tpl: Json,
  input: Readonly<Record<string, string>>,
  context: TemplateContext,
): RenderedTemplate {
  const parameters: Record<string, string> = {};
  for (const name of Object.keys(input))
    if (!Object.hasOwn(tpl.Parameters, name)) throw new TemplateError("未知のパラメーターがある");
  for (const [name, def] of Object.entries<Json>(tpl.Parameters)) {
    const value = input[name] ?? def.Default;
    if (typeof value !== "string") throw new TemplateError(`${name} が無い`);
    if (def.AllowedValues && !def.AllowedValues.includes(value))
      throw new TemplateError(`${name} は許さない値`);
    if (def.MaxLength && value.length > Number(def.MaxLength))
      throw new TemplateError(`${name} が長すぎる`);
    if (def.AllowedPattern && !new RegExp(`^(?:${def.AllowedPattern})$`).test(value))
      throw new TemplateError(`${name} の形が不正`);
    parameters[name] = value;
  }

  const refs = new Map<string, Json>([
    ...Object.entries(parameters),
    ["AWS::Partition", context.partition],
    ["AWS::AccountId", context.accountId],
    ["AWS::StackName", context.stackName],
  ]);
  const conditions = new Map<string, boolean>();

  const ref = (name: string): Json => {
    if (name === "AWS::NoValue") return NO_VALUE;
    if (!refs.has(name)) throw new TemplateError(`${name} を解決できない`);
    return refs.get(name);
  };

  const condition = (name: string): boolean => {
    const known = conditions.get(name);
    if (known !== undefined) return known;
    const node = tpl.Conditions?.[name];
    if (node === undefined) throw new TemplateError(`条件 ${name} が無い`);
    const result = test(node);
    conditions.set(name, result);
    return result;
  };

  const test = (node: Json): boolean => {
    const [key, arg] = isObject(node) ? (Object.entries(node)[0] ?? []) : [];
    if (key === "Condition") return condition(arg);
    if (key === "Fn::Equals") return evaluate(arg[0]) === evaluate(arg[1]);
    if (key === "Fn::Not") return !test(arg[0]);
    if (key === "Fn::And") return (arg as Json[]).every(test);
    if (key === "Fn::Or") return (arg as Json[]).some(test);
    throw new TemplateError("未対応の条件がある");
  };

  const substitute = (template: string, locals: Record<string, Json>): string =>
    template.replace(/\$\{([^}]+)\}/g, (_, name: string) => {
      const value = Object.hasOwn(locals, name) ? locals[name] : ref(name);
      if (typeof value !== "string") throw new TemplateError(`${name} は文字列ではない`);
      return value;
    });

  const apply = (name: string, arg: Json): Json => {
    switch (name) {
      case "Ref":
        return ref(arg);
      case "Fn::If":
        return evaluate(condition(arg[0]) ? arg[1] : arg[2]);
      case "Fn::Join": {
        const items = evaluate(arg[1]);
        if (!Array.isArray(items)) return String(items);
        return items.join(arg[0]);
      }
      case "Fn::Split":
        return String(evaluate(arg[1])).split(arg[0]);
      case "Fn::FindInMap": {
        const found = tpl.Mappings?.[arg[0]]?.[arg[1]]?.[arg[2]];
        if (found === undefined) throw new TemplateError("Mappings に無い値を参照している");
        return found;
      }
      case "Fn::GetAtt": {
        const [id, attribute] = Array.isArray(arg) ? arg : String(arg).split(".");
        return ref(`${id}.${attribute}`);
      }
      case "Fn::Sub": {
        const [template, vars] = Array.isArray(arg) ? arg : [arg, {}];
        const locals = Object.fromEntries(
          Object.entries<Json>(vars).map(([k, v]) => [k, evaluate(v)]),
        );
        return substitute(template, locals);
      }
      default:
        throw new TemplateError("未対応の組み込み関数がある");
    }
  };

  const evaluate = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(evaluate).filter((v) => v !== NO_VALUE);
    if (!isObject(node)) return node;
    const fn = intrinsic(node);
    if (fn) return apply(fn[0], fn[1]);
    return Object.fromEntries(
      Object.entries(node)
        .map(([k, v]) => [k, evaluate(v)])
        .filter(([, v]) => v !== NO_VALUE),
    );
  };

  for (const [name, rule] of Object.entries<Json>(tpl.Rules ?? {})) {
    if (rule.RuleCondition && !test(rule.RuleCondition)) continue;
    for (const assertion of rule.Assertions)
      if (!test(assertion.Assert)) throw new TemplateError(`Rules ${name} を満たさない`);
  }

  const present = Object.entries<Json>(tpl.Resources).filter(
    ([, r]) => !r.Condition || condition(r.Condition),
  );
  // Ref はロールなら名前、プロバイダーなら ARN を返し、GetAtt の Arn は ARN を返す
  const prefix = `arn:${context.partition}:iam::${context.accountId}`;
  for (const [id, r] of present) {
    if (r.Type === "AWS::IAM::Role") {
      const roleName = evaluate(r.Properties.RoleName);
      refs.set(id, roleName);
      refs.set(`${id}.Arn`, `${prefix}:role${evaluate(r.Properties.Path)}${roleName}`);
    } else if (r.Type === "AWS::IAM::OIDCProvider") {
      const url = String(evaluate(r.Properties.Url)).replace("https://", "");
      refs.set(id, `${prefix}:oidc-provider/${url}`);
    }
  }

  const readPolicies = (node: Json): Json => {
    if (Array.isArray(node)) return node.map(readPolicies);
    if (!isObject(node)) return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, v]) => {
        if (!key.endsWith("PolicyDocument") || typeof v !== "string") return [key, readPolicies(v)];
        try {
          return [key, JSON.parse(v)];
        } catch {
          throw new TemplateError("ポリシーが JSON ではない");
        }
      }),
    );
  };

  return {
    parameters,
    resources: Object.fromEntries(
      present.map(([id, r]) => [
        id,
        { type: r.Type, properties: readPolicies(evaluate(r.Properties)) },
      ]),
    ),
  };
}
