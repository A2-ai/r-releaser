import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { hasTools } from '../upload-prism/stub-prism.js';

const FILTER = path.join(import.meta.dirname, 'plan.jq');

const current = (name, version) => ({ name, version, archived: false });
const archived = (name, version) => ({ name, version, archived: true });

function plan(membership, version, replaces = '') {
    const { status, stdout, stderr } = spawnSync(
        'jq', ['-c', '--arg', 'name', 'pkg', '--arg', 'version', version, '--arg', 'replaces', replaces, '-f', FILTER],
        { input: JSON.stringify(membership), encoding: 'utf8' }
    );
    expect(stderr).toBe('');
    expect(status).toBe(0);
    return JSON.parse(stdout);
}

describe.skipIf(!hasTools('jq'))('plan.jq', () => {
    it('replaces the one current version and keeps every other current one', () => {
        const membership = [
            current('cli', '3.6.3'), archived('cli', '3.6.2'),
            current('pkg', '1.0.0'), archived('pkg', '0.9.0'),
            current('rlang', '1.0.0'), current('rlang', '1.1.0'),
        ];
        expect(plan(membership, '1.1.0')).toEqual({
            outcome: 'replace',
            replaced: '1.0.0',
            keep: [{ name: 'cli', version: '3.6.3' }, { name: 'rlang', version: '1.0.0' }, { name: 'rlang', version: '1.1.0' }],
        });
    });

    it('puts back a version the edition holds only as archived', () => {
        expect(plan([current('pkg', '1.0.0'), archived('pkg', '1.1.0')], '1.1.0')).toMatchObject({ outcome: 'replace', replaced: '1.0.0' });
    });

    it.each([
        ['alone', [current('pkg', '1.1.0')], ''],
        ['beside another current version', [current('pkg', '1.0.0'), current('pkg', '1.1.0')], ''],
        ['when a newer version is current too', [current('pkg', '1.1.0'), current('pkg', '2.0.0')], ''],
        ['when the version it was to replace is gone', [archived('pkg', '1.0.0'), current('pkg', '1.1.0')], '1.0.0'],
    ])('has nothing to do when the version is current already, %s', (_, membership, replaces) => {
        expect(plan(membership, '1.1.0', replaces)).toEqual({ outcome: 'applied' });
    });

    it('replaces the version it is told to and keeps the package\'s other one', () => {
        expect(plan([current('pkg', '1.0.0'), current('pkg', '2.0.0')], '1.0.1', '1.0.0')).toEqual({
            outcome: 'replace',
            replaced: '1.0.0',
            keep: [{ name: 'pkg', version: '2.0.0' }],
        });
    });

    it.each([
        ['a package the edition does not hold', [current('cli', '1.0.0')], '1.1.0', '',
            'it holds no current version of pkg, and this action cannot add a package to an edition'],
        ['a package of which every version is archived', [archived('pkg', '1.0.0')], '1.1.0', '',
            'it holds no current version of pkg, and this action cannot add a package to an edition'],
        ['an empty edition', [], '1.1.0', '',
            'it holds no current version of pkg, and this action cannot add a package to an edition'],
        ['several current versions with none named', [current('pkg', '1.0.0'), current('pkg', '2.0.0')], '2.1.0', '',
            'it holds more than one current version of pkg (1.0.0, 2.0.0); name the one to replace in the replaces input'],
        ['a named version that is archived', [current('pkg', '1.0.0'), archived('pkg', '0.9.0')], '1.1.0', '0.9.0',
            'it does not currently hold pkg 0.9.0, which the replaces input names; it holds 1.0.0'],
        ['a named version only another package has', [current('pkg', '1.0.0'), current('cli', '3.0.0')], '1.1.0', '3.0.0',
            'it does not currently hold pkg 3.0.0, which the replaces input names; it holds 1.0.0'],
        ['an older version', [current('pkg', '1.0.0')], '0.9.0', '',
            'pkg 0.9.0 is older than 1.0.0, the version it would replace'],
        ['a version older than the one named', [current('pkg', '1.0.0'), current('pkg', '2.0.0')], '1.5.0', '2.0.0',
            'pkg 1.5.0 is older than 2.0.0, the version it would replace'],
    ])('refuses %s', (_, membership, version, replaces, reason) => {
        expect(plan(membership, version, replaces)).toEqual({ outcome: 'refused', reason });
    });

    it.each([
        ['1.9.0', '1.10.0', true],
        ['1.10.0', '1.9.0', false],
        ['1.0-9', '1.0.10', true],
        ['1.0.10', '1.0-9', false],
        ['1.0-9', '1.0-10', true],
        ['1.0-10', '1.0-9', false],
        ['1.0', '1.0.1', true],
        ['1.0.1', '1.0', false],
        ['1.0.0', '1.0', true],
        ['1.0', '1.0.0', true],
        ['0.0.0.9000', '0.0.0.20260101', true],
    ])('takes %s to %s as allowed: %s', (from, to, allowed) => {
        expect(plan([current('pkg', from)], to).outcome).toBe(allowed ? 'replace' : 'refused');
    });
});
