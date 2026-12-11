# Houda for Download — صورة واحدة فيها Node + yt-dlp + ffmpeg
FROM node:20-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 ca-certificates curl \
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
 && chmod +x /usr/local/bin/yt-dlp \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

ENV NODE_ENV=production \
    PORT=3000 \
    YTDLP_PATH=/usr/local/bin/yt-dlp \
    MAX_DURATION_SECONDS=3600 \
    MAX_FILESIZE_MB=400 \
    MAX_PARALLEL_DOWNLOADS=2

EXPOSE 3000
CMD ["node", "server.js"]
