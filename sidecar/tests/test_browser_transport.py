"""Synthetic routes only: no driver, real resolution or external services."""
import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from stealth_fetch import browser_transport as bt, ssrf

URL = "https://render.invalid/"


def route(url=URL, kind="document", method="GET"):
    request = SimpleNamespace(url=url, resource_type=kind, method=method,
                              headers={"authorization": "must-not-forward", "cookie": "private"})
    return SimpleNamespace(request=request, abort=Mock(), fulfill=Mock())


def reply(status=200):
    return SimpleNamespace(status_code=status, content=b"test", headers={
        "content-type": "text/html", "set-cookie": "private", "location": "https://other.invalid/",
        "content-security-policy": "default-src 'self'",
    })


def test_pinned_same_origin_and_page_budget(monkeypatch):
    async def run():
        get = AsyncMock(return_value=reply())
        monkeypatch.setattr(bt, "pinned_get", get)
        broker = bt.BrowserTransport(URL, time.monotonic() + 5, 8)
        doc = route()
        await asyncio.to_thread(broker.handle, doc)
        doc.fulfill.assert_called_once_with(status=200, headers={
            "content-type": "text/html", "content-security-policy": "default-src 'self'"}, body=b"test")
        for url, kind, method in [
            (URL, "fetch", "POST"), (URL, "websocket", "GET"), (URL, "image", "GET"),
            ("https://other.invalid/", "script", "GET"), ("https://render.invalid:8080/", "xhr", "GET"),
            ("http://render.invalid/", "fetch", "GET"), ("file:///", "script", "GET"),
            ("http://localhost/", "xhr", "GET"), (URL, "document", "GET"),
        ]:
            request = route(url, kind, method)
            await asyncio.to_thread(broker.handle, request)
            request.abort.assert_called_once()
            request.fulfill.assert_not_called()
        for _ in range(2):
            await asyncio.to_thread(broker.handle, route(URL + "bundle.js", "script"))
        assert get.await_count == 2
        assert [c.kwargs["max_bytes"] for c in get.await_args_list] == [8, 4]
        assert all(c.kwargs["headers"] == {} and 0 < c.kwargs["timeout"] <= 5 for c in get.await_args_list)
    asyncio.run(run())


@pytest.mark.parametrize("status", [301, 302, 307, 308, 429, "dns"])
def test_no_redirect_or_followup_on_refusal(monkeypatch, status):
    async def run():
        broker = bt.BrowserTransport(URL, time.monotonic() + 5, 20)
        get = AsyncMock(return_value=reply(status))
        if status == "dns":
            get.side_effect = ssrf.BlockedTarget("blocked_target")
        monkeypatch.setattr(bt, "pinned_get", get)
        for req in (route(), route(URL + "data", "fetch")):
            await asyncio.to_thread(broker.handle, req)
            req.abort.assert_called_once()
            req.fulfill.assert_not_called()
        assert broker.rate_limited == (status == 429)
        assert broker.blocked == (status != 429)
        assert get.await_count == 1
    asyncio.run(run())


def test_expiry_count_and_cancellation_stop_all_dispatch(monkeypatch):
    async def run():
        get = AsyncMock()
        monkeypatch.setattr(bt, "pinned_get", get)
        for mode in ("deadline", "count", "cancel", "other-origin"):
            broker = bt.BrowserTransport(URL, time.monotonic() + 5, 20)
            req = route()
            if mode == "count":
                broker.requests = bt.MAX_REQUESTS
            elif mode == "deadline":
                broker.deadline = 0
            elif mode == "cancel":
                broker.stop()
            else:
                req = route("https://other.invalid/")
            await asyncio.to_thread(broker.handle, req)
            req.abort.assert_called_once()
        get.assert_not_called()
    asyncio.run(run())


def test_stop_cancels_pending_transfer(monkeypatch):
    async def run():
        started, stopped = asyncio.Event(), asyncio.Event()
        async def hold(*args, **kwargs):
            started.set()
            try:
                await asyncio.Future()
            finally:
                stopped.set()
        monkeypatch.setattr(bt, "pinned_get", hold)
        broker = bt.BrowserTransport(URL, time.monotonic() + 5, 20)
        req = route()
        task = asyncio.create_task(asyncio.to_thread(broker.handle, req))
        await asyncio.wait_for(started.wait(), 2)
        broker.stop()
        await asyncio.wait_for(stopped.wait(), 2)
        await task
        req.abort.assert_called_once()
        req.fulfill.assert_not_called()
    asyncio.run(run())
