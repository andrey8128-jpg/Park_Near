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
window.resetOnboarding=window.openParkNearTutorials;window.showOnboarding=window.openParkNearTutorials;
})();
