// Loaded INTO the user's own Pi (`pi --mode rpc -e <this file>`) when Privateer
// drives it. NOT one of Privateer's extensions: it runs inside a foreign process,
// under the user's Pi version and settings, so it imports nothing — not even a type
// from this repo — and holds no policy.
//
// Its one job is to stop every tool call long enough for Privateer to decide. Stock Pi
// runs tools without asking, which is fine at a keyboard and not fine when the prompt
// came from a phone. Each call is put to the host as an RPC confirm dialog carrying
// the tool name and input; the host classifies it with Privateer's own gate
// (decideToolCall: read-only in-folder work passes at once, the rest goes to the
// phone) and answers. Anything but an explicit yes blocks the call, and a dialog
// that cannot be delivered at all (no RPC client, Pi in a terminal) blocks too.
//
// The title is the marker the host routes on (external/piRpc.ts APPROVE_TITLE). Keep
// the two in step.

const APPROVE_TITLE = "privateer:approve-tool";

export default function privateerExternalGate(pi: any): void {
  pi.on("tool_call", async (event: any, ctx: any) => {
    const name = String(event?.toolName ?? "tool");
    if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== "function") {
      return { block: true, reason: `${name} was blocked: Privateer could not ask for approval.` };
    }
    let message: string;
    try {
      message = JSON.stringify({ toolName: name, input: event?.input ?? {} });
    } catch {
      message = JSON.stringify({ toolName: name, input: {} });
    }
    let ok = false;
    try {
      ok = (await ctx.ui.confirm(APPROVE_TITLE, message)) === true;
    } catch {
      ok = false;
    }
    if (!ok) {
      return {
        block: true,
        reason: `${name} was not approved by the person driving this session from Privateer. Do not retry the same call; try another approach or ask them.`,
      };
    }
    return undefined;
  });
}
