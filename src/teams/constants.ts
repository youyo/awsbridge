// チーム方式の期間・上限・エラーコードと、子の認証情報に渡す固定の Policy。
import type { AccountLimits } from "./types";

// ---- 認証情報の連鎖の期間（秒） ----
// 未確認: 子の認証情報が、指定した期間で切れ、親の SourceIdentity と発行時刻を引き継ぐことに頼っている
export const SESSION_SECONDS = 900; // 1 段目と親の期間
export const CHILD_MAX_SECONDS = 600; // readonly の子の最長
export const CHILD_MIN_SECONDS = 300; // readonly の子の最短
export const PARENT_MARGIN_SECONDS = 30; // 親の残りから引く余裕
export const CHILD_REFRESH_SECONDS = 120; // readonly の子の更新を始める残り
export const CHILD_DROP_SECONDS = 30; // readonly の子を捨てる残り
export const RELAY_REFRESH_SECONDS = 300; // 1 段目の更新を始める残り
export const RELAY_DROP_SECONDS = 30; // 1 段目を捨てる残り
export const PROFILE_DURATION_MIN_SECONDS = 1; // poweruser の子（用途ごと）の下限
export const PROFILE_DURATION_MAX_SECONDS = 600; // 同じく上限

// ---- 取得の再試行と共有、キャッシュ ----
export const RETRY_INITIAL_SECONDS = 5; // 一時的な失敗の後の間隔。倍にしていく
export const RETRY_MAX_SECONDS = 30;
export const SHARED_FETCH_WAIT_SECONDS = 10; // 進行中の取得を待つ側の上限
export const CACHE_MAX_ENTRIES = 1000; // 各段の上限

// ---- Policy とセッショントークン ----
export const POLICY_MAX_CHARS = 2048;
export const POLICY_WARN_CHARS = 1843; // 上限の 90%
export const SESSION_TOKEN_UTILIZATION_WARN = 90; // % 以上でログに警告

/** 子の Policy の最後に必ず置く文。 */
// 未確認: AWS MCP 経由の呼び出しと、サービスが代わりに呼ぶ下流の呼び出しが、この Deny に当たらないことに頼っている
export const DENY_OUTSIDE_AWS_MCP_STATEMENT = {
  Sid: "DenyOutsideAwsMcpChild",
  Effect: "Deny",
  Action: "*",
  Resource: "*",
  Condition: { StringNotEquals: { "aws:CalledViaAWSMCP": "aws-mcp.amazonaws.com" } },
} as const;

/** readonly の子に渡す固定の Policy。poweruser の親には使わない。 */
export const READONLY_CHILD_POLICY = JSON.stringify({
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Action: "*", Resource: "*" }, DENY_OUTSIDE_AWS_MCP_STATEMENT],
});

// ---- 所属の再確認（秒） ----
export const MEMBERSHIP_REFRESH_SECONDS = 300; // 前回の試行からこれを過ぎたら読み直す
export const MEMBERSHIP_RETRY_SECONDS = 30; // 失敗の後の間隔
export const MEMBERSHIP_STALE_SECONDS = 1800; // 失敗が続くとき、前回の成功値を使う上限
export const MEMBERSHIP_API_TIMEOUT_SECONDS = 10;

// ---- 流量制御 ----
// 未確認: この既定が、AWS MCP と STS の上限より先に効くことに頼っている
export const DEFAULT_ACCOUNT_LIMITS: Readonly<AccountLimits> = {
  ratePerSecond: 5,
  burst: 5,
  concurrency: 40,
  perTeamConcurrency: 30,
  perUserConcurrency: 10,
  queueMax: 20,
  queueWaitMs: 2000,
};
export const MAX_RATE_PER_SECOND = 9; // 設定で上書きできる上限
export const MAX_CONCURRENCY = 90; // 同じく
export const LEASE_SECONDS = 300;

// ---- JSON-RPC のエラーコード ----
export const RPC_NOT_MEMBER = -32050; // 所属が無い・確認できない
export const RPC_OVERLOADED = -32051; // 混雑
