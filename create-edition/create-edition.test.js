import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgainstStub, hasTools } from '../upload-prism/stub-prism.js';
import { prismModel, writeError, plainError, readError } from '../shared/prism-model.js';

const SCRIPT = path.join(import.meta.dirname, 'create-edition.sh');
const EDITION = '/api/registries/pkg/editions/1.0.0';

const SOURCE = { hash: 'src', kind: 'source', r_version: null, linked_to_hash: null, fits: [] };
const JAMMY = { os_release: { distribution: 'ubuntu', version: '22.04' }, architecture: 'x86_64' };
const MACOS = { os_release: { distribution: 'macos', version: null }, architecture: 'arm64' };
const binary = (hash, r_version, fits, linked_to_hash = null, built = JAMMY) =>
    ({ hash, kind: 'binary', r_version, linked_to_hash, fits, ...built });
const ALL_BINARIES = [SOURCE, binary('jammy44', '4.4', [1]), binary('jammy45', '4.5', [2]), binary('mac45', '4.5', [3], null, MACOS)];

const registries = (editions = {}) => ({ pkg: { type: 'individual package', editions } });
const model = (archives = ALL_BINARIES, options = {}) =>
    prismModel({ archives: { 'pkg 1.0.0': archives }, registries: registries(), ...options });

function create({ prism = model(), respond = prism.respond, env = {} } = {}) {
    return runAgainstStub({
        argv: ['bash', SCRIPT],
        env: {
            PRISM_API_URL: '{API}',
            AUTH_TOKEN: 'secret-token',
            PACKAGE_NAME: 'pkg',
            PACKAGE_VERSION: '1.0.0',
            PLATFORM_IDS: 'all',
            LATEST: 'false',
            RETRY_COUNT: '3',
            ...env,
        },
        respond,
    });
}

const writes = result => result.requests.filter(request => request.method !== 'GET');
const isWrite = request => request.method === 'POST';

// Answers the first write with the given response and everything else, a second
// write included, as the model does.
function firstWrite(prism, response) {
    let answered = false;
    return (request, ...rest) => {
        if (isWrite(request) && !answered) {
            answered = true;
            return typeof response === 'function' ? response(request, ...rest) : response;
        }
        return prism.respond(request);
    };
}

function expectNothingWritten(result, message) {
    expect(result.stdout).toContain(`::error::${message}`);
    expect(writes(result)).toEqual([]);
    expect(result.status).toBe(1);
}

describe.skipIf(!hasTools('bash', 'curl', 'jq'))('create-edition.sh', () => {
    it('creates an immutable edition of the version on every platform', async () => {
        const prism = model();
        const result = await create({ prism });

        const [write, ...others] = writes(result);
        expect(others).toEqual([]);
        expect(write).toMatchObject({ method: 'POST', url: EDITION, authorization: 'Bearer secret-token', contentType: 'application/json' });
        expect(JSON.parse(write.body)).toEqual({
            mutable: false,
            packages: [{ name: 'pkg', version: '1.0.0' }],
            all_platforms: true,
        });
        expect(prism.state.registries.pkg.editions['1.0.0'].platforms).toEqual([1, 2, 3]);
        expect(result.stdout).toContain('Created edition pkg/1.0.0');
        expect(result.stdout).not.toMatch(/::(warning|error|notice)::/);
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
    });

    it('sends the token on the write and on no read', async () => {
        const result = await create();

        const reads = result.requests.filter(request => request.method === 'GET');
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.map(request => request.authorization)).toEqual(reads.map(() => undefined));
    });

    it('subscribes only the platforms it is given', async () => {
        const result = await create({ env: { PLATFORM_IDS: ' 3, 1,3 ' } });

        expect(JSON.parse(writes(result)[0].body)).toEqual({
            mutable: false,
            packages: [{ name: 'pkg', version: '1.0.0' }],
            platform_ids: [1, 3],
        });
        expect(result.status).toBe(0);
    });

    it('refuses a platform id PRISM does not have', async () => {
        expectNothingWritten(await create({ env: { PLATFORM_IDS: '1,8,9' } }), 'platform_ids names platforms PRISM does not have: 8, 9.');
    });

    it.each([['true', `${EDITION}?latest=true`], ['false', EDITION], ['', EDITION]])('with latest %j posts to %s', async (latest, url) => {
        const result = await create({ env: { LATEST: latest } });

        expect(writes(result).map(request => request.url)).toEqual([url]);
        expect(result.status).toBe(0);
    });

    describe('when the version links to other packages', () => {
        const LINKED = [SOURCE, binary('jammy44', '4.4', [1], 'aaa'), binary('jammy45', '4.5', [2], 'bbb'), binary('mac45', '4.5', [3], 'bbb', MACOS)];

        it('pins the hash its binaries carry for each R version, so they are served', async () => {
            const result = await create({ prism: model(LINKED) });

            expect(JSON.parse(writes(result)[0].body).packages).toEqual([{
                name: 'pkg',
                version: '1.0.0',
                linked_to_hash: [{ r_version: '4.4', hash: 'aaa' }, { r_version: '4.5', hash: 'bbb' }],
            }]);
            expect(result.stdout).not.toContain('::warning::');
            expect(result.status).toBe(0);
        });

        it('refuses two hashes for one R version, naming them', async () => {
            const prism = model([...LINKED.slice(0, 3), binary('mac45', '4.5', [3], 'ccc', MACOS)]);
            expectNothingWritten(
                await create({ prism }),
                'The binaries of pkg 1.0.0 were built against different versions of the packages it links to, and an edition can pin only one linked_to_hash per R version. R 4.5: bbb (ubuntu 22.04 x86_64), ccc (macos arm64). Nothing was created.'
            );
        });

        it('escapes what PRISM says of the binaries in that refusal', async () => {
            const odd = { os_release: { distribution: 'mac\n::notice::injected 100%', version: null }, architecture: 'arm64' };
            const result = await create({ prism: model([...LINKED.slice(0, 3), binary('mac45', '4.5', [3], 'ccc', odd)]) });

            expect(result.stdout).toContain('ccc (mac%0A::notice::injected 100%25 arm64)');
            expect(result.stdout).not.toMatch(/^::notice::/m);
            expect(result.status).toBe(1);
        });

        it('ignores such a conflict on an R version none of the given platforms has', async () => {
            const prism = model([...LINKED.slice(0, 3), binary('mac45', '4.5', [3], 'ccc', MACOS)]);
            const result = await create({ prism, env: { PLATFORM_IDS: '1' } });

            expect(JSON.parse(writes(result)[0].body).packages[0].linked_to_hash).toEqual([{ r_version: '4.4', hash: 'aaa' }]);
            expect(result.status).toBe(0);
        });
    });

    describe('refuses, writing nothing,', () => {
        it('a missing registry, naming who creates it', async () => {
            const result = await create({ prism: model(ALL_BINARIES, { registries: {} }) });
            expectNothingWritten(result, 'PRISM has no registry pkg. A PRISM administrator has to create it, with type "individual package"');
            expect(result.stdout).toContain('HTTP 404 registry not found: registry pkg not found');
        });

        it('a registry of another type', async () => {
            const prism = model(ALL_BINARIES, { registries: { pkg: { type: 'repository', editions: {} } } });
            expectNothingWritten(await create({ prism }), 'Registry pkg has type "repository", not "individual package"');
        });

        it('a version PRISM does not hold', async () => {
            expectNothingWritten(
                await create({ prism: prismModel({ registries: registries() }) }),
                'Could not read what PRISM holds of pkg 1.0.0: HTTP 404 package version not found: pkg 1.0.0 not found.'
            );
        });

        it('an API that answers something else', async () => {
            expectNothingWritten(
                await create({ respond: () => ({ status: 200, body: '<html>' }) }),
                "PRISM's answer for registry pkg names no registry type. Check prism_api_url."
            );
        });

        it.each([
            ['the edition', EDITION, 'Could not read edition pkg/1.0.0: HTTP 400 no: nope'],
            ['the platforms', '/api/platforms', "Could not read PRISM's platforms: HTTP 400 no: nope"],
        ])('%s it could not read', async (_, url, message) => {
            const prism = model();
            const respond = request => (request.url === url ? readError(400, 'no', 'nope') : prism.respond(request));
            expectNothingWritten(await create({ respond }), message);
        });

        it.each([
            ['the platforms', '/api/platforms', "PRISM's list of platforms could not be read."],
            ['the archives', '/api/packages/pkg/versions/1.0.0/archives', "PRISM's list of archives for pkg 1.0.0 could not be read."],
        ])('an answer about %s without the list', async (_, url, message) => {
            const prism = model();
            const respond = request => (request.url === url ? { status: 200, body: '{"data":{}}' } : prism.respond(request));
            expectNothingWritten(await create({ respond }), message);
        });
    });

    it.each([
        ['PACKAGE_NAME', '../pkg', 'package_name must be an R package name (got "../pkg")'],
        ['PACKAGE_NAME', '', 'package_name must be an R package name (got "")'],
        ['PACKAGE_NAME', 'pkg\n::notice::x', 'package_name must be an R package name (got "pkg%0A::notice::x")'],
        ['PACKAGE_VERSION', '1.0.0/..', 'package_version must be an R package version (got "1.0.0/..")'],
        ['PACKAGE_VERSION', 'latest', 'package_version must be an R package version (got "latest")'],
        ['PLATFORM_IDS', '', 'platform_ids must be "all" or a comma-separated list of PRISM platform ids (got "")'],
        ['PLATFORM_IDS', '1,jammy', 'platform_ids must be "all" or a comma-separated list of PRISM platform ids (got "1,jammy")'],
        ['RETRY_COUNT', '0', 'retry_count must be a positive integer (got "0")'],
        ['RETRY_COUNT', 'three', 'retry_count must be a positive integer (got "three")'],
    ])('refuses %s=%j before any request', async (name, value, message) => {
        const result = await create({ env: { [name]: value } });

        expect(result.requests).toEqual([]);
        expect(result.stdout).toContain(`::error::${message}`);
        expect(result.status).toBe(1);
    });

    describe('when the edition is already there', () => {
        const existing = served => ({
            '1.0.0': { mutable: false, platforms: [1, 2], packages: [{ name: 'pkg', version: '1.0.0', archived: false, served }] },
        });

        it('writes nothing, reports what it serves and succeeds', async () => {
            const prism = model(ALL_BINARIES, { registries: registries(existing({ 1: 'jammy44', 2: 'jammy45' })) });
            const result = await create({ prism });

            expect(writes(result)).toEqual([]);
            expect(result.stdout).toContain('::notice::Edition pkg/1.0.0 already exists; nothing was created');
            expect(result.stdout).toContain('serves a binary on linux jammy x86_64, R 4.4 (platform 1)');
            expect(result.stdout).not.toContain('::warning::');
            expect(result.status).toBe(0);
        });

        it('warns when it does not serve a binary PRISM holds, and succeeds', async () => {
            const prism = model(ALL_BINARIES, { registries: registries(existing({ 1: 'jammy44' })) });
            const result = await create({ prism });

            expect(result.stdout).toContain('::warning::Edition pkg/1.0.0 serves no binary on linux jammy x86_64, R 4.5 (platform 2), although PRISM holds one that fits (jammy45)');
            expect(result.status).toBe(0);
        });
    });

    it('does not count a binary the edition has stopped serving', async () => {
        const editions = {
            '1.0.0': {
                mutable: false,
                platforms: [1],
                packages: [{ name: 'pkg', version: '1.0.0', archived: false, served: {}, removed: { 1: 'jammy44' } }],
            },
        };
        const result = await create({ prism: model([SOURCE], { registries: registries(editions) }) });

        expect(result.stdout).toContain('serves no binary on linux jammy x86_64, R 4.4 (platform 1)');
        expect(result.status).toBe(0);
    });

    it('lists a platform PRISM holds no binary for without a warning', async () => {
        const result = await create({ prism: model([SOURCE, binary('jammy44', '4.4', [1])]) });

        expect(result.stdout).toContain('serves a binary on linux jammy x86_64, R 4.4 (platform 1)');
        expect(result.stdout).toContain('serves no binary on macosx big-sur-arm64 arm64, R 4.5 (platform 3)');
        expect(result.stdout).not.toContain('::warning::');
        expect(result.status).toBe(0);
    });

    it.each([
        ['its platforms', `${EDITION}/platforms`, readError(400, 'no', 'nope'), 'what it serves could not be checked: HTTP 400 no: nope'],
        ['its files', `${EDITION}/packages/pkg/versions/1.0.0/archives`, readError(400, 'no', 'nope'), 'what it serves could not be checked: HTTP 400 no: nope'],
        ['a list it cannot parse', `${EDITION}/platforms`, { status: 200, body: '{}' }, "PRISM's answer about what it serves could not be read"],
    ])('warns and succeeds when the edition is created but the check cannot read %s', async (_, url, response, message) => {
        const prism = model();
        const result = await create({ respond: request => (request.url === url ? response : prism.respond(request)) });

        expect(writes(result)).toHaveLength(1);
        expect(result.stdout).toContain(`::warning::Edition pkg/1.0.0 exists, but ${message}`);
        expect(result.status).toBe(0);
    });

    it('warns and succeeds when it cannot tell whether PRISM holds a binary', async () => {
        const prism = model([SOURCE, binary('jammy44', '4.4', [1])]);
        const respond = request => (request.url.startsWith('/api/platforms/2/') ? readError(400, 'no', 'nope') : prism.respond(request));
        const result = await create({ respond });

        expect(result.stdout).toContain('::warning::Whether PRISM holds a binary for linux jammy x86_64, R 4.5 (platform 2) could not be checked: HTTP 400 no: nope');
        expect(result.status).toBe(0);
    });

    describe('when the write is not answered with 201', () => {
        it.each([
            ['a 403 naming the grant', writeError(403, 'forbidden', "Token 't' does not allow this request: it needs registry:create_edition on pkg"),
                "HTTP 403 forbidden - Token 't' does not allow this request: it needs registry:create_edition on pkg"],
            ['a 401', writeError(401, 'unauthorized', 'missing or invalid credential'), 'HTTP 401 unauthorized - missing or invalid credential'],
            ['a plain-text 400', plainError(400, 'Cannot have both\n::notice::injected 100%'), 'HTTP 400 Cannot have both%0A::notice::injected 100%25'],
            ['a 409 that is not about this edition', writeError(409, 'edition_not_mutable', 'latest is not mutable'), 'HTTP 409 edition_not_mutable - latest is not mutable'],
            ['a 200', { status: 200, body: '{}' }, 'HTTP 200 {}'],
        ])('fails on %s, without a retry', async (_, response, shown) => {
            const prism = model();
            const result = await create({ respond: request => (isWrite(request) ? response : prism.respond(request)) });

            expect(writes(result)).toHaveLength(1);
            expect(result.sleeps).toEqual([]);
            expect(result.stdout).toContain(`::error::PRISM did not create edition pkg/1.0.0: ${shown}`);
            expect(result.stdout).not.toMatch(/^::notice::/m);
            expect(result.status).toBe(1);
        });

        it('takes a 409 as done when the edition is there', async () => {
            const prism = model();
            const result = await create({
                respond: firstWrite(prism, request => {
                    prism.respond(request);
                    return prism.respond(request);
                }),
            });

            expect(writes(result)).toHaveLength(1);
            expect(result.stdout).toContain('::notice::Edition pkg/1.0.0 already exists; it was created while this run was creating it');
            expect(result.stdout).toContain('serves a binary on linux jammy x86_64, R 4.4 (platform 1)');
            expect(result.status).toBe(0);
        });

        it('retries a write whose answer was lost and finds the edition created', async () => {
            const prism = model();
            const result = await create({
                respond: firstWrite(prism, request => ({ ...prism.respond(request), truncated: true })),
            });

            expect(writes(result)).toHaveLength(2);
            expect(result.sleeps).toEqual(['2']);
            expect(result.stdout).toContain(`::warning::POST /registries/pkg/editions/1.0.0: no complete response (curl exit `);
            expect(result.status).toBe(0);
        });

        it('gives up after retry_count attempts, saying the edition may exist', async () => {
            const prism = model();
            const result = await create({
                respond: request => (isWrite(request) ? { status: 503, body: 'busy' } : prism.respond(request)),
            });

            expect(writes(result)).toHaveLength(3);
            expect(result.sleeps).toEqual(['2', '4']);
            expect(result.stdout).toContain('::error::Could not create edition pkg/1.0.0: HTTP 503 busy. PRISM may have created it all the same; a re-run finds it if so.');
            expect(result.status).toBe(1);
        });
    });

    it.each([
        ['429 and 5xx', [{ status: 429 }, { status: 502 }], ['2', '4']],
        ['a dropped connection', [{ drop: true }], ['2']],
    ])('retries a read on %s', async (_, answers, sleeps) => {
        const prism = model();
        const pending = [...answers];
        const result = await create({ respond: request => pending.shift() || prism.respond(request) });

        expect(result.sleeps).toEqual(sleeps);
        expect(result.status).toBe(0);
    });

    describe('given a redirect to another origin', () => {
        const elsewhereOf = (request, { elsewhere }) => ({ status: 307, headers: { Location: `${elsewhere}${request.url.slice('/api'.length)}` } });

        it.each([false, true])('does not follow it on the write, also when it broke off (%s)', async truncated => {
            const prism = model();
            const result = await create({
                respond: (request, _, context) =>
                    (isWrite(request) ? { ...elsewhereOf(request, context), truncated } : prism.respond(request)),
            });

            expect(writes(result)).toHaveLength(1);
            expect(result.elsewhereRequests).toEqual([]);
            expect(result.stdout).toContain('PRISM answered with a redirect (HTTP 307), which is not followed');
            expect(result.status).toBe(1);
        });

        it('does not follow it when the curl configuration says to', async () => {
            const curlHome = fs.mkdtempSync(path.join(os.tmpdir(), 'create-edition-curl-'));
            fs.writeFileSync(path.join(curlHome, '.curlrc'), 'location-trusted\n');
            try {
                const prism = model();
                const result = await create({
                    env: { CURL_HOME: curlHome },
                    respond: (request, _, context) => (isWrite(request) ? elsewhereOf(request, context) : prism.respond(request)),
                });

                expect(writes(result)).toHaveLength(1);
                expect(result.elsewhereRequests).toEqual([]);
                expect(result.status).toBe(1);
            } finally {
                fs.rmSync(curlHome, { recursive: true, force: true });
            }
        });

        it('does not follow it on a read', async () => {
            const result = await create({ respond: (request, _, context) => elsewhereOf(request, context) });

            expect(result.requests).toHaveLength(1);
            expect(result.elsewhereRequests).toEqual([]);
            expect(result.status).toBe(1);
        });
    });
});
