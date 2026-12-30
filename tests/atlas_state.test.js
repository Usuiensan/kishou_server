const test = require('node:test');
const assert = require('node:assert/strict');
const { applyAtlasBulletin, createAtlasSnapshot, pruneAtlasSnapshot } = require('../lib/atlasData');

const event = (kind, id = 'eq-1', action = 'upsert', publishedAt = '2026-11-09T10:00:00+09:00', serial = 1) => ({
  version: 1, kind, action, event: { id, publishedAt, serial, infoType: action === 'cancel' ? '取消' : '発表', infoKind: kind }, payload: { marker: `${kind}:${id}:${serial}` },
});

test('4種の情報レイヤーの全同時表示組み合わせを維持する', () => {
  const kinds = ['eew', 'tsunami', 'intensity', 'vertical'];
  for (let mask = 1; mask < 16; mask++) {
    let snapshot = createAtlasSnapshot();
    const included = kinds.filter((_, i) => mask & (1 << i));
    for (const kind of included) snapshot = applyAtlasBulletin(snapshot, event(kind));
    assert.deepEqual(Object.keys(snapshot.layers).filter((kind) => snapshot.layers[kind].length), included);
    assert.equal(snapshot.layers.eew.length, included.includes('eew') ? 1 : 0);
    assert.equal(snapshot.layers.tsunami.length, included.includes('tsunami') ? 1 : 0);
  }
});

test('一部レイヤーの続報と取消は他レイヤーと別イベントを保持する', () => {
  let snapshot = createAtlasSnapshot();
  for (const kind of ['eew', 'tsunami', 'intensity', 'vertical']) snapshot = applyAtlasBulletin(snapshot, kind === 'tsunami' ? { ...event(kind), payload: { render: { major: [], warning: ['沿岸'], advisory: [] } } } : event(kind));
  snapshot = applyAtlasBulletin(snapshot, event('eew', 'eq-1', 'upsert', '2026-11-09T10:00:20+09:00', 2));
  snapshot = applyAtlasBulletin(snapshot, { ...event('tsunami', 'eq-2'), payload: { render: { major: [], warning: ['沿岸'], advisory: [] } } });
  snapshot = applyAtlasBulletin(snapshot, event('eew', 'eq-1', 'cancel', '2026-11-09T10:00:30+09:00', 2));
  assert.equal(snapshot.layers.eew[0].action, 'cancel');
  assert.equal(snapshot.layers.tsunami.length, 2);
  assert.equal(snapshot.layers.intensity.length, 1);
  assert.equal(snapshot.layers.vertical.length, 1);
});

test('津波解除は対象イベントだけを消しEEWと震度を残す', () => {
  let snapshot = createAtlasSnapshot();
  for (const kind of ['eew', 'tsunami', 'intensity', 'vertical']) snapshot = applyAtlasBulletin(snapshot, event(kind));
  snapshot = applyAtlasBulletin(snapshot, event('tsunami', 'eq-1', 'cancel', '2026-11-09T10:01:00+09:00', 2));
  assert.equal(snapshot.layers.tsunami[0].action, 'cancel');
  assert.equal(snapshot.notices[0].payload.notice, '津波警報・注意報は解除されました');
  assert.equal(snapshot.layers.eew.length, 1);
  assert.equal(snapshot.layers.intensity.length, 1);
  assert.equal(snapshot.layers.vertical.length, 1);
});

test('津波解除の帯通知は15秒で消え、新しい発表で同イベントの通知を消す', () => {
  const issued = applyAtlasBulletin(createAtlasSnapshot(), event('tsunami'), 1000);
  const canceled = applyAtlasBulletin(issued, { ...event('tsunami', 'eq-1', 'cancel'), payload: { notice: '津波警報・注意報は解除されました' } }, 2000);
  assert.equal(canceled.notices.length, 1);
  assert.equal(pruneAtlasSnapshot(canceled, 16_999).notices.length, 1);
  assert.equal(pruneAtlasSnapshot(canceled, 17_000).notices.length, 0);
  const reissued = applyAtlasBulletin(canceled, event('tsunami', 'eq-1', 'upsert', '2026-11-09T10:02:00+09:00', 3), 3000);
  assert.equal(reissued.notices.length, 0);
});

test('古い報は上書きせず、期限切れは種別ごとに除外する', () => {
  let snapshot = createAtlasSnapshot();
  snapshot = applyAtlasBulletin(snapshot, event('eew', 'eq-1', 'upsert', '2026-11-09T10:00:20+09:00', 2), 1000);
  snapshot = applyAtlasBulletin(snapshot, event('eew', 'eq-1', 'upsert', '2026-11-09T10:00:10+09:00', 1), 1100);
  assert.equal(snapshot.layers.eew[0].event.serial, 2);
  snapshot = applyAtlasBulletin(snapshot, event('tsunami'), 1000);
  const expired = applyAtlasBulletin(snapshot, event('vertical', 'v-1'), 1000);
  const visible = applyAtlasBulletin(expired, event('intensity', 'i-1'), 70000);
  assert.equal(visible.layers.eew.length, 0);
  assert.equal(visible.layers.tsunami.length, 1);
});

test('EEWは受信から30秒を超えるとpruneされる', () => {
  const snapshot = applyAtlasBulletin(createAtlasSnapshot(), event('eew'), 1000);
  assert.equal(pruneAtlasSnapshot(snapshot, 31_000).layers.eew.length, 0);
  assert.equal(pruneAtlasSnapshot(snapshot, 30_999).layers.eew.length, 1);
});

const { buildEewAudioPlaylist, playlistDurationMs } = require('../lib/eewAudio');
const EEW_DURATIONS = require('../lib/eewAudioDurations');

const warningEew = (serial = 1, publishedAt = '2026-11-09T10:00:00+09:00') => ({
  version: 1, kind: 'eew', action: 'upsert',
  event: { id: 'eq-warn', publishedAt, serial, infoType: '発表', infoKind: 'eew' },
  payload: { render: { hypocenterName: '石川県能登地方', areas: ['石川県能登'], isWarning: true } },
});

const expectedRetention = (isUpdate) => playlistDurationMs(
  buildEewAudioPlaylist({ hypocenterName: '石川県能登地方', areas: ['石川県能登'], isWarning: true, isCancel: false },
    { isUpdate, repeatCount: 2, basePath: '' }),
  EEW_DURATIONS,
) + 10_000;

test('警報級EEWはアナウンス終了+10秒まで保持され、最終報未受信なら続報未受信で残る', () => {
  const snapshot = applyAtlasBulletin(createAtlasSnapshot(), warningEew(), 1000);
  const retention = expectedRetention(false);
  assert.ok(retention > 30_000, `長いアナウンスは従来30秒より長く保持される (${retention}ms)`);
  assert.equal(snapshot.layers.eew[0].retentionMs, retention);
  assert.equal(pruneAtlasSnapshot(snapshot, 1000 + retention - 1).layers.eew.length, 1);
  const awaiting = pruneAtlasSnapshot(snapshot, 1000 + retention);
  assert.equal(awaiting.layers.eew.length, 1);
  assert.equal(awaiting.layers.eew[0].payload.render.awaitingFollowup, true);
});

test('警報級EEWの続報は続報アナウンス（alert_update始まり）の総尺+10秒で保持される', () => {
  let snapshot = applyAtlasBulletin(createAtlasSnapshot(), warningEew(1), 1000);
  snapshot = applyAtlasBulletin(snapshot, warningEew(2, '2026-11-09T10:00:20+09:00'), 2000);
  const retention = expectedRetention(true);
  assert.equal(snapshot.layers.eew[0].retentionMs, retention);
  assert.equal(pruneAtlasSnapshot(snapshot, 2000 + retention - 1).layers.eew.length, 1);
  assert.equal(pruneAtlasSnapshot(snapshot, 2000 + retention).layers.eew.length, 1);
});

test('予報級EEW（音声なし）は従来どおり30秒でpruneされる', () => {
  const forecast = warningEew();
  forecast.payload.render.isWarning = false;
  const snapshot = applyAtlasBulletin(createAtlasSnapshot(), forecast, 1000);
  assert.equal(snapshot.layers.eew[0].retentionMs, 30_000);
  assert.equal(pruneAtlasSnapshot(snapshot, 30_999).layers.eew.length, 1);
  assert.equal(pruneAtlasSnapshot(snapshot, 31_000).layers.eew.length, 0);
});

test('別地震は新しい順に保持し、古い取消は新しい報を消さない', () => {
  let snapshot = applyAtlasBulletin(createAtlasSnapshot(), event('eew', 'old', 'upsert', '2026-11-09T09:00:00+09:00', 1), 1000);
  snapshot = applyAtlasBulletin(snapshot, event('eew', 'new', 'upsert', '2026-11-09T10:00:00+09:00', 1), 1100);
  snapshot = applyAtlasBulletin(snapshot, event('eew', 'new', 'cancel', '2026-11-09T09:59:00+09:00', 1), 1200);
  assert.deepEqual(snapshot.layers.eew.map((entry) => entry.event.id), ['new', 'old']);
});

test('新しい電文が来なくても各レイヤーの期限切れを独立して除く', () => {
  let snapshot = createAtlasSnapshot();
  snapshot = applyAtlasBulletin(snapshot, event('eew'), 1000);
  snapshot = applyAtlasBulletin(snapshot, { ...event('tsunami'), payload: { render: { major: [], warning: ['沿岸'], advisory: [] } } }, 1000);
  snapshot = pruneAtlasSnapshot(snapshot, 61_001);
  assert.equal(snapshot.layers.eew.length, 0);
  assert.equal(snapshot.layers.tsunami.length, 1);
  snapshot = pruneAtlasSnapshot(snapshot, 10_801_001);
  assert.equal(snapshot.layers.tsunami.length, 1);
});

test('A2レイアウトと入力鮮度は状態更新・期限処理でも保持する', () => {
  let snapshot = { ...createAtlasSnapshot(), atlasIIConfig: { activeLayout: 'reverseL' },
    sourceHealth: { jma: { ok: true }, p2p: null } };
  snapshot = applyAtlasBulletin(snapshot, event('tsunami'), 1000);
  snapshot = pruneAtlasSnapshot(snapshot, 10_801_001);
  assert.equal(snapshot.atlasIIConfig.activeLayout, 'reverseL');
  assert.equal(snapshot.sourceHealth.jma.ok, true);
});
const overlayEew = ({ id = 'g-1', isWarning = false, maxInt = '2', serial = 1, publishedAt = '2026-11-09T10:00:00+09:00', action = 'upsert' } = {}) => ({
  version: 1, kind: 'eew', action,
  event: { id, publishedAt, serial, infoType: action === 'cancel' ? '取消' : '発表', infoKind: 'eew' },
  payload: { render: { hypocenterName: '福島県沖', areas: [], isWarning, maxInt } },
});
const overlayIntensity = ({ id = 'g-1', maxInt = '2', longPeriodFrames = [], publishedAt = '2026-11-09T10:03:00+09:00' } = {}) => ({
  version: 1, kind: 'intensity', action: 'upsert',
  event: { id, publishedAt, serial: 1, infoType: '発表', infoKind: '震源・震度に関する情報' },
  payload: { render: { maxInt }, longPeriodFrames, summaryFrames: [] },
});
const overlayVertical = ({ id = 'g-1', level = '2', publishedAt = '2026-11-09T10:03:00+09:00' } = {}) => ({
  version: 1, kind: 'vertical', action: 'upsert',
  event: { id, publishedAt, serial: 1, infoType: '発表', infoKind: '震源・震度に関する情報' },
  payload: { text: `福島で震度${level}`, intensity: level },
});

test('全表示・全件記録: 予報級EEWは予想最大震度によらず状態に入り、EEW記録にも付く', () => {
  for (const maxInt of ['1', '2', '3', '4', '5-', '7', null]) {
    const snapshot = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ maxInt }), 1000);
    assert.equal(snapshot.layers.eew.length, 1, String(maxInt));
    assert.equal(typeof snapshot.eewOutputEvents['g-1'], 'number', String(maxInt));
  }
  const warning = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ isWarning: true, maxInt: '3' }), 1000);
  assert.equal(warning.layers.eew.length, 1);
  assert.equal(typeof warning.eewOutputEvents['g-1'], 'number');
});

test('EEW記録: 第1報から記録され、予想が上下しても維持される', () => {
  let snapshot = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ maxInt: '2', serial: 1 }), 1000);
  assert.equal(snapshot.layers.eew.length, 1);
  assert.equal(typeof snapshot.eewOutputEvents['g-1'], 'number');
  snapshot = applyAtlasBulletin(snapshot, overlayEew({ maxInt: '4', serial: 2, publishedAt: '2026-11-09T10:00:20+09:00' }), 2000);
  assert.equal(snapshot.layers.eew.length, 1);
  assert.equal(typeof snapshot.eewOutputEvents['g-1'], 'number');
  snapshot = applyAtlasBulletin(snapshot, overlayEew({ maxInt: '2', serial: 3, publishedAt: '2026-11-09T10:00:40+09:00' }), 3000);
  assert.equal(snapshot.layers.eew.length, 1);
  assert.equal(snapshot.layers.eew[0].event.serial, 3);
  assert.equal(typeof snapshot.eewOutputEvents['g-1'], 'number');
});

test('全表示: EEWの取消も状態に入り、EEW記録は維持される', () => {
  let snapshot = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ maxInt: '2', serial: 1 }), 1000);
  snapshot = applyAtlasBulletin(snapshot, overlayEew({ action: 'cancel', serial: 2, publishedAt: '2026-11-09T10:00:20+09:00' }), 2000);
  assert.equal(snapshot.layers.eew.length, 1);
  assert.equal(snapshot.layers.eew[0].action, 'cancel');
  assert.equal(typeof snapshot.eewOutputEvents['g-1'], 'number');
  let shown = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ maxInt: '4', serial: 1 }), 1000);
  shown = applyAtlasBulletin(shown, overlayEew({ action: 'cancel', serial: 2, publishedAt: '2026-11-09T10:00:20+09:00' }), 2000);
  assert.equal(shown.layers.eew.length, 1);
  assert.equal(shown.layers.eew[0].action, 'cancel');
  assert.equal(typeof shown.eewOutputEvents['g-1'], 'number');
});

test('全表示: 実震度1・2の地震情報も単独で状態に入る', () => {
  for (const maxInt of ['1', '2', '3']) {
    assert.equal(applyAtlasBulletin(createAtlasSnapshot(), overlayIntensity({ maxInt }), 1000).layers.intensity.length, 1, maxInt);
    assert.equal(applyAtlasBulletin(createAtlasSnapshot(), overlayVertical({ level: maxInt }), 1000).layers.vertical.length, 1, maxInt);
  }
  assert.equal(applyAtlasBulletin(createAtlasSnapshot(), overlayIntensity({ maxInt: '2', longPeriodFrames: [{ type: 'heading', lines: [] }] }), 1000).layers.intensity.length, 1);
});

test('EEW記録: EEW記録は24時間で失効する', () => {
  const snapshot = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ id: 'g-24', maxInt: '4' }), 1000);
  assert.equal(typeof snapshot.eewOutputEvents['g-24'], 'number');
  const later = 1000 + 24 * 60 * 60_000 + 1;
  assert.deepEqual(pruneAtlasSnapshot(snapshot, later).eewOutputEvents, {});
});

test('全表示: testMode と訓練電文でも全件入る', () => {
  const testSnapshot = { ...createAtlasSnapshot(), testMode: true };
  assert.equal(applyAtlasBulletin(testSnapshot, overlayEew({ maxInt: '2' }), 1000).layers.eew.length, 1);
  const training = overlayEew({ maxInt: '2' });
  training.event.training = true;
  assert.equal(applyAtlasBulletin(createAtlasSnapshot(), training, 1000).layers.eew.length, 1);
  assert.equal(applyAtlasBulletin(testSnapshot, overlayIntensity({ maxInt: '1' }), 1000).layers.intensity.length, 1);
});

test('全表示: maxInt が数値で届く経路 (JMA XML 由来) でも全件入る', () => {
  assert.equal(applyAtlasBulletin(createAtlasSnapshot(), overlayIntensity({ maxInt: 1 }), 1000).layers.intensity.length, 1);
  const numericLow = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ maxInt: 2 }), 1000);
  assert.equal(numericLow.layers.eew.length, 1);
  assert.equal(typeof numericLow.eewOutputEvents['g-1'], 'number');
  const numericHigh = applyAtlasBulletin(createAtlasSnapshot(), overlayEew({ maxInt: 4 }), 1000);
  assert.equal(numericHigh.layers.eew.length, 1);
  assert.equal(typeof numericHigh.eewOutputEvents['g-1'], 'number');
});


test('削除済みEEW最終報の再投入で警報が復活しない', () => {
  const final = { version: 1, kind: 'eew', action: 'upsert',
    event: { id: 'eq-final', publishedAt: '2026-12-18T21:58:47+09:00', serial: 37, infoType: '最終報', isFinal: true },
    payload: { render: { isWarning: true, isFinal: true, areas: ['北海道'] } } };
  let s = applyAtlasBulletin(createAtlasSnapshot(), final, 1000);
  s = pruneAtlasSnapshot(s, 1000 + 10 * 60_000);
  assert.equal(s.layers.eew.length, 0);
  s = applyAtlasBulletin(s, final, 1000 + 11 * 60_000);
  assert.equal(s.layers.eew.length, 0);
});

test('期限切れ津波予報のみレコードは掃除され警報は残る', () => {
  const mk = (id, render) => ({ version: 1, kind: 'tsunami', action: 'upsert',
    event: { id, publishedAt: '2026-11-30T13:00:00+09:00', serial: 1, infoType: '発表' },
    payload: { render, tsunamiForecasts: [] } });
  let s = applyAtlasBulletin(createAtlasSnapshot(), mk('old-slight', { major: [], warning: [], advisory: [] }), 1000);
  s = applyAtlasBulletin(s, mk('warn', { major: [], warning: ['沿岸'], advisory: [] }), 1000);
  const pruned = pruneAtlasSnapshot(s, 1000 + 4 * 60 * 60_000);
  assert.deepEqual(pruned.layers.tsunami.map((e) => e.event.id), ['warn']);
});

test('長周期と通常震度情報が互いの表示を消さない', () => {
  const base = { version: 1, kind: 'intensity', action: 'upsert',
    event: { id: 'eq-lg', publishedAt: '2026-12-18T22:05:00+09:00', serial: 1, infoType: '発表' } };
  let s = applyAtlasBulletin(createAtlasSnapshot(), { ...base,
    payload: { lines: ['震度'], summaryFrames: [{ lines: ['要約'] }], longPeriodFrames: [{ type: 'class', level: '3', names: ['札幌'] }], render: { maxInt: '5+' } } }, 1000);
  s = applyAtlasBulletin(s, { ...base, event: { ...base.event, publishedAt: '2026-12-18T22:06:00+09:00', serial: 2 },
    payload: { lines: ['震度続報'], summaryFrames: [{ lines: ['要約2'] }], longPeriodFrames: [], render: { maxInt: '5+' } } }, 2000);
  assert.equal(s.layers.intensity[0].payload.longPeriodFrames.length, 1);
  s = applyAtlasBulletin(s, { ...base, event: { ...base.event, publishedAt: '2026-12-18T22:07:00+09:00', serial: 3 },
    payload: { lines: [], summaryFrames: [], longPeriodFrames: [{ type: 'class', level: '4', names: ['札幌'] }], render: null } }, 3000);
  assert.equal(s.layers.intensity[0].payload.summaryFrames.length, 1);
  assert.equal(s.layers.intensity[0].payload.longPeriodFrames[0].level, '4');
});

test('長周期情報が市町村震度と津波文言を消さない', () => {
  // 2026-12-30 青森県津軽北部 M4.9: VXSE53 で市町村震度と
  // 「津波の心配はありません」が出た後、VXSE62 (震度は最大区域のみ・
  // 津波文言なし) が同イベントを置換して両方を消した。
  const detail = { version: 1, kind: 'intensity', action: 'upsert',
    event: { id: 'eq-city', publishedAt: '2026-12-30T11:17:00+09:00', serial: 1, infoType: '発表', infoKind: '地震情報' },
    payload: {
      lines: ['震源・震度に関する情報', 'この地震による津波の心配はありません', '<b>震度４</b> 青森市'],
      summaryFrames: [{ lines: ['午前11時14分ごろ東北地方で震度4', '津波の心配はありません'] }],
      longPeriodFrames: [],
      render: { maxInt: 4, groups: { 4: ['青森県津軽北部', '青森県津軽南部'], 3: ['青森県三八上北'] },
        cityGroups: { 4: ['青森市', '藤崎町'], 3: ['板柳町'] },
        prefs: [{ name: '青森県', maxInt: 4, areas: [] }],
        cityReadings: { '青森市': 'あおもりし' }, cityMonoReadings: {} },
    } };
  const longPeriod = { version: 1, kind: 'intensity', action: 'upsert',
    event: { id: 'eq-city', publishedAt: '2026-12-30T11:22:00+09:00', serial: 1, infoType: '発表', infoKind: '長周期地震動に関する観測情報' },
    payload: {
      lines: ['長周期地震動に関する観測情報', '【長周期地震動　階級１】青森県津軽北部'],
      summaryFrames: [{ lines: ['午前11時14分ごろ東北地方で震度4', '津波に関する情報は確認中'] }],
      longPeriodFrames: [{ type: 'class', level: '1', names: ['青森市'] }],
      render: { maxInt: 4, groups: { 4: ['青森県津軽北部'] }, cityGroups: {},
        prefs: [{ name: '青森県', maxInt: 4, areas: [] }], cityReadings: {}, cityMonoReadings: {} },
    } };
  let s = applyAtlasBulletin(createAtlasSnapshot(), detail, 1000);
  s = applyAtlasBulletin(s, longPeriod, 2000);
  const payload = s.layers.intensity[0].payload;
  assert.deepEqual(payload.render.cityGroups, { 4: ['青森市', '藤崎町'], 3: ['板柳町'] });
  assert.deepEqual(payload.render.groups, { 4: ['青森県津軽北部', '青森県津軽南部'], 3: ['青森県三八上北'] });
  assert.equal(payload.summaryFrames[0].lines[1], '津波の心配はありません');
  assert.equal(payload.longPeriodFrames[0].level, '1');
  assert.ok(payload.lines.some((line) => line.includes('青森市')));
  assert.ok(payload.lines.some((line) => line.includes('長周期地震動　階級１')));

  // 同一報の別ソース (発表時刻・報数同一) が市町村を持たない場合も、
  // 既に得た市町村震度を地域名へ差し戻さない。
  const poorerSameReport = { ...detail,
    event: { ...detail.event, infoKind: '震源・震度情報' },
    payload: { ...detail.payload, render: { ...detail.payload.render, cityGroups: {}, cityReadings: {} } } };
  s = applyAtlasBulletin(createAtlasSnapshot(), detail, 1000);
  s = applyAtlasBulletin(s, poorerSameReport, 2000);
  assert.deepEqual(s.layers.intensity[0].payload.render.cityGroups, { 4: ['青森市', '藤崎町'], 3: ['板柳町'] });

  // ただし震源・震度情報の続報 (報数増) は正本として置換する。
  // 訂正で消えた市町村を古い材料から復活させない。
  const correction = { ...detail,
    event: { ...detail.event, publishedAt: '2026-12-30T11:30:00+09:00', serial: 2 },
    payload: { ...detail.payload, render: { ...detail.payload.render, cityGroups: { 4: ['青森市'] } } } };
  s = applyAtlasBulletin(s, correction, 3000);
  assert.deepEqual(s.layers.intensity[0].payload.render.cityGroups, { 4: ['青森市'] });
});
