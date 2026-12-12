/**
 * HTTP-клиент сайдкара stealth-fetch (POST /fetch, GET /health).
 *
 * Классификация исходов:
 *  - SidecarFetchOk            — 200 ok:true;
 *  - SidecarBlockedError       — 200 ok:false (кроме status:429) → кандидат на Firecrawl-откат;
 *  - SidecarUnavailableError   — ECONNREFUSED/таймаут/5xx/503 busy после повторов/битый JSON → кандидат на откат;
 *  - SidecarRequestError       — 400 (невалидный URL) или 429 (лимит запросов), без отката;
 *  - SsrFBlockedError          — 403 (SSRF-блок сайдкара), без отката;
 *  - AbortError               — внешний AbortSignal сработал; исходную причину не раскрываем.
 */

import { SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { abortError, diagnosticLabel, diagnosticReason, throwIfAbortedSafe } from "./diagnostics.js";
import { fetchBoundedText, ResponseLimitError } from "./streams.js";
import type { FetchLike, PluginLogger, SidecarFetchOk, SidecarFetchRequest, SidecarHealth, SidecarLayer } from "./types.js";

export const DEFAULT_BUSY_RETRIES = 2;
export const DEFAULT_BUSY_RETRY_DELAY_MS = 3_000;
/** Запас клиентского таймаута поверх timeoutSeconds, который исполняет сам сайдкар. */
export const DEFAULT_CLIENT_TIMEOUT_GRACE_MS = 15_000;
export const DEFAULT_REQUEST_TIMEOUT_SECONDS = 90;
/** Ответ сайдкара читаем целиком, но ограничиваем на случай ошибки в нём. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export class SidecarUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SidecarUnavailableError";
  }
}

/** Из ответа с ok:false не переносим в ошибку URL, тексты и произвольные поля. */
interface BlockDetails {
  protection?: unknown;
  layers?: unknown;
  status?: unknown;
  tookMs?: unknown;
}

export class SidecarBlockedError extends Error {
  readonly protection: string;
  readonly detail: string;
  readonly layers: SidecarLayer[];
  readonly status?: number;
  readonly tookMs?: number;
  constructor(payload: BlockDetails, fallback?: { protection: string; reason: string } | "firecrawl_failed") {
    const protection = diagnosticLabel(payload.protection);
    let detail = "cascade_exhausted";
    if (fallback === "firecrawl_failed") detail += "; Firecrawl fallback failed";
    else if (fallback) detail += "; Firecrawl fallback returned a challenge page (" + diagnosticLabel(fallback.protection) + "; " + diagnosticReason(fallback.reason) + ")";
    super(`Stealth fetch blocked by ${protection}: ${detail}`);
    this.name = "SidecarBlockedError";
    this.protection = protection;
    this.detail = detail;
    this.layers = safeLayers(payload.layers);
    this.status = typeof payload.status === "number" ? payload.status : undefined;
    this.tookMs = typeof payload.tookMs === "number" ? payload.tookMs : undefined;
  }
}

export class SidecarRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "SidecarRequestError";
    this.status = status;
  }
}

export interface SidecarClientOptions {
  baseUrl: string;
  fetchImpl?: FetchLike;
  logger?: PluginLogger;
  signal?: AbortSignal;
  busyRetries?: number;
  busyRetryDelayMs?: number;
  clientTimeoutGraceMs?: number;
}

function safeLayers(value: unknown): SidecarLayer[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    return [{
      method: diagnosticLabel(item.method),
      egress: diagnosticLabel(item.egress),
      result: diagnosticLabel(item.result),
      ...(typeof item.tookMs === "number" && Number.isFinite(item.tookMs) ? { tookMs: item.tookMs } : {}),
    }];
  });
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Один HTTP-вызов с клиентским таймаутом и пробросом внешнего AbortSignal. */
async function fetchWithDeadline(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<{ response: Response; rawText: string }> {
  try {
    return await fetchBoundedText(fetchImpl, url, init, {
      maxBytes: MAX_RESPONSE_BYTES, deadlineMs, signal, skipBodyStatuses: [400, 403, 429, 503],
    });
  } catch (err) {
    throwIfAbortedSafe(signal);
    throw new SidecarUnavailableError(err instanceof ResponseLimitError ? "sidecar response_body_too_large" : "sidecar transport_failed");
  }
}

function normalizeOk(payload: Record<string, unknown>, request: SidecarFetchRequest): SidecarFetchOk {
  const text = typeof payload.text === "string" ? payload.text : "";
  return {
    ok: true,
    url: typeof payload.url === "string" ? payload.url : request.url,
    finalUrl: typeof payload.finalUrl === "string" && payload.finalUrl ? payload.finalUrl : request.url,
    status: typeof payload.status === "number" && Number.isFinite(payload.status) ? Math.floor(payload.status) : 200,
    ...(typeof payload.title === "string" && payload.title ? { title: payload.title } : {}),
    ...(typeof payload.contentType === "string" && payload.contentType ? { contentType: payload.contentType } : {}),
    method: diagnosticLabel(payload.method),
    egress: diagnosticLabel(payload.egress),
    ...(typeof payload.extractor === "string" && payload.extractor ? { extractor: payload.extractor } : {}),
    text,
    rawLength: typeof payload.rawLength === "number" && Number.isFinite(payload.rawLength) ? Math.max(0, Math.floor(payload.rawLength)) : text.length,
    truncated: payload.truncated === true,
    tookMs: typeof payload.tookMs === "number" && Number.isFinite(payload.tookMs) ? Math.max(0, Math.floor(payload.tookMs)) : 0,
    ...(typeof payload.cached === "boolean" ? { cached: payload.cached } : {}),
    layers: safeLayers(payload.layers),
  };
}

/** Один клиентский запас на весь вызов, а не на каждый повтор. */
export function sidecarDeadlineMs(
  timeoutSeconds = DEFAULT_REQUEST_TIMEOUT_SECONDS,
  graceMs = DEFAULT_CLIENT_TIMEOUT_GRACE_MS,
  startedAt = performance.now(),
): number {
  return startedAt + timeoutSeconds * 1000 + graceMs;
}

/** POST /fetch с повторами на 503 busy. */
export async function sidecarFetch(
  request: SidecarFetchRequest,
  options: SidecarClientOptions,
  overallDeadlineMs?: number,
): Promise<SidecarFetchOk> {
  const deadlineMs = Math.min(overallDeadlineMs ?? Infinity, sidecarDeadlineMs(request.timeoutSeconds, options.clientTimeoutGraceMs));
  const fetchImpl = options.fetchImpl ?? fetch;
  const busyRetries = options.busyRetries ?? DEFAULT_BUSY_RETRIES;
  const busyRetryDelayMs = options.busyRetryDelayMs ?? DEFAULT_BUSY_RETRY_DELAY_MS;
  const endpoint = `${options.baseUrl}/fetch`;
  const timeoutSeconds = request.timeoutSeconds ?? DEFAULT_REQUEST_TIMEOUT_SECONDS;

  for (let attempt = 0; ; attempt += 1) {
    throwIfAbortedSafe(options.signal);
    // The sidecar accepts timeoutSeconds >= 1. Never restart its full budget.
    // The local API accepts fractional seconds. Don't lose a full second to setup jitter.
    const remaining = (deadlineMs - performance.now()) / 1000;
    if (remaining < 1) throw new SidecarUnavailableError("sidecar deadline_exceeded");
    const body = JSON.stringify(remaining < timeoutSeconds ? { ...request, timeoutSeconds: remaining } : request);
    const { response, rawText } = await fetchWithDeadline(
      fetchImpl,
      endpoint,
      {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json", accept: "application/json" },
        body,
      },
      deadlineMs,
      options.signal,
    );
    throwIfAbortedSafe(options.signal);

    if (response.status === 503) {
      if (attempt < busyRetries) {
        options.logger?.debug?.(`[stealth-fetch] sidecar busy (503), retry ${attempt + 1}/${busyRetries} in ${busyRetryDelayMs} ms`);
        const remainingMs = deadlineMs - performance.now();
        if (remainingMs > 0) await sleep(Math.min(busyRetryDelayMs, Math.ceil(remainingMs)), options.signal);
        continue;
      }
      throw new SidecarUnavailableError(`sidecar: busy (503) after ${busyRetries + 1} attempts`);
    }

    let payload: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(rawText);
      payload = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      payload = undefined;
    }
    const detail = diagnosticLabel(payload?.error, "sidecar_request_failed");

    if (response.status === 400) {
      throw new SidecarRequestError(400, `Stealth fetch rejected the URL: ${detail}`);
    }
    if (response.status === 403) {
      throw new SsrFBlockedError(`Stealth fetch sidecar blocked the target (SSRF policy): ${detail}`);
    }
    if (response.status === 429 || (response.status === 200 && payload?.ok === false && payload.status === 429)) {
      throw new SidecarRequestError(429, "Stealth fetch rate limited (429)");
    }
    if (!response.ok) {
      throw new SidecarUnavailableError(`sidecar: HTTP ${response.status}: ${detail}`);
    }
    if (!payload) {
      throw new SidecarUnavailableError(`sidecar: invalid JSON in response`);
    }
    if (payload.ok === true) {
      return normalizeOk(payload, request);
    }
    if (payload.ok === false) {
      throw new SidecarBlockedError(payload);
    }
    throw new SidecarUnavailableError(`sidecar: unexpected payload (no "ok" field)`);
  }
}

/** GET /health; бросает SidecarUnavailableError, если сайдкар не отвечает. */
export async function sidecarHealth(options: Omit<SidecarClientOptions, "busyRetries" | "busyRetryDelayMs">): Promise<SidecarHealth> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = `${options.baseUrl}/health`;
  const { response, rawText: text } = await fetchWithDeadline(
    fetchImpl, endpoint, { method: "GET", redirect: "error", headers: { accept: "application/json" } }, performance.now() + 5_000, options.signal,
  );
  throwIfAbortedSafe(options.signal);
  if (!response.ok) {
    throw new SidecarUnavailableError(`sidecar: HTTP ${response.status}`);
  }
  try {
    const value = JSON.parse(text);
    return { ok: value?.ok === true,
      ...(typeof value?.version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value.version) ? { version: value.version } : {}),
      browsers: { chrome: diagnosticLabel(value?.browsers?.chrome), camoufox: diagnosticLabel(value?.browsers?.camoufox) },
      egress: { ru: { up: value?.egress?.ru?.up === true } },
    };
  } catch {
    throw new SidecarUnavailableError(`sidecar: invalid JSON`);
  }
}
