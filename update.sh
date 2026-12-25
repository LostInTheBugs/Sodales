#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
#  Sodales — Script de mise à jour
#  Usage : sudo ./update.sh                    dernière version (branche)
#          sudo ./update.sh --version X        version publiée X, sans question
#
#  Télécharge la dernière version depuis GitHub et applique
#  uniquement les changements nécessaires.
# ═══════════════════════════════════════════════════════════════
set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
CYAN='\033[0;36m'; BOLD='\033[1m'; NC='\033[0m'
info()    { echo -e "${CYAN}[INFO]${NC}  $*"; }
success() { echo -e "${GREEN}[OK]${NC}    $*"; }
warn()    { echo -e "${YELLOW}[WARN]${NC}  $*"; }
error()   { echo -e "${RED}[ERREUR]${NC} $*"; exit 1; }

# ── 0. Vérifications ──────────────────────────────────────────
[[ $EUID -ne 0 ]] && error "Ce script doit être exécuté en root ou avec sudo."
command -v docker &>/dev/null || error "Docker n'est pas installé."
command -v git    &>/dev/null || error "Git n'est pas installé."
docker compose version &>/dev/null || error "Le plugin 'docker compose' est requis."

VERSION_CIBLE=""
if [[ "${1:-}" == "--version" ]]; then
  VERSION_CIBLE="${2:-}"
  [[ "$VERSION_CIBLE" =~ ^[0-9]{4}\.[0-9]{2}\.[0-9]{3}(-c[0-9]+)?$ ]] || error "Version invalide : '${VERSION_CIBLE}'"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

[[ ! -d .git ]] && error "Ce dossier n'est pas un dépôt git. Avez-vous installé via git clone ?"
[[ ! -f .env  ]] && error "Fichier .env introuvable. Lancez d'abord install.sh."

set -a; source .env; set +a

echo ""
echo -e "${CYAN}╔════════════════════════════════════════════╗${NC}"
echo -e "${CYAN}║           Sodales — Mise à jour            ║${NC}"
echo -e "${CYAN}╚════════════════════════════════════════════╝${NC}"
echo ""

# ── 1. Sauvegarder le commit actuel ───────────────────────────
COMMIT_BEFORE=$(git rev-parse HEAD)
BRANCH=$(git rev-parse --abbrev-ref HEAD)
info "Version actuelle : ${COMMIT_BEFORE:0:8} (branche ${BRANCH})"

# ── 2. Vérifier les modifications locales ─────────────────────
if ! git diff --quiet || ! git diff --cached --quiet; then
  warn "Des modifications locales sont présentes :"
  git status --short
  [[ -n "$VERSION_CIBLE" ]] && error "Modifications locales : lancez sudo ./update.sh à la main."
  echo ""
  read -rp "$(echo -e "${YELLOW}Continuer et écraser ces modifications ? [o/N] :${NC} ")" CONFIRM
  [[ "${CONFIRM,,}" != "o" ]] && echo "Annulé." && exit 0
fi

# ── 3. Télécharger les mises à jour ───────────────────────────
info "Récupération des mises à jour depuis GitHub..."
CIBLE="origin/${BRANCH}"; REF="$BRANCH"
[[ -n "$VERSION_CIBLE" ]] && CIBLE="refs/tags/${VERSION_CIBLE}" && REF="+refs/tags/${VERSION_CIBLE}:refs/tags/${VERSION_CIBLE}"
git fetch origin "$REF" 2>&1 || error "Impossible de contacter GitHub. Vérifiez votre connexion."

COMMIT_REMOTE=$(git rev-parse "${CIBLE}^{commit}")

if [[ "$COMMIT_BEFORE" == "$COMMIT_REMOTE" ]]; then
  success "Déjà à jour (version ${COMMIT_BEFORE:0:8})."
  echo ""
  exit 0
fi

# ── 4. Afficher le changelog ──────────────────────────────────
echo ""
echo -e "${BOLD}Nouveautés disponibles :${NC}"
git log --oneline "${COMMIT_BEFORE}..${CIBLE}" | sed 's/^/  📌 /'
echo ""

# ── 5. Identifier ce qui change ───────────────────────────────
CHANGED=$(git diff --name-only "${COMMIT_BEFORE}..${CIBLE}")

BACKEND_CHANGED=false
FRONTEND_CHANGED=false
SCHEMA_CHANGED=false
COMPOSE_CHANGED=false

echo "$CHANGED" | grep -q "^backend/"      && BACKEND_CHANGED=true
echo "$CHANGED" | grep -q "^frontend/"     && FRONTEND_CHANGED=true
echo "$CHANGED" | grep -q "^backend/migrations/" && SCHEMA_CHANGED=true
echo "$CHANGED" | grep -q "^docker-compose.yml" && COMPOSE_CHANGED=true

echo -e "  Backend  : $($BACKEND_CHANGED  && echo "${YELLOW}modifié${NC}" || echo "inchangé")"
echo -e "  Frontend : $($FRONTEND_CHANGED && echo "${YELLOW}modifié${NC}" || echo "inchangé")"
echo -e "  Schéma DB: $($SCHEMA_CHANGED   && echo "${YELLOW}modifié${NC}" || echo "inchangé")"
echo ""

# ── 6. Appliquer ──────────────────────────────────────────────
info "Application des mises à jour..."
git reset --hard "${CIBLE}"
success "Code mis à jour vers ${COMMIT_REMOTE:0:8}."

# ── 6bis. Médias (hors git) ───────────────────────────────────
# Les médias ne sont plus suivis par git : le reset ci-dessus supprime donc
# ceux qui étaient encore suivis dans l'ancienne version, et une nouvelle
# version de médias ne serait pas installée. fetch-assets.sh restaure/complète
# (téléchargement vérifié par SHA-256, idempotent).
if [ -f fetch-assets.sh ]; then
  bash ./fetch-assets.sh || warn "Médias non restaurés — relancez ./fetch-assets.sh."
fi

# ── 7. Nouvelles cartes par défaut ────────────────────────────
# (livrées avec les médias, hors git)
if [[ -d frontend/maps ]]; then
  COPIED=0
  for f in frontend/maps/*.jpg frontend/maps/*.png; do
    [[ -f "$f" ]] || continue
    DEST="frontend/uploads/$(basename "$f")"
    [[ ! -f "$DEST" ]] && cp "$f" "$DEST" && COPIED=$((COPIED+1))
  done
  [[ $COPIED -gt 0 ]] && success "${COPIED} nouvelle(s) carte(s) par défaut ajoutée(s)."
fi

# Le backend tourne en utilisateur « node » (uid 1000)
mkdir -p frontend/uploads && chown -R 1000:1000 frontend/uploads

# ── 8. Migrations ─────────────────────────────────────────────
# Appliquées par le nouveau backend à son démarrage (l'étape 9 attend qu'il soit prêt).

# ── 9. Redémarrage sélectif ───────────────────────────────────
if $BACKEND_CHANGED || $COMPOSE_CHANGED; then
  info "Rebuild et redémarrage du backend..."
  docker compose up -d --build
  # Attendre que le backend soit prêt
  MAX=60; i=0
  until docker compose exec -T rpg wget -qO- "http://localhost:${RPG_PORT}/rpg/api/health" &>/dev/null; do
    sleep 2; i=$((i+1))
    [[ $i -ge $MAX ]] && error "Le backend ne répond pas. Vérifiez : docker compose logs rpg"
  done
  success "Backend redémarré."
elif ! docker compose ps rpg | grep -q "running\|Up"; then
  # Backend arrêté (cas rare), on le relance
  warn "Backend arrêté — redémarrage..."
  docker compose up -d rpg
fi

# ── 9bis. nginx intégré ───────────────────────────────────────
# default.conf est généré : le refaire si le modèle a changé, avec retour en
# arrière si nginx refuse la nouvelle version.
if [[ ",${COMPOSE_PROFILES:-}," == *,nginx,* ]]; then
  if [[ -f nginx/default.conf && -n "${DOMAIN:-}" ]] && echo "$CHANGED" | grep -q "^nginx/"; then
    cp nginx/default.conf nginx/default.conf.precedent
    ./nginx/generer.sh default.conf.template "$DOMAIN" "${RPG_PORT:-8007}"
    if ! docker compose exec -T nginx nginx -t; then
      cat nginx/default.conf.precedent > nginx/default.conf
      warn "Nouvelle configuration nginx refusée : l'ancienne est conservée."
    fi
  fi
  docker compose exec -T nginx nginx -s reload && success "Nginx rechargé." || warn "Nginx non rechargé."
  if grep -qs "nginx-rpg" /etc/cron.d/sodales-certbot; then
    printf '%s\n' "# Renouvellement Let's Encrypt — Sodales" \
      "0 3,15 * * * root bash ${SCRIPT_DIR}/scripts/renouveler-certificats.sh >> /var/log/certbot-renew.log 2>&1" \
      > /etc/cron.d/sodales-certbot
    success "Renouvellement des certificats réparé (cron)."
  fi
elif $FRONTEND_CHANGED; then
  success "Frontend mis à jour (servi directement depuis ./frontend/)."
  info "Si votre proxy cache les fichiers statiques, videz le cache."
fi

# ── 9ter. Mises à jour depuis l'administration ────────────────
[[ -f deploy/installer-maj.sh ]] && { bash deploy/installer-maj.sh || warn "Mises à jour par l'interface non activées."; }

# ── 10. Résumé ────────────────────────────────────────────────
echo ""
echo -e "${GREEN}╔══════════════════════════════════════════════════════╗${NC}"
echo -e "${GREEN}║   ✅  Mise à jour terminée !                         ║${NC}"
echo -e "${GREEN}╚══════════════════════════════════════════════════════╝${NC}"
echo ""
echo -e "  Version : ${CYAN}${COMMIT_BEFORE:0:8}${NC} → ${GREEN}${COMMIT_REMOTE:0:8}${NC}"
echo -e "  Logs    : ${CYAN}docker compose logs -f rpg${NC}"
echo ""
