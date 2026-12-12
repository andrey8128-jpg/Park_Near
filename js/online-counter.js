(function initOnlineVisitorsCounter() {
    'use strict';

    const apiUrl = window.PARKNEAR_API_URL;
    const counter = document.getElementById('onlineUsersCounter');
    const countLabel = document.getElementById('onlineUsersCount');
    const panel = document.getElementById('panel');
    const historyPanel = document.getElementById('onlineUsersHistory');
    const historyList = document.getElementById('onlineUsersHistoryList');
    const historyToggle = document.getElementById('onlineUsersToggle');
    let historyRequestInFlight = false;
    const storageKey = 'parkNearOnlineVisitorToken';
    const legacyStorageKey = 'parkNearOnlineVisitorId';
    const heartbeatIntervalMs = 20 * 1000;
    let heartbeatInFlight = false;
    let countRequestInFlight = false;
    let isModerator = false;

    if (!apiUrl || !counter || !countLabel) return;

    function syncCounterVisibility() {
        const shouldHide = !isModerator ||
            !localStorage.getItem('parkNearSessionToken') ||
            Boolean(panel && panel.classList.contains('active'));
        counter.hidden = shouldHide;
        if (shouldHide) closeHistory();
    }

    syncCounterVisibility();
    if (panel && typeof MutationObserver === 'function') {
        const panelObserver = new MutationObserver(syncCounterVisibility);
        panelObserver.observe(panel, {
            attributes: true,
            attributeFilter: ['class']
        });
    }

    function getStoredVisitorToken() {
        try {
            const token = localStorage.getItem(storageKey);
            if (token && token.length <= 2048 && token.includes('.')) return token;
            localStorage.removeItem(storageKey);
            localStorage.removeItem(legacyStorageKey);
        } catch (error) {
            console.warn('ParkNear: хранилище онлайн-счётчика недоступно:', error);
        }
        return null;
    }

    async function requestVisitorToken() {
        const response = await fetch(`${apiUrl}/api/online/visitor-token`, {
            method: 'GET',
            cache: 'no-store'
        });
        const result = await response.json().catch(() => ({}));
        if (!response.ok) {
            const reason = typeof result.error === 'string' && result.error.trim()
                ? result.error.trim()
                : `HTTP ${response.status}`;
            throw new Error(`HTTP ${response.status}: ${reason}`);
        }
        if (!result.success || typeof result.token !== 'string' ||
            result.token.length > 2048 || !result.token.includes('.')) {
            throw new Error('Некорректный токен онлайн-посетителя');
        }

        try {
            localStorage.setItem(storageKey, result.token);
            localStorage.removeItem(legacyStorageKey);
        } catch (error) {
            console.warn('ParkNear: не удалось сохранить токен онлайн-счётчика:', error);
        }
        return result.token;
    }

    async function ensureVisitorToken() {
        if (visitorToken) return visitorToken;
        visitorToken = await requestVisitorToken();
        return visitorToken;
    }

    async function refreshModeratorCount() {
        let sessionToken = null;
        try {
            sessionToken = localStorage.getItem('parkNearSessionToken');
        } catch (error) {
            isModerator = false;
            syncCounterVisibility();
            return;
        }
        if (!sessionToken || countRequestInFlight || navigator.onLine === false) {
            isModerator = false;
            syncCounterVisibility();
            return;
        }

        countRequestInFlight = true;
        try {
            const response = await fetch(`${apiUrl}/api/online/count`, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${sessionToken}` },
                cache: 'no-store'
            });
            if (response.status === 401 || response.status === 403) {
                isModerator = false;
                syncCounterVisibility();
                return;
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);

            const result = await response.json();
            if (!result.success || !Number.isSafeInteger(result.count) || result.count < 0) {
                throw new Error('Некорректный ответ онлайн-счётчика');
            }
            isModerator = true;
            countLabel.textContent = `${new Intl.NumberFormat('ru-RU').format(result.count)} онлайн`;
            counter.dataset.state = 'online';
            syncCounterVisibility();
        } catch (error) {
            isModerator = false;
            syncCounterVisibility();
            console.warn('ParkNear: не удалось обновить онлайн-счётчик:', error.message);
        } finally {
            countRequestInFlight = false;
        }
    }

    function closeHistory() {
        if (historyPanel) historyPanel.hidden = true;
        if (historyToggle) historyToggle.setAttribute('aria-expanded', 'false');
        counter.classList.remove('is-expanded');
    }

    function renderHistory(hours) {
        if (!historyList) return;
        historyList.replaceChildren();
        if (!Array.isArray(hours) || hours.length === 0) {
            const empty = document.createElement('p');
            empty.className = 'online-history-empty';
            empty.textContent = 'История пока не накоплена';
            historyList.appendChild(empty);
            return;
        }

        const dayFormatter = new Intl.DateTimeFormat('ru-RU', {
            day: '2-digit', month: '2-digit'
        });
        const hourFormatter = new Intl.DateTimeFormat('ru-RU', {
            hour: '2-digit'
        });
        let currentDay = '';

        hours.forEach(item => {
            const date = new Date(item.hourStart);
            if (!Number.isFinite(date.getTime())) return;
            const dayKey = [date.getFullYear(), date.getMonth(), date.getDate()].join('-');
            if (dayKey !== currentDay) {
                currentDay = dayKey;
                const heading = document.createElement('div');
                heading.className = 'online-history-day';
                heading.textContent = dayFormatter.format(date);
                historyList.appendChild(heading);
            }
            const row = document.createElement('div');
            row.className = 'online-history-row';
            const time = document.createElement('span');
            time.textContent = hourFormatter.format(date);
            const peak = document.createElement('strong');
            peak.textContent = String(Number.isSafeInteger(item.peakCount) ? item.peakCount : 0);
            row.append(time, peak);
            historyList.appendChild(row);
        });
    }

    async function loadHistory() {
        if (historyRequestInFlight || !isModerator || !historyList) return;
        let sessionToken = null;
        try {
            sessionToken = localStorage.getItem('parkNearSessionToken');
        } catch (error) {
            closeHistory();
            return;
        }
        if (!sessionToken) {
            closeHistory();
            return;
        }

        historyRequestInFlight = true;
        historyList.textContent = 'Загружаем историю...';
        try {
            const response = await fetch(`${apiUrl}/api/online/history`, {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${sessionToken}` },
                cache: 'no-store'
            });
            if (response.status === 401 || response.status === 403) {
                isModerator = false;
                syncCounterVisibility();
                return;
            }
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const result = await response.json();
            if (!result.success || !Array.isArray(result.hours)) {
                throw new Error('Некорректный ответ истории онлайна');
            }
            renderHistory(result.hours);
        } catch (error) {
            historyList.textContent = 'Не удалось загрузить историю';
            console.warn('ParkNear: не удалось загрузить историю онлайна:', error.message);
        } finally {
            historyRequestInFlight = false;
        }
    }

    function toggleHistory() {
        if (!isModerator || !historyPanel) return;
        const shouldOpen = historyPanel.hidden;
        if (!shouldOpen) {
            closeHistory();
            return;
        }
        historyPanel.hidden = false;
        historyToggle?.setAttribute('aria-expanded', 'true');
        counter.classList.add('is-expanded');
        loadHistory();
    }

    historyToggle?.addEventListener('click', toggleHistory);
    historyToggle?.addEventListener('keydown', event => {
        if (event.key === 'Escape') closeHistory();
    });

    let visitorToken = getStoredVisitorToken();

    async function postHeartbeat(token) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 8000);
        try {
            return await fetch(`${apiUrl}/api/online/heartbeat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token }),
                cache: 'no-store',
                signal: controller.signal
            });
        } finally {
            clearTimeout(timeoutId);
        }
    }

    async function sendHeartbeat() {
        if (heartbeatInFlight || navigator.onLine === false) return;
        heartbeatInFlight = true;
        try {
            await ensureVisitorToken();
            let response = await postHeartbeat(visitorToken);

            // Подпись могла стать недействительной после смены секрета на сервере.
            if (response.status === 401) {
                visitorToken = null;
                try { localStorage.removeItem(storageKey); } catch (error) {
                    console.warn('ParkNear: не удалось сбросить токен онлайн-счётчика:', error);
                }
                await ensureVisitorToken();
                response = await postHeartbeat(visitorToken);
            }

            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const result = await response.json();
            if (!result.success) throw new Error('Некорректный ответ heartbeat');
        } catch (error) {
            console.warn('ParkNear: не удалось обновить heartbeat:', error.message);
        } finally {
            heartbeatInFlight = false;
            await refreshModeratorCount();
        }
    }

    sendHeartbeat();
    window.setInterval(sendHeartbeat, heartbeatIntervalMs);
    window.addEventListener('online', sendHeartbeat);
    window.addEventListener('storage', event => {
        if (event.key === 'parkNearSessionToken') {
            if (!event.newValue) isModerator = false;
            syncCounterVisibility();
            if (event.newValue) refreshModeratorCount();
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') sendHeartbeat();
    });
})();
