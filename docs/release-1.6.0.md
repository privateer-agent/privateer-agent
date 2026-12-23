# privateer-agent 1.6.0

**Please upgrade.** This release fixes how a private model is verified, and Tinfoil's models need it from January 16, 2027.

## Verified means the hardware's signature was checked
- Up to 1.5.0, a model could be shown as verified from what its report said, without checking who signed it. The report is now checked on your computer against the hardware maker's own signature (pi-privacy 0.15.0).
- The badge and `--private` follow the address a prompt really goes to. A redirected key, Ollama on another computer and Ollama's `:cloud` models no longer count as private.
- NEAR models used through your Privateer account are not shown as verified, because our server passes their prompts on.
- Tinfoil is checked with its new attestation format, the only one it accepts from January 16, 2027. Older versions stop working with Tinfoil's models then.

## Phala with your own key
- Set `PHALA_API_KEY` and prompts go straight to Phala, never through our server.

## Copilot on Windows and Linux
- It reads the controls, pages and tabs on the screen, where it used to work from pictures alone. It can also open apps and pages and arrange windows.
- On Windows, key presses such as Ctrl+C work, and so does typing accented letters.
- On Linux this needs X11, `python3-gi` and `gir1.2-atspi-2.0`. On Wayland, Copilot still works from pictures.

## Agents
- Questions reach the app whole, from every harness, with their explanations and choices.
- An agent can start a Privateer agent with Copilot. You are asked first.
- A reply or file that finishes while your phone is away is no longer lost, and one you already saw is not sent to the Inbox again.
- Switching to a confidential model no longer waits for the privacy check, and a refused switch says so.
- The agents list can show which agents are working.
