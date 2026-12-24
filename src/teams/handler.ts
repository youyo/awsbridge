// チームの入口 /t/<team>/mcp の通し処理。段の順がそのまま認可の境目になる:
// 設定 → ホスト → パス → 要求の形 → Access JWT → 本文 → 所属 → 選択 → 流量 → 認証情報 → 中継 → 枠の返却。
// 拒否したらそこで返し、後の段を呼ばない。/mcp（src/handler.ts）とは独立している。
import type { JWTVerifyGetKey } from "jose";
import { ACCESS_JWT_HEADER } from "../access";
import type { Env } from "../handler";
import { MAX_POST_BYTES, readPostBody } from "../post-body";
import { isJsonContentType, proxyToAwsMcp } from "../proxy";
import { TeamAccessError, verifyTeamAccess } from "./access";
import { parseTeamsBundle, TeamsConfigError } from "./config";
import { RPC_NOT_MEMBER, RPC_OVERLOADED } from "./constants";
import { ChainError } from "./credentials";
import type { AccountLimit, TeamMembership } from "./durable-objects";
import { type AbortableAccountLimiter, limiterUserKey } from "./limiter";
import {
  classifyRpc,
  denyMembership,
  denyOverload,
  denySelection,
  listProfilesResponse,
  listToolCall,
} from "./rpc";
import { listTeamProfiles, resolveTarget, TEAM_TOOLS_LIST_TEXT } from "./selection";
import type {
  AcquireResult,
  BundleTeam,
  ChildCredentials,
  CredentialChain,
  MembershipChecker,
  MembershipResult,
  ResolvedTarget,
  TeamsBundle,
} from "./types";

export interface TeamsEnv extends Env {
  /** Access のポリシーを読むだけの API トークン（secret） */
  ACCESS_POLICY_READ_TOKEN?: string;
  RELAY_TOKEN_READONLY?: OidcTokenBinding;
  /** poweruser を与えない構成では置かない */
  RELAY_TOKEN_POWERUSER?: OidcTokenBinding;
  TEAM_MEMBERSHIP: DurableObjectNamespace<TeamMembership>;
  ACCOUNT_LIMIT: DurableObjectNamespace<AccountLimit>;
}

export interface TeamsHandlerDeps {
  /** awsbridge:teams の中身。ここで 1 回だけ検証する */
  bundle: unknown;
  chain: CredentialChain;
  membership: MembershipChecker;
  limiter: AbortableAccountLimiter;
  /** Access JWT の署名鍵の解決。既定はチームドメインの JWKS */
  getKey?: JWTVerifyGetKey;
  /** AWS MCP への外向き fetch。既定はグローバル fetch */
  fetch?: typeof fetch;
  /** テスト用に上限を小さくできる */
  maxPostBytes?: number;
}

// URL の正規化のほかはデコードしない（%2f・大文字・末尾の / は一致しない）
const TEAM_PATH = /^\/t\/([a-z0-9-]{1,16})\/mcp$/;
const METHODS = ["GET", "POST", "DELETE"];
const RAY = /^[0-9a-f]{16}(-[A-Z]{3})?$/;

/** 要求ごとのログに出す項目。email・チーム・アカウント・ARN・要求の値は入れない。 */
interface Trace {
  issueId: string;
  profile: string;
  result: string;
}

const errorResponse = (code: string, status: number) =>
  new Response(JSON.stringify({ error: code }), {
    status,
    headers: { "content-type": "application/json" },
  });

function reject(trace: Trace, code: string, status: number): Response {
  trace.result = code;
  return errorResponse(code, status);
}

function loadBundle(raw: unknown): TeamsBundle | undefined {
  try {
    return parseTeamsBundle(raw);
  } catch (e) {
    // TeamsConfigError の文面は場所と理由だけで、値を含まない
    console.error(`config: ${e instanceof TeamsConfigError ? e.message : "invalid teams"}`);
    return undefined;
  }
}

/** ホスト名（末尾のドットを除く）。URL として読めなければ undefined。 */
function hostnameOf(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? "").hostname.replace(/\.$/, "") || undefined;
  } catch {
    return undefined;
  }
}

const isAllowedOrigin = (origin: string, allowed: string | undefined): boolean =>
  origin !== "" && (allowed ?? "").split(",").some((o) => o.trim() === origin);

/**
 * 取れた枠の返却を用意する。返す関数は何度呼んでも、返却は 1 回だけ。
 * 返却に失敗しても、枠は期限で戻る。
 */
function leaseReturner(
  limiter: AbortableAccountLimiter,
  accountAlias: string,
  leaseId: string,
  ctx: ExecutionContext,
): () => void {
  let giveBack!: () => void;
  const ended = new Promise<void>((resolve) => {
    giveBack = resolve;
  });
  // 先に waitUntil へ渡しておき、切断の直後でも返却の送信まで動けるようにする
  ctx.waitUntil(ended.then(() => limiter.release(accountAlias, leaseId)).catch(() => {}));
  return giveBack;
}

/** 本文が終わる・受け手がやめる・上流が切れる・要求が切れる、のどれかで onEnd を呼ぶ応答にする。 */
function notifyEnd(response: Response, signal: AbortSignal, onEnd: () => void): Response {
  if (!response.body) {
    onEnd();
    return response;
  }
  const reader = response.body.getReader();
  let aborted = signal.aborted;
  const abort = () => {
    aborted = true;
    onEnd();
    void reader.cancel().catch(() => {});
  };
  if (aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });

  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (!done) return controller.enqueue(value);
          onEnd();
          // 途中で切った本文を、終わりまで届いたように見せない
          if (aborted) controller.error(new Error("request aborted"));
          else controller.close();
        } catch (e) {
          onEnd();
          controller.error(e);
        }
      },
      async cancel(reason) {
        onEnd();
        await reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function createTeamsHandler(
  deps: TeamsHandlerDeps,
): (request: Request, env: TeamsEnv, ctx: ExecutionContext) => Promise<Response> {
  const bundle = loadBundle(deps.bundle);
  const maxPostBytes = Math.min(deps.maxPostBytes ?? MAX_POST_BYTES, MAX_POST_BYTES);

  /** 設定・ホスト・パス・要求の形・Access JWT。通れば、だれが・どのチームに来たかを返す。 */
  async function authenticate(
    request: Request,
    env: TeamsEnv,
    trace: Trace,
  ): Promise<Response | { bundle: TeamsBundle; team: string; config: BundleTeam; email: string }> {
    const notFound = () => {
      trace.result = "not_found";
      return new Response("Not Found", { status: 404 });
    };
    if (!bundle) return reject(trace, "server_misconfigured", 500);
    if (Object.keys(bundle.teams).length === 0) return notFound();

    // issuer のホストは、STS が読むために Access の外に開けてある。そこからはチームの入口に入れない
    // 未確認: 実物の配置でも、このホストの拒否と、割り当ての変更・除名が、次の要求から効くこと
    const issuerHost = hostnameOf(env.ISSUER);
    if (!issuerHost) {
      console.error("config: ISSUER missing or invalid");
      return reject(trace, "server_misconfigured", 500);
    }
    if (hostnameOf(request.url) === issuerHost) return reject(trace, "forbidden", 403);

    const team = TEAM_PATH.exec(new URL(request.url).pathname)?.[1];
    const config =
      team !== undefined && Object.hasOwn(bundle.teams, team) ? bundle.teams[team] : undefined;
    if (team === undefined || !config) return notFound();

    if (!METHODS.includes(request.method)) {
      trace.result = "method_not_allowed";
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { allow: "GET, POST, DELETE" },
      });
    }
    // CSRF 対策。Access はブラウザの Cookie からも JWT を差し込むので、JWT の検証だけでは防げない
    const origin = request.headers.get("origin");
    if (origin !== null && !isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) {
      return reject(trace, "forbidden_origin", 403);
    }
    if (request.method === "POST" && !isJsonContentType(request.headers.get("content-type"))) {
      return reject(trace, "unsupported_media_type", 415);
    }

    try {
      const { email } = await verifyTeamAccess(
        request.headers.get(ACCESS_JWT_HEADER) ?? "",
        { teamDomain: env.ACCESS_TEAM_DOMAIN ?? "", audience: config.access.aud },
        deps.getKey ? { getKey: deps.getKey } : {},
      );
      return { bundle, team, config, email };
    } catch (e) {
      if (e instanceof TeamAccessError) return reject(trace, e.code, e.status);
      return reject(trace, "unauthorized", 401);
    }
  }

  async function handle(
    request: Request,
    env: TeamsEnv,
    ctx: ExecutionContext,
    trace: Trace,
  ): Promise<Response> {
    const who = await authenticate(request, env, trace);
    if (who instanceof Response) return who;
    const { bundle, team, config, email } = who;

    let body: string | undefined;
    let rpc: unknown;
    if (request.method === "POST") {
      try {
        const text = await readPostBody(request, maxPostBytes);
        if (text === null) return reject(trace, "payload_too_large", 413);
        body = text;
      } catch {
        return reject(trace, "body_read_failed", 400);
      }
      try {
        rpc = JSON.parse(body);
      } catch {
        // 読めない本文は、既定の readonly で原文のまま中継する
      }
    }
    const shape = classifyRpc(request.method, rpc);

    // 認証情報のキャッシュに当たる要求でも、所属は毎回ここで確かめる
    let membership: MembershipResult;
    try {
      const { access, configVersion } = config;
      membership = await deps.membership.check({ team, access, configVersion, email });
    } catch {
      membership = "unavailable";
    }
    if (membership !== "member") {
      trace.result = String(RPC_NOT_MEMBER);
      return denyMembership(shape, membership);
    }

    const listing = listTeamProfiles(bundle, team);
    const listCall = listToolCall(rpc);
    if (listCall?.kind === "single") {
      trace.result = "listed";
      return listProfilesResponse(listCall.id, listing);
    }
    // rpc から aws_profile を取り除く。中継には、この後の同じオブジェクトを渡す
    const selection = resolveTarget(bundle, team, rpc);
    if (selection.kind === "error") {
      trace.result = selection.code;
      return denySelection(rpc, selection.code, listing);
    }
    const { target } = selection;
    trace.profile = target.profile.name;

    let acquired: AcquireResult;
    try {
      const { accountAlias, limits } = target;
      const userKey = await limiterUserKey(email);
      const pending = deps.limiter.acquire({ accountAlias, limits, team, userKey }, request.signal);
      // 要求が切れても、取り消しか返却が届くまで続ける
      ctx.waitUntil(pending.catch(() => {}));
      acquired = await pending;
    } catch {
      return reject(trace, "temporarily_unavailable", 503);
    }
    if (!acquired.ok) {
      trace.result = String(RPC_OVERLOADED);
      return denyOverload(shape, acquired.retryAfterSeconds);
    }

    // 未確認: 受け手が切れると request.signal が発火することに頼っている（互換フラグ enable_request_signal が要る）。
    // 発火しなければ、次に本文を書いたときか、枠の期限で戻る
    const giveBack = leaseReturner(deps.limiter, target.accountAlias, acquired.leaseId, ctx);
    // 切れた要求の上流への通信は、返した枠の外に残さず止める。
    // 手元の workerd では、request.signal を fetch にそのまま渡しても通信が止まらなかったので、中継用の signal を別に作る
    // 未確認: 本番でも、応答の前の切断で request.signal が発火すること
    const upstreamAbort = new AbortController();
    const disconnected = () => {
      upstreamAbort.abort();
      giveBack();
    };
    if (request.signal.aborted) disconnected();
    else request.signal.addEventListener("abort", disconnected, { once: true });
    try {
      const credentials = await deps.chain.getChild({ email, team, target }, ctx);
      trace.issueId = credentials.issueId;
      // 枠はもう返しているので、上流には送らない
      if (request.signal.aborted) return reject(trace, "temporarily_unavailable", 503);
      const { signal } = upstreamAbort;
      const response = await relay(request, env, {
        credentials,
        target,
        body,
        rpc,
        listing,
        signal,
      });
      trace.result = "relayed";
      return notifyEnd(response, request.signal, giveBack);
    } catch (e) {
      giveBack();
      if (e instanceof ChainError) return reject(trace, e.failure.code, e.failure.status);
      throw e;
    }
  }

  /** AWS MCP へ中継する。型で、子の認証情報だけを受け取る。 */
  function relay(
    request: Request,
    env: TeamsEnv,
    o: {
      credentials: ChildCredentials;
      target: ResolvedTarget;
      body: string | undefined;
      rpc: unknown;
      listing: { default: string };
      signal: AbortSignal;
    },
  ): Promise<Response> {
    const region = env.AWS_MCP_REGION ?? "us-east-1";
    // 未確認: 同じ mcp-session-id のまま要求ごとに認証情報が変わっても上流が受け付け、
    // 別の利用者やチームが同じ値を送っても、他人の上流の状態を読めないことに頼っている
    return proxyToAwsMcp(request, {
      credentials: o.credentials,
      upstreamUrl: env.AWS_MCP_ENDPOINT ?? `https://aws-mcp.${region}.api.aws/mcp`,
      signingRegion: region,
      targetRegion: o.target.targetRegion ?? env.TARGET_AWS_REGION ?? "ap-northeast-1",
      ...(o.body !== undefined ? { body: o.body } : {}),
      ...(o.rpc !== undefined ? { rpc: o.rpc } : {}),
      profiles: { default: o.listing.default, profiles: {} },
      toolsListText: TEAM_TOOLS_LIST_TEXT,
      signal: o.signal,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  }

  return async (request, env, ctx) => {
    const trace: Trace = { issueId: "-", profile: "-", result: "-" };
    let response: Response;
    try {
      response = await handle(request, env, ctx, trace);
    } catch {
      response = reject(trace, "temporarily_unavailable", 503);
    }
    const rayHeader = request.headers.get("cf-ray") ?? "";
    const ray = RAY.test(rayHeader) ? rayHeader : "-";
    console.log(
      `team: request ray=${ray} issue_id=${trace.issueId} profile=${trace.profile} status=${response.status} result=${trace.result}`,
    );
    return response;
  };
}
