const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildEewAudioPlaylist } = require('../lib/eewAudio');
const { createAtlasData, createAtlasSnapshot, applyAtlasBulletin, eewRetentionMs } = require('../lib/atlasData');

test('EEW音声は警報と明示された場合だけ生成する', () => {
  const base = { hypocenterName: '石川県能登地方', areas: ['石川県能登'], isCancel: false };
  assert.deepEqual(buildEewAudioPlaylist({ ...base, isWarning: false }), []);
  assert.deepEqual(buildEewAudioPlaylist(base), []);
  assert.ok(buildEewAudioPlaylist({ ...base, isWarning: true }).length > 0);
});

test('保持時間は警報で音声総尺+10秒、予報で30秒', () => {
  const mk = (isWarning) => ({ action: 'upsert', payload: { render: { isWarning, hypocenterName: '石川県能登地方', areas: ['石川県能登'] } } });
  assert.ok(eewRetentionMs(mk(true), false) > 30_000);
  assert.equal(eewRetentionMs(mk(false), false), 30_000);
});

test('津波文言は未設定を念のため注意にしない', () => {
  const bulletin = {
    eventId: 'w-1', infoType: '発表', infoKind: '地震情報', originTimeFormatted: '午後9時54分',
    earthquake: { hypocenter: { name: '北海道東方沖', coordinate: '+43.0+147.0-10000/' }, magnitude: '6.0' },
    intensity: { maxInt: '4', groups: { 4: ['北海道'] }, cityGroups: {}, prefs: [{ name: '北海道', maxInt: '4' }] },
    comment: '', headline: '',
  };
  const frames = createAtlasData('intensity', bulletin).payload.summaryFrames;
  const text = frames.flatMap((f) => f.lines).join(' ');
  assert.ok(!text.includes('念のため'), text);
});

test('同報再受信で保持期間を延ばさない', () => {
  const ev = { version: 1, kind: 'eew', action: 'upsert', event: { id: 'eq-1', publishedAt: '2026-12-18T21:50:00+09:00', serial: 5, infoType: '発表', infoKind: 'eew' }, payload: { render: { isWarning: true, hypocenterName: '北海道東方沖', areas: ['北海道'] } } };
  let s = applyAtlasBulletin(createAtlasSnapshot(), ev, 1000);
  const first = s.layers.eew[0].receivedAt;
  s = applyAtlasBulletin(s, ev, 20000);
  assert.equal(s.layers.eew[0].receivedAt, first);
});

test('ポート検査はSO_REUSEADDRを使う', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'atlas_service.py'), 'utf8');
  assert.match(src, /SO_REUSEADDR/);
});

test('音声トラッカーはisWarningがTrueでない限り鳴らさない', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'tools', 'eew_audio_stream.py'), 'utf8');
  assert.match(src, /render\.get\("isWarning"\) is not True/);
});
