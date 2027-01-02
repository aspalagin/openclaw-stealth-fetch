"""Synthetic challenge regressions; no captured HTML, cookies or response tokens."""
import asyncio
import threading

import pytest
from stealth_fetch.detect import classify, strip_text, title_of, challenge_in_progress

TITLES = [
    ("Just a moment", "cloudflare"), ("Attention Required!", "cloudflare"),
    ("DDOS-GUARD", "ddos-guard"), ("Are you not a robot?", "smartcaptcha"),
    ("Unusual traffic", "google"), ("Are you a robot?", "perimeterx"),
    ("Press & Hold", "perimeterx"), ("Prove your humanity", "reddit"),
    ("Bots use DuckDuckGo too", "ddg"), ("Access denied", "unknown"),
    ("Вы не робот?", "smartcaptcha"), ("Похоже, вы робот", "unknown"),
    ("Всё в порядке, но", "cloudflare"),
]
@pytest.mark.parametrize("status", [200, 403, 503])
@pytest.mark.parametrize("title,protection", TITLES)
def test_title_signature(title, protection, status):
    v = classify(status, f"<title>{title}</title><p>Synthetic challenge</p>", "https://example.com/")
    assert (v.kind, v.protection) == ("block", protection)

BODIES = [("cf-chl", "cloudflare"), ("ddg-captcha", "ddos-guard"),
          ("qrator", "qrator"), ("smartcaptcha", "smartcaptcha"),
          ("enablejs", "google"), ("bots use duckduckgo too", "ddg"),
          ("variti", "variti"), ("servicepipe", "servicepipe"),
          ("px-captcha", "perimeterx"), ("prove your humanity", "reddit"),
          ("datadome", "datadome"), ("access denied", "unknown")]
@pytest.mark.parametrize("status", [200, 403, 429])
@pytest.mark.parametrize("body,protection", BODIES)
def test_body_signature(body, protection, status):
    v = classify(status, f"<title>Example</title><p>{body}</p>", "https://example.com/")
    assert (v.kind, v.protection) == ("block", protection)

@pytest.mark.parametrize("status", [401,403,405,406,407,409,412,418,421,429,451,500,502,503,999])
@pytest.mark.parametrize("body", ["", "<p>Try later</p>"])
def test_short_error_page(status, body):
    assert classify(status, body, "https://example.com/").kind == "block"

@pytest.mark.parametrize("url,kind,protection", [
    ("https://example.com/showcaptcha?cc=example", "block", "smartcaptcha"),
    ("https://example.com/xpvnsulc/?hcheck=example", "block", "servicepipe"),
    ("https://example.com/sorry/index", "block", "google"),
    ("https://consent.google.com/", "empty", "login-redirect"),
    ("https://passport.yandex.ru/auth", "empty", "login-redirect"),
])
def test_url_signatures(url, kind, protection):
    v = classify(200, "<title>Example</title>" + "ordinary " * 500, url)
    assert (v.kind, v.protection) == (kind, protection)

@pytest.mark.parametrize("word", ["captcha", "robot check", "not a robot", "akamai"])
def test_login_forms_not_challenges(word):
    html = "<title>Article</title><p>" + "Ordinary article text. " * 40 + word + "</p>"
    assert classify(200, html, "https://example.com/").kind == "ok"

def test_long_article_mention_not_challenge():
    html = "<title>Article</title><p>" + "Ordinary article text. " * 250 + "smartcaptcha</p>"
    assert classify(200, html, "https://example.com/").kind == "ok"

def test_js_shell_and_small_static_page():
    html = "<title>Example</title><p>This is an illustrative document with enough visible text for a small page.</p>"
    assert classify(200, html, "https://example.com/").kind == "ok"
    assert classify(200, html + "<script>" + "x" * 5000 + "</script>", "https://example.com/").kind == "empty"
    assert classify(200, "<p>JavaScript is not available.</p>", "https://example.com/").protection == "js-shell"

def test_helpers():
    assert title_of("<title> A &amp; B </title>") == "A & B"
    assert strip_text("<p>x<script>secret()</script> z</p>") == "x z"
    assert challenge_in_progress("<title>Just a moment</title>")
    assert not challenge_in_progress("<title>Ordinary article</title>")


def test_visible_text_and_title_follow_html_boundaries():
    html = ('<TITLE lang="ru"> Новости &amp; спорт </TITLE><p>A<!-- note -->B</p>'
            '<template><b>hidden</b></template><svg><title>hidden</title></svg>'
            '<noscript>hidden</noscript><style>hidden</style><p>До&nbsp;связи</p>')
    assert strip_text(html) == "Новости & спорт A B До связи"
    assert title_of(html) == "Новости & спорт"
    assert title_of("<title>" + "я" * 250 + "</title>") == "я" * 200


def test_truncated_html_keeps_text_without_counting_unclosed_script():
    html = "<title>News</title><p>Story</p><script>" + "incomplete " * 500
    verdict = classify(200, html, "https://example.com/")
    assert (verdict.title, verdict.text_len, verdict.kind) == ("News", len("News Story"), "empty")
    assert strip_text("<p>Story</p><span class=") == "Story"


def test_http_classification_runs_off_event_loop(tmp_path, monkeypatch):
    from stealth_fetch import layers
    from stealth_fetch.config import DEFAULTS
    from stealth_fetch.transport import PinnedResponse

    loop_thread = threading.get_ident()

    async def response(*args, **kwargs):
        return PinnedResponse(200, {}, b"<title>Just a moment</title>", "utf-8", "192.0.2.1")

    def check_thread(*args):
        assert threading.get_ident() != loop_thread
        return classify(*args)

    monkeypatch.setattr(layers, "pinned_get", response)
    monkeypatch.setattr(layers, "classify", check_thread)
    (tmp_path / "cookies").mkdir()
    http = layers.HttpLayer({**DEFAULTS, "state_dir": str(tmp_path)})
    result = asyncio.run(http.fetch("https://example.com/", "direct", 5))
    assert result.result_label == "blocked:cloudflare"
