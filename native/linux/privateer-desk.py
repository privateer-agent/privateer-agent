#!/usr/bin/env python3
"""
privateer-desk.py: the reading half of the Linux screen-control helper.

privateer-computer.mjs takes the pictures and moves the mouse. This answers everything that
needs to know what is ON the screen: the controls of the window in front and their words, a
browser's page, address and tabs, which windows are open and where, and opening an app, a
page or a folder. It runs as a child of privateer-computer.mjs and speaks the same newline
JSON, one answer per request, in order.

-- Why Python --------------------------------------------------------------------------

What is on screen is published over AT-SPI, a D-Bus protocol every toolkit speaks (GTK, Qt,
Firefox, Chromium and Electron). Its client library, libatspi, is reached from Python through
GObject introspection (python3-gi with the Atspi typelib), which every desktop that runs a
screen reader already has. Windows are X11's EWMH properties, read here through libX11 with
ctypes: no Python package beyond the standard library.

-- What is not here ---------------------------------------------------------------------

Wayland gives no client the windows of another, so on Wayland only what needs no window
(a browser's page and tabs, opening things) is offered. GNOME and KDE on Wayland can't be
driven at all (see privateer-computer.mjs).

Every word read here comes from other apps and web pages: it is DATA, and the agent quotes
it as such. A password field's contents are never read.
"""

import ctypes
import ctypes.util
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import unicodedata
import warnings
from urllib.parse import urlsplit

# PyGObject marks some AT-SPI calls deprecated on stderr, once per call site: noise in the log.
warnings.simplefilter("ignore", DeprecationWarning)

DEBUG = os.environ.get("PRIVATEER_COMPUTER_DEBUG") == "1"


def note(s):
    """Diagnostics on stderr: the client shows them only with PRIVATEER_COMPUTER_DEBUG=1."""
    try:
        sys.stderr.write("privateer-computer: " + s + "\n")
        sys.stderr.flush()
    except Exception:
        pass


IS_WAYLAND = bool(os.environ.get("WAYLAND_DISPLAY")) or os.environ.get("XDG_SESSION_TYPE") == "wayland"

# --- X11 ---------------------------------------------------------------------------------

Window = ctypes.c_ulong
Atom = ctypes.c_ulong


class XClientMessageEvent(ctypes.Structure):
    _fields_ = [
        ("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int),
        ("display", ctypes.c_void_p), ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong),
        ("format", ctypes.c_int), ("l", ctypes.c_long * 5),
    ]


class XEvent(ctypes.Union):
    _fields_ = [("type", ctypes.c_int), ("xclient", XClientMessageEvent), ("pad", ctypes.c_long * 24)]


class X11:
    """The window manager's view of the desktop, through the EWMH properties it publishes."""

    def __init__(self):
        x = ctypes.CDLL(ctypes.util.find_library("X11") or "libX11.so.6")
        P = ctypes.POINTER
        x.XOpenDisplay.restype = ctypes.c_void_p
        x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        x.XDefaultRootWindow.restype = Window
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x.XDefaultScreen.restype = ctypes.c_int
        x.XDefaultScreen.argtypes = [ctypes.c_void_p]
        x.XInternAtom.restype = Atom
        x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        x.XGetWindowProperty.restype = ctypes.c_int
        x.XGetWindowProperty.argtypes = [
            ctypes.c_void_p, Window, Atom, ctypes.c_long, ctypes.c_long, ctypes.c_int, Atom,
            P(Atom), P(ctypes.c_int), P(ctypes.c_ulong), P(ctypes.c_ulong), P(ctypes.c_void_p),
        ]
        x.XFree.argtypes = [ctypes.c_void_p]
        x.XSendEvent.argtypes = [ctypes.c_void_p, Window, ctypes.c_int, ctypes.c_long, P(XEvent)]
        x.XFlush.argtypes = [ctypes.c_void_p]
        x.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
        x.XGetGeometry.argtypes = [
            ctypes.c_void_p, Window, P(Window), P(ctypes.c_int), P(ctypes.c_int),
            P(ctypes.c_uint), P(ctypes.c_uint), P(ctypes.c_uint), P(ctypes.c_uint),
        ]
        x.XTranslateCoordinates.argtypes = [
            ctypes.c_void_p, Window, Window, ctypes.c_int, ctypes.c_int, P(ctypes.c_int), P(ctypes.c_int), P(Window),
        ]
        x.XIconifyWindow.argtypes = [ctypes.c_void_p, Window, ctypes.c_int]
        # A window that closes between two questions is an error X would otherwise end the
        # process for. Here it is only an empty answer.
        handler = ctypes.CFUNCTYPE(ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
        self._on_error = handler(lambda d, e: 0)
        x.XSetErrorHandler.restype = ctypes.c_void_p
        x.XSetErrorHandler.argtypes = [handler]
        x.XSetErrorHandler(self._on_error)
        self.x = x
        self.d = x.XOpenDisplay(None)
        if not self.d:
            raise RuntimeError("no X display")
        self.root = x.XDefaultRootWindow(self.d)
        self.screen = x.XDefaultScreen(self.d)
        self.atoms = {}

    def atom(self, name):
        a = self.atoms.get(name)
        if a is None:
            a = self.atoms[name] = self.x.XInternAtom(self.d, name.encode(), 0)
        return a

    def prop(self, w, name):
        t, f, n, after, data = Atom(), ctypes.c_int(), ctypes.c_ulong(), ctypes.c_ulong(), ctypes.c_void_p()
        if self.x.XGetWindowProperty(self.d, w, self.atom(name), 0, 1 << 16, 0, 0, ctypes.byref(t), ctypes.byref(f),
                                     ctypes.byref(n), ctypes.byref(after), ctypes.byref(data)) != 0:
            return None
        if not data.value:
            return None
        try:
            if f.value == 32:
                arr = ctypes.cast(data, ctypes.POINTER(ctypes.c_long))
                return [arr[i] & 0xFFFFFFFF for i in range(n.value)]
            if f.value == 8:
                return ctypes.string_at(data, n.value)
            return None
        finally:
            self.x.XFree(data)

    def ints(self, w, name):
        v = self.prop(w, name)
        return v if isinstance(v, list) else []

    def first(self, w, name, default=0):
        v = self.ints(w, name)
        return v[0] if v else default

    def text(self, w):
        v = self.prop(w, "_NET_WM_NAME")
        if not isinstance(v, bytes):
            v = self.prop(w, "WM_NAME")
        if not isinstance(v, bytes):
            return ""
        return v.decode("utf-8", "replace").strip()

    def wm_class(self, w):
        v = self.prop(w, "WM_CLASS")
        if not isinstance(v, bytes):
            return "", ""
        parts = v.split(b"\0")
        inst = parts[0].decode("utf-8", "replace") if parts else ""
        cls = parts[1].decode("utf-8", "replace") if len(parts) > 1 else inst
        return inst, cls

    def geometry(self, w):
        """The client area in root coordinates, or None for a window that has gone."""
        root, gx, gy = Window(), ctypes.c_int(), ctypes.c_int()
        gw, gh, b, depth = ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint(), ctypes.c_uint()
        if not self.x.XGetGeometry(self.d, w, ctypes.byref(root), ctypes.byref(gx), ctypes.byref(gy),
                                   ctypes.byref(gw), ctypes.byref(gh), ctypes.byref(b), ctypes.byref(depth)):
            return None
        ax, ay, child = ctypes.c_int(), ctypes.c_int(), Window()
        if not self.x.XTranslateCoordinates(self.d, w, self.root, 0, 0, ctypes.byref(ax), ctypes.byref(ay), ctypes.byref(child)):
            return None
        return [ax.value, ay.value, gw.value, gh.value]

    def message(self, w, name, *data):
        ev = XEvent()
        ev.xclient.type = 33  # ClientMessage
        ev.xclient.send_event = 1
        ev.xclient.display = self.d
        ev.xclient.window = w
        ev.xclient.message_type = self.atom(name)
        ev.xclient.format = 32
        for i, v in enumerate(data[:5]):
            ev.xclient.l[i] = int(v)
        # SubstructureRedirect | SubstructureNotify: addressed to the window manager.
        self.x.XSendEvent(self.d, self.root, 0, (1 << 20) | (1 << 19), ctypes.byref(ev))
        self.x.XFlush(self.d)

    def sync(self):
        self.x.XSync(self.d, 0)

    def iconify(self, w):
        self.x.XIconifyWindow(self.d, w, self.screen)
        self.x.XFlush(self.d)


X = None
if not IS_WAYLAND and os.environ.get("DISPLAY"):
    try:
        X = X11()
    except Exception as e:  # noqa: BLE001
        note("X11 is unavailable: %s" % e)

# --- Displays ----------------------------------------------------------------------------


class Screen(object):
    __slots__ = ("id", "x", "y", "w", "h", "primary", "work")


_screens = [0.0, None]


def screens():
    """The monitors, as privateer-computer.mjs names them (xrandr --listmonitors), with the
    part of each that panels leave free."""
    if _screens[1] is not None and time.monotonic() - _screens[0] < 1.0:
        return _screens[1]
    out = []
    try:
        r = subprocess.run(["xrandr", "--listmonitors"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
        for line in r.stdout.decode("utf-8", "replace").split("\n"):
            m = re.match(r"^\s*\d+:\s+\+(\*?)(\S+)\s+(\d+)/\d+x(\d+)/\d+\+(-?\d+)\+(-?\d+)", line)
            if not m:
                continue
            s = Screen()
            s.primary = m.group(1) == "*"
            s.id = m.group(2)
            s.w, s.h, s.x, s.y = int(m.group(3)), int(m.group(4)), int(m.group(5)), int(m.group(6))
            out.append(s)
    except Exception:
        pass
    area = None
    if X is not None:
        wa = X.ints(X.root, "_NET_WORKAREA")
        cur = X.first(X.root, "_NET_CURRENT_DESKTOP")
        if len(wa) >= 4 * (cur + 1):
            area = [_signed(v) for v in wa[4 * cur:4 * cur + 4]]
    for s in out:
        full = [s.x, s.y, s.w, s.h]
        work = cut(full, area) if area else None
        # A work area that leaves this monitor almost nothing is the WM's union, not this screen's.
        s.work = work if work and work[2] > s.w * 0.5 and work[3] > s.h * 0.5 else full
    _screens[0], _screens[1] = time.monotonic(), out
    return out


def _signed(v):
    return v - (1 << 32) if v >= (1 << 31) else v


def pick_screen(all_screens, sid):
    if not sid:
        for s in all_screens:
            if s.primary:
                return s
        return all_screens[0] if all_screens else None
    for s in all_screens:
        if s.id == sid:
            return s
    return None


def shared(a, b):
    if not a or not b:
        return 0
    w = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
    h = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    return w * h if w > 0 and h > 0 else 0


def cut(a, b):
    if not b:
        return list(a)
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[0] + a[2], b[0] + b[2]), min(a[1] + a[3], b[1] + b[3])
    return [x0, y0, max(0, x1 - x0), max(0, y1 - y0)]


def holding(r, all_screens):
    best, most = None, 0
    for s in all_screens:
        n = shared(r, [s.x, s.y, s.w, s.h])
        if n > most:
            best, most = s, n
    return best


def box(s, r):
    return {"x": int(r[0] - s.x), "y": int(r[1] - s.y), "w": int(r[2]), "h": int(r[3])}


# --- Words -------------------------------------------------------------------------------


def fold(s):
    s = unicodedata.normalize("NFKD", s or "")
    return "".join(c for c in s if not unicodedata.combining(c)).lower().strip()


def words(s):
    return [w for w in re.split(r"[^\w]+", fold(s)) if w and w != "_"]


def clip(s, n):
    if s is None:
        return None
    s = re.sub(r"[\r\n]+", " ", str(s)).strip()
    if not s:
        return None
    return s[:n] + "\u2026" if len(s) > n else s


def subset(want, have):
    return all(w in have for w in want)


# --- Apps --------------------------------------------------------------------------------


class Entry(object):
    """One .desktop file: an app a person can start by name."""
    __slots__ = ("id", "path", "name", "names", "exec", "wmclass", "hidden", "terminal", "keywords")


_entries = []


def desktop_dirs():
    home = os.path.expanduser("~")
    data_home = os.environ.get("XDG_DATA_HOME") or os.path.join(home, ".local", "share")
    data_dirs = (os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share").split(":")
    extra = [os.path.join(data_home, "flatpak", "exports", "share"), "/var/lib/flatpak/exports/share", "/var/lib/snapd/desktop"]
    seen, out = set(), []
    for d in [data_home] + data_dirs + extra:
        p = os.path.join(d, "applications")
        if d and p not in seen and os.path.isdir(p):
            seen.add(p)
            out.append(p)
    return out


def langs():
    lang = (os.environ.get("LC_ALL") or os.environ.get("LC_MESSAGES") or os.environ.get("LANG") or "").split(".")[0]
    out = []
    if lang and lang not in ("C", "POSIX"):
        out.append(lang)
        if "_" in lang:
            out.append(lang.split("_")[0])
    return out


def entries():
    if _entries:
        return _entries
    seen = set()
    want_langs = langs()
    for base in desktop_dirs():
        for root, _dirs, files in os.walk(base):
            for f in files:
                if not f.endswith(".desktop"):
                    continue
                path = os.path.join(root, f)
                eid = os.path.relpath(path, base).replace("/", "-")
                if eid in seen:
                    continue
                seen.add(eid)
                e = read_entry(path, eid, want_langs)
                if e is not None:
                    _entries.append(e)
    return _entries


def read_entry(path, eid, want_langs):
    try:
        with io.open(path, encoding="utf-8", errors="replace") as fh:
            text = fh.read(65536)
    except Exception:
        return None
    fields, inside = {}, False
    for line in text.split("\n"):
        line = line.strip()
        if line.startswith("["):
            inside = line == "[Desktop Entry]"
            continue
        if inside and "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            fields.setdefault(k.strip(), v.strip())
    if fields.get("Type", "Application") != "Application" or not fields.get("Name"):
        return None
    e = Entry()
    e.id, e.path = eid, path
    e.name = fields.get("Name")
    e.names = [e.name] + [fields["Name[%s]" % lg] for lg in want_langs if fields.get("Name[%s]" % lg)]
    e.exec = fields.get("Exec", "")
    e.wmclass = fields.get("StartupWMClass", "")
    e.hidden = fields.get("NoDisplay", "").lower() == "true" or fields.get("Hidden", "").lower() == "true"
    e.terminal = fields.get("Terminal", "").lower() == "true"
    e.keywords = fields.get("Keywords", "")
    return e


def exec_name(e):
    try:
        parts = shlex.split(e.exec)
    except ValueError:
        parts = e.exec.split()
    while parts and (parts[0] == "env" or "=" in parts[0]):
        parts = parts[1:]
    return os.path.basename(parts[0]) if parts else ""


def entry_for_class(inst, cls, comm):
    """The .desktop file of a window, by its WM_CLASS: the name a person knows the app by."""
    keys = set(k.lower() for k in (inst, cls) if k)
    if not keys and not comm:
        return None
    for e in entries():
        if e.wmclass and e.wmclass.lower() in keys:
            return e
    for e in entries():
        stem = e.id[:-8].lower()
        if stem in keys or stem.split(".")[-1] in keys:
            return e
    for e in entries():
        if not e.hidden and exec_name(e).lower() in keys | (set([comm.lower()]) if comm else set()):
            return e
    return None


class App(object):
    __slots__ = ("pid", "process", "name", "entry", "exe")


_apps = {}
INTERPRETERS = re.compile(r"^(python[\d.]*|perl[\d.]*|ruby[\d.]*|node|nodejs|java|bash|sh|dash|zsh|gjs|gjs-console|mono|electron\d*|wine.*)$")


def comm_of(pid):
    try:
        with open("/proc/%d/comm" % pid) as fh:
            return fh.read().strip()
    except Exception:
        return ""


def app_of(pid, inst="", cls=""):
    key = (pid, cls)
    hit = _apps.get(key)
    if hit is not None:
        return hit
    a = App()
    a.pid = pid
    try:
        a.exe = os.readlink("/proc/%d/exe" % pid) if pid else None
    except Exception:
        a.exe = None
    # The program's file name stands in for a bundle id, as on Windows: a process can rename
    # itself (Firefox's is "GeckoMain"), its file can't. An interpreter's is the script's.
    base = os.path.basename(a.exe or "")
    a.process = base if base and not INTERPRETERS.match(base) else (comm_of(pid) if pid else "")
    a.entry = entry_for_class(inst, cls, a.process)
    a.name = a.entry.name if a.entry else (cls or inst or a.process or "")
    _apps[key] = a
    return a


def app_json(a, name=None):
    return {"pid": a.pid, "bundleId": a.process, "name": name or a.name}


BROWSERS = re.compile(r"^(chrome|chromium(-browser)?|google-chrome(-stable)?|msedge|microsoft-edge|firefox(-esr|-bin)?|brave(-browser)?|"
                      r"vivaldi(-bin)?|opera|librewolf|zen(-bin)?|waterfox|floorp|thorium|geckomain)$", re.I)


def is_browser(a):
    if a is None:
        return False
    return bool(BROWSERS.match(a.process or "")) or bool(a.entry and BROWSERS.match(exec_name(a.entry) or ""))


# --- Windows -----------------------------------------------------------------------------

SKIP_TYPES = ("DOCK", "DESKTOP", "TOOLBAR", "MENU", "SPLASH", "NOTIFICATION", "TOOLTIP", "POPUP_MENU",
              "DROPDOWN_MENU", "COMBO", "DND")


class Win(object):
    __slots__ = ("id", "pid", "inst", "cls", "title", "r", "client", "min", "hidden", "full", "maxed", "owner",
                 "skip", "gtk", "frame", "app")


def read_win(xid, current_desktop):
    types = X.ints(xid, "_NET_WM_WINDOW_TYPE")
    for t in SKIP_TYPES:
        if X.atom("_NET_WM_WINDOW_TYPE_" + t) in types:
            return None
    g = X.geometry(xid)
    if g is None:
        return None
    w = Win()
    w.id = xid
    w.pid = X.first(xid, "_NET_WM_PID")
    w.inst, w.cls = X.wm_class(xid)
    w.title = X.text(xid)
    state = X.ints(xid, "_NET_WM_STATE")
    w.min = X.atom("_NET_WM_STATE_HIDDEN") in state or X.first(xid, "WM_STATE") == 3
    w.full = X.atom("_NET_WM_STATE_FULLSCREEN") in state
    w.maxed = X.atom("_NET_WM_STATE_MAXIMIZED_VERT") in state and X.atom("_NET_WM_STATE_MAXIMIZED_HORZ") in state
    w.skip = X.atom("_NET_WM_STATE_SKIP_TASKBAR") in state
    desk = X.ints(xid, "_NET_WM_DESKTOP")
    w.hidden = bool(desk) and desk[0] != 0xFFFFFFFF and desk[0] != current_desktop
    w.owner = X.first(xid, "WM_TRANSIENT_FOR")
    w.client = g
    # What a person sees as the window: the WM's frame round the client, or, for a window
    # that draws its own (GTK's client-side decorations), the client less its shadow.
    fe = X.ints(xid, "_NET_FRAME_EXTENTS")
    gtk = X.ints(xid, "_GTK_FRAME_EXTENTS")
    w.frame = [_signed(v) for v in fe[:4]] if len(fe) >= 4 else [0, 0, 0, 0]
    w.gtk = [_signed(v) for v in gtk[:4]] if len(gtk) >= 4 else [0, 0, 0, 0]
    l, r, t, b = w.frame
    gl, gr, gt, gb = w.gtk
    w.r = [g[0] - l + gl, g[1] - t + gt, g[2] + l + r - gl - gr, g[3] + t + b - gt - gb]
    w.app = None
    return w


def windows(owned=True):
    """Open app windows, front first."""
    if X is None:
        return []
    cur = X.first(X.root, "_NET_CURRENT_DESKTOP")
    out = []
    for xid in reversed(X.ints(X.root, "_NET_CLIENT_LIST_STACKING") or X.ints(X.root, "_NET_CLIENT_LIST")):
        w = read_win(xid, cur)
        if w is None:
            continue
        if w.r[2] < 60 or w.r[3] < 40:
            continue
        if w.owner and not owned:
            continue
        if w.skip and not w.owner:
            continue
        w.app = app_of(w.pid, w.inst, w.cls)
        out.append(w)
    return out


def active_id():
    return X.first(X.root, "_NET_ACTIVE_WINDOW") if X is not None else 0


def main_of(xid, all_wins):
    """The app window behind a dialog: what was in front is the dialog's owner."""
    by_id = dict((w.id, w) for w in all_wins)
    w = by_id.get(xid)
    for _ in range(6):
        if w is None or not w.owner or w.owner not in by_id:
            break
        w = by_id[w.owner]
    return w


def front_window(all_wins=None):
    all_wins = all_wins if all_wins is not None else windows(True)
    a = active_id()
    if a:
        m = main_of(a, all_wins)
        if m is not None:
            return m
    for w in all_wins:
        if not w.min and not w.hidden and not w.owner:
            return w
    return None


def above(main, all_wins):
    """Dialogs of `main` that are open, front first."""
    return [w for w in all_wins if w.owner == main.id and not w.min]


def win_json(w, all_screens):
    o = {"pid": w.pid, "app": w.app.name if w.app else w.cls, "title": clip(w.title, 80) or "", "w": w.r[2], "h": w.r[3]}
    if w.min:
        o["minimized"] = True
    if w.hidden:
        o["hidden"] = True
    if w.full:
        o["fullscreen"] = True
    if not w.min:
        s = holding(w.r, all_screens)
        if s is not None:
            o["display"] = s.id
            o["x"] = w.r[0] - s.x
            o["y"] = w.r[1] - s.y
    return o


def activate(w):
    if X is None:
        return
    if w.hidden:
        d = X.ints(w.id, "_NET_WM_DESKTOP")
        if d:
            X.message(X.root, "_NET_CURRENT_DESKTOP", d[0], 0)
    # Source 2, a pager: the window manager's own focus rules let a pager raise anything.
    X.message(w.id, "_NET_ACTIVE_WINDOW", 2, 0, 0)
    for _ in range(25):
        if active_id() == w.id:
            break
        time.sleep(0.02)


def frontmost():
    """The app in front: what consequence checks and the self-click guard need."""
    if X is None:
        return {}
    w = front_window()
    if w is None:
        return {}
    return {"frontmostPid": w.pid, "frontmostBundleId": w.app.process, "frontmostName": w.app.name}


# --- Placing windows ---------------------------------------------------------------------

PLACES = {
    "left": (0, 0, 0.5, 1), "right": (0.5, 0, 0.5, 1), "top": (0, 0, 1, 0.5), "bottom": (0, 0.5, 1, 0.5),
    "top_left": (0, 0, 0.5, 0.5), "top_right": (0.5, 0, 0.5, 0.5), "bottom_left": (0, 0.5, 0.5, 0.5),
    "bottom_right": (0.5, 0.5, 0.5, 0.5), "left_third": (0, 0, 1.0 / 3, 1), "middle_third": (1.0 / 3, 0, 1.0 / 3, 1),
    "right_third": (2.0 / 3, 0, 1.0 / 3, 1), "left_two_thirds": (0, 0, 2.0 / 3, 1), "right_two_thirds": (1.0 / 3, 0, 2.0 / 3, 1),
}
MOVES = ("center", "bigger", "smaller", "move_left", "move_right", "move_up", "move_down")


def pick_window(name, all_wins):
    want = words(name)
    if not want:
        return None
    joined = "".join(want)
    for w in all_wins:
        if "".join(words(w.app.name)) == joined or fold(w.app.process) == joined or fold(w.cls) == joined:
            return w
    for w in all_wins:
        if "".join(words(w.title)) == joined:
            return w
    for w in all_wins:
        if subset(want, words(w.app.name)):
            return w
    for w in all_wins:
        if subset(want, words(w.app.name) + words(w.title)):
            return w
    return None


def target(to, r, area):
    if to in PLACES:
        p = PLACES[to]
        x, y = area[0] + int(round(area[2] * p[0])), area[1] + int(round(area[3] * p[1]))
        return [x, y, int(round(area[2] * p[2])), int(round(area[3] * p[3]))]
    w, h = r[2], r[3]
    cx, cy = r[0] + w // 2, r[1] + h // 2
    nx, ny = r[0], r[1]
    if to == "bigger":
        w, h = int(w * 1.25), int(h * 1.25)
    elif to == "smaller":
        w, h = max(320, int(w * 0.8)), max(240, int(h * 0.8))
    w, h = min(area[2], w), min(area[3], h)
    if to == "center":
        nx, ny = area[0] + (area[2] - w) // 2, area[1] + (area[3] - h) // 2
    elif to in ("bigger", "smaller"):
        nx, ny = cx - w // 2, cy - h // 2
    elif to == "move_left":
        nx = r[0] - int(area[2] * 0.15)
    elif to == "move_right":
        nx = r[0] + int(area[2] * 0.15)
    elif to == "move_up":
        ny = r[1] - int(area[3] * 0.15)
    elif to == "move_down":
        ny = r[1] + int(area[3] * 0.15)
    nx = max(area[0], min(nx, area[0] + area[2] - w))
    ny = max(area[1], min(ny, area[1] + area[3] - h))
    return [nx, ny, w, h]


def set_state(w, add, *names):
    atoms = [X.atom("_NET_WM_STATE_" + n) for n in names] + [0]
    X.message(w.id, "_NET_WM_STATE", 1 if add else 0, atoms[0], atoms[1], 2, 0)


def set_frame(w, want):
    """Put the window's VISIBLE frame at `want`. The request speaks of the client: the WM's
    frame is taken off and GTK's shadow put back on."""
    l, r, t, b = w.frame
    gl, gr, gt, gb = w.gtk
    x, y = want[0] - gl, want[1] - gt
    cw, ch = want[2] - l - r + gl + gr, want[3] - t - b + gt + gb
    # NorthWest gravity: x and y are where the frame's corner goes. Source 2, a pager.
    X.message(w.id, "_NET_MOVERESIZE_WINDOW", 1 | (0xF << 8) | (2 << 12), x, y, max(1, cw), max(1, ch))


def near(a, b, d=12):
    return all(abs(a[i] - b[i]) < d for i in range(4))


def fresh(w):
    n = read_win(w.id, X.first(X.root, "_NET_CURRENT_DESKTOP"))
    if n is not None:
        n.app = w.app
    return n


def placed(w, all_screens, more=None):
    n = fresh(w) or w
    o = win_json(n, all_screens)
    if more:
        o.update(more)
    return {"window": o}


def place_window(req):
    if X is None:
        raise Exception("windows can't be placed here")
    name, to = req.get("name") or "", str(req.get("to") or "")
    skip = set(int(p) for p in (req.get("skip") or []) if isinstance(p, (int, float)))
    if to == "show_desktop":
        hid = set()
        for w in windows(False):
            if w.min or w.hidden or w.pid in skip:
                continue
            X.iconify(w.id)
            hid.add(w.pid)
        return {"hid": len(hid)}
    all_wins = windows(True)
    found = None
    if name:
        found = pick_window(name, all_wins)
    else:
        for w in all_wins:
            if not w.min and not w.hidden and not w.owner and w.pid not in skip:
                found = w
                break
    if found is None:
        names = []
        for w in all_wins[:12]:
            names.append(w.app.name if not w.title or w.title == w.app.name else "%s (%s)" % (w.app.name, clip(w.title, 40)))
        raise Exception(("there is no window in front" if not name else 'no open window matches "%s"' % name) +
                        ". Open windows: " + (", ".join(names) if names else "none"))
    all_screens = screens()
    if to == "minimize":
        X.iconify(found.id)
        for _ in range(40):
            n = fresh(found)
            if n is None or n.min:
                break
            time.sleep(0.04)
        n = fresh(found)
        if n is not None and not n.min:
            raise Exception("%s would not minimise that window" % found.app.name)
        return placed(found, all_screens)
    if to == "hide":
        for w in all_wins:
            if w.pid == found.pid and not w.min:
                X.iconify(w.id)
        time.sleep(0.1)
        return placed(found, all_screens, {"hidden": True})
    if to not in ("front", "fullscreen", "fill", "next_display") and to not in PLACES and to not in MOVES:
        raise Exception('"%s" is not a place for a window' % to)
    activate(found)
    if to == "front":
        return placed(found, all_screens)
    # Maximised, not the full screen of a video: every app has it and nothing is hidden.
    if to in ("fullscreen", "fill"):
        if found.full:
            set_state(found, False, "FULLSCREEN")
        set_state(found, True, "MAXIMIZED_VERT", "MAXIMIZED_HORZ")
        for _ in range(20):
            n = fresh(found)
            if n is not None and n.maxed:
                break
            time.sleep(0.03)
        return placed(found, all_screens)
    if found.maxed or found.full:
        set_state(found, False, "MAXIMIZED_VERT", "MAXIMIZED_HORZ")
        if found.full:
            set_state(found, False, "FULLSCREEN")
        time.sleep(0.15)
        found = fresh(found) or found
    was = list(found.r)
    here = holding(was, all_screens)
    if here is None:
        raise Exception("this machine reports no displays")
    if to == "next_display":
        if len(all_screens) < 2:
            raise Exception("there is only one display")
        a, b = here.work, all_screens[(all_screens.index(here) + 1) % len(all_screens)].work
        nw, nh = min(b[2], int(float(was[2]) / a[2] * b[2])), min(b[3], int(float(was[3]) / a[3] * b[3]))
        nx, ny = b[0] + int(float(was[0] - a[0]) / a[2] * b[2]), b[1] + int(float(was[1] - a[1]) / a[3] * b[3])
        nx, ny = max(b[0], min(nx, b[0] + b[2] - nw)), max(b[1], min(ny, b[1] + b[3] - nh))
        want = [nx, ny, nw, nh]
    else:
        want = target(to, was, here.work)
    set_frame(found, want)
    exact, now = False, was
    for i in range(15):
        time.sleep(0.04)
        n = fresh(found)
        if n is None:
            break
        now = n.r
        if near(now, want):
            exact = True
            break
        if i == 6:
            set_frame(n, want)  # some window managers settle the frame only after a first move
    if not exact and near(now, was, 2):
        raise Exception("%s does not let that window be moved or resized" % found.app.name)
    return placed(found, all_screens, None if exact else {"limited": True})


def aside(req):
    """If one of `pids` (Privateer itself) is in front, put the window the person was in before back in front."""
    pids = set(int(p) for p in (req.get("pids") or []) if isinstance(p, (int, float)))
    if X is None:
        return {"aside": False}
    all_wins = windows(True)
    front = front_window(all_wins)
    if front is None or front.pid not in pids:
        return {"aside": True}
    for w in all_wins:
        if w.min or w.hidden or w.owner or w.pid in pids:
            continue
        activate(w)
        f = front_window()
        return {"aside": f is not None and f.pid not in pids}
    return {"aside": False}


def windows_json(_req):
    all_screens = screens()
    return {"windows": [win_json(w, all_screens) for w in windows(True)[:40]]}


# --- Opening things ----------------------------------------------------------------------


def spawn(cmd, extra_env=None):
    """Started apart from this helper: none of its pipes, its own session, so a browser that
    outlives us can't hold the protocol open."""
    env = dict(os.environ)
    # Apps started from here show their controls to assistive tools from the start:
    # Chromium and Qt look for these at launch.
    env.setdefault("ACCESSIBILITY_ENABLED", "1")
    env.setdefault("QT_LINUX_ACCESSIBILITY_ALWAYS_ON", "1")
    env.pop("ELECTRON_RUN_AS_NODE", None)
    if extra_env:
        env.update(extra_env)
    subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True, close_fds=True, env=env)


_gio_launch = [None]


def has_gio_launch():
    if _gio_launch[0] is None:
        ok = False
        if shutil.which("gio"):
            try:
                r = subprocess.run(["gio", "help", "launch"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
                ok = r.returncode == 0
            except Exception:
                ok = False
        _gio_launch[0] = ok
    return _gio_launch[0]


FIELD_CODES = re.compile(r"%[fFuUdDnNickvm]")


CHROMIUM = re.compile(r"^(chrome|chromium(-browser)?|google-chrome(-stable|-beta|-unstable)?|microsoft-edge(-stable|-beta|-dev)?|"
                      r"brave(-browser)?(-stable)?|vivaldi(-stable)?|opera|thorium(-browser)?|helium)$")


def exec_parts(e, uri=None):
    """The launcher's command, its field codes filled in (the desktop entry spec's rules)."""
    try:
        parts = shlex.split(e.exec)
    except ValueError:
        raise Exception("%s can't be started: its launcher is broken" % e.name)
    cmd = []
    for p in parts:
        if p in ("%u", "%U", "%f", "%F"):
            if uri:
                cmd.append(uri)
            continue
        p = FIELD_CODES.sub("", p).replace("%%", "%")
        if p:
            cmd.append(p)
    if not cmd:
        raise Exception("%s can't be started: its launcher is empty" % e.name)
    return cmd


def chromium_based(cmd):
    """Chromium and the apps built on it (Chrome, Edge, Brave, VS Code, Slack...): they keep
    their controls from assistive tools unless started with a flag. A Chromium build has its
    .pak files beside the program."""
    if not cmd or cmd[0] in ("flatpak", "snap", "env"):
        return False
    if CHROMIUM.match(os.path.basename(cmd[0])):
        return True
    path = shutil.which(cmd[0])
    if not path:
        return False
    real = os.path.realpath(path)
    for d in (os.path.dirname(real), os.path.dirname(os.path.dirname(real))):
        if os.path.exists(os.path.join(d, "chrome_100_percent.pak")) or os.path.exists(os.path.join(d, "resources.pak")):
            return True
    try:
        with open(real, "rb") as fh:
            head = fh.read(4096)
        # A wrapper script (google-chrome is one) naming where the real program is.
        if head.startswith(b"#!"):
            m = re.search(rb"(/opt/[\w./-]+|/usr/lib\w*/[\w./-]+)", head)
            if m and os.path.exists(os.path.join(os.path.dirname(m.group(1).decode()), "chrome_100_percent.pak")):
                return True
    except Exception:
        pass
    return False


def launch_entry(e, uri=None):
    cmd = exec_parts(e, uri) if not e.terminal else None
    if cmd and chromium_based(cmd):
        # Started here so its controls can be read. An instance already running keeps its
        # own flags: the page is handed to it, nothing else changes.
        return spawn([cmd[0], "--force-renderer-accessibility"] + cmd[1:])
    if has_gio_launch():
        return spawn(["gio", "launch", e.path] + ([uri] if uri else []))
    if shutil.which("gtk-launch") and not uri:
        return spawn(["gtk-launch", e.id[:-8]])
    spawn(cmd or exec_parts(e, uri))


def before_now():
    """What is in front now, to know when something else is: the window, and its title."""
    a = active_id()
    return (a, X.text(a) if X is not None and a else "")


def wait_front(before, seconds, browser=False):
    """Until something else is in front, or the window in front shows something else (a
    page opened in the browser that was already in front is a new title, not a new window)."""
    if X is None:
        time.sleep(min(seconds, 1.5))
        return
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        a = active_id()
        if a and (a != before[0] or X.text(a) != before[1]):
            all_wins = windows(True)
            w = main_of(a, all_wins)
            if w is not None and (not browser or is_browser(w.app)):
                time.sleep(0.2)
                return
        time.sleep(0.05)


def opened():
    f = frontmost()
    if not f:
        return {}
    return {"app": {"pid": f["frontmostPid"], "bundleId": f["frontmostBundleId"], "name": f["frontmostName"]}}


def front_browser(all_wins=None):
    all_wins = all_wins if all_wins is not None else windows(True)
    f = front_window(all_wins)
    if f is not None and is_browser(f.app):
        return f
    for w in all_wins:
        if not w.owner and is_browser(w.app):
            return w
    return None


def default_browser_entry():
    eid = None
    if shutil.which("xdg-settings"):
        try:
            r = subprocess.run(["xdg-settings", "get", "default-web-browser"], stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, timeout=4)
            eid = r.stdout.decode("utf-8", "replace").strip()
        except Exception:
            eid = None
    if eid:
        for e in entries():
            if e.id == eid:
                return e
    for e in entries():
        if not e.hidden and BROWSERS.match(exec_name(e) or ""):
            return e
    return None


def open_url(url):
    try:
        u = urlsplit(url)
    except ValueError:
        u = None
    if u is None or u.scheme not in ("http", "https") or not u.hostname:
        raise Exception("only http and https addresses can be opened")
    before = before_now()
    f = front_window()
    # A browser starting from cold takes seconds to show its first window.
    cold = front_browser() is None
    # Someone working in one browser does not want the page in another.
    if f is not None and is_browser(f.app) and f.app.entry is not None:
        launch_entry(f.app.entry, url)
    elif shutil.which("xdg-open"):
        spawn(["xdg-open", url])
    else:
        e = default_browser_entry()
        if e is None:
            raise Exception("no browser was found on this computer")
        launch_entry(e, url)
    # Under the 20 s the agent waits for an answer.
    wait_front(before, 15 if cold else 5, True)
    return opened()


def open_browser():
    b = front_browser()
    if b is not None:
        activate(b)
        return opened()
    e = default_browser_entry()
    if e is None:
        raise Exception("no browser was found on this computer")
    before = before_now()
    launch_entry(e)
    wait_front(before, 15, True)
    return opened()


# What opening RUNS rather than shows. Folders and documents only: "open this file" must
# never quietly mean "run this program".
RUNS = set(x.strip() for x in """
.desktop .sh .bash .zsh .fish .ksh .csh .run .bin .appimage .py .pyw .pyz .pl .rb .php .lua .tcl .jar .jnlp .deb .rpm
.snap .flatpak .flatpakref .flatpakrepo .apk .exe .msi .bat .cmd .com .ps1 .vbs .js .mjs .cjs .wsf .service .timer
.socket .so .ko .elf .out .x86_64 .command .tool .scpt .applescript .reg .lnk .url .desktop.in
""".split())
SHOWN = re.compile(r"^(image|audio|video|font)/|^text/(plain|markdown|csv|html|xml|x-log)$|^application/(pdf|epub|json|xml|"
                   r"vnd\.|msword|rtf|zip|x-tar|gzip|x-7z)")


def content_type(path):
    try:
        import gi
        gi.require_version("Gio", "2.0")
        from gi.repository import Gio
        with open(path, "rb") as fh:
            head = fh.read(4096)
        t, _uncertain = Gio.content_type_guess(path, head)
        return Gio.content_type_get_mime_type(t) or t or ""
    except Exception:
        return ""


def open_path(path):
    p = str(path or "").strip()
    home = os.path.expanduser("~")
    if p == "~":
        p = home
    elif p.startswith("~/"):
        p = os.path.join(home, p[2:])
    # A network place is a connection to another machine, and opening one can offer this
    # person's sign-in to it.
    if p.startswith("//") or re.match(r"^[a-z][a-z0-9+.-]*://", p, re.I):
        raise Exception("only folders and documents on this computer can be opened, not network places")
    if not p.startswith("/"):
        raise Exception("give the whole path, from / or ~")
    full = os.path.realpath(p)
    if re.match(r"^/run/user/\d+/gvfs/", full) or full.startswith("/net/"):
        raise Exception("only folders and documents on this computer can be opened, not network places")
    if os.path.isdir(full):
        pass
    elif os.path.isfile(full):
        low = full.lower()
        if any(low.endswith(x) for x in RUNS):
            raise Exception("only folders and documents can be opened this way, not something that could run")
        if os.access(full, os.X_OK) and not SHOWN.search(content_type(full)):
            raise Exception("only folders and documents can be opened this way, not something that could run")
    else:
        raise Exception("there is nothing at " + full)
    before = before_now()
    if shutil.which("gio"):
        spawn(["gio", "open", full])
    elif shutil.which("xdg-open"):
        spawn(["xdg-open", full])
    else:
        raise Exception("nothing on this computer opens files (no gio or xdg-open)")
    wait_front(before, 5)
    return opened()


def open_app(name):
    raw = re.sub(r"\.desktop$", "", str(name or "").strip(), flags=re.I)
    want = words(raw)
    if not want:
        raise Exception("name an app to open")
    joined = "".join(want)
    # Already running: brought to the front.
    for w in windows(False):
        if "".join(words(w.app.name)) == joined or fold(w.app.process) == joined or fold(w.cls) == joined:
            activate(w)
            return opened()
    shown = [e for e in entries() if not e.hidden]
    pick = None
    for e in shown:
        if any("".join(words(n)) == joined for n in e.names) or fold(exec_name(e)) == joined or fold(e.id[:-8]) == joined:
            pick = e
            break
    if pick is None:
        near = []
        for e in shown:
            ws = set()
            for n in e.names:
                ws.update(words(n))
            if fold(e.name).startswith("uninstall"):
                continue
            if subset(want, ws):
                near.append(e)
        names = []
        for e in near:
            if e.name not in names:
                names.append(e.name)
        if len(names) == 1:
            pick = near[0]
        elif len(names) > 1:
            raise Exception('more than one app matches "%s": %s' % (name, ", ".join('"%s"' % n for n in names[:8])))
    if pick is None:
        raise Exception('no app called "%s" was found on this computer' % name)
    before = before_now()
    launch_entry(pick)
    wait_front(before, 15)
    return opened()


def open_op(req):
    if req.get("url"):
        return open_url(str(req["url"]))
    if req.get("browser"):
        return open_browser()
    if req.get("path"):
        return open_path(req["path"])
    if req.get("app"):
        return open_app(req["app"])
    raise Exception("nothing to open")


# --- AT-SPI ------------------------------------------------------------------------------

Atspi = None
try:
    import gi
    gi.require_version("Atspi", "2.0")
    from gi.repository import Atspi as _Atspi
    _Atspi.init()
    # A frozen app answers nothing; each question gives up after a second rather than the
    # library's default, which is long enough to look like a hang.
    try:
        _Atspi.set_timeout(1000, 3000)
    except Exception:
        pass
    Atspi = _Atspi
except Exception as e:  # noqa: BLE001
    note("reading the screen is unavailable here (no AT-SPI for Python: python3-gi and gir1.2-atspi-2.0): %s" % e)


def turn_on_assistive_tools():
    """Apps show their controls to assistive tools only when told one is listening. This is
    the switch a screen reader flips; apps started afterwards are readable from the start."""
    try:
        from gi.repository import Gio, GLib
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        got = bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", "Get",
                            GLib.Variant("(ss)", ("org.a11y.Status", "IsEnabled")), GLib.VariantType("(v)"),
                            Gio.DBusCallFlags.NONE, 2000, None)
        if got.unpack()[0]:
            return
        bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", "Set",
                      GLib.Variant("(ssv)", ("org.a11y.Status", "IsEnabled", GLib.Variant("b", True))),
                      None, Gio.DBusCallFlags.NONE, 2000, None)
        note("assistive tools turned on, so apps show their controls")
    except Exception as e:  # noqa: BLE001
        note("could not turn assistive tools on: %s" % e)


_role_names = {}


def rname(acc):
    r = acc.get_role()
    key = int(r)
    n = _role_names.get(key)
    if n is None:
        try:
            n = Atspi.role_get_name(r) or ""
        except Exception:
            n = ""
        n = n.replace("-", " ").lower()
        _role_names[key] = n
    return n


_S = {}


def S(name):
    v = _S.get(name)
    if v is None:
        st = getattr(Atspi.StateType, name, None)
        v = _S[name] = int(st) if st is not None else -1
    return v


def states(acc):
    try:
        return set(int(s) for s in acc.get_state_set().get_states())
    except Exception:
        return set()


def name_of(acc):
    try:
        return acc.get_name() or ""
    except Exception:
        return ""


def description_of(acc):
    try:
        return acc.get_description() or ""
    except Exception:
        return ""


def kids(acc, most=1500):
    try:
        n = acc.get_child_count()
    except Exception:
        return []
    out = []
    for i in range(min(n, most)):
        try:
            k = acc.get_child_at_index(i)
        except Exception as e:  # noqa: BLE001
            if DEBUG:
                note("child %d of a %s: %s" % (i, rname(acc), e))
            k = None
        if k is not None:
            out.append(k)
    return out


def parent_of(acc):
    try:
        return acc.get_parent()
    except Exception:
        return None


def extents(acc, relative=False):
    try:
        e = Atspi.Component.get_extents(acc, Atspi.CoordType.PARENT if relative else Atspi.CoordType.SCREEN)
    except Exception:
        return None
    if e is None or e.width <= 0 or e.height <= 0 or e.width > 30000 or e.height > 30000:
        return None
    if e.x <= -30000 or e.y <= -30000:
        return None
    return [e.x, e.y, e.width, e.height]


def text_of(acc, most=200000):
    try:
        n = Atspi.Text.get_character_count(acc)
        if n <= 0:
            return ""
        return Atspi.Text.get_text(acc, 0, min(n, most)) or ""
    except Exception:
        return None


def value_of(acc):
    try:
        return Atspi.Value.get_current_value(acc)
    except Exception:
        return None


def link_uri(acc):
    try:
        h = acc.get_hyperlink()
        return h.get_uri(0) if h is not None else None
    except Exception:
        return None


def doc_url(acc):
    try:
        attrs = Atspi.Document.get_document_attributes(acc) or {}
    except Exception:
        attrs = {}
    for k in ("DocURL", "URI", "URL", "docurl"):
        if attrs.get(k):
            return attrs[k]
    try:
        return Atspi.Document.get_document_attribute_value(acc, "DocURL") or None
    except Exception:
        return None


def pid_of(acc):
    try:
        return acc.get_process_id()
    except Exception:
        return 0


def atspi_apps():
    try:
        desk = Atspi.get_desktop(0)
    except Exception:
        return []
    return kids(desk, 300)


def toplevels_of(pid, title=None):
    """The app's top-level windows as AT-SPI sees them. By pid, else (an app in a sandbox,
    whose pid is another namespace's) by a window title."""
    apps = atspi_apps()
    out = []
    for a in apps:
        if pid and pid_of(a) == pid:
            out.extend(kids(a, 200))
    if not out and title:
        ft = fold(title)
        for a in apps:
            for k in kids(a, 200):
                if fold(name_of(k)) == ft:
                    out.extend(kids(a, 200))
                    break
            if out:
                break
    return out


def frame_for(w, tops=None):
    """The AT-SPI window that is this X window: the same title, else the active one, else
    the one in the same place."""
    tops = tops if tops is not None else toplevels_of(w.pid, w.title)
    if not tops:
        return None
    ft = fold(w.title)
    for t in tops:
        if ft and fold(name_of(t)) == ft:
            return t
    active = [t for t in tops if S("ACTIVE") in states(t)]
    if len(active) == 1 and w.id == active_id():
        return active[0]
    best, most = None, 0
    for t in tops:
        r = extents(t)
        n = shared(r, w.r) if r else 0
        if n > most:
            best, most = t, n
    if best is not None:
        return best
    showing = [t for t in tops if S("SHOWING") in states(t)]
    return showing[0] if len(showing) == 1 else None


def parent_relative(frame):
    """GTK 4 places each element within its parent and knows nothing of the screen (it was
    made for Wayland, where no app does). Its boxes are added up from the window down."""
    try:
        # Asked of the app: a window doesn't say.
        app = frame.get_application() or frame
        name = (app.get_toolkit_name() or "").lower()
        version = app.get_toolkit_version() or ""
    except Exception:
        return False
    return name.startswith("gtk") and version.split(".")[0] == "4"


def origin_of(w):
    """Where a parent-relative window's (0, 0) is: the top left of what is seen of it."""
    return (w.r[0], w.r[1])


# --- Roles -------------------------------------------------------------------------------

DIALOGS = ("dialog", "alert", "file chooser", "color chooser", "font chooser")
LEAVES = set(("entry", "password text", "push button", "toggle button", "check box", "radio button", "link", "slider",
              "spin button", "page tab", "image", "label", "static", "separator", "progress bar", "scroll bar", "icon",
              "terminal", "text", "combo box", "button", "status bar", "tool tip"))
TEXT_ROLES = set(("label", "static", "caption", "heading", "paragraph", "text", "list item", "table cell", "description term",
                  "description value", "block quote", "section", "article", "status bar", "notification", "alert", "comment"))


def role_of(role, st, r, in_page, browser, up_role=None):
    """The role the model sees: the macOS names without "AX". None for what is not a control."""
    if role in ("push button", "toggle button", "button"):
        return "MenuButton" if S("HAS_POPUP") in st and not in_page else "Button"
    if role == "push button menu":
        return "MenuButton"
    if role == "link":
        return "Link"
    if role in ("entry", "password text"):
        if S("MULTI_LINE") in st or (in_page and r is not None and r[3] >= 44 and role == "entry" and S("SINGLE_LINE") not in st):
            return "TextArea"
        return "TextField"
    if role == "terminal":
        return "TextArea"
    if role in ("text", "document text", "document frame") and not in_page and not browser and S("EDITABLE") in st:
        return "TextArea"
    if in_page and S("EDITABLE") in st and S("FOCUSABLE") in st and role in ("section", "paragraph", "document web", "panel"):
        return "TextArea"
    if role == "combo box":
        return "ComboBox"
    if role == "check box":
        return "CheckBox"
    if role == "radio button":
        return "RadioButton"
    if role in ("menu item", "check menu item", "radio menu item", "tearoff menu item"):
        return "MenuBarItem" if up_role == "menu bar" else "MenuItem"
    if role == "menu" and up_role == "menu bar":
        return "MenuBarItem"
    if role == "page tab":
        return "Tab"
    if role == "slider":
        return "Slider"
    if role == "spin button":
        return "Incrementor"
    if role == "list item":
        return "ListItem" if not in_page or S("FOCUSABLE") in st else None
    if role == "tree item":
        return "TreeItem" if not in_page or S("FOCUSABLE") in st else None
    if role in ("table cell", "tree table cell") and not in_page:
        return "Cell"
    if role == "table row" and not in_page:
        return "Row"
    if role == "icon" and not in_page:
        return "ListItem"
    return None


PLAIN = {"document web": "WebArea", "document frame": "Group", "document text": "Group", "panel": "Group",
         "filler": "Group", "section": "Group", "frame": "Window", "label": "StaticText", "static": "StaticText",
         "image": "Image", "heading": "Heading", "paragraph": "StaticText", "text": "StaticText"}


def plain_role(role):
    if role in PLAIN:
        return PLAIN[role]
    return "".join(p.capitalize() for p in role.split()) or "Unknown"


def is_entry(role):
    return role in ("entry", "password text", "combo box", "text", "document text", "terminal", "spin button")


class Node(object):
    """What is read of one element, once."""
    __slots__ = ("acc", "role", "st", "r", "name", "_desc")

    def __init__(self, acc, role, st, r):
        self.acc, self.role, self.st, self.r = acc, role, st, r
        self.name = None
        self._desc = None

    def nm(self):
        if self.name is None:
            self.name = name_of(self.acc)
        return self.name

    def desc(self):
        if self._desc is None:
            self._desc = description_of(self.acc)
        return self._desc


def label_of(n):
    s = clip(n.nm(), 80)
    if s:
        return s
    pwd = n.role == "password text"
    if not is_entry(n.role) and not pwd and n.role in ("link", "push button", "toggle button", "button", "menu item",
                                                       "page tab", "list item", "tree item", "table cell", "check box",
                                                       "radio button", "icon"):
        t = text_of(n.acc, 400)
        s = clip((t or "").replace("\ufffc", " "), 80)
        if s:
            return s
    s = clip(n.desc(), 80)
    if s:
        return s
    if n.role in ("push button", "toggle button", "button", "link", "list item", "table cell"):
        for k in kids(n.acc, 4):
            s = clip(name_of(k), 80)
            if s:
                return s
    return None


def value_text(n):
    """What a field holds or a control is set to. Never a password's. A long field is read by
    its end: in a terminal or a chat that is the news."""
    if n.role == "password text":
        return None
    st, role = n.st, n.role
    if is_entry(role) and role != "spin button":
        t = text_of(n.acc)
        if t is None:
            return None
        t = t.replace("\ufffc", "").strip()
        return t[-1500:] if len(t) > 1500 else t
    if role in ("check box", "toggle button", "check menu item"):
        if S("INDETERMINATE") in st:
            return "mixed"
        return "on" if (S("CHECKED") in st or S("PRESSED") in st) else "off"
    if role in ("radio button", "page tab", "radio menu item"):
        return "on" if (S("CHECKED") in st or S("SELECTED") in st) else "off"
    if role in ("slider", "spin button", "progress bar", "scroll bar"):
        v = value_of(n.acc)
        if v is None:
            return None
        return ("%d" % v) if float(v).is_integer() else ("%g" % v)
    return None


def short_url(s, limit):
    if not s:
        return None
    s = s.strip()
    try:
        u = urlsplit(s)
    except ValueError:
        return None
    scheme = (u.scheme or "").lower()
    if not scheme:
        return None
    if scheme in ("http", "https", "file"):
        out = scheme + "://" + (u.netloc or "") + (u.path or "")
        if u.query:
            out += "?" + u.query if len(u.query) <= 80 else "?\u2026"
        if u.fragment and len(u.fragment) <= 60:
            out += "#" + u.fragment
    elif scheme in ("about", "chrome", "edge", "brave", "moz-extension", "view-source"):
        out = s
    else:
        return scheme + ":"
    return out[:limit] + "\u2026" if len(out) > limit else out


def tab_title(t):
    plain = re.sub(r" - [^-]{3,40} - [\d.,]+\s?[KMG]B$", "", t or "")
    return clip(plain, 60) or ""


# --- The controls of the window in front -------------------------------------------------


class Visit(object):
    __slots__ = ("acc", "clip", "in_page", "in_control", "in_dialog", "up_role", "root", "origin")

    def __init__(self, acc, clip_r, in_page, in_control, in_dialog, up_role=None, root=False, origin=None):
        self.acc, self.clip, self.in_page, self.in_control, self.in_dialog = acc, clip_r, in_page, in_control, in_dialog
        self.up_role, self.root, self.origin = up_role, root, origin


class Reading(object):
    def __init__(self, d, browser, texts, deadline, relative):
        self.d, self.browser, self.texts, self.deadline, self.relative = d, browser, texts, deadline, relative
        self.out, self.words, self.tabs, self.pages = [], [], [], []
        self.word_count = 0
        self.dialog = None
        self.late = False


def box_of(g, acc, origin):
    """An element's box on the screen, and where its children's boxes are counted from."""
    if not g.relative:
        return extents(acc), origin
    rel = extents(acc, True)
    if rel is None or origin is None:
        return None, origin
    r = [origin[0] + rel[0], origin[1] + rel[1], rel[2], rel[3]]
    return r, (r[0], r[1])


def take(g, v):
    """List one element and return what to look at inside it."""
    if time.monotonic() > g.deadline:
        g.late = True
        return []
    acc = v.acc
    try:
        role = rname(acc)
    except Exception:
        return []
    if role in ("scroll bar", "tool tip", "redundant object"):
        return []
    st = states(acc)
    if not v.root and S("SHOWING") not in st:
        return []
    if v.root and g.relative:
        # A window, counted from where X has it: its own box is the window's.
        er = extents(acc, True)
        r = [v.origin[0], v.origin[1], er[2], er[3]] if er else None
        inner = v.origin
    else:
        r, inner = box_of(g, acc, v.origin)
    in_control, in_dialog = v.in_control, v.in_dialog
    if r is not None:
        if shared(r, v.clip) == 0 or r[2] < 2 or r[3] < 2:
            return []
    n = Node(acc, role, st, r)
    if g.browser and not v.in_page:
        if role == "document web":
            pv = Visit(acc, v.clip, False, False, v.in_dialog, v.up_role, False, (r[0], r[1]) if (g.relative and r) else v.origin)
            g.pages.append((pv, n))
            return []
        if role == "page tab":
            tab = {"title": tab_title(n.nm())}
            if S("SELECTED") in st:
                tab["active"] = True
            if r is not None:
                tab.update(box(g.d, r))
            g.tabs.append(tab)
            return []
    if not v.root and role in DIALOGS:
        in_dialog = True
        if g.dialog is None:
            g.dialog = clip(n.nm(), 80) or ""
    ctl = None
    if r is not None:
        seen = cut(r, v.clip)
        ctl = role_of(role, st, r, v.in_page, g.browser, v.up_role)
        if ctl is not None:
            item = box(g.d, seen)
            item["role"] = ctl
            label = label_of(n)
            if label:
                item["label"] = label
                in_control = True
            if role == "password text":
                item["secure"] = True
            if S("ENABLED") not in st and S("SENSITIVE") not in st:
                item["disabled"] = True
            if S("FOCUSED") in st:
                item["focused"] = True
            if in_dialog:
                item["dialog"] = True
            if role == "link" and g.browser:
                u = short_url(link_uri(acc), 160)
                if u:
                    item["url"] = u
            if g.texts:
                val = value_text(n)
                if val and val != label:
                    item["value"] = val
            g.out.append(item)
        elif g.texts and not in_control and (v.in_page or in_dialog or not g.browser) and role in TEXT_ROLES:
            t = n.nm() if role in ("label", "static", "caption", "status bar", "notification") else None
            if not t:
                own = text_of(acc, 4000)
                t = (own or "").replace("\ufffc", " ")
            t = clip(t, 600)
            if t and g.word_count < 12000:
                w = box(g.d, seen)
                w["text"] = t
                g.words.append(w)
                g.word_count += len(t)
                # What is inside says the same words again, unless it is a control.
                in_control = role in ("label", "static", "caption", "status bar", "heading")
    # In a page a label holds its field ("<label>Name <input></label>").
    if (role in LEAVES and not (v.in_page and role in ("label", "static", "text"))) or (role == "combo box" and v.in_page):
        return []
    c = v.clip
    if r is not None and role in ("document web", "document frame", "list", "list box", "tree", "tree table", "table",
                                  "scroll pane", "viewport", "layered pane", "panel", "page tab list", "tool bar"):
        c = cut(r, v.clip)
    return [Visit(k, c, v.in_page, in_control, in_dialog, role, False, inner) for k in kids(acc)]


CHROME_CONTROLS = 30
primed = set()


def rank(e):
    if e.get("dialog") or e.get("focused"):
        return 0
    if e["role"] in ("TextField", "TextArea", "ComboBox"):
        return 0
    if "label" not in e:
        return 3
    return 2 if e["role"] == "Link" else 1


def dump(acc, depth, most):
    """Diagnostics: a window's first levels, when nothing could be read from it."""
    try:
        note("%s%s %r states %s box %s, %d children" % ("  " * depth, rname(acc), name_of(acc)[:40], sorted(states(acc)),
                                                        extents(acc), acc.get_child_count()))
    except Exception as e:  # noqa: BLE001
        note("%s(%s)" % ("  " * depth, e))
        return
    if depth < most:
        for k in kids(acc, 6):
            dump(k, depth + 1, most)


def elements(req):
    if Atspi is None or X is None:
        raise Exception("controls can't be listed here")
    all_screens = screens()
    d = pick_screen(all_screens, req.get("display"))
    if d is None:
        raise Exception("no such display")
    most = max(1, min(400, int(req.get("max") or 60)))
    budget = int(req.get("budgetMs") or 400)
    texts = bool(req.get("texts"))
    pid = int(req.get("pid") or 0)
    all_wins = windows(True)
    if pid:
        main = next((w for w in all_wins if w.pid == pid and not w.owner and not w.min), None)
    else:
        main = front_window(all_wins)
    if main is None:
        return {"elements": []}
    browser = is_browser(main.app)
    limit = (max(2500, min(5000, budget * 6)) if browser else max(3500, min(5000, budget * 8))) / 1000.0
    started = time.monotonic()
    tops = toplevels_of(main.pid, main.title)
    frame = frame_for(main, tops)
    if browser and frame is not None and main.pid not in primed:
        # A browser builds a page's tree the first time something asks for it.
        primed.add(main.pid)
        for _ in range(8):
            docs = find(frame, lambda a, role: role == "document web", time.monotonic() + 1.0, (), True, 4)
            try:
                if docs and docs[0].get_child_count() > 0:
                    break
            except Exception:
                pass
            time.sleep(0.25)
    relative = frame is not None and parent_relative(frame)
    g = Reading(d, browser, texts, started + limit, relative)
    queue = []
    # What the last click opened first, then the window itself, breadth first, as a person scans it.
    for dw in above(main, all_wins):
        df = frame_for(dw, tops)
        if df is None:
            continue
        if g.dialog is None:
            g.dialog = clip(dw.title, 80) or ""
        queue.append(Visit(df, dw.r, False, False, True, None, True, origin_of(dw)))
    for t in tops:
        # An open menu is a window of its own in GTK.
        if t is frame or frame is None:
            continue
        try:
            role = rname(t)
        except Exception:
            continue
        if role in ("window", "menu", "popup menu") and S("SHOWING") in states(t) and not relative:
            tr = extents(t)
            if tr is not None:
                queue.append(Visit(t, tr, False, False, False, None, True))
    if frame is not None:
        queue.append(Visit(frame, main.r, False, False, False, None, True, origin_of(main)))
        if DEBUG:
            try:
                note("frame of %s: %r %r, %d children, toolkit %s %s, states %s" % (
                    main.cls, rname(frame), name_of(frame), frame.get_child_count(), frame.get_toolkit_name(),
                    frame.get_toolkit_version(), sorted(states(frame))))
            except Exception as e:  # noqa: BLE001
                note("frame of %s: %s" % (main.cls, e))
    else:
        note("%s shows nothing to assistive tools (started before they were turned on?)" % (main.app.name or main.cls))
    truncated = frame is None
    head = 0
    while head < len(queue):
        if not browser and len(g.out) >= most:
            truncated = True
            break
        had = len(g.out)
        queue.extend(take(g, queue[head]))
        head += 1
        # Enough of the browser's own controls: from here only the page and the tabs matter.
        if browser and had >= CHROME_CONTROLS and len(g.out) > had:
            del g.out[had:]
    result = {}
    if browser:
        chrome = g.out
        for e in chrome:
            if not e.get("dialog"):
                e["bar"] = True
        g.out = []
        g.pages.sort(key=lambda p: -shared(p[1].r, p[0].clip))
        for (pv, pn) in g.pages[:1]:
            stack = list(reversed(take(g, Visit(pn.acc, pv.clip, True, False, pv.in_dialog, None, True, pv.origin))))
            while stack:
                if len(g.out) >= most * 3:
                    truncated = True
                    break
                vv = stack.pop()
                stack.extend(reversed(take(g, vv)))
        if len(g.out) > most:
            truncated = True
            order = sorted(range(len(g.out)), key=lambda i: (rank(g.out[i]), i))
            keep = set(order[:most])
            g.out = [e for i, e in enumerate(g.out) if i in keep]
        state = {"tabs": g.tabs[:40]}
        if len(g.tabs) > 40:
            state["moreTabs"] = len(g.tabs) - 40
        if g.pages:
            page = g.pages[0][1]
            u = short_url(doc_url(page.acc), 300)
            if u:
                state["url"] = u
            t = clip(page.nm(), 120)
            if t:
                state["title"] = t
            if S("BUSY") in page.st:
                state["loading"] = True
        result["browser"] = state
        g.out = chrome + g.out
    if g.late:
        truncated = True
    result["elements"] = g.out
    result["app"] = app_json(main.app)
    if texts:
        result["texts"] = g.words
    others, seen_apps = [], set()
    for w in windows(False):
        if len(others) >= 15:
            break
        if w.pid == main.pid or w.app.name in seen_apps:
            continue
        seen_apps.add(w.app.name)
        others.append(w.app.name[:40])
    result["others"] = others
    title = clip(main.title, 80)
    if title:
        result["window"] = title
    at = holding(main.r, all_screens)
    if at is not None:
        result["display"] = at.id
    if g.dialog is not None:
        result["dialog"] = g.dialog
    if truncated:
        result["truncated"] = True
    if DEBUG and frame is not None and not g.out:
        dump(frame, 0, 4)
    note("read %s: %d controls in %d ms%s" % (main.cls or "window", len(g.out), (time.monotonic() - started) * 1000,
                                               ", gave up" if g.late else ""))
    return result


# --- Browsers: tabs and whole pages ------------------------------------------------------


def find(acc, pred, deadline, skip_roles=(), shown_only=False, most=200, depth=0):
    """Depth first, the elements `pred` accepts, until the deadline."""
    out = []
    stack = [(acc, 0)]
    while stack and len(out) < most:
        if time.monotonic() > deadline:
            break
        a, dep = stack.pop()
        try:
            role = rname(a)
        except Exception:
            continue
        if dep > 0 and role in skip_roles:
            continue
        if shown_only and dep > 0 and S("SHOWING") not in states(a):
            continue
        if pred(a, role):
            out.append(a)
            continue
        if dep < 60:
            stack.extend((k, dep + 1) for k in reversed(kids(a)))
    return out


class OpenTab(object):
    __slots__ = ("acc", "win", "number", "title", "active")


def browser_window(pid):
    all_wins = windows(True)
    if pid:
        for w in all_wins:
            if w.pid == pid and not w.owner:
                return w, all_wins
        raise Exception("that browser has no window open")
    b = front_browser(all_wins)
    if b is None:
        raise Exception("no browser is open")
    return b, all_wins


def open_tabs(pid):
    if Atspi is None:
        raise Exception("tabs can't be listed here")
    w, all_wins = browser_window(pid)
    wins = [x for x in all_wins if x.pid == w.pid and not x.owner][:12]
    tops = toplevels_of(w.pid, w.title)
    out = []
    for i, x in enumerate(wins):
        f = frame_for(x, tops)
        if f is None:
            continue
        found = find(f, lambda a, role: role == "page tab", time.monotonic() + 2.5, ("document web",), False, 300)
        for a in found:
            t = OpenTab()
            t.acc, t.win, t.number = a, x, i + 1
            t.title = tab_title(name_of(a))
            t.active = S("SELECTED") in states(a)
            out.append(t)
    return w, out


def tabs_op(req):
    w, all_tabs = open_tabs(int(req.get("pid") or 0))
    lst = []
    for t in all_tabs[:150]:
        o = {"title": t.title, "window": t.number}
        if t.active:
            o["active"] = True
        lst.append(o)
    return {"app": app_json(w.app), "tabs": lst}


def press(acc):
    """Choose a tab the way a person would: as its tab strip's choice, else its own action."""
    up = parent_of(acc)
    if up is not None:
        try:
            idx = acc.get_index_in_parent()
            if Atspi.Selection.select_child(up, idx):
                return True
        except Exception:
            pass
    try:
        n = Atspi.Action.get_n_actions(acc)
    except Exception:
        n = 0
    names = []
    for i in range(n):
        try:
            names.append((Atspi.Action.get_action_name(acc, i) or "").lower())
        except Exception:
            names.append("")
    for want in ("switch", "activate", "select", "click", "press", "jump"):
        if want in names:
            try:
                return bool(Atspi.Action.do_action(acc, names.index(want)))
            except Exception:
                pass
    if n:
        try:
            return bool(Atspi.Action.do_action(acc, 0))
        except Exception:
            pass
    return False


def tab_op(req):
    name = str(req.get("name") or "")
    pid = int(req.get("pid") or 0)
    w, all_tabs = open_tabs(pid)
    if not all_tabs:
        raise Exception("%s does not say what tabs it has" % w.app.name)
    want = words(name)
    if not want:
        raise Exception("name the tab")
    joined = " ".join(want)
    for test in range(4):
        hits = []
        for t in all_tabs:
            ws = words(t.title)
            j = " ".join(ws)
            ok = (j == joined if test == 0 else ws[:len(want)] == want if test == 1 else subset(want, ws) if test == 2
                  else joined in j)
            if ok:
                hits.append(t)
        titles = set(t.title for t in hits)
        # The same page open twice is not a question worth asking, different pages are.
        if len(titles) > 1:
            raise Exception("more than one tab matches: " + ", ".join('"%s"' % t.title for t in hits[:8]))
        if not hits:
            continue
        hit = next((t for t in hits if t.active), hits[0])
        if pid <= 0:
            activate(hit.win)
        if not hit.active and not press(hit.acc):
            raise Exception("that tab could not be pressed")
        for _ in range(30):
            if S("SELECTED") in states(hit.acc):
                return {"title": hit.title}
            time.sleep(0.05)
        raise Exception("the browser did not switch to that tab")
    raise Exception('no open tab matches "%s". Tabs: %s' % (name, ", ".join('"%s"' % t.title for t in all_tabs[:30])))


def page_of(w):
    """The window's page: the biggest web document showing in it."""
    tops = toplevels_of(w.pid, w.title)
    f = frame_for(w, tops)
    if f is None:
        return None
    for attempt in range(8):
        docs = find(f, lambda a, role: role == "document web", time.monotonic() + 2.5, (), True, 20)
        best, most = None, -1
        for dd in docs:
            r = extents(dd)
            n = shared(r, w.r) if r else 0
            if n > most:
                best, most = dd, n
        if best is not None:
            try:
                if best.get_child_count() > 0:
                    return best
            except Exception:
                pass
        if attempt == 7:
            return best
        time.sleep(0.25)
    return None


class PageText(object):
    def __init__(self, here, deadline):
        self.lines, self.line, self.size, self.limit, self.cut = [], [], 0, 200000, False
        self.here, self.deadline = here, deadline


def flush(p):
    t = re.sub(r"\s+", " ", "".join(p.line)).strip(" |")
    p.line = []
    if not t or t == "-":
        return
    p.lines.append(t)
    p.size += len(t) + 1


def address(p, href):
    s = short_url(href, 120)
    if not s:
        return ""
    try:
        u = urlsplit(href)
        if p.here is not None and u.scheme == p.here.scheme and u.netloc == p.here.netloc:
            origin = u.scheme + "://" + u.netloc
            if s.startswith(origin):
                return s[len(origin):] or "/"
    except ValueError:
        pass
    return s


def inline(acc, depth=0):
    """An element's words, what is inside it included, on one line."""
    t = text_of(acc, 4000)
    if t is None:
        return name_of(acc)
    if "\ufffc" not in t or depth > 8:
        return t.replace("\ufffc", " ")
    ks = kids(acc, 200)
    out, i = [], 0
    for ch in t:
        if ch == "\ufffc":
            if i < len(ks):
                out.append(" " + inline(ks[i], depth + 1) + " ")
            i += 1
        else:
            out.append(ch)
    return "".join(out)


BLOCKS = set(("paragraph", "section", "heading", "list", "list item", "table", "form", "article", "landmark", "block quote",
              "document web", "panel", "separator", "header", "footer", "description list", "figure", "grouping",
              "dialog", "alert", "log", "math", "definition", "content deletion", "content insertion"))


def mixed(p, acc, depth, in_cell):
    """Text with the elements inside it where they stand in it."""
    t = text_of(acc)
    ks = kids(acc)
    if not t:
        for k in ks:
            page_visit(p, k, depth + 1, in_cell)
        return
    i = 0
    run = []
    for ch in t:
        if ch == "\ufffc":
            if run:
                p.line.append("".join(run))
                run = []
            if i < len(ks):
                page_visit(p, ks[i], depth + 1, in_cell)
            i += 1
        else:
            run.append(ch)
            if ch == "\n" and not in_cell:
                p.line.append("".join(run))
                run = []
                flush(p)
    if run:
        p.line.append("".join(run))
    for k in ks[i:]:
        page_visit(p, k, depth + 1, in_cell)


def page_visit(p, acc, depth, in_cell):
    if p.cut:
        return
    if p.size > p.limit or depth > 150 or time.monotonic() > p.deadline:
        p.cut = True
        return
    try:
        role = rname(acc)
    except Exception:
        return
    if role == "heading":
        flush(p)
        p.line.append("## " + (inline(acc) or name_of(acc)))
        flush(p)
        return
    if role == "link":
        label = clip(name_of(acc), 200) or clip(inline(acc), 200)
        if not label:
            mixed(p, acc, depth, in_cell)
            return
        a = address(p, link_uri(acc))
        p.line.append("[%s](%s)" % (label, a) if a else label)
        return
    if role == "image":
        alt = clip(name_of(acc), 120)
        if alt:
            p.line.append(" (image: %s) " % alt)
        return
    st = None
    if role == "list item":
        st = states(acc)
        if S("FOCUSABLE") not in st:
            flush(p)
            p.line.append("- ")
            mixed(p, acc, depth, True)
            item = "".join(p.line)
            # The list's own mark comes as text: "- \u2022 First point" reads "- First point".
            m = re.match(r"^- \s*(?:[\u2022\u25E6\u25AA\u25AB\u25CF\u25CB\u25A0\u25A1\u2023\u2043\u2219\u00B7]\s*|[*\u2013\u2014-]\s+)", item)
            if m:
                p.line = ["- ", item[m.end():]]
            flush(p)
            return
    if role in ("table", "tree table"):
        flush(p)
        for row in kids(acc):
            flush(p)
            cells = kids(row)
            if not cells:
                page_visit(p, row, depth + 1, True)
            for i, cell in enumerate(cells):
                if i:
                    p.line.append(" | ")
                page_visit(p, cell, depth + 2, True)
            flush(p)
        return
    if role in ("entry", "password text", "push button", "toggle button", "check box", "radio button", "combo box",
                "slider", "spin button", "menu item", "page tab") or (role in ("list item", "tree item") and st is not None):
        st = st if st is not None else states(acc)
        ctl = role_of(role, st, None, True, True)
        if ctl:
            n = Node(acc, role, st, None)
            label = label_of(n)
            value = value_text(n)
            bit = " {" + ctl.lower()
            if label:
                bit += ' "%s"' % label
            if value and value != label:
                bit += ' = "%s"' % (clip(value, 300) or "")
            if S("ENABLED") not in st and S("SENSITIVE") not in st:
                bit += ", greyed out"
            p.line.append(bit + "} ")
            return
    if in_cell or role not in BLOCKS:
        p.line.append(" ")
        mixed(p, acc, depth, in_cell)
        p.line.append(" ")
        return
    flush(p)
    mixed(p, acc, depth, False)
    flush(p)


def page_op(req):
    if Atspi is None:
        raise Exception("pages can't be read here")
    w, _all = browser_window(int(req.get("pid") or 0))
    doc = page_of(w)
    if doc is None:
        raise Exception("the browser is not showing a page that can be read")
    url = doc_url(doc)
    title = name_of(doc)
    here = None
    try:
        here = urlsplit(url) if url else None
    except ValueError:
        here = None
    started = time.monotonic()
    p = PageText(here, started + 6.0)
    for k in kids(doc):
        page_visit(p, k, 0, False)
    flush(p)
    if len(p.lines) < 2:
        # A page that is all text and no structure: its text as it is.
        t = text_of(doc) or ""
        lines = [re.sub(r"\s+", " ", x).strip() for x in t.replace("\ufffc", " ").split("\n")]
        lines = [x for x in lines if x]
        if len(lines) > len(p.lines):
            p.lines = lines
    note("page of %s: %d lines in %d ms%s" % (w.cls, len(p.lines), (time.monotonic() - started) * 1000, ", cut" if p.cut else ""))
    out = {"lines": p.lines, "app": app_json(w.app)}
    su = short_url(url, 300)
    if su:
        out["url"] = su
    st = clip(title, 200)
    if st:
        out["title"] = st
    if p.cut:
        out["truncated"] = True
    return out


# --- What is under a point, or has the keyboard ------------------------------------------


def window_at(gx, gy, all_wins):
    for w in all_wins:
        if not w.min and not w.hidden and w.r[0] <= gx < w.r[0] + w.r[2] and w.r[1] <= gy < w.r[1] + w.r[3]:
            return w
    return None


def describe(acc, w, offset_unused=None):
    o = {}
    el = acc
    for _ in range(6):
        if el is None:
            break
        try:
            role = rname(el)
        except Exception:
            break
        st = states(el)
        up = parent_of(el)
        up_role = None
        try:
            up_role = rname(up) if up is not None else None
        except Exception:
            up_role = None
        ctl = role_of(role, st, None, False, False, up_role)
        if "role" not in o or ctl is not None:
            o["role"] = ctl or plain_role(role)
            label = label_of(Node(el, role, st, None))
            if label:
                o["label"] = label
            else:
                o.pop("label", None)
            if role == "password text":
                o["secure"] = True
            else:
                o.pop("secure", None)
        if ctl is not None:
            break
        el = up
    if w is not None:
        o["app"] = app_json(w.app)
        t = clip(w.title, 80)
        if t:
            o["window"] = t
    return o


def focused_in(frame, deadline):
    found = find(frame, lambda a, role: S("FOCUSED") in states(a), deadline, (), True, 1)
    return found[0] if found else None


def hit(frame, w, gx, gy, deadline):
    """The deepest showing element whose box holds the point, the last drawn first. Asked
    of the boxes, not the app: Firefox answers "what is here" with its window, and GTK 4
    can't answer it at all (its boxes are added up from the window down)."""
    relative = parent_relative(frame)

    def inside(acc, origin, depth):
        if depth > 60 or time.monotonic() > deadline:
            return None
        for k in reversed(kids(acc)):
            if S("SHOWING") not in states(k):
                continue
            if relative:
                rel = extents(k, True)
                r = [origin[0] + rel[0], origin[1] + rel[1], rel[2], rel[3]] if rel else None
            else:
                r = extents(k)
            if r is None:
                # A wrapper with no box of its own: what is inside it may still be here.
                found = inside(k, origin, depth + 1)
                if found is not None:
                    return found
                continue
            if r[0] <= gx < r[0] + r[2] and r[1] <= gy < r[1] + r[3]:
                return inside(k, (r[0], r[1]), depth + 1) or k
        return None

    return inside(frame, origin_of(w), 0)


def inspect_target(req):
    if Atspi is None or X is None:
        raise Exception("what is on screen can't be asked here")
    all_wins = windows(True)
    deadline = time.monotonic() + 2.5
    if req.get("focused"):
        a = active_id()
        w = next((x for x in all_wins if x.id == a), None) or front_window(all_wins)
        if w is None:
            return {}
        tops = toplevels_of(w.pid, w.title)
        f = frame_for(w, tops)
        main = main_of(w.id, all_wins) or w
        if f is None:
            return {"app": app_json(main.app)}
        el = focused_in(f, deadline)
        return describe(el, main) if el is not None else {"app": app_json(main.app)}
    all_screens = screens()
    d = pick_screen(all_screens, req.get("display"))
    if d is None:
        raise Exception("no such display")
    gx, gy = d.x + int(req.get("x") or 0), d.y + int(req.get("y") or 0)
    w = window_at(gx, gy, all_wins)
    if w is None:
        return {}
    tops = toplevels_of(w.pid, w.title)
    f = frame_for(w, tops)
    main = main_of(w.id, all_wins) or w
    if f is None:
        return {"app": app_json(main.app)}
    return describe(hit(f, w, gx, gy, deadline) or f, main)


def inspect_op(req):
    return {"target": inspect_target(req)}


def reveal_op(req):
    want = fold(str(req.get("name") or "").strip().rstrip("\u2026").strip())
    if not want or Atspi is None or X is None:
        return {"found": False}
    all_wins = windows(True)
    w = front_window(all_wins)
    if w is None:
        return {"found": False}
    f = frame_for(w)
    if f is None:
        return {"found": False}
    hits = find(f, lambda a, role: fold(name_of(a)) == want, time.monotonic() + 2.5, (), False, 1)
    el = hits[0] if hits else None
    for _ in range(5):
        if el is None:
            break
        try:
            if Atspi.Component.scroll_to(el, Atspi.ScrollType.ANYWHERE):
                time.sleep(0.1)
                return {"found": True}
        except Exception:
            pass
        el = parent_of(el)
    return {"found": False}


# --- Dispatch ----------------------------------------------------------------------------


def apps_op(_req):
    """What AT-SPI sees: for the check script's diagnostics."""
    out = []
    for a in atspi_apps():
        try:
            out.append({"name": name_of(a), "pid": pid_of(a), "toolkit": "%s %s" % (a.get_toolkit_name(), a.get_toolkit_version()),
                        "windows": [[rname(k), name_of(k), k.get_child_count()] for k in kids(a, 10)]})
        except Exception as e:  # noqa: BLE001
            out.append({"error": str(e)})
    return {"apps": out}


def hello(_req):
    if Atspi is not None:
        turn_on_assistive_tools()
    return {"x11": X is not None, "atspi": Atspi is not None, "open": bool(shutil.which("gio") or shutil.which("xdg-open"))}


OPS = {
    "hello": hello,
    "front": lambda req: frontmost(),
    "elements": elements,
    "inspect": inspect_op,
    "tabs": tabs_op,
    "tab": tab_op,
    "page": page_op,
    "open": open_op,
    "aside": aside,
    "windows": windows_json,
    "window": place_window,
    "reveal": reveal_op,
    "apps": apps_op,
}


def main():
    stdin = io.TextIOWrapper(sys.stdin.buffer, encoding="utf-8", errors="replace")
    out = sys.stdout
    while True:
        line = stdin.readline()
        if not line:
            return
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            out.write(json.dumps({"id": None, "ok": False, "error": "malformed request"}) + "\n")
            out.flush()
            continue
        rid = req.get("id")
        fn = OPS.get(req.get("op"))
        try:
            if fn is None:
                raise Exception('unknown op "%s"' % req.get("op"))
            res = fn(req) or {}
            res = dict(res)
            res["id"] = rid
            res["ok"] = True
        except Exception as e:  # noqa: BLE001
            res = {"id": rid, "ok": False, "error": str(e) or e.__class__.__name__}
        out.write(json.dumps(res, ensure_ascii=True) + "\n")
        out.flush()


if __name__ == "__main__":
    main()
