const express = require('./mini-server');
const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const net = require('net');

const app = express();

/**
 * Server port configuration.
 * Uses PORT environment variable if set, otherwise defaults to 3001.
 * Note: Default value (3001) is also defined in /public/js/constants.js as DEFAULT_PORT.
 */
const PORT = process.env.PORT || 3001;

/**
 * Whether this module is running on Cloudflare Workers (bundled by
 * worker.js), which identifies itself here; Node answers "Node.js/22". There
 * is no disk there: no data directory, no public/ to read, no attachments.
 */
const ON_CLOUDFLARE = globalThis.navigator?.userAgent === 'Cloudflare-Workers';

// Where everything this server stores lives. DATA_DIR lets a second install
// (or a throwaway one) run from the same checkout; a `.data-folder` file keeps
// the data outside the project. See resolveDataDir in lib/storage.js.
const DATA_DIR = ON_CLOUDFLARE ? null : require('./lib/storage').resolveDataDir(__dirname);
/** Whether a data folder was named but was not there at start: perhaps a drive that is not connected. */
let dataFolderMissing = false;

// The static files. On Cloudflare they come from the Static Assets binding,
// addressed by URL path, so only the root is needed.
const PUBLIC_DIR = ON_CLOUDFLARE ? '/' : path.join(__dirname, 'public');

// Storage: every document the server reads or writes goes through one driver,
// chosen at install time. Null until then: opened by openInstalledStorage()
// at startup, or by POST /api/install on a fresh data directory. See
// lib/storage.js. On Cloudflare the layer is built by startOnCloudflare().
let storageLayer = ON_CLOUDFLARE ? null : require('./lib/storage')({ DATA_DIR });
let storage = null;

// Attachments: the bytes, and every path built to reach them. Nothing a user
// typed ever reaches the filesystem — see the module docblock.
const {
    available: ATTACHMENTS_AVAILABLE,
    ATTACHMENT_FALLBACK,
    MAX_ATTACHMENT_SIZE,
    MAX_ATTACHMENTS_PER_TASK,
    MAX_PROFILE_ATTACHMENT_BYTES,
    ATTACHMENT_TYPES,
    buildContentDisposition,
    attachmentsDir,
    attachmentFilePath,
    profileAttachmentBytes,
    removeTaskAttachments,
    moveTaskAttachments,
    hasProfileAttachments,
    renameProfileAttachments,
    removeProfileAttachments
} = require('./lib/attachments')({ DATA_DIR, generateId });

// Which day it is for the reader, not for this machine.
const { zoneOf, dayIn, isBareDay, deadlineMoment } = require('./lib/dates');

// Keys of the two documents that belong to the install, not to a profile.
const PROFILES_DOC = 'profiles';
const AI_CONFIG_DOC = 'ai-config';
// What AI apps may do through mcp.js. Deliberately not in a backup, so an
// import or a restore never changes it.
const MCP_CONFIG_DOC = 'mcp-config';

/**
 * Every document a profile owns: the `req.profileDocs` field that addresses
 * it → its name under `{alias}/`. The one list, so a document added here is
 * resolved for routes and carried by a backup alike.
 */
const PROFILE_DOCUMENTS = {
    tasks: 'tasks',
    archived: 'archived-tasks',
    reports: 'reports',
    notes: 'notes',
    epics: 'epics',
    categories: 'categories',
    aiStaged: 'ai-staged-tasks',
    aiConversation: 'ai-conversation',
    aiProposals: 'ai-proposals',
    aiMemory: 'ai-memory',
    aiSkills: 'ai-skills'
};

/**
 * AI provider registry.
 * format: 'anthropic' | 'openai-compatible'
 * Built-in providers have fixed baseUrl. Custom provider is user-defined.
 */
/**
 * How long to wait on a provider before giving up.
 *
 * Generous: a large board plus a slow local model can legitimately take a
 * while. The point is that a wedged provider — LM Studio holding the socket
 * open with no model loaded, say — fails visibly instead of leaving the dock
 * on "Thinking…" until the page is reloaded.
 */
const AI_REQUEST_TIMEOUT_MS = 120000;

/**
 * A fetch that gives up rather than hanging forever.
 *
 * The limit covers the whole answer, body included: a provider can also go
 * quiet after its headers, and an open request holds up a backup import. A
 * stream may legitimately write for longer, so there the limit is on silence:
 * it starts again with every chunk.
 *
 * @param {string} url
 * @param {Object} options
 * @param {{stream?: boolean}} [opts] - Whether the answer arrives as it is written.
 * @returns {Promise<Response>}
 */
async function fetchWithTimeout(url, options = {}, { stream = false } = {}) {
    const controller = new AbortController();
    const giveUp = () => controller.abort(new Error(`The provider did not respond within ${AI_REQUEST_TIMEOUT_MS / 1000}s`));
    let timer = setTimeout(giveUp, AI_REQUEST_TIMEOUT_MS);
    const restart = () => {
        clearTimeout(timer);
        timer = setTimeout(giveUp, AI_REQUEST_TIMEOUT_MS);
    };
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        if (!response.body) {
            clearTimeout(timer);
            return response;
        }
        if (stream) restart();
        return new Response(response.body.pipeThrough(new TransformStream({
            transform(chunk, out) {
                if (stream) restart();
                out.enqueue(chunk);
            },
            flush: () => clearTimeout(timer)
        })), response);
    } catch (err) {
        clearTimeout(timer);
        throw err;
    }
}

const AI_PROVIDERS = {
    anthropic: {
        label: 'Anthropic (Claude)',
        format: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        defaultModel: 'claude-haiku-4-5-20251001',
        requiresKey: true
    },
    openai: {
        label: 'OpenAI',
        format: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o-mini',
        requiresKey: true
    },
    groq: {
        label: 'Groq',
        format: 'openai-compatible',
        baseUrl: 'https://api.groq.com/openai/v1',
        defaultModel: 'llama-3.3-70b-versatile',
        requiresKey: true
    },
    google: {
        label: 'Google AI Studio (Gemini)',
        format: 'openai-compatible',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        defaultModel: 'gemini-2.0-flash',
        requiresKey: true
    },
    kimi: {
        label: 'Kimi (Moonshot)',
        format: 'openai-compatible',
        // Moonshot runs two regional hosts — this is the international one.
        // `allowsBaseUrl` lets the China endpoint (api.moonshot.cn/v1) be set
        // without dropping to the Custom provider and losing the defaults.
        baseUrl: 'https://api.moonshot.ai/v1',
        defaultModel: 'kimi-k3',
        requiresKey: true,
        allowsBaseUrl: true
    },
    custom: {
        label: 'Custom / Local',
        format: 'openai-compatible',
        baseUrl: null,
        defaultModel: '',
        requiresKey: false,
        allowsBaseUrl: true
    }
};

/**
 * Maximum number of profiles allowed.
 * Source of truth: /public/js/constants.js
 */
const MAX_PROFILES = 20;

/** Regex for valid profile letters (1-3 uppercase) */
const PROFILE_LETTERS_REGEX = /^[A-Z]{1,3}$/;

// Middleware
app.use(express.json());

/**
 * What a page may load, on every response: this server's own files and nothing
 * else, so text that slipped through unescaped can neither run nor call out,
 * and no other site can show the board in a frame ('self' keeps the PDF
 * preview). The hashes are the inline theme scripts of index.html and
 * install.html; tests/unit/csp.test.js says when one needs updating.
 */
const CONTENT_SECURITY_POLICY = [
    "default-src 'none'",
    "script-src 'self' 'sha256-nYOi/rv0ZSfRlNbwHzVruNp49dIBVVhCngkefJljwYc=' 'sha256-Ys/frU5HaPGtXL8xKyci5RuNE38Vm6rAltBcYC3s6uQ='",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob:",
    "connect-src 'self'",
    "frame-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'"
].join('; ');

app.use((req, res, next) => {
    res.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    next();
});

// First run: with no storage there is nothing to serve. Pages go to the
// installer and the API answers 503, all but the installer's own route. Once
// installed, the installer page is gone.
app.use((req, res, next) => {
    if (storage) return req.pathname === '/install.html' ? res.redirect('/') : next();
    if (req.pathname === '/api/install') return next();
    if (req.pathname.startsWith('/api/')) return res.status(503).json({ error: 'Not installed' });
    // A path without an extension is a page (/, /:alias, /:alias/:page);
    // the installer's own assets load as usual.
    if (!path.extname(req.pathname)) return res.redirect('/install.html');
    next();
});
// Skip the static handler for API routes — no file under public/ can ever
// match /api/*, so the fs.stat lookup would be a guaranteed miss per request.
// Skip it for the root too: the handler would answer `/` with index.html, and
// the app would load once just to learn the default profile and load again.
// The root route below redirects instead.
const staticHandler = express.static(PUBLIC_DIR);
app.use((req, res, next) => {
    if (req.pathname === '/' || (req.pathname && req.pathname.startsWith('/api/'))) return next();
    return staticHandler(req, res, next);
});

// ===========================================
// Rate Limiting (DIY - no external packages)
// ===========================================

/**
 * Rate limit configuration.
 * Generous limits since one person uses this: a page load is 7 to 15 requests,
 * and typing notes saves up to twice a second. The AI limit is the strict one,
 * because those calls can cost money.
 *
 * For tests: start the server with `RATE_LIMIT_DISABLED=1 node server.js`
 * to bypass the limiter entirely (headers are still emitted so header-presence
 * assertions keep working). The integration test suite trips the default
 * writes/min budget otherwise.
 */
const RATE_LIMIT = {
    WINDOW_MS: 60 * 1000,    // 1 minute window
    MAX_REQUESTS: 1200,       // Max requests of any kind per window
    MAX_WRITES: 240,          // Max write operations per window (POST/PUT/DELETE)
    MAX_AI_CALLS: 20          // Max calls to the AI provider per window
};
const RATE_LIMIT_DISABLED = process.env.RATE_LIMIT_DISABLED === '1';

/**
 * In-memory store for rate limiting
 * Key: IP address, plus ` mcp` for mcp.js; Value: { count, writeCount, aiCount, windowStart }
 */
const rateLimitStore = new Map();
let rateLimitSweptAt = Date.now();

/**
 * Drops stale entries, at most every 5 minutes, so the map cannot grow
 * without bound. Run from the limiter itself rather than on a timer: Workers
 * forbids a timer at load, a timer would keep a Durable Object awake (and
 * billed) for nothing, and it kept a --migrate-storage run from exiting.
 * @param {number} now
 */
function sweepRateLimitStore(now) {
    if (now - rateLimitSweptAt < 5 * 60 * 1000) return;
    rateLimitSweptAt = now;
    for (const [key, data] of rateLimitStore.entries()) {
        if (now - data.windowStart > RATE_LIMIT.WINDOW_MS * 2) {
            rateLimitStore.delete(key);
        }
    }
}

/**
 * Rate limiter middleware factory
 * @param {Object} options - Configuration options
 * @param {number} options.maxRequests - Maximum requests per window
 * @param {string} options.counter - Which count it adds to and checks:
 *   `count`, `writeCount` or `aiCount`. Each is separate, so many writes never
 *   use up the AI calls.
 * @returns {Function} Express middleware
 */
function createRateLimiter({ maxRequests, counter }) {
    return (req, res, next) => {
        const ip = req.ip || req.connection.remoteAddress || 'unknown';
        // mcp.js has a budget of its own, so a busy AI app cannot lock the
        // browser out. Only this exact value: any other would be a way around
        // the limit.
        const key = req.headers['x-vanilla-board-client'] === 'mcp' ? `${ip} mcp` : ip;
        const now = Date.now();
        sweepRateLimitStore(now);

        // Get or create the entry
        let entry = rateLimitStore.get(key);
        if (!entry || now - entry.windowStart > RATE_LIMIT.WINDOW_MS) {
            entry = { count: 0, writeCount: 0, aiCount: 0, windowStart: now };
            rateLimitStore.set(key, entry);
        }

        // Check limits (unless explicitly disabled for tests)
        const currentCount = ++entry[counter];
        if (!RATE_LIMIT_DISABLED && currentCount > maxRequests) {
            const retryAfter = Math.ceil((entry.windowStart + RATE_LIMIT.WINDOW_MS - now) / 1000);
            res.set('Retry-After', retryAfter);
            return res.status(429).json({
                error: 'Too many requests. Please slow down.',
                retryAfter: retryAfter
            });
        }

        // Add rate limit headers (informational)
        res.set('X-RateLimit-Limit', maxRequests);
        res.set('X-RateLimit-Remaining', Math.max(0, maxRequests - currentCount));
        res.set('X-RateLimit-Reset', Math.ceil((entry.windowStart + RATE_LIMIT.WINDOW_MS) / 1000));

        next();
    };
}

/**
 * Names this server answers to besides `localhost`, this machine's own name
 * and plain IP addresses. Comma-separated; needed behind a proxy or a domain.
 */
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || '').split(',')
    .map(name => name.trim().toLowerCase()).filter(Boolean);

/**
 * Whether a Host header names this server. There is no login, so a web page
 * whose domain is re-pointed at 127.0.0.1 ("DNS rebinding") could otherwise
 * read the whole board, AI key included. Such a page always arrives under its
 * own domain name, never under an IP address.
 * @param {string|undefined} header
 * @returns {boolean}
 */
function isAllowedHost(header) {
    const host = String(header || '').toLowerCase().replace(/:\d+$/, '');
    const machine = os.hostname().toLowerCase().replace(/\.local$/, '');
    return net.isIP(host.replace(/^\[|\]$/g, '')) !== 0
        || ['localhost', machine, `${machine}.local`, ...ALLOWED_HOSTS].includes(host);
}

/**
 * Whether a browser says this request was sent by another site's page. The
 * browser sets both headers and a page cannot change them. Anything that is
 * not a browser sends neither, and is let through.
 * @param {Object} req
 * @returns {boolean}
 */
function isFromAnotherSite(req) {
    const site = req.headers['sec-fetch-site'];
    if (site) return site !== 'same-origin' && site !== 'none';
    // Browsers leave Sec-Fetch-Site out on plain http, e.g. over the LAN.
    const origin = req.headers.origin;
    if (!origin) return false;
    try {
        return new URL(origin).host !== req.headers.host;
    } catch {
        return true;   // "null": a sandboxed or local-file page
    }
}

app.use((req, res, next) => {
    // On Cloudflare only the configured hostnames reach the app, behind Access.
    if (!ON_CLOUDFLARE && !isAllowedHost(req.headers.host)) {
        return res.status(403).json({ error: 'This address is not allowed. Add it to ALLOWED_HOSTS to use it.' });
    }
    // Reading the API from another site is refused too: the page could not see
    // the answer, but it would use up the rate limit. A link may still open a
    // download, and links to pages always work.
    const isRead = ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
        && (!req.pathname.startsWith('/api/') || req.headers['sec-fetch-dest'] === 'document');
    if (!isRead && isFromAnotherSite(req)) {
        return res.status(403).json({ error: 'Requests from another site are not allowed' });
    }
    next();
});

// Create rate limiters for different operation types
const readLimiter = createRateLimiter({ maxRequests: RATE_LIMIT.MAX_REQUESTS, counter: 'count' });
const writeLimiter = createRateLimiter({ maxRequests: RATE_LIMIT.MAX_WRITES, counter: 'writeCount' });
// Stricter rate limiter for AI calls (external API, expensive)
const aiLimiter = createRateLimiter({ maxRequests: RATE_LIMIT.MAX_AI_CALLS, counter: 'aiCount' });

// Apply rate limiting to all API routes
app.use('/api/', readLimiter);

/**
 * The import gate. Importing a backup replaces every document at once, so
 * nothing else may run while it does: it waits for the requests already in
 * flight, and any that arrive meanwhile get a 503 rather than a place in a
 * queue — a queued write from another open tab would land stale data on top
 * of the import. Requests are counted, not document locks taken, because routes
 * that only read take no lock at all. A request counts until its response ends,
 * and only once its body is here: a phone that falls asleep in the middle of an
 * upload must not hold up an import.
 */
const importGate = { importing: false, active: 0, onDrained: null };

function enterImportGate(req, res) {
    if (importGate.importing) {
        return res.status(503).json({ error: 'A backup is being imported. Try again in a moment.' });
    }
    importGate.active++;
    const end = res.end;
    res.end = (...args) => {
        res.end = end;
        importGate.active--;
        // Only the import itself is left: let it go ahead.
        if (importGate.active <= 1 && importGate.onDrained) importGate.onDrained();
        return end.apply(res, args);
    };
}

app.use('/api/', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) enterImportGate(req, res);
    else req.afterBody = () => enterImportGate(req, res);
    if (!res.writableEnded) next();
});

// Test-only: clear the rate limit counter store. Only registered when
// RATE_LIMIT_DISABLED=1 so it can't be reached in production.
if (RATE_LIMIT_DISABLED) {
    app.post('/api/_test/reset-rate-limit', (req, res) => {
        rateLimitStore.clear();
        res.json({ success: true });
    });
}

// ===========================================
// Input Validation
// ===========================================

/**
 * Validation constraints for user input
 */
const VALIDATION = {
    TITLE_MAX_LENGTH: 200,
    DESCRIPTION_MAX_LENGTH: 2000,
    NOTES_MAX_LENGTH: 10000,
    REPORT_TITLE_MAX_LENGTH: 200
};

/**
 * Validates task input data
 * @param {Object} data - The input data to validate
 * @param {Object} options - Validation options
 * @param {boolean} options.requireTitle - Whether title is required (true for create, false for update)
 * @returns {{valid: boolean, errors: string[]}} Validation result
 */
function validateTaskInput(data, { requireTitle = false, validCategoryIds = null } = {}) {
    const errors = [];

    // Title validation
    if (requireTitle) {
        if (!data.title || (typeof data.title === 'string' && data.title.trim() === '')) {
            errors.push('Title is required');
        }
    }
    if (data.title !== undefined) {
        if (typeof data.title !== 'string') {
            errors.push('Title must be a string');
        } else if (data.title.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
            errors.push(`Title must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less`);
        }
    }

    // Description validation
    if (data.description !== undefined) {
        if (typeof data.description !== 'string') {
            errors.push('Description must be a string');
        } else if (data.description.length > VALIDATION.DESCRIPTION_MAX_LENGTH) {
            errors.push(`Description must be ${VALIDATION.DESCRIPTION_MAX_LENGTH} characters or less`);
        }
    }

    // Category validation
    if (data.category !== undefined) {
        const category = Number(data.category);
        if (isNaN(category) || !Number.isInteger(category) || category < 1) {
            errors.push('Category must be a positive integer');
        } else if (validCategoryIds && !validCategoryIds.has(category)) {
            errors.push('Invalid category ID');
        }
    }

    // Priority validation
    if (data.priority !== undefined && typeof data.priority !== 'boolean') {
        errors.push('Priority must be a boolean');
    }

    // Story points validation — null clears the estimate
    if (data.points !== undefined && data.points !== null) {
        const points = Number(data.points);
        if (!STORY_POINTS.includes(points)) {
            errors.push(`Points must be null or one of ${STORY_POINTS.join(', ')}`);
        }
    }

    // Deadline validation
    if (data.deadline !== undefined) {
        if (data.deadline !== null) {
            if (typeof data.deadline !== 'string' || isNaN(Date.parse(data.deadline))) {
                errors.push('deadline must be a valid ISO datetime string or null');
            }
        }
    }

    // snoozeUntil validation
    if (data.snoozeUntil !== undefined) {
        if (data.snoozeUntil !== null) {
            if (typeof data.snoozeUntil !== 'string' || isNaN(Date.parse(data.snoozeUntil))) {
                errors.push('snoozeUntil must be a valid ISO datetime string or null');
            }
        }
    }

    return { valid: errors.length === 0, errors };
}

/** Missing, null, '' and false all mean "not set". */
const sameValue = (a, b) => (trimmed(a) || null) === (trimmed(b) || null);
/** Text is stored without spaces around it, so they are no difference. */
const trimmed = (value) => (typeof value === 'string' ? value.trim() : value);

/**
 * The fields of a change that were changed somewhere else in the meantime.
 *
 * Values are compared, not a version number: edits to different fields never
 * get in each other's way, and nothing extra has to be stored. A field that
 * already holds the new value is fine — that is a save sent twice.
 *
 * @param {Object} task - As stored now
 * @param {Object} changes - Field -> new value
 * @param {Object} [base] - Field -> the value the change was made from
 * @returns {string[]} Always empty without a `base`: such a change is always made
 */
function fieldsChangedSince(task, changes, base) {
    if (!base || typeof base !== 'object') return [];
    return Object.keys(changes).filter(field => Object.hasOwn(base, field)
        && !sameValue(task[field], base[field]) && !sameValue(task[field], changes[field]));
}

/**
 * Validates move task input data
 * @param {Object} data - The input data to validate
 * @param {Set<string>} validColumnIds - Set of valid column IDs for the profile
 * @returns {{valid: boolean, errors: string[]}} Validation result
 */
function validateMoveInput(data, validColumnIds) {
    const errors = [];

    // Status validation — any valid column ID for this profile
    if (data.newStatus !== undefined) {
        if (typeof data.newStatus !== 'string' || !validColumnIds.has(data.newStatus)) {
            errors.push('Status must be a valid column ID for this board');
        }
    }

    // Position validation
    if (data.newPosition !== undefined) {
        const position = Number(data.newPosition);
        if (isNaN(position) || !Number.isInteger(position) || position < 0) {
            errors.push('Position must be a non-negative integer');
        }
    }

    return { valid: errors.length === 0, errors };
}

// Helper functions

/** Whether a file exists on disk. Attachments only — documents go through storage. */
async function fileExists(filePath) {
    try {
        await fs.access(filePath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Reads a document from storage.
 * @param {string} key - Document key, e.g. `profiles` or `work/tasks`.
 * @param {*} [defaultValue=[]] - Returned when the document does not exist yet.
 * @returns {Promise<*>}
 */
function readDoc(key, defaultValue = []) {
    return storage.read(key, defaultValue);
}

/**
 * Writes a whole document to storage. Each write is atomic: a reader sees the
 * old document or the new one, never half of either. Two documents are still
 * two writes.
 * @param {string} key - Document key.
 * @param {*} data - JSON-serializable payload.
 * @param {Object} [opts]
 * @param {boolean} [opts.private] - Holds a secret; keep it owner-only on disk.
 * @returns {Promise<void>}
 */
function writeDoc(key, data, opts = {}) {
    return storage.write(key, data, opts);
}

/**
 * ===========================================
 * Per-document write serialisation
 * ===========================================
 *
 * Every store here is a whole JSON document, so almost every mutation is a
 * read-modify-write. `writeDoc` is atomic *per write* — no reader ever sees
 * half a document — but two overlapping read-modify-write cycles still lose
 * one of them: both read the same array, both write their own version, last
 * writer wins. That is true of either storage driver.
 *
 * `withDocLock` serialises whole cycles per document key. It is a promise chain,
 * not a real lock: correct because this is a single-process server, and enough
 * because the races are between concurrent *requests*, not processes.
 *
 * This does NOT fix a cycle that holds its read across a slow await — a
 * provider call, say. Nothing outside the lock can, and the two places that
 * did that (classify, summarise) re-read after the call instead.
 */
const docLocks = new Map();

/**
 * Runs `fn` with exclusive access to one document, relative to other callers
 * of this function.
 *
 * @param {string} key - The document being mutated; the lock's identity.
 * @param {() => Promise<T>} fn - The read-modify-write cycle.
 * @returns {Promise<T>}
 * @template T
 */
function withDocLock(key, fn) {
    // Chain onto whatever is already queued for this key. Passing `fn` as both
    // handlers means one failed cycle does not cancel the ones behind it.
    const previous = docLocks.get(key) || Promise.resolve();
    const run = previous.then(fn, fn);

    // The queue tail settles either way; the caller still gets the real result,
    // rejections included.
    const tail = run.then(() => {}, () => {});
    docLocks.set(key, tail);

    // Drop the entry once the queue drains, so the map does not grow without
    // bound. Only when this is still the tail — otherwise someone queued behind
    // us and the lock is still needed.
    tail.then(() => {
        if (docLocks.get(key) === tail) docLocks.delete(key);
    });

    return run;
}

/**
 * Runs `fn` holding the locks of several documents. Always taken in the same
 * (alphabetical) order, so two routes that need the same pair can never each
 * hold one and wait for the other. For the same reason a handler that already
 * holds a lock must not take another: name every document up front.
 *
 * @param {string[]} keys
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
function withDocLocks(keys, fn) {
    return [...new Set(keys)].sort()
        .reduceRight((run, key) => () => withDocLock(key, run), fn)();
}

/**
 * Wraps a route handler so its whole read-modify-write cycle holds the lock
 * for every one of the profile's stores it writes.
 *
 * Applied at the route rather than inside each handler: the body stays exactly
 * as it was, which is what makes retrofitting this to existing routes safe.
 *
 * @param {...(docs: Object) => string} picks - Choose the document keys from req.profileDocs.
 * @returns {(handler: Function) => Function}
 */
const locked = (...picks) => (handler) => async (req, res) =>
    withDocLocks(picks.map(pick => pick(req.profileDocs)), () => handler(req, res));

/** Serialises a route against every other writer of the tasks document. */
const lockTasks = locked(f => f.tasks);

/** Serialises a route against every other writer of the ai-proposals document. */
const lockProposals = locked(f => f.aiProposals);

/** Serialises a route against every other writer of the ai-conversation document. */
const lockConversation = locked(f => f.aiConversation);

/** Serialises a route against every other writer of the ai-memory document. */
const lockMemory = locked(f => f.aiMemory);

const lockReports = locked(f => f.reports);
const lockEpics = locked(f => f.epics);
const lockCategories = locked(f => f.categories);
const lockStaged = locked(f => f.aiStaged);
const lockSkills = locked(f => f.aiSkills);

/** For routes that move tasks between the board and the archive. */
const lockTasksAndArchive = locked(f => f.tasks, f => f.archived);

/** For routes that apply proposals to the board. */
const lockProposalsAndTasks = locked(f => f.aiProposals, f => f.tasks, f => f.archived);

/** For routes that find a task in whichever store holds it. */
const lockAnyTask = locked(f => f.tasks, f => f.archived, f => f.aiStaged);

/** Serialises a route against every other writer of the profiles document. */
const lockProfiles = (handler) => async (req, res) =>
    withDocLock(PROFILES_DOC, () => handler(req, res));

/** Serialises a route against every other writer of the AI configuration. */
const lockAiConfig = (handler) => async (req, res) =>
    withDocLock(AI_CONFIG_DOC, () => handler(req, res));

/**
 * For routes that change a profile's columns. resolveProfile read the profile
 * before the lock was held, so it is read again under it: otherwise two quick
 * column edits both start from the same columns and one is lost.
 * @param {Function} handler
 * @param {...(docs: Object) => string} picks - Profile documents it also writes.
 */
const lockColumns = (handler, ...picks) => async (req, res) =>
    withDocLocks([PROFILES_DOC, ...picks.map(pick => pick(req.profileDocs))], async () => {
        const profiles = await readDoc(PROFILES_DOC, []);
        const profile = profiles.find(p => p.alias === req.params.profile);
        if (!profile) return res.status(404).json({ error: 'Profile not found' });
        req.profile = profile;
        return handler(req, res);
    });

function generateId() {
    return Date.now().toString(36) + Math.random().toString(36).substring(2, 11);
}

/**
 * Default categories created when a profile is first loaded.
 * Categories are stored in each profile's categories document and managed dynamically.
 */
const DEFAULT_CATEGORIES = [
    { id: 1, name: 'Non categorized', icon: 'inbox' },
    { id: 2, name: 'Development', icon: 'code-slash' },
    { id: 3, name: 'Communication', icon: 'chat-text' },
    { id: 4, name: 'To Remember', icon: 'bookmark-star' },
    { id: 5, name: 'Planning', icon: 'list-check' },
    { id: 6, name: 'Generic Task', icon: 'check2-square' }
];

/** Maximum number of categories allowed per profile */
const MAX_CATEGORIES = 20;

/** Category ID that cannot be deleted (Non categorized) */
const DEFAULT_CATEGORY_ID = 1;

/**
 * Valid story-point values.
 *
 * A modified-Fibonacci scale. 1 means "do it now"; 13 is one to two days.
 * 21 and 34 exist for work that genuinely is bigger, and **100 stands for
 * infinity** — too big to size, and a signal to split rather than an estimate.
 * (100 rather than an ∞ glyph so it needs no new icon and still sorts.)
 *
 * There is no velocity, burndown or sprint reporting built on these, and there
 * shouldn't be: that is team ceremony.
 *
 * Source of truth: /public/js/constants.js
 */
const STORY_POINTS = [1, 2, 3, 5, 8, 13, 21, 34, 100];

// Memory categories. Up here with the other domain constants: the prompt
// builders group by them, and prompts are wired before the memory routes.
/**
 * What a memory is *about*.
 *
 * The flat list worked while memory only held working conventions, but "Marlow
 * is my boss" and "a 13 is two days" are different kinds of fact and read badly
 * interleaved. Categories are what turn the list into a profile you can skim.
 */
const MEMORY_CATEGORIES = ['person', 'term', 'project', 'preference', 'other'];

/** @param {string} value @returns {string} A valid category, defaulting to 'other'. */
function normaliseMemoryCategory(value) {
    return MEMORY_CATEGORIES.includes(value) ? value : 'other';
}

// Proposal shape. Up here with the other domain constants because the tool
// schemas quote PROPOSAL_KINDS, and schemas are built before the validators.
/**
 * Proposal kinds the AI may put in the review buffer.
 *
 * Deliberately no 'create'. New tasks already have a reviewable flow — AI
 * staging — where they can be edited, cloned and promoted before anything
 * touches the board. A second creation path would be a worse experience, not
 * a richer one. Proposals are for changes to tasks that already exist.
 */
const PROPOSAL_KINDS = ['update', 'move', 'delete'];

/** Maximum proposals held in the review buffer at once. */
const MAX_PROPOSALS = 50;

/** Longest reason string stored with a proposal. */
const PROPOSAL_REASON_MAX_LENGTH = 300;

/** Longest free-text value on an epic's context fields. */
const EPIC_CONTEXT_MAX_LENGTH = 500;

/**
 * Maximum number of epics allowed.
 * Source of truth: /public/js/constants.js
 */
const MAX_EPICS = 20;

/**
 * Maximum number of columns allowed per profile.
 * Source of truth: /public/js/constants.js
 */
const MAX_COLUMNS = 15;

/**
 * ===========================================
 * Task attachments
 * ===========================================
 *
 * Files live on disk under `data/{alias}/attachments/{taskId}/{attachmentId}{ext}`
 * — outside `public/`, so the static handler can never reach them; the only way
 * out is the download route below. Metadata rides along on the task object
 * itself (like `log` does), which means archiving, restoring and exporting a
 * task carry its attachment list for free with no join and no second request.
 *
 * The user's filename is NEVER used as a path component. It is stored in the
 * JSON for display only; on disk a file is named by its generated id plus an
 * extension derived from the MIME allowlist.
 *
 * Tune the three limits below to taste — they are the only knobs.
 */




/** Longest original filename kept for display. */
const ATTACHMENT_NAME_MAX_LENGTH = 200;




/**
 * Human-readable byte count for error messages.
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/**
 * Cleans an uploaded filename for display. Path separators, control characters
 * and leading dots are stripped — not because this value reaches the
 * filesystem (it never does), but so a hostile name can't misrepresent itself
 * in the UI or in a Content-Disposition header.
 * @param {string|undefined} rawHeader - Percent-encoded X-Attachment-Name value.
 * @returns {string}
 */
function sanitizeAttachmentName(rawHeader) {
    let name = '';
    try {
        name = decodeURIComponent(rawHeader || '');
    } catch {
        name = String(rawHeader || '');
    }
    name = name
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .replace(/[\\/]/g, '_')
        .replace(/^\.+/, '')
        .trim()
        .slice(0, ATTACHMENT_NAME_MAX_LENGTH);
    return name || 'attachment';
}




/**
 * Finds a task by id across every store it can live in: the board and backlog
 * (tasks), the archive (archived-tasks) and AI staging (ai-staged-tasks). Attachments are keyed by task id alone, so a task
 * keeps its files as it moves between stores.
 * @param {Object} profileDocs - req.profileDocs
 * @param {string} taskId
 * @returns {Promise<{list: Array, index: number, key: string}|null>}
 */
async function findTaskInAnyStore(profileDocs, taskId) {
    for (const key of [profileDocs.tasks, profileDocs.archived, profileDocs.aiStaged]) {
        const list = await readDoc(key, []);
        const index = list.findIndex(t => t.id === taskId);
        if (index !== -1) return { list, index, key };
    }
    return null;
}




/**
 * Default columns for every new profile.
 * IDs match legacy task status values so existing tasks need no migration.
 * Source of truth: /public/js/constants.js
 */
const DEFAULT_COLUMNS = [
    { id: 'todo',       name: 'To Do',       order: 0, hasArchive: false, isBacklog: false, celebrate: false },
    { id: 'wait',       name: 'Wait',        order: 1, hasArchive: false, isBacklog: false, celebrate: false },
    { id: 'inprogress', name: 'In Progress', order: 2, hasArchive: false, isBacklog: false, celebrate: false },
    { id: 'done',       name: 'Done',        order: 3, hasArchive: true,  isBacklog: false, celebrate: true  },
    { id: 'backlog',    name: 'Backlog',     order: 4, hasArchive: false, isBacklog: true,  celebrate: false }
];

/**
 * Pre-defined epic colors (20 rainbow-inspired colors).
 * Source of truth: /public/js/constants.js
 */
const EPIC_COLORS_SERVER = [
    { name: 'Ruby Red', hex: '#E74C3C' },
    { name: 'Coral', hex: '#FF6F61' },
    { name: 'Tangerine', hex: '#E67E22' },
    { name: 'Amber', hex: '#F5A623' },
    { name: 'Sunflower', hex: '#F1C40F' },
    { name: 'Lime', hex: '#A8D84E' },
    { name: 'Emerald', hex: '#2ECC71' },
    { name: 'Jade', hex: '#00B894' },
    { name: 'Teal', hex: '#1ABC9C' },
    { name: 'Cyan', hex: '#00CEC9' },
    { name: 'Sky Blue', hex: '#54A0FF' },
    { name: 'Ocean', hex: '#2E86DE' },
    { name: 'Royal Blue', hex: '#3742FA' },
    { name: 'Indigo', hex: '#5758BB' },
    { name: 'Purple', hex: '#8E44AD' },
    { name: 'Orchid', hex: '#B24BDB' },
    { name: 'Magenta', hex: '#E84393' },
    { name: 'Rose', hex: '#FD79A8' },
    { name: 'Slate', hex: '#636E72' },
    { name: 'Charcoal', hex: '#2D3436' }
];

/**
 * Converts a string to camelCase for epic alias.
 * Source of truth: /public/js/utils.js — duplicated here because
 * server.js runs in Node.js and cannot import ES modules from /public.
 * @param {string} str - The string to convert
 * @returns {string} camelCase version
 */
function toCamelCase(str) {
    return str
        .replace(/[^a-zA-Z0-9\s]/g, '')
        .split(/\s+/)
        .filter(w => w.length > 0)
        .map((word, i) => i === 0
            ? word.toLowerCase()
            : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
        )
        .join('');
}

/**
 * Calculates the ISO week number for a given date.
 *
 * NOTE: This is a copy of getWeekNumber from /public/js/utils.js.
 * The source of truth is /public/js/utils.js. If you modify this
 * function, update both files to keep them in sync.
 */
function getWeekNumber(date) {
    const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    return Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
}

function formatDateRange(date) {
    const startOfWeek = new Date(date);
    const day = startOfWeek.getDay();
    const diff = startOfWeek.getDate() - day + (day === 0 ? -6 : 1);
    startOfWeek.setDate(diff);

    const endOfWeek = new Date(startOfWeek);
    endOfWeek.setDate(startOfWeek.getDate() + 6);

    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    if (startOfWeek.getMonth() === endOfWeek.getMonth()) {
        return `${months[startOfWeek.getMonth()]} ${startOfWeek.getDate()}-${endOfWeek.getDate()}`;
    } else {
        return `${months[startOfWeek.getMonth()]} ${startOfWeek.getDate()} - ${months[endOfWeek.getMonth()]} ${endOfWeek.getDate()}`;
    }
}

// ===========================================
// Profile Management
// ===========================================

/**
 * Creates the empty documents a new profile starts with.
 * @param {string} alias - The profile alias
 */
async function createEmptyProfileData(alias) {
    await writeDoc(`${alias}/tasks`, []);
    await writeDoc(`${alias}/archived-tasks`, []);
    await writeDoc(`${alias}/reports`, []);
    await writeDoc(`${alias}/notes`, { content: '' });
    await writeDoc(`${alias}/epics`, []);
    await writeDoc(`${alias}/categories`, DEFAULT_CATEGORIES);
    await writeDoc(`${alias}/ai-staged-tasks`, []);
}

/**
 * Ensures a default profile exists. Called before app.listen() on an installed
 * data directory. A profiles document → nothing to do. None, but documents
 * from before profiles existed at the root → move them into a "work" profile.
 * A fresh data directory gets its first profile from the installer instead
 * (POST /api/install).
 */
async function ensureDefaultProfile() {
    if (await storage.exists(PROFILES_DOC)) return;
    if (!(await storage.exists('tasks'))) return;

    // Data from before profiles existed sits at the root; move it under "work".
    for (const name of ['tasks', 'archived-tasks', 'reports', 'notes', 'epics']) {
        const empty = name === 'notes' ? { content: '' } : [];
        await writeDoc(`work/${name}`, await readDoc(name, empty));
        await storage.remove(name);
    }

    const profiles = [{
        id: generateId(),
        name: 'Work',
        color: '#54A0FF',
        letters: 'WK',
        alias: 'work',
        isDefault: true,
        columns: DEFAULT_COLUMNS
    }];
    await writeDoc(PROFILES_DOC, profiles);
    console.log('Migrated existing data to "Work" profile');
}

/**
 * Validates profile input data.
 * @param {Object} data - The input data to validate
 * @param {Object} options - Validation options
 * @param {boolean} options.requireAll - Whether all fields are required (true for create)
 * @returns {{valid: boolean, errors: string[]}} Validation result
 */
function validateProfileInput(data, { requireAll = false } = {}) {
    const errors = [];

    if (requireAll) {
        if (!data.name || (typeof data.name === 'string' && data.name.trim() === '')) {
            errors.push('Profile name is required');
        }
        if (!data.color) errors.push('Profile color is required');
        if (!data.letters) errors.push('Profile letters are required');
    }

    if (data.name !== undefined) {
        if (typeof data.name !== 'string') {
            errors.push('Name must be a string');
        } else if (data.name.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
            errors.push(`Name must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less`);
        }
    }

    if (data.color !== undefined) {
        if (typeof data.color !== 'string') {
            errors.push('Color must be a string');
        } else {
            const validColor = EPIC_COLORS_SERVER.find(c => c.hex === data.color);
            if (!validColor) errors.push('Invalid color selection');
        }
    }

    if (data.letters !== undefined) {
        if (typeof data.letters !== 'string') {
            errors.push('Letters must be a string');
        } else if (!PROFILE_LETTERS_REGEX.test(data.letters)) {
            errors.push('Letters must be 1-3 uppercase characters');
        }
    }

    return { valid: errors.length === 0, errors };
}

/**
 * Whether two aliases would share storage. Compared without case: "myWork" and
 * "mywork" are one folder on macOS and Windows.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
const isSameAlias = (a, b) => a.toLowerCase() === b.toLowerCase();

/** An alias no profile may get: /api/profiles/… is about the profiles themselves. */
const RESERVED_ALIAS = 'profiles';
const RESERVED_ALIAS_ERROR = 'A profile cannot be called "Profiles". Choose another name.';

/**
 * Checks a new profile against the rules and the profiles that already exist.
 * Shared by POST /api/profiles and the installer.
 * @param {Array<Object>} profiles - The existing profiles
 * @param {Object} data - { name, color, letters }
 * @returns {{error: string}|{alias: string}} The first problem, or the new alias
 */
function checkNewProfile(profiles, data) {
    if (profiles.length >= MAX_PROFILES) {
        return { error: `Maximum of ${MAX_PROFILES} profiles allowed` };
    }

    const validation = validateProfileInput(data, { requireAll: true });
    if (!validation.valid) {
        return { error: validation.errors.join('; ') };
    }

    const { name, color, letters } = data;
    const alias = toCamelCase(name.trim());

    if (!alias) {
        return { error: 'Profile name must contain at least one alphanumeric character' };
    }
    if (alias === RESERVED_ALIAS) return { error: RESERVED_ALIAS_ERROR };

    // Check uniqueness
    const aliasTaken = profiles.find(p => isSameAlias(p.alias, alias));
    if (aliasTaken) {
        return { error: `A profile with alias "${aliasTaken.alias}" already exists` };
    }
    if (profiles.find(p => p.color === color)) {
        const colorName = EPIC_COLORS_SERVER.find(c => c.hex === color)?.name || color;
        return { error: `Color "${colorName}" is already used by another profile` };
    }
    if (profiles.find(p => p.letters === letters.toUpperCase())) {
        return { error: `Letters "${letters.toUpperCase()}" are already used by another profile` };
    }

    return { alias };
}

/**
 * Creates a checked profile: its empty documents, then its entry in the
 * profiles document.
 * @param {Array<Object>} profiles - The existing profiles; the new one is appended
 * @param {Object} data - { name, color, letters, alias } — alias from checkNewProfile
 * @param {Object} [opts]
 * @param {boolean} [opts.isDefault=false]
 * @returns {Promise<Object>} The new profile
 */
async function createProfile(profiles, { name, color, letters, alias }, { isDefault = false } = {}) {
    const newProfile = {
        id: generateId(),
        name: name.trim(),
        color,
        letters: letters.toUpperCase(),
        alias,
        isDefault,
        columns: DEFAULT_COLUMNS
    };

    await createEmptyProfileData(alias);

    profiles.push(newProfile);
    await writeDoc(PROFILES_DOC, profiles);
    return newProfile;
}

/**
 * Brings a profile's columns up to the current shape, in place: default
 * columns if it has none, fields added since, and the backlog column.
 * @param {Object} profile
 * @returns {boolean} Whether anything changed and needs writing.
 */
function migrateProfileColumns(profile) {
    // Auto-migrate: add default columns if the profile has none;
    // also backfill isBacklog field on existing columns and ensure a backlog column exists
    let profileModified = false;
    if (!profile.columns || profile.columns.length === 0) {
        profile.columns = structuredClone(DEFAULT_COLUMNS);
        profileModified = true;
    } else {
        for (const col of profile.columns) {
            if (col.isBacklog === undefined) {
                col.isBacklog = false;
                profileModified = true;
            }
        }
        // Backfill `celebrate` once: the last board column (highest order,
        // excluding the backlog) opts in, everything else opts out. This is
        // a one-time default, NOT a rule — once the field exists it is the
        // user's choice, so adding or reordering columns later must never
        // move the flag.
        if (profile.columns.some(col => col.celebrate === undefined)) {
            const lastBoardCol = profile.columns
                .filter(col => !col.isBacklog)
                .sort((a, b) => a.order - b.order)
                .pop();
            for (const col of profile.columns) {
                if (col.celebrate === undefined) {
                    col.celebrate = lastBoardCol ? col.id === lastBoardCol.id : false;
                }
            }
            profileModified = true;
        }
        // Ensure a backlog column exists for existing profiles
        if (!profile.columns.some(c => c.isBacklog)) {
            profile.columns.push({
                id: 'backlog',
                name: 'Backlog',
                order: profile.columns.length,
                hasArchive: false,
                isBacklog: true
            });
            profileModified = true;
        }
    }
    return profileModified;
}

/**
 * Middleware that resolves a profile alias from :profile param.
 * Attaches req.profileDocs, req.profile, and req.columns (sorted by order).
 * Auto-migrates: adds default columns if the profile has none.
 */
async function resolveProfile(req, res, next) {
    const alias = req.params.profile;

    if (!alias || typeof alias !== 'string' || !/^[a-zA-Z0-9]+$/.test(alias)) {
        return res.status(400).json({ error: 'Invalid profile alias' });
    }

    try {
        let profile = (await readDoc(PROFILES_DOC, [])).find(p => p.alias === alias);

        // A migration is written under the lock, from a fresh read: a page load
        // is many requests at once, and they would all find it missing.
        if (profile && migrateProfileColumns(profile)) {
            profile = await withDocLock(PROFILES_DOC, async () => {
                const profiles = await readDoc(PROFILES_DOC, []);
                const fresh = profiles.find(p => p.alias === alias);
                if (fresh && migrateProfileColumns(fresh)) await writeDoc(PROFILES_DOC, profiles);
                return fresh;
            });
        }

        if (!profile) {
            return res.status(404).json({ error: 'Profile not found' });
        }

        // Storage keys of this profile's documents.
        req.profileDocs = Object.fromEntries(
            Object.entries(PROFILE_DOCUMENTS).map(([field, name]) => [field, `${alias}/${name}`])
        );
        req.profile = profile;
        // Columns sorted by order for consistent use across handlers
        req.columns = [...profile.columns].sort((a, b) => a.order - b.order);

        // Auto-create the categories document with defaults if missing (migration for existing profiles)
        if (!(await storage.exists(req.profileDocs.categories))) {
            await withDocLock(req.profileDocs.categories, async () => {
                if (await storage.exists(req.profileDocs.categories)) return;
                await writeDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
            });
        }

        next();
    } catch (error) {
        res.status(500).json({ error: 'Failed to resolve profile' });
    }
}

// ===========================================
// Profile CRUD API Routes
// ===========================================

/**
 * Ensures profiles have a valid isDefault field.
 * If no profile has isDefault: true, the first profile becomes default.
 * @param {Array<Object>} profiles - Array of profile objects
 * @returns {boolean} Whether profiles were modified
 */
function normalizeProfileDefaults(profiles) {
    if (profiles.length === 0) return false;
    const hasDefault = profiles.some(p => p.isDefault === true);
    if (!hasDefault) {
        profiles[0].isDefault = true;
        return true;
    }
    return false;
}

/**
 * All profiles, with exactly one default. Repairs the stored list when needed.
 * @returns {Promise<Array<Object>>}
 */
const readProfiles = () => withDocLock(PROFILES_DOC, async () => {
    const profiles = await readDoc(PROFILES_DOC, []);
    if (normalizeProfileDefaults(profiles)) await writeDoc(PROFILES_DOC, profiles);
    return profiles;
});

// GET all profiles
app.get('/api/profiles', async (req, res) => {
    try {
        res.json(await readProfiles());
    } catch (error) {
        res.status(500).json({ error: 'Failed to read profiles' });
    }
});

// GET default profile
app.get('/api/profiles/default', async (req, res) => {
    try {
        const profiles = await readDoc(PROFILES_DOC, []);
        normalizeProfileDefaults(profiles);
        const defaultProfile = profiles.find(p => p.isDefault === true) || profiles[0];
        if (!defaultProfile) {
            return res.status(404).json({ error: 'No profiles found' });
        }
        res.json(defaultProfile);
    } catch (error) {
        res.status(500).json({ error: 'Failed to read default profile' });
    }
});

// POST create new profile
app.post('/api/profiles', writeLimiter, lockProfiles(async (req, res) => {
    try {
        const profiles = await readDoc(PROFILES_DOC, []);
        const check = checkNewProfile(profiles, req.body);
        if (check.error) {
            return res.status(400).json({ error: check.error });
        }
        const { name, color, letters } = req.body;
        res.status(201).json(await createProfile(profiles, { name, color, letters, alias: check.alias }));
    } catch (error) {
        console.error('Error creating profile:', error);
        res.status(500).json({ error: 'Failed to create profile' });
    }
}));

// PUT update profile
app.put('/api/profiles/:id', writeLimiter, lockProfiles(async (req, res) => {
    try {
        const profiles = await readDoc(PROFILES_DOC, []);
        const profileIndex = profiles.findIndex(p => p.id === req.params.id);

        if (profileIndex === -1) {
            return res.status(404).json({ error: 'Profile not found' });
        }

        const validation = validateProfileInput(req.body);
        if (!validation.valid) {
            return res.status(400).json({ error: validation.errors.join('; ') });
        }

        const { name, color, letters, isDefault } = req.body;
        const profile = profiles[profileIndex];
        const others = profiles.filter(p => p !== profile);
        const oldAlias = profile.alias;
        const newAlias = name === undefined ? oldAlias : toCamelCase(name.trim());

        // Every check comes before the first change: a rename moves the
        // profile's documents, and one refused after that would leave them
        // under a name no profile has.
        if (!newAlias) {
            return res.status(400).json({ error: 'Profile name must contain at least one alphanumeric character' });
        }
        if (newAlias !== oldAlias && newAlias === RESERVED_ALIAS) {
            return res.status(400).json({ error: RESERVED_ALIAS_ERROR });
        }
        const aliasTaken = newAlias !== oldAlias && others.find(p => isSameAlias(p.alias, newAlias));
        if (aliasTaken) {
            return res.status(400).json({ error: `A profile with alias "${aliasTaken.alias}" already exists` });
        }
        const colorTaken = color !== undefined && others.find(p => p.color === color);
        if (colorTaken) {
            const colorName = EPIC_COLORS_SERVER.find(c => c.hex === color)?.name || color;
            return res.status(400).json({ error: `Color "${colorName}" is already used by profile "${colorTaken.name}"` });
        }
        const lettersTaken = letters !== undefined && others.find(p => p.letters === letters.toUpperCase());
        if (lettersTaken) {
            return res.status(400).json({ error: `Letters "${letters.toUpperCase()}" are already used by profile "${lettersTaken.name}"` });
        }
        // The same alias in another case is the same folder on macOS and Windows.
        if (!isSameAlias(oldAlias, newAlias) && await hasProfileAttachments(newAlias)) {
            return res.status(400).json({ error: `The data folder still holds attached files of an earlier profile "${newAlias}". Choose another name.` });
        }

        // Only one profile can be default
        if (isDefault === true) {
            others.forEach(p => { p.isDefault = false; });
            profile.isDefault = true;
        }
        if (color !== undefined) profile.color = color;
        if (letters !== undefined) profile.letters = letters.toUpperCase();
        if (name !== undefined) profile.name = name.trim();

        // Re-key the profile's documents and attachments if the alias changed
        if (newAlias !== oldAlias) {
            profile.alias = newAlias;
            try {
                await storage.renameProfile(oldAlias, newAlias);
            } catch (error) {
                if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error;
                return res.status(400).json({ error: `The data folder still holds a folder "${newAlias}" of an earlier profile. Choose another name.` });
            }
            try {
                await renameProfileAttachments(oldAlias, newAlias);
                await writeDoc(PROFILES_DOC, profiles);
            } catch (error) {
                // Put it back: the profile list still has the old alias, and
                // the board would open empty.
                await storage.renameProfile(newAlias, oldAlias);
                await renameProfileAttachments(newAlias, oldAlias);
                throw error;
            }
        } else {
            await writeDoc(PROFILES_DOC, profiles);
        }

        res.json(profiles[profileIndex]);
    } catch (error) {
        console.error('Error updating profile:', error);
        res.status(500).json({ error: 'Failed to update profile' });
    }
}));

// DELETE profile
app.delete('/api/profiles/:id', writeLimiter, lockProfiles(async (req, res) => {
    try {
        const profiles = await readDoc(PROFILES_DOC, []);
        const profileIndex = profiles.findIndex(p => p.id === req.params.id);

        if (profileIndex === -1) {
            return res.status(404).json({ error: 'Profile not found' });
        }

        if (profiles.length <= 1) {
            return res.status(400).json({ error: 'Cannot delete the last profile' });
        }

        const wasDefault = profiles[profileIndex].isDefault;
        const alias = profiles[profileIndex].alias;
        profiles.splice(profileIndex, 1);

        // If we deleted the default profile, make the first remaining one default
        if (wasDefault && profiles.length > 0) {
            profiles[0].isDefault = true;
        }

        await writeDoc(PROFILES_DOC, profiles);

        // Remove the profile's documents and attachments — best effort. If
        // this fails the profile is still gone from app state; what is left
        // behind is clutter and doesn't break anything.
        try {
            await storage.removeProfile(alias);
            await removeProfileAttachments(alias);
        } catch (rmErr) {
            console.warn(`Profile ${alias} removed; data cleanup failed:`, rmErr.message);
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Error deleting profile:', error);
        res.status(500).json({ error: 'Failed to delete profile' });
    }
}));

// ===========================================
// First-run install
// ===========================================

/** The first profile's avatar colour (Sky Blue), as before the installer existed. */
const FIRST_PROFILE_COLOR = '#54A0FF';

// GET install state — answers before and after install
app.get('/api/install', (req, res) => {
    res.json({
        installed: storage !== null,
        storage: storage ? storage.kind : null,
        storageKinds: storageLayer.KINDS.map(id => ({ id, available: storageLayer.isAvailable(id) })),
        dataFolderMissing: storage === null && dataFolderMissing
    });
});

// POST install — record the storage kind, open it, create the first profile
// (body: { profileName, storage }). The theme is the client's: like every
// theme choice it lives in localStorage, under the alias returned here.
app.post('/api/install', writeLimiter, async (req, res) => {
    if (storage) {
        return res.status(409).json({ error: 'Already installed' });
    }

    const { profileName, storage: kind } = req.body;
    // Avatar letters: the initials of the first two words, or the first two
    // letters of a one-word name; P when the name has no Latin letter at all.
    const words = (typeof profileName === 'string' && profileName.toUpperCase().match(/[A-Z]+/g)) || [];
    const letters = (words.length > 1 ? words[0][0] + words[1][0] : words.join('').slice(0, 2)) || 'P';
    const profile = { name: profileName, color: FIRST_PROFILE_COLOR, letters };

    const fields = {};
    const check = checkNewProfile([], profile);
    if (check.error) fields.profileName = check.error;
    if (!storageLayer.KINDS.includes(kind)) {
        fields.storage = `Storage must be one of ${storageLayer.KINDS.join(', ')}`;
    } else if (!storageLayer.isAvailable(kind)) {
        fields.storage = `${kind} storage is not available on Node ${process.version}`;
    }
    if (Object.keys(fields).length > 0) {
        return res.status(400).json({ error: Object.values(fields).join('; '), fields });
    }

    storageLayer.writeInstall(kind);
    try {
        storage = storageLayer.open(kind);
        const created = await createProfile([], { ...profile, alias: check.alias }, { isDefault: true });
        res.status(201).json({ alias: created.alias });
        if (!ON_CLOUDFLARE) warnOfOtherServer();
    } catch (error) {
        console.error('Install failed:', error);
        // Undo, so the installer can run again: no record, no profiles
        // document, no open driver.
        const failed = storage;
        storage = null;
        storageLayer.removeInstall();
        if (failed) {
            try {
                await failed.remove(PROFILES_DOC);
                await failed.removeProfile(check.alias);
                await failed.close();
            } catch { /* best effort — without the record and the profiles document this is a fresh install again */ }
        }
        res.status(500).json({ error: 'Install failed' });
    }
});

// ===========================================
// Backup — the whole install, out and back in
// ===========================================

const backup = require('./lib/backup')({
    parseKey: (key) => storageLayer.parseKey(key),
    GLOBAL_DOCUMENTS: [PROFILES_DOC, AI_CONFIG_DOC],
    PROFILE_DOCUMENTS: Object.values(PROFILE_DOCUMENTS),
    PRIVATE_DOCUMENT: AI_CONFIG_DOC,
    validateProfileInput,
    MAX_PROFILES,
    APP_VERSION: require('./package.json').version
});

/** Longest an import waits for the requests already in flight before giving up. */
const IMPORT_DRAIN_TIMEOUT_MS = 30000;

/**
 * Resolves once the import is the only request left in the gate, or rejects
 * after IMPORT_DRAIN_TIMEOUT_MS — a provider stream that never ends must not
 * hold the whole app shut.
 * @returns {Promise<void>}
 */
function waitForOtherRequests() {
    return new Promise((resolve, reject) => {
        if (importGate.active <= 1) return resolve();
        const timer = setTimeout(() => {
            importGate.onDrained = null;
            reject(new Error('Other requests are still running. Try the import again in a moment.'));
        }, IMPORT_DRAIN_TIMEOUT_MS);
        importGate.onDrained = () => {
            clearTimeout(timer);
            importGate.onDrained = null;
            resolve();
        };
    });
}

// An import is a whole install, so it arrives as raw bytes under its own cap
// and is parsed here. The cap is generous: every report keeps a snapshot of the
// board, and an export that cannot be imported again is not a backup. Lower on
// Cloudflare, where the whole app has 128 MB of memory.
app.raw('/api/backup', { maxBytes: (ON_CLOUDFLARE ? 32 : 256) * 1024 * 1024 });

// GET backup — every document the install owns, the AI key included
app.get('/api/backup', async (req, res) => {
    try {
        const bundle = await backup.exportBundle(storage);
        res.set('Content-Disposition', `attachment; filename="vanilla-board-backup-${bundle.exportedAt.split('T')[0]}.json"`);
        res.set('Cache-Control', 'no-store');
        res.json(bundle);
    } catch (error) {
        console.error('Error exporting backup:', error);
        res.status(500).json({ error: 'Failed to export backup' });
    }
});

/**
 * Moves attached files along when a backup brings a profile back under the
 * name it had before a rename: they are stored under the alias, and no backup
 * holds them. Never replaces files, never fails the import it follows.
 * @param {Array<Object>} before - The profiles before the import
 * @param {Array<Object>} after - The profiles it brought
 * @param {string[]} removed - Aliases no profile has any more
 */
async function followRenamedProfiles(before, after, removed) {
    const aliasNow = new Map(after.map(p => [p.id, p.alias]));
    for (const { id, alias } of before) {
        const newAlias = aliasNow.get(id);
        if (!newAlias || !removed.includes(alias)) continue;
        try {
            if (!(await hasProfileAttachments(newAlias))) await renameProfileAttachments(alias, newAlias);
        } catch (error) {
            console.warn(`Attached files of ${alias} could not be moved to ${newAlias}:`, error.message);
        }
    }
}

/**
 * Replaces everything in this install with a backup's text and answers the
 * request: what an import and a safety-copy restore share.
 * @param {Object} res
 * @param {string} text - The bundle, as JSON.
 * @param {Function} [beforeWrite] - Gets the bundle once nothing else is
 *   running, before anything is replaced. If it throws, nothing is.
 */
async function replaceInstall(res, text, beforeWrite) {
    // Two imports can both pass the gate before either closes it.
    if (importGate.importing) {
        return res.status(503).json({ error: 'A backup is being imported. Try again in a moment.' });
    }

    let bundle;
    try {
        bundle = JSON.parse(text);
    } catch {
        return res.status(400).json({ error: 'The backup is not valid JSON' });
    }
    const check = backup.validateBundle(bundle);
    if (check.error) {
        return res.status(400).json({ error: check.error });
    }

    importGate.importing = true;
    try {
        try {
            await waitForOtherRequests();
        } catch (error) {
            return res.status(503).json({ error: error.message });
        }
        // "mywork" here and "myWork" in the backup are one folder on macOS and
        // Windows: replacing one with the other would delete what it wrote.
        const oldProfiles = await readDoc(PROFILES_DOC, []);
        const current = oldProfiles.map(p => p.alias);
        for (const alias of check.aliases) {
            const clash = current.find(c => c !== alias && isSameAlias(c, alias));
            if (clash) {
                return res.status(400).json({ error: `The backup's profile "${alias}" and "${clash}" here differ only in capital letters. Rename the one here first.` });
            }
        }
        if (beforeWrite) {
            try {
                await beforeWrite(bundle);
            } catch (error) {
                console.error('Safety copy before a restore failed:', error);
                return res.status(500).json({ error: 'Could not make a safety copy first; nothing was changed.' });
            }
        }
        try {
            const result = await backup.importBundle(storage, bundle);
            await followRenamedProfiles(oldProfiles, bundle.documents[PROFILES_DOC], result.removed);
            res.json(result);
        } catch (error) {
            console.error('Backup import failed:', error);
            res.status(500).json({
                error: error.rollbackFailed
                    ? 'Import failed part-way and could not be undone. Import the backup again.'
                    : 'Import failed; nothing was changed.'
            });
        }
    } finally {
        importGate.importing = false;
    }
}

// POST backup — replace everything in this install with the bundle (raw JSON body)
app.post('/api/backup', writeLimiter, (req, res) => replaceInstall(res, req.rawBody.toString('utf8')));

// ===========================================
// Safety copies — backups kept in the data folder
// ===========================================

const safetyCopies = ON_CLOUDFLARE ? null : require('./lib/safety-copies')({ DATA_DIR });

/** There is no data folder to keep copies in on Cloudflare. */
function requireSafetyCopies(req, res, next) {
    if (!safetyCopies) return res.status(501).json({ error: 'Safety copies are only available on a local install' });
    next();
}

/** Writes what GET /api/backup would answer as a new safety copy. */
const makeSafetyCopy = async () => safetyCopies.create(await backup.exportBundle(storage));

app.post('/api/backup/safety-copy', requireSafetyCopies, writeLimiter, async (req, res) => {
    try {
        res.status(201).json(await makeSafetyCopy());
    } catch (error) {
        console.error('Error making a safety copy:', error);
        res.status(500).json({ error: 'Failed to make a safety copy' });
    }
});

// Names, dates and sizes only: a copy holds the AI key.
app.get('/api/backup/safety-copies', requireSafetyCopies, async (req, res) => {
    try {
        res.json(await safetyCopies.list());
    } catch (error) {
        console.error('Error listing safety copies:', error);
        res.status(500).json({ error: 'Failed to list safety copies' });
    }
});

app.post('/api/backup/safety-copies/:name/restore', requireSafetyCopies, writeLimiter, async (req, res) => {
    try {
        // Read before the new copy is made: making it may remove old ones.
        const text = await safetyCopies.read(req.params.name);
        if (text === null) return res.status(404).json({ error: 'Safety copy not found' });
        await replaceInstall(res, text, async (bundle) => {
            await makeSafetyCopy();
            // A copy undoes changes to the boards. The AI provider stays as it
            // is now: a key deleted since must not come back into use.
            const aiConfig = await readDoc(AI_CONFIG_DOC, null);
            if (aiConfig) bundle.documents[AI_CONFIG_DOC] = aiConfig;
            else delete bundle.documents[AI_CONFIG_DOC];
        });
    } catch (error) {
        console.error('Error restoring a safety copy:', error);
        res.status(500).json({ error: 'Failed to restore the safety copy' });
    }
});

// ===========================================
// MCP — what AI apps may do
// ===========================================

/** Each level includes the ones before it. mcp.js enforces them. */
const MCP_ACCESS_LEVELS = ['off', 'read', 'daily', 'full'];
const MCP_DEFAULT_ACCESS = 'daily';

/**
 * The access level and how to start mcp.js. A stored value this version does
 * not know means off.
 * @returns {Promise<{access: string, levels: string[], command: string|null, script: string|null}>}
 */
async function mcpSettings() {
    // mcp.js reaches the board over plain HTTP, which Access would refuse.
    if (ON_CLOUDFLARE) return { access: 'off', levels: ['off'], command: null, script: null };
    const doc = await readDoc(MCP_CONFIG_DOC, null);
    const access = doc === null ? MCP_DEFAULT_ACCESS
        : MCP_ACCESS_LEVELS.includes(doc.access) ? doc.access : 'off';
    return { access, levels: MCP_ACCESS_LEVELS, command: 'node', script: path.join(__dirname, 'mcp.js') };
}

app.get('/api/mcp', async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store');
        res.json(await mcpSettings());
    } catch (error) {
        console.error('Error reading MCP settings:', error);
        res.status(500).json({ error: 'Failed to read MCP settings' });
    }
});

app.put('/api/mcp', writeLimiter, async (req, res) => {
    if (ON_CLOUDFLARE) return res.status(501).json({ error: 'MCP is only available on a local install' });
    const access = req.body?.access;
    if (!MCP_ACCESS_LEVELS.includes(access)) {
        return res.status(400).json({ error: `access must be one of ${MCP_ACCESS_LEVELS.join(', ')}` });
    }
    try {
        await writeDoc(MCP_CONFIG_DOC, { access });
        res.json(await mcpSettings());
    } catch (error) {
        console.error('Error saving MCP settings:', error);
        res.status(500).json({ error: 'Failed to save MCP settings' });
    }
});

// ===========================================
// Profile-Scoped API Routes
// ===========================================

/**
 * What a page can read from one profile. Each name is also its address:
 * GET /api/:profile/tasks, GET /api/:profile/ai/skills and so on.
 * @type {Object<string, (req: Object) => any>}
 */
const PROFILE_PARTS = {
    tasks: req => readDoc(req.profileDocs.tasks, []),
    archived: req => readDoc(req.profileDocs.archived, []),
    columns: req => req.columns,
    categories: req => readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES),
    epics: req => readDoc(req.profileDocs.epics, []),
    notes: req => readDoc(req.profileDocs.notes, { content: '' }),
    'ai/memory': req => readDoc(req.profileDocs.aiMemory, []),
    'ai/proposals': req => readDoc(req.profileDocs.aiProposals, []),
    'ai/skills': req => readDoc(req.profileDocs.aiSkills, []),
    'ai/staged': req => readDoc(req.profileDocs.aiStaged, []),
    // The active conversation, with its transcript
    'ai/conversation': async req => {
        const store = await readConversationStore(req);
        const active = store.conversations.find(c => c.id === store.activeId);
        return {
            id: active.id,
            title: active.title,
            skillIds: active.skillIds || [],
            mode: active.mode || 'chat',
            messages: active.messages || []
        };
    },
    // The saved conversations, newest first, without transcripts
    'ai/conversations': async req => {
        const store = await readConversationStore(req);
        const conversations = [...store.conversations]
            .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0))
            .map(toConversationSummary);
        return { activeId: store.activeId, conversations };
    }
};

/** What every profile shares, readable in the same request as the parts above. */
const SHARED_PARTS = {
    profiles: () => readProfiles(),
    'ai/availability': () => aiAvailability()
};

for (const [part, read] of Object.entries(PROFILE_PARTS)) {
    app.get(`/api/:profile/${part}`, resolveProfile, async (req, res) => {
        try {
            res.json(await read(req));
        } catch (error) {
            res.status(500).json({ error: `Failed to read ${part}` });
        }
    });
}

// GET several parts in one answer: ?parts=tasks,epics,ai/skills. One part that
// cannot be read is named in `failed`; the others still arrive.
app.get('/api/:profile/read', resolveProfile, async (req, res) => {
    const readers = { ...PROFILE_PARTS, ...SHARED_PARTS };
    const names = [...new Set((req.query.parts || '').split(','))];
    const unknown = names.find(name => !Object.hasOwn(readers, name));
    if (unknown !== undefined) return res.status(400).json({ error: `Unknown part "${unknown}"` });

    const results = await Promise.allSettled(names.map(async name => readers[name](req)));
    res.json({
        parts: Object.fromEntries(names.map((name, i) => [name, results[i].value])),
        failed: names.filter((name, i) => results[i].status === 'rejected')
    });
});

// POST create new task
app.post('/api/:profile/tasks', resolveProfile, writeLimiter, lockTasks(async (req, res) => {
    try {
        // Load categories for validation
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const validCategoryIds = new Set(categories.map(c => c.id));

        // Validate input
        const validation = validateTaskInput(req.body, { requireTitle: true, validCategoryIds });
        if (!validation.valid) {
            return res.status(400).json({ error: validation.errors.join('; ') });
        }

        const tasks = await readDoc(req.profileDocs.tasks, []);
        const { title, description = '', priority = false } = req.body;

        // Use status from body if it's a valid column ID, otherwise default to first column
        const validColumnIds = new Set(req.columns.map(c => c.id));
        const requestedStatus = req.body.status;
        const columnId = (requestedStatus && validColumnIds.has(requestedStatus))
            ? requestedStatus
            : req.columns[0].id;

        // Get max position in target column
        const defaultColTasks = tasks.filter(t => t.status === columnId);
        const maxPosition = defaultColTasks.length > 0
            ? Math.max(...defaultColTasks.map(t => t.position)) + 1
            : 0;

        const category = req.body.category !== undefined ? Number(req.body.category) : 1;
        const epicId = req.body.epicId || null;

        const newTask = {
            id: generateId(),
            title: title.trim(),
            description: typeof description === 'string' ? description.trim() : '',
            priority: Boolean(priority),
            category,
            epicId,
            status: columnId,
            position: maxPosition,
            log: [],
            createdDate: new Date().toISOString(),
            deadline:    req.body.deadline    || null,
            snoozeUntil: req.body.snoozeUntil || null,
            points:      req.body.points != null ? Number(req.body.points) : null
        };
        stampCompletion(newTask, null, req.columns);

        tasks.push(newTask);
        await writeDoc(req.profileDocs.tasks, tasks);
        res.status(201).json(newTask);
    } catch (error) {
        res.status(500).json({ error: 'Failed to create task' });
    }
}));

// PUT update task
app.put('/api/:profile/tasks/:id', resolveProfile, writeLimiter, lockTasks(async (req, res) => {
    try {
        // Load categories for validation and logging
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const validCategoryIds = new Set(categories.map(c => c.id));
        const categoryLookup = new Map(categories.map(c => [c.id, c.name]));

        // Validate input (title not required for updates)
        const validation = validateTaskInput(req.body, { requireTitle: false, validCategoryIds });
        if (!validation.valid) {
            return res.status(400).json({ error: validation.errors.join('; ') });
        }

        const tasks = await readDoc(req.profileDocs.tasks, []);
        const taskIndex = tasks.findIndex(t => t.id === req.params.id);

        if (taskIndex === -1) {
            return res.status(404).json({ error: 'Task not found' });
        }

        const { title, description, priority, category, epicId, base } = req.body;

        const conflicts = fieldsChangedSince(tasks[taskIndex], req.body, base);
        if (conflicts.length) {
            return res.status(409).json({ error: 'The task was changed somewhere else', conflicts, task: tasks[taskIndex] });
        }

        if (title !== undefined) tasks[taskIndex].title = title.trim();
        if (description !== undefined) tasks[taskIndex].description = description.trim();
        if (priority !== undefined) tasks[taskIndex].priority = Boolean(priority);

        // Handle epicId change (no logging per spec)
        if (epicId !== undefined) {
            tasks[taskIndex].epicId = epicId || null;
        }

        const { deadline, snoozeUntil, points } = req.body;
        if (deadline    !== undefined) tasks[taskIndex].deadline    = deadline    || null;
        if (snoozeUntil !== undefined) tasks[taskIndex].snoozeUntil = snoozeUntil || null;
        if (points      !== undefined) tasks[taskIndex].points      = points != null ? Number(points) : null;

        // Handle category change with logging
        if (category !== undefined) {
            const newCategory = Number(category);
            const oldCategory = tasks[taskIndex].category || 1;
            if (newCategory !== oldCategory) {
                const oldLabel = categoryLookup.get(oldCategory) || 'Non categorized';
                const newLabel = categoryLookup.get(newCategory) || 'Non categorized';
                if (!tasks[taskIndex].log) tasks[taskIndex].log = [];
                tasks[taskIndex].log.push({
                    date: new Date().toISOString(),
                    action: `Category changed from ${oldLabel} to ${newLabel}`
                });
            }
            tasks[taskIndex].category = newCategory;
        }

        await writeDoc(req.profileDocs.tasks, tasks);
        res.json(tasks[taskIndex]);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update task' });
    }
}));

// DELETE task
app.delete('/api/:profile/tasks/:id', resolveProfile, writeLimiter, lockTasks(async (req, res) => {
    try {
        const tasks = await readDoc(req.profileDocs.tasks, []);
        const taskIndex = tasks.findIndex(t => t.id === req.params.id);

        if (taskIndex === -1) {
            return res.status(404).json({ error: 'Task not found' });
        }

        tasks.splice(taskIndex, 1);
        await writeDoc(req.profileDocs.tasks, tasks);
        await removeTaskAttachments(req.params.profile, req.params.id);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete task' });
    }
}));

// ===========================================
// Task Attachments
// ===========================================

// Upload bodies arrive as raw bytes, not multipart/form-data: the client
// hands `fetch` the File object directly and puts the metadata in headers.
// No boundary parsing, no encoding overhead, no dependency.
app.raw('/api/:profile/tasks/:id/attachments');

/**
 * Attachments need somewhere to keep the bytes. On Cloudflare there is no
 * disk yet, so every attachment route says so plainly; the client shows the
 * error as a toast like any other failed upload.
 */
function requireAttachmentStore(req, res, next) {
    if (ATTACHMENTS_AVAILABLE) return next();
    res.status(501).json({ error: 'Attachments are not available on Cloudflare yet' });
}

// POST upload an attachment (raw body; name in X-Attachment-Name, type in Content-Type)
app.post('/api/:profile/tasks/:id/attachments', requireAttachmentStore, resolveProfile, writeLimiter, lockAnyTask(async (req, res) => {
    try {
        const bytes = req.rawBody;
        if (!bytes || bytes.length === 0) {
            return res.status(400).json({ error: 'Empty upload' });
        }
        if (bytes.length > MAX_ATTACHMENT_SIZE) {
            return res.status(413).json({
                error: `File is larger than the ${formatBytes(MAX_ATTACHMENT_SIZE)} limit`
            });
        }

        const alias = req.params.profile;
        const taskId = req.params.id;

        const found = await findTaskInAnyStore(req.profileDocs, taskId);
        if (!found) return res.status(404).json({ error: 'Task not found' });

        const task = found.list[found.index];
        const existing = Array.isArray(task.attachments) ? task.attachments : [];
        if (existing.length >= MAX_ATTACHMENTS_PER_TASK) {
            return res.status(400).json({
                error: `Maximum of ${MAX_ATTACHMENTS_PER_TASK} attachments per task`
            });
        }

        const usedBytes = await profileAttachmentBytes(alias);
        if (usedBytes + bytes.length > MAX_PROFILE_ATTACHMENT_BYTES) {
            return res.status(400).json({
                error: `Attachment storage for this profile is full (${formatBytes(MAX_PROFILE_ATTACHMENT_BYTES)}). Delete some files first.`
            });
        }

        const declared = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const known = ATTACHMENT_TYPES[declared];
        const attachment = {
            id: generateId(),
            name: sanitizeAttachmentName(req.headers['x-attachment-name']),
            mime: known ? declared : ATTACHMENT_FALLBACK.mime,
            ext: known ? known.ext : ATTACHMENT_FALLBACK.ext,
            size: bytes.length,
            uploadedAt: new Date().toISOString()
        };

        const destPath = attachmentFilePath(alias, taskId, attachment);
        if (!destPath) return res.status(400).json({ error: 'This task cannot hold attachments' });
        await fs.mkdir(attachmentsDir(alias, taskId), { recursive: true });

        // Same write-then-rename dance as the JSON storage driver: a killed process
        // leaves a .tmp behind, never a half-written attachment the metadata
        // already claims is complete. 0600 matches the app's other private data.
        const tmpPath = `${destPath}.${process.pid}.tmp`;   // the id in destPath is already unique
        await fs.writeFile(tmpPath, bytes, { mode: 0o600 });
        try {
            await fs.rename(tmpPath, destPath);
        } catch (err) {
            try { await fs.unlink(tmpPath); } catch {}
            throw err;
        }

        task.attachments = [...existing, attachment];
        try {
            await writeDoc(found.key, found.list);
        } catch (err) {
            // Metadata never landed, so nothing references this file — remove
            // it rather than leave a byte charge against the profile budget.
            try { await fs.unlink(destPath); } catch {}
            throw err;
        }

        res.status(201).json(attachment);
    } catch (error) {
        console.error('Error uploading attachment:', error);
        res.status(500).json({ error: 'Failed to upload attachment' });
    }
}));

// GET download or preview an attachment. `?download=1` forces a save dialog
// even for types that would otherwise render in the browser.
app.get('/api/:profile/tasks/:id/attachments/:attachmentId', requireAttachmentStore, resolveProfile, async (req, res) => {
    try {
        const alias = req.params.profile;
        const taskId = req.params.id;

        const found = await findTaskInAnyStore(req.profileDocs, taskId);
        if (!found) return res.status(404).json({ error: 'Task not found' });

        const attachments = found.list[found.index].attachments || [];
        const attachment = attachments.find(a => a.id === req.params.attachmentId);
        if (!attachment) return res.status(404).json({ error: 'Attachment not found' });

        const filePath = attachmentFilePath(alias, taskId, attachment);
        if (!filePath || !(await fileExists(filePath))) {
            return res.status(404).json({ error: 'Attachment file is missing' });
        }

        const type = ATTACHMENT_TYPES[attachment.mime];
        const inline = Boolean(type && type.inline) && req.query.download !== '1';

        // nosniff keeps the browser from second-guessing the stored type and
        // rendering, say, a .bin as HTML in this app's own origin.
        res.set('Content-Type', attachment.mime || ATTACHMENT_FALLBACK.mime);
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Disposition', buildContentDisposition(inline, attachment.name));
        // Content at a given attachment id never changes — only new ids appear.
        res.set('Cache-Control', 'private, max-age=31536000, immutable');
        res.sendFile(filePath);
    } catch (error) {
        console.error('Error reading attachment:', error);
        res.status(500).json({ error: 'Failed to read attachment' });
    }
});

// DELETE an attachment
app.delete('/api/:profile/tasks/:id/attachments/:attachmentId', requireAttachmentStore, resolveProfile, writeLimiter, lockAnyTask(async (req, res) => {
    try {
        const alias = req.params.profile;
        const taskId = req.params.id;

        const found = await findTaskInAnyStore(req.profileDocs, taskId);
        if (!found) return res.status(404).json({ error: 'Task not found' });

        const task = found.list[found.index];
        const attachments = Array.isArray(task.attachments) ? task.attachments : [];
        const index = attachments.findIndex(a => a.id === req.params.attachmentId);
        if (index === -1) return res.status(404).json({ error: 'Attachment not found' });

        const [removed] = attachments.splice(index, 1);
        task.attachments = attachments;
        await writeDoc(found.key, found.list);

        // Metadata is the source of truth; the file is now unreferenced either
        // way, so unlink failures are logged rather than surfaced as an error.
        const filePath = attachmentFilePath(alias, taskId, removed);
        if (filePath) {
            try { await fs.unlink(filePath); } catch { /* already gone */ }
        }
        if (attachments.length === 0) {
            try { await fs.rmdir(attachmentsDir(alias, taskId)); } catch { /* not empty or absent */ }
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Error deleting attachment:', error);
        res.status(500).json({ error: 'Failed to delete attachment' });
    }
}));

// ===========================================
// Quick Capture
// ===========================================

/**
 * Longest captured note accepted. Anything past the title cap spills into the
 * description rather than being truncated away.
 */
const CAPTURE_MAX_LENGTH = 2000;

/**
 * POST capture a note as a task — the hallway-conversation path.
 *
 * Deliberately does NOT call the AI. Capture must be instant and must never
 * fail: this endpoint only writes a task and returns it. Classification is a
 * separate, optional, slower request the client fires afterwards.
 *
 * `needsFiling: true` marks it as unreviewed so the card shows a marker and a
 * later review pass can find it.
 */
app.post('/api/:profile/capture', resolveProfile, writeLimiter, lockTasks(async (req, res) => {
    try {
        const raw = typeof req.body.text === 'string' ? req.body.text.trim() : '';
        if (!raw) {
            return res.status(400).json({ error: 'Capture text is required' });
        }
        if (raw.length > CAPTURE_MAX_LENGTH) {
            return res.status(400).json({ error: `Capture must be ${CAPTURE_MAX_LENGTH} characters or less` });
        }

        const tasks = await readDoc(req.profileDocs.tasks, []);

        // Land in the first non-backlog column. Classification may move it.
        const targetColumn = req.columns.find(c => !c.isBacklog) || req.columns[0];

        // Everything past the title cap is preserved in the description —
        // a captured note is the user's own words and must never be lost.
        const overflows = raw.length > VALIDATION.TITLE_MAX_LENGTH;

        for (const t of tasks) {
            if (t.status === targetColumn.id) t.position += 1;
        }

        const newTask = {
            id: generateId(),
            title: overflows ? raw.slice(0, VALIDATION.TITLE_MAX_LENGTH) : raw,
            description: overflows ? raw : '',
            priority: false,
            category: DEFAULT_CATEGORY_ID,
            epicId: null,
            status: targetColumn.id,
            position: 0,
            log: [{ date: new Date().toISOString(), action: 'Captured' }],
            createdDate: new Date().toISOString(),
            deadline: null,
            snoozeUntil: null,
            points: null,
            needsFiling: true
        };

        tasks.push(newTask);
        await writeDoc(req.profileDocs.tasks, tasks);
        res.status(201).json(newTask);
    } catch (error) {
        console.error('Capture failed:', error);
        res.status(500).json({ error: 'Failed to capture note' });
    }
}));

/**
 * POST classify a captured task — the slow, optional half of capture.
 *
 * Every failure path leaves the task exactly as captured with `needsFiling`
 * still true. The caller treats this as best-effort: the note is already safe
 * on the board before this runs.
 */
app.post('/api/:profile/tasks/:id/classify', resolveProfile, aiLimiter, async (req, res) => {
    try {
        const tasks = await readDoc(req.profileDocs.tasks, []);
        const taskIndex = tasks.findIndex(t => t.id === req.params.id);
        if (taskIndex === -1) return res.status(404).json({ error: 'Task not found' });

        // This is the one route where the AI writes without review, and the
        // exception is scoped to a note the user just captured. Enforce that
        // here rather than trusting the client to only call it after capture:
        // otherwise the AI can rewrite the title of any task on the board.
        if (!tasks[taskIndex].needsFiling) {
            return res.status(400).json({ error: 'Only unfiled captures can be classified' });
        }

        const resolved = await resolveActiveAiConfig();
        if (!resolved.ok) {
            // Not an error the user needs to act on mid-capture — the task
            // stands, it just keeps its "needs filing" marker.
            return res.status(200).json({ classified: false, reason: resolved.error, task: tasks[taskIndex] });
        }

        const [epics, categories] = await Promise.all([
            readDoc(req.profileDocs.epics, []),
            readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES)
        ]);

        let task = tasks[taskIndex];
        const noteText = task.description || task.title;
        const timeZone = zoneOf(req.body?.timeZone);
        const systemPrompt = buildClassifyPrompt({
            epics, categories, columns: req.columns,
            today: dayIn(new Date(), timeZone)
        });

        let toolInput;
        try {
            const call = resolved.providerMeta.format === 'anthropic'
                ? await callAnthropicAi(resolved.apiKey, resolved.model, systemPrompt,
                    [{ role: 'user', content: noteText }], [CLASSIFY_TASK_TOOL])
                : await callOpenAiCompatibleAi(resolved.baseUrl, resolved.apiKey, resolved.model, systemPrompt,
                    [{ role: 'user', content: noteText }], [CLASSIFY_TASK_TOOL]);
            toolInput = call.toolCalls.find(c => c.name === CLASSIFY_TASK_TOOL.name)?.input;
        } catch (aiErr) {
            return res.status(200).json({ classified: false, reason: aiErr.message, task });
        }

        if (!toolInput || typeof toolInput !== 'object') {
            return res.status(200).json({ classified: false, reason: 'Model returned no classification', task });
        }

        await withDocLock(req.profileDocs.tasks, async () => {
            // Re-read after the provider call, which takes seconds. The array read
            // before it is now stale: anything the user did meanwhile — capturing
            // another note, or hitting Undo on this one — is already on disk, and
            // writing the old array back would silently revert it.
            const freshTasks = await readDoc(req.profileDocs.tasks, []);
            const freshIndex = freshTasks.findIndex(t => t.id === req.params.id);
            if (freshIndex === -1) {
                // Undone or deleted while the model was thinking. Filing it again
                // would resurrect a task the user deliberately removed.
                return res.status(200).json({ classified: false, reason: 'Task no longer exists', task: null });
            }
            tasks.length = 0;
            tasks.push(...freshTasks);
            task = tasks[freshIndex];

            // Everything below is advisory input from a model — validate each field
            // against what this profile actually has before writing any of it.
            const validEpicIds = new Set(epics.map(e => e.id));
            const validCategoryIds = new Set(categories.map(c => c.id));
            const validColumnIds = new Set(req.columns.filter(c => !c.hasArchive).map(c => c.id));

            if (typeof toolInput.title === 'string') {
                const cleaned = toolInput.title.trim().slice(0, VALIDATION.TITLE_MAX_LENGTH);
                // Keep the original wording in the description when the title is
                // rewritten — the user's own phrasing is the record of what was said.
                if (cleaned && cleaned !== task.title) {
                    if (!task.description) task.description = task.title;
                    task.title = cleaned;
                }
            }
            if (typeof toolInput.epicId === 'string' && validEpicIds.has(toolInput.epicId)) {
                task.epicId = toolInput.epicId;
            }
            if (validCategoryIds.has(Number(toolInput.category))) {
                task.category = Number(toolInput.category);
            }
            if (typeof toolInput.priority === 'boolean') {
                task.priority = toolInput.priority;
            }
            if (STORY_POINTS.includes(Number(toolInput.points))) {
                task.points = Number(toolInput.points);
            }
            if (typeof toolInput.columnId === 'string' && validColumnIds.has(toolInput.columnId)
                && toolInput.columnId !== task.status) {
                const from = req.columns.find(c => c.id === task.status);
                const to   = req.columns.find(c => c.id === toolInput.columnId);
                for (const t of tasks) {
                    if (t.id !== task.id && t.status === toolInput.columnId) t.position += 1;
                }
                task.status = toolInput.columnId;
                task.position = 0;
                task.log.push({
                    date: new Date().toISOString(),
                    action: `Filed into '${to.name}'${from ? ` from '${from.name}'` : ''}`
                });
            }
            if (typeof toolInput.deadline === 'string') {
                task.deadline = deadlineMoment(toolInput.deadline, timeZone) || task.deadline;
            }

            task.needsFiling = false;
            await writeDoc(req.profileDocs.tasks, tasks);
            res.json({ classified: true, task });
        });
    } catch (error) {
        console.error('Classification failed:', error);
        res.status(500).json({ error: 'Failed to classify task' });
    }
});

// POST move task between columns or reorder
app.post('/api/:profile/tasks/:id/move', resolveProfile, writeLimiter, lockTasks(async (req, res) => {
    try {
        // Validate input using dynamic column IDs from the profile
        const validColumnIds = new Set(req.columns.map(c => c.id));
        const validation = validateMoveInput(req.body, validColumnIds);
        if (!validation.valid) {
            return res.status(400).json({ error: validation.errors.join('; ') });
        }

        const tasks = await readDoc(req.profileDocs.tasks, []);
        const taskIndex = tasks.findIndex(t => t.id === req.params.id);

        if (taskIndex === -1) {
            return res.status(404).json({ error: 'Task not found' });
        }

        const { newStatus, newPosition } = req.body;
        const task = tasks[taskIndex];
        const oldStatus = task.status;

        // Use column display names from the profile for the log entry
        const columnNameMap = new Map(req.columns.map(c => [c.id, c.name]));

        // If moving to different column, add log entry
        if (newStatus && newStatus !== oldStatus) {
            const oldName = columnNameMap.get(oldStatus) || oldStatus;
            const newName = columnNameMap.get(newStatus) || newStatus;
            if (!task.log) task.log = []; // legacy/imported tasks may lack the field
            task.log.push({
                date: new Date().toISOString(),
                action: `Moved from ${oldName} to ${newName}`
            });
            task.status = newStatus;
            stampCompletion(task, oldStatus, req.columns);
        }

        // Update position
        if (newPosition !== undefined) {
            // Get all tasks in the target column
            const targetColumn = newStatus || task.status;
            const columnTasks = tasks.filter(t => t.status === targetColumn && t.id !== task.id);

            // Insert task at new position
            task.position = newPosition;

            // Reorder other tasks in the column
            columnTasks.sort((a, b) => a.position - b.position);
            let pos = 0;
            for (const t of columnTasks) {
                if (pos === newPosition) pos++;
                t.position = pos;
                pos++;
            }
        }

        await writeDoc(req.profileDocs.tasks, tasks);
        res.json(task);
    } catch (error) {
        res.status(500).json({ error: 'Failed to move task' });
    }
}));

/**
 * Keeps `completedDate` in step with the column a task is in: set when it
 * enters a done column (`hasArchive`), gone when it leaves for an open one.
 *
 * @param {Object} task - Mutated in place; `status` is already the new column
 * @param {string|null} oldStatus - The column it came from, null for a new task
 * @param {Array<Object>} columns
 */
function stampCompletion(task, oldStatus, columns) {
    const isDone = (id) => Boolean(columns.find(c => c.id === id)?.hasArchive);
    if (!isDone(task.status)) delete task.completedDate;
    else if (!task.completedDate || !isDone(oldStatus)) task.completedDate = new Date().toISOString();
}

/** The date of a task's newest log entry, as written; undefined when it has none. */
function lastLogDate(task) {
    return (task.log || []).map(entry => entry.date).filter(date => !isNaN(Date.parse(date))).pop();
}

/**
 * When a task was finished, as stored, or null if it is not finished.
 *
 * `completedDate` is the answer when it is there; null means archived without
 * being finished. Tasks finished up to 2.70
 * lack it: archived ones have `archivedDate`, and the rest fall back to the
 * newest log entry — for them that is the move into the done column.
 *
 * @param {Object} task
 * @param {Set<string>} doneColumnIds - Columns that count as finished
 * @returns {string|null} A moment, or a bare day from an old log entry
 */
function taskCompletedAt(task, doneColumnIds) {
    const isArchived = task.status === 'archived';
    if (!isArchived && !doneColumnIds.has(task.status)) return null;
    if (isArchived && task.completedDate === null) return null;
    return task.completedDate || (isArchived && task.archivedDate) || lastLogDate(task) || null;
}

/**
 * Start of the UTC day containing `stamp`, for old log entries only.
 *
 * Up to 2.70 a log entry held a bare day: `new Date().toISOString()` split at
 * the T, so a **UTC** day, which `Date.parse` reads back as UTC midnight.
 * Flooring in local time mixes the two — east of Greenwich, local midnight is
 * *later* than the UTC midnight it is compared against, so work logged that
 * day is ruled out.
 */
function startOfDayUtc(stamp) {
    const d = new Date(stamp);
    d.setUTCHours(0, 0, 0, 0);
    return d.getTime();
}

/** Default reporting window when there is no previous report to measure from. */
const DEFAULT_REPORT_PERIOD_DAYS = 7;

// POST generate report (snapshot only, no archiving)
app.post('/api/:profile/reports/generate', resolveProfile, writeLimiter, lockReports(async (req, res) => {
    try {
        const tasks = await readDoc(req.profileDocs.tasks, []);
        const reports = await readDoc(req.profileDocs.reports, []);
        const notes = await readDoc(req.profileDocs.notes, { content: '' });
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const categoryLookup = new Map(categories.map(c => [c.id, c.name]));

        const now = new Date();
        // The title names the reader's week, which near midnight on Sunday is
        // not always the server's.
        const [year, month, day] = dayIn(now, zoneOf(req.body?.timeZone)).split('-').map(Number);
        const today = new Date(year, month - 1, day);
        const weekNumber = getWeekNumber(today);
        const dateRange = formatDateRange(today);

        // Epic names are carried into the report so a summary can group by
        // silo later, even if the epic is renamed or deleted afterwards.
        const epics = await readDoc(req.profileDocs.epics, []);
        const epicLookup = new Map(epics.map(e => [e.id, e]));

        // Without its description, and without fields that are empty. Every
        // report lists the whole board, so with descriptions a year of weekly
        // reports on 1,000 tasks took 51 MB.
        const nameTask = t => {
            const epicName = epicLookup.get(t.epicId)?.name;
            return {
                id: t.id,
                title: t.title,
                category: t.category || 1,
                categoryName: categoryLookup.get(t.category || 1) || 'Non categorized',
                ...(t.epicId && { epicId: t.epicId }),
                ...(epicName && { epicName }),
                ...(t.points && { points: t.points })
            };
        };
        // What was worked on keeps its description: that is the record.
        const mapTask = t => ({ ...nameTask(t), ...(t.description && { description: t.description }) });

        // Snapshot all columns in board order, capturing current column names
        const columnsSnapshot = req.columns.map(col => ({
            columnId: col.id,
            columnName: col.name,
            tasks: tasks.filter(t => t.status === col.id).map(nameTask)
        }));

        // ---- The reporting period ----
        //
        // A report used to be a board snapshot: it answered "what is on my
        // board", not "what did I do". For a weekly catch-up the second
        // question is the one that matters, so the report now covers the span
        // since the previous one — which is exactly "since we last spoke".
        const previous = reports.length
            ? reports.reduce((a, b) => (Date.parse(a.generatedDate) > Date.parse(b.generatedDate) ? a : b))
            : null;
        const previousAt = previous ? Date.parse(previous.generatedDate) : NaN;
        const usePrevious = !isNaN(previousAt);
        const periodStart = usePrevious
            ? previousAt
            : now.getTime() - DEFAULT_REPORT_PERIOD_DAYS * 86400000;

        const doneColumnIds = new Set(req.columns.filter(c => c.hasArchive).map(c => c.id));

        // Moments are compared exactly. A bare day from an old log entry is
        // not: a report generated at 15:20 would rule out everything finished
        // earlier the same day, because the log says only "2026-08-29" (i.e.
        // midnight). Those are measured against the start of the period's day.
        // Erring toward one duplicated item at a boundary is far better than
        // silently dropping a day of work from a report shown to a manager.
        const periodStartDay = startOfDayUtc(periodStart);
        const inPeriod = (date) => {
            const at = Date.parse(date);
            return at >= (isBareDay(date) ? periodStartDay : periodStart) && at <= now.getTime();
        };

        // Finished work lives in two places: a done column (not archived yet)
        // and the archive. Both count, or everything archived during the week
        // silently vanishes from the report — which is what used to happen.
        const archivedTasks = await readDoc(req.profileDocs.archived, []);
        const completed = [...tasks, ...archivedTasks]
            .filter(t => inPeriod(taskCompletedAt(t, doneColumnIds)))
            .map(mapTask);

        const completedIds = new Set(completed.map(t => t.id));
        const openTasks = tasks.filter(t =>
            !completedIds.has(t.id) &&
            req.columns.some(c => c.id === t.status) &&
            !doneColumnIds.has(t.status)
        );

        const activity = {
            completed,
            // Moved during the period but not finished — the "in flight" story.
            advanced: openTasks
                .filter(t => (t.log || []).some(e => inPeriod(e.date)))
                .map(mapTask),
            created: openTasks
                .filter(t => inPeriod(t.createdDate))
                .map(mapTask),
            // Things worth raising rather than reporting: overdue, or open and
            // untouched for the whole period.
            attention: openTasks
                .filter(t =>
                    (t.deadline && Date.parse(t.deadline) < now.getTime()) ||
                    ![t.createdDate, ...(t.log || []).map(e => e.date)].some(inPeriod)
                )
                .map(nameTask)
        };

        const report = {
            id: generateId(),
            title: `Week ${weekNumber} (${dateRange})`,
            generatedDate: now.toISOString(),
            weekNumber,
            dateRange,
            period: {
                start: new Date(periodStart).toISOString(),
                end: now.toISOString(),
                since: usePrevious ? 'previous-report' : 'default-window'
            },
            activity,
            content: {
                columns: columnsSnapshot
            },
            notes: notes.content || ''
        };

        reports.push(report);
        await writeDoc(req.profileDocs.reports, reports);

        res.json(report);
    } catch (error) {
        console.error('Report generation error:', error);
        res.status(500).json({ error: 'Failed to generate report' });
    }
}));

// POST archive tasks from a specific column (no report generation)
app.post('/api/:profile/tasks/archive', resolveProfile, writeLimiter, lockTasksAndArchive(async (req, res) => {
    try {
        const tasks = await readDoc(req.profileDocs.tasks, []);
        const archivedTasks = await readDoc(req.profileDocs.archived, []);
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const categoryLookup = new Map(categories.map(c => [c.id, c.name]));

        // Resolve which column to archive from
        let targetColumnId;
        if (req.body.columnId) {
            const col = req.columns.find(c => c.id === req.body.columnId);
            if (!col) return res.status(400).json({ error: 'Invalid column ID' });
            targetColumnId = col.id;
        } else {
            // Fallback: first column with hasArchive: true
            const archiveCol = req.columns.find(c => c.hasArchive);
            targetColumnId = archiveCol ? archiveCol.id : req.columns[req.columns.length - 1].id;
        }

        const doneTasks = tasks.filter(t => t.status === targetColumnId);

        if (doneTasks.length === 0) {
            return res.status(400).json({ error: 'No tasks to archive in this column' });
        }

        // Capture IDs BEFORE mutating, since doneTasks holds references into tasks.
        // Filtering by `t.status !== 'done'` after the loop would keep them (status
        // is now 'archived'), and hardcoding 'done' breaks archive from other columns.
        const archivedIds = new Set(doneTasks.map(t => t.id));
        const archivedAt = new Date().toISOString();
        const isDoneColumn = req.columns.find(c => c.id === targetColumnId)?.hasArchive;
        for (const task of doneTasks) {
            // Finished before `completedDate` existed: keep the date a report
            // has already used, or archiving would make it "completed" again.
            if (!task.completedDate) task.completedDate = isDoneColumn ? lastLogDate(task) || archivedAt : null;
            task.status = 'archived';
            // Store category name so it persists even if category is later deleted
            task.categoryName = categoryLookup.get(task.category || 1) || 'Non categorized';
            // When it left the board, which is not when it was finished.
            task.archivedDate = archivedAt;
            archivedTasks.push(task);
        }

        const activeTasks = tasks.filter(t => !archivedIds.has(t.id));

        // Write archived first: per-document writes are atomic but the pair is
        // not, so a crash between the two must fail toward a harmless
        // duplicate (task in both documents) — never toward loss (task in neither)
        await writeDoc(req.profileDocs.archived, archivedTasks);
        await writeDoc(req.profileDocs.tasks, activeTasks);

        res.json({ success: true, archivedCount: doneTasks.length });
    } catch (error) {
        console.error('Archive error:', error);
        res.status(500).json({ error: 'Failed to archive tasks' });
    }
}));

// GET full profile data export — one JSON bundle of everything the profile
// owns. Backs the "your data, your machine" promise with a one-click export.
// Read-only: what imports back is the whole-install backup (GET /api/backup).
app.get('/api/:profile/export', resolveProfile, async (req, res) => {
    try {
        const [tasks, archivedTasks, epics, categories, notes, reports, stagedTasks] = await Promise.all([
            readDoc(req.profileDocs.tasks, []),
            readDoc(req.profileDocs.archived, []),
            readDoc(req.profileDocs.epics, []),
            readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES),
            readDoc(req.profileDocs.notes, { content: '' }),
            readDoc(req.profileDocs.reports, []),
            readDoc(req.profileDocs.aiStaged, [])
        ]);

        const date = new Date().toISOString().split('T')[0];
        // Content-Disposition lets the endpoint double as a direct download link
        res.set('Content-Disposition', `attachment; filename="vanilla-board-${req.params.profile}-${date}.json"`);
        res.json({
            formatVersion: 1,
            exportedAt: new Date().toISOString(),
            profile: req.profile, // includes columns
            tasks,
            archivedTasks,
            epics,
            categories,
            notes,
            reports,
            stagedTasks
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to export profile data' });
    }
});

// POST restore archived task to the first column
app.post('/api/:profile/archived/:id/restore', resolveProfile, writeLimiter, lockTasksAndArchive(async (req, res) => {
    try {
        const taskId = req.params.id;

        const archivedTasks = await readDoc(req.profileDocs.archived, []);
        const taskIndex = archivedTasks.findIndex(t => t.id === taskId);

        if (taskIndex === -1) {
            return res.status(404).json({ error: 'Archived task not found' });
        }

        const task = archivedTasks[taskIndex];

        // First column (columns are already sorted by order via resolveProfile)
        const firstColumn = req.columns[0];
        if (!firstColumn) {
            return res.status(500).json({ error: 'No columns found for this profile' });
        }

        const tasks = await readDoc(req.profileDocs.tasks, []);

        // Re-index existing tasks in the first column to make room at position 0
        tasks.forEach(t => {
            if (t.status === firstColumn.id) {
                t.position = (t.position || 0) + 1;
            }
        });

        // Restore task: set status to first column, position 0
        task.status = firstColumn.id;
        task.position = 0;
        // Open again: what archiving recorded no longer holds.
        delete task.archivedDate;
        delete task.categoryName;
        // Its category may be gone, and a new one could get the same id.
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        if (!categories.some(c => c.id === task.category)) task.category = DEFAULT_CATEGORY_ID;
        stampCompletion(task, null, req.columns);

        // Add restore log entry
        if (!task.log) task.log = [];
        task.log.push({ date: new Date().toISOString(), action: 'Restored to board' });

        tasks.unshift(task);

        // Remove from archived
        archivedTasks.splice(taskIndex, 1);

        await writeDoc(req.profileDocs.tasks, tasks);
        await writeDoc(req.profileDocs.archived, archivedTasks);

        res.json({ task });
    } catch (error) {
        console.error('Restore error:', error);
        res.status(500).json({ error: 'Failed to restore task' });
    }
}));

/**
 * POST write (or rewrite) a report's AI summary.
 *
 * Separate from generation on purpose: a report must appear instantly and
 * must never fail because a model was slow or absent. The client fires this
 * afterwards, and the same endpoint backs the Regenerate button — the first
 * phrasing is not always the one you want to put in front of your manager.
 *
 * Always answers 200: `{ summarised: false, reason }` when the AI cannot
 * help, with the report untouched.
 */
app.post('/api/:profile/reports/:id/summarise', resolveProfile, aiLimiter, async (req, res) => {
    try {
        const reports = await readDoc(req.profileDocs.reports, []);
        const report = reports.find(r => r.id === req.params.id);
        if (!report) return res.status(404).json({ error: 'Report not found' });

        if (!report.activity) {
            // Reports generated before v2.56.0 are board snapshots with no
            // period, so there is nothing honest to summarise.
            return res.status(200).json({
                summarised: false,
                reason: 'This report predates period tracking. Generate a new one to summarise it.',
                report
            });
        }

        const resolved = await resolveActiveAiConfig();
        if (!resolved.ok) {
            return res.status(200).json({ summarised: false, reason: resolved.error, report });
        }

        const [epics, memories, tasks] = await Promise.all([
            readDoc(req.profileDocs.epics, []),
            readDoc(req.profileDocs.aiMemory, []),
            readDoc(req.profileDocs.tasks, [])
        ]);

        // A report names the tasks that need attention without their
        // descriptions; the model gets those from the board as it is now.
        const descriptions = new Map(tasks.map(t => [t.id, t.description]));
        const attention = (report.activity.attention || [])
            .map(t => ({ ...t, description: t.description ?? descriptions.get(t.id) }));
        const systemPrompt = buildReportSummaryPrompt(
            { ...report, activity: { ...report.activity, attention } },
            epics, memories, zoneOf(req.body?.timeZone));
        const messages = [{ role: 'user', content: 'Summarise this period for my one-to-one.' }];

        let call;
        try {
            call = resolved.providerMeta.format === 'anthropic'
                ? await callAnthropicAi(resolved.apiKey, resolved.model, systemPrompt, messages, [WRITE_REPORT_SUMMARY_TOOL])
                : await callOpenAiCompatibleAi(resolved.baseUrl, resolved.apiKey, resolved.model, systemPrompt, messages, [WRITE_REPORT_SUMMARY_TOOL]);
        } catch (aiErr) {
            return res.status(200).json({ summarised: false, reason: aiErr.message, report });
        }

        const input = call.toolCalls.find(c => c.name === WRITE_REPORT_SUMMARY_TOOL.name)?.input;
        if (!input || typeof input.tldr !== 'string') {
            return res.status(200).json({ summarised: false, reason: 'The model returned no summary', report });
        }

        // Model output is advisory: epic names are matched against the ones
        // actually in the report, so a hallucinated silo cannot appear in a
        // document being taken into a meeting.
        const knownEpics = new Set(
            [...(report.activity.completed || []), ...(report.activity.advanced || []),
             ...(report.activity.created || []), ...(report.activity.attention || [])]
                .map(t => t.epicName || 'Unfiled')
        );
        const epicByName = new Map(epics.map(e => [e.name, e]));

        report.summary = {
            tldr: input.tldr.trim().slice(0, 600),
            silos: (Array.isArray(input.silos) ? input.silos : [])
                .filter(silo => silo && typeof silo.epic === 'string' && knownEpics.has(silo.epic))
                .map(silo => ({
                    epic: silo.epic,
                    stakeholder: epicByName.get(silo.epic)?.stakeholder || '',
                    bullets: (Array.isArray(silo.bullets) ? silo.bullets : [])
                        .filter(b => typeof b === 'string' && b.trim())
                        .map(b => b.trim().slice(0, 300))
                        .slice(0, 6)
                }))
                .filter(silo => silo.bullets.length > 0),
            attention: (Array.isArray(input.attention) ? input.attention : [])
                .filter(a => typeof a === 'string' && a.trim())
                .map(a => a.trim().slice(0, 300))
                .slice(0, 6),
            generatedAt: new Date().toISOString(),
            model: resolved.model
        };

        // Same re-read as classify: the reports array was read before a
        // provider call that takes seconds, so writing it back wholesale would
        // revert any report generated or deleted meanwhile.
        await withDocLock(req.profileDocs.reports, async () => {
            const freshReports = await readDoc(req.profileDocs.reports, []);
            const freshIndex = freshReports.findIndex(r => r.id === req.params.id);
            if (freshIndex === -1) {
                return res.json({ summarised: false, reason: 'Report was deleted while summarising' });
            }
            freshReports[freshIndex].summary = report.summary;

            await writeDoc(req.profileDocs.reports, freshReports);
            res.json({ summarised: true, report: freshReports[freshIndex] });
        });
    } catch (error) {
        console.error('Report summary failed:', error);
        res.status(500).json({ error: 'Failed to summarise report' });
    }
});

// GET all reports; ?view=list leaves out what is in them
app.get('/api/:profile/reports', resolveProfile, async (req, res) => {
    try {
        const reports = await readDoc(req.profileDocs.reports, []);
        res.json(req.query.view !== 'list' ? reports
            : reports.map(({ id, title, generatedDate, dateRange }) => ({ id, title, generatedDate, dateRange })));
    } catch (error) {
        res.status(500).json({ error: 'Failed to read reports' });
    }
});

// GET specific report
app.get('/api/:profile/reports/:id', resolveProfile, async (req, res) => {
    try {
        const reports = await readDoc(req.profileDocs.reports, []);
        const report = reports.find(r => r.id === req.params.id);

        if (!report) {
            return res.status(404).json({ error: 'Report not found' });
        }

        res.json(report);
    } catch (error) {
        res.status(500).json({ error: 'Failed to read report' });
    }
});

// PUT update report title
app.put('/api/:profile/reports/:id', resolveProfile, writeLimiter, lockReports(async (req, res) => {
    try {
        const { title } = req.body;

        // Validate title
        if (title !== undefined) {
            if (typeof title !== 'string') {
                return res.status(400).json({ error: 'Title must be a string' });
            }
            if (title.trim().length > VALIDATION.REPORT_TITLE_MAX_LENGTH) {
                return res.status(400).json({ error: `Title must be ${VALIDATION.REPORT_TITLE_MAX_LENGTH} characters or less` });
            }
        }

        const reports = await readDoc(req.profileDocs.reports, []);
        const reportIndex = reports.findIndex(r => r.id === req.params.id);

        if (reportIndex === -1) {
            return res.status(404).json({ error: 'Report not found' });
        }

        if (title) {
            reports[reportIndex].title = title.trim();
        }

        await writeDoc(req.profileDocs.reports, reports);
        res.json(reports[reportIndex]);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update report' });
    }
}));

// DELETE report
app.delete('/api/:profile/reports/:id', resolveProfile, writeLimiter, lockReports(async (req, res) => {
    try {
        const reports = await readDoc(req.profileDocs.reports, []);
        const reportIndex = reports.findIndex(r => r.id === req.params.id);

        if (reportIndex === -1) {
            return res.status(404).json({ error: 'Report not found' });
        }

        reports.splice(reportIndex, 1);
        await writeDoc(req.profileDocs.reports, reports);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete report' });
    }
}));

// POST save notes
app.post('/api/:profile/notes', resolveProfile, writeLimiter, locked(f => f.notes)(async (req, res) => {
    try {
        const { content, base } = req.body;

        // Validate content length
        if (content !== undefined && typeof content === 'string' && content.length > VALIDATION.NOTES_MAX_LENGTH) {
            return res.status(400).json({ error: `Notes must be ${VALIDATION.NOTES_MAX_LENGTH} characters or less` });
        }

        const notes = { content: typeof content === 'string' ? content : '' };
        // `base` is the text the change was made from. When the stored text is
        // neither that nor the new one, saving would wipe someone else's words.
        const stored = (await readDoc(req.profileDocs.notes, notes)).content;
        if (base !== undefined && stored !== base && stored !== notes.content) {
            return res.status(409).json({ error: 'The notes were changed somewhere else', content: stored });
        }
        await writeDoc(req.profileDocs.notes, notes);
        res.json(notes);
    } catch (error) {
        res.status(500).json({ error: 'Failed to save notes' });
    }
}));

// ===========================================
// Epic API Routes
// ===========================================

/**
 * Validates an epic's context fields — the stakeholder, cadence and
 * expectations that turn an epic from a topic into a silo you manage.
 * All optional; empty string clears.
 * @param {Object} data - Request body
 * @returns {{valid: boolean, errors: string[]}}
 */
function validateEpicContext(data) {
    const errors = [];
    for (const field of ['stakeholder', 'cadence', 'expectations']) {
        if (data[field] === undefined) continue;
        if (typeof data[field] !== 'string') {
            errors.push(`${field} must be a string`);
        } else if (data[field].length > EPIC_CONTEXT_MAX_LENGTH) {
            errors.push(`${field} must be ${EPIC_CONTEXT_MAX_LENGTH} characters or less`);
        }
    }
    return { valid: errors.length === 0, errors };
}

/**
 * Applies epic context fields from a request body onto an epic in place.
 * Shared by create and update so the two can't drift.
 * @param {Object} epic
 * @param {Object} data - Request body
 */
function applyEpicContext(epic, data) {
    for (const field of ['stakeholder', 'cadence', 'expectations']) {
        if (data[field] !== undefined) epic[field] = data[field].trim();
    }
}

// POST create new epic
app.post('/api/:profile/epics', resolveProfile, writeLimiter, lockEpics(async (req, res) => {
    try {
        const epics = await readDoc(req.profileDocs.epics, []);

        if (epics.length >= MAX_EPICS) {
            return res.status(400).json({ error: `Maximum of ${MAX_EPICS} epics allowed` });
        }

        const { name, color } = req.body;

        if (!name || typeof name !== 'string' || name.trim() === '') {
            return res.status(400).json({ error: 'Epic name is required' });
        }

        if (name.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
            return res.status(400).json({ error: `Epic name must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less` });
        }

        if (!color || typeof color !== 'string') {
            return res.status(400).json({ error: 'Epic color is required' });
        }

        // Validate color is one of the predefined colors
        const validColor = EPIC_COLORS_SERVER.find(c => c.hex === color);
        if (!validColor) {
            return res.status(400).json({ error: 'Invalid color selection' });
        }

        // Check color uniqueness
        const colorTaken = epics.find(e => e.color === color);
        if (colorTaken) {
            return res.status(400).json({ error: `Color "${validColor.name}" is already used by epic "${colorTaken.name}"` });
        }

        const contextValidation = validateEpicContext(req.body);
        if (!contextValidation.valid) {
            return res.status(400).json({ error: contextValidation.errors.join('; ') });
        }

        const alias = toCamelCase(name.trim());

        const newEpic = {
            id: generateId(),
            name: name.trim(),
            color,
            alias,
            // An epic is a silo you manage, not just a label: who asks about
            // it, how often, and what they expect. All optional.
            stakeholder: '',
            cadence: '',
            expectations: ''
        };
        applyEpicContext(newEpic, req.body);

        epics.push(newEpic);
        await writeDoc(req.profileDocs.epics, epics);
        res.status(201).json(newEpic);
    } catch (error) {
        res.status(500).json({ error: 'Failed to create epic' });
    }
}));

// PUT update epic
app.put('/api/:profile/epics/:id', resolveProfile, writeLimiter, lockEpics(async (req, res) => {
    try {
        const epics = await readDoc(req.profileDocs.epics, []);
        const epicIndex = epics.findIndex(e => e.id === req.params.id);

        if (epicIndex === -1) {
            return res.status(404).json({ error: 'Epic not found' });
        }

        const { name, color } = req.body;

        if (name !== undefined) {
            if (typeof name !== 'string' || name.trim() === '') {
                return res.status(400).json({ error: 'Epic name is required' });
            }
            if (name.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
                return res.status(400).json({ error: `Epic name must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less` });
            }
            epics[epicIndex].name = name.trim();
            epics[epicIndex].alias = toCamelCase(name.trim());
        }

        if (color !== undefined) {
            if (typeof color !== 'string') {
                return res.status(400).json({ error: 'Epic color must be a string' });
            }
            const validColor = EPIC_COLORS_SERVER.find(c => c.hex === color);
            if (!validColor) {
                return res.status(400).json({ error: 'Invalid color selection' });
            }
            // Check color uniqueness (excluding current epic)
            const colorTaken = epics.find(e => e.color === color && e.id !== req.params.id);
            if (colorTaken) {
                return res.status(400).json({ error: `Color "${validColor.name}" is already used by epic "${colorTaken.name}"` });
            }
            epics[epicIndex].color = color;
        }

        const contextValidation = validateEpicContext(req.body);
        if (!contextValidation.valid) {
            return res.status(400).json({ error: contextValidation.errors.join('; ') });
        }
        applyEpicContext(epics[epicIndex], req.body);

        await writeDoc(req.profileDocs.epics, epics);
        res.json(epics[epicIndex]);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update epic' });
    }
}));

// DELETE epic (removes epicId from all tasks that have it)
app.delete('/api/:profile/epics/:id', resolveProfile, writeLimiter, locked(f => f.epics, f => f.tasks, f => f.archived)(async (req, res) => {
    try {
        const epics = await readDoc(req.profileDocs.epics, []);
        const epicIndex = epics.findIndex(e => e.id === req.params.id);

        if (epicIndex === -1) {
            return res.status(404).json({ error: 'Epic not found' });
        }

        const epicId = req.params.id;
        epics.splice(epicIndex, 1);
        await writeDoc(req.profileDocs.epics, epics);

        // Remove epicId from all tasks that reference this epic
        const tasks = await readDoc(req.profileDocs.tasks, []);
        let tasksUpdated = false;
        for (const task of tasks) {
            if (task.epicId === epicId) {
                task.epicId = null;
                tasksUpdated = true;
            }
        }
        if (tasksUpdated) {
            await writeDoc(req.profileDocs.tasks, tasks);
        }

        // Also clean archived tasks
        const archivedTasks = await readDoc(req.profileDocs.archived, []);
        let archivedUpdated = false;
        for (const task of archivedTasks) {
            if (task.epicId === epicId) {
                task.epicId = null;
                archivedUpdated = true;
            }
        }
        if (archivedUpdated) {
            await writeDoc(req.profileDocs.archived, archivedTasks);
        }

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete epic' });
    }
}));

// ===========================================
// Column API Routes
// ===========================================

// POST create new column
app.post('/api/:profile/columns', resolveProfile, writeLimiter, lockColumns(async (req, res) => {
    try {
        const columns = req.profile.columns;

        if (columns.length >= MAX_COLUMNS) {
            return res.status(400).json({ error: `Maximum of ${MAX_COLUMNS} columns allowed` });
        }

        const { name, isBacklog } = req.body;
        if (!name || typeof name !== 'string' || name.trim() === '') {
            return res.status(400).json({ error: 'Column name is required' });
        }
        if (name.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
            return res.status(400).json({ error: `Column name must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less` });
        }
        // Exactly one backlog column per profile — a second one breaks
        // task-status lookups and the backlog page's single-column assumption
        if (isBacklog && columns.some(c => c.isBacklog)) {
            return res.status(400).json({ error: 'Profile already has a backlog column' });
        }

        const newColumn = {
            id: generateId(),
            name: name.trim(),
            order: columns.length,
            hasArchive: false,
            isBacklog: isBacklog ? true : false,
            // Off by default: `celebrate` is a deliberate per-column choice, and
            // a column added after setup shouldn't silently steal the flag.
            celebrate: false
        };

        columns.push(newColumn);
        const profiles = await readDoc(PROFILES_DOC, []);
        const idx = profiles.findIndex(p => p.alias === req.params.profile);
        if (idx !== -1) {
            profiles[idx].columns = columns;
            await writeDoc(PROFILES_DOC, profiles);
        }

        res.status(201).json(newColumn);
    } catch (error) {
        res.status(500).json({ error: 'Failed to create column' });
    }
}));

// PUT update a single column (rename / toggle hasArchive / toggle celebrate)
app.put('/api/:profile/columns/:id', resolveProfile, writeLimiter, lockColumns(async (req, res) => {
    try {
        const columns = req.profile.columns;
        const colIndex = columns.findIndex(c => c.id === req.params.id);

        if (colIndex === -1) {
            return res.status(404).json({ error: 'Column not found' });
        }

        const { name, hasArchive, isBacklog, celebrate } = req.body;

        if (name !== undefined) {
            if (typeof name !== 'string' || name.trim() === '') {
                return res.status(400).json({ error: 'Column name cannot be empty' });
            }
            if (name.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
                return res.status(400).json({ error: `Column name must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less` });
            }
            columns[colIndex].name = name.trim();
        }

        if (hasArchive !== undefined) {
            columns[colIndex].hasArchive = Boolean(hasArchive);
        }

        if (celebrate !== undefined) {
            columns[colIndex].celebrate = Boolean(celebrate);
        }

        // isBacklog is immutable after creation: unsetting it on the real
        // backlog column makes resolveProfile push a second column with
        // id "backlog" on the next request (duplicate ids), and setting it
        // on another column breaks the single-backlog invariant
        if (isBacklog !== undefined && Boolean(isBacklog) !== Boolean(columns[colIndex].isBacklog)) {
            return res.status(400).json({ error: 'isBacklog cannot be changed after creation' });
        }

        const profiles = await readDoc(PROFILES_DOC, []);
        const idx = profiles.findIndex(p => p.alias === req.params.profile);
        if (idx !== -1) {
            profiles[idx].columns = columns;
            await writeDoc(PROFILES_DOC, profiles);
        }

        res.json(columns[colIndex]);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update column' });
    }
}));

// PUT reorder all columns (send full array with updated order values)
app.put('/api/:profile/columns', resolveProfile, writeLimiter, lockColumns(async (req, res) => {
    try {
        const { columns: incomingColumns } = req.body;

        if (!Array.isArray(incomingColumns)) {
            return res.status(400).json({ error: 'columns must be an array' });
        }

        const existingIds = new Set(req.profile.columns.map(c => c.id));
        for (const col of incomingColumns) {
            if (!existingIds.has(col.id)) {
                return res.status(400).json({ error: `Unknown column id: ${col.id}` });
            }
        }

        // The incoming array must contain every existing column exactly once —
        // a subset (or a duplicate id padding the count) would silently drop
        // the omitted columns, orphaning their tasks and potentially deleting
        // the permanent backlog column
        const incomingIds = new Set(incomingColumns.map(c => c.id));
        if (incomingIds.size !== incomingColumns.length) {
            return res.status(400).json({ error: 'Duplicate column ids in reorder' });
        }
        for (const col of req.profile.columns) {
            if (!incomingIds.has(col.id)) {
                return res.status(400).json({ error: `Reorder is missing column: ${col.id}` });
            }
        }

        // Rebuild columns from incoming order, preserving all fields
        const colMap = new Map(req.profile.columns.map(c => [c.id, c]));
        const reordered = incomingColumns.map((col, idx) => ({
            ...colMap.get(col.id),
            order: idx
        }));

        const profiles = await readDoc(PROFILES_DOC, []);
        const pIdx = profiles.findIndex(p => p.alias === req.params.profile);
        if (pIdx !== -1) {
            profiles[pIdx].columns = reordered;
            await writeDoc(PROFILES_DOC, profiles);
        }

        res.json(reordered.sort((a, b) => a.order - b.order));
    } catch (error) {
        res.status(500).json({ error: 'Failed to reorder columns' });
    }
}));

// DELETE a column — tasks in it are moved to the first (default) column
app.delete('/api/:profile/columns/:id', resolveProfile, writeLimiter, lockColumns(async (req, res) => {
    try {
        const columns = req.profile.columns;

        if (columns.length <= 1) {
            return res.status(400).json({ error: 'Cannot delete the last column' });
        }

        const colIndex = columns.findIndex(c => c.id === req.params.id);
        if (colIndex !== -1 && columns[colIndex].isBacklog) {
            return res.status(400).json({ error: 'Cannot delete the backlog column' });
        }
        if (colIndex === -1) {
            return res.status(404).json({ error: 'Column not found' });
        }

        // Guard: don't allow deleting the last NON-backlog column. The board
        // page filters out backlog columns, so leaving only backlog would
        // render an empty board with no way to add tasks via the UI.
        const nonBacklogCount = columns.filter(c => c.id !== req.params.id && !c.isBacklog).length;
        if (nonBacklogCount === 0) {
            return res.status(400).json({ error: 'Cannot delete the last board column' });
        }

        const deletedColumn = columns[colIndex];
        const sorted = [...columns].sort((a, b) => a.order - b.order);
        // Default column is first non-deleted, non-backlog column (board page
        // can't show backlog, so moving tasks there would hide them).
        const defaultColumn = sorted.find(c => c.id !== deletedColumn.id && !c.isBacklog);

        // Move all tasks in the deleted column to the default column
        const tasks = await readDoc(req.profileDocs.tasks, []);
        let movedCount = 0;

        // Get max position in default column for appending
        const defaultColTasks = tasks.filter(t => t.status === defaultColumn.id);
        let nextPosition = defaultColTasks.length > 0
            ? Math.max(...defaultColTasks.map(t => t.position)) + 1
            : 0;

        for (const task of tasks) {
            if (task.status === deletedColumn.id) {
                task.status = defaultColumn.id;
                task.position = nextPosition++;
                if (!task.log) task.log = [];
                task.log.push({
                    date: new Date().toISOString(),
                    action: `Column '${deletedColumn.name}' deleted – moved to '${defaultColumn.name}'`
                });
                stampCompletion(task, deletedColumn.id, columns);
                movedCount++;
            }
        }

        if (movedCount > 0) {
            await writeDoc(req.profileDocs.tasks, tasks);
        }

        // Remove column and re-normalise order values
        columns.splice(colIndex, 1);
        columns.sort((a, b) => a.order - b.order).forEach((c, i) => { c.order = i; });

        const profiles = await readDoc(PROFILES_DOC, []);
        const pIdx = profiles.findIndex(p => p.alias === req.params.profile);
        if (pIdx !== -1) {
            profiles[pIdx].columns = columns;
            await writeDoc(PROFILES_DOC, profiles);
        }

        res.json({
            success: true,
            movedCount,
            defaultColumnName: defaultColumn.name
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete column' });
    }
}, f => f.tasks));

// ===========================================
// Category API Routes
// ===========================================

// POST create new category
app.post('/api/:profile/categories', resolveProfile, writeLimiter, lockCategories(async (req, res) => {
    try {
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);

        if (categories.length >= MAX_CATEGORIES) {
            return res.status(400).json({ error: `Maximum of ${MAX_CATEGORIES} categories allowed` });
        }

        const { name, icon } = req.body;

        if (!name || typeof name !== 'string' || name.trim() === '') {
            return res.status(400).json({ error: 'Category name is required' });
        }

        if (name.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
            return res.status(400).json({ error: `Category name must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less` });
        }

        if (!icon || typeof icon !== 'string') {
            return res.status(400).json({ error: 'Category icon is required' });
        }

        // The next free ID. Archived tasks keep the id of a deleted category,
        // and must not turn up under a new one that got it again.
        const archived = await readDoc(req.profileDocs.archived, []);
        const usedIds = [...categories.map(c => c.id), ...archived.map(t => Number(t.category) || 0)];
        const newCategory = {
            id: usedIds.reduce((max, id) => Math.max(max, id), 0) + 1,
            name: name.trim(),
            icon
        };

        categories.push(newCategory);
        await writeDoc(req.profileDocs.categories, categories);
        res.status(201).json(newCategory);
    } catch (error) {
        res.status(500).json({ error: 'Failed to create category' });
    }
}));

// PUT update category
app.put('/api/:profile/categories/:id', resolveProfile, writeLimiter, lockCategories(async (req, res) => {
    try {
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const categoryId = Number(req.params.id);
        const categoryIndex = categories.findIndex(c => c.id === categoryId);

        if (categoryIndex === -1) {
            return res.status(404).json({ error: 'Category not found' });
        }

        const { name, icon } = req.body;

        if (name !== undefined) {
            if (typeof name !== 'string' || name.trim() === '') {
                return res.status(400).json({ error: 'Category name is required' });
            }
            if (name.trim().length > VALIDATION.TITLE_MAX_LENGTH) {
                return res.status(400).json({ error: `Category name must be ${VALIDATION.TITLE_MAX_LENGTH} characters or less` });
            }
            categories[categoryIndex].name = name.trim();
        }

        if (icon !== undefined) {
            if (typeof icon !== 'string') {
                return res.status(400).json({ error: 'Icon must be a string' });
            }
            categories[categoryIndex].icon = icon;
        }

        await writeDoc(req.profileDocs.categories, categories);
        res.json(categories[categoryIndex]);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update category' });
    }
}));

// DELETE category (reassign active tasks to category 1, leave archived untouched)
app.delete('/api/:profile/categories/:id', resolveProfile, writeLimiter, locked(f => f.categories, f => f.tasks)(async (req, res) => {
    try {
        const categoryId = Number(req.params.id);

        if (categoryId === DEFAULT_CATEGORY_ID) {
            return res.status(400).json({ error: 'Cannot delete the default category' });
        }

        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const categoryIndex = categories.findIndex(c => c.id === categoryId);

        if (categoryIndex === -1) {
            return res.status(404).json({ error: 'Category not found' });
        }

        categories.splice(categoryIndex, 1);
        await writeDoc(req.profileDocs.categories, categories);

        // Reassign active tasks with deleted category to default
        const tasks = await readDoc(req.profileDocs.tasks, []);
        let tasksUpdated = false;
        for (const task of tasks) {
            if (task.category === categoryId) {
                task.category = DEFAULT_CATEGORY_ID;
                tasksUpdated = true;
            }
        }
        if (tasksUpdated) {
            await writeDoc(req.profileDocs.tasks, tasks);
        }

        // Archived tasks are left untouched (keep old category number)

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete category' });
    }
}));

// ===========================================
// AI Helper Functions
// ===========================================



/**
 * ===========================================
 * The interview
 * ===========================================
 *
 * The assistant knows the board but not the world around it — who Marlow is,
 * what ACME do, what an abbreviation stands for. None of that is derivable
 * from the data, so the only way to get it is to ask.
 *
 * The questions are grounded in a digest computed here, in code, across every
 * task including the archive: recurring title prefixes, capitalised names that
 * appear repeatedly, epics with no stakeholder recorded. Sending the archive
 * itself would cost thousands of tokens to say what a hundred characters can.
 *
 * Computing it in code has a second benefit: the digest renders with the AI
 * switched off, so the config page can always show what it would ask about.
 */

/** Ignored when scanning titles for names — common words that capitalise. */
// Tool schemas: the shapes the model is asked to emit. Their descriptions are
// the only place it learns when each verb applies, so they live together.
const {
    PROPOSE_TASKS_TOOL,
    CLASSIFY_TASK_TOOL,
    PROPOSE_MEMORY_TOOL,
    WRITE_REPORT_SUMMARY_TOOL,
    PROPOSE_CHANGES_TOOL
} = require('./lib/ai-schemas')({ STORY_POINTS, PROPOSAL_KINDS });

// Validators: everything the model says is untrusted input until it has been
// through here. This is the layer that makes propose-first mean something.
const {
    MAX_SKILLS,
    MAX_MEMORIES,
    normaliseSkillInput,
    validateMemoryText,
    normaliseMemory,
    normaliseProposal,
    applyProposal,
    normaliseStagedTask,
    extractTasksFromText
} = require('./lib/ai-validators')({
    VALIDATION,
    STORY_POINTS,
    DEFAULT_CATEGORY_ID,
    PROPOSAL_KINDS,
    PROPOSAL_REASON_MAX_LENGTH,
    generateId,
    normaliseMemoryCategory,
    validateTaskInput,
    validateMoveInput,
    fieldsChangedSince,
    stampCompletion
});


// Prompt construction: pure functions, no I/O, so the exact text a request
// would send can be asserted without a provider.
const {
    buildInterviewDigest,
    buildInterviewPrompt,
    selectActiveSkills,
    renderSkillsForPrompt,
    renderChatContext,
    renderMemoryForPrompt,
    buildReportSummaryPrompt,
    buildClassifyPrompt,
    buildBoardSnapshot,
    buildAiSystemPromptWithBoard,
    buildAiSystemPrompt,
    getSkippedSkillIds
} = require('./lib/ai-prompts')({
    STORY_POINTS,
    DEFAULT_CATEGORY_ID,
    MEMORY_CATEGORIES,
    normaliseMemoryCategory
});































/**
 * Builds the AI system prompt, injecting the current board plus the profile's
 * epics and categories.
 * @param {Object} ctx
 * @param {Array<Object>} ctx.epics
 * @param {Array<Object>} ctx.categories
 * @param {Array<Object>} ctx.columns
 * @param {Array<Object>} ctx.tasks
 * @returns {string}
 */





/**
 * Resolves the active AI configuration into everything a provider call needs.
 * @returns {Promise<{ok: true, cfg: Object, providerMeta: Object, model: string,
 *                     apiKey: string, baseUrl: string}
 *                  | {ok: false, status: number, error: string}>}
 */
async function resolveActiveAiConfig() {
    const aiConfig = migrateAiConfig(await readDoc(AI_CONFIG_DOC, {}));
    const cfg = (aiConfig.configs || []).find(c => c.id === aiConfig.activeConfigId);
    if (!cfg) {
        return { ok: false, status: 400, error: 'No active AI configuration. Add one via Config → AI Configuration.' };
    }
    const providerMeta = AI_PROVIDERS[cfg.provider];
    if (!providerMeta) {
        return { ok: false, status: 400, error: 'Unknown AI provider in config.' };
    }
    if (providerMeta.requiresKey && !cfg.apiKey) {
        return { ok: false, status: 400, error: 'API key not set for this provider. Configure it via Config → AI Configuration.' };
    }
    return {
        ok: true,
        cfg,
        providerMeta,
        model: cfg.model,
        apiKey: cfg.apiKey || '',
        // A stored baseUrl wins when the provider allows one (Custom, and Kimi
        // for its China host); otherwise the registry default stands.
        baseUrl: (providerMeta.allowsBaseUrl && cfg.baseUrl) ? cfg.baseUrl : providerMeta.baseUrl
    };
}


/**
 * Incrementally splits a byte stream into complete SSE events.
 *
 * Server-sent events are newline-delimited and a network chunk can end
 * anywhere — mid-line, mid-event, mid-UTF-8-character. This keeps the tail of
 * an incomplete line in `buffer` until the rest arrives, which is the whole
 * reason it exists as its own function: getting it wrong silently truncates
 * the model's output.
 *
 * Source of truth: /public/js/utils.js — duplicated here because server.js
 * runs in Node.js and cannot import ES modules from /public. Change both.
 *
 * @param {string} buffer - Leftover text from the previous chunk
 * @param {string} chunk - Newly decoded text
 * @returns {{events: Array<{event: string|null, data: string}>, buffer: string}}
 */
function parseSseChunk(buffer, chunk) {
    const text = buffer + chunk;
    // Events are separated by a blank line. Tolerate CRLF as well as LF.
    const parts = text.split(/\r?\n\r?\n/);
    const remainder = parts.pop();   // possibly incomplete — keep for next time

    const events = [];
    for (const part of parts) {
        if (!part.trim()) continue;
        let eventName = null;
        const dataLines = [];
        for (const line of part.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
            // Comment lines (":" prefixed) and unknown fields are ignored.
        }
        if (dataLines.length > 0) {
            events.push({ event: eventName, data: dataLines.join('\n') });
        }
    }
    return { events, buffer: remainder };
}

// The provider dialogue lives in its own module: it is the only code here that
// knows an HTTP wire format, and it needs nothing back from this file.
const {
    ToolCallAccumulator,
    callAnthropicAi,
    streamAnthropicAi,
    streamOpenAiCompatibleAi,
    readSseStream,
    callOpenAiCompatibleAi
} = require('./lib/ai-providers')({
    parseSseChunk,
    extractTasksFromText,
    fetchWithTimeout,
    defaultTools: PROPOSE_TASKS_TOOL
});


// ===========================================
// AI Configuration Routes (global, not profile-scoped)
// ===========================================

/**
 * Migrates the old ai-config format (activeProvider + providers map) to new multi-config format.
 * Returns the new format object (does NOT write it back — caller writes if needed).
 */
function migrateAiConfig(config) {
    if (config.configs) return config; // already new format
    const provider = config.activeProvider;
    if (!provider) return { configs: [], activeConfigId: null };
    const providerData = config.providers?.[provider] || {};
    const id = Date.now().toString(36);
    return {
        activeConfigId: id,
        configs: [{
            id,
            name: AI_PROVIDERS[provider]?.label || provider,
            provider,
            model: config.activeModel || '',
            apiKey: providerData.apiKey || '',
            baseUrl: providerData.baseUrl || ''
        }]
    };
}

/**
 * The address an entry stores: only for providers that allow one, without its
 * trailing slash; empty means the provider's own.
 * @param {string} provider
 * @param {*} baseUrl
 * @returns {string}
 */
function resolveEntryBaseUrl(provider, baseUrl) {
    if (!AI_PROVIDERS[provider].allowsBaseUrl || typeof baseUrl !== 'string') return '';
    return baseUrl.trim().replace(/\/+$/, '');
}

/** Strips apiKey from a config entry and adds hasKey boolean for safe client response. */
function safeConfigEntry(entry) {
    const { apiKey, ...rest } = entry;
    return { ...rest, hasKey: !!(apiKey) };
}

// GET AI config — never returns API keys
app.get('/api/ai/config', async (req, res) => {
    try {
        const raw = await readDoc(AI_CONFIG_DOC, {});
        const config = migrateAiConfig(raw);
        res.json({
            activeConfigId: config.activeConfigId || null,
            configs: (config.configs || []).map(safeConfigEntry)
        });
    } catch (error) {
        res.status(500).json({ error: 'Failed to read AI config' });
    }
});

// POST /api/ai/config/entries — create a new config entry
app.post('/api/ai/config/entries', writeLimiter, lockAiConfig(async (req, res) => {
    try {
        const { name, provider, model, apiKey, baseUrl } = req.body;

        if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
            return res.status(400).json({ error: 'Name is required (max 100 chars)' });
        }
        if (!provider || !AI_PROVIDERS[provider]) {
            return res.status(400).json({ error: 'Invalid provider. Must be one of: ' + Object.keys(AI_PROVIDERS).join(', ') });
        }
        if (!model || typeof model !== 'string' || !model.trim()) {
            return res.status(400).json({ error: 'Model name is required' });
        }
        if (provider === 'custom' && (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim())) {
            return res.status(400).json({ error: 'Base URL is required for custom provider' });
        }
        // Only http(s) targets — the server fetches this URL itself, so other
        // schemes (file:, etc.) would let a LAN client turn it into a proxy
        const address = resolveEntryBaseUrl(provider, baseUrl);
        if (address && !/^https?:\/\//i.test(address)) {
            return res.status(400).json({ error: 'Base URL must start with http:// or https://' });
        }

        const raw = await readDoc(AI_CONFIG_DOC, {});
        const config = migrateAiConfig(raw);
        if (!config.configs) config.configs = [];

        const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        const entry = {
            id,
            name: name.trim(),
            provider,
            model: model.trim(),
            apiKey: (typeof apiKey === 'string' && apiKey.trim()) ? apiKey.trim() : '',
            baseUrl: address
        };
        config.configs.push(entry);
        if (!config.activeConfigId) config.activeConfigId = id;

        await writeDoc(AI_CONFIG_DOC, config, { private: true });
        res.json({ activeConfigId: config.activeConfigId, entry: safeConfigEntry(entry) });
    } catch (error) {
        res.status(500).json({ error: 'Failed to create AI config entry' });
    }
}));

// PUT /api/ai/config/entries/:id — update an existing config entry
app.put('/api/ai/config/entries/:id', writeLimiter, lockAiConfig(async (req, res) => {
    try {
        const { id } = req.params;
        const { name, provider, model, apiKey, baseUrl } = req.body;

        if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
            return res.status(400).json({ error: 'Name is required (max 100 chars)' });
        }
        if (!provider || !AI_PROVIDERS[provider]) {
            return res.status(400).json({ error: 'Invalid provider. Must be one of: ' + Object.keys(AI_PROVIDERS).join(', ') });
        }
        if (!model || typeof model !== 'string' || !model.trim()) {
            return res.status(400).json({ error: 'Model name is required' });
        }
        if (provider === 'custom' && (!baseUrl || typeof baseUrl !== 'string' || !baseUrl.trim())) {
            return res.status(400).json({ error: 'Base URL is required for custom provider' });
        }
        // Only http(s) targets — the server fetches this URL itself, so other
        // schemes (file:, etc.) would let a LAN client turn it into a proxy
        const address = resolveEntryBaseUrl(provider, baseUrl);
        if (address && !/^https?:\/\//i.test(address)) {
            return res.status(400).json({ error: 'Base URL must start with http:// or https://' });
        }

        const raw = await readDoc(AI_CONFIG_DOC, {});
        const config = migrateAiConfig(raw);
        const idx = (config.configs || []).findIndex(c => c.id === id);
        if (idx === -1) return res.status(404).json({ error: 'Config entry not found' });

        const existing = config.configs[idx];
        const newKey = (typeof apiKey === 'string' && apiKey.trim()) || '';
        // A key belongs to the provider and address it was entered for. Keeping
        // it after either changes would send it to somebody else.
        const sameTarget = existing.provider === provider && (existing.baseUrl || '') === address;
        if (!newKey && !sameTarget && existing.apiKey && AI_PROVIDERS[provider].requiresKey) {
            return res.status(400).json({ error: 'The provider or address changed. Enter the API key for it.' });
        }
        config.configs[idx] = {
            id,
            name: name.trim(),
            provider,
            model: model.trim(),
            // An empty key means "don't change"
            apiKey: newKey || (sameTarget ? existing.apiKey || '' : ''),
            baseUrl: address
        };

        await writeDoc(AI_CONFIG_DOC, config, { private: true });
        res.json({ entry: safeConfigEntry(config.configs[idx]) });
    } catch (error) {
        res.status(500).json({ error: 'Failed to update AI config entry' });
    }
}));

// DELETE /api/ai/config/entries/:id — delete a config entry
app.delete('/api/ai/config/entries/:id', writeLimiter, lockAiConfig(async (req, res) => {
    try {
        const { id } = req.params;
        const raw = await readDoc(AI_CONFIG_DOC, {});
        const config = migrateAiConfig(raw);

        if ((config.configs || []).length <= 1) {
            return res.status(400).json({ error: 'Cannot delete the last configuration' });
        }

        const idx = (config.configs || []).findIndex(c => c.id === id);
        if (idx === -1) return res.status(404).json({ error: 'Config entry not found' });

        config.configs.splice(idx, 1);
        if (config.activeConfigId === id) {
            config.activeConfigId = config.configs[0]?.id || null;
        }

        await writeDoc(AI_CONFIG_DOC, config, { private: true });
        res.json({ activeConfigId: config.activeConfigId });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete AI config entry' });
    }
}));

// GET /api/ai/config/entries/:id/models — list the models this provider offers.
//
// Model ids are provider trivia that change without notice, and a wrong one
// fails at the worst moment: mid-conversation, as an opaque provider error.
// This asks the provider directly, using the stored key. It is a read-only
// call that sends NO board data — only the key travels, and only to the host
// the entry already points at.
app.get('/api/ai/config/entries/:id/models', async (req, res) => {
    try {
        const config = migrateAiConfig(await readDoc(AI_CONFIG_DOC, {}));
        const cfg = (config.configs || []).find(c => c.id === req.params.id);
        if (!cfg) return res.status(404).json({ error: 'Config entry not found' });

        const providerMeta = AI_PROVIDERS[cfg.provider];
        if (!providerMeta) return res.status(400).json({ error: 'Unknown AI provider in config.' });
        if (providerMeta.requiresKey && !cfg.apiKey) {
            return res.status(400).json({ error: 'Save an API key first, then fetch the model list.' });
        }

        const baseUrl = (providerMeta.allowsBaseUrl && cfg.baseUrl) ? cfg.baseUrl : providerMeta.baseUrl;
        if (!baseUrl) return res.status(400).json({ error: 'Set a Base URL first.' });

        const isAnthropic = providerMeta.format === 'anthropic';
        const url = isAnthropic
            ? `${baseUrl.replace(/\/+$/, '')}/v1/models`
            : `${baseUrl.replace(/\/+$/, '')}/models`;
        const headers = isAnthropic
            ? { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }
            : { 'Authorization': `Bearer ${cfg.apiKey}` };

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15000);
        let response;
        try {
            response = await fetch(url, { headers, signal: controller.signal });
        } finally {
            clearTimeout(timeout);
        }

        if (!response.ok) {
            const detail = (await response.text().catch(() => '')).slice(0, 300);
            return res.status(502).json({
                error: `Provider returned ${response.status}.`,
                detail
            });
        }

        // OpenAI-compatible and Anthropic both answer { data: [{ id, ... }] }.
        const body = await response.json();
        const models = (body.data || [])
            .map(m => m.id)
            .filter(Boolean)
            .sort();

        res.json({ models, endpoint: url });
    } catch (error) {
        // Never let a provider being unreachable read as a bug in the app.
        res.status(502).json({
            error: error.name === 'AbortError'
                ? 'The provider did not answer within 15 seconds.'
                : `Could not reach the provider: ${error.message}`
        });
    }
});

// PUT /api/ai/config/active — set the active config entry
app.put('/api/ai/config/active', writeLimiter, lockAiConfig(async (req, res) => {
    try {
        const { configId } = req.body;
        if (!configId || typeof configId !== 'string') {
            return res.status(400).json({ error: 'configId is required' });
        }

        const raw = await readDoc(AI_CONFIG_DOC, {});
        const config = migrateAiConfig(raw);
        const found = (config.configs || []).find(c => c.id === configId);
        if (!found) return res.status(404).json({ error: 'Config entry not found' });

        config.activeConfigId = configId;
        await writeDoc(AI_CONFIG_DOC, config, { private: true });
        res.json({ activeConfigId: configId });
    } catch (error) {
        res.status(500).json({ error: 'Failed to set active AI config' });
    }
}));

// ===========================================
// AI Staged Tasks Routes (profile-scoped)
// ===========================================

// GET all staged tasks
/**
 * Maximum conversation turns kept on disk. Old turns fall off the front — the
 * history is a convenience across restarts, not an archive.
 */
const MAX_CONVERSATION_MESSAGES = 200;

/**
 * Whether the AI is usable right now. The client asks this before enabling
 * chat, so an unconfigured or key-less setup degrades to an explanation
 * instead of a failed request. Never returns the key itself, and never throws.
 * @returns {Promise<{available: boolean, reason?: string, message?: string,
 *                    provider?: string, model?: string, name?: string}>}
 */
async function aiAvailability() {
    const no = (reason, message) => ({ available: false, reason, message });
    try {
        const aiConfig = migrateAiConfig(await readDoc(AI_CONFIG_DOC, {}));
        const cfg = (aiConfig.configs || []).find(c => c.id === aiConfig.activeConfigId);
        if (!cfg) return no('no-config', 'No AI configuration yet.');
        const providerMeta = AI_PROVIDERS[cfg.provider];
        if (!providerMeta) return no('unknown-provider', 'This configuration names an unknown provider.');
        if (providerMeta.requiresKey && !cfg.apiKey) return no('no-key', `No API key set for ${providerMeta.label}.`);
        return { available: true, provider: cfg.provider, model: cfg.model, name: cfg.name };
    } catch (error) {
        return no('error', 'Could not read AI configuration.');
    }
}

app.get('/api/ai/availability', async (req, res) => res.json(await aiAvailability()));

// Test-only: return the system prompt that would be sent for this profile, so
// the board snapshot can be asserted without a live AI provider. Registered
// only when RATE_LIMIT_DISABLED=1, matching /api/_test/reset-rate-limit.
if (RATE_LIMIT_DISABLED) {
    // Test-only: the receipt shown when a model answers with a tool call and no
    // text. Reachable without a provider, since provoking a silent reply from a
    // live model on demand is not something a test can rely on.
    app.get('/api/:profile/ai/_test/outcome', resolveProfile, (req, res) => {
        const count = (key) => Array.from({ length: Number(req.query[key]) || 0 }, () => ({}));
        res.json({
            narrative: describeToolOutcome({
                tasks: count('tasks'),
                proposals: count('proposals'),
                memories: count('memories')
            })
        });
    });

    app.get('/api/:profile/ai/_test/prompt', resolveProfile, async (req, res) => {
        // ?page= and ?taskId= mirror the `context` a real chat request sends,
        // so context rendering can be asserted without a live provider.
        try {
            // Must load exactly what the chat handler loads, or this endpoint
            // reports a prompt the model never actually sees.
            const [epics, categories, tasks, memories, skills, archived] = await Promise.all([
                readDoc(req.profileDocs.epics, []),
                readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES),
                readDoc(req.profileDocs.tasks, []),
                readDoc(req.profileDocs.aiMemory, []),
                readDoc(req.profileDocs.aiSkills, []),
                readDoc(req.profileDocs.archived, [])
            ]);

            // ?mode=interview mirrors an interview chat request, so the very
            // different prompt it sends can be asserted without a provider.
            if (req.query.mode === 'interview') {
                const digest = buildInterviewDigest({ tasks, archived, epics, memories });
                const interviewPrompt = buildInterviewPrompt(digest, memories);
                return res.json({ prompt: interviewPrompt, chars: interviewPrompt.length });
            }
            // ?skillIds=a,b mirrors the per-conversation selection a real chat
            // request sends, on top of the always-on ones.
            const selectedSkillIds = (req.query.skillIds || '').split(',').filter(Boolean);
            const prompt = buildAiSystemPromptWithBoard({
                epics, categories, columns: req.columns, tasks, memories,
                skills: selectActiveSkills(skills, selectedSkillIds),
                context: (req.query.page || req.query.taskId)
                    ? { page: req.query.page, taskId: req.query.taskId }
                    : null,
                timeZone: zoneOf(req.query.timeZone)
            });
            res.json({ prompt, chars: prompt.length });
        } catch (error) {
            res.status(500).json({ error: 'Failed to build prompt' });
        }
    });
}

/**
 * Validates a chat request and assembles everything a provider call needs.
 *
 * Shared by the buffered and streaming chat routes so the two can't drift on
 * validation, prompt construction or which tools are offered.
 *
 * @param {Object} req
 * @returns {Promise<{ok: true, resolved: Object, systemPrompt: string, tools: Array,
 *                     epics: Array, categories: Array, messages: Array}
 *                  | {ok: false, status: number, error: string}>}
 */
async function prepareAiChat(req) {
    const { messages } = req.body;

    if (!Array.isArray(messages) || messages.length === 0) {
        return { ok: false, status: 400, error: 'messages must be a non-empty array' };
    }
    for (const m of messages) {
        if (!m || typeof m.role !== 'string' || typeof m.content !== 'string') {
            return { ok: false, status: 400, error: 'Each message must have role and content strings' };
        }
        if (m.role !== 'user' && m.role !== 'assistant') {
            return { ok: false, status: 400, error: 'Message role must be "user" or "assistant"' };
        }
    }

    const resolved = await resolveActiveAiConfig();
    if (!resolved.ok) return resolved;

    const isInterview = req.body.mode === 'interview';

    const [epics, categories, tasks, memories, skills, archived] = await Promise.all([
        readDoc(req.profileDocs.epics, []),
        readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES),
        readDoc(req.profileDocs.tasks, []),
        readDoc(req.profileDocs.aiMemory, []),
        readDoc(req.profileDocs.aiSkills, []),
        // Only the interview reads the archive: it is the richest source of
        // recurring names, and nothing else needs it on every message.
        isInterview ? readDoc(req.profileDocs.archived, []) : Promise.resolve([])
    ]);

    if (isInterview) {
        const digest = buildInterviewDigest({ tasks, archived, epics, memories });
        return {
            ok: true,
            resolved,
            messages,
            epics,
            categories,
            systemPrompt: buildInterviewPrompt(digest, memories),
            // One verb only. An interview that quietly filed tickets would be
            // a different feature than the one the user agreed to.
            tools: [PROPOSE_MEMORY_TOOL]
        };
    }

    return {
        ok: true,
        resolved,
        messages,
        epics,
        categories,
        systemPrompt: buildAiSystemPromptWithBoard({
            epics, categories, columns: req.columns, tasks, memories,
            // Always-on skills plus whatever this conversation selected.
            skills: selectActiveSkills(skills, req.body.skillIds),
            // Untrusted client hint about where the user is; every field is
            // re-checked against real data before it reaches the prompt.
            context: req.body.context || null,
            timeZone: zoneOf(req.body.timeZone)
        }),
        // The board as the model sees it: what its proposals are based on.
        tasksSeen: tasks,
        // Read straight after the prompt build that set it.
        skippedSkillIds: getSkippedSkillIds(),
        // Three verbs: create new work, change existing work, remember a fact.
        tools: [PROPOSE_TASKS_TOOL, PROPOSE_CHANGES_TOOL, PROPOSE_MEMORY_TOOL]
    };
}

/**
 * Turns a model's tool output into stored staged tasks, proposals and memory
 * suggestions. Nothing here touches the board — every output is a reviewable
 * buffer entry.
 *
 * Shared by both chat routes.
 *
 * @param {Object} req
 * @param {{rawTasks: Array, toolCalls: Array, epics: Array, categories: Array, tasksSeen: Array}} input
 * @returns {Promise<{tasks: Array, proposals: Array, memories: Array}>}
 */
/**
 * A plain description of what a reply did, for when the model says nothing.
 *
 * Models routinely answer a tool-use turn with the tool call alone and no
 * accompanying text. Passing that through renders an empty message bubble: the
 * work happened, and the transcript shows a blank. Observed live on Kimi K3
 * answering an interview question.
 *
 * Deliberately flat and factual — it is a receipt, not the model pretending to
 * have spoken.
 *
 * @param {{tasks: Array, proposals: Array, memories: Array}} stored
 * @returns {string} Empty when nothing happened, so a genuinely empty reply
 *          still reads as one.
 */
function describeToolOutcome(stored) {
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const parts = [];
    if (stored.tasks?.length) parts.push(`staged ${plural(stored.tasks.length, 'task')}`);
    if (stored.proposals?.length) parts.push(`proposed ${plural(stored.proposals.length, 'change')}`);
    if (stored.memories?.length) parts.push(`noted ${plural(stored.memories.length, 'thing')} to remember`);
    if (!parts.length) return '';

    const sentence = parts.join(', ');
    return sentence.charAt(0).toUpperCase() + sentence.slice(1) + '.';
}

async function persistAiToolOutput(req, { rawTasks, toolCalls, epics, categories, tasksSeen = [] }) {
    const validEpicIds     = new Set(epics.map(e => e.id));
    const validCategoryIds = new Set(categories.map(c => c.id));
    const timeZone = zoneOf(req.body.timeZone);

    // --- New tasks → AI staging ---
    const newStagedTasks = [];
    for (const raw of (Array.isArray(rawTasks) ? rawTasks : [])) {
        const task = normaliseStagedTask(raw, generateId(), validEpicIds, validCategoryIds, timeZone);
        if (task) newStagedTasks.push(task);
    }
    if (newStagedTasks.length > 0) {
        await withDocLock(req.profileDocs.aiStaged, async () => {
            const existing = await readDoc(req.profileDocs.aiStaged, []);
            await writeDoc(req.profileDocs.aiStaged, [...existing, ...newStagedTasks]);
        });
    }

    // --- Changes to existing tasks → the review buffer ---
    const rawChanges = (toolCalls || [])
        .filter(c => c.name === PROPOSE_CHANGES_TOOL.name)
        .flatMap(c => Array.isArray(c.input?.changes) ? c.input.changes : []);

    let newProposals = [];
    if (rawChanges.length > 0) {
        const boardTasks = await readDoc(req.profileDocs.tasks, []);
        newProposals = rawChanges
            .map(raw => normaliseProposal(raw, {
                validTaskIds: new Set(boardTasks.map(t => t.id)),
                validColumnIds: new Set(req.columns.map(c => c.id)),
                validEpicIds,
                validCategoryIds,
                timeZone
            }))
            .filter(Boolean);

        // What the model was looking at, per field it changes. Taken from the
        // tasks read before the call, so an edit made while it was thinking
        // counts as newer too. applyProposal compares.
        const seenById = new Map(tasksSeen.map(t => [t.id, t]));
        for (const proposal of newProposals) {
            const seen = seenById.get(proposal.taskId);
            if (proposal.kind !== 'update' || !seen) continue;
            proposal.base = Object.fromEntries(Object.keys(proposal.payload).map(field => [field, seen[field] ?? null]));
        }

        if (newProposals.length > 0) {
            // Newest first, capped — an unbounded review list stops being
            // reviewable, which defeats the point of the buffer.
            await withDocLock(req.profileDocs.aiProposals, async () => {
                const existing = await readDoc(req.profileDocs.aiProposals, []);
                await writeDoc(
                    req.profileDocs.aiProposals,
                    [...newProposals, ...existing].slice(0, MAX_PROPOSALS)
                );
            });
        }
    }

    // --- Durable facts → memory, unapproved ---
    const rawFacts = (toolCalls || [])
        .filter(c => c.name === PROPOSE_MEMORY_TOOL.name)
        .flatMap(c => Array.isArray(c.input?.facts) ? c.input.facts : []);

    let newMemories = [];
    if (rawFacts.length > 0) {
        await withDocLock(req.profileDocs.aiMemory, async () => {
            const existing = await readDoc(req.profileDocs.aiMemory, []);
            const seen = new Set(existing.map(m => m.text.toLowerCase()));
            newMemories = rawFacts
                .map(normaliseMemory)
                .filter(m => m && !seen.has(m.text.toLowerCase()));

            if (newMemories.length > 0 && existing.length < MAX_MEMORIES) {
                newMemories = newMemories.slice(0, MAX_MEMORIES - existing.length);
                await writeDoc(req.profileDocs.aiMemory, [...existing, ...newMemories]);
            } else {
                newMemories = [];
            }
        });
    }

    return { tasks: newStagedTasks, proposals: newProposals, memories: newMemories };
}

// ===========================================
// AI Memory
// ===========================================


// POST add a memory by hand — approved immediately, since the user wrote it
app.post('/api/:profile/ai/memory', resolveProfile, writeLimiter, lockMemory(async (req, res) => {
    try {
        const validation = validateMemoryText(req.body.text);
        if (!validation.valid) return res.status(400).json({ error: validation.error });

        const memories = await readDoc(req.profileDocs.aiMemory, []);
        if (memories.length >= MAX_MEMORIES) {
            return res.status(400).json({ error: `Maximum of ${MAX_MEMORIES} memories` });
        }

        const memory = {
            id: generateId(),
            text: validation.text,
            category: normaliseMemoryCategory(req.body.category),
            source: 'user',
            approved: true,
            createdAt: new Date().toISOString()
        };
        memories.push(memory);
        await writeDoc(req.profileDocs.aiMemory, memories);
        res.status(201).json(memory);
    } catch (error) {
        res.status(500).json({ error: 'Failed to save memory' });
    }
}));

// PUT edit text and/or approve. Approving an AI proposal is what lets it
// reach a prompt — until then it is stored but unused.
app.put('/api/:profile/ai/memory/:id', resolveProfile, writeLimiter, lockMemory(async (req, res) => {
    try {
        const memories = await readDoc(req.profileDocs.aiMemory, []);
        const memory = memories.find(m => m.id === req.params.id);
        if (!memory) return res.status(404).json({ error: 'Memory not found' });

        if (req.body.text !== undefined) {
            const validation = validateMemoryText(req.body.text);
            if (!validation.valid) return res.status(400).json({ error: validation.error });
            memory.text = validation.text;
        }
        if (req.body.approved !== undefined) {
            if (typeof req.body.approved !== 'boolean') {
                return res.status(400).json({ error: 'approved must be a boolean' });
            }
            memory.approved = req.body.approved;
        }
        if (req.body.category !== undefined) {
            memory.category = normaliseMemoryCategory(req.body.category);
        }

        await writeDoc(req.profileDocs.aiMemory, memories);
        res.json(memory);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update memory' });
    }
}));

// DELETE one memory
app.delete('/api/:profile/ai/memory/:id', resolveProfile, writeLimiter, lockMemory(async (req, res) => {
    try {
        const memories = await readDoc(req.profileDocs.aiMemory, []);
        const index = memories.findIndex(m => m.id === req.params.id);
        if (index === -1) return res.status(404).json({ error: 'Memory not found' });

        memories.splice(index, 1);
        await writeDoc(req.profileDocs.aiMemory, memories);
        res.json({ ok: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete memory' });
    }
}));

// ===========================================
// AI Proposed Changes (review buffer)
// ===========================================

/**
 * Loads everything applyProposal needs to re-validate against the profile's
 * current state. Shared by the single-apply and apply-all routes.
 * @param {Object} req
 * @returns {Promise<Object>} ctx for applyProposal
 */
async function loadProposalContext(req) {
    const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
    return {
        columns: req.columns,
        validCategoryIds: new Set(categories.map(c => c.id)),
        categoryNames: new Map(categories.map(c => [c.id, c.name]))
    };
}

// POST apply one proposal — the only path from the buffer to the board
app.post('/api/:profile/ai/proposals/:id/apply', resolveProfile, writeLimiter, lockProposalsAndTasks(async (req, res) => {
    try {
        const proposals = await readDoc(req.profileDocs.aiProposals, []);
        const index = proposals.findIndex(p => p.id === req.params.id);
        if (index === -1) return res.status(404).json({ error: 'Proposal not found' });

        const tasks = await readDoc(req.profileDocs.tasks, []);
        const ctx = await loadProposalContext(req);
        const result = applyProposal(tasks, proposals[index], ctx);

        if (!result.ok) {
            // The board moved on since the proposal was made. Drop the stale
            // row rather than leaving something un-appliable in the list.
            proposals.splice(index, 1);
            await writeDoc(req.profileDocs.aiProposals, proposals);
            return res.status(409).json({ error: result.error, discarded: true });
        }

        // Archive first, mirroring the hand-driven archive route: if the second
        // write fails the task exists twice, which the reader dedupes, rather
        // than nowhere at all.
        if (result.archivedTask) {
            const archived = await readDoc(req.profileDocs.archived, []);
            archived.push(result.archivedTask);
            await writeDoc(req.profileDocs.archived, archived);
        }

        await writeDoc(req.profileDocs.tasks, tasks);
        proposals.splice(index, 1);
        await writeDoc(req.profileDocs.aiProposals, proposals);

        // Attachments stay with the archived task — it can still be restored.
        res.json({ ok: true, task: result.task, archived: !!result.archivedTask });
    } catch (error) {
        console.error('Failed to apply proposal:', error);
        res.status(500).json({ error: 'Failed to apply proposal' });
    }
}));

// POST apply every pending proposal, in order
app.post('/api/:profile/ai/proposals/apply-all', resolveProfile, writeLimiter, lockProposalsAndTasks(async (req, res) => {
    try {
        const proposals = await readDoc(req.profileDocs.aiProposals, []);
        if (proposals.length === 0) return res.json({ ok: true, applied: 0, failed: [] });

        const tasks = await readDoc(req.profileDocs.tasks, []);
        const ctx = await loadProposalContext(req);

        // One proposal failing must not abort the rest — they are independent
        // decisions the user already made. Failures are reported, not thrown.
        let applied = 0;
        const failed = [];
        const archivedTasks = [];
        for (const proposal of proposals) {
            const result = applyProposal(tasks, proposal, ctx);
            if (result.ok) {
                applied += 1;
                if (result.archivedTask) archivedTasks.push(result.archivedTask);
            } else {
                failed.push({ id: proposal.id, reason: result.error });
            }
        }

        // "Apply all" is the batch that made one careless click dangerous, so
        // it archives too. Archive written first, for the same reason.
        if (archivedTasks.length) {
            const archived = await readDoc(req.profileDocs.archived, []);
            await writeDoc(req.profileDocs.archived, [...archived, ...archivedTasks]);
        }

        await writeDoc(req.profileDocs.tasks, tasks);
        // The whole batch is consumed either way: a proposal that couldn't
        // apply is stale, and re-offering it would just fail again.
        await writeDoc(req.profileDocs.aiProposals, []);

        res.json({ ok: true, applied, failed, archived: archivedTasks.length });
    } catch (error) {
        console.error('Failed to apply proposals:', error);
        res.status(500).json({ error: 'Failed to apply proposals' });
    }
}));

// DELETE reject one proposal
app.delete('/api/:profile/ai/proposals/:id', resolveProfile, writeLimiter, lockProposals(async (req, res) => {
    try {
        const proposals = await readDoc(req.profileDocs.aiProposals, []);
        const index = proposals.findIndex(p => p.id === req.params.id);
        if (index === -1) return res.status(404).json({ error: 'Proposal not found' });

        proposals.splice(index, 1);
        await writeDoc(req.profileDocs.aiProposals, proposals);
        res.json({ ok: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to reject proposal' });
    }
}));

// DELETE reject all pending proposals
app.delete('/api/:profile/ai/proposals', resolveProfile, writeLimiter, lockProposals(async (req, res) => {
    try {
        await writeDoc(req.profileDocs.aiProposals, []);
        res.json({ ok: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to clear proposals' });
    }
}));

// ===========================================
// Interview Routes (profile-scoped)
// ===========================================

// GET what the assistant does not know yet. Computed in code across every
// task including the archive, so it answers with the AI switched off — the
// config page uses it to show whether an interview is worth running.
app.get('/api/:profile/ai/interview/digest', resolveProfile, async (req, res) => {
    try {
        const [tasks, archived, epics, memories] = await Promise.all([
            readDoc(req.profileDocs.tasks, []),
            readDoc(req.profileDocs.archived, []),
            readDoc(req.profileDocs.epics, []),
            readDoc(req.profileDocs.aiMemory, [])
        ]);
        res.json(buildInterviewDigest({ tasks, archived, epics, memories }));
    } catch (error) {
        res.status(500).json({ error: 'Failed to build interview digest' });
    }
});

// GET everything the assistant knows, as Markdown.
//
// The stored JSON is the source of truth, but a profile is something you read to
// check it is right, and a list of quoted strings is not that.
app.get('/api/:profile/ai/memory/markdown', resolveProfile, async (req, res) => {
    try {
        const memories = await readDoc(req.profileDocs.aiMemory, []);
        const LABELS = {
            person: 'People', term: 'Terms and abbreviations',
            project: 'Projects and epics', preference: 'How I like to work', other: 'Other'
        };
        const approved = memories.filter(m => m.approved);

        let md = `# What the assistant knows about me\n\n`;
        if (approved.length === 0) {
            md += '_Nothing yet. Run the interview to fill this in._\n';
        } else {
            for (const category of MEMORY_CATEGORIES) {
                const items = approved.filter(m => normaliseMemoryCategory(m.category) === category);
                if (!items.length) continue;
                md += `## ${LABELS[category]}\n\n${items.map(m => `- ${m.text}`).join('\n')}\n\n`;
            }
        }
        const pending = memories.filter(m => !m.approved);
        if (pending.length) {
            md += `## Awaiting your approval\n\n${pending.map(m => `- ${m.text}`).join('\n')}\n`;
        }
        // res.type() is Express-only; the shim exposes setHeader + send.
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.send(md);
    } catch (error) {
        res.status(500).json({ error: 'Failed to render memory' });
    }
});

// ===========================================
// AI Skills Routes (profile-scoped)
// ===========================================

// POST a new skill
app.post('/api/:profile/ai/skills', resolveProfile, writeLimiter, lockSkills(async (req, res) => {
    try {
        const skills = await readDoc(req.profileDocs.aiSkills, []);
        if (skills.length >= MAX_SKILLS) {
            return res.status(400).json({ error: `Maximum ${MAX_SKILLS} skills reached` });
        }
        const result = normaliseSkillInput(req.body);
        if (!result.ok) return res.status(400).json({ error: result.error });

        skills.push(result.skill);
        await writeDoc(req.profileDocs.aiSkills, skills);
        res.status(201).json(result.skill);
    } catch (error) {
        res.status(500).json({ error: 'Failed to create skill' });
    }
}));

// PUT update a skill
app.put('/api/:profile/ai/skills/:id', resolveProfile, writeLimiter, lockSkills(async (req, res) => {
    try {
        const skills = await readDoc(req.profileDocs.aiSkills, []);
        const idx = skills.findIndex(sk => sk.id === req.params.id);
        if (idx === -1) return res.status(404).json({ error: 'Skill not found' });

        const result = normaliseSkillInput(req.body, skills[idx]);
        if (!result.ok) return res.status(400).json({ error: result.error });

        skills[idx] = result.skill;
        await writeDoc(req.profileDocs.aiSkills, skills);
        res.json(result.skill);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update skill' });
    }
}));

// DELETE a skill
app.delete('/api/:profile/ai/skills/:id', resolveProfile, writeLimiter, locked(f => f.aiSkills, f => f.aiConversation)(async (req, res) => {
    try {
        const skills = await readDoc(req.profileDocs.aiSkills, []);
        const remaining = skills.filter(sk => sk.id !== req.params.id);
        if (remaining.length === skills.length) {
            return res.status(404).json({ error: 'Skill not found' });
        }
        await writeDoc(req.profileDocs.aiSkills, remaining);

        // A deleted skill must also stop applying to conversations that
        // selected it, or reopening an old thread would silently send an id
        // that no longer resolves.
        const store = await readConversationStore(req);
        let touched = false;
        for (const convo of store.conversations) {
            const kept = (convo.skillIds || []).filter(id => id !== req.params.id);
            if (kept.length !== (convo.skillIds || []).length) {
                convo.skillIds = kept;
                touched = true;
            }
        }
        if (touched) await writeConversationStore(req, store);

        res.json({ ok: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete skill' });
    }
}));

/**
 * Maximum saved conversations per profile. Old threads fall off by least
 * recently touched — this is a history you can return to, not an archive.
 */
const MAX_CONVERSATIONS = 50;

/** Longest auto-derived conversation title. */
const CONVERSATION_TITLE_MAX_LENGTH = 60;

/**
 * Derives a thread's title from its first user message, so a saved
 * conversation is recognisable in a list without asking the model to name it
 * (which would cost a call, and fail when the AI is offline).
 * @param {Array<Object>} messages
 * @returns {string}
 */
function deriveConversationTitle(messages) {
    const first = messages.find(m => m.role === 'user');
    if (!first) return 'New conversation';
    const flat = first.content.replace(/\s+/g, ' ').trim();
    if (!flat) return 'New conversation';
    return flat.length > CONVERSATION_TITLE_MAX_LENGTH
        ? `${flat.slice(0, CONVERSATION_TITLE_MAX_LENGTH - 1)}\u2026`
        : flat;
}

/** @returns {Object} A fresh, empty conversation. */
function newConversation() {
    const now = new Date().toISOString();
    return { id: generateId(), title: 'New conversation', createdAt: now, updatedAt: now, skillIds: [], mode: 'chat', messages: [] };
}

/**
 * Reads the conversation store, migrating the pre-v2.58 single-transcript
 * shape (`{ messages: [] }`) into the multi-thread one.
 *
 * The old file held exactly one conversation with nowhere to put a second, so
 * "clear" was the only way to start a new topic and it destroyed the previous
 * one. Migration keeps that transcript as the first saved thread rather than
 * discarding history on upgrade.
 *
 * @param {Object} req
 * @returns {Promise<{activeId: string, conversations: Array<Object>}>}
 */
async function readConversationStore(req) {
    const raw = await readDoc(req.profileDocs.aiConversation, {});

    if (Array.isArray(raw.conversations)) {
        const conversations = raw.conversations.filter(c => c && typeof c.id === 'string');
        if (conversations.length === 0) {
            const fresh = newConversation();
            return { activeId: fresh.id, conversations: [fresh] };
        }
        const activeId = conversations.some(c => c.id === raw.activeId)
            ? raw.activeId
            : conversations[0].id;
        return { activeId, conversations };
    }

    // Legacy shape, or an absent/empty file.
    const legacy = Array.isArray(raw.messages) ? raw.messages : [];
    const convo = newConversation();
    if (legacy.length) {
        convo.messages = legacy;
        convo.title = deriveConversationTitle(legacy);
        convo.createdAt = legacy[0]?.at || convo.createdAt;
        convo.updatedAt = legacy[legacy.length - 1]?.at || convo.updatedAt;
    }
    return { activeId: convo.id, conversations: [convo] };
}

/** Sanitises a transcript from the client and bounds its length. */
function cleanMessages(messages) {
    return messages
        .filter(m => m && typeof m.content === 'string' && (m.role === 'user' || m.role === 'assistant'))
        .slice(-MAX_CONVERSATION_MESSAGES)
        .map(m => ({ role: m.role, content: m.content, at: m.at || new Date().toISOString() }));
}

/** Persists the store, dropping the least recently touched threads over the cap. */
async function writeConversationStore(req, store) {
    const ordered = [...store.conversations].sort(
        (a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)
    );
    const kept = ordered.slice(0, MAX_CONVERSATIONS);
    const activeId = kept.some(c => c.id === store.activeId) ? store.activeId : kept[0]?.id || null;
    await writeDoc(req.profileDocs.aiConversation, { activeId, conversations: kept });
    return { activeId, conversations: kept };
}

/** Strips transcripts — the list view only needs enough to pick a thread. */
const toConversationSummary = (c) => ({
    id: c.id,
    title: c.title,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    skillIds: c.skillIds || [],
    mode: c.mode || 'chat',
    messageCount: (c.messages || []).length
});

// PUT replace the active conversation's transcript. The client owns the
// transcript and writes it back after each exchange; the server bounds its
// length and keeps the title in step with the opening message.
app.put('/api/:profile/ai/conversation', resolveProfile, writeLimiter, lockConversation(async (req, res) => {
    try {
        const { messages, skillIds, conversationId } = req.body;
        if (!Array.isArray(messages)) {
            return res.status(400).json({ error: 'messages must be an array' });
        }
        const store = await readConversationStore(req);

        // Addressed by id when the client says which thread it means. "Active"
        // is server-side global state that any other tab can change, so writing
        // blind to it can drop tab B's transcript into tab A's thread — and a
        // browser homepage is open in several tabs by definition.
        const active = conversationId
            ? store.conversations.find(c => c.id === conversationId)
            : store.conversations.find(c => c.id === store.activeId);
        if (!active) {
            return res.status(404).json({ error: 'Conversation not found' });
        }

        active.messages = cleanMessages(messages);
        active.updatedAt = new Date().toISOString();
        if (Array.isArray(skillIds)) active.skillIds = skillIds.filter(id => typeof id === 'string');
        // Retitle only while the thread is still unnamed, so a user's own
        // rename is never overwritten by a later edit to the first message.
        if (active.title === 'New conversation') active.title = deriveConversationTitle(active.messages);

        await writeConversationStore(req, store);
        res.json({ ok: true, count: active.messages.length, title: active.title });
    } catch (error) {
        res.status(500).json({ error: 'Failed to save conversation' });
    }
}));

// DELETE clear the active conversation's messages, keeping the thread itself
app.delete('/api/:profile/ai/conversation', resolveProfile, writeLimiter, lockConversation(async (req, res) => {
    try {
        const store = await readConversationStore(req);
        const active = store.conversations.find(c => c.id === store.activeId);
        active.messages = [];
        active.title = 'New conversation';
        active.updatedAt = new Date().toISOString();
        await writeConversationStore(req, store);
        res.json({ ok: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to clear conversation' });
    }
}));

// POST start a new conversation and make it active
app.post('/api/:profile/ai/conversations', resolveProfile, writeLimiter, lockConversation(async (req, res) => {
    try {
        const store = await readConversationStore(req);
        const active = store.conversations.find(c => c.id === store.activeId);

        const mode = req.body?.mode === 'interview' ? 'interview' : 'chat';

        // Starting a new thread from an untouched one would leave a trail of
        // empty "New conversation" rows, so reuse it instead — unless the mode
        // differs, since a thread's mode is fixed once it has one.
        if (active && (active.messages || []).length === 0 && (active.mode || 'chat') === mode) {
            if (Array.isArray(req.body?.skillIds)) {
                active.skillIds = req.body.skillIds.filter(id => typeof id === 'string');
                await writeConversationStore(req, store);
            }
            return res.status(200).json(active);
        }

        const convo = newConversation();
        convo.mode = mode;
        convo.title = mode === 'interview'
            ? `Interview — ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}`
            : convo.title;
        // A new thread inherits the current one's skills: switching topic is
        // not usually a request to change voice. An interview takes none —
        // its prompt is its own, and a voice skill would fight it.
        convo.skillIds = mode === 'interview' ? [] : (Array.isArray(req.body?.skillIds)
            ? req.body.skillIds.filter(id => typeof id === 'string')
            : (active?.skillIds || []));
        store.conversations.push(convo);
        store.activeId = convo.id;
        await writeConversationStore(req, store);
        res.status(201).json(convo);
    } catch (error) {
        res.status(500).json({ error: 'Failed to create conversation' });
    }
}));

// PUT switch to a saved conversation, returning its transcript
app.put('/api/:profile/ai/conversations/:id/activate', resolveProfile, writeLimiter, lockConversation(async (req, res) => {
    try {
        const store = await readConversationStore(req);
        const target = store.conversations.find(c => c.id === req.params.id);
        if (!target) return res.status(404).json({ error: 'Conversation not found' });

        store.activeId = target.id;
        await writeConversationStore(req, store);
        res.json(target);
    } catch (error) {
        res.status(500).json({ error: 'Failed to switch conversation' });
    }
}));

// PUT rename a conversation
app.put('/api/:profile/ai/conversations/:id', resolveProfile, writeLimiter, lockConversation(async (req, res) => {
    try {
        const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
        if (!title) return res.status(400).json({ error: 'Title is required' });
        if (title.length > CONVERSATION_TITLE_MAX_LENGTH) {
            return res.status(400).json({ error: `Title must be ${CONVERSATION_TITLE_MAX_LENGTH} characters or less` });
        }

        const store = await readConversationStore(req);
        const target = store.conversations.find(c => c.id === req.params.id);
        if (!target) return res.status(404).json({ error: 'Conversation not found' });

        target.title = title;
        await writeConversationStore(req, store);
        res.json(toConversationSummary(target));
    } catch (error) {
        res.status(500).json({ error: 'Failed to rename conversation' });
    }
}));

// DELETE one saved conversation
app.delete('/api/:profile/ai/conversations/:id', resolveProfile, writeLimiter, lockConversation(async (req, res) => {
    try {
        const store = await readConversationStore(req);
        const remaining = store.conversations.filter(c => c.id !== req.params.id);
        if (remaining.length === store.conversations.length) {
            return res.status(404).json({ error: 'Conversation not found' });
        }

        // Never leave the assistant with no thread to write into: deleting the
        // last one starts a fresh empty thread rather than an absent active id.
        store.conversations = remaining.length ? remaining : [newConversation()];
        if (!store.conversations.some(c => c.id === store.activeId)) {
            const newest = [...store.conversations].sort(
                (a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0)
            )[0];
            store.activeId = newest.id;
        }
        const saved = await writeConversationStore(req, store);
        res.json({ ok: true, activeId: saved.activeId });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete conversation' });
    }
}));

// POST create a staged task manually
app.post('/api/:profile/ai/staged', resolveProfile, writeLimiter, lockStaged(async (req, res) => {
    try {
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const validCategoryIds = new Set(categories.map(c => c.id));

        const validation = validateTaskInput(req.body, { requireTitle: true, validCategoryIds });
        if (!validation.valid) {
            return res.status(400).json({ error: validation.errors.join('; ') });
        }

        const staged = await readDoc(req.profileDocs.aiStaged, []);
        const newTask = {
            id:          generateId(),
            title:       req.body.title.trim(),
            description: req.body.description || '',
            priority:    req.body.priority === true,
            epicId:      req.body.epicId || null,
            category:    req.body.category ? Number(req.body.category) : 1,
            deadline:    req.body.deadline || null,
            points:      req.body.points != null ? Number(req.body.points) : null,
            createdDate: new Date().toISOString()
        };

        staged.push(newTask);
        await writeDoc(req.profileDocs.aiStaged, staged);
        res.status(201).json(newTask);
    } catch (error) {
        res.status(500).json({ error: 'Failed to create staged task' });
    }
}));

// PUT update a staged task
app.put('/api/:profile/ai/staged/:id', resolveProfile, writeLimiter, lockStaged(async (req, res) => {
    try {
        const categories = await readDoc(req.profileDocs.categories, DEFAULT_CATEGORIES);
        const validCategoryIds = new Set(categories.map(c => c.id));

        const validation = validateTaskInput(req.body, { requireTitle: false, validCategoryIds });
        if (!validation.valid) {
            return res.status(400).json({ error: validation.errors.join('; ') });
        }

        const staged = await readDoc(req.profileDocs.aiStaged, []);
        const idx = staged.findIndex(t => t.id === req.params.id);
        if (idx === -1) return res.status(404).json({ error: 'Staged task not found' });

        const task = staged[idx];
        if (req.body.title       !== undefined) task.title       = req.body.title.trim();
        if (req.body.description !== undefined) task.description = req.body.description;
        if (req.body.priority    !== undefined) task.priority    = req.body.priority === true;
        if (req.body.epicId      !== undefined) task.epicId      = req.body.epicId || null;
        if (req.body.category    !== undefined) task.category    = Number(req.body.category);
        if (req.body.deadline    !== undefined) task.deadline    = req.body.deadline || null;
        if (req.body.points      !== undefined) task.points      = req.body.points != null ? Number(req.body.points) : null;

        await writeDoc(req.profileDocs.aiStaged, staged);
        res.json(task);
    } catch (error) {
        res.status(500).json({ error: 'Failed to update staged task' });
    }
}));

// DELETE a staged task
app.delete('/api/:profile/ai/staged/:id', resolveProfile, writeLimiter, lockStaged(async (req, res) => {
    try {
        const staged = await readDoc(req.profileDocs.aiStaged, []);
        const idx = staged.findIndex(t => t.id === req.params.id);
        if (idx === -1) return res.status(404).json({ error: 'Staged task not found' });

        staged.splice(idx, 1);
        await writeDoc(req.profileDocs.aiStaged, staged);
        await removeTaskAttachments(req.params.profile, req.params.id);
        res.json({ ok: true });
    } catch (error) {
        res.status(500).json({ error: 'Failed to delete staged task' });
    }
}));

// POST promote staged task to backlog
app.post('/api/:profile/ai/staged/:id/promote/backlog', resolveProfile, writeLimiter, locked(f => f.aiStaged, f => f.tasks)(async (req, res) => {
    try {
        const staged = await readDoc(req.profileDocs.aiStaged, []);
        const stagedTask = staged.find(t => t.id === req.params.id);
        if (!stagedTask) return res.status(404).json({ error: 'Staged task not found' });

        // Backlog column is always present (ensured by resolveProfile middleware)
        const backlogCol = req.profile.columns.find(c => c.isBacklog === true);
        if (!backlogCol) {
            return res.status(500).json({ error: 'Backlog column not found' });
        }

        // Shift existing tasks in backlog column down
        const tasks = await readDoc(req.profileDocs.tasks, []);
        for (const t of tasks) {
            if (t.status === backlogCol.id) t.position += 1;
        }

        const newTask = {
            id:          generateId(),
            title:       stagedTask.title,
            description: stagedTask.description || '',
            priority:    stagedTask.priority || false,
            epicId:      stagedTask.epicId || null,
            category:    stagedTask.category || 1,
            deadline:    stagedTask.deadline || null,
            points:      stagedTask.points ?? null,
            snoozeUntil: null,
            status:      backlogCol.id,
            position:    0,
            log:         [{ date: new Date().toISOString(), action: 'Added from AI Staging' }],
            createdDate: new Date().toISOString()
        };
        // Promotion mints a new task id, so the attachment directory is
        // re-keyed to match — otherwise the files would be orphaned the
        // moment the staged task is removed below.
        newTask.attachments = await moveTaskAttachments(
            req.params.profile, stagedTask.id, newTask.id, stagedTask.attachments
        );
        tasks.push(newTask);
        await writeDoc(req.profileDocs.tasks, tasks);

        // Remove from staged
        const updatedStaged = staged.filter(t => t.id !== req.params.id);
        await writeDoc(req.profileDocs.aiStaged, updatedStaged);

        res.json({ ok: true, task: newTask });
    } catch (error) {
        res.status(500).json({ error: 'Failed to promote to backlog' });
    }
}));

// POST promote staged task to board (first non-backlog column)
app.post('/api/:profile/ai/staged/:id/promote/board', resolveProfile, writeLimiter, locked(f => f.aiStaged, f => f.tasks)(async (req, res) => {
    try {
        const staged = await readDoc(req.profileDocs.aiStaged, []);
        const stagedTask = staged.find(t => t.id === req.params.id);
        if (!stagedTask) return res.status(404).json({ error: 'Staged task not found' });

        const firstCol = req.columns.find(c => !c.isBacklog);
        if (!firstCol) return res.status(400).json({ error: 'No board column found' });

        // Shift existing tasks in first column down
        const tasks = await readDoc(req.profileDocs.tasks, []);
        for (const t of tasks) {
            if (t.status === firstCol.id) t.position += 1;
        }

        const newTask = {
            id:          generateId(),
            title:       stagedTask.title,
            description: stagedTask.description || '',
            priority:    stagedTask.priority || false,
            epicId:      stagedTask.epicId || null,
            category:    stagedTask.category || 1,
            deadline:    stagedTask.deadline || null,
            points:      stagedTask.points ?? null,
            snoozeUntil: null,
            status:      firstCol.id,
            position:    0,
            log:         [{ date: new Date().toISOString(), action: 'Added from AI Staging' }],
            createdDate: new Date().toISOString()
        };
        // See the backlog promote route: the new id takes the files with it.
        newTask.attachments = await moveTaskAttachments(
            req.params.profile, stagedTask.id, newTask.id, stagedTask.attachments
        );
        tasks.push(newTask);
        await writeDoc(req.profileDocs.tasks, tasks);

        // Remove from staged
        const updatedStaged = staged.filter(t => t.id !== req.params.id);
        await writeDoc(req.profileDocs.aiStaged, updatedStaged);

        res.json({ ok: true, task: newTask });
    } catch (error) {
        res.status(500).json({ error: 'Failed to promote to board' });
    }
}));

// ===========================================
// AI Chat Route (profile-scoped)
// ===========================================

// POST send a message to the AI; returns { narrative, tasks }
app.post('/api/:profile/ai/chat', resolveProfile, aiLimiter, async (req, res) => {
    try {
        const prep = await prepareAiChat(req);
        if (!prep.ok) return res.status(prep.status).json({ error: prep.error });

        const { resolved, systemPrompt, tools, messages, epics, categories, tasksSeen, skippedSkillIds } = prep;

        let narrative, rawTasks, toolCalls, usage, truncated;
        try {
            const call = resolved.providerMeta.format === 'anthropic'
                ? await callAnthropicAi(resolved.apiKey, resolved.model, systemPrompt, messages, tools)
                : await callOpenAiCompatibleAi(resolved.baseUrl, resolved.apiKey, resolved.model, systemPrompt, messages, tools);
            ({ narrative, rawTasks, toolCalls, usage, truncated } = call);
        } catch (aiErr) {
            return res.status(502).json({ error: 'AI provider error: ' + aiErr.message });
        }

        const stored = await persistAiToolOutput(req, { rawTasks, toolCalls, epics, categories, tasksSeen });

        res.json({
            // `synthetic` tells the client this narrative is a receipt the
            // server wrote, not the model speaking — so it can skip its own
            // outcome line instead of printing the same counts twice.
            narrative: narrative || describeToolOutcome(stored),
            synthetic: !narrative,
            tasks: stored.tasks,
            proposals: stored.proposals,
            memories: stored.memories,
            skippedSkillIds: skippedSkillIds || [],
            truncated,
            usage: usage || null
        });
    } catch (error) {
        res.status(500).json({ error: 'AI chat failed' });
    }
});

/**
 * Streaming chat. Same inputs and same stored outputs as the buffered route
 * above — the only difference is that narrative text arrives as it is written.
 *
 * Kept as a SEPARATE endpoint rather than a flag on the existing one, so the
 * buffered path stays intact as a fallback: not every OpenAI-compatible server
 * streams correctly, and a client that fails to stream can simply retry
 * against /ai/chat.
 *
 * Wire format (server-sent events):
 *   event: text   data: {"delta":"..."}   — narrative, token by token
 *   event: done   data: {tasks, proposals, memories, truncated, usage}
 *   event: error  data: {"error":"..."}
 *
 * Tool calls are NOT streamed: their arguments are only valid JSON once
 * complete, so they are accumulated and processed before `done` is sent.
 */
app.post('/api/:profile/ai/chat/stream', resolveProfile, aiLimiter, async (req, res) => {
    const prep = await prepareAiChat(req);
    if (!prep.ok) return res.status(prep.status).json({ error: prep.error });

    const { resolved, systemPrompt, tools, messages, epics, categories, tasksSeen, skippedSkillIds } = prep;

    res.set('Content-Type', 'text/event-stream; charset=utf-8');
    // no-cache and no-transform keep proxies from buffering the stream, which
    // would defeat the point entirely.
    res.set('Cache-Control', 'no-cache, no-transform');
    res.set('Connection', 'keep-alive');
    res.set('X-Accel-Buffering', 'no');

    const send = (event, payload) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
        const call = resolved.providerMeta.format === 'anthropic'
            ? await streamAnthropicAi(resolved.apiKey, resolved.model, systemPrompt, messages, tools,
                (delta) => send('text', { delta }))
            : await streamOpenAiCompatibleAi(resolved.baseUrl, resolved.apiKey, resolved.model, systemPrompt, messages, tools,
                (delta) => send('text', { delta }));

        // Deliberate: this runs even if the client has already gone away —
        // closed the tab, lost the connection. The alternative is discarding
        // work the provider has already been paid for, which is worse. The
        // rows land where the user will find them (the staging list, the
        // pending badge) even though no transcript turn explains them.
        const stored = await persistAiToolOutput(req, {
            rawTasks: call.rawTasks, toolCalls: call.toolCalls, epics, categories, tasksSeen
        });

        // Nothing was streamed and the model only called tools — the client has
        // an empty bubble on screen, so give it something true to show.
        const fallback = call.narrative ? '' : describeToolOutcome(stored);
        if (fallback) send('text', { delta: fallback });

        send('done', {
            narrative: call.narrative || fallback,
            synthetic: !call.narrative,
            skippedSkillIds: skippedSkillIds || [],
            tasks: stored.tasks,
            proposals: stored.proposals,
            memories: stored.memories,
            truncated: call.truncated,
            usage: call.usage || null
        });
        res.end();
    } catch (error) {
        // Headers are already sent, so a status code is no longer available —
        // the failure has to travel as an event the client can act on.
        send('error', { error: error.message || 'AI provider error' });
        res.end();
    }
});

// ===========================================
// SPA URL Routing
// ===========================================

// Root redirect: go to default profile
app.get('/', async (req, res) => {
    try {
        const profiles = await readDoc(PROFILES_DOC, []);
        if (profiles.length > 0) {
            normalizeProfileDefaults(profiles);
            const defaultProfile = profiles.find(p => p.isDefault === true) || profiles[0];
            res.redirect('/' + defaultProfile.alias);
        } else {
            res.redirect('/user1');
        }
    } catch (error) {
        res.status(500).send('Server error');
    }
});

// Sub-page URLs: /:alias/dashboard, /:alias/backlog, /:alias/archive, /:alias/reports, /:alias/ai
// Serves the same app shell as /:alias — client-side JS reads pathname to render the correct view.
/**
 * The AI page was removed in v2.55.0 — chat moved to the floating assistant
 * and staging moved onto the backlog page. Old links and bookmarks would
 * otherwise land silently on the board (unknown pages fall back to it), so
 * they are pointed at where the feature actually went.
 */
app.get('/:alias/ai', (req, res) => {
    res.redirect(301, `/${encodeURIComponent(req.params.alias)}/backlog`);
});

app.get('/:alias/:page', async (req, res) => {
    const { alias } = req.params;

    if (alias.includes('.')) {
        return res.status(404).send('Not found');
    }

    try {
        const profiles = await readDoc(PROFILES_DOC, []);
        const profile = profiles.find(p => p.alias === alias);

        if (profile) {
            res.sendFile('index.html', { root: PUBLIC_DIR });
        } else if (profiles.length > 0) {
            res.redirect('/' + profiles[0].alias);
        } else {
            res.redirect('/');
        }
    } catch (error) {
        res.status(500).send('Server error');
    }
});

// Profile URL: serve index.html if profile exists, else redirect to first profile
app.get('/:alias', async (req, res) => {
    const alias = req.params.alias;

    // Skip non-profile routes (static files, etc.)
    if (alias.includes('.')) {
        return res.status(404).send('Not found');
    }

    try {
        const profiles = await readDoc(PROFILES_DOC, []);
        const profile = profiles.find(p => p.alias === alias);

        if (profile) {
            res.sendFile('index.html', { root: PUBLIC_DIR });
        } else if (profiles.length > 0) {
            res.redirect('/' + profiles[0].alias);
        } else {
            res.redirect('/');
        }
    } catch (error) {
        res.status(500).send('Server error');
    }
});

/**
 * `node server.js --migrate-storage <json|sqlite>` — copies every document
 * into the other driver and records the switch in data/install.json. Refuses a
 * target that already holds documents, so nothing is ever overwritten, and
 * leaves the source untouched as a backup.
 * @param {string} kind - The storage kind to move to.
 * @returns {Promise<number>} Process exit code.
 */
async function migrateStorage(kind) {
    if (!storageLayer.KINDS.includes(kind)) {
        console.error(`Usage: node server.js --migrate-storage <${storageLayer.KINDS.join('|')}>`);
        return 1;
    }
    if (!storage) {
        console.error(`Nothing to migrate: ${DATA_DIR} has not been installed yet. Start the server and run the installer.`);
        return 1;
    }
    if (kind === storage.kind) {
        console.log(`This install already uses ${kind} storage. Nothing to do.`);
        return 0;
    }

    const target = storageLayer.open(kind);
    const existing = await target.keys();
    if (existing.length > 0) {
        console.error(
            `The ${kind} storage in ${DATA_DIR} already holds ${existing.length} documents. ` +
            'Refusing to overwrite them; move them aside and run this again.'
        );
        return 1;
    }

    const count = await storageLayer.copyAll(storage, target);
    await target.close();
    storageLayer.writeInstall(kind);
    console.log(`Copied ${count} documents from ${storage.kind} to ${kind} storage in ${DATA_DIR}.`);
    console.log(`The ${storage.kind} data was left in place as a backup.`);
    return 0;
}

/**
 * Opens this install's storage, or returns null for a data directory that has
 * never been installed. An install that predates data/install.json is a JSON
 * one: it has a profiles document — or, older still, tasks at the root, which
 * ensureDefaultProfile moves into a profile. On Cloudflare there is no record
 * and one kind, so installed simply means the profiles document exists.
 * @returns {Promise<Object|null>} The driver
 */
async function openInstalledStorage() {
    const install = storageLayer.readInstall();
    if (install) return storageLayer.open(install.storage);
    // No record: the first kind is the default — JSON, or `durable` on Cloudflare.
    const driver = storageLayer.open(storageLayer.KINDS[0]);
    return (await driver.exists(PROFILES_DOC)) || (await driver.exists('tasks')) ? driver : null;
}

// Start server
async function startServer() {
    storage = await openInstalledStorage();

    const migrateFlag = process.argv.indexOf('--migrate-storage');
    if (migrateFlag !== -1) {
        // Exit explicitly, with the migration's code: a migration must never
        // go on to start serving.
        try {
            process.exit(await migrateStorage(process.argv[migrateFlag + 1]));
        } catch (err) {
            console.error('Storage migration failed; the source data is unchanged:', err.message);
            process.exit(1);
        }
    }

    if (DATA_DIR !== path.join(__dirname, 'data')) {
        console.log(`Data folder: ${DATA_DIR}`);
        dataFolderMissing = await fs.access(DATA_DIR).then(() => false, () => true);
        if (dataFolderMissing) {
            console.warn('That folder does not exist. If your board is on a drive that is not connected, connect it and start again; installing makes a new, empty board there.');
        }
    }
    if (storage) {
        await ensureDefaultProfile();
    } else {
        console.log('Not installed yet: open the app in a browser to run the installer.');
    }
    // Bind to localhost-only by default — anyone on the same LAN would
    // otherwise see and mutate the kanban. Set HOST=0.0.0.0 (or a specific
    // interface) if you intentionally want LAN access (e.g., to view from
    // your phone on the same wifi).
    const HOST = process.env.HOST || '127.0.0.1';
    app.listen(PORT, HOST, () => {
        const url = HOST === '127.0.0.1'
            ? `http://localhost:${PORT}`
            : `http://${HOST}:${PORT} (also reachable at http://localhost:${PORT})`;
        console.log(`Vanilla Board server running at ${url}`);
        warnOfOtherServer();
    });
}

/**
 * Prints a warning when another server seems to use this data folder: the
 * locks that keep two saves apart live in one process, so with two servers
 * one can overwrite the other. A warning only — the number noted by the last
 * server may belong to some other program by now.
 */
async function warnOfOtherServer() {
    const file = path.join(DATA_DIR, 'server.pid');
    try {
        const pid = Number(await fs.readFile(file, 'utf8').catch(() => ''));
        if (pid > 0 && pid !== process.pid) {
            let running = true;
            try { process.kill(pid, 0); } catch (error) { running = error.code === 'EPERM'; }
            if (running) console.warn(`Another server (process ${pid}) may be using this data folder. Run only one, or saved changes can be lost.`);
        }
        await fs.writeFile(file, String(process.pid));
    } catch { /* no folder yet, or a read-only one: nothing to protect */ }
}

/**
 * The Cloudflare counterpart of startServer(), called once by the Durable
 * Object that runs this app (see worker.js) before it answers anything. Opens
 * the documents in the object's own storage; requests then arrive through
 * `app.fetch()` rather than a socket.
 * @param {Object} durableStorage - The Durable Object's `ctx.storage`.
 */
async function startOnCloudflare(durableStorage) {
    storageLayer = require('./lib/storage')({ durable: durableStorage });
    storage = await openInstalledStorage();
}

// Run directly (`node server.js`, `npm run dev`), this is the server. Loaded
// by worker.js it only builds the app: nothing listens, opens or runs.
if (require.main === module) {
    startServer();
}

module.exports = { app, startOnCloudflare };
