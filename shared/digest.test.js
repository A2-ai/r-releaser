import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sha256File } from './digest.js';

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-test-'));
});
afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

describe('sha256File', () => {
    it.each([
        ['an empty file', Buffer.alloc(0)],
        ['a small file', Buffer.from('hello\n')],
        ['a file longer than one read', crypto.randomBytes((1 << 21) + 17)],
    ])('gives the lowercase hex sha256 of %s', (_, bytes) => {
        const file = path.join(dir, 'file');
        fs.writeFileSync(file, bytes);
        expect(sha256File(file)).toBe(crypto.createHash('sha256').update(bytes).digest('hex'));
    });

    it('gives the well-known digest of "abc"', () => {
        const file = path.join(dir, 'file');
        fs.writeFileSync(file, 'abc');
        expect(sha256File(file)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });

    it('throws for a file that does not exist', () => {
        expect(() => sha256File(path.join(dir, 'missing'))).toThrow(/ENOENT/);
    });
});
