'use strict';

// Real I2V + structured params: two photos, chips as fields, capability table
// and dimming of unsupported chips/slots. Every network call is faked.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEMO_PROFILES,
  loadPaidProfiles,
  buildProviderInput,
  selectProfile,
  normalizeChips,
  validateImages,
  imagesFingerprint,
  publicProfile,
  cameraControlFor,
  STYLE_CHIPS,
  LIGHT_CHIPS,
  CAMERA_CHIPS,
} = require('../src/models.js');
const { createPlan } = require('../src/director.js');
const { createSeedanceProvider, CAPABILITIES: SEEDANCE_CAPS } = require('../src/providers/seedance.js');
const P = require('../public/prompt-presets.js');
const { PUBLIC_DIR } = require('../src/static.js');
const beta = require('./helpers/beta.js');

const KLING = {
  id: 'kling-i2v',
  label: 'Kling 2.1 (фото → видео)',
  kind: 'image-to-video',
  replicateModel: 'kwaivgi/kling-v2.1',
  input: { prompt: 'prompt', image: 'start_image', image2: 'reference_image', cameraControl: 'camera_control', duration: 'duration' },
  durations: [5, 10],
  estimatedCostUsd: 0.5,
};
const WAN = {
  id: 'wan-i2v',
  label: 'Wan 2.5 (фото → видео)',
  kind: 'image-to-video',
  replicateModel: 'wan-video/wan-2.5-i2v',
  input: { prompt: 'prompt', image: 'image' },
  estimatedCostUsd: 0.3,
};
const VEO = {
  id: 'veo-t2v',
  label: 'Veo (текст → видео)',
  kind: 'text-to-video',
  replicateModel: 'google/veo-3',
  input: { prompt: 'prompt' },
  estimatedCostUsd: 1,
};

const IMG_A = { dataUrl: 'data:image/png;base64,AAAA', sha256: 'a' };
const IMG_B = { dataUrl: 'data:image/png;base64,BBBB', sha256: 'b' };
// A second, byte-different PNG (trailing byte after IEND) so the two photos get different hashes.
const PNG_2 = `data:image/png;base64,${Buffer.concat([Buffer.from(beta.PNG_1PX.split(',')[1], 'base64'), Buffer.from([0])]).toString('base64')}`;

function plan(hasImage = true) {
  return createPlan(beta.BRIEF, { hasImage });
}

test('capability table: every profile declares supportsI2V / supportsCameraControl / maxImages', () => {
  const [kling, wan, veo] = loadPaidProfiles({ profilesJson: JSON.stringify([KLING, WAN, VEO]) });
  assert.deepEqual({ ...kling.capabilities }, { supportsI2V: true, supportsCameraControl: true, maxImages: 2 });
  assert.deepEqual({ ...wan.capabilities }, { supportsI2V: true, supportsCameraControl: false, maxImages: 1 });
  assert.deepEqual({ ...veo.capabilities }, { supportsI2V: false, supportsCameraControl: false, maxImages: 0 });
  for (const profile of DEMO_PROFILES) {
    assert.equal(profile.capabilities.supportsI2V, profile.kind === 'image-to-video', profile.id);
    assert.equal(profile.capabilities.supportsCameraControl, false, profile.id);
  }
  assert.deepEqual(publicProfile(kling).capabilities, { supportsI2V: true, supportsCameraControl: true, maxImages: 2 });
  assert.deepEqual({ ...SEEDANCE_CAPS }, { supportsI2V: true, supportsCameraControl: false, maxImages: 2 });
});

test('text-to-video profiles may not map image2', () => {
  assert.throws(
    () => loadPaidProfiles({ profilesJson: JSON.stringify([{ ...VEO, input: { prompt: 'prompt', image2: 'ref' } }]) }),
    (error) => error.code === 'provider_misconfigured',
  );
});

test('buildProviderInput sends both photos, camera_control and a style/light suffix', () => {
  const [kling] = loadPaidProfiles({ profilesJson: JSON.stringify([KLING]) });
  const p = plan();
  const input = buildProviderInput(kling, p, {
    clipDuration: 5,
    images: [IMG_A, IMG_B],
    cameraChip: 'push',
    styleChips: ['cinematic', 'noir'],
    lightChip: 'golden',
  });
  assert.equal(input.start_image, IMG_A.dataUrl);
  assert.equal(input.reference_image, IMG_B.dataUrl);
  assert.deepEqual(input.camera_control, { type: 'simple', config: { horizontal: 0, vertical: 0, pan: 0, tilt: 0, roll: 0, zoom: -5 } });
  assert.equal(input.duration, 5);
  assert.ok(input.prompt.startsWith(p.modelPrompt));
  assert.ok(input.prompt.includes(STYLE_CHIPS.cinematic));
  assert.ok(input.prompt.includes(STYLE_CHIPS.noir));
  assert.ok(input.prompt.includes(LIGHT_CHIPS.golden));
  assert.ok(input.prompt.includes('reference image'), 'outfit/location reference is explained in the prompt');
  assert.ok(!input.prompt.includes(CAMERA_CHIPS.push.prompt), 'native camera move is not duplicated in text');
});

test('models without camera_control or image2 get the move in text and only one photo', () => {
  const [wan] = loadPaidProfiles({ profilesJson: JSON.stringify([WAN]) });
  const p = plan();
  const input = buildProviderInput(wan, p, { clipDuration: 5, images: [IMG_A, IMG_B], cameraChip: 'orbit' });
  assert.equal(input.image, IMG_A.dataUrl);
  assert.equal(input.camera_control, undefined);
  assert.equal(Object.values(input).includes(IMG_B.dataUrl), false);
  assert.ok(input.prompt.includes(CAMERA_CHIPS.orbit.prompt));
  // Legacy single `image` keeps working and adds nothing when no chips are sent.
  assert.deepEqual(buildProviderInput(wan, p, { clipDuration: 5, image: IMG_A }), { prompt: p.modelPrompt, image: IMG_A.dataUrl });
});

test('camera chips map to official Kling camera_control shapes; prompt-only moves return null', () => {
  assert.deepEqual(cameraControlFor('orbit'), { type: 'right_turn_forward' });
  assert.deepEqual(cameraControlFor('drone'), { type: 'forward_up' });
  assert.equal(cameraControlFor('handheld'), null);
  assert.equal(cameraControlFor('nope'), null);
  for (const id of Object.keys(CAMERA_CHIPS)) {
    const control = cameraControlFor(id);
    if (control && control.config) {
      const nonZero = Object.values(control.config).filter((v) => v !== 0);
      assert.equal(nonZero.length, 1, `${id}: one axis`);
      assert.ok(Math.abs(nonZero[0]) <= 10);
    }
  }
});

test('server chip whitelists match the prompt-studio chips', () => {
  assert.deepEqual(Object.keys(STYLE_CHIPS).sort(), P.findGroup('style').chips.map((c) => c.id).sort());
  assert.deepEqual(Object.keys(LIGHT_CHIPS).sort(), P.findGroup('light').chips.map((c) => c.id).sort());
  assert.deepEqual(Object.keys(CAMERA_CHIPS).sort(), P.findGroup('camera').chips.map((c) => c.id).sort());
});

test('normalizeChips rejects unknown ids and too many styles', () => {
  assert.deepEqual(normalizeChips({}), { cameraChip: null, styleChips: [], lightChip: null });
  assert.deepEqual(normalizeChips({ cameraChip: 'pan', styleChips: ['anime', 'anime'], lightChip: 'night' }), {
    cameraChip: 'pan',
    styleChips: ['anime'],
    lightChip: 'night',
  });
  for (const bad of [{ cameraChip: 'zoom-in' }, { styleChips: ['x'] }, { styleChips: 'anime' }, { styleChips: ['anime', 'noir', 'oil', 'vhs'] }, { lightChip: 5 }]) {
    assert.throws(() => normalizeChips(bad), (error) => error.code === 'invalid_chip', JSON.stringify(bad));
  }
});

test('validateImages: images[] or legacy image, at most two, character first', () => {
  const max = 64 * 1024;
  assert.deepEqual(validateImages({}, max), []);
  assert.equal(validateImages({ image: beta.PNG_1PX }, max).length, 1);
  const two = validateImages({ images: [beta.PNG_1PX, PNG_2] }, max);
  assert.equal(two.length, 2);
  assert.equal(imagesFingerprint(two), `${two[0].sha256}:${two[1].sha256}`);
  assert.equal(imagesFingerprint([two[0]]), two[0].sha256, 'single photo keeps the old quote fingerprint');
  assert.throws(() => validateImages({ images: [beta.PNG_1PX, beta.PNG_1PX, beta.PNG_1PX] }, max), (e) => e.code === 'invalid_image');
  assert.throws(() => validateImages({ images: [null, beta.PNG_1PX] }, max), (e) => e.code === 'image_required');
  assert.throws(() => validateImages({ image: beta.PNG_1PX, images: [beta.PNG_1PX] }, max), (e) => e.code === 'invalid_image');
});

test('routing: a second photo needs a model with maxImages 2', () => {
  const paid = loadPaidProfiles({ profilesJson: JSON.stringify([KLING, WAN]) });
  const p = plan();
  assert.equal(selectProfile({ profiles: paid, plan: p, tier: 'paid', hasImage: true, imageCount: 2 }).profile.id, 'kling-i2v');
  assert.throws(
    () => selectProfile({ profiles: paid, plan: p, tier: 'paid', modelId: 'wan-i2v', hasImage: true, imageCount: 2 }),
    (error) => error.code === 'reference_not_supported',
  );
});

test('Seedance sends the reference photo as a reference_image content item', () => {
  const provider = createSeedanceProvider({ apiKey: 'k', model: 'seedance-2-5', fetchImpl: async () => null });
  const body = provider.buildRequest({ prompt: 'p', image: 'https://x/a.png', image2: 'https://x/b.png', aspect: '9:16', duration: 5 });
  assert.deepEqual(
    body.content.map((item) => item.role || item.type),
    ['text', 'first_frame', 'reference_image'],
  );
  assert.equal(body.camera_control, undefined, 'Seedance has no camera_control parameter');
  const single = provider.buildRequest({ prompt: 'p', image2: 'https://x/b.png', duration: 5 });
  assert.equal(single.content.length, 1, 'a reference without the character photo is not sent');
  assert.throws(() => createSeedanceProvider({ apiKey: 'k', model: 'm', referenceRole: 'bogus' }));
});

test('dimming: capability state per model and auto mode, structured chips skip unsupported camera', () => {
  const models = [
    { id: 'demo-cinematic', paid: false, capabilities: { supportsI2V: false, supportsCameraControl: false, maxImages: 0 } },
    { id: 'demo-product-photo', paid: false, capabilities: { supportsI2V: true, supportsCameraControl: false, maxImages: 1 } },
    { id: 'kling-i2v', paid: true, capabilities: { supportsI2V: true, supportsCameraControl: true, maxImages: 2 } },
    { id: 'wan-i2v', paid: true, capabilities: { supportsI2V: true, supportsCameraControl: false, maxImages: 1 } },
  ];
  const wan = P.capabilityState(models, 'wan-i2v', 'paid');
  assert.equal(P.capabilityAllows(wan, P.GROUP_CAPABILITY.camera), false, 'camera chips dimmed for Wan');
  assert.equal(P.capabilityAllows(wan, 'supportsI2V', 2), false, 'reference slot dimmed for Wan');
  const kling = P.capabilityState(models, 'kling-i2v', 'paid');
  assert.equal(P.capabilityAllows(kling, P.GROUP_CAPABILITY.camera), true);
  assert.equal(P.capabilityAllows(kling, 'supportsI2V', 2), true);
  const autoPaid = P.capabilityState(models, 'auto', 'paid');
  assert.deepEqual(autoPaid, { supportsI2V: true, supportsCameraControl: true, maxImages: 2 });
  const autoDemo = P.capabilityState(models, 'auto', 'demo');
  assert.deepEqual(autoDemo, { supportsI2V: true, supportsCameraControl: false, maxImages: 1 });

  const selected = { style: ['cinematic'], camera: ['push', 'pan'], light: 'golden' };
  assert.deepEqual(P.structuredChips(selected, kling), { cameraChip: 'push', styleChips: ['cinematic'], lightChip: 'golden' });
  assert.equal(P.structuredChips(selected, wan).cameraChip, null);
});

test('UI wiring: two upload slots, capability attributes and dimming CSS', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(PUBLIC_DIR, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(PUBLIC_DIR, 'app.css'), 'utf8');
  assert.match(html, /id="f-image"[^>]*type="file"/);
  assert.match(html, /id="f-image2"[^>]*type="file"/);
  assert.match(html, /Персонаж/);
  assert.match(html, /Референс \(одежда \/ локация\)/);
  assert.match(html, /id="slot-reference" data-capability="supportsI2V" data-min-images="2"/);
  assert.match(css, /\.is-unsupported\s*\{\s*opacity:\s*0\.4;\s*pointer-events:\s*none;\s*\}/);
  assert.match(js, /body\.images = images/);
  assert.match(js, /body\.cameraChip/);
  assert.match(js, /body\.styleChips/);
  assert.match(js, /body\.lightChip/);
  assert.match(js, /function applyCapabilities/);
  assert.doesNotMatch(js, /body\.image = /, 'the old single-image field is no longer sent');
});

test('HTTP: /api/config exposes capabilities; paid job sends two photos and native camera_control', async () => {
  const fake = beta.fakeReplicate();
  await beta.withServer(
    beta.paidOptions({ fetchImpl: fake.fetchImpl, modelProfilesJson: JSON.stringify([KLING, WAN]) }),
    async ({ base }) => {
      const browser = beta.client(base);
      const config = await browser.get('/api/config');
      assert.equal(config.status, 200);
      const kling = config.json.models.find((m) => m.id === 'kling-i2v');
      assert.deepEqual(kling.capabilities, { supportsI2V: true, supportsCameraControl: true, maxImages: 2 });
      for (const model of config.json.models) assert.ok(model.capabilities, model.id);

      assert.equal((await browser.login()).status, 200);
      const body = {
        brief: beta.BRIEF,
        modelId: 'kling-i2v',
        images: [beta.PNG_1PX, PNG_2],
        cameraChip: 'pull',
        styleChips: ['luxury'],
        lightChip: 'studio',
      };
      const bad = await browser.quote({ ...body, cameraChip: 'teleport' });
      assert.equal(bad.status, 400);
      assert.equal(bad.json.error, 'invalid_chip');

      const { quote, job } = await browser.quoteAndRun(body);
      assert.equal(quote.status, 201, JSON.stringify(quote.json));
      assert.equal(job.status, 201, JSON.stringify(job.json));
      await browser.waitForTerminal(job.json.job.id);
      const create = fake.calls.find((call) => call.method === 'POST');
      assert.equal(create.body.input.start_image, beta.PNG_1PX);
      assert.equal(create.body.input.reference_image, PNG_2);
      assert.deepEqual(create.body.input.camera_control.config.zoom, 5);
      assert.ok(create.body.input.prompt.includes(STYLE_CHIPS.luxury));
      assert.ok(create.body.input.prompt.includes(LIGHT_CHIPS.studio));

      // A quote for one photo does not cover a job with two.
      const single = await browser.quote({ ...body, images: [beta.PNG_1PX] });
      assert.equal(single.status, 201);
      const mismatch = await browser.post('/api/jobs', {
        ...body,
        tier: 'paid',
        quoteId: single.json.quote.id,
        confirmPaid: true,
        idempotencyKey: beta.newIdempotencyKey(),
      });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.json.error, 'quote_mismatch');

      const wanTwo = await browser.quote({ ...body, modelId: 'wan-i2v' });
      assert.equal(wanTwo.status, 422);
      assert.equal(wanTwo.json.error, 'reference_not_supported');
    },
  );
});
