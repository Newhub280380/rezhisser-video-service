/* Режиссёр — данные «Студии промта» (чипсы, бейджи, шаблоны) и сборщик промта.
   Чтобы добавить стиль, камеру или шаблон — допишите объект в нужный массив.
   Поля чипса: id, label (текст на кнопке), prompt (фраза в промт), badge (необязательно).
   Бейджи: free — «Бесплатно», new — «Новое», hit — «Хит», pro — «Pro», soon — «Скоро».
   Файл работает и в браузере (window.REZHISSER_PRESETS), и в Node (require) — для тестов. */
(function (root) {
  'use strict';

  var BADGES = {
    free: 'Бесплатно',
    new: 'Новое',
    hit: 'Хит',
    pro: 'Pro',
    soon: 'Скоро',
    available: 'Доступна',
  };

  var MODES = [
    { id: 'image', label: 'Фото → Видео', hint: 'Загрузите фото (JPG, PNG, WEBP) — оно оживёт по вашему описанию.' },
    { id: 'text', label: 'Текст → Видео', hint: 'Опишите сцену словами — фото не нужно.' },
  ];

  // Негативный промт и «сохранить лицо» добавляются сборщиком автоматически.
  var NEGATIVE = 'без искажений лица, без лишних пальцев и деформированных рук, без текста, надписей и водяных знаков, без размытия и артефактов';
  var KEEP_FACE = 'Сохранить точное лицо и черты человека с фото (keep exact face), без изменения внешности, возраста и причёски.';

  // Блоки чипсов. multi: true — можно выбрать несколько (max — предел), иначе один.
  // field — блок синхронизируется с полем брифа (формат кадра / длительность).
  var GROUPS = [
    {
      id: 'scenario',
      title: 'Сценарий применения',
      multi: false,
      chips: [
        { id: 'social', label: 'Соцсети', prompt: 'короткий вирусный ролик для соцсетей', badge: 'hit' },
        { id: 'product', label: 'Товар / реклама', prompt: 'рекламный ролик товара', badge: 'hit' },
        { id: 'realty', label: 'Недвижимость', prompt: 'видеотур по недвижимости' },
        { id: 'education', label: 'Обучение', prompt: 'обучающий ролик' },
        { id: 'presentation', label: 'Презентация', prompt: 'видео для презентации' },
        { id: 'selfie', label: 'Вставь себя в сцену', prompt: 'человек с фото — главный герой сцены', badge: 'new' },
        { id: 'greeting', label: 'Поздравление', prompt: 'видеопоздравление', badge: 'free' },
        { id: 'music', label: 'Музыкальный клип', prompt: 'фрагмент музыкального клипа', badge: 'pro' },
      ],
    },
    {
      id: 'style',
      title: 'Стиль',
      multi: true,
      max: 3,
      chips: [
        { id: 'cinematic', label: 'Кинематограф', prompt: 'кинематографичный стиль, плёночное зерно, глубина резкости', badge: 'hit' },
        { id: 'realism', label: 'Реализм', prompt: 'фотореализм, натуральные текстуры', badge: 'free' },
        { id: 'pixar', label: 'Pixar', prompt: 'стиль 3D-мультфильма Pixar, выразительные персонажи', badge: 'hit' },
        { id: '3d', label: '3D-анимация', prompt: '3D-анимация, мягкие объёмы, рендер высокого качества' },
        { id: 'anime', label: 'Аниме', prompt: 'аниме-стиль, чистый лайн, яркие цвета' },
        { id: 'cartoon', label: 'Мультфильм', prompt: '2D-мультфильм, плоские цвета, обводка' },
        { id: 'cyberpunk', label: 'Киберпанк', prompt: 'киберпанк, неоновый город, дождь, отражения' },
        { id: 'neon', label: 'Неон', prompt: 'неоновое свечение, тёмный фон, яркие контуры', badge: 'new' },
        { id: 'watercolor', label: 'Акварель', prompt: 'акварельная живопись, мягкие разводы, бумажная фактура' },
        { id: 'oil', label: 'Масло', prompt: 'живопись маслом, видимые мазки, насыщенные цвета' },
        { id: 'fantasy', label: 'Фэнтези', prompt: 'фэнтези, магические частицы, эпичный масштаб' },
        { id: 'vhs', label: 'Ретро / VHS', prompt: 'ретро-стиль VHS, шум, сдвиг цветов, 90-е' },
        { id: 'noir', label: 'Нуар', prompt: 'чёрно-белый нуар, жёсткие тени, контраст' },
        { id: 'claymation', label: 'Клеймейшн', prompt: 'пластилиновая анимация, stop-motion' },
        { id: 'comic', label: 'Комикс', prompt: 'стиль комикса, полутона, жирный контур' },
        { id: 'documentary', label: 'Документальный', prompt: 'документальная съёмка, естественный свет, без постановки' },
        { id: 'commercial', label: 'Рекламный', prompt: 'дорогая рекламная съёмка, идеальный свет, чистый фон', badge: 'hit' },
        { id: 'fashion', label: 'Fashion', prompt: 'fashion-съёмка, подиумная подача, стильная цветокоррекция' },
        { id: 'horror', label: 'Хоррор', prompt: 'хоррор, тревожная атмосфера, холодные тени' },
        { id: 'fairytale', label: 'Сказка', prompt: 'сказочная атмосфера, волшебный свет, мягкие цвета' },
        { id: 'minimal', label: 'Минимализм', prompt: 'минимализм, много воздуха, простая композиция' },
        { id: 'vintage', label: 'Винтаж', prompt: 'винтажная плёнка 70-х, тёплые выцветшие цвета' },
        { id: 'lowpoly', label: 'Low poly', prompt: 'low poly 3D, геометричные грани' },
        { id: 'pixel', label: 'Пиксель-арт', prompt: 'пиксель-арт, 16-битная графика' },
        { id: 'paper', label: 'Бумажная аппликация', prompt: 'анимация из вырезанной бумаги, слои' },
        { id: 'sketch', label: 'Карандашный скетч', prompt: 'карандашный скетч, штриховка, живая линия' },
        { id: 'ghibli', label: 'Как у Ghibli', prompt: 'рисованная анимация в духе студии Ghibli, пастельные пейзажи', badge: 'new' },
        { id: 'steampunk', label: 'Стимпанк', prompt: 'стимпанк, латунь, шестерёнки, пар' },
        { id: 'scifi', label: 'Научная фантастика', prompt: 'научная фантастика, футуристичные интерьеры, голограммы' },
        { id: 'luxury', label: 'Люкс', prompt: 'премиальный люкс, золото, мрамор, глянец', badge: 'pro' },
        { id: 'ugc', label: 'UGC / на телефон', prompt: 'съёмка на смартфон от первого лица, живая UGC-подача', badge: 'hit' },
        { id: 'timelapse', label: 'Таймлапс', prompt: 'таймлапс, ускоренное время' },
        { id: 'slowmo', label: 'Слоу-мо', prompt: 'замедленная съёмка, высокая детализация движения' },
      ],
    },
    {
      id: 'aspect',
      title: 'Формат',
      multi: false,
      field: 'aspect',
      chips: [
        { id: '9:16', label: '9:16 TikTok / Reels', prompt: 'вертикальный кадр 9:16', badge: 'hit' },
        { id: '16:9', label: '16:9 YouTube', prompt: 'горизонтальный кадр 16:9' },
        { id: '1:1', label: '1:1 Квадрат', prompt: 'квадратный кадр 1:1' },
        { id: '4:5', label: '4:5 Лента', prompt: 'кадр 4:5 для ленты' },
      ],
    },
    {
      id: 'duration',
      title: 'Длительность',
      multi: false,
      field: 'duration',
      chips: [
        { id: '5', label: '5 с', prompt: '5 секунд', badge: 'free' },
        { id: '8', label: '8 с', prompt: '8 секунд' },
        { id: '10', label: '10 с', prompt: '10 секунд', badge: 'hit' },
        { id: '15', label: '15 с', prompt: '15 секунд', badge: 'pro' },
      ],
    },
    {
      id: 'camera',
      title: 'Движение камеры',
      multi: true,
      max: 2,
      chips: [
        { id: 'push', label: 'Наезд', prompt: 'медленный наезд камеры', badge: 'hit' },
        { id: 'pull', label: 'Отъезд', prompt: 'плавный отъезд камеры' },
        { id: 'pan', label: 'Панорама', prompt: 'горизонтальная панорама' },
        { id: 'orbit', label: 'Облёт', prompt: 'облёт камеры вокруг объекта на 180°', badge: 'new' },
        { id: 'drone', label: 'Дрон', prompt: 'пролёт дрона сверху' },
        { id: 'handheld', label: 'Ручная камера', prompt: 'ручная камера с лёгкой тряской' },
        { id: 'static', label: 'Статичный кадр', prompt: 'статичная камера на штативе', badge: 'free' },
        { id: 'tracking', label: 'Слежение', prompt: 'камера следует за героем' },
      ],
    },
    {
      id: 'light',
      title: 'Освещение и настроение',
      multi: false,
      chips: [
        { id: 'golden', label: 'Золотой час', prompt: 'тёплый свет золотого часа', badge: 'hit' },
        { id: 'studio', label: 'Студийный свет', prompt: 'мягкий студийный свет, софтбоксы' },
        { id: 'daylight', label: 'Дневной свет', prompt: 'естественный дневной свет', badge: 'free' },
        { id: 'night', label: 'Ночь и огни', prompt: 'ночной город, огни и боке' },
        { id: 'dramatic', label: 'Драматичный', prompt: 'контрастный драматичный свет, глубокие тени' },
        { id: 'cozy', label: 'Уютный', prompt: 'тёплый уютный свет ламп' },
        { id: 'neonlight', label: 'Неоновый', prompt: 'цветной неоновый свет, розовый и синий' },
        { id: 'epic', label: 'Эпичный', prompt: 'эпичное настроение, лучи света сквозь дымку', badge: 'pro' },
        { id: 'joyful', label: 'Радостный', prompt: 'яркое радостное настроение, насыщенные цвета' },
        { id: 'calm', label: 'Спокойный', prompt: 'спокойное умиротворённое настроение, пастельные тона' },
      ],
    },
  ];

  // Бренды моделей. «Доступна» — только если сервер настроил профиль с таким
  // названием (/api/config → models: label или providerModel содержит match).
  // Иначе бейдж «Скоро». Добавить модель: допишите строку.
  var MODELS = [
    { id: 'veo', label: 'Google Veo', match: ['veo'], badge: 'pro' },
    { id: 'kling', label: 'Kling', match: ['kling'], badge: 'hit' },
    { id: 'wan', label: 'Wan 2.5', match: ['wan'], badge: 'new' },
    { id: 'hailuo', label: 'Hailuo', match: ['hailuo', 'minimax'] },
    { id: 'pixverse', label: 'Pixverse', match: ['pixverse'] },
    { id: 'luma', label: 'Luma', match: ['luma', 'ray'] },
    { id: 'seedance', label: 'Seedance', match: ['seedance'], badge: 'hit' },
  ];

  /* Шаблоны-заготовки. chips — какие чипсы выставить; body — описание кадра и
     таймлайн по секундам (формат, камера, стиль, свет и негатив добавит сборщик). */
  function t(id, scenario, title, badge, preview, chips, body) {
    return { id: id, scenario: scenario, title: title, badge: badge, preview: preview, chips: chips, body: body };
  }

  var TEMPLATES = [
    // ---- Соцсети
    t('soc-hook', 'social', 'Крючок за 2 секунды', 'hit', 'Резкое начало, которое останавливает ленту.',
      { style: ['cinematic'], aspect: '9:16', duration: '8', camera: ['push'], light: 'joyful' },
      'Герой смотрит прямо в камеру и удивлённо поднимает брови, за ним яркий городской фон. 0–2 с: резкий наезд на лицо героя. 2–5 с: герой показывает рукой в сторону, камера поворачивается за жестом. 5–8 с: в кадре неожиданная развязка — герой улыбается и подмигивает.'),
    t('soc-trend', 'social', 'Трендовый переход', 'new', 'Смена образа через взмах рукой.',
      { style: ['realism'], aspect: '9:16', duration: '8', camera: ['static'], light: 'daylight' },
      'Человек стоит в комнате в домашней одежде. 0–2 с: закрывает объектив ладонью. 2–4 с: ладонь убирается — на герое уже стильный вечерний образ. 4–8 с: уверенная походка к камере, лёгкий разворот.'),
    t('soc-pov', 'social', 'POV: утро блогера', 'free', 'Съёмка от первого лица, живая подача.',
      { style: ['ugc'], aspect: '9:16', duration: '10', camera: ['handheld'], light: 'cozy' },
      'Вид от первого лица: руки готовят кофе на солнечной кухне. 0–3 с: кофе наливается в кружку, пар. 3–6 с: руки берут кружку и подносят к окну с видом на город. 6–10 с: кружка в кадре на фоне рассвета, лёгкое покачивание.'),
    t('soc-meme', 'social', 'Котик-мем', 'hit', 'Смешная сцена с питомцем.',
      { style: ['pixar'], aspect: '9:16', duration: '5', camera: ['push'], light: 'joyful' },
      'Пушистый рыжий кот сидит за ноутбуком в очках. 0–2 с: кот сосредоточенно печатает лапами. 2–5 с: кот поворачивается к камере и возмущённо смотрит, как будто его отвлекли.'),
    t('soc-before', 'social', 'До / После', null, 'Сравнение результата в одном кадре.',
      { style: ['realism'], aspect: '9:16', duration: '8', camera: ['pan'], light: 'studio' },
      'Комната в беспорядке превращается в уютный чистый интерьер. 0–3 с: общий план — беспорядок. 3–5 с: камера панорамирует, вещи сами расставляются по местам. 5–8 с: финальный план — чистая светлая комната.'),

    // ---- Товар / реклама
    t('prod-hero', 'product', 'Товар-герой на подиуме', 'hit', 'Дорогая предметная съёмка товара.',
      { style: ['commercial'], aspect: '9:16', duration: '8', camera: ['orbit'], light: 'studio' },
      'Товар стоит на вращающемся глянцевом подиуме на чистом фоне. 0–2 с: макро-детали фактуры и логотипа. 2–5 с: облёт камеры вокруг товара, блики скользят по поверхности. 5–8 с: товар в центре кадра, свободное место сверху под надпись.'),
    t('prod-splash', 'product', 'Всплеск и капли', 'pro', 'Напиток или косметика в брызгах воды.',
      { style: ['commercial', 'slowmo'], aspect: '9:16', duration: '5', camera: ['static'], light: 'dramatic' },
      'Бутылка на тёмном фоне, сверху падают капли воды. 0–2 с: капля в замедлении касается крышки. 2–5 с: всплеск воды вокруг бутылки, брызги застывают в воздухе, продукт ярко подсвечен.'),
    t('prod-unbox', 'product', 'Распаковка', 'free', 'Руки открывают коробку — эффект «вау».',
      { style: ['ugc'], aspect: '9:16', duration: '10', camera: ['handheld'], light: 'daylight' },
      'Руки на светлом столе держат фирменную коробку. 0–3 с: руки открывают крышку. 3–6 с: достают товар и поворачивают к камере. 6–10 с: товар крупно в руке, видны детали и качество материала.'),
    t('prod-lifestyle', 'product', 'Товар в жизни', null, 'Человек пользуется товаром в красивой локации.',
      { style: ['cinematic'], aspect: '16:9', duration: '10', camera: ['tracking'], light: 'golden' },
      'Девушка в парке пользуется товаром и улыбается. 0–3 с: общий план, золотой час. 3–7 с: камера следует за героиней, товар в руке в фокусе. 7–10 с: крупный план товара на фоне размытого заката.'),
    t('prod-photo', 'product', 'Оживить фото товара', 'new', 'Фото товара начинает двигаться.',
      { style: ['commercial'], aspect: '1:1', duration: '5', camera: ['push'], light: 'studio' },
      'Товар с загруженного фото, сохранить форму, цвет и логотип без изменений. 0–2 с: лёгкий наезд, на фоне мягко двигаются блики. 2–5 с: вокруг товара появляются лёгкие частицы света, товар остаётся неподвижным и резким.'),

    // ---- Недвижимость
    t('re-tour', 'realty', 'Видеотур по квартире', 'hit', 'Плавный проход по комнатам.',
      { style: ['realism'], aspect: '16:9', duration: '10', camera: ['tracking'], light: 'daylight' },
      'Светлая квартира с современным ремонтом. 0–3 с: камера входит из прихожей в гостиную. 3–7 с: плавный проход мимо дивана к панорамному окну. 7–10 с: вид из окна на город.'),
    t('re-drone', 'realty', 'Дом с дрона', 'pro', 'Облёт дома и участка сверху.',
      { style: ['cinematic'], aspect: '16:9', duration: '10', camera: ['drone'], light: 'golden' },
      'Загородный дом с газоном и бассейном. 0–3 с: дрон поднимается над деревьями. 3–7 с: облёт дома по кругу, видна крыша и терраса. 7–10 с: финальный план дома на фоне заката.'),
    t('re-photo', 'realty', 'Оживить фото комнаты', 'new', 'Статичное фото интерьера становится видео.',
      { style: ['realism'], aspect: '16:9', duration: '5', camera: ['push'], light: 'daylight' },
      'Интерьер с загруженного фото, сохранить мебель и планировку без изменений. 0–2 с: медленный наезд в глубину комнаты. 2–5 с: колышутся шторы, по полу скользит солнечный свет.'),
    t('re-night', 'realty', 'Вечерний фасад', null, 'ЖК в огнях вечером.',
      { style: ['cinematic'], aspect: '9:16', duration: '8', camera: ['pull'], light: 'night' },
      'Современный жилой комплекс вечером, в окнах загорается свет. 0–3 с: крупный план входной группы. 3–8 с: камера отъезжает и поднимается, открывая весь фасад.'),
    t('re-cozy', 'realty', 'Уютная спальня', 'free', 'Атмосферный кадр для объявления.',
      { style: ['minimal'], aspect: '4:5', duration: '5', camera: ['pan'], light: 'cozy' },
      'Спальня в светлых тонах, мягкий плед на кровати. 0–2 с: панорама от окна к кровати. 2–5 с: тёплый свет ночника, лёгкое движение занавески.'),

    // ---- Обучение
    t('edu-explain', 'education', 'Объяснение на доске', 'free', 'Преподаватель рисует схему.',
      { style: ['realism'], aspect: '16:9', duration: '10', camera: ['static'], light: 'studio' },
      'Преподаватель у белой доски рисует простую схему. 0–3 с: общий план, преподаватель поворачивается к камере. 3–7 с: рука рисует стрелки и блоки. 7–10 с: преподаватель указывает на итоговую схему и кивает.'),
    t('edu-3d', 'education', '3D-модель процесса', 'pro', 'Наглядная анимация устройства или процесса.',
      { style: ['3d'], aspect: '16:9', duration: '10', camera: ['orbit'], light: 'studio' },
      'Полупрозрачная 3D-модель механизма на тёмном фоне. 0–3 с: модель целиком. 3–7 с: облёт, детали разъезжаются в стороны (взрыв-схема). 7–10 с: детали собираются обратно.'),
    t('edu-character', 'education', 'Мульт-ведущий', 'hit', 'Дружелюбный персонаж объясняет тему.',
      { style: ['pixar'], aspect: '9:16', duration: '8', camera: ['push'], light: 'joyful' },
      'Милый мультяшный робот-учитель в классе. 0–3 с: робот машет рукой. 3–8 с: робот показывает на парящую рядом иконку книги, глаза-экраны радостно мигают.'),
    t('edu-history', 'education', 'Оживший исторический кадр', 'new', 'Старое фото начинает двигаться.',
      { style: ['vintage'], aspect: '4:5', duration: '5', camera: ['push'], light: 'calm' },
      'Сцена со старой фотографии, сохранить людей и детали без изменений. 0–2 с: лёгкий наезд, по фото идёт плёночное зерно. 2–5 с: люди на фото чуть двигаются — моргают, поворачивают голову.'),

    // ---- Презентация
    t('pres-intro', 'presentation', 'Интро компании', 'hit', 'Логотип-заставка и офис.',
      { style: ['commercial'], aspect: '16:9', duration: '8', camera: ['drone'], light: 'golden' },
      'Современный бизнес-центр из стекла. 0–3 с: пролёт дрона к зданию. 3–6 с: камера влетает в светлый офис с командой. 6–8 с: чистый финальный кадр с местом под логотип.'),
    t('pres-data', 'presentation', 'Графики в движении', null, 'Абстрактная визуализация роста.',
      { style: ['3d', 'minimal'], aspect: '16:9', duration: '5', camera: ['push'], light: 'neonlight' },
      'Абстрактные светящиеся столбцы диаграммы на тёмном фоне. 0–2 с: столбцы вырастают снизу вверх. 2–5 с: камера наезжает на самый высокий столбец, вокруг вспыхивают частицы.'),
    t('pres-team', 'presentation', 'Команда за работой', 'free', 'Живые кадры офиса.',
      { style: ['documentary'], aspect: '16:9', duration: '10', camera: ['tracking'], light: 'daylight' },
      'Команда обсуждает проект за столом. 0–4 с: камера скользит вдоль стола. 4–7 с: крупный план рук над ноутбуком. 7–10 с: коллеги смеются и дают пять.'),
    t('pres-product', 'presentation', 'Слайд с продуктом', 'pro', 'Продукт эффектно появляется на сцене.',
      { style: ['scifi'], aspect: '16:9', duration: '8', camera: ['orbit'], light: 'dramatic' },
      'Тёмная сцена, луч света. 0–3 с: из тьмы проявляется продукт. 3–8 с: облёт продукта, вокруг вспыхивают голографические подписи без текста.'),

    // ---- Вставь себя в сцену
    t('self-hero', 'selfie', 'Я — герой блокбастера', 'hit', 'Вы в эпичной киносцене.',
      { style: ['cinematic'], aspect: '9:16', duration: '8', camera: ['pull'], light: 'epic' },
      'Человек с фото в кожаной куртке идёт навстречу камере на фоне взрыва. 0–2 с: крупный план лица, решительный взгляд. 2–5 с: камера отъезжает, за спиной вспышка. 5–8 с: герой поправляет очки и уходит из кадра.'),
    t('self-space', 'selfie', 'Я в космосе', 'new', 'Вы в скафандре на орбите.',
      { style: ['scifi'], aspect: '9:16', duration: '8', camera: ['orbit'], light: 'dramatic' },
      'Человек с фото в скафандре с открытым шлемом парит на орбите Земли. 0–3 с: крупный план лица за стеклом шлема. 3–8 с: облёт камеры, за спиной сияет Земля.'),
    t('self-anime', 'selfie', 'Я в аниме', 'hit', 'Вы — персонаж аниме.',
      { style: ['anime'], aspect: '9:16', duration: '5', camera: ['push'], light: 'joyful' },
      'Человек с фото в виде аниме-персонажа на школьной крыше, ветер развевает волосы. 0–2 с: общий план. 2–5 с: наезд на улыбающееся лицо, вокруг летят лепестки сакуры.'),
    t('self-runway', 'selfie', 'Я на подиуме', 'pro', 'Модный показ с вашим участием.',
      { style: ['fashion'], aspect: '9:16', duration: '8', camera: ['tracking'], light: 'studio' },
      'Человек с фото идёт по подиуму в дизайнерском костюме. 0–3 с: камера движется перед героем. 3–6 с: вспышки фотографов. 6–8 с: поза в конце подиума.'),
    t('self-fairy', 'selfie', 'Я в сказке', 'free', 'Вы в волшебном лесу.',
      { style: ['fairytale'], aspect: '9:16', duration: '8', camera: ['pan'], light: 'golden' },
      'Человек с фото в волшебном лесу со светлячками. 0–3 с: панорама по лесу к герою. 3–8 с: герой протягивает руку, на ладонь садится светящаяся бабочка.'),

    // ---- Поздравление
    t('greet-bday', 'greeting', 'С днём рождения', 'hit', 'Торт, свечи и конфетти.',
      { style: ['pixar'], aspect: '9:16', duration: '8', camera: ['push'], light: 'cozy' },
      'Праздничный стол, торт со свечами. 0–3 с: наезд на торт, свечи мерцают. 3–6 с: свечи задуваются, сверху сыплется конфетти. 6–8 с: вокруг взлетают воздушные шары.'),
    t('greet-ny', 'greeting', 'С Новым годом', 'new', 'Ёлка, снег и салют.',
      { style: ['fairytale'], aspect: '9:16', duration: '10', camera: ['pull'], light: 'night' },
      'Заснеженная площадь с нарядной ёлкой. 0–3 с: крупный план игрушки на ёлке. 3–7 с: камера отъезжает, падает снег. 7–10 с: в небе вспыхивает салют.'),
    t('greet-photo', 'greeting', 'Оживить фото близкого', 'free', 'Человек на фото улыбается и машет.',
      { style: ['realism'], aspect: '4:5', duration: '5', camera: ['static'], light: 'cozy' },
      'Человек с загруженного фото. 0–2 с: мягко моргает и улыбается. 2–5 с: машет рукой в камеру, на фоне медленно падают блёстки.'),
    t('greet-flowers', 'greeting', 'Букет для мамы', null, 'Распускающиеся цветы.',
      { style: ['watercolor'], aspect: '1:1', duration: '8', camera: ['push'], light: 'calm' },
      'Букет пионов в вазе у окна. 0–4 с: бутоны медленно распускаются (таймлапс). 4–8 с: наезд, лепестки слегка колышутся, мягкий свет.'),
    t('greet-wedding', 'greeting', 'Свадебное приглашение', 'pro', 'Романтичная сцена для молодожёнов.',
      { style: ['cinematic'], aspect: '9:16', duration: '10', camera: ['orbit'], light: 'golden' },
      'Пара на берегу моря держится за руки. 0–4 с: облёт пары. 4–7 с: крупный план рук с кольцами. 7–10 с: пара смотрит на закат.'),

    // ---- Музыкальный клип
    t('mus-neon', 'music', 'Неоновый трек', 'hit', 'Исполнитель в неоновых огнях.',
      { style: ['neon', 'cyberpunk'], aspect: '9:16', duration: '8', camera: ['orbit'], light: 'neonlight' },
      'Исполнитель в тёмной студии в неоновых лучах. 0–2 с: силуэт в контровом свете. 2–5 с: облёт, свет пульсирует в ритм. 5–8 с: крупный план лица, отражения неона.'),
    t('mus-vhs', 'music', 'Ретро-клип 90-х', 'new', 'Атмосфера старой кассеты.',
      { style: ['vhs'], aspect: '4:5', duration: '8', camera: ['handheld'], light: 'night' },
      'Компания друзей танцует на парковке у старой машины. 0–3 с: ручная камера среди танцующих. 3–8 с: крупные планы, шум VHS, сдвиг цветов.'),
    t('mus-concert', 'music', 'Концерт', 'pro', 'Сцена, толпа и прожекторы.',
      { style: ['cinematic'], aspect: '16:9', duration: '10', camera: ['drone'], light: 'epic' },
      'Большая концертная сцена, тысячи зрителей. 0–4 с: пролёт над толпой к сцене. 4–7 с: исполнитель поднимает руку. 7–10 с: вспышка прожекторов и конфетти.'),
    t('mus-lyric', 'music', 'Лирика под дождём', 'free', 'Спокойный медленный кадр.',
      { style: ['noir'], aspect: '9:16', duration: '8', camera: ['static'], light: 'calm' },
      'Человек стоит под дождём под фонарём. 0–4 с: капли падают в замедлении. 4–8 с: человек поднимает лицо к небу и закрывает глаза.'),
    t('mus-anime', 'music', 'Аниме-опенинг', 'hit', 'Динамичная заставка в стиле аниме.',
      { style: ['anime'], aspect: '16:9', duration: '10', camera: ['tracking'], light: 'joyful' },
      'Герой бежит по крышам города на закате. 0–3 с: камера следует сбоку. 3–7 с: прыжок между крышами в замедлении. 7–10 с: герой стоит на краю, за спиной огромное солнце.'),
  ];

  function findGroup(id) {
    for (var i = 0; i < GROUPS.length; i += 1) if (GROUPS[i].id === id) return GROUPS[i];
    return null;
  }

  function chipPrompts(groupId, selected) {
    var group = findGroup(groupId);
    var ids = selected[groupId];
    if (!group || ids === undefined || ids === null || ids === '') return [];
    var list = Array.isArray(ids) ? ids : [ids];
    return group.chips
      .filter(function (c) { return list.indexOf(c.id) !== -1; })
      .map(function (c) { return c.prompt; });
  }

  function sentence(text) {
    var s = String(text || '').trim();
    if (!s) return '';
    return /[.!?…]$/.test(s) ? s : s + '.';
  }

  /* Сборка итогового промта.
     selected: { scenario: 'social', style: ['cinematic'], aspect: '9:16', duration: '8', camera: [...], light: 'golden' }
     opts: { mode: 'image'|'text', text: 'текст пользователя' }
     Возвращает { prompt, negative, full } — prompt уходит в генерацию, full — для предпросмотра и копирования. */
  function compose(selected, opts) {
    selected = selected || {};
    opts = opts || {};
    var lines = [];
    var head = chipPrompts('aspect', selected).concat(chipPrompts('duration', selected));
    var camera = chipPrompts('camera', selected);
    var first = [];
    if (head.length) first.push('Формат: ' + head.join(', '));
    if (camera.length) first.push('Камера: ' + camera.join(', '));
    if (first.length) lines.push(sentence(first.join('. ')));

    var scenario = chipPrompts('scenario', selected);
    var text = String(opts.text || '').trim();
    var scene = [];
    if (scenario.length) scene.push(scenario[0].charAt(0).toUpperCase() + scenario[0].slice(1));
    if (text) scene.push(text);
    if (scene.length) lines.push('Кадр: ' + sentence(scene.join('. ')));

    var style = chipPrompts('style', selected);
    var light = chipPrompts('light', selected);
    var look = [];
    if (style.length) look.push('Стиль: ' + style.join(', '));
    if (light.length) look.push('Свет: ' + light.join(', '));
    if (look.length) lines.push(sentence(look.join('. ')));

    if (opts.mode === 'image' || selected.scenario === 'selfie') lines.push(KEEP_FACE);

    var prompt = lines.join('\n');
    var negative = NEGATIVE;
    return { prompt: prompt, negative: negative, full: prompt + (prompt ? '\n' : '') + 'Негатив: ' + negative + '.' };
  }

  function templatesFor(scenario) {
    return TEMPLATES.filter(function (tpl) { return tpl.scenario === scenario; });
  }

  // Какие бренды реально доступны: сопоставление с профилями сервера.
  function modelAvailability(serverModels) {
    var list = (serverModels || []).filter(function (m) { return m && m.paid; });
    return MODELS.map(function (brand) {
      var profile = null;
      list.some(function (m) {
        var hay = ((m.label || '') + ' ' + (m.providerModel || '')).toLowerCase();
        var hit = brand.match.some(function (word) { return new RegExp('(^|[^a-z])' + word).test(hay); });
        if (hit) profile = m;
        return hit;
      });
      return { id: brand.id, label: brand.label, badge: brand.badge || null, available: Boolean(profile), profileId: profile ? profile.id : null };
    });
  }

  // Возможности выбранной модели (из /api/config → models[].capabilities).
  // «Авто» — включено всё, что умеет хоть одна модель выбранного режима.
  function capabilityState(serverModels, modelId, tier) {
    var pool = (serverModels || []).filter(function (m) {
      return m && m.capabilities && (modelId && modelId !== 'auto' ? m.id === modelId : tier === 'paid' ? m.paid : !m.paid);
    });
    return pool.reduce(function (acc, m) {
      return {
        supportsI2V: acc.supportsI2V || Boolean(m.capabilities.supportsI2V),
        supportsCameraControl: acc.supportsCameraControl || Boolean(m.capabilities.supportsCameraControl),
        maxImages: Math.max(acc.maxImages, Number(m.capabilities.maxImages) || 0),
      };
    }, { supportsI2V: false, supportsCameraControl: false, maxImages: 0 });
  }

  // Доступен ли элемент с data-capability / data-min-images при этих возможностях.
  function capabilityAllows(caps, capability, minImages) {
    if (capability && !caps[capability]) return false;
    if (minImages && (caps.maxImages || 0) < minImages) return false;
    return true;
  }

  // Какая группа чипсов зависит от какой возможности модели.
  var GROUP_CAPABILITY = { camera: 'supportsCameraControl' };

  // Чипсы отдельными полями для тела запроса.
  function structuredChips(selected, caps) {
    var camera = (selected.camera || [])[0] || null;
    return {
      cameraChip: camera && (!caps || caps.supportsCameraControl) ? camera : null,
      styleChips: (selected.style || []).slice(0, 3),
      lightChip: selected.light || null,
    };
  }

  var api = {
    BADGES: BADGES,
    GROUP_CAPABILITY: GROUP_CAPABILITY,
    capabilityState: capabilityState,
    capabilityAllows: capabilityAllows,
    structuredChips: structuredChips,
    MODES: MODES,
    GROUPS: GROUPS,
    MODELS: MODELS,
    TEMPLATES: TEMPLATES,
    NEGATIVE: NEGATIVE,
    KEEP_FACE: KEEP_FACE,
    findGroup: findGroup,
    compose: compose,
    templatesFor: templatesFor,
    modelAvailability: modelAvailability,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.REZHISSER_PRESETS = api;
})(typeof window !== 'undefined' ? window : this);
