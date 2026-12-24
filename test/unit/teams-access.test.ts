import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { type AccessJwtError, verifyAccessClaims, verifyAccessJwt } from "../../src/access";
import { isSourceIdentity, TeamAccessError, verifyTeamAccess } from "../../src/teams/access";

const DOMAIN = "https://team.example.cloudflareaccess.com";
const AUD = "aud-team-alpha-0123456789";
const OTHER_AUD = "aud-team-beta-9876543210";
const NOW = 1_800_000_000;

type KeyPair = Awaited<ReturnType<typeof generateKeyPair>>;
let good: KeyPair;
let other: KeyPair;

beforeAll(async () => {
  good = await generateKeyPair("RS256", { extractable: true });
  other = await generateKeyPair("RS256", { extractable: true });
});

const cfg = () => ({ teamDomain: DOMAIN, audience: AUD });
const opts = () => ({ getKey: async () => good.publicKey, now: NOW });

interface SignOptions {
  key?: KeyPair;
  iss?: string;
  aud?: unknown;
  exp?: number | null;
  nbf?: number;
}

async function sign(claims: JWTPayload = { email: "user@example.com" }, o: SignOptions = {}) {
  const aud = "aud" in o ? o.aud : [AUD];
  const body: JWTPayload = { ...claims };
  // setAudience は型で形を縛るので、壊れた形も作れるように直接入れる
  if (aud !== undefined) body.aud = aud as string;
  const jwt = new SignJWT(body)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(o.iss ?? DOMAIN)
    .setIssuedAt(NOW - 60);
  if (o.exp !== null) jwt.setExpirationTime(o.exp ?? NOW + 3600);
  if (o.nbf !== undefined) jwt.setNotBefore(o.nbf);
  return jwt.sign((o.key ?? good).privateKey);
}

async function rejectionOf(p: Promise<unknown>): Promise<TeamAccessError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(TeamAccessError);
    return e as TeamAccessError;
  }
  throw new Error("拒否されるはずが成功した");
}

const outcome = async (token: string) => {
  const e = await rejectionOf(verifyTeamAccess(token, cfg(), opts()));
  return [e.status, e.code, e.reason];
};
const UNAUTHORIZED = (reason: string) => [401, "unauthorized", reason];
const FORBIDDEN = (reason: string) => [403, "forbidden", reason];

const b64u = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");

describe("verifyTeamAccess 成功", () => {
  it("aud が長さ 1 の配列なら通り、email だけを返す", async () => {
    expect(await verifyTeamAccess(await sign(), cfg(), opts())).toEqual({
      email: "user@example.com",
    });
  });
  it("aud が文字列でも通る", async () => {
    const t = await sign(undefined, { aud: AUD });
    expect((await verifyTeamAccess(t, cfg(), opts())).email).toBe("user@example.com");
  });
  it("email は小文字にして返す", async () => {
    const t = await sign({ email: "User@Example.COM" });
    expect((await verifyTeamAccess(t, cfg(), opts())).email).toBe("user@example.com");
  });
});

describe("verifyTeamAccess の aud は 1 つの完全一致だけ（403）", () => {
  const cases: [string, unknown][] = [
    ["別のチーム（配列）", [OTHER_AUD]],
    ["別のチーム（文字列）", OTHER_AUD],
    ["2 つ（正しい値が先）", [AUD, OTHER_AUD]],
    ["2 つ（正しい値が後）", [OTHER_AUD, AUD]],
    ["同じ正しい値が 2 つ", [AUD, AUD]],
    ["空の配列", []],
    ["aud が無い", undefined],
    ["前方一致だけ", `${AUD}x`],
    ["空文字", ""],
    ["配列の入れ子", [[AUD]]],
    ["数", 1],
  ];
  it.each(cases)("%s", async (_name, aud) => {
    expect(await outcome(await sign(undefined, { aud }))).toEqual(FORBIDDEN("audience_mismatch"));
  });
});

describe("verifyTeamAccess の検証の失敗（401）", () => {
  it("トークンが無い", async () => {
    expect(await outcome("")).toEqual(UNAUTHORIZED("missing"));
  });
  it("形が JWT でない", async () => {
    expect(await outcome("not-a-jwt")).toEqual(UNAUTHORIZED("invalid"));
  });
  it("署名違い", async () => {
    expect(await outcome(await sign(undefined, { key: other }))).toEqual(UNAUTHORIZED("invalid"));
  });
  it("iss 違い", async () => {
    const t = await sign(undefined, { iss: "https://evil.cloudflareaccess.com" });
    expect(await outcome(t)).toEqual(UNAUTHORIZED("invalid"));
  });
  it("期限切れ", async () => {
    expect(await outcome(await sign(undefined, { exp: NOW - 3600 }))).toEqual(
      UNAUTHORIZED("expired"),
    );
  });
  it("期限切れは aud が違っていても 401（aud より先に見る）", async () => {
    const t = await sign(undefined, { exp: NOW - 3600, aud: [OTHER_AUD] });
    expect(await outcome(t)).toEqual(UNAUTHORIZED("expired"));
  });
  it("exp が無い", async () => {
    expect(await outcome(await sign(undefined, { exp: null }))).toEqual(UNAUTHORIZED("invalid"));
  });
  it("nbf が未来", async () => {
    expect(await outcome(await sign(undefined, { nbf: NOW + 3600 }))).toEqual(
      UNAUTHORIZED("invalid"),
    );
  });
  it("alg=none", async () => {
    const claims = { email: "user@example.com", iss: DOMAIN, aud: [AUD], exp: NOW + 3600 };
    const t = `${b64u({ alg: "none", typ: "JWT" })}.${b64u(claims)}.`;
    expect(await outcome(t)).toEqual(UNAUTHORIZED("invalid"));
  });
  it("alg=HS256（公開鍵を HMAC の鍵に流用）", async () => {
    const secret = new TextEncoder().encode(JSON.stringify(await exportJWK(good.publicKey)));
    const t = await new SignJWT({ email: "user@example.com" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(DOMAIN)
      .setAudience([AUD])
      .setExpirationTime(NOW + 3600)
      .sign(secret);
    expect(await outcome(t)).toEqual(UNAUTHORIZED("invalid"));
  });
  it("alg=ES256（鍵が正しくても RS256 以外）", async () => {
    const es = await generateKeyPair("ES256");
    const t = await new SignJWT({ email: "user@example.com" })
      .setProtectedHeader({ alg: "ES256" })
      .setIssuer(DOMAIN)
      .setAudience([AUD])
      .setExpirationTime(NOW + 3600)
      .sign(es.privateKey);
    const e = await rejectionOf(
      verifyTeamAccess(t, cfg(), { getKey: async () => es.publicKey, now: NOW }),
    );
    expect(e.status).toBe(401);
  });
});

describe("verifyTeamAccess の email（403）", () => {
  it.each([
    ["email が無い（Service Token の形）", { common_name: "0123456789.access" }],
    ["email が空", { email: "" }],
    ["email が文字列でない", { email: 12 }],
    ["email が配列", { email: ["user@example.com"] }],
  ])("%s", async (_name, claims) => {
    expect(await outcome(await sign(claims as JWTPayload))).toEqual(FORBIDDEN("identity_missing"));
  });

  const local = (n: number) => `${"a".repeat(n - "@example.com".length)}@example.com`;

  it("64 文字は通る", async () => {
    const t = await sign({ email: local(64) });
    expect((await verifyTeamAccess(t, cfg(), opts())).email).toHaveLength(64);
  });
  it("65 文字は丸めずに拒否する", async () => {
    expect(await outcome(await sign({ email: local(65) }))).toEqual(FORBIDDEN("source_identity"));
  });
  it.each([
    "aws:user@example.com",
    "AWS:user@example.com",
    "user name@example.com",
    "user/name@example.com",
    "usér@example.com",
    // 小文字にすると ASCII の k になる文字（U+212A）
    "\u212A@example.com",
    "user@example.com\n",
  ])("使えない形 %j", async (email) => {
    expect(await outcome(await sign({ email }))).toEqual(FORBIDDEN("source_identity"));
  });
});

describe("verifyTeamAccess の設定の欠け（500 で閉じる）", () => {
  it.each([
    ["audience が空", { teamDomain: DOMAIN, audience: "" }],
    ["teamDomain が空", { teamDomain: "", audience: AUD }],
    ["teamDomain がスラッシュだけ", { teamDomain: "/", audience: AUD }],
  ])("%s", async (_name, broken) => {
    const t = await sign(undefined, { aud: broken.audience ? [AUD] : "" });
    const e = await rejectionOf(verifyTeamAccess(t, broken, opts()));
    expect([e.status, e.code, e.reason]).toEqual([500, "server_misconfigured", "misconfigured"]);
  });
  it("teamDomain が URL にならない", async () => {
    const e = await rejectionOf(
      verifyTeamAccess(await sign(), { teamDomain: "not a url", audience: AUD }, { now: NOW }),
    );
    expect(e.status).toBe(500);
  });
});

describe("TeamAccessError の文面", () => {
  it("トークンと email を含まない", async () => {
    for (const token of [
      await sign({ email: "aws:secret@example.com" }),
      await sign({ email: "secret@example.com" }, { aud: [OTHER_AUD] }),
      await sign({ email: "secret@example.com" }, { key: other }),
    ]) {
      const e = await rejectionOf(verifyTeamAccess(token, cfg(), opts()));
      const text = `${e.message} ${JSON.stringify(e)} ${String(e.cause ?? "")}`;
      expect(text).not.toContain("secret");
      expect(text).not.toContain(token);
    }
  });
});

describe("isSourceIdentity", () => {
  it("2〜64 文字の ASCII の英数字と _+=,.@-", () => {
    for (const s of ["ab", "a_b+c=d,e.f@g-h", "x".repeat(64)])
      expect(isSourceIdentity(s)).toBe(true);
  });
  it("範囲外は偽", () => {
    for (const s of ["", "a", "x".repeat(65), "aws:x", "Aws:x", "a b", "a:b", "ab\n", "ａｂ"]) {
      expect(isSourceIdentity(s)).toBe(false);
    }
  });
});

describe("verifyAccessClaims（aud を見ない検証）", () => {
  const domain = () => ({ teamDomain: `${DOMAIN}/` });
  const reasonOf = (p: Promise<unknown>) =>
    p.then(
      () => "accepted",
      (e: AccessJwtError) => e.reason,
    );

  it("aud がどんな形でも claim を返す", async () => {
    for (const aud of [[OTHER_AUD], [AUD, OTHER_AUD], [], undefined]) {
      const claims = await verifyAccessClaims(await sign(undefined, { aud }), domain(), opts());
      expect(claims.email).toBe("user@example.com");
      expect(claims.aud).toEqual(aud);
    }
  });
  it("署名・iss・exp の欠落・期限切れは拒否する", async () => {
    const run = async (o: SignOptions) =>
      reasonOf(verifyAccessClaims(await sign(undefined, o), domain(), opts()));
    expect(await run({ key: other })).toBe("invalid");
    expect(await run({ iss: "https://evil.cloudflareaccess.com" })).toBe("invalid");
    expect(await run({ exp: null })).toBe("invalid");
    expect(await run({ exp: NOW - 3600 })).toBe("expired");
    expect(await reasonOf(verifyAccessClaims("", domain(), opts()))).toBe("missing");
  });
  it("teamDomain が空なら iss の検査が抜けないように拒否する", async () => {
    const t = await sign(undefined, { iss: "https://evil.cloudflareaccess.com" });
    expect(await reasonOf(verifyAccessClaims(t, { teamDomain: "" }, opts()))).toBe("invalid");
  });
  it("verifyAccessJwt は期限切れでも aud 違いなら今と同じ invalid のまま", async () => {
    const t = await sign(undefined, { exp: NOW - 3600, aud: [OTHER_AUD] });
    expect(await reasonOf(verifyAccessJwt(t, cfg(), opts()))).toBe("invalid");
  });
});
