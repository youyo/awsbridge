// チーム方式の STS 呼び出し: チーム用ロールの AssumeRole（親）と、GetScopedCredentials（子）。
// どちらも地域のエンドポイントに SigV4 署名で送る。失敗の分類は呼ぶ側が StsError の code と status で行う。
import { AwsClient } from "aws4fetch";
import { classifyStsErrorCode, StsError } from "../sts";
import {
  parseAssumeRoleResponse,
  parseScopedCredentialsResponse,
  parseStsError,
  parseStsRequestId,
} from "../sts-xml";
import { SESSION_SECONDS, SESSION_TOKEN_UTILIZATION_WARN } from "./constants";
import type { ChildCredentials, ParentCredentials, RelayCredentials } from "./types";

/** 応答の SourceIdentity が、親を作るときに送った値と違う。親を捨てて拒否すること。 */
export const SOURCE_IDENTITY_MISMATCH = "SourceIdentityMismatch";

/** 親の認証情報。子の応答と突き合わせるために、送った SourceIdentity を持つ。 */
export type TeamParentCredentials = ParentCredentials & {
  sourceIdentity: string;
  requestId?: string;
};
export type TeamChildCredentials = ChildCredentials & { requestId?: string };

interface StsCall {
  region: string;
  /** 既定は https://sts.<region>.amazonaws.com/。E2E で擬似 STS を指すときに上書きする。 */
  endpoint?: string;
  fetch?: typeof fetch;
}

/**
 * 署名して 1 回だけ送り、2xx の本文を返す。
 * リダイレクトは追わず（認証情報を転送先に渡さない）、読めない応答として扱う。
 * AWS のエラーの文面は、漏れないように保持しない。
 */
async function postSigned(
  call: StsCall,
  credentials: RelayCredentials | ParentCredentials,
  params: Record<string, string>,
): Promise<{ status: number; xml: string }> {
  const doFetch = call.fetch ?? fetch;
  let status: number;
  let xml: string;
  try {
    const client = new AwsClient({
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
      sessionToken: credentials.sessionToken,
      service: "sts",
      region: call.region,
      retries: 0,
    });
    const request = await client.sign(
      call.endpoint ?? `https://sts.${call.region}.amazonaws.com/`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...params, Version: "2011-06-15" }).toString(),
        redirect: "manual",
      },
    );
    const res = await doFetch(request);
    status = res.status;
    xml = await res.text();
  } catch {
    throw new StsError("transient", 0);
  }

  if (status >= 200 && status < 300) return { status, xml };
  // 未確認: エラー応答は、2 段目も子の発行も同じ <Error><Code> の形だと想定している。
  const error = status >= 400 ? parseStsError(xml) : undefined;
  if (!error) throw new StsError("transient", status);
  const kind = status >= 500 ? "transient" : classifyStsErrorCode(error.code);
  throw new StsError(kind, status, error.code);
}

/** 中継の認証情報でチーム用ロールを引き受け、親の認証情報を得る。 */
export async function assumeTeamRole(
  o: StsCall & {
    relay: RelayCredentials;
    roleArn: string;
    team: string;
    issueId: string;
    sourceIdentity: string;
  },
): Promise<TeamParentCredentials> {
  // 未確認: web identity から始まるセッションでも、この 2 段目で SourceIdentity を初めて付けられると想定している。
  const { status, xml } = await postSigned(o, o.relay, {
    Action: "AssumeRole",
    RoleArn: o.roleArn,
    RoleSessionName: `awsbridge-${o.team}-${o.issueId}`,
    SourceIdentity: o.sourceIdentity,
    "Tags.member.1.Key": "awsbridge_team",
    "Tags.member.1.Value": o.team,
    DurationSeconds: String(SESSION_SECONDS),
  });
  const parsed = parseAssumeRoleResponse(xml);
  if (!parsed) throw new StsError("transient", status);
  const requestId = parseStsRequestId(xml);
  return {
    stage: "parent",
    accessKeyId: parsed.accessKeyId,
    secretAccessKey: parsed.secretAccessKey,
    sessionToken: parsed.sessionToken,
    expiration: parsed.expiration,
    issueId: o.issueId,
    sourceIdentity: o.sourceIdentity,
    ...(requestId !== undefined && { requestId }),
  };
}

/** 親の認証情報から、Policy で絞った子の認証情報を得る。 */
export async function getScopedCredentials(
  o: StsCall & {
    parent: TeamParentCredentials;
    policy: string;
    durationSeconds: number;
    description: string;
  },
): Promise<TeamChildCredentials> {
  // Policy を省くと AWS は親の権限のまま子を出すので、型に加えて実行時にも拒否する。
  if (typeof o.policy !== "string" || o.policy === "") {
    throw new StsError("forbidden", 0, "MalformedPolicyDocument");
  }
  // 未確認: GetScopedCredentials の署名と応答の形は AssumeRole と同じ作りだと想定している。
  const { status, xml } = await postSigned(o, o.parent, {
    Action: "GetScopedCredentials",
    Policy: o.policy,
    DurationSeconds: String(o.durationSeconds),
    ScopedSessionDescription: o.description,
  });
  const parsed = parseScopedCredentialsResponse(xml);
  if (!parsed) throw new StsError("transient", status);
  if (parsed.sourceIdentity !== undefined && parsed.sourceIdentity !== o.parent.sourceIdentity) {
    throw new StsError("forbidden", status, SOURCE_IDENTITY_MISMATCH);
  }
  const { issueId } = o.parent;
  const utilization = parsed.sessionTokenUtilization;
  if (utilization !== undefined && utilization >= SESSION_TOKEN_UTILIZATION_WARN) {
    console.warn(`sts: session_token_utilization=${utilization} issue_id=${issueId}`);
  }
  const requestId = parseStsRequestId(xml);
  return {
    stage: "child",
    accessKeyId: parsed.accessKeyId,
    secretAccessKey: parsed.secretAccessKey,
    sessionToken: parsed.sessionToken,
    expiration: parsed.expiration,
    issueId,
    ...(requestId !== undefined && { requestId }),
  };
}
