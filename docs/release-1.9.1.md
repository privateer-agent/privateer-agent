# privateer-agent 1.9.1

## Security
- A folder's own agent files (`.pi` or `.privateer` extensions) no longer run until you trust that folder. Before this, opening a cloned project could run code from it. Update if you work in folders you didn't write yourself.
- Sessions started by an extension now have the same approvals and privacy filter as the session that started them.

## Coming back to an agent
- The app shows the whole conversation again, with long answers complete and the answer being written right now.
- A message sent while the link was down is acted on once, never twice.

**Coming from 1.5 or earlier?** Tinfoil's private models need 1.6.0 or later from January 16, 2027.
