// 変更前と後の設定から、権限の増減の表を作る。単位は（チーム, アカウント, 用途）。
// 「増」は人のレビュー担当の承認が要る。比べて判断できない変更も「増」に数える。
// 表に出すのは名前・Action・Resource・件数だけで、アカウント ID は伏せ、email と Access の ID は出さない。
import { DENY_OUTSIDE_AWS_MCP_STATEMENT } from "../../../src/teams/constants";
import type { FlagName, TeamsBundle } from "../../../src/teams/types";
import { membersOf, teamConfigs } from "./access-checks";
import { readSnapshotFile } from "./aws-checks";
import { buildTeamsBundle, type TeamsSources } from "./build";
import { normalizeJson } from "./expected-iam";

export type DiffKind = "増" | "減" | "変";
export interface DiffRow {
  kind: DiffKind;
  team?: string;
  account?: string;
  profile?: string;
  change: string;
}
export interface TeamsDiff {
  rows: DiffRow[];
  increased: boolean;
  /** 変更後にそのチームが選べる用途と、その flags の和。 */
  selectable: { team: string; profiles: string[]; flags: FlagName[] }[];
}
/** 変更前後の Access の snapshot のディレクトリ。 */
export interface MemberSnapshots {
  before: string;
  after: string;
}

// biome-ignore lint/suspicious/noExplicitAny: 設定はビルドで検証した後に読む
type Json = any;

interface Side {
  bundle: TeamsBundle;
  raw: { teams: Json; accounts: Json; relay: Json };
}

const side = (sources: TeamsSources): Side => ({
  // 形の誤りはここで止まる。後は検証済みとして読む
  bundle: buildTeamsBundle(sources).bundle,
  raw: { teams: sources.teams, accounts: sources.accounts, relay: sources.relay },
});

type Add = (kind: DiffKind, change: string, subject?: Omit<DiffRow, "kind" | "change">) => void;

const own = <T>(o: Record<string, T> | undefined, key: string): T | undefined =>
  o !== undefined && Object.hasOwn(o, key) ? o[key] : undefined;
const union = (a: object = {}, b: object = {}) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
const unique = <T>(a: Iterable<T>) => [...new Set(a)];
const minus = <T>(a: Iterable<T>, b: Set<T>) => unique(a).filter((x) => !b.has(x));

// ---- 用途の中身 ----

interface Atom {
  action: string;
  resource: string;
  condition: string;
}

/** Policy の Allow を（Action, Resource, 条件）の組にする。末尾の固定の Deny は変わらないので除く。 */
function atomsOf(policy: string): Atom[] {
  const fixed = normalizeJson(DENY_OUTSIDE_AWS_MCP_STATEMENT);
  return (JSON.parse(policy).Statement as Json[])
    .filter((s) => normalizeJson(s) !== fixed)
    .flatMap((s) =>
      [s.Action].flat().flatMap((action: string) =>
        [s.Resource].flat().map((resource: string) => ({
          action,
          resource,
          condition: normalizeJson(s.Condition ?? {}),
        })),
      ),
    );
}

const actionKey = (a: Atom) => a.action.toLowerCase();
const pairKey = (a: Atom) => `${actionKey(a)} ${a.resource}`;

function atomChanges(before: Atom[], after: Atom[], add: (kind: DiffKind, change: string) => void) {
  const compare = (kind: DiffKind, from: Atom[], to: Atom[], word: string) => {
    const actions = new Set(from.map(actionKey));
    const resources = new Set(from.map((a) => a.resource));
    const pairs = new Set(from.map(pairKey));
    const newActions = unique(to.filter((a) => !actions.has(actionKey(a))).map((a) => a.action));
    const newResources = minus(
      to.map((a) => a.resource),
      resources,
    );
    if (newActions.length > 0) add(kind, `Action の${word}: ${newActions.join(", ")}`);
    if (newResources.length > 0) add(kind, `Resource の${word}: ${newResources.join(", ")}`);
    const combined = to.filter(
      (a) => !pairs.has(pairKey(a)) && actions.has(actionKey(a)) && resources.has(a.resource),
    );
    if (combined.length > 0)
      add(
        kind,
        `Action と Resource の組み合わせの${word}: ${unique(combined.map((a) => a.action)).join(", ")}`,
      );
  };
  compare("増", before, after, "追加");
  compare("減", after, before, "削除");

  // 組は同じで条件だけが違うものは、広くなったかを比べて判断できない
  const conditions = (atoms: Atom[]) => {
    const map = new Map<string, Set<string>>();
    for (const a of atoms) map.set(pairKey(a), (map.get(pairKey(a)) ?? new Set()).add(a.condition));
    return map;
  };
  const [was, now] = [conditions(before), conditions(after)];
  const changed = after.filter((a) => {
    const previous = was.get(pairKey(a));
    return (
      previous && normalizeJson([...previous]) !== normalizeJson([...(now.get(pairKey(a)) ?? [])])
    );
  });
  if (changed.length > 0)
    add("増", `条件の変更: ${unique(changed.map((a) => a.action)).join(", ")}`);
}

function profileChanges(
  before: TeamsBundle,
  after: TeamsBundle,
  alias: string,
  name: string,
  add: (kind: DiffKind, change: string) => void,
) {
  const a = own(before.profiles, name);
  const b = own(after.profiles, name);
  if (!a || !b) return; // readonly は固定
  atomChanges(atomsOf(a.policies[alias] as string), atomsOf(b.policies[alias] as string), add);
  if (a.durationSeconds !== b.durationSeconds) {
    const longer = b.durationSeconds > a.durationSeconds;
    add(
      longer ? "増" : "減",
      `期間の${longer ? "延長" : "短縮"}: ${a.durationSeconds} 秒 → ${b.durationSeconds} 秒`,
    );
  }
  const added = minus(b.flags, new Set(a.flags));
  const removed = minus(a.flags, new Set(b.flags));
  if (added.length > 0) add("増", `flags の追加: ${added.join(", ")}`);
  if (removed.length > 0) add("減", `flags の削除: ${removed.join(", ")}`);
}

// ---- 割り当て・チーム・アカウント・共通の値 ----

function teamChanges(a: Side, b: Side, add: Add) {
  for (const team of union(a.bundle.teams, b.bundle.teams)) {
    const before = own(a.bundle.teams, team);
    const after = own(b.bundle.teams, team);
    for (const account of union(before?.grants, after?.grants)) {
      const was = new Set(own(before?.grants, account) ?? []);
      const now = new Set(own(after?.grants, account) ?? []);
      for (const profile of [...new Set([...was, ...now])].sort()) {
        const subject = { team, account, profile };
        if (!was.has(profile)) add("増", "割り当ての追加", subject);
        else if (!now.has(profile)) add("減", "割り当ての削除", subject);
        else
          profileChanges(a.bundle, b.bundle, account, profile, (kind, change) =>
            add(kind, change, subject),
          );
      }
    }
    if (!before) add("増", "Access の対応の追加", { team });
    else if (!after) add("減", "Access の対応の削除", { team });
    else {
      const keys = (["accountId", "appId", "aud", "policyId"] as const).filter(
        (k) => before.access[k] !== after.access[k],
      );
      if (keys.length > 0) add("増", `Access の対応の変更: ${keys.join(", ")}`, { team });
      if (before.default !== after.default) add("変", `default の変更: ${after.default}`, { team });
    }
    const declared = (s: Side) =>
      own<Json>(s.raw.teams.teams, team)?.emailOverlapAccepted !== undefined;
    if (!declared(a) && declared(b)) add("増", "emailOverlapAccepted の追加", { team });
    if (declared(a) && !declared(b) && after) add("減", "emailOverlapAccepted の削除", { team });
  }

  const retired = (s: Side) => new Set<string>(s.raw.teams.retiredTeamIds ?? []);
  for (const team of minus(retired(a), retired(b))) add("増", "退役した ID の取り消し", { team });
  for (const team of minus(retired(b), retired(a))) add("変", "退役した ID の追加", { team });
}

function accountChanges(a: Side, b: Side, add: Add) {
  for (const account of union(a.raw.accounts, b.raw.accounts)) {
    const before = own<Json>(a.raw.accounts, account);
    const after = own<Json>(b.raw.accounts, account);
    const subject = { account };
    if (!after) {
      add("減", "アカウントの削除", subject);
      continue;
    }
    if (!before?.enablePowerUser && after.enablePowerUser)
      add("増", "enablePowerUser が true になる", subject);
    if (before?.enablePowerUser && !after.enablePowerUser)
      add("減", "enablePowerUser が false になる", subject);
    if (!before) {
      add("増", "アカウントの追加", subject);
      continue;
    }
    for (const key of ["accountId", "accountRole", "targetRegion"])
      if (before[key] !== after[key]) add("増", `${key} の変更`, subject);
    const was = (own(a.bundle.accounts, account) as Json).limits;
    const now = (own(b.bundle.accounts, account) as Json).limits;
    for (const key of union(was, now))
      if (was[key] !== now[key])
        add(
          now[key] > was[key] ? "増" : "減",
          `limits の ${key}: ${was[key]} → ${now[key]}`,
          subject,
        );
  }
}

/** 局所部を指定した形は email そのものになりうるので、伏せる。 */
const shownPattern = (pattern: string) => {
  const at = pattern.lastIndexOf("@");
  return /^\*+$/.test(pattern.slice(0, at)) ? pattern : `***${pattern.slice(at)}`;
};

function relayChanges(a: Side, b: Side, add: Add) {
  const before = a.raw.relay;
  const after = b.raw.relay;
  for (const key of ["cloudflareAccountId", "workerId", "audiences", "path", "roleNames"])
    if (normalizeJson(before[key]) !== normalizeJson(after[key]))
      add("増", `relay.json の ${key} の変更`);
  const was = new Set<string>(before.allowedSourceIdentityPatterns);
  const now = new Set<string>(after.allowedSourceIdentityPatterns);
  for (const p of minus(now, was)) add("増", `許可パターンの追加: ${shownPattern(p)}`);
  for (const p of minus(was, now)) add("減", `許可パターンの削除: ${shownPattern(p)}`);
}

// ---- メンバー ----

/** チームごとのメンバー。読めないチームは入らない。 */
function teamMembers(dir: string, sources: TeamsSources): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const team of teamConfigs(sources.teams)) {
    try {
      const file = readSnapshotFile(dir, "access", team.access.accountId);
      const policy = (file.policies as Json)?.[team.access.policyId];
      const members = policy?.id === team.access.policyId ? membersOf(policy) : undefined;
      if (members) found.set(team.id, new Set(members.map((m) => m.toLowerCase())));
    } catch {
      // 読めないチームは、呼ぶ側が「確かめられない」にする
    }
  }
  return found;
}

function memberChanges(
  before: TeamsSources,
  after: TeamsSources,
  snapshots: MemberSnapshots,
  add: Add,
) {
  const was = teamMembers(snapshots.before, before);
  const now = teamMembers(snapshots.after, after);
  const ids = (s: TeamsSources) => new Set(teamConfigs(s.teams).map((t) => t.id));
  const previous = ids(before);
  for (const team of ids(after)) {
    const a = previous.has(team) ? was.get(team) : new Set<string>();
    const b = now.get(team);
    if (!a || !b) {
      add("増", "メンバーの増減を確かめられない", { team });
      continue;
    }
    const added = minus(b, a).length;
    const removed = minus(a, b).length;
    if (added > 0) add("増", `メンバーの追加: ${added} 人`, { team });
    if (removed > 0) add("減", `メンバーの削除: ${removed} 人`, { team });
  }
}

// ---- 全体 ----

function selectableOf(bundle: TeamsBundle): TeamsDiff["selectable"] {
  return Object.entries(bundle.teams)
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([team, value]) => {
      const granted = Object.entries(value.grants).flatMap(([alias, names]) =>
        names.map((name) => ({ alias, name })),
      );
      return {
        team,
        profiles: granted.map((g) => `${g.alias}_${g.name}`).sort(),
        flags: [
          ...new Set(granted.flatMap((g) => own(bundle.profiles, g.name)?.flags ?? [])),
        ].sort(),
      };
    });
}

/** 設定がビルドできなければ TeamsConfigError。 */
export function diffTeams(
  before: TeamsSources,
  after: TeamsSources,
  members?: MemberSnapshots,
): TeamsDiff {
  const a = side(before);
  const b = side(after);
  const rows: DiffRow[] = [];
  const add: Add = (kind, change, subject = {}) => rows.push({ kind, ...subject, change });

  teamChanges(a, b, add);
  accountChanges(a, b, add);
  relayChanges(a, b, add);
  if (members) memberChanges(before, after, members, add);

  const order = (r: DiffRow) => [r.team ?? "", r.account ?? "", r.profile ?? ""].join(" ");
  rows.sort((x, y) => (order(x) < order(y) ? -1 : order(x) > order(y) ? 1 : 0));
  return {
    rows,
    increased: rows.some((r) => r.kind === "増"),
    selectable: selectableOf(b.bundle),
  };
}

/** 表の 1 マス。アカウント ID を伏せ、表が崩れる文字を置き換える。 */
const cell = (value: string | undefined) =>
  (value ?? "-")
    .replace(/\d{12}/g, "<account>")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ");

export function renderDiff(diff: TeamsDiff): string {
  const table = (head: string[], body: string[][]) =>
    [head, head.map(() => "---"), ...body].map((row) => `| ${row.join(" | ")} |`);
  return `${[
    "## チーム方式の権限の増減",
    "",
    diff.increased ? "「増」がある。人のレビュー担当の承認が要る。" : "「増」は無い。",
    "",
    ...(diff.rows.length === 0
      ? ["変更は無い。"]
      : table(
          ["区分", "チーム", "アカウント", "用途", "内容"],
          diff.rows.map((r) =>
            [r.kind, r.team, r.account, r.profile, r.change].map((v) => cell(v)),
          ),
        )),
    "",
    "## 変更後にチームが選べる用途",
    "",
    ...table(
      ["チーム", "用途", "flags の和"],
      diff.selectable.map((t) => [
        cell(t.team),
        cell(t.profiles.join(", ")),
        cell(t.flags.join(", ") || "なし"),
      ]),
    ),
  ].join("\n")}\n`;
}
