// 実際の Cloudflare Access の状態の検査（C1〜C6）。読めないもの・知らない形は FAIL にする。
// 理由の文には項目の名前と件数だけを入れ、email・ID は入れない。

import { isSourceIdentity } from "../../../src/teams/access";
import { record, safeKey, text } from "../../../src/teams/config";
import {
  array,
  emailModeOf,
  globMatches,
  need,
  object,
  readAwsAccount,
  readSnapshotFile,
  SnapshotError,
} from "./aws-checks";
import { type Finding, relayValues, type SnapshotCheckInput } from "./static-checks";

// biome-ignore lint/suspicious/noExplicitAny: 外から来る任意の形を、下で確かめながら読む
type Json = any;

interface TeamConfig {
  id: string;
  access: { accountId: string; appId: string; aud: string; policyId: string };
  aliases: string[];
  overlapAccepted: boolean;
}

interface AccessState {
  apps: Json[];
  policies: Record<string, Json>;
}

const ALL_IDS = ["C1", "C2", "C3", "C4", "C5", "C6"];

export function teamConfigs(raw: unknown): TeamConfig[] {
  const teams = record(record(raw, "teams.json").teams, "teams");
  return Object.entries(teams).map(([id, value]) => {
    const team = record(value, "teams");
    const access = record(team.access, "teams.access");
    return {
      id,
      access: {
        accountId: text(access.accountId, "access.accountId", /^[0-9a-f]{32}$/),
        appId: text(access.appId, "access.appId"),
        aud: text(access.aud, "access.aud"),
        policyId: text(access.policyId, "access.policyId"),
      },
      aliases: Object.keys(record(team.grants, "teams.grants")),
      overlapAccepted: team.emailOverlapAccepted !== undefined,
    };
  });
}

function readAccess(dir: string, accountId: string): AccessState {
  const file = readSnapshotFile(dir, "access", accountId);
  need(file.accountId === accountId, "別のアカウントの snapshot ");
  return {
    apps: array(file.apps, "Access のアプリの一覧").map((a) => object(a, "Access のアプリ")),
    policies: object(file.policies, "Access のポリシー"),
  };
}

const isAbsentOrEmpty = (v: unknown): boolean =>
  v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/** {"email":{"email":"..."}} の形なら小文字の email。それ以外は undefined。 */
function emailOfRule(rule: Json): string | undefined {
  if (typeof rule !== "object" || rule === null || Object.keys(rule).join() !== "email") return;
  const inner = rule.email;
  if (typeof inner !== "object" || inner === null || Object.keys(inner).join() !== "email") return;
  return typeof inner.email === "string" && inner.email !== "" ? inner.email : undefined;
}

/** Worker の所属の確かめと同じ「許す形」のメンバー。外れたら undefined。 */
export function membersOf(policy: Json): string[] | undefined {
  const { decision, include, exclude, require } = policy ?? {};
  if (decision !== "allow" || !isAbsentOrEmpty(exclude) || !isAbsentOrEmpty(require)) return;
  if (!Array.isArray(include) || include.length === 0) return;
  const emails = include.map(emailOfRule);
  if (emails.some((e) => e === undefined)) return;
  return emails as string[];
}

/** アプリが守る、公開のホストとパス。知らない形があれば undefined。 */
function appUris(app: Json): string[] | undefined {
  const uris: unknown[] = [];
  if (app.destinations !== undefined) {
    if (!Array.isArray(app.destinations)) return;
    for (const d of app.destinations) {
      if (d?.type !== "public") return;
      uris.push(d.uri);
    }
  }
  if (app.self_hosted_domains !== undefined) {
    if (!Array.isArray(app.self_hosted_domains)) return;
    uris.push(...app.self_hosted_domains);
  }
  if (app.domain !== undefined) uris.push(app.domain);
  if (uris.length === 0 || !uris.every((u) => typeof u === "string" && u !== "")) return;
  return uris as string[];
}

function onlyTeamPath(uri: string, team: string): boolean {
  const slash = uri.indexOf("/");
  if (slash <= 0 || uri.slice(0, slash).includes("*")) return false;
  return uri.slice(slash).startsWith(`/t/${team}/`);
}

type Fail = (level: Finding["level"], id: string, reason: string) => void;

/** C1・C3・C5: アプリとポリシーの対応。 */
function checkApp(team: TeamConfig, teams: TeamConfig[], state: AccessState, add: Fail): Json {
  const fail = (id: string, reason: string) => add("FAIL", id, reason);
  const { appId, aud, policyId } = team.access;

  const found = state.policies[policyId];
  const policy = found?.id === policyId ? found : undefined;
  if (!policy) fail("C1", "設定のポリシー ID のポリシーを読めない");

  const apps = state.apps.filter((a) => a.id === appId);
  const app = apps.length === 1 ? apps[0] : undefined;
  if (!app) {
    fail("C1", "設定のアプリ ID のアプリが無い");
    fail("C5", "アプリが無いので、パスを確かめられない");
  } else {
    if (app.aud !== aud) fail("C1", "アプリの AUD が設定と違う");
    const attached = Array.isArray(app.policies) ? app.policies.map((p: Json) => p?.id) : [];
    if (attached.length !== 1 || attached[0] !== policyId)
      fail("C1", "アプリに付くポリシーが、設定のポリシー 1 つだけではない");
    const uris = appUris(app);
    if (!uris) fail("C5", "アプリのパスの形が分からない");
    else if (!uris.every((u) => onlyTeamPath(u, team.id)))
      fail("C5", `アプリのパスが /t/${safeKey(team.id)}/ の下だけではない`);
  }

  for (const other of teams) {
    if (other.id === team.id) continue;
    for (const key of ["appId", "aud", "policyId"] as const)
      if (other.access[key] === team.access[key]) fail("C3", `${key} をほかのチームと共有している`);
  }
  for (const other of state.apps) {
    if (other.id === appId) continue;
    if (other.aud === aud) fail("C3", "同じ AUD を持つアプリがほかにある");
    if (Array.isArray(other.policies) && other.policies.some((p: Json) => p?.id === policyId))
      fail("C3", "同じポリシーがほかのアプリにも付いている");
  }
  if (!policy) fail("C3", "ポリシーを読めないので、ほかに使うアプリが無いか確かめられない");
  else {
    // 使っているアプリの数が返らないときは、すべてのアプリの一覧が分かるときだけ確かめられたとする
    if (policy.app_count !== undefined) {
      if (policy.app_count !== 1) fail("C3", "ポリシーを使うアプリが 1 つではない");
    } else if (!state.apps.every((a) => Array.isArray(a.policies)))
      fail("C3", "ポリシーをほかのアプリが使っていないか確かめられない");
  }
  return policy;
}

/** 割り当てたアカウントの email 方式の許可パターンに合うメンバー。 */
function emailOverlap(
  dir: string,
  team: TeamConfig,
  accounts: Record<string, unknown>,
  members: string[] | undefined,
): { matched: number; unreadable: boolean } {
  let unreadable = false;
  const patterns: string[] = [];
  for (const alias of team.aliases) {
    try {
      const accountId = text(
        record(accounts[alias], "accounts").accountId,
        "accountId",
        /^\d{12}$/,
      );
      const email = emailModeOf(readAwsAccount(dir, alias, accountId));
      if (!email.present) continue;
      // メンバーを読めなければ、重なりを確かめられない
      if (!email.patterns || !members) unreadable = true;
      patterns.push(...(email.patterns ?? []));
    } catch {
      unreadable = true;
    }
  }
  const matched = (members ?? []).filter((m) =>
    patterns.some((p) => globMatches(p, m, "i")),
  ).length;
  return { matched, unreadable };
}

export function checkAccess(input: SnapshotCheckInput): Finding[] {
  const found = new Map<string, Finding>();
  const adder =
    (team?: string): Fail =>
    (level, id, reason) => {
      const finding: Finding = {
        level,
        id,
        ...(team === undefined ? {} : { team: safeKey(team) }),
        reason,
      };
      found.set(JSON.stringify(finding), finding);
    };
  const sorted = () =>
    [...found.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));

  let teams: TeamConfig[];
  let patterns: string[];
  let accounts: Record<string, unknown>;
  try {
    need(input.sources, "設定を読めない");
    const sources = input.sources as NonNullable<typeof input.sources>;
    teams = teamConfigs(sources.teams);
    patterns = relayValues(sources.relay).allowedSourceIdentityPatterns;
    accounts = record(sources.accounts, "accounts");
  } catch {
    for (const id of ALL_IDS) adder()("FAIL", id, "設定を読めないので確かめられない");
    return sorted();
  }

  for (const team of teams) {
    const add = adder(team.id);
    let members: string[] | undefined;
    try {
      const state = readAccess(input.snapshotDir, team.access.accountId);
      const policy = checkApp(team, teams, state, add);
      members = policy ? membersOf(policy) : undefined;
      if (!policy) {
        add("FAIL", "C2", "ポリシーを読めないので確かめられない");
      } else if (!members) {
        add("FAIL", "C2", "ポリシーが、email の列挙だけの許可の形ではない");
      }
    } catch (e) {
      const reason =
        e instanceof SnapshotError ? e.message : `検査の途中の失敗（${(e as Error).name}）`;
      for (const id of ["C1", "C2", "C3", "C4", "C5"])
        add("FAIL", id, `${reason}ので確かめられない`);
    }

    // C4: メンバーの email の形
    if (!members) add("FAIL", "C4", "メンバーを読めないので確かめられない");
    else {
      const allowed = (email: string) =>
        isSourceIdentity(email) && patterns.some((p) => globMatches(p, email.toLowerCase()));
      const bad = members.filter((m) => !allowed(m)).length;
      if (bad > 0)
        add(
          "FAIL",
          "C4",
          `メンバー ${bad} 人の email が、SourceIdentity の形か許可パターンに合わない`,
        );
    }

    // C6: email 方式との重なり
    const overlap = emailOverlap(input.snapshotDir, team, accounts, members);
    const level = team.overlapAccepted ? "WARN" : "FAIL";
    if (overlap.matched > 0)
      add(level, "C6", `メンバー ${overlap.matched} 人が email 方式の許可パターンに合う`);
    if (overlap.unreadable)
      add(level, "C6", "email 方式との重なりを確かめられない（許可パターンかメンバーを読めない）");
  }
  return sorted();
}
