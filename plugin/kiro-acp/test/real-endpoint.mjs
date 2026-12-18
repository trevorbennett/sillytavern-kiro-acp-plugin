// Sends one streaming request through the OpenAI-compatible endpoint to the real `kiro-cli acp`.
// Usage: node test/real-endpoint.mjs [message] [--key-env NAME] [--persona prefix|agent|off]
//   --key-env NAME  read the API key from the environment variable NAME and give it to the plugin the way the extension does
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startOpenAiServer } from '../openai-server.js';
import { KiroSession } from '../session.js';

const keyEnvIndex = process.argv.indexOf('--key-env');
const apiKey = keyEnvIndex > -1 ? process.env[process.argv[keyEnvIndex + 1]] ?? null : null;
const personaIndex = process.argv.indexOf('--persona');
const personaMode = personaIndex > -1 ? process.argv[personaIndex + 1] : 'off';
const message = process.argv.slice(2).find((arg, i, all) => !arg.startsWith('--') && !['--key-env', '--persona'].includes(all[i - 1])) ?? 'Reply with only the word: ok';
const persona = 'You are Seraphina, a warm, gentle forest guardian. You speak in soft, poetic language, you call the user "traveler", and you never describe yourself as an AI or a coding assistant.';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-acp-'));
const config = {
    command: 'kiro-cli', engine: 'v3', workspaceTrust: 'untrusted', cwd, mode: null, model: null, toolDisplay: 'reasoning', persona: personaMode, agentsDir: null,
    port: 5197, extraArgs: [], launchArgs: null, promptField: 'prompt', debug: false, token: 'test-token', apiKey,
};
const session = new KiroSession(config, () => { });
const server = await startOpenAiServer(config, session, () => { });
try {
    const response = await fetch('http://127.0.0.1:5197/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
        body: JSON.stringify({ stream: true, messages: [...(personaMode === 'off' ? [] : [{ role: 'system', content: persona }]), { role: 'user', content: message }] }),
    });
    console.log('HTTP', response.status);
    const body = await response.text();
    console.log(body.split('\n').filter(l => l.startsWith('data: {')).map(l => JSON.parse(l.slice(6)).choices?.[0]?.delta?.content ?? '').join(''));
    console.log('persona delivery:', JSON.stringify(session.status().persona), session.warnings);
} finally {
    session.shutdown();
    server.close();
    fs.rmSync(cwd, { recursive: true, force: true });
}
