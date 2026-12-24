import { describe, expect, it } from "vitest";
import { DEFAULT_ACCOUNT_LIMITS, LEASE_SECONDS } from "../../src/teams/constants";
import {
  AccountLimitCore,
  AccountLimiterError,
  type AccountLimitRequest,
  createAccountLimiter,
  limiterUserKey,
} from "../../src/teams/limiter";
import type { AccountLimits, AcquireResult } from "../../src/teams/types";

const LEASE_MS = LEASE_SECONDS * 1000;

// 率が邪魔をしない、ゆるい上限。各テストは確かめたい 1 項目だけを絞る
const LOOSE: AccountLimits = {
  ratePerSecond: 1000,
  burst: 1000,
  concurrency: 100,
  perTeamConcurrency: 100,
  perUserConcurrency: 100,
  queueMax: 100,
  queueWaitMs: 2000,
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function fakeClock() {
  let time = 1_000_000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => time,
    setTimer(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: time + Math.max(0, ms), fn });
      return () => {
        timers.delete(id);
      };
    },
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        await flush();
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        time = next[1].at;
        next[1].fn();
      }
      time = end;
      await flush();
    },
    pendingTimers: () => timers.size,
    /** タイマーを動かさずに時刻だけ進める（タイマーが遅れたとき）。 */
    stall(ms: number) {
      time += ms;
    },
  };
}

/** Promise の決着を覗く。未決着なら value は undefined。 */
function track<T>(promise: Promise<T>) {
  const state: { value?: T; error?: unknown; settled: boolean } = { settled: false };
  promise.then(
    (value) => Object.assign(state, { value, settled: true }),
    (error) => Object.assign(state, { error, settled: true }),
  );
  return state;
}

let leaseSeq = 0;
function request(over: Partial<AccountLimitRequest> = {}): AccountLimitRequest {
  return { limits: LOOSE, team: "team-a", userKey: "user-1", leaseId: `l${++leaseSeq}`, ...over };
}

/** バケットが満ちた状態のコア。 */
async function warmCore() {
  const clock = fakeClock();
  const core = new AccountLimitCore(clock);
  await clock.advance(60_000);
  return { clock, core };
}

async function now(promise: Promise<AcquireResult>) {
  const state = track(promise);
  await flush();
  return state;
}

describe("AccountLimitCore: 率", () => {
  it("作られた直後のバケットは空で、1 個たまるまで待たせる", async () => {
    const clock = fakeClock();
    const core = new AccountLimitCore(clock);
    const limits = { ...LOOSE, ratePerSecond: 5, burst: 5 };
    const first = await now(core.acquire(request({ limits })));
    expect(first.settled).toBe(false);
    await clock.advance(199);
    expect(first.settled).toBe(false);
    await clock.advance(1);
    expect(first.value?.ok).toBe(true);
  });

  it("burst までは続けて通し、超えた分は補充を待つ", async () => {
    const { clock, core } = await warmCore();
    const limits = { ...LOOSE, ratePerSecond: 5, burst: 5 };
    for (let i = 0; i < 5; i++) {
      expect((await now(core.acquire(request({ limits })))).value?.ok).toBe(true);
    }
    const sixth = await now(core.acquire(request({ limits })));
    expect(sixth.settled).toBe(false);
    await clock.advance(200);
    expect(sixth.value?.ok).toBe(true);
  });

  it("率が空のまま待ちの上限を過ぎると拒否する", async () => {
    const { clock, core } = await warmCore();
    const limits = { ...LOOSE, ratePerSecond: 1, burst: 1, queueWaitMs: 500 };
    await core.acquire(request({ limits }));
    const second = await now(core.acquire(request({ limits })));
    await clock.advance(500);
    expect(second.value).toEqual({ ok: false, retryAfterSeconds: 1 });
  });
});

describe("AccountLimitCore: 同時数", () => {
  it("アカウントの同時数を超えた要求は、返却まで待つ", async () => {
    const { core } = await warmCore();
    const limits = { ...LOOSE, concurrency: 2 };
    const a = request({ limits, team: "t1", userKey: "u1" });
    await core.acquire(a);
    await core.acquire(request({ limits, team: "t2", userKey: "u2" }));
    const third = await now(core.acquire(request({ limits, team: "t3", userKey: "u3" })));
    expect(third.settled).toBe(false);
    core.release(a.leaseId);
    await flush();
    expect(third.value?.ok).toBe(true);
  });

  it("チームの同時数は単独で効き、ほかのチームは先に通る", async () => {
    const { core } = await warmCore();
    const limits = { ...LOOSE, perTeamConcurrency: 1 };
    const a = request({ limits, team: "t1", userKey: "u1" });
    await core.acquire(a);
    const sameTeam = await now(core.acquire(request({ limits, team: "t1", userKey: "u2" })));
    const otherTeam = await now(core.acquire(request({ limits, team: "t2", userKey: "u3" })));
    expect(sameTeam.settled).toBe(false);
    expect(otherTeam.value?.ok).toBe(true);
    core.release(a.leaseId);
    await flush();
    expect(sameTeam.value?.ok).toBe(true);
  });

  it("利用者の同時数はチームをまたいで単独で効き、ほかの利用者は通る", async () => {
    const { core } = await warmCore();
    const limits = { ...LOOSE, perUserConcurrency: 1 };
    const a = request({ limits, team: "t1", userKey: "u1" });
    await core.acquire(a);
    const sameUser = await now(core.acquire(request({ limits, team: "t2", userKey: "u1" })));
    const otherUser = await now(core.acquire(request({ limits, team: "t1", userKey: "u2" })));
    expect(sameUser.settled).toBe(false);
    expect(otherUser.value?.ok).toBe(true);
    core.release(a.leaseId);
    await flush();
    expect(sameUser.value?.ok).toBe(true);
  });

  it("空いた枠は待った順に渡し、後から来た要求が追い越さない", async () => {
    const { core } = await warmCore();
    const limits = { ...LOOSE, concurrency: 1 };
    const a = request({ limits, userKey: "u1" });
    const b = request({ limits, userKey: "u2" });
    await core.acquire(a);
    const second = await now(core.acquire(b));
    const third = await now(core.acquire(request({ limits, userKey: "u3" })));
    core.release(a.leaseId);
    await flush();
    expect(second.value?.ok).toBe(true);
    expect(third.settled).toBe(false);
  });
});

describe("AccountLimitCore: 待ち行列", () => {
  const limits = { ...LOOSE, concurrency: 1, queueMax: 2, queueWaitMs: 1000 };

  it("待ちが上限に達したら、待たせずに拒否する", async () => {
    const { core } = await warmCore();
    await core.acquire(request({ limits }));
    const w1 = await now(core.acquire(request({ limits })));
    const w2 = await now(core.acquire(request({ limits })));
    const w3 = await now(core.acquire(request({ limits })));
    expect(w1.settled).toBe(false);
    expect(w2.settled).toBe(false);
    expect(w3.value?.ok).toBe(false);
    const retry = (w3.value as { retryAfterSeconds: number }).retryAfterSeconds;
    expect(Number.isInteger(retry)).toBe(true);
    expect(retry).toBeGreaterThanOrEqual(1);
  });

  it("queueMax が待てる数を単独で決める（空きがあれば待たずに通る）", async () => {
    const { core } = await warmCore();
    const noQueue = { ...LOOSE, concurrency: 1, queueMax: 1 };
    expect((await now(core.acquire(request({ limits: noQueue })))).value?.ok).toBe(true);
    expect((await now(core.acquire(request({ limits: noQueue })))).settled).toBe(false);
    expect((await now(core.acquire(request({ limits: noQueue })))).value?.ok).toBe(false);
  });

  it("待ち時間の上限で拒否し、待ちの場所を空ける", async () => {
    const { clock, core } = await warmCore();
    await core.acquire(request({ limits }));
    const w1 = await now(core.acquire(request({ limits })));
    const w2 = await now(core.acquire(request({ limits })));
    await clock.advance(999);
    expect(w1.settled).toBe(false);
    await clock.advance(1);
    expect(w1.value?.ok).toBe(false);
    expect(w2.value?.ok).toBe(false);
    const w3 = await now(core.acquire(request({ limits })));
    expect(w3.settled).toBe(false);
  });

  it("待っている間に返却（取り消し）すると、待ちも枠も残らない", async () => {
    const { clock, core } = await warmCore();
    const holder = request({ limits });
    const cancelled = request({ limits });
    await core.acquire(holder);
    const w1 = await now(core.acquire(cancelled));
    core.release(cancelled.leaseId);
    await flush();
    expect(w1.value?.ok).toBe(false);
    expect(clock.pendingTimers()).toBe(0);
    core.release(holder.leaseId);
    // 取り消した要求が枠を取っていなければ、次はすぐ通る
    expect((await now(core.acquire(request({ limits })))).value?.ok).toBe(true);
  });

  it("待ちの先頭を取り消しても、後ろの順番は保たれる", async () => {
    const { core } = await warmCore();
    const holder = request({ limits });
    const head = request({ limits });
    await core.acquire(holder);
    await now(core.acquire(head));
    const next = await now(core.acquire(request({ limits })));
    core.release(head.leaseId);
    core.release(holder.leaseId);
    await flush();
    expect(next.value?.ok).toBe(true);
  });

  it("タイマーが遅れても、待ちの期限を過ぎた要求は返却で空いた枠に入れない", async () => {
    const { clock, core } = await warmCore();
    const holder = request({ limits });
    await core.acquire(holder);
    const late = await now(core.acquire(request({ limits })));
    clock.stall(limits.queueWaitMs);
    core.release(holder.leaseId);
    await flush();
    expect(late.value?.ok).toBe(false);
    // 期限切れの要求が枠を取っていなければ、次はすぐ通る
    expect((await now(core.acquire(request({ limits })))).value?.ok).toBe(true);
  });

  it("タイマーが遅れても、後から来た要求の前に期限切れの要求を拒否する", async () => {
    const { clock, core } = await warmCore();
    const rate = { ...LOOSE, ratePerSecond: 1, burst: 1, queueWaitMs: 500 };
    await core.acquire(request({ limits: rate }));
    const late = await now(core.acquire(request({ limits: rate })));
    clock.stall(1000); // トークンはたまるが、待ちの期限は過ぎている
    const next = await now(core.acquire(request({ limits: rate })));
    expect(late.value?.ok).toBe(false);
    expect(next.value?.ok).toBe(true);
  });

  it("すべて決着したらタイマーを残さない", async () => {
    const { clock, core } = await warmCore();
    const holder = request({ limits });
    await core.acquire(holder);
    await now(core.acquire(request({ limits })));
    core.release(holder.leaseId);
    await flush();
    expect(clock.pendingTimers()).toBe(0);
  });
});

describe("AccountLimitCore: リースと返却", () => {
  const limits = { ...LOOSE, concurrency: 1 };

  it("返し忘れた枠は期限で戻る", async () => {
    const { clock, core } = await warmCore();
    await core.acquire(request({ limits }));
    await clock.advance(LEASE_MS - 1);
    const early = await now(core.acquire(request({ limits: { ...limits, queueMax: 1 } })));
    expect(early.settled).toBe(false);
    await clock.advance(1);
    expect(early.value?.ok).toBe(true);
  });

  it("誰も待っていなくても、期限を過ぎた枠は次の要求で使える", async () => {
    const { clock, core } = await warmCore();
    await core.acquire(request({ limits }));
    await clock.advance(LEASE_MS);
    expect((await now(core.acquire(request({ limits })))).value?.ok).toBe(true);
  });

  it("二重に返却しても枠は増えない", async () => {
    const { core } = await warmCore();
    const a = request({ limits });
    await core.acquire(a);
    core.release(a.leaseId);
    core.release(a.leaseId);
    expect((await now(core.acquire(request({ limits })))).value?.ok).toBe(true);
    expect((await now(core.acquire(request({ limits })))).settled).toBe(false);
  });

  it("知らないリースの返却（作り直し前のもの）は何もしない", async () => {
    const { core } = await warmCore();
    await core.acquire(request({ limits }));
    core.release("unknown");
    expect((await now(core.acquire(request({ limits })))).settled).toBe(false);
  });

  it("同じ leaseId の二重の取得は拒否し、元の枠を変えない", async () => {
    const { core } = await warmCore();
    const a = request({ limits: LOOSE });
    await core.acquire(a);
    await expect(core.acquire(a)).rejects.toThrow();
    const waiting = request({ limits });
    await now(core.acquire(waiting));
    await expect(core.acquire(waiting)).rejects.toThrow();
  });
});

describe("AccountLimitCore: 不正な値は通さない", () => {
  it.each(Object.keys(DEFAULT_ACCOUNT_LIMITS))("%s が正の数でなければ拒否する", async (key) => {
    const { core } = await warmCore();
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, undefined, "5"]) {
      const limits = { ...LOOSE, [key]: bad } as unknown as AccountLimits;
      await expect(core.acquire(request({ limits }))).rejects.toThrow();
    }
  });

  it.each(["team", "userKey", "leaseId"] as const)("%s が空なら拒否する", async (key) => {
    const { core } = await warmCore();
    await expect(core.acquire(request({ [key]: "" }))).rejects.toThrow();
  });
});

// ---- Worker 側の呼び出し ----

const USER_A = "a".repeat(64);
const USER_B = "b".repeat(64);
const MARGIN_MS = 5000; // 待ちの上限に足す、応答を待つ余裕

/** 名前ごとに AccountLimitCore を 1 つ持つ、擬似の Durable Object の名前空間。 */
function fakeNamespace(clock: ReturnType<typeof fakeClock>) {
  const cores = new Map<string, AccountLimitCore>();
  const calls: { name: string; method: "acquire" | "release"; arg: unknown }[] = [];
  return {
    calls,
    idFromName: (name: string) => name,
    get(name: string) {
      let core = cores.get(name);
      if (!core) {
        core = new AccountLimitCore(clock);
        cores.set(name, core);
      }
      const target = core;
      return {
        acquire(q: AccountLimitRequest): Promise<AcquireResult> {
          calls.push({ name, method: "acquire", arg: q });
          return target.acquire(q);
        },
        async release(leaseId: string): Promise<void> {
          calls.push({ name, method: "release", arg: leaseId });
          target.release(leaseId);
        },
      };
    },
  };
}

function stubNamespace(
  acquire: (q: AccountLimitRequest) => Promise<unknown>,
  release: (leaseId: string) => Promise<void> = async () => {},
) {
  const released: string[] = [];
  return {
    released,
    idFromName: (name: string) => name,
    get: () => ({
      acquire,
      release(leaseId: string) {
        released.push(leaseId);
        return release(leaseId);
      },
    }),
  };
}

async function client() {
  const clock = fakeClock();
  const namespace = fakeNamespace(clock);
  let seq = 0;
  const limiter = createAccountLimiter(namespace, { clock, newLeaseId: () => `lease-${++seq}` });
  const query = (over: Partial<Parameters<typeof limiter.acquire>[0]> = {}) => ({
    accountAlias: "prod-app",
    limits: { ...LOOSE, concurrency: 1 },
    team: "team-a",
    userKey: USER_A,
    ...over,
  });
  // コアは最初の呼び出しで作られるので、先に作ってバケットを満たす
  for (const name of ["prod-app", "dev-app"]) namespace.get(name);
  await clock.advance(60_000);
  return { clock, namespace, limiter, query };
}

describe("createAccountLimiter", () => {
  it("アカウントの別名の DO に、上限と身元と新しい leaseId を渡す", async () => {
    const { namespace, limiter, query } = await client();
    const q = query();
    expect(await limiter.acquire(q)).toEqual({ ok: true, leaseId: "lease-1" });
    expect(namespace.calls).toEqual([
      {
        name: "prod-app",
        method: "acquire",
        arg: { limits: q.limits, team: "team-a", userKey: USER_A, leaseId: "lease-1" },
      },
    ]);
  });

  it("leaseId は既定で呼び出しごとに違う乱数", async () => {
    const clock = fakeClock();
    const namespace = stubNamespace(async (q) => ({ ok: true, leaseId: q.leaseId }));
    const limiter = createAccountLimiter(namespace, { clock });
    const q = { accountAlias: "prod-app", limits: LOOSE, team: "t", userKey: USER_A };
    const a = await limiter.acquire(q);
    const b = await limiter.acquire(q);
    expect(a.ok && b.ok && a.leaseId !== b.leaseId).toBe(true);
    expect(clock.pendingTimers()).toBe(0);
  });

  it("別のアカウントには影響しない", async () => {
    const { limiter, query } = await client();
    await limiter.acquire(query());
    const same = await now(limiter.acquire(query({ userKey: USER_B })));
    const other = await now(limiter.acquire(query({ accountAlias: "dev-app" })));
    expect(same.settled).toBe(false);
    expect(other.value?.ok).toBe(true);
  });

  it("拒否はそのまま返す", async () => {
    const { clock, limiter, query } = await client();
    await limiter.acquire(query());
    const second = await now(limiter.acquire(query()));
    await clock.advance(LOOSE.queueWaitMs);
    expect(second.value).toEqual({ ok: false, retryAfterSeconds: 1 });
  });

  it("release は同じアカウントの枠を返し、二重に呼んでも枠は増えない", async () => {
    const { limiter, query } = await client();
    const first = await limiter.acquire(query());
    if (!first.ok) throw new Error("unexpected");
    await limiter.release("prod-app", first.leaseId);
    await limiter.release("prod-app", first.leaseId);
    expect((await now(limiter.acquire(query()))).value?.ok).toBe(true);
    expect((await now(limiter.acquire(query()))).settled).toBe(false);
  });

  it("release が DO に届かなければ例外にする", async () => {
    const namespace = stubNamespace(
      async () => ({}),
      async () => {
        throw new Error("boom");
      },
    );
    const limiter = createAccountLimiter(namespace);
    await expect(limiter.release("prod-app", "x")).rejects.toBeInstanceOf(AccountLimiterError);
  });
});

describe("createAccountLimiter: 使えないときは通さない", () => {
  const q = { accountAlias: "prod-app", limits: LOOSE, team: "t", userKey: USER_A };

  it("名前空間が無ければ例外", async () => {
    const limiter = createAccountLimiter(undefined as never);
    await expect(limiter.acquire(q)).rejects.toBeInstanceOf(AccountLimiterError);
    await expect(limiter.release("prod-app", "x")).rejects.toBeInstanceOf(AccountLimiterError);
  });

  it("DO の呼び出しが失敗したら例外にし、枠の返却を試みる。元の内容は出さない", async () => {
    const namespace = stubNamespace(async () => {
      throw new Error("secret detail");
    });
    const limiter = createAccountLimiter(namespace, { newLeaseId: () => "lease-x" });
    const error = await limiter.acquire(q).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountLimiterError);
    expect(String(error)).not.toContain("secret detail");
    expect((error as Error).cause).toBeUndefined();
    await flush();
    expect(namespace.released).toEqual(["lease-x"]);
  });

  it.each([
    ["応答なし", undefined],
    ["ok が無い", {}],
    ["ok が文字列", { ok: "true", leaseId: "lease-x" }],
    ["leaseId が無い", { ok: true }],
    ["leaseId が違う", { ok: true, leaseId: "other" }],
    ["待ち秒が無い", { ok: false }],
    ["待ち秒が 0", { ok: false, retryAfterSeconds: 0 }],
    ["待ち秒が小数", { ok: false, retryAfterSeconds: 1.5 }],
  ])("形の違う応答（%s）は例外", async (_name, response) => {
    const namespace = stubNamespace(async () => response);
    const limiter = createAccountLimiter(namespace, { newLeaseId: () => "lease-x" });
    await expect(limiter.acquire(q)).rejects.toBeInstanceOf(AccountLimiterError);
  });

  it("DO が応答しなければ、待ちの上限と余裕の後に例外にして返却を試みる", async () => {
    const clock = fakeClock();
    const namespace = stubNamespace(() => new Promise(() => {}));
    const limiter = createAccountLimiter(namespace, { clock, newLeaseId: () => "lease-x" });
    const state = await now(limiter.acquire(q));
    await clock.advance(q.limits.queueWaitMs + MARGIN_MS - 1);
    expect(state.settled).toBe(false);
    await clock.advance(1);
    expect(state.error).toBeInstanceOf(AccountLimiterError);
    expect(namespace.released).toEqual(["lease-x"]);
    expect(clock.pendingTimers()).toBe(0);
  });

  it.each(["", "user@example.com", "A".repeat(64), "a".repeat(63)])(
    "userKey が SHA-256 の形でなければ DO を呼ばない（%s）",
    async (userKey) => {
      const { namespace, limiter, query } = await client();
      await expect(limiter.acquire(query({ userKey }))).rejects.toBeInstanceOf(AccountLimiterError);
      expect(namespace.calls).toEqual([]);
    },
  );
});

describe("createAccountLimiter: 要求が切れたとき", () => {
  it("待ちの途中で切れたら、待ちも枠も残らない", async () => {
    const { clock, namespace, limiter, query } = await client();
    const first = await limiter.acquire(query());
    if (!first.ok) throw new Error("unexpected");
    const controller = new AbortController();
    const waiting = await now(limiter.acquire(query(), controller.signal));
    controller.abort();
    await flush();
    expect(waiting.error).toBeInstanceOf(AccountLimiterError);
    expect(namespace.calls.at(-1)).toEqual({
      name: "prod-app",
      method: "release",
      arg: "lease-2",
    });
    expect(clock.pendingTimers()).toBe(0);
    await limiter.release("prod-app", first.leaseId);
    expect((await now(limiter.acquire(query()))).value?.ok).toBe(true);
  });

  it("DO が枠を渡した後、受け取る前に切れたら返す", async () => {
    const controller = new AbortController();
    const namespace = stubNamespace((q) => {
      controller.abort();
      return Promise.resolve({ ok: true, leaseId: q.leaseId });
    });
    const limiter = createAccountLimiter(namespace, { newLeaseId: () => "lease-x" });
    const q = { accountAlias: "prod-app", limits: LOOSE, team: "t", userKey: USER_A };
    await expect(limiter.acquire(q, controller.signal)).rejects.toBeInstanceOf(AccountLimiterError);
    expect(namespace.released).toContain("lease-x");
  });

  it("切れた後の返却が失敗しても、例外の種類は変わらない", async () => {
    const controller = new AbortController();
    const namespace = stubNamespace(
      () => new Promise(() => {}),
      async () => {
        throw new Error("boom");
      },
    );
    const limiter = createAccountLimiter(namespace);
    const q = { accountAlias: "prod-app", limits: LOOSE, team: "t", userKey: USER_A };
    const state = await now(limiter.acquire(q, controller.signal));
    controller.abort();
    await flush();
    expect(state.error).toBeInstanceOf(AccountLimiterError);
  });

  it("はじめから切れている要求は DO を呼ばない", async () => {
    const { namespace, limiter, query } = await client();
    await expect(limiter.acquire(query(), AbortSignal.abort())).rejects.toBeInstanceOf(
      AccountLimiterError,
    );
    expect(namespace.calls).toEqual([]);
  });
});

describe("limiterUserKey", () => {
  it("email の SHA-256 を 16 進で返す", async () => {
    expect(await limiterUserKey("user@example.com")).toBe(
      "b4c9a289323b21a01c3e940f150eb9b8c542587f1abfd8f0e1cc1ffc5e475514",
    );
  });
});

/** 型の確認用: 本物の Durable Object の形。 */
interface LimitObject extends Rpc.DurableObjectBranded {
  acquire(q: AccountLimitRequest): Promise<AcquireResult>;
  release(leaseId: string): void;
}

describe("createAccountLimiter の型", () => {
  it("本物の Durable Object の名前空間をそのまま渡せる（tsc で確かめる）", () => {
    const wire = (namespace: DurableObjectNamespace<LimitObject>) =>
      createAccountLimiter(namespace);
    expect(wire).toBeTypeOf("function");
  });
});
