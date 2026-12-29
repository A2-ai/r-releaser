import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tarGz } from './prepare-prism/archive-fixtures.js';
import { validateManifest } from './shared/manifest-schema.js';
import platforms from './shared/platforms.json';

// Runs each producer's entry point with stand-ins for R, which write the file
// the real tool would have built, and checks the manifest entry it leaves.

const repo = import.meta.dirname;
const DESCRIPTION = 'Package: pkg\nVersion: 1.0.0\n';
const SOURCE_BYTES = 'a source tarball';
const BINARY_BYTES = 'a binary archive';

const FAKE_R = `#!/bin/sh
case "$1 $2" in
  "CMD build") printf '${SOURCE_BYTES}' > pkg_1.0.0.tar.gz ;;
  "CMD INSTALL") printf '${BINARY_BYTES}' > pkg_1.0.0_R_built.tar.gz ;;
  *) echo "unexpected: R $*" >&2; exit 1 ;;
esac
`;
const FAKE_RSCRIPT = `#!/bin/sh
case "$1" in
  -e) printf '4.4.1' ;;
  *pkgdocs-build.R) mkdir -p "$4/docs" && printf '<html></html>' > "$4/docs/index.html" ;;
  *) echo "unexpected: Rscript $*" >&2; exit 1 ;;
esac
`;

const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// build-bin names the binary after the distro and refuses one it has no
// mapping for, so its test can only run where it would build.
function buildBinRunsHere() {
    if (process.platform !== 'linux') return true;
    try {
        const id = /^ID=(.*)$/m.exec(fs.readFileSync('/etc/os-release', 'utf8'))[1].replace(/"/g, '').toLowerCase();
        return id in platforms.linux_id_map;
    } catch {
        return false;
    }
}

let scratch;
let work;
beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'producer-digests-test-'));
    work = path.join(scratch, 'work');
    fs.mkdirSync(work);
    fs.mkdirSync(path.join(scratch, 'bin'));
    fs.writeFileSync(path.join(scratch, 'bin', 'R'), FAKE_R, { mode: 0o755 });
    fs.writeFileSync(path.join(scratch, 'bin', 'Rscript'), FAKE_RSCRIPT, { mode: 0o755 });
    fs.writeFileSync(path.join(work, 'DESCRIPTION'), DESCRIPTION);
});
afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
});

// Returns the manifest the action wrote in its working directory.
function runProducer(action, inputs) {
    const env = {
        PATH: `${path.join(scratch, 'bin')}${path.delimiter}${process.env.PATH}`,
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_REPOSITORY: 'A2-ai/pkg',
        GITHUB_SHA: 'abc123',
    };
    for (const [name, value] of Object.entries(inputs)) {
        env[`INPUT_${name.toUpperCase()}`] = value;
    }
    const result = spawnSync(process.execPath, [path.join(repo, action, 'index.js')], { cwd: work, encoding: 'utf8', env });
    expect(result.stdout).not.toContain('::error::');
    expect(result.status).toBe(0);
    return JSON.parse(fs.readFileSync(path.join(work, 'manifest.json'), 'utf8'));
}

function expectDigestOfBuiltFile(manifest, name) {
    expect(Object.keys(manifest)).toEqual([name]);
    expect(manifest[name].sha256).toBe(sha256(fs.readFileSync(path.join(work, name))));
    expect(validateManifest(manifest)).toEqual([]);
}

describe('each producer records the sha256 of the file it built', () => {
    it('build-src, whatever the caller metadata claims', () => {
        const manifest = runProducer('build-src', { library: 'lib', metadata: JSON.stringify({ sha256: 'f'.repeat(64) }) });

        expectDigestOfBuiltFile(manifest, 'pkg_1.0.0.tar.gz');
        expect(manifest['pkg_1.0.0.tar.gz'].sha256).toBe(sha256(SOURCE_BYTES));
    });

    it.skipIf(!buildBinRunsHere())('build-bin, for the archive under its final name', () => {
        const source = path.join(scratch, 'pkg_1.0.0.tar.gz');
        fs.writeFileSync(source, tarGz([{ name: 'pkg/', type: 'dir' }, { name: 'pkg/DESCRIPTION', data: DESCRIPTION }]));
        const manifest = runProducer('build-bin', { library: 'lib', src_tarball_path: source });

        const [name] = Object.keys(manifest);
        expect(name).toMatch(/^pkg_1\.0\.0_.+_4\.4\.tar\.gz$/);
        expectDigestOfBuiltFile(manifest, name);
        expect(manifest[name].sha256).toBe(sha256(BINARY_BYTES));
    });

    it('build-docs', () => {
        const manifest = runProducer('build-docs', { library: 'lib', repo_url: 'https://github.com/A2-ai/pkg' });

        expectDigestOfBuiltFile(manifest, 'pkg_1.0.0_docs.tar.gz');
    });
});
