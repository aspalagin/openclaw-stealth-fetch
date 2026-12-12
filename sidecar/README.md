# Local sidecar

Python 3.12+ on Linux. requirements.lock is a fully pinned runtime/test snapshot validated on Python 3.12.3; pyproject.toml declares direct dependencies. No browser binaries are included.

~~~sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.lock
.venv/bin/python -m stealth_fetch
~~~

Before running, adapt ../examples/sidecar.json and give a dedicated unprivileged user a private writable state_dir. STEALTH_FETCH_CONFIG selects the JSON file; defaults are /etc/stealth-fetch/config.json and /var/lib/stealth-fetch. JSON is deep-merged; environment values are not interpolated. The .env.example documents optional service variables, not a dotenv loader.

Only loopback listen.host values are accepted. Nonempty egress.ru.proxy/browser_proxy settings are rejected. Requests explicitly selecting ru fail closed with proxy_route_unsupported; they do not silently fall back to direct. Direct HTTP ignores proxy environment variables and pins validated DNS destinations into fresh libcurl handles for every hop. It does not need an external policy-enforcing proxy.

POST /fetch accepts url, extractMode, maxChars, egress, method, timeoutSeconds and noCache. GET /health and /metrics expose minimal local status. Errors use fixed codes; failed response bodies do not echo URLs, provider errors or input validation values. Successful read content and source metadata remain intact.

http.max_body_bytes can lower the 8,000,000-byte hard response cap. A libcurl write callback counts decompressed bytes and aborts before copying an oversized chunk; CURLOPT_MAXFILESIZE_LARGE provides an additional native transfer-size limit. Jina uses the same transport and bound. Cancellation/deadline closes the per-hop session.

Browser layers are disabled by default. Experimental opt-in requires browser.enabled=true, a dedicated non-root user, Linux x86-64 or arm64, libseccomp with the pinned Python binding, separately provisioned Chrome/Chromium and Xvfb or Camoufox. Keep chromium_sandbox=true. Worker isolation is mandatory; failure to apply it stops the request. Xvfb starts lazily. Provide private display and IPC isolation and keep host network controls in place.

Each render gets a new browser context, without a persistent profile. Only the initial document and same-origin GET scripts, stylesheets, fetch and XHR may be supplied by the pinned HTTP transport (32 requests and http.max_body_bytes in aggregate per render, capped at 8,000,000 bytes). No browser-managed redirects, third-party content or sign-in flows. A 429 stops the cascade and returns HTTP 429 even for noCache. Update the plugin and sidecar together so the client treats it as terminal.

Jina is separately opt-in through jina.enabled=true and receives the full target URL; JINA_API_KEY is optional, private runtime input. Readers are not a search API or guaranteed CAPTCHA solver. Review the root README and security/privacy limits before enabling them.

Run python -m pytest -q here using the locked environment. Unit tests deny network access; controlled libcurl integration tests connect only to local synthetic servers. They use a test-only loopback admission fixture, never a production allow-private flag. TLS tests require openssl and never set verify=False. Test certificates remain in temporary directories, not source artifacts.
