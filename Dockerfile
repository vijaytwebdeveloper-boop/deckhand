FROM node:24-alpine
RUN apk add --no-cache docker-cli docker-cli-buildx git
WORKDIR /srv
COPY . .
ENV NODE_ENV=production DATA_DIR=/data
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO /dev/null http://127.0.0.1:8000/healthz || exit 1
# Small heap: collects garbage earlier instead of holding on to memory.
CMD ["node", "--max-semi-space-size=1", "--max-old-space-size=96", "src/server.js"]
