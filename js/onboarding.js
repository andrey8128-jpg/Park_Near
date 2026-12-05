// ============================================
// PARK NEAR 2.0 — КОРОТКОЕ ОБУЧЕНИЕ
// ============================================
(function () {
    const ONBOARDING_VERSION = '2';
    const STORAGE_KEY = 'parkNearOnboardingVersion';

    const slides = [
        {
            icon: 'parking',
            title: 'Добро пожаловать в ParkNear!',
            text: 'Короткое обучение поможет быстро разобраться в основных возможностях приложения.',
            features: [
                { icon: 'search', text: 'Находите парковки' },
                { icon: 'plus', text: 'Добавляйте новые места' },
                { icon: 'users', text: 'Помогайте другим водителям' }
            ]
        },
        {
            icon: 'home',
            title: 'Главная',
            text: 'Ищите парковки по адресу или месту назначения. В разделе «Рядом с вами» смотрите ближайшие варианты, а кнопка «Домой» покажет парковки возле сохранённого адреса.',
            features: [
                { icon: 'search', text: 'Поиск по адресу и месту' },
                { icon: 'map-pin', text: 'Парковки рядом' },
                { icon: 'house', text: 'Быстрый поиск у дома' }
            ]
        },
        {
            icon: 'map',
            title: 'Карта парковок',
            text: 'На карте отображаются парковки выбранного города. Перемещайте и приближайте карту, нажимайте на нужную парковку, чтобы открыть подробную информацию.',
            features: [
                { icon: 'move', text: 'Перемещайте карту' },
                { icon: 'zoom-in', text: 'Приближайте нужный район' },
                { icon: 'info', text: 'Открывайте карточки парковок' }
            ]
        },
        {
            icon: 'mapPin',
            title: 'Управление картой',
            text: 'Используйте кнопку местоположения, переключайте тип карты и выбирайте город через название в верхней части экрана.',
            features: [
                { icon: 'crosshair', text: 'Моё местоположение' },
                { icon: 'layers', text: 'Схема, спутник и гибрид' },
                { icon: 'building-2', text: 'Выбор города' }
            ]
        },
        {
            icon: 'car',
            title: 'Информация о парковках',
            text: 'Откройте парковку, чтобы посмотреть адрес, количество мест и занятость. Сохраняйте её в избранное или прокладывайте маршрут.',
            features: [
                { icon: 'clipboard-list', text: 'Адрес и количество мест' },
                { icon: 'bookmark', text: 'Добавляйте в избранное' },
                { icon: 'route', text: 'Стройте маршрут' }
            ]
        },
        {
            icon: 'plus',
            title: 'Добавляйте парковки',
            text: 'Нажмите «+» в правом нижнем углу, обведите границы парковки, нажмите «Готово», заполните адрес и количество мест, затем сохраните.',
            features: [
                { icon: 'pencil', text: 'Обведите границы парковки' },
                { icon: 'map-pin', text: 'Укажите адрес' },
                { icon: 'save', text: 'Сохраните новое место' }
            ]
        },
        {
            icon: 'star',
            title: 'Ваш ParkNear',
            text: 'В «Избранном» хранятся сохранённые парковки. В профиле доступны автомобиль, адреса, история, настройки и это обучение.',
            features: [
                { icon: 'heart', text: 'Избранные парковки' },
                { icon: 'user-round', text: 'Профиль и ваши данные' },
                { icon: 'settings', text: 'Настройки и обучение' }
            ]
        }
    ];

    let currentSlide = 0;
    let isActive = false;
    let touchStartX = 0;

    function wasCompleted() {
        try {
            return localStorage.getItem(STORAGE_KEY)
                === ONBOARDING_VERSION;
        } catch (error) {
            return false;
        }
    }

    function finishOnboarding() {
        const overlay = document.getElementById(
            'onboardingOverlay'
        );

        if (!overlay) return;

        try {
            localStorage.setItem(
                STORAGE_KEY,
                ONBOARDING_VERSION
            );
        } catch (error) {
            console.warn(
                'Не удалось сохранить обучение:',
                error
            );
        }

        overlay.style.display = 'none';
        overlay.setAttribute('aria-hidden', 'true');

        isActive = false;

        if (typeof showToast === 'function') {
            showToast(
                'Вы готовы пользоваться ParkNear!',
                    3000
            );
        }
    }

    function renderSlide(index) {
        const slide = slides[index];
        if (!slide) return;

        const slideContainer = document.getElementById('onboardingSlide');
        const dotsContainer = document.getElementById('onboardingDots');
        const progress = document.getElementById('onboardingProgressFill');
        const stepCounter = document.getElementById('onboardingStepCounter');
        const nextButton = document.getElementById('onboardingNext');
        const prevButton = document.getElementById('onboardingPrev');
        const skipButton = document.getElementById('onboardingSkip');

        if (!slideContainer || !dotsContainer || !progress ||
            !nextButton || !prevButton || !skipButton) {
            console.error('Не найдены элементы окна обучения');
            return;
        }

        currentSlide = index;
        if (stepCounter) {
            stepCounter.textContent = 'Шаг ' + (index + 1) + ' из ' + slides.length;
        }

        const features = (slide.features || []).map(feature => `
            <div class="onboarding-feature">
                <span class="onboarding-feature-icon">
                    ${window.pnIcon(feature.icon, {
                        size: 21,
                        className: 'pn-icon'
                    })}
                </span>
                <span>${feature.text}</span>
            </div>
        `).join('');

        slideContainer.innerHTML = `
            <div class="onboarding-heading">
                <div class="onboarding-icon" aria-hidden="true">
                    ${window.pnIcon(slide.icon, {
                        size: 46,
                        className: 'pn-icon onboarding-svg-icon'
                    })}
                </div>
                <div class="onboarding-copy">
                    <h2 class="onboarding-title">${slide.title}</h2>
                    <p class="onboarding-text">${slide.text}</p>
                </div>
            </div>
            <div class="onboarding-visual" aria-label="Возможности этого раздела">
                <div class="onboarding-visual-orbit onboarding-visual-orbit-one"></div>
                <div class="onboarding-visual-orbit onboarding-visual-orbit-two"></div>
                <div class="onboarding-visual-mark">
                    ${window.pnIcon(slide.icon, {
                        size: 58,
                        className: 'pn-icon'
                    })}
                </div>
                <div class="onboarding-features">${features}</div>
            </div>
        `;

        dotsContainer.innerHTML = slides.map((_, i) => `
            <span class="onboarding-dot ${i === index ? 'active' : ''}"
                  ${i === index ? 'aria-current="step"' : 'aria-hidden="true"'}></span>
        `).join('');

        progress.style.width = ((index + 1) / slides.length * 100) + '%';
        prevButton.style.visibility = index === 0 ? 'hidden' : 'visible';
        nextButton.textContent = index === slides.length - 1
            ? 'Начать пользоваться!'
            : 'Далее →';
        skipButton.textContent = 'Пропустить';
    }

    window.showOnboarding = function (options = {}) {
        const force = options.force === true;

        if (isActive) return;

        if (!force && wasCompleted()) return;

        const overlay = document.getElementById(
            'onboardingOverlay'
        );

        if (!overlay) {
            console.error(
                'Окно onboardingOverlay не найдено'
            );
            return;
        }

        isActive = true;
        currentSlide = 0;

        overlay.style.display = 'flex';
        overlay.setAttribute('aria-hidden', 'false');

        const nextButton = document.getElementById(
            'onboardingNext'
        );

        const prevButton = document.getElementById(
            'onboardingPrev'
        );

        const skipButton = document.getElementById(
            'onboardingSkip'
        );

        nextButton.onclick = function () {
            if (currentSlide < slides.length - 1) {
                renderSlide(currentSlide + 1);
            } else {
                finishOnboarding();
            }
        };

        prevButton.onclick = function () {
            if (currentSlide > 0) {
                renderSlide(currentSlide - 1);
            }
        };

        skipButton.onclick = finishOnboarding;

        const modal = overlay.querySelector(
            '#onboardingSlide'
        )?.parentElement;

        if (modal) {
            modal.ontouchstart = function (event) {
                touchStartX =
                    event.changedTouches[0].screenX;
            };

            modal.ontouchend = function (event) {
                const diff =
                    touchStartX -
                    event.changedTouches[0].screenX;

                if (Math.abs(diff) < 60) return;

                if (diff > 0) {
                    if (currentSlide < slides.length - 1) {
                        renderSlide(currentSlide + 1);
                    }
                } else {
                    if (currentSlide > 0) {
                        renderSlide(currentSlide - 1);
                    }
                }
            };
        }

        renderSlide(0);
    };

    // Повторное обучение из профиля

    window.resetOnboarding = function () {
        window.showOnboarding({
            force: true
        });
    };

})();
