'use strict';

// Runs an upload script against a local HTTP server standing in for PRISM and
// returns everything observable: the requests, the step outputs, the log and
// the retry waits.

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

function listen(server) {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function finished(child) {
    return new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', status => resolve({ status, stdout, stderr }));
    });
}

function parseOutputs(text) {
    return Object.fromEntries(text.split('\n').filter(Boolean).map(line => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
    }));
}

// argv: the command to run. env: added to the script's environment, with
// {API} replaced by the stub's base URL. respond(request, index) returns
// { status, body } for the index-th request, or { drop: true } to close the
// connection without answering.
async function runAgainstStub({ argv, env = {}, respond = () => ({ status: 200 }) }) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-prism-'));
    const requests = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
            const request = {
                method: req.method,
                url: req.url,
                authorization: req.headers.authorization,
                contentType: req.headers['content-type'],
                filename: req.headers['x-filename'],
                body: Buffer.concat(chunks).toString('latin1'),
            };
            requests.push(request);
            const { status = 200, body = '', drop = false } = respond(request, requests.length - 1);
            if (drop) {
                req.socket.destroy();
                return;
            }
            res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
            res.end(body);
        });
    });

    try {
        const api = `http://127.0.0.1:${await listen(server)}/api`;
        const bin = path.join(scratch, 'bin');
        const sleepLog = path.join(scratch, 'sleeps');
        const outputFile = path.join(scratch, 'github-output');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'sleep'), `#!/bin/sh\necho "$1" >> '${sleepLog}'\n`, { mode: 0o755 });
        fs.writeFileSync(sleepLog, '');
        fs.writeFileSync(outputFile, '');

        const resolved = Object.fromEntries(
            Object.entries(env).map(([key, value]) => [key, value.replaceAll('{API}', api)])
        );
        // A glob sorts by the locale's collation, which orders "." and "_"
        // differently on macOS and Linux; pinning it fixes the upload order.
        const child = spawn(argv[0], argv.slice(1), {
            env: {
                LC_ALL: 'C',
                PATH: `${bin}${path.delimiter}${process.env.PATH}`,
                HOME: process.env.HOME,
                TMPDIR: scratch,
                GITHUB_OUTPUT: outputFile,
                ...resolved,
            },
        });
        const result = await finished(child);
        return {
            ...result,
            api,
            requests,
            outputs: parseOutputs(fs.readFileSync(outputFile, 'utf8')),
            sleeps: fs.readFileSync(sleepLog, 'utf8').split('\n').filter(Boolean),
        };
    } finally {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

module.exports = { runAgainstStub };
