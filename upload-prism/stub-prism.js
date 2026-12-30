'use strict';

// Runs an upload script against a local HTTP server standing in for PRISM and
// returns everything observable: the requests, the step outputs, the log and
// the retry waits.

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

function hasTools(...names) {
    return names.every(name => spawnSync('sh', ['-c', `command -v ${name}`]).status === 0);
}

// A composite step's env as the runner would build it: each `${{ inputs.x }}`
// becomes that input's value and anything else is passed through as written.
function stepEnv(step, inputs) {
    return Object.fromEntries(Object.entries(step.env).map(([name, value]) => {
        const input = value.match(/^\$\{\{ inputs\.(\w+) \}\}$/);
        return [name, input ? inputs[input[1]] : value];
    }));
}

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

// Records each request a server receives and answers it with respond.
function recording(requests, respond, context) {
    return http.createServer((req, res) => {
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
            const { status = 201, body = '', headers = {}, drop = false, truncated = false } = respond(request, requests.length - 1, context);
            if (drop) {
                req.socket.destroy();
                return;
            }
            if (truncated) {
                res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) + 64 });
                res.write(body, () => req.socket.destroy());
                return;
            }
            res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close', ...headers });
            res.end(body);
        });
    });
}

// argv: the command to run. env: added to the script's environment, with
// {API} replaced by the stub's base URL. respond(request, index, { elsewhere })
// returns { status, body, headers } for the index-th request, or
// { drop: true } to close the connection without answering, or
// { status, body, truncated: true } to close it after the headers and a body
// shorter than the length they declare. elsewhere is the
// base URL of a second origin, which answers 201 and whose requests come back
// as elsewhereRequests. tools: { name: body } puts a shell script in front of
// each named tool; the body runs with the tool's arguments, "$REAL" is the tool
// it stands in for and "$0.calls" is a file it may count its calls in. A body
// that does not exit hands over to the real tool.
async function runAgainstStub({ argv, env = {}, respond = () => ({ status: 201 }), tools = {} }) {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stub-prism-'));
    const requests = [];
    const elsewhereRequests = [];
    const context = {};
    const server = recording(requests, respond, context);
    const second = recording(elsewhereRequests, () => ({ status: 201 }), context);

    try {
        const api = `http://127.0.0.1:${await listen(server)}/api`;
        context.elsewhere = `http://127.0.0.1:${await listen(second)}/api`;
        const bin = path.join(scratch, 'bin');
        const sleepLog = path.join(scratch, 'sleeps');
        const outputFile = path.join(scratch, 'github-output');
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, 'sleep'), `#!/bin/sh\necho "$1" >> '${sleepLog}'\n`, { mode: 0o755 });
        fs.writeFileSync(sleepLog, '');
        for (const [name, body] of Object.entries(tools)) {
            const real = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
            fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nREAL='${real}'\n${body}\nexec "$REAL" "$@"\n`, { mode: 0o755 });
        }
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
            elsewhereRequests,
            outputs: parseOutputs(fs.readFileSync(outputFile, 'utf8')),
            sleeps: fs.readFileSync(sleepLog, 'utf8').split('\n').filter(Boolean),
        };
    } finally {
        await Promise.all([server, second].map(each => new Promise(resolve => each.close(resolve))));
        fs.rmSync(scratch, { recursive: true, force: true });
    }
}

module.exports = { runAgainstStub, hasTools, stepEnv };
