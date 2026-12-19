import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CopilotLogin } from '../copilot-login.js';
import { KiroSession } from '../session.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-bridge-'));
const command = path.join(here, 'fake-copilot');
const waitFor = async predicate => {
    for (let i = 0; i < 200; i++) {
        if (predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for fake Copilot');
};

const login = new CopilotLogin(command, home);
try {
    process.env.COPILOT_GITHUB_TOKEN = 'must-not-reach-child';
    login.start();
    assert.throws(() => login.start());
    await waitFor(() => login.status().code);
    assert.deepEqual(login.status(), { state: 'pending', url: 'https://github.com/login/device', code: 'ABCD-1234', error: null });
    await waitFor(() => login.status().state === 'success');
    assert.equal(login.status().code, null);
    login.start();
    login.cancel();
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(login.status().state, 'idle');

    const missing = new CopilotLogin(path.join(home, 'missing'), home);
    missing.start();
    await waitFor(() => missing.status().state === 'error');
    assert.match(missing.status().error, /Could not start/);

    const config = {
        backend: 'copilot', copilotCommand: command, copilotHome: home, command: 'unused', engine: 'v3',
        workspaceTrust: 'untrusted', cwd: here, extraArgs: [], launchArgs: null, debug: false,
        apiKey: 'kiro-key', persona: 'agent', promptField: 'prompt', mode: null, model: null,
    };
    const session = new KiroSession(config, () => {});
    try {
        let output = '';
        await session.runTurn('hello NOPERM', { persona: 'A character', onUpdate: update => {
            if (update.sessionUpdate === 'agent_message_chunk') output += update.content.text;
        } });
        assert.match(output, /A character/);
        assert.equal(session.status().persona.delivery, 'prefix');
        assert.equal(session.status().backend, 'copilot');
        await session.runTurn('COPILOT_USAGE NOPERM', { onUpdate: () => {} });
        assert.equal(session.lastTurn.provider, 'copilot');
        assert.equal(session.lastTurn.credits, 0.3);
        assert.equal(session.lastTurn.partial, true);
        await session.runTurn('no usage NOPERM', { onUpdate: () => {} });
        assert.equal(session.lastTurn, null, 'a turn without usage must not reuse previous credits');
        const answerer = (async () => {
            await waitFor(() => session.listPermissions().length > 0);
            const permission = session.listPermissions()[0];
            assert.throws(() => session.answerPermission(permission.id, 'not-offered'));
            session.answerPermission(permission.id, 'reject');
        })();
        output = '';
        await session.runTurn('request permission', { onUpdate: update => {
            if (update.sessionUpdate === 'agent_message_chunk') output += update.content.text;
        } });
        await answerer;
        assert.equal(output, 'denied');
    } finally {
        session.shutdown();
    }
    console.log('Copilot login, cancellation and ACP session OK');
} finally {
    delete process.env.COPILOT_GITHUB_TOKEN;
    login.cancel();
    fs.rmSync(home, { recursive: true, force: true });
}
