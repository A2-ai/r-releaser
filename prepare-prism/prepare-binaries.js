'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const os = require('node:os');
const { updateDescription } = require('../shared/description');
const { linux_id_map: LINUX_ID_MAP, codename_aliases: CODENAME_ALIASES } = require('../shared/platforms.json');

const MANAGED_FIELDS = ['OS', 'Arch', 'LinkedTo'];

function mapOs(osField, osCodename) {
    if (osField === 'macos') return 'macOS';
    if (osField === 'windows') return 'windows';

    if (osField !== 'linux') {
        throw new Error(`Unknown os value: "${osField}"`);
    }

    if (CODENAME_ALIASES[osCodename]) {
        return CODENAME_ALIASES[osCodename];
    }

    // Linux: split codename into name + version number
    // e.g. "alma8" -> "almalinux 8", "rhel9" -> "redhat 9"
    const match = osCodename.match(/^([a-z]+)(\d+)$/);
    if (!match) {
        throw new Error(`Invalid os_codename for linux binary: "${osCodename}"`);
    }

    const name = LINUX_ID_MAP[match[1]];
    const version = match[2];
    if (!name) {
        throw new Error(`Unknown linux distro "${match[1]}" in os_codename "${osCodename}" — add it to shared/platforms.json`);
    }
    return `${name} ${version}`;
}

function mapArch(arch) {
    if (arch === 'x64') return 'x86_64';
    return arch; // arm64 stays arm64
}

function formatLinkedTo(linkedTo) {
    // { "Rcpp": "1.0.11", "cli": "3.6.1" } -> "Rcpp (== 1.0.11), cli (== 3.6.1)"
    return Object.entries(linkedTo)
        .map(([pkg, ver]) => `${pkg} (== ${ver})`)
        .join(', ');
}

function getArchiveExtension(filename) {
    for (const ext of ['.tar.gz', '.tgz', '.zip']) {
        if (filename.endsWith(ext)) return ext;
    }
    return null;
}

// spawnSync stops a tool after 1 MB of output by default, which the listing of
// a package with a few thousand files exceeds.
const MAX_TOOL_OUTPUT = 256 * 1024 * 1024;

function run(cmd, args, opts = {}) {
    const result = spawnSync(cmd, args, { stdio: 'pipe', encoding: 'utf8', maxBuffer: MAX_TOOL_OUTPUT, ...opts });
    if (result.error) {
        throw new Error(`Failed to run ${cmd}: ${result.error.message}`);
    }
    if (result.status !== 0) {
        throw new Error(`${cmd} ${args.join(' ')} exited with ${result.status}:\n${result.stderr}`);
    }
    return result.stdout;
}

function isTar(ext) {
    return ext === '.tar.gz' || ext === '.tgz';
}

function splitLines(output) {
    const lines = output.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
}

// One name per member and one long-format line per member, in the same order,
// from the tool that will extract the archive.
function listArchive(archivePath, ext) {
    if (isTar(ext)) {
        return {
            names: splitLines(run('tar', ['-tf', archivePath])),
            details: splitLines(run('tar', ['-tvf', archivePath])),
        };
    }
    return {
        names: splitLines(run('unzip', ['-Z', '-1', archivePath])),
        details: zipMemberLines(splitLines(run('unzip', ['-Z', '-s', archivePath]))),
    };
}

// unzip -Z -s wraps the member lines in two header lines and a totals line.
function zipMemberLines(listing) {
    if (listing.length < 3
        || !listing[0].startsWith('Archive: ')
        || !listing[1].startsWith('Zip file size: ')
        || !/^\d+ files?, /.test(listing[listing.length - 1])) {
        throw new Error('unrecognised zip listing');
    }
    return listing.slice(2, -1);
}

// A listing does not show a control character raw: tar prints a backslash
// escape and unzip prints ^X. A name holding either marker is refused, because
// the listed name may not be the name that gets extracted. unzip can also take
// a backslash for a path separator.
const UNLISTABLE = {
    tar: { pattern: /[\x00-\x1f\x7f\\]/, problem: 'control character or backslash in name' },
    zip: { pattern: /[\x00-\x1f\x7f\\^]/, problem: 'control character, backslash or caret in name' },
};

function memberNameProblem(name, ext) {
    const unlistable = UNLISTABLE[isTar(ext) ? 'tar' : 'zip'];
    if (name.length === 0) return 'empty name';
    if (unlistable.pattern.test(name)) return unlistable.problem;
    if (name.startsWith('/')) return 'absolute name';
    const segments = name.split('/');
    if (segments.includes('..')) return '".." segment in name';
    if (segments.some(segment => segment.startsWith('-'))) return 'name segment starts with "-"';
    return null;
}

// Refuses a listing unless every member is a regular file or directory with a
// name that stays inside the extraction directory. A detail line is trusted
// only for its first character and for ending in the member's name.
function assertSafeListing({ names, details }, ext) {
    if (names.length !== details.length) {
        throw new Error('unrecognised archive listing: name and detail lines differ in number');
    }
    names.forEach((name, i) => {
        const detail = details[i];
        const shown = JSON.stringify(name);
        if (detail[0] !== '-' && detail[0] !== 'd') {
            throw new Error(`member ${shown} is not a regular file or directory: ${JSON.stringify(detail)}`);
        }
        if (!detail.endsWith(` ${name}`)) {
            throw new Error(`unrecognised archive listing line: ${JSON.stringify(detail)}`);
        }
        const problem = memberNameProblem(name, ext);
        if (problem) {
            throw new Error(`member ${shown} refused: ${problem}`);
        }
    });
}

// Runs before extraction, so a refused archive is never unpacked.
function assertSafeMembers(archivePath, ext) {
    const listing = listArchive(archivePath, ext);
    assertSafeListing(listing, ext);
    return listing.names;
}

// A zip records local time. unzip and zip run in one fixed zone, so a member's
// time comes back out as it went in whatever zone the runner is set to.
function zipEnv() {
    return { ...process.env, TZ: 'UTC' };
}

function extractArchive(archivePath, destDir, ext) {
    if (isTar(ext)) {
        run('tar', ['xf', archivePath, '-C', destDir]);
    } else if (ext === '.zip') {
        run('unzip', ['-q', '-o', archivePath, '-d', destDir], { env: zipEnv() });
    }
}

// Refuses anything extraction left behind that is not a directory or a singly
// linked regular file: a link could make a later read or write land elsewhere.
function assertPlainTree(rootDir, dir = rootDir) {
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const shown = JSON.stringify(path.relative(rootDir, full));
        const stats = fs.lstatSync(full);
        if (stats.isDirectory()) {
            assertPlainTree(rootDir, full);
        } else if (!stats.isFile()) {
            throw new Error(`extracted path ${shown} is not a regular file or directory`);
        } else if (stats.nlink > 1) {
            throw new Error(`extracted file ${shown} has ${stats.nlink} hard links`);
        }
    }
}

// Every path under dir, relative to rootDir, each directory before what it
// holds and names in code-unit order.
function sortedTree(rootDir, dir = rootDir) {
    const paths = [];
    for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        paths.push(path.relative(rootDir, full));
        if (fs.lstatSync(full).isDirectory()) {
            paths.push(...sortedTree(rootDir, full));
        }
    }
    return paths;
}

// Packs sourceDir so that the same tree gives the same bytes: members in a
// fixed order, and nothing recorded about who packed them or when.
function repackArchive(archivePath, sourceDir, ext) {
    if (isTar(ext)) {
        const entries = fs.readdirSync(sourceDir).sort();
        run('tar', ['--sort=name', '--owner=0', '--group=0', '--numeric-owner', '-czf', archivePath, '--', ...entries], { cwd: sourceDir });
    } else if (ext === '.zip') {
        const members = sortedTree(sourceDir);
        run('zip', ['-q', '-X', archivePath, '-@'], { cwd: sourceDir, env: zipEnv(), input: `${members.join('\n')}\n` });
    }
}

// Extraction leaves a directory with the current time when the archive does
// not list it, and tar does too when it lists the directory before files that
// come later in the archive. Repacking would record that time, so each
// directory is given the latest time of what it holds; an empty one keeps the
// time extraction gave it. Returns the latest time in dir, or null if empty.
function settleDirectoryTimes(dir) {
    let latest = null;
    for (const name of fs.readdirSync(dir)) {
        const full = path.join(dir, name);
        const stats = fs.lstatSync(full);
        let time = stats.mtimeMs;
        if (stats.isDirectory()) {
            const within = settleDirectoryTimes(full);
            if (within !== null) {
                time = within;
                fs.utimesSync(full, new Date(time), new Date(time));
            }
        }
        latest = latest === null ? time : Math.max(latest, time);
    }
    return latest;
}

function lstatIfPresent(filePath) {
    try {
        return fs.lstatSync(filePath);
    } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
        throw err;
    }
}

// Returns <pkgname>/DESCRIPTION, or failing that a DESCRIPTION one level deep,
// and refuses it unless reading and rewriting it stays inside extractDir.
function findDescription(extractDir, pkgName) {
    for (const dir of [pkgName, ...fs.readdirSync(extractDir)]) {
        const descPath = path.join(extractDir, dir, 'DESCRIPTION');
        const stats = lstatIfPresent(descPath);
        if (!stats) continue;

        if (!stats.isFile()) {
            throw new Error('DESCRIPTION is not a regular file');
        }
        if (stats.nlink > 1) {
            throw new Error(`DESCRIPTION has ${stats.nlink} hard links`);
        }
        const root = fs.realpathSync(extractDir);
        if (!fs.realpathSync(descPath).startsWith(root + path.sep)) {
            throw new Error('DESCRIPTION resolves outside the extraction directory');
        }
        return descPath;
    }
    return null;
}

function buildDescriptionFields(entry) {
    const fields = {};

    if (entry.os) {
        fields['OS'] = mapOs(entry.os, entry.os_codename || entry.os);
    }
    if (entry.arch) {
        fields['Arch'] = mapArch(entry.arch);
    }
    if (entry.linked_to && typeof entry.linked_to === 'object' && Object.keys(entry.linked_to).length > 0) {
        fields['LinkedTo'] = formatLinkedTo(entry.linked_to);
    }

    return fields;
}

function processEntry(downloadDir, filename, entry) {
    const ext = getArchiveExtension(filename);
    if (!ext) {
        throw new Error(`${filename}: unrecognized archive format`);
    }

    const archivePath = path.join(downloadDir, filename);
    if (!fs.existsSync(archivePath)) {
        throw new Error(`${filename}: file not found in download directory`);
    }

    const fields = buildDescriptionFields(entry);
    if (Object.keys(fields).length === 0) {
        throw new Error(`${filename}: binary entry produced no DESCRIPTION fields — check manifest data`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prepare-bin-'));
    try {
        assertSafeMembers(archivePath, ext);
        extractArchive(archivePath, tmpDir, ext);
        assertPlainTree(tmpDir);

        // Find and modify DESCRIPTION
        const descPath = findDescription(tmpDir, entry.package);
        if (!descPath) {
            throw new Error(`${filename}: no DESCRIPTION found in archive`);
        }

        const content = fs.readFileSync(descPath, 'utf8');
        const { atime, mtime } = fs.statSync(descPath);
        const remove = MANAGED_FIELDS.filter(name => !(name in fields));
        fs.writeFileSync(descPath, updateDescription(content, { set: fields, remove }), 'utf8');
        fs.utimesSync(descPath, atime, mtime);
        settleDirectoryTimes(tmpDir);

        // Re-archive, replacing the original
        fs.unlinkSync(archivePath);
        repackArchive(archivePath, tmpDir, ext);

        console.log(`  Modified ${filename}: set ${Object.keys(fields).join(', ')}`);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

function parseSkipRules(raw) {
    // "windows+4.3, ubuntu22, 4.2" -> [["windows", "4.3"], ["ubuntu22"], ["4.2"]]
    // Rules are OR-ed; tokens within a rule are AND-ed.
    return (raw || '')
        .split(',')
        .map(rule => rule
            .split('+')
            .map(t => t.trim().toLowerCase())
            .filter(t => t.length > 0))
        .filter(tokens => tokens.length > 0);
}

function tokenMatchesEntry(token, entry) {
    return [entry.os, entry.os_codename, entry.arch, entry.r_version]
        .some(v => typeof v === 'string' && v.toLowerCase() === token);
}

function matchSkipRule(entry, skipRules) {
    // Returns the first rule whose tokens ALL match the entry, or null.
    return skipRules.find(tokens => tokens.every(t => tokenMatchesEntry(t, entry))) || null;
}

// The rules that match no binary in the manifest. A rule shadowed by an earlier
// one still matches, so it is not listed.
function unmatchedSkipRules(manifest, skipRules) {
    const binaries = Object.values(manifest).filter(entry => entry.type === 'binary');
    return skipRules.filter(tokens => !binaries.some(entry => tokens.every(t => tokenMatchesEntry(t, entry))));
}

// Rewrites the DESCRIPTION of every binary in downloadDir, in place, and
// deletes the binaries a skip rule matches. Returns the names it rewrote and,
// for each name it deleted, the rule that matched.
function prepareBinaries(downloadDir, manifest, skipRules) {
    const transformed = [];
    const skipped = new Map();
    for (const [filename, entry] of Object.entries(manifest)) {
        if (entry.type !== 'binary') {
            console.log(`  Skipping ${filename}: type=${entry.type}`);
            continue;
        }
        const rule = matchSkipRule(entry, skipRules);
        if (rule) {
            const archivePath = path.join(downloadDir, filename);
            if (fs.existsSync(archivePath)) {
                fs.unlinkSync(archivePath);
            }
            skipped.set(filename, rule.join('+'));
            console.log(`  Skipping ${filename}: matched skip rule "${rule.join('+')}"; removed from upload set`);
            continue;
        }
        processEntry(downloadDir, filename, entry);
        transformed.push(filename);
    }
    return { transformed, skipped };
}

module.exports = {
    mapOs,
    mapArch,
    formatLinkedTo,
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
    prepareBinaries,
};
