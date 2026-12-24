// mise run teams:collect。AWS CLI と Cloudflare の API は差し替え、実物は呼ばない。
// 呼ぶのが読み取りだけであること、保存先の権限、失敗の扱い、値を出さないことを見る。
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  AWS_READ_COMMANDS,
  CLOUDFLARE_READ_PATHS,
  type CollectDeps,
  type CollectOptions,
  collect,
} from "../../scripts/teams/collect";
import { checkAccess } from "../../scripts/teams/lib/access-checks";
import { checkAws } from "../../scripts/teams/lib/aws-checks";
import { checkWorker } from "../../scripts/teams/lib/worker-checks";
import {
  ACCOUNT_IDS,
  type Any,
  accessSnapshot,
  awsSnapshot,
  CF_ACCOUNT,
  cleanup,
  EXAMPLE_DIR,
  parameterFile,
  sources,
  stackParameters,
  tmp,
  workerSnapshot,
} from "./teams-snapshot-fixture";

afterAll(cleanup);

const root = new URL("../../", import.meta.url).pathname;
const TOKEN = "test-token-value-not-real";
const AWS: Record<string, Any> = {
  "prod-app": awsSnapshot("prod-app"),
  "stg-web": awsSnapshot("stg-web"),
};
const ACCESS = accessSnapshot();
const WORKER = workerSnapshot();

const argument = (args: string[], name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args[at + 1];
};

/** AWS CLI の出力の代わり。プロファイル名はアカウントの別名と同じにする。 */
function awsOutput(args: string[]): Any {
  const account = AWS[argument(args, "--profile") as string];
  const command = `${args[0]} ${args[1]}`;
  switch (command) {
    case "iam get-account-authorization-details":
      return account.authorizationDetails;
    case "iam list-open-id-connect-providers":
      return account.providerList;
    case "iam get-open-id-connect-provider":
      return account.providers[argument(args, "--open-id-connect-provider-arn") as string];
    case "iam get-role":
      return account.roleDetails[argument(args, "--role-name") as string];
    case "cloudformation describe-stacks":
      return account.stacks.default;
    default:
      throw new Error(`想定外のコマンド: ${command}`);
  }
}

/** Cloudflare の API の代わり。アプリは 1 件ずつのページに分ける。 */
function cloudflare(url: URL): { status: number; body?: unknown } {
  const path = url.pathname.replace("/client/v4/", "");
  const ok = (result: unknown, extra: object = {}) => ({
    status: 200,
    body: { success: true, result, ...extra },
  });
  const policy = /^accounts\/[0-9a-f]+\/access\/policies\/(.+)$/.exec(path)?.[1];
  if (path === `accounts/${CF_ACCOUNT}/access/apps`) {
    const page = Number(url.searchParams.get("page"));
    return ok([ACCESS.apps[page - 1]], {
      result_info: { page, per_page: 1, total_count: ACCESS.apps.length, total_pages: 2 },
    });
  }
  if (policy) return ACCESS.policies[policy] ? ok(ACCESS.policies[policy]) : { status: 404 };
  const worker = `accounts/${CF_ACCOUNT}/workers`;
  if (path === `${worker}/workers/awsbridge-team-dev`) return ok(WORKER.worker);
  if (path === `${worker}/scripts/awsbridge-team-dev/deployments`) return ok(WORKER.deployments);
  if (path === `${worker}/scripts/awsbridge-team-dev/versions/v1`) return ok(WORKER.versions.v1);
  return { status: 404 };
}

function fakes(
  change: {
    aws?: (args: string[], output: Any) => Any;
    api?: (url: URL, response: Any) => Any;
    env?: Record<string, string>;
  } = {},
) {
  const calls: string[][] = [];
  const requests: { url: URL; init: RequestInit }[] = [];
  const log: string[] = [];
  const deps: CollectDeps = {
    aws: (args) => {
      calls.push(args);
      const output = awsOutput(args);
      return JSON.stringify(change.aws ? change.aws(args, output) : output);
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({ url, init: init as RequestInit });
      const response = change.api ? change.api(url, cloudflare(url)) : cloudflare(url);
      return new Response(JSON.stringify(response.body ?? {}), { status: response.status });
    },
    env: change.env ?? { CLOUDFLARE_API_TOKEN: TOKEN },
    log: (line) => log.push(line),
  };
  return { deps, calls, requests, log };
}

const options = (over: Partial<CollectOptions> = {}): CollectOptions => ({
  dir: EXAMPLE_DIR,
  out: join(tmp(), ".teams-snapshot"),
  targets: { aws: true, access: true, worker: true },
  profiles: { "prod-app": "prod-app", "stg-web": "stg-web" },
  regions: [],
  wranglerConfig: join(root, "wrangler.team.jsonc"),
  wranglerEnv: "dev",
  ...over,
});

const read = (out: string, path: string) => JSON.parse(readFileSync(join(out, path), "utf8"));
const mode = (path: string) => statSync(path).mode & 0o777;

describe("teams:collect", () => {
  it("呼ぶコマンドと API の一覧は読み取りだけに固定する", () => {
    expect(AWS_READ_COMMANDS.map((c) => c.join(" "))).toEqual([
      "iam get-account-authorization-details",
      "iam list-open-id-connect-providers",
      "iam get-open-id-connect-provider",
      "iam get-role",
      "cloudformation describe-stacks",
    ]);
    expect(CLOUDFLARE_READ_PATHS).toEqual([
      "accounts/{account}/access/apps",
      "accounts/{account}/access/policies/{policy}",
      "accounts/{account}/workers/workers/{script}",
      "accounts/{account}/workers/scripts/{script}/deployments",
      "accounts/{account}/workers/scripts/{script}/versions/{version}",
    ]);
  });

  it("集めた snapshot は、そのまま検査を通る", async () => {
    const opts = options();
    const f = fakes();
    const result = await collect(opts, f.deps);
    expect(result.failures, f.log.join("\n")).toEqual([]);
    const input = { snapshotDir: opts.out, sources: sources() };
    const findings = [...checkAws(input), ...checkAccess(input), ...checkWorker(input)];
    expect(findings.filter((x) => x.level === "FAIL")).toEqual([]);
  });

  it("検査が読まない値は保存しない。それでも teams:check --snapshot は FAIL 0 で終わる", async () => {
    const HIDDEN = "hidden-value-not-real";
    const hiddenStack = {
      StackId: `arn:aws:cloudformation:us-east-1:${ACCOUNT_IDS["prod-app"]}:stack/other/x`,
      StackName: "other",
      StackStatus: "UPDATE_COMPLETE",
      Description: HIDDEN,
      Parameters: [{ ParameterKey: "DbPassword", ParameterValue: HIDDEN }],
      Outputs: [{ OutputKey: "Key", OutputValue: HIDDEN }],
    };
    const f = fakes({
      aws: (args, output) => {
        const o = structuredClone(output);
        const tags = [{ Key: "note", Value: HIDDEN }];
        if (args[1] === "get-account-authorization-details")
          for (const r of o.RoleDetailList) Object.assign(r, { Tags: tags, RoleId: HIDDEN });
        if (args[1] === "get-open-id-connect-provider")
          Object.assign(o, { Tags: tags, ThumbprintList: [HIDDEN] });
        if (args[1] === "get-role") Object.assign(o.Role, { Tags: tags, Description: HIDDEN });
        if (args[1] === "describe-stacks") {
          for (const stack of o.Stacks) {
            Object.assign(stack, { Tags: tags, Outputs: hiddenStack.Outputs });
            // チーム方式と email 方式のスタックでも、検査が読まないパラメーターは残さない
            stack.Parameters.push({ ParameterKey: "Another", ParameterValue: HIDDEN });
          }
          if (argument(args, "--profile") === "prod-app") o.Stacks.push(hiddenStack);
        }
        return o;
      },
      api: (url, response) => {
        const r = structuredClone(response);
        const result = r.body?.result;
        if (url.pathname.endsWith("/access/apps"))
          for (const app of result)
            Object.assign(app, {
              saas_app: { client_secret: HIDDEN },
              scim_config: { authentication: { password: HIDDEN } },
              policies: app.policies.map((p: Any) => ({ ...p, include: [HIDDEN] })),
            });
        else if (url.pathname.includes("/access/policies/")) result.created_by = HIDDEN;
        else if (url.pathname.includes("/workers/workers/"))
          Object.assign(result, { tags: [HIDDEN] });
        else if (url.pathname.endsWith("/deployments"))
          Object.assign(result.deployments[0], {
            author_email: HIDDEN,
            annotations: { "workers/message": HIDDEN },
          });
        else {
          result.metadata = { author_email: HIDDEN };
          result.resources.script = { etag: HIDDEN };
          result.resources.bindings.push(
            { type: "plain_text", name: "ISSUER", text: HIDDEN },
            { type: "json", name: "SETTINGS", json: { key: HIDDEN } },
            { type: "unknown_kind", name: "OTHER", value: HIDDEN },
          );
        }
        return r;
      },
    });
    const opts = options();
    expect((await collect(opts, f.deps)).failures, f.log.join("\n")).toEqual([]);

    const saved = ["aws/prod-app", "aws/stg-web", `access/${CF_ACCOUNT}`, "worker/worker"].map(
      (path) => readFileSync(join(opts.out, `${path}.json`), "utf8"),
    );
    expect(saved.join("\n")).not.toContain(HIDDEN);
    expect(saved.join("\n")).not.toMatch(/Outputs|DbPassword/);
    // スタックがあったこと、バインディングの名前と種類は残す
    expect(
      read(opts.out, "aws/prod-app.json").stacks.default.Stacks.map((x: Any) => x.StackName),
    ).toContain("other");
    const bindings = read(opts.out, "worker/worker.json").versions.v1.resources.bindings;
    expect(bindings).toContainEqual({ type: "secret_text", name: "ACCESS_POLICY_READ_TOKEN" });
    expect(bindings).toContainEqual({ type: "plain_text", name: "ISSUER" });

    const dir = tmp("awsbridge-teams-flow-");
    cpSync(EXAMPLE_DIR, join(dir, "teams"), { recursive: true });
    cpSync(join(root, "config/teams.example.generated.json"), join(dir, "teams.generated.json"));
    mkdirSync(join(dir, "teams/params"));
    for (const alias of ["prod-app", "stg-web"])
      writeFileSync(join(dir, `teams/params/${alias}.json`), parameterFile(stackParameters(alias)));
    writeFileSync(
      join(dir, "wrangler.jsonc"),
      readFileSync(join(root, "wrangler.team.jsonc"), "utf8").replace(
        "./config/teams.generated.json",
        "./teams.generated.json",
      ),
    );
    const r = spawnSync(
      join(root, "node_modules/.bin/tsx"),
      [
        "scripts/teams/check.ts",
        ...["--dir", join(dir, "teams"), "--wrangler", join(dir, "wrangler.jsonc")],
        ...["--snapshot", opts.out],
      ],
      { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH ?? "" } },
    );
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stderr).toContain("FAIL 0");
    // 実状態も見ている
    expect(r.stdout).toMatch(/^INFO A11 account=prod-app: /m);
  });

  it("一覧のコマンドと、GET だけを呼ぶ。ページの続きを最後まで読む", async () => {
    const f = fakes();
    await collect(options(), f.deps);
    const allowed = new Set(AWS_READ_COMMANDS.map((c) => c.join(" ")));
    expect(f.calls.length).toBeGreaterThan(0);
    for (const args of f.calls) {
      expect(allowed).toContain(`${args[0]} ${args[1]}`);
      // CLI の自動のページ送りを止める指定はしない
      for (const flag of ["--no-paginate", "--max-items", "--page-size", "--max-results"])
        expect(args).not.toContain(flag);
    }
    for (const { url, init } of f.requests) {
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
      expect(init.redirect).toBe("manual");
      expect(url.origin).toBe("https://api.cloudflare.com");
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    }
    expect(
      f.requests.filter((r) => r.url.pathname.endsWith("/access/apps")).map((r) => r.url.search),
    ).toEqual(["?page=1&per_page=100", "?page=2&per_page=100"]);
  });

  it("保存先は所有者だけが読める。トークンは保存物にもログにも無い", async () => {
    const opts = options();
    mkdirSync(opts.out, { recursive: true });
    chmodSync(opts.out, 0o755);
    const f = fakes();
    await collect(opts, f.deps);
    expect(mode(opts.out)).toBe(0o700);
    const files: string[] = [];
    for (const section of ["aws", "access", "worker"]) {
      expect(mode(join(opts.out, section))).toBe(0o700);
      for (const name of readdirSync(join(opts.out, section))) {
        const path = join(opts.out, section, name);
        expect(mode(path)).toBe(0o600);
        files.push(readFileSync(path, "utf8"));
      }
    }
    expect(files).toHaveLength(4);
    expect([...files, ...f.log].join("\n")).not.toContain(TOKEN);
    expect(f.log.join("\n")).not.toMatch(/arn:|\d{12}|@/);
    expect(f.calls.flat().join(" ")).not.toContain(TOKEN);
  });

  it("指定したリージョンごとにスタックを読む", async () => {
    const opts = options({
      targets: { aws: true, access: false, worker: false },
      regions: ["us-east-1", "ap-northeast-1"],
    });
    const f = fakes();
    await collect(opts, f.deps);
    expect(Object.keys(read(opts.out, "aws/stg-web.json").stacks)).toEqual([
      "us-east-1",
      "ap-northeast-1",
    ]);
    expect(
      f.calls.filter((a) => a[0] === "cloudformation").map((a) => argument(a, "--region")),
    ).toEqual(["us-east-1", "ap-northeast-1", "us-east-1", "ap-northeast-1"]);
    expect(f.requests).toEqual([]);
  });

  it("コマンドが失敗したら、その項目は失敗の記録を残し、前の結果を残さない。文面は出さない", async () => {
    const opts = options({ targets: { aws: true, access: false, worker: false } });
    await collect(opts, fakes().deps);
    const f = fakes({
      aws: (args, output) => {
        if (args[1] === "get-role" && argument(args, "--profile") === "stg-web")
          throw new Error(`AccessDenied ${ACCOUNT_IDS["stg-web"]}`);
        return output;
      },
    });
    const result = await collect(opts, f.deps);
    expect(result.failures).toEqual(["aws account=stg-web iam get-role"]);
    const saved = read(opts.out, "aws/stg-web.json");
    expect(saved.errors).toEqual(["iam get-role"]);
    expect(saved.authorizationDetails).toBeUndefined();
    expect(read(opts.out, "aws/prod-app.json").errors).toBeUndefined();
    expect(f.log.join("\n")).not.toContain("AccessDenied");
  });

  it("別のアカウントの認証情報だったら失敗にする", async () => {
    const f = fakes();
    const opts = options({
      targets: { aws: true, access: false, worker: false },
      profiles: { "prod-app": "prod-app", "stg-web": "prod-app" },
    });
    const result = await collect(opts, f.deps);
    expect(result.failures).toEqual(["aws account=stg-web iam get-account-authorization-details"]);
  });

  it("前の収集で作ったファイルだけを消し、ほかのファイルには触らない", async () => {
    const opts = options({ targets: { aws: true, access: false, worker: false } });
    mkdirSync(join(opts.out, "aws"), { recursive: true });
    writeFileSync(join(opts.out, "aws/removed.json"), JSON.stringify(AWS["stg-web"]));
    writeFileSync(join(opts.out, "aws/notes.json"), "{}");
    await collect(opts, fakes().deps);
    expect(existsSync(join(opts.out, "aws/removed.json"))).toBe(false);
    expect(existsSync(join(opts.out, "aws/notes.json"))).toBe(true);
  });

  it.each([
    [
      "ページの情報が無い",
      (url: URL, r: Any) =>
        url.pathname.endsWith("/apps") ? { ...r, body: { ...r.body, result_info: undefined } } : r,
    ],
    [
      "2 ページ目が失敗",
      (url: URL, r: Any) => (url.searchParams.get("page") === "2" ? { status: 500 } : r),
    ],
    [
      "件数が合わない",
      (url: URL, r: Any) =>
        url.pathname.endsWith("/apps")
          ? {
              ...r,
              body: { ...r.body, result_info: { ...r.body.result_info, total_count: 3 } },
            }
          : r,
    ],
    [
      "success が無い",
      (url: URL, r: Any) =>
        url.pathname.endsWith("/apps") ? { ...r, body: { result: r.body.result } } : r,
    ],
    [
      "ポリシーを読めない",
      (url: URL, r: Any) => (url.pathname.includes("/policies/") ? { status: 403 } : r),
    ],
    ["転送", (url: URL, r: Any) => (url.pathname.endsWith("/apps") ? { status: 302 } : r)],
  ])("Access の応答が%s → 失敗の記録を残し、途中までの結果を保存しない", async (_, api) => {
    const opts = options({ targets: { aws: false, access: true, worker: false } });
    const result = await collect(opts, fakes({ api }).deps);
    expect(result.failures).toHaveLength(1);
    const saved = read(opts.out, `access/${CF_ACCOUNT}.json`);
    expect(saved.errors).toHaveLength(1);
    expect(saved.apps).toBeUndefined();
    expect(saved.policies).toBeUndefined();
  });

  it("トークンが無ければ、API を呼ばずに失敗にする", async () => {
    const f = fakes({ env: {} });
    const opts = options({ targets: { aws: false, access: true, worker: true } });
    const result = await collect(opts, f.deps);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(f.requests).toEqual([]);
  });

  it("Worker の名前は、指定が無ければ wrangler の設定から取る", async () => {
    const f = fakes();
    await collect(
      options({ targets: { aws: false, access: false, worker: true }, workerName: "other" }),
      f.deps,
    );
    expect(f.requests[0]?.url.pathname).toContain("/workers/workers/other");
  });

  it.each([
    ["アカウントが複数なのにプロファイルが足りない", { profiles: { "prod-app": "p" } }],
    ["知らない別名のプロファイル", { profiles: { "prod-app": "p", "stg-web": "s", x: "y" } }],
    ["オプションに見えるプロファイル名", { profiles: { "prod-app": "--x", "stg-web": "s" } }],
    ["リージョンの形が違う", { regions: ["us east"] }],
    ["設定が読めない", { dir: "/nonexistent" }],
  ])("%s → 何も呼ばずに例外", async (_, over) => {
    const f = fakes();
    await expect(collect(options(over), f.deps)).rejects.toThrow();
    expect(f.calls).toEqual([]);
    expect(f.requests).toEqual([]);
  });
});

describe("scripts/teams/collect.ts（実プロセス）", () => {
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/teams/collect.ts", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", ...env },
    });

  /** 偽の aws。呼ばれた引数を記録し、--exit の値で終わる。 */
  function fakeAws(exit: number) {
    const dir = tmp("awsbridge-teams-fake-aws-");
    const config = join(dir, "teams");
    cpSync(EXAMPLE_DIR, config, { recursive: true });
    const data = join(dir, "data");
    mkdirSync(data);
    for (const [alias, a] of Object.entries(AWS)) {
      const put = (name: string, v: unknown) =>
        writeFileSync(join(data, `${alias}.${name}.json`), JSON.stringify(v));
      put("get-account-authorization-details", a.authorizationDetails);
      put("list-open-id-connect-providers", a.providerList);
      put("describe-stacks", a.stacks.default);
      for (const [arn, v] of Object.entries(a.providers))
        put(`provider-${(arn as string).split("/").at(-1)}`, v);
      for (const [role, v] of Object.entries(a.roleDetails)) put(`role-${role}`, v);
    }
    const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const arg = (n) => args[args.indexOf(n) + 1];
fs.appendFileSync(${JSON.stringify(join(dir, "log"))}, args.join(" ") + "\\n");
if (${exit}) { console.error("secret-detail ${ACCOUNT_IDS["prod-app"]}"); process.exit(${exit}); }
let name = args[1];
if (name === "get-open-id-connect-provider") name = "provider-" + arg("--open-id-connect-provider-arn").split("/").at(-1);
if (name === "get-role") name = "role-" + arg("--role-name");
process.stdout.write(fs.readFileSync(${JSON.stringify(data)} + "/" + arg("--profile") + "." + name + ".json"));
`;
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/aws"), script);
    chmodSync(join(dir, "bin/aws"), 0o755);
    const out = join(dir, "snapshot");
    const args = [
      "--aws",
      "--dir",
      config,
      "--out",
      out,
      "--profile",
      "prod-app=prod-app",
      "--profile",
      "stg-web=stg-web",
    ];
    return { dir, out, args, env: { PATH: `${join(dir, "bin")}:${process.env.PATH}` } };
  }

  it("PATH の aws を読み取りで呼び、保存して 0 で終わる", () => {
    const f = fakeAws(0);
    const r = run(f.args, f.env);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(readdirSync(join(f.out, "aws")).sort()).toEqual(["prod-app.json", "stg-web.json"]);
    const calls = readFileSync(join(f.dir, "log"), "utf8").trim().split("\n");
    for (const call of calls) expect(call).toMatch(/^(iam (get|list)-|cloudformation describe-)/);
    expect(r.stdout + r.stderr).not.toMatch(/arn:|\d{12}|@/);
  });

  it("aws が失敗したら 2 で終わり、aws の出力を出さない", () => {
    const f = fakeAws(255);
    const r = run(f.args, f.env);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout + r.stderr).not.toMatch(/secret-detail|\d{12}/);
  });

  it.each([
    [[]],
    [["--aws", "--unknown"]],
    [["--aws", "--profile", "broken"]],
    [["--aws", "--dir", "/nonexistent"]],
  ])("引数や入力の誤り %j は 2 で終わる", (args) => {
    const r = run(args);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
  });

  it("トークン無しの --access は 2 で終わる", () => {
    const f = fakeAws(0);
    const r = run(["--access", "--dir", EXAMPLE_DIR, "--out", f.out]);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain("CLOUDFLARE_API_TOKEN");
  });
});
