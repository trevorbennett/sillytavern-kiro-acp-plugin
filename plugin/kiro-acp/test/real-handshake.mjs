// Starts the real `kiro-cli acp`, does initialize + session/new, prints the result. Optional: --prompt "text" sends one turn.
// Usage: node test/real-handshake.mjs [--engine v2|v3] [--mode agent-name] [--prompt "Reply with the word ok"]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KiroSession } from '../session.js';

const arg = name => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : null; };
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-acp-'));
const config = {
    command: 'kiro-cli', engine: arg('engine') ?? 'v3', workspaceTrust: 'untrusted', cwd, mode: arg('mode'), model: null,
    toolDisplay: 'reasoning', port: 0, extraArgs: [], launchArgs: null, promptField: 'prompt', debug: true, token: '',
};

const session = new KiroSession(config, message => console.log('[log]', message));
try {
    await session.ensureSession();
    console.log(JSON.stringify(session.status(), null, 2));

    const prompt = arg('prompt');
    if (prompt) {
        const kinds = [];
        let text = '';
        const { stopReason } = await session.runTurn(prompt, {
            onUpdate: update => {
                kinds.push(update.sessionUpdate);
                if (process.argv.includes('--raw')) console.log('UPDATE', JSON.stringify(update).slice(0, 400));
                if (update.sessionUpdate === 'agent_message_chunk') text += update.content?.text ?? '';
                if (update.sessionUpdate === '_permission_request') {
                    console.log('permission requested:', JSON.stringify(update.permission.toolCall), '-> cancelling');
                    session.answerPermission(update.permission.id, null);
                }
            },
        });
        console.log({ stopReason, update_kinds: [...new Set(kinds)], text });
        console.log('prompt field used:', session.promptField);
        console.log('last turn:', session.lastTurn);
    }
} catch (error) {
    console.error('FAILED:', error.message, error.code ?? '', error.data ? JSON.stringify(error.data) : '');
    process.exitCode = 1;
} finally {
    session.shutdown();
    fs.rmSync(cwd, { recursive: true, force: true });
}
