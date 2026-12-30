import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { runAgainstStub, hasTools, stepEnv } from './stub-prism.js';

const actionDir = import.meta.dirname;
const action = parse(fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8'));
const uploadStep = action.runs.steps.find(step => step.id === 'upload');

const toolsAvailable = hasTools('bash', 'curl', 'jq', 'sha256sum', 'find');

const LINUX = 'pkg_1.0.0_linux_alma8_x64_4.4.tar.gz';
const ENTRY = {
    package: 'pkg',
    version: '1.0.0',
    type: 'binary',
    os: 'linux',
    os_codename: 'alma8',
    arch: 'x64',
    r_version: '4.4',
    linked_to: {},
    no_sys_deps: true,
};

let prepared;
beforeEach(() => {
    prepared = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-prism-test-'));
    fs.writeFileSync(path.join(prepared, LINUX), 'binary bytes');
    fs.writeFileSync(path.join(prepared, 'manifest.json'), JSON.stringify({ [LINUX]: ENTRY }));
    fs.writeFileSync(path.join(prepared, 'prepared-inventory.json'), JSON.stringify({
        files: {
            [LINUX]: {
                entry: ENTRY,
                sha256: crypto.createHash('sha256').update('binary bytes').digest('hex'),
                transformed: true,
            },
        },
        skipped: {},
    }));
});
afterEach(() => {
    fs.rmSync(prepared, { recursive: true, force: true });
});

function runUploadStep(inputs) {
    const script = path.join(prepared, '..', `${path.basename(prepared)}-step.sh`);
    fs.writeFileSync(script, uploadStep.run);
    return runAgainstStub({
        argv: ['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', script],
        env: {
            ...stepEnv(uploadStep, {
                prism_api_url: '{API}',
                auth_token: 'input-token',
                retry_count: '3',
                package_name: '',
                no_sys_deps: 'false',
                force: 'false',
                ...inputs,
            }),
            GITHUB_ACTION_PATH: actionDir,
            GITHUB_REPOSITORY: 'A2-ai/pkg',
        },
    }).finally(() => fs.rmSync(script, { force: true }));
}

describe.skipIf(!toolsAvailable)('upload-prism upload step', () => {
    it('uploads the prepared directory with the action inputs', async () => {
        const result = await runUploadStep({ prepared_dir: prepared, no_sys_deps: 'true', force: 'true' });

        expect(result.stderr).toBe('');
        expect(result.requests.map(r => [r.url, r.filename, r.authorization, r.body])).toEqual([
            ['/api/packages?no_sys_deps=true&force=true', LINUX, 'Bearer input-token', 'binary bytes'],
        ]);
        expect(result.outputs).toEqual({
            'uploaded-count': '1',
            'failed-count': '0',
            'uploaded-assets': JSON.stringify([LINUX]),
            'stored-assets': JSON.stringify([LINUX]),
            'unchanged-assets': '[]',
            'covered-assets': '[]',
            'kept-existing-assets': '[]',
        });
        expect(result.status).toBe(0);
    });

    it('fails before any request when prepared_dir is not given', async () => {
        const result = await runUploadStep({ prepared_dir: '' });

        expect(result.stdout).toContain('::error::prepared_dir is empty');
        expect(result.requests).toEqual([]);
        expect(result.status).toBe(1);
    });
});

describe('upload-prism action', () => {
    it('takes the planned inputs', () => {
        const required = name => action.inputs[name].required === true;
        expect(Object.keys(action.inputs).filter(required)).toEqual(['prism_api_url', 'auth_token', 'prepared_dir']);
        expect(Object.keys(action.inputs).filter(name => !required(name)))
            .toEqual(['package_name', 'retry_count', 'no_sys_deps', 'force']);
    });

    it('maps every output to the upload step', () => {
        expect(Object.fromEntries(Object.entries(action.outputs).map(([name, output]) => [name, output.value]))).toEqual({
            'uploaded-count': '${{ steps.upload.outputs.uploaded-count }}',
            'failed-count': '${{ steps.upload.outputs.failed-count }}',
            'uploaded-assets': '${{ steps.upload.outputs.uploaded-assets }}',
            'stored-assets': '${{ steps.upload.outputs.stored-assets }}',
            'unchanged-assets': '${{ steps.upload.outputs.unchanged-assets }}',
            'covered-assets': '${{ steps.upload.outputs.covered-assets }}',
            'kept-existing-assets': '${{ steps.upload.outputs.kept-existing-assets }}',
        });
    });

    it('passes every input to the upload step except through the token mask', () => {
        const passed = Object.values(uploadStep.env).map(value => value.match(/inputs\.(\w+)/)?.[1]).filter(Boolean);
        expect(passed.sort()).toEqual(Object.keys(action.inputs).sort());
    });
});
