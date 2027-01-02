// API Park Near на Timeweb
window.PARKNEAR_API_URL =
    'https://andrey8128-jpg-park-near-3eb7.twc1.net';
async function patchParkingInPostgres(parkingId, updates) {
    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) {
        throw new Error('Необходимо авторизоваться');
    }
    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}`,
        {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(updates)
        }
    );
    const result = await response.json();
    if (!response.ok || !result.success) {
        throw new Error(result.error || 'Ошибка обновления парковки');
    }
    return result.parking;
}
    // ===== Восстановление темы =====
(function restoreTheme() {
    const darkTheme = localStorage.getItem('darkTheme');
    const isDark = darkTheme === '1';
    if (isDark) {
        document.body.classList.add('dark-theme');
    }
    // Удаляем остатки старого фильтра карты, если они сохранились в DOM.
    const legacyMapStyle = document.getElementById('dark-map-style');
    if (legacyMapStyle) legacyMapStyle.remove();
    const toggle1 =
        document.getElementById('settingsThemeToggle');
    const toggle2 =
        document.getElementById('settingsThemeToggleInline');
    if (toggle1) toggle1.checked = isDark;
    if (toggle2) toggle2.checked = isDark;
})();

// Синхронизируем цвет системных областей браузера с текущей темой приложения.
function syncSystemChromeTheme() {
    const background = getComputedStyle(document.body)
        .getPropertyValue('--bg-primary').trim() || '#0D1720';
    document.documentElement.style.setProperty('--pn-system-bg', background);
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) themeMeta.setAttribute('content', background);
}
syncSystemChromeTheme();
    // ===================== ГЛОБАЛЬНЫЕ ПЕРЕМЕННЫЕ =====================
    let map = null;
    let currentCity = null; // или 'Москва' по умолчанию
    let currentUser = null;
    let lastKnownLocation = null;
    let userLocationRequestPromise = null;
    let lastUserLocationAt = 0;
    let mapMarkers = {};
    let myLocationPlacemark = null;
    let addressPreviewMarker = null;
    let _parkingFormCoords = null;
    let _parkingFormSizeCheck = null;
    let previousZoom = null;
    let previousCenter = null;
    let drawingPolygon = null;
    let clusterer = null;
    let activePolygon = null; 
    let isDrawingMode = false;
    let currentParkingId = null;
    // Вкладка, из которой открыта карточка парковки
    let parkingCardReturnPanel = null;
    let currentParkingData = null;
    // Защита от повторного запуска парковочной сессии
    let isStartingParkingSession = false;
    let originalPolyCoords = null;
    let editingParkingId = null;
    let editingPolygon = null;
    let mapCity = null;
    let Id = null;
    let parkingDataCache = {};
    let highlightedParkings = {};
    let lastClickTime = 0;
    let lastDataRefresh = 0;
    let homePanelRenderVersion = 0;
    const REFRESH_INTERVAL_MS = 60000;
    let lastClickParkingId = null;
    let clickTimeout = null;
    const MAX_ZONE_WIDTH = 100;
    const MAX_ZONE_LENGTH = 100;
    let addressPickerMap = null;
    let addressPickerPlacemark = null;
    let addressPickerCoords = null;
    let isAddressPickerOpen = false;
    let currentRoute = null;
    let routeStartCoords = null;
    let routeEndCoords = null;
    let routeParkingData = null;
    let userCityPrefs = { region: '', city: '' };
    let cityCoords = null;
    const CITY_RADIUS = 3000;
    let nearbySearchFilter = null;
    let userLocationForSearch = null;
    let pendingAddressData = null;
    let newParkingCoords = null;
// ===================== ВОССТАНОВЛЕНИЕ ГОРОДА =====================
const savedCity = localStorage.getItem('selectedCity');
const savedMapPrefs = localStorage.getItem('parknear_map_city');
const savedUserCity = localStorage.getItem('parknear_city');
let mapPrefs = {};
let userPrefs = {};
try {
    mapPrefs = JSON.parse(savedMapPrefs || '{}');
} catch (e) {
    console.warn('Не удалось восстановить настройки города карты:', e);
}
try {
    userPrefs = JSON.parse(savedUserCity || '{}');
} catch (e) {
    console.warn('Не удалось восстановить настройки города пользователя:', e);
}
currentCity = String(
    savedCity ||
    mapPrefs.city ||
    userPrefs.city ||
    ''
).trim();
mapCity = currentCity
    ? {
        city: currentCity,
        region: mapPrefs.region || userPrefs.region || ''
    }
    : null;
console.log('🏙️ Восстановленный город карты:', currentCity);
    // ===================== УТИЛИТЫ =====================
  function getOccupancyColor(occupied, total) {
    const occupiedCount = Number(occupied) || 0;
    const totalCount = Number(total) || 0;
    if (totalCount <= 0) return getComputedStyle(document.body).getPropertyValue('--gray').trim() || '#8E8E93';
    const ratio = Math.max(0, Math.min(1, occupiedCount / totalCount));
    if (ratio < 0.5) return getComputedStyle(document.body).getPropertyValue('--green').trim() || '#30D158';
    if (ratio < 0.9) return getComputedStyle(document.body).getPropertyValue('--orange').trim() || '#FF9F0A';
    return getComputedStyle(document.body).getPropertyValue('--red').trim() || '#FF453A';
}
// ===== ВИДИМЫЕ ПАРКОВКИ (для кружка) =====

// ===================== ОБНОВЛЕНИЕ КРУЖКА С ОБЩИМ КОЛИЧЕСТВОМ =====================
function updateTotalFreeCircle() {
    const allParkings = filterParkingsByCurrentCity(Object.values(parkingDataCache));
    let totalSpots = 0;
    let totalOccupied = 0;
    let totalFree = 0;
    allParkings.forEach(parking => {
        if (!parking || typeof parking !== 'object') return;
        if (parking.totalSpots == null || parking.totalSpots === '') return;
        const total = Number(parking.totalSpots);
        if (!Number.isFinite(total) || total <= 0) return;
        let occupied = 0;
        if (parking.occupiedSpots != null && parking.occupiedSpots !== '') {
            occupied = Number(parking.occupiedSpots);
            if (!Number.isFinite(occupied)) return;
        }
        occupied = Math.min(Math.max(occupied, 0), total);
        totalSpots += total;
        totalOccupied += occupied;
        totalFree += total - occupied;
    });
    const countEl = document.getElementById('totalFreeCount');
    if (countEl) countEl.textContent = totalFree;
    const circle = document.getElementById('totalFreeCircle');
    if (circle) {
        const occupancyRate = totalSpots > 0 ? totalOccupied / totalSpots : 0;
        if (totalSpots === 0 || occupancyRate >= 0.8) {
            circle.style.backgroundColor = 'var(--red)';
        } else if (occupancyRate >= 0.5) {
            circle.style.backgroundColor = 'var(--orange)';
        } else {
            circle.style.backgroundColor = 'var(--accent)';
        }
    }
}
function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    const div = document.createElement('div');
    div.textContent = String(text);
    return div.innerHTML
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}
window.getParkingOccupancyStatus = function(parking) {
    const total = Math.max(
        0,
        Math.floor(Number(parking?.totalSpots) || 0)
    );
    const storedOccupied = Math.max(
        0,
        Math.min(
            total,
            Math.floor(Number(parking?.occupiedSpots) || 0)
        )
    );
    const rawAvailabilityUpdatedAt = Number(parking?.availabilityUpdatedAt) || 0;
    const availabilityAgeMs = Date.now() - rawAvailabilityUpdatedAt;
    const reportedFree = Number(parking?.availableSpots);
    const hasFreshReportedAvailability =
        rawAvailabilityUpdatedAt > 0 &&
        availabilityAgeMs >= 0 &&
        availabilityAgeMs <= 30 * 60 * 1000 &&
        parking?.availableSpots !== null &&
        parking?.availableSpots !== undefined &&
        Number.isInteger(reportedFree) &&
        reportedFree >= 0 &&
        reportedFree <= total;

    // Подтверждённое значение свободных мест является общим источником
    // для карточки, маркера и кластера, пока оно не устарело.
    const free = total <= 0
        ? 0
        : hasFreshReportedAvailability
            ? reportedFree
            : Math.max(0, total - storedOccupied);
    const occupied = total > 0 ? total - free : storedOccupied;
    const rawUpdatedAt = hasFreshReportedAvailability
        ? rawAvailabilityUpdatedAt
        : parking?.lastUpdatedAt ?? parking?.timestamp ?? null;
    let updatedAt = 0;

    if (typeof rawUpdatedAt === 'number') {
        updatedAt = rawUpdatedAt;
    } else if (typeof rawUpdatedAt === 'string') {
        const numericDate = Number(rawUpdatedAt);
        updatedAt = Number.isFinite(numericDate)
            ? numericDate
            : Date.parse(rawUpdatedAt);
    }

    if (updatedAt > 0 && updatedAt < 1e12) {
        updatedAt *= 1000;
    }

    const ageMinutes =
        Number.isFinite(updatedAt) && updatedAt > 0
            ? Math.max(0, Math.floor((Date.now() - updatedAt) / 60000))
            : null;

    if (total <= 0) {
        return {
            status: 'unknown',
            totalSpots: total,
            occupiedSpots: occupied,
            freeSpots: free,
            updatedAt: updatedAt || null,
            ageMinutes
        };
    }
    const ratio = occupied / total;
    let status = 'free';
    if (free === 0 || ratio > 0.9) {
        status = 'occupied';
    } else if (ratio > 0.4) {
        status = 'limited';
    }
    return {
        status,
        totalSpots: total,
        occupiedSpots: occupied,
        freeSpots: free,
        updatedAt: updatedAt || null,
        ageMinutes
    };
};

window.getParkingLastUpdateText = function(timestamp) {
    if (
        timestamp === null ||
        timestamp === undefined ||
        timestamp === '' ||
        !Number.isFinite(Number(timestamp))
    ) {
        return 'время обновления неизвестно';
    }

    function plural(number, one, two, five) {
        const n = Math.abs(number) % 100;
        const last = n % 10;

        if (n >= 11 && n <= 19) return five;
        if (last === 1) return one;
        if (last >= 2 && last <= 4) return two;
        return five;
    }

    let updatedAt = Number(timestamp);

    if (updatedAt > 0 && updatedAt < 1e12) {
        updatedAt *= 1000;
    }

    if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
        return 'время обновления неизвестно';
    }

    const diffMinutes = Math.max(
        0,
        Math.floor((Date.now() - updatedAt) / 60000)
    );

    if (diffMinutes < 1) {
        return 'только что';
    }

    if (diffMinutes < 60) {
        return `было ${diffMinutes} ${plural(
            diffMinutes, 'минуту', 'минуты', 'минут'
        )} назад`;
    }

    const hours = Math.floor(diffMinutes / 60);

    if (hours < 24) {
        return `было ${hours} ${plural(
            hours, 'час', 'часа', 'часов'
        )} назад`;
    }
    const days = Math.floor(diffMinutes / 1440);

    return `было ${days} ${plural(
        days, 'день', 'дня', 'дней'
    )} назад`;
};
function getOccupancyDotColor(free, total) {
    const freeCount = Number(free) || 0;
    const totalCount = Number(total) || 0;
    if (totalCount <= 0) return 'var(--gray)';
    const ratio = Math.max(0, Math.min(1, freeCount / totalCount));
    if (ratio >= 0.5) return 'var(--green)';
    if (ratio >= 0.2) return 'var(--orange)';
    return 'var(--red)';
}
function getDistanceInMeters(lat1, lng1, lat2, lng2) {
    const earthRadiusMeters = 6371000;
    const toRadians = value => value * Math.PI / 180;
    const latitudeDelta = toRadians(Number(lat2) - Number(lat1));
    const longitudeDelta = toRadians(Number(lng2) - Number(lng1));
    const haversine =
        Math.sin(latitudeDelta / 2) ** 2 +
        Math.cos(toRadians(Number(lat1))) *
        Math.cos(toRadians(Number(lat2))) *
        Math.sin(longitudeDelta / 2) ** 2;
    const clampedHaversine = Math.min(1, Math.max(0, haversine));
    return earthRadiusMeters * 2 * Math.atan2(
        Math.sqrt(clampedHaversine),
        Math.sqrt(1 - clampedHaversine)
    );
}
function renderParkingItem(parking, userCoords, compactHome = false) {
    const occupancy = window.getParkingOccupancyStatus(parking);
    const status = occupancy.status;

    const statusLabels = {
        free: 'Есть места',
        limited: 'Мало мест',
        occupied: 'Мест нет',
        unknown: 'Нет данных'
    };
    const hasRawCoordinates =
        parking.lat !== null &&
        parking.lat !== undefined &&
        String(parking.lat).trim() !== '' &&
        parking.lng !== null &&
        parking.lng !== undefined &&
        String(parking.lng).trim() !== '';
    const lat = hasRawCoordinates ? Number(parking.lat) : NaN;
    const lng = hasRawCoordinates ? Number(parking.lng) : NaN;
    const hasValidCoordinates =
        Number.isFinite(lat) &&
        Number.isFinite(lng) &&
        Math.abs(lat) <= 90 &&
        Math.abs(lng) <= 180;

    let distanceHtml = '';

    if (
        userCoords &&
        Number.isFinite(lat) &&
        Number.isFinite(lng)
    ) {
        const dist = getDistanceInMeters(
            userCoords.lat,
            userCoords.lng,
            lat,
            lng
        );

        const distStr = dist < 1000
            ? `${Math.round(dist)} м`
            : `${(dist / 1000).toFixed(1)} км`;

        const time = Math.max(1, Math.round(dist / 500));
        const timeStr = dist < 500 ? '<1 мин' : `${time} мин`;

        distanceHtml = `
            <div class="meta-row">
                <span>${escapeHtml(distStr)}</span>
                <span class="dot">·</span>
                <span>${escapeHtml(timeStr)}</span>
            </div>
        `;
    }

    const safeName = escapeHtml(
        parking.name || 'Без названия'
    );

    const parkingId = String(parking.id ?? '');
    const safeParkingId = escapeHtml(parkingId);
    const safeLat = hasValidCoordinates ? String(lat) : '';
    const safeLng = hasValidCoordinates ? String(lng) : '';
    // Компактный вид только для вкладки Главная
    if (compactHome) {
        const hasCount =
            occupancy.status !== 'unknown' &&
            occupancy.totalSpots > 0;
        const countText = hasCount
            ? `~${occupancy.freeSpots} мест`
            : statusLabels[status] || 'Нет данных';
        const updateText = window.getParkingLastUpdateText(
            occupancy.updatedAt
        );
        return `
            <div class="parking-item pn-home-parking-item"
                 data-action="focus-parking"
                 data-parking-id="${safeParkingId}"
                 data-lat="${safeLat}"
                 data-lng="${safeLng}">

                <div class="info">

                    <div class="pn-home-parking-row">
                        <div class="name">${safeName}</div>

                        <div class="pn-home-parking-status ${status}">
                            <span class="pn-home-parking-dot"></span>
                            <span>${escapeHtml(countText)}</span>
                        </div>
                    </div>

                    <div class="pn-home-parking-details">
                        ${distanceHtml}

                        <span class="pn-home-parking-update">
                            ${escapeHtml(updateText)}
                        </span>
                    </div>

                </div>
            </div>
        `;
    }
    // Старое отображение для остальных разделов
    const badgeText = status === 'unknown'
        ? 'Нет данных'
        : `${statusLabels[status] || 'Нет данных'} · ${
            window.getParkingLastUpdateText(occupancy.updatedAt)
        }`;

    return `
        <div class="parking-item"
             data-action="focus-parking"
             data-parking-id="${safeParkingId}"
             data-lat="${safeLat}"
             data-lng="${safeLng}">

            <div class="info">
                <div class="parking-item-header">
                    <div class="name">${safeName}</div>

                    <span class="parking-status-badge ${status}">
                        ${escapeHtml(badgeText)}
                    </span>
                </div>

                ${distanceHtml}
            </div>
        </div>
    `;
}
function getParkingAddressParts(parking) {
    const parsed = typeof parseAddress === 'function'
        ? (parseAddress(parking.address || '') || {})
        : {};

    const street = String(
        parking.street || parsed.street || ''
    ).trim();

    const houseNumber = String(
        parking.houseNumber || parsed.houseNumber || ''
    ).trim();

    return {
        street: street || 'Улица не указана',
        houseNumber: houseNumber || 'Дом не указан'
    };
}
function getParkingGroupStatus(parkings) {
    if (!Array.isArray(parkings) || parkings.length === 0) {
        return 'Нет актуальных данных';
    }
    let total = 0;
    let occupied = 0;
    let validCount = 0;
    let invalidCount = 0;
      parkings.forEach(function(parking) {
        const result = window.getParkingOccupancyStatus(parking);
        if (
            result.status === 'unknown' ||
            result.status === 'stale'
        ) {
            invalidCount++;
            return;
        }
        total += result.totalSpots;
        occupied += result.occupiedSpots;
        validCount++;
    });
    if (validCount === 0 || total <= 0) {
        return 'Нет актуальных данных';
    }
    // Часть парковок группы не имеет актуальных данных.
    if (invalidCount > 0) {
        return 'Часть данных неактуальна';
    }
    const ratio = occupied / total;
    const free = total - occupied;
    if (free === 0 || ratio >= 0.9) {
        return 'Мест нет';
    }
    if (ratio >= 0.6) {
        return 'Мало мест';
    }
    return 'Есть места';
}
function toggleParkingGroup(groupId) {
    const group = document.getElementById(groupId);
    const button = document.getElementById(groupId + '-button');

    if (!group || !button) return;

    const isHidden = group.hidden;
    group.hidden = !isHidden;
    button.setAttribute('aria-expanded', String(isHidden));
}

function renderGroupedParkingList(container, parkings, userCoords) {
    if (!parkings || parkings.length === 0) {
        container.innerHTML =
            '<div class="empty-state"><p>Нет парковок</p></div>';
        return;
    }

    const groups = new Map();

    parkings.forEach(function(parking) {
        const address = getParkingAddressParts(parking);
        const key = [
            address.street.toLocaleLowerCase('ru'),
            address.houseNumber.toLocaleLowerCase('ru')
        ].join('|');

        if (!groups.has(key)) {
            groups.set(key, {
                street: address.street,
                houseNumber: address.houseNumber,
                parkings: []
            });
        }
        groups.get(key).parkings.push(parking);
    });
    let html = '';
    let index = 0;
    groups.forEach(function(group) {
        const groupId = 'parking-group-' + index++;
        const title = group.street + ', ' + group.houseNumber;
        const status = getParkingGroupStatus(group.parkings);
        const count = group.parkings.length;

        html += `
            <section class="parking-address-group">
                <button
                    type="button"
                    class="parking-address-heading"
                    id="${groupId}-button"
                    aria-expanded="false"
                    aria-controls="${groupId}"
                    data-group-id="${groupId}"
                >
                    <span class="parking-address-info">
                        <span class="parking-address-title">
                            ${escapeHtml(title)}
                        </span>
                        <span class="parking-address-meta">
                            ${count} парковок · ${escapeHtml(status)}
                        </span>
                    </span>
                    <span class="parking-address-arrow">⌄</span>
                </button>
                <div id="${groupId}" hidden>
                    ${group.parkings.map(function(parking) {
                        return renderParkingItem(
                             parking,
                             userCoords,
                             container.id === 'homeParkingList'
                         );
                    }).join('')}
                </div>
            </section>
        `;
    });
    container.innerHTML = html;
    container.querySelectorAll('.parking-address-heading[data-group-id]').forEach(function(groupButton) {
        groupButton.addEventListener('click', function() {
            toggleParkingGroup(groupButton.dataset.groupId);
        });
    });
    container.querySelectorAll(
        '.parking-item[data-action="focus-parking"]'
    ).forEach(function(element) {
        element.addEventListener('click', function() {
            const latValue = this.dataset.lat;
            const lngValue = this.dataset.lng;
            const lat = Number(latValue);
            const lng = Number(lngValue);
            const id = this.dataset.parkingId;
            if (
                id &&
                latValue.trim() !== '' &&
                lngValue.trim() !== '' &&
                Number.isFinite(lat) &&
                Number.isFinite(lng) &&
                Math.abs(lat) <= 90 &&
                Math.abs(lng) <= 180
            ) {
                focusMap(lat, lng, id);
            }
        });
    });
}
function formatDateTime(timestamp) {
    if (!timestamp) return 'Неизвестно';
    const d = new Date(Number(timestamp));
    if (Number.isNaN(d.getTime())) return 'Неизвестно';
    return `${d.getDate().toString().padStart(2,'0')}.${(d.getMonth() + 1).toString().padStart(2,'0')}.${d.getFullYear()} ${d.getHours().toString().padStart(2,'0')}:${d.getMinutes().toString().padStart(2,'0')}`;
}
function parseHistoryTimestamp(timestamp) {
    if (timestamp === null || timestamp === undefined || timestamp === '') {
        return null;
    }
    let value;
    if (typeof timestamp === 'number') {
        value = timestamp;
    } else {
        const numericValue = Number(timestamp);
        value = Number.isFinite(numericValue)
            ? numericValue
            : Date.parse(timestamp);
    }
    if (!Number.isFinite(value) || value <= 0) {
        return null;
    }
    // Unix timestamp в секундах переводим в миллисекунды.
    if (value < 1e12) {
        value *= 1000;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}
   // ===================== ТОЧНЫЙ РАСЧЁТ ПАРКОВОЧНЫХ МЕСТ =====================
function calculatePolygonArea(coordinates) {
    if (!Array.isArray(coordinates) || coordinates.length < 3) return 0;
    const validCoords = coordinates.filter(c =>
        Array.isArray(c) &&
        c.length >= 2 &&
        Number.isFinite(Number(c[0])) &&
        Number.isFinite(Number(c[1]))
    );
    if (validCoords.length < 3) return 0;
    const firstLat = Number(validCoords[0][0]);
    const firstLng = Number(validCoords[0][1]);
    const latMeter = 111320;
    const points = validCoords.map(c => {
        const lat = Number(c[0]);
        const lng = Number(c[1]);
        const dy = (lat - firstLat) * latMeter;
        const dx = (lng - firstLng) * latMeter * Math.cos(firstLat * Math.PI / 180);
        return { x: dx, y: dy };
    });
    let area = 0;
    const n = points.length;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        area += points[i].x * points[j].y;
        area -= points[j].x * points[i].y;
    }
    return Math.abs(area) / 2;
}
// Вместимость рассчитывается единым модулем js/parking-capacity.js.
function parseAddress(fullAddress, regionsData = window.regionsData) {
    // Результат по умолчанию
    const defaultResult = { region: '', city: '', street: '', houseNumber: '' };
    if (!fullAddress || typeof fullAddress !== 'string') {
        return defaultResult;
    }
    if (!regionsData || typeof regionsData !== 'object') {
        console.warn('parseAddress: regionsData не определён или не является объектом');
        return defaultResult;
    }
    // Нормализация: убираем "Россия", лишние пробелы, приводим к нижнему регистру для сравнения
    let addr = fullAddress
        .replace(/^Россия,\s*/i, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
    // Если после удаления "Россия" ничего не осталось
    if (!addr) return defaultResult;
    // 1. Извлечение номера дома (ищем в конце строки, после запятой или после "д.")
    let houseNumber = '';
    const houseRegex = /(?:^|,\s*|[дД]\.?\s*|[Дд]ом\s*)(\d+[а-я]?(?:\s*[/\\]\s*\d+)?(?:\s*[кК]\.?\s*\d+)?)\s*(?:$|,|$)/;
    const houseMatch = addr.match(houseRegex);
    if (houseMatch) {
        houseNumber = houseMatch[1].trim();
        // Удаляем найденный номер дома из строки, включая возможный разделитель
        addr = addr.replace(houseMatch[0], '').trim();
        // Убираем лишние запятые в конце/начале
        addr = addr.replace(/^,\s*/, '').replace(/\s*,$/, '');
    }
    // Экранирование специальных символов для RegExp
    function escapeRegex(str) {
        return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    // 2. Построение индекса "город → регион" для быстрого поиска
    const cityToRegion = new Map();
    for (const [region, cities] of Object.entries(regionsData)) {
        if (Array.isArray(cities)) {
            cities.forEach(city => {
                // Если город уже есть в индексе, возможно, он принадлежит нескольким регионам.
                // Мы запоминаем первый найденный регион, но можно хранить массив.
                if (!cityToRegion.has(city)) {
                    cityToRegion.set(city, region);
                }
            });
        }
    }
    // 3. Поиск города и региона с поддержкой кириллицы
    function createAddressTermRegex(value) {
        const escaped = escapeRegex(value);
        return new RegExp(
            `(^|[^\\p{L}\\p{N}])(${escaped})(?=$|[^\\p{L}\\p{N}])`,
            'iu'
        );
    }
    function removeAddressTerm(source, value) {
        if (!value) return source;
        const regex = createAddressTermRegex(value);
        return source
            .replace(regex, '$1')
            .replace(/,\s*,+/g, ',')
            .replace(/^[,\s]+|[,\s]+$/g, '')
            .trim();
    }
    let foundCity = '';
    let foundRegion = '';
    const sortedCities = [...cityToRegion.keys()]
        .sort((a, b) => b.length - a.length);
    // Сначала ищем город
    for (const city of sortedCities) {
        const cityRegex = createAddressTermRegex(city);
        if (cityRegex.test(addr)) {
            foundCity = city;
            foundRegion = cityToRegion.get(city);
            break;
        }
    }
    // Удаляем найденный город
    if (foundCity) {
        addr = removeAddressTerm(addr, foundCity);
    }
    // Если регион определён через город, удаляем его тоже
    if (foundRegion) {
        addr = removeAddressTerm(addr, foundRegion);
    }
    // Если регион через город не определён, ищем его отдельно
    if (!foundRegion) {
        const sortedRegions = Object.keys(regionsData)
            .sort((a, b) => b.length - a.length);
        for (const region of sortedRegions) {
            const regionRegex = createAddressTermRegex(region);
            if (regionRegex.test(addr)) {
                foundRegion = region;
                addr = removeAddressTerm(addr, region);
                break;
            }
        }
    }
    // 5. Оставшаяся часть — улица (очищаем от лишних слов)
    let street = addr
        .replace(/^[,.\s]+/, '')   // удаляем запятые и точки в начале
        .replace(/[,.\s]+$/, '')   // удаляем в конце
        .replace(/\s{2,}/g, ' ')   // схлопываем пробелы
        .trim();
    return {
        region: foundRegion || '',
        city: foundCity || '',
        street: street,
        houseNumber: houseNumber
    };
}
    
    // ===================== PULL-TO-REFRESH =====================
    let pullStartY = 0;
    let pullCurrentY = 0;
    let pullIsDragging = false;
    let pullThreshold = 70;
    let pullPanelType = null;
    function initPullToRefresh() {
        const panelContent = document.getElementById('panelContent');
        if (!panelContent) return;
        panelContent.addEventListener('touchstart', function(e) {
            if (this.scrollTop === 0) {
                pullStartY = e.touches[0].clientY;
                pullIsDragging = true;
                pullPanelType = getCurrentPanelType();
            } else {
                pullIsDragging = false;
            }
        });
        panelContent.addEventListener('touchmove', function(e) {
            if (!pullIsDragging) return;
            pullCurrentY = e.touches[0].clientY;
            const delta = pullCurrentY - pullStartY;
            if (delta > 0 && this.scrollTop === 0) {
                const indicator = document.getElementById('pullIndicator');
                if (indicator) {
                    const height = Math.min(delta, pullThreshold);
                    indicator.style.height = height + 'px';
                }
            }
        });
        panelContent.addEventListener('touchend', function() {
            if (!pullIsDragging) return;
            pullIsDragging = false;
            const delta = pullCurrentY - pullStartY;
            const indicator = document.getElementById('pullIndicator');
            if (delta >= pullThreshold && this.scrollTop === 0) {
                indicator.style.height = '50px';
                indicator.classList.add('visible');
                refreshCurrentPanel();
                setTimeout(() => {
                    indicator.style.height = '0px';
                    indicator.classList.remove('visible');
                }, 1500);
            } else {
                indicator.style.height = '0px';
                indicator.classList.remove('visible');
            }
            pullStartY = 0;
            pullCurrentY = 0;
        });
    }
    function getCurrentPanelType() {
        const title = document.getElementById('panelTitle').textContent;
        if (title === 'Поиск') return 'search';
        if (title === 'Избранное') return 'favorites';
        if (title === 'Профиль') return 'profile';
        return null;
    }
    function refreshCurrentPanel() {
        const content = document.getElementById('panelContent');
        switch (pullPanelType) {
            case 'search':
                filterParkings();
                break;
            case 'favorites':
            renderFavorites(content);
                break;
            case 'profile':
                renderProfile(content);
                break;
            default:
                break;
        }
    }
// ============================================
// ВОССТАНОВЛЕНИЕ ПОЛЬЗОВАТЕЛЯ
// ============================================
function restoreSavedUser() {
    const saved = localStorage.getItem('tgUser');
    if (!saved) {
        return false;
    }
    try {
        const user = JSON.parse(saved);
        // Проверяем, что в сохранённых данных действительно есть ID
        if (!user || !user.id) {
            throw new Error('Некорректные данные пользователя');
        }
        currentUser = user;
        window.currentUser = user;
        console.log('✅ Пользователь восстановлен:', user.id);
        return true;
    } catch (e) {
        console.warn('⚠️ Не удалось восстановить пользователя:', e);
        localStorage.removeItem('tgUser');
        currentUser = null;
        window.currentUser = null;
        return false;
    }
}
async function restorePostgresSession() {
    const sessionToken = localStorage.getItem('parkNearSessionToken');
    if (!sessionToken) {
        return false;
    }
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 5000);
        let response;
        try {
            response = await fetch(
                `${window.PARKNEAR_API_URL}/auth/me`,
                {
                    method: 'GET',
                    headers: { 'Authorization': `Bearer ${sessionToken}` },
                    cache: 'no-store',
                    signal: controller.signal
                }
            );
        } finally {
            clearTimeout(timeoutId);
        }
        // Токен действительно недействителен.
        // Только в этом случае очищаем локальную авторизацию.
        if (response.status === 401 || response.status === 403) {
            throw new Error('INVALID_SESSION');
        }
        // Сервер временно недоступен.
        // Сохраняем локальный профиль и разрешаем офлайн-режим.
        if (!response.ok) {
            throw new Error('SERVER_UNAVAILABLE');
        }
        const result = await response.json();
        if (!result.success || !result.user || !result.user.id) {
            throw new Error('SERVER_UNAVAILABLE');
        }
        const profile = {
            ...result.user,
            id: String(result.user.id),
            username: result.user.username || 'user',
            firstName: result.user.firstName || 'Пользователь',
            photoUrl: result.user.photoUrl || '',
            isGuest: Boolean(result.user.isGuest)
        };
        currentUser = profile;
        window.currentUser = profile;
        localStorage.setItem('tgUser', JSON.stringify(profile));
        // Серверная сессия подтверждена.
        window.isOfflineSession = false;
        // Восстанавливаем активную парковку.
        const activeParkingSession = await getUserActiveParkingSession();
        if (activeParkingSession) {
            const parkingId = String(activeParkingSession.parkingId);
            const parking = parkingDataCache[parkingId];

            if (typeof window.setLocalActiveParking === 'function') {
                window.setLocalActiveParking(
                    parkingId,
                    parking?.name || 'Парковка',
                    activeParkingSession.startedAt
                );
            }
        } else if (
            activeParkingSession === null &&
            typeof window.clearLocalActiveParking === 'function'
        ) {
            // Очищаем локальную парковку только после успешного
            // ответа сервера, что активной парковки нет.
            window.clearLocalActiveParking();
        }
        console.log('Серверная сессия восстановлена:', profile.id);
        return true;
    } catch (error) {
        console.warn('Ошибка восстановления сессии:', error.message);
        if (error.message === 'INVALID_SESSION') {
            localStorage.removeItem('parkNearSessionToken');
            localStorage.removeItem('parkNearSessionExpiresAt');
            localStorage.removeItem('tgUser');
            currentUser = null;
            window.currentUser = null;
            window.isOfflineSession = false;
            return false;
        }
        // При временной ошибке сети не удаляем токен.
        const savedUser = localStorage.getItem('tgUser');
        if (savedUser) {
            try {
                const profile = JSON.parse(savedUser);
                if (profile && profile.id) {
                    currentUser = profile;
                    window.currentUser = profile;
                    window.isOfflineSession = true;

                    console.log(
                        'Восстановлен локальный профиль. Работаем офлайн:',
                        profile.id
                    );
                    return true;
                }
            } catch (parseError) {
                console.error('Ошибка чтения локального профиля:', parseError);
            }
        }
        currentUser = null;
        window.currentUser = null;
        window.isOfflineSession = false;
        return false;
    }
}
async function logoutUser() {
    if (!currentUser) {
        alert('Вы уже вышли из аккаунта.');
        return;
    }

    // PostgreSQL является источником истины: локальная копия может
    // устареть после завершения парковки на другом устройстве.
    const serverSession = await getUserActiveParkingSession();
    if (serverSession === undefined) {
        alert(
            'Не удалось проверить активную парковку на сервере. ' +
            'Проверьте подключение и повторите выход.'
        );
        return;
    }

    let activeParking = serverSession
        ? {
            parkingId: String(serverSession.parkingId),
            parkingName: serverSession.parkingName || 'Парковка',
            startedAt: serverSession.startedAt
        }
        : null;

    if (activeParking) {
        if (typeof window.setLocalActiveParking === 'function') {
            window.setLocalActiveParking(
                activeParking.parkingId,
                activeParking.parkingName,
                activeParking.startedAt
            );
        }
        const shouldFinish = confirm(
            'У вас есть активная парковка.\n\n' +
            'Перед выходом из аккаунта необходимо её завершить.\n\n' +
            'Завершить парковку и выйти?'
        );
        if (!shouldFinish) return;

        const finished = await endParkingSession(activeParking.parkingId);
        if (!finished) {
            alert(
                'Выход отменён. Активная парковка не завершена.\n' +
                'Проверьте подключение к интернету и попробуйте снова.'
            );
            return;
        }
    } else {
        if (typeof window.clearLocalActiveParking === 'function') {
            // Удаляем устаревшее локальное состояние, если сервер подтвердил,
            // что активной парковки больше нет.
            window.clearLocalActiveParking();
        }

        if (!confirm('Вы действительно хотите выйти из аккаунта?')) {
            return;
        }
    }

    const sessionToken = localStorage.getItem('parkNearSessionToken');
    try {
        if (sessionToken) {
            const response = await fetch(
                `${window.PARKNEAR_API_URL}/auth/logout`,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${sessionToken}`
                    }
                }
            );
            if (!response.ok && response.status !== 401) {
                throw new Error('Сервер не смог завершить сессию.');
            }
        }
        localStorage.removeItem('parkNearSessionToken');
        localStorage.removeItem('parkNearSessionExpiresAt');
        window.isOfflineSession = false;
        finishLogout();
        console.log('Сессия PostgreSQL завершена.');
    } catch (error) {
        console.error('Ошибка выхода:', error);
        alert(
            'Не удалось завершить сессию на сервере. ' +
            'Проверьте подключение к интернету и попробуйте ещё раз.'
        );
    }
}
function finishLogout() {
    currentUser = null;
    window.currentUser = null;
    localStorage.removeItem('tgUser');
    const panel = document.getElementById('panelContent');
    if (panel) {
        panel.innerHTML = '';
    }
    if (typeof updateAuthUI === 'function') {
        updateAuthUI();
    }
    if (typeof window.refreshPushOptInBanner === 'function') {
        window.refreshPushOptInBanner();
    }
    showAuthScreen();
}
// ============================================
// ИНИЦИАЛИЗАЦИЯ АВТОРИЗАЦИИ
// ============================================
async function initAuth() {
    // Сначала проверяем серверную сессию в PostgreSQL.
    const restored = await restorePostgresSession();
    if (restored) {
    hideAuthScreen();

    const panel = document.getElementById('panel');

    if (panel && !panel.classList.contains('active')) {
        showPanel('home');
    }

    // Показываем новую версию обучения,
    // если пользователь ещё её не проходил.
    showOnboarding();

    console.log('Авторизация PostgreSQL восстановлена');
    return true;
}
    // Нет действующей серверной сессии.
    currentUser = null;
    window.currentUser = null;
    console.log('Пользователь не авторизован');
    showAuthScreen();
    return false;
}
// ============================================
// БЫСТРОЕ ВОССТАНОВЛЕНИЕ СЕССИИ
// Выполняется сразу, не дожидаясь загрузки карты
// ============================================
(function() {
    const restored = restoreSavedUser();
    if (restored) {
        hideAuthScreen();
        const panel = document.getElementById('panel');
        if (panel && !panel.classList.contains('active')) {
            showPanel('home');
        }
        console.log('✅ Вход восстановлен (ранний вызов)');
    }
})();
    // ===================== ГЕОЛОКАЦИЯ =====================
    function getUserLocation() {
    if (lastKnownLocation && Date.now() - lastUserLocationAt < 60000) {
        return Promise.resolve(lastKnownLocation);
    }
    if (userLocationRequestPromise) {
        return userLocationRequestPromise;
    }
    if (!navigator.geolocation) {
        return Promise.reject(
            new Error('Геолокация не поддерживается вашим устройством')
        );
    }
    userLocationRequestPromise = new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(
            position => {
                lastKnownLocation = {
                    lat: position.coords.latitude,
                    lng: position.coords.longitude
                };
                lastUserLocationAt = Date.now();
                resolve(lastKnownLocation);
            },
            reject,
            {
                enableHighAccuracy: false,
                timeout: 20000,
                maximumAge: 120000
            }
        );
    }).finally(() => {
        userLocationRequestPromise = null;
    });
    return userLocationRequestPromise;
}


    
    function fallbackToNavigator(resolve, reject) {
        if (navigator.geolocation) {
            navigator.geolocation.getCurrentPosition(
                function(pos) {
                    lastKnownLocation = { lat: pos.coords.latitude, lng: pos.coords.longitude };
                    resolve(lastKnownLocation);
                },
                function(err) { reject(err); }, { enableHighAccuracy: true, timeout: 10000 }
            );
        } else {
            reject(new Error('Геолокация не поддерживается'));
        }
    }
    // ===================== СЛОИ КАРТЫ =====================
    
    function setMapType(option) {
        if (!map) return;
        map.setType(option.dataset.type);
        document.querySelectorAll('.layer-option').forEach(o => {
            o.classList.toggle('selected', o === option);
        });
        try {
            localStorage.setItem('parknear_map_type', option.dataset.type);
        } catch (error) {
            console.warn('Не удалось сохранить слой карты:', error);
        }
        document.getElementById('layerMenu').classList.remove('active');
        updateMapTheme();
    }
async function getAddressByCoordinates(lat, lng) {
    const latitude = Number(lat);
    const longitude = Number(lng);
    if (
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 ||
        longitude < -180 || longitude > 180
    ) {
        console.error('Некорректные координаты:', lat, lng);
        return null;
    }
    if (
        typeof ymaps === 'undefined' ||
        typeof ymaps.geocode !== 'function'
    ) {
        console.error('Яндекс Геокодер недоступен');
        return null;
    }
    try {
        await new Promise(resolve => ymaps.ready(resolve));
        // Один обычный запрос вместо обязательного kind: locality.
        const response = await ymaps.geocode(
            [latitude, longitude],
            { results: 1 }
        );
        const geo = response?.geoObjects?.get(0);
        if (!geo) {
            console.error('Геокодер не вернул объект адреса', {
                latitude,
                longitude
            });
            return null;
        }
        const address = String(
            geo.getAddressLine?.() || ''
        ).trim();
        const localities = geo.getLocalities?.() || [];
        const meta = geo.properties?.get?.(
            'metaDataProperty.GeocoderMetaData'
        );
        const components =
            meta?.Address?.Components || [];
        let city = String(localities[0] || '').trim();
        let region = '';
        let street = '';
        let houseNumber = '';
        for (const component of components) {
            const kind = String(component.kind || '').toLowerCase();
            const name = String(component.name || '').trim();
            if (!name) continue;
            if (!city && kind === 'locality') {
                city = name;
            }
            if (
                !region &&
                ['province', 'region'].includes(kind)
            ) {
                region = name;
            }
            if (!street && kind === 'street') {
                street = name;
            }
            if (!houseNumber && kind === 'house') {
                houseNumber = name;
            }
        }
        // Не подменяем город выбранным городом приложения.
        if (!city) {
            console.error(
                'В ответе геокодера не найден населённый пункт',
                {
                    latitude,
                    longitude,
                    address,
                    localities,
                    components
                }
            );
            return null;
        }
        const result = {
            address,
            city,
            region,
            street,
            houseNumber
        };
        console.log(
            'Город определён по координатам парковки:',
            result,
            {
                latitude,
                longitude
            }
        );
        return result;
    } catch (error) {
        // Ошибка внешнего геокодера не должна ломать создание парковки.
        // Подробности оставляем в предупреждении, адрес можно заполнить вручную.
        console.warn('Яндекс Геокодер временно не вернул адрес:', {
            name: error?.name,
            message: error?.message,
            latitude,
            longitude
        });
        return null;
    }
}
// ФИКС: проверка авторства перед изменением города

// ФИКС: проверка авторства перед изменением границ

// ===================== checkPolygonSize =====================
function checkPolygonSize(coordinates) {
    if (!Array.isArray(coordinates) || coordinates.length < 3) {
        return { valid: false, error: 'Минимум 3 точки' };
    }
    const validCoords = coordinates.filter(c =>
        Array.isArray(c) &&
        c.length >= 2 &&
        Number.isFinite(Number(c[0])) &&
        Number.isFinite(Number(c[1]))
    );
    if (validCoords.length < 3) {
        return { valid: false, error: 'Некорректные координаты зоны' };
    }
    const lats = validCoords.map(c => Number(c[0]));
    const lngs = validCoords.map(c => Number(c[1]));
    const minLat = Math.min(...lats);
    const maxLat = Math.max(...lats);
    const minLng = Math.min(...lngs);
    const maxLng = Math.max(...lngs);
    const widthM = getDistanceInMeters(minLat, minLng, minLat, maxLng);
    const lengthM = getDistanceInMeters(minLat, minLng, maxLat, minLng);
    const maxDiagonal = Math.sqrt(MAX_ZONE_WIDTH ** 2 + MAX_ZONE_LENGTH ** 2);
    let maxPairDistance = 0;
    for (let i = 0; i < validCoords.length; i++) {
        for (let j = i + 1; j < validCoords.length; j++) {
            const d = getDistanceInMeters(
                Number(validCoords[i][0]), Number(validCoords[i][1]),
                Number(validCoords[j][0]), Number(validCoords[j][1])
            );
            if (d > maxPairDistance) maxPairDistance = d;
        }
    }
    const maxArea = MAX_ZONE_WIDTH * MAX_ZONE_LENGTH;
    const area = typeof calculatePolygonArea === 'function' ? calculatePolygonArea(validCoords) : null;
    const failsBoundingBox = widthM > MAX_ZONE_WIDTH || lengthM > MAX_ZONE_LENGTH;
    const failsDiagonal = maxPairDistance > maxDiagonal;
    const failsArea = area !== null && area > maxArea;
    if (failsBoundingBox || failsDiagonal || failsArea) {
        return {
            valid: false,
            error: `Зона слишком большая! Максимум ${MAX_ZONE_WIDTH}×${MAX_ZONE_LENGTH} м. ` +
                   `Сейчас: ${Math.round(widthM)}×${Math.round(lengthM)} м, диагональ ${Math.round(maxPairDistance)} м` +
                   (area !== null ? `, площадь ${Math.round(area)} м²` : '')
        };
    }
    return { valid: true, width: widthM, length: lengthM };
}
    // ===================== ПАНЕЛЬ ПАРКОВКИ =====================

// ===================== ЦЕНТРАЛЬНОЕ МОДАЛЬНОЕ ОКНО =====================
window.openCenterSheet = async function(parkingId, data) {
    const sheet = document.getElementById('centerSheet');
    const content = document.getElementById('centerSheetContent');
    if (!sheet || !content || !data) {
        console.error('Не удалось открыть карточку парковки');
        return;
    }
    currentParkingId = parkingId;
    currentParkingData = data;
    parkingDataCache[parkingId] = data;
    // ===================== КОЛИЧЕСТВО МЕСТ =====================
    const totalSpots = Math.max(0, Number(data.totalSpots) || 0);
    let occupiedSpots = Math.min(
        totalSpots,
        Math.max(0, Number(data.occupiedSpots) || 0)
    );
    const freeSpots = Math.max(0, totalSpots - occupiedSpots);
    // ===================== АКТУАЛЬНОСТЬ ДАННЫХ =====================
    const rawUpdatedAt = data.lastUpdatedAt ?? data.timestamp ?? null;
     let updatedAt = 0;
        if (typeof rawUpdatedAt === 'number') {
      updatedAt = rawUpdatedAt;
    } else if (typeof rawUpdatedAt === 'string') {
        const numericDate = Number(rawUpdatedAt);
    updatedAt = Number.isFinite(numericDate)
        ? numericDate
        : Date.parse(rawUpdatedAt);
    }
    // Поддерживаем Unix timestamp в секундах и миллисекундах.
    if (updatedAt > 0 && updatedAt < 1e12) {
        updatedAt *= 1000;
    }
    const now = Date.now();
    const ageMinutes =
        Number.isFinite(updatedAt) && updatedAt > 0
            ? Math.max(0, Math.floor((now - updatedAt) / 60000))
            : null;
    
const hasOccupancy = totalSpots > 0;
let status = 'unknown';
let statusTitle = 'Неизвестно';
let statusIcon = window.pnIcon('info', {size:20});

if (hasOccupancy) {
    const occupancy = occupiedSpots / totalSpots;

    if (freeSpots === 0) {
        status = 'occupied';
        statusTitle = 'Занято';
        statusIcon = window.pnIcon('close', {size:20});
    } else if (occupancy >= 0.9) {
        status = 'occupied';
        statusTitle = 'Почти заполнена';
        statusIcon = window.pnIcon('alert', {size:20});
    } else if (occupancy >= 0.6) {
        status = 'limited';
        statusTitle = 'Частично занято';
        statusIcon = window.pnIcon('car', {size:20});
    } else {
        status = 'free';
        statusTitle = 'Свободно';
        statusIcon = window.pnIcon('check', {size:20});
    }
}
    // ===================== АДРЕС И НАЗВАНИЕ =====================
    const address = escapeHtml(
        data.address ||
        [data.street, data.houseNumber].filter(Boolean).join(', ') ||
        data.name ||
        'Адрес не указан'
    );
    const safeName = escapeHtml(data.name || 'Парковка');
    const safeParkingId = escapeHtml(String(parkingId));
    const parkingType = data.isPaid === true
        ? 'Платная'
        : data.isPaid === false
            ? 'Бесплатная'
            : 'Не указана';
    // ===================== ВРЕМЯ ПОСЛЕДНЕЙ ПРОВЕРКИ =====================
    function getRussianPlural(number, one, two, five) {
        const n = Math.abs(number) % 100;
        const lastDigit = n % 10;
        if (n > 10 && n < 20) return five;
        if (lastDigit > 1 && lastDigit < 5) return two;
        if (lastDigit === 1) return one;
        return five;
    }
    function getLastCheckText(minutes) {
        if (minutes === null || !Number.isFinite(minutes) || minutes < 0) {
            return 'Нет данных';
        }
        if (minutes < 1) {
            return 'Меньше минуты назад';
        }
        if (minutes < 60) {
            return `${minutes} ${getRussianPlural(
                minutes, 'минута', 'минуты', 'минут'
            )} назад`;
        }
        const hours = Math.floor(minutes / 60);
        if (minutes < 1440) {
            return `${hours} ${getRussianPlural(
                hours, 'час', 'часа', 'часов'
            )} назад`;
        }
        const days = Math.floor(minutes / 1440);
        if (days === 1) {
            return 'Больше 1 дня';
        }
        return `${days} ${getRussianPlural(
            days, 'день', 'дня', 'дней'
        )} назад`;
    }
    const lastCheckText = getLastCheckText(ageMinutes);
    // Данные о свободных местах считаются актуальными только 30 минут.
    const availabilityUpdatedAt = Number(data.availabilityUpdatedAt) || 0;
    const availabilityAgeMs = Date.now() - availabilityUpdatedAt;
    const isAvailabilityFresh = availabilityUpdatedAt > 0 &&
        availabilityAgeMs >= 0 && availabilityAgeMs <= 30 * 60 * 1000;
    const hasReportedAvailability = data.availableSpots !== null &&
        data.availableSpots !== undefined &&
        Number.isInteger(Number(data.availableSpots));
    const capacityReportLabel = isAvailabilityFresh && hasReportedAvailability
        ? `Свободно ${Number(data.availableSpots)} мест · обновить`
        : 'Указать свободные места';
    // ===================== ПАРКОВОЧНАЯ СЕССИЯ =====================
    // Проверка сессии выполняется после показа карточки, чтобы сеть не блокировала её открытие.
    let parkingSessionButton = '';
    // ===================== КОМПАКТНАЯ КАРТОЧКА ПАРКОВКИ =====================
    const reportedFreeSpots = isAvailabilityFresh && hasReportedAvailability
        ? Math.max(0, Number(data.availableSpots))
        : null;
    const availabilityStatus = reportedFreeSpots === null
        ? 'unknown'
        : reportedFreeSpots === 0 ? 'occupied' : 'free';
    const availabilityTitle = reportedFreeSpots === null
        ? availabilityUpdatedAt > 0 ? 'Данные устарели' : 'Нет свежих данных'
        : reportedFreeSpots === 0 ? 'Свободных мест нет' : 'Свободно';
    const availabilityIcon = reportedFreeSpots === null
        ? window.pnIcon('info', {size:20})
        : reportedFreeSpots === 0
            ? window.pnIcon('close', {size:20})
            : window.pnIcon('check', {size:20});
    const availabilityAgeMinutes = availabilityUpdatedAt > 0 && availabilityAgeMs >= 0
        ? Math.floor(availabilityAgeMs / 60000)
        : null;
    let availabilityExpiryTimer = null;
    function scheduleAvailabilityExpiry() {
        if (availabilityExpiryTimer !== null) {
            window.clearTimeout(availabilityExpiryTimer);
            availabilityExpiryTimer = null;
        }
        if (String(currentParkingId) !== String(parkingId)) return;

        const latest = currentParkingData || data;
        const updatedAt = Number(latest.availabilityUpdatedAt) || 0;
        if (updatedAt <= 0) return;

        const remainingMs = 30 * 60 * 1000 - (Date.now() - updatedAt);
        if (remainingMs <= 0) {
            const section = content.querySelector('.pn-card-availability');
            if (!section) return;
            const age = Math.max(0, Math.floor((Date.now() - updatedAt) / 60000));
            section.className = 'pn-card-availability unknown';
            section.querySelector('.pn-card-availability-state strong').textContent = 'Данные устарели';
            section.querySelector('.pn-card-availability-icon').innerHTML =
                window.pnIcon('info', {size:20});
            section.querySelector('.pn-card-availability-count strong').textContent = '—';
            section.querySelector('.pn-card-availability-legend').innerHTML =
                '<span>Последнее обновление: ' + getLastCheckText(age) + ' · данные устарели</span>';
            return;
        }

        availabilityExpiryTimer = window.setTimeout(() => {
            availabilityExpiryTimer = null;
            scheduleAvailabilityExpiry();
        }, remainingMs);
    }

    const availabilityHtml = `
        <section class="pn-card-availability ${availabilityStatus}" aria-label="Актуальное количество свободных парковочных мест">
            <div class="pn-card-availability-top">
                <div class="pn-card-availability-state">
                    <span class="pn-card-availability-icon">${availabilityIcon}</span>
                    <strong>${availabilityTitle}</strong>
                </div>
                <div class="pn-card-availability-count">
                    <strong>${reportedFreeSpots === null ? '—' : reportedFreeSpots}</strong>
                    <span>свободных мест</span>
                </div>
            </div>
            <div class="pn-card-availability-legend">
                <span>${availabilityAgeMinutes === null
                    ? 'Количество ещё не сообщали'
                    : (isAvailabilityFresh ? 'Обновлено: ' : 'Последнее обновление: ') +
                        getLastCheckText(availabilityAgeMinutes) +
                        (isAvailabilityFresh ? '' : ' · данные устарели')}</span>
            </div>
            <div class="pn-card-pending-report" hidden aria-live="polite">
                <div class="pn-card-pending-report-heading">
                    <strong>Новое предложение</strong>
                    <span>Проверяется</span>
                </div>
                <div class="pn-card-pending-report-value">
                    <strong class="pn-card-pending-report-spots"></strong>
                    <span>свободных мест</span>
                </div>
                <div class="pn-card-pending-report-confirmations"></div>
            </div>
        </section>
    `;
    scheduleAvailabilityExpiry();
    // ===================== HTML КАРТОЧКИ =====================
    content.innerHTML = `
        <div class="parking-card-compact pn-card">

            <button
                 type="button"
                 class="parking-card-close"
                 aria-label="Вернуться назад"
                 title="Назад"
                 onclick="closeParkingCardAndReturn()"
            >×</button>

            <div class="parking-card-handle"></div>

            <!-- Название, избранное и редактирование -->
            <div class="pn-card-header">
                <div class="pn-card-heading">
                    <div class="pn-card-title-row">
                        <span class="parking-icon">🅿️</span>
                        <span class="pn-card-name">
                            ${safeName}
                        </span>

                        <button
                            class="parking-favorite-btn pn-card-favorite"
                            onclick="toggleFavoriteCenter()"
                            aria-label="Добавить в избранное"
                            title="Избранное"
                        >
                            ♡
                        </button>

                        <button
                            class="pn-card-edit-icon"
                            onclick="editFromCenter()"
                            aria-label="Редактировать парковку"
                            title="Редактировать парковку"
                        >
                            ✎
                        </button>
                    </div>
                    <div class="parking-card-street">
                        ${address}
                    </div>
                </div>
            </div>

            ${availabilityHtml}

            <!-- Тип парковки и актуальность данных -->
            <div class="pn-card-details">
                <div class="pn-card-detail">
                    <span class="pn-card-detail-icon">Ⓟ</span>
                    <div class="pn-card-detail-copy">
                        <strong>${parkingType}</strong>
                        <span>Тип парковки</span>
                    </div>
                </div>
                <div class="pn-card-detail">
                    <span class="pn-card-detail-icon">◷</span>
                    <div class="pn-card-detail-copy">
                        <strong>${lastCheckText}</strong>
                        <span>Последняя проверка</span>
                    </div>
                </div>
            </div>

            <button type="button" class="pn-capacity-report-trigger"
                onclick="window.openCapacityReportModal()"
                aria-label="Указать количество свободных парковочных мест">
                <span class="pn-capacity-report-trigger-icon">${window.pnIcon('car', {size:19})}</span>
                <span class="pn-capacity-report-trigger-copy">Сообщить / подтвердить места</span>
                <span class="pn-capacity-report-trigger-arrow" aria-hidden="true">›</span>
            </button>

            <!-- Основные действия -->
            <div class="pn-card-bottom-actions">
                ${parkingSessionButton}

                <button
                    type="button"
                    class="pn-card-icon-btn pn-card-route-icon"
                    data-pn-card-action="route" data-parking-id="${safeParkingId}"
                    aria-label="Построить маршрут"
                    title="Маршрут"
                >
                    ${window.pnIcon('navigation', {size:22})}
                </button>

                <button
                    type="button"
                    class="pn-card-icon-btn pn-card-history-icon"
                    data-pn-card-action="history" data-parking-id="${safeParkingId}"
                    aria-label="История парковки"
                    title="История"
                >
                    ${window.pnIcon('history', {size:22})}
                </button>
            </div>
        </div>
    `;
    // Динамические идентификаторы передаются через data-атрибуты,
    // а действия вызываются обработчиками, не inline JavaScript.
    content.querySelector('[data-pn-card-action="route"]')?.addEventListener('click', () => {
        buildRouteToParking(parkingId);
    });
    content.querySelector('[data-pn-card-action="history"]')?.addEventListener('click', () => {
        openParkingHistoryModal(parkingId);
    });
    // ===================== ОТКРЫТИЕ КАРТОЧКИ =====================
    sheet.classList.add('active');

    // Показываем актуальное состояние предложения вместимости, не блокируя открытие карточки.
    // Показываем ожидающее предложение всем посетителям, в том числе без аккаунта.
    fetch(window.PARKNEAR_API_URL + '/api/parkings/' + encodeURIComponent(parkingId) + '/availability-report/status', { cache: 'no-store' })
        .then(response => response.json())
        .then(result => {
            if (String(currentParkingId) !== String(parkingId) || !result.success) return;
            const pending = content.querySelector('.pn-card-pending-report');
            if (!pending) return;
            if (!result.report) {
                pending.hidden = true;
                return;
            }
            pending.querySelector('.pn-card-pending-report-spots').textContent =
                String(result.report.freeSpots);
            pending.querySelector('.pn-card-pending-report-confirmations').textContent =
                'Подтверждений: ' + result.report.confirmationCount + ' из ' +
                result.report.requiredConfirmations +
                ' · значение станет актуальным после проверки';
            pending.hidden = false;
        })
        .catch(error => console.warn('Не удалось обновить публичный статус предложения:', error));

    // Обновляем фактическое число свободных мест из последнего подтверждённого сообщения.
    fetch(window.PARKNEAR_API_URL + '/api/parkings/' + encodeURIComponent(parkingId), { cache: 'no-store' })
        .then(response => response.json())
        .then(result => {
            if (String(currentParkingId) !== String(parkingId) || !result.success || !result.parking) return;
            const latest = result.parking;
            currentParkingData = latest;
            parkingDataCache[parkingId] = latest;
            const section = content.querySelector('.pn-card-availability');
            if (!section) return;
            const updatedAt = Number(latest.availabilityUpdatedAt) || 0;
            const ageMs = Date.now() - updatedAt;
            const isFresh = updatedAt > 0 && ageMs >= 0 && ageMs <= 30 * 60 * 1000;
            const hasCount = latest.availableSpots !== null &&
                latest.availableSpots !== undefined &&
                Number.isInteger(Number(latest.availableSpots));
            const count = isFresh && hasCount
                ? Math.max(0, Number(latest.availableSpots))
                : null;
            const age = updatedAt > 0 && ageMs >= 0 ? Math.floor(ageMs / 60000) : null;
            section.className = 'pn-card-availability ' + (count === null ? 'unknown' : count === 0 ? 'occupied' : 'free');
            section.querySelector('.pn-card-availability-state strong').textContent =
                count === null ? (updatedAt > 0 ? 'Данные устарели' : 'Нет свежих данных') : count === 0 ? 'Свободных мест нет' : 'Свободно';
            section.querySelector('.pn-card-availability-icon').innerHTML =
                count === null ? window.pnIcon('info', {size:20}) : count === 0
                    ? window.pnIcon('close', {size:20}) : window.pnIcon('check', {size:20});
            section.querySelector('.pn-card-availability-count strong').textContent = count === null ? '—' : String(count);
            section.querySelector('.pn-card-availability-count span').textContent = 'свободных мест';
            section.querySelector('.pn-card-availability-legend').innerHTML =
                '<span>' + (age === null
                    ? 'Количество ещё не сообщали'
                    : (isFresh ? 'Обновлено: ' : 'Последнее обновление: ') +
                        getLastCheckText(age) +
                        (isFresh ? '' : ' · данные устарели')) + '</span>';
            scheduleAvailabilityExpiry();
        })
        .catch(error => console.warn('Не удалось обновить свободные места:', error));

    // Проверяем активную сессию параллельно с уже открытой карточкой.
    if (currentUser?.id) {
        getUserActiveParkingSession().then(userSession => {
            if (String(currentParkingId) !== String(parkingId)) return;
            const actions = content.querySelector('.pn-card-bottom-actions');
            if (!actions) return;
            actions.querySelector('.pn-card-session-btn')?.remove();

            const isParked = Boolean(
                userSession &&
                String(userSession.parkingId) === String(parkingId)
            );
            const button = isParked
                ? `
                    <button
                        class="pn-card-session-btn pn-card-park-btn is-leaving"
                        data-pn-card-action="finish-session" data-parking-id="${safeParkingId}"
                        title="Завершить парковочную сессию"
                    >
                        ${window.pnIcon('car', {size:18})} Я уехал
                    </button>
                `
                : `
                    <button
                        class="pn-card-session-btn pn-card-park-btn"
                        data-pn-card-action="start-session" data-parking-id="${safeParkingId}"
                        title="Начать парковочную сессию"
                    >
                        ${window.pnIcon('parking', {size:18})} Припарковаться
                    </button>
                `;
            actions.insertAdjacentHTML('afterbegin', button);
            actions.querySelector('.pn-card-session-btn')?.addEventListener('click', () => {
                if (isParked) {
                    endParkingSession(parkingId);
                } else {
                    startParkingSession(parkingId);
                }
            });
        }).catch(error => {
            console.warn('Ошибка проверки парковочной сессии:', error);
        });
    }

    if (typeof updateFavoriteCenterButton === 'function') {
        updateFavoriteCenterButton().catch(error => {
            console.warn('Не удалось обновить избранное:', error);
        });
    }
}
window.openCapacityReportModal = async function () {
    if (!currentParkingId) return;
    if (!currentUser?.id || String(currentUser.id).startsWith('guest_')) {
        showToast('Чтобы сообщить или подтвердить свободные места, войдите в аккаунт');
        return;
    }
    const parkingId = String(currentParkingId);
    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) {
        showToast('Войдите в аккаунт заново');
        return;
    }
    let report = null;
    try {
        const response = await fetch(window.PARKNEAR_API_URL + '/api/parkings/' + encodeURIComponent(parkingId) + '/availability-report', {
            headers: { 'Authorization': 'Bearer ' + token },
            cache: 'no-store'
        });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.error || 'Не удалось загрузить статус');
        report = result.report;
    } catch (error) {
        showToast(error.message || 'Не удалось загрузить статус');
        return;
    }

    document.getElementById('pnCapacityReportModal')?.remove();
    const modal = document.createElement('div');
    modal.id = 'pnCapacityReportModal';
    modal.className = 'pn-capacity-modal-backdrop';
    const storedFreeSpots = Number(currentParkingData?.availableSpots);
    const storedAvailabilityAt = Number(currentParkingData?.availabilityUpdatedAt) || 0;
    const storedAvailabilityAge = Date.now() - storedAvailabilityAt;
    const currentValue = storedAvailabilityAt > 0 &&
        storedAvailabilityAge >= 0 &&
        storedAvailabilityAge <= 30 * 60 * 1000 &&
        Number.isInteger(storedFreeSpots) && storedFreeSpots >= 0
        ? Math.min(500, storedFreeSpots)
        : '';
    let reportMarkup = '';
    if (report) {
        reportMarkup = '<div class="pn-capacity-pending">' +
            '<span class="pn-capacity-pending-status">' + (report.isMine ? 'Ваше сообщение ожидает подтверждения' : 'Пользователь сообщил количество свободных мест') + '</span>' +
            '<strong>' + report.freeSpots + ' свободных мест</strong>' +
            '<span>Подтверждений: ' + report.confirmationCount + ' из ' + report.requiredConfirmations + '</span>' +
            '<div class="pn-capacity-progress"><span style="width:' + Math.min(100, report.confirmationCount / report.requiredConfirmations * 100) + '%"></span></div>' +
            (report.isMine
                ? '<p>Другие пользователи должны подтвердить это значение. До подтверждения оно не будет показано как актуальное.</p>'
                : '<p>Подтверждайте только если вы недавно были на этой парковке и лично проверили свободные места.</p><button type="button" class="pn-capacity-primary" id="pnCapacityConfirm">Подтвердить количество</button>') +
            '</div>';
    } else {
        reportMarkup = '<form id="pnCapacityReportForm" class="pn-capacity-form">' +
            '<p>Укажите, сколько мест свободно на парковке прямо сейчас. Не общее количество мест.</p>' +
            '<div class="pn-capacity-stepper">' +
            '<button type="button" id="pnCapacityMinus" aria-label="Уменьшить количество">−</button>' +
            '<input id="pnCapacityValue" type="number" min="0" max="500" step="1" inputmode="numeric" value="' + currentValue + '" required>' +
            '<button type="button" id="pnCapacityPlus" aria-label="Увеличить количество">+</button></div>' +
            '<div class="pn-capacity-presets">' +
            [0, 2, 5, 10, 15, 20].map(value => '<button type="button" data-capacity-value="' + value + '">' + value + '</button>').join('') +
            '</div><small>Значение станет актуальным после двух подтверждений от других пользователей.</small>' +
            '<button type="submit" class="pn-capacity-primary">Отправить на подтверждение</button></form>';
    }
    modal.innerHTML = '<section class="pn-capacity-dialog" role="dialog" aria-modal="true" aria-labelledby="pnCapacityTitle">' +
        '<button type="button" class="pn-capacity-close" aria-label="Закрыть">×</button>' +
        '<div class="pn-capacity-dialog-icon">' + window.pnIcon('car', {size:23}) + '</div>' +
        '<h2 id="pnCapacityTitle">Свободные парковочные места</h2>' + reportMarkup + '</section>';
    document.body.appendChild(modal);
    const close = () => modal.remove();
    modal.querySelector('.pn-capacity-close').addEventListener('click', close);
    modal.addEventListener('click', event => { if (event.target === modal) close(); });

    const input = modal.querySelector('#pnCapacityValue');
    if (input) {
        modal.querySelector('#pnCapacityMinus').addEventListener('click', () => {
            input.value = String(Math.max(0, (Number(input.value) || 0) - 1));
        });
        modal.querySelector('#pnCapacityPlus').addEventListener('click', () => {
            input.value = String(Math.min(500, (Number(input.value) || 0) + 1));
        });
        modal.querySelectorAll('[data-capacity-value]').forEach(button => {
            button.addEventListener('click', () => { input.value = button.dataset.capacityValue; });
        });
        modal.querySelector('#pnCapacityReportForm').addEventListener('submit', async event => {
            event.preventDefault();
            const value = Number(input.value);
            if (!Number.isInteger(value) || value < 0 || value > 500) {
                showToast('Укажите целое число от 0 до 500');
                return;
            }
            const submit = event.currentTarget.querySelector('[type="submit"]');
            submit.disabled = true;
            try {
                const response = await fetch(window.PARKNEAR_API_URL + '/api/parkings/' + encodeURIComponent(parkingId) + '/availability-report', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
                    body: JSON.stringify({ freeSpots: value })
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Не удалось отправить сообщение');
                showToast('Сообщение отправлено. Ожидается подтверждение другого пользователя.');
                close();
                window.openCapacityReportModal();
            } catch (error) {
                showToast(error.message || 'Не удалось отправить сообщение');
                submit.disabled = false;
            }
        });
    }

    const confirmButton = modal.querySelector('#pnCapacityConfirm');
    if (confirmButton) {
        confirmButton.addEventListener('click', async () => {
            confirmButton.disabled = true;
            try {
                const response = await fetch(window.PARKNEAR_API_URL + '/api/parkings/' + encodeURIComponent(parkingId) + '/availability-report/confirm', {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer ' + token }
                });
                const result = await response.json();
                if (!response.ok || !result.success) throw new Error(result.error || 'Не удалось подтвердить свободные места');
                if (result.status === 'confirmed') {
                    showToast('Количество свободных мест подтверждено и обновлено');
                    const parkingResponse = await fetch(window.PARKNEAR_API_URL + '/api/parkings/' + encodeURIComponent(parkingId), { cache: 'no-store' });
                    const parkingResult = await parkingResponse.json();
                    if (parkingResponse.ok && parkingResult.success && parkingResult.parking) {
                        currentParkingData = parkingResult.parking;
                        parkingDataCache[parkingId] = parkingResult.parking;
                        close();
                        await window.openCenterSheet(parkingId, parkingResult.parking);
                        if (typeof refreshParkingMarker === 'function') refreshParkingMarker(parkingId);
                    } else {
                        close();
                    }
                } else {
                    showToast('Подтверждение учтено. Данные ещё проверяются.');
                    close();
                    window.openCapacityReportModal();
                }
            } catch (error) {
                showToast(error.message || 'Не удалось подтвердить свободные места');
                confirmButton.disabled = false;
            }
        });
    }
};

async function getParkingOccupancy(parkingId) {
    if (!parkingId) {
        throw new Error('Не указан идентификатор парковки.');
    }

    const response = await fetch(
        `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}`,
        { cache: 'no-store' }
    );

    const result = await response.json();

    if (!response.ok || !result.success || !result.parking) {
        throw new Error(
            result.error || 'Не удалось получить парковку'
        );
    }

    const parking = result.parking;

    const total = Math.max(
        0,
        Number(parking.totalSpots) || 0
    );
    const occupied = Math.min(
        total,
        Math.max(0, Number(parking.occupiedSpots) || 0)
    );
    return occupied;
}
async function getUserActiveParkingSession() {
    const token = localStorage.getItem('parkNearSessionToken');
    if (!token || !currentUser?.id) return undefined;
    try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 4000);
        let response;
        try {
            response = await fetch(
                `${window.PARKNEAR_API_URL}/api/parking-sessions/active`,
                {
                    method: 'GET',
                    headers: {
                        'Authorization': `Bearer ${token}`
                    },
                    cache: 'no-store',
                    signal: controller.signal
                }
            );
        } finally {
            clearTimeout(timeoutId);
        }
        if (!response.ok) {
            throw new Error(`Ошибка сервера: ${response.status}`);
        }
        const result = await response.json();
        if (!result.success) {
            throw new Error(result.error || 'Не удалось получить активную парковку');
        }
        return result.session || null;
    } catch (error) {
    console.warn('Не удалось проверить активную парковку:', error.message);
    return undefined;
}
}
function getCurrentUserLocation() {
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) {
            reject(
                new Error('Геолокация не поддерживается браузером.')
            );
            return;
        }
        function handleSuccess(position) {
            resolve({
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                accuracy: position.coords.accuracy
            });
        }
        function handleError(error, isRetry) {
            // Если точное определение не удалось,
            // пробуем получить координаты другим способом.
            if (!isRetry && (error.code === 2 || error.code === 3)) {
                navigator.geolocation.getCurrentPosition(
                    handleSuccess,
                    retryError => {
                        let message =
                            'Не удалось определить местоположение.';
                        if (retryError.code === 1) {
                            message =
                                'Разрешите доступ к геолокации.';
                        } else if (retryError.code === 2) {
                            message =
                                'Местоположение недоступно. ' +
                                'Проверьте настройки геолокации.';
                        } else if (retryError.code === 3) {
                            message =
                                'Не удалось получить координаты вовремя. ' +
                                'Попробуйте ещё раз на открытом месте.';
                        }
                        reject(new Error(message));
                    },
                    {
                        enableHighAccuracy: false,
                        timeout: 15000,
                        maximumAge: 60000
                    }
                );
                return;
            }
            let message = 'Не удалось определить местоположение.';
            if (error.code === 1) {
                message = 'Разрешите доступ к геолокации.';
            } else if (error.code === 2) {
                message = 'Местоположение сейчас недоступно.';
            } else if (error.code === 3) {
                message = 'Истекло время ожидания геолокации.';
            }
            reject(new Error(message));
        }
        navigator.geolocation.getCurrentPosition(
            handleSuccess,
            error => handleError(error, false),
            {
                enableHighAccuracy: true,
                timeout: 15000,
                maximumAge: 30000
            }
        );
    });
}
let parkingVisitDetector = null;
let parkingVisitWatchId = null;
let parkingVisitPermissionDenied = false;
let parkingVisitLifecycleBound = false;

function stopParkingVisitDetection() {
    if (parkingVisitWatchId !== null && navigator.geolocation) {
        navigator.geolocation.clearWatch(parkingVisitWatchId);
    }
    parkingVisitWatchId = null;
    if (parkingVisitDetector) parkingVisitDetector.pause();
}

window.startParkingVisitDetection = function(permissionConfirmed = false) {
    if (permissionConfirmed) parkingVisitPermissionDenied = false;
    if (
        parkingVisitPermissionDenied ||
        !navigator.geolocation ||
        !window.ParkNearVisitDetection ||
        document.hidden
    ) return false;
    if (parkingVisitWatchId !== null) return true;

    if (!parkingVisitDetector) {
        parkingVisitDetector = window.ParkNearVisitDetection.createDetector({
            onVisit: visit => {
                window.dispatchEvent(new CustomEvent(
                    'parknear:parking-visit-detected',
                    {
                        detail: {
                            visitId: visit.id,
                            parkingId: visit.parkingId,
                            startedAt: visit.startedAt,
                            detectedAt: visit.detectedAt,
                            distanceMeters: visit.distanceMeters
                        }
                    }
                ));
            }
        });
    }

    try {
        parkingVisitWatchId = navigator.geolocation.watchPosition(
            position => {
                const parkings = Object.values(parkingDataCache || {});
                const result = parkingVisitDetector.processPosition(position, parkings);
                if (result?.type === 'visit-ended') {
                    window.dispatchEvent(new CustomEvent(
                        'parknear:parking-visit-ended',
                        { detail: { parkingId: result.parkingId } }
                    ));
                }
            },
            error => {
                if (error?.code === 1) {
                    parkingVisitPermissionDenied = true;
                    stopParkingVisitDetection();
                }
                console.info(
                    'ParkNear: отслеживание посещения парковки приостановлено:',
                    error?.message || error
                );
            },
            {
                enableHighAccuracy: true,
                maximumAge: 0,
                timeout: 20000
            }
        );
    } catch (error) {
        console.warn('ParkNear: не удалось запустить геолокацию для посещения парковки:', error);
        stopParkingVisitDetection();
        return false;
    }

    if (!parkingVisitLifecycleBound) {
        parkingVisitLifecycleBound = true;
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) stopParkingVisitDetection();
            else window.startParkingVisitDetection();
        });
        window.addEventListener('pagehide', stopParkingVisitDetection);
        window.addEventListener('pageshow', () => {
            if (!document.hidden) window.startParkingVisitDetection();
        });
    }
    return true;
};

async function startParkingSession(parkingId) {

    if (!currentUser?.id) {

        alert('Чтобы припарковаться, необходимо войти в аккаунт.');

        return;

    }

    if (!parkingId) {

        alert('Не удалось определить парковку.');

        return;

    }

    if (isStartingParkingSession) return;

    isStartingParkingSession = true;

    try {
        const token = localStorage.getItem('parkNearSessionToken');
        if (!token) {
            throw new Error('Сессия пользователя не найдена. Войдите заново.');
        }
        const parking = parkingDataCache[parkingId];
        if (!parking) {
            throw new Error('Парковка не найдена в загруженных данных.');
        }
        const parkingLat = Number(parking.lat ?? parking.latitude);
        const parkingLng = Number(parking.lng ?? parking.longitude);
        if (
            !Number.isFinite(parkingLat) ||
            !Number.isFinite(parkingLng) ||
            Math.abs(parkingLat) > 90 ||
            Math.abs(parkingLng) > 180
        ) {
            throw new Error('Не удалось определить координаты парковки.');
        }
        const position = await getCurrentUserLocation();
        const distance = getDistanceInMeters(
            position.latitude,
            position.longitude,
            parkingLat,
            parkingLng
        );
        const radius = 170;
        const accuracy = Number(position.accuracy);
        if (!Number.isFinite(accuracy) || accuracy <= 0 || accuracy > 100) {
            const accuracyText = Number.isFinite(accuracy) && accuracy > 0
                ? ` Сейчас точность около ±${Math.round(accuracy)} м.`
                : '';
            throw new Error(
                'Для начала парковочной сессии нужна точность геолокации не хуже 100 м.' +
                accuracyText +
                ' Включите точное местоположение и попробуйте ещё раз на открытом месте.'
            );
        }
        if (distance > radius + accuracy) {
            alert(
                `Вы находитесь примерно в ${Math.round(distance)} м от парковки. ` +
                'Подойдите ближе, чтобы отметить парковку.'
            );
            return;
        }
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parking-sessions`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`

                },
                body: JSON.stringify({
                    parkingId: String(parkingId),
                    latitude: position.latitude,
                    longitude: position.longitude,
                    accuracy
                })
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(
                result.error || 'Не удалось начать парковочную сессию'
            );
        }
        const session = result.session;
        const updatedParking = result.parking || parking;
        if (typeof window.setLocalActiveParking === 'function') {
            window.setLocalActiveParking(
                parkingId,
                updatedParking.name || parking.name || 'Парковка',
                session.startedAt
            );
        }
        parkingDataCache[parkingId] = {
            ...parking,
            ...updatedParking,
            id: String(parkingId),
            _dbPath: null
        };
        currentParkingData = parkingDataCache[parkingId];
        await openCenterSheet(
            parkingId,
            parkingDataCache[parkingId]
        );
        if (typeof refreshParkingMarker === 'function') {
            refreshParkingMarker(parkingId);
        }
        if (typeof refreshParkingClusters === 'function') {
            refreshParkingClusters();
        }
        console.log('Парковочная сессия создана в PostgreSQL:', session);
    } catch (error) {
        console.error('Ошибка начала парковки:', error);
        alert(
            error.message ||
            'Не удалось начать парковочную сессию.'
        );
    } finally {
        isStartingParkingSession = false;
    }
}
async function endParkingSession(parkingId) {
    if (!currentUser?.id || !parkingId) return false;
    try {
        const token = localStorage.getItem('parkNearSessionToken');
        if (!token) {
            throw new Error('Сессия пользователя не найдена.');
        }
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parking-sessions/active/${encodeURIComponent(parkingId)}`,
            {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${token}`
                }
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(
                result.error || 'Не удалось завершить парковку'
            );
        }
        // Очищаем локальную активную парковку
        // только после подтверждения сервера.
        if (typeof window.clearLocalActiveParking === 'function') {
            window.clearLocalActiveParking();
        }
        const updatedParking = result.parking;
        if (updatedParking) {
            parkingDataCache[parkingId] = {
                ...parkingDataCache[parkingId],
                ...updatedParking,
                id: String(parkingId),
                _dbPath: null
            };
            currentParkingData = parkingDataCache[parkingId];
            await openCenterSheet(
                parkingId,
                parkingDataCache[parkingId]
            );
        }
        if (typeof refreshParkingMarker === 'function') {
            refreshParkingMarker(parkingId);
        }
        if (typeof refreshParkingClusters === 'function') {
            refreshParkingClusters();
        }
        console.log('Парковочная сессия завершена в PostgreSQL.');
        return true;
    } catch (error) {
        console.error(
            'Ошибка завершения парковочной сессии:',
            error
        );
        alert(
            error.message ||
            'Не удалось завершить парковку.'
        );
        return false;
    }
}

function closeCenterSheet() {
    const sheet = document.getElementById('centerSheet');
    if (sheet) sheet.classList.remove('active');
    const previouslySelectedParkingId = currentParkingId;
    currentParkingId = null;
    if (previouslySelectedParkingId && typeof refreshParkingMarker === 'function') {
        refreshParkingMarker(previouslySelectedParkingId);
    }
    currentParkingData = null;
    if (activePolygon) {
        activePolygon.options.set('visible', false);
        activePolygon = null;
    }
    if (map && previousCenter) {
        try {
            map.setCenter(previousCenter, 16, { duration: 300 });
        } catch (e) {
            console.warn('Ошибка восстановления центра:', e);
        }
        previousCenter = null;
        previousZoom = null;
    } else if (map) {
        map.setZoom(16, { duration: 300 });
    }
}
function closeParkingCardAndReturn() {
    const returnPanel = parkingCardReturnPanel;

    parkingCardReturnPanel = null;

    closeCenterSheet();

    if (returnPanel) {
        showPanel(returnPanel);
    }
}

function editFromCenter() {
    if (!currentParkingId) return;
    const parkingId = currentParkingId;
    closeCenterSheet();
    openOccupancyPanel(parkingId);
}

function returnToParkingCard() {
    const parkingId = currentParkingId;
    const parkingData = currentParkingData;
    const panel = document.getElementById('panel');

    if (!parkingId || !parkingData || typeof window.openCenterSheet !== 'function') {
        showMap();
        return;
    }

    if (panel) panel.classList.remove('active');
    window.openCenterSheet(parkingId, parkingData);
}

    // ===================== РЕДАКТИРОВАНИЕ ПАРКОВКИ =====================
async function openOccupancyPanel(parkingId) {
    if (!parkingId) return;
    const panel = document.getElementById('panel');
    const content = document.getElementById('panelContent');

    if (!panel || !content) {
        console.error('Нет #panel или #panelContent');
        return;
    }
    document.getElementById('panelTitle').textContent = 'Парковка';
    panel.classList.add('active');
    const donateBtn = document.getElementById('donateBtn');
    if (donateBtn) donateBtn.style.display = 'none';
    content.innerHTML =
        '<div class="loading-state"><div class="spinner"></div><p>Загрузка...</p></div>';
    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}`,
            { cache: 'no-store' }
        );
        const result = await response.json();
        if (!response.ok || !result.success || !result.parking) {
            throw new Error(
                result.error || 'Парковка не найдена'
            );
        }
        const data = result.parking;
        currentParkingId = parkingId;
        currentParkingData = data;
        parkingDataCache[parkingId] = data;
        const token = localStorage.getItem('parkNearSessionToken');
        // Учитываем просмотр только для авторизованного
        // пользователя, который не является автором парковки.
        if (
            currentUser &&
            String(currentUser.id) !== String(data.authorId) &&
            token
        ) {
            fetch(
                `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}/view`,
                {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${token}`
                    }
                }
            ).catch(error =>
                console.warn('Не удалось учесть просмотр:', error)
            );
        }
        renderEditPanel(data, content);
    } catch (error) {
        console.error('Ошибка загрузки парковки:', error);
        content.innerHTML =
            `<div class="empty-state"><p>${escapeHtml(error.message || 'Не удалось загрузить парковку')}</p></div>`;
    }
}
function renderEditPanel(data, content) {
    if (!content) content = document.getElementById('panelContent');
    if (!content) {
        console.error('Не найден контейнер panelContent');
        return;
    }
    const totalSpots = Math.max(0, Math.floor(Number(data.totalSpots) || 0));
    // Рассчитываем текущую занятость и статус парковки
const occupiedSpots = Math.min(
    totalSpots,
    Math.max(0, Math.floor(Number(data.occupiedSpots) || 0))
);
const freeSpots = Math.max(0, totalSpots - occupiedSpots);
const rawUpdatedAt = data.lastUpdatedAt ?? data.timestamp ?? null;
let lastUpdatedAt = 0;
if (typeof rawUpdatedAt === 'number') {
    lastUpdatedAt = rawUpdatedAt;
} else if (typeof rawUpdatedAt === 'string') {
    const numericDate = Number(rawUpdatedAt);
    lastUpdatedAt = Number.isFinite(numericDate)
        ? numericDate
        : Date.parse(rawUpdatedAt);
}
if (lastUpdatedAt > 0 && lastUpdatedAt < 1e12) {
    lastUpdatedAt *= 1000;
}
const ageMinutes =
    Number.isFinite(lastUpdatedAt) && lastUpdatedAt > 0
        ? Math.max(0, (Date.now() - lastUpdatedAt) / 60000)
        : null;
const hasOccupancy = totalSpots > 0;
const lastUpdateText =
    window.getParkingLastUpdateText(lastUpdatedAt);

let currentStatus = 'Неизвестно';

if (hasOccupancy) {
    const occupancy = occupiedSpots / totalSpots;

    if (freeSpots === 0) {
        currentStatus = 'Занято';
    } else if (occupancy >= 0.9) {
        currentStatus = 'Почти заполнена';
    } else if (occupancy >= 0.6) {
        currentStatus = 'Частично занято';
    } else {
        currentStatus = 'Свободно';
    }
}
    const canSuggestChanges = !!currentUser?.id && !String(currentUser.id).startsWith('guest_');
    const canSuggestDeletion = !!currentUser?.id;
    const isParkingAuthor = !!currentUser?.id && String(currentUser.id) === String(data.authorId);
    const safeVal = value => String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const street = data.street || '';
    const house = data.houseNumber || '';
    const parkingId = String(currentParkingId ?? '');
    const address = [street, house].filter(Boolean).join(', ');
    const hasPaidInfo = typeof data.isPaid === 'boolean';
    const costLabel = data.isPaid ? 'Платная' : 'Бесплатная';
    const description = String(data.description || '').trim();
    content.innerHTML = `
        <div class="pn-manage">
            <button type="button" class="pn-manage-back" onclick="returnToParkingCard()" aria-label="Вернуться к карточке парковки">
                ${window.pnIcon('arrowLeft', {size:18})}
                <span>Назад к парковке</span>
            </button>

            <section class="pn-manage-heading" aria-label="Информация о парковке">
                <div class="pn-manage-heading-icon">${window.pnIcon('parking', {size:24})}</div>
                <div class="pn-manage-heading-text">
                    <h2>${safeVal(data.name || 'Парковка')}</h2>
                    <p>${window.pnIcon('mapPin', {size:16})}<span>${safeVal(address || 'Адрес не указан')}</span></p>
                </div>
            </section>

            <section class="pn-manage-summary" aria-label="Состояние парковки">
                <div class="pn-manage-summary-item">
                    <span>Вместимость</span>
                    <strong>${totalSpots || '—'}</strong>
                    <small>${totalSpots ? 'Всего мест' : 'Нет данных'}</small>
                </div>
                <div class="pn-manage-summary-item pn-manage-summary-status">
                    <span>Статус</span>
                    <strong>${safeVal(currentStatus)}</strong>
                    <small>${hasOccupancy
                        ? `Свободно ${freeSpots} из ${totalSpots} мест · ${safeVal(lastUpdateText)}`
                        : 'Вместимость парковки не указана'}</small>
                </div>
            </section>

            <section class="pn-manage-section" aria-labelledby="pnManageDataTitle">
                <div class="pn-manage-section-title">
                    <span>${window.pnIcon('settings', {size:19})}</span>
                    <div><strong id="pnManageDataTitle">Основные данные</strong><small>Информация о парковочной зоне</small></div>
                </div>
                <div class="pn-manage-data-list">
                    <div class="pn-manage-data-row">
                        <span>Адрес</span>
                        <strong>${safeVal(address || 'Не указан')}</strong>
                    </div>
                    ${hasPaidInfo ? `
                        <div class="pn-manage-data-row"><span>Стоимость</span><strong>${costLabel}</strong></div>
                    ` : ''}
                    ${description ? `
                        <div class="pn-manage-data-row pn-manage-data-row-description"><span>Описание</span><strong>${safeVal(description)}</strong></div>
                    ` : ''}
                </div>
            </section>

            ${canSuggestChanges ? `
                <section class="pn-manage-edit-block" aria-label="Предложение изменений">
                    <button type="button" class="pn-manage-action-card pn-manage-boundary-card"
                        onclick="window.suggestParkingBoundary()">
                        <span class="pn-manage-action-icon">${window.pnIcon('mapPin', {size:23})}</span>
                        <span class="pn-manage-action-copy">
                            <strong>Предложить изменение границ зоны</strong>
                            <small>Исправьте контур парковки прямо на карте. Новые границы появятся только после проверки модератором.</small>
                        </span>
                        <span class="pn-manage-action-arrow" aria-hidden="true">›</span>
                    </button>

                    <button type="button" id="parkingEditorToggle" class="pn-manage-action-card"
                        onclick="window.toggleParkingEditor()" aria-expanded="false" aria-controls="parkingEditorForm">
                        <span class="pn-manage-action-icon">${window.pnIcon('edit', {size:23})}</span>
                        <span class="pn-manage-action-copy">
                            <strong>Предложить изменение</strong>
                            <small>Уточните адрес, вместимость или описание парковки. Все предложения проходят модерацию.</small>
                        </span>
                        <span class="pn-manage-action-arrow" aria-hidden="true">›</span>
                    </button>

                    <div id="parkingEditorForm" class="pn-manage-form" style="display:none">
                        <div class="pn-manage-form-intro">
                            <strong>Какие данные нужно исправить?</strong>
                            <p>Опубликованная информация не изменится, пока модератор не проверит предложение.</p>
                        </div>
                        <label for="editParkingName">Название парковки</label>
                        <input type="text" id="editParkingName" value="${safeVal(data.name || '')}" placeholder="Название парковки">
                        <label for="editParkingStreet">Улица</label>
                        <input type="text" id="editParkingStreet" value="${safeVal(street)}" placeholder="Улица">
                        <label for="editHouseNumber">Номер дома</label>
                        <input type="text" id="editHouseNumber" value="${safeVal(house)}" placeholder="Номер дома">
                        <label for="editParkingTotalSpots">Всего парковочных мест</label>
                        <input type="number" id="editParkingTotalSpots" name="totalSpots" min="1" max="500" step="1" inputmode="numeric" value="${totalSpots}" placeholder="Например, 120">
                        <small class="pn-manage-hint">Общее количество мест, включая занятые.</small>
                        <label for="editParkingDescription">Описание</label>
                        <textarea id="editParkingDescription" placeholder="Описание парковки">${safeVal(data.description || '')}</textarea>
                        <div class="pn-manage-form-actions">
                            <button type="button" class="pn-manage-save" onclick="saveParkingDetails()">Отправить на модерацию</button>
                            <button type="button" class="pn-manage-cancel" onclick="window.toggleParkingEditor()">Отмена</button>
                        </div>
                    </div>
                </section>
            ` : `
                <div class="pn-manage-info pn-manage-login-note">Чтобы предложить исправление данных парковки, войдите в аккаунт.</div>
            `}
            ${canSuggestDeletion ? `
                <button type="button" class="pn-manage-action-card"
                    onclick="window.submitParkingDeletionSuggestion()">
                    <span class="pn-manage-action-icon">${window.pnIcon('info', {size:23})}</span>
                    <span class="pn-manage-action-copy">
                        <strong>Предложить удалить парковочную зону</strong>
                        <small>Укажите причину. Предложение проверит модератор, зона не удалится автоматически.</small>
                    </span>
                    <span class="pn-manage-action-arrow" aria-hidden="true">›</span>
                </button>
            ` : ''}
            ${isParkingAuthor ? `
                <button type="button" class="pn-manage-action-card pn-manage-delete-card"
                    data-parking-id="${safeVal(parkingId)}">
                    <span class="pn-manage-action-icon">${window.pnIcon('trash', {size:23})}</span>
                    <span class="pn-manage-action-copy">
                        <strong>Удалить парковочную зону</strong>
                        <small>Удаление собственной зоны. Перед действием потребуется подтверждение.</small>
                    </span>
                    <span class="pn-manage-action-arrow" aria-hidden="true">›</span>
                </button>
            ` : ''}
        </div>
    `;
    const deleteParkingButton = content.querySelector('.pn-manage-delete-card[data-parking-id]');
    deleteParkingButton?.addEventListener('click', () => {
        const id = deleteParkingButton.dataset.parkingId;
        if (id) deleteParking(id);
    });
    window.submitParkingDeletionSuggestion = async function () {
        const reason = window.prompt('Почему нужно удалить эту парковочную зону? Укажите не менее 10 символов:');
        if (reason === null) return;
        const normalizedReason = String(reason).trim();
        if (normalizedReason.length < 10 || normalizedReason.length > 1000) {
            showToast('Причина должна содержать от 10 до 1000 символов');
            return;
        }
        const token = localStorage.getItem('parkNearSessionToken');
        if (!token) {
            showToast('Не удалось определить сессию. Войдите в аккаунт заново.');
            return;
        }
        try {
            const response = await fetch(
                `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}/delete-suggestions`,
                {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify({ reason: normalizedReason })
                }
            );
            const result = await response.json();
            if (!response.ok || !result.success) {
                throw new Error(result.error || 'Не удалось отправить предложение');
            }
            showToast('Предложение отправлено на проверку');
        } catch (error) {
            showToast(error.message || 'Не удалось отправить предложение');
        }
    };
    window.toggleParkingEditor = function () {
        const form = document.getElementById('parkingEditorForm');
        const button = document.getElementById('parkingEditorToggle');
        if (!form) return;
        const isHidden = getComputedStyle(form).display === 'none';
        form.style.display = isHidden ? 'flex' : 'none';
        if (button) button.setAttribute('aria-expanded', String(isHidden));
    };
}
// ============================================
// ОТОБРАЖЕНИЕ ОДНОГО СОБЫТИЯ ПАРКОВКИ
// ============================================
function renderParkingHistoryEntry(entry) {
    const date = parseHistoryTimestamp(entry.timestamp);
    const dateText = date
        ? date.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        })
        : 'Дата неизвестна';

    const isOccupied = entry.action === 'occupied';
    const isFreed = entry.action === 'freed';
    const actionText = isOccupied
        ? 'Занял место'
        : isFreed
            ? 'Освободил место'
            : 'Изменение';

    const car = entry.car || {};
    const carName = [car.brand, car.model]
        .filter(Boolean)
        .map(escapeHtml)
        .join(' ');
    const carText = carName || 'Автомобиль не указан';
    const previous = escapeHtml(String(entry.previousOccupied ?? '—'));
    const current = escapeHtml(String(entry.newOccupied ?? '—'));
    const eventClass = isOccupied ? 'is-occupied' : isFreed ? 'is-freed' : 'is-neutral';
    const icon = isOccupied
        ? window.pnIcon('car', {size:22})
        : isFreed
            ? window.pnIcon('check', {size:22})
            : window.pnIcon('history', {size:22});

    return `
        <article class="pn-parking-history-item ${eventClass}">
            <span class="pn-parking-history-marker" aria-hidden="true"></span>
            <div class="pn-parking-history-card">
                <div class="pn-parking-history-icon" aria-hidden="true">${icon}</div>
                <div class="pn-parking-history-main">
                    <strong class="pn-parking-history-action">${actionText}</strong>
                    <span class="pn-parking-history-car">${carText}</span>
                </div>
                <div class="pn-parking-history-meta">
                    <span class="pn-parking-history-count">${previous} → ${current} мест</span>
                    <time>${dateText}</time>
                </div>
            </div>
        </article>
    `;
}
// ============================================
// МОДАЛЬНОЕ ОКНО ИСТОРИИ ПАРКОВКИ
// ============================================
window.openParkingHistoryModal = async function(parkingId) {
    const modal = document.getElementById(
        'parkingHistoryModal'
    );

    const list = document.getElementById(
        'parkingHistoryModalList'
    );

    if (!modal || !list || !parkingId) return;
    modal.classList.add('is-open');
    modal.setAttribute('aria-hidden', 'false');
    document.body.classList.add('pn-history-modal-open');
    list.innerHTML = '<span>Загрузка истории...</span>';
    const subtitle = document.getElementById('parkingHistoryModalSubtitle');
    const summary = document.getElementById('parkingHistoryModalSummary');
    if (subtitle) subtitle.textContent = 'Загрузка событий...';
    if (summary) summary.hidden = true;

    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}/history?limit=100`,
            { cache: 'no-store' }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(
                result.error || 'Не удалось загрузить историю'
            );
        }
        const entries = Array.isArray(result.history)
            ? result.history
            : [];
        const subtitle = document.getElementById('parkingHistoryModalSubtitle');
        const summary = document.getElementById('parkingHistoryModalSummary');
        if (subtitle) {
            const latestCar = entries[0] && entries[0].car ? entries[0].car : {};
            const latestCarName = [latestCar.brand, latestCar.model].filter(Boolean).join(' ');
            subtitle.textContent = latestCarName || 'Все изменения парковки';
        }
        if (summary) {
            const occupiedCount = entries.filter(entry => entry.action === 'occupied').length;
            const freedCount = entries.filter(entry => entry.action === 'freed').length;
            summary.hidden = entries.length === 0;
            summary.innerHTML = `
                <div class="pn-history-stat">
                    <strong>${entries.length}</strong><span>Всего изменений</span>
                </div>
                <div class="pn-history-stat is-freed">
                    <strong>${freedCount}</strong><span>Освобождений</span>
                </div>
                <div class="pn-history-stat is-occupied">
                    <strong>${occupiedCount}</strong><span>Занятий</span>
                </div>
            `;
        }
        if (!entries.length) {
            list.innerHTML = `
                <div class="pn-parking-history-empty">
                    История пока пуста
                </div>
            `;
            return;
        }
        list.innerHTML = entries
            .map(renderParkingHistoryEntry)
            .join('');
    } catch (error) {
        console.error(
            'Ошибка загрузки истории парковки:',
            error
        );
        list.innerHTML = `
            <div class="pn-parking-history-empty">
                Не удалось загрузить историю.
                Проверьте подключение и попробуйте снова.
            </div>
        `;
    }
};
// Закрытие истории
window.closeParkingHistoryModal = function() {
    const modal = document.getElementById(
        'parkingHistoryModal'
    );
    if (!modal) return;
    modal.classList.remove('is-open');
    modal.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('pn-history-modal-open');
};
async function loadHistory(parkingId, limit = 10, days = 3) {
    const container = document.getElementById('historyList');
    const countEl = document.getElementById('historyCount');
    const loadMoreBtn = document.getElementById('loadMoreHistory');
    if (!container || !parkingId) return;
    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}/history?limit=100`,
            { cache: 'no-store' }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось загрузить историю');
        }
        const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
        const entries = (result.history || []).filter(entry => {
            const date = parseHistoryTimestamp(entry.timestamp);
            return date && date.getTime() >= cutoff;
        });
        if (countEl) {
            countEl.textContent = `(${entries.length})`;
        }
        if (!entries.length) {
            container.innerHTML =
                `<div style="color:var(--text-secondary);font-size:13px;">Нет изменений за последние ${days} дней</div>`;
            if (loadMoreBtn) loadMoreBtn.style.display = 'none';
            return;
        }
        container.innerHTML = entries.slice(0, limit).map(entry => {
            const date = parseHistoryTimestamp(entry.timestamp);
            const time = date
                ? date.toLocaleString('ru-RU', {
                    day: '2-digit',
                    month: '2-digit',
                    year: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit'
                })
                : 'Дата неизвестна';
            const action =
                entry.action === 'occupied'
                    ? 'Занято место'
                    : entry.action === 'freed'
                        ? 'Освобождено место'
                        : 'Изменение';
            return `
                <div style="padding:8px 12px;background:var(--bg-primary);border-radius:8px;margin-bottom:4px;font-size:13px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px;">
                    <div>${action}: ${escapeHtml(String(entry.previousOccupied ?? '—'))} → ${escapeHtml(String(entry.newOccupied ?? '—'))} мест</div>
                    <div style="color:var(--text-secondary);font-size:11px;">${time}</div>
                </div>
            `;
        }).join('');
        if (loadMoreBtn) {
            loadMoreBtn.style.display =
                (result.total || 0) > limit ? 'block' : 'none';
            loadMoreBtn.onclick = () => {
                loadHistory(parkingId, 100, days);
                loadMoreBtn.style.display = 'none';
            };
        }
    } catch (error) {
        console.error('Ошибка загрузки истории:', error);
        container.textContent = 'Не удалось загрузить историю';
    }
}
window.suggestParkingBoundary = async function () {
    if (!currentUser?.id || String(currentUser.id).startsWith('guest_')) {
        showToast('Чтобы предложить изменение границ, войдите в аккаунт');
        return;
    }
    if (!currentParkingId || !currentParkingData) return;

    const openEditor = window.openModerationMapEditor;
    if (typeof openEditor !== 'function') {
        showToast('Редактор карты пока недоступен');
        return;
    }

    const modal = document.getElementById('moderationMapEditor');
    const title = modal?.querySelector('.pn-moderation-map-header h2');
    const subtitle = modal?.querySelector('.pn-moderation-map-header p');
    const toolbarTitle = modal?.querySelector('.pn-moderation-map-toolbar strong');
    const toolbarHint = modal?.querySelector('.pn-moderation-map-toolbar small');
    const saveButton = document.getElementById('moderationMapEditorSave');
    const previousText = {
        title: title?.textContent,
        subtitle: subtitle?.textContent,
        toolbarTitle: toolbarTitle?.textContent,
        toolbarHint: toolbarHint?.textContent,
        save: saveButton?.textContent
    };

    if (title) title.textContent = 'Предложить новые границы';
    if (subtitle) subtitle.textContent = 'Перемещайте вершины, чтобы обозначить фактическую границу парковки';
    if (toolbarTitle) toolbarTitle.textContent = 'Контур парковочной зоны';
    if (toolbarHint) toolbarHint.textContent = 'Перетаскивайте точки контура. Маркер показывает центр парковки.';
    if (saveButton) saveButton.textContent = 'Продолжить';

    let geometry;
    try {
        geometry = await openEditor(currentParkingData);
    } finally {
        if (title) title.textContent = previousText.title || 'Редактирование парковки';
        if (subtitle) subtitle.textContent = previousText.subtitle || 'Перемещайте точки границы, чтобы изменить полигон';
        if (toolbarTitle) toolbarTitle.textContent = previousText.toolbarTitle || 'Граница парковки';
        if (toolbarHint) toolbarHint.textContent = previousText.toolbarHint || 'Перетаскивайте вершины полигона для изменения формы';
        if (saveButton) saveButton.textContent = previousText.save || 'Применить границы';
    }
    if (!geometry) return;

    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) {
        showToast('Не найдена активная сессия. Войдите в аккаунт повторно.');
        return;
    }

    const button = document.querySelector('.pn-manage-boundary-card');
    if (button) button.disabled = true;
    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(currentParkingId)}`,
            {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({
                    coordinates: geometry.coordinates,
                    lat: geometry.lat,
                    lng: geometry.lng
                })
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось отправить границы на модерацию');
        }
        showToast('Новые границы отправлены на проверку', 3000);
        returnToParkingCard();
    } catch (error) {
        console.error('Ошибка предложения новых границ парковки:', error);
        showToast(error.message || 'Не удалось отправить предложение', 3500);
    } finally {
        if (button) button.disabled = false;
    }
};

async function saveParkingDetails() {
    if (!currentUser || !currentUser.id || String(currentUser.id).startsWith('guest_')) {
        alert('Чтобы предложить изменения, войдите в аккаунт.');
        return;
    }
    if (!currentParkingId || !currentParkingData) return;

    const parkingName =
        document.getElementById('editParkingName')?.value.trim() || '';
    const street =
        document.getElementById('editParkingStreet')?.value.trim() || '';
    const houseNumber =
        document.getElementById('editHouseNumber')?.value.trim() || '';
    const totalSpots =
        parseInt(document.getElementById('editParkingTotalSpots')?.value, 10) || 0;
    const description =
        document.getElementById('editParkingDescription')?.value.trim() || '';

    if (!parkingName) {
        alert('Введите название парковки');
        return;
    }
    if (!street && !houseNumber) {
        alert('Введите улицу или номер дома');
        return;
    }
    if (totalSpots < 1 || totalSpots > 500) {
        alert('Количество мест должно быть от 1 до 500');
        return;
    }

    const sessionToken = localStorage.getItem('parkNearSessionToken');
    if (!sessionToken) {
        alert('Нет активной серверной сессии. Войдите в аккаунт через Яндекс.');
        return;
    }

    const updates = {
        name: parkingName,
        street,
        houseNumber,
        totalSpots,
        description
    };
    const saveButton = document.querySelector('#parkingEditorForm .pn-manage-save');
    if (saveButton) {
        saveButton.disabled = true;
        saveButton.textContent = 'Отправляем...';
    }

    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(currentParkingId)}/suggestions`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${sessionToken}`
                },
                body: JSON.stringify(updates)
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось отправить предложение');
        }

        showToast('Предложение отправлено на модерацию', 2500);
        returnToParkingCard();
    } catch (error) {
        console.error('Ошибка отправки предложения изменений:', error);
        alert(error.message || 'Не удалось отправить предложение');
    } finally {
        if (saveButton) {
            saveButton.disabled = false;
            saveButton.textContent = 'Отправить на модерацию';
        }
    }
}
    function updateOccupancyDisplay(newOccupied) {
        if (!currentParkingData) return;
        const total = currentParkingData.totalSpots || 0,
            free = total - newOccupied,
            color = getOccupancyColor(newOccupied, total),
            percent = total > 0 ? Math.round((newOccupied / total) * 100) : 0;
        ['statTotal', 'statFree', 'statOccupied', 'currentOccupied'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.textContent = id === 'statTotal' ? total : (id === 'statFree' ? free : (id ===
                'statOccupied' ? newOccupied : newOccupied));
        });
        const progress = document.getElementById('progressFill');
        if (progress) { progress.style.width = percent + '%';
            progress.style.background = color; }
        const percentText = document.getElementById('occupancyPercentText');
        if (percentText) percentText.textContent = `Загруженность: ${percent}%`;
        currentParkingData.occupiedSpots = newOccupied;
    }
window.__parkNearOccupancyRequests =
    window.__parkNearOccupancyRequests || new Set();



// ============================================
// ДОМАШНИЕ АДРЕСА — POSTGRESQL
// ============================================
async function getHomeAddresses() {
    const profile = await requestUserProfile('GET');
    const addresses = profile.homeAddresses || {};
    return Array.isArray(addresses)
        ? Object.fromEntries(
            addresses.map((address, index) => [
                String(address.id || `address_${index}`),
                address
            ])
        )
        : addresses;
}
async function saveHomeAddresses(addresses) {
    await requestUserProfile('PATCH', {
        homeAddresses: addresses
    });
    if (currentUser) {
        currentUser.homeAddresses = addresses;
    }
    return addresses;
}
   

  function openAddressPicker() {
    if (!currentUser) {
        alert('Необходимо войти');
        return;
    }
    isAddressPickerOpen = true;
    const overlay = document.getElementById('addressPickerOverlay');
    if (!overlay) return;
    overlay.style.display = 'block';
    setTimeout(() => {
        const center = map?.getCenter?.() || [55.7558, 37.6173];
        if (!addressPickerMap) {
            addressPickerMap = new ymaps.Map('addressPickerMap', {
                center,
                zoom: 15,
                controls: ['zoomControl']
            });
            attachMapLayerSwitcher(addressPickerMap, document.getElementById('addressPickerMap'));
            addressPickerMap.events.add('click', e => {
                setAddressPickerCoords(e.get('coords'));
            });
            setAddressPickerCoords(center);
        } else {
            addressPickerMap.container.fitToViewport();
            addressPickerMap.setCenter(center, 15, { duration: 300 });
        }
    }, 100);
}
function setAddressPickerCoords(coords) {
    if (!Array.isArray(coords) || coords.length < 2) return;

    addressPickerCoords = [Number(coords[0]), Number(coords[1])];

    if (addressPickerPlacemark) {
        addressPickerPlacemark.geometry.setCoordinates(addressPickerCoords);
        return;
    }
    addressPickerPlacemark = new ymaps.Placemark(addressPickerCoords, {
        hintContent: 'Ваш адрес',
        balloonContent: 'Перетащите метку'
    }, {
        preset: 'islands#redHomeIcon',
        draggable: true
    });
    addressPickerMap.geoObjects.add(addressPickerPlacemark);

    addressPickerPlacemark.events.add('dragend', () => {
        const coords = addressPickerPlacemark.geometry.getCoordinates();
        addressPickerCoords = [Number(coords[0]), Number(coords[1])];
    });
}
    function cancelAddressPicker() {
        document.getElementById('addressPickerOverlay').style.display = 'none';
        isAddressPickerOpen = false;
        if (addressPickerPlacemark) {
            addressPickerMap.geoObjects.remove(addressPickerPlacemark);
            addressPickerPlacemark = null;
        }
        addressPickerCoords = null;
        pendingAddressData = null;
    }

    function saveAddressFromPicker() {
        if (!currentUser) { alert('Необходимо войти');
            cancelAddressPicker(); return; }
        if (!addressPickerCoords) { alert('Установите метку на карте'); return; }

        const saveBtn = document.querySelector('#addressPickerContainer .btn-primary');
        const origText = saveBtn.textContent;
        saveBtn.textContent = 'Обработка...';
        saveBtn.disabled = true;

        ymaps.geocode(addressPickerCoords, { kind: 'house', results: 1 })
            .then(res => {
                const geoObject = res.geoObjects.get(0);
                let addressText = '';
                let parsed = { region: '', city: '', street: '', houseNumber: '' };
                if (geoObject) {
                    addressText = geoObject.getAddressLine();
                    parsed = parseAddress(addressText);
                } else {
                    addressText =
                        `Точка (${addressPickerCoords[0].toFixed(6)}, ${addressPickerCoords[1].toFixed(6)})`;
                }

                pendingAddressData = {
                    address: addressText,
                    lat: addressPickerCoords[0],
                    lng: addressPickerCoords[1],
                    city: parsed.city,
                    street: parsed.street,
                    houseNumber: parsed.houseNumber
                };

                document.getElementById('addressPickerOverlay').style.display = 'none';
                document.getElementById('labelPickerOverlay').classList.add('active');
            })
            .catch(err => {
                console.error('Ошибка геокодирования:', err);
                pendingAddressData = {
                    address: `Точка (${addressPickerCoords[0].toFixed(6)}, ${addressPickerCoords[1].toFixed(6)})`,
                    lat: addressPickerCoords[0],
                    lng: addressPickerCoords[1],
                    city: '',
                    street: '',
                    houseNumber: ''
                };
                document.getElementById('addressPickerOverlay').style.display = 'none';
                document.getElementById('labelPickerOverlay').classList.add('active');
            })
            .finally(() => {
                saveBtn.textContent = origText;
                saveBtn.disabled = false;
            });
    }
    async function selectLabel(label) {
    if (!pendingAddressData || !currentUser) return;

    const data = pendingAddressData;

    try {
        const addresses = await getHomeAddresses();

        if (Object.keys(addresses).length >= 3) {
            alert('Максимум 3 адреса');
            cancelLabelPicker();
            return;
        }

        const addressId = (
            typeof crypto !== 'undefined' &&
            typeof crypto.randomUUID === 'function'
        )
            ? crypto.randomUUID()
            : `address_${Date.now()}_${Math.random().toString(36).slice(2)}`;

        addresses[addressId] = {
            name: label,
            label: label,
            address: data.address,
            lat: Number(data.lat),
            lng: Number(data.lng),
            city: data.city || '',
            street: data.street || '',
            houseNumber: data.houseNumber || '',
            timestamp: Date.now()
        };

        await saveHomeAddresses(addresses);

        cancelLabelPicker();
        alert('Адрес сохранён!');
        showPanel('favorites');

    } catch (error) {
        console.error('Ошибка сохранения адреса:', error);
        alert('Ошибка сохранения: ' + error.message);
        cancelLabelPicker();
    }
}
    function cancelLabelPicker() {
        document.getElementById('labelPickerOverlay').classList.remove('active');
        pendingAddressData = null;
    }
    
    // ===================== РЕДАКТОР АДРЕСА =====================
 
    function closeAddressEditor() {
        document.getElementById('addressEditorOverlay').classList.remove('active');
    }
  async function saveAddressChanges() {
    if (!currentUser) return;
    const addressId = document.getElementById('editAddrId').value;
    const label = document.getElementById('editAddrLabel').value;
    const city = document.getElementById('editAddrCity').value.trim();
    const street = document.getElementById('editAddrStreet').value.trim();
    const houseNumber = document.getElementById('editAddrHouse').value.trim();
    const fullAddress = [
        city,
        street,
        houseNumber ? `д. ${houseNumber}` : ''
    ].filter(Boolean).join(', ') || 'Адрес не указан';
    try {
        const addresses = await getHomeAddresses();
        if (!addresses[addressId]) {
            alert('Адрес не найден');
            return;
        }
        addresses[addressId] = {
            ...addresses[addressId],
            label,
            city,
            street,
            houseNumber,
            address: fullAddress
        };
        await saveHomeAddresses(addresses);
        closeAddressEditor();
        if (document.getElementById('panel')?.classList.contains('active')) {
            const content = document.getElementById('panelContent');
            loadUserData('favorites', content);
        }
    } catch (error) {
        console.error('Ошибка обновления адреса:', error);
        alert('Ошибка: ' + error.message);
    }
}
    

    // ===================== ПОИСК =====================
    function searchNearMe() {
    // Показываем индикатор загрузки в блоке "Рядом с вами"
    var container = document.getElementById('homeParkingList');
    if (container) {
        container.innerHTML = '<div class="loading-state"><div class="spinner"></div><p>Поиск парковок рядом...</p></div>';
    }

    getUserLocation().then(function(coords) {
        userLocationForSearch = coords;
        // Обновляем список на главной
        if (container) {
            showNearbyParkings(coords, 5);
        }
        // Также обновляем фильтр в поиске (если он открыт)
        if (document.getElementById('searchResults')) {
            nearbySearchFilter = { lat: coords.lat, lng: coords.lng, radius: 1000 };
            filterParkings();
        }
        // Обновляем слайдер радиуса (если есть)
        var radiusSlider = document.getElementById('radiusSlider');
        if (radiusSlider) {
            radiusSlider.value = 1;
            var radiusLabel = document.getElementById('radiusLabel');
            if (radiusLabel) radiusLabel.textContent = '1 км';
        }
    }).catch(function(err) {
        console.error('Ошибка геолокации:', err);
        alert('Не удалось определить ваше местоположение. Проверьте разрешения для геолокации в браузере.');
        // Если геолокация не удалась, показываем все парковки (без сортировки)
        if (container) {
            var allParkings = Object.values(parkingDataCache).filter(function(p) { return p.lat && p.lng; });
            renderParkingList(container, allParkings);
        }
    });
}

    function clearFilters() {
        nearbySearchFilter = {
            city: userCityPrefs.city || '',
            region: userCityPrefs.region || ''
        };
        userLocationForSearch = null;
        document.getElementById('searchInput').value = '';
        document.getElementById('radiusSlider').value = 1;
        document.getElementById('radiusLabel').textContent = '1 км';
        if (document.getElementById('showWithFreeOnly')) document.getElementById('showWithFreeOnly').checked = false;
        if (document.getElementById('sortSelect')) document.getElementById('sortSelect').value = 'name';
        filterParkings();
    }

    function renderSearchPanel(content) {
    const now = Date.now();
    const needRefresh = (now - lastDataRefresh > REFRESH_INTERVAL_MS) || lastDataRefresh === 0;
    if (needRefresh) {
        const searchInput = document.getElementById('searchInput');
        const sortSelect = document.getElementById('sortSelect');
        const radiusSlider = document.getElementById('radiusSlider');
        const freeOnlyCheck = document.getElementById('showWithFreeOnly');
        const savedSearch = searchInput ? searchInput.value : '';
        const savedSort = sortSelect ? sortSelect.value : 'name';
        const savedRadius = radiusSlider ? radiusSlider.value : '1';
        const savedFreeOnly = freeOnlyCheck ? freeOnlyCheck.checked : false;

        content.innerHTML = `
            <div class="loading-state">
                <div class="spinner"></div>
                <p>Обновление данных...</p>
            </div>
        `;

        // ✅ ИСПРАВЛЕНО: передаём currentCity
        loadAllParkings(currentCity).then(function() {
            renderSearchPanel(content, {
                searchQuery: savedSearch,
                sortBy: savedSort,
                radius: savedRadius,
                freeOnly: savedFreeOnly
            });
        }).catch(function() {
            renderSearchPanel(content, {
                searchQuery: savedSearch,
                sortBy: savedSort,
                radius: savedRadius,
                freeOnly: savedFreeOnly
            });
        });
        return;
    }

    var state = arguments[1] || {};
    var defaultCity = userCityPrefs.city || '';
    var searchQuery = state.searchQuery || '';
    var sortBy = state.sortBy || 'name';
    var radius = state.radius || '1';
    var freeOnly = state.freeOnly !== undefined ? state.freeOnly : false;

    var html = `
    <div class="search-bar">
        <input type="text" id="searchInput" placeholder="Улица, дом..." oninput="filterParkings()" value="${escapeHtml(searchQuery)}">
    </div>
    <div style="display:flex; gap:8px; margin-bottom:12px;">
        <button class="btn-secondary" style="flex:1;" onclick="searchNearMe()">
            ${window.pnIcon('mapPin', {size:18})}
            Рядом со мной
        </button>
        <button class="btn-outline" style="flex:1;" onclick="clearFilters()">↺ Сбросить</button>
    </div>
    <div style="position: relative; margin: 12px 0;">
        <div id="radiusTooltip" style="position: absolute; top: -24px; left: 50%; transform: translateX(-50%); background: var(--text-primary); color: var(--bg-primary); padding: 2px 8px; border-radius: 8px; font-size: 12px; display: none; white-space: nowrap;"></div>
        <div style="display: flex; align-items: center; gap: 10px;">
            <input type="range" id="radiusSlider" min="0.1" max="5" step="0.1" value="${radius}" style="flex:1;" oninput="updateRadiusLabel(); filterParkings();">
            <span id="radiusLabel" style="min-width: 40px;">${radius} км</span>
        </div>
        <div style="display: flex; gap: 8px; margin-top: 6px; justify-content: center;">
            <button class="preset-btn" onclick="setRadiusPreset(0.5)">500 м</button>
            <button class="preset-btn" onclick="setRadiusPreset(1)">1 км</button>
            <button class="preset-btn" onclick="setRadiusPreset(2)">2 км</button>
            <button class="preset-btn" onclick="setRadiusPreset(5)">5 км</button>
        </div>
    </div>
    <div class="theme-toggle-row" style="margin-top: 12px; justify-content: space-between;">
        <div class="theme-toggle-label" style="font-size: 14px;">Только свободные</div>
        <label class="theme-switch">
            <input type="checkbox" id="showWithFreeOnly" onchange="filterParkings()" ${freeOnly ? 'checked' : ''}>
            <span class="theme-slider"></span>
        </label>
    </div>
    <div style="margin-top: 8px;">
        <label style="font-size:13px; color:var(--text-secondary);">Сортировка:</label>
        <select id="sortSelect" class="input-field" onchange="filterParkings()" style="margin-top:4px;">
            <option value="name" ${sortBy === 'name' ? 'selected' : ''}>По названию</option>
            <option value="free" ${sortBy === 'free' ? 'selected' : ''}>По возрастанию свободных мест</option>
            <option value="distance" ${sortBy === 'distance' ? 'selected' : ''}>По расстоянию (если известна геопозиция)</option>
        </select>
    </div>
    <div id="searchResults" class="list-container">
        <p style="color:var(--text-secondary); text-align:center;">Введите улицу для поиска</p>
    </div>
    `;
    content.innerHTML = html;

    getUserLocation().then(function(coords) { userLocationForSearch = coords; }).catch(function() { userLocationForSearch = null; });
    filterParkings();

    setTimeout(function() {
        var slider = document.getElementById('radiusSlider');
        if (slider) {
            slider.addEventListener('pointerdown', function() {
                var tooltip = document.getElementById('radiusTooltip');
                if (tooltip) tooltip.style.display = 'block';
            });
            slider.addEventListener('pointerup', function() {
                setTimeout(function() {
                    var tooltip = document.getElementById('radiusTooltip');
                    if (tooltip) tooltip.style.display = 'none';
                }, 800);
            });
        }
    }, 100);

    var freeToggle = document.getElementById('showWithFreeOnly');
    if (freeToggle) {
        freeToggle.addEventListener('change', function() {
            setTimeout(filterParkings, 50);
        });
    }

    var radiusLabel = document.getElementById('radiusLabel');
    if (radiusLabel) {
        radiusLabel.textContent = radius + ' км';
    }
}
    function openCityPicker() {
        const overlay = document.getElementById('cityPickerOverlay');
        if (!overlay) return;
        overlay.style.display = 'flex';

        const regionSelect = document.getElementById('cityPickerRegion');
        if (regionSelect) {
            regionSelect.innerHTML = '<option value="">Выберите регион</option>';
            Object.keys(regionsData).sort().forEach(r => {
                const opt = document.createElement('option');
                opt.value = r;
                opt.textContent = r;
                if (r === mapCity?.region) opt.selected = true;
                regionSelect.appendChild(opt);
            });
            updateCityPickerCities();
        }
    }
    function closeCityPicker() {
        const overlay = document.getElementById('cityPickerOverlay');
        if (overlay) {
            overlay.style.display = 'none';
        }
    }
    function updateCityPickerCities() {
        const region = document.getElementById('cityPickerRegion')?.value;
        const citySelect = document.getElementById('cityPickerCity');
        if (!citySelect) return;
        citySelect.innerHTML = '<option value="">Выберите город</option>';
        if (region && regionsData[region]) {
            regionsData[region].forEach(city => {
                const opt = document.createElement('option');
                opt.value = city;
                opt.textContent = city;
                if (city === currentCity) opt.selected = true;
                citySelect.appendChild(opt);
            });
        }
    }
async function applyCityFromPicker() {
    const regionSelect = document.getElementById('cityPickerRegion');
    const citySelect = document.getElementById('cityPickerCity');
    const region = regionSelect?.value?.trim() || '';
    const city = citySelect?.value?.trim() || '';
    if (!region || !city) {
        alert('Выберите регион и город');
        return;
    }
    try {
        // Сначала сохраняем выбор в профиле авторизованного пользователя.
        if (currentUser) {
            await requestUserProfile('PATCH', {
                cityPreferences: {
                    region,
                    city
                }
            });
        }
        // Обновляем настройки города приложения.
        userCityPrefs = {
            ...userCityPrefs,
            region,
            city
        };
        currentCity = city;
        mapCity = {
            region,
            city
        };
        // Сохраняем выбор локально.
        localStorage.setItem(
            'parknear_city',
            JSON.stringify({ region, city })
        );
        localStorage.setItem('selectedCity', city);
        localStorage.setItem(
            'parknear_map_city',
            JSON.stringify({ region, city })
        );
        // Сбрасываем координаты предыдущего города.
        cityCoords = null;
        localStorage.removeItem('parknear_map_city_coords');
        // Обновляем отображение и закрываем окно выбора.
        updateCityDisplay();
        closeCityPicker();
        // Получаем координаты выбранного города.
        const coords = getCityCoordinates(city);
        if (coords) {
            cityCoords = {
                lat: coords[0],
                lng: coords[1]
            };
            localStorage.setItem(
                'parknear_map_city_coords',
                JSON.stringify(cityCoords)
            );
            if (map) {
                map.setCenter(coords, 12, {
                    duration: 500
                });
            }
        } else if (
            typeof ymaps !== 'undefined' &&
            ymaps.geocode
        ) {
            const result = await ymaps.geocode(
                `${region}, ${city}`,
                { results: 1 }
            );
            const geo = result.geoObjects.get(0);
            if (geo) {
                const coordinates = geo.geometry.getCoordinates();
                cityCoords = {
                    lat: coordinates[0],
                    lng: coordinates[1]
                };
                localStorage.setItem(
                    'parknear_map_city_coords',
                    JSON.stringify(cityCoords)
                );
                if (map) {
                    map.setCenter(coordinates, 12, {
                        duration: 500
                    });
                }
            } else {
                console.warn(
                    'Не удалось определить координаты города:',
                    city
                );
            }
        }
        // Загружаем парковки выбранного города.
        if (typeof window.loadAllParkings === 'function') {
            await window.loadAllParkings(city, true);
        }
        console.log('Город пользователя сохранён:', city);
    } catch (error) {
        console.error('Ошибка сохранения выбранного города:', error);
        alert(
            'Не удалось сохранить город. ' +
            (error.message || 'Попробуйте ещё раз.')
        );
    }
}
function getCityCoordinates(city) {
    if (cityCoords && cityCoords.lat && cityCoords.lng) {
        return [cityCoords.lat, cityCoords.lng];
    }
    const coordsMap = {
        'Москва': [55.7558, 37.6173],
        'Санкт-Петербург': [59.9343, 30.3351],
        'Новосибирск': [55.0302, 82.9204],
        'Екатеринбург': [56.8389, 60.6057],
        'Казань': [55.8304, 49.0661],
        'Нижний Новгород': [56.2965, 43.9361],
        'Челябинск': [55.1602, 61.4026],
        'Омск': [54.9885, 73.3242],
        'Самара': [53.1959, 50.1008],
        'Ростов-на-Дону': [47.2221, 39.7203],
        'Уфа': [54.7351, 55.9587],
        'Красноярск': [56.0106, 92.8526],
        'Пермь': [58.0104, 56.2294],
        'Воронеж': [51.6606, 39.2003],
        'Волгоград': [48.7071, 44.5169],
        'Краснодар': [45.0355, 38.9753],
        'Саратов': [51.5336, 46.0342],
        'Тюмень': [57.1522, 65.5412],
        'Тольятти': [53.5078, 49.4204],
        'Ижевск': [56.8528, 53.2115],
        'Барнаул': [53.3561, 83.7898],
        'Ульяновск': [54.3179, 48.4024],
        'Иркутск': [52.2864, 104.2807],
        'Хабаровск': [48.4802, 135.0719],
        'Владивосток': [43.1152, 131.8855],
        'Якутск': [62.0276, 129.7323],
        'Севастополь': [44.6167, 33.5254],
        'Симферополь': [44.9484, 34.1003],
    };
    return coordsMap[city] || null;
}


    function updateCityDisplay() {
    const cityName = currentCity || userCityPrefs.city || mapCity?.city || 'Не указан';
    const displayEl = document.getElementById('cityDisplayName');
    if (displayEl) displayEl.textContent = cityName;
}
// Восстанавливаем город в плашке при запуске приложения
function restoreCityDisplay() {
    const savedCity = localStorage.getItem('selectedCity');
    if (savedCity) {
        currentCity = savedCity;
    }
    updateCityDisplay();
}
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', restoreCityDisplay);
} else {
    restoreCityDisplay();
}
    

    function updateRadiusLabel() {
        const slider = document.getElementById('radiusSlider');
        if (!slider) return;
        const val = parseFloat(slider.value);
        document.getElementById('radiusLabel').textContent = val + ' км';

        const tooltip = document.getElementById('radiusTooltip');
        if (tooltip) {
            tooltip.textContent = val + ' км';
            tooltip.style.display = 'block';
        }

        if (userLocationForSearch) {
            nearbySearchFilter = { lat: userLocationForSearch.lat, lng: userLocationForSearch.lng, radius: val *
                    1000 };
        }
    }

    function setRadiusPreset(km) {
        const slider = document.getElementById('radiusSlider');
        if (!slider) return;
        slider.value = km;
        updateRadiusLabel();
        filterParkings();
    }

    
    function filterParkings() {
    var searchInput = document.getElementById('searchInput');
    var query = searchInput ? searchInput.value.trim().toLowerCase() : '';
    var resultsContainer = document.getElementById('searchResults');
    if (!resultsContainer) return;
        var filterRegion = (nearbySearchFilter ? nearbySearchFilter.region : '') || (mapCity ? mapCity.region : '') || userCityPrefs.region || '';
        var filterCity = (nearbySearchFilter ? nearbySearchFilter.city : '') || (mapCity ? mapCity.city : '') || userCityPrefs.city || currentCity || '';
        var parkings = Object.entries(parkingDataCache).map(function(entry) {
    return { id: entry[0], ...entry[1] };
});
        var hasNearbyFilter = nearbySearchFilter && nearbySearchFilter.lat != null && nearbySearchFilter.lng != null;
if (filterCity) {
    var normalizedFilterCity = normalizeCity(filterCity);
    parkings = parkings.filter(function(p) {
        return normalizeCity(getParkingCity(p)) === normalizedFilterCity;
    });
}
if (filterRegion) {
    var normalizedFilterRegion = normalizeCity(filterRegion);
    parkings = parkings.filter(function(p) {
        return normalizeCity(p.region) === normalizedFilterRegion;
    });
}
   if (query) {
    var normalizedQuery = normalizeStreet(query);
    parkings = parkings.filter(function(p) {
        var searchable = [
            p.name,
            p.address,
            p.street,
            p.addressStreet,
            p.houseNumber,
            p.house
        ].map(function(value) {
            return normalizeStreet(value);
        });
        return searchable.some(function(value) {
            return value.includes(normalizedQuery);
        });
    });
}
   if (hasNearbyFilter) {
    var lat = Number(nearbySearchFilter.lat);
    var lng = Number(nearbySearchFilter.lng);
    var radius = Number(nearbySearchFilter.radius);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(radius) || radius <= 0) {
        parkings = [];
    } else {
        parkings = parkings.filter(function(p) {
            if (p.lat == null || p.lng == null || p.lat === '' || p.lng === '') return false;
            var parkingLat = Number(p.lat);
            var parkingLng = Number(p.lng);
            if (!Number.isFinite(parkingLat) || !Number.isFinite(parkingLng)) return false;
            var dist = getDistanceInMeters(lat, lng, parkingLat, parkingLng);
            return Number.isFinite(dist) && dist <= radius;
        });
    }
}
    var freeOnlyCheck = document.getElementById('showWithFreeOnly');
    var showFreeOnly = freeOnlyCheck ? freeOnlyCheck.checked : false;
    if (showFreeOnly) {
        parkings = parkings.filter(function(p) {
            return (p.totalSpots - (p.occupiedSpots || 0)) > 0;
        });
    }
    var sortSelect = document.getElementById('sortSelect');
    var sortBy = sortSelect ? sortSelect.value : 'name';
    switch (sortBy) {
        case 'free':
            parkings.sort(function(a, b) {
                return (a.totalSpots - (a.occupiedSpots || 0)) - (b.totalSpots - (b.occupiedSpots || 0));
            });
            break;
        case 'distance':
            if (userLocationForSearch) {
                parkings.sort(function(a, b) {
                    var distA = getDistanceInMeters(userLocationForSearch.lat, userLocationForSearch.lng, a.lat, a.lng);
                    var distB = getDistanceInMeters(userLocationForSearch.lat, userLocationForSearch.lng, b.lat, b.lng);
                    return distA - distB;
                });
            }
            break;
        default:
            parkings.sort(function(a, b) {
                return (a.name || '').localeCompare(b.name || '');
            });
    }
    var html = '';
    if (parkings.length === 0) {
        html = '<div class="empty-state"><p>Ничего не найдено' +
            (filterCity ? ' в ' + escapeHtml(filterCity) : '') +
            '</p>' +
            (filterCity
                ? '<p style="font-size:13px; margin-top:8px;">Попробуйте изменить город в настройках</p>'
                : '') +
            '</div>';
    } else {
        var grouped = {};
        parkings.forEach(function(p) {
            var key = String(p.street || p.name || 'Без названия').trim();
            if (!grouped[key]) grouped[key] = [];
            grouped[key].push(p);
        });
        html = '<div class="list-container">';
        for (var street in grouped) {
            if (Object.prototype.hasOwnProperty.call(grouped, street)) {
                var items = grouped[street];
                html += '<div class="group-header" onclick="toggleGroup(this)">' +
                    '<span class="group-icon">▼</span>' +
                    '<span>' + escapeHtml(street) + ' (' + items.length + ')</span>' +
                    '</div>';
                html += '<div class="group-items">';
                items.forEach(function(p) {
                    var free = Number(p.totalSpots) -
                        (Number(p.occupiedSpots) || 0);
                    var isAuthor = currentUser &&
                        String(currentUser.id) === String(p.authorId);
                    var subtitle = '';
                    if (
                        userLocationForSearch &&
                        Number.isFinite(Number(p.lat)) &&
                        Number.isFinite(Number(p.lng))
                    ) {
                        var dist = getDistanceInMeters(
                            userLocationForSearch.lat,
                            userLocationForSearch.lng,
                            Number(p.lat),
                            Number(p.lng)
                        );
                        subtitle = dist < 1000
                            ? Math.round(dist) + ' м от вас'
                            : (dist / 1000).toFixed(1) + ' км от вас';
                    } else {
                        subtitle = p.address ||
                            (p.lat ? p.lat + ', ' + p.lng : '');
                    }
                    subtitle += ' · Свободно: ' +
                        free + '/' + p.totalSpots;
                    var parkingId = String(p.id ?? '');
                    var lat = Number(p.lat);
                    var lng = Number(p.lng);

                    html += '<div class="swipe-container">' +
                        '<div class="swipe-item" ' +
                        'data-action="focus-parking" ' +
                        'data-parking-id="' + escapeHtml(parkingId) + '" ' +
                        'data-lat="' + (Number.isFinite(lat) ? lat : '') + '" ' +
                        'data-lng="' + (Number.isFinite(lng) ? lng : '') + '">' +
                        '<span class="occupancy-dot" style="background: ' +
                        getOccupancyDotColor(free, p.totalSpots) + ';"></span>' +
                        '<div class="list-info">' +
                        '<div class="list-title">' +
                        escapeHtml(p.name || 'Без названия') +
                        '</div>' +
                        '<div class="list-subtitle">' +
                        escapeHtml(subtitle) +
                        '</div>' +
                        '</div>' +
                        '</div>' +
                        (isAuthor
                            ? '<div class="swipe-delete" data-action="delete-parking" data-parking-id="' +
                                escapeHtml(parkingId) +
                                '">Удалить</div>'
                            : '') +
                        '</div>';
                });
                html += '</div>';
            }
        }
        html += '</div>';
    }
    resultsContainer.innerHTML = html;
    resultsContainer.querySelectorAll(
        '[data-action="focus-parking"]'
    ).forEach(function(element) {
        element.addEventListener('click', function() {
            var lat = Number(this.dataset.lat);
            var lng = Number(this.dataset.lng);
            var id = this.dataset.parkingId;
            if (
                id &&
                Number.isFinite(lat) &&
                Number.isFinite(lng)
            ) {
                focusMap(lat, lng, id);
            }
        });
    });
    resultsContainer.querySelectorAll(
        '[data-action="delete-parking"]'
    ).forEach(function(element) {
        element.addEventListener('click', function(event) {
            event.stopPropagation();

            var id = this.dataset.parkingId;
            if (id) deleteParking(id);
        });
    });
    attachSwipeToContainers(resultsContainer);
}
function focusMap(lat, lng, parkingId) {

    // Запоминаем вкладку, с которой открывается парковка
    const panel = document.getElementById('panel');
    const panelTitle = document.getElementById('panelTitle');

    if (panel && panel.classList.contains('active')) {
        const title = panelTitle?.textContent;

        const returnTabs = {
            'Главная': 'home',
            'Профиль': 'profile',
            'Избранное': 'favorites',
            'Поиск': 'search',
            'Моя машина': 'mycar'
        };

        parkingCardReturnPanel = returnTabs[title] || 'home';

        // Закрываем боковую панель, но сохраняем вкладку для возврата
        panel.classList.remove('active');

        const donateBtn = document.getElementById('donateBtn');
        if (donateBtn) donateBtn.style.display = 'flex';

        document.querySelectorAll('.tab').forEach(t => {
            t.classList.remove('active');
        });
    } else {
        parkingCardReturnPanel = null;
    }

    closeCenterSheet();

    setTimeout(function() {
        if (!map) return;

        const data = parkingDataCache[parkingId];
        const marker = mapMarkers[parkingId];

        if (marker) {
            const polygon = marker.properties.get('polygon');

            if (activePolygon && activePolygon !== polygon) {
                activePolygon.options.set('visible', false);
            }
            if (polygon) {
                activePolygon = polygon;

                polygon.options.set({
                    visible: true,
                    zIndex: 1000
                });
                const bounds = polygon.geometry.getBounds();
                if (bounds) {
                    map.setBounds(bounds, {
                        checkZoomRange: true,
                        zoomMargin: [40, 40, 280, 40],
                        duration: 350
                    });
                }
            } else {
                map.setCenter(
                    [Number(lat), Number(lng)],
                    18,
                    { duration: 350, checkZoomRange: true }
                );
            }
        } else {
            map.setCenter(
                [Number(lat), Number(lng)],
                18,
                { duration: 350, checkZoomRange: true }
            );
        }
        if (data) {
            openCenterSheet(parkingId, data);
        }
    }, 350);
}
    
// ===================== ФИЛЬТР И ГРУППИРОВКА ПАРКОВОК =====================

function normalizeCity(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/\s+/g, ' ');
}

function normalizeStreet(value) {
    return String(value || '')
        .trim()
        .toLowerCase()
        .replace(/ё/g, 'е')
        .replace(/\s+/g, ' ');
}
function getParkingCity(parking) {
    if (!parking || typeof parking !== 'object') return '';
    const candidates = [parking.city, parking.addressCity, parking.regionCity];
    for (const value of candidates) {
        const city = String(value || '').trim();
        if (city) return city;
    }
    return '';
}
function getParkingStreet(parking) {
    return parking?.street ||
           parking?.addressStreet ||
           '';
}

function filterParkingsByCurrentCity(parkings) {
    const list = Array.isArray(parkings)
        ? parkings
        : Object.values(parkings || {});
    if (!currentCity) return list;
    const selectedCity = normalizeCity(currentCity);
    return list.filter(parking => {
        const parkingCity = normalizeCity(getParkingCity(parking));
        return parkingCity === selectedCity;
    });
}
function groupParkingsByNameAndStreet(parkings) {
    const groups = new Map();
    parkings.forEach(parking => {
        const name = String(parking?.name || 'Без названия').trim();
        const street = getParkingStreet(parking).trim();
        const key =
            `${normalizeCity(name)}|${normalizeStreet(street)}`;
        if (!groups.has(key)) {
            groups.set(key, {
                id: `group_${key}`,
                name,
                street,
                parkings: [],
                totalSpots: 0,
                occupiedSpots: 0,
                freeSpots: 0
            });
        }
        const group = groups.get(key);
        group.parkings.push(parking);
        const total = Number(parking?.totalSpots) || 0;
        const occupied = Math.min(
            Number(parking?.occupiedSpots) || 0,
            total
        );
        group.totalSpots += total;
        group.occupiedSpots += occupied;
        group.freeSpots += Math.max(0, total - occupied);
    });
    return Array.from(groups.values());
}
// ---- Вспомогательные функции для настроек инлайн ----


    
async function loadUserData(type, content) {
    if (!currentUser || !content) return;

    const token = localStorage.getItem('parkNearSessionToken');

    if (!token) {
        content.innerHTML =
            '<div class="empty-state">Необходимо войти в аккаунт</div>';
        return;
    }
    content.innerHTML =
        '<div class="loading-state">Загрузка...</div>';
    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/users/me/profile`,
            {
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
                result.error || 'Не удалось загрузить профиль'
            );
        }
        const profile = result.profile || {};
        currentUser.car = profile.car || {};
        currentUser.nickname = profile.nickname || '';
        currentUser.parkingSettings = profile.parkingSettings || {};
        userCityPrefs = profile.cityPreferences || userCityPrefs || {};

        if (type === 'favorites') {
            // Избранное будет подключено к PostgreSQL
            // на третьем этапе миграции.
            if (typeof loadFavoritesInline === 'function') {
                await loadFavoritesInline(true);
            }
            return;
        }
        content.innerHTML = '';
        if (type === 'profile') {
            renderProfile(content);
            return;
        }
        if (type === 'settings') {
            renderSettingsInline();
            return;
        }
        console.warn('Неизвестный тип пользовательских данных:', type);
    } catch (error) {
        console.error('Ошибка загрузки данных пользователя:', error);
        content.innerHTML =
            `<div class="empty-state">${escapeHtml(error.message)}</div>`;
    }
}
    // ===================== UI КОНТРОЛЛЕРЫ =====================
    function attachSwipeToContainers(container) {
        container.querySelectorAll('.swipe-container').forEach(cnt => {
            const item = cnt.querySelector('.swipe-item');
            if (!item) return;
            let startX = 0,
                curX = 0,
                dragging = false;
            item.addEventListener('touchstart', e => {
                startX = e.touches[0].clientX;
                dragging = true;
                item.style.transition = 'none';
            });
            item.addEventListener('touchmove', e => {
                if (!dragging) return;
                curX = e.touches[0].clientX - startX;
                if (curX < 0) item.style.transform = `translateX(${Math.max(curX, -80)}px)`;
            });
            item.addEventListener('touchend', () => {
                dragging = false;
                item.style.transition = 'transform 0.2s';
                if (curX < -40) item.style.transform = 'translateX(-80px)';
                else item.style.transform = 'translateX(0)';
                curX = 0;
            });
            const deleteBtn = cnt.querySelector('.swipe-delete');
            if (deleteBtn) {
                deleteBtn.addEventListener('click', () => {
                    item.style.transform = 'translateX(0)';
                });
            }
        });
    }

function showPanel(type, keepFilter = false) {
    homePanelRenderVersion++;
    // При переходе на другую вкладку закрываем карточку
    const sheet = document.getElementById('centerSheet');

    if (sheet && sheet.classList.contains('active')) {
        closeCenterSheet();
    }

    parkingCardReturnPanel = null;

    const donateBtn = document.getElementById('donateBtn');

    if (donateBtn) {
        donateBtn.style.display = 'none';
    }

    if (type === 'search' && !keepFilter) {
        nearbySearchFilter = null;
    }

    document.getElementById('panel').classList.add('active');

    const content = document.getElementById('panelContent');

    const titles = {
        profile: 'Профиль',
        favorites: 'Избранное',
        search: 'Поиск',
        home: 'Главная',
        mycar: 'Моя машина',
        tutorials: 'Обучение ParkNear'
    };

    document.getElementById('panelTitle').textContent =
        titles[type] || 'Главная';

    switch (type) {
        case 'profile':
            renderProfile(content);
            break;

        case 'tutorials':
            if (typeof renderTutorialsPanel === 'function') renderTutorialsPanel(content);
            break;

        case 'favorites':
            renderFavorites(content);
            break;
        case 'search':
            renderSearchPanel(content);
            break;
        case 'mycar':
            if (typeof renderMyCarPanel === 'function') {
                renderMyCarPanel(content);
            } else {
                content.innerHTML =
                    '<div class="empty-state"><p>Функция "Моя машина" ещё не добавлена</p></div>';
            }
            break;

        default:
            renderHomePanel(content);
    }
    document.querySelectorAll('.tab').forEach(t => {
        t.classList.remove('active');
    });
    const tabIndex = {
        home: 0,
        search: 1,
        favorites: 2,
        profile: 3,
        mycar: 1,
        tutorials: 3
    };
    const idx = tabIndex[type] !== undefined
        ? tabIndex[type]
        : 0;
    const tabs = document.querySelectorAll('.tab');
    if (tabs[idx]) {
        tabs[idx].classList.add('active');
    }
}
    function toggleGroup(header) {
        const items = header.nextElementSibling;
        if (items) {
            items.style.display = items.style.display === 'none' ? 'block' : 'none';
            header.classList.toggle('collapsed');
        }
    }
    function closePanel() {
    nearbySearchFilter = null;
    if (isAddressPickerOpen) cancelAddressPicker();
    closeCenterSheet();
    closeRoute();
    document.getElementById('panel').classList.remove('active');
   // Показываем кнопку доната при возврате на карту
    const donateBtn = document.getElementById('donateBtn');
    if (donateBtn) {
    donateBtn.style.display = 'flex';
}
    currentParkingId = null;
    currentParkingData = null;
    // Если мы редактируем полигон существующей парковки – сбрасываем
    if (editingPolygon) {
        map.geoObjects.remove(editingPolygon);
        editingPolygon = null;
        document.getElementById('addBtn').classList.remove('drawing');
        document.getElementById('addBtn').textContent = '+';
        isDrawingMode = false;
        const c = document.getElementById('drawingControls');
        if (c) c.remove();
    }
    // ⚠️ НЕ УДАЛЯЕМ drawingControls для нового рисования
    // Они остаются на карте, чтобы пользователь мог продолжить
    if (clickTimeout) {
        clearTimeout(clickTimeout);
        clickTimeout = null;
    }
    lastClickParkingId = null;
    lastClickTime = 0;
    resetHighlightedParkings();
}
   function showMap() {
    closePanel();
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab')[1].classList.add('active');
}
    function resetHighlightedParkings() {
        Object.keys(highlightedParkings).forEach(id => {
            if (mapMarkers[id]) {
                const orig = highlightedParkings[id];
                if (orig.fillColor) mapMarkers[id].options.set({ fillColor: orig.fillColor, strokeColor: orig
                        .strokeColor });
                else if (orig.preset) mapMarkers[id].options.set('preset', orig.preset);
            }
        });
        highlightedParkings = {};
    }
    // ===================== АУТЕНТИФИКАЦИЯ =====================
   
async function continueAsGuest() {
    const guestButton = document.querySelector('.guest-btn');
    if (guestButton) {
        guestButton.disabled = true;
        guestButton.textContent = 'Выполняется вход...';
    }
    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/auth/guest`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({})
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(
                result.error || 'Не удалось войти как гость'
            );
        }
        if (!result.sessionToken || !result.user) {
            throw new Error(
                'Сервер вернул неполные данные гостя'
            );
        }
        const user = {
            id: result.user.id,
            username: 'guest',
            firstName: 'Гость',
            photoUrl: '',
            isGuest: true
        };
        // Сохраняем серверную сессию.
        localStorage.setItem(
            'parkNearSessionToken',
            result.sessionToken
        );
        if (result.expiresAt) {
            localStorage.setItem(
                'parkNearSessionExpiresAt',
                result.expiresAt
            );
        }
        // Сохраняем профиль гостя.
        currentUser = user;
        window.currentUser = user;
        if (typeof window.refreshPushOptInBanner === 'function') {
            window.refreshPushOptInBanner();
        }
        localStorage.setItem(
            'tgUser',
            JSON.stringify(user)
        );
        localStorage.setItem(
            'parknear_guest_id',
            user.id
        );
        hideAuthScreen();
        showPanel('home');
        showOnboarding();
        console.log(
            'Гостевой вход через PostgreSQL выполнен:',
            user.id
        );
        if (typeof showToast === 'function') {
            showToast('Вы вошли как гость', 3000);
        }
    } catch (error) {
        console.error(
            'Ошибка гостевого входа:',
            error
        );
        alert(
            'Не удалось войти как гость: ' +
            (error.message || 'Ошибка соединения')
        );
    } finally {
        if (guestButton) {
            guestButton.disabled = false;
            guestButton.textContent = 'Продолжить как гость';
        }
    }
}
    function logout() {
        localStorage.removeItem('tgUser');
        currentUser = null;
        showAuthScreen();
    }
async function deleteAccount() {
    if (!currentUser || currentUser.id.startsWith('guest_')) {
        alert('Гостевой аккаунт нельзя удалить');
        return;
    }
    if (typeof window.getLocalActiveParking === 'function' && window.getLocalActiveParking()) {
        alert('Перед удалением аккаунта необходимо завершить активную парковку.');
        return;
    }
    if (!confirm('Безвозвратно удалить аккаунт, созданные вами парковки и все связанные данные?')) return;
    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) {
        alert('Не найдена сессия пользователя. Войдите в аккаунт заново.');
        return;
    }
    try {
        const response = await fetch(`${window.PARKNEAR_API_URL}/api/users/me/account`, {
            method: 'DELETE',
            headers: {
                'Authorization': `Bearer ${token}`
            }
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось удалить аккаунт');
        }
        localStorage.removeItem('parkNearSessionToken');
        localStorage.removeItem('parkNearSessionExpiresAt');
        localStorage.removeItem('tgUser');
        localStorage.removeItem('parknear_guest_id');
        currentUser = null;
        window.currentUser = null;
        window.isOfflineSession = false;
        if (typeof window.clearLocalActiveParking === 'function') {
            window.clearLocalActiveParking();
        }
        showAuthScreen();
        alert(`Аккаунт и созданные вами парковки удалены. Удалено парковок: ${result.deletedParkings || 0}.`);
    } catch (error) {
        console.error('Ошибка удаления аккаунта:', error);
        alert(error.message || 'Не удалось удалить аккаунт. Проверьте подключение.');
    }
}
function showAuthScreen() {
    const overlay = document.getElementById('authOverlay');
    if (overlay) {
        overlay.style.display = 'flex';
        // Сбрасываем анимацию, если она была
        overlay.style.opacity = '1';
        overlay.style.pointerEvents = 'auto';
    } else {
        console.error('Элемент #authOverlay не найден в DOM');
        // Создаём оверлей на лету (запасной вариант)
        createAuthScreenFallback();
    }
}
// Скрывает экран входа
function hideAuthScreen() {
    const overlay = document.getElementById('authOverlay');
    if (overlay) {
        overlay.style.display = 'none';
    }
}
function createAuthScreenFallback() {
    // Удаляем старый, если есть
    const old = document.getElementById('authOverlay');
    if (old) old.remove();
    const overlay = document.createElement('div');
    overlay.id = 'authOverlay';
    overlay.style.cssText = `
        display: flex;
        position: fixed;
        top: 0; left: 0; right: 0; bottom: 0;
        background: var(--overlay-bg, rgba(14,41,49,0.8));
        z-index: 6000;
        align-items: center;
        justify-content: center;
        flex-direction: column;
        padding: 20px;
    `;
    overlay.innerHTML = `
        <div style="background: var(--bg-secondary, #fff); border-radius: 24px; padding: 30px 20px; width: 90%; max-width: 380px; text-align: center; box-shadow: 0 20px 40px rgba(0,0,0,0.4); position: relative;">
            <button onclick="closeAuthScreen()" style="position:absolute; top:12px; right:16px; background:none; border:none; font-size:24px; color:var(--text-secondary, #888); cursor:pointer; line-height:1; padding:4px; z-index:10;">✕</button>
           <div style="margin-bottom:12px;">
                ${window.pnIcon('car', {size:48})}
            </div>
            <h2 style="margin:0 0 8px; font-size:22px; font-weight:700;">Добро пожаловать в ParkNear</h2>
           <p style="color:var(--text-secondary, #666); margin-bottom:20px; font-size:15px;">
            Войдите через Яндекс или продолжите как гость,
                чтобы сохранять парковки, город и настройки.
            </p>
                       <button
                type="button"
                onclick="startYandexLogin()"
                style="
                    width:100%;
                    padding:15px;
                    margin-bottom:12px;
                    border:0;
                    border-radius:12px;
                    background:#FCE000;
                    color:#111;
                    font-size:16px;
                    font-weight:600;
                    cursor:pointer;
                "
            >
                <span style="font-weight:800; margin-right:8px;">Я</span>
                Войти через Яндекс
            </button>
            <div style="margin:12px 0; color:var(--text-secondary, #666); font-size:14px;">— или —</div>
            <button class="guest-btn" onclick="continueAsGuest()" style="width:100%; padding:16px; border-radius:14px; border:none; font-size:16px; font-weight:600; cursor:pointer; background:var(--bg-secondary, #fff); color:var(--accent, #007AFF); border:1px solid var(--accent, #007AFF);">Продолжить как гость</button>
        </div>
    `;
    document.body.appendChild(overlay);
    document.getElementById('authOverlay').style.display = 'flex';
}
 
// ===================== НАСТРОЙКИ =====================
function syncThemeToggles() {
    const isDark = document.body.classList.contains('dark-theme');
    const toggle1 = document.getElementById('settingsThemeToggle');
    const toggle2 = document.getElementById('settingsThemeToggleInline');
    if (toggle1) toggle1.checked = isDark;
    if (toggle2) toggle2.checked = isDark;
}
function clearLegacyMapColorFilter() {
    const mapEl = document.getElementById('map');
    if (mapEl) mapEl.style.removeProperty('filter');

    const legacyMapStyle = document.getElementById('dark-map-style');
    if (legacyMapStyle) legacyMapStyle.remove();
}
function toggleTheme() {
    const isDark = document.body.classList.toggle('dark-theme');
    localStorage.setItem('darkTheme', isDark ? '1' : '0');
    syncSystemChromeTheme();
    // Тема интерфейса не должна менять цвета подложки Яндекс Карт.
    clearLegacyMapColorFilter();

    const tabBar = document.querySelector('.tabBar');
    if (tabBar) tabBar.style.background = '';
    syncThemeToggles();
}
function updateMapTheme() {
    // Смена слоя карты также не должна включать цветовые фильтры.
    clearLegacyMapColorFilter();
}
    function showToast(message, duration = 3000) {
        const toast = document.getElementById('toast');
        if (!toast) return;
        toast.textContent = message;
        toast.style.opacity = '1';
        toast.style.transform = 'translateX(-50%) translateY(0)';
        clearTimeout(toast._hideTimer);
        toast._hideTimer = setTimeout(() => {
            toast.style.opacity = '0';
            toast.style.transform = 'translateX(-50%) translateY(-20px)';
        }, duration);
    }
function renderHomePanel(content) {
    if (!content) {
        content = document.getElementById('panelContent');
        if (!content) {
            console.error('renderHomePanel: контейнер panelContent не найден');
            return;
        }
    }

    const renderVersion = homePanelRenderVersion;
    const isCurrentHome = () =>
        renderVersion === homePanelRenderVersion &&
        document.getElementById('panel')?.classList.contains('active') &&
        document.getElementById('panelTitle')?.textContent === 'Главная';

    const parkingLoader =
        typeof window.loadAllParkings === 'function'
            ? window.loadAllParkings
            : typeof loadAllParkings === 'function'
                ? loadAllParkings
                : null;

    if (!parkingLoader || typeof renderHomeContent !== 'function') {
        content.innerHTML = '<div class="empty-state"><p>Не удалось открыть главную. Попробуйте обновить приложение.</p></div>';
        console.error('Функции главной страницы недоступны');
        return;
    }

    // Сначала используем кэш в памяти, затем последний сохранённый снимок.
    let cacheData = Object.keys(parkingDataCache).length
        ? parkingDataCache
        : null;

    if (!cacheData) {
        try {
            const cached = localStorage.getItem('parkingCache');
            if (cached) {
                const parsedCache = JSON.parse(cached);
                if (parsedCache?.data && typeof parsedCache.data === 'object') {
                    cacheData = parsedCache.data;
                    parkingDataCache = cacheData;
                    lastDataRefresh = Number(parsedCache.timestamp) || 0;
                } else {
                    localStorage.removeItem('parkingCache');
                }
            }
        } catch (error) {
            console.warn('Ошибка чтения кеша парковок:', error);
            localStorage.removeItem('parkingCache');
        }
    }

    // Не ждём сеть или GPS: сначала мгновенно показываем локальные данные.
    if (cacheData) {
        renderHomeContent(content, null);
    } else {
        content.innerHTML = '<div class="loading-state"><div class="spinner"></div><p>Загрузка парковок...</p></div>';
    }

    const needRefresh =
        !cacheData ||
        Date.now() - (Number(lastDataRefresh) || 0) > REFRESH_INTERVAL_MS;

    if (needRefresh) {
        const list = document.getElementById('homeParkingList');
        if (list && cacheData) {
            list.insertAdjacentHTML(
                'beforeend',
                '<div class="loading-indicator" style="text-align:center;color:var(--text-secondary);font-size:13px;margin-top:8px;">Обновление данных...</div>'
            );
        }

        // Обновление сервера выполняется независимо от геолокации.
        parkingLoader(currentCity, true).then(() => {
            if (!isCurrentHome()) return;
            const searchInput = document.getElementById('homeSearchInput');
            if (searchInput?.value.trim()) {
                filterHomeParkings();
            } else if (userLocationForSearch) {
                showNearbyParkings(userLocationForSearch, 5);
            } else {
                renderHomeContent(content, null);
            }
            document.querySelector('#homeParkingList .loading-indicator')?.remove();
        }).catch(error => {
            console.warn('Не удалось обновить парковки для главной:', error);
            if (!isCurrentHome()) return;
            const indicator = document.querySelector('#homeParkingList .loading-indicator');
            if (indicator) indicator.textContent = 'Не удалось обновить данные';
            if (!cacheData) {
                content.innerHTML = '<div class="empty-state"><p>Не удалось загрузить данные. Проверьте интернет.</p></div>';
            }
        });
    }

    // GPS влияет только на сортировку ближайших парковок, но не на открытие вкладки.
    if (typeof getUserLocation === 'function') {
        getUserLocation().then(coords => {
            if (!isCurrentHome() || !coords) return;
            userLocationForSearch = coords;
            const searchInput = document.getElementById('homeSearchInput');
            if (!searchInput?.value.trim()) {
                showNearbyParkings(coords, 5);
            }
        }).catch(error => {
            console.warn('Геолокация главной недоступна:', error);
        });
    }
}
function renderHomeContent(content, coords) {
    var html = `
        <div class="home-header">
            <div class="home-title">Парковка без забот</div>
            <div class="home-subtitle">найдите свободное место рядом с домом</div>
        </div>
                <div class="home-search">
            <input
                type="text"
                id="homeSearchInput"
                placeholder="куда вы направляетесь?"
                oninput="filterHomeParkings()"
            >

            <button
                type="button"
                class="home-address-shortcut"
                onclick="goHome()"
            >
                <span class="home-address-icon">⌂</span>
                <span class="home-address-text">
                    <strong>Домой</strong>
                    <small>Сохранённый домашний адрес</small>
                </span>
                <span class="home-address-arrow">›</span>
            </button>
        </div>
        <div class="section-header">
            <span>Рядом с вами</span>
            <button class="see-all" onclick="showAllNearby()">См. все</button>
        </div>
        <div id="homeParkingList" class="parking-list">
            <div class="loading-state"><div class="spinner"></div><p>Загрузка...</p></div>
        </div>
    `;
    content.innerHTML = html;
    // Получаем список парковок из кеша
    var allParkings = filterParkingsByCurrentCity(Object.values(parkingDataCache)).filter(function(p) { return Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)) && p.lat !== null && p.lng !== null && p.lat !== '' && p.lng !== ''; });
    console.log('📊 Всего парковок в кеше:', allParkings.length);
    // Если данных нет – показываем сообщение
    if (allParkings.length === 0) {
        var container = document.getElementById('homeParkingList');
        if (container) {
            container.innerHTML = `
                <div class="empty-state">
                    <p>😕 Нет парковок в городе <strong>${escapeHtml(currentCity || 'не выбран')}</strong></p>
                    <p style="font-size:13px; margin-top:8px; color:var(--text-secondary);">
                        Попробуйте изменить город в настройках профиля
                    </p>
                </div>
            `;
        }
        return;
    }
    // Если координаты есть – показываем ближайшие
    if (coords) {
        showNearbyParkings(coords, 5);
    } else {
        // Иначе показываем все (без сортировки по расстоянию)
        var container = document.getElementById('homeParkingList');
        if (container) {
            renderParkingList(container, allParkings);
        }
    }
}
function showNearbyParkings(coords, limit) {
    const container = document.getElementById('homeParkingList');
    if (!container) return;
    if (!coords || !Number.isFinite(Number(coords.lat)) || !Number.isFinite(Number(coords.lng))) {
        container.innerHTML = '<div class="empty-state"><p>Не удалось определить ваше местоположение</p></div>';
        return;
    }
    const radius = 1000;
    const allParkings = Object.entries(parkingDataCache).map(([id, data]) => ({ id, ...data }));
    const cityParkings = filterParkingsByCurrentCity(allParkings);
    const parkings = cityParkings
        .filter(p => p.lat !== null && p.lng !== null && p.lat !== '' && p.lng !== '' && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)))
        .map(p => ({
            ...p,
            distance: getDistanceInMeters(Number(coords.lat), Number(coords.lng), Number(p.lat), Number(p.lng))
        }))
        .filter(p => Number.isFinite(p.distance) && p.distance <= radius)
        .sort((a, b) => a.distance - b.distance);
    if (parkings.length === 0) {
        container.innerHTML = '<div class="empty-state"><p>Нет парковок поблизости в городе ' + escapeHtml(currentCity || 'не выбран') + '</p></div>';
        return;
    }
    const show = parkings.slice(0, Number(limit) > 0 ? Number(limit) : 5);
    renderGroupedParkingList(container, show, coords);
}
function showAllNearby() {
    var coords = userLocationForSearch;
    if (!coords) {
        alert('Геолокация не определена');
        return;
    }
    var container = document.getElementById('homeParkingList');
    if (container) {
        showNearbyParkings(coords, 9999);
        var seeAll = document.querySelector('.section-header .see-all');
        if (seeAll) {
            seeAll.textContent = 'Скрыть';
            seeAll.onclick = function() {
                showNearbyParkings(coords, 5);
                this.textContent = 'См. все →';
                this.onclick = showAllNearby;
            };
        }
    }
}
function filterHomeParkings() {
    const input = document.getElementById('homeSearchInput');
    const query = input ? input.value.trim().toLowerCase().replace(/ё/g, 'е') : '';
    const container = document.getElementById('homeParkingList');
    if (!container) return;
    const allParkings = Object.entries(parkingDataCache).map(([id, data]) => ({ id, ...data }));
    const cityParkings = filterParkingsByCurrentCity(allParkings);
    if (!query) {
        if (userLocationForSearch) {
            showNearbyParkings(userLocationForSearch, 5);
        } else {
            const all = cityParkings.filter(p => p.lat !== null && p.lng !== null && p.lat !== '' && p.lng !== '' && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng)));
            if (all.length === 0) {
                container.innerHTML = '<div class="empty-state"><p>В городе ' + escapeHtml(currentCity || 'не выбран') + ' пока нет парковок</p></div>';
                return;
            }
            renderParkingList(container, all);
        }
        return;
    }
    const filtered = cityParkings.filter(p => {
        const name = String(p.name || '').toLowerCase().replace(/ё/g, 'е');
        const address = String(p.address || '').toLowerCase().replace(/ё/g, 'е');
        return name.includes(query) || address.includes(query);
    });
    if (filtered.length === 0) {
        container.innerHTML = '<div class="empty-state"><p>В городе ' + escapeHtml(currentCity || 'не выбран') + ' ничего не найдено</p></div>';
        return;
    }
    renderGroupedParkingList(container, filtered, userLocationForSearch);
}
  async function goHome() {
    if (!currentUser) {
        alert('Войдите, чтобы использовать домашний адрес');
        return;
    }
    try {
        const profile = await requestUserProfile('GET');
        const addresses = profile.homeAddresses || {};

        const addressList = Array.isArray(addresses)
            ? addresses
            : Object.values(addresses);
        const home = addressList.find(address =>
            String(address?.label || address?.name || '')
                .trim()
                .toLowerCase() === 'дом'
        );
        if (!home) {
            alert('Домашний адрес не найден. Откройте «Избранное» → «Мои адреса» и добавьте адрес с меткой «Дом».');
            return;
        }
        if (home.lat == null || home.lng == null) {
            alert('У домашнего адреса нет координат. Откройте «Мои адреса» и выберите адрес на карте.');
            return;
        }
        const coords = {
            lat: Number(home.lat),
            lng: Number(home.lng)
        };
        if (
            !Number.isFinite(coords.lat) ||
            !Number.isFinite(coords.lng) ||
            coords.lat < -90 ||
            coords.lat > 90 ||
            coords.lng < -180 ||
            coords.lng > 180
        ) {
            alert('Координаты домашнего адреса некорректны.');
            return;
        }
        if (map) {
            map.setCenter(
                [coords.lat, coords.lng],
                16,
                { duration: 500 }
            );
        }
        userLocationForSearch = coords;
        const container = document.getElementById('homeParkingList');
        if (container) {
            showNearbyParkings(coords, 5);
        }
    } catch (error) {
        console.error('Ошибка получения домашнего адреса:', error);
        alert('Не удалось загрузить домашний адрес: ' + error.message);
    }
}
// Вспомогательная функция для отображения списка парковок
function renderParkingList(container, parkings) {
    renderGroupedParkingList(
        container,
        parkings,
        userLocationForSearch
    );
}
// ============================================
// ЯНДЕКС ID — НАЧАЛО ВХОДА
// ============================================
function startYandexLogin() {
    const apiUrl = String(window.PARKNEAR_API_URL || '').replace(/\/+$/, '');
    if (!apiUrl) {
        alert('Не указан адрес сервера Park Near');
        return;
    }
    try {
        const nonceBytes = new Uint8Array(32);
        crypto.getRandomValues(nonceBytes);
        const browserNonce = Array.from(
            nonceBytes,
            byte => byte.toString(16).padStart(2, '0')
        ).join('');
        sessionStorage.setItem('parkNearYandexOAuthNonce', browserNonce);
        window.location.href = `${apiUrl}/auth/yandex?browser_nonce=${browserNonce}`;
    } catch (error) {
        console.error('Не удалось подготовить безопасный вход через Яндекс:', error);
        alert('Не удалось начать безопасный вход через Яндекс. Проверьте настройки браузера и попробуйте ещё раз.');
    }
}
// ============================================
// ЯНДЕКС ID — ЗАВЕРШЕНИЕ ВХОДА
// ============================================
async function completeYandexLogin() {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('yandex_code');
    const error = params.get('yandex_error');
    const returnedNonce = params.get('yandex_nonce');
    if (!code && !error) {
        return false;
    }
    // Убираем одноразовый код из адресной строки.
    window.history.replaceState(
        {},
        document.title,
        window.location.pathname + window.location.hash
    );
    if (error) {
        try {
            sessionStorage.removeItem('parkNearYandexOAuthNonce');
        } catch (storageError) {
            console.warn('Не удалось очистить OAuth-транзакцию браузера:', storageError);
        }
        console.error('Ошибка входа через Яндекс:', error);
        alert('Не удалось войти через Яндекс. Попробуйте ещё раз.');
        return false;
    }
    let expectedNonce = null;
    try {
        expectedNonce = sessionStorage.getItem('parkNearYandexOAuthNonce');
        sessionStorage.removeItem('parkNearYandexOAuthNonce');
    } catch (storageError) {
        console.warn('Не удалось прочитать OAuth-транзакцию браузера:', storageError);
    }
    if (
        !/^[a-f0-9]{64}$/i.test(returnedNonce || '') ||
        !/^[a-f0-9]{64}$/i.test(expectedNonce || '') ||
        returnedNonce !== expectedNonce
    ) {
        console.error('Отклонён возврат OAuth: браузерная транзакция не совпадает.');
        alert('Не удалось подтвердить начатый в этом браузере вход через Яндекс. Начните авторизацию заново.');
        return false;
    }
    try {
        const apiUrl = String(window.PARKNEAR_API_URL || '').replace(/\/+$/, '');
        const response = await fetch(`${apiUrl}/auth/yandex/complete`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ code }),
            cache: 'no-store'
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Ошибка завершения авторизации');
        }
        if (
            !result.sessionToken ||
            !result.user ||
            !result.user.id
        ) {
            throw new Error('Сервер вернул неполные данные пользователя');
        }
        const profile = {
            id: String(result.user.id),
            yandexId: String(result.user.yandexId || ''),
            username: result.user.username || 'yandex_user',
            firstName: result.user.firstName || 'Пользователь',
            lastName: result.user.lastName || '',
            photoUrl: result.user.photoUrl || '',
            email: result.user.email || '',
            isGuest: false
        };
        localStorage.setItem(
            'parkNearSessionToken',
            result.sessionToken
        );
        if (result.expiresAt) {
            localStorage.setItem(
                'parkNearSessionExpiresAt',
                result.expiresAt
            );
        } else {
            localStorage.removeItem('parkNearSessionExpiresAt');
        }
        currentUser = profile;
        window.currentUser = profile;
        localStorage.setItem('parkNearUser', JSON.stringify(profile));
        if (typeof hideAuthScreen === 'function') {
            hideAuthScreen();
        }
        showOnboarding();
        console.log('Вход через Яндекс выполнен:', profile.id);
        if (typeof showToast === 'function') {
            showToast('Вы успешно вошли через Яндекс!', 3000);
        }
        return true;
    } catch (error) {
        console.error('Ошибка завершения входа через Яндекс:', error);
        localStorage.removeItem('parkNearSessionToken');
        localStorage.removeItem('parkNearSessionExpiresAt');
        localStorage.removeItem('tgUser');
        alert(
            'Не удалось завершить вход через Яндекс: ' +
            (error.message || 'Ошибка соединения')
        );
        return false;
    }
}
async function initApp() {
    // Проверяем возврат после входа через Яндекс.
    const yandexLoginCompleted = await completeYandexLogin();
    if (yandexLoginCompleted) {
        showPanel('home');
    } else {
        await initAuth();
    }
    // Плашка подключения Push появляется только после определения авторизации.
    if (typeof window.refreshPushOptInBanner === 'function') {
        await window.refreshPushOptInBanner();
    }
    // Восстанавливаем предпочтения пользователя отдельно от города карты.
    // Последний явно выбранный город карты имеет приоритет над профилем.
    const selectedMapCity = String(
        localStorage.getItem('selectedCity') || ''
    ).trim();

    let restoredCityPrefs = null;

    if (currentUser) {
        try {
            // Не блокируем запуск приложения зависшим запросом профиля.
            const profile = await Promise.race([
                requestUserProfile('GET'),
                new Promise(resolve => setTimeout(() => resolve(null), 3000))
            ]);

            if (
                profile?.cityPreferences?.city &&
                profile?.cityPreferences?.region
            ) {
                restoredCityPrefs = profile.cityPreferences;
            }
        } catch (error) {
            console.warn(
                'Не удалось восстановить город из профиля:',
                error
            );
        }
    }

    // Если серверные предпочтения недоступны,
    // используем локальные предпочтения пользователя.
    if (!restoredCityPrefs) {
        const savedUserCity = localStorage.getItem('parknear_city');

        if (savedUserCity) {
            try {
                const prefs = JSON.parse(savedUserCity);

                if (prefs?.city && prefs?.region) {
                    restoredCityPrefs = prefs;
                }
            } catch (error) {
                console.warn(
                    'Ошибка восстановления локального города:',
                    error
                );
            }
        }
    }

    if (restoredCityPrefs) {
        userCityPrefs = {
            ...userCityPrefs,
            ...restoredCityPrefs
        };

        localStorage.setItem(
            'parknear_city',
            JSON.stringify(restoredCityPrefs)
        );
    }

    if (selectedMapCity) {
        // Не позволяем настройкам профиля заменить город карты.
        let savedMapPrefs = {};

        try {
            savedMapPrefs = JSON.parse(
                localStorage.getItem('parknear_map_city') || '{}'
            );
        } catch (error) {
            console.warn(
                'Ошибка восстановления настроек города карты:',
                error
            );
        }

        currentCity = selectedMapCity;
        mapCity = {
            city: selectedMapCity,
            region: savedMapPrefs.city === selectedMapCity
                ? (savedMapPrefs.region || '')
                : (
                    restoredCityPrefs?.city === selectedMapCity
                        ? restoredCityPrefs.region
                        : ''
                )
        };
    } else if (restoredCityPrefs) {
        // Если город карты ещё не выбирали, используем предпочтения
        // как первоначальный город и сохраняем его отдельно.
        currentCity = restoredCityPrefs.city;
        mapCity = {
            region: restoredCityPrefs.region,
            city: restoredCityPrefs.city
        };

        localStorage.setItem(
            'selectedCity',
            restoredCityPrefs.city
        );
        localStorage.setItem(
            'parknear_map_city',
            JSON.stringify(mapCity)
        );
    } else {
        // Для нового пользователя пилотный город предлагается автоматически.
        currentCity = 'Ульяновск';
        mapCity = {
            region: 'Ульяновская область',
            city: 'Ульяновск'
        };
        localStorage.setItem('selectedCity', currentCity);
        localStorage.setItem('parknear_map_city', JSON.stringify(mapCity));
    }

    updateCityDisplay();

    // Координаты выбранного города. Новый ключ совпадает с тем,
    // который использует applyCityFromPicker; старый читаем для совместимости.
    const savedCoords = localStorage.getItem('parknear_map_city_coords')
        || localStorage.getItem('parknear_city_coords');
    const knownCityCoords = getCityCoordinates(currentCity);
    if (knownCityCoords) {
        cityCoords = {
            lat: knownCityCoords[0],
            lng: knownCityCoords[1]
        };
        localStorage.setItem(
            'parknear_map_city_coords',
            JSON.stringify(cityCoords)
        );
    } else if (savedCoords) {
        try {
            const parsedCoords = JSON.parse(savedCoords);
            const lat = Number(parsedCoords?.lat);
            const lng = Number(parsedCoords?.lng);
            if (
                Number.isFinite(lat) &&
                Number.isFinite(lng) &&
                Math.abs(lat) <= 90 &&
                Math.abs(lng) <= 180
            ) {
                cityCoords = { lat, lng };
                localStorage.setItem(
                    'parknear_map_city_coords',
                    JSON.stringify(cityCoords)
                );
            }
        } catch (error) {
            console.warn(
                'Ошибка восстановления координат города:',
                error
            );
        }
    }
    // Настройка кнопки добавления парковки
    const addBtn = document.getElementById('addBtn');
    if (addBtn) {
        addBtn.onclick = function() {
            if (!currentUser) showPanel('home');
            else if (isDrawingMode) cancelDrawing();
            else startDrawingMode();
        };
    }
    // Карта не должна блокировать запуск приложения.
    if (typeof ymaps !== 'undefined' && typeof ymaps.ready === 'function') {
        ymaps.ready(() => {
            if (!map && typeof initMap === 'function') {
                try { initMap(); }
                catch (error) { console.error('Не удалось инициализировать карту:', error); }
            }
        });
    } else {
        console.warn('API Яндекс.Карт недоступен. Продолжаем запуск без карты.');
    }
   // Инициализация обновления данных
initPullToRefresh();
    // Автоматическая синхронизация парковок каждые 30 секунд.
if (typeof window.startParkingDataAutoRefresh === 'function') {
    window.startParkingDataAutoRefresh();
} else {
    console.error(
        'Функция автоматического обновления парковок не найдена'
    );
}
if (currentUser) {
    showPanel('home');
} else {
    loadAllParkings().catch(error => {
        console.error(
            'Ошибка первоначальной загрузки парковок:',
            error
        );
    });
}
    if (map && cityCoords) {
        map.setCenter([cityCoords.lat, cityCoords.lng], 12, { duration: 300 });
    }
}
function closeAuthScreen() {
    const overlay = document.getElementById('authOverlay');
    if (overlay) overlay.style.display = 'none';

    // Пользователь может начать работу без входа; показываем обучение после закрытия окна авторизации.
    if (typeof window.showOnboarding === 'function') {
        window.showOnboarding();
    }
}
    function rebuildRoute() {
        if (!routeStartCoords || !routeEndCoords) {
            alert('Сначала постройте маршрут');
            return;
        }
        if (currentRoute) {
            map.geoObjects.remove(currentRoute);
            currentRoute = null;
        }
        var mode = document.getElementById('routeTypeSelect')?.value || 'driving';
        try {
            currentRoute = new ymaps.multiRouter.MultiRoute({
                referencePoints: [routeStartCoords, routeEndCoords],
                params: { mode: mode, avoidTrafficJams: false, results: 1 }
            }, {
                routeStrokeColor: '#2B7574',
                routeStrokeWidth: 5,
                routeStrokeOpacity: 0.8,
                animation: false
            });
            map.geoObjects.add(currentRoute);
            updateRouteInfoFromMultiRoute(currentRoute);
            map.setBounds(currentRoute.getBounds(), { duration: 300 });
        } catch (e) {
            console.error('Ошибка перестроения:', e);
            alert('Не удалось перестроить маршрут');
        }
    }
    function editCarDataFromSettings() {
        // Заполняем поля и открываем редактор
        if (!currentUser) return;
        const car = currentUser.car || {};
        const overlay = document.getElementById('carEditorOverlay');

        // Заполняем марки
        const brandSelect = document.getElementById('carBrandSelect');
        brandSelect.innerHTML = '<option value="">Выберите марку</option>';
        Object.keys(carBrands).sort().forEach(b => {
            const opt = document.createElement('option');
            opt.value = b;
            opt.textContent = b;
            if (b === car.brand) opt.selected = true;
            brandSelect.appendChild(opt);
        });
        updateCarModelSelect();
        // Устанавливаем значения
        if (car.model) {
            const modelSelect = document.getElementById('carModelSelect');
            for (let opt of modelSelect.options) {
                if (opt.value === car.model) { opt.selected = true; break; }
            }
        }
        document.getElementById('carColorSelect').value = car.color || '';
        document.getElementById('carPlateInput').value = car.plate || '';

        overlay.classList.add('active');
    }
    function updateCarModelSelect() {
        const brand = document.getElementById('carBrandSelect').value;
        const modelSelect = document.getElementById('carModelSelect');
        modelSelect.innerHTML = '<option value="">Выберите модель</option>';
        if (brand && carBrands[brand]) {
            carBrands[brand].forEach(m => {
                const opt = document.createElement('option');
                opt.value = m;
                opt.textContent = m;
                modelSelect.appendChild(opt);
            });
        }
    }
    function closeCarEditor() {
        document.getElementById('carEditorOverlay').classList.remove('active');
    }
    function editNickname() {
        const currentNick = currentUser.nickname || '';
        const newNick = prompt('Введите новый никнейм:', currentNick);
        if (newNick !== null && newNick.trim() !== '') {
            saveNickname(newNick.trim());
        }
    }
function resetOnboarding() {
    window.showOnboarding({
        force: true
    });
}
    // Заполняем цвета для редактора автомобиля
    (function initCarColors() {
        const colorSelect = document.getElementById('carColorSelect');
        if (!colorSelect) return;
        // Цвета автомобилей
        const carColors = {
            'Белый': '#FFFFFF',
            'Чёрный': '#000000',
            'Серый': '#808080',
            'Серебристый': '#C0C0C0',
            'Красный': '#FF0000',
            'Бордовый': '#800020',
            'Синий': '#0000FF',
            'Голубой': '#87CEEB',
            'Зелёный': '#008000',
            'Коричневый': '#8B4513',
            'Бежевый': '#F5F5DC',
            'Жёлтый': '#FFFF00',
            'Оранжевый': '#FFA500',
            'Фиолетовый': '#800080',
            'Другой': '#D3D3D3'
        };
        colorSelect.innerHTML =
            '<option value="">Выберите цвет</option>';
        Object.entries(carColors).forEach(([name, color]) => {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = name;
            opt.style.backgroundColor = color;

            colorSelect.appendChild(opt);
        });
    })();
    console.log('✅ ParkNear загружен. Код исправлен.');
// ===== ВСПЛЫВАЮЩЕЕ ОКНО ДОНАТА =====
(function initDonatePopup() {
    function setupDonatePopup() {
        const donateBtn = document.getElementById('donateBtn');
        const popup = document.getElementById('donatePopup');
        const closeBtn = document.getElementById('donatePopupClose');

        if (!donateBtn || !popup || !closeBtn) {
            console.warn('Окно доната: не найдены необходимые элементы');
            return;
        }
        function openDonatePopup() {
            popup.hidden = false;
            donateBtn.setAttribute('aria-expanded', 'true');
            closeBtn.focus();
        }
        function closeDonatePopup() {
            popup.hidden = true;
            donateBtn.setAttribute('aria-expanded', 'false');
        }
        donateBtn.addEventListener('click', function(event) {
            event.preventDefault();
            event.stopPropagation();
            if (popup.hidden) {
                openDonatePopup();
            } else {
                closeDonatePopup();
            }
        });
        closeBtn.addEventListener('click', function(event) {
            event.preventDefault();
            event.stopPropagation();
            closeDonatePopup();
            donateBtn.focus();
        });
        // Закрытие при нажатии на затемнённую область
        popup.addEventListener('click', function(event) {
            if (event.target === popup) {
                closeDonatePopup();
                donateBtn.focus();
            }
        });
        // Клики внутри карточки не закрывают окно
        const popupCard = popup.querySelector('.donate-popup-card');
        if (popupCard) {
            popupCard.addEventListener('click', function(event) {
                event.stopPropagation();
            });
        }
        // Закрытие клавишей Escape
        document.addEventListener('keydown', function(event) {
            if (event.key === 'Escape' && !popup.hidden) {
                closeDonatePopup();
                donateBtn.focus();
            }
        });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', setupDonatePopup);
    } else {
        setupDonatePopup();
    }
})();
