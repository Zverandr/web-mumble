/*
 * Стартовые значения mumble-web. Файл подключается до client/index.js,
 * поэтому успевает заполнить window.mumbleWebConfig до привязки Knockout.
 */
(function () {
  'use strict';

  var app = window.DIVIZION_MUMBLE || {};
  var channel = app.channel || 'Весь_Эфир';
  var prefix = app.guestPrefix || 'web';
  var digits = app.guestDigits || 2;
  var STORAGE_GATEWAY = 'dvz.mumble.gateway.v1';

  function randomNumber(max) {
    if (window.crypto && window.crypto.getRandomValues) {
      var values = new Uint32Array(1);
      window.crypto.getRandomValues(values);
      return (values[0] % max) + 1;
    }
    return Math.floor(Math.random() * max) + 1;
  }

  function makeGuest() {
    var max = Math.pow(10, digits) - 1;
    var text = String(randomNumber(max));
    while (text.length < digits) text = '0' + text;
    return prefix + text;
  }

  function defaultGateway() {
    // Приложение обычно отдаёт сам мост: тогда шлюз — тот же адрес.
    // Из файла мост локальный.
    if (window.location.protocol === 'file:') return 'ws://127.0.0.1:64739';

    var secure = window.location.protocol === 'https:';
    return (secure ? 'wss://' : 'ws://') + window.location.host;
  }

  function readSavedGateway() {
    try {
      var saved = window.localStorage.getItem(STORAGE_GATEWAY);
      return saved && String(saved).trim() ? String(saved).trim() : '';
    } catch (error) {
      return '';
    }
  }

  function normalizeGateway(raw) {
    var value = String(raw || '').trim();
    if (!value) return null;

    if (!/^wss?:\/\//i.test(value)) {
      // «host:port» считаем защищённым, если страница уже открыта по HTTPS.
      var secure = window.location.protocol === 'https:';
      value = (secure ? 'wss://' : 'ws://') + value;
    }

    try {
      var url = new URL(value);
      if (!url.port) url.port = url.protocol === 'wss:' ? '443' : '80';
      return {
        raw: value,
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

  var gateway = normalizeGateway(readSavedGateway()) || normalizeGateway(defaultGateway());
  var guest = makeGuest();

  window.__dvzWsUrl = gateway ? gateway.url : '';

  window.__DIVZ_CLIENT = {
    channel: channel,
    guest: guest,
    gateway: gateway,
    gatewayDefault: defaultGateway(),
    makeGuest: makeGuest
  };

  var config = window.mumbleWebConfig;
  if (!config) return;

  config.defaults.joinDialog = true;
  config.defaults.theme = 'MetroMumbleLight';
  config.defaults.username = guest;
  config.defaults.password = '';
  config.defaults.token = '';
  config.defaults.avatarurl = '';
  config.defaults.address = gateway ? gateway.host : '127.0.0.1';
  config.defaults.port = gateway ? gateway.port : '64739';

  config.settings.showAvatars = 'never';
  config.settings.voiceMode = 'ptt';
  config.settings.userCountInChannelName = true;
  config.settings.toolbarVertical = true;
}());
