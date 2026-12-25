'use strict';

/*
 * 일본어 실시간 번역 (화면 아래 자막 상자에 원문/번역을 보여줌)
 *
 * 1. 화면에 보이는 영역을 1초에 한 번쯤 작게 떠서 Tesseract.js(jpn + jpn_vert)로 가로·세로 글자를 찾는다. ← 폰 안에서
 * 2. 일본어가 들어 있는 문단만 구글 번역(무료 주소)으로 보낸다.           ← 문장만 전송
 * 3. 화면 아래 자막 상자에 읽는 순서대로 원문 → 번역을 나열한다. 줄을 누르면 전체 보기·복사.
 *
 * app.js 의 전역(els, state, settings, cropRect, saveSettings, showToast ...)을 그대로 쓴다.
 */

const TR = {
  TESS_URL: 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js',
  OCR_SIZE: 1280,      // 인식용 이미지 긴 변 (작게 하면 빠르지만 작은 글씨를 놓침)
  INTERVAL: 600,       // 인식이 끝난 뒤 다음 인식까지 쉬는 시간
  KEEP: 3000,          // 다음 결과에서 안 보이면 이 시간 뒤 자막에서 지운다
  MAX_ITEMS: 6,        // 자막 상자에 보여줄 최대 줄 수
  MIN_CONF: 65,        // 이보다 자신 없는 단어는 버린다 (화살표 같은 기호가 가나로 잘못 읽히는 것 방지)
};

const tr = {
  worker: null,
  loading: null,
  running: false,
  timer: null,
  canvas: null,
  cache: new Map(),       // `${lang}|${원문}` → 번역문 (또는 Promise)
  items: [],              // 자막 줄 { key, src, out, x, y, vertical, seen }
  failNotified: false,
  lastFound: 0,
  lastSig: '',
};

const trEls = {
  btn: document.getElementById('btn-translate'),
  panel: document.getElementById('tr-panel'),
  status: document.getElementById('tr-status'),
  set: document.getElementById('set-translate'),
  lang: document.getElementById('set-tr-lang'),
};

if (settings.translate === undefined) settings.translate = false;
if (!settings.trLang) settings.trLang = 'ko';

// ---------------------------------------------------------------- 켜고 끄기

function setTranslate(on) {
  settings.translate = !!on;
  saveSettings();
  syncTranslateUi();
  if (settings.translate) {
    startTranslateLoop();
  } else {
    stopTranslateLoop();
  }
}

function syncTranslateUi() {
  trEls.btn.classList.toggle('on', settings.translate);
  trEls.btn.setAttribute('aria-pressed', String(settings.translate));
  trEls.set.checked = settings.translate;
  trEls.lang.value = settings.trLang;
}

trEls.btn.addEventListener('click', () => setTranslate(!settings.translate));
trEls.set.addEventListener('change', () => setTranslate(trEls.set.checked));
trEls.lang.addEventListener('change', () => {
  settings.trLang = trEls.lang.value;
  saveSettings();
  clearItems();
});

function setTrStatus(text) {
  if (text) {
    trEls.status.textContent = text;
    trEls.status.hidden = false;
  } else {
    trEls.status.hidden = true;
  }
}

// ---------------------------------------------------------------- 글자 인식 엔진

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error('스크립트를 불러오지 못했습니다'));
    document.head.appendChild(s);
  });
}

function ocrWorker() {
  if (tr.worker) return Promise.resolve(tr.worker);
  if (tr.loading) return tr.loading;
  tr.loading = (async () => {
    setTrStatus('번역 준비 중… (처음 한 번 약 7MB 내려받기)');
    if (!window.Tesseract) await loadScript(TR.TESS_URL);
    // jpn = 가로쓰기, jpn_vert = 세로쓰기. 자동 배치 분석(PSM 3)이 줄 방향을 판단한다.
    const worker = await window.Tesseract.createWorker(['jpn', 'jpn_vert'], 1, {
      logger: (m) => {
        if (!settings.translate) return;
        if (m.status && /loading|initializ/i.test(m.status) && typeof m.progress === 'number' && m.progress < 1) {
          setTrStatus(`번역 준비 중… ${Math.round(m.progress * 100)}%`);
        }
      },
    });
    await worker.setParameters({
      preserve_interword_spaces: '1',
      tessedit_pageseg_mode: '3', // 자동 배치 분석: 세로쓰기 줄을 찾으려면 필요
    });
    tr.worker = worker;
    return worker;
  })();
  tr.loading.catch(() => { tr.loading = null; });
  return tr.loading;
}

// ---------------------------------------------------------------- 반복

function translateActive() {
  return settings.translate
    && !state.recorder
    && !document.hidden
    && state.stream
    && els.video.videoWidth
    && els.settings.hidden && els.gallery.hidden && els.viewer.hidden && els.qrSheet.hidden;
}

function startTranslateLoop() {
  if (tr.running) return;
  tr.running = true;
  scheduleTranslate(0);
}

function stopTranslateLoop() {
  tr.running = false;
  clearTimeout(tr.timer);
  clearItems();
  setTrStatus('');
}

function scheduleTranslate(delay) {
  clearTimeout(tr.timer);
  if (!tr.running) return;
  tr.timer = setTimeout(translateTick, delay);
}

async function translateTick() {
  if (!tr.running) return;
  if (!translateActive()) {
    if (state.recorder) clearItems();
    scheduleTranslate(400);
    return;
  }
  let worker;
  try {
    worker = await ocrWorker();
  } catch (_) {
    setTrStatus('');
    showToast('번역 준비에 실패했습니다. 인터넷 연결을 확인한 뒤 다시 켜 주세요.');
    setTranslate(false);
    return;
  }
  if (!tr.running) return;

  try {
    const frame = grabFrame();
    if (frame && frame.sig !== tr.lastSig) {
      // 확대/비율이 바뀌면 이전 상자 위치는 틀리므로 지운다
      tr.lastSig = frame.sig;
      clearItems();
    }
    if (frame) {
      const { data } = await worker.recognize(frame.canvas, {}, { blocks: true, text: false });
      // 인식하는 동안 확대/비율이 바뀌었으면 이 결과는 버린다
      if (tr.running && translateActive() && cropSig() === frame.sig) {
        const found = extractParagraphs(data, frame);
        await showParagraphs(found);
      }
    }
  } catch (err) {
    console.warn('번역 인식 오류', err);
  }
  scheduleTranslate(TR.INTERVAL);
}

function cropSig() {
  const r = cropRect();
  return `${r.sx},${r.sy},${r.cw},${r.ch},${state.facing}`;
}

/** 화면에 보이는 영역 그대로(사진과 같은 영역)를 작게 뜬다 */
function grabFrame() {
  const v = els.video;
  const r = cropRect();
  if (!r.cw || !r.ch) return null;
  const scale = Math.min(1, TR.OCR_SIZE / Math.max(r.cw, r.ch));
  const w = Math.max(1, Math.round(r.cw * scale));
  const h = Math.max(1, Math.round(r.ch * scale));
  if (!tr.canvas) tr.canvas = document.createElement('canvas');
  const c = tr.canvas;
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.filter = 'none';
  ctx.drawImage(v, r.sx, r.sy, r.cw, r.ch, 0, 0, w, h);
  return { canvas: c, w, h, sig: cropSig() };
}

// ---------------------------------------------------------------- 인식 결과 정리

const JA_CHAR = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uff66-\uff9f]/;
const KANA = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/;
// 일본어는 띄어쓰기를 안 하므로, 한쪽이라도 일본어 글자면 사이 공백을 지운다
const CJ = '\u3000-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef';
const CJK_GAP = new RegExp(`([${CJ}])\\s+|\\s+(?=[${CJ}])`, 'g'); // 구형 Safari 를 위해 lookbehind 없이

function cleanLine(line) {
  const words = (line.words || []).filter((w) => w.confidence >= TR.MIN_CONF && w.text.trim());
  const text = words.length ? words.map((w) => w.text.trim()).join(' ') : '';
  return text.replace(CJK_GAP, '$1').trim();
}

/**
 * 일본어 문단만 골라 { text, x, y, w, h, lineH } (화면 비율 0~1 좌표)로 돌려준다.
 * 한자만 있는 짧은 글은 중국어/잡음일 수 있어 2글자 이상일 때만 받는다.
 */
function extractParagraphs(data, frame) {
  const out = [];
  for (const block of data.blocks || []) {
    for (const p of block.paragraphs || []) {
      const lines = (p.lines || []).map(cleanLine).filter(Boolean);
      if (!lines.length) continue;
      const text = lines.join('\n');
      const chars = text.replace(/\s/g, '');
      const ja = [...chars].filter((ch) => JA_CHAR.test(ch)).length;
      if (!ja) continue;
      if (!KANA.test(chars) && ja < 2) continue;
      if (ja / chars.length < 0.4) continue;
      const b = p.bbox;
      const vertical = (p.lines || []).length > 0
        && (p.lines || []).every((l) => (l.bbox.y1 - l.bbox.y0) > (l.bbox.x1 - l.bbox.x0) * 1.5);
      const heights = (p.lines || []).map((l) => l.bbox.y1 - l.bbox.y0).sort((a, c) => a - c);
      const lineH = heights[Math.floor(heights.length / 2)] || (b.y1 - b.y0);
      out.push({
        text,
        x: b.x0 / frame.w,
        y: b.y0 / frame.h,
        w: (b.x1 - b.x0) / frame.w,
        h: (b.y1 - b.y0) / frame.h,
        lineH: lineH / frame.h,
        vertical,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 번역

async function fetchTranslation(text, lang) {
  const q = encodeURIComponent(text);
  // 1) translate.googleapis.com  2) 막히면 다른 무료 주소
  try {
    const res = await fetch(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=ja&tl=${lang}&dt=t&q=${q}`);
    if (res.ok) {
      const json = await res.json();
      const out = (json[0] || []).map((seg) => seg[0] || '').join('');
      if (out) return out;
    }
  } catch (_) { /* 다음 주소로 */ }
  const res = await fetch(`https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=ja&tl=${lang}&q=${q}`);
  if (!res.ok) throw new Error(`번역 실패 ${res.status}`);
  const json = await res.json();
  const first = Array.isArray(json) ? json[0] : null;
  const out = Array.isArray(first) ? first[0] : first;
  if (typeof out !== 'string' || !out) throw new Error('번역 결과 없음');
  return out;
}

function translateText(text) {
  const lang = settings.trLang || 'ko';
  const key = `${lang}|${text}`;
  const hit = tr.cache.get(key);
  if (hit) return Promise.resolve(hit);
  const p = fetchTranslation(text, lang).then((out) => {
    tr.cache.set(key, out);
    if (tr.cache.size > 300) tr.cache.delete(tr.cache.keys().next().value);
    return out;
  }, (err) => {
    tr.cache.delete(key);
    throw err;
  });
  tr.cache.set(key, p);
  return p;
}

// ---------------------------------------------------------------- 자막 상자

/** 일본어 읽는 순서: 위에서 아래로, 같은 높이면 오른쪽(세로쓰기 첫 줄)부터 */
function readingOrder(a, b) {
  const rowA = Math.round(a.y * 8);
  const rowB = Math.round(b.y * 8);
  if (rowA !== rowB) return rowA - rowB;
  if (a.vertical || b.vertical) return (b.x + b.w) - (a.x + a.w);
  return a.x - b.x;
}

async function showParagraphs(found) {
  const now = Date.now();
  if (found.length) {
    tr.lastFound = now;
    setTrStatus('');
  } else if (now - tr.lastFound > 3000) {
    setTrStatus('일본어를 찾는 중…');
  }

  const results = await Promise.all(found.map(async (p) => {
    try {
      return { ...p, translated: await translateText(p.text) };
    } catch (_) {
      return { ...p, translated: null };
    }
  }));
  if (!tr.running || !translateActive()) return;

  if (found.length && results.every((r) => r.translated === null)) {
    if (!tr.failNotified) {
      tr.failNotified = true;
      showToast('번역 서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.');
    }
    setTrStatus('번역 서버 연결 실패');
  } else if (results.some((r) => r.translated)) {
    tr.failNotified = false;
  }

  for (const r of results) {
    if (!r.translated) continue;
    let item = tr.items.find((it) => it.key === r.text);
    if (!item) {
      item = { key: r.text };
      tr.items.push(item);
    }
    Object.assign(item, { src: r.text, out: r.translated, x: r.x, y: r.y, w: r.w, vertical: r.vertical, seen: now });
  }
  // 오래 안 보인 줄은 지운다 (조금 흔들려도 깜빡이지 않게 잠시 유지)
  tr.items = tr.items.filter((it) => now - it.seen < TR.KEEP);
  renderPanel();
}

function renderPanel() {
  const items = [...tr.items].sort(readingOrder).slice(0, TR.MAX_ITEMS);
  const panel = trEls.panel;
  if (!items.length) {
    panel.hidden = true;
    panel.innerHTML = '';
    if (!els.qrChip.hidden) positionQrChip();
    return;
  }
  // 이미 있는 줄은 다시 쓴다 (깜빡임 방지)
  const existing = new Map([...panel.children].map((el) => [el.dataset.key, el]));
  const frag = document.createDocumentFragment();
  for (const it of items) {
    let el = existing.get(it.key);
    if (!el) {
      el = document.createElement('button');
      el.className = 'tr-item';
      el.dataset.key = it.key;
      const src = document.createElement('span');
      src.className = 'tr-src';
      src.lang = 'ja';
      const out = document.createElement('span');
      out.className = 'tr-out';
      el.append(src, out);
      el.addEventListener('click', () => {
        const cur = tr.items.find((x) => x.key === el.dataset.key);
        if (cur) openTranslationSheet(cur.src, cur.out);
      });
    }
    el.classList.toggle('vertical', !!it.vertical);
    el.querySelector('.tr-src').textContent = it.src.replace(/\n/g, ' ');
    const out = el.querySelector('.tr-out');
    out.textContent = it.out.replace(/\n/g, ' ');
    out.lang = settings.trLang;
    frag.appendChild(el);
  }
  panel.innerHTML = '';
  panel.appendChild(frag);
  panel.hidden = false;
  positionTrPanel();
}

/** 자막 상자는 줌 버튼 바로 위 (가로 화면은 CSS) */
function positionTrPanel() {
  const app = els.app.getBoundingClientRect();
  const zb = els.zoombar.getBoundingClientRect();
  if (zb.height) trEls.panel.style.bottom = `${Math.max(16, app.bottom - zb.top + 10)}px`;
  if (!els.qrChip.hidden) positionQrChip();
}

function clearItems() {
  tr.items = [];
  renderPanel();
}

// ---------------------------------------------------------------- 원문/번역 보기

function openTranslationSheet(src, out) {
  els.qrTitle.textContent = '번역';
  els.qrFields.innerHTML = '';
  els.qrActions.innerHTML = '';
  els.qrRaw.hidden = true;
  const add = (k, v, lang) => {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    if (lang) dd.lang = lang;
    els.qrFields.append(dt, dd);
  };
  add('일본어', src, 'ja');
  add(settings.trLang === 'en' ? 'English' : '한국어', out, settings.trLang);
  qrButton('번역 복사', 'primary', (b) => copyText(out, b));
  qrButton('원문 복사', 'secondary', (b) => copyText(src, b));
  openSheet(els.qrSheet);
}

// ---------------------------------------------------------------- 시작

syncTranslateUi();
if (settings.translate) startTranslateLoop();

window.addEventListener('resize', () => { if (!trEls.panel.hidden) positionTrPanel(); });
