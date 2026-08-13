#!/usr/bin/env node

'use strict';

/**
 * Local-dev replacement for `npm install`.
 * 1. Reads .env.local to get CodeArtifact config (DOMAIN, DOMAIN_OWNER, REGION).
 * 2. Calls get-codeartifact-token.js to fetch a fresh token and write it back to .env.local.
 * 3. Re-reads .env.local to pick up the new token.
 * 4. Spawns `npm install` with the enriched environment so .npmrc ${CODEARTIFACT_AUTH_TOKEN}
 *    is resolved correctly.
 *
 * Usage:  node scripts/install.js [npm install flags]
 *         npm run install:aws
 */

const { spawnSync } = require('child_process');
const { readFileSync, existsSync } = require('fs');
const path = require('path');

const LOG_PREFIX = '[install]';

// On Windows, .cmd/.bat files cannot be spawned directly — they require a shell.
// shell: true is safe here because the CodeArtifact token lives in `env`, which
// Node passes directly to the child process and is NOT interpreted by cmd.exe.
// Only command arguments go through the shell, and none of them contain shell
// metacharacters (&, |, ^, %VAR%, …).
const SHELL = process.platform === 'win32';
const NPM = 'npm';
const NODE = 'node';

const ROOT = path.resolve(__dirname, '..');
const ENV_FILE = path.join(ROOT, '.env.local');

if (!existsSync(path.join(ROOT, 'package.json'))) {
    console.error(`${LOG_PREFIX} Could not locate project root — is the script in the right directory?`);
    process.exit(1);
}

function loadEnvFile(file) {
    if (!existsSync(file)) return {};
    return Object.fromEntries(
        readFileSync(file, 'utf-8')
            .split(/\r?\n/)
            .flatMap(line => {
                const lineMatch = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
                if (!lineMatch) return [];
                // Strip surrounding single or double quotes produced by some editors / shells.
                const value = lineMatch[2].replace(/^(['"])(.*)\1$/, '$2');
                return [[lineMatch[1], value]];
            }),
    );
}

/**
 * @param {object} options
 * @param {string} options.command
 * @param {string[]} options.commandArguments
 * @param {NodeJS.ProcessEnv} options.environmentVariables
 * @param {number} [options.timeoutMilliseconds] - Optional timeout in milliseconds. If undefined, no timeout is enforced.
 * @returns {number}
 */
function run({ command, commandArguments, environmentVariables, timeoutMilliseconds }) {
    // stdio: 'inherit' forwards stderr to the terminal, so no need to capture it.
    const spawnOptions = {
        env: environmentVariables,
        stdio: 'inherit',
        shell: SHELL,
        cwd: ROOT,
    };
    if (timeoutMilliseconds !== undefined) {
        spawnOptions.timeout = timeoutMilliseconds;
    }
    const result = spawnSync(command, commandArguments, spawnOptions);
    if (result.error) throw result.error;
    if (result.signal) {
        console.error(`${LOG_PREFIX} Process killed by signal: ${result.signal}`);
        process.exit(1);
    }
    return result.status ?? 1;
}

// Step 1 — load existing .env.local so the token script has CODEARTIFACT_DOMAIN etc.
const envWithConfig = { ...process.env, ...loadEnvFile(ENV_FILE) };

// Step 2 — refresh the token; writes CODEARTIFACT_AUTH_TOKEN to .env.local
const tokenStatus = run({
    command: NODE,
    commandArguments: [path.join(__dirname, 'get-codeartifact-token.js')],
    environmentVariables: envWithConfig,
    timeoutMilliseconds: 30_000,
});
if (tokenStatus !== 0) process.exit(tokenStatus);

// Step 3 — re-read .env.local to capture the freshly written token
const envWithToken = { ...envWithConfig, ...loadEnvFile(ENV_FILE) };

if (!envWithToken.CODEARTIFACT_AUTH_TOKEN) {
    console.error(`${LOG_PREFIX} CODEARTIFACT_AUTH_TOKEN was not written to .env.local — aborting.`);
    process.exit(1);
}

// Step 4 — run npm install with the token available in the environment
process.exit(
    run({
        command: NPM,
        commandArguments: ['install', ...process.argv.slice(2)],
        environmentVariables: envWithToken,
    }),
);
