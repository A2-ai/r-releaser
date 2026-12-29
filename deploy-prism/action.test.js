import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { runAgainstStub } from '../upload-prism/stub-prism.js';

const actionDir = import.meta.dirname;
const action = parse(fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8'));
const uploadStep = action.runs.steps.find(step => step.id === 'upload');

const toolsAvailable = ['bash', 'curl', 'jq'].every(tool => {
    try {
        execFileSync('sh', ['-c', `command -v ${tool}`], { stdio: 'pipe' });
        return true;
    } catch {
        return false;
    }
});

// The step's env as the runner would build it: each `${{ inputs.x }}` becomes
// that input's value and anything else is passed through as written.
function stepEnv(inputs) {
    return Object.fromEntries(Object.entries(uploadStep.env).map(([name, value]) => {
        const input = value.match(/^\$\{\{ inputs\.(\w+) \}\}$/);
        return [name, input ? inputs[input[1]] : value];
    }));
}

let runnerTemp;
beforeEach(() => {
    runnerTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-prism-test-'));
});
afterEach(() => {
    fs.rmSync(runnerTemp, { recursive: true, force: true });
});

describe.skipIf(!toolsAvailable)('deploy-prism upload step', () => {
    it('uploads the downloaded assets through upload.sh with the action inputs', async () => {
        const linux = 'pkg_1.0.0_linux_alma8_x64_4.4.tar.gz';
        const source = 'pkg_1.0.0.tar.gz';
        const assets = path.join(runnerTemp, 'deploy-release-assets');
        fs.mkdirSync(assets);
        fs.writeFileSync(path.join(assets, source), 'source bytes');
        fs.writeFileSync(path.join(assets, linux), 'binary bytes');
        fs.writeFileSync(path.join(assets, 'manifest.json'), JSON.stringify({
            [source]: { package: 'pkg', version: '1.0.0', type: 'source', needs_compilation: true },
            [linux]: {
                package: 'pkg',
                version: '1.0.0',
                type: 'binary',
                os: 'linux',
                os_codename: 'alma8',
                arch: 'x64',
                r_version: '4.4',
                linked_to: {},
                no_sys_deps: true,
            },
        }));
        const script = path.join(runnerTemp, 'upload-step.sh');
        fs.writeFileSync(script, uploadStep.run);

        const result = await runAgainstStub({
            argv: ['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', script],
            env: {
                ...stepEnv({
                    prism_api_url: '{API}',
                    auth_token: 'input-token',
                    retry_count: '2',
                    package_name: '',
                    no_sys_deps: 'true',
                    force: 'true',
                }),
                RUNNER_TEMP: runnerTemp,
                GITHUB_ACTION_PATH: actionDir,
                GITHUB_REPOSITORY: 'A2-ai/pkg',
            },
            respond: (_, index) => (index === 0 ? { status: 503 } : { status: 200 }),
        });

        expect(result.stderr).toBe('');
        expect(result.requests.map(r => [r.url, r.filename, r.authorization, r.body])).toEqual([
            ['/api/packages', source, 'Bearer input-token', 'source bytes'],
            ['/api/packages', source, 'Bearer input-token', 'source bytes'],
            ['/api/packages?no_sys_deps=true&force=true', linux, 'Bearer input-token', 'binary bytes'],
        ]);
        expect(result.stdout).toContain(`Attempt 2/2 for ${source}`);
        expect(result.outputs).toEqual({
            'uploaded-count': '2',
            'failed-count': '0',
            'uploaded-assets': JSON.stringify([source, linux]),
        });
        expect(result.status).toBe(0);
    });

    it('maps every action output to the upload step', () => {
        expect(Object.fromEntries(Object.entries(action.outputs).map(([name, output]) => [name, output.value]))).toEqual({
            'uploaded-count': '${{ steps.upload.outputs.uploaded-count }}',
            'failed-count': '${{ steps.upload.outputs.failed-count }}',
            'uploaded-assets': '${{ steps.upload.outputs.uploaded-assets }}',
        });
    });
});
