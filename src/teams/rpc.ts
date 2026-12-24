// チームの入口の JSON-RPC の分類と、拒否や一覧の応答の組み立て。副作用のない純粋関数だけを置く。
import { LIST_PROFILES_TOOL } from "../toolslist";
import { RPC_NOT_MEMBER, RPC_OVERLOADED } from "./constants";
import type { TeamProfilesListing } from "./selection";
import type { MembershipResult, TeamSelection } from "./types";

export type RpcShape =
  | { kind: "request"; id: string | number }
  | { kind: "notification" }
  | { kind: "batch"; ids: (string | number)[] }
  | { kind: "none" }; // POST 以外・読めない本文

export type SelectionErrorCode = Extract<TeamSelection, { kind: "error" }>["code"];

const NOT_MEMBER_MESSAGE = "team membership could not be confirmed";
const OVERLOADED_MESSAGE = "too many requests";

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is string | number => typeof v === "string" || typeof v === "number";

const requestId = (msg: unknown): string | number | undefined =>
  isObj(msg) && typeof msg.method === "string" && isId(msg.id) ? msg.id : undefined;

/** 本文（パース済み。読めなければ undefined）を、応答の形を決めるために分類する。 */
export function classifyRpc(httpMethod: string, rpc: unknown): RpcShape {
  if (httpMethod.toUpperCase() !== "POST") return { kind: "none" };
  if (Array.isArray(rpc)) {
    return { kind: "batch", ids: rpc.map(requestId).filter((id) => id !== undefined) };
  }
  if (!isObj(rpc)) return { kind: "none" };
  const id = requestId(rpc);
  return id === undefined ? { kind: "notification" } : { kind: "request", id };
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "content-type": "application/json" },
  });
}

/** 要求の形に合わせた JSON-RPC の error の本文。id を返せない形は id が null の 1 件。 */
function errorBody(s: RpcShape, code: number, message: string): unknown {
  const one = (id: string | number | null) => ({ jsonrpc: "2.0", id, error: { code, message } });
  if (s.kind === "request") return one(s.id);
  if (s.kind === "batch" && s.ids.length > 0) return s.ids.map(one);
  return one(null);
}

/** 所属が無い（not_member）・確認できない（unavailable / misconfigured）ときの拒否。 */
export function denyMembership(s: RpcShape, r: Exclude<MembershipResult, "member">): Response {
  let status: number;
  if (r === "not_member") {
    // id を返せる形は 200、返せない形は 403
    // 未確認: 200 の JSON-RPC エラーなら、クライアントとポータルの接続が切れないことに頼っている
    const hasId = s.kind === "request" || (s.kind === "batch" && s.ids.length > 0);
    status = hasId ? 200 : 403;
  } else {
    status = r === "unavailable" ? 503 : 500;
  }
  return json(errorBody(s, RPC_NOT_MEMBER, NOT_MEMBER_MESSAGE), status);
}

/** 流量制御の拒否。Retry-After は 1 以上の整数の秒。 */
export function denyOverload(s: RpcShape, retryAfterSeconds: number): Response {
  const seconds = Number.isFinite(retryAfterSeconds)
    ? Math.max(1, Math.ceil(retryAfterSeconds))
    : 1;
  return json(errorBody(s, RPC_OVERLOADED, OVERLOADED_MESSAGE), 429, {
    "retry-after": String(seconds),
  });
}

const isListCall = (msg: unknown): msg is Record<string, unknown> =>
  isObj(msg) &&
  msg.method === "tools/call" &&
  isObj(msg.params) &&
  msg.params.name === LIST_PROFILES_TOOL;

/** list_aws_profiles の呼び出しか。単独なら応答に使う id を返す。バッチに含まれるのは拒否する。 */
export function listToolCall(
  rpc: unknown,
): { kind: "single"; id: string | number | null } | { kind: "batch" } | undefined {
  if (Array.isArray(rpc)) return rpc.some(isListCall) ? { kind: "batch" } : undefined;
  if (!isListCall(rpc)) return undefined;
  return { kind: "single", id: isId(rpc.id) ? rpc.id : null };
}

export function listProfilesResponse(
  id: string | number | null,
  listing: TeamProfilesListing,
): Response {
  const result = {
    content: [{ type: "text", text: JSON.stringify(listing) }],
    structuredContent: listing,
  };
  return json({ jsonrpc: "2.0", id, result }, 200);
}

/**
 * aws_profile の解決に失敗したときの応答。単独の tools/call は LLM が読めるツール結果（200 の isError）、ほかは 400。
 * 指定された値は応答に出さない（ほかのチームの名前と無い名前で応答が同じになる）。
 */
export function denySelection(
  rpc: unknown,
  code: SelectionErrorCode,
  listing: TeamProfilesListing,
): Response {
  if (!isObj(rpc) || rpc.method !== "tools/call" || code === "batch_not_supported") {
    return json({ error: code }, 400);
  }
  const names = listing.profiles.map((p) => p.name).join(", ");
  const text = `${code}: aws_profile に指定できるプロファイル: ${names}。省略すると既定の ${listing.default} を使う。一覧は list_aws_profiles ツールでも取得できる。`;
  const result = { isError: true, content: [{ type: "text", text }] };
  return json({ jsonrpc: "2.0", id: isId(rpc.id) ? rpc.id : null, result }, 200);
}
