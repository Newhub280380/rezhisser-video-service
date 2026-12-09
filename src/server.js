'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { createLocalSimulationProvider } = require('./providers/local-simulation.js');
const { createReplicateProvider } = require('./providers/replicate.js');
const { createPlan, briefOptions, validateAdvisorSetting, BriefError, RecipeError, ENGINE, createRecipeDirector } = require('./director.js');
const {
  DEMO_PROFILES,
  RoutingError,
  loadPaidProfiles,
  buildDirectProfiles,
  selectProfile,
  buildProviderInput,
  estimateFor,
  validateImage,
  validateImages,
  imagesFingerprint,
  normalizeChips,
  MAX_IMAGES,
  publicProfile,
} = require('./models.js');
const { createAuth } = require('./auth.js');
const { createSpendGuard } = require('./spend.js');
const { createStaticHandler } = require('./static.js');
const { createDatabase } = require('./db/index.js');
const { createTokenService } = require('./accounts.js');
const { createBilling } = require('./billing/index.js');
const { loadProducts } = require('./billing/plans.js');
const { createYooKassaClient } = require('./billing/yookassa.js');
const { createStripeClient } = require('./billing/stripe.js');
const { createSeedanceProvider } = require('./providers/seedance.js');
const { createHiggsfieldProvider } = require('./providers/higgsfield.js');
const { createKlingProvider } = require('./providers/kling.js');
const { createMinimaxProvider } = require('./providers/minimax.js');
const { createDirectJobRunner } = require('./providers/direct-runner.js');
const { createS3Storage } = require('./storage/s3.js');
const { createLibrary } = require('./library/index.js');
const { createMailer } = require('./mailer.js');
const { createVideoPipeline } = require('./pipeline.js');
const { createProductionApi } = require('./production.js');
const { createOwlBrowserExecutor } = require('./automation/owl-browser.js');
const { createUnconfiguredExecutor } = require('./automation/unconfigured.js');
const { createAutomationRunner } = require('./automation/runner.js');
const { integrationReport } = require('./integrations.js');
const { filmConfig, createFilmStack } = require('./film/index.js');

const KNOWN_PROVIDERS = ['local-simulation', 'replicate'];
const DEFAULT_PROVIDER = 'local-simulation';
// Request fields that could redirect spend or leak credentials. Model, token and
// endpoint are server-side configuration only.
const FORBIDDEN_JOB_FIELDS = [
  'model',
  'version',
  'token',
  'apiToken',
  'apiKey',
  'apiBaseUrl',
  'baseUrl',
  'url',
  'webhook',
  'input',
  'cost',
  'price',
  'estimateUsd',
  'estimatedCostUsd',
  'replicateModel',
];

const DEFAULT_ALLOWED_ORIGINS = [
  'https://business-41.pazi.dev',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

function parseList(value) {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseNumber(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function parseMoney(value) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 10000) : 0;
}

// Removes trailing slashes in linear time (a regex like /\/+$/ can backtrack).
function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}

// PUBLIC_ORIGIN must be a bare http(s) origin; anything else fails at startup.
function parsePublicOrigin(value) {
  const raw = stripTrailingSlashes(String(value || '').trim());
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('PUBLIC_ORIGIN must be an origin such as https://example.onrender.com.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== raw) {
    throw new Error('PUBLIC_ORIGIN must be an origin such as https://example.onrender.com.');
  }
  return parsed.origin;
}

function loadConfig(env = process.env, overrides = {}) {
  const allowedOrigins = parseList(env.ALLOWED_ORIGINS);
  const {
    replicate: replicateOverrides,
    seedance: seedanceOverrides,
    s3: s3Overrides,
    yookassa: yookassaOverrides,
    stripe: stripeOverrides,
    mail: mailOverrides,
    owlBrowser: owlBrowserOverrides,
    ...rest
  } = overrides;
  return {
    nodeEnv: env.NODE_ENV || 'development',
    // PostgreSQL connection string (Railway sets DATABASE_URL). Without it an
    // in-process store in DATA_DIR/accounts is used (development only).
    databaseUrl: env.DATABASE_URL || '',
    databaseSsl: env.DATABASE_SSL || '',
    autoMigrate: (env.DB_AUTO_MIGRATE || 'true').trim().toLowerCase() !== 'false',
    jwtSecret: env.JWT_SECRET || '',
    jwtTtlSeconds: clamp(parseNumber(env.JWT_TTL_SECONDS, 604800), 300, 2592000),
    pricesJson: env.PRICES_JSON || '',
    proVideosPerPeriod: clamp(parseNumber(env.PRO_VIDEOS_PER_PERIOD, 50), 1, 100000),
    // Empty = unlimited (Studio tier).
    studioVideosPerPeriod: env.STUDIO_VIDEOS_PER_PERIOD ? clamp(parseNumber(env.STUDIO_VIDEOS_PER_PERIOD, 1000), 1, 1000000) : null,
    videoRetentionDays: clamp(parseNumber(env.VIDEO_RETENTION_DAYS, 30), 1, 3650),
    videoUrlTtlSeconds: clamp(parseNumber(env.VIDEO_URL_TTL_SECONDS, 3600), 60, 604800),
    seedance: {
      apiKey: env.SEEDANCE_API_KEY || '',
      model: (env.SEEDANCE_MODEL || '').trim(),
      apiBaseUrl: env.SEEDANCE_API_BASE_URL || 'https://ark.ap-southeast.bytepluses.com/api/v3',
      imageRole: env.SEEDANCE_IMAGE_ROLE || 'first_frame',
      referenceRole: env.SEEDANCE_REFERENCE_ROLE || 'reference_image',
      resolution: env.SEEDANCE_RESOLUTION || '720p',
      generateAudio: (env.SEEDANCE_GENERATE_AUDIO || 'true').trim().toLowerCase() !== 'false',
      extraInput: env.SEEDANCE_EXTRA_INPUT_JSON || '',
      pollIntervalMs: clamp(parseNumber(env.SEEDANCE_POLL_INTERVAL_MS, 5000), 1000, 60000),
      maxWaitMs: clamp(parseNumber(env.SEEDANCE_MAX_WAIT_MS, 900000), 1000, 3600000),
      requestTimeoutMs: clamp(parseNumber(env.SEEDANCE_REQUEST_TIMEOUT_MS, 30000), 1000, 120000),
      maxConcurrent: clamp(parseNumber(env.SEEDANCE_MAX_CONCURRENT, 4), 1, 100),
      ...seedanceOverrides,
    },
    s3: {
      endpoint: env.S3_ENDPOINT || '',
      region: env.S3_REGION || 'us-east-1',
      bucket: env.S3_BUCKET || '',
      accessKeyId: env.S3_ACCESS_KEY_ID || '',
      secretAccessKey: env.S3_SECRET_ACCESS_KEY || '',
      forcePathStyle: (env.S3_FORCE_PATH_STYLE || 'true').trim().toLowerCase() !== 'false',
      ...s3Overrides,
    },
    yookassa: {
      shopId: env.YOOKASSA_SHOP_ID || '',
      secretKey: env.YOOKASSA_SECRET_KEY || '',
      apiBaseUrl: env.YOOKASSA_API_BASE_URL || 'https://api.yookassa.ru/v3',
      currencies: parseList(env.YOOKASSA_CURRENCIES || 'RUB,KZT').map((c) => c.toUpperCase()),
      ...yookassaOverrides,
    },
    stripe: {
      secretKey: env.STRIPE_SECRET_KEY || '',
      webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
      apiBaseUrl: env.STRIPE_API_BASE_URL || 'https://api.stripe.com/v1',
      currencies: parseList(env.STRIPE_CURRENCIES || 'USD,CNY,KZT,RUB').map((c) => c.toUpperCase()),
      ...stripeOverrides,
    },
    mail: {
      resendApiKey: env.RESEND_API_KEY || '',
      from: env.MAIL_FROM || '',
      ...mailOverrides,
    },
    // Owl Browser executes automation tasks. Without URL and token, runs are refused.
    owlBrowser: {
      url: (env.OWL_BROWSER_URL || '').trim(),
      token: env.OWL_BROWSER_TOKEN || '',
      apiPrefix: env.OWL_BROWSER_API_PREFIX === undefined ? '/api' : env.OWL_BROWSER_API_PREFIX,
      allowHttp: (env.OWL_BROWSER_ALLOW_HTTP || '').trim().toLowerCase() === 'true',
      proxiesJson: env.OWL_BROWSER_PROXIES_JSON || '',
      requestTimeoutMs: clamp(parseNumber(env.OWL_BROWSER_REQUEST_TIMEOUT_MS, 30000), 1000, 120000),
      pollIntervalMs: clamp(parseNumber(env.OWL_BROWSER_POLL_INTERVAL_MS, 2000), 1, 60000),
      maxWaitMs: clamp(parseNumber(env.OWL_BROWSER_MAX_WAIT_MS, 600000), 1000, 3600000),
      maxConcurrent: clamp(parseNumber(env.OWL_BROWSER_MAX_CONCURRENT, 2), 1, 20),
      ...owlBrowserOverrides,
    },
    host: env.HOST || '0.0.0.0',
    port: parseNumber(env.PORT, 3000),
    allowedOrigins: allowedOrigins.length > 0 ? allowedOrigins : DEFAULT_ALLOWED_ORIGINS,
    rateLimitMax: parseNumber(env.RATE_LIMIT_MAX, 30),
    rateLimitWindowMs: parseNumber(env.RATE_LIMIT_WINDOW_MS, 60000),
    dataDir: env.DATA_DIR || path.join(process.cwd(), 'data'),
    // Retained so older deployments can still set it. New jobs are not simulated.
    simulationDurationMs: parseNumber(env.SIMULATION_DURATION_MS, 3000),
    videoProvider: (env.VIDEO_PROVIDER || DEFAULT_PROVIDER).trim().toLowerCase(),
    // Rule-based director is always used. No LLM advisor is implemented.
    directorAdvisor: env.DIRECTOR_ADVISOR || 'none',
    // Operator-defined allowlist of Replicate model profiles (JSON array).
    modelProfilesJson: env.VIDEO_MODEL_PROFILES_JSON || '',
    // Paid generation is locked unless ALL of these are configured.
    paidGenerationEnabled: (env.PAID_GENERATION_ENABLED || '').trim().toLowerCase() === 'true',
    betaAccessKey: env.BETA_ACCESS_KEY || '',
    paidDailyBudgetUsd: parseMoney(env.PAID_DAILY_BUDGET_USD),
    paidDailyJobLimit: clamp(parseNumber(env.PAID_DAILY_JOB_LIMIT, 3), 1, 100),
    paidTotalJobLimit: clamp(parseNumber(env.PAID_TOTAL_JOB_LIMIT, 20), 1, 10000),
    quoteTtlMs: clamp(parseNumber(env.QUOTE_TTL_MS, 600000), 60000, 3600000),
    // Recipe runner. Dry-run stays on unless RECIPE_DRY_RUN is exactly false.
    // A per-job budget of 0 (or empty) is not a cap: live tool calls stay off.
    recipeDryRun: !/^(0|false|off|no)$/i.test(String(env.RECIPE_DRY_RUN == null || String(env.RECIPE_DRY_RUN).trim() === '' ? 'true' : env.RECIPE_DRY_RUN).trim()),
    recipeJobBudgetUsd: parseMoney(env.RECIPE_JOB_BUDGET_USD) || null,
    recipeJobBudgetCredits: (() => {
      const credits = Number.parseInt(env.RECIPE_JOB_BUDGET_CREDITS, 10);
      return Number.isInteger(credits) && credits > 0 ? Math.min(credits, 100000) : null;
    })(),
    recipeStepHoldUsd: (() => {
      const hold = Number.parseFloat(env.RECIPE_STEP_HOLD_USD);
      return Number.isFinite(hold) && hold > 0 ? Math.min(hold, 100) : 1;
    })(),
    sessionTtlMs: clamp(parseNumber(env.SESSION_TTL_MS, 28800000), 300000, 86400000),
    loginRateLimitMax: clamp(parseNumber(env.LOGIN_RATE_LIMIT_MAX, 5), 1, 100),
    loginRateLimitWindowMs: clamp(parseNumber(env.LOGIN_RATE_LIMIT_WINDOW_MS, 900000), 1000, 86400000),
    imageMaxBytes: clamp(parseNumber(env.IMAGE_MAX_BYTES, 262144), 16384, 5242880),
    // Film pipeline (SGLang -> Ray -> SkyPilot -> ReCaVSR -> ffmpeg). Every
    // stage stays off until its own variables are set; FILM_ENABLED alone is
    // not enough to spend money on GPUs.
    film: filmConfig(env),
    // Optional explicit public origin of this service (e.g. https://x.onrender.com).
    publicOrigin: env.PUBLIC_ORIGIN || '',
    // Direct video APIs for /api/jobs (besides Replicate). A provider is
    // enabled as soon as its keys are set; prices are operator estimates.
    higgsfield: {
      apiKey: env.HIGGSFIELD_API_KEY || '',
      model: (env.HIGGSFIELD_MODEL || '').trim(),
      apiBaseUrl: env.HIGGSFIELD_API_BASE_URL || 'https://api.higgsfield.ai/v1',
      estimatedCostUsd: env.HIGGSFIELD_ESTIMATED_COST_USD || '',
    },
    kling: {
      apiKey: env.KLING_API_KEY || '',
      secretKey: env.KLING_SECRET_KEY || '',
      model: (env.KLING_MODEL || 'kling-v1-6').trim(),
      apiBaseUrl: env.KLING_API_BASE_URL || 'https://api.klingai.com/v1',
      estimatedCostUsd: env.KLING_ESTIMATED_COST_USD || '',
    },
    minimax: {
      apiKey: env.MINIMAX_API_KEY || '',
      model: (env.MINIMAX_MODEL || 'video-01').trim(),
      apiBaseUrl: env.MINIMAX_API_BASE_URL || 'https://api.minimaxi.chat/v1',
      estimatedCostUsd: env.MINIMAX_ESTIMATED_COST_USD || '',
    },
    seedanceEstimatedCostUsd: env.SEEDANCE_ESTIMATED_COST_USD || '',
    replicate: {
      apiToken: env.REPLICATE_API_TOKEN || '',
      model: (env.REPLICATE_MODEL || '').trim(),
      apiBaseUrl: env.REPLICATE_API_BASE_URL || 'https://api.replicate.com/v1',
      pollIntervalMs: clamp(parseNumber(env.REPLICATE_POLL_INTERVAL_MS, 5000), 1000, 60000),
      maxWaitMs: clamp(parseNumber(env.REPLICATE_MAX_WAIT_MS, 600000), 10000, 1800000),
      requestTimeoutMs: clamp(parseNumber(env.REPLICATE_REQUEST_TIMEOUT_MS, 30000), 1000, 120000),
      maxConcurrent: clamp(parseNumber(env.REPLICATE_MAX_CONCURRENT, 1), 1, 10),
      extraInput: env.REPLICATE_EXTRA_INPUT_JSON || '',
      estimatedCostUsd: env.REPLICATE_ESTIMATED_COST_USD || '',
      ...replicateOverrides,
    },
    ...rest,
  };
}

function sendJson(res, statusCode, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function createRateLimiter({ max, windowMs }) {
  const hits = new Map();
  return {
    check(key, now = Date.now()) {
      const entry = hits.get(key);
      if (!entry || now >= entry.resetAt) {
        hits.set(key, { count: 1, resetAt: now + windowMs });
        return { allowed: true, remaining: max - 1, resetAt: now + windowMs };
      }
      entry.count += 1;
      const remaining = Math.max(0, max - entry.count);
      return { allowed: entry.count <= max, remaining, resetAt: entry.resetAt };
    },
    reset() {
      hits.clear();
    },
  };
}

const TERMINAL_STATUSES = new Set(['succeeded', 'failed']);

function createJobStore(dataDir, resolveProvider) {
  fs.mkdirSync(dataDir, { recursive: true });

  const jobPath = (id) => path.join(dataDir, `${id}.json`);

  function isValidId(id) {
    return typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
  }

  function write(job) {
    fs.writeFileSync(jobPath(job.id), JSON.stringify(job, null, 2));
    return job;
  }

  function read(id) {
    if (!isValidId(id)) return null;
    try {
      return JSON.parse(fs.readFileSync(jobPath(id), 'utf8'));
    } catch {
      return null;
    }
  }

  function advance(job, now = Date.now()) {
    if (TERMINAL_STATUSES.has(job.status)) return job;
    const provider = resolveProvider(job.provider || DEFAULT_PROVIDER);
    const patch = provider
      ? provider.refresh(job, now)
      : {
          status: 'failed',
          completedAt: new Date(now).toISOString(),
          error: {
            code: 'provider_unavailable',
            message: `Provider "${job.provider}" is not enabled on this server.`,
          },
        };
    return patch ? write({ ...job, ...patch }) : job;
  }

  return {
    create(prompt, provider, now = Date.now(), extra = {}) {
      return write({
        id: crypto.randomUUID(),
        prompt,
        provider: provider.name,
        status: 'queued',
        progress: 0,
        simulated: !provider.realVideoGeneration,
        realVideoGeneration: provider.realVideoGeneration,
        createdAt: new Date(now).toISOString(),
        completedAt: null,
        result: null,
        error: null,
        ...extra,
      });
    },
    update(id, patch) {
      const job = read(id);
      return job ? write({ ...job, ...patch }) : null;
    },
    get(id, now = Date.now()) {
      const job = read(id);
      return job ? advance(job, now) : null;
    },
    list(now = Date.now()) {
      let files = [];
      try {
        files = fs.readdirSync(dataDir).filter((file) => file.endsWith('.json'));
      } catch {
        return [];
      }
      return files
        .map((file) => read(path.basename(file, '.json')))
        .filter(Boolean)
        .map((job) => advance(job, now))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
  };
}

function readBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createProviders(config) {
  if (!KNOWN_PROVIDERS.includes(config.videoProvider)) {
    throw new Error(
      `Unsupported VIDEO_PROVIDER "${config.videoProvider}". Use one of: ${KNOWN_PROVIDERS.join(', ')}.`,
    );
  }
  const providers = new Map();
  providers.set(DEFAULT_PROVIDER, createLocalSimulationProvider());
  // The Replicate provider is only constructed (and can only make network
  // calls) when it is explicitly selected by server configuration.
  let paidProfiles = [];
  if (config.videoProvider === 'replicate') {
    providers.set(
      'replicate',
      createReplicateProvider({
        ...config.replicate,
        allowNoDefaultModel: Boolean(config.modelProfilesJson),
        fetchImpl: config.fetchImpl,
        logger: config.logger,
      }),
    );
    paidProfiles = loadPaidProfiles({
      profilesJson: config.modelProfilesJson,
      legacyModel: config.replicate.model,
      legacyExtraInput: config.replicate.extraInput,
      legacyEstimatedCostUsd: config.replicate.estimatedCostUsd,
    });
  }
  const seedanceSettings = { ...config.seedance, estimatedCostUsd: config.seedanceEstimatedCostUsd };
  const directProfiles = buildDirectProfiles({
    higgsfield: config.higgsfield,
    kling: config.kling,
    minimax: config.minimax,
    seedance: seedanceSettings,
  });
  // Runners are only constructed (and can only make network calls) for
  // providers whose keys are configured.
  const runnerOptions = {
    pollIntervalMs: config.seedance.pollIntervalMs,
    maxWaitMs: config.seedance.maxWaitMs,
    logger: config.logger || console,
  };
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const adapters = {
    higgsfield: () => createHiggsfieldProvider({ ...config.higgsfield, fetchImpl }),
    kling: () => createKlingProvider({ ...config.kling, fetchImpl }),
    minimax: () => createMinimaxProvider({ ...config.minimax, fetchImpl }),
    seedance: () => createSeedanceProvider({ ...config.seedance, fetchImpl }),
  };
  for (const name of Object.keys(adapters)) {
    if (!directProfiles.some((profile) => profile.provider === name && profile.configured)) continue;
    providers.set(name, createDirectJobRunner(adapters[name](), runnerOptions));
  }
  return { providers, paidProfiles, directProfiles };
}

function requestOrigin(req, config) {
  if (config.publicOrigin) return config.publicOrigin;
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwarded === 'https' ? 'https' : 'http';
  return `${proto}://${req.headers.host || 'localhost'}`;
}

function isSecureRequest(req, config) {
  return requestOrigin(req, config).startsWith('https://');
}

function isLocalSimulationJob(job) {
  return (job.provider || DEFAULT_PROVIDER) === DEFAULT_PROVIDER;
}

const PAID_WARNINGS = [
  'Сумма — оценка оператора сервиса. Фактическое списание определяет провайдер (Replicate или прямой API).',
  'Таймаут, отмена или ошибка могут НЕ вернуть деньги: провайдер может списать оплату за начатую генерацию.',
  'Оценка учитывается в дневном бюджете сразу при запуске, даже если генерация потом завершится ошибкой.',
];

// Accounts, billing, Seedance, storage and the content library.
function createProductionStack(config, { loginLimiter, globalLoginLimiter, helpers }) {
  const production = config.nodeEnv === 'production';
  let jwtSecret = config.jwtSecret;
  if (!jwtSecret) {
    if (production && config.databaseUrl) throw new Error('JWT_SECRET (>= 32 chars) is required in production.');
    // Development: tokens are valid until the process restarts.
    jwtSecret = crypto.randomBytes(48).toString('base64url');
  }
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const logger = config.logger || console;
  const library = createLibrary();
  const db =
    config.database ||
    createDatabase({
      databaseUrl: config.databaseUrl,
      databaseSsl: config.databaseSsl,
      dataDir: path.join(config.dataDir, 'accounts'),
      libraryItems: library.items,
    });
  const tokens = createTokenService({ secret: jwtSecret, ttlSeconds: config.jwtTtlSeconds });
  const seedance = createSeedanceProvider({ ...config.seedance, fetchImpl });
  const storage = createS3Storage({ ...config.s3, fetchImpl });
  const integrations = integrationReport(config);
  const billing = createBilling({
    db,
    products: loadProducts(config.pricesJson),
    yookassa: createYooKassaClient({ ...config.yookassa, fetchImpl }),
    stripe: createStripeClient({ ...config.stripe, fetchImpl }),
    limits: { proVideosPerPeriod: config.proVideosPerPeriod, studioVideosPerPeriod: config.studioVideosPerPeriod },
    missingKeys: {
      yookassa: integrations.yookassa.missing,
      stripe: integrations.stripe.missing,
      stripeWebhook: integrations.stripeWebhook.missing,
    },
    logger,
  });
  const mailer = createMailer({ apiKey: config.mail.resendApiKey, from: config.mail.from, fetchImpl, logger, production });
  const pipeline = createVideoPipeline({
    db,
    provider: seedance,
    storage,
    billing,
    logger,
    pollIntervalMs: config.seedance.pollIntervalMs,
    maxWaitMs: config.seedance.maxWaitMs,
    retentionDays: config.videoRetentionDays,
  });
  const executor =
    createOwlBrowserExecutor({ ...config.owlBrowser, fetchImpl }) ||
    createUnconfiguredExecutor(integrations.automation.missing);
  const automation = createAutomationRunner({ db, executor, logger, maxConcurrent: config.owlBrowser.maxConcurrent });

  // Film pipeline. Built only when FILM_ENABLED is on; otherwise /api/film/*
  // does not exist and no SGLang, Ray or SkyPilot call can be made.
  const film = config.film.filmEnabled
    ? createFilmStack({ ...config, ...config.film }, { db, storage, billing, seedance, logger, fetchImpl, runners: config.filmRunners })
    : null;
  const api = createProductionApi({
    config,
    db,
    automation,
    library,
    billing,
    tokens,
    seedance,
    storage,
    mailer,
    pipeline,
    loginLimiter,
    globalLoginLimiter,
    helpers,
    logger,
    film,
  });
  return { api, db, library, billing, seedance, storage, pipeline, tokens, automation, film };
}

function createApp(options = {}) {
  const config = loadConfig(process.env, options);
  config.publicOrigin = parsePublicOrigin(config.publicOrigin);
  const limiter = createRateLimiter({
    max: config.rateLimitMax,
    windowMs: config.rateLimitWindowMs,
  });
  validateAdvisorSetting(config.directorAdvisor);
  const { providers, paidProfiles, directProfiles } = createProviders(config);
  const defaultProvider = providers.get(config.videoProvider);
  const profiles = [...DEMO_PROFILES, ...paidProfiles, ...directProfiles];
  // Paid profiles that can actually run (Replicate + direct APIs with keys).
  const runnableProfiles = [...paidProfiles, ...directProfiles.filter((profile) => profile.configured)];
  const jobs = createJobStore(config.dataDir, (name) => providers.get(name));
  const auth = createAuth({ accessKey: config.betaAccessKey, sessionTtlMs: config.sessionTtlMs });
  const spend = createSpendGuard({
    dataDir: config.dataDir,
    dailyBudgetUsd: config.paidDailyBudgetUsd,
    dailyJobLimit: config.paidDailyJobLimit,
    totalJobLimit: config.paidTotalJobLimit,
    quoteTtlMs: config.quoteTtlMs,
    logger: config.logger || console,
  });
  const loginLimiter = createRateLimiter({ max: config.loginRateLimitMax, windowMs: config.loginRateLimitWindowMs });
  const globalLoginLimiter = createRateLimiter({
    max: config.loginRateLimitMax * 10,
    windowMs: config.loginRateLimitWindowMs,
  });
  const staticFiles = createStaticHandler();
  const production = createProductionStack(config, {
    loginLimiter,
    globalLoginLimiter,
    helpers: {
      sendJson,
      readJson,
      readBody,
      requestOrigin: (req) => requestOrigin(req, config),
      clientIp,
      createPlan,
      validateImage: (value, maxBytes) => validateImage(value, maxBytes),
      BriefError,
      RoutingError,
    },
  });
  // The director picks a recipe and walks it. Seedance is the only provider
  // already implemented in this service; every other tool stays a stub.
  // Dry-run is on unless RECIPE_DRY_RUN=false, and even then a job budget is required.
  const recipeDirector = createRecipeDirector({
    seedance: production.seedance,
    dryRun: config.recipeDryRun !== false,
    budgetUsd: config.recipeJobBudgetUsd,
    budgetCredits: config.recipeJobBudgetCredits,
    stepHoldUsd: config.recipeStepHoldUsd,
  });

  // Paid generation is available only when every safeguard is configured.
  function paidStatus() {
    const reasons = [];
    const anyProvider = providers.has('replicate') || runnableProfiles.length > 0;
    if (!anyProvider) {
      reasons.push({
        code: 'provider_not_configured',
        message:
          'Платный провайдер не подключён. Задайте VIDEO_PROVIDER=replicate и REPLICATE_API_TOKEN либо ключ прямого API (HIGGSFIELD_API_KEY, KLING_API_KEY + KLING_SECRET_KEY, MINIMAX_API_KEY, SEEDANCE_API_KEY + SEEDANCE_MODEL).',
      });
    }
    if (!config.paidGenerationEnabled) {
      reasons.push({ code: 'paid_generation_disabled', message: 'Платная генерация выключена (PAID_GENERATION_ENABLED).' });
    }
    if (!auth.configured) {
      reasons.push({ code: 'access_control_not_configured', message: 'Не настроен доступ закрытой беты (BETA_ACCESS_KEY).' });
    }
    if (!spend.limitsConfigured()) {
      reasons.push({ code: 'spend_limits_not_configured', message: 'Не задан дневной бюджет (PAID_DAILY_BUDGET_USD).' });
    }
    if (anyProvider && !runnableProfiles.some((profile) => profile.estimatedCostUsd !== null)) {
      reasons.push({ code: 'price_not_configured', message: 'Ни для одной платной модели не задана оценка стоимости.' });
    }
    return { available: reasons.length === 0, reasons };
  }

  function sessionFor(req) {
    return auth.getSession(req);
  }

  // Cookie-authenticated state-changing requests must come from this origin
  // and carry the session's CSRF token.
  function verifySessionRequest(req, res) {
    const session = sessionFor(req);
    if (!session) {
      sendJson(res, 401, { error: 'auth_required', message: 'Нужен вход в закрытую бету.' });
      return null;
    }
    if (req.headers.origin !== requestOrigin(req, config) || !auth.checkCsrf(req, session)) {
      sendJson(res, 403, { error: 'csrf_failed', message: 'Запрос отклонён защитой от подделки (CSRF).' });
      return null;
    }
    return session;
  }

  // Top-level `aspect` / `duration` are structured overrides of the brief.
  function briefWithOverrides(payload) {
    const brief = payload.brief;
    if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return brief;
    const merged = { ...brief };
    if (payload.aspect !== undefined) merged.aspect = payload.aspect;
    if (payload.duration !== undefined) merged.duration = payload.duration;
    return merged;
  }

  function planFromPayload(payload, hasImage, imageCount) {
    const plan = createPlan(briefWithOverrides(payload), { hasImage });
    const tier = payload.tier === undefined ? 'demo' : payload.tier;
    const modelId = payload.modelId === undefined || payload.modelId === null ? 'auto' : payload.modelId;
    if (typeof modelId !== 'string' || modelId.length > 64) {
      throw new RoutingError('unknown_model', 'Такой модели нет в списке сервера.');
    }
    const selection = selectProfile({ profiles, plan, tier, modelId, hasImage, imageCount });
    return { plan, selection };
  }

  function describeSelection(selection) {
    return {
      mode: selection.mode,
      model: publicProfile(selection.profile),
      clipDuration: selection.clipDuration,
      rationale: selection.rationale,
      rejected: selection.rejected,
      estimateUsd: selection.profile.paid ? estimateFor(selection.profile, selection.clipDuration) : 0,
    };
  }

  function sendDirectorError(res, error) {
    if (error instanceof BriefError) {
      sendJson(res, 400, { error: error.code, field: error.field, message: error.message });
      return true;
    }
    if (error instanceof RoutingError) {
      const status = ['image_too_large', 'invalid_image', 'invalid_chip', 'unknown_model', 'invalid_tier'].includes(error.code) ? 400 : 422;
      const body = { error: error.code, message: error.message };
      if (error.details) body.details = error.details;
      sendJson(res, status, body);
      return true;
    }
    if (error instanceof RecipeError) {
      sendJson(res, error.status || 400, { error: error.code, message: error.message });
      return true;
    }
    return false;
  }

  async function readJson(req, res, limitBytes) {
    const raw = await readBody(req, limitBytes);
    let payload;
    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch {
      sendJson(res, 400, { error: 'invalid_json' });
      return null;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, { error: 'invalid_json' });
      return null;
    }
    return payload;
  }

  const uploadLimitBytes = Math.ceil(config.imageMaxBytes * 1.4) * MAX_IMAGES + 64 * 1024;

  function unconfiguredVideoResponse() {
    const report = integrationReport(config);
    const paid = paidStatus();
    return {
      error: 'provider_not_configured',
      message: paid.available
        ? 'Демо-рендер отключён. Видео создаёт только настроенный провайдер: выберите платную модель.'
        : 'Видео не создано: провайдер не настроен. Сервис не подставляет демо-ролик.',
      missing: [...report.replicate.missing, ...report.seedance.missing],
      ...(paid.available ? {} : { reasons: paid.reasons }),
    };
  }

  // A paid direct-API profile was chosen but its keys are not set: say exactly
  // which variable is missing instead of a generic "not configured".
  function sendMissingKey(res, profile) {
    if (!profile.paid || profile.configured !== false) return false;
    sendJson(res, 503, {
      error: `API key not configured: ${profile.missingKeys.join(', ')}`,
      message: `Ключ провайдера не задан на сервере: ${profile.missingKeys.join(', ')}.`,
      missing: profile.missingKeys.slice(),
    });
    return true;
  }

  function startJob(job, provider, spec) {
    provider.start(
      job,
      (patch) => {
        try {
          jobs.update(job.id, patch);
        } catch (error) {
          console.error(`failed to persist job ${job.id}: ${error.code || 'error'}`);
        }
      },
      spec,
    );
  }

  // Everything after the body is read is synchronous up to provider.start(),
  // so concurrent requests cannot both pass the limit/idempotency checks.
  function createPaidJob(req, res, payload, plan, selection, images, chips) {
    const status = paidStatus();
    if (!status.available) {
      sendJson(res, 403, { error: 'paid_generation_locked', reasons: status.reasons });
      return;
    }
    const session = verifySessionRequest(req, res);
    if (!session) return;
    if (!spend.isValidIdempotencyKey(payload.idempotencyKey)) {
      sendJson(res, 400, { error: 'idempotency_key_required' });
      return;
    }
    const existingId = spend.findIdempotent(payload.idempotencyKey);
    if (existingId) {
      const existing = jobs.get(existingId);
      if (!existing) {
        sendJson(res, 409, { error: 'idempotency_key_reused', message: 'Этот ключ уже использован.' });
        return;
      }
      sendJson(res, 200, { job: existing, idempotentReplay: true });
      return;
    }
    if (payload.confirmPaid !== true) {
      sendJson(res, 400, { error: 'confirmation_required', message: 'Подтвердите платный запуск.' });
      return;
    }
    const quote = spend.getQuote(payload.quoteId);
    if (!quote || quote.sessionId !== session.id) {
      sendJson(res, 400, { error: 'quote_invalid', message: 'Сначала получите оценку стоимости.' });
      return;
    }
    if (quote.jobId) {
      sendJson(res, 409, { error: 'quote_already_used', jobId: quote.jobId });
      return;
    }
    if (quote.expiresAt <= Date.now()) {
      sendJson(res, 409, { error: 'quote_expired', message: 'Оценка устарела — запросите новую.' });
      return;
    }
    const { profile, clipDuration } = selection;
    if (
      quote.profileId !== profile.id ||
      quote.briefHash !== plan.briefHash ||
      quote.imageSha256 !== imagesFingerprint(images) ||
      quote.clipDuration !== clipDuration
    ) {
      sendJson(res, 409, { error: 'quote_mismatch', message: 'Бриф или модель изменились после оценки.' });
      return;
    }
    const provider = providers.get(profile.provider);
    if (!provider) {
      sendJson(res, 400, { error: 'provider_not_enabled', enabled: Array.from(providers.keys()) });
      return;
    }
    if (provider.canAccept && !provider.canAccept()) {
      sendJson(res, 503, { error: 'provider_busy' }, { 'Retry-After': '30' });
      return;
    }
    const limit = spend.check(quote.estimateUsd);
    if (limit) {
      sendJson(res, 403, { error: limit.code, message: limit.message, spend: spend.status() });
      return;
    }
    const input = buildProviderInput(profile, plan, { clipDuration, images, ...chips });
    const job = jobs.create(plan.modelPrompt, provider, Date.now(), {
      paid: true,
      modelId: profile.id,
      modelLabel: profile.label,
      modelKind: profile.kind,
      clipDuration,
      estimatedCostUsd: quote.estimateUsd,
      brief: plan.brief,
      plan,
      hasImage: images.length > 0,
      imageCount: images.length,
      chips,
    });
    spend.reserve({ quote, idempotencyKey: payload.idempotencyKey, jobId: job.id });
    startJob(job, provider, { model: profile.parsedModel, input });
    sendJson(res, 201, { job, spend: spend.status() });
  }

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);
    res.setHeader('Vary', 'Origin');

    const origin = req.headers.origin;
    const sameOrigin = Boolean(origin) && origin === requestOrigin(req, config);

    if (origin && !sameOrigin && !config.allowedOrigins.includes(origin)) {
      sendJson(res, 403, { error: 'origin_not_allowed' });
      return;
    }
    if (origin && !sameOrigin) {
      // Credentials are intentionally not allowed cross-origin: the session
      // cookie is SameSite=Strict and only the same-origin UI can use paid
      // actions. Allowed cross-origin clients get the public demo API only.
      res.setHeader('Access-Control-Allow-Origin', origin);
    }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = stripTrailingSlashes(url.pathname) || '/';

    if (!pathname.startsWith('/api/') && staticFiles.handle(req, res, pathname)) {
      return;
    }

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname.startsWith('/api/')) {
      const { allowed, remaining, resetAt } = limiter.check(clientIp(req));
      res.setHeader('X-RateLimit-Limit', String(config.rateLimitMax));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      if (!allowed) {
        const retryAfter = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000));
        sendJson(
          res,
          429,
          { error: 'rate_limit_exceeded', retryAfterSeconds: retryAfter },
          { 'Retry-After': String(retryAfter) },
        );
        return;
      }
    }

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const checks = await production.api.health();
        sendJson(res, checks.database === 'ok' ? 200 : 503, {
          status: checks.database === 'ok' ? 'ok' : 'degraded',
          uptimeSeconds: Math.floor(process.uptime()),
          timestamp: new Date().toISOString(),
          videoProvider: defaultProvider.name,
          realVideoGeneration: defaultProvider.realVideoGeneration,
          paidGenerationEnabled: paidStatus().available,
          checks,
          integrations: checks.integrations,
        });
        return;
      }

      if (await production.api.handle(req, res, pathname)) return;

      if (req.method === 'GET' && pathname === '/api/config') {
        const session = sessionFor(req);
        sendJson(res, 200, {
          service: 'rezhisser-video-service',
          videoProvider: defaultProvider.name,
          director: {
            engine: ENGINE,
            label: 'Режиссёр по правилам (без ИИ)',
            llmAdvisor: 'none',
            recipes: {
              engine: recipeDirector.engine,
              count: recipeDirector.size,
              dryRun: config.recipeDryRun !== false,
              liveCallsEnabled: config.recipeDryRun === false,
            },
          },
          options: briefOptions(),
          // Direct providers without keys stay hidden from the picker.
          models: profiles.filter((profile) => profile.configured !== false).map(publicProfile),
          paid: paidStatus(),
          auth: { configured: auth.configured, authenticated: Boolean(session) },
          limits: {
            imageMaxBytes: config.imageMaxBytes,
            quoteTtlSeconds: Math.round(config.quoteTtlMs / 1000),
          },
          integrations: integrationReport(config),
        });
        return;
      }

      if (pathname === '/api/session') {
        if (req.method === 'GET') {
          const session = sessionFor(req);
          sendJson(
            res,
            200,
            session
              ? {
                  authenticated: true,
                  csrfToken: session.csrfToken,
                  expiresAt: new Date(session.expiresAt).toISOString(),
                  spend: spend.status(),
                }
              : { authenticated: false, configured: auth.configured },
            { 'Cache-Control': 'no-store' },
          );
          return;
        }
        if (req.method === 'POST') {
          if (!sameOrigin) {
            sendJson(res, 403, { error: 'csrf_failed', message: 'Вход возможен только со страницы сервиса.' });
            return;
          }
          if (!auth.configured) {
            sendJson(res, 503, { error: 'access_control_not_configured', message: 'Вход в бету не настроен.' });
            return;
          }
          const ip = clientIp(req);
          const perIp = loginLimiter.check(ip);
          const global = globalLoginLimiter.check('global');
          if (!perIp.allowed || !global.allowed) {
            const retryAfter = Math.max(1, Math.ceil((Math.max(perIp.resetAt, global.resetAt) - Date.now()) / 1000));
            sendJson(res, 429, { error: 'too_many_login_attempts', retryAfterSeconds: retryAfter }, { 'Retry-After': String(retryAfter) });
            return;
          }
          const payload = await readJson(req, res, 4 * 1024);
          if (!payload) return;
          if (!auth.verifyKey(payload.accessKey)) {
            sendJson(res, 401, { error: 'invalid_access_key', message: 'Неверный ключ доступа.' });
            return;
          }
          const session = auth.createSession();
          sendJson(
            res,
            200,
            { authenticated: true, csrfToken: session.csrfToken, expiresAt: new Date(session.expiresAt).toISOString(), spend: spend.status() },
            { 'Set-Cookie': auth.sessionCookie(session, isSecureRequest(req, config)), 'Cache-Control': 'no-store' },
          );
          return;
        }
        if (req.method === 'DELETE') {
          const session = verifySessionRequest(req, res);
          if (!session) return;
          auth.destroySession(session);
          sendJson(res, 200, { authenticated: false }, { 'Set-Cookie': auth.clearCookie(isSecureRequest(req, config)) });
          return;
        }
      }

      if (req.method === 'POST' && pathname === '/api/director/plan') {
        const payload = await readJson(req, res, 64 * 1024);
        if (!payload) return;
        try {
          const hasBrief = payload.brief !== undefined && payload.brief !== null;
          const hasRequest = typeof payload.request === 'string' && payload.request.trim();
          const imageCount = Number.isInteger(payload.imageCount) && payload.imageCount >= 0 && payload.imageCount <= MAX_IMAGES
            ? payload.imageCount
            : payload.hasImage === true ? 1 : 0;
          if (!hasBrief && !hasRequest) planFromPayload(payload, imageCount > 0, imageCount);
          let plan = null;
          let selection = null;
          if (hasBrief) {
            const planned = planFromPayload(payload, imageCount > 0, imageCount);
            plan = planned.plan;
            selection = describeSelection(planned.selection);
          }
          let recipes = null;
          if (hasRequest) {
            recipes = await recipeDirector.handle({
              text: payload.request,
              files: payload.files,
              dryRun: payload.dryRun,
              budgetUsd: payload.budgetUsd,
              budgetCredits: payload.budgetCredits,
            });
          }
          sendJson(res, 200, {
            ...(plan ? { plan, selection } : {}),
            ...(recipes ? { recipes } : {}),
          });
        } catch (error) {
          if (!sendDirectorError(res, error)) throw error;
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/director/recipes') {
        const payload = await readJson(req, res, 64 * 1024);
        if (!payload) return;
        try {
          const recipes = await recipeDirector.handle({
            text: payload.request,
            files: payload.files,
            dryRun: payload.dryRun,
            budgetUsd: payload.budgetUsd,
            budgetCredits: payload.budgetCredits,
          });
          sendJson(res, 200, recipes);
        } catch (error) {
          if (!sendDirectorError(res, error)) throw error;
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/quotes') {
        const status = paidStatus();
        if (!status.available) {
          sendJson(res, 403, { error: 'paid_generation_locked', reasons: status.reasons });
          return;
        }
        const session = verifySessionRequest(req, res);
        if (!session) return;
        const payload = await readJson(req, res, uploadLimitBytes);
        if (!payload) return;
        try {
          const images = validateImages(payload, config.imageMaxBytes);
          normalizeChips(payload);
          const { plan, selection } = planFromPayload({ ...payload, tier: 'paid' }, images.length > 0, images.length);
          if (sendMissingKey(res, selection.profile)) return;
          if (!selection.profile.paid) {
            sendJson(res, 400, { error: 'not_a_paid_model', message: 'Демо-модели бесплатны, оценка не нужна.' });
            return;
          }
          const estimateUsd = estimateFor(selection.profile, selection.clipDuration);
          if (estimateUsd === null) {
            sendJson(res, 409, { error: 'price_not_configured', message: 'Оператор не задал оценку стоимости для этой модели.' });
            return;
          }
          const limit = spend.check(estimateUsd);
          if (limit) {
            sendJson(res, 403, { error: limit.code, message: limit.message, spend: spend.status() });
            return;
          }
          const quote = spend.issueQuote({
            sessionId: session.id,
            profileId: selection.profile.id,
            briefHash: plan.briefHash,
            imageSha256: imagesFingerprint(images),
            estimateUsd,
            clipDuration: selection.clipDuration,
          });
          sendJson(res, 201, {
            quote: {
              id: quote.id,
              estimateUsd,
              currency: 'USD',
              expiresAt: new Date(quote.expiresAt).toISOString(),
              clipDuration: selection.clipDuration,
              priceVerifiedAt: selection.profile.priceVerifiedAt,
              priceSource: selection.profile.priceSource,
              warnings: PAID_WARNINGS,
            },
            plan,
            selection: describeSelection(selection),
            spend: spend.status(),
          });
        } catch (error) {
          if (!sendDirectorError(res, error)) throw error;
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/jobs') {
        const payload = await readJson(req, res, uploadLimitBytes);
        if (!payload) return;
        const forbidden = FORBIDDEN_JOB_FIELDS.find((field) =>
          Object.prototype.hasOwnProperty.call(payload, field),
        );
        if (forbidden) {
          sendJson(res, 400, { error: 'field_not_allowed', field: forbidden });
          return;
        }

        if (payload.brief !== undefined) {
          if (payload.provider !== undefined || payload.prompt !== undefined) {
            sendJson(res, 400, { error: 'field_not_allowed', field: payload.provider !== undefined ? 'provider' : 'prompt' });
            return;
          }
          try {
            const images = validateImages(payload, config.imageMaxBytes);
            const chips = normalizeChips(payload);
            const { plan, selection } = planFromPayload(payload, images.length > 0, images.length);
            if (sendMissingKey(res, selection.profile)) return;
            if (selection.profile.paid) {
              createPaidJob(req, res, payload, plan, selection, images, chips);
              return;
            }
            sendJson(res, 503, unconfiguredVideoResponse());
          } catch (error) {
            if (!sendDirectorError(res, error)) throw error;
          }
          return;
        }

        let provider = defaultProvider;
        if (payload.provider !== undefined) {
          if (typeof payload.provider !== 'string' || !KNOWN_PROVIDERS.includes(payload.provider)) {
            sendJson(res, 400, { error: 'unsupported_provider', supported: KNOWN_PROVIDERS });
            return;
          }
          provider = providers.get(payload.provider);
          if (!provider) {
            sendJson(res, 400, {
              error: 'provider_not_enabled',
              enabled: Array.from(providers.keys()),
            });
            return;
          }
        }
        const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
        if (!prompt) {
          sendJson(res, 400, { error: 'prompt_required' });
          return;
        }
        if (prompt.length > 2000) {
          sendJson(res, 400, { error: 'prompt_too_long' });
          return;
        }
        if (provider.realVideoGeneration) {
          // Billable providers are never reachable through the public
          // prompt-only API: they require the private-beta session, a
          // server-issued quote and explicit confirmation.
          if (!sessionFor(req)) {
            sendJson(res, 401, { error: 'auth_required', message: 'Платная генерация доступна только в закрытой бете.' });
            return;
          }
          sendJson(res, 400, { error: 'quote_required', message: 'Используйте бриф, оценку (/api/quotes) и подтверждение.' });
          return;
        }
        sendJson(res, 503, unconfiguredVideoResponse());
        return;
      }

      if (req.method === 'GET' && pathname === '/api/jobs') {
        const all = jobs.list();
        // Paid jobs (real outputs) are visible only inside the private beta.
        const visible = sessionFor(req) ? all : all.filter(isLocalSimulationJob);
        // The list is a summary: briefs and plans are only returned by id.
        sendJson(res, 200, { jobs: visible.map(({ brief, plan, ...summary }) => summary) });
        return;
      }

      const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (req.method === 'GET' && jobMatch) {
        const job = jobs.get(decodeURIComponent(jobMatch[1]));
        if (!job) {
          sendJson(res, 404, { error: 'job_not_found' });
          return;
        }
        if (!isLocalSimulationJob(job) && !sessionFor(req)) {
          sendJson(res, 401, { error: 'auth_required' });
          return;
        }
        sendJson(res, 200, { job });
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      const statusCode = error && error.statusCode ? error.statusCode : 500;
      if (!res.headersSent) {
        sendJson(res, statusCode, {
          error: statusCode === 413 ? 'payload_too_large' : 'internal_error',
        });
      }
    }
  });

  function closeProviders() {
    for (const provider of providers.values()) provider.close();
    production.pipeline.close();
    production.automation.close();
    if (production.film) {
      production.film.orders.close();
      production.film.pipeline.close();
    }
  }

  return {
    server,
    config,
    jobs,
    limiter,
    providers,
    profiles,
    auth,
    spend,
    paidStatus,
    closeProviders,
    db: production.db,
    library: production.library,
    billing: production.billing,
    seedance: production.seedance,
    storage: production.storage,
    pipeline: production.pipeline,
    tokens: production.tokens,
    automation: production.automation,
    film: production.film,
  };
}

function start(options = {}) {
  let app;
  try {
    app = createApp(options);
  } catch (error) {
    console.error(`configuration error: ${error.message}`);
    process.exit(1);
  }
  const ready = app.config.autoMigrate ? app.db.migrate() : Promise.resolve();
  ready
    .then(() => {
      listen();
      // Film jobs are not resumed: interrupted ones are failed and refunded,
      // and clusters they left behind are torn down.
      // The background-removal model is fetched once here, off the request path.
      if (app.film) app.film.photos.warmup().then((state) => console.log(`film photo tools: ${state.reason}`)).catch(() => null);
      return Promise.all([
        app.pipeline.resume(),
        app.automation.resume(),
        app.film ? app.film.orders.recover() : null,
        app.film ? app.film.pipeline.recover() : null,
      ]);
    })
    .catch((error) => {
      console.error(`database error: ${error.code || error.message}`);
      process.exit(1);
    });
  const listen = () => app.server.listen(app.config.port, app.config.host, () => {
    const address = app.server.address();
    console.log(`rezhisser-video-service listening on http://${app.config.host}:${address.port}`);
    console.log(`data directory: ${app.config.dataDir}`);
    console.log(`video provider: ${app.config.videoProvider}`);
    console.log(`database: ${app.db.kind}${app.db.kind === 'memory' ? ' (development only — set DATABASE_URL)' : ''}`);
    const integrations = integrationReport(app.config);
    for (const item of Object.values(integrations)) {
      const missing = item.missing.length ? ` (missing ${item.missing.join(', ')})` : '';
      console.log(`${item.id}: ${item.configured ? 'configured' : 'not configured'}${missing}`);
    }
    const paid = app.paidStatus();
    console.log(
      paid.available
        ? 'paid generation: AVAILABLE for private-beta sessions (quote + confirmation required)'
        : `paid generation: locked (${paid.reasons.map((reason) => reason.code).join(', ')})`,
    );
  });

  const shutdown = (signal) => {
    console.log(`received ${signal}, shutting down`);
    app.closeProviders();
    app.server.close(() => {
      app.db.close().catch(() => null);
      console.log('server closed');
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 10000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  return app;
}

// Loads KEY=VALUE lines from .env without overriding variables already set.
// Values are never logged. Missing file is fine: `npm start` still boots.
function loadEnvFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    throw error;
  }
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim().replace(/^export\s+/, '');
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

if (require.main === module) {
  loadEnvFile(path.join(process.cwd(), '.env'));
  start();
}

module.exports = { createApp, start, loadConfig, loadEnvFile, DEFAULT_ALLOWED_ORIGINS, KNOWN_PROVIDERS };
