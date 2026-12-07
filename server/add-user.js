// Crée un jeton d'accès pour un utilisateur : affiché une seule fois, seule son empreinte est gardée.
// Usage : node add-user.js <identifiant>   (plusieurs jetons par utilisateur possibles, un par appareil)
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const userId = process.argv[2];
if (!userId || !/^[A-Za-z0-9_-]{1,64}$/.test(userId)) {
  console.error('Usage : node add-user.js <identifiant>   (lettres, chiffres, - et _, 64 caractères max)');
  process.exit(1);
}

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const file = process.env.TOKENS_FILE || path.join(dataDir, 'tokens.json');
fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

let tokens = {};
try {
  tokens = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  if (e.code !== 'ENOENT') {
    console.error(`${file} est illisible : corrige-le avant d'ajouter un utilisateur.`);
    process.exit(1);
  }
}

const token = crypto.randomBytes(32).toString('base64url');
tokens[crypto.createHash('sha256').update(token).digest('hex')] = userId;

const tmp = `${file}.${process.pid}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, file);

console.log(`Jeton pour « ${userId} » (affiché une seule fois, à coller dans les Réglages de l'extension) :\n\n${token}\n`);
