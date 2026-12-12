import { setImmediate as yieldTurn } from "node:timers/promises";
import { abortError, throwIfAbortedSafe } from "./diagnostics.js";
import type { FetchLike } from "./types.js";

/** Bound decoded bytes before copying/parsing; never call response.text/arrayBuffer. */
export class ResponseLimitError extends Error {
  constructor() { super("response_body_too_large"); this.name = "ResponseLimitError"; }
}

const DECODE_BLOCK_BYTES = 64 * 1024;

export async function readBoundedText(
  response: Response,
  maxBytes: number,
  onLimit?: () => void,
  budget?: { signal: AbortSignal; deadlineMs: number },
): Promise<string> {
  if (!response.body) return "";
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("invalid byte limit");
  const bytes = new Uint8Array(Math.min(maxBytes, DECODE_BLOCK_BYTES));
  const decoder = new TextDecoder();
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => { /* already closed */ }); };
  budget?.signal.addEventListener("abort", cancel, { once: true });
  let received = 0;
  let used = 0;
  let text = "";
  let completed = false;
  let reads = 0;
  try {
    for (;;) {
      // Include empty chunks: a continuously ready reader must not starve cancellation.
      if (++reads % 256 === 0) await yieldTurn();
      // A stream of immediately resolved reads can starve the timeout callback.
      if (budget && (budget.signal.aborted || performance.now() >= budget.deadlineMs)) throw abortError();
      const { value, done } = await reader.read();
      if (done) { throwIfAbortedSafe(budget?.signal); completed = true; break; }
      if (value.byteLength > maxBytes - received) {
        onLimit?.();
        throw new ResponseLimitError();
      }
      received += value.byteLength;
      // Coalesce tiny chunks into fixed blocks. Neither the backing store nor
      // the number of decoded fragments depends on the number of reads.
      for (let offset = 0; offset < value.byteLength;) {
        const count = Math.min(value.byteLength - offset, bytes.length - used);
        bytes.set(count === value.byteLength ? value : value.subarray(offset, offset + count), used);
        offset += count;
        used += count;
        if (used === bytes.length) {
          text += decoder.decode(bytes, { stream: true });
          used = 0;
        }
      }
    }
    return text + decoder.decode(bytes.subarray(0, used));
  } finally {
    budget?.signal.removeEventListener("abort", cancel);
    if (!completed) cancel();
    reader.releaseLock();
  }
}

/** One monotonic cutoff for headers and body, even if a transport ignores abort. */
export async function fetchBoundedText(
  fetchImpl: FetchLike, url: string, init: RequestInit,
  { maxBytes, deadlineMs, signal, skipBodyStatuses }: {
    maxBytes: number; deadlineMs: number; signal?: AbortSignal; skipBodyStatuses?: readonly number[];
  },
): Promise<{ response: Response; rawText: string }> {
  throwIfAbortedSafe(signal);
  const controller = new AbortController();
  const remaining = deadlineMs - performance.now();
  if (!Number.isFinite(remaining) || remaining <= 0) throw new Error("deadline_exceeded");
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => { controller.abort(); reject(abortError()); };
  });
  const timer = setTimeout(stop, Math.ceil(remaining));
  signal?.addEventListener("abort", stop, { once: true });
  async function read() {
    // Recheck at dispatch: timers can run late and an expired request must not start.
    throwIfAbortedSafe(signal);
    if (performance.now() >= deadlineMs) throw new Error("deadline_exceeded");
    const response = await fetchImpl(url, { ...init, signal: controller.signal });
    if (skipBodyStatuses?.includes(response.status)) {
      // A refused request stays refused even if the body is broken or stalls.
      try { void response.body?.cancel().catch(() => {}); } catch { /* no diagnostic echo */ }
      return { response, rawText: "" };
    }
    const rawText = await readBoundedText(response, maxBytes, () => controller.abort(), { signal: controller.signal, deadlineMs });
    return { response, rawText };
  }
  try {
    const result = await Promise.race([read(), stopped]);
    if (performance.now() >= deadlineMs) throw new Error("deadline_exceeded");
    return result;
  } catch (error) {
    controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}
