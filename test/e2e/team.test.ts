// チームの入口 /t/<team>/mcp の通し。設定の例を実際にビルドし、`wrangler dev` の Worker に取り込んで、
// 擬似の Access・Cloudflare の API・OIDC・STS・AWS MCP と通信させる。外へは通信しない。
// Worker は 2 つ起動する: email 方式の設定が無いもの（チームだけ）と、/mcp を同居させたもの。
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { READONLY_CHILD_POLICY } from "../../src/teams/constants";
import type { TeamsBundle } from "../../src/teams/types";
import {
  ROOT,
  startDirectTeamWorker,
  startTeamWorker,
  type TeamWorkerOptions,
  type Worker,
} from "./fixtures/dev-server";
import {
  AWS_ERROR_TEXT,
  CF_ACCOUNT_ID,
  type Fakes,
  POLICY_READ_TOKEN,
  startFakes,
  trustOf,
} from "./fixtures/fakes";

const ISSUER = "https://issuer.example.com";
const EMAIL_AUD = "e2e-email-aud";
const EMAIL_ROLE = "arn:aws:iam::999999999999:role/awsbridge";

/** チームごとの所属（擬似の Access ポリシーの中身）。認証情報のキャッシュに当たらないよう、試験ごとに利用者を分ける。 */
const MEMBERS: Record<string, string[]> = {
  "team-a": ["alice@example.com", "amy@example.com", "outsider@example.org", "coexist@example.com"],
  "team-b": ["bob@example.com"],
  "team-c": ["carol@example.com", "dave@example.com"],
  "team-l": ["lee@example.com", "lena@example.com"],
  "team-f": [
    "parent-500@example.com",
    "parent-503@example.com",
    "parent-expired@example.com",
    "child-denied@example.com",
    "child-lifetime@example.com",
    "child-throttle@example.com",
    "child-5xx@example.com",
    "relay@example.com",
    "token@example.com",
  ],
  "team-x": ["xavier@example.com"],
  "team-m": ["mallory@example.com"],
  "team-u": ["uma@example.com"],
};

let tmp = "";
let fakes: Fakes;
let bundle: TeamsBundle;
let teams: Worker;
let coexist: Worker | undefined;
/** チームだけの Worker の起動の指定（保存先を替えて、別の起動にも使う） */
let teamOnly: TeamWorkerOptions;
/** 利用者に返した本文。最後に、秘密や AWS の文面が無いことを見る */
const responses: string[] = [];

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "awsbridge-e2e-team-"));
  const bundlePath = join(tmp, "e2e.generated.json");
  const built = spawnSync(
    "pnpm",
    ["tsx", "scripts/teams/build.ts", "--dir", "test/e2e/fixtures/teams", "--out", bundlePath],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (built.status !== 0) throw new Error(`teams:build failed\n${built.stderr}`);
  bundle = JSON.parse(readFileSync(bundlePath, "utf8")) as TeamsBundle;

  // team-x は Worker の設定にはあるが、AWS 側のロールの信頼に入れない
  fakes = await startFakes(trustOf(bundle, ["team-x"]));
  for (const [team, emails] of Object.entries(MEMBERS))
    fakes.policies.set(`policy-${team}`, { emails: [...emails] });
  fakes.policies.set("policy-team-m", {
    emails: MEMBERS["team-m"] as string[],
    extraRules: [{ email_domain: { domain: "example.com" } }],
  });
  fakes.policies.set("policy-team-u", { emails: MEMBERS["team-u"] as string[], down: true });

  const vars = {
    ISSUER,
    STS_ENDPOINT: `${fakes.base}/sts`,
    AWS_MCP_ENDPOINT: `${fakes.base}/aws-mcp`,
    ACCESS_TEAM_DOMAIN: fakes.base,
    ACCESS_POLICY_READ_TOKEN: POLICY_READ_TOKEN,
    E2E_FAKE_BASE: fakes.base,
  };
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  const workdir = (name: string) => {
    const dir = join(tmp, name);
    mkdirSync(dir);
    return dir;
  };
  teamOnly = {
    dir: workdir("team-only"),
    name: "awsbridge-team-e2e",
    bundlePath,
    profiles: {},
    vars,
  };
  teams = await startTeamWorker(teamOnly);
  coexist = await startTeamWorker({
    dir: workdir("coexist"),
    name: "awsbridge-team-coexist-e2e",
    bundlePath,
    profiles: { default: "a", profiles: [{ name: "a", roleArn: EMAIL_ROLE }] },
    vars: {
      ...vars,
      SIGNING_JWK: JSON.stringify(await exportJWK(privateKey)),
      ACCESS_AUD: EMAIL_AUD,
    },
  });
  fakes.state.emailMode = {
    roleArn: EMAIL_ROLE,
    issuer: ISSUER,
    jwksUrl: `${coexist.base}/.well-known/jwks.json`,
  };
});

afterAll(async () => {
  await Promise.all([teams?.stop(), coexist?.stop()]);
  fakes?.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

const rpc = (method: string, params?: unknown, id: number | string = 7) => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

const tool = (args: Record<string, unknown> = {}, name = "call_aws") =>
  rpc("tools/call", { name, arguments: args });

interface CallOptions {
  /** Access JWT の aud。既定はそのチームの AUD。null は JWT なし */
  aud?: string | null;
  method?: string;
  headers?: Record<string, string>;
  base?: string;
  path?: string;
  signal?: AbortSignal;
}

async function send(team: string, email: string, message: unknown, o: CallOptions = {}) {
  const method = o.method ?? "POST";
  const aud = o.aud === undefined ? `e2e-aud-${team}` : o.aud;
  return fetch(`${o.base ?? teams.base}${o.path ?? `/t/${team}/mcp`}`, {
    method,
    headers: {
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      ...(aud === null ? {} : { "cf-access-jwt-assertion": await fakes.accessJwt(email, aud) }),
      ...o.headers,
    },
    ...(method === "POST" ? { body: JSON.stringify(message) } : {}),
    ...(o.signal ? { signal: o.signal } : {}),
  });
}

async function call(team: string, email: string, message: unknown, o: CallOptions = {}) {
  const res = await send(team, email, message, o);
  const text = await res.text();
  responses.push(text);
  // biome-ignore lint/suspicious/noExplicitAny: 応答の形は試験ごとに違う
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

/** この時点より後の STS の呼び出し・上流への要求・ポリシーの読み取り。 */
function mark() {
  const sts = fakes.stsCalls.length;
  const mcp = fakes.mcpRequests.length;
  const reads = fakes.policyReads.length;
  return {
    sts: () => fakes.stsCalls.slice(sts),
    stages: () => fakes.stsCalls.slice(sts).map((c) => c.stage),
    mcp: () => fakes.mcpRequests.slice(mcp),
    reads: () => fakes.policyReads.slice(reads),
  };
}

const onlyUpstream = (m: ReturnType<typeof mark>) => {
  const [request, ...others] = m.mcp();
  expect(others).toHaveLength(0);
  if (!request) throw new Error("上流に届いていない");
  return request;
};

const expectNothingIssued = (m: ReturnType<typeof mark>) => {
  expect(m.sts()).toEqual([]);
  expect(m.mcp()).toEqual([]);
};

const membershipError = (id: number | null) => ({
  jsonrpc: "2.0",
  id,
  error: { code: -32050, message: "team membership could not be confirmed" },
});

describe("読み取り（SIGNING_JWK と email 方式の設定が無い Worker）", () => {
  it("tools/list は 3 段で作った readonly の子で上流に署名し、aws_profile と list_aws_profiles を足す", async () => {
    const m = mark();
    const res = await call("team-a", "alice@example.com", rpc("tools/list"));
    expect(res.status, res.text).toBe(200);
    const tools = res.json.result.tools as {
      name: string;
      inputSchema?: { properties: Record<string, { type?: string }> };
    }[];
    expect(tools.map((t) => t.name)).toEqual(["call_aws", "list_aws_profiles"]);
    expect(tools[0]?.inputSchema?.properties.aws_profile?.type).toBe("string");

    expect(m.stages()).toEqual(["relay", "parent", "child"]);
    const { credential } = onlyUpstream(m);
    expect(credential).toMatchObject({
      stage: "child",
      kind: "readonly",
      accountId: "111122223333",
      team: "team-a",
      email: "alice@example.com",
      policy: READONLY_CHILD_POLICY,
      durationSeconds: 600,
    });
  });

  it("同じ利用者の次の要求は STS を呼ばず、同じ子を使う。所属のポリシーは読み直さない", async () => {
    const first = fakes.mcpRequests.at(-1);
    const m = mark();
    const res = await call("team-a", "Alice@Example.COM", tool({ cli_command: "aws s3 ls" }));
    expect(res.status).toBe(200);
    expect(m.sts()).toEqual([]);
    expect(m.reads()).toEqual([]);
    const request = onlyUpstream(m);
    expect(request.credential).toBe(first?.credential);
    const params = JSON.parse(request.body).params;
    expect(params.arguments).toEqual({ cli_command: "aws s3 ls" });
    expect(params._meta.AWS_REGION).toBe("eu-west-1");
  });

  it("別のアカウントの _readonly は、そのアカウントの中継から作り直し、aws_profile は上流に出ない", async () => {
    const m = mark();
    const res = await call("team-a", "alice@example.com", tool({ aws_profile: "second_readonly" }));
    expect(res.status).toBe(200);
    expect(m.stages()).toEqual(["relay", "parent", "child"]);
    const request = onlyUpstream(m);
    expect(request.credential.accountId).toBe("222233334444");
    expect(request.body).not.toContain("aws_profile");
    expect(JSON.parse(request.body).params._meta.AWS_REGION).toBe("ap-northeast-1");
  });

  it("list_aws_profiles は Worker が答え、ARN とアカウント ID を含まない", async () => {
    const m = mark();
    const res = await call("team-a", "alice@example.com", tool({}, "list_aws_profiles"));
    expect(res.status).toBe(200);
    const listing = res.json.result.structuredContent;
    expect(listing.default).toBe("main_readonly");
    expect(listing.profiles.map((p: { name: string }) => p.name)).toEqual([
      "main_readonly",
      "main_e2e-logs",
      "main_e2e-restart",
      "second_readonly",
    ]);
    expect(res.text).not.toContain("arn:");
    expect(res.text).not.toMatch(/\d{12}/);
    expectNothingIssued(m);
  });

  it("GET と DELETE も既定の readonly の子で中継する", async () => {
    for (const method of ["GET", "DELETE"]) {
      const m = mark();
      const res = await call("team-a", "alice@example.com", undefined, {
        method,
        headers: { "mcp-session-id": "session-1" },
      });
      expect(res.status, method).toBe(200);
      const request = onlyUpstream(m);
      expect(request.method).toBe(method);
      expect(request.body).toBe("");
      expect(request.headers["mcp-session-id"]).toBe("session-1");
      expect(request.credential).toMatchObject({ stage: "child", kind: "readonly" });
    }
  });
});

describe("用途つき", () => {
  it("poweruser の用途は要求ごとに子を取り直し、その用途の Policy で絞る。親は共有する", async () => {
    const use = async (profile: string) => {
      const m = mark();
      const res = await call("team-a", "amy@example.com", tool({ aws_profile: profile, n: 1 }));
      expect(res.status, res.text).toBe(200);
      const request = onlyUpstream(m);
      expect(JSON.parse(request.body).params.arguments).toEqual({ n: 1 });
      return { stages: m.stages(), credential: request.credential };
    };
    const first = await use("main_e2e-logs");
    const second = await use("main_e2e-logs");
    const restart = await use("main_e2e-restart");

    expect(first.stages).toEqual(["relay", "parent", "child"]);
    expect(second.stages).toEqual(["child"]);
    expect(restart.stages).toEqual(["child"]);
    expect(second.credential.accessKeyId).not.toBe(first.credential.accessKeyId);
    for (const [used, profile, durationSeconds] of [
      [first, "e2e-logs", 300],
      [second, "e2e-logs", 300],
      [restart, "e2e-restart", 600],
    ] as const) {
      expect(used.credential).toMatchObject({
        stage: "child",
        kind: "poweruser",
        email: "amy@example.com",
        policy: bundle.profiles[profile]?.policies.main,
        durationSeconds,
      });
    }

    // 用途の後の読み取りに、poweruser の子は使われない
    const m = mark();
    await call("team-a", "amy@example.com", tool());
    expect(onlyUpstream(m).credential).toMatchObject({
      kind: "readonly",
      policy: READONLY_CHILD_POLICY,
    });
  });

  it("ほかのチームの用途と無い名前は同じ応答（isError）で、既定に落とさない", async () => {
    const m = mark();
    const other = await call("team-b", "bob@example.com", tool({ aws_profile: "main_e2e-logs" }));
    const none = await call("team-b", "bob@example.com", tool({ aws_profile: "main_nothing" }));
    expect(other.status).toBe(200);
    expect(other.json.result.isError).toBe(true);
    expect(other.json.result.content[0].text).toContain("unknown_aws_profile");
    expect(none.text).toBe(other.text);
    const onList = await call("team-b", "bob@example.com", rpc("tools/list", { arguments: {} }, 1));
    expect(onList.status).toBe(200);
    expect(m.sts().every((c) => c.accountId === "222233334444")).toBe(true);
    expect(m.mcp()).toHaveLength(1);
  });

  it("用途が混ざるバッチと、list_aws_profiles を含むバッチは 400", async () => {
    const m = mark();
    for (const batch of [
      [tool({ aws_profile: "main_readonly" }), tool({ aws_profile: "main_e2e-logs" })],
      [tool({}, "list_aws_profiles"), rpc("tools/list")],
    ]) {
      const res = await call("team-a", "amy@example.com", batch);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ error: "batch_not_supported" });
    }
    expectNothingIssued(m);
  });
});

describe("入口と Access の JWT", () => {
  it("別のチームの AUD のトークンは 403。所属の読み取りも STS も呼ばない", async () => {
    const m = mark();
    const res = await call("team-a", "bob@example.com", tool(), { aud: "e2e-aud-team-b" });
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: "forbidden" });
    expectNothingIssued(m);
    expect(m.reads()).toEqual([]);
  });

  it("JWT なしは 401、無いチームと形の違うパスは 404、メソッド・Origin・Content-Type も拒否する", async () => {
    const m = mark();
    const email = "alice@example.com";
    const cases: [CallOptions, number, unknown][] = [
      [{ aud: null }, 401, { error: "unauthorized" }],
      [{ path: "/t/team-z/mcp" }, 404, undefined],
      [{ path: "/t/team-a/mcp/" }, 404, undefined],
      [{ path: "/t/TEAM-A/mcp" }, 404, undefined],
      [{ method: "PUT" }, 405, undefined],
      [{ headers: { origin: "https://evil.example.com" } }, 403, { error: "forbidden_origin" }],
      [{ headers: { "content-type": "text/plain" } }, 415, { error: "unsupported_media_type" }],
    ];
    for (const [options, status, body] of cases) {
      const res = await call("team-a", email, tool(), options);
      expect(res.status, JSON.stringify(options)).toBe(status);
      if (body) expect(res.json).toEqual(body);
    }
    expectNothingIssued(m);
  });

  it("ISSUER のホストで来た要求は 403", async () => {
    const m = mark();
    const jwt = await fakes.accessJwt("alice@example.com", "e2e-aud-team-a");
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `${teams.base}/t/team-a/mcp`,
        {
          method: "POST",
          headers: {
            host: new URL(ISSUER).host,
            "content-type": "application/json",
            "cf-access-jwt-assertion": jwt,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(tool()));
    });
    expect(status).toBe(403);
    expectNothingIssued(m);
  });
});

describe("所属", () => {
  it("ポリシーに無い利用者は -32050 で、STS も上流も呼ばない（読めない本文や GET は 403）", async () => {
    const m = mark();
    const res = await call("team-b", "alice@example.com", tool());
    expect(res.status).toBe(200);
    expect(res.json).toEqual(membershipError(7));
    const get = await call("team-b", "alice@example.com", undefined, { method: "GET" });
    expect(get.status).toBe(403);
    expect(get.json).toEqual(membershipError(null));
    expectNothingIssued(m);
  });

  it("ポリシーに許さない形があれば 500、API が失敗して一度も読めていなければ 503 で、全員を拒否する", async () => {
    const m = mark();
    const shape = await call("team-m", "mallory@example.com", tool());
    expect(shape.status).toBe(500);
    expect(shape.json).toEqual(membershipError(7));
    const down = await call("team-u", "uma@example.com", tool());
    expect(down.status).toBe(503);
    expect(down.json).toEqual(membershipError(7));
    expectNothingIssued(m);
  });

  it("除名した利用者は、読み直しの後は認証情報のキャッシュがあっても拒否する", async () => {
    const clock = async (offsetMs: number) => {
      const res = await fetch(`${teams.base}/__e2e/clock?team=team-c&offsetMs=${offsetMs}`);
      expect(res.status).toBe(200);
      await res.text();
    };
    expect((await call("team-c", "carol@example.com", tool())).status).toBe(200);
    fakes.policies.set("policy-team-c", { emails: ["dave@example.com"] });

    const before = mark();
    // 読み直すまで（5 分）は、前に読んだ一覧のまま
    expect((await call("team-c", "carol@example.com", tool())).json.result).toBeDefined();
    expect(before.reads()).toEqual([]);

    await clock(301_000);
    try {
      const m = mark();
      const res = await call("team-c", "carol@example.com", tool());
      expect(res.status).toBe(200);
      expect(res.json).toEqual(membershipError(7));
      expect(m.reads()).toEqual(["policy-team-c"]);
      expectNothingIssued(m);
      expect((await call("team-c", "dave@example.com", tool())).json.result).toBeDefined();
    } finally {
      await clock(0);
    }
  });
});

/** 上流が書き続ける SSE を開き、最初の塊が届いてから返す。 */
async function holdStream(email: string, signal?: AbortSignal) {
  const res = await send("team-l", email, rpc("e2e/stream-hold"), signal ? { signal } : {});
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toContain("text/event-stream");
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  expect((await reader.read()).done).toBe(false);
  return reader;
}

/** 枠が返るまで（最大 10 秒）繰り返す。返らなければ、最後の 429 を返す。 */
async function untilAdmitted(base?: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const res = await call("team-l", "lena@example.com", tool(), base ? { base } : {});
    if (res.status !== 429 || Date.now() > deadline) return res;
    await new Promise((r) => setTimeout(r, 200));
  }
}

const expectOverloaded = async (base?: string) => {
  const m = mark();
  const res = await call("team-l", "lena@example.com", tool(), base ? { base } : {});
  expect(res.status, res.text).toBe(429);
  expect(res.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
  expect(res.json).toEqual({
    jsonrpc: "2.0",
    id: 7,
    error: { code: -32051, message: "too many requests" },
  });
  expectNothingIssued(m);
};

describe("流量制御（同時 1 のアカウント）", () => {
  it("枠が使用中なら 429 と Retry-After で、応答が終われば枠が返る", async () => {
    const reader = await holdStream("lee@example.com");
    try {
      await expectOverloaded();
    } finally {
      fakes.endStreams();
    }
    while (!(await reader.read()).done) {}
    const res = await untilAdmitted();
    expect(res.status, res.text).toBe(200);
  });

  it("上流が書き続けている途中でクライアントが切れても、枠が返る", async () => {
    const abort = new AbortController();
    const reader = await holdStream("lee@example.com", abort.signal);
    try {
      await expectOverloaded();
      abort.abort();
      await reader.read().catch(() => {});
      const res = await untilAdmitted();
      expect(res.status, res.text).toBe(200);
      await expect.poll(() => fakes.openStreams(), { timeout: 5000 }).toBe(0);
    } finally {
      fakes.endStreams();
    }
  });
});

describe("流量制御（クライアントの切断が Worker に届く起動）", () => {
  let direct: Awaited<ReturnType<typeof startDirectTeamWorker>> | undefined;
  beforeAll(async () => {
    const dir = join(tmp, "direct");
    mkdirSync(dir);
    direct = await startDirectTeamWorker({ ...teamOnly, dir, name: "awsbridge-team-direct-e2e" });
  });
  afterAll(async () => {
    await direct?.stop();
  });

  it("上流がヘッダーを返す前にクライアントが切れたら、上流の通信も切れて、枠が返る", async () => {
    const base = direct?.base as string;
    // 手元の workerd は、書き込む前の切断を FIN では知れないので、接続をリセット（RST）して切る
    const req = httpRequest(`${base}/t/team-l/mcp?e2e-background`, {
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        "cf-access-jwt-assertion": await fakes.accessJwt("lee@example.com", "e2e-aud-team-l"),
      },
    });
    req.on("error", () => {});
    req.end(JSON.stringify(rpc("e2e/header-hold")));
    try {
      await expect.poll(() => fakes.openStreams(), { timeout: 5000 }).toBe(1);
      await expectOverloaded(base);
      req.socket?.resetAndDestroy();
      await expect.poll(() => fakes.openStreams(), { timeout: 5000 }).toBe(0);
      const res = await untilAdmitted(base);
      expect(res.status, res.text).toBe(200);
    } finally {
      req.destroy();
      fakes.endStreams();
    }
  });

  it("本文の配信中にクライアントが切れたら、上流が何も書かなくても接続が切れて、枠が返る", async () => {
    const base = direct?.base as string;
    // 上流が黙っている間は書き込みが起きないので、切断は request.signal でしか分からない
    const req = httpRequest(`${base}/t/team-l/mcp?e2e-background&e2e-no-cancel`, {
      method: "POST",
      agent: false,
      headers: {
        "content-type": "application/json",
        "cf-access-jwt-assertion": await fakes.accessJwt("lee@example.com", "e2e-aud-team-l"),
      },
    });
    req.on("error", () => {});
    let status: number | undefined;
    let received = "";
    req.on("response", (res) => {
      status = res.statusCode;
      res.on("data", (chunk) => {
        received += String(chunk);
      });
      res.on("error", () => {});
    });
    req.end(JSON.stringify(rpc("e2e/stream-quiet")));
    try {
      await expect.poll(() => received, { timeout: 5000 }).toContain("data: {}");
      expect(status).toBe(200);
      expect(fakes.openStreams()).toBe(1);
      await expectOverloaded(base);
      req.socket?.resetAndDestroy();
      await expect.poll(() => fakes.openStreams(), { timeout: 5000 }).toBe(0);
      const res = await untilAdmitted(base);
      expect(res.status, res.text).toBe(200);
    } finally {
      req.destroy();
      fakes.endStreams();
    }
  });
});

/** STS か OIDC の失敗。AWS の文面は返さず、上流には送らない。 */
async function expectFailure(
  email: string,
  status: number,
  code: string,
  args: Record<string, unknown> = {},
  team = "team-f",
) {
  const m = mark();
  const res = await call(team, email, tool(args));
  expect(res.status, `${email} ${res.text}`).toBe(status);
  expect(res.json).toEqual({ error: code });
  expect(m.mcp()).toEqual([]);
  return m;
}

const forEmail = (email: string) => (c: { email?: string }) => c.email === email;

describe("STS の各段の失敗", () => {
  it("AWS のロールの信頼がチームや SourceIdentity を許さなければ 403", async () => {
    const team = await expectFailure("xavier@example.com", 403, "forbidden", {}, "team-x");
    expect(team.sts().at(-1)).toMatchObject({ stage: "parent", error: "AccessDenied" });
    const identity = await expectFailure("outsider@example.org", 403, "forbidden", {}, "team-a");
    expect(identity.sts().at(-1)).toMatchObject({ stage: "parent", error: "AccessDenied" });
  });

  it("2 段目の失敗: 形の誤りは 500、スロットリングは 503", async () => {
    for (const [email, awsCode, status, code] of [
      ["parent-500@example.com", "ValidationError", 500, "server_misconfigured"],
      ["parent-503@example.com", "Throttling", 503, "temporarily_unavailable"],
    ] as const) {
      fakes.fail("parent", awsCode, 400, forEmail(email));
      const m = await expectFailure(email, status, code);
      expect(m.sts().at(-1)).toMatchObject({ stage: "parent", error: awsCode });
    }
  });

  it("2 段目の ExpiredToken は、1 段目を取り直して 1 回だけやり直す", async () => {
    const email = "parent-expired@example.com";
    fakes.fail("parent", "ExpiredToken", 400, forEmail(email));
    const m = mark();
    const res = await call("team-f", email, tool());
    expect(res.status, res.text).toBe(200);
    expect(m.stages()).toEqual(["parent", "relay", "parent", "child"]);
    expect(onlyUpstream(m).credential.stage).toBe("child");
  });

  it("子の発行の失敗: 親の認証情報で代わりに送らない", async () => {
    for (const [email, awsCode, awsStatus, status, code] of [
      ["child-denied@example.com", "AccessDenied", 403, 500, "server_misconfigured"],
      [
        "child-lifetime@example.com",
        "InsufficientSessionLifetime",
        400,
        500,
        "server_misconfigured",
      ],
      ["child-throttle@example.com", "Throttling", 400, 503, "temporarily_unavailable"],
      ["child-5xx@example.com", "AccessDenied", 503, 503, "temporarily_unavailable"],
    ] as const) {
      fakes.fail("child", awsCode, awsStatus, forEmail(email));
      const m = await expectFailure(email, status, code);
      expect(m.sts().at(-1)).toMatchObject({ stage: "child", error: awsCode });
    }
  });

  it("1 段目の失敗: 拒否は 500、トークンの拒否は 502、5xx は 503（直後は STS を呼ばない）。ほかのアカウントに影響しない", async () => {
    const email = "relay@example.com";
    const args = { aws_profile: "f-relay_readonly" };
    for (const [awsCode, awsStatus, status, code] of [
      ["AccessDenied", 403, 500, "server_misconfigured"],
      ["InvalidIdentityToken", 400, 502, "upstream_auth_failed"],
      ["InternalFailure", 500, 503, "temporarily_unavailable"],
    ] as const) {
      fakes.fail("relay", awsCode, awsStatus, (c) => c.accountId === "555566667777");
      const m = await expectFailure(email, status, code, args);
      expect(m.sts().map((c) => [c.stage, c.error])).toEqual([["relay", awsCode]]);
    }
    const again = await expectFailure(email, 503, "temporarily_unavailable", args);
    expect(again.sts()).toEqual([]);
    expect((await call("team-f", email, tool())).status).toBe(200);
  });

  it("OIDC のトークンが取れなければ 503 で、STS を呼ばない", async () => {
    fakes.state.oidcDown = true;
    try {
      const m = await expectFailure("token@example.com", 503, "temporarily_unavailable", {
        aws_profile: "f-token_readonly",
      });
      expect(m.sts()).toEqual([]);
    } finally {
      fakes.state.oidcDown = false;
    }
  });

  it("指定した失敗は、すべて実際に起きた", () => {
    expect(fakes.pendingFailures()).toBe(0);
  });
});

describe("/mcp との同居", () => {
  const emailToken = { aud: EMAIL_AUD, path: "/mcp" };

  it("email 方式の設定が無い Worker では /mcp と JWKS は 500 で、チームの入口は動く", async () => {
    const mcp = await call("team-a", "alice@example.com", rpc("tools/list"), emailToken);
    expect(mcp.status).toBe(500);
    expect(mcp.json).toEqual({ error: "server_misconfigured" });
    const jwks = await fetch(`${teams.base}/.well-known/jwks.json`);
    expect(jwks.status).toBe(500);
    await jwks.text();
    expect((await call("team-a", "alice@example.com", rpc("tools/list"))).status).toBe(200);
  });

  it("同じ Worker で /mcp は Worker の JWT の 1 段、/t/<team>/mcp は 3 段の子で中継する", async () => {
    const base = (coexist as Worker).base;
    const email = "coexist@example.com";
    expect((await fetch(`${base}/.well-known/jwks.json`)).status).toBe(200);

    const viaEmail = mark();
    const mcp = await call("team-a", email, rpc("tools/list"), { ...emailToken, base });
    expect(mcp.status, mcp.text).toBe(200);
    expect(viaEmail.stages()).toEqual(["email"]);
    expect(onlyUpstream(viaEmail).credential).toMatchObject({
      stage: "email",
      accountId: "999999999999",
      email,
    });

    const viaTeam = mark();
    const team = await call("team-a", email, rpc("tools/list"), { base });
    expect(team.status, team.text).toBe(200);
    expect(viaTeam.stages()).toEqual(["relay", "parent", "child"]);
    expect(onlyUpstream(viaTeam).credential).toMatchObject({ stage: "child", team: "team-a" });
  });

  it("片方の入口の AUD のトークンは、もう片方で通らない", async () => {
    const base = (coexist as Worker).base;
    const m = mark();
    const toEmail = await call("team-a", "coexist@example.com", tool(), {
      base,
      path: "/mcp",
    });
    expect(toEmail.status).toBe(401);
    const toTeam = await call("team-a", "coexist@example.com", tool(), { base, aud: EMAIL_AUD });
    expect(toTeam.status).toBe(403);
    expectNothingIssued(m);
  });
});

describe("通しの後の確認", () => {
  it("擬似の STS・Cloudflare の API・AWS MCP は、形から外れた要求を受けていない", () => {
    expect(fakes.violations).toEqual([]);
    expect(fakes.policyReads.length).toBeGreaterThan(0);
    expect(CF_ACCOUNT_ID).toBe(bundle.teams["team-a"]?.access.accountId);
  });

  it("上流に届いたのは子（と /mcp の認証情報）だけで、中継と親の認証情報は含まれない", () => {
    const upstreamOnly = new Set(["child", "email"]);
    const hidden = [...fakes.issued.values()]
      .filter((c) => !upstreamOnly.has(c.stage))
      .flatMap((c) => [c.accessKeyId, c.secretAccessKey, c.sessionToken]);
    expect(hidden.length).toBeGreaterThan(0);
    expect(fakes.mcpRequests.length).toBeGreaterThan(0);
    for (const request of fakes.mcpRequests) {
      expect(upstreamOnly.has(request.credential.stage)).toBe(true);
      const sent = JSON.stringify([request.headers, request.body]);
      for (const value of hidden) expect(sent).not.toContain(value);
      expect(request.headers["cf-access-jwt-assertion"]).toBeUndefined();
    }
  });

  it("応答に、認証情報・AWS のエラーの文面・ARN が無い", () => {
    const all = responses.join("\n");
    for (const value of ["e2esecret", "ASIAE2E", AWS_ERROR_TEXT, "arn:"])
      expect(all).not.toContain(value);
  });

  it("Worker のログに、認証情報・トークン・email・ARN が無く、発行と要求が issue_id で追える", async () => {
    await new Promise((r) => setTimeout(r, 500));
    const logs = `${teams.logs()}\n${coexist?.logs()}`;
    for (const value of ["e2esecret", "ASIAE2E", "arn:aws", "eyJ", "@example."])
      expect(logs).not.toContain(value);
    expect(logs).not.toContain("outbound request blocked");
    const child = fakes.mcpRequests.find((r) => r.credential.stage === "child");
    expect(logs).toContain(`team: request ray=- issue_id=${child?.credential.issueId}`);
  });
});
