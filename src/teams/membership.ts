// チームの所属の確かめ直し。判定の中身は Durable Object の中で使い、呼ぶ側の関数は Worker の本体で使う。
// Access のポリシーの email の一覧を正本とし、確かめられないときは必ず拒否する。
import {
  MEMBERSHIP_API_TIMEOUT_SECONDS,
  MEMBERSHIP_REFRESH_SECONDS,
  MEMBERSHIP_RETRY_SECONDS,
  MEMBERSHIP_STALE_SECONDS,
} from "./constants";
import type { MembershipChecker, MembershipQuery, MembershipResult, TeamAccess } from "./types";

/** Durable Object の保存領域のうち、使う分。 */
export interface MembershipStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
}

export interface MembershipDeps {
  storage: MembershipStorage;
  /** Access のポリシーを読むだけの API トークン。無ければ全員を拒否する */
  token: string | undefined;
  fetch?: typeof fetch;
  /** 現在時刻（epoch ミリ秒） */
  now?: () => number;
}

interface Saved {
  version: 1;
  /** 参照元と設定版。どれかが違えば、保存値は使わない */
  source: string;
  attemptedAt: number;
  /** 直近の試行の結果。invalid_shape は、ポリシーに許さない形があった */
  outcome: "ok" | "failed" | "invalid_shape";
  success: { emails: string[]; at: number } | null;
}

type PolicyRead =
  | { kind: "ok"; emails: string[] }
  | { kind: "invalid_shape" }
  | { kind: "failed" }
  | { kind: "denied" }; // 前回の一覧を使わない失敗。トークンに権限が無いか、ポリシーが無い（消された）

const STORAGE_KEY = "membership";

const sourceOf = ({ access: a, configVersion }: MembershipQuery): string =>
  JSON.stringify([a.accountId, a.appId, a.aud, a.policyId, configVersion]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isSaved(v: unknown): v is Saved {
  return isRecord(v) && v.version === 1 && typeof v.source === "string";
}

const elapsed = (now: number, since: number, seconds: number): boolean =>
  now - since > seconds * 1000;

/** {"email":{"email":"..."}} だけを認め、小文字の email を返す。それ以外は null。 */
function emailOfRule(rule: unknown): string | null {
  if (!isRecord(rule) || Object.keys(rule).join() !== "email") return null;
  const inner = rule.email;
  if (!isRecord(inner) || Object.keys(inner).join() !== "email") return null;
  const email = inner.email;
  return typeof email === "string" && email !== "" ? email.toLowerCase() : null;
}

const isAbsentOrEmpty = (v: unknown): boolean =>
  v === undefined || v === null || (Array.isArray(v) && v.length === 0);

function readRules(policy: Record<string, unknown>): PolicyRead {
  const { decision, include, exclude, require } = policy;
  if (decision !== "allow" || !isAbsentOrEmpty(exclude) || !isAbsentOrEmpty(require))
    return { kind: "invalid_shape" };
  if (!Array.isArray(include) || include.length === 0) return { kind: "invalid_shape" };
  const emails: string[] = [];
  for (const rule of include) {
    const email = emailOfRule(rule);
    if (email === null) return { kind: "invalid_shape" };
    emails.push(email);
  }
  return { kind: "ok", emails };
}

/**
 * 判定の中身。1 チームにつき 1 つ作る。公開するのは check だけで、一覧を外から書き込む口は持たない。
 * 一覧は API から読んだ値だけを使う。
 */
export class MembershipCore implements MembershipChecker {
  readonly #deps: MembershipDeps;
  #saved: Saved | undefined;
  #loading: Promise<void> | undefined;
  #running: { source: string; result: Promise<Saved> } | undefined;
  #generation = 0;

  constructor(deps: MembershipDeps) {
    this.#deps = deps;
  }

  async check(query: MembershipQuery): Promise<MembershipResult> {
    const { token } = this.#deps;
    if (!token) return "unavailable";
    try {
      await this.#load();
      const source = sourceOf(query);
      if (this.#saved?.source !== source) this.#saved = undefined;
      let saved = this.#saved;
      if (!saved || this.#isDue(saved)) {
        saved = await this.#refresh(source, query.access, token, saved);
      }
      return this.#judge(saved, query.email);
    } catch {
      return "unavailable";
    }
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #load(): Promise<void> {
    this.#loading ??= this.#deps.storage.get(STORAGE_KEY).then(
      (value) => {
        if (isSaved(value)) this.#saved = value;
      },
      (error) => {
        this.#loading = undefined;
        throw error;
      },
    );
    return this.#loading;
  }

  #isDue(saved: Saved): boolean {
    const interval =
      saved.outcome === "failed" ? MEMBERSHIP_RETRY_SECONDS : MEMBERSHIP_REFRESH_SECONDS;
    return elapsed(this.#now(), saved.attemptedAt, interval);
  }

  #judge(saved: Saved, email: string): MembershipResult {
    if (saved.outcome === "invalid_shape") return "misconfigured";
    const { success } = saved;
    if (!success || elapsed(this.#now(), success.at, MEMBERSHIP_STALE_SECONDS))
      return "unavailable";
    return success.emails.includes(email.toLowerCase()) ? "member" : "not_member";
  }

  /** 読み直す。同じ参照元への同時の問い合わせは、1 回の読み取りにまとめる。 */
  #refresh(
    source: string,
    access: TeamAccess,
    token: string,
    previous: Saved | undefined,
  ): Promise<Saved> {
    if (this.#running?.source === source) return this.#running.result;

    // 途中で参照元が変わると、新しい読み直しが始まる。古いほうは、置き換えられた側になる
    const generation = ++this.#generation;
    const isLatest = () => generation === this.#generation;
    const result = this.#readAndSave(source, access, token, previous, isLatest).finally(() => {
      if (isLatest()) this.#running = undefined;
    });
    this.#running = { source, result };
    return result;
  }

  async #readAndSave(
    source: string,
    access: TeamAccess,
    token: string,
    previous: Saved | undefined,
    isLatest: () => boolean,
  ): Promise<Saved> {
    // 参照元が変わったときは、読み直す前に古い保存値を消す
    if (!previous) await this.#deps.storage.delete(STORAGE_KEY);
    const at = this.#now();
    const read = await this.#readPolicy(access, token);
    // 置き換えられた読み直しでは、失敗しても前回の値（消した値）を使わない
    const kept = read.kind === "failed" && isLatest() ? (previous?.success ?? null) : null;
    const next: Saved = {
      version: 1,
      source,
      attemptedAt: at,
      outcome: read.kind === "denied" ? "failed" : read.kind,
      success: read.kind === "ok" ? { emails: read.emails, at } : kept,
    };
    if (isLatest()) {
      this.#saved = next;
      await this.#deps.storage.put(STORAGE_KEY, next);
    }
    return next;
  }

  /** ポリシーを読む。本文の受信まで含めて、待つ時間に上限を置く。 */
  async #readPolicy(access: TeamAccess, token: string): Promise<PolicyRead> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<PolicyRead>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({ kind: "failed" });
      }, MEMBERSHIP_API_TIMEOUT_SECONDS * 1000);
    });
    try {
      return await Promise.race([this.#request(access, token, controller.signal), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #request(access: TeamAccess, token: string, signal: AbortSignal): Promise<PolicyRead> {
    const url =
      "https://api.cloudflare.com/client/v4/accounts/" +
      `${encodeURIComponent(access.accountId)}/access/policies/` +
      encodeURIComponent(access.policyId);
    // Workers の fetch は、ほかのオブジェクトのメソッドとして呼ぶと失敗する
    const send = this.#deps.fetch ?? fetch;
    try {
      // 未確認: 読み取りだけの権限のトークンで、再利用ポリシーを 1 件読めることに頼っている
      const response = await send(url, {
        method: "GET",
        headers: { authorization: `Bearer ${token}` },
        redirect: "manual",
        signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const denied = [401, 403, 404].includes(response.status);
        return { kind: denied ? "denied" : "failed" };
      }
      const body: unknown = await response.json();
      if (!isRecord(body) || body.success !== true) return { kind: "failed" };
      const { result } = body;
      if (!isRecord(result) || result.id !== access.policyId) return { kind: "failed" };
      // 未確認: 応答の decision・include・exclude・require が、この形で返ることに頼っている
      return readRules(result);
    } catch {
      return { kind: "failed" };
    }
  }
}

/** 所属を持つ Durable Object の名前空間のうち、使う分。本物の型をそのまま渡せる。 */
export interface MembershipNamespace {
  getByName(name: string): { check(query: MembershipQuery): Promise<MembershipResult> };
}

const RESULTS: ReadonlySet<unknown> = new Set<MembershipResult>([
  "member",
  "not_member",
  "unavailable",
  "misconfigured",
]);

/** チーム ID を名前にした Durable Object に問う。届かないときは unavailable。 */
export function createMembershipChecker(
  namespace: MembershipNamespace | undefined,
): MembershipChecker {
  return {
    async check(query) {
      try {
        if (!namespace) return "unavailable";
        const result = await namespace.getByName(query.team).check(query);
        return RESULTS.has(result) ? result : "unavailable";
      } catch {
        return "unavailable";
      }
    },
  };
}
