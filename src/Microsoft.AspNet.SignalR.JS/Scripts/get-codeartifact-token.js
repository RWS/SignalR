#!/usr/bin/env node

'use strict';

const { spawnSync } = require('child_process');
const { readFileSync, writeFileSync, existsSync } = require('fs');
const https = require('https');
const path = require('path');

const ENV_FILE = path.resolve(__dirname, '../.env.local');
const TOKEN_KEY = 'CODEARTIFACT_AUTH_TOKEN';

/**
 * @param {{ domain: string, domainOwner: string, region: string, profile?: string }} config
 * @returns {string}
 */
function fetchToken({ domain, domainOwner, region, profile }) {
    let args = profile ? ['--profile', profile] : [];
    args.push(
        'codeartifact',
        'get-authorization-token',
        '--domain',
        domain,
        '--domain-owner',
        domainOwner,
        '--region',
        region,
        '--query',
        'authorizationToken',
        '--output',
        'text',
    );

    const result = spawnSync('aws', args, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30_000,
    });

    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr?.trim() || 'aws CLI exited non-zero');
    return result.stdout.trim();
}

function updateEnvFile(token) {
    const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, 'utf-8') : '';

    // Strip only the trailing newline so blank separator lines are preserved.
    const lines = existing.replace(/\n$/, '').split('\n');
    const isEmpty = lines.length === 1 && lines[0] === '';

    if (isEmpty) {
        lines[0] = `${TOKEN_KEY}=${token}`;
    } else {
        // The trailing `=` ensures CODEARTIFACT_AUTH_TOKEN_EXTRA= is not matched.
        const idx = lines.findIndex(l => l.startsWith(`${TOKEN_KEY}=`));
        if (idx >= 0) {
            lines[idx] = `${TOKEN_KEY}=${token}`;
        } else {
            lines.push(`${TOKEN_KEY}=${token}`);
        }
    }

    // Write directly to avoid cross-filesystem rename failures and Windows replace issues.
    // mode 0o600 makes the file owner-readable only (token is a credential).
    writeFileSync(ENV_FILE, lines.join('\n') + '\n', { mode: 0o600 });
}

/**
 * @param {{ domain: string, domainOwner: string, region: string }} config
 * @returns {string}
 */
function buildRegistryUrl({ domain, domainOwner, region }) {
    return `https://${domain}-${domainOwner}.d.codeartifact.${region}.amazonaws.com/npm/npmjs-proxy/`;
}

/**
 * @param {string} token
 * @param {string} registryUrl
 * @returns {Promise<boolean>}
 */
function isTokenValid(token, registryUrl) {
    const pingUrl = new URL('-/ping', registryUrl);

    return new Promise(resolve => {
        const request = https.request(
            pingUrl,
            {
                method: 'GET',
                headers: { Authorization: `Bearer ${token}` },
                timeout: 10_000,
            },
            response => {
                response.resume();
                resolve(response.statusCode === 200);
            },
        );

        request.on('error', () => resolve(false));
        request.on('timeout', () => {
            request.destroy();
            resolve(false);
        });
        request.end();
    });
}

async function main() {
    const domain = process.env.CODEARTIFACT_DOMAIN;
    const domainOwner = process.env.CODEARTIFACT_DOMAIN_OWNER;
    const region = process.env.CODEARTIFACT_REGION;
    const profile = process.env.CODEARTIFACT_PROFILE;

    if (!domain || !domainOwner || !region) {
        console.error('[codeartifact] Missing required environment variables:');
        if (!domain) console.error('  CODEARTIFACT_DOMAIN');
        if (!domainOwner) console.error('  CODEARTIFACT_DOMAIN_OWNER');
        if (!region) console.error('  CODEARTIFACT_REGION');
        console.error('Add them to .env.local (see .env.local.example).');
        process.exit(1);
    }

    const existingToken = process.env[TOKEN_KEY];
    const skipRefresh = process.env.CODEARTIFACT_SKIP_TOKEN_REFRESH === 'true';

    if (existingToken && skipRefresh) {
        console.log('[codeartifact] CODEARTIFACT_SKIP_TOKEN_REFRESH is set, skipping token refresh.');
        return;
    }

    if (existingToken) {
        const registryUrl = buildRegistryUrl({ domain, domainOwner, region });
        if (await isTokenValid(existingToken, registryUrl)) {
            console.log('[codeartifact] Existing token is still valid, skipping refresh.');
            return;
        }
        console.log('[codeartifact] Existing token is expired or invalid, fetching a new one...');
    } else {
        console.log('[codeartifact] Fetching authorization token from AWS CodeArtifact...');
    }

    let token;
    try {
        token = fetchToken({ domain, domainOwner, region, profile });
    } catch (err) {
        const message = err.stderr?.trim() || err.message;
        if (/sso/i.test(message) && /expired|refresh failed/i.test(message)) {
            console.log('[codeartifact] SSO session expired — running aws sso login...');
            const loginArgs = profile ? ['--profile', profile, 'sso', 'login'] : ['sso', 'login'];
            const loginResult = spawnSync('aws', loginArgs, { stdio: 'inherit' });
            if (loginResult.error || loginResult.status !== 0) {
                console.error('[codeartifact] aws sso login failed.');
                process.exit(1);
            }
            try {
                token = fetchToken({ domain, domainOwner, region, profile });
            } catch (retryErr) {
                console.error('[codeartifact] Failed to fetch token after SSO login:');
                console.error(retryErr.stderr?.trim() || retryErr.message);
                process.exit(1);
            }
        } else {
            console.error('[codeartifact] Failed to fetch token from AWS CLI:');
            console.error(message);
            console.error('Ensure the AWS CLI is installed and credentials are configured.');
            process.exit(1);
        }
    }

    if (!/^[A-Za-z0-9/+=._-]{20,}$/.test(token)) {
        console.error(`[codeartifact] Unexpected token format: ${token.slice(0, 40)}`);
        process.exit(1);
    }

    updateEnvFile(token);
    console.log('[codeartifact] Token written to .env.local (valid for 12 h).');
}

main().catch(error => {
    console.error('[codeartifact] Unexpected error:', error.message);
    process.exit(1);
});
