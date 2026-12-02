// HTTP-mode shutdown tests (RAK-15): --exit-on-stdin-close, /dev/null stdin, default behaviour, SIGTERM.
// Each test checks that the wrapper exits, the language server child is gone and the port is closed.
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const cli = path.resolve(__dirname, '..', 'dist', 'index.js');
const root = path.join(__dirname, 'data');
const isWindows = process.platform === 'win32';
const hasProc = fs.existsSync('/proc/self/stat');
const hasMkfifo = !isWindows && spawnSync('mkfifo', ['--version']).error === undefined;

async function freePort() {
    const s = net.createServer();
    s.listen(0, '127.0.0.1');
    await once(s, 'listening');
    const port = s.address().port;
    await new Promise(r => s.close(r));
    return port;
}

function portOpen(port) {
    return new Promise(resolve => {
        const sock = net.connect(port, '127.0.0.1');
        sock.once('connect', () => { sock.destroy(); resolve(true); });
        sock.once('error', () => resolve(false));
    });
}

/** All descendant PIDs of `pid` (Linux /proc only). */
function descendants(pid) {
    if (!hasProc) return [];
    const parent = new Map();
    for (const e of fs.readdirSync('/proc')) {
        if (!/^\d+$/.test(e)) continue;
        try {
            const stat = fs.readFileSync(`/proc/${e}/stat`, 'utf8');
            const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
            parent.set(Number(e), ppid);
        } catch { /* process ended */ }
    }
    const out = [];
    const walk = p => { for (const [c, pp] of parent) if (pp === p) { out.push(c); walk(c); } };
    walk(pid);
    return out;
}

function alive(pid) {
    try { process.kill(pid, 0); } catch { return false; }
    // a zombie still answers kill(0); treat it as gone
    try { return !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitGone(pids, ms = 5000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (!pids.some(alive)) return true;
        await sleep(100);
    }
    return !pids.some(alive);
}

/** Starts the CLI in HTTP mode and waits until indexing is done ("Press Ctrl+C"). */
async function startHttp(t, { stdin, args = [] }) {
    const port = await freePort();
    // IPC lets the test request a graceful SIGINT (same approach as connection.test.js).
    const wrapper = "process.argv = [process.execPath, ...process.argv.slice(1)]; process.on('message', () => process.emit('SIGINT')); require(process.argv[1]);";
    const child = spawn(process.execPath, ['-e', wrapper, cli, '--mcp-port', String(port), '--root', root, ...args], {
        stdio: [stdin, 'pipe', 'pipe', 'ipc']
    });
    child.stdout.resume();
    const state = { stderr: '' };
    child.stderr.on('data', d => { state.stderr += d; });
    const exited = once(child, 'exit');
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            if (child.connected) child.send('stop');
            await Promise.race([exited, sleep(8000)]);
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
    });
    const ready = Date.now() + 90000;
    while (!state.stderr.includes('Press Ctrl+C')) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`CLI exited early: ${state.stderr}`);
        if (Date.now() > ready) throw new Error(`CLI not ready: ${state.stderr}`);
        await sleep(200);
    }
    assert.ok(await portOpen(port), 'port should be open once ready');
    const lsPids = descendants(child.pid);
    if (hasProc) assert.ok(lsPids.length > 0, 'language server child not found');
    return { child, port, exited, state, lsPids };
}

async function assertStoppedCleanly(t, s, startedAt) {
    const [code, signal] = await Promise.race([
        s.exited,
        sleep(15000).then(() => { throw new Error(`wrapper did not exit: ${s.state.stderr}`); })
    ]);
    const ms = Date.now() - startedAt;
    assert.equal(signal, null, s.state.stderr);
    assert.equal(code, 0, s.state.stderr);
    assert.ok(await waitGone(s.lsPids), `language server still running: ${s.lsPids}`);
    assert.equal(await portOpen(s.port), false, 'port still open');
    const path_ = (s.state.stderr.match(/PHP language server (exited on [^\n]*|ignored [^\n]*)/) || [])[0];
    t.diagnostic(`stopped in ${ms} ms; ${path_ ?? 'no exit-path log'}`);
    return ms;
}

test('A: HTTP + --exit-on-stdin-close: closing a named-pipe stdin stops wrapper and language server',
    { timeout: 120000, skip: !hasMkfifo && 'mkfifo not available' }, async t => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dphp-'));
        const fifo = path.join(dir, 'stdin');
        spawnSync('mkfifo', [fifo]);
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        // open the read end without blocking, then the write end
        const rd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const wr = fs.openSync(fifo, fs.constants.O_WRONLY);
        const s = await startHttp(t, { stdin: rd, args: ['--exit-on-stdin-close'] });
        fs.closeSync(rd);
        const t0 = Date.now();
        fs.closeSync(wr); // EOF
        await assertStoppedCleanly(t, s, t0);
        assert.match(s.state.stderr, /stdin closed/);
    });

test('A2: HTTP + --exit-on-stdin-close: closing an anonymous pipe stdin stops the server', { timeout: 120000 }, async t => {
    const s = await startHttp(t, { stdin: 'pipe', args: ['--exit-on-stdin-close'] });
    const t0 = Date.now();
    s.child.stdin.end();
    await assertStoppedCleanly(t, s, t0);
});

test('B: HTTP + --exit-on-stdin-close with stdin=/dev/null keeps running; Ctrl+C still stops it', { timeout: 120000 }, async t => {
    const s = await startHttp(t, { stdin: 'ignore', args: ['--exit-on-stdin-close'] });
    await sleep(3000);
    assert.equal(s.child.exitCode, null, s.state.stderr);
    assert.ok(await portOpen(s.port));
    assert.match(s.state.stderr, /--exit-on-stdin-close ignored/);
    const t0 = Date.now();
    s.child.send('stop');
    await assertStoppedCleanly(t, s, t0);
});

test('C: HTTP without the flag keeps running when a pipe stdin closes (default unchanged)', { timeout: 120000 }, async t => {
    const s = await startHttp(t, { stdin: 'pipe' });
    s.child.stdin.end();
    await sleep(3000);
    assert.equal(s.child.exitCode, null, s.state.stderr);
    assert.ok(await portOpen(s.port));
    const t0 = Date.now();
    s.child.send('stop');
    await assertStoppedCleanly(t, s, t0);
});

test('E: HTTP: SIGTERM stops wrapper and language server',
    { timeout: 120000, skip: isWindows && 'SIGTERM is TerminateProcess on Windows' }, async t => {
        const s = await startHttp(t, { stdin: 'ignore' });
        const t0 = Date.now();
        s.child.kill('SIGTERM');
        await assertStoppedCleanly(t, s, t0);
    });
