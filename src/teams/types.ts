// チーム方式の部品どうしの型だけ。実装は各部品に置く。
export type RoleKind = "readonly" | "poweruser"; // チーム用ロールの種類
export type RelayKind = RoleKind; // 中継の種類。足すときはここ
export type FlagName = "execute" | "delete" | "cost" | "externalShare" | "persistence";

// 設定（ビルドの出力 = awsbridge:teams の中身）
export interface TeamAccess {
  accountId: string;
  appId: string;
  aud: string;
  policyId: string;
}
export interface AccountLimits {
  ratePerSecond: number;
  burst: number;
  concurrency: number;
  perTeamConcurrency: number;
  perUserConcurrency: number;
  queueMax: number;
  queueWaitMs: number;
}
export interface BundleAccount {
  relayRoleArn: string;
  roleArns: { readonly: string; poweruser?: string };
  targetRegion?: string;
  limits: AccountLimits;
}
export interface BundleProfile {
  role: "poweruser";
  description: string;
  durationSeconds: number;
  flags: FlagName[];
  policies: Record<string, string>; // 別名 → 圧縮 JSON（固定の Deny を含む）
}
export interface BundleTeam {
  access: TeamAccess;
  configVersion: string;
  default: string;
  grants: Record<string, string[]>; // 別名 → 用途の名前（readonly を含む）
}
export interface TeamsBundle {
  formatVersion: 1;
  accounts: Record<string, BundleAccount>; // 鍵 = アカウントの別名
  profiles: Record<string, BundleProfile>; // readonly は入れない（固定）
  teams: Record<string, BundleTeam>; // 鍵 = チーム ID
}

// 選択の結果。poweruser だけが policy を持ち、省略できない
export type ResolvedProfile =
  | { roleKind: "readonly"; name: "readonly" }
  | { roleKind: "poweruser"; name: string; policy: string; durationSeconds: number };
export interface ResolvedTarget {
  accountAlias: string;
  relayRoleArn: string;
  roleArn: string;
  targetRegion?: string;
  limits: AccountLimits;
  profile: ResolvedProfile;
}
export type TeamSelection =
  | { kind: "target"; target: ResolvedTarget }
  | { kind: "error"; code: "unknown_aws_profile" | "invalid_aws_profile" | "batch_not_supported" };

// 認証情報。段を型で分け、親を中継に渡せないようにする
interface Creds<S extends string> {
  readonly stage: S;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
}
export type RelayCredentials = Creds<"relay">;
export type ParentCredentials = Creds<"parent"> & { issueId: string };
export type ChildCredentials = Creds<"child"> & { issueId: string };
export interface OidcTokenSource {
  getToken(): Promise<string>;
} // workers-types の OidcTokenBinding と同じ形
export interface CredentialRequest {
  email: string;
  team: string;
  target: ResolvedTarget;
}
export interface WaitUntil {
  waitUntil(p: Promise<unknown>): void;
}
export interface CredentialChain {
  getChild(req: CredentialRequest, ctx: WaitUntil): Promise<ChildCredentials>;
}
export type ChainFailure = {
  // ChainError extends Error が持つ値
  stage: "token" | "relay" | "parent" | "child";
  awsCode?: string;
} & (
  | { status: 403; code: "forbidden" }
  | { status: 500; code: "server_misconfigured" }
  | { status: 502; code: "upstream_auth_failed" }
  | { status: 503; code: "temporarily_unavailable" }
);

// 所属
export type MembershipResult = "member" | "not_member" | "unavailable" | "misconfigured";
export interface MembershipQuery {
  team: string;
  access: TeamAccess;
  configVersion: string;
  email: string;
}
export interface MembershipChecker {
  check(q: MembershipQuery): Promise<MembershipResult>;
}

// 流量制御。DO に届かないときは例外を投げ、呼ぶ側が 503 にする
export type AcquireResult =
  | { ok: true; leaseId: string }
  | { ok: false; retryAfterSeconds: number };
export interface AccountLimiter {
  acquire(q: {
    accountAlias: string;
    limits: AccountLimits;
    team: string;
    userKey: string;
  }): Promise<AcquireResult>;
  release(accountAlias: string, leaseId: string): Promise<void>;
}
