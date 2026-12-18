// Checks the plugin's parts against a fake agent, no Kiro account needed: node test/smoke.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { formatUpdate, lastUserText, startOpenAiServer } from '../openai-server.js';
import { KiroSession } from '../session.js';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const config = {
    command: process.execPath, engine: 'v3', workspaceTrust: null, cwd: here, mode: null, model: null,
    toolDisplay: 'reasoning', persona: 'prefix', agentsDir: null, port: 5198, extraArgs: [], launchArgs: [path.join(here, 'fake-agent.mjs')],
    promptField: 'prompt', debug: false, token: 'test-token', apiKey: 'secret-from-extension',
};

// Pure helpers
assert.equal(lastUserText([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: [{ type: 'text', text: 'c' }] }]), 'c');
assert.equal(lastUserText([{ role: 'system', content: 'x' }]), null);
assert.deepEqual(formatUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } }, new Map(), 'reasoning'), { content: 'hi' });
assert.equal(formatUpdate({ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'T' }, new Map(), 'hidden'), null);
console.log('helpers ok');

const session = new KiroSession(config, () => { });
const server = await startOpenAiServer(config, session, () => { });
const base = `http://127.0.0.1:${config.port}/v1`;
const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' };

try {
    // Auth
    assert.equal((await fetch(`${base}/models`)).status, 401);
    assert.equal((await fetch(`${base}/models`, { headers: { Authorization: 'Bearer wrong-token' } })).status, 401);
    assert.equal((await fetch(`${base}/models`, { headers })).status, 200);
    console.log('auth ok');

    // The saved API key reaches the agent process as KIRO_API_KEY, and is not exposed by the status
    await session.ensureSession();
    assert.equal(session.agentInfo.version, 'secret-from-extension');
    assert.equal(session.status().apiKey, 'extension');
    // (the fake agent echoes the key in agentInfo to prove it arrived, so that field is excluded from the check)
    const { agentInfo, ...visible } = session.status();
    assert.ok(!JSON.stringify(visible).includes('secret-from-extension'));
    console.log('api key ok');

    // Streaming turn that needs a permission answer. Answer from a "UI" that polls like the extension does.
    const answerer = (async () => {
        while (session.listPermissions().length === 0) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        const [permission] = session.listPermissions();
        assert.equal(permission.toolCall.title, 'Run tests');
        assert.throws(() => session.answerPermission(permission.id, 'not-an-offered-option'));
        assert.equal(session.answerPermission(permission.id, 'accept'), true);
    })();

    const response = await fetch(`${base}/chat/completions`, {
        method: 'POST', headers,
        body: JSON.stringify({ stream: true, messages: [{ role: 'system', content: 'ignored' }, { role: 'user', content: 'hello kiro' }] }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    await answerer;
    const deltas = text.split('\n').filter(l => l.startsWith('data: ') && !l.includes('[DONE]')).map(l => JSON.parse(l.slice(6)).choices[0].delta);
    assert.ok(text.trim().endsWith('data: [DONE]'));
    // SillyTavern's system messages are the persona, so the first message carries them in front
    const streamed = deltas.map(d => d.content ?? '').join('');
    assert.match(streamed, /^echo: \[Roleplay setup/);
    assert.match(streamed, /ignored\n\n\[User message\]\nhello kiro$/);
    const reasoning = deltas.map(d => d.reasoning_content ?? d.reasoning ?? '').join('');
    assert.match(reasoning, /thinking/);
    assert.match(reasoning, /\[tool\] Run tests/);
    assert.match(reasoning, /waiting for your approval/);
    assert.match(reasoning, /\[tool completed\] Run tests/);
    console.log('streaming turn + permission ok');

    // Credits of the finished turn are summed over the summaries and kept for the extension
    assert.equal(session.lastTurn.credits, 0.75);
    assert.equal(session.lastTurn.elapsedMs, 1234);
    assert.deepEqual(session.lastTurn.tools, ['fs_write', 'shell']);
    console.log('credits ok');

    // Non-streaming turn, permission denied
    const denier = (async () => {
        while (session.listPermissions().length === 0) {
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        session.answerPermission(session.listPermissions()[0].id, 'reject');
    })();
    const plain = await (await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ messages: [{ role: 'user', content: 'again' }] }) })).json();
    await denier;
    assert.equal(plain.choices[0].message.content, 'denied');
    console.log('non-streaming turn + denial ok');

    // Busy: a second request while one waits for permission
    const first = fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ messages: [{ role: 'user', content: 'one' }] }) });
    while (session.listPermissions().length === 0) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    const second = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ messages: [{ role: 'user', content: 'two' }] }) });
    assert.equal(second.status, 429);
    session.answerPermission(session.listPermissions()[0].id, null); // cancel
    await (await first).text();
    console.log('busy ok');

    // Persona delivery
    const collect = async (target, text, persona) => {
        let reply = '';
        await target.runTurn(`${text} NOPERM`, { persona, onUpdate: u => { if (u.sessionUpdate === 'agent_message_chunk') reply += u.content.text; } });
        return reply;
    };
    const tempDirectory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-acp-test-'));
    const personaConfig = overrides => ({ ...config, cwd: tempDirectory(), apiKey: null, ...overrides });

    const prefix = new KiroSession(personaConfig({ persona: 'prefix' }), () => { });
    assert.match(await collect(prefix, 'one', 'You are Seraphina.'), /^echo: \[Roleplay setup[\s\S]*You are Seraphina\.\n\n\[User message\]\none NOPERM$/);
    assert.equal(await collect(prefix, 'two', 'You are Seraphina.'), 'echo: two NOPERM', 'same persona is only sent once');
    assert.equal(await collect(prefix, 'three', ''), 'echo: three NOPERM', 'no persona sends the message as is');
    assert.match(await collect(prefix, 'four', 'You are Marina.'), /has changed[\s\S]*You are Marina\.\n\n\[User message\]\nfour NOPERM$/);
    assert.equal(prefix.sessionId, 'sess_fake');
    prefix.shutdown();
    console.log('persona prefix ok');

    const off = new KiroSession(personaConfig({ persona: 'off' }), () => { });
    assert.equal(await collect(off, 'plain', 'You are Seraphina.'), 'echo: plain NOPERM');
    off.shutdown();
    console.log('persona off ok');

    const agentConfig = personaConfig({ persona: 'agent' });
    const agent = new KiroSession(agentConfig, () => { });
    await agent.ensureSession(); // a session started before the persona is known (like the New session button) is replaced
    assert.equal(await collect(agent, 'hi', 'You are Seraphina.'), 'echo: hi NOPERM', 'the persona is in the agent, not in the message');
    const agentFiles = fs.readdirSync(path.join(agentConfig.cwd, '.kiro', 'agents'));
    assert.equal(agentFiles.length, 1);
    assert.match(agentFiles[0], /^st-persona-[0-9a-f]{8}\.md$/);
    const agentText = fs.readFileSync(path.join(agentConfig.cwd, '.kiro', 'agents', agentFiles[0]), 'utf8');
    assert.match(agentText, /^---\nname: st-persona-[0-9a-f]{8}\n/);
    assert.match(agentText, /You are Seraphina\.\n$/);
    assert.equal(agent.status().persona.delivery, 'agent');
    assert.equal(agent.modes.currentModeId, agent.status().persona.agent);
    assert.match(await collect(agent, 'later', 'You are Marina.'), /has changed/, 'a later change is sent as text and the session is kept');
    agent.shutdown();
    console.log('persona agent ok');

    const fallbackDirectory = tempDirectory();
    const fallback = new KiroSession(personaConfig({ persona: 'agent', agentsDir: fallbackDirectory }), () => { });
    assert.match(await collect(fallback, 'hi', 'You are Seraphina.'), /^echo: \[Roleplay setup[\s\S]*You are Seraphina\./, 'falls back to text when Kiro does not load the agent');
    assert.equal(fallback.status().persona.delivery, 'agent-fallback');
    assert.ok(fallback.warnings.some(w => w.includes('did not load the generated agent')));
    fallback.shutdown();
    console.log('persona agent fallback ok');

    // An old CLI rejects --workspace-trust: the retry must keep what the conversation was set up with
    const oldCli = new KiroSession(personaConfig({ persona: 'prefix', launchArgs: null, command: path.join(here, 'fake-kiro-cli'), workspaceTrust: 'untrusted' }), () => { });
    assert.match(await collect(oldCli, 'one', 'You are Seraphina.'), /^echo: \[Roleplay setup/);
    assert.equal(await collect(oldCli, 'two', 'You are Seraphina.'), 'echo: two NOPERM', 'the persona is not sent again after the retry');
    assert.ok(oldCli.warnings.some(w => w.includes('--workspace-trust')));
    oldCli.shutdown();
    console.log('old CLI retry ok');

    // Missing user message
    const bad = await fetch(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify({ messages: [{ role: 'system', content: 'x' }] }) });
    assert.equal(bad.status, 400);
    console.log('validation ok');
} finally {
    session.shutdown();
    server.close();
}
console.log('ALL OK');
