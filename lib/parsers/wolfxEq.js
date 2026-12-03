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
    infoKind: '震源・震度に関する情報', title: '震源・震度に関する情報', headline: '', comment, tsunamiWorry,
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
  return {
    eventId: event.eventId, reportDateTime: toJst(report.time), targetDateTime,
    originTimeFormatted: formatTime(targetDateTime), infoType: '発表', serial: null,
    infoKind: '震度速報', title: '震度速報', headline: '', comment: report.comments?.forecast || '', tsunamiWorry: null,
    isEEW: false,
    intensity: mapObservation(observation),
  };
}

module.exports = { mapWolfxEqEvent };
