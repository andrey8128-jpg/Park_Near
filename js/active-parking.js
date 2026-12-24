/* ===== АКТИВНАЯ СТОЯНКА: ЛОКАЛЬНОЕ СОСТОЯНИЕ И ТАЙМЕР ===== */
(function () {
    'use strict';
    function getStorageKey() {
        const userId = String(window.currentUser?.id || '').trim();
        return userId ? `parknear_active_parking:${userId}` : null;
    }
    let timerInterval = null;
    let leaving = false;
    const DEPARTURE_DISTANCE_METERS = 200;
    const DEPARTURE_CONFIRMATION_MS = 15000;
    const MAX_GEOLOCATION_ACCURACY_METERS = 75;
    const DEPARTURE_SNOOZE_MS = 10 * 60 * 1000;
    let departureSnoozedUntil = 0;
    let departureDialog = null;
    let departureWatchId = null;
    let departureWatchGeneration = 0;
    let departureWatchSessionId = null;
    let departureWatchLoading = false;
    let departureOutsideSince = null;

    function stopDepartureWatch() {
        departureWatchGeneration += 1;
        if (departureWatchId !== null && navigator.geolocation) {
            navigator.geolocation.clearWatch(departureWatchId);
        }
        departureWatchId = null;
        departureWatchLoading = false;
        departureOutsideSince = null;
    }

    function closeDepartureDialog() {
        if (!departureDialog) return;
        departureDialog.remove();
        departureDialog = null;
    }

    function showDepartureDialog(session) {
        if (departureDialog || !document.body) return;
        const overlay = document.createElement('div');
        overlay.className = 'pn-departure-overlay';
        overlay.setAttribute('role', 'presentation');

        const dialog = document.createElement('section');
        dialog.className = 'pn-departure-dialog';
        dialog.setAttribute('role', 'dialog');
        dialog.setAttribute('aria-modal', 'true');
        dialog.setAttribute('aria-labelledby', 'pnDepartureTitle');
        dialog.setAttribute('aria-describedby', 'pnDepartureDescription');

        const title = document.createElement('h2');
        title.id = 'pnDepartureTitle';
        title.textContent = 'Вы покинули парковку?';

        const description = document.createElement('p');
        description.id = 'pnDepartureDescription';
        description.textContent =
            `Похоже, вы удалились от парковки «${session.parkingName || 'Парковка'}». Завершить парковочную сессию?`;

        const actions = document.createElement('div');
        actions.className = 'pn-departure-actions';

        const stayButton = document.createElement('button');
        stayButton.type = 'button';
        stayButton.className = 'pn-departure-stay';
        stayButton.textContent = 'Я ещё здесь';

        const finishButton = document.createElement('button');
        finishButton.type = 'button';
        finishButton.className = 'pn-departure-finish';
        finishButton.textContent = 'Завершить парковку';

        const stay = () => {
            departureSnoozedUntil = Date.now() + DEPARTURE_SNOOZE_MS;
            departureOutsideSince = null;
            closeDepartureDialog();
        };

        stayButton.addEventListener('click', stay);
        finishButton.addEventListener('click', async () => {
            finishButton.disabled = true;
            finishButton.textContent = 'Завершение…';
            closeDepartureDialog();
            if (typeof window.endParkingSession === 'function') {
                const finished = await window.endParkingSession(session.parkingId);
                if (!finished) {
                    departureSnoozedUntil = Date.now() + DEPARTURE_SNOOZE_MS;
                }
            }
        });

        dialog.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                stay();
                return;
            }
            if (event.key !== 'Tab') return;
            const focusable = [stayButton, finishButton].filter(button => !button.disabled);
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });

        actions.append(stayButton, finishButton);
        dialog.append(title, description, actions);
        overlay.append(dialog);
        document.body.append(overlay);
        departureDialog = overlay;
        stayButton.focus();
    }


    async function startDepartureWatch() {
        const session = getSavedParking();
        if (
            !session ||
            !session.parkingId ||
            !navigator.geolocation ||
            document.visibilityState === 'hidden' ||
            departureWatchId !== null ||
            departureWatchLoading ||
        ) {
            return;
        }

        departureWatchSessionId = session.parkingId;
        departureWatchLoading = true;
        const watchGeneration = ++departureWatchGeneration;
        try {
            const response = await fetch(
                `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(session.parkingId)}`,
                { cache: 'no-store' }
            );
            const result = await response.json();
            if (!response.ok || !result.success || !result.parking) {
                throw new Error(result.error || 'Не удалось получить координаты парковки');
            }

            const parkingLatitude = Number(result.parking.lat ?? result.parking.latitude);
            const parkingLongitude = Number(result.parking.lng ?? result.parking.longitude);
            if (
                !Number.isFinite(parkingLatitude) ||
                Math.abs(parkingLatitude) > 90 ||
                !Number.isFinite(parkingLongitude) ||
                Math.abs(parkingLongitude) > 180
            ) {
                throw new Error('У парковки отсутствуют корректные координаты');
            }

            const currentSession = getSavedParking();
            if (
                !currentSession ||
                currentSession.parkingId !== departureWatchSessionId ||
                document.visibilityState === 'hidden' ||
                watchGeneration !== departureWatchGeneration
            ) {
                return;
            }

            departureWatchId = navigator.geolocation.watchPosition(
                position => {
                    const activeSession = getSavedParking();
                    if (
                        !activeSession ||
                        activeSession.parkingId !== departureWatchSessionId
                    ) {
                        stopDepartureWatch();
                        return;
                    }

                    const accuracy = Number(position.coords.accuracy);
                    if (
                        !Number.isFinite(accuracy) ||
                        accuracy > MAX_GEOLOCATION_ACCURACY_METERS
                    ) {
                        departureOutsideSince = null;
                        return;
                    }

                    const distance = window.ParkNearDeparture?.getDistanceInMeters(
                        position.coords.latitude,
                        position.coords.longitude,
                        parkingLatitude,
                        parkingLongitude
                    );

                    // Учитываем погрешность геолокации, чтобы не реагировать
                    // на неточные координаты рядом с границей порога.
                    if (
                        !window.ParkNearDeparture?.isDefinitelyOutside(
                            distance,
                            accuracy,
                            DEPARTURE_DISTANCE_METERS
                        ) || Date.now() < departureSnoozedUntil
                    ) {
                        departureOutsideSince = null;
                        return;
                    }

                    if (departureOutsideSince === null) {
                        departureOutsideSince = Date.now();
                        return;
                    }

                    if (Date.now() - departureOutsideSince < DEPARTURE_CONFIRMATION_MS) {
                        return;
                    }

                    departureOutsideSince = null;
                    showDepartureDialog(activeSession);
                },
                error => {
                    console.warn(
                        'ParkNear: не удалось отследить перемещение от парковки:',
                        error.message
                    );
                },
                {
                    enableHighAccuracy: false,
                    maximumAge: 10000,
                    timeout: 20000
                }
            );
        } catch (error) {
            console.warn('ParkNear: определение отъезда недоступно:', error.message);
        } finally {
            if (watchGeneration === departureWatchGeneration) {
                departureWatchLoading = false;
            }
        }
    }

    function syncDepartureWatch() {
        if (document.visibilityState === 'hidden') {
            stopDepartureWatch();
            return;
        }
        const session = getSavedParking();
        if (
            departureWatchId !== null &&
            (!session || session.parkingId !== departureWatchSessionId)
        ) {
            stopDepartureWatch();
            departureWatchSessionId = null;
        }
        if (!session) return;
        startDepartureWatch();
    }
function normalizeStartedAt(value) {
    if (value === null || value === undefined || value === '') {
        return null;
    }
     let timestamp;
    if (typeof value === 'number') {
        timestamp = value;
    } else {
        const numericValue = Number(value);
        timestamp = Number.isFinite(numericValue)
            ? numericValue
            : Date.parse(value);
    }
    if (!Number.isFinite(timestamp) || timestamp <= 0) {
        return null;
    }
    // Переводим Unix timestamp из секунд в миллисекунды.
    if (timestamp < 1e12) {
        timestamp *= 1000;
    }
    return Number.isFinite(new Date(timestamp).getTime())
        ? timestamp
        : null;
}
    function getSavedParking() {
        try {
            const storageKey = getStorageKey();
            if (!storageKey) return null;
            const raw = localStorage.getItem(storageKey);
            if (!raw) return null;
            const session = JSON.parse(raw);
            if (
               !session ||
               !session.parkingId ||
               !normalizeStartedAt(session.startedAt)
)            {
                localStorage.removeItem(storageKey);
                return null;
            }
            return session;
        } catch (error) {
            console.error('Не удалось прочитать активную стоянку:', error);
            return null;
        }
    }
    function saveParking(session) {
        try {
            const storageKey = getStorageKey();
            if (!storageKey) return;
            localStorage.setItem(storageKey, JSON.stringify(session));
        } catch (error) {
            console.error('Не удалось сохранить активную стоянку:', error);
        }
    }
function formatDuration(startedAt) {
    const normalizedStartedAt = normalizeStartedAt(startedAt);
    if (!normalizedStartedAt) {
        return '00:00:00';
    }
    const elapsed = Math.max(
        0,
        Math.floor((Date.now() - normalizedStartedAt) / 1000)
    );
    const hours = Math.floor(elapsed / 3600);
    const minutes = Math.floor((elapsed % 3600) / 60);
    const seconds = elapsed % 60;
    return [hours, minutes, seconds]
        .map(value => String(value).padStart(2, '0'))
        .join(':');
}
    function renderBanner() {
        const banner = document.getElementById('activeParkingBanner');
        const nameEl = document.getElementById('activeParkingName');
        const timerEl = document.getElementById('activeParkingTimer');
        if (!banner || !nameEl || !timerEl) return;
        const session = getSavedParking();
        if (!session) {
            banner.hidden = true;
            if (timerInterval) {
                clearInterval(timerInterval);
                timerInterval = null;
            }
            return;
        }
        nameEl.textContent = session.parkingName || 'Парковка';
        timerEl.textContent = formatDuration(session.startedAt);
        banner.hidden = false;
        if (!timerInterval) {
            timerInterval = setInterval(() => {
                const current = getSavedParking();
                if (!current) {
                    renderBanner();
                    return;
                }
                timerEl.textContent = formatDuration(current.startedAt);
            }, 1000);
        }
    }
    // Вызывается после успешного создания парковочной сессии.
window.setLocalActiveParking = function (parkingId, parkingName, startedAt) {
    const normalizedStartedAt = normalizeStartedAt(startedAt);
    if (!normalizedStartedAt) {
        console.error(
            'Не удалось определить время начала парковки:',
            startedAt
        );
        return;
    }
    saveParking({
        parkingId: String(parkingId),
        parkingName: parkingName || 'Парковка',
        startedAt: normalizedStartedAt
    });
    renderBanner();
    updateParkingButtonHighlight();
    syncDepartureWatch();
};
    // Вызывается после успешного завершения парковочной сессии.
    window.clearLocalActiveParking = function () {
        try {
            const storageKey = getStorageKey();
            if (storageKey) localStorage.removeItem(storageKey);
        } catch (error) {
            console.error('Не удалось очистить активную стоянку:', error);
        }
        leaving = false;
        stopDepartureWatch();
        departureWatchSessionId = null;
        departureSnoozedUntil = 0;
        closeDepartureDialog();
        renderBanner();
        updateParkingButtonHighlight();
    };
    window.getLocalActiveParking = getSavedParking;
    function updateParkingButtonHighlight() {
        const session = getSavedParking();
        document
            .querySelectorAll('.pn-card-park-btn')
            .forEach(button => {
                const onclick = button.getAttribute('onclick') || '';
                const match = onclick.match(
                    /(?:startParkingSession|endParkingSession)\(['"]([^'"]+)['"]\)/
                );
                button.classList.toggle(
                    'is-active-parking',
                    Boolean(session && match && match[1] === session.parkingId)
                );
            });
    }
    async function handleLeave() {
        if (leaving) return;
        const session = getSavedParking();
        if (!session) {
            renderBanner();
            return;
        }
        if (typeof window.endParkingSession !== 'function') {
            alert('Не удалось завершить стоянку: функция не найдена.');
            return;
        }
        const button = document.getElementById('activeParkingLeaveBtn');
        leaving = true;
        if (button) {
            button.disabled = true;
            button.textContent = 'Завершение…';
        }
        try {
            await window.endParkingSession(session.parkingId);
        } finally {
            leaving = false;
            if (button) {
                button.disabled = false;
                button.textContent = 'Я уехал';
            }
        }
    }
    
function init() {
    const button = document.getElementById('activeParkingLeaveBtn');
    const bannerInfo = document.querySelector('#activeParkingBanner .active-parking-info');
    if (button) {
        button.addEventListener('click', handleLeave);
    }
    if (bannerInfo) {
        bannerInfo.style.cursor = 'pointer';
        bannerInfo.setAttribute('role', 'button');
        bannerInfo.setAttribute('tabindex', '0');
        bannerInfo.setAttribute('aria-label', 'Открыть активную парковку');
        const openActiveParking = async function () {
            const session = getSavedParking();
            if (!session) {
                alert('Активная парковка не найдена');
                return;
            }
            try {
                const response = await fetch(
                    `${window.PARKNEAR_API_URL}/api/parkings/${encodeURIComponent(session.parkingId)}`,
                    { cache: 'no-store' }
                );
                const result = await response.json();
                if (!response.ok || !result.success || !result.parking) {
                    throw new Error(result.error || 'Не удалось загрузить парковку');
                }
                if (typeof window.openCenterSheet !== 'function') {
                    throw new Error('Не найдена функция открытия карточки парковки');
                }
                window.openCenterSheet(session.parkingId, result.parking);
            } catch (error) {
                console.error('Ошибка открытия активной парковки:', error);
                alert(error.message || 'Не удалось открыть активную парковку');
            }
        };
        bannerInfo.addEventListener('click', openActiveParking);
        bannerInfo.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openActiveParking();
            }
        });
    }
        renderBanner();
    updateParkingButtonHighlight();
    syncDepartureWatch();
    document.addEventListener('visibilitychange', syncDepartureWatch);
}

// Запускаем восстановление активной парковки после загрузки страницы.
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
} else {
    init();
}

})();