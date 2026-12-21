/* Настройки приложения «Дивизион 63 · Mumble». */
(function () {
  'use strict';

  window.DIVIZION_MUMBLE = {
    channel: 'Весь_Эфир',
    guestPrefix: 'web',
    guestDigits: 2,
    mumble: {
      host: 'mumble.example.org',
      port: 64738
    },
    // Локальный мост — тот же адрес, что и у MumbleBridge.exe.
    localGateway: 'ws://127.0.0.1:64739',
    // Публичный мост сайта. Пока не развёрнут — можно заменить в настройках.
    publicGateway: 'wss://mumble.example.org:443',
    connectTimeout: 30000,
    downloadUrl: 'https://www.mumble.info/downloads/',
    siteUrl: 'https://example.org/',
    repoUrl: 'https://github.com/Johni0702/mumble-web'
  };
}());
