"""Browser lifecycle and HTTP refusal boundaries with synthetic dependencies."""
import asyncio
import copy
import json
from threading import Event
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from stealth_fetch import browsers, ssrf
from stealth_fetch.browsers import BrowserManager
from stealth_fetch.cascade import Cascade
from stealth_fetch.config import DEFAULTS, load_config
from stealth_fetch.layers import LayerResult
from stealth_fetch.store import Store

URL = "https://render.invalid/"


@pytest.fixture
def cfg():
    cfg = copy.deepcopy(DEFAULTS)
    cfg["browser"].update(enabled=True, challenge_wait_seconds=0, render_wait_seconds=0, settle_seconds=0)
    return cfg


@pytest.mark.parametrize("options", [{"enabled": "false"}, {"enabled": True, "chromium_sandbox": False}])
def test_unsafe_config_rejected_before_start(tmp_path, options):
    path = tmp_path / "settings.json"
    path.write_text(json.dumps({"state_dir": str(tmp_path / "state"), "browser": options}))
    with pytest.raises(ValueError):
        load_config(str(path))
    assert not (tmp_path / "state").exists()


@pytest.mark.parametrize("kind", ["chrome", "camoufox"])
def test_filter_failure_before_launch_or_display(monkeypatch, kind, cfg):
    async def run():
        manager = BrowserManager(cfg)
        monkeypatch.setattr(browsers.os, "geteuid", lambda: 1000)
        gate = Mock(side_effect=browsers.IsolationError())
        monkeypatch.setattr(browsers, "isolate_worker", gate)
        launch = Mock()
        monkeypatch.setattr(manager, "_launch_" + kind, launch)
        monkeypatch.setattr(manager, "ensure_xvfb", launch)
        try:
            assert (await manager.fetch(kind, URL, "ru", 5)).blocked_target
            gate.assert_not_called()
            result = await manager.fetch(kind, URL, "direct", 5)
            assert result.error == "browser_isolation_unavailable"
            gate.assert_called_once()
            launch.assert_not_called()
        finally:
            await manager.shutdown()
    asyncio.run(run())


@pytest.mark.parametrize("kind", ["chrome", "camoufox"])
def test_fresh_guarded_context_even_on_warm_browser(monkeypatch, kind, cfg):
    async def run():
        manager = BrowserManager(cfg)
        engine = Mock()
        contexts = [Mock(), Mock()]
        engine.new_context.side_effect = contexts
        for context in contexts:
            page = context.new_page.return_value
            page.url = URL
            page.content.return_value = "<body>synthetic</body>"
            page.title.return_value = "synthetic"
            def visit(*args, ctx=context, **kwargs):
                ctx.route_web_socket.assert_called_once()
                broker = ctx.route.call_args.args[1].__self__
                broker.served_document = True
                return SimpleNamespace(status=200)
            page.goto.side_effect = visit
        monkeypatch.setattr(browsers.os, "geteuid", lambda: 1000)
        monkeypatch.setattr(browsers, "isolate_worker", lambda: None)
        def launch(inst):
            inst.browser = engine
            inst.cm = Mock()
        monkeypatch.setattr(manager, "_launch_" + kind, launch)
        try:
            for context in contexts:
                res = await manager.fetch(kind, URL, "direct", 5)
                assert not res.error and res.title == "synthetic"
                context.close.assert_called_once()
                assert engine.new_context.call_args.kwargs == {"service_workers": "block", "accept_downloads": False}
        finally:
            await manager.shutdown()
    asyncio.run(run())


def test_cancel_keeps_slot_until_worker_exits(monkeypatch, cfg):
    async def run():
        manager = BrowserManager(cfg)
        monkeypatch.setattr(browsers.os, "geteuid", lambda: 1000)
        started, release = asyncio.Event(), Event()
        brokers = []
        def worker(kind, broker):
            brokers.append(broker)
            broker.loop.call_soon_threadsafe(started.set)
            release.wait(3)
        monkeypatch.setattr(manager, "_fetch_sync", worker)
        try:
            task = asyncio.create_task(manager.fetch("chrome", URL, "direct", 3))
            await asyncio.wait_for(started.wait(), 1)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert not brokers[0].active() and manager.sem.locked()
        finally:
            release.set()
            await manager.shutdown()
    asyncio.run(run())


@pytest.mark.parametrize("reason,expected", [("rate_limited", 429), ("blocked_target", 403),
                                              ("browser_isolation_unavailable", 400), ("browser_launch_failed", 400)])
def test_browser_refusal_stops_cascade(monkeypatch, cfg, reason, expected):
    monkeypatch.setattr(ssrf, "resolve_target", lambda url: ssrf.ResolvedTarget(url, (), ()))
    store = Store(":memory:")
    cfg["jina"]["enabled"] = True
    http = SimpleNamespace(fetch=AsyncMock(return_value=LayerResult("http", "direct", error="http_transport_failed")))
    browser = SimpleNamespace(fetch=AsyncMock(return_value=LayerResult(
        "chrome", "direct", status=429 if expected == 429 else 0, error=reason, blocked_target=expected == 403)))
    jina = SimpleNamespace(fetch=AsyncMock())
    cascade = Cascade(cfg, store, http, jina, browser)
    try:
        req = {"url": URL, "noCache": True}
        status, reply = asyncio.run(cascade.run(req))
        assert status == expected and not reply["ok"] and URL not in str(reply)
        if expected == 429:
            assert asyncio.run(cascade.run(req))[0] == 429
        http.fetch.assert_awaited_once()
        browser.fetch.assert_awaited_once()
        jina.fetch.assert_not_awaited()
    finally:
        store.close()


def test_failed_route_setup_closes_context_before_navigation(monkeypatch, cfg):
    async def run():
        manager = BrowserManager(cfg)
        engine = Mock()
        context = engine.new_context.return_value
        context.route_web_socket.side_effect = RuntimeError("no websocket support")
        monkeypatch.setattr(browsers.os, "geteuid", lambda: 1000)
        monkeypatch.setattr(browsers, "isolate_worker", lambda: None)
        monkeypatch.setattr(manager, "_launch_chrome", lambda inst: setattr(inst, "browser", engine))
        try:
            result = await manager.fetch("chrome", URL, "direct", 5)
            assert result.error == "browser_isolation_unavailable"
            context.new_page.assert_not_called()
            context.close.assert_called_once()
        finally:
            await manager.shutdown()
    asyncio.run(run())


@pytest.mark.parametrize("reason", ["rate_limited", "blocked"])
def test_worker_timeout_keeps_terminal_status(monkeypatch, cfg, reason):
    async def run():
        manager = BrowserManager(cfg)
        monkeypatch.setattr(browsers.os, "geteuid", lambda: 1000)
        release = Event()
        def slow_cleanup(kind, broker):
            setattr(broker, reason, True)
            release.wait(2)
        monkeypatch.setattr(manager, "_fetch_sync", slow_cleanup)
        try:
            result = await manager.fetch("chrome", URL, "direct", 0.25)
            assert result.status == 429 if reason == "rate_limited" else result.blocked_target
        finally:
            release.set()
            await manager.shutdown()
    asyncio.run(run())


def test_failed_cooldown_write_still_precedes_negative_cache(monkeypatch, cfg):
    monkeypatch.setattr(ssrf, "resolve_target", lambda url: ssrf.ResolvedTarget(url, (), ()))
    store = Store(":memory:")
    http = SimpleNamespace(fetch=AsyncMock(return_value=LayerResult("http", "direct", status=429)))
    monkeypatch.setattr(store, "rl_hit", Mock(side_effect=OSError()))
    monkeypatch.setattr(store, "cache_get", Mock(return_value={"ok": False}))
    cascade = Cascade(cfg, store, http, None, None)
    try:
        assert asyncio.run(cascade.run({"url": URL, "noCache": True}))[0] == 429
        assert asyncio.run(cascade.run({"url": URL}))[0] == 429
        http.fetch.assert_awaited_once()
        store.cache_get.assert_not_called()
    finally:
        store.close()
