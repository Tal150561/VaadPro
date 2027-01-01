// test-dates.js — v2.14.127. The code that depends on TODAY, run on future dates with the REAL
// functions: every month of 2027–2028, the first hours of a month, short months, a leap year.
// (The money suites start their clock at 30.12.2026 — see test-clock.js; this one is the opposite.)
const lib = require('./test-lib');
const src = lib.readSource('server.js'), app = lib.readSource('public/app.html');
let pass = 0; const failed = [];
const eq = (n, g, w) => { if (JSON.stringify(g) === JSON.stringify(w)) { pass++; console.log('    ✓ ' + n); } else { failed.push(n); console.log('    ✗ ' + n + '\n        got:      ' + JSON.stringify(g).slice(0, 400) + '\n        expected: ' + JSON.stringify(w).slice(0, 400)); } };
const HEB = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
const p2 = n => String(n).padStart(2, '0'), heb = mk => HEB[Number(mk.slice(5)) - 1];
const months = []; for (let y = 2027; y <= 2028; y++) for (let m = 1; m <= 12; m++) months.push(y + '-' + p2(m));
const fnOf = (s, names, g) => lib.runInSandbox(lib.extractFunctions(s, names) + 'module.exports={' + names.join(',') + '};', g);

{ console.log('\n  ── the active month = Israel time ──');
  const at = iso => { const S = lib.loadServer(iso); return [S.getMonthKey({}), S.getEffectiveMonth({})]; };
  eq('1.1.2027 00:30 (winter, UTC+2)', at('2026-12-31T22:30:00Z'), ['2027-01', 'ינואר']);
  eq('31.12.2026 23:30', at('2026-12-31T21:30:00Z'), ['2026-12', 'דצמבר']);
  eq('1.7.2027 00:30 (summer, UTC+3)', at('2027-06-30T21:30:00Z'), ['2027-07', 'יולי']);
  eq('month set by hand in December, read on 1.1 at 00:30', lib.loadServer('2026-12-31T22:30:00Z').getMonthKey({ manualMonth: 'דצמבר' }), '2026-12');
  const bad = [];
  for (const mk of months) { // 30 minutes after midnight on the 1st, Israel
    const d0 = new Date(mk + '-01T00:30:00Z'); let t = new Date(+d0 - 3 * 36e5); if (lib.loadServer(t.toISOString()).getMonthKey({}) !== mk) t = new Date(+d0 - 2 * 36e5);
    const iso = t.toISOString(), S = lib.loadServer(iso), h = heb(mk);
    if (S.getMonthKey({}) !== mk) { bad.push(mk + ' active ' + S.getMonthKey({})); continue; }
    if (S.hebMonthToMonthKey(h, S.getMonthKey({})) !== mk) bad.push(mk + ' mark');
    for (const v of ['manual_paid_' + iso + '_amount_250', 'sent_' + iso, 'bank_import_' + iso + '_250_payer_x']) {
      if (S.sentLogMonthKey(h, v, mk, []) !== mk) bad.push(mk + ' ' + v.slice(0, 6) + ' → ' + S.sentLogMonthKey(h, v, mk, []));
      if (S.archiveOldSentLog({ config: {}, sentLog: { ['1_' + h]: v }, paymentHistory: {} }).sentLog['1_' + h] !== v) bad.push(mk + ' archived at once'); }
  }
  eq('a payment / reminder written at 00:30 on the 1st belongs to the new month — 24 months', bad, []);
}
{ console.log('\n  ── maintenance: next due date ──');
  const { calcNextDue } = fnOf(src, ['calcNextDue']);
  eq('end of month', [['2027-01-30', 1], ['2027-01-31', 1], ['2028-01-31', 1], ['2026-08-31', 6], ['2028-02-29', 12], ['2026-12-31', 2], ['2026-12-03', 6]].map(a => calcNextDue(...a)), ['2027-02-28', '2027-02-28', '2028-02-29', '2027-02-28', '2029-02-28', '2027-02-28', '2027-06-03']);
  const bad = [];
  for (let t = Date.UTC(2026, 11, 1); t < Date.UTC(2029, 0, 1); t += 864e5) for (const n of [1, 2, 3, 6, 12, 24]) {
    const a = new Date(t).toISOString().slice(0, 10), b = calcNextDue(a, n), k = s => Number(s.slice(0, 4)) * 12 + Number(s.slice(5, 7));
    if (k(b) - k(a) !== n || new Date(b + 'T00:00:00Z').toISOString().slice(0, 10) !== b || Number(b.slice(8)) > Number(a.slice(8))) bad.push(a + '+' + n + '=' + b); }
  eq('every day of 2027–2028 × 6 frequencies: exactly n months later, never skips a month', bad, []);
  eq('never done → null', calcNextDue(null, 1), null);
}
{ console.log('\n  ── a payment that names two months ──');
  const names = ['monthsNamedInNote', 'prevMonthKey', 'splitOverpayAcrossMonths'];
  const mon = "const SPLIT_MONTHS_HE = " + JSON.stringify(HEB) + ";\n";
  const load = s => lib.runInSandbox(mon + lib.extractFunctions(s, names) + 'module.exports={splitOverpayAcrossMonths};').splitOverpayAcrossMonths;
  const eng = { agent: load(src), page: load(app), lib: require('./lib-split-overpay').splitOverpayAcrossMonths };
  const bad = [];
  for (const [who, f] of Object.entries(eng)) for (let i = 1; i < months.length; i++) for (const closed of [true, false]) {
    const mk = months[i], pv = months[i - 1];
    const r = f(new Map([[mk, { sum: 500, payerName: 'x', count: 1 }]]), { chargeForMonth: () => 250, isPaid: () => false, isClosed: m => closed && m <= pv, note: 'ועד ' + heb(pv) + ' ' + heb(mk) });
    const got = [...r.buckets].map(([k, v]) => k + ':' + v.sum).sort().join(), want = closed ? mk + ':500' : pv + ':250,' + mk + ':250';
    if (got !== want) bad.push(who + ' ' + mk + (closed ? ' closed ' : ' open ') + got); }
  eq('"last month + this month", 23 months × agent / page / lib: never a month of next year', bad, []);
  eq('paid in January, names November + December', [...eng.agent(new Map([['2027-01', { sum: 500, payerName: '', count: 1 }]]), { chargeForMonth: () => 250, note: 'נובמבר, דצמבר' }).buckets.keys()], ['2026-11', '2026-12']);
}
{ console.log('\n  ── dates in a bank file ──');
  const { bankRowMonthKey } = fnOf(src, ['bankRowMonthKey']), { parseDate } = fnOf(app, ['parseDate']);
  const bad = [];
  for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2029, 0, 1); t += 864e5) { const x = new Date(t), y = x.getUTCFullYear(), m = x.getUTCMonth() + 1, d = x.getUTCDate(), mk = y + '-' + p2(m), yy = p2(y % 100);
    for (const s of [p2(d) + '/' + p2(m) + '/' + y, p2(d) + '/' + p2(m) + '/' + yy, d + '/' + m + '/' + yy, d + '.' + m + '.' + yy, p2(d) + '.' + p2(m) + '.' + y, String(t / 864e5 + 25569)]) {
      const c = parseDate(s); if (bankRowMonthKey(s) !== mk || !c || c.getFullYear() + '-' + p2(c.getMonth() + 1) !== mk) bad.push(s); } }
  eq('every day of 2027–2028 in 6 spellings: agent = page = the right month', bad.slice(0, 8), []);
  eq('a reference / amount is still not a date', ['6819', '230', '12.50', '99.99.27', '46.13.27'].map(bankRowMonthKey), [null, null, null, null, null]);
}
{ console.log('\n  ── portal links ──');
  const D = 864e5, { renewPortalEntry } = lib.runInSandbox(/const PORTAL_LINK_MS = [^\n]*/.exec(src)[0] + '\n' + lib.extractFunctions(src, ['renewPortalEntry']) + 'module.exports={renewPortalEntry};');
  const e = { expires: 365 * D }; let now = 0, saves = 0; for (let i = 0; i < 1000; i++) { now += D; if (renewPortalEntry(e, now)) saves++; }
  eq('opened every day for 1,000 days → alive, ~33 writes', [e.expires > now, saves > 25 && saves < 36], [true, true]);
  const o = { expires: 365 * D }; eq('not opened for a year → stays expired', [renewPortalEntry(o, 366 * D), o.expires], [false, 365 * D]);
  eq('renewed when opened, when sent and when copied', (src.match(/if \(renewPortalEntry\(/g) || []).length, 3);
}
{ console.log('\n  ── approving a payment of a closed month ──');
  const mkB = () => ({ config: { amount: 250 }, closedMonths: ['2026-07', '2027-06'], tenants: [{ id: 1, name: 'א', openingDebt: 230 }], sentLog: { '1_יולי': 'manual_paid_2027-07-05T08:00:00.000Z_amount_250' }, paymentHistory: { 1: [{ month: '2027-07', paid: true, amount: 250, paidAmount: 250 }] } });
  const go = month => lib.loadApplyClosedMonth(mkB(), { tenantId: '1', month, paidAmount: 100, charge: 230, scope: 'main' }, '2027-07-06T08:00:00Z');
  const a = go('2026-07'); eq('July 2026 approved in July 2027: this July untouched, the old one in the archive', [a.result.applied, a.building.tenants[0].openingDebt, a.building.sentLog['1_יולי'], Object.keys((a.building.sentLogArchive || {})['2026-07'] || {})], [true, 130, 'manual_paid_2027-07-05T08:00:00.000Z_amount_250', ['1_יולי']]);
  const b = go('2027-06'); eq('last month approved: written as before', [b.result.applied, /^manual_paid_/.test(b.building.sentLog['1_יוני'] || ''), b.building.sentLogArchive === undefined], [true, true, true]);
}
{ const { findFarAhead } = require('./check-newyear');
  eq('check-newyear lists a payment filed on next December, not one paid 1–2 months ahead', findFarAhead({ paymentHistory: { 1: [{ month: '2027-12', paid: true, paidAmount: 250 }, { month: '2027-03', paid: true }, { month: '2026-12', paid: true }], '2__acc__x': [{ month: '2027-11', paid: true, paidAmount: 50 }] } }, '2027-01').map(x => x.tid + ' ' + x.month), ['1 2027-12', '2__acc__x 2027-11']); }
(async () => { console.log('\n  ── annual export ──');
  const body = lib.extractFunctions(app, ['getPayStatusForMonth', 'annualMonthKey', 'annualRecordFor', 'annualExpected', 'annualPaid', 'annualOffsetNote', 'annualAppendAccountSheets', 'exportAnnualPayments']);
  const run = async (now, keys) => { const out = {}; const X = { utils: { book_new: () => ({}), book_append_sheet: (w, s, n) => { out.sheet = n; }, aoa_to_sheet: a => { out.head = out.head || a[0]; return {}; }, encode_cell: () => 'A1', encode_range: () => 'A1', decode_range: () => ({ s: {}, e: {} }) }, writeFile: (w, f) => { out.file = f; } };
    const ps = /const PAY_STATUS = \{[\s\S]*?\n\};/.exec(app)[0];
    const F = class extends Date { constructor(...a) { super(...(a.length ? a : [now])); } };
    const mod = lib.runInSandbox(ps + '\n' + body + 'module.exports={exportAnnualPayments};', { Date: F, MONTHS_HE: HEB, XLSX: X, toast() {}, API: '', extractApartmentNumber: () => '1', annualAccountSheetsData: () => [], fetch: async u => { out.url = u; return { json: async () => ({ members: [] }) }; },
      data: { config: { amount: 250 }, tenants: [{ id: 1, name: 'א', extraAccounts: [{ id: 'x' }] }], sentLog: Object.fromEntries(keys.map(k => ['1_' + k, 'manual_paid_2026-01-01T00:00:00Z_amount_230'])), paymentHistory: {} } });
    await mod.exportAnnualPayments(); return [out.file, out.head.filter(h => / – סכום$/.test(h)).map(h => h.replace(' – סכום', '')), out.url]; };
  eq('January 2027, months of 2026 inside', await run('2027-01-10T10:00:00Z', ['נובמבר', 'דצמבר']), ['מעקב-תשלומים-2026-2027.xlsx', ['נובמבר 2026', 'דצמבר 2026', 'ינואר 2027'], '/collection-report?from=2026-02&to=2027-01&rows=all']);
  eq('one year only → exactly as before', await run('2026-06-10T10:00:00Z', ['אפריל', 'מאי']), ['מעקב-תשלומים-2026.xlsx', ['אפריל', 'מאי', 'יוני'], '/collection-report?from=2026-01&to=2026-12&rows=all']);
  console.log(failed.length ? '\n  ❌ dates: ' + failed.length + ' failed: ' + failed.join(' · ') : '\n  ✅ dates: ' + pass + ' passed'); process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
