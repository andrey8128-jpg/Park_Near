const ENABLE_PARKING_CLUSTERS = true;
// Защита от повторных одновременных запросов парковок
let parkingsLoadPromise = null;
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
    // Убираем автономный экран перед созданием полноценной карты.
    const offlineView = document.getElementById('parkNearOfflineView');
    if (offlineView) offlineView.remove();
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
map = new ymaps.Map("map", {
    center: [55.7558, 37.6173],
    zoom: 16,
    maxZoom: 19,
    controls: [],
    type: 'yandex#map'
});
console.log('✅ Карта инициализирована');

/* ===== СИНХРОНИЗАЦИЯ РАЗМЕРА ЯНДЕКС.КАРТЫ ===== */
function resizeParkNearMap() {
    if (!map || !map.container) return;

    requestAnimationFrame(() => {
        try {
            map.container.fitToViewport();
        } catch (error) {
            console.warn(
                'Park Near: ошибка пересчёта карты',
                error
            );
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
// Автоматическое определение местоположения при запуске приложения
setTimeout(() => {
    if (typeof getUserLocation !== 'function') {
        console.error('Функция getUserLocation не найдена');
        return;
    }
    getUserLocation()
        .then(coords => {
            if (!map) return;

            if (myLocationPlacemark) {
                map.geoObjects.remove(myLocationPlacemark);
            }
            myLocationPlacemark = new ymaps.Placemark(
                [coords.lat, coords.lng],
                {
                    hintContent: 'Вы здесь'
                },
                {
                    preset: 'islands#blueCircleDotIcon'
                }
            );
            map.geoObjects.add(myLocationPlacemark);
            map.setCenter(
                [coords.lat, coords.lng],
                16,
                { duration: 500 }
            );
        })
        .catch(error => {
            console.warn('Не удалось определить геолокацию:', error);
        });
}, 500);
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
            // При нажатии на кластер приближаем карту
            clusterer.events.add('click', function(e) {
                const cluster = e.get('target');
                const coords = cluster.geometry.getCoordinates();
                map.setCenter(coords, 16, {
                    duration: 300,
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
                document.querySelectorAll('.layer-option').forEach(function(o) { o.classList.remove('selected'); });
                document.querySelector('.layer-option[data-type="' + nextType + '"]').classList.add('selected');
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
                document.querySelectorAll('.layer-option').forEach(function(o) { o.classList.remove('selected'); });
                document.querySelector('.layer-option[data-type="' + nextType + '"]').classList.add('selected');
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
function createParkingClusterer() {
    if (!map) return;
    if (clusterer) {
        try {
            map.geoObjects.remove(clusterer);
        } catch (e) {
            console.warn('Не удалось удалить старый кластеризатор:', e);
        }
        clusterer = null;
    }
    clusterer = new ymaps.Clusterer({
        preset: 'islands#invertedDarkGreenClusterIcons',
        groupByCoordinates: false,
        clusterDisableClickZoom: false,
        clusterOpenBalloonOnClick: false,
        clusterIconLayout: ymaps.templateLayoutFactory.createClass(
            '<div class="parking-cluster">' +
                '<div class="parking-cluster-count">$[properties.clusterCount]</div>' +
                '<div class="parking-cluster-free">🅿️ $[properties.clusterFree]</div>' +
            '</div>'
        ),
        clusterIconShape: {
            type: 'Circle',
            coordinates: [0, 0],
            radius: 32
        }
    });
    map.geoObjects.add(clusterer);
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
    const colors = {
        free: '--green',
        limited: '--orange',
        occupied: '--red',
        unknown: '--gray',
        stale: '--gray'
    };
    const variable = colors[result.status] || '--gray';
    const color = getComputedStyle(document.body)
        .getPropertyValue(variable)
        .trim() || '#8E8E93';
    return {
        ...result,
        color
    };
}
function addMarkerToMap(id, data) {
    if (!map || !data || typeof ymaps === 'undefined') {
        return;
    }
    // Удаляем старый маркер, если он существует.
    if (mapMarkers[id]) {
        const oldPlacemark = mapMarkers[id];
        const oldPolygon = oldPlacemark.properties.get('polygon');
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
    // Создаём маркер.
    const placemark = new ymaps.Placemark(
        [centerLat, centerLng],
    {
            hintContent: data.name || 'Парковка',
            name: data.name || 'Парковка',
            freeSpots: freeSpots,
            totalSpots: totalSpots,
            occupiedSpots: occupiedSpots,
             occupancyStatus: status,
             parkingId: id,
             polygon: polygon,
             iconContent: markerContent
        },
          {
             preset: 'islands#blueCircleIcon',
             iconColor: color
         }
    );
    // Обработка нажатия на маркер.
    placemark.events.add('click', function() {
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
        hintContent: data.name || 'Парковка',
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
    // Удаляем старый полигон, если координаты изменились
    // или новые координаты отсутствуют.
    if (oldPolygon && (!hasValidPolygon || coordinatesChanged)) {
        map.geoObjects.remove(oldPolygon);
        placemark.properties.set('polygon', null);
    }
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

function renderOfflineParkingView(data) {
    const container = document.getElementById('map');
    if (!container) return false;

    let styles = document.getElementById('parkNearOfflineMapStyles');
    if (!styles) {
        styles = document.createElement('style');
        styles.id = 'parkNearOfflineMapStyles';
        styles.textContent = `
            #parkNearOfflineView {
                position: absolute;
                inset: 0;
                overflow-y: auto;
                -webkit-overflow-scrolling: touch;
                box-sizing: border-box;
                padding: calc(76px + env(safe-area-inset-top, 0px)) 14px calc(24px + env(safe-area-inset-bottom, 0px));
                color: #17212b;
                background-color: #eef2f3;
                background-image: linear-gradient(rgba(255,255,255,.48) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.48) 1px, transparent 1px);
                background-size: 28px 28px;
            }
            #parkNearOfflineView .pn-offline-panel {
                max-width: 680px;
                margin: 0 auto;
                padding: 18px;
                border: 1px solid rgba(20,40,50,.08);
                border-radius: 20px;
                background: rgba(255,255,255,.94);
                box-shadow: 0 8px 28px rgba(20,40,50,.08);
            }
            #parkNearOfflineView .pn-offline-heading {
                margin: 0;
                font-size: 20px;
                line-height: 1.25;
                font-weight: 750;
            }
            #parkNearOfflineView .pn-offline-caption {
                margin: 7px 0 0;
                color: #596873;
                font-size: 13px;
                line-height: 1.45;
            }
            #parkNearOfflineView .pn-offline-count {
                display: inline-flex;
                margin-top: 14px;
                padding: 6px 10px;
                border-radius: 999px;
                background: #e5f5f1;
                color: #087b68;
                font-size: 12px;
                font-weight: 700;
            }
            #parkNearOfflineView .pn-offline-list {
                display: grid;
                gap: 10px;
                margin: 16px 0 0;
                padding: 0;
                list-style: none;
            }
            #parkNearOfflineView .pn-offline-item {
                padding: 13px 14px;
                border: 1px solid rgba(20,40,50,.08);
                border-radius: 14px;
                background: #fff;
            }
            #parkNearOfflineView .pn-offline-name {
                margin: 0;
                color: #17212b;
                font-size: 15px;
                font-weight: 700;
                overflow-wrap: anywhere;
            }
            #parkNearOfflineView .pn-offline-meta {
                margin: 5px 0 0;
                color: #596873;
                font-size: 12px;
                line-height: 1.45;
                overflow-wrap: anywhere;
            }
            #parkNearOfflineView .pn-offline-empty {
                margin: 16px 0 0;
                padding: 16px;
                border-radius: 14px;
                background: #fff;
                color: #596873;
                font-size: 14px;
                line-height: 1.5;
            }
            #parkNearOfflineView .pn-offline-plot {
                position: relative;
                height: 210px;
                margin-top: 16px;
                overflow: hidden;
                border: 1px solid rgba(20,40,50,.1);
                border-radius: 16px;
                background-color: #e4ece9;
                background-image: linear-gradient(rgba(255,255,255,.75) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.75) 1px, transparent 1px);
                background-size: 25% 25%;
            }
            #parkNearOfflineView .pn-offline-dot {
                position: absolute;
                display: grid;
                place-items: center;
                width: 25px;
                height: 25px;
                border: 2px solid #fff;
                border-radius: 50%;
                background: #0c9b83;
                color: #fff;
                font-size: 10px;
                font-weight: 800;
                box-shadow: 0 2px 7px rgba(0,0,0,.25);
                transform: translate(-50%, -50%);
            }
            #parkNearOfflineView .pn-offline-plot-note {
                margin: 6px 0 0;
                color: #596873;
                font-size: 11px;
            }
            body.dark-theme #parkNearOfflineView .pn-offline-plot {
                border-color: rgba(255,255,255,.1);
                background-color: #293b3a;
                background-image: linear-gradient(rgba(255,255,255,.08) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.08) 1px, transparent 1px);
            }
            body.dark-theme #parkNearOfflineView .pn-offline-plot-note { color: #aebbc5; }
            body.dark-theme #parkNearOfflineView {
                color: #f4f6f8;
                background-color: #151c22;
                background-image: linear-gradient(rgba(255,255,255,.035) 1px, transparent 1px), linear-gradient(90deg, rgba(255,255,255,.035) 1px, transparent 1px);
            }
            body.dark-theme #parkNearOfflineView .pn-offline-panel,
            body.dark-theme #parkNearOfflineView .pn-offline-item,
            body.dark-theme #parkNearOfflineView .pn-offline-empty {
                border-color: rgba(255,255,255,.08);
                background: #202a32;
                color: #e8edf1;
            }
            body.dark-theme #parkNearOfflineView .pn-offline-name { color: #f4f6f8; }
            body.dark-theme #parkNearOfflineView .pn-offline-caption,
            body.dark-theme #parkNearOfflineView .pn-offline-meta,
            body.dark-theme #parkNearOfflineView .pn-offline-empty { color: #aebbc5; }
            body.dark-theme #parkNearOfflineView .pn-offline-count { background: #153c35; color: #7de0c8; }
        `;
        document.head.appendChild(styles);
    }

    const root = document.createElement('section');
    root.id = 'parkNearOfflineView';
    root.setAttribute('aria-label', 'Сохранённые парковки в автономном режиме');

    const panel = document.createElement('div');
    panel.className = 'pn-offline-panel';

    const heading = document.createElement('h2');
    heading.className = 'pn-offline-heading';
    heading.textContent = 'Сохранённые парковки';

    const caption = document.createElement('p');
    caption.className = 'pn-offline-caption';
    caption.textContent = 'Автономный режим. Подложка карты недоступна без картографического сервиса, но сохранённые места и координаты доступны.';

    const entries = Object.entries(data || {}).filter(([id, parking]) => {
        if (!parking || typeof parking !== 'object') return false;
        if (selectedOfflineCity() && normalizeCity(getParkingCity(parking)) !== normalizeCity(selectedOfflineCity())) return false;
        return true;
    }).map(([id, parking]) => {
        let lat = Number(parking.lat);
        let lng = Number(parking.lng);
        if ((!Number.isFinite(lat) || !Number.isFinite(lng)) && Array.isArray(parking.coordinates)) {
            const points = parking.coordinates.filter(point =>
                Array.isArray(point) && point.length >= 2 &&
                Number.isFinite(Number(point[0])) && Number.isFinite(Number(point[1]))
            );
            if (points.length) {
                lat = points.reduce((sum, point) => sum + Number(point[0]), 0) / points.length;
                lng = points.reduce((sum, point) => sum + Number(point[1]), 0) / points.length;
            }
        }
        return { id, parking, lat, lng };
    }).filter(item =>
        Number.isFinite(item.lat) && Math.abs(item.lat) <= 90 &&
        Number.isFinite(item.lng) && Math.abs(item.lng) <= 180
    ).sort((a, b) =>
        String(a.parking.name || a.id).localeCompare(String(b.parking.name || b.id), 'ru')
    );

    const count = document.createElement('span');
    count.className = 'pn-offline-count';
    count.textContent = 'Сохранено мест: ' + entries.length;

    const plot = document.createElement('div');
    plot.className = 'pn-offline-plot';
    plot.setAttribute('role', 'img');
    plot.setAttribute('aria-label', 'Схематичное расположение сохранённых парковок без дорожной подложки');
    if (entries.length) {
        const minLat = Math.min(...entries.map(item => item.lat));
        const maxLat = Math.max(...entries.map(item => item.lat));
        const minLng = Math.min(...entries.map(item => item.lng));
        const maxLng = Math.max(...entries.map(item => item.lng));
        const latRange = maxLat - minLat || 1;
        const lngRange = maxLng - minLng || 1;
        entries.forEach((entry, index) => {
            const dot = document.createElement('span');
            dot.className = 'pn-offline-dot';
            dot.textContent = String(index + 1);
            dot.style.left = (8 + ((entry.lng - minLng) / lngRange) * 84) + '%';
            dot.style.top = (92 - ((entry.lat - minLat) / latRange) * 84) + '%';
            dot.title = entry.parking.name || ('Парковка ' + entry.id);
            plot.appendChild(dot);
        });
    }

    const plotNote = document.createElement('p');
    plotNote.className = 'pn-offline-plot-note';
    plotNote.textContent = 'Схема расположения точек по координатам. Дороги и масштабируемая подложка недоступны офлайн.';

    const list = document.createElement('ul');
    list.className = 'pn-offline-list';

    entries.forEach(({ id, parking, lat, lng }) => {
        const item = document.createElement('li');
        item.className = 'pn-offline-item';

        const name = document.createElement('h3');
        name.className = 'pn-offline-name';
        name.textContent = parking.name || ('Парковка ' + id);

        const city = getParkingCity(parking);
        const coords = document.createElement('p');
        coords.className = 'pn-offline-meta';
        coords.textContent =
            (city ? city + ' · ' : '') +
            lat.toFixed(6) + ', ' + lng.toFixed(6);

        item.append(name, coords);
        list.appendChild(item);
    });

    panel.append(heading, caption, count);
    if (entries.length) {
        panel.append(plot, plotNote, list);
    } else {
        const empty = document.createElement('p');
        empty.className = 'pn-offline-empty';
        empty.textContent = 'На этом устройстве пока нет сохранённых парковок с координатами. Подключитесь к интернету, откройте приложение и дождитесь загрузки данных.';
        panel.appendChild(empty);
    }
    root.appendChild(panel);
    container.replaceChildren(root);
    return true;
}

function selectedOfflineCity() {
    return typeof currentCity !== 'undefined' ? String(currentCity || '').trim() : '';
}

function loadAllParkings(city = '', force = false, requireCachePersistence = false) {
    const selectedCity = String(
        city || currentCity || ''
    ).trim();
    function renderMarkers(data) {
        // Если карта ещё не готова, сохраняем данные.
        // Маркеры будут добавлены после повторного вызова функции.
        if (!map) {
            console.warn(
                'Яндекс Карты недоступны. Показываем сохранённые парковки в автономном списке.'
            );
            return renderOfflineParkingView(data);
        }
        clearAllMarkers();
        const entries = Object.entries(data || {});
        const matching = selectedCity
    ? entries.filter(([, parking]) => {
        return normalizeCity(getParkingCity(parking)) === normalizeCity(selectedCity);
    })
    : entries;
        const visibleEntries = matching;
        if (selectedCity && matching.length === 0) {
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
            visible: visibleEntries.length,
            markers: markerCount,
            city: selectedCity || 'все города'
        });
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
    const url = new URL(
        '/api/parkings',
        window.PARKNEAR_API_URL
    );
    const requestPromise = (async () => {
    const newCache = {};
    const pageSize = 500;
    let offset = 0;
    let total = null;
    while (total === null || offset < total) {
        const url = new URL('/api/parkings', window.PARKNEAR_API_URL);
        url.searchParams.set('limit', String(pageSize));
        url.searchParams.set('offset', String(offset));
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        let response;
        try {
            response = await fetch(url.toString(), {
                method: 'GET',
                cache: 'no-store',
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
            throw new Error(
                `Некорректный ответ сервера HTTP ${response.status}: ` +
                responseText.slice(0, 300)
            );
        }
        if (!response.ok) {
            throw new Error(
                result.error || `Ошибка сервера: ${response.status}`
            );
        }
        if (
            !result.success ||
            !Array.isArray(result.parkings) ||
            !Number.isSafeInteger(Number(result.total)) ||
            Number(result.total) < 0
        ) {
            throw new Error('Сервер вернул некорректный список парковок');
        }
        if (total === null) {
            total = Number(result.total);
        }
        if (result.parkings.length === 0 && offset < total) {
            throw new Error('Сервер вернул пустую страницу парковок');
        }
        result.parkings.forEach(node => {
            if (!node) return;
            const id = String(node.id || '');
            if (!id) return;
            const lat = Number(node.lat);
            const lng = Number(node.lng);
            if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lng) ||
                Math.abs(lat) > 90 ||
                Math.abs(lng) > 180
            ) {
                console.warn('Некорректные координаты парковки:', id, node);
                return;
            }
            const totalSpots = Math.max(0, Number(node.totalSpots) || 0);
            const occupiedSpots = Math.min(
                totalSpots,
                Math.max(0, Number(node.occupiedSpots) || 0)
            );
            newCache[id] = {
                ...node,
                id,
                lat,
                lng,
                totalSpots,
                occupiedSpots,
                _dbPath: null
            };
        });
        offset += result.parkings.length;
    }
    // Сохраняем данные только после загрузки всех страниц.
    parkingDataCache = newCache;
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
    });
    return parkingsLoadPromise;
}
async function syncParkingChanges() {
    if (!navigator.onLine || !window.PARKNEAR_API_URL || parkingsLoadPromise) return;
    if (!window.ParkNearOffline) return;
    let cursor = await window.ParkNearOffline.getUserData('parkingChangesCursor');
    if (cursor === null || cursor === undefined) {
        cursor = '0';
        await window.ParkNearOffline.saveUserData('parkingChangesCursor', cursor);
    }
    let nextCursor = String(cursor);
    let hasMore = true;
    const changedIds = new Set();
    while (hasMore) {
        const url = new URL('/api/parking-changes', window.PARKNEAR_API_URL);
        url.searchParams.set('cursor', nextCursor);
        url.searchParams.set('limit', '500');
        const response = await fetch(url.toString(), {
            method: 'GET',
            cache: 'no-store',
            headers: { 'Accept': 'application/json' }
        });
        const result = await response.json();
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
        if (!Array.isArray(result.changes)) {
            throw new Error('Сервер вернул некорректный список изменений');
        }
        for (const change of result.changes) {
            const id = String(change.parkingId || '');
            if (!id) continue;
            if (change.operation === 'delete') {
                delete parkingDataCache[id];
                removeParkingMarker(id);
                changedIds.add(id);
                continue;
            }
            const node = change.parking;
            if (!node) continue;
            const lat = Number(node.lat);
            const lng = Number(node.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
                Math.abs(lat) > 90 || Math.abs(lng) > 180) {
                delete parkingDataCache[id];
                removeParkingMarker(id);
                changedIds.add(id);
                continue;
            }
            const totalSpots = Math.max(0, Number(node.totalSpots) || 0);
            const occupiedSpots = Math.min(
                totalSpots,
                Math.max(0, Number(node.occupiedSpots) || 0)
            );
            const parking = {
                ...node,
                id,
                lat,
                lng,
                totalSpots,
                occupiedSpots,
                _dbPath: null
            };
            parkingDataCache[id] = parking;
            const visible = !currentCity ||
                normalizeCity(getParkingCity(parking)) === normalizeCity(currentCity);
            if (visible && map) {
                addMarkerToMap(id, parking);
            } else {
                removeParkingMarker(id);
            }
            changedIds.add(id);
        }
        nextCursor = String(result.nextCursor ?? nextCursor);
        hasMore = Boolean(result.hasMore);
        if (result.changes.length === 0) hasMore = false;
    }
    if (nextCursor !== String(cursor)) {
        localStorage.setItem('parkingCache', JSON.stringify({
            city: 'all',
            data: parkingDataCache,
            timestamp: Date.now()
        }));
        await window.ParkNearOffline.saveParkings(parkingDataCache);
        await window.ParkNearOffline.saveUserData('parkingChangesCursor', nextCursor);
        lastDataRefresh = Date.now();
        if (map && changedIds.size) updateTotalFreeCircle();

        // Обновляем открытую карточку, если синхронизация изменила её парковку.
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
function showParkingsForCity(city) {
    if (!map || !city) return;
    clearAllMarkers();
    const normalizedCity = normalizeCity(city);
    let markerCount = 0;
    Object.entries(parkingDataCache).forEach(([id, parking]) => {
        if (normalizeCity(getParkingCity(parking)) === normalizedCity) {
            addMarkerToMap(id, parking);
            markerCount++;
        }
    });
    updateTotalFreeCircle();
    console.log('Показаны парковки выбранного города:', {
        city,
        markers: markerCount
    });
}
 function loadAllParkingsNoFilter() {
    return loadAllParkings('', true);
}

// Делаем функции загрузки парковок доступными для app.js.
window.loadAllParkings = loadAllParkings;
window.loadAllParkingsNoFilter = loadAllParkingsNoFilter;

// Делаем доступной функцию автоматического обновления.
window.startParkingDataAutoRefresh = startParkingDataAutoRefresh;
