// 実際の Cloudflare Access の状態の検査（C1〜C6）。
import { type Finding, notImplemented, type SnapshotCheckInput } from "./static-checks";

export function checkAccess(_input: SnapshotCheckInput): Finding[] {
  return notImplemented("C", 6);
}
