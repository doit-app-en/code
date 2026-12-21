// Writes ../do-it-english-site/version.json before every upload. Open student pages read it, and refresh themselves when it changes.
const c = require('crypto'), f = require('fs'), path = require('path');
const d = path.join(__dirname, '..', 'do-it-english-site');
const h = c.createHash('sha256');
for (const n of ['index.html', 'course.json']) { const p = path.join(d, n); if (f.existsSync(p)) h.update(n).update(f.readFileSync(p)); }
const v = h.digest('hex').slice(0, 16);
f.writeFileSync(path.join(d, 'version.json'), JSON.stringify({v, at: new Date().toISOString()}));
console.log('version.json written:', v);
