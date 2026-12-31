/**
 * Safety copies — backup bundles kept inside the data folder, so a risky
 * change made by an AI app can be undone.
 *
 *   DATA_DIR/safety-copies/2026-01-31T09-15-02-123Z.json
 *
 * The file is what `GET /api/backup` answers, AI key included, so the folder
 * is owner-only (0700) and so is every file (0600). The hyphen in the folder
 * name keeps it from ever being a profile alias. Node only: there is no disk
 * on Cloudflare.
 *
 * @param {Object} deps
 * @param {string} deps.DATA_DIR - Root data directory.
 * @returns {Object} `create`, `list`, `read`.
 */
const fsp = require('fs').promises;
const path = require('path');

const FOLDER = 'safety-copies';
const NAME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const KEEP_NEWEST = 20;
const KEEP_DAYS = 30;

/** @param {number} time @returns {string} A UTC timestamp that sorts and is a safe file name. */
const nameFor = (time) => new Date(time).toISOString().replace(/[:.]/g, '-');

/** @param {string} name @returns {string} The ISO timestamp a name was made from. */
const createdAtOf = (name) => name.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/, 'T$1:$2:$3.$4Z');

/**
 * Which copies are no longer needed. Kept: the newest 20, plus the first of
 * each UTC day for the last 30 days (today included). Pure.
 * @param {string[]} names - Copy names, in any order.
 * @param {number} now - Milliseconds since the epoch.
 * @returns {string[]} The names to remove.
 */
function namesToRemove(names, now) {
    const oldestFirst = [...names].sort();
    const keep = new Set(oldestFirst.slice(-KEEP_NEWEST));
    const firstDay = new Date(now - (KEEP_DAYS - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const days = new Set();
    for (const name of oldestFirst) {
        const day = name.slice(0, 10);
        if (day >= firstDay && !days.has(day)) {
            days.add(day);
            keep.add(name);
        }
    }
    return oldestFirst.filter(name => !keep.has(name));
}

module.exports = function createSafetyCopies({ DATA_DIR }) {

    const dir = path.join(DATA_DIR, FOLDER);
    const fileFor = (name) => path.join(dir, `${name}.json`);
    /** The time of the last name handed out, so two copies never share one. */
    let lastTime = 0;

    /** @returns {Promise<string[]>} Names of the copies on disk, oldest first. */
    async function names() {
        let files;
        try {
            files = await fsp.readdir(dir);
        } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
        return files.filter(file => file.endsWith('.json'))
            .map(file => file.slice(0, -'.json'.length))
            .filter(name => NAME_REGEX.test(name))
            .sort();
    }

    /**
     * Writes a bundle as a new copy (temp file, then rename), then removes the
     * copies no longer needed.
     * @param {Object} bundle - From `exportBundle`.
     * @returns {Promise<{name: string, createdAt: string}>}
     */
    async function create(bundle) {
        await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
        await fsp.chmod(dir, 0o700);

        const taken = new Set(await names());
        lastTime = Math.max(Date.now(), lastTime + 1);
        while (taken.has(nameFor(lastTime))) lastTime++;
        const name = nameFor(lastTime);

        const tmpPath = `${fileFor(name)}.${process.pid}.tmp`;
        try {
            await fsp.writeFile(tmpPath, JSON.stringify(bundle), { encoding: 'utf8', mode: 0o600 });
            await fsp.chmod(tmpPath, 0o600);
            await fsp.rename(tmpPath, fileFor(name));
        } catch (error) {
            await fsp.rm(tmpPath, { force: true });
            throw error;
        }

        // The copy is written: failing to tidy up must not report otherwise.
        try {
            // Never the copy just made, which sorts as an old one when others
            // were written while the clock was ahead.
            const old = namesToRemove(await names(), Date.now()).filter(other => other !== name);
            for (const other of old) await fsp.rm(fileFor(other), { force: true });
        } catch (error) {
            console.warn('Old safety copies could not be removed:', error.message);
        }

        return { name, createdAt: createdAtOf(name) };
    }

    /** @returns {Promise<Array<{name: string, createdAt: string, size: number}>>} Newest first. */
    async function list() {
        const copies = [];
        for (const name of (await names()).reverse()) {
            const { size } = await fsp.stat(fileFor(name));
            copies.push({ name, createdAt: createdAtOf(name), size });
        }
        return copies;
    }

    /**
     * @param {string} name - Anything; only a copy's own name is ever a path.
     * @returns {Promise<string|null>} The file's text, or null when there is no such copy.
     */
    async function read(name) {
        if (!NAME_REGEX.test(name)) return null;
        try {
            return await fsp.readFile(fileFor(name), 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
    }

    return { create, list, read };
};

module.exports.namesToRemove = namesToRemove;
