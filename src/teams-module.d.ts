// wrangler の alias で差し替える JSON モジュール。実体はビルドの出力（config/teams.generated.json。
// または下流が alias で指す自前のファイル）。形は TeamsBundle で、取り込む側が実行時に検証する。
declare module "awsbridge:teams" {
  const teams: unknown;
  export default teams;
}
