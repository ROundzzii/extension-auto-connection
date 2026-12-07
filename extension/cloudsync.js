// Synchronisation chiffrée avec le serveur de l'utilisateur (chargé par le background).
// Sans configuration, aucune requête réseau n'est faite.

const SYNC_ALARM = 'autoconnexion-sync';
const SYNC_DELAY = 5000; // regroupe les modifications rapprochées
const SYNC_TRIES = 3;

// ---------- Échanges avec le serveur ----------

async function syncFetch(cfg, init = {}) {
  let res;
  try {
    res = await fetch(cfg.url + '/v1/blob', {
      ...init,
      cache: 'no-store',
      credentials: 'omit',
      headers: { authorization: 'Bearer ' + cfg.token, ...init.headers },
    });
  } catch {
    throw new SyncError('network', 'Serveur injoignable.');
  }
  if (res.status === 401) throw new SyncError('auth', 'Jeton d’accès refusé par le serveur.');
  if (res.status === 429) throw new SyncError('rate', 'Trop de requêtes : le serveur demande de patienter.');
  return res;
}

async function getRemote(cfg) {
  const res = await syncFetch(cfg);
  if (res.status === 404) return null;
  if (!res.ok) throw new SyncError('server', `Erreur du serveur (${res.status}).`);
  let env;
  try {
    env = parseEnvelope(await res.json());
  } catch {
    throw new SyncError('format', 'Le serveur a renvoyé des données dans un format inconnu.');
  }
  return { env, etag: res.headers.get('etag') };
}

// ---------- Synchronisation ----------
// GET → déchiffrer → fusionner avec le local → chiffrer → PUT conditionnel (If-Match).
// Si un autre appareil a écrit entre-temps (412), on recommence.

async function syncOnce() {
  const { syncConfig: cfg } = await chrome.storage.local.get('syncConfig');
  if (!cfg?.url || !cfg.token) return { skipped: true };
  const key = await loadSyncKey();
  if (!key) throw new SyncError('passphrase', 'Phrase secrète à ressaisir dans les Réglages.');

  for (let attempt = 1; attempt <= SYNC_TRIES; attempt++) {
    const remote = await getRemote(cfg);
    if (remote && remote.env.kdf.salt !== cfg.kdf.salt) {
      // Le blob a été recréé avec une autre phrase secrète sur un autre appareil.
      throw new SyncError('passphrase', 'La phrase secrète a changé sur un autre appareil : désactive puis réactive la synchronisation.');
    }
    const remoteState = remote ? await decryptEnvelope(key, remote.env) : { rules: [], deletedRules: [] };

    const { rules = [], deletedRules = [] } = await chrome.storage.local.get(['rules', 'deletedRules']);
    const local = { rules, deletedRules };
    const merged = mergeState(local, remoteState);

    if (!sameState(merged, local)) {
      // Une modification locale a pu arriver pendant l'échange réseau : on ne l'écrase pas, on recommence.
      const now = await chrome.storage.local.get(['rules', 'deletedRules']);
      if (!sameState({ rules: now.rules || [], deletedRules: now.deletedRules || [] }, local)) continue;
      await chrome.storage.local.set({ rules: merged.rules, deletedRules: merged.deletedRules });
    }

    if (remote && sameState(merged, remoteState)) return { ok: true };
    const env = await encryptPayload(key, cfg.kdf, makePayload(merged));
    const cond = remote?.etag ? { 'if-match': remote.etag } : { 'if-none-match': '*' };
    const res = await syncFetch(cfg, { method: 'PUT', headers: { 'content-type': 'application/json', ...cond }, body: JSON.stringify(env) });
    if (res.status === 412) continue;
    if (res.status === 413) throw new SyncError('size', 'Trop de connexions pour le serveur (limite de taille atteinte).');
    if (!res.ok) throw new SyncError('server', `Erreur du serveur (${res.status}).`);
    return { ok: true };
  }
  throw new SyncError('conflict', 'Conflit persistant avec un autre appareil : nouvel essai plus tard.');
}

// Une seule synchro à la fois ; une demande pendant une synchro en relance une juste après.
let syncRunning = null;
let syncAgain = false;
function runSync() {
  if (syncRunning) {
    syncAgain = true;
    return syncRunning;
  }
  syncRunning = (async () => {
    let result;
    do {
      syncAgain = false;
      try {
        result = await syncOnce();
        if (!result.skipped) await chrome.storage.local.set({ syncState: { lastSync: Date.now(), error: null } });
      } catch (e) {
        const error = e instanceof SyncError ? e.message : 'Erreur inattendue pendant la synchronisation.';
        const { syncState = {} } = await chrome.storage.local.get('syncState');
        await chrome.storage.local.set({ syncState: { ...syncState, error, errorAt: Date.now() } });
        result = { error };
      }
    } while (syncAgain);
    return result;
  })().finally(() => (syncRunning = null));
  return syncRunning;
}

let syncTimer = null;
function scheduleSync() {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(runSync, SYNC_DELAY);
}

async function syncConfigured() {
  const { syncConfig } = await chrome.storage.local.get('syncConfig');
  return !!syncConfig?.url;
}

// Toute modification locale des connexions est datée, et les suppressions gardées en pierre tombale.
async function onRulesChanged(change) {
  const { rules = [], deletedRules = [] } = await chrome.storage.local.get(['rules', 'deletedRules']);
  const newValue = change.newValue || [];
  const stamped = stampChanges(change.oldValue || [], newValue, deletedRules);
  if (stamped.changed) {
    // Un autre changement a pu suivre celui-ci : on ne date que les connexions restées identiques
    // (les autres seront traitées par leur propre événement).
    const seen = new Map(newValue.map((r) => [r.id, canon(r)]));
    const byId = new Map(stamped.rules.map((r) => [r.id, r]));
    const current = new Set(rules.map((r) => r.id));
    await chrome.storage.local.set({
      rules: rules.map((r) => (seen.get(r.id) === canon(r) ? byId.get(r.id) : r)),
      deletedRules: stamped.deletedRules.filter((t) => !current.has(t.id)),
    });
  }
  if (await syncConfigured()) scheduleSync();
}

async function setupSyncAlarm() {
  if (await syncConfigured()) {
    if (!(await chrome.alarms.get(SYNC_ALARM))) chrome.alarms.create(SYNC_ALARM, { periodInMinutes: 15 });
  } else {
    await chrome.alarms.clear(SYNC_ALARM);
  }
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === SYNC_ALARM) runSync();
});

// Au réveil du service worker (démarrage, alarme, message…) : une synchro, au plus une par minute.
(async () => {
  await setupSyncAlarm();
  const { syncState } = await chrome.storage.local.get('syncState');
  if ((await syncConfigured()) && !(Date.now() - (syncState?.lastSync || 0) < 60000)) runSync();
})();
