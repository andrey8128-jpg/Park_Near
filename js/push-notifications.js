// ============================================
// PARK NEAR — WEB PUSH
// ============================================
let isPushSupported = false;
const pushSyncCache = new Map();
const pushSyncPromises = new Map();
const PUSH_SYNC_CACHE_MS = 60 * 1000;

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
        permission: Notification.permission,
        reason: Notification.permission === 'denied'
            ? 'Разрешение на уведомления запрещено в настройках устройства или браузера'
            : null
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
    const cachedAt = pushSyncCache.get(syncKey);
    if (cachedAt && Date.now() - cachedAt < PUSH_SYNC_CACHE_MS) return;
    const pending = pushSyncPromises.get(syncKey);
    if (pending) {
        await pending;
        return;
    }
    const syncPromise = (async () => {
        const state = await pushApiRequest(
            '/api/push/subscriptions/check',
            'POST',
            { endpoint: subscription.endpoint }
        );
        if (state.subscribed !== true) await savePushSubscription(subscription);
        pushSyncCache.set(syncKey, Date.now());
    })();
    pushSyncPromises.set(syncKey, syncPromise);
    try {
        await syncPromise;
    } finally {
        if (pushSyncPromises.get(syncKey) === syncPromise) pushSyncPromises.delete(syncKey);
    }
}

// УДАЛЕНИЕ ПОДПИСКИ ИЗ POSTGRESQL// УДАЛЕНИЕ ПОДПИСКИ ИЗ POSTGRESQL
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
        if (!currentUser?.id || String(currentUser.id).startsWith('guest_')) {
            throw new Error('Сначала войдите в зарегистрированный аккаунт');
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
        await ensurePushSubscriptionSynced(subscription);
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
        const scope = new URL('.', window.location.href).pathname;
        const registration = await navigator.serviceWorker.getRegistration(scope);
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
        if (currentUser?.id) {
            pushSyncCache.delete(`${String(currentUser.id)}:${subscription.endpoint}`);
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
// ОБРАБОТКА ПЕРЕХОДОВ ИЗ PUSH-УВЕДОМЛЕНИЙ
function notificationApiHeaders() {
    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) throw new Error('Для просмотра заявки необходимо войти в аккаунт');
    return { Authorization: `Bearer ${token}` };
}
async function openParkingFromNotification(parkingId) {
    const normalizedId = String(parkingId || '');
    if (!normalizedId) return false;
    const deadline = Date.now() + 12000;
    while (typeof window.openCenterSheet !== 'function' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (typeof window.openCenterSheet !== 'function') throw new Error('Карточка парковки ещё не готова');
    let data = typeof parkingDataCache !== 'undefined' ? parkingDataCache?.[normalizedId] : null;
    if (!data) {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(normalizedId)}`,
            { cache: 'no-store' }
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.success || !result.parking) throw new Error(result.error || 'Парковка не найдена');
        data = result.parking;
        if (typeof parkingDataCache !== 'undefined') parkingDataCache[normalizedId] = data;
    }
    await window.openCenterSheet(normalizedId, data);
    if (typeof closePanel === 'function') closePanel();
    return true;
}
async function openModerationFromNotification(moderationId) {
    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/users/me/moderation/${encodeURIComponent(moderationId)}`,
        { headers: notificationApiHeaders(), cache: 'no-store' }
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.success || !result.moderation) throw new Error(result.error || 'Не удалось загрузить заявку');
    const item = result.moderation;
    const actionLabels = { create: 'Создание парковки', update: 'Изменение парковки', delete: 'Удаление парковки' };
    const statusLabels = { pending: 'На рассмотрении', approved: 'Одобрена', rejected: 'Отклонена' };
    const parts = [
        actionLabels[item.action] || 'Заявка',
        statusLabels[item.status] || item.status,
        item.parkingId ? `Парковка: ${item.parkingId}` : ''
    ];
    if (item.reviewComment) parts.push(`Комментарий модератора: ${item.reviewComment}`);
    window.alert(parts.filter(Boolean).join('\n\n'));
    return true;
}
function clearPushDeepLinkParameter(name) {
    const url = new URL(window.location.href);
    url.searchParams.delete(name);
    window.history.replaceState(
        window.history.state,
        document.title,
        url.pathname + (url.searchParams.toString() ? `?${url.searchParams}` : '') + url.hash
    );
}
async function handlePushNotificationMessage(event) {
    const data = event.data || {};
    try {
        if (data.action === 'focusParking' && data.parkingId) {
            await openParkingFromNotification(data.parkingId);
            return;
        }
        if (data.action === 'focusModeration' && data.moderationId) {
            await openModerationFromNotification(data.moderationId);
        }
    } catch (error) {
        console.error('Не удалось открыть объект из Push-уведомления:', error);
        if (typeof showToast === 'function') showToast(error.message || 'Не удалось открыть уведомление');
    }
}
if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', handlePushNotificationMessage);
}
async function handlePushNotificationDeepLink() {
    const url = new URL(window.location.href);
    const parkingId = url.searchParams.get('parking');
    const moderationId = url.searchParams.get('moderation');
    if (!parkingId && !moderationId) return;
    try {
        if (parkingId) {
            await openParkingFromNotification(parkingId);
            clearPushDeepLinkParameter('parking');
        } else if (moderationId) {
            await openModerationFromNotification(moderationId);
            clearPushDeepLinkParameter('moderation');
        }
    } catch (error) {
        console.error('Ошибка обработки ссылки из Push-уведомления:', error);
        if (typeof showToast === 'function') showToast(error.message || 'Не удалось открыть уведомление');
    }
}
window.addEventListener('parknear:started', handlePushNotificationDeepLink);
if (document.readyState === 'complete') setTimeout(handlePushNotificationDeepLink, 0);

// ГЛОБАЛЬНЫЕ ФУНКЦИИ
window.initPushNotifications = initPushNotifications;
window.unsubscribePush = unsubscribePush;
window.isPushSupportedBrowser = isPushSupportedBrowser;
window.getPushNotificationState = getPushNotificationState;// ГЛОБАЛЬНЫЕ ФУНКЦИИ
// ============================================
window.initPushNotifications = initPushNotifications;
window.unsubscribePush = unsubscribePush;
window.isPushSupportedBrowser = isPushSupportedBrowser;
window.getPushNotificationState = getPushNotificationState;
