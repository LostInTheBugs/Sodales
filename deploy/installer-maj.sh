#!/usr/bin/env bash
# Active les mises à jour depuis l'interface d'administration (relançable sans risque).
# Appelé par install.sh et update.sh ; à la main : sudo bash deploy/installer-maj.sh
#
# Installation particulière (sans docker compose dans ce dossier) : créer
# /etc/sodales-maj.conf, voir l'en-tête de deploy/appliquer-maj.py.
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "À lancer avec sudo." >&2; exit 1; }
APP="$(cd "$(dirname "$0")/.." && pwd)"
DOSSIER="$( [[ -f /etc/sodales-maj.conf ]] && sed -n 's/^SODALES_MAJ_DIR=//p' /etc/sodales-maj.conf || true )"
DOSSIER="${DOSSIER:-$APP/data/maj}"

# demande/ : seul endroit où l'application peut écrire (utilisateur « node », uid 1000).
# etat/    : réservé à root ; l'application n'y a qu'un accès en lecture.
mkdir -p "$DOSSIER/demande" "$DOSSIER/etat"
chown root:root "$DOSSIER" "$DOSSIER/etat"; chmod 755 "$DOSSIER" "$DOSSIER/etat"
chown 1000:1000 "$DOSSIER/demande"; chmod 755 "$DOSSIER/demande"

command -v python3 >/dev/null || { echo "python3 est requis pour les mises à jour par l'interface." >&2; exit 1; }
[[ -d /run/systemd/system ]] || { echo "systemd est requis pour les mises à jour par l'interface." >&2; exit 1; }

cat > /etc/systemd/system/sodales-maj.service <<U
[Unit]
Description=Sodales — applique la mise à jour demandée depuis l'administration
After=docker.service network-online.target

[Service]
Type=oneshot
WorkingDirectory=$APP
EnvironmentFile=-/etc/sodales-maj.conf
ExecStart=/usr/bin/env python3 -I $APP/deploy/appliquer-maj.py
TimeoutStartSec=3600
U
cat > /etc/systemd/system/sodales-maj.timer <<'U'
[Unit]
Description=Sodales — regarde chaque minute si une mise à jour est demandée

[Timer]
OnActiveSec=5s
OnBootSec=1min
OnUnitInactiveSec=1min
AccuracySec=5s

[Install]
WantedBy=timers.target
U
systemctl daemon-reload
systemctl enable --now --quiet sodales-maj.timer
echo "Mises à jour depuis l'administration : activées."
