// チーム方式の流量制御。アカウントの別名ごとに 1 つの Durable Object が AccountLimitCore を持ち、
// Worker 側は createAccountLimiter が返す口で呼ぶ。判断できないときは通さない。
import { DEFAULT_ACCOUNT_LIMITS, LEASE_SECONDS } from "./constants";
import type { AccountLimiter, AccountLimits, AcquireResult } from "./types";

/** 流量制御を使えない。呼ぶ側は 503 にする。元の失敗の内容は持たない。 */
export class AccountLimiterError extends Error {
  constructor() {
    super("flow control is unavailable");
    this.name = "AccountLimiterError";
  }
}

export interface LimiterClock {
  now(): number;
  /** ms 後に fn を呼ぶ。戻り値は取り消し。 */
  setTimer(fn: () => void, ms: number): () => void;
}

const systemClock: LimiterClock = {
  now: () => Date.now(),
  setTimer(fn, ms) {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
};

/** DO の acquire に渡すもの。leaseId は呼ぶ側が決め、待ちの取り消しにも使う。 */
export interface AccountLimitRequest {
  limits: AccountLimits;
  team: string;
  userKey: string;
  leaseId: string;
}

interface Lease {
  team: string;
  userKey: string;
  expiresAt: number;
}

interface Waiter {
  request: AccountLimitRequest;
  deadline: number;
  resolve(result: AcquireResult): void;
}

const TOKEN_EPSILON = 1e-9; // 補充の端数の誤差

function assertRequest(q: AccountLimitRequest): void {
  for (const key of Object.keys(DEFAULT_ACCOUNT_LIMITS) as (keyof AccountLimits)[]) {
    const value = q.limits[key];
    if (!Number.isSafeInteger(value) || value <= 0) throw new AccountLimiterError();
  }
  for (const value of [q.team, q.userKey, q.leaseId]) {
    if (typeof value !== "string" || value === "") throw new AccountLimiterError();
  }
}

/**
 * 1 アカウント分の流量制御。状態はメモリだけに持ち、バケットは空から始める。
 * 枠は期限つきのリースで、返し忘れても期限で戻る。
 */
// 未確認: DO が退避されない間はメモリの状態が残り、待ちの間もタイマーと時刻が進むことに頼る
export class AccountLimitCore {
  private readonly clock: LimiterClock;
  private readonly leases = new Map<string, Lease>();
  private queue: Waiter[] = [];
  private limits: AccountLimits = { ...DEFAULT_ACCOUNT_LIMITS }; // 最後に届いた要求の値を使う
  private tokens = 0;
  private refilledAt: number;
  private cancelTimer: (() => void) | undefined;

  constructor(clock: LimiterClock = systemClock) {
    this.clock = clock;
    this.refilledAt = clock.now();
  }

  async acquire(q: AccountLimitRequest): Promise<AcquireResult> {
    assertRequest(q);
    if (this.leases.has(q.leaseId) || this.queue.some((w) => w.request.leaseId === q.leaseId)) {
      throw new AccountLimiterError();
    }
    this.limits = q.limits;
    // 先に待っている要求へ渡してから、この要求を見る（追い越しを防ぐ）
    this.pump();
    if (this.canAdmit(q)) {
      this.admit(q);
      this.schedule();
      return { ok: true, leaseId: q.leaseId };
    }
    if (this.queue.length >= q.limits.queueMax) {
      this.schedule();
      return this.rejection();
    }
    return new Promise((resolve) => {
      const deadline = this.clock.now() + q.limits.queueWaitMs;
      this.queue.push({ request: q, deadline, resolve });
      this.schedule();
    });
  }

  /** 枠を返す。待っている leaseId なら待ちを取り消す。知らない leaseId は何もしない。 */
  release(leaseId: string): void {
    const waiter = this.queue.find((w) => w.request.leaseId === leaseId);
    if (waiter) {
      this.queue = this.queue.filter((w) => w !== waiter);
      waiter.resolve(this.rejection());
    } else if (!this.leases.delete(leaseId)) {
      return;
    }
    this.pump();
    this.schedule();
  }

  private pump(): void {
    const now = this.clock.now();
    for (const [id, lease] of this.leases) {
      if (lease.expiresAt <= now) this.leases.delete(id);
    }
    const elapsed = Math.max(0, now - this.refilledAt);
    this.tokens = Math.min(
      this.limits.burst,
      this.tokens + (elapsed * this.limits.ratePerSecond) / 1000,
    );
    this.refilledAt = now;

    // タイマーが遅れても期限切れの要求を通さないよう、受け入れる前に除く
    for (const waiter of this.queue.filter((w) => w.deadline <= now)) {
      this.queue = this.queue.filter((w) => w !== waiter);
      waiter.resolve(this.rejection());
    }
    for (const waiter of [...this.queue]) {
      // チーム・利用者の上限で止まる要求は飛ばし、ほかの要求を止めない
      if (!this.canAdmit(waiter.request)) continue;
      this.queue = this.queue.filter((w) => w !== waiter);
      this.admit(waiter.request);
      waiter.resolve({ ok: true, leaseId: waiter.request.leaseId });
    }
  }

  private canAdmit(q: AccountLimitRequest): boolean {
    if (this.tokens < 1 - TOKEN_EPSILON) return false;
    if (this.leases.size >= this.limits.concurrency) return false;
    let team = 0;
    let user = 0;
    for (const lease of this.leases.values()) {
      if (lease.team === q.team) team++;
      if (lease.userKey === q.userKey) user++;
    }
    return team < this.limits.perTeamConcurrency && user < this.limits.perUserConcurrency;
  }

  private admit(q: AccountLimitRequest): void {
    this.tokens -= 1;
    const expiresAt = this.clock.now() + LEASE_SECONDS * 1000;
    this.leases.set(q.leaseId, { team: q.team, userKey: q.userKey, expiresAt });
  }

  private rejection(): AcquireResult {
    const seconds = Math.ceil((this.queue.length + 1 - this.tokens) / this.limits.ratePerSecond);
    return { ok: false, retryAfterSeconds: Math.max(1, seconds) };
  }

  /** 次に状況が変わる時刻（待ちの期限・トークンの補充・リースの期限）にタイマーを 1 つ置く。 */
  private schedule(): void {
    this.cancelTimer?.();
    this.cancelTimer = undefined;
    if (this.queue.length === 0) return;
    const now = this.clock.now();
    const times = this.queue.map((w) => w.deadline);
    if (this.tokens < 1 - TOKEN_EPSILON) {
      const wait = ((1 - TOKEN_EPSILON - this.tokens) * 1000) / this.limits.ratePerSecond;
      times.push(now + Math.max(1, Math.ceil(wait)));
    }
    for (const lease of this.leases.values()) times.push(lease.expiresAt);
    this.cancelTimer = this.clock.setTimer(
      () => {
        this.pump();
        this.schedule();
      },
      Math.max(1, Math.min(...times) - now),
    );
  }
}

// ---- Worker 側の呼び出し ----

/** AccountLimitCore を持つ Durable Object の口。クラスは別のファイルが作る。 */
export interface AccountLimitStub {
  acquire(q: AccountLimitRequest): Promise<unknown>;
  release(leaseId: string): Promise<unknown>;
}
export interface AccountLimitNamespace<Id> {
  idFromName(name: string): Id;
  get(id: Id): AccountLimitStub;
}

/** signal を渡すと、要求が切れたときに待ちと枠を返す。AccountLimiter としても渡せる。 */
export interface AbortableAccountLimiter extends AccountLimiter {
  acquire(
    q: Parameters<AccountLimiter["acquire"]>[0],
    signal?: AbortSignal,
  ): Promise<AcquireResult>;
}

const RESPONSE_MARGIN_MS = 5000; // 待ちの上限に足す、DO の応答を待つ余裕
const USER_KEY = /^[0-9a-f]{64}$/;

/** 利用者の上限を数える鍵。DO に email の平文を渡さないために使う。 */
export async function limiterUserKey(email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** 応答が無いまま時間が過ぎるか、要求が切れたら、失敗にする。 */
function waitForResponse(
  pending: Promise<unknown>,
  ms: number,
  clock: LimiterClock,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      cancelTimer();
      signal?.removeEventListener("abort", fail);
    };
    const fail = () => {
      stop();
      reject(new AccountLimiterError());
    };
    const cancelTimer = clock.setTimer(fail, ms);
    signal?.addEventListener("abort", fail);
    pending.then((value) => {
      stop();
      resolve(value);
    }, fail);
    if (signal?.aborted) fail();
  });
}

function parseResult(value: unknown, leaseId: string): AcquireResult {
  const result = (value ?? {}) as Record<string, unknown>;
  if (result.ok === true && result.leaseId === leaseId) return { ok: true, leaseId };
  const seconds = result.retryAfterSeconds;
  if (result.ok === false && typeof seconds === "number") {
    if (Number.isSafeInteger(seconds) && seconds >= 1) {
      return { ok: false, retryAfterSeconds: seconds };
    }
  }
  throw new AccountLimiterError();
}

export function createAccountLimiter<Id>(
  namespace: AccountLimitNamespace<Id>,
  opts: { newLeaseId?: () => string; clock?: LimiterClock } = {},
): AbortableAccountLimiter {
  const newLeaseId = opts.newLeaseId ?? (() => crypto.randomUUID());
  const clock = opts.clock ?? systemClock;
  const stubFor = (alias: string) => namespace.get(namespace.idFromName(alias));

  return {
    async acquire({ accountAlias, limits, team, userKey }, signal) {
      if (signal?.aborted || !USER_KEY.test(userKey)) throw new AccountLimiterError();
      const leaseId = newLeaseId();
      let stub: AccountLimitStub | undefined;
      try {
        stub = stubFor(accountAlias);
        const pending = stub.acquire({ limits, team, userKey, leaseId });
        const ms = limits.queueWaitMs + RESPONSE_MARGIN_MS;
        const result = parseResult(await waitForResponse(pending, ms, clock, signal), leaseId);
        if (signal?.aborted) throw new AccountLimiterError();
        return result;
      } catch {
        // 枠が渡っているかもしれないので返す。同じ stub を使い、acquire より後に届ける。
        // 未確認: 同じ stub からの呼び出しが送った順に DO へ届くことに頼る
        const discarded = stub?.release(leaseId).catch(() => {});
        // 切れた要求は返却の完了まで待つ。それ以外は 503 を遅らせない
        if (signal?.aborted) await discarded;
        throw new AccountLimiterError();
      }
    },

    async release(accountAlias, leaseId) {
      try {
        await stubFor(accountAlias).release(leaseId);
      } catch {
        throw new AccountLimiterError();
      }
    },
  };
}
