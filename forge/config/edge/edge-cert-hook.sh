#!/bin/sh
# lego --deploy-hook (installed as /usr/local/bin/edge-cert-hook). Copies a new
# or renewed certificate to /etc/edge/certs/<name>/{fullchain,privkey}.pem,
# where Traefik and the Technitium cert-export read it.
set -eu
# The key must never exist world-readable, not even before the chmod below.
umask 077

dir="/etc/edge/certs/${LEGO_HOOK_CERT_NAME_SANITIZED:?}"
tmp="/etc/edge/.hook.$$"
mkdir -p "$dir"
# umask 077 would leave a new directory 0700 root, which Traefik (group
# traefik) cannot enter.
chown root:traefik "$dir"
chmod 0750 "$dir"
cp "${LEGO_HOOK_CERT_PATH:?}" "$tmp.crt"
cp "${LEGO_HOOK_CERT_KEY_PATH:?}" "$tmp.key"
chown root:traefik "$tmp.crt" "$tmp.key"
chmod 0644 "$tmp.crt"
chmod 0640 "$tmp.key"
# Traefik never serves the OpenBao certificate; only root (bao-cert-export)
# reads its key.
if [ "$LEGO_HOOK_CERT_NAME_SANITIZED" = bao.vaderrp.com ]; then
	chown root:root "$tmp.key"
	chmod 0600 "$tmp.key"
fi
mv -f "$tmp.crt" "$dir/fullchain.pem"
mv -f "$tmp.key" "$dir/privkey.pem"

# Traefik's file provider watches /etc/traefik/dynamic, not the certificate
# files it references. Replacing edge.yaml (same content, atomic rename from
# outside the watched directory) triggers a reload that re-reads the certs.
if [ -f /etc/traefik/dynamic/edge.yaml ]; then
	cp -p /etc/traefik/dynamic/edge.yaml /etc/traefik/.edge.yaml.reload
	mv -f /etc/traefik/.edge.yaml.reload /etc/traefik/dynamic/edge.yaml
fi
echo "edge-cert-hook: installed $dir"
