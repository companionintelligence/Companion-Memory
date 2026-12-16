FROM nginx:1.29.1-bookworm

RUN apt-get update && \
    apt-get install -y --no-install-recommends tini && \
    rm -rf /var/lib/apt/lists/*

COPY LICENSE.md /LICENSE.md
COPY frontend/apps/web/dist /usr/share/nginx/html/ci/web
COPY infrastructure/gateway/nginx.conf /etc/nginx/nginx.conf
COPY --chmod=755 infrastructure/gateway/entrypoint.sh /usr/local/bin/gateway-entrypoint.sh

# nginx.conf includes this file unconditionally; the entrypoint rewrites it
# from TRUSTED_PROXY_CIDRS at start, and an empty one is what "trust nothing"
# looks like if the entrypoint is ever bypassed.
RUN : > /etc/nginx/atlas-photo.map && \
    : > /etc/nginx/trusted-proxies.conf && \
    printf 'map $host $gateway_host_allowed {\n  default 1;\n}\n' > /etc/nginx/allowed-hosts.conf

# ──────────────────────────────────────────────────
# Environment Variables
#
# Optional:
#   APP_ATLAS_ORIGIN      https://atlas.ci.computer opts in to browser reads of
#                         signed raster photos from Atlas. Empty disables it.
#   TRUSTED_PROXY_CIDRS   Comma-separated addresses/CIDRs of the reverse proxies
#                         in front of this gateway (a Hub sets it). X-Forwarded-For
#                         is walked back past these to find the client. Empty (the
#                         default) trusts nothing — $remote_addr is the peer.
#   GATEWAY_ALLOWED_HOSTS Comma-separated Host names to answer to (Memory Desktop
#                         and CI-Hub set it). `.example.com` is every name under
#                         it. IP literals, localhost and single-label names always
#                         pass; any other name gets 421. Empty (the default)
#                         answers every Host.
# ──────────────────────────────────────────────────

EXPOSE 8642

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/gateway-entrypoint.sh"]

CMD ["nginx", "-g", "daemon off;"]
