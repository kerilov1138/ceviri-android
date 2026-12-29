// Ayarlar'daki ek ozelliklerin arayuzden bagimsiz yardimcilari:
// surum karsilastirma (guncelleme kontrolu), kayitli konusmalar deposu,
// ses adlari ve tema secimi. Node testleri bu dosyayi dogrudan yukler.

/** "v1.0.31" / "1.0.31" -> [1,0,31]; anlasilmazsa null */
export function parseVersion(v) {
  const m = String(v || '').trim().match(/^v?(\d+(?:\.\d+)*)$/);
  return m ? m[1].split('.').map((n) => parseInt(n, 10)) : null;
}

/** a > b ise 1, a < b ise -1, esitse 0 (anlasilmayan surum en kucuk sayilir) */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/** https://kullanici.github.io/depo -> { owner, repo }; GitHub Pages degilse null */
export function repoFromPagesUrl(url) {
  const m = String(url || '').match(/^https?:\/\/([a-z0-9-]+)\.github\.io\/([^/?#]+)/i);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/**
 * GitHub "latest release" yanitindan gerekenleri cikarir.
 * @returns {{ version: string, date: string, assets: Record<string,string> } | null}
 */
export function releaseInfo(json) {
  if (!json || !json.tag_name) return null;
  const assets = {};
  for (const a of json.assets || []) {
    if (a && a.name && a.browser_download_url) assets[a.name] = a.browser_download_url;
  }
  return {
    version: String(json.tag_name).replace(/^v/, ''),
    date: String(json.published_at || json.created_at || ''),
    assets,
  };
}

// ---------------------------------------------------------------------------
// Kayitli konusmalar (yalnizca bu cihazda, localStorage)
// ---------------------------------------------------------------------------
export const SAVED_KEY = 'ceviri_saved_convs';
export const SAVED_MAX = 200; // en fazla kayit; asilinca en eskisi duser

const MSG_FIELDS = ['speaker', 'senderName', 'sourceLang', 'targetLang', 'originalText', 'translatedText', 'time'];

/** Mesajin saklanacak alanlari (dosya nesneleri, kimlikler vb. disarida) */
export function cleanMessage(m) {
  const out = {};
  for (const k of MSG_FIELDS) if (m && m[k] != null) out[k] = String(m[k]);
  return out;
}

export function createSavedStore(storage) {
  function list() {
    try {
      const arr = JSON.parse(storage.getItem(SAVED_KEY) || '[]');
      return Array.isArray(arr) ? arr.filter((c) => c && c.id && Array.isArray(c.messages)) : [];
    } catch {
      return [];
    }
  }
  function write(arr) {
    storage.setItem(SAVED_KEY, JSON.stringify(arr));
  }
  /**
   * Konusmayi ekler ya da (ayni id) gunceller; en yeni en ustte.
   * Yer kalmazsa en eski kayitlari silerek yeniden dener; yine olmazsa hata atar.
   */
  function upsert(conv) {
    const rec = {
      id: String(conv.id),
      started: conv.started || Date.now(),
      updated: Date.now(),
      mode: conv.mode || '',
      myLang: conv.myLang || '',
      partnerLang: conv.partnerLang || '',
      messages: (conv.messages || []).map(cleanMessage),
    };
    let arr = list().filter((c) => c.id !== rec.id);
    arr.unshift(rec);
    if (arr.length > SAVED_MAX) arr = arr.slice(0, SAVED_MAX);
    for (;;) {
      try {
        write(arr);
        return rec;
      } catch (err) {
        if (arr.length <= 1) throw err;
        arr = arr.slice(0, -1); // yer acmak icin en eskisini birak
      }
    }
  }
  function get(id) {
    return list().find((c) => c.id === String(id)) || null;
  }
  function remove(id) {
    write(list().filter((c) => c.id !== String(id)));
  }
  function clear() {
    storage.removeItem(SAVED_KEY);
  }
  return { list, upsert, get, remove, clear };
}

// ---------------------------------------------------------------------------
// Sesler
// ---------------------------------------------------------------------------
/** Bir dile uyan sesler: once ayni bolge (tr-TR), sonra ayni dil (en-GB ...) */
export function voicesForLang(voices, langCode) {
  const want = String(langCode || '').toLowerCase().replace(/_/g, '-');
  const base = want.split('-')[0];
  const norm = (v) => String(v.lang || '').toLowerCase().replace(/_/g, '-');
  const exact = voices.filter((v) => norm(v) === want);
  const same = voices.filter((v) => norm(v) !== want && norm(v).split('-')[0] === base);
  return [...exact, ...same];
}

/** Android ses adlari ("tr-tr-x-mfm-local") okunakli degil: "Ses 2" gibi gosterilir */
export function isCodeLikeVoiceName(name) {
  return /^[a-z]{2,3}[-_][a-z0-9]{2,4}([-_]x[-_]|[-_]language$)/i.test(String(name || '')) || /#|-network$|-local$/i.test(String(name || ''));
}

// ---------------------------------------------------------------------------
// Tema
// ---------------------------------------------------------------------------
/** 'dark' | 'light' | 'system' -> gercekte uygulanacak 'dark' | 'light' */
export function resolveTheme(choice, prefersLight) {
  if (choice === 'light') return 'light';
  if (choice === 'system') return prefersLight ? 'light' : 'dark';
  return 'dark';
}

/** Cevrimdisi paketlerin yaklasik boyutu (ML Kit dil modeli ~30 MB) */
export const OFFLINE_PACK_MB = 30;
