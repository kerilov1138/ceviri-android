// Uygulamanin surum numarasini www/version.js dosyasina yazar (GitHub Actions).
// Surum, Releases'teki etiketle aynidir: v1.0.<calisma numarasi>.
// Ayarlar > Guncellemeler bolumu yeni surum olup olmadigini bununla karsilastirir.
const fs = require('fs');
const path = require('path');
const run = process.env.GITHUB_RUN_NUMBER || '';
const version = run ? `1.0.${run}` : '';
fs.writeFileSync(
  path.join(__dirname, '..', 'www', 'version.js'),
  `// Bu dosyayi GitHub Actions yazar (scripts/write-version.js)\nwindow.CEVIRI_VERSION = '${version}';\n`
);
console.log(`surum: ${version || '(gelistirme)'}`);
