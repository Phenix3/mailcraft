# Mise en production de MailCraft

Étapes pour un serveur Linux (Ubuntu ou Debian) avec systemd, Caddy et MySQL ou MariaDB. Remplacez `mail.exemple.com` par votre domaine.

Pour un hébergement mutualisé avec cPanel, suivez [MISE_EN_PRODUCTION_CPANEL.md](MISE_EN_PRODUCTION_CPANEL.md).

L'installation, le build, les migrations et le démarrage ont été simulés avec Node 26 et MariaDB 12.3. La configuration Caddy et le service systemd n'ont pas été testés en exécution : validez-les sur le serveur.

## 1. Avant de commencer

- [ ] Le domaine pointe vers le serveur.
- [ ] Node 22.12 ou plus récent, pnpm 10, Caddy et MySQL/MariaDB sont installés.
- [ ] Seuls les ports 22, 80 et 443 sont ouverts. MailCraft écoute sur toutes les interfaces : le port 3000 doit rester fermé par le pare-feu.
- [ ] SPF, DKIM et DMARC sont configurés pour le domaine d'expédition.
- [ ] Une base `mailcraft` et un utilisateur dédié existent.

**Si une base MailCraft existe déjà en production**, sauvegardez-la et ne lancez pas les migrations avant d'avoir comparé son schéma : l'historique des migrations a été recréé en novembre 2026.

## 2. Installer

```bash
sudo useradd --system --create-home --home-dir /srv/mailcraft --shell /usr/sbin/nologin mailcraft
sudo -u mailcraft git clone https://github.com/Phenix3/mailcraft.git /srv/mailcraft/app
cd /srv/mailcraft/app
sudo -u mailcraft pnpm install --frozen-lockfile
```

Gardez l'installation complète si vous construisez sur le serveur : le build et les migrations utilisent des dépendances de développement. `--prod` suffit seulement là où vous copiez un dossier `dist/` déjà construit.

## 3. Créer le fichier `.env`

Dans `/srv/mailcraft/app/.env`, propriété de `mailcraft`, avec les droits `600` :

```ini
NODE_ENV=production
PORT=3000
PUBLIC_URL=https://mail.exemple.com
ADMIN_EMAIL=vous@exemple.com
DATABASE_URL=mysql://mailcraft:MOT_DE_PASSE@127.0.0.1:3306/mailcraft
JWT_SECRET=
SMTP_CREDENTIALS_ENCRYPTION_KEY=
SCHEDULER_SECRET=
SMTP_BOUNCE_WEBHOOK_SECRET=
# Facultatif : assistant IA
OPENAI_API_KEY=
OPENAI_BASE_URL=
OPENAI_MODEL=
```

Supprimez les lignes `OPENAI_*` inutilisées. Générez une valeur différente pour chacun des quatre secrets, sans reprendre celles de développement :

```bash
openssl rand -hex 32
```

Conservez une copie de ces secrets hors du serveur :

- changer `JWT_SECRET` déconnecte tout le monde et **casse les liens de désabonnement déjà envoyés** ;
- perdre `SMTP_CREDENTIALS_ENCRYPTION_KEY` oblige à ressaisir les mots de passe SMTP.

## 4. Préparer la base et construire

```bash
sudo -u mailcraft pnpm exec drizzle-kit migrate
sudo -u mailcraft pnpm build
```

N'utilisez pas `pnpm db:push` en production : cette commande peut aussi générer de nouvelles migrations.

Si la base contient déjà des campagnes, cherchez celles qui partiraient dès le démarrage :

```sql
SELECT id, title, status, FROM_UNIXTIME(scheduledFor / 1000) AS prevue
FROM campaigns
WHERE status = 'sending'
   OR (status = 'scheduled' AND scheduledFor <= UNIX_TIMESTAMP() * 1000);
```

Tant que le serveur est arrêté, remettez en brouillon celles qui ne doivent pas partir.

## 5. Créer le service

`/etc/systemd/system/mailcraft.service` :

```ini
[Unit]
Description=MailCraft
After=network-online.target
Wants=network-online.target

[Service]
User=mailcraft
WorkingDirectory=/srv/mailcraft/app
Environment=NODE_ENV=production
ExecStart=/usr/bin/env node dist/index.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now mailcraft
sudo journalctl -u mailcraft -n 30
```

Le journal doit afficher `[Scheduler] Started`. S'il affiche `NOT started`, `PUBLIC_URL` manque. S'il affiche `Port 3000 is busy`, libérez ce port : MailCraft en a choisi un autre, que Caddy ne connaît pas.

Ne lancez qu'une seule instance : deux serveurs pourraient envoyer un auto-répondeur en double.

## 6. Créer votre compte avant d'ouvrir le site

**Le premier compte créé devient administrateur**, puis les inscriptions se ferment. Seule l'adresse `ADMIN_EMAIL` est acceptée pour ce premier compte, mais elle n'est pas vérifiée par email : créez le vôtre par un tunnel, avant de configurer Caddy :

```bash
ssh -L 3000:127.0.0.1:3000 utilisateur@serveur
```

Ouvrez ensuite `http://localhost:3000` et inscrivez-vous. Pour ajouter un compte plus tard, mettez `ALLOW_SIGNUPS=true` dans `.env`, redémarrez le service, puis retirez la ligne et redémarrez une fois le compte créé.

## 7. Ouvrir le site en HTTPS

`/etc/caddy/Caddyfile` :

```caddyfile
mail.exemple.com {
	reverse_proxy 127.0.0.1:3000
}
```

```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Avec Nginx, ajoutez `client_max_body_size 10m;` (sinon les images de plus de 1 Mo sont refusées) et transmettez `Host`, `X-Forwarded-Proto` et `X-Forwarded-For`.

## 8. Vérifier

- [ ] `https://mail.exemple.com` s'affiche et la connexion fonctionne.
- [ ] Dans une fenêtre privée, le lien « S'inscrire » n'apparaît plus.
- [ ] Le profil SMTP est créé et vérifié dans **Expédition**, avec un plafond **Emails par heure** si le fournisseur impose un quota.
- [ ] Un email de test avec une image s'affiche dans Gmail et Outlook.
- [ ] Une campagne planifiée, ciblant un segment qui ne contient que vos adresses, part à l'heure.
- [ ] Le lien de désabonnement de cette campagne fonctionne depuis un téléphone.

Commencez ensuite par une petite audience avant d'écrire à toute la liste.

## 9. Sauvegarder

Chaque jour, hors du serveur : la base (`mysqldump`) et `/srv/mailcraft/app/uploads`. Sans ce dossier, les images des emails déjà envoyés disparaissent.

## 10. Mettre à jour

Sauvegardez la base, puis :

```bash
cd /srv/mailcraft/app
sudo -u mailcraft git pull --ff-only
sudo -u mailcraft pnpm install --frozen-lockfile
sudo -u mailcraft pnpm build
sudo systemctl stop mailcraft
sudo -u mailcraft pnpm exec drizzle-kit migrate
sudo systemctl start mailcraft
```

Évitez de mettre à jour pendant un envoi : la campagne reprendrait après 15 minutes. N'utilisez jamais `git clean` dans ce dossier, il effacerait `uploads/`.
