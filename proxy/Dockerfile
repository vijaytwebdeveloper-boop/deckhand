# Caddy with one module more: replace_response, which puts the Google Analytics tag into pages. Built by analytics.sh.
FROM caddy:2.11.9-builder-alpine AS build
# One core and little memory at a time, so that running apps are not disturbed.
ENV GOMAXPROCS=1 GOGC=50
RUN xcaddy build v2.11.9 --with github.com/caddyserver/replace-response@v0.0.0-20250618171559-80962887e4c6
FROM caddy:2.11.9-alpine
COPY --from=build /usr/bin/caddy /usr/bin/caddy
