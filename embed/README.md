# Встраивание радио на сайты

Мост MumbleBridge отдаёт несколько способов встроить эфир из Mumble на
любую страницу. Замените `radio.example.org` на адрес своего моста
(и `64739` — на свой порт, если меняли).

## 1. Готовый плеер в `<iframe>` (рекомендуется)

Страница `/live/` уже содержит плеер: подключается к `wss://<хост>/listen`
по WebSocket, собирает PCM в AudioBuffer, играет через Web Audio, умеет
паузу, громкость, mute, переподключение и показывает число слушателей.
Достаточно вставить iframe:

```html
<iframe src="https://radio.example.org:64739/live/"
        title="Прямой эфир · Дивизион 63"
        width="100%" height="460"
        style="border:0;border-radius:16px;max-width:720px"
        loading="lazy" allow="autoplay">
</iframe>
```

Звук включается после клика по кнопке внутри плеера (политика автозапуска
браузеров). Канал по умолчанию — «Весь_Эфир»; если нужно переключать канал
извне, используйте свой плеер на WebSocket (см. ниже) или параметр
`?channel=<имя>` у `/listen` / `/publish` / `/control`.

## 2. Только звук через `<audio>`

Если нужен собственный дизайн кнопки, проще всего взять MP3-поток через
TLS-прокси моста:

```html
<audio controls preload="none"
       src="https://radio.example.org:64739/icecast/stream.mp3"
       style="width:100%;max-width:420px">
  Ваш браузер не поддерживает аудио.
</audio>
```

`/icecast/stream.mp3` — это прокси моста на внешний Icecast
(`http://radio.example.org:8000/stream.mp3`), отдаваемый по HTTPS, чтобы
не было mixed content на HTTPS-странице. Прокси не перекодирует поток.

Если рядом с мостом запущен локальный MP3-релей на `127.0.0.1:64740`,
тот же поток доступен как:

```
https://radio.example.org:64739/stream.mp3
```

(а также `/stream`, `/radio/stream.mp3`; страница плеера — `/radio/`,
статус — `/status.json`). Если релей не запущен, эти пути отвечают
`502 Bad Gateway`; отключаются флагом `--no-relay`.

## 3. Свой плеер на WebSocket

Для полного контроля над интерфейсом подключитесь к мосту напрямую:

```js
const ws = new WebSocket('wss://radio.example.org:64739/listen?channel=Весь_Эфир');
ws.binaryType = 'arraybuffer';

ws.onmessage = (event) => {
  if (typeof event.data === 'string') {
    const msg = JSON.parse(event.data);
    // msg.type: "stream" | "idle" | "listeners" | "error"
    // stream: { format: "pcm-s16le", sampleRate: 24000, channels: 1, channel }
    // listeners: { count }
    return;
  }
  // event.data — ArrayBuffer с PCM s16le, 24 кГц, моно (по ~960 байт = 20 мс)
};
```

- Канал задаётся параметром `?channel=<имя>` — мост запоминает его и
  пересылает вещателю `{"type":"channel","channel":"<имя>"}`.
- Один вещатель на мост; слушателей — до `--max-connections` (по умолчанию
  200). Если вещатель не подключён, мост пришлёт `{"type":"idle"}`.
- Готовая реализация разбора PCM и планировщика воспроизведения —
  в `live/live.js` (его можно взять за основу).

## 4. Проверка

```bash
curl -k https://radio.example.org:64739/health
```

В ответе должно быть `"secure": true` и
`"broadcast": {"active": true, ...}`. Если `active=false`, вещатель не
подключён к Mumble — перезапустите `efir-broadcaster` (см. `server/README.md`).

---

Пример готовой страницы — `embed/player.html`: откройте его в браузере
или разместите у себя, заменив адрес моста.
