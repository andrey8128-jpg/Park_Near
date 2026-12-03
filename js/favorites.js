// ===================== ИЗБРАННОЕ: POSTGRESQL =====================
async function favoritesRequest(path = '', method = 'GET', sessionToken = null) {
    const token = sessionToken ?? localStorage.getItem('parkNearSessionToken');
    if (!token) {
        throw new Error('Необходимо войти в аккаунт');
    }
    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/users/me/favorites${path}`,
        {
            method,
            headers: {
                'Authorization': `Bearer ${token}`,
                'Accept': 'application/json'
            },
            cache: 'no-store'
        }
    );
    const result = await response.json();
    if (!response.ok || !result.success) {
        throw new Error(
            result.error || `Ошибка избранного: HTTP ${response.status}`
        );
    }
    return result;
}
async function syncOfflineFavoritesQueue() {
    const userId = String(currentUser?.id ?? '').trim();
    const sessionToken = localStorage.getItem('parkNearSessionToken');
    if (
        !navigator.onLine ||
        !userId ||
        !sessionToken ||
        !window.ParkNearOffline ||
        window._favoritesSyncing
    ) return;

    window._favoritesSyncing = true;
    try {
        // Читаем только операции аккаунта, который инициировал синхронизацию.
        const queue = await ParkNearOffline.getQueue(userId);
        for (const item of queue) {
            // Не продолжаем синхронизацию, если аккаунт или его сессия сменились.
            if (
                String(currentUser?.id ?? '') !== userId ||
                localStorage.getItem('parkNearSessionToken') !== sessionToken
            ) break;

            if (
                String(item.userId ?? '') !== userId ||
                !['favorite_add', 'favorite_remove'].includes(item.type)
            ) continue;

            const parkingId = item.payload?.parkingId;
            if (!parkingId) continue;

            try {
                await favoritesRequest(
                    `/${encodeURIComponent(parkingId)}`,
                    item.type === 'favorite_add' ? 'POST' : 'DELETE',
                    sessionToken
                );
                // Удаляем только подтверждённую операцию конкретного пользователя.
                await ParkNearOffline.removeFromQueue(item.id);
            } catch (error) {
                console.warn('Ошибка синхронизации избранного:', error);
                break;
            }
        }
    } catch (error) {
        console.error('Ошибка обработки очереди избранного:', error);
    } finally {
        window._favoritesSyncing = false;
    }
}
window.addEventListener('online', syncOfflineFavoritesQueue);
async function isFavorite(parkingId) {
    if (!currentUser?.id || !parkingId) return false;

    try {
        const result = await favoritesRequest(
            `/${encodeURIComponent(parkingId)}`
        );

        return Boolean(result.favorite);
    } catch (error) {
        console.error('Ошибка проверки избранного:', error);
        return false;
    }
}

async function updateFavoriteCenterButton() {
    const btn = document.querySelector(
        '#centerSheetContent .parking-favorite-btn'
    );

    if (!btn || !currentParkingId) return;

    const favorite = await isFavorite(currentParkingId);

   btn.innerHTML = window.pnIcon('heart', {
    size: 20
});

btn.classList.toggle('is-favorite', favorite);
    btn.classList.toggle('is-favorite', favorite);
}

async function toggleFavorite(parkingId, parkingData) {
    if (!currentUser?.id || !parkingId) {
        showToast('Необходимо войти в аккаунт');
        return;
    }

    const cacheKey = `favorites_${String(currentUser.id)}`;
    const id = String(parkingId);

    try {
        // Получаем локальное избранное
        let cachedFavorites = [];
        if (window.ParkNearOffline) {
            const cached = await ParkNearOffline.getUserData(cacheKey);
            if (Array.isArray(cached)) {
                cachedFavorites = cached;
            }
        }
        const localIndex = cachedFavorites.findIndex(
            item => String(item.parkingId) === id
        );

        // Офлайн-режим
        if (!navigator.onLine) {
            if (!window.ParkNearOffline) {
                throw new Error('Локальное хранилище недоступно');
            }

            if (localIndex !== -1) {
                cachedFavorites.splice(localIndex, 1);

                await ParkNearOffline.addToQueue({
                    type: 'favorite_remove',
                    userId: String(currentUser.id),
                    payload: { parkingId: id }
                });
            } else {
                cachedFavorites.push({
                    parkingId: id,
                    parking: parkingData || {},
                    savedAt: Date.now()
                });

                await ParkNearOffline.addToQueue({
                    type: 'favorite_add',
                    userId: String(currentUser.id),
                    payload: {
                        parkingId: id,
                        parking: parkingData || {}
                    }
                });
            }
            await ParkNearOffline.saveUserData(
                cacheKey,
                cachedFavorites
            );

            const isNowFavorite = localIndex === -1;
            const btn = document.querySelector(
                '#centerSheetContent .parking-favorite-btn'
            );

            if (btn) {
               btn.innerHTML = isNowFavorite
                    ? '<span>♥</span>'
                    : '<span>♡</span>';

                btn.classList.toggle('is-favorite', isNowFavorite);
            }
            await loadFavoritesInline(true);
            await refreshProfileFavoritesCount(cachedFavorites.length);
            showToast(
                isNowFavorite
                    ? 'Сохранено офлайн. Синхронизация ожидает подключения'
                    : 'Удалено офлайн. Синхронизация ожидает подключения'
            );
            return;
        }
        // Онлайн-режим
        const favorite = await isFavorite(id);
        if (favorite) {
            await favoritesRequest(
                `/${encodeURIComponent(id)}`,
                'DELETE'
            );
        } else {
            await favoritesRequest(
                `/${encodeURIComponent(id)}`,
                'POST'
            );
        }
        // Обновляем локальный кеш после успешного ответа сервера
        if (window.ParkNearOffline) {
            const result = await favoritesRequest();
            await ParkNearOffline.saveUserData(
                cacheKey,
                Array.isArray(result.favorites)
                    ? result.favorites
                    : []
            );
        }
        await updateFavoriteCenterButton();
        await loadFavoritesInline(true);
        await refreshProfileFavoritesCount();
        showToast(
            favorite
                ? 'Удалено из избранного'
                : 'Добавлено в избранное'
        );
    } catch (error) {
        console.error('Ошибка изменения избранного:', error);
        alert(error.message || 'Не удалось изменить избранное');
    }
}
async function toggleFavoriteCenter() {
    if (!currentParkingId || !currentParkingData) return;

    await toggleFavorite(
        currentParkingId,
        currentParkingData
    );
}
async function loadFavoritesInline(force = false) {
    const container = document.getElementById(
        'favoritesListContainer'
    );
    if (!container || !currentUser?.id) return;
    if (!force && window._favoritesLoading) return;
    window._favoritesLoading = true;
    container.innerHTML =
        '<div style="text-align:center;padding:20px;color:var(--text-secondary);">Загрузка...</div>';

    const cacheKey = `favorites_${String(currentUser.id)}`;
    try {
        let favorites = [];
        try {
            // Пробуем получить избранное с сервера
            const result = await favoritesRequest();

            favorites = Array.isArray(result.favorites)
                ? result.favorites
                : [];
            // Сохраняем данные в IndexedDB
            if (window.ParkNearOffline) {
                await ParkNearOffline.saveUserData(
                    cacheKey,
                    favorites
                );
            }
        } catch (serverError) {
            console.warn(
                'Не удалось загрузить избранное с сервера:',
                serverError
            );
            // Пробуем получить избранное из локального кеша
            if (!window.ParkNearOffline) {
                throw serverError;
            }
            const cachedFavorites =
                await ParkNearOffline.getUserData(cacheKey);
            if (!Array.isArray(cachedFavorites)) {
                throw serverError;
            }
            favorites = cachedFavorites;
        }
        if (!favorites.length) {
            container.innerHTML =
                '<div style="text-align:center;padding:25px;color:var(--text-secondary);"><div style="font-size:32px;">♡</div><div>Нет сохранённых парковок</div></div>';

            await refreshProfileFavoritesCount(0);
            return;
        }
        

container.innerHTML = favorites.map(item => {
    const data = item.parking || {};
    const id = String(item.parkingId);

    const occupancy = window.getParkingOccupancyStatus(data);
    const free = Number(occupancy.freeSpots);

    const statusLabels = {
        free: 'Есть места',
        limited: 'Мало мест',
        occupied: 'Мест нет',
        unknown: 'Нет актуальных данных',
        stale: 'Нет актуальных данных'
    };

    const statusClasses = {
        free: 'free',
        limited: 'limited',
        occupied: 'occupied',
        unknown: 'unknown',
        stale: 'unknown'
    };

    const status = statusLabels[occupancy.status]
        || 'Нет актуальных данных';

    const cls = statusClasses[occupancy.status]
        || 'unknown';

    const showFreeCount =
        ['free', 'limited', 'occupied'].includes(occupancy.status)
        && Number.isFinite(free);

    const lastUpdateText = window.getParkingLastUpdateText
        ? window.getParkingLastUpdateText(occupancy.updatedAt)
        : 'Время обновления неизвестно';

    return `
        <article class="pn-profile-favorite"
                 data-parking-id="${escapeHtml(id)}">

            <div class="pn-profile-favorite-info"
                 data-open-favorite="true">

                <div class="pn-profile-favorite-title">
                    ${escapeHtml(data.name || 'Парковка')}
                </div>

                <div class="pn-profile-favorite-address">
                    ${escapeHtml(data.address || data.street || '')}
                </div>

                <div class="pn-profile-favorite-bottom">

                    <div class="pn-profile-favorite-status ${cls}">
                        <span class="pn-profile-favorite-dot"></span>
                        ${status}
                    </div>

                    ${showFreeCount ? `
                        <span class="pn-profile-favorite-count">
                            ${free} мест
                        </span>
                    ` : ''}

                </div>

                <div class="pn-profile-favorite-update">
                    ${escapeHtml(lastUpdateText)}
                </div>

            </div>

            <button
                type="button"
                class="pn-profile-favorite-remove"
                data-remove-favorite="true"
                aria-label="Удалить из избранного">
                ♥
            </button>

        </article>
    `;
}).join('');

// Открытие парковки
container.querySelectorAll('[data-open-favorite]')
    .forEach(element => {
        element.addEventListener('click', () => {
            const id = element
                .closest('[data-parking-id]')
                ?.dataset.parkingId;

            if (id) {
                openFavoriteParking(id);
            }
        });
    });

// Удаление парковки
container.querySelectorAll('[data-remove-favorite]')
    .forEach(button => {
        button.addEventListener('click', event => {
            event.stopPropagation();

            const id = button
                .closest('[data-parking-id]')
                ?.dataset.parkingId;

            if (id) {
                removeFromFavorites(id);
            }
        });
    });
        await refreshProfileFavoritesCount(favorites.length);
    } catch (error) {
        console.error('Ошибка загрузки избранного:', error);

        container.innerHTML =
            '<div style="text-align:center;padding:20px;color:var(--text-secondary);">Не удалось загрузить избранное</div>';

    } finally {
        window._favoritesLoading = false;
    }
}
async function openFavoriteParking(parkingId) {
    if (!parkingId) return;

    const id = String(parkingId);

    try {
        let data = parkingDataCache?.[id] || null;

        if (!data && window.ParkNearOffline) {
            const cachedParkings =
                await ParkNearOffline.getParkings();

            data = cachedParkings?.[id] || null;
        }
        if (!data && navigator.onLine) {
            const response = await fetch(
                `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(id)}`,
                { cache: 'no-store' }
            );
            const result = await response.json();

            if (!response.ok || !result.success) {
                throw new Error(
                    result.error || 'Парковка не найдена'
                );
            }
            data = result.parking;

            if (data && window.ParkNearOffline) {
                const cachedParkings =
                    await ParkNearOffline.getParkings();

                cachedParkings[id] = data;

                await ParkNearOffline.saveParkings(
                    cachedParkings
                );
            }
        }
        if (!data) {
            throw new Error(
                navigator.onLine
                    ? 'Парковка не найдена'
                    : 'Эта парковка не сохранена на устройстве'
            );
        }
        parkingDataCache[id] = data;

        if (data.lat == null || data.lng == null) {
            throw new Error('У парковки отсутствуют координаты');
        }
        // Открываем карту и карточку выбранной парковки
        focusMap(
            Number(data.lat),
            Number(data.lng),
            id
        );
    } catch (error) {
        console.error(
            'Ошибка открытия избранной парковки:',
            error
        );
        showToast(
            error.message || 'Не удалось открыть парковку'
        );
    }
}
async function removeFromFavorites(parkingId) {
    if (!currentUser?.id || !parkingId) return;
    const id = String(parkingId);
    const cacheKey = `favorites_${String(currentUser.id)}`;
    try {
        if (!window.ParkNearOffline) {
            throw new Error('Локальное хранилище недоступно');
        }
        let cachedFavorites = await ParkNearOffline.getUserData(cacheKey);
        if (!Array.isArray(cachedFavorites)) cachedFavorites = [];
        if (!navigator.onLine) {
            cachedFavorites = cachedFavorites.filter(
                item => String(item.parkingId) !== id
            );
            await ParkNearOffline.saveUserData(cacheKey, cachedFavorites);
            await ParkNearOffline.addToQueue({
                type: 'favorite_remove',
                userId: String(currentUser.id),
                payload: { parkingId: id }
            });
            if (currentParkingId === id) {
                const btn = document.querySelector(
                    '#centerSheetContent .parking-favorite-btn'
                );
                if (btn) {
                    btn.innerHTML = '<span>♡</span>';
                    btn.classList.remove('is-favorite');
                }
            }
            await loadFavoritesInline(true);
            await refreshProfileFavoritesCount(cachedFavorites.length);
            showToast('Удалено офлайн. Синхронизация ожидает подключения');
            return;
        }
        await favoritesRequest(`/${encodeURIComponent(id)}`, 'DELETE');
        const result = await favoritesRequest();
        cachedFavorites = Array.isArray(result.favorites)
            ? result.favorites
            : [];
        await ParkNearOffline.saveUserData(cacheKey, cachedFavorites);
        if (currentParkingId === id) {
            await updateFavoriteCenterButton();
        }
        await loadFavoritesInline(true);
        await refreshProfileFavoritesCount(cachedFavorites.length);
        showToast('Удалено из избранного');
    } catch (error) {
        console.error('Ошибка удаления избранного:', error);
        alert(error.message || 'Не удалось удалить парковку');
    }
}
async function getFavoritesCount() {
    if (!currentUser?.id) return 0;
    try {
        const result = await favoritesRequest();
        return Number(result.count) || 0;
    } catch (error) {
        console.error('Ошибка подсчёта избранного:', error);
        return 0;
    }
}
async function refreshProfileFavoritesCount(count = null) {
    if (count === null) {
        count = await getFavoritesCount();
    }
    document.querySelectorAll('.pn-profile-row').forEach(row => {
        const title = row.querySelector('strong');
        const counter = row.querySelector('small');
        if (
            title?.textContent.trim() === 'Избранные парковки' &&
            counter
        ) {
            counter.textContent =
                `${count} ${count === 1 ? 'парковка' : 'парковок'}`;
        }
    });
    return count;
}
// Главная функция рендера (без вложенных дублей!)
function renderFavorites(content) {
    if (!content) return;
    if (!currentUser) {
        content.innerHTML = `
    <div class="pn-fav-empty">
        <div class="pn-fav-locked-icon">
            ${window.pnIcon('lock', {size:32})}
        </div>
        <h3>Войдите в аккаунт</h3>
        <p>После входа здесь будут сохранённые парковки.</p>
    </div>
`;
        return;
    }
    content.innerHTML = `
        <div class="pn-favorites">
            <div class="pn-fav-header"><div><h2>Избранное</h2><p id="pnFavSubtitle">Загрузка...</p></div><div class="pn-fav-header-icon">♥</div></div>
<button type="button" class="pn-address-entry" onclick="openMyAddresses()">
    <span class="pn-address-entry-icon">
        ${window.pnIcon('mapPin', { size: 23 })}
    </span>
    <span class="pn-address-entry-info">
        <strong>Мои адреса</strong>
        <small>Дом, работа и парковки рядом</small>
    </span>
    <span class="pn-address-entry-arrow">›</span>
</button>

            <div class="pn-fav-search"><span>⌕</span><input id="pnFavSearch" type="search" placeholder="Поиск парковки..." autocomplete="off"><button id="pnFavClearSearch" type="button">×</button></div>
            <div class="pn-fav-filters">
                <button class="pn-fav-filter active" data-sort="recent">Недавние</button>
                <button class="pn-fav-filter" data-sort="free">Свободные</button>
                <button class="pn-fav-filter" data-sort="distance">Ближайшие</button>
            </div>
            <div id="pnFavList" class="pn-fav-list"><div class="pn-fav-loading"><div class="pn-fav-spinner"></div><span>Загрузка...</span></div></div>
        </div>`;
    const list = document.getElementById('pnFavList');
    const searchInput = document.getElementById('pnFavSearch');
    const clearSearch = document.getElementById('pnFavClearSearch');
    const subtitle = document.getElementById('pnFavSubtitle');
    const filterButtons = document.querySelectorAll('.pn-fav-filter');
    let favorites = [], currentSort = 'recent', searchValue = '';
    const city = userCityPrefs?.city || currentCity || '';
    // Вспомогательные функции избранного
function getFree(parking) {
    const total = Number(parking?.totalSpots) || 0;
    const occupied = Number(parking?.occupiedSpots) || 0;
        return Math.max(0, total - occupied);
}
function getDistance(parking) {
    const location =
        typeof lastKnownLocation !== 'undefined'
            ? lastKnownLocation
            : null;
    if (
        !location ||
        parking?.lat == null ||
        parking?.lng == null ||
        typeof getDistanceInMeters !== 'function'
    ) {
        return Infinity;
    }
    return getDistanceInMeters(
        location.lat,
        location.lng,
        Number(parking.lat),
        Number(parking.lng)
    );
}
function getOccupancyClass(parking) {
    const result = window.getParkingOccupancyStatus(parking);
    const classes = {
        free: 'good',
        limited: 'low',
        occupied: 'critical',
        unknown: 'unknown',
        stale: 'unknown'
    };
    return classes[result.status] || 'unknown';
}
function getOccupancyText(parking) {
    const result = window.getParkingOccupancyStatus(parking);
    const labels = {
        free: 'Есть места',
        limited: 'Мало мест',
        occupied: 'Мест нет',
        unknown: 'Нет актуальных данных',
        stale: 'Нет актуальных данных'
    };
    return labels[result.status] || 'Нет актуальных данных';
}
function formatDistance(distance) {
    if (!Number.isFinite(distance)) return '';
    return distance < 1000
        ? `${Math.round(distance)} м`
        : `${(distance / 1000).toFixed(1)} км`;
}
function renderList() {
        if (!list) return;
        const query = searchValue.toLowerCase();
        let filtered = favorites.filter(item => {
            const p = item.parking || item;
            if (city) {
                const pc = String(p.city || item.city || '').toLowerCase();
                if (pc && pc !== city.toLowerCase()) return false;
            }
            if (!query) return true;
            return [p.name, p.address, p.street, p.city].some(v => String(v || '').toLowerCase().includes(query));
        });
        filtered.sort((a, b) => {
            const pa = a.parking || a, pb = b.parking || b;
            if (currentSort === 'free') return getFree(pb) - getFree(pa);
            if (currentSort === 'distance') return getDistance(pa) - getDistance(pb);
            return Number(b.savedAt || 0) - Number(a.savedAt || 0);
        });
        if (subtitle) subtitle.textContent = `${filtered.length} ${filtered.length === 1 ? 'парковка' : filtered.length < 5 ? 'парковки' : 'парковок'}`;
        if (!filtered.length) {
            list.innerHTML = `<div class="pn-fav-empty"><div class="pn-fav-empty-icon">
            ${window.pnIcon('search', {size:30})}
            </div>
            <h3>${query ? 'Ничего не найдено' : 'Избранное пусто'}</h3><p>${query ? 'Попробуйте изменить запрос.' : 'Добавляйте парковки в избранное.'}</p>${!query ? '<button type="button" id="pnFavShowMap">Найти парковку</button>' : ''}</div>`;
            list.querySelector('#pnFavShowMap')?.addEventListener('click', showMap);
            return;
        }
        list.innerHTML = filtered.map(item => {
            const p = item.parking || item;
            const id = item.parkingId || p.id;
            const dist = getDistance(p);
            return `<article class="pn-fav-card" data-parking-id="${escapeHtml(String(id))}">
                <button class="pn-fav-card-main" type="button">
                    <div class="pn-fav-card-icon">
                    ${window.pnIcon('parking', {size:24})}
                    </div>
                    <div class="pn-fav-card-info">
                        <div class="pn-fav-card-title">${escapeHtml(p.name || 'Без названия')}</div>
                        ${p.address ? `<div class="pn-fav-card-address">${escapeHtml(p.address)}</div>` : ''}
                        <div class="pn-fav-card-meta">
                            <span class="pn-fav-occupancy ${getOccupancyClass(p)}"><i></i>${escapeHtml(getOccupancyText(p))}</span>
                            ${Number.isFinite(dist) ? `<span>${formatDistance(dist)}</span>` : ''}
                        </div>
                    </div>
                    <span class="pn-fav-card-arrow">›</span>
                </button>
                <button class="pn-fav-remove"
                    data-remove-id="${escapeHtml(String(id))}"
                    aria-label="Удалить из избранного">
                    ${window.pnIcon('heart', {size:18})}
                </button>
            </article>`;
                }).join('');

        // Открытие парковки
        list.querySelectorAll('.pn-fav-card-main')
            .forEach(button => {
                button.addEventListener('click', () => {
                    const id = button
                        .closest('[data-parking-id]')
                        ?.dataset.parkingId;

                    if (id) {
                        openFavoriteParking(id);
                    }
                });
            });

        // Удаление из избранного
        list.querySelectorAll('.pn-fav-remove')
            .forEach(button => {
                button.addEventListener('click', event => {
                    event.stopPropagation();

                    const id = button.dataset.removeId;

                    if (id) {
                        removeFromFavorites(id);
                    }
                });
            });
        list.querySelectorAll('.pn-fav-card-main').forEach(b => b.addEventListener('click', function () {
            const id = this.closest('.pn-fav-card')?.dataset?.parkingId;
            if (id) highlightAndShowParking(id);
        }));
        list.querySelectorAll('.pn-fav-remove').forEach(b => b.addEventListener('click', function (e) {
            e.stopPropagation();
            if (this.dataset.removeId) removeFromFavorites(this.dataset.removeId);
        }));
    }
    searchInput?.addEventListener('input', function () {
        searchValue = this.value.trim();
        if (clearSearch) clearSearch.hidden = !searchValue;
        renderList();
    });
    clearSearch?.addEventListener('click', () => {
        searchInput.value = ''; searchValue = ''; clearSearch.hidden = true; renderList(); searchInput.focus();
    });
    filterButtons.forEach(b => b.addEventListener('click', function () {
        filterButtons.forEach(x => x.classList.remove('active'));
        this.classList.add('active');
        currentSort = this.dataset.sort || 'recent';
        renderList();
    }));
           // Загрузка избранного с поддержкой offline
    async function loadFavorites() {
        const cacheKey = `favorites_${String(currentUser.id)}`;
        try {
            await syncOfflineFavoritesQueue();
            const result = await favoritesRequest();
            const serverFavorites = Array.isArray(result.favorites)
                ? result.favorites
                : [];
            favorites = serverFavorites
                .filter(item => item?.parkingId)
                .map(item => {
                    const parking = item.parking || {};
                    return {
                        ...parking,
                        parkingId: String(item.parkingId),
                        savedAt: Number(item.savedAt) || 0,
                        parking: {
                            ...parking,
                            id: String(item.parkingId)
                        }
                    };
                });
            if (window.ParkNearOffline) {
                await ParkNearOffline.saveUserData(
                    cacheKey,
                    serverFavorites
                );
            }
            if (!content.isConnected || !content.querySelector('#pnFavList')) {
                return;
            }
            renderList();
        } catch (error) {
            console.warn('Не удалось загрузить избранное с сервера:', error);
            if (window.ParkNearOffline) {
                try {
                    const cachedFavorites =
                        await ParkNearOffline.getUserData(cacheKey);
                    if (Array.isArray(cachedFavorites)) {
                        favorites = cachedFavorites
                            .filter(item => item?.parkingId)
                            .map(item => {
                                const parking = item.parking || {};
                                return {
                                    ...parking,
                                    parkingId: String(item.parkingId),
                                    savedAt: Number(item.savedAt) || 0,
                                    parking: {
                                        ...parking,
                                        id: String(item.parkingId)
                                    }
                                };
                            });

                        if (
                            content.isConnected &&
                            content.querySelector('#pnFavList')
                        ) {
                            renderList();
                            return;
                        }
                    }
                } catch (cacheError) {
                    console.error('Ошибка чтения локального избранного:', cacheError);
                }
            }
            if (list) {
                list.innerHTML = `
                    <div class="pn-fav-empty">
                        <div class="pn-fav-empty-icon">⚠️</div>
                        <h3>Не удалось загрузить избранное</h3>
                        <p>Проверьте подключение к интернету.</p>
                        <button id="pnFavRetry">Повторить</button>
                    </div>
                `;
            }
            list?.querySelector('#pnFavRetry')?.addEventListener(
                'click',
                () => renderFavorites(content)
            );
        }
    }
    loadFavorites();
} 
