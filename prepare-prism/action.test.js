import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { hasTools, stepEnv } from '../upload-prism/stub-prism.js';

const actionDir = import.meta.dirname;
const action = parse(fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8'));
const prepareStep = action.runs.steps.find(step => step.id === 'prepare');

const SOURCE = 'pkg_1.0.0.tar.gz';

let root;
let assets;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-prism-test-'));
    assets = path.join(root, 'assets');
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, SOURCE), 'the source tarball');
    fs.writeFileSync(path.join(assets, 'manifest.json'), JSON.stringify({
        [SOURCE]: { package: 'pkg', version: '1.0.0', type: 'source', needs_compilation: false },
    }));
});
afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

function runPrepareStep(inputs) {
    const script = path.join(root, 'step.sh');
    const outputFile = path.join(root, 'github-output');
    fs.writeFileSync(script, prepareStep.run);
    fs.writeFileSync(outputFile, '');
    const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', script], {
        encoding: 'utf8',
        env: {
            PATH: process.env.PATH,
            ...stepEnv(prepareStep, { skip: '', require_digests: action.inputs.require_digests.default, ...inputs }),
            GITHUB_ACTION_PATH: actionDir,
            GITHUB_OUTPUT: outputFile,
        },
    });
    return { status: result.status, stdout: result.stdout, output: fs.readFileSync(outputFile, 'utf8') };
}

describe.skipIf(!hasTools('bash', 'node'))('prepare-prism prepare step', () => {
    it('prepares assets_dir and outputs it as prepared_dir', () => {
        const result = runPrepareStep({ assets_dir: assets });

        expect(result.status).toBe(0);
        expect(result.output).toBe(`prepared_dir=${fs.realpathSync(assets)}\n`);
        expect(Object.keys(JSON.parse(fs.readFileSync(path.join(assets, 'prepared-inventory.json'), 'utf8')).files)).toEqual([SOURCE]);
    });

    // A skipped binary is deleted without being opened, so this needs no archive.
    it('passes skip on', () => {
        const windows = 'pkg_1.0.0_windows_x64_4.4.zip';
        fs.writeFileSync(path.join(assets, windows), 'a binary');
        const manifestPath = path.join(assets, 'manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify({
            ...JSON.parse(fs.readFileSync(manifestPath, 'utf8')),
            [windows]: { package: 'pkg', version: '1.0.0', type: 'binary', os: 'windows', os_codename: 'windows', arch: 'x64', r_version: '4.4', linked_to: {} },
        }));
        const result = runPrepareStep({ assets_dir: assets, skip: 'windows' });

        expect(result.status).toBe(0);
        expect(JSON.parse(fs.readFileSync(path.join(assets, 'prepared-inventory.json'), 'utf8')).skipped).toEqual({ [windows]: { rule: 'windows' } });
        expect(fs.existsSync(path.join(assets, windows))).toBe(false);
    });

    it('passes require_digests on', () => {
        const result = runPrepareStep({ assets_dir: assets, require_digests: 'true' });

        expect(result.stdout).toContain(`::error::"${SOURCE}": its manifest.json entry records no sha256`);
        expect(result.status).toBe(1);
    });

    it('fails when assets_dir is not given', () => {
        const result = runPrepareStep({ assets_dir: '' });

        expect(result.stdout).toContain('::error::assets_dir is empty');
        expect(result.status).toBe(1);
    });
});

describe('prepare-prism action', () => {
    it('takes the planned inputs', () => {
        expect(Object.keys(action.inputs)).toEqual(['assets_dir', 'skip', 'require_digests']);
        expect(Object.keys(action.inputs).filter(name => action.inputs[name].required === true)).toEqual(['assets_dir']);
        expect(action.inputs.require_digests.default).toBe('false');
    });

    it('describes skip as deploy-prism does', () => {
        const deployPrism = parse(fs.readFileSync(path.join(actionDir, '..', 'deploy-prism', 'action.yml'), 'utf8'));
        expect(action.inputs.skip).toEqual(deployPrism.inputs.skip);
    });

    it('outputs prepared_dir from its one step', () => {
        expect(action.outputs).toEqual({
            prepared_dir: { description: expect.any(String), value: '${{ steps.prepare.outputs.prepared_dir }}' },
        });
        expect(action.runs.steps).toHaveLength(1);
    });

    it('passes every input to that step', () => {
        const passed = Object.values(prepareStep.env).map(value => value.match(/inputs\.(\w+)/)?.[1]).filter(Boolean);
        expect(passed.sort()).toEqual(Object.keys(action.inputs).sort());
    });
});
