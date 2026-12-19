import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '../../../index.js'), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace(/const extensionFolder = .*;\n/, "const extensionFolder = 'test';\n")
    .replace(/\(async function init\(\) \{[\s\S]*?\}\)\(\);\s*$/, '');

let saved = 0;
let displayed = null;
let turn = null;
const message = { extra: { model: 'kiro-agent' }, gen_started: new Date().toISOString(), swipe_id: 0, swipe_info: [{ extra: {} }] };
const chat = [message];
const element = {
    getAttribute: () => '0',
    querySelector: selector => selector === '.kab_credits' ? displayed : selector === '.tokenCounterDisplay' ? { after: node => { displayed = node; } } : null,
};
const sandbox = {
    URL, Set, console, setTimeout, clearTimeout,
    getContext: () => ({ chat }),
    getRequestHeaders: () => ({}),
    saveChatDebounced: () => { saved++; },
    fetch: async () => ({ ok: true, status: 200, json: async () => turn }),
    document: {
        querySelector: () => element,
        createElement: () => ({ classList: { add() {} }, setAttribute(name, value) { this[name] = value; }, remove() { displayed = null; } }),
    },
};
vm.createContext(sandbox);
vm.runInContext(`${source}\nthis.bridge = { onMessageReceived, renderCredits };`, sandbox);

turn = { id: 'copilot-1', provider: 'copilot', credits: 0.00012345, partial: true, finishedAt: Date.now(), tools: [] };
await sandbox.bridge.onMessageReceived(0);
assert.equal(message.extra.copilot_credits.credits, 0.00012345);
assert.equal(message.swipe_info[0].extra.copilot_credits.partial, true);
assert.equal(displayed.textContent, '≥0.00012 AIC');
assert.match(displayed.title, /Copilot AI credits \(partial\)/);
assert.equal(saved, 1);

turn = { id: 'kiro-1', credits: 0.75, finishedAt: Date.now(), tools: [] };
await sandbox.bridge.onMessageReceived(0);
assert.equal(message.extra.kiro_credits.credits, 0.75);
assert.equal(message.extra.copilot_credits, undefined);
assert.equal(message.swipe_info[0].extra.copilot_credits, undefined);
assert.equal(displayed.textContent, '0.750 cr');
assert.equal(saved, 2);
console.log('Copilot and Kiro credit display and persistence OK');
