FROM node:22-slim

# ca-certificates lets Node talk to HTTPS APIs and WhatsApp.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates tar \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

ENV NODE_ENV=production
# Mount a volume at /app/data to keep the WhatsApp session, history and stickers.
VOLUME ["/app/data"]
EXPOSE 3000

CMD ["node", "src/index.js"]
