const { formatTime } = require('./earthquake');
const LONG_PERIOD_MUNICIPALITIES = new Map(Object.entries(require('../../data/jma_long_period_municipalities.json')));

function toJst(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value ?? '');
  const text = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date);
  return `${text.replace(' ', 'T')}+09:00`;
}

function xmlScalar(value) {
  return typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value;
}

function validObservation(observation) {
  return Boolean(observation && observation.maxIntensity != null &&
    Array.isArray(observation.prefs) && Array.isArray(observation.areas));
}

function mapObservation(observation) {
  // VXSE53 の observation.cities は市町村別震度 (int 付き)。捨てると
  // Wolfx 報が後着したときに JMA 本体の市町村震度を地域名表示へ
  // 差し戻すため、JMA パーサと同じ形 (prefs>areas>cities と
  // cityGroups) へ必ず写す (2026-12-30 青森県津軽北部 M4.9)。
  const citiesByArea = new Map();
  const cityGroups = {};
  for (const city of observation.cities || []) {
    if (!city?.name || city.int == null || city.int === '') continue;
    const mapped = {
      name: city.name, code: xmlScalar(city.code), maxInt: xmlScalar(city.int),
      stations: (city.stations || []).map((station) => ({
        name: station.name, code: xmlScalar(station.code), int: xmlScalar(station.int),
      })),
    };
    if (!citiesByArea.has(city.area)) citiesByArea.set(city.area, []);
    citiesByArea.get(city.area).push(mapped);
    (cityGroups[mapped.maxInt] ||= []).push(mapped.name);
  }
  const prefs = observation.prefs.map((pref, index) => ({
    name: pref.name, code: xmlScalar(pref.code), maxInt: xmlScalar(pref.int),
    areas: observation.areas
      .map((area, areaIndex) => ({ area, areaIndex }))
      .filter(({ area }) => area.pref === index)
      .map(({ area, areaIndex }) => ({
        name: area.name, code: xmlScalar(area.code), maxInt: xmlScalar(area.int),
        cities: citiesByArea.get(areaIndex) || [],
      })),
  }));
  const groups = {};
  for (const pref of prefs) for (const area of pref.areas) (groups[area.maxInt] ||= []).push(area.name);
  return { maxInt: xmlScalar(observation.maxIntensity), maxLgInt: null, prefs, groups, cityGroups };
}

function resolveHypocenter(event, report) {
  const ref = report?.hypocenter;
  if (ref && typeof ref === 'object') return ref;
  if (Number.isInteger(ref) && Array.isArray(event?.hypocenters)) return event.hypocenters[ref] || null;
  return null;
}

function coordinateOf(hypocenter) {
  const latitude = Number(hypocenter.latitude);
  const longitude = Number(hypocenter.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return '';
  const latText = `${latitude >= 0 ? '+' : ''}${latitude}`;
  const lonText = `${longitude >= 0 ? '+' : ''}${longitude}`;
  const depth = Number(hypocenter.depth);
  return Number.isFinite(depth) ? `${latText}${lonText}-${Math.round(depth * 1000)}/` : `${latText}${lonText}/`;
}

function mapVxse53(event, report) {
  if (!report.time || !report.originTime || !validObservation(report.observation)) return null;
  const hypocenter = resolveHypocenter(event, report);
  if (!hypocenter?.name) return null;
  const comment = report.comments?.forecast || '';
  const tsunamiWorry = comment.includes('津波の心配はありません') ? false : comment.includes('津波') ? true : null;
  const targetDateTime = toJst(report.originTime);
  const serial = report.serial == null || report.serial === '' ? null
    : Number.isFinite(Number(report.serial)) ? Number(report.serial) : null;
  return {
    eventId: event.eventId, reportDateTime: toJst(report.time), targetDateTime,
    originTimeFormatted: formatTime(targetDateTime), infoType: '発表', serial,
    infoKind: '震源・震度情報', title: '震源・震度に関する情報', headline: '', comment, tsunamiWorry,
    isEEW: false,
    earthquake: {
      originTime: targetDateTime, arrivalTime: toJst(report.arrivalTime || report.originTime),
      hypocenter: {
        name: hypocenter.name, code: xmlScalar(hypocenter.code),
        coordinate: coordinateOf(hypocenter), description: hypocenter.description || '',
      },
      magnitude: xmlScalar(report.magnitude), magnitudeDescription: '',
    },
    intensity: mapObservation(report.observation),
  };
}

// Wolfx 詳細 JSON の観測 (observation) から長周期地震動の正規形を作る。
// 配置は JMA パーサ (lib/parsers/earthquake.js) と同じ: 細分区域の LgInt →
// groups、市町村の LgInt → cityGroups、観測点の LgInt → stationGroups。
// lg を持つ要素が1つも無い観測では null を返す (長周期の観測なし)。
function mapLgIntensity(observation) {
  if (!observation || observation.maxLongPeriod == null || observation.maxLongPeriod === '') return null;
  const groups = {};
  const cityGroups = {};
  const stationGroups = {};
  const push = (target, key, name) => {
    if (key == null || key === '' || !name) return;
    (target[String(key)] ||= []).push(name);
  };
  for (const area of observation.areas || []) {
    push(groups, area?.lg, area?.name);
    for (const station of area?.stations || []) push(stationGroups, station?.lg, station?.name);
  }
  for (const city of observation.cities || []) {
    push(cityGroups, city?.lg, city?.name);
    for (const station of city?.stations || []) push(stationGroups, station?.lg, station?.name);
  }
  // 実電文の VXSE62 では cities 自体が無く、観測点が areas 側にだけ
  // 並ぶことがある (2026-12-30)。その場合は JMA パーサと同じ
  // 観測点→市区町村の丸めで cityGroups を補う。
  if (!Object.keys(cityGroups).length) {
    const cityMaxLgInt = new Map();
    for (const [level, names] of Object.entries(stationGroups)) {
      for (const name of names) {
        const city = LONG_PERIOD_MUNICIPALITIES.get(name) || name;
        const previous = cityMaxLgInt.get(city);
        if (previous === undefined || Number(level) > Number(previous)) cityMaxLgInt.set(city, level);
      }
    }
    for (const [city, level] of cityMaxLgInt) push(cityGroups, level, city);
  }
  if (!Object.keys(groups).length && !Object.keys(cityGroups).length && !Object.keys(stationGroups).length) return null;
  return { maxLgInt: xmlScalar(observation.maxLongPeriod), groups, cityGroups, stationGroups };
}

// 長周期地震動をバレットンへ付加する。震度・震源の本体は元の報 (51/53) の
// ままにし、VXSE62 で置き換えない (62 単独の観測は市町村別震度を持たず、
// 置換すると表示が欠けるため)。長周期フレームの生成には発生時刻が要るので、
// 震源要素を持たないバレットンには originTime だけの earthquake を補う。
function attachLgIntensity(bulletin, lg) {
  if (!bulletin || !lg) return bulletin;
  bulletin.lgIntensity = lg;
  if (bulletin.intensity) bulletin.intensity = { ...bulletin.intensity, maxLgInt: lg.maxLgInt };
  if (!bulletin.earthquake) {
    bulletin.earthquake = { originTime: bulletin.targetDateTime, arrivalTime: bulletin.targetDateTime,
      hypocenter: null, magnitude: null, magnitudeDescription: '' };
  }
  return bulletin;
}

function mapVxse62(event, report, lg) {
  if (!report.time || !validObservation(report.observation)) return null;
  const targetDateTime = toJst(report.time);
  const originTime = toJst(report.originTime || report.time);
  const hypocenter = resolveHypocenter(event, report);
  const comment = report.comments?.forecast || '';
  const tsunamiWorry = comment.includes('津波の心配はありません') ? false : comment.includes('津波') ? true : null;
  const serial = report.serial == null || report.serial === '' ? null
    : Number.isFinite(Number(report.serial)) ? Number(report.serial) : null;
  return {
    eventId: event.eventId, reportDateTime: targetDateTime, targetDateTime,
    originTimeFormatted: formatTime(originTime), infoType: '発表', serial,
    infoKind: '長周期地震動に関する観測情報', title: '長周期地震動に関する観測情報', headline: '', comment, tsunamiWorry,
    isEEW: false,
    earthquake: {
      originTime, arrivalTime: toJst(report.arrivalTime || report.originTime || report.time),
      hypocenter: hypocenter?.name ? {
        name: hypocenter.name, code: xmlScalar(hypocenter.code),
        coordinate: coordinateOf(hypocenter), description: hypocenter.description || '',
      } : null,
      magnitude: xmlScalar(report.magnitude), magnitudeDescription: '',
    },
    intensity: { ...mapObservation(report.observation), maxLgInt: lg.maxLgInt },
    lgIntensity: lg,
  };
}

function mapWolfxEqEvent(event) {
  if (typeof event?.eventId !== 'string' || !event.eventId || !Array.isArray(event?.reports)) return null;
  const issued = (product) => event.reports
    .filter((item) => item?.product === product && item?.status === 'issued')
    .sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0));
  const report62 = issued('VXSE62')[0] || null;
  const lg62 = report62 ? mapLgIntensity(report62.observation) : null;
  const reports53 = issued('VXSE53');
  if (reports53.length) {
    const bulletin = mapVxse53(event, reports53[0]);
    if (bulletin) return attachLgIntensity(bulletin, mapLgIntensity(reports53[0].observation) || lg62);
  }
  const report = event.reports.find((item) => item?.product === 'VXSE51');
  const observation = report?.observation;
  if (report?.status === 'issued' && report.time && report.targetTime && validObservation(observation)) {
    const targetDateTime = toJst(report.targetTime);
    const bulletin = {
      eventId: event.eventId, reportDateTime: toJst(report.time), targetDateTime,
      originTimeFormatted: formatTime(targetDateTime), infoType: '発表', serial: null,
      infoKind: '震度速報', title: '震度速報', headline: '', comment: report.comments?.forecast || '', tsunamiWorry: null,
      isEEW: false,
      intensity: mapObservation(observation),
    };
    // VXSE52 (震源に関する情報) が既にあれば、震源要素だけを先行付与する。
    // 表示モデル (applyAtlasBulletin) はバレットン単位の置換しかできないため、
    // 部分更新はせず、詳細 JSON がイベント単位で全報を持つことを使って
    // マッパー側で合成する。reportDateTime と infoKind は震度速報 (VXSE51)
    // のまま変えない (52 は補足)。津波の見通しは VXSE52 のコメントからは
    // 導出しない: 要約フレームと本文で文言が食い違うため、確定は VXSE53 を待つ。
    const report52 = event.reports
      .filter((item) => item?.product === 'VXSE52' && item?.status === 'issued')
      .sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0))[0];
    const hypocenter52 = report52 ? resolveHypocenter(event, report52) : null;
    if (hypocenter52?.name) {
      bulletin.earthquake = {
        originTime: targetDateTime, arrivalTime: toJst(report52.arrivalTime || report52.originTime || report.targetTime),
        hypocenter: {
          name: hypocenter52.name, code: xmlScalar(hypocenter52.code),
          coordinate: coordinateOf(hypocenter52), description: hypocenter52.description || '',
        },
        magnitude: xmlScalar(report52.magnitude), magnitudeDescription: '',
      };
    }
    return attachLgIntensity(bulletin, lg62);
  }
  // 51/52/53 が無いイベントでは、VXSE62 単独でも表示対象にする
  if (report62 && lg62) return mapVxse62(event, report62, lg62);
  return null;
}

module.exports = { mapWolfxEqEvent };
