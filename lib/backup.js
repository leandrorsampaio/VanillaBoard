/**
 * Backup — the whole install as one JSON file, and back again.
 *
 * A backup is every document the install owns, keyed exactly as storage keys
 * them, so it means the same thing under every driver: export from JSON files,
 * import into SQLite or a Durable Object, and the documents arrive unchanged.
 *
 *   { format: 'vanilla-board-backup', version: 1, exportedAt, appVersion,
 *     documents: { profiles: [...], 'ai-config': {...}, 'work/tasks': [...], … } }
 *
 * "Owns" is deliberately narrow: the two install documents, plus the known
 * documents of each profile listed in `profiles`. Anything else a driver
 * holds — pre-profile documents still at the root of an old install, a
 * directory no profile points at — is left out of an export and left alone
 * by an import.
 *
 * An import is untrusted input: the whole bundle is checked before anything
 * is written (`validateBundle`), then `importBundle` replaces the install's
 * documents, rolling back to what was there if a write fails. Attachments are
 * not documents and are not in a backup: a task keeps its attachment records,
 * whose files exist only where they were uploaded.
 *
 * @param {Object} deps
 * @param {(key: string) => {profile: string, name: string}} deps.parseKey - The
 *   storage layer's key rules; throws on a key it would refuse.
 * @param {string[]} deps.GLOBAL_DOCUMENTS - Keys of the documents that belong to the install.
 * @param {string[]} deps.PROFILE_DOCUMENTS - Names of every document a profile owns.
 * @param {string} deps.PRIVATE_DOCUMENT - The key written owner-only (it holds the AI key).
 * @param {Function} deps.validateProfileInput - The profiles route's field checks.
 * @param {number} deps.MAX_PROFILES
 * @param {string} deps.APP_VERSION - Recorded in an export, for whoever reads the file.
 * @returns {Object} `FORMAT`, `VERSION`, `exportBundle`, `validateBundle`, `importBundle`.
 */
module.exports = function createBackup({
    parseKey, GLOBAL_DOCUMENTS, PROFILE_DOCUMENTS, PRIVATE_DOCUMENT,
    validateProfileInput, MAX_PROFILES, APP_VERSION
}) {

    const FORMAT = 'vanilla-board-backup';
    /** Backups written before the project was renamed (v2.66.0). Read, never written. */
    const LEGACY_FORMAT = 'mydesktop-backup';
    const VERSION = 1;
    const PROFILES_KEY = 'profiles';

    /** @param {*} value @returns {boolean} A JSON object, not an array or null. */
    const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

    /**
     * Whether a key is one of the install's own documents, given the profile
     * aliases that count.
     * @param {string} key
     * @param {Set<string>} aliases
     * @returns {boolean}
     */
    function isOwned(key, aliases) {
        if (GLOBAL_DOCUMENTS.includes(key)) return true;
        const { profile, name } = parseKey(key);
        return aliases.has(profile) && PROFILE_DOCUMENTS.includes(name);
    }

    /**
     * Reads every document the install owns into one bundle.
     * @param {Object} driver - An open storage driver.
     * @returns {Promise<Object>} The bundle.
     */
    async function exportBundle(driver) {
        const profiles = await driver.read(PROFILES_KEY, []);
        const aliases = new Set(profiles.map(p => p.alias));
        const documents = {};
        for (const key of (await driver.keys()).sort()) {
            if (isOwned(key, aliases)) documents[key] = await driver.read(key, null);
        }
        return { format: FORMAT, version: VERSION, exportedAt: new Date().toISOString(), appVersion: APP_VERSION, documents };
    }

    /**
     * Checks one profile from a bundle: the fields the profiles route checks,
     * plus the two that become storage keys and lookups.
     * @param {*} profile
     * @returns {string|null} What is wrong, or null.
     */
    function checkProfile(profile) {
        if (!isPlainObject(profile)) return 'must be an object';
        const { valid, errors } = validateProfileInput(profile, { requireAll: true });
        if (!valid) return errors.join('; ');
        if (typeof profile.id !== 'string' || profile.id === '') return 'id must be a non-empty string';
        if (typeof profile.alias !== 'string') return 'alias must be a string';
        try {
            if (parseKey(`${profile.alias}/tasks`).profile !== profile.alias) throw new Error();
        } catch {
            return `alias "${profile.alias}" must be letters and digits only`;
        }
        if (profile.columns !== undefined && !Array.isArray(profile.columns)) return 'columns must be an array';
        return null;
    }

    /**
     * Checks a whole bundle before anything is written. Pure.
     * @param {*} bundle - Parsed from the uploaded file; anything at all.
     * @returns {{error: string}|{aliases: string[]}} The first problem found,
     *   or the profile aliases the bundle brings.
     */
    function validateBundle(bundle) {
        if (!isPlainObject(bundle)) return { error: 'A backup must be a JSON object' };
        if (bundle.format !== FORMAT && bundle.format !== LEGACY_FORMAT) return { error: `Not a Vanilla Board backup: format must be "${FORMAT}"` };
        if (bundle.version !== VERSION) {
            return { error: `Unsupported backup version ${JSON.stringify(bundle.version)}; this app reads version ${VERSION}` };
        }
        const { documents } = bundle;
        if (!isPlainObject(documents)) return { error: 'documents must be an object' };

        const profiles = documents[PROFILES_KEY];
        if (!Array.isArray(profiles) || profiles.length === 0) {
            return { error: 'documents.profiles must be a non-empty array' };
        }
        if (profiles.length > MAX_PROFILES) return { error: `A backup may hold at most ${MAX_PROFILES} profiles` };

        const ids = new Set();
        const aliases = new Set();
        const lowerAliases = new Set();
        for (const [i, profile] of profiles.entries()) {
            const problem = checkProfile(profile);
            if (problem) return { error: `profiles[${i}]: ${problem}` };
            if (ids.has(profile.id)) return { error: `profiles[${i}]: id "${profile.id}" appears twice` };
            // Compared without case: two such aliases are one folder on macOS and Windows.
            if (lowerAliases.has(profile.alias.toLowerCase())) return { error: `profiles[${i}]: alias "${profile.alias}" appears twice` };
            ids.add(profile.id);
            aliases.add(profile.alias);
            lowerAliases.add(profile.alias.toLowerCase());
        }

        for (const [key, doc] of Object.entries(documents)) {
            try {
                parseKey(key);
            } catch {
                return { error: `Invalid document key "${key}"` };
            }
            if (!isOwned(key, aliases)) {
                return { error: `Unexpected document "${key}": not a known document of a profile in this backup` };
            }
            if (typeof doc !== 'object' || doc === null) {
                return { error: `Document "${key}" must be a JSON object or array` };
            }
        }
        if (documents[PRIVATE_DOCUMENT] !== undefined && !isPlainObject(documents[PRIVATE_DOCUMENT])) {
            return { error: `Document "${PRIVATE_DOCUMENT}" must be a JSON object` };
        }
        return { aliases: [...aliases] };
    }

    /**
     * Replaces every document the install owns with a validated bundle's.
     *
     * Order is chosen for a process killed part-way, which nothing here can
     * roll back: profile documents first, `profiles` itself last, then the
     * removals. Until `profiles` is written the install still lists its old
     * profiles; after it, only clutter can be left behind.
     *
     * Any write that throws is rolled back: every document read beforehand is
     * written back and every new one removed. Best effort — a rollback that
     * fails too is reported on the error as `rollbackFailed`.
     *
     * @param {Object} driver - An open storage driver.
     * @param {Object} bundle - Already passed by validateBundle.
     * @returns {Promise<{profiles: number, documents: number, removed: string[]}>}
     *   `removed` lists the aliases of profiles the bundle did not have.
     */
    async function importBundle(driver, bundle) {
        const { documents } = bundle;
        const incoming = new Set(documents[PROFILES_KEY].map(p => p.alias));
        const current = new Set((await driver.read(PROFILES_KEY, [])).map(p => p.alias));
        const departed = [...current].filter(alias => !incoming.has(alias));

        // What the import replaces: the install's documents now, plus anything
        // already sitting at a key the bundle is about to write.
        const affected = new Set([...current, ...incoming]);
        const snapshot = new Map();
        for (const key of await driver.keys()) {
            if (isOwned(key, affected)) snapshot.set(key, await driver.read(key, null));
        }

        // `profiles` goes last, wherever the bundle had it.
        const last = (key) => (key === PROFILES_KEY ? 1 : 0);
        const writes = Object.keys(documents).sort((a, b) => last(a) - last(b));
        const removals = [...snapshot.keys()].filter(key => !Object.hasOwn(documents, key));
        const opts = (key) => ({ private: key === PRIVATE_DOCUMENT });

        // Keys written so far: a write that throws has written nothing (each
        // driver's write is atomic), so it is not one of them.
        const written = [];
        try {
            for (const key of writes) {
                await driver.write(key, documents[key], opts(key));
                written.push(key);
            }
            for (const key of removals) await driver.remove(key);
        } catch (error) {
            // Every step is tried, so one that fails does not stop the rest
            // being put back.
            const undo = async (step) => {
                try { await step(); } catch { error.rollbackFailed = true; }
            };
            for (const key of written) {
                if (!snapshot.has(key)) await undo(() => driver.remove(key));
            }
            for (const key of [...snapshot.keys()].sort((a, b) => last(a) - last(b))) {
                await undo(() => driver.write(key, snapshot.get(key), opts(key)));
            }
            throw error;
        }

        // Tidy-up, as deleting a profile does: whatever else a departed
        // profile left (a temp file, its empty directory). Its documents are
        // already gone, so a failure here leaves only clutter.
        for (const alias of departed) {
            try { await driver.removeProfile(alias); } catch { /* clutter only */ }
        }

        return { profiles: incoming.size, documents: writes.length, removed: departed };
    }

    return { FORMAT, VERSION, exportBundle, validateBundle, importBundle };
};
