#!/usr/bin/env bash
# Tests de bout en bout sur l'installation de ce dossier.
# Elle doit être NEUVE (aucun compte) : sudo WEB_CHOICE=3 DB_CHOICE=1 ./install.sh
set -euo pipefail
cd "$(dirname "$0")"
val() { sed -n "s/^$1='\(.*\)'$/\1/p" ../.env; }
export SETUP_CODE="$(val SETUP_CODE)" E2E_URL="http://127.0.0.1:$(val WEB_PORT)"
[ -n "$SETUP_CODE" ] || { echo "SETUP_CODE absent de .env : lancer install.sh d'abord." >&2; exit 1; }
npx playwright test "$@"
