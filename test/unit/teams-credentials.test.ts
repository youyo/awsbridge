// 認証情報の連鎖（中継 → 親 → 子）のキャッシュ・共有・失効・失敗の分類。
// 擬似 STS は受けた引数を発行した鍵ごとに覚え、返った子が「誰の・どの要求のものか」をたどれるようにする。
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CACHE_MAX_ENTRIES,
  CHILD_MIN_SECONDS,
  CHILD_REFRESH_SECONDS,
  READONLY_CHILD_POLICY,
} from "../../src/teams/constants";
import { ChainError, createCredentialChain } from "../../src/teams/credentials";
import type {
  ChainFailure,
  ChildCredentials,
  CredentialRequest,
  OidcTokenSource,
  RoleKind,
} from "../../src/teams/types";

const START = Date.parse("2026-01-01T00:00:00Z");
const ACCOUNT_IDS: Record<string, string> = {
  "prod-app": "111122223333",
  "stg-web": "444455556666",
};
const TARO = "taro@example.com";
const HANAKO = "hanako@example.com";
const AWS_MESSAGE = "secret detail about the caller";

type Action = "AssumeRoleWithWebIdentity" | "AssumeRole" | "GetScopedCredentials";
const RELAY = "AssumeRoleWithWebIdentity";
const PARENT = "AssumeRole";
const CHILD = "GetScopedCredentials";
type Stage = "relay" | "parent" | "child";
const ACTION_OF: Record<Stage, Action> = { relay: RELAY, parent: PARENT, child: CHILD };

interface Call {
  action: Action;
  at: number;
  form: Record<string, string>;
  redirect: string;
  signal: AbortSignal;
  /** 署名に使った鍵の発行記録。1 段目には無い */
  signer?: Issued;
}
interface Issued extends Call {
  accessKeyId: string;
}

const errorResponse = (code: string, status = 400) =>
  new Response(
    `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${AWS_MESSAGE}</Message></Error></ErrorResponse>`,
    { status },
  );

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 実際の非同期処理（署名など）が進むのを待つ。偽のタイマーは動かさない。 */
async function until(condition: () => boolean) {
  for (let i = 0; i < 2000; i++) {
    if (condition()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("condition was not met");
}
async function settle() {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

function setup(options: { kinds?: RoleKind[] } = {}) {
  let seconds = 0;
  const now = () => START + seconds * 1000;
  const calls: Call[] = [];
  const issued = new Map<string, Issued>();
  const pending: Promise<unknown>[] = [];
  const tokenCalls: RoleKind[] = [];
  let serial = 0;

  const world = {
    /** 応答を差し替える。undefined を返したら通常の発行をする */
    respond: (_call: Call): Response | undefined | Promise<Response | undefined> => undefined,
    token: async (kind: RoleKind): Promise<string> => `jwt-${kind}-${tokenCalls.length}`,
  };

  const fakeFetch = (async (input: RequestInfo, init?: RequestInit) => {
    const request = new Request(input, init);
    const form = Object.fromEntries(new URLSearchParams(await request.text()));
    const key = /Credential=([^/]+)\//.exec(request.headers.get("authorization") ?? "")?.[1];
    const signer = key === undefined ? undefined : issued.get(key);
    if (key !== undefined && request.headers.get("x-amz-security-token") !== `token-${key}`) {
      throw new Error("session token does not belong to the key");
    }
    const action = form.Action as Action;
    const call: Call = {
      action,
      at: seconds,
      form,
      redirect: request.redirect,
      signal: request.signal,
      ...(signer && { signer }),
    };
    calls.push(call);
    const replaced = await world.respond(call);
    if (replaced) return replaced;

    const accessKeyId = `ASIA${action}${++serial}`;
    issued.set(accessKeyId, { ...call, accessKeyId });
    const expiration = new Date(now() + Number(form.DurationSeconds) * 1000).toISOString();
    const credentials = `<Credentials><AccessKeyId>${accessKeyId}</AccessKeyId><SecretAccessKey>secret-${accessKeyId}</SecretAccessKey><SessionToken>token-${accessKeyId}</SessionToken><Expiration>${expiration}</Expiration></Credentials>`;
    const user =
      action === CHILD
        ? `<SourceIdentity>${signer?.form.SourceIdentity}</SourceIdentity>`
        : `<AssumedRoleUser><Arn>arn:aws:sts::111122223333:assumed-role/r/s</Arn></AssumedRoleUser>`;
    return new Response(
      `<${action}Response><${action}Result>${credentials}${user}</${action}Result><ResponseMetadata><RequestId>request-${accessKeyId}</RequestId></ResponseMetadata></${action}Response>`,
    );
  }) as unknown as typeof fetch;

  const source = (kind: RoleKind): OidcTokenSource => ({
    getToken: () => {
      tokenCalls.push(kind);
      return world.token(kind);
    },
  });
  const kinds = options.kinds ?? ["readonly", "poweruser"];
  let issueSerial = 0;
  const chain = createCredentialChain({
    tokens: Object.fromEntries(kinds.map((kind) => [kind, source(kind)])),
    isolateId: "0123456789ab",
    region: "us-east-1",
    fetch: fakeFetch,
    now,
    newIssueId: () => (++issueSerial).toString(16).padStart(32, "0"),
  });
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) };

  return {
    world,
    calls,
    pending,
    tokenCalls,
    at: (value: number) => {
      seconds = value;
    },
    get: (req: CredentialRequest) => chain.getChild(req, ctx),
    count: (action: Action) => calls.filter((c) => c.action === action).length,
    counts: () => [RELAY, PARENT, CHILD].map((a) => calls.filter((c) => c.action === a).length),
    /** 子から、その子を作った 3 段の要求をたどる */
    trace: (child: ChildCredentials) => {
      const c = issued.get(child.accessKeyId);
      const parent = c?.signer;
      const relay = parent?.signer;
      if (!c || !parent || !relay)
        throw new Error("the credentials did not come through the chain");
      return { child: c, parent, relay };
    },
    /** 指定した段だけ、決めた応答を返す */
    fail: (action: Action, response: () => Response, when: (c: Call) => boolean = () => true) => {
      world.respond = (c) => (c.action === action && when(c) ? response() : undefined);
    },
    heal: () => {
      world.respond = () => undefined;
    },
  };
}

interface Who {
  email?: string;
  team?: string;
  account?: string;
}
const roleArn = (account: string, name: string) =>
  `arn:aws:iam::${ACCOUNT_IDS[account]}:role/awsbridge/${name}`;

function readonlyRequest({ email = TARO, team = "team-a", account = "prod-app" }: Who = {}) {
  return {
    email,
    team,
    target: {
      accountAlias: account,
      relayRoleArn: roleArn(account, "relay"),
      roleArn: roleArn(account, "team-readonly"),
      limits: {} as CredentialRequest["target"]["limits"],
      profile: { roleKind: "readonly", name: "readonly" },
    },
  } satisfies CredentialRequest;
}
const policyOf = (name: string) =>
  JSON.stringify({ Version: "2012-10-17", Statement: [{ Sid: name, Effect: "Deny" }] });

function powerRequest(name = "athena-query", durationSeconds = 300, who: Who = {}) {
  const base = readonlyRequest(who);
  return {
    ...base,
    target: {
      ...base.target,
      roleArn: roleArn(who.account ?? "prod-app", "team-poweruser"),
      profile: { roleKind: "poweruser", name, policy: policyOf(name), durationSeconds },
    },
  } satisfies CredentialRequest;
}

async function failureOf(p: Promise<unknown>): Promise<ChainFailure> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ChainError) return e.failure;
    throw e;
  }
  throw new Error("expected a ChainError");
}

const throttled = () => errorResponse("Throttling");
const UNAVAILABLE = { status: 503, code: "temporarily_unavailable" };
const MISCONFIGURED = { status: 500, code: "server_misconfigured" };

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => void logs.push(args.join(" ")));
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("各段の要求", () => {
  it("readonly は固定の Policy で、3 段を決まった引数で呼ぶ", async () => {
    const s = setup();
    const child = await s.get(readonlyRequest());
    expect(child.stage).toBe("child");
    const t = s.trace(child);
    expect(t.relay.form).toMatchObject({
      RoleArn: roleArn("prod-app", "relay"),
      RoleSessionName: "awsbridge-relay-readonly-0123456789ab",
      WebIdentityToken: "jwt-readonly-1",
      DurationSeconds: "900",
    });
    expect(t.parent.form).toMatchObject({
      RoleArn: roleArn("prod-app", "team-readonly"),
      RoleSessionName: `awsbridge-team-a-${child.issueId}`,
      SourceIdentity: TARO,
      "Tags.member.1.Key": "awsbridge_team",
      "Tags.member.1.Value": "team-a",
      DurationSeconds: "900",
    });
    expect(t.child.form).toMatchObject({
      Policy: READONLY_CHILD_POLICY,
      DurationSeconds: "600",
      ScopedSessionDescription: `readonly:${child.issueId}`,
    });
  });

  it("poweruser は用途の Policy と期間で呼び、poweruser のトークンを使う", async () => {
    const s = setup();
    const child = await s.get(powerRequest("athena-query", 240));
    const t = s.trace(child);
    expect(t.relay.form.WebIdentityToken).toBe("jwt-poweruser-1");
    expect(t.relay.form.RoleSessionName).toBe("awsbridge-relay-poweruser-0123456789ab");
    expect(t.child.form).toMatchObject({
      Policy: policyOf("athena-query"),
      DurationSeconds: "240",
      ScopedSessionDescription: `athena-query:${child.issueId}`,
    });
  });

  it("どの段もリダイレクトを追わない", async () => {
    const s = setup();
    await s.get(readonlyRequest());
    expect(s.calls.map((c) => c.redirect)).toEqual(["manual", "manual", "manual"]);
  });

  it("issueId を渡さなければ、32 桁の 16 進を 2 段目ごとに作る", async () => {
    const bodies: string[] = [];
    const chain = createCredentialChain({
      tokens: { readonly: { getToken: async () => "jwt" } },
      isolateId: "0123456789ab",
      region: "us-east-1",
      fetch: (async (input: RequestInfo, init?: RequestInit) => {
        const body = await new Request(input, init).text();
        bodies.push(body);
        if (body.includes("Action=AssumeRole&")) return errorResponse("AccessDenied", 403);
        return new Response(
          `<Credentials><AccessKeyId>a</AccessKeyId><SecretAccessKey>b</SecretAccessKey><SessionToken>c</SessionToken><Expiration>${new Date(Date.now() + 900_000).toISOString()}</Expiration></Credentials><AssumedRoleUser><Arn>x</Arn></AssumedRoleUser>`,
        );
      }) as unknown as typeof fetch,
    });
    const ctx = { waitUntil: () => {} };
    await failureOf(chain.getChild(readonlyRequest(), ctx));
    await failureOf(chain.getChild(readonlyRequest(), ctx));
    const names = bodies
      .map((b) => new URLSearchParams(b).get("RoleSessionName") ?? "")
      .filter((n) => n.startsWith("awsbridge-team-a-"));
    expect(names).toHaveLength(2);
    for (const name of names) expect(name).toMatch(/^awsbridge-team-a-[0-9a-f]{32}$/);
    expect(names[0]).not.toBe(names[1]);
  });
});

describe("期間とキャッシュ（readonly）", () => {
  it("毎秒 1 件が 1,800 秒続いたとき、子を 5 回・親を 3 回だけ、決まった時刻に取る", async () => {
    const s = setup();
    for (let t = 0; t < 1800; t++) {
      s.at(t);
      const child = await s.get(readonlyRequest());
      const { child: made } = s.trace(child); // 親や中継の鍵が返れば、ここで落ちる
      expect(made.action).toBe(CHILD);
      expect(child.expiration.getTime()).toBeGreaterThan(
        START + (t + CHILD_REFRESH_SECONDS) * 1000,
      );
    }
    const children = s.calls.filter((c) => c.action === CHILD);
    expect(children.map((c) => [c.at, Number(c.form.DurationSeconds)])).toEqual([
      [0, 600],
      [480, 390],
      [750, 600],
      [1230, 390],
      [1500, 600],
    ]);
    const parents = s.calls.filter((c) => c.action === PARENT).map((c) => c.at);
    expect(parents).toEqual([0, 750, 1500]);
    for (const c of children) {
      expect(Number(c.form.DurationSeconds)).toBeGreaterThanOrEqual(CHILD_MIN_SECONDS);
      if (parents.includes(c.at)) expect(c.form.DurationSeconds).toBe("600");
    }
  });

  it("子の最短は更新を始める残りより長い", () => {
    expect(CHILD_MIN_SECONDS).toBeGreaterThan(CHILD_REFRESH_SECONDS);
  });

  it.each([
    [569, "301", 1],
    [570, "300", 1],
    [570.001, "600", 2],
    [571, "600", 2],
  ])(
    "親ができて %s 秒後に初めて取る子は %s 秒（親の取得は計 %s 回）",
    async (t, duration, parents) => {
      const s = setup();
      s.fail(CHILD, throttled);
      await failureOf(s.get(readonlyRequest())); // 親だけがキャッシュに残る
      s.heal();
      s.at(t);
      const child = await s.get(readonlyRequest());
      expect(s.trace(child).child.form.DurationSeconds).toBe(duration);
      expect(s.count(PARENT)).toBe(parents);
    },
  );

  it("親の取り直しが 750 秒から失敗し続けると、839 秒までは旧い子、840 秒から 503、直れば回復する", async () => {
    const s = setup();
    for (let t = 0; t < 750; t++) {
      s.at(t);
      await s.get(readonlyRequest());
    }
    s.fail(PARENT, throttled);
    for (let t = 750; t < 840; t++) {
      s.at(t);
      const child = await s.get(readonlyRequest());
      expect(child.expiration.getTime()).toBe(START + 870_000);
    }
    for (let t = 840; t < 845; t++) {
      s.at(t);
      expect(await failureOf(s.get(readonlyRequest()))).toMatchObject({
        stage: "parent",
        ...UNAVAILABLE,
      });
    }
    // 5 秒から倍、最大 30 秒の間隔でだけ試す
    const tries = s.calls.filter((c) => c.action === PARENT && c.at >= 750).map((c) => c.at);
    expect(tries).toEqual([750, 755, 765, 785, 815]);
    s.heal();
    s.at(845);
    const child = await s.get(readonlyRequest());
    expect(s.trace(child).child.form.DurationSeconds).toBe("600");
  });

  it("成功したら、再試行の間隔は 5 秒に戻る", async () => {
    const s = setup();
    s.fail(CHILD, throttled);
    for (const t of [0, 5]) {
      s.at(t);
      await failureOf(s.get(readonlyRequest()));
    }
    s.heal();
    s.at(15);
    await s.get(readonlyRequest()); // 615 秒まで
    s.fail(CHILD, throttled);
    for (const t of [500, 504, 505]) {
      s.at(t);
      await s.get(readonlyRequest());
    }
    expect(s.calls.filter((c) => c.action === CHILD).map((c) => c.at)).toEqual([
      0, 5, 15, 500, 505,
    ]);
  });
});

describe("1 段目の更新", () => {
  it("残り 300 秒から取り直し、それまでの親と子は残す", async () => {
    const s = setup();
    await s.get(readonlyRequest());
    s.at(200);
    await s.get(readonlyRequest({ email: HANAKO })); // 子は 800 秒まで
    s.at(599.999);
    await s.get(readonlyRequest({ email: "a@example.com" }));
    expect(s.count(RELAY)).toBe(1);
    s.at(600);
    await s.get(readonlyRequest({ email: "b@example.com" }));
    expect(s.count(RELAY)).toBe(2);
    expect(s.tokenCalls).toHaveLength(2); // トークンは保存せず、毎回取り直す
    const before = s.calls.length;
    await s.get(readonlyRequest({ email: HANAKO }));
    expect(s.calls.length).toBe(before);
  });

  it.each([
    ["STS の一時的な失敗", (s: ReturnType<typeof setup>) => s.fail(RELAY, throttled)],
    [
      "getToken の失敗",
      (s: ReturnType<typeof setup>) => {
        s.world.token = () => Promise.reject(new Error("no token"));
      },
    ],
  ])("%s の間は、残り 30 秒を超えるまで旧い 1 段目を使い、以下なら 503", async (_, breakIt) => {
    const s = setup();
    await s.get(readonlyRequest());
    breakIt(s);
    s.at(600);
    await s.get(readonlyRequest({ email: "a@example.com" }));
    s.at(869);
    await s.get(readonlyRequest({ email: "b@example.com" }));
    s.at(870);
    expect(await failureOf(s.get(readonlyRequest({ email: "c@example.com" })))).toMatchObject(
      UNAVAILABLE,
    );
  });
});

describe("poweruser の子", () => {
  it("要求ごとに取り、親は使い回す", async () => {
    const s = setup();
    const a = await s.get(powerRequest());
    const b = await s.get(powerRequest());
    expect(a.accessKeyId).not.toBe(b.accessKeyId);
    expect(s.counts()).toEqual([1, 1, 2]);
  });

  it.each([
    [570, 1],
    [570.001, 2],
  ])(
    "期間 300 秒なら、親の残りが 330 秒を切ると親を先に取り直す（%s 秒後）",
    async (t, parents) => {
      const s = setup();
      await s.get(powerRequest("athena-query", 300));
      s.at(t);
      const child = await s.get(powerRequest("athena-query", 300));
      expect(s.trace(child).child.form.DurationSeconds).toBe("300");
      expect(s.count(PARENT)).toBe(parents);
    },
  );

  it("一時的な失敗では 503 にし、前の子を使わない。間隔を置く間は STS を呼ばない", async () => {
    const s = setup();
    await s.get(powerRequest());
    s.fail(CHILD, throttled);
    s.at(10);
    expect(await failureOf(s.get(powerRequest()))).toEqual({
      stage: "child",
      awsCode: "Throttling",
      ...UNAVAILABLE,
    });
    s.heal();
    const before = s.calls.length;
    s.at(14);
    expect(await failureOf(s.get(powerRequest()))).toMatchObject(UNAVAILABLE);
    expect(s.calls.length).toBe(before);
    await s.get(powerRequest("lambda-invoke")); // 別の用途は待たせない
    s.at(15);
    await s.get(powerRequest());
  });

  it.each([0, -1, 601, 1.5, Number.NaN])("期間 %s は、AWS を呼ばずに 500", async (d) => {
    const s = setup();
    expect(await failureOf(s.get(powerRequest("athena-query", d)))).toMatchObject(MISCONFIGURED);
    expect(s.calls).toHaveLength(0);
  });

  it.each([1, 600])("期間 %s は使える", async (d) => {
    const s = setup();
    const child = await s.get(powerRequest("athena-query", d));
    expect(s.trace(child).child.form.DurationSeconds).toBe(String(d));
  });
});

type Row = [stage: Stage, code: string, status: 403 | 500 | 502 | 503, discards: Stage | "none"];
const CODES = {
  403: "forbidden",
  500: "server_misconfigured",
  502: "upstream_auth_failed",
  503: "temporarily_unavailable",
};
const TEMPORARY = ["Throttling", "ThrottlingException", "IDPCommunicationError", "SomethingNew"];
const TABLE: Row[] = [
  ["relay", "AccessDenied", 500, "relay"],
  ["relay", "InvalidIdentityToken", 502, "relay"],
  ["relay", "ExpiredTokenException", 502, "relay"],
  ["relay", "ExpiredToken", 502, "relay"],
  ["relay", "IDPRejectedClaim", 502, "relay"],
  ["relay", "ValidationError", 500, "relay"],
  ["relay", "RegionDisabledException", 500, "relay"],
  ["relay", "RegionDisabled", 500, "relay"],
  ["parent", "AccessDenied", 403, "parent"],
  ["parent", "ValidationError", 500, "parent"],
  ["parent", "PackedPolicyTooLarge", 500, "parent"],
  ["parent", "RegionDisabledException", 500, "parent"],
  ["parent", "RegionDisabled", 500, "parent"],
  ["child", "AccessDenied", 500, "parent"],
  ["child", "InsufficientSessionLifetime", 500, "parent"],
  ["child", "InvalidSubjectCredentials", 500, "parent"],
  ["child", "MalformedPolicyDocument", 500, "parent"],
  ["child", "PackedPolicyTooLarge", 500, "parent"],
  ["child", "ValidationError", 500, "parent"],
  ["child", "RegionDisabledException", 500, "parent"],
  ["child", "RegionDisabled", 500, "parent"],
  ["child", "ExpiredToken", 503, "parent"],
  ["child", "ExpiredTokenException", 503, "parent"],
  ...(["relay", "parent", "child"] as const).flatMap((stage) =>
    TEMPORARY.map((code): Row => [stage, code, 503, "none"]),
  ),
];

describe("失敗の分類", () => {
  it.each(TABLE)(
    "%s の %s は %s にし、%s から下を捨てる",
    async (stage, code, status, discards) => {
      const s = setup();
      // 750 秒: 子は更新の時期で生きている（870 秒まで）。親は足りず、1 段目も更新の時期。3 段すべてを呼ぶ
      await s.get(readonlyRequest());
      s.at(480);
      await s.get(readonlyRequest());
      s.at(750);
      s.fail(ACTION_OF[stage], () => errorResponse(code, 403));
      if (discards === "none") {
        // 1 段目は旧い値で先へ進めて新しい子が取れる。ほかの段は旧い子で通す
        const child = await s.get(readonlyRequest());
        expect(child.expiration.getTime()).toBe(START + (stage === "relay" ? 1_350_000 : 870_000));
      } else {
        const expected = { stage, awsCode: code, status, code: CODES[status] };
        expect(await failureOf(s.get(readonlyRequest()))).toEqual(expected);
      }
      // 直った後（間隔も過ぎた後）に、捨てた段だけを取り直す
      s.heal();
      const before = s.counts();
      s.at(756);
      await s.get(readonlyRequest());
      const refetched = s.counts().map((n, i) => n - (before[i] as number));
      const expected = {
        relay: discards === "none" ? [0, 0, 0] : [1, 1, 1],
        parent: [0, 1, 1],
        child: [0, discards === "parent" ? 1 : 0, 1],
      };
      expect(refetched).toEqual(expected[stage]);
    },
  );

  const unreadable: [string, () => Response][] = [
    ["5xx（拒否のコードがあっても）", () => errorResponse("AccessDenied", 500)],
    ["3xx（拒否のコードがあっても）", () => errorResponse("AccessDenied", 302)],
    ["読めない 200", () => new Response("<html/>")],
    ["読めない 403", () => new Response("denied", { status: 403 })],
    [
      "通信の失敗",
      () => {
        throw new TypeError("network");
      },
    ],
  ];
  it.each(
    (["relay", "parent", "child"] as const).flatMap((stage) =>
      unreadable.map(([label, response]) => [stage, label, response] as const),
    ),
  )("%s の %s は 503 で、旧い子を残す", async (stage, _label, response) => {
    const s = setup();
    await s.get(readonlyRequest());
    s.at(480);
    await s.get(readonlyRequest());
    s.at(750);
    s.fail(ACTION_OF[stage], response);
    const usesOldRelay = stage === "relay";
    expect((await s.get(readonlyRequest())).expiration.getTime()).toBe(
      START + (usesOldRelay ? 1_350_000 : 870_000),
    );
    s.at(870); // 旧い 1 段目も使えない時刻
    expect(await failureOf(s.get(readonlyRequest({ email: HANAKO })))).toMatchObject(UNAVAILABLE);
  });

  it("バインディングが無い種類は 500 で、AWS を呼ばない", async () => {
    const s = setup({ kinds: ["readonly"] });
    await s.get(readonlyRequest());
    const before = s.calls.length;
    expect(await failureOf(s.get(powerRequest()))).toEqual({ stage: "token", ...MISCONFIGURED });
    expect(s.calls.length).toBe(before);
    await s.get(readonlyRequest());
    expect(s.calls.length).toBe(before);
  });

  it.each([
    ["reject", () => Promise.reject(new Error("no token"))],
    [
      "同期の例外",
      () => {
        throw new Error("no token");
      },
    ],
    ["空の値", async () => ""],
  ])("getToken の失敗（%s）は 503 で、STS を呼ばない", async (_, token) => {
    const s = setup();
    s.world.token = token;
    expect(await failureOf(s.get(readonlyRequest()))).toEqual({ stage: "token", ...UNAVAILABLE });
    expect(await failureOf(s.get(readonlyRequest()))).toMatchObject(UNAVAILABLE);
    expect(s.tokenCalls).toHaveLength(1); // 間隔を置く
    expect(s.calls).toHaveLength(0);
  });

  it("応答の SourceIdentity が違えば 500 で、その親を捨てる", async () => {
    const s = setup();
    await s.get(powerRequest());
    s.fail(
      CHILD,
      () =>
        new Response(
          `<GetScopedCredentialsResult><Credentials><AccessKeyId>x</AccessKeyId><SecretAccessKey>x</SecretAccessKey><SessionToken>x</SessionToken><Expiration>2026-01-01T00:10:00Z</Expiration></Credentials><SourceIdentity>${HANAKO}</SourceIdentity></GetScopedCredentialsResult>`,
        ),
    );
    expect(await failureOf(s.get(powerRequest()))).toMatchObject({
      stage: "child",
      ...MISCONFIGURED,
    });
    s.heal();
    await s.get(powerRequest());
    expect(s.count(PARENT)).toBe(2);
  });

  it("新しい親の期間が短すぎれば、短い子を作らずに 503", async () => {
    const s = setup();
    s.world.respond = (c) =>
      c.action === PARENT
        ? new Response(
            `<Credentials><AccessKeyId>x</AccessKeyId><SecretAccessKey>x</SecretAccessKey><SessionToken>x</SessionToken><Expiration>2026-01-01T00:05:29Z</Expiration></Credentials><AssumedRoleUser><Arn>x</Arn></AssumedRoleUser>`,
          )
        : undefined;
    expect(await failureOf(s.get(readonlyRequest()))).toEqual({ stage: "parent", ...UNAVAILABLE });
    expect(await failureOf(s.get(readonlyRequest()))).toMatchObject(UNAVAILABLE);
    expect(s.counts()).toEqual([1, 1, 0]);
  });
});

describe("2 段目の期限切れ", () => {
  it.each(["ExpiredToken", "ExpiredTokenException"])(
    "%s は、1 段目を捨てて 1 回だけ取り直す",
    async (code) => {
      const s = setup();
      let first = true;
      s.fail(
        PARENT,
        () => errorResponse(code),
        () => first,
      );
      const inner = s.world.respond;
      s.world.respond = (c) => {
        const r = inner(c);
        if (c.action === PARENT) first = false;
        return r;
      };
      const child = await s.get(readonlyRequest());
      expect(s.counts()).toEqual([2, 2, 1]);
      expect(s.trace(child).relay.form.WebIdentityToken).toBe("jwt-readonly-2");
      await s.get(readonlyRequest());
      expect(s.counts()).toEqual([2, 2, 1]);
    },
  );

  it("続けて失敗したら 503 で、旧い子も使わない", async () => {
    const s = setup();
    await s.get(readonlyRequest());
    s.at(480);
    await s.get(readonlyRequest());
    s.at(750);
    s.fail(PARENT, () => errorResponse("ExpiredToken"));
    const before = s.counts();
    expect(await failureOf(s.get(readonlyRequest()))).toEqual({
      stage: "parent",
      awsCode: "ExpiredToken",
      ...UNAVAILABLE,
    });
    expect(s.counts().map((n, i) => n - (before[i] as number))).toEqual([2, 2, 0]);
    expect(await failureOf(s.get(readonlyRequest()))).toMatchObject(UNAVAILABLE);
    expect(s.counts().map((n, i) => n - (before[i] as number))).toEqual([2, 2, 0]); // 間隔を置く
  });

  it("同じ 1 段目を使った 2 人が同時に期限切れになっても、1 段目の取り直しは 1 回", async () => {
    const s = setup();
    await s.get(readonlyRequest());
    const old = s.calls.find((c) => c.action === RELAY);
    const gate = deferred();
    s.world.respond = async (c) => {
      if (c.action !== PARENT || c.signer?.form.WebIdentityToken !== old?.form.WebIdentityToken)
        return;
      await gate.promise;
      return errorResponse("ExpiredToken");
    };
    s.at(100);
    const both = ["a@example.com", "b@example.com"].map((email) =>
      s.get(readonlyRequest({ email })),
    );
    await until(() => s.count(PARENT) === 3);
    gate.resolve();
    await Promise.all(both);
    expect(s.count(RELAY)).toBe(2);
  });
});

describe("捨てる範囲", () => {
  const all = [
    readonlyRequest(),
    readonlyRequest({ email: HANAKO }),
    readonlyRequest({ team: "team-b" }),
    readonlyRequest({ account: "stg-web" }),
    powerRequest(),
  ];

  it("1 段目の失敗は、同じアカウントと種類の親と子だけを捨てる", async () => {
    const s = setup();
    for (const r of all) await s.get(r);
    s.at(600); // どの 1 段目も更新の時期
    s.fail(
      RELAY,
      () => errorResponse("AccessDenied", 403),
      (c) =>
        c.form.RoleArn === roleArn("prod-app", "relay") &&
        c.form.WebIdentityToken?.includes("readonly") === true,
    );
    expect(await failureOf(s.get(readonlyRequest({ email: "x@example.com" })))).toMatchObject(
      MISCONFIGURED,
    );
    s.at(400); // 子がまだ新しい時刻に戻して、捨てられたかだけを見る
    s.heal();
    const kept = s.calls.length;
    await s.get(readonlyRequest({ account: "stg-web" }));
    expect(s.calls.length).toBe(kept);
    await s.get(powerRequest());
    expect(s.calls.slice(kept).map((c) => c.action)).toEqual([CHILD]);
    const before = s.counts();
    for (const r of all.slice(0, 3)) await s.get(r);
    expect(s.counts().map((n, i) => n - (before[i] as number))).toEqual([1, 3, 3]);
  });

  it("親の失敗は、その利用者・チーム・ロールの親と子だけを捨てる", async () => {
    const s = setup();
    for (const r of all) await s.get(r);
    s.at(571); // 親は足りないが、子の期限は 600 秒
    s.fail(
      PARENT,
      () => errorResponse("AccessDenied", 403),
      (c) => c.form.SourceIdentity === TARO && c.form["Tags.member.1.Value"] === "team-a",
    );
    expect(await failureOf(s.get(readonlyRequest()))).toMatchObject({
      status: 403,
      code: "forbidden",
    });
    s.heal();
    s.at(100);
    const before = s.calls.length;
    for (const r of all.slice(1, 4)) await s.get(r);
    expect(s.calls.length).toBe(before);
    await s.get(readonlyRequest());
    expect(s.calls.slice(before).map((c) => c.action)).toEqual([PARENT, CHILD]);
  });
});

describe("同時の取得", () => {
  it("同じ鍵の取得は 1 回にまとめ、始めた側が waitUntil で保つ", async () => {
    const s = setup();
    const children = await Promise.all(Array.from({ length: 5 }, () => s.get(readonlyRequest())));
    expect(new Set(children.map((c) => c.accessKeyId)).size).toBe(1);
    expect(s.counts()).toEqual([1, 1, 1]);
    expect(s.pending).toHaveLength(3); // 3 段それぞれ、始めた 1 回だけ
  });

  it("別の利用者・用途でも、共通の段は 1 回にまとめる", async () => {
    const s = setup();
    await Promise.all([
      s.get(powerRequest("athena-query")),
      s.get(powerRequest("lambda-invoke")),
      s.get(powerRequest("athena-query", 300, { email: HANAKO })),
    ]);
    expect(s.counts()).toEqual([1, 2, 3]);
  });

  it("失敗も共有し、waitUntil に渡した約束は失敗しない", async () => {
    const s = setup();
    s.fail(PARENT, () => errorResponse("AccessDenied", 403));
    const failures = await Promise.all([1, 2, 3].map(() => failureOf(s.get(readonlyRequest()))));
    expect(failures.map((f) => f.status)).toEqual([403, 403, 403]);
    expect(s.counts()).toEqual([1, 1, 0]);
    await expect(Promise.all(s.pending)).resolves.toBeDefined();
  });

  it("2 人・2 チーム・2 種類・2 アカウント・2 用途を同時に流しても、返る子は要求のもの", async () => {
    const s = setup();
    const requests: CredentialRequest[] = [];
    for (const email of [TARO, HANAKO])
      for (const team of ["team-a", "team-b"])
        for (const account of ["prod-app", "stg-web"]) {
          const who = { email, team, account };
          requests.push(
            readonlyRequest(who),
            powerRequest("athena-query", 300, who),
            powerRequest("lambda-invoke", 120, who),
          );
        }
    const verify = (req: CredentialRequest, child: ChildCredentials) => {
      const { profile } = req.target;
      const t = s.trace(child);
      expect({
        relayRole: t.relay.form.RoleArn,
        relayName: t.relay.form.RoleSessionName,
        token: t.relay.form.WebIdentityToken?.split("-")[1],
        role: t.parent.form.RoleArn,
        email: t.parent.form.SourceIdentity,
        team: t.parent.form["Tags.member.1.Value"],
        parentName: t.parent.form.RoleSessionName,
        policy: t.child.form.Policy,
        description: t.child.form.ScopedSessionDescription,
        duration: t.child.form.DurationSeconds,
        secret: child.secretAccessKey,
        session: child.sessionToken,
      }).toEqual({
        relayRole: req.target.relayRoleArn,
        relayName: `awsbridge-relay-${profile.roleKind}-0123456789ab`,
        token: profile.roleKind,
        role: req.target.roleArn,
        email: req.email,
        team: req.team,
        parentName: `awsbridge-${req.team}-${child.issueId}`,
        policy: profile.roleKind === "readonly" ? READONLY_CHILD_POLICY : profile.policy,
        description: `${profile.name}:${child.issueId}`,
        duration: profile.roleKind === "readonly" ? "600" : String(profile.durationSeconds),
        secret: `secret-${child.accessKeyId}`,
        session: `token-${child.accessKeyId}`,
      });
    };
    // 1 巡目は全部が取得、2 巡目は readonly がキャッシュ。順も入れ替える
    for (const batch of [[...requests, ...requests], [...requests].reverse()]) {
      const children = await Promise.all(batch.map((r) => s.get(r)));
      children.forEach((child, i) => {
        verify(batch[i] as CredentialRequest, child);
      });
    }
    // 1 段目 = 2 アカウント × 2 種類、親 = 8 × 2 種類、子 = readonly 8 + poweruser 16 × 3
    expect(s.counts()).toEqual([4, 16, 56]);
  });

  it("鍵の区切りを含む値でも、別の利用者の子を返さない", async () => {
    const s = setup();
    const a = await s.get(readonlyRequest({ email: 'a","team-a', team: "b" }));
    const b = await s.get(readonlyRequest({ email: "a", team: 'team-a","b' }));
    expect(a.accessKeyId).not.toBe(b.accessKeyId);
    expect(s.trace(a).parent.form.SourceIdentity).toBe('a","team-a');
    expect(s.trace(b).parent.form.SourceIdentity).toBe("a");
  });

  it("同時に失敗した分では、再試行の間隔を延ばさない", async () => {
    const s = setup();
    s.fail(CHILD, throttled);
    await Promise.all([1, 2, 3].map(() => failureOf(s.get(powerRequest()))));
    expect(s.count(CHILD)).toBe(3);
    s.heal();
    s.at(5);
    await s.get(powerRequest());
  });

  it("同じ親の期限切れが遅れて届いても、取り直した親を捨てない", async () => {
    const s = setup();
    await s.get(powerRequest("warm-up"));
    const gate = deferred();
    s.world.respond = async (c) => {
      const name = c.form.ScopedSessionDescription?.split(":")[0];
      if (name === "late") await gate.promise;
      return name === "late" || name === "early" ? errorResponse("ExpiredToken") : undefined;
    };
    const late = failureOf(s.get(powerRequest("late")));
    await until(() => s.count(CHILD) === 2);
    expect(await failureOf(s.get(powerRequest("early")))).toMatchObject(UNAVAILABLE);
    await s.get(powerRequest("other"));
    expect(s.count(PARENT)).toBe(2);
    gate.resolve();
    expect(await late).toMatchObject(UNAVAILABLE);
    await s.get(powerRequest("other"));
    expect(s.count(PARENT)).toBe(2);
  });
});

describe("進行中に鍵が捨てられたとき", () => {
  it("捨てる前に始めた親の結果を、保存しない", async () => {
    const s = setup();
    await s.get(powerRequest("short", 60));
    s.at(300); // 残り 600 秒。600 秒の用途には足りず、60 秒の用途には足りる
    const gate = deferred();
    s.world.respond = async (c) => {
      if (c.action === PARENT) await gate.promise;
      return c.action === CHILD && c.form.DurationSeconds === "60"
        ? errorResponse("AccessDenied", 403)
        : undefined;
    };
    const long = s.get(powerRequest("long", 600));
    await until(() => s.count(PARENT) === 2);
    expect(await failureOf(s.get(powerRequest("short", 60)))).toMatchObject(MISCONFIGURED);
    gate.resolve();
    await long;
    s.heal();
    await s.get(powerRequest("short", 60));
    expect(s.count(PARENT)).toBe(3);
  });

  it("捨てた 1 段目から作っていた子の結果を、保存しない", async () => {
    const s = setup();
    await s.get(readonlyRequest()); // 1 段目は 900 秒まで
    s.at(600);
    const gate = deferred();
    s.world.respond = async (c) => {
      if (c.action === RELAY) return errorResponse("AccessDenied", 403);
      if (c.action === CHILD) await gate.promise;
      return undefined;
    };
    // 親が 330 秒を切る前に、子だけを取りに行かせる
    s.at(500);
    const slow = s.get(readonlyRequest());
    await until(() => s.count(CHILD) === 2);
    s.at(600);
    expect(await failureOf(s.get(readonlyRequest({ email: HANAKO })))).toMatchObject(MISCONFIGURED);
    gate.resolve();
    await slow;
    expect(await failureOf(s.get(readonlyRequest()))).toMatchObject(MISCONFIGURED);
  });

  it("捨てる前に始めた 1 段目の結果を保存せず、後から取った方を使う", async () => {
    const s = setup();
    await s.get(readonlyRequest());
    const oldParent = deferred();
    const oldRelay = deferred();
    s.world.respond = async (c) => {
      if (c.action === PARENT && c.form.SourceIdentity === HANAKO && c.at === 599) {
        await oldParent.promise;
        return errorResponse("ExpiredToken");
      }
      if (c.action === RELAY && c.form.WebIdentityToken === "jwt-readonly-2")
        await oldRelay.promise;
      return undefined;
    };
    s.at(599);
    const hanako = s.get(readonlyRequest({ email: HANAKO }));
    await until(() => s.count(PARENT) === 2);
    s.at(600);
    const other = s.get(readonlyRequest({ email: "a@example.com" }));
    await until(() => s.count(RELAY) === 2);
    oldParent.resolve();
    expect(s.trace(await hanako).relay.form.WebIdentityToken).toBe("jwt-readonly-3");
    oldRelay.resolve();
    await other;
    const next = await s.get(readonlyRequest({ email: "b@example.com" }));
    expect(s.trace(next).relay.form.WebIdentityToken).toBe("jwt-readonly-3");
    // 捨てた 1 段目から作った親と子も残っていない
    const before = s.calls.length;
    await s.get(readonlyRequest({ email: "a@example.com" }));
    expect(s.calls.slice(before).map((c) => c.action)).toEqual([PARENT, CHILD]);
  });
});

describe("時間切れ", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  it("getToken が 10 秒返らなければ 503", async () => {
    const s = setup();
    s.world.token = () => new Promise(() => {});
    const failure = failureOf(s.get(readonlyRequest()));
    await until(() => s.tokenCalls.length === 1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await failure).toEqual({ stage: "token", ...UNAVAILABLE });
  });

  it.each(["relay", "parent", "child"] as const)(
    "%s の STS が 10 秒返らなければ 503。遅れて届いた結果は保存しない",
    async (stage) => {
      const s = setup();
      const gate = deferred();
      s.world.respond = async (c) => {
        if (c.action === ACTION_OF[stage]) await gate.promise;
        return undefined;
      };
      const failure = failureOf(s.get(readonlyRequest()));
      await until(() => s.count(ACTION_OF[stage]) === 1);
      await vi.advanceTimersByTimeAsync(9_999);
      let done = false;
      void failure.then(() => {
        done = true;
      });
      await settle();
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await failure).toEqual({ stage, ...UNAVAILABLE });
      expect(s.calls.at(-1)?.signal.aborted).toBe(true); // 通信も止める
      gate.resolve();
      await settle();
      s.heal();
      s.at(5);
      await s.get(readonlyRequest());
      expect(s.count(ACTION_OF[stage])).toBe(2);
    },
  );

  it.each([
    ["旧い子があればそれを使う", 750],
    ["無ければ 503", 0],
  ])("取得を待つ側は 10 秒で諦め、%s。始めた側は最後まで続ける", async (_, start) => {
    const s = setup();
    if (start > 0) {
      await s.get(readonlyRequest());
      s.at(480);
      await s.get(readonlyRequest());
    }
    s.at(start);
    const slowly = () => new Promise<void>((r) => setTimeout(r, 8_000));
    const issuedBefore = s.count(RELAY);
    const tokensBefore = s.tokenCalls.length;
    s.world.token = async () => {
      await slowly();
      return "jwt-slow";
    };
    s.world.respond = async (c) => {
      if (c.action === RELAY) await slowly();
      return undefined;
    };
    const owner = s.get(readonlyRequest());
    await until(() => s.tokenCalls.length === tokensBefore + 1);
    const waiter = s.get(readonlyRequest()).catch((e) => e);
    await vi.advanceTimersByTimeAsync(8_000);
    await until(() => s.count(RELAY) === issuedBefore + 1);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await waiter;
    if (start > 0) expect(result.expiration.getTime()).toBe(START + 870_000);
    else expect(result.failure).toEqual({ stage: "child", ...UNAVAILABLE });
    await vi.advanceTimersByTimeAsync(6_000);
    expect(s.trace(await owner).child.form.DurationSeconds).toBe("600");
  });

  it("始めた側が途中で消えても、30 秒後の要求が取り直す", async () => {
    const s = setup();
    const gate = deferred();
    s.world.respond = async (c) => {
      if (c.action === RELAY) await gate.promise;
      return undefined;
    };
    void s.get(readonlyRequest()).catch(() => {});
    await until(() => s.count(RELAY) === 1);
    vi.clearAllTimers(); // 始めた要求の時間切れも動かなくなった形
    const waiter = failureOf(s.get(readonlyRequest()));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await waiter).toEqual({ stage: "child", ...UNAVAILABLE });
    s.heal();
    s.at(30);
    const child = await s.get(readonlyRequest());
    expect(s.counts()).toEqual([2, 1, 1]);
    gate.resolve(); // 遅れて届いた 1 段目は、新しい方を上書きしない
    await settle();
    const next = await s.get(readonlyRequest({ email: HANAKO }));
    expect(s.trace(next).relay.accessKeyId).toBe(s.trace(child).relay.accessKeyId);
  });
});

describe("上限", () => {
  it("子が上限を超えたら、古いものから捨てる", async () => {
    const s = setup();
    const email = (i: number) => `user${i}@example.com`;
    for (let i = 0; i <= CACHE_MAX_ENTRIES; i++) await s.get(readonlyRequest({ email: email(i) }));
    const before = s.calls.length;
    await s.get(readonlyRequest({ email: email(1) }));
    expect(s.calls.length).toBe(before);
    await s.get(readonlyRequest({ email: email(0) }));
    expect(s.calls.slice(before).map((c) => c.action)).toEqual([PARENT, CHILD]);
  }, 30_000);
});

describe("ログとエラー", () => {
  it("発行したとき、たどるための値だけを出す", async () => {
    const s = setup();
    const child = await s.get(powerRequest());
    const user = createHash("sha256").update(TARO).digest("hex").slice(0, 16);
    const common = `issue_id=${child.issueId} user=${user} team=team-a account=prod-app role=poweruser profile=athena-query`;
    const { parent } = s.trace(child);
    expect(logs).toEqual([
      `sts: issued stage=parent ${common} request_id=request-${parent.accessKeyId}`,
      `sts: issued stage=child ${common} request_id=request-${child.accessKeyId}`,
    ]);
  });

  it("失敗したとき、段と状態とコードだけを出す。STS を呼ばない間は出さない", async () => {
    const s = setup();
    s.fail(RELAY, throttled);
    await failureOf(s.get(readonlyRequest()));
    await failureOf(s.get(readonlyRequest()));
    expect(logs).toEqual(["sts: failed stage=relay status=503 aws_code=Throttling"]);
  });

  it("トークン・認証情報・email・ARN・AWS の文面を、ログにもエラーにも出さない", async () => {
    const s = setup();
    const errors: unknown[] = [];
    const secrets: string[] = [TARO, AWS_MESSAGE, "jwt-", "arn:aws", "111122223333", "no token"];
    for (const stage of ["relay", "parent", "child"] as const) {
      s.fail(ACTION_OF[stage], () => errorResponse("AccessDenied", 403));
      await s.get(readonlyRequest()).catch((e) => errors.push(e));
    }
    s.heal();
    const child = await s.get(powerRequest());
    s.world.token = () => Promise.reject(new Error("no token"));
    await s.get(readonlyRequest({ account: "stg-web" })).catch((e) => errors.push(e));
    secrets.push(child.secretAccessKey, child.sessionToken, "secret-", "token-ASIA");
    expect(errors).toHaveLength(4);
    const seen = [
      ...logs,
      ...errors.map(
        (e) => `${(e as Error).message} ${JSON.stringify(e)} ${String((e as Error).cause)}`,
      ),
    ].join("\n");
    for (const secret of secrets) expect(seen).not.toContain(secret);
  });
});
