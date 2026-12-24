// チーム方式の入口（src/index-team.ts）と Durable Object の口、wrangler の設定の見本。
// Workers の組み込みと、alias で差し替えるモジュールは偽物に替える。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { TeamsEnv } from "../../src/teams/handler";
import { newPrivateJwk } from "./helpers";

const root = new URL("../../", import.meta.url).pathname;
const read = (path: string) => readFileSync(join(root, path), "utf8");

const modules = vi.hoisted(() => ({ teams: undefined as unknown }));
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));
vi.mock("awsbridge:teams", () => ({
  get default() {
    return modules.teams;
  },
}));
vi.mock("awsbridge:profiles", () => ({
  default: {
    default: "dev",
    profiles: { dev: { roleArn: "arn:aws:iam::111122223333:role/awsbridge" } },
  },
}));

const EXAMPLE = JSON.parse(read("config/teams.example.generated.json"));
const HOST = "https://awsbridge-mcp.example.com";
const TEAM_DOMAIN = "https://team.example.cloudflareaccess.com";
const EMAIL_AUD = "aud-email";
const MCP = "https://mcp.test.example/mcp";
const STS = "https://sts.test.example/";

let accessKey: CryptoKey;
let certs = "";
let signingJwk = "";
beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  accessKey = pair.privateKey;
  certs = JSON.stringify({
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" }],
  });
  signingJwk = JSON.stringify(await newPrivateJwk());
});

const jwt = (aud: string, email = "taro@example.com") =>
  new SignJWT({ email })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(TEAM_DOMAIN)
    .setAudience([aud])
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(accessKey);

/** 外向きの通信をすべて偽物にする。届いた先を記録する。 */
let outgoing: Request[] = [];
async function fakeFetch(input: RequestInfo, init?: RequestInit): Promise<Response> {
  const sent = new Request(input, init);
  outgoing.push(sent);
  if (sent.url === `${TEAM_DOMAIN}/cdn-cgi/access/certs`) return new Response(certs);
  if (sent.url === MCP) {
    const result = { tools: [{ name: "aws___call_aws" }] };
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  }
  if (sent.url === STS) {
    const action = new URLSearchParams(await sent.clone().text()).get("Action");
    const expiration = new Date(Date.now() + 900_000).toISOString();
    return new Response(
      `<${action}Response><${action}Result><Credentials><AccessKeyId>ASIA${action}</AccessKeyId><SecretAccessKey>s</SecretAccessKey><SessionToken>t</SessionToken><Expiration>${expiration}</Expiration></Credentials><SourceIdentity>taro@example.com</SourceIdentity><AssumedRoleUser><Arn>arn:aws:sts::111122223333:assumed-role/r/s</Arn></AssumedRoleUser></${action}Result></${action}Response>`,
    );
  }
  return new Response("unexpected", { status: 599 });
}
const actions = async () =>
  Promise.all(
    outgoing
      .filter((r) => r.url === STS)
      .map(async (r) => new URLSearchParams(await r.clone().text()).get("Action")),
  );

beforeEach(() => {
  vi.resetModules();
  outgoing = [];
  modules.teams = structuredClone(EXAMPLE);
  vi.stubGlobal("fetch", fakeFetch);
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fakeEnv(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const token = (kind: string) => ({
    getToken: async () => {
      calls.push(`token:${kind}`);
      return `relay-${kind}`;
    },
  });
  const env = {
    ISSUER: "https://awsbridge-oidc-mcp.example.com",
    SIGNING_JWK: signingJwk,
    ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
    ACCESS_AUD: EMAIL_AUD,
    STS_ENDPOINT: STS,
    AWS_MCP_ENDPOINT: MCP,
    RELAY_TOKEN_READONLY: token("readonly"),
    RELAY_TOKEN_POWERUSER: token("poweruser"),
    TEAM_MEMBERSHIP: {
      getByName: (name: string) => ({
        check: async () => {
          calls.push(`membership:${name}`);
          return "member";
        },
      }),
    },
    ACCOUNT_LIMIT: {
      idFromName: (name: string) => name,
      get: (id: string) => ({
        acquire: async ({ leaseId }: { leaseId: string }) => {
          calls.push(`acquire:${id}`);
          return { ok: true, leaseId };
        },
        release: async () => {
          calls.push(`release:${id}`);
        },
      }),
    },
    ...over,
  } as unknown as TeamsEnv;
  return { env, calls };
}
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

type Entry = {
  fetch(request: Request, env: TeamsEnv, ctx: ExecutionContext): Promise<Response>;
};
const teamEntry = async () => (await import("../../src/index-team")).default as unknown as Entry;
const emailEntry = async () => (await import("../../src/index")).default as unknown as Entry;

const post = (path: string, body: unknown, token?: string, headers: Record<string, string> = {}) =>
  new Request(`${HOST}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
const TOOLS_LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const toolCall = (args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "aws___call_aws", arguments: args },
});

describe("入口の振り分け", () => {
  it("/t/<team>/mcp を、DO とトークンのバインディングにつないで通す", async () => {
    const { env, calls } = fakeEnv();
    const entry = await teamEntry();
    const token = await jwt(EXAMPLE.teams["team-a"].access.aud);
    const res = await entry.fetch(post("/t/team-a/mcp", TOOLS_LIST, token), env, ctx);
    expect(res.status).toBe(200);
    await res.text();
    await vi.waitFor(() => expect(calls).toContain("release:prod-app"));
    expect(calls).toEqual([
      "membership:team-a",
      "acquire:prod-app",
      "token:readonly",
      "release:prod-app",
    ]);
    expect(await actions()).toEqual([
      "AssumeRoleWithWebIdentity",
      "AssumeRole",
      "GetScopedCredentials",
    ]);
  });

  it("連鎖は使い回し、2 回目の要求では STS もトークンも呼ばない。所属と流量は通る", async () => {
    const { env, calls } = fakeEnv();
    const entry = await teamEntry();
    const token = await jwt(EXAMPLE.teams["team-a"].access.aud);
    for (let i = 0; i < 2; i++) {
      const res = await entry.fetch(post("/t/team-a/mcp", TOOLS_LIST, token), env, ctx);
      await res.text();
    }
    expect(await actions()).toHaveLength(3);
    expect(calls.filter((c) => c === "token:readonly")).toHaveLength(1);
    expect(calls.filter((c) => c === "membership:team-a")).toHaveLength(2);
    expect(calls.filter((c) => c === "acquire:prod-app")).toHaveLength(2);
  });

  it("バインディングが替わったら、前の env のものを使い続けない", async () => {
    const entry = await teamEntry();
    const token = await jwt(EXAMPLE.teams["team-a"].access.aud);
    const poweruser = () =>
      post("/t/team-a/mcp", toolCall({ aws_profile: "prod-app_athena-query" }), token);
    expect((await entry.fetch(poweruser(), fakeEnv().env, ctx)).status).toBe(200);
    const { env } = fakeEnv({ RELAY_TOKEN_POWERUSER: undefined });
    expect((await entry.fetch(poweruser(), env, ctx)).status).toBe(500);
  });

  it("DO のバインディングが無ければ、所属も流量も通さず拒否する", async () => {
    const entry = await teamEntry();
    const token = await jwt(EXAMPLE.teams["team-a"].access.aud);
    for (const name of ["TEAM_MEMBERSHIP", "ACCOUNT_LIMIT"]) {
      const { env } = fakeEnv({ [name]: undefined });
      const res = await entry.fetch(post("/t/team-a/mcp", TOOLS_LIST, token), env, ctx);
      expect(res.status, name).toBe(503);
    }
    expect(outgoing.filter((r) => r.url === STS || r.url === MCP)).toEqual([]);
  });
});

describe("/mcp との同居", () => {
  /** 同じ要求を 2 つの入口に送り、応答を比べる。キャッシュが混ざらないよう、入口は別々に読み込む。 */
  async function both(make: () => Request) {
    const results: Record<string, unknown>[] = [];
    for (const load of [emailEntry, teamEntry]) {
      vi.resetModules();
      outgoing = [];
      const res = await (await load()).fetch(make(), fakeEnv().env, ctx);
      results.push({
        status: res.status,
        headers: [...res.headers],
        body: await res.text(),
        sent: outgoing.map((r) => `${r.method} ${r.url}`),
      });
    }
    return results;
  }

  const get = (path: string) => () => new Request(`${HOST}${path}`);
  it.each<[string, (token: string) => () => Request, number]>([
    ["ディスカバリー", () => get("/.well-known/openid-configuration"), 200],
    ["JWKS", () => get("/.well-known/jwks.json"), 200],
    ["tools/list", (t) => () => post("/mcp", TOOLS_LIST, t), 200],
    ["ツールの呼び出し", (t) => () => post("/mcp", toolCall({ aws_profile: "dev" }), t), 200],
    ["未知のプロファイル", (t) => () => post("/mcp", toolCall({ aws_profile: "x" }), t), 200],
    ["JWT なし", () => () => post("/mcp", TOOLS_LIST), 401],
    [
      "許可していない Origin",
      (t) => () => post("/mcp", TOOLS_LIST, t, { origin: "https://x.example.com" }),
      403,
    ],
    ["バッチの一覧", (t) => () => post("/mcp", [toolCall({ aws_profile: "x" })], t), 400],
    ["PUT", (t) => () => new Request(post("/mcp", TOOLS_LIST, t), { method: "PUT" }), 405],
    ["ほかのパス", () => get("/"), 404],
    ["/t", () => get("/t"), 404],
    ["/T/team-a/mcp", () => get("/T/team-a/mcp"), 404],
  ])("%s は、今の入口と同じ応答", async (_, make, status) => {
    const [email, team] = await both(make(await jwt(EMAIL_AUD)));
    expect(email?.status).toBe(status);
    expect(team).toEqual(email);
  });

  it("チームの aud のトークンは /mcp で、/mcp の aud のトークンはチームの入口で通らない", async () => {
    const entry = await teamEntry();
    const { env } = fakeEnv();
    const team = await jwt(EXAMPLE.teams["team-a"].access.aud);
    expect((await entry.fetch(post("/mcp", TOOLS_LIST, team), env, ctx)).status).toBe(401);
    const email = await jwt(EMAIL_AUD);
    expect((await entry.fetch(post("/t/team-a/mcp", TOOLS_LIST, email), env, ctx)).status).toBe(
      403,
    );
  });

  it.each<[string, unknown, number]>([
    ["空", { formatVersion: 1, accounts: {}, profiles: {}, teams: {} }, 404],
    ["不正", { formatVersion: 1 }, 500],
  ])("チームの設定が%sなら、/t/* だけを閉じ、/mcp は動く", async (_, teams, status) => {
    modules.teams = teams;
    const entry = await teamEntry();
    const { env } = fakeEnv();
    const token = await jwt(EXAMPLE.teams["team-a"].access.aud);
    const closed = await entry.fetch(post("/t/team-a/mcp", TOOLS_LIST, token), env, ctx);
    expect(closed.status).toBe(status);
    const open = await entry.fetch(post("/mcp", TOOLS_LIST, await jwt(EMAIL_AUD)), env, ctx);
    expect(open.status).toBe(200);
  });
});

describe("Durable Object の口", () => {
  const methods = (c: { prototype: object }) => Object.getOwnPropertyNames(c.prototype).sort();
  const storage = () => {
    const map = new Map<string, unknown>();
    return {
      map,
      get: async (key: string) => map.get(key),
      put: async (key: string, value: unknown) => void map.set(key, value),
      delete: async (key: string) => map.delete(key),
    };
  };

  it("入口が 2 つのクラスを export し、公開するのは決めた口だけ（一覧を書く口が無い）", async () => {
    const { TeamMembership, AccountLimit } = await import("../../src/index-team");
    expect(methods(TeamMembership)).toEqual(["check", "constructor"]);
    expect(methods(AccountLimit)).toEqual(["acquire", "constructor", "release"]);
    const instance = new TeamMembership(
      { storage: storage() } as unknown as DurableObjectState,
      fakeEnv().env,
    );
    // 中身を、外から見えるプロパティに置かない
    expect(Object.keys(instance).sort()).toEqual(["ctx", "env"]);
  });

  it("TeamMembership は秘密のトークンでポリシーを読み、読んだ値だけを保存して答える", async () => {
    const { TeamMembership } = await import("../../src/index-team");
    const { access, configVersion } = EXAMPLE.teams["team-a"];
    const sent: Request[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
      sent.push(new Request(input, init));
      const include = [{ email: { email: "taro@example.com" } }];
      return Response.json({
        success: true,
        result: { id: access.policyId, decision: "allow", include, exclude: [], require: [] },
      });
    });
    const kept = storage();
    const { env } = fakeEnv({ ACCESS_POLICY_READ_TOKEN: "read-token" });
    const object = new TeamMembership({ storage: kept } as unknown as DurableObjectState, env);
    const ask = (email: string) => object.check({ team: "team-a", access, configVersion, email });
    expect(await ask("taro@example.com")).toBe("member");
    expect(await ask("jiro@example.com")).toBe("not_member");
    expect(sent.map((r) => r.headers.get("authorization"))).toEqual(["Bearer read-token"]);
    expect(JSON.stringify([...kept.map])).not.toContain("jiro");
  });

  it("ACCESS_POLICY_READ_TOKEN が無ければ unavailable", async () => {
    const { TeamMembership } = await import("../../src/index-team");
    const { access, configVersion } = EXAMPLE.teams["team-a"];
    const object = new TeamMembership(
      { storage: storage() } as unknown as DurableObjectState,
      fakeEnv().env,
    );
    const email = "taro@example.com";
    expect(await object.check({ team: "team-a", access, configVersion, email })).toBe(
      "unavailable",
    );
  });

  it("AccountLimit は、1 つのインスタンスで枠を数え、返却で戻す", async () => {
    vi.useFakeTimers();
    try {
      const { AccountLimit } = await import("../../src/index-team");
      const object = new AccountLimit({} as DurableObjectState, fakeEnv().env);
      const limits = {
        ...EXAMPLE.accounts["prod-app"].limits,
        concurrency: 1,
        queueWaitMs: 100,
      };
      const acquire = (leaseId: string) =>
        object.acquire({ limits, team: "team-a", userKey: "u", leaseId });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await acquire("l1")).toEqual({ ok: true, leaseId: "l1" });
      const waiting = acquire("l2");
      await vi.advanceTimersByTimeAsync(200);
      expect(await waiting).toMatchObject({ ok: false });
      await object.release("l1");
      expect(await acquire("l3")).toEqual({ ok: true, leaseId: "l3" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("wrangler.team.jsonc", () => {
  // コメントだけの行を除けば JSON として読める形に保つ
  const parse = (path: string) => JSON.parse(read(path).replace(/^\s*\/\/.*$/gm, ""));
  const config = () => parse("wrangler.team.jsonc");
  const email = parse("wrangler.jsonc");

  it("入口と 2 つの alias を指す。生成物は gitignore されたファイル", () => {
    expect(config().main).toBe("src/index-team.ts");
    expect(config().alias).toEqual({
      "awsbridge:profiles": "./config/profiles.json",
      "awsbridge:teams": "./config/teams.generated.json",
    });
  });

  it("互換性の日付は今の入口と同じにし、切断を知るフラグだけを足す", () => {
    expect(config().compatibility_date).toBe(email.compatibility_date);
    expect(config().compatibility_flags).toEqual([
      ...email.compatibility_flags,
      "enable_request_signal",
    ]);
  });

  it("DO のクラスは migrations で足す", () => {
    expect(config().migrations).toEqual([
      { tag: "teams-v1", new_sqlite_classes: ["TeamMembership", "AccountLimit"] },
    ]);
    expect(config().exports).toBeUndefined();
  });

  it("継承されない oidc_tokens と DO のバインディングを、使う env ごとに同じ値で持つ", () => {
    const c = config();
    expect(Object.keys(c.env).sort()).toEqual(["dev", "prod"]);
    for (const at of [c, c.env.dev, c.env.prod]) {
      expect(at.oidc_tokens).toEqual([
        { binding: "RELAY_TOKEN_READONLY", audience: "awsbridge-relay-readonly", alg: "ES256" },
        { binding: "RELAY_TOKEN_POWERUSER", audience: "awsbridge-relay-poweruser", alg: "ES256" },
      ]);
      expect(at.durable_objects).toEqual({
        bindings: [
          { name: "TEAM_MEMBERSHIP", class_name: "TeamMembership" },
          { name: "ACCOUNT_LIMIT", class_name: "AccountLimit" },
        ],
      });
    }
  });

  it("prod は workers.dev とプレビューの URL を閉じ、issuer と接続先のホストを分ける", () => {
    const { prod, dev } = config().env;
    expect(prod.workers_dev).toBe(false);
    expect(prod.preview_urls).toBe(false);
    expect(dev.preview_urls).toBe(false);
    expect(prod.routes.map((r: { pattern: string }) => r.pattern)).toHaveLength(2);
  });
});
