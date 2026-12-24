// チームの入口の統合。段の順（認証 → 所属 → 選択 → 流量 → 発行 → 中継）と、拒否した要求で後の段が呼ばれないこと、
// 枠をちょうど 1 回返すことを見る。各段の中身はそれぞれのテストにあるので、ここでは呼ばれた順を記録する偽物を使う。
import { readFileSync } from "node:fs";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChainError, createCredentialChain } from "../../src/teams/credentials";
import { createTeamsHandler, type TeamsEnv } from "../../src/teams/handler";
import { AccountLimiterError, limiterUserKey } from "../../src/teams/limiter";
import type {
  AcquireResult,
  ChainFailure,
  ChildCredentials,
  CredentialRequest,
  MembershipQuery,
  MembershipResult,
  TeamsBundle,
} from "../../src/teams/types";

const EXAMPLE = JSON.parse(
  readFileSync(
    new URL("../../config/teams.example.generated.json", import.meta.url).pathname,
    "utf8",
  ),
) as TeamsBundle;
const TEAM_A = EXAMPLE.teams["team-a"] as TeamsBundle["teams"][string];
const TEAM_B = EXAMPLE.teams["team-b"] as TeamsBundle["teams"][string];
const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const HOST = "https://awsbridge-mcp.example.com";
const MCP = "https://mcp.test.example/mcp";
const PATH = "/t/team-a/mcp";
const RAY = "8f0a1b2c3d4e5f60-NRT";
const ISSUE_ID = "0123456789abcdef0123456789abcdef";

const ENV = {
  ISSUER: "https://awsbridge-oidc-mcp.example.com",
  ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
  AWS_MCP_ENDPOINT: MCP,
} as TeamsEnv;

let accessKey: CryptoKey;
let otherKey: CryptoKey;
let jwks: JWTVerifyGetKey;
beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  accessKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  jwks = createLocalJWKSet({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" }],
  }) as JWTVerifyGetKey;
});

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void logged.push(args.join(" ")));
  }
});
afterEach(() => vi.restoreAllMocks());

interface TokenOptions {
  claims?: Record<string, unknown>;
  aud?: string | string[];
  key?: CryptoKey;
  exp?: string | number;
}
const accessJwt = ({
  claims = { email: "Taro@Example.com" },
  aud = [TEAM_A.access.aud],
  key = accessKey,
  exp = "1h",
}: TokenOptions = {}) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(TEAM_DOMAIN)
    .setAudience(aud)
    .setIssuedAt()
    .setExpirationTime(exp)
    .sign(key);

const rpc = (method: string, params?: unknown, id: unknown = 1) => ({
  jsonrpc: "2.0",
  ...(id === undefined ? {} : { id }),
  method,
  ...(params === undefined ? {} : { params }),
});
const call = (name: string, args: Record<string, unknown> = {}, id: unknown = 1) =>
  rpc("tools/call", { name, arguments: args }, id);
const LIST = call("list_aws_profiles");

interface RequestOptions {
  method?: string;
  path?: string;
  host?: string;
  headers?: Record<string, string | null>;
  body?: unknown;
  rawBody?: BodyInit;
  token?: string | TokenOptions | null;
  signal?: AbortSignal;
}
async function request(o: RequestOptions = {}): Promise<Request> {
  const method = o.method ?? "POST";
  const headers = new Headers({ "cf-ray": RAY });
  if (method === "POST") headers.set("content-type", "application/json");
  const token =
    o.token === null || typeof o.token === "string" ? o.token : await accessJwt(o.token);
  if (token !== null) headers.set("Cf-Access-Jwt-Assertion", token);
  for (const [name, value] of Object.entries(o.headers ?? {})) {
    if (value === null) headers.delete(name);
    else headers.set(name, value);
  }
  const body = o.rawBody ?? JSON.stringify(o.body ?? rpc("ping"));
  return new Request(`${o.host ?? HOST}${o.path ?? PATH}`, {
    method,
    headers,
    ...(method === "POST" ? { body, duplex: "half" } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
  } as RequestInit);
}

const CHILD: ChildCredentials = {
  stage: "child",
  accessKeyId: "ASIACHILD",
  secretAccessKey: "secret-child",
  sessionToken: "token-child",
  expiration: new Date("2099-01-01T00:00:00Z"),
  issueId: ISSUE_ID,
};
const okBody = () =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
    headers: { "content-type": "application/json" },
  });

function setup(bundle: unknown = structuredClone(EXAMPLE), maxPostBytes?: number) {
  const steps: string[] = [];
  const seen = {
    membership: [] as MembershipQuery[],
    acquire: [] as Record<string, unknown>[],
    signals: [] as (AbortSignal | undefined)[],
    release: [] as string[][],
    credentials: [] as CredentialRequest[],
    upstream: [] as Request[],
  };
  const world = {
    membership: async (): Promise<MembershipResult> => "member",
    acquire: async (): Promise<AcquireResult> => ({ ok: true, leaseId: "lease-1" }),
    release: async (): Promise<void> => {},
    credentials: async (): Promise<ChildCredentials> => CHILD,
    upstream: async (_request: Request): Promise<Response> => okBody(),
  };
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => void pending.push(p),
  } as unknown as ExecutionContext;
  const handler = createTeamsHandler({
    bundle,
    getKey: (async (...args: Parameters<JWTVerifyGetKey>) => {
      steps.push("access");
      return jwks(...args);
    }) as JWTVerifyGetKey,
    membership: {
      check: (q) => {
        steps.push("membership");
        seen.membership.push(q);
        return world.membership();
      },
    },
    limiter: {
      acquire: (q, signal?: AbortSignal) => {
        steps.push("acquire");
        seen.acquire.push(q);
        seen.signals.push(signal);
        return world.acquire();
      },
      release: (...args) => {
        steps.push("release");
        seen.release.push(args);
        return world.release();
      },
    },
    chain: {
      getChild: (req) => {
        steps.push("credentials");
        seen.credentials.push(req);
        return world.credentials();
      },
    },
    fetch: ((input: RequestInfo, init?: RequestInit) => {
      const sent = new Request(input, init);
      steps.push("upstream");
      seen.upstream.push(sent);
      return world.upstream(sent);
    }) as unknown as typeof fetch,
    ...(maxPostBytes !== undefined ? { maxPostBytes } : {}),
  });
  const send = async (o: RequestOptions = {}, env: Partial<TeamsEnv> = {}) => {
    const req = await request(o);
    const response = await handler(req, { ...ENV, ...env }, ctx);
    return { req, response };
  };
  /** 応答の本文まで読み終えて、背景の処理が落ち着くのを待つ。 */
  const finish = async (o: RequestOptions = {}, env: Partial<TeamsEnv> = {}) => {
    const { req, response } = await send(o, env);
    const text = await response.text();
    await tick();
    return { req, response, text, json: () => JSON.parse(text) };
  };
  return { steps, seen, world, pending, handler, ctx, send, finish };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

const ACCESS = ["access"];
const MEMBER = [...ACCESS, "membership"];
const LIMITED = [...MEMBER, "acquire"];
const ISSUED = [...LIMITED, "credentials"];

describe("成功した要求", () => {
  it("認証 → 所属 → 流量 → 発行 → 中継の順に通り、本文が終わったら枠を返す", async () => {
    const t = setup();
    const { response, json } = await t.finish({ body: call("aws___call_aws", { cli: "x" }) });
    expect(response.status).toBe(200);
    expect(json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(t.steps).toEqual([...ISSUED, "upstream", "release"]);
  });

  it("各段に、小文字の email・チーム・解いたアカウントと用途を渡す", async () => {
    const t = setup();
    await t.finish({ body: call("aws___call_aws", { aws_profile: "prod-app_athena-query" }) });
    expect(t.seen.membership).toEqual([
      {
        team: "team-a",
        access: TEAM_A.access,
        configVersion: TEAM_A.configVersion,
        email: "taro@example.com",
      },
    ]);
    expect(t.seen.acquire).toEqual([
      {
        accountAlias: "prod-app",
        limits: EXAMPLE.accounts["prod-app"]?.limits,
        team: "team-a",
        userKey: await limiterUserKey("taro@example.com"),
      },
    ]);
    expect(t.seen.release).toEqual([["prod-app", "lease-1"]]);
    const [issued] = t.seen.credentials;
    expect(issued).toMatchObject({ email: "taro@example.com", team: "team-a" });
    expect(issued?.target).toMatchObject({
      accountAlias: "prod-app",
      roleArn: EXAMPLE.accounts["prod-app"]?.roleArns.poweruser,
      profile: { roleKind: "poweruser", name: "athena-query" },
    });
  });

  it("上流には子の認証情報で署名して送り、aws_profile を渡さず、アカウントのリージョンを入れる", async () => {
    const t = setup();
    await t.finish({
      body: call("aws___call_aws", { cli: "x", aws_profile: "prod-app_readonly" }),
      headers: { "mcp-session-id": "session-1" },
    });
    const [sent] = t.seen.upstream;
    expect(sent?.url).toBe(MCP);
    expect(sent?.headers.get("authorization")).toContain("Credential=ASIACHILD/");
    expect(sent?.headers.get("x-amz-security-token")).toBe("token-child");
    expect(sent?.headers.get("mcp-session-id")).toBe("session-1");
    expect(sent?.headers.get("cf-access-jwt-assertion")).toBeNull();
    expect(await sent?.json()).toEqual({
      ...call("aws___call_aws", { cli: "x" }),
      params: {
        name: "aws___call_aws",
        arguments: { cli: "x" },
        _meta: { AWS_REGION: "ap-northeast-1" },
      },
    });
  });

  it("操作先のリージョンは、アカウントの設定 → TARGET_AWS_REGION → ap-northeast-1 の順に決まる", async () => {
    const t = setup();
    const regionOf = async (body: unknown, env: Partial<TeamsEnv>) => {
      await t.finish({ body }, env);
      const sent = (await t.seen.upstream.at(-1)?.json()) as {
        params: { _meta: { AWS_REGION: string } };
      };
      return sent.params._meta.AWS_REGION;
    };
    const stg = () => call("x", { aws_profile: "stg-web_readonly" });
    expect(await regionOf(call("x"), { TARGET_AWS_REGION: "eu-west-1" })).toBe("ap-northeast-1");
    expect(await regionOf(stg(), { TARGET_AWS_REGION: "eu-west-1" })).toBe("eu-west-1");
    expect(await regionOf(stg(), {})).toBe("ap-northeast-1");
  });

  it.each(["GET", "DELETE"])(
    "%s も所属と流量を通り、既定の readonly で中継する",
    async (method) => {
      const t = setup();
      const { response } = await t.finish({ method });
      expect(response.status).toBe(200);
      expect(t.steps).toEqual([...ISSUED, "upstream", "release"]);
      expect(t.seen.credentials[0]?.target.profile).toEqual({
        roleKind: "readonly",
        name: "readonly",
      });
      expect(t.seen.upstream[0]?.method).toBe(method);
    },
  );

  it("JSON として読めない本文は、既定の readonly で原文のまま中継する", async () => {
    const t = setup();
    await t.finish({ rawBody: "{broken" });
    expect(t.seen.credentials[0]?.target.profile.name).toBe("readonly");
    expect(await t.seen.upstream[0]?.text()).toBe("{broken");
  });

  it("tools/list の応答に aws_profile と list_aws_profiles を、チーム用の説明で足す", async () => {
    const t = setup();
    t.world.upstream = async () =>
      Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "aws___call_aws" }] } });
    const { json } = await t.finish({ body: rpc("tools/list") });
    const { tools } = json().result;
    expect(tools.map((x: { name: string }) => x.name)).toEqual([
      "aws___call_aws",
      "list_aws_profiles",
    ]);
    expect(tools[0].inputSchema.properties.aws_profile.description).toContain("_readonly");
  });

  it("上流の 429 と、届かないときの 502 をそのまま返し、再試行しない", async () => {
    const t = setup();
    t.world.upstream = async () =>
      new Response("slow", { status: 429, headers: { "retry-after": "3" } });
    const limited = await t.finish();
    expect(limited.response.status).toBe(429);
    expect(limited.response.headers.get("retry-after")).toBe("3");
    t.world.upstream = async () => {
      throw new Error("network");
    };
    const failed = await t.finish();
    expect(failed.response.status).toBe(502);
    expect(failed.text).toBe("Bad Gateway");
    expect(t.seen.upstream).toHaveLength(2);
    expect(t.seen.release).toHaveLength(2);
  });

  it("SIGNING_JWK と ACCESS_AUD が無くても動く", async () => {
    const t = setup();
    expect(ENV.SIGNING_JWK).toBeUndefined();
    expect(ENV.ACCESS_AUD).toBeUndefined();
    expect((await t.finish()).response.status).toBe(200);
  });

  it("同じ利用者の 2 回目も、所属と流量を必ず通る", async () => {
    const t = setup();
    await t.finish();
    await t.finish();
    expect(t.steps.filter((s) => s === "membership")).toHaveLength(2);
    expect(t.steps.filter((s) => s === "acquire")).toHaveLength(2);
  });
});

describe("設定", () => {
  it.each([null, "text", {}, { ...EXAMPLE, formatVersion: 2 }])(
    "不正な設定なら、どのパスも 500 で閉じる（%#）",
    async (bundle) => {
      const t = setup(bundle);
      for (const path of [PATH, "/t/unknown/mcp", "/t/"]) {
        const { response, json } = await t.finish({ path });
        expect(response.status).toBe(500);
        expect(json()).toEqual({ error: "server_misconfigured" });
      }
      expect(t.steps).toEqual([]);
    },
  );

  it("チームが 1 つも無ければ、入口は無い（404）", async () => {
    const t = setup({ ...structuredClone(EXAMPLE), teams: {} });
    const { response, text } = await t.finish();
    expect(response.status).toBe(404);
    expect(text).toBe("Not Found");
    expect(t.steps).toEqual([]);
  });

  it.each([undefined, "", "not a url", "localhost:8787"])(
    "ISSUER が使えなければ、ホストを比べられないので 500（%s）",
    async (ISSUER) => {
      const t = setup();
      const { response } = await t.finish({}, { ISSUER } as Partial<TeamsEnv>);
      expect(response.status).toBe(500);
      expect(t.steps).toEqual([]);
    },
  );

  it("ACCESS_TEAM_DOMAIN が無ければ 500", async () => {
    const t = setup();
    const { response } = await t.finish({}, { ACCESS_TEAM_DOMAIN: "" });
    expect(response.status).toBe(500);
    expect(t.steps).toEqual([]);
  });
});

describe("拒否した要求では、後の段を呼ばない", () => {
  it.each([
    "https://awsbridge-oidc-mcp.example.com",
    "https://AWSBRIDGE-oidc-mcp.example.com.:443",
  ])("ISSUER のホスト（%s）は 403", async (host) => {
    const t = setup();
    const { req, response, json } = await t.finish({ host });
    expect(response.status).toBe(403);
    expect(json()).toEqual({ error: "forbidden" });
    expect(t.steps).toEqual([]);
    expect(req.bodyUsed).toBe(false);
  });

  it.each([
    "/t/unknown/mcp",
    "/t/constructor/mcp",
    "/t/__proto__/mcp",
    "/t/team-a/mcp/",
    "/t/team-a",
    "/t/team-a/",
    "/t//mcp",
    "/t/TEAM-A/mcp",
    "/t/team-a%2fmcp",
    "/t/team%2da/mcp",
    "/t/team-a/mcp%20",
    "/t/team-a//mcp",
    "/t/team-a/x/mcp",
    "/t/aaaaaaaaaaaaaaaaa/mcp",
  ])("パス %s は 404", async (path) => {
    const t = setup();
    const { req, response, text } = await t.finish({ path });
    expect(response.status).toBe(404);
    expect(text).toBe("Not Found");
    expect(t.steps).toEqual([]);
    expect(req.bodyUsed).toBe(false);
  });

  it.each(["PUT", "PATCH", "HEAD", "OPTIONS"])("メソッド %s は 405", async (method) => {
    const t = setup();
    const { response } = await t.finish({ method });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, POST, DELETE");
    expect(t.steps).toEqual([]);
  });

  it.each([undefined, "", "https://other.example.com", "https://app.example.com.evil.example"])(
    "許可していない Origin は 403（ALLOWED_ORIGINS=%s）",
    async (allowed) => {
      const t = setup();
      const env = allowed === undefined ? {} : { ALLOWED_ORIGINS: allowed };
      for (const origin of ["https://app.example.com", "null", ""]) {
        const { response, json } = await t.finish({ headers: { origin } }, env);
        expect(response.status).toBe(403);
        expect(json()).toEqual({ error: "forbidden_origin" });
      }
      expect(t.steps).toEqual([]);
    },
  );

  it("許可した Origin は通す", async () => {
    const t = setup();
    const { response } = await t.finish(
      { headers: { origin: "https://app.example.com" } },
      { ALLOWED_ORIGINS: "https://x.example.com, https://app.example.com" },
    );
    expect(response.status).toBe(200);
  });

  it.each([null, "text/plain", "application/jsonx"])(
    "Content-Type が %s の POST は 415",
    async (ct) => {
      const t = setup();
      const { response, json } = await t.finish({ headers: { "content-type": ct } });
      expect(response.status).toBe(415);
      expect(json()).toEqual({ error: "unsupported_media_type" });
      expect(t.steps).toEqual([]);
    },
  );

  it("Access JWT が無い・壊れている・署名違い・期限切れは 401", async () => {
    const t = setup();
    const tokens = [
      null,
      "broken",
      await accessJwt({ key: otherKey }),
      await accessJwt({ exp: Math.floor(Date.now() / 1000) - 3600 }),
    ];
    for (const token of tokens) {
      const { req, response, json } = await t.finish({ token });
      expect(response.status).toBe(401);
      expect(json()).toEqual({ error: "unauthorized" });
      expect(req.bodyUsed).toBe(false);
    }
    expect(t.steps.filter((s) => s !== "access")).toEqual([]);
  });

  it("Cookie の Access JWT は使わない", async () => {
    const t = setup();
    const cookie = `CF_Authorization=${await accessJwt()}`;
    const { response } = await t.finish({ token: null, headers: { cookie } });
    expect(response.status).toBe(401);
    expect(t.steps).toEqual([]);
  });

  it.each<[string, () => TokenOptions]>([
    ["別のチームの aud", () => ({ aud: TEAM_B.access.aud })],
    ["2 つの aud", () => ({ aud: [TEAM_A.access.aud, TEAM_B.access.aud] })],
    ["email が無い", () => ({ claims: { common_name: "service" } })],
    ["SourceIdentity に使えない email", () => ({ claims: { email: "a b@example.com" } })],
  ])("%s は 403", async (_, token) => {
    const t = setup();
    const { req, response, json } = await t.finish({ token: token() });
    expect(response.status).toBe(403);
    expect(json()).toEqual({ error: "forbidden" });
    expect(t.steps).toEqual(ACCESS);
    expect(req.bodyUsed).toBe(false);
  });

  it("本文が上限を超えたら 413、読めなければ 400。所属も確かめない", async () => {
    const t = setup(undefined, 100);
    const large = await t.finish({ body: rpc("ping", { pad: "x".repeat(200) }) });
    expect(large.response.status).toBe(413);
    expect(large.json()).toEqual({ error: "payload_too_large" });
    const rawBody = new ReadableStream({
      pull: (controller) => controller.error(new Error("connection lost")),
    });
    const broken = await t.finish({ rawBody: rawBody as unknown as BodyInit });
    expect(broken.response.status).toBe(400);
    expect(broken.json()).toEqual({ error: "body_read_failed" });
    expect(t.steps).toEqual([...ACCESS, ...ACCESS]);
  });

  it.each<[MembershipResult, number]>([
    ["not_member", 200],
    ["unavailable", 503],
    ["misconfigured", 500],
  ])("所属が %s なら JSON-RPC の error（HTTP %i）。一覧も返さない", async (result, status) => {
    const t = setup();
    t.world.membership = async () => result;
    for (const body of [rpc("tools/list"), LIST]) {
      const { response, json } = await t.finish({ body });
      expect(response.status).toBe(status);
      expect(json()).toMatchObject({ id: 1, error: { code: -32050 } });
    }
    expect(t.steps).toEqual([...MEMBER, ...MEMBER]);
  });

  it("所属の拒否の形は要求の形に合わせる（通知と GET は 403、バッチは id ごと）", async () => {
    const t = setup();
    t.world.membership = async () => "not_member";
    expect((await t.finish({ method: "GET" })).response.status).toBe(403);
    const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
    expect((await t.finish({ body: notification })).response.status).toBe(403);
    const batch = await t.finish({ body: [rpc("a", undefined, 1), rpc("b", undefined, "2")] });
    expect(batch.response.status).toBe(200);
    expect(batch.json().map((e: { id: unknown }) => e.id)).toEqual([1, "2"]);
  });

  it("所属の確認が例外なら 503 で、後へ進まない", async () => {
    const t = setup();
    t.world.membership = () => Promise.reject(new Error("boom"));
    const { response, json } = await t.finish();
    expect(response.status).toBe(503);
    expect(json()).toMatchObject({ id: 1, error: { code: -32050 } });
    expect(t.steps).toEqual(MEMBER);
  });

  it("list_aws_profiles は所属の確認の後に一覧を返し、流量も発行も呼ばない", async () => {
    const t = setup();
    const { response, text, json } = await t.finish({ body: LIST });
    expect(response.status).toBe(200);
    expect(json().result.structuredContent.default).toBe("prod-app_readonly");
    expect(text).not.toMatch(/arn:|\d{12}/);
    expect(t.steps).toEqual(MEMBER);
  });

  it("list_aws_profiles を含むバッチは 400", async () => {
    const t = setup();
    const { response, json } = await t.finish({ body: [LIST, rpc("ping", undefined, 2)] });
    expect(response.status).toBe(400);
    expect(json()).toEqual({ error: "batch_not_supported" });
    expect(t.steps).toEqual(MEMBER);
  });

  it.each([
    ["prod-app_unknown", "unknown_aws_profile"],
    ["prod-app", "invalid_aws_profile"],
    [1, "invalid_aws_profile"],
  ])("使えない aws_profile（%s）は isError で返し、既定に落とさない", async (name, code) => {
    const t = setup();
    const { response, json } = await t.finish({ body: call("x", { aws_profile: name }) });
    expect(response.status).toBe(200);
    expect(json().result.isError).toBe(true);
    expect(json().result.content[0].text).toContain(code);
    expect(t.steps).toEqual(MEMBER);
  });

  it("名前が分かれたバッチは 400", async () => {
    const t = setup();
    const body = [
      call("x", { aws_profile: "prod-app_readonly" }, 1),
      call("x", { aws_profile: "stg-web_readonly" }, 2),
    ];
    const { response, json } = await t.finish({ body });
    expect(response.status).toBe(400);
    expect(json()).toEqual({ error: "batch_not_supported" });
    expect(t.steps).toEqual(MEMBER);
  });

  it("混雑なら 429 と Retry-After。取れていない枠は返さない", async () => {
    const t = setup();
    t.world.acquire = async () => ({ ok: false, retryAfterSeconds: 7 });
    const { response, json } = await t.finish();
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(json()).toMatchObject({ id: 1, error: { code: -32051 } });
    expect(t.steps).toEqual(LIMITED);
  });

  it("流量制御に届かなければ 503", async () => {
    const t = setup();
    t.world.acquire = () => Promise.reject(new AccountLimiterError());
    const { response, json } = await t.finish();
    expect(response.status).toBe(503);
    expect(json()).toEqual({ error: "temporarily_unavailable" });
    expect(t.steps).toEqual(LIMITED);
  });

  it.each<ChainFailure>([
    { stage: "parent", status: 403, code: "forbidden", awsCode: "AccessDenied" },
    { stage: "child", status: 500, code: "server_misconfigured" },
    { stage: "relay", status: 502, code: "upstream_auth_failed" },
    { stage: "token", status: 503, code: "temporarily_unavailable" },
  ])("発行の失敗（$stage $status）は上流に送らず、枠を返す", async (failure) => {
    const t = setup();
    t.world.credentials = () => Promise.reject(new ChainError(failure));
    const { response, json } = await t.finish();
    expect(response.status).toBe(failure.status);
    expect(json()).toEqual({ error: failure.code });
    expect(t.steps).toEqual([...ISSUED, "release"]);
  });

  it("発行が想定外の例外なら 503 で、文面を出さず、枠を返す", async () => {
    const t = setup();
    t.world.credentials = () => Promise.reject(new Error("secret detail"));
    const { response, text } = await t.finish();
    expect(response.status).toBe(503);
    expect(text).toBe(JSON.stringify({ error: "temporarily_unavailable" }));
    expect(logged.join("\n")).not.toContain("secret detail");
    expect(t.steps).toEqual([...ISSUED, "release"]);
  });
});

describe("枠の返却", () => {
  /** 途中まで流せる上流の本文。 */
  function streaming(t: ReturnType<typeof setup>) {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    t.world.upstream = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    return {
      push: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
      close: () => controller.close(),
      error: () => controller.error(new Error("reset")),
      isCancelled: () => cancelled,
    };
  }
  const releases = (t: ReturnType<typeof setup>) => t.steps.filter((s) => s === "release").length;

  it("本文が流れている間は持ち、終わったら 1 回だけ返す", async () => {
    const t = setup();
    const upstream = streaming(t);
    const { response } = await t.send();
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    upstream.push("data: 1\n\n");
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n");
    await tick();
    expect(releases(t)).toBe(0);
    upstream.close();
    expect((await reader.read()).done).toBe(true);
    await tick();
    expect(releases(t)).toBe(1);
  });

  it("受け手が途中でやめたら、上流も止めて 1 回だけ返す", async () => {
    const t = setup();
    const upstream = streaming(t);
    const { response } = await t.send();
    await response.body?.cancel();
    await tick();
    expect(releases(t)).toBe(1);
    expect(upstream.isCancelled()).toBe(true);
  });

  it("上流が途中で切れたら、受け手にも失敗を伝えて 1 回だけ返す", async () => {
    const t = setup();
    const upstream = streaming(t);
    const { response } = await t.send();
    upstream.push("data: 1\n\n");
    upstream.error();
    await expect(response.text()).rejects.toThrow();
    await tick();
    expect(releases(t)).toBe(1);
  });

  it("要求が切れたら、だれも本文を読んでいなくても、上流を止めて 1 回だけ返す", async () => {
    const t = setup();
    const upstream = streaming(t);
    const controller = new AbortController();
    const { response } = await t.send({ signal: controller.signal });
    controller.abort();
    await tick();
    expect(releases(t)).toBe(1);
    expect(upstream.isCancelled()).toBe(true);
    await expect(response.text()).rejects.toThrow();
    await tick();
    expect(releases(t)).toBe(1);
  });

  it("本文の無い応答では、すぐに返す", async () => {
    const t = setup();
    t.world.upstream = async () => new Response(null, { status: 202 });
    const { response } = await t.send();
    expect(response.status).toBe(202);
    expect(response.body).toBeNull();
    await tick();
    expect(releases(t)).toBe(1);
  });

  it("認証情報を待つ間に要求が切れたら、上流に送らずに返す", async () => {
    const t = setup();
    const controller = new AbortController();
    t.world.credentials = async () => {
      controller.abort();
      return CHILD;
    };
    const { response } = await t.finish({ signal: controller.signal });
    expect(response.status).toBe(503);
    expect(t.steps).toEqual([...ISSUED, "release"]);
  });

  it("枠を受け取った時点で要求が切れていれば、枠を 1 回返して、上流に送らない", async () => {
    const t = setup();
    const controller = new AbortController();
    t.world.acquire = async () => {
      controller.abort();
      return { ok: true, leaseId: "lease-1" };
    };
    const { response } = await t.finish({ signal: controller.signal });
    expect(response.status).toBe(503);
    expect(releases(t)).toBe(1);
    expect(t.seen.release[0]?.[1]).toBe("lease-1");
    expect(t.seen.upstream).toHaveLength(0);
  });

  it("上流がヘッダーを返す前に要求が切れたら、上流の通信も止めて 1 回だけ返す", async () => {
    const t = setup();
    t.world.upstream = (sent) =>
      new Promise((_resolve, reject) => {
        sent.signal.addEventListener("abort", () =>
          reject(new Error(`aborted ${sent.url} ${CHILD.secretAccessKey}`)),
        );
      });
    const controller = new AbortController();
    const pending = t.send({ signal: controller.signal });
    await vi.waitFor(() => expect(t.seen.upstream).toHaveLength(1));
    expect(releases(t)).toBe(0);
    controller.abort();
    expect(t.seen.upstream[0]?.signal.aborted).toBe(true);
    await pending;
    await tick();
    expect(releases(t)).toBe(1);
    const log = logged.join("\n");
    expect(log).toContain("proxy: aborted");
    expect(log).not.toContain(CHILD.secretAccessKey);
    expect(log).not.toContain(MCP);
    expect(log.toLowerCase()).not.toContain("taro@example.com");
  });

  it("配信中の切断で上流の本文も失敗しても、返すのは 1 回だけ", async () => {
    const t = setup();
    t.world.upstream = async (sent) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("data: 1\n\n"));
            sent.signal.addEventListener("abort", () => c.error(new Error("aborted")));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    const controller = new AbortController();
    const { response } = await t.send({ signal: controller.signal });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    expect((await reader.read()).done).toBe(false);
    controller.abort();
    expect(t.seen.upstream[0]?.signal.aborted).toBe(true);
    await expect(reader.read()).rejects.toThrow();
    await tick();
    expect(releases(t)).toBe(1);
  });

  it("返却に失敗しても、応答はそのままで、処理されない例外を残さない", async () => {
    const t = setup();
    t.world.release = () => Promise.reject(new AccountLimiterError());
    const { response } = await t.finish();
    expect(response.status).toBe(200);
    await expect(Promise.all(t.pending)).resolves.toBeDefined();
  });

  it("枠の取得と返却を waitUntil で保ち、取得には要求の signal を渡す", async () => {
    const t = setup();
    const { req } = await t.send();
    expect(t.seen.signals).toEqual([req.signal]);
    // 取得と、返却の完了
    expect(t.pending).toHaveLength(2);
    t.world.acquire = () => Promise.reject(new AccountLimiterError());
    await t.finish();
    await expect(t.pending.at(-1)).resolves.toBeUndefined();
  });
});

describe("要求ごとのログ", () => {
  const line = () => logged.filter((l) => l.startsWith("team: request "));

  it("要求 ID・issue_id・用途・結果だけを 1 行で出す", async () => {
    const t = setup();
    await t.finish({ body: call("x", { aws_profile: "prod-app_athena-query" }) });
    expect(line()).toEqual([
      `team: request ray=${RAY} issue_id=${ISSUE_ID} profile=athena-query status=200 result=relayed`,
    ]);
  });

  it("拒否では、決まっていない項目を - にして、結果のコードを出す", async () => {
    const t = setup();
    await t.finish({ token: null });
    t.world.membership = async () => "not_member";
    await t.finish();
    t.world.membership = async () => "member";
    await t.finish({ body: call("x", { aws_profile: "nobody_secret" }) });
    t.world.acquire = async () => ({ ok: false, retryAfterSeconds: 1 });
    await t.finish();
    expect(line().map((l) => l.replace(`team: request ray=${RAY} `, ""))).toEqual([
      "issue_id=- profile=- status=401 result=unauthorized",
      "issue_id=- profile=- status=200 result=-32050",
      "issue_id=- profile=- status=200 result=unknown_aws_profile",
      "issue_id=- profile=readonly status=429 result=-32051",
    ]);
  });

  it("cf-ray の形でない値は出さない", async () => {
    const t = setup();
    await t.finish({ headers: { "cf-ray": "x result=ok" } });
    expect(line()[0]).toContain("ray=- ");
  });

  it("email・トークン・認証情報・ARN・アカウント・チーム・本文を出さない", async () => {
    const t = setup();
    const token = await accessJwt();
    await t.finish({ token, body: call("tool-name", { cli: "body-text" }) });
    t.world.credentials = () =>
      Promise.reject(new ChainError({ stage: "parent", status: 403, code: "forbidden" }));
    await t.finish({ token });
    const all = logged.join("\n");
    expect(all).not.toMatch(
      /@|arn:|\d{12}|team-a|prod-app|ASIA|token-child|secret|body-text|tool-/,
    );
    expect(all).not.toContain(token);
  });

  it("不正な設定は、場所だけを 1 回出す", async () => {
    const t = setup({ ...EXAMPLE, formatVersion: 2 });
    await t.finish();
    await t.finish();
    expect(logged.filter((l) => l.startsWith("config: "))).toEqual([
      "config: formatVersion: 対応していない版",
    ]);
  });
});

describe("本物の連鎖とつないだとき", () => {
  it("上流に届くのは子の認証情報だけ（1 段目も親も出ない）", async () => {
    const actions: string[] = [];
    const upstream: Request[] = [];
    const fakeFetch = (async (input: RequestInfo, init?: RequestInit) => {
      const sent = new Request(input, init);
      if (sent.url === MCP) {
        upstream.push(sent);
        return okBody();
      }
      const action = new URLSearchParams(await sent.text()).get("Action") as string;
      actions.push(action);
      const expiration = new Date(Date.now() + 900_000).toISOString();
      const extra =
        action === "GetScopedCredentials"
          ? "<SourceIdentity>taro@example.com</SourceIdentity>"
          : "<AssumedRoleUser><Arn>arn:aws:sts::111122223333:assumed-role/r/s</Arn></AssumedRoleUser>";
      return new Response(
        `<${action}Response><${action}Result><Credentials><AccessKeyId>ASIA${action}</AccessKeyId><SecretAccessKey>s-${action}</SecretAccessKey><SessionToken>t-${action}</SessionToken><Expiration>${expiration}</Expiration></Credentials>${extra}</${action}Result></${action}Response>`,
      );
    }) as unknown as typeof fetch;
    const source = { getToken: async () => "relay-jwt" };
    const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
    const handler = createTeamsHandler({
      bundle: structuredClone(EXAMPLE),
      chain: createCredentialChain({
        tokens: { readonly: source, poweruser: source },
        isolateId: "0123456789ab",
        region: "us-east-1",
        fetch: fakeFetch,
      }),
      membership: { check: async () => "member" },
      limiter: { acquire: async () => ({ ok: true, leaseId: "l" }), release: async () => {} },
      getKey: jwks,
      fetch: fakeFetch,
    });
    for (const name of ["prod-app_readonly", "prod-app_athena-query"]) {
      const res = await handler(
        await request({ body: call("x", { aws_profile: name }) }),
        ENV,
        ctx,
      );
      expect(res.status, name).toBe(200);
      await res.text();
    }
    expect(actions.slice(0, 3)).toEqual([
      "AssumeRoleWithWebIdentity",
      "AssumeRole",
      "GetScopedCredentials",
    ]);
    expect(upstream).toHaveLength(2);
    for (const sent of upstream) {
      expect(sent.headers.get("authorization")).toContain("Credential=ASIAGetScopedCredentials/");
      expect(sent.headers.get("x-amz-security-token")).toBe("t-GetScopedCredentials");
    }
  });
});
