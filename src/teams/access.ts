// チームの入口の Access JWT の検証と、SourceIdentity に使う email の形の検査。
import type { JWTPayload } from "jose";
import { AccessJwtError, type AccessVerifyOptions, verifyAccessClaims } from "../access";

const FAILURES = {
  missing: { status: 401, code: "unauthorized" },
  invalid: { status: 401, code: "unauthorized" },
  expired: { status: 401, code: "unauthorized" },
  audience_mismatch: { status: 403, code: "forbidden" },
  identity_missing: { status: 403, code: "forbidden" },
  source_identity: { status: 403, code: "forbidden" },
  misconfigured: { status: 500, code: "server_misconfigured" },
} as const;

export type TeamAccessErrorReason = keyof typeof FAILURES;

/** 応答に使う status と code を持つ。文面にトークンや claim の値を入れない。 */
export class TeamAccessError extends Error {
  readonly reason: TeamAccessErrorReason;
  readonly status: (typeof FAILURES)[TeamAccessErrorReason]["status"];
  readonly code: (typeof FAILURES)[TeamAccessErrorReason]["code"];
  constructor(reason: TeamAccessErrorReason) {
    super(`チームの入口で Access JWT を受け付けられません: ${reason}`);
    this.name = "TeamAccessError";
    this.reason = reason;
    this.status = FAILURES[reason].status;
    this.code = FAILURES[reason].code;
  }
}

// STS の SourceIdentity に使える形。\w は ASCII だけ
const SOURCE_IDENTITY_PATTERN = /^[\w+=,.@-]{2,64}$/;

/** STS の SourceIdentity にそのまま使える値か。切り詰めや置き換えはしない。 */
export function isSourceIdentity(value: string): boolean {
  return SOURCE_IDENTITY_PATTERN.test(value) && !value.toLowerCase().startsWith("aws:");
}

async function verifiedClaims(
  token: string,
  teamDomain: string,
  opts: AccessVerifyOptions,
): Promise<JWTPayload> {
  try {
    return await verifyAccessClaims(token, { teamDomain }, opts);
  } catch (e) {
    if (e instanceof AccessJwtError) {
      if (e.reason === "missing" || e.reason === "expired") throw new TeamAccessError(e.reason);
      throw new TeamAccessError("invalid");
    }
    // teamDomain が URL にならないなど、検証を始められない
    throw new TeamAccessError("misconfigured");
  }
}

/** チームの AUD 向けの Access JWT だけを受け付け、小文字の email を返す。失敗は TeamAccessError。 */
export async function verifyTeamAccess(
  token: string,
  cfg: { teamDomain: string; audience: string },
  opts: AccessVerifyOptions = {},
): Promise<{ email: string }> {
  if (!cfg.teamDomain.replace(/\/+$/, "") || !cfg.audience) {
    throw new TeamAccessError("misconfigured");
  }
  const { aud, email } = await verifiedClaims(token, cfg.teamDomain, opts);
  // 複数の aud を持つトークンは、正しい値を含んでいても受け付けない
  // 未確認: MCP サーバーポータル経由でも、チームごとに別の aud を 1 つだけ持つ JWT が届くことに頼っている
  const audienceMatches = Array.isArray(aud)
    ? aud.length === 1 && aud[0] === cfg.audience
    : aud === cfg.audience;
  if (!audienceMatches) throw new TeamAccessError("audience_mismatch");
  if (typeof email !== "string" || email === "") throw new TeamAccessError("identity_missing");
  // 小文字にすると ASCII になる非 ASCII の文字があるので、元の値の形を見てから小文字にする
  if (!isSourceIdentity(email)) throw new TeamAccessError("source_identity");
  return { email: email.toLowerCase() };
}
