import { requireAdminMiddleware } from '../../src/users.js';
import { loadConfig, saveApiKey } from './config.js';
import { startOpenAiServer } from './openai-server.js';
import { KiroSession } from './session.js';

export const info = {
    id: 'kiro-acp',
    name: 'Kiro ACP',
    description: 'Connects SillyTavern to Kiro CLI over the Agent Client Protocol, with an OpenAI-compatible endpoint and permission prompts.',
};

const log = (message) => console.log(`[kiro-acp] ${message}`);

/** @type {import('node:http').Server|null} */
let server = null;
/** @type {KiroSession|null} */
let session = null;

/**
 * @param {import('express').Router} router Router mounted at /api/plugins/kiro-acp
 */
export async function init(router) {
    const config = loadConfig();
    session = new KiroSession(config, log);

    try {
        server = await startOpenAiServer(config, session, log);
        log(`OpenAI-compatible server listening on http://127.0.0.1:${config.port}/v1 (workspace: ${config.cwd}, trust: ${config.workspaceTrust ?? 'default'})`);
    } catch (error) {
        log(`could not start the local server on port ${config.port}: ${error.message}`);
    }

    // Everything below controls an agent that can run commands, so it is admin-only
    router.use(requireAdminMiddleware);

    router.get('/status', (_request, response) => response.send(session.status()));

    // What to enter in SillyTavern's Custom (OpenAI-compatible) connection
    router.get('/connection', (_request, response) => response.send({
        url: `http://127.0.0.1:${config.port}/v1`,
        key: config.token,
        model: 'kiro-agent',
    }));

    router.post('/session/new', async (_request, response) => {
        try {
            await session.newSession();
            response.send(session.status());
        } catch (error) {
            response.status(error.code === 'BUSY' ? 409 : 500).send({ error: error.message });
        }
    });

    // The key is only ever written here, never returned. /status reports where the agent's key comes from.
    router.post('/api-key', (request, response) => {
        const key = typeof request.body?.key === 'string' ? request.body.key.trim() : '';
        if (!key || key.length > 500 || /\s/.test(key)) {
            return response.status(400).send({ error: 'Enter the key without spaces or line breaks' });
        }
        if (session.busy) {
            return response.status(409).send({ error: 'Kiro is working on a turn' });
        }
        saveApiKey(key);
        config.apiKey = key;
        session.shutdown(); // the next message starts Kiro with the new key
        response.send(session.status());
    });

    router.delete('/api-key', (_request, response) => {
        if (session.busy) {
            return response.status(409).send({ error: 'Kiro is working on a turn' });
        }
        saveApiKey(null);
        config.apiKey = null;
        session.shutdown();
        response.send(session.status());
    });

    // Credits the latest turn used, for the extension to attach to the message
    router.get('/turns/last', (_request, response) => {
        if (!session.lastTurn) {
            return response.sendStatus(404);
        }
        response.send(session.lastTurn);
    });

    router.get('/permissions', (_request, response) => response.send(session.listPermissions()));

    router.post('/permissions/:id', (request, response) => {
        const optionId = typeof request.body?.optionId === 'string' ? request.body.optionId : null;
        try {
            const answered = session.answerPermission(request.params.id, optionId);
            response.sendStatus(answered ? 204 : 404);
        } catch (error) {
            response.status(400).send({ error: error.message });
        }
    });
}

export async function exit() {
    session?.shutdown();
    await new Promise(resolve => (server ? server.close(() => resolve(undefined)) : resolve(undefined)));
}
