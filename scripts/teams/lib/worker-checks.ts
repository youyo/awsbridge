// 配置済みの Worker の状態の検査（W1〜W3）。
import { type Finding, notImplemented, type SnapshotCheckInput } from "./static-checks";

export function checkWorker(_input: SnapshotCheckInput): Finding[] {
  return notImplemented("W", 3);
}
