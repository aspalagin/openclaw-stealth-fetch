"""Offline cache regression tests with a separate in-memory SQLite store per case."""
import asyncio
import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from stealth_fetch import ssrf
from stealth_fetch.cascade import Cascade
from stealth_fetch.config import DEFAULTS
from stealth_fetch.detect import Verdict
from stealth_fetch.layers import LayerResult
from stealth_fetch.store import Store

URL = "https://cache.invalid/article"
TEXT = "Пример текста. " * 5


@pytest.fixture
def cascade(monkeypatch):
    monkeypatch.setattr(ssrf, "resolve_target", lambda url: ssrf.ResolvedTarget(url, (), ()))
    result = LayerResult(method="http", egress="direct", status=200, html=TEXT,
                         content_type="text/plain", verdict=Verdict("ok", "", len(TEXT), ""))
    http = SimpleNamespace(fetch=AsyncMock(return_value=result))
    store = Store(":memory:")
    try:
        yield Cascade(DEFAULTS, store, http, jina=None, browsers=None)
    finally:
        store.close()


def fetch(cascade, **options):
    status, body = asyncio.run(cascade.run({"url": URL, "method": "http", "egress": "direct", **options}))
    assert status == 200
    return body


@pytest.mark.parametrize("first,second", [(10, 100), (100, 10)])
@pytest.mark.parametrize("thin", [False, True])
def test_success_is_scoped_to_limit(cascade, first, second, thin):
    if thin:
        cascade.http.fetch.return_value.verdict = Verdict("empty", "js-shell", len(TEXT), "")
    for limit, cached in [(first, False), (second, False), (first, True), (second, True)]:
        body = fetch(cascade, maxChars=limit)
        assert body["text"] == TEXT[:limit]
        assert body["truncated"] is (len(TEXT) > limit)
        assert body.get("thin", False) is thin
        assert body["cached"] is cached
    assert cascade.http.fetch.await_count == 2


def test_implicit_and_explicit_default_share_cache(cascade):
    assert fetch(cascade)["cached"] is False
    assert fetch(cascade, maxChars=200_000)["cached"] is True
    cascade.http.fetch.assert_awaited_once()


def test_no_cache_bypasses_read_and_write(cascade):
    assert fetch(cascade, maxChars=10)["text"] == TEXT[:10]
    cascade.http.fetch.return_value.html = "fresh"
    fresh = fetch(cascade, maxChars=10, noCache=True)
    assert fresh["text"] == "fresh" and not fresh["cached"]
    assert fetch(cascade, maxChars=10)["text"] == TEXT[:10]
    assert cascade.http.fetch.await_count == 2


def test_negative_cache_is_shared_across_limits(cascade):
    result = cascade.http.fetch.return_value
    result.status = 403
    result.verdict = Verdict("block", "unknown", 0, "")
    for limit in (10, 100):
        body = fetch(cascade, maxChars=limit)
        assert not body["ok"] and body["status"] == 403
    cascade.http.fetch.assert_awaited_once()


def test_legacy_success_is_not_reused(cascade):
    legacy_key = hashlib.sha1(f"{URL}|markdown|direct|http".encode()).hexdigest()
    cascade.store.cache_put(legacy_key, {"ok": True, "text": "stale"}, 60)
    assert fetch(cascade, maxChars=10)["text"] == TEXT[:10]
    cascade.http.fetch.assert_awaited_once()
