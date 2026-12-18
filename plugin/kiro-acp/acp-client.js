import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';

/**
 * Minimal Agent Client Protocol (ACP) client: newline-delimited JSON-RPC 2.0 over a child process's stdio.
 *
 * Events:
 * - `notification` (method, params): a notification from the agent
 * - `request` (id, method, params): a request from the agent. Whoever handles it MUST call `respond` or `respondError`,
 *   otherwise the agent waits forever.
 * - `exit` (code, signal): the process ended
 */
export class AcpClient extends EventEmitter {
    /**
     * @param {object} options Options
     * @param {string} options.command Executable to run
     * @param {string[]} options.args Arguments
     * @param {string} options.cwd Working directory of the process
     * @param {Record<string, string>} [options.env] Extra environment variables for the process
 * @param {(line: string) => void} [options.onStderr] Receives the process's stderr lines
     */
    constructor({ command, args, cwd, env, onStderr }) {
        super();
        this.command = command;
        this.args = args;
        this.cwd = cwd;
        this.env = env ?? {};
        this.onStderr = onStderr ?? (() => { });
        /** @type {import('node:child_process').ChildProcessWithoutNullStreams|null} */
        this.process = null;
        this.nextId = 1;
        /** @type {Map<number, { resolve: Function, reject: Function, timer: NodeJS.Timeout|null, method: string }>} */
        this.pending = new Map();
    }

    get running() {
        return this.process !== null;
    }

    start() {
        if (this.process) {
            return;
        }

        const child = spawn(this.command, this.args, { cwd: this.cwd, env: { ...process.env, ...this.env }, stdio: ['pipe', 'pipe', 'pipe'] });
        this.process = child;

        readline.createInterface({ input: child.stdout }).on('line', line => this.#handleLine(line));
        readline.createInterface({ input: child.stderr }).on('line', line => this.onStderr(line));

        child.on('error', error => {
            this.#teardown(new Error(`Could not run ${this.command}: ${error.message}`));
            this.emit('exit', null, null);
        });
        child.on('exit', (code, signal) => {
            this.#teardown(new Error(`ACP process exited (code ${code}, signal ${signal})`));
            this.emit('exit', code, signal);
        });
    }

    stop() {
        const child = this.process;
        if (!child) {
            return;
        }
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 3000).unref();
    }

    /**
     * Sends a request and waits for the response.
     * @param {string} method Method name
     * @param {object} params Parameters
     * @param {object} [options] Options
     * @param {number} [options.timeoutMs=30000] Timeout. 0 waits indefinitely (for prompt turns).
     * @returns {Promise<any>} The `result` of the response
     */
    request(method, params, { timeoutMs = 30000 } = {}) {
        return new Promise((resolve, reject) => {
            if (!this.process) {
                return reject(new Error('ACP process is not running'));
            }
            const id = this.nextId++;
            const timer = timeoutMs > 0
                ? setTimeout(() => {
                    this.pending.delete(id);
                    reject(new Error(`ACP request ${method} timed out after ${timeoutMs} ms`));
                }, timeoutMs)
                : null;
            this.pending.set(id, { resolve, reject, timer, method });
            this.#send({ jsonrpc: '2.0', id, method, params });
        });
    }

    notify(method, params) {
        this.#send({ jsonrpc: '2.0', method, params });
    }

    respond(id, result) {
        this.#send({ jsonrpc: '2.0', id, result });
    }

    respondError(id, code, message) {
        this.#send({ jsonrpc: '2.0', id, error: { code, message } });
    }

    #send(message) {
        if (!this.process?.stdin.writable) {
            return;
        }
        // One JSON object per line
        this.process.stdin.write(JSON.stringify(message) + '\n');
    }

    #handleLine(line) {
        if (!line.trim()) {
            return;
        }

        let message;
        try {
            message = JSON.parse(line);
        } catch {
            this.onStderr(`[non-JSON on stdout] ${line.slice(0, 200)}`);
            return;
        }

        if (typeof message.method === 'string') {
            if (message.id !== undefined && message.id !== null) {
                this.emit('request', message.id, message.method, message.params);
            } else {
                this.emit('notification', message.method, message.params);
            }
            return;
        }

        const entry = this.pending.get(message.id);
        if (!entry) {
            return;
        }
        this.pending.delete(message.id);
        if (entry.timer) {
            clearTimeout(entry.timer);
        }
        if (message.error) {
            const error = new Error(message.error.message ?? `ACP error in ${entry.method}`);
            /** @type {any} */ (error).code = message.error.code;
            /** @type {any} */ (error).data = message.error.data;
            entry.reject(error);
        } else {
            entry.resolve(message.result);
        }
    }

    #teardown(error) {
        this.process = null;
        for (const entry of this.pending.values()) {
            if (entry.timer) {
                clearTimeout(entry.timer);
            }
            entry.reject(error);
        }
        this.pending.clear();
    }
}
