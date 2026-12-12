/**
 * Ядро плагина: один стелс-запрос = SSRF-проверка → сайдкар → (опционально) keyless Firecrawl.
 * Общая для провайдера web_fetch и инструмента fetch_stealth.
 */

import { FirecrawlChallengeError, detectChallengePage } from "./challenge.js";
import { MAX_REQUEST_TIMEOUT_SECONDS, PLUGIN_VERSION, type StealthPluginConfig } from "./config.js";
import { throwIfAbortedSafe } from "./diagnostics.js";
import { FirecrawlKeylessError, firecrawlKeylessScrape } from "./firecrawl.js";
import {
  SidecarBlockedError,
  SidecarUnavailableError,
  sidecarDeadlineMs,
  sidecarFetch,
  type SidecarClientOptions,
} from "./sidecar.js";
import { assertStealthTargetAllowed } from "./ssrf.js";
import type { Egress, ExtractMode, FetchLike, PluginLogger, SidecarFetchOk, SidecarLayer, StealthFetchResult, StealthMethod } from "./types.js";

export interface StealthDeps {
  logger?: PluginLogger;
  /** fetch для сайдкара (в тестах — реальный fetch на фейковый сервер). */
  fetchImpl?: FetchLike;
  /** fetch для Firecrawl (в тестах — мок). */
  firecrawlFetchImpl?: FetchLike;
  firecrawlEndpoint?: string;
  busyRetries?: number;
  busyRetryDelayMs?: number;
  clientTimeoutGraceMs?: number;
}

export interface StealthFetchParams {
  source?: "web_fetch" | "fetch_stealth";
  url: string;
  extractMode: ExtractMode;
  maxChars?: number;
  egress?: Egress;
  method?: StealthMethod;
  noCache?: boolean;
}

const WARNING_MAX_CHARS = 400;
const OK_RESULTS = new Set(["ok", "success", "served", "hit", "cached"]);

export const silentLogger: PluginLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

/** Короткое предупреждение о пройденных слоях каскада и смене egress; undefined, если всё прошло с первого слоя. */
export function buildCascadeWarning(ok: SidecarFetchOk, requestedEgress: Egress): string | undefined {
  const notes: string[] = [];
  const failed = ok.layers.filter((layer, index) => index < ok.layers.length - 1 || !OK_RESULTS.has(layer.result.toLowerCase()))
    .filter((layer) => !(layer.method === ok.method && layer.egress === ok.egress && OK_RESULTS.has(layer.result.toLowerCase())));
  if (failed.length > 0) {
    notes.push(
      `cascade: ${failed
        .slice(0, 4)
        .map((layer: SidecarLayer) => `${layer.method}:${layer.egress}=${layer.result}`)
        .join(", ")}${failed.length > 4 ? ", …" : ""}; served by ${ok.method}:${ok.egress}`,
    );
  }
  if (requestedEgress !== "auto" && ok.egress && ok.egress !== requestedEgress) {
    notes.push(`egress fallback: requested ${requestedEgress}, used ${ok.egress}`);
  }
  if (notes.length === 0) {
    return undefined;
  }
  const text = `stealth ${notes.join("; ")}`;
  return text.length > WARNING_MAX_CHARS ? `${text.slice(0, WARNING_MAX_CHARS - 1)}…` : text;
}

function toResult(ok: SidecarFetchOk, requestedEgress: Egress): StealthFetchResult {
  const warning = buildCascadeWarning(ok, requestedEgress);
  return {
    url: ok.url,
    finalUrl: ok.finalUrl,
    status: ok.status,
    ...(ok.title ? { title: ok.title } : {}),
    ...(ok.contentType ? { contentType: ok.contentType } : {}),
    extractor: `stealth:${ok.method}:${ok.egress}`,
    method: ok.method,
    egress: ok.egress,
    text: ok.text,
    rawLength: ok.rawLength,
    truncated: ok.truncated,
    tookMs: ok.tookMs,
    ...(ok.cached !== undefined ? { cached: ok.cached } : {}),
    ...(warning ? { warning } : {}),
    layers: ok.layers,
  };
}

async function firecrawlFallback(
  params: StealthFetchParams,
  cfg: StealthPluginConfig,
  deps: StealthDeps,
  signal: AbortSignal | undefined,
  reason: string,
  deadlineMs: number,
  timing: { fallbackStarted: boolean },
): Promise<StealthFetchResult> {
  const result = await firecrawlKeylessScrape({
    url: params.url,
    extractMode: params.extractMode,
    noCache: params.noCache,
    timeoutSeconds: Math.min(cfg.sidecarTimeoutSeconds, 60),
    signal,
    fetchImpl: (input, init) => {
      throwIfAbortedSafe(signal);
      if (deadlineMs - performance.now() < 1_000) throw new Error("deadline_exceeded");
      timing.fallbackStarted = true;
      return (deps.firecrawlFetchImpl ?? fetch)(input, init);
    },
    endpoint: deps.firecrawlEndpoint,
  }, deadlineMs);
  // Firecrawl без ключа отдаёт 200 и на странице капчи — такой «успех» откатом не считается.
  const challenge = detectChallengePage({ finalUrl: result.finalUrl, title: result.title, text: result.text });
  if (challenge) {
    throw new FirecrawlChallengeError(challenge);
  }
  const warning = `${reason}; served by keyless Firecrawl${result.warning ? ` (${result.warning})` : ""}`;
  return {
    url: result.url,
    finalUrl: result.finalUrl,
    status: result.status,
    ...(result.title ? { title: result.title } : {}),
    extractor: "stealth:firecrawl",
    method: "firecrawl",
    egress: "firecrawl",
    text: result.text,
    rawLength: result.rawLength,
    truncated: false,
    tookMs: result.tookMs,
    warning: warning.length > WARNING_MAX_CHARS ? `${warning.slice(0, WARNING_MAX_CHARS - 1)}…` : warning,
    fallback: "firecrawl",
  };
}

/** Текст для хвоста ошибки: заглушка от Firecrawl либо техническая ошибка отката. */
function describeFallbackFailure(err: unknown): string {
  if (err instanceof FirecrawlChallengeError) {
    return err.message;
  }
  const detail = err instanceof FirecrawlKeylessError ? err.message : "transport_failed";
  return `Firecrawl fallback failed: ${detail}`;
}

function fallbackReason(error: SidecarBlockedError | SidecarUnavailableError): string {
  if (error instanceof SidecarUnavailableError) return "stealth-fetch sidecar unavailable";
  const layers = error.layers.slice(0, 4).map((l) => `${l.method}:${l.egress}=${l.result}`);
  return "stealth cascade blocked by " + error.protection + (layers.length ? " (" + layers.join(", ") + ")" : "");
}

/** Ошибки конфигурации, политики и отмена никогда не запускают внешний запрос. */
async function fetchPage(
  params: StealthFetchParams,
  cfg: StealthPluginConfig,
  deps: StealthDeps,
  timing: { startedAt: number; fallbackStarted: boolean },
  signal?: AbortSignal,
): Promise<StealthFetchResult> {
  throwIfAbortedSafe(signal);
  const egress = params.egress ?? cfg.defaultEgress;
  // The public release has no supported proxy route. Reject outside the
  // fallback catch so neither the sidecar nor hosted readers receive the URL.
  if (egress === "ru") {
    throw new Error("proxy_route_unsupported");
  }
  const target = assertStealthTargetAllowed(params.url);
  const client: SidecarClientOptions = {
    baseUrl: cfg.sidecarBaseUrl,
    fetchImpl: deps.fetchImpl,
    logger: deps.logger,
    signal,
    busyRetries: deps.busyRetries,
    busyRetryDelayMs: deps.busyRetryDelayMs,
    clientTimeoutGraceMs: deps.clientTimeoutGraceMs,
  };
  const request = {
    url: target.toString(),
    extractMode: params.extractMode,
    ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
    egress,
    method: params.method ?? "auto",
    timeoutSeconds: Math.min(cfg.sidecarTimeoutSeconds, MAX_REQUEST_TIMEOUT_SECONDS),
    ...(params.noCache ? { noCache: true } : {}),
  };

  const deadlineMs = sidecarDeadlineMs(request.timeoutSeconds, client.clientTimeoutGraceMs, timing.startedAt);
  try {
    return toResult(await sidecarFetch(request, client, deadlineMs), egress);
  } catch (err) {
    throwIfAbortedSafe(signal);
    if (!(err instanceof SidecarBlockedError || err instanceof SidecarUnavailableError)) throw err;
    const failure = err instanceof SidecarBlockedError ? err : new SidecarUnavailableError(
      `stealth-fetch sidecar unavailable (systemctl status stealth-fetch): ${err.message}`,
    );
    // Do not disclose the URL to a fallback without even one full second left.
    if (!cfg.firecrawlFallback || deadlineMs - performance.now() < 1_000) throw failure;

    try {
      return await firecrawlFallback(params, cfg, deps, signal, fallbackReason(failure), deadlineMs, timing);
    } catch (fallbackErr) {
      throwIfAbortedSafe(signal);
      if (!timing.fallbackStarted) throw failure;
      if (failure instanceof SidecarBlockedError) {
        throw new SidecarBlockedError(failure, fallbackErr instanceof FirecrawlChallengeError ? fallbackErr : "firecrawl_failed");
      }
      throw new SidecarUnavailableError(`${failure.message}; ${describeFallbackFailure(fallbackErr)}`);
    }
  }
}

/** Одна итоговая запись на вызов плагина, без URL и сообщений транспорта. */
export async function runStealthFetch(
  params: StealthFetchParams,
  cfg: StealthPluginConfig,
  deps: StealthDeps = {},
  signal?: AbortSignal,
): Promise<StealthFetchResult> {
  const logger = deps.logger ?? silentLogger;
  const startedAt = performance.now();
  const timing = { startedAt, fallbackStarted: false };
  const { source } = params;
  const caller = source === "web_fetch" || source === "fetch_stealth" ? source : "api";
  const prefix = `[stealth-fetch] v${PLUGIN_VERSION} source=${caller}`;
  let result: StealthFetchResult;
  try {
    result = await fetchPage(params, cfg, deps, timing, signal);
    throwIfAbortedSafe(signal);
  } catch (err) {
    const outcome = signal?.aborted ? "aborted"
      : err instanceof SidecarBlockedError ? "blocked"
      : err instanceof SidecarUnavailableError ? "unavailable" : "error";
    const failedFallback = timing.fallbackStarted && (outcome === "blocked" || outcome === "unavailable");
    const elapsedMs = Math.round(performance.now() - startedAt);
    logger.warn(`${prefix} outcome=${outcome} elapsedMs=${elapsedMs}${failedFallback ? " fallback=failed" : ""}`);
    throw err;
  }
  const elapsedMs = Math.round(performance.now() - startedAt);
  // При откате длительность последнего шага не отражает ожидания первого.
  if (result.fallback) result.tookMs = elapsedMs;
  const outcome = result.status >= 200 && result.status < 300 ? "ok" : "http_error";
  logger.info(
    `${prefix} outcome=${outcome} ${result.extractor} status=${result.status} chars=${result.text.length} tookMs=${result.tookMs} elapsedMs=${elapsedMs}${result.cached ? " cached" : ""}`,
  );
  return result;
}
