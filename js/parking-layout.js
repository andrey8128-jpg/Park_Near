(function (root) {
    'use strict';

    const METERS_PER_DEGREE = 111320;
    const STALL_WIDTH = 2.5;
    const STALL_DEPTH = 5;
    const ANGLED_STALL_LENGTH = 4.5;
    const AISLE_WIDTH = 5.5;
    const DEFAULT_ANGLED_PARKING_ANGLE_DEGREES = 40;
    const MIN_ANGLED_PARKING_ANGLE_DEGREES = 15;
    const MAX_ANGLED_PARKING_ANGLE_DEGREES = 90;

    function pointInPolygon(point, polygon) {
        let inside = false;
        for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
            const a = polygon[j], b = polygon[i];
            const cross = (point.x - a.x) * (b.y - a.y) -
                (point.y - a.y) * (b.x - a.x);
            const withinSegment =
                point.x >= Math.min(a.x, b.x) - 0.02 &&
                point.x <= Math.max(a.x, b.x) + 0.02 &&
                point.y >= Math.min(a.y, b.y) - 0.02 &&
                point.y <= Math.max(a.y, b.y) + 0.02;
            if (Math.abs(cross) <= 0.02 && withinSegment) return true;
            const crosses = ((a.y > point.y) !== (b.y > point.y)) &&
                (point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x);
            if (crosses) inside = !inside;
        }
        return inside;
    }

    function orientation(a, b, c) {
        return (b.x - a.x) * (c.y - a.y) -
            (b.y - a.y) * (c.x - a.x);
    }

    // Reject malformed zone rings before layout search. A repeated closing
    // coordinate is accepted (GeoJSON-style ring) and removed from the working copy.
    function normalizeValidPolygonCoordinates(coordinates) {
        if (!Array.isArray(coordinates) || coordinates.length < 3) return null;
        const points = coordinates.map(point => {
            if (!Array.isArray(point) || point.length < 2) return null;
            const lat = Number(point[0]);
            const lng = Number(point[1]);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) ||
                lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
            return [lat, lng];
        });
        if (points.some(point => point === null)) return null;

        const originLat = points[0][0];
        const originLng = points[0][1];
        const longitudeScale = METERS_PER_DEGREE * Math.cos(originLat * Math.PI / 180);
        if (Math.abs(longitudeScale) < 0.001) return null;
        const toLocal = point => ({
            x: (point[1] - originLng) * longitudeScale,
            y: (point[0] - originLat) * METERS_PER_DEGREE
        });
        let local = points.map(toLocal);
        const near = (a, b) => Math.hypot(a.x - b.x, a.y - b.y) <= 0.02;

        // A closed ring may repeat its first point as its final coordinate.
        if (local.length > 3 && near(local[0], local[local.length - 1])) {
            points.pop();
            local.pop();
        }
        if (local.length < 3) return null;

        for (let i = 0; i < local.length; i++) {
            if (near(local[i], local[(i + 1) % local.length])) return null;
        }

        let twiceArea = 0;
        for (let i = 0; i < local.length; i++) {
            const a = local[i];
            const b = local[(i + 1) % local.length];
            twiceArea += a.x * b.y - b.x * a.y;
        }
        if (Math.abs(twiceArea) <= 0.02) return null;

        const cross = (a, b, c) =>
            (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
        const onSegment = (a, b, p) =>
            Math.abs(cross(a, b, p)) <= 1e-6 &&
            p.x >= Math.min(a.x, b.x) - 0.02 &&
            p.x <= Math.max(a.x, b.x) + 0.02 &&
            p.y >= Math.min(a.y, b.y) - 0.02 &&
            p.y <= Math.max(a.y, b.y) + 0.02;
        const intersects = (a, b, c, d) => {
            const o1 = cross(a, b, c);
            const o2 = cross(a, b, d);
            const o3 = cross(c, d, a);
            const o4 = cross(c, d, b);
            const opposite = (x, y) =>
                (x > 1e-6 && y < -1e-6) || (x < -1e-6 && y > 1e-6);
            return (opposite(o1, o2) && opposite(o3, o4)) ||
                onSegment(a, b, c) || onSegment(a, b, d) ||
                onSegment(c, d, a) || onSegment(c, d, b);
        };

        for (let i = 0; i < local.length; i++) {
            const iNext = (i + 1) % local.length;
            for (let j = i + 1; j < local.length; j++) {
                const jNext = (j + 1) % local.length;
                // Consecutive edges are expected to share one endpoint.
                if (i === j || iNext === j || jNext === i) continue;
                if (intersects(local[i], local[iNext], local[j], local[jNext])) {
                    return null;
                }
            }
        }
        return points;
    }

    function segmentsProperlyIntersect(a, b, c, d) {
        const o1 = orientation(a, b, c);
        const o2 = orientation(a, b, d);
        const o3 = orientation(c, d, a);
        const o4 = orientation(c, d, b);
        return ((o1 > 0.02 && o2 < -0.02) || (o1 < -0.02 && o2 > 0.02)) &&
            ((o3 > 0.02 && o4 < -0.02) || (o3 < -0.02 && o4 > 0.02));
    }

    // Углы внутри недостаточны для вогнутых зон: граница полигона
    // может пересекать внутренность парковочного места.
    function stallFits(corners, polygon) {
        if (!corners.every(point => pointInPolygon(point, polygon))) return false;

        // Most polygon edges are far from an individual stall. Reject those
        // by axis-aligned bounds before running segment and point-in-quad tests.
        const stallBounds = corners.reduce((bounds, point) => ({
            minX: Math.min(bounds.minX, point.x),
            maxX: Math.max(bounds.maxX, point.x),
            minY: Math.min(bounds.minY, point.y),
            maxY: Math.max(bounds.maxY, point.y)
        }), {
            minX: Infinity, maxX: -Infinity,
            minY: Infinity, maxY: -Infinity
        });

        for (let i = 0; i < polygon.length; i++) {
            const a = polygon[i];
            const b = polygon[(i + 1) % polygon.length];
            if (
                Math.max(a.x, b.x) < stallBounds.minX - 0.02 ||
                Math.min(a.x, b.x) > stallBounds.maxX + 0.02 ||
                Math.max(a.y, b.y) < stallBounds.minY - 0.02 ||
                Math.min(a.y, b.y) > stallBounds.maxY + 0.02
            ) {
                continue;
            }
            for (let j = 0; j < corners.length; j++) {
                if (segmentsProperlyIntersect(
                    a, b, corners[j], corners[(j + 1) % corners.length]
                )) return false;
            }
            // Вершина границы зоны внутри места также означает пересечение.
            const signs = corners.map((point, index) => {
                const next = corners[(index + 1) % corners.length];
                return orientation(point, next, a);
            });
            const hasPositive = signs.some(value => value > 0.02);
            const hasNegative = signs.some(value => value < -0.02);
            if (!(hasPositive && hasNegative) &&
                signs.every(value => Math.abs(value) > 0.02)) {
                return false;
            }
        }
        return true;
    }

    function generateParkingStallsForAxis(coordinates, layoutType = 'perpendicular', preferredAxis = null, options = {}) {
        if (!Array.isArray(coordinates) || coordinates.length < 3) return [];
        const valid = coordinates.every(p =>
            Array.isArray(p) && p.length >= 2 &&
            Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]))
        );
        if (!valid) return [];

        const originLat = Number(coordinates[0][0]);
        const originLng = Number(coordinates[0][1]);
        const longitudeScale = METERS_PER_DEGREE * Math.cos(originLat * Math.PI / 180);
        if (Math.abs(longitudeScale) < 0.001) return [];
        const toLocal = p => ({
            x: (Number(p[1]) - originLng) * longitudeScale,
            y: (Number(p[0]) - originLat) * METERS_PER_DEGREE
        });
        const toGeo = p => [
            originLat + p.y / METERS_PER_DEGREE,
            originLng + p.x / longitudeScale
        ];
        const polygon = coordinates.map(toLocal);

        // Главная ось рассчитывается так же, как в алгоритме оценки вместимости.
        const center = polygon.reduce((sum, point) => ({
            x: sum.x + point.x / polygon.length,
            y: sum.y + point.y / polygon.length
        }), { x: 0, y: 0 });
        let xx = 0, yy = 0, xy = 0;
        for (const point of polygon) {
            const dx = point.x - center.x;
            const dy = point.y - center.y;
            xx += dx * dx;
            yy += dy * dy;
            xy += dx * dy;
        }
        const pcaAngle = 0.5 * Math.atan2(2 * xy, xx - yy);
        let ux = Math.cos(pcaAngle), uy = Math.sin(pcaAngle);
        if (preferredAxis && Number.isFinite(preferredAxis.dx) && Number.isFinite(preferredAxis.dy)) {
            const axisLength = Math.hypot(preferredAxis.dx, preferredAxis.dy);
            if (axisLength > 0.001) {
                ux = preferredAxis.dx / axisLength;
                uy = preferredAxis.dy / axisLength;
            }
        }

        // Для уличной парковки ряд должен идти вдоль реального борта зоны.
        // PCA у трапеций и Г-образных контуров может повернуть ось так,
        // что крайний ряд целиком окажется за пределами полигона.
        let winding = 0;
        for (let i = 0; i < polygon.length; i++) {
            const current = polygon[i];
            const next = polygon[(i + 1) % polygon.length];
            winding += current.x * next.y - next.x * current.y;
        }
        if (layoutType === 'street') {
            let longestEdge = null;
            let longestLengthSquared = 0;
            for (let i = 0; i < polygon.length; i++) {
                const a = polygon[i];
                const b = polygon[(i + 1) % polygon.length];
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const lengthSquared = dx * dx + dy * dy;
                if (lengthSquared > longestLengthSquared) {
                    longestLengthSquared = lengthSquared;
                    longestEdge = { dx, dy };
                }
            }
            // Если направление передано внешним поиском, сохраняем его:
            // это позволяет сравнить все стороны наклонного/трапециевидного контура.
            if (!preferredAxis && longestEdge && longestLengthSquared > 0) {
                const length = Math.sqrt(longestLengthSquared);
                ux = longestEdge.dx / length;
                uy = longestEdge.dy / length;
            }
        }
        // Нормаль направлена внутрь относительно обхода контура, поэтому
        // minAcross соответствует выбранной границе и для CW, и для CCW.
        const windingSign = winding >= 0 ? 1 : -1;
        const vx = -uy * windingSign, vy = ux * windingSign;
        const projected = polygon.map(p => ({
            along: p.x * ux + p.y * uy,
            across: p.x * vx + p.y * vy
        }));
        const minAlong = Math.min(...projected.map(p => p.along));
        const maxAlong = Math.max(...projected.map(p => p.along));
        const minAcross = Math.min(...projected.map(p => p.across));
        const maxAcross = Math.max(...projected.map(p => p.across));

        let pitch, depth, aisleDepth, angleOffset = 0;
        let angledAlongHalfExtent = 0;
        switch (layoutType) {
            case 'street':
                pitch = 6;
                depth = 2.5;
                aisleDepth = 5;
                break;
            case 'angled': {
                const requestedAngle = Number(options?.angleDegrees);
                const angleDegrees = Number.isFinite(requestedAngle) &&
                    Math.abs(requestedAngle) <= MAX_ANGLED_PARKING_ANGLE_DEGREES
                    ? requestedAngle
                    : DEFAULT_ANGLED_PARKING_ANGLE_DEGREES;
                angleOffset = angleDegrees * Math.PI / 180;

                const sinAngle = Math.abs(Math.sin(angleOffset));
                const cosAngle = Math.abs(Math.cos(angleOffset));

                // При нулевом угле длинная сторона места совпадает с осью
                // выбранного ребра полигона. Соседние места стыкуются торцами:
                // шаг равен длине места, а поперечная глубина равна его ширине.
                if (sinAngle < 0.001) {
                    pitch = ANGLED_STALL_LENGTH;
                    depth = STALL_WIDTH;
                    angledAlongHalfExtent = ANGLED_STALL_LENGTH / 2;
                } else {
                    // Для ненулевого угла соседние места стыкуются боковыми
                    // сторонами, не пересекаясь.
                    pitch = STALL_WIDTH / sinAngle;
                    depth = ANGLED_STALL_LENGTH * sinAngle + STALL_WIDTH * cosAngle;
                    angledAlongHalfExtent = (
                        ANGLED_STALL_LENGTH * cosAngle + STALL_WIDTH * sinAngle
                    ) / 2;
                }
                aisleDepth = 0;
                break;
            }
            case 'perpendicular':
                pitch = STALL_WIDTH;
                depth = STALL_DEPTH;
                aisleDepth = AISLE_WIDTH;
                break;
            default:
                return [];
        }

        const rows = [];
        if (layoutType === 'street') {
            rows.push(minAcross);
        } else if (maxAcross - minAcross >= depth * 2 + aisleDepth) {
            rows.push(minAcross, minAcross + depth + aisleDepth);
        } else if (maxAcross - minAcross >= depth) {
            rows.push(minAcross);
        }
        const toWorld = (along, across) => ({
            x: along * ux + across * vx,
            y: along * uy + across * vy
        });
        const angledCos = layoutType === 'angled' ? Math.cos(angleOffset) : 1;
        const angledSin = layoutType === 'angled' ? Math.sin(angleOffset) : 0;
        const buildRow = (rowStart, startAlong, bestCount = -1) => {
            const result = [];
            const maxCenterAlong = layoutType === 'angled'
                ? maxAlong + angledAlongHalfExtent
                : maxAlong - pitch;
            for (let along = startAlong; along <= maxCenterAlong + 0.001; along += pitch) {
                let corners;
                if (layoutType === 'angled') {
                    // Продольная ось места отклонена от оси ряда на angleOffset.
                    // Длина 4,5 м идёт по вектору (cos θ, sin θ), ширина 2,5 м
                    // по перпендикулярному вектору (-sin θ, cos θ).
                    const ca = angledCos, sa = angledSin;
                    const centerAlong = along;
                    const centerAcross = rowStart + depth / 2;
                    const halfLength = ANGLED_STALL_LENGTH / 2;
                    const halfWidth = STALL_WIDTH / 2;
                    const localCorners = [
                        [-halfLength, -halfWidth],
                        [halfLength, -halfWidth],
                        [halfLength, halfWidth],
                        [-halfLength, halfWidth]
                    ].map(([a, b]) => ({
                        along: centerAlong + a * ca - b * sa,
                        across: centerAcross + a * sa + b * ca
                    }));
                    corners = localCorners.map(p => toWorld(p.along, p.across));
                } else {
                    corners = [
                        [along, rowStart],
                        [along + pitch, rowStart],
                        [along + pitch, rowStart + depth],
                        [along, rowStart + depth]
                    ].map(([a, b]) => toWorld(a, b));
                }
                if (stallFits(corners, polygon)) result.push(corners.map(toGeo));

                // Поиск сравнивает только число мест. Если даже все оставшиеся
                // позиции будут допустимы, кандидат уже не сможет превзойти best.
                // Прерываем только такие заведомо проигрышные строки.
                if (bestCount >= 0) {
                    const remaining = Math.max(0,
                        Math.floor((maxCenterAlong - along - pitch + 0.001) / pitch) + 1
                    );
                    if (result.length + remaining <= bestCount) break;
                }
            }
            return result;
        };

        // Двухэтапный поиск: сначала редкая сетка, затем точное уточнение
        // вокруг лучшего кандидата. Если грубая сетка не нашла ни одного места,
        // выполняем полный точный поиск, чтобы не потерять узкие допустимые зоны.
        const searchBestRow = (initialBest, rowMin, rowMax, alongMin, alongMax) => {
            const coarseStep = 0.5;
            const fineStep = 0.1;
            const maxRefinementSeeds = 32;
            let best = initialBest;
            const coarseCandidates = [];

            // Проверяем все coarse-позиции без раннего отсечения, чтобы
            // корректно ранжировать независимые области допустимой геометрии.
            for (let rowStart = rowMin; rowStart <= rowMax + 0.001; rowStart += coarseStep) {
                for (let alongStart = alongMin; alongStart <= alongMax + 0.001; alongStart += coarseStep) {
                    const candidate = buildRow(rowStart, alongStart);
                    if (candidate.length > best.length) best = candidate;
                    if (candidate.length) {
                        coarseCandidates.push({ rowStart, alongStart, count: candidate.length });
                    }
                }
            }

            // Уточняем несколько лучших стартовых позиций, а не только одну:
            // грубая сетка может попасть в локальный, но не глобальный максимум.
            coarseCandidates.sort((a, b) => b.count - a.count);
            const seeds = [];
            for (const candidate of coarseCandidates) {
                // Не тратим уточнение на соседние точки одной и той же области.
                // Разносим seed минимум на ширину окна уточнения по обеим осям.
                const overlapsExistingSeed = seeds.some(seed =>
                    Math.abs(seed.rowStart - candidate.rowStart) < coarseStep * 2 - 0.001 &&
                    Math.abs(seed.alongStart - candidate.alongStart) < coarseStep * 2 - 0.001
                );
                if (overlapsExistingSeed) continue;
                seeds.push(candidate);
                if (seeds.length >= maxRefinementSeeds) break;
            }

            // Если coarse-сетка не нашла допустимых мест, сохраняем полный точный
            // проход: узкая область не должна исчезнуть из-за крупного шага.
            if (!seeds.length) {
                for (let rowStart = rowMin; rowStart <= rowMax + 0.001; rowStart += fineStep) {
                    for (let alongStart = alongMin; alongStart <= alongMax + 0.001; alongStart += fineStep) {
                        const candidate = buildRow(rowStart, alongStart, best.length);
                        if (candidate.length > best.length) best = candidate;
                    }
                }
                return best;
            }

            for (const seed of seeds) {
                const refineRowMin = Math.max(rowMin, seed.rowStart - coarseStep);
                const refineRowMax = Math.min(rowMax, seed.rowStart + coarseStep);
                const refineAlongMin = Math.max(alongMin, seed.alongStart - coarseStep);
                const refineAlongMax = Math.min(alongMax, seed.alongStart + coarseStep);
                for (let rowStart = refineRowMin; rowStart <= refineRowMax + 0.001; rowStart += fineStep) {
                    for (let alongStart = refineAlongMin; alongStart <= refineAlongMax + 0.001; alongStart += fineStep) {
                        const candidate = buildRow(rowStart, alongStart, best.length);
                        if (candidate.length > best.length) best = candidate;
                    }
                }
            }
            return best;
        };

        // Для параллельной парковки ищем положение единственного ряда
        // и фазу продольной сетки. Старт строго от minAcross/minAlong теряет
        // места на наклонных и трапециевидных контурах, хотя с небольшим
        // сдвигом оба прямоугольника целиком помещаются внутри зоны.
        if (layoutType === 'street') {
            const maxRowStart = maxAcross - depth;
            const maxAlongStart = Math.min(maxAlong, minAlong + pitch);
            return searchBestRow([], minAcross, maxRowStart, minAlong, maxAlongStart);
        }

        // Для диагональной схемы фиксированное начало ряда часто теряет все
        // места на трапециях: парковочные прямоугольники не совпадают с фазой
        // границы. Перебираем небольшие сдвиги ряда и продольной сетки, оставляя
        // строгую проверку попадания каждого места внутрь исходного полигона.
        if (layoutType === 'angled') {
            const maxRowStart = maxAcross - depth;
            const firstCenter = minAlong - angledAlongHalfExtent;
            return searchBestRow([], minAcross, maxRowStart, firstCenter, firstCenter + pitch);
        }

        const stalls = [];
        for (const rowStart of rows) {
            stalls.push(...buildRow(rowStart, minAlong));
        }

        // Точный поиск положения ряда с шагом 10 см компенсирует
        // погрешность ручного обведения контура, не уменьшая реальные
        // габариты места и не разрешая парковочным прямоугольникам выходить
        // за полигон. Сравниваем с исходной раскладкой, чтобы не потерять
        // уже найденные два ряда.
        if (layoutType === 'perpendicular') {
            const maxRowStart = maxAcross - depth;
            const maxAlongStart = Math.min(maxAlong, minAlong + pitch);
            return searchBestRow(stalls, minAcross, maxRowStart, minAlong, maxAlongStart);
        }

        return stalls;
    }


    // Подбираем направление ряда по самому контуру, а не только по PCA.
    // Это важно и для диагональной, и для перпендикулярной схемы: у
    // вытянутых/трапециевидных зон главная ось PCA может не совпадать с бортом.
    // Для диагональной схемы проверяем оба направления каждого угла:
    // зеркальный наклон может лучше помещаться в конкретный контур.
    function generateParkingStalls(coordinates, layoutType = 'perpendicular', options = {}) {
        coordinates = normalizeValidPolygonCoordinates(coordinates);
        if (!coordinates) return [];

        if (!['street', 'angled', 'perpendicular'].includes(layoutType)) {
            return generateParkingStallsForAxis(coordinates, layoutType, null, options);
        }
        if (!Array.isArray(coordinates) || coordinates.length < 3) return [];

        // Для диагональной парковки продольная линия ряда должна быть
        // параллельна самой длинной стороне зоны. PCA и короткие рёбра здесь
        // не используем: они могут повернуть шаблон поперёк вытянутого контура.
        const candidates = layoutType === 'angled' ? [] : [null];
        const originLat = Number(coordinates[0]?.[0]);
        const originLng = Number(coordinates[0]?.[1]);
        if (!Number.isFinite(originLat) || !Number.isFinite(originLng)) return [];
        const longitudeScale = METERS_PER_DEGREE * Math.cos(originLat * Math.PI / 180);
        if (Math.abs(longitudeScale) < 0.001) return [];
        const local = coordinates.map(point => ({
            x: (Number(point?.[1]) - originLng) * longitudeScale,
            y: (Number(point?.[0]) - originLat) * METERS_PER_DEGREE
        }));
        if (local.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return [];

        const seenAxes = new Set();
        const addAxis = (dx, dy) => {
            const length = Math.hypot(dx, dy);
            if (length <= 0.001) return;
            let nx = dx / length;
            let ny = dy / length;
            // Направление оси нормализуем с учётом знака: для angled
            // противоположное направление имеет самостоятельный смысл.
            const key = `${Math.round(nx * 10000)},${Math.round(ny * 10000)}`;
            if (seenAxes.has(key)) return;
            seenAxes.add(key);
            candidates.push({ dx, dy });
        };

        // Для диагональной парковки ось ряда идёт вдоль длинной стороны зоны.
        // Удаляем промежуточные точки на прямых участках, чтобы разбивка контура
        // на дополнительные вершины не меняла выбор ориентации.
        const orientationRing = (() => {
            const ring = local.slice();
            let changed = true;
            while (changed && ring.length > 3) {
                changed = false;
                for (let i = 0; i < ring.length; i++) {
                    const previous = ring[(i - 1 + ring.length) % ring.length];
                    const current = ring[i];
                    const next = ring[(i + 1) % ring.length];
                    const ax = current.x - previous.x;
                    const ay = current.y - previous.y;
                    const bx = next.x - current.x;
                    const by = next.y - current.y;
                    const aLength = Math.hypot(ax, ay);
                    const bLength = Math.hypot(bx, by);
                    if (aLength <= 0.001 || bLength <= 0.001) continue;
                    const cross = Math.abs(ax * by - ay * bx);
                    const dot = ax * bx + ay * by;
                    if (dot > 0 && cross <= aLength * bLength * 0.01) {
                        ring.splice(i, 1);
                        changed = true;
                        break;
                    }
                }
            }
            return ring;
        })();

        if (layoutType === 'angled') {
            let longestEdgeLength = 0;
            const edges = [];
            for (let i = 0; i < orientationRing.length; i++) {
                const a = orientationRing[i];
                const b = orientationRing[(i + 1) % orientationRing.length];
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const length = Math.hypot(dx, dy);
                if (length <= 0.001) continue;
                edges.push({ dx, dy, length });
                longestEdgeLength = Math.max(longestEdgeLength, length);
            }

            // В вытянутых трапециях противоположные длинные стороны могут
            // иметь разную длину. Берём все выраженные продольные рёбра,
            // а не только самое длинное: иначе ось зоны определяется одной
            // случайной стороной и часть реальных контуров остаётся без мест.
            const minimumLongEdgeLength = longestEdgeLength * 0.6;
            for (const edge of edges) {
                if (edge.length < minimumLongEdgeLength) continue;
                addAxis(edge.dx, edge.dy);
                addAxis(-edge.dx, -edge.dy);
            }
        }

        // PCA остаётся кандидатом для параллельной и перпендикулярной схем.
        // Для диагональной схемы направление уже задано длинной стороной.
        let centerX = 0, centerY = 0;
        for (const point of local) {
            centerX += point.x / local.length;
            centerY += point.y / local.length;
        }
        let xx = 0, yy = 0, xy = 0;
        for (const point of local) {
            const dx = point.x - centerX;
            const dy = point.y - centerY;
            xx += dx * dx;
            yy += dy * dy;
            xy += dx * dy;
        }
        const pcaAngle = 0.5 * Math.atan2(2 * xy, xx - yy);
        if (layoutType !== 'angled') {
            addAxis(Math.cos(pcaAngle), Math.sin(pcaAngle));
            if (layoutType === 'street') {
                addAxis(-Math.cos(pcaAngle), -Math.sin(pcaAngle));
            }
        }

        // Для остальных схем рёбра полигона остаются кандидатами направления.
        if (layoutType !== 'angled') for (let i = 0; i < local.length; i++) {
            const a = local[i];
            const b = local[(i + 1) % local.length];
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            addAxis(dx, dy);
            if (layoutType === 'angled' || layoutType === 'street') addAxis(-dx, -dy);
        }

        let best = [];
        const requestedAngle = Number(options?.angleDegrees);
        const configuredAngle = Number.isFinite(requestedAngle) &&
            Math.abs(requestedAngle) >= MIN_ANGLED_PARKING_ANGLE_DEGREES &&
            Math.abs(requestedAngle) <= MAX_ANGLED_PARKING_ANGLE_DEGREES
            ? requestedAngle
            : DEFAULT_ANGLED_PARKING_ANGLE_DEGREES;
        // Длинная сторона парковочного места должна повторять короткую
        // сторону вытянутой зоны. Поэтому угол измеряется от оси ряда
        // (длинной стороны полигона) к короткой стороне на его торцах.
        // Для контуров с дополнительными коллинеарными вершинами используем
        // orientationRing, где прямые участки уже объединены.
        const inferAngledParkingAngle = axis => {
            const axisLength = Math.hypot(axis.dx, axis.dy);
            if (axisLength <= 0.001) return configuredAngle;

            const ux = axis.dx / axisLength;
            const uy = axis.dy / axisLength;
            const nx = -uy;
            const ny = ux;
            const legacyAngle = () => {
                const sideEdges = [];
                for (let i = 0; i < orientationRing.length; i++) {
                    const a = orientationRing[i];
                    const b = orientationRing[(i + 1) % orientationRing.length];
                    const dx = b.x - a.x;
                    const dy = b.y - a.y;
                    const length = Math.hypot(dx, dy);
                    if (length <= 0.001) continue;
                    let along = (dx * ux + dy * uy) / length;
                    let across = (dx * nx + dy * ny) / length;
                    if (across < 0) {
                        along = -along;
                        across = -across;
                    }
                    if (across > Math.abs(along)) {
                        sideEdges.push(Math.atan2(along, across));
                    }
                }
                if (!sideEdges.length) return configuredAngle;
                const skewRadians = sideEdges.reduce(
                    (sum, angle) => sum + Math.abs(angle), 0
                ) / sideEdges.length;
                return Math.max(
                    MIN_ANGLED_PARKING_ANGLE_DEGREES,
                    Math.min(MAX_ANGLED_PARKING_ANGLE_DEGREES,
                        configuredAngle + skewRadians * 180 / Math.PI)
                );
            };
            const projected = orientationRing.map(point => ({
                along: point.x * ux + point.y * uy,
                across: point.x * nx + point.y * ny
            }));
            const minAlong = Math.min(...projected.map(point => point.along));
            const maxAlong = Math.max(...projected.map(point => point.along));
            const minAcross = Math.min(...projected.map(point => point.across));
            const maxAcross = Math.max(...projected.map(point => point.across));
            const alongExtent = maxAlong - minAlong;
            const acrossExtent = maxAcross - minAcross;

            // На круглых/почти квадратных контурах нет однозначных коротких
            // торцов. Для них сохраняем прежний проверенный режим 40°.
            if (alongExtent < acrossExtent * 2.1) return legacyAngle();

            const endEdges = { min: [], max: [] };
            for (let i = 0; i < orientationRing.length; i++) {
                const a = orientationRing[i];
                const b = orientationRing[(i + 1) % orientationRing.length];
                const dx = b.x - a.x;
                const dy = b.y - a.y;
                const length = Math.hypot(dx, dy);
                if (length < alongExtent * 0.12) continue;

                // Короткий торец может быть почти параллелен оси ряда:
                // угол диагональной парковки не обязан быть больше 45°.
                // Отбираем торцы по длине относительно продольного габарита,
                // а не по соотношению проекций вдоль/поперёк.
                if (length > alongExtent * 0.6) continue;

                const midpointAlong = ((a.x + b.x) * 0.5) * ux +
                    ((a.y + b.y) * 0.5) * uy;
                const edge = { dx, dy, length };
                if (midpointAlong <= minAlong + alongExtent * 0.2) {
                    endEdges.min.push(edge);
                }
                if (midpointAlong >= maxAlong - alongExtent * 0.2) {
                    endEdges.max.push(edge);
                }
            }

            const longestAtEnd = edges => edges.sort((a, b) => b.length - a.length)[0];
            const minEnd = longestAtEnd(endEdges.min);
            const maxEnd = longestAtEnd(endEdges.max);
            if (!minEnd || !maxEnd) return legacyAngle();

            // У скошенной трапеции торцы закономерно не параллельны.
            // Вместо отказа от автоматического угла усредняем их направления
            // с учётом длины каждого торца.
            const relativeAngles = [minEnd, maxEnd].map(edge => {
                let angle = Math.atan2(edge.dy, edge.dx) - Math.atan2(uy, ux);
                while (angle > Math.PI / 2) angle -= Math.PI;
                while (angle < -Math.PI / 2) angle += Math.PI;
                return { angle, weight: edge.length };
            });
            const doubledX = relativeAngles.reduce(
                (sum, item) => sum + item.weight * Math.cos(2 * item.angle), 0
            );
            const doubledY = relativeAngles.reduce(
                (sum, item) => sum + item.weight * Math.sin(2 * item.angle), 0
            );
            const angle = 0.5 * Math.atan2(doubledY, doubledX);
            const degrees = Math.abs(angle * 180 / Math.PI);
            return degrees >= MIN_ANGLED_PARKING_ANGLE_DEGREES &&
                degrees <= MAX_ANGLED_PARKING_ANGLE_DEGREES
                ? angle * 180 / Math.PI
                : configuredAngle;
        };

        for (const axis of candidates) {
            // Явно переданный допустимый угол оставляем для совместимости.
            // Без него длинная сторона места совпадает с выбранным ребром.
            const requestedAngleIsValid = Number.isFinite(requestedAngle) &&
                (Math.abs(requestedAngle) < 0.001 ||
                    (Math.abs(requestedAngle) >= 15 &&
                        Math.abs(requestedAngle) <= MAX_ANGLED_PARKING_ANGLE_DEGREES));
            const effectiveAngle = requestedAngleIsValid
                ? requestedAngle
                : layoutType === 'angled' ? inferAngledParkingAngle(axis) : null;
            // Автоматический угол имеет знак, заданный короткой стороной.
            // Не пробуем зеркальный вариант: он уже не будет параллелен торцу.
            // Для явно заданного пользователем угла сохраняем прежний перебор.
            const primaryAngles = layoutType === 'angled'
                ? (requestedAngleIsValid ? [effectiveAngle, -effectiveAngle] : [effectiveAngle])
                : [null];

            let axisBest = [];
            for (const angleDegrees of primaryAngles) {
                const stalls = generateParkingStallsForAxis(
                    coordinates,
                    layoutType,
                    axis,
                    angleDegrees === null ? options : { ...options, angleDegrees }
                );
                if (stalls.length > axisBest.length) axisBest = stalls;
            }

            // Если расчётный угол не дал ни одного места, пробуем несколько
            // диагональных углов. Это резерв для асимметричных и клиновидных
            // зон, где по двум торцам нельзя надёжно восстановить один угол.
            if (layoutType === 'angled' && !requestedAngleIsValid && axisBest.length === 0) {
                const fallbackAngles = [15, 25, 35, 45, 55, 65, 75, 85, 90]
                    .map(angle => angle * (Math.sign(effectiveAngle) || 1));
                for (const angleDegrees of fallbackAngles) {
                    if (Math.abs(angleDegrees - effectiveAngle) < 0.001) continue;
                    const stalls = generateParkingStallsForAxis(
                        coordinates,
                        layoutType,
                        axis,
                        { ...options, angleDegrees }
                    );
                    if (stalls.length > axisBest.length) axisBest = stalls;
                }
            }

            if (axisBest.length > best.length) best = axisBest;
        }
        return best;
    }

    function generatePerpendicularStalls(coordinates) {
        return generateParkingStalls(coordinates, 'perpendicular');
    }

    root.ParkNearParkingLayout = { generateParkingStalls, generatePerpendicularStalls };
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = { generateParkingStalls, generatePerpendicularStalls };
    }
})(typeof window !== 'undefined' ? window : globalThis);
