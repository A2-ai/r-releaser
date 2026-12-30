#!/usr/bin/env node
'use strict';

// Entry point of the prepare-prism action. Every input comes from the
// environment:
//
//   ASSETS_DIR       directory holding manifest.json and the assets it names
//   SKIP_RULES       the action's skip input
//   REQUIRE_DIGESTS  "true" to fail when a manifest entry records no sha256
//
// The directory is prepared in place. prepared-inventory.json is written last,
// so a run that stops part-way leaves a directory upload-prism refuses.

const fs = require('node:fs');
const path = require('node:path');
const { validateManifest } = require('../shared/manifest-schema');
const { sha256File } = require('../shared/digest');
const { parseSkipRules, unmatchedSkipRules, prepareBinaries } = require('./prepare-binaries');

const MANIFEST = 'manifest.json';
const INVENTORY = 'prepared-inventory.json';

// upload-prism refuses anything else in a prepared directory.
function isPlainFile(stat) {
    return stat.isFile() && stat.nlink === 1;
}

// Returns { manifest } or { problems }.
function readManifest(dir) {
    const stat = fs.lstatSync(path.join(dir, MANIFEST), { throwIfNoEntry: false });
    if (!stat) {
        return { problems: [`assets_dir does not directly hold ${MANIFEST}: ${dir}`] };
    }
    if (!isPlainFile(stat)) {
        return { problems: [`${MANIFEST} must be a regular file with no other link`] };
    }
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    } catch {
        return { problems: [`${MANIFEST} is not valid JSON`] };
    }
    const problems = validateManifest(manifest).map(problem => `${MANIFEST}: ${problem}`);
    return problems.length > 0 ? { problems } : { manifest };
}

// The build-inventory check: the directory holds the manifest's assets, all of
// them and nothing else, and each still has the digest its producer recorded.
// It reads and never writes, so a directory it refuses is left as it was found.
function buildInventoryProblems(dir, manifest, { requireDigests }) {
    const problems = [];
    for (const name of fs.readdirSync(dir)) {
        if (name !== MANIFEST && !Object.hasOwn(manifest, name)) {
            problems.push(`${JSON.stringify(name)}: in assets_dir but not in ${MANIFEST}`);
        }
    }
    for (const [name, entry] of Object.entries(manifest)) {
        const shown = JSON.stringify(name);
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!stat) {
            problems.push(`${shown}: in ${MANIFEST} but missing from assets_dir`);
        } else if (!isPlainFile(stat)) {
            problems.push(`${shown}: must be a regular file with no other link`);
        } else if (!Object.hasOwn(entry, 'sha256')) {
            if (requireDigests) {
                problems.push(`${shown}: its ${MANIFEST} entry records no sha256`);
            }
        } else if (sha256File(file) !== entry.sha256) {
            problems.push(`${shown}: sha256 differs from the one ${MANIFEST} records`);
        }
    }
    return problems;
}

// outcome is what prepareBinaries returned. Built from entry lists because a
// manifest key may be a name such as "__proto__".
function preparedInventory(dir, manifest, outcome) {
    const files = Object.entries(manifest)
        .filter(([name]) => !outcome.skipped.has(name))
        .map(([name, entry]) => [name, {
            entry,
            sha256: sha256File(path.join(dir, name)),
            transformed: outcome.transformed.includes(name),
        }]);
    const skipped = [...outcome.skipped].map(([name, rule]) => [name, { rule }]);
    return { files: Object.fromEntries(files), skipped: Object.fromEntries(skipped) };
}

// The runner reads workflow commands from the log line by line; an archive
// member's name can reach a message, so it must not be able to start a line.
function annotation(message) {
    return `::error::${String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}`;
}

function refuse(problems) {
    for (const problem of problems) {
        console.log(annotation(problem));
    }
    process.exit(1);
}

function main() {
    const assetsDir = process.env.ASSETS_DIR || '';
    const requireDigests = process.env.REQUIRE_DIGESTS;
    if (assetsDir === '') {
        refuse(['assets_dir is empty']);
    }
    if (requireDigests !== 'true' && requireDigests !== 'false') {
        refuse([`require_digests must be "true" or "false" (got ${JSON.stringify(requireDigests)})`]);
    }
    if (!fs.statSync(assetsDir, { throwIfNoEntry: false })?.isDirectory()) {
        refuse([`assets_dir is not a directory: ${assetsDir}`]);
    }
    const dir = fs.realpathSync(assetsDir);

    const { manifest, problems } = readManifest(dir);
    if (problems) {
        refuse(problems);
    }
    const names = Object.keys(manifest);
    console.log(`Checking ${names.length} manifest entries against ${dir}...`);
    const differences = buildInventoryProblems(dir, manifest, { requireDigests: requireDigests === 'true' });
    if (differences.length > 0) {
        refuse(differences);
    }

    const skipRules = parseSkipRules(process.env.SKIP_RULES);
    if (skipRules.length > 0) {
        console.log(`Skip rules: ${skipRules.map(tokens => tokens.join('+')).join(', ')}`);
    }
    const unmatched = unmatchedSkipRules(manifest, skipRules);
    if (unmatched.length > 0) {
        refuse(unmatched.map(tokens => `skip rule "${tokens.join('+')}" matches no binary in the manifest`));
    }
    console.log(`Preparing ${names.length} manifest entries...`);
    let outcome;
    try {
        outcome = prepareBinaries(dir, manifest, skipRules);
    } catch (error) {
        refuse([error.message]);
    }

    const inventory = preparedInventory(dir, manifest, outcome);
    fs.writeFileSync(path.join(dir, INVENTORY), `${JSON.stringify(inventory, null, 2)}\n`, { flag: 'wx' });
    console.log(`Wrote ${INVENTORY}: ${Object.keys(inventory.files).length} to upload, ${outcome.skipped.size} skipped`);

    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `prepared_dir=${dir}\n`);
    }
}

if (require.main === module) {
    main();
}

module.exports = { readManifest, buildInventoryProblems, preparedInventory, annotation };
