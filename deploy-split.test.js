import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';

// The deploy split keeps the PRISM token and the archive handling in different
// jobs. These hold prepare-prism and upload-prism to their sides of that line.

const root = import.meta.dirname;
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const steps = dir => parse(read(`${dir}/action.yml`)).runs.steps;

const TEST_ONLY = /\.test\.js$|^stub-prism\.js$|^archive-fixtures\.js$/;
const shipped = dir => fs.readdirSync(path.join(root, dir)).filter(name => !TEST_ONLY.test(name)).sort().map(name => `${dir}/${name}`);
const mentions = (files, pattern) => files.flatMap(file => (read(file).match(pattern) || []).map(found => `${file}: ${found}`));

describe('the deploy split', () => {
    it('has both actions, made of run steps alone', () => {
        expect(steps('prepare-prism')).toHaveLength(1);
        expect(steps('upload-prism')).toHaveLength(2);
        for (const step of [...steps('prepare-prism'), ...steps('upload-prism')]) {
            expect(Object.keys(step)).toContain('run');
            expect(Object.keys(step)).not.toContain('uses');
        }
    });

    it('knows which files each action ships', () => {
        expect(shipped('prepare-prism')).toEqual(['prepare-prism/action.yml', 'prepare-prism/prepare-binaries.js', 'prepare-prism/prepare.js']);
        expect(shipped('upload-prism')).toEqual(['upload-prism/action.yml', 'upload-prism/check-inventory.jq', 'upload-prism/upload.sh']);
    });

    it('leaves no single-job path beside it', () => {
        expect(steps('deploy-prism').map(step => step.id)).toEqual(['retired']);
        expect(mentions(['upload-prism/upload.sh', 'upload-prism/action.yml'], /UPLOAD_MODE|legacy/g)).toEqual([]);
        expect(read('prepare-prism/prepare-binaries.js')).not.toMatch(/require\.main|process\.argv/);
    });

    it('prepare-prism declares no credential input', () => {
        const { inputs } = parse(read('prepare-prism/action.yml'));
        expect(Object.keys(inputs).filter(name => /token|secret|auth|password|credential/i.test(name))).toEqual([]);
    });

    it('prepare-prism refers to no secret and no GitHub token', () => {
        expect(mentions(shipped('prepare-prism'), /\bsecrets\b|github\.token|GH_TOKEN|GITHUB_TOKEN/g)).toEqual([]);
    });

    it('upload-prism names no archive tool, node or gh', () => {
        expect(mentions(shipped('upload-prism'), /\b(tar|unzip|zip|node|gh)\b/g)).toEqual([]);
    });

    it('holds the edition actions, which have the token too, to the same rule', () => {
        expect(shipped('create-edition')).toEqual(['create-edition/action.yml', 'create-edition/create-edition.sh']);
        expect(shipped('update-edition')).toEqual(['update-edition/action.yml', 'update-edition/plan.jq', 'update-edition/update-edition.sh']);
        expect([...steps('create-edition'), ...steps('update-edition')].filter(step => 'uses' in step)).toEqual([]);
        const files = [...shipped('create-edition'), ...shipped('update-edition'), 'shared/prism-request.sh', 'shared/linked-to-pins.jq'];
        expect(mentions(files, /\b(tar|unzip|zip|node|gh)\b/g)).toEqual([]);
    });

    it('would notice each of those words', () => {
        const words = text => text.match(/\b(tar|unzip|zip|node|gh)\b/g) || [];
        expect(words('tar -xf a; unzip b; zip c; node d; gh release download')).toEqual(['tar', 'unzip', 'zip', 'node', 'gh']);
        expect(words('pkg.tar.gz')).toEqual(['tar']);
        expect(words('target unzipped nodes high')).toEqual([]);
    });
});
