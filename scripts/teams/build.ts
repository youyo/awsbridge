// mise run teams:build の入口。
// 設定（既定 config/teams/）を検証・展開して、Worker に取り込む 1 つの設定（既定 config/teams.generated.json）を書く。
// 終了コード: 0 = 成功、1 = 設定が無い・不正、2 = 引数の誤り。失敗したら書き出し先を残さない。
import { rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { TeamsConfigError } from "../../src/teams/config";
import { buildTeamsBundle, readTeamsSources, serializeTeamsBundle } from "./lib/build";

const DEFAULT_DIR = "config/teams";
const DEFAULT_OUT = "config/teams.generated.json";
// 書き出し先は先に消すので、設定などの別のファイルを指せないようにする
const OUT_SUFFIX = ".generated.json";

function usage(): never {
  console.error(
    `使い方: build.ts [--dir <設定のディレクトリ>] [--out <書き出し先（*${OUT_SUFFIX}）>]`,
  );
  process.exit(2);
}

function options(): { dir: string; out: string } {
  try {
    const { values } = parseArgs({
      options: { dir: { type: "string" }, out: { type: "string" } },
      strict: true,
      allowPositionals: false,
    });
    const out = values.out ?? DEFAULT_OUT;
    if (!out.endsWith(OUT_SUFFIX)) usage();
    return { dir: resolve(values.dir ?? DEFAULT_DIR), out: resolve(out) };
  } catch {
    return usage();
  }
}

const { dir, out } = options();
try {
  // 前回の生成物が残っていると、失敗したのに古い権限のまま配れてしまう
  rmSync(out, { force: true });
  const { bundle, warnings } = buildTeamsBundle(readTeamsSources(dir));
  writeFileSync(out, serializeTeamsBundle(bundle));
  for (const warning of warnings) console.error(`teams:build 警告: ${warning}`);
  const count = (o: object) => Object.keys(o).length;
  console.log(
    `teams:build: 生成した（チーム ${count(bundle.teams)}、アカウント ${count(bundle.accounts)}、用途 ${count(bundle.profiles)}）`,
  );
} catch (e) {
  // 想定外の失敗の文面には値が入りうるので、設定の誤りのほかは種類だけを出す
  const reason =
    e instanceof TeamsConfigError
      ? e.message
      : ((e as NodeJS.ErrnoException).code ?? (e as Error).name);
  console.error(`teams:build 失敗: ${reason}`);
  process.exit(1);
}
