/* Режиссёр — клиент. Без зависимостей. Все пользовательские строки выводятся
   только через textContent / DOM API (никакого innerHTML). Никаких секретов:
   ключ беты отправляется на сервер один раз и не сохраняется. */
(function () {
  'use strict';

  var HISTORY_KEY = 'rezhisser.history.v1';
  var REQUEST_TIMEOUT_MS = 20000;
  var POLL_INTERVAL_MS = 4000;
  var POLL_MAX_MS = 20 * 60 * 1000;

  var STATUS_LABELS = {
    queued: 'В очереди',
    processing: 'Идёт рендер',
    succeeded: 'Готово',
    failed: 'Ошибка',
  };

  var ERROR_MESSAGES = {
    product_required: 'Укажите, что рекламируем.',
    rate_limit_exceeded: 'Слишком много запросов. Подождите немного и повторите.',
    auth_required: 'Нужен вход в закрытую бету.',
    csrf_failed: 'Сессия устарела. Обновите страницу и войдите снова.',
    paid_generation_locked: 'Платная генерация закрыта на сервере.',
    invalid_access_key: 'Неверный ключ доступа.',
    too_many_login_attempts: 'Слишком много попыток входа. Попробуйте позже.',
    access_control_not_configured: 'Вход в бету на сервере не настроен.',
    provider_busy: 'Сейчас уже идёт платная генерация. Попробуйте через минуту.',
    quote_expired: 'Оценка устарела — запросите новую.',
    quote_mismatch: 'Бриф изменился после оценки — запросите новую.',
    payload_too_large: 'Слишком большой запрос (вероятно, фото).',
    job_not_found: 'Задание не найдено: сервер перезапускался, а хранилище на бесплатном тарифе не сохраняется.',
  };

  var state = {
    config: null,
    session: { authenticated: false, csrfToken: null },
    plan: null,
    selection: null,
    image: null,
    image2: null,
    chips: null,
    quote: null,
    idempotencyKey: null,
    stale: false,
    aspectTouched: false,
    pollTimer: null,
    pollJobId: null,
    ps: {
      mode: 'image',
      selected: { scenario: 'social', style: ['cinematic'], aspect: '9:16', duration: '10', camera: [], light: null },
    },
  };

  var PRESETS = window.REZHISSER_PRESETS || null;

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === null || value === undefined || value === false) return;
        if (key === 'text') node.textContent = String(value);
        else if (key === 'className') node.className = value;
        else if (key === 'dataset') Object.keys(value).forEach(function (k) { node.dataset[k] = value[k]; });
        else if (key.indexOf('on') === 0 && typeof value === 'function') node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value === true ? '' : String(value));
      });
    }
    (children || []).forEach(function (child) {
      if (child === null || child === undefined || child === false) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function show(node, visible) {
    node.hidden = !visible;
  }

  function setBusy(button, busy) {
    button.disabled = Boolean(busy);
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  function showError(node, message) {
    if (!message) {
      node.textContent = '';
      show(node, false);
      return;
    }
    node.textContent = message;
    show(node, true);
  }

  function formatUsd(value) {
    return '$' + Number(value).toFixed(2);
  }

  function isHttpsUrl(value) {
    if (typeof value !== 'string') return false;
    try {
      return new URL(value).protocol === 'https:';
    } catch (e) {
      return false;
    }
  }

  function randomKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    var bytes = new Uint8Array(16);
    window.crypto.getRandomValues(bytes);
    return Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  function errorText(data, status) {
    var message = '';
    if (data && data.message) message = data.message;
    else if (data && data.error && ERROR_MESSAGES[data.error]) message = ERROR_MESSAGES[data.error];
    else if (status >= 500) message = 'Сервер ответил ошибкой (' + status + '). Попробуйте ещё раз.';
    else message = 'Не получилось выполнить запрос' + (data && data.error ? ' (' + data.error + ')' : '') + '.';
    if (data && data.missing && data.missing.length) message += ' Не задано: ' + data.missing.join(', ') + '.';
    return message;
  }

  // fetch wrapper: same-origin only, timeout, JSON in/out, CSRF header.
  function api(path, options) {
    options = options || {};
    var controller = new AbortController();
    var timer = setTimeout(function () { controller.abort(); }, options.timeoutMs || REQUEST_TIMEOUT_MS);
    var headers = { Accept: 'application/json' };
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (options.csrf && state.session.csrfToken) headers['X-CSRF-Token'] = state.session.csrfToken;
    return fetch(path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () { return null; })
          .then(function (data) {
            return { ok: res.ok, status: res.status, data: data, retryAfter: Number(res.headers.get('Retry-After')) || 0 };
          });
      })
      .catch(function (error) {
        var timedOut = error && error.name === 'AbortError';
        var err = new Error(
          timedOut
            ? 'Сервер не ответил вовремя. На бесплатном тарифе Render сервис «просыпается» до минуты — попробуйте ещё раз.'
            : 'Нет связи с сервером. Проверьте интернет и попробуйте снова.',
        );
        err.network = true;
        throw err;
      })
      .finally(function () { clearTimeout(timer); });
  }

  /* ---------------- Config & session ---------------- */

  function loadConfig() {
    showError($('global-error-text'), '');
    show($('global-error'), false);
    return api('/api/config')
      .then(function (res) {
        if (!res.ok) throw new Error(errorText(res.data, res.status));
        state.config = res.data;
        state.session.authenticated = Boolean(res.data.auth && res.data.auth.authenticated);
        populateForm(res.data.options);
        return state.session.authenticated ? refreshSession() : null;
      })
      .then(function () {
        renderModeBadge();
        renderModels();
        renderPromptModels();
        syncChipsFromForm();
        applyCapabilities();
      })
      .catch(function (error) {
        $('global-error-text').textContent = 'Не удалось загрузить настройки. ' + error.message;
        show($('global-error'), true);
      });
  }

  function refreshSession() {
    return api('/api/session').then(function (res) {
      if (res.ok && res.data && res.data.authenticated) {
        state.session = { authenticated: true, csrfToken: res.data.csrfToken, spend: res.data.spend };
      } else {
        state.session = { authenticated: false, csrfToken: null };
      }
    });
  }

  function paidAvailable() {
    return Boolean(state.config && state.config.paid && state.config.paid.available && state.session.authenticated);
  }

  function renderModeBadge() {
    var badge = $('mode-badge');
    var note = $('honesty-note');
    var paid = paidAvailable();
    badge.dataset.mode = paid ? 'paid' : 'demo';
    badge.textContent = paid ? 'Бета: доступна платная генерация (с подтверждением)' : 'Провайдер не настроен';
    note.dataset.mode = paid ? 'paid' : 'demo';
    clear(note);
    if (paid) {
      note.appendChild(el('strong', { text: 'Внимание: платная генерация включена. ' }));
      note.appendChild(document.createTextNode('Режим «Настоящее видео» обращается к внешнему провайдеру и тратит деньги. Перед каждым запуском вы увидите оценку и подтвердите её.'));
    } else {
      note.appendChild(document.createTextNode('Раскадровка строится по правилам, без нейросети. Видео не имитируется: если провайдер не настроен, сервис перечисляет, какие ключи не заданы.'));
      var missing = [];
      var integrations = state.config && state.config.integrations;
      if (integrations) {
        ['replicate', 'seedance'].forEach(function (name) {
          var item = integrations[name];
          if (item && item.missing) missing = missing.concat(item.missing);
        });
      }
      if (missing.length) note.appendChild(document.createTextNode(' Не задано: ' + missing.join(', ') + '.'));
    }

    show($('beta-chip'), state.session.authenticated);
    show($('logout-btn'), state.session.authenticated);
    show($('login-btn'), !state.session.authenticated);

    var paidRadio = $('tier-paid');
    paidRadio.disabled = !paid;
    if (!paid && paidRadio.checked) document.querySelector('input[name="tier"][value="demo"]').checked = true;
    var reason = $('tier-paid-reason');
    if (paid) {
      reason.textContent = 'Платно · только с подтверждением';
    } else if (state.config && state.config.paid && !state.config.paid.available) {
      var first = state.config.paid.reasons && state.config.paid.reasons[0];
      reason.textContent = 'Закрыто: ' + (first ? first.message : 'сервер не настроен');
    } else {
      reason.textContent = 'Закрыто: войдите в бету';
    }
  }

  /* ---------------- Form ---------------- */

  function populateForm(options) {
    fillSelect($('f-goal'), options.goals, 'awareness');
    fillSelect($('f-platform'), options.platforms, 'reels');
    fillSelect($('f-voice'), options.voices, 'none');
    fillSelect(
      $('f-aspect'),
      options.aspects.map(function (a) { return { value: a, label: aspectLabel(a) }; }),
      '9:16',
    );

    var durations = $('f-duration');
    Array.prototype.slice.call(durations.querySelectorAll('.chip')).forEach(function (n) { n.remove(); });
    options.durations.forEach(function (d) {
      durations.appendChild(
        el('label', { className: 'chip' }, [
          el('input', { type: 'radio', name: 'duration', value: String(d), checked: d === 10 }),
          el('span', { text: d + ' сек' }),
        ]),
      );
    });

    var moods = $('f-mood');
    clear(moods);
    options.moods.forEach(function (m, index) {
      moods.appendChild(
        el('label', { className: 'mood', dataset: { mood: m.value } }, [
          el('input', { type: 'radio', name: 'mood', value: m.value, checked: index === 0 }),
          el('span', { text: m.label }),
        ]),
      );
    });

    $('f-product').maxLength = options.limits.product;
  }

  function aspectLabel(aspect) {
    return {
      '9:16': '9:16 — вертикальный',
      '16:9': '16:9 — горизонтальный',
      '1:1': '1:1 — квадрат',
      '4:5': '4:5 — лента',
    }[aspect] || aspect;
  }

  function fillSelect(select, items, selected) {
    clear(select);
    items.forEach(function (item) {
      select.appendChild(el('option', { value: item.value, text: item.label, selected: item.value === selected }));
    });
  }

  function currentTier() {
    var checked = document.querySelector('input[name="tier"]:checked');
    return checked ? checked.value : 'demo';
  }

  function renderModels() {
    if (!state.config) return;
    var select = $('f-model');
    var previous = select.value;
    var tier = currentTier();
    clear(select);
    select.appendChild(el('option', { value: 'auto', text: 'Авто — режиссёр выберет сам' }));
    state.config.models
      .filter(function (m) { return tier === 'paid' ? m.paid : !m.paid; })
      .forEach(function (m) {
        var suffix = m.paid
          ? typeof m.estimatedCostUsd === 'number'
            ? ' · ~' + formatUsd(m.estimatedCostUsd)
            : ''
          : ' · без генерации';
        select.appendChild(el('option', { value: m.id, text: m.label + ' — ' + m.kindLabel + suffix }));
      });
    if (Array.prototype.some.call(select.options, function (o) { return o.value === previous; })) select.value = previous;
  }

  function readBrief() {
    var form = $('brief-form');
    var data = new FormData(form);
    var brief = {
      product: String(data.get('product') || ''),
      offer: String(data.get('offer') || ''),
      audience: String(data.get('audience') || ''),
      goal: String(data.get('goal') || ''),
      platform: String(data.get('platform') || ''),
      aspect: String(data.get('aspect') || ''),
      duration: Number(data.get('duration') || 10),
      mood: String(data.get('mood') || ''),
      voice: String(data.get('voice') || ''),
      cta: String(data.get('cta') || ''),
      notes: String(data.get('notes') || ''),
    };
    var composed = composedPrompt();
    if (composed && $('f-description').value.trim()) {
      brief.description = composed.prompt;
      brief.negative = composed.negative;
    }
    // Чипсы ещё и отдельными полями: сервер превращает их в нативные
    // параметры модели (camera_control, суффикс стиля/света).
    var chips = PRESETS ? PRESETS.structuredChips(state.ps.selected, currentCapabilities()) : {};
    brief.cameraChip = chips.cameraChip || null;
    brief.styleChips = chips.styleChips || [];
    brief.lightChip = chips.lightChip || null;
    return brief;
  }

  // Отделяет структурированные чипсы от текстовых полей брифа.
  function splitChips(brief) {
    var chips = { cameraChip: brief.cameraChip, styleChips: brief.styleChips, lightChip: brief.lightChip };
    delete brief.cameraChip;
    delete brief.styleChips;
    delete brief.lightChip;
    return chips;
  }

  /* ---------------- Model capabilities ---------------- */

  function currentCapabilities() {
    if (!PRESETS || !state.config) return { supportsI2V: true, supportsCameraControl: true, maxImages: 2 };
    return PRESETS.capabilityState(state.config.models, $('f-model').value, currentTier());
  }

  // Затемняет чипсы и слоты, которые выбранная модель не поддерживает.
  function applyCapabilities() {
    if (!PRESETS || !state.config) return;
    var caps = currentCapabilities();
    var off = [];
    Array.prototype.forEach.call(document.querySelectorAll('[data-capability]'), function (node) {
      var allowed = PRESETS.capabilityAllows(caps, node.dataset.capability, Number(node.dataset.minImages) || 0);
      node.classList.toggle('is-unsupported', !allowed);
      if (allowed) node.removeAttribute('aria-disabled');
      else node.setAttribute('aria-disabled', 'true');
      if (!allowed && node.classList.contains('ps-group')) off.push('движение камеры');
      if (!allowed && node.id === 'slot-reference') off.push('фото-референс');
    });
    var hint = $('capability-hint');
    hint.textContent = off.length ? 'Выбранная модель не поддерживает: ' + off.join(', ') + '. Эти настройки затемнены и не отправляются.' : '';
    show(hint, off.length > 0);
    renderFinalPrompt();
  }

  function sendableImages() {
    if (!state.image || state.ps.mode !== 'image') return [];
    var list = [state.image.dataUrl];
    if (state.image2 && currentCapabilities().maxImages >= 2) list.push(state.image2.dataUrl);
    return list;
  }

  function fillExample() {
    $('f-product').value = 'Холодный кофе «Утро» в банке';
    $('f-offer').value = 'Без сахара, бодрит на 4 часа';
    $('f-audience').value = 'Студенты и айтишники 20–30 лет';
    $('f-goal').value = 'launch';
    $('f-platform').value = 'reels';
    $('f-aspect').value = '9:16';
    $('f-voice').value = 'ironic';
    $('f-cta').value = 'Попробуйте первым';
    $('f-notes').value = 'Логотип в финальном кадре';
    var mood = document.querySelector('input[name="mood"][value="energetic"]');
    if (mood) mood.checked = true;
    var dur = document.querySelector('input[name="duration"][value="10"]');
    if (dur) dur.checked = true;
    $('f-product').setAttribute('aria-invalid', 'false');
    syncChipsFromForm();
    markStale();
    $('f-product').focus();
  }

  function markStale() {
    if (!state.plan) return;
    state.stale = true;
    resetQuote();
    $('demo-render-btn').disabled = true;
    $('quote-btn').disabled = true;
    showError($('render-error'), 'Бриф изменён — нажмите «Собрать раскадровку» ещё раз, чтобы обновить план перед рендером.');
  }

  /* ---------------- Image ---------------- */

  function loadImageElement(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('Не удалось прочитать изображение.'));
      };
      img.src = url;
    });
  }

  function dataUrlBytes(dataUrl) {
    var base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    return Math.floor((base64.length * 3) / 4) - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0);
  }

  // Downscales/compresses to JPEG until it fits the server limit.
  function compressImage(img, maxBytes) {
    var side = 1280;
    var quality = 0.86;
    for (var attempt = 0; attempt < 12; attempt += 1) {
      var scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      var dataUrl = canvas.toDataURL('image/jpeg', quality);
      var bytes = dataUrlBytes(dataUrl);
      if (bytes <= maxBytes) return { dataUrl: dataUrl, bytes: bytes, width: canvas.width, height: canvas.height };
      if (quality > 0.6) quality -= 0.1;
      else side = Math.round(side * 0.8);
    }
    throw new Error('Не удалось уменьшить фото до допустимого размера.');
  }

  var IMAGE_SLOTS = {
    image: { input: 'f-image', preview: 'image-preview', img: 'image-preview-img', meta: 'image-preview-meta' },
    image2: { input: 'f-image2', preview: 'image2-preview', img: 'image2-preview-img', meta: 'image2-preview-meta' },
  };

  function onImageChange(event) {
    loadSlotImage(event, 'image');
  }

  function onImage2Change(event) {
    loadSlotImage(event, 'image2');
  }

  function loadSlotImage(event, key) {
    var slot = IMAGE_SLOTS[key];
    var file = event.target.files && event.target.files[0];
    showError($('form-error'), '');
    if (!file) return;
    if (['image/png', 'image/jpeg', 'image/webp'].indexOf(file.type) === -1) {
      showError($('form-error'), 'Нужна картинка PNG, JPEG или WebP.');
      event.target.value = '';
      return;
    }
    if (file.size > 25 * 1024 * 1024) {
      showError($('form-error'), 'Файл слишком большой (больше 25 МБ).');
      event.target.value = '';
      return;
    }
    var maxBytes = (state.config && state.config.limits.imageMaxBytes) || 262144;
    loadImageElement(file)
      .then(function (img) {
        var picture = compressImage(img, maxBytes);
        state[key] = picture;
        $(slot.img).src = picture.dataUrl;
        $(slot.meta).textContent =
          picture.width + '×' + picture.height + ' · ' + Math.round(picture.bytes / 1024) + ' КБ (сжато для отправки)';
        show($(slot.preview), true);
        markStale();
      })
      .catch(function (error) {
        state[key] = null;
        showError($('form-error'), error.message);
      })
      .finally(function () {
        event.target.value = '';
      });
  }

  function removeSlotImage(key) {
    var slot = IMAGE_SLOTS[key];
    state[key] = null;
    $(slot.img).removeAttribute('src');
    show($(slot.preview), false);
    markStale();
    $(slot.input).focus();
  }

  function removeImage() {
    removeSlotImage('image');
  }

  function removeImage2() {
    removeSlotImage('image2');
  }

  /* ---------------- Plan ---------------- */

  function requestPlan(event) {
    event.preventDefault();
    var brief = readBrief();
    var chips = splitChips(brief);
    showError($('form-error'), '');
    if (!brief.product.trim() && !brief.description) {
      $('f-product').setAttribute('aria-invalid', 'true');
      showError($('form-error'), 'Опишите видео или укажите, что рекламируем.');
      $('f-product').focus();
      return;
    }
    $('f-product').setAttribute('aria-invalid', 'false');
    var button = $('plan-btn');
    setBusy(button, true);
    $('plan').setAttribute('aria-busy', 'true');
    show($('plan-empty'), false);
    show($('plan-body'), false);
    show($('plan-loading'), true);

    api('/api/director/plan', {
      method: 'POST',
      body: { brief: brief, tier: currentTier(), modelId: $('f-model').value, hasImage: sendableImages().length > 0, imageCount: sendableImages().length },
    })
      .then(function (res) {
        if (!res.ok) {
          show($('plan-empty'), !state.plan);
          show($('plan-body'), Boolean(state.plan));
          var message = errorText(res.data, res.status);
          if (res.data && res.data.details && res.data.details.rejected) {
            message += ' ' + res.data.details.rejected.map(function (r) { return r.label + ': ' + r.reason; }).join(' ');
          }
          showError($('form-error'), message);
          return;
        }
        state.plan = res.data.plan;
        state.selection = res.data.selection;
        state.chips = chips;
        state.stale = false;
        renderPlan();
        var heading = $('plan-title');
        heading.setAttribute('tabindex', '-1');
        if (window.matchMedia('(max-width: 1059px)').matches) heading.focus();
      })
      .catch(function (error) {
        show($('plan-empty'), !state.plan);
        show($('plan-body'), Boolean(state.plan));
        showError($('form-error'), error.message);
      })
      .finally(function () {
        setBusy(button, false);
        show($('plan-loading'), false);
        $('plan').setAttribute('aria-busy', 'false');
      });
  }

  function kvList(container, rows) {
    clear(container);
    rows.forEach(function (row) {
      container.appendChild(el('dt', { text: row[0] }));
      container.appendChild(el('dd', { text: row[1] }));
    });
  }

  function renderPlan() {
    var plan = state.plan;
    show($('plan-body'), true);
    show($('plan-empty'), false);
    show($('engine-badge'), true);
    $('plan-hook').textContent = plan.hook;
    $('plan-cta').textContent = plan.cta;

    var cb = plan.creativeBrief;
    kvList($('plan-creative'), [
      ['Задача', cb.objective],
      ['Площадка', cb.platform],
      ['Формат', cb.format],
      ['Аудитория', cb.audience],
      ['Ключевое сообщение', cb.keyMessage],
      ['Тон', cb.tone],
      ['Обязательно', cb.mandatory],
    ]);
    var vd = plan.visualDirection;
    kvList($('plan-visual'), [
      ['Настроение', vd.mood],
      ['Палитра', vd.palette],
      ['Свет', vd.lighting],
      ['Камера', vd.camera],
      ['Ритм', vd.pacing],
      ['Типографика', vd.typography],
    ]);

    var shots = $('plan-shots');
    clear(shots);
    plan.shots.forEach(function (shot) {
      shots.appendChild(
        el('li', { className: 'shot' }, [
          el('div', { className: 'shot-frame', dataset: { ar: plan.brief.aspect }, 'aria-hidden': 'true', text: String(shot.n) }),
          el('span', { className: 'shot-time', text: formatTime(shot.start) + ' – ' + formatTime(shot.end) }),
          el('span', { className: 'shot-title', text: 'Кадр ' + shot.n + ' · ' + shot.title }),
          el('p', { className: 'shot-visual', text: shot.visual }),
          shot.onScreenText ? el('p', { className: 'shot-text', text: shot.onScreenText }) : null,
          el('p', { text: 'Звук: ' + shot.audio }),
        ]),
      );
    });

    renderSelection();

    $('plan-prompt').textContent = plan.modelPrompt;
    var notes = $('plan-notes');
    clear(notes);
    plan.notes.forEach(function (n) { notes.appendChild(el('li', { text: n })); });
    $('plan-disclaimer').textContent = plan.disclaimer;

    var paid = Boolean(state.selection && state.selection.model.paid);
    show($('render-demo'), !paid);
    show($('render-paid'), paid);
    $('demo-render-btn').disabled = false;
    $('quote-btn').disabled = false;
    resetQuote();
    showError($('render-error'), '');
  }

  function formatTime(seconds) {
    var s = Number(seconds);
    return '0:' + (s < 10 ? '0' : '') + s.toFixed(s % 1 ? 1 : 0);
  }

  function renderSelection() {
    var card = $('selection-card');
    clear(card);
    var sel = state.selection;
    var model = sel.model;
    card.appendChild(
      el('div', { className: 'selection-head' }, [
        el('strong', { text: model.label }),
          el('span', { className: 'badge ' + (model.paid ? 'badge-paid' : 'badge-demo'), text: model.paid ? 'Платно' : 'Без генерации' }),
        el('span', { className: 'badge badge-kind', text: model.kindLabel }),
        el('span', { className: 'badge badge-kind', text: sel.mode === 'auto' ? 'Выбрано автоматически' : 'Выбрано вручную' }),
      ]),
    );
    if (model.description) card.appendChild(el('p', { className: 'hint', text: model.description }));
    var list = el('ul');
    sel.rationale.forEach(function (line) { list.appendChild(el('li', { text: line })); });
    card.appendChild(list);
    if (model.paid) {
      var estimateText =
        typeof sel.estimateUsd === 'number'
          ? 'Оценка оператора: ~' + formatUsd(sel.estimateUsd) + ' за клип ' + sel.clipDuration + ' сек' +
            (model.priceVerifiedAt ? ' (цена проверена ' + model.priceVerifiedAt + ')' : '') + '. Точную сумму определяет провайдер.'
          : 'Оценка стоимости для этой модели не задана — платный запуск невозможен.';
      card.appendChild(el('p', { text: estimateText }));
      if (model.providerModel) card.appendChild(el('p', { className: 'hint', text: 'Модель провайдера: ' + model.providerModel }));
    }
    if (sel.rejected && sel.rejected.length) {
      var details = el('details', null, [el('summary', { text: 'Почему не другие модели (' + sel.rejected.length + ')' })]);
      var ul = el('ul');
      sel.rejected.forEach(function (r) { ul.appendChild(el('li', { text: r.label + ': ' + r.reason })); });
      details.appendChild(ul);
      card.appendChild(details);
    }
  }

  function copyPrompt() {
    var text = state.plan ? state.plan.modelPrompt : '';
    var button = $('copy-prompt');
    var done = function (ok) {
      button.textContent = ok ? 'Скопировано ✓' : 'Выделите текст и скопируйте вручную';
      setTimeout(function () { button.textContent = 'Скопировать промпт'; }, 2500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); });
    } else {
      done(false);
    }
  }

  /* ---------------- Rendering jobs ---------------- */

  function jobRequestBody(extra) {
    var body = { brief: state.plan.brief, modelId: state.selection.model.id, tier: state.selection.model.paid ? 'paid' : 'demo' };
    var images = sendableImages();
    if (images.length) body.images = images;
    var chips = state.chips || {};
    if (chips.cameraChip && state.selection.model.capabilities && state.selection.model.capabilities.supportsCameraControl) body.cameraChip = chips.cameraChip;
    if (chips.styleChips && chips.styleChips.length) body.styleChips = chips.styleChips;
    if (chips.lightChip) body.lightChip = chips.lightChip;
    Object.keys(extra || {}).forEach(function (k) { body[k] = extra[k]; });
    return body;
  }

  function startDemo() {
    if (!state.plan || state.stale) return;
    var button = $('demo-render-btn');
    setBusy(button, true);
    showError($('render-error'), '');
    api('/api/jobs', { method: 'POST', body: jobRequestBody() })
      .then(function (res) {
        if (!res.ok) {
          showError($('render-error'), errorText(res.data, res.status));
          return;
        }
        onJobCreated(res.data.job);
      })
      .catch(function (error) { showError($('render-error'), error.message); })
      .finally(function () { setBusy(button, false); });
  }

  function resetQuote() {
    state.quote = null;
    state.idempotencyKey = null;
    show($('quote'), false);
    $('quote-confirm').checked = false;
    $('paid-render-btn').disabled = true;
  }

  function requestQuote() {
    if (!state.plan || state.stale) return;
    var button = $('quote-btn');
    setBusy(button, true);
    resetQuote();
    showError($('render-error'), '');
    api('/api/quotes', { method: 'POST', csrf: true, body: jobRequestBody() })
      .then(function (res) {
        if (!res.ok) {
          showError($('render-error'), errorText(res.data, res.status));
          return;
        }
        state.quote = res.data.quote;
        state.idempotencyKey = randomKey();
        renderQuote(res.data);
      })
      .catch(function (error) { showError($('render-error'), error.message); })
      .finally(function () { setBusy(button, false); });
  }

  function renderQuote(data) {
    var quote = data.quote;
    $('quote-price').textContent = '~' + formatUsd(quote.estimateUsd) + ' за клип ' + quote.clipDuration + ' сек';
    var expires = new Date(quote.expiresAt);
    $('quote-meta').textContent =
      'Оценка оператора' + (quote.priceVerifiedAt ? ', цена проверена ' + quote.priceVerifiedAt : '') +
      '. Действует до ' + expires.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }) + '.';
    var warnings = $('quote-warnings');
    clear(warnings);
    quote.warnings.forEach(function (w) { warnings.appendChild(el('li', { text: w })); });
    var s = data.spend;
    $('quote-budget').textContent =
      'Остаток на сегодня: ' + formatUsd(s.remainingTodayUsd) + ' из ' + formatUsd(s.dailyBudgetUsd) +
      ' · генераций сегодня осталось: ' + s.remainingJobsToday + ' · всего осталось: ' + s.remainingTotalJobs +
      '. Счётчики сбрасываются при перезапуске сервера без постоянного диска.';
    show($('quote'), true);
    $('quote-confirm').focus();
  }

  function startPaid() {
    if (!state.quote || !$('quote-confirm').checked || state.stale) return;
    var button = $('paid-render-btn');
    setBusy(button, true);
    showError($('render-error'), '');
    api('/api/jobs', {
      method: 'POST',
      csrf: true,
      body: jobRequestBody({ quoteId: state.quote.id, confirmPaid: true, idempotencyKey: state.idempotencyKey }),
    })
      .then(function (res) {
        if (!res.ok) {
          showError($('render-error'), errorText(res.data, res.status));
          setBusy(button, false);
          return;
        }
        onJobCreated(res.data.job);
        resetQuote();
        setBusy(button, false);
        button.disabled = true;
      })
      .catch(function (error) {
        // Keep the same idempotency key: retrying cannot start a second paid job.
        showError($('render-error'), error.message + ' Повторное нажатие безопасно: второй платный запуск не создастся.');
        setBusy(button, false);
      });
  }

  function onJobCreated(job) {
    addHistory(job);
    renderJob(job);
    startPolling(job.id);
    $('jobs').scrollIntoView({ block: 'start' });
  }

  function renderJob(job) {
    var box = $('job-current');
    clear(box);
    show(box, true);
    var title = (job.brief && job.brief.product) || job.prompt || 'Ролик';
    box.appendChild(
      el('div', { className: 'job-head' }, [
        el('strong', { text: title }),
        job.simulated
          ? el('span', { className: 'badge badge-demo', text: 'Демо · видео не создавалось' })
          : el('span', { className: 'badge badge-real', text: 'Настоящая генерация · платно' }),
        el('span', { className: 'badge badge-kind', text: STATUS_LABELS[job.status] || job.status }),
      ]),
    );
    if (job.modelLabel) {
      box.appendChild(el('p', { className: 'job-meta', text: 'Модель: ' + job.modelLabel + (job.clipDuration ? ' · клип ' + job.clipDuration + ' сек' : '') }));
    }
    if (job.status === 'queued' || job.status === 'processing') {
      var pct = Math.max(0, Math.min(100, Number(job.progress) || 0));
      var bar = el('div', {
        className: 'progress',
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
        'aria-valuenow': String(pct),
        'aria-label': 'Прогресс рендера',
      }, [el('div', { className: 'progress-bar' })]);
      bar.firstChild.style.width = pct + '%';
      box.appendChild(bar);
      box.appendChild(
        el('p', {
          className: 'job-meta',
          text: job.simulated
            ? 'Имитация процесса: ' + pct + '%. Настоящего видео не будет.'
            : 'Провайдер генерирует видео. Это может занять несколько минут; не закрывайте вкладку.',
        }),
      );
    }
    if (job.status === 'succeeded') {
      var result = job.result || {};
      var realUrl = !job.simulated && job.realVideoGeneration && result.simulated === false && isHttpsUrl(result.videoUrl);
      if (realUrl) {
        var video = el('video', { controls: true, playsinline: true, preload: 'metadata' });
        video.src = result.videoUrl;
        box.appendChild(
          el('div', { className: 'job-result real' }, [
            video,
            el('a', { className: 'btn btn-secondary', href: result.videoUrl, target: '_blank', rel: 'noopener noreferrer', download: '', text: 'Скачать видео' }),
            el('p', { className: 'job-meta', text: 'Ссылка провайдера может быть временной — скачайте файл сразу.' }),
          ]),
        );
      } else {
        box.appendChild(
          el('div', { className: 'job-result simulated' }, [
            el('strong', { text: 'Это была демонстрация: видео не создавалось.' }),
            el('p', { text: 'Раскадровка и промпт готовы — их можно использовать вручную. Настоящая генерация доступна только в закрытой бете.' }),
          ]),
        );
      }
    }
    if (job.status === 'failed') {
      var err = job.error || {};
      box.appendChild(
        el('div', { className: 'job-result failed' }, [
          el('strong', { text: 'Рендер не удался.' }),
          el('p', { text: (err.message || 'Неизвестная ошибка') + (err.code ? ' (' + err.code + ')' : '') }),
          !job.simulated
            ? el('p', { text: 'Провайдер мог списать оплату за начатую генерацию. Проверьте панель Replicate.' })
            : null,
        ]),
      );
    }
  }

  function startPolling(id) {
    stopPolling();
    state.pollJobId = id;
    var started = Date.now();
    var failures = 0;
    var tick = function () {
      if (state.pollJobId !== id) return;
      api('/api/jobs/' + encodeURIComponent(id), { timeoutMs: 15000 })
        .then(function (res) {
          if (state.pollJobId !== id) return;
          if (res.status === 429) {
            schedule(Math.max(POLL_INTERVAL_MS, res.retryAfter * 1000));
            return;
          }
          if (!res.ok) {
            renderJobMessage(errorText(res.data, res.status));
            updateHistory(id, { status: 'unknown' });
            return;
          }
          failures = 0;
          var job = res.data.job;
          renderJob(job);
          updateHistory(id, { status: job.status });
          if (job.status === 'succeeded' || job.status === 'failed') return;
          if (Date.now() - started > POLL_MAX_MS) {
            renderJobMessage('Статус не обновлялся слишком долго. Откройте задание из истории позже.');
            return;
          }
          schedule(POLL_INTERVAL_MS);
        })
        .catch(function (error) {
          failures += 1;
          if (failures >= 5) {
            renderJobMessage(error.message);
            return;
          }
          schedule(POLL_INTERVAL_MS * failures);
        });
    };
    var schedule = function (ms) {
      state.pollTimer = setTimeout(tick, ms);
    };
    schedule(1200);
  }

  function stopPolling() {
    if (state.pollTimer) clearTimeout(state.pollTimer);
    state.pollTimer = null;
    state.pollJobId = null;
  }

  function renderJobMessage(message) {
    var box = $('job-current');
    show(box, true);
    box.appendChild(el('p', { className: 'form-error', role: 'alert', text: message }));
  }

  /* ---------------- History (this browser only) ---------------- */

  function readHistory() {
    try {
      var list = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      return Array.isArray(list) ? list.filter(function (h) { return h && typeof h.id === 'string'; }).slice(0, 20) : [];
    } catch (e) {
      return [];
    }
  }

  function writeHistory(list) {
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, 20)));
    } catch (e) {
      /* storage may be unavailable (private mode) */
    }
    renderHistory();
  }

  function addHistory(job) {
    var list = readHistory().filter(function (h) { return h.id !== job.id; });
    list.unshift({
      id: job.id,
      title: (job.brief && job.brief.product) || job.prompt || 'Ролик',
      simulated: Boolean(job.simulated),
      status: job.status,
      createdAt: job.createdAt,
    });
    writeHistory(list);
  }

  function updateHistory(id, patch) {
    var list = readHistory();
    var changed = false;
    list.forEach(function (h) {
      if (h.id === id && h.status !== patch.status) {
        h.status = patch.status;
        changed = true;
      }
    });
    if (changed) writeHistory(list);
  }

  function renderHistory() {
    var list = readHistory();
    var ul = $('history');
    clear(ul);
    show($('history-empty'), list.length === 0);
    show($('clear-history'), list.length > 0);
    list.forEach(function (h) {
      var created = h.createdAt ? new Date(h.createdAt) : null;
      ul.appendChild(
        el('li', null, [
          el('span', { className: 'h-title', text: h.title }),
          el('span', { className: 'badge ' + (h.simulated ? 'badge-demo' : 'badge-real'), text: h.simulated ? 'Демо' : 'Настоящее' }),
          el('span', { className: 'badge badge-kind', text: STATUS_LABELS[h.status] || 'Неизвестно' }),
          created && !isNaN(created.getTime())
            ? el('time', { datetime: created.toISOString(), text: created.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) })
            : null,
          el('button', {
            type: 'button',
            className: 'btn btn-small',
            text: 'Открыть',
            'aria-label': 'Открыть рендер: ' + h.title,
            onclick: function () { openJob(h.id); },
          }),
        ]),
      );
    });
  }

  function openJob(id) {
    api('/api/jobs/' + encodeURIComponent(id))
      .then(function (res) {
        if (!res.ok) {
          var box = $('job-current');
          clear(box);
          renderJobMessage(errorText(res.data, res.status));
          if (res.status === 404) updateHistory(id, { status: 'unknown' });
          return;
        }
        renderJob(res.data.job);
        var status = res.data.job.status;
        updateHistory(id, { status: status });
        if (status === 'queued' || status === 'processing') startPolling(id);
      })
      .catch(function (error) { renderJobMessage(error.message); });
  }

  /* ---------------- Login ---------------- */

  function openLogin() {
    var dialog = $('login-dialog');
    showError($('login-error'), '');
    $('login-key').value = '';
    if (state.config && state.config.auth && !state.config.auth.configured) {
      showError($('login-error'), 'Вход в бету на этом сервере не настроен (нет BETA_ACCESS_KEY).');
    }
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    $('login-key').focus();
  }

  function closeLogin() {
    var dialog = $('login-dialog');
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
    $('login-btn').focus();
  }

  function submitLogin(event) {
    event.preventDefault();
    var input = $('login-key');
    var key = input.value;
    if (!key) {
      showError($('login-error'), 'Введите ключ.');
      return;
    }
    var button = $('login-submit');
    setBusy(button, true);
    api('/api/session', { method: 'POST', body: { accessKey: key } })
      .then(function (res) {
        input.value = '';
        if (!res.ok) {
          showError($('login-error'), errorText(res.data, res.status));
          return;
        }
        state.session = { authenticated: true, csrfToken: res.data.csrfToken, spend: res.data.spend };
        closeLogin();
        return loadConfig();
      })
      .catch(function (error) { showError($('login-error'), error.message); })
      .finally(function () { setBusy(button, false); });
  }

  function logout() {
    api('/api/session', { method: 'DELETE', csrf: true })
      .catch(function () { return null; })
      .then(function () {
        state.session = { authenticated: false, csrfToken: null };
        return loadConfig();
      })
      .then(function () {
        if (state.selection && state.selection.model.paid) markStale();
      });
  }

  /* ---------------- Prompt studio (чипсы, шаблоны, бейджи) ---------------- */

  function badgeNode(key) {
    if (!key || !PRESETS || !PRESETS.BADGES[key]) return null;
    return el('span', { className: 'ps-badge ps-badge-' + key, text: PRESETS.BADGES[key] });
  }

  function isSelected(group, chipId) {
    var value = state.ps.selected[group.id];
    return group.multi ? (value || []).indexOf(chipId) !== -1 : value === chipId;
  }

  function composedPrompt() {
    if (!PRESETS) return null;
    var selected = state.ps.selected;
    // Затемнённые чипсы не попадают и в текст промта.
    if (!currentCapabilities().supportsCameraControl && (selected.camera || []).length) {
      selected = Object.assign({}, selected, { camera: [] });
    }
    return PRESETS.compose(selected, { mode: state.ps.mode, text: $('f-description').value });
  }

  function renderModes() {
    var box = $('ps-modes');
    clear(box);
    PRESETS.MODES.forEach(function (mode) {
      var active = state.ps.mode === mode.id;
      box.appendChild(
        el('button', {
          type: 'button',
          className: 'ps-mode' + (active ? ' is-active' : ''),
          role: 'radio',
          'aria-checked': active ? 'true' : 'false',
          dataset: { mode: mode.id },
          text: mode.label,
          onclick: function () { setMode(mode.id); },
        }),
      );
      if (active) $('ps-mode-hint').textContent = mode.hint;
    });
    show($('ps-upload'), state.ps.mode === 'image');
  }

  function setMode(mode) {
    state.ps.mode = mode;
    renderModes();
    renderFinalPrompt();
    markStale();
  }

  function renderGroups() {
    var box = $('ps-groups');
    clear(box);
    PRESETS.GROUPS.forEach(function (group) {
      var chips = el('div', { className: 'ps-chips', role: 'group', 'aria-label': group.title });
      group.chips.forEach(function (chip) {
        var on = isSelected(group, chip.id);
        chips.appendChild(
          el('button', {
            type: 'button',
            className: 'ps-chip' + (on ? ' is-active' : ''),
            'aria-pressed': on ? 'true' : 'false',
            dataset: capabilityData({ group: group.id, chip: chip.id }, group.id),
            onclick: function () { toggleChip(group.id, chip.id); },
          }, [el('span', { text: chip.label }), badgeNode(chip.badge)]),
        );
      });
      var title = group.title + (group.multi ? ' · можно несколько' + (group.max ? ' (до ' + group.max + ')' : '') : '');
      box.appendChild(el('div', { className: 'ps-group', dataset: capabilityData({ group: group.id }, group.id) }, [el('h3', { className: 'ps-title', text: title }), chips]));
    });
    applyCapabilities();
  }

  function capabilityData(data, groupId) {
    var capability = PRESETS.GROUP_CAPABILITY[groupId];
    if (capability) data.capability = capability;
    return data;
  }

  function toggleChip(groupId, chipId) {
    var group = PRESETS.findGroup(groupId);
    var sel = state.ps.selected;
    if (group.multi) {
      var list = (sel[groupId] || []).slice();
      var at = list.indexOf(chipId);
      if (at !== -1) list.splice(at, 1);
      else {
        list.push(chipId);
        if (group.max && list.length > group.max) list.shift();
      }
      sel[groupId] = list;
    } else {
      // Формат и длительность всегда выбраны; остальное можно снять повторным кликом.
      sel[groupId] = sel[groupId] === chipId && !group.field ? null : chipId;
    }
    if (group.field) syncFormFromChip(group.field, sel[groupId]);
    renderGroups();
    if (groupId === 'scenario') renderTemplates();
    renderFinalPrompt();
    markStale();
  }

  function syncFormFromChip(field, value) {
    if (field === 'aspect' && value) {
      $('f-aspect').value = value;
      state.aspectTouched = true;
    }
    if (field === 'duration' && value) {
      var radio = document.querySelector('input[name="duration"][value="' + value + '"]');
      if (radio) radio.checked = true;
    }
  }

  function syncChipsFromForm() {
    if (!PRESETS) return;
    var aspect = $('f-aspect').value;
    var duration = document.querySelector('input[name="duration"]:checked');
    var sel = state.ps.selected;
    var changed = false;
    if (aspect && sel.aspect !== aspect) { sel.aspect = aspect; changed = true; }
    if (duration && sel.duration !== duration.value) {
      var known = PRESETS.findGroup('duration').chips.some(function (c) { return c.id === duration.value; });
      sel.duration = known ? duration.value : null;
      changed = true;
    }
    if (changed) {
      renderGroups();
      renderFinalPrompt();
    }
  }

  function renderTemplates() {
    var box = $('ps-templates');
    clear(box);
    var scenario = state.ps.selected.scenario;
    var group = PRESETS.findGroup('scenario');
    var chip = group.chips.find(function (c) { return c.id === scenario; });
    $('ps-templates-title').textContent = 'Готовые шаблоны' + (chip ? ' · ' + chip.label : ' · выберите сценарий');
    if (!scenario) return;
    PRESETS.templatesFor(scenario).forEach(function (tpl) {
      box.appendChild(
        el('button', {
          type: 'button',
          className: 'ps-template template-card',
          dataset: { template: tpl.id },
          onclick: function () { hidePreview(true); applyTemplate(tpl); },
          onmouseenter: function (event) { schedulePreview(tpl, event.currentTarget); },
          onmouseleave: scheduleHidePreview,
        }, [
          el('span', { className: 'ps-template-head' }, [el('strong', { text: tpl.title }), badgeNode(tpl.badge)]),
          el('span', { className: 'ps-template-preview', text: tpl.preview }),
          el('span', { className: 'ps-template-body', text: tpl.body }),
        ]),
      );
    });
  }

  function applyTemplate(tpl) {
    var sel = state.ps.selected;
    sel.scenario = tpl.scenario;
    Object.keys(tpl.chips).forEach(function (groupId) {
      var value = tpl.chips[groupId];
      sel[groupId] = Array.isArray(value) ? value.slice() : value;
      var group = PRESETS.findGroup(groupId);
      if (group && group.field) syncFormFromChip(group.field, sel[groupId]);
    });
    $('f-description').value = tpl.body;
    if (!$('f-product').value.trim()) $('f-product').value = tpl.title;
    renderGroups();
    renderTemplates();
    renderFinalPrompt();
    markStale();
    $('f-description').focus();
  }

  function renderPromptModels() {
    if (!PRESETS) return;
    var box = $('ps-models');
    clear(box);
    var models = state.config ? state.config.models : [];
    PRESETS.modelAvailability(models).forEach(function (brand) {
      box.appendChild(
        el('button', {
          type: 'button',
          className: 'ps-chip ps-model' + (brand.available ? '' : ' is-soon'),
          disabled: !brand.available,
          dataset: { model: brand.id },
          title: brand.available ? 'Выбрать эту модель' : 'Модель ещё не подключена на сервере',
          onclick: function () { pickBrandModel(brand); },
        }, [
          el('span', { text: brand.label }),
          badgeNode(brand.available ? 'available' : 'soon'),
          brand.available ? badgeNode(brand.badge) : null,
        ]),
      );
    });
  }

  function pickBrandModel(brand) {
    if (!brand.available) return;
    var paidRadio = $('tier-paid');
    if (paidRadio.disabled) {
      showError($('form-error'), 'Модель «' + brand.label + '» настроена, но платная генерация закрыта: войдите в бету.');
      return;
    }
    paidRadio.checked = true;
    renderModels();
    $('f-model').value = brand.profileId;
    applyCapabilities();
    showError($('form-error'), '');
    markStale();
  }

  function renderFinalPrompt() {
    var composed = composedPrompt();
    $('ps-final').textContent = composed ? composed.full : '';
  }

  function copyFinalPrompt() {
    var composed = composedPrompt();
    var button = $('ps-copy');
    var done = function (ok) {
      button.textContent = ok ? 'Скопировано ✓' : 'Выделите текст и скопируйте вручную';
      setTimeout(function () { button.textContent = 'Скопировать'; }, 2500);
    };
    if (composed && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(composed.full).then(function () { done(true); }, function () { done(false); });
    } else {
      done(false);
    }
  }

  /* ---------------- Предпросмотр шаблона (модалка по наведению) ---------------- */

  var PREVIEW_SHOW_MS = 400;
  var PREVIEW_HIDE_MS = 200;
  var PREVIEW_GAP = 12;
  var preview = { tpl: null, card: null, showTimer: null, hideTimer: null };

  // «0–2 с: ...» → шаги сцены; текст до первой метки — описание кадра.
  function splitTimeline(body) {
    var parts = String(body || '').split(/(\d+(?:[.,]\d+)?–\d+(?:[.,]\d+)?\s*с:)/);
    var steps = [];
    for (var i = 1; i < parts.length; i += 2) {
      steps.push({ time: parts[i].replace(/:$/, ''), text: (parts[i + 1] || '').trim() });
    }
    return { intro: parts[0].trim(), steps: steps };
  }

  function templateTags(tpl) {
    var tags = [];
    var all = [['scenario', tpl.scenario]].concat(Object.keys(tpl.chips).map(function (g) { return [g, tpl.chips[g]]; }));
    all.forEach(function (pair) {
      var group = PRESETS.findGroup(pair[0]);
      if (!group) return;
      [].concat(pair[1]).forEach(function (id) {
        var chip = group.chips.find(function (c) { return c.id === id; });
        if (chip) tags.push(chip.label);
      });
    });
    return tags;
  }

  function templateComposite(tpl) {
    var selected = { scenario: tpl.scenario };
    Object.keys(tpl.chips).forEach(function (g) {
      var v = tpl.chips[g];
      selected[g] = Array.isArray(v) ? v.slice() : v;
    });
    return PRESETS.compose(selected, { mode: state.ps.mode, text: tpl.body }).full;
  }

  function fillPreview(tpl) {
    $('tp-title').textContent = tpl.title;
    var badge = $('tp-badge');
    clear(badge);
    var b = badgeNode(tpl.badge);
    if (b) badge.appendChild(b);
    var tags = $('tp-tags');
    clear(tags);
    templateTags(tpl).forEach(function (label) { tags.appendChild(el('li', { className: 'tp-tag', text: label })); });
    $('tp-prompt').textContent = templateComposite(tpl);
    var timeline = splitTimeline(tpl.body);
    var list = $('tp-timeline');
    clear(list);
    timeline.steps.forEach(function (step) {
      list.appendChild(el('li', null, [el('span', { className: 'tp-time', text: step.time }), el('span', { text: step.text })]));
    });
    show($('tp-timeline-wrap'), timeline.steps.length > 0);
  }

  // Справа от карточки, иначе слева; если нет места ни там, ни там — по центру экрана.
  function positionPreview(card) {
    var modal = $('template-preview-modal');
    var rect = card.getBoundingClientRect();
    var vw = document.documentElement.clientWidth;
    var vh = document.documentElement.clientHeight;
    var w = modal.offsetWidth;
    var h = modal.offsetHeight;
    var left;
    var top;
    var centered = false;
    if (rect.right + PREVIEW_GAP + w <= vw - 8) left = rect.right + PREVIEW_GAP;
    else if (rect.left - PREVIEW_GAP - w >= 8) left = rect.left - PREVIEW_GAP - w;
    else centered = true;
    if (centered) {
      left = Math.max(8, (vw - w) / 2);
      top = Math.max(8, (vh - h) / 2);
    } else {
      top = Math.min(Math.max(8, rect.top), Math.max(8, vh - h - 8));
    }
    modal.classList.toggle('is-centered', centered);
    modal.style.left = Math.round(left) + 'px';
    modal.style.top = Math.round(top) + 'px';
  }

  function schedulePreview(tpl, card) {
    clearTimeout(preview.hideTimer);
    clearTimeout(preview.showTimer);
    if (preview.tpl === tpl && !$('template-preview-modal').hidden) return;
    preview.showTimer = setTimeout(function () { openPreview(tpl, card); }, PREVIEW_SHOW_MS);
  }

  function openPreview(tpl, card) {
    var modal = $('template-preview-modal');
    preview.tpl = tpl;
    preview.card = card;
    fillPreview(tpl);
    modal.classList.remove('is-open');
    show(modal, true);
    positionPreview(card);
    // Следующий кадр — чтобы сработал CSS-переход появления.
    window.requestAnimationFrame(function () { modal.classList.add('is-open'); });
  }

  function scheduleHidePreview() {
    clearTimeout(preview.showTimer);
    clearTimeout(preview.hideTimer);
    preview.hideTimer = setTimeout(function () { hidePreview(true); }, PREVIEW_HIDE_MS);
  }

  function hidePreview() {
    clearTimeout(preview.showTimer);
    clearTimeout(preview.hideTimer);
    var modal = $('template-preview-modal');
    modal.classList.remove('is-open');
    show(modal, false);
    preview.tpl = null;
    preview.card = null;
  }

  function initTemplatePreview() {
    var modal = $('template-preview-modal');
    // Мышь перешла с карточки на модалку — не закрываем.
    modal.addEventListener('mouseenter', function () { clearTimeout(preview.hideTimer); });
    modal.addEventListener('mouseleave', scheduleHidePreview);
    $('tp-select').addEventListener('click', function () {
      var tpl = preview.tpl;
      hidePreview();
      if (tpl) applyTemplate(tpl);
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && !modal.hidden) hidePreview();
    });
    document.addEventListener('mousedown', function (event) {
      if (modal.hidden) return;
      if (modal.contains(event.target)) return;
      if (preview.card && preview.card.contains(event.target)) return;
      hidePreview();
    });
    // capture: ловим и прокрутку внутренних панелей (бриф скроллится отдельно), не только окна.
    document.addEventListener('scroll', function (event) {
      if (!modal.hidden && !modal.contains(event.target)) hidePreview();
    }, { capture: true, passive: true });
    window.addEventListener('resize', function () { if (!modal.hidden) hidePreview(); });
  }

  function initPromptStudio() {
    if (!PRESETS) {
      show($('ps-studio'), false);
      return;
    }
    renderModes();
    renderGroups();
    renderTemplates();
    renderPromptModels();
    renderFinalPrompt();
    $('f-description').addEventListener('input', renderFinalPrompt);
    $('ps-copy').addEventListener('click', copyFinalPrompt);
    initTemplatePreview();
  }

  /* ---------------- Wiring ---------------- */

  function init() {
    $('brief-form').addEventListener('submit', requestPlan);
    $('brief-form').addEventListener('input', function (event) {
      if (event.target.id === 'f-aspect') state.aspectTouched = true;
      if (event.target.name === 'tier') renderModels();
      if (event.target.id !== 'f-image' && event.target.id !== 'f-image2') markStale();
    });
    $('brief-form').addEventListener('change', function (event) {
      if (event.target.name === 'tier') {
        renderModels();
        markStale();
      }
      if (event.target.id === 'f-aspect') state.aspectTouched = true;
      if (event.target.id === 'f-platform' && !state.aspectTouched && state.config) {
        var platform = state.config.options.platforms.find(function (p) { return p.value === event.target.value; });
        if (platform) $('f-aspect').value = platform.aspect;
      }
      if (event.target.id === 'f-aspect' || event.target.id === 'f-platform' || event.target.name === 'duration') syncChipsFromForm();
      if (event.target.id === 'f-model' || event.target.name === 'tier') applyCapabilities();
    });
    $('example-btn').addEventListener('click', fillExample);
    $('f-image').addEventListener('change', onImageChange);
    $('image-remove').addEventListener('click', removeImage);
    $('f-image2').addEventListener('change', onImage2Change);
    $('image2-remove').addEventListener('click', removeImage2);
    $('copy-prompt').addEventListener('click', copyPrompt);
    $('demo-render-btn').addEventListener('click', startDemo);
    $('quote-btn').addEventListener('click', requestQuote);
    $('quote-confirm').addEventListener('change', function (event) {
      $('paid-render-btn').disabled = !event.target.checked || !state.quote;
    });
    $('paid-render-btn').addEventListener('click', startPaid);
    $('login-btn').addEventListener('click', openLogin);
    $('login-cancel').addEventListener('click', closeLogin);
    $('login-form').addEventListener('submit', submitLogin);
    $('logout-btn').addEventListener('click', logout);
    $('global-retry').addEventListener('click', loadConfig);
    $('clear-history').addEventListener('click', function () {
      writeHistory([]);
      show($('job-current'), false);
      stopPolling();
    });
    initPromptStudio();
    renderHistory();
    loadConfig();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
