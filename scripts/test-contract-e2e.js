// ════════════════════════════════════════════════════════════════
// test-contract-e2e.js — the server→page CONTRACT
// Run: npm test    (or: node scripts/test-contract-e2e.js)
// ════════════════════════════════════════════════════════════════
// Since v2.13.10 the pages compute nothing: they render whatever the server
// ships. That makes the PAYLOAD SHAPE a contract. Rename or drop a field in
// GET /api/data and the tables silently go blank — which is precisely how the
// "WhatsApp disconnect loop" was really an undefined variable.
//
// These tests build the real payload and assert:
//   1. every field the pages read is present
//   2. the numbers are right for a mixed building (a different fee per tenant)
//   3. the portal's amountDue is correct, including the "paid + surplus" case
//      that used to render "שולם ✅" and "לתשלום 30 ₪" at the same time

const { loadServer, enrichTenants, portalCurrent, readSource, makeRunner } = require('./test-lib');

const S = loadServer();
const t = makeRunner('server→page contract');
const __waRuns = []; const await_ = fn => { __waRuns.push(__waRuns.length ? __waRuns[__waRuns.length - 1].then(fn) : Promise.resolve().then(fn)); };
const TS = '2026-07-15T10:00:00.000Z';
const bank = (amt, payer) => 'bank_import_' + TS + '_' + amt + '_payer_' + (payer || 'x');

// Use the ACTIVE month so currentBalance resolves the way the app sees it.
const em = S.HEBREW_MONTHS[new Date().getMonth()];
const mk = new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0');

const building = {
  config: { amount: 300, manualMonth: em },
  tenants: [
    { id: '1', customAmount: 180, openingDebt: 0 },   // exact
    { id: '2', customAmount: 230, openingDebt: 0 },   // partial
    { id: '3', customAmount: 450, openingDebt: 0 },   // overpay
    { id: '4', customAmount: 800, openingDebt: 200 }, // unpaid + prior debt
    { id: '5', customAmount: null, openingDebt: 0 }   // default fee, partial
  ],
  sentLog: {
    ['1_' + em]: bank(180),
    ['2_' + em]: bank(150),
    ['3_' + em]: bank(600),
    ['5_' + em]: bank(250)
  },
  paymentHistory: { '1': [], '2': [], '3': [], '4': [], '5': [] }
};

const rows = enrichTenants(S, building);
const by = id => rows.find(r => String(r.id) === id);

t.section('GET /api/data — every field the pages read must exist');
for (const f of ['creditBalance', 'totalDebt', 'effectiveAmount', 'monthBalances', 'currentBalance']) {
  t.eq('tenant payload has `' + f + '`', by('1')[f] !== undefined, true);
}
t.eq('currentBalance carries a status', typeof by('1').currentBalance.status, 'string');
t.eq('effectiveAmount resolves customAmount', by('3').effectiveAmount, 450);
t.eq('effectiveAmount falls back to config.amount', by('5').effectiveAmount, 300);

t.section('GET /api/data — numbers for a building with a different fee per tenant');
t.eq('exact 180/180 ⇒ no debt, no credit',
  { debt: by('1').totalDebt, credit: by('1').creditBalance }, { debt: 0, credit: 0 });
t.eq('partial 150/230 ⇒ debt 80',
  { debt: by('2').totalDebt, status: by('2').currentBalance.status }, { debt: 80, status: 'partial' });
t.eq('overpay 600/450 ⇒ credit 150, no debt',
  { debt: by('3').totalDebt, credit: by('3').creditBalance }, { debt: 0, credit: 150 });
t.eq('unpaid + prior debt 200 ⇒ debt 200',
  { debt: by('4').totalDebt, status: by('4').currentBalance.status }, { debt: 200, status: 'unpaid' });
t.eq('default-fee tenant, partial 250/300 ⇒ debt 50', by('5').totalDebt, 50);

t.section('GET /api/data — resilient inputs');
t.noThrow('tenants array missing entirely', () => enrichTenants(S, { config: { amount: 230 }, sentLog: {}, paymentHistory: {} }));
t.noThrow('sentLog missing', () => enrichTenants(S, { config: { amount: 230 }, tenants: [{ id: '1' }], paymentHistory: {} }));
t.noThrow('paymentHistory missing', () => enrichTenants(S, { config: { amount: 230 }, tenants: [{ id: '1' }], sentLog: {} }));
t.noThrow('numeric tenant id', () => enrichTenants(S, {
  config: { amount: 230 }, tenants: [{ id: 1774516750744 }],
  sentLog: { ['1774516750744_' + em]: bank(230) }, paymentHistory: {}
}));

// ── Portal contract ───────────────────────────────────────────────
const cfg = { amount: 230 };
const sk = '1_' + em;
const P = (od, sentLog, ph) => ({
  config: cfg, tenants: [{ id: '1', customAmount: null, openingDebt: od }],
  sentLog, paymentHistory: { '1': ph }
});
const due = d => portalCurrent(S, d, '1', 230, mk, sk).amountDue;

t.section('GET /api/portal — amountDue');
t.eq('★ paid 430 on a 230 fee ⇒ 0 due (was showing 30 — the same money twice)',
  due(P(0, { [sk]: bank(430) }, [{ month: mk, paid: true, amount: 230 }])), 0);
t.eq('unpaid ⇒ the full fee', due(P(0, {}, [])), 230);
t.eq('exact payment ⇒ 0', due(P(0, { [sk]: bank(230) }, [{ month: mk, paid: true, amount: 230 }])), 0);
t.eq('partial 150/230 ⇒ 80 still due',
  due(P(0, { [sk]: bank(150) }, [{ month: mk, paid: true, amount: 230 }])), 80);
t.eq('credit 200 from an earlier month ⇒ 30 due', due(P(-200, {}, [])), 30);
t.eq('credit 400 covers the month ⇒ 0 due', due(P(-400, {}, [])), 0);
t.eq('unpaid + prior debt 200 ⇒ 430 due', due(P(200, {}, [])), 430);
t.eq('paid + prior debt 200 ⇒ 200 due',
  due(P(200, { [sk]: bank(230) }, [{ month: mk, paid: true, amount: 230 }])), 200);
t.eq('partial + prior debt 200 ⇒ 280 due',
  due(P(200, { [sk]: bank(150) }, [{ month: mk, paid: true, amount: 230 }])), 280);
t.eq('reminder only ⇒ the full fee', due(P(0, { [sk]: 'sent_' + TS }, [])), 230);

t.section('GET /api/portal — payload fields the page reads');
const cur = portalCurrent(S, P(0, { [sk]: bank(430) }, [{ month: mk, paid: true, amount: 230 }]), '1', 230, mk, sk);
for (const f of ['balance', 'amountDue', 'priorDebt', 'creditBalance']) {
  t.eq('current has `' + f + '`', cur[f] !== undefined, true);
}
t.eq('balance.status is exposed for the banner', cur.balance.status, 'paid');
t.eq('credit is real-time (no wait for closeMonthUnpaid)', cur.creditBalance, 200);

// ── The route must still attach the fields ────────────────────────
t.section('server.js — the enrichment is actually wired into the routes');
const server = readSource('server.js');
// v2.14.54/55 — /api/data takes totalDebt from splitCurrentMonthDebt, which is
// the ONE place that calls calcTotalDebt for the active-month split.
t.eq('GET /api/data computes totalDebt via splitCurrentMonthDebt → calcTotalDebt',
  /const totalNow = _split\.totalDebt/.test(server) && /const totalDebt = calcTotalDebt\(d, tid, mkNow\)/.test(server), true);
t.eq('GET /api/data attaches totalDebt', /totalDebt:\s*totalNow/.test(server), true);
// v2.13.32 — priorDebt must be shipped too, or app.html re-derives it and
// double-counts an unpaid current-month history row (₪230 reported as ₪460).
// v2.14.54 — the split moved into splitCurrentMonthDebt (shared with the send
// paths); /api/data attaches its priorDebt, the helper holds the formula.
t.eq('GET /api/data attaches priorDebt (from splitCurrentMonthDebt)', /priorDebt:\s*_split\.priorDebt/.test(server), true);
t.eq('splitCurrentMonthDebt computes priorDebt = totalDebt − curInTotal', /const priorDebt = Math\.max\(0, r2\(totalDebt - curInTotal\)\)/.test(server), true);
// v2.14.57 — credit netted immediately (design A): one owedNow formula.
t.eq('splitCurrentMonthDebt nets credit in owedNow', /const owedNow = Math\.max\(0, r2\(totalDebt - curInTotal \+ monthDue - credit\)\)/.test(server), true);
t.eq('priorDebt subtracts the partial shortfall',
  /emBal\.status === 'partial' \? \(parseFloat\(emBal\.shortfall\)/.test(server), true);
t.eq('priorDebt subtracts an unpaid current-month history row',
  /hist\.some\(r => r\.month === mkNow && !r\.paid && r\.type !== 'wa_sent'\)/.test(server), true);
t.eq('GET /api/data attaches monthBalances', /monthBalances,/.test(server), true);
t.eq('portal route attaches amountDue', /amountDue:\s*amountDue/.test(server), true);

// ── v2.14.17 — WA reset (Baileys 6.7.24 upgrade) server wiring ────
t.section('v2.14.17 — WA reset server wiring (server.js)');

// Baileys upgraded away from the stale 6.5.0 that caused the decrypt failures
t.eq('main dependency pinned to 6.7.24',
  /"@whiskeysockets\/baileys":\s*"6\.7\.24"/.test(readSource('package.json')), true);
t.eq('no leftover 6.5.0 pin anywhere in server.js', server.includes('baileys\\": \\"6.5.0'), false);

// resetBuildingWa helper: wipes the on-disk session + deferred re-clean + flag
const rbw = (server.match(/function resetBuildingWa\(tenantId\)[\s\S]*?\n\}/) || [''])[0];
t.eq('resetBuildingWa exists', rbw.length > 0, true);
t.eq('server-mode only', rbw.includes("if (WA_MODE !== 'server') return false;"), true);
t.eq('deletes the session dir', /fs\.rmSync\(sessionDir, \{ recursive: true, force: true \}\)/.test(rbw), true);
t.eq('deferred re-clean (creds.update is async)', rbw.includes('setTimeout(() =>') && rbw.includes('8000'), true);
t.eq('sets resetPending flag', rbw.includes('wa.resetPending = true;'), true);

// resetPending cleared on successful reconnect
t.eq('resetPending cleared on connection open',
  /connection === 'open'[\s\S]*?wa\.resetPending = false;/.test(server), true);

// /api/status exposes the flag
t.eq('status exposes resetPending', /resetPending:\s*!!wa\.resetPending/.test(server), true);

// reset-auth now actually resets in server mode (was Bridge-only before)
const ra = (server.match(/app\.post\('\/api\/wa\/reset-auth'[\s\S]*?\n\}\);/) || [''])[0];
t.eq('reset-auth handles server mode', ra.includes("if (WA_MODE === 'server')") && ra.includes('resetBuildingWa(tenantId)'), true);
t.eq('reset-auth re-inits for fresh QR', /setTimeout\(\(\) => initWa\(tenantId\), 9000\)/.test(ra), true);
t.eq('reset-auth still queues Bridge for cloud mode', ra.includes("bridgeCmds[tenantId].push('reset-auth')"), true);

// super-admin bulk endpoints
t.eq('GET wa-buildings (super admin)',
  /app\.get\('\/api\/admin\/wa-buildings', superAdminMiddleware/.test(server), true);
t.eq('POST reset-building-wa (super admin)',
  /app\.post\('\/api\/admin\/reset-building-wa', superAdminMiddleware/.test(server), true);
const rbwa = (server.match(/app\.post\('\/api\/admin\/reset-building-wa'[\s\S]*?\n\}\);/) || [''])[0];
t.eq('bulk supports all + single tenant', rbwa.includes('if (all)') && rbwa.includes('validIds.has(tenantId)'), true);
t.eq('bulk calls resetBuildingWa per target', rbwa.includes('resetBuildingWa(tid)'), true);
t.eq('bulk re-inits each for fresh QR', /setTimeout\(\(\) => initWa\(tid\), 9000\)/.test(rbwa), true);

// ── v2.14.18 — {שורת_חוב_קודם} placeholder wiring ────────────────
t.section('v2.14.18 — prior-debt-line placeholder wiring (server.js)');

// The helper exists and is defined once (single source of truth)
t.eq('buildPriorDebtLine defined exactly once',
  (server.match(/function buildPriorDebtLine\(/g) || []).length, 1);

// All send paths + the excess-debt builder call the helper (4 call sites)
// v2.14.79 (1ו, ז7-A) — the 3 reminder paths share ONE composer (composeReminder), so
// the wiring appears twice: composeReminder + the excess-debt builder.
t.eq('composer + excess builder call buildPriorDebtLine (2)',
  (server.match(/\{שורת_חוב_קודם\}\/g, buildPriorDebtLine\(/g) || []).length, 2);
t.eq('send-one / send-all / auto all call composeReminder (3)',
  (server.match(/const \{ msg \} = composeReminder\(d, tenant, tmpl, \{ tenantDataId: /g) || []).length, 3);
// v2.14.85 (1ו2) — a SECOND {חשבונות} replace, ON PURPOSE: composePayerMessage (the payer
// message shows ONLY its group's accounts). Both live in the two composers, nowhere else.
t.eq('no inline reminder chain left outside the two composers',
  (server.match(/\.replace\(\/\{חשבונות\}\/g/g) || []).length, 2);
{
  const fnBody = (n) => { const m = server.match(new RegExp('^function ' + n + '\\([\\s\\S]*?^\\}', 'm')); return m ? m[0] : ''; };
  t.eq('…one in composeReminder', /\.replace\(\/\{חשבונות\}\/g/.test(fnBody('composeReminder')), true);
  t.eq('…one in composePayerMessage', /\.replace\(\/\{חשבונות\}\/g/.test(fnBody('composePayerMessage')), true);
  t.eq('payer composer removes the portal link (ל3)', /\{לינק_פורטל\}\/g, ''\)/.test(fnBody('composePayerMessage')), true);
}

// ORDERING GUARD (the subtle bit): in every path, {שורת_חוב_קודם} must be
// replaced BEFORE {חוב_קודם}, else the /{חוב_קודם}/g regex corrupts the
// whole-line placeholder mid-substitution. Assert the .replace for the new
// placeholder textually precedes the bare one in each of the 4 blocks.
{
  // v2.14.120 — the AI prompt (AI_KINDS) also lists the placeholders; it is not a composer.
  const blocks = server.replace(/const AI_KINDS = \{[\s\S]*?\n\};/, '').match(/\{שורת_חוב_קודם\}[\s\S]{0,120}?\{חוב_קודם\}/g) || [];
  t.eq('whole-line placeholder replaced before the bare one (composer + excess)', blocks.length, 2);
}

// The bare {חוב_קודם} now yields 0 (not '') when there is no debt, so a
// hand-written "…{חוב_קודם}…" no longer leaves an empty gap.
t.eq('bare {חוב_קודם} falls back to 0 not empty string',
  (server.match(/\{חוב_קודם\}\/g, [^)]*\? [^:]*: 0\)/g) || []).length >= 2, true);
t.eq('no send path still uses the empty-string fallback',
  /\{חוב_קודם\}\/g, [^)]*\? [^:]*: ''\)/.test(server), false);

// ── v2.14.19 — {שורת_זכות} / {יתרת_זכות} credit placeholder wiring ──
t.section('v2.14.19 — credit placeholder wiring (server.js)');

t.eq('buildCreditLine defined exactly once',
  (server.match(/function buildCreditLine\(/g) || []).length, 1);
// All 4 send/excess paths call the whole-line credit helper
// v2.14.57 — the 3 reminder paths use the credit-aware buildCreditLinesFig(fig)
// (offset line + remaining line); the excess letter keeps buildCreditLine.
t.eq('the reminder composer calls buildCreditLinesFig(fig) (1ו: one composer)',
  (server.match(/\{שורת_זכות\}\/g, buildCreditLinesFig\(fig\)\)/g) || []).length, 1);
t.eq('excess letter still calls buildCreditLine',
  (server.match(/\{שורת_זכות\}\/g, buildCreditLine\(/g) || []).length, 1);
// All 4 paths wire the bare {יתרת_זכות} with a 0 fallback (never '')
t.eq('composer + excess wire bare {יתרת_זכות} with 0 fallback',
  (server.match(/\{יתרת_זכות\}\/g, [\w.]+ > 0 \? [\w.]+ : 0\)/g) || []).length, 2);
t.eq('no path uses empty-string fallback for credit',
  /\{יתרת_זכות\}\/g, [^)]*: ''\)/.test(server), false);
// credit is sourced from getCreditBalance in each send path (the single source)
// v2.14.57 — credit comes from getCreditBalance inside splitCurrentMonthDebt
// (single source); reminder paths read fig.creditLeft / fig.creditApplied.
t.eq('credit sourced from getCreditBalance (in the shared split)',
  /const credit = getCreditBalance\(d, tid\);/.test(server), true);
t.eq('reminder paths: bare {יתרת_זכות} ← fig.creditLeft',
  (server.match(/\{יתרת_זכות\}\/g, fig\.creditLeft > 0 \? fig\.creditLeft : 0\)/g) || []).length, 1);

// ── v2.14.20 — BankSync agent "already imported" reporting ─────────
// The agent path (analyzeBankRowsServer → /api/import-bank) must classify rows that
// were imported in a PRIOR run as "already imported", NOT as "unmatched". Before this,
// a re-run over the same file reported "0 matched, N unmatched" and looked broken.
// This tests the REAL function behaviorally (via loadBankAnalyzer), plus asserts the
// endpoint actually exposes the field the banner reads.
t.section('v2.14.20 — agent already-imported classification (analyzeBankRowsServer)');

{
  const { analyzeBankRowsServer } = require('./test-lib').loadBankAnalyzer();

  // Minimal file: 2 rows for 2 tenants (name col=0, amount col=1, date col=2).
  const rows = [
    ['שם', 'סכום', 'תאריך'],
    ['ברקן טל', 230, '46218'],
    ['וזנה ירין', 230, '46213'],
  ];
  const mapping = { colName: 0, colAmount: 1, colDate: 2, bankAmount: 230, bankTolerance: 5 };
  const tenants = [
    { id: 't1', name: 'טל', phone: '0500000001', keywords: 'טל, ברקן', customAmount: 230 },
    { id: 't2', name: 'ירין', phone: '0500000002', keywords: 'ירין, וזנה', customAmount: 230 },
    { id: 't3', name: 'לא־שילם', phone: '0500000003', keywords: 'איןהתאמה', customAmount: 230 },
  ];
  const cfg = { amount: 230 };
  const mkey = '2026-07';

  // Run 1 — fresh: both match, nothing already-imported, the non-payer is unmatched.
  const fresh = new Set();
  const r1 = analyzeBankRowsServer(rows, mapping, tenants, {}, mkey, cfg, fresh);
  t.eq('fresh run returns alreadyImportedSkips array', Array.isArray(r1.alreadyImportedSkips), true);
  t.eq('fresh run: 2 matched', r1.matched.length, 2);
  t.eq('fresh run: 0 already imported', r1.alreadyImportedSkips.length, 0);
  t.eq('fresh run: 1 unmatched (the non-payer)', r1.unmatched.length, 1);

  // Run 2 — re-import the SAME file with run-1 fingerprints seeded.
  const seeded = new Set(r1.newFingerprints);
  const r2 = analyzeBankRowsServer(rows, mapping, tenants, {}, mkey, cfg, seeded);
  t.eq('re-import: 0 matched (dedup)', r2.matched.length, 0);
  t.eq('re-import: 2 already imported (not lost)', r2.alreadyImportedSkips.length, 2);
  // THE KEY REGRESSION: prior-import-only tenants must NOT be reported as unmatched.
  // Only the genuine non-payer stays unmatched — the 2 paid tenants move to "already".
  t.eq('re-import: unmatched excludes prior-import tenants (only the non-payer)', r2.unmatched.length, 1);
  t.eq('re-import: unmatched is the non-payer, not a paid tenant',
    r2.unmatched.every(u => u.name === 'לא־שילם'), true);
  // Skip records carry enough to display (name + scope).
  t.eq('already-imported records carry name + scope',
    r2.alreadyImportedSkips.every(s => s.name && s.scope === 'main'), true);
}

// The endpoint must surface the field (both in the JSON response AND the saved receipt),
// or the banner reads undefined and silently shows nothing.
t.section('v2.14.20 — /api/import-bank exposes alreadyImported (server.js)');
t.eq('import-bank destructures alreadyImportedSkips from the analyzer',
  /const \{[^}]*alreadyImportedSkips[^}]*\} = analyzeBankRowsServer\(/.test(server), true);
t.eq('response includes alreadyImported count',
  /res\.json\(\{[^}]*alreadyImported:\s*\(alreadyImportedSkips \|\| \[\]\)\.length/.test(server), true);
t.eq('receipt (lastBankSyncImport) includes alreadyImported',
  /alreadyImported:\s*\(alreadyImportedSkips \|\| \[\]\)\.length,\s*\n\s*alreadyImportedTenants:/.test(server), true);


// ════════════════════════════════════════════════════════════════
// v2.14.60 — GET /api/collection-report: the REAL handler, REAL PLANS gate
// ════════════════════════════════════════════════════════════════
{
  const { extractFunctions: xf } = require('./test-lib');
  const src = readSource('server.js');
  const head = "app.get('/api/collection-report', authMiddleware, (req, res) => {";
  const st = src.indexOf(head);
  if (st < 0) { console.error('  ❌ collection-report route not found'); process.exit(1); }
  const body = src.slice(st + head.length, src.indexOf('\n});\n', st));
  const plansSrc = src.match(/const PLANS = \{[\s\S]*?\n\};/)[0];
  const planMod = require('./test-lib').runInSandbox(plansSrc + '\n' + xf(src, ['getPlan', 'planHasFeature']) + 'module.exports={planHasFeature};');
  const d = {
    config: { amount: 230 }, closedMonths: ['2026-07'],
    tenants: [{ id: 1, name: 'א', openingDebt: 0 }],
    paymentHistory: { '1': [{ month: '2026-07', paid: true, amount: 230, paidAmount: 230, type: 'bank' }] },
    sentLog: {}
  };
  function call(plan, query) {
    const g = Object.assign({}, S, {
      planHasFeature: planMod.planHasFeature,
      loadUsers: () => [{ tenantId: 'B', plan }],
      loadTenantData: () => d
    });
    const names = Object.keys(g);
    const fn = new Function(...names, 'req', 'res', body);
    const out = { status: 200 };
    fn(...names.map(n => g[n]), { user: { tenantId: 'B' }, query },
       { status(c) { out.status = c; return this; }, json(o) { out.body = o; } });
    return out;
  }
  t.section('v2.14.60 — /api/collection-report contract');
  const ok = call('basic', { from: '2026-07', to: '2026-07' });
  t.eq('Basic plan → 200', ok.status, 200);
  ['range', 'buildingStart', 'openMonth', 'closedInRange', 'accounts', 'totals', 'monthly', 'members', 'member', 'warnings']
    .forEach(k => t.eq('payload has ' + k, Object.prototype.hasOwnProperty.call(ok.body, k), true));
  ['key', 'label', 'charged', 'paid', 'covered', 'excess', 'gap', 'pct', 'bank', 'manual', 'members', 'payers', 'debtors', 'exempt']
    .forEach(k => t.eq('account row has ' + k, Object.prototype.hasOwnProperty.call(ok.body.accounts[0], k), true));
  ['id', 'name', 'unit', 'suspended', 'charged', 'paid', 'covered', 'excess', 'gap', 'startMonth']
    .forEach(k => t.eq('member row has ' + k, Object.prototype.hasOwnProperty.call(ok.body.members[0], k), true));
  t.eq('July figures: charged 230 paid 230', [ok.body.totals.charged, ok.body.totals.paid], [230, 230]);
  const withM = call('advanced', { from: '2026-07', to: '2026-07', tenantId: '1' });
  ['rows', 'owedNow', 'credit'].forEach(k => t.eq('member detail has ' + k, Object.prototype.hasOwnProperty.call(withM.body.member, k), true));
  t.eq('trial ("all") → 200', call('trial', { from: '2026-07', to: '2026-07' }).status, 200);
  const locked = call('suspended', { from: '2026-07', to: '2026-07' });
  t.eq('plan without collectionReports → 403', locked.status, 403);
  t.eq('403 names the required plan', locked.body.requiredPlan, 'Basic');
  t.eq('bad month format → 400', call('basic', { from: '2026-7', to: '2026-07' }).status, 400);
  t.eq('from > to → 400', call('basic', { from: '2026-08', to: '2026-07' }).status, 400);
  t.eq('month 13 → 400', call('basic', { from: '2026-13', to: '2026-13' }).status, 400);
  const allR = call('basic', { from: '2026-07', to: '2026-07', rows: 'all' });
  t.eq('v2.14.61: rows=all → members carry rows', Array.isArray(allR.body.members[0].rows), true);
  ['month', 'account', 'label', 'charged', 'paid', 'covered', 'gap', 'source', 'status']
    .forEach(k => t.eq('v2.14.61: detail row has ' + k, Object.prototype.hasOwnProperty.call(allR.body.members[0].rows[0], k), true));
  t.eq('v2.14.61: without rows=all → no rows', 'rows' in ok.body.members[0], false);
  t.eq('v2.14.61: rows=anything-else → no rows', 'rows' in call('basic', { from: '2026-07', to: '2026-07', rows: '1' }).body.members[0], false);
  ['openDebt', 'credit'].forEach(k => t.eq('v2.14.63: account row has ' + k, Object.prototype.hasOwnProperty.call(ok.body.accounts[0], k), true));
  ['balanceDebt', 'balanceCredit', 'balanceNet', 'debtors', 'inCredit'].forEach(k => t.eq('v2.14.63: totals has ' + k, Object.prototype.hasOwnProperty.call(ok.body.totals, k), true));
  ['debt', 'credit', 'accounts'].forEach(k => t.eq('v2.14.63: member.balance has ' + k, Object.prototype.hasOwnProperty.call(ok.body.members[0].balance || {}, k), true));
  t.eq('v2.14.63: balance.accounts[0] is main', ok.body.members[0].balance.accounts[0].key, 'main');
  t.eq('route is read-only (no saveTenantData in handler)', /saveTenantData|writeFileSync/.test(body), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.101 — WhatsApp 405: Platform patch + one reconnect chain + stop after
// repeated 405 (1.12.2026: Tal's building logged `closed — code=405` every 1–2s,
// no QR; the page showed 0 tenants because data loaded only on 'ready').
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.101 — WhatsApp 405 (platform patch + reconnect loop)');
  const { extractFunctions: XF, runInSandbox: RS } = require('./test-lib');
  const srv = readSource('server.js');
  const PB = require('./patch-baileys.js');

  // 1. the patch, on a copy of Baileys 6.7.24's getUserAgent / getWebInfo
  const vc6 = [
    "const getUserAgent = (config) => {",
    "    return {",
    "        appVersion: { primary: config.version[0] },",
    "        platform: proto.ClientPayload.UserAgent.Platform.WEB,",
    "        releaseChannel: proto.ClientPayload.UserAgent.ReleaseChannel.RELEASE,",
    "    };",
    "};",
    "const getWebInfo = (config) => {",
    "    let webSubPlatform = proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER;",
    "    return { webSubPlatform };",
    "};", ""].join('\n');
  const r1 = PB.patchPlatformSource(vc6);
  t.eq('patch: 6.7.24 getUserAgent → MACOS', [r1.status, r1.src.includes('UserAgent.Platform.MACOS'), r1.src.includes('UserAgent.Platform.WEB')], ['patched', true, false]);
  t.eq('patch: WEB_BROWSER (webSubPlatform) untouched', r1.src.includes('WebSubPlatform.WEB_BROWSER'), true);
  t.eq('patch: only that one line differs', vc6.split('\n').filter((l, i) => l !== r1.src.split('\n')[i]).length, 1);
  t.eq('patch: idempotent (second run = already, same text)', [PB.patchPlatformSource(r1.src).status, PB.patchPlatformSource(r1.src).src === r1.src], ['already', true]);
  const vc7 = vc6.replace('platform: proto.ClientPayload.UserAgent.Platform.WEB,', "platform: config.browser[1].toLocaleLowerCase().includes('android')\n            ? proto.ClientPayload.UserAgent.Platform.ANDROID\n            : proto.ClientPayload.UserAgent.Platform.WEB,");
  const r7 = PB.patchPlatformSource(vc7);
  t.eq('patch: 7.x ternary form → MACOS, ANDROID kept', [r7.status, r7.src.includes('Platform.ANDROID'), /Platform\.WEB\b/.test(r7.src)], ['patched', true, false]);
  t.eq('patch: unknown file / no getUserAgent / not a string → notfound, unchanged', [PB.patchPlatformSource('const x = 1;').status, PB.patchPlatformSource('const getUserAgent = () => {\n return {};\n};').status, PB.patchPlatformSource(null).status], ['notfound', 'notfound', 'notfound']);
  // applyBaileysPatch on disk (temp dir), never throws
  {
    const fs = require('fs'), os = require('os'), path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-pb-'));
    const f = path.join(dir, 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Utils');
    fs.mkdirSync(f, { recursive: true });
    fs.writeFileSync(path.join(f, 'validate-connection.js'), vc6);
    const logs = [];
    const a = PB.applyBaileysPatch({ dir, log: m => logs.push(m) });
    const b = PB.applyBaileysPatch({ dir, log: m => logs.push(m) });
    t.eq('applyBaileysPatch: patched then already; file on disk has MACOS', [a.status, b.status, fs.readFileSync(path.join(f, 'validate-connection.js'), 'utf8').includes('Platform.MACOS')], ['patched', 'already', true]);
    t.eq('applyBaileysPatch: no Baileys installed → missing, no throw', PB.applyBaileysPatch({ dir: path.join(dir, 'nothing'), log: () => {} }).status, 'missing');
    t.eq('applyBaileysPatch: logs one line per run', logs.length, 2);
  }
  // wiring: patch runs BEFORE Baileys is required; postinstall tolerant
  t.eq('server.js: applyBaileysPatch() before require(@whiskeysockets/baileys), inside try',
    [srv.indexOf("require('./scripts/patch-baileys').applyBaileysPatch()") > 0, srv.indexOf("require('./scripts/patch-baileys').applyBaileysPatch()") < srv.indexOf("} = require('@whiskeysockets/baileys');"), /try \{ BAILEYS_PATCH = require\('\.\/scripts\/patch-baileys'\)/.test(srv)], [true, true, true]);
  const pkg = JSON.parse(readSource('package.json'));
  t.eq('package.json: postinstall runs the patch inside try (a missing file never breaks npm install)', [/patch-baileys/.test(pkg.scripts.postinstall || ''), /try\{/.test(pkg.scripts.postinstall || '')], [true, true]);

  // 2. pure decision
  const D = RS(XF(srv, ['waRejectDecision']) + 'module.exports={D:waRejectDecision};', { WA_REJECT_MAX: 3 }).D;
  t.eq('waRejectDecision: 405 ×1, ×2 → retry; ×3 → stop', [D(405, 0).action, D(405, 1).action, D(405, 2).action, D(405, 2).rejectCount], ['retry', 'retry', 'stop-rejected', 3]);
  t.eq('waRejectDecision: another code resets the count', [D(428, 2).action, D(428, 2).rejectCount, D(0, 5).rejectCount], ['retry', 0, 0]);
  t.eq('WA_REJECT_MAX = 3', /const WA_REJECT_MAX = 3;/.test(srv), true);

  // 3. initWa EXECUTED with a fake Baileys socket + fake timers
  function harness() {
    const timers = []; let nextId = 1;
    const env = {
      WA_MODE: 'server', deletedTenants: new Set(), waClients: {}, WA_SESSIONS_DIR: '/x',
      path: require('path'), fs: { existsSync: () => true, mkdirSync() {}, rmSync() {} },
      pinoLogger: {}, QR_MAX_REFRESHES: 4, QR_IDLE_TIMEOUT_MS: 90000, WA_REJECT_MAX: 3,
      DisconnectReason: { loggedOut: 401 },
      Boom: class Boom { constructor(code) { this.output = { statusCode: code }; } },
      qrcode: { toDataURL: async q => 'data:' + q },
      loadUsers: () => [], saveUsers() {}, restartWa() {}, closeIdleQr() {},
      useMultiFileAuthState: async () => ({ state: {}, saveCreds() {} }),
      fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 1] }),
      sockets: [],
      makeWASocket() { const h = {}; const s = { ev: { on(e, f) { h[e] = f; } }, emit: (e, u) => h[e] && h[e](u), user: { id: '972500000000:1@s' } }; env.sockets.push(s); return s; },
      setTimeout(fn, ms) { const id = nextId++; timers.push({ id, fn, ms }); return id; },
      clearTimeout(id) { const i = timers.findIndex(x => x.id === id); if (i >= 0) timers.splice(i, 1); },
      Date, Map, Set, Promise, console: { log() {}, error() {}, warn() {} }
    };
    const code = XF(srv, ['getWa', 'stopQrWatch', 'scheduleWaReconnect', 'waRejectDecision', 'initWa']) + 'module.exports={initWa, getWa};';
    const M = RS(code, env);
    return { env, M, timers, fire: async () => { const tt = timers.splice(0); for (const x of tt) await x.fn(); await new Promise(r => setImmediate(r)); } };
  }
  const flush = () => new Promise(r => setImmediate(r));
  {
    const H = harness();
    await_(async () => {
      await H.M.initWa('b1');
      const wa = H.M.getWa('b1');
      t.eq('initWa: one socket, initPending cleared once the socket exists', [H.env.sockets.length, wa.initPending], [1, false]);
      // close 405 → ONE reconnect timer (5s)
      wa.client = H.env.sockets[0];
      await H.env.sockets[0].emit('connection.update', { connection: 'close', lastDisconnect: { error: new H.env.Boom(405) } });
      t.eq('405 #1 → one reconnect timer of 5s, not stopped', [H.timers.length, H.timers[0] && H.timers[0].ms, wa.connectError || null, wa.rejectCount], [1, 5000, null, 1]);
      // a click / boot reconnect while the timer is pending must not start a 2nd chain
      await H.M.initWa('b1');
      t.eq('initWa during a pending reconnect supersedes it (still ONE chain: 2 sockets total, 0 timers)', [H.env.sockets.length, H.timers.length], [2, 0]);
      await H.env.sockets[1].emit('connection.update', { connection: 'close', lastDisconnect: { error: new H.env.Boom(405) } });
      t.eq('405 #2 → one timer', [H.timers.length, wa.rejectCount], [1, 2]);
      await H.fire();
      t.eq('timer fires → socket #3', H.env.sockets.length, 3);
      await H.env.sockets[2].emit('connection.update', { connection: 'close', lastDisconnect: { error: new H.env.Boom(405) } });
      t.eq('405 #3 → STOP: no timer, connectError rejected, status disconnected', [H.timers.length, wa.connectError, wa.status], [0, 'rejected', 'disconnected']);
    });
  }
  {
    const H = harness();
    await_(async () => {
      const p1 = H.M.initWa('b2'); const p2 = H.M.initWa('b2'); await p1; await p2;
      t.eq('two initWa calls at once → ONE socket (initPending guard)', H.env.sockets.length, 1);
      const wa = H.M.getWa('b2'); wa.rejectCount = 2;
      await H.env.sockets[0].emit('connection.update', { qr: 'Q' });
      t.eq('a QR resets the 405 count + error', [wa.rejectCount, wa.connectError, wa.status], [0, null, 'qr']);
      wa.rejectCount = 2; wa.connectError = 'rejected';
      await H.env.sockets[0].emit('connection.update', { connection: 'open' });
      t.eq('open resets the 405 count + error', [wa.rejectCount, wa.connectError, wa.status], [0, null, 'ready']);
    });
  }
  {
    const H = harness();
    await_(async () => {
      await H.M.initWa('b3'); const wa = H.M.getWa('b3');
      await H.env.sockets[0].emit('connection.update', { connection: 'close', lastDisconnect: { error: new H.env.Boom(428) } });
      await H.env.sockets[0].emit('connection.update', { connection: 'close', lastDisconnect: { error: new H.env.Boom(428) } });
      t.eq('network drop (428) twice → still ONE pending timer, never stopped', [H.timers.length, wa.connectError || null], [1, null]);
      const H2 = harness(); H2.M.getWa('b4').initPending = Date.now() - 61000;
      await H2.M.initWa('b4');
      t.eq('a start older than 60s is treated as hung → a new start runs', H2.env.sockets.length, 1);
    });
  }
  // routes
  const st = (srv.match(/app\.get\('\/api\/status'[\s\S]*?\n\}\);/) || [''])[0];
  t.eq('/api/status ships connectError', /connectError:\s+wa\.connectError \|\| null/.test(st), true);
  const wi = (srv.match(/app\.post\('\/api\/wa\/init'[\s\S]*?\n\}\);/) || [''])[0];
  t.eq('/api/wa/init: no start while one is pending; a click clears the stop state', [/!\(wa\.initPending && Date\.now\(\) - wa\.initPending < 60000\) && !wa\.reconnectTimer/.test(wi), /wa\.rejectCount = 0; wa\.connectError = null;/.test(wi)], [true, true]);
  const rbw2 = (srv.match(/function resetBuildingWa\(tenantId\)[\s\S]*?\n\}/) || [''])[0];
  t.eq('resetBuildingWa: cancels the pending reconnect + clears the stop state', [/clearTimeout\(wa\.reconnectTimer\)/.test(rbw2), /wa\.connectError = null/.test(rbw2)], [true, true]);
  const iw = XF(srv, ['initWa']);
  t.eq('initWa: no raw setTimeout(() => initWa(...)) left in the close handler', /setTimeout\(\(\) => initWa\(tenantId\), 5000\)/.test(iw), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.118 — WhatsApp groups: REAL functions + REAL routes, fake socket, TWO buildings
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.118 — WhatsApp groups (EXECUTED routes, per building)');
  const srv = readSource('server.js');
  const { extractFunctions: XG } = require('./test-lib');
  const route = (verb, p) => { const a = srv.indexOf(`app.${verb}('${p}'`); if (a < 0) throw new Error('route missing ' + p); return srv.slice(a, srv.indexOf('\n});', a) + 4); };
  const mk = () => {
    const env = { db: { A: { tenants: [1] }, B: { tenants: [2] } }, wa: {}, sent: [], meta: {}, fetches: 0, saves: [], failMeta: null };
    const sock = tid => ({ user: { id: '972501:7@s.whatsapp.net', lid: '999:7@lid' },
      groupFetchAllParticipating: async () => { env.fetches++; return env.meta[tid]; },
      groupMetadata: async id => { if (env.failMeta) throw new Error(env.failMeta); return env.meta[tid][id]; },
      sendMessage: async (jid, m) => { env.sent.push([tid, jid, m.text]); return { key: { id: 'k' + env.sent.length }, message: { conversation: m.text } }; } });
    const G = (id, subject, o) => Object.assign({ id, subject, size: 3, participants: [{ id: '999@lid', lid: '999@lid', admin: null }, { id: '888@lid', admin: 'admin' }] }, o);
    ['A', 'B'].forEach(tid => { env.wa[tid] = { status: 'ready', phone: 'p' + tid, client: sock(tid), msgStore: new Map(), deliveries: new Map() }; });
    // the SAME WhatsApp number may serve both buildings → it sees the same groups in both
    const shared = { 'a-1@g.us': G('a-1@g.us', 'מבצע דני 11'), '2@g.us': G('2@g.us', 'אבנים'), 'c@g.us': G('c@g.us', 'קהילה', { isCommunity: true }), 'ro@g.us': G('ro@g.us', 'עדכונים', { announce: true }) };
    env.meta.A = shared; env.meta.B = shared;
    const routes = {};
    const app = {}; ['get', 'post'].forEach(v => { app[v] = (p, ...h) => { routes[v + ' ' + p] = h[h.length - 1]; }; });
    const deps = { app, authMiddleware: null, getLabels: c => (c.lab || { persons: 'דיירים', body: 'ועד הבית' }), WA_MODE: 'server', WA_MSG_STORE_MAX: 500, WA_GROUPS_CACHE_MS: 120000, getWa: x => env.wa[x],
      loadTenantData: x => JSON.parse(JSON.stringify(env.db[x])), saveTenantData: (x, p) => { env.saves.push([x, Object.keys(p)]); Object.assign(env.db[x], p); },
      loadMeetings: x => x === 'A' ? [{ id: 'm1', date: '1.12', type: 'רגילה', protocol: 'פרוט', decisions: [{ text: 'לצבוע', assignee: 'דן' }] }] : [] };
    const code = XG(srv, ['waGroupView', 'waGroupClient', 'waGroupError', 'listWaGroups', 'planWaGroups', 'sendWaGroupMsg', 'meetingSummaryText'])
      + ['get /api/wa/groups', 'post /api/wa/groups', 'post /api/send-group', 'post /api/meetings/:id/send-group'].map(r => route(...r.split(' '))).join('\n')
      + '\nreturn { waGroupView, meetingSummaryText };';
    const F = new Function(...Object.keys(deps), code)(...Object.values(deps));
    const call = async (r, tid, body, params) => { let out; const res = { json: o => { out = o; }, status: () => res }; await routes[r]({ user: { tenantId: tid }, body, params }, res); return out; };
    return { env, F, call };
  };
  await118(async () => {
    const { env, F, call } = mk();
    const L = await call('get /api/wa/groups', 'A');
    t.eq('list: sorted, community parent skipped, admins-only marked, no members leaked', [L.groups.map(g => [g.name, g.canSend]), Object.keys(L.groups[0])],
      [[['אבנים', true], ['מבצע דני 11', true], ['עדכונים', false]], ['id', 'name', 'size', 'canSend']]);
    await call('get /api/wa/groups', 'A');
    t.eq('second load within 2 minutes → cached (no second WhatsApp query)', env.fetches, 1);
    t.eq('nothing is saved by loading', env.saves, []);
    const sv = await call('post /api/wa/groups', 'A', { ids: ['a-1@g.us', '2@g.us', '2@g.us', 'x@g.us'], groups: [{ id: 'a-1@g.us', name: 'HACK' }] });
    t.eq('save: several groups, name/size from WhatsApp, duplicate + unknown dropped', [sv.waGroups, sv.dropped], [[{ id: 'a-1@g.us', name: 'מבצע דני 11', size: 3 }, { id: '2@g.us', name: 'אבנים', size: 3 }], 1]);
    t.eq('save writes ONLY waGroups of THIS building', [env.saves, env.db.B], [[['A', ['waGroups']]], { tenants: [2] }]);

    // isolation between buildings
    const b1 = await call('post /api/send-group', 'B', { groupId: 'a-1@g.us', message: 'x' });
    t.eq('building B cannot send to a group of building A (even on the same WhatsApp number)', [b1.ok, /לא מוגדרת לבניין/.test(b1.error), env.sent.length], [false, true, 0]);
    await call('post /api/wa/groups', 'B', { ids: ['2@g.us'] });
    t.eq('each building keeps its own list', [env.db.A.waGroups.map(g => g.id), env.db.B.waGroups.map(g => g.id)], [['a-1@g.us', '2@g.us'], ['2@g.us']]);
    const strip = srv.match(/if \(req\.body && 'waGroups' in req\.body\) delete req\.body\.waGroups;/);
    const req = { body: { tenants: [], waGroups: [{ id: 'a-1@g.us' }] } }; new Function('req', strip ? strip[0] : '')(req);
    t.eq('POST /api/data (page save / backup restored into another building) never carries groups', [req.body, srv.indexOf("'waGroups' in req.body") > srv.indexOf("app.post('/api/data'")], [{ tenants: [] }, true]);

    const ok = await call('post /api/send-group', 'A', { groupId: 'a-1@g.us', message: 'שלום' });
    t.eq('send: one message, to the group jid, through THIS building', [ok, env.sent], [{ ok: true }, [['A', 'a-1@g.us', 'שלום']]]);
    t.eq('…kept for a retry, NOT in delivery tracking (no false "suspect" banner)', [env.wa.A.msgStore.size, env.wa.A.deliveries.size], [1, 0]);
    const lk = await call('post /api/send-group', 'A', { groupId: 'a-1@g.us', message: 'https://x/tenant-portal.html?token=abc' });
    t.eq('a personal portal link is refused', [lk.ok, /קישור אישי/.test(lk.error), env.sent.length], [false, true, 1]);

    const ms = await call('post /api/meetings/:id/send-group', 'A', { groupId: 'a-1@g.us' }, { id: 'm1' });
    const txt = env.sent[1][2];
    t.eq('meeting → protocol + decisions, no link', [ms.ok, txt.includes('פרוט'), txt.includes('1. לצבוע — דן'), /https?:|token=/.test(txt)], [true, true, true, false]);
    t.eq('…does not start the personal 5-day reminder (summarySentAt untouched)', /summarySentAt\s*=/.test(route('post', '/api/meetings/:id/send-group')), false);
    t.eq('personal summary text unchanged', F.meetingSummaryText({ date: 'D', type: 'T', protocol: 'P', decisions: [{ text: 'א', dueDate: '1.1' }] }, 'LINK'),
      '📋 סיכום אסיפת דיירים\nתאריך: D\nסוג: T\n\n📝 פרוטוקול:\nP\n\n✅ החלטות:\n1. א (יעד: 1.1)\n\n🔗 לאישור קריאה:\nLINK\n\nבברכה, ועד הבית');

    env.meta.A['a-1@g.us'].announce = true;
    const ro = await call('post /api/send-group', 'A', { groupId: 'a-1@g.us', message: 'x' });
    t.eq('group turned admins-only → refused with a clear reason, not a silent "sent"', [/רק מנהלים/.test(ro.error), env.sent.length], [true, 2]);
    env.meta.A['a-1@g.us'].participants[0].admin = 'admin';
    t.eq('…our number is an admin → sent', (await call('post /api/send-group', 'A', { groupId: 'a-1@g.us', message: 'x' })).ok, true);
    env.failMeta = 'forbidden';
    t.eq('no longer a member → Hebrew error', (await call('post /api/send-group', 'A', { groupId: 'a-1@g.us', message: 'x' })).error, 'המספר המחובר אינו חבר בקבוצה (או שהקבוצה נמחקה)');

    env.wa.A.status = 'disconnected';
    t.eq('WhatsApp down: load + send refused', [/מנותק/.test((await call('get /api/wa/groups', 'A')).error), /מנותק/.test((await call('post /api/send-group', 'A', { groupId: '2@g.us', message: 'x' })).error)], [true, true]);
    t.eq('…removing a saved group still works; adding is refused', [(await call('post /api/wa/groups', 'A', { ids: ['2@g.us'] })).waGroups.length, (await call('post /api/wa/groups', 'A', { ids: ['2@g.us', 'ro@g.us'] })).ok, env.db.A.waGroups.length], [1, false, 1]);
    env.wa.B.phone = 'other'; const f0 = env.fetches; await call('get /api/wa/groups', 'B');
    t.eq('number replaced → the cached list of the old number is not used', env.fetches, f0 + 1);
    t.eq('group sends write no payment stores', /sentLog|paymentHistory|recordPayment/.test(route('post', '/api/send-group')), false);
  });
  function await118(fn) { __waRuns.push(fn()); }
}

Promise.all(__waRuns).then(() => process.exit(t.done() ? 1 : 0), e => { console.error(e); process.exit(1); });
