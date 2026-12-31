/**
 * Tests for where the data lives: DATA_DIR, a `.data-folder` file, or data/.
 *
 * The start-up test copies the app into a temp folder, so no `.data-folder` is
 * ever written into this checkout. No running server needed.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveDataDir } = require('../../lib/storage');

const ROOT = path.join(__dirname, '..', '..');

/** A port nothing is listening on. */
function freePort() {
    return new Promise((resolve, reject) => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = probe.address();
            probe.close(() => resolve(port));
        });
        probe.on('error', reject);
    });
}

describe('Data folder — which one', () => {
    let root;

    before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-root-')); });
    after(() => { fs.rmSync(root, { recursive: true, force: true }); });

    const withFile = (text, env = {}) => {
        fs.writeFileSync(path.join(root, '.data-folder'), text);
        return resolveDataDir(root, env);
    };

    it('is data/ without a .data-folder file', () => {
        assert.strictEqual(resolveDataDir(root, {}), path.join(root, 'data'));
    });

    it('is the path on the first line of .data-folder', () => {
        const elsewhere = path.join(os.tmpdir(), 'elsewhere');
        assert.strictEqual(withFile(`${elsewhere}\nsecond line\n`), elsewhere);
        assert.strictEqual(withFile(`  ${elsewhere}  \r\n`), elsewhere);
    });

    it('takes ~/ as the home folder and a relative path from the project', () => {
        assert.strictEqual(withFile('~/boards/one\n'), path.join(os.homedir(), 'boards', 'one'));
        assert.strictEqual(withFile('../shared\n'), path.resolve(root, '../shared'));
    });

    it('ignores an empty file', () => {
        assert.strictEqual(withFile(''), path.join(root, 'data'));
        assert.strictEqual(withFile('\n'), path.join(root, 'data'));
    });

    it('lets DATA_DIR win', () => {
        const dir = path.join(os.tmpdir(), 'from-env');
        assert.strictEqual(withFile('somewhere\n', { DATA_DIR: dir }), dir);
    });

    it('stops rather than fall back when the file cannot be read', () => {
        fs.rmSync(path.join(root, '.data-folder'), { force: true });
        fs.mkdirSync(path.join(root, '.data-folder'));
        assert.throws(() => resolveDataDir(root, {}));
        fs.rmdirSync(path.join(root, '.data-folder'));
    });
});

describe('Data folder — a server started with .data-folder', () => {
    let temp, child, base;

    before(async () => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-app-'));
        const app = path.join(temp, 'app');
        fs.mkdirSync(app);
        for (const entry of ['server.js', 'mini-server.js', 'package.json', 'lib', 'public']) {
            fs.cpSync(path.join(ROOT, entry), path.join(app, entry), { recursive: true });
        }
        fs.writeFileSync(path.join(app, '.data-folder'), '../kept-outside\n');

        const port = await freePort();
        const env = { ...process.env, PORT: String(port), RATE_LIMIT_DISABLED: '1' };
        delete env.DATA_DIR;
        child = spawn(process.execPath, [path.join(app, 'server.js')], { env, stdio: 'ignore' });
        base = `http://127.0.0.1:${port}`;
        for (let attempt = 0; ; attempt++) {
            try {
                await fetch(`${base}/api/install`);
                break;
            } catch (err) {
                if (attempt > 100) throw err;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
    });
    after(async () => {
        child.kill();
        await new Promise(resolve => child.once('exit', resolve));
        fs.rmSync(temp, { recursive: true, force: true });
    });

    it('keeps everything there, and nothing in the project', async () => {
        const res = await fetch(`${base}/api/install`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileName: 'Home', storage: 'json' })
        });
        assert.strictEqual(res.status, 201);
        assert.ok(fs.existsSync(path.join(temp, 'kept-outside', 'profiles.json')));
        assert.ok(!fs.existsSync(path.join(temp, 'app', 'data')));
    });
});

describe('Data folder — warnings at start', () => {
    const running = [];
    let temp, dataDir;

    before(() => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-warn-'));
        dataDir = path.join(temp, 'not-there');
    });
    after(async () => {
        for (const server of running) await server.stop();
        fs.rmSync(temp, { recursive: true, force: true });
    });

    /** Starts a server and waits until it listens; `log()` is all it printed. */
    async function start() {
        const port = await freePort();
        const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
            env: { ...process.env, DATA_DIR: dataDir, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe']
        });
        let output = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
        const server = {
            base: `http://127.0.0.1:${port}`,
            log: () => output,
            stop: () => new Promise(resolve => { child.once('exit', resolve); child.kill(); })
        };
        running.push(server);
        await waitFor(() => output.includes('server running at'));
        return server;
    }

    async function waitFor(isTrue) {
        for (let attempt = 0; !isTrue(); attempt++) {
            assert.ok(attempt < 100, 'waited too long');
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }

    it('say that a named folder is missing, then that two servers share one', async () => {
        const first = await start();
        assert.match(first.log(), /does not exist/);
        const state = async () => (await (await fetch(`${first.base}/api/install`)).json()).dataFolderMissing;
        assert.strictEqual(await state(), true);
        await fetch(`${first.base}/api/install`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ profileName: 'Home', storage: 'json' })
        });
        assert.strictEqual(await state(), false);
        await waitFor(() => fs.existsSync(path.join(dataDir, 'server.pid')));

        const second = await start();
        await waitFor(() => /Another server \(process \d+\)/.test(second.log()));
        assert.doesNotMatch(second.log(), /does not exist/);

        for (const server of running.splice(0)) await server.stop();
        const alone = await start();
        await fetch(`${alone.base}/api/install`);
        assert.doesNotMatch(alone.log(), /Another server/, 'the last one has stopped');
    });
});
