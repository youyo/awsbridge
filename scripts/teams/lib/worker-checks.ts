// 配置済みの Worker の状態の検査（W1〜W3）。いま流量を受けている版のすべてを見る。
// 読めないもの・知らない形は FAIL にする。
import {
  array,
  need,
  object,
  readSnapshotFile,
  SnapshotError,
  shownName,
  string,
} from "./aws-checks";
import { accountTeams, type Finding, relayValues, type SnapshotCheckInput } from "./static-checks";

// biome-ignore lint/suspicious/noExplicitAny: 外から来る任意の形を、下で確かめながら読む
type Json = any;

const DURABLE_OBJECTS = {
  TEAM_MEMBERSHIP: "TeamMembership",
  ACCOUNT_LIMIT: "AccountLimit",
};
const SECRET_NAME = "ACCESS_POLICY_READ_TOKEN";

interface Deployed {
  scriptName: string;
  workerId: unknown;
  /** 流量を受けている版ごとのバインディング */
  versions: Json[][];
}

function readWorker(dir: string, accountId: string): Deployed {
  const file = readSnapshotFile(dir, "worker", "worker");
  need(file.accountId === accountId, "別のアカウントの snapshot ");
  const deployments = array(object(file.deployments, "配置の一覧").deployments, "配置の一覧");
  // 先頭が今の配置
  const active = array(object(deployments[0], "配置").versions, "配置の版");
  need(active.length > 0, "配置の版が無い");
  const details = object(file.versions, "版の詳細");
  return {
    scriptName: string(file.scriptName, "Worker の名前"),
    workerId: object(file.worker, "Worker ").id,
    versions: active.map((v) => {
      const id = string(object(v, "配置の版").version_id, "版の ID ");
      const resources = object(object(details[id], "版の詳細").resources, "版の詳細");
      return array(resources.bindings, "バインディングの一覧").map((b) =>
        object(b, "バインディング"),
      );
    }),
  };
}

/** W1: oidc_tokens の aud と DO のバインディング。 */
function bindingDifferences(
  bindings: Json[],
  audiences: Map<string, string>,
  scriptName: string,
): string[] {
  const found: string[] = [];
  const tokens = bindings.filter((b) => b.type === "oidc_token");
  for (const token of tokens) {
    const name = shownName(String(token.name));
    const audience = audiences.get(token.name);
    if (audience === undefined) found.push(`余分な oidc_token がある（${name}）`);
    else {
      if (token.audience !== audience) found.push(`${name} の aud が設定と違う`);
      // alg は省くと ES256
      if (token.alg !== undefined && token.alg !== "ES256")
        found.push(`${name} の alg が ES256 ではない`);
    }
  }
  for (const name of audiences.keys())
    if (tokens.filter((t) => t.name === name).length !== 1)
      found.push(`oidc_token の ${name} がちょうど 1 つではない`);
  for (const [name, className] of Object.entries(DURABLE_OBJECTS)) {
    const bound = bindings.find((b) => b.name === name);
    if (
      bound?.type !== "durable_object_namespace" ||
      bound.class_name !== className ||
      (bound.script_name !== undefined && bound.script_name !== scriptName)
    )
      found.push(`Durable Object の ${name} が、この Worker の ${className} ではない`);
  }
  return found;
}

export function checkWorker(input: SnapshotCheckInput): Finding[] {
  const found = new Map<string, Finding>();
  const fail = (id: string, reason: string) => {
    found.set(`${id} ${reason}`, { level: "FAIL", id, reason });
  };
  const failAll = (reason: string) => {
    for (const id of ["W1", "W2", "W3"]) fail(id, reason);
    return [...found.values()];
  };

  let audiences: Map<string, string>;
  let workerId: string;
  let accountId: string;
  try {
    need(input.sources, "設定を読めない");
    const sources = input.sources as NonNullable<typeof input.sources>;
    const relay = relayValues(sources.relay);
    const poweruser = [...accountTeams(sources).values()].some((a) => a.teams.poweruser.length > 0);
    audiences = new Map([
      ["RELAY_TOKEN_READONLY", relay.audiences.readonly],
      ...(poweruser ? ([["RELAY_TOKEN_POWERUSER", relay.audiences.poweruser]] as const) : []),
    ]);
    workerId = relay.workerId;
    accountId = relay.cloudflareAccountId;
  } catch {
    return failAll("設定を読めないので確かめられない");
  }

  let worker: Deployed;
  try {
    worker = readWorker(input.snapshotDir, accountId);
  } catch (e) {
    const reason =
      e instanceof SnapshotError ? e.message : `検査の途中の失敗（${(e as Error).name}）`;
    return failAll(`${reason}ので確かめられない`);
  }

  // 未確認: 版の詳細の API が、oidc_tokens の aud をバインディングとして返すことに頼っている
  for (const bindings of worker.versions) {
    for (const difference of bindingDifferences(bindings, audiences, worker.scriptName))
      fail("W1", difference);
    if (!bindings.some((b) => b.type === "secret_text" && b.name === SECRET_NAME))
      fail("W3", `秘密の ${SECRET_NAME} が無い`);
  }
  if (worker.workerId !== workerId) fail("W2", "Worker の ID が relay.json の workerId と違う");

  return [...found.values()].sort((a, b) => a.id.localeCompare(b.id));
}
