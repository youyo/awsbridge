// aws_profile（<アカウントの別名>_<用途>）の解決と、list_aws_profiles の中身。
// そのチームに割り当てた名前だけを解決する。解決できないものは、既定や弱い権限に落とさず拒否する。
import { listToolCall } from "./rpc";
import type { FlagName, ResolvedTarget, TeamSelection, TeamsBundle } from "./types";

export interface TeamProfileInfo {
  name: string; // aws_profile に指定する値
  account: string;
  profile: string; // 用途
  role: "readonly" | "poweruser";
  description: string;
  flags?: FlagName[]; // readonly は持たない
}

/** list_aws_profiles が返す内容。ARN・アカウント ID・Policy は含めない。 */
export interface TeamProfilesListing {
  default: string;
  profiles: TeamProfileInfo[];
}

/** チームの入口の tools/list に出す説明。チームやアカウントの名前は入れない。 */
export const TEAM_TOOLS_LIST_TEXT = {
  awsProfile:
    "`<アカウント>_<用途>`。読むときは `_readonly`。変えるときだけ、その操作の用途を要求ごとに指定する。一覧は list_aws_profiles。省略すると既定の readonly",
  listTool:
    "aws_profile に指定できるプロファイルの一覧（名前、アカウント、用途、説明）と、省略時に使われる既定のプロファイル名を返す。",
};

const READONLY = "readonly";
const READONLY_DESCRIPTION = "読み取りだけ（ReadOnlyAccess）";
// 別名と用途は各 24 文字まで（全体は 49 文字以内になる）
const AWS_PROFILE_RE = /^([a-z0-9-]{1,24})_([a-z0-9-]{1,24})$/;

type ErrorCode = Extract<TeamSelection, { kind: "error" }>["code"];
type Resolution = { target: ResolvedTarget } | { error: ErrorCode };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// 名前は要求から来るので、プロトタイプの値（constructor など）を引かない
const own = <T>(record: Record<string, T>, key: string): T | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const teamOf = (b: TeamsBundle, team: string) => own(b.teams, team);

/** 1 つの名前を、そのチームの割り当ての中で解く。一覧と選択の両方がこれを通る。 */
function resolveName(b: TeamsBundle, team: string, value: unknown): Resolution {
  if (typeof value !== "string") return { error: "invalid_aws_profile" };
  const m = AWS_PROFILE_RE.exec(value);
  if (!m) return { error: "invalid_aws_profile" };
  const alias = m[1] as string;
  const profileName = m[2] as string;
  const notGranted: Resolution = { error: "unknown_aws_profile" };

  const grants = teamOf(b, team)?.grants;
  if (!grants || !own(grants, alias)?.includes(profileName)) return notGranted;
  const account = own(b.accounts, alias);
  if (!account) return notGranted;
  const base = {
    accountAlias: alias,
    relayRoleArn: account.relayRoleArn,
    ...(account.targetRegion !== undefined ? { targetRegion: account.targetRegion } : {}),
    limits: account.limits,
  };

  if (profileName === READONLY) {
    return {
      target: {
        ...base,
        roleArn: account.roleArns.readonly,
        profile: { roleKind: "readonly", name: "readonly" },
      },
    };
  }
  const definition = own(b.profiles, profileName);
  const policy = definition ? own(definition.policies, alias) : undefined;
  const roleArn = account.roleArns.poweruser;
  if (!definition || !policy || !roleArn) return notGranted;
  return {
    target: {
      ...base,
      roleArn,
      profile: {
        roleKind: "poweruser",
        name: profileName,
        policy,
        durationSeconds: definition.durationSeconds,
      },
    },
  };
}

/** 省略したときの解決。default は readonly に限る。 */
function resolveDefault(b: TeamsBundle, team: string): Resolution {
  const name = teamOf(b, team)?.default;
  const r = name === undefined ? undefined : resolveName(b, team, name);
  return r && "target" in r && r.target.profile.roleKind === "readonly"
    ? r
    : { error: "unknown_aws_profile" };
}

/** tools/call の arguments から aws_profile を取り除いて返す。指定が無ければ undefined。 */
function takeAwsProfile(msg: unknown): { value: unknown } | undefined {
  if (!isObj(msg) || msg.method !== "tools/call" || !isObj(msg.params)) return undefined;
  const args = msg.params.arguments;
  if (!isObj(args) || !Object.hasOwn(args, "aws_profile")) return undefined;
  const value = args.aws_profile;
  delete args.aws_profile;
  return { value };
}

/**
 * 要求の本文（パース済み JSON-RPC）から使うアカウントと用途を決める。
 * 副作用: すべての tools/call の arguments から aws_profile を取り除く（上流へ送らないため）。
 * バッチは全要素が同じ名前のときだけ通す。指定の無い要素（tools/call 以外を含む）は default と数える。
 */
export function resolveTarget(b: TeamsBundle, team: string, rpc: unknown): TeamSelection {
  const messages: unknown[] = Array.isArray(rpc) ? rpc : [rpc];
  const picks = messages.map(takeAwsProfile);
  if (listToolCall(rpc)?.kind === "batch") return { kind: "error", code: "batch_not_supported" };

  const targets = new Map<string, ResolvedTarget>();
  for (const pick of picks.length > 0 ? picks : [undefined]) {
    const r = pick ? resolveName(b, team, pick.value) : resolveDefault(b, team);
    if ("error" in r) return { kind: "error", code: r.error };
    targets.set(`${r.target.accountAlias}_${r.target.profile.name}`, r.target);
  }
  const [target, ...others] = [...targets.values()];
  if (!target || others.length > 0) return { kind: "error", code: "batch_not_supported" };
  return { kind: "target", target };
}

/** そのチームが使える名前の一覧（default が先頭、残りは割り当ての順）。未知のチームは例外。 */
export function listTeamProfiles(b: TeamsBundle, team: string): TeamProfilesListing {
  const config = teamOf(b, team);
  if (!config) throw new Error("unknown team");
  const granted = Object.entries(config.grants).flatMap(([account, profiles]) =>
    profiles.map((profile) => `${account}_${profile}`),
  );
  const names = new Set([config.default, ...granted]);

  const profiles: TeamProfileInfo[] = [];
  for (const name of names) {
    const r = resolveName(b, team, name);
    if (!("target" in r)) continue;
    const { accountAlias: account, profile } = r.target;
    const common = { name, account, profile: profile.name };
    if (profile.roleKind === "readonly") {
      profiles.push({ ...common, role: "readonly", description: READONLY_DESCRIPTION });
      continue;
    }
    const definition = own(b.profiles, profile.name);
    if (!definition) continue;
    profiles.push({
      ...common,
      role: "poweruser",
      description: definition.description,
      flags: [...definition.flags],
    });
  }
  return { default: config.default, profiles };
}
