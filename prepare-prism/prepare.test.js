import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { annotation } from './prepare.js';
import { tarGz, zip } from './archive-fixtures.js';
import { runAgainstStub, hasTools } from '../upload-prism/stub-prism.js';

const SCRIPT = path.join(import.meta.dirname, 'prepare.js');
const UPLOAD_SCRIPT = path.join(import.meta.dirname, '..', 'upload-prism', 'upload.sh');

// Rewriting a binary runs tar, unzip and zip, which differ between systems.
// Those tests assert what the tools on the Linux runners do.
const onLinux = process.platform === 'linux';
const canUpload = onLinux && hasTools('bash', 'curl', 'jq', 'sha256sum', 'find');

const SOURCE = 'pkg_1.0.0.tar.gz';
const DOCS = 'pkg_1.0.0_docs.tar.gz';
const LINUX = 'pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz';
const MACOS = 'pkg_1.0.0_macos_arm64_4.4.tgz';
const WINDOWS = 'pkg_1.0.0_windows_x64_4.4.zip';

const PACKAGE = [{ name: 'pkg/', type: 'dir' }, { name: 'pkg/DESCRIPTION', data: 'Package: pkg\nVersion: 1.0.0\n' }];
const binary = (osName, codename, arch, extra = {}) => ({
    package: 'pkg',
    version: '1.0.0',
    type: 'binary',
    os: osName,
    os_codename: codename,
    arch,
    r_version: '4.4',
    linked_to: {},
    ...extra,
});

// Each asset as its producer left it: the bytes and the manifest entry, to
// which stage() adds the digest of those bytes.
const ASSETS = {
    [SOURCE]: { bytes: Buffer.from('the source tarball'), entry: { package: 'pkg', version: '1.0.0', type: 'source', needs_compilation: false } },
    [DOCS]: { bytes: Buffer.from('the docs tarball'), entry: { package: 'pkg', version: '1.0.0', type: 'docs' } },
    [LINUX]: { bytes: tarGz(PACKAGE), entry: binary('linux', 'ubuntu22', 'x64', { no_sys_deps: true }) },
    [MACOS]: { bytes: tarGz(PACKAGE), entry: binary('macos', 'macos', 'arm64') },
    [WINDOWS]: { bytes: zip(PACKAGE), entry: binary('windows', 'windows', 'x64') },
};
const BINARIES = [LINUX, MACOS, WINDOWS];

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

let root;
let assets;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-test-'));
    assets = path.join(root, 'assets');
    fs.mkdirSync(assets);
});
afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

const inAssets = name => path.join(assets, name);
const readJson = name => JSON.parse(fs.readFileSync(inAssets(name), 'utf8'));
const editManifest = change => {
    const manifest = readJson('manifest.json');
    change(manifest);
    fs.writeFileSync(inAssets('manifest.json'), JSON.stringify(manifest));
};

// Writes the named assets and a manifest.json describing them, and returns
// that manifest.
function stage(names, { digests = true, assetSet = ASSETS } = {}) {
    const manifest = {};
    for (const name of names) {
        const { bytes, entry } = assetSet[name];
        fs.writeFileSync(inAssets(name), bytes);
        manifest[name] = digests ? { ...entry, sha256: sha256(bytes) } : entry;
    }
    fs.writeFileSync(inAssets('manifest.json'), JSON.stringify(manifest, null, 2));
    return manifest;
}

function runPrepare({ skip = '', requireDigests = 'false', assetsDir = assets, script = SCRIPT, argv = [] } = {}) {
    const outputFile = path.join(root, 'github-output');
    fs.writeFileSync(outputFile, '');
    const result = spawnSync(process.execPath, [script, ...argv], {
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH,
            TMPDIR: root,
            ASSETS_DIR: assetsDir,
            SKIP_RULES: skip,
            REQUIRE_DIGESTS: requireDigests,
            GITHUB_OUTPUT: outputFile,
        },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: fs.readFileSync(outputFile, 'utf8') };
}

// Every entry of the assets directory with what it is, so two snapshots are
// equal only if nothing was added, removed, replaced or rewritten.
function snapshot() {
    return Object.fromEntries(fs.readdirSync(assets).sort().map(name => {
        const stat = fs.lstatSync(inAssets(name));
        return [name, stat.isFile() ? `${stat.nlink} ${sha256(fs.readFileSync(inAssets(name)))}` : `mode ${stat.mode}`];
    }));
}

function uploadPrepared(preparedDir, env = {}) {
    return runAgainstStub({
        argv: ['bash', UPLOAD_SCRIPT],
        env: {
            UPLOAD_DIR: preparedDir,
            PRISM_API_URL: '{API}',
            AUTH_TOKEN: 'secret-token',
            RETRY_COUNT: '1',
            PACKAGE_NAME: 'pkg',
            NO_SYS_DEPS: 'false',
            FORCE: 'false',
            GITHUB_REPOSITORY: 'A2-ai/pkg',
            ...env,
        },
    });
}

describe('prepare.js with source and docs assets', () => {
    it('records them unchanged, with the digest their producer recorded', () => {
        const manifest = stage([SOURCE, DOCS]);
        const manifestBytes = fs.readFileSync(inAssets('manifest.json'));
        const result = runPrepare();

        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(readJson('prepared-inventory.json')).toEqual({
            files: {
                [SOURCE]: { entry: manifest[SOURCE], sha256: manifest[SOURCE].sha256, transformed: false },
                [DOCS]: { entry: manifest[DOCS], sha256: manifest[DOCS].sha256, transformed: false },
            },
            skipped: {},
        });
        expect(fs.readdirSync(assets).sort()).toEqual([SOURCE, DOCS, 'manifest.json', 'prepared-inventory.json'].sort());
        expect(fs.readFileSync(inAssets(SOURCE)).equals(ASSETS[SOURCE].bytes)).toBe(true);
        expect(fs.readFileSync(inAssets(DOCS)).equals(ASSETS[DOCS].bytes)).toBe(true);
        expect(fs.readFileSync(inAssets('manifest.json')).equals(manifestBytes)).toBe(true);
    });

    it('outputs the real path of the prepared directory', () => {
        stage([SOURCE]);
        fs.symlinkSync(assets, path.join(root, 'link'));
        const result = runPrepare({ assetsDir: path.join(root, 'link') });

        expect(result.status).toBe(0);
        expect(result.output).toBe(`prepared_dir=${fs.realpathSync(assets)}\n`);
    });

    it('accepts entries without a digest unless digests are required, and adds none to the entry', () => {
        const manifest = stage([SOURCE, DOCS], { digests: false });
        const result = runPrepare();

        expect(result.status).toBe(0);
        const { files } = readJson('prepared-inventory.json');
        expect(files[SOURCE]).toEqual({ entry: manifest[SOURCE], sha256: sha256(ASSETS[SOURCE].bytes), transformed: false });
        expect(Object.keys(files[SOURCE].entry)).toEqual(Object.keys(ASSETS[SOURCE].entry));
        expect(Object.keys(files[DOCS].entry)).toEqual(Object.keys(ASSETS[DOCS].entry));
    });

    it('still compares a digest that is recorded when digests are not required', () => {
        stage([SOURCE, DOCS], { digests: false });
        editManifest(manifest => { manifest[DOCS].sha256 = sha256('other bytes'); });
        const result = runPrepare();

        expect(result.stdout).toContain(`::error::"${DOCS}": sha256 differs from the one manifest.json records`);
        expect(result.status).toBe(1);
    });

    it('keeps an asset named like an object property', () => {
        const assetSet = { __proto__: null, ['__proto__']: ASSETS[SOURCE], [DOCS]: ASSETS[DOCS] };
        fs.writeFileSync(inAssets('__proto__'), ASSETS[SOURCE].bytes);
        fs.writeFileSync(inAssets(DOCS), ASSETS[DOCS].bytes);
        fs.writeFileSync(inAssets('manifest.json'),
            `{"__proto__": ${JSON.stringify(assetSet['__proto__'].entry)}, "${DOCS}": ${JSON.stringify(ASSETS[DOCS].entry)}}`);
        const result = runPrepare();

        expect(result.status).toBe(0);
        const { files } = readJson('prepared-inventory.json');
        expect(Object.keys(files).sort()).toEqual([DOCS, '__proto__'].sort());
        expect(files['__proto__'].sha256).toBe(sha256(ASSETS[SOURCE].bytes));
    });
});

describe('prepare.js refuses, leaving the directory as it found it,', () => {
    const outside = () => path.join(root, 'outside');

    function expectRefusedUntouched(arrange, message, options) {
        arrange();
        const before = snapshot();
        const result = runPrepare(options);

        expect(result.stdout).toContain(`::error::${message}`);
        expect(result.status).toBe(1);
        expect(result.output).toBe('');
        expect(snapshot()).toEqual(before);
    }

    beforeEach(() => {
        stage([SOURCE, DOCS, LINUX]);
    });

    it.each([
        ['an asset changed after the manifest was written', () => fs.writeFileSync(inAssets(SOURCE), 'replaced on the Release'),
            `"${SOURCE}": sha256 differs from the one manifest.json records`],
        ['a binary changed after the manifest was written', () => fs.appendFileSync(inAssets(LINUX), 'x'),
            `"${LINUX}": sha256 differs from the one manifest.json records`],
        ['a manifest entry whose digest changed', () => editManifest(manifest => { manifest[SOURCE].sha256 = sha256('another build'); }),
            `"${SOURCE}": sha256 differs from the one manifest.json records`],
        ['a recorded digest that is not a string', () => editManifest(manifest => { manifest[LINUX].sha256 = 7; }),
            `manifest.json: ${LINUX}: "sha256" must be 64 lowercase hex characters`],
        ['a missing asset', () => fs.rmSync(inAssets(DOCS)),
            `"${DOCS}": in manifest.json but missing from assets_dir`],
        ['a file the manifest does not name', () => fs.writeFileSync(inAssets('extra.tar.gz'), 'x'),
            '"extra.tar.gz": in assets_dir but not in manifest.json'],
        ['a file the manifest does not name, named like an object property', () => fs.writeFileSync(inAssets('toString'), 'x'),
            '"toString": in assets_dir but not in manifest.json'],
        ['a hidden file the manifest does not name', () => fs.writeFileSync(inAssets('.hidden'), 'x'),
            '".hidden": in assets_dir but not in manifest.json'],
        ['a subdirectory', () => fs.mkdirSync(inAssets('nested')),
            '"nested": in assets_dir but not in manifest.json'],
        ['a prepared-inventory.json that is already there', () => fs.writeFileSync(inAssets('prepared-inventory.json'), '{"files":{},"skipped":{}}'),
            '"prepared-inventory.json": in assets_dir but not in manifest.json'],
        ['a symlink in place of an asset', () => {
            fs.renameSync(inAssets(SOURCE), outside());
            fs.symlinkSync(outside(), inAssets(SOURCE));
        }, `"${SOURCE}": must be a regular file with no other link`],
        ['an asset with a second hard link', () => fs.linkSync(inAssets(SOURCE), outside()),
            `"${SOURCE}": must be a regular file with no other link`],
        ['a directory in place of an asset', () => {
            fs.rmSync(inAssets(SOURCE));
            fs.mkdirSync(inAssets(SOURCE));
        }, `"${SOURCE}": must be a regular file with no other link`],
        ['a missing manifest.json', () => fs.rmSync(inAssets('manifest.json')),
            'assets_dir does not directly hold manifest.json'],
        ['a symlinked manifest.json', () => {
            fs.renameSync(inAssets('manifest.json'), outside());
            fs.symlinkSync(outside(), inAssets('manifest.json'));
        }, 'manifest.json must be a regular file with no other link'],
        ['a manifest.json with a second hard link', () => fs.linkSync(inAssets('manifest.json'), outside()),
            'manifest.json must be a regular file with no other link'],
        ['a manifest.json that is not JSON', () => fs.writeFileSync(inAssets('manifest.json'), '{not json'),
            'manifest.json is not valid JSON'],
        ['a manifest.json that is not an object', () => fs.writeFileSync(inAssets('manifest.json'), '[]'),
            'manifest.json: manifest must be a JSON object keyed by artifact filename'],
        ['a manifest entry the validator refuses', () => editManifest(manifest => { manifest[SOURCE].package = '../other'; }),
            `manifest.json: ${SOURCE}: "package" must be an R package name`],
        ['a manifest key that is not a bare file name', () => editManifest(manifest => { manifest['../escape.tar.gz'] = manifest[SOURCE]; }),
            'manifest.json: "../escape.tar.gz": key must be a bare file name'],
    ])('%s', (_, arrange, message) => {
        expectRefusedUntouched(arrange, message);
    });

    // The whole directory is checked before any skip rule is read, so a binary
    // that would be skipped still has to be there and unchanged.
    it.each([
        ['is missing', () => fs.rmSync(inAssets(LINUX)), `"${LINUX}": in manifest.json but missing from assets_dir`],
        ['was changed after the manifest was written', () => fs.appendFileSync(inAssets(LINUX), 'x'),
            `"${LINUX}": sha256 differs from the one manifest.json records`],
    ])('a binary that a skip rule matches and that %s', (_, arrange, message) => {
        expectRefusedUntouched(arrange, message, { skip: 'linux' });
    });

    it('every difference at once', () => {
        expectRefusedUntouched(() => {
            fs.rmSync(inAssets(DOCS));
            fs.writeFileSync(inAssets('extra.tar.gz'), 'x');
            fs.writeFileSync(inAssets(SOURCE), 'replaced on the Release');
        }, `"${DOCS}": in manifest.json but missing from assets_dir`);
        const { stdout } = runPrepare();
        expect(stdout).toContain('::error::"extra.tar.gz": in assets_dir but not in manifest.json');
        expect(stdout).toContain(`::error::"${SOURCE}": sha256 differs from the one manifest.json records`);
    });

    it('an entry without a digest when digests are required', () => {
        expectRefusedUntouched(
            () => editManifest(manifest => { delete manifest[LINUX].sha256; }),
            `"${LINUX}": its manifest.json entry records no sha256`,
            { requireDigests: 'true' },
        );
    });

    it.each(['', 'True', 'yes', '1'])('require_digests given as %j', value => {
        expectRefusedUntouched(() => {}, `require_digests must be "true" or "false" (got ${JSON.stringify(value)})`, { requireDigests: value });
    });

    it('an empty assets_dir', () => {
        expectRefusedUntouched(() => {}, 'assets_dir is empty', { assetsDir: '' });
    });

    it.each([
        ['does not exist', () => path.join(root, 'missing')],
        ['is a file', () => inAssets(SOURCE)],
    ])('an assets_dir that %s', (_, assetsDir) => {
        expectRefusedUntouched(() => {}, `assets_dir is not a directory: ${assetsDir()}`, { assetsDir: assetsDir() });
    });
});

describe('prepare.js given a skip rule that matches no binary', () => {
    it('refuses, naming every such rule, before any file changes', () => {
        stage([SOURCE, DOCS, LINUX]);
        const before = snapshot();
        const result = runPrepare({ skip: 'linux, windows, ubuntu22+arm64' });

        expect(result.stdout).toContain('::error::skip rule "windows" matches no binary in the manifest');
        expect(result.stdout).toContain('::error::skip rule "ubuntu22+arm64" matches no binary in the manifest');
        expect(result.stdout).not.toContain('skip rule "linux"');
        expect(result.status).toBe(1);
        expect(result.output).toBe('');
        expect(snapshot()).toEqual(before);
    });

    it('reports a changed asset before it reports the rule', () => {
        stage([SOURCE, LINUX]);
        fs.appendFileSync(inAssets(LINUX), 'x');
        const result = runPrepare({ skip: 'windows' });

        expect(result.stdout).toContain('sha256 differs from the one manifest.json records');
        expect(result.stdout).not.toContain('matches no binary');
        expect(result.status).toBe(1);
    });
});

describe.skipIf(!onLinux)('prepare.js with binaries', () => {
    const ALL = [SOURCE, DOCS, LINUX, MACOS, WINDOWS];

    it('lists each rewritten binary with its new digest and transformed: true', () => {
        const manifest = stage(ALL);
        const result = runPrepare();

        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        const inventory = readJson('prepared-inventory.json');
        expect(Object.keys(inventory.files).sort()).toEqual([...ALL].sort());
        expect(inventory.skipped).toEqual({});
        for (const name of BINARIES) {
            const prepared = sha256(fs.readFileSync(inAssets(name)));
            expect(inventory.files[name]).toEqual({ entry: manifest[name], sha256: prepared, transformed: true });
            expect(prepared).not.toBe(manifest[name].sha256);
        }
        for (const name of [SOURCE, DOCS]) {
            expect(inventory.files[name]).toEqual({ entry: manifest[name], sha256: manifest[name].sha256, transformed: false });
        }
    });

    it('copies each entry as the manifest has it, leaving out what the producer left out', () => {
        stage(ALL, { digests: false });
        expect(runPrepare().status).toBe(0);

        const { files } = readJson('prepared-inventory.json');
        for (const name of ALL) {
            expect(files[name].entry).toEqual(ASSETS[name].entry);
            expect(Object.keys(files[name].entry)).toEqual(Object.keys(ASSETS[name].entry));
        }
        expect(files[MACOS].entry).not.toHaveProperty('no_sys_deps');
        expect(files[MACOS].entry).not.toHaveProperty('sha256');
        expect(files[LINUX].entry.no_sys_deps).toBe(true);
    });

    it('records a skipped binary under skipped, with its rule, and removes its file', () => {
        stage(ALL);
        const result = runPrepare({ skip: 'Windows + 4.4, macos' });

        expect(result.status).toBe(0);
        const inventory = readJson('prepared-inventory.json');
        expect(inventory.skipped).toEqual({ [WINDOWS]: { rule: 'windows+4.4' }, [MACOS]: { rule: 'macos' } });
        expect(Object.keys(inventory.files).sort()).toEqual([SOURCE, DOCS, LINUX].sort());
        expect(fs.readdirSync(assets).sort()).toEqual([SOURCE, DOCS, LINUX, 'manifest.json', 'prepared-inventory.json'].sort());
    });

    it('skips by arch and leaves the skipped binary out of the inventory', () => {
        stage(ALL);
        const result = runPrepare({ skip: 'arm64' });

        expect(result.status).toBe(0);
        const inventory = readJson('prepared-inventory.json');
        expect(inventory.skipped).toEqual({ [MACOS]: { rule: 'arm64' } });
        expect(inventory.files).not.toHaveProperty(MACOS);
        expect(fs.existsSync(inAssets(MACOS))).toBe(false);
    });

    it('accepts overlapping rules, recording the first that matches', () => {
        stage(ALL);
        const result = runPrepare({ skip: 'linux, ubuntu22, x64+linux' });

        expect(result.stdout).not.toContain('matches no binary');
        expect(result.stdout).not.toContain('::warning::');
        expect(result.status).toBe(0);
        expect(readJson('prepared-inventory.json').skipped).toEqual({ [LINUX]: { rule: 'linux' } });
    });

    it('leaves no inventory when a binary cannot be prepared', () => {
        const hostile = tarGz([...PACKAGE, { name: 'pkg/link', type: 'symlink', target: '/etc/passwd' }]);
        stage([SOURCE, LINUX], { assetSet: { ...ASSETS, [LINUX]: { bytes: hostile, entry: ASSETS[LINUX].entry } } });
        const result = runPrepare();

        expect(result.stdout).toMatch(/^::error::.*pkg\/link/m);
        expect(result.status).toBe(1);
        expect(result.output).toBe('');
        expect(fs.existsSync(inAssets('prepared-inventory.json'))).toBe(false);
    });
});

describe.skipIf(!canUpload)('upload-prism, given what prepare.js prepared,', () => {
    const preparedBody = name => fs.readFileSync(inAssets(name)).toString('latin1');

    it('uploads every prepared file, routed by its entry', async () => {
        stage([SOURCE, DOCS, LINUX, MACOS, WINDOWS]);
        const prepared = runPrepare({ skip: 'windows', requireDigests: 'true' });
        expect(prepared.status).toBe(0);
        const preparedDir = prepared.output.trim().replace(/^prepared_dir=/, '');

        const result = await uploadPrepared(preparedDir, { NO_SYS_DEPS: 'true' });

        expect(result.requests.map(r => [r.filename, r.url, r.body === preparedBody(r.filename)])).toEqual([
            [SOURCE, '/api/packages', true],
            [LINUX, '/api/packages?no_sys_deps=true', true],
            [MACOS, '/api/packages', true],
            [DOCS, '/api/packages/pkg/versions/1.0.0/docs', true],
        ]);
        expect(result.outputs['uploaded-count']).toBe('4');
        expect(result.status).toBe(0);
    });

    it('refuses the inventory of a run that skipped everything', async () => {
        stage([LINUX, WINDOWS]);
        const prepared = runPrepare({ skip: 'linux, windows' });
        expect(prepared.status).toBe(0);
        expect(readJson('prepared-inventory.json')).toEqual({
            files: {},
            skipped: { [LINUX]: { rule: 'linux' }, [WINDOWS]: { rule: 'windows' } },
        });

        const result = await uploadPrepared(assets);

        expect(result.stdout).toContain('::error::prepared-inventory.json names no file to upload');
        expect(result.requests).toEqual([]);
        expect(result.status).toBe(1);
    });

    it('refuses the directory of a preparation that failed', async () => {
        const hostile = tarGz([...PACKAGE, { name: 'pkg/link', type: 'symlink', target: '/etc/passwd' }]);
        stage([SOURCE, LINUX], { assetSet: { ...ASSETS, [LINUX]: { bytes: hostile, entry: ASSETS[LINUX].entry } } });
        expect(runPrepare().status).toBe(1);

        const result = await uploadPrepared(assets);

        expect(result.stdout).toContain('::error::prepared_dir does not directly hold a readable prepared-inventory.json');
        expect(result.requests).toEqual([]);
        expect(result.status).toBe(1);
    });
});

describe('annotation', () => {
    it('keeps a message on one log line, so no part of it can be read as a command', () => {
        expect(annotation('pkg/a\n::add-mask::x\r100%')).toBe('::error::pkg/a%0A::add-mask::x%0D100%25');
    });
});
