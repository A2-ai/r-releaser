import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { runAgainstStub, hasTools, stepEnv } from '../upload-prism/stub-prism.js';
import { prismModel } from '../shared/prism-model.js';

const actionDir = import.meta.dirname;
const action = parse(fs.readFileSync(path.join(actionDir, 'action.yml'), 'utf8'));
const step = action.runs.steps.find(({ id }) => id === 'update-edition');

describe('update-edition action', () => {
    it('takes the planned inputs, force not among them', () => {
        const required = Object.keys(action.inputs).filter(name => action.inputs[name].required);
        const defaults = Object.fromEntries(Object.entries(action.inputs)
            .filter(([name]) => !required.includes(name)).map(([name, input]) => [name, input.default]));
        expect(required).toEqual(['prism_api_url', 'auth_token', 'registry', 'edition', 'package_name', 'package_version']);
        expect(defaults).toEqual({ replaces: '', retry_count: '3' });
    });

    it('passes every input to the script and hands on its output', () => {
        const passed = Object.values(step.env).map(value => value.match(/inputs\.(\w+)/)[1]);
        expect(passed.sort()).toEqual(Object.keys(action.inputs).sort());
        expect(Object.entries(action.outputs).map(([name, { value }]) => [name, value]))
            .toEqual([['edition-written', '${{ steps.update-edition.outputs.edition-written }}']]);
    });

    it.skipIf(!hasTools('bash', 'curl', 'jq'))('runs the script with the inputs', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'update-edition-test-'));
        const script = path.join(dir, 'step.sh');
        fs.writeFileSync(script, step.run);
        const row = version => ({ name: 'pkg', version, archived: false, served: {} });
        const prism = prismModel({
            archives: { 'pkg 1.0.0': [], 'pkg 1.0.1': [], 'pkg 2.0.0': [] },
            registries: { eco: { type: 'repository', editions: { dev: { mutable: true, platforms: [], packages: [row('1.0.0'), row('2.0.0')] } } } },
        });
        try {
            const result = await runAgainstStub({
                argv: ['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', script],
                env: {
                    ...stepEnv(step, {
                        prism_api_url: '{API}',
                        auth_token: 'input-token',
                        registry: 'eco',
                        edition: 'dev',
                        package_name: 'pkg',
                        package_version: '1.0.1',
                        replaces: '1.0.0',
                        retry_count: '1',
                    }),
                    GITHUB_ACTION_PATH: actionDir,
                },
                respond: prism.respond,
            });

            const [write] = result.requests.filter(request => request.method === 'PUT');
            expect(write.url).toBe('/api/registries/eco/editions/dev');
            expect(write.authorization).toBe('Bearer input-token');
            expect(JSON.parse(write.body)).toEqual({ packages: [{ name: 'pkg', version: '2.0.0' }, { name: 'pkg', version: '1.0.1' }] });
            expect(result.outputs).toEqual({ 'edition-written': 'true' });
            expect(result.status).toBe(0);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
