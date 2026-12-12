"""Per-render GET broker. The isolated browser never opens an Internet socket."""
from __future__ import annotations

import asyncio
import time
from concurrent.futures import Future
from contextlib import suppress
from threading import Event
from urllib.parse import urlsplit

from . import ssrf
from .transport import MAX_BODY_BYTES, pinned_get

MAX_REQUESTS = 32
RESOURCE_TYPES = {"document", "script", "stylesheet", "xhr", "fetch"}


def _origin(url: str) -> tuple:
    p = urlsplit(url)
    return p.scheme, p.hostname, p.port or (443 if p.scheme == "https" else 80)


class BrowserTransport:
    def __init__(self, url: str, deadline: float, limit: int):
        self.loop = asyncio.get_running_loop()
        self.url = ssrf.check_url(url, resolve=False)
        self.origin = _origin(self.url)
        self.deadline = deadline
        self.remaining = min(MAX_BODY_BYTES, max(0, limit))
        self.requests = 0
        self.blocked = False
        self.rate_limited = False
        self.served_document = False
        self.stopped = Event()
        self.pending: Future | None = None

    def stop(self) -> None:
        self.stopped.set()
        pending = self.pending
        if pending is not None:
            pending.cancel()

    def active(self) -> bool:
        return not (self.stopped.is_set() or self.blocked or self.rate_limited) and time.monotonic() < self.deadline

    def accepts(self, url: str) -> bool:
        try:
            return _origin(ssrf.check_url(url, resolve=False)) == self.origin
        except (ssrf.UrlError, ssrf.BlockedTarget):
            return False

    async def _get(self, url: str, document: bool):
        # Executed by the sidecar loop, not the socket-restricted browser thread.
        if not self.active():
            raise TimeoutError()
        left = self.deadline - time.monotonic()
        try:
            async with asyncio.timeout(left):
                response = await pinned_get(url, headers={}, timeout=left, max_bytes=self.remaining)
        except (ssrf.BlockedTarget, ssrf.UrlError):
            self.blocked = True
            raise
        except Exception:
            # A failed transfer can already have consumed bytes. End the allowance.
            self.remaining = 0
            raise
        # Record terminal outcomes on the owner loop before any driver cleanup.
        if response.status_code == 429:
            self.rate_limited = True
        if document and 300 <= response.status_code < 400:
            self.blocked = True
        self.remaining -= len(response.content)
        return response

    def handle(self, route) -> None:
        """Synchronous Playwright handler; never continue or follow a browser request."""
        try:
            if self._serve(route):
                return
        except (ssrf.BlockedTarget, ssrf.UrlError):
            self.blocked = True
        except Exception:
            # Never log driver or transport messages (they can contain the URL).
            pass
        with suppress(Exception):
            route.abort("blockedbyclient")

    def _serve(self, route) -> bool:
        if not self.active() or self.requests >= MAX_REQUESTS or self.remaining <= 0:
            return False
        req = route.request
        document = req.resource_type == "document"
        if document and self.served_document:
            return False  # No frames or additional documents, regardless of origin.
        if req.method != "GET" or req.resource_type not in RESOURCE_TYPES or not self.accepts(req.url):
            if document:
                self.blocked = True
            return False
        if not document and not self.served_document:
            return False
        self.requests += 1
        pending = asyncio.run_coroutine_threadsafe(self._get(req.url, document), self.loop)
        self.pending = pending
        # stop() can race the hand-off from the driver thread to the loop.
        if self.stopped.is_set():
            pending.cancel()
        try:
            response = pending.result(timeout=max(0, self.deadline - time.monotonic()))
        finally:
            pending.cancel()
            self.pending = None
        # Never pass a redirect or Location to the driver.
        if not self.active() or self.remaining < 0 or 300 <= response.status_code < 400:
            return False
        # No client cookies, authorization, proxy, referer or page-supplied headers
        # go upstream. Return only representation and restrictive policy headers.
        headers = {k: response.headers[k] for k in (
            "content-type", "content-security-policy", "x-content-type-options"
        ) if k in response.headers}
        if document:
            self.served_document = True
        route.fulfill(status=response.status_code, headers=headers, body=response.content)
        return True
