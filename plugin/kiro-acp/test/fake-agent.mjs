// A tiny stand-in for `kiro-cli acp`, used by smoke.mjs. Speaks newline-delimited JSON-RPC on stdio.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
let nextAgentRequest = 1000;
const waiting = new Map();

readline.createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.method === undefined) {
        // Response to one of our requests (the permission request)
        waiting.get(message.id)?.(message.result);
        return;
    }

    switch (message.method) {
        case 'initialize':
            return send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'fake-kiro', version: process.env.KIRO_API_KEY ?? 'no-key' }, agentCapabilities: {} } });
        case 'session/new': {
            // Like Kiro, only offer a custom agent if its definition exists in the workspace
            const modeId = message.params?._meta?.kiro?.modeId;
            const found = modeId && fs.existsSync(path.join(message.params.cwd, '.kiro', 'agents', `${modeId}.md`));
            return send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'sess_fake', modes: { currentModeId: found ? modeId : 'default', availableModes: [{ id: 'default', name: 'Default' }] } } });
        }
        case 'session/prompt': {
            const text = (message.params.prompt ?? message.params.content ?? [])[0]?.text ?? '';
            const update = (u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess_fake', update: u } });
            if (text.includes('COPILOT_USAGE')) {
                const usage = (id, nano, status = 'complete', sessionId = 'sess_fake') => send({
                    jsonrpc: '2.0', method: 'github.com/copilot/sessionEvent',
                    params: { sessionId, type: 'assistant.usage', data: { accounting: { usageId: id }, copilotUsage: { totalNanoAiu: nano }, aiCreditsStatus: status } },
                });
                usage('first', 100000000);
                usage('first', 100000000);
                usage('other-session', 1000000000, 'complete', 'different');
                usage('second', 200000000, 'partial');
            }
            update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } });
            update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run tests', status: 'pending' });
            if (text.includes('NOPERM')) {
                update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo: ${text}` } });
                return send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
            }
            const rpcId = nextAgentRequest++;
            send({ jsonrpc: '2.0', id: rpcId, method: 'session/request_permission', params: { sessionId: 'sess_fake', toolCall: { toolCallId: 't1', title: 'Run tests', status: 'pending' }, options: [{ optionId: 'accept', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Deny', kind: 'reject_once' }] } });
            new Promise(resolve => waiting.set(rpcId, resolve)).then(result => {
                const allowed = result?.outcome?.optionId === 'accept';
                update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: allowed ? 'completed' : 'failed' });
                update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: allowed ? `echo: ${text}` : 'denied' } });
                update({ sessionUpdate: 'session_info_update', _meta: { kiro: { kind: 'turn_completion', elapsedTime: 1234, status: 'success', promptTurnSummaries: [{ unit: 'credit', unitPlural: 'credits', usage: 0.25, usedTools: ['fs_write'] }, { unit: 'credit', unitPlural: 'credits', usage: 0.5, usedTools: ['fs_write', 'shell'] }] } } });
                send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
            });
            return;
        }
        default:
            if (message.id !== undefined) {
                send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown method' } });
            }
    }
});
