import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { AcpClient } from './acp-client.js';
import { copilotEnv } from './copilot-login.js';
import { personaHash, withPersona, writePersonaAgent } from './persona.js';

/**
 * One long-lived Kiro ACP session shared by all requests.
 *
 * Kiro keeps the conversation history in its session, so only the newest user message is sent for each turn.
 * Permission requests from the agent are held until a person answers them. They are never approved automatically.
 */
export class KiroSession extends EventEmitter {
    /**
     * @param {import('./config.js').PluginConfig} config Plugin configuration
     * @param {(message: string) => void} log Logger
     */
    constructor(config, log) {
        super();
        this.config = config;
        this.log = log;
        /** @type {AcpClient|null} */
        this.client = null;
        /** @type {string|null} */
        this.sessionId = null;
        /** @type {Promise<void>|null} */
        this.starting = null;
        /** @type {{ onUpdate: (update: any) => void, startedAt: number, usageIds: Set<string>, nanoCredits: number, usageReported: boolean, usagePartial: boolean }|null} */
        this.turn = null;
        /** @type {Map<string, { id: string, rpcId: string|number, sessionId: string, toolCall: any, options: any[], meta: any, createdAt: number }>} */
        this.permissions = new Map();
        this.agentInfo = null;
        this.modes = null;
        this.promptField = config.promptField;
        /** Set when the installed Kiro CLI is too old to know --workspace-trust */
        this.trustFlagUnsupported = false;
        /** @type {string[]} stderr lines of the latest start attempt */
        this.lastStderr = [];
        /** @type {string[]} */
        this.warnings = [];
        /** @type {{ message: string, at: number }|null} */
        this.lastError = null;
        /** @type {{ id: string, finishedAt: number, credits: number, elapsedMs: number|null, status: string|null, tools: string[], provider?: string, partial?: boolean }|null} */
        this.lastTurn = null;
        this.#resetConversation();
    }

    /** Forgets what this conversation was set up with. Called whenever the Kiro session is replaced. */
    #resetConversation() {
        /** @type {string|null} Hash of the persona the session was last given */
        this.personaHash = null;
        /** @type {string|null} */
        this.personaText = null;
        /** @type {string|null} Name of the generated agent the session was started with */
        this.agentName = null;
        this.agentVerified = false;
        /** @type {'prefix'|'agent'|'agent-fallback'|null} */
        this.personaDelivery = null;
        this.turnCount = 0;
    }

    get busy() {
        return this.turn !== null;
    }

    status() {
        return {
            backend: this.config.backend ?? 'kiro',
            running: Boolean(this.client?.running),
            sessionId: this.sessionId,
            busy: this.busy,
            engine: this.config.engine,
            workspaceTrust: this.config.workspaceTrust,
            cwd: this.config.cwd,
            agentInfo: this.agentInfo,
            modes: this.modes && {
                current: this.modes.currentModeId ?? null,
                available: (this.modes.availableModes ?? []).map(({ id, name, description }) => ({ id, name, description })),
            },
            persona: { mode: this.config.persona, delivery: this.personaDelivery, agent: this.agentName },
            pendingPermissions: this.permissions.size,
            apiKey: this.config.backend === 'copilot' ? null : (this.config.apiKey ? 'extension' : (process.env.KIRO_API_KEY ? 'environment' : null)),
            warnings: this.warnings,
            lastError: this.lastError,
        };
    }

    listPermissions() {
        return [...this.permissions.values()].map(({ id, toolCall, options, meta, createdAt }) => ({ id, toolCall, options, meta, createdAt }));
    }

    /**
     * Answers a pending permission request. Only options the agent offered are accepted.
     * @param {string} id Permission request ID
     * @param {string|null} optionId Chosen option ID, or null to cancel
     * @returns {boolean} True if the request existed and was answered
     */
    answerPermission(id, optionId) {
        const entry = this.permissions.get(id);
        if (!entry) {
            return false;
        }
        if (optionId !== null && !entry.options.some(option => option?.optionId === optionId)) {
            throw new Error('Unknown option for this permission request');
        }
        this.permissions.delete(id);
        this.client?.respond(entry.rpcId, {
            outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId },
        });
        return true;
    }

    #cancelAllPermissions() {
        for (const id of [...this.permissions.keys()]) {
            this.answerPermission(id, null);
        }
    }

    /**
     * Starts the process and creates a session if there is none yet.
     */
    async ensureSession() {
        if (this.client?.running && this.sessionId) {
            return;
        }
        if (!this.starting) {
            this.starting = this.#start().finally(() => {
                this.starting = null;
            });
        }
        await this.starting;
    }

    /**
     * Drops the current session and creates a fresh one.
     */
    async newSession() {
        if (this.busy) {
            throw Object.assign(new Error('A turn is in progress'), { code: 'BUSY' });
        }
        this.shutdown();
        await this.ensureSession();
    }

    /** Stops the process but keeps what the conversation was set up with (for restarts during startup). */
    #stopProcess() {
        this.#cancelAllPermissions();
        this.client?.stop();
        this.client = null;
        this.sessionId = null;
    }

    shutdown() {
        this.#stopProcess();
        this.#resetConversation();
    }

    async #start() {
        try {
            await this.#startOnce();
        } catch (error) {
            // --workspace-trust needs Kiro CLI 3.9 or later. Older CLIs reject it, so retry once without it.
            if (this.config.backend !== 'copilot' && !this.trustFlagUnsupported && this.lastStderr.some(line => line.includes('--workspace-trust'))) {
                this.trustFlagUnsupported = true;
                const warning = `This Kiro CLI does not support --workspace-trust (needs 3.9 or later), so the workspace is trusted. Run \`kiro-cli update\` to restrict it.`;
                this.warnings.push(warning);
                this.log(`warning: ${warning}`);
                await this.#startOnce();
                return;
            }
            throw error;
        }
    }

    async #startOnce() {
        const { command, engine, workspaceTrust, cwd, extraArgs, debug } = this.config;
        const isCopilot = this.config.backend === 'copilot';
        const args = isCopilot ? ['--acp'] : (this.config.launchArgs ?? ['acp', `--agent-engine=${engine}`]);
        if (!isCopilot && !this.config.launchArgs) {
            if (engine === 'v3' && workspaceTrust && !this.trustFlagUnsupported) {
                args.push(`--workspace-trust=${workspaceTrust}`);
            }
            args.push(...extraArgs);
        }
        this.lastStderr = [];

        const client = new AcpClient({
            command: isCopilot ? this.config.copilotCommand : command,
            args,
            cwd,
            env: isCopilot ? copilotEnv(this.config.copilotHome) : (this.config.apiKey ? { KIRO_API_KEY: this.config.apiKey } : {}),
            onStderr: line => {
                this.lastStderr.push(line);
                if (debug || /warn|error|fail/i.test(line)) {
                    this.log(`stderr: ${line}`);
                }
            },
        });
        this.client = client;

        client.on('notification', (method, params) => {
            if (method === 'session/update' && params?.sessionId === this.sessionId) {
                this.#recordMetering(params.update);
                this.turn?.onUpdate(params.update);
            }
            if (isCopilot && method === 'github.com/copilot/sessionEvent' && params?.sessionId === this.sessionId && params.type === 'assistant.usage') {
                this.#recordCopilotUsage(params.data);
            }
        });
        client.on('request', (id, method, params) => this.#handleAgentRequest(id, method, params));
        client.on('exit', () => {
            if (this.client === client) {
                // A process that dies while starting must not wipe what the next attempt needs (the retry without
                // --workspace-trust, for one). Only a session that was running loses its conversation.
                const hadSession = this.sessionId !== null;
                this.client = null;
                this.sessionId = null;
                this.permissions.clear();
                if (hadSession) {
                    this.#resetConversation();
                }
            }
        });

        client.start();

        try {
            const init = await client.request('initialize', {
                protocolVersion: 1,
                // No fs or terminal capabilities: the agent runs its own tools on this machine
                clientCapabilities: isCopilot ? { _meta: { 'github.com/copilot': { interactive: true, events: ['assistant.usage'] } } } : {},
                clientInfo: { name: 'sillytavern-kiro-acp', version: '0.1.0' },
            });
            this.agentInfo = init?.agentInfo ?? null;

            /** @type {any} */
            const sessionParams = { cwd, mcpServers: [] };
            const modeId = this.agentName ?? this.config.mode;
            if (!isCopilot && engine === 'v3' && (modeId || this.config.model)) {
                sessionParams._meta = { kiro: { modeId: modeId ?? undefined, modelId: this.config.model ?? undefined } };
            }
            this.agentVerified = false;
            const session = await client.request('session/new', sessionParams);
            this.sessionId = session?.sessionId ?? null;
            this.modes = session?.modes ?? null;
            if (!this.sessionId) {
                throw new Error('session/new returned no sessionId');
            }
            this.log(`session ${this.sessionId} ready (${this.agentInfo?.name ?? 'agent'} ${this.agentInfo?.version ?? ''})`);
        } catch (error) {
            this.#stopProcess();
            // When the process dies on startup its stderr says why (for example "You are not logged in")
            const detail = this.lastStderr.map(line => line.trim()).filter(line => line && !/^\[(INFO|DEBUG)\]/.test(line)).slice(-3).join(' | ');
            if (detail && /exited|Could not run/.test(error.message)) {
                error.message += `: ${detail}`;
            }
            throw error;
        }
    }

    /**
     * Kiro reports what a turn cost in credits when it completes.
     * @param {any} update `session/update` payload
     */
    #recordMetering(update) {
        const kiro = update?.sessionUpdate === 'session_info_update' ? update._meta?.kiro : null;
        if (kiro?.kind !== 'turn_completion' || !Array.isArray(kiro.promptTurnSummaries)) {
            return;
        }
        const summaries = kiro.promptTurnSummaries.filter(x => x?.unit === 'credit' && typeof x.usage === 'number');
        if (!summaries.length) {
            return;
        }
        this.lastTurn = {
            id: randomUUID(),
            finishedAt: Date.now(),
            credits: summaries.reduce((sum, x) => sum + x.usage, 0),
            elapsedMs: typeof kiro.elapsedTime === 'number' ? kiro.elapsedTime : null,
            status: typeof kiro.status === 'string' ? kiro.status : null,
            tools: [...new Set(kiro.promptTurnSummaries.flatMap(x => Array.isArray(x?.usedTools) ? x.usedTools : []))],
        };
        this.log(`turn used ${this.lastTurn.credits.toFixed(4)} credits`);
    }

    #recordCopilotUsage(data) {
        const turn = this.turn;
        if (!turn || !data || typeof data !== 'object') return;
        const usageId = data.accounting?.usageId;
        if (typeof usageId === 'string') {
            if (turn.usageIds.has(usageId)) return;
            turn.usageIds.add(usageId);
        }
        const nanoCredits = data.copilotUsage?.totalNanoAiu;
        if (typeof nanoCredits === 'number' && Number.isFinite(nanoCredits) && nanoCredits >= 0) {
            turn.nanoCredits += nanoCredits;
            turn.usageReported = true;
        } else {
            turn.usagePartial = true;
        }
        if (data.aiCreditsStatus !== 'complete') turn.usagePartial = true;
        if (!turn.usageReported) return;
        this.lastTurn = {
            id: this.lastTurn?.provider === 'copilot' ? this.lastTurn.id : randomUUID(),
            finishedAt: Date.now(),
            provider: 'copilot',
            credits: turn.nanoCredits / 1e9,
            partial: turn.usagePartial,
            elapsedMs: Date.now() - turn.startedAt,
            status: null,
            tools: [],
        };
    }

    #handleAgentRequest(id, method, params) {
        if (method === 'session/request_permission' && params?.sessionId === this.sessionId) {
            const permission = {
                id: randomUUID(),
                rpcId: id,
                sessionId: params.sessionId,
                toolCall: params.toolCall ?? {},
                options: Array.isArray(params.options) ? params.options : [],
                meta: params._meta ?? null,
                createdAt: Date.now(),
            };
            this.permissions.set(permission.id, permission);
            this.turn?.onUpdate({ sessionUpdate: '_permission_request', permission });
            return;
        }
        // Anything else (file system, terminal, unknown methods) is not supported. Answer so the agent never waits.
        this.client?.respondError(id, -32601, `Method not supported by this client: ${method}`);
    }

    /**
     * Decides how the persona reaches Kiro for this turn.
     * - First persona of a session: as a generated agent (`agent` mode, only while the session has no history),
     *   otherwise as text in front of the message.
     * - A changed persona later in the same session: as text, announced as a replacement. The session is kept.
     * @param {string} text User message
     * @param {string} persona Persona text from SillyTavern, possibly empty
     * @returns {string} The text to send
     */
    #preparePersona(text, persona) {
        if (this.config.persona === 'off' || !persona) {
            return text;
        }
        const hash = personaHash(persona);
        if (hash === this.personaHash) {
            return text;
        }

        const isUpdate = this.personaHash !== null;
        if (!isUpdate && this.config.persona === 'agent' && this.turnCount === 0 && this.config.backend !== 'copilot') {
            try {
                const agentsDirectory = this.config.agentsDir ?? path.join(this.config.cwd, '.kiro', 'agents');
                const name = writePersonaAgent(agentsDirectory, persona, hash);
                // The agent must exist before the session starts, so a session without history is restarted
                if (this.client?.running) {
                    this.shutdown();
                }
                this.personaHash = hash;
                this.personaText = persona;
                this.agentName = name;
                this.personaDelivery = 'agent';
                return text;
            } catch (error) {
                this.#warn(`could not write the persona agent (${error.message}); sending the persona as text instead`);
            }
        }

        this.personaHash = hash;
        this.personaText = persona;
        this.personaDelivery = this.personaDelivery ?? 'prefix';
        return withPersona(persona, text, isUpdate);
    }

    /**
     * After the session has started, checks that Kiro actually loaded the generated agent. It may not (an untrusted
     * workspace does not load workspace agents on newer CLIs, and the v2 engine ignores the requested mode).
     * @param {string} outgoing Text prepared by #preparePersona
     * @param {string} text The user's original message
     * @returns {string} The text to send
     */
    #verifyPersonaAgent(outgoing, text) {
        if (!this.agentName || this.agentVerified) {
            return outgoing;
        }
        this.agentVerified = true;
        if (this.modes?.currentModeId === this.agentName) {
            return outgoing;
        }
        this.#warn(`Kiro did not load the generated agent ${this.agentName} (is the workspace trusted, and is the engine v3?). Sending the persona as text instead.`);
        this.agentName = null;
        this.personaDelivery = 'agent-fallback';
        return withPersona(this.personaText, text, false);
    }

    #warn(message) {
        if (!this.warnings.includes(message)) {
            this.warnings.push(message);
        }
        this.log(`warning: ${message}`);
    }

    /**
     * Sends one user message and streams the agent's updates until the turn ends.
     * @param {string} text User message
     * @param {object} handlers Handlers
     * @param {(update: any) => void} handlers.onUpdate Receives every `session/update` of the turn
     * @param {AbortSignal} [handlers.signal] Cancels the turn
     * @param {string} [handlers.persona] SillyTavern's character/persona text, if it should reach the agent
     * @returns {Promise<{ stopReason: string|null }>}
     */
    async runTurn(text, { onUpdate, signal, persona = '' }) {
        if (this.busy) {
            throw Object.assign(new Error('The agent is busy with another turn'), { code: 'BUSY' });
        }
        // Claim the turn before awaiting, so concurrent requests cannot both pass the check
        this.turn = { onUpdate, startedAt: Date.now(), usageIds: new Set(), nanoCredits: 0, usageReported: false, usagePartial: false };
        this.lastTurn = null; // a turn without metering must not inherit the previous turn's credits
        const onAbort = () => {
            if (this.sessionId) {
                this.client?.notify('session/cancel', { sessionId: this.sessionId });
            }
            this.#cancelAllPermissions();
        };

        try {
            let outgoing = this.#preparePersona(text, persona);
            await this.ensureSession();
            outgoing = this.#verifyPersonaAgent(outgoing, text);
            if (signal?.aborted) {
                throw Object.assign(new Error('Aborted'), { code: 'ABORTED' });
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            this.turnCount++;

            const content = [{ type: 'text', text: outgoing }];
            let result;
            try {
                result = await this.client.request('session/prompt', { sessionId: this.sessionId, [this.promptField]: content }, { timeoutMs: 0 });
            } catch (error) {
                // Kiro's docs show `content`, the ACP spec says `prompt`. Fall back once if the field name is rejected.
                if (error.code === -32602 && this.promptField === 'prompt') {
                    this.promptField = 'content';
                    this.log('session/prompt rejected `prompt`, retrying with `content`');
                    result = await this.client.request('session/prompt', { sessionId: this.sessionId, content }, { timeoutMs: 0 });
                } else {
                    throw error;
                }
            }
            if (this.lastTurn?.provider === 'copilot') {
                this.lastTurn.finishedAt = Date.now();
                this.lastTurn.elapsedMs = Date.now() - this.turn.startedAt;
            }
            return { stopReason: result?.stopReason ?? null };
        } catch (error) {
            if (error.code !== 'ABORTED') {
                this.lastError = { message: error.message, at: Date.now() };
            }
            throw error;
        } finally {
            signal?.removeEventListener('abort', onAbort);
            this.turn = null;
            this.#cancelAllPermissions();
        }
    }
}
