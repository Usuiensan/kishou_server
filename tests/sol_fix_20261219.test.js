const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createAtlasSnapshot, applyAtlasBulletin, pruneAtlasSnapshot } = require('../lib/atlasData');
const { composeAtlasView } = require('../telop/atlas-live');

const eewEntry = (overrides = {}) => ({
  version: 1, kind: 'eew', action: 'upsert',
  event: { id: 'e1', serial: 5, publishedAt: '2026-12-18T12:55:18Z', infoType: '発表', ...overrides.event },
  payload: { render: { isWarning: true, isFinal: false, hypocenterName: '北海道東方沖', areas: ['北海道道東'], maxInt: '5-' }, atlasII: { areas: [] } },
  receivedAt: 1_000_000, retentionMs: 42_000,
});

test('最終報未受信の警報は保持期限で消えず続報未受信になる', () => {
  const snapshot = createAtlasSnapshot(0);
  snapshot.layers.eew = [eewEntry()];
  const pruned = pruneAtlasSnapshot(snapshot, 1_000_000 + 42_000 + 1);
  assert.equal(pruned.layers.eew.length, 1);
  assert.equal(pruned.layers.eew[0].payload.render.awaitingFollowup, true);
  // 再度 prune しても同じ状態 (無限に変化しない)
  const again = pruneAtlasSnapshot(pruned, 1_000_000 + 120_000);
  assert.equal(again.layers.eew.length, 1);
  assert.equal(again.layers.eew[0].payload.render.awaitingFollowup, true);
});

test('最終報の警報は保持期限で消える', () => {
  const snapshot = createAtlasSnapshot(0);
  const entry = eewEntry({ event: { isFinal: true } });
  entry.payload.render.isFinal = true;
  snapshot.layers.eew = [entry];
  assert.equal(pruneAtlasSnapshot(snapshot, 1_000_000 + 42_001).layers.eew.length, 0);
});

test('続報が来たら続報未受信は解ける', () => {
  const snapshot = createAtlasSnapshot(0);
  const entry = eewEntry();
  entry.payload.render.awaitingFollowup = true;
  snapshot.layers.eew = [entry];
  const next = applyAtlasBulletin(snapshot, {
    version: 1, kind: 'eew', action: 'upsert',
    event: { id: 'e1', serial: 6, publishedAt: '2026-12-18T12:55:30Z', infoType: '発表' },
    payload: { render: { isWarning: true, isFinal: false, hypocenterName: '北海道東方沖', areas: ['北海道道東'], maxInt: '5+' }, atlasII: { areas: [] } },
  }, 1_100_000);
  assert.equal(next.layers.eew.length, 1);
  assert.notEqual(next.layers.eew[0].payload.render.awaitingFollowup, true);
});

test('終了済み記録は同報数で新しい発表時刻の訂正を通す', () => {
  const snapshot = createAtlasSnapshot(0);
  snapshot.eewFinishedEvents = { e1: { serial: 37, publishedAt: '2026-12-18T12:58:47Z', finishedAt: 1_000_000 } };
  const bulletin = (serial, publishedAt) => ({
    version: 1, kind: 'eew', action: 'upsert',
    event: { id: 'e1', serial, publishedAt, infoType: '発表' },
    payload: { render: { isWarning: true, areas: [] }, atlasII: { areas: [] } },
  });
  // 同報数・同発表時刻の再投入は弾く
  assert.equal(applyAtlasBulletin(snapshot, bulletin(37, '2026-12-18T12:58:47Z'), 1_100_000).layers.eew.length, 0);
  // 同報数・古い発表時刻も弾く
  assert.equal(applyAtlasBulletin(snapshot, bulletin(37, '2026-12-18T12:58:40Z'), 1_100_000).layers.eew.length, 0);
  // 小さい報数は新しい発表時刻でも弾く
  assert.equal(applyAtlasBulletin(snapshot, bulletin(36, '2026-12-18T12:59:00Z'), 1_100_000).layers.eew.length, 0);
  // 同報数・新しい発表時刻の訂正は通す
  assert.equal(applyAtlasBulletin(snapshot, bulletin(37, '2026-12-18T12:59:00Z'), 1_100_000).layers.eew.length, 1);
});

const quakeEntry = (id, publishedAt, summary = ['概要']) => ({
  event: { id, publishedAt, serial: 1 },
  receivedAt: Date.parse(publishedAt),
  payload: { render: { maxInt: '4', originTimeLabel: '午後9時55分' }, summaryFrames: summary.map((text) => ({ lines: [text] })), longPeriodFrames: [] },
});

test('地震は新しい順に並び、表示済みrevisionは再表示しない', () => {
  const snapshot = createAtlasSnapshot(0);
  snapshot.layers.intensity = [
    quakeEntry('old', '2026-12-18T11:14:00Z'),
    quakeEntry('new', '2026-12-18T12:55:00Z'),
    quakeEntry('mid', '2026-12-18T12:49:00Z'),
  ];
  assert.deepEqual(composeAtlasView(snapshot).earthquakes.map((q) => q.event.id), ['new', 'mid', 'old']);
  const { earthquakeRevision } = require('../telop/atlas-live');
  const newQuake = composeAtlasView(snapshot).earthquakes[0];
  snapshot.displayedEarthquakes = { new: { revision: earthquakeRevision(newQuake), shownAt: 1 } };
  assert.deepEqual(composeAtlasView(snapshot).earthquakes.map((q) => q.event.id), ['mid', 'old']);
  // 続報で revision が変われば再表示する
  snapshot.layers.intensity[1].event.serial = 2;
  assert.deepEqual(composeAtlasView(snapshot).earthquakes.map((q) => q.event.id), ['new', 'mid', 'old']);
});

test('表示済み記録はsnapshotに残り24時間で掃除される', () => {
  const snapshot = createAtlasSnapshot(0);
  snapshot.displayedEarthquakes = { a: { revision: 'r1', shownAt: 1_000_000 } };
  const pruned = pruneAtlasSnapshot(snapshot, 1_000_000 + 60_000);
  assert.deepEqual(pruned.displayedEarthquakes, { a: { revision: 'r1', shownAt: 1_000_000 } });
  const expired = pruneAtlasSnapshot(snapshot, 1_000_000 + 24 * 60 * 60_000 + 1);
  assert.deepEqual(expired.displayedEarthquakes, {});
});

test('震源・震度ページに発生時刻を付けない', () => {
  const { createAtlasData } = require('../lib/atlasData');
  const bulletin = {
    eventId: 'frame-time', infoType: '発表', infoKind: '震源・震度情報', originTimeFormatted: '午後9時55分',
    intensity: { maxInt: '5+', groups: { '5+': ['北海道道東'] }, cityGroups: {} },
    earthquake: { hypocenter: { name: '北海道東方沖', description: '深さ５０ｋｍ' }, magnitude: '6.0' },
    tsunamiWorry: 'slight',
  };
  const data = createAtlasData('intensity', bulletin);
  assert.equal(data.payload.render.originTimeLabel, undefined);
  assert.equal(data.payload.summaryFrames[1].timeLabel, undefined);
});

// 帯表示の実描画 (atlas_live.test.js と同じ最小DOM)
const loadBand = () => {
  const element = (tag = 'div') => ({
    tagName: tag.toUpperCase(), children: [], style: {}, className: '', attributes: {},
    setAttribute(name, value) { this.attributes[name] = value; },
    get textContent() { return this.content + this.children.map((c) => typeof c === 'string' ? c : c.textContent).join(''); },
    set textContent(value) { this.content = value; this.children = []; },
    content: '',
    replaceChildren() { this.textContent = ''; },
    appendChild(child) { this.children.push(child); },
    append(...children) { this.children.push(...children); },
    classList: { contains: () => false, add() {}, remove() {} },
  });
  const band = element();
  const headline = element();
  let now = 0;
  let timer;
  let nextId = 0;
  const fetches = [];
  const sandbox = {
    document: { getElementById: (id) => ({ 'atlas-intensity': band, 'atlas-headline': headline }[id] || null), createElement: element },
    Date: class extends Date { static now() { return now; } },
    renderEEW() {}, renderEEWUpdate() {},
    setTimeout(callback, delay) {
      const id = ++nextId;
      if (delay >= 5000 && callback.name !== 'advanceTsunamiSuper') timer = { callback, at: now + delay, id };
      return id;
    },
    clearTimeout(id) { if (timer?.id === id) timer = undefined; },
    fetch: async (url, options) => { fetches.push([url, options]); return { ok: false }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(require.resolve('../telop/atlas-live'), 'utf8'), sandbox);
  return {
    band, sandbox, fetches,
    tick() {
      assert.ok(timer, 'ページ送りの締切');
      const { at, callback } = timer;
      timer = undefined;
      now = at;
      callback();
    },
  };
};

test('EEW警報中は旧地震を退避し最新1件だけ表示する', () => {
  const { band, sandbox, tick } = loadBand();
  const state = createAtlasSnapshot(0);
  state.layers.intensity = [
    quakeEntry('old', '2026-12-18T11:14:00Z', ['旧地震']),
    quakeEntry('new', '2026-12-18T12:55:00Z', ['新地震']),
  ];
  sandbox.applyAtlasSnapshot(structuredClone(state));
  assert.deepEqual(band.children.map((line) => line.textContent), ['新地震', '旧地震']);
  state.layers.eew = [{ event: { id: 'new', serial: 5, publishedAt: '2026-12-18T12:55:18Z' },
    payload: { render: { isWarning: true, maxInt: '5-' } } }];
  sandbox.applyAtlasSnapshot(structuredClone(state));
  // 次のページ境界で旧地震が退避する
  tick();
  assert.deepEqual(band.children.map((line) => line.textContent), ['新地震']);
});

test('2周表示し終えた地震は表示済みとして通知される', () => {
  const { band, sandbox, tick, fetches } = loadBand();
  const state = createAtlasSnapshot(0);
  state.layers.intensity = [quakeEntry('a', '2026-12-18T12:55:00Z', ['概要'])];
  sandbox.applyAtlasSnapshot(structuredClone(state));
  assert.equal(band.children[0].textContent, '概要');
  tick();
  tick();
  const posts = fetches.filter(([url]) => String(url).includes('displayed-earthquakes'));
  assert.equal(posts.length, 1);
  const body = JSON.parse(posts[0][1].body);
  assert.equal(body.eventId, 'a');
  assert.equal(typeof body.revision, 'string');
});
