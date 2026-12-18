const assert = require('node:assert/strict');
const test = require('node:test');
const { formatEarthquake, formatTsunami } = require('../lib/formatter');
const { parseTsunami } = require('../lib/parsers/tsunami');
const fs = require('node:fs');
const path = require('node:path');

function earthquakeWithIntensity(maxInt, groups) {
  return {
    eventId: `test-${maxInt}`,
    originTimeFormatted: '午後7時45分',
    intensity: { maxInt, groups, cityGroups: groups },
    earthquake: { hypocenter: { name: 'テスト震源' }, magnitude: '4.2' },
  };
}

test('最大震度1〜3も通知する', () => {
  for (const intensity of ['1', '2', '3']) {
    assert.notEqual(formatEarthquake(earthquakeWithIntensity(intensity, { [intensity]: ['東京'] })), null);
  }
});

test('最大震度4以上では震度1以上の地域をすべて表示する', () => {
  const result = formatEarthquake(earthquakeWithIntensity('4', {
    '4': ['東京'],
    '3': ['埼玉'],
    '2': ['千葉'],
  }));
  const text = result.lines.map((line) => line.text).join('\n');
  assert.match(text, /東京/);
  assert.match(text, /埼玉/);
  assert.match(text, /千葉/);
});

test('震度情報なしのM4.9は通知しない', () => {
  assert.equal(formatEarthquake({
    eventId: 'm49',
    earthquake: { hypocenter: { name: 'テスト震源' }, magnitude: '4.9' },
  }), null);
});

test('不要な津波・長周期地震動の説明文を表示しない', () => {
  const result = formatEarthquake({
    eventId: 'cleanup',
    originTimeFormatted: '午後7時45分',
    title: '地震情報',
    comment: '津波警報等（大津波警報・津波警報あるいは津波注意報）を発表中です。\n各長周期地震動階級に対する簡易な現象表現\n 階級１やや大きな揺れ\n波形、スペクトル等、本地震の長周期地震動に関する詳細な情報は気象庁の長周期地震動に関する観測情報のウェブサイト　(　https://example.test　) もあわせてご活用ください。',
    earthquake: { hypocenter: { name: 'テスト震源' }, magnitude: '6.0' },
    intensity: { maxInt: '4', groups: { '4': ['東京'] } },
  });
  const text = result.lines.map((line) => line.text).join('\n');
  assert.doesNotMatch(text, /大津波警報・津波警報あるいは津波注意報/);
  assert.doesNotMatch(text, /各長周期地震動階級|波形、スペクトル/);
  assert.match(text, /津波警報等が発表されています/);
});

test('震度情報なしのM5.0は通知する', () => {
  assert.notEqual(formatEarthquake({
    eventId: 'm50',
    earthquake: { hypocenter: { name: 'テスト震源' }, magnitude: '5.0' },
  }), null);
});

test('震度4があればM5未満でも通知する', () => {
  assert.notEqual(formatEarthquake(earthquakeWithIntensity('4', { '4': ['東京'] })), null);
});

test('緊急地震速報の発表文があれば震度基準未満でも通知する', () => {
  const result = formatEarthquake({
    eventId: 'eew-announced',
    comment: 'この地震について、緊急地震速報を発表しています。',
    earthquake: { hypocenter: { name: 'テスト震源' }, magnitude: '4.9' },
  });
  assert.notEqual(result, null);
  assert.equal(result.isEEWAnnounced, true);
});

test('津波注意報の予想高さがNaNなら時刻だけを表示する', () => {
  const result = formatTsunami({
    eventId: 'nan-height',
    tsunami: {
      groups: { majorTsunami: [], warning: [], advisory: ['伊豆諸島'] },
      forecasts: [{
        area: { name: '伊豆諸島' }, category: { code: '62', kind: '津波注意報' },
        maxHeight: 'NaN', formattedArrivalTime: '午後3時20分',
      }],
    },
  });
  const text = result.lines.map((line) => line.text).join('\n');
  assert.match(text, /【予想】\s*午後３時２０分/);
  assert.doesNotMatch(text, /NaN|不明/);
});

test('津波観測に関する情報を観測点と観測値つきで通知する', () => {
  const xml = fs.readFileSync(path.join(__dirname, 'samples/38_01_01_250710_VTSE51.xml'), 'utf8');
  const result = formatTsunami(parseTsunami(xml));
  const text = result.lines.map((line) => line.text).join('\n');
  assert.match(text, /【津波情報a】/);
  assert.match(text, /根室港/);
  assert.doesNotMatch(text, /沖合で津波観測/);
  assert.doesNotMatch(text, /予想高さ|【予想】/);
});

test('津波予報（若干の海面変動）だけでは津波注意報と表示しない', () => {
  const result = formatTsunami({
    eventId: 'slight-only',
    tsunami: {
      groups: { majorTsunami: [], warning: [], advisory: [] },
      forecasts: [{
        area: { name: '北海道太平洋沿岸東部' },
        category: { code: '71', kind: '津波予報（若干の海面変動）' },
        maxHeight: '０．２ｍ未満', formattedArrivalTime: '',
      }],
    },
  });
  const text = result.lines.map((line) => line.text).join('\n');
  assert.doesNotMatch(text, /津波注意報/);
  assert.match(text, /若干の海面変動/);
  assert.match(text, /被害の心配はありません/);
});
