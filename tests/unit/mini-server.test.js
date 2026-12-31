/**
 * Unit tests for mini-server.js — the zero-dep Express-compatible shim.
 *
 * Each describe() block spins up its own server on an OS-assigned port
 * (port 0), so these tests are self-contained — no main server required.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');

const createApp = require('../../mini-server');

// -----------------------------------------------------------------------
// Tiny HTTP client
// -----------------------------------------------------------------------
function request(port, method, urlPath, opts = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1', port, path: urlPath, method,
            headers: opts.headers || {}
        }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let body = raw;
                try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
                resolve({ status: res.statusCode, headers: res.headers, body, raw });
            });
        });
        req.on('error', reject);
        if (opts.body !== undefined) req.write(opts.body);
        req.end();
    });
}

// Start an app on a random port; return { port, close }.
function startApp(setup) {
    return new Promise((resolve) => {
        const app = createApp();
        setup(app);
        const server = app.listen(0, () => {
            const port = server.address().port;
            resolve({ port, close: () => new Promise(r => server.close(r)) });
        });
    });
}

// =======================================================================
// Routing & params
// =======================================================================
describe('mini-server: routing', () => {
    let inst;
    before(async () => {
        inst = await startApp(app => {
            app.get('/hello', (req, res) => res.json({ ok: true }));
            app.get('/users/:id', (req, res) => res.json({ id: req.params.id }));
            app.get('/api/:profile/tasks/:taskId',
                (req, res) => res.json({ profile: req.params.profile, taskId: req.params.taskId }));
            app.post('/echo', (req, res) => res.json(req.body));
            app.put('/users/:id', (req, res) => res.json({ updated: req.params.id }));
            app.delete('/users/:id', (req, res) => res.json({ deleted: req.params.id }));
        });
    });
    after(() => inst.close());

    it('GET route matches and responds', async () => {
        const r = await request(inst.port, 'GET', '/hello');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, { ok: true });
    });

    it('extracts a single :param', async () => {
        const r = await request(inst.port, 'GET', '/users/42');
        assert.deepStrictEqual(r.body, { id: '42' });
    });

    it('extracts multiple :params', async () => {
        const r = await request(inst.port, 'GET', '/api/work/tasks/abc123');
        assert.deepStrictEqual(r.body, { profile: 'work', taskId: 'abc123' });
    });

    it('decodes URI-encoded param values', async () => {
        const r = await request(inst.port, 'GET', '/users/hello%20world');
        assert.deepStrictEqual(r.body, { id: 'hello world' });
    });

    it('returns 404 for unmatched route', async () => {
        const r = await request(inst.port, 'GET', '/nothing-here');
        assert.strictEqual(r.status, 404);
    });

    it('GET, POST, PUT, DELETE all dispatch to their own handlers', async () => {
        const p = await request(inst.port, 'PUT', '/users/9');
        assert.deepStrictEqual(p.body, { updated: '9' });
        const d = await request(inst.port, 'DELETE', '/users/9');
        assert.deepStrictEqual(d.body, { deleted: '9' });
    });

    it('method mismatch (POST on GET route) returns 404', async () => {
        const r = await request(inst.port, 'POST', '/hello');
        assert.strictEqual(r.status, 404);
    });

    // Regression: decodeURIComponent('%') used to throw a URIError that
    // surfaced as a 500 — malformed encoding in a param is a 404, not a crash
    it('malformed percent-encoding in a param returns 404, not 500', async () => {
        const r = await request(inst.port, 'GET', '/users/%');
        assert.strictEqual(r.status, 404);
    });
});

// =======================================================================
// Body parsing
// =======================================================================
describe('mini-server: body parser', () => {
    let inst;
    before(async () => {
        inst = await startApp(app => {
            app.post('/echo', (req, res) => res.json({ body: req.body, type: typeof req.body }));
        });
    });
    after(() => inst.close());

    it('parses valid JSON', async () => {
        const r = await request(inst.port, 'POST', '/echo', {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ a: 1 })
        });
        assert.deepStrictEqual(r.body.body, { a: 1 });
    });

    it('empty body defaults to {} (matches Express body-parser)', async () => {
        const r = await request(inst.port, 'POST', '/echo');
        assert.deepStrictEqual(r.body.body, {});
    });

    it('returns 400 on malformed JSON', async () => {
        const r = await request(inst.port, 'POST', '/echo', {
            headers: { 'Content-Type': 'application/json' },
            body: '{ this is not valid'
        });
        assert.strictEqual(r.status, 400);
    });

    it('non-JSON content-type leaves body as raw string', async () => {
        const r = await request(inst.port, 'POST', '/echo', {
            headers: { 'Content-Type': 'text/plain' },
            body: 'hello'
        });
        assert.strictEqual(r.body.body, 'hello');
    });

    it('rejects body larger than MAX_BODY_SIZE with 413', async () => {
        // 2 MB exceeds the 1 MB cap
        const huge = 'x'.repeat(2 * 1024 * 1024);
        const r = await request(inst.port, 'POST', '/echo', {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: huge })
        });
        assert.strictEqual(r.status, 413, 'oversized payload should 413');
    });

    it('answers a request the middleware refuses without waiting for its body', async () => {
        const guarded = await startApp(app => {
            app.use((req, res) => res.status(403).json({ error: 'no' }));
            app.post('/echo', (req, res) => res.json(req.body));
        });
        try {
            const status = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1', port: guarded.port, path: '/echo', method: 'POST',
                    headers: { 'Content-Length': 1000 }
                }, (res) => { resolve(res.statusCode); req.destroy(); });
                req.on('error', reject);
                req.setTimeout(3000, () => reject(new Error('still waiting for the body')));
                req.write('x');   // and never the rest
            });
            assert.strictEqual(status, 403);
        } finally {
            await guarded.close();
        }
    });
});

// =======================================================================
// Middleware chain
// =======================================================================
describe('mini-server: middleware', () => {
    let inst;
    before(async () => {
        inst = await startApp(app => {
            // Global prefix middleware
            app.use('/api/', (req, res, next) => {
                res.set('X-Mw-Global', 'yes');
                next();
            });
            // Route-specific middleware chain
            app.get('/api/chained',
                (req, res, next) => { res.set('X-Mw-1', '1'); next(); },
                (req, res, next) => { res.set('X-Mw-2', '2'); next(); },
                (req, res)       => res.json({ ok: true })
            );
            app.get('/api/early-end', (req, res, next) => {
                res.status(401).json({ error: 'nope' });
                // Don't call next() — chain stops
            }, (req, res) => res.json({ shouldNotReach: true }));
            // Outside the /api prefix
            app.get('/public', (req, res) => res.json({ public: true }));
        });
    });
    after(() => inst.close());

    it('runs prefix-matched use() middleware before the route', async () => {
        const r = await request(inst.port, 'GET', '/api/chained');
        assert.strictEqual(r.headers['x-mw-global'], 'yes');
        assert.strictEqual(r.headers['x-mw-1'], '1');
        assert.strictEqual(r.headers['x-mw-2'], '2');
        assert.deepStrictEqual(r.body, { ok: true });
    });

    it('does NOT run prefix-matched middleware outside the prefix', async () => {
        const r = await request(inst.port, 'GET', '/public');
        assert.strictEqual(r.headers['x-mw-global'], undefined);
    });

    it('handler that ends response without calling next() stops the chain', async () => {
        const r = await request(inst.port, 'GET', '/api/early-end');
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(r.body, { error: 'nope' });
        assert.notDeepStrictEqual(r.body, { shouldNotReach: true });
    });
});

// =======================================================================
// Static file serving
// =======================================================================
describe('mini-server: static files', () => {
    let inst;
    const rootDir = path.join(__dirname, '..', '..', 'public');

    before(async () => {
        inst = await startApp(app => {
            app.use(createApp.static(rootDir));
        });
    });
    after(() => inst.close());

    it('serves an existing file with correct MIME type', async () => {
        // index.html exists in /public — that's the SPA shell.
        const r = await request(inst.port, 'GET', '/index.html');
        assert.strictEqual(r.status, 200);
        assert.match(r.headers['content-type'], /text\/html/);
    });

    it('serves / as /index.html', async () => {
        const r = await request(inst.port, 'GET', '/');
        assert.strictEqual(r.status, 200);
        assert.match(r.headers['content-type'], /text\/html/);
    });

    it('serves CSS with text/css MIME', async () => {
        // styles.css is present
        if (!fs.existsSync(path.join(rootDir, 'styles.css'))) return;
        const r = await request(inst.port, 'GET', '/styles.css');
        assert.strictEqual(r.status, 200);
        assert.match(r.headers['content-type'], /text\/css/);
    });

    it('returns 404 for non-existent files', async () => {
        const r = await request(inst.port, 'GET', '/does-not-exist-12345.html');
        assert.strictEqual(r.status, 404);
    });

    it('rejects path traversal attempts', async () => {
        // Try to escape rootDir with ../
        const r = await request(inst.port, 'GET', '/../server.js');
        // Node's http URL normalization handles this — the request comes
        // in as /server.js and looks inside /public for it (not found = 404).
        // The important assertion: never serves files outside rootDir.
        assert.notStrictEqual(r.status, 200, 'never 200 for escape attempt');
    });

    // ----- Conditional GET (Last-Modified / If-Modified-Since → 304) -----
    it('sends Last-Modified and Cache-Control on static files', async () => {
        const r = await request(inst.port, 'GET', '/index.html');
        assert.ok(r.headers['last-modified'], 'Last-Modified header present');
        assert.strictEqual(r.headers['cache-control'], 'no-cache');
    });

    it('returns 304 with no body when If-Modified-Since matches', async () => {
        const first = await request(inst.port, 'GET', '/index.html');
        const r = await request(inst.port, 'GET', '/index.html', {
            headers: { 'If-Modified-Since': first.headers['last-modified'] }
        });
        assert.strictEqual(r.status, 304);
        assert.strictEqual(r.raw, '', '304 has no body');
    });

    it('returns 200 with full body when If-Modified-Since is older than the file', async () => {
        const r = await request(inst.port, 'GET', '/index.html', {
            headers: { 'If-Modified-Since': new Date(0).toUTCString() }
        });
        assert.strictEqual(r.status, 200);
        assert.ok(r.raw.length > 0, 'body is served');
    });
});

// =======================================================================
// Response helpers
// =======================================================================
describe('mini-server: response helpers', () => {
    let inst;
    before(async () => {
        inst = await startApp(app => {
            app.get('/status', (req, res) => res.status(418).json({ teapot: true }));
            app.get('/set-header', (req, res) => {
                res.set('X-Custom', 'hi').json({ ok: true });
            });
            app.get('/send-string', (req, res) => res.send('plain text'));
            app.get('/send-object', (req, res) => res.send({ via: 'send' }));
            app.get('/redirect', (req, res) => res.redirect('/destination'));
            app.get('/redirect-301', (req, res) => res.redirect(301, '/permanent'));
        });
    });
    after(() => inst.close());

    it('res.status() sets the status code', async () => {
        const r = await request(inst.port, 'GET', '/status');
        assert.strictEqual(r.status, 418);
        assert.deepStrictEqual(r.body, { teapot: true });
    });

    it('res.set() sets a response header', async () => {
        const r = await request(inst.port, 'GET', '/set-header');
        assert.strictEqual(r.headers['x-custom'], 'hi');
    });

    it('res.send(string) sends text/html by default', async () => {
        const r = await request(inst.port, 'GET', '/send-string');
        assert.strictEqual(r.raw, 'plain text');
        assert.match(r.headers['content-type'], /text\/html/);
    });

    it('res.send(object) JSON-serialises it', async () => {
        const r = await request(inst.port, 'GET', '/send-object');
        assert.deepStrictEqual(r.body, { via: 'send' });
        assert.match(r.headers['content-type'], /application\/json/);
    });

    it('res.redirect(url) sends 302 with Location', async () => {
        const r = await request(inst.port, 'GET', '/redirect');
        assert.strictEqual(r.status, 302);
        assert.strictEqual(r.headers.location, '/destination');
    });

    it('res.redirect(code, url) sends the given status code', async () => {
        const r = await request(inst.port, 'GET', '/redirect-301');
        assert.strictEqual(r.status, 301);
        assert.strictEqual(r.headers.location, '/permanent');
    });
});

// =======================================================================
// Error handling
// =======================================================================
describe('mini-server: error handling', () => {
    let inst;
    before(async () => {
        inst = await startApp(app => {
            app.get('/throws', () => { throw new Error('boom'); });
            app.get('/throws-async', async () => { throw new Error('async boom'); });
        });
    });
    after(() => inst.close());

    it('synchronous handler throw → 500', async () => {
        const r = await request(inst.port, 'GET', '/throws');
        assert.strictEqual(r.status, 500);
        assert.ok(r.body.error, 'returns error in body');
    });

    it('async handler rejection → 500', async () => {
        const r = await request(inst.port, 'GET', '/throws-async');
        assert.strictEqual(r.status, 500);
        assert.ok(r.body.error);
    });
});

// =======================================================================
// app.fetch — the same app answering Web Requests (Cloudflare)
// =======================================================================
describe('mini-server: app.fetch', () => {
    const BASE = 'https://app.example';

    /** A stand-in for a Static Assets binding: one file, everything else 404. */
    const assets = {
        fetch: async (request) => {
            if (new URL(request.url).pathname !== '/index.html') return new Response('missing', { status: 404 });
            if (request.headers.get('if-none-match') === '"v1"') return new Response(null, { status: 304, headers: { etag: '"v1"' } });
            return new Response(request.method === 'HEAD' ? null : '<h1>shell</h1>', {
                headers: { 'content-type': 'text/html', etag: '"v1"' }
            });
        }
    };

    // Lets the streaming test hold the handler mid-response.
    let releaseStream;

    const app = createApp();
    app.raw('/upload');
    app.raw('/small', { maxBytes: 4 });
    app.post('/small', (req, res) => res.json({ length: req.rawBody.length }));
    app.use(createApp.static('/nowhere-on-disk'));
    app.post('/echo', (req, res) => res.status(201).set('X-Seen-Ip', req.ip).json({ body: req.body, query: req.query }));
    app.post('/upload', (req, res) => res.json({ length: req.rawBody.length, bytes: [...req.rawBody.subarray(0, 4)], last: req.rawBody[255] }));
    app.get('/old', (req, res) => res.redirect(301, '/new'));
    app.get('/shell/:alias', (req, res) => res.sendFile('index.html', { root: '/nowhere-on-disk' }));
    app.get('/stream', async (req, res) => {
        res.set('Content-Type', 'text/event-stream');
        res.write('event: text\ndata: one\n\n');
        await new Promise(resolve => { releaseStream = resolve; });
        res.write('event: done\ndata: two\n\n');
        res.end();
    });

    const call = (path, init) => app.fetch(new Request(BASE + path, init), { ip: '203.0.113.7', assets });

    it('runs a JSON route: status, headers, parsed body, query and ip', async () => {
        const response = await call('/echo?x=1', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ hello: 'wörld' })
        });
        assert.strictEqual(response.status, 201);
        assert.strictEqual(response.headers.get('x-seen-ip'), '203.0.113.7');
        assert.match(response.headers.get('content-type'), /application\/json/);
        assert.deepStrictEqual(await response.json(), { body: { hello: 'wörld' }, query: { x: '1' } });
    });

    it('holds a raw route to its own cap', async () => {
        const post = (body) => call('/small', { method: 'POST', body });
        assert.strictEqual((await post('1234')).status, 200);
        assert.strictEqual((await post('12345')).status, 413);
    });

    it('hands a raw route its bytes untouched', async () => {
        const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
        const response = await call('/upload', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: bytes });
        assert.deepStrictEqual(await response.json(), { length: 256, bytes: [0, 1, 2, 3], last: 255 });
    });

    it('streams a body written in pieces, before the handler has finished', async () => {
        const response = await call('/stream');
        assert.strictEqual(response.headers.get('content-type'), 'text/event-stream');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const first = await reader.read();
        assert.strictEqual(decoder.decode(first.value), 'event: text\ndata: one\n\n');

        releaseStream();
        let rest = '';
        for (let part = await reader.read(); !part.done; part = await reader.read()) rest += decoder.decode(part.value);
        assert.strictEqual(rest, 'event: done\ndata: two\n\n');
    });

    it('redirects', async () => {
        const response = await call('/old', { redirect: 'manual' });
        assert.strictEqual(response.status, 301);
        assert.strictEqual(response.headers.get('location'), '/new');
    });

    it('serves files from the assets: static, sendFile with a root, revalidation, HEAD', async () => {
        const root = await call('/');
        assert.strictEqual(root.status, 200);
        assert.strictEqual(await root.text(), '<h1>shell</h1>');

        const page = await call('/shell/work');
        assert.strictEqual(await page.text(), '<h1>shell</h1>');

        const revalidated = await call('/index.html', { headers: { 'If-None-Match': '"v1"' } });
        assert.strictEqual(revalidated.status, 304);

        const head = await call('/index.html', { method: 'HEAD' });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.body, null);
    });

    it('falls through a missing file to the routes, then 404s', async () => {
        const response = await call('/missing.js');
        assert.strictEqual(response.status, 404);
        assert.strictEqual(await response.text(), 'Not found');
    });

    it('answers a bad body as Node does: 400 for invalid JSON, 413 when too large', async () => {
        const invalid = await call('/echo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{nope' });
        assert.strictEqual(invalid.status, 400);

        const huge = await call('/echo', { method: 'POST', body: 'x'.repeat(1024 * 1024 + 1) });
        assert.strictEqual(huge.status, 413);
    });
});
