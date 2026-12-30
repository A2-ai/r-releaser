import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgainstStub, hasTools } from './stub-prism.js';
import { validateManifest } from '../shared/manifest-schema.js';

const SCRIPT = path.join(import.meta.dirname, 'upload.sh');
const INVENTORY_CHECKS = path.join(import.meta.dirname, 'check-inventory.jq');

const toolsAvailable = hasTools('bash', 'curl', 'jq', 'sha256sum', 'find');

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
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'upload-test-')), 'assets');
    fs.mkdirSync(dir);
});
afterEach(() => {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

// A path next to the assets directory, removed with it.
const outside = (name = 'outside') => path.join(dir, '..', name);

function upload({ env = {}, respond, tools } = {}) {
    return runAgainstStub({
        argv: ['bash', SCRIPT],
        env: {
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
        tools,
    });
}

// Answers successive requests with the given responses, then 201.
const inTurn = (...responses) => (_, index) => responses[index] || { status: 201 };

const outputs = ({ stored = [], unchanged = [], covered = [], keptExisting = [], failed = 0 }) => ({
    'uploaded-count': String(stored.length + unchanged.length + covered.length + keptExisting.length),
    'failed-count': String(failed),
    'uploaded-assets': expect.any(String),
    'stored-assets': JSON.stringify(stored),
    'unchanged-assets': JSON.stringify(unchanged),
    'covered-assets': JSON.stringify(covered),
    'kept-existing-assets': JSON.stringify(keptExisting),
});

const conflict = (error, extra = {}) => ({
    status: 409,
    body: JSON.stringify({ package: 'pkg', error, message: `${error} happened`, ...extra }),
});
const MISMATCH = conflict('checksum_mismatch', { existing_archive_hash: 'aaa111', uploaded_archive_hash: 'bbb222' });
const COVERED = conflict('covered_by_existing', {
    message: 'an existing no_sys_deps archive built on almalinux 8 (glibc 2.28) already covers this build; re-upload with ?force=true to ingest anyway',
    existing_archive_hash: 'aaa111',
    uploaded_archive_hash: 'bbb222',
    covering_build_glibc: '2.28',
    covering_os_release: { id: 6, distribution: 'almalinux', version: '8', glibc: '2.28', file_ext: 'tar.gz' },
});

describe.skipIf(!toolsAvailable)('upload.sh requests', () => {
    it('posts a source tarball to /packages with the token, content type, file name and bytes', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload();

        expect(result.requests).toEqual([post(SOURCE, '/api/packages')]);
        expect(result.status).toBe(0);
        expect(result.outputs).toEqual(outputs({ stored: [SOURCE] }));
        expect(result.outputs['uploaded-assets']).toBe(JSON.stringify([SOURCE]));
        expect(result.stdout).toContain('::group::Upload assets (package: pkg)');
    });

    it('posts a docs tarball to /packages/{package}/versions/{version}/docs and never flags it', async () => {
        prepare({ [DOCS]: DOCS_ENTRY });
        const result = await upload({ env: { NO_SYS_DEPS: 'true', FORCE: 'true' } });

        expect(result.requests).toEqual([post(DOCS, '/api/packages/pkg/versions/1.0.0/docs')]);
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
        prepare({ [LINUX]: entry });
        const result = await upload({ env: { NO_SYS_DEPS: noSysDeps, FORCE: force } });

        expect(result.requests).toEqual([post(LINUX, `/api/packages${query}`)]);
        expect(result.status).toBe(0);
        if (warning) {
            expect(result.stdout).toContain(warning);
        } else {
            expect(result.stdout).not.toContain('::warning::');
        }
    });

    it.each([
        ['a source', SOURCE, SOURCE_ENTRY],
        ['a binary', MACOS, binary('macos')],
    ])('reports %s answered with 200 as unchanged', async (_, name, entry) => {
        prepare({ [name]: entry });
        const result = await upload({ respond: inTurn({ status: 200 }) });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).not.toContain('::warning::');
        expect(result.outputs).toEqual(outputs({ unchanged: [name] }));
        expect(result.status).toBe(0);
    });

    it('fails docs answered with 200, without retrying', async () => {
        prepare({ [DOCS]: DOCS_ENTRY });
        const result = await upload({ respond: () => ({ status: 200 }) });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).toContain(`::error::${DOCS}: PRISM answered HTTP 200 to a docs upload`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it('reports a covered_by_existing binary as covered, with nothing to do and no mention of force', async () => {
        prepare({ [LINUX]: binary('linux', { no_sys_deps: true }) });
        const result = await upload({ env: { NO_SYS_DEPS: 'true' }, respond: inTurn(COVERED) });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).toContain(
            `::warning::${LINUX} was NOT ingested (HTTP 409 covered_by_existing) - PRISM already holds a lower-glibc portable binary that covers this upload. No re-upload is needed. Existing binary: OS almalinux 8, glibc 2.28, existing_archive_hash aaa111, uploaded_archive_hash bbb222.`
        );
        expect(result.stdout).not.toMatch(/force/i);
        expect(result.outputs).toEqual(outputs({ covered: [LINUX] }));
        expect(result.status).toBe(0);
    });

    it.each([
        ['leaves out', {}],
        ['gives other types for', { covering_os_release: 'almalinux 8', covering_build_glibc: 2.28 }],
        ['gives nulls in', { covering_os_release: { distribution: null, version: null }, covering_build_glibc: null }],
    ])('still reports a binary as covered when PRISM %s the covering details', async (_, details) => {
        prepare({ [LINUX]: binary('linux', { no_sys_deps: true }) });
        const result = await upload({ env: { NO_SYS_DEPS: 'true' }, respond: inTurn(conflict('covered_by_existing', details)) });

        expect(result.stdout).toContain('Existing binary: OS not given, glibc not given, existing_archive_hash not given, uploaded_archive_hash not given.');
        expect(result.outputs).toEqual(outputs({ covered: [LINUX] }));
        expect(result.status).toBe(0);
    });

    it('reports a checksum_mismatch binary as kept by PRISM, naming both hashes', async () => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({ respond: inTurn(MISMATCH) });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).toContain(
            `::warning::${MACOS} was NOT stored (HTTP 409 checksum_mismatch) - PRISM already holds a different archive for this binary and keeps it (existing_archive_hash aaa111, uploaded_archive_hash bbb222).`
        );
        expect(result.outputs).toEqual(outputs({ keptExisting: [MACOS] }));
        expect(result.status).toBe(0);
    });

    it('fails a checksum_mismatch source, asks for a new version and sends nothing after it', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY, [MACOS]: binary('macos'), [DOCS]: DOCS_ENTRY });
        const result = await upload({ respond: inTurn(MISMATCH) });

        expect(result.requests).toEqual([post(SOURCE, '/api/packages')]);
        expect(result.sleeps).toEqual([]);
        expect(result.stdout).toContain(
            `::error::${SOURCE} was refused (HTTP 409 checksum_mismatch) - PRISM keeps the source already published for this version and does not replace it (existing_archive_hash aaa111, uploaded_archive_hash bbb222). Publish the change as a new version.`
        );
        expect(result.stdout).toContain(`::error::Stopped at ${SOURCE}: nothing more is uploaded once a source fails (2 asset(s) not attempted)`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it.each([
        ['a covered_by_existing source', SOURCE, SOURCE_ENTRY, conflict('covered_by_existing'), 'HTTP 409 covered_by_existing - covered_by_existing happened'],
        ['covered_by_existing docs', DOCS, DOCS_ENTRY, conflict('covered_by_existing'), 'HTTP 409 covered_by_existing - covered_by_existing happened'],
        ['checksum_mismatch docs', DOCS, DOCS_ENTRY, MISMATCH, 'HTTP 409 checksum_mismatch - checksum_mismatch happened'],
        ['a binary conflict with another code', MACOS, binary('macos'), conflict('already_exists'), 'HTTP 409 already_exists - already_exists happened'],
        ['a binary conflict naming no code', MACOS, binary('macos'), { status: 409, body: '{"package":"pkg"}' }, 'HTTP 409 - {"package":"pkg"}'],
        ['a binary conflict that is not JSON', MACOS, binary('macos'), { status: 409, body: 'covered_by_existing' }, 'HTTP 409 - covered_by_existing'],
        ['a binary conflict with no body', MACOS, binary('macos'), { status: 409 }, 'HTTP 409 - '],
    ])('fails %s, without retrying', async (_, name, entry, response, shown) => {
        prepare({ [name]: entry });
        const result = await upload({ respond: () => response });

        expect(result.requests).toHaveLength(1);
        expect(result.sleeps).toEqual([]);
        expect(result.stdout).toContain(`::error::${name} was refused with a conflict this action does not recognise: ${shown}`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it.each([202, 204, 206])('fails a %i, without retrying', async status => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({ respond: () => ({ status }) });

        expect(result.requests).toHaveLength(1);
        expect(result.sleeps).toEqual([]);
        expect(result.stdout).toContain(`::error::Non-retryable upload failure for ${MACOS}: HTTP ${status} - `);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it.each([301, 302, 303, 307, 308])('fails a %i without following it, so the token reaches no second origin', async status => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({
            respond: (request, _, { elsewhere }) => ({ status, headers: { Location: `${elsewhere}${request.url.slice('/api'.length)}` } }),
        });

        expect(result.requests).toHaveLength(1);
        expect(result.elsewhereRequests).toEqual([]);
        expect(result.sleeps).toEqual([]);
        expect(result.stdout).toContain(`::error::${MACOS}: PRISM answered with a redirect (HTTP ${status}), which is not followed`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it('shows the error code and message of a refusal', async () => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({
            respond: () => ({ status: 400, body: '{"error":"unknown_os_release","message":"No OS release matches"}' }),
        });

        expect(result.stdout).toContain(`::error::Non-retryable upload failure for ${MACOS}: HTTP 400 unknown_os_release - No OS release matches`);
        expect(result.status).toBe(1);
    });

    it.each([400, 401, 404, 422])('does not retry a %i', async status => {
        prepare({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ respond: inTurn({ status, body: 'refused' }) });

        expect(result.requests).toHaveLength(1);
        expect(result.sleeps).toEqual([]);
        expect(result.stdout).toContain(`::error::Non-retryable upload failure for ${SOURCE}: HTTP ${status} - refused`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.outputs['uploaded-assets']).toBe('[]');
        expect(result.status).toBe(1);
    });

    it('retries a 429 and a 5xx with doubling waits, sending the same request', async () => {
        prepare({ [LINUX]: binary('linux', { no_sys_deps: true }) });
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
        prepare({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ respond: inTurn({ drop: true }) });

        expect(result.requests).toHaveLength(2);
        expect(result.sleeps).toEqual(['2']);
        expect(result.status).toBe(0);
    });

    it.each([
        ['a stored answer', { status: 201 }],
        ['a recognised conflict', MISMATCH],
        ['a refusal', { status: 400, body: '{"error":"bad_request","message":"no"}' }],
    ])('retries %s whose response broke off after the headers', async (_, response) => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({ respond: inTurn({ ...response, truncated: true }) });

        expect(result.requests.map(r => r.filename)).toEqual([MACOS, MACOS]);
        expect(result.sleeps).toEqual(['2']);
        expect(result.stdout).toContain(`::warning::Retryable upload attempt 1 failed for ${MACOS}: no complete response (curl exit `);
        expect(result.outputs).toEqual(outputs({ stored: [MACOS] }));
        expect(result.status).toBe(0);
    });

    it('fails a source whose responses keep breaking off, and sends nothing after it', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY, [MACOS]: binary('macos'), [DOCS]: DOCS_ENTRY });
        const result = await upload({ respond: () => ({ ...MISMATCH, truncated: true }) });

        expect(result.requests.map(r => r.filename)).toEqual([SOURCE, SOURCE, SOURCE]);
        expect(result.sleeps).toEqual(['2', '4']);
        expect(result.stdout).toContain(`::error::Failed to upload ${SOURCE} after 3 attempt(s)`);
        expect(result.stdout).toContain(`::error::Stopped at ${SOURCE}`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it('does not retry a redirect whose response broke off', async () => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({ respond: () => ({ status: 302, truncated: true }) });

        expect(result.requests).toHaveLength(1);
        expect(result.sleeps).toEqual([]);
        expect(result.stdout).toContain(`::error::${MACOS}: PRISM answered with a redirect (HTTP 302)`);
        expect(result.status).toBe(1);
    });

    it.each(['location', 'location-trusted'])('does not follow a redirect when the curl configuration sets %s', async option => {
        const curlHome = outside('curl-home');
        fs.mkdirSync(curlHome);
        fs.writeFileSync(path.join(curlHome, '.curlrc'), `${option}\n`);
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({
            env: { CURL_HOME: curlHome },
            respond: (_, __, { elsewhere }) => ({ status: 307, headers: { Location: `${elsewhere}/packages` } }),
        });

        expect(result.requests).toHaveLength(1);
        expect(result.elsewhereRequests).toEqual([]);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it.each([
        ['a recognised object followed by text that is not JSON', `${MISMATCH.body}\nnot json`],
        ['two recognised objects', `${MISMATCH.body}\n${MISMATCH.body}`],
        ['a recognised object inside an array', `[${MISMATCH.body}]`],
    ])('fails a binary conflict whose body is %s', async (_, body) => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({ respond: () => ({ status: 409, body }) });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).toContain(`::error::${MACOS} was refused with a conflict this action does not recognise`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it('fails a binary conflict when the jq that reads it fails', async () => {
        prepare({ [MACOS]: binary('macos') });
        const failsReadingAConflict = `for arg in "$@"; do case "$arg" in *covered_by_existing*) exit 5 ;; esac; done`;
        const result = await upload({ respond: () => MISMATCH, tools: { jq: failsReadingAConflict } });

        expect(result.requests).toHaveLength(1);
        expect(result.stdout).not.toContain('::warning::');
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it('names a hash the conflict does not give as not given', async () => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({ respond: inTurn(conflict('checksum_mismatch', { uploaded_archive_hash: 'bbb222' })) });

        expect(result.stdout).toContain('(existing_archive_hash not given, uploaded_archive_hash bbb222)');
        expect(result.outputs).toEqual(outputs({ keptExisting: [MACOS] }));
    });

    it.each([
        ['a message', 400, JSON.stringify({ error: 'bad_archive', message: 'bad path a\n::notice::injected\r100%' }), 'HTTP 400 bad_archive - bad path a%0A::notice::injected%0D100%25'],
        ['a body that is not JSON', 400, 'refused\n::notice::injected', 'HTTP 400 - refused%0A::notice::injected'],
        ['an unrecognised conflict', 409, '{"error":"other",\n"message":"x\\n::notice::injected"}', 'HTTP 409 other - x%0A::notice::injected'],
        ['a retried failure', 500, 'boom\n::notice::injected', 'HTTP 500 - boom%0A::notice::injected'],
    ])('keeps a line break in %s from starting a log line', async (_, status, body, shown) => {
        prepare({ [MACOS]: binary('macos') });
        const result = await upload({ env: { RETRY_COUNT: '1' }, respond: () => ({ status, body }) });

        expect(result.stdout).toContain(shown);
        expect(result.stdout).not.toMatch(/^::notice::/m);
        expect(result.status).toBe(1);
    });

    it.each([
        ['a covered binary', conflict('covered_by_existing', { covering_os_release: { distribution: 'a\n::notice::injected', version: '8' }, covering_build_glibc: '50%' }), 'glibc 50%25'],
        ['a kept binary', conflict('checksum_mismatch', { existing_archive_hash: 'a\n::notice::injected', uploaded_archive_hash: '50%' }), 'uploaded_archive_hash 50%25'],
    ])('keeps a line break in the warning for %s from starting a log line', async (_, response, shown) => {
        prepare({ [LINUX]: binary('linux') });
        const result = await upload({ respond: () => response });

        expect(result.stdout).toContain(shown);
        expect(result.stdout).not.toMatch(/^::notice::/m);
        expect(result.status).toBe(0);
    });

    it('gives up after RETRY_COUNT attempts', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ env: { RETRY_COUNT: '2' }, respond: () => ({ status: 500, body: 'boom' }) });

        expect(result.requests).toHaveLength(2);
        expect(result.sleeps).toEqual(['2']);
        expect(result.stdout).toContain(`::error::Failed to upload ${SOURCE} after 2 attempt(s)`);
        expect(result.outputs['failed-count']).toBe('1');
        expect(result.status).toBe(1);
    });

    it('keeps uploading after a binary or docs failure and exits non-zero', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY, [LINUX]: binary('linux'), [MACOS]: binary('macos'), [DOCS]: DOCS_ENTRY });
        const result = await upload({ respond: inTurn({ status: 201 }, { status: 400 }, { status: 200 }, { status: 400 }) });

        expect(result.requests.map(r => r.filename)).toEqual([SOURCE, LINUX, MACOS, DOCS]);
        expect(result.outputs).toEqual(outputs({ stored: [SOURCE], unchanged: [MACOS], failed: 2 }));
        expect(result.outputs['uploaded-assets']).toBe(JSON.stringify([SOURCE, MACOS]));
        expect(result.stdout).toContain('::error::2 asset(s) failed to upload');
        expect(result.stdout).not.toContain('::error::Stopped at');
        expect(result.status).toBe(1);
    });

    it.each([
        ['is refused', { status: 400, body: 'refused' }, 1],
        ['is still failing after the retries', { status: 500 }, 3],
        ['is answered with a redirect', { status: 302, headers: { Location: '/api/elsewhere' } }, 1],
    ])('sends nothing more once a source %s', async (_, response, attempts) => {
        prepare({ [SOURCE]: SOURCE_ENTRY, [MACOS]: binary('macos'), [DOCS]: DOCS_ENTRY });
        const result = await upload({ respond: () => response });

        expect(result.requests.map(r => r.filename)).toEqual(Array(attempts).fill(SOURCE));
        expect(result.stdout).toContain(`::error::Stopped at ${SOURCE}`);
        expect(result.outputs).toEqual(outputs({ failed: 1 }));
        expect(result.status).toBe(1);
    });

    it('uploads sources, then binaries, then docs, by name within each', async () => {
        const second = { ...SOURCE_ENTRY, package: 'apkg' };
        prepare({
            [DOCS]: DOCS_ENTRY,
            [WINDOWS]: binary('windows'),
            [SOURCE]: SOURCE_ENTRY,
            'apkg_1.0.0_docs.tar.gz': { ...DOCS_ENTRY, package: 'apkg' },
            [LINUX]: binary('linux'),
            'zpkg_1.0.0.tar.gz': { ...SOURCE_ENTRY, package: 'zpkg' },
            'apkg_1.0.0.tar.gz': second,
        });
        const result = await upload();

        const order = ['apkg_1.0.0.tar.gz', SOURCE, 'zpkg_1.0.0.tar.gz', LINUX, WINDOWS, 'apkg_1.0.0_docs.tar.gz', DOCS];
        expect(result.requests.map(r => r.filename)).toEqual(order);
        expect(result.outputs['uploaded-assets']).toBe(JSON.stringify(order));
        expect(result.status).toBe(0);
    });

    it('names the repository in the log when no package name is given', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ env: { PACKAGE_NAME: '' } });

        expect(result.stdout).toContain('::group::Upload assets (package: fallback)');
    });
});

const LINUX_UNVERIFIED = 'pkg_1.0.0_linux_rhel9_x64_4.4.tar.gz';
const LINUX_NOT_PORTABLE = 'pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz';

const sha256 = content => crypto.createHash('sha256').update(content).digest('hex');
const readJson = (name, from = dir) => JSON.parse(fs.readFileSync(path.join(from, name), 'utf8'));
const writeJson = (name, value, to = dir) => fs.writeFileSync(path.join(to, name), JSON.stringify(value));

function editJson(name, change) {
    const value = readJson(name);
    change(value);
    writeJson(name, value);
}

// Writes a prepared directory as prepare-prism leaves it: manifest.json, the
// files to upload and a prepared-inventory.json describing them.
function prepare(manifest, { skipped = {}, into = dir } = {}) {
    const files = {};
    for (const [name, entry] of Object.entries(manifest)) {
        if (name in skipped) continue;
        fs.writeFileSync(path.join(into, name), contentOf(name));
        files[name] = { entry, sha256: sha256(contentOf(name)), transformed: entry.type === 'binary' };
    }
    writeJson('manifest.json', manifest, into);
    writeJson('prepared-inventory.json', { files, skipped }, into);
}

// Changes one asset's entry in both files, so the two inventories still agree.
function editEntry(name, change) {
    editJson('manifest.json', manifest => change(manifest[name]));
    editJson('prepared-inventory.json', inventory => change(inventory.files[name].entry));
}

function expectRefusedBeforeAnyRequest(result, message) {
    expect(result.stdout).toContain(`::error::${message}`);
    expect(result.requests).toEqual([]);
    expect(result.outputs).toEqual({});
    expect(result.status).toBe(1);
}

describe.skipIf(!toolsAvailable)('upload.sh inventory', () => {
    const LEGITIMATE = {
        [SOURCE]: SOURCE_ENTRY,
        [DOCS]: DOCS_ENTRY,
        [MACOS]: binary('macos'),
        [LINUX_UNVERIFIED]: binary('linux'),
        [LINUX_NOT_PORTABLE]: binary('linux', { no_sys_deps: false }),
        [LINUX]: binary('linux', { no_sys_deps: true }),
    };
    const ASSETS = { [SOURCE]: SOURCE_ENTRY, [LINUX]: binary('linux', { no_sys_deps: true }) };

    it('uploads entries whose optional fields are absent, flagging only the verified linux binary', async () => {
        prepare(LEGITIMATE);
        const result = await upload({ env: { NO_SYS_DEPS: 'true', FORCE: 'true' } });

        expect(result.requests).toEqual([
            post(SOURCE, '/api/packages'),
            post(LINUX, '/api/packages?no_sys_deps=true&force=true'),
            post(LINUX_UNVERIFIED, '/api/packages'),
            post(LINUX_NOT_PORTABLE, '/api/packages'),
            post(MACOS, '/api/packages'),
            post(DOCS, '/api/packages/pkg/versions/1.0.0/docs'),
        ]);
        expect(result.stdout).toContain(`${LINUX_UNVERIFIED}: no_sys_deps input is true but the manifest has no no_sys_deps field`);
        expect(result.stdout).toContain(`${LINUX_NOT_PORTABLE}: no_sys_deps input is true but build-time verification recorded no_sys_deps=false`);
        expect(result.outputs['uploaded-count']).toBe('6');
        expect(result.status).toBe(0);
    });

    it('leaves out a skipped asset', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY, [WINDOWS]: binary('windows') }, { skipped: { [WINDOWS]: { rule: 'windows' } } });
        const result = await upload();

        expect(result.requests).toEqual([post(SOURCE, '/api/packages')]);
        expect(result.status).toBe(0);
    });

    it('accepts producer digests: equal for an unchanged asset, different for a transformed binary', async () => {
        prepare({
            [SOURCE]: { ...SOURCE_ENTRY, sha256: sha256(contentOf(SOURCE)) },
            [MACOS]: binary('macos', { sha256: sha256('the binary before its DESCRIPTION was rewritten') }),
        });
        const result = await upload();

        expect(result.requests.map(r => r.filename)).toEqual([SOURCE, MACOS]);
        expect(result.status).toBe(0);
    });

    it('exits non-zero when an upload fails', async () => {
        prepare({ [SOURCE]: SOURCE_ENTRY });
        const result = await upload({ respond: () => ({ status: 400, body: 'refused' }) });

        expect(result.requests).toHaveLength(1);
        expect(result.outputs['failed-count']).toBe('1');
        expect(result.status).toBe(1);
    });

    describe('refuses, before any request,', () => {
        beforeEach(() => {
            prepare(ASSETS);
        });

        // Moves an uploaded asset to "skipped", as a skip rule would have.
        function skip(name, record = { rule: 'linux' }) {
            fs.rmSync(path.join(dir, name));
            editJson('prepared-inventory.json', inventory => {
                delete inventory.files[name];
                inventory.skipped[name] = record;
            });
        }

        function replaceWithLink(name) {
            fs.renameSync(path.join(dir, name), outside());
            fs.symlinkSync(outside(), path.join(dir, name));
        }

        it('an empty prepared_dir', async () => {
            expectRefusedBeforeAnyRequest(await upload({ env: { UPLOAD_DIR: '' } }), 'prepared_dir is empty');
        });

        it('a prepared_dir that does not exist', async () => {
            const result = await upload({ env: { UPLOAD_DIR: path.join(dir, 'missing') } });
            expectRefusedBeforeAnyRequest(result, 'prepared_dir is not a directory');
        });

        it('the parent of the prepared directory', async () => {
            const parent = fs.mkdtempSync(path.join(dir, '..', 'artifact-parent-'));
            try {
                fs.mkdirSync(path.join(parent, 'prepared'));
                prepare(ASSETS, { into: path.join(parent, 'prepared') });
                const result = await upload({ env: { UPLOAD_DIR: parent } });
                expectRefusedBeforeAnyRequest(result, 'prepared_dir does not directly hold a readable manifest.json');
                expect(result.stdout).toContain('prepared_dir does not directly hold a readable prepared-inventory.json');
            } finally {
                fs.rmSync(parent, { recursive: true, force: true });
            }
        });

        it.skipIf(process.getuid?.() === 0)('a manifest.json it cannot read', async () => {
            fs.chmodSync(path.join(dir, 'manifest.json'), 0o000);
            expectRefusedBeforeAnyRequest(await upload(), 'prepared_dir does not directly hold a readable manifest.json');
        });

        it('a symlinked manifest.json, without reading either JSON file', async () => {
            replaceWithLink('manifest.json');
            const result = await upload({ tools: { jq: `echo "$*" >> '${outside('jq-calls')}'` } });

            expectRefusedBeforeAnyRequest(result, 'prepared_dir holds a subdirectory, a link or a special file: ["manifest.json"]');
            const calls = fs.readFileSync(outside('jq-calls'), 'utf8');
            expect(calls).not.toBe('');
            expect(calls).not.toMatch(/manifest\.json|prepared-inventory\.json/);
        });

        it.each(['', '/', '//'])('a symlinked prepared_dir holding a linked asset, given as "link%s"', async trailing => {
            replaceWithLink(SOURCE);
            fs.symlinkSync(dir, outside('link'));
            const result = await upload({ env: { UPLOAD_DIR: outside('link') + trailing } });
            expectRefusedBeforeAnyRequest(result, `prepared_dir is a symbolic link: ${outside('link')}`);
        });

        it.each([
            ['a missing manifest.json', () => fs.rmSync(path.join(dir, 'manifest.json')),
                'prepared_dir does not directly hold a readable manifest.json'],
            ['a missing prepared-inventory.json', () => fs.rmSync(path.join(dir, 'prepared-inventory.json')),
                'prepared_dir does not directly hold a readable prepared-inventory.json'],
            ['a manifest.json that is not JSON', () => fs.writeFileSync(path.join(dir, 'manifest.json'), '{not json'),
                'manifest.json in prepared_dir is not valid JSON'],
            ['a prepared-inventory.json that is not JSON', () => fs.writeFileSync(path.join(dir, 'prepared-inventory.json'), ''),
                'prepared-inventory.json must hold one JSON object'],
            ['a manifest.json that is not an object', () => writeJson('manifest.json', []),
                'manifest.json must hold one JSON object'],
            ['an inventory without "files"', () => editJson('prepared-inventory.json', i => delete i.files),
                'prepared-inventory.json: "files" must be an object'],
            ['an inventory without "skipped"', () => editJson('prepared-inventory.json', i => delete i.skipped),
                'prepared-inventory.json: "skipped" must be an object'],
            ['a missing file', () => fs.rmSync(path.join(dir, SOURCE)),
                `"${SOURCE}": missing from the prepared directory`],
            ['an extra file', () => fs.writeFileSync(path.join(dir, 'notes.txt'), 'x'),
                '"notes.txt": in the prepared directory but not under "files"'],
            ['an extra hidden file', () => fs.writeFileSync(path.join(dir, '.hidden'), 'x'),
                '".hidden": in the prepared directory but not under "files"'],
            ['a subdirectory', () => fs.mkdirSync(path.join(dir, 'nested')),
                'prepared_dir holds a subdirectory, a link or a special file: ["nested"]'],
            ['a symlink in place of a file', () => replaceWithLink(SOURCE), `prepared_dir holds a subdirectory, a link or a special file: ["${SOURCE}"]`],
            ['a file with a second hard link', () => fs.linkSync(path.join(dir, SOURCE), outside()),
                `prepared_dir holds a subdirectory, a link or a special file: ["${SOURCE}"]`],
            ['a file whose bytes changed', () => fs.writeFileSync(path.join(dir, SOURCE), 'tampered'),
                `${SOURCE}: sha256 does not match prepared-inventory.json`],
            ['an empty upload set', () => {
                editJson('prepared-inventory.json', i => {
                    i.skipped = Object.fromEntries(Object.keys(i.files).map(name => [name, { rule: 'linux' }]));
                    i.files = {};
                });
                fs.rmSync(path.join(dir, SOURCE));
                fs.rmSync(path.join(dir, LINUX));
            }, 'prepared-inventory.json names no file to upload'],
            ['a name under both files and skipped', () => editJson('prepared-inventory.json', i => { i.skipped[SOURCE] = { rule: 'x' }; }),
                `"${SOURCE}": under both "files" and "skipped"`],
            ['a manifest key under neither files nor skipped', () => editJson('manifest.json', m => { m[MACOS] = binary('macos'); }),
                `"${MACOS}": in manifest.json but under neither "files" nor "skipped"`],
            ['an uploaded name that is not in the manifest', () => editJson('manifest.json', m => delete m[SOURCE]),
                `"${SOURCE}": not in manifest.json`],
            ['a skipped name that is not in the manifest', () => editJson('prepared-inventory.json', i => { i.skipped[WINDOWS] = { rule: 'windows' }; }),
                `"${WINDOWS}": not in manifest.json`],
            ['an untransformed file whose digest differs from the producer\'s', () => editEntry(SOURCE, e => { e.sha256 = sha256('what the producer built'); }),
                `"${SOURCE}": not transformed, but its digest differs from the producer's`],
            ['a digest that is not 64 lowercase hex characters', () => editJson('prepared-inventory.json', i => { i.files[SOURCE].sha256 = i.files[SOURCE].sha256.toUpperCase(); }),
                `"${SOURCE}": "sha256" must be 64 lowercase hex characters`],
            ['a source asset marked transformed', () => {
                editEntry(SOURCE, e => { e.sha256 = sha256('what the producer built'); });
                editJson('prepared-inventory.json', i => { i.files[SOURCE].transformed = true; });
            }, `"${SOURCE}": only a binary can be transformed`],
            ['a docs asset marked transformed', () => {
                prepare({ ...ASSETS, [DOCS]: { ...DOCS_ENTRY, sha256: sha256('what the producer built') } });
                editJson('prepared-inventory.json', i => { i.files[DOCS].transformed = true; });
            }, `"${DOCS}": only a binary can be transformed`],
            ['a skipped source asset', () => skip(SOURCE), `"${SOURCE}": skipped, but only a binary can be skipped`],
            ['a skipped docs asset', () => {
                prepare({ ...ASSETS, [DOCS]: DOCS_ENTRY });
                skip(DOCS);
            }, `"${DOCS}": skipped, but only a binary can be skipped`],
            ['a skipped asset whose name is not a bare file name', () => {
                editJson('manifest.json', m => { m['-rf.zip'] = binary('windows'); });
                editJson('prepared-inventory.json', i => { i.skipped['-rf.zip'] = { rule: 'windows' }; });
            }, '"-rf.zip": not a bare asset file name'],
            ['a missing "transformed"', () => editJson('prepared-inventory.json', i => delete i.files[SOURCE].transformed),
                `"${SOURCE}": "transformed" must be a boolean`],
            ['a missing "entry"', () => editJson('prepared-inventory.json', i => delete i.files[SOURCE].entry),
                `"${SOURCE}": "entry" must be an object`],
            ['a reserved name as an asset', () => {
                editJson('prepared-inventory.json', i => { i.files['manifest.json'] = i.files[SOURCE]; });
                editJson('manifest.json', m => { m['manifest.json'] = m[SOURCE]; });
            }, '"manifest.json": not a bare asset file name'],
        ])('%s', async (_, arrange, message) => {
            arrange();
            expectRefusedBeforeAnyRequest(await upload(), message);
        });

        it.each([
            ['package', e => { e.package = 'other'; }],
            ['version', e => { e.version = '2.0.0'; }],
            ['type', e => { e.type = 'source'; }],
            ['os', e => { e.os = 'macos'; }],
            ['no_sys_deps, present only in the inventory', e => { e.no_sys_deps = false; }, m => delete m.no_sys_deps],
            ['no_sys_deps, present only in the manifest', e => delete e.no_sys_deps],
            ['no_sys_deps, with a different value', e => { e.no_sys_deps = false; }],
            ['the producer digest', e => { e.sha256 = sha256('one build'); }, m => { m.sha256 = sha256('another build'); }],
        ])('an entry that disagrees with the manifest on %s', async (_, changeInventoryEntry, changeManifestEntry = () => {}) => {
            editJson('prepared-inventory.json', i => changeInventoryEntry(i.files[LINUX].entry));
            editJson('manifest.json', m => changeManifestEntry(m[LINUX]));
            expectRefusedBeforeAnyRequest(await upload(), `"${LINUX}": "entry" differs from its manifest.json entry`);
        });

        it.each([
            ['type', SOURCE, e => delete e.type, '"type" must be "source", "binary" or "docs"'],
            ['package', SOURCE, e => delete e.package, '"package" must be an R package name'],
            ['version', SOURCE, e => delete e.version, '"version" must be an R package version'],
            ['os on a binary', LINUX, e => delete e.os, 'a binary entry needs "os"'],
        ])('an entry without %s', async (_, name, change, message) => {
            editEntry(name, change);
            expectRefusedBeforeAnyRequest(await upload(), `"${name}": ${message}`);
        });

        it.each([
            ['a package that is not an R package name', e => { e.package = '../other'; }, '"package" must be an R package name'],
            ['a version that is not an R package version', e => { e.version = '1.0.0/../..'; }, '"version" must be an R package version'],
            ['an unknown type', e => { e.type = 'sauce'; }, '"type" must be "source", "binary" or "docs"'],
        ])('%s', async (_, change, message) => {
            editEntry(SOURCE, change);
            expectRefusedBeforeAnyRequest(await upload(), `"${SOURCE}": ${message}`);
        });

        it.each([
            ['no rule', {}],
            ['an empty rule', { rule: '' }],
            ['a rule that is not a string', { rule: ['linux'] }],
            ['a record that is not an object', 'linux'],
        ])('a skipped binary with %s', async (_, record) => {
            skip(LINUX, record);
            expectRefusedBeforeAnyRequest(await upload(), `"${LINUX}": a skipped asset must record the "rule" that matched, as a non-empty string`);
        });

        it('a binary whose no_sys_deps is not a boolean', async () => {
            editEntry(LINUX, e => { e.no_sys_deps = 'true'; });
            expectRefusedBeforeAnyRequest(await upload(), `"${LINUX}": "no_sys_deps" must be a boolean`);
        });

        it.each(['-rf.tar.gz', '.hidden.tar.gz', 'pkg\n.tar.gz'])('an asset named %j', async name => {
            fs.renameSync(path.join(dir, SOURCE), path.join(dir, name));
            for (const file of ['manifest.json', 'prepared-inventory.json']) {
                editJson(file, value => {
                    const holder = file === 'manifest.json' ? value : value.files;
                    holder[name] = holder[SOURCE];
                    delete holder[SOURCE];
                });
            }
            expectRefusedBeforeAnyRequest(await upload(), `${JSON.stringify(name)}: not a bare asset file name`);
        });
    });

    describe('when a tool it runs fails', () => {
        const whenListingFiles = behaviour => [
            `for arg in "$@"; do case "$arg" in '.files | to_entries'*) listing=1 ;; esac; done`,
            `if [ -n "$listing" ]; then ${behaviour}; fi`,
        ].join('\n');

        beforeEach(() => {
            prepare(ASSETS);
        });

        it.each([
            ['fails before printing a name', 'exit 5', 'Could not list the files in prepared-inventory.json'],
            ['fails after printing one name', '"$REAL" "$@" | head -n 1; exit 5', 'Could not list the files in prepared-inventory.json'],
            ['prints no name and reports success', 'exit 0', 'The file list read from prepared-inventory.json is empty'],
        ])('refuses, before any request, when the jq listing the inventory\'s files %s', async (_, behaviour, message) => {
            expectRefusedBeforeAnyRequest(await upload({ tools: { jq: whenListingFiles(behaviour) } }), message);
        });

        // Fails the tool's first call, then its second, and so on until a run
        // makes fewer calls than that, so every call it makes is covered.
        it.each(['jq', 'sha256sum', 'find'])('never reports success after a failed %s call', async tool => {
            const marker = outside('injected');
            let failed = 0;
            let stoppedAtSource = 0;
            for (let call = 1; ; call++) {
                fs.rmSync(marker, { force: true });
                const failsOnThatCall = [
                    'echo >> "$0.calls"',
                    `if [ "$(($(wc -l < "$0.calls")))" -eq ${call} ]; then : > '${marker}'; exit 5; fi`,
                ].join('\n');
                const result = await upload({ tools: { [tool]: failsOnThatCall } });
                if (!fs.existsSync(marker)) {
                    expect(result.requests).toHaveLength(2);
                    expect(result.status).toBe(0);
                    break;
                }
                failed++;
                expect(result.status, `${tool} call ${call}`).not.toBe(0);
                if (result.stdout.includes(`Could not read the routing fields for ${SOURCE}`)) {
                    stoppedAtSource++;
                    expect(result.requests, `${tool} call ${call}`).toEqual([]);
                }
            }
            expect(failed).toBeGreaterThan(0);
            expect(stoppedAtSource).toBe(tool === 'jq' ? 5 : 0);
        }, 60_000);
    });
});

// check-inventory.jq restates rules that live in shared/manifest-schema.js.
describe.skipIf(!hasTools('jq'))('check-inventory.jq', () => {
    const DIGEST = 'a'.repeat(64);
    const ENTRY = { package: 'pkg', version: '1.0.0', type: 'docs' };

    function problems(name, entry) {
        const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'check-inventory-'));
        try {
            writeJson('manifest.json', { [name]: entry }, scratch);
            writeJson('prepared-inventory.json', { files: { [name]: { entry, sha256: DIGEST, transformed: false } }, skipped: {} }, scratch);
            return execFileSync('jq', [
                '-n', '-r',
                '--slurpfile', 'manifest', path.join(scratch, 'manifest.json'),
                '--slurpfile', 'inventory', path.join(scratch, 'prepared-inventory.json'),
                '-f', INVENTORY_CHECKS,
                '--args', '--', 'manifest.json', 'prepared-inventory.json', name,
            ], { encoding: 'utf8' });
        } finally {
            fs.rmSync(scratch, { recursive: true, force: true });
        }
    }
    const runtimeRejects = manifest => validateManifest(manifest).length > 0;

    it('reports nothing for a valid inventory', () => {
        expect(problems('pkg_1.0.0_docs.tar.gz', ENTRY)).toBe('');
    });

    it.each([
        'pkg_1.0.0.tar.gz', 'pkg_1.0-3_linux_ubuntu22_x64_4.4.tar.gz', 'caf\u00e9.tar.gz', 'a b.tar.gz',
        '', '-rf.tar.gz', '.hidden.tar.gz', '..', 'dir/pkg.tar.gz', '/pkg.tar.gz', 'dir\\pkg.zip',
        'pkg\n.tar.gz', 'pkg.tar.gz\n', 'pkg\x7f.tar.gz', 'manifest.json', 'prepared-inventory.json',
    ])('agrees with the runtime validator on the asset name %j', name => {
        expect(problems(name, ENTRY).includes('not a bare asset file name')).toBe(runtimeRejects({ [name]: ENTRY }));
    });

    it.each(['pkg', 'my.pkg', 'A1', '', 'x', '1pkg', 'pkg.', '.pkg', 'my-pkg', 'my_pkg', '../pkg', 'pkg/sub', 'pkg\n', 'p\u00e9'])(
        'agrees with the runtime validator on the package name %j',
        name => {
            const entry = { ...ENTRY, package: name };
            expect(problems('a.tar.gz', entry).includes('"package" must be an R package name'))
                .toBe(runtimeRejects({ 'a.tar.gz': entry }));
        }
    );

    it.each(['1.0', '1.2.3', '0.0.0.9003', '1.0-3', '', '1', '1.', '.1', '1..0', 'v1.0.0', '1.0.0-rc1', '1.0/..', '1.0\n', '\n1.0'])(
        'agrees with the runtime validator on the version %j',
        version => {
            const entry = { ...ENTRY, version };
            expect(problems('a.tar.gz', entry).includes('"version" must be an R package version'))
                .toBe(runtimeRejects({ 'a.tar.gz': entry }));
        }
    );
});
