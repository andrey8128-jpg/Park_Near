const ENABLE_PARKING_CLUSTERS = true;
const PARKNEAR_MAP_TYPES = ['yandex#map', 'yandex#satellite', 'yandex#hybrid'];
const DEFAULT_MAP_TYPE = 'yandex#hybrid';

function getSavedMapType() {
    try {
        const savedType = localStorage.getItem('parknear_map_type');
        return PARKNEAR_MAP_TYPES.includes(savedType) ? savedType : DEFAULT_MAP_TYPE;
    } catch (error) {
        return DEFAULT_MAP_TYPE;
    }
}

function syncMapLayerSelection(type) {
    document.querySelectorAll('.layer-option').forEach(option => {
        option.classList.toggle('selected', option.dataset.type === type);
    });
}

/**
 * Универсальный переключатель слоёв для дополнительных экземпляров карты.
 * Основная карта использует существующий #layerSwitcher.
 */
function attachMapLayerSwitcher(mapInstance, mapContainer) {
    if (!mapInstance || !mapContainer || mapContainer.querySelector('.pn-map-layer-control')) return;
    if (window.getComputedStyle(mapContainer).position === 'static') mapContainer.style.position = 'relative';
    const control = document.createElement('div');
    control.className = 'pn-map-layer-control';
    control.innerHTML = `
        <button type="button" class="pn-map-layer-trigger" aria-expanded="false">Слои</button>
        <div class="pn-map-layer-menu" hidden>
            <button type="button" data-map-type="yandex#map">Схема</button>
            <button type="button" data-map-type="yandex#satellite">Спутник</button>
            <button type="button" data-map-type="yandex#hybrid">Гибрид</button>
        </div>`;
    mapContainer.appendChild(control);
    const trigger = control.querySelector('.pn-map-layer-trigger');
    const menu = control.querySelector('.pn-map-layer-menu');
    const sync = () => {
        const current = mapInstance.getType();
        control.querySelectorAll('[data-map-type]').forEach(button => {
            button.classList.toggle('selected', button.dataset.mapType === current);
        });
    };
    trigger.addEventListener('click', () => {
        menu.hidden = !menu.hidden;
        trigger.setAttribute('aria-expanded', String(!menu.hidden));
        sync();
    });
    control.querySelectorAll('[data-map-type]').forEach(button => {
        button.addEventListener('click', () => {
            const type = button.dataset.mapType;
            if (!PARKNEAR_MAP_TYPES.includes(type)) return;
            mapInstance.setType(type);
            try { localStorage.setItem('parknear_map_type', type); }
            catch (error) { console.warn('Не удалось сохранить слой карты:', error); }
            syncMapLayerSelection(type);
            menu.hidden = true;
            trigger.setAttribute('aria-expanded', 'false');
            sync();
        });
    });
    mapInstance.events.add('typechange', sync);
    sync();
}

// Защита от повторных одновременных запросов парковок
let parkingsLoadPromise = null;
let viewportRefreshTimer = null;
let pendingViewportRefresh = false;

function getParkingViewportBounds() {
    if (!map || typeof map.getBounds !== 'function') return null;
    const bounds = map.getBounds();
    if (!Array.isArray(bounds) || !Array.isArray(bounds[0]) || !Array.isArray(bounds[1])) return null;
    const [minLat, minLng] = bounds[0].map(Number);
    const [maxLat, maxLng] = bounds[1].map(Number);
    if (![minLat, minLng, maxLat, maxLng].every(Number.isFinite) || minLat >= maxLat) return null;
    return { minLat, maxLat, minLng, maxLng };
}

function isParkingInsideCurrentViewport(parking, bounds = getParkingViewportBounds()) {
    if (!bounds || !parking) return true;
    const lat = Number(parking.lat ?? parking.latitude);
    const lng = Number(parking.lng ?? parking.longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
    const insideLongitude = bounds.minLng <= bounds.maxLng
        ? lng >= bounds.minLng && lng <= bounds.maxLng
        : lng >= bounds.minLng || lng <= bounds.maxLng;
    return lat >= bounds.minLat && lat <= bounds.maxLat && insideLongitude;
}

let lastViewportRefreshKey = '';
let lastViewportRefreshAt = 0;
// Увеличивается только после успешного ответа API, а не при показе офлайн-кэша.
let parkingApiLoadVersion = 0;
function scheduleViewportParkingRefresh() {
    if (viewportRefreshTimer) clearTimeout(viewportRefreshTimer);
    const refresh = () => {
        viewportRefreshTimer = null;
        if (parkingsLoadPromise) {
            pendingViewportRefresh = true;
            return;
        }
        const bounds = getParkingViewportBounds();
        if (!bounds) return;
        const boundsKey = [
            bounds.minLat, bounds.maxLat, bounds.minLng, bounds.maxLng
        ].map(value => Number(value).toFixed(4)).join(':');
        if (boundsKey === lastViewportRefreshKey) return;
        const cooldownRemaining = 2500 - (Date.now() - lastViewportRefreshAt);
        if (cooldownRemaining > 0) {
            viewportRefreshTimer = setTimeout(refresh, cooldownRemaining);
            return;
        }
        lastViewportRefreshAt = Date.now();
        const previousLoadVersion = parkingApiLoadVersion;
        loadAllParkings(currentCity || '', true).then(() => {
            // Офлайн-fallback тоже завершает Promise успешно, поэтому проверяем
            // отдельный счётчик, который меняется только после ответа API.
            if (parkingApiLoadVersion > previousLoadVersion) {
                lastViewportRefreshKey = boundsKey;
            } else {
                console.warn('Область карты не обновлена с сервера; повторная попытка останется возможной.');
            }
        }).catch(error => {
            console.warn('Не удалось обновить парковки для видимой области:', error);
        });
    };
    // Двигаем карту свободно, но не отправляем запрос на каждое событие boundschange.
    viewportRefreshTimer = setTimeout(refresh, 900);
}
function showMapInitError(message) {
    const container = document.getElementById('map');
    if (!container) return;
       let error = document.getElementById('parkNearMapError');
    if (!error) {
        error = document.createElement('div');
        error.id = 'parkNearMapError';
        error.style.cssText = 'position:absolute;top:12px;left:12px;right:12px;z-index:1000;padding:12px;background:#b91c1c;color:white;border-radius:10px;text-align:center;font-size:13px;';
        container.appendChild(error);
    }
    error.textContent = message;
}
function clearMapInitError() {
    const error = document.getElementById('parkNearMapError');
    if (error) error.remove();
}
function refreshParkingOccupancyStatuses() {
    if (!map || !mapMarkers || !parkingDataCache) return;
    let hasMarkers = false;
    Object.keys(mapMarkers).forEach(function(id) {
        const placemark = mapMarkers[id];
        const parking = parkingDataCache[id];
        if (!placemark || !parking) return;
        const occupancy = getParkingMarkerOccupancy(parking);
        const markerContent =
            occupancy.status === 'unknown' ||
            occupancy.status === 'stale'
                ? '–'
                : String(occupancy.freeSpots);
        placemark.properties.set({
            freeSpots: occupancy.freeSpots,
            totalSpots: occupancy.totalSpots,
            occupiedSpots: occupancy.occupiedSpots,
            occupancyStatus: occupancy.status,
            iconContent: markerContent
        });
        placemark.options.set('iconColor', occupancy.color);
        // Обновляем цвет полигона, если он существует.
        const polygon = placemark.properties.get('polygon');
        removeParkingStallOverlays(placemark);
        if (polygon) {
            polygon.options.set({
                fillColor: occupancy.color + '33',
                strokeColor: occupancy.color
            });
        }
        hasMarkers = true;
    });
    // Пересчитываем цвета и показатели кластеров один раз.
    if (hasMarkers && typeof refreshParkingClusters === 'function') {
        refreshParkingClusters();
    }
}
function startParkingOccupancyRefresh() {
    if (window.parkNearOccupancyRefreshTimer) {
        clearInterval(window.parkNearOccupancyRefreshTimer);
    }
    // Обновляем статусы каждую минуту.
    window.parkNearOccupancyRefreshTimer = setInterval(function() {
        refreshParkingOccupancyStatuses();
    }, 60 * 1000);
    // При возвращении в приложение сразу пересчитываем статусы.
    if (!window.parkNearOccupancyVisibilityHandler) {
        window.parkNearOccupancyVisibilityHandler = true;
        document.addEventListener('visibilitychange', function() {
            if (!document.hidden) {
                refreshParkingOccupancyStatuses();
            }
        });
    }
}
// Автоматическая синхронизация парковок с сервером
function startParkingDataAutoRefresh() {
    // Защита от создания нескольких таймеров
    if (window.parkNearDataRefreshTimer) {
        clearInterval(window.parkNearDataRefreshTimer);
    }
    async function refreshParkings() {
        // Не выполняем запросы без интернета
        if (!navigator.onLine) return;
        // Не обновляем карту, если вкладка скрыта
        if (document.hidden) return;
        // Не запускаем новый запрос, пока предыдущий не завершился
        if (parkingsLoadPromise) return;
        try {
            // Если первоначальная загрузка не удалась и кэш пуст, сначала восстанавливаем полный список.
            if (Object.keys(parkingDataCache).length === 0) {
                await loadAllParkings('', true);
            }
            await syncParkingChanges();
            console.log(
                'Автоматическое обновление парковок выполнено'
            );
        } catch (error) {
            console.warn(
                'Не удалось автоматически обновить парковки:',
                error
            );
        }
    }
    // Проверяем только изменения парковок раз в пять минут.
    window.parkNearDataRefreshTimer = setInterval(
        refreshParkings,
        5 * 60 * 1000
    );
    // Обновляем данные при возвращении во вкладку
    if (!window.parkNearDataVisibilityHandler) {
        window.parkNearDataVisibilityHandler = true;
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) {
                refreshParkings();
            }
        });
    }
    // Обновляем данные после восстановления интернета
    if (!window.parkNearDataOnlineHandler) {
        window.parkNearDataOnlineHandler = true;
        window.addEventListener('online', refreshParkings);
    }
}
// Обратное геокодирование адресов: ограничение частоты и краткоживущий кеш только в памяти браузера.
let parkNearAddressRequestId = 0;
let parkNearLastAddressRequestAt = 0;
const PARKNEAR_ADDRESS_REQUEST_INTERVAL_MS = 1500;
const PARKNEAR_ADDRESS_CACHE_TTL_MS = 10 * 60 * 1000;
const PARKNEAR_ADDRESS_CACHE_MAX_ENTRIES = 100;
const parkNearAddressCache = new Map();

function openMapPointAddressBalloon(coords, address) {
    const safeAddress = String(address).replace(/[&<>"']/g, char => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);

    map.balloon.open(coords, {
        content: '<div class="pn-map-address-popup"><div class="pn-map-address-popup__label">Адрес здания</div><div class="pn-map-address-popup__value">' + safeAddress + '</div></div>'
    }, {
        closeButton: true,
        maxWidth: 280,
        minWidth: 180,
        autoPan: true
    });
}

function getMapAddressCacheKey(coords) {
    return coords.map(value => Number(value).toFixed(5)).join(',');
}

function showMapPointAddress(coords) {
    if (!map || !Array.isArray(coords) || coords.length < 2) return;

    const normalizedCoords = coords.map(Number);
    if (!normalizedCoords.every(Number.isFinite)) return;

    const cacheKey = getMapAddressCacheKey(normalizedCoords);
    const now = Date.now();
    const cached = parkNearAddressCache.get(cacheKey);

    map.balloon.close();

    if (cached && now - cached.savedAt < PARKNEAR_ADDRESS_CACHE_TTL_MS) {
        openMapPointAddressBalloon(normalizedCoords, cached.address);
        return;
    }
    if (cached) parkNearAddressCache.delete(cacheKey);

    // Ограничиваем частые клики по разным точкам. Повторный клик по кешированной точке выше не расходует квоту.
    if (now - parkNearLastAddressRequestAt < PARKNEAR_ADDRESS_REQUEST_INTERVAL_MS) return;
    if (!navigator.onLine || typeof ymaps.geocode !== 'function') {
        if (typeof showToast === 'function') showToast('Адрес сейчас недоступен. Проверьте подключение к интернету.');
        return;
    }

    parkNearLastAddressRequestAt = now;
    const requestId = ++parkNearAddressRequestId;

    ymaps.geocode(normalizedCoords, { results: 5 })
        .then(result => {
            if (requestId !== parkNearAddressRequestId || !map) return;

            const objects = result.geoObjects;
            let addressObject = null;
            let fallbackObject = null;

            for (let i = 0; i < objects.getLength(); i++) {
                const item = objects.get(i);
                const metadata = item.properties.get('metaDataProperty') || {};
                const kind = metadata.GeocoderMetaData?.kind;
                if (!fallbackObject) fallbackObject = item;
                if (kind === 'house') {
                    addressObject = item;
                    break;
                }
            }

            addressObject = addressObject || fallbackObject;
            const address = addressObject?.getAddressLine?.();
            if (!address) {
                if (typeof showToast === 'function') showToast('Не удалось определить адрес этого места');
                return;
            }

            // Кеш ограничен по времени и размеру, данные не отправляются в backend и не сохраняются в БД.
            if (parkNearAddressCache.size >= PARKNEAR_ADDRESS_CACHE_MAX_ENTRIES) {
                const oldestKey = parkNearAddressCache.keys().next().value;
                if (oldestKey !== undefined) parkNearAddressCache.delete(oldestKey);
            }
            parkNearAddressCache.set(cacheKey, { address: String(address), savedAt: Date.now() });
            openMapPointAddressBalloon(normalizedCoords, address);
        })
        .catch(error => {
            if (requestId !== parkNearAddressRequestId) return;
            console.warn('Не удалось определить адрес точки на карте:', error);
            if (typeof showToast === 'function') showToast('Не удалось загрузить адрес');
        });
}

function initMap() {
    console.log('▶️ initMap вызвана');
    const mapContainer = document.getElementById('map');
    if (!mapContainer) {
        console.error('❌ Элемент #map не найден в DOM');
        return;
    }
    if (typeof map !== 'undefined' && map) {
        console.log('Карта уже создана — повторная инициализация пропущена');
        return;
    }
    // =====================================================
    // ПРОВЕРКА ЗАГРУЗКИ ЯНДЕКС.КАРТ
    // =====================================================
   if (typeof ymaps === 'undefined') {
    console.error('❌ API Яндекс.Карт ещё не загружен');
    showMapInitError('API Яндекс.Карт не загружен. Проверьте подключение к интернету.');
    return;
}
    try {
        // 1. Создаём карту с начальным зумом 15   
const initialCityCoordinates = (
    cityCoords &&
    Number.isFinite(Number(cityCoords.lat)) &&
    Number.isFinite(Number(cityCoords.lng))
)
    ? [Number(cityCoords.lat), Number(cityCoords.lng)]
    : (
        typeof getCityCoordinates === 'function'
            ? getCityCoordinates(currentCity || 'Ульяновск')
            : null
    );

map = new ymaps.Map("map", {
    center: initialCityCoordinates || [54.3179, 48.4024],
    zoom: 12,
    maxZoom: 19,
    controls: [],
    type: getSavedMapType()
});

function addOpenYandexMapsLink(mapInstance, mapContainer) {
    if (!mapInstance || !mapContainer || mapContainer.querySelector('.pn-open-yandex-maps')) return;

    const link = document.createElement('a');
    link.className = 'pn-open-yandex-maps';
    link.textContent = 'Открыть в Картах';
    link.href = 'https://yandex.ru/maps/';
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.setAttribute('aria-label', 'Открыть текущую область в Яндекс Картах');

    link.addEventListener('click', event => {
        // Используем официальный промо-адрес, предоставляемый API карты.
        const promoUrl = mapInstance.copyrights?.getPromoLink?.();
        if (promoUrl) {
            link.href = promoUrl;
        } else {
            const center = mapInstance.getCenter();
            const zoom = mapInstance.getZoom();
            if (Array.isArray(center) && center.length >= 2) {
                link.href = 'https://yandex.ru/maps/?ll=' +
                    encodeURIComponent(center[1] + ',' + center[0]) +
                    '&z=' + encodeURIComponent(zoom);
            }
        }
        // Не блокируем стандартное открытие ссылки в новой вкладке.
    });

    mapContainer.appendChild(link);
}

console.log('✅ Карта инициализирована');
addOpenYandexMapsLink(map, mapContainer);
syncMapLayerSelection(map.getType());

/* ===== ВРЕМЕННАЯ ДИАГНОСТИКА IOS VIEWPORT ===== */
function getParkNearSafeAreaProbe() {
    let probe = document.getElementById('pn-safe-area-probe');
    if (probe) return probe;

    probe = document.createElement('div');
    probe.id = 'pn-safe-area-probe';
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = [
        'position:fixed',
        'left:-9999px',
        'top:0',
        'width:0',
        'height:0',
        'overflow:hidden',
        'visibility:hidden',
        'pointer-events:none',
        'padding-top:env(safe-area-inset-top, 0px)',
        'padding-bottom:env(safe-area-inset-bottom, 0px)'
    ].join(';');

    document.body.appendChild(probe);
    return probe;
}
/* ===== СИНХРОНИЗАЦИЯ РАЗМЕРА ЯНДЕКС.КАРТЫ ===== */
function updateParkNearViewportDebug() {
    const isDebugRequested = new URLSearchParams(window.location.search).has('viewport-debug');
    if (!isDebugRequested) return;

    let panel = document.getElementById('pn-viewport-debug');
    if (!panel) {
        panel = document.createElement('pre');
        panel.id = 'pn-viewport-debug';
        panel.style.cssText = [
            'position:fixed',
            'left:8px',
            'right:8px',
            'bottom:8px',
            'z-index:2147483647',
            'max-height:42vh',
            'overflow:auto',
            'margin:0',
            'padding:10px',
            'border:1px solid #65d6ad',
            'border-radius:10px',
            'background:rgba(8,18,27,.94)',
            'color:#eaf4f8',
            'font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace',
            'white-space:pre-wrap',
            'pointer-events:none'
        ].join(';');
        document.body.appendChild(panel);
    }

    const safeAreaProbe = getParkNearSafeAreaProbe();

    const mapElement = document.getElementById('map');
    const mapRect = mapElement ? mapElement.getBoundingClientRect() : null;
    const mapStyle = mapElement ? window.getComputedStyle(mapElement) : null;
    const visual = window.visualViewport;
    const values = {
        mode: (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true) ? 'standalone PWA' : 'browser',
        innerHeight: window.innerHeight,
        visualViewport: visual ? {
            height: Math.round(visual.height * 100) / 100,
            offsetTop: Math.round(visual.offsetTop * 100) / 100,
            scale: visual.scale
        } : 'unavailable',
        screenHeight: window.screen.height,
        documentClientHeight: document.documentElement.clientHeight,
        bodyClientHeight: document.body.clientHeight,
        cssViewportHeight: document.documentElement.style.getPropertyValue('--pn-viewport-height') || 'not set',
        safeAreaTop: window.getComputedStyle(safeAreaProbe).paddingTop,
        safeAreaBottom: window.getComputedStyle(safeAreaProbe).paddingBottom,
        map: mapRect ? {
            top: Math.round(mapRect.top * 100) / 100,
            bottom: Math.round(mapRect.bottom * 100) / 100,
            height: Math.round(mapRect.height * 100) / 100,
            computedHeight: mapStyle.height
        } : 'not found',
        timestamp: new Date().toLocaleTimeString()
    };
    panel.textContent = 'PARKNEAR VIEWPORT DIAGNOSTICS\\n' + JSON.stringify(values, null, 2);
}

let parkNearMapResizeFrame = null;
function resizeParkNearMap() {
    // The map is stretched by CSS from all four viewport edges.
    // Keep the measured viewport only for diagnostics; do not clamp its height
    // to innerHeight, which may omit the iOS bottom safe-area region.
    const viewportHeight = window.visualViewport?.height || window.innerHeight;
    if (Number.isFinite(viewportHeight) && viewportHeight > 0) {
        const nextHeight = viewportHeight + 'px';
        if (document.documentElement.style.getPropertyValue('--pn-viewport-height') !== nextHeight) {
            document.documentElement.style.setProperty('--pn-viewport-height', nextHeight);
        }
    }

    // Resize/orientation events can fire in bursts. Run one map layout per frame.
    if (parkNearMapResizeFrame !== null) return;
    parkNearMapResizeFrame = requestAnimationFrame(() => {
        parkNearMapResizeFrame = null;
        updateParkNearViewportDebug();
        if (!map || !map.container) return;
        try {
            map.container.fitToViewport();
        } catch (error) {
            console.warn('Park Near: ошибка пересчёта карты', error);
        }
    });
}
// После первичной отрисовки
setTimeout(resizeParkNearMap, 100);
setTimeout(resizeParkNearMap, 500);
setTimeout(resizeParkNearMap, 1000);
/* ===== ОБРАБОТКА ИЗМЕНЕНИЯ РАЗМЕРОВ КАРТЫ ===== */

// Резервное обновление при изменении окна.
window.addEventListener('resize', resizeParkNearMap, {
    passive: true
});
window.addEventListener('orientationchange', function () {
    setTimeout(resizeParkNearMap, 150);
}, {
    passive: true
});
// Отслеживание динамической видимой области браузера.
if (window.visualViewport) {
    window.visualViewport.addEventListener(
        'resize',
        resizeParkNearMap,
        { passive: true }
    );
}
// Основной механизм контроля фактического размера контейнера карты.
if (window.ResizeObserver) {
    const mapResizeObserver = new window.ResizeObserver(function () {
        resizeParkNearMap();
    });
    mapResizeObserver.observe(mapContainer);
}
// После возвращения приложения на экран
document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
        setTimeout(resizeParkNearMap, 100);
    }
});
clearMapInitError();
// Убираем сообщение об ошибке после успешного запуска карты.
if (typeof window.clearParkNearInitError === 'function') {
    window.clearParkNearInitError();
}
// Центрируем карту на пользователе; парковки за пределами экрана не скрываем.
window.centerMapOnUserLocation = function() {
    if (!map || typeof getUserLocation !== 'function') return Promise.resolve(false);
    return getUserLocation()
        .then(coords => {
            if (!map) return false;
            if (myLocationPlacemark) {
                map.geoObjects.remove(myLocationPlacemark);
            }
            myLocationPlacemark = new ymaps.Placemark(
                [coords.lat, coords.lng],
                { hintContent: 'Вы здесь' },
                { preset: 'islands#blueCircleDotIcon' }
            );
            map.geoObjects.add(myLocationPlacemark);
            // Zoom 17 даёт на мобильном экране обзор ближайшего района (~500 м).
            map.setCenter([coords.lat, coords.lng], 17, { duration: 500 });
            // Запускаем геозону только после успешного получения разрешённой геолокации.
            if (typeof window.startParkingVisitDetection === 'function') {
                window.startParkingVisitDetection(true);
            }
            return true;
        })
        .catch(error => {
            // Таймаут геолокации не является ошибкой карты: сохраняем выбранный город.
            if (error?.code === 3) {
                console.info('Геолокация не ответила вовремя. Оставляем выбранный город.');
            } else {
                console.warn('Не удалось определить геолокацию. Оставляем выбранный город:', error);
            }
            return false;
        });
};

// Первый запрос при создании карты. Браузер сам запомнит разрешение пользователя.
// Не запрашиваем геолокацию автоматически: пользователь запускает её кнопкой #geoBtn.
        // ===== АВТОМАТИЧЕСКОЕ ОТОБРАЖЕНИЕ ПОЛИГОНОВ ПРИ ЗУМЕ >= 18 =====
map.events.add('zoomchange', function() {
    if (!map) return;
     Object.keys(mapMarkers).forEach(function(id) {
        const placemark = mapMarkers[id];
    if (!placemark) return;
        const polygon = placemark.properties.get('polygon');
     if (!polygon) return;
        // Показываем только полигон выбранной парковки.
        const isActive = activePolygon === polygon;
        polygon.options.set('visible', isActive);
    });
});
// Загружаем данные только после завершения перемещения/масштабирования карты.
map.events.add('boundschange', scheduleViewportParkingRefresh);
        // Событие click карты Яндекс.Карт срабатывает по свободной подложке;
        // клики по geoObjects обрабатываются их собственными обработчиками.
        // Поэтому дополнительная проверка event.target здесь не нужна:
        // она могла блокировать обычные нажатия по карте.
        map.events.add('click', function(event) {
            if (!map || !event) return;
            const coords = event.get('coords');
            if (Array.isArray(coords) && coords.length >= 2) {
                showMapPointAddress(coords);
            }
        });
        // ===== СОЗДАЁМ КЛАСТЕРИЗАТОР =====
        if (ENABLE_PARKING_CLUSTERS) {
            clusterer = new ymaps.Clusterer({
                gridSize: 120,
                minClusterSize: 2,
                maxZoom: 19,
                clusterDisableClickZoom: false,
                clusterOpenBalloonOnClick: false,
                
                // Кластер показывает суммарное количество свободных мест
clusterIconLayout: ymaps.templateLayoutFactory.createClass(
    '<div style="' +
        'width:64px;' +
        'height:64px;' +
        'box-sizing:border-box;' +
        'display:flex;' +
        'flex-direction:column;' +
        'align-items:center;' +
        'justify-content:center;' +
        'gap:1px;' +
        'border-radius:50%;' +
        'background:radial-gradient(circle at 35% 28%,rgba(38,57,76,0.98),rgba(8,20,34,0.98));' +
        'border:3px solid {{ properties.clusterColor }};' +
        'box-shadow:0 0 0 3px {{ properties.clusterGlow }},0 3px 9px rgba(0,0,0,0.48);' +
        'color:#FFFFFF;' +
        'font-family:Arial,sans-serif;' +
        'line-height:1;' +
        'text-align:center;' +
        'white-space:nowrap;' +
        '">' +
        '<span style="font-size:19px;font-weight:800;">{{ properties.parkingCount }}</span>' +
        '<span style="font-size:11px;font-weight:750;color:{{ properties.clusterColor }};">{{ properties.clusterOccupancyLabel }}</span>' +
    '</div>'
),

clusterIconShape: {
    type: 'Circle',
    coordinates: [0, 0],
    radius: 33
},

                clusterBalloonContentLayout:
                    ymaps.templateLayoutFactory.createClass(
                        '<div style="' +
                            'max-height:150px;' +
                            'overflow-y:auto;' +
                            'padding:6px 10px;' +
                            'font-size:13px;' +
                        '">' +
                            '{% for geoObject in properties.geoObjects %}' +
                                '<div style="' +
                                    'padding:6px 8px;' +
                                    'border-bottom:1px solid #eee;' +
                                    'cursor:pointer;' +
                                '">' +
                                    '<div style="font-weight:600;">' +
                                        '{{ geoObject.properties.name }}' +
                                    '</div>' +
                                    '<div style="font-size:12px;color:var(--text-secondary);">' +
                                        'Свободно: ' +
                                        '{{ geoObject.properties.freeSpots }}' +
                                        ' / ' +
                                        '{{ geoObject.properties.totalSpots }}' +
                                    '</div>' +
                                '</div>' +
                            '{% endfor %}' +
                        '</div>'
                    )
            });
// ===== РАСЧЁТ СВОЙСТВ ПРИ СОЗДАНИИ КЛАСТЕРА =====
// createCluster вызывается Яндекс.Картами до отрисовки кластера.
clusterer.createCluster = function(center, geoObjects) {
    // Создаём стандартный объект кластера Яндекс.Карт.
    const clusterPlacemark =
        ymaps.Clusterer.prototype.createCluster.call(
            this,
            center,
            geoObjects
        );
    let totalSpots = 0;
    let freeSpots = 0;
    let validParkingCount = 0;
    geoObjects.forEach(function(placemark) {
        const status = placemark.properties.get('occupancyStatus');
        // Не учитываем парковки без актуальных данных.
        if (!['free', 'limited', 'occupied'].includes(status)) {
            return;
        }
        const total = Math.max(
            0,
            Number(placemark.properties.get('totalSpots')) || 0
        );
        const free = Math.max(
            0,
            Number(placemark.properties.get('freeSpots')) || 0
        );
        if (total <= 0) return;
        totalSpots += total;
        freeSpots += Math.min(free, total);
        validParkingCount++;
    });
    const parkingCount = geoObjects.length;
    const unknownParkingCount = parkingCount - validParkingCount;
    // Рассчитываем процент занятых мест.
    const occupancyPercent = totalSpots > 0
        ? ((totalSpots - freeSpots) / totalSpots) * 100
        : null;
    let clusterColor;
    let clusterColorDark;
    let clusterGlow;
    // Цвет зависит от загруженности парковок.
    if (occupancyPercent === null) {
        clusterColor = '#64748B';
        clusterColorDark = '#475569';
        clusterGlow = 'rgba(100,116,139,0.30)';
    } else if (occupancyPercent <= 40) {
        clusterColor = '#20C982';
        clusterGlow = 'rgba(32,201,130,0.30)';
    } else if (occupancyPercent <= 70) {
        clusterColor = '#F5CE45';
        clusterGlow = 'rgba(245,206,69,0.30)';
    } else if (occupancyPercent <= 90) {
        clusterColor = '#FF982F';
        clusterGlow = 'rgba(255,152,47,0.32)';
    } else {
        clusterColor = '#FF4655';
        clusterGlow = 'rgba(255,70,85,0.34)';
    }
    // Сохраняем свойства до первой отрисовки кластера.
    clusterPlacemark.properties.set(
        'parkingCount',
        parkingCount
    );
    clusterPlacemark.properties.set(
        'totalSpots',
        totalSpots
    );
    clusterPlacemark.properties.set(
        'clusterDisplayCount',
        validParkingCount > 0 ? freeSpots : '–'
    );
    clusterPlacemark.properties.set(
        'validParkingCount',
        validParkingCount
    );
    clusterPlacemark.properties.set(
        'unknownParkingCount',
        unknownParkingCount
    );
    clusterPlacemark.properties.set(
        'occupancyPercent',
        occupancyPercent
    );
    // Если часть парковок не передала актуальную занятость, помечаем процент как приблизительный.
    const clusterOccupancyLabel = occupancyPercent === null
        ? '—'
        : (unknownParkingCount > 0 ? '~' : '') +
            Math.round(occupancyPercent) + '%';
    clusterPlacemark.properties.set(
        'clusterOccupancyLabel',
        clusterOccupancyLabel
    );
    clusterPlacemark.properties.set(
        'clusterColor',
        clusterColor
    );
   clusterPlacemark.properties.set(
    'clusterGlow',
    clusterGlow
);
// Повторно применяем макет после установки всех свойств.
// Это заставляет кластер обновить отображение.
clusterPlacemark.options.set(
    'iconLayout',
    this.options.get('clusterIconLayout')
);
return clusterPlacemark;
};
// Добавляем кластеризатор на карту
            map.geoObjects.add(clusterer);
            // На мобильных устройствах ручной zoom должен гарантированно
            // увеличивать масштаб. Фиксированный zoom 16 мог не менять карту
            // или даже отдалять её, если пользователь уже приблизил карту.
            // Кластеры отключаются на zoom > 19, поэтому последний шаг
            // переводит карту на zoom 20 и раскрывает входящие в кластер метки.
            clusterer.options.set('clusterDisableClickZoom', true);
            clusterer.events.add('click', function(e) {
                const cluster = e.get('target');
                if (!cluster || !cluster.geometry || !map) return;

                const coords = cluster.geometry.getCoordinates();
                const currentZoom = map.getZoom();
                const nextZoom = Math.min(Math.max(currentZoom + 2, 18), 20);

                map.setCenter(coords, nextZoom, {
                    duration: 400,
                    checkZoomRange: true
                });
            });
        }
 // ===== Обработчик кнопки добавления парковки =====
const addBtn = document.getElementById('addBtn');
if (addBtn) {
    addBtn.onclick = function() {
        if (!currentUser) {
            showPanel('home');
            return;
        }
        if (isDrawingMode) {
            cancelDrawing();
            return;
        }
        if (typeof window.startDrawingMode === 'function') {
            window.startDrawingMode();
        } else {
            console.error(
                'startDrawingMode не найдена. Проверь parking-creator.js'
            );
            if (typeof showToast === 'function') {
                showToast('Не удалось включить режим рисования');
            }
        }
    };
}
        const layerBtn = document.getElementById('layerSwitcher');
        let pressTimer = null;
        function showLayerMenu() {
            document.getElementById('layerMenu').classList.add('active');
        }
        layerBtn.addEventListener('mousedown', function(e) {
            pressTimer = setTimeout(function() { showLayerMenu(); pressTimer = null; }, 500);
        });
        layerBtn.addEventListener('mouseup', function(e) {
            if (pressTimer) {
                clearTimeout(pressTimer);
                pressTimer = null;
                const currentType = map.getType();
                const types = ['yandex#map', 'yandex#satellite', 'yandex#hybrid'];
                let idx = types.indexOf(currentType);
                if (idx === -1) idx = 0;
                const nextType = types[(idx + 1) % types.length];
                map.setType(nextType);
                syncMapLayerSelection(nextType);
                try { localStorage.setItem('parknear_map_type', nextType); } catch (error) { console.warn('Не удалось сохранить слой карты:', error); }
                updateMapTheme();
            }
        });
        layerBtn.addEventListener('touchstart', function(e) {
            pressTimer = setTimeout(function() { showLayerMenu(); pressTimer = null; }, 500);
        });
        layerBtn.addEventListener('touchend', function(e) {
            if (pressTimer) {
                clearTimeout(pressTimer);
                pressTimer = null;
                const currentType = map.getType();
                const types = ['yandex#map', 'yandex#satellite', 'yandex#hybrid'];
                let idx = types.indexOf(currentType);
                if (idx === -1) idx = 0;
                const nextType = types[(idx + 1) % types.length];
                map.setType(nextType);
                syncMapLayerSelection(nextType);
                try { localStorage.setItem('parknear_map_type', nextType); } catch (error) { console.warn('Не удалось сохранить слой карты:', error); }
                updateMapTheme();
            }
        });
        // ===== Кнопка геолокации =====
        document.getElementById('geoBtn').onclick = function() {
            if (!map) return;
            const btn = this;
            const originalContent = btn.innerHTML;
            btn.innerHTML = '<div class="spinner" style="width:20px;height:20px;border-width:2px;margin:0;"></div>';
            btn.disabled = true;
            getUserLocation()
                .then(function(coords) {
                    btn.innerHTML = originalContent;
                    btn.disabled = false;
                    if (myLocationPlacemark) map.geoObjects.remove(myLocationPlacemark);
                    myLocationPlacemark = new ymaps.Placemark([coords.lat, coords.lng], {
                        hintContent: 'Вы здесь',
                        balloonContent: '<strong>Ваше местоположение</strong>'
                    }, {
                        preset: 'islands#blueCircleDotIconWithCaption'
                    });
                    myLocationPlacemark.properties.set('caption', 'Вы здесь');
                    map.geoObjects.add(myLocationPlacemark);
                    map.setCenter([coords.lat, coords.lng], 16, { duration: 500 });
                    if (typeof window.startParkingVisitDetection === 'function') {
                        window.startParkingVisitDetection(true);
                    }
                })
                .catch(function(err) {
                    btn.innerHTML = originalContent;
                    btn.disabled = false;
                    console.error('Ошибка геолокации:', err);
                    let message = 'Не удалось определить ваше местоположение.';
                    if (err.message) message += ' ' + err.message;
                    alert(message);
                });
        };
        // ===== Автогеолокация через 1 секунду =====
        setTimeout(function() {
            getUserLocation()
                .then(function(coords) {
                    if (myLocationPlacemark) map.geoObjects.remove(myLocationPlacemark);
                    myLocationPlacemark = new ymaps.Placemark([coords.lat, coords.lng], {
                        hintContent: 'Вы здесь'
                    }, {
                        preset: 'islands#blueCircleDotIconWithCaption'
                    });
                    myLocationPlacemark.properties.set('caption', 'Вы здесь');
                    map.geoObjects.add(myLocationPlacemark);
                    map.setCenter([coords.lat, coords.lng], 14, { duration: 500 });
                })
                .catch(function() {
                    console.log('Автогеолокация не удалась');
                    showToast(
                        'Нажмите кнопку местоположения, чтобы определить ваше местоположение',
                        4000
                        );
                });
        }, 1000);
// ============================================
// ЗАГРУЗКА ПАРКОВОК ПОСЛЕ ПОЛНОЙ ИНИЦИАЛИЗАЦИИ КАРТЫ
// ============================================
console.log('Загружаем парковки после инициализации карты');
loadAllParkings(
    currentCity || '',
    false
).then(() => {
    console.log(
        'Парковки обработаны:',
        Object.keys(parkingDataCache).length
    );
    console.log(
        'Создано маркеров:',
        Object.keys(mapMarkers).length
    );
}).catch(error => {
    console.error(
        'Не удалось загрузить парковки:',
        error
    );
});
// Запускаем автоматическое обновление статусов парковок.
startParkingOccupancyRefresh();
       // ===== Скрываем сплеш-экран =====
setTimeout(function() {
    const splash = document.getElementById('splashScreen');
    if (splash) {
        splash.classList.add('splash-hidden');
        setTimeout(function() {
            splash.remove();
        }, 700);
    }
}, 5000);
    } catch (e) {
    console.error('❌ Ошибка инициализации ParkNear:', e);
    if (map) {
        console.error('Карта создана, но произошла ошибка при настройке.');
        return;
    }
    showMapInitError('Не удалось инициализировать карту. Проверьте подключение к интернету.');
  }
}

function getParkingMarkerOccupancy(data) {
    const result = typeof window.getParkingOccupancyStatus === 'function'
        ? window.getParkingOccupancyStatus(data)
        : {
            status: 'unknown',
            totalSpots: 0,
            occupiedSpots: 0,
            freeSpots: 0
        };
    // Цвет маркера использует ту же шкалу занятости, что и кластер.
    // Границы намеренно совпадают с createCluster в этом файле:
    // <=40% — зелёный, <=70% — жёлтый, <=90% — оранжевый, >90% — красный.
    const ratio = result.totalSpots > 0
        ? result.occupiedSpots / result.totalSpots
        : null;
    const color = ratio === null
        ? '#64748B'
        : ratio <= 0.4
            ? '#20C982'
            : ratio <= 0.7
                ? '#F5CE45'
                : ratio <= 0.9
                    ? '#FF982F'
                    : '#FF4655';
    return {
        ...result,
        color
    };
}
function createParkingStallOverlays(data) {
    const layoutType = data?.layoutType || 'perpendicular';
    if (
        !['perpendicular', 'angled'].includes(layoutType) ||
        !Array.isArray(data.coordinates) ||
        data.coordinates.length < 3 ||
        !window.ParkNearParkingLayout ||
        typeof window.ParkNearParkingLayout.generateParkingStalls !== 'function' ||
        typeof ymaps === 'undefined'
    ) return [];

    const stalls = window.ParkNearParkingLayout.generateParkingStalls(
        data.coordinates,
        layoutType
    );
    const overlays = [];

    stalls.forEach((coordinates, index) => {
        const angled = layoutType === 'angled';
        const polygon = new ymaps.Polygon(
            [coordinates],
            {},
            {
                fillColor: angled ? '#4388F044' : '#FFFFFF08',
                strokeColor: angled ? '#77ADFF' : '#FFFFFF',
                strokeWidth: angled ? 2 : 1.5,
                strokeOpacity: 0.95,
                visible: false,
                zIndex: 1001,
                interactivityModel: 'default#transparent',
                openBalloonOnClick: false,
                openHintOnHover: false
            }
        );
        overlays.push(polygon);

        if (angled) {
            const center = coordinates.reduce((sum, point) => [
                sum[0] + Number(point[0]) / coordinates.length,
                sum[1] + Number(point[1]) / coordinates.length
            ], [0, 0]);
            const label = new ymaps.Placemark(
                center,
                { iconContent: String(index + 1) },
                {
                    preset: 'islands#blueCircleIcon',
                    iconColor: '#397FEA',
                    visible: false,
                    zIndex: 1002,
                    interactivityModel: 'default#transparent',
                    openBalloonOnClick: false,
                    openHintOnHover: false
                }
            );
            overlays.push(label);
        }
    });

    return overlays;
}
function ensureParkingStallOverlays(placemark) {
    if (!placemark) return [];
    const existing = placemark.properties.get('stallOverlays') || [];
    if (existing.length) return existing;

    const data = placemark.properties.get('parkingData');
    if (!data || !Array.isArray(data.coordinates) || data.coordinates.length < 3) {
        return [];
    }

    // Расчёт геометрии и создание объектов карты выполняются только для
    // выбранной парковки, а не для каждой зоны при первоначальной загрузке.
    const overlays = createParkingStallOverlays(data);
    overlays.forEach(overlay => map.geoObjects.add(overlay));
    placemark.properties.set('stallOverlays', overlays);
    return overlays;
}
function setParkingStallOverlaysVisible(placemark, visible) {
    const overlays = placemark?.properties.get('stallOverlays') || [];
    overlays.forEach(overlay => overlay.options.set('visible', visible));
}
function removeParkingStallOverlays(placemark) {
    const overlays = placemark?.properties.get('stallOverlays') || [];
    overlays.forEach(polygon => map.geoObjects.remove(polygon));
    if (placemark) placemark.properties.set('stallOverlays', []);
}
function hideAllParkingStallOverlays() {
    Object.values(mapMarkers).forEach(placemark =>
        setParkingStallOverlaysVisible(placemark, false)
    );
}

// Перерисовка маркеров не должна сбрасывать выбранную пользователем парковку.
// currentParkingId хранится в app.js и очищается только при закрытии карточки.
function restoreActiveParkingPolygon() {
    if (
        !map ||
        typeof currentParkingId === 'undefined' ||
        currentParkingId === null
    ) {
        if (activePolygon) {
            activePolygon.options.set('visible', false);
        }
        activePolygon = null;
        return false;
    }

    const selectedPlacemark = mapMarkers[String(currentParkingId)];
    const selectedPolygon = selectedPlacemark?.properties.get('polygon');

    if (!selectedPolygon || !selectedPolygon.geometry) {
        if (activePolygon) {
            activePolygon.options.set('visible', false);
        }
        activePolygon = null;
        return false;
    }

    if (activePolygon && activePolygon !== selectedPolygon) {
        activePolygon.options.set('visible', false);
    }

    activePolygon = selectedPolygon;
    selectedPolygon.options.set({
        visible: true,
        zIndex: 1000
    });
    return true;
}

function addMarkerToMap(id, data) {
    if (!map || !data || typeof ymaps === 'undefined') {
        return;
    }
    // Удаляем старый маркер, если он существует.
    if (mapMarkers[id]) {
        const oldPlacemark = mapMarkers[id];
        const oldPolygon = oldPlacemark.properties.get('polygon');
        removeParkingStallOverlays(oldPlacemark);
        if (clusterer) {
            clusterer.remove(oldPlacemark);
        } else {
            map.geoObjects.remove(oldPlacemark);
        }
        if (oldPolygon) {
            map.geoObjects.remove(oldPolygon);
        }
        delete mapMarkers[id];
    }
    // Получаем занятость по общей логике приложения.
      const occupancy = getParkingMarkerOccupancy(data);
      const totalSpots = occupancy.totalSpots;
      const occupiedSpots = occupancy.occupiedSpots;
      const freeSpots = occupancy.freeSpots;
      const status = occupancy.status;
      const color = occupancy.color;

      const markerContent =
        status === 'unknown' || status === 'stale'
        ? '–'
        : String(freeSpots);
    // Определяем координаты центра парковки.
    let centerLat = Number(data.lat);
    let centerLng = Number(data.lng);
    if (Array.isArray(data.coordinates) && data.coordinates.length > 0) {
        let latSum = 0;
        let lngSum = 0;
        let validPoints = 0;
    data.coordinates.forEach(function(point) {
            if (
                Array.isArray(point) &&
                point.length >= 2 &&
                Number.isFinite(Number(point[0])) &&
                Number.isFinite(Number(point[1]))
            ) {
                latSum += Number(point[0]);
                lngSum += Number(point[1]);
                validPoints++;
            }
        });
        if (validPoints > 0) {
            centerLat = latSum / validPoints;
            centerLng = lngSum / validPoints;
        }
    }
    // Не создаём маркер с некорректными координатами.
    if (
        !Number.isFinite(centerLat) ||
        !Number.isFinite(centerLng)
    ) {
        console.warn('Некорректные координаты парковки:', id, data);
        return;
    }
    // Создаём полигон парковочной зоны.
    let polygon = null;
    if (Array.isArray(data.coordinates) && data.coordinates.length >= 3) {
        polygon = new ymaps.Polygon(
            [data.coordinates],
            {},
           {
               fillColor: color + '33',
               strokeColor: color,
               strokeWidth: 2,
               visible: false,
               zIndex: 5,
               interactivityModel: 'default#transparent',
               openBalloonOnClick: false,
               openHintOnHover: false
            }
        );
        map.geoObjects.add(polygon);
        polygon.__parkingId = id;
    }
    // Шаблоны парковочных мест создаются лениво при выборе зоны.
    // На карте могут быть сотни парковок, но одновременно нужен только один набор.
    const stallOverlays = [];
    // Создаём маркер.
    const placemark = new ymaps.Placemark(
        [centerLat, centerLng],
    {
            hintContent: escapeHtml(data.name || 'Парковка'),
            name: data.name || 'Парковка',
            freeSpots: freeSpots,
            totalSpots: totalSpots,
            occupiedSpots: occupiedSpots,
             occupancyStatus: status,
             parkingId: id,
             polygon: polygon,
             stallOverlays: stallOverlays,
             parkingData: data,
             layoutType: data.layoutType || 'perpendicular',
             iconContent: markerContent
        },
          {
             preset: 'islands#blueCircleIcon',
             iconColor: color
         }
    );
    // Обработка нажатия на маркер. Показываем только контур зоны,
    // без автоматически сгенерированных шаблонов парковочных мест.
    placemark.events.add('click', function() {
        hideAllParkingStallOverlays();
        const selectedPolygon = placemark.properties.get('polygon');
        if (activePolygon && activePolygon !== selectedPolygon) {
            activePolygon.options.set('visible', false);
        }
        if (selectedPolygon && selectedPolygon.geometry) {
            activePolygon = selectedPolygon;
         selectedPolygon.options.set({
                visible: true,
                zIndex: 1000
            });
            const bounds = selectedPolygon.geometry.getBounds();
              if (bounds) {
                map.setBounds(bounds, {
                    checkZoomRange: true,
                    zoomMargin: [40, 40, 280, 40],
                    duration: 350
                });
            }
        } else {
            activePolygon = null;
            map.setCenter(
                [centerLat, centerLng],
                18,
                {
                    duration: 350,
                    checkZoomRange: true
                }
            );
        }
 openCenterSheet(id, data);
        if (map.balloon) {
            map.balloon.close();
        }
    });
    // Добавляем маркер в зависимости от режима.
    if (
        typeof ENABLE_PARKING_CLUSTERS !== 'undefined' &&
        ENABLE_PARKING_CLUSTERS &&
        clusterer
    ) {
        clusterer.add(placemark);
    } else {
        map.geoObjects.add(placemark);
    }
    // Сохраняем ссылку на маркер.
    mapMarkers[id] = placemark;
    // Если добавляется выбранная парковка, возвращаем её контур на карту.
    restoreActiveParkingPolygon();
    // Обновляем счётчик свободных мест.
    if (typeof updateTotalFreeCircle === 'function') {
        updateTotalFreeCircle();
    }
}
function updateParkingMarker(id, data) {
    if (!map || !data) return;
      const placemark = mapMarkers[id];
    if (!placemark) {
        addMarkerToMap(id, data);
        return;
    }
    const occupancy = getParkingMarkerOccupancy(data);
    const totalSpots = occupancy.totalSpots;
    const occupiedSpots = occupancy.occupiedSpots;
    const freeSpots = occupancy.freeSpots;
    const status = occupancy.status;
    const color = occupancy.color;

    const markerContent =
        status === 'unknown' || status === 'stale'
          ? '–'
          : String(freeSpots);
    // Обновляем свойства маркера.
    placemark.properties.set({
        name: data.name || 'Парковка',
        hintContent: escapeHtml(data.name || 'Парковка'),
        freeSpots: freeSpots,
        totalSpots: totalSpots,
        occupiedSpots: occupiedSpots,
        occupancyStatus: status,
        parkingId: id,
        iconContent: markerContent
    });
    placemark.options.set('iconColor', color);
    // Обновляем координаты маркера.
    const lat = Number(data.lat);
    const lng = Number(data.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
        placemark.geometry.setCoordinates([lat, lng]);
    }
    // Обновляем полигон парковочной зоны.
    const oldPolygon = placemark.properties.get('polygon');
    const newCoords = Array.isArray(data.coordinates)
        ? data.coordinates
        : [];
    const hasValidPolygon = newCoords.length >= 3;
     let oldCoords = null;
    if (oldPolygon && oldPolygon.geometry) {
        const polygonCoordinates =
            oldPolygon.geometry.getCoordinates();
        oldCoords = Array.isArray(polygonCoordinates)
            ? polygonCoordinates[0]
            : null;
    }
    const coordinatesChanged =
        JSON.stringify(oldCoords) !== JSON.stringify(newCoords);
    const previousLayoutType = placemark.properties.get('layoutType') || 'perpendicular';
    const nextLayoutType = data.layoutType || 'perpendicular';
    const layoutChanged = previousLayoutType !== nextLayoutType;
    // Удаляем старый полигон, если координаты изменились
    // или новые координаты отсутствуют.
    if (oldPolygon && (!hasValidPolygon || coordinatesChanged)) {
        map.geoObjects.remove(oldPolygon);
        placemark.properties.set('polygon', null);
        if (activePolygon === oldPolygon) {
            activePolygon = null;
        }
    }
    if (coordinatesChanged || layoutChanged) {
        // Старые шаблоны сбрасываются. Новая геометрия будет построена
        // только если пользователь откроет эту парковку.
        removeParkingStallOverlays(placemark);
    }
    placemark.properties.set('parkingData', data);
    placemark.properties.set('layoutType', nextLayoutType);
    // Создаём новый полигон или обновляем его стиль.
    if (hasValidPolygon) {
        let polygon = placemark.properties.get('polygon');
        if (!polygon) {
            polygon = new ymaps.Polygon(
                [data.coordinates],
                {},
                {
                    fillColor: color + '99',
                    strokeColor: color,
                    strokeWidth: 2,
                    strokeOpacity: 1,
                    fillOpacity: 0.6,
                    visible: false,
                     zIndex: 5,
                     interactivityModel: 'default#transparent',
                     openBalloonOnClick: false,
                     openHintOnHover: false
                }
            );
            polygon.__parkingId = id;
            map.geoObjects.add(polygon);
            placemark.properties.set('polygon', polygon);
        } else {
            polygon.options.set({
                fillColor: color + '33',
                strokeColor: color
            });
        }
    }
    // Обновление геометрии не должно скрывать контур выбранной парковки.
    restoreActiveParkingPolygon();

    // Обновляем кэш парковок.
    if (
        typeof parkingDataCache !== 'undefined' &&
        parkingDataCache[id]
    ) {
        parkingDataCache[id] = {
            ...parkingDataCache[id],
            ...data,
            id: id,
            totalSpots: totalSpots,
            occupiedSpots: occupiedSpots
        };
    }
    // Пересчитываем кластеры после обновления парковки.
    if (
        ENABLE_PARKING_CLUSTERS &&
        typeof refreshParkingClusters === 'function'
    ) {
        refreshParkingClusters();
    }
    // Обновляем общий счётчик свободных мест.
    if (typeof updateTotalFreeCircle === 'function') {
        updateTotalFreeCircle();
    }
}
function refreshParkingMarker(parkingId) {
    const id = parkingId || currentParkingId;
    if (!id) return;
    const data = parkingDataCache[id];
    if (!data) return;
    updateParkingMarker(id, data);
}
function refreshParkingClusters() {
    if (
        !map ||
        !ENABLE_PARKING_CLUSTERS ||
        !clusterer
    ) {
        return;
    }
    const markers = Object.values(mapMarkers).filter(Boolean);
    // Удаляем маркеры из текущих кластеров.
    clusterer.removeAll();
    // Добавляем актуальные маркеры повторно.
    if (markers.length > 0) {
        clusterer.add(markers);
    }
}
function removeParkingMarker(id) {
    const placemark = mapMarkers[id];
    if (!placemark || !map) return;
    const polygon = placemark.properties.get('polygon');
    removeParkingStallOverlays(placemark);
    if (polygon) {
        map.geoObjects.remove(polygon);
        if (activePolygon === polygon) activePolygon = null;
    }
    if (clusterer) {
        clusterer.remove(placemark);
    } else {
        map.geoObjects.remove(placemark);
    }
    delete mapMarkers[id];
}
function clearAllMarkers() {
    if (clusterer) {
        clusterer.removeAll();
    }
    Object.keys(mapMarkers).forEach(function(id) {
        const placemark = mapMarkers[id];
        if (!placemark) return;
        const polygon = placemark.properties.get('polygon');
        removeParkingStallOverlays(placemark);
        if (polygon) {
            map.geoObjects.remove(polygon);
        }
        // При выключенных кластерах маркер находится прямо на карте.
        if (!clusterer) {
            map.geoObjects.remove(placemark);
        }
    });
    mapMarkers = {};
    if (activePolygon) {
        map.geoObjects.remove(activePolygon);
        activePolygon = null;
    }
    if (typeof updateTotalFreeCircle === 'function') {
        updateTotalFreeCircle();
    }
}
function loadAllParkings(city = '', force = false, requireCachePersistence = false) {
    // Полный snapshot при устаревшем change-cursor всегда загружается для всех городов.
    const selectedCity = requireCachePersistence
        ? ''
        : String(city || currentCity || '').trim();
    function renderMarkers(data) {
        // Если карта ещё не готова, сохраняем данные.
        // Маркеры будут добавлены после повторного вызова функции.
        if (!map) {
            console.warn(
                'Карта ещё не инициализирована. Данные сохранены в кэше.'
            );
            return false;
        }
        clearAllMarkers();
        const entries = Object.entries(data || {});
        const viewportBounds = getParkingViewportBounds();
        const cityEntries = entries.filter(([, parking]) =>
            !selectedCity ||
            normalizeCity(getParkingCity(parking)) === normalizeCity(selectedCity)
        );
        const coordinateEntries = cityEntries.filter(([, parking]) => {
            const lat = Number(parking?.lat ?? parking?.latitude);
            const lng = Number(parking?.lng ?? parking?.longitude);
            return Number.isFinite(lat) &&
                Number.isFinite(lng) &&
                Math.abs(lat) <= 90 &&
                Math.abs(lng) <= 180;
        });
        const visibleEntries = cityEntries.filter(([, parking]) =>
            isParkingInsideCurrentViewport(parking, viewportBounds)
        );
        if (selectedCity && visibleEntries.length === 0) {
           console.warn('Для выбранного города парковки не найдены:', {
        selectedCity,
        parkingCities: [...new Set(entries.map(([, parking]) => parking.city).filter(Boolean))]
    });
}
let markerCount = 0;
        visibleEntries.forEach(([id, parking]) => {
            try {
                addMarkerToMap(id, parking);
                markerCount++;
            } catch (error) {
                console.error(
                    'Ошибка создания маркера:',
                    id,
                    error
                );
            }
        });
        updateTotalFreeCircle();
        console.log('Отображение парковок:', {
            total: entries.length,
            cityMatches: cityEntries.length,
            validCoordinates: coordinateEntries.length,
            visible: visibleEntries.length,
            markers: markerCount,
            city: selectedCity || 'все города',
            viewportBounds
        });
        if (entries.length > 0 && visibleEntries.length === 0) {
            console.warn('ParkNear: все парковки отфильтрованы до создания маркеров:', {
                selectedCity: selectedCity || null,
                total: entries.length,
                cityMatches: cityEntries.length,
                validCoordinates: coordinateEntries.length,
                outsideViewport: coordinateEntries.length - coordinateEntries.filter(
                    ([, parking]) => isParkingInsideCurrentViewport(parking, viewportBounds)
                ).length,
                viewportBounds,
                samples: entries.slice(0, 5).map(([id, parking]) => ({
                    id,
                    city: getParkingCity(parking),
                    lat: parking?.lat ?? parking?.latitude,
                    lng: parking?.lng ?? parking?.longitude
                }))
            });
        }
        return true;
    }

    // Сразу восстанавливаем последний локальный снимок, не дожидаясь ответа сервера.
    if (Object.keys(parkingDataCache).length === 0) {
        try {
            const savedCache = localStorage.getItem('parkingCache');
            if (savedCache) {
                const parsedCache = JSON.parse(savedCache);
                if (parsedCache.data && typeof parsedCache.data === 'object') {
                    parkingDataCache = parsedCache.data;
                    lastDataRefresh = Number(parsedCache.timestamp) || 0;
                }
            }
        } catch (error) {
            console.warn('Не удалось прочитать локальный кэш парковок:', error);
        }
    }
    if (Object.keys(parkingDataCache).length > 0) {
        renderMarkers(parkingDataCache);
    }

    // Если загрузка уже выполняется, используем тот же запрос.
if (parkingsLoadPromise) {
    return parkingsLoadPromise.then(() => {
        renderMarkers(parkingDataCache);
        return true;
    });
}
    // Используем кэш, если он актуален.
    if (
        !force &&
        !requireCachePersistence &&
        Date.now() - lastDataRefresh < 30000 &&
        Object.keys(parkingDataCache).length > 0
    ) {
        renderMarkers(parkingDataCache);
        return Promise.resolve(true);
    }
    if (!window.PARKNEAR_API_URL) {
        return Promise.reject(
            new Error('Не задан адрес API Park Near')
        );
    }
    const viewportBounds = requireCachePersistence
        ? null
        : getParkingViewportBounds();
    if (!requireCachePersistence && !viewportBounds) {
        // app.js может запросить данные до завершения ymaps.ready(); initMap повторит загрузку.
        return Promise.resolve(false);
    }
    const requestPromise = (async () => {
        // При resync строим новый полный snapshot; обычная загрузка дополняет кэш областей.
        const newCache = requireCachePersistence ? {} : { ...parkingDataCache };
        const pageSize = 500;
        let cursor = '';
        let hasMore = true;
        while (hasMore) {
            const url = new URL('/api/parkings', window.PARKNEAR_API_URL);
            url.searchParams.set('limit', String(pageSize));
            if (requireCachePersistence) {
                // Полный snapshot использует keyset cursor без фильтра viewport.
                url.searchParams.set('cursor', cursor);
            } else {
                url.searchParams.set('minLat', String(viewportBounds.minLat));
                url.searchParams.set('maxLat', String(viewportBounds.maxLat));
                url.searchParams.set('minLng', String(viewportBounds.minLng));
                url.searchParams.set('maxLng', String(viewportBounds.maxLng));
                if (selectedCity) url.searchParams.set('city', selectedCity);
                if (cursor) url.searchParams.set('cursor', cursor);
            }
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 6000);
            let response;
            try {
                response = await fetch(url.toString(), {
                    method: 'GET', cache: 'no-store',
                    headers: { 'Accept': 'application/json' },
                    signal: controller.signal
                });
            } finally {
                clearTimeout(timeoutId);
            }
            const responseText = await response.text();
            let result;
            try {
                result = JSON.parse(responseText);
            } catch (error) {
                throw new Error(`Некорректный ответ сервера HTTP ${response.status}: ${responseText.slice(0, 300)}`);
            }
            if (!response.ok) throw new Error(result.error || `Ошибка сервера: ${response.status}`);
            if (!result.success || !Array.isArray(result.parkings) ||
                typeof result.hasMore !== 'boolean' ||
                typeof result.nextCursor !== 'string') {
                throw new Error('Сервер вернул некорректный список парковок или курсор');
            }
            if (requireCachePersistence) {
                const pageIds = result.parkings.map(node => {
                    if (!node || node.id === undefined || node.id === null) {
                        throw new Error('Полный снимок содержит запись без идентификатора');
                    }
                    return String(node.id);
                });
                let previousId = cursor;
                for (const id of pageIds) {
                    if (!id || (previousId && id <= previousId)) {
                        throw new Error('Полный снимок содержит нарушенную последовательность ID');
                    }
                    previousId = id;
                }
                const expectedNextCursor = pageIds.length
                    ? pageIds[pageIds.length - 1]
                    : cursor;
                if (
                    result.nextCursor !== expectedNextCursor ||
                    (result.hasMore && result.parkings.length !== pageSize) ||
                    (!result.hasMore && result.parkings.length > pageSize)
                ) {
                    throw new Error('Сервер вернул некорректный курсор пагинации полного снимка');
                }
            } else if (result.hasMore && (!result.parkings.length || result.nextCursor === cursor)) {
                throw new Error('Сервер вернул некорректный курсор пагинации парковок');
            }
            cursor = result.nextCursor;
            hasMore = result.hasMore;
            result.parkings.forEach(node => {
                if (!node) {
                    if (requireCachePersistence) {
                        throw new Error('Полный снимок содержит пустую запись парковки');
                    }
                    return;
                }
                const id = String(node.id || '');
                if (!id) {
                    if (requireCachePersistence) {
                        throw new Error('Полный снимок содержит парковку без идентификатора');
                    }
                    return;
                }
                const lat = Number(node.lat ?? node.latitude);
                const lng = Number(node.lng ?? node.longitude);
                if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
                    if (requireCachePersistence) {
                        throw new Error(`Полный снимок содержит некорректные координаты парковки: ${id}`);
                    }
                    console.warn('Некорректные координаты парковки:', id, node);
                    return;
                }
                const totalSpots = Math.max(0, Number(node.totalSpots) || 0);
                const occupiedSpots = Math.min(totalSpots, Math.max(0, Number(node.occupiedSpots) || 0));
                newCache[id] = { ...node, id, lat, lng, totalSpots, occupiedSpots, _dbPath: null };
            });
        }
        // Сохраняем кэш только после успешной загрузки всех страниц.
        parkingDataCache = newCache;
    parkingApiLoadVersion++;
    lastDataRefresh = Date.now();
    window.isOfflineMode = false;
    try {
        localStorage.setItem(
            'parkingCache',
            JSON.stringify({
                city: 'all',
                data: newCache,
                timestamp: Date.now()
            })
        );
    } catch (error) {
        console.warn('Не удалось сохранить кэш парковок:', error);
    }
    if (window.ParkNearOffline) {
        try {
            // Дожидаемся завершения транзакции IndexedDB до подтверждения полной синхронизации.
            await window.ParkNearOffline.saveParkings(newCache);
            console.log(
                'Парковки сохранены в IndexedDB:',
                Object.keys(newCache).length
            );
        } catch (error) {
            console.warn('Ошибка сохранения парковок в IndexedDB:', error);
            if (requireCachePersistence) throw error;
        }
    } else if (requireCachePersistence) {
        throw new Error('IndexedDB недоступна: полный кэш парковок не сохранён');
    }
    renderMarkers(newCache);
    console.log(
        'Парковки загружены из PostgreSQL:',
        Object.keys(newCache).length
    );
    return true;
})()
.catch(async error => {
    console.warn('Не удалось загрузить парковки из PostgreSQL:', error);
    // При обязательном сохранении кэша нельзя подтверждать resync через офлайн-кэш.
    if (requireCachePersistence) throw error;
    // navigator.onLine может оставаться true при блокировке или обрывах мобильной сети.
    // При любой ошибке запроса пробуем показать последнюю сохранённую копию.
    window.isOfflineMode = true;
    try {
        let cachedParkings = {};
        // Сначала пробуем восстановить парковки из IndexedDB.
        if (window.ParkNearOffline) {
            try {
                cachedParkings = await window.ParkNearOffline.getParkings();
            } catch (storageError) {
                console.warn('IndexedDB недоступна, пробуем localStorage:', storageError);
            }
        }
        // Если IndexedDB пуста или недоступна, используем localStorage.
        if (!Object.keys(cachedParkings).length) {
            const savedCache = localStorage.getItem('parkingCache');
            if (savedCache) {
                const parsedCache = JSON.parse(savedCache);
                cachedParkings = parsedCache.data || {};
                lastDataRefresh = Number(parsedCache.timestamp) || 0;
            }
        }
        if (!Object.keys(cachedParkings).length) {
            throw new Error('Сохранённые парковки не найдены');
        }
        parkingDataCache = cachedParkings;
        renderMarkers(cachedParkings);
        console.log(
            'Офлайн-режим: восстановлено парковок:',
            Object.keys(cachedParkings).length
        );
        if (typeof showToast === 'function') {
            showToast('Нет связи с сервером. Показаны сохранённые парковки.');
        }
        return true;
    } catch (cacheError) {
        console.warn('Не удалось восстановить парковки:', cacheError);
        throw error;
    }
});
    parkingsLoadPromise = requestPromise.finally(() => {
        parkingsLoadPromise = null;
        if (pendingViewportRefresh) {
            pendingViewportRefresh = false;
            // Повторно проходим через debounce/cooldown и берём актуальные bounds.
            scheduleViewportParkingRefresh();
        }
    });
    return parkingsLoadPromise;
}
let syncParkingChangesPromise = null;

function syncParkingChanges() {
    if (syncParkingChangesPromise) return syncParkingChangesPromise;

    const requestPromise = performParkingChangesSync();
    syncParkingChangesPromise = requestPromise.finally(() => {
        syncParkingChangesPromise = null;
    });
    return syncParkingChangesPromise;
}

async function performParkingChangesSync() {
    if (!navigator.onLine || !window.PARKNEAR_API_URL || parkingsLoadPromise) return;
    if (!window.ParkNearOffline) return;

    let cursor = await window.ParkNearOffline.getUserData('parkingChangesCursor');
    if (cursor === null || cursor === undefined) {
        cursor = '0';
        await window.ParkNearOffline.saveUserData('parkingChangesCursor', cursor);
    }

    const initialCursor = String(cursor);
    let nextCursor = initialCursor;
    let hasMore = true;
    const changedIds = new Set();
    // Keep all page changes isolated until every page has been fetched and validated.
    const stagedParkingCache = { ...(parkingDataCache || {}) };

    while (hasMore) {
        const url = new URL('/api/parking-changes', window.PARKNEAR_API_URL);
        url.searchParams.set('cursor', nextCursor);
        url.searchParams.set('limit', '500');

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        let response;
        let responseText;
        try {
            response = await fetch(url.toString(), {
                method: 'GET',
                cache: 'no-store',
                headers: { 'Accept': 'application/json' },
                signal: controller.signal
            });
            // Keep the timeout active while the response body is being received too.
            responseText = await response.text();
        } finally {
            clearTimeout(timeoutId);
        }
        let result;
        try {
            result = JSON.parse(responseText);
        } catch (error) {
            throw new Error(`Некорректный ответ синхронизации HTTP ${response.status}: ${responseText.slice(0, 300)}`);
        }
        if (!response.ok || !result.success) {
            throw new Error(result.error || `Ошибка синхронизации: HTTP ${response.status}`);
        }

        if (result.resyncRequired === true) {
            if (!/^\d{1,19}$/.test(String(result.snapshotCursor)) ||
                BigInt(result.snapshotCursor) > 9223372036854775807n) {
                throw new Error('Сервер вернул некорректный курсор полной синхронизации');
            }
            await loadAllParkings('', true, true);
            await window.ParkNearOffline.saveUserData(
                'parkingChangesCursor',
                String(result.snapshotCursor)
            );
            console.log('Кэш парковок полностью восстановлен после устаревшего курсора');
            return true;
        }

        if (
            !Array.isArray(result.changes) ||
            typeof result.hasMore !== 'boolean' ||
            typeof result.nextCursor !== 'string' ||
            !/^\d{1,19}$/.test(result.nextCursor) ||
            BigInt(result.nextCursor) > 9223372036854775807n
        ) {
            throw new Error('Сервер вернул некорректный ответ синхронизации парковок');
        }

        // Validate the complete page before staging any of its changes.
        let previousChangeCursor = nextCursor;
        for (const change of result.changes) {
            if (
                !change ||
                typeof change !== 'object' ||
                typeof change.cursor !== 'string' ||
                !/^\d{1,19}$/.test(change.cursor) ||
                BigInt(change.cursor) > 9223372036854775807n ||
                BigInt(change.cursor) <= BigInt(previousChangeCursor) ||
                BigInt(change.cursor) > BigInt(result.nextCursor) ||
                typeof change.parkingId !== 'string' ||
                !change.parkingId.trim() ||
                !['upsert', 'delete'].includes(change.operation)
            ) {
                throw new Error('Сервер вернул некорректную запись в журнале парковок');
            }
            if (
                (change.operation === 'upsert' &&
                    (!change.parking || typeof change.parking !== 'object' ||
                     Array.isArray(change.parking) ||
                     String(change.parking.id || '') !== change.parkingId)) ||
                (change.operation === 'delete' && change.parking !== null)
            ) {
                throw new Error('Сервер вернул некорректные данные парковки в журнале изменений');
            }
            previousChangeCursor = change.cursor;
        }

        if (
            (result.changes.length === 0 && result.nextCursor !== nextCursor) ||
            (result.changes.length > 0 &&
                result.nextCursor !== result.changes[result.changes.length - 1].cursor)
        ) {
            throw new Error('Курсор синхронизации не соответствует полученным изменениям');
        }

        for (const change of result.changes) {
            const id = change.parkingId;
            if (change.operation === 'delete') {
                delete stagedParkingCache[id];
                changedIds.add(id);
                continue;
            }

            const node = change.parking;
            const lat = Number(node.lat);
            const lng = Number(node.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
                Math.abs(lat) > 90 || Math.abs(lng) > 180) {
                // Do not turn a malformed upsert into a deletion: keep the previous
                // cache and cursor so this record can be retried after server repair.
                throw new Error(`Сервер вернул некорректные координаты парковки: ${id}`);
            }

            const totalSpots = Math.max(0, Number(node.totalSpots) || 0);
            const occupiedSpots = Math.min(
                totalSpots,
                Math.max(0, Number(node.occupiedSpots) || 0)
            );
            stagedParkingCache[id] = {
                ...node,
                id,
                lat,
                lng,
                totalSpots,
                occupiedSpots,
                _dbPath: null
            };
            changedIds.add(id);
        }

        nextCursor = result.nextCursor;
        hasMore = result.hasMore;
        if (result.changes.length === 0) hasMore = false;
    }

    if (nextCursor !== initialCursor) {
        // Persist the complete staged snapshot before advancing its change cursor.
        // If cursor persistence fails, replaying the same changes is safe/idempotent.
        await window.ParkNearOffline.saveParkings(stagedParkingCache);
        try {
            localStorage.setItem('parkingCache', JSON.stringify({
                city: 'all',
                data: stagedParkingCache,
                timestamp: Date.now()
            }));
        } catch (error) {
            console.warn('Не удалось сохранить локальную копию парковок:', error);
        }
        await window.ParkNearOffline.saveUserData('parkingChangesCursor', nextCursor);

        parkingDataCache = stagedParkingCache;
        lastDataRefresh = Date.now();

        // Update map objects only after the full change batch is durable.
        for (const id of changedIds) {
            const parking = parkingDataCache[id];
            if (!parking) {
                removeParkingMarker(id);
                continue;
            }
            const visible = (!currentCity ||
                normalizeCity(getParkingCity(parking)) === normalizeCity(currentCity)) &&
                isParkingInsideCurrentViewport(parking);
            if (visible && map) {
                addMarkerToMap(id, parking);
            } else {
                removeParkingMarker(id);
            }
        }

        if (map && changedIds.size) updateTotalFreeCircle();

        const activeParkingId = String(currentParkingId || '');
        const centerSheet = document.getElementById('centerSheet');
        if (
            activeParkingId &&
            changedIds.has(activeParkingId) &&
            centerSheet &&
            centerSheet.classList.contains('active') &&
            typeof window.openCenterSheet === 'function' &&
            parkingDataCache[activeParkingId]
        ) {
            window.openCenterSheet(
                activeParkingId,
                parkingDataCache[activeParkingId]
            ).catch(error => {
                console.warn('Не удалось обновить открытую карточку парковки:', error);
            });
        }

        console.log('Инкрементальная синхронизация парковок:', changedIds.size);
    }
    return true;
}
 function loadAllParkingsNoFilter() {
    return loadAllParkings('', true);
}

// Делаем функции загрузки парковок доступными для app.js.
window.loadAllParkings = loadAllParkings;
window.loadAllParkingsNoFilter = loadAllParkingsNoFilter;

// Делаем доступной функцию автоматического обновления.
window.startParkingDataAutoRefresh = startParkingDataAutoRefresh;