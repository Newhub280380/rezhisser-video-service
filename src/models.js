'use strict';

// Server-side model catalog and router.
//
// Users only ever send a profile id (or "auto"). Every provider model name,
// input field mapping, fixed input and price estimate comes from this file or
// from operator configuration (VIDEO_MODEL_PROFILES_JSON / REPLICATE_MODEL).

const crypto = require('node:crypto');
const { ASPECTS, DURATIONS } = require('./director.js');

const KINDS = {
  'text-to-video': 'Текст → видео',
  'image-to-video': 'Фото продукта → видео',
};

const TAG_LABELS = {
  cinematic: 'кинематографичность',
  product: 'продуктовая съёмка',
  dynamic: 'динамика',
  people: 'люди и эмоции',
  vertical: 'вертикальный формат',
  'image-anchor': 'опора на фото продукта',
};

const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,40}$/;
const INPUT_FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const REPLICATE_MODEL_PATTERN = /^([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)(?::([a-z0-9]+))?$/i;
const MAX_ESTIMATE_USD = 100;
const MAX_IMAGES = 2;
const INPUT_KEYS = ['prompt', 'negativePrompt', 'aspectRatio', 'duration', 'image', 'image2', 'cameraControl'];

// Structured chips from the prompt studio. Only ids listed here are accepted;
// the text that reaches the model is server-owned (never client text).
const STYLE_CHIPS = {
  cinematic: 'cinematic look, film grain, shallow depth of field',
  realism: 'photorealistic, natural textures',
  pixar: 'Pixar-style 3D animation, expressive characters',
  '3d': '3D animation, soft volumes, high quality render',
  anime: 'anime style, clean line art, vivid colors',
  cartoon: '2D cartoon, flat colors, outlines',
  cyberpunk: 'cyberpunk, neon city, rain, reflections',
  neon: 'neon glow, dark background, bright outlines',
  watercolor: 'watercolor painting, soft washes, paper texture',
  oil: 'oil painting, visible brush strokes, rich colors',
  fantasy: 'fantasy, magic particles, epic scale',
  vhs: 'retro VHS look, noise, color bleed, 90s',
  noir: 'black and white noir, hard shadows, high contrast',
  claymation: 'claymation, stop-motion',
  comic: 'comic book style, halftone, bold outlines',
  documentary: 'documentary footage, natural light, unstaged',
  commercial: 'high-end commercial shoot, perfect lighting, clean background',
  fashion: 'fashion shoot, runway attitude, stylish color grade',
  horror: 'horror, unsettling atmosphere, cold shadows',
  fairytale: 'fairytale atmosphere, magical light, soft colors',
  minimal: 'minimalism, lots of negative space, simple composition',
  vintage: '1970s vintage film, warm faded colors',
  lowpoly: 'low poly 3D, geometric facets',
  pixel: 'pixel art, 16-bit graphics',
  paper: 'cut-paper animation, layers',
  sketch: 'pencil sketch, hatching, lively line',
  ghibli: 'hand-drawn animation in the spirit of Studio Ghibli, pastel landscapes',
  steampunk: 'steampunk, brass, gears, steam',
  scifi: 'science fiction, futuristic interiors, holograms',
  luxury: 'premium luxury, gold, marble, gloss',
  ugc: 'shot on a smartphone, first-person UGC feel',
  timelapse: 'timelapse, sped-up time',
  slowmo: 'slow motion, detailed movement',
};

const LIGHT_CHIPS = {
  golden: 'warm golden hour light',
  studio: 'soft studio lighting, softboxes',
  daylight: 'natural daylight',
  night: 'night city lights and bokeh',
  dramatic: 'high-contrast dramatic light, deep shadows',
  cozy: 'warm cozy lamp light',
  neonlight: 'colored neon light, pink and blue',
  epic: 'epic mood, light rays through haze',
  joyful: 'bright joyful mood, saturated colors',
  calm: 'calm peaceful mood, pastel tones',
};

// Camera chips: prompt phrase for every model plus the native Kling
// `camera_control` value (official Kling API shape: `type` + `config` with one
// non-zero axis in [-10, 10]). `control: null` means "prompt only" — Kling has
// no native equivalent for that move.
const CAMERA_CHIPS = {
  push: { prompt: 'slow camera push-in', control: { type: 'simple', config: { zoom: -5 } } },
  pull: { prompt: 'smooth camera pull-back', control: { type: 'simple', config: { zoom: 5 } } },
  // Kling's "tilt" is the rotation in the horizontal plane (a pan in film terms).
  pan: { prompt: 'horizontal camera pan', control: { type: 'simple', config: { tilt: 5 } } },
  orbit: { prompt: 'camera orbits 180 degrees around the subject', control: { type: 'right_turn_forward' } },
  drone: { prompt: 'aerial drone fly-over', control: { type: 'forward_up' } },
  handheld: { prompt: 'handheld camera with slight shake', control: null },
  static: { prompt: 'static camera on a tripod', control: null },
  tracking: { prompt: 'camera tracks the subject', control: null },
};
const CAMERA_AXES = ['horizontal', 'vertical', 'pan', 'tilt', 'roll', 'zoom'];

function cameraControlFor(chipId) {
  const chip = CAMERA_CHIPS[chipId];
  if (!chip || !chip.control) return null;
  if (!chip.control.config) return { type: chip.control.type };
  const config = {};
  for (const axis of CAMERA_AXES) config[axis] = chip.control.config[axis] || 0;
  return { type: chip.control.type, config };
}

// What a profile can do; the UI dims chips/slots the selected model ignores.
function capabilitiesFor(kind, input) {
  const supportsI2V = kind === 'image-to-video';
  return Object.freeze({
    supportsI2V,
    supportsCameraControl: Boolean(input && input.cameraControl),
    maxImages: !supportsI2V ? 0 : input && input.image2 ? 2 : 1,
  });
}

// Routing presets for the shot list. They are not a video provider: the job
// API refuses to execute them and names the env vars a real provider needs.
const DEMO_PROFILES = [
  {
    id: 'demo-cinematic',
    label: 'Кино-реклама',
    description: 'Пресет раскадровки для атмосферных сюжетов. Сам ролик не создаёт.',
    kind: 'text-to-video',
    strengths: ['cinematic', 'people'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:5'],
    durations: [5, 10],
  },
  {
    id: 'demo-social',
    label: 'Динамичный соцролик',
    description: 'Пресет раскадровки для вертикальных роликов. Сам ролик не создаёт.',
    kind: 'text-to-video',
    strengths: ['dynamic', 'vertical', 'product'],
    aspectRatios: ['9:16', '1:1', '4:5'],
    durations: [5, 10],
  },
  {
    id: 'demo-product-photo',
    label: 'Оживление фото продукта',
    description: 'Пресет раскадровки под фото продукта. Сам ролик не создаёт.',
    kind: 'image-to-video',
    strengths: ['product', 'image-anchor'],
    aspectRatios: ['16:9', '9:16', '1:1', '4:5'],
    durations: [5],
  },
].map((profile) =>
  Object.freeze({
    ...profile,
    provider: 'local-simulation',
    paid: false,
    realVideo: false,
    input: null,
    fixedInput: {},
    capabilities: capabilitiesFor(profile.kind, null),
    estimatedCostUsd: 0,
    priceVerifiedAt: null,
    priceSource: null,
  }),
);

class ProfileConfigError extends Error {
  constructor(message) {
    super(message);
    this.code = 'provider_misconfigured';
  }
}

class RoutingError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}

function fail(id, message) {
  throw new ProfileConfigError(`Model profile "${id || '?'}": ${message}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeEstimate(id, value) {
  if (value === undefined || value === null) return null;
  const check = (n) => {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > MAX_ESTIMATE_USD) {
      fail(id, `estimatedCostUsd must be a positive number up to ${MAX_ESTIMATE_USD}.`);
    }
    return n;
  };
  if (typeof value === 'number') return check(value);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, n] of Object.entries(value)) {
      if (!/^\d{1,3}$/.test(key)) fail(id, 'estimatedCostUsd keys must be durations in seconds.');
      out[key] = check(n);
    }
    if (Object.keys(out).length === 0) fail(id, 'estimatedCostUsd must not be empty.');
    return out;
  }
  return fail(id, 'estimatedCostUsd must be a number or an object keyed by duration.');
}

function normalizePaidProfile(raw) {
  if (!isPlainObject(raw)) fail(undefined, 'each profile must be a JSON object.');
  const id = raw.id;
  if (typeof id !== 'string' || !PROFILE_ID_PATTERN.test(id) || id.startsWith('demo-')) {
    fail(id, 'id must match [a-z0-9-] (2–41 chars) and must not start with "demo-".');
  }
  if (!Object.prototype.hasOwnProperty.call(KINDS, raw.kind)) {
    fail(id, `kind must be one of: ${Object.keys(KINDS).join(', ')}.`);
  }
  if (typeof raw.replicateModel !== 'string' || !REPLICATE_MODEL_PATTERN.test(raw.replicateModel.trim())) {
    fail(id, 'replicateModel must look like "owner/model" or "owner/model:version".');
  }
  const match = raw.replicateModel.trim().match(REPLICATE_MODEL_PATTERN);
  if (!isPlainObject(raw.input)) fail(id, 'input mapping object is required.');
  const input = {};
  for (const key of INPUT_KEYS) {
    const field = raw.input[key];
    if (field === undefined) continue;
    if (typeof field !== 'string' || !INPUT_FIELD_PATTERN.test(field)) {
      fail(id, `input.${key} must be a model input field name.`);
    }
    input[key] = field;
  }
  for (const key of Object.keys(raw.input)) {
    if (!INPUT_KEYS.includes(key)) fail(id, `unknown input mapping key "${key}".`);
  }
  if (!input.prompt) fail(id, 'input.prompt is required.');
  if (raw.kind === 'image-to-video' && !input.image) fail(id, 'image-to-video profiles require input.image.');
  if (raw.kind === 'text-to-video' && (input.image || input.image2)) {
    fail(id, 'text-to-video profiles must not map input.image or input.image2.');
  }

  const fixedInput = raw.fixedInput === undefined ? {} : raw.fixedInput;
  if (!isPlainObject(fixedInput)) fail(id, 'fixedInput must be an object.');
  for (const [key, value] of Object.entries(fixedInput)) {
    if (!INPUT_FIELD_PATTERN.test(key)) fail(id, `fixedInput key "${key}" is invalid.`);
    if (!['string', 'number', 'boolean'].includes(typeof value)) {
      fail(id, `fixedInput.${key} must be a string, number or boolean.`);
    }
  }

  const aspectRatios = raw.aspectRatios === undefined ? ASPECTS.slice() : raw.aspectRatios;
  if (!Array.isArray(aspectRatios) || aspectRatios.length === 0 || !aspectRatios.every((a) => ASPECTS.includes(a))) {
    fail(id, `aspectRatios must be a non-empty subset of ${ASPECTS.join(', ')}.`);
  }
  let aspectRatioValues = null;
  if (raw.aspectRatioValues !== undefined) {
    if (!isPlainObject(raw.aspectRatioValues)) fail(id, 'aspectRatioValues must be an object.');
    aspectRatioValues = {};
    for (const [key, value] of Object.entries(raw.aspectRatioValues)) {
      if (!ASPECTS.includes(key) || typeof value !== 'string' || value.length > 32) {
        fail(id, 'aspectRatioValues must map aspect ratios to short strings.');
      }
      aspectRatioValues[key] = value;
    }
  }
  const durations = raw.durations === undefined ? [5] : raw.durations;
  if (
    !Array.isArray(durations) ||
    durations.length === 0 ||
    !durations.every((d) => Number.isInteger(d) && d > 0 && d <= 60)
  ) {
    fail(id, 'durations must be a non-empty list of whole seconds (1–60).');
  }
  const strengths = raw.strengths === undefined ? [] : raw.strengths;
  if (!Array.isArray(strengths) || !strengths.every((s) => Object.prototype.hasOwnProperty.call(TAG_LABELS, s))) {
    fail(id, `strengths must be a subset of: ${Object.keys(TAG_LABELS).join(', ')}.`);
  }
  const text = (value, max, name) => {
    if (value === undefined || value === null) return null;
    if (typeof value !== 'string' || value.length > max) fail(id, `${name} must be a string up to ${max} chars.`);
    return value;
  };

  return Object.freeze({
    id,
    label: text(raw.label, 80, 'label') || id,
    description: text(raw.description, 240, 'description') || '',
    kind: raw.kind,
    provider: 'replicate',
    paid: true,
    realVideo: true,
    replicateModel: raw.replicateModel.trim(),
    parsedModel: { owner: match[1], name: match[2], version: match[3] || null },
    input,
    fixedInput: { ...fixedInput },
    capabilities: capabilitiesFor(raw.kind, input),
    aspectRatios: aspectRatios.slice(),
    aspectRatioValues,
    durations: durations.slice().sort((a, b) => a - b),
    strengths: strengths.slice(),
    estimatedCostUsd: normalizeEstimate(id, raw.estimatedCostUsd),
    priceVerifiedAt: text(raw.priceVerifiedAt, 40, 'priceVerifiedAt'),
    priceSource: text(raw.priceSource, 300, 'priceSource'),
    schemaVerifiedAt: text(raw.schemaVerifiedAt, 40, 'schemaVerifiedAt'),
  });
}

function parseJsonSetting(value, name) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new ProfileConfigError(`${name} is not valid JSON.`);
  }
}

// Builds the paid (Replicate) profiles from operator configuration. Nothing is
// enabled unless VIDEO_PROVIDER=replicate.
function loadPaidProfiles({ profilesJson, legacyModel, legacyExtraInput, legacyEstimatedCostUsd } = {}) {
  const parsed = parseJsonSetting(profilesJson, 'VIDEO_MODEL_PROFILES_JSON');
  const profiles = [];
  if (parsed !== null) {
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 20) {
      throw new ProfileConfigError('VIDEO_MODEL_PROFILES_JSON must be a JSON array with 1–20 profiles.');
    }
    for (const raw of parsed) profiles.push(normalizePaidProfile(raw));
  } else if (legacyModel) {
    // Backwards compatible single-model setup (REPLICATE_MODEL + prompt input).
    const extra = parseJsonSetting(legacyExtraInput, 'REPLICATE_EXTRA_INPUT_JSON');
    if (extra !== null && !isPlainObject(extra)) {
      throw new ProfileConfigError('REPLICATE_EXTRA_INPUT_JSON must be a JSON object.');
    }
    const fixedInput = {};
    for (const [key, value] of Object.entries(extra || {})) {
      if (key !== 'prompt') fixedInput[key] = value;
    }
    const cost = legacyEstimatedCostUsd === undefined || legacyEstimatedCostUsd === '' ? undefined : Number(legacyEstimatedCostUsd);
    profiles.push(
      normalizePaidProfile({
        id: 'replicate-default',
        label: 'Replicate (REPLICATE_MODEL)',
        description: 'Модель из переменной REPLICATE_MODEL. Принимает только prompt и REPLICATE_EXTRA_INPUT_JSON.',
        kind: 'text-to-video',
        replicateModel: legacyModel,
        input: { prompt: 'prompt' },
        fixedInput,
        durations: DURATIONS.slice(),
        estimatedCostUsd: cost,
      }),
    );
  }
  const ids = new Set();
  for (const profile of profiles) {
    if (ids.has(profile.id)) throw new ProfileConfigError(`Duplicate model profile id "${profile.id}".`);
    ids.add(profile.id);
  }
  return profiles;
}

// Built-in paid profiles that call a provider API directly (not Replicate).
// They are always listed so a manual choice can report which key is missing;
// auto routing only considers the ones whose keys are configured.
// `input` maps onto the adapter's buildRequest() arguments.
const DIRECT_PROVIDERS = {
  higgsfield: {
    label: 'Higgsfield',
    keys: [['HIGGSFIELD_API_KEY', 'apiKey']],
    defaultModel: 'higgsfield',
    durations: [5],
    strengths: ['cinematic', 'dynamic'],
    cameraControl: true,
    image2: false,
  },
  kling: {
    label: 'Kling',
    keys: [['KLING_API_KEY', 'apiKey'], ['KLING_SECRET_KEY', 'secretKey']],
    defaultModel: 'kling-v1-6',
    durations: [5, 10],
    strengths: ['people', 'cinematic'],
    cameraControl: false,
    image2: false,
  },
  minimax: {
    label: 'MiniMax Hailuo',
    keys: [['MINIMAX_API_KEY', 'apiKey']],
    defaultModel: 'video-01',
    durations: [6],
    strengths: ['dynamic', 'people'],
    cameraControl: false,
    image2: false,
  },
  seedance: {
    label: 'Seedance',
    keys: [['SEEDANCE_API_KEY', 'apiKey'], ['SEEDANCE_MODEL', 'model']],
    defaultModel: 'seedance',
    durations: [5, 10],
    strengths: ['cinematic', 'product'],
    cameraControl: false,
    image2: true,
  },
};

function missingKeysFor(name, settings = {}) {
  return DIRECT_PROVIDERS[name].keys.filter(([, field]) => !settings[field]).map(([envName]) => envName);
}

// `settings` is { higgsfield: { apiKey, model, estimatedCostUsd }, kling: {...}, ... }.
function buildDirectProfiles(settings = {}) {
  const profiles = [];
  for (const [name, spec] of Object.entries(DIRECT_PROVIDERS)) {
    const own = settings[name] || {};
    const missingKeys = missingKeysFor(name, own);
    const estimate = own.estimatedCostUsd === undefined || own.estimatedCostUsd === '' ? undefined : Number(own.estimatedCostUsd);
    for (const kind of ['image-to-video', 'text-to-video']) {
      const id = `${name}-${kind === 'image-to-video' ? 'i2v' : 't2v'}`;
      const input = { prompt: 'prompt', aspectRatio: 'aspect', duration: 'duration' };
      if (kind === 'image-to-video') {
        input.image = 'image';
        if (spec.image2) input.image2 = 'image2';
      }
      if (spec.cameraControl) input.cameraControl = 'cameraControl';
      profiles.push(
        Object.freeze({
          id,
          label: `${spec.label} · ${kind === 'image-to-video' ? 'фото → видео' : 'текст → видео'}`,
          description: missingKeys.length
            ? `Прямой API ${spec.label}. Не подключён: задайте ${missingKeys.join(', ')}.`
            : `Прямой API ${spec.label}.`,
          kind,
          provider: name,
          paid: true,
          realVideo: true,
          model: (typeof own.model === 'string' && own.model.trim()) || spec.defaultModel,
          envKeys: spec.keys.map(([envName]) => envName),
          missingKeys,
          configured: missingKeys.length === 0,
          input,
          fixedInput: {},
          capabilities: capabilitiesFor(kind, input),
          aspectRatios: ASPECTS.slice(),
          aspectRatioValues: null,
          durations: spec.durations.slice(),
          strengths: kind === 'image-to-video' ? [...spec.strengths, 'image-anchor'] : spec.strengths.slice(),
          estimatedCostUsd: normalizeEstimate(id, estimate),
          priceVerifiedAt: null,
          priceSource: null,
        }),
      );
    }
  }
  return profiles;
}

function clipDurationFor(profile, requested) {
  const fitting = profile.durations.filter((d) => d <= requested);
  return fitting.length > 0 ? fitting[fitting.length - 1] : profile.durations[0];
}

function estimateFor(profile, clipDuration) {
  const value = profile.estimatedCostUsd;
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  return Object.prototype.hasOwnProperty.call(value, String(clipDuration)) ? value[String(clipDuration)] : null;
}

function incompatibility(profile, plan, hasImage, imageCount) {
  if (profile.kind === 'image-to-video' && !hasImage) {
    return { code: 'image_required', message: 'Модель оживляет фото — загрузите изображение продукта.' };
  }
  if (profile.kind === 'text-to-video' && hasImage) {
    return { code: 'image_not_supported', message: 'Модель работает только с текстом и не использует фото.' };
  }
  if (imageCount > profile.capabilities.maxImages) {
    return { code: 'reference_not_supported', message: 'Модель не принимает второе фото-референс — уберите его или выберите другую модель.' };
  }
  if (!profile.aspectRatios.includes(plan.brief.aspect)) {
    return { code: 'aspect_not_supported', message: `Формат ${plan.brief.aspect} не поддерживается.` };
  }
  return null;
}

function durationNote(clipDuration, requested) {
  return clipDuration < requested
    ? `Модель делает клипы до ${clipDuration} сек — ролик ${requested} сек собирается из нескольких генераций (сейчас создаётся один клип).`
    : `Длительность клипа: ${clipDuration} сек.`;
}

// Chooses a profile. Manual choice is validated, never silently replaced.
// Auto mode only considers profiles of the requested tier ("demo" or "paid"),
// so it can never fall back from a demo request to a billable model or from
// one paid model to another without the user seeing the choice in a quote.
function selectProfile({ profiles, plan, tier = 'demo', modelId = 'auto', hasImage = false, imageCount }) {
  const count = Number.isInteger(imageCount) ? imageCount : hasImage ? 1 : 0;
  if (modelId && modelId !== 'auto') {
    const profile = profiles.find((item) => item.id === modelId);
    if (!profile) throw new RoutingError('unknown_model', 'Такой модели нет в списке сервера.');
    const problem = incompatibility(profile, plan, hasImage, count);
    if (problem) throw new RoutingError(problem.code, problem.message);
    const clipDuration = clipDurationFor(profile, plan.brief.duration);
    return {
      mode: 'manual',
      profile,
      clipDuration,
      rationale: [`Модель выбрана вручную: «${profile.label}».`, durationNote(clipDuration, plan.brief.duration)],
      rejected: [],
    };
  }

  if (tier !== 'demo' && tier !== 'paid') throw new RoutingError('invalid_tier', 'Неизвестный режим.');
  // Direct providers without keys are listed but never auto-selected.
  const pool = profiles.filter((item) => item.paid === (tier === 'paid') && item.configured !== false);
  if (pool.length === 0) {
    throw new RoutingError(
      'no_models_configured',
      tier === 'paid' ? 'Платные модели не настроены на сервере.' : 'Демо-модели недоступны.',
    );
  }
  const rejected = [];
  const scored = [];
  for (const profile of pool) {
    const problem = incompatibility(profile, plan, hasImage, count);
    if (problem) {
      rejected.push({ id: profile.id, label: profile.label, reason: problem.message });
      continue;
    }
    const matches = profile.strengths.filter((tag) => plan.tags.includes(tag));
    const clipDuration = clipDurationFor(profile, plan.brief.duration);
    const exact = profile.durations.includes(plan.brief.duration) ? 1 : 0;
    const cost = estimateFor(profile, clipDuration);
    scored.push({ profile, matches, clipDuration, score: matches.length * 2 + exact, cost });
  }
  if (scored.length === 0) {
    throw new RoutingError('no_matching_model', 'Ни одна модель не подходит под этот бриф.', { rejected });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.cost === null ? Infinity : a.cost) - (b.cost === null ? Infinity : b.cost) ||
      a.profile.id.localeCompare(b.profile.id),
  );
  const best = scored[0];
  const rationale = [
    hasImage
      ? 'Есть фото продукта → нужна модель «фото → видео».'
      : 'Фото нет → подходят модели «текст → видео».',
    `Формат ${plan.brief.aspect} поддерживается.`,
    best.matches.length > 0
      ? `Совпадение по стилю брифа: ${best.matches.map((tag) => TAG_LABELS[tag]).join(', ')}.`
      : 'Явных совпадений по стилю нет — выбрана наиболее универсальная модель.',
    durationNote(best.clipDuration, plan.brief.duration),
    `Рассмотрено моделей: ${pool.length}, не подошло: ${rejected.length}.`,
  ];
  return { mode: 'auto', profile: best.profile, clipDuration: best.clipDuration, rationale, rejected };
}

// Validates the structured chips of a job request. Unknown ids are rejected so
// a typo never silently changes what the user pays for.
function normalizeChips(payload = {}) {
  const pick = (value, table, name) => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(table, value)) {
      throw new RoutingError('invalid_chip', `Неизвестный чипс «${name}».`);
    }
    return value;
  };
  let styleChips = payload.styleChips;
  if (styleChips === undefined || styleChips === null) styleChips = [];
  if (!Array.isArray(styleChips) || styleChips.length > 3) {
    throw new RoutingError('invalid_chip', 'Стиль: не больше трёх чипсов.');
  }
  styleChips = Array.from(new Set(styleChips.map((id) => pick(id, STYLE_CHIPS, 'стиль')).filter(Boolean)));
  return {
    cameraChip: pick(payload.cameraChip, CAMERA_CHIPS, 'камера'),
    styleChips,
    lightChip: pick(payload.lightChip, LIGHT_CHIPS, 'свет'),
  };
}

// Style / light / camera phrases appended to the model prompt. The camera
// phrase is skipped when the move is sent natively via camera_control.
function chipSuffix({ styleChips = [], lightChip = null, cameraChip = null }, nativeCamera) {
  const parts = styleChips.map((id) => STYLE_CHIPS[id]).filter(Boolean);
  if (lightChip && LIGHT_CHIPS[lightChip]) parts.push(LIGHT_CHIPS[lightChip]);
  if (cameraChip && CAMERA_CHIPS[cameraChip] && !nativeCamera) parts.push(CAMERA_CHIPS[cameraChip].prompt);
  return parts.length ? ` Style: ${parts.join('; ')}.` : '';
}

// "Change outfit / location" is plain I2V: the character photo is the first
// frame and the optional second photo is the outfit/location reference.
function referencePromptNote(imageCount) {
  return imageCount > 1
    ? ' Keep the person from the first image; take the outfit and location from the reference image.'
    : '';
}

// Maps the plan onto the exact input fields of the selected profile.
// `images` is [character, reference?]; the legacy single `image` still works.
function buildProviderInput(profile, plan, { clipDuration, images, image, cameraChip = null, styleChips = [], lightChip = null } = {}) {
  if (!profile.input) throw new RoutingError('not_a_provider_profile', 'Профиль не вызывает внешнего провайдера.');
  const list = (Array.isArray(images) ? images : image ? [image] : []).filter((item) => item && item.dataUrl);
  const caps = profile.capabilities || capabilitiesFor(profile.kind, profile.input);
  const input = { ...profile.fixedInput };
  const control = caps.supportsCameraControl && profile.input.cameraControl && cameraChip ? cameraControlFor(cameraChip) : null;
  if (control) input[profile.input.cameraControl] = control;
  const sendsReference = profile.kind === 'image-to-video' && list.length > 1 && caps.maxImages > 1 && Boolean(profile.input.image2);
  input[profile.input.prompt] = `${plan.modelPrompt}${chipSuffix({ styleChips, lightChip, cameraChip }, Boolean(control))}${referencePromptNote(sendsReference ? 2 : 1)}`.slice(0, 2400);
  if (profile.input.negativePrompt) input[profile.input.negativePrompt] = plan.negativePrompt;
  if (profile.input.aspectRatio) {
    const aspect = plan.brief.aspect;
    input[profile.input.aspectRatio] =
      profile.aspectRatioValues && profile.aspectRatioValues[aspect] ? profile.aspectRatioValues[aspect] : aspect;
  }
  if (profile.input.duration) input[profile.input.duration] = clipDuration;
  if (profile.kind === 'image-to-video') {
    if (list.length === 0) throw new RoutingError('image_required', 'Нужно фото продукта.');
    input[profile.input.image] = list[0].dataUrl;
    if (sendsReference) input[profile.input.image2] = list[1].dataUrl;
  }
  return input;
}

function hasImageSignature(mime, buf) {
  switch (mime) {
    case 'image/png':
      return buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
    case 'image/jpeg':
      return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case 'image/webp':
      return buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
    default:
      return false;
  }
}

function validateImage(value, maxBytes) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes * 1.4) + 64) {
    throw new RoutingError('image_too_large', `Изображение больше ${Math.round(maxBytes / 1024)} КБ.`);
  }
  const match = value.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    throw new RoutingError('invalid_image', 'Нужна картинка PNG, JPEG или WebP.');
  }
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > maxBytes) {
    throw new RoutingError('image_too_large', `Изображение больше ${Math.round(maxBytes / 1024)} КБ.`);
  }
  if (!hasImageSignature(match[1], buffer)) {
    throw new RoutingError('invalid_image', 'Файл не похож на изображение заявленного типа.');
  }
  return {
    dataUrl: value,
    mime: match[1],
    bytes: buffer.length,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  };
}

// Reads `images: [character, reference?]` or the legacy single `image`.
// Returns validated images (possibly empty). Sending both fields is ambiguous.
function validateImages(payload, maxBytes) {
  const hasList = payload && payload.images !== undefined && payload.images !== null;
  const hasLegacy = payload && payload.image !== undefined && payload.image !== null && payload.image !== '';
  if (hasList && hasLegacy) throw new RoutingError('invalid_image', 'Передайте фото либо в images, либо в image — не в обоих полях.');
  if (!hasList) {
    const single = validateImage(hasLegacy ? payload.image : null, maxBytes);
    return single ? [single] : [];
  }
  if (!Array.isArray(payload.images) || payload.images.length > MAX_IMAGES) {
    throw new RoutingError('invalid_image', `images: от 0 до ${MAX_IMAGES} картинок.`);
  }
  const list = payload.images.map((value) => validateImage(value, maxBytes));
  if (list.length > 0 && !list[0]) throw new RoutingError('image_required', 'Первое фото (персонаж) обязательно, если есть референс.');
  return list.filter(Boolean);
}

// Combined fingerprint so a quote is bound to every uploaded image.
function imagesFingerprint(images) {
  return images && images.length ? images.map((item) => item.sha256).join(':') : null;
}

function publicProfile(profile) {
  return {
    id: profile.id,
    label: profile.label,
    description: profile.description,
    kind: profile.kind,
    kindLabel: KINDS[profile.kind],
    provider: profile.provider,
    providerModel: profile.paid ? profile.replicateModel || profile.model || null : null,
    paid: profile.paid,
    configured: profile.configured !== false,
    realVideo: profile.realVideo,
    requiresImage: profile.kind === 'image-to-video',
    capabilities: { ...profile.capabilities },
    aspectRatios: profile.aspectRatios,
    durations: profile.durations,
    strengths: profile.strengths.map((tag) => TAG_LABELS[tag]),
    estimatedCostUsd: profile.paid ? profile.estimatedCostUsd : 0,
    priceVerifiedAt: profile.priceVerifiedAt,
    priceSource: profile.priceSource,
  };
}

module.exports = {
  DEMO_PROFILES,
  KINDS,
  TAG_LABELS,
  ProfileConfigError,
  RoutingError,
  loadPaidProfiles,
  normalizePaidProfile,
  buildDirectProfiles,
  DIRECT_PROVIDERS,
  selectProfile,
  buildProviderInput,
  estimateFor,
  validateImage,
  validateImages,
  imagesFingerprint,
  normalizeChips,
  chipSuffix,
  cameraControlFor,
  capabilitiesFor,
  publicProfile,
  STYLE_CHIPS,
  LIGHT_CHIPS,
  CAMERA_CHIPS,
  MAX_IMAGES,
};
