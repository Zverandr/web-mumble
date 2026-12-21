# Архитектура и заметки по эксплуатации «Эфира»

Обновлено: 10.12.2026 (перенос «Эфира» с Windows на Ubuntu завершён).

## Ключевое решение: pymumble вместо Chrome

Задача: «Эфир» должен работать круглосуточно и не съедать память.

Решение: вещатель — **Python-клиент Mumble (pymumble)**, а не headless Chrome.
Он входит в Mumble отдельным пользователем (`radio-bot`), принимает Opus
из выбранного канала, декодирует в PCM 48 кГц, пересчитывает в 24 кГц и
отдаёт в мост `/publish`. Мост раздаёт звук на `/listen` (кнопка «Эфир» на
сайте и страница `/live/`).

Почему сработало (важные детали, чтобы не потерять):

- у pymumble по умолчанию `receive_sound = False` — входящий звук молча
  выбрасывается; **обязательно включать** до/после `start()`;
- Mumble-сервер отдаёт звук по TCP-туннелю (`UDPTunnel`), отдельный
  UDP-сокет не нужен — поэтому хватает одного Python-процесса;
- в тишине вещатель шлёт кадры тишины по 20 мс, иначе слушатели слышат
  провалы, а сторож думает, что поток «замёрз»;
- переключение каналов: мост присылает `{"type":"channel","channel":"..."}`,
  вещатель делает `move_in()` в pymumble;
- pymumble 1.6.1 использует `ssl.wrap_socket`, удалённый в Python 3.12+.
  В `efir-broadcaster.py` есть совместимый шим (и для `ssl.PROTOCOL_TLSv1`),
  поэтому на новых Python вещатель работает без правки библиотеки.

Результат: память вещателя **~1.2 ГБ → ~50 МБ** (в рабочем режиме может
колебаться, сторож следит за порогом), CPU ~19% → ~4%. Звук и переключение
каналов проверены (тон 440 Гц: rms 0.125).

Резервный Chrome-вещатель (`start-broadcaster.sh`,
`efir-broadcaster-chrome.service`) сохранён и по умолчанию отключён.

## Что работает на сервере

| Служба | Что делает |
| --- | --- |
| `mumblebridge.service` | Мост: WebSocket ⇄ Mumble, статика, прокси Icecast/MP3-релея, `/listen`, `/publish` |
| `efir-broadcaster.service` | Вещатель на Python/pymumble: входит в Mumble и отдаёт звук канала в `/publish` |
| `efir-watchdog.timer` | Каждые 2 минуты: мост, поток, память вещателя, срок сертификата; раз в сутки чистит кэш и мусор |
| `efir-cert-renew.timer` | Раз в сутки (04:30) проверяет и продлевает сертификат Let's Encrypt |

### Мост

- Каталог приложения: `/opt/mumblebridge`, исходник моста: `gateway`
- Бинарник: `MumbleBridge.dll` (.NET 8, `/usr/local/bin/dotnet`), пользователь `mumblebridge`
- Порт **64739** — HTTP/HTTPS/WSS на одном порту (TLS определяется по первому байту)
- Mumble-сервер: `mumble.example.org:64738`
- TLS: `/opt/mumblebridge/gateway/tls/radio.example.org.pfx`, пароль —
  в `/etc/mumblebridge/bridge.env` (`BRIDGE_TLS_PASS`)
- Переменные окружения для прокси Icecast (`radio.example.org:8000`)
  и локального MP3-релея (`127.0.0.1:64740`) заданы константами в
  `MumbleBridge.cs`; при необходимости замените на свои.

### Вещатель «Эфира»

- Каталог: `/opt/radio-broadcast`
- Основной вещатель: `efir-broadcaster.py` (Python + pymumble)
- Запуск: служба `efir-broadcaster.service`, лог в `journalctl -u efir-broadcaster`
- Переменные: `EFIR_CHANNEL` (стартовый канал), `EFIR_MUMBLE_NAME`
  (имя бота в Mumble), `EFIR_MUMBLE_HOST/PORT`, `EFIR_PUBLISH_RATE` (24000)
- Зависимости: `python3-websockets` (apt), `libopus0` (apt), `pymumble`
  в `/opt/radio-broadcast/vendor`
- Поток: 24 кГц моно, кадры по 20 мс (960 байт), около 384 кбит/с на слушателя

Схема: Python-клиент подключается к Mumble отдельным пользователем, сидит
в выбранном канале и принимает Opus. Декодирует в PCM 48 кГц моно,
пересчитывает в 24 кГц, режет на кадры по 20 мс и отправляет в мост
(`/publish`, 24 кГц моно). В тишине непрерывно шлёт кадры тишины — поток
не «замерзает». Мост присылает `{"type":"channel","channel":"..."}` —
вещатель переходит в нужный канал. Мост раздаёт поток на `/listen`.

### Сторож

- Скрипт: `efir-watchdog.py`
- Лог: `/var/log/efir-watchdog.log`, состояние `/var/lib/efir/watchdog-state.json`
- Сердцебиение вещателя: `/var/lib/efir/broadcaster-state.json` (пишется каждые 20 с)
- Перезапускает вещатель, если `/health` недоступен два замера подряд,
  `broadcast.active=false`, `frames` не растут при наличии слушателей,
  память процессов вещателя больше `EFIR_MAX_RSS_MB` или Mumble-клиент
  вещателя отвалился/завис (нет свежего сердцебиения).
- Не чаще одного перезапуска в 10 минут.
- **Раз в сутки после 04:00**: останавливает вещатель, чистит старый кэш
  Chrome, запускает снова, удаляет `/tmp` старше 3 дней и `/var/tmp`
  старше 7 дней, чистит журналы (`journalctl --vacuum-time=14d`).
- Ротация логов: `/etc/logrotate.d/efir`.

### Оптимизация памяти

| Процесс | Память |
| --- | --- |
| Python-вещатель (pymumble) | ~50 МБ |
| `dotnet` MumbleBridge | ~67 МБ |
| остальное (система + кэш) | ~450 МБ |

С Chrome-вещателем было ~1.0–1.2 ГБ. Дополнительно отключены лишние службы
(`apport`, `multipathd`, `thermald`, `ubuntu-advantage`, `fwupd`), система
грузится в `multi-user.target` (рабочего стола нет).

Для справки: у Chrome пробовали `--enable-low-end-device-mode` — памяти
меньше, но **пропадал захват звука** (в поток шли нули). Если возвращаться
на Chrome, этот флаг не использовать.

Проверка памяти:

```bash
free -m
ps -eo rss,args | grep efir-broadcaster.py | grep -v grep
tail -5 /var/log/efir-watchdog.log   # строка rss=...MB
```

### Сертификат

- `lego` 5.x: `/usr/local/bin/lego`, данные `/etc/lego` (права 700)
- Проверка/продление: `cert-renew.sh` (`lego run`, HTTP-01, порт 80,
  продление за 30 дней)
- Установка нового сертификата: `cert-hook.sh` (кладёт `.crt/.key/.pfx`
  в мост, перезапускает `mumblebridge` и `efir-broadcaster`)
- Проброс **TCP 80 → этот сервер:80** на роутере.
- Крючок установки проверялся вручную: PFX пересобирается, службы поднимаются.

## Как это использует сайт

- Кнопка «Эфир» → `wss://radio.example.org:64739/listen?channel=<канал>`
- Каналы: `3_Repiter` (R3), `6_Repiter` (R6), `9ка Самара`, `Весь_Эфир`
- Формат: PCM s16le, 24 кГц, моно
- Выбор канала на сайте уходит мосту сообщением `{"type":"channel"}`,
  вещатель переходит в нужный канал Mumble. Канал общий для всех слушателей.
- Веб-клиент Mumble: `https://radio.example.org:64739/index.html?mini=1`
- Icecast проксируется как `https://radio.example.org:64739/icecast/stream.mp3`
- Страница `/live/` встраивается на любой сайт через `<iframe>`
  (см. `embed/README.md`).

## Полезные команды

```bash
systemctl status mumblebridge efir-broadcaster efir-watchdog.timer efir-cert-renew.timer
journalctl -u efir-broadcaster -n 50 --no-pager
tail -20 /var/log/efir-watchdog.log
curl -k https://127.0.0.1:64739/health
systemctl restart efir-broadcaster
systemctl start efir-cert-renew        # проверить продление вручную
```

Признак нормы в `/health`:

```json
"broadcast":{"active":true,"listeners":N,"sampleRate":24000,"channels":1,...}
```

Если `active:false` — вещатель не в Mumble: `systemctl restart efir-broadcaster`
и смотреть `journalctl -u efir-broadcaster -n 50 --no-pager`.

## История

- 10.12.2026 — «Эфир» полностью перенесён с Windows-ПК на Ubuntu:
  Chrome, вещатель, сторож, автопродление сертификата. Причина простоя:
  на Ubuntu был только мост без вещателя.
- 10.12.2026 — после перезагрузки сервер получил другой адрес по DHCP и
  эфир пропал; адрес переведён на статический, проверено, что все службы
  поднимаются сами.
- 10.12.2026 — проверены снаружи порт 64739 и порт 80, продление
  сертификата (staging) и крючок установки сертификата в мост.
- 10.12.2026 — оптимизация: лимиты Chrome, отключены лишние службы,
  сторож следит за памятью вещателя и раз в сутки чистит кэш и мусор.
- 10.12.2026 — Chrome-вещатель заменён на Python/pymumble: память
  1.2 ГБ → 50 МБ, звук и переключение каналов проверены. Chrome-служба
  оставлена как резерв.
- 10.12.2026 — на сервере создана резервная копия решения (скрипты, юниты,
  vendor, README и эта документация).
- 21.12.2026 — исходники моста v1.7 (с прокси Icecast и MP3-релея),
  вещателя, сторожа и автопродления сертификата обезличены и опубликованы
  в этом репозитории.
