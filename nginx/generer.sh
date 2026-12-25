#!/usr/bin/env bash
# Génère nginx/default.conf depuis un modèle. usage : nginx/generer.sh <modèle> <domaine> <port du backend>
set -euo pipefail
cd "$(dirname "$0")"
sed -e "s/DOMAIN_PLACEHOLDER/$2/g" -e "s/PORT_PLACEHOLDER/$3/g" "$1" > default.conf.nouveau
cat default.conf.nouveau > default.conf && rm default.conf.nouveau
