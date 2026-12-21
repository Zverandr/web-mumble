# Серверная часть: «Эфир» из Mumble → интернет-радио

Готовый набор для Linux-сервера (Ubuntu/Debian): превращает звук канала
Mumble в непрерывный поток, который слушает сайт клуба, встраивают к себе
на страницы и раздают в локальную сеть.

```
Mumble (mumble.example.org:64738)
    ^   звук канала (Opus)
    |
efir-broadcaster.py  (pymumble, пользователь radio-bot)
    |   PCM s16le 24 кГц моно (из 48 кГц)
    v
MumbleBridge  wss://127.0.0.1:64739/publish
    |
    v
Слушатели   wss://radio.example.org:64739/listen?channel=<канал>
```

Канал общий для всех слушателей: сайт подключается к `/listen?channel=...`,
мост запоминает канал и посылает вещателю `{"type":"channel","channel":"..."}`,
вещатель переходит в нужный канал Mumble (`move_in`). В тишине вещатель
непрерывно шлёт кадры тишины по 20 мс, чтобы поток не «замерзал».

## Состав

| Файл | Назначение |
| --- | --- |
| `efir-broadcaster.py` | Основной вещатель: Mumble (pymumble) → `/publish` |
| `efir-watchdog.py` | Сторож: мост, поток, память, сердцебиение Mumble-клиента, уборка |
| `start-broadcaster.sh` | Резервный вещатель: headless Chrome → `/publish` |
| `cert-renew.sh` | Проверка и продление сертификата (lego, HTTP-01, порт 80) |
| `cert-hook.sh` | Установка нового сертификата в мост и перезапуск служб |
| `systemd/` | Юниты и таймеры служб |
| `logrotate/efir` | Ротация журнала сторожа |
| `requirements.txt` | Python-зависимости вещателя (pymumble, opuslib, protobuf) |
| `DOCUMENTATION.md` | Архитектура, нюансы pymumble, оптимизация памяти, диагностика |

## Требования

- Ubuntu/Debian с systemd, статический IP (или DHCP-резервация на роутере).
- .NET 8 Runtime (`/usr/local/bin/dotnet`).
- Python 3, пакет `python3-websockets` (apt), `libopus0` (apt).
- [lego](https://go-acme.github.io/lego/) 5.x в `/usr/local/bin/lego`.
- Проброс на роутере: TCP `64739` (мост) и TCP `80` (HTTP-01 для Let's Encrypt).
- Mumble-сервер клуба (по умолчанию `mumble.example.org:64738`).

## Установка

Все пути ниже — как в юнитах и скриптах (`/opt/mumblebridge`,
`/opt/radio-broadcast`, `/var/lib/efir`). При необходимости замените
`radio.example.org`, `admin@example.org` и `mumble.example.org` на свои.

### 1. Пользователи и каталоги

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin mumblebridge
sudo useradd --system --no-create-home --shell /usr/sbin/nologin efir
sudo mkdir -p /opt/mumblebridge/gateway/tls /opt/radio-broadcast \
              /var/lib/efir /etc/mumblebridge /var/log
sudo chown -R efir:efir /var/lib/efir
sudo chmod 700 /var/lib/efir
```

### 2. Мост

Скопируйте в `/opt/mumblebridge` статику приложения (`index.html`,
`client/`, `css/`, `js/`, `live/`, `assets/`, `manifest.webmanifest`,
`sw.js`, `mini.html`) и соберите `MumbleBridge.dll` в
`/opt/mumblebridge/gateway`:

```bash
dotnet publish gateway/MumbleBridge.csproj -c Release -r linux-x64 \
  --self-contained false -p:PublishSingleFile=false -o /opt/mumblebridge/gateway
```

TLS-сертификат (`radio.example.org.pfx`) и пароль к нему создаёт
`cert-hook.sh` после первого выпуска сертификата в `cert-renew.sh`.

Пароль PFX храните в `/etc/mumblebridge/bridge.env`:

```bash
echo 'BRIDGE_TLS_PASS=change-me' | sudo tee /etc/mumblebridge/bridge.env
sudo chmod 600 /etc/mumblebridge/bridge.env
```

Его читают и `mumblebridge.service` (`EnvironmentFile=`), и `cert-hook.sh`.

### 3. Вещатель

```bash
sudo apt install python3-websockets libopus0
sudo python3 -m pip install --target /opt/radio-broadcast/vendor \
  -r server/requirements.txt
sudo chown -R root:root /opt/radio-broadcast
```

Скопируйте скрипты в `/opt/radio-broadcast`:

```bash
sudo install -m 755 server/efir-broadcaster.py /opt/radio-broadcast/
sudo install -m 755 server/efir-watchdog.py    /opt/radio-broadcast/
sudo install -m 755 server/start-broadcaster.sh /opt/radio-broadcast/
sudo install -m 755 server/cert-renew.sh        /opt/radio-broadcast/
sudo install -m 755 server/cert-hook.sh         /opt/radio-broadcast/
```

### 4. Службы

```bash
sudo install -m 644 server/systemd/*.service server/systemd/*.timer /etc/systemd/system/
sudo install -m 644 server/logrotate/efir /etc/logrotate.d/efir
sudo systemctl daemon-reload
sudo systemctl enable --now mumblebridge.service
sudo systemctl enable --now efir-broadcaster.service
sudo systemctl enable --now efir-watchdog.timer
sudo systemctl enable --now efir-cert-renew.timer
```

| Служба | Что делает |
| --- | --- |
| `mumblebridge.service` | Мост: WebSocket ⇄ Mumble, статика, `/listen`, `/publish`, прокси Icecast и MP3-релея |
| `efir-broadcaster.service` | Вещатель на Python/pymumble: входит в Mumble и отдаёт звук канала в `/publish` |
| `efir-broadcaster-chrome.service` | Резервный Chrome-вещатель (по умолчанию выключен) |
| `efir-watchdog.timer` | Каждые 2 минуты проверяет мост, поток, память и сердцебиение; раз в сутки чистит кэш и мусор |
| `efir-cert-renew.timer` | Раз в сутки в 04:30 проверяет и продлевает сертификат |

### 5. Переменные вещателя

Задаются в `systemd/efir-broadcaster.service`:

| Переменная | По умолчанию | Значение |
| --- | --- | --- |
| `EFIR_CHANNEL` | `Весь_Эфир` | Стартовый канал Mumble |
| `EFIR_MUMBLE_HOST` | `mumble.example.org` | Mumble-сервер |
| `EFIR_MUMBLE_PORT` | `64738` | TLS-порт Mumble |
| `EFIR_MUMBLE_NAME` | `efir-broadcaster` | Имя бота в Mumble |
| `EFIR_PUBLISH_RATE` | `24000` | Частота кадров в `/publish`, Гц |
| `EFIR_BRIDGE` | `wss://127.0.0.1:64739` | Адрес моста для `/publish` |

`efir-watchdog.py` понимает `EFIR_MAX_RSS_MB` (порог памяти вещателя, по
умолчанию 1400 МБ).

## Сертификат и автопродление

Let's Encrypt, домен `radio.example.org`, клиент lego 5.x. Продление идёт
методом HTTP-01 (нужен проброс TCP 80 на этот сервер).

- `cert-renew.sh` запускается таймером раз в сутки в 04:30. Если до конца
  сертификата больше 30 дней, ничего не делает (`certificate is fine`).
  Принудительно: `sudo /opt/radio-broadcast/cert-renew.sh --force`.
- После продления lego вызывает `cert-hook.sh`: тот кладёт `.key`, `.crt`
  (и `issuer.crt`, если есть) в `/opt/mumblebridge/gateway/tls`, собирает
  PFX с паролем из `/etc/mumblebridge/bridge.env`, перезапускает
  `mumblebridge.service` и `efir-broadcaster.service`.
- Проверить срок: `openssl x509 -enddate -noout -in /opt/mumblebridge/gateway/tls/radio.example.org.crt`.

## Сторож

`efir-watchdog.py` (таймер каждые 2 минуты, состояние в
`/var/lib/efir/watchdog-state.json`, журнал `/var/log/efir-watchdog.log`):

- перезапускает вещатель, если `/health` недоступен два замера подряд,
  `broadcast.active=false`, `frames` не растут при наличии слушателей,
  память процессов вещателя выше `EFIR_MAX_RSS_MB` или Mumble-клиент
  вещателя отвалился/завис (сердцебиение `/var/lib/efir/broadcaster-state.json`
  старше 150 секунд);
- не чаще одного перезапуска в 10 минут;
- предупреждает в журнале, если сертификат истекает менее чем через
  21 день или на диске меньше 3 ГБ;
- раз в сутки после 04:00 останавливает вещатель, чистит кэш Chrome в
  `/var/lib/efir/chrome-profile`, снова запускает его, удаляет `/tmp`
  старше 3 дней и `/var/tmp` старше 7 дней, чистит журналы
  (`journalctl --vacuum-time=14d`).

## Проверка

```bash
curl -k https://127.0.0.1:64739/health
systemctl status mumblebridge efir-broadcaster efir-watchdog.timer efir-cert-renew.timer
journalctl -u efir-broadcaster -n 50 --no-pager
tail -20 /var/log/efir-watchdog.log
```

Норма в `/health`:

```json
"secure": true,
"broadcast": {"active": true, "listeners": 1, "sampleRate": 24000, "channels": 1, "frames": 1033464}
```

Если `active=false` — вещатель не в Mumble: `systemctl restart efir-broadcaster`
и смотреть `journalctl -u efir-broadcaster -n 50 --no-pager`.

Если `secure=true`, но `tlsError` не пустой — в журнале моста
(`journalctl -u mumblebridge`) будет причина; проверьте, что PFX и пароль
в `/etc/mumblebridge/bridge.env` совпадают с тем, что собрал `cert-hook.sh`.

## Откат на Chrome и обратно

```bash
# на резервный Chrome-вещатель
sudo systemctl disable --now efir-broadcaster
sudo systemctl enable --now efir-broadcaster-chrome

# обратно на Python/pymumble
sudo systemctl disable --now efir-broadcaster-chrome
sudo systemctl enable --now efir-broadcaster
```

## Встраивание на сайты

Мост отдаёт несколько готовых точек входа (подробнее — в
[`../embed/README.md`](../embed/README.md)):

- `https://radio.example.org:64739/live/` — готовая страница-плеер для
  `<iframe>` (WebSocket `/listen`, Web Audio, переподключение, громкость);
- `https://radio.example.org:64739/icecast/stream.mp3` — TLS-прокси
  внешнего Icecast для `<audio controls src="...">`;
- `https://radio.example.org:64739/stream.mp3` — поток локального
  MP3-релея на `127.0.0.1:64740` (если он запущен);
- `wss://radio.example.org:64739/listen?channel=Весь_Эфир` — WebSocket
  для собственного плеера (JSON `stream`/`idle`/`listeners` + PCM s16le
  24 кГц моно).

## Если что-то не работает

1. `/health` отвечает, `broadcast.active=false` — вещатель не зашёл в
   Mumble: перезапустить `efir-broadcaster`, смотреть журнал.
2. Кнопка «Эфир» показывает «Ожидание…», `listeners>0` — в выбранном
   канале Mumble сейчас никто не говорит (тишина).
3. Нет соединения с мостом — `systemctl status mumblebridge`,
   `ss -ltnp | grep 64739`.
4. Сертификат истёк или не продлился — проверить проброс порта 80 и
   запустить `cert-renew.sh --force` вручную.
5. Сервер недоступен после перезагрузки — проверить, что IP статический
   и службы включены (`systemctl is-enabled ...`).
6. Вещатель завис, в эфире тишина, а `/health` показывает `active` —
   сторож проверит `broadcaster-state.json` и перезапустит вещатель.
7. Выросла память — `free -m`, `ps -eo rss,args | grep efir-broadcaster`,
   `/var/log/efir-watchdog.log`.
