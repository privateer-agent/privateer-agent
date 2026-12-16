# Voice and named terminals

[← Back to the README](../../README.md)

## Talk to it

`/speak on` reads answers aloud **as they're written**, sentence by sentence, skipping code
blocks, tables and URLs. Press **alt+t** and talk; the mic closes when you stop, and the
transcript lands in the composer for you to check before Enter sends it.

```
/speak on             read answers aloud    alt+t           push to talk (press again to send)
/speak voice <name>   pick a speaker        /talk           the same thing, typed
/speak rate <n>       0.5x to 3x pace       /talk loop on   hands-free conversation
/speak stream off     wait for the full answer before speaking
/speak provider       list engines; /talk provider does the same
```

Out of the box it uses your **OS voice** (`say`, `espeak-ng`, System.Speech) and nothing
leaves the machine. Signed in, both directions switch to your account's
**confidential-compute TTS and STT**, unless you picked a provider yourself;
`/speak provider local` pins the offline voice. The account voice sends text to a
confidential enclave, so it does leave your machine. `/speak rate` and `/talk vocab` don't apply
to the account engines yet.

Voice is **off by default and interactive only**: Harbor, ACP and channel sessions never
speak. The mic opens only on something you did. There's no wake word, capture is capped,
audio stays in memory, and a misheard transcript is just a prompt that hits the same gate as
anything you type. Recording needs `sox`, or `arecord`/`parecord`/`ffmpeg` on Linux and
`ffmpeg` on macOS. Settings live in `~/.privateer/speak.json`. The engine is the standalone
[`privateer-speak`](https://www.npmjs.com/package/privateer-speak) package.

## Named terminals

Ask for "a terminal running the dev server" and the agent opens a window, names it, and puts
it in front of you. Every Privateer window names itself too, so you can hop between them:

```
/term                         pick a terminal to switch to
/term api                     switch to "api"
/term open api npm run dev    open one yourself
/term name backend            rename this window
/term close api               close it and end what runs there
/term list                    every named terminal
```

Opening a window with a command goes through the gate like running it in bash; switching and
listing don't ask. The agent can't read what a window prints. These windows are for you.

Voice follows you: with dictation on, the window you switch to listens and the one you left
pauses. Works in **macOS Terminal**, **iTerm2**, **Git Bash (mintty)** on Windows, and
**tmux** anywhere. macOS may ask once for permission to let the terminal control itself.
Names are shared across the machine in `~/.privateer/terminals.json`.
