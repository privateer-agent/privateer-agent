# privateer-agent 1.5.0

Copilot (screen control) understands the screen better, and its screenshots are never saved.

- The model gets the newest screen and the one before it at full size, and the ones before those smaller, in order. It used to get only the newest.
- When a call has several steps, it also gets small pictures from between them, where the screen changed. On a Mac only for now.
- Each new screen comes with what is different from the last one in words: what appeared, went, scrolled or now says something else.
- Screens wider than 1600 points are sent sharper, so small text can be read.
- Screenshots are kept in memory only, and forgotten when Copilot stops or the session ends. The conversation holds a number in their place, so a session saved to disk has no pictures in it. The pictures are still sent to the model you use.
