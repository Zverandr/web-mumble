#!/bin/bash
# Вещатель «Эфир»: headless Chrome заходит в Mumble через мост,
# захватывает звук канала и отдаёт его в /publish.
# Запускается службой efir-broadcaster.service.
set -u

PROFILE="${EFIR_CHROME_PROFILE:-/var/lib/efir/chrome-profile}"
BRIDGE="${EFIR_BRIDGE:-http://127.0.0.1:64739}"
CHANNEL="${EFIR_CHANNEL:-Весь_Эфир}"

mkdir -p "$PROFILE"

# Даём мосту подняться после перезагрузки/рестарта (до 2 минут).
for _ in $(seq 1 60); do
  if curl -sk --max-time 2 "${BRIDGE}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

URL="${BRIDGE}/index.html?autostart=1&channel=$(python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1]))' "$CHANNEL")&broadcast=1&mute=1"

exec /usr/bin/google-chrome \
  --headless=new \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --user-data-dir="$PROFILE" \
  --no-first-run \
  --no-default-browser-check \
  --autoplay-policy=no-user-gesture-required \
  --disable-background-timer-throttling \
  --disable-renderer-backgrounding \
  --disable-backgrounding-occluded-windows \
  --disable-background-networking \
  --disable-component-update \
  --disable-domain-reliability \
  --disable-extensions \
  --disable-default-apps \
  --disable-sync \
  --no-pings \
  --renderer-process-limit=1 \
  --js-flags="--max-old-space-size=192" \
  --disk-cache-size=67108864 \
  --media-cache-size=33554432 \
  --disable-features=CalculateNativeWinOcclusion,Translate,MediaRouter,OptimizationHints \
  --remote-debugging-port=9223 \
  --remote-debugging-address=127.0.0.1 \
  --remote-allow-origins='*' \
  --window-size=1280,800 \
  "$URL"
