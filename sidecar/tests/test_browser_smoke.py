"""Opt-in integration test: real isolated Chrome, fully synthetic network."""
import asyncio
import copy
import os
from types import SimpleNamespace

import pytest
from stealth_fetch import browser_transport
from stealth_fetch.browsers import BrowserManager
from stealth_fetch.config import DEFAULTS


@pytest.mark.skipif(os.getenv("STEALTH_TEST_CHROME") != "1", reason="requires isolated Linux CI runner")
def test_isolated_chrome_renders_without_shared_page_state(monkeypatch):
    url = "https://render.invalid/"
    calls = []

    async def synthetic(target, **options):
        calls.append(target)
        if target == url:
            body = b'<html><head><title>init</title></head><body><script src="/app.js"></script></body></html>'
            mime = "text/html"
        else:
            assert target == url + "app.js"
            body = b'document.title=localStorage.getItem("seen")||"fresh"; localStorage.setItem("seen","stale");'
            mime = "application/javascript"
        return SimpleNamespace(status_code=200, headers={"content-type": mime}, content=body)

    async def run():
        monkeypatch.setattr(browser_transport, "pinned_get", synthetic)
        cfg = copy.deepcopy(DEFAULTS)
        cfg["browser"].update(enabled=True, challenge_wait_seconds=0, render_wait_seconds=0, settle_seconds=0.1)
        manager = BrowserManager(cfg)
        try:
            for _ in range(2):
                result = await manager.fetch("chrome", url, "direct", 25)
                assert not result.error and result.status == 200 and result.title == "fresh", result.summary()
            assert calls == [url, url + "app.js"] * 2
        finally:
            await manager.shutdown()
    asyncio.run(run())
