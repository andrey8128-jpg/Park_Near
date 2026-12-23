// Увеличитель активной вершины полигона при перетаскивании.
let _parkingVertexMagnifier = null;

function hideParkingVertexMagnifier() {
    const state = _parkingVertexMagnifier;
    if (!state) return;
    _parkingVertexMagnifier = null;
    try {
        state.editor.events.remove('vertexdragstart', state.onStart);
        state.editor.events.remove('vertexdrag', state.onMove);
        state.editor.events.remove('vertexdragend', state.onEnd);
        state.editor.events.remove('editingstop', state.onEnd);
    } catch (error) {}
    try {
        state.map?.destroy();
    } catch (error) {}
    state.element?.remove();
}

function attachParkingVertexMagnifier(polygon, sourceMap) {
    if (!polygon?.editor?.events || !sourceMap?.container || typeof ymaps === 'undefined') return;
    hideParkingVertexMagnifier();

    const element = document.createElement('div');
    element.className = 'parknear-vertex-magnifier';
    element.setAttribute('aria-hidden', 'true');
    element.innerHTML = `
        <div class="parknear-vertex-magnifier-map"></div>
        <span class="parknear-vertex-magnifier-zoom">×3</span>
        <span class="parknear-vertex-magnifier-crosshair"></span>
    `;
    document.body.appendChild(element);

    const mapElement = element.querySelector('.parknear-vertex-magnifier-map');
    const configuredMaxZoom = Number(sourceMap.options.get('maxZoom'));
    const maxZoom = Number.isFinite(configuredMaxZoom) ? configuredMaxZoom : 23;
    const zoom = Math.min(maxZoom, sourceMap.getZoom() + Math.log2(3));
    let magnifierMap;
    try {
        magnifierMap = new ymaps.Map(mapElement, {
            center: sourceMap.getCenter(),
            zoom,
            type: sourceMap.getType(),
            controls: [],
            behaviors: []
        }, {
            suppressMapOpenBlock: true,
            avoidFractionalZoom: false
        });
    } catch (error) {
        element.remove();
        console.warn('Не удалось создать лупу для вершины:', error);
        return;
    }

    const state = {
        editor: polygon.editor,
        element,
        map: magnifierMap,
        onStart: null,
        onMove: null,
        onEnd: null
    };

    const update = event => {
        const globalPixels = event?.get?.('globalPixels');
        if (!Array.isArray(globalPixels) || globalPixels.length < 2 ||
            !globalPixels.every(Number.isFinite)) return;

        const projection = sourceMap.options.get('projection');
        const coordinates = projection.fromGlobalPixels(globalPixels, sourceMap.getZoom());
        const pagePoint = sourceMap.converter.globalToPage(globalPixels);
        if (!Array.isArray(pagePoint) || pagePoint.length < 2) return;

        magnifierMap.setCenter(coordinates, zoom, { duration: 0 });

        // globalToPage возвращает координаты документа, а fixed-overlay
        // позиционируется относительно окна браузера.
        const viewportWidth = window.visualViewport?.width || window.innerWidth;
        const viewportHeight = window.visualViewport?.height || window.innerHeight;
        const clientX = pagePoint[0] - window.scrollX;
        const clientY = pagePoint[1] - window.scrollY;
        const size = 176;
        const gap = 24;
        const left = Math.max(8, Math.min(
            viewportWidth - size - 8,
            clientX - size / 2
        ));
        let top = clientY - size - gap;
        if (top < 8) top = clientY + gap;
        top = Math.max(8, Math.min(viewportHeight - size - 8, top));

        element.style.transform = `translate3d(${left}px, ${top}px, 0)`;
    };

    state.onStart = event => {
        update(event);
        element.classList.add('is-visible');
    };
    state.onMove = update;
    state.onEnd = () => element.classList.remove('is-visible');
    _parkingVertexMagnifier = state;

    polygon.editor.events.add('vertexdragstart', state.onStart);
    polygon.editor.events.add('vertexdrag', state.onMove);
    polygon.editor.events.add('vertexdragend', state.onEnd);
    polygon.editor.events.add('editingstop', state.onEnd);
}

// ===================== РИСОВАНИЕ ЗОНЫ =====================
function startDrawingMode(skipPendingRecovery = false) {
    // Восстанавливаем незавершённую парковку
    if (!skipPendingRecovery && currentUser?.id) {
        const pendingKey =
            `parkNearPendingCreate:${currentUser.id}`;
        try {
            const pending = JSON.parse(
                localStorage.getItem(pendingKey) || 'null'
            );
            const pendingCoords = pending?.payload?.coordinates;
            if (
                pending?.operationId &&
                Array.isArray(pendingCoords) &&
                pendingCoords.length >= 3
            ) {
                _parkingFormCoords = pendingCoords;
                _parkingFormSizeCheck =
                    checkPolygonSize(pendingCoords);

                openAddPanelWithPolygon(
                    pendingCoords,
                    _parkingFormSizeCheck,
                    pending
                );
                return;
            }
        } catch (error) {
            console.warn(
                'Ошибка восстановления парковки:',
                error
            );
            showToast(
                'Не удалось восстановить парковку',
                2500
            );
        }
    }
    // Проверяем готовность карты
    if (typeof ymaps === 'undefined' || !map) {
        showToast(
            'Карта ещё не готова. Попробуйте позже.',
            2500
        );
        return;
    }
    if (isDrawingMode) return;
    try {
        // Удаляем старый полигон
        if (drawingPolygon) {
            map.geoObjects.remove(drawingPolygon);
            drawingPolygon = null;
        }
        // Создаём новую зону
        drawingPolygon = new ymaps.Polygon(
            [],
            {},
            {
                fillColor: '#2B757433',
                strokeColor: '#2B7574',
                strokeWidth: 3
            }
        );
        map.geoObjects.add(drawingPolygon);
        // Включаем рисование
        attachParkingVertexMagnifier(drawingPolygon, map);
        drawingPolygon.editor.startDrawing();
        isDrawingMode = true;
        // Меняем кнопку добавления
        const addBtn = document.getElementById('addBtn');
        if (addBtn) {
            addBtn.classList.add('drawing');
            addBtn.textContent = '×';
        }
        // Панель управления рисованием
        let controls =
            document.getElementById('drawingControls');

        if (!controls) {
            controls = document.createElement('div');

            controls.id = 'drawingControls';
            controls.className = 'drawing-controls';

            controls.innerHTML = `
                <button
                    type="button"
                    class="btn-cancel"
                    onclick="cancelDrawing()"
                >
                    Отмена
                </button>

                <button
                    type="button"
                    class="btn-finish"
                    onclick="finishDrawing()"
                >
                    Готово
                </button>
            `;
            document.body.appendChild(controls);
        }
        showMapHint(
            'Отметьте точки парковочной зоны на карте'
        );
    } catch (error) {
        hideParkingVertexMagnifier();
        console.error(
            'Ошибка включения рисования:',
            error
        );
        if (drawingPolygon) {
            try {
                map.geoObjects.remove(drawingPolygon);
            } catch (removeError) {}
            drawingPolygon = null;
        }
        isDrawingMode = false;
        const controls =
            document.getElementById('drawingControls');
        if (controls) controls.remove();
        const addBtn = document.getElementById('addBtn');
        if (addBtn) {
            addBtn.classList.remove('drawing');
            addBtn.textContent = '+';
        }
        showToast(
            'Не удалось включить рисование парковки',
            3000
        );
    }
}
function finishDrawing() {
    console.log('finishDrawing() вызвана');
    if (!drawingPolygon) return;
    hideParkingVertexMagnifier();
    drawingPolygon.editor.stopDrawing();
const polygonCoordinates =
    drawingPolygon.geometry.getCoordinates();
const coordinates = polygonCoordinates?.[0];
if (!Array.isArray(coordinates) || coordinates.length < 3) {
    showToast(
        'Нарисуйте парковочную зону минимум по трём точкам',
        2500
    );
    return;
}
newParkingCoords = coordinates.map(c => [
    Number(c[0]),
    Number(c[1])
]);
    const sizeCheck = checkPolygonSize(newParkingCoords);
    if (!sizeCheck.valid) {
        alert(sizeCheck.error);
        cancelDrawing();
        return;
    }
    _parkingFormCoords = newParkingCoords;
    _parkingFormSizeCheck = sizeCheck;
    console.log('Сохранены координаты:', _parkingFormCoords);
    
    const controls = document.getElementById('drawingControls');
    if (controls) {
        controls.remove();
}
    // ФИКС: возвращаем иконку "+", т.к. режим рисования завершён
    const addBtn = document.getElementById('addBtn');
    if (addBtn) {
        addBtn.classList.remove('drawing');
        addBtn.textContent = '+';
    }
    isDrawingMode = false;
// Вместимость рассчитывается в форме после выбора типа парковки.
    openParkingForm();
}
function openParkingForm() {
    console.log('✅ openParkingForm вызвана');
    console.log('Координаты:', _parkingFormCoords);
    if (!_parkingFormCoords) {
        showToast('Сначала нарисуйте зону парковки', 2000);
        return;
    }
    openAddPanelWithPolygon(_parkingFormCoords, _parkingFormSizeCheck);
}
function cancelDrawing() {
    hideParkingVertexMagnifier();
    if (editingPolygon) {
        map.geoObjects.remove(editingPolygon);
        editingPolygon = null;
        if (originalPolyCoords && currentParkingId) {
            addMarkerToMap(currentParkingId, {
                ...currentParkingData,
                coordinates: originalPolyCoords
            });
        }
        const controls = document.getElementById('drawingControls');
        if (controls) controls.remove();
        const addBtn = document.getElementById('addBtn');
        if (addBtn) {
            addBtn.classList.remove('drawing');
            addBtn.textContent = '+';
        }
        isDrawingMode = false;
        currentParkingId = null;
        currentParkingData = null;
        originalPolyCoords = null;
        _parkingFormCoords = null;
        _parkingFormSizeCheck = null;
        closePanel();
        return;
    }
    if (drawingPolygon) {
        map.geoObjects.remove(drawingPolygon);
        drawingPolygon = null;
    }
    isDrawingMode = false;
    const addBtn = document.getElementById('addBtn');
    if (addBtn) {
        addBtn.classList.remove('drawing');
        addBtn.textContent = '+';
    }
    const controls = document.getElementById('drawingControls');
    if (controls) controls.remove();
    _parkingFormCoords = null;
    _parkingFormSizeCheck = null;
}
function showMapHint(text) {
    const hint = document.createElement('div');
    hint.className = 'map-hint';
    hint.textContent = text;
    document.body.appendChild(hint);
    setTimeout(() => hint.remove(), 3000);
}

function getParkingCapacityDiagnostics(coordinates) {
    if (!Array.isArray(coordinates) || coordinates.length < 3) {
        return { valid: false, reason: 'Недостаточно координат' };
    }
    const points = coordinates.map(point => ({
        lat: Number(point?.[0]),
        lng: Number(point?.[1])
    }));
    if (points.some(point => !Number.isFinite(point.lat) || !Number.isFinite(point.lng))) {
        return { valid: false, reason: 'Некорректные координаты' };
    }
    const origin = points[0];
    const metersPerDegree = 111320;
    const longitudeScale = metersPerDegree * Math.cos(origin.lat * Math.PI / 180);
    const local = points.map(point => ({
        x: (point.lng - origin.lng) * longitudeScale,
        y: (point.lat - origin.lat) * metersPerDegree
    }));
    const xs = local.map(point => point.x);
    const ys = local.map(point => point.y);
    let twiceArea = 0;
    const edges = local.map((point, index) => {
        const next = local[(index + 1) % local.length];
        twiceArea += point.x * next.y - next.x * point.y;
        return Math.hypot(next.x - point.x, next.y - point.y);
    });
    return {
        valid: true,
        vertexCount: points.length,
        boundsMeters: {
            width: Number((Math.max(...xs) - Math.min(...xs)).toFixed(2)),
            height: Number((Math.max(...ys) - Math.min(...ys)).toFixed(2))
        },
        areaSquareMeters: Number((Math.abs(twiceArea) / 2).toFixed(2)),
        edgeLengthsMeters: edges.map(value => Number(value.toFixed(2))),
        coordinates: points.map(point => [point.lat, point.lng])
    };
}

function openAddPanelWithPolygon(coordinates, sizeCheck, restoreData = null) {
    try {
        console.log('openAddPanelWithPolygon вызвана');
        // Получаем незавершённую операцию восстановления,
        // если форма открывается после прерванного сохранения.
        const pendingOperation =
            restoreData?.operationId ? restoreData : null;
        const panel = document.getElementById('panel');
        const panelContent = document.getElementById('panelContent');
        if (!panel || !panelContent) {
            console.error('Элементы панели не найдены');
            return;
        }
        panel.classList.add('active');
        document.getElementById('panelTitle').textContent = 'Новая парковка';
        const defaultLayoutType = 'perpendicular';
        const suggestedSpots = calculateParkingSpots(
            coordinates,
            defaultLayoutType
        );
        console.info('[ParkNear capacity diagnostic]', {
            phase: 'form-open',
            layoutType: defaultLayoutType,
            estimatedTotalSpots: suggestedSpots,
            geometry: getParkingCapacityDiagnostics(coordinates)
        });
        const spotsPlaceholder = suggestedSpots > 0 ? `Например: ${suggestedSpots}` : 'Например: 10';
        panelContent.innerHTML = `
            <div class="pn-parking-create-form">
                <div class="form-group pn-parking-create-map-group">
                    <div
                        id="miniMapContainer"
                        class="pn-parking-create-map"
                        role="region"
                        aria-label="Карта с контуром создаваемой парковочной зоны"
                    ></div>
                    <p class="pn-parking-create-map-hint">Выделенная зона отображается на карте</p>
                </div>

                <div class="pn-parking-create-fields">
                    <div class="form-group">
                        <label for="parkStreetType">Тип улицы</label>
                        <select id="parkStreetType" class="input-field">
                            <option value="">-- выберите --</option>
                            <option value="ул.">улица</option>
                            <option value="пер.">переулок</option>
                            <option value="бульв.">бульвар</option>
                            <option value="просп.">проспект</option>
                            <option value="пр-д">проезд</option>
                            <option value="ш.">шоссе</option>
                            <option value="наб.">набережная</option>
                            <option value="алл.">аллея</option>
                            <option value="тракт">тракт</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label for="parkStreetName">Название улицы</label>
                        <input type="text" id="parkStreetName" class="input-field" placeholder="Ленина">
                    </div>
                    <div class="form-group">
                        <label for="parkHouseNumber">Номер дома</label>
                        <input type="text" id="parkHouseNumber" class="input-field" placeholder="15">
                    </div>
                    <div class="form-group">
                        <label for="parkLayoutType">Тип парковочной зоны</label>
                        <select id="parkLayoutType" class="input-field">
                            <option value="street">Параллельно улице</option>
                            <option value="angled">Диагональная парковка</option>
                            <option value="perpendicular" selected>Перпендикулярная парковка</option>
                        </select>
                        <small class="pn-parking-create-field-hint">
                            Тип зоны влияет на автоматический расчёт вместимости
                        </small>
                    </div>
                </div>

                <div class="form-group pn-parking-create-spots">
                    <label for="parkSpots">Количество парковочных мест *</label>
                    <input
                        type="number"
                        id="parkSpots"
                        class="input-field"
                        value="${suggestedSpots || ''}"
                        placeholder="${spotsPlaceholder}"
                        min="1"
                        max="500"
                    >
                    <small id="parkingEstimateHint" class="pn-parking-create-field-hint">
                        ${suggestedSpots > 0
                            ? `Предварительно рассчитано: ${suggestedSpots} мест.`
                            : 'Не удалось автоматически рассчитать места для этой геометрии. Укажите количество вручную.'}
                        Можно изменить вручную.
                    </small>
                </div>

                ${pendingOperation ? `
                    <div class="form-group pn-parking-create-pending">
                        <strong>Найдена незавершённая парковка</strong>
                        <p>
                            Можно восстановить сохранённую зону и данные, а затем повторить отправку.
                        </p>
                        <button class="btn-secondary" type="button" onclick="restorePendingParkingCreate()">
                            Восстановить сохранённую парковку
                        </button>
                        <button class="btn-secondary" type="button" onclick="discardPendingParkingCreate()">
                            Отказаться и нарисовать новую
                        </button>
                    </div>
                ` : ''}

                <button class="btn-secondary pn-parking-create-edit" type="button" id="editParkingVertices">
                    Изменить вершины контура
                </button>
                <div class="pn-parking-create-actions">
                    <button class="btn-secondary" type="button" onclick="cancelDrawing(); closePanel();">Отмена</button>
                    <button class="btn-primary" type="button" id="saveParkBtn" onclick="submitParkingWithPolygon()">Сохранить парковку</button>
                </div>
            </div>
        `;
        setTimeout(() => {
    let formCoordinates = coordinates.map(point => [Number(point[0]), Number(point[1])]);
    let manuallyChanged = false;
    const layoutInput = document.getElementById('parkLayoutType');
    const spotsInput = document.getElementById('parkSpots');
    const estimateHint = document.getElementById('parkingEstimateHint');
    const editVerticesButton = document.getElementById('editParkingVertices');
    initMiniMap(formCoordinates);

    const refreshCapacityEstimate = (reason, resetManual = true) => {
        if (!spotsInput || !layoutInput) return;
        // Один расчёт обслуживает одновременно число мест и визуальный preview.
        // Раньше генератор запускался отдельно для счётчика и для мини-карты.
        const stalls = window.ParkNearParkingLayout?.generateParkingStalls
            ? window.ParkNearParkingLayout.generateParkingStalls(formCoordinates, layoutInput.value)
            : [];
        const estimated = Math.min(Array.isArray(stalls) ? stalls.length : 0, 500);
        if (resetManual) manuallyChanged = false;
        spotsInput.value = estimated > 0 ? String(estimated) : '';
        spotsInput.placeholder = estimated > 0
            ? `Оценка: ${estimated} мест`
            : 'Укажите количество вручную';
        if (estimateHint) {
            estimateHint.textContent = estimated > 0
                ? `Предварительная оценка: ${estimated} мест. Можно скорректировать вручную.`
                : 'Не удалось уверенно оценить вместимость этой геометрии. Можно указать количество вручную.';
        }
        renderMiniMapParkingLayout(formCoordinates, stalls);

        // Подробная диагностика выключена в обычном режиме: console и геометрические
        // замеры не должны выполняться на каждом изменении вершин.
        if (window.PARKNEAR_DEBUG === true) {
            console.info('[ParkNear capacity diagnostic]', {
                phase: reason,
                layoutType: layoutInput.value,
                estimatedTotalSpots: estimated,
                geometry: getParkingCapacityDiagnostics(formCoordinates),
                manuallyChanged
            });
        }
    };

    if (spotsInput) {
        spotsInput.addEventListener('input', () => {
            manuallyChanged = true;
            if (estimateHint) {
                estimateHint.textContent = 'Количество изменено вручную. При изменении контура или типа парковки оценка будет рассчитана заново.';
            }
        });
    }

    if (layoutInput) {
        layoutInput.addEventListener('change', () => {
            refreshCapacityEstimate('layout-change');
        });
    }

    if (editVerticesButton) {
        editVerticesButton.addEventListener('click', () => {
            const polygon = _miniMapParkingPolygon;
            if (!polygon || !polygon.editor) {
                showToast('Не удалось включить редактирование контура', 2500);
                return;
            }
            if (_miniMapVerticesEditing) {
                polygon.editor.stopEditing();
                hideParkingVertexMagnifier();
                _miniMapVerticesEditing = false;
                editVerticesButton.textContent = 'Изменить вершины';
                showToast('Редактирование контура завершено', 1800);
            } else {
                attachParkingVertexMagnifier(polygon, _miniMapInstance);
                polygon.editor.startEditing();
                _miniMapVerticesEditing = true;
                editVerticesButton.textContent = 'Завершить изменение';
                showToast('Перетаскивайте точки контура на мини-карте', 2500);
            }
        });
    }

    let geometryRefreshTimer = null;
    if (_miniMapParkingPolygon) {
        _miniMapParkingPolygon.events.add('geometrychange', () => {
            const next = _miniMapParkingPolygon.geometry.getCoordinates()?.[0];
            if (!Array.isArray(next) || next.length < 3) return;
            formCoordinates = next.map(point => [Number(point[0]), Number(point[1])]);
            newParkingCoords = formCoordinates.map(point => [...point]);
            window.newParkingCoords = newParkingCoords;
            _parkingFormCoords = newParkingCoords;

            // Во время перетаскивания вершины Yandex Maps шлёт много событий.
            // Объединяем их и запускаем тяжёлый расчёт после короткой паузы.
            if (geometryRefreshTimer !== null) clearTimeout(geometryRefreshTimer);
            geometryRefreshTimer = setTimeout(() => {
                geometryRefreshTimer = null;
                const sizeCheck = checkPolygonSize(formCoordinates);
                _parkingFormSizeCheck = sizeCheck;
                refreshCapacityEstimate('geometry-change');
            }, 120);
        });
    }

    if (pendingOperation) {
        if (layoutInput) {
            layoutInput.value = pendingOperation.payload.layoutType || 'perpendicular';
        }
        refreshCapacityEstimate('pending-operation', false);
        return;
    }
    refreshCapacityEstimate('form-open', false);
    // Восстанавливаем сохранённые значения формы.
    if (restoreData) {
        const streetTypeInput = document.getElementById('parkStreetType');
        const streetNameInput = document.getElementById('parkStreetName');
        const houseInput = document.getElementById('parkHouseNumber');
        const spotsInput = document.getElementById('parkSpots');

        if (streetTypeInput) {
            streetTypeInput.value = restoreData.streetType || '';
        }
        if (streetNameInput) {
            streetNameInput.value = restoreData.streetName || '';
        }
        if (houseInput) {
            houseInput.value = restoreData.houseNumber || '';
        }
        if (spotsInput) {
            spotsInput.value = restoreData.totalSpots || '';
        }
        return;
    }
    if (coordinates && coordinates.length > 0) {
        const centerLat = coordinates.reduce(
            (sum, c) => sum + Number(c[0]), 0
        ) / coordinates.length;
        const centerLng = coordinates.reduce(
            (sum, c) => sum + Number(c[1]), 0
        ) / coordinates.length;
        getAddressByCoordinates(centerLat, centerLng).then(data => {
            if (!data) return;
            const streetInput = document.getElementById('parkStreetName');
            const houseInput = document.getElementById('parkHouseNumber');
            if (streetInput && data.street) streetInput.value = data.street;
            if (houseInput && data.houseNumber) houseInput.value = data.houseNumber;
        }).catch(() => {});
    }
}, 100);
    } catch (e) {
        console.error('Ошибка в openAddPanelWithPolygon:', e);
        showToast('Ошибка при открытии формы', 2000);
    }
}
function restorePendingParkingCreate() {
    if (!currentUser?.id) return;

    const storageKey = `parkNearPendingCreate:${currentUser.id}`;

    let pending;

    try {
        pending = JSON.parse(
            localStorage.getItem(storageKey) || 'null'
        );
    } catch (error) {
        showToast('Не удалось прочитать сохранённую парковку', 2500);
        return;
    }

    const payload = pending?.payload;

    if (
        !pending?.operationId ||
        !Array.isArray(payload?.coordinates) ||
        payload.coordinates.length < 3
    ) {
        showToast('Сохранённые данные парковки повреждены', 3000);
        return;
    }

    const formData = pending.formData || {};

    const savedStreet = String(
        formData.streetName ?? payload.street ?? ''
    ).trim();

    const streetPrefixes = [
        'ул.', 'пер.', 'бульв.', 'просп.',
        'пр-д', 'ш.', 'наб.', 'алл.', 'тракт'
    ];

    let streetType = String(formData.streetType || '').trim();
    let streetName = savedStreet;

    if (!streetType) {
        const matchedPrefix = streetPrefixes.find(
            prefix => savedStreet.startsWith(prefix + ' ')
        );

        if (matchedPrefix) {
            streetType = matchedPrefix;
            streetName = savedStreet.slice(matchedPrefix.length).trim();
        }
    }

    newParkingCoords = payload.coordinates.map(point => [
        Number(point[0]),
        Number(point[1])
    ]);

    window.newParkingCoords = newParkingCoords;

    _parkingFormCoords = newParkingCoords;
    _parkingFormSizeCheck = checkPolygonSize(newParkingCoords);

    // Показываем восстановленную зону на основной карте
    if (map) {
        if (drawingPolygon) {
            map.geoObjects.remove(drawingPolygon);
        }

        drawingPolygon = new ymaps.Polygon(
            [newParkingCoords],
            {},
            {
                fillColor: '#2B757433',
                strokeColor: '#2B7574',
                strokeWidth: 3
            }
        );

        map.geoObjects.add(drawingPolygon);

        map.setBounds(
            drawingPolygon.geometry.getBounds(),
            { checkZoomRange: true, zoomMargin: 30 }
        );
    }

    const typeInput = document.getElementById('parkStreetType');
    const streetInput = document.getElementById('parkStreetName');
    const houseInput = document.getElementById('parkHouseNumber');
    const spotsInput = document.getElementById('parkSpots');

    if (typeInput) typeInput.value = streetType;

    if (streetInput) streetInput.value = streetName;

    if (houseInput) {
        houseInput.value = String(
            formData.houseNumber ?? payload.houseNumber ?? ''
        ).trim();
    }

    if (spotsInput) {
        spotsInput.value = String(
            formData.totalSpots ?? payload.totalSpots ?? ''
        );
    }

    showToast('Данные незавершённой парковки восстановлены', 2500);
}


function discardPendingParkingCreate() {
    if (!currentUser?.id) return;

    if (!confirm(
        'Удалить сохранённую незавершённую парковку и начать новую?'
    )) {
        return;
    }

    localStorage.removeItem(
        `parkNearPendingCreate:${currentUser.id}`
    );

    closePanel();

    startDrawingMode(true);
}
// Мини-карта и редактируемый контур парковочной зоны.
let _miniMapInstance = null;
let _miniMapParkingPolygon = null;
let _miniMapStallObjects = [];
let _miniMapVerticesEditing = false;

function renderMiniMapParkingLayout(coords, generatedStalls = null) {
    if (!_miniMapInstance || !Array.isArray(coords)) return;
    _miniMapStallObjects.forEach(object => {
        try { _miniMapInstance.geoObjects.remove(object); } catch (error) {}
    });
    _miniMapStallObjects = [];

    const layoutType = document.getElementById('parkLayoutType')?.value || 'perpendicular';
    if (!window.ParkNearParkingLayout ||
        typeof window.ParkNearParkingLayout.generateParkingStalls !== 'function') return;

    const stalls = Array.isArray(generatedStalls)
        ? generatedStalls
        : window.ParkNearParkingLayout.generateParkingStalls(coords, layoutType);
    const angled = layoutType === 'angled';

    stalls.forEach((stall, index) => {
        const polygon = new ymaps.Polygon([stall], {}, {
            fillColor: angled ? '#4388F044' : '#FFFFFF22',
            strokeColor: angled ? '#77ADFF' : '#FFFFFF',
            strokeWidth: angled ? 2 : 1.5,
            strokeOpacity: 0.95,
            zIndex: 1001,
            interactivityModel: 'default#transparent',
            openBalloonOnClick: false,
            openHintOnHover: false
        });
        _miniMapStallObjects.push(polygon);
        _miniMapInstance.geoObjects.add(polygon);

        if (angled) {
            const center = stall.reduce((sum, point) => [
                sum[0] + Number(point[0]) / stall.length,
                sum[1] + Number(point[1]) / stall.length
            ], [0, 0]);
            const label = new ymaps.Placemark(
                center,
                { iconContent: String(index + 1) },
                {
                    preset: 'islands#blueCircleIcon',
                    iconColor: '#397FEA',
                    zIndex: 1002,
                    interactivityModel: 'default#transparent',
                    openBalloonOnClick: false,
                    openHintOnHover: false
                }
            );
            _miniMapStallObjects.push(label);
            _miniMapInstance.geoObjects.add(label);
        }
    });
}
function initMiniMap(coords) {
    if (!coords || coords.length < 3) return;
    const container = document.getElementById('miniMapContainer');
    if (!container) return;
    if (_miniMapInstance) {
        hideParkingVertexMagnifier();
        try { _miniMapInstance.destroy(); } catch (error) {}
        _miniMapInstance = null;
    }
    _miniMapParkingPolygon = null;
    _miniMapVerticesEditing = false;

    const miniMap = new ymaps.Map(container, {
        center: coords[0],
        zoom: 17,
        type: getSavedMapType(),
        controls: []
    });
    attachMapLayerSwitcher(miniMap, container);
    _miniMapInstance = miniMap;
    _miniMapParkingPolygon = new ymaps.Polygon([coords], {}, {
        fillColor: '#2B757433',
        strokeColor: '#2B7574',
        strokeWidth: 2,
        draggable: false
    });
    miniMap.geoObjects.add(_miniMapParkingPolygon);
    miniMap.setBounds(_miniMapParkingPolygon.geometry.getBounds(), {
        checkZoomRange: true,
        zoomMargin: 24
    });
}

async function deleteParking(parkingId) {
    if (!currentUser) {
        showToast('Необходимо авторизоваться');
        return;
    }
    if (!parkingId) {
        return showToast('ID парковки не найден');
    }
    if (!confirm('Вы уверены, что хотите удалить эту парковку?')) {
        return;
    }
    try {
        const parking = parkingDataCache[parkingId];
        if (!parking) {
            return showToast('Парковка не найдена в кэше');
        }
        if (String(parking.authorId) !== String(currentUser.id)) {
            return showToast('Удалять парковку может только её автор');
        }
        const sessionToken = localStorage.getItem('parkNearSessionToken');
        if (!sessionToken) {
            throw new Error('Нет активной серверной сессии. Войдите в аккаунт.');
        }
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(parkingId)}`,
            {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${sessionToken}`
                }
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось удалить парковку');
        }
        // Удаляем Placemark и Polygon
        const placemark = mapMarkers[parkingId];
        if (placemark) {
            const polygon = placemark.properties.get('polygon');
            if (polygon) {
                map.geoObjects.remove(polygon);
            }
            if (clusterer) {
                clusterer.remove(placemark);
            }
            delete mapMarkers[parkingId];
        }
        if (activePolygon && activePolygon.__parkingId === parkingId) {
            map.geoObjects.remove(activePolygon);
            activePolygon = null;
        }
        delete parkingDataCache[parkingId];
        if (clusterer) {
            clusterer.reload();
        }
        closePanel();
        showMap();
        if (document.getElementById('searchResults')) {
            filterParkings();
        }
        showToast('Парковка удалена');
    } catch (error) {
        console.error('Ошибка удаления:', error);
        showToast(error.message || 'Не удалось удалить парковку');
    }
}

async function submitParkingWithPolygon() {
    const streetType = document.getElementById('parkStreetType')?.value?.trim() || '';
    const streetName = document.getElementById('parkStreetName')?.value?.trim() || '';
    const houseNumber = document.getElementById('parkHouseNumber')?.value?.trim() || '';
    const btn = document.getElementById('saveParkBtn');
    const originalText = btn?.textContent || 'Сохранить парковку';
    if (!currentUser || !currentUser.id) {
        alert('Необходимо авторизоваться');
        return;
    }
    const pendingStorageKey = `parkNearPendingCreate:${currentUser.id}`;
    let pendingOperation = null;
    // 1. СНАЧАЛА проверяем сохранённую операцию — до геокодирования.
    try {
        const savedPending = localStorage.getItem(pendingStorageKey);

        if (savedPending) {
            pendingOperation = JSON.parse(savedPending);
        }
    } catch (storageError) {
        alert('Не удалось прочитать сохранённую операцию. Повторите попытку.');
        return;
    }
    // Проверяем структуру сохранённой операции.
    if (pendingOperation) {
        if (
            !pendingOperation.operationId ||
            !pendingOperation.fingerprint ||
            !pendingOperation.payload ||
            !Array.isArray(pendingOperation.payload.coordinates)
        ) {
            alert('Сохранённая операция повреждена. Необходимо разобраться с ней перед новой отправкой.');
            return;
        }
    }
    // 2. Получаем данные формы или восстанавливаем их из сохранённой операции.
    const spotsValue = document.getElementById('parkSpots')?.value;
const totalSpots = pendingOperation
    ? Number(pendingOperation.payload.totalSpots)
    : Number(spotsValue);
let coordsToSave = pendingOperation
    ? pendingOperation.payload.coordinates
    : (window.newParkingCoords || newParkingCoords);
    if (
        (!Array.isArray(coordsToSave) || coordsToSave.length < 3) &&
        pendingOperation?.payload?.coordinates
    ) {
        coordsToSave = pendingOperation.payload.coordinates;
    }
    if (
        !Number.isInteger(totalSpots) ||
        totalSpots < 1 ||
        totalSpots > 500
    ) {
        alert('Количество парковочных мест должно быть целым числом от 1 до 500');
        return;
    }
    if (!Array.isArray(coordsToSave) || coordsToSave.length < 3) {
        alert('Не найдены координаты парковочной зоны');
        return;
    }
    const validCoordinates = coordsToSave.every(point =>
        Array.isArray(point) &&
        point.length >= 2 &&
        Number.isFinite(Number(point[0])) &&
        Number.isFinite(Number(point[1])) &&
        Number(point[0]) >= -90 &&
        Number(point[0]) <= 90 &&
        Number(point[1]) >= -180 &&
        Number(point[1]) <= 180
    );
    if (!validCoordinates) {
        alert('Координаты парковки некорректны. Нарисуйте зону заново.');
        return;
    }
    const fingerprint = JSON.stringify({
        userId: currentUser.id,
        coordinates: coordsToSave,
        ...(pendingOperation?.formData?.layoutType === undefined && pendingOperation
            ? {}
            : { layoutType: document.getElementById('parkLayoutType')?.value || 'perpendicular' }),
        totalSpots,
        streetType,
        streetName,
        houseNumber
    });
    if (
    pendingOperation?.formData &&
    pendingOperation.fingerprint !== fingerprint
) {
    alert(
        'Данные формы отличаются от сохранённой парковки. ' +
        'Нажмите «Восстановить сохранённую парковку» ' +
        'или откажитесь от неё, чтобы нарисовать новую.'
    );

    return;
}
    // Не позволяем новой парковке подменить незавершённую операцию.
if (pendingOperation) {
    const currentDraftCoords = window.newParkingCoords || newParkingCoords;
    const currentDraftSpots = Number(spotsValue);

    // Если пользователь нарисовал новую зону — сравниваем её с ожидающей операцией.
    if (
        Array.isArray(currentDraftCoords) &&
        currentDraftCoords.length >= 3
    ) {
        const currentDraftFingerprint = JSON.stringify({
            userId: currentUser.id,
            coordinates: currentDraftCoords,
            ...(pendingOperation?.formData?.layoutType === undefined && pendingOperation
                ? {}
                : { layoutType: document.getElementById('parkLayoutType')?.value || 'perpendicular' }),
            totalSpots: currentDraftSpots,
            streetType,
            streetName,
            houseNumber
        });
        if (currentDraftFingerprint !== pendingOperation.fingerprint) {
            alert(
                'У вас уже есть незавершённое сохранение парковки. ' +
                'Сначала завершите его отправку, затем создавайте новую парковку.'
            );
            return;
        }
    }
}
    const sessionToken = localStorage.getItem('parkNearSessionToken');
    if (!sessionToken) {
        alert('Нет активной серверной сессии. Войдите в аккаунт.');
        return;
    }
    if (btn) {
        btn.disabled = true;
        btn.textContent = pendingOperation
            ? 'Повторно сохраняем...'
            : 'Определяем адрес...';
    }
    try {
        let operationId;
        let requestParkingData;
        let centerLat;
        let centerLng;
        let detectedCity;
    
        // 3. Если операция уже существует — используем её без геокодирования.
        if (pendingOperation) {
            operationId = pendingOperation.operationId;
            requestParkingData = pendingOperation.payload;
            centerLat = Number(requestParkingData.lat);
            centerLng = Number(requestParkingData.lng);
            detectedCity = String(requestParkingData.city || '').trim();
            if (
                !Number.isFinite(centerLat) ||
                !Number.isFinite(centerLng)
            ) {
                throw new Error(
                    'В сохранённой операции некорректные координаты.'
                );
            }
        } else {
            // 4. Геокодирование выполняется только для новой операции.
            centerLat = coordsToSave.reduce(
                (sum, c) => sum + Number(c[0]), 0
            ) / coordsToSave.length;
            centerLng = coordsToSave.reduce(
                (sum, c) => sum + Number(c[1]), 0
            ) / coordsToSave.length;
            if (btn) {
                btn.textContent = 'Определяем адрес...';
            }

            // Город берём из выбранного города карты.
            // Яндекс Геокодер не определяет город парковки.
            detectedCity = String(currentCity || '').trim();

            if (!detectedCity) {
                throw new Error(
                    'Сначала выберите город на карте. Парковка не сохранена.'
                );
            }

            // Регион берём из настроек выбранного города.
            const detectedRegion = String(
                mapCity?.region || userCityPrefs?.region || ''
            ).trim();

            // Геокодер используем только для адресных данных.
            // Его недоступность не должна мешать сохранению парковки.
            const geoData = await getAddressByCoordinates(
                centerLat,
                centerLng
            ).catch(error => {
                console.warn('Не удалось получить адрес:', error);
                return null;
            });
            const detectedAddress = String(
                geoData?.address || ''
            ).trim();
            const detectedStreet = String(
                geoData?.street || ''
            ).trim();
            const detectedHouseNumber = String(
                geoData?.houseNumber || ''
            ).trim();
            const fullStreet =
                streetType && streetName
                    ? `${streetType} ${streetName}`
                    : streetName;
            const finalStreet = fullStreet || detectedStreet;
            const finalHouseNumber =
                houseNumber || detectedHouseNumber;
            const finalAddress = detectedAddress ||
                [
                    detectedCity,
                    finalStreet,
                    finalHouseNumber
                ].filter(Boolean).join(', ');
            const name =
                fullStreet && houseNumber
                    ? `${fullStreet}, ${houseNumber}`
                    : finalAddress ||
                      `Парковка ${centerLat.toFixed(4)}, ${centerLng.toFixed(4)}`;
            const now = Date.now();
            const cleanKeyPart = value =>
                String(value || '')
                    .trim()
                    .replace(/[.#$\/\[\]]/g, '')
                    .replace(/\s+/g, '_')
                    .replace(/_+/g, '_')
                    .replace(/^_|_$/g, '');

            const cityKey =
                cleanKeyPart(detectedCity) || 'Неизвестный_город';

            const parkingData = {
                lat: centerLat,
                lng: centerLng,
                coordinates: coordsToSave,
                layoutType: document.getElementById('parkLayoutType')?.value || 'perpendicular',
                totalSpots,
                occupiedSpots: 0,
                name,
                groupId: cityKey,
                isPaid: false,
                address: finalAddress,
                city: detectedCity,
                region: detectedRegion,
                street: finalStreet,
                houseNumber: finalHouseNumber,
                authorId: currentUser.id,
                authorName: currentUser.firstName || currentUser.username || '',
                authorUsername: currentUser.username || '',
                lastUpdatedAt: now,
                lastUpdatedBy:
                    currentUser.nickname ||
                    currentUser.firstName ||
                    currentUser.username ||
                    'Пользователь',
                timestamp: now,
                status: 'unknown',
                statusConfirmations: 0
            };

            if (btn) btn.textContent = 'Подготавливаем сохранение...';

            if (typeof crypto?.randomUUID !== 'function') {
                throw new Error(
                    'Браузер не поддерживает создание безопасного идентификатора операции.'
                );
            }

            operationId = crypto.randomUUID();
            requestParkingData = parkingData;

            // Сначала сохраняем операцию локально, только потом отправляем серверу.
            localStorage.setItem(
    pendingStorageKey,
    JSON.stringify({
        operationId,
        fingerprint,

        formData: {
            streetType,
            streetName,
            houseNumber,
            totalSpots,
            layoutType: document.getElementById('parkLayoutType')?.value || 'perpendicular',
            coordinates: coordsToSave
        },

        payload: requestParkingData
    })
);
        }
        // 5. Отправляем запрос. При повторе operationId и payload не меняются.
        if (btn) btn.textContent = 'Сохраняем парковку...';

        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parkings`,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${sessionToken}`,
                    'Idempotency-Key': operationId
                },
                body: JSON.stringify(requestParkingData)
            }
        );

        const result = await response.json();

        if (!response.ok || !result.success || !result.id) {
            throw new Error(
                result.error || 'Не удалось сохранить парковку'
            );
        }

        // 6. Удаляем незавершённую операцию только после подтверждения сервера.
        localStorage.removeItem(pendingStorageKey);

               const parkingKey = result.id;
        const savedParkingData = result.parking || {
            ...requestParkingData,
            id: parkingKey
        };
        if (result.status === 'pending') {
            console.log('Заявка на создание парковки отправлена на модерацию:', parkingKey);
            if (typeof showToast === 'function') {
                showToast('Парковка отправлена на проверку модератору');
            } else {
                alert('Парковка отправлена на проверку модератору');
            }
        } else {
            console.log('Парковка сохранена в PostgreSQL:', parkingKey);
            parkingDataCache[parkingKey] = {
                ...savedParkingData,
                id: parkingKey
            };
            try {
                addMarkerToMap(parkingKey, savedParkingData);
            } catch (error) {
                console.warn('Маркер не добавлен:', error);
            }
        }
        // Удаляем нарисованный полигон.
        if (drawingPolygon) {
            try {
                map.geoObjects.remove(drawingPolygon);
            } catch (error) {
                console.warn('Не удалось удалить полигон:', error);
            }

            drawingPolygon = null;
        }

        // Очищаем временные координаты.
        window.newParkingCoords = null;
        newParkingCoords = null;

        if (map) {
            map.setCenter(
                [centerLat, centerLng],
                17,
                { duration: 500 }
            );
        }

        // Обновляем кластер карты.
        try {
            if (clusterer) {
                clusterer.removeAll();

                Object.entries(parkingDataCache).forEach(([id, parking]) => {
                    const parkingCity = String(
                        parking.city || ''
                    ).trim().toLowerCase();

                    if (
                        parkingCity === detectedCity.trim().toLowerCase()
                    ) {
                        addMarkerToMap(id, parking);
                    }
                });
            }
        } catch (error) {
            console.warn('Ошибка обновления кластера:', error);
        }

        // Обновляем результаты поиска.
        try {
            if (
                typeof filterParkings === 'function' &&
                document.getElementById('searchResults')
            ) {
                filterParkings();
            }
        } catch (error) {
            console.warn('Ошибка обновления списка:', error);
        }

        console.log('ПАРКОВКА УСПЕШНО СОХРАНЕНА');

        if (typeof closePanel === 'function') closePanel();
        if (typeof showMap === 'function') showMap();

    } catch (error) {
        console.error('Критическая ошибка сохранения:', error);

        alert(
            `Не удалось сохранить парковку.\n${error.message || 'Неизвестная ошибка'}`
        );
    } finally {
        if (btn) {
            btn.textContent = originalText;
            btn.disabled = false;
        }
    }
}
