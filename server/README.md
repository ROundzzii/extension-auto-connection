# Serveur de synchronisation AutoConnexion

Petit serveur qui garde, pour chaque utilisateur, **un seul blob chiffré** contenant ses connexions.
Le chiffrement se fait dans l'extension (AES-256-GCM, clé dérivée de la phrase secrète par
PBKDF2-SHA256, 600 000 itérations) : le serveur ne voit ni les connexions, ni la phrase secrète, ni
même les noms des sites. Il ne garde que l'empreinte SHA-256 des jetons d'accès.

Node.js ≥ 20, **aucune dépendance** (`server.js` + `add-user.js`).

## Installation (Docker)

```bash
cd server
mkdir -p data && sudo chown 1000:1000 data   # le conteneur tourne en utilisateur « node » (uid 1000)
docker compose up -d --build
docker compose exec autoconnexion-sync wget -qO- http://127.0.0.1:8080/v1/health   # → ok
```

Le conteneur ne publie **aucun port** : place-le sur le réseau de ton reverse proxy (bloc `networks`
du `docker-compose.yml`) et route un sous-domaine dédié vers `autoconnexion-sync:8080`, en HTTPS.
Exemple Traefik (fichier dynamique) :

```yaml
http:
  routers:
    autoconnexion-sync:
      rule: Host(`sync.mon-domaine.fr`)
      entryPoints: [websecure]
      tls: {}
      service: autoconnexion-sync
  services:
    autoconnexion-sync:
      loadBalancer:
        servers:
          - url: http://autoconnexion-sync:8080
```

Sans Docker : `DATA_DIR=/chemin/donnees PORT=8080 node server.js`.

## Créer un utilisateur

```bash
docker compose exec autoconnexion-sync node add-user.js nathan
```

Le jeton est affiché **une seule fois** : colle-le dans l'extension (Réglages → Synchronisation).
Relancer la commande pour le même utilisateur crée un jeton de plus (par exemple un par appareil) :
ils donnent tous accès au même blob. Pas besoin de redémarrer, `tokens.json` est relu à chaque
modification.

**Révoquer un jeton** : supprimer sa ligne dans `data/tokens.json`. L'empreinte ne permet pas de
savoir quel jeton c'est : pour tout révoquer d'un utilisateur, supprimer toutes ses lignes et lui
recréer un jeton.

## Configuration

| Variable | Défaut | Rôle |
|---|---|---|
| `DATA_DIR` | `./data` | Dossier des données (`tokens.json` + `blobs/<utilisateur>.json`) |
| `TOKENS_FILE` | `$DATA_DIR/tokens.json` | Empreintes des jetons : `{ "<sha256>": "<utilisateur>" }` |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | Écoute |
| `RATE_LIMIT` | `60` | Requêtes par minute, par IP **et** par utilisateur |
| `HISTORY` | `10` | Nombre de versions précédentes gardées par utilisateur (`0` : aucune) |
| `TRUST_PROXY` | non | `1` : l'IP du client est lue dans `X-Forwarded-For` (à n'activer que derrière un proxy) |

## API

| Méthode | Route | Effet |
|---|---|---|
| `GET` | `/v1/blob` | Blob chiffré + en-tête `ETag`. `404` s'il n'existe pas encore. |
| `PUT` | `/v1/blob` | Remplace le blob. Exige `If-Match: <etag>` (ou `If-None-Match: *` pour la première écriture), sinon `428`. `412` si le blob a changé entre-temps. Renvoie le nouvel `ETag`. |
| `GET` | `/v1/health` | `200 ok`, sans authentification. |

Authentification : `Authorization: Bearer <jeton>` (`401` sinon). Corps limité à 1 Mo (`413`),
`Content-Type: application/json` obligatoire (`415`), dépassement de débit → `429` avec `Retry-After`.
CORS : seules les origines `chrome-extension://…` et `moz-extension://…` sont autorisées.

Le journal contient une ligne par requête (méthode, route, code, durée, utilisateur), **jamais** le jeton
ni le contenu des blobs.

## Historique et restauration

À chaque écriture, la version remplacée est gardée dans `data/blobs/history/<utilisateur>/` (les 10
dernières par défaut, toujours chiffrées). Si un appareil a envoyé de mauvaises données (suppression de
masse par erreur…), on revient à une version précédente :

```bash
docker compose stop autoconnexion-sync
ls data/blobs/history/nathan/                      # noms = date de remplacement
cp data/blobs/history/nathan/<version>.json data/blobs/nathan.json
docker compose start autoconnexion-sync
```

Les connexions restaurées sont plus anciennes que les suppressions déjà présentes sur les appareils :
ceux-ci les supprimeraient à nouveau. Après une restauration, importer plutôt l'export JSON d'une version
saine, ou utiliser « Les restaurer » dans les Réglages de l'extension (connexions retirées par la synchro
pendant les 7 derniers jours).

## Sauvegarde

Tout l'état est dans `data/` : le copier suffit (les écritures sont atomiques, une copie à chaud est
cohérente fichier par fichier).

```bash
tar czf autoconnexion-sync-$(date +%F).tar.gz -C server data
```

Les blobs restent illisibles sans les phrases secrètes : une sauvegarde volée ne révèle rien des
connexions, mais `tokens.json` doit rester privé (droits `600`) car il désigne les utilisateurs.

## Tests

`npm run test:server` depuis la racine du dépôt (inclus dans `npm test` et la CI).
