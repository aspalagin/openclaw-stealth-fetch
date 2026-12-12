"""Браузерные слои: Patchright + реальный Chrome (headed под Xvfb) и Camoufox (headless).

Каждый вид браузера живёт в собственном рабочем потоке (sync Playwright API привязан к потоку);
одновременно выполняется не более одной страничной операции (asyncio.Semaphore(1)).
Тёплый инстанс закрывается после idle_seconds простоя и после max_pages страниц;
каждый запрос получает новый контекст без общего профиля и прямых сетевых сокетов.
Xvfb — дочерний процесс сервиса; при падении перезапускается перед следующим запуском Chrome.
"""
from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

from . import ssrf
from .browser_guard import IsolationError, isolate_worker
from .browser_transport import BrowserTransport
from .detect import OK_MIN_TEXT, challenge_in_progress, classify, strip_text
from .layers import LayerResult

log = logging.getLogger("stealth_fetch.browsers")


class Busy(Exception):
    """Очередь к браузеру дольше queue_timeout_seconds."""


class _Instance:
    def __init__(self, kind: str):
        self.kind = kind
        self.browser = None      # Browser, never a shared context
        self.pw = None           # patchright Playwright (chrome)
        self.cm = None           # camoufox context manager
        self.egress = ""
        self.pages = 0
        self.last_used = 0.0
        self.busy = False
        self.sandbox: bool | None = None
        self.started_at = 0.0

    @property
    def alive(self) -> bool:
        return self.browser is not None

    def state(self) -> str:
        if not self.alive:
            return "stopped"
        return "busy" if self.busy else "idle"


class BrowserManager:
    def __init__(self, cfg: dict[str, Any]):
        self.cfg = cfg
        self.bcfg = cfg["browser"]
        self.display = self.bcfg["display"]
        self.xvfb: subprocess.Popen | None = None
        self.inst = {"chrome": _Instance("chrome"), "camoufox": _Instance("camoufox")}
        self.exec = {k: ThreadPoolExecutor(max_workers=1, thread_name_prefix=f"browser-{k}") for k in self.inst}
        self.sem = asyncio.Semaphore(1)
        self.waiting = 0
        self.pages_total = {"chrome": 0, "camoufox": 0}
        self._xvfb_lock = threading.Lock()

    # ------------------------------------------------------------ Xvfb
    def ensure_xvfb(self) -> bool:
        if self.bcfg.get("enabled") is not True:
            return False
        with self._xvfb_lock:
            if self.xvfb is not None and self.xvfb.poll() is None:
                return True
            if self.xvfb is not None:
                log.warning("Xvfb exited with code %s — restarting", self.xvfb.returncode)
            num = self.display.lstrip(":")
            lock = Path(f"/tmp/.X{num}-lock")
            sock = Path(f"/tmp/.X11-unix/X{num}")
            if lock.exists() and not sock.exists():
                lock.unlink(missing_ok=True)
            try:
                self.xvfb = subprocess.Popen(
                    [self.bcfg["xvfb"], self.display, "-screen", "0", self.bcfg["screen"], "-nolisten", "tcp"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=False,
                )
            except Exception as e:  # noqa: BLE001
                log.error("display_launch_failed")
                self.xvfb = None
                return False
            for _ in range(50):
                if sock.exists():
                    break
                if self.xvfb.poll() is not None:
                    log.error("Xvfb died at start (code %s)", self.xvfb.returncode)
                    return False
                time.sleep(0.1)
            log.info("display_started")
            return sock.exists()

    def xvfb_state(self) -> str:
        return "running" if self.xvfb is not None and self.xvfb.poll() is None else "stopped"

    # ------------------------------------------------------------ публичный API
    def status(self) -> dict[str, str]:
        return {k: v.state() for k, v in self.inst.items()}

    async def fetch(self, kind: str, url: str, egress: str, budget: float) -> LayerResult:
        if egress != "direct":
            return LayerResult(method=kind, egress=egress, error="proxy_route_unsupported", blocked_target=True)
        if self.bcfg.get("enabled") is not True:
            return LayerResult(method=kind, egress=egress, error="browser_disabled")
        if not hasattr(os, "geteuid") or os.geteuid() == 0 or self.bcfg.get("chromium_sandbox") is not True:
            return LayerResult(method=kind, egress=egress, error="browser_isolation_unavailable")
        try:
            transport = BrowserTransport(url, time.monotonic() + budget, int(self.cfg["http"]["max_body_bytes"]))
        except (ssrf.BlockedTarget, ssrf.UrlError):
            return LayerResult(method=kind, egress=egress, error="blocked_target", blocked_target=True)
        self.waiting += 1
        try:
            await asyncio.wait_for(self.sem.acquire(), min(budget, float(self.bcfg["queue_timeout_seconds"])))
        except asyncio.TimeoutError as e:
            raise Busy() from e
        finally:
            self.waiting -= 1
        try:
            worker = transport.loop.run_in_executor(self.exec[kind], self._fetch_sync, kind, transport)
        except Exception:
            self.sem.release()
            raise
        # A cancelled caller must stop new broker work, not release the slot while
        # a synchronous driver is still running in the worker.
        worker.add_done_callback(lambda _: self.sem.release())
        try:
            left = max(0, transport.deadline - time.monotonic())
            return await asyncio.wait_for(asyncio.shield(worker), left)
        except TimeoutError:
            result = LayerResult(method=kind, egress=egress, error="budget_exhausted")
            self._apply_policy(transport, result)
            return result
        finally:
            transport.stop()

    @staticmethod
    def _apply_policy(transport: BrowserTransport, res: LayerResult) -> None:
        if transport.rate_limited:
            res.status, res.error = 429, "rate_limited"
        elif transport.blocked or not transport.accepts(res.final_url or transport.url):
            res.blocked_target, res.error = True, "blocked_target"
        if res.error:
            res.html = res.title = ""

    async def reap_idle(self) -> None:
        idle = float(self.bcfg["idle_seconds"])
        now = time.monotonic()
        for kind, inst in self.inst.items():
            if inst.alive and not inst.busy and now - inst.last_used > idle:
                log.info("%s idle %.0fs — closing", kind, now - inst.last_used)
                await asyncio.get_running_loop().run_in_executor(self.exec[kind], self._close, kind, "idle")

    async def shutdown(self) -> None:
        loop = asyncio.get_running_loop()
        for kind in self.inst:
            try:
                await asyncio.wait_for(loop.run_in_executor(self.exec[kind], self._close, kind, "shutdown"), 15)
            except Exception as e:  # noqa: BLE001
                log.warning("browser_close_failed")
        for ex in self.exec.values():
            ex.shutdown(wait=False, cancel_futures=True)
        if self.xvfb is not None and self.xvfb.poll() is None:
            self.xvfb.terminate()
            try:
                self.xvfb.wait(5)
            except subprocess.TimeoutExpired:
                self.xvfb.kill()

    # ------------------------------------------------------------ рабочий поток
    def _launch_chrome(self, inst: _Instance) -> None:
        from patchright.sync_api import sync_playwright

        if not self.ensure_xvfb():
            raise RuntimeError("display_launch_failed")
        pw = sync_playwright().start()
        try:
            inst.browser = pw.chromium.launch(
                executable_path=self.bcfg["chrome_executable"], headless=False,
                chromium_sandbox=True, args=["--disable-dev-shm-usage"],
                env={**os.environ, "DISPLAY": self.display},
            )
            inst.pw = pw
            inst.sandbox = True
        except Exception:
            pw.stop()
            raise RuntimeError("browser_launch_failed") from None

    def _launch_camoufox(self, inst: _Instance) -> None:
        from camoufox.sync_api import Camoufox

        headless = bool(self.bcfg.get("camoufox_headless", True))
        if not headless and not self.ensure_xvfb():
            raise RuntimeError("display_launch_failed")
        cm = Camoufox(headless=headless, geoip=False, humanize=False,
                      env={**os.environ, "DISPLAY": self.display})
        inst.browser = cm.__enter__()
        inst.cm = cm

    def _get(self, kind: str, egress: str) -> _Instance:
        isolate_worker()  # Mandatory before driver imports, display or process launch.
        inst = self.inst[kind]
        if inst.alive and (inst.egress != egress or inst.pages >= int(self.bcfg["max_pages"])):
            self._close(kind, "egress-change" if inst.egress != egress else "max-pages")
        if not inst.alive:
            t0 = time.monotonic()
            if kind == "chrome":
                self._launch_chrome(inst)
            else:
                self._launch_camoufox(inst)
            inst.egress = egress
            inst.pages = 0
            inst.started_at = time.monotonic()
            log.info("%s launched (egress=%s, sandbox=%s) in %.1fs", kind, egress, inst.sandbox, time.monotonic() - t0)
        inst.last_used = time.monotonic()
        return inst

    def _close(self, kind: str, reason: str) -> None:
        inst = self.inst[kind]
        if not inst.alive:
            return
        log.info("%s closing (%s, pages=%d)", kind, reason, inst.pages)
        try:
            if kind == "chrome":
                try:
                    inst.browser.close()
                finally:
                    if inst.pw is not None:
                        inst.pw.stop()
            else:
                inst.cm.__exit__(None, None, None)
        except Exception as e:  # noqa: BLE001
            log.warning("browser_close_failed")
        finally:
            inst.browser = None
            inst.pw = None
            inst.cm = None
            inst.egress = ""

    @staticmethod
    def _content(page, deadline: float) -> str:
        """page.content() с повторами: во время JS-навигации Playwright бросает
        «Unable to retrieve content because the page is navigating» (forbes.ru)."""
        last: Exception | None = None
        for _ in range(12):
            try:
                return page.content()
            except Exception as e:  # noqa: BLE001
                last = e
                if "navigating" not in str(e) and "Execution context was destroyed" not in str(e):
                    raise
                if time.monotonic() > deadline:
                    break
                try:
                    page.wait_for_load_state("domcontentloaded", timeout=max(1, min(3000, int((deadline - time.monotonic()) * 1000))))
                except Exception:  # noqa: BLE001
                    pass
                page.wait_for_timeout(250)
        raise last if last else RuntimeError("content unavailable")

    def _fetch_sync(self, kind: str, transport: BrowserTransport) -> LayerResult:
        t0 = time.monotonic()
        res = LayerResult(method=kind, egress="direct", final_url=transport.url)
        inst = self.inst[kind]
        inst.busy = True
        try:
            if not transport.active():
                res.error = "budget_exhausted"
                return res
            try:
                inst = self._get(kind, "direct")
            except IsolationError:
                res.error = "browser_isolation_unavailable"
                return res
            except Exception:
                res.error = "browser_launch_failed"
                self._close(kind, "launch-failed")
                return res
            context = None
            guarded = False
            try:
                if not transport.active():
                    res.error = "budget_exhausted"
                    return res
                context = inst.browser.new_context(service_workers="block", accept_downloads=False)
                context.route("**/*", transport.handle)
                context.route_web_socket("**/*", lambda ws: ws.close())
                page = context.new_page()
                guarded = True
                if not transport.active():
                    res.error = "budget_exhausted"
                    return res
                timeout_ms = max(1, int(1000 * min(30, transport.deadline - time.monotonic())))
                resp = page.goto(transport.url, wait_until="domcontentloaded", timeout=timeout_ms)
                if not transport.served_document or not resp:
                    res.error = "browser_fetch_failed"
                    return res
                res.status = resp.status
                self._render(page, transport, res)
            except Exception:
                transport.stop()
                res.error = "browser_fetch_failed" if guarded else "browser_isolation_unavailable"
                if not (transport.blocked or transport.rate_limited):
                    self._close(kind, "crashed")
            finally:
                transport.stop()
                if context is not None:
                    try:
                        context.close()
                    except Exception:
                        self._close(kind, "context-close-failed")
                inst.pages += 1
                self.pages_total[kind] += 1
                inst.last_used = time.monotonic()
                self._apply_policy(transport, res)
        finally:
            inst.busy = False
            res.took_ms = int((time.monotonic() - t0) * 1000)
        if res.html and not res.error:
            res.verdict = classify(res.status, res.html, res.final_url)
            if not res.title:
                res.title = res.verdict.title
        return res

    def _render(self, page, transport: BrowserTransport, res: LayerResult) -> None:
        # Playwright's sync driver pumps route events while waiting, unlike time.sleep.
        deadline = transport.deadline
        challenge = min(deadline, time.monotonic() + float(self.bcfg["challenge_wait_seconds"]))
        while transport.active() and time.monotonic() < challenge and challenge_in_progress(self._content(page, challenge)):
            page.wait_for_timeout(250)
        if not transport.active():
            return
        settle = min(float(self.bcfg["settle_seconds"]), max(0, deadline - time.monotonic()))
        page.wait_for_timeout(int(settle * 1000))
        render = min(deadline, time.monotonic() + float(self.bcfg.get("render_wait_seconds", 8)))
        while transport.active():
            res.html = self._content(page, deadline)
            if len(strip_text(res.html)) >= OK_MIN_TEXT or time.monotonic() >= render:
                break
            page.wait_for_timeout(250)
        if transport.active():
            res.final_url = page.url
            res.title = page.title()
        else:
            res.error = "budget_exhausted"
