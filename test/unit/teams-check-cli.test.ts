// mise run teams:check の入口（scripts/teams/check.ts）。終了コード、出力の形、入力の読み方を実プロセスで見る。
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  cleanup,
  parameterFile,
  snapshot,
  stackParameters,
  writeSnapshot,
} from "./teams-snapshot-fixture";

const root = new URL("../../", import.meta.url).pathname;

const tmpDirs: string[] = [];
afterAll(() => {
  cleanup();
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

const TOKENS = [
  { binding: "RELAY_TOKEN_READONLY", audience: "awsbridge-relay-readonly", alg: "ES256" },
  { binding: "RELAY_TOKEN_POWERUSER", audience: "awsbridge-relay-poweruser", alg: "ES256" },
];

/** 例の設定と生成物と、それを取り込む wrangler の設定を置いた一時ディレクトリ。 */
function workdir() {
  const dir = mkdtempSync(join(tmpdir(), "awsbridge-teams-check-"));
  tmpDirs.push(dir);
  const config = join(dir, "teams");
  cpSync(join(root, "config/teams.example"), config, { recursive: true });
  cpSync(join(root, "config/teams.example.generated.json"), join(dir, "teams.generated.json"));
  const wrangler = join(dir, "wrangler.jsonc");
  writeFileSync(
    wrangler,
    `// 試験用\n${JSON.stringify({
      alias: { "awsbridge:teams": "./teams.generated.json" },
      oidc_tokens: TOKENS,
    })}`,
  );
  return { dir, config, wrangler, args: ["--dir", config, "--wrangler", wrangler] };
}

function run(args: string[], env: Record<string, string> = {}) {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("AWSBRIDGE_")),
  );
  return spawnSync(join(root, "node_modules/.bin/tsx"), ["scripts/teams/check.ts", ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...inherited, ...env },
  });
}

const editJson = (path: string, change: (v: ReturnType<typeof JSON.parse>) => void) => {
  const value = JSON.parse(readFileSync(path, "utf8").replace(/^\/\/.*\n/, ""));
  change(value);
  writeFileSync(path, JSON.stringify(value));
};
const SECRETS = /arn:|\d{12}|@|0123456789abcdef/;

describe("scripts/teams/check.ts", () => {
  it("例の設定が通り、0 で終わって値を出さない", () => {
    const r = run(workdir().args);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const line of r.stdout.trim().split("\n"))
      expect(line).toMatch(/^(INFO S\d+|WARN S[67]): /);
    expect(r.stderr).toContain("FAIL 0");
    expect(r.stdout + r.stderr).not.toMatch(SECRETS);
  });

  it("FAIL があれば 1 件 1 行で出して 1 で終わり、直すと 0", () => {
    const { config, args } = workdir();
    const file = join(config, "teams.json");
    const original = readFileSync(file, "utf8");
    editJson(file, (t) => {
      t.teams["team-b"].default = "prod-app_readonly";
    });
    const r = run(args);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/^FAIL S1 team=team-b: /m);
    expect(r.stdout + r.stderr).not.toMatch(SECRETS);
    writeFileSync(file, original);
    expect(run(args).status).toBe(0);
  });

  it("--json は指摘の配列だけを出す", () => {
    const { dir, args } = workdir();
    editJson(join(dir, "wrangler.jsonc"), (w) => {
      w.oidc_tokens.pop();
    });
    const r = run([...args, "--json"]);
    expect(r.status).toBe(1);
    const findings = JSON.parse(r.stdout);
    expect(findings).toEqual(
      expect.arrayContaining([
        { level: "FAIL", id: "S8", reason: expect.stringContaining("RELAY_TOKEN_POWERUSER") },
      ]),
    );
  });

  it.each([
    [
      "設定のディレクトリ",
      (d: ReturnType<typeof workdir>) => rmSync(d.config, { recursive: true }),
    ],
    [
      "用途の定義ではない JSON",
      (d: ReturnType<typeof workdir>) =>
        writeFileSync(join(d.config, "profiles/athena-query.json"), "{"),
    ],
    ["生成物", (d: ReturnType<typeof workdir>) => rmSync(join(d.dir, "teams.generated.json"))],
    ["wrangler の設定", (d: ReturnType<typeof workdir>) => rmSync(d.wrangler)],
    ["alias", (d: ReturnType<typeof workdir>) => editJson(d.wrangler, (w) => delete w.alias)],
  ])("%s が読めなければ FAIL を出して 2 で終わる", (_, broke) => {
    const d = workdir();
    broke(d);
    const r = run(d.args);
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stdout).toMatch(/^FAIL S\d+/m);
    expect(r.stdout + r.stderr).not.toMatch(SECRETS);
  });

  it("テンプレートが読めなければ 2", () => {
    const r = run([...workdir().args, "--template", "/nonexistent.yaml"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/^FAIL S9: /m);
  });

  it("wrangler が取り込む生成物を見る（alias の先が古ければ S2）", () => {
    const { dir, args } = workdir();
    const stale = JSON.parse(readFileSync(join(dir, "teams.generated.json"), "utf8"));
    stale.teams["team-b"].default = "changed";
    writeFileSync(join(dir, "old.generated.json"), JSON.stringify(stale));
    editJson(join(dir, "wrangler.jsonc"), (w) => {
      w.alias["awsbridge:teams"] = "./old.generated.json";
    });
    const r = run(args);
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/^FAIL S2: /m);
  });

  it("wrangler の設定と環境は、配置と同じ環境変数で選ぶ", () => {
    const { config, wrangler } = workdir();
    editJson(wrangler, (w) => {
      w.env = { dev: { oidc_tokens: w.oidc_tokens }, prod: { oidc_tokens: [] } };
      delete w.oidc_tokens;
    });
    const env = { AWSBRIDGE_WRANGLER_CONFIG: wrangler };
    expect(run(["--dir", config], env).status).toBe(0);
    const prod = run(["--dir", config], { ...env, AWSBRIDGE_WRANGLER_ENV: "prod" });
    expect(prod.status).toBe(1);
    expect(prod.stdout).toMatch(/^FAIL S8: /m);
  });

  it("設定の params/ があれば、アカウントごとのパラメーターのファイルを読む", () => {
    const { config, args } = workdir();
    mkdirSync(join(config, "params"));
    const r = run(args);
    expect(r.status, r.stdout).toBe(2);
    expect(r.stdout).toMatch(/^FAIL S7 account=prod-app: /m);
    expect(r.stdout).toMatch(/^FAIL S7 account=stg-web: /m);
  });

  it("--params のディレクトリが無ければ 2", () => {
    const r = run([...workdir().args, "--params", "/nonexistent"]);
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/^FAIL S7/m);
  });

  it("--snapshot を渡すと A・C・W も見る。期待どおりの実状態なら 0", () => {
    const { args } = workdir();
    const r = run([...args, "--snapshot", writeSnapshot(snapshot())]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^INFO A11 account=prod-app: /m);
    expect(r.stdout).toMatch(/^WARN C6 team=team-a: /m);
    expect(r.stdout + r.stderr).not.toMatch(SECRETS);
  });

  it("--params は実状態の検査にも渡る。ファイルが chain で実状態が none なら A10 で 1", () => {
    const { dir, args } = workdir();
    const params = join(dir, "params-stop");
    mkdirSync(params);
    const put = (alias: string, override: Record<string, string> = {}) =>
      writeFileSync(
        join(params, `${alias}.json`),
        parameterFile({ ...stackParameters(alias), ...override }),
      );
    put("prod-app");
    put("stg-web", { RelayStop: "chain" });
    const withParams = [...args, "--params", params];
    // ファイルそのものは静的な検査を通る。FAIL は実状態との食い違いだけ
    expect(run(withParams).status).toBe(0);

    const r = run([...withParams, "--snapshot", writeSnapshot(snapshot())]);
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stdout).toMatch(/^FAIL A10 account=stg-web: .*RelayStop/m);
    for (const line of r.stdout.split("\n").filter((l) => l.startsWith("FAIL")))
      expect(line).toMatch(/^FAIL A10 account=stg-web: /);
    expect(r.stdout + r.stderr).not.toMatch(SECRETS);
  });

  it("--snapshot に無い項目は FAIL にして 1 で終わる", () => {
    const { dir, args } = workdir();
    const r = run([...args, "--snapshot", dir]);
    expect(r.status).toBe(1);
    for (const id of ["A1", "A11", "C1", "C6", "W1", "W3"])
      expect(r.stdout).toMatch(new RegExp(`^FAIL ${id}[ :]`, "m"));
    expect(r.stdout + r.stderr).not.toMatch(SECRETS);
  });

  it("--snapshot のディレクトリが無ければ 2", () => {
    const r = run([...workdir().args, "--snapshot", "/nonexistent"]);
    expect(r.status).toBe(2);
  });

  it.each([["--unknown"], ["extra"], ["--dir"]])("引数の誤り %s は 2 で終わる", (arg) => {
    const r = run([arg]);
    expect(r.status).toBe(2);
    expect(r.stdout).toBe("");
  });
});
