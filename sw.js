const CACHE_NAME = 'parknear-shell-v231';
const BASE_PATH = new URL('.', self.location.href).pathname;
const DEFAULT_ICON = `${BASE_PATH}assets/images/logo.png`;

const APP_FILES = [
    './',
    './index.html',
    './manifest.json',
    './assets/images/logo.png',

    // CSS
    './css/style.css?v=20261225-1',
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
    './js/parking-visit.js?v=20261225-2',
    './js/map.js?v=20261225-2',
    './js/app.js?v=20261225-2',
    './js/online-counter.js?v=20261212-1',
    './js/parking-capacity.js?v=20261208-1',
    './js/push-notifications.js?v=20261225-2',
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
    './js/settings.js?v=20261225-1',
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

// Открывает существующую PWA на нужном экране. Для напоминаний capability-токен
// передаётся во fragment, поэтому он не попадает в HTTP-запрос к серверу.
async function openNotificationTarget(targetUrl, message, forceNavigate = false) {
    const clientList = await clients.matchAll({
        type: 'window',
        includeUncontrolled: true
    });
    for (const client of clientList) {
        let clientUrl;
        try {
            clientUrl = new URL(client.url);
        } catch {
            continue;
        }
        if (
            clientUrl.origin !== self.location.origin ||
            !clientUrl.pathname.startsWith(BASE_PATH) ||
            !('focus' in client)
        ) {
            continue;
        }

        if (forceNavigate) {
            // Для нового экрана напоминания перезагружаем существующую PWA,
            // чтобы даже старая вкладка получила актуальный обработчик deep link.
            if (typeof client.navigate === 'function') {
                await client.navigate(targetUrl.href);
                return client.focus();
            }
            continue;
        }

        // Остальные типы Push сохраняют прежнее поведение без перезагрузки.
        if (message) client.postMessage(message);
        return client.focus();
    }
    return clients.openWindow(targetUrl.href);
}

function buildParkingReminderUrl(notificationData) {
    const targetUrl = new URL(BASE_PATH, self.location.origin);
    const token = String(notificationData.actionToken || '');
    if (/^[a-f0-9]{64}$/i.test(token)) {
        // Нейтральный query-параметр заставляет WindowClient.navigate выполнить
        // полноценную навигацию даже когда меняется только hash. Сам capability
        // token остаётся во fragment и не отправляется в HTTP-запросе.
        targetUrl.searchParams.set('pn_push', 'parking-reminder');
        const fragment = new URLSearchParams({
            'parking-reminder': token,
            parkingId: String(notificationData.parkingId || ''),
            sessionId: String(notificationData.sessionId || '')
        });
        targetUrl.hash = fragment.toString();
    }
    return targetUrl;
}

// Обработка клика по уведомлению
self.addEventListener('notificationclick', event => {
    const notificationData = event.notification.data || {};
    const isParkingReminder = notificationData.type === 'parking_reminder';
    const actionToken = String(notificationData.actionToken || '');
    const validActionToken = /^[a-f0-9]{64}$/i.test(actionToken);

    if (isParkingReminder) {
        event.notification.close();

        if (
            validActionToken &&
            (event.action === 'still_here' || event.action === 'finish_parking')
        ) {
            event.waitUntil((async () => {
                const apiBase = 'https://andrey8128-jpg-park-near-3eb7.twc1.net';
                try {
                    const response = event.action === 'still_here'
                        ? await fetch(apiBase + '/api/push/parking-reminder-actions/still-here', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ actionToken })
                        })
                        : await fetch(
                            apiBase + '/api/parking-sessions/active/' +
                            encodeURIComponent(String(notificationData.parkingId || '')),
                            {
                                method: 'DELETE',
                                headers: { Authorization: 'Bearer ' + actionToken }
                            }
                        );

                    if (!response.ok) {
                        throw new Error('HTTP ' + response.status);
                    }
                } catch (error) {
                    console.warn('Не удалось выполнить действие Push-напоминания:', error);
                    const targetUrl = buildParkingReminderUrl(notificationData);
                    await openNotificationTarget(targetUrl, {
                        action: 'focusParkingReminder',
                        ...notificationData
                    }, true);
                }
            })());
            return;
        }

        const targetUrl = buildParkingReminderUrl(notificationData);
        event.waitUntil(openNotificationTarget(targetUrl, {
            action: 'focusParkingReminder',
            ...notificationData
        }, true));
        return;
    }

    const parkingId = notificationData.parkingId ? String(notificationData.parkingId) : '';
    const moderationId = notificationData.moderationId ? String(notificationData.moderationId) : '';
    const action = moderationId ? 'focusModeration' : 'focusParking';
    const targetUrl = new URL(BASE_PATH, self.location.origin);
    if (parkingId) targetUrl.searchParams.set('parking', parkingId);
    if (moderationId) targetUrl.searchParams.set('moderation', moderationId);

    event.notification.close();
    event.waitUntil(openNotificationTarget(targetUrl, {
        action,
        parkingId: parkingId || undefined,
        moderationId: moderationId || undefined
    }));
});