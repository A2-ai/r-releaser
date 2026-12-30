import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
    mapOs,
    mapArch,
    buildDescriptionFields,
    parseSkipRules,
    matchSkipRule,
    unmatchedSkipRules,
    zipMemberLines,
    assertSafeListing,
    assertSafeMembers,
    assertPlainTree,
    findDescription,
    repackArchive,
    settleDirectoryTimes,
    processEntry,
} from './prepare-binaries.js';
import { tarGz, zip } from './archive-fixtures.js';

describe('mapOs', () => {
    it('maps linux codenames through the shared platform table', () => {
        expect(mapOs('linux', 'alma8')).toBe('almalinux 8');
        expect(mapOs('linux', 'almalinux8')).toBe('almalinux 8');
        expect(mapOs('linux', 'rhel9')).toBe('redhat 9');
    });

    it.each([['ubuntu22', 'ubuntu 22.04'], ['ubuntu24', 'ubuntu 24.04'], ['ubuntu26', 'ubuntu 26.04']])(
        'sends %s as the release PRISM registers, %s',
        (codename, release) => {
            expect(mapOs('linux', codename)).toBe(release);
        }
    );

    it('sends an Ubuntu it has no release for with its major version only', () => {
        expect(mapOs('linux', 'ubuntu20')).toBe('ubuntu 20');
    });

    it('maps macos and windows directly', () => {
        expect(mapOs('macos', 'macos')).toBe('macOS');
        expect(mapOs('windows', 'windows')).toBe('windows');
    });

    it('aliases alma 9 to redhat 9 while the PRISM API lacks alma 9 support', () => {
        expect(mapOs('linux', 'alma9')).toBe('redhat 9');
        expect(mapOs('linux', 'almalinux9')).toBe('redhat 9');
    });

    it('points at shared/platforms.json for unknown distros', () => {
        expect(() => mapOs('linux', 'gentoo2')).toThrow(/shared\/platforms\.json/);
    });

    it('rejects malformed codenames and unknown os values', () => {
        expect(() => mapOs('linux', 'no-version')).toThrow(/Invalid os_codename/);
        expect(() => mapOs('beos', 'beos')).toThrow(/Unknown os value/);
    });
});

describe('mapArch', () => {
    it('normalizes x64 and passes other arches through', () => {
        expect(mapArch('x64')).toBe('x86_64');
        expect(mapArch('arm64')).toBe('arm64');
    });
});

describe('buildDescriptionFields', () => {
    it('builds OS/Arch/LinkedTo from a binary manifest entry', () => {
        const fields = buildDescriptionFields({
            os: 'linux',
            os_codename: 'alma8',
            arch: 'x64',
            linked_to: { Rcpp: '1.0.11', cli: '3.6.1' },
        });
        expect(fields).toEqual({
            OS: 'almalinux 8',
            Arch: 'x86_64',
            LinkedTo: 'Rcpp (== 1.0.11), cli (== 3.6.1)',
        });
    });

    it('omits absent attributes', () => {
        expect(buildDescriptionFields({ os: 'macos', arch: 'arm64' })).toEqual({
            OS: 'macOS',
            Arch: 'arm64',
        });
    });
});

describe('skip rules', () => {
    it('ORs rules and ANDs tokens within a rule', () => {
        const rules = parseSkipRules('windows+4.3, ubuntu22');
        const windows43 = { os: 'windows', os_codename: 'windows', r_version: '4.3' };
        const windows44 = { os: 'windows', os_codename: 'windows', r_version: '4.4' };
        const ubuntu = { os: 'linux', os_codename: 'ubuntu22', r_version: '4.4' };

        expect(matchSkipRule(windows43, rules)).toEqual(['windows', '4.3']);
        expect(matchSkipRule(windows44, rules)).toBeNull();
        expect(matchSkipRule(ubuntu, rules)).toEqual(['ubuntu22']);
    });

    it('matches a token against arch as the manifest records it', () => {
        const rules = parseSkipRules('arm64, linux+x64');
        const entry = (os, arch) => ({ os, os_codename: os === 'linux' ? 'rhel9' : os, arch, r_version: '4.4' });

        expect(matchSkipRule(entry('macos', 'arm64'), rules)).toEqual(['arm64']);
        expect(matchSkipRule(entry('linux', 'x64'), rules)).toEqual(['linux', 'x64']);
        expect(matchSkipRule(entry('windows', 'x64'), rules)).toBeNull();
        expect(matchSkipRule(entry('linux', 'x86_64'), parseSkipRules('x64'))).toBeNull();
    });

    describe('unmatchedSkipRules', () => {
        const manifest = {
            'pkg_1.0.0.tar.gz': { type: 'source', os: 'linux', arch: 'x64', r_version: '4.2' },
            'pkg_1.0.0_docs.tar.gz': { type: 'docs' },
            linux: { type: 'binary', os: 'linux', os_codename: 'ubuntu22', arch: 'x64', r_version: '4.4' },
            macos: { type: 'binary', os: 'macos', os_codename: 'macos', arch: 'arm64', r_version: '4.4' },
        };
        const unmatched = raw => unmatchedSkipRules(manifest, parseSkipRules(raw)).map(tokens => tokens.join('+'));

        it('lists every rule that matches no binary', () => {
            expect(unmatched('windows, linux, macos+x64, 4.3')).toEqual(['windows', 'macos+x64', '4.3']);
        });

        it('does not list a rule that an earlier rule shadows', () => {
            expect(unmatched('linux, ubuntu22, linux+x64, 4.4')).toEqual([]);
        });

        it('does not count a source or docs entry as a match', () => {
            expect(unmatched('4.2')).toEqual(['4.2']);
        });

        it('lists nothing when there are no rules', () => {
            expect(unmatched('')).toEqual([]);
        });
    });

    it('parses empty input to no rules', () => {
        expect(parseSkipRules(undefined)).toEqual([]);
        expect(parseSkipRules('')).toEqual([]);
    });
});

const ENTRY = {
    package: 'pkg',
    version: '1.0.0',
    type: 'binary',
    os: 'linux',
    os_codename: 'ubuntu22',
    arch: 'x64',
    r_version: '4.4',
    linked_to: {},
};

const DESCRIPTION = 'Package: pkg\nVersion: 1.0.0\n';
const PACKAGE = [{ name: 'pkg/', type: 'dir' }, { name: 'pkg/DESCRIPTION', data: DESCRIPTION }];
const RUN_FROM_PARENT = 'sh -c "cd ..;echo OVERWRITTEN>sentinel"';

// tar, unzip and zip differ between systems. These tests assert what the tools
// on the Linux runners do, so they do not run anywhere else.
const onLinux = process.platform === 'linux';

// `outside` holds a sentinel and stands in for the system temp directory, so
// the extraction directory is created beside the sentinel.
let root;
let outside;
let sentinel;
let downloads;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-binaries-test-'));
    outside = path.join(root, 'outside');
    downloads = path.join(root, 'downloads');
    sentinel = path.join(outside, 'sentinel');
    fs.mkdirSync(outside);
    fs.mkdirSync(downloads);
    fs.writeFileSync(sentinel, 'ORIGINAL');
    vi.stubEnv('TMPDIR', outside);
    vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

function expectNothingEscaped() {
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('ORIGINAL');
    expect(fs.statSync(sentinel).nlink).toBe(1);
    expect(fs.readdirSync(outside)).toEqual(['sentinel']);
}

function listNames(archivePath) {
    const [cmd, args] = archivePath.endsWith('.zip')
        ? ['unzip', ['-Z', '-1', archivePath]]
        : ['tar', ['-tf', archivePath]];
    return spawnSync(cmd, args, { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).sort();
}

function readMember(archivePath, member) {
    const [cmd, args] = archivePath.endsWith('.zip')
        ? ['unzip', ['-p', archivePath, member]]
        : ['tar', ['-xOf', archivePath, member]];
    return spawnSync(cmd, args, { encoding: 'utf8' }).stdout;
}

const HOSTILE_TAR = [
    {
        title: 'an option-named member',
        members: () => [
            ...PACKAGE,
            { name: '--checkpoint=1', data: 'x' },
            { name: `--checkpoint-action=exec=${RUN_FROM_PARENT}`, data: 'x' },
        ],
        error: /name segment starts with "-"/,
    },
    {
        title: 'an option-named member below the top level',
        members: () => [...PACKAGE, { name: 'pkg/-rf', data: 'x' }],
        error: /name segment starts with "-"/,
    },
    {
        title: 'an absolute name',
        members: () => [...PACKAGE, { name: sentinel, data: 'OVERWRITTEN' }],
        error: /absolute name/,
    },
    {
        title: 'a ".." name',
        members: () => [
            ...PACKAGE,
            { name: '../sentinel', data: 'OVERWRITTEN' },
            { name: 'pkg/../../created', data: 'x' },
        ],
        error: /"\.\." segment in name/,
    },
    {
        title: 'a symlink and a write through it',
        members: () => [
            ...PACKAGE,
            { name: 'link', type: 'symlink', target: '..' },
            { name: 'link/sentinel', data: 'OVERWRITTEN' },
            { name: 'link/created', data: 'x' },
        ],
        error: /"link" is not a regular file or directory/,
    },
    {
        title: 'a hardlink',
        members: () => [...PACKAGE, { name: 'pkg/hl', type: 'hardlink', target: '../sentinel' }],
        error: /"pkg\/hl" is not a regular file or directory/,
    },
    {
        title: 'a hardlinked DESCRIPTION',
        members: () => [
            { name: 'pkg/', type: 'dir' },
            { name: 'pkg/real', data: DESCRIPTION },
            { name: 'pkg/DESCRIPTION', type: 'hardlink', target: 'pkg/real' },
        ],
        error: /"pkg\/DESCRIPTION" is not a regular file or directory/,
    },
    {
        title: 'a symlinked DESCRIPTION',
        members: () => [
            { name: 'pkg/', type: 'dir' },
            { name: 'pkg/DESCRIPTION', type: 'symlink', target: '../../sentinel' },
        ],
        error: /"pkg\/DESCRIPTION" is not a regular file or directory/,
    },
    {
        title: 'a control character in a name',
        members: () => [...PACKAGE, { name: 'pkg/a\nb', data: 'x' }],
        error: /control character or backslash in name/,
    },
    {
        title: 'a backslash in a name',
        members: () => [...PACKAGE, { name: 'pkg\\..\\..\\sentinel', data: 'OVERWRITTEN' }],
        error: /control character or backslash in name/,
    },
];

const HOSTILE_ZIP = [
    {
        title: 'an option-named member',
        members: () => [
            ...PACKAGE,
            { name: '-T', data: 'x' },
            { name: `--unzip-command=${RUN_FROM_PARENT}`, data: 'x' },
        ],
        error: /name segment starts with "-"/,
    },
    {
        title: 'an absolute name',
        members: () => [...PACKAGE, { name: sentinel, data: 'OVERWRITTEN' }],
        error: /absolute name/,
    },
    {
        title: 'a ".." name',
        members: () => [
            ...PACKAGE,
            { name: '../sentinel', data: 'OVERWRITTEN' },
            { name: 'pkg/../../created', data: 'x' },
        ],
        error: /"\.\." segment in name/,
    },
    {
        title: 'a symlink and a write through it',
        members: () => [
            ...PACKAGE,
            { name: 'link', type: 'symlink', target: '..' },
            { name: 'link/sentinel', data: 'OVERWRITTEN' },
            { name: 'link/created', data: 'x' },
        ],
        error: /"link" is not a regular file or directory/,
    },
    {
        title: 'a symlinked DESCRIPTION',
        members: () => [
            { name: 'pkg/', type: 'dir' },
            { name: 'pkg/DESCRIPTION', type: 'symlink', target: '../../sentinel' },
        ],
        error: /"pkg\/DESCRIPTION" is not a regular file or directory/,
    },
    {
        title: 'a control character in a name',
        members: () => [...PACKAGE, { name: 'pkg/a\nb', data: 'x' }],
        error: /control character, backslash or caret in name/,
    },
    {
        title: 'a backslash in a name',
        members: () => [...PACKAGE, { name: 'pkg\\..\\..\\sentinel', data: 'OVERWRITTEN' }],
        error: /control character, backslash or caret in name/,
    },
];

const HOSTILE = [
    ...HOSTILE_TAR.map(c => ({ ...c, filename: 'pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz', write: tarGz })),
    ...HOSTILE_ZIP.map(c => ({ ...c, filename: 'pkg_1.0.0_windows_x64_4.4.zip', write: zip })),
];

function writeArchive(filename, bytes) {
    const archivePath = path.join(downloads, filename);
    fs.writeFileSync(archivePath, bytes);
    return archivePath;
}

describe.skipIf(!onLinux)('hostile archives', () => {
    describe.each(HOSTILE)('$filename with $title', ({ filename, members, write, error }) => {
        const ext = filename.endsWith('.zip') ? '.zip' : '.tar.gz';

        it('is refused by the gate', () => {
            const archivePath = writeArchive(filename, write(members()));
            expect(() => assertSafeMembers(archivePath, ext)).toThrow(error);
        });

        it('is refused by processEntry with nothing written outside the extraction directory', () => {
            const bytes = write(members());
            const archivePath = writeArchive(filename, bytes);
            expect(() => processEntry(downloads, filename, ENTRY)).toThrow(error);
            expectNothingEscaped();
            expect(fs.readFileSync(archivePath).equals(bytes)).toBe(true);
        });
    });

    it('refuses a file that is not an archive', () => {
        const tarPath = writeArchive('junk.tar.gz', 'not an archive');
        const zipPath = writeArchive('junk.zip', 'not an archive');
        expect(() => assertSafeMembers(tarPath, '.tar.gz')).toThrow(/tar .* exited with/);
        expect(() => assertSafeMembers(zipPath, '.zip')).toThrow(/unzip .* exited with/);
    });
});

describe.skipIf(!onLinux)('clean archives', () => {
    const members = [
        ...PACKAGE,
        { name: 'pkg/R/', type: 'dir' },
        { name: 'pkg/R/pkg.rdb', data: 'rdb' },
        { name: 'pkg/doc/', type: 'dir' },
        { name: 'pkg/doc/a file.txt', data: 'text' },
        { name: 'pkg/libs/', type: 'dir' },
        { name: 'pkg/libs/pkg.so', data: 'so' },
    ];
    const names = members.map(m => m.name).sort();

    it.each([
        ['pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz', '.tar.gz', tarGz],
        ['pkg_1.0.0_macos_arm64_4.4.tgz', '.tgz', tarGz],
        ['pkg_1.0.0_windows_x64_4.4.zip', '.zip', zip],
    ])('%s passes the gate and round-trips with the same member names', (filename, ext, write) => {
        const archivePath = writeArchive(filename, write(members));
        expect(assertSafeMembers(archivePath, ext).sort()).toEqual(names);

        processEntry(downloads, filename, ENTRY);

        expect(listNames(archivePath)).toEqual(names);
        expect(readMember(archivePath, 'pkg/DESCRIPTION')).toBe(`${DESCRIPTION}OS: ubuntu 22.04\nArch: x86_64\n`);
        expect(readMember(archivePath, 'pkg/doc/a file.txt')).toBe('text');
        expectNothingEscaped();
    });

    // The gate refuses every archive the walk would refuse, so no hostile
    // fixture can show that processEntry still runs the walk.
    it('walks the extracted tree before rewriting DESCRIPTION', () => {
        const filename = 'pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz';
        writeArchive(filename, tarGz(members));
        const lstat = vi.spyOn(fs, 'lstatSync');
        const write = vi.spyOn(fs, 'writeFileSync');

        processEntry(downloads, filename, ENTRY);

        const walked = lstat.mock.calls.findIndex(([p]) => String(p).endsWith('/pkg/R/pkg.rdb'));
        const rewritten = write.mock.calls.findIndex(([p]) => String(p).endsWith('/pkg/DESCRIPTION'));
        expect(walked).toBeGreaterThanOrEqual(0);
        expect(rewritten).toBeGreaterThanOrEqual(0);
        expect(lstat.mock.invocationCallOrder[walked]).toBeLessThan(write.mock.invocationCallOrder[rewritten]);
    });
});

describe.skipIf(!onLinux)('byte-stable preparation', () => {
    const FILES = [
        { name: 'pkg/libs/x64/pkg.so', data: 'so' },
        { name: 'pkg/R/pkg.rdb', data: 'rdb' },
        { name: 'pkg/DESCRIPTION', data: DESCRIPTION },
        { name: 'pkg/NAMESPACE', data: '' },
        { name: 'pkg/help/aliases.rds', data: 'rds' },
        { name: 'pkg/Meta/package.rds', data: 'rds' },
        { name: 'pkg/html/00Index.html', data: 'html' },
    ];
    const DIRS = ['pkg/', 'pkg/libs/', 'pkg/libs/x64/', 'pkg/R/', 'pkg/help/', 'pkg/Meta/', 'pkg/html/'];
    const WITH_DIRS = [...DIRS.map(name => ({ name, type: 'dir' })), ...FILES];
    const ALL_NAMES = [...DIRS, ...FILES.map(file => file.name)].sort();

    const INTERLEAVED = [WITH_DIRS[0], WITH_DIRS[3], FILES[2], WITH_DIRS[1], ...FILES.filter((_, i) => i !== 2), ...WITH_DIRS.slice(4, 7), WITH_DIRS[2]];

    const CASES = [
        ['.tar.gz listing a directory long before its files', 'pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz', tarGz(INTERLEAVED)],
        ['.tar.gz with directory entries', 'pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz', tarGz(WITH_DIRS)],
        ['.tar.gz without directory entries', 'pkg_1.0.0_linux_ubuntu22_x64_4.4.tar.gz', tarGz(FILES)],
        ['.tgz with directory entries', 'pkg_1.0.0_macos_arm64_4.4.tgz', tarGz(WITH_DIRS)],
        ['.tgz without directory entries', 'pkg_1.0.0_macos_arm64_4.4.tgz', tarGz(FILES)],
        ['.zip with directory entries', 'pkg_1.0.0_windows_x64_4.4.zip', zip(WITH_DIRS)],
        ['.zip without directory entries', 'pkg_1.0.0_windows_x64_4.4.zip', zip(FILES)],
    ];

    const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

    function prepareIn(dirName, filename, bytes) {
        const dir = path.join(root, dirName);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, filename), bytes);
        processEntry(dir, filename, ENTRY);
        return path.join(dir, filename);
    }

    const prepareAll = round => Object.fromEntries(
        CASES.map(([title, filename, bytes], index) => [title, sha256(prepareIn(`${round}-${index}`, filename, bytes))])
    );

    // tar records whole seconds and zip every other second, so the two
    // preparations are far enough apart for a recorded clock time to differ.
    it('gives one digest for an asset prepared twice, in two directories, seconds apart', () => {
        const first = prepareAll('first');
        pause(2100);
        const second = prepareAll('second');

        expect(second).toEqual(first);
        for (const [title, , bytes] of CASES) {
            expect(first[title]).not.toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
        }
    });

    function rawNames(archivePath) {
        const [cmd, args] = archivePath.endsWith('.zip') ? ['unzip', ['-Z', '-1', archivePath]] : ['tar', ['-tf', archivePath]];
        return spawnSync(cmd, args, { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);
    }

    it.each(CASES)('packs every directory and file of a %s in name order', (_, filename, bytes) => {
        expect(rawNames(prepareIn('order', filename, bytes))).toEqual(ALL_NAMES);
    });

    it('records no owner in a tar archive', () => {
        const archivePath = prepareIn('owner', CASES[1][1], CASES[1][2]);
        const owners = spawnSync('tar', ['--numeric-owner', '-tvf', archivePath], { encoding: 'utf8' })
            .stdout.split('\n').filter(Boolean).map(line => line.split(/\s+/)[1]);

        expect(owners).toEqual(ALL_NAMES.map(() => '0/0'));
    });

    it('records no extra field in a zip archive', () => {
        const archivePath = prepareIn('extra', CASES[5][1], CASES[5][2]);
        const lengths = spawnSync('unzip', ['-Z', '-v', archivePath], { encoding: 'utf8' })
            .stdout.match(/length of extra field:\s+\d+ bytes/g);

        expect(lengths).toEqual(ALL_NAMES.map(() => expect.stringMatching(/:\s+0 bytes$/)));
    });

    // 02:30 on 14 March 2021 does not exist where clocks went forward that
    // night, so a zip prepared in that zone would come out with another time.
    it('gives one digest for a zip whatever time zone the runner is set to', () => {
        const bytes = zip(WITH_DIRS, { dosTime: (2 << 11) | (30 << 5), dosDate: (41 << 9) | (3 << 5) | 14 });
        const digests = ['EST5EDT,M3.2.0,M11.1.0', 'UTC0'].map((zone, index) => {
            vi.stubEnv('TZ', zone);
            return sha256(prepareIn(`zone-${index}`, CASES[5][1], bytes));
        });

        expect(digests[1]).toBe(digests[0]);
    });
});

describe('settleDirectoryTimes', () => {
    const at = seconds => new Date(seconds * 1000);
    const mtime = relative => fs.statSync(path.join(root, 'tree', relative)).mtimeMs / 1000;

    function put(relative, seconds, { dir = false } = {}) {
        const full = path.join(root, 'tree', relative);
        if (dir) {
            fs.mkdirSync(full, { recursive: true });
        } else {
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, 'x');
        }
        fs.utimesSync(full, at(seconds), at(seconds));
    }

    it('gives a directory the latest time of what it holds and leaves an empty one alone', () => {
        put('pkg/R/a', 100);
        put('pkg/R/b', 300);
        put('pkg/libs/x64/pkg.so', 200);
        put('pkg/DESCRIPTION', 50);
        put('pkg/empty', 7000, { dir: true });
        put('pkg/libs', 9000, { dir: true });

        const latest = settleDirectoryTimes(path.join(root, 'tree'));

        expect(mtime('pkg/R')).toBe(300);
        expect(mtime('pkg/libs/x64')).toBe(200);
        expect(mtime('pkg/libs')).toBe(200);
        expect(mtime('pkg/empty')).toBe(7000);
        expect(mtime('pkg')).toBe(7000);
        expect(latest).toBe(7000 * 1000);
        expect(mtime('pkg/R/a')).toBe(100);
    });

    it('reports an empty directory as holding nothing', () => {
        put('pkg', 100, { dir: true });

        expect(settleDirectoryTimes(path.join(root, 'tree', 'pkg'))).toBeNull();
    });
});

describe('assertSafeListing', () => {
    const GNU_TAR = [
        'drwxr-xr-x runner/docker     0 2026-12-29 10:00 pkg/',
        '-rw-r--r-- runner/docker    28 2026-12-29 10:00 pkg/DESCRIPTION',
    ];
    const names = ['pkg/', 'pkg/DESCRIPTION'];

    it('accepts regular files and directories as tar and unzip list them', () => {
        expect(() => assertSafeListing({ names, details: GNU_TAR }, '.tar.gz')).not.toThrow();
        expect(() => assertSafeListing({
            names,
            details: [
                'drwxr-xr-x  3.0 unx        0 bx stor 26-Dec-29 10:00 pkg/',
                '-rw-a--     2.0 fat       28 t- defN 26-Dec-29 10:00 pkg/DESCRIPTION',
            ],
        }, '.zip')).not.toThrow();
    });

    it('rejects a listing whose name and detail lines differ in number', () => {
        expect(() => assertSafeListing({ names: [...names, 'pkg/extra'], details: GNU_TAR }, '.tar.gz'))
            .toThrow(/name and detail lines differ in number/);
    });

    it('rejects a detail line that does not end in the member name', () => {
        const details = [GNU_TAR[0], '-rw-r--r-- runner/docker    28 2026-12-29 10:00 pkg/OTHER'];
        expect(() => assertSafeListing({ names, details }, '.tar.gz')).toThrow(/unrecognised archive listing line/);
    });

    it('rejects a detail line that is only the member name', () => {
        expect(() => assertSafeListing({ names: ['-rw-r--r-- pkg'], details: ['-rw-r--r-- pkg'] }, '.tar.gz'))
            .toThrow(/unrecognised archive listing line/);
    });

    it.each(['l', 'h', 'c', 'b', 'p', 's', '?', ''])('rejects the member type %j', type => {
        const details = [GNU_TAR[0], `${type}${GNU_TAR[1].slice(1)}`];
        expect(() => assertSafeListing({ names, details }, '.tar.gz')).toThrow(/is not a regular file or directory/);
    });

    it('rejects a caret in a zip member name only', () => {
        const listing = { names: ['pkg/a^Jb'], details: ['-rw-r--r--  3.0 unx        1 b- stor 26-Dec-29 10:00 pkg/a^Jb'] };
        expect(() => assertSafeListing(listing, '.zip')).toThrow(/control character, backslash or caret in name/);
        expect(() => assertSafeListing({ names: ['pkg/a^Jb'], details: ['-rw-r--r-- 0/0 1 2026-12-29 10:00 pkg/a^Jb'] }, '.tgz'))
            .not.toThrow();
    });
});

describe('zipMemberLines', () => {
    const LISTING = [
        'Archive:  /tmp/pkg.zip',
        'Zip file size: 308 bytes, number of entries: 1',
        '-rw-r--r--  3.0 unx       28 tx stor 26-Dec-29 10:00 pkg/DESCRIPTION',
        '1 file, 28 bytes uncompressed, 28 bytes compressed:  0.0%',
    ];

    it('returns the member lines between the header and the totals', () => {
        expect(zipMemberLines(LISTING)).toEqual([LISTING[2]]);
    });

    it.each([
        ['an unexpected first line', ['unexpected', ...LISTING.slice(1)]],
        ['an unexpected second line', [LISTING[0], 'unexpected', ...LISTING.slice(2)]],
        ['an unexpected last line', [...LISTING.slice(0, 3), 'unexpected']],
        ['no output', []],
    ])('rejects a listing with %s', (_, listing) => {
        expect(() => zipMemberLines(listing)).toThrow(/unrecognised zip listing/);
    });
});

describe('assertPlainTree', () => {
    let tree;
    beforeEach(() => {
        tree = path.join(root, 'tree');
        fs.mkdirSync(path.join(tree, 'pkg', 'R'), { recursive: true });
        fs.writeFileSync(path.join(tree, 'pkg', 'DESCRIPTION'), DESCRIPTION);
        fs.writeFileSync(path.join(tree, 'pkg', 'R', 'pkg.rdb'), 'rdb');
    });

    it('accepts directories and singly linked regular files', () => {
        expect(() => assertPlainTree(tree)).not.toThrow();
    });

    it('rejects a symlink to a file', () => {
        fs.symlinkSync(sentinel, path.join(tree, 'pkg', 'R', 'link'));
        expect(() => assertPlainTree(tree)).toThrow(/"pkg\/R\/link" is not a regular file or directory/);
    });

    it('rejects a symlink to a directory without following it', () => {
        fs.symlinkSync(outside, path.join(tree, 'pkg', 'link'));
        expect(() => assertPlainTree(tree)).toThrow(/"pkg\/link" is not a regular file or directory/);
    });

    it('rejects a regular file with a second hard link', () => {
        fs.linkSync(sentinel, path.join(tree, 'pkg', 'R', 'hl'));
        expect(() => assertPlainTree(tree)).toThrow(/"pkg\/R\/hl" has 2 hard links/);
    });

    it('rejects a special file', () => {
        const fifo = path.join(tree, 'pkg', 'fifo');
        expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
        expect(() => assertPlainTree(tree)).toThrow(/"pkg\/fifo" is not a regular file or directory/);
    });
});

describe('findDescription', () => {
    let tree;
    beforeEach(() => {
        tree = path.join(root, 'tree');
        fs.mkdirSync(path.join(tree, 'pkg'), { recursive: true });
    });

    it('returns <package>/DESCRIPTION', () => {
        fs.writeFileSync(path.join(tree, 'pkg', 'DESCRIPTION'), DESCRIPTION);
        expect(findDescription(tree, 'pkg')).toBe(path.join(tree, 'pkg', 'DESCRIPTION'));
    });

    it('falls back to a DESCRIPTION one level deep', () => {
        fs.mkdirSync(path.join(tree, 'other'));
        fs.writeFileSync(path.join(tree, 'stray'), 'x');
        fs.writeFileSync(path.join(tree, 'other', 'DESCRIPTION'), DESCRIPTION);
        expect(findDescription(tree, 'pkg')).toBe(path.join(tree, 'other', 'DESCRIPTION'));
    });

    it('returns null when there is none', () => {
        expect(findDescription(tree, 'pkg')).toBeNull();
    });

    it('rejects a symlinked DESCRIPTION', () => {
        fs.symlinkSync(sentinel, path.join(tree, 'pkg', 'DESCRIPTION'));
        expect(() => findDescription(tree, 'pkg')).toThrow(/DESCRIPTION is not a regular file/);
    });

    it('rejects a dangling symlinked DESCRIPTION instead of falling back', () => {
        fs.mkdirSync(path.join(tree, 'other'));
        fs.writeFileSync(path.join(tree, 'other', 'DESCRIPTION'), DESCRIPTION);
        fs.symlinkSync(path.join(outside, 'missing'), path.join(tree, 'pkg', 'DESCRIPTION'));
        expect(() => findDescription(tree, 'pkg')).toThrow(/DESCRIPTION is not a regular file/);
    });

    it('rejects a hardlinked DESCRIPTION', () => {
        fs.linkSync(sentinel, path.join(tree, 'pkg', 'DESCRIPTION'));
        expect(() => findDescription(tree, 'pkg')).toThrow(/DESCRIPTION has 2 hard links/);
    });

    it('rejects a DESCRIPTION reached through a symlinked directory', () => {
        fs.writeFileSync(path.join(outside, 'DESCRIPTION'), DESCRIPTION);
        fs.rmdirSync(path.join(tree, 'pkg'));
        fs.symlinkSync(outside, path.join(tree, 'pkg'));
        expect(() => findDescription(tree, 'pkg')).toThrow(/DESCRIPTION resolves outside the extraction directory/);
    });
});

describe.skipIf(!onLinux)('repackArchive', () => {
    let source;
    beforeEach(() => {
        source = path.join(outside, 'source');
        fs.mkdirSync(path.join(source, 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(source, 'pkg', 'DESCRIPTION'), DESCRIPTION);
    });

    it.each([
        ['.tar.gz', ['--checkpoint=1', `--checkpoint-action=exec=${RUN_FROM_PARENT}`]],
        ['.zip', ['-T', `--unzip-command=${RUN_FROM_PARENT}`]],
    ])('packs option-named entries into a %s as files', (ext, optionNames) => {
        for (const name of optionNames) fs.writeFileSync(path.join(source, name), 'x');
        const archivePath = path.join(downloads, `repacked${ext}`);

        repackArchive(archivePath, source, ext);

        expect(fs.readFileSync(sentinel, 'utf8')).toBe('ORIGINAL');
        expect(fs.readdirSync(outside).sort()).toEqual(['sentinel', 'source']);
        expect(listNames(archivePath)).toEqual([...optionNames, 'pkg/', 'pkg/DESCRIPTION'].sort());
    });
});
