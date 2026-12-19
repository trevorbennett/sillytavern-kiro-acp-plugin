import crypto from 'node:crypto';
import http from 'node:http';
import { extractPersona } from './persona.js';

const MAX_BODY_BYTES = 50 * 1024 * 1024;

/**
 * Extracts the text of the newest user message. Kiro keeps the history itself, so nothing else is sent.
 * @param {any[]} messages Chat completion messages
 * @returns {string|null}
 */
export function lastUserText(messages) {
    if (!Array.isArray(messages)) {
        return null;
    }
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.role !== 'user') {
            continue;
        }
        const content = message.content;
        const text = typeof content === 'string'
            ? content
            : Array.isArray(content)
                ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
                : '';
        return text.trim() ? text : null;
    }
    return null;
}

/**
 * Turns an ACP session update into reply text.
 * @param {any} update `session/update` payload
 * @param {Map<string, string>} toolTitles Tool titles seen so far, by toolCallId
 * @param {'reasoning'|'inline'|'hidden'} toolDisplay Where tool activity goes
 * @returns {{ content?: string, reasoning?: string }|null}
 */
export function formatUpdate(update, toolTitles, toolDisplay) {
    switch (update?.sessionUpdate) {
        case 'agent_message_chunk':
            return update.content?.type === 'text' ? { content: update.content.text } : null;
        case 'agent_thought_chunk':
            return update.content?.type === 'text' ? { reasoning: update.content.text } : null;
        case 'tool_call':
        case 'tool_call_update': {
            if (update.title) {
                toolTitles.set(update.toolCallId, update.title);
            }
            const isStart = update.sessionUpdate === 'tool_call';
            const isEnd = ['completed', 'failed'].includes(update.status);
            if (toolDisplay === 'hidden' || (!isStart && !isEnd)) {
                return null;
            }
            const title = toolTitles.get(update.toolCallId) ?? update.toolCallId ?? 'tool';
            const line = isStart ? `\n[tool] ${title}\n` : `\n[tool ${update.status}] ${title}\n`;
            return toolDisplay === 'inline' ? { content: line } : { reasoning: line };
        }
        case '_permission_request': {
            const title = update.permission?.toolCall?.title ?? 'a tool call';
            return { reasoning: `\n[waiting for your approval in SillyTavern] ${title}\n` };
        }
        default:
            return null;
    }
}

function sendJson(response, status, body) {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
}

function sendError(response, status, message, code) {
    sendJson(response, status, { error: { message, type: 'kiro_acp_error', code } });
}

function readBody(request) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        request.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
                reject(new Error('Request body too large'));
                request.destroy();
                return;
            }
            chunks.push(chunk);
        });
        request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        request.on('error', reject);
    });
}

function isAuthorized(request, token) {
    const header = request.headers['authorization'] ?? '';
    const supplied = Buffer.from(header.replace(/^Bearer\s+/i, ''));
    const expected = Buffer.from(token);
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

/**
 * Starts an OpenAI-compatible server on 127.0.0.1 that forwards messages to the Kiro session.
 * @param {import('./config.js').PluginConfig} config Plugin configuration
 * @param {import('./session.js').KiroSession} session Kiro session
 * @param {(message: string) => void} log Logger
 * @returns {Promise<import('node:http').Server>}
 */
export function startOpenAiServer(config, session, log) {
    const server = http.createServer(async (request, response) => {
        try {
            if (!isAuthorized(request, config.token)) {
                return sendError(response, 401, 'Missing or invalid bearer token', 'unauthorized');
            }

            const path = (request.url ?? '').split('?')[0];

            if (request.method === 'GET' && path === '/v1/models') {
                return sendJson(response, 200, { object: 'list', data: [{ id: 'kiro-agent', object: 'model', owned_by: 'kiro' }] });
            }

            if (request.method === 'POST' && path === '/v1/chat/completions') {
                return await handleChat(request, response);
            }

            return sendError(response, 404, 'Not found', 'not_found');
        } catch (error) {
            log(`request failed: ${error.message}`);
            if (!response.headersSent) {
                sendError(response, 500, error.message, 'internal_error');
            } else {
                response.end();
            }
        }
    });

    async function handleChat(request, response) {
        let body;
        try {
            body = JSON.parse(await readBody(request));
        } catch {
            return sendError(response, 400, 'Invalid JSON body', 'invalid_request');
        }

        const text = lastUserText(body.messages);
        if (!text) {
            return sendError(response, 400, 'No user message found', 'invalid_request');
        }
        if (session.busy) {
            return sendError(response, 429, 'The agent is busy with another turn', 'busy');
        }

        const stream = Boolean(body.stream);
        const id = `chatcmpl-${crypto.randomUUID()}`;
        const created = Math.floor(Date.now() / 1000);
        const toolTitles = new Map();
        let content = '';
        let reasoning = '';

        const abort = new AbortController();
        // Stop button in SillyTavern closes the connection: cancel the turn
        response.on('close', () => {
            if (!response.writableFinished) {
                abort.abort();
            }
        });

        const chunk = (delta, finishReason = null) => `data: ${JSON.stringify({
            id, object: 'chat.completion.chunk', created, model: 'kiro-agent',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
        })}\n\n`;

        if (stream) {
            response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
            response.write(chunk({ role: 'assistant', content: '' }));
        }

        log(`turn started (${text.length} chars, ${stream ? 'streaming' : 'not streaming'})`);
        try {
            const { stopReason } = await session.runTurn(text, {
                signal: abort.signal,
                persona: config.persona === 'off' ? '' : extractPersona(body.messages),
                onUpdate: update => {
                    const part = formatUpdate(update, toolTitles, config.toolDisplay);
                    if (!part) {
                        return;
                    }
                    content += part.content ?? '';
                    reasoning += part.reasoning ?? '';
                    if (stream && !response.writableEnded) {
                        response.write(chunk({
                            ...(part.content ? { content: part.content } : {}),
                            ...(part.reasoning ? { reasoning_content: part.reasoning } : {}),
                        }));
                    }
                },
            });

            log(`turn finished: ${stopReason}, ${content.length} chars of reply, ${reasoning.length} chars of thoughts and tool activity`);

            // An empty reply looks like a failure in SillyTavern, so say what happened instead
            if (!content) {
                content = `(${config.backend === 'copilot' ? 'Copilot' : 'Kiro'} finished without a text reply. Tool activity, if any, is in the thoughts.)`;
                if (stream) {
                    response.write(chunk({ content }));
                }
            }

            const finishReason = stopReason === 'max_tokens' ? 'length' : 'stop';
            if (stream) {
                response.write(chunk({}, finishReason));
                response.write('data: [DONE]\n\n');
                response.end();
            } else {
                sendJson(response, 200, {
                    id, object: 'chat.completion', created, model: 'kiro-agent',
                    choices: [{ index: 0, message: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: finishReason }],
                });
            }
        } catch (error) {
            log(`turn failed: ${error.message}`);
            if (abort.signal.aborted) {
                return response.end();
            }
            const status = error.code === 'BUSY' ? 429 : 502;
            if (!response.headersSent) {
                sendError(response, status, error.message, error.code ?? 'agent_error');
            } else {
                // Streaming has already started with HTTP 200. Put the reason in the chat so it is visible.
                response.write(chunk({ content: `[ACP error] ${error.message}` }));
                response.write(chunk({}, 'stop'));
                response.write('data: [DONE]\n\n');
                response.end();
            }
        }
    }

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, '127.0.0.1', () => resolve(server));
    });
}
