'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');

// Reads in chunks, so a large archive is never held in memory whole.
function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(1 << 20);
    const fd = fs.openSync(filePath, 'r');
    try {
        let length;
        while ((length = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
            hash.update(chunk.subarray(0, length));
        }
    } finally {
        fs.closeSync(fd);
    }
    return hash.digest('hex');
}

module.exports = { sha256File };
