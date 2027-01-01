FROM node:20-bookworm-slim

WORKDIR /app

# libheif comes from bookworm-backports (1.19): bookworm's own 1.15 fails on newer
# iPhone HEIC photos. From 1.16 on, the HEVC decoder is a separate plugin package.
RUN echo 'deb http://deb.debian.org/debian bookworm-backports main' > /etc/apt/sources.list.d/backports.list \
    && apt-get update && apt-get install -y --no-install-recommends ffmpeg imagemagick git ca-certificates \
    && apt-get install -y --no-install-recommends -t bookworm-backports libheif1 libheif-plugin-libde265 libheif-examples \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
COPY scripts/install-baileys-observability.js ./scripts/
RUN npm ci --omit=dev

COPY . .

RUN mkdir -p temp

ENV NODE_ENV=production

EXPOSE 3000

CMD ["node", "src/baileys-server.js"]
