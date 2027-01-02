/**
 * Unit tests for lib/storage.js — the JSON, SQLite and Durable Object storage
 * drivers.
 *
 * All three promise the same contract, so one set of tests runs against
 * each, every time in a fresh temp directory (or a fresh in-memory stand-in
 * for a Durable Object). Nothing here touches data/.
 *
 * Run with: node --test tests/unit/storage.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const createStorage = require('../../lib/storage');

/** A fresh, empty data directory under the OS temp dir. */
function tempDataDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'tracker-storage-'));
}

/** Every document a driver holds, as { key: document }. */
async function snapshot(driver) {
    const all = {};
    for (const key of await driver.keys()) all[key] = await driver.read(key, null);
    return all;
}

/** A Durable Object row holds at most 8 MB (Cloudflare's documented limit). */
const DURABLE_ROW_LIMIT = 8 * 1000 * 1000;

/**
 * A stand-in for a Durable Object's `ctx.storage`, on node:sqlite — the same
 * engine the real one runs, so the SQL is checked for real. It offers only
 * what the durable driver calls: `sql.exec(query, ...bindings)` returning a
 * cursor with `toArray()`, and `transactionSync(fn)`. Like the real thing it
 * refuses a value bigger than a row may hold.
 */
function fakeDurableStorage() {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(':memory:');
    return {
        sql: {
            exec(query, ...bindings) {
                for (const value of bindings) {
                    if (typeof value === 'string' && Buffer.byteLength(value) > DURABLE_ROW_LIMIT) {
                        throw new Error('string or blob too big: SQLITE_TOOBIG');
                    }
                }
                const rows = db.prepare(query).all(...bindings);
                return { toArray: () => rows };
            }
        },
        transactionSync(fn) {
            db.exec('BEGIN');
            try {
                const result = fn();
                db.exec('COMMIT');
                return result;
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        }
    };
}

/** A storage layer for a kind: on a temp data directory, or on a fake Durable Object. */
function layerFor(kind, dataDir) {
    return kind === 'durable'
        ? createStorage({ durable: fakeDurableStorage() })
        : createStorage({ DATA_DIR: dataDir });
}

for (const kind of ['json', 'sqlite', 'durable']) {
    describe(`${kind} driver`, () => {
        let dataDir;
        let layer;
        let driver;

        before(() => {
            dataDir = tempDataDir();
            layer = layerFor(kind, dataDir);
            driver = layer.open(kind);
        });

        after(() => {
            fs.rmSync(dataDir, { recursive: true, force: true });
        });

        it('reports its kind', () => {
            assert.strictEqual(driver.kind, kind);
        });

        it('returns the default for a missing document', async () => {
            assert.deepStrictEqual(await driver.read('work/tasks'), []);
            assert.deepStrictEqual(await driver.read('work/notes', { content: '' }), { content: '' });
            assert.strictEqual(await driver.read('profiles', null), null);
        });

        it('round-trips a written document', async () => {
            const doc = [{ id: 'a1', title: 'Ünïcode — fine', tags: ['x'], nested: { n: 1, b: false } }];
            await driver.write('work/tasks', doc);
            assert.deepStrictEqual(await driver.read('work/tasks'), doc);
        });

        it('replaces a document on a second write', async () => {
            await driver.write('work/notes', { content: 'first' });
            await driver.write('work/notes', { content: 'second' });
            assert.deepStrictEqual(await driver.read('work/notes'), { content: 'second' });
        });

        it('survives many writes of one document in the same millisecond', async () => {
            const docs = Array.from({ length: 50 }, (_, i) => ({ i, pad: 'x'.repeat(i * 500) }));
            await Promise.all(docs.map(doc => driver.write('p1/burst', doc)));
            const saved = await driver.read('p1/burst', null);
            assert.deepStrictEqual(saved, docs[saved.i]);
            await driver.remove('p1/burst');
        });

        it('reports whether a document exists', async () => {
            assert.strictEqual(await driver.exists('work/tasks'), true);
            assert.strictEqual(await driver.exists('work/epics'), false);
        });

        it('removes a document, and removing a missing one is fine', async () => {
            await driver.write('work/epics', []);
            await driver.remove('work/epics');
            assert.strictEqual(await driver.exists('work/epics'), false);
            await assert.doesNotReject(driver.remove('work/epics'));
        });

        it('lists global and profile keys, but not install.json', async () => {
            await driver.write('profiles', [{ alias: 'work' }]);
            await driver.write('ai-config', { configs: [] }, { private: true });
            await driver.write('home/tasks', []);
            layer.writeInstall(kind);

            const keys = (await driver.keys()).sort();
            assert.deepStrictEqual(keys, ['ai-config', 'home/tasks', 'profiles', 'work/notes', 'work/tasks']);
        });

        it('renames a profile, moving all of its documents', async () => {
            await driver.renameProfile('home', 'personal');
            assert.strictEqual(await driver.exists('home/tasks'), false);
            assert.strictEqual(await driver.exists('personal/tasks'), true);
            assert.ok(!(await driver.keys()).some(key => key.startsWith('home/')));
        });

        it('removes a profile, leaving the others alone', async () => {
            await driver.removeProfile('personal');
            const keys = await driver.keys();
            assert.ok(!keys.some(key => key.startsWith('personal/')));
            assert.ok(keys.includes('work/tasks'));
        });

        it('rejects keys that are not keys', async () => {
            for (const bad of ['../x', 'a/b/c', 'work/Tasks.json', '', 'work/', '/tasks', 'wo rk/tasks']) {
                await assert.rejects(driver.read(bad), /Invalid storage key/, `read ${JSON.stringify(bad)}`);
                await assert.rejects(driver.write(bad, []), /Invalid storage key/, `write ${JSON.stringify(bad)}`);
            }
            await assert.rejects(driver.renameProfile('work', '../x'), /Invalid storage key/);
            await assert.rejects(driver.removeProfile('../x'), /Invalid storage key/);
        });
    });
}

describe('json driver — on disk', () => {
    let dataDir;
    let driver;

    before(() => {
        dataDir = tempDataDir();
        driver = createStorage({ DATA_DIR: dataDir }).open('json');
    });

    after(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('keeps a private document owner-only', async () => {
        await driver.write('ai-config', { configs: [] }, { private: true });
        const mode = fs.statSync(path.join(dataDir, 'ai-config.json')).mode & 0o777;
        assert.strictEqual(mode, 0o600);
    });

    it('never has a private document readable by others, not even while writing', async (t) => {
        const modes = [];
        const writeFile = fs.promises.writeFile;
        t.mock.method(fs.promises, 'writeFile', async (file, ...rest) => {
            await writeFile(file, ...rest);
            modes.push(fs.statSync(file).mode & 0o077);
        });
        await driver.write('ai-config', { configs: [{ apiKey: 'secret' }] }, { private: true });
        assert.deepStrictEqual(modes, [0]);
    });

    it('removes the profile directory with its documents and stray temp files', async () => {
        await driver.write('gone/tasks', []);
        fs.writeFileSync(path.join(dataDir, 'gone', 'tasks.json.123.456.tmp'), '[');
        await driver.removeProfile('gone');
        assert.strictEqual(fs.existsSync(path.join(dataDir, 'gone')), false);
    });
});

describe('sqlite driver — on disk', () => {
    it('keeps the database file owner-only', () => {
        const dataDir = tempDataDir();
        try {
            createStorage({ DATA_DIR: dataDir }).open('sqlite');
            const mode = fs.statSync(path.join(dataDir, 'tracker.db')).mode & 0o777;
            assert.strictEqual(mode, 0o600);
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });

    // A prepared statement does not keep its database alive. If the driver
    // lost its reference to the database, the first garbage collection would
    // finalize every statement. Needs --expose-gc, so it runs in a child.
    it('survives garbage collection', () => {
        const dataDir = tempDataDir();
        const script = `
            const driver = require(${JSON.stringify(require.resolve('../../lib/storage'))})
                ({ DATA_DIR: ${JSON.stringify(dataDir)} }).open('sqlite');
            (async () => {
                await driver.write('profiles', [1]);
                for (let i = 0; i < 3; i++) {
                    global.gc();
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                process.stdout.write(JSON.stringify(await driver.read('profiles')));
            })();
        `;
        try {
            const out = execFileSync(process.execPath, ['--expose-gc', '--no-warnings', '-e', script], { encoding: 'utf8' });
            assert.strictEqual(out, '[1]');
        } finally {
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
});

describe('durable driver — row limit', () => {
    let driver;
    let durable;

    before(() => {
        durable = fakeDurableStorage();
        driver = createStorage({ durable }).open('durable');
    });

    it('the fake refuses a value over the row limit, as the real one does', () => {
        assert.throws(
            () => durable.sql.exec('SELECT ? AS v', 'x'.repeat(DURABLE_ROW_LIMIT + 1)),
            /too big/
        );
    });

    it('round-trips a document too big for one row', async () => {
        // 9 MB of ASCII plus 9 MB of 4-byte emoji: several parts, and the
        // odd-length key puts a surrogate pair across a part boundary.
        const doc = { ab: 'x'.repeat(9_000_000) + '😀'.repeat(2_250_000) };
        await driver.write('work/archived-tasks', doc);
        assert.deepStrictEqual(await driver.read('work/archived-tasks'), doc);
        assert.strictEqual(await driver.exists('work/archived-tasks'), true);
    });

    it('does not list a part as a document', async () => {
        assert.deepStrictEqual(await driver.keys(), ['work/archived-tasks']);
        const rows = durable.sql.exec('SELECT name FROM documents').toArray();
        assert.ok(rows.length > 1, 'stored as more than one row');
    });

    it('drops the old parts when the document shrinks', async () => {
        await driver.write('work/archived-tasks', []);
        assert.deepStrictEqual(await driver.read('work/archived-tasks'), []);
        assert.strictEqual(durable.sql.exec('SELECT name FROM documents').toArray().length, 1);
    });

    it('moves and removes the parts with the profile, and with the document', async () => {
        const doc = { content: 'y'.repeat(5_000_000) };
        await driver.write('work/notes', doc);
        await driver.renameProfile('work', 'home');
        assert.deepStrictEqual(await driver.read('home/notes'), doc);

        await driver.remove('home/notes');
        assert.strictEqual(await driver.exists('home/notes'), false);
        assert.strictEqual(durable.sql.exec("SELECT name FROM documents WHERE name GLOB 'notes*'").toArray().length, 0);

        await driver.write('home/notes', doc);
        await driver.removeProfile('home');
        assert.deepStrictEqual(durable.sql.exec('SELECT name FROM documents').toArray(), []);
    });
});

describe('durable layer — installing on Cloudflare', () => {
    it('offers one kind, records nothing, and reports no install record', () => {
        const layer = createStorage({ durable: fakeDurableStorage() });
        assert.deepStrictEqual(layer.KINDS, ['durable']);
        assert.strictEqual(layer.isAvailable('durable'), true);
        assert.strictEqual(layer.isAvailable('json'), false);
        assert.throws(() => layer.open('json'), /Unknown storage kind/);
        assert.doesNotThrow(() => layer.writeInstall('durable'));
        assert.strictEqual(layer.readInstall(), null);
        assert.doesNotThrow(() => layer.removeInstall());
    });
});

describe('install record', () => {
    let dataDir;
    let layer;

    before(() => {
        dataDir = tempDataDir();
        layer = createStorage({ DATA_DIR: dataDir });
    });

    after(() => {
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('is null when the install predates it', () => {
        assert.strictEqual(layer.readInstall(), null);
    });

    it('records the chosen kind', () => {
        layer.writeInstall('sqlite');
        const install = layer.readInstall();
        assert.strictEqual(install.storage, 'sqlite');
        assert.ok(!Number.isNaN(Date.parse(install.installedAt)));
    });

    it('refuses an unknown kind, written or read', () => {
        assert.throws(() => layer.writeInstall('mongo'), /Unknown storage kind/);
        fs.writeFileSync(path.join(dataDir, 'install.json'), JSON.stringify({ storage: 'mongo' }));
        assert.throws(() => layer.readInstall(), /unknown storage kind/);
        assert.throws(() => layer.open('mongo'), /Unknown storage kind/);
    });

    it('is removed by removeInstall, which an absent record does not mind', () => {
        layer.writeInstall('json');
        layer.removeInstall();
        assert.strictEqual(layer.readInstall(), null);
        assert.doesNotThrow(() => layer.removeInstall());
    });

    it('knows which kinds this Node can run', () => {
        assert.strictEqual(layer.isAvailable('json'), true);
        assert.strictEqual(layer.isAvailable('sqlite'), require('node:module').isBuiltin('node:sqlite'));
        assert.strictEqual(layer.isAvailable('mongo'), false);
    });
});

describe('copyAll', () => {
    const dirs = [];

    after(() => {
        for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
    });

    it('copies json to sqlite and back with identical documents', async () => {
        const firstDir = tempDataDir();
        const secondDir = tempDataDir();
        dirs.push(firstDir, secondDir);

        const firstLayer = createStorage({ DATA_DIR: firstDir });
        const json = firstLayer.open('json');
        await json.write('profiles', [{ id: 'p1', alias: 'work' }, { id: 'p2', alias: 'home' }]);
        await json.write('ai-config', { configs: [{ apiKey: 'secret' }] }, { private: true });
        await json.write('work/tasks', [{ id: 't1', title: 'One', log: [{ at: 'x' }] }]);
        await json.write('work/notes', { content: 'line\nbreak' });
        await json.write('home/epics', []);
        const original = await snapshot(json);

        const sqlite = firstLayer.open('sqlite');
        assert.strictEqual(await firstLayer.copyAll(json, sqlite), 5);
        assert.deepStrictEqual(await snapshot(sqlite), original);
        // The source is a backup: copying never changes it.
        assert.deepStrictEqual(await snapshot(json), original);

        const back = createStorage({ DATA_DIR: secondDir }).open('json');
        assert.strictEqual(await firstLayer.copyAll(sqlite, back), 5);
        assert.deepStrictEqual(await snapshot(back), original);
        const mode = fs.statSync(path.join(secondDir, 'ai-config.json')).mode & 0o777;
        assert.strictEqual(mode, 0o600, 'ai-config stays private after the copy');
    });
});
