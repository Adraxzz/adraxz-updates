"""Adraxz - a lightweight Spotify player.

A frameless native window (Edge WebView2, already part of Windows) that shows
your Spotify library and controls playback through the Spotify Web API.
No bundled Chromium, no Electron.
"""
import ctypes
import hashlib
import http.server
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import webbrowser
from ctypes import wintypes


VERSION = "2.2.0"  # raise this for every update you publish
# ADRAXZ_DATA / ADRAXZ_PORT only exist so tests can run a second copy beside your real one
LOG_DIR = os.environ.get("ADRAXZ_DATA") or os.path.join(os.environ.get("LOCALAPPDATA", "."), "MonoPlayer")


def log(msg):
    try:
        os.makedirs(LOG_DIR, exist_ok=True)
        with open(os.path.join(LOG_DIR, "adraxz.log"), "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
    except OSError:
        pass


def _start_freeze_watch():
    """If Adraxz crashes or its window stops answering for 8 s, write every thread's
    Python stack to hang.log (faulthandler's own timer works even when Python is stuck)."""
    import faulthandler
    os.makedirs(LOG_DIR, exist_ok=True)
    f = open(os.path.join(LOG_DIR, "hang.log"), "a", encoding="utf-8")
    faulthandler.enable(f)  # real crashes
    user32 = ctypes.windll.user32
    user32.SendMessageTimeoutW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
                                           wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t)]

    pid = os.getpid()
    ENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def web_windows(hwnd):
        """The web view's windows inside ours (they belong to Edge's own processes)."""
        found = []

        def each(h, _):
            owner = wintypes.DWORD()
            user32.GetWindowThreadProcessId(h, ctypes.byref(owner))
            if owner.value != pid:
                found.append((h, owner.value))
            return True
        user32.EnumChildWindows(hwnd, ENUMPROC(each), 0)
        return found

    def watch():
        reported = False
        web_reported = set()
        while True:
            faulthandler.dump_traceback_later(8, file=f)  # fires only if we stop re-arming it
            time.sleep(2)
            form = getattr(_window, "native", None) if _window else None
            # IsHandleCreated first: reading Handle too early would create the window on this thread
            hwnd = form.Handle.ToInt64() if form is not None and form.IsHandleCreated else 0
            ok = True
            if hwnd:
                r = ctypes.c_size_t()
                ok = bool(user32.SendMessageTimeoutW(hwnd, 0, 0, 0, 0x0002, 5000, ctypes.byref(r)))
            if ok:
                faulthandler.cancel_dump_traceback_later()
                reported = False
                # Windows also calls Adraxz "not responding" when the web view inside it stalls
                for h, owner in (web_windows(hwnd) if hwnd else []):
                    r = ctypes.c_size_t()
                    if not user32.SendMessageTimeoutW(h, 0, 0, 0, 0x0002, 3000, ctypes.byref(r)):
                        if owner not in web_reported:
                            web_reported.add(owner)
                            log(f"web view (Edge process {owner}) stopped answering")
                    else:
                        web_reported.discard(owner)
            elif not reported:
                log("window stopped answering; see hang.log")
                f.write(time.strftime("\n=== %Y-%m-%d %H:%M:%S window not answering ===\n")); f.flush()
                faulthandler.dump_traceback(file=f, all_threads=True)
                reported = True

    threading.Thread(target=watch, daemon=True, name="freeze-watch").start()


def _unblock_own_files():
    """Files unzipped from a downloaded zip carry Windows' "came from the internet" mark,
    and .NET then refuses to load Adraxz's own DLLs (pythonnet: "Failed to resolve
    Python.Runtime.Loader.Initialize"). Remove that mark from Adraxz's own folder only."""
    if not getattr(sys, "frozen", False):
        return
    root = os.path.dirname(sys.executable)
    for folder, _, files in os.walk(root):
        for name in files:
            try:
                os.remove(os.path.join(folder, name) + ":Zone.Identifier")
            except OSError:
                pass  # not marked (or not NTFS)


_unblock_own_files()

import webview  # noqa: E402  (after the unblock above)

PORT = int(os.environ.get("ADRAXZ_PORT") or 8888)  # must match the Redirect URI in your Spotify developer app
FROZEN = getattr(sys, "frozen", False)  # running as Adraxz.exe (built with PyInstaller)
HERE = sys._MEIPASS if FROZEN else os.path.dirname(os.path.abspath(__file__))
APP_DIR = os.path.dirname(sys.executable) if FROZEN else HERE  # where Adraxz.exe sits
UI_DIR = os.path.join(HERE, "ui")
# Optional, next to Adraxz.exe: {"clientId": "..."} so a shared copy needs no Client ID typed in.
APP_CONFIG = os.path.join(APP_DIR, "adraxz-config.json")
ICON = os.path.join(UI_DIR, "icon.ico")
# Login and settings stay in the folder from when the app was called Mono.
DATA_DIR = os.environ.get("ADRAXZ_DATA") or os.path.join(os.environ.get("LOCALAPPDATA", HERE), "MonoPlayer")

_window = None
SETTINGS_FILE = os.path.join(DATA_DIR, "settings.json")
SIZES = {"small": (1200, 700), "large": (1480, 860)}  # window size per "Window size" setting


def load_settings():
    try:
        with open(SETTINGS_FILE, encoding="utf-8-sig") as f:  # -sig: also reads files saved with a BOM
            return json.load(f)
    except (OSError, ValueError):
        return {}


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=UI_DIR, **kwargs)

    def do_GET(self):
        # Spotify sends the login back to /callback?code=...; the page itself
        # reads the code from the address bar, so just serve the app.
        if self.path.startswith("/callback"):
            self.path = "/index.html"
        if self.path == "/adraxz-config.json":
            body = b"{}"
            if os.path.exists(APP_CONFIG):
                with open(APP_CONFIG, "rb") as f:
                    body = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)
            return
        return super().do_GET()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, *args):
        pass


# ---------------------------------------------------------------- saved login
# The web view writes its storage lazily, so a force-closed Adraxz can lose the newest
# Spotify login key (Spotify replaces it on every renewal) and then has to sign you out.
# A copy is written here the moment it changes, encrypted for your Windows account (DPAPI).
LOGIN_FILE = os.path.join(DATA_DIR, "login.bin")


class _Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_char))]


def _dpapi(data, protect):
    crypt32, kernel32 = ctypes.windll.crypt32, ctypes.windll.kernel32
    buf = ctypes.create_string_buffer(data, len(data))
    src, out = _Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), _Blob()
    fn = crypt32.CryptProtectData if protect else crypt32.CryptUnprotectData
    if not fn(ctypes.byref(src), None, None, None, None, 0x1, ctypes.byref(out)):  # UI_FORBIDDEN
        raise OSError("DPAPI failed")
    try:
        return ctypes.string_at(out.data, out.size)
    finally:
        kernel32.LocalFree(out.data)


# ---------------------------------------------------------------- listening history
class Listening:
    """What you played, for Weekly Diagnosis. One line per play in a file per month
    (listening\\2026-12.jsonl) in Adraxz's data folder. It never leaves this PC."""

    DIR = os.path.join(DATA_DIR, "listening")

    def __init__(self):
        self._lock = threading.Lock()

    @staticmethod
    def _month(ms):
        return time.strftime("%Y-%m", time.localtime(ms / 1000))

    def add(self, records):
        with self._lock:
            os.makedirs(self.DIR, exist_ok=True)
            by = {}
            for r in records:
                by.setdefault(self._month(r["t"]), []).append(json.dumps(r, ensure_ascii=False, separators=(",", ":")))
            for month, lines in by.items():
                with open(os.path.join(self.DIR, month + ".jsonl"), "a", encoding="utf-8") as f:
                    f.write("\n".join(lines) + "\n")
        return True

    def load(self, since_ms=0):
        out, first = [], self._month(since_ms) if since_ms > 0 else ""
        with self._lock:
            try:
                names = sorted(n for n in os.listdir(self.DIR) if n.endswith(".jsonl") and n[:7] >= first)
            except OSError:
                return []
            for n in names:
                with open(os.path.join(self.DIR, n), encoding="utf-8", errors="replace") as f:
                    for line in f:
                        try:
                            r = json.loads(line)
                            if r["t"] >= since_ms:
                                out.append(r)
                        except (ValueError, KeyError, TypeError):
                            continue  # a line cut off by a crash: skip only that one
        return out

    def load_reports(self):
        try:
            with open(os.path.join(self.DIR, "diagnosis.json"), encoding="utf-8") as f:
                return json.load(f)
        except FileNotFoundError:
            return {}
        except ValueError as e:  # keep the damaged file aside instead of writing over it
            log(f"diagnosis.json can't be read: {e}")
            path = os.path.join(self.DIR, "diagnosis.json")
            os.replace(path, path + ".damaged")
            return {}

    def save_reports(self, data):
        with self._lock:
            os.makedirs(self.DIR, exist_ok=True)
            path = os.path.join(self.DIR, "diagnosis.json")
            with open(path + ".tmp", "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
                f.flush()
                os.fsync(f.fileno())
            os.replace(path + ".tmp", path)  # all or nothing
        return True


_listening = Listening()


class Api:
    """Called from the page for the custom title-bar buttons."""

    def __init__(self):
        self._maximized = False

    def minimize(self):
        _window.minimize()

    def toggle_maximize(self):
        if self._maximized:
            _window.restore()
        else:
            _window.maximize()
        self._maximized = not self._maximized

    def close(self):
        _window.destroy()

    def save_token(self, token):
        os.makedirs(DATA_DIR, exist_ok=True)
        tmp = LOGIN_FILE + ".tmp"
        with open(tmp, "wb") as f:
            f.write(_dpapi(json.dumps(token).encode(), True))
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, LOGIN_FILE)  # all or nothing, even if Adraxz dies mid-write
        return True

    def load_token(self):
        try:
            with open(LOGIN_FILE, "rb") as f:
                return json.loads(_dpapi(f.read(), False))
        except (OSError, ValueError):
            return None

    def clear_token(self):
        try:
            os.remove(LOGIN_FILE)
        except OSError:
            pass
        return True

    def set_widget(self, on):
        open_widget() if on else close_widget()

    def widget_update(self, state):
        """From the main page: show this in the mini player."""
        if _widget is not None:
            _run_js(_widget, f"window.setState && setState({json.dumps(state)})")

    def widget_cmd(self, name, arg=None):
        """From the mini player: a button press."""
        if name == "open":
            from System import Action
            from System.Windows.Forms import FormWindowState
            form = _window.native

            def bring_up():
                if form.WindowState == FormWindowState.Minimized:
                    form.WindowState = FormWindowState.Normal
                form.Show()
                form.Activate()
            form.Invoke(Action(bring_up))
            return
        if name == "hide":
            close_widget()
            name = "hidden"  # tell the page, so Settings shows it as off
        _run_js(_window, f"window.widgetCmd && widgetCmd({json.dumps(name)}, {json.dumps(arg)})")

    def save_settings(self, settings):
        """The page keeps its settings; a copy here lets the window open at the right size."""
        os.makedirs(DATA_DIR, exist_ok=True)
        with open(SETTINGS_FILE, "w", encoding="utf-8") as f:
            json.dump(settings, f)
        _discord.configure(settings.get("discord"), settings.get("discordId"))

    def discord_update(self, activity):
        """From the page: the song to show on Discord, or None."""
        _discord.show(activity)

    def page_log(self, msg):
        """A line from the page for adraxz.log (for example when Spotify says "too many requests")."""
        log("page: " + str(msg)[:400])

    # what you listened to, and the weekly diagnoses made from it: only on this PC
    def listening_add(self, records):
        return _listening.add(records)

    def listening_load(self, since_ms=0):
        return _listening.load(since_ms)

    def diagnosis_load(self):
        return _listening.load_reports()

    def diagnosis_save(self, data):
        return _listening.save_reports(data)

    def discord_status(self):
        return _discord.status

    def app_version(self):
        return VERSION

    def just_updated(self):
        """Once, after an update: what it was, for the "updated" card. Then None."""
        if "--after-update" not in sys.argv:
            return None
        info = {"version": VERSION, "notes": ""}  # an older Adraxz installed this one: it left no note
        try:
            with open(LAST_UPDATE_FILE, encoding="utf-8") as f:
                note = json.load(f)
            os.remove(LAST_UPDATE_FILE)
            if note.get("version") == VERSION:
                info = note
        except (OSError, ValueError):
            pass
        log(f"showed the updated card for {VERSION}")
        return info

    def check_update(self):
        return _updater.check()

    def lyrics(self, title, artist, album, duration_ms):
        """Lyrics for the Now Playing view, from LRCLIB (Spotify's API has none)."""
        return _lyrics.get(title, artist, album, duration_ms)

    def install_update(self):
        return _updater.install()

    def set_size(self, size):
        if self._maximized:
            _window.restore()
            self._maximized = False
        _window.resize(*SIZES.get(size, SIZES["small"]))

    def set_on_top(self, on):
        # on the window's own thread: setting it from here would hold Python's lock
        # while Windows waits for the window, which can freeze Adraxz
        from System import Action
        form = _window.native
        form.Invoke(Action(lambda: setattr(form, "TopMost", bool(on))))

    def open_url(self, url):
        if url.startswith("https://"):
            webbrowser.open(url)

    def launch_spotify(self):
        """Start the Spotify desktop app minimized so it can act as the playback device."""
        global _we_started_spotify
        if not spotify_running():
            _we_started_spotify = True  # only then do we close it again when Adraxz exits
        exe = os.path.join(os.environ.get("APPDATA", ""), "Spotify", "Spotify.exe")
        if os.path.exists(exe):
            subprocess.Popen([exe, "--minimized"], close_fds=True)
        else:  # Microsoft Store install: let Windows resolve the spotify: protocol
            os.startfile("spotify:")


# ---------------------------------------------------------------- mini player
WIDGET_SIZE = (430, 74)  # the inside (page) size; the window adds its borders around it
WIDGET_FILE = os.path.join(DATA_DIR, "widget.json")  # where you left it on screen
_widget = None
_widget_lock = threading.Lock()


def _widget_spot():
    try:
        with open(WIDGET_FILE, encoding="utf-8") as f:
            x, y = json.load(f)["pos"]
    except (OSError, ValueError, KeyError):
        return None, None
    # still on a screen? (a monitor may have been unplugged)
    u = ctypes.windll.user32
    vx, vy, vw, vh = (u.GetSystemMetrics(i) for i in (76, 77, 78, 79))
    if vx <= x <= vx + vw - 80 and vy <= y <= vy + vh - 40:
        return x, y
    return None, None


def open_widget():
    global _widget
    with _widget_lock:
        if _widget is not None:
            return
        x, y = _widget_spot()
        if x is None:  # first time: top centre of the main screen
            x, y = (ctypes.windll.user32.GetSystemMetrics(0) - WIDGET_SIZE[0]) // 2, 12
        w = webview.create_window(
            "Adraxz mini player", f"http://127.0.0.1:{PORT}/widget.html", js_api=Api(),
            width=WIDGET_SIZE[0], height=WIDGET_SIZE[1], x=x, y=y, resizable=False, on_top=True,
            min_size=(200, 40),  # pywebview's default minimum (100 tall) would make it taller
            frameless=not GLASS, transparent=GLASS, background_color="#000000" if GLASS else "#141416",
        )
        _widget = w

    def shown():
        from System import Action
        form = w.native
        if GLASS:
            _on_shown(w)
        if os.path.exists(ICON):
            _set_icon(w)
        # no taskbar button (Adraxz already has one). Not via ShowInTaskbar: that rebuilds the
        # window, which undoes the glass and can abort the web view while it starts.
        hwnd = form.Handle.ToInt64()
        u = ctypes.windll.user32
        u.GetWindowLongPtrW.restype = ctypes.c_ssize_t
        u.GetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int]
        ex = u.GetWindowLongPtrW(hwnd, -20)
        u.ShowWindow(hwnd, 0)  # SW_HIDE: the taskbar only notices the change on hide/show
        u.SetWindowLongPtrW(hwnd, -20, ctypes.c_void_p((ex | 0x80) & ~0x40000))  # WS_EX_TOOLWINDOW, not WS_EX_APPWINDOW
        u.ShowWindow(hwnd, 4)  # SW_SHOWNOACTIVATE
        # the window's (invisible) borders take room from the page: grow the window so the
        # page itself gets WIDGET_SIZE, scaled for the screen's zoom
        scale = u.GetDpiForWindow(hwnd) / 96 or 1
        r, c = wintypes.RECT(), wintypes.RECT()
        u.GetWindowRect(hwnd, ctypes.byref(r)); u.GetClientRect(hwnd, ctypes.byref(c))
        cw, ch = round(WIDGET_SIZE[0] * scale), round(WIDGET_SIZE[1] * scale)
        u.SetWindowPos(wintypes.HWND(hwnd), None, 0, 0, (r.right - r.left) + cw - c.right, (r.bottom - r.top) + ch - c.bottom,
                       0x0002 | 0x0004 | 0x0010)  # SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE

    def moved(x, y):
        try:
            with open(WIDGET_FILE, "w", encoding="utf-8") as f:
                json.dump({"pos": [x, y]}, f)
        except OSError:
            pass

    def closed():
        global _widget
        with _widget_lock:
            if _widget is w:
                _widget = None

    w.events.shown += shown
    w.events.moved += moved
    w.events.closed += closed


def close_widget():
    with _widget_lock:
        w = _widget
    if w is not None:
        try:
            w.destroy()
        except Exception:
            pass


def _run_js(win, code):
    try:
        (win.run_js if hasattr(win, "run_js") else win.evaluate_js)(code)
    except Exception:
        pass  # window closing or page not loaded yet


# ---------------------------------------------------------------- updates
# Each update is a manifest.json listing every file of Adraxz with its size and SHA-256,
# plus the files themselves under files/. Adraxz downloads only the files that differ
# from its own, checks each one, then swaps them in and restarts. See make_update.py.
UPDATE_URL = "https://raw.githubusercontent.com/Adraxzz/adraxz-updates/main/"  # adraxz-config.json can override
NEVER_REPLACE = {"adraxz-config.json", "READ ME FIRST.txt"}  # yours, not part of updates
LAST_UPDATE_FILE = os.path.join(DATA_DIR, "last-update.json")  # for the "just updated" card


def _update_base():
    try:
        with open(APP_CONFIG, encoding="utf-8-sig") as f:
            url = json.load(f).get("updateUrl") or ""
    except (OSError, ValueError, AttributeError):
        url = ""
    url = url or UPDATE_URL
    return url.rstrip("/") + "/" if url else ""


class Lyrics:
    """Song lyrics from LRCLIB (lrclib.net), a free, open lyrics library with timings for
    each line. Only the song's title, artist, album and length are sent."""
    API = "https://lrclib.net/api/"

    def __init__(self):
        self.cache = {}
        self.lock = threading.Lock()

    def _ask(self, path, **query):
        import urllib.error, urllib.parse, urllib.request
        url = self.API + path + "?" + urllib.parse.urlencode(query)
        req = urllib.request.Request(url, headers={"User-Agent": f"Adraxz {VERSION} (https://github.com/Adraxzz/Adraxz-music)"})
        try:
            with urllib.request.urlopen(req, timeout=12) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise

    @staticmethod
    def _parse(found):
        """LRCLIB's answer as {"synced": bool, "lines": [{"t": ms, "text": str}]} or {"instrumental": True}."""
        if found.get("instrumental"):
            return {"instrumental": True}
        lines = []
        for row in (found.get("syncedLyrics") or "").splitlines():
            stamps = re.findall(r"\[(\d+):(\d+(?:\.\d+)?)\]", row)
            text = re.sub(r"\[[^\]]*\]", "", row).strip()
            for m, sec in stamps:  # a line can have several times (a repeated chorus)
                lines.append({"t": int((int(m) * 60 + float(sec)) * 1000), "text": text})
        if lines:
            lines.sort(key=lambda l: l["t"])
            return {"synced": True, "lines": lines}
        plain = [l.strip() for l in (found.get("plainLyrics") or "").splitlines()]
        if any(plain):
            return {"synced": False, "lines": [{"t": 0, "text": l} for l in plain]}
        return None

    def _find(self, title, artist, album, secs):
        found = self._ask("get", track_name=title, artist_name=artist, album_name=album, duration=secs)
        if found and (found.get("syncedLyrics") or found.get("instrumental")):
            return found
        # no exact match (or no timings): search, and take a close length, timed lyrics first
        results = self._ask("search", track_name=title, artist_name=artist) or []
        close = [r for r in results if abs((r.get("duration") or 0) - secs) <= 4]
        close.sort(key=lambda r: (not r.get("syncedLyrics"), abs((r.get("duration") or 0) - secs)))
        return close[0] if close else found

    def get(self, title, artist, album, duration_ms):
        key = (title, artist, round((duration_ms or 0) / 1000))
        with self.lock:
            if key in self.cache:
                return self.cache[key]
        secs = key[2]
        result = None
        try:
            found = self._find(title, artist, album or "", secs)
            if not found:  # "Song - Remastered 2011", "Song (feat. X)": try the bare title
                bare = re.sub(r"\s+[-\u2013]\s+.*$|\s*[\(\[](feat|with|ft)\.?\s[^\)\]]*[\)\]]", "", title, flags=re.I).strip()
                if bare and bare != title:
                    found = self._find(bare, artist, album or "", secs)
            result = self._parse(found) if found else None
        except Exception as e:
            log(f"lyrics lookup failed: {e}")
            return {"error": True}  # not cached: try again next time
        with self.lock:
            if len(self.cache) > 200:
                self.cache.clear()
            self.cache[key] = result
        return result


_lyrics = Lyrics()


def _memory_saver(window, low):
    """While the window is minimized, ask WebView2 to give back memory it doesn't need now
    (caches, unused JavaScript memory): about 25-30 MB. Music keeps playing."""
    def on_ui_thread():  # WebView2 may only be touched from the window's own thread
        try:
            from Microsoft.Web.WebView2.Core import CoreWebView2MemoryUsageTargetLevel as Level
            core = form.webview.CoreWebView2
            if core is not None:
                core.MemoryUsageTargetLevel = Level.Low if low else Level.Normal
        except Exception as e:  # older WebView2 without this: nothing to save
            log(f"memory saver: {e}")
    try:
        from System import Action
        form = window.native
        form.BeginInvoke(Action(on_ui_thread))  # don't wait: this may run on that thread already
    except Exception as e:
        log(f"memory saver: {e}")


def _download(url, timeout=30):
    import urllib.request
    req = urllib.request.Request(url, headers={"User-Agent": "Adraxz-updater", "Cache-Control": "no-cache"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def _download_file(base, rel, sha256):
    """One update file, checked against its fingerprint. GitHub's file server can keep an old
    copy for about 5 minutes after a push, so ask for this exact version (?v=), and if an old
    copy still comes back, try once more with a one-off address."""
    from urllib.parse import quote
    url = base + "files/" + quote(rel)
    for extra in (f"?v={sha256[:16]}", f"?v={sha256[:16]}&t={time.time_ns()}"):
        data = _download(url + extra)
        if hashlib.sha256(data).hexdigest() == sha256:
            return data
    raise RuntimeError(f"{rel} arrived damaged (GitHub may still be publishing it: try again in a few minutes)")


def _file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _local_path(rel):
    """Where a manifest path goes on disk; None if it would land outside Adraxz's folder."""
    p = os.path.normpath(os.path.join(APP_DIR, *rel.split("/")))
    root = os.path.normpath(APP_DIR)
    return p if os.path.commonpath([p, root]) == root and p != root else None



def _version_key(v):
    """'2.0.0' -> (2, 0, 0), to compare versions."""
    try:
        return tuple(int(x) for x in str(v).split("."))
    except ValueError:
        return (0,)

class Updater:
    def __init__(self):
        self.lock = threading.Lock()
        self.plan = None  # (base url, manifest, changed paths) from the last check

    def check(self):
        if not FROZEN:
            return {"status": "error", "message": "Updates work in the installed Adraxz only"}
        base = _update_base()
        if not base:
            return {"status": "off", "message": "Updates aren't set up for this copy"}
        with self.lock:
            try:
                man = json.loads(_download(f"{base}manifest.json?t={int(time.time())}"))
                files = man["files"]
            except Exception as e:  # offline, bad URL, broken manifest
                return {"status": "error", "message": f"Couldn't check: {e}"}
            if _version_key(man.get("version", "0")) < _version_key(VERSION):
                # an older version on the update server (for example while testing a newer one):
                # never go back to it
                self.plan = None
                return {"status": "current", "current": VERSION, "version": man.get("version", "?")}
            changed = []
            for rel, info in files.items():
                p = _local_path(rel)
                if p is None or rel in NEVER_REPLACE:
                    continue
                try:
                    same = os.path.getsize(p) == info["size"] and _file_sha256(p) == info["sha256"]
                except OSError:
                    same = False
                if not same:
                    changed.append(rel)
            self.plan = (base, man, changed)
            return {"status": "available" if changed else "current", "current": VERSION,
                    "version": man.get("version", "?"), "notes": man.get("notes", ""),
                    "files": len(changed), "size": sum(files[r]["size"] for r in changed)}

    def install(self):
        """Download, check, swap in, restart. If anything fails, the old files stay."""
        with self.lock:
            if not self.plan or not self.plan[2]:
                return {"status": "error", "message": "Check for updates first"}
            base, man, changed = self.plan
            stage = os.path.join(APP_DIR, "_update")
            shutil.rmtree(stage, ignore_errors=True)
            try:
                for rel in changed:
                    data = _download_file(base, rel, man["files"][rel]["sha256"])
                    dst = os.path.join(stage, *rel.split("/"))
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    with open(dst, "wb") as f:
                        f.write(data)
            except Exception as e:
                shutil.rmtree(stage, ignore_errors=True)
                return {"status": "error", "message": f"Download failed: {e}"}
            # swap: a running exe or loaded DLL can't be overwritten, but it can be renamed
            done = []
            try:
                for rel in changed:
                    dst = _local_path(rel)
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    old = None
                    if os.path.exists(dst):
                        old = f"{dst}.{int(time.time() * 1000)}.old"
                        os.replace(dst, old)
                    os.replace(os.path.join(stage, *rel.split("/")), dst)
                    done.append((dst, old))
            except OSError as e:
                for dst, old in reversed(done):  # put everything back
                    try:
                        os.remove(dst)
                        if old:
                            os.replace(old, dst)
                    except OSError:
                        pass
                shutil.rmtree(stage, ignore_errors=True)
                log(f"update failed, nothing changed: {e}")
                return {"status": "error", "message": f"Couldn't install: {e}. Is Adraxz in a folder you can write to?"}
            shutil.rmtree(stage, ignore_errors=True)
            log(f"updated {VERSION} -> {man.get('version')} ({len(changed)} files)")
            try:
                with open(LAST_UPDATE_FILE, "w", encoding="utf-8") as f:
                    json.dump({"from": VERSION, "version": man.get("version"), "notes": man.get("notes", "")}, f)
            except OSError:
                pass
            # start the new Adraxz, then close this one (the new one waits for the port)
            subprocess.Popen([sys.executable, "--after-update"], cwd=APP_DIR,
                             creationflags=0x00000008 | 0x00000200)  # DETACHED_PROCESS | NEW_PROCESS_GROUP
            threading.Timer(0.5, lambda: _window.destroy()).start()
            return {"status": "restarting", "version": man.get("version")}


_updater = Updater()


def _clean_after_update():
    """Remove the renamed old files once the previous Adraxz has let go of them."""
    shutil.rmtree(os.path.join(APP_DIR, "_update"), ignore_errors=True)
    for _ in range(30):
        left = 0
        for folder, _, files in os.walk(APP_DIR):
            for name in files:
                if name.endswith(".old"):
                    try:
                        os.remove(os.path.join(folder, name))
                    except OSError:
                        left += 1
        if not left:
            return
        time.sleep(2)


def _test_update():
    r = _updater.check()
    log(f"test update check: {r}")
    if r.get("status") == "available":
        log(f"test update install: {_updater.install()}")


# ---------------------------------------------------------------- Discord status
class DiscordStatus:
    """Shows the song on your Discord profile ("Listening to Adraxz") through the Discord
    app's local connection on this PC (a named pipe). Needs the Application ID of a Discord
    app you made at discord.com/developers, with the A logo uploaded as art asset "adraxz"."""

    PIPE = os.environ.get("ADRAXZ_DISCORD_PIPE", r"\\.\pipe\discord-ipc-")  # tests point this elsewhere

    def __init__(self):
        self.enabled, self.app_id, self.activity = False, "", None
        self.status = "Off"
        self._pipe, self._pipe_app, self._dirty = None, None, False
        self._cv = threading.Condition()
        threading.Thread(target=self._run, name="discord", daemon=True).start()

    # called from the page (any thread)
    def configure(self, enabled, app_id):
        app_id = "".join(ch for ch in str(app_id or "") if ch.isdigit())
        with self._cv:
            if (bool(enabled), app_id) != (self.enabled, self.app_id):
                self.enabled, self.app_id, self._dirty = bool(enabled), app_id, True
                self._cv.notify()

    def show(self, activity):
        with self._cv:
            self.activity, self._dirty = activity, True
            self._cv.notify()

    # the worker thread: all pipe traffic happens here, so a slow Discord never blocks Adraxz
    def _run(self):
        retry = False
        while True:
            with self._cv:
                if not self._dirty:
                    self._cv.wait(15 if retry else None)
                if not self._dirty and not retry:
                    continue
                self._dirty = False
                on = self.enabled and bool(self.app_id)
                want, app_id = (self.activity if on else None), self.app_id
            if not on:
                self._close()
                self.status = "Off" if not self.enabled else "Paste your Application ID below"
                retry = False
                continue
            try:
                retry = not self._send(want, app_id)
            except (OSError, ValueError, struct.error) as e:
                self._close()
                if self.status != "Discord isn't running":
                    log(f"Discord status: {e}")
                self.status, retry = "Discord isn't running", True

    def _send(self, activity, app_id):
        if self._pipe is not None and self._pipe_app != app_id:
            self._close()
        if self._pipe is None:
            for i in range(10):
                try:
                    self._pipe = open(f"{self.PIPE}{i}", "r+b", buffering=0)
                    break
                except OSError:
                    continue
            else:
                self.status = "Discord isn't running"
                return False
            op, r = self._frame(0, {"v": 1, "client_id": app_id})
            if op != 1 or r.get("evt") != "READY":
                self._close()
                self.status = f"Discord said no: {r.get('message') or r.get('data', {}).get('message') or 'check the Application ID'}"
                log(f"Discord status: {self.status}")
                return True  # retrying won't help until the ID changes
            self._pipe_app = app_id
        if activity:
            activity = dict(activity)
            for k in ("details", "state"):
                v = str(activity.get(k) or "")[:128]
                activity[k] = v if len(v) >= 2 else (v + "  ")[:2]  # Discord wants 2 to 128 characters
            assets = dict(activity.get("assets") or {})
            v = str(assets.get("large_text") or "").strip()[:128]
            if len(v) < 2:  # an album called "x", say: Discord refuses the whole status for it
                v = f"Album: {v}" if v else "Adraxz"
            assets["large_text"] = v
            activity["assets"] = assets
        op, r = self._frame(1, {"cmd": "SET_ACTIVITY", "args": {"pid": os.getpid(), "activity": activity or None},
                                "nonce": str(time.time())})
        if r.get("evt") == "ERROR":
            self.status = f"Discord said no: {r.get('data', {}).get('message', 'unknown error')}"
            log(f"Discord status: {self.status}")
        else:
            self.status = "Showing on Discord" if activity else "Connected (nothing playing)"
        return True

    def _frame(self, op, data):
        body = json.dumps(data).encode()
        self._pipe.write(struct.pack("<II", op, len(body)) + body)
        op, n = struct.unpack("<II", self._read(8))
        return op, json.loads(self._read(n) or b"{}")

    def _read(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self._pipe.read(n - len(buf))
            if not chunk:
                raise OSError("Discord closed the connection")
            buf += chunk
        return buf

    def _close(self):
        if self._pipe is not None:
            try:
                self._pipe.close()
            except OSError:
                pass
        self._pipe, self._pipe_app = None, None


_discord = DiscordStatus()


# ---------------------------------------------------------------- Spotify app
_we_started_spotify = False


def spotify_running():
    out = subprocess.run(["tasklist", "/FI", "IMAGENAME eq Spotify.exe", "/NH"], capture_output=True,
                         text=True, creationflags=subprocess.CREATE_NO_WINDOW).stdout
    return "spotify.exe" in out.lower()


def close_spotify_if_ours():
    """Close the Spotify app on exit, but only if Adraxz started it and the setting is on.
    A Spotify you opened yourself is left alone."""
    if not _we_started_spotify or not load_settings().get("closeSpotify", True):
        return
    # /F because Spotify's own close button may only hide it to the tray
    subprocess.run(["taskkill", "/IM", "Spotify.exe", "/F", "/T"], capture_output=True,
                   creationflags=subprocess.CREATE_NO_WINDOW)


# ---------------------------------------------------------------- glass window
# Windows 11 only draws its acrylic blur on windows that keep a real frame, so the
# window stays a normal framed window (native shadow, rounded corners, snapping,
# resizable edges) and we hide its title bar by answering WM_NCCALCSIZE ourselves.

user32 = ctypes.windll.user32
dwmapi = ctypes.windll.dwmapi
WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
user32.CallWindowProcW.argtypes = [ctypes.c_void_p, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.CallWindowProcW.restype = ctypes.c_ssize_t
user32.SetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_void_p]
user32.SetWindowLongPtrW.restype = ctypes.c_void_p
dwmapi.DwmSetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]


class _NCCalcSizeParams(ctypes.Structure):
    _fields_ = [("rgrc", wintypes.RECT * 3), ("lppos", ctypes.c_void_p)]


class _Margins(ctypes.Structure):
    _fields_ = [("l", ctypes.c_int), ("r", ctypes.c_int), ("t", ctypes.c_int), ("b", ctypes.c_int)]


WS_SYSMENU = 0x00080000
_hooks = {}  # keeps the window-procedure callback alive


def _hide_title_bar(hwnd):
    old = None

    def proc(h, msg, wp, lp):
        if msg == 0x0083 and wp:  # WM_NCCALCSIZE: drop the caption, keep side/bottom resize borders
            params = _NCCalcSizeParams.from_address(lp)
            top = params.rgrc[0].top
            result = user32.CallWindowProcW(old, h, msg, wp, lp)
            pad = 0
            if user32.IsZoomed(h):  # maximized windows hang over the screen edge by the frame size
                dpi = user32.GetDpiForWindow(h)
                pad = user32.GetSystemMetricsForDpi(33, dpi) + user32.GetSystemMetricsForDpi(92, dpi)
            params.rgrc[0].top = top + pad
            return result
        if msg == 0x007C and wp == 0xFFFFFFF0:  # WM_STYLECHANGING for GWL_STYLE
            # No WS_SYSMENU, or Windows paints its own caption buttons over ours.
            style = ctypes.cast(lp, ctypes.POINTER(wintypes.DWORD * 2)).contents
            style[1] &= ~WS_SYSMENU
        return user32.CallWindowProcW(old, h, msg, wp, lp)

    cb = WNDPROC(proc)
    _hooks[hwnd] = cb
    old = user32.SetWindowLongPtrW(hwnd, -4, ctypes.cast(cb, ctypes.c_void_p))  # GWLP_WNDPROC
    user32.SetWindowLongW(hwnd, -16, user32.GetWindowLongW(hwnd, -16) & ~WS_SYSMENU)
    user32.SetWindowPos(hwnd, None, 0, 0, 0, 0, 0x0020 | 0x0002 | 0x0001 | 0x0004)  # FRAMECHANGED|NOMOVE|NOSIZE|NOZORDER


# The window procedure must not run Python: every window message would then need Python's
# lock, and a thread holding that lock while changing the window (e.g. TopMost) freezes
# Adraxz for good. So it is C#, compiled once by the .NET compiler that ships with Windows.
GLASS_FRAME_CS = r"""
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
namespace AdraxzNative {
public class GlassFrame : NativeWindow {
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
    [DllImport("user32.dll")] static extern int GetSystemMetricsForDpi(int index, uint dpi);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int index, int value);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct STYLESTRUCT { public int Old, New; }
    [StructLayout(LayoutKind.Sequential)] struct WINDOWPOS { public IntPtr hwnd, after; public int x, y, cx, cy; public uint flags; }
    [StructLayout(LayoutKind.Sequential)] struct WINDOWPLACEMENT { public int length, flags, showCmd; public int minX, minY, maxX, maxY; public RECT normal; }
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT wp);
    // WinForms re-adds the hidden caption's height when a window comes back from the taskbar or
    // from maximized, so remember the normal size when it leaves and hold it for a moment after.
    bool away; int normW, normH, holdUntil;
    const int WS_SYSMENU = 0x80000;
    static System.Collections.Generic.List<GlassFrame> keep = new System.Collections.Generic.List<GlassFrame>();

    public static void Attach(IntPtr h) {
        GlassFrame g = new GlassFrame();
        g.AssignHandle(h);
        keep.Add(g);
        SetWindowLong(h, -16, GetWindowLong(h, -16) & ~WS_SYSMENU);
        SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0027);  // FRAMECHANGED|NOMOVE|NOSIZE|NOZORDER
    }

    protected override void WndProc(ref Message m) {
        if (m.Msg == 0x0005) {  // WM_SIZE
            int kind = (int)m.WParam.ToInt64();
            if (kind == 1 || kind == 2) {  // SIZE_MINIMIZED, SIZE_MAXIMIZED
                WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
                wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
                if (!away && GetWindowPlacement(m.HWnd, ref wp)) {  // leaving the normal size: remember it
                    normW = wp.normal.Right - wp.normal.Left; normH = wp.normal.Bottom - wp.normal.Top;
                }
                away = true;
            } else if (kind == 0) {  // SIZE_RESTORED
                if (away) holdUntil = Environment.TickCount + 1500;
                away = false;
            }
        }
        if (m.Msg == 0x0046 && normW > 0 && Environment.TickCount - holdUntil < 0) {  // WM_WINDOWPOSCHANGING
            WINDOWPOS p = (WINDOWPOS)Marshal.PtrToStructure(m.LParam, typeof(WINDOWPOS));
            if ((p.flags & 0x0001) == 0 && !IsIconic(m.HWnd) && !IsZoomed(m.HWnd) && (p.cx != normW || p.cy != normH)) {
                p.cx = normW; p.cy = normH;  // SWP_NOSIZE not set: keep the size it had before minimizing
                Marshal.StructureToPtr(p, m.LParam, false);
            }
        }
        if (m.Msg == 0x0083 && m.WParam != IntPtr.Zero) {  // WM_NCCALCSIZE: drop the caption
            RECT r = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
            int top = r.Top;
            base.WndProc(ref m);
            int pad = 0;
            if (IsZoomed(m.HWnd)) {  // maximized windows hang over the screen edge by the frame size
                uint dpi = GetDpiForWindow(m.HWnd);
                pad = GetSystemMetricsForDpi(33, dpi) + GetSystemMetricsForDpi(92, dpi);
            }
            r = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
            r.Top = top + pad;
            Marshal.StructureToPtr(r, m.LParam, false);
            return;
        }
        if (m.Msg == 0x007C && (int)m.WParam.ToInt64() == -16) {  // WM_STYLECHANGING (GWL_STYLE)
            // No WS_SYSMENU, or Windows paints its own caption buttons over ours.
            STYLESTRUCT st = (STYLESTRUCT)Marshal.PtrToStructure(m.LParam, typeof(STYLESTRUCT));
            st.New &= ~WS_SYSMENU;
            Marshal.StructureToPtr(st, m.LParam, false);
        }
        base.WndProc(ref m);
    }
}
}
"""


_glass_frame_lock = threading.Lock()  # the main window and the mini player ask at the same moment


def _glass_frame_class():
    """Compile (first run only, then cached) and load the C# GlassFrame. Raises if that fails."""
    with _glass_frame_lock:
        return _load_glass_frame()


def _load_glass_frame():
    import hashlib
    import clr
    tag = hashlib.sha1(GLASS_FRAME_CS.encode()).hexdigest()[:10]
    dll = os.path.join(DATA_DIR, "native", f"glassframe-{tag}.dll")
    if not os.path.exists(dll):
        from Microsoft.CSharp import CSharpCodeProvider
        from System.CodeDom.Compiler import CompilerParameters
        os.makedirs(os.path.dirname(dll), exist_ok=True)
        params = CompilerParameters()
        for ref in ("System.dll", "System.Windows.Forms.dll"):
            params.ReferencedAssemblies.Add(ref)
        tmp = f"{dll}.{os.getpid()}.tmp"  # then renamed, so a second Adraxz never sees half a file
        params.OutputAssembly = tmp
        params.GenerateInMemory = False
        res = CSharpCodeProvider().CompileAssemblyFromSource(params, GLASS_FRAME_CS)
        if res.Errors.HasErrors:
            raise RuntimeError("; ".join(str(e) for e in res.Errors))
        try:
            os.replace(tmp, dll)
        except OSError:  # another Adraxz just finished the same file: use theirs
            try:
                os.remove(tmp)
            except OSError:
                pass
            if not os.path.exists(dll):
                raise
    clr.AddReference(dll)
    from AdraxzNative import GlassFrame
    return GlassFrame


def make_glass(hwnd):
    """Blur whatever is behind the window: your wallpaper, other windows."""
    set_attr = lambda attr, val: dwmapi.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(ctypes.c_int(val)), 4)
    set_attr(20, 1)  # DWMWA_USE_IMMERSIVE_DARK_MODE: dark-tinted acrylic
    set_attr(33, 2)  # DWMWA_WINDOW_CORNER_PREFERENCE: round
    dwmapi.DwmExtendFrameIntoClientArea(hwnd, ctypes.byref(_Margins(-1, -1, -1, -1)))
    set_attr(38, 3)  # DWMWA_SYSTEMBACKDROP_TYPE: acrylic


_web_view_watched = False


def _watch_web_view():
    """Log web view failures; reload the page if its renderer hangs or dies."""
    global _web_view_watched
    if _web_view_watched:  # "loaded" fires again after every page load
        return
    _web_view_watched = True
    from System import Action
    form = _window.native

    def on_failed(sender, args):
        kind = str(args.ProcessFailedKind)
        log(f"web view failure: {kind}")
        if kind in ("RenderProcessUnresponsive", "RenderProcessExited"):
            try:
                sender.Reload()
                log("reloaded the page")
            except Exception as e:
                log(f"reload failed: {e}")

    def hook():
        form.webview.CoreWebView2.ProcessFailed += on_failed

    try:
        form.Invoke(Action(hook))
    except Exception as e:
        log(f"web view watch not started: {e}")


def _set_icon(win=None):
    """Window and taskbar icon (pywebview would show its default one)."""
    from System import Action
    from System.Drawing import Icon
    form = (win or _window).native
    form.Invoke(Action(lambda: setattr(form, "Icon", Icon(ICON))))


def _on_shown(win=None):
    from System import Action
    from System.Drawing import Color

    form = (win or _window).native
    hwnd = form.Handle.ToInt32()
    try:
        frame = _glass_frame_class()
    except Exception as e:  # fall back to the Python version (can freeze in rare cases)
        log(f"C# title bar unavailable, using Python fallback: {e}")
        frame = None

    def on_ui_thread():
        form.BackColor = Color.Black  # black = see-through to the acrylic underneath
        if frame is not None:
            frame.Attach(form.Handle)
        else:
            _hide_title_bar(hwnd)
        make_glass(hwnd)

    form.Invoke(Action(on_ui_thread))


def main():
    global _window
    # after an update the old Adraxz may still be closing: give it a few seconds to free the port
    for attempt in range(60 if "--after-update" in sys.argv else 1):
        try:
            server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
            break
        except OSError:
            time.sleep(0.25)
    else:
        print(f"Port {PORT} is busy - is Adraxz already running?")
        sys.exit(1)
    if FROZEN:
        threading.Thread(target=_clean_after_update, daemon=True).start()
        if os.environ.get("ADRAXZ_TEST_UPDATE"):  # tests only: update by itself after start
            threading.Timer(6, _test_update).start()
    threading.Thread(target=server.serve_forever, daemon=True).start()

    # Software rendering roughly halves WebView2's memory (the GPU process alone
    # reserves 200-300 MB) and this UI barely animates. Pass --gpu to turn it back on.
    # The autoplay flag lets the built-in Spotify player start sound without a click first.
    flags = "--autoplay-policy=no-user-gesture-required"
    # Run Spotify's player frame in the same process as Adraxz's page instead of a
    # separate sandbox (saves ~30-40 MB). Both are trusted code; Adraxz never loads other sites.
    flags += " --disable-site-isolation-trials"
    # Measured in a test copy with Spotify's copy protection loaded (1.1.5): together these
    # cut about 75 MB. JavaScript favours memory over speed (the page's CPU use stayed about
    # the same; unlike V8's "lite mode" it keeps WebAssembly). The network service runs
    # inside the main browser process, and Edge extras Adraxz never uses (SmartScreen,
    # Translate, form autofill, the PDF and web UI helpers) are off.
    flags += " --js-flags=--optimize-for-size --enable-features=NetworkServiceInProcess2"
    flags += (" --disable-features=IsolateOrigins,site-per-process,msSmartScreenProtection,Translate,"
              "AutofillServerCommunication,msWebOOUI,msPdfOOUI")
    if "--gpu" not in sys.argv:
        # software drawing needs no separate GPU process either (saves ~15 MB)
        flags += " --disable-gpu --disable-gpu-compositing --in-process-gpu"
    os.environ.setdefault("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", flags)

    global GLASS
    GLASS = sys.platform == "win32" and sys.getwindowsversion().build >= 22621 and "--no-glass" not in sys.argv

    # Only empty header space drags the window, not the tabs or buttons in it.
    webview.settings["DRAG_REGION_DIRECT_TARGET_ONLY"] = True

    saved = load_settings()
    _discord.configure(saved.get("discord"), saved.get("discordId"))
    log(f"Adraxz {VERSION} started" + (" after an update" if "--after-update" in sys.argv else ""))
    width, height = SIZES.get(saved.get("size"), SIZES["small"])

    _window = webview.create_window(
        "Adraxz",
        f"http://127.0.0.1:{PORT}/",
        js_api=Api(),
        width=width,
        height=height,
        min_size=(880, 560),
        on_top=bool(saved.get("onTop")),
        frameless=not GLASS,  # glass needs a real frame; _hide_title_bar() hides it
        transparent=GLASS,    # transparent page; make_glass() adds the blur
        background_color="#000000" if GLASS else "#0c0c0e",
    )
    if GLASS:
        _window.events.shown += lambda: _on_shown(_window)
    if os.path.exists(ICON):
        _window.events.shown += lambda: _set_icon(_window)
    _window.events.closed += close_widget  # the mini player goes with the main window
    if saved.get("widget"):
        open_widget()
    _window.events.loaded += _watch_web_view
    _window.events.minimized += lambda: _memory_saver(_window, True)
    _window.events.restored += lambda: _memory_saver(_window, False)
    _window.events.maximized += lambda: _memory_saver(_window, False)
    # own taskbar entry, so Windows uses Adraxz's icon instead of Python's
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("Adraxz.Player")
    except Exception:
        pass
    os.makedirs(DATA_DIR, exist_ok=True)
    # private_mode=False keeps your Spotify login between launches.
    try:
        _start_freeze_watch()
    except Exception as e:
        log(f"freeze watch not started: {e}")
    try:
        webview.start(private_mode=False, storage_path=DATA_DIR, debug="--debug" in sys.argv)
    finally:
        close_spotify_if_ours()
        server.shutdown()


if __name__ == "__main__":
    main()
