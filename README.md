# Mes finances

Vue d'ensemble de mes comptes, dépenses et investissements, à partir d'exports CSV.

- **iPhone** : ouvrir le lien GitHub Pages dans Safari, puis Partager > Sur l'écran d'accueil.
- **PC** : ouvrir le même lien, ou télécharger `mes-finances.html` et l'ouvrir dans Chrome.

`index.html` et `mes-finances.html` sont identiques : modifier les deux ensemble.

Les données restent dans le navigateur de chaque appareil. Ne jamais ajouter de CSV ni de sauvegarde à ce dépôt.

## Connexion automatique ING, BNP, Hello bank! et Trade Republic (ordinateur uniquement)

1. Installer [Node.js](https://nodejs.org) (version LTS).
2. Sur [Enable Banking](https://enablebanking.com/cp/applications), créer une application **Production** avec l'adresse de retour
   `https://arnault05.github.io/mes-finances-/retour-banque.html`, puis l'activer en liant ses propres comptes.
3. Télécharger ce dépôt (Code > Download ZIP) et le décompresser.
4. Windows : double-clic sur `Lancer-Windows.bat`. Mac : `node banque.mjs` dans le dossier.
5. Dans **Import et réglages**, ajouter la clé `.pem`, puis connecter chaque banque.

La clé et l'autorisation restent dans le dossier `.mes-finances` du compte utilisateur. Ne jamais mettre la clé sur GitHub.

## Serveur en ligne

`serveur/worker.js` tourne sur Cloudflare (Worker + Durable Object, stockage en Europe) et lit les banques trois fois par jour. Il refuse tout accès tant que Cloudflare Access n'est pas actif. Il sert la version exacte de `index.html` indiquée dans `VERSION` : après une modification de l'app, mettre à jour le commit et l'empreinte, puis redéployer.
