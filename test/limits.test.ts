import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidecarRequestError } from "../src/sidecar.js";
import { runStealthFetch } from "../src/stealth.js";
import { readBoundedText, ResponseLimitError } from "../src/streams.js";

const block = 64 * 1024;

describe("bounded UTF-8 decoding", () => {
  it("coalesces tiny and empty chunks without reserving the 32 MiB cap", async () => {
    const response = new Response(new ReadableStream<Uint8Array>({
      start(c) {
        const byte = Uint8Array.of(97);
        for (let i = 0; i < 2048; i++) { c.enqueue(new Uint8Array(0)); c.enqueue(byte); }
        c.close();
      },
    }));
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    try {
      const text = await readBoundedText(response, 32 * 1024 * 1024);
      expect(text).toBe("a".repeat(2048));
      expect(decode).toHaveBeenCalledTimes(1);
      const input = decode.mock.calls[0][0];
      expect(ArrayBuffer.isView(input) && input.buffer.byteLength).toBe(block);
    } finally { decode.mockRestore(); }
  });

  it("handles split BOM, code points across blocks, large chunks and incomplete trailing bytes", async () => {
    const bytes = new TextEncoder().encode("\uFEFF" + "x".repeat(block - 4) + "😀" + "я".repeat(block) + "€");
    const input = bytes.subarray(0, -1);
    const response = new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(input.subarray(0, 1)); c.enqueue(input.subarray(1)); c.close(); },
    }));
    expect(await readBoundedText(response, input.length)).toBe(new TextDecoder().decode(input));
    expect(response.body?.locked).toBe(false);
  });

  it("counts bytes before copying and releases the reader even if cancellation never settles", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const response = new Response(new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(Uint8Array.of(0xc3)); c.enqueue(Uint8Array.of(0xa9, 0x61)); }, cancel,
    }));
    await expect(readBoundedText(response, 2)).rejects.toBeInstanceOf(ResponseLimitError);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
  });
});

const params = { source: "web_fetch", url: "https://example.com/", extractMode: "markdown" } as const;
const config = {
  sidecarBaseUrl: "http://127.0.0.1:18801", sidecarTimeoutSeconds: 5,
  defaultEgress: "direct", firecrawlFallback: true,
} as const;
const busy = () => new Response(null, { status: 503 });
const blocked = () => Response.json({ ok: false });
const success = () => Response.json({ success: true, data: { markdown: "Ordinary article" } });

it.each([400, 403, 429])("preserves refusal %i without reading the body or contacting a reader", async (status) => {
  const firecrawlFetchImpl = vi.fn(async () => success());
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  for (const body of [
    new ReadableStream<Uint8Array>({ start(c) { c.error(new Error("unreadable")); } }),
    new ReadableStream<Uint8Array>({ cancel }),
  ]) {
    const fetchImpl = vi.fn(async () => new Response(body, { status }));
    const result = runStealthFetch(params, config, { fetchImpl, firecrawlFetchImpl });
    if (status === 429) {
      await expect(result).rejects.toBeInstanceOf(SidecarRequestError);
      await expect(result).rejects.toMatchObject({ status: 429 });
    } else {
      await expect(result).rejects.toThrow(status === 400 ? /rejected the URL/ : /SSRF policy/);
    }
    expect(fetchImpl).toHaveBeenCalledOnce();
  }
  expect(cancel).toHaveBeenCalledOnce();
  expect(firecrawlFetchImpl).not.toHaveBeenCalled();
});

it("stops on legacy HTTP 200 ok:false status:429 without retry or Firecrawl", async () => {
  const fetchImpl = vi.fn(async () => Response.json({ ok: false, status: 429 }));
  const firecrawlFetchImpl = vi.fn(async () => success());
  const result = runStealthFetch(params, config, { fetchImpl, firecrawlFetchImpl });
  await expect(result).rejects.toBeInstanceOf(SidecarRequestError);
  await expect(result).rejects.toMatchObject({ status: 429 });
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(firecrawlFetchImpl).not.toHaveBeenCalled();
});

it("lets pending cancellation run during a burst of empty chunks", async () => {
  const controller = new AbortController();
  let reads = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (++reads === 1) setImmediate(() => controller.abort());
      if (reads > 2048) c.close(); else c.enqueue(new Uint8Array(0));
    },
  });
  const pending = readBoundedText(new Response(body), 1024, undefined, {
    signal: controller.signal, deadlineMs: performance.now() + 5_000,
  });
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(reads).toBeLessThan(2048);
});

describe("one monotonic client deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", () => { throw new Error("unexpected transport"); });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("checks remaining time again at dispatch before counting an external attempt", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const fallback = vi.fn(async () => success());
    try {
      await expect(runStealthFetch(params, config, {
        logger, firecrawlFetchImpl: fallback,
        fetchImpl: async () => { now.mockReturnValue(19_000); throw new Error("offline"); },
        get firecrawlEndpoint() { now.mockReturnValue(19_001); return undefined; },
      })).rejects.toMatchObject({ name: "SidecarUnavailableError" });
      expect(fallback).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("fallback=failed"));
    } finally { now.mockRestore(); }
  });

  it("keeps full ordinary server limits inside the single grace period", async () => {
    const seconds: number[] = [];
    let fallbackMs = 0;
    const result = runStealthFetch(params, { ...config, sidecarTimeoutSeconds: 120 }, {
      fetchImpl: async (_, init) => {
        seconds.push(JSON.parse(String(init?.body)).timeoutSeconds);
        return seconds.length < 3 ? busy() : blocked();
      },
      firecrawlFetchImpl: async (_, init) => { fallbackMs = JSON.parse(String(init?.body)).timeout; return success(); },
    });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(result).resolves.toMatchObject({ fallback: "firecrawl", tookMs: 6_000 });
    expect(seconds).toEqual([110, 110, 110]);
    expect(fallbackMs).toBe(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("charges busy delay and the next attempt to the same budget as a stalled fallback", async () => {
    const seconds: number[] = [];
    let fallbackMs = 0;
    let signal: AbortSignal | undefined;
    const result = runStealthFetch(params, config, {
      clientTimeoutGraceMs: 0,
      fetchImpl: async (_, init) => {
        seconds.push(JSON.parse(String(init?.body)).timeoutSeconds);
        if (seconds.length === 1) return busy();
        await new Promise((resolve) => setTimeout(resolve, 750));
        return blocked();
      },
      firecrawlFetchImpl: async (_, init) => {
        fallbackMs = JSON.parse(String(init?.body)).timeout;
        signal = init?.signal ?? undefined;
        return new Promise<Response>(() => {}); // Deliberately ignores abort.
      },
    });
    const rejected = expect(result).rejects.toThrow("Firecrawl fallback failed");
    await vi.advanceTimersByTimeAsync(4_999);
    expect(seconds).toEqual([5, 2]);
    expect(fallbackMs).toBe(1_250);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends a long busy wait at expiration without another call or a false fallback diagnostic", async () => {
    const fetchImpl = vi.fn(async () => busy());
    const firecrawlFetchImpl = vi.fn(async () => success());
    const warn = vi.fn();
    const result = runStealthFetch(params, config, {
      fetchImpl, firecrawlFetchImpl, busyRetryDelayMs: 30_000,
      logger: { warn, info: vi.fn(), error: vi.fn() },
    });
    const rejected = expect(result).rejects.toThrow("deadline_exceeded");
    await vi.advanceTimersByTimeAsync(19_999); // 5s + one default 15s grace
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(firecrawlFetchImpl).not.toHaveBeenCalled();
    expect(warn.mock.calls[0][0]).not.toContain("fallback=");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a hanging sidecar body at the deadline without starting fallback", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ cancel }));
    const firecrawlFetchImpl = vi.fn(async () => success());
    const result = runStealthFetch(params, config, { fetchImpl: async () => response, firecrawlFetchImpl });
    const rejected = expect(result).rejects.toMatchObject({ name: "SidecarUnavailableError" });
    await vi.advanceTimersByTimeAsync(20_000);
    await rejected;
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.body?.locked).toBe(false);
    expect(firecrawlFetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not start fallback after expiry even if the timer could not run", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const firecrawlFetchImpl = vi.fn(async () => success());
    try {
      await expect(runStealthFetch(params, config, {
        fetchImpl: async () => { now.mockReturnValue(20_000); throw new Error("late failure"); },
        firecrawlFetchImpl,
      })).rejects.toMatchObject({ name: "SidecarUnavailableError" });
      expect(firecrawlFetchImpl).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { now.mockRestore(); }
  });

  it("preserves the shorter 60s + 10s fallback client cap when more time remains", async () => {
    let signal: AbortSignal | undefined;
    const result = runStealthFetch(params, { ...config, sidecarTimeoutSeconds: 90 }, {
      fetchImpl: async () => blocked(),
      firecrawlFetchImpl: async (_, init) => {
        signal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
    });
    const rejected = expect(result).rejects.toThrow("Firecrawl fallback failed");
    await vi.advanceTimersByTimeAsync(69_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejected;
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels the busy delay immediately without disclosing abort details or calling fallback", async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => busy());
    const firecrawlFetchImpl = vi.fn(async () => success());
    const result = runStealthFetch(params, config, { fetchImpl, firecrawlFetchImpl }, controller.signal);
    await vi.advanceTimersByTimeAsync(1);
    controller.abort(new Error("synthetic reason"));
    await expect(result).rejects.toMatchObject({ name: "AbortError", message: "aborted" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(firecrawlFetchImpl).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects ru and private targets before either transport", async () => {
    const transport = vi.fn(async () => success());
    const deps = { fetchImpl: transport, firecrawlFetchImpl: transport };
    await expect(runStealthFetch({ ...params, egress: "ru" }, config, deps)).rejects.toThrow("proxy_route_unsupported");
    await expect(runStealthFetch(params, { ...config, defaultEgress: "ru" }, deps)).rejects.toThrow("proxy_route_unsupported");
    await expect(runStealthFetch({ ...params, url: "http://127.0.0.1/" }, config, deps)).rejects.toThrow("Blocked");
    expect(transport).not.toHaveBeenCalled();
  });
});
