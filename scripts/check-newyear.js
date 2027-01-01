#!/usr/bin/env node
// check-newyear.js — v2.14.125 (incident 1.1.2027)
// Until 2.14.125, a manual bank import in January filed last year's April–July payments AGAIN as
// paid months of the NEW year (paymentHistory 2027-04 …). Harmless today, but in April the member
// would count as having paid. This tool finds exactly those records.
//   node scripts/check-newyear.js                 all buildings, READ ONLY
//   node scripts/check-newyear.js <id> --apply    fix ONE building (a copy is written first)
// A record is listed only when ALL hold: main account, paid, its month is in the future, the
// stored payment value was written for the SAME month a year earlier, and that year's record exists
// with the same amount. A real payment in advance never matches.
const fs = require('fs'), path = require('path');
const HEB = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
function findFutureCopies(d, nowKey) {
  const out = [];
  for (const [tid, recs] of Object.entries(d.paymentHistory || {})) {
    if (tid.includes('__acc__') || !Array.isArray(recs)) continue;
    for (const r of recs) {
      if (!r || !r.paid || !/^\d{4}-\d{2}$/.test(String(r.month)) || r.month <= nowKey) continue;
      const y = +r.month.slice(0, 4), mo = +r.month.slice(5), prev = (y - 1) + r.month.slice(4);
      const val = String((d.sentLog || {})[tid + '_' + HEB[mo - 1]] || '');
      const st = /^(?:bank_import|manual_paid)_(\d{4})-(\d{2})-/.exec(val);
      if (!st) continue;
      const wroteFor = (+st[1] - (mo - +st[2] > 6 ? 1 : 0)) + r.month.slice(4);
      const old = recs.find(x => x && x.month === prev && x.paid);
      if (wroteFor !== prev || !old || (parseFloat(old.paidAmount) || 0) !== (parseFloat(r.paidAmount) || 0)) continue;
      out.push({ tid, month: r.month, rec: r });
    }
  }
  return out;
}
// v2.14.127 — "דצמבר ינואר" in the note of a January payment put half of it on December of the NEW
// year. Such a record = paid, more than 6 months ahead. LISTED ONLY (the money has to be moved by hand).
function findFarAhead(d, nowKey) {
  const n = k => Number(String(k).slice(0, 4)) * 12 + Number(String(k).slice(5, 7)), out = [];
  for (const [tid, recs] of Object.entries(d.paymentHistory || {})) for (const r of (Array.isArray(recs) ? recs : [])) {
    if (r && r.paid && /^\d{4}-\d{2}$/.test(String(r.month)) && n(r.month) - n(nowKey) > 6) out.push({ tid, month: r.month, paid: r.paidAmount });
  }
  return out;
}
module.exports = { findFutureCopies, findFarAhead };
if (require.main === module) {
  const DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const args = process.argv.slice(2), apply = args.includes('--apply'), id = args.find(a => !a.startsWith('--'));
  if (apply && !id) { console.error('--apply needs ONE building id'); process.exit(2); }
  if (id && !/^[\w-]+$/.test(id)) { console.error('bad id'); process.exit(2); }
  const n = new Date(), nowKey = n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0');
  const files = id ? [id + '.json'] : fs.readdirSync(DIR).filter(f => /^[0-9a-f-]{36}\.json$/i.test(f));
  let bad = 0, seen = 0, far = 0;
  for (const f of files) {
    const p = path.join(DIR, f); let raw, d;
    try { raw = fs.readFileSync(p, 'utf8'); d = JSON.parse(raw); } catch (e) { console.log('⚠️ ' + f + ': ' + e.message); continue; }
    if (!Array.isArray(d.tenants)) continue;
    seen++;
    const hits = findFutureCopies(d, nowKey);
    const copies = new Set(hits.map(h => h.rec));
    for (const a of findFarAhead({ paymentHistory: Object.fromEntries(Object.entries(d.paymentHistory || {}).map(([k, v]) => [k, (Array.isArray(v) ? v : []).filter(r => !copies.has(r))])) }, nowKey)) { far++; console.log('⚠️ ' + f.replace('.json', '') + ' — member ' + a.tid + ': ' + a.paid + ' filed on ' + a.month); }
    if (!hits.length) continue;
    bad++; console.log('❌ ' + f.replace('.json', '') + ' — ' + hits.length + ' records: ' + [...new Set(hits.map(h => h.month))].sort().join(', '));
    if (apply) {
      const copy = path.join(DIR, f.replace('.json', '') + '.manualfix-' + Date.now() + '.json');
      fs.writeFileSync(copy, raw);
      const drop = new Set(hits.map(h => h.rec));
      for (const h of hits) d.paymentHistory[h.tid] = d.paymentHistory[h.tid].filter(r => !drop.has(r));
      fs.writeFileSync(p + '.tmp', JSON.stringify(d, null, 2)); fs.renameSync(p + '.tmp', p);
      console.log('   ✅ removed. Copy: ' + path.basename(copy));
    }
  }
  console.log(seen + ' buildings checked · ' + bad + ' with wrong records · ' + far + ' payments filed more than 6 months ahead' + (bad && !apply ? ' · fix one: node scripts/check-newyear.js <id> --apply' : ''));
}
