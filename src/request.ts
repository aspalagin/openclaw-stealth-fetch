/** Нормализация на входе в runStealthFetch. Источник задаёт адаптер, не параметры вызова. */
import { MIN_TOOL_MAX_CHARS, TOOL_NAME, StealthConfigError, resolvePluginConfig, resolveToolDefaultMaxChars } from "./config.js";
import { throwIfAbortedSafe } from "./diagnostics.js";
import type { StealthDeps, StealthFetchParams } from "./stealth.js";
import { EGRESS_VALUES, EXTRACT_MODE_VALUES, METHOD_VALUES } from "./types.js";

export interface RequestDeps extends StealthDeps {
  /** Снимок из register(api) используется только при отсутствии живой записи плагина. */
  pluginConfig?: Record<string, unknown>;
}

export interface ToolDeps extends RequestDeps {
  resolveConfig?: () => unknown;
}

export interface ProviderExecuteArgs {
  url?: unknown;
  extractMode?: unknown;
  maxChars?: unknown;
}

export function resolveRequestConfig(ctx: { config?: unknown } | undefined, deps: RequestDeps) {
  try {
    return resolvePluginConfig({ config: ctx?.config, pluginConfig: deps.pluginConfig });
  } catch (err) {
    if (err instanceof StealthConfigError) {
      deps.logger?.error(err.message);
    }
    throw err;
  }
}

function readMaxChars(raw: unknown, source: StealthFetchParams["source"]): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const value = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (Number.isInteger(value) && value >= (source === TOOL_NAME ? MIN_TOOL_MAX_CHARS : 1)) return value;
  if (source === TOOL_NAME) throw new Error(`maxChars must be an integer >= ${MIN_TOOL_MAX_CHARS}`);
  return undefined;
}

function readEnum<T extends string>(args: Record<string, unknown>, key: string, allowed: readonly T[]): T | undefined {
  const raw = args[key];
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
  if (!value) return undefined;
  const match = allowed.find((entry) => entry === value);
  if (!match) throw new Error(`${key} must be one of ${allowed.join(", ")}`);
  return match;
}

export function prepareToolRequest(raw: unknown, deps: ToolDeps, signal?: AbortSignal) {
  throwIfAbortedSafe(signal);
  const args = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) throw new Error("url is required");
  const extractMode = readEnum(args, "extractMode", EXTRACT_MODE_VALUES) ?? "markdown";
  const egress = readEnum(args, "egress", EGRESS_VALUES);
  const method = readEnum(args, "method", METHOD_VALUES);
  const noCache = args.noCache === true;
  // Один снимок на вызов: тот же конфиг задаёт настройки плагина и лимит текста.
  const config = deps.resolveConfig?.();
  const cfg = resolveRequestConfig({ config }, deps);
  const maxChars = readMaxChars(args.maxChars, TOOL_NAME) ?? resolveToolDefaultMaxChars(config);
  const params = { source: TOOL_NAME, url, extractMode, maxChars, egress, method, noCache } satisfies StealthFetchParams;
  return { cfg, params };
}

export function prepareProviderRequest(
  args: ProviderExecuteArgs,
  ctx: { config?: unknown } | undefined,
  deps: RequestDeps,
  signal?: AbortSignal,
) {
  throwIfAbortedSafe(signal);
  const cfg = resolveRequestConfig(ctx, deps);
  // У web_fetch нет параметров инструмента; неизвестный режим и неверный лимит не фатальны.
  const params = {
    source: "web_fetch",
    extractMode: args.extractMode === "text" ? "text" : "markdown",
    url: typeof args.url === "string" ? args.url : "",
    maxChars: readMaxChars(args.maxChars, "web_fetch"),
  } satisfies StealthFetchParams;
  return { cfg, params };
}
