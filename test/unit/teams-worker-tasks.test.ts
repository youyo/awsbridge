// mise.toml の、チーム用の Worker のタスク（build のチーム分と teams:secret）を、偽の scripts/wrangler.sh で実行する。
// 本物の wrangler は動かず、外には出ない。
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url).pathname;
const toml = readFileSync(join(root, "mise.toml"), "utf8");
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function run(args: string[], options: { input?: string; env?: Record<string, string> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "awsbridge-teams-tasks-"));
  dirs.push(dir);
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "mise.toml"), toml.replace(/^\[tools\][\s\S]*?(?=^\[env\])/m, ""));
  copyFileSync(join(root, "wrangler.team.jsonc"), join(dir, "wrangler.team.jsonc"));
  // 呼ばれた引数・設定・標準入力・設定ファイルの中身を、呼ばれた順に残す
  writeFileSync(
    join(dir, "scripts/wrangler.sh"),
    `n=$(ls calls 2>/dev/null | wc -l | tr -d ' ')
mkdir -p "calls/$n"
echo "$*" > "calls/$n/args"
echo "\${AWSBRIDGE_WRANGLER_CONFIG-unset} env=\${AWSBRIDGE_WRANGLER_ENV-unset}" > "calls/$n/target"
cat > "calls/$n/stdin"
if [ -n "\${AWSBRIDGE_WRANGLER_CONFIG:-}" ]; then cp "$AWSBRIDGE_WRANGLER_CONFIG" "calls/$n/config" || true; fi
`,
  );
  const r = spawnSync("mise", ["run", ...args], {
    cwd: dir,
    encoding: "utf8",
    input: options.input ?? "",
    // 親の環境（手元の値）を持ち込まない。利用者のグローバルな mise 設定も読まない
    env: {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      MISE_TRUSTED_CONFIG_PATHS: dir,
      ...options.env,
    },
  });
  const calls: { args: string; target: string; stdin: string; config: string }[] = [];
  const text = (i: number, name: string) => {
    try {
      return readFileSync(join(dir, `calls/${i}/${name}`), "utf8").trimEnd();
    } catch {
      return "";
    }
  };
  for (let i = 0; text(i, "args") !== ""; i++) {
    calls.push({
      args: text(i, "args"),
      target: text(i, "target"),
      stdin: text(i, "stdin"),
      config: text(i, "config"),
    });
  }
  return { ...r, dir, calls };
}

describe("mise run build", () => {
  it("今の Worker のあとに、チーム用の入口も dry-run でバンドルする", () => {
    const r = run(["build"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.map((c) => c.args)).toEqual([
      "deploy --dry-run --outdir dist",
      `deploy --dry-run --outdir ${realpathSync(r.dir)}/dist/team`,
    ]);
    // 1 つ目は、これまでどおり呼ぶ側の設定に従う
    expect(r.calls[0]?.target).toBe("unset env=unset");
  });

  it("チーム用は、手元の設定や下流の設定によらず、見本の設定と追跡している例のファイルで確かめる", () => {
    const r = run(["build"], {
      env: { AWSBRIDGE_WRANGLER_CONFIG: "wrangler.team.jsonc", AWSBRIDGE_WRANGLER_ENV: "" },
    });
    expect(r.calls[0]?.target).toBe("wrangler.team.jsonc env=");
    const [path = "", env] = (r.calls[1]?.target ?? "").split(" ");
    expect(env).toBe("env=dev");
    const used = JSON.parse((r.calls[1]?.config ?? "").replace(/^\s*\/\/.*$/gm, ""));
    // 設定ファイルの中のパスは、そのファイルの場所からの相対
    const at = (p: string) => resolve(r.dir, path, "..", p);
    expect(at(used.main)).toBe(join(r.dir, "src/index-team.ts"));
    expect(at(used.alias["awsbridge:profiles"])).toBe(join(r.dir, "config/profiles.example.json"));
    expect(at(used.alias["awsbridge:teams"])).toBe(
      join(r.dir, "config/teams.example.generated.json"),
    );
    const sample = JSON.parse(
      readFileSync(join(root, "wrangler.team.jsonc"), "utf8").replace(/^\s*\/\/.*$/gm, ""),
    );
    const { main: _main, alias: _alias, $schema: _schema, ...rest } = sample;
    expect(used).toMatchObject(rest);
  });
});

describe("mise run teams:secret", () => {
  it.each(["ACCESS_POLICY_READ_TOKEN", "ACCESS_TEAM_DOMAIN"])(
    "%s を 1 つだけ登録できる。値は標準入力だけで渡り、引数にも出力にも出ない",
    (name) => {
      const r = run(["teams:secret", name], { input: "value-to-hide\n" });
      expect(r.status, r.stderr).toBe(0);
      expect(r.calls.map((c) => c.args)).toEqual([`secret put ${name}`]);
      expect(r.calls[0]?.stdin).toBe("value-to-hide");
      expect(r.calls[0]?.target).toBe("wrangler.team.jsonc env=unset");
      expect(`${r.stdout}${r.stderr}`).not.toContain("value-to-hide");
    },
  );

  it("名前なしで値をパイプしたら、取り違えて登録しないように止まる", () => {
    const r = run(["teams:secret"], { input: "value-to-hide\n" });
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.stderr).toContain("ACCESS_POLICY_READ_TOKEN");
  });

  it("決めた 2 つのほかの名前は受け付けない", () => {
    const r = run(["teams:secret", "SIGNING_JWK"]);
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([]);
  });

  it("下流の設定ファイルを使える", () => {
    const r = run(["teams:secret", "ACCESS_TEAM_DOMAIN"], {
      env: { AWSBRIDGE_WRANGLER_CONFIG: "wrangler.mine.jsonc", AWSBRIDGE_WRANGLER_ENV: "" },
    });
    expect(r.calls[0]?.target).toBe("wrangler.mine.jsonc env=");
  });
});
