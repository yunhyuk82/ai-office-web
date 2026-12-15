/* AI 비서실 서비스워커
 * 목적: 홈 화면 설치(PWA)와 앱 셸 오프라인 표시.
 * 원칙
 *  - /api/ 요청과 다른 출처(릴레이 서버·Google 로그인)는 절대 캐시하지 않고 네트워크로 통과.
 *  - 화면(HTML)은 네트워크 우선 → 새 배포가 바로 보임. 실패하면 캐시된 셸.
 *  - 정적 파일은 캐시 우선이지만 캐시 이름에 버전이 붙어 새 배포 때 통째로 교체됨.
 */
var CACHE_VERSION = 'ai-office-web-v1';
var CACHE_PREFIX = 'ai-office-web-';

var APP_SHELL = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'config.js',
  'manifest.webmanifest',
  'favicon.svg',
  'favicon-32.png',
  'icon-96.png',
  'icon-192.png',
  'icon-512.png',
  'icon-512-maskable.png',
  'apple-touch-icon-180.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(function (cache) {
      // 한 파일이 없어도 나머지는 캐시합니다(addAll은 하나만 실패해도 전부 취소됨).
      return Promise.all(APP_SHELL.map(function (url) {
        return cache.add(new Request(url, { cache: 'reload' })).catch(function () {});
      }));
    }).then(function () {
      return self.skipWaiting(); // 새 배포가 이전 캐시에 가로막히지 않게 바로 대기열 해제
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_VERSION) {
          return caches.delete(key);
        }
        return null;
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

function isBypassed(url) {
  // 릴레이 API·인증·OAuth 리다이렉트는 캐시하지 않습니다.
  if (url.pathname.indexOf('/api/') !== -1) return true;
  if (url.pathname.indexOf('/oauth') !== -1) return true;
  if (url.searchParams.has('code') || url.searchParams.has('state')) return true;
  return false;
}

function networkFirst(request) {
  return fetch(request).then(function (response) {
    if (response && response.ok && response.type === 'basic') {
      var copy = response.clone();
      caches.open(CACHE_VERSION).then(function (cache) { cache.put(request, copy); });
    }
    return response;
  }).catch(function () {
    return caches.match(request, { ignoreSearch: true }).then(function (cached) {
      if (cached) return cached;
      return caches.match('index.html');
    });
  });
}

function cacheFirst(request) {
  return caches.match(request, { ignoreSearch: true }).then(function (cached) {
    if (cached) {
      // 뒤에서 조용히 최신 파일로 바꿔 둡니다(다음 실행부터 반영).
      fetch(request).then(function (response) {
        if (response && response.ok && response.type === 'basic') {
          caches.open(CACHE_VERSION).then(function (cache) { cache.put(request, response); });
        }
      }).catch(function () {});
      return cached;
    }
    return fetch(request).then(function (response) {
      if (response && response.ok && response.type === 'basic') {
        var copy = response.clone();
        caches.open(CACHE_VERSION).then(function (cache) { cache.put(request, copy); });
      }
      return response;
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;

  var url;
  try { url = new URL(request.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return; // 릴레이·Google은 그대로 네트워크로
  if (isBypassed(url)) return;

  var accept = request.headers.get('accept') || '';
  var isDocument = request.mode === 'navigate' ||
    (request.destination === 'document') ||
    accept.indexOf('text/html') !== -1;

  event.respondWith(isDocument ? networkFirst(request) : cacheFirst(request));
});
