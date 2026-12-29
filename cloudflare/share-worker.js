/* Waypoint short share links.
   POST /s      body: the packed trip (text)  ->  {"id":"k3f9x2ab"}
   GET  /s/:id  ->  the packed trip (text)
   Needs a KV namespace bound as SHARES. The ID comes from a hash of the trip,
   so sharing the same snapshot twice gives the same link and uses no extra storage. */
const MAX = 400 * 1024;           // biggest trip we accept (bytes)
const KEEP = 60 * 60 * 24 * 730;  // links last two years
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};
const out = (body, status = 200, type = 'application/json') =>
  new Response(body, { status, headers: { ...CORS, 'Content-Type': type + '; charset=utf-8', 'Cache-Control': status === 200 && type.startsWith('text/plain') ? 'public, max-age=86400' : 'no-store' } });
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

async function idFor(text) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  let id = '';
  for (let i = 0; i < 9; i++) id += B62[h[i] % 62];
  return id;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (req.method === 'POST' && url.pathname === '/s') {
      const text = (await req.text()).trim();
      if (!text || text.length > MAX || !/^[zj][A-Za-z0-9_-]+$/.test(text)) return out('{"error":"bad trip"}', 400);
      const id = await idFor(text);
      if ((await env.SHARES.get(id)) !== text) await env.SHARES.put(id, text, { expirationTtl: KEEP });
      return out(JSON.stringify({ id }));
    }

    const m = url.pathname.match(/^\/s\/([A-Za-z0-9]{4,16})$/);
    if (req.method === 'GET' && m) {
      const text = await env.SHARES.get(m[1]);
      return text ? out(text, 200, 'text/plain') : out('{"error":"not found"}', 404);
    }

    if (req.method === 'GET' && url.pathname === '/') return out('Waypoint share links are running.', 200, 'text/plain');
    return out('{"error":"not found"}', 404);
  }
};
