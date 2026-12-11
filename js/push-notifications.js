// ============================================
// PARK NEAR — WEB PUSH
// ============================================
let isPushSupported = false;
let lastPushSyncKey = '';
let lastPushSyncAt = 0;
let lastPushSyncSucceeded = false;
let pushSyncPromise = null;

function isPushSupportedBrowser() {
    return (
        'serviceWorker' in navigator &&
        'PushManager' in window &&
        'Notification' in window &&
        Boolean(window.isSecureContext)
    );
}

function isIosDevice() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function isInstalledPwa() {
    return window.matchMedia?.('(display-mode: standalone)').matches ||
        window.navigator.standalone === true;
}

async function getPushNotificationState() {
    if (!isPushSupportedBrowser()) {
        return { supported: false, subscribed: false, reason: 'Браузер не поддерживает push или приложение открыто без HTTPS' };
    }
    if (isIosDevice() && !isInstalledPwa()) {
        return { supported: false, subscribed: false, reason: 'На iPhone/iPad сначала добавьте ParkNear на экран «Домой» и откройте приложение оттуда' };
    }
    const scope = new URL('.', window.location.href).pathname;
    const registration = await navigator.serviceWorker.getRegistration(scope);
    const subscription = await registration?.pushManager?.getSubscription();

    // Наличие подписки только в браузере не гарантирует, что backend
    // сохранил её для текущего аккаунта. Повторный upsert безопасен:
    // сервер использует hash(endpoint) как уникальный ключ.
    if (subscription) {
        const userId = String(currentUser?.id || '');
        if (!userId || userId.startsWith('guest_')) {
            throw new Error('Войдите в зарегистрированный аккаунт, чтобы подключить уведомления');
        }

        await ensurePushSubscriptionSynced(subscription);
    }

    return {
        supported: true,
        subscribed: Boolean(subscription),
        permission: Notification.permission
    };
}
// ============================================
// ОБЩАЯ ФУНКЦИЯ ЗАПРОСОВ К API
// ============================================
async function pushApiRequest(path, method = 'GET', body = null) {
    const token = localStorage.getItem('parkNearSessionToken');

    if (!token) {
        throw new Error('Необходимо войти в аккаунт');
    }

    const options = {
        method,
        headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
        }
    };

    if (body !== null) {
        options.body = JSON.stringify(body);
    }

    const response = await fetch(
        `${window.PARKNEAR_API_URL}${path}`,
        options
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok || result.success === false) {
        throw new Error(result.error || 'Ошибка запроса push-уведомлений');
    }

    return result;
}

// ============================================
// ПОЛУЧЕНИЕ SERVICE WORKER
// ============================================
async function getPushRegistration() {
    if (!isPushSupportedBrowser()) {
        throw new Error('Браузер не поддерживает Web Push');
    }

    const swScope = new URL('.', window.location.href).pathname;
    let registration = await navigator.serviceWorker.getRegistration(swScope);

    if (!registration) {
        registration = await navigator.serviceWorker.register(
            `${swScope}sw.js`,
            { scope: swScope }
        );
    }

    await navigator.serviceWorker.ready;
    registration = await navigator.serviceWorker.getRegistration(swScope) || registration;

    if (!registration.active) {
        throw new Error('Service Worker ещё активируется. Закройте и снова откройте ParkNear через несколько секунд.');
    }

    return registration;
}

// ============================================
// ПОЛУЧЕНИЕ ПУБЛИЧНОГО VAPID-КЛЮЧА
// ============================================
async function getVapidPublicKey() {
    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/push/vapid-public-key`
    );

    const result = await response.json().catch(() => ({}));

    if (!response.ok || !result.publicKey) {
        throw new Error(
            result.error || `Сервер не выдал VAPID-ключ (HTTP ${response.status})`
        );
    }
    const decodedKey = urlBase64ToUint8Array(result.publicKey);
    if (decodedKey.length !== 65 || decodedKey[0] !== 4) {
        throw new Error('На сервере задан некорректный публичный VAPID-ключ');
    }

    return result.publicKey;
}

// ============================================
// ПРЕОБРАЗОВАНИЕ VAPID-КЛЮЧА
// ============================================
function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);

    const base64 = (base64String + padding)
        .replace(/-/g, '+')
        .replace(/_/g, '/');

    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);

    for (let i = 0; i < rawData.length; i++) {
        outputArray[i] = rawData.charCodeAt(i);
    }

    return outputArray;
}

// ============================================
// ЗАПРОС РАЗРЕШЕНИЯ
// ============================================
async function requestNotificationPermission() {
    if (!isPushSupportedBrowser()) {
        alert('Этот браузер не поддерживает push-уведомления.');
        return false;
    }

    if (Notification.permission === 'granted') {
        return true;
    }

    if (Notification.permission === 'denied') {
        alert('Уведомления отключены в настройках браузера.');
        return false;
    }

    const permission = await Notification.requestPermission();

    return permission === 'granted';
}

// ============================================
// СОХРАНЕНИЕ ПОДПИСКИ В POSTGRESQL
// ============================================
async function savePushSubscription(subscription) {
    if (!currentUser || !subscription) {
        throw new Error('Пользователь или подписка не найдены');
    }

    await pushApiRequest(
        '/api/push/subscriptions',
        'POST',
        {
            subscription: subscription.toJSON()
        }
    );
}

async function ensurePushSubscriptionSynced(subscription) {
    if (!currentUser?.id || !subscription?.endpoint) {
        throw new Error('Не удалось определить аккаунт или push-подписку');
    }

    const syncKey = `${String(currentUser.id)}:${subscription.endpoint}`;
    const retryWindowMs = 60 * 1000;

    if (pushSyncPromise) {
        await pushSyncPromise;
    }
    if (syncKey === lastPushSyncKey && lastPushSyncSucceeded) return;
    if (
        syncKey === lastPushSyncKey &&
        Date.now() - lastPushSyncAt < retryWindowMs
    ) {
        throw new Error('Подписка браузера не сохранена на сервере. Повторите попытку подключения через минуту.');
    }

    lastPushSyncKey = syncKey;
    lastPushSyncAt = Date.now();
    lastPushSyncSucceeded = false;
    const pendingSync = savePushSubscription(subscription);
    pushSyncPromise = pendingSync;
    try {
        await pendingSync;
        lastPushSyncSucceeded = true;
    } finally {
        if (pushSyncPromise === pendingSync) pushSyncPromise = null;
    }
}

// ============================================
// УДАЛЕНИЕ ПОДПИСКИ ИЗ POSTGRESQL
// ============================================
async function removePushSubscription(subscription) {
    if (!subscription) return;

    await pushApiRequest(
        '/api/push/subscriptions',
        'DELETE',
        {
            endpoint: subscription.endpoint
        }
    );
}

// ============================================
// ВКЛЮЧЕНИЕ PUSH-УВЕДОМЛЕНИЙ
// ============================================
async function initPushNotifications() {
    try {
        if (!currentUser) {
            throw new Error('Сначала войдите в аккаунт');
        }

        if (!isPushSupportedBrowser()) {
            throw new Error('Браузер не поддерживает push-уведомления');
        }

        const granted = await requestNotificationPermission();

        if (!granted) {
            return false;
        }
        const registration = await getPushRegistration();
        const publicKey = await getVapidPublicKey();
        let subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
            subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlBase64ToUint8Array(publicKey)
            });
        }
        await savePushSubscription(subscription);
        lastPushSyncKey = `${String(currentUser.id)}:${subscription.endpoint}`;
        lastPushSyncAt = Date.now();
        lastPushSyncSucceeded = true;
        console.log('Web Push-подписка сохранена');
        return true;
    } catch (error) {
        console.error('Ошибка включения push-уведомлений:', error);
        alert(error.message || 'Не удалось включить уведомления');
        return false;
    }
}
// ============================================
// ОТКЛЮЧЕНИЕ PUSH-УВЕДОМЛЕНИЙ
// ============================================
async function unsubscribePush() {
    try {
        if (!isPushSupportedBrowser()) {
            return true;
        }
        const registration = await navigator.serviceWorker.getRegistration();
        if (!registration) {
            return true;
        }
        const subscription = await registration.pushManager.getSubscription();
        if (!subscription) {
            return true;
        }
        // Сначала удаляем подписку с сервера.
        await removePushSubscription(subscription);
        // Затем отключаем её в браузере.
        const result = await subscription.unsubscribe();
        if (!result) {
            throw new Error('Браузер не подтвердил отписку');
        }
        console.log('Web Push-подписка удалена');
        return true;
    } catch (error) {
        console.error('Ошибка отключения push-уведомлений:', error);
        alert(error.message || 'Не удалось отключить уведомления');
        return false;
    }
}
// ============================================
// ОБРАБОТКА СООБЩЕНИЙ ОТ SERVICE WORKER
// ============================================
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', async (event) => {
        if (
            event.data?.action !== 'focusParking' ||
            !event.data?.parkingId
        ) {
            return;
        }
        const parkingId = String(event.data.parkingId);
        let data = parkingDataCache?.[parkingId];
        if (!data) {
            try {
                const response = await fetch(
                    `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}`,
                    { cache: 'no-store' }
                );
                const result = await response.json();
                if (!response.ok || !result.success || !result.parking) {
                    throw new Error('Парковка не найдена');
                }
                data = result.parking;
                parkingDataCache[parkingId] = data;
            } catch (error) {
                console.error('Не удалось загрузить парковку из уведомления:', error);
                if (typeof showToast === 'function') {
                    showToast('Не удалось открыть парковку из уведомления');
                }
                return;
            }
        }
        if (typeof window.openCenterSheet === 'function') {
            await window.openCenterSheet(parkingId, data);
        }
        if (typeof closePanel === 'function') {
            closePanel();
        }
    });
}
// ============================================
// ГЛОБАЛЬНЫЕ ФУНКЦИИ
// ============================================
window.initPushNotifications = initPushNotifications;
window.unsubscribePush = unsubscribePush;
window.isPushSupportedBrowser = isPushSupportedBrowser;
window.getPushNotificationState = getPushNotificationState;
