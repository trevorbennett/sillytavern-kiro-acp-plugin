# kiro-acp

A SillyTavern server plugin that connects SillyTavern to [Kiro CLI](https://kiro.dev) over the Agent Client Protocol (ACP). SillyTavern becomes the chat front end for a Kiro agent. Kiro keeps running its own harness (tools, permissions, steering, MCP).

It has three parts:

1. **This plugin** starts `kiro-cli acp`, keeps one session open, and exposes it as an OpenAI-compatible endpoint on `127.0.0.1`.
2. **The extension** (the root of this repo, installed through SillyTavern's extension manager) shows the connection details and turns the agent's permission requests into popups.
3. **SillyTavern's Custom (OpenAI-compatible) source** talks to the endpoint like any other chat completion API.

## Setup

1. Set `enableServerPlugins: true` in `config.yaml` and restart SillyTavern. This loads every plugin in `plugins/`, so check what is there first.
2. Reload the page. Open Extensions, then **Kiro ACP Bridge**. It shows the URL, key and model name. You need an admin account.
3. In API Connections choose Chat Completion, then **Custom (OpenAI-compatible)**. Enter the URL, the key and the model `kiro-agent`. Turn streaming on.
4. Send a message. The first one starts Kiro, which takes a few seconds.

To use a particular Kiro agent, set `mode` in `config.json` (see below). The mode IDs are your agent names. The extension panel lists the one in use.

The panel can also switch to Copilot CLI. Install `copilot` on the server, select Copilot, and use the panel's device sign-in. Switching backends ends the current session. Copilot uses the existing `kiro-agent` bridge model name; Kiro-only agent definitions, modes and Kiro credit reporting do not apply. If `persona` is `agent`, Copilot receives the persona as a text prefix instead.

Copilot runs with a separate `COPILOT_HOME` at `plugins/kiro-acp/copilot-home`. Its login may be stored in the OS credential store or, if unavailable, in plaintext there; keep it private. Inherited GitHub-token environment variables are removed for the Copilot process so they cannot override device login.

## What gets sent

Kiro holds the conversation history in its own session, so each turn sends **only your newest message**. SillyTavern's chat history is not resent.

SillyTavern's **persona** is sent separately. That is everything SillyTavern puts in system messages before the chat starts: the main prompt, the character card, your persona description, the scenario, and lorebook entries placed before the chat. Without it Kiro answers as itself and the character card has no effect. The `persona` option decides how it is delivered:

| `persona` | What happens |
|---|---|
| `prefix` (default) | The persona goes in front of your first message, with an instruction to stay in character, including when asked to write code or build things. It is sent again only if it changes. |
| `agent` | The plugin writes a Kiro agent definition (`st-persona-<id>.md`) whose system prompt is the persona, and starts the session with that agent. This is closer to a custom agent definition and should hold up better over a long session. |
| `off` | Nothing is sent. Kiro behaves as its own agent. |

Things to know:

- **Changes:** If the persona changes during a session (another character, or a lorebook entry that now triggers), the new text is sent in front of your next message as a replacement and the session is kept. The old text stays in Kiro's history. Press "New session" when switching characters, to start clean.
- **Agent mode:** The agent file goes in `<cwd>/.kiro/agents` by default (`agentsDir` changes it). The plugin checks after starting that Kiro really loaded the agent. If not (for example an untrusted workspace on a newer CLI, or the v2 engine), it warns and sends the persona as text instead. A session that already has messages is not restarted for a first persona. Only the newest 10 generated agent files are kept.
- **`mode`:** With `persona: "agent"` the generated agent is used instead of `mode` for that session.
- **Strength:** Either way the persona competes with Kiro's own instructions and your global steering. The persona is usually followed, but it is not guaranteed.
- **Cost:** The persona text is billed once per session, plus once per change.

The reply is the agent's message text. Its thoughts and tool activity (`[tool] Run tests`, `[tool completed] ...`) arrive as reasoning text, so turn on "Show model thoughts" in SillyTavern to see them. Set `toolDisplay` to `inline` to put tool lines in the message, or `hidden` to drop them.

## Credits per message

Kiro reports the credits a turn used when the turn completes. The plugin keeps the latest turn (`GET /api/plugins/kiro-acp/turns/last`), and the extension attaches it to the message when the reply arrives. It then shows `0.100 cr` under the message. Hovering shows the exact value, the time Kiro took and the tools it used. The value is saved with the chat in the message's `extra.kiro_credits`, per swipe.

Copilot's reported AI credits are displayed separately as `AIC` and saved in `extra.copilot_credits`. The bridge sums the Copilot usage events received for the turn; a `≥` prefix marks a partial reported total. Copilot AI credits and Kiro credits are different units. Only messages generated through the `kiro-agent` bridge model get a display, and only if the agent reports usage. Older messages have none.

## Permissions

When the agent wants to run a tool that needs approval, the turn pauses and the extension shows a popup with exactly the options the agent offered. Closing the popup answers "cancelled". Nothing is ever approved automatically. The extension polls every 1.5 seconds, so the popup can take a moment to appear. Stopping generation in SillyTavern cancels the turn and any pending request.

## config.json (optional)

Put it next to `index.js`. Anything left out uses the default.

| Option | Default | Meaning |
|---|---|---|
| `backend` | `kiro` | Selected backend (`kiro` or `copilot`); saved when changed in the panel |
| `copilotCommand` | `copilot` | Copilot CLI executable |
| `copilotHome` | `plugins/kiro-acp/copilot-home` | Copilot configuration directory |
| `command` | `kiro-cli` | Executable |
| `engine` | `v3` | Agent engine passed as `--agent-engine` |
| `workspaceTrust` | `untrusted` | V3, Kiro CLI 3.9 or later. Whether Kiro loads the workspace's agents, hooks and MCP servers |
| `cwd` | `plugins/kiro-acp/workspace` | The agent's working directory. This is the folder it can read and change, so point it at what you want it to work on |
| `mode` | none | Agent (mode) ID to start the session with |
| `model` | none | Model ID to start the session with |
| `persona` | `prefix` | `prefix`, `agent` or `off`. How the character card and persona reach Kiro (see above) |
| `agentsDir` | `<cwd>/.kiro/agents` | Where `persona: "agent"` writes its agent definition |
| `toolDisplay` | `reasoning` | `reasoning`, `inline` or `hidden` |
| `port` | `5099` | Port of the local endpoint (127.0.0.1 only) |
| `extraArgs` | `[]` | Extra arguments for `kiro-cli acp` |
| `debug` | `false` | Log all of the agent's stderr |

The bearer token the endpoint requires is in `token.txt`. It is generated on first run.

## Kiro API key

`kiro-cli acp` needs a Kiro login. It takes one from `kiro-cli login`, from a `KIRO_API_KEY` environment variable in the process that started SillyTavern, or from the key you save in the **Kiro ACP Bridge** panel. A key saved there is passed to the agent as `KIRO_API_KEY` and takes priority over the environment. It is stored in `api-key.txt` in the plugin folder (readable by your user only), is never sent back to the browser, and removing it falls back to the environment or `kiro-cli login`. Saving or removing a key ends the current session, and the next message starts a new one.

## Known limits

- **One session.** All requests share it. Use "New session" in the extension panel to start fresh. A second request while a turn is running gets HTTP 429.
- **Everything SillyTavern sends goes to the agent.** That includes swipes and regenerations (the same message is sent again), and background requests that use the main API, such as summaries.
- **Text only.** Images and other attachments are ignored.
- **Old Kiro CLI.** `--workspace-trust` needs Kiro CLI 3.9 or later. On an older CLI the plugin starts without it, logs a warning, and the workspace is trusted. The status shows the warning too. The CLI this was developed against is 2.36.
- **No file system or terminal callbacks.** The plugin declares no client capabilities, so Kiro runs its own tools on this machine.

## Security

The plugin lets whoever uses SillyTavern run an agent that can read files and run commands on the host.

- All management routes require an admin account. The saved API key is write-only through them.
- The endpoint only listens on 127.0.0.1 and requires the bearer token.
- Keep `cwd` narrow. Leave `workspaceTrust` on `untrusted` where your CLI supports it.
- Do not run this on a SillyTavern instance that other people can reach unless you accept that.
- Copilot runs with its own tool and workspace permissions; Kiro's `workspaceTrust` setting does not restrict it. Review every permission request and trust the configured workspace carefully.

## Tests

```
node test/smoke.mjs                       # against a fake agent, no Kiro needed
node test/copilot.mjs                     # fake device login and Copilot ACP
node test/credits-ui.mjs                  # per-message credit display
node test/real-handshake.mjs --engine v3  # real kiro-cli: initialize and session/new
node test/real-endpoint.mjs               # real kiro-cli: one streamed turn through the endpoint (uses a little credit)
```
