'use strict';

// «Студия промта»: данные чипсов/шаблонов, сборка промта и его путь в план.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const P = require('../public/prompt-presets.js');
const { createPlan, validateBrief, DURATIONS } = require('../src/director.js');
const { PUBLIC_DIR } = require('../src/static.js');
const beta = require('./helpers/beta.js');

test('chip groups cover every block and styles are 30+', () => {
  const ids = P.GROUPS.map((g) => g.id);
  assert.deepEqual(ids, ['scenario', 'style', 'aspect', 'duration', 'camera', 'light']);
  assert.ok(P.findGroup('style').chips.length >= 30);
  assert.deepEqual(P.findGroup('aspect').chips.map((c) => c.id), ['9:16', '16:9', '1:1', '4:5']);
  assert.deepEqual(P.findGroup('duration').chips.map((c) => c.id), ['5', '8', '10', '15']);
  for (const d of P.findGroup('duration').chips) assert.ok(DURATIONS.includes(Number(d.id)), `backend accepts ${d.id}s`);
  for (const group of P.GROUPS) {
    const seen = new Set();
    for (const chip of group.chips) {
      assert.ok(!seen.has(chip.id), `${group.id}/${chip.id} unique`);
      seen.add(chip.id);
      if (chip.badge) assert.ok(P.BADGES[chip.badge], `badge ${chip.badge}`);
    }
  }
});

test('every scenario has 4–6 templates whose chips exist', () => {
  for (const scenario of P.findGroup('scenario').chips) {
    const list = P.templatesFor(scenario.id);
    assert.ok(list.length >= 4 && list.length <= 6, `${scenario.id}: ${list.length}`);
    for (const tpl of list) {
      assert.ok(tpl.title && tpl.preview && tpl.body, tpl.id);
      assert.match(tpl.body, /0–\d+ с:/, `${tpl.id} has a per-second timeline`);
      if (tpl.badge) assert.ok(P.BADGES[tpl.badge]);
      for (const [groupId, value] of Object.entries(tpl.chips)) {
        const group = P.findGroup(groupId);
        assert.ok(group, `${tpl.id}: group ${groupId}`);
        for (const id of [].concat(value)) assert.ok(group.chips.some((c) => c.id === id), `${tpl.id}: ${groupId}/${id}`);
      }
    }
  }
});

test('compose: format/camera → scene → style/light → negative; keep face for photo and selfie', () => {
  const out = P.compose(
    { scenario: 'product', style: ['cinematic', 'neon'], aspect: '9:16', duration: '8', camera: ['orbit'], light: 'golden' },
    { mode: 'text', text: 'Кроссовок на подиуме' },
  );
  const lines = out.prompt.split('\n');
  assert.match(lines[0], /^Формат: вертикальный кадр 9:16, 8 секунд\. Камера: облёт/);
  assert.match(lines[1], /^Кадр: Рекламный ролик товара\. Кроссовок на подиуме\.$/);
  assert.match(lines[2], /^Стиль: кинематографичный.*неоновое свечение.*Свет: тёплый свет золотого часа\.$/);
  assert.ok(!out.prompt.includes('keep exact face'));
  assert.match(out.negative, /без лишних пальцев/);
  assert.match(out.full, /Негатив: .*водяных знаков/);

  assert.ok(P.compose({}, { mode: 'image', text: 'x' }).prompt.includes('keep exact face'));
  assert.ok(P.compose({ scenario: 'selfie' }, { mode: 'text', text: 'x' }).prompt.includes('keep exact face'));
  // Смена чипса меняет промт.
  const a = P.compose({ style: ['anime'] }, { text: 'x' }).prompt;
  const b = P.compose({ style: ['noir'] }, { text: 'x' }).prompt;
  assert.notEqual(a, b);
});

test('models: only server-configured brands are available, the rest are «Скоро»', () => {
  const none = P.modelAvailability([{ id: 'demo-cinematic', label: 'Кино-реклама', paid: false }]);
  assert.ok(none.every((m) => !m.available));
  const some = P.modelAvailability([{ id: 'k', label: 'Kling 2.1', providerModel: 'kwaivgi/kling-v2.1', paid: true }]);
  assert.deepEqual(some.filter((m) => m.available).map((m) => [m.id, m.profileId]), [['kling', 'k']]);
});

test('director: description and negative drive the model prompt; 8 s is allowed', () => {
  const composed = P.compose({ scenario: 'social', aspect: '9:16', duration: '8' }, { mode: 'image', text: 'Кот печатает на ноутбуке' });
  const plan = createPlan({ description: composed.prompt, negative: composed.negative, aspect: '9:16', duration: 8 });
  assert.ok(plan.modelPrompt.includes('Кот печатает на ноутбуке'));
  assert.ok(plan.modelPrompt.includes('keep exact face'));
  assert.equal(plan.negativePrompt, composed.negative);
  assert.ok(plan.brief.product.length > 0, 'product falls back to the description');
  assert.equal(plan.shots[plan.shots.length - 1].end, 8);
  // Классический бриф не меняется: полей нет — хэш прежний.
  assert.deepEqual(Object.keys(validateBrief({ product: 'Кофе' })).includes('description'), false);
  assert.throws(() => validateBrief({}), (e) => e.code === 'product_required');
});

test('page wires the studio: preset script before app.js, containers present', async () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.ok(html.indexOf('/assets/prompt-presets.js') < html.indexOf('/assets/app.js'));
  for (const id of ['ps-modes', 'ps-groups', 'ps-templates', 'ps-models', 'ps-final', 'ps-copy', 'f-description', 'ps-upload']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  await beta.withServer({}, async ({ base }) => {
    const res = await fetch(`${base}/assets/prompt-presets.js`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /REZHISSER_PRESETS/);
    const composed = P.compose({ scenario: 'greeting', duration: '5' }, { mode: 'text', text: 'Торт со свечами' });
    const plan = await fetch(`${base}/api/director/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ brief: { description: composed.prompt, negative: composed.negative, duration: 5 }, tier: 'demo', modelId: 'auto' }),
    });
    const body = await plan.json();
    assert.equal(plan.status, 200, JSON.stringify(body));
    assert.ok(body.plan.modelPrompt.includes('Торт со свечами'));
  });
});
