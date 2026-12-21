#!/bin/bash
# Проверка и продление сертификата radio.example.org через Let's Encrypt (HTTP-01, порт 80).
# Запускается efir-cert-renew.timer раз в сутки.
# Продлевает, когда до конца действия остаётся 30 дней или меньше.
# Принудительно: /opt/radio-broadcast/cert-renew.sh --force
set -euo pipefail

LEGO=/usr/local/bin/lego
DOMAIN=radio.example.org
EMAIL=admin@example.org
DATA=/etc/lego
HOOK=/opt/radio-broadcast/cert-hook.sh
LIVE_CRT=/opt/mumblebridge/gateway/tls/$DOMAIN.crt
DAYS=30

if [ ! -x "$LEGO" ]; then
  echo "lego not found: $LEGO"
  exit 1
fi

# Сколько дней осталось текущему сертификату в мосту.
left=0
if [ -f "$LIVE_CRT" ]; then
  end=$(openssl x509 -enddate -noout -in "$LIVE_CRT" 2>/dev/null | cut -d= -f2)
  if [ -n "$end" ]; then
    end_epoch=$(date -d "$end" +%s)
    left=$(( (end_epoch - $(date +%s)) / 86400 ))
  fi
fi

if [ "$left" -gt "$DAYS" ] && [ "${1:-}" != "--force" ]; then
  echo "certificate is fine: $left days left, renewal not due (threshold $DAYS)"
  exit 0
fi

echo "renewing: $left days left (threshold $DAYS)"

# lego v5: все флаги идут после команды run.
"$LEGO" run \
  --accept-tos \
  --path "$DATA" \
  --email "$EMAIL" \
  --domains "$DOMAIN" \
  --key-type RSA2048 \
  --http --http.address :80 --http-timeout 60 \
  --renew-days "$DAYS" \
  --deploy-hook "$HOOK"

# Итоговый отчёт по сроку действия.
openssl x509 -enddate -noout -in "$LIVE_CRT" 2>/dev/null || true
