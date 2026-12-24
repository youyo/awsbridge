// mise run teams:diff の入口。変更前（--base）と後（--dir）の設定から、権限の増減を Markdown の表で出す。
// --base-snapshot と --snapshot（teams:collect の保存先）を渡すと、メンバーの増減を人数で足す。
// 表は判断の材料で、「増」があっても終了コードは 0。2 = 引数の誤り・入力が無いか読めない。
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { safeKey, TeamsConfigError } from "../../src/teams/config";
import { readTeamsSources } from "./lib/build";
import { diffTeams, renderDiff } from "./lib/diff";

const USAGE =
  "使い方: diff.ts --base <変更前の設定> [--dir <変更後の設定>] [--base-snapshot <ディレクトリ> --snapshot <ディレクトリ>]";

function options() {
  try {
    const { values } = parseArgs({
      options: {
        base: { type: "string" },
        dir: { type: "string" },
        "base-snapshot": { type: "string" },
        snapshot: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
    const { base, snapshot } = values;
    const baseSnapshot = values["base-snapshot"];
    if (base === undefined || (snapshot === undefined) !== (baseSnapshot === undefined))
      return undefined;
    return {
      base: resolve(base),
      dir: resolve(values.dir ?? "config/teams"),
      members:
        snapshot === undefined || baseSnapshot === undefined
          ? undefined
          : { before: resolve(baseSnapshot), after: resolve(snapshot) },
    };
  } catch {
    return undefined;
  }
}

function main(): number {
  const args = options();
  if (!args) {
    console.error(USAGE);
    return 2;
  }
  process.stdout.write(
    renderDiff(diffTeams(readTeamsSources(args.base), readTeamsSources(args.dir), args.members)),
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (e) {
  // 設定の誤りの文面は値を含まない。ほかの失敗は、種類だけを出す
  const detail = e instanceof TeamsConfigError ? e.message : safeKey((e as Error).name);
  console.error(`teams:diff 失敗: ${detail}`);
  process.exitCode = 2;
}
