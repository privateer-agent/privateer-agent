<#
PrivateerComputer.ps1 — the Windows screen-control helper.

One long-lived process, spoken to in newline-delimited JSON on stdin/stdout. The client
is src/computer/helper.ts; the coordinate contract is src/computer/space.ts. Read that
file before changing anything here — the two halves must agree exactly or every click
lands wrong in a way nothing reports.

── Why PowerShell and not a compiled .exe ───────────────────────────────────

Windows PowerShell 5.1 ships with every supported version of Windows, and `Add-Type`
compiles the P/Invoke surface below at startup. So this is a real Win32 helper with no
build step, no toolchain, no native npm module, and nothing to sign separately from the
app. The cost is ~300ms of one-time JIT on first launch, which the long-lived process
pays once rather than per action.

── DPI IS THE WHOLE BALLGAME ON WINDOWS ─────────────────────────────────────

A process that has not declared DPI awareness is LIED TO by the operating system.
GetMonitorInfo returns virtualised 96-DPI coordinates, and CopyFromScreen returns a
stretched, blurry image of a smaller desktop. On a 150% display that is a 1.5x error in
every direction — and nothing reports it, because from inside the process the numbers
are self-consistent. So awareness is declared FIRST, before any screen call, and with a
three-step fallback because the good API is recent:

  SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)  Win10 1703+   — per-monitor, correct
  SetProcessDpiAwareness(PROCESS_PER_MONITOR_DPI_AWARE) Win8.1+      — per-monitor
  SetProcessDPIAware()                                  Vista+       — system-wide only

Once per-monitor-aware, every rectangle Windows hands us is in PHYSICAL PIXELS, which is
exactly the space the agent's display-local device pixels live in. `scale` is then
reported for information only (the agent never converts through it on Windows).

── UIPI, and what "input: true" does not promise ────────────────────────────

Windows has no consent gate for screen capture or synthetic input, so both grants are
reported true. But User Interface Privilege Isolation silently DISCARDS input sent from a
normal-integrity process to an elevated window — so a UAC prompt, or an app launched as
administrator, cannot be driven from here and the events vanish with no error. There is
no reliable way to detect that before the fact (querying the foreground process's token
usually fails with access denied, which is itself ambiguous), so it is not reported as a
grant. It is documented in the tool description instead, which is the honest place for a
limitation we cannot measure.
#>

param(
    [switch]$Serve,
    [switch]$Grants,
    [switch]$Prompt,
    [switch]$Version
)

$ErrorActionPreference = 'Stop'

# Compiling the C# below took five to seven seconds at every start on a hosted runner, paid
# again by every new agent process before Copilot's first look. So each block is compiled
# once into a DLL named by a hash of its source (and of this .NET and bitness), kept in
# LOCALAPPDATA, and loaded from there afterwards. Anything going wrong with the cache
# (a read-only profile, two helpers racing, a damaged file) falls back to compiling in
# memory, which is what this always did.
function Add-Compiled([string]$name, [string]$source, [string[]]$refs, [string]$typeName) {
    $root = $env:LOCALAPPDATA
    if (-not $root) { $root = [System.IO.Path]::GetTempPath() }
    $dir = Join-Path $root 'Privateer\computer'
    $key = $source + '|' + ($refs -join ',') + '|' + [Environment]::Version + '|' + [IntPtr]::Size
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $hash = -join ($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($key))[0..7] | ForEach-Object { $_.ToString('x2') })
    $dll = Join-Path $dir "$name-$hash.dll"
    try {
        if (-not (Test-Path -LiteralPath $dll)) {
            New-Item -ItemType Directory -Force -Path $dir | Out-Null
            $tmp = Join-Path $dir ("$name-$hash-" + [guid]::NewGuid().ToString('n') + '.tmp')
            try {
                Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -OutputAssembly $tmp -OutputType Library
                Move-Item -LiteralPath $tmp -Destination $dll -Force
            } finally {
                if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
            }
            # Earlier versions' copies. One still loaded by a running helper stays until next time.
            Get-ChildItem -Path $dir -Filter "$name-*.dll" -ErrorAction SilentlyContinue |
                Where-Object { $_.FullName -ne $dll } | Remove-Item -Force -ErrorAction SilentlyContinue
        }
        if (-not ($typeName -as [type])) { Add-Type -Path $dll }
        if ($typeName -as [type]) { return }
    } catch {
        [Console]::Error.WriteLine("privateer-computer: compiled copy of $name unusable, compiling in memory: " + $_.Exception.Message)
        # A damaged copy would be tried, and fail, at every start: let the next one make a new one.
        if (-not ($typeName -as [type])) { Remove-Item -LiteralPath $dll -Force -ErrorAction SilentlyContinue }
    }
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs
}

$pcompSource = @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Collections.Generic;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;
using System.Threading;

public class PComp {
    /// Stamped into dwExtraInfo of EVERY event this helper sends ("PRIV"), so the input
    /// watcher below can tell the agent's own clicks from the person's. Same value the
    /// macOS helper stamps into eventSourceUserData.
    public static readonly IntPtr MARK = new IntPtr(0x50524956);
    // ── DPI ──────────────────────────────────────────────────────────────
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
    [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hmon, int dpiType, out uint dpiX, out uint dpiY);

    public static void DeclareDpiAwareness() {
        // -4 is DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2. Each call throws
        // EntryPointNotFoundException on an OS too old to have it, so they are tried in
        // order of preference — see the header on why being wrong here is invisible.
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); return; } catch {}
        try { SetProcessDpiAwareness(2); return; } catch {}
        try { SetProcessDPIAware(); } catch {}
    }

    // ── Monitors ─────────────────────────────────────────────────────────
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFOEX {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
    }

    public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);
    [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX info);
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

    public class Mon {
        public string Id; public string Label; public int X, Y, W, H; public double Scale; public bool Primary;
    }

    public static List<Mon> Monitors() {
        var found = new List<Mon>();
        MonitorEnumProc cb = delegate(IntPtr h, IntPtr hdc, ref RECT r, IntPtr d) {
            var info = new MONITORINFOEX();
            info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
            if (!GetMonitorInfo(h, ref info)) return true;
            double scale = 1.0;
            try {
                uint dx, dy;
                // 0 = MDT_EFFECTIVE_DPI. 96 is the unscaled baseline.
                if (GetDpiForMonitor(h, 0, out dx, out dy) == 0 && dx > 0) scale = dx / 96.0;
            } catch {}
            found.Add(new Mon {
                Id = info.szDevice,
                Label = info.szDevice,
                X = info.rcMonitor.Left,
                Y = info.rcMonitor.Top,
                W = info.rcMonitor.Right - info.rcMonitor.Left,
                H = info.rcMonitor.Bottom - info.rcMonitor.Top,
                Scale = scale,
                // MONITORINFOF_PRIMARY
                Primary = (info.dwFlags & 1) != 0
            });
            return true;
        };
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero);
        return found;
    }

    public static int ForegroundPid() {
        try { uint pid; GetWindowThreadProcessId(GetForegroundWindow(), out pid); return (int)pid; }
        catch { return 0; }
    }

    // ── Capture ──────────────────────────────────────────────────────────
    //
    // Two steps in one call: grab the monitor's physical pixels, then resize to EXACTLY
    // the requested size. Exactly, because the agent's coordinate space is defined by
    // that size — a resize that rounded, or that returned the native frame, would put
    // agent space and the picture into disagreement and every click would be off by the
    // reduction factor.
    //
    // HighQualityBicubic for the same reason macOS uses high interpolation: a screenshot
    // is nearly always being REDUCED, and point-sampling text does not look soft, it
    // aliases — strokes break up and the model misreads them.
    static byte[] Encode(Bitmap source, int w, int h, int jpegQuality) {
        using (var scaled = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(scaled)) {
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.DrawImage(source, new Rectangle(0, 0, w, h));
            }
            using (var ms = new MemoryStream()) {
                // PNG by default: UI is flat colour and hard edges, and JPEG ringing on
                // small text is exactly the detail being read. Autopilot asks for JPEG
                // (jpegQuality > 0) because it looks after every batch of actions and a
                // PNG of a busy screen is several times the bytes for the model to read.
                if (jpegQuality > 0) {
                    ImageCodecInfo codec = null;
                    foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.FormatID == ImageFormat.Jpeg.Guid) codec = c;
                    if (codec != null) {
                        using (var ps = new EncoderParameters(1)) {
                            ps.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)jpegQuality);
                            using (var opaque = new Bitmap(w, h, PixelFormat.Format24bppRgb)) {
                                using (var g2 = Graphics.FromImage(opaque)) g2.DrawImageUnscaled(scaled, 0, 0);
                                opaque.Save(ms, codec, ps);
                            }
                        }
                        return ms.ToArray();
                    }
                }
                scaled.Save(ms, ImageFormat.Png);
                return ms.ToArray();
            }
        }
    }

    /// Returns { model-sized frame, dialog-sized preview }; the preview is null when it
    /// was not asked for. ONE CopyFromScreen feeding both, deliberately — grabbing twice
    /// would be two moments in time, so a person could approve a click against a screen
    /// the model never saw.
    public static byte[][] Capture(int x, int y, int w, int h, int tw, int th, int pw, int ph) {
        return Capture(x, y, w, h, tw, th, pw, ph, 0, 0);
    }

    public static byte[][] Capture(int x, int y, int w, int h, int tw, int th, int pw, int ph, int jpegQuality, int previewQuality) {
        using (var shot = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(shot)) {
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
            }
            var main = Encode(shot, tw, th, jpegQuality);
            byte[] preview = null;
            if (pw > 0 && ph > 0) {
                // Best-effort: the model's frame is already in hand, and a dialog that
                // falls back to text is far better than a failed capture.
                try { preview = Encode(shot, pw, ph, previewQuality); } catch {}
            }
            return new byte[][] { main, preview };
        }
    }

    // ── Input ────────────────────────────────────────────────────────────
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int cbSize);

    const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000;
    const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;

    static void Send(INPUT[] inputs) {
        SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    /// Absolute mouse coordinates are NORMALISED to 0..65535 across the whole virtual
    /// desktop, not given in pixels — the single most common way Windows mouse
    /// automation ends up clicking the wrong place. VIRTUALDESK makes the normalisation
    /// span every monitor rather than only the primary, which is what makes a second
    /// display reachable at all.
    static INPUT MouseAt(int gx, int gy, uint extraFlags, uint mouseData) {
        int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
        int vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
        if (vw < 2) vw = 2;
        if (vh < 2) vh = 2;
        var i = new INPUT();
        i.type = 0; // INPUT_MOUSE
        i.u.mi.dx = (int)Math.Round((gx - vx) * 65535.0 / (vw - 1));
        i.u.mi.dy = (int)Math.Round((gy - vy) * 65535.0 / (vh - 1));
        i.u.mi.mouseData = mouseData;
        i.u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | extraFlags;
        i.u.mi.dwExtraInfo = MARK;
        return i;
    }

    static void ButtonCodes(string button, out uint down, out uint up) {
        if (button == "right") { down = 0x0008; up = 0x0010; }
        else if (button == "middle") { down = 0x0020; up = 0x0040; }
        else { down = 0x0002; up = 0x0004; }
    }

    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);

    /// Where the pointer is now, in global physical pixels.
    public static int[] Cursor() {
        POINT p;
        if (!GetCursorPos(out p)) return new int[] { 0, 0 };
        return new int[] { p.X, p.Y };
    }

    /// Ease the pointer from where it is to (gx, gy) over ms milliseconds, so a person
    /// watching Autopilot can follow it. 0 = jump, as before. Ease-in-out, ~60 steps a
    /// second — the same curve the macOS helper draws.
    public static void Glide(int gx, int gy, int ms) {
        if (ms <= 0) return;
        var from = Cursor();
        int steps = Math.Max(2, Math.Min(90, ms / 16));
        for (int i = 1; i <= steps; i++) {
            double t = (double)i / steps;
            double e = t < 0.5 ? 2 * t * t : 1 - Math.Pow(-2 * t + 2, 2) / 2;
            Send(new INPUT[] { MouseAt((int)Math.Round(from[0] + (gx - from[0]) * e), (int)Math.Round(from[1] + (gy - from[1]) * e), 0, 0) });
            Thread.Sleep(Math.Max(1, ms / steps));
        }
    }

    public static void Move(int gx, int gy) { Send(new INPUT[] { MouseAt(gx, gy, 0, 0) }); }

    public static void Click(int gx, int gy, string button, int clicks) {
        uint down, up;
        ButtonCodes(button, out down, out up);
        // The pointer moves first and as its own event: applications track hover from
        // the move, and a click arriving where the pointer has never been is missed by
        // menus and anything with a hover-to-open affordance.
        Send(new INPUT[] { MouseAt(gx, gy, 0, 0) });
        for (int n = 0; n < Math.Max(1, clicks); n++) {
            Send(new INPUT[] { MouseAt(gx, gy, down, 0), MouseAt(gx, gy, up, 0) });
            // Windows decides double-click by TIMING, not by a click count, so the pairs
            // must arrive inside the system double-click interval — hence no sleep here.
        }
    }

    public static void Drag(int gx, int gy, int tx, int ty, string button) {
        uint down, up;
        ButtonCodes(button, out down, out up);
        Send(new INPUT[] { MouseAt(gx, gy, 0, 0), MouseAt(gx, gy, down, 0) });
        // Interpolated, for the same reason as macOS: a drag delivered as down-then-up
        // at the destination is ignored by anything that starts its gesture on the first
        // move — most drag-and-drop, sliders, and every text selection.
        const int steps = 12;
        for (int i = 1; i <= steps; i++) {
            double t = (double)i / steps;
            Send(new INPUT[] { MouseAt((int)Math.Round(gx + (tx - gx) * t), (int)Math.Round(gy + (ty - gy) * t), 0, 0) });
            System.Threading.Thread.Sleep(8);
        }
        Send(new INPUT[] { MouseAt(tx, ty, up, 0) });
    }

    public static void Scroll(int gx, int gy, int dx, int dy) {
        Send(new INPUT[] { MouseAt(gx, gy, 0, 0) });
        // WHEEL_DELTA is 120 per notch. Windows scrolls DOWN on a negative delta and the
        // tool's contract is that negative scrolls UP, so the sign flips exactly once.
        if (dy != 0) Send(new INPUT[] { MouseAt(gx, gy, MOUSEEVENTF_WHEEL, unchecked((uint)(-dy * 120))) });
        if (dx != 0) Send(new INPUT[] { MouseAt(gx, gy, MOUSEEVENTF_HWHEEL, unchecked((uint)(dx * 120))) });
    }

    static INPUT Key(ushort vk, ushort scan, uint flags) {
        var i = new INPUT();
        i.type = 1; // INPUT_KEYBOARD
        i.u.ki.wVk = vk;
        i.u.ki.wScan = scan;
        i.u.ki.dwFlags = flags;
        i.u.ki.dwExtraInfo = MARK;
        return i;
    }

    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint mapType);

    /// A named key as a real key press: its scan code too (games, remote desktops and some
    /// frameworks read that, not the virtual key), and the EXTENDED flag for the keys that
    /// have it. Without the flag, the arrows, Home, End, Insert and Delete are read as their
    /// number-pad twins, and shift+arrow, with Num Lock on, lets go of shift mid-selection.
    static INPUT Named(ushort vk, bool up) {
        bool extended = (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x6F || vk == 0x90 || vk == 0x2C;
        return Key(vk, (ushort)MapVirtualKey(vk, 0), (extended ? 0x0001u : 0u) | (up ? KEYEVENTF_KEYUP : 0u));
    }

    /// Type literal text as UNICODE scan codes (wVk = 0), the exact counterpart of
    /// macOS's keyboardSetUnicodeString: it delivers the characters themselves, so it is
    /// correct on every keyboard layout and handles accents, CJK and emoji, none of which
    /// have a virtual-key code to look up. Surrogate pairs work because the string is
    /// walked as UTF-16 code units and each is sent in turn.
    public static void TypeText(string text) {
        for (int at = 0; at < text.Length; at++) {
            char c = text[at];
            // A line break is the Return key, as it is when typed: a newline CHARACTER is
            // dropped by most Windows text boxes, so two lines arrived as one.
            if (c == '\r' || c == '\n') {
                if (c == '\r' && at + 1 < text.Length && text[at + 1] == '\n') at++;
                Send(new INPUT[] { Named(0x0D, false), Named(0x0D, true) });
                System.Threading.Thread.Sleep(6);
                continue;
            }
            Send(new INPUT[] {
                Key(0, c, KEYEVENTF_UNICODE),
                Key(0, c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)
            });
            // Applications with their own input handling (Electron, Java, terminals)
            // drop events delivered faster than a person could type.
            System.Threading.Thread.Sleep(6);
        }
    }

    public static void PressKeys(ushort[] modifiers, ushort vk) {
        var down = new List<INPUT>();
        foreach (var m in modifiers) down.Add(Named(m, false));
        down.Add(Named(vk, false));
        Send(down.ToArray());
        var up = new List<INPUT>();
        up.Add(Named(vk, true));
        // Modifiers release in REVERSE order, the way a hand leaves a chord. Releasing
        // ctrl before the key it modified leaves applications seeing a bare keypress.
        for (int i = modifiers.Length - 1; i >= 0; i--) up.Add(Named(modifiers[i], true));
        Send(up.ToArray());
    }

    // ── Input watching (Autopilot) ───────────────────────────────────────
    //
    // While Autopilot runs, the person's own mouse or keyboard must pause it at once,
    // and Esc twice must stop it. Low-level hooks see every event on the desktop with
    // its dwExtraInfo, so the helper's own (stamped with MARK) are skipped and anything
    // else is a person. Hooks need a thread with a message loop, so they live on their
    // own; events are QUEUED from the hook and written by a separate thread, because a
    // low-level hook that blocks (on a full stdout pipe, say) stalls the whole desktop's
    // input until Windows times it out and silently unhooks it.
    //
    // Frames are written through Console.Out, which is synchronised, so a watcher line
    // can never interleave with a reply the request loop is writing.

    public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int idHook, HookProc fn, IntPtr hMod, uint threadId);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string name);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint threadId, uint msg, IntPtr w, IntPtr l);

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam, lParam; public uint time; public POINT pt; }
    [StructLayout(LayoutKind.Sequential)]
    struct MSLLHOOKSTRUCT { public POINT pt; public uint mouseData, flags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)]
    struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public IntPtr dwExtraInfo; }

    static HookProc mouseProc, keyProc;      // held so the GC never collects a live hook
    static IntPtr mouseHook = IntPtr.Zero, keyHook = IntPtr.Zero;
    static uint hookThreadId;
    static Thread hookThread, writerThread;
    static readonly BlockingCollection<string> outbox = new BlockingCollection<string>();
    static readonly Dictionary<string, long> lastSent = new Dictionary<string, long>();

    static void Queue(string kind) {
        long now = Environment.TickCount;
        if (kind != "escape") {
            // One frame per kind per 200 ms: a moving mouse is hundreds of events a second.
            lock (lastSent) {
                long prev;
                if (lastSent.TryGetValue(kind, out prev) && now - prev < 200) return;
                lastSent[kind] = now;
            }
            outbox.Add("{\"event\":\"input\",\"kind\":\"" + kind + "\"}");
        } else {
            outbox.Add("{\"event\":\"escape\"}");
        }
    }

    static IntPtr OnMouse(int nCode, IntPtr wParam, IntPtr lParam) {
        if (nCode >= 0) {
            var info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
            if (info.dwExtraInfo != MARK) {
                int m = wParam.ToInt32();
                if (m == 0x0200) Queue("pointer");
                else if (m == 0x0201 || m == 0x0204 || m == 0x0207 || m == 0x020B) Queue("click");
                else if (m == 0x020A || m == 0x020E) Queue("scroll");
            }
        }
        return CallNextHookEx(mouseHook, nCode, wParam, lParam);
    }

    static IntPtr OnKey(int nCode, IntPtr wParam, IntPtr lParam) {
        if (nCode >= 0) {
            int m = wParam.ToInt32();
            if (m == 0x0100 || m == 0x0104) {
                var info = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                if (info.dwExtraInfo != MARK) Queue(info.vkCode == 0x1B ? "escape" : "key");
            }
        }
        return CallNextHookEx(keyHook, nCode, wParam, lParam);
    }

    /// Start or stop watching. Returns "hook" when the hooks are in, "off" otherwise.
    public static string Watch(bool on) {
        if (writerThread == null) {
            writerThread = new Thread(() => {
                foreach (var line in outbox.GetConsumingEnumerable()) {
                    try { Console.Out.WriteLine(line); Console.Out.Flush(); } catch {}
                }
            });
            writerThread.IsBackground = true;
            writerThread.Start();
        }
        if (on) {
            if (hookThread != null) return "hook";
            var ready = new ManualResetEvent(false);
            bool ok = false;
            hookThread = new Thread(() => {
                hookThreadId = GetCurrentThreadId();
                mouseProc = OnMouse;
                keyProc = OnKey;
                IntPtr mod = GetModuleHandle(null);
                mouseHook = SetWindowsHookEx(14, mouseProc, mod, 0); // WH_MOUSE_LL
                keyHook = SetWindowsHookEx(13, keyProc, mod, 0);     // WH_KEYBOARD_LL
                ok = mouseHook != IntPtr.Zero && keyHook != IntPtr.Zero;
                ready.Set();
                MSG msg;
                while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
                if (mouseHook != IntPtr.Zero) UnhookWindowsHookEx(mouseHook);
                if (keyHook != IntPtr.Zero) UnhookWindowsHookEx(keyHook);
                mouseHook = IntPtr.Zero;
                keyHook = IntPtr.Zero;
            });
            hookThread.IsBackground = true;
            hookThread.Start();
            ready.WaitOne(3000);
            if (!ok) { StopHooks(); return "off"; }
            return "hook";
        }
        StopHooks();
        return "off";
    }

    static void StopHooks() {
        var t = hookThread;
        if (t == null) return;
        PostThreadMessage(hookThreadId, 0x0012, IntPtr.Zero, IntPtr.Zero); // WM_QUIT
        t.Join(2000);
        hookThread = null;
    }
}
'@
Add-Compiled 'pcomp' $pcompSource @('System.Drawing') 'PComp'

# BEFORE any screen call. See the header — getting this wrong is invisible from inside.
[PComp]::DeclareDpiAwareness()

<#
── Reading the screen, opening things and arranging windows ─────────────────

Everything the macOS helper does through Accessibility, done here through UI Automation
(the same tree screen readers use) and plain Win32 window calls: the controls of the window
in front with their boxes, the words on screen, a browser's tabs, address and whole page,
what is under a point or has the keyboard, opening an app, address, folder or document, and
moving windows. Without it Copilot on Windows saw pixels only: no `label`, no `read`, no
tabs by name, no `open` by name, no `window`.

Compiled on its own, after the block above, and guarded: a machine where it can't be
compiled keeps the pixels-and-keys helper it had, and `hello` simply doesn't offer more.

Every reply from here is written as ASCII JSON (\u escapes), so nothing depends on the
console's code page. UI Automation calls go to other processes and a hung app would hang
the helper, so every walk runs on its own thread with a deadline.
#>
$script:Desk = $false
try {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, UIAutomationProvider, WindowsBase
    $deskRefs = @(
        # HashSet lives here on .NET Framework, and Add-Type doesn't reference it unasked.
        'System.Core',
        [System.Windows.Automation.AutomationElement].Assembly.Location,
        [System.Windows.Automation.ControlType].Assembly.Location,
        [System.Windows.Automation.Provider.IRawElementProviderSimple].Assembly.Location,
        [System.Windows.Rect].Assembly.Location
    )
    $deskSource = @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using Microsoft.Win32;

public static class PDesk {
    static readonly IntPtr MARK = new IntPtr(0x50524956);

    // ── JSON, ASCII only ─────────────────────────────────────────────────
    public static string Json(object v) { var sb = new StringBuilder(); Write(sb, v); return sb.ToString(); }

    static void Write(StringBuilder sb, object v) {
        if (v == null) { sb.Append("null"); return; }
        string s = v as string;
        if (s != null) { Str(sb, s); return; }
        if (v is bool) { sb.Append((bool)v ? "true" : "false"); return; }
        if (v is int || v is long || v is short || v is uint) { sb.Append(Convert.ToInt64(v).ToString(CultureInfo.InvariantCulture)); return; }
        if (v is double || v is float) {
            double d = Convert.ToDouble(v);
            if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("null"); else sb.Append(d.ToString("R", CultureInfo.InvariantCulture));
            return;
        }
        var dict = v as IDictionary;
        if (dict != null) {
            sb.Append('{');
            bool first = true;
            foreach (DictionaryEntry kv in dict) {
                if (!first) sb.Append(',');
                first = false;
                Str(sb, Convert.ToString(kv.Key, CultureInfo.InvariantCulture));
                sb.Append(':');
                Write(sb, kv.Value);
            }
            sb.Append('}');
            return;
        }
        var list = v as IEnumerable;
        if (list != null) {
            sb.Append('[');
            bool first = true;
            foreach (object x in list) { if (!first) sb.Append(','); first = false; Write(sb, x); }
            sb.Append(']');
            return;
        }
        Str(sb, Convert.ToString(v, CultureInfo.InvariantCulture));
    }

    static void Str(StringBuilder sb, string s) {
        sb.Append('"');
        foreach (char c in s) {
            if (c == '"') sb.Append("\\\"");
            else if (c == '\\') sb.Append("\\\\");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\t') sb.Append("\\t");
            else if (c < 0x20 || c > 0x7e) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        sb.Append('"');
    }

    static Dictionary<string, object> Obj() { return new Dictionary<string, object>(); }

    // ── Win32 ────────────────────────────────────────────────────────────
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFOEX {
        public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
    }
    [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT { public int length, flags, showCmd; public POINT minPos, maxPos; public RECT normal; }
    [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }
    [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
    [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

    public delegate bool WinProc(IntPtr h, IntPtr l);
    delegate bool MonProc(IntPtr m, IntPtr hdc, ref RECT r, IntPtr d);
    [DllImport("user32.dll")] static extern bool EnumWindows(WinProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, WinProc cb, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonProc cb, IntPtr d);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr m, ref MONITORINFOEX i);
    [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr m, int type, out uint x, out uint y);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] static extern bool GetWindowPlacement(IntPtr h, ref WINDOWPLACEMENT p);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int hh, uint flags);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] static extern short VkKeyScan(char c);
    [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT r, int size);
    [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetWindowFlag(IntPtr h, int attr, out int v, int size);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr h, int flags, StringBuilder buf, ref int size);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    // ── Displays ─────────────────────────────────────────────────────────
    // The same ids, and the same PHYSICAL pixels, as PComp.Monitors: this process is
    // per-monitor DPI aware, so every rectangle below is already in device pixels.
    public class Screen { public string Id; public RECT Full, Work; public bool Primary; public double Scale = 1; }

    public static List<Screen> Screens() {
        var found = new List<Screen>();
        MonProc cb = delegate(IntPtr m, IntPtr hdc, ref RECT r, IntPtr d) {
            var info = new MONITORINFOEX();
            info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
            if (!GetMonitorInfo(m, ref info)) return true;
            var s = new Screen();
            s.Id = info.szDevice; s.Full = info.rcMonitor; s.Work = info.rcWork; s.Primary = (info.dwFlags & 1) != 0;
            try { uint dx, dy; if (GetDpiForMonitor(m, 0, out dx, out dy) == 0 && dx > 0) s.Scale = dx / 96.0; } catch {}
            found.Add(s);
            return true;
        };
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero);
        return found;
    }

    static Screen PickScreen(List<Screen> all, string id) {
        foreach (var s in all) if (!string.IsNullOrEmpty(id) && s.Id == id) return s;
        if (!string.IsNullOrEmpty(id)) return null;
        foreach (var s in all) if (s.Primary) return s;
        return all.Count > 0 ? all[0] : null;
    }

    static int W(RECT r) { return r.Right - r.Left; }
    static int H(RECT r) { return r.Bottom - r.Top; }
    static RECT Rc(int l, int t, int r, int b) { var x = new RECT(); x.Left = l; x.Top = t; x.Right = r; x.Bottom = b; return x; }
    static RECT Cut(RECT a, RECT b) { return Rc(Math.Max(a.Left, b.Left), Math.Max(a.Top, b.Top), Math.Min(a.Right, b.Right), Math.Min(a.Bottom, b.Bottom)); }
    static long Shared(RECT a, RECT b) { var c = Cut(a, b); return W(c) > 0 && H(c) > 0 ? (long)W(c) * H(c) : 0; }

    static Screen Holding(RECT r, List<Screen> all) {
        Screen best = null; long most = 0;
        foreach (var s in all) { long a = Shared(s.Full, r); if (a > most) { most = a; best = s; } }
        if (best != null) return best;
        return PickScreen(all, null);
    }

    /// A box in display-local device pixels, the space the protocol speaks.
    static Dictionary<string, object> Box(Screen d, RECT r) {
        var o = Obj();
        o["x"] = r.Left - d.Full.Left; o["y"] = r.Top - d.Full.Top; o["w"] = W(r); o["h"] = H(r);
        return o;
    }

    // ── Apps and windows ─────────────────────────────────────────────────
    public class AppInfo { public int Pid; public string Process = ""; public string Name = ""; public string Path; }
    static readonly Dictionary<int, AppInfo> appCache = new Dictionary<int, AppInfo>();

    /// A process by its executable: the file name stands in for a bundle id (what
    /// consequence.ts and browser.ts match on), its description for the name a person uses.
    public static AppInfo App(int pid) {
        lock (appCache) { AppInfo hit; if (appCache.TryGetValue(pid, out hit)) return hit; }
        var a = new AppInfo();
        a.Pid = pid;
        IntPtr h = OpenProcess(0x1000, false, pid); // QUERY_LIMITED_INFORMATION: allowed even for elevated processes
        if (h != IntPtr.Zero) {
            try { var sb = new StringBuilder(1024); int n = sb.Capacity; if (QueryFullProcessImageName(h, 0, sb, ref n)) a.Path = sb.ToString(); }
            finally { CloseHandle(h); }
        }
        if (a.Path != null) a.Process = System.IO.Path.GetFileNameWithoutExtension(a.Path);
        else { try { a.Process = Process.GetProcessById(pid).ProcessName; } catch {} }
        string desc = null;
        if (a.Path != null) { try { desc = FileVersionInfo.GetVersionInfo(a.Path).FileDescription; } catch {} }
        a.Name = desc != null && desc.Trim().Length > 0 ? desc.Trim() : a.Process;
        lock (appCache) { if (appCache.Count > 300) appCache.Clear(); appCache[pid] = a; }
        return a;
    }

    static Dictionary<string, object> AppJson(AppInfo a, string name) {
        var o = Obj();
        o["pid"] = a.Pid; o["bundleId"] = a.Process; o["name"] = name ?? a.Name;
        return o;
    }

    static string TextOf(IntPtr h) { var sb = new StringBuilder(512); GetWindowText(h, sb, sb.Capacity); return sb.ToString(); }
    static string ClassOf(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, sb.Capacity); return sb.ToString(); }
    static bool Cloaked(IntPtr h) { int v; return DwmGetWindowFlag(h, 14, out v, 4) == 0 && v != 0; }
    static int PidOf(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return (int)p; }

    /// The visible frame: GetWindowRect includes the invisible resize border Windows 10 and
    /// 11 draw round every window, which would put every placed window ~7px off.
    public static RECT Frame(IntPtr h) {
        RECT r;
        if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0 && W(r) > 0) return r;
        GetWindowRect(h, out r);
        return r;
    }

    /// Store apps draw inside a frame of ApplicationFrameHost's; the app is the process of the window within.
    static int RealPid(IntPtr h, int pid) {
        if (!string.Equals(App(pid).Process, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase)) return pid;
        int found = pid;
        EnumChildWindows(h, delegate(IntPtr c, IntPtr l) { int p = PidOf(c); if (p != 0 && p != pid) { found = p; return false; } return true; }, IntPtr.Zero);
        return found;
    }

    public class Win { public IntPtr H; public int Pid; public AppInfo App; public string AppName, Title, Cls; public RECT R; public bool Min, Max, Full, Owned; }

    static Win Describe(IntPtr h, List<Screen> screens) {
        var w = new Win();
        w.H = h; w.Title = TextOf(h); w.Cls = ClassOf(h);
        int raw = PidOf(h);
        w.Pid = RealPid(h, raw);
        w.App = App(w.Pid);
        // A Store app's frame is named for the app ("Calculator"); its process may not be.
        w.AppName = w.Pid != raw && w.Title.Length > 0 ? w.Title : w.App.Name;
        w.Min = IsIconic(h);
        w.Max = IsZoomed(h);
        if (w.Min) { var p = new WINDOWPLACEMENT(); p.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT)); GetWindowPlacement(h, ref p); w.R = p.normal; }
        else w.R = Frame(h);
        if (!w.Min && !w.Max && screens != null) {
            var s = Holding(w.R, screens);
            w.Full = s != null && Math.Abs(w.R.Left - s.Full.Left) <= 1 && Math.Abs(w.R.Top - s.Full.Top) <= 1 && Math.Abs(w.R.Right - s.Full.Right) <= 1 && Math.Abs(w.R.Bottom - s.Full.Bottom) <= 1;
        }
        return w;
    }

    /// Every app window, front first (EnumWindows goes top to bottom). Left out: tool and
    /// overlay windows (Copilot's own bar is one), the desktop and taskbar, other virtual
    /// desktops' and suspended Store apps' windows (cloaked), and owned pop-ups unless
    /// `owned` and they are dialogs with a title bar.
    public static List<Win> Windows(bool owned) {
        var list = new List<Win>();
        var screens = Screens();
        EnumWindows(delegate(IntPtr h, IntPtr l) {
            if (!IsWindowVisible(h) || Cloaked(h)) return true;
            int ex = GetWindowLong(h, -20), st = GetWindowLong(h, -16);
            bool appWindow = (ex & 0x40000) != 0;
            if (!appWindow && ((ex & 0x80) != 0 || (ex & 0x08000000) != 0)) return true; // TOOLWINDOW, NOACTIVATE
            bool isOwned = GetWindow(h, 4) != IntPtr.Zero && !appWindow;
            if (isOwned && (!owned || (st & 0x00C00000) != 0x00C00000)) return true;
            string cls = ClassOf(h);
            if (cls == "Progman" || cls == "WorkerW" || cls == "Shell_TrayWnd" || cls == "Shell_SecondaryTrayWnd") return true;
            if (TextOf(h).Length == 0) return true;
            var w = Describe(h, screens);
            w.Owned = isOwned;
            if (W(w.R) < 60 || H(w.R) < 40) return true;
            list.Add(w);
            return true;
        }, IntPtr.Zero);
        return list;
    }

    static IntPtr Root(IntPtr h) { IntPtr r = GetAncestor(h, 2); return r == IntPtr.Zero ? h : r; }

    /// The window a person is working in: the one in front, or what owns it when that is a
    /// bubble, a menu or a dialog of the same app. `popup` is that one, if so.
    static IntPtr MainOf(IntPtr h, out IntPtr popup) {
        popup = IntPtr.Zero;
        if (h == IntPtr.Zero) return h;
        h = Root(h);
        int pid = PidOf(h);
        IntPtr cur = h;
        for (int i = 0; i < 6; i++) {
            IntPtr o = GetWindow(cur, 4);
            if (o == IntPtr.Zero || PidOf(o) != pid || !IsWindowVisible(o)) break;
            cur = o;
        }
        if (cur != h) popup = h;
        return cur;
    }

    static bool OwnedBy(IntPtr h, IntPtr main) {
        IntPtr cur = h;
        for (int i = 0; i < 6; i++) { cur = GetWindow(cur, 4); if (cur == IntPtr.Zero) return false; if (cur == main) return true; }
        return false;
    }

    /// Windows of the same app above `main`: open menus, bubbles and dialogs. They are what
    /// the last click opened, so they are read first.
    static List<IntPtr> Above(IntPtr main) {
        var outList = new List<IntPtr>();
        int pid = PidOf(main);
        EnumWindows(delegate(IntPtr h, IntPtr l) {
            if (h == main) return false;
            if (outList.Count >= 4 || !IsWindowVisible(h) || Cloaked(h) || PidOf(h) != pid) return true;
            if (ClassOf(h) == "#32768" || OwnedBy(h, main)) { var f = Frame(h); if (W(f) >= 8 && H(f) >= 8) outList.Add(h); }
            return true;
        }, IntPtr.Zero);
        return outList;
    }

    static IntPtr TopWindowOf(int pid) {
        foreach (var w in Windows(false)) if (w.Pid == pid || PidOf(w.H) == pid) return w.H;
        return IntPtr.Zero;
    }

    public static string FrontApp() {
        IntPtr popup;
        IntPtr main = MainOf(GetForegroundWindow(), out popup);
        if (main == IntPtr.Zero) return "{}";
        var w = Describe(main, null);
        return Json(AppJson(w.App, w.AppName));
    }

    /// Bring a window to the front. Windows lets only the process that had the last input
    /// take the foreground, so this one sends an empty, marked input first (what PowerToys
    /// does), then falls back to borrowing the foreground thread's input state.
    public static bool Activate(IntPtr h) {
        if (IsIconic(h)) ShowWindow(h, 9);
        if (Root(GetForegroundWindow()) == h) return true;
        var i = new INPUT[1];
        i[0].type = 0;
        i[0].u.mi.dwExtraInfo = MARK;
        SendInput(1, i, Marshal.SizeOf(typeof(INPUT)));
        SetForegroundWindow(h);
        if (Root(GetForegroundWindow()) != h) {
            uint ignored;
            uint fg = GetWindowThreadProcessId(GetForegroundWindow(), out ignored), me = GetCurrentThreadId();
            bool attached = fg != me && AttachThreadInput(me, fg, true);
            BringWindowToTop(h);
            SetForegroundWindow(h);
            if (attached) AttachThreadInput(me, fg, false);
        }
        for (int n = 0; n < 15 && Root(GetForegroundWindow()) != h; n++) Thread.Sleep(20);
        return Root(GetForegroundWindow()) == h;
    }

    static Dictionary<string, object> WinJson(Win w, List<Screen> screens) {
        var o = Obj();
        o["pid"] = w.Pid; o["app"] = w.AppName; o["title"] = Clip(w.Title, 80) ?? ""; o["w"] = W(w.R); o["h"] = H(w.R);
        if (w.Min) o["minimized"] = true;
        if (w.Full) o["fullscreen"] = true;
        if (!w.Min) {
            var d = Holding(w.R, screens);
            if (d != null) { o["display"] = d.Id; o["x"] = w.R.Left - d.Full.Left; o["y"] = w.R.Top - d.Full.Top; }
        }
        return o;
    }

    public static string WindowsJson() {
        var screens = Screens();
        var list = new List<object>();
        foreach (var w in Windows(true)) { if (list.Count >= 40) break; list.Add(WinJson(w, screens)); }
        var o = Obj(); o["windows"] = list;
        return Json(o);
    }

    // ── Words ────────────────────────────────────────────────────────────
    public static string Fold(string s) {
        if (s == null) return "";
        var sb = new StringBuilder();
        foreach (char c in s.Normalize(NormalizationForm.FormD)) if (CharUnicodeInfo.GetUnicodeCategory(c) != UnicodeCategory.NonSpacingMark) sb.Append(c);
        return sb.ToString().Normalize(NormalizationForm.FormC).ToLowerInvariant().Trim();
    }

    static List<string> Words(string s) {
        var outList = new List<string>();
        var cur = new StringBuilder();
        foreach (char c in Fold(s)) {
            if (char.IsLetterOrDigit(c)) cur.Append(c);
            else if (cur.Length > 0) { outList.Add(cur.ToString()); cur.Length = 0; }
        }
        if (cur.Length > 0) outList.Add(cur.ToString());
        return outList;
    }

    static bool Subset(List<string> want, List<string> have) { foreach (var x in want) if (!have.Contains(x)) return false; return true; }
    static bool StartsWith(List<string> have, List<string> want) { if (want.Count > have.Count) return false; for (int i = 0; i < want.Count; i++) if (have[i] != want[i]) return false; return true; }

    public static string Clip(string s, int n) {
        if (s == null) return null;
        s = s.Replace("\r", " ").Replace("\n", " ").Trim();
        if (s.Length == 0) return null;
        return s.Length > n ? s.Substring(0, n) + "\u2026" : s;
    }

    // ── Placing windows ──────────────────────────────────────────────────
    static Win PickWindow(string name, List<Win> windows) {
        var want = Words(name);
        if (want.Count == 0) return null;
        string joined = string.Join("", want.ToArray());
        foreach (var w in windows) if (string.Join("", Words(w.AppName).ToArray()) == joined || Fold(w.App.Process) == joined) return w;
        foreach (var w in windows) if (string.Join("", Words(w.Title).ToArray()) == joined) return w;
        foreach (var w in windows) if (Subset(want, Words(w.AppName))) return w;
        foreach (var w in windows) { var all = Words(w.AppName); all.AddRange(Words(w.Title)); if (Subset(want, all)) return w; }
        return null;
    }

    static readonly Dictionary<string, double[]> PLACES = new Dictionary<string, double[]> {
        { "left", new double[] { 0, 0, 0.5, 1 } }, { "right", new double[] { 0.5, 0, 0.5, 1 } },
        { "top", new double[] { 0, 0, 1, 0.5 } }, { "bottom", new double[] { 0, 0.5, 1, 0.5 } },
        { "top_left", new double[] { 0, 0, 0.5, 0.5 } }, { "top_right", new double[] { 0.5, 0, 0.5, 0.5 } },
        { "bottom_left", new double[] { 0, 0.5, 0.5, 0.5 } }, { "bottom_right", new double[] { 0.5, 0.5, 0.5, 0.5 } },
        { "left_third", new double[] { 0, 0, 1.0 / 3, 1 } }, { "middle_third", new double[] { 1.0 / 3, 0, 1.0 / 3, 1 } },
        { "right_third", new double[] { 2.0 / 3, 0, 1.0 / 3, 1 } },
        { "left_two_thirds", new double[] { 0, 0, 2.0 / 3, 1 } }, { "right_two_thirds", new double[] { 1.0 / 3, 0, 2.0 / 3, 1 } },
    };
    static readonly string[] MOVES = { "center", "bigger", "smaller", "move_left", "move_right", "move_up", "move_down" };

    static RECT Target(string to, RECT r, RECT area) {
        double[] p;
        int aw = W(area), ah = H(area);
        if (PLACES.TryGetValue(to, out p)) {
            int x = area.Left + (int)Math.Round(aw * p[0]), y = area.Top + (int)Math.Round(ah * p[1]);
            return Rc(x, y, x + (int)Math.Round(aw * p[2]), y + (int)Math.Round(ah * p[3]));
        }
        int w = W(r), h = H(r), cx = r.Left + w / 2, cy = r.Top + h / 2;
        int nx = r.Left, ny = r.Top;
        if (to == "bigger") { w = (int)(w * 1.25); h = (int)(h * 1.25); }
        else if (to == "smaller") { w = Math.Max(320, (int)(w * 0.8)); h = Math.Max(240, (int)(h * 0.8)); }
        w = Math.Min(aw, w); h = Math.Min(ah, h);
        if (to == "center") { nx = area.Left + (aw - w) / 2; ny = area.Top + (ah - h) / 2; }
        else if (to == "bigger" || to == "smaller") { nx = cx - w / 2; ny = cy - h / 2; }
        else if (to == "move_left") nx = r.Left - (int)(aw * 0.15);
        else if (to == "move_right") nx = r.Left + (int)(aw * 0.15);
        else if (to == "move_up") ny = r.Top - (int)(ah * 0.15);
        else if (to == "move_down") ny = r.Top + (int)(ah * 0.15);
        // Wholly on the screen, or starting at its edge when it is bigger than the screen.
        nx = Math.Max(area.Left, Math.Min(nx, area.Right - w));
        ny = Math.Max(area.Top, Math.Min(ny, area.Bottom - h));
        return Rc(nx, ny, nx + w, ny + h);
    }

    /// Put the window's VISIBLE frame at `want`: SetWindowPos speaks in the outer rectangle,
    /// invisible borders included.
    static void SetFrame(IntPtr h, RECT want) {
        RECT wr; GetWindowRect(h, out wr);
        RECT fr = Frame(h);
        int l = fr.Left - wr.Left, t = fr.Top - wr.Top, r = wr.Right - fr.Right, b = wr.Bottom - fr.Bottom;
        SetWindowPos(h, IntPtr.Zero, want.Left - l, want.Top - t, W(want) + l + r, H(want) + t + b, 0x0004 | 0x0010);
    }

    static bool Near(RECT a, RECT b) { return Math.Abs(a.Left - b.Left) < 12 && Math.Abs(a.Top - b.Top) < 12 && Math.Abs(W(a) - W(b)) < 12 && Math.Abs(H(a) - H(b)) < 12; }
    static bool Same(RECT a, RECT b) { return Math.Abs(a.Left - b.Left) < 2 && Math.Abs(a.Top - b.Top) < 2 && Math.Abs(W(a) - W(b)) < 2 && Math.Abs(H(a) - H(b)) < 2; }

    /// Move, size, show or put away one window. Nothing in it is clicked or typed.
    /// `skip`: Privateer's own processes, never what "this window" means but nameable.
    public static string PlaceWindow(string name, string to, int[] skip) {
        var skipSet = new HashSet<int>(skip ?? new int[0]);
        if (to == "show_desktop") {
            var apps = new HashSet<int>();
            foreach (var w in Windows(false)) {
                if (w.Min || skipSet.Contains(w.Pid) || skipSet.Contains(PidOf(w.H))) continue;
                ShowWindow(w.H, 6);
                apps.Add(w.Pid);
            }
            var r = Obj(); r["hid"] = apps.Count;
            return Json(r);
        }
        var all = Windows(true);
        Win found = null;
        if (!string.IsNullOrEmpty(name)) found = PickWindow(name, all);
        else foreach (var w in all) if (!w.Min && !w.Owned && !skipSet.Contains(w.Pid) && !skipSet.Contains(PidOf(w.H))) { found = w; break; }
        if (found == null) {
            var names = new List<string>();
            foreach (var w in all) {
                if (names.Count >= 12) break;
                names.Add(w.Title.Length == 0 || w.Title == w.AppName ? w.AppName : w.AppName + " (" + Clip(w.Title, 40) + ")");
            }
            throw new Exception((string.IsNullOrEmpty(name) ? "there is no window in front" : "no open window matches \"" + name + "\"") +
                ". Open windows: " + (names.Count == 0 ? "none" : string.Join(", ", names.ToArray())));
        }
        var screens = Screens();
        if (to == "minimize") {
            ShowWindow(found.H, 6);
            for (int n = 0; n < 40 && !IsIconic(found.H); n++) Thread.Sleep(40);
            if (!IsIconic(found.H)) throw new Exception(found.AppName + " would not minimise that window");
            return Placed(found.H, screens, null);
        }
        if (to == "hide") {
            foreach (var w in all) if (w.Pid == found.Pid && !w.Min) ShowWindow(w.H, 6);
            var more = Obj(); more["hidden"] = true;
            return Placed(found.H, screens, more);
        }
        if (to != "front" && to != "fullscreen" && to != "fill" && to != "next_display" && !PLACES.ContainsKey(to) && Array.IndexOf(MOVES, to) < 0)
            throw new Exception("\"" + to + "\" is not a place for a window");
        if (IsIconic(found.H)) ShowWindow(found.H, 9);
        Activate(found.H);
        if (to == "front") return Placed(found.H, screens, null);
        // Windows has no full screen of its own for a window (F11 is each app's); maximised
        // is the nearest thing every app has.
        if (to == "fullscreen" || to == "fill") { ShowWindow(found.H, 3); Thread.Sleep(120); return Placed(found.H, screens, null); }
        if (IsZoomed(found.H)) { ShowWindow(found.H, 9); Thread.Sleep(150); }
        RECT was = Frame(found.H);
        var here = Holding(was, screens);
        if (here == null) throw new Exception("this machine reports no displays");
        RECT want;
        if (to == "next_display") {
            if (screens.Count < 2) throw new Exception("there is only one display");
            int i = screens.IndexOf(here);
            RECT a = here.Work, b = screens[(i + 1) % screens.Count].Work;
            int nw = Math.Min(W(b), (int)((double)W(was) / W(a) * W(b))), nh = Math.Min(H(b), (int)((double)H(was) / H(a) * H(b)));
            int nx = b.Left + (int)((double)(was.Left - a.Left) / W(a) * W(b)), ny = b.Top + (int)((double)(was.Top - a.Top) / H(a) * H(b));
            nx = Math.Max(b.Left, Math.Min(nx, b.Right - nw)); ny = Math.Max(b.Top, Math.Min(ny, b.Bottom - nh));
            want = Rc(nx, ny, nx + nw, ny + nh);
        } else {
            want = Target(to, was, here.Work);
        }
        SetFrame(found.H, want);
        // Arriving on a display of another scale, the window rescales itself once it is
        // there, so it is set again: the second time it stays.
        Thread.Sleep(60);
        if (!Near(Frame(found.H), want)) SetFrame(found.H, want);
        bool exact = false;
        for (int n = 0; n < 10; n++) { if (Near(Frame(found.H), want)) { exact = true; break; } Thread.Sleep(50); }
        RECT now = Frame(found.H);
        if (Same(now, was) && !exact) throw new Exception(found.AppName + " does not let that window be moved or resized");
        Dictionary<string, object> limited = null;
        if (!exact) { limited = Obj(); limited["limited"] = true; }
        return Placed(found.H, screens, limited);
    }

    static string Placed(IntPtr h, List<Screen> screens, Dictionary<string, object> more) {
        var w = WinJson(Describe(h, screens), screens);
        if (more != null) foreach (var kv in more) w[kv.Key] = kv.Value;
        var o = Obj(); o["window"] = w;
        return Json(o);
    }

    /// If one of `pids` (Privateer itself) is in front, put the window the person was in
    /// before back in front of it.
    public static bool Aside(int[] pids) {
        var set = new HashSet<int>(pids ?? new int[0]);
        IntPtr popup;
        IntPtr fg = MainOf(GetForegroundWindow(), out popup);
        if (fg == IntPtr.Zero || (!set.Contains(PidOf(fg)) && !set.Contains(RealPid(fg, PidOf(fg))))) return true;
        foreach (var w in Windows(false)) {
            if (w.Min || w.Owned || set.Contains(w.Pid) || set.Contains(PidOf(w.H))) continue;
            Activate(w.H);
            return !set.Contains(PidOf(GetForegroundWindow()));
        }
        return false;
    }

    // ── Opening things ───────────────────────────────────────────────────
    static readonly Regex BROWSERS = new Regex(@"^(chrome|chromium|msedge|firefox|brave|vivaldi|opera|librewolf|zen|waterfox|floorp|thorium)$", RegexOptions.IgnoreCase);
    static bool IsBrowser(string process) { return process != null && BROWSERS.IsMatch(process); }

    /// The browser someone means by "the browser": the one in front, else the one nearest the front.
    static IntPtr FrontBrowser() {
        IntPtr popup;
        IntPtr main = MainOf(GetForegroundWindow(), out popup);
        if (main != IntPtr.Zero && IsBrowser(App(PidOf(main)).Process)) return main;
        foreach (var w in Windows(false)) if (!w.Owned && IsBrowser(w.App.Process)) return w.H;
        return IntPtr.Zero;
    }

    static void ShellOpen(string what, string args) {
        // Through the shell, never CreateProcess with this process's handles: a browser that
        // inherited this helper's stdout would hold the protocol pipe open after it exits.
        var psi = new ProcessStartInfo(what);
        psi.UseShellExecute = true;
        if (args != null) psi.Arguments = args;
        Process.Start(psi);
    }

    public static IntPtr Foreground() { return GetForegroundWindow(); }

    /// Wait until something other than `before` is in front (and, if asked, a browser).
    public static void WaitFront(IntPtr before, int ms, bool browser) {
        var clock = Stopwatch.StartNew();
        while (clock.ElapsedMilliseconds < ms) {
            IntPtr popup;
            IntPtr now = MainOf(GetForegroundWindow(), out popup);
            if (now != IntPtr.Zero && now != before && (!browser || IsBrowser(App(PidOf(now)).Process))) { Thread.Sleep(150); return; }
            Thread.Sleep(40);
        }
    }

    static string DefaultBrowserExe() {
        try {
            string progId = null;
            using (var k = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice")) {
                if (k != null) progId = k.GetValue("ProgId") as string;
            }
            if (progId == null) return null;
            using (var k = Registry.ClassesRoot.OpenSubKey(progId + @"\shell\open\command")) {
                string cmd = k == null ? null : k.GetValue("") as string;
                if (cmd == null) return null;
                cmd = cmd.Trim();
                if (cmd.StartsWith("\"")) { int e = cmd.IndexOf('"', 1); return e > 1 ? cmd.Substring(1, e - 1) : null; }
                int sp = cmd.IndexOf(' ');
                return sp > 0 ? cmd.Substring(0, sp) : cmd;
            }
        } catch { return null; }
    }

    public static string OpenUrl(string url) {
        Uri u;
        if (!Uri.TryCreate(url, UriKind.Absolute, out u) || (u.Scheme != "http" && u.Scheme != "https") || string.IsNullOrEmpty(u.Host))
            throw new Exception("only http and https addresses can be opened");
        IntPtr popup;
        IntPtr before = MainOf(GetForegroundWindow(), out popup);
        AppInfo front = before == IntPtr.Zero ? null : App(PidOf(before));
        // Someone working in one browser does not want the page in another. AbsoluteUri is
        // escaped: no quote or space in it can end the argument early.
        if (front != null && IsBrowser(front.Process) && front.Path != null) ShellOpen(front.Path, "\"" + u.AbsoluteUri + "\"");
        else ShellOpen(u.AbsoluteUri, null);
        WaitFront(before, 4000, true);
        return OpenedJson();
    }

    public static string OpenBrowser() {
        IntPtr b = FrontBrowser();
        if (b != IntPtr.Zero) { Activate(b); return OpenedJson(); }
        string exe = DefaultBrowserExe();
        if (exe == null || !File.Exists(exe)) throw new Exception("no browser was found on this computer");
        IntPtr popup;
        IntPtr before = MainOf(GetForegroundWindow(), out popup);
        ShellOpen(exe, null);
        WaitFront(before, 8000, true);
        return OpenedJson();
    }

    /// What opening RUNS something rather than showing it. Folders and documents only, as on
    /// the Mac: "open this file" must never quietly mean "run this program".
    static readonly HashSet<string> RUNS = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        ".exe", ".com", ".scr", ".pif", ".bat", ".cmd", ".ps1", ".ps1xml", ".ps2", ".ps2xml", ".psc1", ".psc2", ".psd1", ".psm1",
        ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".wsc", ".ws", ".hta", ".msi", ".msp", ".mst", ".msu", ".msix", ".msixbundle",
        ".appx", ".appxbundle", ".appinstaller", ".application", ".appref-ms", ".cpl", ".msc", ".lnk", ".url", ".website", ".scf",
        ".reg", ".inf", ".ins", ".isp", ".jar", ".jnlp", ".chm", ".hlp", ".gadget", ".settingcontent-ms", ".library-ms",
        ".search-ms", ".searchconnector-ms", ".diagcab", ".xbap", ".xll", ".sct", ".shb", ".shs", ".py", ".pyw", ".pyz", ".pyzw",
        ".pl", ".rb", ".sh", ".bash", ".rdp", ".vhd", ".vhdx", ".iso", ".img", ".mde", ".mdb", ".ade", ".adp", ".crt", ".cer", ".der",
        ".theme", ".themepack", ".deskthemepack", ".wsb", ".cab", ".mof", ".job", ".tmp"
    };

    public static string OpenPath(string path) {
        string p = (path ?? "").Trim();
        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (p == "~") p = home;
        else if (p.StartsWith("~/") || p.StartsWith("~\\")) p = home + "\\" + p.Substring(2);
        // A network path is a connection to another machine, and opening one offers this
        // person's Windows sign-in to it.
        if (p.StartsWith("\\\\") || p.StartsWith("//")) throw new Exception("only folders and documents on this computer can be opened, not network paths");
        string full;
        try { full = System.IO.Path.GetFullPath(p.Replace('/', '\\')); } catch { throw new Exception("that is not a path on this computer"); }
        if (full.StartsWith("\\\\")) throw new Exception("only folders and documents on this computer can be opened, not network paths");
        IntPtr popup;
        IntPtr before = MainOf(GetForegroundWindow(), out popup);
        if (Directory.Exists(full)) ShellOpen(full, null);
        else if (File.Exists(full)) {
            if (RUNS.Contains(System.IO.Path.GetExtension(full))) throw new Exception("only folders and documents can be opened this way, not something that could run");
            ShellOpen(full, null);
        } else throw new Exception("there is nothing at " + full);
        WaitFront(before, 4000, false);
        return OpenedJson();
    }

    /// Launch something found in the Start menu (an AppsFolder id or a shortcut there).
    public static string Launch(string target) {
        IntPtr popup;
        IntPtr before = MainOf(GetForegroundWindow(), out popup);
        ShellOpen(target, null);
        WaitFront(before, 8000, false);
        return OpenedJson();
    }

    /// An app already running, by the name a person would use: brought to the front.
    public static string FindRunning(string name) {
        var want = Words(System.Text.RegularExpressions.Regex.Replace(name ?? "", @"\.exe$", "", RegexOptions.IgnoreCase));
        if (want.Count == 0) return null;
        string joined = string.Join("", want.ToArray());
        foreach (var w in Windows(false)) {
            if (w.Owned) continue;
            if (string.Join("", Words(w.AppName).ToArray()) == joined || Fold(w.App.Process) == joined) { Activate(w.H); return OpenedJson(); }
        }
        return null;
    }

    static string OpenedJson() {
        string app = FrontApp();
        return app == "{}" ? "{}" : "{\"app\":" + app + "}";
    }

    /// Diagnostics, on stderr: the client shows them only with PRIVATEER_COMPUTER_DEBUG=1,
    /// because they carry window class names from whatever is on screen.
    static void Note(string s) { try { Console.Error.WriteLine("privateer-computer: " + s); } catch {} }

    // ── Keys ─────────────────────────────────────────────────────────────
    /// The key for a character on the person's own layout, and the shift it needs (bit 1),
    /// or -1. So ctrl+/ and ctrl+plus mean the same keys a person would press here.
    public static int KeyFor(char c) { return VkKeyScan(c); }

    // ── UI Automation ────────────────────────────────────────────────────
    delegate T Work<T>();

    /// Run `f` on a thread of its own and give up waiting after `ms`. A UI Automation call
    /// is answered by the other app, and an app that hangs must not hang this helper.
    static T Within<T>(int ms, Work<T> f, out bool late) where T : class {
        T result = null;
        Exception err = null;
        var t = new Thread(delegate() { try { result = f(); } catch (Exception e) { err = e; } }, 16 * 1024 * 1024);
        t.IsBackground = true;
        t.SetApartmentState(ApartmentState.MTA);
        t.Start();
        late = !t.Join(ms);
        if (late) return null;
        if (err != null) throw new Exception(err.Message);
        return result;
    }

    class N {
        public ControlType T; public string Name, Lct, Help, Value;
        public bool HasR; public RECT R;
        public bool Enabled = true, Focus, Pwd, Focusable, Editable;
        public int Toggle = -1, Selected = -1; public double Range = double.NaN;
        public List<N> Kids = new List<N>(); public N Up;
        public AutomationElement E;
    }

    /// What a text box holds when it offers no value, only its text (Notepad's, Word's, a
    /// multi-line edit's): asked live, of the box itself.
    static string LiveText(N n) {
        if (n.E == null || n.Pwd) return null;
        var e = n.E;
        bool late;
        return Within<string>(800, delegate() {
            object pat;
            if (!e.TryGetCurrentPattern(TextPattern.Pattern, out pat)) return null;
            return ((TextPattern)pat).DocumentRange.GetText(100000);
        }, out late);
    }

    static readonly AutomationProperty[] PROPS = {
        AutomationElement.ControlTypeProperty, AutomationElement.NameProperty, AutomationElement.BoundingRectangleProperty,
        AutomationElement.IsEnabledProperty, AutomationElement.HasKeyboardFocusProperty, AutomationElement.IsPasswordProperty,
        AutomationElement.IsKeyboardFocusableProperty, AutomationElement.LocalizedControlTypeProperty, AutomationElement.HelpTextProperty,
        ValuePattern.ValueProperty, ValuePattern.IsReadOnlyProperty, TogglePattern.ToggleStateProperty,
        SelectionItemPattern.IsSelectedProperty, RangeValuePattern.ValueProperty,
    };

    static CacheRequest Request(System.Windows.Automation.Condition filter, AutomationElementMode mode) {
        var cr = new CacheRequest();
        foreach (var p in PROPS) cr.Add(p);
        cr.TreeFilter = filter;
        cr.TreeScope = TreeScope.Element | TreeScope.Descendants;
        cr.AutomationElementMode = mode;
        return cr;
    }

    static object Prop(AutomationElement e, AutomationProperty p, bool cached) {
        try {
            object v = cached ? e.GetCachedPropertyValue(p, true) : e.GetCurrentPropertyValue(p, true);
            return v == AutomationElement.NotSupported ? null : v;
        } catch { return null; }
    }

    static RECT ToRect(Rect r) {
        return Rc((int)Math.Round(r.Left), (int)Math.Round(r.Top), (int)Math.Round(r.Right), (int)Math.Round(r.Bottom));
    }

    /// One element's properties, from the cache (a walk) or asked live (inspect).
    static N Read(AutomationElement e, bool cached) {
        var n = new N();
        n.T = Prop(e, AutomationElement.ControlTypeProperty, cached) as ControlType ?? ControlType.Custom;
        n.Name = Prop(e, AutomationElement.NameProperty, cached) as string;
        n.Lct = Prop(e, AutomationElement.LocalizedControlTypeProperty, cached) as string;
        n.Help = Prop(e, AutomationElement.HelpTextProperty, cached) as string;
        object r = Prop(e, AutomationElement.BoundingRectangleProperty, cached);
        if (r is Rect) {
            var rr = (Rect)r;
            if (!rr.IsEmpty && rr.Width > 0 && rr.Height > 0 && !double.IsInfinity(rr.Left)) { n.HasR = true; n.R = ToRect(rr); }
        }
        object b;
        b = Prop(e, AutomationElement.IsEnabledProperty, cached); if (b is bool) n.Enabled = (bool)b;
        b = Prop(e, AutomationElement.HasKeyboardFocusProperty, cached); if (b is bool) n.Focus = (bool)b;
        b = Prop(e, AutomationElement.IsPasswordProperty, cached); if (b is bool) n.Pwd = (bool)b;
        b = Prop(e, AutomationElement.IsKeyboardFocusableProperty, cached); if (b is bool) n.Focusable = (bool)b;
        n.Value = Prop(e, ValuePattern.ValueProperty, cached) as string;
        b = Prop(e, ValuePattern.IsReadOnlyProperty, cached); n.Editable = n.Value != null && b is bool && !(bool)b;
        b = Prop(e, TogglePattern.ToggleStateProperty, cached); if (b is ToggleState) n.Toggle = (int)(ToggleState)b;
        b = Prop(e, SelectionItemPattern.IsSelectedProperty, cached); if (b is bool) n.Selected = (bool)b ? 1 : 0;
        b = Prop(e, RangeValuePattern.ValueProperty, cached); if (b is double) n.Range = (double)b;
        return n;
    }

    static N Snap(AutomationElement e, N up, ref int budget, int depth) {
        var n = Read(e, true);
        n.Up = up;
        n.E = e;
        if (depth >= 200 || budget <= 0) return n;
        AutomationElementCollection kids = null;
        try { kids = e.CachedChildren; } catch {}
        if (kids == null) return n;
        foreach (AutomationElement k in kids) {
            if (--budget <= 0) break;
            n.Kids.Add(Snap(k, n, ref budget, depth + 1));
        }
        return n;
    }

    /// A window's tree in ONE round trip: the other app builds the whole cached subtree,
    /// where asking element by element was thousands of calls on a busy page.
    static N Tree(IntPtr hwnd, bool onlyShown, int ms, out bool late) {
        System.Windows.Automation.Condition filter = onlyShown
            ? (System.Windows.Automation.Condition)new AndCondition(Automation.ControlViewCondition, new PropertyCondition(AutomationElement.IsOffscreenProperty, false))
            : Automation.ControlViewCondition;
        var clock = Stopwatch.StartNew();
        // Full, not None: a text box that holds its words only as text is asked for them live.
        // Most of the time for the whole window at once; what is left goes to its parts.
        N tree = Within<N>(ms * 3 / 5, delegate() {
            var root = AutomationElement.FromHandle(hwnd).GetUpdatedCache(Request(filter, AutomationElementMode.Full));
            int budget = 20000;
            return Snap(root, null, ref budget, 0);
        }, out late);
        if (late) {
            // Explorer on a busy machine: its folder tree alone can take seconds, and giving up
            // on the whole window returned nothing at all, not even the files in view.
            AutomationElement root = null;
            try { root = AutomationElement.FromHandle(hwnd); } catch {}
            bool cut = false;
            if (root != null) tree = Split(root, null, filter, clock, ms, 0, ref cut);
            Note("tree of " + ClassOf(hwnd) + ": " + clock.ElapsedMilliseconds + " ms, " + (tree == null ? "gave up" : cut ? "in parts, some left out" : "in parts"));
            late = tree == null || cut;
            return tree;
        }
        Note("tree of " + ClassOf(hwnd) + ": " + clock.ElapsedMilliseconds + " ms");
        return tree;
    }

    /// One part of a window in the time left: whole if it answers in time, else the part itself
    /// and its parts one by one, so a slow pane costs only itself.
    static N Split(AutomationElement e, N up, System.Windows.Automation.Condition filter, Stopwatch clock, long until, int level, ref bool cut) {
        long left = until - clock.ElapsedMilliseconds;
        if (left < 80) { cut = true; return null; }
        bool late;
        N whole = null;
        try {
            whole = Within<N>((int)Math.Min(left, Math.Max(300, left / 2)), delegate() {
                var c = e.GetUpdatedCache(Request(filter, AutomationElementMode.Full));
                int b = 20000;
                return Snap(c, up, ref b, 0);
            }, out late);
        } catch { return null; }
        if (whole != null) return whole;
        if (!late) return null;
        left = until - clock.ElapsedMilliseconds;
        if (level >= 6 || left < 80) { cut = true; return null; }
        var cr = Request(filter, AutomationElementMode.Full);
        cr.TreeScope = TreeScope.Element | TreeScope.Children;
        N self = null;
        try {
            self = Within<N>((int)Math.Min(left, 800), delegate() {
                int b = 5000;
                return Snap(e.GetUpdatedCache(cr), up, ref b, 0);
            }, out late);
        } catch { return null; }
        if (self == null) { cut = true; return null; }
        var parts = self.Kids;
        self.Kids = new List<N>();
        foreach (var k in parts) {
            // A part that did not answer still stands, without what is inside it.
            N got = until - clock.ElapsedMilliseconds < 80 ? null : Split(k.E, self, filter, clock, until, level + 1, ref cut);
            if (got == null) { cut = true; k.Up = self; self.Kids.Add(k); } else self.Kids.Add(got);
        }
        return self;
    }

    static bool IsHeading(N n) { return n.Lct != null && n.Lct.IndexOf("heading", StringComparison.OrdinalIgnoreCase) >= 0; }
    static bool IsDialog(N n) {
        if (n.T == ControlType.Window) return true;
        string l = (n.Lct ?? "").ToLowerInvariant();
        return l == "dialog" || l == "alert dialog" || l == "alertdialog";
    }

    static double scale = 1;

    /// The role the model sees: the macOS names without "AX", so one vocabulary serves both.
    /// Null for what is not a control.
    static string RoleOf(N n, bool inPage, bool browser) {
        var t = n.T;
        if (t == ControlType.Button) return "Button";
        if (t == ControlType.SplitButton) return "MenuButton";
        if (t == ControlType.Hyperlink) return "Link";
        // A box in a web page tall enough for more than one line: chat composers, which send on Return.
        if (t == ControlType.Edit) return inPage && n.HasR && H(n.R) / scale >= 44 ? "TextArea" : "TextField";
        if (t == ControlType.Document) return !inPage && !browser && (n.Editable || (n.Focusable && n.Value == null)) ? "TextArea" : null;
        if (t == ControlType.ComboBox) return "ComboBox";
        if (t == ControlType.CheckBox) return "CheckBox";
        if (t == ControlType.RadioButton) return "RadioButton";
        if (t == ControlType.MenuItem) return n.Up != null && n.Up.T == ControlType.MenuBar ? "MenuBarItem" : "MenuItem";
        if (t == ControlType.TabItem) return "Tab";
        if (t == ControlType.Slider) return "Slider";
        if (t == ControlType.Spinner) return "Incrementor";
        // Explorer's files, Settings' pages, search results: rows that are pressed. In a web
        // page a list item is usually just a bullet, so only one that takes the keyboard.
        if (t == ControlType.ListItem) return !inPage || n.Focusable ? "ListItem" : null;
        if (t == ControlType.TreeItem) return !inPage || n.Focusable ? "TreeItem" : null;
        if (t == ControlType.DataItem) return !inPage || n.Focusable ? "Row" : null;
        return null;
    }

    /// What anything is called, for what is not a control: never "Document", which reads as a field.
    static string PlainRole(N n, bool browser) {
        if (n.T == ControlType.Document) return browser ? "WebArea" : "Group";
        string s = n.T.ProgrammaticName ?? "";
        int dot = s.LastIndexOf('.');
        return dot >= 0 ? s.Substring(dot + 1) : s;
    }

    static bool IsEntry(N n) { return n.T == ControlType.Edit || n.T == ControlType.ComboBox || n.T == ControlType.Document; }

    /// The words a person would use for this control. Never the value of a password field.
    static string LabelOf(N n) {
        string s = Clip(n.Name, 80);
        if (s != null) return s;
        if (IsEntry(n)) { s = Clip(n.Help, 80); if (s != null) return s; }
        else if (!n.Pwd && n.T != ControlType.Hyperlink) { s = Clip(n.Value, 80); if (s != null) return s; }
        s = Clip(n.Help, 80);
        if (s != null) return s;
        for (int i = 0; i < n.Kids.Count && i < 4; i++) {
            s = Clip(n.Kids[i].Name, 80);
            if (s != null) return s;
        }
        return null;
    }

    /// What a field holds or a control is set to. Never a password's. A long field is read by
    /// its end: in a terminal or a chat that is the news.
    static string ValueOf(N n) {
        if (n.Pwd) return null;
        var t = n.T;
        if (IsEntry(n)) {
            if (n.Value == null) return null;
            string v = n.Value.Trim();
            return v.Length > 1500 ? v.Substring(v.Length - 1500) : v;
        }
        if (n.Toggle >= 0 && (t == ControlType.CheckBox || t == ControlType.Button)) return n.Toggle == 1 ? "on" : n.Toggle == 0 ? "off" : "mixed";
        if (n.Selected >= 0 && (t == ControlType.RadioButton || t == ControlType.TabItem)) return n.Selected == 1 ? "on" : "off";
        if (t == ControlType.Slider || t == ControlType.Spinner) return double.IsNaN(n.Range) ? Clip(n.Value, 60) : n.Range.ToString(CultureInfo.InvariantCulture);
        return null;
    }

    /// An address worth showing: no password in it, and no long query.
    public static string ShortUrl(string s, int limit) {
        if (string.IsNullOrEmpty(s)) return null;
        Uri u;
        if (!Uri.TryCreate(s.Trim(), UriKind.Absolute, out u)) return null;
        string scheme = u.Scheme.ToLowerInvariant();
        string outS;
        if (scheme == "http" || scheme == "https" || scheme == "file") {
            outS = scheme + "://" + u.Authority + u.AbsolutePath;
            string q = u.Query;
            if (q.Length > 81) q = "?\u2026";
            outS += q;
            string f = u.Fragment;
            if (f.Length > 0 && f.Length <= 61) outS += f;
        } else if (scheme == "about" || scheme == "chrome" || scheme == "edge" || scheme == "brave") {
            outS = s.Trim();
        } else {
            return scheme + ":";
        }
        return outS.Length > limit ? outS.Substring(0, limit) + "\u2026" : outS;
    }

    /// A tab's title without what Chrome adds to it, which changes by itself.
    static string TabTitle(string t) {
        string plain = Regex.Replace(t ?? "", @" - [^-]{3,40} - [\d.,]+\s?[KMG]B$", "");
        return Clip(plain, 60) ?? "";
    }

    class Visit { public N Node; public RECT Clip; public bool InPage, InControl, InDialog; }
    static Visit V(N n, RECT clip, bool inPage, bool inControl, bool inDialog) {
        var v = new Visit(); v.Node = n; v.Clip = clip; v.InPage = inPage; v.InControl = inControl; v.InDialog = inDialog; return v;
    }

    class Reading {
        public Screen D; public bool Browser, Texts;
        public List<Dictionary<string, object>> Out = new List<Dictionary<string, object>>();
        public List<object> Words = new List<object>();
        public List<Dictionary<string, object>> Tabs = new List<Dictionary<string, object>>();
        public List<Visit> Pages = new List<Visit>();
        public int WordCount, LiveReads; public string Dialog;
    }

    /// List one element and return what to look at inside it.
    static List<Visit> Take(Reading g, Visit v) {
        var none = new List<Visit>();
        N n = v.Node;
        // The minimise, maximise and close buttons have names, but `window` does what they do:
        // left in, they headed every list of every app.
        if (n.T == ControlType.TitleBar || n.T == ControlType.ScrollBar) return none;
        bool inControl = v.InControl, inDialog = v.InDialog;
        if (n.HasR) {
            if (Shared(n.R, v.Clip) == 0) return none;
            if (W(n.R) < 2 || H(n.R) < 2) return none;
        }
        if (g.Browser && !v.InPage) {
            if (n.T == ControlType.Document) { g.Pages.Add(v); return none; }
            if (n.T == ControlType.TabItem) {
                var tab = Obj();
                tab["title"] = TabTitle(n.Name);
                if (n.Selected == 1) tab["active"] = true;
                if (n.HasR) foreach (var kv in Box(g.D, n.R)) tab[kv.Key] = kv.Value;
                g.Tabs.Add(tab);
                return none;
            }
        }
        if (n.Up != null && IsDialog(n)) {
            inDialog = true;
            if (g.Dialog == null) g.Dialog = Clip(n.Name, 80) ?? "";
        }
        if (n.HasR) {
            RECT seen = Cut(n.R, v.Clip);
            string role = RoleOf(n, v.InPage, g.Browser);
            if (role != null) {
                var item = Box(g.D, seen);
                item["role"] = role;
                string label = LabelOf(n);
                if (label != null) { item["label"] = label; inControl = true; }
                if (n.Pwd) item["secure"] = true;
                if (!n.Enabled) item["disabled"] = true;
                if (n.Focus) item["focused"] = true;
                if (inDialog) item["dialog"] = true;
                if (n.T == ControlType.Hyperlink && g.Browser) { string u = ShortUrl(n.Value, 160); if (u != null) item["url"] = u; }
                if (g.Texts) {
                    string val = ValueOf(n);
                    if (val == null && n.Value == null && IsEntry(n) && !n.Pwd && g.LiveReads < 3 && (n.Focus || role == "TextArea")) {
                        g.LiveReads++;
                        n.Value = LiveText(n);
                        val = ValueOf(n);
                    }
                    if (!string.IsNullOrEmpty(val) && val != label) item["value"] = val;
                }
                g.Out.Add(item);
            } else if (g.Texts && !inControl && (v.InPage || inDialog || !g.Browser) && n.T == ControlType.Text) {
                // Not the browser's own words: its status bubble comes and goes and looked like the page answering.
                string t = Clip(n.Name, 600);
                if (g.WordCount < 12000 && t != null) {
                    var w = Box(g.D, seen);
                    w["text"] = t;
                    g.Words.Add(w);
                    g.WordCount += t.Length;
                    inControl = true; // what is inside it says the same words again
                }
            }
        }
        // A closed drop-down in a page holds its options: they are not on screen.
        if (n.T == ControlType.ComboBox && v.InPage) return none;
        RECT clip = v.Clip;
        if (n.HasR && (n.T == ControlType.Document || n.T == ControlType.List || n.T == ControlType.Tree || n.T == ControlType.DataGrid)) clip = Cut(n.R, v.Clip);
        var kids = new List<Visit>();
        foreach (var k in n.Kids) kids.Add(V(k, clip, v.InPage, inControl, inDialog));
        return kids;
    }

    static readonly HashSet<int> primed = new HashSet<int>();

    static bool HasPage(N n) {
        if (n.T == ControlType.Document && n.Kids.Count > 0) return true;
        foreach (var k in n.Kids) if (HasPage(k)) return true;
        return false;
    }

    const int CHROME_CONTROLS = 30;

    /// The controls of the window in front (or of `pid`'s), the words on it, and for a
    /// browser its page, address and tabs. Labels, titles and addresses are DATA.
    public static string Elements(string displayId, int max, int budgetMs, bool texts, int pid) {
        var screens = Screens();
        var d = PickScreen(screens, displayId);
        if (d == null) throw new Exception("no such display");
        IntPtr popup = IntPtr.Zero, main;
        if (pid > 0) main = TopWindowOf(pid);
        else main = MainOf(GetForegroundWindow(), out popup);
        if (main == IntPtr.Zero) return "{\"elements\":[]}";
        var win = Describe(main, screens);
        max = Math.Max(1, Math.Min(400, max));
        var g = new Reading();
        g.D = d; g.Texts = texts; g.Browser = IsBrowser(win.App.Process);
        scale = d.Scale > 0 ? d.Scale : 1;
        var clock = Stopwatch.StartNew();
        // All or nothing per window, so generous: Explorer took over a second for one folder on
        // a hosted runner, and giving up returned no list at all.
        int limit = g.Browser ? Math.Max(2500, Math.Min(5000, budgetMs * 6)) : Math.Max(3500, Math.Min(5000, budgetMs * 8));
        bool truncated = false, late;

        // A browser builds its accessibility tree the first time something asks for it.
        N tree = Tree(main, true, limit, out late);
        if (late) truncated = true;
        if (g.Browser && tree != null && primed.Add(win.Pid)) {
            for (int i = 0; i < 6 && !HasPage(tree) && clock.ElapsedMilliseconds < 2000; i++) {
                Thread.Sleep(250);
                N again = Tree(main, true, limit, out late);
                if (again != null) { tree = again; truncated = late; }
            }
        }
        if (tree == null) truncated = true;

        // What the last click opened first, then the window itself, breadth first, as a person scans it.
        var queue = new List<Visit>();
        foreach (IntPtr h in Above(main)) {
            int left = limit - (int)clock.ElapsedMilliseconds;
            if (left < 200) { truncated = true; break; }
            N t = Tree(h, true, left, out late);
            if (late) truncated = true;
            if (t == null) continue;
            bool menu = t.T == ControlType.Menu || ClassOf(h) == "#32768";
            if (!menu && g.Dialog == null) g.Dialog = Clip(t.Name ?? TextOf(h), 80) ?? "";
            queue.Add(V(t, Frame(h), false, false, !menu));
        }
        if (tree != null) queue.Add(V(tree, Frame(main), false, false, false));
        int head = 0;
        while (head < queue.Count) {
            if (!g.Browser && g.Out.Count >= max) { truncated = true; break; }
            var visit = queue[head++];
            int had = g.Out.Count;
            queue.AddRange(Take(g, visit));
            // Enough of the browser's own controls: from here only the page and the tabs matter.
            if (g.Browser && had >= CHROME_CONTROLS && g.Out.Count > had) g.Out.RemoveRange(had, g.Out.Count - had);
        }

        var result = Obj();
        if (g.Browser) {
            var chrome = g.Out;
            foreach (var e in chrome) if (!e.ContainsKey("dialog")) e["bar"] = true;
            g.Out = new List<Dictionary<string, object>>();
            g.Pages.Sort(delegate(Visit x, Visit y) { return Shared(y.Node.R, y.Clip).CompareTo(Shared(x.Node.R, x.Clip)); });
            foreach (var p in g.Pages) {
                // Depth first, so the list reads down the page as a person would.
                var stack = new List<Visit>();
                var first = Take(g, V(p.Node, p.Clip, true, false, p.InDialog));
                for (int i = first.Count - 1; i >= 0; i--) stack.Add(first[i]);
                while (stack.Count > 0) {
                    if (g.Out.Count >= max * 3) { truncated = true; break; }
                    var visit = stack[stack.Count - 1];
                    stack.RemoveAt(stack.Count - 1);
                    var kids = Take(g, visit);
                    for (int i = kids.Count - 1; i >= 0; i--) stack.Add(kids[i]);
                }
            }
            if (g.Out.Count > max) {
                // A crowded page: keep the fields, the buttons and whatever is in a dialog; let
                // go of the unnamed and then the last of the links.
                truncated = true;
                var order = new List<int>();
                for (int i = 0; i < g.Out.Count; i++) order.Add(i);
                var outs = g.Out;
                order.Sort(delegate(int x, int y) { int c = Rank(outs[x]).CompareTo(Rank(outs[y])); return c != 0 ? c : x.CompareTo(y); });
                var keep = new HashSet<int>(order.GetRange(0, max));
                var kept = new List<Dictionary<string, object>>();
                for (int i = 0; i < outs.Count; i++) if (keep.Contains(i)) kept.Add(outs[i]);
                g.Out = kept;
            }
            chrome.AddRange(g.Out);
            g.Out = chrome;
            var bs = Obj();
            bs["tabs"] = g.Tabs.Count > 40 ? g.Tabs.GetRange(0, 40) : g.Tabs;
            if (g.Tabs.Count > 40) bs["moreTabs"] = g.Tabs.Count - 40;
            if (g.Pages.Count > 0) {
                N page = g.Pages[0].Node;
                string pu = ShortUrl(page.Value, 300);
                if (pu != null) bs["url"] = pu;
                string pt = Clip(page.Name, 120);
                if (pt != null) bs["title"] = pt;
            }
            result["browser"] = bs;
        }
        result["elements"] = g.Out;
        result["app"] = AppJson(win.App, win.AppName);
        if (texts) result["texts"] = g.Words;
        var others = new List<object>();
        var seenApps = new HashSet<string>();
        foreach (var w in Windows(false)) {
            if (others.Count >= 15) break;
            if (w.Pid == win.Pid || !seenApps.Add(w.AppName)) continue;
            others.Add(w.AppName.Length > 40 ? w.AppName.Substring(0, 40) : w.AppName);
        }
        result["others"] = others;
        string title = Clip(win.Title, 80);
        if (title != null) result["window"] = title;
        var at = Holding(win.R, screens);
        if (at != null) result["display"] = at.Id;
        if (g.Dialog != null) result["dialog"] = g.Dialog;
        if (truncated) result["truncated"] = true;
        return Json(result);
    }

    static int Rank(Dictionary<string, object> e) {
        if (e.ContainsKey("dialog") || e.ContainsKey("focused")) return 0;
        string role = e["role"] as string;
        if (role == "TextField" || role == "TextArea" || role == "ComboBox") return 0;
        if (!e.ContainsKey("label")) return 3;
        return role == "Link" ? 2 : 1;
    }

    // ── Browsers: tabs and whole pages ───────────────────────────────────
    class OpenTab { public AutomationElement E; public IntPtr Win; public int Number; public string Title; public bool Active; }

    static void FindTabs(AutomationElement e, List<AutomationElement> into) {
        AutomationElementCollection kids = null;
        try { kids = e.CachedChildren; } catch {}
        if (kids == null) return;
        foreach (AutomationElement k in kids) {
            var t = Prop(k, AutomationElement.ControlTypeProperty, true) as ControlType;
            if (t == ControlType.Document) continue; // a web page's own tabs are not the browser's
            if (t == ControlType.TabItem) into.Add(k);
            else FindTabs(k, into);
        }
    }

    static List<OpenTab> OpenTabs(int pid) {
        var outList = new List<OpenTab>();
        var wins = new List<IntPtr>();
        foreach (var w in Windows(false)) if (!w.Owned && (w.Pid == pid || PidOf(w.H) == pid) && wins.Count < 12) wins.Add(w.H);
        for (int i = 0; i < wins.Count; i++) {
            IntPtr h = wins[i];
            bool late;
            var found = Within<List<AutomationElement>>(2500, delegate() {
                var filter = new OrCondition(
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
                var root = AutomationElement.FromHandle(h).GetUpdatedCache(Request(filter, AutomationElementMode.Full));
                var list = new List<AutomationElement>();
                FindTabs(root, list);
                return list;
            }, out late);
            if (found == null) continue;
            foreach (var e in found) {
                var t = new OpenTab();
                t.E = e; t.Win = h; t.Number = i + 1;
                t.Title = TabTitle(Prop(e, AutomationElement.NameProperty, true) as string);
                object sel = Prop(e, SelectionItemPattern.IsSelectedProperty, true);
                t.Active = sel is bool && (bool)sel;
                outList.Add(t);
            }
        }
        return outList;
    }

    static int BrowserPid(int pid) {
        if (pid > 0) return pid;
        IntPtr b = FrontBrowser();
        if (b == IntPtr.Zero) throw new Exception("no browser is open");
        return PidOf(b);
    }

    public static string Tabs(int pid) {
        int p = BrowserPid(pid);
        var list = new List<object>();
        foreach (var t in OpenTabs(p)) {
            if (list.Count >= 150) break;
            var o = Obj();
            o["title"] = t.Title; o["window"] = t.Number;
            if (t.Active) o["active"] = true;
            list.Add(o);
        }
        var r = Obj();
        r["app"] = AppJson(App(p), null);
        r["tabs"] = list;
        return Json(r);
    }

    /// Go to a tab by words of its title, in whichever window it is.
    public static string SwitchTab(string name, int pid) {
        int p = BrowserPid(pid);
        var want = Words(name);
        var all = OpenTabs(p);
        if (all.Count == 0) throw new Exception(App(p).Name + " does not say what tabs it has");
        if (want.Count == 0) throw new Exception("name the tab");
        string wantJoined = string.Join(" ", want.ToArray());
        for (int test = 0; test < 4; test++) {
            var hits = new List<OpenTab>();
            foreach (var t in all) {
                var words = Words(t.Title);
                bool ok = test == 0 ? string.Join(" ", words.ToArray()) == wantJoined
                    : test == 1 ? StartsWith(words, want)
                    : test == 2 ? Subset(want, words)
                    : string.Join(" ", words.ToArray()).Contains(wantJoined);
                if (ok) hits.Add(t);
            }
            var titles = new HashSet<string>();
            foreach (var t in hits) titles.Add(t.Title);
            // The same page open twice is not a question worth asking, different pages are.
            if (titles.Count > 1) {
                var names = new List<string>();
                foreach (var t in hits) { if (names.Count >= 8) break; names.Add("\"" + t.Title + "\""); }
                throw new Exception("more than one tab matches: " + string.Join(", ", names.ToArray()));
            }
            if (hits.Count == 0) continue;
            OpenTab hit = hits[0];
            foreach (var t in hits) if (t.Active) { hit = t; break; }
            if (!hit.Active) {
                bool late;
                object done = Within<object>(2500, delegate() {
                    object pat;
                    if (hit.E.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat)) { ((SelectionItemPattern)pat).Select(); return (object)true; }
                    if (hit.E.TryGetCurrentPattern(InvokePattern.Pattern, out pat)) { ((InvokePattern)pat).Invoke(); return (object)true; }
                    return (object)false;
                }, out late);
                if (!(done is bool) || !(bool)done) throw new Exception("that tab could not be pressed");
            }
            if (pid <= 0) Activate(hit.Win);
            for (int n = 0; n < 30; n++) {
                object sel = null;
                try { sel = Prop(hit.E, SelectionItemPattern.IsSelectedProperty, false); } catch {}
                if (sel is bool && (bool)sel) { var r = Obj(); r["title"] = hit.Title; return Json(r); }
                Thread.Sleep(50);
            }
            throw new Exception("the browser did not switch to that tab");
        }
        var list = new List<string>();
        foreach (var t in all) { if (list.Count >= 30) break; list.Add("\"" + t.Title + "\""); }
        throw new Exception("no open tab matches \"" + name + "\". Tabs: " + string.Join(", ", list.ToArray()));
    }

    /// The window's page: the biggest web document showing in it.
    static AutomationElement PageOf(IntPtr h, out string url, out string title) {
        url = null; title = null;
        bool late;
        AutomationElement best = null;
        string bu = null, bt = null;
        for (int attempt = 0; attempt < 7; attempt++) {
            var docs = Within<List<AutomationElement>>(2500, delegate() {
                var root = AutomationElement.FromHandle(h).GetUpdatedCache(
                    Request(new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document), AutomationElementMode.Full));
                var list = new List<AutomationElement>();
                var stack = new List<AutomationElement>();
                stack.Add(root);
                while (stack.Count > 0) {
                    var e = stack[stack.Count - 1];
                    stack.RemoveAt(stack.Count - 1);
                    if (Prop(e, AutomationElement.ControlTypeProperty, true) as ControlType == ControlType.Document) list.Add(e);
                    AutomationElementCollection kids = null;
                    try { kids = e.CachedChildren; } catch {}
                    if (kids != null) foreach (AutomationElement k in kids) stack.Add(k);
                }
                return list;
            }, out late);
            best = null;
            long most = -1;
            RECT frame = Frame(h);
            if (docs != null) foreach (var e in docs) {
                object r = Prop(e, AutomationElement.BoundingRectangleProperty, true);
                long area = r is Rect && !((Rect)r).IsEmpty ? Shared(ToRect((Rect)r), frame) : 0;
                if (area > most) { most = area; best = e; }
            }
            if (best == null) return null;
            bu = Prop(best, ValuePattern.ValueProperty, true) as string;
            bt = Prop(best, AutomationElement.NameProperty, true) as string;
            // Built the first time it is asked for: give it a moment to fill.
            AutomationElement firstChild = null;
            var b = best;
            try { firstChild = Within<AutomationElement>(1000, delegate() { return TreeWalker.RawViewWalker.GetFirstChild(b); }, out late); } catch {}
            if (firstChild != null) break;
            Thread.Sleep(250);
        }
        url = bu; title = bt;
        return best;
    }

    class PageText {
        public List<string> Lines = new List<string>();
        public StringBuilder Line = new StringBuilder();
        public int Size, Limit = 200000;
        public bool Cut;
        public Uri Here;
    }

    static void Flush(PageText p) {
        string t = Regex.Replace(p.Line.ToString(), @"\s+", " ").Trim(' ', '|');
        p.Line.Length = 0;
        if (t.Length == 0 || t == "-") return;
        p.Lines.Add(t);
        p.Size += t.Length + 1;
    }

    /// Links within the site by their path alone: the site is said once, at the top.
    static string Address(PageText p, string href) {
        string s = ShortUrl(href, 120);
        if (s == null) return "";
        Uri u;
        if (p.Here != null && Uri.TryCreate(href, UriKind.Absolute, out u) && u.Scheme == p.Here.Scheme && u.Authority == p.Here.Authority) {
            string origin = u.Scheme + "://" + u.Authority;
            if (s.StartsWith(origin)) return s.Length == origin.Length ? "/" : s.Substring(origin.Length);
        }
        return s;
    }

    static void Kids(PageText p, N n, int depth, bool inCell) { foreach (var k in n.Kids) PageVisit(p, k, depth + 1, inCell); }

    /// The whole page as lines: headings as "## ...", links as [words](address), fields and
    /// buttons named in braces. A password is never read.
    static void PageVisit(PageText p, N n, int depth, bool inCell) {
        if (p.Cut) return;
        if (p.Size > p.Limit || depth > 150) { p.Cut = true; return; }
        var t = n.T;
        if (t == ControlType.Text) {
            if (IsHeading(n)) {
                Flush(p);
                p.Line.Append("## ");
                if (!string.IsNullOrEmpty(n.Name)) p.Line.Append(n.Name); else Kids(p, n, depth, true);
                Flush(p);
                return;
            }
            if (!string.IsNullOrEmpty(n.Name)) p.Line.Append(n.Name); else Kids(p, n, depth, true);
            return;
        }
        if (t == ControlType.Hyperlink) {
            string label = Clip(n.Name, 200) ?? Clip(LabelOf(n), 200);
            if (label == null) { Kids(p, n, depth, inCell); return; }
            string a = n.Value != null ? Address(p, n.Value) : "";
            p.Line.Append(a.Length > 0 ? "[" + label + "](" + a + ")" : label);
            return;
        }
        if (t == ControlType.Image) {
            string alt = Clip(n.Name, 120);
            if (alt != null) p.Line.Append(" (image: " + alt + ") ");
            return;
        }
        if (t == ControlType.ListItem && !n.Focusable) {
            Flush(p);
            p.Line.Append("- ");
            Kids(p, n, depth, true);
            // Browsers give the list's own mark as text: "- \u2022 First point" reads "- First point".
            string item = p.Line.ToString();
            var mark = Regex.Match(item, @"^- \s*(?:[\u2022\u25E6\u25AA\u25AB\u25CF\u25CB\u25A0\u25A1\u2023\u2043\u2219\u00B7]\s*|[*\u2013\u2014-]\s+)");
            if (mark.Success) { p.Line.Length = 0; p.Line.Append("- ").Append(item.Substring(mark.Length)); }
            Flush(p);
            return;
        }
        if (t == ControlType.Table || t == ControlType.DataGrid) {
            Flush(p);
            foreach (var row in n.Kids) {
                Flush(p);
                if (row.Kids.Count == 0) PageVisit(p, row, depth + 1, true);
                bool first = true;
                foreach (var cell in row.Kids) {
                    if (!first) p.Line.Append(" | ");
                    first = false;
                    PageVisit(p, cell, depth + 2, true);
                }
                Flush(p);
            }
            return;
        }
        string role = RoleOf(n, true, true);
        if (role != null) {
            string label = LabelOf(n);
            string value = ValueOf(n);
            p.Line.Append(" {").Append(role.ToLowerInvariant());
            if (label != null) p.Line.Append(" \"").Append(label).Append('"');
            if (value != null && value != label) p.Line.Append(" = \"").Append(Clip(value, 300) ?? "").Append('"');
            if (!n.Enabled) p.Line.Append(", greyed out");
            p.Line.Append("} ");
            return;
        }
        if (inCell) { p.Line.Append(' '); Kids(p, n, depth, true); return; }
        Flush(p);
        Kids(p, n, depth, false);
        Flush(p);
    }

    /// The page in front, read whole, what is scrolled out of view included. Nothing moves.
    public static string Page(int pid) {
        IntPtr h = pid > 0 ? TopWindowOf(pid) : FrontBrowser();
        if (h == IntPtr.Zero) throw new Exception("no browser is open");
        var win = Describe(h, null);
        string url, title;
        AutomationElement doc = PageOf(h, out url, out title);
        if (doc == null) throw new Exception("the browser is not showing a page that can be read");
        var p = new PageText();
        Uri here;
        if (url != null && Uri.TryCreate(url, UriKind.Absolute, out here)) p.Here = here;
        bool late;
        N tree = Within<N>(4500, delegate() {
            var c = doc.GetUpdatedCache(Request(Automation.RawViewCondition, AutomationElementMode.None));
            int budget = 80000;
            return Snap(c, null, ref budget, 0);
        }, out late);
        if (tree != null) { foreach (var k in tree.Kids) PageVisit(p, k, 0, false); Flush(p); }
        else p.Cut = true;
        // Too big to walk in time, or a page that is all text and no structure: its text as one.
        if (tree == null || p.Lines.Count < 2) {
            string all = Within<string>(3000, delegate() {
                object pat;
                if (!doc.TryGetCurrentPattern(TextPattern.Pattern, out pat)) return null;
                return ((TextPattern)pat).DocumentRange.GetText(200000);
            }, out late);
            if (all != null) {
                var lines = new List<string>();
                foreach (var raw in all.Split('\n')) { string s = Regex.Replace(raw, @"\s+", " ").Trim(); if (s.Length > 0) lines.Add(s); }
                if (lines.Count > p.Lines.Count) { p.Lines = lines; p.Cut = all.Length >= 200000; }
            }
        }
        var r = Obj();
        r["lines"] = p.Lines;
        r["app"] = AppJson(win.App, win.AppName);
        string su = ShortUrl(url, 300);
        if (su != null) r["url"] = su;
        string st = Clip(title, 200);
        if (st != null) r["title"] = st;
        if (p.Cut) r["truncated"] = true;
        return Json(r);
    }

    // ── What is under a point, or has the keyboard ───────────────────────
    public static string Inspect(bool focused, int gx, int gy) {
        bool late;
        var r = Within<Dictionary<string, object>>(2500, delegate() {
            IntPtr hwnd;
            AutomationElement e;
            if (focused) { hwnd = GetForegroundWindow(); e = AutomationElement.FocusedElement; }
            else { var pt = new POINT(); pt.X = gx; pt.Y = gy; hwnd = WindowFromPoint(pt); e = AutomationElement.FromPoint(new System.Windows.Point(gx, gy)); }
            return DescribeElement(e, hwnd);
        }, out late);
        return Json(r ?? Obj());
    }

    /// One element and the nearest control round it (a click on a button's own text is a click on the button).
    static Dictionary<string, object> DescribeElement(AutomationElement start, IntPtr hwnd) {
        var o = Obj();
        IntPtr popup;
        IntPtr main = MainOf(hwnd, out popup);
        Win win = main != IntPtr.Zero ? Describe(main, null) : null;
        bool browser = win != null && IsBrowser(win.App.Process);
        var el = start;
        var walker = TreeWalker.ControlViewWalker;
        for (int i = 0; i < 5 && el != null; i++) {
            N n = Read(el, false);
            string role = RoleOf(n, browser, false);
            if (!o.ContainsKey("role") || role != null) {
                o["role"] = role ?? PlainRole(n, browser);
                string label = LabelOf(n);
                if (label != null) o["label"] = label; else o.Remove("label");
                if (n.Pwd) o["secure"] = true; else o.Remove("secure");
            }
            if (role != null) break;
            try { el = walker.GetParent(el); } catch { break; }
        }
        if (win != null) {
            o["app"] = AppJson(win.App, win.AppName);
            string t = Clip(win.Title, 80);
            if (t != null) o["window"] = t;
        }
        return o;
    }

    /// Scroll something of this name into view, the whole window searched. False when there
    /// is no such thing or it can't be brought into view.
    public static bool Reveal(string name) {
        string want = (name ?? "").Trim().TrimEnd('\u2026').Trim();
        if (want.Length == 0) return false;
        IntPtr popup;
        IntPtr main = MainOf(GetForegroundWindow(), out popup);
        if (main == IntPtr.Zero) return false;
        bool late;
        object r = Within<object>(2500, delegate() {
            var el = AutomationElement.FromHandle(main).FindFirst(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.NameProperty, want, PropertyConditionFlags.IgnoreCase));
            var walker = TreeWalker.ControlViewWalker;
            for (int i = 0; i < 5 && el != null; i++) {
                object pat;
                if (el.TryGetCurrentPattern(ScrollItemPattern.Pattern, out pat)) {
                    try { ((ScrollItemPattern)pat).ScrollIntoView(); return (object)true; } catch {}
                }
                el = walker.GetParent(el);
            }
            return (object)false;
        }, out late);
        return r is bool && (bool)r;
    }
}
'@
    Add-Compiled 'pdesk' $deskSource $deskRefs 'PDesk'
    $script:Desk = $true
} catch {
    [Console]::Error.WriteLine('privateer-computer: reading the screen is unavailable here: ' + $_.Exception.Message)
}

# ── Named keys ───────────────────────────────────────────────────────────────
# Only keys whose position is fixed. Letters and digits are here for CHORDS only
# (ctrl+s), where every application's shortcut table is written against the US
# position; literal characters go through TypeText, which is layout-independent.
#
# NAMED SO THAT NOTHING ELSE CAN BE: PowerShell variable names ignore case. These tables
# were $VK and $MODS, and the key handler's own $vk and $mods overwrote them on the first
# press, so every `key` action on Windows failed until this was found on a real machine.
$KeyCodes = @{
    'return' = 0x0D; 'enter' = 0x0D; 'tab' = 0x09; 'space' = 0x20
    'backspace' = 0x08; 'delete' = 0x2E; 'forwarddelete' = 0x2E
    'escape' = 0x1B; 'esc' = 0x1B
    'left' = 0x25; 'up' = 0x26; 'right' = 0x27; 'down' = 0x28
    'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pagedown' = 0x22
    'f1' = 0x70; 'f2' = 0x71; 'f3' = 0x72; 'f4' = 0x73; 'f5' = 0x74; 'f6' = 0x75
    'f7' = 0x76; 'f8' = 0x77; 'f9' = 0x78; 'f10' = 0x79; 'f11' = 0x7A; 'f12' = 0x7B
    'insert' = 0x2D; 'capslock' = 0x14; 'printscreen' = 0x2C; 'menu' = 0x5D; 'apps' = 0x5D
    # Zoom and the like. Physical keys, as every app's shortcut table has them.
    'plus' = 0xBB; 'equal' = 0xBB; 'minus' = 0xBD; 'comma' = 0xBC; 'period' = 0xBE
    'volumeup' = 0xAF; 'volumedown' = 0xAE; 'mute' = 0xAD; 'playpause' = 0xB3
}
$ModifierCodes = @{
    'ctrl' = 0x11; 'control' = 0x11
    'alt' = 0x12; 'option' = 0x12; 'opt' = 0x12
    'shift' = 0x10
    # cmd/meta/super map to the Windows key. Accepted so a model that learned "cmd+s"
    # on macOS does not silently send nothing here — though on Windows the useful
    # shortcut is almost always ctrl, which the tool description says.
    'cmd' = 0x5B; 'command' = 0x5B; 'meta' = 0x5B; 'super' = 0x5B; 'win' = 0x5B
}

function Get-Monitors {
    $out = @()
    foreach ($m in [PComp]::Monitors()) {
        $out += [ordered]@{
            id = $m.Id; label = $m.Label
            width = $m.W; height = $m.H
            scale = $m.Scale
            # Reported in the SAME physical pixels as width/height, because a
            # per-monitor-aware process is given physical pixels throughout. Still
            # informational only — the agent never converts through it.
            originX = $m.X; originY = $m.Y
            primary = $m.Primary
        }
    }
    return $out
}

function Get-Grants {
    # Windows gates neither screen capture nor synthetic input, so both are true. UIPI
    # can still swallow input aimed at an elevated window and cannot be detected
    # reliably — see the header; it is documented, not reported as a grant.
    $front = [PComp]::ForegroundPid()
    $name = $null
    $shown = $null
    if ($script:Desk) {
        # The app behind a Store app's frame, and the name a person knows it by.
        try {
            $app = [PDesk]::FrontApp() | ConvertFrom-Json
            if ($app.pid) { $front = [int]$app.pid; $name = [string]$app.bundleId; $shown = [string]$app.name }
        } catch { }
    }
    if (-not $name) { try { $name = (Get-Process -Id $front -ErrorAction Stop).ProcessName } catch { } }
    $out = [ordered]@{
        screen = $true
        input = $true
        secureInput = $false
        frontmostPid = $front
        # The process name, which is what stands in for a bundle id on this platform.
        frontmostBundleId = $name
    }
    if ($shown) { $out['frontmostName'] = $shown }
    return $out
}

function Write-Frame($obj) {
    # -Compress keeps it to ONE line (the client reads newline-delimited frames) and
    # -Depth 10 is required because ConvertTo-Json truncates at depth 2 by default,
    # which would silently empty the displays array.
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Depth 10 -Compress))
    [Console]::Out.Flush()
}

function Send-Ok($id, $fields) {
    $out = [ordered]@{ id = $id; ok = $true }
    if ($fields) { foreach ($k in $fields.Keys) { $out[$k] = $fields[$k] } }
    Write-Frame $out
}

function Send-Fail($id, $message) {
    Write-Frame ([ordered]@{ id = $id; ok = $false; error = $message })
}

# A reply whose fields PDesk already wrote as one JSON object: the id and ok go in front.
# ConvertTo-Json is slow on a long page and depth-limited, which is why the C# writes them.
function Send-Json($id, [string]$json) {
    $head = '{"id":' + $(if ($null -eq $id) { 'null' } else { ConvertTo-Json -InputObject $id -Compress }) + ',"ok":true'
    if ($json -and $json.Length -gt 2) { $head += ',' + $json.Substring(1) } else { $head += '}' }
    [Console]::Out.WriteLine($head)
    [Console]::Out.Flush()
}

function Get-Number($value, $default) { if ($null -eq $value) { return $default } return [int]$value }

function Get-Pids($value) {
    if ($null -eq $value) { return [int[]]@() }
    return [int[]]@($value | ForEach-Object { [int]$_ })
}

# An app by the name a person would use: one already running is brought forward, otherwise
# the Start menu's own list (Store apps included) is searched, the way the Mac helper looks
# in /Applications. Exact name first; else a whole word of one app's name ("Chrome").
function Open-App([string]$name) {
    $running = [PDesk]::FindRunning($name)
    if ($running) { return $running }
    $want = [PDesk]::Fold(($name -replace '\.exe$', ''))
    if (-not $want) { throw 'name an app to open' }
    $apps = @()
    try { $apps = @(Get-StartApps | ForEach-Object { [pscustomobject]@{ Name = [string]$_.Name; Target = 'shell:AppsFolder\' + $_.AppID } }) } catch { }
    if (-not $apps.Count) {
        # No StartLayout module (some Server editions): the Start menu's shortcuts themselves.
        $dirs = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs")
        $apps = @(Get-ChildItem -Path $dirs -Recurse -Filter *.lnk -ErrorAction SilentlyContinue |
            ForEach-Object { [pscustomobject]@{ Name = $_.BaseName; Target = $_.FullName } })
    }
    $exact = @($apps | Where-Object { [PDesk]::Fold($_.Name) -eq $want })
    $pick = $null
    if ($exact.Count -ge 1) { $pick = $exact[0] }
    else {
        $near = @($apps | Where-Object {
            $n = [PDesk]::Fold($_.Name)
            -not $n.StartsWith('uninstall') -and ((" $n " -replace '[^\p{L}\p{N}]+', ' ').Contains(" $want ") -or $n.StartsWith("$want "))
        })
        $names = @($near | ForEach-Object { $_.Name } | Select-Object -Unique)
        if ($names.Count -eq 1) { $pick = $near[0] }
        elseif ($names.Count -gt 1) { throw ('more than one app matches "' + $name + '": ' + (($names | Select-Object -First 8 | ForEach-Object { '"' + $_ + '"' }) -join ', ')) }
    }
    if (-not $pick) { throw ('no app called "' + $name + '" was found on this computer') }
    return [PDesk]::Launch($pick.Target)
}

if ($Version) { Write-Output 'privateer-computer 2'; exit 0 }

if ($Grants) {
    Write-Frame ([ordered]@{ ok = $true; grants = (Get-Grants); displays = @(Get-Monitors) })
    exit 0
}

if (-not $Serve) {
    [Console]::Error.WriteLine('usage: PrivateerComputer.ps1 -Serve | -Grants | -Version')
    exit 2
}

function Find-Monitor($id) {
    $all = [PComp]::Monitors()
    if ($null -eq $id -or $id -eq '') {
        $p = $all | Where-Object { $_.Primary } | Select-Object -First 1
        if ($p) { return $p }
        return ($all | Select-Object -First 1)
    }
    return ($all | Where-Object { $_.Id -eq $id } | Select-Object -First 1)
}

# UTF-8 both ways, whatever the console's code page. The client writes UTF-8; read through
# the console's own reader, "type café" arrived as "type cafÃ©". Our own writer rather than
# setting the console's output code page, which would change it for the terminal we share.
$utf8 = New-Object System.Text.UTF8Encoding($false)
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdoutWriter = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$stdoutWriter.AutoFlush = $true
[Console]::SetOut([System.IO.TextWriter]::Synchronized($stdoutWriter))

while ($null -ne ($line = $stdin.ReadLine())) {
    $line = $line.Trim()
    if ($line -eq '') { continue }

    $req = $null
    try { $req = $line | ConvertFrom-Json } catch { Send-Fail $null 'malformed request'; continue }
    $id = $req.id
    $op = [string]$req.op

    try {
        switch ($op) {
            'displays' { Send-Ok $id @{ displays = @(Get-Monitors) } }

            'grants' { Send-Ok $id @{ grants = (Get-Grants) } }

            # What this helper can do beyond the version-1 protocol. "exclude" is NOT
            # here: on Windows the overlay keeps itself out of captures (the shell sets
            # WDA_EXCLUDEFROMCAPTURE on its windows), so there is nothing to ask for.
            # "menu", "follow" and "exclude_pids" are the Mac's alone so far: Windows apps
            # mostly have no menu bar to search, and the overlay's window outline and a
            # capture that leaves Privateer out are not built here yet.
            'hello' {
                $features = @('jpeg', 'small', 'glide', 'watch', 'pointer_at')
                if ($script:Desk) { $features += @('elements', 'texts', 'inspect', 'browser', 'open', 'paths', 'windows', 'aside', 'reveal') }
                Send-Ok $id @{ version = 3; features = $features }
            }

            'elements' {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                Send-Json $id ([PDesk]::Elements([string]$req.display, (Get-Number $req.max 150), (Get-Number $req.budgetMs 400), [bool]$req.texts, (Get-Number $req.pid 0)))
            }

            'inspect' {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                if ($req.focused) { $t = [PDesk]::Inspect($true, 0, 0) }
                else {
                    $m = Find-Monitor $req.display
                    if (-not $m) { Send-Fail $id 'no such display'; continue }
                    $t = [PDesk]::Inspect($false, $m.X + [int]$req.x, $m.Y + [int]$req.y)
                }
                Send-Json $id ('{"target":' + $t + '}')
            }

            { $_ -in @('tabs', 'tab', 'page') } {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                $bpid = Get-Number $req.pid 0
                if ($op -eq 'tabs') { Send-Json $id ([PDesk]::Tabs($bpid)) }
                elseif ($op -eq 'tab') { Send-Json $id ([PDesk]::SwitchTab([string]$req.name, $bpid)) }
                else { Send-Json $id ([PDesk]::Page($bpid)) }
            }

            'open' {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                # Asks the system to open it; nothing is typed or clicked.
                if ($req.url) { Send-Json $id ([PDesk]::OpenUrl([string]$req.url)) }
                elseif ($req.browser) { Send-Json $id ([PDesk]::OpenBrowser()) }
                elseif ($req.path) { Send-Json $id ([PDesk]::OpenPath([string]$req.path)) }
                elseif ($req.app) { Send-Json $id (Open-App ([string]$req.app)) }
                else { Send-Fail $id 'nothing to open' }
            }

            'aside' {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                Send-Ok $id @{ aside = [PDesk]::Aside((Get-Pids $req.pids)) }
            }

            'windows' {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                Send-Json $id ([PDesk]::WindowsJson())
            }

            'window' {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                Send-Json $id ([PDesk]::PlaceWindow([string]$req.name, [string]$req.to, (Get-Pids $req.skip)))
            }

            'reveal' {
                if (-not $script:Desk) { Send-Fail $id ("unknown op `"" + $op + "`""); continue }
                Send-Ok $id @{ found = [PDesk]::Reveal([string]$req.name) }
            }

            'watch' { Send-Ok $id @{ watch = [PComp]::Watch([bool]$req.on) } }

            'pointer_at' {
                $c = [PComp]::Cursor()
                $hit = [PComp]::Monitors() | Where-Object { $c[0] -ge $_.X -and $c[0] -lt ($_.X + $_.W) -and $c[1] -ge $_.Y -and $c[1] -lt ($_.Y + $_.H) } | Select-Object -First 1
                if (-not $hit) { Send-Fail $id 'the pointer is on no display'; continue }
                Send-Ok $id @{ display = $hit.Id; x = $c[0] - $hit.X; y = $c[1] - $hit.Y }
            }

            'capture' {
                $m = Find-Monitor $req.display
                if (-not $m) { Send-Fail $id 'no such display'; continue }
                $tw = if ($req.targetWidth) { [int]$req.targetWidth } else { $m.W }
                $th = if ($req.targetHeight) { [int]$req.targetHeight } else { $m.H }
                $pw = if ($req.previewWidth) { [int]$req.previewWidth } else { 0 }
                $ph = if ($req.previewHeight) { [int]$req.previewHeight } else { 0 }
                $jpeg = 0
                if ([string]$req.format -eq 'jpeg') {
                    $q = if ($req.quality) { [double]$req.quality } else { 0.8 }
                    $jpeg = [int][Math]::Max(30, [Math]::Min(95, [Math]::Round($q * 100)))
                }
                $shots = [PComp]::Capture($m.X, $m.Y, $m.W, $m.H, $tw, $th, $pw, $ph, $jpeg, $(if ([string]$req.previewFormat -eq 'jpeg') { if ($jpeg -gt 0) { $jpeg } else { 62 } } else { 0 }))
                $fields = [ordered]@{
                    mimeType = $(if ($jpeg -gt 0) { 'image/jpeg' } else { 'image/png' })
                    data = [Convert]::ToBase64String($shots[0])
                    width = $tw
                    height = $th
                }
                if ($shots[1]) { $fields['preview'] = [Convert]::ToBase64String($shots[1]) }
                Send-Ok $id $fields
            }

            'pointer' {
                $m = Find-Monitor $req.display
                if (-not $m) { Send-Fail $id 'no such display'; continue }
                # Display-local physical pixels → global physical pixels. The ONLY
                # conversion, mirroring the macOS helper's globalPoint.
                $gx = $m.X + [int]$req.x
                $gy = $m.Y + [int]$req.y
                $button = if ($req.button) { [string]$req.button } else { 'left' }
                # Autopilot's visible glide: ease to the target first, so a person can
                # follow where it is going. A drag glides to its START.
                if ($req.glideMs -and [int]$req.glideMs -gt 0) { [PComp]::Glide($gx, $gy, [Math]::Min(1500, [int]$req.glideMs)) }
                switch ([string]$req.action) {
                    'move' { [PComp]::Move($gx, $gy) }
                    'click' { [PComp]::Click($gx, $gy, $button, 1) }
                    'double_click' { [PComp]::Click($gx, $gy, $button, 2) }
                    'drag' {
                        $tx = $m.X + [int]$req.toX
                        $ty = $m.Y + [int]$req.toY
                        [PComp]::Drag($gx, $gy, $tx, $ty, $button)
                    }
                    'scroll' {
                        $dx = if ($req.scrollX) { [int]$req.scrollX } else { 0 }
                        $dy = if ($req.scrollY) { [int]$req.scrollY } else { 0 }
                        [PComp]::Scroll($gx, $gy, $dx, $dy)
                    }
                    default { Send-Fail $id ("unknown pointer action `"" + $req.action + "`""); continue }
                }
                Send-Ok $id $null
            }

            'key' {
                switch ([string]$req.action) {
                    'type' { [PComp]::TypeText([string]$req.text); Send-Ok $id $null }
                    'press' {
                        $spec = ([string]$req.keys).ToLower().Trim()
                        if ($spec -eq '') { Send-Fail $id 'empty key combination'; continue }
                        $parts = $spec.Split('+')
                        $last = $parts[-1]
                        $mods = @()
                        $bad = $null
                        for ($i = 0; $i -lt $parts.Length - 1; $i++) {
                            $p = $parts[$i]
                            if ($ModifierCodes.ContainsKey($p)) { $mods += [uint16]$ModifierCodes[$p] }
                            else { $bad = $p; break }
                        }
                        if ($bad) { Send-Fail $id ("unknown modifier `"" + $bad + "`" in `"" + $spec + "`""); continue }
                        $vk = $null
                        if ($last -eq '' -and $spec.EndsWith('+')) { $last = '+' } # "ctrl++"
                        if ($KeyCodes.ContainsKey($last)) { $vk = $KeyCodes[$last] }
                        elseif ($last.Length -eq 1 -and $last -match '[a-z0-9]') {
                            $vk = [int][char]([string]$last).ToUpper()
                        }
                        elseif ($last.Length -eq 1 -and $script:Desk) {
                            # Punctuation, on this person's own layout: ctrl+/ is wherever / is.
                            $scan = [PDesk]::KeyFor([char]$last)
                            if ($scan -ne -1) {
                                $vk = $scan -band 0xFF
                                if (($scan -band 0x100) -and -not ($mods -contains 0x10)) { $mods += [uint16]0x10 }
                            }
                        }
                        if ($null -eq $vk) { Send-Fail $id ("unknown key `"" + $last + "`" in `"" + $spec + "`""); continue }
                        if ($mods -contains 0x5B -and $vk -eq 0x4C) {
                            # cmd+l is the address bar on a Mac; win+l here locks the computer.
                            Send-Fail $id 'win+l locks the computer, so it was not pressed. In a browser ctrl+l goes to the address bar.'; continue
                        }
                        [PComp]::PressKeys([uint16[]]$mods, [uint16]$vk)
                        Send-Ok $id $null
                    }
                    default { Send-Fail $id 'unknown key action' }
                }
            }

            default { Send-Fail $id ("unknown op `"" + $op + "`"") }
        }
    } catch {
        # A helper that dies on one bad frame takes the whole session's screen control
        # with it. Report and keep serving.
        Send-Fail $id $_.Exception.Message
    }
}
