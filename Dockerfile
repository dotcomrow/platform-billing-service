FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    BILLING_MODE=sandbox \
    BILLING_BIND_HOST=0.0.0.0 \
    BILLING_DB=/var/lib/billing/billing.sqlite
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && install -d -o node -g node /var/lib/billing
COPY src ./src
COPY assets/billing.css ./assets/billing.css

USER node
EXPOSE 4311
CMD ["node", "src/server.mjs"]
