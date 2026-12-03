"use strict";

// Wolfx 津波スナップショット (GET https://api.wolfx.jp/jma_tsunami.json) を
// JMA XML の津波パーサ (lib/parsers/tsunami.js) と同じ正規形バレットンへ変換する。
//
// Wolfx 津波 API は「全国の現在の状態」を返すスナップショット型で、電文型の
// JMA フィードとは形が違う。ここではスナップショットを JMA 電文と同じ単位に
// 分解して返す:
//   - 予報バレットン (VTSE41 相当): report + areas から forecasts を作る
//   - 観測バレットン (VTSE51 相当): forecasts も含む自己完結形 (JMA の VTSE51
//     電文自体が Forecast を含むため)。observations + offshoreObservations を持つ
//   - 沖合観測バレットン (VTSE52 相当): forecasts は空 (既存の保持マージ規則で
//     直前の forecasts を引き継ぐ)。offshoreObservations + estimations を持つ
// 返り値は reportDateTime 昇順 (同時刻は予報→観測の順) に並べた配列で、
// ingest 側がこの順に applyAtlasBulletin へ通す。
//
// 文言ルール (気象庁の文言だけを使う):
//   - 高さは Wolfx の maxWave.text (電文の高さ説明文) をそのまま使う。数値
//     (height) から文言は作らない。text が無ければ '' (空白) にする。
//   - 到達状態は firstWave の condition / conditions だけを使う。text は
//     意味が確定していないため到達状態には使わない。
//   - カテゴリ名はコードで決まる公式名称をそのまま使う (JMA 公式サンプル
//     電文全件で確認: 53 は「大津波警報：発表」、52 は「大津波警報」、50 は
//     「警報解除」、60 は「津波注意報解除」。接尾辞は付け足さない)。
//
// 信頼条件: Wolfx が trusted=true を返し、validUntil が未来で、状態が
// active / forecast_only / cleared のスナップショットだけを取り込む。
// 電文取消は Wolfx では status=unknown + trusted=false + report.status=
// cancelled で表される (公式 example で確認) ため、この経路では扱わず
// JMA フィードのフォールバックに任せる。

const { formatTime } = require('./tsunami');

const KNOWN_CODES = new Set(['50', '51', '52', '53', '60', '62', '71', '72', '73']);
const KIND_NAMES = {
  '53': '大津波警報：発表', '52': '大津波警報', '51': '津波警報', '62': '津波注意報',
  '71': '津波予報（若干の海面変動）', '72': '津波予報（若干の海面変動）', '73': '津波予報（若干の海面変動）',
  '50': '警報解除', '60': '津波注意報解除',
};
const LEVEL_CODES = { major_warning: '53', warning: '51', advisory: '62', forecast: '71' };

function toJstIso(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const jst = new Date(date.getTime() + 9 * 60 * 60_000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${jst.getUTCFullYear()}-${pad(jst.getUTCMonth() + 1)}-${pad(jst.getUTCDate())}`
    + `T${pad(jst.getUTCHours())}:${pad(jst.getUTCMinutes())}:${pad(jst.getUTCSeconds())}+09:00`;
}

function numericCode(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : value;
}

function rankOf(code) {
  const value = String(code || '');
  if (value === '53' || value === '52') return 4;
  if (value === '51') return 3;
  if (value === '62') return 2;
  if (value === '71' || value === '72' || value === '73') return 1;
  if (value === '50' || value === '60') return 0;
  return null;
}

function rankOfPrevious(previousKind) {
  if (previousKind == null || previousKind === '') return null;
  const text = String(previousKind);
  const byCode = rankOf(text);
  if (byCode != null) return byCode;
  if (LEVEL_CODES[text]) return rankOf(LEVEL_CODES[text]);
  if (text.includes('大津波警報')) return 4;
  if (text.includes('津波警報')) return 3;
  if (text.includes('津波注意報')) return 2;
  if (text.includes('若干')) return 1;
  if (text.includes('解除')) return 0;
  return null;
}

// area のカテゴリコードを決める。Wolfx の kind (公式コード文字列) を最優先し、
// 無い・未知の場合だけ level から導出する。解除 (level=cleared) は前回コードの
// 系統で 50 (警報系) / 60 (注意報系) に分ける。
function resolveCategoryCode(area) {
  const kind = area?.kind == null ? '' : String(area.kind);
  if (KNOWN_CODES.has(kind)) return kind;
  if (area?.level && LEVEL_CODES[area.level]) return LEVEL_CODES[area.level];
  if (area?.level === 'cleared') {
    const previousRank = rankOfPrevious(area.previousKind);
    return previousRank != null && previousRank >= 3 ? '50' : '60';
  }
  return '';
}

function categoryKindName(area, code) {
  return KIND_NAMES[code] || '';
}

function conditionText(wave) {
  if (!wave || typeof wave !== 'object') return '';
  if (typeof wave.condition === 'string' && wave.condition) return wave.condition;
  if (typeof wave.conditions === 'string') return wave.conditions;
  if (Array.isArray(wave.conditions)) return wave.conditions.filter((v) => typeof v === 'string').join('');
  return '';
}

function mapWaveTimes(wave) {
  return {
    arrivalTime: toJstIso(wave?.time),
    formattedArrivalTime: formatTime(wave?.time),
    condition: conditionText(wave),
  };
}

function mapMaxHeight(wave) {
  return {
    dateTime: toJstIso(wave?.time),
    formattedDateTime: formatTime(wave?.time),
    condition: conditionText(wave),
    value: wave?.height ?? '',
    description: typeof wave?.text === 'string' ? wave.text : '',
  };
}

function mapForecastArea(area) {
  const code = resolveCategoryCode(area);
  const forecast = {
    area: { name: area?.name || '', code: numericCode(area?.code) },
    category: { kind: categoryKindName(area, code), code: numericCode(code) },
    maxHeight: typeof area?.maxWave?.text === 'string' ? area.maxWave.text : '',
    formattedArrivalTime: area?.firstWave ? formatTime(area.firstWave.time) : '',
  };
  if (area?.firstWave && typeof area.firstWave === 'object') {
    forecast.firstHeight = {
      arrivalTime: toJstIso(area.firstWave.time),
      condition: conditionText(area.firstWave),
    };
  }
  const stations = Array.isArray(area?.stations) ? area.stations : [];
  if (stations.length) {
    forecast.stations = stations.map((station) => ({
      name: station?.name || '',
      code: numericCode(station?.code),
      highTideDateTime: toJstIso(station?.highTide),
      arrivalTime: toJstIso(station?.firstWave?.time),
      condition: conditionText(station?.firstWave),
    }));
  }
  return forecast;
}

function deriveGroups(forecasts) {
  const groups = { majorTsunami: [], warning: [], advisory: [] };
  for (const forecast of forecasts) {
    const code = String(forecast.category?.code || '');
    if (code === '52' || code === '53') groups.majorTsunami.push(forecast.area.name);
    else if (code === '51') groups.warning.push(forecast.area.name);
    else if (code === '62') groups.advisory.push(forecast.area.name);
  }
  return groups;
}

function containerAreas(container) {
  if (Array.isArray(container)) return container;
  return Array.isArray(container?.areas) ? container.areas : [];
}

function containerStations(container, areas) {
  const listed = Array.isArray(container?.stations) ? container.stations : [];
  const nested = areas.flatMap((area) => (Array.isArray(area?.stations) ? area.stations : []));
  const seen = new Set();
  const stations = [];
  for (const station of [...listed, ...nested]) {
    const key = String(station?.code ?? station?.name ?? '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    stations.push(station);
  }
  return stations;
}

function mapOffshoreObservations(container) {
  const areas = containerAreas(container);
  return containerStations(container, areas).map((station) => ({
    name: station?.name || '',
    code: numericCode(station?.code),
    sensor: station?.sensor || '',
    firstHeight: station?.firstWave && typeof station.firstWave === 'object'
      ? { ...mapWaveTimes(station.firstWave), initial: station.firstWave.initial || '' }
      : null,
    maxHeight: mapMaxHeight(station?.maxWave),
  }));
}

function mapAreaObservations(container) {
  return containerAreas(container).map((area) => ({
    area: { name: area?.name || '', code: numericCode(area?.code) },
    maxHeight: typeof area?.maxWave?.text === 'string' ? area.maxWave.text : '',
    firstHeight: area?.firstWave && typeof area.firstWave === 'object'
      ? { arrivalTime: toJstIso(area.firstWave.time), condition: conditionText(area.firstWave) }
      : null,
  }));
}

function mapEstimations(container) {
  return containerAreas(container).map((area) => ({
    area: { name: area?.name || '', code: numericCode(area?.code) },
    firstHeight: area?.firstWave && typeof area.firstWave === 'object'
      ? mapWaveTimes(area.firstWave)
      : null,
    maxHeight: mapMaxHeight(area?.maxWave),
  }));
}

function baseBulletin({ eventId, reportDateTime, title, infoKind }) {
  return {
    title,
    status: '通常',
    reportDateTime,
    targetDateTime: reportDateTime,
    originTimeFormatted: null,
    eventId,
    infoType: '発表',
    infoKind,
    headline: '',
    comment: '',
    warningComment: '',
  };
}

function mapWolfxTsunami(snapshot, now = Date.now()) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  if (snapshot.trusted !== true) return [];
  if (!['active', 'forecast_only', 'cleared'].includes(snapshot.status)) return [];
  const report = snapshot.report;
  if (!report || report.product !== 'VTSE41' || report.status !== 'issued') return [];
  if (snapshot.validUntil && !(Date.parse(snapshot.validUntil) > now)) return [];
  const eventIds = Array.isArray(report.eventIds) ? report.eventIds.map(String).filter(Boolean) : [];
  if (!eventIds.length) return [];
  const reportDateTime = toJstIso(report.time);
  if (!reportDateTime) return [];
  // JMA 電文の EventID は関連イベントの空白区切り複合 ID が正規形
  // (解除電文の公式サンプルで確認)。Wolfx の eventIds も同じ形にそろえる。
  const eventId = eventIds.join(' ');

  const areas = Array.isArray(snapshot.areas) ? snapshot.areas : [];
  const forecasts = areas.filter((area) => area && area.name).map(mapForecastArea);
  const groups = deriveGroups(forecasts);

  const forecastBulletin = {
    ...baseBulletin({ eventId, reportDateTime, title: '津波警報・注意報・予報', infoKind: '津波警報・注意報・予報' }),
    comment: snapshot.comments?.text || snapshot.text || '',
    warningComment: snapshot.comments?.warning || '',
    tsunami: { forecasts, observations: [], offshoreObservations: [], estimations: [], groups },
  };

  const bulletins = [{ order: 0, bulletin: forecastBulletin }];
  const entries = Array.isArray(snapshot.observations) ? snapshot.observations : [];
  for (const entry of entries) {
    if (!entry || entry.status === 'cancelled' || entry.cancelled === true) continue;
    if (entry.product !== 'VTSE51' && entry.product !== 'VTSE52') continue;
    const entryTime = toJstIso(entry.time);
    if (!entryTime) continue;
    const entryEventId = Array.isArray(entry.eventIds) && entry.eventIds.length
      ? entry.eventIds.map(String).join(' ') : eventId;
    const is51 = entry.product === 'VTSE51';
    bulletins.push({
      order: 1,
      bulletin: {
        ...baseBulletin({
          eventId: entryEventId,
          reportDateTime: entryTime,
          title: is51 ? '津波情報' : '沖合の津波観測に関する情報',
          infoKind: '津波情報',
        }),
        tsunami: {
          forecasts: is51 ? forecasts : [],
          observations: mapAreaObservations(entry.observed),
          offshoreObservations: mapOffshoreObservations(entry.observed),
          estimations: mapEstimations(entry.estimated),
          groups: is51 ? groups : { majorTsunami: [], warning: [], advisory: [] },
        },
      },
    });
  }

  return bulletins
    .sort((a, b) => (Date.parse(a.bulletin.reportDateTime) - Date.parse(b.bulletin.reportDateTime)) || (a.order - b.order))
    .map(({ bulletin }) => bulletin);
}

module.exports = { mapWolfxTsunami, resolveCategoryCode, categoryKindName };
