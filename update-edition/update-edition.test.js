import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { runAgainstStub, hasTools } from '../upload-prism/stub-prism.js';
import { prismModel, writeError, readError } from '../shared/prism-model.js';

const SCRIPT = path.join(import.meta.dirname, 'update-edition.sh');
const EDITION = '/api/registries/eco/editions/dev';
const MEMBERSHIP = `${EDITION}/packages`;

const JAMMY = { os_release: { distribution: 'ubuntu', version: '22.04' }, architecture: 'x86_64' };
const MACOS = { os_release: { distribution: 'macos', version: null }, architecture: 'arm64' };
const SOURCE = { hash: 'src', kind: 'source', r_version: null, linked_to_hash: null, fits: [] };
const binary = (hash, r_version, fits, linked_to_hash = null, built = JAMMY) =>
    ({ hash, kind: 'binary', r_version, linked_to_hash, fits, ...built });

const member = (name, version, extra = {}) => ({ name, version, archived: false, served: {}, ...extra });
const MEMBERS = [member('cli', '3.6.3'), member('pkg', '1.0.0'), member('rlang', '1.1.4')];

// An edition with these members. PRISM holds each of them, and pkg 1.1.0.
function model({ members = MEMBERS, platforms = [1, 2], mutable = true, archives = {}, registries } = {}) {
    const held = Object.fromEntries(members.map(({ name, version }) => [`${name} ${version}`, [SOURCE]]));
    return prismModel({
        archives: { ...held, 'pkg 1.1.0': [SOURCE, binary('new44', '4.4', [1]), binary('new45', '4.5', [2])], ...archives },
        registries: registries || { eco: { type: 'repository', editions: { dev: { mutable, platforms, packages: members.map(row => ({ ...row })) } } } },
    });
}

function update({ prism = model(), respond = prism.respond, env = {} } = {}) {
    return runAgainstStub({
        argv: ['bash', SCRIPT],
        env: {
            PRISM_API_URL: '{API}',
            AUTH_TOKEN: 'secret-token',
            REGISTRY: 'eco',
            EDITION: 'dev',
            PACKAGE_NAME: 'pkg',
            PACKAGE_VERSION: '1.1.0',
            REPLACES: '',
            RETRY_COUNT: '3',
            ...env,
        },
        respond,
    });
}

const isWrite = request => request.method !== 'GET';
const writes = result => result.requests.filter(isWrite);
const sent = result => JSON.parse(writes(result)[0].body);
const versions = prism => prism.state.registries.eco.editions.dev.packages
    .filter(row => !row.archived).map(({ name, version }) => `${name} ${version}`).sort();

// Answers the index-th write (from 0) with answers[index], a response or a
// function of the request, and everything else as the model does.
function onWrites(prism, ...answers) {
    let index = 0;
    return (request, _, context) => {
        const answer = isWrite(request) ? answers[index++] : undefined;
        if (answer === undefined) return prism.respond(request);
        return typeof answer === 'function' ? answer(request, context) : answer;
    };
}
const lostAfterWriting = prism => request => ({ ...prism.respond(request), truncated: true });

function expectNothingWritten(result, message) {
    expect(result.stdout).toContain(`::error::${message}`);
    expect(result.stdout).toMatch(/^::error::.*\. Nothing was written\.$/m);
    expect(writes(result)).toEqual([]);
    expect(result.outputs).toEqual({ 'edition-written': 'false' });
    expect(result.status).toBe(1);
}

describe.skipIf(!hasTools('bash', 'curl', 'jq'))('update-edition.sh', () => {
    it('replaces the version and sends the others back by name and version alone', async () => {
        const prism = model({
            members: [
                member('cli', '3.6.3', { pins: [{ r_version: '4.4', hash: 'cli-pin' }] }),
                member('cli', '3.6.2', { archived: true }),
                member('pkg', '1.0.0'),
                member('pkg', '0.9.0', { archived: true }),
                member('rlang', '1.0.0'),
                member('rlang', '1.1.4'),
            ],
        });
        const result = await update({ prism });

        expect(writes(result)).toHaveLength(1);
        expect(writes(result)[0]).toMatchObject({ method: 'PUT', url: EDITION, authorization: 'Bearer secret-token', contentType: 'application/json' });
        expect(sent(result)).toEqual({
            packages: [
                { name: 'cli', version: '3.6.3' },
                { name: 'rlang', version: '1.1.4' },
                { name: 'rlang', version: '1.0.0' },
                { name: 'pkg', version: '1.1.0' },
            ],
        });
        expect(versions(prism)).toEqual(['cli 3.6.3', 'pkg 1.1.0', 'rlang 1.0.0', 'rlang 1.1.4']);
        const { packages, platforms } = prism.state.registries.eco.editions.dev;
        expect(packages.find(row => row.name === 'cli').pins).toEqual([{ r_version: '4.4', hash: 'cli-pin' }]);
        expect(platforms).toEqual([1, 2]);
        expect(result.stdout).toContain('Updated edition eco/dev: pkg 1.0.0 → 1.1.0');
        expect(result.stdout).not.toMatch(/::(warning|error|notice)::/);
        expect(result.stderr).toBe('');
        expect(result.outputs).toEqual({ 'edition-written': 'true' });
        expect(result.status).toBe(0);
    });

    it('sends the token on the write and on no read', async () => {
        const reads = (await update()).requests.filter(request => !isWrite(request));

        expect(reads.length).toBeGreaterThan(0);
        expect(reads.map(request => request.authorization)).toEqual(reads.map(() => undefined));
    });

    it('reads a membership of more than one page, and sends all of it back', async () => {
        const others = Array.from({ length: 2300 }, (_, i) => member(`other${i}`, '1.0.0', { archived: i % 10 === 0 }));
        const prism = model({ members: [...others, member('pkg', '1.0.0')] });
        const result = await update({ prism });

        const pages = result.requests.filter(request => request.url.startsWith(MEMBERSHIP)).map(request => request.url);
        const expected = [1, 2, 3].map(page => `${MEMBERSHIP}?page_num=${page}&page_size=1000`);
        expect(pages).toEqual([...expected, ...expected]);
        expect(sent(result).packages).toHaveLength(2070 + 1);
        expect(versions(prism)).toHaveLength(2070 + 1);
        expect(result.status).toBe(0);
    });

    it('asks for no page past a full last one', async () => {
        const others = Array.from({ length: 999 }, (_, i) => member(`other${i}`, '1.0.0'));
        const result = await update({ prism: model({ members: [...others, member('pkg', '1.0.0')] }), env: { PACKAGE_VERSION: '1.0.0' } });

        expect(result.requests.map(request => request.url)).toEqual([EDITION, `${MEMBERSHIP}?page_num=1&page_size=1000`]);
        expect(result.status).toBe(0);
    });

    it('replaces the version it is told to, leaving the package\'s other current one', async () => {
        const prism = model({
            members: [member('pkg', '1.0.0'), member('pkg', '2.0.0')],
            archives: { 'pkg 1.0.1': [SOURCE] },
        });
        const result = await update({ prism, env: { PACKAGE_VERSION: '1.0.1', REPLACES: '1.0.0' } });

        expect(versions(prism)).toEqual(['pkg 1.0.1', 'pkg 2.0.0']);
        expect(result.status).toBe(0);
    });

    describe('when the version links to other packages', () => {
        const linked = (...binaries) => model({ archives: { 'pkg 1.1.0': [SOURCE, ...binaries] } });

        it('pins the new version, and it alone, for each R version of the edition\'s platforms', async () => {
            const prism = linked(binary('a', '4.4', [1], 'aaa'), binary('b', '4.5', [2], 'bbb'), binary('c', '4.6', [], 'ccc'));
            const result = await update({ prism });

            expect(sent(result).packages).toEqual([
                { name: 'cli', version: '3.6.3' },
                { name: 'rlang', version: '1.1.4' },
                { name: 'pkg', version: '1.1.0', linked_to_hash: [{ r_version: '4.4', hash: 'aaa' }, { r_version: '4.5', hash: 'bbb' }] },
            ]);
            expect(result.status).toBe(0);
        });

        it('refuses two hashes for one R version, naming the binaries', async () => {
            const prism = linked(binary('a', '4.5', [2], 'aaa'), binary('b', '4.5', [3], 'bbb', MACOS));
            expectNothingWritten(
                await update({ prism }),
                'The binaries of pkg 1.1.0 were built against different versions of the packages it links to, and an edition can pin only one linked_to_hash per R version. R 4.5: aaa (ubuntu 22.04 x86_64), bbb (macos arm64)'
            );
        });

        it('shows why PRISM refuses a pin, having written nothing', async () => {
            const refusal = 'lth_missing_deps: package pkg 1.1.0 has LinkingTo deps not in this edition: Rcpp';
            const prism = linked(binary('a', '4.4', [1], 'aaa'));
            const result = await update({ respond: onWrites(prism, writeError(400, 'bad_request', refusal)) });

            expect(writes(result)).toHaveLength(1);
            expect(result.stdout).toContain(`::error::PRISM did not accept the update of edition eco/dev: HTTP 400 bad_request - ${refusal}. Nothing was written.`);
            expect(result.outputs).toEqual({ 'edition-written': 'false' });
            expect(result.status).toBe(1);
        });
    });

    describe('when the version is current already', () => {
        const members = [member('cli', '3.6.3'), member('pkg', '1.1.0'), member('pkg', '1.0.0', { archived: true })];

        it.each(['', '1.0.0'])('writes nothing and succeeds, with replaces %j', async replaces => {
            const result = await update({ prism: model({ members }), env: { REPLACES: replaces } });

            expect(writes(result)).toEqual([]);
            expect(result.stdout).toContain('::notice::Edition eco/dev already holds pkg 1.1.0; nothing was written');
            expect(result.outputs).toEqual({ 'edition-written': 'false' });
            expect(result.status).toBe(0);
        });
    });

    describe('refuses, writing nothing,', () => {
        it.each([
            ['an edition PRISM does not have', { registries: { eco: { type: 'repository', editions: {} } } }, {},
                'PRISM has no edition eco/dev, and this action does not create one. PRISM answered: HTTP 404 edition not found: edition eco/dev not found'],
            ['an immutable edition', { mutable: false }, {},
                'Edition eco/dev is immutable, so the versions in it cannot change'],
            ['a package the edition does not hold', { members: [member('cli', '3.6.3')] }, {},
                'Edition eco/dev cannot be updated: it holds no current version of pkg, and this action cannot add a package to an edition'],
            ['an edition that holds nothing', { members: [] }, {},
                'Edition eco/dev cannot be updated: it holds no current version of pkg'],
            ['two current versions with none named', { members: [member('pkg', '1.0.0'), member('pkg', '2.0.0')] }, {},
                'Edition eco/dev cannot be updated: it holds more than one current version of pkg (2.0.0, 1.0.0)'],
            ['an older version', {}, { PACKAGE_VERSION: '0.9.0' },
                'Edition eco/dev cannot be updated: pkg 0.9.0 is older than 1.0.0, the version it would replace'],
            ['a version PRISM does not hold', {}, { PACKAGE_VERSION: '1.2.0' },
                'Could not read what PRISM holds of pkg 1.2.0: HTTP 404 package version not found: pkg 1.2.0 not found'],
        ])('%s', async (_, options, env, message) => {
            expectNothingWritten(await update({ prism: model(options), env }), message);
        });

        it.each([
            ['the edition', EDITION, 'Could not read edition eco/dev: HTTP 400 no: nope'],
            ['its membership', `${MEMBERSHIP}?page_num=1&page_size=1000`, 'Could not read what edition eco/dev holds: HTTP 400 no: nope'],
            ['its platforms', `${EDITION}/platforms`, 'Could not read the platforms of edition eco/dev: HTTP 400 no: nope'],
        ])('%s it could not read', async (_, url, message) => {
            const prism = model();
            const respond = request => (request.url === url && !isWrite(request) ? readError(400, 'no', 'nope') : prism.respond(request));
            expectNothingWritten(await update({ respond }), message);
        });

        it.each([
            ['the edition', EDITION, '{"data":{}}', "PRISM's answer for edition eco/dev does not say whether it is mutable. Check prism_api_url"],
            ['its membership', `${MEMBERSHIP}?page_num=1&page_size=1000`, '<html>', "PRISM's list of what edition eco/dev holds could not be read"],
            ['which versions are archived', `${MEMBERSHIP}?page_num=1&page_size=1000`,
                '{"data":{"packages":[{"name":"pkg","versions":[{"number":"1.0.0"}]}]},"metadata":{"total_items":1}}',
                "PRISM's list of what edition eco/dev holds could not be read"],
            ['its platforms', `${EDITION}/platforms`, '{"data":{}}', "PRISM's list of the platforms of edition eco/dev could not be read"],
        ])('an answer that does not say %s', async (_, url, body, message) => {
            const prism = model();
            const respond = request => (request.url === url && !isWrite(request) ? { status: 200, body } : prism.respond(request));
            expectNothingWritten(await update({ respond }), message);
        });
    });

    it.each([
        ['REGISTRY', '../eco', 'registry must be a PRISM name (got "../eco")'],
        ['REGISTRY', 'e..co', 'registry must be a PRISM name (got "e..co")'],
        ['REGISTRY', '', 'registry must be a PRISM name (got "")'],
        ['EDITION', '-dev', 'edition must be a PRISM name (got "-dev")'],
        ['EDITION', 'dev?force=true', 'edition must be a PRISM name (got "dev?force=true")'],
        ['EDITION', 'd'.repeat(129), `edition must be a PRISM name (got "${'d'.repeat(129)}")`],
        ['PACKAGE_NAME', 'pkg/x', 'package_name must be an R package name (got "pkg/x")'],
        ['PACKAGE_VERSION', 'latest', 'package_version must be an R package version (got "latest")'],
        ['REPLACES', 'old', 'replaces must be an R package version (got "old")'],
        ['RETRY_COUNT', '0', 'retry_count must be a positive integer (got "0")'],
    ])('refuses %s=%j before any request', async (name, value, message) => {
        const result = await update({ env: { [name]: value } });

        expect(result.requests).toEqual([]);
        expect(result.stdout).toContain(`::error::${message}`);
        expect(result.outputs).toEqual({ 'edition-written': 'false' });
        expect(result.status).toBe(1);
    });

    it('accepts the longest name PRISM allows', async () => {
        const result = await update({ env: { EDITION: 'd'.repeat(128) } });
        expect(result.requests).toHaveLength(1);
    });

    describe('when the answer to the update is lost', () => {
        it('finds it applied on the next attempt, and says it cannot tell who applied it', async () => {
            const prism = model();
            const result = await update({ respond: onWrites(prism, lostAfterWriting(prism)) });

            expect(writes(result)).toHaveLength(1);
            expect(result.sleeps).toEqual(['2']);
            expect(result.stdout).toContain("::notice::Edition eco/dev now holds pkg 1.1.0; the answer to this run's update was lost");
            expect(result.outputs).toEqual({ 'edition-written': 'unknown' });
            expect(result.status).toBe(0);
        });

        it('sends it again, from a fresh reading, when it was not applied', async () => {
            const prism = model();
            const result = await update({
                respond: onWrites(prism, () => {
                    prism.state.registries.eco.editions.dev.packages.push(member('zip', '2.0.0'));
                    prism.state.archives['zip 2.0.0'] = [SOURCE];
                    return { drop: true };
                }),
            });

            expect(writes(result)).toHaveLength(2);
            expect(versions(prism)).toEqual(['cli 3.6.3', 'pkg 1.1.0', 'rlang 1.1.4', 'zip 2.0.0']);
            expect(result.outputs).toEqual({ 'edition-written': 'true' });
            expect(result.status).toBe(0);
        });

        it('still says it may have made the change when a later attempt is refused', async () => {
            const prism = model();
            const result = await update({ respond: onWrites(prism, { status: 502 }, writeError(403, 'forbidden', 'no grant')) });

            expect(writes(result)).toHaveLength(2);
            expect(result.stdout).toContain('::error::This run sent an update of edition eco/dev (1.0.0 → 1.1.0) and may have made the change: PRISM did not accept the update of edition eco/dev: HTTP 403 forbidden - no grant.');
            expect(result.outputs).toEqual({ 'edition-written': 'unknown' });
            expect(result.status).toBe(1);
        });

        it('fails when what it finds applied is not what it sent', async () => {
            const prism = model();
            const result = await update({
                respond: onWrites(prism, request => {
                    prism.respond(request);
                    prism.state.registries.eco.editions.dev.packages.find(row => row.name === 'cli').version = '3.6.4';
                    return { drop: true };
                }),
            });

            expect(result.stdout).toContain('::error::This run sent an update of edition eco/dev (1.0.0 → 1.1.0) and may have made the change: cli 3.6.3 is not current; cli 3.6.4 is current, which this run did not send.');
            expect(result.outputs).toEqual({ 'edition-written': 'unknown' });
            expect(result.status).toBe(1);
        });

        it('gives up after retry_count attempts', async () => {
            const busy = { status: 503, body: 'busy' };
            const result = await update({ respond: onWrites(model(), busy, busy, busy) });

            expect(writes(result)).toHaveLength(3);
            expect(result.sleeps).toEqual(['2', '4']);
            expect(result.stdout).toContain('::error::This run sent an update of edition eco/dev (1.0.0 → 1.1.0) and may have made the change: PRISM did not confirm the update of edition eco/dev: HTTP 503 busy; gave up after attempt 3 of 3.');
            expect(result.outputs).toEqual({ 'edition-written': 'unknown' });
            expect(result.status).toBe(1);
        });
    });

    it('takes 429 as a refusal to be tried again: nothing was written', async () => {
        const slow = { status: 429, body: 'slow down' };
        const result = await update({ respond: onWrites(model(), slow, slow), env: { RETRY_COUNT: '2' } });

        expect(writes(result)).toHaveLength(2);
        expect(result.stdout).toContain('::error::PRISM did not confirm the update of edition eco/dev: HTTP 429 slow down; gave up after attempt 2 of 2. Nothing was written.');
        expect(result.outputs).toEqual({ 'edition-written': 'false' });
        expect(result.status).toBe(1);
    });

    it('does not take another 2xx for the update', async () => {
        const result = await update({ respond: onWrites(model(), { status: 202, body: '{}' }) });

        expect(writes(result)).toHaveLength(1);
        expect(result.stdout).toContain('may have made the change: PRISM did not accept the update of edition eco/dev: HTTP 202 {}.');
        expect(result.outputs).toEqual({ 'edition-written': 'unknown' });
        expect(result.status).toBe(1);
    });

    describe('after the update', () => {
        const alter = change => prism => request => {
            const answer = prism.respond(request);
            change(prism.state.registries.eco.editions.dev.packages);
            return answer;
        };
        const drop = (rows, name, version) => rows.splice(rows.findIndex(row => row.name === name && row.version === version), 1);

        it.each([
            ['the new version is not current', alter(rows => { rows.find(row => row.version === '1.1.0').archived = true; }), 'pkg 1.1.0 is not current'],
            ['the replaced version is still current', alter(rows => { rows.find(row => row.version === '1.0.0').archived = false; }),
                'pkg 1.0.0 is current, which this run did not send'],
            ['the replaced version is not even archived', alter(rows => drop(rows, 'pkg', '1.0.0')), 'pkg 1.0.0 is not archived but gone'],
            ['another version is gone', alter(rows => drop(rows, 'cli', '3.6.3')), 'cli 3.6.3 is not current'],
            ['another version was added', alter(rows => rows.push(member('zip', '2.0.0'))), 'zip 2.0.0 is current, which this run did not send'],
        ])('fails, saying it was made, when %s', async (_, altered, problem) => {
            const prism = model();
            const result = await update({ respond: onWrites(prism, altered(prism)) });

            expect(writes(result)).toHaveLength(1);
            expect(result.stdout).toContain(`::error::Edition eco/dev was updated (1.0.0 → 1.1.0), but verification failed: ${problem}.`);
            expect(result.outputs).toEqual({ 'edition-written': 'true' });
            expect(result.status).toBe(1);
        });

        it('fails, saying it was made, when it cannot be read back', async () => {
            const prism = model();
            let written = false;
            const result = await update({
                respond: request => {
                    if (written) return readError(400, 'no', 'nope');
                    written = isWrite(request);
                    return prism.respond(request);
                },
            });

            expect(result.stdout).toContain('::error::Edition eco/dev was updated (1.0.0 → 1.1.0), but verification failed: Could not read what edition eco/dev holds: HTTP 400 no: nope.');
            expect(result.outputs).toEqual({ 'edition-written': 'true' });
            expect(result.status).toBe(1);
        });
    });

    describe('when the pages do not add up to the total', () => {
        const off = (prism, times, change) => {
            let left = times;
            return request => {
                const answer = prism.respond(request);
                if (!request.url.startsWith(MEMBERSHIP) || left <= 0) return answer;
                left -= 1;
                const body = JSON.parse(answer.body);
                change(body);
                return { ...answer, body: JSON.stringify(body) };
            };
        };
        const oneMore = body => { body.metadata.total_items += 1; };
        const oneFewer = body => { body.metadata.total_items -= 1; };
        const empty = body => { body.data.packages = []; };
        const repeated = body => {
            body.data.packages[2] = body.data.packages[0];
        };

        it.each([
            ['a version is missing', oneMore, 2],
            ['there is one too many', oneFewer, 1],
            ['a version comes twice', repeated, 1],
            ['a page is empty', empty, 1],
        ])('reads them again when %s', async (_, change, times) => {
            const prism = model();
            const result = await update({ respond: off(prism, times, change) });

            expect(result.sleeps).toEqual(['2']);
            expect(result.stdout).toContain('::warning::The pages listing what edition eco/dev holds do not add up to the total PRISM reports; starting again in 2s (attempt 1 of 3)');
            expect(versions(prism)).toEqual(['cli 3.6.3', 'pkg 1.1.0', 'rlang 1.1.4']);
            expect(result.status).toBe(0);
        });

        it('fails after retry_count attempts, writing nothing', async () => {
            const result = await update({ respond: off(model(), Infinity, repeated) });

            expect(result.sleeps).toEqual(['2', '4']);
            expectNothingWritten(result, 'The pages listing what edition eco/dev holds do not add up to the total PRISM reports; gave up after attempt 3 of 3');
        });

        it('counts them and lost answers against one retry_count', async () => {
            const prism = model();
            const paged = off(prism, 1, repeated);
            const respond = onWrites({ respond: paged }, { status: 503 }, { status: 503 });
            const result = await update({ respond });

            expect(writes(result)).toHaveLength(2);
            expect(result.sleeps).toEqual(['2', '4']);
            expect(result.stdout).toContain('gave up after attempt 3 of 3');
            expect(result.status).toBe(1);
        });
    });

    it('retries a read by itself', async () => {
        const prism = model();
        const pending = [{ status: 502 }, { drop: true }];
        const result = await update({ respond: request => pending.shift() || prism.respond(request) });

        expect(result.sleeps).toEqual(['2', '4']);
        expect(writes(result)).toHaveLength(1);
        expect(result.outputs).toEqual({ 'edition-written': 'true' });
        expect(result.status).toBe(0);
    });

    it('does not follow a redirect on the update', async () => {
        const result = await update({
            respond: onWrites(model(), (request, { elsewhere }) => ({ status: 307, headers: { Location: `${elsewhere}/x` } })),
        });

        expect(writes(result)).toHaveLength(1);
        expect(result.elsewhereRequests).toEqual([]);
        expect(result.stdout).toContain('PRISM answered with a redirect (HTTP 307), which is not followed');
        expect(result.status).toBe(1);
    });

    it('escapes what it finds in the edition after the update', async () => {
        const prism = model();
        const result = await update({
            respond: onWrites(prism, request => {
                const answer = prism.respond(request);
                prism.state.registries.eco.editions.dev.packages.push(member('zip', '2\n::notice::injected 100%'));
                return answer;
            }),
        });

        expect(result.stdout).toContain('zip 2%0A::notice::injected 100%25 is current');
        expect(result.stdout).not.toMatch(/^::notice::/m);
        expect(result.status).toBe(1);
    });

    it('escapes the version it replaces', async () => {
        const prism = model({ members: [member('pkg', '1.0.0\n::notice::injected 100%')] });
        const result = await update({ respond: onWrites(prism, writeError(400, 'bad_request', 'no')) });
        const failed = await update({ respond: onWrites(prism, { status: 202 }) });

        expect(result.stdout).toContain('Updating pkg (1.0.0%0A::notice::injected 100%25 → 1.1.0)');
        expect(failed.stdout).toContain('sent an update of edition eco/dev (1.0.0%0A::notice::injected 100%25 → 1.1.0)');
        expect(result.stdout + failed.stdout).not.toMatch(/^::notice::/m);
    });

    it('escapes what PRISM says of the edition', async () => {
        const prism = model({ members: [member('pkg', '1.0.0\n::notice::injected 100%'), member('pkg', '2.0.0')] });
        const result = await update({ prism });

        expect(result.stdout).toContain('1.0.0%0A::notice::injected 100%25');
        expect(result.stdout).not.toMatch(/^::notice::/m);
        expect(result.status).toBe(1);
    });
});
