# Mise en production de MailCraft sur un hébergement cPanel

Étapes pour un hébergement mutualisé qui propose **Setup Node.js App** (CloudLinux et Passenger), avec une base neuve. Remplacez `mail.exemple.com` par votre domaine et `compte` par votre identifiant cPanel. Pour un serveur dont vous êtes administrateur, suivez [MISE_EN_PRODUCTION.md](MISE_EN_PRODUCTION.md).

L'installation avec npm, les migrations à distance et le démarrage ont été simulés avec Node 22 et 26 et MariaDB 12.3, avec un chargeur qui imite Passenger. Rien n'a été testé chez un vrai hébergeur : les noms des menus et les limites peuvent varier.

## 1. Vérifier que l'hébergement convient

Posez ces questions au support avant de commencer :

| Question                                                                          | Réponse nécessaire                                                      |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Quelles versions de Node.js sont proposées ?                                      | 22.12 ou plus récent                                                    |
| Une application Node.js peut-elle rester active en continu ?                      | Oui, ou au moins tant qu'elle reçoit une requête par minute             |
| Une tâche cron peut-elle s'exécuter chaque minute ?                               | Oui, sinon utilisez un service de surveillance externe (étape 8)        |
| L'application peut-elle être limitée à un seul processus ?                        | Oui : deux processus pourraient envoyer un auto-répondeur en double     |
| Les connexions SMTP sortantes vers un service externe sont-elles autorisées ?     | Oui, sur le port 587 ou celui de votre service d'envoi                  |
| Combien d'emails par heure sont autorisés ? Les newsletters sont-elles permises ? | À connaître si vous envoyez par le serveur de messagerie de l'hébergeur |
| Puis-je accéder à MySQL à distance, ou par SSH ?                                  | L'un des deux, pour créer les tables                                    |

**Choisissez plutôt un VPS** si l'hébergeur refuse les processus Node.js durables ou le SMTP sortant.

Deux limites à connaître :

- **Passenger arrête une application qui ne reçoit plus de visites.** Les campagnes planifiées, les auto-répondeurs et même un envoi en cours s'arrêtent avec elle. L'étape 8 est donc obligatoire.
- **Sans plafond, MailCraft envoie aussi vite que possible.** Si le serveur SMTP refuse des messages parce qu'un quota est atteint, ces destinataires sont marqués en échec et ne sont pas relancés. Réglez donc **Emails par heure** dans le profil SMTP (étape 9), sous le quota annoncé. Une campagne plus longue se met en pause et reprend seule : avec 200 emails par heure, 1 000 destinataires demandent un peu plus de quatre heures.

## 2. Préparer cPanel

- [ ] Créez le domaine ou sous-domaine `mail.exemple.com` et activez son certificat HTTPS (**SSL/TLS Status**).
- [ ] Dans **MySQL Databases**, créez une base et un utilisateur dédié avec tous les droits sur cette base. cPanel ajoute un préfixe, par exemple `compte_mailcraft`. Choisissez un mot de passe long, en lettres et chiffres seulement : les autres caractères devraient être encodés dans `DATABASE_URL`.
- [ ] Configurez SPF, DKIM et DMARC pour le domaine d'expédition, selon les indications du service d'envoi.

## 3. Construire l'application sur votre ordinateur

La construction demande trop de ressources pour un mutualisé. Dans le dossier du projet, sur votre ordinateur :

```bash
pnpm install --frozen-lockfile && pnpm build
```

Préparez ensuite l'archive à envoyer :

```bash
rm -rf livraison && mkdir livraison && cp -r dist package.json livraison/
cd livraison
npm pkg delete devDependencies scripts packageManager pnpm
cat > server.cjs <<'FIN'
process.chdir(__dirname);
import("./dist/index.js").catch(error => {
  console.error(error);
  process.exit(1);
});
FIN
tar czf ../mailcraft.tar.gz dist package.json server.cjs
cd .. && rm -rf livraison
```

`server.cjs` est le fichier de démarrage : il permet à Passenger de charger MailCraft, qui est un module ES, et garantit que `.env` et `uploads/` sont lus dans le bon dossier.

## 4. Créer les tables

Les migrations se lancent aussi depuis votre ordinateur, car leur outil n'est pas installé sur le serveur.

**Avec MySQL à distance :** ajoutez votre adresse IP dans **Remote MySQL**, puis :

```bash
DATABASE_URL='mysql://compte_mailcraft:MOT_DE_PASSE@serveur.hebergeur.com:3306/compte_mailcraft' pnpm exec drizzle-kit migrate
```

Retirez ensuite votre adresse IP de **Remote MySQL**.

**Avec SSH :** ouvrez un tunnel dans un premier terminal, puis lancez la même commande avec `127.0.0.1:3307` comme serveur :

```bash
ssh -N -L 3307:127.0.0.1:3306 compte@serveur.hebergeur.com
```

N'utilisez pas `pnpm db:push` en production : cette commande peut aussi générer de nouvelles migrations.

## 5. Envoyer les fichiers

Dans le **Gestionnaire de fichiers**, créez `/home/compte/mailcraft`, **hors de `public_html`**, puis envoyez-y `mailcraft.tar.gz` et extrayez-le. N'envoyez pas de dossier `node_modules`.

Créez au même endroit le fichier `.env`, avec les droits `600` :

```ini
NODE_ENV=production
PORT=0
PUBLIC_URL=https://mail.exemple.com
ADMIN_EMAIL=vous@exemple.com
DATABASE_URL=mysql://compte_mailcraft:MOT_DE_PASSE@localhost:3306/compte_mailcraft
JWT_SECRET=
SMTP_CREDENTIALS_ENCRYPTION_KEY=
SCHEDULER_SECRET=
SMTP_BOUNCE_WEBHOOK_SECRET=
```

`PORT=0` est volontaire. Passenger choisit lui-même le point d'écoute, mais MailCraft cherche d'abord un port libre : sans cette ligne, il refuse de démarrer si d'autres clients du serveur occupent les ports 3000 à 3019.

Pour l'assistant IA, ajoutez `OPENAI_API_KEY`, `OPENAI_BASE_URL` et `OPENAI_MODEL`.

Générez une valeur différente pour chacun des quatre secrets, sans reprendre celles de développement :

```bash
openssl rand -hex 32
```

Conservez une copie de ces secrets hors du serveur :

- changer `JWT_SECRET` déconnecte tout le monde et **casse les liens de désabonnement déjà envoyés** ;
- perdre `SMTP_CREDENTIALS_ENCRYPTION_KEY` oblige à ressaisir les mots de passe SMTP.

## 6. Créer l'application Node.js

Dans **Setup Node.js App**, cliquez sur **Create Application** :

| Champ                    | Valeur             |
| ------------------------ | ------------------ |
| Node.js version          | 22 ou plus récente |
| Application mode         | Production         |
| Application root         | `mailcraft`        |
| Application URL          | `mail.exemple.com` |
| Application startup file | `server.cjs`       |

Cliquez ensuite sur **Run NPM Install**. L'installation peut durer plusieurs minutes et crée environ 25 000 fichiers : vérifiez que votre quota de fichiers le permet.

## 7. Démarrer et créer votre compte aussitôt

**Le premier compte créé devient administrateur**, puis les inscriptions se ferment. Seule l'adresse `ADMIN_EMAIL` est acceptée, mais elle n'est pas vérifiée par email. Le site étant public dès le démarrage :

1. Cliquez sur **Restart**.
2. Ouvrez immédiatement `https://mail.exemple.com` et inscrivez-vous avec l'adresse `ADMIN_EMAIL`.
3. Si le lien « S'inscrire » est déjà absent, quelqu'un d'autre a créé le compte. Arrêtez l'application, supprimez la ligne de la table `users` dans phpMyAdmin, changez `ADMIN_EMAIL` et recommencez.

Pour ajouter un compte plus tard, mettez `ALLOW_SIGNUPS=true` dans `.env`, redémarrez l'application, puis retirez la ligne et redémarrez une fois le compte créé.

## 8. Garder l'application active

Dans **Cron Jobs**, ajoutez une tâche exécutée chaque minute (`* * * * *`) :

```bash
curl -fsS -m 30 -o /dev/null https://mail.exemple.com/api/trpc/auth.signupMode
```

Cette adresse ne modifie rien : elle empêche Passenger d'arrêter MailCraft, ou le relance.

Si l'hébergeur interdit une exécution par minute, faites appeler la même adresse par un service de surveillance externe. Un intervalle de cinq minutes peut être trop long : demandez à l'hébergeur au bout de combien de temps une application inactive est arrêtée.

Si l'application s'arrête pendant un envoi, la campagne reprend environ 15 minutes plus tard, sans réécrire aux destinataires déjà enregistrés comme servis.

## 9. Vérifier

- [ ] `https://mail.exemple.com` s'affiche, y compris après un rechargement sur la page **Campagnes**.
- [ ] Dans une fenêtre privée, le lien « S'inscrire » n'apparaît plus.
- [ ] Le journal de l'application contient `[Scheduler] Started`. S'il contient `NOT started`, `PUBLIC_URL` manque.
- [ ] Le profil SMTP est créé et vérifié dans **Expédition**. Un délai dépassé signale souvent un port SMTP bloqué par l'hébergeur.
- [ ] Le champ **Emails par heure** de ce profil est réglé sous le quota du serveur SMTP, avec une marge si d'autres sites ou boîtes mail utilisent le même quota.
- [ ] Une image de plus de 1 Mo s'envoie dans **Médias**, et un email de test qui la contient s'affiche dans Gmail et Outlook.
- [ ] **Test décisif :** planifiez une campagne une heure plus tard, vers un segment qui ne contient que vos adresses, puis fermez MailCraft. Elle doit partir à l'heure.
- [ ] Le lien de désabonnement de cette campagne fonctionne depuis un téléphone.

Commencez ensuite par une petite audience avant d'écrire à toute la liste.

## 10. Sauvegarder

Chaque jour, hors du serveur : la base et `/home/compte/mailcraft/uploads`. Sans ce dossier, les images des emails déjà envoyés disparaissent. Vérifiez que les sauvegardes de l'hébergeur les incluent et que vous pouvez les télécharger.

## 11. Mettre à jour

1. Vérifiez qu'aucun envoi n'est en cours, puis sauvegardez la base.
2. Sur votre ordinateur, récupérez la nouvelle version et refaites l'étape 3.
3. Dans **Setup Node.js App**, arrêtez l'application et suspendez la tâche cron.
4. Lancez les migrations (étape 4).
5. Extrayez la nouvelle archive dans `/home/compte/mailcraft` en remplaçant les fichiers. **Ne supprimez ni `.env` ni `uploads/`.**
6. Cliquez sur **Run NPM Install**, démarrez l'application, puis réactivez la tâche cron.
