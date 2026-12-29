# ══════════════════════════════════════════════════════════════
#  Sodales — backend (image de production)
#  Contexte de build : backend/ (exclusions dans .dockerignore)
# ══════════════════════════════════════════════════════════════
FROM node:26-alpine

WORKDIR /app

# Dépendances d'abord (cache de couche) — installation reproductible :
# le lockfile est obligatoire, npm ci échoue si package.json diverge.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 8007

# Jamais root : le dossier d'uploads est un volume monté (inscriptible),
# le reste du système de fichiers est en lecture seule (voir compose).
USER node

CMD ["node", "server.js"]
