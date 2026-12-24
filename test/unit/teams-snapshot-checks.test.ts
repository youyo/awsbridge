// 実状態の検査（A・C・W）。固定の snapshot を 1 か所ずつ壊して、その項目だけが出て、直すと消えることを見る。
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { checkAccess } from "../../scripts/teams/lib/access-checks";
import { checkAws } from "../../scripts/teams/lib/aws-checks";
import type { TeamsSources } from "../../scripts/teams/lib/build";
import {
  TEAM_STACK_PARAMETERS,
  trimAccess,
  trimAws,
  trimWorker,
} from "../../scripts/teams/lib/snapshot-fields";
import { type Finding, formatFinding } from "../../scripts/teams/lib/static-checks";
import { loadTeamTemplate } from "../../scripts/teams/lib/template";
import { checkWorker } from "../../scripts/teams/lib/worker-checks";
import {
  ACCOUNT_IDS,
  type Any,
  accessSnapshot,
  awsSnapshot,
  CF_ACCOUNT,
  CF_HOST,
  cleanup,
  EMAIL_HOST,
  emailRole,
  inlineOf,
  MEMBERS,
  PROVIDER,
  parameterFile,
  ROLE,
  roleOf,
  type Snapshot,
  snapshot,
  sources,
  stackParameters,
  statementOf,
  workerBindings,
  writeSnapshot,
} from "./teams-snapshot-fixture";

afterAll(cleanup);

const NOW = Date.parse("2026-06-01T00:00:00Z");
const seen: Finding[] = [];

type Params = Record<string, string | undefined>;

function run(s: Snapshot, src: TeamsSources | undefined, params?: Params) {
  const input = {
    snapshotDir: writeSnapshot(s),
    sources: src,
    ...(params === undefined ? {} : { params }),
  };
  const findings = [
    ...checkAws(input, { now: () => NOW }),
    ...checkAccess(input),
    ...checkWorker(input),
  ];
  seen.push(...findings);
  return findings;
}

function check(s: Snapshot, src: TeamsSources | undefined = sources(), params?: Params) {
  const findings = run(s, src, params);
  // teams:collect が項目を絞って保存した形でも、同じ指摘が出る（絞ったせいで検査が緩まない）
  expect(run(collected(s), src, params)).toEqual(findings);
  return findings;
}

/** teams:collect が保存する形。 */
function collected(s: Snapshot): Snapshot {
  const trimmed = (file: Any, trim: (body: Any) => object) =>
    file && {
      ...Object.fromEntries(
        ["snapshot", "kind", "formatVersion", "errors"]
          .filter((k) => Object.hasOwn(file, k))
          .map((k) => [k, file[k]]),
      ),
      ...trim(file),
    };
  const all = (files: Record<string, Any>, trim: (body: Any) => object) =>
    Object.fromEntries(Object.entries(files).map(([k, v]) => [k, trimmed(v, trim)]));
  return {
    aws: all(s.aws, trimAws),
    access: all(s.access, trimAccess),
    worker: trimmed(s.worker, trimWorker),
  };
}

/** FAIL を「ID アカウントかチーム」にして、重なりを除く。 */
const failed = (findings: Finding[]) =>
  [
    ...new Set(
      findings
        .filter((f) => f.level === "FAIL")
        .map((f) => [f.id, f.account ?? f.team].filter(Boolean).join(" ")),
    ),
  ].sort();

const reasons = (findings: Finding[], id: string) =>
  findings
    .filter((f) => f.id === id && f.level === "FAIL")
    .map(formatFinding)
    .join("\n");

const RELAY = "awsbridge-relay";
const RO = "awsbridge-team-readonly";
const PU = "awsbridge-team-poweruser";
const audKey = `${CF_HOST}:aud`;

/** 壊すと expected の FAIL だけが出て（直した状態は baseline で確かめる）、理由に names が出る。 */
function breaks(
  change: (s: Snapshot) => void,
  expected: string[],
  names: string[] = [],
  src?: TeamsSources,
) {
  const s = snapshot();
  change(s);
  const findings = check(s, src);
  expect(failed(findings), findings.map(formatFinding).join("\n")).toEqual([...expected].sort());
  const text = findings.map(formatFinding).join("\n");
  for (const name of names) expect(text).toContain(name);
  return findings;
}

describe("直した状態（baseline）", () => {
  it("FAIL が無い。WARN は email 方式との重なりを宣言したチームの C6 だけ", () => {
    const findings = check(snapshot());
    expect(failed(findings), findings.map(formatFinding).join("\n")).toEqual([]);
    expect(findings.filter((f) => f.level === "WARN").map((f) => [f.id, f.team])).toEqual([
      ["C6", "team-a"],
    ]);
  });

  it.each(["readonly", "poweruser", "chain"])(
    "停止中（RelayStop=%s）の正しい形は FAIL が無い。失効を置いた形も同じ",
    (stop) => {
      const s = snapshot();
      for (const alias of ["prod-app", "stg-web"]) {
        if (alias === "stg-web" && stop === "poweruser") continue;
        s.aws[alias] = awsSnapshot(alias, {
          RelayStop: stop,
          RevokeIssuedBefore: "2026-05-01T00:00:00Z",
        });
      }
      const findings = check(s);
      expect(failed(findings), findings.map(formatFinding).join("\n")).toEqual([]);
    },
  );
});

describe("11.6-1・2: aud の条件", () => {
  const trust = (s: Snapshot, name = RO) =>
    roleOf(s, "prod-app", name).AssumeRolePolicyDocument.Statement[0];

  it("チーム用ロールの信頼に aud の条件が無い → A5", () => {
    breaks((s) => delete trust(s).Condition.StringEquals[audKey], ["A5 prod-app"], [RO]);
  });

  it.each(["StringLike", "StringEqualsIfExists"])("aud の条件が %s → A5", (operator) => {
    breaks(
      (s) => {
        const c = trust(s).Condition;
        c[operator] = { ...c[operator], [audKey]: c.StringEquals[audKey] };
        delete c.StringEquals[audKey];
      },
      ["A5 prod-app"],
      [RO],
    );
  });

  it("別の種類の aud → A5", () => {
    breaks(
      (s) => {
        trust(s).Condition.StringEquals[audKey] = "awsbridge-relay-poweruser";
      },
      ["A5 prod-app"],
      [RO],
    );
  });

  it("境目の Deny が StringEquals → A4", () => {
    breaks(
      (s) => {
        const deny = statementOf(
          roleOf(s, "prod-app", RELAY),
          "AwsbridgeRelay",
          "DenyReadonlyRoleForOtherAud",
        );
        deny.Condition = { StringEquals: deny.Condition.StringNotEquals };
      },
      ["A4 prod-app"],
      [RELAY],
    );
  });
});

describe("11.6-3: 中継ロールの権限", () => {
  it("種類ごとの Deny が無い → A4", () => {
    breaks(
      (s) => {
        const doc = inlineOf(roleOf(s, "prod-app", RELAY), "AwsbridgeRelay");
        doc.Statement = doc.Statement.filter((x: Any) => x.Sid !== "DenyPoweruserRoleForOtherAud");
      },
      ["A4 prod-app"],
      [RELAY],
    );
  });

  it("対象の ARN が 1 つ足りない → A4", () => {
    breaks(
      (s) => {
        statementOf(
          roleOf(s, "prod-app", RELAY),
          "AwsbridgeRelay",
          "DenyAssumeOutsideApproved",
        ).NotResource = [ROLE("prod-app", RO)];
      },
      ["A4 prod-app"],
      [RELAY],
    );
  });

  it("中継ロールに管理ポリシー、余分なインライン → A4", () => {
    breaks(
      (s) => {
        roleOf(s, "prod-app", RELAY).AttachedManagedPolicies.push({
          PolicyName: "ReadOnlyAccess",
          PolicyArn: "arn:aws:iam::aws:policy/ReadOnlyAccess",
        });
      },
      ["A4 prod-app"],
      [RELAY],
    );
    breaks(
      (s) =>
        roleOf(s, "stg-web", RELAY).RolePolicyList.push({
          PolicyName: "extra",
          PolicyDocument: { Version: "2012-10-17", Statement: [] },
        }),
      ["A4 stg-web"],
      [RELAY],
    );
  });
});

describe("11.6-4: プロバイダーを信頼するロール", () => {
  it("同じプロバイダーを信頼する手作りのロール → A2", () => {
    breaks(
      (s) =>
        s.aws["prod-app"].authorizationDetails.RoleDetailList.push({
          Path: "/",
          RoleName: "hand-made",
          Arn: ROLE("prod-app", "hand-made", ""),
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: { Federated: PROVIDER("prod-app") },
                Action: "sts:AssumeRoleWithWebIdentity",
              },
            ],
          },
          RolePolicyList: [],
          AttachedManagedPolicies: [],
        }),
      ["A2 prod-app"],
      ["hand-made"],
    );
  });

  it("1 段目の信頼が StringLike → A3", () => {
    breaks(
      (s) => {
        const statement = roleOf(s, "prod-app", RELAY).AssumeRolePolicyDocument.Statement[0];
        statement.Condition = { StringLike: statement.Condition.StringEquals };
      },
      ["A3 prod-app"],
      [RELAY],
    );
  });
});

describe("11.6-5: 中継ロールを信頼するロール、置かない種類", () => {
  it("中継ロールを信頼する余分なロール → A5", () => {
    breaks(
      (s) =>
        s.aws["stg-web"].authorizationDetails.RoleDetailList.push({
          Path: "/",
          RoleName: "extra-target",
          Arn: ROLE("stg-web", "extra-target", ""),
          AssumeRolePolicyDocument: {
            Version: "2012-10-17",
            Statement: [
              {
                Effect: "Allow",
                Principal: { AWS: ROLE("stg-web", RELAY) },
                Action: "sts:AssumeRole",
              },
            ],
          },
          RolePolicyList: [],
          AttachedManagedPolicies: [],
        }),
      ["A5 stg-web"],
      ["extra-target"],
    );
  });

  it("poweruser を置かないアカウントに poweruser の aud → A3・A8", () => {
    breaks(
      (s) => {
        const condition = roleOf(s, "stg-web", RELAY).AssumeRolePolicyDocument.Statement[0]
          .Condition;
        condition.StringEquals[audKey] = ["awsbridge-relay-readonly", "awsbridge-relay-poweruser"];
      },
      ["A3 stg-web", "A8 stg-web"],
      [RELAY],
    );
  });

  it("poweruser を置かないアカウントのプロバイダーに poweruser の aud → A1・A8", () => {
    breaks(
      (s) =>
        s.aws["stg-web"].providers[PROVIDER("stg-web")].ClientIDList.push(
          "awsbridge-relay-poweruser",
        ),
      ["A1 stg-web", "A8 stg-web"],
    );
  });

  it("poweruser を置かないアカウントに poweruser のロール → A8", () => {
    breaks(
      (s) =>
        s.aws["stg-web"].authorizationDetails.RoleDetailList.push({
          Path: "/awsbridge/",
          RoleName: PU,
          Arn: ROLE("stg-web", PU),
          AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [] },
          RolePolicyList: [],
          AttachedManagedPolicies: [],
        }),
      ["A8 stg-web"],
      [PU],
    );
  });
});

describe("11.6-6: チーム用ロールの権限", () => {
  it("7 つの Deny の 1 文が欠けている → A7", () => {
    breaks(
      (s) => {
        const doc = inlineOf(roleOf(s, "prod-app", PU), "AwsbridgeDenies");
        doc.Statement = doc.Statement.filter((x: Any) => x.Sid !== "DenyRoleChaining");
      },
      ["A7 prod-app"],
      [PU, "DenyRoleChaining"],
    );
  });

  it("DenyOutsideAwsMcp の除外が増えている → A7", () => {
    breaks(
      (s) => {
        statementOf(
          roleOf(s, "stg-web", RO),
          "AwsbridgeDenies",
          "DenyOutsideAwsMcp",
        ).NotAction.push("sts:AssumeRole");
      },
      ["A7 stg-web"],
      [RO],
    );
  });

  it("管理ポリシーの追加、底の Deny の欠落 → A7", () => {
    breaks(
      (s) =>
        roleOf(s, "stg-web", RO).AttachedManagedPolicies.push({
          PolicyName: "AdministratorAccess",
          PolicyArn: "arn:aws:iam::aws:policy/AdministratorAccess",
        }),
      ["A7 stg-web"],
      [RO],
    );
    breaks(
      (s) => {
        const role = roleOf(s, "prod-app", PU);
        role.RolePolicyList = role.RolePolicyList.filter(
          (p: Any) => p.PolicyName !== "AwsbridgeFloorDenies",
        );
      },
      ["A7 prod-app"],
      [PU],
    );
  });
});

describe("11.6-7: 停止と失効", () => {
  const stop = {
    PolicyName: "AwsbridgeRelayStop",
    PolicyDocument: {
      Version: "2012-10-17",
      Statement: [{ Sid: "DenyAllWhenRelayStop", Effect: "Deny", Action: "*", Resource: "*" }],
    },
  };

  it("停止中でないのに停止ポリシーが残っている → A10", () => {
    breaks(
      (s) => roleOf(s, "prod-app", RO).RolePolicyList.push(structuredClone(stop)),
      ["A10 prod-app"],
      [RO],
    );
  });

  it("停止中に 1 つのロールだけ無い → A10", () => {
    breaks(
      (s) => {
        s.aws["prod-app"] = awsSnapshot("prod-app", { RelayStop: "chain" });
        const role = roleOf(s, "prod-app", PU);
        role.RolePolicyList = role.RolePolicyList.filter(
          (p: Any) => p.PolicyName !== "AwsbridgeRelayStop",
        );
      },
      ["A10 prod-app"],
      [PU],
    );
  });

  it("専用でない名前に停止の文がある → A7・A10", () => {
    breaks(
      (s) =>
        roleOf(s, "stg-web", RO).RolePolicyList.push({ ...structuredClone(stop), PolicyName: "x" }),
      ["A10 stg-web", "A7 stg-web"],
      [RO],
    );
  });

  it("失効の時刻が未来 → A10", () => {
    breaks(
      (s) => {
        s.aws["stg-web"] = awsSnapshot("stg-web", { RevokeIssuedBefore: "2026-07-01T00:00:00Z" });
      },
      ["A10 stg-web"],
    );
  });

  it("全種類の停止中にプロバイダーが残っている → A1・A10", () => {
    const findings = breaks(
      (s) => {
        const provider = s.aws["stg-web"].providers[PROVIDER("stg-web")];
        s.aws["stg-web"] = awsSnapshot("stg-web", { RelayStop: "chain" });
        s.aws["stg-web"].providers[PROVIDER("stg-web")] = provider;
        s.aws["stg-web"].providerList.OpenIDConnectProviderList.push({ Arn: PROVIDER("stg-web") });
      },
      ["A1 stg-web", "A10 stg-web"],
    );
    expect(reasons(findings, "A10")).toContain(
      "chain を要求したのに OIDC プロバイダーが残っている",
    );
  });
});

describe("A10: パラメーターのファイルと、実際の停止・失効の食い違い", () => {
  const REVOKE = "2026-05-01T00:00:00Z";
  /** 両方のアカウントのファイル。stg-web だけ override を足す。 */
  const files = (override: Record<string, string> = {}): Params => ({
    "prod-app": parameterFile(stackParameters("prod-app")),
    "stg-web": parameterFile({ ...stackParameters("stg-web"), ...override }),
  });
  const stopped = (override: Record<string, string>) => {
    const s = snapshot();
    s.aws["stg-web"] = awsSnapshot("stg-web", override);
    return s;
  };

  it("書いていない停止と失効は、テンプレートの既定（止めない）とみなす", () => {
    expect(failed(check(snapshot(), sources(), files()))).toEqual([]);
  });

  it("停止と失効が、ファイルのとおりに効いていれば FAIL が無い", () => {
    const stop = { RelayStop: "chain", RevokeIssuedBefore: REVOKE };
    expect(failed(check(stopped(stop), sources(), files(stop)))).toEqual([]);
  });

  it("停止を書いたのに実スタックが止まっていない → A10", () => {
    const findings = check(
      snapshot(),
      sources(),
      files({ RelayStop: "chain", RevokeIssuedBefore: REVOKE }),
    );
    expect(failed(findings)).toEqual(["A10 stg-web"]);
    expect(reasons(findings, "A10")).toContain("RelayStop");
    expect(reasons(findings, "A10")).toContain("RevokeIssuedBefore");
  });

  it("ファイルが chain なのにプロバイダーが残っている → そのことも A10 で出す", () => {
    const remains = "chain を要求したのに OIDC プロバイダーが残っている";
    const chain = check(snapshot(), sources(), files({ RelayStop: "chain" }));
    expect(failed(chain)).toEqual(["A10 stg-web"]);
    expect(reasons(chain, "A10")).toContain(remains);
    const readonly = check(snapshot(), sources(), files({ RelayStop: "readonly" }));
    expect(reasons(readonly, "A10")).not.toContain(remains);
  });

  it("止まっているのに、ファイルは止めない → A10（そのファイルで更新すると停止が解ける）", () => {
    const findings = check(stopped({ RelayStop: "readonly" }), sources(), files());
    expect(failed(findings)).toEqual(["A10 stg-web"]);
    expect(reasons(findings, "A10")).not.toContain("RevokeIssuedBefore");
  });

  it.each([
    ["そのアカウントのファイルが無い", undefined],
    ["JSON ではない", "{"],
  ])("ファイルを渡したのに%s → A10", (_, source) => {
    expect(failed(check(snapshot(), sources(), { ...files(), "stg-web": source }))).toEqual([
      "A10 stg-web",
    ]);
  });

  it("最後の更新が巻き戻ったスタックは、停止が効いていない可能性を A10 の WARN で出す", () => {
    const s = snapshot();
    s.aws["stg-web"].stacks.default.Stacks[0].StackStatus = "UPDATE_ROLLBACK_COMPLETE";
    const findings = check(s);
    expect(failed(findings)).toEqual([]);
    const warned = findings.filter((f) => f.level === "WARN" && f.id === "A10");
    expect(warned.map((f) => f.account)).toEqual(["stg-web"]);
    expect(warned[0]?.reason).toContain("停止が効いていない可能性");
  });
});

describe("11.6-8: Access", () => {
  const policy = (s: Snapshot, team: string) =>
    (s.access[CF_ACCOUNT] as Any).policies[(sources() as Any).teams.teams[team].access.policyId];
  const app = (s: Snapshot, team: string) =>
    (s.access[CF_ACCOUNT] as Any).apps.find(
      (a: Any) => a.id === (sources() as Any).teams.teams[team].access.appId,
    );

  it("ポリシーに email のドメインの規則 → C2（メンバーを数えられないので C4 も FAIL）", () => {
    breaks(
      (s) => policy(s, "team-b").include.push({ email_domain: { domain: "example.com" } }),
      ["C2 team-b", "C4 team-b"],
    );
  });

  it("アプリに別のチームのポリシー ID → C1（共有になるので C3）", () => {
    breaks(
      (s) => {
        app(s, "team-b").policies = [{ id: app(s, "team-a").policies[0].id }];
      },
      ["C1 team-b", "C3 team-a"],
    );
  });

  it("アプリの AUD が違う、ポリシーが 2 つ、アプリが無い → C1", () => {
    breaks(
      (s) => {
        app(s, "team-b").aud = "another-aud";
      },
      ["C1 team-b"],
    );
    breaks((s) => app(s, "team-b").policies.push({ id: "another" }), ["C1 team-b"]);
    breaks(
      (s) => {
        const access = s.access[CF_ACCOUNT] as Any;
        access.apps = access.apps.filter((a: Any) => a.name !== "mcp-team-b");
      },
      ["C1 team-b", "C5 team-b"],
    );
  });

  it.each([
    [
      "decision",
      (p: Any) => {
        p.decision = "non_identity";
      },
    ],
    [
      "exclude",
      (p: Any) => {
        p.exclude = [{ everyone: {} }];
      },
    ],
    [
      "require",
      (p: Any) => {
        p.require = [{ everyone: {} }];
      },
    ],
  ])("許さない形（%s） → C2", (_, change) => {
    const s = snapshot();
    change(policy(s, "team-b"));
    expect(failed(check(s))).toContain("C2 team-b");
  });

  it("ポリシーやアプリの共有 → C3", () => {
    breaks(
      (s) => {
        policy(s, "team-b").app_count = 2;
      },
      ["C3 team-b"],
    );
    breaks(
      (s) =>
        (s.access[CF_ACCOUNT] as Any).apps.push({
          id: "other-app",
          aud: "other-aud",
          type: "self_hosted",
          domain: "other.example.com",
          destinations: [{ type: "public", uri: "other.example.com" }],
          policies: [{ id: app(s, "team-b").policies[0].id }],
        }),
      ["C3 team-b"],
    );
  });

  it.each([
    ["形が違う", "a@example.com"],
    ["許可パターンに合わない", "carol@example.org"],
    ["64 文字を超える", `${"c".repeat(60)}@example.com`],
  ])("メンバーの email が%s → C4。件数だけを出す", (name, email) => {
    const findings = breaks(
      (s) => {
        policy(s, "team-b").include = [
          { email: { email: name === "形が違う" ? `aws:${email}` : email } },
        ];
      },
      ["C4 team-b"],
    );
    expect(reasons(findings, "C4")).toContain("1 人");
    expect(reasons(findings, "C4")).not.toContain("@");
  });

  it.each([
    ["別のチームのパス", "mcp.example.com/t/team-a/"],
    ["ホスト全体", "mcp.example.com"],
    ["パスの途中までの指定", "mcp.example.com/t/team-b"],
    ["ワイルドカードのホスト", "*.example.com/t/team-b/"],
  ])("アプリのパスが%s → C5", (_, uri) => {
    breaks(
      (s) => {
        app(s, "team-b").destinations.push({ type: "public", uri });
      },
      ["C5 team-b"],
    );
  });

  // destinations が正しくても、ほかの項目がパスの外を指せば FAIL（絞った形でも落ちないことは check が比べる）
  it.each([
    [
      "domain",
      (a: Any) => {
        a.domain = "mcp.example.com";
      },
    ],
    [
      "self_hosted_domains",
      (a: Any) => {
        a.self_hosted_domains = ["mcp.example.com/t/team-b/", "mcp.example.com"];
      },
    ],
  ])("%s だけがチームのパスの外を指すアプリ → C5", (_, change) => {
    breaks((s) => change(app(s, "team-b")), ["C5 team-b"]);
  });
});

describe("11.6-9: 用途の中身は静的な検査が見る", () => {
  it("実状態の検査は用途の定義に依らない", () => {
    // S3・S4 の負の試験は teams-static-checks.test.ts にある
    expect(failed(check(snapshot()))).toEqual([]);
  });
});

describe("11.6-10: 読めないものは合格にしない", () => {
  const ALL_A = Array.from({ length: 11 }, (_, i) => `A${i + 1} stg-web`);

  it("snapshot にアカウントが 1 つ無い → そのアカウントの全項目が FAIL", () => {
    // stg-web に割り当てのあるチームは、email 方式の有無も分からない
    breaks((s) => delete s.aws["stg-web"], [...ALL_A, "C6 team-b"], [], undefined);
  });

  it.each([
    ["印が無い", (a: Any) => delete a.snapshot],
    [
      "版が違う",
      (a: Any) => {
        a.formatVersion = 2;
      },
    ],
    ["ロールの一覧が無い", (a: Any) => delete a.authorizationDetails],
    [
      "続きのある応答",
      (a: Any) => {
        a.authorizationDetails.IsTruncated = true;
      },
    ],
    [
      "続きの目印",
      (a: Any) => {
        a.authorizationDetails.Marker = "next";
      },
    ],
    [
      "CLI の続きの目印",
      (a: Any) => {
        a.providerList.NextToken = "next";
      },
    ],
    [
      "プロバイダーの詳細が無い",
      (a: Any) => {
        a.providers = {};
      },
    ],
    [
      "信頼ポリシーが文字列",
      (a: Any) => {
        a.authorizationDetails.RoleDetailList[0].AssumeRolePolicyDocument = "x";
      },
    ],
    [
      "信頼の Statement が無い",
      (a: Any) => {
        a.authorizationDetails.RoleDetailList[0].AssumeRolePolicyDocument = {};
      },
    ],
    [
      "別のアカウントのロール",
      (a: Any) => {
        a.authorizationDetails.RoleDetailList[0].Arn = ROLE("prod-app", RELAY);
      },
    ],
    [
      "スタックが無い",
      (a: Any) => {
        a.stacks = { default: { Stacks: [] } };
      },
    ],
    ["スタックの一覧が無い", (a: Any) => delete a.stacks],
    [
      "チームのスタックが 2 つ",
      (a: Any) => a.stacks.default.Stacks.push(structuredClone(a.stacks.default.Stacks[0])),
    ],
    [
      "更新の途中",
      (a: Any) => {
        a.stacks.default.Stacks[0].StackStatus = "UPDATE_IN_PROGRESS";
      },
    ],
    ["パラメーターが足りない", (a: Any) => a.stacks.default.Stacks[0].Parameters.pop()],
    [
      "収集の失敗の記録",
      (a: Any) => {
        a.errors = ["iam get-role"];
      },
    ],
  ])("%s → FAIL", (_, change) => {
    const s = snapshot();
    change(s.aws["stg-web"]);
    const found = failed(check(s));
    for (const id of ALL_A) expect(found).toContain(id);
  });

  it.each([
    [
      "プロバイダーの応答が IsTruncated",
      (a: Any) => {
        a.providers[PROVIDER("stg-web")].IsTruncated = true;
      },
    ],
    [
      "プロバイダーの応答に Marker",
      (a: Any) => {
        a.providers[PROVIDER("stg-web")].Marker = "next";
      },
    ],
    [
      "スタックの一覧に NextToken",
      (a: Any) => {
        a.stacks.default.NextToken = "next";
      },
    ],
  ])("%s → 絞った後も、続きがあるので FAIL", (_, change) => {
    const s = snapshot();
    change(s.aws["stg-web"]);
    const findings = check(s);
    for (const id of ALL_A) expect(failed(findings)).toContain(id);
    expect(reasons(findings, "A1")).toContain("に続きがある");
  });

  it("MaxSessionDuration が読めない・違う → A11", () => {
    breaks((s) => delete s.aws["stg-web"].roleDetails[RO], ["A11 stg-web"], [RO]);
    breaks(
      (s) => {
        s.aws["stg-web"].roleDetails[RO].Role.MaxSessionDuration = 43200;
      },
      ["A11 stg-web"],
      [RO],
    );
  });

  it("permissions boundary の有無は INFO", () => {
    const s = snapshot();
    s.aws["stg-web"].roleDetails[RO].Role.PermissionsBoundary = {
      PermissionsBoundaryArn: "arn:aws:iam::aws:policy/PowerUserAccess",
    };
    const info = check(s).filter((f) => f.id === "A11" && f.account === "stg-web");
    expect(info.map((f) => f.level)).toEqual(["INFO"]);
    expect(info[0]?.reason).toContain(RO);
  });

  it("設定に無いアカウントの snapshot がある → FAIL", () => {
    const s = snapshot();
    s.aws.old = s.aws["stg-web"];
    expect(failed(check(s))).toEqual(["A2 old"]);
  });

  it("設定が読めなければ全項目が FAIL", () => {
    const input = { snapshotDir: writeSnapshot(snapshot()), sources: undefined };
    const findings = [...checkAws(input), ...checkAccess(input), ...checkWorker(input)];
    const ids = new Set(findings.filter((f) => f.level === "FAIL").map((f) => f.id));
    for (const [prefix, count] of [
      ["A", 11],
      ["C", 6],
      ["W", 3],
    ] as const)
      for (let i = 1; i <= count; i++) expect(ids).toContain(`${prefix}${i}`);
  });

  it("snapshot が空なら全項目が FAIL", () => {
    const input = { snapshotDir: "/nonexistent", sources: sources() };
    const findings = [...checkAws(input), ...checkAccess(input), ...checkWorker(input)];
    const ids = new Set(findings.filter((f) => f.level === "FAIL").map((f) => f.id));
    expect(ids.size).toBe(20);
  });

  const ALL_C = ["C1", "C2", "C3", "C4", "C5"];
  it.each([
    [
      "Access の snapshot が無い",
      (s: Snapshot) => {
        s.access = {};
      },
      ALL_C,
    ],
    // アプリのパスは読めるので、C5 は確かめられる
    [
      "ポリシーの詳細が無い",
      (s: Snapshot) => {
        (s.access[CF_ACCOUNT] as Any).policies = {};
      },
      ["C1", "C2", "C3", "C4"],
    ],
    ["アプリの一覧が無い", (s: Snapshot) => delete (s.access[CF_ACCOUNT] as Any).apps, ALL_C],
    [
      "収集の失敗の記録",
      (s: Snapshot) => {
        (s.access[CF_ACCOUNT] as Any).errors = ["apps"];
      },
      ALL_C,
    ],
  ])("%s → C の項目が FAIL", (_, change, ids) => {
    const s = snapshot();
    change(s);
    const found = failed(check(s));
    for (const team of ["team-a", "team-b"])
      for (const id of ids) expect(found).toContain(`${id} ${team}`);
  });
});

describe("11.6-11: email 方式との重なり（C6）", () => {
  const undeclared = () => {
    const src = sources() as Any;
    delete src.teams.teams["team-a"].emailOverlapAccepted;
    return src as TeamsSources;
  };
  const c6 = (findings: Finding[]) =>
    findings.filter((f) => f.id === "C6").map((f) => [f.level, f.team]);

  it("宣言が無ければ FAIL、宣言を足すと件数だけの WARN", () => {
    const failing = breaks(() => {}, ["C6 team-a"], [], undeclared());
    expect(reasons(failing, "C6")).toContain("2 人");
    const warned = check(snapshot());
    expect(c6(warned)).toEqual([["WARN", "team-a"]]);
    const warn = warned.find((f) => f.id === "C6") as Finding;
    expect(warn.reason).toContain("2 人");
    expect(formatFinding(warn)).not.toContain("@");
  });

  it("合うメンバーがいなければ指摘が無い", () => {
    const s = snapshot();
    s.access[CF_ACCOUNT] = accessSnapshot({ ...MEMBERS, "team-a": ["alice@example.org"] });
    expect(c6(check(s, undeclared()))).toEqual([]);
  });

  it("実際の信頼ポリシーの sub が、スタックのパラメーターより広ければ見つける", () => {
    const s = snapshot();
    s.access[CF_ACCOUNT] = accessSnapshot({ ...MEMBERS, "team-a": ["dave@example.org"] });
    expect(c6(check(s, undeclared()))).toEqual([]);
    const role = roleOf(s, "prod-app", "FederatedAwsBridgeMcpViewer");
    role.AssumeRolePolicyDocument.Statement[0].Condition.StringLike[`${EMAIL_HOST}:sub`] = [
      "*@example.org",
    ];
    expect(c6(check(s, undeclared()))).toEqual([["FAIL", "team-a"]]);
  });

  it.each([
    [
      "sub の条件が無い",
      (s: Snapshot) => {
        const role = roleOf(s, "prod-app", "FederatedAwsBridgeMcpViewer");
        delete role.AssumeRolePolicyDocument.Statement[0].Condition.StringLike;
      },
    ],
    [
      "知らない演算子",
      (s: Snapshot) => {
        const c = roleOf(s, "prod-app", "FederatedAwsBridgeMcpViewer").AssumeRolePolicyDocument
          .Statement[0].Condition;
        c["ForAnyValue:StringLike"] = c.StringLike;
        delete c.StringLike;
      },
    ],
    [
      "スタックがあると言うのに何も見つからない",
      (s: Snapshot) => {
        const a = s.aws["prod-app"];
        a.authorizationDetails.RoleDetailList = a.authorizationDetails.RoleDetailList.filter(
          (r: Any) => r.Path !== "/",
        );
        a.stacks.default.Stacks = a.stacks.default.Stacks.slice(0, 1);
      },
    ],
  ])("許可パターンを読めない（%s）: 宣言が無ければ FAIL、あれば WARN", (_, change) => {
    const s = snapshot();
    // 合うメンバーがいなくても、読めなければ合格にしない
    s.access[CF_ACCOUNT] = accessSnapshot({ ...MEMBERS, "team-a": ["alice@example.org"] });
    change(s);
    expect(c6(check(s, undeclared()))).toEqual([["FAIL", "team-a"]]);
    expect(c6(check(s))).toEqual([["WARN", "team-a"]]);
  });

  it("メンバーを読めないのに email 方式がある: 宣言が無ければ FAIL", () => {
    const s = snapshot();
    (s.access[CF_ACCOUNT] as Any).policies = {};
    expect(c6(check(s, undeclared()))).toContainEqual(["FAIL", "team-a"]);
  });
});

describe("A9: 自己保護の漏れ", () => {
  it("email 方式のロールが DenyAwsbridgeIamWrite に無い → A9", () => {
    breaks(
      (s) =>
        s.aws["prod-app"].authorizationDetails.RoleDetailList.push(
          emailRole("prod-app", "email-extra-role", ["*@example.com"]),
        ),
      ["A9 prod-app"],
      ["email-extra-role"],
    );
  });

  it("EmailStackExists=false で配った後に、email 方式のロールが残っている → A9", () => {
    const findings = breaks(
      (s) => {
        const email = s.aws["prod-app"];
        const clean = awsSnapshot("prod-app", {
          EmailStackExists: "false",
          EmailStackName: "",
          EmailReadOnlyRoleName: "",
          EmailDebugRoleName: "",
          EmailIssuerHost: "",
        });
        // スタックの一覧に email 方式が無くても、ロールの信頼から見つける
        clean.stacks.default.Stacks = clean.stacks.default.Stacks.slice(0, 1);
        clean.providers = email.providers;
        clean.providerList = email.providerList;
        s.aws["prod-app"] = clean;
      },
      ["A9 prod-app"],
      ["FederatedAwsBridgeMcpViewer", "FederatedAwsBridgeMcpDebugger"],
    );
    expect(reasons(findings, "A9")).toContain(RO);
  });

  it("別の名前の email 方式のスタックが守られていない → A9", () => {
    breaks(
      (s) => {
        const stacks = s.aws["prod-app"].stacks.default.Stacks;
        stacks.push({
          ...structuredClone(stacks[1]),
          StackName: "email-second",
          StackId: `arn:aws:cloudformation:eu-west-1:${ACCOUNT_IDS["prod-app"]}:stack/email-second/x`,
        });
      },
      ["A9 prod-app"],
      ["email-second"],
    );
  });
});

describe("A9: 申告した email 方式のスタックが見つからない", () => {
  const stacks = (s: Snapshot) => s.aws["prod-app"].stacks.default.Stacks;

  it("EmailStackName が別の名前で、実スタックは収集していないリージョンにある → A9", () => {
    const findings = breaks(
      (s) => {
        s.aws["prod-app"] = awsSnapshot("prod-app", { EmailStackName: "wrong-name" });
        s.aws["prod-app"].stacks.default.Stacks = stacks(s).slice(0, 1);
      },
      ["A9 prod-app"],
      ["wrong-name"],
    );
    expect(reasons(findings, "A9")).toContain("--region");
    expect(reasons(findings, "A9")).toContain("EmailStackName");
  });

  it("名前は合っていても、収集したリージョンに無ければ A9。リージョンを足すと消える", () => {
    breaks((s) => stacks(s).splice(1, 1), ["A9 prod-app"], ["awsbridge-email"]);
    breaks((s) => {
      const [email] = stacks(s).splice(1, 1);
      s.aws["prod-app"].stacks["eu-west-1"] = { Stacks: [email] };
    }, []);
  });

  it("その名前のスタックが email 方式ではない → A9", () => {
    breaks(
      (s) => {
        stacks(s)[1].Parameters = [];
      },
      ["A9 prod-app"],
    );
  });

  it("名前にアカウント ID が混じっていたら、名前を出さない", () => {
    const findings = breaks(
      (s) => {
        s.aws["prod-app"] = awsSnapshot("prod-app", {
          EmailStackName: `email-${ACCOUNT_IDS["prod-app"]}`,
        });
        stacks(s).splice(1, 1);
      },
      ["A9 prod-app"],
    );
    expect(reasons(findings, "A9")).toContain("スタック ?");
  });
});

describe("A5: アカウント全体を信頼する余分なロール", () => {
  const root = `arn:aws:iam::${ACCOUNT_IDS["stg-web"]}:root`;
  const relay = ROLE("stg-web", RELAY);
  const add = (s: Snapshot, name: string, principal: unknown, condition?: unknown) =>
    s.aws["stg-web"].authorizationDetails.RoleDetailList.push({
      Path: "/",
      RoleName: name,
      Arn: ROLE("stg-web", name, ""),
      AssumeRolePolicyDocument: {
        Version: "2012-10-17",
        Statement: [
          {
            Effect: "Allow",
            Principal: principal,
            Action: "sts:AssumeRole",
            ...(condition === undefined ? {} : { Condition: condition }),
          },
        ],
      },
      RolePolicyList: [],
      AttachedManagedPolicies: [],
    });
  const warnings = (findings: Finding[]) =>
    findings.filter((f) => f.id === "A5" && f.level === "WARN");

  it.each<[string, unknown, unknown?]>([
    ["root", { AWS: root }],
    ["一覧の中の root", { AWS: [ROLE("stg-web", "someone", ""), root] }],
    ["アカウント ID だけ", { AWS: ACCOUNT_IDS["stg-web"] }],
    ["AWS の *", { AWS: "*" }],
    ["*", "*"],
    ["関係の無い条件", { AWS: root }, { StringEquals: { "sts:ExternalId": "x" } }],
    [
      "中継ロールにも合うパターン",
      { AWS: root },
      {
        ArnLike: { "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT_IDS["stg-web"]}:role/awsbridge/*` },
      },
    ],
    [
      "中継ロールを除かない否定",
      { AWS: root },
      { ArnNotEquals: { "aws:PrincipalArn": ROLE("stg-web", "someone", "") } },
    ],
    [
      "判断できない演算子",
      { AWS: root },
      { "ForAllValues:StringEquals": { "aws:PrincipalArn": ROLE("stg-web", "someone", "") } },
    ],
    [
      "判断できない変数",
      { AWS: root },
      { StringLike: { "aws:PrincipalArn": "arn:aws:iam::*:role/$" + "{aws:PrincipalTag/x}" } },
    ],
  ])("%s → WARN だけ", (_, principal, condition) => {
    const s = snapshot();
    add(s, "open-role", principal, condition);
    const findings = check(s);
    expect(failed(findings)).toEqual([]);
    expect(warnings(findings).map((f) => f.account)).toEqual(["stg-web"]);
    expect(warnings(findings)[0]?.reason).toMatch(/1 件.*open-role/);
  });

  it.each<[string, unknown, unknown?]>([
    ["別のアカウントの root", { AWS: "arn:aws:iam::999988887777:root" }],
    ["サービス", { Service: "ec2.amazonaws.com" }],
    [
      "ほかのロールだけに限る条件",
      { AWS: root },
      { ArnEquals: { "AWS:principalarn": ROLE("stg-web", "someone", "") } },
    ],
    [
      "中継ロールのパスを除く条件",
      { AWS: root },
      {
        ArnNotLike: {
          "aws:PrincipalArn": `arn:aws:iam::${ACCOUNT_IDS["stg-web"]}:role/awsbridge/*`,
        },
      },
    ],
  ])("%s → 何も出ない", (_, principal, condition) => {
    const s = snapshot();
    add(s, "closed-role", principal, condition);
    const findings = check(s);
    expect(failed(findings)).toEqual([]);
    expect(warnings(findings)).toEqual([]);
  });

  it("条件で中継ロールを名指しするロールは、これまでどおり FAIL で、WARN には数えない", () => {
    const s = snapshot();
    add(s, "named", { AWS: root }, { StringEquals: { "aws:PrincipalArn": relay } });
    const findings = check(s);
    expect(failed(findings)).toEqual(["A5 stg-web"]);
    expect(warnings(findings)).toEqual([]);
  });

  it("多くても 1 件にまとめ、件数と先頭の数件の名前だけを出す", () => {
    const s = snapshot();
    for (let i = 9; i >= 1; i--) add(s, `open-${i}`, { AWS: root });
    const found = warnings(check(s));
    expect(found).toHaveLength(1);
    expect(found[0]?.reason).toContain("9 件");
    expect(found[0]?.reason).toContain("open-1, open-2, open-3");
    expect(found[0]?.reason).not.toContain("open-9");
  });
});

describe("スタックのパラメーターと設定の食い違い", () => {
  it.each([
    ["McpWorkerId", "another-worker", "A3"],
    ["AllowedSourceIdentities", "*@example.com,*@example.org", "A6"],
    ["ReadOnlyAllowedTeams", "team-b,team-x", "A6"],
  ])("%s が設定と違う → %s（実状態がパラメーターと合っていても）", (name, value, id) => {
    const s = snapshot();
    s.aws["stg-web"] = awsSnapshot("stg-web", { [name]: value });
    expect(failed(check(s))).toEqual([`${id} stg-web`]);
  });

  it("EnablePowerUser が accounts.json と違う → A8", () => {
    const s = snapshot();
    s.aws["stg-web"] = awsSnapshot("stg-web", {
      EnablePowerUser: "true",
      PowerUserAudience: "awsbridge-relay-poweruser",
      PowerUserAllowedTeams: "team-a",
    });
    const found = failed(check(s));
    expect(found).toContain("A8 stg-web");
    expect(found.every((f) => f.endsWith("stg-web"))).toBe(true);
  });
});

describe("11.4: Worker", () => {
  const bindings = (s: Snapshot) => s.worker.versions.v1.resources.bindings;

  it.each([
    [
      "aud が違う",
      (b: Any[]) => {
        b[0].audience = "other";
      },
    ],
    [
      "alg が違う",
      (b: Any[]) => {
        b[0].alg = "RS256";
      },
    ],
    ["oidc_token が無い", (b: Any[]) => b.splice(1, 1)],
    [
      "余分な oidc_token",
      (b: Any[]) => b.push({ type: "oidc_token", name: "X", audience: "sts.amazonaws.com" }),
    ],
    ["DO が無い", (b: Any[]) => b.splice(2, 1)],
    [
      "DO のクラスが違う",
      (b: Any[]) => {
        b[2].class_name = "Other";
      },
    ],
    [
      "DO が別の Worker を指す",
      (b: Any[]) => {
        b[2].script_name = "other";
      },
    ],
  ])("%s → W1", (_, change) => {
    breaks((s) => change(bindings(s)), ["W1"]);
  });

  it("Worker の ID が workerId と違う → W2", () => {
    breaks(
      (s) => {
        s.worker.worker.id = "another";
      },
      ["W2"],
    );
  });

  it("秘密の名前が無い → W3", () => {
    breaks(
      (s) => {
        s.worker.versions.v1.resources.bindings = workerBindings().filter(
          (b) => b.name !== "ACCESS_POLICY_READ_TOKEN",
        );
      },
      ["W3"],
    );
  });

  it("配置中の版がすべて合わなければ FAIL", () => {
    breaks(
      (s) => {
        s.worker.deployments.deployments[0].versions.push({ version_id: "v2", percentage: 0 });
        s.worker.versions.v2 = { id: "v2", resources: { bindings: [] } };
      },
      ["W1", "W3"],
    );
  });

  it.each([
    [
      "snapshot が無い",
      (s: Snapshot) => {
        s.worker = undefined;
      },
    ],
    [
      "配置が無い",
      (s: Snapshot) => {
        s.worker.deployments = { deployments: [] };
      },
    ],
    [
      "版の詳細が無い",
      (s: Snapshot) => {
        s.worker.versions = {};
      },
    ],
    [
      "別のアカウント",
      (s: Snapshot) => {
        s.worker.accountId = "f".repeat(32);
      },
    ],
    [
      "収集の失敗の記録",
      (s: Snapshot) => {
        s.worker.errors = ["worker"];
      },
    ],
  ])("%s → FAIL", (_, change) => {
    const s = snapshot();
    change(s);
    expect(failed(check(s)).filter((f) => f.startsWith("W"))).toContain("W1");
  });
});

describe("保存する項目の一覧", () => {
  it("チーム方式のスタックは、テンプレートのパラメーターをすべて残す", () => {
    const template = loadTeamTemplate(
      readFileSync(
        new URL("../../infra/aws/awsbridge-team.yaml", import.meta.url).pathname,
        "utf8",
      ),
    );
    expect([...TEAM_STACK_PARAMETERS].sort()).toEqual(Object.keys(template.Parameters).sort());
  });

  it("形の分からない値は、落とさずに FAIL になる形で残す", () => {
    const changes: ((s: Snapshot) => void)[] = [
      (s) => {
        s.aws["stg-web"].stacks.default.Stacks.push({
          ...s.aws["stg-web"].stacks.default.Stacks[0],
          Parameters: [{ ParameterKey: "Other" }],
        });
      },
      (s) => {
        s.aws["stg-web"].authorizationDetails.RoleDetailList.push("x");
      },
      (s) => {
        s.aws["stg-web"].authorizationDetails.RoleDetailList[0].RolePolicyList = "x";
      },
      (s) => {
        s.aws["stg-web"].stacks.default.Stacks = {};
      },
    ];
    for (const change of changes) {
      const s = snapshot();
      change(s);
      // 文面は変わりうるが、FAIL になる項目は同じ
      expect(failed(run(s, sources()))).toContain("A1 stg-web");
      expect(failed(run(collected(s), sources()))).toEqual(failed(run(s, sources())));
    }
    const [app, policy] = [
      (s: Snapshot) => (s.access[CF_ACCOUNT] as Any).apps[0],
      (s: Snapshot) => Object.values<Any>((s.access[CF_ACCOUNT] as Any).policies)[0],
    ];
    const access: [string, (s: Snapshot) => void][] = [
      ["C5", (s) => app(s).destinations.push("x")],
      ["C5", (s) => app(s).destinations.push({ type: "private", hostname: "x" })],
      [
        "C5",
        (s) => {
          app(s).destinations = "x";
        },
      ],
      ["C1", (s) => app(s).policies.push("x")],
      [
        "C2",
        (s) => {
          policy(s).exclude = "x";
        },
      ],
    ];
    for (const [id, change] of access) {
      const s = snapshot();
      change(s);
      expect(failed(check(s)).some((f) => f.startsWith(`${id} `))).toBe(true);
    }
  });
});

describe("出力に値を含めない", () => {
  it("どの指摘にも email・ARN・アカウント ID が無い", () => {
    expect(seen.length).toBeGreaterThan(100);
    for (const f of seen) {
      const line = formatFinding(f);
      expect(line).not.toMatch(/arn:|\d{12}|@|0123456789abcdef/);
    }
  });
});
