# OpenClaw Stealth Fetch

An OpenClaw **stealth** web_fetch provider and **fetch_stealth** tool backed by a local HTTP fetch sidecar. Direct HTTP uses TLS impersonation, destination pinning and bounded extraction. Experimental Chrome/Camoufox layers and external Jina/Firecrawl readers are optional and **disabled by default**.

This is not a universal CAPTCHA bypass or a search API replacement. Challenge pages are rejected rather than passed off as articles. Respect permissions, terms, rate limits and applicable law; restricted pages may require an authorized interactive browser.

## Requirements and installation

- OpenClaw 2026.10.5 or later. CI checks 2026.10.5, 2026.11.1, 2026.11.3, 2026.12.3, 2026.12.15, 2026.12.21 and 2026.12.27, including installation of the packed npm artifact.
- Node 24.16+ on the 24 line, or 26.1+; development/CI use 26.12.1.
- Python 3.12+ and Linux for the sidecar; the pinned lock is tested on Python 3.12.3.

Choose one registry to install the latest stable version.

From ClawHub

~~~sh
openclaw plugins install clawhub:@aspalagin/openclaw-stealth-fetch
~~~

From npm

~~~sh
openclaw plugins install npm:@aspalagin/openclaw-stealth-fetch
~~~

Installation does not deploy a sidecar, install browser binaries, modify service configuration or restart OpenClaw. Follow [sidecar setup](sidecar/README.md) and [deployment](docs/deployment.md). Merge [example OpenClaw settings](examples/openclaw.json) into existing configuration; do not replace it wholesale. Apply changes through your normal operator-controlled workflow.

## Direct mode and routing

With the defaults, no SOCKS service or external egress infrastructure is required. Direct requests validate every DNS address and pin that decision into the actual libcurl connection while retaining the original HTTP Host and HTTPS SNI/certificate hostname. Redirects are checked and pinned separately. Environment proxy variables are explicitly disabled for this transport.

Use egress=auto or direct. The historical ru enum remains for API compatibility but **returns proxy_route_unsupported** before any sidecar or provider request, including when selected by defaultEgress and when Firecrawl fallback is enabled. It never silently retries direct or uses an external reader. Nonempty HTTP/browser proxy configuration is rejected at startup. SOCKS remote-DNS cannot be secured by pretending a local DNS precheck controls the proxy's connection, so those routes are intentionally unsupported in this release.

## Usage

Use web_fetch with provider stealth or invoke fetch_stealth with a URL. The dedicated tool accepts extractMode (markdown/text), maxChars, noCache, egress and method (auto/http/chrome/camoufox/jina). Methods that require optional capabilities remain unavailable until explicitly enabled. method selects the sidecar entry point; an independently enabled Firecrawl fallback can still run on supported sidecar failures.

Direct HTTP/Jina responses have an 8,000,000-byte hard decoded-body cap (the Python HTTP setting can lower it). Firecrawl JSON has the same decoded-byte cap. The plugin bounds the local sidecar JSON response at 32 MiB. Oversized bodies are cancelled during transfer rather than sliced after download. See [security details](docs/security.md).

## Optional capabilities and privacy

- Browsers are **off by default**. Experimental Linux mode needs a dedicated non-root account, libseccomp and separate browser binaries. Direct network sockets are denied in browser workers and their children. Fresh contexts receive only limited same-origin GET responses via the pinned transport; redirects, third-party resources and sign-in sessions are not supported. See [browser limits](docs/security.md).
- Jina requires jina.enabled=true; Firecrawl requires plugin firecrawlFallback=true. Both receive the full requested URL. Firecrawl keyless access is best-effort, not a guaranteed free tier, and may stop working or require authentication upstream. This plugin reads no Firecrawl API key.
- noCache bypasses the local response cache and requests Firecrawl maxAge=0/storeInCache=false. Otherwise Firecrawl requests provider caching. This is not an end-to-end retention promise for Jina or target sites. Do not send confidential or credential-bearing URLs to external readers.
- Error/warning/log/summary fields use fixed diagnostic codes or known labels, not raw provider messages, URL fragments or challenge text. Successful article content, titles and source URL metadata are intentionally preserved. Treat them as untrusted and potentially sensitive content.

The sidecar has no authentication and enforces loopback bind. It persists fetched content and HTTP cookies, not browser profiles. Protect that state and any legacy profiles. HTTPS verification is not disabled. Browser network restrictions are not a complete sandbox or a substitute for controlling local users and host networking.

## Request lifecycle

Both entry points run the same request preparation and fetch code. Deployment-specific settings belong in the OpenClaw plugin configuration and the local sidecar configuration, not in a fork of the TypeScript adapters. A live configuration entry replaces the registration snapshot; settings from two profiles are never merged. The provider passes plain text to OpenClaw for wrapping. The explicit tool validates its own options and wraps untrusted content itself.

The provider receives a URL, not an already downloaded page. Depending on the host version and response type, OpenClaw may try a direct request before calling the provider, even with Readability disabled. The plugin cannot reuse that body. Do not automatically call both tools for the same URL. Keep the host's network policy and tool permissions in place.

The plugin shares one network deadline across sidecar attempts, busy waits and optional Firecrawl fallback: at most 110 seconds of configured sidecar time plus one 15-second client grace period (105 seconds by default, 125 seconds maximum). Cancellation can end the call earlier. There is no new fallback budget after expiration. The deadline does not cover work outside the plugin or synchronous processing after reading the response.

The UTF-8 reader uses up to 64 KiB of staging space per response. This is not a bound on total process memory: transport chunks, decoded text and parsed JSON also consume memory. The response byte caps are unchanged.

## Cache and diagnostics

The sidecar stores text after applying the requested limit. Successful responses (including short partial results) are cached separately by effective `maxChars`. Failures are shared across limits. Old mixed entries expire normally but are not read after upgrading. No migration or manual cache deletion is needed.

Each call reaching the shared fetch routine emits one outcome record. `source` identifies `web_fetch`, `fetch_stealth` or a direct `api` call. A sidecar result with `ok: true` and a non-2xx target status is marked `http_error`; its status and text remain available to the caller. A non-2xx Firecrawl target status instead fails the fallback. A 2xx status does not establish content quality. The log reports text length before OpenClaw wrapping, not raw HTML length. It includes no target URL.

`elapsedMs` covers time inside the plugin, including retries and fallback, not any earlier OpenClaw requests or cache hits. For sidecar responses, `tookMs` remains the sidecar's measurement. For a successful Firecrawl fallback it now includes the initial attempt. Count `stealth:firecrawl` for completed fallbacks and `fallback=failed` for failed ones; cancellations are reported separately.

## Development

~~~sh
npm ci --ignore-scripts
npm run build
npm run typecheck
npm test
npm run test:pack
python3.12 -m venv .venv
.venv/bin/python -m pip install -r sidecar/requirements.lock
cd sidecar
../.venv/bin/python -m pytest -q
~~~

Run stages sequentially. Tests use synthetic content, mocked providers and controlled loopback HTTP/HTTPS servers; no live third-party sites or SERPs are fetched. TLS integration tests use the openssl command to create an ephemeral test certificate. Browser binaries are not launched or installed by CI. The original captured-page corpus is not distributed; synthetic tests are not equivalent live-site coverage.

Only public OpenClaw SDK imports are used. No private hashed core imports, machine-specific SDK symlinks, third-party bundles, browser binaries, credentials or runtime state are shipped. See [MIT](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md); dependencies are not all MIT.
