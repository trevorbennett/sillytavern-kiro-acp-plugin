// Behaves like an old `kiro-cli` that does not know --workspace-trust, then like the fake agent.
if (process.argv.includes('--workspace-trust=untrusted') || process.argv.some(arg => arg.startsWith('--workspace-trust'))) {
    console.error("error: unexpected argument '--workspace-trust' found");
    process.exit(2);
}
await import('./fake-agent.mjs');
