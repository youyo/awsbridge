// mise run deploy:worker の最初の確認。配るのに使う wrangler の設定がチーム用（alias に awsbridge:teams がある）なら、
// ビルドと検査を飛ばして配らないように止める。
// 終了コード: 0 = チーム用ではない（何も出さない）、2 = チーム用か、チーム用ではないと言い切れない。
// 設定が無い・壊れているときの扱いは wrangler に任せる。
import { readFileSync } from "node:fs";
import ts from "typescript";

const ALIAS = "awsbridge:teams";

function isForTeams(source: string): boolean {
  const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", source);
  // JSONC として読めなければ、名前が書いてあるだけで止める
  if (error) return source.includes(ALIAS);
  const alias = config?.alias;
  return typeof alias === "object" && alias !== null && Object.hasOwn(alias, ALIAS);
}

// 既定は scripts/wrangler.sh と同じ
const path = process.env.AWSBRIDGE_WRANGLER_CONFIG || "wrangler.jsonc";
let source = "";
try {
  source = readFileSync(path, "utf8");
} catch {
  // 読めない設定は wrangler が止める
}
if (isForTeams(source)) {
  console.error(
    `deploy:worker: この wrangler の設定はチーム用（alias に ${ALIAS} がある）なので、配らずに止めました。チームの設定のビルドと検査を通す \`mise run teams:deploy\` を使ってください。`,
  );
  process.exitCode = 2;
}
