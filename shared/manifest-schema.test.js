import { describe, it, expect } from 'vitest';
import { validateManifest } from './manifest-schema.js';
import schema from './schemas/manifest.schema.json';

const VALID = {
    'pkg_1.0.0.tar.gz': {
        package: 'pkg',
        version: '1.0.0',
        type: 'source',
        needs_compilation: false,
        GitSHA: 'abc123',
        PrismRemoteRef: 'v1.0.0',
    },
    'pkg_1.0.0_linux_alma8_x64_4.4.tar.gz': {
        package: 'pkg',
        version: '1.0.0',
        type: 'binary',
        os: 'linux',
        os_codename: 'alma8',
        arch: 'x64',
        r_version: '4.4',
        linked_to: { Rcpp: '1.0.11' },
        no_sys_deps: true,
        glibc_max: '2.28',
    },
};

const DOCS = { package: 'pkg', version: '1.0.0', type: 'docs' };

const DIGEST = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const BAD_DIGESTS = ['', DIGEST.toUpperCase(), DIGEST.slice(1), `${DIGEST}0`, `${DIGEST}\n`, `sha256:${DIGEST}`.slice(0, 64), DIGEST.replace('b', 'g')];

const UNSAFE_KEYS = ['', '-rf.tar.gz', '.hidden.tar.gz', '..', 'dir/pkg.tar.gz', '/pkg.tar.gz', 'dir\\pkg.zip', 'pkg\n.tar.gz', 'pkg\x7f.tar.gz'];
const RESERVED_KEYS = ['manifest.json', 'prepared-inventory.json'];

describe('validateManifest', () => {
    it('accepts a valid manifest', () => {
        expect(validateManifest(VALID)).toEqual([]);
    });

    it('rejects non-object manifests', () => {
        expect(validateManifest([])).toHaveLength(1);
        expect(validateManifest(null)).toHaveLength(1);
    });

    it('requires package and version', () => {
        const errors = validateManifest({ 'x.tar.gz': { type: 'source', needs_compilation: true } });
        expect(errors.join('\n')).toContain('"package" must be an R package name');
        expect(errors.join('\n')).toContain('"version" must be an R package version');
    });

    it('rejects unknown or missing type', () => {
        const errors = validateManifest({ 'x.tar.gz': { package: 'pkg', version: '1.0.0', type: 'sauce' } });
        expect(errors.join('\n')).toContain('"type" must be "source", "binary" or "docs"');
    });

    it('requires binary platform fields and string linked_to versions', () => {
        const errors = validateManifest({
            'x.tar.gz': { package: 'pkg', version: '1.0.0', type: 'binary', linked_to: { Rcpp: 1.0 } },
        });
        const joined = errors.join('\n');
        for (const key of ['os', 'os_codename', 'arch', 'r_version']) {
            expect(joined).toContain(`"${key}" must be a non-empty string`);
        }
        expect(joined).toContain('linked_to["Rcpp"] must be a string');
    });

    it('accepts binary entries without portability fields', () => {
        const entry = { ...VALID['pkg_1.0.0_linux_alma8_x64_4.4.tar.gz'] };
        delete entry.no_sys_deps;
        delete entry.glibc_max;
        expect(validateManifest({ 'x.tar.gz': entry })).toEqual([]);
    });

    it('rejects mistyped portability fields', () => {
        const base = VALID['pkg_1.0.0_linux_alma8_x64_4.4.tar.gz'];
        const errors = validateManifest({
            'x.tar.gz': { ...base, no_sys_deps: 'true', glibc_max: 2.28 },
        });
        const joined = errors.join('\n');
        expect(joined).toContain('"no_sys_deps" must be a boolean');
        expect(joined).toContain('"glibc_max" must be a version string');
    });

    it('rejects glibc_max with trailing garbage', () => {
        const base = VALID['pkg_1.0.0_linux_alma8_x64_4.4.tar.gz'];
        const errors = validateManifest({ 'x.tar.gz': { ...base, glibc_max: '2.28garbage' } });
        expect(errors.join('\n')).toContain('"glibc_max" must be a version string');
    });

    it('rejects non-scalar source metadata', () => {
        const errors = validateManifest({
            'x.tar.gz': { package: 'pkg', version: '1.0.0', type: 'source', needs_compilation: true, extra: { nested: true } },
        });
        expect(errors.join('\n')).toContain('metadata field "extra"');
    });

    it('accepts a docs entry', () => {
        expect(validateManifest({
            'pkg_1.0.0_docs.tar.gz': { package: 'pkg', version: '1.0.0', type: 'docs' },
        })).toEqual([]);
    });

    it('requires package and version on docs entries', () => {
        const errors = validateManifest({ 'pkg_docs.tar.gz': { type: 'docs' } });
        expect(errors.join('\n')).toContain('"package" must be an R package name');
        expect(errors.join('\n')).toContain('"version" must be an R package version');
    });

    it('rejects non-scalar docs metadata', () => {
        const errors = validateManifest({
            'pkg_1.0.0_docs.tar.gz': { package: 'pkg', version: '1.0.0', type: 'docs', extra: ['a'] },
        });
        expect(errors.join('\n')).toContain('metadata field "extra"');
    });

    it('accepts a sha256 on every entry type, and its absence', () => {
        const [source, binary] = Object.values(VALID);
        expect(validateManifest({
            'a.tar.gz': { ...source, sha256: DIGEST },
            'b.tar.gz': { ...binary, sha256: DIGEST },
            'c.tar.gz': { ...DOCS, sha256: DIGEST },
            'd.tar.gz': DOCS,
        })).toEqual([]);
    });

    it.each([...BAD_DIGESTS, 7, true, null])('rejects the sha256 %j on every entry type', sha256 => {
        const [source, binary] = Object.values(VALID);
        for (const entry of [source, binary, DOCS]) {
            expect(validateManifest({ 'a.tar.gz': { ...entry, sha256 } }).join('\n'))
                .toContain('a.tar.gz: "sha256" must be 64 lowercase hex characters');
        }
    });

    it.each([
        'pkg_1.0.0.tar.gz',
        'pkg_0.0.0.9003.tar.gz',
        'pkg_1.0-3_linux_ubuntu22_x64_4.4.tar.gz',
        'my.pkg_1.0.0_macos_arm64_4.5.tgz',
        'pkg_1.0.0_windows_x64_4.5.zip',
        'pkg_1.0.0_docs.tar.gz',
    ])('accepts the asset name %s', key => {
        expect(validateManifest({ [key]: DOCS })).toEqual([]);
    });

    it.each(UNSAFE_KEYS)('rejects the key %j', key => {
        expect(validateManifest({ [key]: DOCS }).join('\n')).toContain('key must be a bare file name');
    });

    it.each(RESERVED_KEYS)('rejects the reserved name %s as an asset key', key => {
        expect(validateManifest({ [key]: DOCS }).join('\n')).toContain('reserved name');
    });

    it.each(['pkg', 'my.pkg', 'A1', 'data.table'])('accepts the package name %s', name => {
        expect(validateManifest({ 'a.tar.gz': { ...DOCS, package: name } })).toEqual([]);
    });

    it.each(['', 'x', '1pkg', 'pkg.', '.pkg', 'my-pkg', 'my_pkg', '../pkg', 'pkg/sub', 'pkg\n'])(
        'rejects the package name %j',
        name => {
            expect(validateManifest({ 'a.tar.gz': { ...DOCS, package: name } }).join('\n'))
                .toContain('"package" must be an R package name');
        }
    );

    it.each(['1.0', '1.2.3', '0.0.0.9000', '0.0.0.9003', '1.0-3'])('accepts the version %s', version => {
        expect(validateManifest({ 'a.tar.gz': { ...DOCS, version } })).toEqual([]);
    });

    it.each(['', '1', '1.', '.1', '1..0', 'v1.0.0', '1.0.0-rc1', '1.0/..', '1.0\n'])(
        'rejects the version %j',
        version => {
            expect(validateManifest({ 'a.tar.gz': { ...DOCS, version } }).join('\n'))
                .toContain('"version" must be an R package version');
        }
    );
});

// The schema is documentation with no validator behind it, so these evaluate
// the keywords it uses for keys, package and version directly.
describe('manifest.schema.json', () => {
    const { pattern, not } = schema.propertyNames;
    const schemaAcceptsKey = key => new RegExp(pattern).test(key) && !not.enum.includes(key);
    const runtimeAccepts = manifest => validateManifest(manifest).length === 0;

    it.each(RESERVED_KEYS)('rejects the reserved name %s as an asset key', key => {
        expect(new RegExp(pattern).test(key)).toBe(true);
        expect(schemaAcceptsKey(key)).toBe(false);
    });

    it.each(['pkg_1.0.0.tar.gz', 'pkg_1.0.0_docs.tar.gz', ...UNSAFE_KEYS, ...RESERVED_KEYS])(
        'agrees with the runtime validator on the key %j',
        key => {
            expect(schemaAcceptsKey(key)).toBe(runtimeAccepts({ [key]: DOCS }));
        }
    );

    it('constrains keys only through propertyNames pattern and not.enum', () => {
        expect(Object.keys(schema.propertyNames).sort()).toEqual(['description', 'not', 'pattern']);
        expect(Object.keys(not)).toEqual(['enum']);
    });

    it.each(['sourceEntry', 'binaryEntry', 'docsEntry'])('%s takes package and version from the shared rules', name => {
        const { properties } = schema.definitions[name];
        expect(properties.package).toEqual({ $ref: '#/definitions/packageName' });
        expect(properties.version).toEqual({ $ref: '#/definitions/packageVersion' });
    });

    it.each(['sourceEntry', 'binaryEntry', 'docsEntry'])('%s takes an optional sha256 from the shared rule', name => {
        const { properties, required } = schema.definitions[name];
        expect(properties.sha256).toEqual({ $ref: '#/definitions/sha256' });
        expect(required).not.toContain('sha256');
    });

    it.each([DIGEST, ...BAD_DIGESTS])('agrees with the runtime validator on the sha256 %j', sha256 => {
        expect(schema.definitions.sha256.type).toBe('string');
        expect(new RegExp(schema.definitions.sha256.pattern).test(sha256))
            .toBe(runtimeAccepts({ 'a.tar.gz': { ...DOCS, sha256 } }));
    });

    it.each(['pkg', 'my.pkg', 'x', 'pkg.', '../pkg', 'my-pkg', 'pkg\n'])(
        'agrees with the runtime validator on the package name %j',
        name => {
            expect(new RegExp(schema.definitions.packageName.pattern).test(name))
                .toBe(runtimeAccepts({ 'a.tar.gz': { ...DOCS, package: name } }));
        }
    );

    it.each(['1.0', '0.0.0.9003', '1.0-3', '1', '1.0.0-rc1', '1..0', '1.0\n'])(
        'agrees with the runtime validator on the version %j',
        version => {
            expect(new RegExp(schema.definitions.packageVersion.pattern).test(version))
                .toBe(runtimeAccepts({ 'a.tar.gz': { ...DOCS, version } }));
        }
    );
});
