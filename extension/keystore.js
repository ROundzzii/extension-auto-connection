// Garde la clé de synchronisation (partagé entre le background et la page Réglages).
// La clé dérivée est gardée dans IndexedDB sous forme non exportable : la phrase secrète n'est jamais
// enregistrée, et la clé ne peut pas être relue, seulement utilisée. Si le navigateur refuse de stocker
// une clé (CryptoKey), elle est exportée dans storage.local : moins bien protégée, mais pas la phrase.

function keyDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('autoconnexion', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function keyOp(mode, fn) {
  const db = await keyDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('keys', mode);
      const req = fn(tx.objectStore('keys'));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// Dérive et enregistre la clé ; renvoie la clé utilisable tout de suite.
async function saveSyncKey(passphrase, kdf) {
  const key = await deriveKey(passphrase, kdf.salt, kdf.iterations);
  try {
    await keyOp('readwrite', (s) => s.put(key, 'sync'));
    await chrome.storage.local.remove('syncKeyRaw');
  } catch {
    const raw = await crypto.subtle.exportKey('raw', await deriveKey(passphrase, kdf.salt, kdf.iterations, true));
    await chrome.storage.local.set({ syncKeyRaw: b64enc(raw) });
  }
  return key;
}
async function loadSyncKey() {
  const key = await keyOp('readonly', (s) => s.get('sync')).catch(() => null);
  if (key) return key;
  const { syncKeyRaw } = await chrome.storage.local.get('syncKeyRaw');
  return syncKeyRaw ? crypto.subtle.importKey('raw', b64dec(syncKeyRaw), 'AES-GCM', false, ['encrypt', 'decrypt']) : null;
}
async function forgetSyncKey() {
  await keyOp('readwrite', (s) => s.delete('sync')).catch(() => {});
  await chrome.storage.local.remove('syncKeyRaw');
}
