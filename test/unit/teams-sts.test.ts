// チーム方式の STS 呼び出し（AssumeRole と GetScopedCredentials）と、GSC の応答の読み取り。
import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StsError } from "../../src/sts";
import { parseScopedCredentialsResponse, parseStsRequestId } from "../../src/sts-xml";
import {
  assumeTeamRole,
  getScopedCredentials,
  SOURCE_IDENTITY_MISMATCH,
  type TeamParentCredentials,
} from "../../src/teams/sts";
import type { ChildCredentials, RelayCredentials } from "../../src/teams/types";

const ROLE = "arn:aws:iam::111122223333:role/team/AwsBridgeTeamReadonly";
const ISSUE_ID = "0123456789abcdef0123456789abcdef";
const EMAIL = "taro.yamada+dev@example.com";
const POLICY =
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"*","Resource":"*"}]}';

const RELAY: RelayCredentials = {
  stage: "relay",
  accessKeyId: "ASIARELAYEXAMPLE",
  secretAccessKey: "relay/secret+EXAMPLE",
  sessionToken: "relay-session-token//==",
  expiration: new Date("2026-01-01T00:15:00Z"),
};
const PARENT: TeamParentCredentials = {
  stage: "parent",
  accessKeyId: "ASIAPARENTEXAMPLE",
  secretAccessKey: "parent/secret+EXAMPLE",
  sessionToken: "parent-session-token//==",
  expiration: new Date("2026-01-01T00:15:00Z"),
  issueId: ISSUE_ID,
  sourceIdentity: EMAIL,
};

// AWS の公開 API リファレンスにある応答の例（アカウント ID だけ置き換え）
const TOKEN_LINES = `
       AQoDYXdzEPT//////////wEXAMPLEtc764bNrC9SAPBSM22wDOk4x4HIZ8j4FZTwdQW
       +scqKmlzm8FDrypNC9Yjc8fPOLn9FX9KSYvKTr4rvx3iSIlTJabIQwj2ICCR/oLxBA==
      `;
const ASSUME_ROLE_EXAMPLE = `<AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <AssumeRoleResult>
  <SourceIdentity>Alice</SourceIdentity>
    <AssumedRoleUser>
      <Arn>arn:aws:sts::111122223333:assumed-role/demo/TestAR</Arn>
      <AssumedRoleId>ARO123EXAMPLE123:TestAR</AssumedRoleId>
    </AssumedRoleUser>
    <Credentials>
      <AccessKeyId>ASIAIOSFODNN7EXAMPLE</AccessKeyId>
      <SecretAccessKey>wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY</SecretAccessKey>
      <SessionToken>${TOKEN_LINES}</SessionToken>
      <Expiration>2019-11-09T13:34:41Z</Expiration>
    </Credentials>
    <PackedPolicySize>6</PackedPolicySize>
  </AssumeRoleResult>
  <ResponseMetadata>
    <RequestId>c6104cbe-af31-11e0-8154-cbc7ccf896c7</RequestId>
  </ResponseMetadata>
</AssumeRoleResponse>`;

const GSC_EXAMPLE = `<GetScopedCredentialsResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">
  <GetScopedCredentialsResult>
    <Credentials>
      <AccessKeyId>ASIAIOSFODNN7EXAMPLE</AccessKeyId>
      <SecretAccessKey>wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY</SecretAccessKey>
      <SessionToken>${TOKEN_LINES}</SessionToken>
      <Expiration>2019-11-09T13:34:41Z</Expiration>
    </Credentials>
    <ScopedPoliciesCount>1</ScopedPoliciesCount>
    <SessionInfo>
      <ScopedSessionId>AROAEXAMPLEID:example-session</ScopedSessionId>
      <Arn>arn:aws:sts::111122223333:assumed-role/example-role/example-session</Arn>
    </SessionInfo>
    <SourceIdentity>example-source-identity</SourceIdentity>
  </GetScopedCredentialsResult>
  <ResponseMetadata>
    <RequestId>c6104cbe-af31-11e0-8154-cbc7ccf896c7</RequestId>
  </ResponseMetadata>
</GetScopedCredentialsResponse>`;

const assumeRoleXml = `<AssumeRoleResponse><AssumeRoleResult>
<AssumedRoleUser><Arn>arn:aws:sts::111122223333:assumed-role/r/s</Arn><AssumedRoleId>AROAEXAMPLE:s</AssumedRoleId></AssumedRoleUser>
<Credentials><AccessKeyId>ASIANEWPARENT</AccessKeyId><SecretAccessKey>s&amp;cret</SecretAccessKey><SessionToken>tok==</SessionToken><Expiration>2026-01-01T00:15:00Z</Expiration></Credentials>
</AssumeRoleResult><ResponseMetadata><RequestId>req-assume</RequestId></ResponseMetadata></AssumeRoleResponse>`;

const gscXml = (extra = `<SourceIdentity>${EMAIL}</SourceIdentity>`) =>
  `<GetScopedCredentialsResponse><GetScopedCredentialsResult>
<Credentials><AccessKeyId>ASIACHILD</AccessKeyId><SecretAccessKey>child&amp;secret</SecretAccessKey><SessionToken>child==</SessionToken><Expiration>2026-01-01T00:10:00Z</Expiration></Credentials>
<ScopedPoliciesCount>1</ScopedPoliciesCount>${extra}
</GetScopedCredentialsResult><ResponseMetadata><RequestId>req-gsc</RequestId></ResponseMetadata></GetScopedCredentialsResponse>`;

const errXml = (code: string) =>
  `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>secret detail about 111122223333</Message></Error><RequestId>r</RequestId></ErrorResponse>`;

function fakeFetch(res: () => Response | Promise<Response>) {
  const calls: Request[] = [];
  const fn = (async (input: Request) => {
    calls.push(input);
    return res();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const assume = (fetchFn: typeof fetch, over: { region?: string; endpoint?: string } = {}) =>
  assumeTeamRole({
    relay: RELAY,
    roleArn: ROLE,
    team: "data-team",
    issueId: ISSUE_ID,
    sourceIdentity: EMAIL,
    region: "us-east-1",
    fetch: fetchFn,
    ...over,
  });

const scoped = (fetchFn: typeof fetch, over: { region?: string; endpoint?: string } = {}) =>
  getScopedCredentials({
    parent: PARENT,
    policy: POLICY,
    durationSeconds: 390,
    description: `athena-query:${ISSUE_ID}`,
    region: "us-east-1",
    fetch: fetchFn,
    ...over,
  });

async function failure(p: Promise<unknown>): Promise<StsError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(StsError);
    return e as StsError;
  }
  throw new Error("resolved unexpectedly");
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const hmac = (key: string | Buffer, s: string) => createHmac("sha256", key).update(s).digest();

/** SigV4 を node:crypto だけで計算し直し、送られた署名と突き合わせる（署名に使う側の実装に依らない）。 */
async function expectSigned(
  req: Request,
  cred: { accessKeyId: string; secretAccessKey: string; sessionToken: string },
  region: string,
) {
  const auth = req.headers.get("authorization") ?? "";
  const m =
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/.exec(
      auth,
    );
  expect(m).not.toBeNull();
  const [, keyId, date, scopeRegion, service, signedHeaders, signature] = m as RegExpExecArray &
    string[];
  expect(keyId).toBe(cred.accessKeyId);
  expect(scopeRegion).toBe(region);
  expect(service).toBe("sts");
  const names = (signedHeaders as string).split(";");
  expect(names).toEqual(expect.arrayContaining(["host", "x-amz-date", "x-amz-security-token"]));
  expect(req.headers.get("x-amz-security-token")).toBe(cred.sessionToken);
  const amzDate = req.headers.get("x-amz-date") ?? "";
  expect(amzDate.slice(0, 8)).toBe(date);

  const url = new URL(req.url);
  const canonical = [
    req.method,
    url.pathname,
    url.search.slice(1),
    names.map((n) => `${n}:${n === "host" ? url.host : req.headers.get(n)}\n`).join(""),
    signedHeaders,
    sha256(await req.clone().text()),
  ].join("\n");
  const scope = `${date}/${region}/sts/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(
    hmac(hmac(hmac(`AWS4${cred.secretAccessKey}`, date as string), region), "sts"),
    "aws4_request",
  );
  expect(signature).toBe(hmac(key, toSign).toString("hex"));
}

const params = async (req: Request) => [...new URLSearchParams(await req.clone().text())].sort();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("parseScopedCredentialsResponse", () => {
  it("公開されている応答の例を読める", () => {
    const r = parseScopedCredentialsResponse(GSC_EXAMPLE);
    expect(r).toEqual({
      accessKeyId: "ASIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY",
      sessionToken: TOKEN_LINES.trim(),
      expiration: new Date("2019-11-09T13:34:41Z"),
      sourceIdentity: "example-source-identity",
    });
  });

  it("エンティティを戻し、SessionTokenUtilization を数で返す。SourceIdentity は無くてもよい", () => {
    const r = parseScopedCredentialsResponse(
      gscXml("<SessionTokenUtilization>42</SessionTokenUtilization>"),
    );
    expect(r?.secretAccessKey).toBe("child&secret");
    expect(r?.sessionTokenUtilization).toBe(42);
    expect(r).not.toHaveProperty("sourceIdentity");
  });

  it.each(["AccessKeyId", "SecretAccessKey", "SessionToken", "Expiration", "Credentials"])(
    "%s が欠けたら undefined",
    (name) => {
      const xml = gscXml().replace(new RegExp(`<${name}>[\\s\\S]*?</${name}>`), "");
      expect(parseScopedCredentialsResponse(xml)).toBeUndefined();
    },
  );

  it("Expiration が日時でない・別の操作の応答は undefined", () => {
    expect(
      parseScopedCredentialsResponse(gscXml().replace("2026-01-01T00:10:00Z", "soon")),
    ).toBeUndefined();
    expect(parseScopedCredentialsResponse(assumeRoleXml)).toBeUndefined();
  });

  it("RequestId を取り出せる", () => {
    expect(parseStsRequestId(GSC_EXAMPLE)).toBe("c6104cbe-af31-11e0-8154-cbc7ccf896c7");
    expect(parseStsRequestId("<x/>")).toBeUndefined();
  });
});

describe("assumeTeamRole", () => {
  it("要求の本文は決めたパラメーターだけで、中継の認証情報で SigV4 署名する", async () => {
    const { fn, calls } = fakeFetch(() => new Response(assumeRoleXml));
    await assume(fn);
    expect(calls).toHaveLength(1);
    const req = calls[0] as Request;
    expect(req.url).toBe("https://sts.us-east-1.amazonaws.com/");
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    expect(req.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(await params(req)).toEqual(
      [
        ["Action", "AssumeRole"],
        ["Version", "2011-06-15"],
        ["RoleArn", ROLE],
        ["RoleSessionName", `awsbridge-data-team-${ISSUE_ID}`],
        ["SourceIdentity", EMAIL],
        ["Tags.member.1.Key", "awsbridge_team"],
        ["Tags.member.1.Value", "data-team"],
        ["DurationSeconds", "900"],
      ].sort(),
    );
    await expectSigned(req, RELAY, "us-east-1");
  });

  it("地域と endpoint を反映する", async () => {
    const a = fakeFetch(() => new Response(assumeRoleXml));
    await assume(a.fn, { region: "ap-northeast-1" });
    expect(a.calls[0]?.url).toBe("https://sts.ap-northeast-1.amazonaws.com/");
    await expectSigned(a.calls[0] as Request, RELAY, "ap-northeast-1");
    const b = fakeFetch(() => new Response(assumeRoleXml));
    await assume(b.fn, { endpoint: "http://127.0.0.1:9999/sts" });
    expect(b.calls[0]?.url).toBe("http://127.0.0.1:9999/sts");
    await expectSigned(b.calls[0] as Request, RELAY, "us-east-1");
  });

  it("親の認証情報に、issueId・送った SourceIdentity・RequestId を付けて返す", async () => {
    const { fn } = fakeFetch(() => new Response(assumeRoleXml));
    expect(await assume(fn)).toEqual({
      stage: "parent",
      accessKeyId: "ASIANEWPARENT",
      secretAccessKey: "s&cret",
      sessionToken: "tok==",
      expiration: new Date("2026-01-01T00:15:00Z"),
      issueId: ISSUE_ID,
      sourceIdentity: EMAIL,
      requestId: "req-assume",
    });
  });

  it("公開されている応答の例を読める", async () => {
    const { fn } = fakeFetch(() => new Response(ASSUME_ROLE_EXAMPLE));
    const c = await assume(fn);
    expect(c.accessKeyId).toBe("ASIAIOSFODNN7EXAMPLE");
    expect(c.sessionToken).toBe(TOKEN_LINES.trim());
    expect(c.expiration).toEqual(new Date("2019-11-09T13:34:41Z"));
  });
});

describe("getScopedCredentials", () => {
  it("要求の本文は Policy を整形せずに送り、親の認証情報で SigV4 署名する", async () => {
    const { fn, calls } = fakeFetch(() => new Response(gscXml()));
    await scoped(fn);
    expect(calls).toHaveLength(1);
    const req = calls[0] as Request;
    expect(req.url).toBe("https://sts.us-east-1.amazonaws.com/");
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    expect(req.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
    expect(await params(req)).toEqual(
      [
        ["Action", "GetScopedCredentials"],
        ["Version", "2011-06-15"],
        ["Policy", POLICY],
        ["DurationSeconds", "390"],
        ["ScopedSessionDescription", `athena-query:${ISSUE_ID}`],
      ].sort(),
    );
    await expectSigned(req, PARENT, "us-east-1");
  });

  it("子の認証情報に親の issueId と RequestId を付けて返し、ほかの値は持ち込まない", async () => {
    const { fn } = fakeFetch(() => new Response(gscXml()));
    expect(await scoped(fn)).toEqual({
      stage: "child",
      accessKeyId: "ASIACHILD",
      secretAccessKey: "child&secret",
      sessionToken: "child==",
      expiration: new Date("2026-01-01T00:10:00Z"),
      issueId: ISSUE_ID,
      requestId: "req-gsc",
    });
  });

  it.each([
    ["空文字", ""],
    ["undefined", undefined],
    ["null", null],
  ])("Policy が%sなら STS を呼ばずに拒否する", async (_name, policy) => {
    const { fn, calls } = fakeFetch(() => new Response(gscXml()));
    const e = await failure(
      getScopedCredentials({
        parent: PARENT,
        policy: policy as string,
        durationSeconds: 390,
        description: "d:1",
        region: "us-east-1",
        fetch: fn,
      }),
    );
    expect(calls).toHaveLength(0);
    expect(e.code).toBe("MalformedPolicyDocument");
    expect(e.kind).toBe("forbidden");
  });

  it("応答に SourceIdentity が無ければ通す", async () => {
    const { fn } = fakeFetch(() => new Response(gscXml("")));
    expect((await scoped(fn)).accessKeyId).toBe("ASIACHILD");
  });

  it.each([
    ["別の値", "<SourceIdentity>other@example.com</SourceIdentity>"],
    ["大文字違い", `<SourceIdentity>${EMAIL.toUpperCase()}</SourceIdentity>`],
    ["空", "<SourceIdentity></SourceIdentity>"],
  ])("応答の SourceIdentity が送った email と違う（%s）ときは拒否する", async (_name, xml) => {
    const { fn } = fakeFetch(() => new Response(gscXml(xml)));
    const e = await failure(scoped(fn));
    expect(e.code).toBe(SOURCE_IDENTITY_MISMATCH);
    expect(e.kind).toBe("forbidden");
    expect(e.message).not.toContain("example.com");
  });

  it("SessionTokenUtilization が 90 以上なら警告する（秘密や email は出さない）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fn } = fakeFetch(
      () => new Response(gscXml("<SessionTokenUtilization>90</SessionTokenUtilization>")),
    );
    await scoped(fn);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toEqual([`sts: session_token_utilization=90 issue_id=${ISSUE_ID}`]);
  });

  it("89 以下なら警告しない", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fn } = fakeFetch(
      () => new Response(gscXml("<SessionTokenUtilization>89</SessionTokenUtilization>")),
    );
    await scoped(fn);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe.each([
  ["assumeTeamRole", assume, assumeRoleXml],
  ["getScopedCredentials", scoped, gscXml()],
] as const)("%s の失敗", (_name, call, success) => {
  it.each([301, 302, 307, 308])(
    "%i は読めない応答（一時的な失敗）。本文のコードは使わない",
    async (status) => {
      const { fn, calls } = fakeFetch(
        () =>
          new Response(errXml("AccessDenied"), {
            status,
            headers: { location: "https://attacker.example.com/" },
          }),
      );
      const e = await failure(call(fn));
      expect(e.kind).toBe("transient");
      expect(e.status).toBe(status);
      expect(e.code).toBeUndefined();
      expect(calls).toHaveLength(1);
    },
  );

  it.each([429, 500, 503])("HTTP %i は再試行せず 1 回で失敗する", async (status) => {
    const { fn, calls } = fakeFetch(() => new Response("<html></html>", { status }));
    const e = await failure(call(fn));
    expect(e.kind).toBe("transient");
    expect(e.status).toBe(status);
    expect(calls).toHaveLength(1);
  });

  it("5xx はコードがあっても一時的な失敗", async () => {
    const { fn } = fakeFetch(() => new Response(errXml("AccessDenied"), { status: 503 }));
    const e = await failure(call(fn));
    expect(e.kind).toBe("transient");
    expect(e.code).toBe("AccessDenied");
  });

  it.each([
    ["AccessDenied", 403, "forbidden"],
    ["ExpiredToken", 400, "transient"],
    ["ExpiredTokenException", 400, "invalid_token"],
    ["ValidationError", 400, "transient"],
    ["InsufficientSessionLifetime", 400, "transient"],
    ["InvalidSubjectCredentials", 400, "transient"],
    ["MalformedPolicyDocument", 400, "forbidden"],
    ["PackedPolicyTooLarge", 400, "forbidden"],
    ["RegionDisabledException", 403, "forbidden"],
  ])("エラーコード %s (HTTP %i) を渡し、AWS の文面は持たない", async (code, status, kind) => {
    const { fn } = fakeFetch(() => new Response(errXml(code), { status }));
    const e = await failure(call(fn));
    expect(e.code).toBe(code);
    expect(e.status).toBe(status);
    expect(e.kind).toBe(kind);
    expect(e.awsMessage).toBeUndefined();
    expect(`${e.message} ${JSON.stringify(e)}`).not.toContain("secret detail");
  });

  it("コードが読めない 4xx は一時的な失敗", async () => {
    const { fn } = fakeFetch(() => new Response("forbidden", { status: 403 }));
    const e = await failure(call(fn));
    expect(e.kind).toBe("transient");
    expect(e.code).toBeUndefined();
  });

  it("通信の失敗は一時的な失敗", async () => {
    const { fn } = fakeFetch(() => {
      throw new TypeError("network down");
    });
    const e = await failure(call(fn));
    expect(e.kind).toBe("transient");
    expect(e.status).toBe(0);
    expect(e.message).not.toContain("network down");
  });

  it("本文を読めなければ一時的な失敗", async () => {
    const { fn } = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.error(new Error("reset"));
            },
          }),
        ),
    );
    const e = await failure(call(fn));
    expect(e.kind).toBe("transient");
  });

  it.each([
    ["壊れた XML", "<oops"],
    ["要素が欠けた応答", success.replace(/<SessionToken>[\s\S]*?<\/SessionToken>/, "")],
    ["日時でない Expiration", success.replace(/<Expiration>[\s\S]*?</, "<Expiration>x<")],
    ["200 のエラー本文", errXml("AccessDenied")],
  ])("%s は一時的な失敗", async (_case, xml) => {
    const { fn } = fakeFetch(() => new Response(xml));
    const e = await failure(call(fn));
    expect(e.kind).toBe("transient");
    expect(e.status).toBe(200);
    expect(e.code).toBeUndefined();
  });
});

describe("型の制約（検査は typecheck が行う）", () => {
  it("Policy は省略できず、段の違う認証情報は渡せない", () => {
    // 呼び出さない。下の行が型エラーにならなくなると、使われない @ts-expect-error で typecheck が落ちる
    const never = (parent: TeamParentCredentials, child: ChildCredentials) => {
      const o = { durationSeconds: 1, description: "d:1", region: "r" };
      const a = { roleArn: ROLE, team: "t", issueId: "i", sourceIdentity: "s", region: "r" };
      // @ts-expect-error Policy は省略できない
      void getScopedCredentials({ ...o, parent });
      // @ts-expect-error Policy に undefined は渡せない
      void getScopedCredentials({ ...o, parent, policy: undefined });
      // @ts-expect-error 中継の認証情報は親にできない
      void getScopedCredentials({ ...o, parent: RELAY, policy: "p" });
      // @ts-expect-error 子の認証情報は親にできない
      void getScopedCredentials({ ...o, parent: child, policy: "p" });
      // @ts-expect-error 親の認証情報は中継にできない
      void assumeTeamRole({ ...a, relay: parent });
    };
    expect(never).toBeTypeOf("function");
  });
});
