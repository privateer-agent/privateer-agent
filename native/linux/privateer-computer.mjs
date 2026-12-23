#!/usr/bin/env node
/**
 * privateer-computer (Linux) — the Linux screen-control helper.
 *
 * Same newline-delimited JSON protocol as the macOS and Windows helpers; the client is
 * src/computer/helper.ts and the coordinate contract is src/computer/space.ts. Read that
 * file before changing anything here.
 *
 * ── Why this one is a script and not a compiled binary ───────────────────────
 *
 * There is no Linux equivalent of CGEvent or SendInput — no single system API that every
 * desktop implements. X11 has XTEST, Wayland deliberately has nothing (a client cannot
 * see or synthesise input outside its own surface, which is a security property, not an
 * oversight). What exists instead is a set of small, standard command-line tools that
 * already hold the necessary privileges. Shelling out to those is not a shortcut around
 * writing a real helper; it IS the Linux way to do this, and it means no compiler, no
 * per-distro binary, and nothing to keep signed.
 *
 * The cost is that they must be installed, so every one is PROBED and the absence is
 * reported as a sentence naming the package — the posture the sprite pipeline's ffmpeg
 * probe already takes. A missing tool must never surface as a spawn error at the moment
 * the user asks for something.
 *
 * ── What is supported, honestly ──────────────────────────────────────────────
 *
 *   X11      — fully. xrandr to enumerate, xdotool for input, and any of
 *              ImageMagick / maim / ffmpeg to capture.
 *   Wayland  — wlroots compositors only (Sway, Hyprland, river): wlr-randr + grim +
 *              ydotool. GNOME and KDE on Wayland expose no generic screenshot or input
 *              CLI at all — everything goes through xdg-desktop-portal, which is an
 *              interactive, per-request consent flow that cannot serve an agent loop.
 *              Those sessions are told exactly that rather than being left to fail.
 *
 * ── The exact-size rule ──────────────────────────────────────────────────────
 *
 * A capture MUST come back at exactly the requested size, because that size defines the
 * coordinate space the model is given. Unlike CoreGraphics and System.Drawing, nothing
 * here resizes natively — so when no resizer is installed the capture is REFUSED. It is
 * tempting to return the native frame instead; that would put agent space and the
 * picture into silent disagreement and every click would be off by the reduction factor.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Frames ──────────────────────────────────────────────────────────────────
// stdout carries protocol frames ONLY; diagnostics go to stderr, or the client's line
// reader desynchronises.

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
const ok = (id, fields = {}) => emit({ id: id ?? null, ok: true, ...fields });
const fail = (id, error) => emit({ id: id ?? null, ok: false, error });

// ─── Tool discovery ──────────────────────────────────────────────────────────

const isWayland = !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland';

/** Is `bin` on PATH? Cached per process — PATH does not change under us. */
const haveCache = new Map();
function have(bin) {
  if (!haveCache.has(bin)) {
    const r = spawnSync('sh', ['-c', `command -v ${bin} >/dev/null 2>&1`]);
    haveCache.set(bin, r.status === 0);
  }
  return haveCache.get(bin);
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { maxBuffer: 128 * 1024 * 1024, ...opts });
}

/** The ImageMagick entry point, which changed name in v7. */
function magick() {
  if (have('magick')) return ['magick'];
  if (have('convert')) return ['convert'];
  return null;
}

// ─── Displays ────────────────────────────────────────────────────────────────

/**
 * X11: `xrandr --listmonitors` is the right source rather than `xrandr --query`, because
 * it reports the MONITOR layout (what the user sees as screens, including any the
 * compositor has combined) with position, in one stable line each:
 *
 *   0: +*eDP-1 1920/344x1080/193+0+0  eDP-1
 *
 * The `*` marks the primary. The `/344` and `/193` are physical millimetres and are
 * deliberately ignored — they are the panel's size, not its pixels.
 */
function x11Displays() {
  const r = run('xrandr', ['--listmonitors']);
  if (r.status !== 0) return [];
  const out = [];
  for (const line of String(r.stdout).split('\n')) {
    const m = line.match(/^\s*\d+:\s+\+(\*?)(\S+)\s+(\d+)\/\d+x(\d+)\/\d+\+(-?\d+)\+(-?\d+)/);
    if (!m) continue;
    out.push({
      id: m[2],
      label: m[2],
      width: Number(m[3]),
      height: Number(m[4]),
      // X11 hands out one flat pixel grid; there is no per-monitor scale factor in the
      // coordinate space xdotool works in, so this is always 1 and the agent never
      // converts through it.
      scale: 1,
      originX: Number(m[5]),
      originY: Number(m[6]),
      primary: m[1] === '*',
    });
  }
  return out;
}

/**
 * Wayland (wlroots): `wlr-randr --json` where available, falling back to its text form.
 * Both report logical size and scale; the agent's device pixels are logical x scale,
 * which is what grim writes.
 */
function waylandDisplays() {
  if (!have('wlr-randr')) return [];
  const asJson = run('wlr-randr', ['--json']);
  if (asJson.status === 0) {
    try {
      const parsed = JSON.parse(String(asJson.stdout));
      return parsed
        .filter((o) => o.enabled !== false)
        .map((o, i) => {
          const mode = (o.modes || []).find((m) => m.current) || {};
          const scale = Number(o.scale) || 1;
          return {
            id: o.name,
            label: o.description || o.name,
            width: Math.round(Number(mode.width) || 0),
            height: Math.round(Number(mode.height) || 0),
            scale,
            originX: Math.round(Number(o.position?.x) || 0),
            originY: Math.round(Number(o.position?.y) || 0),
            primary: i === 0,
          };
        })
        .filter((d) => d.width > 0 && d.height > 0);
    } catch {
      /* fall through to the text parser */
    }
  }

  // Text form: an output name at column 0, then indented fields until the next name.
  const r = run('wlr-randr', []);
  if (r.status !== 0) return [];
  const out = [];
  let cur = null;
  for (const line of String(r.stdout).split('\n')) {
    const head = line.match(/^(\S+)\s+"(.*)"/);
    if (head) {
      if (cur) out.push(cur);
      cur = { id: head[1], label: head[2] || head[1], width: 0, height: 0, scale: 1, originX: 0, originY: 0, primary: out.length === 0 };
      continue;
    }
    if (!cur) continue;
    const pos = line.match(/Position:\s*(-?\d+),(-?\d+)/);
    if (pos) { cur.originX = Number(pos[1]); cur.originY = Number(pos[2]); }
    const scale = line.match(/Scale:\s*([\d.]+)/);
    if (scale) cur.scale = Number(scale[1]) || 1;
    const mode = line.match(/(\d+)x(\d+)\s+px.*current/);
    if (mode) { cur.width = Number(mode[1]); cur.height = Number(mode[2]); }
  }
  if (cur) out.push(cur);
  return out.filter((d) => d.width > 0 && d.height > 0);
}

function displays() {
  return isWayland ? waylandDisplays() : x11Displays();
}

function findDisplay(id) {
  const all = displays();
  if (!id) return all.find((d) => d.primary) ?? all[0];
  return all.find((d) => d.id === id);
}

// ─── Grants ──────────────────────────────────────────────────────────────────
//
// Linux has no TCC. "Granted" here means the tools that do the work are actually
// present — which is the same question from the user's point of view (can it act?) and
// the only one with an answer we can give honestly.

function screenTool() {
  if (isWayland) return have('grim') ? 'grim' : null;
  if (have('import')) return 'import';
  if (have('maim')) return 'maim';
  if (have('ffmpeg')) return 'ffmpeg';
  return null;
}

function inputTool() {
  if (isWayland) return have('ydotool') ? 'ydotool' : null;
  return have('xdotool') ? 'xdotool' : null;
}

function grants() {
  return {
    screen: !!screenTool() && !!magick(),
    input: !!inputTool(),
    // No Linux equivalent of macOS secure input: nothing tells a client that a password
    // field has focus. Reported false rather than guessed.
    secureInput: false,
    ...front(),
  };
}

/** The app in front: its pid, and the process name that stands in for a bundle id here. */
function front() {
  const pid = frontmostPid();
  if (!pid) return {};
  try {
    return { frontmostPid: pid, frontmostBundleId: readFileSync(`/proc/${pid}/comm`, 'utf8').trim() };
  } catch {
    return { frontmostPid: pid };
  }
}

/**
 * The pid of the focused window's process, for the caller's refuse-to-click-our-own-
 * window interlock. X11 only — Wayland gives a client no way to ask what else is
 * focused, which is the point of Wayland. Absent rather than wrong.
 */
function frontmostPid() {
  if (isWayland || !have('xdotool')) return undefined;
  const r = run('xdotool', ['getactivewindow', 'getwindowpid']);
  if (r.status !== 0) return undefined;
  const pid = Number(String(r.stdout).trim());
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

/** Why screen control cannot work here, as a sentence naming the fix. */
function missingReason() {
  if (isWayland && !have('grim')) {
    return (
      'This is a Wayland session with no grim. Screen control on Wayland is supported on ' +
      'wlroots compositors (Sway, Hyprland, river) — install grim, wlr-randr and ydotool. ' +
      'GNOME and KDE on Wayland expose no screenshot or input command at all (everything ' +
      'goes through xdg-desktop-portal, which asks the user per request), so an X11 ' +
      'session is the only option there.'
    );
  }
  if (!screenTool()) return 'No screen capture tool. Install ImageMagick, maim or ffmpeg.';
  if (!magick()) return 'No image resizer. Install ImageMagick (it provides `magick`, or `convert` on v6).';
  if (!inputTool()) {
    return isWayland
      ? 'No ydotool, so the mouse and keyboard cannot be driven. Install ydotool and start ydotoold.'
      : 'No xdotool, so the mouse and keyboard cannot be driven. Install xdotool.';
  }
  return null;
}

// ─── Capture ─────────────────────────────────────────────────────────────────

/** The monitor's pixels as a PNG, at native size, on stdout. */
function captureRaw(display) {
  const geom = `${display.width}x${display.height}+${display.originX}+${display.originY}`;
  if (isWayland) {
    const r = run('grim', ['-o', display.id, '-']);
    return r.status === 0 ? r.stdout : null;
  }
  const tool = screenTool();
  if (tool === 'import') {
    // +repage discards the crop's virtual canvas offset. Without it the resize below
    // sees a canvas the size of the whole desktop with the crop placed inside it, and
    // pads the output — so the picture would be right and its geometry wrong.
    const r = run('import', ['-window', 'root', '-crop', geom, '+repage', 'png:-']);
    return r.status === 0 ? r.stdout : null;
  }
  if (tool === 'maim') {
    const r = run('maim', ['-g', geom, '-f', 'png', '/dev/stdout']);
    return r.status === 0 ? r.stdout : null;
  }
  if (tool === 'ffmpeg') {
    const r = run('ffmpeg', [
      '-loglevel', 'error', '-f', 'x11grab',
      '-video_size', `${display.width}x${display.height}`,
      '-i', `${process.env.DISPLAY || ':0'}+${display.originX},${display.originY}`,
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-',
    ]);
    return r.status === 0 ? r.stdout : null;
  }
  return null;
}

/**
 * Resize to EXACTLY w x h. The `!` suffix is what makes it exact — without it
 * ImageMagick preserves the aspect ratio and returns something a pixel or two off,
 * which is precisely the silent disagreement the size contract exists to prevent.
 * (The plan's aspect already matches the display's, so nothing is distorted; `!` only
 * removes ImageMagick's rounding.)
 */
function resizeTo(png, w, h, jpegQuality = 0) {
  const mk = magick();
  if (!mk) return null;
  // Autopilot asks for JPEG: it looks after every batch of actions, and a PNG of a
  // busy screen is several times the bytes for the model to read.
  const out = jpegQuality > 0 ? ['-quality', String(jpegQuality), 'jpg:-'] : ['png:-'];
  const r = run(mk[0], [...mk.slice(1), 'png:-', '-resize', `${w}x${h}!`, ...out], { input: png });
  return r.status === 0 ? r.stdout : null;
}

// ─── Input ───────────────────────────────────────────────────────────────────
//
// Display-local pixels → the global desktop, the one conversion this file makes. On X11
// that global space is what xdotool takes directly. ydotool likewise works in absolute
// desktop coordinates.

const BUTTON = { left: 1, middle: 2, right: 3 };

function xdo(args) {
  const r = run('xdotool', args);
  if (r.status !== 0) throw new Error(String(r.stderr || 'xdotool failed').trim());
}

function ydo(args) {
  const r = run('ydotool', args);
  if (r.status !== 0) {
    const err = String(r.stderr || '').trim();
    // The overwhelmingly common failure, and one whose bare message ("failed to open
    // /dev/uinput") sends people to the wrong place.
    if (/uinput|permission|socket/i.test(err)) {
      throw new Error('ydotool cannot reach its daemon — start ydotoold and make sure your user can use /dev/uinput.');
    }
    throw new Error(err || 'ydotool failed');
  }
}

/** Where the pointer is, global desktop pixels; null when it cannot be read (Wayland). */
function cursor() {
  if (isWayland || !have('xdotool')) return null;
  const r = run('xdotool', ['getmouselocation', '--shell']);
  if (r.status !== 0) return null;
  const x = /X=(-?\d+)/.exec(String(r.stdout));
  const y = /Y=(-?\d+)/.exec(String(r.stdout));
  return x && y ? { x: Number(x[1]), y: Number(y[1]) } : null;
}

/**
 * Autopilot's visible glide: ease from where the pointer is to (gx, gy) so a person can
 * follow it. Each step is a process spawn, so it takes fewer, longer steps than the
 * macOS and Windows helpers (about 30 a second). Wayland cannot read the pointer, so
 * there it simply jumps, as before.
 */
function glide(gx, gy, ms) {
  if (!(ms > 0)) return;
  const from = cursor();
  if (!from) return;
  const steps = Math.max(2, Math.min(24, Math.round(ms / 33)));
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    xdo(['mousemove', String(Math.round(from.x + (gx - from.x) * e)), String(Math.round(from.y + (gy - from.y) * e))]);
    Atomics.wait(pause, 0, 0, Math.max(1, Math.round(ms / steps)));
  }
}

function pointer(req, display) {
  const gx = display.originX + Number(req.x || 0);
  const gy = display.originY + Number(req.y || 0);
  const button = BUTTON[req.button] || 1;
  if (Number(req.glideMs) > 0) glide(gx, gy, Math.min(1500, Number(req.glideMs)));

  if (isWayland) {
    ydo(['mousemove', '--absolute', '-x', String(gx), '-y', String(gy)]);
    switch (req.action) {
      case 'move': return;
      // ydotool's click codes are a bitfield: 0x00-0x02 select the button, 0x40 is
      // press and 0x80 is release, so 0xC0|n is a full click.
      case 'click': return ydo(['click', `0x${(0xc0 | (button - 1)).toString(16)}`]);
      case 'double_click':
        ydo(['click', `0x${(0xc0 | (button - 1)).toString(16)}`]);
        return ydo(['click', `0x${(0xc0 | (button - 1)).toString(16)}`]);
      case 'drag': {
        ydo(['click', `0x${(0x40 | (button - 1)).toString(16)}`]);
        const tx = display.originX + Number(req.toX || 0);
        const ty = display.originY + Number(req.toY || 0);
        for (let i = 1; i <= 12; i++) {
          const t = i / 12;
          ydo(['mousemove', '--absolute', '-x', String(Math.round(gx + (tx - gx) * t)), '-y', String(Math.round(gy + (ty - gy) * t))]);
        }
        return ydo(['click', `0x${(0x80 | (button - 1)).toString(16)}`]);
      }
      case 'scroll': {
        const dy = Number(req.scrollY || 0);
        const dx = Number(req.scrollX || 0);
        // ydotool's wheel is positive-up, and the tool's contract is negative-up.
        if (dy) ydo(['mousemove', '--wheel', '-y', String(-dy)]);
        if (dx) ydo(['mousemove', '--wheel', '-x', String(dx)]);
        return;
      }
      default: throw new Error(`unknown pointer action "${req.action}"`);
    }
  }

  xdo(['mousemove', String(gx), String(gy)]);
  switch (req.action) {
    case 'move': return;
    case 'click': return xdo(['click', String(button)]);
    case 'double_click': return xdo(['click', '--repeat', '2', String(button)]);
    case 'drag': {
      const tx = display.originX + Number(req.toX || 0);
      const ty = display.originY + Number(req.toY || 0);
      xdo(['mousedown', String(button)]);
      // Interpolated for the same reason as the other two helpers: a press and release
      // at the destination is ignored by anything that starts its gesture on the first
      // motion event — drag-and-drop, sliders, text selection.
      for (let i = 1; i <= 12; i++) {
        const t = i / 12;
        xdo(['mousemove', String(Math.round(gx + (tx - gx) * t)), String(Math.round(gy + (ty - gy) * t))]);
      }
      return xdo(['mouseup', String(button)]);
    }
    case 'scroll': {
      const dy = Number(req.scrollY || 0);
      const dx = Number(req.scrollX || 0);
      // X11 wheel buttons: 4 up, 5 down, 6 left, 7 right. Negative scrolls UP.
      if (dy) xdo(['click', '--repeat', String(Math.abs(dy)), dy > 0 ? '5' : '4']);
      if (dx) xdo(['click', '--repeat', String(Math.abs(dx)), dx > 0 ? '7' : '6']);
      return;
    }
    default: throw new Error(`unknown pointer action "${req.action}"`);
  }
}

/** Chord names → the spellings xdotool's `key` understands. */
const XDO_KEYS = {
  return: 'Return', enter: 'Return', tab: 'Tab', space: 'space',
  backspace: 'BackSpace', delete: 'Delete', forwarddelete: 'Delete',
  escape: 'Escape', esc: 'Escape',
  left: 'Left', right: 'Right', up: 'Up', down: 'Down',
  home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next',
  insert: 'Insert', capslock: 'Caps_Lock', printscreen: 'Print', menu: 'Menu', apps: 'Menu',
  plus: 'plus', equal: 'equal', minus: 'minus', comma: 'comma', period: 'period', slash: 'slash',
  volumeup: 'XF86AudioRaiseVolume', volumedown: 'XF86AudioLowerVolume', mute: 'XF86AudioMute', playpause: 'XF86AudioPlay',
};
/** A character in a chord, by its keysym name: xdotool knows "slash", not "/". */
const XDO_CHARS = {
  '/': 'slash', '\\': 'backslash', '.': 'period', ',': 'comma', ';': 'semicolon', "'": 'apostrophe', '`': 'grave',
  '[': 'bracketleft', ']': 'bracketright', '-': 'minus', '=': 'equal', '+': 'plus', '*': 'asterisk', '?': 'question',
  '!': 'exclam', '@': 'at', '#': 'numbersign', '$': 'dollar', '%': 'percent', '^': 'asciicircum', '&': 'ampersand',
  '(': 'parenleft', ')': 'parenright', '_': 'underscore', ':': 'colon', '"': 'quotedbl', '<': 'less', '>': 'greater',
  '|': 'bar', '~': 'asciitilde', '{': 'braceleft', '}': 'braceright',
};
const XDO_MODS = {
  ctrl: 'ctrl', control: 'ctrl',
  alt: 'alt', option: 'alt', opt: 'alt',
  shift: 'shift',
  // super is the Linux equivalent of cmd; accepted so a model that learned "cmd+s"
  // elsewhere does not silently send nothing.
  cmd: 'super', command: 'super', meta: 'super', super: 'super', win: 'super',
};

/**
 * One line through xdotool. Its older releases (Ubuntu 24.04's among them) type a capital
 * letter that is not on the keyboard in lower case ("Ñúñez" came out "ñúñez"): those are
 * pressed as their key with shift.
 */
function typeLine(line) {
  let run = '';
  const flush = () => {
    if (run) xdo(['type', '--clearmodifiers', '--delay', '6', run]);
    run = '';
  };
  for (const ch of line) {
    const cp = ch.codePointAt(0);
    if (cp > 0x7f && ch !== ch.toLowerCase() && ch.toLowerCase().toUpperCase() === ch) {
      flush();
      xdo(['key', '--clearmodifiers', `shift+U${cp.toString(16).toUpperCase().padStart(4, '0')}`]);
    } else {
      run += ch;
    }
  }
  flush();
}

function keyAction(req) {
  if (req.action === 'type') {
    const text = String(req.text ?? '');
    if (!text) return;
    if (isWayland) return ydo(['type', text]);
    // --clearmodifiers so a modifier the user is physically holding does not turn the
    // typed text into a stream of shortcuts. A new line is the Return key: xdotool's own
    // typing of one never reached GTK 4's editor.
    const lines = text.split(/\r\n|\r|\n/);
    lines.forEach((line, i) => {
      if (i) xdo(['key', '--clearmodifiers', 'Return']);
      typeLine(line);
    });
    return;
  }
  if (req.action !== 'press') throw new Error('unknown key action');

  const spec = String(req.keys ?? '').toLowerCase().trim();
  if (!spec) throw new Error('empty key combination');
  // "ctrl++" is ctrl and the plus key.
  const parts = spec.endsWith('++') ? [...spec.slice(0, -2).split('+').filter(Boolean), '+'] : spec.split('+');
  const last = parts[parts.length - 1];
  const mods = [];
  for (const p of parts.slice(0, -1)) {
    if (!XDO_MODS[p]) throw new Error(`unknown modifier "${p}" in "${spec}"`);
    mods.push(XDO_MODS[p]);
  }
  let key = XDO_KEYS[last];
  if (!key && /^f\d{1,2}$/.test(last)) key = last.toUpperCase();
  if (!key && last.length === 1) key = XDO_CHARS[last] ?? last;
  if (!key) throw new Error(`unknown key "${last}" in "${spec}"`);
  // super+l locks the screen on GNOME, KDE and most others.
  if (mods.includes('super') && key === 'l') {
    throw new Error('cmd+l locks the computer, so it was not pressed. In a browser ctrl+l goes to the address bar.');
  }

  const combo = [...mods, key].join('+');
  if (isWayland) return ydo(['key', combo]);
  return xdo(['key', '--clearmodifiers', combo]);
}

// ─── Input watching (Autopilot) ──────────────────────────────────────────────
//
// While Autopilot runs, the person's own mouse or keyboard must pause it and Esc twice
// must stop it. On X11 `xinput test-xi2 --root` streams every raw input event with the
// SLAVE device it came from — and everything xdotool sends comes from the XTEST
// devices, so those are the agent's own and anything else is a person. That is the
// whole trick; it needs no privileges.
//
// Wayland has no such thing (no client may watch global input — a security property),
// and ydotool's events are indistinguishable from a real device, so watching is
// reported "off" there and the person stops Autopilot from its bar or the shortcut.

/** Device ids xdotool's events arrive from. */
function xtestIds() {
  const ids = new Set();
  for (const name of ['Virtual core XTEST pointer', 'Virtual core XTEST keyboard']) {
    const r = run('xinput', ['list', '--id-only', name]);
    const n = Number(String(r.stdout || '').trim());
    if (r.status === 0 && Number.isFinite(n) && n > 0) ids.add(n);
  }
  return ids;
}

/** X keycode of Escape (9 on every evdev keymap; asked for when xmodmap is there). */
function escapeKeycode() {
  if (!have('xmodmap')) return 9;
  const r = run('xmodmap', ['-pke']);
  const m = /keycode\s+(\d+)\s*=\s*Escape\b/.exec(String(r.stdout || ''));
  return m ? Number(m[1]) : 9;
}

/**
 * Parse `xinput test-xi2` output into person-made input. Exported shape for the test:
 * feed it chunks, it calls `on(kind)` with pointer | click | scroll | key | escape.
 * Raw events print a header ("EVENT type 17 (RawMotion)") then indented fields, of
 * which "device: <master> (<source>)" and "detail: <n>" matter.
 */
export function makeXi2Parser(ownIds, escCode, on) {
  let buf = '';
  let ev = null;
  const flush = () => {
    if (!ev || ev.source == null || ownIds.has(ev.source)) { ev = null; return; }
    switch (ev.type) {
      case 17: on('pointer'); break;                         // RawMotion
      case 15:                                               // RawButtonPress
        on(ev.detail >= 4 && ev.detail <= 7 ? 'scroll' : 'click');
        break;
      case 13: on(ev.detail === escCode ? 'escape' : 'key'); break; // RawKeyPress
      default: break;
    }
    ev = null;
  };
  return (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const head = /^EVENT type (\d+)/.exec(line);
      if (head) { flush(); ev = { type: Number(head[1]), source: null, detail: null }; continue; }
      if (!ev) continue;
      const dev = /^\s+device:\s*\d+\s*\((\d+)\)/.exec(line);
      if (dev) { ev.source = Number(dev[1]); continue; }
      const det = /^\s+detail:\s*(\d+)/.exec(line);
      if (det) { ev.detail = Number(det[1]); continue; }
      if (!line.trim()) flush();
    }
  };
}

let watcher = null;
const lastSent = new Map();

function watch(on) {
  if (!on) {
    if (watcher) { try { watcher.kill(); } catch { /* gone */ } }
    watcher = null;
    return 'off';
  }
  if (watcher) return 'xinput';
  if (isWayland || !have('xinput')) return 'off';
  const own = xtestIds();
  if (!own.size) return 'off'; // can't tell ours from theirs: better off than wrong
  const esc = escapeKeycode();
  const child = spawn('xinput', ['test-xi2', '--root'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const feed = makeXi2Parser(own, esc, (kind) => {
    if (kind === 'escape') return emit({ event: 'escape' });
    const now = Date.now();
    if (now - (lastSent.get(kind) ?? 0) < 200) return; // a moving mouse is hundreds a second
    lastSent.set(kind, now);
    emit({ event: 'input', kind });
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', feed);
  child.on('exit', () => { if (watcher === child) watcher = null; });
  watcher = child;
  return 'xinput';
}

// ─── The reading half ────────────────────────────────────────────────────────
//
// What is ON the screen (the controls of the window in front, a browser's page and tabs,
// the open windows) is published over AT-SPI and EWMH, and privateer-desk.py reads it:
// Python because AT-SPI's client library is reached from there on every desktop that runs
// a screen reader. One long-lived child, started with the first `hello`; a request it
// can't answer in time ends it, and the next request starts a fresh one.

const DESK_OPS = new Set(['elements', 'inspect', 'tabs', 'tab', 'page', 'open', 'aside', 'windows', 'window', 'reveal', 'apps']);
let desk = null;
let deskHello = null;

function startDesk() {
  if (desk) return desk;
  if (!have('python3')) return null;
  const script = join(dirname(fileURLToPath(import.meta.url)), 'privateer-desk.py');
  if (!existsSync(script)) return null;
  // stderr straight through: the client shows it with PRIVATEER_COMPUTER_DEBUG=1.
  const child = spawn('python3', [script], { stdio: ['pipe', 'pipe', 'inherit'] });
  const d = { child, pending: new Map(), next: 1, buf: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    d.buf += chunk;
    let nl;
    while ((nl = d.buf.indexOf('\n')) >= 0) {
      const line = d.buf.slice(0, nl);
      d.buf = d.buf.slice(nl + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      const p = d.pending.get(m.id);
      if (!p) continue;
      d.pending.delete(m.id);
      clearTimeout(p.timer);
      p.resolve(m);
    }
  });
  const gone = () => {
    for (const p of d.pending.values()) { clearTimeout(p.timer); p.resolve({ ok: false, error: 'the screen reader stopped' }); }
    d.pending.clear();
    if (desk === d) { desk = null; deskHello = null; }
  };
  child.on('exit', gone);
  child.on('error', gone);
  child.stdin.on('error', () => {});
  desk = d;
  return d;
}

function askDesk(req, ms = 20000) {
  const d = startDesk();
  if (!d) return Promise.resolve({ ok: false, error: 'reading the screen needs python3' });
  const id = d.next++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      d.pending.delete(id);
      resolve({ ok: false, error: 'the screen took too long to answer' });
      try { d.child.kill(); } catch { /* gone */ }
    }, ms);
    d.pending.set(id, { resolve, timer });
    d.child.stdin.write(`${JSON.stringify({ ...req, id })}\n`);
  });
}

/** What the reading half can do here: X11 windows, AT-SPI, a way to open files. */
function deskFeatures() {
  if (!deskHello) deskHello = askDesk({ op: 'hello' }, 10000);
  return deskHello;
}

// ─── Dispatch ────────────────────────────────────────────────────────────────

async function handle(req) {
  const id = req.id;
  switch (req.op) {
    case 'displays':
      return ok(id, { displays: displays() });

    case 'grants': {
      const g = grants();
      // The name a person knows the app in front by, from its .desktop file.
      if (desk && !isWayland) {
        const f = await askDesk({ op: 'front' }, 5000);
        if (f.ok && f.frontmostPid) {
          // The same names `elements` gives, so a consequence check compares like with like.
          g.frontmostPid = f.frontmostPid;
          g.frontmostBundleId = f.frontmostBundleId;
          g.frontmostName = f.frontmostName;
        }
      }
      return ok(id, { grants: g });
    }

    case 'hello': {
      // Beyond the version-1 protocol. "exclude" is not here: X11 and Wayland have no
      // way to leave a window out of a screenshot. "menu" and "follow" aren't either.
      const features = ['jpeg', 'small'];
      if (!isWayland && have('xdotool')) features.push('glide', 'pointer_at');
      if (!isWayland && have('xinput')) features.push('watch');
      const h = await deskFeatures();
      if (h.ok) {
        if (h.open) features.push('open', 'paths');
        if (h.x11) features.push('windows', 'aside');
        if (h.atspi && h.x11) features.push('elements', 'texts', 'inspect', 'reveal', 'browser');
        else if (h.atspi) features.push('browser');
      } else {
        process.stderr.write(`privateer-computer: reading the screen is unavailable here: ${h.error}\n`);
      }
      return ok(id, { version: 3, features });
    }

    case 'watch':
      return ok(id, { watch: watch(!!req.on) });

    case 'pointer_at': {
      const c = cursor();
      if (!c) return fail(id, 'the pointer position cannot be read here');
      const d = displays().find((x) => c.x >= x.originX && c.x < x.originX + x.width && c.y >= x.originY && c.y < x.originY + x.height);
      if (!d) return fail(id, 'the pointer is on no display');
      return ok(id, { display: d.id, x: c.x - d.originX, y: c.y - d.originY });
    }

    case 'capture': {
      const reason = missingReason();
      if (reason && !screenTool()) return fail(id, reason);
      const display = findDisplay(req.display);
      if (!display) return fail(id, 'no such display');
      if (!magick()) return fail(id, 'No image resizer. Install ImageMagick (it provides `magick`, or `convert` on v6).');
      const raw = captureRaw(display);
      if (!raw || !raw.length) return fail(id, 'the display could not be captured');
      const w = Number(req.targetWidth) || display.width;
      const h = Number(req.targetHeight) || display.height;
      const jpeg = req.format === 'jpeg' ? Math.max(30, Math.min(95, Math.round((Number(req.quality) || 0.8) * 100))) : 0;
      const scaled = resizeTo(raw, w, h, jpeg);
      // Refused rather than answered with the native frame — see the header.
      if (!scaled || !scaled.length) return fail(id, 'the capture could not be resized to the requested size');

      // A second, much smaller copy of the SAME grab for the permission dialog. Same
      // grab deliberately: a separate capture would be a different moment, so someone
      // could be approving a click against a screen the model never saw. Best-effort —
      // the model's frame is already good and the dialog falls back to text.
      const out = { mimeType: jpeg ? 'image/jpeg' : 'image/png', data: scaled.toString('base64'), width: w, height: h };
      const pw = Number(req.previewWidth) || 0;
      const ph = Number(req.previewHeight) || 0;
      if (pw > 0 && ph > 0) {
        const small = resizeTo(raw, pw, ph, req.previewFormat === 'jpeg' ? jpeg || 62 : 0);
        if (small && small.length) out.preview = small.toString('base64');
      }
      return ok(id, out);
    }

    case 'pointer': {
      if (!inputTool()) return fail(id, missingReason() ?? 'no input tool');
      const display = findDisplay(req.display);
      if (!display) return fail(id, 'no such display');
      pointer(req, display);
      return ok(id);
    }

    case 'key': {
      if (!inputTool()) return fail(id, missingReason() ?? 'no input tool');
      keyAction(req);
      return ok(id);
    }

    default: {
      if (!DESK_OPS.has(req.op)) return fail(id, `unknown op "${req.op}"`);
      const { id: _own, ok: good, error, ...rest } = await askDesk(req);
      return good ? ok(id, rest) : fail(id, error || `${req.op} failed`);
    }
  }
}

// ─── Entry ───────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
// Imported (by the parser test) rather than run: do nothing.
const isMain = import.meta.url === `file://${process.argv[1]}` || /privateer-computer\.mjs$/.test(process.argv[1] ?? '');
if (!isMain) { /* library use */ } else {

if (argv.includes('--version')) {
  process.stdout.write('privateer-computer 3\n');
  process.exit(0);
}

if (argv.includes('--grants')) {
  const reason = missingReason();
  emit({ ok: true, grants: grants(), displays: displays(), ...(reason ? { reason } : {}) });
  process.exit(0);
}

if (!argv.includes('--serve')) {
  process.stderr.write('usage: privateer-computer.mjs --serve | --grants | --version\n');
  process.exit(2);
}

let buffer = '';
let chain = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      fail(null, 'malformed request');
      continue;
    }
    // In order, one at a time: a click must not overtake the look it was aimed by.
    chain = chain.then(async () => {
      try {
        await handle(req);
      } catch (err) {
        // One bad frame must not take the session's screen control with it.
        fail(req?.id, err?.message ? String(err.message) : String(err));
      }
    });
  }
});
process.stdin.on('end', () => {
  watch(false);
  // What was asked is answered before going.
  chain.then(() => { if (desk) desk.child.kill(); process.exit(0); });
});
}
