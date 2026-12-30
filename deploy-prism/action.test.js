import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';

const actionDir = import.meta.dirname;
const text = fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8');
const action = parse(text);

// What the last version that did the deployment took, so a workflow written
// for it gets the retirement message and no warning about an unknown input.
const FORMER_INPUTS = ['prism_api_url', 'auth_token', 'release_tag', 'package_name', 'retry_count', 'dry_run', 'skip', 'no_sys_deps', 'force'];

describe('deploy-prism, retired,', () => {
    it('is one step that fails naming its replacement', () => {
        expect(action.runs.steps).toHaveLength(1);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-prism-test-'));
        try {
            const script = path.join(dir, 'step.sh');
            fs.writeFileSync(script, action.runs.steps[0].run);
            const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', script], { encoding: 'utf8', env: { PATH: process.env.PATH } });

            expect(result.status).toBe(1);
            expect(result.stdout).toMatch(/^::error::The deploy-prism action is retired\. .*prepare-prism and upload-prism\.\n$/);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('still accepts every input it used to take, requiring none', () => {
        expect(Object.keys(action.inputs)).toEqual(FORMER_INPUTS);
        expect(Object.values(action.inputs).filter(input => input.required !== false)).toEqual([]);
    });

    it('reads no input, token or file, and has no output', () => {
        expect(text.match(/\$\{\{|\benv:|\bGH_TOKEN\b|GITHUB_ACTION_PATH|\buses:/g) || []).toEqual([]);
        expect(action.outputs).toBeUndefined();
        expect(fs.readdirSync(actionDir).sort()).toEqual(['action.test.js', 'action.yml']);
    });
});
