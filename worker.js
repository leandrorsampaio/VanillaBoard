/**
 * Cloudflare entry point — the only file that knows it runs on Workers.
 *
 * Locally `node server.js` listens on a port. On Cloudflare there is nothing
 * to listen on, so the same app runs like this:
 *
 *   browser → Access → this Worker → one Durable Object → server.js's app
 *
 * The Worker refuses any request without a valid Access token (lib/access.js),
 * answers static files from the Static Assets binding itself, and hands
 * everything else to a single Durable Object, which runs the app through
 * `app.fetch()` and keeps its documents in its own SQLite storage. One object
 * means one copy of the in-memory document locks and rate limiter — the same
 * guarantee one Node process gives locally.
 *
 * Bundled by wrangler's built-in esbuild: the only build step in this project,
 * and it exists only for this target. Node never loads this file.
 */
import server from './server.js';
import createAccessCheck from './lib/access.js';

const { app, startOnCloudflare } = server;

/** The Durable Object that runs the app. Exactly one exists, named 'app'. */
export class AppServer {
    constructor(ctx, env) {
        this.env = env;
        // Nothing is answered until the documents are open.
        ctx.blockConcurrencyWhile(() => startOnCloudflare(ctx.storage));
    }

    fetch(request) {
        return app.fetch(request, {
            ip: request.headers.get('CF-Connecting-IP'),
            assets: this.env.ASSETS
        });
    }
}

/** What an unconfigured deployment shows everyone, instead of an open app. */
const NOT_CONFIGURED = `
    <h1>Not protected yet</h1>
    <p>This app has no login of its own, so on Cloudflare it only answers
    requests that Cloudflare Access has let through. Access is not configured
    for this Worker, so every request is refused.</p>
    <p>Set <code>ACCESS_TEAM_DOMAIN</code> (<code>https://&lt;team&gt;.cloudflareaccess.com</code>)
    and <code>ACCESS_AUD</code> (the Access application's Audience tag) in
    <code>wrangler.jsonc</code>, then deploy again. The README's
    "Deploy to Cloudflare" section walks through it.</p>`;

/**
 * A plain 403 page.
 * @param {string} html - The page body.
 * @returns {Response}
 */
function forbidden(html) {
    return new Response(`<!DOCTYPE html><meta charset="utf-8"><title>Forbidden</title>${html}`, {
        status: 403,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
    });
}

/**
 * `npm run dev:cloudflare` sets ACCESS_LOCAL_DEV, because there is no Access
 * in front of `wrangler dev`. It counts only for a request to this machine:
 * a deployed Worker is never reached as localhost, so the variable cannot
 * open the app on the internet even if it were deployed by mistake.
 * @param {URL} url
 * @param {Object} env
 * @returns {boolean}
 */
function isLocalDev(url, env) {
    return env.ACCESS_LOCAL_DEV === '1' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

let access = null;   // one per isolate, so the fetched keys are reused across requests

export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        if (!isLocalDev(url, env)) {
            access ??= createAccessCheck({ teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD });
            if (!access.configured) return forbidden(NOT_CONFIGURED);
            const result = await access.verify(request.headers.get('Cf-Access-Jwt-Assertion'));
            if (!result.ok) return forbidden(`<h1>Forbidden</h1><p>${result.reason}.</p>`);
        }

        // A file — a path with an extension — comes straight from the assets,
        // except a page: the app adds its Content-Security-Policy, and it
        // redirects the installer once installed. A miss still goes to the app,
        // so it 404s exactly as Node does.
        const isFile = /\.[^/]*$/.test(url.pathname) && !url.pathname.startsWith('/api/');
        if (isFile && !['/index.html', '/install.html'].includes(url.pathname)) {
            const asset = await env.ASSETS.fetch(request);
            if (asset.status !== 404) return asset;
        }

        return env.APP_SERVER.get(env.APP_SERVER.idFromName('app')).fetch(request);
    }
};
