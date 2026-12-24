/**
 * Read a response body with a HARD ceiling enforced DURING the read. `res.text()`
 * would buffer the entire (untrusted) body into memory first, so a hostile
 * endpoint could return hundreds of MB and exhaust the Worker's ~128MB isolate
 * before any cap applied. We stream chunks until `maxChars` is reached, then
 * cancel the reader so the remaining bytes are never downloaded - bounding peak
 * memory to ~maxChars plus one chunk.
 */
export async function readCappedText(res: Response, maxChars: number): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, maxChars);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  try {
    while (out.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}
