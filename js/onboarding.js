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
                { icon: 'people', text: 'Помогайте другим водителям' }
            ]
        },
        {
            icon: 'home',
            title: 'Главная',
            text: 'Ищите парковки по адресу или месту назначения. В разделе «Рядом с вами» смотрите ближайшие варианты, а кнопка «Домой» покажет парковки возле сохранённого адреса.',
            features: [
                { icon: 'search', text: 'Поиск по адресу и месту' },
                { icon: 'mapPin', text: 'Парковки рядом' },
                { icon: 'home', text: 'Быстрый поиск у дома' }
            ]
        },
        {
            icon: 'map',
            title: 'Карта парковок',
            text: 'На карте отображаются парковки выбранного города. Перемещайте и приближайте карту, нажимайте на нужную парковку, чтобы открыть подробную информацию.',
            features: [
                { icon: 'navigation', text: 'Перемещайте карту' },
                { icon: 'compass', text: 'Приближайте нужный район' },
                { icon: 'info', text: 'Открывайте карточки парковок' }
            ]
        },
        {
            icon: 'mapPin',
            title: 'Управление картой',
            text: 'Используйте кнопку местоположения, переключайте тип карты и выбирайте город через название в верхней части экрана.',
            features: [
                { icon: 'locate', text: 'Моё местоположение' },
                { icon: 'layers', text: 'Схема, спутник и гибрид' },
                { icon: 'home', text: 'Выбор города' }
            ]
        },
        {
            icon: 'car',
            title: 'Информация о парковках',
            text: 'Откройте парковку, чтобы посмотреть адрес, количество мест и занятость. Сохраняйте её в избранное или прокладывайте маршрут.',
            features: [
                { icon: 'book', text: 'Адрес и количество мест' },
                { icon: 'heart', text: 'Добавляйте в избранное' },
                { icon: 'route', text: 'Стройте маршрут' }
            ]
        },
        {
            icon: 'plus',
            title: 'Добавляйте парковки',
            text: 'Нажмите «+» в правом нижнем углу, обведите границы парковки, нажмите «Готово», заполните адрес и количество мест, затем сохраните.',
            features: [
                { icon: 'edit', text: 'Обведите границы парковки' },
                { icon: 'mapPin', text: 'Укажите адрес' },
                { icon: 'save', text: 'Сохраните новое место' }
            ]
        },
        {
            icon: 'star',
            title: 'Ваш ParkNear',
            text: 'В «Избранном» хранятся сохранённые парковки. В профиле доступны автомобиль, адреса, история, настройки и это обучение.',
            features: [
                { icon: 'heart', text: 'Избранные парковки' },
                { icon: 'user', text: 'Профиль и ваши данные' },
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


/* Дополнительный каталог интерактивных уроков ParkNear */
// ParkNear: интерактивное обучение на реальных элементах приложения.
(function () {
'use strict';
const lessons = [
{id:'home',title:'Главная и поиск парковок',description:'Поиск по адресу и быстрый доступ к парковкам рядом.',panel:'home',steps:[
{selector:'#homeSearchInput',title:'Поиск по адресу',text:'Введите адрес или место назначения. ParkNear покажет подходящие парковки.'},
{selector:'.home-address-shortcut',title:'Быстро домой',text:'Кнопка открывает парковки рядом с сохранённым домашним адресом.'},
{selector:'.section-header',title:'Рядом с вами',text:'Здесь отображаются ближайшие парковки. «См. все» раскрывает полный список.'},
{selector:'.tabBar .tab:nth-child(2)',title:'Переход к карте',text:'На карте можно изучать парковки визуально и открывать их карточки.'}]},
{id:'map',title:'Карта и управление',description:'Перемещение по карте, местоположение и инструменты.',panel:'map',steps:[
{selector:'#map',title:'Карта парковок',text:'Перемещайте карту и меняйте масштаб, чтобы изучать районы города.'},
{selector:'#geoBtn',title:'Моё местоположение',text:'Кнопка возвращает к вашей геопозиции. Браузер должен разрешить доступ к геолокации.'},
{selector:'#addBtn',title:'Добавить парковку',text:'Кнопка «+» запускает создание парковки. В этом уроке мы ничего не создаём.'}]},
{id:'parking-card',title:'Карточка парковки',description:'Адрес, свободные места и действия.',panel:'map',steps:[
{selector:'#map',title:'Выберите парковку',text:'Нажмите маркер на карте, чтобы открыть карточку парковки, затем нажмите «Далее».',manual:true},
{selector:'#centerSheet',title:'Информация о парковке',text:'Здесь собраны адрес, доступность мест и сведения о выбранной парковке.',waitForTarget:true},
{selector:'#centerSheet',title:'Действия с парковкой',text:'В карточке могут быть доступны отметка о парковке, избранное и маршрут.',waitForTarget:true}]},
{id:'create-parking',title:'Добавление парковки',description:'Разметка зоны и заполнение сведений.',panel:'map',steps:[
{selector:'#addBtn',title:'Начало добавления',text:'Нажатие «+» включает режим добавления. В обучении мы не запускаем его, чтобы не создавать черновик.'},
{selector:'#map',title:'Разметка на карте',text:'В рабочем режиме обозначьте границы парковочной зоны и подтвердите контур кнопкой «Готово».'},
{selector:'#addBtn',title:'Заполнение формы',text:'После разметки укажите адрес, тип зоны и количество мест. Проверьте данные перед сохранением.'}]},
{id:'favorites',title:'Избранные парковки',description:'Сохранение и быстрый поиск нужных мест.',panel:'favorites',steps:[
{selector:'.pn-favorites',title:'Ваш список',text:'Здесь находятся парковки, которые вы добавили в избранное.'},
{selector:'.pn-fav-card-address',title:'Карточка парковки',text:'Нажмите карточку, чтобы открыть парковку на карте. Сердце убирает её из избранного.'}]},
{id:'addresses',title:'Мои адреса',description:'Дом, работа и парковки рядом с важными местами.',panel:'profile',steps:[
{selector:'.pn-profile-row',title:'Раздел профиля',text:'Найдите и откройте пункт «Мои адреса» в блоке «Мой ParkNear».',manual:true},
{selector:'.pn-address-entry',title:'Сохранённые адреса',text:'Здесь хранятся важные места, возле которых можно искать парковки.',manual:true},
{selector:'.pn-address-entry-arrow',title:'Парковки рядом',text:'Переход из адреса открывает парковки поблизости.',manual:true}]},
{id:'profile',title:'Профиль и настройки',description:'Автомобиль, история действий и параметры приложения.',panel:'profile',steps:[
{selector:'.pn-profile-row',title:'Разделы профиля',text:'В профиле собраны автомобиль, адреса, история и избранное. Прокрутите список.',manual:true},
{selector:'.tabBar',title:'Нижняя навигация',text:'Панель внизу переключает главную, карту, избранное и профиль.'}]}
];
let activeLesson=null,stepIndex=0,overlay=null,highlighted=null;
function ensureOverlay(){
if(overlay)return overlay;
overlay=document.createElement('div');overlay.className='pn-tutorial-overlay';
overlay.innerHTML='<section class="pn-tutorial-coach" role="dialog" aria-modal="false" aria-live="polite"><div class="pn-tutorial-coach-top"><span class="pn-tutorial-counter"></span><button type="button" class="pn-tutorial-close" aria-label="Закрыть обучение">×</button></div><h2 class="pn-tutorial-title"></h2><p class="pn-tutorial-text"></p><div class="pn-tutorial-actions"><button type="button" class="pn-tutorial-back">Назад</button><button type="button" class="pn-tutorial-next">Далее</button></div><button type="button" class="pn-tutorial-return">Вернуться к разделам</button></section>';
document.body.appendChild(overlay);
overlay.querySelector('.pn-tutorial-close').addEventListener('click',closeLesson);
overlay.querySelector('.pn-tutorial-return').addEventListener('click',returnToLessons);
overlay.querySelector('.pn-tutorial-back').addEventListener('click',()=>moveStep(-1));
overlay.querySelector('.pn-tutorial-next').addEventListener('click',()=>moveStep(1));
return overlay;
}
function clearHighlight(){if(highlighted)highlighted.classList.remove('pn-tutorial-target');highlighted=null;}
function findTarget(step){if(!step.selector)return null;for(const node of document.querySelectorAll(step.selector)){if(node.getClientRects().length&&getComputedStyle(node).visibility!=='hidden')return node;}return null;}
function renderStep(){
const step=activeLesson.steps[stepIndex];clearHighlight();const target=findTarget(step);
if(target){highlighted=target;target.classList.add('pn-tutorial-target');if(step.manual)target.scrollIntoView({behavior:'smooth',block:'center'});}
overlay.querySelector('.pn-tutorial-counter').textContent=(stepIndex+1)+' / '+activeLesson.steps.length;
overlay.querySelector('.pn-tutorial-title').textContent=step.title;
overlay.querySelector('.pn-tutorial-text').textContent=(!target&&step.waitForTarget?'Сначала откройте нужный элемент приложения, затем продолжайте. ':'')+step.text;
overlay.querySelector('.pn-tutorial-back').disabled=stepIndex===0;
overlay.querySelector('.pn-tutorial-next').textContent=stepIndex===activeLesson.steps.length-1?'Завершить урок':'Далее';
overlay.classList.add('is-visible');
}
function moveStep(delta){const next=stepIndex+delta;if(next<0)return;if(next>=activeLesson.steps.length){returnToLessons();return;}stepIndex=next;renderStep();}
function openLesson(id){
const lesson=lessons.find(item=>item.id===id);if(!lesson)return;activeLesson=lesson;stepIndex=0;
if(lesson.panel==='map'){if(typeof showMap==='function')showMap();}else if(typeof showPanel==='function'){showPanel(lesson.panel);}
ensureOverlay();renderStep();
}
function returnToLessons(){clearHighlight();if(overlay)overlay.classList.remove('is-visible');activeLesson=null;if(typeof showPanel==='function')showPanel('tutorials');}
function closeLesson(){clearHighlight();if(overlay)overlay.classList.remove('is-visible');activeLesson=null;if(typeof showPanel==='function')showPanel('profile');}
window.openParkNearTutorials=function(){if(typeof showPanel==='function')showPanel('tutorials');};
window.renderTutorialsPanel=function(container){
if(!container)return;
container.innerHTML='<section class="pn-tutorials-page"><header class="pn-tutorials-heading"><div><h2>Обучение ParkNear</h2><p>Выберите раздел, который хотите изучить. В уроках используются настоящие экраны приложения.</p></div><span class="pn-tutorials-book" aria-hidden="true">?</span></header><div class="pn-tutorials-list">'+lessons.map((lesson,index)=>'<button type="button" class="pn-tutorial-lesson" data-lesson="'+lesson.id+'"><span class="pn-tutorial-lesson-number">'+String(index+1).padStart(2,'0')+'</span><span class="pn-tutorial-lesson-copy"><strong>'+lesson.title+'</strong><small>'+lesson.description+'</small></span><span class="pn-tutorial-lesson-arrow" aria-hidden="true">›</span></button>').join('')+'</div><button type="button" class="pn-tutorial-profile-back">← Вернуться в профиль</button></section>';
container.querySelectorAll('[data-lesson]').forEach(button=>button.addEventListener('click',()=>openLesson(button.dataset.lesson)));
container.querySelector('.pn-tutorial-profile-back').addEventListener('click',()=>showPanel('profile'));
};

})();
