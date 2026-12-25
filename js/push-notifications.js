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
            ? 'Уведомления запрещены в настройках браузера или устройства. Разрешите их там, чтобы подключить Push.'
            : null
    };
}
// ============================================
// ПЛАШКА ПОДКЛЮЧЕНИЯ PUSH НА ГЛАВНОМ ЭКРАНЕ
// ============================================
let pushOptInStateRequest = null;
let pushOptInActionPending = false;

function setPushOptInBannerVisible(visible) {
    const banner = document.getElementById('pnPushOptInBanner');
    if (banner) banner.hidden = !visible;
}

async function refreshPushOptInBanner() {
    const banner = document.getElementById('pnPushOptInBanner');
    const toggle = document.getElementById('pnPushOptInToggle');
    const title = document.getElementById('pnPushOptInTitle');
    const description = document.getElementById('pnPushOptInDescription');
    if (!banner || !toggle) return;

    const userId = String(currentUser?.id || '');
    if (!userId || userId.startsWith('guest_') || window.isOfflineSession) {
        setPushOptInBannerVisible(false);
        return;
    }

    if (pushOptInStateRequest) return pushOptInStateRequest;
    const requestedUserId = userId;
    pushOptInStateRequest = (async () => {
        toggle.disabled = true;
        try {
            const state = await getPushNotificationState();
            if (!banner.isConnected) return;
            if (String(currentUser?.id || '') !== requestedUserId || window.isOfflineSession) {
                setPushOptInBannerVisible(false);
                return;
            }
            toggle.checked = state.subscribed === true;
            toggle.disabled = pushOptInActionPending || (!state.supported || state.permission === 'denied');
            if (state.subscribed) {
                setPushOptInBannerVisible(false);
                return;
            }
            if (title) title.textContent = state.supported
                ? 'Включите уведомления ParkNear'
                : 'Подключите уведомления ParkNear';
            if (description) description.textContent = state.reason ||
                'Получайте напоминания о парковке и важные обновления.';
            setPushOptInBannerVisible(true);
        } catch (error) {
            console.warn('ParkNear: не удалось проверить состояние Push для плашки:', error);
            // При сетевой ошибке не делаем вывод, что подписка отключена.
            setPushOptInBannerVisible(false);
        } finally {
            pushOptInStateRequest = null;
        }
    })();
    return pushOptInStateRequest;
}

async function togglePushOptInBanner() {
    const toggle = document.getElementById('pnPushOptInToggle');
    if (!toggle || pushOptInActionPending) return;
    pushOptInActionPending = true;
    toggle.disabled = true;
    try {
        if (!toggle.checked) {
            // Плашка предназначена для подключения. Отключение доступно в настройках.
            toggle.checked = false;
            return;
        }
        const success = await initPushNotifications();
        if (!success) {
            toggle.checked = false;
            return;
        }
        const state = await getPushNotificationState();
        toggle.checked = state.subscribed === true;
        if (state.subscribed) {
            setPushOptInBannerVisible(false);
            if (typeof showToast === 'function') showToast('Уведомления ParkNear включены');
        } else {
            toggle.checked = false;
            const description = document.getElementById('pnPushOptInDescription');
            if (description) description.textContent = 'Не удалось подтвердить подписку. Проверьте соединение и попробуйте ещё раз.';
        }
    } catch (error) {
        toggle.checked = false;
        const description = document.getElementById('pnPushOptInDescription');
        if (description) description.textContent = error.message || 'Не удалось включить уведомления. Попробуйте ещё раз.';
    } finally {
        pushOptInActionPending = false;
        if (toggle.isConnected) toggle.disabled = false;
        await refreshPushOptInBanner();
    }
}

window.refreshPushOptInBanner = refreshPushOptInBanner;
window.togglePushOptInBanner = togglePushOptInBanner;
window.addEventListener('focus', refreshPushOptInBanner);
window.addEventListener('online', refreshPushOptInBanner);
if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refreshPushOptInBanner();
    });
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
        if (typeof window.refreshPushOptInBanner === 'function') {
            await window.refreshPushOptInBanner();
        }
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
        if (typeof window.refreshPushOptInBanner === 'function') {
            await window.refreshPushOptInBanner();
        }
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
function renderModerationHistoryModal(items, selectedId) {
    document.getElementById('pnNotificationHistoryOverlay')?.remove();

    const overlay = document.createElement('div');
    overlay.id = 'pnNotificationHistoryOverlay';
    overlay.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:9000',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'padding:16px',
        'background:rgba(0,0,0,.62)'
    ].join(';');

    const dialog = document.createElement('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'pnNotificationHistoryTitle');
    dialog.style.cssText = [
        'display:flex',
        'flex-direction:column',
        'width:min(100%,520px)',
        'max-height:min(82dvh,720px)',
        'padding:18px',
        'border:1px solid var(--card-border)',
        'border-radius:18px',
        'background:var(--bg-elevated)',
        'color:var(--text-primary)',
        'box-shadow:0 20px 60px rgba(0,0,0,.3)'
    ].join(';');

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;';
    const title = document.createElement('h2');
    title.id = 'pnNotificationHistoryTitle';
    title.textContent = 'История заявок';
    title.style.cssText = 'margin:0;font-size:18px;';
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.textContent = 'Закрыть';
    closeButton.style.cssText = 'min-height:40px;padding:8px 12px;border:0;border-radius:10px;background:var(--surface-soft);color:var(--text-primary);font:inherit;';
    header.append(title, closeButton);

    const content = document.createElement('div');
    content.style.cssText = 'display:grid;grid-template-columns:minmax(0,1fr);gap:14px;min-height:0;overflow:hidden;';

    const list = document.createElement('div');
    list.style.cssText = 'display:flex;flex-direction:column;gap:7px;max-height:30dvh;overflow:auto;padding-right:2px;';

    const details = document.createElement('div');
    details.style.cssText = 'min-height:100px;overflow:auto;padding:14px;border:1px solid var(--card-border);border-radius:12px;background:var(--surface-soft);';

    const actionLabels = {
        create: 'Создание парковки',
        update: 'Изменение парковки',
        delete: 'Удаление парковки'
    };
    const statusLabels = {
        pending: 'На рассмотрении',
        approved: 'Одобрена',
        rejected: 'Отклонена'
    };
    let selectedButton = null;

    function renderDetails(item) {
        details.replaceChildren();
        const heading = document.createElement('strong');
        heading.textContent = actionLabels[item.action] || 'Заявка';
        const state = document.createElement('p');
        state.textContent = `Статус: ${statusLabels[item.status] || item.status || 'Неизвестен'}`;
        const idLine = document.createElement('p');
        idLine.textContent = `Номер заявки: ${item.id}`;
        const parkingLine = document.createElement('p');
        parkingLine.textContent = item.parkingId ? `Парковка: ${item.parkingId}` : '';
        const when = document.createElement('p');
        const dateValue = item.reviewedAt || item.createdAt;
        when.textContent = dateValue
            ? `Дата: ${new Date(dateValue).toLocaleString('ru-RU')}`
            : '';
        const reason = document.createElement('p');
        reason.textContent = item.reviewComment
            ? `Комментарий модератора: ${item.reviewComment}`
            : 'Комментарий модератора отсутствует.';
        [heading, state, idLine, parkingLine, when, reason].forEach(node => {
            if (node.textContent) {
                node.style.cssText = 'display:block;margin:0 0 8px;line-height:1.45;overflow-wrap:anywhere;';
                details.append(node);
            }
        });
        if (selectedButton) {
            selectedButton.style.outline = 'none';
        }
        selectedButton = Array.from(
            list.querySelectorAll('button[data-moderation-id]')
        ).find(button => button.dataset.moderationId === String(item.id)) || null;
        if (selectedButton) selectedButton.style.outline = '2px solid var(--accent)';
    }

    const safeItems = Array.isArray(items) ? items : [];
    if (!safeItems.length) {
        const empty = document.createElement('p');
        empty.textContent = 'Заявок пока нет.';
        list.append(empty);
        details.textContent = 'История заявок будет отображаться здесь.';
    }

    for (const item of safeItems) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.moderationId = String(item.id);
        button.textContent = `${actionLabels[item.action] || 'Заявка'} · ${statusLabels[item.status] || item.status}`;
        button.style.cssText = 'width:100%;min-height:42px;padding:10px 12px;text-align:left;border:1px solid var(--card-border);border-radius:10px;background:var(--bg-primary);color:var(--text-primary);font:inherit;';
        button.addEventListener('click', () => renderDetails(item));
        list.append(button);
    }

    const selected = safeItems.find(item => String(item.id) === String(selectedId)) || safeItems[0];
    if (selected) renderDetails(selected);

    const close = () => overlay.remove();
    closeButton.addEventListener('click', close);
    overlay.addEventListener('click', event => {
        if (event.target === overlay) close();
    });
    dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
            event.preventDefault();
            close();
        }
    });

    content.append(list, details);
    dialog.append(header, content);
    overlay.append(dialog);
    document.body.append(overlay);
    closeButton.focus();
}

let activeParkingReminderToken = null;

function openParkingReminderPrompt(reminderData) {
    const actionToken = String(reminderData?.actionToken || '');
    const parkingId = String(reminderData?.parkingId || '');
    const sessionId = String(reminderData?.sessionId || '');

    if (!/^[a-f0-9]{64}$/i.test(actionToken)) {
        throw new Error('Ссылка на действие парковки недействительна или устарела.');
    }
    if (activeParkingReminderToken === actionToken &&
        document.getElementById('pnParkingReminderOverlay')) {
        return true;
    }

    document.getElementById('pnParkingReminderOverlay')?.remove();
    activeParkingReminderToken = actionToken;

    const overlay = document.createElement('div');
    overlay.id = 'pnParkingReminderOverlay';
    overlay.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:10050',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'padding:18px',
        'background:rgba(0,0,0,.68)',
        'padding-bottom:calc(18px + env(safe-area-inset-bottom))'
    ].join(';');

    const dialog = document.createElement('section');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'pnParkingReminderTitle');
    dialog.style.cssText = [
        'box-sizing:border-box',
        'width:min(100%,440px)',
        'padding:22px',
        'border:1px solid var(--card-border)',
        'border-radius:22px',
        'background:var(--bg-elevated)',
        'color:var(--text-primary)',
        'box-shadow:0 24px 70px rgba(0,0,0,.36)'
    ].join(';');

    const title = document.createElement('h2');
    title.id = 'pnParkingReminderTitle';
    title.textContent = 'Вы всё ещё на парковке?';
    title.style.cssText = 'margin:0 0 10px;font-size:21px;line-height:1.25;';

    const description = document.createElement('p');
    description.textContent = 'Подтвердите, что вы остались на месте, или завершите парковочную сессию.';
    description.style.cssText = 'margin:0 0 20px;line-height:1.5;color:var(--text-secondary);';

    const actions = document.createElement('div');
    actions.style.cssText = 'display:grid;grid-template-columns:1fr;gap:10px;';

    const stillHereButton = document.createElement('button');
    stillHereButton.type = 'button';
    stillHereButton.textContent = 'Я ещё здесь';
    stillHereButton.style.cssText = [
        'width:100%',
        'min-height:54px',
        'padding:13px 16px',
        'border:0',
        'border-radius:14px',
        'background:var(--accent)',
        'color:#fff',
        'font:inherit',
        'font-weight:700',
        'font-size:16px'
    ].join(';');

    const finishButton = document.createElement('button');
    finishButton.type = 'button';
    finishButton.textContent = 'Завершить парковку';
    finishButton.style.cssText = [
        'width:100%',
        'min-height:54px',
        'padding:13px 16px',
        'border:1px solid var(--card-border)',
        'border-radius:14px',
        'background:var(--surface-soft)',
        'color:var(--text-primary)',
        'font:inherit',
        'font-weight:700',
        'font-size:16px'
    ].join(';');

    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    status.style.cssText = 'min-height:20px;margin:14px 0 0;line-height:1.4;font-size:14px;color:var(--text-secondary);';

    const closeAfterSuccess = () => {
        overlay.remove();
        activeParkingReminderToken = null;
    };

    async function submitAction(action) {
        stillHereButton.disabled = true;
        finishButton.disabled = true;
        status.textContent = 'Обрабатываем действие...';

        try {
            const apiBase = String(window.PARKNEAR_API_URL || '').replace(/\/$/, '');
            if (!apiBase) throw new Error('Сервер ParkNear недоступен.');

            const response = action === 'still_here'
                ? await fetch(apiBase + '/api/push/parking-reminder-actions/still-here', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ actionToken })
                })
                : await fetch(
                    apiBase + '/api/parking-sessions/active/' + encodeURIComponent(parkingId),
                    {
                        method: 'DELETE',
                        headers: { Authorization: 'Bearer ' + actionToken }
                    }
                );

            const result = await response.json().catch(() => ({}));
            if (!response.ok || result.success === false) {
                throw new Error(result.error || 'Не удалось обработать действие. Попробуйте ещё раз.');
            }

            if (action === 'finish_parking' &&
                typeof window.clearLocalActiveParking === 'function') {
                window.clearLocalActiveParking();
            }

            actions.replaceChildren();
            status.textContent = action === 'still_here'
                ? 'Присутствие подтверждено. Напоминание будет повторено позже.'
                : 'Парковочная сессия завершена. Спасибо!';
            status.style.color = 'var(--success, var(--text-primary))';

            const doneButton = document.createElement('button');
            doneButton.type = 'button';
            doneButton.textContent = 'Готово';
            doneButton.style.cssText = stillHereButton.style.cssText;
            doneButton.addEventListener('click', closeAfterSuccess);
            actions.append(doneButton);
            doneButton.focus();
        } catch (error) {
            status.textContent = error.message || 'Не удалось обработать действие.';
            stillHereButton.disabled = false;
            finishButton.disabled = false;
        }
    }

    stillHereButton.addEventListener('click', () => submitAction('still_here'));
    finishButton.addEventListener('click', () => {
        if (!parkingId) {
            status.textContent = 'Не удалось определить парковочную сессию. Откройте ParkNear и завершите её вручную.';
            return;
        }
        submitAction('finish_parking');
    });

    actions.append(stillHereButton, finishButton);
    dialog.append(title, description, actions, status);
    overlay.append(dialog);
    document.body.append(overlay);
    stillHereButton.focus();
    return true;
}

function consumeParkingReminderFragment() {
    const rawHash = String(window.location.hash || '').replace(/^#/, '');
    if (!rawHash) return null;

    const params = new URLSearchParams(rawHash);
    const actionToken = params.get('parking-reminder');
    if (!actionToken) return null;

    const reminderData = {
        actionToken,
        parkingId: params.get('parkingId') || '',
        sessionId: params.get('sessionId') || ''
    };

    const cleanUrl = new URL(window.location.href);
    cleanUrl.hash = '';
    cleanUrl.searchParams.delete('pn_push');
    window.history.replaceState(
        window.history.state,
        document.title,
        cleanUrl.pathname + cleanUrl.search
    );
    return reminderData;
}

async function openModerationFromNotification(moderationId) {
    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/users/me/moderation?limit=50`,
        {
            headers: notificationApiHeaders(),
            cache: 'no-store'
        }
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.success || !Array.isArray(result.moderations)) {
        throw new Error(result.error || 'Не удалось загрузить историю заявок');
    }

    const items = result.moderations;
    if (!items.some(item => String(item.id) === String(moderationId))) {
        const detailResponse = await fetch(
            `${window.PARKNEAR_API_URL}/api/users/me/moderation/${encodeURIComponent(moderationId)}`,
            { headers: notificationApiHeaders(), cache: 'no-store' }
        );
        const detailResult = await detailResponse.json().catch(() => ({}));
        if (detailResponse.ok && detailResult.success && detailResult.moderation) {
            items.unshift(detailResult.moderation);
        }
    }
    renderModerationHistoryModal(items, moderationId);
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
        if (data.action === 'focusParkingReminder') {
            openParkingReminderPrompt(data);
            return;
        }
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
    const reminderData = consumeParkingReminderFragment();
    if (reminderData) {
        try {
            openParkingReminderPrompt(reminderData);
        } catch (error) {
            console.error('Ошибка открытия подтверждения парковки из Push:', error);
            if (typeof showToast === 'function') showToast(error.message || 'Не удалось открыть напоминание');
        }
        return;
    }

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
// WindowClient.navigate может изменить только fragment без полной перезагрузки
// уже открытой PWA, поэтому обрабатываем и hashchange.
window.addEventListener('hashchange', handlePushNotificationDeepLink);
if (typeof document !== 'undefined' && document.readyState === 'complete') {
    setTimeout(handlePushNotificationDeepLink, 0);
}

// ГЛОБАЛЬНЫЕ ФУНКЦИИ
window.initPushNotifications = initPushNotifications;
window.unsubscribePush = unsubscribePush;
window.isPushSupportedBrowser = isPushSupportedBrowser;
window.getPushNotificationState = getPushNotificationState;
window.openParkingReminderPrompt = openParkingReminderPrompt;
