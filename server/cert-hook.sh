#!/bin/bash
# Устанавливает новый сертификат в мост и перезапускает его.
# Вызывается lego после успешного получения/продления (--deploy-hook).
set -euo pipefail

DOMAIN=radio.example.org
SRC=/etc/lego/certificates
DST=/opt/mumblebridge/gateway/tls
# Пароль PFX берётся из /etc/mumblebridge/bridge.env (BRIDGE_TLS_PASS),
# тот же файл читает mumblebridge.service.
if [ -f /etc/mumblebridge/bridge.env ]; then
  . /etc/mumblebridge/bridge.env
fi
PASS="${BRIDGE_TLS_PASS:-change-me}"

install -m 600 -o mumblebridge -g mumblebridge "$SRC/$DOMAIN.key" "$DST/$DOMAIN.key"
install -m 644 -o mumblebridge -g mumblebridge "$SRC/$DOMAIN.crt" "$DST/$DOMAIN.crt"

TMP=$(mktemp /var/tmp/cert-XXXXXX.pfx)
EXTRA=()
if [ -f "$SRC/$DOMAIN.issuer.crt" ]; then
  EXTRA=( -certfile "$SRC/$DOMAIN.issuer.crt" )
  install -m 644 -o mumblebridge -g mumblebridge "$SRC/$DOMAIN.issuer.crt" "$DST/$DOMAIN.issuer.crt"
fi

openssl pkcs12 -export \
  -inkey "$SRC/$DOMAIN.key" \
  -in "$SRC/$DOMAIN.crt" \
  "${EXTRA[@]}" \
  -name "$DOMAIN" \
  -passout "pass:$PASS" \
  -out "$TMP"
install -m 600 -o mumblebridge -g mumblebridge "$TMP" "$DST/$DOMAIN.pfx"
rm -f "$TMP"

systemctl restart mumblebridge.service
# Вещатель держит соединение с мостом — поднимаем и его.
systemctl restart efir-broadcaster.service
echo "certificate installed, services restarted: $(openssl x509 -enddate -noout -in "$DST/$DOMAIN.crt")"
