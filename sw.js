const CACHE_NAME = 'parknear-shell-v228';
const BASE_PATH = new URL('.', self.location.href).pathname;
const DEFAULT_ICON = `${BASE_PATH}assets/images/logo.png`;

const APP_FILES = [
    './',
    './index.html',
    './manifest.json',
    './assets/images/logo.png',

    // CSS
    './css/style.css?v=20261224-1',
    './css/splash.css?v=20261208-2',
    './css/edit.park.css?v=20261220-2',
    './css/park.card.css?v=20261223-1',
    './css/active-parking.css?v=20261205-5',
    './css/tab-bar.css?v=20261211-1',
    './css/favorites.css?v=20261211-1',
    './css/profile.css?v=20261214-4',

    // JavaScript
    './js/offline-storage.js?v=20261206-6',
    './js/parking-layout.js?v=20261215-4',
    './js/map.js?v=20261220-3',
    './js/app.js?v=20261223-1',
    './js/online-counter.js?v=20261212-1',
    './js/parking-capacity.js?v=20261208-1',
    './js/push-notifications.js?v=20261224-2',
    './js/navigation.js?v=20261205-5',
    './js/city-selector.js?v=20261205-5',
    './js/icons.js?v=20261207-1',
    './js/car-selector.js?v=20261205-5',
    './js/parking-departure.js?v=20261224-1',
    './js/active-parking.js?v=20261224-1',
    './js/parking-creator.js?v=20261223-1',
    './js/profile.js?v=20261222-1',
    './js/my-addresses.js?v=20261220-3',
    './js/favorites.js?v=20261214-2',
    './js/settings.js?v=20261224-2',
    './js/onboarding.js?v=20261214-1',
];

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(CACHE_NAME);
        // Все файлы оболочки обязательны для офлайн-запуска, кроме необязательных push-уведомлений.
        const optionalFiles = new Set(['./js/push-notifications.js']);
        const criticalFiles = APP_FILES.filter(file => !optionalFiles.has(file));

        // Ошибка одного дополнительного ресурса не должна отменять весь офлайн-кэш.
        const results = await Promise.allSettled(APP_FILES.map(async file => {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 8000);
            try {
                const response = await fetch(file, {
                    cache: 'reload',
                    signal: controller.signal
                });
                if (!response.ok) throw new Error('HTTP ' + response.status + ': ' + file);
                await cache.put(file, response);
            } finally {
                clearTimeout(timeoutId);
            }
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
        event.respondWith((async () => {
            const cache = await caches.open(CACHE_NAME);
            const shellUrl = new URL('./index.html', self.registration.scope).href;
            const cachedShell = await cache.match(shellUrl) || await cache.match(request);
            if (cachedShell) return cachedShell;
            try {
                const response = await fetch(request);
                if (response.ok) await cache.put(shellUrl, response.clone());
                return response;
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
                })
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
    const notificationData = event.notification.data || {};
    if (notificationData.type === 'parking_reminder' && notificationData.actionToken && (event.action === 'still_here' || event.action === 'finish_parking')) {
        event.notification.close();
        event.waitUntil((async () => {
            const token = String(notificationData.actionToken);
            if (!/^[a-f0-9]{64}$/i.test(token)) return;
            const apiBase = 'https://andrey8128-jpg-park-near-3eb7.twc1.net';
            const response = event.action === 'still_here'
                ? await fetch(apiBase + '/api/push/parking-reminder-actions/still-here', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ actionToken: token })
                })
                : await fetch(apiBase + '/api/parking-sessions/active/' + encodeURIComponent(String(notificationData.parkingId || '')), {
                    method: 'DELETE',
                    headers: { Authorization: 'Bearer ' + token }
                });
            if (!response.ok) console.warn('Не удалось выполнить действие Push-напоминания:', response.status);
        })());
        return;
    }
    event.notification.close();
    const parkingId = notificationData.parkingId ? String(notificationData.parkingId) : '';
    const moderationId = notificationData.moderationId ? String(notificationData.moderationId) : '';
    const action = moderationId ? 'focusModeration' : 'focusParking';
    const targetUrl = new URL(BASE_PATH, self.location.origin);
    if (parkingId) targetUrl.searchParams.set('parking', parkingId);
    if (moderationId) targetUrl.searchParams.set('moderation', moderationId);

    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true })
            .then(clientList => {
                for (const client of clientList) {
                    let clientUrl;
                    try { clientUrl = new URL(client.url); } catch (error) { continue; }
                    if (
                        clientUrl.origin === self.location.origin &&
                        clientUrl.pathname.startsWith(BASE_PATH) &&
                        'focus' in client
                    ) {
                        client.postMessage({
                            action,
                            parkingId: parkingId || undefined,
                            moderationId: moderationId || undefined
                        });
                        return client.focus();
                    }
                }
                return clients.openWindow(targetUrl.href);
            })
    );
});