// Ayarlar ek ozellikleri: guncelleme kontrolu, kayitli konusmalar, sesler, tema
import assert from 'node:assert/strict';
import {
  compareVersions,
  repoFromPagesUrl,
  releaseInfo,
  createSavedStore,
  SAVED_MAX,
  voicesForLang,
  isCodeLikeVoiceName,
  resolveTheme,
} from '../www/extras.js';

function ok(name, fn) {
  fn();
  console.log('ok', name);
}

ok('surum karsilastirma', () => {
  assert.equal(compareVersions('v1.0.31', '1.0.28'), 1);
  assert.equal(compareVersions('1.0.9', 'v1.0.10'), -1);
  assert.equal(compareVersions('v1.0.28', '1.0.28'), 0);
  assert.equal(compareVersions('', '1.0.1'), -1);
});

ok('depo adresi', () => {
  assert.deepEqual(repoFromPagesUrl('https://kerilov1138.github.io/ceviri-android'), { owner: 'kerilov1138', repo: 'ceviri-android' });
  assert.equal(repoFromPagesUrl('http://localhost:3999'), null);
});

ok('surum bilgisi', () => {
  const r = releaseInfo({
    tag_name: 'v1.0.30',
    published_at: '2026-12-29T10:00:00Z',
    assets: [{ name: 'CEVIRI.apk', browser_download_url: 'https://x/CEVIRI.apk' }],
  });
  assert.equal(r.version, '1.0.30');
  assert.equal(r.assets['CEVIRI.apk'], 'https://x/CEVIRI.apk');
  assert.equal(releaseInfo({}), null);
});

function memStorage(limitChars = Infinity) {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => {
      if (String(v).length > limitChars) throw new Error('QuotaExceededError');
      m.set(k, String(v));
    },
    removeItem: (k) => m.delete(k),
  };
}

ok('kayit ekle / guncelle / sil', () => {
  const s = createSavedStore(memStorage());
  s.upsert({ id: 'a', messages: [{ speaker: 'me', originalText: 'Merhaba', translatedText: 'Hallo', extra: { x: 1 } }] });
  s.upsert({ id: 'b', messages: [] });
  s.upsert({ id: 'a', messages: [{ speaker: 'me', originalText: 'Merhaba' }, { speaker: 'partner', originalText: 'Hi' }] });
  const l = s.list();
  assert.equal(l.length, 2);
  assert.equal(l[0].id, 'a'); // guncellenen en uste
  assert.equal(l[0].messages.length, 2);
  assert.equal(l[0].messages[0].extra, undefined);
  s.remove('a');
  assert.equal(s.list().length, 1);
  s.clear();
  assert.equal(s.list().length, 0);
});

ok('kayit sinir ve dolu alan', () => {
  const s = createSavedStore(memStorage());
  for (let i = 0; i < SAVED_MAX + 5; i++) s.upsert({ id: String(i), messages: [] });
  assert.equal(s.list().length, SAVED_MAX);
  const small = createSavedStore(memStorage(1200));
  for (let i = 0; i < 20; i++) small.upsert({ id: String(i), messages: [{ originalText: 'x'.repeat(40) }] });
  const l = small.list();
  assert.ok(l.length > 0 && l.length < 20);
  assert.equal(l[0].id, '19'); // en yenisi korunur
});

ok('dile uygun sesler', () => {
  const v = [
    { name: 'en-gb-x-1', lang: 'en-GB' },
    { name: 'tr-tr-x-a', lang: 'tr-TR' },
    { name: 'en-us-x-2', lang: 'en_US' },
  ];
  assert.deepEqual(voicesForLang(v, 'en-US').map((x) => x.name), ['en-us-x-2', 'en-gb-x-1']);
  assert.equal(voicesForLang(v, 'de-DE').length, 0);
  assert.ok(isCodeLikeVoiceName('tr-tr-x-mfm-local'));
  assert.ok(!isCodeLikeVoiceName('Microsoft Emel - Turkish (Turkey)'));
});

ok('tema', () => {
  assert.equal(resolveTheme('dark', true), 'dark');
  assert.equal(resolveTheme('light', false), 'light');
  assert.equal(resolveTheme('system', true), 'light');
  assert.equal(resolveTheme(undefined, true), 'dark');
});

console.log('ALL EXTRAS TESTS PASS');
