// biome-ignore-all lint/suspicious/noTemplateCurlyInString: テンプレートと用途の ${NAME} を文字列として扱う
// チーム方式の静的な検査（S1〜S14）。例の設定が通ること、1 つずつ壊すとその項目が失敗し、直すと消えることを見る。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildTeamsBundle,
  serializeTeamsBundle,
  type TeamsSources,
} from "../../scripts/teams/lib/build";
import {
  duplicateKeys,
  type Finding,
  formatFinding,
  parseWranglerConfig,
  runStaticChecks,
  type StaticInput,
} from "../../scripts/teams/lib/static-checks";
import { TEAM_TEMPLATE_PATH } from "./cfn";

const root = new URL("../../", import.meta.url).pathname;
const EXAMPLE = join(root, "config/teams.example");
const read = (path: string) => readFileSync(path, "utf8");
const TEMPLATE = read(TEAM_TEMPLATE_PATH);

// biome-ignore lint/suspicious/noExplicitAny: 壊した形を作るために任意の型で扱う
type Any = any;

const TOKENS = [
  { binding: "RELAY_TOKEN_READONLY", audience: "awsbridge-relay-readonly", alg: "ES256" },
  { binding: "RELAY_TOKEN_POWERUSER", audience: "awsbridge-relay-poweruser", alg: "ES256" },
];

const BASE: StaticInput = {
  teams: read(join(EXAMPLE, "teams.json")),
  accounts: read(join(EXAMPLE, "accounts.json")),
  relay: read(join(EXAMPLE, "relay.json")),
  profiles: Object.fromEntries(
    readdirSync(join(EXAMPLE, "profiles")).map((f) => [
      f.replace(/\.json$/, ""),
      read(join(EXAMPLE, "profiles", f)),
    ]),
  ),
  generated: read(join(root, "config/teams.example.generated.json")),
  template: TEMPLATE,
  wrangler: { oidcTokens: TOKENS },
};

/** JSON の 1 ファイルを書き換える。 */
const edit = (source: string | undefined, change: (v: Any) => void): string => {
  const value = JSON.parse(source as string);
  change(value);
  return JSON.stringify(value);
};
const profileText = (name: string, change: (v: Any) => void, input = BASE) => ({
  ...input.profiles,
  [name]: edit(input.profiles[name], change),
});

const sourcesOf = (input: StaticInput): TeamsSources => ({
  teams: JSON.parse(input.teams as string),
  accounts: JSON.parse(input.accounts as string),
  relay: JSON.parse(input.relay as string),
  profiles: Object.fromEntries(
    Object.entries(input.profiles).map(([k, v]) => [k, JSON.parse(v as string)]),
  ),
});
/** 定義を変えた後、teams:build をやり直した状態にする。 */
const rebuilt = (input: StaticInput): StaticInput => ({
  ...input,
  generated: serializeTeamsBundle(buildTeamsBundle(sourcesOf(input)).bundle),
});

const IAM = "arn:aws:iam::111122223333:role";
const PARAMS: Record<string, Record<string, string>> = {
  "prod-app": {
    CloudflareAccountId: "0123456789abcdef0123456789abcdef",
    McpWorkerId: "example-mcp-worker-id",
    ReadOnlyAudience: "awsbridge-relay-readonly",
    AllowedSourceIdentities: "*@example.com",
    ReadOnlyAllowedTeams: "team-a",
    EnablePowerUser: "true",
    PowerUserAudience: "awsbridge-relay-poweruser",
    PowerUserAllowedTeams: "team-a",
    PowerUserPassableEcsTaskRoleArns: `${IAM}/awsbridge-ecs-task-role-1,${IAM}/awsbridge-ecs-task-role-2`,
    PowerUserPassableBedrockServiceRoleArns: `${IAM}/awsbridge-bedrock-job-role-1,${IAM}/awsbridge-bedrock-job-role-2`,
    EmailStackExists: "false",
  },
  "stg-web": {
    CloudflareAccountId: "0123456789abcdef0123456789abcdef",
    McpWorkerId: "example-mcp-worker-id",
    ReadOnlyAudience: "awsbridge-relay-readonly",
    AllowedSourceIdentities: "*@example.com",
    ReadOnlyAllowedTeams: "team-a,team-b",
    EmailStackExists: "false",
  },
};
const paramFile = (values: Record<string, string>) =>
  JSON.stringify(
    Object.entries(values).map(([ParameterKey, ParameterValue]) => ({
      ParameterKey,
      ParameterValue,
    })),
  );
const paramFiles = (change: (p: Any) => void = () => {}) => {
  const p = structuredClone(PARAMS);
  change(p);
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, paramFile(v)]));
};
const WITH_PARAMS: StaticInput = { ...BASE, params: paramFiles() };

const seen: Finding[] = [];
const run = (input: StaticInput) => {
  const result = runStaticChecks(input);
  seen.push(...result.findings);
  return result;
};
const of = (input: StaticInput, level: Finding["level"]) =>
  run(input).findings.filter((f) => f.level === level);
const failedIds = (input: StaticInput) => [...new Set(of(input, "FAIL").map((f) => f.id))].sort();
const reasons = (input: StaticInput, id: string) =>
  of(input, "FAIL")
    .filter((f) => f.id === id)
    .map(formatFinding);

/** WARN のうち、「パラメーターのファイルが無いので見ていない」（S6・S7）を除いたもの。 */
const warnings = (input: StaticInput) =>
  of(input, "WARN").filter(
    (f) => !(["S6", "S7"].includes(f.id) && f.reason.startsWith("パラメーターのファイルが無い")),
  );

describe("例の設定", () => {
  it("FAIL も無く、WARN は見ていない項目だけで、読めない入力も無い", () => {
    const result = run(BASE);
    expect(result.findings.filter((f) => f.level !== "INFO").map((f) => [f.level, f.id])).toEqual([
      ["WARN", "S6"],
      ["WARN", "S7"],
    ]);
    expect(result.unreadable).toBe(false);
  });

  it("パラメーターのファイルを渡しても通る", () => {
    const result = run(WITH_PARAMS);
    expect(result.findings.filter((f) => f.level !== "INFO")).toEqual([]);
    expect(result.unreadable).toBe(false);
  });

  it("パラメーターのファイルが無いときは、S6・S7 を見ていないと WARN で言う", () => {
    const warn = of(BASE, "WARN")
      .map((f) => f.id)
      .sort();
    expect(warn).toEqual(["S6", "S7"]);
    expect(of(BASE, "INFO").map((f) => f.id)).toContain("S10");
    expect(of(WITH_PARAMS, "WARN")).toEqual([]);
  });
});

describe("S1: 設定の規則", () => {
  it("規則に外れると FAIL、直すと消える", () => {
    const broken = {
      ...BASE,
      teams: edit(BASE.teams, (t) => {
        t.teams["team-b"].default = "prod-app_readonly";
      }),
    };
    expect(reasons(broken, "S1")).toEqual([expect.stringContaining("team=team-b")]);
    expect(failedIds(BASE)).toEqual([]);
  });

  it("ビルドできないときは、比べられない S2 も FAIL にする", () => {
    const broken = { ...BASE, accounts: edit(BASE.accounts, (a) => delete a["stg-web"]) };
    expect(failedIds(broken)).toEqual(expect.arrayContaining(["S1", "S2"]));
  });
});

describe("S2: 生成物が定義と一致する", () => {
  it("古い生成物は FAIL", () => {
    const broken = {
      ...BASE,
      profiles: profileText("athena-query", (p) => {
        p.durationSeconds = 60;
      }),
    };
    expect(failedIds(broken)).toEqual(["S2"]);
    expect(failedIds(rebuilt(broken))).toEqual([]);
  });
});

/** 生成物の athena-query の Policy を書き換える。 */
const tamperPolicy = (change: (policy: Any) => void): StaticInput => ({
  ...BASE,
  generated: edit(BASE.generated, (g) => {
    const policy = JSON.parse(g.profiles["athena-query"].policies["prod-app"]);
    change(policy);
    g.profiles["athena-query"].policies["prod-app"] = JSON.stringify(policy);
  }),
});

describe("S3: 展開後の Policy", () => {
  it.each([
    ["固定の Deny が欠けている", (p: Any) => p.Statement.pop()],
    ["固定の Deny が最後でない", (p: Any) => p.Statement.reverse()],
    ["固定の Deny の文字列が違う", (p: Any) => delete p.Statement.at(-1).Condition],
    ["Deny が 2 つある", (p: Any) => p.Statement.unshift(p.Statement.at(-1))],
    ["空の配列がある", (p: Any) => p.Statement[0].Action.splice(0)],
    ["2,048 文字を超える", (p: Any) => p.Statement[0].Action.push(`glue:${"A".repeat(2048)}`)],
  ])("%s と FAIL", (_, change) => {
    expect(failedIds(tamperPolicy(change))).toContain("S3");
    expect(failedIds(BASE)).toEqual([]);
  });

  it("1,843 文字を超えると WARN（FAIL ではない）", () => {
    const long = rebuilt({
      ...BASE,
      profiles: profileText("debug-operations", (p) => {
        p.policy.Statement[0].Action.push(`ecs:${"A".repeat(120)}`);
      }),
    });
    expect(warnings(long).map((f) => f.id)).toEqual(["S3"]);
    expect(failedIds(long)).toEqual([]);
  });
});

describe("S4: 用途の書き方の規則", () => {
  const operations = (change: (statement: Any) => void) => ({
    ...BASE,
    profiles: profileText("debug-operations", (p) => change(p.policy.Statement[0])),
  });

  it.each([
    ["7 つの Deny の Action", (s: Any) => s.Action.push("ssm:GetParameter")],
    ["大小を変えた Deny の Action", (s: Any) => s.Action.push("SSM:getparameter")],
    ["sts", (s: Any) => s.Action.push("sts:GetCallerIdentity")],
    ["IAM の書き込み", (s: Any) => s.Action.push("iam:DeleteRole")],
    ["s3:*", (s: Any) => s.Action.push("s3:*")],
    ["NotAction", (s: Any) => Object.assign(s, { NotAction: ["ec2:Foo"] })],
    ["Sid", (s: Any) => Object.assign(s, { Sid: "x" })],
    ["Allow 以外", (s: Any) => Object.assign(s, { Effect: "Deny" })],
    ["PassRole の *", (s: Any) => s.Action.push("iam:PassRole")],
    ["ViaService の無い kms:Decrypt", (s: Any) => s.Action.push("kms:Decrypt")],
  ])("%s は FAIL", (_, change) => {
    expect(reasons(operations(change), "S4").length).toBeGreaterThan(0);
    expect(failedIds(BASE)).toEqual([]);
  });

  it("生成物だけに入った Action も FAIL", () => {
    const broken = tamperPolicy((p) => p.Statement[0].Action.push("sts:AssumeRole"));
    const found = reasons(broken, "S4");
    expect(found.length).toBeGreaterThan(0);
    for (const line of found) expect(line).toContain("account=prod-app");
  });
});

describe("S5: flags と中身", () => {
  const flagged = (flag: string, value: boolean, name = "debug-operations") =>
    rebuilt({
      ...BASE,
      profiles: profileText(name, (p) => {
        p.flags[flag] = value;
      }),
    });

  it.each([
    ["execute", "debug-operations"],
    ["persistence", "debug-operations"],
    ["cost", "athena-query"],
  ])("%s の Action があるのに false なら FAIL", (flag, name) => {
    const broken = flagged(flag, false, name);
    expect(failedIds(broken)).toEqual(["S5"]);
    expect(reasons(broken, "S5")[0]).toContain(flag);
    expect(failedIds(flagged(flag, true, name))).toEqual([]);
  });

  it.each([
    ["delete", "ec2:TerminateInstances"],
    ["delete", "s3:DeleteObject"],
    ["externalShare", "s3:PutBucketPolicy"],
    ["externalShare", "rds:ModifyDBSnapshotAttribute"],
    ["externalShare", "lambda:AddPermission"],
    ["cost", "sagemaker:InvokeEndpointWithResponseStream"],
    ["execute", "codebuild:StartBuild"],
    ["persistence", "scheduler:CreateSchedule"],
    ["persistence", "batch:CreateExportJob"],
  ])("%s: %s があるのに false なら FAIL", (flag, action) => {
    // その flag が false の定義に足す
    const name = flag === "cost" ? "debug-operations" : "athena-query";
    const broken = {
      ...BASE,
      profiles: profileText(name, (p) => p.policy.Statement[0].Action.push(action)),
    };
    expect(reasons(broken, "S5").join("\n")).toContain(flag);
  });

  it("ssm:TerminateSession は delete に数えない", () => {
    expect(failedIds(BASE)).toEqual([]);
    expect(JSON.stringify(BASE.profiles["debug-execution"])).toContain("ssm:TerminateSession");
  });

  it("flag が true で該当の Action が無ければ INFO", () => {
    const info = of(flagged("delete", true), "INFO").filter((f) => f.id === "S5");
    expect(info.map(formatFinding)).toEqual([expect.stringContaining("delete")]);
  });
});

describe("S6: PassRole の ARN がロール側にある", () => {
  it("ロール側の値に無い ARN は FAIL、足すと消える", () => {
    const broken = {
      ...BASE,
      params: paramFiles((p) => {
        p["prod-app"].PowerUserPassableEcsTaskRoleArns = `${IAM}/awsbridge-ecs-task-role-1`;
      }),
    };
    expect(failedIds(broken)).toEqual(["S6"]);
    expect(reasons(broken, "S6")[0]).toContain("account=prod-app");
    expect(failedIds(WITH_PARAMS)).toEqual([]);
  });
});

describe("S7: テンプレートの許可チーム", () => {
  it.each([
    ["readonly の不足", "stg-web", "ReadOnlyAllowedTeams", "team-a"],
    ["readonly の余分", "prod-app", "ReadOnlyAllowedTeams", "team-a,team-b"],
    ["poweruser の余分", "prod-app", "PowerUserAllowedTeams", "team-a,team-b"],
  ])("%s は FAIL、直すと消える", (_, account, name, value) => {
    const broken = {
      ...BASE,
      params: paramFiles((p) => {
        p[account][name] = value;
      }),
    };
    expect(failedIds(broken)).toEqual(["S7"]);
    expect(reasons(broken, "S7")[0]).toContain(`account=${account}`);
    expect(failedIds(WITH_PARAMS)).toEqual([]);
  });

  it("enablePowerUser と EnablePowerUser が違えば FAIL", () => {
    const broken = {
      ...BASE,
      params: paramFiles((p) => {
        p["stg-web"].EnablePowerUser = "true";
        p["stg-web"].PowerUserAudience = "awsbridge-relay-poweruser";
        p["stg-web"].PowerUserAllowedTeams = "team-a";
      }),
    };
    expect(failedIds(broken)).toContain("S7");
  });

  it.each([
    ["アカウントのファイルが無い", () => ({ "prod-app": paramFiles()["prod-app"] }), true],
    ["JSON ではない", () => ({ ...paramFiles(), "stg-web": "{" }), true],
    ["形が違う", () => ({ ...paramFiles(), "stg-web": '{"a":"b"}' }), true],
    ["知らないアカウントのファイル", () => ({ ...paramFiles(), other: "[]" }), false],
    [
      "テンプレートが受け付けない",
      () => paramFiles((p) => Object.assign(p["stg-web"], { RelayStop: "all" })),
      false,
    ],
  ])("%s は FAIL", (_, params, unreadable) => {
    const result = run({ ...BASE, params: params() });
    expect(result.findings.filter((f) => f.level === "FAIL").map((f) => f.id)).toContain("S7");
    expect(result.unreadable).toBe(unreadable);
  });
});

describe("S8: aud・パス・ロール名の一致", () => {
  const withTokens = (tokens: Any) => ({ ...BASE, wrangler: { oidcTokens: tokens } });

  it.each([
    ["aud が違う", [{ ...TOKENS[0], audience: "other" }, TOKENS[1]]],
    ["バインディングが足りない", [TOKENS[0]]],
    ["余分なバインディング", [...TOKENS, { binding: "OTHER", audience: "x", alg: "ES256" }]],
    ["同じバインディングが 2 つ", [...TOKENS, TOKENS[0]]],
    ["alg が違う", [{ ...TOKENS[0], alg: "RS256" }, TOKENS[1]]],
    ["oidc_tokens が無い", undefined],
  ])("%s と FAIL、直すと消える", (_, tokens) => {
    expect(failedIds(withTokens(tokens))).toEqual(["S8"]);
    expect(failedIds(withTokens(TOKENS))).toEqual([]);
  });

  it("poweruser をどのチームにも与えない構成では、poweruser のバインディングは余分", () => {
    const readonlyOnly = rebuilt({
      ...BASE,
      teams: edit(BASE.teams, (t) => {
        t.teams["team-a"].grants = { "prod-app": ["readonly"], "stg-web": ["readonly"] };
      }),
    });
    expect(failedIds(readonlyOnly)).toEqual(["S8"]);
    expect(failedIds({ ...readonlyOnly, wrangler: { oidcTokens: [TOKENS[0]] } })).toEqual([]);
  });

  it("relay.json のパスがテンプレートの値と違えば FAIL", () => {
    const moved = rebuilt({
      ...BASE,
      relay: edit(BASE.relay, (r) => {
        r.path = "other";
      }),
    });
    expect(failedIds(moved)).toEqual(["S8"]);
    // そのパスでスタックを置くと分かれば通る
    const params = paramFiles((p) => {
      p["prod-app"].RolePath = "other";
      p["stg-web"].RolePath = "other";
    });
    const ecs = params["prod-app"]?.replaceAll(":role/awsbridge-", ":role/awsbridge-");
    expect(failedIds({ ...moved, params: { ...params, "prod-app": ecs as string } })).toEqual([]);
  });

  it.each([
    ["McpWorkerId", "other-worker"],
    ["ReadOnlyAudience", "other-aud"],
    ["ReadOnlyTeamRoleName", "other-role"],
    ["AllowedSourceIdentities", "*@example.org"],
    ["CloudflareAccountId", "f".repeat(32)],
  ])("パラメーターの %s が relay.json と違えば FAIL", (name, value) => {
    const broken = {
      ...BASE,
      params: paramFiles((p) => {
        p["stg-web"][name] = value;
      }),
    };
    expect(failedIds(broken)).toEqual(["S8"]);
    expect(reasons(broken, "S8")[0]).toContain(name);
  });
});

/** テンプレートの文字列を 1 か所書き換える（目印が無ければ試験の誤り）。 */
const template = (from: string, to: string): StaticInput => {
  expect(TEMPLATE.includes(from), from).toBe(true);
  return { ...BASE, template: TEMPLATE.replace(from, to) };
};

describe("S9: テンプレートの権限", () => {
  it.each([
    [
      "7 つの Deny の Action が欠けている",
      "        - cloudtrail:StopLogging\n",
      "",
      "DenyTrailTamper",
    ],
    [
      "MCP 外の Deny の除外が増えている",
      "                  - sts:GetScopedCredentials\n                Resource",
      "                  - sts:GetScopedCredentials\n                  - s3:GetObject\n                Resource",
      "DenyOutsideAwsMcp",
    ],
    [
      "IfExists がある",
      'StringNotEquals:\n                    "aws:CalledViaAWSMCP"',
      'StringNotEqualsIfExists:\n                    "aws:CalledViaAWSMCP"',
      "IfExists",
    ],
    [
      "Administrator がある",
      "policy/ReadOnlyAccess",
      "policy/AdministratorAccess",
      "Administrator",
    ],
    [
      "PowerUserAccess が readonly にある",
      "policy/ReadOnlyAccess",
      "policy/PowerUserAccess",
      "管理ポリシー",
    ],
    ["poweruser が既定で有効", 'Default: "false"', 'Default: "true"', "EnablePowerUser"],
    ["停止が既定で有効", "Default: none", "Default: chain", "RelayStop"],
    [
      "失効が既定で有効",
      'RevokeIssuedBefore:\n    Type: String\n    Default: ""',
      'RevokeIssuedBefore:\n    Type: String\n    Default: "2026-01-01T00:00:00Z"',
      "RevokeIssuedBefore",
    ],
    [
      "想定外の Allow",
      "Action: sts:GetScopedCredentials\n                Resource",
      "Action: s3:GetObject\n                Resource",
      "AwsbridgeGetScopedCredentials",
    ],
  ])("%s と FAIL、直すと消える", (_, from, to, mark) => {
    expect(reasons(template(from, to), "S9").join("\n")).toContain(mark);
    expect(failedIds(BASE)).toEqual([]);
  });

  it("底の Deny を消したテンプレートは INFO で言うだけ", () => {
    const start = TEMPLATE.indexOf("  PowerUserFloorDeniesPolicy:");
    const end = TEMPLATE.indexOf("  RelayStopPolicy:");
    const without = { ...BASE, template: TEMPLATE.slice(0, start) + TEMPLATE.slice(end) };
    expect(failedIds(without)).toEqual([]);
    expect(of(without, "INFO").map((f) => f.id)).toContain("S9");
  });

  it("展開できないテンプレートは合格にしない", () => {
    const broken = template("Fn::FindInMap: [DenyActions, TrailTamper", "Fn::Unknown: [x, y");
    expect(failedIds(broken)).toEqual(expect.arrayContaining(["S9", "S10", "S13"]));
  });
});

describe("S10: ポリシーの文字数", () => {
  const manyTeams = (count: number) => {
    const ids = Array.from({ length: count }, (_, i) => `team-${String(i).padStart(11, "0")}`);
    return rebuilt({
      ...BASE,
      teams: edit(BASE.teams, (t) => {
        for (const [i, id] of ids.entries())
          t.teams[id] = {
            access: { accountId: "a", appId: `app-${i}`, aud: `aud-${i}`, policyId: `p-${i}` },
            default: "stg-web_readonly",
            grants: { "stg-web": ["readonly"] },
          };
      }),
    });
  };

  it("信頼ポリシーが 2,048 文字を超えると FAIL、減らすと消える", () => {
    const broken = manyTeams(100);
    expect(failedIds(broken)).toEqual(["S10"]);
    expect(reasons(broken, "S10")[0]).toContain("account=stg-web");
    expect(failedIds(manyTeams(3))).toEqual([]);
  });

  it("上限の 90% を超えると WARN", () => {
    const warned = [60, 65, 68, 70, 72]
      .map(manyTeams)
      .find((input) => failedIds(input).length === 0 && warnings(input).length > 0);
    expect(warned).toBeDefined();
    expect(warnings(warned as StaticInput).map((f) => f.id)).toEqual(["S10"]);
  });
});

describe("S11: 広い読み取り", () => {
  const broad = (action: string, resource: string) =>
    rebuilt({
      ...BASE,
      profiles: profileText("debug-operations", (p) =>
        p.policy.Statement.push({ Effect: "Allow", Action: [action], Resource: resource }),
      ),
    });

  it.each([
    ["s3:GetObject", "*"],
    ["s3:ListBucket", "arn:aws:s3:::*"],
    ["kms:DescribeKey", "arn:aws:kms:*:111122223333:key/*"],
    ["s3:ListBucket", "arn:aws:s3:::prod-*"],
    ["s3:GetObject", "arn:aws:s3:::prod-*/*"],
    ["s3:GetObject", "arn:aws:s3:::*-logs/reports/x.csv"],
    ["s3:ListBucket", "arn:aws:s3:::prod-dat?"],
  ])("%s の Resource が %s なら WARN", (action, resource) => {
    expect(warnings(broad(action, resource)).map((f) => f.id)).toEqual(["S11"]);
    expect(failedIds(broad(action, resource))).toEqual([]);
  });

  it.each(["arn:aws:s3:::example-data/*", "arn:aws:s3:::example-data/logs-?/*"])(
    "バケットを限っていれば出ない（%s）",
    (resource) => {
      expect(warnings(broad("s3:GetObject", resource))).toEqual([]);
    },
  );

  it("アカウントの値でバケット名を広げても WARN（FAIL にはしない）", () => {
    const input = rebuilt({
      ...BASE,
      accounts: edit(BASE.accounts, (a) => {
        a["prod-app"].values.ATHENA_DATA_BUCKET_ARNS = ["arn:aws:s3:::prod-*"];
      }),
    });
    expect(failedIds(input)).toEqual([]);
    expect(warnings(input).map((f) => [f.id, f.account])).toContainEqual(["S11", "prod-app"]);
  });
});

describe("S12: セッション名と説明の長さ", () => {
  const renamed = (id: string) => ({
    ...BASE,
    teams: edit(BASE.teams, (t) => {
      t.teams[id] = t.teams["team-b"];
      delete t.teams["team-b"];
    }),
  });

  it("セッション名が 64 文字を超えると FAIL", () => {
    expect(failedIds(renamed("t".repeat(22)))).toContain("S12");
    expect(failedIds(renamed("t".repeat(21)))).not.toContain("S12");
    expect(failedIds(BASE)).toEqual([]);
  });

  it("説明が 256 文字を超える用途の名前は FAIL", () => {
    const broken = {
      ...BASE,
      profiles: { ...BASE.profiles, ["p".repeat(224)]: BASE.profiles["athena-query"] },
    };
    expect(failedIds(broken)).toContain("S12");
  });
});

describe("S13: aud の条件の演算子", () => {
  const AUD = '"oidc.cloudflare.com/accounts/${CloudflareAccountId}:aud": "${ReadOnlyAudience}"';
  const trustAud = `"StringEquals": {\n                      ${AUD}`;
  const denyAud = `"StringNotEquals": {\n                          ${AUD}`;

  it.each([
    ["信頼が StringLike", trustAud, trustAud.replace("StringEquals", "StringLike")],
    ["信頼が IfExists", trustAud, trustAud.replace("StringEquals", "StringEqualsIfExists")],
    ["境目の Deny が StringEquals", denyAud, denyAud.replace("StringNotEquals", "StringEquals")],
    ["信頼に aud の条件が無い", `${AUD},\n                      "aws:Req`, '"aws:Req'],
    ["値にワイルドカード", AUD, AUD.replace("${ReadOnlyAudience}", "aud-*")],
    [
      "中継ロールの信頼に aud の条件が無い",
      '"oidc.cloudflare.com/accounts/${CloudflareAccountId}:aud": ["${Audiences}"],',
      "",
    ],
  ])("%s と FAIL、直すと消える", (_, from, to) => {
    expect(failedIds(template(from, to))).toContain("S13");
    expect(failedIds(BASE)).toEqual([]);
  });
});

describe("S14: 同じ鍵が 2 回ある入力", () => {
  const twice = (source: string | undefined, key: string) =>
    (source as string).replace("{", `{ "${key}": 1,`);

  it.each([
    ["teams", "teams"],
    ["accounts", "prod-app"],
    ["relay", "path"],
  ] as const)("%s は FAIL、直すと消える", (name, key) => {
    const broken = { ...BASE, [name]: twice(BASE[name], key) };
    expect(failedIds(broken)).toEqual(["S14"]);
    expect(reasons(broken, "S14")[0]).toContain(key);
    expect(failedIds(BASE)).toEqual([]);
  });

  it("用途と、書き方を変えた同じ鍵も見つける", () => {
    const source = BASE.profiles["athena-query"] as string;
    const broken = {
      ...BASE,
      profiles: { ...BASE.profiles, "athena-query": source.replace("{", '{ "n\\u0061me": "x",') },
    };
    expect(failedIds(broken)).toEqual(["S14"]);
  });

  it("入れ子の別のオブジェクトの同じ鍵と、値の中の記号は数えない", () => {
    expect(duplicateKeys('{"a":{"x":1},"b":{"x":"{\\"x\\":1,"},"c":[{"x":1},{"x":2}]}')).toEqual(
      [],
    );
    expect(duplicateKeys('{"a":[{"x":1,"x":2}]}')).toEqual(["x"]);
  });
});

describe("読めない入力", () => {
  it.each(["teams", "accounts", "relay", "generated", "template", "wrangler"] as const)(
    "%s が読めなければ FAIL にし、合格と数えない",
    (name) => {
      const result = run({ ...BASE, [name]: undefined });
      expect(result.unreadable).toBe(true);
      expect(result.findings.some((f) => f.level === "FAIL")).toBe(true);
    },
  );

  it.each(["teams", "generated"] as const)("%s が JSON でなければ同じ", (name) => {
    const result = run({ ...BASE, [name]: "{" });
    expect(result.unreadable).toBe(true);
    expect(result.findings.some((f) => f.level === "FAIL")).toBe(true);
  });

  it("用途の定義が 1 つ読めなければ同じ", () => {
    const result = run({ ...BASE, profiles: { ...BASE.profiles, "athena-query": undefined } });
    expect(result.unreadable).toBe(true);
    expect(result.findings.some((f) => f.level === "FAIL")).toBe(true);
  });
});

describe("parseWranglerConfig", () => {
  const source = `{
    // コメント
    "alias": { "awsbridge:teams": "./config/teams.generated.json" },
    "oidc_tokens": [{ "binding": "TOP" }],
    "env": { "prod": { "oidc_tokens": [{ "binding": "PROD" }] } },
  }`;

  it("環境を指定しなければ一番上の oidc_tokens", () => {
    expect(parseWranglerConfig(source, "")).toEqual({
      oidcTokens: [{ binding: "TOP" }],
      teamsAlias: "./config/teams.generated.json",
    });
  });

  it("名前つきの環境は一番上を引き継がない", () => {
    expect(parseWranglerConfig(source, "prod").oidcTokens).toEqual([{ binding: "PROD" }]);
  });

  it("ほかの環境だけがある設定で、無い環境を指定したら失敗", () => {
    expect(() => parseWranglerConfig(source, "dev")).toThrow();
  });

  it("env の節が無ければ一番上を使う", () => {
    expect(parseWranglerConfig('{"oidc_tokens": []}', "dev").oidcTokens).toEqual([]);
  });

  it("壊れた JSONC は失敗", () => {
    expect(() => parseWranglerConfig('{"a": ', "")).toThrow();
  });
});

describe("出力", () => {
  it("1 件を 1 行にする", () => {
    expect(
      formatFinding({ level: "FAIL", id: "S7", team: "team-a", account: "prod-app", reason: "x" }),
    ).toBe("FAIL S7 team=team-a account=prod-app: x");
    expect(formatFinding({ level: "INFO", id: "S6", reason: "y" })).toBe("INFO S6: y");
  });

  // この前の試験で出た指摘をまとめて見るので、最後に置く
  it("どの指摘にも ARN・アカウント ID・email が出ない", () => {
    expect(seen.length).toBeGreaterThan(50);
    const text = seen.map(formatFinding).join("\n");
    expect(text).not.toMatch(/arn:|\d{12}|@|0123456789abcdef/);
    expect(text).not.toContain("\nFAIL undefined");
    for (const line of text.split("\n")) expect(line).toMatch(/^(FAIL|WARN|INFO) S\d+[ :]/);
  });
});
