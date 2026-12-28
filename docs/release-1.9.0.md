# privateer-agent 1.9.0

## More connectors, easier to set up
- Gmail, Google Calendar, Drive, Docs, Sheets and Slides connect to Google's own servers with your own Google keys. `/connect` says how to get them and asks once.
- Slack takes one pasted token and works as you.
- New: Obsidian, Context7, Exa, Tavily, Firecrawl, Hugging Face, Consensus, Readwise, Resend, Dropbox, Gamma and Buffer.
- Sending mail, posting in Slack, sharing a file and deleting an event ask you first, even with approvals turned off. Only no quarter skips that.
- Asana is gone from the list: the server it used has closed.

## In the terminal
- A new header, and your messages carry a "You" tag. Both stay readable on light and dark terminals.
- A command that never ends is stopped after 10 minutes, and the agent carries on.

**Already using the old Slack or Google connector?** It stays as it is. Remove it and add it again to get the new one.

**Coming from 1.5 or earlier?** Tinfoil's private models need 1.6.0 or later from January 16, 2027.
