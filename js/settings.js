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
                Уведомления о парковках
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

    const pushToggle = document.getElementById('pushToggle');
    if (pushToggle && typeof window.getPushNotificationState === 'function') {
        pushToggle.disabled = true;
        window.getPushNotificationState().then(state => {
            if (!pushToggle.isConnected) return;
            pushToggle.checked = Boolean(state.subscribed);
            pushToggle.disabled = !state.supported;
            if (!state.supported && state.reason) {
                pushToggle.title = state.reason;
            }
        }).catch(error => {
            if (!pushToggle.isConnected) return;
            pushToggle.checked = false;
            pushToggle.disabled = false;
            pushToggle.title = error.message || 'Не удалось проверить состояние уведомлений';
            console.warn('ParkNear: не удалось проверить push-подписку:', error);
        });
    }
}
    function closeSettings() {
        document.getElementById('settingsOverlay').style.display = 'none';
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

