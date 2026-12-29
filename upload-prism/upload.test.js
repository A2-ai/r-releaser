import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgainstStub } from './stub-prism.js';

const SCRIPT = path.join(import.meta.dirname, 'upload.sh');

const toolsAvailable = ['bash', 'curl', 'jq'].every(tool => {
    try {
        execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'pipe' });
        return true;
    } catch {
        return false;
    }
});

const SOURCE = 'pkg_1.0.0.tar.gz';
const DOCS = 'pkg_1.0.0_docs.tar.gz';
const LINUX = 'pkg_1.0.0_linux_alma8_x64_4.4.tar.gz';
const MACOS = 'pkg_1.0.0_macos_arm64_4.4.tgz';
const WINDOWS = 'pkg_1.0.0_windows_x64_4.4.zip';

const binary = (osName, extra = {}) => ({
    package: 'pkg',
    version: '1.0.0',
    type: 'binary',
    os: osName,
    os_codename: osName === 'linux' ? 'alma8' : osName,
    arch: 'x64',
    r_version: '4.4',
    linked_to: {},
    ...extra,
});
const SOURCE_ENTRY = { package: 'pkg', version: '1.0.0', type: 'source', needs_compilation: false };
const DOCS_ENTRY = { package: 'pkg', version: '1.0.0', type: 'docs' };

const contentOf = name => `content of ${name}`;
const post = (name, url) => ({
    method: 'POST',
    url,
    authorization: 'Bearer secret-token',
    contentType: 'application/octet-stream',
    filename: name,
    body: contentOf(name),
});

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-'));
});
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

// Writes manifest.json and one file per manifest key.
function stage(manifest) {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    for (const name of Object.keys(manifest)) {
        fs.writeFileSync(path.join(dir, name), contentOf(name));
    }
}

function upload({ env = {}, respond } = {}) {
    return runAgainstStub({
        argv: ['bash', SCRIPT],
        env: {
            UPLOAD_MODE: 'legacy',
            UPLOAD_DIR: dir,
            PRISM_API_URL: '{API}',
            AUTH_TOKEN: 'secret-token',
            RETRY_COUNT: '3',
            PACKAGE_NAME: 'pkg',
            NO_SYS_DEPS: 'false',
            FORCE: 'false',
            GITHUB_REPOSITORY: 'A2-ai/fallback',
            ...env,
        },
        respond,
    });
}

// Answers successive requests with the given responses, then 200.
const inTurn = (...responses) => (_, index) => responses[index] || { status: 200 };

describe.skipIf(!toolsAvailable)('upload.sh in legacy mode', () => {
    it('posts a source tarball to /packages with the token, content type, file name and bytes', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload();

        expect(result.requests).toEqual([post(SOURCE, '/api/packages')]);
        expect(result.status).toBe(0);
        expect(result.outputs).toEqual({
            'uploaded-count': '1',
            'failed-count': '0',
            'uploaded-assets': JSON.stringify([SOURCE]),
        });
        expect(result.stdout).toContain('::group::Upload assets (package: pkg)');
    });

    it('posts a docs tarball to /documents/{package}/versions/{version} and never flags it', async () => {
        stage({ [DOCS]: DOCS_ENTRY });
        const result = await upload({ env: { NO_SYS_DEPS: 'true', FORCE: 'true' } });

        expect(result.requests).toEqual([post(DOCS, '/api/documents/pkg/versions/1.0.0')]);
        expect(result.status).toBe(0);
    });

    it.each([
        ['flags a verified linux binary', 'true', 'false', binary('linux', { no_sys_deps: true }), '?no_sys_deps=true', null],
        ['adds force to a verified linux binary', 'true', 'true', binary('linux', { no_sys_deps: true }), '?no_sys_deps=true&force=true', null],
        ['does not flag a linux binary verified as not portable', 'true', 'true', binary('linux', { no_sys_deps: false }), '', 'build-time verification recorded no_sys_deps=false'],
        ['does not flag a linux binary with no verification result', 'true', 'true', binary('linux'), '', 'the manifest has no no_sys_deps field'],
        ['does not flag a macOS binary', 'true', 'true', binary('macos'), '', null],
        ['does not flag a windows binary that records no_sys_deps', 'true', 'true', binary('windows', { no_sys_deps: true }), '', null],
        ['does not flag a source tarball', 'true', 'true', SOURCE_ENTRY, '', null],
        ['does not flag a source tarball that records os and no_sys_deps', 'true', 'true', { ...SOURCE_ENTRY, os: 'linux', no_sys_deps: true }, '', null],
        ['does not flag a verified linux binary unless asked', 'false', 'false', binary('linux', { no_sys_deps: true }), '', null],
        ['ignores force without no_sys_deps', 'false', 'true', binary('linux', { no_sys_deps: true }), '', 'force=true has no effect without no_sys_deps=true'],
    ])('%s', async (_, noSysDeps, force, entry, query, warning) => {
        stage({ [LINUX]: entry });
        const result = await upload({ env: { NO_SYS_DEPS: noSysDeps, FORCE: force } });

        expect(result.requests).toEqual([post(LINUX, `/api/packages${query}`)]);
        expect(result.status).toBe(0);
        if (warning) {
            expect(result.stdout).toContain(warning);
        } else {
            expect(result.stdout).not.toContain('::warning::');
        }
    });

    it('uploads in name order and skips manifest.json and directories', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY, [MACOS]: binary('macos'), [WINDOWS]: binary('windows') });
        fs.mkdirSync(path.join(dir, 'nested'));
        fs.writeFileSync(path.join(dir, 'nested', 'inner.tar.gz'), 'inner');
        const result = await upload();

        const expected = [SOURCE, MACOS, WINDOWS];
        expect(result.requests.map(r => r.filename)).toEqual(expected);
        expect(result.outputs).toEqual({
            'uploaded-count': '3',
            'failed-count': '0',
            'uploaded-assets': JSON.stringify(expected),
        });
        expect(result.status).toBe(0);
    });

    it('uploads a file with no manifest entry as a package', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        fs.writeFileSync(path.join(dir, 'notes.txt'), contentOf('notes.txt'));
        const result = await upload({ env: { NO_SYS_DEPS: 'true' } });

        expect(result.requests).toEqual([post('notes.txt', '/api/packages'), post(SOURCE, '/api/packages')]);
        expect(result.status).toBe(0);
    });

    it('uploads everything as a package when the manifest cannot be read', async () => {
        stage({ [DOCS]: DOCS_ENTRY, [LINUX]: binary('linux', { no_sys_deps: true }) });
        fs.writeFileSync(path.join(dir, 'manifest.json'), '{not json');
        const result = await upload({ env: { NO_SYS_DEPS: 'true' } });

        expect(result.requests.map(r => r.url)).toEqual(['/api/packages', '/api/packages']);
        expect(result.status).toBe(0);
    });

    it('uploads nothing and succeeds when the directory holds only manifest.json', async () => {
        stage({});
        const result = await upload();

        expect(result.requests).toEqual([]);
        expect(result.status).toBe(0);
        expect(result.outputs).toEqual({ 'uploaded-count': '0', 'failed-count': '0', 'uploaded-assets': '[]' });
    });

    it('fails a docs entry that has no version without sending it', async () => {
        stage({ [DOCS]: { package: 'pkg', type: 'docs' }, [SOURCE]: SOURCE_ENTRY });
        const result = await upload();

        expect(result.requests).toEqual([post(SOURCE, '/api/packages')]);
        expect(result.stdout).toContain(`::error::Docs entry ${DOCS} has no package/version in manifest.json`);
        expect(result.outputs['failed-count']).toBe('1');
        expect(result.status).toBe(1);
    });

    it('counts a 409 as uploaded', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ respond: inTurn({ status: 409, body: '{"error":"already_exists"}' }) });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).toContain(`::warning::${SOURCE} already exists on server (HTTP 409 already_exists); treating as success.`);
        expect(result.outputs['uploaded-count']).toBe('1');
        expect(result.status).toBe(0);
    });

    it('reports a covered_by_existing 409 as not ingested', async () => {
        stage({ [LINUX]: binary('linux', { no_sys_deps: true }) });
        const result = await upload({
            env: { NO_SYS_DEPS: 'true' },
            respond: inTurn({ status: 409, body: '{"error":"covered_by_existing"}' }),
        });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).toContain(`::warning::${LINUX} was NOT ingested (HTTP 409 covered_by_existing)`);
        expect(result.outputs['uploaded-count']).toBe('1');
        expect(result.status).toBe(0);
    });

    it.each([400, 401, 404, 422])('does not retry a %i', async status => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ respond: inTurn({ status, body: 'refused' }) });

        expect(result.requests).toHaveLength(1);
        expect(result.sleeps).toEqual([]);
        expect(result.stdout).toContain(`::error::Non-retryable upload failure for ${SOURCE}: HTTP ${status} - refused`);
        expect(result.outputs).toEqual({ 'uploaded-count': '0', 'failed-count': '1', 'uploaded-assets': '[]' });
        expect(result.status).toBe(1);
    });

    it('retries a 429 and a 5xx with doubling waits, sending the same request', async () => {
        stage({ [LINUX]: binary('linux', { no_sys_deps: true }) });
        const result = await upload({
            env: { NO_SYS_DEPS: 'true', FORCE: 'true' },
            respond: inTurn({ status: 429 }, { status: 503 }),
        });

        const request = post(LINUX, '/api/packages?no_sys_deps=true&force=true');
        expect(result.requests).toEqual([request, request, request]);
        expect(result.sleeps).toEqual(['2', '4']);
        expect(result.outputs['uploaded-count']).toBe('1');
        expect(result.status).toBe(0);
    });

    it('retries when the connection drops', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ respond: inTurn({ drop: true }) });

        expect(result.requests).toHaveLength(2);
        expect(result.sleeps).toEqual(['2']);
        expect(result.status).toBe(0);
    });

    it('gives up after RETRY_COUNT attempts', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ env: { RETRY_COUNT: '2' }, respond: () => ({ status: 500, body: 'boom' }) });

        expect(result.requests).toHaveLength(2);
        expect(result.sleeps).toEqual(['2']);
        expect(result.stdout).toContain(`::error::Failed to upload ${SOURCE} after 2 attempt(s)`);
        expect(result.outputs['failed-count']).toBe('1');
        expect(result.status).toBe(1);
    });

    it('keeps uploading after a failure and exits non-zero', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY, [MACOS]: binary('macos') });
        const result = await upload({ respond: inTurn({ status: 400 }) });

        expect(result.requests.map(r => r.filename)).toEqual([SOURCE, MACOS]);
        expect(result.outputs).toEqual({
            'uploaded-count': '1',
            'failed-count': '1',
            'uploaded-assets': JSON.stringify([MACOS]),
        });
        expect(result.stdout).toContain('::error::1 asset(s) failed to upload');
        expect(result.status).toBe(1);
    });

    it('names the repository in the log when no package name is given', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ env: { PACKAGE_NAME: '' } });

        expect(result.stdout).toContain('::group::Upload assets (package: fallback)');
    });
});

describe.skipIf(!toolsAvailable)('upload.sh', () => {
    it('refuses an unknown mode before any request', async () => {
        stage({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ env: { UPLOAD_MODE: 'bogus' } });

        expect(result.requests).toEqual([]);
        expect(result.stdout).toContain("::error::Unknown UPLOAD_MODE 'bogus'");
        expect(result.status).toBe(1);
    });
});
