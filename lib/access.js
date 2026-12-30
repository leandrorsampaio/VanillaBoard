/**
 * Cloudflare Access — the login this app does not have.
 *
 * Locally the app is reachable only from this machine, and that is the access
 * control. On Cloudflare it is on the internet, so Access stands in front of
 * it: a person signs in to Access, and Access forwards each request with a
 * signed token (a JWT) in the `Cf-Access-Jwt-Assertion` header. worker.js
 * refuses any request whose token this module does not accept.
 *
 * A token is accepted when all of these hold:
 *   - it is signed RS256 by one of the team's current public keys, fetched
 *     from `{teamDomain}/cdn-cgi/access/certs` and matched by `kid`;
 *   - `iss` is the team domain and `aud` names this application;
 *   - it has not expired (`exp`), and is not used before its time (`nbf`).
 *
 * WebCrypto only — the same `crypto.subtle` exists in Workers and in Node, so
 * the tests run it unchanged.
 *
 * @param {Object} config
 * @param {string} [config.teamDomain] - `https://<team>.cloudflareaccess.com`.
 * @param {string} [config.audience] - The Access application's AUD tag.
 * @param {Function} [config.fetchKeys] - Fetches a URL; `fetch` unless a test
 *   stands in for it.
 * @param {Function} [config.now] - Milliseconds since the epoch; `Date.now`.
 * @returns {{configured: boolean, verify: (token: string|null) => Promise<{ok: boolean, reason?: string, claims?: Object}>}}
 */
module.exports = function createAccessCheck({ teamDomain, audience, fetchKeys = (url) => fetch(url), now = Date.now }) {
    const issuer = (teamDomain || '').trim().replace(/\/+$/, '');
    const configured = Boolean(issuer && audience);

    /** How long fetched keys are trusted before asking again. Access rotates every six weeks. */
    const KEYS_MAX_AGE_MS = 60 * 60 * 1000;
    /** An unknown `kid` refetches at most this often, so forged tokens can't hammer the endpoint. */
    const REFETCH_MIN_GAP_MS = 60 * 1000;

    let keys = new Map();   // kid → CryptoKey
    let fetchedAt = 0;
    let loading = null;     // the fetch in flight, shared by every request that needs it

    /** Fetches the team's public keys and imports them for RS256 verification. */
    async function loadKeys() {
        const response = await fetchKeys(`${issuer}/cdn-cgi/access/certs`);
        if (!response.ok) throw new Error(`certs answered ${response.status}`);
        const { keys: jwks = [] } = await response.json();
        const imported = new Map();
        for (const jwk of jwks) {
            if (jwk.kty !== 'RSA' || !jwk.kid) continue;
            imported.set(jwk.kid, await crypto.subtle.importKey(
                'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']
            ));
        }
        keys = imported;
    }

    /**
     * The key for a `kid`, refetching when the cache is old or the key is new to it.
     *
     * A page load is dozens of requests at once, and a fresh isolate starts
     * with no keys. They all wait on the one fetch: a request that looked at
     * the still-empty cache instead would be refused as "Unknown signing key".
     * A fetch that fails does not count as a fetch, so the next request retries.
     */
    async function keyFor(kid) {
        const age = now() - fetchedAt;
        if (!loading && (age > KEYS_MAX_AGE_MS || (!keys.has(kid) && age > REFETCH_MIN_GAP_MS))) {
            const previous = fetchedAt;
            fetchedAt = now();
            loading = loadKeys()
                .catch((error) => { fetchedAt = previous; throw error; })
                .finally(() => { loading = null; });
        }
        if (loading) await loading;
        return keys.get(kid);
    }

    /** base64url → bytes. */
    function decode(segment) {
        const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
        return Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    }

    const decodeJson = (segment) => JSON.parse(new TextDecoder().decode(decode(segment)));

    /**
     * Checks one token. Never throws: anything wrong is a refusal with a reason.
     * @param {string|null} token - The `Cf-Access-Jwt-Assertion` header.
     */
    async function verify(token) {
        if (!configured) return { ok: false, reason: 'Access is not configured' };
        if (!token) return { ok: false, reason: 'No Access token' };
        try {
            const parts = token.split('.');
            if (parts.length !== 3) return { ok: false, reason: 'Malformed token' };
            const header = decodeJson(parts[0]);
            if (header.alg !== 'RS256') return { ok: false, reason: 'Unexpected algorithm' };

            const key = await keyFor(header.kid);
            if (!key) return { ok: false, reason: 'Unknown signing key' };
            const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
            const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, decode(parts[2]), signed);
            if (!valid) return { ok: false, reason: 'Bad signature' };

            const claims = decodeJson(parts[1]);
            const seconds = now() / 1000;
            const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
            if (claims.iss !== issuer) return { ok: false, reason: 'Wrong issuer' };
            if (!audiences.includes(audience)) return { ok: false, reason: 'Wrong audience' };
            if (typeof claims.exp !== 'number' || claims.exp <= seconds) return { ok: false, reason: 'Expired' };
            if (typeof claims.nbf === 'number' && claims.nbf > seconds) return { ok: false, reason: 'Not yet valid' };
            return { ok: true, claims };
        } catch {
            return { ok: false, reason: 'Token could not be checked' };
        }
    }

    return { configured, verify };
};
