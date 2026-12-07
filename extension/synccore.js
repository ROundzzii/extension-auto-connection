// Synchronisation chiffrée : chiffrement, fusion et horodatage, sans dépendance au navigateur
// (partagé entre le background, la page Réglages et les tests Node).
// Le serveur ne voit qu'un blob chiffré : toute la fusion se fait ici.

const SYNC_ITERATIONS = 600000;
const TOMBSTONE_TTL = 90 * 86400000; // pierres tombales purgées après 90 jours

// Le serveur n'est pas digne de confiance : on borne le nombre d'itérations qu'il nous impose.
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 5000000;

class SyncError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// En Node, validate.js n'est pas global comme dans l'extension.
const syncValidate = typeof cleanRule === 'function' ? { cleanRule, cleanTombstone } : require('./validate.js');

function b64enc(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}
function b64dec(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(str)) throw new SyncError('format', 'Données de synchronisation illisibles.');
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0));
}

const randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n));
const newSalt = () => b64enc(randomBytes(16));

// PBKDF2-SHA256 → AES-256-GCM. Clé non exportable par défaut : elle peut être gardée sans jamais être lisible.
async function deriveKey(passphrase, saltB64, iterations = SYNC_ITERATIONS, extractable = false) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: b64dec(saltB64), iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt']
  );
}

// Vérifie la forme du blob reçu du serveur, sans le déchiffrer.
function parseEnvelope(env) {
  const ok =
    env && typeof env === 'object' && env.v === 1 &&
    env.kdf && typeof env.kdf.salt === 'string' && Number.isSafeInteger(env.kdf.iterations) &&
    env.kdf.iterations >= MIN_ITERATIONS && env.kdf.iterations <= MAX_ITERATIONS &&
    typeof env.iv === 'string' && typeof env.ct === 'string';
  if (!ok) throw new SyncError('format', 'Le serveur a renvoyé des données dans un format inconnu.');
  if (b64dec(env.kdf.salt).length !== 16 || b64dec(env.iv).length !== 12) throw new SyncError('format', 'Le serveur a renvoyé des données dans un format inconnu.');
  return env;
}

async function encryptPayload(key, kdf, payload) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(payload)));
  return { v: 1, kdf: { salt: kdf.salt, iterations: kdf.iterations }, iv: b64enc(iv), ct: b64enc(ct) };
}

// Renvoie les connexions et pierres tombales assainies (le contenu déchiffré reste une entrée non fiable).
async function decryptEnvelope(key, env) {
  parseEnvelope(env);
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64dec(env.iv) }, key, b64dec(env.ct));
  } catch {
    // GCM ne distingue pas « mauvaise clé » et « données altérées » : les deux sont refusés.
    throw new SyncError('passphrase', 'Phrase secrète incorrecte (ou données altérées sur le serveur).');
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw new SyncError('format', 'Données de synchronisation illisibles.');
  }
  if (!data || data.app !== 'AutoConnexion' || !Array.isArray(data.rules)) throw new SyncError('format', 'Données de synchronisation illisibles.');
  return {
    rules: data.rules.map(syncValidate.cleanRule).filter(Boolean),
    deletedRules: (Array.isArray(data.deletedRules) ? data.deletedRules : []).map(syncValidate.cleanTombstone).filter(Boolean),
  };
}

const makePayload = ({ rules, deletedRules }) => ({ app: 'AutoConnexion', version: 1, exportedAt: new Date().toISOString(), rules, deletedRules });

// JSON à clés triées : deux objets égaux donnent la même chaîne, quel que soit l'ordre des champs.
function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v);
}
const content = (rule) => canon({ ...rule, updatedAt: undefined });
const ruleTime = (rule) => rule.updatedAt || rule.createdAt || 0;

function purgeTombstones(tombs, now = Date.now()) {
  return tombs.filter((t) => now - t.deletedAt < TOMBSTONE_TTL);
}

// Fusion par id : la version la plus récente gagne ; une suppression plus récente que la connexion l'emporte.
function mergeState(local, remote, now = Date.now()) {
  const tombs = new Map();
  for (const t of [...local.deletedRules, ...remote.deletedRules]) {
    if (!tombs.has(t.id) || tombs.get(t.id).deletedAt < t.deletedAt) tombs.set(t.id, t);
  }
  const remoteById = new Map(remote.rules.map((r) => [r.id, r]));
  const pick = (a, b) => {
    if (!b) return a;
    if (ruleTime(a) !== ruleTime(b)) return ruleTime(a) > ruleTime(b) ? a : b;
    // Même horodatage, contenus différents : choix arbitraire mais identique sur tous les appareils.
    return content(a) >= content(b) ? a : b;
  };
  const out = [];
  const seen = new Set();
  for (const r of [...local.rules, ...remote.rules]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const winner = pick(r, remoteById.get(r.id));
    const t = tombs.get(r.id);
    if (t && t.deletedAt >= ruleTime(winner)) continue;
    out.push(winner);
  }
  return { rules: out, deletedRules: purgeTombstones([...tombs.values()], now) };
}

const sameState = (a, b) => canon(a.rules) === canon(b.rules) && canon(a.deletedRules) === canon(b.deletedRules);

// Appelé quand les connexions changent en local : date les modifications et garde la trace des suppressions.
// Les écritures existantes (popup, enregistrement, import…) n'ont ainsi rien à savoir de la synchro.
function stampChanges(oldRules, newRules, deletedRules, now = Date.now()) {
  const before = new Map(oldRules.map((r) => [r.id, r]));
  const tombs = new Map(deletedRules.map((t) => [t.id, t]));
  let changed = false;
  const rules = newRules.map((r) => {
    const old = before.get(r.id);
    let stamp;
    if (!old) {
      // Nouvelle connexion, ou recréation d'une connexion supprimée (import d'une ancienne sauvegarde).
      stamp = !r.updatedAt || tombs.has(r.id);
    } else {
      // Contenu modifié sans date plus récente : c'est une modification locale (une page restée ouverte
      // peut même réécrire une date plus ancienne). La synchro, elle, n'écrit que des versions plus récentes.
      stamp = content(r) !== content(old) && ruleTime(r) <= ruleTime(old);
    }
    if (tombs.delete(r.id)) changed = true;
    if (!stamp) return r;
    changed = true;
    return { ...r, updatedAt: Math.max(now, ruleTime(r) + 1, old ? ruleTime(old) + 1 : 0) };
  });
  const kept = new Set(newRules.map((r) => r.id));
  for (const id of before.keys()) {
    if (!kept.has(id) && !tombs.has(id)) {
      tombs.set(id, { id, deletedAt: now });
      changed = true;
    }
  }
  const purged = purgeTombstones([...tombs.values()], now);
  if (purged.length !== tombs.size) changed = true;
  return { changed, rules, deletedRules: purged };
}

// Adresse du serveur : https obligatoire, http toléré seulement en local (tests).
function checkServerUrl(input) {
  let u;
  try {
    u = new URL(String(input).trim());
  } catch {
    throw new SyncError('url', 'Adresse du serveur invalide.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new SyncError('url', 'L’adresse doit commencer par https:// (http:// seulement pour localhost).');
  if (u.username || u.password || u.search || u.hash) throw new SyncError('url', 'Adresse du serveur invalide (pas d’identifiants, de ? ni de # dans l’adresse).');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

// Motif de permission Chrome correspondant au serveur (le port est ignoré par Chrome).
function serverOriginPattern(base) {
  const u = new URL(base);
  return `${u.protocol}//${u.hostname}/*`;
}

if (typeof module !== 'undefined') {
  module.exports = {
    SYNC_ITERATIONS, TOMBSTONE_TTL, SyncError, b64enc, b64dec, newSalt, deriveKey, parseEnvelope, encryptPayload,
    decryptEnvelope, makePayload, canon, mergeState, sameState, stampChanges, purgeTombstones, checkServerUrl, serverOriginPattern,
  };
}
