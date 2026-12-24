// mise run deploy:worker は、チーム用の wrangler の設定では何も配らずに止まる。email 用の設定ではこれまでどおり配る。
// 偽の scripts/*.sh を置いた一時ディレクトリで実行し、本物の wrangler は動かさない。
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;
const toml = readFileSync(join(root, "mise.toml"), "utf8");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ISSUER = "https://awsbridge.example.com";

function deploy(files: Record<string, string>, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "awsbridge-deploy-guard-"));
  dirs.push(dir);
  const log = join(dir, "log.txt");
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "mise.toml"), toml.replace(/^\[tools\][\s\S]*?(?=^\[env\])/m, ""));
  copyFileSync(join(root, "wrangler.jsonc"), join(dir, "wrangler.jsonc"));
  copyFileSync(join(root, "wrangler.team.jsonc"), join(dir, "wrangler.team.jsonc"));
  for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source);
  // 本物のリポジトリの tsx とスクリプトを、この一時ディレクトリを作業ディレクトリにして動かす
  writeFileSync(
    join(dir, "bin/pnpm"),
    `#!/bin/sh\n[ "$1" = tsx ] || exit 99\nexec "${root}node_modules/.bin/tsx" "${root}$2"\n`,
  );
  chmodSync(join(dir, "bin/pnpm"), 0o755);
  for (const name of ["wrangler", "put-secrets"])
    writeFileSync(join(dir, `scripts/${name}.sh`), `echo "${name} $*" >> "${log}"\n`);
  const r = spawnSync("mise", ["run", "deploy:worker"], {
    cwd: dir,
    encoding: "utf8",
    env: {
      PATH: `${join(dir, "bin")}:${process.env.PATH}`,
      HOME: dir,
      MISE_TRUSTED_CONFIG_PATHS: dir,
      AWSBRIDGE_ISSUER: ISSUER,
      ...env,
    },
  });
  let lines: string[] = [];
  try {
    lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
  } catch {
    // 何も呼ばれていない
  }
  return { ...r, lines };
}

const DEPLOYED = [`wrangler deploy --var ISSUER:${ISSUER}`, "put-secrets "].map((l) => l.trimEnd());
const trimmed = (lines: string[]) => lines.map((l) => l.trimEnd());

describe("mise run deploy:worker", () => {
  it("チーム用の設定（見本）なら、何も配らずに 2 で止まり、teams:deploy を案内する", () => {
    const r = deploy({}, { AWSBRIDGE_WRANGLER_CONFIG: "wrangler.team.jsonc" });
    expect(r.lines).toEqual([]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain("mise run teams:deploy");
  });

  it("既定の名前の設定でも、alias に awsbridge:teams があれば止まる", () => {
    const r = deploy({
      "wrangler.jsonc": `{
        // 末尾のカンマとコメントがあっても読む
        "alias": { "awsbridge:teams": "./x.json", },
      }`,
    });
    expect(r.lines).toEqual([]);
    expect(r.status).toBe(2);
  });

  it("JSONC として読めず、チーム用かもしれない設定も止まる", () => {
    const r = deploy({ "wrangler.jsonc": `alias = { "awsbridge:teams" = "./x.json" }` });
    expect(r.lines).toEqual([]);
    expect(r.status).toBe(2);
  });

  it.each<[string, Record<string, string>, Record<string, string>]>([
    ["既定の設定", {}, {}],
    ["空の AWSBRIDGE_WRANGLER_CONFIG", {}, { AWSBRIDGE_WRANGLER_CONFIG: "" }],
    [
      "コメントや、alias でない所にだけ名前がある設定",
      {
        "wrangler.mine.jsonc": `{
          // "awsbridge:teams": "./config/teams.generated.json"
          /* "alias": { "awsbridge:teams": "x" } */
          "alias": { "awsbridge:profiles": "./config/profiles.json" },
          "vars": { "NOTE": "awsbridge:teams" }
        }`,
      },
      { AWSBRIDGE_WRANGLER_CONFIG: "wrangler.mine.jsonc" },
    ],
    // 無い設定や壊れた設定の扱いは、これまでどおり wrangler に任せる
    ["無い設定ファイル", {}, { AWSBRIDGE_WRANGLER_CONFIG: "wrangler.none.jsonc" }],
    ["壊れた設定ファイル", { "wrangler.jsonc": "{" }, {}],
  ])("%s なら、これまでと同じ引数で配って secret を登録する", (_, files, env) => {
    const r = deploy(files, env);
    expect(r.status, r.stderr).toBe(0);
    expect(trimmed(r.lines)).toEqual(DEPLOYED);
    expect(r.stdout).toBe("");
    // 検査の側からは何も出さない（mise が出すコマンドの行だけ）
    expect(r.stderr.split("\n").filter((l) => l && !/^\[[\w:]+\] \$ /.test(l))).toEqual([]);
  });
});
