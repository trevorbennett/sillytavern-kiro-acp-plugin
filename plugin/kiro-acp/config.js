import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';

const pluginDirectory = path.dirname(url.fileURLToPath(import.meta.url));

/**
 * @typedef {object} PluginConfig
 * @property {string} command Kiro CLI executable
 * @property {'v2'|'v3'|'v1'} engine Agent engine passed to `kiro-cli acp`
 * @property {'trusted'|'untrusted'|null} workspaceTrust V3 only. Whether Kiro loads the workspace's agents, hooks and MCP servers. Null omits the flag.
 * @property {string} cwd Working directory of the agent (its workspace)
 * @property {string|null} mode V3 only. Agent/mode to start the session with
 * @property {string|null} model V3 only. Model to start the session with
 * @property {'prefix'|'agent'|'off'} persona How SillyTavern's character/persona text reaches Kiro. `prefix` sends it as text in the first message, `agent` writes a Kiro agent definition from it, `off` sends nothing.
 * @property {string|null} agentsDir Folder the `agent` persona mode writes agent definitions to. Null uses `<cwd>/.kiro/agents`.
 * @property {'reasoning'|'inline'|'hidden'} toolDisplay Where tool activity is shown in the reply
 * @property {number} port Port of the local OpenAI-compatible server (127.0.0.1 only)
 * @property {string[]} extraArgs Extra arguments for `kiro-cli acp`
 * @property {string[]|null} launchArgs Replaces the whole argument list (for testing or an unusual setup). Null builds it from the settings above.
 * @property {'prompt'|'content'} promptField Field of session/prompt that carries the message
 * @property {boolean} debug Log all of the agent's stderr
 * @property {string} token Bearer token the local server requires
 * @property {string|null} apiKey Kiro API key passed to the agent as KIRO_API_KEY. Null leaves the process environment and `kiro-cli login` in charge.
 * @property {'kiro'|'copilot'} backend Selected agent backend
 * @property {string} copilotCommand Copilot CLI executable
 * @property {string} copilotHome Isolated Copilot configuration directory
 */

/** @type {Omit<PluginConfig, 'token'>} */
const defaults = {
    command: 'kiro-cli',
    engine: 'v3',
    workspaceTrust: 'untrusted',
    cwd: path.join(pluginDirectory, 'workspace'),
    mode: null,
    model: null,
    persona: 'prefix',
    agentsDir: null,
    toolDisplay: 'reasoning',
    port: 5099,
    extraArgs: [],
    launchArgs: null,
    promptField: 'prompt',
    debug: false,
    backend: 'kiro',
    copilotCommand: 'copilot',
    copilotHome: path.join(pluginDirectory, 'copilot-home'),
};

/**
 * Loads `config.json` (optional) over the defaults, and the bearer token (created on first run).
 * @returns {PluginConfig}
 */
export function loadConfig() {
    const configPath = path.join(pluginDirectory, 'config.json');
    const fromFile = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
    const config = { ...defaults, ...fromFile };

    fs.mkdirSync(config.cwd, { recursive: true });

    const tokenPath = path.join(pluginDirectory, 'token.txt');
    if (!fs.existsSync(tokenPath)) {
        fs.writeFileSync(tokenPath, randomBytes(24).toString('hex'), { mode: 0o600 });
    }
    config.token = fs.readFileSync(tokenPath, 'utf8').trim();
    config.apiKey = loadApiKey();

    return config;
}

export function saveBackend(backend) {
    const configPath = path.join(pluginDirectory, 'config.json');
    const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
    config.backend = backend;
    const tempPath = `${configPath}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(tempPath, JSON.stringify(config, null, 4) + '\n', { mode: 0o600 });
        fs.renameSync(tempPath, configPath);
    } finally {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    }
}

const apiKeyPath = path.join(pluginDirectory, 'api-key.txt');

/**
 * Reads the Kiro API key saved through the extension.
 * @returns {string|null}
 */
export function loadApiKey() {
    try {
        return fs.readFileSync(apiKeyPath, 'utf8').trim() || null;
    } catch {
        return null;
    }
}

/**
 * Saves (or, with null, removes) the Kiro API key. The file is readable by the current user only.
 * @param {string|null} key API key
 */
export function saveApiKey(key) {
    if (!key) {
        fs.rmSync(apiKeyPath, { force: true });
        return;
    }
    fs.writeFileSync(apiKeyPath, key, { mode: 0o600 });
    fs.chmodSync(apiKeyPath, 0o600);
}
