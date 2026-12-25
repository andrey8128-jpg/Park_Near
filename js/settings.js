// ---- НАСТРОЙКИ----
async function requestUserProfile(method = 'GET', updates = null) {
    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) {
        throw new Error('Сессия пользователя не найдена. Войдите заново.');
    }
    const options = {
        method,
        headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/json'
        },
        cache: 'no-store'
    };
    if (updates !== null) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(updates);
    }
    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/users/me/profile`,
        options
    );
    const result = await response.json();
    if (!response.ok || !result.success) {
        throw new Error(
            result.error || `Ошибка профиля: HTTP ${response.status}`
        );
    }
    return result.profile || {};
}
async function requestNotificationPreferences(method = 'GET', preferences = null) {
    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) throw new Error('Сессия пользователя не найдена. Войдите заново.');

    const options = {
        method,
        headers: {
            'Authorization': `Bearer ${token}`,
            'Accept': 'application/json'
        },
        cache: 'no-store'
    };
    if (preferences !== null) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(preferences);
    }

    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/users/me/notification-preferences`,
        options
    );
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.success) {
        throw new Error(result.error || `Ошибка настроек уведомлений: HTTP ${response.status}`);
    }
    return result.preferences || {};
}

async function loadNotificationPreferencesInline() {
    try {
        const preferences = await requestNotificationPreferences();
        const reminderToggle = document.getElementById('parkingReminderToggle');
        const delaySelect = document.getElementById('parkingReminderDelay');
        if (!reminderToggle || !delaySelect) return;
        reminderToggle.checked = preferences.parkingReminders === true;
        delaySelect.value = String(preferences.parkingReminderDelayMinutes || 120);
    } catch (error) {
        console.warn('Не удалось загрузить настройки напоминаний:', error);
        const status = document.getElementById('notificationPreferencesStatus');
        if (status) status.textContent = 'Не удалось загрузить настройки. Повторите попытку.';
    }
}

async function saveNotificationPreferencesInline() {
    const reminderToggle = document.getElementById('parkingReminderToggle');
    const delaySelect = document.getElementById('parkingReminderDelay');
    const saveButton = document.getElementById('saveNotificationPreferencesBtn');
    const status = document.getElementById('notificationPreferencesStatus');
    if (!reminderToggle || !delaySelect || !saveButton) return;

    const parkingReminders = reminderToggle.checked;
    const parkingReminderDelayMinutes = Number(delaySelect.value);
    if (![60, 120, 180, 240].includes(parkingReminderDelayMinutes)) {
        if (status) status.textContent = 'Выберите корректный интервал напоминания.';
        return;
    }

    saveButton.disabled = true;
    if (status) status.textContent = 'Сохраняем...';
    try {
        if (parkingReminders) {
            if (typeof window.getPushNotificationState !== 'function') {
                throw new Error('Модуль push-уведомлений ещё не загружен.');
            }
            const pushState = await window.getPushNotificationState();
            if (!pushState.supported || !pushState.subscribed) {
                throw new Error('Сначала включите общий переключатель уведомлений выше.');
            }
        }

        const saved = await requestNotificationPreferences('PATCH', {
            parkingReminders,
            parkingReminderDelayMinutes
        });
        reminderToggle.checked = saved.parkingReminders === true;
        delaySelect.value = String(saved.parkingReminderDelayMinutes || 120);
        if (status) status.textContent = 'Настройки сохранены.';
        if (typeof showToast === 'function') showToast('Настройки уведомлений сохранены');
    } catch (error) {
        console.error('Ошибка сохранения настроек напоминаний:', error);
        if (status) status.textContent = error.message || 'Не удалось сохранить настройки.';
    } finally {
        if (saveButton.isConnected) saveButton.disabled = false;
    }
}

window.saveNotificationPreferencesInline = saveNotificationPreferencesInline;

function renderSettingsInline() {
    const container = document.getElementById('settingsContentInline');
    if (!container) return;
    if (!currentUser) {
        container.innerHTML = '<p>Войдите для доступа к настройкам</p>';
        return;
    }
    const isDark = document.body.classList.contains('dark-theme');
    const isGuest = currentUser.id.startsWith('guest_');
    let html = '';
    // Тема
    html += `
        <div class="settings-row">
            <span class="settings-label">Тёмная тема</span>
            <label class="theme-switch" style="width: 51px; height: 31px;">
               <input type="checkbox" id="settingsThemeToggleInline" ${isDark ? 'checked' : ''} onchange="toggleTheme()">
                <span class="theme-slider"></span>
            </label>
        </div>
    `;
    if (!isGuest) {
              // Web Push
        // Разрешение браузера ещё не означает, что Push-подписка создана
        // и сохранена на сервере. Реальное состояние уточняется ниже.

        html += `
            <div class="settings-row">
                <span class="settings-label">
                ${window.pnIcon('bell', {size:18})}
                Push на этом устройстве
                </span>
                <label class="theme-switch" style="width: 51px; height: 31px;">
                    <input
                        type="checkbox"
                        id="pushToggle"
                        
                        onchange="togglePushNotifications()"
                    >
                    <span class="theme-slider"></span>
                </label>
            </div>
            <p id="pushSubscriptionStatus" class="pn-notification-status">
                Проверяем Push-подписку этого устройства...
            </p>
            <div class="pn-notification-preferences">
                <label class="pn-notification-preference-row" for="parkingReminderToggle">
                    <span>
                        <strong>Напоминание о долгой парковке</strong>
                        <small>Напомним отметить отъезд, если вы забыли</small>
                    </span>
                    <input type="checkbox" id="parkingReminderToggle">
                </label>
                <label class="pn-notification-delay-row" for="parkingReminderDelay">
                    <span>Напомнить через</span>
                    <select id="parkingReminderDelay">
                        <option value="60">1 час</option>
                        <option value="120" selected>2 часа</option>
                        <option value="180">3 часа</option>
                        <option value="240">4 часа</option>
                    </select>
                </label>
                <button
                    type="button"
                    id="saveNotificationPreferencesBtn"
                    class="pn-notification-save"
                    onclick="saveNotificationPreferencesInline()"
                >Сохранить настройки</button>
                <p id="notificationPreferencesStatus" class="pn-notification-status">
                    Для доставки напоминаний включите общий переключатель уведомлений.
                </p>
            </div>
        `;
        window.togglePushNotifications = async function() {
            const toggle = document.getElementById('pushToggle');
            if (!toggle) return;
            toggle.disabled = true;
            try {
                if (toggle.checked) {
                    const success = await initPushNotifications();
                    if (!success) {
                        toggle.checked = false;
                    }
                } else {
                    const success = await unsubscribePush();
                    if (!success) {
                        toggle.checked = true;
                    }
                }
            } finally {
                toggle.disabled = false;
            }
        };
        // Удалить аккаунт
        html += `
            <div class="settings-row" style="border-bottom: none;">
                <button class="btn-danger-text" onclick="deleteAccount()" style="padding: 8px 0;">Удалить аккаунт</button>
            </div>
        `;
    } else {
        html += `<div class="settings-row"><span style="color: var(--text-secondary);">Гостевой режим — настройки ограничены</span></div>`;
    }
    container.innerHTML = html;
    if (!isGuest) loadNotificationPreferencesInline();

    initializePushSettingsControls();
}
    function closeSettings() {
        document.getElementById('settingsOverlay').style.display = 'none';
}
    async function togglePushNotifications() {
    const toggle = document.getElementById('pushToggle');
    if (!toggle) return;
    toggle.disabled = true;
    try {
        if (toggle.checked) {
            const success = await initPushNotifications();
            if (!success) toggle.checked = false;
            if (typeof window.refreshPushOptInBanner === 'function') await window.refreshPushOptInBanner();
        } else {
            const success = await unsubscribePush();
            if (!success) toggle.checked = true;
            if (typeof window.refreshPushOptInBanner === 'function') await window.refreshPushOptInBanner();
        }
    } finally {
        toggle.disabled = false;
    }
}
window.togglePushNotifications = togglePushNotifications;

async function initializePushSettingsControls() {
    const pushToggle = document.getElementById('pushToggle');
    if (!pushToggle || typeof window.getPushNotificationState !== 'function') return;
    const status = document.getElementById('pushSubscriptionStatus');
    pushToggle.disabled = true;
    try {
        const state = await window.getPushNotificationState();
        if (!pushToggle.isConnected) return;
        pushToggle.checked = Boolean(state.subscribed);
        pushToggle.disabled = !state.supported;
        if (typeof window.refreshPushOptInBanner === 'function') await window.refreshPushOptInBanner();
        pushToggle.title = state.reason || '';
        if (status) {
            status.textContent = state.subscribed
                ? 'Push-подписка активна на этом устройстве.'
                : state.reason || (state.permission === 'denied'
                    ? 'Уведомления запрещены в настройках устройства.'
                    : 'Уведомления на этом устройстве не подключены.');
        }
    } catch (error) {
        if (!pushToggle.isConnected) return;
        // Preserve the last visible switch state on network/API errors.
        pushToggle.disabled = false;
        pushToggle.title = error.message || 'Не удалось проверить состояние уведомлений';
        if (status) {
            status.textContent = error.message ||
                'Не удалось проверить Push-подписку. Проверьте интернет и повторите попытку.';
        }
        console.warn('ParkNear: не удалось проверить push-подписку:', error);
    }
}

function renderSettings() {
        const contentEl = document.getElementById('settingsContent');
        if (!contentEl) {
            console.error('Элемент settingsContent не найден!');
            return;
        }
        if (!currentUser) {
            contentEl.innerHTML = '<p style="text-align:center;color:var(--text-secondary);">Пожалуйста, войдите в аккаунт</p>';
            return;
        }
        const isDark = document.body.classList.contains('dark-theme');
        const isGuest = currentUser.id.startsWith('guest_');
        let html = '';
        html += `<div class="settings-section">
        <div class="settings-section-header">Основные</div>
        <div class="settings-row">
            <span class="settings-label">Тёмная тема</span>
            <label class="theme-switch" style="width: 51px; height: 31px;">
                <input type="checkbox" id="settingsThemeToggle" ${isDark ? 'checked' : ''} onchange="toggleTheme()">
                <span class="theme-slider"></span>
            </label>
        </div>
    </div>`;
        if (!isGuest) {
            html += `<div class="settings-section">
                <div class="settings-section-header">Push-уведомления</div>
                <div class="settings-row">
                    <span class="settings-label">${window.pnIcon('bell', {size:18})} Push на этом устройстве</span>
                    <label class="theme-switch" style="width: 51px; height: 31px;">
                        <input type="checkbox" id="pushToggle" onchange="togglePushNotifications()">
                        <span class="theme-slider"></span>
                    </label>
                </div>
                <p id="pushSubscriptionStatus" class="pn-notification-status">
                    Проверяем Push-подписку этого устройства...
                </p>
                <div class="pn-notification-preferences">
                    <label class="pn-notification-preference-row" for="parkingReminderToggle">
                        <span>
                            <strong>Напоминание о длительной парковке</strong>
                            <small>Напомним отметить отъезд, если вы забыли</small>
                        </span>
                        <input type="checkbox" id="parkingReminderToggle">
                    </label>
                    <label class="pn-notification-delay-row" for="parkingReminderDelay">
                        <span>Напомнить через</span>
                        <select id="parkingReminderDelay">
                            <option value="60">1 час</option>
                            <option value="120" selected>2 часа</option>
                            <option value="180">3 часа</option>
                            <option value="240">4 часа</option>
                        </select>
                    </label>
                    <button type="button" id="saveNotificationPreferencesBtn"
                        class="pn-notification-save" onclick="saveNotificationPreferencesInline()">
                        Сохранить настройки
                    </button>
                    <p id="notificationPreferencesStatus" class="pn-notification-status">
                        Для доставки напоминаний включите Push-уведомления.
                    </p>
                </div>
            </div>`;

            const car = currentUser.car || {};
            const carName = escapeHtml(
                [car.brand, car.model].filter(Boolean).join(' ') || 'Не указан'
            );
            const nickname = escapeHtml(currentUser.nickname || 'Не указан');
            html += `<div class="settings-section">
            <div class="settings-section-header">Автомобиль</div>
            <div class="settings-row">
                <span class="settings-label">Моё авто</span>
                <span class="settings-value">
                    ${carName}
                   <button class="settings-edit-btn" onclick="event.stopPropagation(); editCarDataFromSettings()">
                    ${window.pnIcon('edit', {size:16})}
                   </button>
                </span>
            </div>
        </div>`;
            html += `<div class="settings-section">
            <div class="settings-section-header">Профиль</div>
            <div class="settings-row">
                <span class="settings-label">Никнейм</span>
                <span class="settings-value">
                    ${nickname}
                    <button class="settings-edit-btn" onclick="event.stopPropagation(); editNickname()">
                    ${window.pnIcon('edit', {size:16})}
                    </button>
                </span>
            </div>
        </div>`;
            html += `<div class="settings-section">
            <button class="btn-danger-text" onclick="deleteAccount()">Удалить аккаунт</button>
        </div>`;
        } else {
            html += `<div class="settings-section">
            <div class="settings-row">
                <span class="settings-label" style="color: var(--text-secondary);">Гостевой режим — настройки ограничены</span>
            </div>
        </div>`;
        }
        contentEl.innerHTML = html;
        syncThemeToggles();
        if (!isGuest) {
            loadNotificationPreferencesInline();
            initializePushSettingsControls();
        }
}


async function saveNickname(newNickname) {
    if (!currentUser) return;
    const nick = String(
        newNickname ||
        document.getElementById('settingsNickname')?.value ||
        ''
    ).trim();
    if (!nick) {
        alert('Введите никнейм');
        return;
    }
    try {
        const profile = await requestUserProfile('PATCH', {
            nickname: nick
        });
        currentUser.nickname = profile.nickname || nick;
        localStorage.setItem(
            'tgUser',
            JSON.stringify(currentUser)
        );
        if (
            document.getElementById('settingsOverlay')
                ?.style?.display === 'flex'
        ) {
            renderSettings();
        }
        showToast('Никнейм сохранён');
    } catch (error) {
        console.error('Ошибка сохранения никнейма:', error);
        alert('Ошибка: ' + error.message);
    }
}
async function saveCarData() {
    if (!currentUser) {
        alert('Необходимо авторизоваться');
        return;
    }
    const brand = document.getElementById('carBrandSelect')?.value;
    const model = document.getElementById('carModelSelect')?.value;
    const color = document.getElementById('carColorSelect')?.value;
    const plate = document.getElementById('carPlateInput')
        ?.value?.trim()?.toUpperCase();
    if (!brand || !model) {
        alert('Пожалуйста, выберите марку и модель');
        return;
    }
    const car = {
        brand,
        model,
        color: color || null,
        plate: plate || null
    };
    try {
        await requestUserProfile('PATCH', { car });
        currentUser.car = car;
        closeCarEditor();
        const panel = document.getElementById('panel');
        if (
            panel?.classList.contains('active') &&
            document.getElementById('panelTitle')?.textContent === 'Профиль'
        ) {
            renderProfile(document.getElementById('panelContent'));
        }
        if (
            document.getElementById('settingsOverlay')
                ?.style?.display === 'flex'
        ) {
            renderSettings();
        }
        showToast('Автомобиль сохранён');
    } catch (error) {
        console.error('Ошибка сохранения автомобиля:', error);
        alert('Ошибка сохранения: ' + error.message);
    }
}
async function removeCar() {
    if (!currentUser) {
        alert('Необходимо авторизоваться');
        return;
    }
    if (!confirm('Удалить данные об автомобиле?')) return;
    try {
        await requestUserProfile('PATCH', {
            car: {}
        });
        currentUser.car = {};
        const panel = document.getElementById('panel');
        if (
            panel?.classList.contains('active') &&
            document.getElementById('panelTitle')?.textContent === 'Профиль'
        ) {
            renderProfile(document.getElementById('panelContent'));
        }
        showToast('Автомобиль удалён');
    } catch (error) {
        console.error('Ошибка удаления автомобиля:', error);
        alert('Не удалось удалить автомобиль: ' + error.message);
    }
}
    function getUserParkingSettings() {
    const defaults = { spotArea: 12.5}; // ← объявляем defaults
    if (currentUser && currentUser.parkingSettings) {
        const s = currentUser.parkingSettings;
        return { spotArea: s.spotArea || defaults.spotArea };
    }
    const saved = localStorage.getItem('parkingSettings');
    if (saved) {
        try {
            const parsed = JSON.parse(saved);
            return { spotArea: parsed.spotArea || defaults.spotArea };
        } catch (e) {}
    }
    return defaults;
}

