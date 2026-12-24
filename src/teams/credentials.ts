// 認証情報の連鎖: 中継ロール（1 段目）→ チーム用ロール（親）→ 用途で絞った子。
// 各段を isolate のメモリにだけ持ち、同じ鍵の取得をまとめ、失敗を分類する。呼ぶ側に渡すのは子だけ。
import { assumeRoleWithWebIdentity, StsError } from "../sts";
import {
  CACHE_MAX_ENTRIES,
  CHILD_DROP_SECONDS,
  CHILD_MAX_SECONDS,
  CHILD_MIN_SECONDS,
  CHILD_REFRESH_SECONDS,
  PARENT_MARGIN_SECONDS,
  PROFILE_DURATION_MAX_SECONDS,
  PROFILE_DURATION_MIN_SECONDS,
  READONLY_CHILD_POLICY,
  RELAY_DROP_SECONDS,
  RELAY_REFRESH_SECONDS,
  RETRY_INITIAL_SECONDS,
  RETRY_MAX_SECONDS,
  SESSION_SECONDS,
  SHARED_FETCH_WAIT_SECONDS,
} from "./constants";
import {
  assumeTeamRole,
  getScopedCredentials,
  SOURCE_IDENTITY_MISMATCH,
  type TeamChildCredentials,
  type TeamParentCredentials,
} from "./sts";
import type {
  ChainFailure,
  ChildCredentials,
  CredentialChain,
  CredentialRequest,
  OidcTokenSource,
  RelayCredentials,
  RelayKind,
  WaitUntil,
} from "./types";

/** getToken と STS の、呼び出し 1 回の上限。過ぎたら一時的な失敗にする。 */
export const CALL_TIMEOUT_SECONDS = 10;
/** 共有中の取得がこれより古ければ、始めた要求が途中で消えたとみなして取り直す。 */
export const SHARED_FETCH_ABANDON_SECONDS = 30;

type FailureStage = ChainFailure["stage"];
type FailureStatus = ChainFailure["status"];

/** 連鎖の失敗。message はエラーコードだけで、AWS の文面や元の例外は持たない。 */
export class ChainError extends Error {
  readonly failure: ChainFailure;

  constructor(failure: ChainFailure) {
    super(failure.code);
    this.name = "ChainError";
    this.failure = failure;
  }
}

const FAILURE_CODES = {
  403: "forbidden",
  500: "server_misconfigured",
  502: "upstream_auth_failed",
  503: "temporarily_unavailable",
} as const;

function chainError(stage: FailureStage, status: FailureStatus, awsCode?: string): ChainError {
  return new ChainError({
    stage,
    status,
    code: FAILURE_CODES[status],
    ...(awsCode !== undefined && { awsCode }),
  } as ChainFailure);
}

const isTemporary = (e: unknown): boolean => e instanceof ChainError && e.failure.status === 503;

// ---- 失敗の分類 ----

const EXPIRED_CODES = ["ExpiredToken", "ExpiredTokenException"];
const REGION_CODES = ["RegionDisabled", "RegionDisabledException"];
type StsStage = Exclude<FailureStage, "token">;

const statusTable = (rows: [FailureStatus, string[]][]): Map<string, FailureStatus> =>
  new Map(rows.flatMap(([status, codes]) => codes.map((code) => [code, status] as const)));

/** 段ごとの AWS のコード → 返す状態。載っていないコードは 503。 */
const STATUS_BY_CODE: Record<StsStage, Map<string, FailureStatus>> = {
  relay: statusTable([
    [500, ["AccessDenied", "ValidationError", ...REGION_CODES]],
    [502, ["InvalidIdentityToken", "IDPRejectedClaim", ...EXPIRED_CODES]],
  ]),
  parent: statusTable([
    [403, ["AccessDenied"]],
    [500, ["ValidationError", "PackedPolicyTooLarge", ...REGION_CODES]],
  ]),
  child: statusTable([
    [
      500,
      [
        "AccessDenied",
        "InsufficientSessionLifetime",
        "InvalidSubjectCredentials",
        "MalformedPolicyDocument",
        "PackedPolicyTooLarge",
        "ValidationError",
        SOURCE_IDENTITY_MISMATCH,
        ...REGION_CODES,
      ],
    ],
  ]),
};

/** 5xx と 3xx は、本文に拒否のコードがあっても一時的な失敗として扱う。 */
const isUnreliable = (status: number): boolean => status >= 500 || (status >= 300 && status < 400);

function classify(stage: StsStage, e: unknown): { error: ChainError; expired: boolean } {
  const awsCode = e instanceof StsError ? e.code : undefined;
  if (awsCode === undefined || (e instanceof StsError && isUnreliable(e.status))) {
    return { error: chainError(stage, 503, awsCode), expired: false };
  }
  return {
    error: chainError(stage, STATUS_BY_CODE[stage].get(awsCode) ?? 503, awsCode),
    expired: stage !== "relay" && EXPIRED_CODES.includes(awsCode),
  };
}

// ---- 時間切れ ----

/** run を待つ。時間が過ぎたら中断の合図を送り、結果を捨てて onTimeout の例外を投げる。 */
async function withTimeout<T>(
  seconds: number,
  onTimeout: () => Error,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(onTimeout());
      controller.abort();
    }, seconds * 1000);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// ---- 1 つの段のキャッシュ ----

/** 作った元。上の段を失敗で捨てるとき、これで下の段を選ぶ。 */
interface Lineage {
  relayKey: string;
  parentKey?: string;
}

/** 認証情報と、失敗で捨てられたかどうか。 */
interface Held<C> {
  readonly credentials: C;
  readonly lineage: Lineage;
  dropped: boolean;
}

/** 進行中の取得。 */
interface Flight<C> {
  readonly lineage: Lineage;
  readonly startedAt: number;
  /** 捨てられうる材料（上の段の認証情報かトークン）をもう使っているか */
  committed: boolean;
  result?: Promise<Held<C>>;
}

interface Backoff {
  readonly retryAt: number;
  readonly delaySeconds: number;
  readonly failure: ChainFailure;
}

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key); // 入れ直して、いちばん新しい位置に置く
  map.set(key, value);
  while (map.size > CACHE_MAX_ENTRIES) map.delete(map.keys().next().value as string);
}

class StageCache<C extends { expiration: Date }> {
  readonly #stage: StsStage;
  readonly #now: () => number;
  readonly #held = new Map<string, Held<C>>();
  readonly #flights = new Map<string, Flight<C>>();
  readonly #backoffs = new Map<string, Backoff>();

  constructor(stage: StsStage, now: () => number) {
    this.#stage = stage;
    this.#now = now;
  }

  get(key: string): Held<C> | undefined {
    return this.#held.get(key);
  }

  remainingSeconds(held: Held<C>): number {
    return (held.credentials.expiration.getTime() - this.#now()) / 1000;
  }

  /** 一時的な失敗のときだけ使う旧い値。残りが足りなければ捨てる。 */
  stale(key: string, dropSeconds: number): Held<C> | undefined {
    const held = this.#held.get(key);
    if (!held || this.remainingSeconds(held) > dropSeconds) return held;
    this.#held.delete(key);
    return undefined;
  }

  /** 一時的な失敗の直後なら、AWS を呼ばずに同じ失敗を返す。 */
  assertNotBackingOff(key: string): void {
    const backoff = this.#backoffs.get(key);
    if (backoff && this.#now() < backoff.retryAt) throw new ChainError(backoff.failure);
  }

  /** 次に試すまでの間隔を置く。同時に失敗した分では延ばさない。 */
  backOff(key: string, failure: ChainFailure): void {
    const previous = this.#backoffs.get(key);
    const now = this.#now();
    if (previous && now < previous.retryAt) return;
    const delaySeconds = previous
      ? Math.min(previous.delaySeconds * 2, RETRY_MAX_SECONDS)
      : RETRY_INITIAL_SECONDS;
    setBounded(this.#backoffs, key, { retryAt: now + delaySeconds * 1000, delaySeconds, failure });
  }

  succeeded(key: string): void {
    this.#backoffs.delete(key);
  }

  /**
   * 取得を 1 回にまとめる。進行中なら結果を待ち、無ければ始める。
   * 途中で鍵が捨てられた取得の結果は、待っていた要求には返すが、保存しない。
   */
  async fetchShared(
    key: string,
    lineage: Lineage,
    ctx: WaitUntil,
    run: (flight: Flight<C>) => Promise<C>,
  ): Promise<Held<C>> {
    const running = this.#flights.get(key);
    if (running?.result && !this.#isAbandoned(running)) {
      const { result } = running;
      // 未確認: 別の要求が始めた取得の結果を、この要求から待てると想定している。
      return withTimeout(
        SHARED_FETCH_WAIT_SECONDS,
        () => chainError(this.#stage, 503),
        () => result,
      );
    }
    this.assertNotBackingOff(key);
    const flight: Flight<C> = { lineage, startedAt: this.#now(), committed: false };
    this.#flights.set(key, flight);
    flight.result = this.#complete(key, flight, run);
    // 始めた要求が終わっても、待っている要求のために取得を続ける。
    ctx.waitUntil(flight.result.catch(() => {}));
    return flight.result;
  }

  /** 上の段の認証情報を使い始める。すでに捨てられたものなら、結果を保存しない。 */
  commit(key: string, flight: Flight<C>, upstream?: Held<unknown>): void {
    flight.committed = true;
    if (upstream?.dropped) this.#detach(key, flight);
  }

  /** 失敗で捨てる。材料をもう使っている進行中の取得も切り離し、後の要求に取り直させる。 */
  discard(matches: (lineage: Lineage) => boolean): void {
    for (const [key, held] of this.#held) {
      if (!matches(held.lineage)) continue;
      held.dropped = true;
      this.#held.delete(key);
    }
    for (const [key, flight] of this.#flights) {
      if (flight.committed && matches(flight.lineage)) this.#detach(key, flight);
    }
  }

  #isAbandoned(flight: Flight<C>): boolean {
    return this.#now() - flight.startedAt >= SHARED_FETCH_ABANDON_SECONDS * 1000;
  }

  #isCurrent(key: string, flight: Flight<C>): boolean {
    return this.#flights.get(key) === flight;
  }

  #detach(key: string, flight: Flight<C>): void {
    if (this.#isCurrent(key, flight)) this.#flights.delete(key);
  }

  async #complete(
    key: string,
    flight: Flight<C>,
    run: (flight: Flight<C>) => Promise<C>,
  ): Promise<Held<C>> {
    try {
      const credentials = await run(flight);
      const current = this.#isCurrent(key, flight);
      const held: Held<C> = { credentials, lineage: flight.lineage, dropped: !current };
      if (current) {
        setBounded(this.#held, key, held);
        this.succeeded(key);
      }
      return held;
    } finally {
      this.#detach(key, flight);
    }
  }
}

// ---- 連鎖 ----

export interface CredentialChainDeps {
  /** 種類ごとのトークンの出どころ。無い種類は 500 で拒否する */
  tokens: Partial<Record<RelayKind, OidcTokenSource>>;
  /** isolate ごとの乱数（12 桁の 16 進）。利用者の値を入れない */
  isolateId: string;
  region: string;
  /** 既定は https://sts.<region>.amazonaws.com/。E2E で擬似 STS を指すときに上書きする */
  endpoint?: string;
  fetch?: typeof fetch;
  /** 現在時刻（epoch ミリ秒） */
  now?: () => number;
  /** 2 段目を呼ぶたびに作る 32 桁の 16 進 */
  newIssueId?: () => string;
}

// 未確認: 1 段目と親を使い回す回数で、STS と oidc_tokens の枠が足りることに頼っている
/** 要求 1 件分の値と鍵。鍵は、値に区切りの文字があっても混ざらないように配列の JSON にする。 */
interface Job {
  req: CredentialRequest;
  ctx: WaitUntil;
  kind: RelayKind;
  relayKey: string;
  parentKey: string;
  childKey: string;
}

interface UsableParent {
  held: Held<TeamParentCredentials>;
  /** 足りることを確かめた時点の残り */
  remainingSeconds: number;
}

async function hashedUser(email: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
  return [...new Uint8Array(digest).subarray(0, 8)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

class Chain implements CredentialChain {
  readonly #deps: CredentialChainDeps;
  readonly #relays: StageCache<RelayCredentials>;
  readonly #parents: StageCache<TeamParentCredentials>;
  readonly #children: StageCache<TeamChildCredentials>;

  constructor(deps: CredentialChainDeps) {
    this.#deps = deps;
    const now = deps.now ?? Date.now;
    this.#relays = new StageCache("relay", now);
    this.#parents = new StageCache("parent", now);
    this.#children = new StageCache("child", now);
  }

  async getChild(req: CredentialRequest, ctx: WaitUntil): Promise<ChildCredentials> {
    const { email, team, target } = req;
    const { profile, roleArn, accountAlias } = target;
    // 未確認: 実物の同時の要求でも、この鍵で利用者・チーム・アカウント・用途が混ざらないこと
    const job: Job = {
      req,
      ctx,
      kind: profile.roleKind,
      relayKey: JSON.stringify([accountAlias, profile.roleKind]),
      parentKey: JSON.stringify([email, team, roleArn]),
      childKey: JSON.stringify([email, team, roleArn, profile.name]),
    };
    return profile.roleKind === "readonly"
      ? this.#readonlyChild(job)
      : this.#poweruserChild(job, profile.policy, profile.durationSeconds);
  }

  async #readonlyChild(job: Job): Promise<TeamChildCredentials> {
    const key = job.childKey;
    const cached = this.#children.get(key);
    if (cached && this.#children.remainingSeconds(cached) > CHILD_REFRESH_SECONDS) {
      return cached.credentials;
    }
    const { relayKey, parentKey } = job;
    try {
      const fresh = await this.#children.fetchShared(
        key,
        { relayKey, parentKey },
        job.ctx,
        async (flight) => {
          const parent = await this.#parent(job, CHILD_MIN_SECONDS + PARENT_MARGIN_SECONDS);
          this.#children.commit(key, flight, parent.held);
          const durationSeconds = Math.min(
            CHILD_MAX_SECONDS,
            Math.floor(parent.remainingSeconds - PARENT_MARGIN_SECONDS),
          );
          return this.#issueChild(job, parent.held, READONLY_CHILD_POLICY, durationSeconds);
        },
      );
      return fresh.credentials;
    } catch (e) {
      const stale = isTemporary(e) ? this.#children.stale(key, CHILD_DROP_SECONDS) : undefined;
      if (stale) return stale.credentials;
      throw e;
    }
  }

  /** 要求ごとに取り、保存しない。鍵は、一時的な失敗の後の間隔にだけ使う。 */
  // 未確認: 要求ごとに STS を 1 回呼ぶ遅れが、使ううえで受け入れられることに頼っている
  async #poweruserChild(
    job: Job,
    policy: string,
    durationSeconds: number,
  ): Promise<TeamChildCredentials> {
    if (
      !Number.isInteger(durationSeconds) ||
      durationSeconds < PROFILE_DURATION_MIN_SECONDS ||
      durationSeconds > PROFILE_DURATION_MAX_SECONDS
    ) {
      throw chainError("child", 500);
    }
    this.#children.assertNotBackingOff(job.childKey);
    const parent = await this.#parent(job, durationSeconds + PARENT_MARGIN_SECONDS);
    const child = await this.#issueChild(job, parent.held, policy, durationSeconds);
    this.#children.succeeded(job.childKey);
    return child;
  }

  async #issueChild(
    job: Job,
    parent: Held<TeamParentCredentials>,
    policy: string,
    durationSeconds: number,
  ): Promise<TeamChildCredentials> {
    const { issueId } = parent.credentials;
    let child: TeamChildCredentials;
    try {
      child = await this.#callSts((sts) =>
        getScopedCredentials({
          ...sts,
          parent: parent.credentials,
          policy,
          durationSeconds,
          description: `${job.req.target.profile.name}:${issueId}`,
        }),
      );
    } catch (e) {
      const { error, expired } = classify("child", e);
      this.#logFailure(error);
      // 同じ親の期限切れがすでに処理済みなら、後から取り直された親まで捨てない。
      if (expired ? !parent.dropped : !isTemporary(error)) this.#discardParent(job.parentKey);
      if (isTemporary(error)) this.#children.backOff(job.childKey, error.failure);
      throw error;
    }
    await this.#logIssued("child", job, issueId, child.requestId);
    return child;
  }

  /** 残りが needSeconds 以上ある親。足りなければ先に取り直す。旧い親で代えることはしない。 */
  async #parent(job: Job, needSeconds: number): Promise<UsableParent> {
    const key = job.parentKey;
    const cached = this.#parents.get(key);
    if (cached) {
      const remainingSeconds = this.#parents.remainingSeconds(cached);
      if (remainingSeconds >= needSeconds) return { held: cached, remainingSeconds };
    }
    const { relayKey, parentKey } = job;
    const held = await this.#parents.fetchShared(key, { relayKey, parentKey }, job.ctx, (flight) =>
      this.#fetchParent(job, flight),
    );
    const remainingSeconds = this.#parents.remainingSeconds(held);
    if (remainingSeconds < needSeconds) {
      // 未確認: 親の期間は 1 段目の残りに縛られないと想定している。縛られるなら、ここで拒否になる。
      const error = chainError("parent", 503);
      this.#logFailure(error);
      this.#parents.backOff(key, error.failure);
      throw error;
    }
    return { held, remainingSeconds };
  }

  async #fetchParent(
    job: Job,
    flight: Flight<TeamParentCredentials>,
  ): Promise<TeamParentCredentials> {
    const { email, team, target } = job.req;
    for (let retried = false; ; retried = true) {
      const relay = await this.#relay(job);
      this.#parents.commit(job.parentKey, flight, relay);
      const issueId = this.#deps.newIssueId?.() ?? crypto.randomUUID().replaceAll("-", "");
      try {
        const parent = await this.#callSts((sts) =>
          assumeTeamRole({
            ...sts,
            relay: relay.credentials,
            roleArn: target.roleArn,
            team,
            issueId,
            sourceIdentity: email,
          }),
        );
        await this.#logIssued("parent", job, issueId, parent.requestId);
        return parent;
      } catch (e) {
        const { error, expired } = classify("parent", e);
        this.#logFailure(error);
        if (expired) {
          flight.committed = false; // この取得は、取り直した 1 段目でやり直す
          // 同じ 1 段目の期限切れをほかの要求が処理済みなら、取り直された方を捨てない。
          if (!relay.dropped) this.#discardRelay(job.relayKey);
          if (!retried) continue;
        } else if (!isTemporary(error)) {
          this.#discardParent(job.parentKey);
        }
        if (isTemporary(error)) this.#parents.backOff(job.parentKey, error.failure);
        throw error;
      }
    }
  }

  async #relay(job: Job): Promise<Held<RelayCredentials>> {
    const key = job.relayKey;
    const cached = this.#relays.get(key);
    if (cached && this.#relays.remainingSeconds(cached) > RELAY_REFRESH_SECONDS) return cached;
    try {
      return await this.#relays.fetchShared(key, { relayKey: key }, job.ctx, (flight) => {
        this.#relays.commit(key, flight);
        return this.#fetchRelay(job);
      });
    } catch (e) {
      const stale = isTemporary(e) ? this.#relays.stale(key, RELAY_DROP_SECONDS) : undefined;
      if (stale) return stale;
      throw e;
    }
  }

  async #fetchRelay(job: Job): Promise<RelayCredentials> {
    const source = this.#deps.tokens[job.kind];
    if (!source) {
      const error = chainError("token", 500);
      this.#logFailure(error);
      throw error;
    }
    try {
      const token = await this.#getToken(source);
      const { accessKeyId, secretAccessKey, sessionToken, expiration } = await this.#callSts(
        (sts) =>
          assumeRoleWithWebIdentity({
            ...sts,
            token,
            roleArn: job.req.target.relayRoleArn,
            sessionName: `awsbridge-relay-${job.kind}-${this.#deps.isolateId}`,
            durationSeconds: SESSION_SECONDS,
          }),
      );
      return { stage: "relay", accessKeyId, secretAccessKey, sessionToken, expiration };
    } catch (e) {
      const error = e instanceof ChainError ? e : classify("relay", e).error;
      this.#logFailure(error);
      if (isTemporary(error)) this.#relays.backOff(job.relayKey, error.failure);
      else this.#discardRelay(job.relayKey);
      throw error;
    }
  }

  async #getToken(source: OidcTokenSource): Promise<string> {
    const failed = () => chainError("token", 503);
    let token: unknown;
    try {
      token = await withTimeout(CALL_TIMEOUT_SECONDS, failed, () => source.getToken());
    } catch {
      throw failed(); // 元の例外の文面は残さない
    }
    if (typeof token !== "string" || token === "") throw failed();
    return token;
  }

  /** STS を 1 回呼ぶ。時間切れと、転送先を追わない設定（トークンを渡さないため）を付ける。 */
  #callSts<T>(
    call: (sts: { region: string; endpoint?: string; fetch: typeof fetch }) => Promise<T>,
  ): Promise<T> {
    const { region, endpoint, fetch: injected } = this.#deps;
    return withTimeout(
      CALL_TIMEOUT_SECONDS,
      () => new StsError("transient", 0),
      (signal) => {
        const guardedFetch = ((input: RequestInfo, init?: RequestInit) =>
          (injected ?? fetch)(input, {
            ...init,
            redirect: "manual",
            signal,
          })) as unknown as typeof fetch;
        return call({ region, ...(endpoint !== undefined && { endpoint }), fetch: guardedFetch });
      },
    );
  }

  /** 1 段目と、同じ（アカウント, 種類）から作った親と子を捨てる。 */
  #discardRelay(relayKey: string): void {
    for (const stage of [this.#relays, this.#parents, this.#children]) {
      stage.discard((lineage) => lineage.relayKey === relayKey);
    }
  }

  /** 親と、その子を捨てる。 */
  #discardParent(parentKey: string): void {
    for (const stage of [this.#parents, this.#children]) {
      stage.discard((lineage) => lineage.parentKey === parentKey);
    }
  }

  async #logIssued(
    stage: "parent" | "child",
    { req, kind }: Job,
    issueId: string,
    requestId: string | undefined,
  ): Promise<void> {
    const { accountAlias, profile } = req.target;
    // 未確認: この行の issue_id が CloudTrail のセッション名と結び付き、後から追えることに頼っている
    console.log(
      `sts: issued stage=${stage} issue_id=${issueId} user=${await hashedUser(req.email)} team=${req.team} account=${accountAlias} role=${kind} profile=${profile.name} request_id=${requestId ?? "-"}`,
    );
  }

  /** 旧い値で通したときも失敗が分かるように、起きた所で出す。AWS の文面は出さない。 */
  #logFailure({ failure }: ChainError): void {
    console.warn(
      `sts: failed stage=${failure.stage} status=${failure.status} aws_code=${failure.awsCode ?? "-"}`,
    );
  }
}

/** isolate に 1 つ作り、使い回す。認証情報はメモリの外に出さない。 */
export function createCredentialChain(deps: CredentialChainDeps): CredentialChain {
  return new Chain(deps);
}
