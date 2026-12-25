#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
#  Sodales — Script d'installation
#  Usage : sudo ./install.sh
#
#  Peut être relancé sans risque : les réponses et les secrets déjà
#  enregistrés dans .env sont conservés.
#
#  Sans question (automatisation), passer les réponses en variables :
#    WEB_CHOICE=1|2|3  DB_CHOICE=1|2  DOMAIN=…  CERTBOT_EMAIL=…
#    DATABASE_URL=…    WEB_PORT=…     RPG_PORT=…
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'
info()    { echo -e "${CYAN}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERREUR]${NC} $*"; exit 1; }
title()   { echo -e "\n${BOLD}${CYAN}$*${NC}"; }

# ── 0. Vérifications ──────────────────────────────────────────
[[ $EUID -ne 0 ]] && error "Ce script doit être exécuté en root ou avec sudo."
command -v docker &>/dev/null || error "Docker n'est pas installé. https://docs.docker.com/engine/install/"
docker compose version &>/dev/null || error "Le plugin 'docker compose' est requis (Docker >= 20.10)."

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

echo ""
echo -e "${CYAN}╔════════════════════════════════════════════╗${NC}"
echo -e "${CYAN}║           Sodales — Installation           ║${NC}"
echo -e "${CYAN}╚════════════════════════════════════════════╝${NC}"

# ── 1. .env ───────────────────────────────────────────────────
# Les réponses données en variables d'environnement priment sur .env.
declare -A DONNE=()
for k in DOMAIN CERTBOT_EMAIL DATABASE_URL WEB_PORT RPG_PORT; do
  [[ -n "${!k:-}" ]] && DONNE[$k]="${!k}"
done
[[ ! -f .env ]] && cp .env.example .env && info "Fichier .env créé."
chmod 600 .env   # contient les secrets
set -a; source .env; set +a
for k in "${!DONNE[@]}"; do printf -v "$k" '%s' "${DONNE[$k]}"; done

# Écrit CLE='valeur' (entre apostrophes : une URL peut contenir & ou $).
set_env() {
  [[ "$2" == *"'"* ]] && error "$1 ne peut pas contenir d'apostrophe."
  local tmp; tmp="$(mktemp)"
  grep -v "^$1=" .env > "$tmp" || true
  printf "%s='%s'\n" "$1" "$2" >> "$tmp"
  cat "$tmp" > .env; rm -f "$tmp"
}

# ── 2. Choisir le serveur web ─────────────────────────────────
PROFILS="${COMPOSE_PROFILES:-}"
[[ -n "$PROFILS" ]] && info "Installation existante : COMPOSE_PROFILES=${PROFILS}"
if [[ -z "${WEB_CHOICE:-}" && -n "$PROFILS" ]]; then
  case ",$PROFILS," in *,nginx,*) WEB_CHOICE=1 ;; *,http,*) WEB_CHOICE=3 ;; *) WEB_CHOICE=2 ;; esac
fi
if [[ -z "${WEB_CHOICE:-}" ]]; then
  title "── Serveur web ──────────────────────────────────────────"
  echo "  1) Nginx intégré (Docker) + certificat HTTPS automatique"
  echo "     → Serveur vierge avec un nom de domaine (ports 80 et 443 libres)"
  echo "  2) Nginx ou Apache déjà installé sur ce serveur"
  echo "     → Le script affichera la config à ajouter"
  echo "  3) HTTP simple, sans domaine"
  echo "     → Réseau local ou essai (http://adresse:port)"
  echo ""
  read -rp "Votre choix [1/2/3] : " WEB_CHOICE
fi
[[ "$WEB_CHOICE" =~ ^[123]$ ]] || error "Choix du serveur web invalide : '${WEB_CHOICE}' (1, 2 ou 3)."

# ── 3. Choisir la base de données ─────────────────────────────
if [[ -z "${DB_CHOICE:-}" && -n "$PROFILS" ]]; then
  case ",$PROFILS," in *,db,*) DB_CHOICE=1 ;; *) DB_CHOICE=2 ;; esac
fi
if [[ -z "${DB_CHOICE:-}" ]]; then
  title "── Base de données ───────────────────────────────────────"
  echo "  1) PostgreSQL intégré (Docker)"
  echo "     → Recommandé, aucune configuration requise"
  echo "  2) PostgreSQL déjà installé sur ce serveur ou distant"
  echo "     → Vous fournirez l'URL de connexion"
  echo ""
  read -rp "Votre choix [1/2] : " DB_CHOICE
fi
[[ "$DB_CHOICE" =~ ^[12]$ ]] || error "Choix de la base invalide : '${DB_CHOICE}' (1 ou 2)."

COMPOSE_PROFILES=""
[[ $DB_CHOICE == 1 ]] && COMPOSE_PROFILES="db"
[[ $WEB_CHOICE == 1 ]] && COMPOSE_PROFILES+="${COMPOSE_PROFILES:+,}nginx"
[[ $WEB_CHOICE == 3 ]] && COMPOSE_PROFILES+="${COMPOSE_PROFILES:+,}http"
export COMPOSE_PROFILES
set_env COMPOSE_PROFILES "$COMPOSE_PROFILES"

# ── 4. Paramètres selon les choix ─────────────────────────────
secret() { openssl rand -hex "$1" 2>/dev/null || head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

if [[ $WEB_CHOICE == 1 ]]; then
  if [[ -z "${DOMAIN:-}" || "$DOMAIN" == "sodales.example.com" ]]; then
    read -rp "Domaine de l'application (ex: sodales.example.com) : " DOMAIN
  fi
  [[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || error "Domaine invalide : '${DOMAIN}'"
  if [[ -z "${CERTBOT_EMAIL:-}" || "$CERTBOT_EMAIL" == "admin@example.com" ]]; then
    read -rp "Email pour Let's Encrypt (alertes d'expiration) : " CERTBOT_EMAIL
  fi
  [[ "$CERTBOT_EMAIL" == *@*.* ]] || error "Email invalide : '${CERTBOT_EMAIL}'"
  set_env DOMAIN "$DOMAIN"; set_env CERTBOT_EMAIL "$CERTBOT_EMAIL"
fi
# Ancienne valeur d'exemple, enregistrée par les versions précédentes
[[ "${ALLOWED_ORIGIN:-}" == "https://sodales.example.com" ]] && set_env ALLOWED_ORIGIN ""

RPG_PORT="${RPG_PORT:-8007}"; WEB_PORT="${WEB_PORT:-8080}"
set_env RPG_PORT "$RPG_PORT"; set_env RPG_BIND "${RPG_BIND:-127.0.0.1}"; set_env WEB_PORT "$WEB_PORT"

if [[ $DB_CHOICE == 1 ]]; then
  if [[ -z "${RPG_DB_PASSWORD:-}" ]]; then
    RPG_DB_PASSWORD="$(secret 32)"; set_env RPG_DB_PASSWORD "$RPG_DB_PASSWORD"
    success "Mot de passe PostgreSQL généré."
  fi
  DATABASE_URL="postgresql://rpg:${RPG_DB_PASSWORD}@rpg-db:5432/rpg"
else
  if [[ -z "${DATABASE_URL:-}" ]]; then
    echo ""
    echo "Format : postgresql://USER:PASSWORD@HOST:PORT/DATABASE"
    read -rp "DATABASE_URL : " DATABASE_URL
    [[ -z "$DATABASE_URL" ]] && error "DATABASE_URL est obligatoire."
  fi
  if [[ "$DATABASE_URL" =~ @(localhost|127\.0\.0\.1)([:/]) ]]; then
    DATABASE_URL="${DATABASE_URL/@${BASH_REMATCH[1]}/@host.docker.internal}"
    warn "Depuis un conteneur, « ${BASH_REMATCH[1]} » désigne le conteneur lui-même : remplacé par host.docker.internal."
    warn "PostgreSQL doit accepter les connexions du réseau Docker (listen_addresses, pg_hba.conf)."
  fi
fi
set_env DATABASE_URL "$DATABASE_URL"

[[ -z "${JWT_SECRET:-}" ]] && set_env JWT_SECRET "$(secret 32)" && success "Clé JWT générée."
[[ -z "${SETUP_CODE:-}" ]] && set_env SETUP_CODE "$(secret 6 | tr 'a-f' 'A-F')"

set -a; source .env; set +a

# ── 5. Récapitulatif ──────────────────────────────────────────
title "── Récapitulatif ────────────────────────────────────────"
case $WEB_CHOICE in
  1) echo "  Serveur web     : nginx intégré, https://${DOMAIN}" ;;
  2) echo "  Serveur web     : proxy existant (nginx/apache)" ;;
  3) echo "  Serveur web     : HTTP simple, port ${WEB_PORT}" ;;
esac
echo "  Base de données : $([[ $DB_CHOICE == 1 ]] && echo 'PostgreSQL intégré (Docker)' || echo 'PostgreSQL externe')"
echo "  Backend         : ${RPG_BIND}:${RPG_PORT}"
echo ""

# ── 6. Médias et dossiers ─────────────────────────────────────
mkdir -p certbot/www certbot/conf frontend/uploads frontend/img frontend/maps frontend/music nginx
info "Récupération des médias (portraits, cartes, musique)..."
bash ./fetch-assets.sh && success "Médias installés." \
  || warn "Médias non installés — relancez ./fetch-assets.sh puis ./install.sh plus tard."

# Cartes par défaut (livrées avec les médias) proposées dans l'application
COPIED=0
for f in frontend/maps/*.jpg frontend/maps/*.png; do
  [[ -f "$f" ]] || continue
  DEST="frontend/uploads/$(basename "$f")"
  [[ -f "$DEST" ]] || { cp "$f" "$DEST"; COPIED=$((COPIED+1)); }
done
[[ $COPIED -gt 0 ]] && success "${COPIED} carte(s) par défaut copiées dans uploads/."
# Le backend tourne en utilisateur « node » (uid 1000) : il doit pouvoir y écrire.
chown -R 1000:1000 frontend/uploads
chmod 755 frontend/uploads

# ── 6bis. Mises à jour depuis l'administration ────────────────
bash deploy/installer-maj.sh || warn "Mises à jour par l'interface non activées (sudo ./update.sh reste disponible)."

# ── 7. Backend (et base) ──────────────────────────────────────
info "Build et démarrage de l'application..."
SERVICES="rpg"; [[ $DB_CHOICE == 1 ]] && SERVICES="rpg-db rpg"
docker compose up -d --build $SERVICES

info "Attente de la base et du backend..."
MAX=60; i=0
until docker compose exec -T rpg wget -qO- "http://localhost:${RPG_PORT}/rpg/api/health" &>/dev/null; do
  sleep 2; i=$((i+1))
  if [[ $i -ge $MAX ]]; then
    docker compose logs --tail 15 rpg
    error "Le backend ne répond pas (base injoignable ?). Détails : docker compose logs rpg"
  fi
done
success "Backend opérationnel, base initialisée."

# ── 8. Serveur web intégré ────────────────────────────────────
if [[ $WEB_CHOICE == 1 ]]; then
  if ! compgen -G "certbot/conf/live/${DOMAIN}/fullchain.pem" >/dev/null; then
    info "Démarrage de nginx en HTTP pour la validation Let's Encrypt..."
    ./nginx/generer.sh default.conf.http-only "$DOMAIN" "$RPG_PORT"
    docker compose up -d nginx
    docker compose exec -T nginx nginx -s reload 2>/dev/null || true
    sleep 3
    info "Obtention du certificat..."
    docker compose run --rm -T certbot certonly \
      --webroot --webroot-path=/var/www/certbot --non-interactive \
      --email "${CERTBOT_EMAIL}" --agree-tos --no-eff-email -d "${DOMAIN}" \
      || error "Échec du certificat. Vérifiez que ${DOMAIN} pointe vers ce serveur et que le port 80 est accessible, puis relancez ./install.sh."
    success "Certificat obtenu."
  fi
  info "Activation du HTTPS..."
  ./nginx/generer.sh default.conf.template "$DOMAIN" "$RPG_PORT"
  docker compose up -d nginx
  sleep 2
  docker compose exec -T nginx nginx -t || error "Configuration nginx invalide."
  docker compose exec -T nginx nginx -s reload
  success "HTTPS actif."

  # Réécrit à chaque passage : les versions précédentes visaient un service inexistant.
  cat > /etc/cron.d/sodales-certbot << EOF
# Renouvellement Let's Encrypt — Sodales
0 3,15 * * * root bash ${SCRIPT_DIR}/scripts/renouveler-certificats.sh >> /var/log/certbot-renew.log 2>&1
EOF
  chmod 644 /etc/cron.d/sodales-certbot
  success "Renouvellement automatique configuré (journal : /var/log/certbot-renew.log)."
elif [[ $WEB_CHOICE == 3 ]]; then
  docker compose up -d web
  success "Serveur HTTP démarré."
else
  echo ""
  echo -e "  ${BOLD}Configurez votre proxy${NC} à partir d'un exemple complet, à adapter"
  echo "  (domaine, port ${RPG_PORT}, dossier du site) :"
  echo -e "    nginx  : ${CYAN}nginx/sodales.conf.example${NC}"
  echo -e "    apache : ${CYAN}nginx/sodales-apache.conf.example${NC}"
  echo -e "  Backend : http://127.0.0.1:${RPG_PORT}    Dossier du site : ${SCRIPT_DIR}/frontend/"
fi

# ── 9. Fin ────────────────────────────────────────────────────
case $WEB_CHOICE in
  1) ADRESSE="https://${DOMAIN}" ;;
  2) ADRESSE="l'adresse configurée dans votre proxy" ;;
  3) ADRESSE="http://$(hostname -I 2>/dev/null | awk '{print $1}'):${WEB_PORT}" ;;
esac
COMPTES="$(docker compose exec -T rpg node -e "require('./db').query('SELECT COUNT(*) n FROM users').then(r=>{console.log(r.rows[0].n);process.exit()})" 2>/dev/null || echo '?')"
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║   ✅  Installation terminée avec succès !            ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  Application : ${CYAN}${ADRESSE}${NC}"
if [[ "$COMPTES" == 0 ]]; then
  echo ""
  echo -e "  ${BOLD}Créez maintenant le premier compte${NC} (il sera administrateur) :"
  echo -e "  onglet « Inscription », code d'invitation ${BOLD}${GREEN}${SETUP_CODE}${NC}"
  echo "  Ce code cesse de fonctionner dès que ce compte existe."
fi
echo ""
echo -e "  Logs        : ${CYAN}docker compose logs -f rpg${NC}"
echo -e "  Mise à jour : ${CYAN}Administration → Mises à jour${NC}, ou ${CYAN}sudo ./update.sh${NC}"
echo -e "${YELLOW}  Sauvegardez le fichier .env (secrets). Ne le commitez jamais.${NC}"
echo ""
