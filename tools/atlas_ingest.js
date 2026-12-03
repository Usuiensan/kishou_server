#!/usr/bin/env node
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { parseEarthquake } = require('../lib/parsers/earthquake');
const { parseTsunami } = require('../lib/parsers/tsunami');
const { mapP2PQuakeToEEW } = require('../lib/parsers/p2pquake');
const { mapEewJson } = require('../lib/parsers/eewJson');
const { mapWolfxEqEvent } = require('../lib/parsers/wolfxEq');
const { mapWolfxTsunami } = require('../lib/parsers/wolfxTsunami');

const SOURCE_NAMES = ['jma', 'p2p', 'axis', 'wolfx', 'projectbs'];
const { createAtlasData, createAtlasSnapshot, applyAtlasBulletin, pruneAtlasSnapshot } = require('../lib/atlasData');
const { createJmaXmlArchive } = require('../lib/jmaXmlArchive');

const MAX_XML_BYTES = 10 * 1024 * 1024;
const INTENSITY_SCALES = new Set(['1', '2', '3', '4', '5-', '5+', '6-', '6+', '7']);
const EEW_MAX_AGE_MS = 180_000;
const WOLFX_EQ_MAX_AGE_MS = 600_000;

function parseBulletinTime(value) {
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  if (!text) return NaN;
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) return Date.parse(text);
  return Date.parse(`${text.replace(' ', 'T')}+09:00`);
}

function isStaleEew(bulletin, now) {
  const publishedMs = parseBulletinTime(bulletin?.reportDateTime || bulletin?.reportTime);
  return Number.isFinite(publishedMs) && now - publishedMs > EEW_MAX_AGE_MS;
}

function validateIntensityBulletin(bulletin) {
  if (!bulletin || typeof bulletin !== 'object' || typeof bulletin.eventId !== 'string' ||
      !bulletin.eventId.trim() || Buffer.byteLength(bulletin.eventId, 'utf8') > 255 ||
      !['発表', '更新', '続報', '最終報', '取消'].includes(bulletin.infoType) ||
      !['震度速報', '震源・震度情報', '長周期地震動に関する観測情報'].includes(bulletin.infoKind)) throw new TypeError('invalid test intensity bulletin');
  const intensity = bulletin.intensity;
  const validScale = (value) => value == null || value === '' || INTENSITY_SCALES.has(String(value));
  if (!intensity || typeof intensity !== 'object' || !Array.isArray(intensity.prefs) || intensity.prefs.length > 47) throw new TypeError('invalid test intensity data');
  if (!validScale(intensity.maxInt)) throw new TypeError('invalid 震度階級');
  let names = 0;
  for (const field of ['groups', 'cityGroups']) {
    const groups = intensity[field];
    if (!groups || typeof groups !== 'object' || Array.isArray(groups)) throw new TypeError(`invalid ${field}`);
    for (const [scale, values] of Object.entries(groups)) {
      if (!INTENSITY_SCALES.has(scale) || !Array.isArray(values)) throw new TypeError(`invalid ${field} scale`);
      names += values.length;
      if (values.some((name) => typeof name !== 'string' || !name.trim() || Buffer.byteLength(name, 'utf8') > 192)) {
        throw new TypeError(`invalid ${field} name`);
      }
    }
  }
  if (names > 600 || intensity.prefs.some((pref) => !pref || typeof pref.name !== 'string' ||
      !pref.name.trim() || Buffer.byteLength(pref.name, 'utf8') > 192 || !validScale(pref.maxInt))) {
    throw new TypeError('invalid test intensity regions');
  }
}

function ingestXml(snapshot, xml, now = Date.now(), { allowTraining = false, enforceEewFreshness = false } = {}) {
  if (typeof xml !== 'string' || !xml.includes('<Report')) throw new TypeError('expected a JMA Report XML document');
  const earthquake = parseEarthquake(xml);
  const tsunami = !earthquake.isEEW && earthquake.infoKind?.includes('津波') ? parseTsunami(xml) : null;
  const statuses = [earthquake.status, tsunami?.status].filter(Boolean);
  const training = statuses.some((status) => status === '訓練' || status === '試験');
  const nonStandardStatus = statuses.find((status) => status !== '通常');
  if (nonStandardStatus && !allowTraining) {
    return { state: snapshot, kinds: [], filtered: true, reason: 'non_standard_status', status: nonStandardStatus, accepted: false };
  }
  if (statuses.some((status) => status !== '通常' && !(allowTraining && (status === '訓練' || status === '試験')))) {
    throw new Error(`unsupported bulletin status: ${statuses.find((status) => status !== '通常') || 'unknown'}`);
  }
  if (training) {
    earthquake.training = true;
    if (tsunami) tsunami.training = true;
  }

  const bulletins = [];
  let staleEew = false;
  if (earthquake.isEEW && enforceEewFreshness && isStaleEew(earthquake, now)) staleEew = true;
  else if (earthquake.isEEW) bulletins.push(createAtlasData('eew', earthquake));
  if (tsunami) bulletins.push(createAtlasData('tsunami', tsunami));
  const seismicCancel = earthquake.infoType === '取消' && /震度|地震情報/.test(earthquake.infoKind || '');
  if (!earthquake.isEEW && (earthquake.intensity || seismicCancel)) {
    bulletins.push(createAtlasData('intensity', earthquake), createAtlasData('vertical', earthquake));
  }
  if (!bulletins.length) {
    if (staleEew) return { state: snapshot, kinds: [], filtered: true, stale: true };
    if (earthquake.earthquake && !earthquake.intensity && !earthquake.isEEW && !tsunami
      && ['震源速報', '地震情報'].includes(earthquake.infoKind) && earthquake.infoType !== '取消') {
      return { state: snapshot, kinds: [], filtered: true, reason: 'no_displayable_content', accepted: false };
    }
    throw new Error(`unsupported JMA info kind: ${earthquake.infoKind || tsunami.infoKind || 'unknown'}`);
  }

  const next = bulletins.reduce((state, item) => applyAtlasBulletin(state, item, now), snapshot);
  return { state: next, kinds: bulletins.map(({ kind }) => kind), stale: staleEew, accepted: true };
}

function ingestEewJson(snapshot, source, input, now = Date.now(), { allowTraining = false, enforceEewFreshness = false } = {}) {
  const bulletin = mapEewJson(source, input, { allowTraining });
  if (!bulletin) return { state: snapshot, kinds: [], filtered: true };
  if (enforceEewFreshness && isStaleEew(bulletin, now)) {
    return { state: snapshot, kinds: [], filtered: true, stale: true,
      staleEvent: { eventId: bulletin.eventId, reportDateTime: bulletin.reportDateTime || bulletin.reportTime || null } };
  }
  return { state: applyAtlasBulletin(snapshot, createAtlasData('eew', bulletin), now), kinds: ['eew'], filtered: false };
}

function ingestP2P(snapshot, input, now = Date.now(), { enforceEewFreshness = false } = {}) {
  const bulletin = mapP2PQuakeToEEW(input);
  if (!bulletin) throw new TypeError('Atlas II P2P input accepts code 556 EEW bulletins only');
  if (enforceEewFreshness && isStaleEew(bulletin, now)) {
    return { state: snapshot, kinds: [], filtered: true, stale: true,
      staleEvent: { eventId: bulletin.eventId, reportDateTime: bulletin.reportDateTime || bulletin.reportTime || null } };
  }
  return { state: applyAtlasBulletin(snapshot, createAtlasData('eew', bulletin), now), kinds: ['eew'] };
}

function ingestWolfxEq(snapshot, input, now = Date.now()) {
  const bulletin = mapWolfxEqEvent(input);
  if (!bulletin) return { state: snapshot, changed: false, filtered: true };
  const reportTime = Date.parse(bulletin.reportDateTime);
  if (!Number.isFinite(reportTime) || now - reportTime > WOLFX_EQ_MAX_AGE_MS) {
    return { state: snapshot, changed: false, filtered: true };
  }
  try { validateIntensityBulletin(bulletin); }
  catch (error) { return { state: snapshot, changed: false, rejected: error.message }; }
  const next = [createAtlasData('intensity', bulletin), createAtlasData('vertical', bulletin)]
    .reduce((state, item) => applyAtlasBulletin(state, item, now), snapshot);
  const semantic = (value) => JSON.stringify(Object.fromEntries(Object.entries(value.layers)
    .map(([kind, rows]) => [kind, rows.map((row) => ({ ...row, receivedAt: undefined }))])));
  const changed = semantic(next) !== semantic(snapshot);
  return { state: next, changed };
}

function ingestWolfxTsunami(snapshot, input, now = Date.now()) {
  let bulletins;
  try { bulletins = mapWolfxTsunami(input, now); }
  catch (error) { return { state: snapshot, changed: false, rejected: error.message }; }
  if (!bulletins.length) return { state: snapshot, changed: false, filtered: true };
  // 鮮度はマッパー側の trusted / validUntil / status で担保する。警報の
  // 継続時間に上限は無いため、ここで年齢では落とさない。
  let state = snapshot;
  let applied = 0;
  const warnings = [];
  for (const bulletin of bulletins) {
    try {
      state = applyAtlasBulletin(state, createAtlasData('tsunami', bulletin), now);
      applied++;
    } catch (error) { warnings.push(error.message); }
  }
  if (!applied) return { state: snapshot, changed: false, rejected: warnings.join('; ') || 'no bulletin applied' };
  const semantic = (value) => JSON.stringify(Object.fromEntries(Object.entries(value.layers)
    .map(([kind, rows]) => [kind, rows.map((row) => ({ ...row, receivedAt: undefined }))])));
  return { state, changed: semantic(state) !== semantic(snapshot), ...(warnings.length ? { warnings } : {}) };
}

function ingestTestEvents(snapshot, input, now = Date.now()) {
  const events = Array.isArray(input?.events) ? input.events : [input];
  if (!events.length || events.length > 100) throw new TypeError('events must contain 1 to 100 items');
  let state = snapshot;
  const kinds = [];
  const acceptedEvents = [];
  for (const item of events) {
    const previous = state;
    let itemKinds, source;
    if (typeof item?.xml === 'string') {
      const result = ingestXml(state, item.xml, now);
      state = result.state;
      itemKinds = result.kinds;
      source = 'xml';
    } else if (item?.p2p && typeof item.p2p === 'object') {
      const result = ingestP2P(state, item.p2p, now);
      state = result.state;
      itemKinds = result.kinds;
      source = 'p2p';
    } else {
      if (!item?.atlasEvent && item?.kind && item?.bulletin && ['intensity', 'vertical'].includes(item.kind)) {
        validateIntensityBulletin(item.bulletin);
      }
      const bulletin = item?.atlasEvent || (item?.kind && item?.bulletin
        ? createAtlasData(item.kind, item.bulletin) : null);
      if (!bulletin) throw new TypeError('each event must contain xml, atlasEvent, or kind and bulletin');
      state = applyAtlasBulletin(state, bulletin, now);
      itemKinds = [bulletin.kind];
      source = 'atlasEvent';
    }
    kinds.push(...itemKinds);
    acceptedEvents.push(...summarizeChangedTestEvents(previous, state, itemKinds, source));
  }
  return { state, kinds, acceptedEvents };
}

function summarizeTestEvent(kind, { event, payload }, source) {
  const render = payload?.render || {};
  const areas = kind === 'eew' ? render.areas || []
    : kind === 'tsunami' ? ['major', 'warning', 'advisory'].flatMap((level) => render[level] || [])
      : kind === 'intensity' ? Object.values(render.regions || {}).flat()
        : [render.place].filter(Boolean);
  const summary = { kind, eventId:event.id, serial:event.serial, publishedAt:event.publishedAt,
    infoType:event.infoType, infoKind:event.infoKind, areas:[...new Set(areas)] };
  if (kind === 'eew' && source) summary.areaRecords = payload?.atlasII?.areas || [];
  if (source) summary.source = source;
  return summary;
}

function summarizeChangedTestEvents(previous, next, kinds, source) {
  return kinds.flatMap((kind) => next.layers[kind]
    .filter((row) => !previous.layers[kind].includes(row))
    .map((row) => summarizeTestEvent(kind, row, source)));
}

function summarizeTestEvents(snapshot) {
  return Object.entries(snapshot.layers).flatMap(([kind, rows]) => rows.map((row) => summarizeTestEvent(kind, row)));
}

function readBodyBuffer(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_XML_BYTES) {
        reject(Object.assign(new Error('JMA XML exceeds 10 MiB'), { statusCode: 413 }));
        request.destroy();
      } else chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function readBody(request) {
  return readBodyBuffer(request).then((buffer) => buffer.toString('utf8'));
}

function writeSnapshot(filePath, snapshot) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(snapshot)}\n`, 'utf8');
  fs.renameSync(temporary, filePath);
}

function start({ statePath = path.resolve('runtime/atlas-state.json'), host = '127.0.0.1', port = 8765, logger = console, testApi = false, testMode = false, atlasIIConfig = null, allowTraining = false, eewFreshnessGuard = false, xmlArchiveDir = null, xmlArchiveMaxBytes = undefined, xmlArchiveMinFreeBytes = undefined, xmlArchiveEnabled = true } = {}) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('JMA XML input must bind to loopback');
  let state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : createAtlasSnapshot();
  state = { ...state, display: { ...createAtlasSnapshot().display, ...state.display } };
  state = { ...state, sourceHealth: { jma: null, p2p: null, ...state.sourceHealth } };
  if (atlasIIConfig) state = { ...state, atlasIIConfig };
  state = { ...state, testMode: testApi === true || testMode === true };
  const changesPath = path.join(path.dirname(statePath), 'state-changes.jsonl');
  let xmlArchive = null;
  if (xmlArchiveEnabled) {
    try {
      xmlArchive = createJmaXmlArchive({ dir: xmlArchiveDir || path.join(path.dirname(statePath), 'jma-xml'),
        maxBytes: xmlArchiveMaxBytes, minFreeBytes: xmlArchiveMinFreeBytes, logger });
    } catch (error) {
      logger.error(`jma xml archive disabled: ${error.message}`);
    }
  }
  const readLastSeq = (filePath) => {
    if (!fs.existsSync(filePath)) return 0;
    const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').reverse();
    for (const line of lines) {
      try { const value = JSON.parse(line).seq; if (Number.isInteger(value)) return value; } catch (_) { /* ignore malformed tail */ }
    }
    return 0;
  };
  let seq = Number.isInteger(state.seq) ? state.seq : readLastSeq(changesPath);
  state = { ...state, seq };
  const semantic = (value) => JSON.stringify({ layers: Object.fromEntries(Object.entries(value.layers || {})
    .map(([kind, rows]) => [kind, rows.map((row) => ({ ...row, receivedAt: undefined }))])), notices: value.notices, display: value.display });
  let previousSemantic = semantic(state);
  let previousState = state;
  const rowKey = (row) => [row.kind, row.event?.id, row.event?.serial, row.event?.publishedAt, row.action].join('|');
  const rowSummary = (row) => {
    const event = row.event || {};
    const render = row.payload?.render || {};
    const summary = { kind: row.kind, eventId: event.id, serial: event.serial, infoType: event.infoType,
      infoKind: event.infoKind, title: event.title || null, publishedAt: event.publishedAt, action: row.action };
    if (row.kind === 'eew') Object.assign(summary, { hypocenterName: render.hypocenterName, magnitude: render.magnitude,
      depthKm: render.depthKm, maxInt: render.maxInt, isWarning: render.isWarning, isFinal: render.isFinal === true });
    if (row.kind === 'tsunami') for (const level of ['major', 'warning', 'advisory']) {
      const names = render[level] || []; summary[`${level}Count`] = names.length; summary[`${level}Names`] = names.slice(0, 3);
    }
    if (row.kind === 'intensity') summary.maxInt = render.maxInt;
    if (row.kind === 'vertical') summary.text = row.payload?.text;
    return summary;
  };
  const noticeKey = (notice) => ['notice', notice.kind, notice.event?.id, notice.payload?.notice].join('|');
  const commit = (next, trigger) => {
    const nextSemantic = semantic(next);
    if (nextSemantic !== previousSemantic) {
      const oldRows = Object.values(previousState.layers).flat();
      const newRows = Object.values(next.layers).flat();
      const oldKeys = new Set(oldRows.map(rowKey));
      const newKeys = new Set(newRows.map(rowKey));
      const added = newRows.filter((row) => !oldKeys.has(rowKey(row))).map(rowSummary);
      const removed = oldRows.filter((row) => !newKeys.has(rowKey(row))).map(rowSummary);
      const oldNotices = new Set((previousState.notices || []).map(noticeKey));
      const newNotices = new Set((next.notices || []).map(noticeKey));
      for (const notice of next.notices || []) if (!oldNotices.has(noticeKey(notice))) added.push({ kind: 'notice', eventId: notice.event?.id, notice: notice.payload?.notice });
      for (const notice of previousState.notices || []) if (!newNotices.has(noticeKey(notice))) removed.push({ kind: 'notice', eventId: notice.event?.id, notice: notice.payload?.notice });
      seq += 1;
      next = { ...next, seq };
      try {
        fs.mkdirSync(path.dirname(changesPath), { recursive: true });
        fs.appendFileSync(changesPath, `${JSON.stringify({ seq, ts: new Date().toISOString(), updatedAt: next.updatedAt, trigger,
          added, removed, active: Object.fromEntries([...Object.entries(next.layers), ['notices', next.notices || []]].map(([kind, rows]) => [kind, rows.length])) })}\n`);
      } catch (error) { logger.error(`failed to append state change: ${error.message}`); }
      previousSemantic = nextSemantic;
    }
    next = { ...next, seq };
    state = next;
    previousState = next;
    writeSnapshot(statePath, state);
  };
  let clockOffsetMs = 0;
  const currentTime = () => Date.now() + clockOffsetMs;
  let lastInputAt = null;
  let lastError = null;
  writeSnapshot(statePath, state);
  const server = http.createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      response.end(JSON.stringify({ ok: true, lastInputAt, lastError, testMode: state.testMode === true, display: state.display,
        virtualNow: testApi ? currentTime() : null, clockOffsetMs: testApi ? clockOffsetMs : null,
        atlasIIConfig: state.atlasIIConfig, seq,
        sourceHealth: state.sourceHealth,
        activeLayers: Object.fromEntries(Object.entries(state.layers).map(([kind, rows]) => [kind, rows.length])),
        ...(testApi ? { testEvents:summarizeTestEvents(state) } : {}) }));
      return;
    }
    if (testApi && request.method === 'POST' && request.url === '/test/events/remove') {
      try {
        const input = JSON.parse(await readBody(request));
        if (!input || typeof input !== 'object' || Array.isArray(input) ||
            !Object.hasOwn(state.layers, input.kind) || typeof input.eventId !== 'string' ||
            !input.eventId.trim() || Buffer.byteLength(input.eventId, 'utf8') > 255) throw new TypeError('kind and eventId are invalid');
        const rows = state.layers[input.kind];
        if (!rows.some((row) => row.event.id === input.eventId)) throw Object.assign(new Error('test event not found'), { statusCode:404 });
        state = { ...state, updatedAt:currentTime(), layers:{ ...state.layers,
          [input.kind]:rows.filter((row) => row.event.id !== input.eventId) },
          notices:(state.notices || []).filter((notice) => notice.kind !== input.kind || notice.event.id !== input.eventId) };
        commit(state, 'test');
        response.writeHead(200, { 'content-type':'application/json; charset=utf-8' });
        response.end(JSON.stringify({ removed:true, kind:input.kind, eventId:input.eventId }));
      } catch (error) {
        response.writeHead(error.statusCode || 422, { 'content-type':'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error:error.message }));
      }
      return;
    }
    if (testApi && request.method === 'POST' && request.url === '/test/clock') {
      try {
        const input = JSON.parse(await readBody(request));
        if (!Number.isFinite(input?.advanceMs) || input.advanceMs < 0 || input.advanceMs > 365 * 24 * 60 * 60_000) throw new TypeError('advanceMs must be between 0 and 365 days');
        clockOffsetMs += input.advanceMs;
        const now = currentTime();
        state = { ...pruneAtlasSnapshot(state, now), updatedAt: now };
        commit(state, 'test');
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ virtualNow: now, clockOffsetMs, activeLayers: Object.fromEntries(Object.entries(state.layers).map(([kind, rows]) => [kind, rows.length])) }));
      } catch (error) {
        response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/source-health') {
      try {
        const health = JSON.parse(await readBody(request));
        if (!SOURCE_NAMES.includes(health?.source) || typeof health.ok !== 'boolean' ||
            typeof health.at !== 'string' || !Number.isFinite(Date.parse(health.at))) throw new TypeError('invalid source health');
        const previous = state.sourceHealth[health.source] || {};
        state = { ...state, sourceHealth: { ...state.sourceHealth,
          [health.source]: { ...previous, ok: health.ok, at: health.at,
            lastReceivedAt: previous.lastReceivedAt || null,
            error: health.ok ? null : String(health.error || 'source unavailable') } } };
        commit(state, 'source-health');
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: true }));
      } catch (error) {
        response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: false, error: error.message }));
      }
      return;
    }
    if (testApi && request.method === 'POST' && request.url === '/test/events') {
      try {
        const body = await readBody(request);
        const input = request.headers['content-type']?.includes('application/xml')
          ? { xml: body } : JSON.parse(body);
        const result = ingestTestEvents(state, input, currentTime());
        state = result.state;
        commit(state, 'test');
        lastInputAt = new Date(currentTime()).toISOString();
        lastError = null;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: true, kinds: result.kinds, acceptedEvents: result.acceptedEvents, updatedAt: state.updatedAt }));
      } catch (error) {
        lastError = error.message;
        response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: false, error: error.message }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/eew') {
      try {
        const input = JSON.parse(await readBody(request));
        if (!SOURCE_NAMES.includes(input?.source) || input.source === 'jma' || input.source === 'p2p' ||
            !input.data || typeof input.data !== 'object') throw new TypeError('invalid EEW JSON input');
        const result = ingestEewJson(state, input.source, input.data, Date.now(), { allowTraining, enforceEewFreshness: eewFreshnessGuard });
        state = result.state;
        if (result.stale) logger.log(`dropped stale EEW from ${input.source}: eventId=${result.staleEvent?.eventId} reportDateTime=${result.staleEvent?.reportDateTime}`);
        if (!result.filtered) {
          commit(state, `eew:${input.source}`);
          lastInputAt = new Date().toISOString();
          lastError = null;
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: !result.filtered, filtered: result.filtered, stale: !!result.stale, kinds: result.kinds, updatedAt: state.updatedAt }));
      } catch (error) {
        lastError = error.message;
        response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: false, error: error.message }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/p2p') {
      try {
        const result = ingestP2P(state, JSON.parse(await readBody(request)), currentTime(), { enforceEewFreshness: eewFreshnessGuard });
        if (result.filtered) {
          logger.log(`dropped stale EEW from p2p: eventId=${result.staleEvent?.eventId} reportDateTime=${result.staleEvent?.reportDateTime}`);
          response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ accepted: false, filtered: true, stale: true }));
          return;
        }
        state = result.state;
        lastInputAt = new Date(currentTime()).toISOString();
        state = { ...state, sourceHealth: { ...state.sourceHealth,
          p2p: { ...state.sourceHealth.p2p, ok: true, at: lastInputAt, lastReceivedAt: lastInputAt, error: null } } };
        commit(state, 'p2p');
        lastError = null;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: true, kinds: result.kinds, updatedAt: state.updatedAt }));
      } catch (error) {
        lastError = error.message;
        response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ accepted: false, error: error.message }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/wolfx-eq') {
      try {
        const result = ingestWolfxEq(state, JSON.parse(await readBody(request)), currentTime());
        if (result.rejected) {
          response.writeHead(422, { 'content-type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ ok: false, error: result.rejected }));
          return;
        }
        if (!result.filtered) {
          state = result.state;
          commit(state, 'wolfx-eq');
          lastInputAt = new Date(currentTime()).toISOString();
          lastError = null;
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: true, filtered: !!result.filtered, changed: !!result.changed }));
      } catch (error) {
        lastError = error.message;
        response.writeHead(error instanceof SyntaxError ? 400 : (error.statusCode || 422), { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: false, error: error.message }));
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/wolfx-tsunami') {
      try {
        const result = ingestWolfxTsunami(state, JSON.parse(await readBody(request)), currentTime());
        if (result.rejected) {
          response.writeHead(422, { 'content-type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ ok: false, error: result.rejected }));
          return;
        }
        if (!result.filtered) {
          state = result.state;
          commit(state, 'wolfx-tsunami');
          lastInputAt = new Date(currentTime()).toISOString();
          lastError = null;
          if (result.warnings) logger.error(`wolfx-tsunami partial apply: ${result.warnings.join('; ')}`);
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: true, filtered: !!result.filtered, changed: !!result.changed }));
      } catch (error) {
        lastError = error.message;
        response.writeHead(error instanceof SyntaxError ? 400 : (error.statusCode || 422), { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ ok: false, error: error.message }));
      }
      return;
    }
    if (testApi && request.method === 'POST' && request.url === '/test/reset') {
      clockOffsetMs = 0;
      state = { ...createAtlasSnapshot(currentTime()), atlasIIConfig: state.atlasIIConfig,
        testMode: state.testMode === true,
        sourceHealth: { jma: null, p2p: null } };
      commit(state, 'test');
      lastInputAt = new Date(currentTime()).toISOString();
      lastError = null;
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ reset: true, updatedAt: state.updatedAt }));
      return;
    }
    if (testApi && request.method === 'POST' && request.url === '/test/layout') {
      try {
        const input = JSON.parse(await readBody(request));
        const { activeLayout, atlasIIConfig } = input;
        const replaceConfig = atlasIIConfig !== undefined;
        const config = atlasIIConfig === undefined ? state.atlasIIConfig : atlasIIConfig;
        if (!config || typeof config !== 'object' || Array.isArray(config) || typeof activeLayout !== 'string' ||
          (replaceConfig && config.activeLayout !== activeLayout) || !config.layouts || !Object.hasOwn(config.layouts, activeLayout)) throw new TypeError('unknown Atlas II layout');
        state = { ...state, updatedAt: currentTime(), atlasIIConfig: { ...config, activeLayout } };
        commit(state, 'test');
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ activeLayout }));
      } catch (error) {
        response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (testApi && request.method === 'POST' && request.url === '/test/display') {
      try {
        const input = JSON.parse((await readBody(request)).toString());
        const keys = ['tsunamiMap', 'tsunamiLeftMap', 'tsunamiLines', 'eewHorizontal', 'eewVertical', 'earthquakeTelop'];
        if (!keys.includes(input?.key) || typeof input.visible !== 'boolean') throw new TypeError('key and boolean visible are required');
        state = { ...state, updatedAt: currentTime(), display: { ...state.display, [input.key]: input.visible } };
        commit(state, 'test');
        lastInputAt = new Date(currentTime()).toISOString();
        lastError = null;
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ updatedAt: state.updatedAt, display: state.display }));
      } catch (error) {
        lastError = error.message;
        response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: error.message }));
      }
      return;
    }
    if (request.method !== 'POST' || request.url !== '/jma') {
      response.writeHead(404);
      response.end();
      return;
    }
    try {
      const xmlBuffer = await readBodyBuffer(request);
      if (xmlArchive) xmlArchive.enqueue(xmlBuffer, new Date(currentTime()));
      const xml = xmlBuffer.toString('utf8');
      const result = ingestXml(state, xml, currentTime(), { allowTraining, enforceEewFreshness: eewFreshnessGuard });
      if (result.filtered) {
        if (result.stale) logger.log('dropped stale EEW from jma');
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify(result.stale
          ? { accepted: false, filtered: true, stale: true }
          : { accepted: false, filtered: true, reason: result.reason, status: result.status, kinds: [] }));
        return;
      }
      if (result.stale) logger.log('dropped stale EEW from jma');
      state = result.state;
      lastInputAt = new Date(currentTime()).toISOString();
      state = { ...state, sourceHealth: { ...state.sourceHealth,
        jma: { ...state.sourceHealth.jma, ok: true, at: lastInputAt, lastReceivedAt: lastInputAt, error: null } } };
      commit(state, 'jma');
      lastError = null;
      logger.log(`accepted JMA bulletin: ${result.kinds.join(',')}`);
      response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ accepted: true, kinds: result.kinds, updatedAt: state.updatedAt }));
    } catch (error) {
      lastError = error.message;
      logger.error(`rejected JMA bulletin: ${error.message}`);
      response.writeHead(error.statusCode || 422, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ accepted: false, error: error.message }));
    }
  });
  const expiryTimer = setInterval(() => {
    const next = pruneAtlasSnapshot(state, currentTime());
    if (next !== state) {
      state = next;
      commit(next, 'expiry');
    }
  }, 1000);
  expiryTimer.unref();
  server.listen(port, host, () => logger.log(`JMA XML input listening at http://${host}:${server.address().port}/jma`));
  return { server, close: () => { clearInterval(expiryTimer); server.close(); if (xmlArchive) void xmlArchive.drain(); }, getState: () => state, xmlArchive };
}

if (require.main === module) {
  const { values } = parseArgs({ options: {
    state: { type: 'string', default: 'runtime/atlas-state.json' },
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8765' },
    'test-api': { type: 'boolean', default: false },
    'allow-training': { type: 'boolean', default: false },
    'test-mode': { type: 'boolean', default: false },
    layout: { type: 'string', default: 'examples/atlas-layouts.json' },
    'xml-archive-dir': { type: 'string', default: '' },
    'xml-archive-max-bytes': { type: 'string', default: '500000000' },
    'xml-archive-min-free-bytes': { type: 'string', default: '1000000000' },
  } });
  const service = start({ statePath: path.resolve(values.state), host: values.host, port: Number(values.port),
    testApi: values['test-api'], testMode: values['test-mode'], allowTraining: values['allow-training'],
    eewFreshnessGuard: !values['allow-training'], atlasIIConfig: JSON.parse(fs.readFileSync(path.resolve(values.layout), 'utf8')),
    xmlArchiveDir: values['xml-archive-dir'] ? path.resolve(values['xml-archive-dir']) : null,
    xmlArchiveMaxBytes: Number(values['xml-archive-max-bytes']), xmlArchiveMinFreeBytes: Number(values['xml-archive-min-free-bytes']) });
  const stop = () => service.close();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

module.exports = { ingestXml, ingestP2P, ingestEewJson, ingestWolfxEq, ingestWolfxTsunami, ingestTestEvents, start, writeSnapshot, SOURCE_NAMES, isStaleEew, parseBulletinTime, WOLFX_EQ_MAX_AGE_MS };
