/* Waypoint server (Cloudflare Worker)
   Short share links
     POST /s            body: the packed trip (text)  ->  {"id":"k3f9x2ab"}
     GET  /s/:id        ->  the packed trip (text)
   Sign in with Google and sync
     POST /auth/google  {"credential": Google ID token}  ->  {"token","user"}
     GET  /me           (Authorization: Bearer token)      ->  {"user"}
     POST /sync         {"since", "push":[{k,data,u,del}]} ->  {"since","items":[...]}
   Bindings: SHARES (KV), DB (D1), GOOGLE_CLIENT_ID (text), SESSION_KEY (secret).
   No passwords are ever stored: Google proves who someone is, and this
   server only keeps their Google id, email, name and their trips. */
const MAX = 400 * 1024;            // biggest shared trip (bytes)
const KEEP = 60 * 60 * 24 * 730;   // share links last two years
const ITEM_MAX = 1800 * 1024;      // biggest synced item (one trip)
const SESSION_DAYS = 60;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400'
};
const out = (body, status = 200, type = 'application/json') =>
  new Response(body, { status, headers: { ...CORS, 'Content-Type': type + '; charset=utf-8', 'Cache-Control': status === 200 && type.startsWith('text/plain') ? 'public, max-age=86400' : 'no-store' } });
const json = (o, status = 200) => out(JSON.stringify(o), status);
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const enc = s => new TextEncoder().encode(s);
const b64u = bytes => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
const unb64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u };

async function idFor(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc(text)));
  let id = '';
  for (let i = 0; i < 9; i++) id += B62[h[i] % 62];
  return id;
}

/* ---- Google ID tokens: checked against Google's public keys ---- */
let CERTS = null, CERTS_AT = 0;
async function googleKeys() {
  if (CERTS && Date.now() - CERTS_AT < 3600e3) return CERTS;
  const r = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!r.ok) throw new Error('certs');
  CERTS = (await r.json()).keys; CERTS_AT = Date.now();
  return CERTS;
}
async function verifyGoogle(jwt, aud) {
  try { return await verifyGoogleRaw(jwt, aud) } catch (e) { return null }
}
async function verifyGoogleRaw(jwt, aud) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) return null;
  const head = JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
  const body = JSON.parse(new TextDecoder().decode(unb64u(parts[1])));
  if (head.alg !== 'RS256') return null;
  let jwk = (await googleKeys()).find(k => k.kid === head.kid);
  if (!jwk) { CERTS = null; jwk = (await googleKeys()).find(k => k.kid === head.kid) }
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64u(parts[2]), enc(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const now = Date.now() / 1000;
  if (body.aud !== aud) return null;
  if (body.iss !== 'accounts.google.com' && body.iss !== 'https://accounts.google.com') return null;
  if (!(body.exp > now - 60)) return null;
  if (!body.sub || body.email_verified === false) return null;
  return body;
}

/* ---- our own session tokens, so the app doesn't need Google every hour ---- */
async function hmacKey(env) { return crypto.subtle.importKey('raw', enc(env.SESSION_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']) }
async function makeSession(env, sub, email) {
  const p = b64u(enc(JSON.stringify({ sub, email, exp: Date.now() + SESSION_DAYS * 864e5 })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), enc(p));
  return p + '.' + b64u(sig);
}
async function readSession(env, req) {
  const m = /^Bearer\s+(.+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  const [p, s] = m[1].split('.');
  if (!p || !s) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), unb64u(s), enc(p));
  if (!ok) return null;
  const o = JSON.parse(new TextDecoder().decode(unb64u(p)));
  return o.exp > Date.now() ? o : null;
}

async function sync(env, sub, body) {
  const since = +body.since || 0, push = Array.isArray(body.push) ? body.push.slice(0, 300) : [];
  const now = Date.now(), stmts = [], skipped = [];
  for (const it of push) {
    const k = String(it.k || '');
    if (!/^[A-Za-z0-9:_-]{1,80}$/.test(k)) continue;
    const data = it.del ? '' : String(it.data || '');
    if (data.length > ITEM_MAX) { skipped.push(k); continue }
    const u = Math.min(+it.u || now, now + 60e3);
    // newest edit wins: an older copy never replaces a newer one
    stmts.push(env.DB.prepare(
      'INSERT INTO items (sub,k,data,u,del,s) VALUES (?1,?2,?3,?4,?5,?6) ON CONFLICT(sub,k) DO UPDATE SET data=excluded.data,u=excluded.u,del=excluded.del,s=excluded.s WHERE excluded.u>=items.u'
    ).bind(sub, k, data, u, it.del ? 1 : 0, now));
  }
  if (stmts.length) await env.DB.batch(stmts);
  const rows = await env.DB.prepare('SELECT k,data,u,del FROM items WHERE sub=?1 AND s>?2').bind(sub, since).all();
  return { since: now - 2000, items: rows.results || [], skipped };
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (req.method === 'POST' && url.pathname === '/s') {
        const text = (await req.text()).trim();
        if (!text || text.length > MAX || !/^[zj][A-Za-z0-9_-]+$/.test(text)) return json({ error: 'bad trip' }, 400);
        const id = await idFor(text);
        if ((await env.SHARES.get(id)) !== text) await env.SHARES.put(id, text, { expirationTtl: KEEP });
        return json({ id });
      }
      const m = url.pathname.match(/^\/s\/([A-Za-z0-9]{4,16})$/);
      if (req.method === 'GET' && m) {
        const text = await env.SHARES.get(m[1]);
        return text ? out(text, 200, 'text/plain') : json({ error: 'not found' }, 404);
      }

      if (req.method === 'POST' && url.pathname === '/auth/google') {
        const { credential } = await req.json();
        const g = await verifyGoogle(credential, env.GOOGLE_CLIENT_ID);
        if (!g) return json({ error: 'sign-in not accepted' }, 401);
        const user = { sub: g.sub, email: g.email || '', name: g.name || g.given_name || '', picture: g.picture || '' };
        await env.DB.prepare('INSERT INTO users (sub,email,name,picture,created,seen) VALUES (?1,?2,?3,?4,?5,?5) ON CONFLICT(sub) DO UPDATE SET email=excluded.email,name=excluded.name,picture=excluded.picture,seen=excluded.seen')
          .bind(user.sub, user.email, user.name, user.picture, Date.now()).run();
        return json({ token: await makeSession(env, user.sub, user.email), user });
      }
      if (url.pathname === '/me' || url.pathname === '/sync') {
        const ses = await readSession(env, req);
        if (!ses) return json({ error: 'signed out' }, 401);
        if (url.pathname === '/me') {
          const u = await env.DB.prepare('SELECT sub,email,name,picture FROM users WHERE sub=?1').bind(ses.sub).first();
          return u ? json({ user: u }) : json({ error: 'signed out' }, 401);
        }
        if (req.method === 'POST') return json(await sync(env, ses.sub, await req.json()));
      }
      if (req.method === 'GET' && url.pathname === '/') return out('Waypoint server is running.', 200, 'text/plain');
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: 'server error' }, 500);
    }
  }
};
