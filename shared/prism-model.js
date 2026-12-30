'use strict';

// Test-only. A small PRISM for upload-prism/stub-prism.js to answer with: the
// reads and edition writes of the unified API that the edition actions use,
// written from api/ROUTES.md and api/server/src at prism f1cc4c7. It shows what
// the actions do, not that PRISM agrees.

const json = (status, body) => ({ status, body: JSON.stringify(body) });
const read = (data, metadata = {}) => json(200, { data, metadata: { links: {}, ...metadata } });
const readError = (status, message, details) => json(status, { data: { message, code: String(status), details }, metadata: { links: {} } });
const writeError = (status, error, message) => json(status, { error, message });
const plainError = (status, message) => ({ status, body: message, headers: { 'Content-Type': 'text/plain' } });

const PLATFORMS = [
    { id: 1, r_version: '4.4', architecture: 'x86_64', build_id: 1, system: 'linux', build: 'jammy' },
    { id: 2, r_version: '4.5', architecture: 'x86_64', build_id: 1, system: 'linux', build: 'jammy' },
    { id: 3, r_version: '4.5', architecture: 'arm64', build_id: 5, system: 'macosx', build: 'big-sur-arm64' },
];

// archives: { 'pkg 1.0.0': [{ hash, kind, r_version, linked_to_hash, fits }] },
// where fits lists the ids of the platforms the binary qualifies for.
// registries: { name: { type, editions: { name: { mutable, platforms, packages } } } },
// where packages is [{ name, version, archived, pins, served, removed }]; served
// maps a platform id to the hash served there, removed to one served before.
function prismModel({ platforms = PLATFORMS, archives = {}, registries = {} } = {}) {
    const state = { platforms, archives, registries };
    const held = (name, version) => state.archives[`${name} ${version}`];
    const platform = id => state.platforms.find(p => p.id === id);

    // The binary PRISM picks: one that carries the pin where there is one, none
    // for a version that needs a pin and has none, else any that fits.
    function pick(pkg, id) {
        const pin = (pkg.pins || []).find(p => p.r_version === platform(id).r_version);
        const fitting = held(pkg.name, pkg.version).filter(a => a.kind === 'binary' && a.fits.includes(id));
        return fitting.find(a => (pin ? a.linked_to_hash === pin.hash : !a.linked_to_hash))?.hash;
    }

    function resolve(pkg, ids) {
        const served = Object.fromEntries(ids.map(id => [id, pick(pkg, id)]).filter(([, hash]) => hash));
        return { ...pkg, archived: false, served };
    }

    function createEdition(registry, name, body, latest) {
        if (registry.editions[name]) {
            return plainError(409, `Edition "${name}" already exists in registry "${registry.name}"`);
        }
        const allowed = ['mutable', 'packages', 'platform_ids', 'all_platforms'];
        const unknown = Object.keys(body).find(key => !allowed.includes(key));
        if (unknown) return writeError(400, 'invalid_body', `unknown field \`${unknown}\``);
        const ids = body.all_platforms ? state.platforms.map(p => p.id) : body.platform_ids || [];
        const packages = body.packages.map(({ linked_to_hash: pins, ...pkg }) => resolve({ ...pkg, pins }, ids));
        registry.editions[name] = { mutable: body.mutable, platforms: ids, packages };
        if (latest) registry.editions.latest = { mutable: true, platforms: ids, packages };
        return json(201, { identifier: name, registry: registry.name, mutable: body.mutable });
    }

    // A version left out is archived; one listed without pins keeps those it has.
    function updateEdition(registry, name, body) {
        const edition = registry.editions[name];
        if (!edition) return writeError(404, 'not_found', `Edition "${name}" does not exist in registry "${registry.name}"`);
        if (!edition.mutable) return writeError(409, 'edition_not_mutable', 'edition is not mutable, use ?force=true to update anyway');
        const unknown = Object.keys(body).find(key => !['mutable', 'packages', 'platform_ids', 'all_platforms'].includes(key));
        if (unknown) return writeError(400, 'invalid_body', `unknown field \`${unknown}\``);
        const missing = body.packages.find(pkg => !held(pkg.name, pkg.version));
        if (missing) return writeError(400, 'bad_request', `Package "${missing.name}" version "${missing.version}" not found in database`);

        const ids = body.all_platforms ? state.platforms.map(p => p.id) : body.platform_ids || edition.platforms;
        const same = (a, b) => a.name === b.name && a.version === b.version;
        const sent = body.packages.map(({ linked_to_hash: pins, ...pkg }) =>
            resolve({ ...pkg, pins: pins || edition.packages.find(row => same(row, pkg))?.pins }, ids));
        const archived = edition.packages.filter(row => !sent.some(pkg => same(row, pkg)))
            .map(row => ({ ...row, archived: true, pins: undefined }));
        registry.editions[name] = { mutable: body.mutable ?? edition.mutable, platforms: ids, packages: [...sent, ...archived] };
        return json(200, { identifier: name, registry: registry.name });
    }

    // Paged by package version, by name and then newest text first. A page past
    // the end repeats the last one, and a total of zero is left out.
    function membership(edition, query) {
        const size = Number(query.get('page_size') || 100);
        if (size > 1000) return readError(400, 'Page size must be at most 1000', 'invalid page size');
        const order = (a, b) => (a < b ? -1 : Number(a > b));
        const rows = [...edition.packages].sort((a, b) =>
            order(a.name.toLowerCase(), b.name.toLowerCase()) || order(b.version, a.version));
        const page = Math.max(Math.min(Number(query.get('page_num') || 1), Math.ceil(rows.length / size)), 1);
        const byName = new Map();
        for (const { name, version, archived } of rows.slice((page - 1) * size, page * size)) {
            if (!byName.has(name)) byName.set(name, { name, versions: [] });
            byName.get(name).versions.push({ number: version, archived: archived === true });
        }
        return read({ packages: [...byName.values()] }, rows.length ? { page_num: page, page_size: size, total_items: rows.length } : {});
    }

    function respond(request) {
        const url = new URL(request.url, 'http://prism');
        const parts = url.pathname.replace(/^\/api\//, '').split('/');
        const [top, name] = parts;

        if (top === 'platforms' && parts.length === 1) return read({ platforms: state.platforms });
        if (top === 'platforms' && parts[2] === 'archives') {
            const found = held(url.searchParams.get('package'), url.searchParams.get('version')) || [];
            const fitting = found.filter(a => a.kind === 'binary' && a.fits.includes(Number(name)));
            return read({ platform_id: Number(name), archives: fitting });
        }
        if (top === 'packages' && parts[4] === 'archives') {
            const found = held(name, parts[3]);
            return found
                ? read({ name, version: parts[3], archives: found })
                : readError(404, 'package version not found', `${name} ${parts[3]} not found`);
        }
        if (top !== 'registries') return readError(404, 'not found', url.pathname);

        const registry = state.registries[name];
        if (!registry) return readError(404, 'registry not found', `registry ${name} not found`);
        registry.name = name;
        if (parts.length === 2) return read({ registry: { identifier: name, registry_type: registry.type } });

        const edition = registry.editions[parts[3]];
        if (request.method === 'POST') {
            return createEdition(registry, parts[3], JSON.parse(request.body), url.searchParams.get('latest') === 'true');
        }
        if (request.method === 'PUT') return updateEdition(registry, parts[3], JSON.parse(request.body));
        if (!edition) return readError(404, 'edition not found', `edition ${name}/${parts[3]} not found`);
        if (parts.length === 4) return read({ identifier: parts[3], mutable: edition.mutable });
        if (parts[4] === 'platforms' && parts.length === 5) {
            return read({ platforms: edition.platforms.map(platform) });
        }
        if (parts[4] === 'packages' && parts.length === 5) return membership(edition, url.searchParams);
        if (parts[4] === 'packages' && parts[8] === 'archives') {
            const pkg = edition.packages.find(p => p.name === parts[5] && p.version === parts[7]);
            if (!pkg) return readError(404, 'package version not found in edition', url.pathname);
            const rows = (hashes, archived) => Object.entries(hashes)
                .map(([id, hash]) => ({ platform: platform(Number(id)), hash, archived }));
            return read({
                archives: [
                    { platform: null, hash: 'source', archived: pkg.archived },
                    ...rows(pkg.served, pkg.archived),
                    ...rows(pkg.removed || {}, true),
                ],
            });
        }
        return readError(404, 'not found', url.pathname);
    }

    return { state, respond };
}

module.exports = { prismModel, PLATFORMS, readError, writeError, plainError };
