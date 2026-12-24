// 擬似の Access・Cloudflare の API・OIDC の発行・STS（3 段）・AWS MCP を、1 つの HTTP サーバーにまとめたもの。
// STS は署名・JWT・SourceIdentity・タグ・Policy を確かめ、違えば実物に近いエラーで拒否する。
// 値はどれも試験用で、`e2esecret` を含むものは応答にもログにも出てはいけない。
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AwsClient } from "aws4fetch";
import { createRemoteJWKSet, errors, exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import {
  DENY_OUTSIDE_AWS_MCP_STATEMENT,
  READONLY_CHILD_POLICY,
} from "../../../src/teams/constants";
import type { BundleAccount, RoleKind, TeamsBundle } from "../../../src/teams/types";

export const CF_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const WORKER_SUBJECT = "worker:e2e-worker-id";
export const OIDC_ISSUER = `https://oidc.cloudflare.com/accounts/${CF_ACCOUNT_ID}`;
export const RELAY_AUDIENCES: Record<RoleKind, string> = {
  readonly: "awsbridge-relay-readonly",
  poweruser: "awsbridge-relay-poweruser",
};
export const POLICY_READ_TOKEN = "e2esecret-policy-read-token";
/** AWS のエラーの文面に入れる目印。応答にもログにも出てはいけない。 */
export const AWS_ERROR_TEXT = "e2esecret-aws-error-text";

export type Stage = "relay" | "parent" | "child" | "email";

/** 擬似 STS が払い出した認証情報と、その作られ方。 */
export interface Issued {
  stage: Stage;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration: Date;
  accountId: string;
  kind?: RoleKind;
  team?: string;
  email?: string;
  issueId?: string;
  policy?: string;
  durationSeconds?: number;
}

export interface StsCall {
  stage: Stage;
  accountId: string;
  email?: string;
  /** 拒否したときのコード */
  error?: string;
}

export interface McpRequest {
  method: string;
  /** 署名に使われた認証情報 */
  credential: Issued;
  headers: IncomingMessage["headers"];
  body: string;
}

interface Failure {
  stage: Stage;
  code: string;
  status: number;
  when: (c: { accountId: string; email?: string }) => boolean;
  times: number;
}

export interface FakePolicy {
  emails: string[];
  /** email の規則のほかに include へ足す規則（許さない形を作る） */
  extraRules?: unknown[];
  /** API が 500 を返す */
  down?: boolean;
}

/** 擬似 AWS のロールの信頼（テンプレートのパラメーターにあたる）。 */
export interface Trust {
  accounts: BundleAccount[];
  allowedTeams: Record<RoleKind, string[]>;
  identityPattern: RegExp;
}

export interface EmailMode {
  roleArn: string;
  issuer: string;
  jwksUrl: string;
}

class Reject {
  constructor(
    readonly code: string,
    readonly status: number,
    /** 実装が守るべき形から外れた（試験の最後に 0 件であることを見る） */
    readonly violation?: string,
  ) {}
}

const accountIdOf = (arn: string) => arn.split(":")[4] ?? "";

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

const xml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const credentialsXml = (c: Issued) =>
  `<Credentials><AccessKeyId>${c.accessKeyId}</AccessKeyId><SecretAccessKey>${c.secretAccessKey}</SecretAccessKey><SessionToken>${c.sessionToken}</SessionToken><Expiration>${c.expiration.toISOString()}</Expiration></Credentials>`;

export async function startFakes(trust: Trust) {
  const access = await generateKeyPair("RS256", { extractable: true });
  const accessJwk = { ...(await exportJWK(access.publicKey)), kid: "e2e-access", alg: "RS256" };
  const oidc = await generateKeyPair("ES256", { extractable: true });

  const issued = new Map<string, Issued>();
  const stsCalls: StsCall[] = [];
  const mcpRequests: McpRequest[] = [];
  const policyReads: string[] = [];
  const violations: string[] = [];
  const failures: Failure[] = [];
  const policies = new Map<string, FakePolicy>();
  const streams = new Set<ServerResponse>();
  const state = { oidcDown: false, emailMode: undefined as EmailMode | undefined };
  let base = "";
  let serial = 0;

  function issue(o: Omit<Issued, "accessKeyId" | "secretAccessKey" | "sessionToken">): Issued {
    serial++;
    const credential: Issued = {
      ...o,
      accessKeyId: `ASIAE2E${o.stage.toUpperCase()}${serial}`,
      secretAccessKey: `e2esecret-key-${o.stage}-${serial}`,
      sessionToken: `e2esecret-token-${o.stage}-${serial}`,
    };
    issued.set(credential.accessKeyId, credential);
    return credential;
  }

  const expiresIn = (seconds: number) => new Date(Date.now() + seconds * 1000);

  function injected(stage: Stage, c: { accountId: string; email?: string }): void {
    const failure = failures.find((f) => f.stage === stage && f.times > 0 && f.when(c));
    if (!failure) return;
    failure.times--;
    throw new Reject(failure.code, failure.status);
  }

  /** 払い出した認証情報で署名し直し、authorization が一致するかを確かめる。 */
  async function signer(req: IncomingMessage, body: Buffer, service: string): Promise<Issued> {
    const m =
      /^AWS4-HMAC-SHA256 Credential=([^,]+), SignedHeaders=([^,]+), Signature=[0-9a-f]+$/.exec(
        String(req.headers.authorization ?? ""),
      );
    if (!m) throw new Reject("IncompleteSignature", 403, "署名が無い");
    const [accessKeyId, , region, signedService] = (m[1] as string).split("/");
    const credential = issued.get(accessKeyId ?? "");
    if (!credential) throw new Reject("InvalidClientTokenId", 403, "払い出していないアクセスキー");
    if (region !== "us-east-1" || signedService !== service)
      throw new Reject("SignatureDoesNotMatch", 403, "署名のスコープが違う");
    if (req.headers["x-amz-security-token"] !== credential.sessionToken)
      throw new Reject("InvalidClientTokenId", 403, "セッショントークンが違う");
    if (credential.expiration.getTime() <= Date.now()) throw new Reject("ExpiredToken", 403);

    const headers = new Headers();
    for (const h of (m[2] as string).split(";")) {
      if (["host", "x-amz-date", "x-amz-security-token"].includes(h)) continue;
      const v = req.headers[h];
      if (v !== undefined) headers.set(h, Array.isArray(v) ? v.join(",") : v);
    }
    const client = new AwsClient({
      accessKeyId: credential.accessKeyId,
      secretAccessKey: credential.secretAccessKey,
      sessionToken: credential.sessionToken,
      service,
      region: "us-east-1",
    });
    const again = await client.sign(`http://${req.headers.host}${req.url}`, {
      method: req.method ?? "POST",
      headers,
      body: req.method === "POST" ? new Uint8Array(body) : null,
      aws: { datetime: String(req.headers["x-amz-date"]) },
    });
    if (again.headers.get("authorization") !== req.headers.authorization)
      throw new Reject("SignatureDoesNotMatch", 403, "署名が合わない");
    return credential;
  }

  function onlyKeys(form: URLSearchParams, keys: string[]): void {
    const got = [...form.keys()].sort().join(",");
    const want = ["Action", "Version", ...keys].sort().join(",");
    if (got !== want || form.get("Version") !== "2011-06-15")
      throw new Reject("ValidationError", 400, `パラメーターが違う: ${got}`);
  }

  const stsResponse = (action: string, result: string) =>
    `<${action}Response xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><${action}Result>${result}</${action}Result><ResponseMetadata><RequestId>e2e-request-${serial}</RequestId></ResponseMetadata></${action}Response>`;

  const assumedRole = (arn: string, sessionName: string) =>
    `<AssumedRoleUser><Arn>${arn.replace(":iam:", ":sts:").replace(":role/", ":assumed-role/")}/${xml(sessionName)}</Arn><AssumedRoleId>AROAE2E:${xml(sessionName)}</AssumedRoleId></AssumedRoleUser>`;

  /** email 方式（/mcp）の 1 段。Worker の JWKS で JWT を確かめる。 */
  async function emailRole(form: URLSearchParams, mode: EmailMode, call: StsCall) {
    call.stage = "email";
    const { payload } = await jwtVerify(
      form.get("WebIdentityToken") ?? "",
      createRemoteJWKSet(new URL(mode.jwksUrl)),
      { issuer: mode.issuer, audience: "awsbridge", algorithms: ["RS256"] },
    );
    call.email = String(payload.sub);
    const credential = issue({
      stage: "email",
      accountId: call.accountId,
      email: call.email,
      expiration: expiresIn(900),
    });
    return stsResponse(
      "AssumeRoleWithWebIdentity",
      credentialsXml(credential) + assumedRole(mode.roleArn, form.get("RoleSessionName") ?? ""),
    );
  }

  /** 1 段目: Worker の OIDC のトークンで中継ロールを引き受ける。 */
  async function relayRole(form: URLSearchParams, call: StsCall): Promise<string> {
    const roleArn = form.get("RoleArn") ?? "";
    if (state.emailMode?.roleArn === roleArn) return emailRole(form, state.emailMode, call);

    onlyKeys(form, ["RoleArn", "RoleSessionName", "WebIdentityToken", "DurationSeconds"]);
    const account = trust.accounts.find((a) => a.relayRoleArn === roleArn);
    if (!account) throw new Reject("AccessDenied", 403, "中継ロールでないロール");
    let claims: { aud?: unknown; sub?: string; iat?: number; exp?: number };
    try {
      const verified = await jwtVerify(form.get("WebIdentityToken") ?? "", oidc.publicKey, {
        issuer: OIDC_ISSUER,
        algorithms: ["ES256"],
        requiredClaims: ["exp", "iat", "aud", "sub"],
      });
      claims = verified.payload;
    } catch (e) {
      const code =
        e instanceof errors.JWTExpired ? "ExpiredTokenException" : "InvalidIdentityToken";
      throw new Reject(code, 400, "JWT を検証できない");
    }
    const kind = (Object.keys(RELAY_AUDIENCES) as RoleKind[]).find(
      (k) => RELAY_AUDIENCES[k] === claims.aud,
    );
    if (!kind || claims.sub !== WORKER_SUBJECT)
      throw new Reject("AccessDenied", 403, "aud か sub が信頼の条件に合わない");
    if ((claims.exp ?? 0) - (claims.iat ?? 0) > 300)
      throw new Reject("InvalidIdentityToken", 400, "トークンの有効期間が長い");
    const sessionName = form.get("RoleSessionName") ?? "";
    if (!new RegExp(`^awsbridge-relay-${kind}-[0-9a-f]{12}$`).test(sessionName))
      throw new Reject("ValidationError", 400, "1 段目の RoleSessionName が違う");
    if (form.get("DurationSeconds") !== "900")
      throw new Reject("ValidationError", 400, "1 段目の期間が違う");
    injected("relay", call);

    const credential = issue({
      stage: "relay",
      accountId: call.accountId,
      kind,
      expiration: expiresIn(900),
    });
    return stsResponse(
      "AssumeRoleWithWebIdentity",
      credentialsXml(credential) + assumedRole(roleArn, sessionName),
    );
  }

  /** 2 段目: 中継の認証情報でチーム用ロールを引き受ける。 */
  function teamRole(form: URLSearchParams, caller: Issued, call: StsCall): string {
    if (caller.stage !== "relay" || !caller.kind)
      throw new Reject("AccessDenied", 403, "中継でない認証情報で AssumeRole");
    onlyKeys(form, [
      "RoleArn",
      "RoleSessionName",
      "SourceIdentity",
      "Tags.member.1.Key",
      "Tags.member.1.Value",
      "DurationSeconds",
    ]);
    const roleArn = form.get("RoleArn") ?? "";
    const account = trust.accounts.find((a) => accountIdOf(a.relayRoleArn) === caller.accountId);
    // 中継の aud の種類のロールだけ（中継ロールの種類ごとの Deny と、チーム用ロールの信頼にあたる）
    if (!account || account.roleArns[caller.kind] !== roleArn)
      throw new Reject("AccessDenied", 403, "中継の種類と違うロール");
    const team = form.get("Tags.member.1.Value") ?? "";
    if (form.get("Tags.member.1.Key") !== "awsbridge_team")
      throw new Reject("AccessDenied", 403, "タグのキーが違う");
    const sessionName = form.get("RoleSessionName") ?? "";
    const issueId = new RegExp(`^awsbridge-${team}-([0-9a-f]{32})$`).exec(sessionName)?.[1];
    if (!issueId || sessionName.length > 64)
      throw new Reject("ValidationError", 400, "2 段目の RoleSessionName が違う");
    if (form.get("DurationSeconds") !== "900")
      throw new Reject("ValidationError", 400, "2 段目の期間が違う");
    const email = form.get("SourceIdentity") ?? "";
    call.email = email;
    injected("parent", call);
    if (!trust.allowedTeams[caller.kind].includes(team) || !trust.identityPattern.test(email))
      throw new Reject("AccessDenied", 403);

    const credential = issue({
      stage: "parent",
      accountId: caller.accountId,
      kind: caller.kind,
      team,
      email,
      issueId,
      expiration: expiresIn(900),
    });
    return stsResponse(
      "AssumeRole",
      `${credentialsXml(credential)}${assumedRole(roleArn, sessionName)}<SourceIdentity>${xml(email)}</SourceIdentity>`,
    );
  }

  function checkPolicy(policy: string, kind: RoleKind): void {
    const malformed = (why: string) => new Reject("MalformedPolicyDocument", 400, why);
    if (policy.length > 2048) throw new Reject("PackedPolicyTooLarge", 400, "Policy が長い");
    let doc: { Version?: unknown; Statement?: { Effect?: unknown; Action?: unknown }[] };
    try {
      doc = JSON.parse(policy);
    } catch {
      throw malformed("Policy が JSON でない");
    }
    const statements = doc.Statement ?? [];
    if (doc.Version !== "2012-10-17" || statements.length < 2) throw malformed("Policy の形が違う");
    if (JSON.stringify(statements.at(-1)) !== JSON.stringify(DENY_OUTSIDE_AWS_MCP_STATEMENT))
      throw malformed("Policy の最後が固定の Deny でない");
    if (kind === "readonly") {
      if (policy !== READONLY_CHILD_POLICY) throw malformed("readonly の子の Policy が固定でない");
      return;
    }
    for (const s of statements.slice(0, -1))
      if (s.Effect !== "Allow" || [s.Action].flat().includes("*"))
        throw malformed("poweruser の子の Policy が広い");
  }

  /** 子の発行: 親の認証情報を Policy で絞る。 */
  function scoped(form: URLSearchParams, caller: Issued, call: StsCall): string {
    if (caller.stage !== "parent" || !caller.kind)
      throw new Reject("AccessDenied", 403, "親でない認証情報で GetScopedCredentials");
    call.email = caller.email as string;
    if (!form.has("Policy")) throw new Reject("ValidationError", 400, "Policy が無い");
    onlyKeys(form, ["Policy", "DurationSeconds", "ScopedSessionDescription"]);
    const policy = form.get("Policy") ?? "";
    checkPolicy(policy, caller.kind);
    const description = form.get("ScopedSessionDescription") ?? "";
    if (!new RegExp(`^[a-z0-9-]+:${caller.issueId}$`).test(description))
      throw new Reject("ValidationError", 400, "ScopedSessionDescription が違う");
    const duration = Number(form.get("DurationSeconds"));
    if (!Number.isInteger(duration) || duration < 1)
      throw new Reject("ValidationError", 400, "子の期間が不正");
    if (Date.now() + duration * 1000 > caller.expiration.getTime())
      throw new Reject("InsufficientSessionLifetime", 400, "子の期間が親の残りを超える");
    injected("child", call);

    const credential = issue({
      stage: "child",
      accountId: caller.accountId,
      kind: caller.kind,
      team: caller.team as string,
      email: caller.email as string,
      issueId: caller.issueId as string,
      policy,
      durationSeconds: duration,
      expiration: expiresIn(duration),
    });
    return stsResponse(
      "GetScopedCredentials",
      `${credentialsXml(credential)}<ScopedPoliciesCount>1</ScopedPoliciesCount><SessionInfo><ScopedSessionId>${serial}</ScopedSessionId><Arn>arn:aws:sts::${caller.accountId}:scoped/e2e</Arn></SessionInfo><SessionTokenSize>900</SessionTokenSize><SessionTokenUtilization>30</SessionTokenUtilization><SourceIdentity>${xml(caller.email as string)}</SourceIdentity>`,
    );
  }

  const stageOfAction: Record<string, Stage> = {
    AssumeRoleWithWebIdentity: "relay",
    AssumeRole: "parent",
    GetScopedCredentials: "child",
  };

  async function sts(req: IncomingMessage, body: Buffer, res: ServerResponse): Promise<void> {
    const form = new URLSearchParams(body.toString());
    const action = form.get("Action") ?? "";
    const call: StsCall = { stage: stageOfAction[action] ?? "relay", accountId: "" };
    stsCalls.push(call);
    try {
      if (req.headers["content-type"] !== "application/x-www-form-urlencoded")
        throw new Reject("ValidationError", 400, "content-type が違う");
      let out: string;
      if (action === "AssumeRoleWithWebIdentity") {
        call.accountId = accountIdOf(form.get("RoleArn") ?? "");
        out = await relayRole(form, call);
      } else {
        const caller = await signer(req, body, "sts");
        call.accountId = caller.accountId;
        if (action === "AssumeRole") out = teamRole(form, caller, call);
        else if (action === "GetScopedCredentials") out = scoped(form, caller, call);
        else throw new Reject("InvalidAction", 400, `未知の Action ${action}`);
      }
      res.setHeader("content-type", "text/xml");
      res.end(out);
    } catch (e) {
      const reject =
        e instanceof Reject ? e : new Reject("InvalidIdentityToken", 400, "擬似 STS の検証が失敗");
      call.error = reject.code;
      if (reject.violation) violations.push(`sts ${action}: ${reject.violation}`);
      res.statusCode = reject.status;
      res.setHeader("content-type", "text/xml");
      res.end(
        `<ErrorResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><Error><Type>${reject.status >= 500 ? "Receiver" : "Sender"}</Type><Code>${reject.code}</Code><Message>${AWS_ERROR_TEXT} arn:aws:iam::${call.accountId}:role/awsbridge</Message></Error><RequestId>e2e-error</RequestId></ErrorResponse>`,
      );
    }
  }

  async function awsMcp(req: IncomingMessage, body: Buffer, res: ServerResponse): Promise<void> {
    let credential: Issued;
    try {
      credential = await signer(req, body, "aws-mcp");
      // 中継と親の認証情報は、上流に出してはいけない
      if (credential.stage !== "child" && credential.stage !== "email")
        throw new Reject("AccessDenied", 403, `${credential.stage} の認証情報が上流に届いた`);
    } catch (e) {
      violations.push(`aws-mcp: ${e instanceof Reject ? e.violation : "検証が失敗"}`);
      res.statusCode = 403;
      res.end();
      return;
    }
    mcpRequests.push({
      method: req.method ?? "",
      credential,
      headers: req.headers,
      body: body.toString(),
    });
    const rpc = JSON.parse(body.toString() || "{}");
    if (rpc.method === "e2e/stream-hold") {
      // 上流が書き続ける SSE。endStreams か、相手の切断で終わる
      res.setHeader("content-type", "text/event-stream");
      const tick = () => res.write("event: message\ndata: {}\n\n");
      tick();
      const timer = setInterval(tick, 50);
      streams.add(res);
      res.on("close", () => {
        clearInterval(timer);
        streams.delete(res);
      });
      return;
    }
    if (rpc.method === "e2e/stream-quiet") {
      // 最初の塊の後は何も書かない SSE。書き込みの失敗では切断が分からない。endStreams か、相手の切断で終わる
      res.setHeader("content-type", "text/event-stream");
      res.write("event: message\ndata: {}\n\n");
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    if (rpc.method === "e2e/header-hold") {
      // 応答のヘッダーを返さない。endStreams か、相手の切断で終わる
      streams.add(res);
      res.on("close", () => streams.delete(res));
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: rpc.id ?? null,
        result: {
          echo: rpc.method ?? null,
          ...(rpc.method === "tools/list"
            ? { tools: [{ name: "call_aws", inputSchema: { type: "object", properties: {} } }] }
            : {}),
        },
      }),
    );
  }

  function accessPolicy(req: IncomingMessage, path: string, res: ServerResponse): void {
    const m = /^\/cf-api\/client\/v4\/accounts\/([^/]+)\/access\/policies\/([^/]+)$/.exec(path);
    const id = m?.[2] ?? "";
    const policy = policies.get(id);
    policyReads.push(id);
    const answer = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET" || m?.[1] !== CF_ACCOUNT_ID) {
      violations.push("cf-api: 読み取りでない要求か、アカウントが違う");
      answer(400, { success: false });
    } else if (req.headers.authorization !== `Bearer ${POLICY_READ_TOKEN}`) {
      answer(403, { success: false });
    } else if (!policy) {
      answer(404, { success: false });
    } else if (policy.down) {
      answer(500, { success: false });
    } else {
      answer(200, {
        success: true,
        result: {
          id,
          decision: "allow",
          include: [
            ...policy.emails.map((email) => ({ email: { email } })),
            ...(policy.extraRules ?? []),
          ],
          exclude: [],
          require: [],
        },
      });
    }
  }

  async function oidcToken(url: URL, res: ServerResponse): Promise<void> {
    if (state.oidcDown) {
      res.statusCode = 500;
      res.end();
      return;
    }
    res.end(
      await new SignJWT({})
        .setProtectedHeader({ alg: "ES256", kid: "e2e-oidc" })
        .setIssuer(OIDC_ISSUER)
        .setSubject(WORKER_SUBJECT)
        .setAudience(url.searchParams.get("aud") ?? "")
        .setIssuedAt()
        .setExpirationTime("300s")
        .sign(oidc.privateKey),
    );
  }

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/cdn-cgi/access/certs") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ keys: [accessJwk] }));
      } else if (url.pathname === "/oidc-token") {
        await oidcToken(url, res);
      } else if (url.pathname.startsWith("/cf-api/")) {
        accessPolicy(req, url.pathname, res);
      } else if (url.pathname === "/sts") {
        await sts(req, await readBody(req), res);
      } else if (url.pathname === "/aws-mcp") {
        await awsMcp(req, await readBody(req), res);
      } else {
        res.statusCode = 404;
        res.end();
      }
    } catch (e) {
      violations.push(`fake: ${(e as Error).name}`);
      res.statusCode = 500;
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  return {
    base,
    state,
    issued,
    stsCalls,
    mcpRequests,
    policyReads,
    violations,
    policies,
    openStreams: () => streams.size,
    endStreams: () => {
      for (const res of streams) res.end();
    },
    /** 次の times 回の呼び出しを、指定のコードで拒否する。 */
    fail(
      stage: Stage,
      code: string,
      status: number,
      when: Failure["when"] = () => true,
      times = 1,
    ) {
      failures.push({ stage, code, status, when, times });
    },
    /** まだ使われていない拒否の指定の数（指定した拒否が実際に起きたかを見る） */
    pendingFailures: () => failures.reduce((n, f) => n + f.times, 0),
    accessJwt(email: string, audience: string): Promise<string> {
      return new SignJWT({ email })
        .setProtectedHeader({ alg: "RS256", kid: "e2e-access" })
        .setIssuer(base)
        .setAudience(audience)
        .setSubject("access-user-id")
        .setIssuedAt()
        .setExpirationTime("1h")
        .sign(access.privateKey);
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

export type Fakes = Awaited<ReturnType<typeof startFakes>>;

/** 生成物のアカウントと、試験で AWS 側に許すチームから、擬似 AWS の信頼を作る。 */
export function trustOf(bundle: TeamsBundle, deniedTeams: string[]): Trust {
  const teams = Object.keys(bundle.teams).filter((t) => !deniedTeams.includes(t));
  return {
    accounts: Object.values(bundle.accounts),
    allowedTeams: { readonly: teams, poweruser: teams },
    identityPattern: /^[a-z0-9._+-]+@example\.com$/,
  };
}
