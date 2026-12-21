/*
 * Страница слушателя прямого эфира «Дивизион 63».
 *
 * Мост отдаёт звук по WebSocket /listen в виде PCM: 24 кГц, моно,
 * знаковые 16 бит little-endian. Здесь он собирается в AudioBuffer
 * и проигрывается по расписанию — без MediaSource и кодеков, поэтому
 * страница работает в любом браузере с Web Audio.
 */
(function () {
  'use strict';

  var SAMPLE_RATE = 24000;
  var LOOKAHEAD = 0.22;
  var MAX_DRIFT = 1.2;
  var STORAGE_VOLUME = 'dvz.live.volume.v1';
  var STORAGE_MUTED = 'dvz.live.muted.v1';

  var els = {
    pill: document.getElementById('live-pill'),
    pillText: document.getElementById('live-pill-text'),
    caption: document.getElementById('live-caption'),
    start: document.getElementById('live-start'),
    toggle: document.getElementById('live-toggle'),
    toggleText: document.getElementById('live-toggle-text'),
    mute: document.getElementById('live-mute'),
    volume: document.getElementById('live-volume'),
    listeners: document.getElementById('live-listeners'),
    listenersLabel: document.getElementById('live-listeners-label'),
    toast: document.getElementById('live-toast')
  };

  var socket = null;
  var context = null;
  var gain = null;
  var nextTime = 0;
  var playing = false;
  var paused = false;
  var muted = false;
  var volume = 1;
  var streamActive = false;
  var reconnectTimer = 0;
  var reconnectAttempts = 0;
  var toastTimer = 0;

  /* ── Настройки звука ─────────────────────────────────── */

  try {
    var savedVolume = window.localStorage.getItem(STORAGE_VOLUME);
    if (savedVolume !== null) {
      var parsed = Number(savedVolume);
      if (isFinite(parsed)) volume = Math.max(0, Math.min(100, parsed)) / 100;
    }
    muted = window.localStorage.getItem(STORAGE_MUTED) === '1';
  } catch (error) {
    /* приватный режим */
  }

  if (els.volume) els.volume.value = String(Math.round(volume * 100));

  function saveSound() {
    try {
      window.localStorage.setItem(STORAGE_VOLUME, String(Math.round(volume * 100)));
      window.localStorage.setItem(STORAGE_MUTED, muted ? '1' : '0');
    } catch (error) {
      /* ничего не сохраняем */
    }
  }

  function applyGain() {
    if (!gain) return;
    gain.gain.value = (muted || paused || !playing) ? 0 : volume;
  }

  function updateControls() {
    if (els.mute) {
      els.mute.setAttribute('aria-pressed', muted ? 'true' : 'false');
      els.mute.setAttribute('aria-label', muted ? 'Включить звук' : 'Выключить звук');
      els.mute.title = muted ? 'Включить звук' : 'Выключить звук';
    }

    if (els.toggle) {
      var showPlay = !playing || paused;
      els.toggle.setAttribute('aria-pressed', showPlay ? 'true' : 'false');
    }

    if (els.toggleText) {
      els.toggleText.textContent = !playing ? 'Слушать' : (paused ? 'Продолжить' : 'Пауза');
    }

    if (els.volume) els.volume.value = String(Math.round(volume * 100));

    applyGain();
  }

  function ensureAudio() {
    if (context) return true;

    var Ctx = window.AudioContext || window.webkitAudioContext;

    if (!Ctx) {
      toast('Браузер не поддерживает Web Audio.');
      return false;
    }

    try {
      context = new Ctx();
      gain = context.createGain();
      gain.gain.value = 0;
      gain.connect(context.destination);
      return true;
    } catch (error) {
      toast('Не удалось включить звук: ' + error.message);
      return false;
    }
  }

  function showStart() {
    if (!els.start) return;

    els.start.hidden = false;
    if (els.toggle) els.toggle.disabled = true;
  }

  function hideStart() {
    if (!els.start) return;

    els.start.hidden = true;
    if (els.toggle) els.toggle.disabled = false;
  }

  function markPlaying() {
    playing = true;
    paused = false;
    nextTime = 0;
    hideStart();
    updateControls();
  }

  function activate() {
    if (!ensureAudio()) return;

    if (context.state === 'running') {
      markPlaying();
      return;
    }

    var resume = context.resume();

    if (resume && resume.then) {
      resume.then(function () {
        if (context.state === 'running') markPlaying();
        else showStart();
      }, function () {
        showStart();
      });
    } else if (context.state === 'running') {
      markPlaying();
    } else {
      showStart();
    }
  }

  function attemptAutoplay() {
    if (!ensureAudio()) return;

    if (context.state === 'running') {
      markPlaying();
      return;
    }

    try {
      var resume = context.resume();

      if (resume && resume.then) {
        resume.then(function () {
          if (context.state === 'running') markPlaying();
        }, function () {
          /* браузер ждёт жест */
        });
      }
    } catch (error) {
      /* браузер ждёт жест */
    }

    window.setTimeout(function () {
      if (!playing || !context || context.state !== 'running') showStart();
    }, 400);
  }

  /* ── Состояние и сообщения ───────────────────────────── */

  function setPill(tone, text) {
    if (els.pill) els.pill.dataset.tone = tone;
    if (els.pillText) els.pillText.textContent = text;
  }

  function setCaption(text) {
    if (els.caption) els.caption.textContent = text;
  }

  function setStreamActive(active) {
    streamActive = active;
    document.body.dataset.live = active ? 'true' : 'false';

    if (active) {
      setPill('live', 'В эфире');
      setCaption('Трансляция идёт. Звук из канала «Весь_Эфир».');
    } else {
      setPill('idle', 'Эфир не идёт');
      setCaption('Мост на связи, но трансляция ещё не началась.');
    }

    if (active && !playing) showStart();
  }

  function pluralListeners(count) {
    var tail = count % 100;
    if (tail >= 11 && tail <= 14) return 'слушателей';

    var last = count % 10;
    if (last === 1) return 'слушатель';
    if (last >= 2 && last <= 4) return 'слушателя';
    return 'слушателей';
  }

  function updateListeners(value) {
    if (typeof value !== 'number') return;

    if (els.listeners) els.listeners.textContent = String(value);
    if (els.listenersLabel) els.listenersLabel.textContent = pluralListeners(value);
  }

  function toast(message) {
    if (!els.toast) return;

    els.toast.textContent = message;
    els.toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      els.toast.hidden = true;
    }, 4200);
  }

  /* ── Воспроизведение PCM ─────────────────────────────── */

  function playPcm(buffer) {
    if (!playing || !context || context.state !== 'running' || !gain) return;
    if (!buffer || buffer.byteLength < 2 || buffer.byteLength % 2 !== 0) return;

    var samples = new Int16Array(buffer);
    if (samples.length === 0) return;

    var audioBuffer;

    try {
      audioBuffer = context.createBuffer(1, samples.length, SAMPLE_RATE);
    } catch (error) {
      return;
    }

    var data = audioBuffer.getChannelData(0);

    for (var i = 0; i < samples.length; i += 1) {
      data[i] = samples[i] / 32768;
    }

    var source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(gain);

    var now = context.currentTime;

    // Первый пакет или провал сети: начинаем с небольшим запасом.
    if (nextTime < now + 0.05 || nextTime > now + MAX_DRIFT) {
      nextTime = now + LOOKAHEAD;
    }

    source.start(nextTime);
    nextTime += audioBuffer.duration;

    source.onended = function () {
      try { source.disconnect(); } catch (error) { }
    };
  }

  /* ── WebSocket ───────────────────────────────────────── */

  function listenUrl() {
    var proto = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
    var host = window.location.host || '127.0.0.1:64739';
    return proto + host + '/listen';
  }

  function scheduleReconnect() {
    window.clearTimeout(reconnectTimer);
    reconnectAttempts += 1;

    var delay = Math.min(12000, 1500 * reconnectAttempts);

    reconnectTimer = window.setTimeout(function () {
      connect();
    }, delay);
  }

  function connect() {
    if (socket) return;

    var ws;

    try {
      ws = new WebSocket(listenUrl());
    } catch (error) {
      setPill('error', 'Нет связи');
      scheduleReconnect();
      return;
    }

    socket = ws;
    ws.binaryType = 'arraybuffer';

    ws.onopen = function () {
      reconnectAttempts = 0;
      setPill('wait', 'Подключение…');
      setCaption('Мост на связи, ждём звук эфира.');
    };

    ws.onmessage = function (event) {
      if (typeof event.data === 'string') {
        var message;

        try {
          message = JSON.parse(event.data);
        } catch (error) {
          return;
        }

        if (message.type === 'stream') {
          setStreamActive(true);
        } else if (message.type === 'idle') {
          setStreamActive(false);
        } else if (message.type === 'listeners') {
          updateListeners(message.count);
        } else if (message.type === 'error') {
          setPill('error', 'Ошибка');
          toast(message.message || 'Мост сообщил об ошибке.');
        }

        return;
      }

      if (event.data instanceof ArrayBuffer) {
        if (!streamActive) setStreamActive(true);
        playPcm(event.data);
      }
    };

    ws.onerror = function () {
      setPill('error', 'Нет связи');
    };

    ws.onclose = function () {
      if (socket === ws) socket = null;
      setPill('error', 'Нет связи');
      setCaption('Переподключаемся к мосту клуба…');
      document.body.dataset.live = 'false';
      scheduleReconnect();
    };
  }

  /* ── События ─────────────────────────────────────────── */

  if (els.start) {
    els.start.addEventListener('click', function () {
      activate();
    });
  }

  if (els.toggle) {
    els.toggle.addEventListener('click', function () {
      if (!playing) {
        activate();
        return;
      }

      paused = !paused;
      updateControls();
    });
  }

  if (els.mute) {
    els.mute.addEventListener('click', function () {
      muted = !muted;
      saveSound();
      updateControls();
    });
  }

  if (els.volume) {
    els.volume.addEventListener('input', function () {
      volume = Math.max(0, Math.min(100, Number(els.volume.value))) / 100;
      if (volume > 0) muted = false;
      saveSound();
      updateControls();
    });
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;

    if (!socket) connect();

    if (playing && context && context.state === 'suspended') {
      context.resume().then(function () {
        if (context.state === 'running') {
          nextTime = 0;
        } else {
          showStart();
        }
      }, function () {
        showStart();
      });
    }
  });

  window.addEventListener('pagehide', function () {
    window.clearTimeout(reconnectTimer);
    if (socket) {
      try { socket.close(); } catch (error) { }
    }
  });

  /* ── Медиа-сессия ────────────────────────────────────── */

  if ('mediaSession' in navigator) {
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: 'Прямой эфир · Весь_Эфир',
        artist: 'Дивизион 63 · Самара',
        album: 'Mumble',
        artwork: [
          { src: '../assets/icon.svg', sizes: '512x512', type: 'image/svg+xml' }
        ]
      });

      navigator.mediaSession.setActionHandler('play', function () { activate(); });
      navigator.mediaSession.setActionHandler('pause', function () {
        if (playing && !paused) {
          paused = true;
          updateControls();
        }
      });
    } catch (error) {
      /* метаданные необязательны */
    }
  }

  /* ── Старт ───────────────────────────────────────────── */

  updateControls();
  setStreamActive(false);
  setPill('wait', 'Подключение…');
  connect();
  attemptAutoplay();
}());
