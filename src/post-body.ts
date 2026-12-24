// POST 本文の読み取りと上限。/mcp とチームの入口で同じものを使う。
export const MAX_POST_BYTES = 32 * 1024 * 1024;

/**
 * 本文を読んで返す。上限を超えたら null（応答は呼ぶ側で作る）。読めなければ例外。
 * Content-Length は早期拒否だけに使い、デコード前の実バイト数も必ず検査する。
 */
export async function readPostBody(request: Request, limit: number): Promise<string | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > limit) {
    void request.body?.cancel().catch(() => {});
    return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}
