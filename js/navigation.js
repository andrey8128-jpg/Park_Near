 // ===================== МАРШРУТ =====================
function buildRouteToParking(parkingId) {
    const data =
        parkingDataCache[parkingId] ||
        (currentParkingId === parkingId ? currentParkingData : null);
    if (!data) {
        alert('Не удалось найти данные парковки.');
        return;
    }
    // Преобразуем координаты в числа.
    const lat = Number(data.lat);
    const lng = Number(data.lng);
    if (
        data.lat == null ||
        data.lng == null ||
        data.lat === '' ||
        data.lng === '' ||
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        lat < -90 || lat > 90 ||
        lng < -180 || lng > 180 ||
        (lat === 0 && lng === 0)
    ) {
        console.error('Некорректные координаты парковки:', data);
        alert('У этой парковки отсутствуют корректные координаты.');
        return;
    }
    // Формируем ссылку на автомобильный маршрут в Яндекс Картах.
    const url = new URL('https://yandex.ru/maps/');
    url.searchParams.set('rtext', `~${lat},${lng}`);
    url.searchParams.set('rtt', 'auto');
    // Открываем карты непосредственно по нажатию кнопки.
    const mapsWindow = window.open(url.toString(), '_blank');
    // Если браузер запретил новую вкладку, открываем в текущей.
    if (!mapsWindow) {
        window.location.href = url.toString();
        return;
    }
    // Закрываем карточку после открытия маршрута.
    closeCenterSheet();
}
    
    function updateRouteInfoFromMultiRoute(route) {
        route.model.events.add('update', function() {
            var activeRoute = route.getActiveRoute();
            if (!activeRoute) return;
            var distance = activeRoute.getLength();
            var time = activeRoute.getTime();
            var distKm = (distance / 1000).toFixed(1);
            var timeMin = Math.round(time / 60);
            var instructions = activeRoute.getWayPoints();
            var stepsHtml = '';
            instructions.forEach(function(item, index) {
                if (index > 0 && index < 10) {
                    stepsHtml +=
                        `<div style="font-size:12px; color:var(--text-secondary);">${escapeHtml(item.getName())}</div>`;
                }
            });
            var free = routeParkingData.totalSpots - routeParkingData.occupiedSpots;
            document.getElementById('routeInfo').innerHTML = `
            <div style="margin-bottom:8px;">
                <div style="font-weight:600; font-size:18px;">
                 ${window.pnIcon('car', {size:20})} До парковки
                 </div>

                 <div>
                 ${window.pnIcon('route', {size:16})}
                 Расстояние: <b>${distKm}</b> км
                 </div>

                 <div>
                 ${window.pnIcon('clock', {size:16})}
                 Время в пути: <b>${timeMin}</b> мин
                </div>

                 <div>
                 ${window.pnIcon('parking', {size:16})}
                 Свободных мест: <b>${free}</b> / ${routeParkingData.totalSpots}
                </div>
                <div style="font-size:12px; color:var(--text-secondary);">Обновлено: ${formatDateTime(routeParkingData.timestamp)}</div>
            </div>
            <div style="margin-top:8px; border-top:0.5px solid var(--border-color); padding-top:8px; max-height:120px; overflow-y:auto;">
                <div style="font-size:13px; font-weight:500;">
                ${window.pnIcon('map', {size:16})}
                Основные точки маршрута:
                 </div>
                ${stepsHtml || '<div style="font-size:12px; color:var(--text-secondary);">Инструкции не доступны</div>'}
            </div>
        `;
        });
    }
   
function startNavigation() {
    if (!routeEndCoords) {
        alert('Сначала постройте маршрут');
        return;
    }
    getUserLocation()
        .then(coords => {
            const fromLat = coords.lat;
            const fromLng = coords.lng;
            const toLat = routeEndCoords[0];
            const toLng = routeEndCoords[1];
            const url = `https://yandex.ru/maps/?rtext=${fromLat},${fromLng}~${toLat},${toLng}&rtt=auto`;
            window.open(url, '_blank');
        })
        .catch(() => {
            const toLat = routeEndCoords[0];
            const toLng = routeEndCoords[1];
            const url = `https://yandex.ru/maps/?rtext=~${toLat},${toLng}&rtt=auto`;
            window.open(url, '_blank');
        });
}
    function closeRoute() {
        if (currentRoute) { map.geoObjects.remove(currentRoute);
            currentRoute = null; }
        document.getElementById('routeCard').classList.remove('active');
        routeStartCoords = null;
        routeEndCoords = null;
        routeParkingData = null;
    }
