# privateer-agent 1.1.0

**For the terminal**
- Pictures you attach from the app now reach the model. Before, the agent got only a note with the file name.
- Screen control can find buttons and fields by name, read a web page, fill in a form and work with browser tabs, so it needs fewer screenshots. Old screenshots are dropped from the conversation to keep long sessions quick.
- Clicks by Gemma models land where they should. Gemma counts on a 0 to 1000 grid, and the agent now converts it.
- Windows: outside agents installed with npm now start.

**For the desktop app**
- Copilot, in Privateer desktop 0.7.0: an agent session you start yourself, in which the agent works on screen while you watch. It counts down before sending, submitting, posting or deleting, and waits for a yes before payments, permanent deletion, passwords, system security prompts and terminal commands.
- A phone can start Copilot only if the computer's owner has allowed it there. The request is signed by the account.

Outside Copilot nothing changes: every screen action still asks, and unattended agents never get the screen.
