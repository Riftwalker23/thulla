/* Google sign-in verification and our own session tokens. */
'use strict';
const crypto = require('crypto');

const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

async function fetchGoogleKeys() {
  const res = await fetch(CERTS_URL);
  if (!res.ok) throw new Error('Could not load Google keys');
  const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') || '');
  return { keys: (await res.json()).keys, ttl: (maxAge ? Number(maxAge[1]) : 3600) * 1000 };
}

/* Returns a function that checks a Google ID token and returns the profile. */
function googleVerifier(clientId, loadKeys = fetchGoogleKeys) {
  let cache = { keys: [], expires: 0 };

  async function keyFor(kid) {
    if (Date.now() > cache.expires || !cache.keys.some((k) => k.kid === kid)) {
      const { keys, ttl } = await loadKeys();
      cache = { keys, expires: Date.now() + ttl };
    }
    const jwk = cache.keys.find((k) => k.kid === kid);
    if (!jwk) throw new Error('Unknown signing key');
    return crypto.createPublicKey({ key: jwk, format: 'jwk' });
  }

  return async function verify(idToken) {
    const parts = String(idToken).split('.');
    if (parts.length !== 3) throw new Error('Malformed token');
    const header = decode(parts[0]);
    if (header.alg !== 'RS256') throw new Error('Unexpected algorithm');
    const valid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(parts[0] + '.' + parts[1]),
      await keyFor(header.kid),
      Buffer.from(parts[2], 'base64url'),
    );
    if (!valid) throw new Error('Bad signature');

    const claims = decode(parts[1]);
    if (!ISSUERS.includes(claims.iss)) throw new Error('Wrong issuer');
    if (!clientId || claims.aud !== clientId) throw new Error('Token is for another app');
    if (!(claims.exp * 1000 > Date.now())) throw new Error('Token expired');
    if (!claims.sub) throw new Error('No account id');
    return { id: claims.sub, name: claims.given_name || claims.name || 'Player', picture: claims.picture || '' };
  };
}

/* Signed "userId.expiry.signature" so people stay logged in without a session store. */
function sessions(secret, lifetimeMs = 30 * 24 * 3600 * 1000) {
  const sign = (text) => crypto.createHmac('sha256', secret).update(text).digest('base64url');
  return {
    issue(userId) {
      const body = `${userId}.${Date.now() + lifetimeMs}`;
      return `${body}.${sign(body)}`;
    },
    read(token) {
      const [userId, expires, signature] = String(token || '').split('.');
      if (!signature) return null;
      const expected = Buffer.from(sign(`${userId}.${expires}`));
      const given = Buffer.from(signature);
      if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
      return Number(expires) > Date.now() ? userId : null;
    },
  };
}

module.exports = { googleVerifier, sessions };
