import { describe, expect, it, vi } from "vitest";
import { StealthConfigError } from "../src/config.js";
import { createStealthWebFetchProvider, type WebFetchProviderContext } from "../src/provider.js";
import { configResolverFromContext, createFetchStealthTool, FETCH_STEALTH_PARAMETERS } from "../src/tool.js";
import { okPayload, openclawConfig } from "./helpers.js";

const url = "https://example.com/";

function entries(pluginConfig: Record<string, unknown> = {}) {
  const ctx: WebFetchProviderContext = {};
  const getRuntimeConfig = vi.fn(() => ctx.config ?? {});
  const requests: Record<string, unknown>[] = [];
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const firecrawlFetchImpl = vi.fn(async () => Response.json({}));
  const deps = {
    pluginConfig, logger, firecrawlFetchImpl,
    fetchImpl: async (_input: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json(okPayload());
    },
  };
  const resolveConfig = configResolverFromContext({ getRuntimeConfig, runtimeConfig: openclawConfig({ defaultEgress: "ru" }) });
  const tool = createFetchStealthTool({ ...deps, resolveConfig });
  const provider = createStealthWebFetchProvider(deps).createTool(ctx)!;
  return { tool, provider, requests, logger, ctx, getRuntimeConfig, firecrawlFetchImpl };
}

describe("контракт fetch_stealth и web_fetch", () => {
  it("не наследует внешний сервис при смене локального профиля на стандартный", async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: unknown) => {
      calls.push(String(input));
      return Response.json({ ok: false, protection: "unknown", layers: [] });
    });
    const firecrawlFetchImpl = vi.fn(async () => Response.json({ success: true, data: { markdown: "Example article" } }));
    const deps = { pluginConfig: { sidecar: { baseUrl: "http://127.0.0.1:18802" }, firecrawlFallback: true },
      fetchImpl, firecrawlFetchImpl };
    const ctx: WebFetchProviderContext = {};
    const provider = createStealthWebFetchProvider(deps).createTool(ctx)!;
    const tool = createFetchStealthTool({ ...deps, resolveConfig: () => ctx.config });
    await provider.execute({ url });
    await tool.execute("first", { url });
    expect(firecrawlFetchImpl).toHaveBeenCalledTimes(2);
    ctx.config = openclawConfig({});
    await expect(provider.execute({ url })).rejects.toThrow("cascade_exhausted");
    await expect(tool.execute("second", { url })).rejects.toThrow("cascade_exhausted");
    expect(firecrawlFetchImpl).toHaveBeenCalledTimes(2);
    expect(calls).toEqual([18802, 18802, 18801, 18801].map((port) => "http://127.0.0.1:" + port + "/fetch"));
  });

  it("обновляет конфиг на каждом вызове, не смешивая живую запись со снимком", async () => {
    const { tool, provider, requests, ctx, getRuntimeConfig } = entries({ defaultEgress: "direct", sidecar: { timeoutSeconds: 30 } });
    await tool.execute("t", { url });
    await provider.execute({ url });
    ctx.config = openclawConfig({}, { tools: { web: { fetch: { maxChars: 500, maxCharsCap: 300 } } } });
    await tool.execute("t", { url });
    await provider.execute({ url });
    expect(getRuntimeConfig).toHaveBeenCalledTimes(2);
    expect(requests.slice(0, 2)).toMatchObject([{ egress: "direct", timeoutSeconds: 30 }, { egress: "direct", timeoutSeconds: 30 }]);
    expect(requests.slice(2)).toMatchObject([{ egress: "auto", timeoutSeconds: 90, maxChars: 300 }, { egress: "auto", timeoutSeconds: 90 }]);
    expect(requests[3]).not.toHaveProperty("maxChars");
  });

  it("сохраняет источник, обработку текста и набор полей каждого входа", async () => {
    const { tool, provider, requests, logger } = entries();
    const args = { url, extractMode: " TEXT ", maxChars: " 100 ", egress: " DIRECT ", method: " HTTP ", noCache: true };
    const explicit = await tool.execute("t", { ...args, source: "web_fetch" });
    const implicit = await provider.execute({ ...args, source: "fetch_stealth" });
    expect(requests[0]).toMatchObject({ extractMode: "text", maxChars: 100, method: "http", egress: "direct", noCache: true });
    expect(requests[1]).toEqual({ url, extractMode: "markdown", maxChars: 100, method: "auto", egress: "auto", timeoutSeconds: 90 });
    expect(logger.info).toHaveBeenNthCalledWith(1, expect.stringContaining("source=fetch_stealth "));
    expect(logger.info).toHaveBeenNthCalledWith(2, expect.stringContaining("source=web_fetch "));
    expect(explicit.details).toMatchObject({
      text: expect.stringContaining("EXTERNAL_UNTRUSTED_CONTENT"),
      title: expect.stringContaining("EXTERNAL_UNTRUSTED_CONTENT"),
    });
    expect(implicit).toMatchObject({ text: okPayload().text, title: okPayload().title });
  });

  it("проверяет перечисления схемы и лимит строго только для явного инструмента", async () => {
    const { tool, provider, requests } = entries();
    const schema = FETCH_STEALTH_PARAMETERS.properties;
    for (const key of ["extractMode", "method", "egress"] as const) {
      await expect(tool.execute("t", { url, [key]: "unknown" })).rejects.toThrow(key + " must be one of " + schema[key].enum.join(", "));
    }
    await expect(tool.execute("t", { url, maxChars: schema.maxChars.minimum - 1 })).rejects.toThrow("maxChars must be an integer >= 100");
    await provider.execute({ url, extractMode: "html", maxChars: " 1 " });
    await provider.execute({ url, extractMode: "text", maxChars: 1.5 });
    expect(requests).toMatchObject([{ extractMode: "markdown", maxChars: 1 }, { extractMode: "text" }]);
    expect(requests[1]).not.toHaveProperty("maxChars");
  });

  it("отмена предшествует конфигу, ошибки конфигурации логируются по одной на вызов", async () => {
    const { tool, provider, logger, requests, getRuntimeConfig } = entries({ defaultEgress: "invalid" });
    const signal = AbortSignal.abort();
    await expect(tool.execute("t", {}, signal)).rejects.toThrow(/aborted/);
    await expect(provider.execute({}, { signal })).rejects.toThrow(/aborted/);
    await expect(tool.execute("t", {})).rejects.toThrow("url is required");
    expect(getRuntimeConfig).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    await expect(tool.execute("t", { url, maxChars: 0 })).rejects.toBeInstanceOf(StealthConfigError);
    await expect(provider.execute({})).rejects.toBeInstanceOf(StealthConfigError);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(0);
  });

  it("ru из аргумента или конфига отклоняется до обоих транспортов", async () => {
    const { tool, provider, requests, ctx, firecrawlFetchImpl } = entries({ firecrawlFallback: true });
    await expect(tool.execute("t", { url, egress: " RU " })).rejects.toThrow("proxy_route_unsupported");
    ctx.config = openclawConfig({ defaultEgress: "ru", firecrawlFallback: true });
    await expect(tool.execute("t", { url })).rejects.toThrow("proxy_route_unsupported");
    await expect(provider.execute({ url, egress: "direct" })).rejects.toThrow("proxy_route_unsupported");
    expect(requests).toHaveLength(0);
    expect(firecrawlFetchImpl).not.toHaveBeenCalled();
  });
});
