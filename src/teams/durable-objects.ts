// チーム方式の Durable Object。判断の中身は membership.ts と limiter.ts にあり、ここは RPC の口だけを決める。
// 口はクラスのメソッドがそのまま外から呼べるので、足すと権限の境目が変わる。中身は private のフィールドに持つ。
import { DurableObject } from "cloudflare:workers";
import type { TeamsEnv } from "./handler";
import { AccountLimitCore, type AccountLimitRequest } from "./limiter";
import { MembershipCore } from "./membership";
import type { AcquireResult, MembershipQuery, MembershipResult } from "./types";

/** チームごとに 1 つ。所属を確かめるだけで、一覧を書く口も読む口も持たない。 */
export class TeamMembership extends DurableObject<TeamsEnv> {
  readonly #core: MembershipCore;

  constructor(ctx: DurableObjectState, env: TeamsEnv) {
    super(ctx, env);
    this.#core = new MembershipCore({
      storage: ctx.storage,
      token: env.ACCESS_POLICY_READ_TOKEN,
    });
  }

  check(query: MembershipQuery): Promise<MembershipResult> {
    return this.#core.check(query);
  }
}

/** アカウントの別名ごとに 1 つ。状態はメモリだけに持つ。 */
export class AccountLimit extends DurableObject<TeamsEnv> {
  readonly #core = new AccountLimitCore();

  acquire(request: AccountLimitRequest): Promise<AcquireResult> {
    return this.#core.acquire(request);
  }

  async release(leaseId: string): Promise<void> {
    this.#core.release(leaseId);
  }
}
