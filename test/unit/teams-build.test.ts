// biome-ignore-all lint/suspicious/noTemplateCurlyInString: 用途の Policy の ${NAME} を文字列として扱う
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  buildTeamsBundle,
  DENIED_ACTIONS,
  readTeamsSources,
  serializeTeamsBundle,
  type TeamsSources,
} from "../../scripts/teams/lib/build";
import { parseTeamsBundle, TeamsConfigError } from "../../src/teams/config";
import {
  DEFAULT_ACCOUNT_LIMITS,
  DENY_OUTSIDE_AWS_MCP_STATEMENT,
  POLICY_MAX_CHARS,
  POLICY_WARN_CHARS,
} from "../../src/teams/constants";
import { loadTemplate, TEAM_TEMPLATE_PATH } from "./cfn";

const root = new URL("../../", import.meta.url).pathname;
const EXAMPLE = join(root, "config/teams.example");
const example = readTeamsSources(EXAMPLE);

// biome-ignore lint/suspicious/noExplicitAny: 壊した形を作るために任意の型で扱う
type Any = any;
const sources = (change?: (s: Any) => unknown): TeamsSources => {
  const s = structuredClone(example) as Any;
  change?.(s);
  return s;
};
const build = (change?: (s: Any) => unknown) => buildTeamsBundle(sources(change));

const team = (s: Any) => s.teams.teams["team-a"];
const account = (s: Any) => s.accounts["prod-app"];
const profile = (s: Any, name = "debug-operations") => s.profiles[name];
const statement = (s: Any) => profile(s).policy.Statement[0];

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

describe("例の設定のビルド", () => {
  const { bundle, warnings } = build();

  it("parseTeamsBundle が受け付ける", () => {
    expect(parseTeamsBundle(JSON.parse(serializeTeamsBundle(bundle)))).toEqual(bundle);
    expect(warnings).toEqual([]);
  });

  it("追跡している生成物の例が、例の設定のビルドと一致する", () => {
    const tracked = readFileSync(join(root, "config/teams.example.generated.json"), "utf8");
    expect(serializeTeamsBundle(bundle)).toBe(tracked);
  });

  it("同じ入力から同じ生成物", () => {
    expect(serializeTeamsBundle(build().bundle)).toBe(serializeTeamsBundle(bundle));
    const reversed = sources((s) => {
      s.profiles = Object.fromEntries(Object.entries(s.profiles).reverse());
    });
    expect(serializeTeamsBundle(buildTeamsBundle(reversed).bundle)).toBe(
      serializeTeamsBundle(bundle),
    );
  });

  it("ロールの ARN を relay.json から作り、流量は既定に上書きを重ねる", () => {
    expect(bundle.accounts["prod-app"]).toEqual({
      relayRoleArn: "arn:aws:iam::111122223333:role/awsbridge/awsbridge-relay",
      roleArns: {
        readonly: "arn:aws:iam::111122223333:role/awsbridge/awsbridge-team-readonly",
        poweruser: "arn:aws:iam::111122223333:role/awsbridge/awsbridge-team-poweruser",
      },
      targetRegion: "ap-northeast-1",
      limits: { ...DEFAULT_ACCOUNT_LIMITS, ratePerSecond: 4 },
    });
    expect(bundle.accounts["stg-web"]).toEqual({
      relayRoleArn: "arn:aws:iam::444455556666:role/awsbridge/awsbridge-relay",
      roleArns: { readonly: "arn:aws:iam::444455556666:role/awsbridge/awsbridge-team-readonly" },
      limits: DEFAULT_ACCOUNT_LIMITS,
    });
  });

  it("configVersion は Access の 4 つの値の SHA-256", () => {
    const a = team(example).access;
    const expected = createHash("sha256")
      .update(JSON.stringify([a.accountId, a.appId, a.aud, a.policyId]))
      .digest("hex");
    expect(bundle.teams["team-a"]?.configVersion).toBe(expected);
    const changed = build((s) => {
      team(s).access.policyId = "another-policy";
    });
    expect(changed.bundle.teams["team-a"]?.configVersion).not.toBe(expected);
  });

  it("workerId・退役の一覧・values・宣言・未使用の aud を生成物に入れない", () => {
    const json = serializeTeamsBundle(bundle);
    for (const word of [
      "example-mcp-worker-id",
      "team-old",
      "retiredTeamIds",
      "values",
      "accountValues",
      "emailOverlapAccepted",
      "email 方式から移行中",
      "awsbridge-relay-readonly",
      "@example.com",
    ])
      expect(json).not.toContain(word);
  });

  it("用途の flags は true のものだけ", () => {
    expect(bundle.profiles["debug-execution"]?.flags).toEqual(["execute", "cost", "persistence"]);
    expect(bundle.profiles["athena-query"]?.flags).toEqual(["cost"]);
  });

  it.each([
    ["debug-investigation", 1065],
    ["debug-operations", 1739],
    ["debug-cost-incurring", 1536],
    ["debug-execution", 1370],
    ["athena-query", 1214],
  ])("%s の Policy は %i 文字で、固定の Deny が最後に付く", (name, length) => {
    const policy = bundle.profiles[name]?.policies["prod-app"] as string;
    expect(policy).toHaveLength(length);
    expect(policy).toBe(JSON.stringify(JSON.parse(policy)));
    const statements = JSON.parse(policy).Statement;
    expect(statements.at(-1)).toEqual(DENY_OUTSIDE_AWS_MCP_STATEMENT);
    expect(statements.filter((x: Any) => x.Effect === "Deny")).toHaveLength(1);
  });

  it("配列の値を要素に展開し、文字列の値を埋める", () => {
    const policy = JSON.parse(bundle.profiles["athena-query"]?.policies["prod-app"] as string);
    expect(policy.Statement[1].Resource).toEqual([
      "arn:aws:s3:::example-data",
      "arn:aws:s3:::example-data/tables/*",
      "arn:aws:s3:::example-athena-results",
      "arn:aws:s3:::example-athena-results/*",
    ]);
  });

  it("空の値を使う文は省く", () => {
    const { bundle: omitted } = build((s) => {
      account(s).values.ECS_TASK_ROLE_ARNS = [];
      account(s).values.LOGS_KMS_KEY_ARNS = [];
    });
    for (const name of ["debug-execution", "debug-investigation"]) {
      const statements = JSON.parse(
        omitted.profiles[name]?.policies["prod-app"] as string,
      ).Statement;
      expect(statements).toHaveLength(2);
    }
  });

  it("チームが無くてもビルドできる", () => {
    const { bundle: empty } = build((s) => {
      s.teams = { teams: {} };
      s.accounts = {};
    });
    expect(empty.teams).toEqual({});
    expect(empty.accounts).toEqual({});
    expect(empty.profiles).toEqual({});
  });
});

const BROKEN: [string, (s: Any) => unknown, RegExp][] = [
  [
    "チーム ID の形",
    (s) => {
      s.teams.teams.Team_A = team(s);
    },
    /teams/,
  ],
  [
    "退役した ID",
    (s) => {
      s.teams.retiredTeamIds.push("team-a");
    },
    /退役/,
  ],
  [
    "別名の形",
    (s) => {
      s.accounts.prod_app = account(s);
    },
    /accounts/,
  ],
  [
    "別名が 25 文字",
    (s) => {
      s.accounts["a".repeat(25)] = { ...account(s), accountId: "777788889999" };
    },
    /accounts/,
  ],
  [
    "用途の名前の形",
    (s) => {
      s.profiles.Bad = { ...profile(s), name: "Bad" };
    },
    /profiles/,
  ],
  [
    "accountId が 12 桁でない",
    (s) => {
      account(s).accountId = "1234";
    },
    /accountId/,
  ],
  [
    "2 つの別名が同じアカウント",
    (s) => {
      s.accounts["stg-web"].accountId = account(s).accountId;
    },
    /同じアカウント/,
  ],
  [
    "path が空",
    (s) => {
      s.relay.path = "";
    },
    /path/,
  ],
  [
    "path の形",
    (s) => {
      s.relay.path = "/awsbridge";
    },
    /path/,
  ],
  [
    "path が 33 文字",
    (s) => {
      s.relay.path = "a".repeat(33);
    },
    /path/,
  ],
  [
    "aud が空",
    (s) => {
      team(s).access.aud = "";
    },
    /aud/,
  ],
  [
    "aud が重なる",
    (s) => {
      team(s).access.aud = s.teams.teams["team-b"].access.aud;
    },
    /aud/,
  ],
  [
    "種類の aud が同じ",
    (s) => {
      s.relay.audiences.poweruser = s.relay.audiences.readonly;
    },
    /audiences/,
  ],
  [
    "許可パターンが無い",
    (s) => {
      s.relay.allowedSourceIdentityPatterns = [];
    },
    /allowedSourceIdentityPatterns/,
  ],
  [
    "ドメインに *",
    (s) => {
      s.relay.allowedSourceIdentityPatterns = ["a@*.example.com"];
    },
    /allowedSourceIdentityPatterns/,
  ],
  [
    "定義に無いアカウント",
    (s) => {
      team(s).grants.other = ["readonly"];
    },
    /grants/,
  ],
  [
    "定義に無い用途",
    (s) => {
      team(s).grants["prod-app"].push("nothing");
    },
    /grants/,
  ],
  [
    "readonly が無い",
    (s) => {
      team(s).grants["prod-app"] = ["debug-operations"];
    },
    /readonly/,
  ],
  [
    "default が readonly でない",
    (s) => {
      team(s).default = "prod-app_athena-query";
    },
    /default/,
  ],
  [
    "default が与えていないアカウント",
    (s) => {
      s.teams.teams["team-b"].default = "prod-app_readonly";
    },
    /default/,
  ],
  [
    "poweruser を置かないアカウントに poweruser の用途",
    (s) => {
      team(s).grants["stg-web"].push("debug-operations");
    },
    /poweruser/,
  ],
  [
    "member でないアカウントの enablePowerUser",
    (s) => {
      account(s).accountRole = "management";
    },
    /enablePowerUser/,
  ],
  [
    "未知の accountRole",
    (s) => {
      s.accounts["stg-web"].accountRole = "other";
    },
    /accountRole/,
  ],
  [
    "name がファイル名と違う",
    (s) => {
      profile(s).name = "other";
    },
    /name/,
  ],
  [
    "readonly という用途",
    (s) => {
      s.profiles.readonly = { ...profile(s), name: "readonly" };
    },
    /readonly/,
  ],
  [
    "role が readonly",
    (s) => {
      profile(s).role = "readonly";
    },
    /role/,
  ],
  [
    "期間が 0",
    (s) => {
      profile(s).durationSeconds = 0;
    },
    /durationSeconds/,
  ],
  [
    "期間が 601",
    (s) => {
      profile(s).durationSeconds = 601;
    },
    /durationSeconds/,
  ],
  [
    "flag が欠ける",
    (s) => {
      delete profile(s).flags.delete;
    },
    /flags/,
  ],
  [
    "flag が真偽値でない",
    (s) => {
      profile(s).flags.delete = "false";
    },
    /flags/,
  ],
  [
    "description が 201 文字",
    (s) => {
      profile(s).description = "a".repeat(201);
    },
    /description/,
  ],
  [
    "2,048 文字を超える",
    (s) => {
      statement(s).Action.push(`ecs:${"A".repeat(400)}`);
    },
    /2048/,
  ],
  [
    "宣言した名前を使っていない",
    (s) => {
      profile(s).accountValues.UNUSED = "fail";
      account(s).values.UNUSED = ["arn:aws:s3:::x"];
    },
    /accountValues/,
  ],
  [
    "使っている名前の宣言が無い",
    (s) => {
      delete profile(s, "athena-query").accountValues.ATHENA_RESULT_BUCKET;
    },
    /accountValues/,
  ],
  [
    "与えたアカウントに値が無い",
    (s) => {
      delete account(s).values.ECS_TASK_ROLE_ARNS;
    },
    /ECS_TASK_ROLE_ARNS/,
  ],
  [
    "fail の値が空",
    (s) => {
      account(s).values.ATHENA_DATA_BUCKET_ARNS = [];
    },
    /ATHENA_DATA_BUCKET_ARNS/,
  ],
  [
    "空の扱いが未知",
    (s) => {
      profile(s, "athena-query").accountValues.ATHENA_RESULT_BUCKET = "ignore";
    },
    /accountValues/,
  ],
  [
    "limits が 0",
    (s) => {
      account(s).limits.burst = 0;
    },
    /burst/,
  ],
  [
    "ratePerSecond が 10",
    (s) => {
      account(s).limits.ratePerSecond = 10;
    },
    /ratePerSecond/,
  ],
  [
    "concurrency が 91",
    (s) => {
      account(s).limits.concurrency = 91;
    },
    /concurrency/,
  ],
  [
    "reason が無い",
    (s) => {
      team(s).emailOverlapAccepted = {};
    },
    /reason/,
  ],
  [
    "reason が空",
    (s) => {
      team(s).emailOverlapAccepted.reason = "";
    },
    /reason/,
  ],
  [
    "reason が 201 文字",
    (s) => {
      team(s).emailOverlapAccepted.reason = "a".repeat(201);
    },
    /reason/,
  ],
];

describe("設定の検証（1 つでも外れたら失敗）", () => {
  it.each(BROKEN)("%s", (_, change, message) => {
    expect(() => build(change)).toThrow(TeamsConfigError);
    expect(() => build(change)).toThrow(message);
  });

  it.each<[string, (s: Any) => Any]>([
    ["teams.json", (s) => s.teams],
    ["チーム", team],
    ["access", (s) => team(s).access],
    ["emailOverlapAccepted", (s) => team(s).emailOverlapAccepted],
    ["アカウント", account],
    ["limits", (s) => account(s).limits],
    ["values", (s) => account(s).values],
    ["relay.json", (s) => s.relay],
    ["audiences", (s) => s.relay.audiences],
    ["roleNames", (s) => s.relay.roleNames],
    ["用途", profile],
    ["flags", (s) => profile(s).flags],
    ["Policy", (s) => profile(s).policy],
    ["文", statement],
  ])("%s の未知の鍵", (_, at) => {
    expect(() =>
      build((s) => {
        at(s).unknownKey = "x";
      }),
    ).toThrow(TeamsConfigError);
  });

  it.each<[string, (s: Any) => unknown]>([
    ["退役の一覧の形", (s) => s.teams.retiredTeamIds.push("Team_A")],
    ["用途が重なる", (s) => team(s).grants["stg-web"].push("readonly")],
    [
      "workerId の形",
      (s) => {
        s.relay.workerId = "a:b";
      },
    ],
    [
      "cloudflareAccountId の形",
      (s) => {
        s.relay.cloudflareAccountId = "x";
      },
    ],
    [
      "ロール名が重なる",
      (s) => {
        s.relay.roleNames.readonly = s.relay.roleNames.relay;
      },
    ],
    [
      "targetRegion の形",
      (s) => {
        account(s).targetRegion = "tokyo";
      },
    ],
    [
      "enablePowerUser が真偽値でない",
      (s) => {
        account(s).enablePowerUser = "true";
      },
    ],
  ])("仕様に無い所は閉じる: %s", (_, change) => {
    expect(() => build(change)).toThrow(TeamsConfigError);
  });

  it("エラー文に値（ARN・アカウント ID・email）を出さない", () => {
    for (const [, change] of BROKEN) {
      try {
        build(change);
      } catch (e) {
        expect((e as Error).message).not.toMatch(/arn:|\d{12}|@/);
      }
    }
  });
});

describe("用途の書き方の規則", () => {
  const rejected: [string, (s: Any) => unknown][] = [
    [
      "Effect が Deny",
      (s) => {
        statement(s).Effect = "Deny";
      },
    ],
    [
      "NotAction",
      (s) => {
        statement(s).NotAction = statement(s).Action;
        delete statement(s).Action;
      },
    ],
    [
      "NotResource",
      (s) => {
        statement(s).NotResource = "*";
        delete statement(s).Resource;
      },
    ],
    [
      "Principal",
      (s) => {
        statement(s).Principal = "*";
      },
    ],
    [
      "Sid",
      (s) => {
        statement(s).Sid = "X";
      },
    ],
    [
      "Action が文字列",
      (s) => {
        statement(s).Action = "ecs:StopTask";
      },
    ],
    [
      "Action が空",
      (s) => {
        statement(s).Action = [];
      },
    ],
    ...["*", "ecs:*", "ecs:Describe*", "ecs:StopTas?", "ECS:StopTask", "sts:GetCallerIdentity"].map(
      (action): [string, (s: Any) => unknown] => [
        `Action ${action}`,
        (s) => statement(s).Action.push(action),
      ],
    ),
    ...["iam:CreateRole", "iam:DeleteRole", "iam:passrole2", "iam:SimulateCustomPolicy"].map(
      (action): [string, (s: Any) => unknown] => [
        `IAM の書き込みなど ${action}`,
        (s) => statement(s).Action.push(action),
      ],
    ),
    [
      "Resource が空",
      (s) => {
        statement(s).Resource = [];
      },
    ],
    [
      "Resource が ARN でも * でもない",
      (s) => {
        statement(s).Resource = ["example"];
      },
    ],
    [
      "Condition の値が文字列でない",
      (s) => {
        statement(s).Condition = { Bool: { "aws:x": true } };
      },
    ],
    [
      "Version が違う",
      (s) => {
        profile(s).policy.Version = "2008-10-17";
      },
    ],
    [
      "文が無い",
      (s) => {
        profile(s).policy.Statement = [];
      },
    ],
    [
      "Policy に AWS が受けない文字",
      (s) => {
        statement(s).Resource = ["arn:aws:s3:::あ"];
      },
    ],
  ];
  it.each(rejected)("%s は失敗", (_, change) => {
    expect(() => build(change)).toThrow(TeamsConfigError);
  });

  it("iam の読み取りは書ける", () => {
    expect(() =>
      build((s) => statement(s).Action.push("iam:GetRole", "iam:ListRoles")),
    ).not.toThrow();
  });

  it("既にある信頼元（IAM Roles Anywhere）の変更は書けない", () => {
    expect(() => build((s) => statement(s).Action.push("rolesanywhere:UpdateTrustAnchor"))).toThrow(
      TeamsConfigError,
    );
  });

  it("テンプレートの Deny の Action は、すべて書けない（大小を問わない）", () => {
    const mapping = loadTemplate(TEAM_TEMPLATE_PATH).Mappings.DenyActions;
    const inTemplate: string[] = Object.values(mapping).flatMap((m: Any) => m.Actions);
    expect([...DENIED_ACTIONS].sort()).toEqual([...inTemplate].sort());
    for (const action of inTemplate) {
      const [service, name] = action.split(":") as [string, string];
      for (const written of [action, `${service}:${name.toLowerCase()}`])
        expect(() => build((s) => statement(s).Action.push(written)), written).toThrow(
          TeamsConfigError,
        );
    }
  });

  const passRole = (s: Any) => profile(s, "debug-execution").policy.Statement[1];
  const kms = (s: Any) => profile(s, "debug-investigation").policy.Statement[1];
  it.each<[string, (s: Any) => unknown]>([
    [
      "PassRole の Resource が *",
      (s) => {
        passRole(s).Resource = "*";
      },
    ],
    [
      "PassRole の Resource に *",
      (s) => {
        account(s).values.ECS_TASK_ROLE_ARNS = ["arn:aws:iam::111122223333:role/*"];
      },
    ],
    [
      "PassRole の Resource がロールでない",
      (s) => {
        account(s).values.ECS_TASK_ROLE_ARNS = ["arn:aws:s3:::example"];
      },
    ],
    [
      "PassRole の条件が無い",
      (s) => {
        delete passRole(s).Condition;
      },
    ],
    [
      "PassRole の条件が StringLike",
      (s) => {
        passRole(s).Condition = { StringLike: passRole(s).Condition.StringEquals };
      },
    ],
    [
      "PassedToService が *",
      (s) => {
        passRole(s).Condition.StringEquals["iam:PassedToService"] = "*";
      },
    ],
    [
      "PassRole を大小を変えて書いて条件を外す",
      (s) => {
        statement(s).Action.push("iam:passrole");
      },
    ],
    [
      "kms:Decrypt に ViaService が無い",
      (s) => {
        delete kms(s).Condition;
      },
    ],
    [
      "kms:decrypt（小文字）に ViaService が無い",
      (s) => {
        statement(s).Action.push("kms:decrypt");
      },
    ],
    [
      "ViaService が *",
      (s) => {
        kms(s).Condition.StringLike["kms:ViaService"] = "*";
      },
    ],
    [
      "ViaService が StringNotEquals",
      (s) => {
        kms(s).Condition = { StringNotEquals: kms(s).Condition.StringLike };
      },
    ],
  ])("%s は失敗", (_, change) => {
    expect(() => build(change)).toThrow(TeamsConfigError);
  });
});

describe("文字数の警告", () => {
  const padded = (length: number) =>
    build((s) => {
      const now = build().bundle.profiles["debug-operations"]?.policies["prod-app"] as string;
      // ,"ecs:AAA…" を 1 つ足すと、名前の長さ + 7 文字増える
      statement(s).Action.push(`ecs:${"A".repeat(length - now.length - 7)}`);
    });
  it.each([
    [POLICY_WARN_CHARS, 0],
    [POLICY_WARN_CHARS + 1, 1],
    [POLICY_MAX_CHARS, 1],
  ])("%i 文字なら警告 %i 件", (length, count) => {
    const { bundle, warnings } = padded(length);
    expect(bundle.profiles["debug-operations"]?.policies["prod-app"]).toHaveLength(length);
    expect(warnings).toHaveLength(count);
  });
  it("2,048 を 1 文字超えたら失敗", () => {
    expect(() => padded(POLICY_MAX_CHARS + 1)).toThrow(TeamsConfigError);
  });
});

describe("readTeamsSources", () => {
  const dirWith = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "awsbridge-teams-src-"));
    tmpDirs.push(dir);
    mkdirSync(join(dir, "profiles"));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    return dir;
  };
  const base = { "teams.json": '{"teams":{}}', "accounts.json": "{}", "relay.json": "{}" };

  it("用途はファイル名を鍵にする。.json でないファイルは読まない", () => {
    const dir = dirWith({ ...base, "profiles/b.json": "{}", "profiles/.hidden": "x" });
    expect(Object.keys(readTeamsSources(dir).profiles)).toEqual(["b"]);
  });

  it("profiles のディレクトリが無ければ用途なし", () => {
    const dir = dirWith(base);
    rmSync(join(dir, "profiles"), { recursive: true });
    expect(readTeamsSources(dir).profiles).toEqual({});
  });

  it.each(["teams.json", "accounts.json", "relay.json"])("%s が無ければ失敗", (name) => {
    const dir = dirWith(base);
    rmSync(join(dir, name));
    expect(() => readTeamsSources(dir)).toThrow(TeamsConfigError);
    expect(() => readTeamsSources(dir)).toThrow(name);
  });

  it("JSON でなければ失敗し、中身を文面に出さない", () => {
    const dir = dirWith({ ...base, "accounts.json": "someone@example.com" });
    let message = "";
    try {
      readTeamsSources(dir);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("accounts.json");
    expect(message).not.toContain("someone");
  });
});
