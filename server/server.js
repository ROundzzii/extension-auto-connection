// Serveur de synchronisation AutoConnexion : stocke un blob chiffré par utilisateur.
// Il ne voit jamais le contenu des connexions (chiffré dans l'extension) ni les jetons en clair.
// Node.js ≥ 20, sans dépendance.
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_BODY = 1024 * 1024; // 1 Mo
const USER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const EXT_ORIGIN = /^(chrome-extension|moz-extension):\/\/[A-Za-z0-9-]{1,64}$/;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// tokens.json : { "<sha256 du jeton>": "<userId>" }. Relu à chaque modification : pas besoin de redémarrer
// après add-user.js.
function tokenStore(file) {
  let cache = { mtime: -1, entries: [] };
  return function lookup(token) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    if (st.mtimeMs !== cache.mtime) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const entries = Object.entries(data)
          .filter(([h, u]) => /^[0-9a-f]{64}$/.test(h) && typeof u === 'string' && USER_ID.test(u))
          .map(([h, u]) => [Buffer.from(h, 'hex'), u]);
        cache = { mtime: st.mtimeMs, entries };
      } catch {
        return null; // fichier en cours d'écriture ou invalide : on refuse plutôt que d'ouvrir
      }
    }
    // Comparaison en temps constant avec toutes les empreintes (on ne s'arrête pas à la première).
    const h = Buffer.from(sha256(token), 'hex');
    let user = null;
    for (const [ref, u] of cache.entries) if (crypto.timingSafeEqual(h, ref) && !user) user = u;
    return user;
  };
}

// Fenêtre fixe d'une minute par clé (IP ou utilisateur).
function rateLimiter(limit) {
  let windowStart = Date.now();
  let counts = new Map();
  return function hit(key) {
    const now = Date.now();
    if (now - windowStart >= 60000) {
      windowStart = now;
      counts = new Map();
    }
    const n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    return n <= limit ? 0 : Math.ceil((windowStart + 60000 - now) / 1000);
  };
}

// Écriture atomique : fichier temporaire puis renommage (jamais de blob à moitié écrit).
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

const etagOf = (body) => `"${sha256(body).slice(0, 32)}"`;

// Le serveur ne peut pas vérifier le contenu, seulement que c'est bien une enveloppe chiffrée.
function isEnvelope(o) {
  return (
    o && typeof o === 'object' && !Array.isArray(o) && o.v === 1 &&
    o.kdf && typeof o.kdf.salt === 'string' && Number.isSafeInteger(o.kdf.iterations) &&
    typeof o.iv === 'string' && typeof o.ct === 'string'
  );
}

function createServer(opts = {}) {
  const dataDir = opts.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data');
  const tokensFile = opts.tokensFile || process.env.TOKENS_FILE || path.join(dataDir, 'tokens.json');
  const limit = opts.rateLimit || Number(process.env.RATE_LIMIT) || 60;
  const trustProxy = opts.trustProxy ?? process.env.TRUST_PROXY === '1';
  const keep = opts.history ?? (process.env.HISTORY !== undefined ? Number(process.env.HISTORY) : 10);
  const log = opts.log || ((line) => console.log(line));

  const blobDir = path.join(dataDir, 'blobs');
  fs.mkdirSync(blobDir, { recursive: true, mode: 0o700 });
  const lookup = tokenStore(tokensFile);
  const hit = rateLimiter(limit);
  const locks = new Map(); // une écriture à la fois par utilisateur

  function clientIp(req) {
    // Derrière le reverse proxy, la dernière adresse de X-Forwarded-For est celle qu'il a vue.
    const fwd = trustProxy && req.headers['x-forwarded-for'];
    return fwd ? fwd.split(',').pop().trim() : req.socket.remoteAddress;
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const declared = Number(req.headers['content-length']);
      if (declared > MAX_BODY) return reject(Object.assign(new Error(), { status: 413 }));
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(Object.assign(new Error(), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  // Garde les dernières versions remplacées (toujours chiffrées) : filet de sécurité si un appareil
  // envoie de mauvaises données. Restauration : voir README.
  function saveHistory(user, previous) {
    try {
      const dir = path.join(blobDir, 'history', user);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeAtomic(path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.json`), previous);
      const old = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
      for (const f of old.slice(0, Math.max(0, old.length - keep))) fs.rmSync(path.join(dir, f), { force: true });
    } catch (e) {
      log(`historique non enregistré : ${e.code || e.name}`); // ne bloque jamais l'écriture principale
    }
  }

  async function handle(req, res, ctx) {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, headers = {}) => {
      ctx.status = status;
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', ...headers });
      res.end(text);
    };

    if (url.pathname === '/v1/health') return req.method === 'GET' ? send(200, 'ok') : send(405, 'méthode non autorisée');
    if (url.pathname !== '/v1/blob') return send(404, 'introuvable');
    if (req.method === 'OPTIONS') {
      ctx.status = 204;
      return res.writeHead(204, { 'access-control-max-age': '600' }).end();
    }
    if (!['GET', 'PUT'].includes(req.method)) return send(405, 'méthode non autorisée', { allow: 'GET, PUT' });

    const ipWait = hit('ip:' + clientIp(req));
    if (ipWait) return send(429, 'trop de requêtes', { 'retry-after': String(ipWait) });

    const m = /^Bearer ([\x21-\x7e]{1,200})$/.exec(req.headers.authorization || '');
    const user = m && lookup(m[1]);
    if (!user) return send(401, 'jeton absent ou invalide', { 'www-authenticate': 'Bearer' });
    ctx.user = user;

    const userWait = hit('user:' + user);
    if (userWait) return send(429, 'trop de requêtes', { 'retry-after': String(userWait) });

    const file = path.join(blobDir, user + '.json');
    const current = () => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') return null;
        throw e;
      }
    };

    if (req.method === 'GET') {
      const body = current();
      if (body === null) return send(404, 'aucune donnée');
      return send(200, body, { etag: etagOf(body) });
    }

    // PUT
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(415, 'Content-Type: application/json attendu');
    const ifMatch = req.headers['if-match'];
    const ifNone = req.headers['if-none-match'];
    if (!ifMatch && ifNone !== '*') return send(428, 'If-Match (ou If-None-Match: * pour la première écriture) obligatoire');
    const body = await readBody(req);
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      return send(400, 'JSON invalide');
    }
    if (!isEnvelope(parsed)) return send(400, 'format de blob inconnu');

    // Vérification de l'ETag et écriture sans qu'une autre requête du même utilisateur s'intercale.
    const prev = locks.get(user) || Promise.resolve();
    const run = prev.then(() => {
      const existing = current();
      if (ifMatch ? existing === null || ifMatch !== etagOf(existing) : existing !== null) return send(412, 'les données ont changé entre-temps');
      if (existing !== null && keep > 0) saveHistory(user, existing);
      writeAtomic(file, body);
      return send(200, { ok: true }, { etag: etagOf(body) });
    });
    locks.set(user, run.catch(() => {}));
    await run;
    if (locks.get(user) === run) locks.delete(user);
  }

  return http.createServer((req, res) => {
    const start = Date.now();
    const ctx = { status: 0, user: null };
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    const origin = req.headers.origin;
    if (origin && EXT_ORIGIN.test(origin)) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-methods', 'GET, PUT, OPTIONS');
      res.setHeader('access-control-allow-headers', 'Authorization, Content-Type, If-Match, If-None-Match');
      res.setHeader('access-control-expose-headers', 'ETag');
    }
    // Journal : jamais le jeton ni le contenu du blob, seulement qui, quoi, combien.
    res.on('finish', () => {
      const p = req.url.split('?')[0].slice(0, 100);
      log(`${new Date().toISOString()} ${req.method} ${p} ${ctx.status || res.statusCode} ${Date.now() - start}ms${ctx.user ? ' user=' + ctx.user : ''}`);
    });
    handle(req, res, ctx).catch((e) => {
      if (res.headersSent) return;
      ctx.status = e.status || 500;
      res.writeHead(ctx.status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end(ctx.status === 413 ? 'blob trop gros (1 Mo maximum)' : 'erreur interne');
      if (ctx.status === 500) log(`erreur interne : ${e.code || e.name}`);
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.HOST || '0.0.0.0';
  const server = createServer();
  server.listen(port, host, () => console.log(`AutoConnexion sync : écoute sur ${host}:${port}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
}

module.exports = { createServer, etagOf, sha256 };
