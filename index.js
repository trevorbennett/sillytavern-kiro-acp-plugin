import { eventSource, event_types, getRequestHeaders, saveChatDebounced } from '../../../../script.js';
import { getContext } from '../../../extensions.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';

/**
 * Kiro ACP Bridge: the SillyTavern side of the `kiro-acp` server plugin.
 * - Shows the agent's permission requests as popups. They are never approved automatically.
 * - Shows the plugin's connection details and status in the Extensions panel.
 * - Shows the Kiro credits each reply used, under the message.
 */

const API = '/api/plugins/kiro-acp';
/** Name of this extension's folder (the install script is in it) */
const extensionFolder = new URL('.', import.meta.url).pathname.replace(/\/$/, '').split('/').pop();
const POLL_MS = 1500;
const KIRO_MODEL = 'kiro-agent';

/** IDs of turns whose credits were already attached to a message */
const attachedTurns = new Set();

/** IDs of permission requests already shown, so a slow answer does not open the same popup twice */
const shown = new Set();
let pluginAvailable = true;
let currentBackend = null;
let loginTimer;
let loginRequest = 0;
let loginActionPending = false;

async function api(path, options = {}) {
    const response = await fetch(`${API}${path}`, { headers: getRequestHeaders(), ...options });
    if (!response.ok) {
        const error = new Error(`${response.status}`);
        /** @type {any} */ (error).status = response.status;
        throw error;
    }
    return response.status === 204 ? null : response.json();
}

function escapeHtml(value) {
    const div = document.createElement('div');
    div.textContent = String(value ?? '');
    return div.innerHTML;
}

function permissionHtml(permission) {
    const { toolCall = {}, meta } = permission;
    const consent = meta?.kiro?.consent;
    const rows = [
        ['Tool', toolCall.title],
        ['Kind', toolCall.kind],
        ['Capability', consent?.capability],
        ['Resource', consent?.resource],
    ].filter(([, value]) => value);

    const input = toolCall.rawInput === undefined ? '' : JSON.stringify(toolCall.rawInput, null, 2);
    return `<div class="kab_permission">
        <h3>The agent wants to run a tool</h3>
        <dl>${rows.map(([label, value]) => `<dt>${label}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>
        ${input ? `<pre>${escapeHtml(input.length > 2000 ? input.slice(0, 2000) + '\n…' : input)}</pre>` : ''}
        <small>The text above comes from the agent and is shown as-is.</small>
    </div>`;
}

async function handlePermission(permission) {
    // Buttons are exactly the options the agent offered
    const options = permission.options ?? [];
    const customButtons = options.map((option, index) => ({ text: option.name ?? option.optionId, result: 2 + index }));

    const result = await callGenericPopup(permissionHtml(permission), POPUP_TYPE.TEXT, '', {
        okButton: false,
        cancelButton: 'Cancel',
        customButtons,
        allowEscapeClose: false,
    });

    const chosen = typeof result === 'number' && result >= 2 ? options[result - 2] : null;
    try {
        await api(`/permissions/${permission.id}`, { method: 'POST', body: JSON.stringify({ optionId: chosen?.optionId ?? null }) });
    } catch (error) {
        // 404: the turn ended or was cancelled in the meantime
        if (error.status !== 404) {
            toastr.error('Could not send the permission answer to the agent.', 'Kiro ACP Bridge');
        }
    }
}

async function poll() {
    if (!pluginAvailable) {
        return;
    }
    try {
        const permissions = await api('/permissions');
        for (const permission of permissions) {
            if (!shown.has(permission.id)) {
                shown.add(permission.id);
                // Sequential: answering one may produce the next
                await handlePermission(permission);
            }
        }
    } catch (error) {
        if (error.status === 404 || error.status === 403) {
            // Plugin not installed/enabled, or not an admin
            pluginAvailable = false;
            return;
        }
    }
    setTimeout(poll, POLL_MS);
}

function settingsHtml() {
    return `
    <div class="kiro_acp_bridge_settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Kiro ACP Bridge</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div id="kab_unavailable" style="display:none">
                    <small>The <code>kiro-acp</code> server plugin is not available. This extension needs it. In a terminal, run <code>install.sh</code> from this extension's folder (<code>${escapeHtml(extensionFolder)}</code> in <code>data/&lt;user&gt;/extensions/</code>, or in <code>public/scripts/extensions/third-party/</code> if installed for all users), set <code>enableServerPlugins: true</code> in config.yaml, then restart SillyTavern. You also need an admin account.</small>
                </div>
                <div id="kab_available" style="display:none">
                    <small>Connect with <b>Chat Completion &gt; Custom (OpenAI-compatible)</b>:</small>
                    <div class="kab_row"><label for="kab_url">URL</label><input id="kab_url" class="text_pole" readonly></div>
                    <div class="kab_row"><label for="kab_key">Key</label><input id="kab_key" class="text_pole" type="password" readonly>
                        <div id="kab_copy_key" class="menu_button fa-solid fa-copy" title="Copy key"></div></div>
                    <div class="kab_row"><label for="kab_model">Model</label><input id="kab_model" class="text_pole" readonly></div>
                    <hr>
                    <div class="kab_row">
                        <label for="kab_backend">Backend</label>
                        <select id="kab_backend" class="text_pole">
                            <option value="kiro">Kiro</option>
                            <option value="copilot">Copilot</option>
                        </select>
                    </div>
                    <div id="kab_copilot" style="display:none">
                        <small id="kab_login_status" aria-live="polite"></small>
                        <div id="kab_login_device" style="display:none">
                            <div>URL: <span id="kab_login_url"></span></div>
                            <div>Device code: <strong id="kab_login_code"></strong></div>
                            <a href="https://github.com/login/device" target="_blank" rel="noopener noreferrer">Open GitHub device login</a>
                        </div>
                        <div class="kab_row">
                            <button id="kab_login_start" type="button" class="menu_button">Start Copilot login</button>
                            <button id="kab_login_cancel" type="button" class="menu_button">Cancel login</button>
                            <button id="kab_login_refresh" type="button" class="menu_button">Refresh login</button>
                        </div>
                        <hr>
                    </div>
                    <div id="kab_kiro">
                    <small>Kiro API key (optional). Used as <code>KIRO_API_KEY</code> for the agent. Without it, the agent uses the environment SillyTavern was started from, or <code>kiro-cli login</code>.</small>
                    <div class="kab_row">
                        <input id="kab_api_key" class="text_pole" type="password" autocomplete="off" placeholder="Paste a key to save it">
                        <div id="kab_api_key_save" class="menu_button">Save</div>
                        <div id="kab_api_key_clear" class="menu_button">Remove</div>
                    </div>
                    <small>The key is saved on the server in <code>plugins/kiro-acp/api-key.txt</code> (readable by your user only) and is never sent back to the browser.</small>
                    <hr>
                    </div>
                    <div id="kab_status"><small></small></div>
                    <div class="kab_row">
                        <div id="kab_refresh" class="menu_button">Refresh status</div>
                        <div id="kab_new_session" class="menu_button">New session</div>
                    </div>
                </div>
            </div>
        </div>
    </div>`;
}

function stopLoginPolling() {
    clearTimeout(loginTimer);
    loginRequest++;
}

function renderLogin(login) {
    const pending = login.state === 'pending';
    const messages = {
        idle: 'Copilot login has not started.',
        pending: 'Waiting for GitHub device login.',
        success: 'Copilot login succeeded.',
        error: `Copilot login failed: ${login.error || 'Unknown error'}`,
    };
    document.getElementById('kab_login_status').textContent = messages[login.state] ?? 'Unknown Copilot login state.';
    document.getElementById('kab_login_device').style.display = pending ? '' : 'none';
    document.getElementById('kab_login_url').textContent = pending ? (login.url ?? '') : '';
    document.getElementById('kab_login_code').textContent = pending ? (login.code ?? '') : '';
    document.getElementById('kab_login_start').disabled = loginActionPending || pending;
    document.getElementById('kab_login_cancel').disabled = loginActionPending || !pending;
    document.getElementById('kab_login_refresh').disabled = loginActionPending;
}

async function refreshLogin() {
    stopLoginPolling();
    const request = loginRequest;
    try {
        const login = await api('/copilot/login');
        if (request !== loginRequest || currentBackend !== 'copilot') return;
        renderLogin(login);
        if (login.state === 'pending') {
            loginTimer = setTimeout(refreshLogin, POLL_MS);
        }
    } catch {
        if (request !== loginRequest || currentBackend !== 'copilot') return;
        renderLogin({ state: 'error', error: 'Could not read login status. Use Refresh login to retry.' });
    }
}

async function changeLogin(method) {
    stopLoginPolling();
    const request = loginRequest;
    loginActionPending = true;
    document.getElementById('kab_login_start').disabled = true;
    document.getElementById('kab_login_cancel').disabled = true;
    document.getElementById('kab_login_refresh').disabled = true;
    try {
        await api('/copilot/login', { method });
        console.info(`Kiro ACP Bridge: Copilot login ${method === 'POST' ? 'started' : 'cancelled'}.`);
        loginActionPending = false;
        if (currentBackend === 'copilot') await refreshLogin();
    } catch (error) {
        loginActionPending = false;
        if (currentBackend !== 'copilot') return;
        if (request !== loginRequest) {
            await refreshLogin();
            return;
        }
        renderLogin({
            state: 'error',
            error: error.status === 409 ? 'The bridge is busy. Try again after the current turn.' : `Could not ${method === 'POST' ? 'start' : 'cancel'} login. Use Refresh login to check its status.`,
        });
    }
}

async function refreshStatus() {
    const statusElement = document.querySelector('#kab_status small');
    try {
        const status = await api('/status');
        const backend = status.backend === 'copilot' ? 'copilot' : 'kiro';
        document.getElementById('kab_backend').value = backend;
        document.getElementById('kab_kiro').style.display = backend === 'kiro' ? '' : 'none';
        document.getElementById('kab_copilot').style.display = backend === 'copilot' ? '' : 'none';
        if (backend !== currentBackend) {
            currentBackend = backend;
            stopLoginPolling();
            renderLogin({ state: 'idle' });
            if (backend === 'copilot') {
                document.getElementById('kab_login_status').textContent = 'Checking Copilot login status…';
                document.getElementById('kab_login_start').disabled = true;
                document.getElementById('kab_login_cancel').disabled = true;
                refreshLogin();
            }
        }
        const lines = [
            status.running ? `Running, session <code>${escapeHtml(status.sessionId)}</code>` : 'Not started yet. It starts on the first message.',
            status.modes?.current ? `Agent: <b>${escapeHtml(status.modes.current)}</b>` : '',
            backend === 'kiro' ? `API key: ${{ extension: 'saved in this extension', environment: 'from the environment SillyTavern was started in' }[status.apiKey] ?? 'none set (uses <code>kiro-cli login</code> if signed in)'}` : '',
            backend === 'kiro' ? `Engine ${escapeHtml(status.engine)}, workspace trust: ${escapeHtml(status.workspaceTrust ?? 'default')}` : 'Copilot uses its own workspace and tool permissions; Kiro workspace trust does not apply.',
            `Workspace: <code>${escapeHtml(status.cwd)}</code>`,
            `Persona: ${escapeHtml(({
                off: 'off, the character card is not sent',
                prefix: 'sent as text with the first message',
                agent: backend === 'copilot' ? 'sent as text to Copilot' : 'written as a Kiro agent',
            })[status.persona?.mode] ?? status.persona?.mode)}${status.persona?.delivery ? ` (this session: ${escapeHtml(status.persona.delivery)}${status.persona.agent ? ` <code>${escapeHtml(status.persona.agent)}</code>` : ''})` : ''}`,
            status.busy ? 'Working on a turn' : '',
            ...(status.warnings ?? []).map(warning => `<b>Warning:</b> ${escapeHtml(warning)}`),
            status.lastError ? `<b>Last error:</b> ${escapeHtml(status.lastError.message)}` : '',
        ].filter(Boolean);
        statusElement.innerHTML = lines.join('<br>');
    } catch {
        statusElement.textContent = 'Could not read the plugin status.';
    }
}

async function initSettings() {
    document.getElementById('extensions_settings2')?.insertAdjacentHTML('beforeend', settingsHtml());

    try {
        const connection = await api('/connection');
        /** @type {HTMLInputElement} */ (document.getElementById('kab_url')).value = connection.url;
        /** @type {HTMLInputElement} */ (document.getElementById('kab_key')).value = connection.key;
        /** @type {HTMLInputElement} */ (document.getElementById('kab_model')).value = connection.model;
        document.getElementById('kab_available').style.display = '';
        await refreshStatus();
    } catch {
        document.getElementById('kab_unavailable').style.display = '';
        return false;
    }

    document.getElementById('kab_refresh').addEventListener('click', refreshStatus);
    document.getElementById('kab_backend').addEventListener('change', async event => {
        const select = event.currentTarget;
        const previous = currentBackend;
        select.disabled = true;
        try {
            await api('/backend', { method: 'POST', body: JSON.stringify({ backend: select.value }) });
            console.info(`Kiro ACP Bridge: backend changed to ${select.value}.`);
        } catch (error) {
            select.value = previous;
            toastr.error(error.status === 409 ? 'Cannot change backend while a turn is running.' : 'Could not change backend.', 'Kiro ACP Bridge');
        } finally {
            await refreshStatus();
            select.disabled = false;
        }
    });
    document.getElementById('kab_login_start').addEventListener('click', () => changeLogin('POST'));
    document.getElementById('kab_login_cancel').addEventListener('click', () => changeLogin('DELETE'));
    document.getElementById('kab_login_refresh').addEventListener('click', refreshLogin);
    document.getElementById('kab_copy_key').addEventListener('click', async () => {
        await navigator.clipboard.writeText(/** @type {HTMLInputElement} */ (document.getElementById('kab_key')).value);
        toastr.success('Key copied', 'Kiro ACP Bridge');
    });
    const keyInput = /** @type {HTMLInputElement} */ (document.getElementById('kab_api_key'));
    const saveKey = async () => {
        const key = keyInput.value.trim();
        if (!key) {
            return;
        }
        try {
            await api('/api-key', { method: 'POST', body: JSON.stringify({ key }) });
            keyInput.value = '';
            toastr.success('API key saved. Kiro restarts with it on the next message.', 'Kiro ACP Bridge');
        } catch (error) {
            toastr.error(error.status === 409 ? 'Kiro is working on a turn' : 'Could not save the key (no spaces or line breaks allowed)', 'Kiro ACP Bridge');
        }
        refreshStatus();
    };
    document.getElementById('kab_api_key_save').addEventListener('click', saveKey);
    keyInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
            saveKey();
        }
    });
    document.getElementById('kab_api_key_clear').addEventListener('click', async () => {
        try {
            await api('/api-key', { method: 'DELETE' });
            toastr.success('API key removed', 'Kiro ACP Bridge');
        } catch (error) {
            toastr.error(error.status === 409 ? 'Kiro is working on a turn' : 'Could not remove the key', 'Kiro ACP Bridge');
        }
        refreshStatus();
    });
    document.getElementById('kab_new_session').addEventListener('click', async () => {
        try {
            await api('/session/new', { method: 'POST', body: '{}' });
            toastr.success('Started a new agent session', 'Kiro ACP Bridge');
        } catch (error) {
            toastr.error(error.status === 409 ? 'The agent is working on a turn' : 'Could not start a new session', 'Kiro ACP Bridge');
        }
        refreshStatus();
    });
    return true;
}

/**
 * Attaches the credits the latest agent turn used to the message it produced.
 * @param {number} messageId Message ID
 */
async function onMessageReceived(messageId) {
    const message = getContext().chat[messageId];
    if (!message || message.is_user || message.is_system || message.extra?.model !== KIRO_MODEL) {
        return;
    }

    let turn;
    try {
        turn = await api('/turns/last');
    } catch {
        return;
    }

    // The turn must be new and must have finished after this generation started
    const generationStart = new Date(message.gen_started).getTime();
    if (!turn || attachedTurns.has(turn.id) || !Number.isFinite(generationStart) || turn.finishedAt < generationStart - 1000) {
        return;
    }
    attachedTurns.add(turn.id);

    if (getContext().chat[messageId] !== message) return;
    const key = turn.provider === 'copilot' ? 'copilot_credits' : 'kiro_credits';
    const credits = { credits: turn.credits, elapsedMs: turn.elapsedMs, tools: turn.tools, ...(turn.provider === 'copilot' ? { partial: turn.partial } : {}) };
    message.extra = message.extra ?? {};
    delete message.extra[key === 'kiro_credits' ? 'copilot_credits' : 'kiro_credits'];
    message.extra[key] = credits;
    const swipeInfo = message.swipe_info?.[message.swipe_id];
    if (swipeInfo) {
        swipeInfo.extra = swipeInfo.extra ?? {};
        delete swipeInfo.extra[key === 'kiro_credits' ? 'copilot_credits' : 'kiro_credits'];
        swipeInfo.extra[key] = credits;
    }
    renderOneCredits(messageId);
    saveChatDebounced();
}

function formatCredits(value) {
    return value >= 1 ? value.toFixed(2) : value.toFixed(3);
}

/**
 * Shows the credits of a message below its token counter.
 * @param {HTMLElement} element Message element (.mes)
 */
function renderCredits(element) {
    const messageId = Number(element.getAttribute('mesid'));
    const extra = getContext().chat[messageId]?.extra;
    const isCopilot = Boolean(extra?.copilot_credits);
    const credits = isCopilot ? extra.copilot_credits : extra?.kiro_credits;
    let display = element.querySelector('.kab_credits');

    if (!credits || typeof credits.credits !== 'number') {
        display?.remove();
        return;
    }

    if (!display) {
        const anchor = element.querySelector('.tokenCounterDisplay');
        if (!anchor) {
            return;
        }
        display = document.createElement('div');
        display.classList.add('kab_credits');
        anchor.after(display);
    }

    const formatted = isCopilot && credits.credits > 0 && credits.credits < 0.001 ? credits.credits.toPrecision(2) : formatCredits(credits.credits);
    display.textContent = `${credits.partial ? '≥' : ''}${formatted} ${isCopilot ? 'AIC' : 'cr'}`;
    const lines = [isCopilot ? `Copilot AI credits${credits.partial ? ' (partial)' : ''}: ${credits.credits}` : `Kiro credits: ${credits.credits}`];
    if (typeof credits.elapsedMs === 'number') {
        lines.push(`Time: ${(credits.elapsedMs / 1000).toFixed(1)} s`);
    }
    if (credits.tools?.length) {
        lines.push(`Tools: ${credits.tools.join(', ')}`);
    }
    display.setAttribute('title', lines.join('\n'));
}

function renderAllCredits() {
    document.querySelectorAll('#chat .mes').forEach(x => renderCredits(/** @type {HTMLElement} */ (x)));
}

function renderOneCredits(messageId) {
    const element = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
    if (element) {
        renderCredits(/** @type {HTMLElement} */ (element));
    }
}

function initCredits() {
    eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
    eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, renderOneCredits);
    eventSource.on(event_types.MESSAGE_SWIPED, renderOneCredits);
    eventSource.on(event_types.MESSAGE_UPDATED, renderOneCredits);
    eventSource.on(event_types.CHAT_CHANGED, renderAllCredits);
    eventSource.on(event_types.MORE_MESSAGES_LOADED, renderAllCredits);

    const chatElement = document.getElementById('chat');
    if (chatElement) {
        new MutationObserver(mutations => {
            for (const mutation of mutations) {
                mutation.addedNodes.forEach(node => {
                    if (node instanceof HTMLElement && node.classList.contains('mes')) {
                        renderCredits(node);
                    }
                });
            }
        }).observe(chatElement, { childList: true });
    }
    renderAllCredits();
}

(async function init() {
    const available = await initSettings();
    if (available) {
        poll();
        initCredits();
    }
})();
