# syntax=docker/dockerfile:1
# Worker Docker du Medical AI Live Tutor.
# Construire depuis la racine du dépôt Next.js :
#   docker build -f worker/Dockerfile -t live-tutor-worker .
# Exécuter avec les variables d'environnement documentées dans .env.example.

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    WORKER_PORT=8787 \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false

WORKDIR /app

# Dépendances strictement nécessaires au worker (pas de Next.js ni React).
COPY worker/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# Code partagé + worker. Le tsconfig racine fournit l'alias `@/*` → /app/*.
COPY tsconfig.json ./tsconfig.json
COPY lib/live-tutor ./lib/live-tutor
# Helpers Gemini partagés (importés par lib/live-tutor/server/gemini.ts)
COPY lib/gemini-files.ts ./lib/gemini-files.ts
COPY worker ./worker

# L'utilisateur non privilégié `node` (fourni par l'image) exécute le worker.
USER node

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.WORKER_PORT||8787)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "./node_modules/tsx/dist/cli.mjs", "--tsconfig", "worker/tsconfig.json", "worker/src/index.ts"]
