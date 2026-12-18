# SillyTavern Kiro ACP

Use a [Kiro](https://kiro.dev) agent from inside [SillyTavern](https://github.com/SillyTavern/SillyTavern). SillyTavern is the chat front end. Kiro keeps running its own agent harness (tools, permissions, steering, MCP) and is driven over the Agent Client Protocol (ACP).

It has two parts that ship together:

| Part | Where it goes | What it does |
|---|---|---|
| **Server plugin** `plugin/kiro-acp` | `plugins/kiro-acp` | Starts `kiro-cli acp`, keeps one session open, and exposes it as an OpenAI-compatible endpoint on `127.0.0.1` |
| **Extension** `extension/kiro-acp-bridge` | `public/scripts/extensions/third-party/kiro-acp-bridge` | Shows the connection details, answers the agent's permission requests, and shows credits under messages |

SillyTavern's own Custom (OpenAI-compatible) chat source talks to the plugin, so the send path needs no changes to SillyTavern itself. It is not a pure extension because a browser cannot start `kiro-cli`.

## Features

- **Kiro as a chat backend.** Messages go to a persistent Kiro session. Replies stream back, with the agent's thoughts and tool activity shown as reasoning text.
- **Permission popups.** When the agent needs approval for a tool, a popup shows exactly the options the agent offered. Nothing is approved automatically.
- **Character cards and personas.** SillyTavern's persona text (main prompt, character card, persona description, scenario) is delivered to Kiro, either as text in the first message or as a generated Kiro agent definition, so a character can shape how the agent talks and builds.
- **Credits per message.** The credits Kiro reports for each turn show under the message and are saved with the chat.
- **API key from the UI.** Save a Kiro API key in the extension panel instead of exporting `KIRO_API_KEY`. It is stored on the server and never sent back to the browser.
- **Agent selection.** Start the session with any of your Kiro agents (modes).

## Install

Requirements: a SillyTavern install (developed against 1.19.1), Node, [Kiro CLI](https://kiro.dev), and a Kiro login or API key.

```
git clone git@github.com:trevorbennett/sillytavern-kiro-acp-plugin.git
cd sillytavern-kiro-acp-plugin
./install.sh /path/to/SillyTavern
```

The script copies the plugin and the extension into that install, and prints what is left to do. It is safe to run again to update. It does not change `config.yaml`, and it keeps the files the plugin creates (`token.txt`, `api-key.txt`, `config.json`, `workspace/`).

Then:

1. Set `enableServerPlugins: true` in SillyTavern's `config.yaml`. This loads every plugin in `plugins/`, so check what is there.
2. Restart SillyTavern and hard-reload the page.
3. Open Extensions, then **Kiro ACP Bridge**, for the URL, key and model name. You need an admin account.
4. In API Connections choose Chat Completion, then **Custom (OpenAI-compatible)**. Enter the URL, the key and the model `kiro-agent`. Turn streaming on.
5. Sign in to Kiro with `kiro-cli login`, or paste an API key in the panel.
6. Send a message.

Configuration (agent, persona delivery, workspace, port, trust) is in [plugin/kiro-acp/README.md](plugin/kiro-acp/README.md).

## Security

The plugin lets whoever uses SillyTavern run an agent that can read files and run commands on the host. Management routes are admin-only, and the endpoint listens on 127.0.0.1 and requires a bearer token. Keep the agent's workspace narrow, and do not run this on a SillyTavern instance other people can reach unless you accept that. Details are in the plugin README.

## Status and limits

- Tested against a fake agent (`plugin/kiro-acp/test/smoke.mjs`) and against the real `kiro-cli` 2.36 using its v3 engine: the handshake, streamed turns, persona delivery and credits. In SillyTavern itself, chatting with Kiro and the credits display have been used. The permission popup and the persona settings have not been confirmed there with a real tool request or character card. There are no automated browser tests.
- All requests share one Kiro session. Only the newest user message is sent each turn, because Kiro keeps the history.
- `--workspace-trust` needs Kiro CLI 3.9 or later. On older CLIs the workspace is trusted, and the plugin says so.
- Text only. Images are not sent.
- The plugin imports `requireAdminMiddleware` from SillyTavern's `src/users.js`, and the extension uses SillyTavern's frontend modules. A SillyTavern update that changes them can break this.

## Tests

```
node plugin/kiro-acp/test/smoke.mjs                       # against a fake agent, no Kiro account needed
node plugin/kiro-acp/test/real-handshake.mjs --engine v3  # real kiro-cli: initialize and session/new
node plugin/kiro-acp/test/real-endpoint.mjs               # real kiro-cli: one streamed turn (uses a little credit)
```

## License

No license has been chosen yet, so all rights are reserved by default.
