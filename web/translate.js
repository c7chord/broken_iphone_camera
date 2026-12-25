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
  MAX_ITEMS: 30,       // 자막 상자에 쌓아 둘 최대 줄 수 (넘으면 오래된 것부터)
  DISMISS_HOLD: 4000,  // X 로 지운 문구는 화면에서 사라진 뒤 이 시간이 지나야 다시 뜬다
  MIN_CONF: 65,        // 이보다 자신 없는 단어는 버린다 (화살표 같은 기호가 가나로 잘못 읽히는 것 방지)
};

const tr = {
  worker: null,
  loading: null,
  running: false,
  timer: null,
  canvas: null,
  cache: new Map(),       // `${lang}|${원문}` → 번역문 (또는 Promise)
  items: [],              // 자막 줄 { id, src, out, norm, vertical, seen } (최신이 앞)
  dismissed: [],          // X 로 지운 문구 { norm, seen }
  failNotified: false,
  lastFound: 0,
  lastSig: '',
  pass: 'v',
  seen: { h: [], v: [] },  // 가로/세로 인식의 마지막 결과 (테두리용)
};

const trEls = {
  btn: document.getElementById('btn-translate'),
  panel: document.getElementById('tr-panel'),
  layer: document.getElementById('tr-layer'),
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
  retranslateItems();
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
      tessedit_pageseg_mode: '11',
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
  tr.seen = { h: [], v: [] };
  drawOutlines([]);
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
    drawOutlines([]);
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
    if (frame) {
      if (frame.sig !== tr.lastSig) {
        // 확대/비율이 바뀌면 지난 테두리 위치는 틀린다
        tr.lastSig = frame.sig;
        tr.seen = { h: [], v: [] };
      }
      // 가로 인식(PSM 11: 흩어진 글자)과 세로 인식(PSM 3: 자동 배치 분석)을 번갈아 돌린다.
      // 한 번에 같이 돌리면 가로 글자가 세로로 잘못 읽히거나 쪼개진다.
      const pass = tr.pass = tr.pass === 'h' ? 'v' : 'h';
      await worker.setParameters({ tessedit_pageseg_mode: pass === 'h' ? '11' : '3' });
      const { data } = await worker.recognize(frame.canvas, {}, { blocks: true, text: false });
      // 인식하는 동안 확대/비율이 바뀌었으면 이 결과는 버린다
      if (tr.running && translateActive() && cropSig() === frame.sig) {
        // 가로 인식에서는 가로 글줄만, 세로 인식에서는 세로로 긴 글줄만 받는다
        const found = extractParagraphs(data, frame).filter((p) => (pass === 'v') === p.vertical);
        tr.seen[pass] = pass === 'v'
          ? found.filter((v) => !tr.seen.h.some((h) => overlap(v, h) > 0.3))
          : found;
        const all = [...tr.seen.h, ...tr.seen.v];
        drawOutlines(all);
        await showParagraphs(tr.seen[pass], all.length);
      }
    }
  } catch (err) {
    console.warn('번역 인식 오류', err);
  }
  scheduleTranslate(TR.INTERVAL);
}

/** 두 영역이 겹치는 정도 (작은 쪽 넓이 대비) */
function overlap(a, b) {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const small = Math.min(a.w * a.h, b.w * b.h) || 1;
  return (x * y) / small;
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

// 영어(로마자) 단어는 인식 대상에서 뺀다. 숫자는 일본어 문장 안에서 의미가 있으므로 남긴다.
const LATIN = /[A-Za-z\uff21-\uff3a\uff41-\uff5a]/;

function isEnglishWord(text) {
  return LATIN.test(text) && !JA_CHAR.test(text);
}

function keptWords(line) {
  return (line.words || []).filter((w) => w.confidence >= TR.MIN_CONF && w.text.trim() && !isEnglishWord(w.text));
}

function cleanLine(line) {
  const words = keptWords(line);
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
      // 테두리는 남긴 단어(일본어)만 감싸도록: 영어 부분은 빼고 범위를 다시 잡는다
      const kept = (p.lines || []).flatMap(keptWords);
      const b = kept.length ? kept.reduce((acc, w) => ({
        x0: Math.min(acc.x0, w.bbox.x0),
        y0: Math.min(acc.y0, w.bbox.y0),
        x1: Math.max(acc.x1, w.bbox.x1),
        y1: Math.max(acc.y1, w.bbox.y1),
      }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }) : p.bbox;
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

// ---------------------------------------------------------------- 인식 테두리
//
// 지금 화면에서 인식된 일본어 문단에 테두리만 그린다 (번역문은 자막 상자에).
// 다음 인식에서 안 보이면 사라진다.

function drawOutlines(found) {
  const layer = trEls.layer;
  const W = els.stage.clientWidth;
  const H = els.stage.clientHeight;
  const old = [...layer.children];
  found.forEach((p, i) => {
    let el = old[i];
    if (!el) {
      el = document.createElement('div');
      el.className = 'tr-outline';
      layer.appendChild(el);
    }
    const pad = 4;
    const x = p.x * W - pad;
    const y = p.y * H - pad;
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    el.style.width = `${Math.round(p.w * W + pad * 2)}px`;
    el.style.height = `${Math.round(p.h * H + pad * 2)}px`;
  });
  for (let i = found.length; i < old.length; i++) old[i].remove();
}

// ---------------------------------------------------------------- 자막 상자
//
// 한 번 인식한 문구는 X 를 누르기 전까지 남는다 (최신이 위).
// 같은 문구가 조금 다르게 읽혀도(앞부분이 잘림, 한두 글자 오인식) 한 줄로 합친다.

/** 비교용: 공백·문장부호를 빼고 전각 영숫자를 반각으로 */
function normJa(text) {
  return String(text)
    .normalize('NFKC')
    .replace(/[\s\u3000、。，．,.・:：;；!！?？「」『』（）()［］\[\]【】〈〉《》"'“”‘’…~〜ー－\-_/／|｜→←↑↓]/g, '')
    .toLowerCase();
}

function bigrams(s) {
  const out = new Map();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) || 0) + 1);
  }
  return out;
}

/** 두 문구가 같은 글인지: 한쪽이 다른 쪽을 품거나, 글자 쌍이 70% 이상 겹치면 같다고 본다 */
function sameText(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (short.length >= 2 && long.includes(short)) return true;
  if (short.length < 3) return false;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let common = 0;
  for (const [g, n] of ga) common += Math.min(n, gb.get(g) || 0);
  const total = Math.max(1, a.length - 1 + b.length - 1);
  return (2 * common) / total >= 0.7;
}

let trSeq = 0;

async function showParagraphs(found, visibleCount = found.length) {
  const now = Date.now();
  if (visibleCount) {
    tr.lastFound = now;
    setTrStatus('');
  } else if (now - tr.lastFound > 3000 && !tr.items.length) {
    setTrStatus('일본어를 찾는 중…');
  }

  // 사용자가 지운 문구: 계속 화면에 보이는 동안은 다시 띄우지 않는다
  const fresh = [];
  for (const p of found) {
    const n = normJa(p.text);
    if (!n) continue;
    const gone = tr.dismissed.find((d) => sameText(d.norm, n));
    if (gone) {
      gone.seen = now;
      continue;
    }
    // 한 프레임 안에서도 겹치는 문단은 긴 것만
    const dup = fresh.find((f) => sameText(f.norm, n));
    if (dup) {
      if (n.length > dup.norm.length) Object.assign(dup, p, { norm: n });
      continue;
    }
    fresh.push({ ...p, norm: n });
  }
  tr.dismissed = tr.dismissed.filter((d) => now - d.seen < TR.DISMISS_HOLD);

  const results = await Promise.all(fresh.map(async (p) => {
    try {
      return { ...p, translated: await translateText(p.text) };
    } catch (_) {
      return { ...p, translated: null };
    }
  }));
  if (!tr.running || !translateActive()) return;

  if (fresh.length && results.every((r) => r.translated === null)) {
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
    // 같은 글로 보이는 줄을 모두 찾아 하나로 합친다
    const same = tr.items.filter((it) => sameText(it.norm, r.norm));
    if (same.length) {
      const keep = same[0];
      // 더 길게(덜 잘리게) 읽혔으면 그쪽으로 바꾼다
      const longest = same.reduce((a, b) => (b.norm.length > a.norm.length ? b : a), keep);
      if (r.norm.length > longest.norm.length) {
        Object.assign(keep, { src: r.text, out: r.translated, norm: r.norm, vertical: r.vertical });
      } else if (longest !== keep) {
        Object.assign(keep, { src: longest.src, out: longest.out, norm: longest.norm, vertical: longest.vertical });
      }
      keep.seen = now;
      tr.items = tr.items.filter((it) => it === keep || !same.includes(it));
    } else {
      tr.items.unshift({
        id: ++trSeq, src: r.text, out: r.translated, norm: r.norm, vertical: r.vertical, seen: now,
      });
    }
  }
  if (tr.items.length > TR.MAX_ITEMS) tr.items.length = TR.MAX_ITEMS;
  renderPanel();
}

function dismissItem(id) {
  const it = tr.items.find((x) => x.id === id);
  if (!it) return;
  tr.dismissed.push({ norm: it.norm, seen: Date.now() });
  tr.items = tr.items.filter((x) => x !== it);
  renderPanel();
}

function renderPanel() {
  const panel = trEls.panel;
  const items = tr.items;
  if (!items.length) {
    panel.hidden = true;
    panel.innerHTML = '';
    if (!els.qrChip.hidden) positionQrChip();
    return;
  }
  const list = panel.querySelector('.tr-list') || (() => {
    panel.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'tr-head';
    const count = document.createElement('span');
    count.className = 'tr-count';
    const all = document.createElement('button');
    all.className = 'tr-clear';
    all.textContent = '모두 지우기';
    all.addEventListener('click', () => {
      const now = Date.now();
      for (const it of tr.items) tr.dismissed.push({ norm: it.norm, seen: now });
      clearItems();
    });
    head.append(count, all);
    const l = document.createElement('div');
    l.className = 'tr-list';
    panel.append(head, l);
    return l;
  })();
  panel.querySelector('.tr-count').textContent = `번역 ${items.length}개`;

  // 이미 있는 줄은 다시 쓴다 (깜빡임·스크롤 튐 방지)
  const existing = new Map([...list.children].map((el) => [el.dataset.id, el]));
  const frag = document.createDocumentFragment();
  for (const it of items) {
    let el = existing.get(String(it.id));
    if (!el) {
      el = document.createElement('div');
      el.className = 'tr-item';
      el.dataset.id = String(it.id);
      const body = document.createElement('button');
      body.className = 'tr-body';
      const src = document.createElement('span');
      src.className = 'tr-src';
      src.lang = 'ja';
      const out = document.createElement('span');
      out.className = 'tr-out';
      body.append(src, out);
      body.addEventListener('click', () => {
        const cur = tr.items.find((x) => x.id === it.id);
        if (cur) openTranslationSheet(cur.src, cur.out);
      });
      const x = document.createElement('button');
      x.className = 'tr-x';
      x.setAttribute('aria-label', '이 번역 지우기');
      x.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>';
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissItem(it.id);
      });
      el.append(body, x);
    }
    el.classList.toggle('vertical', !!it.vertical);
    el.querySelector('.tr-src').textContent = it.src.replace(/\n/g, ' ');
    const out = el.querySelector('.tr-out');
    out.textContent = it.out.replace(/\n/g, ' ');
    out.lang = settings.trLang;
    frag.appendChild(el);
  }
  list.innerHTML = '';
  list.appendChild(frag);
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

/** 번역 언어를 바꾸면 남아 있는 줄을 새 언어로 다시 번역 */
function retranslateItems() {
  for (const it of tr.items) {
    translateText(it.src).then((out) => {
      it.out = out;
      renderPanel();
    }, () => {});
  }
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
