FROM node:24-alpine
RUN apk add --no-cache docker-cli docker-cli-buildx docker-cli-compose git git-lfs openssh-client
# Other servers are reached with the panel's own key. One connection is kept open and shared.
RUN mkdir -p -m 700 /root/.ssh && printf 'Host *\n  IdentityFile /data/ssh/id_ed25519\n  IdentitiesOnly yes\n  UserKnownHostsFile /data/ssh/known_hosts\n  StrictHostKeyChecking accept-new\n  BatchMode yes\n  ConnectTimeout 10\n  ServerAliveInterval 15\n  ControlMaster auto\n  ControlPath /tmp/ssh-%%C\n  ControlPersist 300\n' > /root/.ssh/config
WORKDIR /srv
COPY . .
ENV NODE_ENV=production DATA_DIR=/data
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO /dev/null http://127.0.0.1:8000/healthz || exit 1
# Small heap: collects garbage earlier instead of holding on to memory.
CMD ["node", "--max-semi-space-size=1", "--max-old-space-size=96", "src/server.js"]
