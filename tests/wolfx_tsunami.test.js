const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTsunami } = require('../lib/parsers/tsunami');
const { mapWolfxTsunami } = require('../lib/parsers/wolfxTsunami');
const { createAtlasSnapshot } = require('../lib/atlasData');
const { ingestXml, ingestWolfxTsunami } = require('../tools/atlas_ingest');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const LEVEL_BY_CODE = { '53': 'major_warning', '52': 'major_warning', '51': 'warning', '62': 'advisory', '71': 'forecast', '60': 'cleared', '50': 'cleared' };

// JMA 正規形 (pat_tsu1: 警報級 VTSE41) から Wolfx スナップショット形の等価データを組み立てる
function wolfxSnapshotFromCanonical(canonical) {
  return {
    status: 'active',
    trusted: true,
    validUntil: new Date(Date.parse(canonical.reportDateTime) + 60 * 60_000).toISOString(),
    report: {
      id: 'a'.repeat(32), product: 'VTSE41', status: 'issued',
      time: new Date(canonical.reportDateTime).toISOString(),
      issuedAt: new Date(canonical.reportDateTime).toISOString(),
      title: '津波警報・注意報・予報', eventIds: [String(canonical.eventId)],
    },
    areas: canonical.tsunami.forecasts.map((forecast) => ({
      code: String(forecast.area.code),
      name: forecast.area.name,
      level: LEVEL_BY_CODE[String(forecast.category.code)] || 'forecast',
      kind: String(forecast.category.code),
      ...(forecast.maxHeight ? { maxWave: { text: forecast.maxHeight } } : {}),
      ...(forecast.firstHeight ? { firstWave: { time: forecast.firstHeight.arrivalTime || null, conditions: forecast.firstHeight.condition || '' } } : {}),
    })),
    observations: [],
    comments: { warning: canonical.warningComment || '', text: canonical.comment || '' },
    text: canonical.comment || '',
  };
}

test('Wolfx津波スナップショットはJMA正規形 (VTSE41) と意味が一致する', () => {
  const canonical = parseTsunami(fixture('../../demo-fixtures/pat_tsu1.xml'));
  const bulletins = mapWolfxTsunami(wolfxSnapshotFromCanonical(canonical), Date.parse(canonical.reportDateTime) + 1000);
  assert.equal(bulletins.length, 1);
  const [bulletin] = bulletins;
  assert.equal(bulletin.eventId, String(canonical.eventId));
  assert.equal(bulletin.infoKind, canonical.infoKind);
  assert.equal(bulletin.infoType, canonical.infoType);
  assert.equal(bulletin.reportDateTime, canonical.reportDateTime);
  assert.deepEqual(bulletin.tsunami.groups, canonical.tsunami.groups);
  assert.equal(bulletin.tsunami.forecasts.length, canonical.tsunami.forecasts.length);
  for (const [index, expected] of canonical.tsunami.forecasts.entries()) {
    const actual = bulletin.tsunami.forecasts[index];
    assert.equal(actual.area.name, expected.area.name);
    assert.equal(String(actual.area.code), String(expected.area.code));
    assert.equal(String(actual.category.code), String(expected.category.code));
    // 種別名はコードで決まる公式名称がそのまま一致すること
    assert.equal(actual.category.kind, expected.category.kind);
    assert.equal(actual.maxHeight, expected.maxHeight);
    assert.equal(actual.formattedArrivalTime, expected.formattedArrivalTime);
    assert.equal(actual.firstHeight?.condition || '', expected.firstHeight?.condition || '');
  }
});

test('解除スナップショットはJMA解除電文 (複合EventID・解除コード) と一致する', () => {
  const snapshot = JSON.parse(fixture('wolfx_tsunami_cleared.json'));
  const canonical = parseTsunami(fixture('jma_vtse41_clearing_20151114.xml'));
  const now = Date.parse('2015-11-14T07:20:30+09:00');
  const bulletins = mapWolfxTsunami(snapshot, now);
  assert.equal(bulletins.length, 1);
  const [bulletin] = bulletins;
  assert.equal(bulletin.eventId, canonical.eventId);
  assert.equal(bulletin.warningComment, canonical.warningComment);
  assert.deepEqual(
    bulletin.tsunami.forecasts.map((f) => [f.area.name, String(f.area.code), String(f.category.code), f.category.kind]),
    canonical.tsunami.forecasts.map((f) => [f.area.name, String(f.area.code), String(f.category.code), f.category.kind]));
  const result = ingestWolfxTsunami(createAtlasSnapshot(), snapshot, now);
  assert.equal(result.changed, true);
  assert.equal(result.state.layers.tsunami.length, 1);
  assert.deepEqual(result.state.layers.tsunami[0].payload.render, { major: [], warning: [], advisory: [] });
});

test('取消スナップショット (untrusted) と期限切れスナップショットは取り込まない', () => {
  const cancelled = JSON.parse(fixture('wolfx_tsunami_cancelled.json'));
  assert.deepEqual(mapWolfxTsunami(cancelled, Date.parse('2021-08-05T13:00:00+09:00')), []);
  assert.equal(ingestWolfxTsunami(createAtlasSnapshot(), cancelled, Date.parse('2021-08-05T13:00:00+09:00')).filtered, true);
  const live = JSON.parse(fixture('wolfx_tsunami_live_20261130.json'));
  assert.equal(live.status, 'expired');
  assert.deepEqual(mapWolfxTsunami(live, Date.parse('2026-11-30T13:10:00+09:00')), []);
});

test('観測バレットン: VTSE51相当は予報を含み、VTSE52相当は保持規則で予報を引き継ぐ', () => {
  const base = Date.parse('2026-01-01T00:00:00+09:00');
  const snapshot = {
    status: 'active', trusted: true, validUntil: new Date(base + 3 * 60 * 60_000).toISOString(),
    report: { id: 'b'.repeat(32), product: 'VTSE41', status: 'issued', time: new Date(base).toISOString(), eventIds: ['20260101000000'] },
    areas: [{ code: '210', name: '岩手県', level: 'warning', kind: '51', maxWave: { text: '３ｍ' }, firstWave: { time: new Date(base + 600_000).toISOString(), conditions: '津波到達中と推測' } }],
    observations: [
      { id: 'obs51', product: 'VTSE51', time: new Date(base + 900_000).toISOString(),
        observed: { areas: [{ code: '210', name: '岩手県', maxWave: { text: '１．２ｍ' } }],
          stations: [{ code: '21001', name: '大船渡', firstWave: { time: new Date(base + 800_000).toISOString(), initial: '押し' }, maxWave: { time: new Date(base + 850_000).toISOString(), height: 1.2, text: '１．２ｍ' } }] } },
      { id: 'obs52', product: 'VTSE52', time: new Date(base + 1_200_000).toISOString(),
        observed: { stations: [{ code: '20190', name: '岩手大船渡沖', sensor: 'ＧＰＳ波浪計', firstWave: { time: new Date(base + 700_000).toISOString(), initial: '押し' }, maxWave: { time: new Date(base + 750_000).toISOString(), height: 1.5, text: '１．５ｍ' } }] },
        estimated: { areas: [{ code: '210', name: '岩手県', firstWave: { time: new Date(base + 1_000_000).toISOString(), conditions: '早いところでは既に津波到達と推定' }, maxWave: { height: 2, text: '２ｍ' } }] } },
    ],
    comments: {},
  };
  const bulletins = mapWolfxTsunami(snapshot, base + 1_300_000);
  assert.equal(bulletins.length, 3);
  assert.equal(bulletins[1].tsunami.forecasts.length, 1);
  assert.equal(bulletins[1].tsunami.observations.length, 1);
  assert.equal(bulletins[1].tsunami.offshoreObservations[0].name, '大船渡');
  assert.equal(bulletins[2].tsunami.forecasts.length, 0);
  assert.equal(bulletins[2].tsunami.estimations.length, 1);
  const result = ingestWolfxTsunami(createAtlasSnapshot(), snapshot, base + 1_300_000);
  assert.equal(result.changed, true);
  assert.equal(result.state.layers.tsunami.length, 1);
  const payload = result.state.layers.tsunami[0].payload;
  // VTSE52相当 (forecasts空) の適用後も、保持規則で予報が引き継がれている
  assert.equal(payload.tsunamiForecasts.length, 1);
  assert.equal(payload.tsunamiForecasts[0].area.name, '岩手県');
  assert.deepEqual(payload.render, { major: [], warning: ['岩手県'], advisory: [] });
  // 観測フレームは VTSE52相当の沖合観測点で作られ、推定は本文行に出る
  assert.equal(payload.tsunamiObservationFrames[0].station, '岩手大船渡沖');
  assert.ok(payload.lines.some((line) => line.includes('【推定】') && line.includes('岩手県')));
});

test('Wolfx→JMA・JMA→Wolfx どちらの順でも津波は1件に収束する', () => {
  const xml = fixture('../../demo-fixtures/pat_tsu1.xml');
  const canonical = parseTsunami(xml);
  const snapshot = wolfxSnapshotFromCanonical(canonical);
  const now = Date.parse(canonical.reportDateTime) + 60_000;
  const semantic = (state) => state.layers.tsunami.map((row) => ({
    forecasts: row.payload.tsunamiForecasts.map((f) => [f.area.name, String(f.category.code)]),
    render: row.payload.render,
    atlasII: row.payload.atlasII,
  }));
  const wolfxFirst = ingestXml(ingestWolfxTsunami(createAtlasSnapshot(), snapshot, now).state, xml, now).state;
  const jmaFirst = ingestWolfxTsunami(ingestXml(createAtlasSnapshot(), xml, now).state, snapshot, now).state;
  assert.equal(wolfxFirst.layers.tsunami.length, 1);
  assert.equal(jmaFirst.layers.tsunami.length, 1);
  assert.deepEqual(semantic(wolfxFirst), semantic(jmaFirst));
});
