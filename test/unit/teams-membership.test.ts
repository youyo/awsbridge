import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMembershipChecker,
  MembershipCore,
  type MembershipNamespace,
  type MembershipStorage,
} from "../../src/teams/membership";
import type { MembershipQuery, MembershipResult, TeamAccess } from "../../src/teams/types";

const TOKEN = "test-read-token";
const ACCESS: TeamAccess = {
  accountId: "cf-account",
  appId: "app-a",
  aud: "aud-a",
  policyId: "policy-a",
};
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const CAROL = "carol@example.com";

function query(email = ALICE, override: Partial<MembershipQuery> = {}): MembershipQuery {
  return { team: "team-a", access: ACCESS, configVersion: "v1", email, ...override };
}

const emailRule = (email: string) => ({ email: { email } });

function policy(emails: string[], override: Record<string, unknown> = {}) {
  return {
    id: ACCESS.policyId,
    decision: "allow",
    include: emails.map(emailRule),
    exclude: [],
    require: [],
    ...override,
  };
}

const ok = (result: unknown, status = 200) =>
  new Response(JSON.stringify({ success: true, errors: [], result }), { status });

const httpError = (status: number) =>
  new Response(JSON.stringify({ success: false, errors: [{ code: 1 }], result: null }), { status });

type Reply = () => Response | Promise<Response>;

class FakeApi {
  calls: { url: string; init: RequestInit | undefined }[] = [];
  reply: Reply = () => ok(policy([ALICE, BOB]));
  fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    this.calls.push({ url: String(input), init });
    return Promise.resolve(this.reply());
  }) as typeof fetch;
  members(...emails: string[]) {
    this.reply = () => ok(policy(emails));
  }
  down(status = 500) {
    this.reply = () => httpError(status);
  }
}

class FakeStorage implements MembershipStorage {
  data = new Map<string, unknown>();
  async get(key: string) {
    return structuredClone(this.data.get(key));
  }
  async put(key: string, value: unknown) {
    this.data.set(key, structuredClone(value));
  }
  async delete(key: string) {
    return this.data.delete(key);
  }
}

function setup(token: string | undefined = TOKEN) {
  const api = new FakeApi();
  const storage = new FakeStorage();
  const clock = { ms: 1_700_000_000_000 };
  const create = (t: string | undefined = token) =>
    new MembershipCore({ storage, token: t, fetch: api.fetch, now: () => clock.ms });
  return {
    api,
    storage,
    create,
    core: create(),
    advance: (seconds: number, extraMs = 0) => {
      clock.ms += seconds * 1000 + extraMs;
    },
  };
}

/** 応答を手で返すまで止める。 */
function gate() {
  let release: (r: Response) => void = () => {};
  const promise = new Promise<Response>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe("ポリシーの読み取りと判定", () => {
  it("一覧にある人は member、無い人は not_member", async () => {
    const { core } = setup();
    expect(await core.check(query(ALICE))).toBe("member");
    expect(await core.check(query(CAROL))).toBe("not_member");
  });

  it("チームのポリシーを、読み取りのトークンで GET する（転送は追わない）", async () => {
    const { core, api } = setup();
    await core.check(query());
    expect(api.calls).toHaveLength(1);
    const { url, init } = api.calls[0] ?? {};
    expect(url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/cf-account/access/policies/policy-a",
    );
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("email は大文字小文字を区別せずに比べる", async () => {
    const { core, api } = setup();
    api.members("Alice@Example.COM");
    expect(await core.check(query("alice@example.com"))).toBe("member");
    expect(await core.check(query("ALICE@EXAMPLE.COM"))).toBe("member");
  });

  it("exclude と require は、無くてもよい", async () => {
    const { core, api } = setup();
    api.reply = () => ok({ id: "policy-a", decision: "allow", include: [emailRule(ALICE)] });
    expect(await core.check(query())).toBe("member");
  });
});

describe("読み直しの間隔（5 分）", () => {
  it("300 秒までは読み直さず、過ぎたら読み直して除名が効く", async () => {
    const { core, api, advance } = setup();
    expect(await core.check(query(BOB))).toBe("member");
    api.members(ALICE);
    advance(300);
    expect(await core.check(query(BOB))).toBe("member");
    expect(api.calls).toHaveLength(1);
    advance(0, 1);
    expect(await core.check(query(BOB))).toBe("not_member");
    expect(api.calls).toHaveLength(2);
  });
});

describe("失敗の後の間隔（30 秒）", () => {
  it("一度も成功していないときは unavailable。30 秒までは再試行しない", async () => {
    const { core, api, advance } = setup();
    api.down();
    expect(await core.check(query())).toBe("unavailable");
    api.members(ALICE);
    advance(30);
    expect(await core.check(query())).toBe("unavailable");
    expect(api.calls).toHaveLength(1);
    advance(0, 1);
    expect(await core.check(query())).toBe("member");
    expect(api.calls).toHaveLength(2);
  });

  it("前回の成功値を使っている間も、再試行は 30 秒の間隔", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    api.down();
    advance(301);
    await core.check(query());
    advance(30);
    await core.check(query());
    expect(api.calls).toHaveLength(2);
    advance(0, 1);
    await core.check(query());
    expect(api.calls).toHaveLength(3);
  });
});

describe("失敗が続くときの前回の値（30 分）", () => {
  it("成功から 1,800 秒までは前回の値を使い、過ぎたら unavailable", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    api.down();
    advance(301);
    expect(await core.check(query(ALICE))).toBe("member");
    expect(await core.check(query(CAROL))).toBe("not_member");
    advance(1800 - 301);
    expect(await core.check(query(ALICE))).toBe("member");
    advance(0, 1);
    expect(await core.check(query(ALICE))).toBe("unavailable");
    expect(await core.check(query(CAROL))).toBe("unavailable");
  });

  it("しばらく要求が無く、次の読み直しが失敗したら、古い値は使わない", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    api.down();
    advance(1801);
    expect(await core.check(query())).toBe("unavailable");
  });
});

describe("取得の失敗", () => {
  const failures: [string, Reply][] = [
    ["429", () => httpError(429)],
    ["500", () => httpError(500)],
    [
      "3xx",
      () => new Response(null, { status: 302, headers: { location: "https://example.com" } }),
    ],
    ["通信の失敗", () => Promise.reject(new TypeError("network"))],
    ["JSON でない本文", () => new Response("<html></html>", { status: 200 })],
    ["success が false", () => new Response(JSON.stringify({ success: false }), { status: 200 })],
    [
      "success が無い",
      () => new Response(JSON.stringify({ result: policy([CAROL]) }), { status: 200 }),
    ],
    ["2xx でない status に success が true", () => ok(policy([CAROL]), 500)],
    ["result が無い", () => ok(null)],
    ["result が配列", () => ok([policy([CAROL])])],
    ["応答の ID が違う", () => ok(policy([CAROL], { id: "policy-b" }))],
  ];

  it.each(failures)("%s: 成功していなければ unavailable", async (_name, reply) => {
    const { core, api } = setup();
    api.reply = reply;
    expect(await core.check(query(CAROL))).toBe("unavailable");
  });

  it.each(failures)("%s: 前回の値を使い、応答の中身は採らない", async (_name, reply) => {
    const { core, api, advance } = setup();
    await core.check(query());
    api.reply = reply;
    advance(301);
    expect(await core.check(query(ALICE))).toBe("member");
    expect(await core.check(query(CAROL))).toBe("not_member");
  });

  it("API は 10 秒までしか待たない", async () => {
    vi.useFakeTimers();
    const { core, api } = setup();
    api.reply = () => new Promise<Response>(() => {});
    let result: MembershipResult | undefined;
    const pending = core.check(query()).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(result).toBe("unavailable");
    expect(api.calls[0]?.init?.signal?.aborted).toBe(true);
  });

  it("本文が返り切らないときも 10 秒で打ち切る", async () => {
    vi.useFakeTimers();
    const { core, api } = setup();
    api.reply = () => new Response(new ReadableStream({ start() {} }), { status: 200 });
    const pending = core.check(query());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toBe("unavailable");
  });
});

describe("許さない形のポリシー", () => {
  const shapes: [string, Record<string, unknown>][] = [
    ["exclude がある", { exclude: [emailRule(BOB)] }],
    ["require がある", { require: [emailRule(ALICE)] }],
    ["exclude が配列でない", { exclude: {} }],
    ["ドメインの規則", { include: [{ email_domain: { domain: "example.com" } }] }],
    ["email とドメインの混在", { include: [emailRule(ALICE), { email_domain: { domain: "x" } }] }],
    ["everyone", { include: [{ everyone: {} }] }],
    ["グループ", { include: [{ group: { id: "g" } }] }],
    ["1 つの規則に 2 種類", { include: [{ ...emailRule(ALICE), everyone: {} }] }],
    ["email の中に知らない鍵", { include: [{ email: { email: ALICE, domain: "x" } }] }],
    ["email が空", { include: [emailRule("")] }],
    ["email が文字列でない", { include: [{ email: { email: 1 } }] }],
    ["include が空", { include: [] }],
    ["include が無い", { include: undefined }],
    ["include が配列でない", { include: emailRule(ALICE) }],
    ["decision が deny", { decision: "deny" }],
    ["decision が bypass", { decision: "bypass" }],
    ["decision が non_identity", { decision: "non_identity" }],
    ["decision が無い", { decision: undefined }],
  ];

  it.each(shapes)("%s: 全員 misconfigured", async (_name, override) => {
    const { core, api } = setup();
    api.reply = () => ok(policy([ALICE, BOB], override));
    expect(await core.check(query(ALICE))).toBe("misconfigured");
    expect(await core.check(query(BOB))).toBe("misconfigured");
    expect(await core.check(query(CAROL))).toBe("misconfigured");
  });

  it("前回の成功値があっても使わない。次の読み直しが失敗しても戻さない", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    api.reply = () => ok(policy([ALICE], { exclude: [emailRule(BOB)] }));
    advance(301);
    expect(await core.check(query(ALICE))).toBe("misconfigured");
    api.down();
    advance(301);
    expect(await core.check(query(ALICE))).toBe("unavailable");
  });

  it("直したら、次の読み直しから通る", async () => {
    const { core, api, advance } = setup();
    api.reply = () => ok(policy([ALICE], { include: [{ everyone: {} }] }));
    expect(await core.check(query())).toBe("misconfigured");
    api.members(ALICE);
    advance(301);
    expect(await core.check(query())).toBe("member");
  });
});

describe("参照元か設定版の変更", () => {
  const changes: [string, Partial<MembershipQuery>][] = [
    ["accountId", { access: { ...ACCESS, accountId: "cf-other" } }],
    ["appId", { access: { ...ACCESS, appId: "app-b" } }],
    ["aud", { access: { ...ACCESS, aud: "aud-b" } }],
    ["policyId", { access: { ...ACCESS, policyId: "policy-b" } }],
    ["configVersion", { configVersion: "v2" }],
  ];

  it.each(changes)("%s: 読めなければ即座に拒否し、保存値を消す", async (_name, change) => {
    const { core, api, storage, advance } = setup();
    expect(await core.check(query())).toBe("member");
    api.down();
    advance(1);
    expect(await core.check(query(ALICE, change))).toBe("unavailable");
    expect(JSON.stringify([...storage.data])).not.toContain(ALICE);
    // 元の設定に戻しても、消した値は戻らない
    expect(await core.check(query())).toBe("unavailable");
  });

  it("読み直しの間隔を待たずに、新しい一覧を読む", async () => {
    const { core, api } = setup();
    await core.check(query());
    api.members(CAROL);
    const changed = { configVersion: "v2" };
    expect(await core.check(query(ALICE, changed))).toBe("not_member");
    expect(await core.check(query(CAROL, changed))).toBe("member");
    expect(api.calls).toHaveLength(2);
  });
});

describe("読み取りのトークン", () => {
  it.each([
    ["無い", undefined],
    ["空", ""],
  ])("%s: API を呼ばず unavailable", async (_name, token) => {
    const { api } = setup();
    const core = new MembershipCore({ storage: new FakeStorage(), token, fetch: api.fetch });
    expect(await core.check(query())).toBe("unavailable");
    expect(api.calls).toHaveLength(0);
  });

  it("前回の成功値が残っていても通さない", async () => {
    const { core, create } = setup();
    await core.check(query());
    expect(await create("").check(query())).toBe("unavailable");
  });

  it.each([401, 403, 404])(
    "%i（権限が無いか、ポリシーが無い）: 前回の値も使わない",
    async (status) => {
      const { core, api, advance } = setup();
      await core.check(query());
      api.down(status);
      advance(301);
      expect(await core.check(query())).toBe("unavailable");
      api.down(500);
      advance(31);
      expect(await core.check(query())).toBe("unavailable");
    },
  );
});

describe("ポリシーが消されたとき（404）", () => {
  it("成功していなければ unavailable", async () => {
    const { core, api } = setup();
    api.down(404);
    expect(await core.check(query())).toBe("unavailable");
  });

  it("30 秒の間隔で再試行し、成功の応答に戻れば、また一覧で判定する", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    api.down(404);
    advance(301);
    expect(await core.check(query(ALICE))).toBe("unavailable");
    api.members(CAROL);
    advance(30);
    expect(await core.check(query(CAROL))).toBe("unavailable");
    expect(api.calls).toHaveLength(2);
    advance(0, 1);
    expect(await core.check(query(CAROL))).toBe("member");
    expect(await core.check(query(ALICE))).toBe("not_member");
    expect(api.calls).toHaveLength(3);
  });

  it("保存値にも前回の一覧が残らず、作り直しても使わない", async () => {
    const { core, create, api, storage, advance } = setup();
    await core.check(query());
    api.down(404);
    advance(301);
    await core.check(query());
    expect(JSON.stringify([...storage.data])).not.toContain(ALICE);
    expect(await create().check(query(ALICE))).toBe("unavailable");
    api.down(500);
    advance(31);
    expect(await create().check(query(ALICE))).toBe("unavailable");
  });
});

describe("DO の再起動", () => {
  it("保存値が残っていれば、時刻もそのまま引き継ぐ", async () => {
    const { core, create, api, advance } = setup();
    await core.check(query());
    api.down();
    advance(300);
    const restarted = create();
    expect(await restarted.check(query())).toBe("member");
    expect(api.calls).toHaveLength(1);
    advance(1500);
    expect(await create().check(query())).toBe("member");
    advance(0, 1);
    expect(await create().check(query())).toBe("unavailable");
  });

  it("保存値が失われていて、読めなければ unavailable", async () => {
    const { core, create, api, storage } = setup();
    await core.check(query());
    storage.data.clear();
    api.down();
    expect(await create().check(query())).toBe("unavailable");
  });

  it("保存値の形が知らないものなら使わない", async () => {
    const { core, create, api, storage } = setup();
    await core.check(query());
    for (const key of storage.data.keys()) storage.data.set(key, { emails: [ALICE] });
    api.down();
    expect(await create().check(query())).toBe("unavailable");
  });

  it("保存の読み取りに失敗したら unavailable。次の問い合わせで読み直す", async () => {
    const { core, storage } = setup();
    vi.spyOn(storage, "get").mockRejectedValueOnce(new Error("storage"));
    expect(await core.check(query())).toBe("unavailable");
    expect(await core.check(query())).toBe("member");
  });

  it.each(["put", "delete"] as const)("保存の %s に失敗したら unavailable", async (method) => {
    const { core, storage } = setup();
    vi.spyOn(storage, method).mockRejectedValueOnce(new Error("storage"));
    expect(await core.check(query())).toBe("unavailable");
  });
});

describe("同時の問い合わせ", () => {
  const emails = [ALICE, BOB, CAROL, ALICE, BOB, CAROL];

  it("API の呼び出しは 1 回で、答えはそれぞれの email", async () => {
    const { core, api } = setup();
    const results = await Promise.all(emails.map((e) => core.check(query(e))));
    expect(results).toEqual(["member", "member", "not_member", "member", "member", "not_member"]);
    expect(api.calls).toHaveLength(1);
  });

  it("最初の取得が途中で失敗したら全員 unavailable。直後は読み直さない", async () => {
    const { core, api } = setup();
    const held = gate();
    api.reply = () => held.promise;
    const pending = emails.map((e) => core.check(query(e)));
    await tick();
    held.release(httpError(500));
    expect(await Promise.all(pending)).toEqual(emails.map(() => "unavailable"));
    expect(await core.check(query())).toBe("unavailable");
    expect(api.calls).toHaveLength(1);
  });

  it("読み直しが途中で失敗したら、全員が前回の値で答える", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    advance(301);
    const held = gate();
    api.reply = () => held.promise;
    const pending = emails.map((e) => core.check(query(e)));
    await tick();
    held.release(httpError(500));
    expect(await Promise.all(pending)).toEqual([
      "member",
      "member",
      "not_member",
      "member",
      "member",
      "not_member",
    ]);
    expect(api.calls).toHaveLength(2);
  });

  it("読み直しの間は、古い値で先に答えない", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    advance(301);
    const held = gate();
    api.reply = () => held.promise;
    const first = core.check(query(BOB));
    await tick();
    const second = core.check(query(BOB));
    held.release(ok(policy([ALICE])));
    expect(await Promise.all([first, second])).toEqual(["not_member", "not_member"]);
  });

  it("取得の途中で設定版が変わったら、古い取得の結果を保存しない", async () => {
    const { core, create, api, storage } = setup();
    const old = gate();
    api.reply = () => old.promise;
    const oldCheck = core.check(query(ALICE));
    await tick();
    api.members(CAROL);
    expect(await core.check(query(CAROL, { configVersion: "v2" }))).toBe("member");
    old.release(ok(policy([ALICE])));
    await oldCheck;
    expect(JSON.stringify([...storage.data])).not.toContain(ALICE);
    api.down();
    expect(await create().check(query(CAROL, { configVersion: "v2" }))).toBe("member");
    expect(await core.check(query(CAROL, { configVersion: "v2" }))).toBe("member");
  });

  it("読み直しの途中で設定版が変わり、古い読み直しが失敗したら、前回の値で答えない", async () => {
    const { core, api, advance } = setup();
    await core.check(query());
    advance(301);
    const old = gate();
    api.reply = () => old.promise;
    const oldCheck = core.check(query(ALICE));
    await tick();
    api.members(CAROL);
    await core.check(query(CAROL, { configVersion: "v2" }));
    old.release(httpError(500));
    expect(await oldCheck).toBe("unavailable");
  });

  it("保存の呼び出しがその場で例外になっても、次の問い合わせで読み直せる", async () => {
    const { core, storage } = setup();
    vi.spyOn(storage, "delete").mockImplementationOnce(() => {
      throw new Error("storage");
    });
    expect(await core.check(query())).toBe("unavailable");
    expect(await core.check(query())).toBe("member");
  });
});

describe("公開の口", () => {
  it("check だけで、一覧を書き込む口が無い", () => {
    expect(Object.getOwnPropertyNames(MembershipCore.prototype).sort()).toEqual([
      "check",
      "constructor",
    ]);
    const { core } = setup();
    expect(Object.keys(core)).toEqual([]);
  });
});

describe("DO を呼ぶ側", () => {
  function namespace(check: (q: MembershipQuery) => Promise<MembershipResult>) {
    const names: string[] = [];
    const ns: MembershipNamespace = {
      getByName(name) {
        names.push(name);
        return { check };
      },
    };
    return { ns, names };
  }

  it.each(["member", "not_member", "unavailable", "misconfigured"] as const)(
    "チームの ID の DO に問い、%s をそのまま返す",
    async (result) => {
      const seen: MembershipQuery[] = [];
      const { ns, names } = namespace(async (q) => {
        seen.push(q);
        return result;
      });
      expect(await createMembershipChecker(ns).check(query())).toBe(result);
      expect(names).toEqual(["team-a"]);
      expect(seen).toEqual([query()]);
    },
  );

  it("DO の呼び出しに失敗したら unavailable", async () => {
    const { ns } = namespace(() => Promise.reject(new Error("unreachable")));
    expect(await createMembershipChecker(ns).check(query())).toBe("unavailable");
  });

  it("DO を取れないときも unavailable", async () => {
    const broken: MembershipNamespace = {
      getByName() {
        throw new Error("broken");
      },
    };
    expect(await createMembershipChecker(broken).check(query())).toBe("unavailable");
    expect(await createMembershipChecker(undefined).check(query())).toBe("unavailable");
  });

  it("知らない値が返ったら unavailable", async () => {
    const { ns } = namespace(async () => true as unknown as MembershipResult);
    expect(await createMembershipChecker(ns).check(query())).toBe("unavailable");
  });
});

describe("Durable Object との型の一致", () => {
  type TeamMembershipStub = Rpc.DurableObjectBranded & {
    check(q: MembershipQuery): Promise<MembershipResult>;
  };

  it("本物の保存領域と名前空間を、そのまま渡せる（typecheck で見る）", () => {
    const accepts = (
      storage: DurableObjectStorage,
      ns: DurableObjectNamespace<TeamMembershipStub>,
    ): [MembershipStorage, MembershipNamespace] => [storage, ns];
    expect(accepts).toBeTypeOf("function");
  });
});
