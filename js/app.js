/*
 * «Дивизион 63 · Mumble» — самостоятельное приложение онлайн-эфира.
 *
 * Приложение статическое: клиент mumble-web лежит рядом в client/.
 * Единственное, что нельзя сделать из браузера, — открыть TCP к Mumble,
 * поэтому живой звук идёт через WebSocket-мост (локальный MumbleBridge.exe
 * или опубликованный wss://-шлюз).
 */
(function () {
  'use strict';

  var APP = window.DIVIZION_MUMBLE || {};
  var BOOT = window.__DIVZ_CLIENT || {};

  var STORAGE = {
    gateway: 'dvz.mumble.gateway.v1',
    guest: 'dvz.mumble.guest.v1',
    channel: 'dvz.mumble.channel.v1',
    newGuest: 'dvz.mumble.newguest.v1',
    volume: 'dvz.mumble.volume.v1',
    muted: 'dvz.mumble.muted.v1',
    broadcastAuto: 'dvz.mumble.broadcastAuto.v1'
  };

  var els = {};
  var state = 'idle';
  var ui = null;
  var gateway = null;
  var guest = '';
  var channel = APP.channel || 'Весь_Эфир';
  var newGuest = true;
  var customGuest = '';
  var pollTimer = 0;
  var connectedAt = 0;
  var joinRequestedAt = 0;
  var joinAttempts = 0;
  var bridgeProbe = { status: 'unknown', at: 0, data: null, error: '' };
  var retriedGuest = false;
  var toastTimer = 0;
  var probeTimer = 0;
  var unlockButton = null;
  var audioCheckTimer = 0;
  var autoBroadcast = false;
  var autostart = false;
  var controlTimer = 0;
  var bridgeLan = [];
  var bridgePort = 0;
  var broadcastWs = null;
  var broadcastMode = 'idle';
  var broadcastListeners = 0;
  var broadcastWanted = false;
  var broadcastRetryTimer = 0;
  var broadcastCaptureTimer = 0;
  var broadcastRetryCount = 0;
  var broadcastUrl = '';

  function $(id) {
    return document.getElementById(id);
  }

  function cacheEls() {
    [
      'bridge-pill', 'bridge-pill-text', 'conn-state', 'conn-state-text', 'guest-chip',
      'player', 'stage', 'stage-start', 'stage-loading', 'stage-error', 'stage-body',
      'listen-start', 'listen-cta', 'check-bridge', 'hero-settings', 'start-hint',
      'loading-title', 'loading-text', 'loading-guest', 'connect-steps',
      'error-title', 'error-text', 'error-retry', 'error-settings', 'error-download',
      'live-badge', 'mute-btn', 'volume-input', 'volume-value',
      'disconnect-btn', 'channel-name', 'fact-server', 'fact-channel', 'fact-guest',
      'fact-gateway', 'mumble-link', 'copy-connection', 'download-mumble',
      'diag-log', 'diag-state', 'run-diagnostics', 'reset-settings',
      'settings-open', 'settings-dialog', 'settings-form', 'settings-close',
      'settings-cancel', 'settings-save', 'settings-test', 'gateway-input',
      'guest-input', 'channel-input', 'new-guest-input', 'toast',
      'broadcast-toggle', 'broadcast-copy', 'broadcast-open', 'broadcast-auto',
      'broadcast-note', 'broadcast-state', 'broadcast-listeners', 'broadcast-listeners-label',
      'broadcast-url',
      'broadcast-port', 'broadcast-scope', 'broadcast-public', 'broadcast-public-url'
    ].forEach(function (id) {
      els[id] = $(id);
    });
  }

  /* ── Утилиты ─────────────────────────────────────────── */

  function readStore(key, fallback) {
    try {
      var value = window.localStorage.getItem(key);
      return value === null ? fallback : value;
    } catch (error) {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch (error) {
      /* приватный режим */
    }
  }

  function removeStore(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (error) {
      /* приватный режим */
    }
  }

  function queryValue(name) {
    try {
      var params = new URLSearchParams(window.location.search);
      return params.has(name) ? params.get(name) : null;
    } catch (error) {
      return null;
    }
  }

  function queryEnabled(value) {
    if (value === null) return false;
    var text = String(value).trim().toLowerCase();
    return text === '' || text === '1' || text === 'true' || text === 'yes' || text === 'on';
  }

  function normalizeName(value) {
    return String(value || '')
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function makeGuest() {
    if (typeof BOOT.makeGuest === 'function') return BOOT.makeGuest();
    var n = Math.floor(Math.random() * 99) + 1;
    return 'web' + (n < 10 ? '0' + n : String(n));
  }

  function toast(message, tone) {
    if (!els.toast) return;

    els.toast.textContent = message;
    els.toast.dataset.tone = tone || 'info';
    els.toast.hidden = false;

    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      els.toast.hidden = true;
    }, 4200);
  }

  function setState(next) {
    state = next;
    document.documentElement.setAttribute('data-mumble-state', next);

    var map = {
      idle: { text: 'Не подключён', tone: 'idle' },
      connecting: { text: 'Подключение…', tone: 'wait' },
      live: { text: 'В эфире', tone: 'live' },
      error: { text: 'Нет связи', tone: 'error' }
    };
    var info = map[next] || map.idle;

    if (els['conn-state-text']) els['conn-state-text'].textContent = info.text;
    if (els['conn-state']) els['conn-state'].dataset.tone = info.tone;

    if (els['live-badge']) els['live-badge'].hidden = next !== 'live';
    if (els['disconnect-btn']) els['disconnect-btn'].hidden = next !== 'live' && next !== 'connecting';
    if (els['guest-chip']) els['guest-chip'].hidden = next === 'idle' || next === 'error';

    refreshBroadcastUi();
  }

  function showOverlay(which) {
    if (els['stage-start']) els['stage-start'].hidden = which !== 'start';
    if (els['stage-loading']) els['stage-loading'].hidden = which !== 'loading';
    if (els['stage-error']) els['stage-error'].hidden = which !== 'error';
  }

  function setStep(name, stepState) {
    var item = els['connect-steps']
      ? els['connect-steps'].querySelector('[data-step="' + name + '"]')
      : null;
    if (!item) return;

    if (stepState) item.setAttribute('data-state', stepState);
    else item.removeAttribute('data-state');
  }

  function resetSteps() {
    ['client', 'bridge', 'channel'].forEach(function (name) {
      setStep(name, '');
    });
  }

  /* ── Мост ────────────────────────────────────────────── */

  function parseGateway(raw) {
    var value = String(raw || '').trim();
    if (!value) return null;

    if (!/^wss?:\/\//i.test(value)) {
      var secure = window.location.protocol === 'https:';
      value = (secure ? 'wss://' : 'ws://') + value;
    }

    try {
      var url = new URL(value);
      if (!url.port) url.port = url.protocol === 'wss:' ? '443' : '80';

      return {
        raw: String(raw).trim(),
        url: url.href,
        host: url.hostname,
        port: url.port,
        secure: url.protocol === 'wss:',
        path: url.pathname || '/'
      };
    } catch (error) {
      return null;
    }
  }

  function isLocalGateway(value) {
    if (!value) return false;

    var host = String(value.host || '').toLowerCase();

    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') {
      return true;
    }

    // Частные адреса — мост в локальной сети, даже если открыт по IP.
    if (/^10\./.test(host)) return true;
    if (/^192\.168\./.test(host)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
    if (/^169\.254\./.test(host)) return true;

    return false;
  }

  function gatewayLabel(value) {
    if (!value) return 'не задан';
    return value.host + (value.port ? ':' + value.port : '');
  }

  function healthUrl(value) {
    return (value.secure ? 'https://' : 'http://') + value.host + ':' + value.port + '/health';
  }

  function fetchWithTimeout(url, timeout, mode) {
    if (!window.fetch) return Promise.reject(new Error('fetch не поддерживается'));

    var controller = null;
    var timer = 0;

    if (window.AbortController) {
      controller = new AbortController();
      timer = window.setTimeout(function () {
        controller.abort();
      }, timeout);
    }

    var options = {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      mode: mode || 'cors'
    };
    if (controller) options.signal = controller.signal;

    return window.fetch(url, options).then(function (response) {
      window.clearTimeout(timer);
      return response;
    }, function (error) {
      window.clearTimeout(timer);
      throw error;
    });
  }

  function probeGateway(value, timeout) {
    if (!value) {
      return Promise.resolve({ status: 'error', error: 'Адрес моста не задан.' });
    }

    // С HTTPS-страницы нельзя проверять HTTP-health: браузер заблокирует запрос.
    if (window.location.protocol === 'https:' && !value.secure) {
      return Promise.resolve({
        status: 'unknown',
        error: 'HTTP-проверка недоступна со страницы HTTPS.'
      });
    }

    var url = healthUrl(value);
    var wait = timeout || 3200;

    function failure(error) {
      var reason = error && error.name === 'AbortError'
        ? 'Мост не ответил за ' + Math.round(wait / 1000) + ' с.'
        : (error && error.message) || 'Мост недоступен.';

      // CORS может быть закрыт, хотя сам мост работает. Пробуем «глухую» проверку.
      if (error && error.name === 'AbortError') {
        return { status: 'error', error: reason, url: url };
      }

      return fetchWithTimeout(url, Math.min(wait, 2500), 'no-cors').then(function () {
        return {
          status: 'unknown',
          error: 'Мост отвечает, но не отдаёт CORS-заголовки для /health.',
          url: url
        };
      }).catch(function () {
        return { status: 'error', error: reason, url: url };
      });
    }

    return fetchWithTimeout(url, wait).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json().catch(function () {
        return {};
      });
    }).then(function (data) {
      return { status: 'ok', data: data, url: url };
    }).catch(failure);
  }

  function setBridgePill(result) {
    if (!els['bridge-pill'] || !els['bridge-pill-text']) return;

    if (result && result.status === 'ok' && result.data) {
      if (result.data.lan && result.data.lan.length) {
        bridgeLan = result.data.lan.slice(0, 4);
      }
      if (result.data.port) {
        bridgePort = Number(result.data.port) || 0;
      }
    }

    if (result.status === 'ok') {
      els['bridge-pill'].dataset.tone = 'ok';
      els['bridge-pill-text'].textContent = 'Мост на связи';
      els['bridge-pill'].title = gatewayLabel(gateway) + ' · Mumble ' +
        ((result.data && result.data.mumble && result.data.mumble.host) || APP.mumble.host);
    } else if (result.status === 'error') {
      els['bridge-pill'].dataset.tone = 'error';
      els['bridge-pill-text'].textContent = isLocalGateway(gateway) ? 'Мост не запущен' : 'Мост недоступен';
      els['bridge-pill'].title = result.error || '';
    } else {
      els['bridge-pill'].dataset.tone = 'wait';
      els['bridge-pill-text'].textContent = 'Мост: ' + gatewayLabel(gateway);
      els['bridge-pill'].title = result.error || '';
    }

    refreshBroadcastUi();
  }

  function refreshGatewayUI() {
    var label = gatewayLabel(gateway);

    if (els['fact-gateway']) els['fact-gateway'].textContent = label;
    if (els['start-hint']) {
      var hint = els['start-hint'].querySelector('[data-gateway]');
      if (hint) hint.textContent = label;
    }
    document.querySelectorAll('[data-gateway]').forEach(function (node) {
      if (node.closest && node.closest('#start-hint')) return;
      node.textContent = label;
    });
  }

  /* ── Трансляция в сеть ───────────────────────────────── */

  function preferredLanAddress() {
    var best = '';

    for (var i = 0; i < bridgeLan.length; i += 1) {
      var address = bridgeLan[i];

      if (address.indexOf('192.168.') === 0) return address;
      if (!best && address.indexOf('10.') === 0) best = address;
      if (!best && /^172\.(1[6-9]|2\d|3[01])\./.test(address)) best = address;
    }

    return best || bridgeLan[0] || '';
  }

  function livePageUrl() {
    if (!gateway) return '';

    var scheme = gateway.secure ? 'https' : 'http';
    var host = gateway.host;
    var port = gateway.port;

    if (isLocalGateway(gateway)) {
      var loopback = host === 'localhost' || host === '::1' || host === '[::1]' || host === '127.0.0.1';

      if (loopback) {
        var lan = preferredLanAddress();
        host = lan || '127.0.0.1';
      }

      if (bridgePort) port = String(bridgePort);
    }

    var suffix = (scheme === 'https' && port === '443') || (scheme === 'http' && port === '80')
      ? ''
      : ':' + port;

    return scheme + '://' + host + suffix + '/live/';
  }

  function broadcastSocketUrl() {
    if (!gateway) return '';

    return (gateway.secure ? 'wss://' : 'ws://') + gateway.host + ':' + gateway.port +
      '/publish?rate=24000&ch=1&channel=' + encodeURIComponent(channel || 'Весь_Эфир') +
      '&name=' + encodeURIComponent(guest || 'web');
  }

  function setBroadcastMode(mode) {
    broadcastMode = mode;
    updateBroadcastModeUi();
    updateBroadcastNote();
  }

  function pluralListeners(count) {
    var tail = count % 100;
    if (tail >= 11 && tail <= 14) return 'слушателей';

    var last = count % 10;
    if (last === 1) return 'слушатель';
    if (last >= 2 && last <= 4) return 'слушателя';
    return 'слушателей';
  }

  function updateBroadcastListeners() {
    if (els['broadcast-listeners']) {
      els['broadcast-listeners'].textContent = String(broadcastListeners);
    }

    if (els['broadcast-listeners-label']) {
      els['broadcast-listeners-label'].textContent = pluralListeners(broadcastListeners);
    }
  }

  function updateBroadcastModeUi() {
    var labels = {
      idle: { tone: 'idle', text: 'Не транслируется' },
      connecting: { tone: 'wait', text: 'Подключаем мост…' },
      active: { tone: 'live', text: 'Трансляция идёт' },
      error: { tone: 'error', text: 'Ошибка трансляции' }
    };
    var info = labels[broadcastMode] || labels.idle;

    if (els['broadcast-state']) {
      els['broadcast-state'].dataset.tone = info.tone;
      els['broadcast-state'].textContent = info.text;
    }

    updateBroadcastListeners();

    var toggle = els['broadcast-toggle'];
    if (toggle) {
      var running = broadcastMode === 'active' || broadcastMode === 'connecting';
      toggle.disabled = !running && state !== 'live';
      toggle.textContent = running ? 'Остановить трансляцию' : 'Включить трансляцию';
      toggle.classList.toggle('btn-danger-ghost', running);
      toggle.classList.toggle('btn-primary', !running);
    }
  }

  function updateBroadcastNote() {
    if (!els['broadcast-note']) return;

    var port = gateway ? gateway.port : '64739';
    var text;

    if (state !== 'live' && broadcastMode !== 'active' && broadcastMode !== 'connecting') {
      text = 'Сначала подключитесь к эфиру — кнопка трансляции станет доступна.';
    } else if (isLocalGateway(gateway)) {
      text = 'Ссылка работает в локальной сети. Чтобы слушать из интернета, пробросьте ' +
        'TCP-порт ' + port + ' на этот компьютер в настройках роутера. ' +
        'Локальная громкость и mute на трансляцию не влияют.';
    } else {
      text = 'Ссылка доступна в интернете. Если страница не открывается, проверьте ' +
        'доступность моста и проброс порта на сервере.';
    }

    els['broadcast-note'].textContent = text;
  }

  function refreshBroadcastUi() {
    broadcastUrl = livePageUrl();

    if (els['broadcast-url']) els['broadcast-url'].textContent = broadcastUrl || '—';
    if (els['broadcast-port']) els['broadcast-port'].textContent = gateway ? gateway.port : '—';
    if (els['broadcast-scope']) {
      els['broadcast-scope'].textContent = isLocalGateway(gateway) ? 'локальная сеть' : 'интернет';
    }

    if (els['broadcast-copy']) els['broadcast-copy'].disabled = !broadcastUrl;

    if (els['broadcast-open']) {
      if (broadcastUrl) {
        els['broadcast-open'].href = broadcastUrl;
        els['broadcast-open'].hidden = false;
      } else {
        els['broadcast-open'].hidden = true;
      }
    }

    if (els['broadcast-public']) {
      els['broadcast-public'].hidden = !isLocalGateway(gateway);
    }

    if (els['broadcast-auto']) els['broadcast-auto'].checked = autoBroadcast;

    updateBroadcastModeUi();
    updateBroadcastNote();
  }

  function sendBroadcastChunk(pcm) {
    var ws = broadcastWs;
    if (!ws || ws.readyState !== 1) return;

    // Медленный канал: лучше потерять пакет, чем копить задержку.
    if (ws.bufferedAmount > 262144) return;

    try {
      ws.send(pcm);
    } catch (error) {
      /* мост уже закрылся */
    }
  }

  function startBroadcastCapture(attempt) {
    window.clearTimeout(broadcastCaptureTimer);

    if (!broadcastWanted) return;

    if (typeof window.__dvzCaptureStart !== 'function') {
      if (attempt < 20) {
        broadcastCaptureTimer = window.setTimeout(function () {
          startBroadcastCapture(attempt + 1);
        }, 250);
      } else {
        failBroadcast('Клиент Mumble не поддерживает захват звука.');
      }
      return;
    }

    var started = false;

    try {
      started = window.__dvzCaptureStart(sendBroadcastChunk);
    } catch (error) {
      started = false;
    }

    if (started) return;

    if (attempt < 40) {
      broadcastCaptureTimer = window.setTimeout(function () {
        startBroadcastCapture(attempt + 1);
      }, 250);
    } else {
      failBroadcast('Не удалось получить звук из Mumble. Переподключитесь к эфиру.');
    }
  }

  function stopBroadcastCapture() {
    window.clearTimeout(broadcastCaptureTimer);
    broadcastCaptureTimer = 0;

    if (typeof window.__dvzCaptureStop === 'function') {
      try {
        window.__dvzCaptureStop();
      } catch (error) {
        /* захват уже остановлен */
      }
    }
  }

  function closeBroadcastSocket() {
    var ws = broadcastWs;
    broadcastWs = null;

    if (!ws) return;

    try {
      ws.close(1000, 'stop');
    } catch (error) {
      /* соединение уже закрыто */
    }
  }

  function scheduleBroadcastRetry() {
    window.clearTimeout(broadcastRetryTimer);

    if (!broadcastWanted || state !== 'live') return;

    broadcastRetryCount += 1;

    if (broadcastRetryCount > 6) {
      broadcastWanted = false;
      setBroadcastMode('error');
      toast('Не удалось возобновить трансляцию. Проверьте мост и включите её снова.', 'error');
      return;
    }

    setBroadcastMode('connecting');

    broadcastRetryTimer = window.setTimeout(function () {
      startBroadcast(true);
    }, Math.min(8000, 800 * broadcastRetryCount));
  }

  function startBroadcast(silent) {
    if (broadcastWs) return;

    if (state !== 'live') {
      if (!silent) toast('Сначала подключитесь к эфиру.');
      return;
    }

    if (!gateway) {
      if (!silent) openSettings();
      return;
    }

    var ws;

    try {
      ws = new WebSocket(broadcastSocketUrl());
    } catch (error) {
      failBroadcast('Не удалось открыть канал трансляции.', String(error && error.message || error));
      return;
    }

    broadcastWanted = true;
    broadcastWs = ws;
    broadcastListeners = 0;
    setBroadcastMode('connecting');

    ws.binaryType = 'arraybuffer';

    ws.onopen = function () {
      if (broadcastWs !== ws) return;

      broadcastRetryCount = 0;
      broadcastListeners = 0;
      setBroadcastMode('active');
      startBroadcastCapture(0);

      if (!silent) toast('Трансляция включена. Ссылка для слушателей готова.', 'ok');
    };

    ws.onmessage = function (event) {
      if (broadcastWs !== ws || typeof event.data !== 'string') return;

      var message;

      try {
        message = JSON.parse(event.data);
      } catch (error) {
        return;
      }

      if (message.type === 'listeners') {
        broadcastListeners = Number(message.count) || 0;
        updateBroadcastListeners();
      } else if (message.type === 'channel') {
        applyControlChannel(message.channel);
      } else if (message.type === 'error') {
        failBroadcast('Мост отклонил трансляцию.', message.message || '');
      }
    };

    ws.onclose = function () {
      if (broadcastWs !== ws) return;

      broadcastWs = null;
      broadcastListeners = 0;
      stopBroadcastCapture();

      if (broadcastWanted && state === 'live') {
        scheduleBroadcastRetry();
      } else {
        broadcastWanted = false;
        setBroadcastMode('idle');
      }
    };
  }

  function stopBroadcast(quiet) {
    broadcastWanted = false;
    broadcastRetryCount = 0;

    window.clearTimeout(broadcastRetryTimer);
    broadcastRetryTimer = 0;

    stopBroadcastCapture();
    closeBroadcastSocket();

    broadcastListeners = 0;
    setBroadcastMode('idle');

    if (!quiet) toast('Трансляция остановлена.');
  }

  function failBroadcast(title, detail) {
    broadcastWanted = false;
    broadcastRetryCount = 0;

    window.clearTimeout(broadcastRetryTimer);
    broadcastRetryTimer = 0;

    stopBroadcastCapture();
    closeBroadcastSocket();

    broadcastListeners = 0;
    setBroadcastMode('error');

    toast(detail ? title + ' ' + detail : title, 'error');
  }

  function copyBroadcastLink() {
    if (!broadcastUrl) return;

    copyText(broadcastUrl, function (ok) {
      toast(ok ? 'Ссылка скопирована: ' + broadcastUrl : 'Не удалось скопировать ссылку.', ok ? 'ok' : 'error');
    });
  }

  function resolvePublicAddress() {
    if (!window.fetch) {
      toast('Браузер не умеет узнать внешний адрес.', 'error');
      return;
    }

    var port = gateway ? String(gateway.port) : '64739';

    if (els['broadcast-public']) els['broadcast-public'].disabled = true;
    toast('Узнаём внешний адрес…');

    function finish() {
      if (els['broadcast-public']) els['broadcast-public'].disabled = false;
    }

    window.fetch('https://api.ipify.org?format=json', { cache: 'no-store' }).then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }).then(function (data) {
      var ip = data && data.ip;

      if (!ip) throw new Error('пустой ответ');

      var suffix = port === '80' ? '' : ':' + port;
      var url = 'http://' + ip + suffix + '/live/';

      if (els['broadcast-public-url']) {
        els['broadcast-public-url'].hidden = false;
        els['broadcast-public-url'].textContent = 'Внешний адрес: ' + url +
          '. Он заработает после проброса TCP-порта ' + port +
          ' на этот компьютер в настройках роутера.';
      }

      copyText(url, function (ok) {
        toast(ok ? 'Внешний адрес скопирован.' : 'Внешний адрес: ' + url, ok ? 'ok' : 'info');
      });

      finish();
    }, function () {
      if (els['broadcast-public-url']) {
        els['broadcast-public-url'].hidden = false;
        els['broadcast-public-url'].textContent =
          'Не удалось узнать внешний адрес: нет доступа к сервису определения IP.';
      }

      toast('Не удалось узнать внешний адрес.', 'error');
      finish();
    });
  }

  /* ── Гость, канал, ссылки ────────────────────────────── */

  function updateGuestUI() {
    if (els['guest-chip']) els['guest-chip'].textContent = guest;
    if (els['loading-guest']) els['loading-guest'].textContent = 'Гость: ' + guest;
    if (els['fact-guest']) els['fact-guest'].textContent = guest;
    updateMumbleLink();
  }

  function updateChannelUI() {
    if (els['channel-name']) els['channel-name'].textContent = channel;
    if (els['fact-channel']) els['fact-channel'].textContent = channel;
    document.querySelectorAll('[data-channel]').forEach(function (node) {
      node.textContent = channel;
    });
    updateMumbleLink();
  }

  function controlUrl() {
    if (!gateway) return '';
    return (gateway.secure ? 'https://' : 'http://') + gateway.host + ':' + gateway.port + '/control';
  }

  function applyControlChannel(next) {
    next = String(next || '').trim();
    if (!next) return;
    if (normalizeName(next) === normalizeName(channel)) return;

    channel = next;
    writeStore(STORAGE.channel, channel);
    updateChannelUI();

    if (state === 'live') {
      joinRequestedAt = 0;
      requestJoin();
      toast('Переключение на канал «' + channel + '»…');
    } else if (state === 'idle') {
      connect();
    }
  }

  function pollControl() {
    var url = controlUrl();
    if (!url || !window.fetch) return;

    fetchWithTimeout(url + '?t=' + Date.now(), 4000, 'cors').then(function (response) {
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    }).then(function (data) {
      if (!data || !data.channel) return;
      applyControlChannel(data.channel);
    }).catch(function () {
      /* мост может быть временно недоступен — повторим позже */
    });
  }

  function startControlWatch() {
    if (controlTimer) return;
    pollControl();
    controlTimer = window.setInterval(pollControl, 2500);
  }

  function mumbleUrl() {
    var server = APP.mumble || { host: 'mumble.example.org', port: 64738 };
    return 'mumble://' + encodeURIComponent(guest || 'web01') + '@' +
      server.host + ':' + server.port + '/' +
      encodeURIComponent(channel || 'Весь_Эфир') + '?version=1.2.0';
  }

  function updateMumbleLink() {
    if (!els['mumble-link']) return;
    els['mumble-link'].setAttribute('href', mumbleUrl());
  }

  function pickGuest() {
    if (newGuest || !customGuest) {
      guest = makeGuest();
    } else {
      guest = customGuest;
    }
    updateGuestUI();
    return guest;
  }

  /* ── Клиент mumble-web ───────────────────────────────── */

  function waitForUi(callback) {
    var tries = 0;

    (function attempt() {
      if (window.mumbleUi) {
        ui = window.mumbleUi;
        callback();
        return;
      }

      tries += 1;
      if (tries > 60) {
        showError('Клиент Mumble не загрузился.', 'Обновите страницу. Если ошибка повторяется, проверьте, что папка client/ лежит рядом с index.html.');
        return;
      }

      window.setTimeout(attempt, 250);
    }());
  }

  function configureDialog() {
    if (!ui) return;

    var dialog = ui.connectDialog;
    dialog.address(gateway.host);
    dialog.port(gateway.port);
    dialog.username(guest);
    dialog.password('');
    dialog.token('');
    dialog.joinOnly(true);
    ui.connectErrorDialog.hide();
    window.__dvzWsUrl = gateway.url;
  }

  function findChannel(node) {
    if (!node) return null;

    if (node.name && normalizeName(node.name()) === normalizeName(channel)) return node;

    var children = node.channels ? node.channels() : [];
    for (var i = 0; i < children.length; i += 1) {
      var found = findChannel(children[i]);
      if (found) return found;
    }

    return null;
  }

  function inTargetChannel() {
    if (!ui || !ui.thisUser()) return false;

    var me = ui.thisUser();
    if (!me.channel || !me.channel()) return false;

    return normalizeName(me.channel().name()) === normalizeName(channel);
  }

  function requestJoin() {
    if (!ui || !ui.root() || !ui.thisUser()) return;

    var target = findChannel(ui.root());
    if (!target) return;
    if (ui.thisUser().channel && ui.thisUser().channel() === target) return;

    joinRequestedAt = Date.now();
    joinAttempts += 1;

    try {
      ui.requestMove(ui.thisUser(), target);
    } catch (error) {
      if (window.console) window.console.warn('[mumble] join failed', error);
    }
  }

  /* ── Состояния ───────────────────────────────────────── */

  function connect() {
    if (state === 'connecting') return;

    if (state === 'live') {
      if (els.player && els.player.scrollIntoView) {
        els.player.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      toast('Вы уже в эфире. Чтобы переподключиться, нажмите «Отключиться».');
      return;
    }

    if (!gateway) {
      openSettings();
      toast('Сначала укажите адрес моста.');
      return;
    }

    waitForUi(function () {
      if (!gateway) {
        openSettings();
        return;
      }

      window.clearTimeout(pollTimer);
      window.clearTimeout(audioCheckTimer);
      removeUnlockButton();
      resetSteps();

      pickGuest();
      configureDialog();

      setState('connecting');
      showOverlay('loading');
      setStep('client', 'done');
      setStep('bridge', 'active');

      if (els['loading-title']) els['loading-title'].textContent = 'Подключаемся к эфиру…';
      if (els['loading-text']) {
        els['loading-text'].textContent = isLocalGateway(gateway)
          ? 'Проверяем мост и открываем канал «' + channel + '».'
          : 'Открываем канал «' + channel + '» через ' + gatewayLabel(gateway) + '.';
      }

      connectedAt = Date.now();
      joinRequestedAt = 0;
      joinAttempts = 0;
      retriedGuest = false;
      bridgeProbe = { status: 'unknown', at: Date.now(), data: null, error: '' };

      // Проверка моста идёт параллельно, чтобы быстрее показать понятную ошибку.
      probeGateway(gateway).then(function (result) {
        if (state !== 'connecting') return;
        bridgeProbe = result;
        setBridgePill(result);
      });

      try {
        // Вызов внутри обработчика клика: браузер разрешает создать AudioContext.
        ui.connectDialog.connect();
      } catch (error) {
        showError('Клиент не смог начать подключение.', String(error && error.message || error));
        return;
      }

      pollTimer = window.setInterval(tick, 300);
    });
  }

  function tick() {
    if (!ui) return;

    if (state === 'connecting' || state === 'live') {
      var errorDialog = ui.connectErrorDialog;

      if (errorDialog && errorDialog.visible && errorDialog.visible()) {
        handleClientError(errorDialog);
        return;
      }
    }

    if (state === 'connecting') {
      if (ui.thisUser()) {
        setStep('bridge', 'done');
        setStep('channel', 'active');
        if (els['loading-text']) {
          els['loading-text'].textContent = 'Соединение есть, входим в канал «' + channel + '».';
        }
      }

      if (ui.thisUser() && !inTargetChannel()) {
        if (!joinRequestedAt || Date.now() - joinRequestedAt > 3000) requestJoin();
      }

      if (inTargetChannel()) {
        goLive();
        return;
      }

      var elapsed = Date.now() - connectedAt;

      if (elapsed > 9000 && els['loading-text']) {
        els['loading-text'].textContent = 'Клиент загружен, ждём ответ сервера Mumble…';
      }

      if (elapsed > 17000 && els['loading-title']) {
        els['loading-title'].textContent = 'Ещё подключаемся…';
      }

      // Локальный мост не отвечает — не ждём полный таймаут.
      if (
        isLocalGateway(gateway) &&
        bridgeProbe.status === 'error' &&
        elapsed > 6000 &&
        !ui.thisUser()
      ) {
        failWithBridgeHint();
        return;
      }

      if (elapsed > (APP.connectTimeout || 30000)) {
        if (ui.thisUser()) {
          // Соединение есть, но канал не подтвердился. Не держим вечный спиннер.
          goLive(true);
        } else if (isLocalGateway(gateway)) {
          failWithBridgeHint();
        } else {
          showError(
            'Сервер эфира не ответил.',
            'Проверьте соединение с интернетом и адрес моста. Если мост локальный — запустите MumbleBridge.exe.'
          );
        }
      }

      return;
    }

    if (state === 'live') {
      if (!ui.thisUser()) {
        showError(
          'Соединение с эфиром прервано.',
          'Мост или сервер Mumble закрыл соединение. Нажмите «Повторить».'
        );
        return;
      }

      if (!inTargetChannel() && ui.root()) {
        if (!joinRequestedAt || Date.now() - joinRequestedAt > 4000) requestJoin();
      }
    }
  }

  function goLive(channelMissing) {
    window.clearInterval(pollTimer);
    pollTimer = 0;

    setState('live');
    showOverlay(null);
    setStep('bridge', 'done');
    setStep('channel', 'done');
    joinRequestedAt = 0;

    if (channelMissing) {
      toast('Соединение есть, но канал «' + channel + '» не найден. Вы в корне сервера.');
    }

    if (els['loading-guest']) els['loading-guest'].textContent = 'Гость: ' + guest;

    scheduleAudioCheck();

    if (autoBroadcast && !broadcastWs) {
      window.setTimeout(function () {
        if (state === 'live' && autoBroadcast && !broadcastWs) startBroadcast(true);
      }, 600);
    }
  }

  function scheduleAudioCheck() {
    window.clearTimeout(audioCheckTimer);
    audioCheckTimer = window.setTimeout(function () {
      if (state !== 'live') return;
      if (typeof window.__dvzAudioSuspended === 'function' && window.__dvzAudioSuspended()) {
        showUnlockButton();
      }
    }, 1200);
  }

  function showUnlockButton() {
    if (unlockButton) return;

    unlockButton = document.createElement('button');
    unlockButton.type = 'button';
    unlockButton.className = 'sound-unlock';
    unlockButton.textContent = 'Включить звук';
    unlockButton.addEventListener('click', function () {
      if (typeof window.__dvzResumeAudio === 'function') window.__dvzResumeAudio();
      removeUnlockButton();
      toast('Звук включён.');
    });

    if (els.stage) els.stage.appendChild(unlockButton);
  }

  function removeUnlockButton() {
    if (!unlockButton) return;
    unlockButton.remove();
    unlockButton = null;
  }

  function handleClientError(dialog) {
    var type = dialog.type ? dialog.type() : 0;
    var reason = (dialog.reason && dialog.reason()) || '';

    // Имя занято — один раз пробуем новый гостевой логин автоматически.
    if (type === 5 && !retriedGuest) {
      retriedGuest = true;
      pickGuest();
      configureDialog();
      dialog.hide();
      try {
        ui.connectDialog.connect();
      } catch (error) {
        /* ниже покажем ошибку */
      }
      return;
    }

    var messages = {
      0: 'Сервер отклонил подключение.',
      1: 'Сервер использует несовместимую версию протокола.',
      2: 'Сервер отклонил имя гостя.',
      3: 'Неверное имя или пароль.',
      4: 'Неверный пароль.',
      5: 'Это имя уже занято в эфире.',
      6: 'Сервер Mumble заполнен.',
      7: 'Сервер требует клиентский сертификат — браузерный клиент его не поддерживает.',
      8: 'Соединение отклонено.'
    };

    var text = messages[type] || 'Не удалось подключиться к эфиру.';

    if (/websocket|socket|network|failed|refused|unreachable|connect/i.test(reason) && type === 0) {
      text = 'Мост не отвечает или отклонил подключение.';
    }

    if (type === 5) {
      text = 'Имя гостя уже занято. Нажмите «Повторить» — будет выбран новый логин.';
    }

    if (window.console && reason) window.console.warn('[mumble]', type, reason);

    if (isLocalGateway(gateway)) {
      failWithBridgeHint(text);
    } else {
      showError(text, reason ? 'Ответ клиента: ' + reason : 'Проверьте адрес моста и соединение с интернетом.');
    }
  }

  function failWithBridgeHint(title) {
    if (ui) {
      try {
        ui.connectErrorDialog.hide();
        ui.resetClient();
      } catch (error) {
        /* клиент мог быть уже сброшен */
      }
    }

    showError(
      title || 'Локальный мост не отвечает.',
      'Запустите gateway/MumbleBridge.exe двойным щелчком (или файл «Запустить Mumble.bat»). ' +
      'Мост откроет эту страницу и будет ждать подключения. Затем нажмите «Повторить».'
    );
  }

  function showError(title, text) {
    window.clearInterval(pollTimer);
    pollTimer = 0;
    window.clearTimeout(audioCheckTimer);

    stopBroadcast(true);

    if (ui) {
      try {
        ui.connectErrorDialog.hide();
        ui.resetClient();
      } catch (error) {
        /* уже сброшено */
      }
    }

    setState('error');
    showOverlay('error');
    removeUnlockButton();

    if (els['error-title']) els['error-title'].textContent = title || 'Не удалось войти в эфир';
    if (els['error-text']) els['error-text'].textContent = text || 'Проверьте соединение и попробуйте ещё раз.';
  }

  function disconnect() {
    window.clearInterval(pollTimer);
    pollTimer = 0;
    window.clearTimeout(audioCheckTimer);

    stopBroadcast(true);

    if (ui) {
      try {
        ui.resetClient();
        ui.connectErrorDialog.hide();
      } catch (error) {
        /* клиент уже пуст */
      }
    }

    removeUnlockButton();
    setState('idle');
    showOverlay('start');
    resetSteps();
    if (els['loading-title']) els['loading-title'].textContent = 'Подключаемся к эфиру…';
    toast('Отключено от эфира.');
  }

  /* ── Громкость ───────────────────────────────────────── */

  function initVolume() {
    var value = typeof window.__dvzVolume === 'function' ? window.__dvzVolume() : 100;
    var muted = typeof window.__dvzMuted === 'function' ? window.__dvzMuted() : false;

    if (els['volume-input']) els['volume-input'].value = String(value);
    if (els['volume-value']) els['volume-value'].textContent = value + '%';
    setMutedUI(muted);
  }

  function setMutedUI(muted) {
    if (!els['mute-btn']) return;

    els['mute-btn'].setAttribute('aria-pressed', muted ? 'true' : 'false');
    els['mute-btn'].setAttribute('aria-label', muted ? 'Включить звук' : 'Выключить звук');
    els['mute-btn'].title = muted ? 'Включить звук' : 'Выключить звук';
  }

  function onVolumeInput() {
    var value = Number(els['volume-input'].value);
    if (typeof window.__dvzSetVolume === 'function') window.__dvzSetVolume(value);

    if (els['volume-value']) els['volume-value'].textContent = value + '%';
    setMutedUI(value === 0 ? true : false);
  }

  function toggleMute() {
    var muted = typeof window.__dvzToggleMuted === 'function'
      ? window.__dvzToggleMuted()
      : false;

    setMutedUI(muted);

    var value = Number(els['volume-input'] ? els['volume-input'].value : 100);
    if (!muted && value === 0) {
      if (els['volume-input']) els['volume-input'].value = '60';
      if (typeof window.__dvzSetVolume === 'function') window.__dvzSetVolume(60);
      if (els['volume-value']) els['volume-value'].textContent = '60%';
    }
  }

  /* ── Настройки ───────────────────────────────────────── */

  function loadSettings() {
    var savedGateway = readStore(STORAGE.gateway, '');
    gateway = parseGateway(savedGateway) || parseGateway(BOOT.gatewayDefault) || parseGateway(APP.localGateway);
    bridgePort = gateway ? (Number(gateway.port) || 0) : 0;

    customGuest = readStore(STORAGE.guest, '');
    newGuest = readStore(STORAGE.newGuest, '1') !== '0';
    autoBroadcast = readStore(STORAGE.broadcastAuto, '0') === '1';
    channel = readStore(STORAGE.channel, '') || APP.channel || 'Весь_Эфир';

    // Автономный режим для сервера эфира:
    // index.html?autostart=1&channel=3_Repiter&broadcast=1
    var qChannel = queryValue('channel');
    if (qChannel) {
      channel = qChannel;
      writeStore(STORAGE.channel, channel);
    }

    var qAutostart = queryValue('autostart');
    if (qAutostart !== null) autostart = queryEnabled(qAutostart);

    var qBroadcast = queryValue('broadcast');
    if (qBroadcast !== null) autoBroadcast = queryEnabled(qBroadcast);

    // На сервере эфира локальные колонки не нужны: захват идёт до регулятора,
    // поэтому mute=1 оставляет трансляцию в сети, но глушит звук на машине.
    if (queryEnabled(queryValue('mute')) && typeof window.__dvzSetMuted === 'function') {
      window.__dvzSetMuted(true);
    }

    guest = newGuest ? makeGuest() : (customGuest || makeGuest());
    updateGuestUI();
    updateChannelUI();
    refreshGatewayUI();
    refreshBroadcastUi();

    if (els['gateway-input']) els['gateway-input'].value = gateway ? gateway.url : '';
    if (els['guest-input']) {
      els['guest-input'].value = customGuest;
      els['guest-input'].disabled = newGuest;
    }
    if (els['channel-input']) els['channel-input'].value = channel;
    if (els['new-guest-input']) els['new-guest-input'].checked = newGuest;
  }

  function openSettings() {
    /* В мини-режиме страница только для гостей: настройки не показываем. */
    if (document.documentElement.classList.contains('mini')) return;

    if (!els['settings-dialog']) return;

    if (els['gateway-input']) els['gateway-input'].value = gateway ? gateway.url : '';
    if (els['guest-input']) {
      els['guest-input'].value = customGuest;
      els['guest-input'].disabled = newGuest;
    }
    if (els['channel-input']) els['channel-input'].value = channel;
    if (els['new-guest-input']) els['new-guest-input'].checked = newGuest;

    if (typeof els['settings-dialog'].showModal === 'function') {
      els['settings-dialog'].showModal();
    } else {
      els['settings-dialog'].setAttribute('open', 'open');
    }
  }

  function closeSettings() {
    if (!els['settings-dialog']) return;

    if (typeof els['settings-dialog'].close === 'function') {
      els['settings-dialog'].close();
    } else {
      els['settings-dialog'].removeAttribute('open');
    }
  }

  function saveSettings() {
    var raw = els['gateway-input'] ? els['gateway-input'].value.trim() : '';
    var parsed = parseGateway(raw);

    if (!parsed) {
      toast('Адрес моста выглядит неверно. Пример: ws://127.0.0.1:64739', 'error');
      return;
    }

    var gatewayChanged = !gateway || gateway.url !== parsed.url;

    if (gatewayChanged) {
      stopBroadcast(true);
      bridgeLan = [];
      bridgePort = 0;
    }

    gateway = parsed;
    bridgePort = Number(parsed.port) || 0;
    writeStore(STORAGE.gateway, parsed.url);

    newGuest = els['new-guest-input'] ? els['new-guest-input'].checked : true;
    writeStore(STORAGE.newGuest, newGuest ? '1' : '0');

    customGuest = els['guest-input'] ? els['guest-input'].value.trim() : '';
    writeStore(STORAGE.guest, customGuest);

    var nextChannel = els['channel-input'] ? els['channel-input'].value.trim() : '';
    channel = nextChannel || APP.channel || 'Весь_Эфир';
    writeStore(STORAGE.channel, channel);

    refreshGatewayUI();
    updateChannelUI();
    updateGuestUI();
    closeSettings();

    if (state === 'live' || state === 'connecting') {
      toast('Новые настройки применятся при следующем подключении.');
    } else {
      toast('Настройки сохранены.');
    }

    probeGateway(gateway).then(function (result) {
      bridgeProbe = result;
      if (state !== 'connecting') setBridgePill(result);
    });
  }

  function resetSettings() {
    Object.keys(STORAGE).forEach(function (key) {
      removeStore(STORAGE[key]);
    });

    closeSettings();
    toast('Настройки сброшены. Перезагружаем…');
    window.setTimeout(function () {
      window.location.reload();
    }, 500);
  }

  /* ── Диагностика ─────────────────────────────────────── */

  function appendDiag(lines) {
    if (!els['diag-log']) return;
    els['diag-log'].textContent = lines.join('\n');
  }

  function setDiagState(text, tone) {
    if (!els['diag-state']) return;
    els['diag-state'].textContent = text;
    els['diag-state'].dataset.tone = tone || 'idle';
  }

  function runDiagnostics() {
    if (!els['diag-log']) return;

    var lines = [];
    var server = APP.mumble || { host: 'mumble.example.org', port: 64738 };

    lines.push('Проверка: ' + new Date().toLocaleString('ru-RU'));
    lines.push('Страница: ' + window.location.protocol + '//' + (window.location.host || '(файл)'));
    lines.push('Безопасный контекст: ' + (window.isSecureContext ? 'да' : 'нет'));
    lines.push('Клиент mumble-web: ' + (window.mumbleUi ? 'загружен (0.5.1)' : 'не загружен'));
    lines.push('Сервер Mumble: ' + server.host + ':' + server.port);
    lines.push('Канал: ' + channel);
    lines.push('Гость: ' + guest);
    lines.push('Мост: ' + (gateway ? gateway.url : 'не задан'));
    lines.push('Трансляция: ' + broadcastMode + (broadcastMode === 'active' ? ' · слушателей ' + broadcastListeners : ''));
    if (broadcastUrl) lines.push('Ссылка для слушателей: ' + broadcastUrl);
    lines.push('Микрофон: отключён (передаётся тишина)');
    lines.push('');
    lines.push('Проверяем /health…');

    appendDiag(lines);
    setDiagState('Проверка…', 'wait');

    probeGateway(gateway, 4500).then(function (result) {
      bridgeProbe = result;

      if (result.status === 'ok') {
        setBridgePill(result);
        setDiagState('Мост на связи', 'ok');

        var data = result.data || {};
        lines.push('HTTP: 200 OK · ' + result.url);
        lines.push('Мост: ok');
        lines.push('Mumble за мостом: ' +
          ((data.mumble && data.mumble.host) || '?') + ':' +
          ((data.mumble && data.mumble.port) || '?'));
        lines.push('Активных гостей: ' + (typeof data.connections === 'number' ? data.connections : '?') +
          ' / ' + (data.maxConnections || '?'));
        lines.push('');
        lines.push('Мост доступен. Можно нажимать «Слушать эфир».');
      } else if (result.status === 'unknown') {
        setBridgePill(result);
        setDiagState('Проверка пропущена', 'idle');
        lines.push('HTTP: проверка пропущена — ' + result.error);
        lines.push('WebSocket всё равно может работать: попробуйте подключиться.');
      } else {
        setBridgePill(result);
        setDiagState('Мост недоступен', 'error');
        lines.push('HTTP: ошибка · ' + (result.url || ''));
        lines.push('Причина: ' + (result.error || 'неизвестно'));
        lines.push('');

        if (isLocalGateway(gateway)) {
          lines.push('Что делать:');
          lines.push('1. Запустите gateway/MumbleBridge.exe двойным щелчком.');
          lines.push('2. Дождитесь строки «Mumble bridge listening».');
          lines.push('3. Нажмите «Проверить» ещё раз.');
          lines.push('4. Если порт занят — закройте старый экземпляр моста.');
        } else {
          lines.push('Что делать: проверьте адрес моста и его доступность из интернета.');
        }
      }

      lines.push('');
      lines.push('Звук: ' + (typeof window.__dvzAudioSuspended === 'function' && window.__dvzAudioSuspended()
        ? 'ждёт жеста (нажмите «Включить звук»)'
        : 'готов'));
      lines.push('Громкость: ' + (typeof window.__dvzVolume === 'function' ? window.__dvzVolume() : 100) + '%');

      appendDiag(lines);
    });
  }

  /* ── Копирование ─────────────────────────────────────── */

  function copyText(text, done) {
    if (window.navigator.clipboard && window.navigator.clipboard.writeText) {
      window.navigator.clipboard.writeText(text).then(function () {
        done(true);
      }).catch(function () {
        done(legacyCopy(text));
      });
      return;
    }

    done(legacyCopy(text));
  }

  function legacyCopy(text) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
    document.body.appendChild(area);
    area.select();

    var ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (error) {
      ok = false;
    }

    area.remove();
    return ok;
  }

  function copyConnection() {
    var server = APP.mumble || { host: 'mumble.example.org', port: 64738 };
    var text = 'Mumble\n' +
      'Сервер: ' + server.host + '\n' +
      'Порт: ' + server.port + '\n' +
      'Канал: ' + channel + '\n' +
      'Логин: ' + guest + '\n' +
      'Пароль: не требуется\n' +
      'Мост: ' + (gateway ? gateway.url : '—');

    copyText(text, function (ok) {
      toast(ok ? 'Данные скопированы.' : 'Не удалось скопировать — выделите данные вручную.');
    });
  }

  /* ── Инициализация ───────────────────────────────────── */

  function wireEvents() {
    ['listen-start', 'listen-cta'].forEach(function (id) {
      if (els[id]) els[id].addEventListener('click', connect);
    });

    if (els['check-bridge']) {
      els['check-bridge'].addEventListener('click', function () {
        runDiagnostics();
        document.getElementById('connection').scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    if (els['error-retry']) els['error-retry'].addEventListener('click', connect);
    if (els['disconnect-btn']) els['disconnect-btn'].addEventListener('click', disconnect);
    if (els['mute-btn']) els['mute-btn'].addEventListener('click', toggleMute);
    if (els['volume-input']) els['volume-input'].addEventListener('input', onVolumeInput);

    if (els['broadcast-toggle']) {
      els['broadcast-toggle'].addEventListener('click', function () {
        if (broadcastWs || broadcastMode === 'active' || broadcastMode === 'connecting') {
          stopBroadcast(false);
        } else {
          startBroadcast(false);
        }
      });
    }

    if (els['broadcast-copy']) els['broadcast-copy'].addEventListener('click', copyBroadcastLink);
    if (els['broadcast-public']) els['broadcast-public'].addEventListener('click', resolvePublicAddress);

    if (els['broadcast-auto']) {
      els['broadcast-auto'].addEventListener('change', function () {
        autoBroadcast = Boolean(els['broadcast-auto'].checked);
        writeStore(STORAGE.broadcastAuto, autoBroadcast ? '1' : '0');

        if (autoBroadcast && state === 'live' && !broadcastWs) {
          startBroadcast(true);
        }
      });
    }

    ['settings-open', 'hero-settings', 'error-settings'].forEach(function (id) {
      if (els[id]) els[id].addEventListener('click', openSettings);
    });

    if (els['settings-close']) els['settings-close'].addEventListener('click', closeSettings);
    if (els['settings-cancel']) els['settings-cancel'].addEventListener('click', closeSettings);

    if (els['settings-form']) {
      els['settings-form'].addEventListener('submit', function (event) {
        event.preventDefault();
        saveSettings();
      });
    }

    if (els['settings-test']) {
      els['settings-test'].addEventListener('click', function () {
        var parsed = parseGateway(els['gateway-input'] ? els['gateway-input'].value : '');
        if (!parsed) {
          toast('Адрес моста выглядит неверно.', 'error');
          return;
        }

        toast('Проверяем мост…');
        probeGateway(parsed, 4000).then(function (result) {
          if (result.status === 'ok') {
            toast('Мост на связи: ' + gatewayLabel(parsed) + '.', 'ok');
          } else if (result.status === 'unknown') {
            toast('Проверка пропущена: ' + result.error, 'info');
          } else {
            toast('Мост не ответил: ' + result.error, 'error');
          }
        });
      });
    }

    if (els['new-guest-input']) {
      els['new-guest-input'].addEventListener('change', function () {
        if (els['guest-input']) els['guest-input'].disabled = els['new-guest-input'].checked;
      });
    }

    document.querySelectorAll('[data-gateway-preset]').forEach(function (button) {
      button.addEventListener('click', function () {
        var preset = button.getAttribute('data-gateway-preset');
        if (!els['gateway-input']) return;

        els['gateway-input'].value = preset === 'public'
          ? (BOOT.gatewayDefault && !isLocalGateway(parseGateway(BOOT.gatewayDefault))
            ? BOOT.gatewayDefault
            : APP.publicGateway)
          : APP.localGateway;
        els['gateway-input'].focus();
        els['gateway-input'].select();
      });
    });

    if (els['run-diagnostics']) els['run-diagnostics'].addEventListener('click', runDiagnostics);
    if (els['reset-settings']) els['reset-settings'].addEventListener('click', resetSettings);
    if (els['copy-connection']) els['copy-connection'].addEventListener('click', copyConnection);

    if (els['error-download']) {
      // При открытии из файла ссылка на .exe работает как обычная загрузка.
      els['error-download'].addEventListener('click', function () {
        toast('Запустите скачанный MumbleBridge.exe двойным щелчком.');
      });
    }

    document.querySelectorAll('[data-channel]').forEach(function (node) {
      node.textContent = channel;
    });

    window.addEventListener('pagehide', function () {
      stopBroadcast(true);

      if (ui && state !== 'idle') {
        try {
          ui.resetClient();
        } catch (error) {
          /* страница уже закрывается */
        }
      }
    });

    window.addEventListener('online', function () {
      probeGateway(gateway).then(setBridgePill);
    });

    // Перепроверка моста раз в минуту, только пока приложение открыто.
    probeTimer = window.setInterval(function () {
      if (state === 'connecting' || state === 'live') return;
      probeGateway(gateway).then(function (result) {
        bridgeProbe = result;
        setBridgePill(result);
      });
    }, 60000);
  }

  function boot() {
    cacheEls();
    loadSettings();

    if (!els['stage-start'] || !els['stage-loading']) return;

    if (els['fact-server']) {
      var server = APP.mumble || { host: 'mumble.example.org', port: 64738 };
      els['fact-server'].textContent = server.host + ':' + server.port;
      els['fact-guest'].textContent = guest;
    }

    if (els['download-mumble'] && APP.downloadUrl) {
      els['download-mumble'].setAttribute('href', APP.downloadUrl);
    }

    initVolume();
    wireEvents();
    setState('idle');
    showOverlay('start');
    updateChannelUI();
    updateGuestUI();

    waitForUi(function () {
      if (ui) {
        ui.connectDialog.joinOnly(true);
        ui.connectDialog.hide();
        ui.connectErrorDialog.hide();
      }

      probeGateway(gateway).then(function (result) {
        bridgeProbe = result;
        setBridgePill(result);
      });

      if (autostart) {
        startControlWatch();
        window.setTimeout(function () {
          if (state === 'idle') connect();
        }, 500);
      }
    });
  }

  if (document.readyState === 'complete') {
    window.setTimeout(boot, 0);
  } else {
    window.addEventListener('load', function () {
      window.setTimeout(boot, 0);
    });
  }

  // Офлайн-оболочка полезна только на HTTP(S): из file:// service worker недоступен.
  if ('serviceWorker' in navigator && /^https?:$/.test(window.location.protocol)) {
    window.addEventListener('load', function () {
      window.navigator.serviceWorker.register('sw.js').catch(function () {
        /* кэш необязателен */
      });
    });
  }

  // Манифест нужен для установки приложения, но из file:// его нельзя
  // загрузить: подключаем только по HTTP(S), чтобы не было ошибок CORS.
  if (/^https?:$/.test(window.location.protocol) && !document.querySelector('link[rel="manifest"]')) {
    var manifest = document.createElement('link');
    manifest.rel = 'manifest';
    manifest.href = 'manifest.webmanifest';
    document.head.appendChild(manifest);
  }
}());
