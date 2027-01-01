/**
 * @fileoverview Service Worker for Lista de Compras Online PWA.
 * @architecture Caches the local static app shell on install and serves
 * cache-first with network fallback. Firestore traffic is cross-origin and
 * never intercepted, so real-time sync is unaffected.
 * @release Bump CACHE_NAME (+1) on EVERY app update: the new worker installs,
 * skipWaiting activates it immediately, old caches are purged on activate,
 * and clients receive the update automatically (no cache clearing needed).
 */

const CACHE_NAME = 'lista-de-compras-v3';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './style.css',
  './firebase.js',
  './backup-restore.js',
  './scanner-camera.js',
  './script.js'
];

// =================================================================
// INSTALL: PRE-CACHE APP SHELL
// =================================================================
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS_TO_CACHE);
    })
  );
  // Why: activate the updated worker immediately so users get the latest bundle.
  self.skipWaiting();
});

// =================================================================
// ACTIVATE: PURGE OUTDATED CACHES
// =================================================================
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((oldKey) => caches.delete(oldKey))
      );
    })
  );
  self.clients.claim();
});

// =================================================================
// FETCH: CACHE-FIRST FOR SAME-ORIGIN GET, NETWORK OTHERWISE
// =================================================================
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  // Why: never intercept cross-origin traffic (Firestore, Firebase CDN),
  // preserving the app's real-time online behavior.
  if (new URL(event.request.url).origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }
      return fetch(event.request).catch(() => {
        if (event.request.mode === 'navigate') {
          return caches.match('./index.html');
        }
      });
    })
  );
});
