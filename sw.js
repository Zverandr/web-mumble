/* Офлайн-оболочка приложения. Работает только по HTTP(S), не из file://. */
'use strict';

var CACHE = 'dvz-mumble-20261205-1';
var SHELL = [
  './',
  './index.html',
  './mini.html',
  './manifest.webmanifest',
  './css/app.css',
  './css/client.css',
  './js/config.js',
  './js/app.js',
  './assets/favicon.svg',
  './assets/icon.svg',
  './client/client-preload.js',
  './client/client-config.js',
  './client/config.js',
  './client/theme.js',
  './client/matrix.js',
  './client/index.js'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      return cache.addAll(SHELL).catch(function () {
        /* часть файлов могла не сохраниться — оболочка всё равно стартует */
      });
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== CACHE) return caches.delete(key);
        return null;
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

self.addEventListener('fetch', function (event) {
  var request = event.request;

  if (request.method !== 'GET') return;

  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.indexOf('/gateway/') === 0) return;

  // Живые данные моста и страница слушателя кэшировать нельзя:
  // /health проверяют на свежесть, /live и /listen — это эфир.
  var path = url.pathname;
  if (path === '/health' || path === '/listen' || path === '/publish') return;
  if (path === '/live' || path.indexOf('/live/') === 0) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(function () {
        return caches.match('./index.html').then(function (cached) {
          return cached || caches.match('./');
        });
      })
    );
    return;
  }

  event.respondWith(
    caches.match(request).then(function (cached) {
      var network = fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(CACHE).then(function (cache) {
            cache.put(request, copy);
          });
        }
        return response;
      }).catch(function () {
        return cached;
      });

      return cached || network;
    })
  );
});
