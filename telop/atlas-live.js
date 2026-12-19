(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AtlasLive = api;
})(typeof globalThis === 'undefined' ? this : globalThis, function (root) {
  const kinds = ['eew', 'tsunami', 'intensity', 'vertical'];

  function newestFirst(items) {
    return [...items].sort((a, b) => (Date.parse(b.event?.publishedAt || '') || 0) - (Date.parse(a.event?.publishedAt || '') || 0)
      || Number(b.event?.serial || 0) - Number(a.event?.serial || 0));
  }

  // 表示済み判定に使う revision。表示側のページ列生成材料が変われば
  // 変わる。snapshot の displayedEarthquakes と照合する。
  function earthquakeRevision(earthquake) {
    return JSON.stringify([earthquake.event.publishedAt, earthquake.event.serial,
      earthquake.event.infoKind, earthquake.data, earthquake.summaryFrames,
      earthquake.longPeriodFrames]);
  }

  function intensityAtLeastOne(intensity) {
    return Number.parseInt(intensity?.maxInt, 10) >= 1;
  }

  function pageSeconds(blocks) {
    const visible = blocks.filter((block) => block.lines > 0);
    if (!visible.length) return 0;
    const lines = visible.reduce((total, block) => total + block.lines, 0);
    const weights = visible.map(({ body, ruby, locations, pairs }) =>
      (body + 0.25 * ruby) / 6 + 0.20 * locations + 0.30 * pairs);
    const max = Math.max(...weights);
    const sum = weights.reduce((total, weight) => total + weight, 0);
    const estimate = 2 + 0.35 * (lines - visible.length) + 0.45 * (visible.length - 1)
      + max + 0.25 * (sum - max);
    return Math.round(Math.min(12, Math.max(5, estimate)) * 2) / 2;
  }

  function measurePage(rows, locations, pairs) {
    // 時刻のコロンと小数点は値の一部として数える。
    const countBody = (text) => text.match(/(?<=\p{Nd})[.:．：](?=\p{Nd})|[^\s\p{P}]/gu)?.length ?? 0;
    let body = 0;
    let ruby = 0;
    // textContent にはルビと桁揃え用の不可視の札も含まれる。
    function excludeFromBody(node) {
      if (/\batlas-(intensity-continuation|tsunami-observation-spacer)\b/.test(node.className)) {
        body -= countBody(node.textContent);
      } else if (node.tagName === 'RT') {
        body -= countBody(node.textContent);
        ruby += [...node.textContent].length;
      } else {
        for (const child of node.children || []) excludeFromBody(child);
      }
    }
    for (const row of rows) {
      body += countBody(row.textContent);
      excludeFromBody(row);
    }
    return { lines: rows.length, body, ruby, locations, pairs };
  }

  function staleSources(health, now = Date.now()) {
    // 任意源 (axis/wolfx/projectbs) は、直近10分以内に状態報告があった場合だけ鮮度判定の対象にする
    // （無効化されている源を恒常的に未更新と表示しない）。
    const names = ['jma', 'p2p'];
    for (const name of ['axis', 'wolfx', 'projectbs']) {
      const at = Date.parse(health?.[name]?.at);
      if (Number.isFinite(at) && now - at <= 600_000) names.push(name);
    }
    return names.filter((name) => {
      const source = health?.[name];
      const updatedAt = Date.parse(source?.at);
      return !source || source.ok !== true || !Number.isFinite(updatedAt) || now - updatedAt > 120_000;
    });
  }

  // EEW の表示基準 (2026-11-26 ユーザー決定で投稿基準と分離)。
  // 表示は全件: 予報級は予想最大震度によらず角丸・半透明ウィンドウ
  // の2行テキスト、警報級は地図つきボックスで出す。Node 側の正本は
  // lib/eewAnnounce.js の eewDisplayMode で、ページへ埋め込まれる
  // このファイルは require できないため同じ判定をここにも持つ
  // (変更時は両方揃える)。

  // render の出し方: 'box' = 警報級 (地図つきボックス)、'window' =
  // 予報級 (ウィンドウの2行テキストのみ)。
  // isWarning が記録されていない旧形式の render は従来どおり 'box'。
  function eewDisplayMode(render) {
    if (!render || render.isWarning !== false) return 'box';
    return 'window';
  }

  // 予報級ウィンドウの2行テキスト (2026-11-14 ユーザー指定の書式)。
  // 1行目は「緊急地震速報(予報)[第N報]」(報数が取れなければ [第N報]
  // なし)、2行目はデータ行 (eewForecastDataLine)。データ行は警報級の
  // ストリップでも使うが、そちらは震源地名を省いた形にする。
  const EEW_MAX_INT_LABELS = { '4': '4', '5-': '5弱', '5+': '5強', '6-': '6弱', '6+': '6強', '7': '7' };

  // データ行: 震源地名 (電文のまま、短縮しない) に「で地震」を続け、
  // 最大震度・マグニチュード・深さを全角スペース1つで並べる。取れない
  // 要素は省く。最大震度が不明 (maxInt が null) のときは「最大震度不明」
  // とする。警報級のストリップ (omitHypocenter) では、ボックスの
  // 見出しに震源地名が書かれているため、地名要素ごと省く。
  function eewForecastDataLine(render, { omitHypocenter = false } = {}) {
    if (!render) return null;
    const parts = [];
    if (!omitHypocenter && render.hypocenterName) parts.push(`${render.hypocenterName}で地震`);
    parts.push(render.maxInt == null
      ? '最大震度不明' : `最大震度${EEW_MAX_INT_LABELS[render.maxInt] || render.maxInt}`);
    const magnitude = render.magnitude == null || render.magnitude === '' ? NaN : Number(render.magnitude);
    if (Number.isFinite(magnitude)) parts.push(`M${magnitude.toFixed(1)}`);
    if (render.depthKm != null && Number.isFinite(Number(render.depthKm))) {
      const depthKm = Number(render.depthKm);
      parts.push(depthKm === 0 ? '深さごく浅い' : `深さ${depthKm}km`);
    }
    return parts.join('　');
  }

  function eewForecastWindowLines(render) {
    if (!render) return null;
    const serial = render.serial == null ? null : Number(render.serial);
    const title = render.isFinal
      ? '緊急地震速報(予報)[最終報]'
      : Number.isFinite(serial) && serial > 0
      ? `緊急地震速報(予報)[第${serial}報]` : '緊急地震速報(予報)';
    return [`${render.training ? '【訓練】' : ''}${title}`, eewForecastDataLine(render)];
  }

  function eewVisibility(display, lEnabled, keepHorizontalForVertical) {
    return {
      horizontal: lEnabled ? keepHorizontalForVertical : display.eewHorizontal !== false,
      vertical: lEnabled && (keepHorizontalForVertical || display.eewVertical !== false),
    };
  }

  function composeAtlasView(snapshot) {
    if (!snapshot || snapshot.version !== 1 || !snapshot.layers || !kinds.every((kind) => Array.isArray(snapshot.layers[kind]))) {
      throw new TypeError('invalid atlas snapshot');
    }
    // EEW は級で出し分ける: 警報級はボックス用 (eew)、予報級は
    // ウィンドウ用 (eewWindow)。同時にある場合は両方を返す。
    const eewEntries = newestFirst(snapshot.layers.eew.filter((entry) => entry.action !== 'cancel'));
    const eew = eewEntries.find((entry) => eewDisplayMode(entry.payload?.render) === 'box') || null;
    const eewWindowEntry = eewEntries.find((entry) => eewDisplayMode(entry.payload?.render) === 'window') || null;
    const eewWindowRender = eewWindowEntry ? { ...eewWindowEntry.payload?.render, training: eewWindowEntry.event.training === true || eewWindowEntry.payload?.render?.training === true } : null;
    const eewWindow = eewWindowRender ? { lines: eewForecastWindowLines(eewWindowRender), hypocenterName: eewWindowRender.hypocenterName || '', hypocenterReading: eewWindowRender.hypocenterReading || '' } : null;
    const tsunami = { major: new Set(), warning: new Set(), advisory: new Set() };
    const tsunamiFrames = (snapshot.notices || []).filter((notice) => notice.kind === 'tsunami').map((notice) => ({ level: 'notice', label: notice.payload.notice, ...(notice.event?.training ? { training: true } : {}) }));
    // 提示順序はイベントごとに「地名一覧 → 変更 → 津波観測 → 各地域の詳細」。
    tsunamiFrames.push(...newestFirst(snapshot.layers.tsunami).flatMap((entry) => [
      ...(entry.payload?.tsunamiOverviewFrames || []),
      ...(entry.payload?.tsunamiChangeFrames || []),
      ...(entry.payload?.tsunamiObservationFrames || []),
      ...(entry.payload?.tsunamiFrames || []),
    ].map((frame) => ({
      ...frame, ...(entry.event.training ? { training: true } : {}), updateKey: `${entry.event.id}:${entry.event.serial || 0}:${entry.event.publishedAt || ''}:${frame.change ? `change:${frame.oldLevel}:${frame.newLevel}` : frame.level}:${frame.area || frame.station || ''}:${frame.height || frame.heightLabel || ''}:${frame.arrival || frame.timeLabel || ''}`,
    }))));
    for (const entry of snapshot.layers.tsunami) {
      for (const key of Object.keys(tsunami)) for (const area of entry.payload?.render?.[key] || []) tsunami[key].add(area);
    }
    const headlines = new Map(snapshot.layers.vertical
      .filter((entry) => entry.action !== 'cancel' && entry.payload?.text)
      .map(({ event, payload }) => [event.id, payload]));
    // 地震は先着順でなく新しい順。2周表示し終えた revision は
    // snapshot の表示済み記録で除外し、再起動後も再表示しない
    // (2026-12-18 旧地震が枠を占有し新地震が空き待ちになった)。
    const displayed = snapshot.displayedEarthquakes || {};
    const earthquakes = newestFirst(snapshot.layers.intensity
      .filter((entry) => entry.action !== 'cancel' && intensityAtLeastOne(entry.payload?.render)))
      .map(({ event, payload }) => {
        const training = event.training ? { training: true } : {};
        return {
          event,
          data: { ...payload.render, ...training },
          summaryFrames: (payload.summaryFrames || []).map((frame) => ({ ...frame, ...training })),
          longPeriodFrames: (payload.longPeriodFrames || []).map((frame) => ({ ...frame, ...training })),
          headline: headlines.get(event.id),
        };
      })
      .filter((earthquake) => displayed[earthquake.event.id]?.revision !== earthquakeRevision(earthquake));
    return {
      eew,
      eewWindow,
      tsunami: Object.fromEntries(Object.entries(tsunami).map(([key, areas]) => [key, [...areas]])),
      tsunamiFrames,
      display: { ...snapshot.display },
      testMode: snapshot.testMode === true,
      earthquakes,
      staleSources: staleSources(snapshot.sourceHealth),
    };
  }

  // 長周期の階級フレームのページ割り。札 (「長周期地震動」+「階級N」) は
  // 専用の行に置き、地名列は次の行に1行だけ置く (札の後ろに地名を
  // 続けない)。地名は市区町村単位。本文は40px、ルビは20px (モノルビ)。
  // 地名行は行幅いっぱい (1382.4px) を使う。従来レイアウト (地名列
  // 995.4px) での実測検証では22字が上限だったため、幅比で約30字まで
  // 伸ばせる計算になるが、余裕を見て28字を上限とする。地名の途中で
  // 切らず地名単位で改行する。単一の地名が28字を超える場合は、その
  // 地名だけで1行にする。見出し・説明行フレームはそのまま1ページに
  // する。札は別行のため、訓練時も地名行の幅は変わらず予算は同じ。
  const LONG_PERIOD_LINE_CHARACTERS = 28;

  function longPeriodPages(lpFrames) {
    const pages = [];
    for (const frame of lpFrames || []) {
      if (frame.type === 'heading' || frame.type === 'note') {
        pages.push({ type: frame.type, lines: frame.lines || [], ...(frame.training ? { training: true } : {}) });
        continue;
      }
      const maxCharacters = LONG_PERIOD_LINE_CHARACTERS;
      const chunks = [];
      let chunk = [];
      let characters = 0;
      for (const name of frame.names || []) {
        const length = [...name].length + (chunk.length ? 1 : 0);
        if (chunk.length && characters + length > maxCharacters) {
          chunks.push(chunk);
          chunk = [];
          characters = 0;
        }
        chunk.push(name);
        characters += [...name].length + (chunk.length > 1 ? 1 : 0);
      }
      if (chunk.length) chunks.push(chunk);
      if (!chunks.length) chunks.push([]);
      for (let start = 0; start < chunks.length; start += 1) {
        pages.push({
          type: 'class',
          level: frame.level,
          ...(frame.training ? { training: true } : {}),
          rows: [{ names: chunks[start], first: start === 0 }],
        });
      }
    }
    return pages;
  }

  // 津波予想行のデータ有無は、フォールバック文言 ('不明' / '到達時刻不明')
  // ではなく実データで判定する。lib/atlasData.js が frame.hasHeight /
  // frame.hasArrival を付ける。フラグが無いフレームでは文字列から復元する。
  // 注意報では警報級の高さ文言 (巨大・高い) は高さデータとして扱わない。
  function tsunamiHeightData(frame) {
    if (frame.level === 'advisory') {
      return !['巨大', '高い', '不明', ''].includes(String(frame.height ?? '').trim());
    }
    if (typeof frame.hasHeight === 'boolean') return frame.hasHeight;
    return Boolean(frame.height) && frame.height !== '不明';
  }

  function tsunamiArrivalData(frame) {
    if (typeof frame.hasArrival === 'boolean') return frame.hasArrival;
    return Boolean(frame.arrival) && frame.arrival !== '到達時刻不明';
  }

  // 予想行の [高さ, 到達] ラベル。高さ・予想時刻のどちらか片方でもデータが
  // あれば行を出し、データのない側は文言で埋めず全角スペースで埋める。
  // 高さ文言はカテゴリ対応 (巨大=大津波警報専用、高い=津波警報用) を
  // 描画側でそろえる。
  function tsunamiForecastValues(frame) {
    let heightLabel;
    if (!tsunamiHeightData(frame)) heightLabel = '　';
    else if (frame.level === 'warning' && frame.height === '巨大') heightLabel = '高い';
    else if (frame.level === 'major' && frame.height === '高い') heightLabel = '巨大';
    else heightLabel = frame.height;
    return [heightLabel, tsunamiArrivalData(frame) ? frame.arrival : '　'];
  }

  // All tsunami map copies (main, left, and alpha mirror) share one wall-clock
  // phase. CSS animations run on .tm-zone descendants, not on their <svg> parents.
  // Reading document.getAnimations() includes them even after an SVG is rebuilt.
  function syncTsunamiBlinkClock(unixMs) {
    if (typeof document === 'undefined' || typeof document.getAnimations !== 'function') return 0;
    const now = Number(unixMs);
    if (!Number.isFinite(now)) throw new TypeError('blink clock requires Unix milliseconds');
    let synchronized = 0;
    for (const animation of document.getAnimations()) {
      if (animation.animationName !== 'tmblink') continue;
      const duration = Number(animation.effect?.getTiming?.().duration);
      if (!Number.isFinite(duration) || duration <= 0) continue;
      animation.pause();
      // Do not advance by the nominal capture interval: missed/slow frames
      // should skip to the current phase, never accumulate a timing deficit.
      animation.currentTime = ((now % duration) + duration) % duration;
      synchronized++;
    }
    return synchronized;
  }

  function install(initialSnapshot) {
    if (typeof document === 'undefined') return;
    const stage = document.getElementById('stage');
    const clock = document.getElementById('atlas-clock');
    const intensity = document.getElementById('atlas-intensity');
    const headline = document.getElementById('atlas-headline');
    const alpha = document.getElementById('atlas-alpha-mirror');
    const sourceStatus = document.getElementById('atlas-source-status');
    const testNotice = document.getElementById('atlas-test-notice');
    const eewElement = document.getElementById('eew-box');
    const forecastWindowElement = document.getElementById('eew-forecast-window');
    const verticalEewElement = document.getElementById('eew-v');
    const tsunamiElement = document.getElementById('tsunami-mini');
    const tsunamiLeftElement = document.getElementById('tsunami-mini-left');
    const tsunamiSuperElement = document.getElementById('tsunami-super');
    let lastEew = null;
    let lastEewHorizontal = null;
    let lastEewVertical = null;
    let lastEewWindow = '';
    let lastTsunami = null;
    let lastTsunamiLeft = null;
    let tsunamiVisible = false;
    let tsunamiLeftVisible = false;
    let lEnabled = false;
    let keepHorizontalForVertical = false;
    let lTransitionTimer = null;
    const earthquakeBlocks = new Map();
    function notifyDisplayedEarthquake(eventId, revision) {
      // 配信サーバー経由で ingest の snapshot へ表示済みを記録する。
      // 失敗しても表示は止めない (次回再表示されるだけ)。
      try {
        const result = fetch('/displayed-earthquakes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ eventId, revision }),
        });
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* 表示継続を優先 */ }
    }
    let activeEarthquakes = new Set();
    let bandView;
    let firstEarthquake;
    let bandTimer = null;
    let pageDeadline = 0;
    let pageLimit = 0;
    let tsunamiPage = 0;
    let tsunamiKey = '';
    let tsunamiFrames = [];
    let tsunamiPendingFrames = null;
    const shownWarningIds = new Set();
    let tsunamiSuperFrames = [];
    let tsunamiSuperPage = 0;
    let tsunamiSuperCycle = 0;
    let tsunamiSuperTimer = null;
    let tsunamiSuperActive = false;
    let tsunamiSuperPendingFrames = null;
    const seenTsunamiUpdates = new Set();
    let eewLeft = 574.5;

    function labelTrainingEew(training) {
      if (!training) return;
      const boxHeadline = document.getElementById('headline');
      const verticalHeadline = document.getElementById('v-headline');
      for (const element of [boxHeadline, verticalHeadline]) {
        if (element && element.textContent && !element.textContent.startsWith('【訓練】')) {
          element.textContent = `【訓練】${element.textContent}`;
          if (typeof root.fitHeadline === 'function' && element === boxHeadline) root.fitHeadline(element);
        }
      }
    }

    function drawTsunamiSuper() {
      if (!tsunamiSuperElement) return;
      tsunamiSuperElement.replaceChildren();
      const pageCount = Math.ceil(tsunamiSuperFrames.length / 6);
      let previousLevel = '';
      for (const frame of tsunamiSuperFrames.slice(tsunamiSuperPage * 6, tsunamiSuperPage * 6 + 6)) {
        if (frame.level !== previousLevel) {
          const head = document.createElement('div');
          head.className = `tsunami-super-head tsunami-super-${frame.level}`;
          for (const [className, text] of [
            ['tsunami-super-kind', `${frame.label}${tsunamiSuperFrames.some((item) => item.level === frame.level && item.additional) ? ' 追加' : ''}`],
            ['', '▼第1波予想'], ['', '▼最大予想'],
          ]) {
            const cell = document.createElement('span');
            cell.className = className;
            cell.textContent = text;
            head.appendChild(cell);
          }
          tsunamiSuperElement.appendChild(head);
          previousLevel = frame.level;
        }
        const row = document.createElement('div');
        row.className = `tsunami-super-row tsunami-super-${frame.level}`;
        for (const [className, value] of [
          ['tsunami-super-area', frame.area],
          ['tsunami-super-arrival', frame.arrival],
          ['tsunami-super-height', frame.height],
        ]) {
          const cell = document.createElement('span');
          cell.className = className;
          cell.textContent = value;
          row.appendChild(cell);
        }
        tsunamiSuperElement.appendChild(row);
      }
      tsunamiSuperElement.style.display = tsunamiSuperActive ? 'block' : 'none';
    }

    function stopTsunamiSuper() {
      if (tsunamiSuperTimer) clearTimeout(tsunamiSuperTimer);
      tsunamiSuperTimer = null;
      tsunamiSuperActive = false;
      tsunamiSuperFrames = [];
      tsunamiSuperPendingFrames = null;
      if (tsunamiSuperElement) {
        tsunamiSuperElement.style.display = 'none';
        tsunamiSuperElement.replaceChildren();
      }
    }

    function advanceTsunamiSuper() {
      const pageCount = Math.ceil(tsunamiSuperFrames.length / 6);
      // 続報は表示中のページ列を最後まで流してから切り替える。
      if (tsunamiSuperPendingFrames && tsunamiSuperPage + 1 >= pageCount) {
        tsunamiSuperFrames = tsunamiSuperPendingFrames;
        tsunamiSuperPendingFrames = null;
        tsunamiSuperPage = 0;
        tsunamiSuperCycle = 0;
        drawTsunamiSuper();
        tsunamiSuperTimer = setTimeout(advanceTsunamiSuper, 7500);
        return;
      }
      tsunamiSuperPage += 1;
      if (tsunamiSuperPage >= pageCount) {
        tsunamiSuperPage = 0;
        tsunamiSuperCycle += 1;
      }
      if (tsunamiSuperCycle >= 2) {
        stopTsunamiSuper();
        return;
      }
      drawTsunamiSuper();
      tsunamiSuperTimer = setTimeout(advanceTsunamiSuper, 7500);
    }

    function updateTsunamiSuper(frames) {
      // 一覧フレームは区域行ではないので、拡大表示の対象から外す。
      const warnings = frames.filter((frame) => !frame.overview && (frame.level === 'major' || frame.level === 'warning'));
      if (!warnings.length) {
        stopTsunamiSuper();
        return;
      }
      const fresh = warnings.some((frame) => !seenTsunamiUpdates.has(frame.updateKey));
      for (const frame of warnings) seenTsunamiUpdates.add(frame.updateKey);
      if (fresh && tsunamiSuperActive) {
        // 表示中は即時差し替えせず、最後のページの後に流す。
        tsunamiSuperPendingFrames = warnings;
      } else if (fresh) {
        if (tsunamiSuperTimer) clearTimeout(tsunamiSuperTimer);
        tsunamiSuperFrames = warnings;
        tsunamiSuperPendingFrames = null;
        tsunamiSuperPage = 0;
        tsunamiSuperCycle = 0;
        tsunamiSuperActive = true;
        drawTsunamiSuper();
        tsunamiSuperTimer = setTimeout(advanceTsunamiSuper, 7500);
      } else if (tsunamiSuperActive && tsunamiSuperPendingFrames) {
        tsunamiSuperPendingFrames = warnings;
      } else if (tsunamiSuperActive) {
        tsunamiSuperFrames = warnings;
        tsunamiSuperPage %= Math.ceil(warnings.length / 6);
        drawTsunamiSuper();
      }
    }

    function applyControls(controls) {
      const lActive = (Number(controls?.flags) & 1) !== 0;
      const left = lActive ? 297 + (1920 - 803) / 2 - 281 : 297 + (1639 - 803) / 2;
      if (left !== eewLeft) {
        eewLeft = left;
        if (eewElement) eewElement.style.left = `${left}px`;
        // 予報級ウィンドウは EEW ボックスの中央寄せに追随しない。震度情報
        // テロップと同じ左端・同じ幅で固定する (CSS の #eew-forecast-window)。
        if (alpha) {
          const mask = alpha.querySelector('.atlas-alpha-eew');
          if (mask) mask.style.left = `${left}px`;
        }
      }
      if (lActive !== lEnabled) {
        lEnabled = lActive;
        renderHeadline();
        if (lTransitionTimer) clearTimeout(lTransitionTimer);
        keepHorizontalForVertical = lActive;
        if (lActive) {
          lTransitionTimer = setTimeout(() => {
            keepHorizontalForVertical = false;
            if (root.ATLAS_LAST_SNAPSHOT) applyAtlasSnapshot(root.ATLAS_LAST_SNAPSHOT);
          }, 1000);
        } else {
          lTransitionTimer = null;
        }
        if (root.ATLAS_LAST_SNAPSHOT) applyAtlasSnapshot(root.ATLAS_LAST_SNAPSHOT);
      }
    }

    function syncAlpha() {
      if (!alpha) return;
      alpha.replaceChildren();
      if (eewElement?.classList.contains('on')) {
        const mask = document.createElement('div');
        mask.className = 'atlas-alpha-eew';
        mask.setAttribute('aria-hidden', 'true');
        Object.assign(mask.style, { left: `${eewLeft}px`, top: '270px', width: '803px', height: '268px' });
        alpha.appendChild(mask);
      }
      if (tsunamiVisible && tsunamiElement) {
        const mirror = tsunamiElement.cloneNode(true);
        mirror.classList.add('atlas-alpha-tsunami');
        mirror.setAttribute('aria-hidden', 'true');
        mirror.style.top = '174px';
        mirror.style.left = '1357px';
        mirror.style.backgroundColor = '#999';
        const force = (selector, properties) => mirror.querySelectorAll(selector).forEach((element) => {
          for (const [name, value] of Object.entries(properties)) element.style.setProperty(name, value, 'important');
        });
        force('.tm-land', { fill: '#fff', stroke: '#fff' });
        force('.tm-coast', { fill: 'none', stroke: '#fff' });
        force('.tm-zone', { fill: '#fff', stroke: 'none' });
        force('.tm-label, .tm-legend-label, text, rect', { fill: '#fff', stroke: '#fff' });
        alpha.appendChild(mirror);
      }
    }

    // 総ルビ: 地名に読みがあればルビ付きで描く共通ヘルパー。ルビマスター
    // のモノルビセグメントがあればそれをそのまま使い (通常は漢字1字
    // ごと、困難な熟語だけ複数文字のセグメント)、無い名前は従来の
    // グループルビ (読みのひらがな部分を本文のひらがな並びと対応付け、
    // ルビは漢字部分にだけ付ける) にフォールバックする。読みが無い
    // 名前はそのまま出す。
    // 通常のカタカナはそのまま読めるためルビを振らないが、地名特有の
    // 「ヶ」「ケ」(が/か) だけは読み分け用にルビを残す。
    const KEEP_KATAKANA_RUBY = new Set(['ヶ', 'ケ']);
    const katakanaToHiragana = (text) => text.replace(/[\u30A1-\u30F6]/g, (ch) =>
      String.fromCodePoint(ch.codePointAt(0) - 0x60));
    const shouldSkipMonoRuby = (base, segmentReading) => !segmentReading
      || segmentReading === base
      || (!KEEP_KATAKANA_RUBY.has(base) && katakanaToHiragana(base) === segmentReading);

    function appendNameWithRuby(parent, name, reading, monoSegments) {
      if (!name) {
        parent.append(name || '');
        return;
      }
      const appendRuby = (base, rubyReading) => {
        if (!base) return;
        if (!rubyReading) {
          parent.append(base);
          return;
        }
        const ruby = document.createElement('ruby');
        ruby.textContent = base;
        const rt = document.createElement('rt');
        rt.textContent = rubyReading;
        ruby.appendChild(rt);
        parent.appendChild(ruby);
      };
      if (Array.isArray(monoSegments) && monoSegments.length) {
        for (const [base, segmentReading] of monoSegments) {
          if (shouldSkipMonoRuby(base, segmentReading)) parent.append(base);
          else appendRuby(base, segmentReading);
        }
        return;
      }
      if (!reading) {
        parent.append(name);
        return;
      }
      let baseIndex = 0;
      let readingIndex = 0;
      for (const match of name.matchAll(/(?:[ぁ-ゖ]+|(?:(?![ヶケ])[ァ-ヶー])+)/gu)) {
        const kanaReading = katakanaToHiragana(match[0]);
        const readingMatch = reading.indexOf(kanaReading, readingIndex);
        if (readingMatch < readingIndex) {
          parent.append(name.slice(baseIndex));
          baseIndex = name.length;
          break;
        }
        appendRuby(name.slice(baseIndex, match.index), reading.slice(readingIndex, readingMatch));
        parent.append(match[0]);
        baseIndex = match.index + match[0].length;
        readingIndex = readingMatch + kanaReading.length;
      }
      appendRuby(name.slice(baseIndex), reading.slice(readingIndex));
    }

    // 札にはルビを振らない (ルビは地域を表す固有名詞にだけ付ける)。
    // 札の中身は CSS 側で上下中央に置く (build_atlas.py が正本)。
    function setBadgeLabel(badge, text, suffix = '') {
      const label = document.createElement('span');
      label.className = 'atlas-badge-text';
      label.textContent = text + suffix;
      badge.append(label);
    }

    // 震度札の色は気象庁「気象情報の配色に関する設定指針」(令和2年改訂)
    // 表2-2の震度階級色で、背景色が震度ごとに決まる動的仕様。札自体に
    // 枠は付けず、明るい背景の札は黒文字にする (ユーザー決定)。文字の
    // 縁取りは CSS 側で付ける (2026-11-19 ユーザー決定)。
    // CSS 側に固定色は持たず、ここからインラインで付ける。
    const INTENSITY_BADGE_STYLES = {
      '1': { background: '#f2f2ff', color: '#111' },
      '2': { background: '#00aaff', color: '#fff' },
      '3': { background: '#0041ff', color: '#fff' },
      '4': { background: '#fae696', color: '#111' },
      '5-': { background: '#ffe600', color: '#111' },
      '5+': { background: '#ff9900', color: '#fff' },
      '6-': { background: '#ff2800', color: '#fff' },
      '6+': { background: '#a50021', color: '#fff' },
      '7': { background: '#b40068', color: '#fff' },
    };

    // 長周期の階級札の色 (気象庁検討会資料の素案カラー)。背景色は
    // 階級ごとに決まる。札自体に枠は付けず、明るい背景の札 (階級1, 2) は
    // 黒文字・縁取りなしにする (ユーザー決定)。現象札「長周期地震動」の色は CSS 側。
    const LONG_PERIOD_CLASS_STYLES = {
      '1': { background: '#faf500', color: '#111' },
      '2': { background: '#ff9900', color: '#111' },
      '3': { background: '#ff4b00', color: '#fff' },
      '4': { background: '#ff2800', color: '#fff' },
    };

    function earthquakePages({ data, summaryFrames, longPeriodFrames }) {
      const usingCityGroups = Boolean(data?.cityGroups && Object.keys(data.cityGroups).length);
      const groups = usingCityGroups ? data.cityGroups : data?.groups;
      const levels = ['7', '6+', '6-', '5+', '5-', '4', '3', '2', '1'];
      // 震度行の地名列は1行22字まで (区切り含む)。丸縁・字間 (0.06em /
      // 0.08em) 適用後のレイアウト幅 1459.2px に対する実データ検証で
      // はみ出し 0 件になる上限。
      // 発生時刻を各ページ先頭行へ付ける分、地名列の予算を狭める。
      const timeLabelLength = data?.originTimeLabel ? [...data.originTimeLabel].length + 3 : 0;
      const rowBudget = 22 - timeLabelLength;
      const rows = [];
      for (const level of levels) {
        let names = [];
        let characters = 0;
        for (const name of groups?.[level] || []) {
          const length = [...name].length + (names.length ? 1 : 0);
          if (names.length && characters + length > rowBudget) {
            rows.push({ level, names, first: !rows.some((row) => row.level === level) });
            names = [];
            characters = 0;
          }
          names.push(name);
          characters += [...name].length + (names.length > 1 ? 1 : 0);
        }
        if (names.length) rows.push({ level, names, first: !rows.some((row) => row.level === level) });
      }
      const pages = summaryFrames.map((frame) => ({ type: 'summary', ...frame }));
      for (let start = 0; start < rows.length; start += 2) {
        pages.push({ type: 'intensity', rows: rows.slice(start, start + 2) });
      }
      pages.push(...longPeriodPages(longPeriodFrames));
      return pages.filter((page) => page.rows?.length || page.lines?.some(Boolean));
    }

    function renderTsunamiPage(frame) {
      const trainingPrefix = frame.training ? '【訓練】' : '';
      const areaNames = (frame.areas?.length ? frame.areas : [frame.area]).filter(Boolean);
      if (frame.level === 'notice') {
        const notice = document.createElement('div');
        notice.className = 'atlas-summary-line';
        notice.textContent = `${trainingPrefix}${frame.label}`;
        intensity.appendChild(notice);
        return { locations: 0, pairs: 0 };
      }
      if (frame.observation) {
        // 津波観測: 1行目が紫札「津波観測」+観測点名、2行目が
        // 時刻+高さ (最大波の実測、無い間は第1波の到達)。
        // 2行目は不可視の札で桁位置を1行目の地点名に揃える。
        const line1 = document.createElement('div');
        line1.className = 'atlas-tsunami-line atlas-tsunami-observation';
        const badge = document.createElement('span');
        badge.className = 'atlas-tsunami-badge atlas-tsunami-observation-badge';
        setBadgeLabel(badge, `${trainingPrefix}津波観測`);
        const name = document.createElement('span');
        name.className = 'atlas-tsunami-text';
        appendNameWithRuby(name, frame.station, frame.readings?.[frame.station], frame.monoReadings?.[frame.station]);
        line1.append(badge, name);
        const line2 = document.createElement('div');
        line2.className = 'atlas-tsunami-line atlas-tsunami-observation';
        const spacer = document.createElement('span');
        spacer.className = 'atlas-tsunami-badge atlas-tsunami-observation-badge atlas-tsunami-observation-spacer';
        setBadgeLabel(spacer, `${trainingPrefix}津波観測`);
        const values = document.createElement('span');
        values.className = 'atlas-tsunami-text';
        values.textContent = `${frame.timeLabel}　${frame.heightLabel}`;
        line2.append(spacer, values);
        intensity.append(line1, line2);
        return { locations: 1, pairs: 1 };
      }
      if (frame.change) {
        const heading = document.createElement('div');
        heading.className = 'atlas-summary-line';
        heading.textContent = `${trainingPrefix}${frame.headline}`;
        const areas = document.createElement('div');
        areas.className = 'atlas-tsunami-line atlas-tsunami-change';
        for (const [index, name] of areaNames.entries()) {
          if (index) areas.append('　');
          appendNameWithRuby(areas, name, frame.readings?.[name], frame.monoReadings?.[name]);
        }
        intensity.append(heading, areas);
        return { locations: areaNames.length, pairs: 0 };
      }
      const category = document.createElement('div');
      category.className = `atlas-tsunami-line atlas-tsunami-${frame.level}`;
      const badge = document.createElement('span');
      badge.className = 'atlas-tsunami-badge';
      setBadgeLabel(badge, `${trainingPrefix}${frame.label}`);
      // 札の色は気象庁「気象情報の配色に関する設定指針」(令和2年
      // 改訂) 表1-2 (台風・津波・噴火等の情報) の津波警報等の色
      // (protocol/overlay-fixed.md の色対応表)。札自体に枠は
      // 付けず、明るい背景の注意報札は黒文字にする。
      const style = {
        major: { background: '#c800ff', color: '#fff' },
        warning: { background: '#ff2800', color: '#fff' },
        advisory: { background: '#faf500', color: '#111' },
      };
      const badgeStyle = style[frame.level] || style.warning;
      badge.style.backgroundColor = badgeStyle.background;
      badge.style.color = badgeStyle.color;
      if (badgeStyle.color === '#111') badge.className += ' atlas-badge-no-outline';
      category.appendChild(badge);
      if (frame.additional) {
        const addition = document.createElement('span');
        addition.className = 'atlas-tsunami-additional';
        addition.textContent = '追加';
        category.appendChild(addition);
      }
      const area = document.createElement('span');
      area.className = 'atlas-tsunami-text';
      // 地域を表す固有名詞は全てルビを付ける (津波の区域名も対象)。
      areaNames.forEach((name, index) => {
        if (index) area.append('　');
        appendNameWithRuby(area, name, frame.readings?.[name], frame.monoReadings?.[name]);
      });
      category.appendChild(area);
      intensity.appendChild(category);
      const hasForecast = !frame.grouped && !frame.overview && (tsunamiHeightData(frame) || tsunamiArrivalData(frame));
      if (hasForecast) {
        const detail = document.createElement('div');
        detail.className = 'atlas-tsunami-line atlas-tsunami-detail';
        const forecast = document.createElement('span');
        forecast.className = 'atlas-tsunami-forecast-badge';
        setBadgeLabel(forecast, '予想');
        const values = document.createElement('span');
        values.className = 'atlas-tsunami-text';
        // 予想行は、高さ・予想時刻のどちらか片方でもデータがあれば
        // 出す。データのない側は「高さ不明」「到達時刻不明」のような
        // 文言で埋めず、全角スペースで埋める (気象庁が言っていない
        // 文言を載せない)。文言のカテゴリ対応と空白化は
        // tsunamiForecastValues が担う。
        const [heightLabel, arrivalLabel] = tsunamiForecastValues(frame);
        values.textContent = `${heightLabel}　${arrivalLabel}`;
        detail.append(forecast, values);
        intensity.appendChild(detail);
      }
      return { locations: areaNames.length, pairs: hasForecast ? areaNames.length : 0 };
    }

    function renderSummaryPage(frame) {
      for (const [index, text] of frame.lines.entries()) {
        if (!text) continue;
        const line = document.createElement('div');
        line.className = 'atlas-summary-line';
        const trainingPrefix = frame.training && index === 0 ? '【訓練】' : '';
        if (index === 0 && frame.hypocenterName && frame.hypocenterReading
          && text === `震源は${frame.hypocenterName}`) {
          line.append(trainingPrefix, '震源は');
          appendNameWithRuby(line, frame.hypocenterName, frame.hypocenterReading);
          if (frame.timeLabel) line.append(`（${frame.timeLabel}ごろ）`);
        } else if (index === 0 && frame.timeLabel && text.startsWith('震源は')) {
          line.textContent = `${trainingPrefix}${text}（${frame.timeLabel}ごろ）`;
        } else line.textContent = `${trainingPrefix}${text}`;
        intensity.appendChild(line);
      }
    }

    function renderLongPeriodPage(page, data) {
      const badgeLine = document.createElement('div');
      badgeLine.className = 'atlas-longperiod-line';
      const badge = document.createElement('span');
      badge.className = 'atlas-longperiod-badge';
      setBadgeLabel(badge, `${page.training ? '【訓練】' : ''}長周期地震動`);
      const classBadge = document.createElement('span');
      classBadge.className = 'atlas-longperiod-class-badge';
      setBadgeLabel(classBadge, '階級', String(page.level));
      const classStyle = LONG_PERIOD_CLASS_STYLES[page.level];
      if (classStyle) {
        classBadge.style.backgroundColor = classStyle.background;
        classBadge.style.color = classStyle.color;
        if (classStyle.color === '#111') classBadge.className += ' atlas-badge-no-outline';
      }
      badgeLine.append(badge, classBadge);
      intensity.appendChild(badgeLine);
      for (const row of page.rows) {
        const line = document.createElement('div');
        line.className = 'atlas-longperiod-line';
        const names = document.createElement('span');
        names.className = 'atlas-longperiod-names';
        // 地域を表す固有名詞は全てルビを付ける (市区町村名も対象。
        // 行割りの文字数カウントは従来どおり地名の文字数で行う)。
        row.names.forEach((name, index) => {
          if (index) names.append('　');
          appendNameWithRuby(names, name, data.cityReadings?.[name], data.cityMonoReadings?.[name]);
        });
        line.append(names);
        intensity.appendChild(line);
      }
    }

    function renderIntensityPage(rows, data) {
      const labels = { '6+': '6強', '6-': '6弱', '5+': '5強', '5-': '5弱' };
      for (const [offset, row] of rows.entries()) {
        const line = document.createElement('div');
        line.className = `atlas-intensity-row ${offset === 0 ? 'top' : 'bottom'}`;
        const badge = document.createElement('span');
        const showBadge = row.first || offset === 0;
        badge.className = showBadge ? 'atlas-intensity-badge' : 'atlas-intensity-continuation';
        const suffix = String(labels[row.level] || row.level);
        // 継続行も同じ文言を (不可視で) 入れ、札と同じ幅にする。
        setBadgeLabel(badge, `${data?.training ? '【訓練】' : ''}震度`, suffix);
        if (showBadge) {
          const badgeStyle = INTENSITY_BADGE_STYLES[row.level];
          if (badgeStyle) {
            badge.style.backgroundColor = badgeStyle.background;
            badge.style.color = badgeStyle.color;
            if (badgeStyle.color === '#111') badge.className += ' atlas-badge-no-outline';
          }
        }
        // 地域列の開始位置は級表記によらず固定 (CSS の列幅+列間)。
        // 間隔は結果として 6強で漢字1つ分弱、震度2で2つ分弱になる。
        const areas = document.createElement('span');
        areas.className = 'atlas-intensity-areas';
        // 地域を表す固有名詞は全てルビを付ける。市区町村名
        // (cityGroups) でも細分区域名 (groups へのフォールバック)
        // でも同じに扱う。
        row.names.forEach((name, index) => {
          if (index) areas.append('　');
          appendNameWithRuby(areas, name, data.cityReadings?.[name], data.cityMonoReadings?.[name]);
        });
        // どの地震の震度か分かるよう発生時刻を付ける。
        if (offset === 0 && data?.originTimeLabel) areas.append(`（${data.originTimeLabel}ごろ）`);
        line.append(badge, areas);
        intensity.appendChild(line);
      }
    }

    function renderEarthquakePage(page, data) {
      const locations = page.rows?.reduce((total, row) => total + row.names.length, 0) || 0;
      if (page.type === 'intensity') renderIntensityPage(page.rows, data);
      else if (page.type === 'class') renderLongPeriodPage(page, data);
      else renderSummaryPage(page);
      return { locations, pairs: 0 };
    }

    function scheduleBandPage() {
      if (bandTimer !== null) clearTimeout(bandTimer);
      bandTimer = setTimeout(advanceBand, Math.max(0, pageDeadline - Date.now()));
    }

    function advanceBand() {
      bandTimer = null;
      intensity.replaceChildren();
      const metrics = [];
      const measureBlock = (render) => {
        const start = intensity.children.length;
        const { locations, pairs } = render();
        const rows = Array.from(intensity.children).slice(start);
        if (rows.length === 2) rows[1].setAttribute('data-atlas-second-line', '');
        metrics.push(measurePage(rows, locations, pairs));
      };

      const latestFrames = bandView.tsunamiFrames;
      const latestKey = JSON.stringify(latestFrames);
      if (!latestFrames.length) {
        tsunamiFrames = [];
        tsunamiPendingFrames = null;
        tsunamiPage = 0;
        tsunamiKey = '';
      } else {
        if (!tsunamiFrames.length) {
          tsunamiFrames = latestFrames;
          tsunamiKey = latestKey;
          tsunamiPage = 0;
        } else if (latestKey !== tsunamiKey) {
          // 続報は即時差し替えせず、表示中のフレーム列を最後まで流す。
          tsunamiPendingFrames = latestFrames;
        } else {
          tsunamiPendingFrames = null;
        }
        if (tsunamiPendingFrames && tsunamiPage >= tsunamiFrames.length) {
          tsunamiFrames = tsunamiPendingFrames;
          tsunamiPendingFrames = null;
          tsunamiKey = latestKey;
          tsunamiPage = 0;
        }
        if (tsunamiPage >= tsunamiFrames.length) tsunamiPage = 0;
        measureBlock(() => renderTsunamiPage(tsunamiFrames[tsunamiPage]));
        tsunamiPage += 1;
      }

      const candidates = new Map(bandView.earthquakes.map((earthquake) => [earthquake.event.id, earthquake]));
      for (const id of [...earthquakeBlocks.keys()]) {
        if (!candidates.has(id)) earthquakeBlocks.delete(id);
      }
      const ready = [];
      // 新しい順 (bandView.earthquakes の順) に処理する。
      for (const earthquake of bandView.earthquakes) {
        const block = earthquakeBlocks.get(earthquake.event.id);
        if (!block) continue;
        if (bandView.display.earthquakeTelop === false) continue;

        const revision = earthquakeRevision(earthquake);
        if (!block.pages?.length) {
          block.revision = revision;
          block.pages = earthquakePages(earthquake);
          block.nextPage = 0;
          block.earthquake = earthquake;
          block.pendingRevision = null;
          block.pendingEarthquake = null;
        } else if (revision !== block.revision) {
          // 続報は即時差し替えせず、表示中のページ列を最後まで流す。
          block.pendingRevision = revision;
          block.pendingEarthquake = earthquake;
        } else {
          block.earthquake = earthquake;
          block.pendingRevision = null;
          block.pendingEarthquake = null;
        }
        if (block.pendingEarthquake
          && (block.nextPage === 0 || block.nextPage % block.pages.length === 0)) {
          block.revision = block.pendingRevision;
          block.pages = earthquakePages(block.pendingEarthquake);
          block.nextPage = 0;
          block.earthquake = block.pendingEarthquake;
          block.pendingRevision = null;
          block.pendingEarthquake = null;
        }
        if (block.nextPage < block.pages.length * 2) ready.push({ earthquake: block.earthquake, block });
      }

      // 同時表示枠は新しい順に最大3件。EEW警報中は旧地震を退避させ
      // 最新1件だけにする (2026-12-18 旧地震と警報が同居した)。
      const eewWarning = bandView.eew?.payload?.render?.isWarning === true;
      const limit = eewWarning ? 1 : 3;
      const nextActive = new Set();
      for (const { earthquake } of ready) {
        if (nextActive.size === limit) break;
        nextActive.add(earthquake.event.id);
      }
      activeEarthquakes = nextActive;
      firstEarthquake = null;
      for (const { earthquake, block } of ready) {
        if (!activeEarthquakes.has(earthquake.event.id)) continue;
        const page = block.pages[block.nextPage % block.pages.length];
        block.nextPage++;
        if (block.nextPage >= block.pages.length * 2 && block.notifiedRevision !== block.revision) {
          // 2周表示し終えたら表示済みとして記録側へ通知する。
          // 再起動後に同じ revision を再表示しないため。
          block.notifiedRevision = block.revision;
          notifyDisplayedEarthquake(earthquake.event.id, block.revision);
        }
        firstEarthquake ??= earthquake;
        measureBlock(() => renderEarthquakePage(page, earthquake.data));
      }
      renderHeadline();
      positionForecastWindow();

      const seconds = pageSeconds(metrics);
      if (seconds) {
        const startedAt = Date.now();
        pageDeadline = startedAt + seconds * 1000;
        pageLimit = startedAt + 14_000;
        scheduleBandPage();
      }
    }

    function renderHeadline() {
      if (!headline) return;
      headline.replaceChildren();
      const title = firstEarthquake?.headline;
      const noTsunamiWorry = lEnabled && firstEarthquake?.summaryFrames
        .some((frame) => frame.lines?.includes('津波の心配はありません'));
      headline.style.display = noTsunamiWorry || title ? 'block' : 'none';
      headline.style.color = noTsunamiWorry ? '#fff' : '';
      if (noTsunamiWorry) {
        headline.textContent = '津波の心配なし';
      } else if (title?.place && title.reading) {
        const ruby = document.createElement('ruby');
        ruby.textContent = title.place;
        const reading = document.createElement('rt');
        reading.textContent = title.reading;
        ruby.appendChild(reading);
        const number = document.createElement('span');
        number.className = 'atlas-headline-number';
        number.textContent = title.intensity;
        headline.append(ruby, 'で震度', number);
      } else {
        headline.textContent = title?.text || '';
      }
    }

    function positionForecastWindow() {
      if (forecastWindowElement?.style.display !== 'block') return;
      const rows = intensity?.children;
      forecastWindowElement.className = rows?.length ? 'top below-summary' : 'top';
      // 画面座標からステージ全体の縮尺を取り除き、帯自体の拡大は残す。
      const extraHeight = rows?.length > 2
        ? rows[rows.length - 1].getBoundingClientRect().bottom - rows[1].getBoundingClientRect().bottom
        : 0;
      const stageScale = extraHeight ? stage.getBoundingClientRect().height / stage.offsetHeight : 1;
      forecastWindowElement.style.marginTop = `${extraHeight / stageScale}px`;
    }

    function applyAtlasSnapshot(snapshot) {
      const view = composeAtlasView(snapshot);
      root.ATLAS_LAST_SNAPSHOT = snapshot;
      updateTsunamiSuper(view.tsunamiFrames);
      if (clock) clock.textContent = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }).format(new Date());
      if (sourceStatus) {
        const stale = view.staleSources;
        const awaiting = view.eew?.payload?.render?.awaitingFollowup === true;
        const parts = [];
        if (awaiting) parts.push('緊急地震速報 続報未受信');
        if (stale.length) parts.push(`情報源未更新: ${stale.join(' / ').toUpperCase()}`);
        sourceStatus.textContent = parts.join(' / ');
        sourceStatus.style.display = parts.length ? 'block' : 'none';
      }
      if (testNotice) testNotice.style.display = view.testMode ? 'flex' : 'none';

      const eew = view.eew;
      const eewKey = eew ? `${eew.event.id}:${eew.event.serial}:${eew.event.publishedAt}:${eew.payload?.render?.awaitingFollowup ? 'awaiting' : ''}` : '';
      const { horizontal: eewHorizontal, vertical: eewVertical } = eewVisibility(view.display, lEnabled, keepHorizontalForVertical);
      let alphaDirty = false;
      if (eewKey !== lastEew || eewHorizontal !== lastEewHorizontal || eewVertical !== lastEewVertical) {
        if (eew?.payload?.render) {
          const input = eew.payload.render;
          const renderInput = { ...input, training: eew.event.training === true || input.training === true };
          if (eewHorizontal) {
            if (eewKey !== lastEew && lastEewHorizontal && lastEew?.startsWith(`${eew.event.id}:`) && typeof renderEEWUpdate === 'function') renderEEWUpdate(renderInput);
            else renderEEW(renderInput);
            labelTrainingEew(renderInput.training);
          } else eewElement?.classList.remove('on');
          if (eewVertical) {
            renderEEWVertical(renderInput);
            labelTrainingEew(renderInput.training);
          }
          else verticalEewElement?.classList.remove('on');
        } else {
          eewElement?.classList.remove('on');
          verticalEewElement?.classList.remove('on');
        }
        lastEew = eewKey;
        lastEewHorizontal = eewHorizontal;
        lastEewVertical = eewVertical;
        alphaDirty = true;
      }

      const tsunamiJson = JSON.stringify(view.tsunami);
      const hasTsunamiAreas = view.tsunami.warning.length > 0 || view.tsunami.major.length > 0;
      const advisoryOnly = view.tsunami.advisory.length > 0 && !hasTsunamiAreas;
      const nextTsunamiVisible = view.display.tsunamiMap !== false && hasTsunamiAreas;
      const tsunamiRenderKey = `${tsunamiJson}:${view.display.tsunamiLines !== false}:${advisoryOnly}`;
      if (tsunamiRenderKey !== lastTsunami || nextTsunamiVisible !== tsunamiVisible) {
        tsunamiVisible = nextTsunamiVisible;
        if (tsunamiElement) {
          tsunamiElement.className = advisoryOnly ? 'advisory-only' : '';
          tsunamiElement.style.display = tsunamiVisible ? '' : 'none';
          if (tsunamiVisible && typeof renderTsunamiMini === 'function') renderTsunamiMini({ ...view.tsunami, linesVisible: view.display.tsunamiLines !== false });
          else if (!tsunamiVisible) tsunamiElement.replaceChildren();
        }
        lastTsunami = tsunamiRenderKey;
        alphaDirty = true;
      }
      const verticalEewVisible = verticalEewElement?.classList.contains('on') === true;
      const leftMapEnabled = view.display.tsunamiLeftMap !== false;
      const leftMapKey = `${tsunamiJson}:${view.display.tsunamiLines !== false}:${leftMapEnabled}:${verticalEewVisible}`;
      const nextTsunamiLeftVisible = leftMapEnabled && !verticalEewVisible && hasTsunamiAreas;
      if (leftMapKey !== lastTsunamiLeft || nextTsunamiLeftVisible !== tsunamiLeftVisible) {
        tsunamiLeftVisible = nextTsunamiLeftVisible;
        if (tsunamiLeftElement) {
          tsunamiLeftElement.style.display = tsunamiLeftVisible ? 'block' : 'none';
          if (tsunamiLeftVisible && typeof renderTsunamiMini === 'function') {
            renderTsunamiMini({ ...view.tsunami, linesVisible: view.display.tsunamiLines !== false }, tsunamiLeftElement);
          } else if (!tsunamiLeftVisible) tsunamiLeftElement.replaceChildren();
        }
        lastTsunamiLeft = leftMapKey;
      }
      const eewBoxVisible = Boolean(eew?.payload?.render) && (eewHorizontal || eewVertical);
      if (eewBoxVisible && !shownWarningIds.has(eew.event.id)) {
        shownWarningIds.add(eew.event.id);
        if (bandTimer !== null && pageDeadline < pageLimit) {
          pageDeadline = Math.min(pageDeadline + 2000, pageLimit);
          scheduleBandPage();
        }
      }

      bandView = view;
      if (intensity) {
        if (view.display.earthquakeTelop !== false) {
          for (const { event } of view.earthquakes) {
            if (!earthquakeBlocks.has(event.id)) earthquakeBlocks.set(event.id, {});
          }
        }
        if (bandTimer === null) advanceBand();
      }

      const eewBoxOn = Boolean(eew?.payload?.render) && eewHorizontal;
      let eewWindowMode = null;
      let eewWindowLines = null;
      if (!eewBoxOn && view.eewWindow && eewHorizontal) {
        eewWindowMode = 'window';
        eewWindowLines = view.eewWindow.lines;
      }
      const eewWindowKey = eewWindowMode
        ? `${eewWindowMode}:${eewWindowLines.join('\n')}`
        : '';
      if (eewWindowKey !== lastEewWindow) {
        lastEewWindow = eewWindowKey;
        if (forecastWindowElement) {
          forecastWindowElement.replaceChildren();
          forecastWindowElement.className = '';
          if (eewWindowMode) {
            eewWindowLines.forEach((text, index) => {
              const line = document.createElement('div');
              line.className = eewWindowMode === 'window' && index === 0 ? 'eew-forecast-line1' : 'eew-forecast-line2';
              if (index === 1 && view.eewWindow.hypocenterName && view.eewWindow.hypocenterReading
                && text.startsWith(`${view.eewWindow.hypocenterName}で地震`)) {
                appendNameWithRuby(line, view.eewWindow.hypocenterName, view.eewWindow.hypocenterReading);
                line.append(text.slice(view.eewWindow.hypocenterName.length));
              } else line.textContent = text;
              forecastWindowElement.appendChild(line);
            });
            forecastWindowElement.style.display = 'block';
            positionForecastWindow();
          } else {
            forecastWindowElement.style.display = 'none';
          }
        }
      }
      if (alphaDirty) syncAlpha();
      root.ATLAS_RENDER_READY = true;
      root.ATLAS_RENDERED_SEQ = Number.isInteger(snapshot.seq) ? snapshot.seq : null;
      // 描画済みではなく「描き出された」seq。DOM更新だけでは画面は
      // 変わらないため、2回の rAF（= 描画フレームが実際に作られた後）
      // で確定する。capture 側はこの値を待って撮影する。
      root.ATLAS_PAINTED_SEQ = null;
      if (typeof root.requestAnimationFrame === 'function') {
        const paintedSeq = root.ATLAS_RENDERED_SEQ;
        root.requestAnimationFrame(() => {
          root.requestAnimationFrame(() => {
            if (root.ATLAS_RENDERED_SEQ === paintedSeq) root.ATLAS_PAINTED_SEQ = paintedSeq;
          });
        });
      } else {
        root.ATLAS_PAINTED_SEQ = root.ATLAS_RENDERED_SEQ;
      }
      return root.ATLAS_RENDERED_SEQ;
    }

    root.applyAtlasSnapshot = applyAtlasSnapshot;
    root.applyAtlasControls = applyControls;
    // キャプチャ用CSSは初回の描画後に帯の幅と拡大率を変更する。
    if (intensity && forecastWindowElement && typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(positionForecastWindow).observe(intensity);
    }
    if (initialSnapshot) applyAtlasSnapshot(initialSnapshot);
    let renderQueue = Promise.resolve();
    const enqueueSnapshot = (snapshot) => {
      renderQueue = renderQueue.then(async () => {
        try {
          // capture 側が撮影中の間は適用を待つ。撮影と適用が重なると
          // 撮影した絵と seq の紐付けがずれる。500ms で打ち切り。
          if (root.ATLAS_CAPTURE_BUSY) {
            const busyDeadline = Date.now() + 500;
            while (root.ATLAS_CAPTURE_BUSY && Date.now() < busyDeadline) {
              await new Promise((resolve) => setTimeout(resolve, 10));
            }
          }
          const renderedSeq = applyAtlasSnapshot(snapshot);
          root.ATLAS_SNAPSHOT_RECEIVED = true;
          if (typeof root.ATLAS_ON_RENDER === 'function') await root.ATLAS_ON_RENDER(renderedSeq);
        } catch (_) { /* Keep rendering later snapshots even if one snapshot fails. */ }
      });
      return renderQueue;
    };
    async function poll() {
      try {
        const response = await fetch(`atlas-state.json?t=${Date.now()}`, { cache: 'no-store' });
        if (response.ok) await enqueueSnapshot(await response.json());
      } catch (_) { /* Keep the last rendered snapshot while the state file is unavailable. */ }
      setTimeout(poll, 1000);
    }
    if (typeof EventSource !== 'undefined') {
      let eventSource;
      let reconnectTimer;
      const connectEvents = () => {
        eventSource = new EventSource('/atlas-state-events');
        eventSource.onmessage = (event) => {
          try {
            void enqueueSnapshot(JSON.parse(event.data));
          } catch (_) { /* Keep the last rendered snapshot for malformed events. */ }
        };
        eventSource.onerror = () => {
          eventSource.close();
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(connectEvents, 5000);
        };
      };
      connectEvents();
    }
    poll();
  }

  return { composeAtlasView, earthquakeRevision, staleSources, install, syncTsunamiBlinkClock, eewVisibility, eewDisplayMode, eewForecastWindowLines, eewForecastDataLine, pageSeconds, tsunamiHeightData, tsunamiArrivalData, tsunamiForecastValues, longPeriodPages };
});

if (typeof document !== 'undefined') AtlasLive.install(globalThis.ATLAS_INITIAL_STATE);
