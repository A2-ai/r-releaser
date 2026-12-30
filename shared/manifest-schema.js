// Dependency-free runtime validation of the manifest format documented in
// shared/schemas/manifest.schema.json — keep the two in sync. No third-party
// validator here because prepare-prism runs this without an npm install.

const SCALAR_TYPES = new Set(['string', 'number', 'boolean']);

function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A key is used as a file name and as the upload name, so it has to be a bare
// file name. These two are the files that travel beside the assets.
const RESERVED_KEYS = ['manifest.json', 'prepared-inventory.json'];
const KEY_PATTERN = /^[^-./\\\x00-\x1f\x7f][^/\\\x00-\x1f\x7f]*$/;

// R's own rules for a package name and version (tools:::.standard_regexps()).
// Both become path and URL segments.
const PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9.]*[A-Za-z0-9]$/;
const VERSION_PATTERN = /^[0-9]+([.-][0-9]+)+$/;

const SHA256_PATTERN = /^[0-9a-f]{64}$/;

function requireString(entry, key, filename, errors) {
    if (typeof entry[key] !== 'string' || entry[key].length === 0) {
        errors.push(`${filename}: "${key}" must be a non-empty string`);
    }
}

function requireMatch(entry, key, pattern, expected, filename, errors) {
    if (typeof entry[key] !== 'string' || !pattern.test(entry[key])) {
        errors.push(`${filename}: "${key}" must be ${expected} (got ${JSON.stringify(entry[key])})`);
    }
}

function validateKey(filename, errors) {
    if (RESERVED_KEYS.includes(filename)) {
        errors.push(`${JSON.stringify(filename)}: reserved name, cannot be an asset`);
    } else if (!KEY_PATTERN.test(filename)) {
        errors.push(`${JSON.stringify(filename)}: key must be a bare file name (no path separator or control character, not starting with "-" or ".")`);
    }
}

function validateEntry(filename, entry, errors) {
    if (!isPlainObject(entry)) {
        errors.push(`${filename}: entry must be an object`);
        return;
    }

    requireMatch(entry, 'package', PACKAGE_PATTERN, 'an R package name', filename, errors);
    requireMatch(entry, 'version', VERSION_PATTERN, 'an R package version like "1.2.3"', filename, errors);
    if ('sha256' in entry && !(typeof entry.sha256 === 'string' && SHA256_PATTERN.test(entry.sha256))) {
        errors.push(`${filename}: "sha256" must be 64 lowercase hex characters`);
    }

    if (entry.type === 'source') {
        if (typeof entry.needs_compilation !== 'boolean') {
            errors.push(`${filename}: "needs_compilation" must be a boolean`);
        }
        for (const [key, value] of Object.entries(entry)) {
            if (key === 'needs_compilation') continue;
            if (!SCALAR_TYPES.has(typeof value)) {
                errors.push(`${filename}: metadata field "${key}" must be a string/number/boolean`);
            }
        }
    } else if (entry.type === 'binary') {
        for (const key of ['os', 'os_codename', 'arch', 'r_version']) {
            requireString(entry, key, filename, errors);
        }
        if (!isPlainObject(entry.linked_to)) {
            errors.push(`${filename}: "linked_to" must be an object`);
        } else {
            for (const [dep, version] of Object.entries(entry.linked_to)) {
                if (typeof version !== 'string') {
                    errors.push(`${filename}: linked_to["${dep}"] must be a string`);
                }
            }
        }
        if ('no_sys_deps' in entry && typeof entry.no_sys_deps !== 'boolean') {
            errors.push(`${filename}: "no_sys_deps" must be a boolean`);
        }
        if ('glibc_max' in entry && (typeof entry.glibc_max !== 'string' || !/^\d+\.\d+(\.\d+)?$/.test(entry.glibc_max))) {
            errors.push(`${filename}: "glibc_max" must be a version string like "2.28"`);
        }
    } else if (entry.type === 'docs') {
        // package/version/type are the whole entry; anything extra stays scalar.
        for (const [key, value] of Object.entries(entry)) {
            if (!SCALAR_TYPES.has(typeof value)) {
                errors.push(`${filename}: metadata field "${key}" must be a string/number/boolean`);
            }
        }
    } else {
        errors.push(`${filename}: "type" must be "source", "binary" or "docs" (got ${JSON.stringify(entry.type)})`);
    }
}

// Returns a list of human-readable problems; empty means valid.
function validateManifest(manifest) {
    if (!isPlainObject(manifest)) {
        return ['manifest must be a JSON object keyed by artifact filename'];
    }
    const errors = [];
    for (const [filename, entry] of Object.entries(manifest)) {
        validateKey(filename, errors);
        validateEntry(filename, entry, errors);
    }
    return errors;
}

module.exports = { validateManifest };
