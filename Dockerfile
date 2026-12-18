FROM node:22.13.0-bookworm-slim

# Keep the existing pure-JS Opus/tempo workers and local speech fallback usable.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg espeak-ng python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@10.4.1

WORKDIR /usr/src/app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# Vite and the existing plugins are imported by the bundled server helper;
# retain the locked dependency tree rather than pruning those runtime imports.
ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000
CMD ["node", "dist/index.js"]
