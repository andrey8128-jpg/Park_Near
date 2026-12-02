const CACHE_NAME = 'parknear-shell-v112';
const BASE_PATH = new URL('.', self.location.href).pathname;
const DEFAULT_ICON = `${BASE_PATH}assets/images/logo.png`;

const APP_FILES = [
    './',
    './index.html',
    './manifest.json',
    './assets/images/logo.png',

    // CSS
    './css/style.css?v=20261201-3',
    './css/splash.css?v=20261127-1',
    './css/edit.park.css?v=20261130-3',
    './css/park.card.css?v=20261201-1',
    './css/active-parking.css?v=20261124-4',
    './css/tab-bar.css?v=20261124-4',
    './css/favorites.css?v=20261126-5',
    './css/profile.css?v=20261201-4',

    // JavaScript
    './js/offline-storage.js?v=20261202-2',
    './js/map.js?v=20261202-5',
    './js/app.js?v=20261202-1',
    './js/push-notifications.js',
    './js/navigation.js?v=20261128-1',
    './js/city-selector.js?v=20261118-2',
    './js/icons.js?v=20261201-2',
    './js/car-selector.js',
    './js/active-parking.js?v=20261116-4',
    './js/parking-creator.js?v=20261201-11',
    './js/profile.js?v=20261201-1',
    './js/my-addresses.js?v=20261116-5',
    './js/favorites.js?v=20261126-1',
    './js/settings.js?v=20261124-1',
    './js/onboarding.js?v=20261126-3',
];

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        const criticalFiles = [
            './',
            './index.html',
            './manifest.json',
            './assets/images/logo.png',
            './css/style.css?v=20261201-3',
            './css/splash.css?v=20261127-1',
            './js/offline-storage.js?v=20261202-2',
            './js/map.js?v=20261202-5',
            './js/app.js?v=20261202-1'
        ];

        // Ошибка одного дополнительного ресурса не должна отменять весь офлайн-кэш.
        const results = await Promise.allSettled(APP_FILES.map(async file => {
            const response = await fetch(file, { cache: 'reload' });
            if (!response.ok) throw new Error('HTTP ' + response.status + ': ' + file);
            await cache.put(file, response);
        }));

        const missingCritical = [];
        for (const file of criticalFiles) {
            if (!await cache.match(file)) missingCritical.push(file);
        }
        if (missingCritical.length) {
            throw new Error('Не сохранены обязательные файлы ParkNear: ' + missingCritical.join(', '));
        }

        const failed = results.filter(item => item.status === 'rejected').length;
        if (failed) console.warn('Не удалось закэшировать дополнительных файлов:', failed);
        await self.skipWaiting();
    })());
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys
                    .filter(key => key.startsWith('parknear-') && key !== CACHE_NAME)
                    .map(key => caches.delete(key))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    const request = event.request;
    const url = new URL(request.url);

    if (request.method !== 'GET' || url.origin !== self.location.origin) {
        return;
    }

    if (request.mode === 'navigate') {
        const cachePromise = caches.open(CACHE_NAME);
        const shellUrl = new URL('./index.html', self.registration.scope).href;
        const updateShell = fetch(request).then(async response => {
            if (response.ok) {
                const cache = await cachePromise;
                await cache.put(shellUrl, response.clone());
            }
            return response;
        });
        // waitUntil вызывается синхронно в обработчике fetch.
        event.waitUntil(updateShell.catch(error => {
            console.warn('Не удалось обновить оболочку ParkNear:', error);
        }));
        event.respondWith((async () => {
            const cache = await cachePromise;
            const cachedShell = await cache.match(shellUrl) || await cache.match(request);
            if (cachedShell) return cachedShell;
            try {
                return await updateShell;
            } catch (error) {
                return new Response(
                    'ParkNear ещё не сохранён на этом устройстве. Откройте приложение при подключении к интернету.',
                    { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
                );
            }
        })());
        return;
    }
    const isAppFile = /\.(css|js|png|jpg|jpeg|svg|webp|woff2?|json)$/i.test(url.pathname);
    if (isAppFile) {
        event.respondWith(
            caches.match(request).then(cached => {
                if (cached) return cached;

                return fetch(request).then(response => {
                    if (response.ok) {
                        const copy = response.clone();
                        caches.open(CACHE_NAME).then(cache => {
                            cache.put(request, copy);
                        });
                    }
                    return response;
                });
            })
        );
    }
});
// Получение push-уведомления
self.addEventListener('push', event => {
    if (!event.data) return;

    let data = {};
    try {
        data = event.data.json();
    } catch {
        data = {
            title: 'ParkNear',
            body: event.data.text(),
            icon: DEFAULT_ICON,
            badge: DEFAULT_ICON
        };
    }
    const options = {
        body: data.body || 'Обновление парковки',
        icon: data.icon || DEFAULT_ICON,
        badge: data.badge || DEFAULT_ICON,
        data: data.data || {},
        actions: data.actions || [
            { action: 'open', title: 'Открыть' }
        ],
        vibrate: [200, 100, 200],
        tag: data.tag || 'parking-update',
        requireInteraction: true
    };
    event.waitUntil(
        self.registration.showNotification(data.title || 'ParkNear', options)
    );
});

// Обработка клика по уведомлению
self.addEventListener('notificationclick', event => {
    event.notification.close();

    const parkingId = event.notification.data?.parkingId;
    const url = parkingId
        ? `${BASE_PATH}?parking=${encodeURIComponent(parkingId)}`
        : BASE_PATH;

    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true })
            .then(clientList => {
                for (const client of clientList) {
                    if (client.url.startsWith(self.location.origin) && 'focus' in client) {
                        client.postMessage({ action: 'focusParking', parkingId });
                        return client.focus();
                    }
                }
                return clients.openWindow(url);
            })
    );
});
