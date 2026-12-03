const { formatTime } = require('./earthquake');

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
  const prefs = observation.prefs.map((pref, index) => ({
    name: pref.name, code: xmlScalar(pref.code), maxInt: xmlScalar(pref.int),
    areas: observation.areas.filter((area) => area.pref === index).map((area) => ({
      name: area.name, code: xmlScalar(area.code), maxInt: xmlScalar(area.int), cities: [],
    })),
  }));
  const groups = {};
  for (const pref of prefs) for (const area of pref.areas) (groups[area.maxInt] ||= []).push(area.name);
  return { maxInt: xmlScalar(observation.maxIntensity), maxLgInt: null, prefs, groups, cityGroups: {} };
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

function mapWolfxEqEvent(event) {
  if (typeof event?.eventId !== 'string' || !event.eventId || !Array.isArray(event?.reports)) return null;
  const reports53 = event.reports
    .filter((item) => item?.product === 'VXSE53' && item?.status === 'issued')
    .sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0));
  if (reports53.length) {
    const bulletin = mapVxse53(event, reports53[0]);
    if (bulletin) return bulletin;
  }
  const report = event.reports.find((item) => item?.product === 'VXSE51');
  const observation = report?.observation;
  if (report?.status !== 'issued' ||
      !report.time || !report.targetTime || !validObservation(observation)) return null;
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
  return bulletin;
}

module.exports = { mapWolfxEqEvent };
