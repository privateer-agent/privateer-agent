/**
 * Slack's own MCP server posts as the person themselves, so a message always reaches them
 * first, in any mode, as sending mail does (googleWorkspace.ts googleApproval).
 *
 * Matched on what the tool does rather than an exact name: Slack documents the actions
 * ("send message", "schedule message") but not the tool names. A draft only previews.
 */
const POSTS = /(^|_)(send|schedule|post|reply)(_|$)/i;
const TEXT = ["message", "text", "markdown_text", "blocks"];

/** `server` is the connector's name as it appears in the tool name. */
export function slackApproval(server: string, tool: string, input: Record<string, unknown>): { title: string; detail: string } | undefined {
  if (!/slack/i.test(server) || !POSTS.test(tool) || /draft/i.test(tool)) return undefined;
  // Where it goes comes first, so a long message cut on its way to the phone never hides it.
  const keys = [...Object.keys(input).filter((k) => !TEXT.includes(k)), ...TEXT.filter((k) => k in input)];
  const detail = keys
    .map((k) => {
      const v = input[k];
      const text = typeof v === "string" ? v : JSON.stringify(v);
      return TEXT.includes(k) ? `${k}:\n${text}` : `${k}: ${text}`;
    })
    .join("\n");
  return { title: /schedule/i.test(tool) ? "Schedule a Slack message as you" : "Send a Slack message as you", detail };
}
