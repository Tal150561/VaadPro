#!/usr/bin/env node
// check-duplicate-ids.js — v2.14.128. READ ONLY, all buildings (or one: … <building id>).
// Until 2.14.128 the members-file import could give two new members the same id. They then share
// one ledger: payments, debt, credit, portal link, owner / renter links. This tool lists them.
//   node scripts/check-duplicate-ids.js [id]
const fs = require('fs'), path = require('path');
function findDuplicateIds(d) {
  const by = new Map();
  (Array.isArray(d.tenants) ? d.tenants : []).forEach((t, i) => { if (t && t.id != null) { const k = String(t.id); if (!by.has(k)) by.set(k, []); by.get(k).push({ row: i + 2, name: t.name || '' }); } });
  return [...by].filter(([, rows]) => rows.length > 1).map(([id, rows]) => {
    const mine = k => k === id || k.startsWith(id + '_');   // main + __acc__ keys
    const ledger = ['paymentHistory', 'sentLog'].reduce((n, s) => n + Object.keys(d[s] || {}).filter(mine).length, 0)
      + Object.values(d.sentLogArchive || {}).reduce((n, m) => n + Object.keys(m || {}).filter(mine).length, 0);
    return { id, rows, ledger };
  });
}
module.exports = { findDuplicateIds };
if (require.main === module) {
  const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data'), id = process.argv[2];
  if (id && !/^[\w-]+$/.test(id)) { console.error('bad id'); process.exit(2); }
  const files = id ? [id + '.json'] : fs.readdirSync(DIR).filter(f => /^[0-9a-f-]{36}\.json$/i.test(f));
  let seen = 0, bad = 0;
  for (const f of files) {
    let d; try { d = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')); } catch (e) { console.log('⚠️ ' + f + ': ' + e.message); continue; }
    if (!Array.isArray(d.tenants)) continue;
    seen++; const hits = findDuplicateIds(d); if (!hits.length) continue;
    bad++; console.log('❌ ' + f.replace('.json', '') + ' — ' + hits.length + ' shared ids');
    hits.forEach(h => console.log('   ' + h.id + ': ' + h.rows.map(r => r.name + ' (row ' + r.row + ')').join(' + ') + (h.ledger ? ' — ⚠️ ' + h.ledger + ' payment / reminder keys' : ' — no payments recorded')));
  }
  console.log(seen + ' buildings checked · ' + bad + ' with shared ids (nothing was changed)');
}
