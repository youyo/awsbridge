// 実際の IAM の状態の検査（A1〜A11）。期待値は expected-iam.ts から作る。
import { type Finding, notImplemented, type SnapshotCheckInput } from "./static-checks";

export function checkAws(_input: SnapshotCheckInput): Finding[] {
  return notImplemented("A", 11);
}
