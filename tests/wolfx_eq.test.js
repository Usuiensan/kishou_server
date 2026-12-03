const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mapWolfxEqEvent } = require('../lib/parsers/wolfxEq');
const { ingestXml, ingestWolfxEq } = require('../tools/atlas_ingest');
const { createAtlasSnapshot } = require('../lib/atlasData');

const detail = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'wolfx_detail_20261120214603.json'), 'utf8'));
const event = detail.events[0];
const event51 = { ...event, reports: event.reports.filter((r) => r.product !== 'VXSE53') };
const event51Only = { ...event, reports: event.reports.filter((r) => r.product === 'VXSE51') };
const xml = fs.readFileSync(path.join(__dirname, 'fixtures', 'jma_vxse51_20261120214603.xml'), 'utf8');
const xml53 = fs.readFileSync(path.join(__dirname, 'fixtures', 'jma_vxse53_20261120214603.xml'), 'utf8');

test('Wolfx VXSE51をJMA互換の震度速報へ変換する', () => {
  const bulletin = mapWolfxEqEvent(event51);
  assert.equal(bulletin.reportDateTime, '2026-11-20T21:47:00+09:00');
  assert.equal(bulletin.targetDateTime, '2026-11-20T21:46:00+09:00');
  assert.equal(bulletin.originTimeFormatted, '午後9時46分');
  assert.equal(bulletin.intensity.maxInt, 4);
  assert.deepEqual(bulletin.intensity.prefs[0], { name: '熊本県', code: 43, maxInt: 4,
    areas: [{ name: '熊本県天草・芦北', code: 743, maxInt: 4, cities: [] }] });
  assert.deepEqual(bulletin.intensity.groups, { 4: ['熊本県天草・芦北'] });
});

test('Wolfxはissued VXSE51だけを変換し、必須値不足を拒否する', () => {
  assert.equal(mapWolfxEqEvent({ ...event, reports: event.reports.map((r) => ({ ...r, status: 'cancelled' })) }), null);
  assert.equal(mapWolfxEqEvent({ ...event, reports: event.reports.filter((r) => r.product !== 'VXSE51' && r.product !== 'VXSE53') }), null);
  assert.equal(mapWolfxEqEvent({ ...event, eventId: undefined }), null);
  assert.equal(mapWolfxEqEvent({ ...event, reports: [{ ...event.reports[0], observation: { ...event.reports[0].observation, prefs: undefined } }] }), null);
});

test('JMAとWolfxの震度速報は意味内容が一致し、後着の同一報は無変更になる', () => {
  // VXSE52 が無い純粋な震度速報同士で比較する (52 がある場合は震源が
  // 先行付与され、意図的に JMA の震度速報より情報が増える)。
  const semantic = (snapshot) => JSON.stringify({
    layers: Object.fromEntries(Object.entries(snapshot.layers).map(([kind, rows]) => [kind, rows.map((row) => ({ ...row, receivedAt: undefined }))])),
  });
  const jma = ingestXml(createAtlasSnapshot(), xml, Date.parse('2026-11-20T21:50:00+09:00')).state;
  const wolfx = ingestWolfxEq(createAtlasSnapshot(), event51Only, Date.parse('2026-11-20T21:50:00+09:00')).state;
  assert.equal(semantic(jma), semantic(wolfx));
  assert.equal(ingestWolfxEq(jma, event51Only, Date.parse('2026-11-20T21:50:00+09:00')).changed, false);
  assert.equal(ingestXml(wolfx, xml, Date.parse('2026-11-20T21:50:00+09:00')).state.layers.intensity.length, wolfx.layers.intensity.length);
});

test('Wolfx VXSE52の震源要素を震度速報へ先行付与する', () => {
  const bulletin = mapWolfxEqEvent(event51);
  assert.equal(bulletin.infoKind, '震度速報');
  assert.equal(bulletin.title, '震度速報');
  // 発表時刻は震度速報 (VXSE51) のまま。52 は補足として扱う
  assert.equal(bulletin.reportDateTime, '2026-11-20T21:47:00+09:00');
  assert.equal(bulletin.tsunamiWorry, null);
  assert.deepEqual(bulletin.earthquake, {
    originTime: '2026-11-20T21:46:00+09:00', arrivalTime: '2026-11-20T21:46:00+09:00',
    hypocenter: { name: '熊本県天草・芦北地方', code: 743, coordinate: '+32.3+130.5-0/',
      description: '北緯３２．３度　東経１３０．５度　ごく浅い' },
    magnitude: 4.1, magnitudeDescription: '',
  });
  const state = ingestWolfxEq(createAtlasSnapshot(), event51, Date.parse('2026-11-20T21:48:00+09:00')).state;
  assert.ok(state.layers.intensity[0].payload.lines.some((line) => line.startsWith('震源は熊本県天草・芦北地方')));
  assert.equal(state.layers.intensity[0].payload.summaryFrames.length, 2);
  // 52 が取消なら付与しない
  const cancelled52 = { ...event51, reports: event51.reports.map((r) => r.product === 'VXSE52' ? { ...r, status: 'cancelled' } : r) };
  assert.equal(mapWolfxEqEvent(cancelled52).earthquake, undefined);
});

test('Wolfx VXSE53を震源要素つきの震源・震度に関する情報へ変換する', () => {
  const bulletin = mapWolfxEqEvent(event);
  assert.equal(bulletin.infoKind, '震源・震度情報');
  assert.equal(bulletin.title, '震源・震度に関する情報');
  assert.equal(bulletin.reportDateTime, '2026-11-20T21:49:00+09:00');
  assert.equal(bulletin.targetDateTime, '2026-11-20T21:46:00+09:00');
  assert.equal(bulletin.originTimeFormatted, '午後9時46分');
  assert.equal(bulletin.serial, 1);
  assert.equal(bulletin.tsunamiWorry, false);
  assert.deepEqual(bulletin.earthquake, {
    originTime: '2026-11-20T21:46:00+09:00', arrivalTime: '2026-11-20T21:46:00+09:00',
    hypocenter: { name: '熊本県天草・芦北地方', code: 743, coordinate: '+32.3+130.5-0/',
      description: '北緯３２．３度　東経１３０．５度　ごく浅い' },
    magnitude: 4.1, magnitudeDescription: '',
  });
  assert.equal(bulletin.intensity.maxInt, 4);
  assert.equal(bulletin.intensity.prefs.length, 4);
  assert.deepEqual(bulletin.intensity.groups, {
    4: ['熊本県天草・芦北'],
    2: ['熊本県熊本', '熊本県球磨', '鹿児島県薩摩'],
    1: ['長崎県島原半島', '宮崎県北部平野部', '宮崎県南部平野部'],
  });
});

test('Wolfx VXSE53の座標は深さをメートル換算で末尾へ埋め込む', () => {
  const deep = { ...event, hypocenters: [{ ...event.hypocenters[0], depth: 10, description: undefined }] };
  const bulletin = mapWolfxEqEvent(deep);
  assert.equal(bulletin.earthquake.hypocenter.coordinate, '+32.3+130.5-10000/');
  assert.equal(bulletin.earthquake.hypocenter.description, '');
});

test('Wolfx VXSE53が壊れている場合はVXSE51へフォールバックする', () => {
  const broken = { ...event, reports: event.reports.map((r) => r.product === 'VXSE53' ? { ...r, observation: undefined } : r) };
  const bulletin = mapWolfxEqEvent(broken);
  assert.equal(bulletin.infoKind, '震度速報');
  assert.equal(bulletin.reportDateTime, '2026-11-20T21:47:00+09:00');
});

test('JMAとWolfxの震源・震度に関する情報は意味内容が一致する', () => {
  const semantic = (snapshot) => JSON.stringify({
    layers: Object.fromEntries(Object.entries(snapshot.layers).map(([kind, rows]) => [kind, rows.map((row) => ({
      ...row, receivedAt: undefined, event: { ...row.event, infoKind: undefined },
    }))])),
  });
  const jma = ingestXml(createAtlasSnapshot(), xml53, Date.parse('2026-11-20T21:52:00+09:00')).state;
  const wolfx = ingestWolfxEq(createAtlasSnapshot(), event, Date.parse('2026-11-20T21:52:00+09:00')).state;
  assert.equal(jma.layers.intensity[0].event.title, '震源・震度に関する情報');
  assert.equal(wolfx.layers.intensity[0].event.title, '震源・震度に関する情報');
  assert.equal(semantic(jma), semantic(wolfx));
});

test('Wolfx VXSE51→VXSE53→JMA VXSE53の順でも1件へ収束する', () => {
  let state = createAtlasSnapshot();
  state = ingestWolfxEq(state, event51, Date.parse('2026-11-20T21:48:00+09:00')).state;
  assert.equal(state.layers.intensity.length, 1);
  assert.equal(state.layers.intensity[0].event.title, '震度速報');
  state = ingestWolfxEq(state, event, Date.parse('2026-11-20T21:50:00+09:00')).state;
  assert.equal(state.layers.intensity.length, 1);
  assert.equal(state.layers.vertical.length, 1);
  assert.equal(state.layers.intensity[0].event.title, '震源・震度に関する情報');
  assert.equal(state.layers.intensity[0].event.serial, 1);
  assert.ok(state.layers.intensity[0].payload.lines.some((line) => line.startsWith('震源は熊本県天草・芦北地方')));
  state = ingestXml(state, xml53, Date.parse('2026-11-20T21:52:00+09:00')).state;
  assert.equal(state.layers.intensity.length, 1);
  assert.equal(state.layers.vertical.length, 1);
  assert.equal(state.layers.intensity[0].event.title, '震源・震度に関する情報');
  state = ingestWolfxEq(state, event, Date.parse('2026-11-20T21:53:00+09:00')).state;
  assert.equal(state.layers.intensity.length, 1);
  assert.equal(state.layers.vertical.length, 1);
});
