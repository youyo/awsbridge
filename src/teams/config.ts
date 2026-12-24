// 展開済みの設定（awsbridge:teams の中身）の検証。副作用のない純粋関数だけを置く。
// 生成物は人が差し替えられるので、ビルドを信じずにここでもう一度、権限の境目を確かめる。
// 形の検査の部品はビルド（scripts/teams/lib/）も使う。エラー文には場所と理由だけを入れ、値は入れない。
import {
  DENY_OUTSIDE_AWS_MCP_STATEMENT,
  MAX_CONCURRENCY,
  MAX_RATE_PER_SECOND,
  POLICY_MAX_CHARS,
  PROFILE_DURATION_MAX_SECONDS,
  PROFILE_DURATION_MIN_SECONDS,
} from "./constants";
import type {
  AccountLimits,
  BundleAccount,
  BundleProfile,
  BundleTeam,
  FlagName,
  TeamsBundle,
} from "./types";

export class TeamsConfigError extends Error {
  constructor(where: string, reason: string) {
    super(`${where}: ${reason}`);
    this.name = "TeamsConfigError";
  }
}

export const TEAM_ID_RE = /^[a-z0-9-]{1,16}$/;
export const NAME_RE = /^[a-z0-9-]{1,24}$/; // アカウントの別名と用途の名前
export const PROFILE_ID_MAX_CHARS = 64; // <別名>_<用途>
export const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d$/;
export const ACTION_RE = /^[a-z0-9-]+:[A-Za-z0-9]+$/; // * も ? も書けない
export const POLICY_CHARS_RE = /^[\x20-\xFF]*$/; // AWS が Policy に受ける範囲（整形しない）
export const DESCRIPTION_MAX_CHARS = 200;
export const FLAG_NAMES: readonly FlagName[] = [
  "execute",
  "delete",
  "cost",
  "externalShare",
  "persistence",
];
const LIMIT_KEYS: readonly (keyof AccountLimits)[] = [
  "ratePerSecond",
  "burst",
  "concurrency",
  "perTeamConcurrency",
  "perUserConcurrency",
  "queueMax",
  "queueWaitMs",
];
export const ROLE_ARN_RE = /^arn:aws[a-z-]*:iam::(\d{12}):role\/[\w+=,.@/-]+$/;

export function fail(where: string, reason: string): never {
  throw new TeamsConfigError(where, reason);
}

/** エラー文に出してよい鍵の名前だけを通す。書き誤りで email や ID が鍵になっていても出さない。 */
export const safeKey = (key: string): string =>
  /^[A-Za-z0-9_-]{1,40}$/.test(key) && !/\d{12}/.test(key) ? key : "?";

export function record(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return fail(where, "オブジェクトではない");
  return value as Record<string, unknown>;
}

/** required をすべて持ち、required と optional のほかの鍵を持たないオブジェクト。 */
export function fields(
  value: unknown,
  where: string,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  const o = record(value, where);
  for (const key of Object.keys(o))
    if (!required.includes(key) && !optional.includes(key)) fail(where, `未知の鍵 ${safeKey(key)}`);
  for (const key of required) if (!Object.hasOwn(o, key)) fail(where, `${key} が無い`);
  return o;
}

/** 名前を鍵にした対応表を [鍵, 値, 場所] の列にする。 */
export function namedEntries(
  value: unknown,
  where: string,
  keyRe: RegExp,
): [string, unknown, string][] {
  return Object.entries(record(value, where)).map(([key, v]) => {
    const at = `${where}.${safeKey(key)}`;
    if (!keyRe.test(key)) fail(at, "名前の形が不正");
    return [key, v, at];
  });
}

export function text(value: unknown, where: string, re?: RegExp): string {
  if (typeof value !== "string" || value === "") return fail(where, "空でない文字列ではない");
  if (re && !re.test(value)) fail(where, "形が不正");
  return value;
}

export function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) return fail(where, "空でない配列ではない");
  return value;
}

export function positiveInteger(value: unknown, where: string, max?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    return fail(where, "正の整数ではない");
  if (max !== undefined && value > max) fail(where, `${max} を超えている`);
  return value;
}

/** 流量の上限。書かれた項目だけを返す（partial でなければ全項目が必須）。 */
export function limitsOf(value: unknown, where: string, partial: true): Partial<AccountLimits>;
export function limitsOf(value: unknown, where: string, partial: false): AccountLimits;
export function limitsOf(value: unknown, where: string, partial: boolean): Partial<AccountLimits> {
  const o = fields(value, where, partial ? [] : LIMIT_KEYS, LIMIT_KEYS);
  const max: Partial<AccountLimits> = {
    ratePerSecond: MAX_RATE_PER_SECOND,
    concurrency: MAX_CONCURRENCY,
  };
  return Object.fromEntries(
    LIMIT_KEYS.filter((k) => Object.hasOwn(o, k)).map((k) => [
      k,
      positiveInteger(o[k], `${where}.${k}`, max[k]),
    ]),
  );
}

export const descriptionOf = (value: unknown, where: string): string => {
  const s = text(value, where);
  if (s.length > DESCRIPTION_MAX_CHARS) fail(where, `${DESCRIPTION_MAX_CHARS} 文字を超えている`);
  return s;
};

export const durationOf = (value: unknown, where: string): number => {
  const n = positiveInteger(value, where, PROFILE_DURATION_MAX_SECONDS);
  if (n < PROFILE_DURATION_MIN_SECONDS) fail(where, "短すぎる");
  return n;
};

/** 鍵に Object の組み込みの名前（constructor など）が来ても当たらない対応表にする。 */
const table = <T>(entries: [string, T][]): Record<string, T> => {
  const o: Record<string, T> = Object.create(null);
  for (const [key, value] of entries) o[key] = value;
  return o;
};

const DENY_TEXT = JSON.stringify(DENY_OUTSIDE_AWS_MCP_STATEMENT);

/** poweruser の子に渡す Policy: 圧縮 JSON、列挙した Allow だけ、最後の文は固定の Deny。 */
function policyOf(value: unknown, where: string): string {
  const source = text(value, where);
  if (source.length > POLICY_MAX_CHARS) fail(where, `${POLICY_MAX_CHARS} 文字を超えている`);
  if (!POLICY_CHARS_RE.test(source)) fail(where, "Policy に使えない文字がある");
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return fail(where, "JSON ではない");
  }
  // 整形した JSON と、同じ鍵の重なり（後の値が黙って勝つ）はここで落ちる
  if (JSON.stringify(parsed) !== source) fail(where, "圧縮した JSON ではない");
  const doc = fields(parsed, where, ["Version", "Statement"]);
  if (doc.Version !== "2012-10-17") fail(where, "Version が不正");
  const statements = list(doc.Statement, where);
  if (statements.length < 2) fail(where, "Allow の文が無い");
  if (JSON.stringify(statements.at(-1)) !== DENY_TEXT) fail(where, "最後の文が固定の Deny でない");
  for (const statement of statements.slice(0, -1)) {
    const s = fields(statement, where, ["Effect", "Action", "Resource"], ["Condition"]);
    if (s.Effect !== "Allow") fail(where, "固定の Deny のほかは Allow だけ");
    for (const action of list(s.Action, where)) text(action, `${where}.Action`, ACTION_RE);
  }
  return source;
}

function accountOf(value: unknown, where: string): [BundleAccount, string] {
  const o = fields(value, where, ["relayRoleArn", "roleArns", "limits"], ["targetRegion"]);
  const roles = fields(o.roleArns, `${where}.roleArns`, ["readonly"], ["poweruser"]);
  const relayRoleArn = text(o.relayRoleArn, `${where}.relayRoleArn`, ROLE_ARN_RE);
  const readonly = text(roles.readonly, `${where}.roleArns.readonly`, ROLE_ARN_RE);
  const poweruser =
    roles.poweruser === undefined
      ? undefined
      : text(roles.poweruser, `${where}.roleArns.poweruser`, ROLE_ARN_RE);
  const arns = [relayRoleArn, readonly, ...(poweruser === undefined ? [] : [poweruser])];
  const accountIds = new Set(arns.map((arn) => ROLE_ARN_RE.exec(arn)?.[1] as string));
  if (accountIds.size !== 1) fail(where, "ロールのアカウントがそろっていない");
  if (new Set(arns).size !== arns.length) fail(where, "同じロールを 2 つの役に使っている");
  const account: BundleAccount = {
    relayRoleArn,
    roleArns: { readonly, ...(poweruser === undefined ? {} : { poweruser }) },
    ...(o.targetRegion === undefined
      ? {}
      : { targetRegion: text(o.targetRegion, `${where}.targetRegion`, REGION_RE) }),
    limits: limitsOf(o.limits, `${where}.limits`, false),
  };
  return [account, [...accountIds][0] as string];
}

function profileOf(
  value: unknown,
  where: string,
  accounts: Record<string, BundleAccount>,
): BundleProfile {
  const o = fields(value, where, ["role", "description", "durationSeconds", "flags", "policies"]);
  if (o.role !== "poweruser") fail(`${where}.role`, "poweruser だけ");
  if (!Array.isArray(o.flags) || !o.flags.every((f) => FLAG_NAMES.includes(f as FlagName)))
    fail(`${where}.flags`, "未知の flag");
  const policies = namedEntries(o.policies, `${where}.policies`, NAME_RE).map(
    ([alias, policy, at]): [string, string] => {
      if (!accounts[alias]?.roleArns.poweruser) fail(at, "poweruser を置かないアカウント");
      return [alias, policyOf(policy, at)];
    },
  );
  return {
    role: "poweruser",
    description: descriptionOf(o.description, `${where}.description`),
    durationSeconds: durationOf(o.durationSeconds, `${where}.durationSeconds`),
    flags: [...(o.flags as FlagName[])],
    policies: table(policies),
  };
}

function teamOf(
  value: unknown,
  where: string,
  accounts: Record<string, BundleAccount>,
  profiles: Record<string, BundleProfile>,
): BundleTeam {
  const o = fields(value, where, ["access", "configVersion", "default", "grants"]);
  const a = fields(o.access, `${where}.access`, ["accountId", "appId", "aud", "policyId"]);
  const grants = namedEntries(o.grants, `${where}.grants`, NAME_RE).map(
    ([alias, names, at]): [string, string[]] => {
      if (!accounts[alias]) fail(at, "アカウントが定義に無い");
      const granted = list(names, at).map((n) => text(n, at, NAME_RE));
      if (new Set(granted).size !== granted.length) fail(at, "用途が重なっている");
      if (!granted.includes("readonly")) fail(at, "readonly が無い");
      for (const name of granted)
        if (name !== "readonly" && profiles[name]?.policies[alias] === undefined)
          fail(at, "このアカウントの用途の定義が無い");
      return [alias, granted];
    },
  );
  const fallback = text(o.default, `${where}.default`);
  if (!grants.some(([alias]) => fallback === `${alias}_readonly`))
    fail(`${where}.default`, "与えた <別名>_readonly ではない");
  return {
    access: {
      accountId: text(a.accountId, `${where}.access.accountId`),
      appId: text(a.appId, `${where}.access.appId`),
      aud: text(a.aud, `${where}.access.aud`),
      policyId: text(a.policyId, `${where}.access.policyId`),
    },
    configVersion: text(o.configVersion, `${where}.configVersion`, /^[0-9a-f]{64}$/),
    default: fallback,
    grants: table(grants),
  };
}

/**
 * 展開済みの設定を検証して、写しを返す。対応表は Object の組み込みの名前を持たない。
 * 不正は TeamsConfigError（呼ぶ側はチームの入口を閉じる）。
 */
export function parseTeamsBundle(raw: unknown): TeamsBundle {
  const o = fields(raw, "bundle", ["formatVersion", "accounts", "profiles", "teams"]);
  if (o.formatVersion !== 1) fail("formatVersion", "対応していない版");

  const accountIds = new Set<string>();
  const accounts = table(
    namedEntries(o.accounts, "accounts", NAME_RE).map(
      ([alias, value, at]): [string, BundleAccount] => {
        const [account, id] = accountOf(value, at);
        if (accountIds.has(id)) fail(at, "別の別名と同じアカウント");
        accountIds.add(id);
        return [alias, account];
      },
    ),
  );

  const profiles = table(
    namedEntries(o.profiles, "profiles", NAME_RE).map(
      ([name, value, at]): [string, BundleProfile] => {
        if (name === "readonly") fail(at, "readonly は定義できない");
        return [name, profileOf(value, at, accounts)];
      },
    ),
  );

  const seen = { appId: new Set<string>(), aud: new Set<string>(), policyId: new Set<string>() };
  const teams = table(
    namedEntries(o.teams, "teams", TEAM_ID_RE).map(([id, value, at]): [string, BundleTeam] => {
      const team = teamOf(value, at, accounts, profiles);
      for (const key of ["appId", "aud", "policyId"] as const) {
        if (seen[key].has(team.access[key])) fail(`${at}.access.${key}`, "ほかのチームと同じ");
        seen[key].add(team.access[key]);
      }
      return [id, team];
    }),
  );

  return { formatVersion: 1, accounts, profiles, teams };
}
