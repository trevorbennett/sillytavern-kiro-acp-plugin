import { spawn } from 'node:child_process';
import fs from 'node:fs';

export function copilotEnv(home) {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    return {
        COPILOT_HOME: home,
        COPILOT_GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
        KIRO_API_KEY: undefined,
    };
}

export class CopilotLogin {
    constructor(command, home) {
        this.command = command;
        this.home = home;
        this.child = null;
        this.current = { state: 'idle', url: null, code: null, error: null };
    }

    status() {
        return { ...this.current };
    }

    start() {
        if (this.child) throw new Error('A sign-in is already in progress.');
        const env = { ...process.env, ...copilotEnv(this.home) };
        const child = spawn(this.command, ['login', '--device-code'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        this.child = child;
        this.current = { state: 'pending', url: null, code: null, error: null };
        let output = '';
        const timer = setTimeout(() => {
            if (this.child !== child) return;
            this.child = null;
            this.current = { state: 'error', url: null, code: null, error: 'Sign-in timed out. Try again.' };
            child.kill('SIGTERM');
        }, 10 * 60 * 1000);
        timer.unref();
        const collect = chunk => {
            if (this.child !== child) return;
            output = (output + chunk.toString('utf8')).slice(-8192);
            const match = output.match(/https:\/\/github\.com\/login\/device\s+and enter code\s+([A-Z0-9]{4}-[A-Z0-9]{4})/i);
            if (match) {
                this.current.url = 'https://github.com/login/device';
                this.current.code = match[1];
            }
        };
        child.stdout.on('data', collect);
        child.stderr.on('data', collect);
        child.on('error', () => {
            if (this.child !== child) return;
            this.child = null;
            clearTimeout(timer);
            this.current = { state: 'error', url: null, code: null, error: 'Could not start Copilot CLI. Check that it is installed and on PATH.' };
        });
        child.on('close', code => {
            clearTimeout(timer);
            if (this.child !== child) return;
            this.child = null;
            this.current = code === 0
                ? { state: 'success', url: null, code: null, error: null }
                : { state: 'error', url: null, code: null, error: 'Copilot sign-in failed or expired. Try again.' };
        });
        return this.status();
    }

    cancel() {
        const child = this.child;
        this.child = null;
        this.current = { state: 'idle', url: null, code: null, error: null };
        child?.kill('SIGTERM');
    }
}
