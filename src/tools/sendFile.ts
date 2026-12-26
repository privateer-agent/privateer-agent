// The `send_file_to_client` tool — stream a file from disk up to the connected
// Privateer app (the phone/web client driving this terminal via /remote-access) so
// the user can preview/save it on their device. Ported from tree-cli, adapted to Pi
// registerTool + the RemoteBridge (which owns the relay's chunked sendFile). Gated by
// our permission-gate extension like any tool.

import { Type } from "typebox";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { FILE_MAX_DEFAULT } from "../remote/fileLimits.ts";


const MEDIA: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", pdf: "application/pdf", txt: "text/plain", md: "text/markdown",
  json: "application/json", csv: "text/csv", html: "text/html", mp4: "video/mp4",
  mov: "video/quicktime", mp3: "audio/mpeg", wav: "audio/wav", zip: "application/zip",
};
// Exported because the inbox-attachment path (routines/resultMedia.ts) types files
// by the same table: two tables would drift, and the type decides how the app
// presents an attachment (image inline, video in a player, everything else a chip).
export function mediaTypeForPath(p: string): string {
  const ext = p.split(".").pop()?.toLowerCase() ?? "";
  return MEDIA[ext] ?? "application/octet-stream";
}

function text(t: string) {
  return { content: [{ type: "text", text: t }], details: {} };
}

export interface SendFileBridge {
  isConnected(): boolean;
  /** Someone has this session open in the app. Optional: without it, connected counts. */
  hasController?(): boolean;
  /** A file sent while the app is away is kept and fetched when it is back. */
  keepsFiles?(): boolean;
  /** The largest file the app takes. Optional: without it, FILE_MAX_DEFAULT. */
  maxFileBytes?(): number;
  sendFile(file: { name: string; mediaType: string; base64: string; size: number }): Promise<{ ok: boolean; reason?: string }>;
}

/**
 * Read one file off disk and stream it to the app over `bridge`. The tool below and the
 * outside agents' copy of it (fleet `send_file`, external/host.ts) both come here, so
 * the checks and the words the model reads are the same everywhere.
 */
export async function sendFileFromDisk(
  bridge: SendFileBridge,
  abs: string,
  shown = abs,
): Promise<{ ok: boolean; text: string }> {
  // The app fetches what it missed (remoteBridge keepsFiles): nobody need be there now.
  const keeps = bridge.keepsFiles?.() === true;
  if (!keeps && !bridge.isConnected()) {
    return { ok: false, text: "Cannot send: this session isn't connected to the Privateer app right now. Ask the person to open it in the app, then try again." };
  }
  if (!keeps && bridge.hasController && !bridge.hasController()) {
    return { ok: false, text: "Cannot send: nobody has this session open in the Privateer app right now, so the file would be lost. Say where the file is instead, or try again once the person opens this agent in the app." };
  }
  if (!existsSync(abs)) return { ok: false, text: `File not found: ${shown}` };
  const stat = statSync(abs);
  if (stat.isDirectory()) return { ok: false, text: `${shown} is a directory — send a single file.` };
  if (stat.size === 0) return { ok: false, text: `${shown} is empty — nothing to send.` };
  const max = bridge.maxFileBytes?.() ?? FILE_MAX_DEFAULT;
  if (stat.size > max) {
    return { ok: false, text: `${shown} is ${(stat.size / 1048576).toFixed(1)} MB; the app the person is using takes at most ${Math.floor(max / 1048576)} MB per file.` };
  }
  const bytes = readFileSync(abs);
  const mediaType = mediaTypeForPath(abs);
  const res = await bridge.sendFile({ name: basename(abs), mediaType, base64: bytes.toString("base64"), size: bytes.length });
  if (res.ok && keeps && bridge.hasController && !bridge.hasController()) {
    return { ok: true, text: `${basename(abs)} (${bytes.length} bytes, ${mediaType}) is waiting for the person: they aren't in the app right now, and it appears in this chat when they open it. Say so.` };
  }
  return res.ok
    ? { ok: true, text: `Sent ${basename(abs)} (${bytes.length} bytes, ${mediaType}) to the Privateer app.` }
    : { ok: false, text: `Couldn't send ${basename(abs)}: ${res.reason ?? "unknown error"}. Is the app currently connected?` };
}

export function makeSendFileTool(bridge: SendFileBridge) {
  return {
    name: "send_file_to_client",
    label: "Send File to App",
    description:
      "Send a file from disk to the connected Privateer app (the phone/web client driving this terminal " +
      "remotely), where the user can preview it and save/share it on their device. Use when the user asks " +
      "to see, download, or receive a file on their phone or browser. Only works while remote access is on " +
      "and the app is connected; max 50 MB per file on desktop and web, 10 MB on phones and older apps.",
    parameters: Type.Object({
      path: Type.String({ description: "Path of the file to send, relative to cwd or absolute." }),
    }),
    async execute(
      _toolCallId: string,
      params: { path: string },
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: { cwd?: string },
    ) {
      if (!bridge.isConnected()) {
        return text(
          "Cannot send: remote access is off or the app isn't connected right now. " +
            "Turn it on with /remote-access and open the Privateer app, then try again.",
        );
      }
      const cwd = ctx?.cwd ?? process.cwd();
      const abs = isAbsolute(params.path) ? params.path : resolve(cwd, params.path);
      return text((await sendFileFromDisk(bridge, abs, params.path)).text);
    },
  };
}
