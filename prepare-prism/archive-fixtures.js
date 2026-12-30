'use strict';

// Writes tar and zip archives member by member. tar(1) and zip(1) refuse to
// create most of the hostile members the tests need.

const zlib = require('node:zlib');

const TAR_TYPEFLAG = { file: '0', hardlink: '1', symlink: '2', dir: '5' };

function tarHeader({ name, type, target = '', size }) {
    if (name.length > 100 || target.length > 100) {
        throw new Error(`tar fixture name or target longer than 100 bytes: ${name}`);
    }
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, 'latin1');
    header.write(type === 'dir' ? '0000755\0' : '0000644\0', 100, 'latin1');
    header.write('0000000\0', 108, 'latin1');
    header.write('0000000\0', 116, 'latin1');
    header.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
    header.write('00000000000\0', 136, 'latin1');
    header.write('        ', 148, 'latin1');
    header.write(TAR_TYPEFLAG[type], 156, 'latin1');
    header.write(target, 157, 100, 'latin1');
    header.write('ustar\x0000', 257, 'latin1');
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
    return header;
}

// members: [{ name, type: 'file' | 'dir' | 'symlink' | 'hardlink', data, target }]
function tarGz(members) {
    const blocks = [];
    for (const { name, type = 'file', data = '', target } of members) {
        const body = type === 'file' ? Buffer.from(data) : Buffer.alloc(0);
        blocks.push(tarHeader({ name, type, target, size: body.length }), body);
        blocks.push(Buffer.alloc((512 - (body.length % 512)) % 512));
    }
    blocks.push(Buffer.alloc(1024));
    return zlib.gzipSync(Buffer.concat(blocks));
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
});

function crc32(buffer) {
    let crc = 0xffffffff;
    for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

const ZIP_UNIX_MODE = { file: 0o100644, dir: 0o040755, symlink: 0o120777 };

// members: [{ name, type: 'file' | 'dir' | 'symlink', data, target }]
// A symlink's target is stored as the member's content, as zip(1) -y does.
// dosTime and dosDate are the MS-DOS time and date every member records.
function zip(members, { dosTime = 0, dosDate = 0x21 } = {}) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const { name, type = 'file', data = '', target } of members) {
        const nameBytes = Buffer.from(name, 'latin1');
        const body = Buffer.from(type === 'symlink' ? target : type === 'dir' ? '' : data);
        const crc = crc32(body);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(10, 4);
        local.writeUInt16LE(dosTime, 10);
        local.writeUInt16LE(dosDate, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(body.length, 18);
        local.writeUInt32LE(body.length, 22);
        local.writeUInt16LE(nameBytes.length, 26);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE((3 << 8) | 30, 4);
        central.writeUInt16LE(10, 6);
        central.writeUInt16LE(dosTime, 12);
        central.writeUInt16LE(dosDate, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(body.length, 20);
        central.writeUInt32LE(body.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(((ZIP_UNIX_MODE[type] << 16) | (type === 'dir' ? 0x10 : 0)) >>> 0, 38);
        central.writeUInt32LE(offset, 42);

        locals.push(local, nameBytes, body);
        centrals.push(central, nameBytes);
        offset += local.length + nameBytes.length + body.length;
    }

    const centralDirectory = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(members.length, 8);
    end.writeUInt16LE(members.length, 10);
    end.writeUInt32LE(centralDirectory.length, 12);
    end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, centralDirectory, end]);
}

module.exports = { tarGz, zip };
