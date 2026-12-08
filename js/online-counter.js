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
    const storageKey = 'parkNearOnlineVisitorId';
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

    function createVisitorId() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return window.crypto.randomUUID();
        }
        if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') {
            return null;
        }
        const bytes = window.crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
        return [
            hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16),
            hex.slice(16, 20), hex.slice(20)
        ].join('-');
    }

    function getVisitorId() {
        try {
            let visitorId = localStorage.getItem(storageKey);
            if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(visitorId || '')) {
                visitorId = createVisitorId();
                if (!visitorId) return null;
                localStorage.setItem(storageKey, visitorId);
            }
            return visitorId;
        } catch (error) {
            console.warn('ParkNear: хранилище онлайн-счётчика недоступно:', error);
            return null;
        }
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

    const visitorId = getVisitorId();
    if (!visitorId) return;

    async function sendHeartbeat() {
        if (heartbeatInFlight || navigator.onLine === false) return;
        heartbeatInFlight = true;
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 8000);
            let response;
            try {
                response = await fetch(`${apiUrl}/api/online/heartbeat`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ visitorId }),
                    cache: 'no-store',
                    signal: controller.signal
                });
            } finally {
                clearTimeout(timeoutId);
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
