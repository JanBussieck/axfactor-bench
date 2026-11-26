#!/bin/sh
# Runs as root: trust the egress proxy's CA if one is mounted, then drop to the
# unprivileged `node` user. Claude Code refuses to skip permissions as root.
set -e

if [ -f /opt/ca/mitmproxy-ca-cert.pem ]; then
  cp /opt/ca/mitmproxy-ca-cert.pem /usr/local/share/ca-certificates/ax-proxy.crt
  update-ca-certificates >/dev/null 2>&1
  export NODE_EXTRA_CA_CERTS=/opt/ca/mitmproxy-ca-cert.pem
  export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
  export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
fi

chown -R node:node /work 2>/dev/null || true
export HOME=/home/node
exec runuser -u node -- "$@"
