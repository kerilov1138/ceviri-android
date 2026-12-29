// CEVIRI - Kamerayla yazi cevirme
//
// - Uygulama ici kamera: yaziya tutuldugunda yaklasik saniyede bir okunur
//   (Tesseract.js, cihazda) ve ceviri goruntunun ustune yazilir (anlik ceviri).
// - Deklansor: o anki kare tam cozunurlukte okunur, cevrilir ve cevirisi
//   uzerine yazilmis fotograf Canli Dokum'e eklenir (indirilebilir).
// - Galeriden secilen fotograf da ayni sekilde islenir.
// Yazinin dili "Karsidakinin dili", ceviri "Benim dilim"e yapilir. Dil paketi
// ilk kullanimda internetten bir kez iner, sonra cihazda saklanir (IndexedDB).
// Canli Dokum'deki fotograflar yalnizca bellekte tutulur: uygulamadan
// cikilinca silinir.

// Konusma dili kodu -> Tesseract dil paketi
const TESS_LANG = {
  tr: 'tur', en: 'eng', de: 'deu', fr: 'fra', es: 'spa', it: 'ita', pt: 'por', ru: 'rus', ar: 'ara', ja: 'jpn',
  ko: 'kor', 'zh-CN': 'chi_sim', 'zh-TW': 'chi_tra', nl: 'nld', pl: 'pol', uk: 'ukr', el: 'ell', sv: 'swe',
  no: 'nor', da: 'dan', fi: 'fin', cs: 'ces', ro: 'ron', hu: 'hun', bg: 'bul', hi: 'hin', id: 'ind', vi: 'vie',
  th: 'tha', az: 'aze', fa: 'fas', he: 'heb',
};

const MAX_SIDE = 1800; // fotograf: hizli ve yeterince net
const LIVE_SIDE = 960; // anlik ceviri karesi: hiz icin daha kucuk
const LIVE_GAP_MS = 350; // iki anlik okuma arasi bekleme
const MIN_CONF = 55; // bundan dusuk guvenli satirlar (gurultu) atlanir
const MAX_CHARS = 4000;
const MAX_LINES = 40;
const MAX_PDF_PAGES = 30; // bir seferde cevrilecek en fazla PDF sayfasi

export function tessLangFor(code) {
  const lower = String(code || '').toLowerCase();
  if (lower.startsWith('zh')) return /tw|hk|mo|hant/.test(lower) ? 'chi_tra' : 'chi_sim';
  let base = lower.split(/[-_]/)[0];
  if (base === 'nb' || base === 'nn') base = 'no';
  if (base === 'iw') base = 'he';
  return TESS_LANG[base] || 'eng';
}

let tesseractLoading = null;
function loadTesseract() {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (!tesseractLoading) {
    tesseractLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = new URL('tesseract/tesseract.min.js', document.baseURI).href;
      s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error('Tesseract')));
      s.onerror = () => {
        tesseractLoading = null;
        reject(new Error('Tesseract'));
      };
      document.head.appendChild(s);
    });
  }
  return tesseractLoading;
}

let worker = null;
let workerLang = null;
let currentLogger = () => {};

async function getWorker(tessLang) {
  if (worker && workerLang === tessLang) return worker;
  const Tesseract = await loadTesseract();
  if (worker) {
    try {
      await worker.terminate();
    } catch {
      // yoksay
    }
    worker = null;
  }
  const opts = {
    workerPath: new URL('tesseract/worker.min.js', document.baseURI).href,
    corePath: new URL('tesseract/core/', document.baseURI).href,
    workerBlobURL: false,
    logger: (m) => currentLogger(m),
  };
  // Testlerde dil paketleri yerel sunucudan verilebilsin
  if (window.CEVIRI_TESS_LANG_PATH) opts.langPath = window.CEVIRI_TESS_LANG_PATH;
  worker = await Tesseract.createWorker(tessLang, 1, opts);
  workerLang = tessLang;
  return worker;
}

// Tek isci: anlik okuma ile fotograf okumasi sirayla calisir
let ocrChain = Promise.resolve();
function queueOcr(fn) {
  const run = ocrChain.then(fn, fn);
  ocrChain = run.catch(() => {});
  return run;
}

// PDF sayfalari icin pdf.js (ilk PDF'de bir kez yuklenir)
let pdfjsLoading = null;
function loadPdfjs() {
  if (!pdfjsLoading) {
    const base = new URL('./pdfjs/', import.meta.url).href;
    pdfjsLoading = import(base + 'pdf.min.js')
      .then((lib) => {
        lib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.js';
        return lib;
      })
      .catch((err) => {
        pdfjsLoading = null;
        throw err;
      });
  }
  return pdfjsLoading;
}

export function isPdfFile(file) {
  return Boolean(file) && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name || ''));
}

/** PDF sayfasini OCR icin beyaz zeminli tuvale cizer (uzun kenar ~maxSide) */
async function renderPdfPage(pdf, pageNo, maxSide) {
  const page = await pdf.getPage(pageNo);
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(4, maxSide / Math.max(base.width, base.height));
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(vp.width));
  canvas.height = Math.max(1, Math.round(vp.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  page.cleanup();
  return canvas;
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, url });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('image'));
    };
    img.src = url;
  });
}

function drawToCanvas(source, srcW, srcH, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(srcW * scale));
  canvas.height = Math.max(1, Math.round(srcH * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/** OCR ciktisini toparlar: bos satirlari ve fazla bosluklari temizler. */
export function cleanOcrText(text) {
  return String(text || '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter((l) => l && /[\p{L}\p{N}]/u.test(l))
    .join('\n')
    .slice(0, MAX_CHARS);
}

/** Tesseract sonucundan konumlu satirlar: [{ text, bbox:{x0,y0,x1,y1}, conf }] */
export function extractLines(data, minConf = MIN_CONF) {
  const out = [];
  for (const block of (data && data.blocks) || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const text = cleanOcrText(line.text).replace(/\n/g, ' ');
        if (!text || (typeof line.confidence === 'number' && line.confidence < minConf)) continue;
        // Tek harfli/isaretli kirintilar ceviriye gonderilmez
        if (text.replace(/[^\p{L}\p{N}]/gu, '').length < 2) continue;
        out.push({ text, bbox: line.bbox, conf: line.confidence });
        if (out.length >= MAX_LINES) return out;
      }
    }
  }
  return out;
}

async function recognize(canvas, from) {
  const w = await getWorker(tessLangFor(from));
  const { data } = await w.recognize(canvas, {}, { text: true, blocks: true });
  return { text: cleanOcrText(data && data.text), lines: extractLines(data) };
}

/** Cevirinin goruntu uzerine yazilmasi: her satirin yerine koyu kutu + ceviri. */
export function drawTranslations(ctx, lines, translations, map) {
  ctx.save();
  ctx.textBaseline = 'middle';
  lines.forEach((line, i) => {
    const tr = (translations[i] || '').trim();
    if (!tr) return;
    const b = line.bbox;
    const x = b.x0 * map.sx + map.ox;
    const y = b.y0 * map.sy + map.oy;
    const w = Math.max(8, (b.x1 - b.x0) * map.sx);
    const h = Math.max(8, (b.y1 - b.y0) * map.sy);
    let size = Math.max(10, Math.min(48, h * 0.82));
    ctx.font = `600 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif`;
    let tw = ctx.measureText(tr).width;
    const maxW = Math.max(w, map.width - x - 4);
    while (tw > maxW && size > 10) {
      size -= 1;
      ctx.font = `600 ${size}px system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", sans-serif`;
      tw = ctx.measureText(tr).width;
    }
    const boxW = Math.min(Math.max(w, tw + 10), Math.max(w, map.width - x));
    const pad = Math.max(2, h * 0.12);
    // Asil yazinin tamamen ortulmesi icin neredeyse opak kutu
    ctx.fillStyle = 'rgba(16, 20, 30, 0.94)';
    ctx.fillRect(x - 2, y - pad, Math.max(boxW, w) + 4, h + pad * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(tr, Math.max(2, x + 3), y + h / 2, boxW - 4);
  });
  ctx.restore();
}

/**
 * Kamera sekmesini baglar.
 * deps: { t, censor, langName, getLangs: () => ({ from, to }), translate, speak, showAlert, saveBlob, onCount }
 */
export function initCamera(deps) {
  const $ = (id) => document.getElementById(id);
  const el = {
    capture: $('cameraCaptureInput'),
    captureLabel: $('cameraCaptureLabel'),
    pick: $('cameraPickInput'),
    open: $('camOpenBtn'),
    live: $('camLive'),
    viewport: $('camViewport'),
    video: $('camVideo'),
    overlay: $('camOverlay'),
    badge: $('camLiveBadge'),
    flip: $('camFlipBtn'),
    close: $('camCloseBtn'),
    liveToggle: $('camLiveToggle'),
    shutter: $('camShutterBtn'),
    liveText: $('camLiveText'),
    previewWrap: $('cameraPreviewWrap'),
    preview: $('cameraPreview'),
    status: $('cameraStatus'),
    bar: $('cameraProgressBar'),
    statusText: $('cameraStatusText'),
    batchStop: $('cameraBatchStop'),
    result: $('cameraResult'),
    source: $('cameraSourceText'),
    translated: $('cameraTranslatedText'),
    retranslate: $('cameraRetranslateBtn'),
    speak: $('cameraSpeakBtn'),
    copy: $('cameraCopyBtn'),
    direction: $('cameraDirection'),
    log: $('cameraLog'),
    logEmpty: $('cameraLogEmpty'),
    stream: $('chatStream'),
  };
  if (!el.capture) return { updateDirection() {}, setActive() {}, count: () => 0 };

  const hasCamera = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  // Tarayici kamerayi acamiyorsa eski yol: telefonun kamera uygulamasi
  if (!hasCamera) {
    el.open.classList.add('hidden');
    el.captureLabel.classList.remove('hidden');
  }

  let busy = false;
  let batch = null; // { i, n, label, stop } toplu islemde (galeri / PDF)
  let lastPreviewUrl = null;
  let lastTranslation = { text: '', lang: '' };
  const trCache = new Map(); // "from|to|metin" -> ceviri
  const entries = []; // Canli Dokum (yalnizca bellekte)

  // ---------------------------------------------------------------- durum
  function setStatus(text, progress) {
    el.status.classList.remove('hidden');
    el.statusText.textContent = batch ? `${batch.i}/${batch.n} · ${batch.label} — ${text}` : text;
    el.bar.style.width = `${Math.round(Math.max(0, Math.min(1, progress || 0)) * 100)}%`;
  }
  function hideStatus() {
    if (batch) return; // toplu islem surerken durum satiri acik kalir
    el.status.classList.add('hidden');
  }

  function updateDirection() {
    const { from, to } = deps.getLangs();
    el.direction.textContent = `${deps.langName(from)} → ${deps.langName(to)}`;
    trCache.clear();
    renderLiveToggle();
  }

  // ---------------------------------------------------------------- ceviri
  async function translateOne(text, from, to) {
    const key = `${from}|${to}|${text}`;
    if (trCache.has(key)) return trCache.get(key);
    const res = deps.censor((await deps.translate(text, from, to)) || '', to).trim();
    if (trCache.size > 400) trCache.delete(trCache.keys().next().value);
    trCache.set(key, res);
    return res;
  }

  /** Satirlari cevirir (tek istekte, satir satir eslesir; olmazsa tek tek). */
  async function translateLines(lines, from, to) {
    const texts = lines.map((l) => deps.censor(l.text, from));
    const missing = [...new Set(texts.filter((x) => !trCache.has(`${from}|${to}|${x}`)))];
    if (missing.length === 1) {
      await translateOne(missing[0], from, to);
    } else if (missing.length > 1) {
      let parts = [];
      try {
        const joined = deps.censor((await deps.translate(missing.join('\n'), from, to)) || '', to);
        parts = joined.split('\n').map((x) => x.trim());
      } catch (err) {
        parts = [];
        if (!missing.length) throw err;
      }
      if (parts.length === missing.length) {
        missing.forEach((m, i) => trCache.set(`${from}|${to}|${m}`, parts[i]));
      } else {
        for (const m of missing.slice(0, 15)) await translateOne(m, from, to);
      }
    }
    return texts.map((x) => trCache.get(`${from}|${to}|${x}`) || '');
  }

  // ---------------------------------------------------------------- kamera
  let stream = null;
  let facing = 'environment';
  let liveOn = true;
  let liveTimer = null;
  let liveRunning = false;
  let active = false; // kamera sekmesi acik mi

  function renderLiveToggle() {
    el.liveToggle.textContent = liveOn ? deps.t('cam.liveOn') : deps.t('cam.liveOff');
    el.liveToggle.setAttribute('aria-pressed', String(liveOn));
    el.liveToggle.classList.toggle('on', liveOn);
  }

  function clearOverlay() {
    const c = el.overlay;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);
  }

  // Ekrandaki video (object-fit: cover) ile kare koordinatlari arasindaki eslesme
  function overlayMap(frameW, frameH, frameScale) {
    const c = el.overlay;
    const dpr = window.devicePixelRatio || 1;
    const cw = el.viewport.clientWidth;
    const ch = el.viewport.clientHeight;
    if (c.width !== Math.round(cw * dpr) || c.height !== Math.round(ch * dpr)) {
      c.width = Math.round(cw * dpr);
      c.height = Math.round(ch * dpr);
    }
    const vw = el.video.videoWidth || frameW / frameScale;
    const vh = el.video.videoHeight || frameH / frameScale;
    const scale = Math.min(cw / vw, ch / vh); // object-fit: contain
    const ox = (cw - vw * scale) / 2;
    const oy = (ch - vh * scale) / 2;
    const k = (scale / frameScale) * dpr;
    return { sx: k, sy: k, ox: ox * dpr, oy: oy * dpr, width: c.width };
  }

  async function openCamera() {
    if (!hasCamera) return;
    stopCamera();
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      });
    } catch (err) {
      stream = null;
      deps.showAlert(deps.t('cam.noCamera'));
      return;
    }
    el.video.srcObject = stream;
    // Onizleme kutusu kameranin en-boy oranini alir: tum kare gorunur
    el.video.onloadedmetadata = () => {
      if (el.video.videoWidth) el.viewport.style.aspectRatio = `${el.video.videoWidth} / ${el.video.videoHeight}`;
    };
    try {
      await el.video.play();
    } catch {
      // otomatik oynatma engeli: kullanici zaten dokundu, yine de devam
    }
    el.live.classList.remove('hidden');
    el.open.classList.add('hidden');
    el.liveText.textContent = '';
    el.badge.textContent = liveOn ? deps.t('cam.searching') : '';
    renderLiveToggle();
    // Birden fazla kamera yoksa degistir dugmesi gizlenir
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      el.flip.classList.toggle('hidden', devices.filter((d) => d.kind === 'videoinput').length < 2);
    } catch {
      el.flip.classList.add('hidden');
    }
    scheduleLive(200);
  }

  function stopCamera() {
    clearTimeout(liveTimer);
    liveTimer = null;
    if (stream) {
      stream.getTracks().forEach((tr) => tr.stop());
      stream = null;
    }
    el.video.srcObject = null;
    el.live.classList.add('hidden');
    if (hasCamera) el.open.classList.remove('hidden');
    clearOverlay();
  }

  function scheduleLive(ms) {
    clearTimeout(liveTimer);
    liveTimer = setTimeout(liveTick, ms);
  }

  async function liveTick() {
    if (!stream || !active) return;
    if (!liveOn || document.hidden || liveRunning || busy || !el.video.videoWidth) {
      scheduleLive(500);
      return;
    }
    liveRunning = true;
    const { from, to } = deps.getLangs();
    try {
      const vw = el.video.videoWidth;
      const vh = el.video.videoHeight;
      const frame = drawToCanvas(el.video, vw, vh, LIVE_SIDE);
      const frameScale = frame.width / vw;
      const { lines } = await queueOcr(() => recognize(frame, from));
      if (!stream || !liveOn) return;
      if (!lines.length) {
        clearOverlay();
        el.badge.textContent = deps.t('cam.searching');
        el.liveText.textContent = '';
        return;
      }
      const translations = await translateLines(lines, from, to);
      if (!stream || !liveOn) return;
      const map = overlayMap(frame.width, frame.height, frameScale);
      clearOverlay();
      drawTranslations(el.overlay.getContext('2d'), lines, translations, map);
      el.badge.textContent = deps.t('cam.liveBadge');
      el.liveText.textContent = translations.filter(Boolean).join('\n');
    } catch (err) {
      // Dil paketi ilk kez iniyor olabilir ya da internet yok: sessizce tekrar dene
      el.badge.textContent = deps.t('cam.searching');
      if (err && err.userMessage) el.liveText.textContent = err.userMessage;
    } finally {
      liveRunning = false;
      scheduleLive(LIVE_GAP_MS);
    }
  }

  async function shutter() {
    if (!stream || !el.video.videoWidth || busy) return;
    el.viewport.classList.remove('flash');
    void el.viewport.offsetWidth; // animasyonu yeniden baslat
    el.viewport.classList.add('flash');
    if (navigator.vibrate) navigator.vibrate(30);
    const vw = el.video.videoWidth;
    const vh = el.video.videoHeight;
    const canvas = drawToCanvas(el.video, vw, vh, MAX_SIDE);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.92));
    const url = blob ? URL.createObjectURL(blob) : '';
    await processStill(canvas, url);
  }

  // ---------------------------------------------------------------- fotograf
  async function translateSource() {
    const { from, to } = deps.getLangs();
    const src = deps.censor(el.source.value.trim(), from);
    el.source.value = src;
    if (!src) return;
    el.translated.textContent = '…';
    try {
      const text = await translateOne(src, from, to);
      el.translated.textContent = text;
      lastTranslation = { text, lang: to };
    } catch (err) {
      el.translated.textContent = '';
      deps.showAlert((err && err.userMessage) || deps.t('err.translate', { err: err.message }));
    }
  }

  /** Fotografi okur, cevirir; cevirisi yazilmis halini Canli Dokum'e ekler. */
  async function processStill(canvas, previewUrl, label) {
    if (busy) return 'busy';
    busy = true;
    let outcome = 'error';
    el.result.classList.add('hidden');
    const { from, to } = deps.getLangs();
    const langLabel = deps.langName(from);
    try {
      if (previewUrl) {
        if (lastPreviewUrl) URL.revokeObjectURL(lastPreviewUrl);
        lastPreviewUrl = previewUrl;
        el.preview.src = previewUrl;
        el.previewWrap.classList.remove('hidden');
      }
      setStatus(deps.t('cam.preparing', { p: 0 }), 0);
      currentLogger = (m) => {
        const p = typeof m.progress === 'number' ? m.progress : 0;
        const pct = Math.round(p * 100);
        if (m.status === 'loading language traineddata') setStatus(deps.t('cam.downloading', { lang: langLabel, p: pct }), p);
        else if (m.status === 'recognizing text') setStatus(deps.t('cam.reading', { p: pct }), p);
        else setStatus(deps.t('cam.preparing', { p: pct }), p);
      };
      const { text, lines } = await queueOcr(() => recognize(canvas, from));
      currentLogger = () => {};
      if (!text) {
        hideStatus();
        if (!batch) deps.showAlert(deps.t('cam.noText'));
        outcome = 'empty';
        return outcome;
      }
      setStatus(deps.t('status.translating'), 1);
      // Satir satir ceviri (fotografin uzerine yazmak icin) + tum metin
      let translations = [];
      try {
        translations = lines.length ? await translateLines(lines, from, to) : [];
      } catch (err) {
        hideStatus();
        if (batch) batch.lastError = (err && err.userMessage) || deps.t('err.translate', { err: err.message });
        else deps.showAlert((err && err.userMessage) || deps.t('err.translate', { err: err.message }));
        return outcome;
      }
      const fullTranslation = translations.length
        ? translations.filter(Boolean).join('\n')
        : await translateOne(text, from, to);
      hideStatus();
      el.source.value = text;
      el.translated.textContent = fullTranslation;
      lastTranslation = { text: fullTranslation, lang: to };
      el.result.classList.remove('hidden');

      // Cevirisi uzerine yazilmis fotograf
      const out = document.createElement('canvas');
      out.width = canvas.width;
      out.height = canvas.height;
      const ctx = out.getContext('2d');
      ctx.drawImage(canvas, 0, 0);
      drawTranslations(ctx, lines, translations, { sx: 1, sy: 1, ox: 0, oy: 0, width: out.width });
      const blob = await new Promise((r) => out.toBlob(r, 'image/jpeg', 0.9));
      addEntry({ blob, from, to, source: text, translated: fullTranslation, label: label || '' });
      outcome = 'ok';
      return outcome;
    } catch (err) {
      hideStatus();
      // Yarim kalan isci (or. dil paketi inemedi) bir dahakine bastan kurulsun
      worker = null;
      workerLang = null;
      const msg = deps.t('cam.error', { err: (err && err.message) || String(err) });
      if (batch) batch.lastError = msg;
      else deps.showAlert(msg);
      return outcome;
    } finally {
      currentLogger = () => {};
      busy = false;
    }
  }

  /**
   * Galeriden secilen birden fazla fotograf ve/veya PDF: her fotograf ve her PDF
   * sayfasi sirayla okunur, cevrilir ve Canli Dokum'e eklenir.
   */
  async function handleFiles(fileList) {
    const files = [...(fileList || [])].filter(Boolean);
    if (!files.length || busy || batch) return;
    if (files.length === 1 && !isPdfFile(files[0])) return handleFile(files[0]);
    const tasks = []; // { label, make: () => Promise<{canvas, url}> }
    const notes = [];
    batch = { i: 0, n: 0, label: '', stop: false, lastError: '' };
    el.batchStop.classList.remove('hidden');
    setStatus(deps.t('cam.preparing', { p: 0 }), 0);
    try {
      for (const file of files) {
        if (isPdfFile(file)) {
          let pdf;
          try {
            const lib = await loadPdfjs();
            pdf = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
          } catch (err) {
            notes.push(deps.t('cam.pdfError', { name: file.name || 'PDF', err: (err && err.message) || String(err) }));
            continue;
          }
          const pages = Math.min(pdf.numPages, MAX_PDF_PAGES);
          if (pdf.numPages > MAX_PDF_PAGES) notes.push(deps.t('cam.pdfTooLong', { name: file.name || 'PDF', n: MAX_PDF_PAGES }));
          for (let p = 1; p <= pages; p++) {
            tasks.push({
              label: deps.t('cam.batchPage', { name: file.name || 'PDF', p }),
              make: async () => {
                const canvas = await renderPdfPage(pdf, p, MAX_SIDE);
                const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
                return { canvas, url: blob ? URL.createObjectURL(blob) : null };
              },
              done: p === pages ? () => pdf.destroy() : null,
            });
          }
        } else {
          tasks.push({
            label: file.name || deps.t('cam.photoAlt'),
            make: async () => {
              const { img, url } = await loadImage(file);
              return { canvas: drawToCanvas(img, img.naturalWidth, img.naturalHeight, MAX_SIDE), url };
            },
          });
        }
      }
      batch.n = tasks.length;
      let ok = 0;
      let empty = 0;
      let failed = 0;
      for (let k = 0; k < tasks.length && !batch.stop; k++) {
        const task = tasks[k];
        batch.i = k + 1;
        batch.label = task.label;
        setStatus(deps.t('cam.preparing', { p: 0 }), 0);
        let res = 'error';
        try {
          const { canvas, url } = await task.make();
          res = await processStill(canvas, url, task.label);
        } catch (err) {
          batch.lastError = deps.t('cam.error', { err: (err && err.message) || String(err) });
        }
        if (task.done) task.done();
        if (res === 'ok') ok++;
        else if (res === 'empty') empty++;
        else failed++;
      }
      const parts = [];
      if (batch.n) parts.push(deps.t('cam.batchDone', { ok, n: batch.n }));
      if (batch.stop && ok + empty + failed < batch.n) parts.push(deps.t('cam.batchStopped'));
      if (empty) parts.push(deps.t('cam.batchEmpty', { n: empty }));
      if (failed && batch.lastError) parts.push(batch.lastError);
      parts.push(...notes);
      batch = null;
      el.batchStop.classList.add('hidden');
      hideStatus();
      if (parts.length) deps.showAlert(parts.join(' '));
    } finally {
      if (batch) {
        batch = null;
        el.batchStop.classList.add('hidden');
        hideStatus();
      }
    }
  }

  async function handleFile(file) {
    if (!file || busy) return;
    try {
      const { img, url } = await loadImage(file);
      const canvas = drawToCanvas(img, img.naturalWidth, img.naturalHeight, MAX_SIDE);
      await processStill(canvas, url);
    } catch (err) {
      deps.showAlert(deps.t('cam.error', { err: (err && err.message) || String(err) }));
    }
  }

  // ---------------------------------------------------------------- Canli Dokum
  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function fileName(e) {
    const d = e.time;
    return `CEVIRI-kamera_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.jpg`;
  }

  function addEntry(data) {
    const e = {
      id: Date.now() + Math.random(),
      time: new Date(),
      url: data.blob ? URL.createObjectURL(data.blob) : '',
      ...data,
    };
    entries.unshift(e);
    renderEntry(e);
    updateCount();
  }

  function renderEntry(e) {
    const card = document.createElement('article');
    card.className = 'cam-entry';
    const img = document.createElement('img');
    img.className = 'cam-entry-img';
    img.src = e.url;
    img.alt = deps.t('cam.photoAlt');
    img.addEventListener('click', () => card.classList.toggle('expanded'));
    const body = document.createElement('div');
    body.className = 'cam-entry-body';
    const meta = document.createElement('div');
    meta.className = 'cam-entry-meta';
    meta.textContent = `${pad(e.time.getHours())}:${pad(e.time.getMinutes())} · ${deps.langName(e.from)} → ${deps.langName(e.to)}${e.label ? ` · ${e.label}` : ''}`;
    const tr = document.createElement('div');
    tr.className = 'cam-entry-tr';
    tr.dir = 'auto';
    tr.textContent = e.translated;
    const orig = document.createElement('details');
    orig.className = 'cam-entry-orig';
    const sum = document.createElement('summary');
    sum.textContent = deps.t('cam.showOriginal');
    const op = document.createElement('div');
    op.dir = 'auto';
    op.textContent = e.source;
    orig.append(sum, op);
    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    const dl = document.createElement('button');
    dl.type = 'button';
    dl.className = 'mini-btn cam-entry-dl';
    dl.textContent = deps.t('cam.download');
    dl.addEventListener('click', async () => {
      try {
        await deps.saveBlob(e.blob, fileName(e), 'image/jpeg');
      } catch (err) {
        deps.showAlert(deps.t('file.saveFailed', { err: (err && err.message) || String(err) }));
      }
    });
    const sp = document.createElement('button');
    sp.type = 'button';
    sp.className = 'mini-btn';
    sp.textContent = deps.t('msg.replay');
    sp.addEventListener('click', () => deps.speak(e.translated, e.to));
    const cp = document.createElement('button');
    cp.type = 'button';
    cp.className = 'mini-btn';
    cp.textContent = deps.t('msg.copy');
    cp.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(e.translated);
        cp.textContent = deps.t('msg.copied');
        setTimeout(() => (cp.textContent = deps.t('msg.copy')), 1400);
      } catch {
        // yoksay
      }
    });
    actions.append(dl, sp, cp);
    body.append(meta, tr, orig, actions);
    card.append(img, body);
    el.logEmpty.after(card);
    el.logEmpty.classList.add('hidden');
  }

  function updateCount() {
    if (active && deps.onCount) deps.onCount(entries.length);
  }

  /** Kamera sekmesine girildi/cikildi: Canli Dokum'u degistir, kamerayi kapat. */
  function setActive(on) {
    active = Boolean(on);
    el.log.classList.toggle('hidden', !active);
    el.stream.classList.toggle('camera-mode', active);
    if (!active) stopCamera();
    else updateCount();
  }

  // ---------------------------------------------------------------- olaylar
  const onChange = (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = ''; // ayni fotograf yeniden secilebilsin
    handleFile(file);
  };
  el.capture.addEventListener('change', onChange);
  // Galeri: birden fazla fotograf ve PDF secilebilir
  el.pick.addEventListener('change', (e) => {
    const files = e.target.files ? [...e.target.files] : [];
    e.target.value = '';
    handleFiles(files);
  });
  el.batchStop.addEventListener('click', () => {
    if (batch) batch.stop = true;
    el.batchStop.disabled = true;
    setTimeout(() => (el.batchStop.disabled = false), 1500);
  });
  el.open.addEventListener('click', openCamera);
  el.close.addEventListener('click', stopCamera);
  el.flip.addEventListener('click', () => {
    facing = facing === 'environment' ? 'user' : 'environment';
    openCamera();
  });
  el.shutter.addEventListener('click', shutter);
  el.liveToggle.addEventListener('click', () => {
    liveOn = !liveOn;
    renderLiveToggle();
    if (!liveOn) {
      clearOverlay();
      el.badge.textContent = '';
      el.liveText.textContent = '';
    } else {
      el.badge.textContent = deps.t('cam.searching');
      scheduleLive(100);
    }
  });
  // Uygulama arka plana gidince kamera kapanir (pil ve gizlilik)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && stream) stopCamera();
  });

  el.retranslate.addEventListener('click', translateSource);
  el.speak.addEventListener('click', () => {
    if (lastTranslation.text) deps.speak(lastTranslation.text, lastTranslation.lang);
  });
  el.copy.addEventListener('click', async () => {
    if (!lastTranslation.text) return;
    try {
      await navigator.clipboard.writeText(lastTranslation.text);
      el.copy.textContent = deps.t('msg.copied');
      setTimeout(() => (el.copy.textContent = deps.t('msg.copy')), 1400);
    } catch {
      // yoksay
    }
  });

  updateDirection();
  return {
    updateDirection,
    handleFile,
    setActive,
    stop: stopCamera,
    count: () => entries.length,
    refreshTexts: renderLiveToggle,
  };
}
