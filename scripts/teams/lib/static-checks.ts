// チーム方式の静的な検査（S1〜S14）。外に出ず、渡されたファイルの中身だけを見る純粋関数。
// 読めない・分からないものは FAIL にし、合格と数えない。
// 理由の文には項目の名前と規則だけを入れ、値（ARN・アカウント ID・email）は入れない。
import ts from "typescript";
import {
  ACTION_RE,
  fail,
  list,
  record,
  safeKey,
  TeamsConfigError,
  text,
} from "../../../src/teams/config";
import {
  DENY_OUTSIDE_AWS_MCP_STATEMENT,
  POLICY_MAX_CHARS,
  POLICY_WARN_CHARS,
} from "../../../src/teams/constants";
import type { RoleKind, TeamsBundle } from "../../../src/teams/types";
import { buildTeamsBundle, DENIED_ACTIONS, serializeTeamsBundle, type TeamsSources } from "./build";
import {
  expectedIam,
  iamSettings,
  normalizeJson,
  POLICY_NAMES,
  type PolicyDocument,
} from "./expected-iam";
import {
  type Json,
  loadTeamTemplate,
  type RenderedTemplate,
  renderTeamTemplate,
  type TemplateContext,
  TemplateError,
} from "./template";

export type Level = "FAIL" | "WARN" | "INFO";
export interface Finding {
  level: Level;
  id: string;
  team?: string;
  account?: string;
  reason: string;
}
export type Subject = { team?: string; account?: string };

export const formatFinding = (f: Finding): string =>
  `${f.level} ${f.id}${f.team ? ` team=${f.team}` : ""}${f.account ? ` account=${f.account}` : ""}: ${f.reason}`;

export interface StaticInput {
  /** 設定の各ファイルの中身。読めなければ undefined。 */
  teams: string | undefined;
  accounts: string | undefined;
  relay: string | undefined;
  profiles: Record<string, string | undefined>; // 鍵 = profiles/<name>.json の name
  generated: string | undefined;
  template: string | undefined;
  /** wrangler の設定の、使う環境の値。読めなければ undefined。 */
  wrangler: { oidcTokens: unknown } | undefined;
  /** テンプレートのパラメーターのファイル（鍵 = アカウントの別名）。渡さないときは undefined。 */
  params?: Record<string, string | undefined>;
}

/** 実状態の検査（A・C・W）に渡す入力。 */
export interface SnapshotCheckInput {
  /** teams:collect が実状態を保存したディレクトリ。 */
  snapshotDir: string;
  /** 読めた設定。読めなければ undefined。 */
  sources: TeamsSources | undefined;
  /** テンプレートのパラメーターのファイルの中身。渡されていなければ undefined。 */
  params?: Record<string, string | undefined>;
}

/** まだ中身の無い検査。確かめていないので、合格と数えない。 */
export const notImplemented = (prefix: string, count: number): Finding[] =>
  Array.from({ length: count }, (_, i) => ({
    level: "FAIL",
    id: `${prefix}${i + 1}`,
    reason: "未実装のため確かめていない",
  }));

export interface StaticResult {
  findings: Finding[];
  /** 入力が無い・読めない・検査が途中で失敗した（終了コード 2）。 */
  unreadable: boolean;
}

/** 前提の入力が読めず、確かめられない。 */
class NotChecked extends Error {}

// 展開の形を見るだけの値。実際の値は使わない
const CONTEXT: TemplateContext = {
  partition: "aws",
  accountId: "111122223333",
  stackName: "awsbridge-team",
};

// ---- wrangler の設定 ----

/** wrangler の設定（JSONC）から、指定の環境で使う oidc_tokens と、チームの設定の alias を取り出す。 */
export function parseWranglerConfig(
  source: string,
  env: string,
): { oidcTokens: unknown; teamsAlias: unknown } {
  const parsed = ts.parseConfigFileTextToJson("wrangler.jsonc", source);
  if (parsed.error) throw new Error("JSONC ではない");
  const config = record(parsed.config, "wrangler");
  const environments = config.env === undefined ? {} : record(config.env, "wrangler.env");
  let target = config;
  if (env !== "" && Object.hasOwn(environments, env))
    target = record(environments[env], "wrangler.env");
  // ほかの環境があるのに指定の環境が無いと、wrangler は配置を止める
  else if (env !== "" && Object.keys(environments).length > 0)
    fail("wrangler.env", `環境 ${safeKey(env)} が無い`);
  const alias = config.alias === undefined ? {} : record(config.alias, "wrangler.alias");
  // oidc_tokens は名前つきの環境に引き継がれない。alias は一番上にしか書けない
  return { oidcTokens: target.oidc_tokens, teamsAlias: alias["awsbridge:teams"] };
}

// ---- 同じ鍵 ----

/** JSON の中で、1 つのオブジェクトに 2 回現れる鍵。source は JSON として読めるものに限る。 */
export function duplicateKeys(source: string): string[] {
  const found: string[] = [];
  const stack: Set<string>[] = [];
  for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
    const token = match[0];
    if (token === "{") stack.push(new Set());
    else if (token === "}") stack.pop();
    else if (/^\s*:/.test(source.slice(match.index + token.length))) {
      const key = JSON.parse(token) as string;
      const keys = stack.at(-1);
      if (keys?.has(key)) found.push(safeKey(key));
      keys?.add(key);
    }
  }
  return found;
}

// ---- パラメーターのファイル ----

/** `aws cloudformation --parameters file://` の形。 */
export function parseParameterFile(source: string): Record<string, string> {
  const parsed: unknown = JSON.parse(source);
  const entries = list(parsed, "parameters").map((item) => {
    const o = record(item, "parameters");
    if (Object.keys(o).sort().join() !== "ParameterKey,ParameterValue")
      fail("parameters", "ParameterKey と ParameterValue だけを書く");
    if (typeof o.ParameterValue !== "string") fail("parameters", "ParameterValue が文字列でない");
    return [text(o.ParameterKey, "parameters"), o.ParameterValue as string] as const;
  });
  if (new Set(entries.map(([key]) => key)).size !== entries.length)
    fail("parameters", "同じ ParameterKey が 2 回ある");
  return Object.fromEntries(entries);
}

// ---- 設定の読み方（ビルドが失敗しても、読める所は確かめる） ----

interface RelayValues {
  cloudflareAccountId: string;
  workerId: string;
  audiences: Record<RoleKind, string>;
  path: string;
  roleNames: Record<"relay" | RoleKind, string>;
  allowedSourceIdentityPatterns: string[];
}

export function relayValues(raw: unknown): RelayValues {
  const o = record(raw, "relay");
  const audiences = record(o.audiences, "relay.audiences");
  const roleNames = record(o.roleNames, "relay.roleNames");
  return {
    cloudflareAccountId: text(o.cloudflareAccountId, "relay.cloudflareAccountId"),
    workerId: text(o.workerId, "relay.workerId"),
    audiences: {
      readonly: text(audiences.readonly, "relay.audiences.readonly"),
      poweruser: text(audiences.poweruser, "relay.audiences.poweruser"),
    },
    path: text(o.path, "relay.path"),
    roleNames: {
      relay: text(roleNames.relay, "relay.roleNames.relay"),
      readonly: text(roleNames.readonly, "relay.roleNames.readonly"),
      poweruser: text(roleNames.poweruser, "relay.roleNames.poweruser"),
    },
    allowedSourceIdentityPatterns: list(
      o.allowedSourceIdentityPatterns,
      "relay.allowedSourceIdentityPatterns",
    ).map((p) => text(p, "relay.allowedSourceIdentityPatterns")),
  };
}

export interface AccountTeams {
  enablePowerUser: boolean;
  /** 割り当てから導いた、種類ごとのチーム。 */
  teams: Record<RoleKind, string[]>;
}

/** アカウントの別名ごとに、poweruser の可否と、割り当てたチームを返す。 */
export function accountTeams(sources: {
  teams: unknown;
  accounts: unknown;
}): Map<string, AccountTeams> {
  const accounts = new Map<string, AccountTeams>(
    Object.entries(record(sources.accounts, "accounts")).map(([alias, value]) => [
      alias,
      {
        enablePowerUser: record(value, "accounts").enablePowerUser === true,
        teams: { readonly: [], poweruser: [] },
      },
    ]),
  );
  const teams = record(record(sources.teams, "teams.json").teams, "teams");
  for (const [id, team] of Object.entries(teams))
    for (const [alias, names] of Object.entries(
      record(record(team, "teams").grants, "teams.grants"),
    )) {
      const account = accounts.get(alias);
      if (!account) fail("teams.grants", "アカウントが定義に無い");
      account?.teams.readonly.push(id);
      if (list(names, "teams.grants").some((n) => n !== "readonly"))
        account?.teams.poweruser.push(id);
    }
  return accounts;
}

// ---- 生成物の Policy ----

export interface GeneratedPolicy {
  profile: string;
  alias: string;
  source: string;
  statements: Json[];
}

export function generatedPolicies(generated: unknown): GeneratedPolicy[] {
  const profiles = record(record(generated, "generated").profiles, "generated.profiles");
  return Object.entries(profiles).flatMap(([name, profile]) =>
    Object.entries(record(record(profile, "generated").policies, "generated.policies")).map(
      ([alias, policy]) => {
        const source = text(policy, "generated.policies");
        let parsed: unknown;
        try {
          parsed = JSON.parse(source);
        } catch {
          fail("generated.policies", "Policy が JSON ではない");
        }
        const statements = list(record(parsed, "generated.policies").Statement, "Statement");
        return { profile: safeKey(name), alias, source, statements };
      },
    ),
  );
}

const values = (v: unknown): unknown[] => (v === undefined ? [] : [v].flat());
const actionsOf = (statement: Json): string[] =>
  values(statement?.Action).filter((a): a is string => typeof a === "string");

type PassRole = { service: string; arn: string };

/** Policy が iam:PassRole を許す（渡す先のサービス, ロール）の組。 */
function passRoles(statements: Json[]): PassRole[] {
  return statements
    .filter(
      (s) => s?.Effect === "Allow" && actionsOf(s).some((a) => a.toLowerCase() === "iam:passrole"),
    )
    .flatMap((s) => {
      const services = values(s.Condition?.StringEquals?.["iam:PassedToService"]);
      return (services.length > 0 ? services : [""]).flatMap((service) =>
        values(s.Resource).map((arn) => ({ service: String(service), arn: String(arn) })),
      );
    });
}

/** サービスごとの、ロール側で PassRole を許すパラメーター。 */
const PASSABLE_PARAMETERS: Record<string, string> = {
  "ecs-tasks.amazonaws.com": "PowerUserPassableEcsTaskRoleArns",
  "bedrock.amazonaws.com": "PowerUserPassableBedrockServiceRoleArns",
};

// ---- S4・S5 の規則 ----

const DENIED = new Set(DENIED_ACTIONS.map((a) => a.toLowerCase()));
const shown = (action: string) => (ACTION_RE.test(action) ? action : "?");

/** 用途の定義で作者が書ける 1 文の規則。ビルドとは別に確かめ、生成物の文にも使う。 */
function statementViolations(statement: unknown): string[] {
  if (typeof statement !== "object" || statement === null) return ["文の形が不正"];
  const s = statement as Json;
  const found: string[] = [];
  if (Object.keys(s).some((k) => !["Effect", "Action", "Resource", "Condition"].includes(k)))
    found.push("Effect・Action・Resource・Condition のほかは書けない");
  if (s.Effect !== "Allow") found.push("Effect は Allow だけ");
  const actions = values(s.Action);
  if (actions.length === 0 || !actions.every((a) => typeof a === "string"))
    return [...found, "Action の列挙が無い"];
  const resources = values(s.Resource).map(String);
  for (const action of actions as string[]) {
    const lower = action.toLowerCase();
    if (/[*?]/.test(action)) found.push("Action に * は書けない");
    if (DENIED.has(lower)) found.push(`明示の Deny にある Action（${shown(action)}）`);
    if (lower.startsWith("sts:")) found.push(`sts は書けない（${shown(action)}）`);
    if (lower.startsWith("iam:") && !/^iam:(get|list)|^iam:passrole$/.test(lower))
      found.push(`IAM の書き込みは書けない（${shown(action)}）`);
    if (lower === "iam:passrole") {
      if (resources.some((r) => /[*?]/.test(r)))
        found.push("PassRole はロールの ARN を列挙する（* は不可）");
      if (values(s.Condition?.StringEquals?.["iam:PassedToService"]).length === 0)
        found.push("PassRole は iam:PassedToService で限る");
    }
    if (lower === "kms:decrypt") {
      const via = [s.Condition?.StringEquals, s.Condition?.StringLike].flatMap((c) =>
        values(c?.["kms:ViaService"]),
      );
      if (via.length === 0) found.push("kms:Decrypt は kms:ViaService で限る");
    }
  }
  return found;
}

const globs = (patterns: string[]) =>
  patterns.map((p) => new RegExp(`^${p.replace(/\*/g, "[A-Za-z0-9]*")}$`, "i"));

const EXECUTE = globs([
  "ssm:SendCommand",
  "ssm:StartSession",
  "ssm:ResumeSession",
  "ssm:StartAutomationExecution",
  "ecs:ExecuteCommand",
  "ecs:RunTask",
  "lambda:InvokeFunction",
  "lambda:InvokeFunctionUrl",
  "states:Start*",
  "states:RedriveExecution",
  "ec2-instance-connect:SendSSHPublicKey",
  "codebuild:RetryBuild",
  "codebuild:StartBuild",
  "codepipeline:RetryStageExecution",
  "glue:Start*",
  "bedrock:InvokeAgent",
  "rds-db:connect",
]);
const COST = globs([
  "bedrock:Invoke*",
  "bedrock:Create*Job",
  "bedrock:RetrieveAndGenerate",
  "sagemaker:InvokeEndpoint*",
  "transcribe:Start*",
  "athena:StartQueryExecution",
  "cloudtrail:StartQuery",
  "ec2:CreateSnapshot",
  "rds:Create*Snapshot",
  "lambda:PutProvisionedConcurrencyConfig",
  "ecs:RunTask",
]);
const EXTERNAL_SHARE = globs(["lambda:AddPermission", "ram:*", "kms:CreateGrant"]);
const PERSISTENCE = globs([
  "ssm:SendCommand",
  "ssm:StartSession",
  "ssm:StartAutomationExecution",
  "ecs:RunTask",
  "ecs:ExecuteCommand",
  "states:Start*",
  "transcribe:Start*",
  "events:DisableRule",
  "cloudwatch:DisableAlarmActions",
  "autoscaling:SuspendProcesses",
  "lambda:Put*Concurrency*",
  "scheduler:*",
]);

const matches = (patterns: RegExp[], action: string) => patterns.some((p) => p.test(action));
const nameOf = (action: string) => action.slice(action.indexOf(":") + 1);

const FLAG_RULES: Record<string, (action: string) => boolean> = {
  execute: (a) => matches(EXECUTE, a),
  // ssm:TerminateSession は自分の接続を閉じるだけ
  delete: (a) =>
    /^(delete|terminate|purge|deregister|remove)/i.test(nameOf(a)) &&
    a.toLowerCase() !== "ssm:terminatesession",
  cost: (a) => matches(COST, a),
  externalShare: (a) =>
    matches(EXTERNAL_SHARE, a) ||
    /^modify.*attribute$/i.test(nameOf(a)) ||
    (/(resourcepolicy|bucketpolicy)/i.test(nameOf(a)) &&
      !/^(get|list|describe|batchget)/i.test(nameOf(a))),
  persistence: (a) => matches(PERSISTENCE, a) || /^create.*job$/i.test(nameOf(a)),
};

// S3・KMS の Resource で、バケットや鍵を限っていない形
const BROAD_RESOURCE = /^\*$|^arn:[^:]*:(s3|kms):[^:]*:[^:]*:(\*|key\/\*|alias\/\*|\*\/.*)$/;

// ---- テンプレート ----

const ROLE_LABELS: Record<string, string> = {
  relay: "中継ロール",
  readonly: "readonly のチーム用ロール",
  poweruser: "poweruser のチーム用ロール",
};

const PROBE_ROLES = { relay: "probe-relay", readonly: "probe-ro", poweruser: "probe-pu" };
const PROBE_AUD = { readonly: "probe-aud-readonly", poweruser: "probe-aud-poweruser" };
const PROBE_ACCOUNT = "111122223333";
const PROBE_BASE = {
  CloudflareAccountId: "0123456789abcdef0123456789abcdef",
  McpWorkerId: "probe-worker",
  ReadOnlyAudience: PROBE_AUD.readonly,
  AllowedSourceIdentities: "*@example.com,*@example.org",
  ReadOnlyAllowedTeams: "team-a,team-b",
  RolePath: "probe/path",
  RelayRoleName: PROBE_ROLES.relay,
  ReadOnlyTeamRoleName: PROBE_ROLES.readonly,
  PowerUserTeamRoleName: PROBE_ROLES.poweruser,
};

/** テンプレートの形を見るための、条件の全部の組み合わせ。 */
const PROBES: Record<string, string>[] = [false, true].flatMap((power) =>
  ["none", "readonly", "poweruser", "chain"].flatMap((stop) =>
    ["", "2026-01-02T03:04:05Z"].flatMap((revoke) =>
      [false, true].flatMap((email) =>
        ["", "probe-set"].flatMap((stackSet) =>
          [false, true].map((pass) => ({
            ...PROBE_BASE,
            EnablePowerUser: String(power),
            ...(power
              ? { PowerUserAudience: PROBE_AUD.poweruser, PowerUserAllowedTeams: "team-b" }
              : {}),
            ...(email
              ? {
                  EmailStackExists: "true",
                  EmailStackName: "probe-email",
                  EmailReadOnlyRoleName: "probe-email-ro",
                  EmailDebugRoleName: "probe-email-debug",
                  EmailIssuerHost: "oidc.example.com",
                }
              : { EmailStackExists: "false" }),
            ...(pass
              ? {
                  PowerUserPassableEcsTaskRoleArns: `arn:aws:iam::${PROBE_ACCOUNT}:role/probe-ecs`,
                  PowerUserPassableBedrockServiceRoleArns: `arn:aws:iam::${PROBE_ACCOUNT}:role/probe-job`,
                }
              : {}),
            RelayStop: stop,
            RevokeIssuedBefore: revoke,
            StackSetName: stackSet,
          })),
        ),
      ),
    ),
  ),
);

interface RenderedRole {
  properties: Json;
  inline: Record<string, Json>;
  duplicated: boolean;
}

/** ロールごとに、ロール本体と別のリソースのインラインポリシーをまとめる。 */
function renderedRoles(rendered: RenderedTemplate): {
  roles: Map<string, RenderedRole>;
  unexpected: string[];
} {
  const roles = new Map<string, RenderedRole>();
  const unexpected: string[] = [];
  const all = Object.values(rendered.resources);
  const add = (role: RenderedRole, name: string, doc: Json) => {
    if (Object.hasOwn(role.inline, name)) role.duplicated = true;
    role.inline[name] = doc;
  };
  for (const r of all.filter((x) => x.type === "AWS::IAM::Role")) {
    if (roles.has(r.properties.RoleName)) unexpected.push("同じ名前のロールがある");
    const role = { properties: r.properties, inline: {}, duplicated: false };
    for (const p of r.properties.Policies ?? []) add(role, p.PolicyName, p.PolicyDocument);
    roles.set(r.properties.RoleName, role);
  }
  for (const r of all) {
    if (r.type === "AWS::IAM::RolePolicy") {
      const role = roles.get(r.properties.RoleName);
      if (role) add(role, r.properties.PolicyName, r.properties.PolicyDocument);
      else unexpected.push("このテンプレートに無いロールにポリシーを付けている");
    } else if (r.type !== "AWS::IAM::Role" && r.type !== "AWS::IAM::OIDCProvider")
      unexpected.push("想定外の種類のリソースがある");
  }
  return { roles, unexpected };
}

/** 期待値と違う所を列挙する。 */
function policyDifferences(expected: PolicyDocument, actual: Json): string[] {
  if (normalizeJson(expected) === normalizeJson(actual)) return [];
  const bySid = (doc: Json) =>
    new Map<string, string>(
      values(doc?.Statement).map((s: Json) => [shownSid(s?.Sid), normalizeJson(s)]),
    );
  const [want, got] = [bySid(expected), bySid(actual)];
  const sids = [...new Set([...want.keys(), ...got.keys()])].filter(
    (sid) => want.get(sid) !== got.get(sid),
  );
  return sids.length > 0 ? sids : ["文書の形"];
}
const shownSid = (sid: unknown) =>
  typeof sid === "string" && /^[A-Za-z0-9]{1,64}$/.test(sid) ? sid : "?";

const ROLE_PROPERTIES = [
  "Path",
  "RoleName",
  "MaxSessionDuration",
  "AssumeRolePolicyDocument",
  "ManagedPolicyArns",
  "Policies",
  "Tags",
];

/** 展開したテンプレート 1 つを期待値と突き合わせる。 */
function templateDifferences(rendered: RenderedTemplate, floorDenies: boolean): string[] {
  const settings = iamSettings(rendered.parameters, CONTEXT);
  const expected = expectedIam({ ...settings, floorDenies });
  const { roles, unexpected } = renderedRoles(rendered);
  const found = [...unexpected];

  const provider = Object.values(rendered.resources)
    .filter((r) => r.type === "AWS::IAM::OIDCProvider")
    .map((r) => ({ url: r.properties.Url, clientIds: r.properties.ClientIdList }));
  if (normalizeJson(provider) !== normalizeJson(expected.provider ? [expected.provider] : []))
    found.push("OIDC プロバイダーが期待値と違う");

  for (const [key, want] of Object.entries(expected.roles)) {
    const label = ROLE_LABELS[key] as string;
    const role = roles.get(want.name);
    if (!role) {
      found.push(`${label}が無い`);
      continue;
    }
    roles.delete(want.name);
    const p = role.properties;
    if (Object.keys(p).some((k) => !ROLE_PROPERTIES.includes(k)))
      found.push(`${label}に想定外の項目がある`);
    if (p.Path !== want.path) found.push(`${label}のパスが期待値と違う`);
    if (Number(p.MaxSessionDuration) !== want.maxSessionDuration)
      found.push(`${label}の MaxSessionDuration が期待値と違う`);
    if (normalizeJson(p.ManagedPolicyArns ?? []) !== normalizeJson(want.managedPolicyArns))
      found.push(`${label}の管理ポリシーが期待値と違う`);
    for (const sid of policyDifferences(want.trust, p.AssumeRolePolicyDocument))
      found.push(`${label}の信頼ポリシーの ${sid} が期待値と違う`);
    if (role.duplicated) found.push(`${label}に同じ名前のインラインポリシーが 2 つある`);
    for (const name of new Set([...Object.keys(want.inline), ...Object.keys(role.inline)])) {
      const known = Object.values<string>(POLICY_NAMES).includes(name) ? name : "想定外の名前";
      const wanted = want.inline[name];
      if (!wanted) found.push(`${label}に想定外のインラインポリシーがある（${known}）`);
      else if (!Object.hasOwn(role.inline, name)) found.push(`${label}に ${known} が無い`);
      else
        for (const sid of policyDifferences(wanted, role.inline[name]))
          found.push(`${label}の ${known} の ${sid} が期待値と違う`);
    }
  }
  if (roles.size > 0) found.push("想定外のロールがある");
  return found;
}

/** aud の条件の決まり（信頼は StringEquals、境目の Deny は StringNotEquals だけ）に外れる所を列挙する。 */
function audienceViolations(rendered: RenderedTemplate): string[] {
  const audKey = `oidc.cloudflare.com/accounts/${rendered.parameters.CloudflareAccountId}:aud`;
  const kinds: RoleKind[] =
    rendered.parameters.EnablePowerUser === "true" ? ["readonly", "poweruser"] : ["readonly"];
  const { roles } = renderedRoles(rendered);
  const found: string[] = [];

  const audConditions = (statement: Json) =>
    Object.entries<Json>(statement?.Condition ?? {}).flatMap(([operator, keys]) =>
      Object.entries<Json>(keys)
        .filter(([key]) => key.toLowerCase().endsWith(":aud"))
        .map(([key, v]) => ({ operator, key, values: values(v).map(String) })),
    );
  const check = (label: string, statement: Json, operator: string | undefined) => {
    for (const c of audConditions(statement)) {
      if (c.operator !== operator)
        found.push(`${label}の aud の条件の演算子が ${shownOperator(c.operator)} になっている`);
      if (c.key !== audKey) found.push(`${label}の aud の条件のキーが違う`);
      if (c.values.some((v) => /[*?]/.test(v)))
        found.push(`${label}の aud の条件にワイルドカードがある`);
    }
  };

  const nameToKey = new Map(Object.entries(PROBE_ROLES).map(([key, name]) => [name, key]));
  for (const [name, role] of roles) {
    const key = nameToKey.get(name) ?? "";
    const label = ROLE_LABELS[key] ?? "想定外のロール";
    const trust = values(role.properties.AssumeRolePolicyDocument?.Statement) as Json[];
    for (const s of trust) check(`${label}の信頼`, s, "StringEquals");
    // 引き受けを許す文には、入れる種類の aud の条件が要る
    const wanted =
      key === "relay"
        ? kinds.map((k) => PROBE_AUD[k])
        : key === "readonly" || key === "poweruser"
          ? [PROBE_AUD[key]]
          : undefined;
    const assuming = trust.filter(
      (s) => s.Effect === "Allow" && actionsOf(s).some((a) => /^sts:assumerole/i.test(a)),
    );
    const guarded = assuming.every((s) =>
      audConditions(s).some(
        (c) => c.operator === "StringEquals" && normalizeJson(c.values) === normalizeJson(wanted),
      ),
    );
    if (wanted && (assuming.length === 0 || !guarded))
      found.push(`${label}の信頼に、入れる種類の aud の条件が無い`);
    for (const doc of Object.values(role.inline))
      for (const s of values(doc?.Statement) as Json[]) {
        const allowed = key === "relay" && s.Effect === "Deny" ? "StringNotEquals" : undefined;
        check(label, s, allowed);
      }
  }

  const relay = roles.get(PROBE_ROLES.relay);
  const statements = Object.values(relay?.inline ?? {}).flatMap(
    (d) => values(d?.Statement) as Json[],
  );
  for (const kind of kinds) {
    const guarded = statements.some(
      (s) =>
        s.Effect === "Deny" &&
        normalizeJson(values(s.Action)) ===
          normalizeJson(["sts:AssumeRole", "sts:TagSession", "sts:SetSourceIdentity"]) &&
        values(s.Resource).some((r) => String(r).endsWith(`/${PROBE_ROLES[kind]}`)) &&
        normalizeJson(s.Condition) ===
          normalizeJson({ StringNotEquals: { [audKey]: PROBE_AUD[kind] } }),
    );
    if (!guarded) found.push(`中継ロールに ${kind} の種類の境目の Deny が無い`);
  }
  return found;
}
const shownOperator = (operator: string) => (/^[A-Za-z:]{1,60}$/.test(operator) ? operator : "?");

const PLACEHOLDER_TEAM = "x".repeat(16);
const NAMES_FROM_RELAY = [
  "RolePath",
  "RelayRoleName",
  "ReadOnlyTeamRoleName",
  "PowerUserTeamRoleName",
];

/** relay.json の値を、テンプレートのパラメーターの名前にする。 */
function relayParameters(relay: RelayValues): Record<string, string> {
  return {
    CloudflareAccountId: relay.cloudflareAccountId,
    McpWorkerId: relay.workerId,
    ReadOnlyAudience: relay.audiences.readonly,
    PowerUserAudience: relay.audiences.poweruser,
    RolePath: relay.path,
    RelayRoleName: relay.roleNames.relay,
    ReadOnlyTeamRoleName: relay.roleNames.readonly,
    PowerUserTeamRoleName: relay.roleNames.poweruser,
    AllowedSourceIdentities: relay.allowedSourceIdentityPatterns.join(","),
  };
}

/**
 * パラメーターのファイルが無いときに、設定から分かる値でパラメーターを作る。
 * email 方式のスタックと StackSet は分からないので、無いものにする。
 */
export function derivedParameters(
  relay: RelayValues,
  account: AccountTeams,
  policies: GeneratedPolicy[],
): Record<string, string> {
  const { PowerUserAudience, ...shared } = relayParameters(relay);
  const teams = (kind: RoleKind) =>
    (account.teams[kind].length > 0 ? account.teams[kind] : [PLACEHOLDER_TEAM]).join(",");
  const passable = (service: string) =>
    [
      ...new Set(
        policies
          .flatMap((p) => passRoles(p.statements))
          .filter((p) => p.service === service)
          .map((p) => p.arn),
      ),
    ].join(",");
  return {
    ...(shared as Record<string, string>),
    ReadOnlyAllowedTeams: teams("readonly"),
    EmailStackExists: "false",
    ...(account.enablePowerUser
      ? {
          EnablePowerUser: "true",
          PowerUserAudience: PowerUserAudience as string,
          PowerUserAllowedTeams: teams("poweruser"),
          ...Object.fromEntries(
            Object.entries(PASSABLE_PARAMETERS).map(([service, name]) => [name, passable(service)]),
          ),
        }
      : {}),
  };
}

/** 英字で終わる名前（ファイル名）の後だけ、空白を入れる。 */
const spaced = (label: string) => (/[\x21-\x7e]$/.test(label) ? `${label} ` : label);

// ---- 検査の本体 ----

export function runStaticChecks(input: StaticInput): StaticResult {
  const found = new Map<string, Finding>();
  let unreadable = false;

  const add = (level: Level, id: string, reason: string, subject: Subject = {}) => {
    const finding: Finding = {
      level,
      id,
      ...(subject.team === undefined ? {} : { team: safeKey(subject.team) }),
      ...(subject.account === undefined ? {} : { account: safeKey(subject.account) }),
      reason,
    };
    found.set(JSON.stringify(finding), finding);
  };
  const failed = (id: string, reason: string, subject?: Subject) =>
    add("FAIL", id, reason, subject);

  const run = (id: string, check: () => void) => {
    try {
      check();
    } catch (e) {
      if (e instanceof NotChecked || e instanceof TeamsConfigError || e instanceof TemplateError)
        failed(id, e.message);
      else {
        // 想定外の失敗の文面には値が入りうるので、種類だけを出す
        unreadable = true;
        failed(id, `検査の途中で失敗した（${(e as Error).name}）`);
      }
    }
  };

  /** 読めた値。読めなければ、それを使う検査を「確かめられない」にする。 */
  const need = <T>(value: T | undefined, label: string): T => {
    if (value === undefined) throw new NotChecked(`${spaced(label)}を読めないので確かめられない`);
    return value;
  };

  const readJson = (id: string, label: string, source: string | undefined): unknown => {
    if (source === undefined) {
      unreadable = true;
      failed(id, `${spaced(label)}を読めない`);
      return undefined;
    }
    try {
      return JSON.parse(source);
    } catch {
      unreadable = true;
      failed(id, `${spaced(label)}が JSON ではない`);
      return undefined;
    }
  };

  // ---- 読み込み（S14 は、同じ鍵の後の値が黙って勝つのを止める） ----
  const readInput = (label: string, source: string | undefined) => {
    const value = readJson("S1", label, source);
    if (value !== undefined)
      for (const key of duplicateKeys(source as string))
        failed("S14", `${label} に同じ鍵が 2 回ある: ${key}`);
    return value;
  };
  const teamsJson = readInput("teams.json", input.teams);
  const accountsJson = readInput("accounts.json", input.accounts);
  const relayJson = readInput("relay.json", input.relay);
  const definitions = Object.entries(input.profiles).map(([name, source]) => ({
    name,
    value: readInput(`profiles/${safeKey(name)}.json`, source),
  }));
  const definitionsRead = definitions.every((d) => d.value !== undefined);

  // 読めないテンプレートは、それを使う検査が FAIL にする
  let template: Json | undefined;
  try {
    template = loadTeamTemplate(need(input.template, "テンプレート"));
  } catch {
    unreadable = true;
  }
  const needTemplate = () => need(template, "テンプレート");

  const sources = (): TeamsSources => ({
    teams: need(teamsJson, "teams.json"),
    accounts: need(accountsJson, "accounts.json"),
    relay: need(relayJson, "relay.json"),
    profiles: Object.fromEntries(
      definitions.map((d) => [d.name, need(d.value, `profiles/${safeKey(d.name)}.json`)]),
    ),
  });
  const relay = () => relayValues(need(relayJson, "relay.json"));
  const accounts = () =>
    accountTeams({
      teams: need(teamsJson, "teams.json"),
      accounts: need(accountsJson, "accounts.json"),
    });

  // ---- S1: 設定の形の規則（ビルドが失敗しないこと） ----
  let bundle: TeamsBundle | undefined;
  run("S1", () => {
    if (teamsJson === undefined || accountsJson === undefined || relayJson === undefined) return;
    if (!definitionsRead) return;
    const built = buildTeamsBundle(sources());
    bundle = built.bundle;
  });
  // 読めない入力の FAIL は上で出している。ビルドの失敗の場所から、チームを添える
  for (const [key, finding] of found) {
    const team = /^teams\.([a-z0-9-]{1,16})[.:]/.exec(finding.reason)?.[1];
    if (finding.id === "S1" && team) found.set(key, { ...finding, team });
  }

  const generated = readJson("S2", "生成物", input.generated);
  const policies = () => generatedPolicies(need(generated, "生成物"));

  // ---- S2: 生成物が今の定義と一致する ----
  run("S2", () => {
    if (generated === undefined) return;
    if (!bundle) throw new NotChecked("定義からビルドできないので、生成物を比べられない");
    if (serializeTeamsBundle(bundle) !== input.generated)
      failed("S2", "生成物が今の定義から作り直した結果と違う（mise run teams:build で作り直す）");
  });

  // ---- S3: 展開後の Policy ----
  run("S3", () => {
    const fixed = JSON.stringify(DENY_OUTSIDE_AWS_MCP_STATEMENT);
    for (const p of policies()) {
      const subject = { account: p.alias };
      const at = `profile=${p.profile}`;
      if (p.source.length > POLICY_MAX_CHARS)
        failed("S3", `${at} の Policy が ${POLICY_MAX_CHARS} 文字を超えている`, subject);
      else if (p.source.length > POLICY_WARN_CHARS)
        add("WARN", "S3", `${at} の Policy が ${p.source.length} 文字`, subject);
      if (JSON.stringify(p.statements.at(-1)) !== fixed)
        failed("S3", `${at} の最後の文が固定の Deny ではない`, subject);
      if (p.statements.filter((s) => s?.Effect !== "Allow").length !== 1)
        failed("S3", `${at} の Allow でない文は固定の Deny 1 つだけにする`, subject);
      if (hasEmptyArray(p.statements)) failed("S3", `${at} に空の配列がある`, subject);
    }
  });

  // ---- S4: 用途の書き方の規則 ----
  run("S4", () => {
    for (const d of definitions) {
      const at = `profile=${safeKey(d.name)}`;
      const definition = record(need(d.value, at), at);
      for (const statement of list(record(definition.policy, at).Statement, at))
        for (const violation of statementViolations(statement)) failed("S4", `${at} ${violation}`);
    }
    const fixed = JSON.stringify(DENY_OUTSIDE_AWS_MCP_STATEMENT);
    for (const p of policies())
      for (const statement of p.statements.filter((s) => JSON.stringify(s) !== fixed))
        for (const violation of statementViolations(statement))
          failed("S4", `profile=${p.profile} 生成物: ${violation}`, { account: p.alias });
  });

  // ---- S5: flags と中身 ----
  run("S5", () => {
    for (const d of definitions) {
      const at = `profile=${safeKey(d.name)}`;
      const definition = record(need(d.value, at), at);
      const flags = record(definition.flags, `${at}.flags`);
      const actions = list(record(definition.policy, at).Statement, at).flatMap(actionsOf);
      for (const [flag, includes] of Object.entries(FLAG_RULES)) {
        const matched = actions.filter(includes);
        if (matched.length > 0 && flags[flag] !== true)
          failed("S5", `${at} は ${shown(matched[0] as string)} を含むのに ${flag} が false`);
        if (matched.length === 0 && flags[flag] === true)
          add("INFO", "S5", `${at} は ${flag} が true だが、当たる Action が無い`);
      }
    }
  });

  // ---- S6・S7・S8・S10 が使うパラメーター ----
  const parameterFiles = new Map<string, Record<string, string>>();
  /** テンプレートが受け付けた、既定値を含むパラメーター。 */
  const effective = new Map<string, Record<string, string>>();
  if (input.params === undefined) {
    add("INFO", "S6", "パラメーターのファイルが無いので、PassRole の ARN の突き合わせは見ていない");
    add("INFO", "S7", "パラメーターのファイルが無いので、許可チームの突き合わせは見ていない");
  } else {
    const params = input.params;
    run("S7", () => {
      const known = accounts();
      for (const alias of Object.keys(params))
        if (!known.has(alias))
          failed("S7", "accounts.json に無いアカウントのパラメーターのファイルがある", {
            account: alias,
          });
      for (const alias of known.keys()) {
        const subject = { account: alias };
        const source = Object.hasOwn(params, alias) ? params[alias] : undefined;
        if (source === undefined) {
          unreadable = true;
          failed("S7", "パラメーターのファイルを読めない", subject);
          continue;
        }
        try {
          parameterFiles.set(alias, parseParameterFile(source));
        } catch (e) {
          unreadable = true;
          const reason = e instanceof TeamsConfigError ? e.message : "JSON ではない";
          failed("S7", `パラメーターのファイルを読めない（${reason}）`, subject);
        }
      }
    });
    run("S7", () => {
      const tpl = needTemplate();
      for (const [alias, parameters] of parameterFiles)
        try {
          effective.set(alias, renderTeamTemplate(tpl, parameters, CONTEXT).parameters);
        } catch (e) {
          if (!(e instanceof TemplateError)) throw e;
          failed("S7", `テンプレートが受け付けないパラメーター（${e.message}）`, {
            account: alias,
          });
        }
    });
  }

  run("S6", () => {
    if (effective.size === 0) return;
    for (const p of policies()) {
      const parameters = effective.get(p.alias);
      if (!parameters) continue;
      for (const { service, arn } of passRoles(p.statements)) {
        const name = Object.hasOwn(PASSABLE_PARAMETERS, service)
          ? (PASSABLE_PARAMETERS[service] as string)
          : undefined;
        const at = `profile=${p.profile} の PassRole`;
        if (name === undefined)
          failed("S6", `${at} の渡す先のサービスは、ロール側で許せない`, { account: p.alias });
        else if (
          parameters.EnablePowerUser !== "true" ||
          !(parameters[name] as string).split(",").includes(arn)
        )
          failed("S6", `${at} の ARN がロール側の ${name} に無い`, { account: p.alias });
      }
    }
  });

  run("S7", () => {
    if (effective.size === 0) return;
    for (const [alias, account] of accounts()) {
      const parameters = effective.get(alias);
      if (!parameters) continue;
      const subject = { account: alias };
      const installed = parameters.EnablePowerUser === "true";
      if (installed !== account.enablePowerUser)
        failed("S7", "EnablePowerUser が accounts.json の enablePowerUser と違う", subject);
      const allowed = {
        readonly: parameters.ReadOnlyAllowedTeams as string,
        poweruser: installed ? (parameters.PowerUserAllowedTeams as string) : "",
      };
      for (const kind of ["readonly", "poweruser"] as const) {
        const actual = new Set(allowed[kind] === "" ? [] : allowed[kind].split(","));
        const wanted = new Set(account.teams[kind]);
        const missing = [...wanted].filter((t) => !actual.has(t)).map(safeKey);
        const extra = [...actual].filter((t) => !wanted.has(t)).map(safeKey);
        if (missing.length + extra.length === 0) continue;
        failed(
          "S7",
          `${kind} の許可チームが割り当てと一致しない（不足: ${missing.join() || "なし"} / 余分: ${extra.join() || "なし"}）`,
          subject,
        );
      }
    }
  });

  // ---- S8: relay.json と wrangler とテンプレートの値 ----
  run("S8", () => {
    const values = relay();
    if (input.wrangler === undefined) {
      unreadable = true;
      throw new NotChecked("wrangler の設定を読めないので確かめられない");
    }
    const tokens = list(input.wrangler.oidcTokens, "wrangler の oidc_tokens").map((t) =>
      record(t, "wrangler の oidc_tokens"),
    );
    const needsPowerUser = [...accounts().values()].some((a) => a.teams.poweruser.length > 0);
    const wanted = new Map([
      ["RELAY_TOKEN_READONLY", values.audiences.readonly],
      ...(needsPowerUser ? ([["RELAY_TOKEN_POWERUSER", values.audiences.poweruser]] as const) : []),
    ]);
    const seen = new Set<string>();
    for (const token of tokens) {
      const binding = text(token.binding, "wrangler の oidc_tokens.binding");
      const audience = wanted.get(binding);
      const at = `oidc_tokens の ${safeKey(binding)}`;
      if (seen.has(binding)) failed("S8", `${at} が 2 つある`);
      else if (audience === undefined) failed("S8", `${at} は余分`);
      else {
        if (token.audience !== audience) failed("S8", `${at} の audience が relay.json と違う`);
        if (token.alg !== "ES256") failed("S8", `${at} の alg が ES256 ではない`);
      }
      seen.add(binding);
    }
    for (const binding of wanted.keys())
      if (!seen.has(binding)) failed("S8", `oidc_tokens に ${binding} が無い`);
  });

  run("S8", () => {
    const fromRelay = relayParameters(relay());
    const set = (value: string | undefined) => [...new Set(value?.split(","))].sort().join();
    if (input.params === undefined) {
      const parameters = needTemplate().Parameters;
      for (const name of NAMES_FROM_RELAY)
        if (parameters[name]?.Default !== fromRelay[name])
          failed("S8", `relay.json の値がテンプレートの ${name} の既定と違う`);
      return;
    }
    for (const [alias, parameters] of effective)
      for (const [name, value] of Object.entries(fromRelay)) {
        if (name.startsWith("PowerUser") && parameters.EnablePowerUser !== "true") continue;
        const same =
          name === "AllowedSourceIdentities"
            ? set(parameters[name]) === set(value)
            : parameters[name] === value;
        if (!same) failed("S8", `パラメーターの ${name} が relay.json と違う`, { account: alias });
      }
  });

  // ---- S9・S13: テンプレートの形 ----
  const probes = (): RenderedTemplate[] => {
    const tpl = needTemplate();
    return PROBES.map((parameters) => renderTeamTemplate(tpl, parameters, CONTEXT));
  };
  let rendered: RenderedTemplate[] | undefined;
  const allProbes = () => {
    rendered ??= probes();
    return rendered;
  };

  run("S9", () => {
    const tpl = needTemplate();
    for (const [name, wanted] of [
      ["EnablePowerUser", "false"],
      ["RelayStop", "none"],
      ["RevokeIssuedBefore", ""],
    ] as const)
      if (tpl.Parameters[name]?.Default !== wanted)
        failed("S9", `テンプレートの ${name} の既定が「置かない・止めない」ではない`);
    const body = JSON.stringify([tpl.Resources, tpl.Mappings ?? {}, tpl.Conditions ?? {}]);
    for (const word of ["IfExists", "Administrator"])
      if (body.includes(word)) failed("S9", `テンプレートに ${word} がある`);
    const floorDenies = Object.values<Json>(tpl.Resources).some(
      (r) => r.Properties?.PolicyName === POLICY_NAMES.floorDenies,
    );
    if (!floorDenies) add("INFO", "S9", "poweruser の底の Deny を置いていない");
    for (const r of allProbes())
      for (const difference of templateDifferences(r, floorDenies))
        failed("S9", `テンプレート: ${difference}`);
  });

  run("S13", () => {
    for (const r of allProbes())
      for (const violation of audienceViolations(r)) failed("S13", `テンプレート: ${violation}`);
  });

  // ---- S10: 文字数 ----
  run("S10", () => {
    const tpl = needTemplate();
    const all = accounts();
    const deployed = policies();
    if (input.params === undefined)
      add(
        "INFO",
        "S10",
        "email 方式のスタックと StackSet の値は、パラメーターのファイルが無いので数えていない",
      );
    for (const [alias, account] of all) {
      const parameters =
        input.params === undefined
          ? derivedParameters(
              relay(),
              account,
              deployed.filter((p) => p.alias === alias),
            )
          : parameterFiles.get(alias);
      // ファイルを渡したのに読めないアカウントは、S7 が FAIL にしている
      if (!parameters) continue;
      for (const [role, part, size, limit] of roleSizes(
        tpl,
        parameters,
        { account: alias },
        failed,
      )) {
        const subject = { account: alias };
        const at = `${role}の${part}が ${size} 文字（上限 ${limit}）`;
        if (size > limit) failed("S10", at, subject);
        else if (size > limit * 0.9) add("WARN", "S10", at, subject);
      }
    }
  });

  // ---- S11: 広い読み取り ----
  run("S11", () => {
    for (const p of policies())
      for (const statement of p.statements) {
        if (statement?.Effect !== "Allow") continue;
        if (!actionsOf(statement).some((a) => /^(s3|kms):/i.test(a))) continue;
        if (values(statement.Resource).some((r) => BROAD_RESOURCE.test(String(r))))
          add("WARN", "S11", `profile=${p.profile} は広い読み取り（S3・KMS の Resource が *）`, {
            account: p.alias,
          });
      }
  });

  // ---- S12: セッション名と説明 ----
  run("S12", () => {
    // issueId は 32 桁の 16 進
    const issueId = "0".repeat(32);
    const teams = record(record(need(teamsJson, "teams.json"), "teams.json").teams, "teams");
    for (const id of Object.keys(teams))
      if (!/^[\w+=,.@-]{2,64}$/.test(`awsbridge-${id}-${issueId}`))
        failed("S12", "セッション名が 64 文字を超えるか、使えない文字がある", { team: id });
    for (const name of ["readonly", ...definitions.map((d) => d.name)]) {
      const length = `${name}:${issueId}`.length;
      if (length < 2 || length > 256)
        failed("S12", `profile=${safeKey(name)} の説明が 2〜256 文字に収まらない`);
    }
  });

  return { findings: [...found.values()].sort(byId), unreadable };
}

const byId = (a: Finding, b: Finding) => Number(a.id.slice(1)) - Number(b.id.slice(1));

function hasEmptyArray(node: unknown): boolean {
  if (Array.isArray(node)) return node.length === 0 || node.some(hasEmptyArray);
  if (typeof node !== "object" || node === null) return false;
  return Object.values(node).some(hasEmptyArray);
}

/** ロールごとの信頼ポリシーと、インラインの合計の文字数（停止と失効を置いた形も数える）。 */
function roleSizes(
  tpl: Json,
  parameters: Record<string, string>,
  subject: Subject,
  failed: (id: string, reason: string, subject: Subject) => void,
): [role: string, part: string, size: number, limit: number][] {
  const sizes = new Map<string, [string, string, number, number]>();
  const variants = [
    parameters,
    { ...parameters, RelayStop: "chain", RevokeIssuedBefore: "2026-01-02T03:04:05Z" },
  ];
  for (const variant of variants) {
    let rendered: RenderedTemplate;
    try {
      rendered = renderTeamTemplate(tpl, variant, CONTEXT);
    } catch (e) {
      if (!(e instanceof TemplateError)) throw e;
      failed("S10", `テンプレートを展開できない（${e.message}）`, subject);
      return [];
    }
    const settings = iamSettings(rendered.parameters, CONTEXT);
    const { roles } = renderedRoles(rendered);
    for (const [key, name] of Object.entries(settings.roleNames)) {
      const role = roles.get(name);
      if (!role) continue;
      const label = ROLE_LABELS[key] as string;
      const count = (part: string, size: number, limit: number) => {
        const at = `${key} ${part}`;
        if ((sizes.get(at)?.[2] ?? 0) < size) sizes.set(at, [label, part, size, limit]);
      };
      // IAM は空白を除いて数える
      // 未確認: 信頼ポリシーの文字数も、整形しない JSON の長さと同じ数え方だという想定に頼っている
      count(
        "信頼ポリシー",
        JSON.stringify(role.properties.AssumeRolePolicyDocument).length,
        TRUST_LIMIT,
      );
      const inline = Object.values(role.inline).map((d) => JSON.stringify(d).length);
      count(
        "インラインポリシーの合計",
        inline.reduce((a, b) => a + b, 0),
        INLINE_LIMIT,
      );
    }
  }
  return [...sizes.values()];
}

/** ロールの信頼ポリシー（既定の枠）と、インラインポリシーの合計の上限。 */
const TRUST_LIMIT = 2048;
const INLINE_LIMIT = 10240;
