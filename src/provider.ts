/**
 * Провайдер web_fetch «stealth».
 *
 * Контракт ядра (OpenClaw 2026.10.5, fetchWebPayload → buildWebFetchPayload):
 *  execute({url, extractMode, maxChars}, {signal}) → { text, finalUrl, status, title, contentType,
 *  extractor, warning, truncated, rawLength, tookMs, fetchedAt }. Ядро САМО оборачивает text как внешний
 *  контент и режет по maxChars, поэтому здесь text отдаётся сырым (без wrapExternalContent).
 */

import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { PLUGIN_ID, PROVIDER_ID, type StealthPluginConfig } from "./config.js";
import { prepareProviderRequest, resolveRequestConfig, type RequestDeps } from "./request.js";
import { runStealthFetch } from "./stealth.js";

export type { ProviderExecuteArgs } from "./request.js";
export type ProviderDeps = RequestDeps;
export type WebFetchProviderPlugin = Parameters<OpenClawPluginApi["registerWebFetchProvider"]>[0];
export type WebFetchProviderContext = Parameters<WebFetchProviderPlugin["createTool"]>[0];
export type WebFetchProviderToolDefinition = NonNullable<ReturnType<WebFetchProviderPlugin["createTool"]>>;

export const STEALTH_CREDENTIAL_PATH = `plugins.entries.${PLUGIN_ID}.config.webFetch.apiKey`;

/** Конфиг для текущего вызова: живой конфиг ядра → снимок из register → ошибка конфигурации. */
export function resolveProviderConfig(ctx: WebFetchProviderContext | undefined, deps: ProviderDeps): StealthPluginConfig {
  return resolveRequestConfig(ctx, { pluginConfig: deps.pluginConfig });
}

export function createStealthWebFetchProvider(deps: ProviderDeps = {}): WebFetchProviderPlugin {
  return {
    id: PROVIDER_ID,
    label: "Stealth Fetch",
    hint: "Local anti-bot cascade (TLS impersonation → headed Chrome → Camoufox → Jina) with pinned direct HTTP; browser and external-reader layers require opt-in. Proxy egress is unsupported.",
    requiresCredential: false,
    credentialLabel: "Not required (keyless)",
    envVars: [],
    placeholder: "",
    signupUrl: "",
    autoDetectOrder: 90,
    credentialPath: STEALTH_CREDENTIAL_PATH,
    inactiveSecretPaths: [],
    // Провайдер keyless: credential-аксессоры — безопасные заглушки, ничего не читают и не пишут.
    getCredentialValue: () => undefined,
    setCredentialValue: () => undefined,
    getConfiguredCredentialValue: () => undefined,
    setConfiguredCredentialValue: () => undefined,
    createTool: (ctx) => ({
      description: "Fetch a page through the stealth anti-bot cascade sidecar (keyless).",
      parameters: {},
      execute: async (args: Record<string, unknown>, executionContext?: { signal?: AbortSignal }) => {
        const signal = executionContext?.signal;
        const { cfg, params } = prepareProviderRequest(args, ctx, deps, signal);
        const result = await runStealthFetch(params, cfg, deps, signal);
        return {
          url: result.url,
          finalUrl: result.finalUrl,
          status: result.status,
          ...(result.title ? { title: result.title } : {}),
          ...(result.contentType ? { contentType: result.contentType } : {}),
          extractor: result.extractor,
          extractMode: params.extractMode,
          text: result.text,
          rawLength: result.rawLength,
          truncated: result.truncated,
          tookMs: result.tookMs,
          fetchedAt: new Date().toISOString(),
          ...(result.cached !== undefined ? { cached: result.cached } : {}),
          ...(result.warning ? { warning: result.warning } : {}),
        };
      },
    }),
  };
}
