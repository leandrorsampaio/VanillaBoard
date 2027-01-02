/**
 * Storage — where documents live, and the only code that knows.
 *
 * Every store in this app is a whole JSON document addressed by a key:
 * `profiles`, `ai-config`, or `{alias}/{name}` (`work/tasks`). The server reads
 * a document, changes it, and writes it back; it never asks how it is kept.
 *
 * Three drivers answer the same calls — `exists`, `read`, `write`, `remove`,
 * `keys`, `renameProfile`, `removeProfile`, `close` — and carry their `kind`:
 *
 *   json    — one file per document, `data/{key}.json`. Hand-editable, and the
 *             format every install before v2.62.0 already has.
 *   sqlite  — one row per document in `data/tracker.db`, through Node's
 *             built-in `node:sqlite`. No dependency, but needs Node 22.13+.
 *   durable — the same table, in a Cloudflare Durable Object's own SQLite
 *             storage. The only kind on Cloudflare, where there is no disk.
 *
 * Locally, which one runs is recorded in `data/install.json`; an install that
 * predates that file is a JSON install, so it keeps working untouched. On
 * Cloudflare nothing is recorded: the kind is fixed, and the install is the
 * `profiles` document existing.
 *
 * Attachments are not documents and are not stored here — see
 * `lib/attachments.js`. A driver's `renameProfile` / `removeProfile` move or
 * drop a profile's documents only.
 *
 * @param {Object} deps - One of the two:
 * @param {string} [deps.DATA_DIR] - Root data directory (Node).
 * @param {Object} [deps.durable] - A Durable Object's `ctx.storage` (Cloudflare).
 * @returns {Object} `open`, `isAvailable`, `readInstall`, `writeInstall`,
 *   `removeInstall`, `copyAll`, `parseKey`, `KINDS`.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

/**
 * The SQL both SQLite-backed drivers run: one row per document, keyed by
 * profile ('' for a global document, so the pair is always a usable primary
 * key) and name.
 */
const SQL = {
    createTable: `
        CREATE TABLE IF NOT EXISTS documents (
            profile    TEXT NOT NULL,
            name       TEXT NOT NULL,
            body       TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            PRIMARY KEY (profile, name)
        )
    `,
    selectBody: 'SELECT body FROM documents WHERE profile = ? AND name = ?',
    upsert: `
        INSERT INTO documents (profile, name, body, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (profile, name) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at
    `,
    deleteOne: 'DELETE FROM documents WHERE profile = ? AND name = ?',
    deleteProfile: 'DELETE FROM documents WHERE profile = ?',
    moveProfile: 'UPDATE documents SET profile = ? WHERE profile = ?',
    selectKeys: 'SELECT profile, name FROM documents ORDER BY profile, name',
    // Durable only — a document too big for one row continues in rows named
    // `{name}#0001`, `{name}#0002`… (see openDurable). Ordered by name, the
    // head row comes first and the parts follow in order.
    selectParts: 'SELECT body FROM documents WHERE profile = ? AND (name = ? OR name GLOB ?) ORDER BY name',
    deleteParts: 'DELETE FROM documents WHERE profile = ? AND name GLOB ?'
};

/**
 * Most UTF-16 code units one durable row holds. A Durable Object row is
 * capped at 8 MB, and a code unit is at most 3 bytes of UTF-8, so a part
 * this long is at most 6 MiB — under the cap whatever it contains.
 */
const DURABLE_PART_LENGTH = 2 * 1024 * 1024;

/**
 * Where this install's data lives: the DATA_DIR variable, else the path on the
 * first line of a `.data-folder` file in the project root (`~/` is the home
 * folder, a relative path starts at the project root, an empty line is
 * ignored), else `data/` in the project root. Reads only.
 * @param {string} rootDir - The project root.
 * @param {Object} [env] - The environment variables.
 * @returns {string} An absolute path.
 */
function resolveDataDir(rootDir, env = process.env) {
    if (env.DATA_DIR) return path.resolve(env.DATA_DIR);
    let line = '';
    try {
        line = fs.readFileSync(path.join(rootDir, '.data-folder'), 'utf8').split('\n')[0].trim();
    } catch (error) {
        // Anything but "no such file" stops the start: falling back would show
        // an empty board in place of the real one.
        if (error.code !== 'ENOENT') throw error;
    }
    if (!line) return path.join(rootDir, 'data');
    if (line.startsWith('~/')) return path.join(os.homedir(), line.slice(2));
    return path.resolve(rootDir, line);
}

module.exports = function createStorage({ DATA_DIR, durable }) {

    /** The storage kinds a user can choose between. On Cloudflare there is no choice. */
    const KINDS = durable ? ['durable'] : ['json', 'sqlite'];

    const INSTALL_FILE = DATA_DIR && path.join(DATA_DIR, 'install.json');
    const SQLITE_FILE = DATA_DIR && path.join(DATA_DIR, 'tracker.db');

    /**
     * A key is an optional profile alias plus a document name. Aliases are
     * camelCase alphanumerics (see `resolveProfile`); names are fixed strings
     * from this codebase. Checked on every call so a key can never become a
     * path outside the data directory, whatever built it.
     */
    const KEY_REGEX = /^(?:([a-zA-Z0-9]+)\/)?([a-z][a-z-]*)$/;

    /**
     * Splits a key into its profile ('' for a global document) and name.
     * Exported too, so a key from outside (a backup being imported) can be
     * held to the same rules before it reaches a driver.
     * @param {string} key
     * @returns {{profile: string, name: string}}
     */
    function parseKey(key) {
        const match = KEY_REGEX.exec(key);
        if (!match) throw new Error(`Invalid storage key: ${key}`);
        return { profile: match[1] || '', name: match[2] };
    }

    // ===========================================
    // JSON driver — one file per document
    // ===========================================

    function openJson() {
        // Makes every temp file name unique. Process and millisecond are not
        // enough: two writes of one document in the same millisecond would
        // share the file, and one could rename the other's half-written bytes
        // into place.
        let tempCounter = 0;

        const fileFor = (key) => {
            const { profile, name } = parseKey(key);
            return path.join(DATA_DIR, profile, `${name}.json`);
        };

        async function exists(key) {
            try {
                await fsp.access(fileFor(key));
                return true;
            } catch {
                return false;
            }
        }

        async function read(key, defaultValue = []) {
            try {
                return JSON.parse(await fsp.readFile(fileFor(key), 'utf8'));
            } catch (error) {
                if (error.code === 'ENOENT') return defaultValue;
                throw error;
            }
        }

        /**
         * Atomic write: to a temp file, then rename into place. POSIX rename is
         * atomic on one filesystem, so the document is either the old contents
         * or the new — never partial or empty — even if the process is killed.
         * Two documents are still two writes; nothing here spans them.
         */
        async function write(key, data, opts = {}) {
            const filePath = fileFor(key);
            await fsp.mkdir(path.dirname(filePath), { recursive: true });
            const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${++tempCounter}.tmp`;
            try {
                // Owner-only from the first byte: restricting it afterwards
                // would leave a moment in which others can read it.
                await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2), {
                    encoding: 'utf8',
                    mode: opts.private ? 0o600 : 0o666
                });
                await fsp.rename(tmpPath, filePath);
            } catch (err) {
                try { await fsp.unlink(tmpPath); } catch { /* rename never ran */ }
                throw err;
            }
        }

        async function remove(key) {
            await fsp.rm(fileFor(key), { force: true });
        }

        async function keys() {
            const found = [];
            const collect = async (dir, prefix) => {
                let entries;
                try {
                    entries = await fsp.readdir(dir, { withFileTypes: true });
                } catch {
                    return;
                }
                for (const entry of entries) {
                    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                    const key = prefix + entry.name.slice(0, -'.json'.length);
                    if (KEY_REGEX.test(key)) found.push(key);
                }
            };

            await collect(DATA_DIR, '');
            let dirs = [];
            try {
                dirs = await fsp.readdir(DATA_DIR, { withFileTypes: true });
            } catch { /* no data directory yet */ }
            for (const dir of dirs) {
                if (dir.isDirectory() && /^[a-zA-Z0-9]+$/.test(dir.name)) {
                    await collect(path.join(DATA_DIR, dir.name), `${dir.name}/`);
                }
            }
            // install.json says which driver runs; it is not a document.
            return found.filter(key => key !== 'install');
        }

        /**
         * Renames the profile's directory. Its attachments live in the same
         * directory, so they move with it — the attachments module finds
         * nothing left to do afterwards.
         */
        async function renameProfile(oldAlias, newAlias) {
            parseKey(`${oldAlias}/x`);
            parseKey(`${newAlias}/x`);
            await fsp.rename(path.join(DATA_DIR, oldAlias), path.join(DATA_DIR, newAlias));
        }

        /**
         * Drops the profile's documents, and any temp file a killed write left
         * beside them. The directory goes too once nothing else is in it — the
         * attachments module removes it otherwise, after its own files.
         */
        async function removeProfile(alias) {
            parseKey(`${alias}/x`);
            for (const key of await keys()) {
                if (key.startsWith(`${alias}/`)) await remove(key);
            }
            const profileDir = path.join(DATA_DIR, alias);
            let entries = [];
            try {
                entries = await fsp.readdir(profileDir, { withFileTypes: true });
            } catch { /* no directory: nothing was ever written */ }
            for (const entry of entries) {
                if (entry.isFile() && /\.json\.\d+\.\d+(\.\d+)?\.tmp$/.test(entry.name)) {
                    await fsp.rm(path.join(profileDir, entry.name), { force: true });
                }
            }
            try { await fsp.rmdir(profileDir); } catch { /* absent, or attachments remain */ }
        }

        /** Nothing is held open between calls. */
        async function close() {}

        return { kind: 'json', exists, read, write, remove, keys, renameProfile, removeProfile, close };
    }

    // ===========================================
    // SQLite driver — one row per document
    // ===========================================

    function openSqlite() {
        let DatabaseSync;
        try {
            ({ DatabaseSync } = require('node:sqlite'));
        } catch {
            throw new Error(
                `SQLite storage needs Node 22.13 or newer (this is ${process.version}). ` +
                'Upgrade Node, or switch this install back to JSON storage.'
            );
        }

        fs.mkdirSync(DATA_DIR, { recursive: true });
        const db = new DatabaseSync(SQLITE_FILE);
        // The database holds everything, the AI key included: owner-only.
        fs.chmodSync(SQLITE_FILE, 0o600);

        db.exec(SQL.createTable);

        const selectBody = db.prepare(SQL.selectBody);
        const upsert = db.prepare(SQL.upsert);
        const deleteOne = db.prepare(SQL.deleteOne);
        const deleteProfile = db.prepare(SQL.deleteProfile);
        const moveProfile = db.prepare(SQL.moveProfile);
        const selectKeys = db.prepare(SQL.selectKeys);

        // The driver is synchronous underneath; the methods are async so both
        // drivers are called the same way.

        async function exists(key) {
            const { profile, name } = parseKey(key);
            return selectBody.get(profile, name) !== undefined;
        }

        async function read(key, defaultValue = []) {
            const { profile, name } = parseKey(key);
            const row = selectBody.get(profile, name);
            return row === undefined ? defaultValue : JSON.parse(row.body);
        }

        /** `opts.private` needs nothing here: the whole database is owner-only. */
        async function write(key, data) {
            const { profile, name } = parseKey(key);
            upsert.run(profile, name, JSON.stringify(data), new Date().toISOString());
        }

        async function remove(key) {
            const { profile, name } = parseKey(key);
            deleteOne.run(profile, name);
        }

        async function keys() {
            return selectKeys.all().map(row => (row.profile ? `${row.profile}/${row.name}` : row.name));
        }

        async function renameProfile(oldAlias, newAlias) {
            parseKey(`${oldAlias}/x`);
            parseKey(`${newAlias}/x`);
            moveProfile.run(newAlias, oldAlias);
        }

        async function removeProfile(alias) {
            parseKey(`${alias}/x`);
            deleteProfile.run(alias);
        }

        /**
         * Closes the database. Also what keeps it alive: a prepared statement
         * does not hold its database, so if no method referred to `db` it
         * could be garbage-collected and every statement finalized under us.
         */
        async function close() {
            db.close();
        }

        return { kind: 'sqlite', exists, read, write, remove, keys, renameProfile, removeProfile, close };
    }

    // ===========================================
    // Durable driver — the same table, in a Durable Object
    // ===========================================

    /**
     * The SQLite driver's table and statements, run through a Durable
     * Object's `ctx.storage.sql` instead of `node:sqlite`.
     *
     * One difference: a Durable Object caps a row at 8 MB, and a document is
     * one JSON string. Rather than let a long-lived document (archived tasks,
     * say) one day fail to save, a long body is cut into parts —
     * the head row under the document's own name, the rest under
     * `{name}#0001`, `{name}#0002`… `#` cannot appear in a key, so `keys()`
     * never mistakes a part for a document, and a profile rename or delete
     * carries the parts with it.
     */
    function openDurable() {
        const { sql } = durable;
        sql.exec(SQL.createTable);

        // Read the cursor before returning: it is not a snapshot across awaits.
        const all = (query, ...bindings) => sql.exec(query, ...bindings).toArray();

        /**
         * Cuts a body into parts of at most DURABLE_PART_LENGTH, never
         * between the two halves of a surrogate pair — SQLite would store
         * each lone half as U+FFFD.
         * @param {string} text
         * @returns {string[]}
         */
        function split(text) {
            const parts = [];
            let start = 0;
            while (start < text.length || parts.length === 0) {
                let end = Math.min(start + DURABLE_PART_LENGTH, text.length);
                const last = text.charCodeAt(end - 1);
                if (end < text.length && last >= 0xD800 && last <= 0xDBFF) end--;
                parts.push(text.slice(start, end));
                start = end;
            }
            return parts;
        }

        async function exists(key) {
            const { profile, name } = parseKey(key);
            return all(SQL.selectBody, profile, name).length > 0;
        }

        async function read(key, defaultValue = []) {
            const { profile, name } = parseKey(key);
            const rows = all(SQL.selectParts, profile, name, `${name}#*`);
            return rows.length === 0 ? defaultValue : JSON.parse(rows.map(row => row.body).join(''));
        }

        /**
         * One transaction, so a reader never sees new parts behind an old head.
         * `opts.private` needs nothing: the Durable Object is reachable only
         * through this Worker.
         */
        async function write(key, data) {
            const { profile, name } = parseKey(key);
            const [head, ...rest] = split(JSON.stringify(data));
            const now = new Date().toISOString();
            durable.transactionSync(() => {
                sql.exec(SQL.upsert, profile, name, head, now);
                sql.exec(SQL.deleteParts, profile, `${name}#*`);
                rest.forEach((part, i) => {
                    sql.exec(SQL.upsert, profile, `${name}#${String(i + 1).padStart(4, '0')}`, part, now);
                });
            });
        }

        async function remove(key) {
            const { profile, name } = parseKey(key);
            durable.transactionSync(() => {
                sql.exec(SQL.deleteOne, profile, name);
                sql.exec(SQL.deleteParts, profile, `${name}#*`);
            });
        }

        async function keys() {
            return all(SQL.selectKeys)
                .filter(row => !row.name.includes('#'))
                .map(row => (row.profile ? `${row.profile}/${row.name}` : row.name));
        }

        async function renameProfile(oldAlias, newAlias) {
            parseKey(`${oldAlias}/x`);
            parseKey(`${newAlias}/x`);
            sql.exec(SQL.moveProfile, newAlias, oldAlias);
        }

        async function removeProfile(alias) {
            parseKey(`${alias}/x`);
            sql.exec(SQL.deleteProfile, alias);
        }

        /** The Durable Object owns its storage; there is nothing to close. */
        async function close() {}

        return { kind: 'durable', exists, read, write, remove, keys, renameProfile, removeProfile, close };
    }

    // ===========================================
    // Choosing a driver
    // ===========================================

    /**
     * Opens the driver for a storage kind.
     * @param {string} kind - One of KINDS.
     * @returns {Object} The driver.
     */
    function open(kind) {
        if (!KINDS.includes(kind)) throw new Error(`Unknown storage kind: ${kind}`);
        if (kind === 'json') return openJson();
        if (kind === 'sqlite') return openSqlite();
        return openDurable();
    }

    /**
     * Whether a storage kind can run here. JSON always can; SQLite needs
     * `node:sqlite`, asked without loading it, so a JSON install never prints
     * SQLite's ExperimentalWarning. On Cloudflare only `durable` can.
     * @param {string} kind
     * @returns {boolean}
     */
    function isAvailable(kind) {
        if (!KINDS.includes(kind)) return false;
        return kind !== 'sqlite' || require('node:module').isBuiltin('node:sqlite');
    }

    /**
     * Reads the install record, or null when this data directory has none —
     * which on Cloudflare is always. Synchronous: it runs once, before the
     * server can do anything else.
     * @returns {{storage: string, installedAt: string}|null}
     */
    function readInstall() {
        if (durable) return null;
        let raw;
        try {
            raw = fs.readFileSync(INSTALL_FILE, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        const install = JSON.parse(raw);
        if (!KINDS.includes(install.storage)) {
            throw new Error(`data/install.json names an unknown storage kind: ${install.storage}`);
        }
        return install;
    }

    /**
     * Records which storage this install uses. Nothing to record on
     * Cloudflare, where there is one kind.
     * @param {string} kind - One of KINDS.
     */
    function writeInstall(kind) {
        if (!KINDS.includes(kind)) throw new Error(`Unknown storage kind: ${kind}`);
        if (durable) return;
        fs.mkdirSync(DATA_DIR, { recursive: true });
        const tmpPath = `${INSTALL_FILE}.${process.pid}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify({ storage: kind, installedAt: new Date().toISOString() }, null, 2));
        fs.renameSync(tmpPath, INSTALL_FILE);
    }

    /** Deletes the install record — undoes a first install that failed part-way. */
    function removeInstall() {
        if (durable) return;
        fs.rmSync(INSTALL_FILE, { force: true });
    }

    /**
     * Copies every document from one driver to another, then reads each one
     * back to prove it arrived intact. The source is never modified, so a
     * failed or regretted move loses nothing.
     * @param {Object} from - Source driver.
     * @param {Object} to - Destination driver.
     * @returns {Promise<number>} How many documents were copied.
     */
    async function copyAll(from, to) {
        const allKeys = await from.keys();
        for (const key of allKeys) {
            const doc = await from.read(key, null);
            await to.write(key, doc, { private: key === 'ai-config' });
            const copied = await to.read(key, null);
            if (JSON.stringify(copied) !== JSON.stringify(doc)) {
                throw new Error(`Document ${key} did not survive the copy`);
            }
        }
        return allKeys.length;
    }

    return { KINDS, isAvailable, open, readInstall, writeInstall, removeInstall, copyAll, parseKey };
};

module.exports.resolveDataDir = resolveDataDir;
