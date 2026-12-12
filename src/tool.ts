/**
 * Инструмент fetch_stealth — явный вызов каскада с выбором egress/method.
 *
 * В отличие от провайдера, здесь обёртку внешнего контента и обрезку по maxChars делает сам плагин
 * (как firecrawl_scrape): text → truncateSanitizedExternalContent → wrapWebContent("web_fetch"),
 * результат — jsonResult с короткой сводкой method/egress/finalUrl.
 */

import type { AnyAgentTool, OpenClawPluginToolContext } from "openclaw/plugin-sdk/plugin-entry";
import { truncateSanitizedExternalContent, wrapExternalContent, wrapWebContent } from "openclaw/plugin-sdk/security-runtime";
import { jsonResult } from "openclaw/plugin-sdk/tool-results";
import { MIN_TOOL_MAX_CHARS, PLUGIN_ID, PLUGIN_VERSION, TOOL_NAME } from "./config.js";
import { prepareToolRequest, type ToolDeps } from "./request.js";
import { runStealthFetch } from "./stealth.js";
import { EGRESS_VALUES, EXTRACT_MODE_VALUES, METHOD_VALUES } from "./types.js";

export type { ToolDeps } from "./request.js";

export const FETCH_STEALTH_DESCRIPTION =
  "Fetch a page through the stealth cascade (TLS impersonation → headed Chrome → Camoufox → Jina) with pinned direct HTTP and opt-in experimental browser/external readers; " +
  "use when web_fetch returns a challenge/JS-shell or a blocked page.";

export const FETCH_STEALTH_PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["url"],
  properties: {
    url: { type: "string", description: "HTTP or HTTPS URL to fetch." },
    extractMode: {
      type: "string",
      enum: [...EXTRACT_MODE_VALUES],
      description: 'Extraction mode: "markdown" (default) or "text".',
    },
    egress: {
      type: "string",
      enum: [...EGRESS_VALUES],
      description: 'Egress: "auto" or "direct". Historical "ru" is unsupported and fails closed; no silent fallback.',
    },
    method: {
      type: "string",
      enum: [...METHOD_VALUES],
      description: 'Cascade entry point: "auto" (default, full cascade) or force one layer: "http" (TLS impersonation), "chrome" (headed Chrome), "camoufox", "jina" (r.jina.ai).',
    },
    maxChars: { type: "integer", minimum: MIN_TOOL_MAX_CHARS, description: "Maximum characters to return (default: tools.web.fetch.maxChars or 50000)." },
    noCache: { type: "boolean", description: "Bypass the sidecar cache and fetch fresh." },
  },
} as const;

const TITLE_MAX_CHARS = 512;

/** Контекст, который ядро передаёт фабрике инструмента; поля берём по мере надобности. */
export type ToolFactoryContext = Pick<OpenClawPluginToolContext, "config" | "runtimeConfig" | "getRuntimeConfig">;

export function configResolverFromContext(ctx: ToolFactoryContext | undefined, fallback?: unknown): () => unknown {
  return () => ctx?.getRuntimeConfig?.() ?? ctx?.runtimeConfig ?? ctx?.config ?? fallback;
}

export function createFetchStealthTool(deps: ToolDeps = {}): AnyAgentTool {
  const tool = {
    name: TOOL_NAME,
    label: "Stealth Fetch",
    resultContentSource: "network" as const,
    description: FETCH_STEALTH_DESCRIPTION,
    parameters: FETCH_STEALTH_PARAMETERS,
    execute: async (_toolCallId: string, rawParams: unknown, signal?: AbortSignal) => {
      const { cfg, params } = prepareToolRequest(rawParams, deps, signal);
      const result = await runStealthFetch(params, cfg, deps, signal);

      const bounded = truncateSanitizedExternalContent(result.text, params.maxChars);
      const text = wrapWebContent(bounded.text, "web_fetch");
      const title = result.title
        ? wrapExternalContent(truncateSanitizedExternalContent(result.title, TITLE_MAX_CHARS).text, { source: "web_fetch", includeWarning: false })
        : undefined;
      return jsonResult({
        url: result.url,
        finalUrl: result.finalUrl,
        status: result.status,
        ...(title ? { title } : {}),
        ...(result.contentType ? { contentType: result.contentType } : {}),
        summary: `runtime=v${PLUGIN_VERSION} method=${result.method} egress=${result.egress} status=${result.status}`,
        method: result.method,
        egress: result.egress,
        extractor: result.extractor,
        extractMode: params.extractMode,
        ...(result.cached !== undefined ? { cached: result.cached } : {}),
        ...(result.fallback ? { fallback: result.fallback } : {}),
        ...(result.layers && result.layers.length ? { layers: result.layers } : {}),
        externalContent: { untrusted: true, source: "web_fetch", provider: PLUGIN_ID, wrapped: true },
        truncated: result.truncated || bounded.truncated,
        rawLength: result.rawLength,
        length: text.length,
        tookMs: result.tookMs,
        ...(result.warning ? { warning: result.warning } : {}),
        text,
      });
    },
  };
  return tool as unknown as AnyAgentTool;
}
