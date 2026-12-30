import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { hasTools } from '../upload-prism/stub-prism.js';

const FILTER = path.join(import.meta.dirname, 'linked-to-pins.jq');

const JAMMY = { distribution: 'ubuntu', version: '22.04' };
const NOBLE = { distribution: 'ubuntu', version: '24.04' };
const MACOS = { distribution: 'macos', version: null };
const binary = (r_version, linked_to_hash, os_release = JAMMY, architecture = 'x86_64') =>
    ({ kind: 'binary', r_version, linked_to_hash, os_release, architecture });

function pins(archives, rVersions) {
    const { status, stdout, stderr } = spawnSync(
        'jq', ['-c', '--argjson', 'r_versions', JSON.stringify(rVersions), '-f', FILTER],
        { input: JSON.stringify({ data: { archives } }), encoding: 'utf8' }
    );
    expect(stderr).toBe('');
    expect(status).toBe(0);
    return JSON.parse(stdout);
}

describe.skipIf(!hasTools('jq'))('linked-to-pins.jq', () => {
    it('pins the one hash the binaries of each R version share', () => {
        const archives = [binary('4.4', 'aaa'), binary('4.4', 'aaa'), binary('4.5', 'bbb')];
        expect(pins(archives, ['4.5', '4.4', '4.4'])).toEqual({
            pins: [{ r_version: '4.4', hash: 'aaa' }, { r_version: '4.5', hash: 'bbb' }],
            conflicts: [],
        });
    });

    it('reports two hashes for one R version as a conflict, naming the binaries that carry each, and pins neither', () => {
        const archives = [
            binary('4.4', 'bbb', NOBLE),
            binary('4.4', 'bbb'),
            binary('4.4', 'bbb'),
            binary('4.4', 'aaa', MACOS, 'arm64'),
            binary('4.5', 'ccc'),
        ];
        expect(pins(archives, ['4.4', '4.5'])).toEqual({
            pins: [{ r_version: '4.5', hash: 'ccc' }],
            conflicts: [{
                r_version: '4.4',
                hashes: [
                    { hash: 'aaa', binaries: ['macos arm64'] },
                    { hash: 'bbb', binaries: ['ubuntu 22.04 x86_64', 'ubuntu 24.04 x86_64'] },
                ],
            }],
        });
    });

    it('leaves out an R version the edition has no platform for, conflicting or not', () => {
        expect(pins([binary('4.3', 'aaa'), binary('4.3', 'bbb'), binary('4.4', 'ccc')], ['4.4'])).toEqual({
            pins: [{ r_version: '4.4', hash: 'ccc' }],
            conflicts: [],
        });
    });

    it('pins nothing for a source archive or a binary that links to no package', () => {
        const source = { kind: 'source', r_version: null, linked_to_hash: null };
        expect(pins([source, binary('4.4', null)], ['4.4', '4.5'])).toEqual({ pins: [], conflicts: [] });
    });
});
