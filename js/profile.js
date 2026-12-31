 // ===================== ПРОФИЛЬ И ИСТРОРИЯ =====================
function filterProfileAchievements(category, button) {
    const section = button?.closest('.pn-achievements');
    if (!section) return;
    section.querySelectorAll('.pn-achievement-filter').forEach(filterButton => {
        const active = filterButton === button;
        filterButton.classList.toggle('is-active', active);
        filterButton.setAttribute('aria-pressed', String(active));
    });
    section.querySelectorAll('.pn-achievement-card').forEach(card => {
        card.hidden = category !== 'all' && card.dataset.category !== category;
    });
}

function renderProfile(content) {
    if (!content) return;

    if (!currentUser) {
        content.innerHTML = `
            <div class="pn-profile-login">
               <div class="pn-profile-login-icon">
                 ${window.pnIcon('user', {size:28})}
                   </div>
                <h2>Добро пожаловать</h2>
                <p>Войдите, чтобы сохранять парковки, город и настройки.</p>
                <button type="button" onclick="startYandexLogin()" style="width:100%;padding:14px;border:0;border-radius:12px;background:#FCE000;color:#111;font-weight:600;cursor:pointer;">
                    Я Войти через Яндекс
                </button>
                <button type="button" class="guest-btn" onclick="continueAsGuest()">
                    Продолжить как гость
                </button>
                <button type="button" class="pn-logout-btn" onclick="logoutUser()">
                    Выйти из аккаунта
                </button>
            </div>`;
        return;
    }

    const profileUserId = String(currentUser.id);
    const profileCacheKey = `profile_${profileUserId}`;
    const favoritesCacheKey = `favorites_${profileUserId}`;
    const isGuest = profileUserId.startsWith('guest_');
 // Доступ к модерации только по серверной роли
const canViewAnalytics =
    !isGuest &&
    !window.isOfflineSession &&
    ['moderator', 'admin'].includes(currentUser.role);
const canModerate =
    !isGuest &&
    !window.isOfflineSession &&
    ['moderator', 'admin'].includes(currentUser.role);
const loadProfileData = async () => {
    if (isGuest) {
        return { profileData: {}, favorites: [] };
    }
    // Офлайн: сразу используем локальный кэш
    if (!navigator.onLine || window.isOfflineSession) {
        if (!window.ParkNearOffline) {
            throw new Error('Локальное хранилище недоступно');
        }
        const [cachedProfile, cachedFavorites] = await Promise.all([
            ParkNearOffline.getUserData(profileCacheKey),
            ParkNearOffline.getUserData(favoritesCacheKey)
        ]);
        if (!cachedProfile) {
            throw new Error('Нет сохранённых данных профиля для офлайн-режима');
        }
        return {
            profileData: cachedProfile,
            favorites: Array.isArray(cachedFavorites)
                ? cachedFavorites
                : []
        };
    }
    // Онлайн: профиль и избранное загружаются независимо.
    // Ошибка избранного не должна блокировать весь экран профиля.
    let safeProfile;
    try {
        const profileData = await requestUserProfile('GET');
        if (!profileData || typeof profileData !== 'object' || Array.isArray(profileData)) {
            throw new Error('Сервер вернул некорректные данные профиля');
        }
        safeProfile = profileData;
        if (window.ParkNearOffline) {
            try {
                await ParkNearOffline.saveUserData(profileCacheKey, safeProfile);
            } catch (cacheError) {
                console.warn('Не удалось сохранить профиль в локальный кэш:', cacheError);
            }
        }
    } catch (profileError) {
        console.warn('Не удалось загрузить профиль с сервера:', profileError);
        if (!window.ParkNearOffline) throw profileError;
        const cachedProfile = await ParkNearOffline.getUserData(profileCacheKey);
        if (!cachedProfile) throw profileError;
        safeProfile = cachedProfile;
    }

    let safeFavorites = [];
    try {
        const favoritesResult = await favoritesRequest();
        safeFavorites = Array.isArray(favoritesResult?.favorites)
            ? favoritesResult.favorites
            : [];
        if (window.ParkNearOffline) {
            try {
                await ParkNearOffline.saveUserData(favoritesCacheKey, safeFavorites);
            } catch (cacheError) {
                console.warn('Не удалось сохранить избранное в локальный кэш:', cacheError);
            }
        }
    } catch (favoritesError) {
        console.warn('Не удалось загрузить избранное для профиля:', favoritesError);
        if (window.ParkNearOffline) {
            try {
                const cachedFavorites = await ParkNearOffline.getUserData(favoritesCacheKey);
                safeFavorites = Array.isArray(cachedFavorites) ? cachedFavorites : [];
            } catch (cacheError) {
                console.warn('Не удалось прочитать кэш избранного:', cacheError);
            }
        }
    }

    return { profileData: safeProfile, favorites: safeFavorites };
};
    loadProfileData().then(({ profileData, favorites }) => {
        const stats = profileData.stats || {};
        const achievements = Array.isArray(profileData.achievements)
            ? profileData.achievements
            : [];
        const unlockedAchievements = achievements.filter(item => item.completed).length;
        const achievementCategoryLabels = {
            explorer: 'Исследователь',
            reliability: 'Надёжность',
            community: 'Сообщество',
            driver: 'Водитель',
            activity: 'Активность'
        };
        const achievementRarityLabels = {
            rare: 'Редкое',
            epic: 'Эпическое',
            legendary: 'Легендарное'
        };
        const achievementCategories = [...new Set(
            achievements
                .map(item => item.category)
                .filter(category => typeof category === 'string' && category)
        )];
        const achievementCategoryIcons = {
            explorer: 'mapPin',
            reliability: 'shieldCheck',
            community: 'users',
            driver: 'car',
            activity: 'flame'
        };
        const achievementCategoryCounts = achievementCategories.reduce((counts, category) => {
            counts[category] = achievements.filter(item => item.category === category).length;
            return counts;
        }, {});
        const achievementXpTotal = achievements.reduce((total, achievement) => {
            if (!achievement.completed) return total;
            return total + Math.max(0, Number(achievement.rewardXp) || 0);
        }, 0);
        const achievementFiltersHtml = [
            `<button type="button" class="pn-achievement-filter is-active" data-category="all" aria-pressed="true" onclick="filterProfileAchievements('all', this)"><span class="pn-achievement-filter-icon">${window.pnIcon('award', {size:17})}</span>Все (${achievements.length})</button>`,
            ...achievementCategories.map(category => {
                const safeCategory = escapeHtml(category);
                const label = escapeHtml(achievementCategoryLabels[category] || category);
                const icon = achievementCategoryIcons[category] || 'award';
                return `<button type="button" class="pn-achievement-filter" data-category="${safeCategory}" aria-pressed="false"><span class="pn-achievement-filter-icon">${window.pnIcon(icon, {size:17})}</span>${label} (${achievementCategoryCounts[category]})</button>`;
            })
        ].join('');
        const achievementCardsHtml = achievements.map(achievement => {
            const current = Math.max(0, Number(achievement.current) || 0);
            const target = Math.max(1, Number(achievement.target) || 1);
            const percent = Math.min(100, Math.max(0,
                Number.isFinite(Number(achievement.progressPercent))
                    ? Number(achievement.progressPercent)
                    : Math.floor((current / target) * 100)
            ));
            const completed = Boolean(achievement.completed);
            const rarity = achievementRarityLabels[achievement.rarity];
            const rewardXp = Math.max(0, Number(achievement.rewardXp) || 0);
            const icon = achievementCategoryIcons[achievement.category] || 'award';
            return `
                <article class="pn-achievement-card ${completed ? 'is-completed' : ''}" data-category="${escapeHtml(achievement.category || '')}">
                    <span class="pn-achievement-icon">${window.pnIcon(icon, {size:25})}</span>
                    <div class="pn-achievement-content">
                        <div class="pn-achievement-title-row">
                            <strong class="pn-achievement-title">${escapeHtml(achievement.title || 'Достижение')}</strong>
                            <span class="pn-achievement-status ${completed ? 'is-completed' : 'is-progress'}">${completed ? window.pnIcon('checkCircle', {size:15}) + ' Получено' : window.pnIcon('clock', {size:15}) + ' В процессе'}</span>
                        </div>
                        ${rarity ? `<span class="pn-achievement-rarity ${escapeHtml(achievement.rarity)}">${rarity}</span>` : ''}
                        <div class="pn-achievement-description">${escapeHtml(achievement.description || '')}</div>
                        <div class="pn-achievement-progress">
                            <span class="pn-achievement-track"><span style="width:${percent}%"></span></span>
                            <strong>${current} / ${target}</strong>
                            ${rewardXp ? `<span class="pn-achievement-xp">+${rewardXp} XP</span>` : ''}
                        </div>
                    </div>
                </article>
            `;
        }).join('');
        const section = `
            <section class="pn-achievements" aria-label="Достижения">
                <div class="pn-achievements-summary">
                    <div class="pn-achievements-summary-item">
                        <span class="pn-achievements-summary-icon">${window.pnIcon('trophy', {size:25})}</span>
                        <div><strong>${achievements.length}</strong><span>Всего достижений</span></div>
                    </div>
                    <div class="pn-achievements-summary-item">
                        <span class="pn-achievements-summary-icon">${window.pnIcon('star', {size:25})}</span>
                        <div><strong>${achievementXpTotal} XP</strong><span>Получено за достижения</span></div>
                    </div>
                </div>
                <div class="pn-achievements-section-label">Категории</div>
                <div class="pn-achievements-filters" aria-label="Фильтр достижений">
                    ${achievementFiltersHtml}
                </div>
                <div class="pn-achievements-section-label">Достижения</div>
                <div class="pn-achievements-list">
                    ${achievementCardsHtml || '<p class="pn-achievements-empty">Достижения пока недоступны.</p>'}
                </div>
            </section>
        `;
        const dailyTask = profileData.dailyTask && typeof profileData.dailyTask === 'object'
            ? profileData.dailyTask
            : null;
        const dailyTaskTarget = Math.max(1, Number(dailyTask?.target) || 1);
        const dailyTaskCurrent = Math.min(
            dailyTaskTarget,
            Math.max(0, Number(dailyTask?.current) || 0)
        );
        const dailyTaskPercent = Math.round((dailyTaskCurrent / dailyTaskTarget) * 100);
        const dailyTaskHtml = dailyTask ? `
            <section class="pn-daily-task ${dailyTask.completed ? 'is-completed' : ''}" aria-labelledby="pnDailyTaskTitle">
                <div class="pn-daily-task-heading">
                    <span class="pn-daily-task-icon">${window.pnIcon(dailyTask.completed ? 'check-circle' : 'target', {size:20})}</span>
                    <div>
                        <strong id="pnDailyTaskTitle">Задание дня</strong>
                        <span>${dailyTask.completed ? 'Сегодня выполнено' : 'Небольшой шаг для ParkNear'}</span>
                    </div>
                    <span class="pn-daily-task-reward">+${Math.max(0, Number(dailyTask.rewardXp) || 0)} XP</span>
                </div>
                <div class="pn-daily-task-title">${escapeHtml(dailyTask.title || 'Задание')}</div>
                <p>${escapeHtml(dailyTask.description || '')}</p>
                <div class="pn-daily-task-progress">
                    <span>${dailyTaskCurrent} / ${dailyTaskTarget}</span>
                    <span>${dailyTask.completed ? 'Выполнено' : dailyTaskPercent + '%'}</span>
                </div>
                <div class="pn-daily-task-track"><span style="width:${dailyTaskPercent}%"></span></div>
            </section>
        ` : '';
        const car = profileData.car || {};
        const prefs = profileData.cityPreferences || userCityPrefs || {};

        userCityPrefs = prefs;
        currentUser.car = car;
        currentUser.nickname = profileData.nickname || currentUser.nickname || '';
        currentUser.parkingSettings = profileData.parkingSettings || {};

        const created = Number(stats.parkingsCreated || 0);
        const updated = Number(stats.parkingsUpdated || 0);
        const confirmations = Number(stats.confirmations || 0);
        const views = Number(stats.views || 0);
        const favoritesCount = favorites.length;
        const activeDates = Array.isArray(stats.activeDates) ? stats.activeDates : [];
        const parkingSessionsCompleted = Number(stats.parkingSessionsCompleted || 0);
// ===== АКТИВНОСТЬ ПО ДНЯМ =====
// Преобразуем дату в формат YYYY-MM-DD
const getActivityDateKey = (date) => {
    if (typeof date === 'string') {
        return date.slice(0, 10);
    }
    const d = new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};
// Список дат активности пользователя
const activeDateSet = new Set(
    activeDates
        .map(getActivityDateKey)
        .filter(Boolean)
);
// Сегодняшняя дата по локальному времени устройства
const today = new Date();
today.setUTCHours(0, 0, 0, 0);
const getLocalDateKey = (date) => {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');

    return `${year}-${month}-${day}`;
};
const todayKey = getLocalDateKey(today);
// Находим понедельник текущей недели
const weekStart = new Date(today);
const dayOfWeek = (today.getUTCDay() + 6) % 7;

weekStart.setUTCDate(
    today.getUTCDate() - dayOfWeek
);
// Формируем дни недели
const weekDayNames = [
    'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'
];
const activityWeekHtml = weekDayNames.map((dayName, index) => {
    const date = new Date(weekStart);
    date.setUTCDate(
    weekStart.getUTCDate() + index
);
    const dateKey = getLocalDateKey(date);
    const isActive = activeDateSet.has(dateKey);
    const isToday = dateKey === todayKey;
    return `
        <div class="pn-profile-activity-day
            ${isActive ? 'is-active' : ''}
            ${isToday ? 'is-today' : ''}"
            aria-label="${dayName}: ${isActive ? 'активность была' : 'активности не было'}">

            <span class="pn-profile-activity-day-name">
                ${dayName}
            </span>

            <span class="pn-profile-activity-mark">
                ${isActive ? '✓' : '○'}
            </span>
        </div>
    `;
}).join('');
// Рассчитываем текущую серию дней подряд.
// Если сегодня ещё не было активности,
// учитываем серию до вчерашнего дня.
let streak = 0;
const streakDate = new Date(today);
if (!activeDateSet.has(todayKey)) {
    streakDate.setUTCDate(streakDate.getUTCDate() - 1);
}
while (activeDateSet.has(getLocalDateKey(streakDate))) {
    streak++;
    streakDate.setUTCDate(streakDate.getUTCDate() - 1);
}
const streakLabel = streak === 0
    ? 'Начни сегодня'
    : `${streak} ${streak === 1 ? 'день' : streak < 5 ? 'дня' : 'дней'} подряд`;
           const bonusXp = Math.max(0, Number(stats.bonusXp) || 0);
           const score =
    created * 25 +
    updated * 5 +
    confirmations * 5 +
    Math.floor(views / 5) +
    favoritesCount * 5 +
    activeDates.length * 5 +
    parkingSessionsCompleted * 5 +
    bonusXp;
       const levels = [
         {xp:0,name:'Пешеход',icon:'walking'},
         {xp:1000,name:'Водитель-любитель',icon:'car'},
         {xp:3000,name:'Начинающий парковщик',icon:'parking'},
         {xp:5000,name:'Городской водитель',icon:'map'},
         {xp:10000,name:'Наблюдатель',icon:'compass'},
         {xp:20000,name:'Помощник района',icon:'people'},
         {xp:40000,name:'Картограф',icon:'map'},
         {xp:70000,name:'Инспектор',icon:'shield'},
         {xp:110000,name:'Ветеран дорог',icon:'trophy'},
         {xp:150000,name:'Страж парковки',icon:'shield'},
         {xp:250000,name:'Архитектор города',icon:'briefcase'},
         {xp:500000,name:'Легенда ParkNear',icon:'star'}
];
        let currentLevel = levels[0];
        let nextLevel = levels[1];
        for (let i = levels.length - 1; i >= 0; i--) {
            if (score >= levels[i].xp) {
                currentLevel = levels[i];
                nextLevel = levels[i + 1] || levels[i];
                break;
            }
        }
        const progress = nextLevel.xp > currentLevel.xp
            ? Math.min(100, Math.round(((score - currentLevel.xp) / (nextLevel.xp - currentLevel.xp)) * 100))
            : 100;
        const firstName = escapeHtml(currentUser.firstName || currentUser.first_name || 'Пользователь');
        const username = escapeHtml(currentUser.nickname || currentUser.username || '');
        const city = escapeHtml(prefs.city || currentCity || 'Город не выбран');
        const region = escapeHtml(prefs.region || '');
        const carName = car.brand ? `${escapeHtml(car.brand)} ${escapeHtml(car.model || '')}`.trim() : 'Автомобиль не добавлен';
       const avatar = currentUser.photoUrl
       ? `<img src="${escapeHtml(currentUser.photoUrl)}" alt="Аватар" onerror="this.style.display='none'; this.parentElement.innerHTML=window.pnIcon('user', {size:28});">`
       : window.pnIcon('user', {size:28});
        content.innerHTML = `
            <div class="pn-profile">
                <section class="pn-profile-hero">
                    <div class="pn-profile-avatar">${avatar}</div>
                    <div class="pn-profile-main">
                        <div class="pn-profile-name">${firstName}</div>
                        ${username ? `<div class="pn-profile-username">@${username}</div>` : ''}
                        <div class="pn-profile-level">
                            <span>${window.pnIcon(currentLevel.icon, {size:24})}</span>
                            <span>${currentLevel.name}</span>
                        </div>
                    </div>
                    ${isGuest ? '<span class="pn-profile-guest">Гость</span>' : ''}
                </section>
                <section class="pn-profile-city" onclick="openCityPicker()">
                    <div class="pn-profile-city-icon">
                     ${window.pnIcon('mapPin', {size:18})}
                     </div>
                    <div class="pn-profile-city-info">
                        <div class="pn-profile-label">Мой город</div>
                        <div class="pn-profile-city-name">${city}</div>
                        ${region ? `<div class="pn-profile-city-region">${region}</div>` : ''}
                    </div>
                    <div class="pn-profile-arrow">›</div>
                </section>
                <!-- МОЙ ПРОГРЕСС -->
<section class="pn-profile-menu pn-profile-progress-menu">
    <button
        type="button"
        class="pn-profile-row"
        onclick="openProfileProgress()"
    >
        <span class="pn-profile-row-icon">
            ${window.pnIcon('trophy', {size:20})}
        </span>
        <span class="pn-profile-row-content">
            <strong>Мой прогресс</strong>
            <small>${score} XP · ${currentLevel.name}</small>
        </span>
        <span class="pn-profile-row-arrow">›</span>
    </button>
</section>
<!-- РАСКРЫВАЮЩАЯСЯ ПЛАШКА ПРОГРЕССА -->
<div
    id="profileSectionProgressContent"
    class="pn-profile-expand pn-profile-progress-details"
>
    <div class="pn-profile-progress-screen-header">
        <button type="button" class="pn-profile-progress-back" onclick="closeProfileProgress()" aria-label="Назад">
            <span aria-hidden="true">‹</span> Назад
        </button>
        <strong>Мой прогресс</strong>
    </div>
    <div class="pn-profile-progress-top">
        <div>
            <div class="pn-profile-label">
                ${window.pnIcon(currentLevel.icon, {size:16})}
                Текущий уровень
            </div>
            <div class="pn-profile-xp">
                ${score} XP
            </div>
            <strong>${currentLevel.name}</strong>
        </div>
        <div class="pn-profile-next">
            ${
                nextLevel === currentLevel
                    ? 'Максимальный уровень'
                    : `${progress}% до ${nextLevel.name}`
            }
        </div>
    </div>
    <div class="pn-progress-track">
        <div
            class="pn-progress-fill"
            style="width:${progress}%"
        ></div>
    </div>
    <div class="pn-profile-progress-caption">
        ${
            nextLevel === currentLevel
                ? 'Вы достигли максимального уровня!'
                : `Следующий уровень: ${nextLevel.xp} XP`
        }
    </div>
<!-- АКТИВНОСТЬ ПО ДНЯМ -->
<div class="pn-profile-activity">
    <div class="pn-profile-activity-header">
        <div class="pn-profile-activity-title">
            ${window.pnIcon('calendar-days', {size:20})}
            <strong>Активность по дням</strong>
        </div>
        <div class="pn-profile-streak">
            <span>🔥</span>
            <span>${streakLabel}</span>
        </div>
    </div>
    <div class="pn-profile-activity-week">
        ${activityWeekHtml}
    </div>
</div>
    <div class="pn-profile-stats pn-profile-progress-stats">
        <div>
            <strong>${created}</strong>
            <span>Парковок создано</span>
        </div>
        <div>
            <strong>${updated}</strong>
            <span>Парковок обновлено</span>
        </div>
        <div>
            <strong>${confirmations}</strong>
            <span>Подтверждений</span>
        </div>
        <div>
            <strong>${favoritesCount}</strong>
            <span>Избранное</span>
        </div>
        <div>
            <strong>${parkingSessionsCompleted}</strong>
            <span>Завершённых парковок</span>
        </div>
        <div>
            <strong>${views}</strong>
            <span>Просмотров</span>
        </div>
    </div>
    ${dailyTaskHtml}
    <button type="button" class="pn-achievements-open" onclick="openProfileAchievements()">
        <span>${window.pnIcon('award', {size:20})}</span>
        <strong>Посмотреть все достижения</strong>
        <span class="pn-profile-row-arrow">›</span>
    </button>

</div>
<div id="profileAchievementsScreen" class="pn-profile-achievements-screen">
    <div class="pn-profile-progress-screen-header">
        <button type="button" class="pn-profile-progress-back" onclick="closeProfileAchievements()" aria-label="Назад">
            <span aria-hidden="true">‹</span> Назад
        </button>
        <strong>Все достижения</strong>
    </div>
    ${section}
</div>
                <div class="pn-profile-section-title">Мой ParkNear</div>
                <section class="pn-profile-menu">
                    <button class="pn-profile-row" onclick="toggleProfileSection('car')">
                       <span class="pn-profile-row-icon">
                       ${window.pnIcon('car', {size:20})}
                         </span>
                        <span class="pn-profile-row-content">
                            <strong>Мой автомобиль</strong>
                            <small>${car.brand ? carName : 'Добавьте автомобиль для быстрой отметки парковки'}</small>
                        </span>
                        <span class="pn-profile-row-arrow">›</span>
                    </button>
                    <button class="pn-profile-row" onclick="openMyAddresses()">
                     <span class="pn-profile-row-icon">
                     ${window.pnIcon('mapPin', {size:20})}
                    </span>
    <span class="pn-profile-row-content">
        <strong>Мои адреса</strong>
        <small>Сохранённые места и парковки поблизости</small>
    </span>
    <span class="pn-profile-row-arrow">›</span>
</button>
                    <button class="pn-profile-row" onclick="toggleProfileSection('parkingSessions')">
                        <span class="pn-profile-row-icon">
                            ${window.pnIcon('car', {size:20})}
                        </span>
                        <span class="pn-profile-row-content">
                            <strong>История парковок</strong>
                            <small>Ваши завершённые стоянки</small>
                        </span>
                        <span class="pn-profile-row-arrow">›</span>
                    </button>
                    <button class="pn-profile-row" onclick="toggleProfileSection('favorites')">
                        <span class="pn-profile-row-icon">
                         ${window.pnIcon('heart', {size:20})}
                          </span>
                        <span class="pn-profile-row-content">
                            <strong>Избранные парковки</strong>
                            <small>${favoritesCount} ${favoritesCount === 1 ? 'парковка' : 'парковок'}</small>
                        </span>
                        <span class="pn-profile-row-arrow">›</span>
                    </button>
                    
                <button
                       type="button"
                          class="pn-profile-row"
                            onclick="openParkNearTutorials()"
                           >
                       <span class="pn-profile-row-icon">
                       ${window.pnIcon('book', {size:20})}
                       </span>
    <span class="pn-profile-row-content">
        <strong>Обучение ParkNear</strong>
        <small>Как пользоваться приложением</small>
    </span>
    <span class="pn-profile-row-arrow">›</span>
</button>
                </section>
                <div id="profileSectionCarContent" class="pn-profile-expand">
                    ${car.brand ? `
                        <div class="pn-car-card">
                            <div>
                                <strong>${carName}</strong>
                                <small>${escapeHtml(car.plate || 'Номер не указан')}</small>
                            </div>
                            <div class="pn-car-actions">
                                <button onclick="editCarDataFromSettings()">Изменить</button>
                                <button class="danger" onclick="removeCar()">Удалить</button>
                            </div>
                        </div>
                    ` : `
                        <div class="pn-empty-card">
                            <span>
                            ${window.pnIcon('car', {size:18})}
                             </span>
                            <div>
                                <strong>Автомобиль не добавлен</strong>
                                <small>Добавьте его, чтобы использовать данные при парковке.</small>
                            </div>
                            <button onclick="editCarDataFromSettings()">Добавить</button>
                        </div>
                    `}
                </div>
                <div id="profileSectionParkingSessionsContent" class="pn-profile-expand">
                    <div id="parkingSessionsHistoryContainer" class="pn-profile-loading">
                        Откройте раздел, чтобы загрузить историю парковок
                    </div>
                </div>
                <div id="profileSectionFavoritesContent" class="pn-profile-expand">
                    <div id="favoritesListContainer" class="pn-profile-loading">Загрузка...</div>
                </div>
                <div class="pn-profile-section-title">Настройки</div>
                <section class="pn-profile-menu">
                    <button class="pn-profile-row" onclick="toggleProfileSection('settings')">
                        <span class="pn-profile-row-icon">
                        ${window.pnIcon('settings', {size:20})}
                          </span>
                        <span class="pn-profile-row-content">
                            <strong>Настройки приложения</strong>
                            <small>Тема, уведомления и другие параметры</small>
                        </span>
                        <span class="pn-profile-row-arrow">›</span>
                    </button>
                </section>
                <div id="profileSectionSettingsContent" class="pn-profile-expand">
                    <div id="settingsContentInline" class="pn-profile-settings"></div>
                </div>
                
${canModerate ? `
    <div class="pn-profile-section-title">Инструменты модератора</div>
    <section class="pn-profile-menu">
        <button
            type="button"
            class="pn-profile-row"
            onclick="toggleProfileSection('moderation')"
        >
            <span class="pn-profile-row-icon">
              ${window.pnIcon('shield', {size:20})}
             </span>
            <span class="pn-profile-row-content">
                <strong>Модерация парковок</strong>
                <small>Новые парковки и предложения изменений</small>
            </span>
            <span id="moderationQueueCount" class="pn-moderation-count" hidden></span>
            <span class="pn-profile-row-arrow">›</span>
        </button>
    </section>

    <div id="profileSectionModerationContent" class="pn-profile-expand">
        <div class="pn-moderation-tabs" role="tablist" aria-label="Тип заявок">
            <button type="button" class="pn-moderation-tab is-active" data-moderation-tab="create" role="tab" aria-selected="true">
                Новые <span id="moderationCreateQueueCount">0</span>
            </button>
            <button type="button" class="pn-moderation-tab" data-moderation-tab="update" role="tab" aria-selected="false">
                Изменения <span id="moderationUpdateQueueCount">0</span>
            </button>
        </div>
        <div id="moderationCreateListContainer" class="pn-profile-loading" data-moderation-list="create">
            Нажмите, чтобы загрузить новые заявки
        </div>
        <div id="moderationUpdateListContainer" class="pn-profile-loading" data-moderation-list="update" hidden>
            Предложений изменений пока нет
        </div>
    </div>
` : ''}

${canViewAnalytics ? `
    <div class="pn-profile-section-title">Аналитика</div>
    <section class="pn-profile-menu">
        <button
            type="button"
            class="pn-profile-row"
            onclick="toggleProfileSection('analytics'); loadModeratorAnalytics()"
        >
            <span class="pn-profile-row-icon">
                ${window.pnIcon('users', {size:20})}
            </span>
            <span class="pn-profile-row-content">
                <strong>Аналитика ParkNear</strong>
                <small>Активность, возвраты и использование приложения</small>
            </span>
            <span class="pn-profile-row-arrow">›</span>
        </button>
    </section>
    <div id="profileSectionAnalyticsContent" class="pn-profile-expand">
        <div id="moderatorAnalyticsContainer" class="pn-analytics-loading">
            Нажмите, чтобы загрузить аналитику
        </div>
    </div>
` : ''}
${isGuest ? `
    <div class="pn-profile-guest-info">
        Вы используете ParkNear как гость
    </div>
    <div class="pn-profile-auth-actions">
                    <button
                type="button"
                onclick="startYandexLogin()"
                style="
                    width:100%;
                    padding:14px;
                    border:0;
                    border-radius:12px;
                    background:#FCE000;
                    color:#111;
                    font-weight:600;
                    cursor:pointer;
                "
            >
                Я  Войти через Яндекс
            </button>
        <button
            type="button"
            class="logout-button"
            onclick="logoutUser()"
        >
            Выйти из аккаунта
        </button>
    </div>
` : `
    <button
    type="button"
    class="pn-logout-btn"
    onclick="logoutUser()"
>
    Выйти из аккаунта
</button>
`}
<div class="pn-profile-version">ParkNear · профиль</div>
</div>
`;
document.querySelectorAll('#profileAchievementsScreen .pn-achievement-filter').forEach(button => {
    button.addEventListener('click', () => {
        filterProfileAchievements(button.dataset.category || 'all', button);
    });
});
renderSettingsInline();
window._parkingSessionsHistoryLoaded = false;
window._parkingSessionsHistoryLoading = false;
window._parkingSessionsHistoryCursor = null;
window._parkingSessionsHistoryItems = [];
window._favoritesLoaded = false;
   }).catch(error => {
    console.error('Ошибка загрузки профиля:', error);
        content.innerHTML = `
            <div class="pn-profile-error">
                <div>⚠️</div>
                <strong>Не удалось загрузить профиль</strong>
                <button onclick="renderProfile(document.getElementById('panelContent'))">Повторить</button>
            </div>
        `;
    });
}
// Отдельные экраны прогресса и полного списка достижений.
function openProfileProgress() {
    const profile = document.querySelector('#panelContent .pn-profile');
    const details = document.getElementById('profileSectionProgressContent');
    if (!profile || !details) return;
    window._pnProfileProgressScrollTop = document.getElementById('panelContent')?.scrollTop || 0;
    profile.classList.add('is-progress-open');
    profile.classList.remove('is-achievements-open');
    details.classList.add('open');
    const panelContent = document.getElementById('panelContent');
    if (panelContent) panelContent.scrollTop = 0;
    const panelTitle = document.getElementById('panelTitle');
    if (panelTitle) panelTitle.textContent = 'Мой прогресс';
    if (!history.state?.pnProfileProgress) {
        history.pushState({ ...(history.state || {}), pnProfileProgress: true, pnProfileAchievements: false }, '', '#profile-progress');
    }
}

function openProfileAchievements() {
    const profile = document.querySelector('#panelContent .pn-profile');
    if (!profile?.classList.contains('is-progress-open')) return;
    profile.classList.add('is-achievements-open');
    const panelContent = document.getElementById('panelContent');
    if (panelContent) panelContent.scrollTop = 0;
    const panelTitle = document.getElementById('panelTitle');
    if (panelTitle) panelTitle.textContent = 'Все достижения';
    if (!history.state?.pnProfileAchievements) {
        history.pushState({ ...(history.state || {}), pnProfileProgress: true, pnProfileAchievements: true }, '', '#profile-achievements');
    }
}

function closeProfileAchievements() {
    if (history.state?.pnProfileAchievements) history.back();
}

function closeProfileProgress(fromHistory = false) {
    const profile = document.querySelector('#panelContent .pn-profile');
    if (!profile?.classList.contains('is-progress-open')) return;
    if (!fromHistory && (history.state?.pnProfileProgress || history.state?.pnProfileAchievements)) {
        history.back();
        return;
    }
    profile.classList.remove('is-progress-open', 'is-achievements-open');
    // The progress panel also uses the generic "open" class for its expanded state.
    // Clear it when leaving the dedicated screen, otherwise the content remains
    // visible inline in the regular profile after the history transition.
    const progressDetails = document.getElementById('profileSectionProgressContent');
    progressDetails?.classList.remove('open');
    const panelTitle = document.getElementById('panelTitle');
    if (panelTitle) panelTitle.textContent = 'Профиль';
    const panelContent = document.getElementById('panelContent');
    if (panelContent) panelContent.scrollTop = window._pnProfileProgressScrollTop || 0;
}

function applyProfileScreenFromHistory() {
    const profile = document.querySelector('#panelContent .pn-profile');
    if (!profile) return;
    if (history.state?.pnProfileAchievements) {
        profile.classList.add('is-progress-open', 'is-achievements-open');
        const title = document.getElementById('panelTitle');
        if (title) title.textContent = 'Все достижения';
        return;
    }
    if (history.state?.pnProfileProgress) {
        profile.classList.add('is-progress-open');
        profile.classList.remove('is-achievements-open');
        const title = document.getElementById('panelTitle');
        if (title) title.textContent = 'Мой прогресс';
        return;
    }
    closeProfileProgress(true);
}

if (!window.__pnProfileProgressPopstateBound) {
    window.addEventListener('popstate', applyProfileScreenFromHistory);
    window.__pnProfileProgressPopstateBound = true;
}

// ---- Переключение секций профиля ----
function toggleProfileSection(section) {
    const content = document.getElementById(
        `profileSection${section.charAt(0).toUpperCase() + section.slice(1)}Content`
    );
    if (!content) return;
    const isOpen = content.classList.contains('open');
    content.classList.toggle('open', !isOpen);
    // Архив завершённых парковочных сессий.
    if (
        section === 'parkingSessions' &&
        !isOpen &&
        !window._parkingSessionsHistoryLoaded
    ) {
        loadParkingSessionsHistory(false);
    }
    // Избранное
    if (section === 'favorites' && !isOpen) {
        loadFavoritesInline(true);
    }
    // Модерация парковок
    if (section === 'moderation' && !isOpen) {
        loadModerationQueue();
    }
}
// Загрузка архива завершённых парковочных сессий с серверной пагинацией.
async function loadParkingSessionsHistory(loadMore = false) {
    const container = document.getElementById('parkingSessionsHistoryContainer');
    if (!container || window._parkingSessionsHistoryLoading) return;
    if (!currentUser?.id) {
        container.innerHTML = '<div class="pn-profile-loading">Войдите в аккаунт, чтобы посмотреть историю парковок</div>';
        return;
    }

    if (!loadMore) {
        window._parkingSessionsHistoryCursor = null;
        window._parkingSessionsHistoryItems = [];
        container.innerHTML = '<div class="pn-profile-loading">Загрузка истории парковок...</div>';
    }

    window._parkingSessionsHistoryLoading = true;
    try {
        const token = localStorage.getItem('parkNearSessionToken');
        if (!token) throw new Error('Не найдена сессия пользователя');

        const params = new URLSearchParams({ limit: '20' });
        if (loadMore && window._parkingSessionsHistoryCursor) {
            params.set('cursor', window._parkingSessionsHistoryCursor);
        }
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/parking-sessions/history?${params.toString()}`,
            {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${token}` },
                cache: 'no-store'
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось загрузить историю парковок');
        }

        const incoming = Array.isArray(result.sessions) ? result.sessions : [];
        const existing = loadMore
            ? window._parkingSessionsHistoryItems
            : [];
        window._parkingSessionsHistoryItems = [...existing, ...incoming];
        window._parkingSessionsHistoryCursor = result.nextCursor || null;
        window._parkingSessionsHistoryLoaded = true;

        const itemsHtml = window._parkingSessionsHistoryItems
            .map(renderParkingSessionHistoryEntry)
            .join('');
        const emptyHtml = incoming.length === 0 && existing.length === 0
            ? '<div class="pn-profile-loading">Завершённых парковок пока нет</div>'
            : '';
        const moreHtml = result.hasMore && result.nextCursor
            ? '<button type="button" id="loadMoreParkingSessionsBtn" class="pn-session-history-more">Загрузить ещё</button>'
            : '';

        container.innerHTML = emptyHtml || `<div class="pn-session-history-list">${itemsHtml}</div>${moreHtml}`;
        const moreButton = document.getElementById('loadMoreParkingSessionsBtn');
        if (moreButton) {
            moreButton.addEventListener('click', () => {
                loadParkingSessionsHistory(true);
            }, { once: true });
        }
    } catch (error) {
        console.error('Ошибка загрузки истории парковок:', error);
        window._parkingSessionsHistoryLoaded = false;
        const existing = window._parkingSessionsHistoryItems || [];
        const existingHtml = existing
            .map(renderParkingSessionHistoryEntry)
            .join('');
        container.innerHTML = `
            ${existing.length ? `<div class="pn-session-history-list">${existingHtml}</div>` : ''}
            <div class="pn-profile-loading pn-session-history-error">
                Не удалось загрузить историю парковок.
                <button type="button" id="retryParkingSessionsHistoryBtn">Повторить</button>
            </div>
        `;
        document.getElementById('retryParkingSessionsHistoryBtn')
            ?.addEventListener('click', () => {
                loadParkingSessionsHistory(loadMore);
            }, { once: true });
    } finally {
        window._parkingSessionsHistoryLoading = false;
    }
}

function renderParkingSessionHistoryEntry(session) {
    const timestamp = Number(session.endedAt || session.startedAt);
    const date = new Date(timestamp);
    const dateText = Number.isFinite(date.getTime())
        ? date.toLocaleString('ru-RU', {
            day: '2-digit',
            month: 'long',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
        })
        : 'Дата неизвестна';

    const durationSeconds = session.durationSeconds === null ||
        session.durationSeconds === undefined
        ? NaN
        : Number(session.durationSeconds);
    let durationText = 'Длительность не определена';
    if (Number.isFinite(durationSeconds) && durationSeconds >= 0) {
        const totalMinutes = Math.floor(durationSeconds / 60);
        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        durationText = hours > 0
            ? `${hours} ч ${minutes} мин`
            : totalMinutes > 0
                ? `${totalMinutes} мин`
                : 'Меньше минуты';
    }

    const car = session.car || {};
    const carName = [car.brand, car.model]
        .filter(Boolean)
        .map(escapeHtml)
        .join(' ') || 'Автомобиль не указан';
    const address = session.parkingAddress
        ? `<div class="pn-session-history-address">${escapeHtml(session.parkingAddress)}</div>`
        : '';

    return `
        <article class="pn-session-history-item">
            <div class="pn-session-history-heading">
                <div class="pn-session-history-name">${escapeHtml(session.parkingName || 'Парковка')}</div>
                <span class="pn-session-history-status">Завершена</span>
            </div>
            ${address}
            <div class="pn-session-history-meta">
                <span>${dateText}</span>
                <span>${durationText}</span>
            </div>
            <div class="pn-session-history-car">
                ${window.pnIcon('car', {size:16})}
                <span>${carName}</span>
            </div>
        </article>
    `;
}

// ============================================
// МОДЕРАЦИЯ ПАРКОВОК В ПРОФИЛЕ
// ============================================
// Защита очереди от устаревших ответов при параллельных обновлениях.
let moderationQueueLoadSequence = 0;
const moderationRequestsInFlight = new Set();

function switchModerationTab(action) {
    const selected = action === 'update' ? 'update' : 'create';
    document.querySelectorAll('[data-moderation-tab]').forEach(button => {
        const active = button.dataset.moderationTab === selected;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const createContainer = document.getElementById('moderationCreateListContainer');
    const updateContainer = document.getElementById('moderationUpdateListContainer');
    if (createContainer) createContainer.hidden = selected !== 'create';
    if (updateContainer) updateContainer.hidden = selected !== 'update';
}

function renderModerationQueueCard(item) {
    const isUpdate = item.action === 'update';
    const isDelete = item.action === 'delete';
    const proposed = item.proposedData || {};
    const original = item.originalData || {};
    const current = item.currentData || {};
    const before = { ...current, ...original };
    const after = { ...before, ...proposed };
    const address = [
        after.city,
        after.street,
        after.houseNumber
    ].filter(Boolean).join(', ');
    const safeId = escapeHtml(item.id);
    const safeName = escapeHtml(
        after.name || (isDelete ? 'Удаление парковки' : isUpdate ? 'Изменение парковки' : 'Новая парковка')
    );
    const safeAddress = escapeHtml(address || after.address || 'Адрес не указан');
    const safeAuthor = escapeHtml(
        item.author?.firstName || item.author?.username || 'Пользователь'
    );
    const fieldLabels = {
        name: 'Название',
        city: 'Город',
        region: 'Регион',
        street: 'Улица',
        houseNumber: 'Дом',
        totalSpots: 'Количество мест',
        description: 'Описание',
        lat: 'Широта',
        lng: 'Долгота',
        coordinates: 'Контур парковки',
        layoutType: 'Тип размещения'
    };
    const formatValue = value => {
        if (value == null || value === '') return 'Не указано';
        if (Array.isArray(value)) return `Контур: ${value.length} точек`;
        if (typeof value === 'object') return JSON.stringify(value);
        return String(value);
    };
    const changes = isDelete
        ? `<div class="pn-moderation-change"><span>Причина удаления</span><div><strong>${escapeHtml(String(proposed.reason || 'Причина не указана'))}</strong></div></div>`
        : isUpdate
        ? Object.keys(proposed).map(key => `
            <div class="pn-moderation-change">
                <span>${escapeHtml(fieldLabels[key] || key)}</span>
                <div>
                    <del>${escapeHtml(formatValue(before[key]))}</del>
                    <strong>${escapeHtml(formatValue(proposed[key]))}</strong>
                </div>
            </div>
        `).join('')
        : '';

    return `
        <article class="pn-moderation-card" data-moderation-card="${safeId}" data-moderation-type="${isDelete ? 'delete' : isUpdate ? 'update' : 'create'}">
            <div class="pn-moderation-card-main">
                <div class="pn-moderation-card-header">
                    <div class="pn-moderation-card-title">${safeName}</div>
                    <span class="pn-moderation-card-status">${isDelete ? 'Предложение удаления' : isUpdate ? 'Предложение изменений' : 'Новая заявка'}</span>
                </div>
                <div class="pn-moderation-card-address">
                    <span class="pn-moderation-card-icon">⌖</span>
                    <span class="pn-moderation-card-value">${safeAddress}</span>
                </div>
                <div class="pn-moderation-card-meta">
                    <span><b>P</b> ${Number(after.totalSpots) || 0} мест</span>
                    <span><b>●</b> ${safeAuthor}</span>
                </div>
                ${isUpdate || isDelete ? `<div class="pn-moderation-changes">${changes}</div>` : ''}
            </div>
            <div class="pn-moderation-card-actions">
                <button type="button" class="pn-moderation-action"
                    data-moderation-id="${safeId}" data-moderation-action="view">Посмотреть</button>
                ${isUpdate ? '' : `<button type="button" class="pn-moderation-action"
                    data-moderation-id="${safeId}" data-moderation-action="edit">Исправить</button>`}
                <button type="button" class="pn-moderation-action pn-moderation-action-approve"
                    data-moderation-id="${safeId}" data-moderation-action="approve">Одобрить</button>
                <button type="button" class="pn-moderation-action pn-moderation-action-reject"
                    data-moderation-id="${safeId}" data-moderation-action="reject">Отклонить</button>
            </div>
        </article>
    `;
}

async function loadModerationQueue(options = {}) {
    const createContainer = document.getElementById('moderationCreateListContainer');
    const updateContainer = document.getElementById('moderationUpdateListContainer');
    if (!createContainer || !updateContainer) return;

    const requestSequence = ++moderationQueueLoadSequence;
    const silent = options.silent === true;
    const token = localStorage.getItem('parkNearSessionToken');

    if (!token || window.isOfflineSession) {
        createContainer.textContent = 'Для модерации необходимо войти в аккаунт онлайн.';
        updateContainer.textContent = 'Для модерации необходимо войти в аккаунт онлайн.';
        return;
    }

    const hasCards = createContainer.querySelector('.pn-moderation-card') ||
        updateContainer.querySelector('.pn-moderation-card');
    if (!silent && !hasCards) {
        createContainer.textContent = 'Загрузка новых заявок...';
        updateContainer.textContent = 'Загрузка предложений изменений...';
    }

    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/moderation/queue?limit=100`,
            {
                method: 'GET',
                headers: { 'Authorization': `Bearer ${token}` },
                cache: 'no-store'
            }
        );
        const result = await response.json();
        if (requestSequence !== moderationQueueLoadSequence) return;

        if (response.status === 403) {
            createContainer.textContent = 'У вашего аккаунта нет прав модератора.';
            updateContainer.textContent = 'У вашего аккаунта нет прав модератора.';
            return;
        }
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось загрузить заявки');
        }

        const items = Array.isArray(result.items) ? result.items : [];
        const createItems = items.filter(item => item.action === 'create');
        const updateItems = items.filter(item => item.action === 'update' || item.action === 'delete');

        const countBadge = document.getElementById('moderationQueueCount');
        const createCount = document.getElementById('moderationCreateQueueCount');
        const updateCount = document.getElementById('moderationUpdateQueueCount');
        if (countBadge) {
            countBadge.textContent = items.length > 99 ? '99+' : String(items.length);
            countBadge.hidden = items.length === 0;
        }
        if (createCount) createCount.textContent = String(createItems.length);
        if (updateCount) updateCount.textContent = String(updateItems.length);

        createContainer.innerHTML = createItems.length
            ? createItems.map(renderModerationQueueCard).join('')
            : 'Новых парковок на модерацию нет.';
        updateContainer.innerHTML = updateItems.length
            ? updateItems.map(renderModerationQueueCard).join('')
            : 'Предложений изменений пока нет.';

        document.querySelectorAll('[data-moderation-tab]').forEach(button => {
            button.onclick = () => switchModerationTab(button.dataset.moderationTab);
        });

        [createContainer, updateContainer].forEach(container => {
            container.querySelectorAll('[data-moderation-action]').forEach(button => {
                button.addEventListener('click', () => {
                    const id = button.dataset.moderationId;
                    const action = button.dataset.moderationAction;
                    if (!id) return;
                    const item = items.find(entry => String(entry.id) === String(id));
                    if (!item) return;

                    if (action === 'view') {
                        const viewItem = item.action === 'update'
                            ? {
                                ...item,
                                proposedData: {
                                    ...(item.currentData || {}),
                                    ...(item.proposedData || {})
                                }
                            }
                            : item;
                        viewModerationRequest(viewItem);
                        return;
                    }
                    if (action === 'edit' && item.action === 'create') {
                        editModerationRequest(item);
                        return;
                    }
                    if (['approve', 'reject'].includes(action)) {
                        moderateParkingRequest(id, action, button);
                    }
                });
            });
        });

        moderationRequestsInFlight.forEach(id => {
            document.querySelectorAll('[data-moderation-card]').forEach(card => {
                if (card.dataset.moderationCard === String(id)) {
                    card.querySelectorAll('button').forEach(button => {
                        button.disabled = true;
                    });
                }
            });
        });
    } catch (error) {
        if (requestSequence !== moderationQueueLoadSequence) return;
        console.error('Ошибка очереди модерации:', error);
        if (!silent || !hasCards) {
            createContainer.textContent = error.message || 'Не удалось загрузить новые заявки.';
            updateContainer.textContent = error.message || 'Не удалось загрузить предложения изменений.';
        }
    }
}
// ============================================
// ПРОСМОТР ЗАЯВКИ МОДЕРАТОРОМ
// ============================================
function viewModerationRequest(item) {
    const data = item.proposedData || {};
    const author = item.author || {};

    const modal = document.getElementById('moderationViewModal');
    const mapContainer = document.getElementById('moderationViewMap');

    const closeButton = document.getElementById('moderationViewClose');
    const closeBottomButton = document.getElementById('moderationViewCloseBottom');

    const nameElement = document.getElementById('moderationViewName');
    const addressElement = document.getElementById('moderationViewAddress');
    const spotsElement = document.getElementById('moderationViewSpots');
    const occupiedElement = document.getElementById('moderationViewOccupied');
    const authorElement = document.getElementById('moderationViewAuthor');
    const coordinatesElement = document.getElementById('moderationViewCoordinates');
    const pointsElement = document.getElementById('moderationViewPoints');
    const messageElement = document.getElementById('moderationViewMapMessage');

    if (
        !modal ||
        !mapContainer ||
        !closeButton ||
        !closeBottomButton
    ) {
        alert('Не найдено окно просмотра заявки.');
        return;
    }
    const address = [
        data.city,
        data.region,
        data.street,
        data.houseNumber
    ].filter(Boolean).join(', ') || data.address || 'Не указан';
    const authorName =
        author.firstName ||
        author.username ||
        'Неизвестен';
    const rawLat = data.lat;
    const rawLng = data.lng;
    let lat = Number(rawLat);
    let lng = Number(rawLng);

    const hasValidLocation =
        rawLat !== null &&
        rawLat !== undefined &&
        rawLat !== '' &&
        rawLng !== null &&
        rawLng !== undefined &&
        rawLng !== '' &&
        Number.isFinite(lat) &&
        lat >= -90 &&
        lat <= 90 &&
        Number.isFinite(lng) &&
        lng >= -180 &&
        lng <= 180;
    let coordinates = [];
    if (Array.isArray(data.coordinates)) {
        coordinates = data.coordinates.map(point => {
            if (!Array.isArray(point)) return null;
            return [
                Number(point[0]),
                Number(point[1])
            ];
        });
    }
    const validPolygon =
        coordinates.length >= 3 &&
        coordinates.every(point =>
            Array.isArray(point) &&
            point.length === 2 &&
            Number.isFinite(point[0]) &&
            Number.isFinite(point[1]) &&
            point[0] >= -90 &&
            point[0] <= 90 &&
            point[1] >= -180 &&
            point[1] <= 180
        );
    if (!hasValidLocation && validPolygon) {
        lat = coordinates.reduce(
            (sum, point) => sum + point[0],
            0
        ) / coordinates.length;
        lng = coordinates.reduce(
            (sum, point) => sum + point[1],
            0
        ) / coordinates.length;
    }
    nameElement.textContent = data.name || 'Не указано';
    addressElement.textContent = address;
    spotsElement.textContent =
        data.totalSpots ?? 'Не указано';
    occupiedElement.textContent =
        data.occupiedSpots ?? 0;
    authorElement.textContent = authorName;
    coordinatesElement.textContent =
        hasValidLocation || validPolygon
            ? `${lat.toFixed(7)}, ${lng.toFixed(7)}`
            : 'Не указаны';
    pointsElement.textContent =
        validPolygon ? String(coordinates.length) : '0';
    messageElement.hidden = true;
    messageElement.textContent = '';
    modal.hidden = false;
    modal.setAttribute('aria-hidden', 'false');
    let viewMap = null;
    let closed = false;
 
 function closeView() {
        if (closed) return;
        closed = true;
        closeButton.onclick = null;
        closeBottomButton.onclick = null;
        if (viewMap) {
            try {
                viewMap.destroy();
            } catch (error) {
                console.warn(
                    'Ошибка закрытия карты просмотра:',
                    error
                );
            }
            viewMap = null;
        }
        modal.hidden = true;
        modal.setAttribute('aria-hidden', 'true');
    }
    closeButton.onclick = closeView;
    closeBottomButton.onclick = closeView;
    if (typeof ymaps === 'undefined') {
        messageElement.textContent =
            'Яндекс Карты недоступны. Проверьте подключение к интернету.';
        messageElement.hidden = false;
        return;
    }
    if (!hasValidLocation && !validPolygon) {
        messageElement.textContent =
            'У заявки отсутствуют корректные координаты и границы парковки.';
        messageElement.hidden = false;
        return;
    }
    ymaps.ready(() => {
        if (closed) return;
        try {
            viewMap = new ymaps.Map(mapContainer, {
                center: [lat, lng],
                zoom: 18,
                type: getSavedMapType(),
                controls: ['zoomControl']
            });
            attachMapLayerSwitcher(viewMap, mapContainer);
            if (validPolygon) {
                const polygon = new ymaps.Polygon(
                    [coordinates],
                    {
                        hintContent: 'Область парковки пользователя'
                    },
                    {
                        fillColor: '#20A89555',
                        strokeColor: '#20A895',
                        strokeWidth: 4,
                        interactivityModel: 'default#transparent'
                    }
                );
                viewMap.geoObjects.add(polygon);
                viewMap.setBounds(
                    polygon.geometry.getBounds(),
                    {
                        checkZoomRange: true,
                        zoomMargin: 40
                    }
                );
            } else {
                messageElement.textContent =
                    'Пользователь не передал границы полигона. На карте показано только положение парковки.';
                messageElement.hidden = false;
            }
            if (hasValidLocation) {
                const marker = new ymaps.Placemark(
                    [lat, lng],
                    {
                        balloonContent:
                            escapeHtml(data.name || 'Парковка')
                    },
                    {
                        preset: 'islands#redDotIcon'
                    }
                );
                viewMap.geoObjects.add(marker);
            }
            viewMap.container.fitToViewport();
        } catch (error) {
            console.error(
                'Ошибка отображения парковки модератора:',
                error
            );
            messageElement.textContent =
                'Не удалось отобразить парковку на карте. Подробности доступны в консоли браузера.';
            messageElement.hidden = false;
        }
    });
}
// ============================================
// РЕДАКТОР КАРТЫ ДЛЯ МОДЕРАТОРА
// ============================================
function openModerationMapEditor(data) {
    return new Promise(resolve => {
        const modal = document.getElementById('moderationMapEditor');
        const canvas = document.getElementById('moderationMapEditorCanvas');
        const closeButton = document.getElementById('moderationMapEditorClose');
        const cancelButton = document.getElementById('moderationMapEditorCancel');
        const saveButton = document.getElementById('moderationMapEditorSave');
        const latLabel = document.getElementById('moderationMapEditorLat');
        const lngLabel = document.getElementById('moderationMapEditorLng');
        const pointsLabel = document.getElementById('moderationMapEditorPoints');
        if (!modal || !canvas || !closeButton || !cancelButton || !saveButton) {
            alert('Не найдено окно редактора парковки.');
            resolve(null);
            return;
        }
        if (typeof ymaps === 'undefined') {
            alert('Яндекс Карты пока недоступны.');
            resolve(null);
            return;
        }
        const coordinates = Array.isArray(data.coordinates)
            ? data.coordinates.map(point => [
                Number(point[0]),
                Number(point[1])
            ])
            : [];
        const hasValidPolygon =
            coordinates.length >= 3 &&
            coordinates.every(point =>
                Array.isArray(point) &&
                point.length === 2 &&
                Number.isFinite(point[0]) &&
                Number.isFinite(point[1]) &&
                point[0] >= -90 &&
                point[0] <= 90 &&
                point[1] >= -180 &&
                point[1] <= 180
            );
        const rawLat = data.lat;
        const rawLng = data.lng;
        let lat = Number(rawLat);
        let lng = Number(rawLng);
        const hasValidLocation =
            rawLat !== null &&
            rawLat !== undefined &&
            rawLat !== '' &&
            rawLng !== null &&
            rawLng !== undefined &&
            rawLng !== '' &&
            Number.isFinite(lat) &&
            lat >= -90 &&
            lat <= 90 &&
            Number.isFinite(lng) &&
            lng >= -180 &&
            lng <= 180;
        if (!hasValidLocation && hasValidPolygon) {
            lat = coordinates.reduce((sum, point) => sum + point[0], 0)
                / coordinates.length;
            lng = coordinates.reduce((sum, point) => sum + point[1], 0)
                / coordinates.length;
        }
        if (
            !Number.isFinite(lat) ||
            !Number.isFinite(lng) ||
            lat < -90 ||
            lat > 90 ||
            lng < -180 ||
            lng > 180
        ) {
            alert('У заявки нет координат положения парковки. Сначала укажите её положение.');
            resolve(null);
            return;
        }
        let editorMap = null;
        let editorPolygon = null;
        let parkingMarker = null;
        let completed = false;
        let isDrawing = false;
        function updateCoordinatesLabels() {
            if (latLabel) {
                latLabel.textContent = lat.toFixed(7);
            }
            if (lngLabel) {
                lngLabel.textContent = lng.toFixed(7);
            }
            if (pointsLabel && editorPolygon) {
                const currentCoordinates =
                    editorPolygon.geometry.getCoordinates()[0] || [];
                pointsLabel.textContent = String(currentCoordinates.length);
            }
        }
        function finish(result) {
            if (completed) return;
            completed = true;
            closeButton.onclick = null;
            cancelButton.onclick = null;
            saveButton.onclick = null;
            if (editorPolygon) {
                try {
                    if (isDrawing) {
                        editorPolygon.editor.stopDrawing();
                    } else {
                        editorPolygon.editor.stopEditing();
                    }
                } catch (error) {
                    console.warn('Не удалось остановить редактор полигона:', error);
                }
            }
            if (editorMap) {
                try {
                    editorMap.destroy();
                } catch (error) {
                    console.warn('Не удалось закрыть карту редактора:', error);
                }
            }
            modal.hidden = true;
            modal.setAttribute('aria-hidden', 'true');
            resolve(result);
        }
        modal.hidden = false;
        modal.setAttribute('aria-hidden', 'false');
        saveButton.disabled = true;
        closeButton.onclick = () => finish(null);
        cancelButton.onclick = () => finish(null);
        ymaps.ready(() => {
            if (completed) return;
            try {
                editorMap = new ymaps.Map(canvas, {
                    center: [lat, lng],
                    zoom: 18,
                    type: getSavedMapType(),
                    controls: ['zoomControl']
                });
                attachMapLayerSwitcher(editorMap, canvas);
                editorPolygon = new ymaps.Polygon(
                    hasValidPolygon ? [coordinates] : [],
                    {},
                    {
                        fillColor: '#20A89555',
                        strokeColor: '#20A895',
                        strokeWidth: 3,
                        editorDrawingCursor: 'crosshair',
                        editorMaxPoints: 100
                    }
                );
                editorMap.geoObjects.add(editorPolygon);
                parkingMarker = new ymaps.Placemark(
                    [lat, lng],
                    {
                        hintContent: 'Положение парковки'
                    },
                    {
                        draggable: true,
                        preset: 'islands#redDotIcon'
                    }
                );
                editorMap.geoObjects.add(parkingMarker);
                parkingMarker.events.add('dragend', () => {
                    const position = parkingMarker.geometry.getCoordinates();
                    lat = Number(position[0]);
                    lng = Number(position[1]);
                    updateCoordinatesLabels();
                });

                editorPolygon.events.add('geometrychange', updateCoordinatesLabels);

                if (hasValidPolygon) {
                    editorPolygon.editor.startEditing()
                        .then(() => {
                            if (completed) return;

                            saveButton.disabled = false;
                            updateCoordinatesLabels();
                        })
                        .catch(error => {
                            if (completed) return;

                            console.error('Ошибка запуска редактирования полигона:', error);
                            alert('Не удалось включить режим редактирования полигона.');
                            finish(null);
                        });

                    try {
                        editorMap.setBounds(
                            editorPolygon.geometry.getBounds(),
                            {
                                checkZoomRange: true,
                                zoomMargin: 40
                            }
                        );
                    } catch (error) {
                        editorMap.setCenter([lat, lng], 18);
                    }
                } else {
                    isDrawing = true;

                    editorPolygon.editor.startDrawing()
                        .then(() => {
                            if (completed) return;

                            saveButton.disabled = false;
                            updateCoordinatesLabels();
                        })
                        .catch(error => {
                            if (completed) return;

                            console.error('Ошибка запуска рисования полигона:', error);
                            alert('Не удалось включить режим рисования полигона.');
                            finish(null);
                        });
                }
               editorMap.container.fitToViewport();
               updateCoordinatesLabels();
               saveButton.onclick = () => {
                    try {
                        if (isDrawing) {
                            editorPolygon.editor.stopDrawing();
                            isDrawing = false;
                        }
                        const currentCoordinates =
                            editorPolygon.geometry.getCoordinates()[0] || [];
                        if (
                            !Array.isArray(currentCoordinates) ||
                            currentCoordinates.length < 3
                        ) {
                            alert('Полигон должен содержать минимум три точки.');
                            return;
                        }
                        const cleanCoordinates = currentCoordinates.map(point => [
                            Number(point[0]),
                            Number(point[1])
                        ]);
                        const validCoordinates = cleanCoordinates.every(point =>
                            point.length === 2 &&
                            Number.isFinite(point[0]) &&
                            Number.isFinite(point[1]) &&
                            point[0] >= -90 &&
                            point[0] <= 90 &&
                            point[1] >= -180 &&
                            point[1] <= 180
                        );
                        if (!validCoordinates) {
                            alert('Обнаружены некорректные координаты полигона.');
                            return;
                        }
                        const markerPosition =
                            parkingMarker.geometry.getCoordinates();
                        const resultLat = Number(markerPosition[0]);
                        const resultLng = Number(markerPosition[1]);
                        if (
                            !Number.isFinite(resultLat) ||
                            !Number.isFinite(resultLng) ||
                            resultLat < -90 ||
                            resultLat > 90 ||
                            resultLng < -180 ||
                            resultLng > 180
                        ) {
                            alert('Некорректное положение парковки.');
                            return;
                        }
                        finish({
                            lat: resultLat,
                            lng: resultLng,
                            coordinates: cleanCoordinates
                        });
                    } catch (error) {
                        console.error('Ошибка получения координат полигона:', error);
                        alert('Не удалось получить координаты парковки.');
                    }
                };
            } catch (error) {
                console.error('Ошибка запуска редактора карты:', error);
                alert('Не удалось открыть карту редактирования парковки.');
                finish(null);
            }
        });
    });
}
// ============================================
// РЕДАКТИРОВАНИЕ ЗАЯВКИ МОДЕРАТОРОМ
// ============================================
async function editModerationRequest(item) {
    const data = item.proposedData || {};
    const author = item.author || {};
    const modal = document.getElementById('moderationEditModal');
    const nameInput = document.getElementById('moderationEditName');
    const cityInput = document.getElementById('moderationEditCity');
    const regionInput = document.getElementById('moderationEditRegion');
    const streetInput = document.getElementById('moderationEditStreet');
    const houseInput = document.getElementById('moderationEditHouse');
    const spotsInput = document.getElementById('moderationEditSpots');
    const authorElement = document.getElementById('moderationEditAuthor');
    const latElement = document.getElementById('moderationEditLat');
    const lngElement = document.getElementById('moderationEditLng');
    const pointsElement = document.getElementById('moderationEditPoints');
    const mapStatus = document.getElementById('moderationEditMapStatus');
    const closeButton = document.getElementById('moderationEditClose');
    const cancelButton = document.getElementById('moderationEditCancel');
    const saveButton = document.getElementById('moderationEditSave');
    const openMapButton = document.getElementById('moderationEditOpenMap');
    const requiredElements = [
        modal,
        nameInput,
        cityInput,
        regionInput,
        streetInput,
        houseInput,
        spotsInput,
        authorElement,
        latElement,
        lngElement,
        pointsElement,
        mapStatus,
        closeButton,
        cancelButton,
        saveButton,
        openMapButton
    ];
    if (requiredElements.some(element => !element)) {
        console.error(
            'Не найдены элементы формы редактирования парковки.'
        );
        alert('Не удалось открыть форму редактирования.');
        return;
    }
    let mapResult = null;
    let saving = false;
    nameInput.value = data.name || '';
    cityInput.value = data.city || '';
    regionInput.value = data.region || '';
    streetInput.value = data.street || '';
    houseInput.value = data.houseNumber || '';
    spotsInput.value = data.totalSpots ?? 1;
    authorElement.textContent =
        author.firstName ||
        author.username ||
        'Неизвестен';
    const initialLat = Number(data.lat);
    const initialLng = Number(data.lng);

    const hasValidLocation =
        data.lat !== null &&
        data.lat !== undefined &&
        data.lat !== '' &&
        data.lng !== null &&
        data.lng !== undefined &&
        data.lng !== '' &&
        Number.isFinite(initialLat) &&
        initialLat >= -90 &&
        initialLat <= 90 &&
        Number.isFinite(initialLng) &&
        initialLng >= -180 &&
        initialLng <= 180;
    const initialCoordinates = Array.isArray(data.coordinates)
        ? data.coordinates
        : [];
    latElement.textContent = hasValidLocation
        ? initialLat.toFixed(7)
        : 'Не указана';
    lngElement.textContent = hasValidLocation
        ? initialLng.toFixed(7)
        : 'Не указана';
    pointsElement.textContent = String(initialCoordinates.length);
    mapStatus.textContent =
        initialCoordinates.length >= 3
            ? 'Границы загружены. Откройте карту для проверки.'
            : 'Границы парковки отсутствуют или не заполнены.';
    modal.hidden = false;
    modal.setAttribute('aria-hidden', 'false');
    function closeForm() {
        if (saving) return;
        closeButton.onclick = null;
        cancelButton.onclick = null;
        saveButton.onclick = null;
        openMapButton.onclick = null;
        modal.hidden = true;
        modal.setAttribute('aria-hidden', 'true');
    }
    closeButton.onclick = closeForm;
    cancelButton.onclick = closeForm;
    openMapButton.onclick = async () => {
        if (saving) return;
        openMapButton.disabled = true;
        mapStatus.textContent = 'Открываем редактор карты...';
        try {
            const currentData = {
                ...data,
                lat: mapResult ? mapResult.lat : data.lat,
                lng: mapResult ? mapResult.lng : data.lng,
                coordinates: mapResult
                    ? mapResult.coordinates
                    : data.coordinates
            };
            const result = await openModerationMapEditor(currentData);
            if (!result) {
                mapStatus.textContent =
                    'Изменения карты не применены.';
                return;
            }
            mapResult = result;
            latElement.textContent = result.lat.toFixed(7);
            lngElement.textContent = result.lng.toFixed(7);
            pointsElement.textContent =
                String(result.coordinates.length);
            mapStatus.textContent =
                'Новые координаты и границы подготовлены к сохранению.';
        } catch (error) {
            console.error(
                'Ошибка открытия редактора карты:',
                error
            );
            mapStatus.textContent =
                'Не удалось открыть редактор карты.';
            alert('Ошибка открытия редактора карты.');
        } finally {
            openMapButton.disabled = false;
        }
    };
    saveButton.onclick = async () => {
        if (saving) return;
        const name = nameInput.value.trim();
        const city = cityInput.value.trim();
        const region = regionInput.value.trim();
        const street = streetInput.value.trim();
        const houseNumber = houseInput.value.trim();
        const totalSpots = Number(spotsInput.value);

        if (!name || !city || !street) {
            alert(
                'Название, город и улица обязательны.'
            );
            return;
        }
        if (
            !Number.isInteger(totalSpots) ||
            totalSpots < 1 ||
            totalSpots > 500
        ) {
            alert(
                'Количество мест должно быть целым числом от 1 до 500.'
            );
            return;
        }
        if (
            totalSpots <
            (Number(data.occupiedSpots) || 0)
        ) {
            alert(
                'Количество мест не может быть меньше количества занятых мест.'
            );
            return;
        }
        if (!mapResult) {
            alert(
                'Сначала откройте редактор карты и примените расположение и границы парковки.'
            );
            return;
        }
        if (!confirm('Сохранить исправления заявки?')) {
            return;
        }
        const token = localStorage.getItem(
            'parkNearSessionToken'
        );
        if (!token || window.isOfflineSession) {
            alert('Необходима активная авторизация.');
            return;
        }
        saving = true;
        saveButton.disabled = true;
        saveButton.textContent = 'Сохранение...';
        try {
            const response = await fetch(
                `${window.PARKNEAR_API_URL}/api/moderation/${encodeURIComponent(item.id)}`,
                {
                    method: 'PATCH',
                    headers: {
                        'Authorization': `Bearer ${token}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        name,
                        city,
                        region,
                        street,
                        houseNumber,
                        totalSpots,
                        lat: mapResult.lat,
                        lng: mapResult.lng,
                        coordinates: mapResult.coordinates
                    })
                }
            );
            const result = await response.json();
            if (!response.ok || !result.success) {
                throw new Error(
                    result.error ||
                    'Не удалось сохранить изменения.'
                );
            }
            modal.hidden = true;
            modal.setAttribute('aria-hidden', 'true');
            alert('Исправления успешно сохранены.');
            await loadModerationQueue();
        } catch (error) {
            console.error(
                'Ошибка сохранения заявки:',
                error
            );
            alert(
                error.message ||
                'Не удалось сохранить исправления.'
            );
        } finally {
            saving = false;
            saveButton.disabled = false;
            saveButton.textContent = 'Сохранить исправления';
        }
    };
}
// ============================================
// ОБРАБОТКА ЗАЯВКИ МОДЕРАТОРОМ
// ============================================
async function moderateParkingRequest(moderationId, action, sourceButton = null) {
    const id = String(moderationId);
    if (moderationRequestsInFlight.has(id)) return;

    const token = localStorage.getItem('parkNearSessionToken');
    if (!token || window.isOfflineSession) {
        alert('Для этого действия необходима активная авторизация.');
        return;
    }

    const card = sourceButton?.closest('[data-moderation-card]') ||
        Array.from(document.querySelectorAll('[data-moderation-card]'))
            .find(element => element.dataset.moderationCard === id);
    const isUpdate = card?.dataset.moderationType === 'update';
    let comment = '';
    if (action === 'reject') {
        comment = prompt(
            isUpdate
                ? 'Укажи причину отклонения предложения изменений:'
                : 'Укажи причину отклонения парковки:'
        )?.trim() || '';
        if (!comment) {
            alert('Для отклонения необходимо указать причину.');
            return;
        }
    }

    const actionText = action === 'approve' ? 'одобрить' : 'отклонить';
    const requestText = isUpdate ? 'предложение изменений' : 'заявку на парковку';
    if (!confirm(`Вы действительно хотите ${actionText} ${requestText}?`)) {
        return;
    }

    const cardButtons = card ? Array.from(card.querySelectorAll('button')) : [];
    const previousButtonText = sourceButton?.textContent || '';
    moderationRequestsInFlight.add(id);
    cardButtons.forEach(button => { button.disabled = true; });
    if (sourceButton) {
        sourceButton.textContent = 'Обработка...';
        sourceButton.setAttribute('aria-busy', 'true');
    }

    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/moderation/${encodeURIComponent(id)}/${action}`,
            {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${token}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({ comment })
            }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось обработать заявку');
        }

        card?.remove();
        console.info(result.message || 'Заявка обработана.');
        void loadModerationQueue({ silent: true });
    } catch (error) {
        console.error('Ошибка обработки заявки:', error);
        const currentCard = Array.from(
            document.querySelectorAll('[data-moderation-card]')
        ).find(element => element.dataset.moderationCard === id);
        const buttonsToRestore = new Set([
            ...cardButtons,
            ...(currentCard ? currentCard.querySelectorAll('button') : [])
        ]);
        buttonsToRestore.forEach(button => { button.disabled = false; });
        if (sourceButton) {
            sourceButton.textContent = previousButtonText;
            sourceButton.removeAttribute('aria-busy');
        }
        alert(error.message || 'Ошибка обработки заявки.');
    } finally {
        moderationRequestsInFlight.delete(id);
    }
}

// Сброс флага старой системы
window._favoritesLoaded = false;
window._favoritesLoading = false;


// ============================================
// АНАЛИТИКА PARKNEAR ДЛЯ MODERATOR / ADMIN
// ============================================
async function loadModeratorAnalytics() {
    const container = document.getElementById('moderatorAnalyticsContainer');
    if (!container) return;

    const role = String(window.currentUser?.role || currentUser?.role || '');
    const isGuest = String(window.currentUser?.id || currentUser?.id || '').startsWith('guest_');
    if (isGuest || window.isOfflineSession || !['moderator', 'admin'].includes(role)) {
        container.textContent = 'Недостаточно прав для просмотра аналитики.';
        return;
    }

    const token = localStorage.getItem('parkNearSessionToken');
    if (!token) {
        container.textContent = 'Для просмотра аналитики необходимо войти в аккаунт.';
        return;
    }

    if (container.dataset.loading === 'true') return;
    container.dataset.loading = 'true';
    container.innerHTML = '<div class="pn-analytics-loading">Загружаем статистику...</div>';

    try {
        const response = await fetch(
            `${window.PARKNEAR_API_URL}/api/moderator/analytics`,
            { headers: { Authorization: `Bearer ${token}` } }
        );
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Не удалось загрузить аналитику');
        }

        const summary = result.summary || {};
        const retention = result.retention || {};
        const number = value => Number(value || 0).toLocaleString('ru-RU');
        const retentionCard = (label, value) => {
            const rate = value?.rate;
            return `
                <div class="pn-analytics-retention-card">
                    <strong>${label}</strong>
                    <b>${rate === null || rate === undefined ? 'Недостаточно данных' : `${rate}%`}</b>
                    <small>${number(value?.returned)} из ${number(value?.eligible)} пользователей</small>
                </div>
            `;
        };
        const daily = Array.isArray(result.daily) ? result.daily : [];
        const maxRegistrations = Math.max(1, ...daily.map(day => Number(day.registrations || 0)));
        const maxSessions = Math.max(1, ...daily.map(day => Number(day.parkingSessions || 0)));
        const dailyRows = daily.map(day => {
            const date = new Date(`${day.date}T00:00:00`);
            const label = Number.isNaN(date.getTime())
                ? String(day.date || '')
                : date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
            const registrations = Number(day.registrations || 0);
            const sessions = Number(day.parkingSessions || 0);
            return `
                <div class="pn-analytics-day">
                    <span>${escapeHtml(label)}</span>
                    <div class="pn-analytics-day-bars">
                        <div title="Регистрации: ${registrations}">
                            <i style="width:${Math.round(registrations / maxRegistrations * 100)}%"></i>
                        </div>
                        <div title="Парковочные сессии: ${sessions}">
                            <i style="width:${Math.round(sessions / maxSessions * 100)}%"></i>
                        </div>
                    </div>
                    <b>${number(registrations)} / ${number(sessions)}</b>
                </div>
            `;
        }).join('');

        const online = Array.isArray(result.hourlyOnline) ? result.hourlyOnline : [];
        const dailyOnline = new Map();
        online.forEach(hour => {
            const date = String(hour.hourStart || '').slice(0, 10);
            if (!date) return;
            dailyOnline.set(date, Math.max(dailyOnline.get(date) || 0, Number(hour.peakCount || 0)));
        });
        const onlineRows = Array.from(dailyOnline.entries()).map(([date, peak]) => {
            const parsed = new Date(`${date}T00:00:00`);
            const label = Number.isNaN(parsed.getTime())
                ? date
                : parsed.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
            return `<span class="pn-analytics-online-day"><b>${escapeHtml(label)}</b><strong>${number(peak)}</strong></span>`;
        }).join('');

        container.innerHTML = `
            <div class="pn-analytics-toolbar">
                <span>Данные на ${new Date(result.generatedAt || Date.now()).toLocaleString('ru-RU')}</span>
                <button type="button" onclick="loadModeratorAnalytics()">Обновить</button>
            </div>
            <div class="pn-analytics-grid">
                <article><small>Активные сегодня (DAU)</small><strong>${number(summary.dau)}</strong></article>
                <article><small>Активные за 7 дней (WAU)</small><strong>${number(summary.wau)}</strong></article>
                <article><small>Активные за 30 дней (MAU)</small><strong>${number(summary.mau)}</strong></article>
                <article><small>Всего пользователей</small><strong>${number(summary.total_users)}</strong></article>
                <article><small>Регистрации сегодня</small><strong>${number(summary.registrations_today)}</strong></article>
                <article><small>Регистрации за 7 дней</small><strong>${number(summary.registrations_7d)}</strong></article>
                <article><small>Всего парковок</small><strong>${number(summary.total_parkings)}</strong></article>
                <article><small>Парковочные сессии всего</small><strong>${number(summary.total_sessions)}</strong></article>
                <article><small>Активные сессии</small><strong>${number(summary.active_sessions)}</strong></article>
                <article><small>Сессии за 7 дней</small><strong>${number(summary.sessions_7d)}</strong></article>
                <article><small>Заявки на модерации</small><strong>${number(summary.pending_moderation)}</strong></article>
            </div>
            <h4 class="pn-analytics-heading">Возвращаемость пользователей</h4>
            <div class="pn-analytics-retention">
                ${retentionCard('D1', retention.d1)}
                ${retentionCard('D7', retention.d7)}
                ${retentionCard('D30', retention.d30)}
            </div>
            <h4 class="pn-analytics-heading">Регистрации / парковочные сессии за 7 дней</h4>
            <div class="pn-analytics-legend"><span>Регистрации</span><span>Парковочные сессии</span></div>
            <div class="pn-analytics-daily">${dailyRows || '<p>Пока нет данных</p>'}</div>
            <h4 class="pn-analytics-heading">Пиковый онлайн по дням</h4>
            <div class="pn-analytics-online">${onlineRows || '<p>Пока нет данных</p>'}</div>
            <p class="pn-analytics-note">
                DAU/WAU/MAU считаются по сохранённым датам полезной активности.
                D1/D7/D30 показывают долю зарегистрированных пользователей,
                вернувшихся на соответствующий день. Поиск пока не учитывается:
                отдельные события поиска ещё не записываются.
            </p>
        `;
    } catch (error) {
        console.error('Ошибка загрузки аналитики ParkNear:', error);
        container.innerHTML = `
            <div class="pn-analytics-error">
                ${escapeHtml(error.message || 'Не удалось загрузить аналитику')}
                <button type="button" onclick="loadModeratorAnalytics()">Повторить</button>
            </div>
        `;
    } finally {
        container.dataset.loading = 'false';
    }
}
window.loadModeratorAnalytics = loadModeratorAnalytics;
