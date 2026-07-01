# Base image bundles Node + Chromium at a known-good version (amd64 & arm64).
# Keep the tag's Playwright version aligned with app/package.json's playwright-core.
FROM mcr.microsoft.com/playwright:v1.47.0-jammy

ENV NODE_ENV=production
WORKDIR /app

# Install deps first for layer caching.
COPY app/package.json ./
RUN npm install --omit=dev

# App code + entrypoint.
COPY app/ ./
COPY run.js ./

CMD ["node", "run.js"]
