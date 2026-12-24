// 実際の IAM の状態の検査（A1〜A11）。期待値は、スタックの実際のパラメーターから expected-iam.ts で作り、
// パラメーターそのものは設定と突き合わせる。読めないもの・知らない形は FAIL にする。
// 理由の文には項目の名前とロール名だけを入れ、ARN・アカウント ID・email は入れない。
// このファイルは、ほかの実状態の検査（C・W）が使う、保存した snapshot の読み方も持つ。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { record, safeKey, TeamsConfigError, text } from "../../../src/teams/config";
import type { RoleKind } from "../../../src/teams/types";
import {
  type ExpectedIam,
  type ExpectedRole,
  expectedIam,
  type IamSettings,
  iamSettings,
  MAX_SESSION_SECONDS,
  normalizeJson,
  POLICY_NAMES,
} from "./expected-iam";
import {
  accountTeams,
  type Finding,
  parseParameterFile,
  relayValues,
  type SnapshotCheckInput,
} from "./static-checks";
import { loadTeamTemplate } from "./template";

// ---- snapshot の形（teams:collect が書き、検査が読む） ----

export const SNAPSHOT_MARKER = "awsbridge-teams";
export const SNAPSHOT_VERSION = 1;
export type SnapshotKind = "aws" | "access" | "worker";

/** 読めないか、形が分からない。文面に値を入れない。 */
export class SnapshotError extends Error {}

// biome-ignore lint/suspicious/noExplicitAny: 外から来る任意の形を、下で確かめながら読む
type Json = any;

const isObject = (v: unknown): v is Record<string, Json> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function need(condition: unknown, what: string): asserts condition {
  if (!condition) throw new SnapshotError(what);
}
export const object = (v: unknown, what: string): Record<string, Json> => {
  need(isObject(v), `${what}の形が分からない`);
  return v as Record<string, Json>;
};
export const array = (v: unknown, what: string): Json[] => {
  need(Array.isArray(v), `${what}の形が分からない`);
  return v as Json[];
};
export const string = (v: unknown, what: string): string => {
  need(typeof v === "string", `${what}の形が分からない`);
  return v as string;
};

/** 続きがあることを示す項目を持つ応答は、途中で切れている。 */
export function complete(response: Record<string, Json>, what: string): Record<string, Json> {
  need(
    response.Marker === undefined &&
      response.NextToken === undefined &&
      (response.IsTruncated === undefined || response.IsTruncated === false),
    `${what}に続きがある`,
  );
  return response;
}

export function readSnapshotFile(
  dir: string,
  kind: SnapshotKind,
  name: string,
): Record<string, Json> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(join(dir, kind, `${name}.json`), "utf8"));
  } catch {
    throw new SnapshotError("snapshot を読めない");
  }
  const o = object(value, "snapshot ");
  need(
    o.snapshot === SNAPSHOT_MARKER && o.kind === kind && o.formatVersion === SNAPSHOT_VERSION,
    "snapshot の種類か版が違う",
  );
  need(o.errors === undefined, "収集で失敗した項目がある");
  return o;
}

/** 名前を出力に出してよい形だけ通す（email やアカウント ID の混じった名前は出さない）。 */
export const shownName = (name: string): string =>
  /^[A-Za-z0-9_+=,.-]{1,128}$/.test(name) && !/\d{12}/.test(name) ? name : "?";

// ---- 1 アカウント分の実状態 ----

export interface ActualRole {
  name: string;
  arn: string;
  trust: Record<string, Json>;
  statements: Json[];
  inline: Record<string, Record<string, Json>>;
  managed: string[];
}

export interface ActualStack {
  name: string;
  id: string;
  status: string;
  parameters: Record<string, string>;
}

export interface AwsAccountState {
  accountId: string;
  roles: ActualRole[];
  /** 鍵 = ARN */
  providers: Map<string, { url: string; clientIds: string[] }>;
  stacks: ActualStack[];
  /** get-role の応答。読めなかったロールは無い */
  roleDetails: Record<string, Json>;
}

const list = (v: unknown): Json[] => (v === undefined ? [] : [v].flat());

function statementsOf(doc: unknown, what: string): Json[] {
  const statements = object(doc, what).Statement;
  need(statements !== undefined, `${what}に Statement が無い`);
  return list(statements).map((s) => object(s, what));
}

function roleOf(value: unknown, accountId: string): ActualRole {
  const r = object(value, "ロール");
  const name = string(r.RoleName, "ロール名");
  const arn = string(r.Arn, "ロールの ARN ");
  need(arn.startsWith(`arn:aws:iam::${accountId}:role/`), "別のアカウントのロールがある");
  const trust = object(r.AssumeRolePolicyDocument, "信頼ポリシー");
  const inline = Object.fromEntries(
    array(r.RolePolicyList, "インラインポリシーの一覧").map((p) => {
      const policy = object(p, "インラインポリシー");
      const policyName = string(policy.PolicyName, "ポリシー名");
      statementsOf(policy.PolicyDocument, "インラインポリシー");
      return [policyName, policy.PolicyDocument as Record<string, Json>];
    }),
  );
  return {
    name,
    arn,
    trust,
    statements: statementsOf(trust, "信頼ポリシー"),
    inline,
    managed: array(r.AttachedManagedPolicies, "管理ポリシーの一覧").map((p) =>
      string(object(p, "管理ポリシー").PolicyArn, "管理ポリシーの ARN "),
    ),
  };
}

function stackOf(value: unknown, accountId: string): ActualStack {
  const s = object(value, "スタック");
  const id = string(s.StackId, "スタック ID ");
  need(id.split(":")[4] === accountId, "別のアカウントのスタックがある");
  return {
    name: string(s.StackName, "スタック名"),
    id,
    status: string(s.StackStatus, "スタックの状態"),
    parameters: Object.fromEntries(
      list(s.Parameters).map((p) => {
        const parameter = object(p, "スタックのパラメーター");
        return [
          string(parameter.ParameterKey, "パラメーター名"),
          string(parameter.ParameterValue, "パラメーターの値"),
        ];
      }),
    ),
  };
}

export function readAwsAccount(dir: string, alias: string, accountId: string): AwsAccountState {
  const file = readSnapshotFile(dir, "aws", alias);

  const details = complete(object(file.authorizationDetails, "ロールの一覧"), "ロールの一覧");
  const roles = array(details.RoleDetailList, "ロールの一覧").map((r) => roleOf(r, accountId));

  const providerList = complete(
    object(file.providerList, "プロバイダーの一覧"),
    "プロバイダーの一覧",
  );
  const details2 = object(file.providers, "プロバイダーの詳細");
  const providers = new Map(
    array(providerList.OpenIDConnectProviderList, "プロバイダーの一覧").map((entry) => {
      const arn = string(object(entry, "プロバイダー").Arn, "プロバイダーの ARN ");
      need(
        arn.startsWith(`arn:aws:iam::${accountId}:oidc-provider/`),
        "別のアカウントのプロバイダーがある",
      );
      const detail = complete(object(details2[arn], "プロバイダーの詳細"), "プロバイダーの詳細");
      return [
        arn,
        {
          url: string(detail.Url, "プロバイダーの URL ").replace(/^https:\/\//, ""),
          clientIds: array(detail.ClientIDList, "ClientIdList ").map((c) =>
            string(c, "ClientIdList "),
          ),
        },
      ];
    }),
  );

  const regions = Object.values(object(file.stacks, "スタックの一覧"));
  need(regions.length > 0, "スタックの一覧が無い");
  const stacks = regions.flatMap((response) => {
    const o = complete(object(response, "スタックの一覧"), "スタックの一覧");
    return array(o.Stacks, "スタックの一覧").map((s) => stackOf(s, accountId));
  });

  return {
    accountId,
    roles,
    providers,
    stacks,
    roleDetails: object(file.roleDetails, "ロールの詳細"),
  };
}

// ---- email 方式 ----

/** パラメーターの名前から、スタックの種類を見分ける（teams:collect が残すパラメーターを選ぶのにも使う）。 */
export const isTeamStackKeys = (names: string[]): boolean =>
  ["McpWorkerId", "RelayRoleName", "ReadOnlyTeamRoleName"].every((k) => names.includes(k));
export const isEmailStackKeys = (names: string[]): boolean =>
  ["IssuerHost", "AllowedSubjects", "DebugAllowedSubjects"].every((k) => names.includes(k));
const isTeamStack = (s: ActualStack) => isTeamStackKeys(Object.keys(s.parameters));
const isEmailStack = (s: ActualStack) => isEmailStackKeys(Object.keys(s.parameters));

/** Cloudflare の issuer（チーム方式のプロバイダー）のホストの始まり。 */
const CLOUDFLARE_ISSUER = "oidc.cloudflare.com/";

const conditionEntries = (statement: Json): { operator: string; key: string; value: unknown }[] =>
  isObject(statement.Condition)
    ? Object.entries(statement.Condition).flatMap(([operator, keys]) =>
        isObject(keys)
          ? Object.entries(keys).map(([key, value]) => ({ operator, key, value }))
          : [{ operator, key: "", value: keys }],
      )
    : [];

const federated = (statement: Json): string[] =>
  list(statement.Principal?.Federated).map((p) => String(p));

export interface EmailMode {
  /** このアカウントに email 方式があるか。 */
  present: boolean;
  /** email 方式のプロバイダーの ARN */
  providers: string[];
  roles: ActualRole[];
  stacks: ActualStack[];
  /** チーム方式のスタックが申告した名前のうち、収集した email 方式のスタックに無いもの */
  missingStacks: string[];
  /** email 方式が受け付ける利用者のパターン。あるのに読めないときは undefined。 */
  patterns: string[] | undefined;
}

/**
 * email 方式の有無と、その許可パターン。スタックの有無の申告だけに頼らず、
 * email 方式のスタックと、sub に email を求める信頼ポリシーからも見つける。
 */
export function emailModeOf(state: AwsAccountState): EmailMode {
  const prefix = `arn:aws:iam::${state.accountId}:oidc-provider/`;
  const team = state.stacks.filter(isTeamStack);
  const stacks = state.stacks.filter((s) => !isTeamStack(s) && isEmailStack(s));

  const hosts = new Set(stacks.map((s) => s.parameters.IssuerHost as string));
  const declaring = team.filter((s) => s.parameters.EmailStackExists === "true");
  const missingStacks = declaring
    .map((s) => s.parameters.EmailStackName ?? "")
    .filter((name) => !stacks.some((s) => s.name === name));
  for (const s of team) if (s.parameters.EmailIssuerHost) hosts.add(s.parameters.EmailIssuerHost);
  for (const role of state.roles)
    for (const statement of role.statements)
      for (const arn of federated(statement)) {
        if (!arn.startsWith(prefix)) continue;
        const host = arn.slice(prefix.length);
        if (host.startsWith(CLOUDFLARE_ISSUER)) continue;
        const asksEmail = conditionEntries(statement).some(
          (c) => c.key === `${host}:sub` && list(c.value).some((v) => String(v).includes("@")),
        );
        if (asksEmail) hosts.add(host);
      }

  const providers = [...hosts].map((h) => `${prefix}${h}`).filter((a) => state.providers.has(a));
  const trusting = new Set([...hosts].map((h) => `${prefix}${h}`));
  const roles = state.roles.filter((role) =>
    role.statements.some(
      (s) => s.Effect === "Allow" && federated(s).some((arn) => trusting.has(arn)),
    ),
  );
  const present = declaring.length > 0 || stacks.length > 0 || roles.length > 0;

  let readable = true;
  const patterns: string[] = [];
  for (const role of roles)
    for (const statement of role.statements) {
      if (statement.Effect !== "Allow") continue;
      const arns = federated(statement).filter((arn) => trusting.has(arn));
      for (const arn of arns) {
        const key = `${arn.slice(prefix.length)}:sub`;
        const subjects = conditionEntries(statement).filter((c) => c.key === key);
        if (subjects.length === 0) readable = false;
        for (const c of subjects) {
          if (c.operator !== "StringEquals" && c.operator !== "StringLike") readable = false;
          for (const v of list(c.value))
            if (typeof v === "string") patterns.push(v);
            else readable = false;
        }
      }
    }
  for (const stack of stacks)
    for (const name of ["AllowedSubjects", "DebugAllowedSubjects"])
      patterns.push(...(stack.parameters[name] as string).split(",").filter(Boolean));

  return {
    present,
    providers,
    roles,
    stacks,
    missingStacks,
    patterns: present && (!readable || patterns.length === 0) ? undefined : patterns,
  };
}

/** IAM の Resource の書き方（* と ?）に合うか。 */
export function globMatches(pattern: string, value: string, flags = ""): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${source}$`, flags).test(value);
}

// ---- 設定から分かる、アカウントの期待 ----

interface Wanted {
  accountId: string;
  enablePowerUser: boolean;
  teams: Record<RoleKind, string[]>;
  relay: ReturnType<typeof relayValues>;
  /** パラメーターのファイルの値。ファイルを渡されていなければ undefined、読めなければ "unreadable"。 */
  parameterFile: Record<string, string> | "unreadable" | undefined;
}

function parameterFileOf(input: SnapshotCheckInput, alias: string): Wanted["parameterFile"] {
  if (input.params === undefined) return undefined;
  const source = Object.hasOwn(input.params, alias) ? input.params[alias] : undefined;
  if (source === undefined) return "unreadable";
  try {
    return parseParameterFile(source);
  } catch {
    return "unreadable";
  }
}

function wantedAccounts(input: SnapshotCheckInput): Map<string, Wanted> {
  if (!input.sources) throw new TeamsConfigError("設定", "読めない");
  const relay = relayValues(input.sources.relay);
  const accounts = record(input.sources.accounts, "accounts");
  return new Map(
    [...accountTeams(input.sources)].map(([alias, teams]) => [
      alias,
      {
        ...teams,
        relay,
        accountId: text(record(accounts[alias], "accounts").accountId, "accountId", /^\d{12}$/),
        parameterFile: parameterFileOf(input, alias),
      },
    ]),
  );
}

const DEFAULT_TEMPLATE = join(import.meta.dirname, "../../../infra/aws/awsbridge-team.yaml");

/** 底の Deny を置くテンプレートか。読めなければ置くものとする（無いと FAIL になる側）。 */
function floorDeniesInTemplate(): boolean {
  try {
    const template = loadTeamTemplate(readFileSync(DEFAULT_TEMPLATE, "utf8"));
    return Object.values<Json>(template.Resources).some(
      (r) => r.Properties?.PolicyName === POLICY_NAMES.floorDenies,
    );
  } catch {
    return true;
  }
}

// ---- 1 アカウントの検査 ----

type Add = (level: Finding["level"], id: string, reason: string) => void;

const ALL_IDS = Array.from({ length: 11 }, (_, i) => `A${i + 1}`);
const ROLLED_BACK = "UPDATE_ROLLBACK_COMPLETE";
const STABLE_STATUS = ["CREATE_COMPLETE", "UPDATE_COMPLETE", ROLLED_BACK, "IMPORT_COMPLETE"];
/** 停止と失効のパラメーターと、ファイルに書かないときに効くテンプレートの既定（既定は S9 が確かめる）。 */
const EMERGENCY_PARAMETERS = { RelayStop: "none", RevokeIssuedBefore: "" };
const RELAY_STOPS = ["none", "readonly", "poweruser", "chain"];
/** A5 の WARN に名前を出すロールの数。 */
const OPEN_ROLES_SHOWN = 5;
const EMERGENCY_NAMES: string[] = [POLICY_NAMES.stop, POLICY_NAMES.revoke];
const EMERGENCY_SIDS = [
  "DenyAllWhenRelayStop",
  "DenyTokensIssuedBefore",
  "DenyTokensWithoutIssueTime",
];

const sameSet = (a: string[], b: string[]) =>
  normalizeJson([...new Set(a)]) === normalizeJson([...new Set(b)]);
const shownSid = (sid: unknown) =>
  typeof sid === "string" && /^[A-Za-z0-9]{1,64}$/.test(sid) ? sid : "?";

/** 期待と違う文の Sid。同じなら空。 */
function differingSids(expected: unknown, actual: Json): string[] {
  if (normalizeJson(expected) === normalizeJson(actual)) return [];
  const bySid = (doc: Json) =>
    new Map<string, string>(
      list(doc?.Statement).map((s: Json) => [shownSid(s?.Sid), normalizeJson(s)]),
    );
  const [want, got] = [bySid(expected), bySid(actual)];
  const sids = [...new Set([...want.keys(), ...got.keys()])].filter(
    (sid) => want.get(sid) !== got.get(sid),
  );
  return sids.length > 0 ? sids : ["文書の形"];
}

/** 停止と失効のほかのインラインポリシーが、期待と同じか。 */
function inlineDifferences(want: ExpectedRole, role: ActualRole): string[] {
  const found: string[] = [];
  const names = new Set([...Object.keys(want.inline), ...Object.keys(role.inline)]);
  for (const name of names) {
    if (EMERGENCY_NAMES.includes(name)) continue;
    const known = Object.values<string>(POLICY_NAMES).includes(name) ? name : "想定外の名前";
    const wanted = want.inline[name];
    if (!wanted) found.push(`想定外のインラインポリシーがある（${known}）`);
    else if (!Object.hasOwn(role.inline, name)) found.push(`${known} が無い`);
    else
      for (const sid of differingSids(wanted, role.inline[name]))
        found.push(`${known} の ${sid} が期待値と違う`);
  }
  return found;
}

const isAudKey = (key: string) => key.toLowerCase().endsWith(":aud");

/** aud の条件を除いた信頼ポリシー（aud は A5 が見る）。 */
function withoutAudience(doc: Json): Json {
  return {
    ...doc,
    Statement: list(doc.Statement).map((s: Json) => {
      if (!isObject(s.Condition)) return s;
      const condition = Object.fromEntries(
        Object.entries(s.Condition)
          .map(([operator, keys]) => [
            operator,
            isObject(keys)
              ? Object.fromEntries(Object.entries(keys).filter(([key]) => !isAudKey(key)))
              : keys,
          ])
          .filter(([, keys]) => !isObject(keys) || Object.keys(keys).length > 0),
      );
      return { ...s, Condition: condition };
    }),
  };
}

/** 中継ロール（かそのセッション）を引き受ける側に指定している文か。 */
function trustsRelay(statement: Json, relayArn: string, accountId: string): boolean {
  if (statement.Effect !== "Allow") return false;
  const name = relayArn.slice(relayArn.lastIndexOf("/") + 1);
  const session = `arn:aws:sts::${accountId}:assumed-role/${name}/`;
  const principal = statement.Principal;
  const aws = principal === "*" ? ["*"] : list(principal?.AWS).map(String);
  if (aws.some((p) => p === relayArn || p.startsWith(session))) return true;
  if (statement.NotPrincipal !== undefined) return true;
  // だれでも、アカウント全体を指定していても、条件で中継ロールを指していれば数える
  return conditionEntries(statement).some(
    (c) =>
      c.key.startsWith(CLOUDFLARE_ISSUER) ||
      (c.key.toLowerCase() === "aws:principalarn" && list(c.value).map(String).includes(relayArn)),
  );
}

/** 条件が中継ロールを除いているか。判断できないものは、除いていないとする。 */
function excludesRelay(statement: Json, relayArn: string): boolean {
  return conditionEntries(statement).some(({ operator, key, value }) => {
    if (key.toLowerCase() !== "aws:principalarn") return false;
    const match = /^(String|Arn)(Not)?(Equals|Like)$/.exec(operator);
    const patterns = list(value).map(String);
    // ポリシー変数の値は分からない
    if (!match || patterns.length === 0 || patterns.some((p) => p.includes("${"))) return false;
    // ArnEquals もワイルドカードを受け付ける
    const literal = match[1] === "String" && match[3] === "Equals";
    const hit = patterns.some((p) => (literal ? p === relayArn : globMatches(p, relayArn)));
    return match[2] === undefined ? !hit : hit;
  });
}

/** アカウント全体（かだれでも）を引き受ける側にしていて、中継ロールも含みうる文か。 */
function trustsWholeAccount(statement: Json, relayArn: string, accountId: string): boolean {
  if (statement.Effect !== "Allow") return false;
  const principal = statement.Principal;
  const aws = principal === "*" ? ["*"] : list(principal?.AWS).map(String);
  const whole = ["*", accountId, `arn:aws:iam::${accountId}:root`];
  return aws.some((p) => whole.includes(p)) && !excludesRelay(statement, relayArn);
}

function trustsProvider(statement: Json, providerArn: string, host: string): boolean {
  if (statement.Effect !== "Allow") return false;
  if (federated(statement).some((p) => p === providerArn || p === "*")) return true;
  const open = statement.Principal === "*" || statement.NotPrincipal !== undefined;
  return open && conditionEntries(statement).some((c) => c.key.startsWith(`${host}:`));
}

function checkAccount(state: AwsAccountState, wanted: Wanted, now: number, add: Add): void {
  const fail = (id: string, reason: string) => add("FAIL", id, reason);
  const unknown = (reason: string) => {
    for (const id of ALL_IDS) fail(id, `${reason}ので確かめられない`);
  };

  const teamStacks = state.stacks.filter(isTeamStack);
  if (teamStacks.length !== 1) {
    unknown("チーム方式のスタックがちょうど 1 つではない");
    return;
  }
  const stack = teamStacks[0] as ActualStack;
  if (!STABLE_STATUS.includes(stack.status)) {
    unknown("スタックの更新が終わっていない");
    return;
  }
  if (stack.status === ROLLED_BACK)
    add(
      "WARN",
      "A10",
      `スタックが ${ROLLED_BACK}。最後の更新が失敗して巻き戻っている（停止や失効の更新だったなら、停止が効いていない可能性がある）`,
    );
  if (!RELAY_STOPS.includes(stack.parameters.RelayStop ?? "")) {
    unknown("RelayStop が知らない値な");
    return;
  }
  let settings: IamSettings;
  try {
    settings = iamSettings(stack.parameters, {
      partition: "aws",
      accountId: state.accountId,
      stackName: stack.name,
    });
  } catch {
    unknown("スタックのパラメーターが足りない");
    return;
  }
  const expected: ExpectedIam = expectedIam({ ...settings, floorDenies: floorDeniesInTemplate() });

  checkParameters(stack.parameters, settings, wanted, fail);

  const { relay } = expected.roles;
  const iam = `arn:aws:iam::${state.accountId}`;
  const roleArn = (name: string) => `${iam}:role/${settings.rolePath}/${name}`;
  const relayArn = roleArn(relay.name);
  const host = `oidc.cloudflare.com/accounts/${settings.cloudflareAccountId}`;
  const providerArn = `${iam}:oidc-provider/${host}`;
  const byArn = new Map(state.roles.map((r) => [r.arn, r]));
  const actual = (want: ExpectedRole) => byArn.get(roleArn(want.name));

  // A1: プロバイダー
  const provider = state.providers.get(providerArn);
  if (!expected.provider) {
    if (provider) fail("A1", "全種類の停止中なのに OIDC プロバイダーがある");
  } else if (!provider) fail("A1", "OIDC プロバイダーが無い");
  else {
    if (`https://${provider.url}` !== expected.provider.url)
      fail("A1", "OIDC プロバイダーの URL が違う");
    if (!sameSet(provider.clientIds, expected.provider.clientIds))
      fail("A1", "OIDC プロバイダーの ClientIdList が、置いた種類の aud と違う");
  }

  // A2: プロバイダーを信頼するロールは中継ロールだけ
  for (const role of state.roles)
    if (role.arn !== relayArn && role.statements.some((s) => trustsProvider(s, providerArn, host)))
      fail("A2", `${shownName(role.name)} が中継ロールのほかに OIDC プロバイダーを信頼している`);

  // A3・A4: 中継ロール
  const relayRole = actual(relay);
  if (!relayRole) {
    fail("A3", `${shownName(relay.name)} が無い`);
    fail("A4", `${shownName(relay.name)} が無い`);
  } else {
    const at = shownName(relay.name);
    for (const sid of differingSids(relay.trust, relayRole.trust))
      fail("A3", `${at} の信頼ポリシーの ${sid} が期待値と違う`);
    for (const difference of inlineDifferences(relay, relayRole))
      fail("A4", `${at}: ${difference}`);
    if (relayRole.managed.length > 0) fail("A4", `${at} に管理ポリシーがある`);
  }

  // A5: 中継ロールを信頼するロールは、置いた種類のチーム用ロールだけ
  const kinds: RoleKind[] = expected.roles.poweruser ? ["readonly", "poweruser"] : ["readonly"];
  const teamRoles = kinds.map((kind) => ({
    kind,
    want: expected.roles[kind] as ExpectedRole,
  }));
  const allowed = new Set(teamRoles.map(({ want }) => roleArn(want.name)));
  const open: string[] = [];
  for (const role of state.roles) {
    if (allowed.has(role.arn) || role.arn === relayArn) continue;
    if (role.statements.some((s) => trustsRelay(s, relayArn, state.accountId)))
      fail("A5", `${shownName(role.name)} が中継ロールを信頼している`);
    else if (role.statements.some((s) => trustsWholeAccount(s, relayArn, state.accountId)))
      open.push(shownName(role.name));
  }
  // 中継ロールの側の Deny が引き受けを止めるので、FAIL にはしない
  if (open.length > 0)
    add(
      "WARN",
      "A5",
      `アカウント全体を信頼し、条件で中継ロールを除いていないロールが ${open.length} 件ある（${open.sort().slice(0, OPEN_ROLES_SHOWN).join(", ")}${open.length > OPEN_ROLES_SHOWN ? " ほか" : ""}）。中継ロールの Deny だけが引き受けを止めている`,
    );

  for (const { kind, want } of teamRoles) {
    const role = actual(want);
    const at = shownName(want.name);
    if (!role) {
      for (const id of ["A5", "A6", "A7"]) fail(id, `${at} が無い`);
      continue;
    }
    const audKey = `${host}:aud`;
    const audience = normalizeJson([settings.audiences[kind]]);
    const guarded = role.statements.every((s) => {
      const conditions = conditionEntries(s).filter((c) => isAudKey(c.key));
      const own = (c: (typeof conditions)[number]) =>
        c.operator === "StringEquals" &&
        c.key === audKey &&
        normalizeJson(list(c.value)) === audience;
      return conditions.every(own) && (s.Effect !== "Allow" || conditions.length === 1);
    });
    if (!guarded || !role.statements.some((s) => s.Effect === "Allow"))
      fail("A5", `${at} の信頼の aud の条件が、自分の種類の StringEquals ではない`);

    // A6: 信頼（aud の条件のほか）
    for (const sid of differingSids(withoutAudience(want.trust), withoutAudience(role.trust)))
      fail("A6", `${at} の信頼ポリシーの ${sid} が期待値と違う`);

    // A7: 権限
    if (!sameSet(role.managed, want.managedPolicyArns))
      fail("A7", `${at} の管理ポリシーが期待値と違う`);
    for (const difference of inlineDifferences(want, role)) fail("A7", `${at}: ${difference}`);
  }

  checkNoPowerUser(state, wanted, providerArn, roleArn, fail);
  checkSelfProtection(
    state,
    teamRoles.map(({ want }) => actual(want)),
    fail,
  );
  checkRequestedStop(stack.parameters, wanted.parameterFile, provider !== undefined, fail);
  checkEmergency(state, expected, settings, roleArn, now, fail);
  checkSessions(state, expected, add);
}

/** スタックのパラメーターを、設定（relay.json・accounts.json・teams.json）と突き合わせる。 */
function checkParameters(
  parameters: Record<string, string>,
  settings: IamSettings,
  wanted: Wanted,
  fail: (id: string, reason: string) => void,
): void {
  const { relay } = wanted;
  const same = (id: string, name: string, value: string) => {
    if (parameters[name] !== value) fail(id, `スタックの ${name} が設定と違う`);
  };
  const set = (id: string, name: string, values: string[]) => {
    const actual = parameters[name] === "" ? [] : (parameters[name] ?? "").split(",");
    if (!sameSet(actual, values)) fail(id, `スタックの ${name} が設定と違う`);
  };
  const installed = settings.poweruser !== undefined;

  same("A1", "CloudflareAccountId", relay.cloudflareAccountId);
  same("A1", "ReadOnlyAudience", relay.audiences.readonly);
  same("A3", "McpWorkerId", relay.workerId);
  same("A3", "RolePath", relay.path);
  same("A3", "RelayRoleName", relay.roleNames.relay);
  same("A5", "ReadOnlyTeamRoleName", relay.roleNames.readonly);
  set("A6", "AllowedSourceIdentities", relay.allowedSourceIdentityPatterns);
  set("A6", "ReadOnlyAllowedTeams", wanted.teams.readonly);
  if (installed !== wanted.enablePowerUser)
    fail("A8", "スタックの EnablePowerUser が accounts.json の enablePowerUser と違う");
  else if (installed) {
    same("A1", "PowerUserAudience", relay.audiences.poweruser);
    same("A5", "PowerUserTeamRoleName", relay.roleNames.poweruser);
    set("A6", "PowerUserAllowedTeams", wanted.teams.poweruser);
  }
}

/** A8: poweruser のロール・aud・権限が、置くアカウントのほかに無い。 */
function checkNoPowerUser(
  state: AwsAccountState,
  wanted: Wanted,
  providerArn: string,
  roleArn: (name: string) => string,
  fail: (id: string, reason: string) => void,
): void {
  if (wanted.enablePowerUser) return;
  const { poweruser: audience } = wanted.relay.audiences;
  const name = wanted.relay.roleNames.poweruser;
  const arn = roleArn(name);
  if (state.roles.some((r) => r.arn === arn)) fail("A8", `${shownName(name)} がある`);
  if (state.providers.get(providerArn)?.clientIds.includes(audience))
    fail("A8", "OIDC プロバイダーに poweruser の aud がある");
  for (const role of state.roles) {
    const trusted = role.statements.some((s) =>
      conditionEntries(s).some(
        (c) => isAudKey(c.key) && list(c.value).map(String).includes(audience),
      ),
    );
    if (trusted) fail("A8", `${shownName(role.name)} の信頼に poweruser の aud がある`);
    const allows = Object.values(role.inline)
      .flatMap((d) => list(d.Statement))
      .some(
        (s: Json) =>
          s.Effect === "Allow" && list(s.Resource).some((resource) => String(resource) === arn),
      );
    if (allows) fail("A8", `${shownName(role.name)} が poweruser のロールを許している`);
  }
}

/** A9: email 方式のロール・プロバイダー・スタックが、チーム用ロールの自己保護の Deny に入っている。 */
function checkSelfProtection(
  state: AwsAccountState,
  teamRoles: (ActualRole | undefined)[],
  fail: (id: string, reason: string) => void,
): void {
  const email = emailModeOf(state);
  if (!email.present) return;
  if (email.providers.length === 0) fail("A9", "email 方式の OIDC プロバイダーを特定できない");
  for (const name of email.missingStacks)
    fail(
      "A9",
      `申告した email 方式のスタック ${shownName(name)} が収集したリージョンに無い（teams:collect に --region を足すか、EmailStackName を直す）`,
    );
  for (const role of teamRoles) {
    if (!role) continue; // 無いロールは A5〜A7 が出す
    const statements = Object.values(role.inline).flatMap((d) => list(d.Statement));
    const covered = (sid: string, value: string) =>
      statements.some(
        (s: Json) =>
          s.Sid === sid &&
          s.Effect === "Deny" &&
          list(s.Resource).some((r) => globMatches(String(r), value)),
      );
    const at = shownName(role.name);
    for (const target of email.roles)
      if (!covered("DenyAwsbridgeIamWrite", target.arn))
        fail("A9", `${at} の DenyAwsbridgeIamWrite に ${shownName(target.name)} が無い`);
    for (const arn of email.providers)
      if (!covered("DenyAwsbridgeIamWrite", arn))
        fail("A9", `${at} の DenyAwsbridgeIamWrite に email 方式の OIDC プロバイダーが無い`);
    for (const stack of email.stacks)
      if (!covered("DenyAwsbridgeStackWrite", stack.id))
        fail("A9", `${at} の DenyAwsbridgeStackWrite にスタック ${shownName(stack.name)} が無い`);
  }
}

/** A10: 要求した停止と失効（パラメーターのファイルと、実スタックの値）が、実現している。 */
function checkRequestedStop(
  actual: Record<string, string>,
  file: Wanted["parameterFile"],
  providerExists: boolean,
  fail: (id: string, reason: string) => void,
): void {
  const requested = [actual.RelayStop, typeof file === "object" ? file.RelayStop : undefined];
  if (providerExists && requested.includes("chain"))
    fail("A10", "chain を要求したのに OIDC プロバイダーが残っている");
  if (file === undefined) return;
  if (file === "unreadable") {
    fail("A10", "パラメーターのファイルを読めないので、停止と失効の指定を確かめられない");
    return;
  }
  for (const [name, byDefault] of Object.entries(EMERGENCY_PARAMETERS))
    if (actual[name] !== (file[name] ?? byDefault))
      fail(
        "A10",
        `スタックの ${name} がパラメーターのファイルと違う（書いた停止が効いていないか、そのファイルで更新すると停止が解ける）`,
      );
}

/** 条件なしで全部を拒否する文か、停止と失効の文。 */
const isEmergencyStatement = (s: Json) =>
  EMERGENCY_SIDS.includes(s.Sid) ||
  (s.Effect === "Deny" &&
    s.Condition === undefined &&
    list(s.Action).includes("*") &&
    list(s.Resource).includes("*"));

/** A10: 停止と失効。専用の名前のポリシーが、期待するロールにだけ、期待の中身である。 */
function checkEmergency(
  state: AwsAccountState,
  expected: ExpectedIam,
  settings: IamSettings,
  roleArn: (name: string) => string,
  now: number,
  fail: (id: string, reason: string) => void,
): void {
  const revoke = settings.revokeIssuedBefore;
  if (revoke !== undefined && !(Date.parse(revoke) <= now))
    fail("A10", "RevokeIssuedBefore が過去の時刻ではない");

  const wanted = new Map(Object.values(expected.roles).map((r) => [roleArn(r.name), r] as const));
  for (const role of state.roles) {
    const want = wanted.get(role.arn);
    const at = shownName(role.name);
    for (const name of EMERGENCY_NAMES) {
      const policy = want?.inline[name];
      if (!policy && Object.hasOwn(role.inline, name)) fail("A10", `${at} に ${name} がある`);
      else if (policy && !Object.hasOwn(role.inline, name)) fail("A10", `${at} に ${name} が無い`);
      else if (policy && normalizeJson(policy) !== normalizeJson(role.inline[name]))
        fail("A10", `${at} の ${name} が期待値と違う`);
    }
    if (!want) continue;
    for (const [name, doc] of Object.entries(role.inline))
      if (!EMERGENCY_NAMES.includes(name) && list(doc.Statement).some(isEmergencyStatement))
        fail("A10", `${at} の専用でないポリシーに停止か失効の文がある`);
  }
}

/** A11: MaxSessionDuration と permissions boundary。 */
function checkSessions(state: AwsAccountState, expected: ExpectedIam, add: Add): void {
  const boundary: string[] = [];
  const none: string[] = [];
  for (const { name } of Object.values(expected.roles)) {
    const at = shownName(name);
    const role = state.roleDetails[name]?.Role;
    if (!isObject(role)) {
      add("FAIL", "A11", `${at} の MaxSessionDuration を読めない`);
      continue;
    }
    if (role.MaxSessionDuration !== MAX_SESSION_SECONDS)
      add("FAIL", "A11", `${at} の MaxSessionDuration が ${MAX_SESSION_SECONDS} ではない`);
    (role.PermissionsBoundary === undefined ? none : boundary).push(at);
  }
  add(
    "INFO",
    "A11",
    `permissions boundary: あり ${boundary.join() || "なし"} / 無し ${none.join() || "なし"}`,
  );
}

// ---- 全アカウント ----

const byId = (a: Finding, b: Finding) => Number(a.id.slice(1)) - Number(b.id.slice(1));

/** 保存された aws のファイルの名前（拡張子なし）。読めなければ空。 */
function snapshotAliases(dir: string): string[] {
  try {
    return readdirSync(join(dir, "aws"))
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .map((f) => f.slice(0, -".json".length));
  } catch {
    return [];
  }
}

export function checkAws(
  input: SnapshotCheckInput,
  options: { now?: () => number } = {},
): Finding[] {
  const found = new Map<string, Finding>();
  const adder =
    (account?: string): Add =>
    (level, id, reason) => {
      const finding: Finding = {
        level,
        id,
        ...(account === undefined ? {} : { account: safeKey(account) }),
        reason,
      };
      found.set(JSON.stringify(finding), finding);
    };
  const failAll = (reason: string, account?: string) => {
    for (const id of ALL_IDS) adder(account)("FAIL", id, reason);
  };
  const now = options.now?.() ?? Date.now();

  let accounts: Map<string, Wanted>;
  try {
    accounts = wantedAccounts(input);
  } catch {
    failAll("設定を読めないので確かめられない");
    return [...found.values()].sort(byId);
  }

  for (const [alias, wanted] of accounts) {
    try {
      checkAccount(
        readAwsAccount(input.snapshotDir, alias, wanted.accountId),
        wanted,
        now,
        adder(alias),
      );
    } catch (e) {
      // 想定外の失敗の文面には値が入りうるので、種類だけを出す
      const reason =
        e instanceof SnapshotError ? e.message : `検査の途中の失敗（${(e as Error).name}）`;
      failAll(`${reason}ので確かめられない`, alias);
    }
  }
  for (const alias of snapshotAliases(input.snapshotDir))
    if (!accounts.has(alias))
      adder(alias)("FAIL", "A2", "accounts.json に無いアカウントの snapshot がある");

  return [...found.values()].sort(byId);
}
