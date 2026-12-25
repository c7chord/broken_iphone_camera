'use strict';

/*
 * 일본어 실시간 번역 (구글 렌즈처럼 글자 위에 번역문을 덮어씀)
 *
 * 1. 화면에 보이는 영역을 1초에 한 번쯤 작게 떠서 Tesseract.js(jpn)로 글자를 찾는다. ← 폰 안에서
 * 2. 일본어가 들어 있는 문단만 구글 번역(무료 주소)으로 보낸다.           ← 문장만 전송
 * 3. 문단 자리에 번역문 상자를 얹는다. 상자를 누르면 원문/번역 전체와 복사 버튼.
 *
 * app.js 의 전역(els, state, settings, cropRect, saveSettings, showToast ...)을 그대로 쓴다.
 */

const TR = {
  TESS_URL: 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js',
  OCR_SIZE: 1280,      // 인식용 이미지 긴 변 (작게 하면 빠르지만 작은 글씨를 놓침)
  INTERVAL: 600,       // 인식이 끝난 뒤 다음 인식까지 쉬는 시간
  KEEP: 2500,          // 다음 결과에서 안 보이면 이 시간 뒤 상자를 지운다
  MIN_CONF: 65,        // 이보다 자신 없는 단어는 버린다 (화살표 같은 기호가 가나로 잘못 읽히는 것 방지)
};

const tr = {
  worker: null,
  loading: null,
  running: false,
  timer: null,
  canvas: null,
  cache: new Map(),       // `${lang}|${원문}` → 번역문 (또는 Promise)
  boxes: [],              // 화면에 떠 있는 상자 { el, key, seen }
  failNotified: false,
  lastFound: 0,
  lastSig: '',
};

const trEls = {
  btn: document.getElementById('btn-translate'),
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
  clearBoxes();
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
    setTrStatus('번역 준비 중… (처음 한 번 약 5MB 내려받기)');
    if (!window.Tesseract) await loadScript(TR.TESS_URL);
    const worker = await window.Tesseract.createWorker('jpn', 1, {
      logger: (m) => {
        if (!settings.translate) return;
        if (m.status && /loading|initializ/i.test(m.status) && typeof m.progress === 'number' && m.progress < 1) {
          setTrStatus(`번역 준비 중… ${Math.round(m.progress * 100)}%`);
        }
      },
    });
    await worker.setParameters({
      preserve_interword_spaces: '1',
      tessedit_pageseg_mode: '11', // 흩어진 글자(간판·메뉴)도 찾기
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
  clearBoxes();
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
    if (state.recorder) clearBoxes();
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
      clearBoxes();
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
      const heights = (p.lines || []).map((l) => l.bbox.y1 - l.bbox.y0).sort((a, c) => a - c);
      const lineH = heights[Math.floor(heights.length / 2)] || (b.y1 - b.y0);
      out.push({
        text,
        x: b.x0 / frame.w,
        y: b.y0 / frame.h,
        w: (b.x1 - b.x0) / frame.w,
        h: (b.y1 - b.y0) / frame.h,
        lineH: lineH / frame.h,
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

// ---------------------------------------------------------------- 화면에 얹기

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

  const stage = els.stage.getBoundingClientRect();
  const keep = [];
  for (const r of results) {
    if (!r.translated) continue;
    // 같은 글이 이미 떠 있으면 상자를 다시 쓰고 위치만 옮긴다 (깜빡임 방지)
    let box = tr.boxes.find((b) => b.key === r.text && !keep.includes(b));
    if (!box) {
      const el = document.createElement('button');
      el.className = 'tr-box';
      el.addEventListener('click', () => openTranslationSheet(el.dataset.src, el.dataset.out));
      trEls.layer.appendChild(el);
      box = { el, key: r.text };
      tr.boxes.push(box);
    }
    box.seen = now;
    keep.push(box);
    placeBox(box.el, r, stage);
  }
  // 오래 안 보인 상자 정리
  tr.boxes = tr.boxes.filter((b) => {
    if (keep.includes(b) || now - b.seen < TR.KEEP) return true;
    b.el.remove();
    return false;
  });
}

let measureCtx = null;

function placeBox(el, r, stage) {
  const W = stage.width;
  const H = stage.height;
  const x = r.x * W;
  const y = r.y * H;
  const w = Math.max(r.w * W, 24);
  const h = Math.max(r.h * H, 14);
  const lineH = Math.max(r.lineH * H, 12);

  el.dataset.src = r.text;
  el.dataset.out = r.translated;
  el.textContent = r.translated;

  // 글자 크기: 원래 줄 높이에 맞추되, 상자에 다 들어가도록 줄인다
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d');
  let size = Math.min(Math.max(lineH * 0.78, 11), 40);
  const lines = Math.max(1, Math.round(h / lineH));
  const family = getComputedStyle(el).fontFamily || 'sans-serif';
  for (let i = 0; i < 12; i++) {
    measureCtx.font = `600 ${size}px ${family}`;
    const textW = measureCtx.measureText(r.translated).width;
    const needLines = Math.ceil(textW / Math.max(w - 8, 10));
    if (needLines <= lines || size <= 11) break;
    size *= 0.88;
  }
  size = Math.max(size, 11);

  el.style.left = `${Math.round(x - 3)}px`;
  el.style.top = `${Math.round(y - 2)}px`;
  el.style.width = `${Math.round(Math.min(w + 6, W - x + 3))}px`;
  el.style.minHeight = `${Math.round(h + 4)}px`;
  el.style.fontSize = `${size.toFixed(1)}px`;
}

function clearBoxes() {
  for (const b of tr.boxes) b.el.remove();
  tr.boxes = [];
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

// 화면을 돌리거나 비율을 바꾸면 위치가 틀어지므로 지운다 (다음 인식에서 다시 뜸)
window.addEventListener('resize', clearBoxes);
