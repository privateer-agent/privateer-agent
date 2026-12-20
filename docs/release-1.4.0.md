# privateer-agent 1.4.0

Copilot (screen control) is faster.

- Each step starts as soon as the model has finished writing it, instead of after the whole list. Steps that send, delete or close something still wait for the complete call.
- When the last step plainly worked, the turn ends there instead of asking the model once more to say so. If anything is in doubt, the model gets the screen as before. On a Mac only for now.
- Tools with nothing to do with the screen (charts, video, media and others) stay out of the way while Copilot is on, and come back when it stops or the task needs them.
- One screenshot per display is kept in the conversation instead of two.
- A clock or a spinner no longer holds a step up.
- Stopping Copilot part way through a set of steps never repeats the ones already done.

Other agents on this computer are found more often: Privateer also looks in the usual install folders, such as `~/.claude/local`, and `~/.local/bin` and npm's folder on Windows, even when your PATH leaves them out.
