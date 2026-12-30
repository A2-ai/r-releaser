import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { runAgainstStub, hasTools, stepEnv } from '../upload-prism/stub-prism.js';
import { prismModel } from '../shared/prism-model.js';

const actionDir = import.meta.dirname;
const action = parse(fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8'));
const step = action.runs.steps.find(({ id }) => id === 'create-edition');

describe('create-edition action', () => {
    it('takes the planned inputs', () => {
        const required = Object.keys(action.inputs).filter(name => action.inputs[name].required);
        const defaults = Object.fromEntries(Object.entries(action.inputs)
            .filter(([name]) => !required.includes(name)).map(([name, input]) => [name, input.default]));
        expect(required).toEqual(['prism_api_url', 'auth_token', 'package_name', 'package_version']);
        expect(defaults).toEqual({ latest: 'false', platform_ids: 'all', retry_count: '3' });
    });

    it('passes every input to the script', () => {
        const passed = Object.values(step.env).map(value => value.match(/inputs\.(\w+)/)[1]);
        expect(passed.sort()).toEqual(Object.keys(action.inputs).sort());
    });

    it.skipIf(!hasTools('bash', 'curl', 'jq'))('runs the script with the inputs', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'create-edition-test-'));
        const script = path.join(dir, 'step.sh');
        fs.writeFileSync(script, step.run);
        const prism = prismModel({
            archives: { 'pkg 1.0.0': [] },
            registries: { pkg: { type: 'individual package', editions: {} } },
        });
        try {
            const result = await runAgainstStub({
                argv: ['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', script],
                env: {
                    ...stepEnv(step, {
                        prism_api_url: '{API}',
                        auth_token: 'input-token',
                        package_name: 'pkg',
                        package_version: '1.0.0',
                        latest: 'true',
                        platform_ids: '2',
                        retry_count: '1',
                    }),
                    GITHUB_ACTION_PATH: actionDir,
                },
                respond: prism.respond,
            });

            const [write] = result.requests.filter(request => request.method === 'POST');
            expect(write.url).toBe('/api/registries/pkg/editions/1.0.0?latest=true');
            expect(write.authorization).toBe('Bearer input-token');
            expect(JSON.parse(write.body).platform_ids).toEqual([2]);
            expect(result.status).toBe(0);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
