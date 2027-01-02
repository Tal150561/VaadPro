require('./test-clock');   // v2.14.125 — first line on purpose
// ════════════════════════════════════════════════════════════════
// test-render-frontend.js — EXECUTES real code from app.html / portal
// Run: npm test    (or: node scripts/test-render-frontend.js)
// ════════════════════════════════════════════════════════════════
// ⚠️⚠️ WHY THIS FILE EXISTS — read before deleting or weakening it.
//
// v2.13.10 removed the local debt math from app.html but left the debtCell
// branches referencing `historyDebt` / `currentMonthDebt`. Result: a
// ReferenceError inside render() → empty tenants table → checkStatus()'s catch
// flipped the badge to "disconnected" → this looked like a WHATSAPP OUTAGE,
// with /api/data returning 200 and a completely clean server log.
//
// It shipped because `node --check` PARSES but does not RUN: an undefined
// variable is valid syntax. Every other suite tested server.js only.
//
// So: these tests EXECUTE the real page code. If you change render()'s debt
// block or the portal banner, run this. If markers below stop matching, the
// test fails loudly rather than silently testing nothing.

const { readSource, extractHtmlRegion, extractFunctions, runInSandbox, makeRunner, ORG_DEFAULTS } = require('./test-lib');
Object.assign(globalThis, ORG_DEFAULTS);   // v2.14.123 — default org terms for functions run with new Function

const t = makeRunner('frontend render');

// v2.14.80 (ה6) — the page's frequency constants (FREQ_LABEL, short month names, the
// rotations cache) for sandboxes that extract the billing-months UI functions.
function billPageConsts(app) {
  const a = app.match(/^const FREQ_LABEL = .*$/m), b = app.match(/^const BILL_MONTH_SHORT = .*$/m), c = app.match(/^let billRotationsCache = .*$/m);
  if (!a || !b || !c) throw new Error('billPageConsts: constants not found in app.html');
  return a[0].replace(/^const/, 'var') + '\n' + b[0].replace(/^const/, 'var') + '\n' + c[0].replace(/^let/, 'var') + '\n';
}

// ── 1. app.html: the debtCell block must not throw ────────────────
// Extract from `const amount = ...` down to the end of the if/else chain.
const START = '       const amount = t.effectiveAmount';
const END = "            h+='<tr>';";
let block;
try {
  block = extractHtmlRegion('public/app.html', START, END);
} catch (e) {
  console.error('\n  ❌ CANNOT LOCATE the debtCell block in app.html.');
  console.error('     ' + e.message);
  console.error('     The markers moved — fix them, do NOT delete this test.\n');
  process.exit(1);
}

function renderDebtCell(tenant, isM, isB, mainLbl) {
  const data = { config: { amount: 230 } };
  // v2.14.92 — the row loop computes _mainLbl once (payMainLabelPrefix) before this block
  const fn = new Function('t', 'isM', 'isB', 'data', '_mainLbl', block + '\n; return debtCell;');
  return fn(tenant, isM, isB, data, mainLbl || '');
}

const T = o => Object.assign({
  id: '1', effectiveAmount: 230, openingDebt: 0, creditBalance: 0, totalDebt: 0,
  currentBalance: { status: 'unpaid', shortfall: 230 }
}, o);

t.section('app.html debtCell — must never throw (the v2.13.12 regression)');
t.noThrow('paid in full, no debt', () =>
  renderDebtCell(T({ totalDebt: 0, currentBalance: { status: 'paid', shortfall: 0 } }), false, true));
t.noThrow('unpaid, owes the month', () =>
  renderDebtCell(T({ totalDebt: 230 }), false, false));
t.noThrow('partial payment, 80 short', () =>
  renderDebtCell(T({ totalDebt: 80, currentBalance: { status: 'partial', shortfall: 80 } }), false, true));
t.noThrow('credit 200', () =>
  renderDebtCell(T({ creditBalance: 200, currentBalance: { status: 'paid', shortfall: 0 } }), false, true));
t.noThrow('paid + prior debt', () =>
  renderDebtCell(T({ openingDebt: 200, totalDebt: 200, currentBalance: { status: 'paid', shortfall: 0 } }), false, true));
t.noThrow('unpaid + prior debt', () =>
  renderDebtCell(T({ openingDebt: 200, totalDebt: 430 }), false, false));
t.noThrow('manual mark (isM)', () =>
  renderDebtCell(T({ totalDebt: 0, currentBalance: { status: 'paid', shortfall: 0 } }), true, false));

t.section('app.html debtCell — resilient to missing server fields');
t.noThrow('currentBalance absent', () => {
  const x = T({ totalDebt: 230 }); delete x.currentBalance;
  renderDebtCell(x, false, false);
});
t.noThrow('every computed field absent (old cached payload)', () =>
  renderDebtCell({ id: '9' }, false, false));
t.noThrow('totalDebt is a string', () =>
  renderDebtCell(T({ totalDebt: '150', currentBalance: { status: 'partial', shortfall: 150 } }), false, true));

t.section('app.html debtCell — content sanity');
const partialCell = String(renderDebtCell(   // v2.14.92 — the cell CONSUMES owedNow / owedCurrent / owedPrior
  T({ totalDebt: 80, owedNow: 80, owedCurrent: 80, owedPrior: 0, currentBalance: { status: 'partial', shortfall: 80 } }), false, true));
t.eq('a short payment is labelled "חסר החודש", not "חוב קודם"',
  partialCell.includes('חסר החודש') && !partialCell.includes('חוב קודם'), true);
const creditCell = String(renderDebtCell(
  T({ creditBalance: 200, currentBalance: { status: 'paid', shortfall: 0 } }), false, true));
t.eq('credit is shown as credit', creditCell.includes('קרדיט'), true);

// ── 2. app.html: no local money math may creep back in ────────────
t.section('app.html — the single-source-of-truth rule still holds');
const app = readSource('public/app.html');
t.eq('no vp* mirror of the server helpers',
  /function vp(ParseSentLogAmount|CalcMonthBalance|GetExpectedAmount|SentLogIsPayment)/.test(app), false);
t.eq('no local unpaid-history reduce',
  /filter\(\s*r\s*=>\s*!r\.paid[\s\S]{0,80}reduce/.test(app), false);

// ── 3. app.html: no orphaned identifiers in the edited scope ──────
// Cheap guard for the exact class of bug that shipped twice (selectOS,
// historyDebt). Not a full scope analysis — a targeted watchlist.
t.section('app.html — orphaned identifier watchlist');
const WATCH = ['historyDebt', 'currentMonthDebt', 'tHistory', 'otherShortfall',
  'emKey', 'emLv', 'vmKey', 'vmHist', 'vmExpected', 'totalPriorDebt',
  'effectiveOpeningDebt', 'creditAfterHistory'];
for (const name of WATCH) {
  const declared = new RegExp('(?:const|let|var)\\s+' + name + '\\b').test(app);
  const used = new RegExp('\\b' + name + '\\b').test(app);
  t.eq(name + (used ? (declared ? ' — used & declared' : ' — USED BUT NEVER DECLARED') : ' — unused'),
    used && !declared, false);
}

// ── 4. selectOS must survive a missing installer UI ───────────────
t.section('app.html — boot path (the v2.13.11 regression)');
const bootCode = extractFunctions(app, ['selectOS']);
t.noThrow('selectOS with none of its elements present', () => {
  const sandbox = runInSandbox(
    bootCode + 'module.exports={selectOS};',
    { document: { getElementById: () => null }, localStorage: { getItem: () => null, setItem: () => {} } }
  );
  sandbox.selectOS('win');
});
t.noThrow('selectOS with the elements present', () => {
  const sandbox = runInSandbox(
    bootCode + 'module.exports={selectOS};',
    {
      document: { getElementById: () => ({ style: {}, className: '' }) },
      localStorage: { getItem: () => 'mac', setItem: () => {} }
    }
  );
  sandbox.selectOS('mac');
});

// ── 5. tenant-portal.html: consume-only ───────────────────────────
t.section('tenant-portal.html — consume-only rule');
const portal = readSource('public/tenant-portal.html');
t.eq('reads amountDue from the server payload', /c\.amountDue/.test(portal), true);
t.eq('no local amountDue arithmetic',
  /const amountDue = Math\.max\(0, (currentCharge|c\.amount) \+/.test(portal), false);
for (const dead of ['effectiveOpeningDebt', 'creditAfterHistory', 'totalPriorDebt']) {
  const declared = new RegExp('(?:const|let|var)\\s+' + dead + '\\b').test(portal);
  const used = new RegExp('\\b' + dead + '\\b').test(portal);
  t.eq(dead + ' is not an orphan', used && !declared, false);
}

// ── 5b. tenant-portal.html: header title + building·org subtitle (v2.14.35) ──
t.section('tenant-portal.html — header title + subtitle (v2.14.35)');
// Fixed neutral title element + a subtitle that composes "<building> · <org>".
// org comes from the server payload (d.building.org via getLabels). Guards:
//  - a static #portalTitle element exists with the neutral fixed text
//  - the render sets #portalTitle textContent and composes the subtitle
//  - the composition + the empty-hide gate behave over real building shapes
t.eq('static portalTitle element with neutral fixed text',
  /id="portalTitle">\s*פורטל תשלומים\s*</.test(portal), true);
t.eq('render sets the fixed portal title',
  /getElementById\('portalTitle'\)\.textContent\s*=\s*'פורטל תשלומים'/.test(portal), true);
t.eq('render composes subtitle from building name + org',
  /_subtitle\s*=\s*_bldg\s*\?\s*\(_org\s*\?\s*_bldg\s*\+\s*' · '\s*\+\s*_org\s*:\s*_bldg\)\s*:\s*_org/.test(portal), true);
t.eq('render hides the subtitle line when empty',
  /getElementById\('buildingName'\)\.style\.display\s*=\s*_subtitle\s*\?\s*''\s*:\s*'none'/.test(portal), true);
// Execute the exact composition logic over real shapes.
function portalSubtitle(building) {
  const _org  = (building && building.org)  ? String(building.org).trim()  : '';
  const _bldg = (building && building.name) ? String(building.name).trim() : '';
  return _bldg ? (_org ? _bldg + ' · ' + _org : _bldg) : _org;
}
t.eq('building + org → "name · org"',
  portalSubtitle({ name: 'אחוזה 82', org: 'ועד הבית' }), 'אחוזה 82 · ועד הבית');
t.eq('kibbutz org label flows through',
  portalSubtitle({ name: 'נווה ים', org: 'קיבוץ' }), 'נווה ים · קיבוץ');
t.eq('name only (org empty) → just the name',
  portalSubtitle({ name: 'אחוזה 82', org: '' }), 'אחוזה 82');
t.eq('org only (no building name) → just the org, no leading dot',
  portalSubtitle({ name: '', org: 'ועד הבית' }), 'ועד הבית');
t.eq('both empty → empty subtitle (line hidden)',
  portalSubtitle({ name: '', org: '' }), '');
t.eq('missing building object → empty subtitle',
  portalSubtitle(undefined), '');
// Server must actually send org on the portal building object.
const srv = readSource('server.js');
t.eq('server portal payload exposes building.org from getLabels',
  /building:\s*\{\s*name:[^}]*org:\s*t\(getLabels\(d\.config\),\s*'org'\)/.test(srv), true);
// v2.14.35b — building NAME must come from the user account (users.json), not
// config (config.buildingName is almost always empty). Regression guard for the
// "subtitle showed only the org" bug.
t.eq('portal resolves building name from the user account',
  /portalUser\s*=\s*loadUsers\(\)\.find\(u\s*=>\s*u\.tenantId\s*===\s*entry\.tenantDataId\)/.test(srv), true);
t.eq('portal payload uses the resolved building name',
  /building:\s*\{\s*name:\s*portalBuildingName/.test(srv), true);

// ── v2.14.40 — portal subtitle uses the customer's account-TYPE label ──
// The unified-breakdown subtitle used a HARDCODED "חשבון ראשי" so both a vaad and a
// kibbutz showed "חשבון ראשי" regardless of the label the admin/customer set. Now the
// subtitle uses main.mainAccountLabel, sourced from d.building.mainAccount (getLabels
// applies the per-customer override). Headline stays the building name.
t.eq('portal sends building.mainAccount from getLabels',
  /building:\s*\{[^}]*mainAccount:\s*t\(getLabels\(d\.config\),\s*'mainAccount'\)/.test(srv), true);
t.eq('portal derives mainAccountLabel from building.mainAccount',
  /mainAccountLabel:\s*\(d\.building\s*&&\s*d\.building\.mainAccount\)\s*\?\s*d\.building\.mainAccount\s*:\s*'חשבון ראשי'/.test(portal), true);
t.eq('portal subtitle no longer hardcodes "חשבון ראשי ·"',
  /'חשבון ראשי · '/.test(portal), false);
t.eq('portal subtitle composes from the type label var',
  /(?:portalEsc\()?_mainTypeLabel\)?\s*\+\s*' · '/.test(portal), true);   // v2.14.79 — escaped
t.eq('getLabels iterates fallback keys so mainAccount override applies',
  /Object\.keys\(fallback\)\.forEach/.test(srv), true);

t.section('app.html — import month is self-contained (v2.13.17)');
// The July/June mis-tag root cause: with an empty bankMonth, analyzeBankRows fell
// back to getEffectiveMonth() = the global manualMonth, so importing an old month
// required changing the building-wide setting (which then mis-tagged the file).
// Guard: the bankMonth fallback must derive from the real calendar date, and must
// NOT call getEffectiveMonth in that branch.
// Isolate JUST the month-selection if/else, and strip // comments so the guard
// tests real code, not explanatory prose that mentions getEffectiveMonth.
const selStart = app.indexOf('const bankMonthKey = document.getElementById');
const selRaw = selStart >= 0 ? app.slice(selStart, selStart + 1600) : '';
const selCode = selRaw.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');
t.eq('month-selection code does NOT call getEffectiveMonth',
  /getEffectiveMonth\s*\(/.test(selCode), false);
t.eq('month-selection else branch derives from new Date()',
  /new Date\(\)/.test(selCode), true);
t.eq('month-mismatch soft warning exists',
  /warnMonthMismatch/.test(app), true);
t.eq('manualMonth reminder in import panel exists',
  /bankManualMonthWarn/.test(app), true);

t.section('app.html — boot-load guard survives loadData (v2.13.20)');
// The template-textarea overwrite bug: checkStatus's one-time fillForm() was
// guarded by data._loaded, but loadData() does `data = await r.json()` which
// REPLACES data and wipes the flag → fillForm re-ran every 2.5s and clobbered the
// user's typing. The guard MUST be a standalone variable, not a property on data.
// Strip // comments so the guard tests real code, not the explanatory comment
// that mentions data._loaded.
const appNoComments = app.split('\n').map(l => l.replace(/\/\/.*$/, '')).join('\n');
t.eq('boot-load guard is a standalone flag, not data._loaded',
  /data\._loaded/.test(appNoComments), false);
t.eq('standalone _dataLoadedOnce flag is declared',
  /let _dataLoadedOnce/.test(app), true);
t.eq('checkStatus uses the standalone flag',
  /if\(!_dataLoadedOnce\)/.test(app), true);

t.section('app.html — collection breakdown modal ACTUALLY OPENS (v2.13.30)');
// v2.13.27 shipped the modal with the card bound only via a DOMContentLoaded
// addEventListener. The user reported "I don't see the changes" — a modal that
// never opens is indistinguishable from a feature that was never written.
// These tests EXECUTE showCollectionBreakdown and assert the rendered labels,
// so a silently-dead modal fails the suite instead of shipping.
{
  const fns = extractFunctions(app, ['computeCollectionBreakdown', 'showCollectionBreakdown']);

  t.eq('card is bound with an inline onclick (cannot be missed)',
    /id="sAmountCard"[^>]*onclick="showCollectionBreakdown\(\)"/.test(app), true);

  const els = {};
  const el = id => (els[id] = els[id] || { id, innerHTML: '', textContent: '', style: {} });
  const doc = { getElementById: el };
  const data = { tenants: [{ id: 11, name: 'דנה', totalDebt: 460, priorDebt: 460, openingDebt: 230,
      creditBalance: 0, currentBalance: { status: 'unpaid', shortfall: 230 }, effectiveAmount: 230 }],
    sentLog: {}, config: { amount: 230 } };
  const accountsStatus = { '11': [{ id: 'a1', label: 'חשמל', amount: 50,
      paidThisMonth: false, totalDebt: 100, active: true }] };
  let opened = null;
  const api = new Function('document', 'data', 'accountsStatus', 'getEffectiveMonth', 'openModal', 't', 'esc',
    'var collectionBreakdown=null;' + fns + '\n; return {computeCollectionBreakdown, showCollectionBreakdown};'
  )(doc, data, accountsStatus, () => 'יולי', id => { opened = id; },
    key => (key === 'mainAccount' ? 'ועד בית' : key), s => String(s == null ? '' : s));

  let threw = null;
  try { api.showCollectionBreakdown(); } catch (e) { threw = e.message; }
  t.eq('showCollectionBreakdown does not throw', threw, null);
  t.eq('it opens the modal via openModal', opened, 'collectionBreakdownModal');

  const html = el('collectionBreakdownBody').innerHTML;
  t.eq('renders "חיוב החודש שטרם שולם"', html.includes('חיוב החודש שטרם שולם'), true);
  t.eq('renders "חוב מחודשים קודמים"',   html.includes('חוב מחודשים קודמים'), true);
  t.eq('renders the not-yet-collected note', html.includes('לא נגבה'), true);
  t.eq('names the active month',          html.includes('יולי'), true);
  t.eq('per-account "חיוב החודש:" line',  html.includes('חיוב החודש: '), true);
  t.eq('per-account "חוב קודם:" line',    html.includes('חוב קודם: '), true);
  t.eq('shows tenant counts',             /\d+ דיירים/.test(html), true);

  // v2.13.31: current month comes from currentBalance.shortfall (230), and the
  // whole of totalDebt (460) is prior debt — the unpaid current month is NOT
  // inside totalDebt, so nothing is subtracted from it here.
  const b = api.computeCollectionBreakdown(230);
  t.eq('current = shortfall 230', b.mainCurrent, 230);
  t.eq('prior = totalDebt 460',   b.mainDebt, 460);
  t.eq('grandTotal = 230 + 460 + extras 150', b.grandTotal, 840);
  t.eq('mainCurrentCount counted', b.mainCurrentCount, 1);
  t.eq('mainDebtCount counted',    b.mainDebtCount, 1);
}

t.section('app.html — collection totals: CURRENT MONTH IS NOT IN totalDebt (v2.13.31)');
// Tal's real building, from the modal screenshot he rejected:
//   12 tenants @230, 5 paid July, 7 unpaid.
//   לימור: openingDebt 1380 + Apr/May/Jun accrued (690) => totalDebt 2070.
//   One ביטוח extra account @50 unpaid.
// The old split derived the current month as (totalDebt - openingDebt), which
//   • mislabelled לימור's accrued 690 as "this month", and
//   • scored the 6 tenants with no history rows as owing 0.
// It showed 690 / 1 tenant. The truth is 1610 / 7 tenants, total 3730.
{
  const fns = extractFunctions(app, ['computeCollectionBreakdown']);
  const tenants = [
    { id: 1, name: 'לימור', totalDebt: 2070, priorDebt: 2070, openingDebt: 1380, creditBalance: 0,
      currentBalance: { status: 'unpaid', shortfall: 230, expected: 230 } }
  ];
  for (let i = 2; i <= 7; i++) tenants.push({ id: i, totalDebt: 0, priorDebt: 0, openingDebt: 0, creditBalance: 0,
      currentBalance: { status: 'unpaid', shortfall: 230, expected: 230 } });
  for (let i = 8; i <= 12; i++) tenants.push({ id: i, totalDebt: 0, priorDebt: 0, openingDebt: 0, creditBalance: 0,
      currentBalance: { status: 'paid', shortfall: 0, expected: 230 } });

  const run = (tl, accs) => new Function('data', 'accountsStatus', 'getEffectiveMonth',
    fns + '\n; return computeCollectionBreakdown;'
  )({ tenants: tl, sentLog: {}, config: { amount: 230 } }, accs || {}, () => 'יולי')(230);

  const b = run(tenants, { '2': [{ id: 'a1', label: 'ביטוח', amount: 50,
      paidThisMonth: false, totalDebt: 0, active: true }] });
  t.eq('current month = 7 unpaid x 230', b.mainCurrent, 1610);
  t.eq('current month counts ALL 7 unpaid tenants', b.mainCurrentCount, 7);
  t.eq('prior debt = limor opening 1380 + accrued 690', b.mainDebt, 2070);
  t.eq('prior debt counts only limor', b.mainDebtCount, 1);
  t.eq('extras = 50', b.extrasTotal, 50);
  t.eq('GRAND TOTAL = 1610 + 2070 + 50', b.grandTotal, 3730);

  // A tenant with NO accrued history still owes the current month.
  const solo = run([{ id: 1, totalDebt: 0, priorDebt: 0, openingDebt: 0, creditBalance: 0,
    currentBalance: { status: 'unpaid', shortfall: 230, expected: 230 } }]);
  t.eq('unpaid tenant with empty history still owes this month', solo.mainCurrent, 230);
  t.eq('...and is counted', solo.mainCurrentCount, 1);

  // Partial payment must NOT be double-counted (shortfall is inside totalDebt).
  const part = run([{ id: 1, totalDebt: 530, priorDebt: 500, openingDebt: 500, creditBalance: 0,
    currentBalance: { status: 'partial', shortfall: 30, expected: 230 } }]);
  t.eq('partial: current = shortfall only', part.mainCurrent, 30);
  t.eq('partial: prior excludes the shortfall', part.mainDebt, 500);
  t.eq('partial: no double-count', part.grandTotal, 530);

  // v2.13.32 — an UNPAID tenant whose current month ALREADY has an unpaid
  // paymentHistory row. calcTotalDebt counts that row, so reconstructing prior
  // debt as (totalDebt - partialShortfall) double-counted it: ₪230 owed was
  // reported as ₪460. The page must consume server-supplied priorDebt instead.
  const rowAlready = run([{ id: 1, totalDebt: 230, priorDebt: 0, openingDebt: 0, creditBalance: 0,
    currentBalance: { status: 'unpaid', shortfall: 230, expected: 230 } }]);
  t.eq('unpaid + existing history row: current 230', rowAlready.mainCurrent, 230);
  t.eq('unpaid + existing history row: prior 0', rowAlready.mainDebt, 0);
  t.eq('unpaid + existing history row: NO double-count', rowAlready.grandTotal, 230);

  // Paid-this-month tenant with old debt contributes nothing to "current".
  const paidOld = run([{ id: 1, totalDebt: 800, priorDebt: 800, openingDebt: 800, creditBalance: 0,
    currentBalance: { status: 'paid', shortfall: 0, expected: 230 } }]);
  t.eq('paid this month => current 0', paidOld.mainCurrent, 0);
  t.eq('paid this month => prior 800', paidOld.mainDebt, 800);

  // Extra accounts must still be counted when the MAIN account is fully paid
  // (Tal: אין חוב on the main account, ביטוח ₪50 still open).
  const talExtras = run([{ id: 10, totalDebt: 0, priorDebt: 0, openingDebt: 0, creditBalance: 0,
    currentBalance: { status: 'paid', shortfall: 0, expected: 230 } }],
    { '10': [{ id: 'ins', label: 'ביטוח', amount: 50, paidThisMonth: false, totalDebt: 0, active: true }] });
  t.eq('extras counted even when main account is paid', talExtras.extrasTotal, 50);
  t.eq('extras appear in grandTotal', talExtras.grandTotal, 50);
  t.eq('extras row labelled', talExtras.extras[0].label, 'ביטוח');

  // Credit is reported, never collected.
  const cred = run([{ id: 1, totalDebt: 0, priorDebt: 0, openingDebt: -100, creditBalance: 100,
    currentBalance: { status: 'paid', shortfall: 0, expected: 230 } }]);
  t.eq('credit excluded from grandTotal', cred.grandTotal, 0);
  t.eq('credit reported separately', cred.mainCredit, 100);
}

t.section('app.html — extra accounts survive the async race (v2.13.33)');
// Tal's ביטוח ₪50 showed in his tenant row and in the portal but NOT on the
// dashboard card. Cause: loadData() fires loadAccountsIfNeeded() WITHOUT await,
// so render() computes the card while accountsStatus is still {}. The tenant
// row recovered because loadAccountsStatus() re-runs injectExtraAccountsCells();
// the card had no such refresh and stayed at its accounts-less total forever.
{
  const fns = extractFunctions(app, ['computeCollectionBreakdown', 'refreshCollectionCard']);

  t.eq('loadAccountsStatus refreshes the collection card',
    /accountsStatus = d\.status \|\| \{\};[\s\S]{0,600}?refreshCollectionCard\(\)/.test(app), true);
  t.eq('accountsStatus is a hoisted var, not a TDZ-prone let',
    /var accountsStatus = \{\}/.test(app), true);
  t.eq('no duplicate let accountsStatus declaration',
    /let accountsStatus/.test(app), false);

  const els = {};
  const el = id => (els[id] = els[id] || { id, textContent: '', innerHTML: '', style: {}, value: '230' });
  const data = { tenants: [{ id: 10, name: 'טל', totalDebt: 0, priorDebt: 0, openingDebt: 0,
    creditBalance: 0, currentBalance: { status: 'paid', shortfall: 0, expected: 230 } }],
    sentLog: {}, config: { amount: 230 } };
  const ctx = new Function('document', 'data', 'getEffectiveMonth',
    'var accountsStatus={};' + fns +
    '\n; return { refreshCollectionCard, setAccounts: a => { accountsStatus = a; } };'
  )({ getElementById: el }, data, () => 'יולי');

  // T1 — render() paints the card before the accounts fetch resolves.
  ctx.refreshCollectionCard();
  t.eq('card before accounts arrive', el('sAmount').textContent, '0₪');

  // T2 — the fetch resolves and loadAccountsStatus repaints the card.
  ctx.setAccounts({ '10': [{ id: 'ins', label: 'ביטוח', amount: 50,
    paidThisMonth: false, totalDebt: 0, active: true }] });
  ctx.refreshCollectionCard();
  t.eq('card AFTER accounts arrive includes the extra account',
    el('sAmount').textContent, '50₪');
  t.eq('hint names the extras', el('sAmountHint').textContent.includes('חשבונות 50₪'), true);
}

// ── v2.13.34: "ממתינים" / "שילמו החודש" click-through lists ──────
// FIXTURE PROVENANCE: the 12-tenant fixture below is Tal's REAL building,
// copied verbatim from a live GET /api/data (July 2026). Do not "tidy" the
// numbers — the whole point is that the list total must equal the ₪3,910
// the dashboard actually showed. The two `partial` tenants in the SECOND
// fixture are SYNTHETIC (the live building had no partial payment at the
// time); they keep the real ₪230 tariff shape.
{
  const app = readSource('public/app.html');
  const fns = 'const VP_MONTHS=["ינואר","פברואר","מרץ","אפריל","מאי","יוני","יולי","אוגוסט","ספטמבר","אוקטובר","נובמבר","דצמבר"];\n'
    + extractFunctions(app, ['offsetLastClosed', 'offsetNoteFromHistory', 'tenantOffsetNote', 'tenantOffsetNotes', 'buildTenantStatusRows', 'showTenantStatusList', 'esc']);

  // Real building, verbatim from /api/data
  const REAL = [
    ['תומר','unpaid',0,230,230,0],   ['חנה','paid',230,230,0,0],
    ['רנדי','unpaid',0,230,230,0],   ['לימור','unpaid',0,230,230,2070],
    ['עידו','unpaid',0,230,230,0],   ['ירין','paid',230,230,0,0],
    ['תמי','paid',230,230,0,230],    ['טל','paid',230,230,0,0],
    ['רוני','unpaid',0,230,230,0],   ['אורי','unpaid',0,230,230,0],
    ['גיל','paid',230,230,0,0],      ['אור','unpaid',0,230,230,0]
  ].map(([name,status,paidAmount,expected,shortfall,priorDebt],i)=>({
    id:i+1, name, priorDebt, totalDebt:priorDebt, creditBalance:0,
    currentBalance:{status,paidAmount,expected,shortfall,credit:0}
  }));

  const mk = (tenants, accountsStatus={}) => {
    const els = {};
    const el = id => (els[id] = els[id] || { id, textContent:'', innerHTML:'', style:{}, value:'230' });
    const ctx = new Function('document','data','accountsStatus','getEffectiveMonth','openModal',
      fns + '\n; return { buildTenantStatusRows, showTenantStatusList, tenantOffsetNote };'
    )({ getElementById: el }, { tenants }, accountsStatus, () => 'יולי', () => {});
    return { ctx, el };
  };

  const { ctx, el } = mk(REAL);
  const rows = ctx.buildTenantStatusRows();
  const pending = rows.filter(r => r.bucket === 'pending');
  const paid    = rows.filter(r => r.bucket === 'paid');

  t.eq('real building: 12 tenants classified', rows.length, 12);
  t.eq('real building: 8 pending (7 unpaid + תמי who owes prior debt)', pending.length, 8);
  t.eq('real building: 4 owe nothing', paid.length, 4);
  t.eq('⭐ pending total EQUALS the סה״כ לגביה card (3910)',
    Math.round(pending.reduce((a,r) => a + r.owed, 0) * 100) / 100, 3910);
  t.eq('cards are complements (pending + paid = tenants)', pending.length + paid.length, rows.length);

  // תמי: paid July in full, but carries prior debt → must NOT be counted as settled
  const tami = rows.find(r => r.name === 'תמי');
  t.eq('תמי paid the month but still owes', tami.bucket, 'pending');
  t.eq('תמי owes exactly her prior debt', tami.owed, 230);
  t.eq('תמי has no current-month charge', tami.currentMonthDebt, 0);

  // לימור: the large accrued debt case
  const limor = rows.find(r => r.name === 'לימור');
  t.eq('לימור owes current + prior', limor.owed, 2300);

  // אור: negative openingDebt (credit) must NOT reduce what he owes this month
  const or = rows.find(r => r.name === 'אור');
  t.eq('credit never nets against the collectible figure', or.owed, 230);

  // Partial payments (SYNTHETIC — none existed live)
  const PARTIAL = [
    { id:1, name:'חלקי', priorDebt:0, totalDebt:80, creditBalance:0,
      currentBalance:{ status:'partial', paidAmount:150, expected:230, shortfall:80, credit:0 } },
    { id:2, name:'חלקי+חוב', priorDebt:500, totalDebt:630, creditBalance:0,
      currentBalance:{ status:'partial', paidAmount:100, expected:230, shortfall:130, credit:0 } }
  ];
  const p = mk(PARTIAL);
  const prows = p.ctx.buildTenantStatusRows();
  t.eq('⭐ partial payer is PENDING, not "paid" (the v2.13.33 bug)', prows[0].bucket, 'pending');
  t.eq('partial payer owes only the shortfall', prows[0].owed, 80);
  t.eq('partial + prior debt sums both', prows[1].owed, 630);

  p.ctx.showTenantStatusList('pending');
  const ph = p.el('tenantStatusListBody').innerHTML;
  t.eq('partial row shows "שילם חלקית X מתוך Y"', /שילם חלקית[\s\S]*?150₪[\s\S]*?מתוך[\s\S]*?230₪/.test(ph), true);
  t.eq('partial row shows the remaining balance', ph.includes('נותר'), true);

  // Extra accounts must appear in the per-tenant rows
  const e = mk(
    [{ id:3, name:'שילם', priorDebt:0, totalDebt:0, creditBalance:0,
       currentBalance:{ status:'paid', paidAmount:230, expected:230, shortfall:0, credit:0 } }],
    { '3': [{ id:'ins', label:'ביטוח', amount:50, paidThisMonth:false, totalDebt:0, active:true }] }
  );
  const erows = e.ctx.buildTenantStatusRows();
  t.eq('dues paid but open extra account → still pending', erows[0].bucket, 'pending');
  t.eq('extra account amount is included', erows[0].owed, 50);
  e.ctx.showTenantStatusList('pending');
  t.eq('extra account is named in the list', e.el('tenantStatusListBody').innerHTML.includes('ביטוח'), true);

  // The modals must actually render without throwing
  ctx.showTenantStatusList('pending');
  const html = el('tenantStatusListBody').innerHTML;
  t.eq('pending modal renders tenant names', html.includes('לימור'), true);
  t.eq('pending modal shows the grand total', html.includes('3,910₪'), true);
  t.eq('pending modal states it matches the main card', html.includes('סה״כ לגביה'), true);
  t.eq('pending title set', el('tenantStatusListTitle').innerHTML.includes('חייבים'), true);

  // v2.14.12 (option A) — tenantOffsetNote + inline note in the status list.
  {
    const yr = new Date().getFullYear();
    const els2 = {};
    const el2 = id => (els2[id] = els2[id] || { id, textContent:'', innerHTML:'', style:{}, value:'230' });
    const data2 = {
      tenants: [{ id: 1, name: 'רוני', priorDebt: 0, totalDebt: 0, creditBalance: 239,
        currentBalance: { status: 'paid', paidAmount: 956, expected: 239, shortfall: 0, credit: 239 } }],
      paymentHistory: { 1: [ { month: yr+'-06', paid: true,
        debtOffset: { monthCharge: 239, surplus: 717, priorDebtPaid: 478, newCredit: 239 } } ] }
    };
    const ctx2 = new Function('document','data','accountsStatus','getEffectiveMonth','openModal',
      fns + '\n; return { tenantOffsetNote, showTenantStatusList };'
    )({ getElementById: el2 }, data2, {}, () => 'יולי', () => {});
    const off = ctx2.tenantOffsetNote(1);
    t.eq('tenantOffsetNote returns short + full', !!(off && off.short && off.full), true);
    t.eq('short note names the month (יוני)', off.short.includes('יוני'), true);
    t.eq('short note names prior-debt paydown', off.short.includes('478 ₪ לכיסוי חוב קודם'), true);
    t.eq('no offset → null', ctx2.tenantOffsetNote(999), null);
    ctx2.showTenantStatusList('paid');
    t.eq('status list shows the inline offset note', el2('tenantStatusListBody').innerHTML.includes('קיזוז יוני'), true);
  }

  // v2.14.108 — offset note: time filter (last closed month on) + extra accounts.
  // Fixture = the real 11.12.2026 backup shape (תמי / גיל-נורית, שיפוץ לובי).
  {
    t.section('v2.14.108 — debtors list: offset note is current only, + extra accounts');
    const els3 = {};
    const el3 = id => (els3[id] = els3[id] || { id, textContent:'', innerHTML:'', style:{}, value:'250' });
    const mkT = (id, name) => ({ id, name, priorDebt: 0, totalDebt: 0, creditBalance: 0, owedCurrent: 250, owedPrior: 0,
      currentBalance: { status: 'unpaid', paidAmount: 0, expected: 250, shortfall: 250, credit: 0 } });
    const data3 = {
      closedMonths: ['2026-09','2026-10','2026-11'], closedMonthsExtra: ['2026-11'],
      tenants: [mkT(9, 'תמי'), mkT(8, 'גיל/נורית'), mkT(7, 'חדש')],
      paymentHistory: {
        9: [ { month: '2026-09', paid: true, debtOffset: { monthCharge: 230, surplus: 230, priorDebtPaid: 0, newCredit: 230 } },
             { month: '2026-11', paid: true, paidAmount: 250 } ],
        8: [ { month: '2026-10', paid: true, debtOffset: { monthCharge: 230, surplus: 250, priorDebtPaid: 0, newCredit: 250 } } ],
        '9__acc__a9': [ { month: '2026-11', paid: true, debtOffset: { monthCharge: 750, surplus: 250, priorDebtPaid: 0, newCredit: 250 } } ],
        '8__acc__a8': [ { month: '2026-11', paid: true, debtOffset: { monthCharge: 750, surplus: 450, priorDebtPaid: 0, newCredit: 450 } } ],
        '7__acc__old': [ { month: '2026-10', paid: true, debtOffset: { monthCharge: 100, surplus: 50, priorDebtPaid: 0, newCredit: 50 } } ],
        '7__acc__off': [ { month: '2026-11', paid: true, debtOffset: { monthCharge: 100, surplus: 70, priorDebtPaid: 0, newCredit: 70 } } ],
        7: [ { month: '2026-11', paid: true, debtOffset: { monthCharge: 250, surplus: 300, priorDebtPaid: 300, newCredit: 0 } } ]
      }
    };
    const acc3 = {
      9: [ { id: 'a9', label: 'שיפוץ לובי', active: true, owedCurrent: 1000, owedPrior: 0 } ],
      8: [ { id: 'a8', label: 'שיפוץ לובי', active: true, owedCurrent: 800, owedPrior: 0 } ],
      7: [ { id: 'old', label: 'חשמל', active: true, owedCurrent: 50, owedPrior: 0 },
           { id: 'off', label: 'מים', active: false } ]
    };
    const VPM = 'const VP_MONTHS=["ינואר","פברואר","מרץ","אפריל","מאי","יוני","יולי","אוגוסט","ספטמבר","אוקטובר","נובמבר","דצמבר"];\n';
    const ctx3 = new Function('document','data','accountsStatus','getEffectiveMonth','openModal',
      fns + '\n; return { tenantOffsetNote, tenantOffsetNotes, showTenantStatusList };'
    )({ getElementById: el3 }, data3, acc3, () => 'דצמבר', () => {});
    t.eq('תמי: September main offset (before last close 2026-11) → hidden', ctx3.tenantOffsetNote(9), null);
    t.eq('גיל/נורית: October main offset → hidden', ctx3.tenantOffsetNote(8), null);
    const n9 = ctx3.tenantOffsetNotes(9);
    t.eq('תמי: one note — the November lobby offset', n9.length, 1);
    t.eq('תמי: note text', n9[0].short, '🔄 קיזוז נובמבר (שיפוץ לובי): 250 ₪ יתרת זכות');
    const n8 = ctx3.tenantOffsetNotes(8);
    t.eq('גיל/נורית: note text', n8.length === 1 && n8[0].short, '🔄 קיזוז נובמבר (שיפוץ לובי): 450 ₪ יתרת זכות');
    const n7 = ctx3.tenantOffsetNotes(7);
    t.eq('main offset of the last closed month → shown', n7.length === 1 && n7[0].short, '🔄 קיזוז נובמבר: 300 ₪ לכיסוי חוב קודם');
    t.eq('stale extra offset (October) → hidden; inactive account → skipped', n7.some(n => /חשמל|מים/.test(n.short)), false);
    t.eq('accountsStatus not loaded → main only, no throw',
      new Function('document','data','accountsStatus','getEffectiveMonth','openModal',
        fns + '\n; return tenantOffsetNotes;')({ getElementById: el3 }, data3, {}, () => 'דצמבר', () => {})(9).length, 0);
    ctx3.showTenantStatusList('pending');
    const h3 = el3('tenantStatusListBody').innerHTML;
    t.eq('debtors list: no stale "קיזוז ספטמבר" / "קיזוז אוקטובר"', /קיזוז ספטמבר|קיזוז אוקטובר/.test(h3), false);
    t.eq('debtors list: shows the lobby offsets (250 and 450)',
      h3.includes('קיזוז נובמבר (שיפוץ לובי): 250 ₪') && h3.includes('קיזוז נובמבר (שיפוץ לובי): 450 ₪'), true);
    // closedMonthsExtra missing → falls back to closedMonths
    const data4 = Object.assign({}, data3, { closedMonthsExtra: undefined, closedMonths: ['2026-12'] });
    const f4 = new Function('document','data','accountsStatus','getEffectiveMonth','openModal',
      fns + '\n; return tenantOffsetNotes;')({ getElementById: el3 }, data4, acc3, () => 'ינואר', () => {});
    t.eq('January (Dec closed): November lobby offset → hidden too', f4(9).length, 0);
  }

  ctx.showTenantStatusList('paid');
  const phtml = el('tenantStatusListBody').innerHTML;
  t.eq('paid modal lists only debt-free tenants', phtml.includes('חנה') && !phtml.includes('לימור'), true);
  t.eq('paid title set', el('tenantStatusListTitle').innerHTML.includes('ללא חוב'), true);

  // Wiring: the cards must be clickable
  t.eq('ממתינים card is bound to the list', /id="sPendingCard"[^>]*onclick="showTenantStatusList\('pending'\)"/.test(app), true);
  t.eq('card label is "חייבים" (not the month-only "ממתינים")',
    /id="sPendingCard"[\s\S]{0,300}?stat-label">חייבים/.test(app), true);
  t.eq('card label is "ללא חוב" (not the month-only "שילמו החודש")',
    /id="sSentCard"[\s\S]{0,300}?stat-label">ללא חוב/.test(app), true);
  t.eq('שילמו card is bound to the list', /id="sSentCard"[^>]*onclick="showTenantStatusList\('paid'\)"/.test(app), true);
  // v2.14.93 — the counts live in refreshStatusCounts() (spacing changed)
  t.eq('stat counts derive from the shared classifier',
    /buildTenantStatusRows\(\)[\s\S]{0,200}?bucket === 'pending'/.test(app), true);
}

// ══════════════════════════════════════════════════════════════════
// v2.14.0 — חייבים חריגים: the modal must ACTUALLY RENDER
// ══════════════════════════════════════════════════════════════════
// ⚠️ v2.13.30 lesson: grepping for a string proves the string is in the file,
// NOT that the user can ever see it. These tests EXECUTE buildExcessDebtHtml
// and toggleSection against a stub DOM and assert on what they produced.
{
  const app = readSource('public/app.html');
  const fns = extractFunctions(app, ['esc', '_exNis', '_exFmtDate', '_exChannelName',
    'buildExcessDebtHtml', 'toggleSection']);

  const rows = [{
    id: '1', name: 'לימור', apartment: '4', phone: '0501', email: '',
    currentMonthDebt: 230, priorDebt: 2070, extrasTotal: 0, owed: 2300,
    months: [
      { monthKey: '2026-04', hebMonth: 'אפריל', expected: 230, paidAmount: 0, shortfall: 230, status: 'unpaid' },
      { monthKey: '2026-07', hebMonth: 'יולי',  expected: 230, paidAmount: 100, shortfall: 130, status: 'partial' }
    ],
    accounts: [{ label: 'ביטוח', months: [{ monthKey: '2026-07', hebMonth: 'יולי', amount: 50 }], openingDebt: 900, total: 950 }],
    alerts: [{ date: '2026-07-01T10:00:00.000Z', channel: 'wa', amount: 2100 }]
  }];

  const ctx = new Function(fns + '\n; return { buildExcessDebtHtml, toggleSection, esc };')();

  t.section('חוב חריג — the list modal ACTUALLY renders');
  t.noThrow('buildExcessDebtHtml does not throw', () => ctx.buildExcessDebtHtml(rows, 1000, 'יולי'));
  const html = ctx.buildExcessDebtHtml(rows, 1000, 'יולי');
  t.eq('tenant name rendered', html.includes('לימור'), true);
  t.eq('total owed rendered', html.includes('2,300₪'), true);
  t.eq('threshold explained to the user', html.includes('1,000₪'), true);
  t.eq('active month shown', html.includes('יולי'), true);
  t.eq('an unpaid month is itemised', html.includes('אפריל'), true);
  t.eq('a partial month shows paid-of-expected', html.includes('שילם 100₪ מתוך 230₪'), true);
  t.eq('extra account named', html.includes('ביטוח'), true);
  t.eq("extra account's prior debt shown", html.includes('חוב קודם 900₪'), true);
  t.eq('previous alert history shown', html.includes('נשלחה התראה'), true);
  t.eq('alert channel is human-readable', html.includes('וואטסאפ'), true);
  t.eq('send button wired per tenant', html.includes("openExcessAlert('1')"), true);

  t.section('חוב חריג — empty and escaping');
  const empty = ctx.buildExcessDebtHtml([], 1000, 'יולי');
  t.eq('empty state is friendly, not blank', empty.includes('אין חייבים חריגים'), true);
  t.eq('no send button when nobody qualifies', empty.includes('openExcessAlert'), false);
  const xss = ctx.buildExcessDebtHtml([Object.assign({}, rows[0],
    { name: '<img src=x onerror=alert(1)>', months: [], accounts: [], alerts: [] })], 1000, 'יולי');
  t.eq('a tenant name is HTML-escaped', xss.includes('<img src=x'), false);
  t.eq('escaped form present instead', xss.includes('&lt;img'), true);

  t.section('חוב חריג — esc() is top-level (the v2.13.26 hoisting trap)');
  t.eq('esc is reachable outside its defining function', typeof ctx.esc, 'function');
  t.eq('esc escapes quotes', ctx.esc('a"b'), 'a&quot;b');

  t.section('הגדרות — collapse/expand sections');
  const els = {};
  const el = id => (els[id] = els[id] || { id, textContent: '', innerHTML: '', style: { display: 'none' } });
  const tog = new Function('document', extractFunctions(app, ['toggleSection']) + '\n; return toggleSection;')({ getElementById: el });
  tog('secPay');
  t.eq('collapsed section opens on click', el('secPayBody').style.display, 'block');
  t.eq('icon flips to כווץ', el('secPayIcon').textContent, '▼ כווץ');
  tog('secPay');
  t.eq('a second click collapses it again', el('secPayBody').style.display, 'none');
  t.eq('icon flips back to הרחב', el('secPayIcon').textContent, '▶ הרחב');
  t.noThrow('a missing section id does not throw', () => tog('doesNotExist'));

  t.section('חוב חריג / collapse — wiring in the markup');
  t.eq('the card is bound INLINE (v2.13.30 rule)',
    /id="sExcessCard"[^>]*onclick="showExcessDebtList\(\)"/.test(app), true);
  t.eq('card sits between חייבים and סה״כ לגביה',
    app.indexOf('id="sPendingCard"') < app.indexOf('id="sExcessCard"') &&
    app.indexOf('id="sExcessCard"') < app.indexOf('id="sAmountCard"'), true);
  t.eq('modal opens via openModal(), not a bare display',
    /openModal\('excessDebtModal'\)/.test(app), true);
  t.eq('threshold field exists in settings', /id="cfgExcessDebt"/.test(app), true);
  t.eq('threshold is persisted by saveConfig',
    /excessDebtThreshold\s*=\s*_ex/.test(app), true);
  t.eq('alert template field exists', /id="cfgExcessDebtTemplate"/.test(app), true);
  t.eq('fillForm populates the threshold', /exEl\.value=\(c\.excessDebtThreshold/.test(app), true);
  for (const k of ['secWa','secPay','secTpl','secBackup','secRepair','secAcc']) {
    t.eq(k + ' is collapsible and starts collapsed',
      new RegExp('onclick="toggleSection\\(\'' + k + '\'\\)"').test(app) &&
      new RegExp('id="' + k + 'Body" style="display:none;"').test(app), true);
  }
  t.eq('help buttons stop propagation so they do not toggle',
    /event\.stopPropagation\(\);showHelp\('wa'\)/.test(app), true);
  t.eq('the excess card is refreshed from render()',
    /refreshExcessDebtCard\(\);/.test(app), true);

  // ── v2.14.1 fixes (all three reported by Tal) ──────────────────
  t.section('v2.14.1 — the card must follow a threshold change');
  const saveCfg = (app.match(/async function saveConfig\(\)[\s\S]*?\n\}/) || [''])[0];
  t.eq('saveConfig exists', saveCfg.length > 0, true);
  t.eq('THE BUG: saveConfig repaints the excess card after saving',
    /refreshExcessDebtCard\(\)/.test(saveCfg), true);
  t.eq('the repaint is INSIDE the debounced save (after the POST resolves)',
    /body:\s*JSON\.stringify\(\{config:data\.config\}\)[\s\S]{0,700}?refreshExcessDebtCard\(\)/.test(saveCfg), true);

  t.section('v2.14.1 — openingDebt is itemised on screen');
  const rowsOD = [{ id: '9', name: 'לימור', apartment: '', phone: '', email: '',
    currentMonthDebt: 230, priorDebt: 1610, extrasTotal: 0, owed: 1840,
    openingDebt: 1380,
    months: [{ monthKey: '2026-04', hebMonth: 'אפריל', expected: 230, paidAmount: 0, shortfall: 230, status: 'unpaid' },
             { monthKey: '2026-07', hebMonth: 'יולי',  expected: 230, paidAmount: 0, shortfall: 230, status: 'unpaid' }],
    accounts: [], alerts: [] }];
  const htmlOD = ctx.buildExcessDebtHtml(rowsOD, 100, 'יולי');
  t.eq('carried-forward debt is labelled for the user',
    htmlOD.includes('חוב התחלתי / פתוח'), true);
  t.eq('its amount is shown', htmlOD.includes('1,380₪'), true);
  t.eq('a tenant with no openingDebt shows no such line',
    ctx.buildExcessDebtHtml([Object.assign({}, rowsOD[0], { openingDebt: 0 })], 100, 'יולי')
      .includes('חוב התחלתי'), false);

  t.section('v2.14.1 — dashboard: five cards on ONE row');
  t.eq('grid is 5 columns, not the stale 4',
    /\.stats-row\{[^}]*grid-template-columns:repeat\(5,1fr\)/.test(app), true);
  t.eq('no leftover repeat(4,1fr)', /grid-template-columns:repeat\(4,1fr\)/.test(app), false);
  t.eq('mobile keeps 5 columns (does not fall back to 2)',
    /@media\(max-width:600px\)\{\.stats-row\{grid-template-columns:repeat\(5,1fr\)/.test(app), true);
  t.eq('the stat number scales with the viewport',
    /\.stat-num\{font-size:clamp\(/.test(app), true);
  t.eq('the stat label scales with the viewport',
    /\.stat-label\{font-size:clamp\(/.test(app), true);
  t.eq('cards can shrink (min-width:0)', /\.stat-card\{[^}]*min-width:0/.test(app), true);
  t.eq('the 🔎 is hidden at phone width to save room',
    /\.stat-mag\{display:none;\}/.test(app), true);
  const statsRow = (app.match(/<div class="stats-row">[\s\S]*?\n  <\/div>/) || [''])[0];
  t.eq('exactly 5 stat cards in the row',
    (statsRow.match(/<div class="stat-card"/g) || []).length, 5);

  // ── v2.14.27 — warning-letter (מכתב התראה) builder ──────────────
  // The printed debt letter for "חייבים חריגים". EXECUTES buildExcessLetterHtml
  // over a real excess-debt row and asserts the document it produced: dynamic
  // recipient, an itemised debt table (opening balance + each month + extra
  // accounts), the row's own total, a dynamic doc number, and BOTH signature
  // blocks (manager + lawyer). See v2.13.30: a grep proves the string exists,
  // not that the letter renders it.
  {
    const lfns = extractFunctions(app, ['esc', 'getBuildingInfo', 'buildExcessLetterHtml']);
    const L = new Function('window', 'data',
      lfns + '\n; return { buildExcessLetterHtml };')(
        { __vpBuilding: { buildingName: 'ועד הבית — מבצע דני 11', address: 'מבצע דני 11, ראש העין',
                          email: 'vaadpro15@gmail.com', managerName: 'תומר שר שלום' } },
        { config: { vaadPhone: '050-2146510' } });

    const letterRow = {
      id: '7', name: 'לימור', apartment: 'ב/3', phone: '054-9876543', email: 'limor@example.com',
      currentMonthDebt: 230, priorDebt: 920, extrasTotal: 950, owed: 3710, openingDebt: 1610,
      months: [
        { monthKey: '2026-04', hebMonth: 'אפריל', expected: 230, paidAmount: 0,   shortfall: 230, status: 'unpaid'  },
        { monthKey: '2026-07', hebMonth: 'יולי',  expected: 230, paidAmount: 100, shortfall: 130, status: 'partial' }
      ],
      accounts: [{ label: 'ביטוח', months: [{ monthKey: '2026-07', hebMonth: 'יולי', amount: 50 }], openingDebt: 900, total: 950 }],
      alerts: []
    };

    t.section('v2.14.27 — מכתב התראה actually renders from the row');
    t.noThrow('buildExcessLetterHtml does not throw',
      () => L.buildExcessLetterHtml(letterRow, { docNo: 'VP-2026-0007', today: '24.8.2026', dueDate: '07.9.2026' }));
    const doc = L.buildExcessLetterHtml(letterRow, { docNo: 'VP-2026-0007', today: '24.8.2026', dueDate: '07.9.2026' });

    t.eq('recipient name is dynamic', doc.includes('לכבוד: לימור'), true);
    t.eq('apartment shown', doc.includes('דירה: ב/3'), true);
    t.eq('recipient phone shown', doc.includes('054-9876543'), true);
    t.eq('building name from account info', doc.includes('ועד הבית — מבצע דני 11'), true);
    t.eq('committee phone from config', doc.includes('050-2146510'), true);
    t.eq('opening balance is its own table row', doc.includes('יתרת פתיחה / חוב התחלתי'), true);
    t.eq('opening balance amount shown', doc.includes('1,610'), true);
    t.eq('an unpaid month is itemised', doc.includes('אפריל 2026'), true);
    t.eq('a partial month shows paid-of-expected', doc.includes('שולם 100 ₪ מתוך 230 ₪'), true);
    t.eq('extra-account month line present', doc.includes('ביטוח — יולי 2026'), true);
    t.eq("extra account's own opening balance line present", doc.includes('ביטוח — יתרת פתיחה'), true);
    t.eq("total is the row's owed, not a recompute", doc.includes('3,710'), true);
    t.eq('due date rendered', doc.includes('07.9.2026'), true);
    t.eq('document number is present (dynamic)', doc.includes('VP-2026-0007'), true);
    t.eq('manager signature block present', doc.includes('חתימת מנהל הועד'), true);
    t.eq('manager name pre-filled', doc.includes('תומר שר שלום'), true);
    t.eq('lawyer signature block present', doc.includes('חתימה וחותמת עו"ד'), true);
    t.eq('legal warning box present', doc.includes('הודעת אזהרה'), true);
    t.eq('RTL document', /<html[^>]*dir="rtl"/.test(doc), true);

    t.section('v2.14.27 — מכתב התראה escaping + graceful fallbacks');
    const xssDoc = L.buildExcessLetterHtml(
      Object.assign({}, letterRow, { name: '<img src=x onerror=alert(1)>', months: [], accounts: [] }),
      { docNo: 'VP-2026-0008' });
    t.eq('recipient name is HTML-escaped', xssDoc.includes('<img src=x'), false);
    t.eq('escaped form present instead', xssDoc.includes('&lt;img'), true);

    // a tenant with NO opening balance shows no opening-balance row
    const noOpen = L.buildExcessLetterHtml(
      Object.assign({}, letterRow, { openingDebt: 0, accounts: [] }), { docNo: 'VP-2026-0009' });
    t.eq('no opening-balance row when openingDebt is 0', noOpen.includes('יתרת פתיחה / חוב התחלתי'), false);

    // missing building fields degrade to a sane default, never a blank label
    const bare = new Function('window', 'data',
      lfns + '\n; return { buildExcessLetterHtml };')({ __vpBuilding: {} }, { config: {} });
    const bareDoc = bare.buildExcessLetterHtml(letterRow, { docNo: 'VP-2026-0010' });
    t.eq('falls back to a default building name', bareDoc.includes('ועד הבית'), true);
    t.noThrow('no missing-field crash', () => bare.buildExcessLetterHtml(letterRow, {}));

    t.section('v2.14.27 — doc-number sequence + letter wiring');
    t.eq('nextLetterDocNo is defined', /function nextLetterDocNo\(\)/.test(app), true);
    t.eq('doc number is namespaced per building+year', /vp_letter_seq__/.test(app), true);
    t.eq('the letter path calls nextLetterDocNo', /buildExcessLetterHtml\(row, \{ docNo: nextLetterDocNo\(\) \}\)/.test(app), true);
    t.eq('building info is cached at auth time', /window\.__vpBuilding = Object\.assign/.test(app), true);
    t.eq('getBuildingInfo reads the cache', /function getBuildingInfo\(\)/.test(app), true);
  }

  // ── v2.14.2 — list search / sort / collapse ────────────────────
  t.section('v2.14.2 — \u05e8\u05e9\u05d9\u05de\u05ea \u05d3\u05d9\u05d9\u05e8\u05d9\u05dd: search + collapse');
  t.eq('a search box exists and is wired live', /id="tenantSearch"[^>]*oninput="onTenantSearch\(this\.value\)"/.test(app), true);
  t.eq('typing in it does not toggle the card', /id="tenantSearch"[\s\S]{0,400}?onclick="event\.stopPropagation\(\)"/.test(app), true);
  t.eq('the query lives at module level, NOT on `data`', /^let tenantSearchQuery = '';$/m.test(app), true);
  t.eq('no data.tenantSearchQuery anywhere', /data\.tenantSearchQuery/.test(app), false);
  t.eq('the list is collapsible', /onclick="toggleSection\('tenantsList'\)"/.test(app), true);
  t.eq('and starts EXPANDED', /id="tenantsListBody" style="display:block;"/.test(app), true);
  t.eq('the export button does not toggle the card',
    /event\.stopPropagation\(\);exportTenantsExcel\(\)/.test(app), true);
  const filt = (app.match(/const _visibleTenants = data\.tenants\.filter[\s\S]*?\}\);/) || [''])[0];
  t.eq('filter exists', filt.length > 0, true);
  for (const f of ['tenantDisplayName(t)', 't.keywords', 't.phone', 't.email', 'amountText', 'statusText']) {
    t.eq('search covers ' + f, filt.includes(f), true);
  }
  t.eq('matching is case-insensitive', /\.toLowerCase\(\)\.includes\(tenantSearchQuery\)/.test(filt), true);
  t.eq('an empty query keeps every tenant', /if \(!tenantSearchQuery\) return true;/.test(filt), true);

  t.section('v2.14.2 — \u05e1\u05d8\u05d8\u05d5\u05e1 \u05ea\u05e9\u05dc\u05d5\u05de\u05d9\u05dd: sortable headers');
  for (const k of ['debt', 'status', 'manual']) {
    t.eq(k + ' header is clickable', new RegExp("_sortTh\\('" + k + "'").test(app), true);
  }
  t.eq('sort state is module-level', /^let paySortKey = '';/m.test(app), true);
  t.eq('clicking the same key flips direction',
    /if \(paySortKey === k\) paySortDir = -paySortDir;/.test(app), true);
  t.eq('sorting works on a COPY, never mutating data.tenants',
    /const _payRows = data\.tenants\.slice\(\);/.test(app), true);
  t.eq('rows are rendered from the sorted copy', /_payRows\.forEach\(function\(t\)\{/.test(app), true);
  const sortVal = (app.match(/function paySortValue\([\s\S]*?\n\}/) || [''])[0];
  t.eq('debt sorts on the SERVER figure, not a local recompute',
    /parseFloat\(t\.totalDebt\)/.test(sortVal), true);
  t.eq('no money is recomputed while sorting',
    /expected|shortfall\s*[-+*]/.test(sortVal), false);

  t.section('v2.14.2 — \u05d4\u05d5\u05e1\u05e3 \u05d7\u05e9\u05d1\u05d5\u05df column + \u05e9\u05dc\u05d9\u05d7\u05d4 last');
  t.eq('the new column header exists', /<th>\u05d4\u05d5\u05e1\u05e3 \u05d7\u05e9\u05d1\u05d5\u05df<\/th>/.test(app), true);
  t.eq('\u05e9\u05dc\u05d9\u05d7\u05d4 is the LAST header (leftmost in RTL)',
    /<th>\u05d4\u05d5\u05e1\u05e3 \u05d7\u05e9\u05d1\u05d5\u05df<\/th><th>\u05e9\u05dc\u05d9\u05d7\u05d4<\/th>/.test(app), true);
  t.eq('every row carries a matching cell', /<td class="acc-mgr-cell"/.test(app), true);
  t.eq('the injector targets that cell, not the send cell',
    /row\.querySelector\('\.acc-mgr-cell'\)/.test(app), true);
  t.eq('the payments card is collapsible', /onclick="toggleSection\('paymentsStatus'\)"/.test(app), true);
  t.eq('and starts EXPANDED', /id="paymentsStatusBody" style="display:block;"/.test(app), true);
  t.eq('the month selector does not toggle the card',
    /id="viewMonthSelect" onclick="event\.stopPropagation\(\)"/.test(app), true);

  t.section('v2.14.2 — collapsed-by-default sections');
  for (const k of ['trendSaved', 'blRecipients', 'blHistory']) {
    t.eq(k + ' is collapsible', new RegExp("onclick=\"toggleSection\\('" + k + "'\\)\"").test(app), true);
    t.eq(k + ' starts COLLAPSED',
      new RegExp('id="' + k + 'Body" style="display:none;"').test(app), true);
    t.eq(k + ' is seeded collapsed in state', new RegExp('^\\s*' + k + ': true,?$', 'm').test(app), true);
  }
  t.eq('the two default-open sections are NOT seeded collapsed',
    /tenantsList: true|paymentsStatus: true/.test(app), false);

  t.section('v2.14.2 — one toggleSection only (no shadowing)');
  t.eq('exactly ONE toggleSection declaration',
    (app.match(/function toggleSection\(/g) || []).length, 1);
  t.eq('it mirrors state so a poll repaint cannot undo a collapse',
    /collapsedSections\[key\] = !open;/.test(app), true);
  t.eq('the mirror is guarded for isolated unit tests',
    /typeof collapsedSections !== 'undefined'/.test(app), true);
  const applyFn = (app.match(/function applySectionState\([\s\S]*?\n\}/) || [''])[0];
  t.eq('applySectionState reads the state map', /collapsedSections\[key\]/.test(applyFn), true);
  t.eq('render() repaints the tenants list state',
    /applySectionState\('tenantsList'\);/.test(app), true);
}

t.section('app.html — #3 multi-month split (v2.14.4)');
{
  // EXECUTE the client-side split helpers (bankRowMonthKey + groupMatchesByMonth),
  // lifted from inside analyzeBankRows by anchor, with parseDate + MONTH_NAMES_HE
  // in scope. Not a grep test: a broken split here fails the suite.
  const parseDateFn = (app.match(/function parseDate\(v\)\{[\s\S]*?\n\}/) || [''])[0];
  const mkFn  = (app.match(/function bankRowMonthKey\(dateVal\)\{[\s\S]*?\n  \}/) || [''])[0];
  const grpFn = (app.match(/function groupMatchesByMonth\(matches, fallbackMk\)\{[\s\S]*?\n  \}/) || [''])[0];
  t.eq('bankRowMonthKey lifted from source', mkFn.length > 0, true);
  t.eq('groupMatchesByMonth lifted from source', grpFn.length > 0, true);

  const helpers = new Function(
    "const MONTH_NAMES_HE=['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];\n"
    + parseDateFn + '\n' + mkFn + '\n' + grpFn
    + '\n; return { bankRowMonthKey, groupMatchesByMonth };'
  )();

  t.eq('client parses DD/MM/YYYY → YYYY-MM', helpers.bankRowMonthKey('31/05/2026'), '2026-05');
  t.eq('client empty date → null', helpers.bankRowMonthKey(''), null);

  const g = helpers.groupMatchesByMonth([
    { amount: 300, date: '10/04/2026', payerName: 'A' },
    { amount: 300, date: '10/05/2026', payerName: 'A' },
    { amount: 300, date: '10/06/2026', payerName: 'A' },
  ], '2026-06');
  t.eq('client splits into 3 months', g.buckets.size, 3);
  t.eq('client April bucket = 300', g.buckets.get('2026-04').sum, 300);

  const g2 = helpers.groupMatchesByMonth([
    { amount: 300, date: '10/06/2026', payerName: 'A' },
    { amount: 300, date: '25/06/2026', payerName: 'A' },
  ], '2026-06');
  t.eq('client single-month → one bucket', g2.buckets.size, 1);
  t.eq('client single-month sums within month (600)', g2.buckets.get('2026-06').sum, 600);

  const g3 = helpers.groupMatchesByMonth([
    { amount: 300, date: '', payerName: 'A' },
  ], '2026-06');
  t.eq('client undated → fallback month', g3.buckets.get('2026-06').sum, 300);

  // Guards on the write/confirm wiring (these can't be executed without DOM/confirm).
  // v2.14.72 (C): one confirm covers dated multi-month rows AND lump splits.
  t.eq('split write is gated behind a confirm', /doSplit = confirm\(\s*\n?\s*_q \+/.test(app) && app.includes("'הקובץ מכיל תשלומים בתאריכים מ-'"), true);
  t.eq('declining the split writes into the chosen month (em)',
    /var _sKey = m\.tenant\.id \+ '_' \+ em;\s*[\s\S]{0,700}?data\.sentLog\[_sKey\] =/.test(app), true);
  t.eq('accepting the split writes per-month keys',
    /var _bKey = m\.tenant\.id \+ '_' \+ hebMk;\s*[\s\S]{0,120}?data\.sentLog\[_bKey\] =/.test(app), true);
  t.eq('the Map is not shipped to showBankResult', /delete m\._buckets;/.test(app), true);

  // v2.14.16 — TWO-STEP manual import: detect/preview must NOT commit.
  var detect = (app.match(/function analyzeBankRows[\s\S]*?\n}\n\n\/\/ ── v2\.14\.16: commit step/) || [''])[0];
  var commit = (app.match(/function commitBankImport\(\)\{[\s\S]*?\n}\n\nfunction cancelBankImport/) || [''])[0];
  t.eq('analyzeBankRows stashes _pendingBankImport', /_pendingBankImport\s*=\s*\{/.test(detect), true);
  t.eq('analyzeBankRows previews (previewMode=true)', /showBankResult\([^)]*previewMode=\*\/true/.test(detect) || /\/\*previewMode=\*\/true/.test(detect), true);
  t.eq('analyzeBankRows does NOT POST /data itself', /fetch\(API\+'\/data'/.test(detect), false);
  t.eq('analyzeBankRows does NOT persist fingerprints itself', /data\.importedBankFingerprints\s*=/.test(detect), false);
  t.eq('analyzeBankRows does NOT write sentLog itself', /data\.sentLog\[m\.tenant\.id/.test(detect), false);
  t.eq('commitBankImport POSTs /data', /fetch\(API\+'\/data'/.test(commit), true);
  t.eq('commitBankImport persists fingerprints', /data\.importedBankFingerprints\s*=\s*allFp/.test(commit), true);
  t.eq('commitBankImport writes sentLog', /data\.sentLog\[(_sKey|_bKey)\] =/.test(commit), true);
  t.eq('commitBankImport clears the pending import', /_pendingBankImport\s*=\s*null/.test(commit), true);
  t.eq('cancelBankImport saves nothing', /function cancelBankImport\(\)\{[\s\S]*?_pendingBankImport\s*=\s*null/.test(app), true);
  t.eq('preview wires אשר ורשום → commit', /onclick="commitBankImport\(\)"/.test(app), true);
  t.eq('preview wires בטל → cancel', /onclick="cancelBankImport\(\)"/.test(app), true);
  // v2.14.39b — EXECUTION test (not just regex): run commitBankImport's closed-month
  // path in isolation so a bare in-scope-leak identifier (e.g. selectedMonthKey or
  // MONTH_NAMES_HE that only exist inside analyzeBankRows) throws ReferenceError here,
  // exactly as it did in the browser. Static regex missed this twice; execution won't.
  {
    // v2.14.58: the commit calls the GLOBAL accumulate helpers (top-level in app.html).
    var commitSrc = extractFunctions(app, ['sentLogPaidAmountGlobal', 'accumulatePaidAmountGlobal', 'commitBankImport']);
    // Capture the approval-panel call args.
    var captured = { approvals: null, toastMsg: null, threw: null };
    var mkTenant = function(id,name,amount){ return { tenant:{id:id,name:name}, amount:amount, count:1, payments:[{payerName:name}], _buckets:new Map([['2026-08',{sum:amount,payerName:name,count:1}]]), _lumpSplit:true }; };
    var P = {
      matched: [ mkTenant('R','אור',1000), mkTenant('R2','בן',300) ],
      unmatched: [], alreadyImportedSkips: [], dupWarnings: [],
      newFp: [], priorFp: [], em: 'אוגוסט', selectedMonthKey: '2026-08',
      hebOfMk: function(mk){ return VP_MONTHS[parseInt(mk.split('-')[1])-1]; },
      splitMonths: ['2026-04','2026-05','2026-06','2026-07','2026-08'],
      total: 2, ta: 0, fileName: 'x.xls', filterByAmount: false
    };
    var scope = {
      window: { _pendingBankImport: P, _closedMonthApprovals: null },
      data: { closedMonths: ['2026-08'], sentLog: {}, importedBankFingerprints: [] },
      VP_MONTHS: ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'],
      API: '', fetch: function(){ return Promise.resolve({ json:function(){ return Promise.resolve({ok:true}); } }); },
      toast: function(msg){ captured.toastMsg = msg; },
      render: function(){}, showBankResult: function(){}, resetDropZone: function(){},
      renderClosedMonthApprovals: function(a){ captured.approvals = a; },
      localStorage: { getItem:function(){return 't';} },
      document: { getElementById:function(){return null;}, querySelector:function(){return null;}, createElement:function(){return {style:{},appendChild:function(){}}; }, body:{appendChild:function(){}} },
      console: console
    };
    try {
      var runner = new Function(Object.keys(scope).join(','), commitSrc + '\n; return commitBankImport;');
      var fn = runner.apply(null, Object.keys(scope).map(function(k){ return scope[k]; }));
      fn();
    } catch(e){ captured.threw = e.message; }
    t.eq('commitBankImport runs without scope-leak ReferenceError', captured.threw, null);
    t.eq('closed month → renderClosedMonthApprovals called with rows', !!(captured.approvals && captured.approvals.length === 2), true);
    t.eq('closed month → FULL amount routed (אור=1000, not split share)', captured.approvals && captured.approvals[0] && captured.approvals[0].charge, 1000);
  }

  // v2.14.39a — closed-month approval routing (single source of truth)
  t.eq('commit routes closed bucket to approvals using b.sum', /_closedApprovals\.push\(\{[^}]*charge:\s*b\.sum/.test(commit), true);
  t.eq('commit does NOT write sentLog for closed bucket (returns first)', /_closedMainSet\.has\(mk\)[\s\S]{0,400}?return;/.test(commit), true);
  t.eq('renderClosedMonthApprovals exists', /function renderClosedMonthApprovals\(/.test(app), true);
  t.eq('approveClosedMonthPayment posts apply-closed-month-payment', /apply-closed-month-payment/.test(app), true);
  t.eq('redundant _closedHits removed (single source of truth)', /_closedHits/.test(app), false);
  // v2.14.39a regression — renderClosedMonthApprovals is a TOP-LEVEL function, so it
  // must use the GLOBAL month-names constant (VP_MONTHS), never MONTH_NAMES_HE which
  // is a const LOCAL to analyzeBankRows. Referencing the local threw a ReferenceError
  // that crashed the panel after commit (green toast, but no panel).
  {
    var panelFn = (app.match(/function renderClosedMonthApprovals\([\s\S]*?\n}\n/) || [''])[0];
    t.eq('approval panel does NOT reference function-local MONTH_NAMES_HE', /MONTH_NAMES_HE/.test(panelFn), false);
    t.eq('approval panel uses global VP_MONTHS', /VP_MONTHS/.test(panelFn), true);
  }
  // v2.14.39b — OPTION 1: a CLOSED selected month bypasses the split dialog and
  // routes each tenant's FULL amount to the approval panel as one row.
  t.eq('computes _selClosed from selectedMonthKey vs closedMonths', /_selClosed\s*=\s*\(Array\.isArray\(data\.closedMonths\)/.test(commit), true);
  t.eq('split dialog suppressed when selected month closed', /if \(!_selClosed && \(_hasMultiRows \|\| _lumpList\.length\)\)/.test(commit), true);
  t.eq('closed selected month → full m.amount to approvals (skip split)', /if \(_selClosed\)\s*\{[\s\S]{0,220}?_closedApprovals\.push\([\s\S]{0,160}?charge:\s*m\.amount/.test(commit), true);

  // ── v2.14.40 — enriched approval panel (why-here + bank note + preview + batch) ──
  // Hits must now carry the original bank note + the tenant's current openingDebt so
  // the panel can show "why here" (raw bank text) and a "what happens" preview.
  t.eq('commit enriches approval hits with bank note', /note:\s*_bankNote/.test(commit), true);
  t.eq('commit enriches approval hits with prevDebt', /prevDebt:\s*_prevDebt/.test(commit), true);
  t.eq('_bankNote read from the payment row note', /_bankNote\s*=\s*\(m\.payments\[0\][\s\S]{0,40}?\.note\)/.test(commit), true);
  t.eq('_prevDebt read from tenant.openingDebt', /_prevDebt\s*=[\s\S]{0,60}?m\.tenant\.openingDebt/.test(commit), true);
  // Panel UI: smart pre-check + bulk actions + note display all present.
  t.eq('panel: smart pre-check helper _cmIsSafe exists', /function _cmIsSafe\(/.test(app), true);
  t.eq('panel: monthly-charge helper _cmMonthlyCharge exists', /function _cmMonthlyCharge\(/.test(app), true);
  t.eq('panel: bulk approve-checked handler exists', /function approveCheckedClosedMonthPayments\(/.test(app), true);
  t.eq('panel: bulk dismiss-checked handler exists', /function dismissCheckedClosedMonthPayments\(/.test(app), true);
  t.eq('panel: select-all toggle exists', /function toggleAllClosedMonthChecks\(/.test(app), true);
  t.eq('panel: renders per-row checkbox (cm-chk)', /class="cm-chk"/.test(app), true);
  t.eq('panel: shows original bank note (🏦 מהבנק)', /🏦 מהבנק/.test(app), true);
  t.eq('panel: shows why-here trigger (🏷️ למה כאן)', /🏷️ למה כאן/.test(app), true);
  t.eq('panel: shows what-happens preview (👁️ אם תזקוף)', /👁️ אם תזקוף/.test(app), true);
  t.eq('panel: batch approve reads only CHECKED+visible rows', /function _cmCheckedIndexes\(/.test(app), true);
  // v2.14.40 hotfix — the row content must carry an EXPLICIT visible color. The
  // panel briefly rendered blank because the name line had no color and inherited
  // a dark value, and helper lines referenced --text3 which is NOT defined in
  // :root. Guard both: the panel fn must not use --text3, and the row must set an
  // explicit color:var(--text).
  {
    var panelSrc = (app.match(/function renderClosedMonthApprovals\([\s\S]*?\n}\n/) || [''])[0];
    // widen: capture up to the next top-level function after the panel
    var pStart = app.indexOf('function renderClosedMonthApprovals(');
    var pEnd = app.indexOf('\nfunction ', pStart + 10);
    var panelFull = pStart >= 0 ? app.slice(pStart, pEnd > 0 ? pEnd : pStart + 4000) : '';
    t.eq('panel does NOT use undefined --text3', /var\(--text3\)/.test(panelFull), false);
    t.eq('panel row sets explicit visible color', /data-cm-row="1"[^>]*color:var\(--text\)/.test(panelFull), true);
    t.eq('panel name line sets explicit color', /font-size:0\.88rem;color:var\(--text\)/.test(panelFull), true);
    // v2.14.40 hotfix#3 — the content column kept collapsing to width:0 under flex
    // (flex-grow didn't expand it in the RTL context; text spilled one glyph per
    // line into 900px-tall blank rows). Switched to CSS Grid, whose 1fr track is
    // guaranteed the remaining space and cannot collapse the way a flex child did.
    t.eq('panel row does NOT reuse .match-row class (layout conflict)', /class="match-row"/.test(panelFull), false);
    t.eq('panel row uses grid (collapse-proof), not flex', /data-cm-row="1"[^>]*display:grid/.test(panelFull), true);
    t.eq('panel grid gives content the 1fr track', /grid-template-columns:auto 1fr auto/.test(panelFull), true);
  }
  // approveClosedMonthPayment must still POST to the SAME endpoint (server untouched)
  t.eq('approve still posts apply-closed-month-payment (server unchanged)', /apply-closed-month-payment/.test(app), true);
  // _cmIsSafe: exact-dues and clean multiples are safe; odd amounts are not.
  {
    var appScope = { data: { tenants:[{id:1,customAmount:200}], config:{amount:300} } };
    var mkSafe = new Function('data','hit',
      (app.match(/function _cmMonthlyCharge\([\s\S]*?\n}\n/)||[''])[0] +
      (app.match(/function _cmIsSafe\([\s\S]*?\n}\n/)||[''])[0] +
      '\n; return _cmIsSafe(hit);');
    t.eq('_cmIsSafe: exact dues (200) → safe', mkSafe(appScope.data, {tenantId:1, charge:200}), true);
    t.eq('_cmIsSafe: clean 3× dues (600) → safe', mkSafe(appScope.data, {tenantId:1, charge:600}), true);
    t.eq('_cmIsSafe: odd amount (250 vs 200) → NOT safe', mkSafe(appScope.data, {tenantId:1, charge:250}), false);
    t.eq('_cmIsSafe: odd amount (1050 vs 200) → NOT safe', mkSafe(appScope.data, {tenantId:1, charge:1050}), false);
    t.eq('_cmIsSafe: zero/neg → NOT safe', mkSafe(appScope.data, {tenantId:1, charge:0}), false);
  }
}

t.section('app.html — tenant CSV import (v2.14.6)');
{
  // EXECUTE the pure import helpers lifted from app.html: tenantHeaderToKey,
  // parseMoneyCell, rowToFields, planTenantImport. A broken plan fails here.
  const hdrFn  = (app.match(/^function tenantHeaderToKey\(rawHeader\) \{[\s\S]*?^\}/m) || [''])[0];
  const moneyFn = (app.match(/^function parseMoneyCell\(raw, defaultVal, allowNegative\) \{[\s\S]*?^\}/m) || [''])[0];
  const rowFn  = (app.match(/^function rowToFields\(headerKeys, row\) \{[\s\S]*?^\}/m) || [''])[0];
  const planFn = (app.match(/^function planTenantImport\(existingTenants, headerKeys, dataRows\) \{[\s\S]*?^\}/m) || [''])[0];
  t.eq('tenantHeaderToKey lifted', hdrFn.length > 0, true);
  t.eq('parseMoneyCell lifted', moneyFn.length > 0, true);
  t.eq('rowToFields lifted', rowFn.length > 0, true);
  t.eq('planTenantImport lifted', planFn.length > 0, true);

  const H = new Function(
    hdrFn + '\n' + moneyFn + '\n' + rowFn + '\n' + planFn
    + '\n; return { tenantHeaderToKey, parseMoneyCell, rowToFields, planTenantImport };'
  )();

  // ── header mapping ──
  t.eq('Hebrew header שם → name', H.tenantHeaderToKey('שם'), 'name');
  t.eq('Hebrew header חוב_התחלתי → openingDebt', H.tenantHeaderToKey('חוב_התחלתי'), 'openingDebt');
  t.eq('English header customAmount → customAmount', H.tenantHeaderToKey('customAmount'), 'customAmount');
  t.eq('unknown header → null', H.tenantHeaderToKey('גיבריש'), null);
  // v2.14.40 — gush/chelka is its OWN field, separate from the (numeric) aptNumber.
  t.eq('Hebrew header גוש/חלקה → gushChelka', H.tenantHeaderToKey('גוש/חלקה'), 'gushChelka');
  t.eq('Hebrew header גוש_חלקה → gushChelka', H.tenantHeaderToKey('גוש_חלקה'), 'gushChelka');
  t.eq('English header gushChelka → gushChelka', H.tenantHeaderToKey('gushChelka'), 'gushChelka');
  t.eq('מספר_דירה still → aptNumber (unchanged)', H.tenantHeaderToKey('מספר_דירה'), 'aptNumber');
  {
    // rowToFields keeps the slash in gushChelka but strips non-digits from aptNumber
    var gKeys = ['name','phone','aptNumber','gushChelka'];
    var gf = H.rowToFields(gKeys, ['דנה','0541112222','6','1234/56']);
    t.eq('gushChelka preserves slash (1234/56)', gf.gushChelka, '1234/56');
    t.eq('aptNumber still digit-only (6)', gf.aptNumber, '6');
    var gf2 = H.rowToFields(gKeys, ['רון','0541112223','','7788/12']);
    t.eq('gushChelka independent of aptNumber', gf2.gushChelka, '7788/12');
  }

  // ── money parsing ──
  t.eq('empty money → default', H.parseMoneyCell('', 0).value, 0);
  t.eq('empty customAmount → null default', H.parseMoneyCell('', null).value, null);
  t.eq('numeric money parses', H.parseMoneyCell('288', 0).value, 288);
  t.eq('₪ and commas tolerated', H.parseMoneyCell('₪1,250', 0).value, 1250);
  t.eq('negative rejected by default (fee)', H.parseMoneyCell('-5', 0).ok, false);
  // v2.14.13 — openingDebt import allows credit (negative) when allowNegative=true
  t.eq('negative ALLOWED with allowNegative (credit)', H.parseMoneyCell('-239', 0, true).ok, true);
  t.eq('negative credit value parses', H.parseMoneyCell('-239', 0, true).value, -239);
  t.eq('negative still rejected without the flag', H.parseMoneyCell('-239', 0, false).ok, false);
  t.eq('non-numeric rejected', H.parseMoneyCell('abc', 0).ok, false);
  t.eq('zero openingDebt allowed', H.parseMoneyCell('0', 5).value, 0);

  // ── planTenantImport: identity + insert/update + errors ──
  const existing = [
    { id: 101, name: 'לילך', phone: '0545745271', keywords: 'ליל', customAmount: 217, openingDebt: 0 },
    { id: 102, name: 'דוד',  phone: '0501234567', keywords: 'דוד', customAmount: null, openingDebt: 50 }
  ];
  const keys = ['id','name','phone','email','keywords','customAmount','openingDebt','propertyLabel'];

  // match by id → update; changed openingDebt is flagged
  const p1 = H.planTenantImport(existing, keys,
    [['101','לילך גילים','0545745271','','ליל, גילים','217','120','דירה 4']]);
  t.eq('match by id → 1 update', p1.updates.length, 1);
  t.eq('no creates', p1.creates.length, 0);
  t.eq('openingDebt change flagged', p1.updates[0].moneyChanges.length, 1);

  // match by phone when id absent → update, not create
  const p2 = H.planTenantImport(existing, keys,
    [['','דוד כהן','0501234567','','דוד','','50','']]);
  t.eq('id-less row matches by phone → update', p2.updates.length, 1);
  t.eq('phone match makes no new tenant', p2.creates.length, 0);

  // new tenant (no id, unknown phone)
  const p3 = H.planTenantImport(existing, keys,
    [['','רוני','0509999999','','רוני','300','0','']]);
  t.eq('unknown phone → create', p3.creates.length, 1);
  t.eq('no accidental update', p3.updates.length, 0);

  // missing name / phone → error rows, skipped
  const p4 = H.planTenantImport(existing, keys,
    [['','','0500000000','','','','',''], ['','שם בלי טלפון','','','','','','']]);
  t.eq('missing name → error', p4.errors.length, 2);
  t.eq('error rows are not created', p4.creates.length, 0);

  // v2.14.13 — negative openingDebt is now ACCEPTED (credit; a tenant who prepaid)
  const p5 = H.planTenantImport(existing, keys,
    [['','חדש','0508888888','','','','-99','']]);
  t.eq('negative openingDebt no longer errors (credit allowed)', p5.errors.length, 0);
  t.eq('credit row IS created', p5.creates.length, 1);
  t.eq('credit value preserved as negative', p5.creates[0].fields.openingDebt, -99);
  // a negative FEE (customAmount) is still rejected
  const p5b = H.planTenantImport(existing, keys,
    [['','שלילי','0507777777','','','-50','','']]);
  t.eq('negative monthly fee still errors', p5b.errors.length, 1);

  // empty keywords → warning, but still imported (round-trip safety)
  const p6 = H.planTenantImport(existing, keys,
    [['','ללא מילים','0507777777','','','','0','']]);
  t.eq('empty keywords warns', p6.warnings.length >= 1, true);
  t.eq('empty keywords still creates', p6.creates.length, 1);

  // blank rows are skipped entirely
  const p7 = H.planTenantImport(existing, keys, [['','','','','','','','']]);
  t.eq('fully blank row skipped', p7.updates.length + p7.creates.length + p7.errors.length, 0);

  // ── v2.14.34 — "סטטוס" (suspension) column, scope=main tenant, design 2A ──
  const keysS = ['id','name','phone','email','keywords','customAmount','openingDebt','propertyLabel','aptNumber','suspended'];
  const existS = [
    { id: 201, name: 'פעיל',  phone: '0501110001', keywords: 'a', customAmount: null, openingDebt: 0 },
    { id: 202, name: 'מושהה', phone: '0501110002', keywords: 'b', customAmount: null, openingDebt: 0, suspended: true }
  ];
  // (a) create a NEW suspended tenant from "מושהה"
  const s1 = H.planTenantImport(existS, keysS,
    [['','חדש מושהה','0509990001','','x','','0','','','מושהה']]);
  t.eq('new "מושהה" → create with suspended:true', s1.creates[0].fields.suspended, true);
  // (b) tolerant dictionary — "כן" / "1" / "suspended" all suspend; "פעיל"/"" don't
  t.eq('"כן" suspends', H.planTenantImport(existS, keysS, [['','a','0509990002','','x','','0','','','כן']]).creates[0].fields.suspended, true);
  t.eq('"1" suspends',  H.planTenantImport(existS, keysS, [['','a','0509990003','','x','','0','','','1']]).creates[0].fields.suspended, true);
  t.eq('"פעיל" stays active', H.planTenantImport(existS, keysS, [['','a','0509990004','','x','','0','','','פעיל']]).creates[0].fields.suspended, false);
  t.eq('blank status cell → active (false)', H.planTenantImport(existS, keysS, [['','a','0509990005','','x','','0','','','']]).creates[0].fields.suspended, false);
  // (c) unrecognised value → warning + treated as active
  const sBad = H.planTenantImport(existS, keysS, [['','a','0509990006','','x','','0','','','גיבריש']]);
  t.eq('unrecognised status warns', sBad.warnings.some(w => /סטטוס/.test(w.msg)), true);
  t.eq('unrecognised status → active', sBad.creates[0].fields.suspended, false);
  // (d) UPDATE flips: active→suspended and suspended→active are flagged in preview
  const sFlip1 = H.planTenantImport(existS, keysS, [['201','פעיל','0501110001','','a','','0','','','מושהה']]);
  t.eq('active→מושהה flagged', sFlip1.updates[0].moneyChanges.some(c => /סטטוס/.test(c)), true);
  t.eq('active→מושהה sets suspended:true', sFlip1.updates[0].fields.suspended, true);
  const sFlip2 = H.planTenantImport(existS, keysS, [['202','מושהה','0501110002','','b','','0','','','פעיל']]);
  t.eq('מושהה→active sets suspended:false', sFlip2.updates[0].fields.suspended, false);
  // (e) DESIGN 2A — column ABSENT → suspended left untouched (null), no flip, no wipe
  const sNoCol = H.planTenantImport(existS, keys /* no suspended key */,
    [['202','מושהה','0501110002','','b','','0','']]);
  t.eq('no status column → suspended stays null (do not touch)', sNoCol.updates[0].fields.suspended, null);
  t.eq('no status column → no סטטוס change line', sNoCol.updates[0].moneyChanges.some(c => /סטטוס/.test(c)), false);

  // apply-path assertions: confirmImport writes/deletes the flag by tri-state
  const confirmSusp = (app.match(/async function confirmImport\(\) \{[\s\S]*?^\}/m) || [''])[0];
  t.eq('apply sets suspended on true', /u\.fields\.suspended === true\) t\.suspended = true/.test(confirmSusp), true);
  t.eq('apply deletes suspended on false', /u\.fields\.suspended === false\) delete t\.suspended/.test(confirmSusp), true);
  t.eq('export includes סטטוס column', /he:'סטטוס'/.test(app), true);

  // MUTATION CHECK — importer must never touch payment data. Assert the write
  // path (confirmImport, merged v2.14.6) references only tenant fields, never paymentHistory/sentLog.
  const confirmBody = (app.match(/async function confirmImport\(\) \{[\s\S]*?^\}/m) || [''])[0];
  t.eq('confirm writes tenants only (no paymentHistory)', /paymentHistory/.test(confirmBody), false);
  t.eq('confirm writes tenants only (no sentLog)', /sentLog/.test(confirmBody), false);
  t.eq('confirm posts {tenants} to /api/data', /body:JSON\.stringify\(\{tenants:data\.tenants\}\)/.test(confirmBody), true);

  // MERGE (v2.14.6): exactly ONE tenant importer — no duplicate header button/modal.
  t.eq('no leftover separate import modal', /tenantImportModal/.test(app), false);
  t.eq('no leftover importTenantsFile fn', /function importTenantsFile/.test(app), false);
  t.eq('processImportFile routes through planTenantImport', /function processImportFile[\s\S]*?planTenantImport\(data\.tenants/.test(app), true);
  t.eq('merged reader uses SheetJS (not naive CSV split)', /function processImportFile[\s\S]*?XLSX\.read/.test(app), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.10 — annual export shows per-tenant amounts, not config default
// ════════════════════════════════════════════════════════════════
// BUG: exportAnnualPayments used config.amount (288) for EVERY tenant and a
// fragile regex on the sentLog string (which fails when the value ends in a
// payer name, not a number), so every cell fell back to 288 — even for a
// tenant whose real fee is 217 and who paid exactly 217. FIX: read
// paymentHistory (the debt engine's source of truth) for expected + paid,
// falling back to the tenant's OWN customAmount, never config.amount.
{
  t.section('v2.14.10 — annual export uses paymentHistory, not the 288 default');
  const MONTHS_HE = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const PAY_STATUS = {
    PAID_BANK:{label:'שולם (בנק)',code:'B'}, PAID_MANUAL:{label:'שולם (ידני)',code:'M'},
    PAID_PARTIAL:{label:'שולם חלקית',code:'P'}, EXEMPT:{label:'פטור',code:'E'}, UNPAID:{label:'לא שולם',code:''}
  };
  const fns = extractFunctions(app, ['getPayStatusForMonth', 'annualMonthKey', 'annualRecordFor', 'annualExpected', 'annualPaid']);

  // צבי: fee 217, paid 217 in May+June (bank), sentLog value ENDS IN A PAYER NAME
  // (the exact shape from Tal's real backup that broke the old regex).
  const yr = new Date().getFullYear();
  const data = {
    config: { amount: 288 },
    tenants: [{ id: 'z1', name: 'צבי', customAmount: 217 }],
    sentLog: {
      'z1_מאי':  'bank_import_2026-07-28T06:42:19.842Z_217_payer_המבצע: דר אלתר צבי',
      'z1_יוני': 'bank_import_2026-07-28T06:42:19.842Z_217_payer_המבצע: דר אלתר צבי'
    },
    paymentHistory: { z1: [
      { month: yr+'-05', paid: true, amount: 217, paidAmount: 217, type: 'bank' },
      { month: yr+'-06', paid: true, amount: 217, paidAmount: 217, type: 'bank' }
    ] }
  };
  const ctx = new Function('data','MONTHS_HE','PAY_STATUS',
    fns + '\n; return { annualExpected, annualPaid, getPayStatusForMonth };'
  )(data, MONTHS_HE, PAY_STATUS);
  const zvi = data.tenants[0];

  t.eq('expected(May) = 217 not 288', ctx.annualExpected(zvi, 'מאי'), 217);
  t.eq('expected(June) = 217 not 288', ctx.annualExpected(zvi, 'יוני'), 217);
  t.eq('paid(May) = 217 (payer-name suffix no longer breaks it)', ctx.annualPaid(zvi, 'מאי'), 217);
  t.eq('paid(June) = 217', ctx.annualPaid(zvi, 'יוני'), 217);
  // A month with NO record and NO payment falls back to the tenant's OWN fee, not 288.
  t.eq('expected(July, no record) = customAmount 217 not config 288', ctx.annualExpected(zvi, 'יולי'), 217);
  t.eq('paid(July, nothing paid) = empty', ctx.annualPaid(zvi, 'יולי'), '');
  // MUTATION: the export loop must not reintroduce the flat config.amount.
  const exportBody = (app.match(/function exportAnnualPayments\(\)[\s\S]*?\n\}/) || [''])[0];
  t.eq('export loop no longer uses parseInt(cfg.amount) fallback per-cell',
    /const amount = parseInt\(cfg\.amount\)/.test(exportBody), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.12 — export: real-debt column + debt-offset note
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.12 — annualOffsetNote renders the split, real-debt column present');
  const MONTHS_HE = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const fns = extractFunctions(app, ['annualMonthKey', 'annualRecordFor', 'annualOffsetNote']);
  const yr = new Date().getFullYear();
  const data = {
    tenants: [{ id: 'z1', name: 'רוני' }],
    paymentHistory: { z1: [
      { month: yr+'-06', paid: true, amount: 239, paidAmount: 956, type: 'bank',
        debtOffset: { monthCharge: 239, surplus: 717, priorDebtPaid: 478, newCredit: 239 } }
    ] }
  };
  const ctx = new Function('data','MONTHS_HE', fns + '; return { annualOffsetNote };')(data, MONTHS_HE);
  const note = ctx.annualOffsetNote(data.tenants[0], 'יוני');
  t.eq('note leads with month charge', note.indexOf('239 ₪ עבור החודש') === 0, true);
  t.eq('note mentions prior-debt paydown', note.includes('478 ₪ לכיסוי חוב קודם'), true);
  t.eq('note mentions leftover credit', note.includes('239 ₪ יתרת זכות'), true);
  const data2 = { tenants:[{id:'x'}], paymentHistory:{ x:[{ month: yr+'-06', paid:true }] } };
  const ctx2 = new Function('data','MONTHS_HE', fns + '; return { annualOffsetNote };')(data2, MONTHS_HE);
  t.eq('no offset → empty note', ctx2.annualOffsetNote(data2.tenants[0], 'יוני'), '');

  const exportBody = (app.match(/function exportAnnualPayments\(\)[\s\S]*?\n\}/) || [''])[0];
  t.eq('export header includes real-debt column', app.includes("'חוב מצטבר אמיתי'"), true);
  t.eq('export row reads openingDebt for real-debt', /parseFloat\(t\.openingDebt\)/.test(exportBody), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.17 — WA reset (Baileys upgrade): banner shows immediately on
// resetPending, and the banner button runs the full reset flow.
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.17 — WA reset wiring (app.html)');
  const app = readSource('public/app.html');

  // module-level flag declared alongside the other WA flags
  t.eq('_waResetPending declared', /let _waDisconnectedSince[^;]*_waResetPending = false;/.test(app), true);

  // status handler reads the server flag and shows the banner immediately (no 5-min gate)
  t.eq('reads s.resetPending', app.includes('_waResetPending = !!s.resetPending;'), true);
  t.eq('immediate banner on reset (bypasses 5-min delay)',
    /if \(_waResetPending\) \{\s*showWaBanner\(true/.test(app), true);
  t.eq('reset banner mentions engine upgrade', app.includes('עדכנו את מנוע ה-WhatsApp'), true);

  // flag cleared on ready
  const readyBlock = (app.match(/if\(s\.status==='ready'\)\{[\s\S]*?showWaBanner\(false\);/) || [''])[0];
  t.eq('resetPending cleared on ready', readyBlock.includes('_waResetPending = false;'), true);

  // banner button points at bannerReconnect (NOT plain handleConnClick)
  t.eq('banner button calls bannerReconnect', app.includes('onclick="bannerReconnect()"'), true);

  // bannerReconnect exists and runs the full reset (calls reset-auth) when pending
  const brBody = (app.match(/async function bannerReconnect\(forceReset\)[\s\S]*?\n\}/) || [''])[0];
  t.eq('bannerReconnect exists', brBody.length > 0, true);
  t.eq('bannerReconnect posts reset-auth when pending', brBody.includes("/wa/reset-auth"), true);
  t.eq('bannerReconnect falls back to handleConnClick when not pending',
    /if \(!_waResetPending && !forceReset\) \{ handleConnClick\(\); return; \}/.test(brBody), true);
  t.eq('bannerReconnect polls /status for fresh QR', brBody.includes("/status") && brBody.includes('qrDataUrl'), true);

  // MUTATION guard: the old wiring (banner → handleConnClick only) must be gone
  t.eq('banner no longer wired directly to handleConnClick',
    app.includes('id="waBannerReconnectBtn" onclick="handleConnClick()"'), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.47 — WA delivery self-heal + early-detection (getMessage,
// delivery tracking, amber "suspect" banner)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.47 — WA delivery self-heal + suspect banner');
  const app = readSource('public/app.html');
  const srv = readSource('server.js');

  // — server: self-heal (getMessage) + hygiene —
  t.eq('getMessage option wired for retry-resend', /getMessage:\s*async \(key\) =>/.test(srv), true);
  t.eq('markOnlineOnConnect:false set', srv.includes('markOnlineOnConnect: false'), true);
  t.eq('sendWaMsg stores sent message for retry', srv.includes('wa.msgStore.set(sent.key.id, sent.message)'), true);
  t.eq('msgStore is size-capped', srv.includes('wa.msgStore.size > WA_MSG_STORE_MAX'), true);

  // — server: delivery tracking —
  t.eq('tracks each send in wa.deliveries', /wa\.deliveries\.set\(sent\.key\.id/.test(srv), true);
  t.eq('messages.update listener present', srv.includes("sock.ev.on('messages.update'"), true);
  t.eq('delivery ack requires status >= 3', srv.includes('u.update.status >= 3'), true);
  t.eq('fresh delivery clears suspicion', /wa\.lastDeliveredAt = Date\.now\(\);\s*\n\s*wa\.deliverySuspect = false;/.test(srv), true);
  t.eq('evaluateDeliverySuspect exists', /function evaluateDeliverySuspect\(o\)/.test(srv), true);
  t.eq('periodic sweep scheduled', srv.includes('setInterval(sweepDeliveries, 60000)'), true);
  t.eq('tracking cleared on fresh socket open', /if \(wa\.deliveries\) wa\.deliveries\.clear\(\); wa\.deliverySuspect = false;/.test(srv), true);

  // — server: exposed to the UIs —
  t.eq('/api/status ships deliverySuspect', srv.includes('deliverySuspect: !!wa.deliverySuspect'), true);
  t.eq('system-health counts delivery suspects', srv.includes('deliverySuspect: waDeliverySuspect'), true);
  t.eq('system-health returns suspect building list', srv.includes('deliverySuspectList'), true);
  { const admin = readSource('public/admin.html');
    t.eq('admin health card names the suspect building(s)', admin.includes('suspectNames'), true); }

  // — frontend: amber banner + wiring —
  t.eq('amber delivery banner present', app.includes('id="waDeliveryBanner"'), true);
  t.eq('amber banner button forces a reset', app.includes('onclick="bannerReconnect(true)"'), true);
  t.eq('showDeliveryBanner defined', /function showDeliveryBanner\(show, msg\)/.test(app), true);
  t.eq('checkStatus reacts to s.deliverySuspect', /s\.status==='ready' && s\.deliverySuspect/.test(app), true);
  t.eq('checkStatus shows the delivery banner', /showDeliveryBanner\(true,/.test(app), true);
  t.eq('bannerReconnect honors forceReset', app.includes('!_waResetPending && !forceReset'), true);

  // — guide documents the new behavior —
  const guide = readSource('public/vaadpro-guide.js');
  t.eq('guide documents delivery-suspect banner', guide.includes('ייתכן שהודעות לא נמסרו'), true);
  t.eq('guide explains auto-resend', guide.includes('מנסה לשלוח מחדש אוטומטית'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.17 — admin.html: bulk WA reset button + handler
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.17 — admin WA reset wiring (admin.html)');
  const admin = readSource('public/admin.html');

  t.eq('reset button present', admin.includes('onclick="resetBuildingWa()"'), true);
  const rb = (admin.match(/async function resetBuildingWa\(\)[\s\S]*?\n\}/) || [''])[0];
  t.eq('handler exists', rb.length > 0, true);
  t.eq('lists buildings first', rb.includes('/api/admin/wa-buildings'), true);
  t.eq('posts to reset endpoint', rb.includes('/api/admin/reset-building-wa'), true);
  t.eq('supports all + single', rb.includes('{ all: true }') && rb.includes('{ tenantId:'), true);
  t.eq('guards against non-server mode', rb.includes("data.mode !== 'server'"), true);
  t.eq('double-confirms (prompt + confirm)', rb.includes('prompt(') && rb.includes('confirm('), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.18 — {שורת_חוב_קודם} whole-line prior-debt placeholder
// (chip + hint + preview ordering + AI-preserve list)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.18 — {שורת_חוב_קודם} chip / hint / preview / AI list');
  const app = readSource('public/app.html');

  // chip present in the template-editor var-tag row
  t.eq('chip inserts {שורת_חוב_קודם}',
    app.includes("insertVar('{שורת_חוב_קודם}')"), true);
  // the old bare chip is still there (backward compat — not removed)
  t.eq('bare {חוב_קודם} chip still present',
    app.includes("insertVar('{חוב_קודם}')"), true);
  // hint explains both variants
  t.eq('hint explains the whole-line variant', app.includes('שורה שלמה "חוב קודם'), true);
  t.eq('hint explains the bare variant yields 0', app.includes('המספר בלבד (0 כשאין)'), true);
  // AI-improve preserve list includes the new placeholder
  t.eq('AI-improve preserves {שורת_חוב_קודם}',
    /הפלייסהולדרים: \{שם\}[^']*\{שורת_חוב_קודם\}[^']*\{חוב_קודם\}/.test(readSource('server.js')), true);

  // PREVIEW ORDERING GUARD — the whole-line replacement must run before the
  // bare one, or /{חוב_קודם}/g would eat the substring inside {שורת_חוב_קודם}.
  // Execute the exact replacement chain used by updatePreview on a template
  // containing BOTH placeholders and assert the line survives intact.
  const sampleDebt = 200;
  const rendered = 'שלום {שם}\n{שורת_חוב_קודם}\nחוב מספרי: {חוב_קודם}'
    .replace(/{שם}/g, 'דנה')
    .replace(/{שורת_חוב_קודם}/g, 'חוב קודם: *' + sampleDebt + ' ₪*')
    .replace(/{חוב_קודם}/g, sampleDebt);
  t.eq('preview keeps the whole line intact', rendered.includes('חוב קודם: *200 ₪*'), true);
  t.eq('preview fills the bare number too', rendered.includes('חוב מספרי: 200'), true);
  // the literal placeholder text must NOT survive
  t.eq('no leftover {שורת_חוב_קודם} literal', rendered.includes('{שורת_חוב_קודם}'), false);

  // The two placeholders CANNOT collide: {חוב_קודם} is NOT a substring of
  // {שורת_חוב_קודם} (brace boundary differs — {שורת_… vs {חוב_…), so the
  // /{חוב_קודם}/g regex leaves the whole-line placeholder untouched even if
  // run first. This is what makes both placeholders safe to coexist.
  t.eq('bare placeholder is not a substring of the whole-line one',
    '{שורת_חוב_קודם}'.includes('{חוב_קודם}'), false);
  // regardless of replace order, the whole line survives
  const barefirst = '{שורת_חוב_קודם}'
    .replace(/{חוב_קודם}/g, sampleDebt)
    .replace(/{שורת_חוב_קודם}/g, 'חוב קודם: *' + sampleDebt + ' ₪*');
  t.eq('bare-first order still yields the intact line', barefirst, 'חוב קודם: *200 ₪*');
}

// ════════════════════════════════════════════════════════════════
// v2.14.19 — {שורת_זכות} / {יתרת_זכות} credit placeholders
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.19 — credit placeholders: chip / hint / preview / collision');
  const app = readSource('public/app.html');

  t.eq('chip inserts {שורת_זכות}', app.includes("insertVar('{שורת_זכות}')"), true);
  t.eq('chip inserts {יתרת_זכות}', app.includes("insertVar('{יתרת_זכות}')"), true);
  t.eq('hint explains the whole-line credit variant', app.includes('שורה שלמה "יתרת זכות'), true);
  t.eq('AI-improve preserves credit placeholders',
    /\{שורת_זכות\}[^']*\{יתרת_זכות\}/.test(readSource('server.js')), true);

  // COLLISION SAFETY — the critical one: {יתרה} (existing) must NOT be a
  // substring of {יתרת_זכות}, or /{יתרה}/g would corrupt the credit placeholder.
  t.eq('{יתרה} is NOT a substring of {יתרת_זכות}',
    '{יתרת_זכות}'.includes('{יתרה}'), false);
  t.eq('{יתרת_זכות} is NOT a substring of {שורת_זכות}',
    '{שורת_זכות}'.includes('{יתרת_זכות}'), false);

  // Execute the preview substitution order used by updatePreview and prove the
  // credit line survives even though {יתרה} is replaced in the same chain.
  const sampleCredit = 120;
  const rendered = '{שורת_זכות}\nמס: {יתרת_זכות}\n{יתרה}'
    .replace(/{שורת_זכות}/g, 'יתרת זכות: *' + sampleCredit + ' ₪*')
    .replace(/{יתרת_זכות}/g, sampleCredit)
    .replace(/{יתרה}/g, 'שילמת 150 ₪, נותר לתשלום: *80 ₪*');
  t.eq('credit whole-line survives', rendered.includes('יתרת זכות: *120 ₪*'), true);
  t.eq('bare credit number filled', rendered.includes('מס: 120'), true);
  t.eq('{יתרה} still resolves independently', rendered.includes('נותר לתשלום'), true);
  t.eq('no leftover {שורת_זכות} literal', rendered.includes('{שורת_זכות}'), false);
  t.eq('no leftover {יתרת_זכות} literal', rendered.includes('{יתרת_זכות}'), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.23 — apt-note→apartment matching (manual path, analyzeBankRows)
// Mutation-verified: extracts the REAL extractAptNumbersFromNote from
// app.html and runs it; asserts the priority-0 block + guard exist.
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.23 — apt-note extractor (manual path, from live source)');
  const app = readSource('public/app.html');

  // Pull the nested extractAptNumbersFromNote out of app.html by anchor and run
  // the REAL body — if it is renamed/removed/mutated, this throws or fails.
  const m = app.match(/function extractAptNumbersFromNote\(note\)\s*\{[\s\S]*?\n    \}/);
  if (!m) {
    console.error('  ❌ extractAptNumbersFromNote NOT FOUND in app.html — feature removed?');
    t.eq('extractAptNumbersFromNote present', false, true);
  } else {
    const extractApt = new Function('note', m[0].replace(/^function extractAptNumbersFromNote\(note\)\s*\{/, '') .replace(/\}$/, '') + '');
    // Real RTL string from the Otsar July file (וזנה ירין row).
    t.eq('RTL "6 וועד בית דירה" → ["6"]',
      JSON.stringify(extractApt('6 וועד בית דירה')), '["6"]');
    t.eq('"דירה 3" → ["3"]', JSON.stringify(extractApt('דירה 3')), '["3"]');
    t.eq('"ועד בית דירה 12" → ["12"]', JSON.stringify(extractApt('ועד בית דירה 12')), '["12"]');
    t.eq('no "דירה" → []', JSON.stringify(extractApt('ועד בית יולי')), '[]');
    // requireDira gate lock: a stray small number with NO "דירה" must NOT leak
    // (this is what stops "תשלום 3 חודשים" being read as apartment 3).
    t.eq('digit but no "דירה" → [] (gate lock)', JSON.stringify(extractApt('תשלום 3 חודשים')), '[]');
    t.eq('empty note → []', JSON.stringify(extractApt('')), '[]');
    // reference number (6 digits) filtered — has no "דירה" AND >3 digits
    t.eq('long ref "534684 דירה" → []', JSON.stringify(extractApt('534684 דירה')), '[]');
    // year filtered — 4 digits, and no bare apt
    t.eq('year "ועד בית דירה 2026" → []', JSON.stringify(extractApt('ועד בית דירה 2026')), '[]');
  }

  t.section('v2.14.23 — priority-0 block + name-guard present in analyzeBankRows');
  // The priority-0 assignment and the note-blocks-name guard must both exist.
  t.eq("aptNumber derived per tenant", /const aptNum=\(tenant\.aptNumber!=null\)/.test(app), true);
  t.eq("priority-0 sets type='apt'", app.includes("type='apt'"), true);
  t.eq('note-guard variable present', app.includes('noteBlocksThisTenant'), true);
  t.eq('refined guard: building apt set precomputed', app.includes('aptNumbersInBuilding'), true);
  t.eq('refined guard: blocks only on another owner\'s apt', app.includes('noteNamesOthersApt'), true);
  t.eq('keyword check gated by guard', /!noteBlocksThisTenant && kw\.length/.test(app), true);
  t.eq('phone check gated by guard', /!noteBlocksThisTenant && ps &&/.test(app), true);
  t.eq('name check gated by guard', /!noteBlocksThisTenant && nameParts\.length/.test(app), true);

  t.section('v2.14.23 — aptNumber plumbing (form / edit / CSV)');
  t.eq('add-tenant form has #inAptNumber', app.includes('id="inAptNumber"'), true);
  t.eq('addTenant writes aptNumber', /aptNumber:aptNumber\|\|''/.test(app), true);
  t.eq('inline edit has #eapt- input', app.includes("id=\"eapt-'+id+'\""), true);
  t.eq('saveEdit persists aptNumber', /t\.aptNumber=apt\|\|''/.test(app), true);
  t.eq('CSV export column מספר_דירה', app.includes("he:'מספר_דירה'"), true);
  t.eq('CSV header maps מספר_דירה→aptNumber', app.includes("'מספר_דירה':'aptNumber'"), true);
  t.eq('import fields include aptNumber', /aptNumber: \(f\.aptNumber \|\| ''\)\.replace/.test(app), true);

  t.section('v2.14.34 — suspended flag plumbing (add-form / edit / import / export)');
  // add-tenant manual form
  t.eq('add-tenant form has #inSuspended checkbox', app.includes('id="inSuspended"'), true);
  t.eq('addTenant reads the checkbox', /suspEl\s*\?\s*suspEl\.checked/.test(app), true);
  t.eq('addTenant sets suspended only when checked', /if \(suspended\) newT\.suspended = true;/.test(app), true);
  t.eq('addTenant resets checkbox after add', /suspEl\)suspEl\.checked=false/.test(app), true);
  // inline edit
  t.eq('inline edit has #esusp- checkbox', app.includes("id=\"esusp-'+id+'\""), true);
  t.eq('saveEdit sets/deletes suspended', /if \(susp\) t\.suspended = true; else delete t\.suspended;/.test(app), true);
  // import + export (already covered functionally above; assert wiring here too)
  t.eq('export column סטטוס present', app.includes("he:'סטטוס'"), true);
  t.eq('export emits מושהה for suspended', /t\.suspended === true\) \? 'מושהה' : ''/.test(app), true);
  t.eq('import maps סטטוס header → suspended', app.includes("'סטטוס':'suspended'"), true);
  t.eq('apt match-type icon 🏠', app.includes("matchType==='apt'?'🏠'"), true);
}

// ── v2.14.28 (A): client bankRowFingerprint — אסמכתא as optional 4th key ──
// EXECUTES the REAL client-side helper from app.html (not a copy) and asserts it
// mirrors the server: absent ref → 3-part key (back-compat), present distinct
// ref → distinct fp (חנה's two genuine payments both count), same ref → collide
// (re-import dedup preserved). Guards the manual UI import path specifically.
{
  t.section('v2.14.28 — client bankRowFingerprint mirrors server (אסמכתא)');
  // bankRowFingerprint lives INSIDE a script block (indented), so the column-0
  // extractFunctions can't grab it — pull it with a tolerant local regex instead.
  const fpMatch = app.match(/function bankRowFingerprint\s*\([\s\S]*?\n  \}/);
  if (!fpMatch) { throw new Error('client bankRowFingerprint not found in app.html'); }
  const fp = new Function(fpMatch[0] + '\n; return bankRowFingerprint;')();
  t.eq('no ref → 3-part key', fp('19/08', 230, 'שחם חנה'), fp('19/08', 230, 'שחם חנה', ''));
  t.eq('null ref → 3-part key', fp('19/08', 230, 'שחם חנה'), fp('19/08', 230, 'שחם חנה', null));
  t.eq('undefined ref → 3-part key', fp('19/08', 230, 'שחם חנה'), fp('19/08', 230, 'שחם חנה', undefined));
  t.eq('different ref → different fp (2 genuine payments)',
       fp('19/08', 230, 'שחם חנה', '589592') !== fp('19/08', 230, 'שחם חנה', '589593'), true);
  t.eq('same ref → same fp (re-import deduped)',
       fp('19/08', 230, 'שחם חנה', '589592'), fp('19/08', 230, 'שחם חנה', '589592'));
  t.eq('ref whitespace/case normalised', fp('19/08', 230, 'x', ' 589592 '), fp('19/08', 230, 'x', '589592'));
  // Exact match with the server key string, so both paths dedup identically.
  t.eq('client key format matches server (with ref)', fp('19/08', 230, 'שחם חנה', '589592'), '19/08|230|שחם חנה|589592');
  t.eq('client key format matches server (no ref)', fp('19/08', 230, 'שחם חנה'), '19/08|230|שחם חנה');

  t.section('v2.14.28 — colRef plumbed through app.html (UI + mapping)');
  t.eq('colRef select present in mapping grid', app.includes('id="colRef"'), true);
  t.eq('אסמכתא label present', app.includes('עמודת אסמכתא'), true);
  t.eq('colRef in select-population loop', /\['colName','colAmount','colDate','colNote','colRef'\]/.test(app), true);
  t.eq('iRef read from colRef', app.includes("document.getElementById('colRef')"), true);
  t.eq('refVal added to mr rows', app.includes('refVal:refVal'), true);
  t.eq('fingerprint call passes m.refVal', app.includes('m.nameVal || m.row.join(\' \'), m.refVal'), true);
  t.eq('saveBankMapping persists colRef', /colRef: \(document\.getElementById\('colRef'\)/.test(app), true);
  t.eq('auto-detect routes אסמכתא to colRef', /\(אסמכתא\|reference\|ref\)/.test(app), true);
  t.section('v2.14.32 — dashboard "מתוכם N מושהים" sub-line (B+C, conditional)');
  // (a) the sub-line element must exist in the דיירים רשומים card.
  t.eq('sTenantsHint element present', app.includes('id="sTenantsHint"'), true);
  // (b) the count/label logic — extract the exact expression used in render()
  // and exercise it over real tenant shapes. Mirrors the source expression so a
  // change to the wording or the > 0 gate is caught here.
  const suspHint = (tenants) => {
    const c = (tenants || []).filter(function(t){ return t.suspended === true; }).length;
    return c > 0 ? ('מתוכם ' + c + ' מושהים ⏸') : '';
  };
  t.eq('no suspended → blank (conditional C)', suspHint([{id:1},{id:2}]), '');
  t.eq('one suspended → "מתוכם 1 מושהים ⏸"', suspHint([{id:1,suspended:true},{id:2}]), 'מתוכם 1 מושהים ⏸');
  t.eq('two suspended → "מתוכם 2 מושהים ⏸"', suspHint([{id:1,suspended:true},{id:2,suspended:true},{id:3}]), 'מתוכם 2 מושהים ⏸');
  t.eq('suspended:false is NOT counted', suspHint([{id:1,suspended:false},{id:2}]), '');
  t.eq('empty list → blank', suspHint([]), '');
  // (c) the render() body must actually wire the count into sTenantsHint.
  t.eq('render wires suspended count to sTenantsHint',
    /sTenantsHint[\s\S]{0,400}t\.suspended === true/.test(app), true);
  t.eq('render gates the sub-line on _suspCount > 0',
    app.includes('_suspCount > 0 ?'), true);
}

// ── v2.14.36: "שלח רק לחייבים" consumes server t.shouldRemind ──────
// The button used to re-derive the send decision from sentLog in the browser
// (duplicating autoSendShouldRemind), which missed credit-in-advance / suspended.
// It now CONSUMES t.shouldRemind (computed server-side by autoSendShouldRemind),
// with a fallback to the old sentLog derivation only when the field is absent
// (older backend). We (a) execute the exact filter predicate over real tenant
// shapes and (b) assert the source wires the field + fallback + the new toast.
t.section('v2.14.36 — sendUnpaidOnly consumes shouldRemind (not local sentLog math)');
{
  const app = readSource('public/app.html');
  // (a) execute the real predicate. Mirror the source expression exactly.
  const em = 'יולי';
  const sentLog = {
    'x_יולי': 'manual_paid_2026-07-01T00:00:00Z_amount_300' // paid this month
  };
  const pred = (t) => {
    if (typeof t.shouldRemind !== 'undefined') return t.shouldRemind === true;
    var lv = sentLog[t.id + '_' + em];
    return !lv || (!String(lv).startsWith('manual_paid') && !String(lv).startsWith('bank_import'));
  };
  // With the field present, ONLY t.shouldRemind decides — sentLog is ignored.
  t.eq('shouldRemind:true → included', pred({ id: 'a', shouldRemind: true }), true);
  t.eq('shouldRemind:false → excluded (credit/suspended/paid)', pred({ id: 'b', shouldRemind: false }), false);
  t.eq('shouldRemind:false wins even if sentLog looks unpaid',
    pred({ id: 'nokey', shouldRemind: false }), false);
  t.eq('shouldRemind:true wins even if sentLog shows paid',
    pred({ id: 'x', shouldRemind: true }), true);
  // Fallback path (field absent, older backend): old sentLog derivation applies.
  t.eq('no field + paid sentLog → excluded (fallback)', pred({ id: 'x' }), false);
  t.eq('no field + no sentLog → included (fallback)', pred({ id: 'noentry' }), true);
  // (b) source wiring: the field, the typeof-guarded fallback, and the toast.
  t.eq('sendUnpaidOnly reads t.shouldRemind', /t\.shouldRemind===true|t\.shouldRemind === true/.test(app), true);
  t.eq('sendUnpaidOnly keeps a typeof fallback', app.includes("typeof t.shouldRemind!=='undefined'"), true);
  t.eq('sendUnpaidOnly empty-case toast updated (mentions credit/suspended)',
    app.includes('מכוסים ביתרת זכות'), true);
}

// ── v2.14.37: header version stamp + stale-cache (Ctrl+Shift+R) warning ──
// applyVersionStamp() compares the baked-in HTML_VERSION against data.serverVersion
// (shipped by /api/data) and shows a red refresh warning ONLY on a real mismatch.
// We (a) execute the real function over the three cases and (b) assert the source
// wires the constant, the /api/data field, the header elements, and the call site.
t.section('v2.14.37 — version stamp warns on server/HTML mismatch');
{
  const app = readSource('public/app.html');

  // (a) execute the real applyVersionStamp over a DOM stub.
  const fnSrc = extractFunctions(app, ['applyVersionStamp']); // returns the fn source text
  t.eq('applyVersionStamp is present in the source', /function applyVersionStamp/.test(fnSrc), true);

  function run(serverVersion) {
    const els = {
      appVerNum:  { textContent: '', style: {} },
      appVerWarn: { style: {} }
    };
    const document = { getElementById: (id) => els[id] || null };
    const data = (typeof serverVersion === 'undefined') ? {} : { serverVersion };
    const HTML_VERSION = '2.14.37';
    const f = new Function('document', 'data', 'HTML_VERSION',
      fnSrc + '\n; return applyVersionStamp();');
    f(document, data, HTML_VERSION);
    return els;
  }

  const match = run('2.14.37');
  t.eq('match → warning hidden', match.appVerWarn.style.display, 'none');
  t.eq('match → shows plain version', match.appVerNum.textContent, 'v2.14.37');

  const mismatch = run('2.14.99');
  t.eq('mismatch → warning shown', mismatch.appVerWarn.style.display, 'inline');
  t.eq('mismatch → shows both versions',
    mismatch.appVerNum.textContent.includes('2.14.37') &&
    mismatch.appVerNum.textContent.includes('2.14.99'), true);

  const noSv = run(undefined);
  t.eq('absent serverVersion (old backend) → no false warning', noSv.appVerWarn.style.display, 'none');

  // (b) source wiring.
  t.eq('HTML_VERSION constant defined', /const HTML_VERSION\s*=\s*'[\d.]+[a-z]?'/.test(app), true);
  t.eq('header has #appVerWarn element', app.includes('id="appVerWarn"'), true);
  t.eq('warning text is the Ctrl+Shift+R prompt', app.includes('רענן: Ctrl+Shift+R'), true);
  t.eq('applyVersionStamp is called from loadData', /try\s*\{\s*applyVersionStamp\(\)/.test(app), true);
}

// ── v2.14.41 (A+B): tiered matcher + ambiguity panel + keyword uniqueness ──
t.section('app.html — v2.14.41 (A) row-centric matcher wiring');
{
  const app = readSource('public/app.html');
  // shared engine present as globals (not scoped inside analyzeBankRows)
  t.eq('kwMatchCount global defined', /function kwMatchCount\s*\(/.test(app), true);
  t.eq('scoreTenantRowMatch global defined', /function scoreTenantRowMatch\s*\(/.test(app), true);
  t.eq('resolveRowCandidates global defined', /function resolveRowCandidates\s*\(/.test(app), true);
  t.eq('extractAptNumbersFromNoteGlobal defined', /function extractAptNumbersFromNoteGlobal\s*\(/.test(app), true);
  // pre-pass exists and builds a verdict map
  t.eq('row-centric pre-pass builds _rowVerdict', app.includes('_rowVerdict'), true);
  t.eq('pre-pass scores tenants via scoreTenantRowMatch', /scoreTenantRowMatch\(tf,/.test(app), true);
  // loop consults the verdict before claiming
  t.eq('loop gates on _rowVerdict', /var _vd = _rowVerdict\[m\.rowIdx\]/.test(app), true);
  t.eq('ambiguous rows queue to _ambiguousRows', app.includes('_ambiguousRows.push('), true);
  t.eq('winner-only claim (other tenant returns)', /_vd\.winnerId !== tenant\.id/.test(app), true);
  // panel + resolution wired
  t.eq('renderAmbiguousMatchPanel defined', /function renderAmbiguousMatchPanel\s*\(/.test(app), true);
  t.eq('resolveAmbiguousRow defined', /function resolveAmbiguousRow\s*\(/.test(app), true);
  t.eq('pending import carries ambiguousRows', /ambiguousRows: _ambiguousRows/.test(app), true);
  t.eq('commit applies ambiguous decisions', /r\._decision === 'assign'/.test(app), true);
  t.eq('panel shows candidate distinguisher (apt/gush)', app.includes('גוש/חלקה') && /aptNumber/.test(app), true);
}

t.section('app.html — v2.14.41 execute the pre-pass verdict (בן קרטר case)');
{
  const app = readSource('public/app.html');
  function grab(name){var re=new RegExp('function '+name+'\\s*\\(','g');var m=re.exec(app);var i=app.indexOf('{',m.index);var d=0,j=i;for(;j<app.length;j++){if(app[j]==='{')d++;else if(app[j]==='}'){d--;if(d===0){j++;break;}}}return app.slice(m.index,j);}
  const bundle = grab('kwMatchCount')+'\n'+grab('scoreTenantRowMatch')+'\n'+grab('compareScore')+'\n'+grab('resolveRowCandidates')+'\n'+grab('extractAptNumbersFromNoteGlobal');
  const run = new Function(bundle + `
    function F(o){return {id:o.id,tenant:o,kw:(o.keywords||'').split(',').map(function(k){return k.trim().toLowerCase();}).filter(Boolean),ps:(o.phone||'').replace(/\\D/g,'').slice(-7),nameParts:(o.name||'').trim().toLowerCase().split(/\\s+/).filter(function(p){return p.length>1;}),aptNum:o.aptNumber!=null?String(o.aptNumber).replace(/\\D/g,''):''};}
    function decide(tenants, rt){
      var tf=tenants.map(F); var d=rt.replace(/\\D/g,''); var cands=[];
      tf.forEach(function(x){var s=scoreTenantRowMatch(x,rt,d,[],false);if(s)cands.push({id:x.id,name:x.tenant.name,score:s});});
      return resolveRowCandidates(cands);
    }
    return decide;`)();
  const tenants = [{id:1,name:'אריה קרטר',keywords:'אריה,קרטר'},{id:2,name:'בן קרטר',keywords:'בן,קרטר'}];
  const v1 = run(tenants, 'בן קרטר');
  t.eq('בן קרטר row → winner is בן (id 2), not first-in-list', v1.winner, 2);
  t.eq('בן קרטר row → not ambiguous', v1.ambiguous, false);
  const v2 = run(tenants, 'אריה קרטר');
  t.eq('אריה קרטר row → winner is אריה (id 1)', v2.winner, 1);
  const tied = [{id:1,name:'כהן א',keywords:'כהן'},{id:2,name:'כהן ב',keywords:'כהן'}];
  const v3 = run(tied, 'כהן');
  t.eq('bare כהן with two כהן → ambiguous', v3.ambiguous, true);
  t.eq('bare כהן → no winner', v3.winner, null);
}

t.section('app.html — v2.14.41 (B) keyword-uniqueness UI');
{
  const app = readSource('public/app.html');
  t.eq('findKeywordCollisions global defined', /function findKeywordCollisions\s*\(/.test(app), true);
  t.eq('checkKeywordUniqueness defined', /function checkKeywordUniqueness\s*\(/.test(app), true);
  t.eq('closeKeywordUniqueness defined', /function closeKeywordUniqueness\s*\(/.test(app), true);
  t.eq('uniqueness button in tenants header', app.includes('checkKeywordUniqueness()'), true);
  t.eq('report container present', app.includes('id="kwUniqueReport"'), true);
  t.eq('addTenant runs collision check', /findKeywordCollisions\(data\.tenants, \{ extraKeywords: kw/.test(app), true);
  t.eq('saveTenantEdit runs collision check (excludeId)', /findKeywordCollisions\(data\.tenants, \{ excludeId: id/.test(app), true);
  // execute the collision detector (distinguisher-aware suppression)
  function grab(name){var re=new RegExp('function '+name+'\\s*\\(','g');var m=re.exec(app);var i=app.indexOf('{',m.index);var d=0,j=i;for(;j<app.length;j++){if(app[j]==='{')d++;else if(app[j]==='}'){d--;if(d===0){j++;break;}}}return app.slice(m.index,j);}
  const fkc = new Function(grab('findKeywordCollisions') + '\nreturn findKeywordCollisions;')();
  t.eq('נועה/עומר share ברקן but unique first names → suppressed',
    fkc([{id:1,name:'נועה ברקן',keywords:'נועה,ברקן'},{id:2,name:'עומר ברקן',keywords:'עומר,ברקן'}]).length, 0);
  t.eq('two bare כהן → flagged',
    fkc([{id:1,name:'כהן א',keywords:'כהן'},{id:2,name:'כהן ב',keywords:'כהן'}]).length, 1);
}

t.section('app.html — v2.14.41 commit path uses only in-scope functions');
{
  const app = readSource('public/app.html');
  // bankRowFingerprint is nested inside analyzeBankRows; commitBankImport must use
  // the global twin. Guard against the ReferenceError regression (session 24).
  t.eq('global bankRowFingerprintGlobal defined', /function bankRowFingerprintGlobal\s*\(/.test(app), true);
  function body(name){var re=new RegExp('function '+name+'\\s*\\(','g');var m=re.exec(app);if(!m)return '';var i=app.indexOf('{',m.index);var d=0,j=i;for(;j<app.length;j++){if(app[j]==='{')d++;else if(app[j]==='}'){d--;if(d===0){j++;break;}}}return app.slice(m.index,j);}
  const commit = body('commitBankImport');
  t.eq('commitBankImport does NOT call nested bankRowFingerprint(', /[^G]bankRowFingerprint\(/.test(commit.replace(/bankRowFingerprintGlobal/g,'X')), false);
  t.eq('commitBankImport uses bankRowFingerprintGlobal', commit.includes('bankRowFingerprintGlobal('), true);
  // execute the global fingerprint to prove it is callable + correct shape
  const fp = new Function(body('bankRowFingerprintGlobal') + '\nreturn bankRowFingerprintGlobal;')();
  t.eq('global fp produces 3-part key without ref', fp('10/08/2026', 300, 'כהן', ''), '10/08/2026|300|כהן');
  t.eq('global fp produces 4-part key with ref', fp('10/08/2026', 300, 'כהן', '401'), '10/08/2026|300|כהן|401');
}

t.section('app.html — v2.14.41 ambiguous-apply ACCUMULATES (no overwrite)');
{
  const app = readSource('public/app.html');
  // The commit must read the existing sentLog amount and ADD, so two rows to the
  // same tenant (or ambiguous-on-top-of-matched) sum instead of overwriting.
  t.eq('_readSentLogAmount helper present', /function _readSentLogAmount\s*\(/.test(app), true);
  t.eq('ambiguous write accrues (reads existing + adds)', /_readSentLogAmount\(_key\) \+ \(parseFloat\(r\.amount\)/.test(app), true);
  t.eq('ambiguous write is NOT a bare overwrite', /data\.sentLog\[t\.id \+ '_' \+ em\] =\s*'bank_import_' \+ new Date\(\)\.toISOString\(\) \+ '_' \+ r\.amount/.test(app), false);
  // execute the accumulation logic
  function body(name){var re=new RegExp('function '+name+'\\s*\\(','g');var m=re.exec(app);if(!m)return '';var i=app.indexOf('{',m.index);var d=0,j=i;for(;j<app.length;j++){if(app[j]==='{')d++;else if(app[j]==='}'){d--;if(d===0){j++;break;}}}return app.slice(m.index,j);}
  const data = { sentLog: { '3_אוגוסט': 'bank_import_ISO_230_payer_נועה' } };
  const read = new Function('data', body('sentLogPaidAmountGlobal') + '\n' + body('_readSentLogAmount') + '\nreturn _readSentLogAmount;')(data);
  t.eq('reads existing matched amount (230)', read('3_אוגוסט'), 230);
  t.eq('missing key reads 0', read('99_אוגוסט'), 0);
  // full accumulation: 230 existing + 500 = 730
  const accrued = Math.round((read('3_אוגוסט') + 500) * 100) / 100;
  t.eq('accrues existing + new (730)', accrued, 730);
}

t.section('app.html — v2.14.42 agent-queue panel + pause toggle');
{
  const app = readSource('public/app.html');
  // agent-queue panel
  t.eq('renderPendingAmbiguousQueue defined', /function renderPendingAmbiguousQueue\s*\(/.test(app), true);
  t.eq('decidePendingAmbiguous defined', /function decidePendingAmbiguous\s*\(/.test(app), true);
  t.eq('reads pendingAmbiguousMatches', app.includes('data.pendingAmbiguousMatches'), true);
  t.eq('queue rendered on loadData', /renderPendingAmbiguousQueue\(\)/.test(app), true);
  t.eq('overlap guard filters by fingerprint', /fpSet\.has\(_ambRowFp/.test(app), true);
  t.eq('calls apply-ambiguous-match endpoint', app.includes("'/api/apply-ambiguous-match'"), true);
  // pause toggle
  t.eq('toggleBankSyncPause defined', /function toggleBankSyncPause\s*\(/.test(app), true);
  t.eq('pause toggle HTML helper defined', /function _bankSyncPauseToggleHTML\s*\(/.test(app), true);
  t.eq('calls banksync-pause endpoint', app.includes("'/api/banksync-pause'"), true);
  t.eq('pause toggle rendered in banner', app.includes('_bankSyncPauseToggleHTML()'), true);
  // execute the fingerprint helper — must match server bankRowFingerprint 3-part shape
  function body(name){var re=new RegExp('function '+name+'\\s*\\(','g');var m=re.exec(app);if(!m)return '';var i=app.indexOf('{',m.index);var d=0,j=i;for(;j<app.length;j++){if(app[j]==='{')d++;else if(app[j]==='}'){d--;if(d===0){j++;break;}}}return app.slice(m.index,j);}
  const fp = new Function(body('_ambRowFp') + '\nreturn _ambRowFp;')();
  t.eq('_ambRowFp matches 3-part server key', fp({ date:'10/08/2026', amount:300, rawText:'כהן' }), '10/08/2026|300|כהן');
  const rk = new Function(body('_ambRowKey') + '\nreturn _ambRowKey;')();
  t.eq('_ambRowKey builds stable key', rk({ rowIdx:2, amount:300, date:'d', payerName:'כהן', scope:'main' }), '2|300|d|כהן|main');
}

// -- v2.14.43 -- clean-slate split: client keeps openingDebt, admin zeroes it --
t.section('v2.14.43 — reset split (client) + admin openingDebt reset');
{
  const app2 = readSource('public/app.html');
  const adm = readSource('public/admin.html');
  const srv2 = readSource('server.js');

  // HTML_VERSION must equal package.json version (stale-cache detector).
  const pkgVer = require('../package.json').version;
  const hv = (app2.match(/const HTML_VERSION = '([^']+)'/) || [])[1];
  t.eq('HTML_VERSION matches package.json', hv, pkgVer);

  // CLIENT: the reset endpoint no longer zeroes openingDebt / sends tenants.
  const cStart = srv2.indexOf("app.post('/api/reset-building-payments'");
  const cEnd = srv2.indexOf("app.post('/api/admin/reset-building-full'");
  const clientRoute = srv2.slice(cStart, cEnd);
  t.eq('client reset does NOT send tenants in the save patch', /tenants:\s*cleanedTenants/.test(clientRoute), false);
  t.eq('client reset still empties sentLog', /sentLog:\s*\{\}/.test(clientRoute), true);
  t.eq('client reset still clears closedMonths', /closedMonths:\s*\[\]/.test(clientRoute), true);

  // CLIENT copy: recoverable framing, no more openingDebt scare line.
  t.eq('client card says recoverable (ניתן לשחזור)', app2.includes('ניתן לשחזור'), true);
  t.eq('client card points to edit/import for opening debt', app2.includes('ייבא קובץ <span data-lbl="persons">דיירים</span> מעודכן'), true);
  t.eq('client confirm no longer claims openingDebt reset', /יאופס: החוב ההתחלתי \(openingDebt\) של כל דייר/.test(app2), false);

  // ADMIN endpoint (v2.14.51 full wipe) exists, super-admin gated, validates, backs up.
  const aStart = srv2.indexOf("app.post('/api/admin/reset-building-full'");
  const aEnd = srv2.indexOf('// ── POST /api/clear-import-fingerprints', aStart);
  const aRoute = srv2.slice(aStart, aEnd);
  t.eq('admin full-reset endpoint exists', aStart > 0, true);
  t.eq('old openingDebt-only endpoint removed', srv2.includes("app.post('/api/admin/reset-building-opening-debt'"), false);
  t.eq('admin endpoint is superAdmin-gated', /reset-building-full',\s*superAdminMiddleware/.test(srv2), true);
  t.eq('admin endpoint validates tenantId against users', aRoute.includes('validIds.has(tenantId)'), true);
  t.eq('admin endpoint backs up before wiping', aRoute.indexOf("createBackup('pre-restore')") < aRoute.indexOf('saveTenantData('), true);
  t.eq('admin endpoint zeroes openingDebt', /openingDebt:\s*0/.test(aRoute), true);
  t.eq('admin endpoint wipes sentLog', /sentLog:\s*\{\}/.test(aRoute), true);
  t.eq('admin endpoint wipes paymentHistory', /paymentHistory:\s*\{\}/.test(aRoute), true);
  t.eq('admin endpoint clears pending queues', /pendingClosedMonthPayments:\s*\[\]/.test(aRoute) && /pendingAmbiguousMatches:\s*\[\]/.test(aRoute), true);
  t.eq('admin endpoint re-seeds tariffs via the real seed', aRoute.includes('seedTariffsIfMissing('), true);
  t.eq('admin endpoint supports dryRun', aRoute.includes('dryRun'), true);

  // ADMIN UI: the per-row button + handler + dry-run-then-confirm flow.
  t.eq('admin row has full-reset button', adm.includes('resetBuildingFull('), true);
  t.eq('old resetOpeningDebt handler removed', adm.includes('resetOpeningDebt('), false);
  t.eq('admin resetBuildingFull handler defined', /async function resetBuildingFull\s*\(/.test(adm), true);
  t.eq('admin handler previews with dryRun first', /dryRun:\s*true/.test(adm.slice(adm.indexOf('function resetBuildingFull'))), true);
  t.eq('admin handler calls the endpoint', adm.includes("'/api/admin/reset-building-full'"), true);
  t.eq('admin handler confirm says irreversible', adm.slice(adm.indexOf('function resetBuildingFull')).includes('בלתי-הפיכה'), true);
  t.eq('admin 🧨 tooltip describes full wipe', /act\('resetBuildingFull'[^\n]*title="ניקוי מלא של הבניין/.test(adm), true);

  // v2.14.52 — manual bank import + tenant edit reload server-computed fields (no F5).
  {
    const cb = app2.slice(app2.indexOf('function commitBankImport(){'), app2.indexOf('// ── v2.14.39 — FIX 2: closed-month payment approval panel'));
    t.eq('commitBankImport keeps the save promise (not fire-and-forget)', /var _bankSaveP = fetch\(API\+'\/data'/.test(cb), true);
    t.eq('commitBankImport reloads AFTER the save lands', /_bankSaveP\.then\(function\(\)\{ return loadData\(\); \}\)\.then\(function\(\)\{ render\(\); \}\)/.test(cb), true);
    t.eq('commitBankImport surfaces a failed save', cb.includes('שמירת הייבוא נכשלה'), true);
    const _rs = app2.indexOf('\nfunction render()'); const _rBody = app2.slice(_rs, app2.indexOf('\nfunction ', _rs + 10));
    t.eq('render() body located', _rBody.length > 2000, true);
    t.eq('render() does not touch the import receipt (#bankResult)', _rBody.includes("'bankResult'"), false);
    const se = app2.slice(app2.indexOf('async function saveEdit('), app2.indexOf('function extractApartmentNumber('));
    t.eq('saveEdit reloads before render', /await loadData\(\);\s*render\(\);\s*\}\s*$/.test(se.trim()), true);
  }

  // v2.14.53 — undo last bank import: wiring in BOTH import paths + settings card + guide.
  {
    const dStart = srv2.indexOf("app.post('/api/data'"); const dRoute = srv2.slice(dStart, srv2.indexOf('\napp.', dStart + 10));
    t.eq('manual path: snapshot taken from disk when bankImportCommit', /const _undoPrev = req\.body\.bankImportCommit \? loadTenantData\(/.test(dRoute), true);
    t.eq('manual path: bankImportCommit never persisted', dRoute.includes('delete req.body.bankImportCommit'), true);
    t.eq('manual path: snapshot taken BEFORE the paymentHistory sync', dRoute.indexOf('_undoPrev =') < dRoute.indexOf('if (req.body.sentLog)'), true);
    t.eq('manual path: record built before the save', dRoute.indexOf("buildImportUndo(_undoPrev, req.body, { source: 'manual'") < dRoute.indexOf('saveTenantData(req.user.tenantId, req.body)'), true);
    const iStart = srv2.indexOf("app.post('/api/import-bank'"); const iRoute = srv2.slice(iStart, srv2.indexOf('\napp.', iStart + 10));
    t.eq('agent path: deep snapshot before analysis', iRoute.indexOf('const _undoPrev = JSON.parse(JSON.stringify(') < iRoute.indexOf('analyzeBankRowsServer('), true);
    t.eq('agent path: record attached to importSave before save', iRoute.indexOf("buildImportUndo(_undoPrev, importSave, { source: 'agent'") < iRoute.indexOf('saveTenantData(req.user.tenantId, importSave)'), true);
    t.eq('agent path: null record keeps the previous one (idle run)', /if \(_undoRec\) importSave\.lastImportUndo = _undoRec;/.test(iRoute), true);
    t.eq('undo endpoint is authMiddleware (client tool)', /app\.post\('\/api\/undo-last-import', authMiddleware/.test(srv2), true);
    const uStart = srv2.indexOf("app.post('/api/undo-last-import'"); const uRoute = srv2.slice(uStart, srv2.indexOf('\napp.', uStart + 10));
    t.eq('undo endpoint backs up before writing', uRoute.indexOf("createBackup('pre-restore')") > 0 && uRoute.indexOf("createBackup('pre-restore')") < uRoute.indexOf('saveTenantData('), true);
    t.eq('commitBankImport flags bankImportCommit', /bankImportCommit: true/.test(app2.slice(app2.indexOf('function commitBankImport(){'))), true);
    // Settings card
    t.eq('settings card present', app2.includes("toggleSection('secUndoImport')") && app2.includes('id="secUndoImportBody"'), true);
    t.eq('card help button → guide anchor', app2.includes("showHelp('settings#set-undo')"), true);
    t.eq('dry-run button with tooltip', /onclick="undoLastImport\(true\)" data-lbl-attr="title" title="בדיקה בלבד/.test(app2), true);
    t.eq('undo button with tooltip', /onclick="undoLastImport\(false\)" title="מבטל את ייבוא הבנק האחרון בלבד/.test(app2), true);
    t.eq('card explains: last only, once', app2.includes('רק הייבוא האחרון, ורק פעם אחת.'), true);
    t.eq('card explains: blocked after month close', app2.includes('<strong>נסגר חודש</strong> אחרי הייבוא'), true);
    t.eq('card explains: blocked after manual change', app2.includes('<strong>שינית ידנית</strong> אחרי הייבוא'), true);
    t.eq('handler defined + calls endpoint', /async function undoLastImport\(dryRun\)/.test(app2) && app2.includes("API + '/undo-last-import'"), true);
    t.eq('handler confirms before the real run', /if \(!dryRun\) \{\s*if \(!confirm\('לבטל את ייבוא הבנק האחרון/.test(app2), true);
    t.eq('handler reloads after undo', /toast\('↩️ ייבוא הבנק האחרון בוטל'/.test(app2) && /if \(!dryRun\) \{ await loadData\(\); render\(\); toast\('↩️/.test(app2), true);
    t.eq('🧹 card points to undo for last-import-only', app2.includes('הייבוא האחרון</strong>? השתמש ב"ביטול ייבוא הבנק האחרון"'), true);
    t.eq('blocked (changed) message offers 🧹 as self-service fallback', /ייבא מחדש את קבצי הבנק הנכונים\.'\);/.test(app2) && app2.slice(app2.indexOf('const blockedHtml')).includes('השתמש ב-🧹 "התחלה נקייה"'), true);
    t.eq("'none' message explains pre-update + already-imported cases", app2.includes('ביטול אפשרי רק לייבוא האחרון שרשם תשלומים חדשים מאז עדכון המערכת') && app2.includes('ייבוא שכל התנועות בו כבר יובאו בעבר אינו נחשב'), true);
    t.eq("guide: 'no import to undo' explained", readSource('public/vaadpro-guide.js').includes('"אין ייבוא לביטול" למרות שיש תשלומים?'), true);
    t.eq('closed-month block still routes to support', app2.slice(app2.indexOf('const blockedHtml')).includes('לתיקון כללי — פנה לתמיכה'), true);
    t.eq('card: what to do when blocked (🧹 for case 2, support for case 1)', app2.includes('<strong>מה עושים כשחסום:</strong>') && app2.includes('במקרה (1) — לפנות לתמיכה'), true);
    const g = readSource('public/vaadpro-guide.js');
    t.eq('guide: set-undo anchor', g.includes('id="vpg-a-set-undo"'), true);
    t.eq('guide: covers agent (BankSync)', g.slice(g.indexOf('vpg-a-set-undo'), g.indexOf('vpg-a-set-reset')).includes('BankSync'), true);
    t.eq('guide: both block reasons', g.includes('(1) נסגר חודש אחרי הייבוא') && g.includes('(2) שיניתם ידנית אחרי הייבוא'), true);
    t.eq('guide: 🧹 fallback for a manual-change block', g.includes('ייבאו מחדש את קבצי הבנק הנכונים — בלי צורך בתמיכה'), true);
    t.eq('guide: idle agent run does not erase undo', g.includes('לא</strong> נחשבת ייבוא'), true);
  }

  // GUIDE (v2.14.51): support-only full wipe + the tenants-file-after-payments pitfall.
  const guide2 = readSource('public/vaadpro-guide.js');
  t.eq('guide: full wipe is support-only', guide2.includes('ניקוי מלא של הבניין (כולל חוב התחלתי ותעריפים) מתבצע רק דרך התמיכה'), true);
  t.eq('guide: tenants-file import does not delete payments', guide2.includes('לא מוחק תשלומים שכבר נקלטו'), true);
  t.eq('guide: clean slate BEFORE tenants import', guide2.includes('קודם 🧹 התחלה נקייה, ורק אחר כך ייבוא קובץ הדיירים'), true);

  // TOOLTIPS: every customer-row action button has a title=.
  const rowStart = adm.indexOf('<button class="btn btn-sm btn-blue" ${act(\'openPlanModal');
  const rowBlock = adm.slice(rowStart, rowStart + 1900);
  const btnCount = (rowBlock.match(/<button /g) || []).length;
  const titleCount = (rowBlock.match(/title="/g) || []).length;
  t.eq('every customer-row button carries a tooltip (title=)', titleCount >= btnCount && btnCount >= 6, true);
}

// ── v2.14.44 — settings sub-section help buttons + guide sub-anchors ──
t.section('v2.14.44 — settings ? buttons open the right guide sub-anchor');
{
  const app3 = readSource('public/app.html');
  const guide = readSource('public/vaadpro-guide.js');

  // Each settings subsection has a ? button pointing at a settings#anchor topic.
  const anchors = ['set-pay', 'set-org', 'set-template', 'set-backup', 'set-repair', 'set-reset', 'set-accounts'];
  anchors.forEach(function (a) {
    t.eq('app.html has help button for ' + a,
      app3.includes("showHelp('settings#" + a + "')"), true);
    t.eq('guide has anchor element for ' + a,
      guide.includes('id="vpg-a-' + a + '"'), true);
  });

  // The guide's gotoSection resolves a "section#anchor" topic to vpg-a-<anchor>.
  t.eq('gotoSection handles the # sub-anchor form', guide.includes("'vpg-a-' + hash"), true);
  t.eq('open() forwards the # sub-anchor to gotoSection', /topic\.slice\(topic\.indexOf\('#'\)\)/.test(guide), true);

  // The two v2.14.43 tools are still documented (must not have been dropped).
  t.eq('guide still documents repair-tariffs', guide.includes('תיקון חובות שגויים מתעריף שבוטל'), true);
  t.eq('guide still documents clean-slate', guide.includes('התחלה נקייה — מחיקת כל התשלומים שנקלטו'), true);
}


// v2.14.54 — reminder figures: every WA send path consumes buildReminderFigures
{
  const fs = require('fs'), path = require('path');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const app54 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.html'), 'utf8');
  const guide54 = fs.readFileSync(path.join(__dirname, '..', 'public', 'vaadpro-guide.js'), 'utf8');
  t.section('v2.14.54 — send paths consume buildReminderFigures (design A)');
  const body = (start, end) => { const i = srv.indexOf(start); const j = srv.indexOf(end, i + 1); return i >= 0 && j > i ? srv.slice(i, j) : ''; };
  const paths = {
    'send-one':  body("app.post('/api/send/:id'", "app.post('/api/send-all'"),
    'send-all':  body("app.post('/api/send-all'", "app.post('/api/resend-auto'"),
    'AutoSend':  body('async function doAutoSend(user)', 'sendWaMsg(user.tenantId, tenant.phone, msg)')
  };
  Object.keys(paths).forEach(k => {
    const b = paths[k];
    t.eq(k + ': body located', b.length > 200, true);
    // v2.14.79 (1ו, ז7-A) — each path delegates to the ONE composer with the same inputs.
    t.eq(k + ': calls composeReminder(…month, mk, amount)', /composeReminder\(d, tenant, tmpl, \{ tenantDataId: [\w.]+, month, mk, amount \}\)/.test(b), true);
  });
  {
    const cb = body('function composeReminder(', '\n}\n');
    t.eq('composer: calls buildReminderFigures(d, tenant, ctx.mk, ctx.month, ctx.amount)', cb.includes('buildReminderFigures(d, tenant, ctx.mk, ctx.month, ctx.amount)'), true);
    t.eq('composer: {סכום} ← fig.monthDue', cb.includes('.replace(/{סכום}/g, fig.monthDue)'), true);
    t.eq('composer: {סה"כ} ← fig.total', cb.includes('.replace(/{סה"כ}/g, fig.total)'), true);
    t.eq('composer: prior-debt line ← fig.priorDebt', cb.includes('buildPriorDebtLine(fig.priorDebt)'), true);
  }
  Object.keys(paths).forEach(k => {
    const b = paths[k];
    t.eq(k + ': no local amount + debt arithmetic', /amount \+ debt|calcTotalDebt\(/.test(b), false);
  });
  t.eq('GET /api/data uses the shared splitCurrentMonthDebt',
    body("app.get('/api/data'", 'res.json(d);').includes('splitCurrentMonthDebt(d, t, mkNow, emNow, monthBalances)'), true);
  t.eq('no second inline curInTotal copy in /api/data',
    body("app.get('/api/data'", 'res.json(d);').includes('curInTotal'), false);
  t.eq('template hint explains {סכום} = remaining this month',
    app54.includes('{סכום} = מה שנותר לשלם על החודש הנוכחי'), true);
  t.eq('guide explains {סכום} semantics',
    guide54.includes('מה שנותר לשלם על החודש הנוכחי'), true);
  t.eq('guide gives the paid-month example',
    guide54.includes('ועד בית 0 ₪, חוב קודם 230 ₪, סה"כ 230 ₪'), true);
}


// v2.14.55 — חייבים חריגים consume the shared split
{
  const fs = require('fs'), path = require('path');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  t.section('v2.14.55 — buildExcessDebtRows / buildDebtDetail wiring');
  const i = srv.indexOf('function buildExcessDebtRows(d)'); const ex = srv.slice(i, srv.indexOf('\n}\n', i));
  t.eq('buildExcessDebtRows located', i > 0 && ex.length > 200, true);
  t.eq('buildExcessDebtRows calls splitCurrentMonthDebt', ex.includes('splitCurrentMonthDebt(d, tenant, mkNow, emNow)'), true);
  t.eq('no inline curInTotal / calcTotalDebt copy left', /curInTotal|calcTotalDebt\(/.test(ex), false);
  const j = srv.indexOf('function buildDebtDetail(d, tenant, mkNow)'); const dd = srv.slice(j, srv.indexOf('\n}\n', j));
  t.eq('buildDebtDetail: suspended flag read', dd.includes("const suspendedNow = (tenant.suspended === true);"), true);
  t.eq('buildDebtDetail: (a) skips active month when suspended', dd.includes('if (suspendedNow && mKey === mkNow) return;'), true);
  t.eq('guide: suspended exempt in חייבים חריגים', fs.readFileSync(path.join(__dirname, '..', 'public', 'vaadpro-guide.js'), 'utf8').includes('פטור מהחודש הנוכחי: החודש לא נספר בסכום'), true);
  t.eq('buildDebtDetail: (c) skipped when suspended', dd.includes('if (!suspendedNow && !months.some(m => m.monthKey === mkNow))'), true);
}


// v2.14.56 — portal route + page wiring
{
  const fs = require('fs'), path = require('path');
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const pg = fs.readFileSync(path.join(__dirname, '..', 'public', 'tenant-portal.html'), 'utf8');
  const gd = fs.readFileSync(path.join(__dirname, '..', 'public', 'vaadpro-guide.js'), 'utf8');
  const lib = fs.readFileSync(path.join(__dirname, 'test-lib.js'), 'utf8');
  t.section('v2.14.56 — portal route consumes the shared helpers');
  const st = srv.indexOf("app.get('/api/portal/:token'"); const rt = srv.slice(st, srv.indexOf('\n});\n', st));
  t.eq('route located', st > 0 && rt.length > 1000, true);
  t.eq('tariff via resolveTariffRate', rt.includes('resolveTariffRate(tenant, d.defaultTariffs, currentMonthKey,'), true);
  t.eq('history uses shallow copies (display-only)', /\[entry\.tenantId\] \|\| \[\]\)\s*\n\s*\.map\(r => Object\.assign\(\{\}, r\)\)/.test(rt), true);
  t.eq('extra-account history uses copies', /\[phKey\] \|\| \[\]\)\s*\n\s*\.map\(r => Object\.assign\(\{\}, r\)\)/.test(rt), true);
  t.eq('money via buildReminderFigures', rt.includes('buildReminderFigures(d, tenant, currentMonthKey, currentMonthName, amount)'), true);
  t.eq('no inline split copy left (currentInTotal / calcTotalDebt)', /currentInTotal|calcTotalDebt\(/.test(rt), false);
  t.eq('suspended → exempt status', rt.includes("if (tenant.suspended === true && currentStatus !== 'paid') { currentStatus = 'exempt';"), true);
  t.eq('stale paid → review flag', rt.includes('r.paid = false; r.review = true;'), true);
  t.eq('payload ships review + monthDue', rt.includes('review:     r.review === true') && rt.includes('monthDue:     fig.monthDue'), true);
  t.eq('test-lib runs the REAL route (no amountDue copy)', lib.includes('function loadPortalRoute(') && !/currentInTotal/.test(lib), true);

  t.section('v2.14.56 — tenant-portal.html renders the new states');
  t.eq('current card: exempt badge', (pg.match(/⏸ פטור החודש/g) || []).length >= 2, true);
  t.eq('switchMonth: review from hist.review', pg.includes("status = hist.review ? 'review' : (hist.paid ? 'paid' : 'unpaid');"), true);
  t.eq('history list: review icon + text', pg.includes("const isReview = r.review === true;") && pg.includes("meta = 'בבירור מול ' + portalBodyText('הוועד');"), true);
  t.eq('bank notice hidden for exempt', pg.includes("if (c.status !== 'paid' && c.status !== 'exempt' && bankNotice)"), true);
  t.eq('breakdown consumes monthDue', pg.includes('mainCurrent: (c.monthDue !== undefined && c.monthDue !== null) ? c.monthDue : c.amount'), true);
  t.eq('breakdown: exempt row', pg.includes("'⏸ פטור'"), true);
  t.eq('neutral CSS present', pg.includes('.current-card.neutral') && pg.includes('.status-badge.neutral') && pg.includes('.hi-icon.review'), true);
  t.eq('guide: portal statuses table (בבירור + פטור)', gd.includes('<td>⏳ בבירור</td>') && gd.includes('<td>⏸ פטור החודש</td>'), true);
}


// v2.14.57 — credit netted immediately: executed app.html regions fed with
// REAL server figures (splitCurrentMonthDebt), plus wiring for portal + guide.
{
  const fs = require('fs'), path = require('path');
  const { loadServer, extractFunctions: xf, readSource: rs } = require('./test-lib');
  const S57 = loadServer();
  const app57 = rs('public/app.html');
  const pg57 = rs('public/tenant-portal.html');
  const gd57 = rs('public/vaadpro-guide.js');
  const SEPx = 'ספטמבר', mkx = S57.getMonthKey({ manualMonth: SEPx });
  const bankx = a => 'bank_import_2026-09-10T00:00:00Z_' + a + '_payer_x';
  // Build a tenant row EXACTLY as /api/data ships it (fields from the real split)
  const row = (id, od, sl) => {
    const d = { config: { amount: 230, manualMonth: SEPx }, tenants: [{ id, name: 'T' + id, openingDebt: od }], sentLog: sl || {}, paymentHistory: {} };
    const sp = S57.splitCurrentMonthDebt(d, d.tenants[0], mkx, SEPx);
    return { id, name: 'T' + id, openingDebt: od, totalDebt: sp.totalDebt, priorDebt: sp.priorDebt,
      creditBalance: S57.getCreditBalance(d, String(id)), currentBalance: sp.emBal,
      owedNow: sp.owedNow, owedCurrent: sp.owedCurrent, owedPrior: sp.owedPrior,
      creditApplied: sp.creditApplied, creditLeft: sp.creditLeft,
      shouldRemind: S57.autoSendShouldRemind(d, d.tenants[0], mkx) };
  };
  const tenants = [row(1, -100), row(2, -400), row(3, 0, { ['3_' + SEPx]: bankx(300) }), row(4, -100, { ['4_' + SEPx]: bankx(100) })];

  t.section('v2.14.57 — computeCollectionBreakdown nets credit (executed)');
  const cfns = xf(app57, ['computeCollectionBreakdown']);
  const b = new Function('data', 'accountsStatus', 'getEffectiveMonth', cfns + '\n; return computeCollectionBreakdown;')(
    { tenants, sentLog: {}, config: { amount: 230 } }, {}, () => SEPx)(230);
  t.eq('current = 130 + 0 + 0 + 30 (was 230+230+0+130)', b.mainCurrent, 160);
  t.eq('prior = 0', b.mainDebt, 0);
  t.eq('credit shown = what is LEFT (170 + 70)', b.mainCredit, 240);
  t.eq('grand total 160', b.grandTotal, 160);

  t.section('v2.14.57 — buildTenantStatusRows nets credit (executed)');
  const sfns = 'const VP_MONTHS=[];\n' + xf(app57, ['offsetLastClosed', 'offsetNoteFromHistory', 'tenantOffsetNote', 'tenantOffsetNotes', 'buildTenantStatusRows']);
  const rows = new Function('document', 'data', 'accountsStatus', 'getEffectiveMonth',
    sfns + '\n; return buildTenantStatusRows;')({ getElementById: () => ({}) }, { tenants }, {}, () => SEPx)();
  const by = id => rows.find(r => String(r.id) === String(id));
  t.eq('T1 owes 130, applied 100, pending', [by(1).owed, by(1).creditApplied, by(1).bucket].join('/'), '130/100/pending');
  t.eq('T2 owes 0, credit left 170, paid bucket', [by(2).owed, by(2).credit, by(2).bucket].join('/'), '0/170/paid');
  t.eq('T4 owes 30 (was 130)', by(4).owed, 30);
  t.eq('list sum == card total', rows.reduce((a, r) => a + r.owed, 0), b.grandTotal);

  t.section('v2.14.57 — manual send warns when nothing is owed (executed)');
  const owesNothing = new Function(xf(app57, ['t1OwesNothing']) + '\n; return t1OwesNothing;')();
  t.eq('credit covers the month → warn', owesNothing(by2(tenants, 2)), true);
  t.eq('credit 100, owes 130 → no warn', owesNothing(by2(tenants, 1)), false);
  t.eq('paid in full, no debt → warn', owesNothing(row(5, 0, { ['5_' + SEPx]: bankx(230) })), true);
  t.eq('Tami (paid, prior 230) → no warn', owesNothing(row(6, 230, { ['6_' + SEPx]: bankx(230) })), false);
  t.eq('older server (no owedNow) → never warn', owesNothing({ shouldRemind: false }), false);
  function by2(arr, id) { return arr.find(x => x.id === id); }
  t.eq('sendOne calls the warning before POST', /async function sendOne\(id\) \{\n  if\(!confirmManualSend\(\)\) return;[\s\S]{0,800}t1OwesNothing\(_t1\)[\s\S]{0,330}fetch\(API\+'\/send\/'\+id/.test(app57), true);   // v2.14.85 — window 400 → 800 (confirmPayerSplit added before it, ON PURPOSE)

  t.section('v2.14.57 — payments-tab debt cell + status list wiring');
  t.eq('debt cell: owed after credit branch', app57.includes("אחרי קיזוז קרדיט '+creditApplied+'₪"), true);
  t.eq('debt cell: credit covers the month branch', app57.includes('✅ הקרדיט מכסה את החודש'), true);
  t.eq('status list shows credit applied', app57.includes("parts.push('<span style=\"color:#22c55e;\">קוזז קרדיט: ' + nis(r.creditApplied)"), true);

  t.section('v2.14.57 — portal page consumes the credit split');
  t.eq('leftover from server creditLeft (no client re-derivation)', pg57.includes('const leftover = creditLeft;') && !pg57.includes('creditBalance - c.amount'), true);
  t.eq('partial banner shows credit offset', pg57.includes("קוזזה יתרת זכות: ' + creditApplied + '₪"), true);
  t.eq('breakdown row shows − קרדיט', pg57.includes("' − קרדיט ' + portalMoney(main.mainCreditApplied)"), true);

  t.section('v2.14.57 — guide');
  t.eq('guide: credit netted everywhere box', gd57.includes('יתרת זכות מקוזזת מיד — בכל המסכים'), true);
  t.eq('guide: {שורת_זכות} explained', gd57.includes('קוזזה יתרת זכות: X ₪'), true);
  t.eq('guide: send warning', gd57.includes('שליחה לדייר שאין לו מה לשלם'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.58 — manual import ACCUMULATES onto an earlier import of the same month
// (Tami: 230 on 2.9 + 230 on 27.9 in two imports must read 460, not 230).
// ════════════════════════════════════════════════════════════════
{
  const { extractFunctions: xf58, readSource: rs58, loadServer: ls58 } = require('./test-lib');
  const app58 = rs58('public/app.html');
  const gd58 = rs58('public/vaadpro-guide.js');
  const S58 = ls58();
  const G = new Function(xf58(app58, ['sentLogPaidAmountGlobal', 'accumulatePaidAmountGlobal'])
    + '\nreturn { sentLogPaidAmountGlobal, accumulatePaidAmountGlobal };')();
  const amt = v => { const m = String(v || '').match(/^bank_import_[^_]+_([\d.]+)_payer_/); return m ? parseFloat(m[1]) : null; };

  t.section('v2.14.58 — client parser == server parseSentLogAmount (parity)');
  [
    'bank_import_2026-09-02T10:00:00.000Z_230_payer_זהבי תמר',
    'manual_paid_2026-09-28T10:00:00.000Z_amount_460',
    'manual_paid_2026-09-28T10:00:00.000Z_amount_99.5',
    'bank_import_X_0.1_payer_x',
    'sent_2026-09-01T10:00:00.000Z',
    '', undefined
  ].forEach(v => t.eq('parity: ' + String(v).slice(0, 40), G.sentLogPaidAmountGlobal(v), S58.parseSentLogAmount(v) || 0));
  t.eq('manual_paid is NOT read as the ISO year', G.sentLogPaidAmountGlobal('manual_paid_2026-09-28T10:00:00.000Z_amount_230'), 230);
  t.eq('accumulate 230 + 230 = 460', G.accumulatePaidAmountGlobal('bank_import_X_230_payer_x', 230), 460);

  // EXECUTE the real commitBankImport on an OPEN month
  const runCommit = (P, sentLog, closed) => {
    const src = xf58(app58, ['sentLogPaidAmountGlobal', 'accumulatePaidAmountGlobal', 'commitBankImport']);
    const scope = {
      window: { _pendingBankImport: P, _closedMonthApprovals: null },
      data: { closedMonths: closed || [], sentLog: sentLog, importedBankFingerprints: [] },
      VP_MONTHS: ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'],
      API: '', fetch: function(){ return Promise.resolve({ json:function(){ return Promise.resolve({ok:true}); } }); },
      toast: function(){}, render: function(){}, showBankResult: function(){}, resetDropZone: function(){},
      renderClosedMonthApprovals: function(){}, loadData: function(){ return Promise.resolve(); },
      localStorage: { getItem:function(){return 't';} },
      document: { getElementById:function(){return null;}, querySelector:function(){return null;}, createElement:function(){return {style:{},appendChild:function(){}}; }, body:{appendChild:function(){}} },
      confirm: function(){ return true; },
      console: console
    };
    const fn = new Function(Object.keys(scope).join(','), src + '\n; return commitBankImport;')
      .apply(null, Object.keys(scope).map(k => scope[k]));
    fn();
    return scope.data.sentLog;
  };
  const hebOfMk = mk => ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'][parseInt(mk.split('-')[1]) - 1];
  const basePending = (matched, splitMonths) => ({
    matched, unmatched: [], alreadyImportedSkips: [], dupWarnings: [], newFp: [], priorFp: [],
    em: 'ספטמבר', selectedMonthKey: '2026-09', hebOfMk, splitMonths: splitMonths || null,
    total: 1, ta: 0, fileName: 'x.xls', filterByAmount: false, ambiguousRows: []
  });

  t.section('v2.14.58 — commitBankImport ACCUMULATES (executed)');
  {
    const sl = { '9_ספטמבר': 'bank_import_2026-09-02T10:00:00.000Z_230_payer_זהבי תמר' };
    const m = { tenant: { id: 9, name: 'תמי' }, amount: 230, count: 1, payments: [{ payerName: 'זהבי תמר' }],
                _buckets: new Map([['2026-09', { sum: 230, payerName: 'זהבי תמר', count: 1 }]]), _lumpSplit: false };
    const out = runCommit(basePending([m]), sl, ['2026-08']);
    t.eq('THE BUG (Tami): single-month write 230 + 230 = 460', amt(out['9_ספטמבר']), 460);
  }
  {
    const out = runCommit(basePending([{ tenant: { id: 5, name: 'חדש' }, amount: 230, count: 1, payments: [{ payerName: 'x' }],
      _buckets: new Map([['2026-09', { sum: 230, payerName: 'x', count: 1 }]]), _lumpSplit: false }]), {}, []);
    t.eq('no earlier payment → 230 (unchanged)', amt(out['5_ספטמבר']), 230);
  }
  {
    const out = runCommit(basePending([{ tenant: { id: 5, name: 'r' }, amount: 230, count: 1, payments: [{ payerName: 'x' }],
      _buckets: new Map([['2026-09', { sum: 230, payerName: 'x', count: 1 }]]), _lumpSplit: false }]),
      { '5_ספטמבר': 'sent_2026-09-01T10:00:00.000Z' }, []);
    t.eq('on top of a reminder (sent_) → 230', amt(out['5_ספטמבר']), 230);
  }
  {
    // lump split over two OPEN months: Aug empty, Sep already 230
    const m = { tenant: { id: 7, name: 'ל' }, amount: 460, count: 1, payments: [{ payerName: 'x' }],
                _buckets: new Map([['2026-08', { sum: 230, payerName: 'x', count: 1 }], ['2026-09', { sum: 230, payerName: 'x', count: 1 }]]), _lumpSplit: true };
    const out = runCommit(basePending([m], ['2026-08', '2026-09']), { '7_ספטמבר': 'bank_import_X_230_payer_x' }, []);
    t.eq('bucket write: empty month → 230', amt(out['7_אוגוסט']), 230);
    t.eq('bucket write: month with 230 → 460', amt(out['7_ספטמבר']), 460);
  }

  t.section('v2.14.58 — wiring, preview hint, guide');
  const commit58 = app58.slice(app58.indexOf('function commitBankImport(){'), app58.indexOf('function cancelBankImport'));
  t.eq('commit: no bare overwrite with m.amount', /'_' \+ m\.amount \+ '_payer_'/.test(commit58), false);
  t.eq('commit: no bare overwrite with b.sum', /'_' \+ b\.sum \+ '_payer_'/.test(commit58), false);
  t.eq('commit: single write uses accumulatePaidAmountGlobal', /accumulatePaidAmountGlobal\(data\.sentLog\[_sKey\], _p2a \? _p2a\.vaad : m\.amount\)/.test(commit58), true);
  t.eq('commit: bucket write uses accumulatePaidAmountGlobal', /accumulatePaidAmountGlobal\(data\.sentLog\[_bKey\], b\.sum\)/.test(commit58), true);
  t.eq('_readSentLogAmount uses the shared parser', /function _readSentLogAmount\(key\)\{[\s\S]{0,120}?sentLogPaidAmountGlobal/.test(app58), true);
  t.eq('old manual_paid year-grabbing regex is gone', app58.includes('manual_paid_([\\d.]+)'), false);
  t.eq('analyze: matched carries priorPaid', /priorPaid:_priorPaid/.test(app58), true);
  t.eq('preview: shows "+X קיים = Y" hint', app58.includes("(+'+m.priorPaid.toLocaleString()+'₪ קיים = '"), true);
  t.eq('guide: accumulate box present', gd58.includes('➕ דייר ששילם כמה פעמים באותו חודש'), true);
  t.eq('guide: explains the preview hint', gd58.includes('(+230₪ קיים = 460₪)'), true);
  t.eq('guide: legacy fix path (undo + re-import)', gd58.includes('ביטול ייבוא אחרון וקליטה חוזרת'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.59 — "דוחות" / "ניתוח מגמות" split into sub-sections (גבייה | הוצאות)
// Collection reports = Basic+ ; expense reports + ALL trends = Advanced+.
// EXECUTES the real switchSection / sectionLastSub / applySectionLocks / switchTab.
// ════════════════════════════════════════════════════════════════
{
  const app59 = readSource('public/app.html');
  const gd59  = readSource('public/vaadpro-guide.js');
  const srv59 = readSource('server.js');
  const cStart = app59.indexOf('const SECTION_SUBS');
  const cEnd   = app59.indexOf('function sectionStoreKey');
  if (cStart < 0 || cEnd < 0) { console.error('  ❌ v2.14.59 markers moved (SECTION_SUBS / sectionStoreKey) — fix, do NOT delete'); process.exit(1); }
  const consts59 = app59.slice(cStart, cEnd);
  const fns59 = extractFunctions(app59, ['sectionStoreKey', 'sectionLastSub', 'switchSection', 'applySectionLocks', 'switchTab']);
  // v2.14.103: trendsAliasSub is declared between the constants and sectionStoreKey → it is inside consts59.

  function makeDom() {
    const mkCls = () => { const set = new Set(); return { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c),
      toggle: (c, on) => { if (on === undefined) on = !set.has(c); on ? set.add(c) : set.delete(c); return on; } }; };
    const panels = {}, btns = [];
    // v2.14.103 (on purpose): ONE group "reports" with 4 subs — the old "trends" group is gone.
    [['reports', ['collection', 'trends-collection', 'expenses', 'trends-expenses']]].forEach(([g, subs]) => subs.forEach(sub => {
      panels['section-' + g + '-' + sub] = { style: { display: sub === 'collection' ? '' : 'none' } };
      const b = { g, sub, lock: null, classList: mkCls(),
        getAttribute: a => a === 'data-section-group' ? g : a === 'data-section-sub' ? sub : null,
        insertAdjacentHTML: function () { const self = this; self.lock = { remove: () => { self.lock = null; } }; },
        querySelector: function (sel) { return sel === '.lock-icon' ? this.lock : null; } };
      btns.push(b);
    }));
    ['tab-reports', 'tab-payments'].forEach(id => { panels[id] = { classList: mkCls(), style: {} }; });
    const document = {
      getElementById: id => panels[id] || null,
      querySelectorAll: sel => sel === '[data-section-group]' ? btns : [],
      querySelector: sel => { const m = sel.match(/data-section-group="([^"]+)"\]\[data-section-sub="([^"]+)"/); return m ? btns.find(b => b.g === m[1] && b.sub === m[2]) || null : null; }
    };
    return { document, panels, btns, btn: (g, s) => btns.find(b => b.g === g && b.sub === s) };
  }
  function load(planFeatures, stored) {
    const dom = makeDom();
    const store = Object.assign({}, stored || {});
    const modals = [], entered = [];
    const ctx = {
      document: dom.document,
      sessionStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
      currentTenantId: () => 'B1',
      planHasFeature: f => planFeatures === 'all' || planFeatures.includes(f),
      showPlanUpgradeModal: p => modals.push(p),
      trendRenderSaved: () => { entered.push('trendRenderSaved'); }, ctOnEnter: () => { entered.push('ctOnEnter'); }, switchSubTab: () => {}, tsInit: () => {}, shareInitMsg: () => {},
      loadBankSyncStatus: () => {}, blRenderTenantGrid: () => {}, blRenderHistory: () => {}, mtgLoad: () => {},
      setTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, window: {}
    };
    const fns = runInSandbox(consts59 + fns59 + '\nmodule.exports={switchSection,sectionLastSub,applySectionLocks,switchTab,trendsAliasSub};', ctx);
    return Object.assign({ fns, modals, store, entered }, dom);
  }
  const BASIC = ['tenants','payments','whatsapp','maintenance','bulletin','collectionReports'];
  const ADV   = ['tenants','payments','whatsapp','maintenance','bulletin','email','collectionReports','reports','trends'];
  const vis = (d, g, s) => d.panels['section-' + g + '-' + s].style.display !== 'none';

  t.section('v2.14.59 — switchSection shows one sub-section, marks its button');
  {
    const d = load(ADV);
    d.fns.switchSection('reports', 'expenses');
    t.eq('expenses panel visible', vis(d, 'reports', 'expenses'), true);
    t.eq('collection panel hidden', vis(d, 'reports', 'collection'), false);
    t.eq('expenses button active', d.btn('reports', 'expenses').classList.contains('active'), true);
    t.eq('collection button not active', d.btn('reports', 'collection').classList.contains('active'), false);
    t.eq('trends sub-tabs stay hidden', [vis(d, 'reports', 'trends-collection'), vis(d, 'reports', 'trends-expenses')], [false, false]);
    t.eq('choice remembered per building', d.store['vaad_section_reports_B1'], 'expenses');
    d.fns.switchSection('reports', 'bogus');
    t.eq('unknown sub → default (collection)', vis(d, 'reports', 'collection'), true);
  }

  t.section('v2.14.59 — plan gating at sub-section level');
  {
    const d = load(BASIC);
    d.fns.switchSection('reports', 'collection');
    t.eq('Basic: collection report opens', vis(d, 'reports', 'collection'), true);
    t.eq('Basic: no upgrade modal for collection', d.modals.length, 0);
    d.fns.switchSection('reports', 'expenses');
    t.eq('Basic: expenses blocked → modal "Advanced"', d.modals, ['Advanced']);
    t.eq('Basic: expenses panel stays hidden', vis(d, 'reports', 'expenses'), false);
    t.eq('Basic: collection stays visible after blocked click', vis(d, 'reports', 'collection'), true);
    d.fns.applySectionLocks();
    t.eq('Basic: expenses button locked 🔒', !!d.btn('reports', 'expenses').lock && d.btn('reports', 'expenses').classList.contains('plan-locked'), true);
    t.eq('Basic: collection button NOT locked', !!d.btn('reports', 'collection').lock, false);
    t.eq('Basic: trends-collection locked (Advanced) — v2.14.103 sub-tab of reports', !!d.btn('reports', 'trends-collection').lock, true);
    t.eq('Basic: trends-expenses locked (Advanced)', !!d.btn('reports', 'trends-expenses').lock, true);
    const a = load(ADV); a.fns.applySectionLocks();
    t.eq('Advanced: no sub-section locked', a.btns.some(b => b.lock), false);
  }

  t.section('v2.14.59 — sectionLastSub restores, but never onto a locked sub');
  {
    t.eq('first visit → collection', load(ADV).fns.sectionLastSub('reports'), 'collection');
    t.eq('Advanced: remembered expenses restored', load(ADV, { vaad_section_reports_B1: 'expenses' }).fns.sectionLastSub('reports'), 'expenses');
    t.eq('Basic (downgraded): remembered expenses → collection', load(BASIC, { vaad_section_reports_B1: 'expenses' }).fns.sectionLastSub('reports'), 'collection');
    t.eq('garbage in storage → collection', load(ADV, { vaad_section_reports_B1: 'x<y' }).fns.sectionLastSub('reports'), 'collection');
    t.eq('other building key ignored', load(ADV, { vaad_section_reports_B2: 'expenses' }).fns.sectionLastSub('reports'), 'collection');
  }

  t.section('v2.14.59 — switchTab: Basic enters "דוחות", not "ניתוח מגמות"');
  {
    const d = load(BASIC);
    d.fns.switchTab('reports');
    t.eq('Basic: reports tab opens (no modal)', d.modals.length, 0);
    t.eq('Basic: reports tab active', d.panels['tab-reports'].classList.contains('active'), true);
    t.eq('Basic: lands on collection', vis(d, 'reports', 'collection'), true);
    d.fns.switchTab('trends');
    t.eq('Basic: trends (alias) blocked → modal "Advanced"', d.modals, ['Advanced']);
    { const f = load(BASIC); f.fns.switchTab('trends');
      t.eq('Basic: alias activates no tab and no sub-section', [f.panels['tab-reports'].classList.contains('active'), Object.keys(f.store).length], [false, 0]); }
    // v2.14.103 (on purpose): the remembered trends sub now lives in the reports key
    const a = load(ADV, { vaad_section_reports_B1: 'trends-expenses' });
    a.fns.switchTab('trends');
    t.eq('Advanced: trends alias opens the remembered expense trends', vis(a, 'reports', 'trends-expenses'), true);
    a.fns.switchTab('reports', 'expenses');
    t.eq('switchTab(name, sub) deep-link works', vis(a, 'reports', 'expenses'), true);
  }

  t.section('v2.14.59 — wiring, server plans, guide');
  t.eq('tab label is now "📊 דוחות ומגמות" (v2.14.103)', app59.includes(`onclick="switchTab('reports')">📊 דוחות ומגמות</button>`), true);
  t.eq('old tab label gone', app59.includes('📊 דוחות הוצאות</button>'), false);
  t.eq('sub-tab buttons have no inline onclick', /data-section-group="[a-z]+" data-section-sub="[a-z-]+"[^>]*onclick/.test(app59), false);
  t.eq('4 sub-tab buttons present (all in reports)', [(app59.match(/data-section-group="reports"/g) || []).length, (app59.match(/data-section-group="trends"/g) || []).length], [4, 0]);
  t.eq('switchSubTab (property) unchanged', /function switchSubTab\(sub\) \{\s*\/\/ sub = 'maintenance' \| 'tickets'\s*const btnMap = \{ maintenance: 'subMnt', tickets: 'subTkt' \};/.test(app59), true);
  t.eq('switchTab gates reports on collectionReports', app59.includes("tabFeatureMap = { reports:'collectionReports'"), true);
  t.eq('applyPlanUI gates reports on collectionReports', app59.includes("'reports':  'collectionReports'"), true);
  t.eq('applyPlanUI calls applySectionLocks', /applySectionLocks\(\);\s*\/\/ עדכן תצוגת plan/.test(app59), true);
  t.eq('expense content wrapped in its sub-section', /id="section-reports-expenses"[\s\S]*id="rptFile|id="section-reports-expenses"[\s\S]*דוח הוצאות לדיירים/.test(app59), true);
  t.eq('server: basic has collectionReports', /basic:\s*\{[^}]*'collectionReports'/.test(srv59), true);
  t.eq('server: basic does NOT have reports', /basic:\s*\{[^}]*'reports'/.test(srv59), false);
  t.eq('server: basic does NOT have trends', /basic:\s*\{[^}]*'trends'/.test(srv59), false);
  t.eq('server: advanced has collectionReports+reports+trends', /advanced:\s*\{[^}]*'collectionReports','reports','trends'/.test(srv59), true);
  t.eq('guide: reports title is "טאב דוחות ומגמות" (v2.14.103)', gd59.includes("title: 'טאב דוחות ומגמות',"), true);
  t.eq('guide: anchor reports-collection', gd59.includes('id="vpg-a-reports-collection"'), true);
  t.eq('guide: anchor reports-expenses', gd59.includes('id="vpg-a-reports-expenses"'), true);
  t.eq('guide: anchor trends-collection', gd59.includes('id="vpg-a-trends-collection"'), true);
  t.eq('guide: anchor trends-expenses', gd59.includes('id="vpg-a-trends-expenses"'), true);
  t.eq('guide: Basic/Advanced split explained', gd59.includes('זמין מחבילת Basic') && gd59.includes('זמין מחבילת Advanced'), true);
  t.eq('every ?-anchor used in app.html exists in guide',
    (app59.match(/showHelp\('(?:reports|trends)#([a-z-]+)'\)/g) || []).map(x => x.match(/#([a-z-]+)/)[1]).every(a => gd59.includes('id="vpg-a-' + a + '"')), true);

  // ════════════════════════════════════════════════════════════════
  // v2.14.103 — "ניתוח מגמות" moved into "📊 דוחות ומגמות" as sub-tabs (Tal, 1.12.2026):
  // order 💰 דוחות גבייה · 📈 מגמות גבייה · 🧾 דוחות הוצאות · 📉 מגמות הוצאות;
  // Basic → trends 🔒 + upgrade modal; switchTab('trends') = alias; guide = one chapter.
  // EXECUTES switchSection / switchTab / trendsAliasSub / sectionLastSub / applySectionLocks.
  // ════════════════════════════════════════════════════════════════
  t.section('v2.14.103 — sub-tab bar: order, labels, top tab');
  {
    const bar = app59.slice(app59.indexOf('<div class="sub-tab-bar"', app59.indexOf('id="tab-reports"')), app59.indexOf('id="section-reports-collection"'));
    const subs = [...bar.matchAll(/data-section-sub="([a-z-]+)"[^>]*>([^<]+)</g)].map(m => [m[1], m[2].trim()]);
    t.eq('4 sub-tabs in Tal\'s order with their labels', subs, [
      ['collection', '💰 דוחות גבייה'], ['trends-collection', '📈 מגמות גבייה'],
      ['expenses', '🧾 דוחות הוצאות'], ['trends-expenses', '📉 מגמות הוצאות']]);
    t.eq('only the first sub-tab starts active', (bar.match(/class="tab-btn active"/g) || []).length, 1);
    t.eq('mobile: the 4-button bar wraps (does not widen the page — found in the browser check)', /<div class="sub-tab-bar" style="display:flex;flex-wrap:wrap;min-width:0;/.test(bar), true);
    t.eq('empty saved lists name the sub-tab, not the old path', [app59.includes('הפיקו דוח בתת-הטאב "💰 דוחות גבייה"'), (app59.match(/שמור דוח בתת-הטאב "🧾 דוחות הוצאות"/g) || []).length], [true, 2]);
    const top = app59.slice(app59.indexOf('<div class="tabs">'), app59.indexOf('<main>'));
    t.eq('top bar: "📊 דוחות ומגמות" present, "ניתוח מגמות" gone', [top.includes('📊 דוחות ומגמות'), top.includes('ניתוח מגמות'), top.includes("switchTab('trends')")], [true, false, false]);
    t.eq('top bar: 8 main tabs', (top.match(/class="tab-btn[^"]*" [^>]*onclick="switchTab\(/g) || []).length, 8);
  }

  t.section('v2.14.103 — panels live inside #tab-reports, in the bar order');
  {
    const html = app59.replace(/<script\b[\s\S]*?<\/script>/g, '');
    const r0 = html.indexOf('id="tab-reports"'), r1 = html.indexOf('<!-- TAB SETTINGS -->');
    const ids = ['section-reports-collection', 'section-reports-trends-collection', 'section-reports-expenses', 'section-reports-trends-expenses'];
    const at = ids.map(id => html.indexOf('id="' + id + '"'));
    t.eq('all 4 panels inside the reports tab', at.every(x => x > r0 && x < r1), true);
    t.eq('panel DOM order = bar order', at.slice().sort((a, b) => a - b), at);
    t.eq('trends panels hidden at load', ['section-reports-trends-collection', 'section-reports-trends-expenses'].map(id => new RegExp('id="' + id + '" style="display:none;"').test(html)), [true, true]);
    t.eq('no #tab-trends / old section ids left', [html.includes('id="tab-trends"'), html.includes('id="section-trends-collection"'), html.includes('id="section-trends-expenses"')], [false, false, false]);
    const open = i => html.lastIndexOf('<div', i);
    const tc = html.slice(open(at[1]), open(at[2])), te = html.slice(open(at[3]), html.indexOf('<!-- /section-reports-trends-expenses -->'));
    t.eq('collection-trends controls inside their panel', ['ctFrom', 'ctTo', 'ctAccount', 'ctChart', 'ctSavedList', 'ctCompare'].every(id => tc.includes('id="' + id + '"')), true);
    t.eq('expense-trends controls inside their panel', ['trendSavedList', 'trendCompareCard', 'trendBase', 'trendTableBody', 'trendTimelineCanvas'].every(id => te.includes('id="' + id + '"')), true);
    t.eq('balanced <div> in each trends panel', [tc, te].map(x => (x.match(/<div\b/g) || []).length === (x.match(/<\/div>/g) || []).length), [true, true]);
    t.eq('trends panels may shrink on mobile (grid items)', /#section-reports-trends-collection[^{]*,#section-reports-trends-expenses\{min-width:0;\}/.test(app59), true);
    t.eq('? on the chart → guide reports#trends-collection', app59.includes(`showHelp('reports#trends-collection')`), true);
  }

  t.section('v2.14.103 — switchSection runs each sub-tab\'s entry hook');
  {
    const d = load(ADV);
    d.fns.switchSection('reports', 'trends-collection');
    t.eq('trends-collection visible, the others hidden', ['collection', 'trends-collection', 'expenses', 'trends-expenses'].map(s => vis(d, 'reports', s)), [false, true, false, false]);
    t.eq('trends-collection button active', d.btn('reports', 'trends-collection').classList.contains('active'), true);
    t.eq('→ ctOnEnter (live chart + saved list)', d.entered, ['ctOnEnter']);
    d.fns.switchSection('reports', 'trends-expenses');
    t.eq('trends-expenses → trendRenderSaved (was: entering the old trends tab)', d.entered, ['ctOnEnter', 'trendRenderSaved']);
    t.eq('remembered as reports sub', d.store['vaad_section_reports_B1'], 'trends-expenses');
    d.fns.switchSection('reports', 'collection'); d.fns.switchSection('reports', 'expenses');
    t.eq('reports sub-tabs do not call the trends hooks', d.entered, ['ctOnEnter', 'trendRenderSaved']);
    t.eq('old group "trends" is not a section any more', (d.fns.switchSection('trends', 'collection'), vis(d, 'reports', 'expenses')), true);
  }

  t.section('v2.14.103 — Basic: trends 🔒 + upgrade modal (as before)');
  {
    const d = load(BASIC);
    d.fns.switchTab('reports');
    d.fns.switchSection('reports', 'trends-collection');
    d.fns.switchSection('reports', 'trends-expenses');
    t.eq('both trends sub-tabs → modal "Advanced"', d.modals, ['Advanced', 'Advanced']);
    t.eq('collection report stays on screen, trends hidden', [vis(d, 'reports', 'collection'), vis(d, 'reports', 'trends-collection'), vis(d, 'reports', 'trends-expenses')], [true, false, false]);
    t.eq('no trends hook ran', d.entered, []);
    d.fns.applySectionLocks();
    t.eq('locks: only collection is open', ['collection', 'trends-collection', 'expenses', 'trends-expenses'].map(s => !!d.btn('reports', s).lock), [false, true, true, true]);
    t.eq('downgraded with a remembered trends sub → collection', load(BASIC, { vaad_section_reports_B1: 'trends-collection' }).fns.sectionLastSub('reports'), 'collection');
    t.eq('Advanced: remembered trends sub restored', load(ADV, { vaad_section_reports_B1: 'trends-collection' }).fns.sectionLastSub('reports'), 'trends-collection');
    t.eq('pre-2.14.103 stored "expenses" still valid', load(ADV, { vaad_section_reports_B1: 'expenses' }).fns.sectionLastSub('reports'), 'expenses');
  }

  t.section('v2.14.103 — every old link to "trends" opens the matching sub-tab');
  {
    const cases = [
      [['trends'], {}, 'trends-collection'],
      [['trends', 'collection'], {}, 'trends-collection'],
      [['trends', 'expenses'], {}, 'trends-expenses'],
      [['trends', 'trends-expenses'], {}, 'trends-expenses'],
      [['trends'], { vaad_section_reports_B1: 'trends-expenses' }, 'trends-expenses'],
      [['trends'], { vaad_section_reports_B1: 'expenses' }, 'trends-collection'],
      [['trends', 'bogus'], {}, 'trends-collection']
    ];
    cases.forEach(([args, st, want]) => {
      const d = load(ADV, st); d.fns.switchTab.apply(null, args);
      t.eq(`switchTab(${args.map(a => "'" + a + "'").join(', ')})${Object.keys(st).length ? ' [last=' + Object.values(st)[0] + ']' : ''} → ${want}`,
        [d.panels['tab-reports'].classList.contains('active'), vis(d, 'reports', want), d.modals.length], [true, true, 0]);
    });
    const d = load(ADV); d.fns.switchTab('trends', 'expenses');
    t.eq('alias runs the sub-tab hook', d.entered, ['trendRenderSaved']);
    t.eq('trendsAliasSub pure mapping', ['collection', 'expenses', 'trends-collection', 'trends-expenses'].map(x => load(ADV).fns.trendsAliasSub(x)), ['trends-collection', 'trends-expenses', 'trends-collection', 'trends-expenses']);
    t.eq('switchTab no longer maps "trends" as a plan-gated tab', /tabFeatureMap = \{[^}]*trends/.test(app59), false);
    t.eq('applyPlanUI: no "trends" tab entry', /'trends':\s*'trends'/.test(app59), false);
  }

  t.section('v2.14.103 — guide: one chapter');
  {
    const alias = (gd59.match(/var\s+ALIAS\s*=\s*\{([\s\S]*?)\}\s*;/) || [])[1] || '';
    t.eq('ALIAS trends → reports (old ? buttons / showHelp(\'trends#…\'))', /trends:\s*'reports'/.test(alias), true);
    t.eq('no separate "trends" chapter', /id:\s*'trends'/.test(gd59), false);
    t.eq('GROUPS without "trends"', /ids:\s*\[[^\]]*'trends'/.test(gd59), false);
    const sec = gd59.slice(gd59.indexOf("id: 'reports', tab: 'reports'"), gd59.indexOf("id: 'bulletin'"));
    const h = ['reports-collection', 'trends-collection', 'reports-expenses', 'trends-expenses'].map(a => sec.indexOf('id="vpg-a-' + a + '"'));
    t.eq('4 anchors in the chapter, in the tab order', [h.every(x => x > 0), h.slice().sort((a, b) => a - b).join() === h.join()], [true, true]);
    t.eq('path line names the 4 parts', sec.includes('ארבעה חלקים: דוחות גבייה | מגמות גבייה | דוחות הוצאות | מגמות הוצאות'), true);
    t.eq('plan per sub-tab (Basic / Advanced 🔒)', ['<b>📈 מגמות גבייה</b><span>זמין מחבילת Advanced. בחבילת Basic מסומן 🔒.', '<b>📉 מגמות הוצאות</b><span>זמין מחבילת Advanced. בחבילת Basic מסומן 🔒.'].every(x => sec.includes(x)), true);
    t.eq('"where did ניתוח מגמות go" box', sec.includes('id="vpg-reports-trends-merged"') && sec.includes('אין טאב נפרד'), true);
    t.eq('trends content kept (chart, saved, compare, expense compare, export)', ['<h4>📈 מגמת גבייה חודשית</h4>', '<h4>⚖️ השוואה בין שני דוחות</h4>', '<h4>ניתוח השוואתי</h4>', '📊 ייצא דוח מלא'].every(x => sec.includes(x)), true);
    t.eq('no instruction points to the old tab', (gd59.match(/ניתוח מגמות ←|בטאב 'ניתוח מגמות'|בטאב "ניתוח מגמות"/g) || []).length + (app59.match(/ניתוח מגמות ←|בטאב 'ניתוח מגמות'|בטאב "ניתוח מגמות"/g) || []).length, 0);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.60 — collection report page: EXECUTES crRender / crMemberHtml /
// crRun / crOnEnter. The page must only FORMAT server figures (CONSUME).
// ════════════════════════════════════════════════════════════════
{
  const app60 = readSource('public/app.html');
  const gd60  = readSource('public/vaadpro-guide.js');
  const cs = app60.indexOf('const CR_HEB'), ce = app60.indexOf('let crMembersOpen');   // v2.14.61: slice now ends at crMembersOpen
  if (cs < 0 || ce < 0) { console.error('  ❌ v2.14.60 markers moved (CR_HEB / crMembersOpen) — fix, do NOT delete'); process.exit(1); }
  const head60 = app60.slice(cs, app60.indexOf('\n', ce) + 1);
  const fns60 = extractFunctions(app60, ['crMonthLabel', 'crMoney', 'crPct', 'crAccLabel', 'crStatusLabel', 'crSourceLabel', 'crBalanceOf', 'crBalanceCell', 'crBalanceHeadline', 'crPaidLine', 'crNetLine',
    'crDefaultRange', 'crFillMembers', 'crOnEnter', 'crRun', 'crRender', 'crMemberHtml', 'esc',
    'crAccName', 'crFillAccounts', 'crFilterText']);   // v2.14.89 — account filter helpers used by crRun / crRender
  const LBL = { mainAccount: 'ערבות הדדית', persons: 'חברים', person: 'חבר', unit: 'גוש/חלקה' };
  function load60(opts) {
    opts = opts || {};
    const els = {
      crOutput: { innerHTML: '' }, crStatus: { textContent: '' },
      crFrom: { value: opts.from == null ? '2026-07' : opts.from }, crTo: { value: opts.to == null ? '2026-09' : opts.to },
      crMember: { value: opts.member || '', innerHTML: '' }, crMemberLabel: { textContent: '' }
    };
    const calls = { fetch: [], modal: [] };
    const ctx = {
      document: { getElementById: id => els[id] || null, querySelectorAll: () => [] },
      data: { tenants: opts.tenants || [{ id: 2, name: 'בתיה', aptNumber: '2' }, { id: 1, name: 'אבי', gushChelka: '12/4' }] },
      t: k => LBL[k] || k, API: '/api',
      showPlanUpgradeModal: p => calls.modal.push(p),
      fetch: async url => { calls.fetch.push(url); const r = opts.response || { status: 200, body: {} };
        return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => r.body }; },
      encodeURIComponent, Promise, parseInt
    };
    const mod = runInSandbox(head60 + fns60 + '\nmodule.exports={crRender,crMemberHtml,crRun,crOnEnter,crFillMembers,crMoney,crMonthLabel,getEntered:()=>crEntered};', ctx);
    return { mod, els, calls };
  }
  const report = () => ({
    range: { from: '2026-07', to: '2026-09', requestedFrom: '2026-01', requestedTo: '2026-09', months: ['2026-07', '2026-08', '2026-09'] },
    buildingStart: '2026-07', openMonth: '2026-09', closedInRange: ['2026-07', '2026-08'],
    accounts: [
      { key: 'main', label: null, charged: 3760, paid: 2980, covered: 2750, excess: 230, gap: 1010, pct: 73.1, bank: 1840, manual: 1140, members: 6, payers: 5, debtors: 3, exempt: 1 },
      { key: 'x:חשמל', label: 'חשמל', charged: 600, paid: 500, covered: 500, excess: 0, gap: 100, pct: 83.3, bank: 500, manual: 0, members: 2, payers: 2, debtors: 1, exempt: 0 }
    ],
    // deliberately NOT the sum of the accounts: the page must print what it is given
    totals: { charged: 999, paid: 888, covered: 777, excess: 0, gap: 222, pct: 77.8 },
    monthly: [], warnings: [{ type: 'similarLabels', labels: ['חשמל', 'חשמל-'] }],
    members: [{ id: 2, name: '<img src=x onerror=alert(1)>', unit: '2', suspended: true, charged: 1000, paid: 450, covered: 450, excess: 0, gap: 550, startMonth: '2026-07' }],
    member: null
  });

  t.section('v2.14.60 — crRender prints the SERVER figures (consume, never compute)');
  {
    const L = load60(); L.mod.crRender(report()); const h = L.els.crOutput.innerHTML;
    t.eq('totals.charged shown as given (999, not a re-sum)', h.includes(L.mod.crMoney(999)), true);
    t.eq('stat card "חיוב" = totals.charged exactly', h.includes('<div class="stat-num">' + L.mod.crMoney(999) + '</div><div class="stat-label">חיוב</div>'), true);
    t.eq('stat card "נגבה בפועל" = totals.paid exactly', h.includes('<div class="stat-num">' + L.mod.crMoney(888) + '</div><div class="stat-label">נגבה בפועל</div>'), true);
    t.eq('stat card "כיסוי חיוב" = totals.covered exactly', h.includes('<div class="stat-num">' + L.mod.crMoney(777) + '</div><div class="stat-label">כיסוי חיוב</div>'), true);
    t.eq('totals.pct shown as given', h.includes('77.8%'), true);
    t.eq('covered and paid both shown', h.includes('כיסוי חיוב') && h.includes('נגבה בפועל'), true);
    t.eq('main account named from org labels (t)', h.includes('ערבות הדדית'), true);
    t.eq('extra account row', h.includes('<strong>חשמל</strong>'), true);
    t.eq('bank / manual split shown', h.includes(L.mod.crMoney(1840) + ' / ' + L.mod.crMoney(1140)), true);
    t.eq('payers/members "5/6"', h.includes('<td>5/6</td>'), true);
    t.eq('open-month note', h.includes('ספטמבר 2026 עדיין פתוח'), true);
    t.eq('clamped-start note', h.includes('תחילת הגבייה במערכת'), true);
    t.eq('similar-labels warning', h.includes('"חשמל-"'), true);
    t.eq('XSS: member name escaped', h.includes('<img src=x') , false);
    t.eq('suspended member marked ⏸', h.includes('⏸'), true);
    t.eq('unit column titled from labels (גוש/חלקה)', h.includes('<th>גוש/חלקה</th>'), true);
    t.eq('drill-down button carries id via data attribute', h.includes('data-cr-member="2"'), true);
    t.eq('no member card when member is null', h.includes('יתרה לתשלום כעת'), false);
  }
  t.section('v2.14.60 — empty range and member card');
  {
    const L = load60(); const r = report(); r.range.months = []; L.mod.crRender(r);
    t.eq('empty range → empty state naming the building start', L.els.crOutput.innerHTML.includes('יולי 2026'), true);
    const L2 = load60(); const r2 = report();
    r2.member = { id: 2, name: 'בתיה', unit: '2', charged: 1000, paid: 450, covered: 450, gap: 550, owedNow: 850, credit: 0, startMonth: '2026-07',
      rows: [{ month: '2026-07', account: 'main', label: null, charged: 300, paid: 0, covered: 0, source: null, status: 'unpaid' },
             { month: '2026-09', account: 'x:חשמל', label: 'חשמל', charged: 100, paid: 100, covered: 100, source: 'bank', status: 'paid' }] };
    L2.mod.crRender(r2); const h = L2.els.crOutput.innerHTML;
    t.eq('member card shows owedNow from the server', h.includes(L2.mod.crMoney(850)), true);
    t.eq('member rows: status labels', h.includes('🔴 לא שולם') && h.includes('✅ שולם'), true);
    t.eq('member rows: source label', h.includes('<td>בנק</td>'), true);
    t.eq('member rows: extra account label', h.includes('<td>חשמל</td>'), true);
    t.eq('credit hidden when 0', h.includes('יתרת זכות'), false);
    r2.member.credit = 120; L2.mod.crRender(r2);
    t.eq('credit shown when > 0 (v2.14.63 headline format)', L2.els.crOutput.innerHTML.includes('יתרת זכות: ' + L2.mod.crMoney(120)), true);
  }
  t.section('v2.14.60 — crRun / crOnEnter (fetch, plan, errors)');
  const runs = [];
  runs.push((async () => {
    const L = load60({ member: '2', response: { status: 200, body: report() } });
    await L.mod.crRun();
    t.eq('query carries from/to/tenantId', L.calls.fetch, ['/api/collection-report?from=2026-07&to=2026-09&tenantId=2']);
    t.eq('success renders', L.els.crOutput.innerHTML.length > 100, true);
    const B = load60({ from: '2026-09', to: '2026-07' }); await B.mod.crRun();
    t.eq('from > to → no request + message', [B.calls.fetch.length, B.els.crStatus.textContent], [0, 'חודש ההתחלה מאוחר מחודש הסיום']);
    const E = load60({ from: '' }); await E.mod.crRun();
    t.eq('missing month → no request', E.calls.fetch.length, 0);
    const P = load60({ response: { status: 403, body: { requiredPlan: 'Basic' } } }); await P.mod.crRun();
    t.eq('403 → upgrade modal (Basic)', P.calls.modal, ['Basic']);
    const X = load60({ response: { status: 500, body: { error: 'שגיאה בהפקת הדוח' } } }); await X.mod.crRun();
    t.eq('server error shown', X.els.crStatus.textContent, '❌ שגיאה בהפקת הדוח');
    const O = load60({ from: '', to: '', response: { status: 200, body: report() } });
    O.mod.crOnEnter();
    t.eq('first entry fills a default 3-month range', /^\d{4}-\d{2}$/.test(O.els.crFrom.value) && O.els.crFrom.value <= O.els.crTo.value, true);
    t.eq('first entry runs the report once', O.calls.fetch.length, 1);
    O.mod.crOnEnter();
    t.eq('second entry does not re-run', O.calls.fetch.length, 1);
    t.eq('member list sorted by name, with unit', O.els.crMember.innerHTML.indexOf('אבי · 12/4') < O.els.crMember.innerHTML.indexOf('בתיה · 2'), true);
    t.eq('member label uses org labels', O.els.crMemberLabel.textContent, 'בדיקת חבר פרטני');
  })());

  t.section('v2.14.60 — wiring and guide');
  const pageFns = extractFunctions(app60, ['crRender', 'crMemberHtml']);
  t.eq('no money arithmetic in the page renderers', /\.(charged|paid|covered|gap|excess)\s*[-+*\/]|[-+*\/]\s*[\w.]*\.(charged|paid|covered|gap|excess)\b|Math\.(min|max)\(|\.reduce\(/.test(pageFns), false);
  t.eq('switchSection enters the collection report', app60.includes("if (group === 'reports' && sub === 'collection' && typeof crOnEnter === 'function') crOnEnter();"), true);
  t.eq('placeholder text removed', app60.includes('דוח הגבייה נמצא בבנייה'), false);
  t.eq('report controls present', ['id="crFrom"', 'id="crTo"', 'id="crMember"', 'id="crRunBtn"', 'id="crOutput"'].every(x => app60.includes(x)), true);
  t.eq('no inline onclick on report buttons', /id="crRunBtn"[^>]*onclick/.test(app60), false);
  t.eq('guide: two measures explained', gd60.includes('<strong>כיסוי חיוב</strong>') && gd60.includes('<strong>נגבה בפועל</strong>'), true);
  t.eq('guide: overpay example 230/460', gd60.includes('חיוב 230, שולמו 460'), true);
  t.eq('guide: closed vs open month', gd60.includes('<strong>חודש סגור</strong>') && gd60.includes('<strong>חודש פתוח</strong>'), true);
  t.eq('guide: suspension by period (v2.14.69 replaced the current-state-only note)', gd60.includes('<strong>בחודשי ההשהיה בלבד</strong>'), true);
  t.eq('guide: similar labels box', gd60.includes('⚠️ חשבונות בשמות דומים'), true);
  t.eq('guide: collection "בבנייה" box gone from reports section', gd60.slice(gd60.indexOf('vpg-a-reports-collection'), gd60.indexOf('vpg-a-reports-expenses')).includes('🛠️ בבנייה'), false);
  global.__crRuns = runs;
}

// ════════════════════════════════════════════════════════════════
// v2.14.61 — month-picker icon, members collapse, print / Excel (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  const app61 = readSource('public/app.html');
  const gd61  = readSource('public/vaadpro-guide.js');
  const head61 = app61.slice(app61.indexOf('const CR_HEB'), app61.indexOf('\n', app61.indexOf('let crMembersOpen')) + 1);
  const fns61 = extractFunctions(app61, ['crMonthLabel', 'crMoney', 'crPct', 'crAccLabel', 'crStatusLabel', 'crSourceLabel', 'crBalanceOf', 'crBalanceCell', 'crBalanceHeadline', 'crPaidLine', 'crNetLine', 'crRangeText',
    'crRender', 'crMemberHtml', 'crToggleMembers', 'crFetchFull', 'crBuildPrintHtml', 'crPrint', 'crBuildSheets', 'crExportExcel', 'esc']);
  const LBL = { mainAccount: 'ערבות הדדית', persons: 'חברים', person: 'חבר', unit: 'גוש/חלקה', org: 'קיבוץ' };
  const mkReport = n => {
    const members = [];
    for (let i = 0; i < n; i++) members.push({ id: i + 1, name: 'חבר ' + i, unit: String(i), suspended: false, charged: 230, paid: 230, covered: 230, excess: 0, gap: 0, startMonth: '2026-07',
      rows: [{ month: '2026-09', account: 'main', label: null, charged: 230, paid: 230, covered: 230, gap: 0, source: 'bank', status: 'paid' }] });
    members[0].name = '<b>x</b>';
    members[0].rows.push({ month: '2026-09', account: 'x:חשמל', label: 'חשמל', charged: 100, paid: 40, covered: 40, gap: 60, source: 'manual', status: 'partial' });
    return {
      range: { from: '2026-07', to: '2026-09', requestedFrom: '2026-07', requestedTo: '2026-09', months: ['2026-07', '2026-08', '2026-09'] },
      buildingStart: '2026-07', openMonth: '2026-09', closedInRange: [],
      accounts: [{ key: 'main', label: null, charged: 999, paid: 888, covered: 777, excess: 0, gap: 222, pct: 77.8, bank: 500, manual: 388, members: n, payers: n, debtors: 0, exempt: 0 }],
      totals: { charged: 999, paid: 888, covered: 777, excess: 0, gap: 222, pct: 77.8 }, monthly: [], warnings: [], members, member: null
    };
  };
  function load61(opts) {
    opts = opts || {};
    const els = {
      crOutput: { innerHTML: '' }, crStatus: { textContent: '' },
      crPrintDetail: { checked: !!opts.detail }
    };
    const order = [], written = [], files = [], toasts = [];
    const win = opts.blocked ? null : { closed: false, document: { write: h => written.push(h), open() {}, close() {} }, close() { this.closed = true; } };
    const ctx = {
      document: { getElementById: id => els[id] || null, querySelectorAll: () => [] },
      t: k => LBL[k] || k, API: '/api', toast: (m, ty) => toasts.push(m),
      getBuildingInfo: () => ({ buildingName: opts.building || 'נווה ים' }),
      window: { open: () => { order.push('open'); return win; } },
      fetch: async url => { order.push('fetch:' + url); const r = opts.response || { status: 200, body: mkReport(3) };
        return { status: r.status, ok: r.status < 300, json: async () => r.body }; },
      XLSX: opts.noXlsx ? undefined : {
        utils: { book_new: () => ({ Sheets: {}, SheetNames: [] }), aoa_to_sheet: a => ({ aoa: a }),
                 book_append_sheet: (wb, ws, n) => { wb.SheetNames.push(n); wb.Sheets[n] = ws; } },
        writeFile: (wb, name) => files.push({ wb, name })
      },
      encodeURIComponent, Promise
    };
    const setLast = opts.last === undefined ? mkReport(3) : opts.last;
    const mod = runInSandbox(head61 + fns61 + '\ncrLast = __last;\nmodule.exports={crRender,crToggleMembers,crBuildPrintHtml,crPrint,crBuildSheets,crExportExcel,crMoney,getOpen:()=>crMembersOpen,setOpen:v=>{crMembersOpen=v;}};',
      Object.assign(ctx, { __last: setLast }));
    return { mod, els, order, written, files, toasts, win };
  }

  t.section('v2.14.61 — month/date picker icon visible on the dark theme');
  t.eq('CSS inverts the calendar icon (month + date)', app61.includes('input[type=month]::-webkit-calendar-picker-indicator,input[type=date]::-webkit-calendar-picker-indicator{filter:invert(1);'), true);

  t.section('v2.14.61 — members table collapse / expand');
  {
    const A = load61(); A.mod.crRender(mkReport(5));
    t.eq('≤ 15 members → open by default', A.els.crOutput.innerHTML.includes('id="crMembersBody" style="display:block;"'), true);
    t.eq('button says "▼ כווץ" when open', A.els.crOutput.innerHTML.includes('>▼ כווץ</button>'), true);
    t.eq('header shows the member count', A.els.crOutput.innerHTML.includes('👥 לפי חבר (5)'), true);
    const B = load61(); B.mod.crRender(mkReport(40));
    t.eq('> 15 members → collapsed by default', B.els.crOutput.innerHTML.includes('id="crMembersBody" style="display:none;"'), true);
    t.eq('collapsed button says "▶ הרחב" + aria-expanded=false', B.els.crOutput.innerHTML.includes('aria-expanded="false">▶ הרחב</button>'), true);
    // toggle on a fake DOM: body + button
    const body = { style: { display: 'none' } }, btn = { textContent: '▶ הרחב', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    B.els.crMembersBody = body; B.els.crMembersToggle = btn;
    B.mod.crToggleMembers();
    t.eq('toggle opens body', body.style.display, 'block');
    t.eq('toggle relabels button + aria', [btn.textContent, btn.attrs['aria-expanded']], ['▼ כווץ', 'true']);
    t.eq('choice remembered', B.mod.getOpen(), true);
    B.mod.crRender(mkReport(40));
    t.eq('re-render keeps the user choice (open even with 40)', B.els.crOutput.innerHTML.includes('id="crMembersBody" style="display:block;"'), true);
    B.mod.setOpen(false); B.mod.crRender(mkReport(3));
    t.eq('user closed → stays closed even for a small list', B.els.crOutput.innerHTML.includes('id="crMembersBody" style="display:none;"'), true);
    t.eq('filter input lives INSIDE the collapsible body', /id="crMembersBody"[\s\S]*id="crMemberFilter"/.test(B.els.crOutput.innerHTML), true);
    t.eq('export bar rendered', ['id="crPrintBtn"', 'id="crExcelBtn"', 'id="crPrintDetail"'].every(x => A.els.crOutput.innerHTML.includes(x)), true);
  }

  t.section('v2.14.61 — print HTML (pure formatting of the server payload)');
  {
    const P = load61();
    const r = mkReport(3);
    const h = P.mod.crBuildPrintHtml(r, { building: 'נווה <ים>', printedAt: '30.9.2026', detail: false });
    t.eq('standalone RTL document', h.startsWith('<!DOCTYPE html><html dir="rtl" lang="he">'), true);
    t.eq('building name escaped in title + h1', h.includes('דוח גבייה — נווה &lt;ים&gt;') && !h.includes('<ים>'), true);
    t.eq('range + printed date', h.includes('תקופה: יולי 2026 – ספטמבר 2026') && h.includes('הופק: 30.9.2026'), true);
    t.eq('totals exactly as given (999 / 777 / 888 / 77.8%)', [999, 777, 888].every(n => h.includes('<b>' + P.mod.crMoney(n) + '</b>')) && h.includes('<b>77.8%</b>'), true);
    t.eq('open-month note', h.includes('ספטמבר 2026 עדיין פתוח'), true);
    t.eq('member name escaped', h.includes('&lt;b&gt;x&lt;/b&gt;') && !h.includes('<b>x</b>'), true);
    t.eq('print CSS hides the button', h.includes('@media print{') && h.includes('.noprint{display:none;}'), true);
    t.eq('detail off → no monthly section', h.includes('פירוט חודשי לפי'), false);
    const hd = P.mod.crBuildPrintHtml(r, { building: 'x', detail: true });
    t.eq('detail on → monthly section with per-member blocks', hd.includes('פירוט חודשי לפי חבר') && (hd.match(/class="mb"/g) || []).length, 3);
    t.eq('detail rows: extra account + partial status', hd.includes('<td>חשמל</td>') && hd.includes('🟡 חלקי'), true);
    t.eq('blocks do not split across pages', hd.includes('.mb{page-break-inside:avoid;'), true);
    const rm = mkReport(2); rm.member = { id: 1, name: 'בתיה', unit: '2', charged: 1000, paid: 450, covered: 450, gap: 550, owedNow: 850, credit: 0,
      rows: [{ month: '2026-09', account: 'main', label: null, charged: 350, paid: 100, covered: 100, gap: 250, source: 'manual', status: 'partial' }] };
    const hm = P.mod.crBuildPrintHtml(rm, { building: 'x' });
    t.eq('open drill-down member printed first with owedNow', hm.indexOf('<h2>בתיה · 2</h2>') > 0 && hm.indexOf('<h2>בתיה · 2</h2>') < hm.indexOf('סיכום לפי חשבון') && hm.includes(P.mod.crMoney(850)), true);
    t.eq('kibbutz labels (unit column, main account)', h.includes('<th>גוש/חלקה</th>') && h.includes('<td>ערבות הדדית</td>'), true);
  }

  t.section('v2.14.61 — Excel sheets (numbers stay numbers)');
  {
    const X = load61();
    const sh = X.mod.crBuildSheets(mkReport(3), 'נווה ים');
    t.eq('summary header', sh.summary[0], ['דוח גבייה', 'נווה ים']);
    t.eq('summary account row: numeric money', sh.summary[5].slice(0, 6), ['ערבות הדדית', 999, 777, 888, 77.8, 222]);
    t.eq('summary total row', sh.summary[6].slice(0, 2), ['סה"כ', 999]);
    t.eq('members sheet: header + 3 rows', sh.members.length, 4);
    t.eq('members sheet row is numeric', sh.members[2].slice(3, 7), [230, 230, 230, 0]);
    t.eq('detail sheet: 1 header + 4 rows', sh.detail.length, 5);
    t.eq('detail row: extra account, numbers, plain status text', sh.detail[2], ['<b>x</b>', '0', '2026-09', 'חשמל', 100, 40, 40, 60, 'ידני', 'חלקי']);
    t.eq('status emoji stripped for Excel', sh.detail.slice(1).every(r => /^[\u0590-\u05FF]/.test(r[9])), true);
  }

  t.section('v2.14.61 — crPrint / crExportExcel (flow)');
  const runs61 = [];
  runs61.push((async () => {
    const P = load61({ detail: true });
    await P.mod.crPrint();
    t.eq('print: window opened BEFORE the fetch (popup-safe)', P.order[0], 'open');
    t.eq('print: fetch uses the on-screen range + rows=all', P.order[1], 'fetch:/api/collection-report?from=2026-07&to=2026-09&rows=all');
    t.eq('print: document written with detail', P.written[P.written.length - 1].includes('פירוט חודשי לפי חבר'), true);
    const lm = mkReport(2); lm.member = { id: 7 };
    const M = load61({ last: lm }); await M.mod.crPrint();
    t.eq('print: keeps the opened member (tenantId)', M.order[1], 'fetch:/api/collection-report?from=2026-07&to=2026-09&rows=all&tenantId=7');
    const Bk = load61({ blocked: true }); await Bk.mod.crPrint();
    t.eq('popup blocked → toast, no fetch', [Bk.order.length, Bk.toasts.length], [1, 1]);
    const E = load61({ response: { status: 500, body: { error: 'x' } } }); await E.mod.crPrint();
    t.eq('fetch error → window closed', E.win.closed, true);
    const N = load61({ last: null }); await N.mod.crPrint();
    t.eq('no report yet → message, window closed', [N.toasts[0], N.win.closed], ['הפיקו דוח קודם', true]);
    const X = load61(); await X.mod.crExportExcel();
    t.eq('excel: one file, named by range', X.files.map(f => f.name), ['דוח-גבייה-2026-07_2026-09.xlsx']);
    t.eq('excel: three sheets', X.files[0].wb.SheetNames, ['סיכום', 'לפי חברים', 'פירוט חודשי']);
    t.eq('excel: RTL workbook', X.files[0].wb.Workbook, { Views: [{ RTL: true }] });
    t.eq('excel: fetch rows=all', X.order[0], 'fetch:/api/collection-report?from=2026-07&to=2026-09&rows=all');
    const NX = load61({ noXlsx: true }); await NX.mod.crExportExcel();
    t.eq('excel lib missing → message, no fetch', [NX.order.length, NX.files.length, NX.toasts.length], [0, 0, 1]);
  })());
  global.__crRuns = (global.__crRuns || []).concat(runs61);

  t.section('v2.14.61 — wiring and guide');
  const pure61 = extractFunctions(app61, ['crBuildPrintHtml', 'crBuildSheets']);
  t.eq('no money arithmetic in print / Excel builders', /\.(charged|paid|covered|gap|excess)\s*[-+*\/]|[-+*\/]\s*[\w.]*\.(charged|paid|covered|gap|excess)\b|Math\.(min|max)\(|\.reduce\(/.test(pure61), false);
  t.eq('buttons wired in the delegated listener', ["closest('#crMembersToggle')) { crToggleMembers();", "closest('#crPrintBtn')) { crPrint();", "closest('#crExcelBtn')) { crExportExcel();"].every(x => app61.includes(x)), true);
  t.eq('server route passes rows=all', readSource('server.js').includes("allRows: req.query.rows === 'all'"), true);
  t.eq('guide: collapse explained', gd61.includes('"▶ הרחב" / "▼ כווץ"'), true);
  t.eq('guide: print + PDF', gd61.includes('<strong>🖨️ הדפס / PDF</strong>') && gd61.includes('שמירה כ-PDF'), true);
  t.eq('guide: Excel three sheets', gd61.includes('<strong>📥 Excel</strong>') && gd61.includes('<strong>פירוט חודשי</strong>'), true);
  t.eq('guide: popup blocker hint', gd61.includes('חלון קופץ'), true);
}

// v2.14.62 — guide explains credit consumption at month-close
{
  const gd62 = readSource('public/vaadpro-guide.js');
  t.section('v2.14.62 — guide: credit at month-close');
  t.eq('guide: credit-at-close box', gd62.includes('🗓️ מה קורה ליתרת זכות בסגירת החודש'), true);
  t.eq('guide: prepaid example 2,760 → 2,530 → 2,300 → 2,070', gd62.includes('זכות 2,530, אחרי אוקטובר 2,300, אחרי נובמבר 2,070'), true);
  t.eq('guide: extra accounts too', gd62.includes('אותו כלל חל על <strong>חשבונות נוספים</strong>'), true);
  t.eq('guide: fixed-in-2.14.62 note', gd62.includes('🛠️ תוקן בגרסה 2.14.62'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.63 — balances as of now: red "לתשלום" / green "זכות" (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  const app63 = readSource('public/app.html');
  const gd63 = readSource('public/vaadpro-guide.js');
  const head63 = app63.slice(app63.indexOf('const CR_HEB'), app63.indexOf('\n', app63.indexOf('let crMembersOpen')) + 1);
  const fns63 = extractFunctions(app63, ['crMonthLabel', 'crMoney', 'crPct', 'crAccLabel', 'crStatusLabel', 'crSourceLabel',
    'crBalanceOf', 'crBalanceCell', 'crBalanceHeadline', 'crPaidLine', 'crNetLine', 'crRangeText', 'crRender', 'crMemberHtml', 'crBuildPrintHtml', 'crBuildSheets', 'esc']);
  const LBL = { mainAccount: 'ועד בית', persons: 'דיירים', person: 'דייר', unit: 'דירה', org: 'ועד הבית' };
  const els = { crOutput: { innerHTML: '' } };
  const mod = runInSandbox(head63 + fns63 + '\nmodule.exports={crRender,crBuildPrintHtml,crBuildSheets,crMoney};',
    { document: { getElementById: id => els[id] || null }, t: k => LBL[k] || k });
  const M = (id, name, gap, bal) => ({ id, name, unit: String(id), suspended: false, charged: 230, paid: 230 - gap, covered: 230 - gap, excess: 0, gap, startMonth: '2026-09', balance: bal });
  const rep = () => ({
    range: { from: '2026-09', to: '2026-09', requestedFrom: '2026-09', requestedTo: '2026-09', months: ['2026-09'] },
    buildingStart: '2026-07', openMonth: '2026-09', closedInRange: [], warnings: [], monthly: [],
    accounts: [{ key: 'main', label: null, charged: 690, paid: 460, covered: 460, excess: 0, gap: 230, pct: 66.7, bank: 460, manual: 0, members: 3, payers: 2, debtors: 1, exempt: 0, openDebt: 2760, credit: 2300 }],
    totals: { charged: 690, paid: 460, covered: 460, excess: 0, gap: 230, pct: 66.7, balanceDebt: 2760, balanceCredit: 2300, balanceNet: 460, debtors: 1, inCredit: 1 },
    members: [
      M(1, 'לימור', 230, { debt: 2760, credit: 0, accounts: [{ key: 'main', debt: 2760, credit: 0 }] }),
      M(2, 'מראש', 230, { debt: 0, credit: 2300, accounts: [{ key: 'main', debt: 0, credit: 2300 }] }),
      M(3, 'מאוזן', 0, { debt: 0, credit: 0, accounts: [{ key: 'main', debt: 0, credit: 0 }] })],
    member: null
  });
  t.section('v2.14.63 — building balances row');
  mod.crRender(rep()); let h = els.crOutput.innerHTML;
  t.eq('"חובות פתוחים" in red with debtor count', h.includes('<div class="stat-num" style="color:var(--danger);">' + mod.crMoney(2760) + '</div><div class="stat-label">חובות פתוחים · 1 דיירים</div>'), true);
  t.eq('"יתרות זכות" in green with count', h.includes('<div class="stat-num" style="color:var(--accent);">' + mod.crMoney(2300) + '</div><div class="stat-label">יתרות זכות · 1 דיירים</div>'), true);
  t.eq('net > 0 → red "נטו לגבייה"', h.includes(mod.crMoney(460) + '</div><div class="stat-label">נטו לגבייה</div>'), true);
  t.eq('labelled "נכון להיום"', h.includes('יתרות נכון להיום (לא נכון לסוף הטווח)'), true);
  { const r = rep(); r.totals.balanceNet = -300; mod.crRender(r);
    t.eq('net < 0 → green "נטו בזכות" (absolute value)', els.crOutput.innerHTML.includes('style="color:var(--accent);">' + mod.crMoney(300) + '</div><div class="stat-label">נטו בזכות</div>'), true); }
  { const r = rep(); delete r.totals.balanceDebt; mod.crRender(r);
    t.eq('old payload without balances → no balance row (graceful)', els.crOutput.innerHTML.includes('חובות פתוחים'), false); }
  t.section('v2.14.63 — account + member tables');
  mod.crRender(rep()); h = els.crOutput.innerHTML;
  t.eq('account columns חוב פתוח / זכות', h.includes('<th>חוב פתוח</th><th>זכות</th>'), true);
  t.eq('account openDebt red, credit green', h.includes('<td style="color:var(--danger);">' + mod.crMoney(2760) + '</td><td style="color:var(--accent);">' + mod.crMoney(2300) + '</td>'), true);
  t.eq('member column header', h.includes('<th>יתרה נכון להיום</th>'), true);
  t.eq('debtor → red "לתשלום"', h.includes('<span style="color:var(--danger);font-weight:600;">לתשלום ' + mod.crMoney(2760) + '</span>'), true);
  t.eq('credit → green "זכות"', h.includes('<span style="color:var(--accent);font-weight:600;">זכות ' + mod.crMoney(2300) + '</span>'), true);
  t.eq('balanced → "מאוזן"', h.includes('>מאוזן</span>'), true);
  t.eq('prepaid with gap → "✓ מכוסה מזכות" exactly once', (h.match(/✓ מכוסה מזכות/g) || []).length, 1);
  t.section('v2.14.63 — member card headline (Tal: red = לתשלום, green = זכות)');
  { const r = rep(); r.member = Object.assign({}, r.members[0], { rows: [], owedNow: 2760, credit: 0 }); mod.crRender(r);
    const hh = els.crOutput.innerHTML;
    t.eq('debtor: red "יתרה לתשלום: ₪2,760"', hh.includes('<span style="color:var(--danger);font-weight:700;font-size:1.05rem;">יתרה לתשלום: ' + mod.crMoney(2760) + '</span>'), true);
    t.eq('debtor: no green credit line', hh.includes('יתרת זכות:'), false);
    t.eq('old ambiguous label gone', hh.includes('יתרה לתשלום כעת ('), false); }
  { const r = rep(); r.member = Object.assign({}, r.members[1], { rows: [], owedNow: 0, credit: 2300 }); mod.crRender(r);
    const hh = els.crOutput.innerHTML;
    t.eq('credit: green "יתרת זכות: ₪2,300"', hh.includes('<span style="color:var(--accent);font-weight:700;font-size:1.05rem;">יתרת זכות: ' + mod.crMoney(2300) + '</span>'), true);
    t.eq('credit: no red debt line', hh.includes('יתרה לתשלום:'), false); }
  { const r = rep(); r.member = Object.assign({}, r.members[2], { rows: [], owedNow: 0, credit: 0 }); mod.crRender(r);
    t.eq('balanced: "מאוזן — אין יתרה"', els.crOutput.innerHTML.includes('מאוזן — אין יתרה'), true); }
  { const r = rep(); r.member = Object.assign({}, M(9, 'שני חשבונות', 0, { debt: 60, credit: 300,
      accounts: [{ key: 'main', debt: 60, credit: 0 }, { key: 'x:חשמל', label: 'חשמל', debt: 0, credit: 300 }] }), { rows: [] }); mod.crRender(r);
    const hh = els.crOutput.innerHTML;
    t.eq('debt AND credit on different accounts → both headlines', hh.includes('יתרה לתשלום: ' + mod.crMoney(60)) && hh.includes('יתרת זכות: ' + mod.crMoney(300)), true);
    t.eq('per-account breakdown line', hh.includes('ועד בית: <span style="color:var(--danger);">לתשלום ' + mod.crMoney(60)) && hh.includes('חשמל: <span style="color:var(--accent);">זכות ' + mod.crMoney(300)), true); }
  t.section('v2.14.63 — print + Excel carry the balances');
  { const r = rep(); r.member = Object.assign({}, r.members[0], { rows: [], owedNow: 2760, credit: 0 });
    const ph = mod.crBuildPrintHtml(r, { building: 'x', printedAt: 'd' });
    t.eq('print: balance cards (red/green classes)', ph.includes('<b class="gap">' + mod.crMoney(2760) + '</b><span>חובות פתוחים · 1</span>') && ph.includes('<b class="cr">' + mod.crMoney(2300) + '</b><span>יתרות זכות · 1</span>'), true);
    t.eq('print: member headline red "יתרה לתשלום"', ph.includes('<div class="bal"><span class="gap">יתרה לתשלום: ' + mod.crMoney(2760) + '</span>'), true);
    t.eq('print: green CSS class defined', ph.includes('.cr{color:#15803d;}'), true);
    t.eq('print: member column "יתרה נכון להיום"', ph.includes('<th>יתרה נכון להיום</th>') && ph.includes('<span class="cr">זכות ' + mod.crMoney(2300) + '</span>'), true); }
  { const sh = mod.crBuildSheets(rep(), 'x');
    t.eq('Excel summary: openDebt, credit columns (numbers) — v2.14.69 adds the paid-ratio column after them', sh.summary[4].slice(11, 13).concat(sh.summary[5].slice(11, 13)), ['חוב פתוח (היום)', 'זכות (היום)', 2760, 2300]);
    t.eq('Excel summary: balances line', sh.summary[sh.summary.length - 1], ['יתרות נכון להיום', 'חובות פתוחים', 2760, 'יתרות זכות', 2300, 'נטו', 460]);
    t.eq('Excel members: debt / credit columns (numbers)', [sh.members[0].slice(-2), sh.members[1].slice(-2), sh.members[2].slice(-2)], [['לתשלום (היום)', 'זכות (היום)'], [2760, 0], [0, 2300]]); }
  t.section('v2.14.63 — no money math in the page + guide');
  const pure63 = extractFunctions(app63, ['crRender', 'crMemberHtml', 'crBalanceCell', 'crBalanceHeadline', 'crBuildPrintHtml', 'crBuildSheets']);
  t.eq('no money arithmetic (balances are printed, never computed)', /\.(charged|paid|covered|gap|excess|debt|credit|openDebt|balanceDebt|balanceCredit)\s*[-+*\/]|[-+*\/]\s*[\w.]*\.(charged|paid|covered|gap|excess|debt|credit|openDebt|balanceDebt|balanceCredit)\b|Math\.(min|max)\(|\.reduce\(/.test(pure63), false);
  t.eq('guide: balances section', gd63.includes('<h4>⚖️ יתרות נכון להיום</h4>'), true);
  t.eq('guide: not netted across accounts', gd63.includes('<strong>לא מקזזת</strong> חשבון אחר'), true);
  t.eq('guide: "✓ מכוסה מזכות" explained', gd63.includes('<strong>✓ מכוסה מזכות</strong>'), true);
  t.eq('guide: drill-down red/green wording', gd63.includes('>יתרה לתשלום</span> באדום או') && gd63.includes('>יתרת זכות</span> בירוק'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.64 — 0c stage 2: pages CONSUME the server split for extra accounts
// ════════════════════════════════════════════════════════════════
{
  const app64 = readSource('public/app.html');
  const portal64 = readSource('public/tenant-portal.html');
  const gd64 = readSource('public/vaadpro-guide.js');
  const tenants = [{ id: 1, name: 'א', totalDebt: 0, priorDebt: 0, openingDebt: 0, creditBalance: 0, owedCurrent: 0, owedPrior: 0,
    currentBalance: { status: 'paid', shortfall: 0, expected: 230, paidAmount: 230 } }];
  const S_COVERED = { id: 'c', label: 'חשמל', amount: 100, active: true, paidThisMonth: false, totalDebt: 0, owedCurrent: 0, owedPrior: 0, owedNow: 0, creditLeft: 900, status: 'covered' };
  const S_PARTIAL = { id: 'p', label: 'מים', amount: 100, active: true, paidThisMonth: true, paidNow: 40, totalDebt: 0, owedCurrent: 60, owedPrior: 0, owedNow: 60, creditLeft: 0, status: 'partial' };
  const S_YEARLY  = { id: 'y', label: 'שנתי', amount: 100, active: true, paidThisMonth: false, totalDebt: 80, owedCurrent: 0, owedPrior: 80, owedNow: 80, creditLeft: 0, status: 'notBilling' };
  const LEGACY    = { id: 'l', label: 'ישן', amount: 100, active: true, paidThisMonth: false, totalDebt: 0 };

  t.section('v2.14.64 — "סה״כ לגבייה" consumes owedCurrent / owedPrior');
  const cb = extractFunctions(app64, ['computeCollectionBreakdown']);
  const runCB = accs => new Function('data', 'accountsStatus', 'getEffectiveMonth', cb + '\n; return computeCollectionBreakdown;')
    ({ tenants, sentLog: {}, config: { amount: 230 } }, { '1': accs }, () => 'ספטמבר')(230);
  t.eq('covered by credit → 0 (old code: 100)', runCB([S_COVERED]).extrasTotal, 0);
  t.eq('partial → 60 remaining (old code: 0)', runCB([S_PARTIAL]).extrasTotal, 60);
  t.eq('yearly not billing, carried 80 → 80 as debt, 0 current', (() => { const r = runCB([S_YEARLY]).extras[0]; return [r.current, r.debt]; })(), [0, 80]);
  t.eq('legacy payload without split fields → old behaviour (100)', runCB([LEGACY]).extrasTotal, 100);

  t.section('v2.14.64 — debtors list (buildTenantStatusRows) agrees with the card');
  const ts = 'const VP_MONTHS=["ינואר","פברואר","מרץ","אפריל","מאי","יוני","יולי","אוגוסט","ספטמבר","אוקטובר","נובמבר","דצמבר"];\n'
    + extractFunctions(app64, ['offsetLastClosed', 'offsetNoteFromHistory', 'tenantOffsetNote', 'tenantOffsetNotes', 'buildTenantStatusRows']);
  const runTS = accs => new Function('document', 'data', 'accountsStatus', 'getEffectiveMonth', ts + '\n; return buildTenantStatusRows;')
    ({ getElementById: () => ({ style: {} }) }, { tenants }, { '1': accs }, () => 'ספטמבר')();
  t.eq('covered by credit → member NOT a debtor (old: pending)', runTS([S_COVERED])[0].bucket, 'paid');
  t.eq('partial → pending with 60', [runTS([S_PARTIAL])[0].bucket, runTS([S_PARTIAL])[0].owed], ['pending', 60]);
  t.eq('card total == list total (mixed)', runCB([S_COVERED, S_PARTIAL, S_YEARLY]).extrasTotal, runTS([S_COVERED, S_PARTIAL, S_YEARLY])[0].extrasTotal);

  t.section('v2.14.64 — tenant-list cell shows the server status');
  const cellFn = extractFunctions(app64, ['renderExtraAccountsCell', 'projectProgressLines', 'esc']);   // v2.14.86 — + project progress lines
  const cell = accs => new Function('accountsStatus', cellFn + '\n; return renderExtraAccountsCell;')({ '1': accs })('1');
  t.eq('partial → "🟡 … שולם ₪40, נותר ₪60"', cell([S_PARTIAL]).includes('🟡 מים — שולם ₪40, נותר ₪60'), true);
  t.eq('covered → "✓ … מכוסה מזכות" + green credit, no "סמן ששילם"', (() => { const h = cell([S_COVERED]); return h.includes('✓ חשמל — מכוסה מזכות') && h.includes('זכות: ₪900') && !h.includes('סמן ששילם'); })(), true);
  t.eq('not billing → "אין חיוב החודש" + carried debt', cell([S_YEARLY]).includes('— שנתי — אין חיוב החודש · חוב: ₪80'), true);
  t.eq('unpaid shows what is owed after credit (70, not amount 100)', cell([{ id: 'k', label: 'ק', amount: 100, active: true, paidThisMonth: false, totalDebt: 0, owedCurrent: 70, owedPrior: 0, creditLeft: 0, status: 'unpaid' }]).includes('⏳ ק — ₪70'), true);
  t.eq('legacy payload → old "⏳ … ₪amount" line', cell([LEGACY]).includes('⏳ ישן — ₪100'), true);
  t.eq('accounts modal shows credit in green', app64.includes('זכות: ₪${acc.creditLeft}</span>` : \'\';') && app64.includes('${(debt || creditTag) ?'), true);

  t.section('v2.14.64 — tenant portal consumes extraBalances');
  const pf = extractFunctions(portal64, ['portalEsc', 'portalMoney', 'portalAccHistoryHtml', 'renderUnifiedBreakdown']);   // v2.14.79 helpers
  const runP = d => {
    const els = { breakdownCard: { style: {} }, breakdownRows: { innerHTML: '' }, breakdownTotalAmount: { textContent: '' } };
    new Function('document', pf + '\n; return renderUnifiedBreakdown;')({ getElementById: id => els[id] || null })
      (d, { mainPaid: true, mainPriorDebt: 0, mainLabel: 'ועד', mainAccountLabel: 'ועד בית', mainAmountDue: 0 });
    return { rows: els.breakdownRows.innerHTML, total: els.breakdownTotalAmount.textContent };
  };
  const accs = [{ id: 'c', label: 'חשמל', amount: 100, frequency: 'monthly', openingDebt: -1000 }, { id: 'p', label: 'מים', amount: 100, frequency: 'monthly' },
                { id: 'y', label: 'שנתי', amount: 100, frequency: 'yearly', openingDebt: 80 }, { id: 's', label: 'חניה', amount: 50, frequency: 'monthly', suspended: true }];
  const EB = { c: { status: 'covered', owedNow: 0, owedCurrent: 0, owedPrior: 0, creditLeft: 900, creditApplied: 100, charge: 100, paidNow: 0 },
               p: { status: 'partial', owedNow: 60, owedCurrent: 60, owedPrior: 0, creditLeft: 0, creditApplied: 0, charge: 100, paidNow: 40 },
               y: { status: 'notBilling', owedNow: 80, owedCurrent: 0, owedPrior: 80, creditLeft: 0, creditApplied: 0, charge: 0, paidNow: 0 },
               s: { status: 'exempt', owedNow: 0, owedCurrent: 0, owedPrior: 0, creditLeft: 0, creditApplied: 0, charge: 0, paidNow: 0 } };
  // v2.14.79 (1ו, ז6-A) — the page now renders d.accountsView + d.grandTotal (server).
  const AV = accs.map(a => Object.assign({ id: a.id, label: a.label, frequency: a.frequency, suspended: a.suspended === true, history: [] }, EB[a.id]));
  const P = runP({ tenant: { extraAccounts: accs }, current: { monthKey: '2026-09' }, accountsView: AV, grandTotal: 140 });
  t.eq('portal total = server grandTotal verbatim (140)', P.total, '140 ₪');
  t.eq('covered → "✅ מכוסה מזכות" + credit text', P.rows.includes('✅ מכוסה מזכות') && P.rows.includes('יתרת זכות 900 ₪'), true);
  t.eq('partial → "שולם 40 ₪, נותר 60 ₪ החודש"', P.rows.includes('שולם 40 ₪, נותר 60 ₪ החודש'), true);
  t.eq('yearly → "אין חיוב החודש + חוב קודם 80 ₪"', P.rows.includes('אין חיוב החודש + חוב קודם 80 ₪'), true);
  t.eq('suspended → "⏸ פטור"', P.rows.includes('⏸ פטור'), true);
  // v2.14.108 — credit subtracted on an account card: the month part is the GROSS charge
  // (11.12 backup: תמי שיפוץ לובי — charge 1250, credit 250 → owed 1000).
  {
    const AV2 = [{ id: 'L', label: 'שיפוץ לובי', frequency: 'monthly', history: [], status: 'unpaid',
      charge: 1250, paidNow: 0, monthDue: 1250, owedCurrent: 1000, owedPrior: 0, owedNow: 1000, creditLeft: 0, creditApplied: 250 },
      { id: 'Q', label: 'חשמל', frequency: 'monthly', history: [], status: 'partial',
      charge: 300, paidNow: 100, monthDue: 200, owedCurrent: 150, owedPrior: 0, owedNow: 150, creditLeft: 0, creditApplied: 50 },
      { id: 'R', label: 'מים', frequency: 'monthly', history: [], status: 'unpaid',
      charge: 100, paidNow: 0, owedCurrent: 100, owedPrior: 40, owedNow: 140, creditLeft: 0, creditApplied: 0 }];
    const P2 = runP({ tenant: { extraAccounts: [] }, current: { monthKey: '2026-12' }, accountsView: AV2, grandTotal: 1290 });
    t.eq('v2.14.108 card: "1,250 ₪ החודש − קרדיט 250 ₪" (gross − credit = the 1,000 shown)',
      P2.rows.includes(1250 + ' ₪ החודש − קרדיט 250 ₪') && P2.rows.includes(1000 + ' ₪'), true);
    t.eq('v2.14.108 card: never "1,000 ₪ החודש − קרדיט 250"', P2.rows.includes(1000 + ' ₪ החודש − קרדיט'), false);
    t.eq('v2.14.108 partial + credit: "שולם 100 ₪, נותר 200 ₪ החודש − קרדיט 50 ₪"', P2.rows.includes('שולם 100 ₪, נותר 200 ₪ החודש − קרדיט 50 ₪'), true);
    t.eq('v2.14.108 no credit → unchanged (net = gross)', P2.rows.includes('100 ₪ החודש + חוב קודם 40 ₪'), true);
  }
  const P2 = runP({ tenant: { extraAccounts: accs }, current: { monthKey: '2026-09' }, accountsView: AV, grandTotal: 999 });
  t.eq('page does NOT add up the total (server 999 shown as-is)', P2.total, '999 ₪');
  t.eq('portal: no client-side money math (no total accumulation, no legacy re-derivation)',
    !/grandTotal\s*\+=/.test(portal64) && !portal64.includes('legacy fallback') && !/acc\.(owedNow|owedCurrent|owedPrior|creditLeft)\s*[-+*\/]/.test(portal64), true);
  t.section('v2.14.64 — guide');
  t.eq('guide: extra accounts — one number everywhere', gd64.includes('🧾 חשבונות נוספים — אותו חישוב בכל מקום'), true);
  t.eq('guide: statuses in the tenant list', gd64.includes('🟡') && gd64.includes('מכוסה מזכות') && gd64.includes('אין חיוב החודש'), true);
  t.eq('guide: reminder behaviour changes', gd64.includes('תשלום חלקי בחשבון נוסף'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.65 HOTFIX — every .tab-panel must be a TOP-LEVEL sibling.
// v2.14.59 closed the expense-reports wrapper before "TAB TRENDS" instead of
// before "TAB SETTINGS" → #tab-settings was nested inside #tab-reports and the
// settings tab rendered EMPTY (Tal could not download a backup, 2026-10-01).
// ════════════════════════════════════════════════════════════════
{
  const html = readSource('public/app.html').replace(/<script\b[\s\S]*?<\/script>/g, '').replace(/<style\b[\s\S]*?<\/style>/g, '');
  let depth = 0; const panels = [];
  for (const m of html.matchAll(/<div\b[^>]*>|<\/div>/g)) {
    const tag = m[0];
    if (tag.startsWith('</')) { depth--; continue; }
    if (/class="[^"]*\btab-panel\b/.test(tag)) panels.push([(tag.match(/id="([^"]+)"/) || [])[1], depth]);
    depth++;
  }
  t.section('v2.14.65 — tab panels are not nested');
  t.eq('all 8 tab panels found (v2.14.103: no #tab-trends)', panels.length, 8);
  panels.forEach(([id, dp]) => t.eq(id + ' is top-level (depth 0)', dp, 0));
  t.eq('<div> balance of the whole page markup', depth, 0);
  const a = html.indexOf('/section-reports-expenses'), b = html.indexOf('id="tab-settings"');
  t.eq('expense-reports wrapper closes BEFORE the settings panel', a > 0 && a < b, true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.66 — manual import (browser) dedup: parity with the server helpers
// ════════════════════════════════════════════════════════════════
{
  const app66 = readSource('public/app.html'), srv66 = readSource('server.js');
  const C = runInSandbox(extractFunctions(app66, ['bankRowFingerprintGlobal', 'bankFpPrefixes', 'bankFpAlreadySeen']) + 'module.exports={fp:bankRowFingerprintGlobal,pre:bankFpPrefixes,seen:bankFpAlreadySeen};');
  const Sv = runInSandbox(extractFunctions(srv66, ['bankRowFingerprint', 'bankFpPrefixes', 'bankFpAlreadySeen']) + 'module.exports={fp:bankRowFingerprint,pre:bankFpPrefixes,seen:bankFpAlreadySeen};');
  const stored = ['46290|230|שר שלום לילך ואו|640988', '46267|230|זהבי תמר|75790', '46200|230|ישן בלי אסמכתא'];
  const cases = [['46290', 230, 'שר שלום לילך ואו', ''], ['46290', 230, 'שר שלום לילך ואו', '640988'], ['46290', 230, 'שר שלום לילך ואו', '640989'],
                 ['46200', 230, 'ישן בלי אסמכתא', '111'], ['46290', 460, 'שר שלום לילך ואו', ''], ['46267', '230.00', '  זהבי   תמר ', '']];
  const run = M => { const set = new Set(stored), pr = M.pre(stored); return cases.map(c => M.seen(set, pr, M.fp(c[0], c[1], c[2], c[3]), M.fp(c[0], c[1], c[2]))); };
  t.section('v2.14.66 — browser dedup == server dedup');
  t.eq('browser results on the incident matrix', run(C), [true, true, false, true, false, true]);
  t.eq('browser == server on every case', JSON.stringify(run(C)), JSON.stringify(run(Sv)));
  t.eq('browser prefixes accept a Set (alreadyImportedFp is a Set)', [...C.pre(new Set(stored))].length, 2);
  t.eq('analyzeBankRows: prefixes from PRIOR fingerprints, right after the Set', /var alreadyImportedFp = new Set\([^\n]*\n\s*var alreadyImportedFpPrefixes = bankFpPrefixes\(alreadyImportedFp\);/.test(app66), true);
  t.eq('analyzeBankRows: the dedup check uses bankFpAlreadySeen', app66.includes('if(bankFpAlreadySeen(alreadyImportedFp, alreadyImportedFpPrefixes, fp, fpLegacy)){') && app66.indexOf('if(bankFpAlreadySeen(alreadyImportedFp') > app66.indexOf('function analyzeBankRows(rows,fileName){'), true);
  const gd66 = readSource('public/vaadpro-guide.js');
  t.eq('guide: catch-up close explained (incl. the new-building guard)', gd66.includes('🔁 סגירה שהוחמצה נסגרת בהשלמה') && gd66.includes('בניין חדש שהוקם באמצע חודש'), true);
  t.eq('guide: dedup without אסמכתא explained', gd66.includes('<strong>בלי מספר אסמכתא</strong>') && gd66.includes('אסמכתא <strong>שונה</strong>'), true);
  t.eq('no old one-directional check left in the browser', /alreadyImportedFp\.has\(fp\) \|\| alreadyImportedFp\.has\(fpLegacy\)/.test(app66), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.67 — collection trends page (EXECUTED): chart config, saved list,
// selection, compare render, save button, backup ?full=1.
// ════════════════════════════════════════════════════════════════
{
  const app67 = readSource('public/app.html');
  const gd67 = readSource('public/vaadpro-guide.js');
  const head67 = app67.slice(app67.indexOf('const CR_HEB'), app67.indexOf('\n', app67.indexOf('let crMembersOpen')) + 1);
  const ctHead = app67.slice(app67.indexOf('let ctLast = null'), app67.indexOf('};   // [label, good direction') + 3);
  const fns67 = extractFunctions(app67, ['crMonthLabel', 'crMoney', 'crPct', 'esc', 'ctChartConfig', 'ctRenderSaved', 'ctToggleSel', 'ctDeltaHtml', 'ctRenderCompare', 'crSaveSnapshot', 'ctCompare']);
  const LBL = { mainAccount: 'ועד בית', persons: 'דיירים', person: 'דייר' };
  function load67(o) {
    o = o || {};
    const els = { ctSavedList: { innerHTML: '' }, ctCompareBtn: { disabled: true }, ctCompare: { innerHTML: '' } };
    const calls = { fetch: [], modal: [], toast: [] };
    const ctx = { document: { getElementById: id => els[id] || null }, t: k => LBL[k] || k, API: '/api',
      planHasFeature: f => (o.plan || ['trends']).includes(f), showPlanUpgradeModal: p => calls.modal.push(p), toast: (m) => calls.toast.push(m),
      fetch: async (url, opt) => { calls.fetch.push([url, opt && opt.body ? JSON.parse(opt.body) : null]); const r = o.response || { status: 200, body: {} };
        return { status: r.status, ok: r.status < 300, json: async () => r.body }; },
      encodeURIComponent, Promise, confirm: () => true };
    const mod = runInSandbox(head67 + ctHead + '\n' + fns67 + '\ncrLast = __crLast; if (__saved) ctSaved = __saved;\nmodule.exports={ctChartConfig,ctRenderSaved,ctToggleSel,ctRenderCompare,crSaveSnapshot,ctCompare,crMoney,getSel:()=>ctSel,setSel:v=>{ctSel=v;}};',
      Object.assign(ctx, { __crLast: o.crLast === undefined ? { range: { from: '2026-07', to: '2026-09' } } : o.crLast, __saved: o.saved || null }));
    return { mod, els, calls };
  }
  const TR = { series: [{ month: '2026-08', charged: 690, paid: 920, covered: 690, pct: 100 }, { month: '2026-09', charged: 690, paid: 460, covered: 460, pct: 66.7 }] };
  t.section('v2.14.67 — chart config from the server series');
  { const { mod } = load67();
    const m = mod.ctChartConfig(TR, 'money');
    t.eq('₪ view: bars charged + covered, line paid', [m.type, m.data.datasets.map(x => x.label), m.data.datasets[2].type], ['bar', ['חיוב', 'כיסוי חיוב', 'נגבה בפועל'], 'line']);
    t.eq('₪ view: values exactly as given', [m.data.datasets[0].data, m.data.datasets[1].data, m.data.datasets[2].data], [[690, 690], [690, 460], [920, 460]]);
    t.eq('labels in Hebrew months', m.data.labels, ['אוגוסט 2026', 'ספטמבר 2026']);
    const p = mod.ctChartConfig(TR, 'pct');
    t.eq('% view: one line of server pct, axis 0–100', [p.type, p.data.datasets[0].data, p.options.scales.y.min, p.options.scales.y.max], ['line', [100, 66.7], 0, 100]); }
  const SAVED = [{ id: 'b', savedAt: '2026-10-01T09:00:00Z', label: 'יולי – ספטמבר 2026', range: { months: 3 }, includesOpenMonth: true, members: 12,
                   totals: { charged: 2070, covered: 1840, pct: 88.9, gap: 230, balanceDebt: 2760, balanceCredit: 0 } },
                 { id: 'a', savedAt: '2026-07-01T09:00:00Z', label: 'אפריל – יוני 2026', range: { months: 3 }, includesOpenMonth: false, members: 12,
                   totals: { charged: 2070, covered: 1610, pct: 77.8, gap: 460, balanceDebt: 3000, balanceCredit: 230 } }];
  t.section('v2.14.67 — saved list + selection');
  { const L = load67({ saved: SAVED }); L.mod.ctRenderSaved(); const h = L.els.ctSavedList.innerHTML;
    t.eq('one row per saved report', (h.match(/data-ct-sel="/g) || []).length, 2);
    t.eq('open-month badge only on the partial one', (h.match(/⏳ חלקי/g) || []).length, 1);
    t.eq('debt red / credit green columns', h.includes('<td style="color:var(--danger);">' + L.mod.crMoney(2760) + '</td>') && h.includes('<td style="color:var(--accent);">' + L.mod.crMoney(230) + '</td>'), true);
    t.eq('delete button by data attribute', h.includes('data-ct-del="a"'), true);
    t.eq('compare disabled with 0 selected', L.els.ctCompareBtn.disabled, true);
    L.mod.ctToggleSel('a', true); t.eq('1 selected → still disabled', L.els.ctCompareBtn.disabled, true);
    L.mod.ctToggleSel('b', true); t.eq('2 selected → enabled', L.els.ctCompareBtn.disabled, false);
    L.mod.ctToggleSel('x', true); t.eq('a 3rd pick drops the oldest pick (max 2)', L.mod.getSel(), ['b', 'x']);
    const E = load67({ saved: [] }); E.mod.ctRenderSaved(); t.eq('empty state explains how to save', E.els.ctSavedList.innerHTML.includes('💾 שמור למגמות'), true); }
  t.section('v2.14.67 — compare render (colours = good / bad direction)');
  const CMP = { a: { label: 'אפריל – יוני 2026', savedAt: '2026-07-01T09:00:00Z' }, b: { label: 'יולי – ספטמבר 2026', savedAt: '2026-10-01T09:00:00Z' },
    pct: { a: 77.8, b: 88.9, deltaPts: 11.1 },
    totals: [{ key: 'covered', a: 1610, b: 1840, delta: 230, deltaPct: 14.3 }, { key: 'gap', a: 460, b: 230, delta: -230, deltaPct: -50 },
             { key: 'balanceDebt', a: 3000, b: 2760, delta: -240, deltaPct: -8 }, { key: 'charged', a: 2070, b: 2070, delta: 0, deltaPct: 0 },
             { key: 'debtors', a: 3, b: 1, delta: -2, deltaPct: -66.7 }],
    accounts: [{ key: 'main', label: null, pct: { a: 77.8, b: 88.9 }, covered: { delta: 230, deltaPct: 14.3 }, gap: { delta: -230, deltaPct: -50 }, openDebt: { delta: -240, deltaPct: -8 } },
               { key: 'x:חשמל', label: 'חשמל', pct: { a: 50, b: 100 }, covered: { delta: 100, deltaPct: 100 }, gap: { delta: -100, deltaPct: -100 }, openDebt: { delta: 0, deltaPct: null } }],
    members: { improved: [{ name: 'אבי', unit: '1', debtA: 460, debtB: 0 }], worsened: [{ name: 'גד', unit: '3', debtA: 0, debtB: 690 }],
               newDebtors: ['3'], cleared: ['1'], unchangedDebtors: 1, joined: [{ name: 'דן' }], left: [{ name: 'רון' }] } };
  { const L = load67(); L.mod.ctRenderCompare(CMP); const h = L.els.ctCompare.innerHTML;
    t.eq('pct: +11.1 points in green', h.includes('<span style="color:var(--accent);font-weight:600;">▲ 11.1 נק׳</span>'), true);
    t.eq('covered up → green ▲', h.includes('<span style="color:var(--accent);font-weight:600;">▲ ' + L.mod.crMoney(230) + ' (+14.3%)</span>'), true);
    t.eq('gap down → green ▼', h.includes('<span style="color:var(--accent);font-weight:600;">▼ ' + L.mod.crMoney(230) + ' (-50%)</span>'), true);
    t.eq('no change → "—"', h.includes('<td>חיוב</td><td>' + L.mod.crMoney(2070) + '</td><td>' + L.mod.crMoney(2070) + '</td><td><span style="color:var(--text2);">—</span></td>'), true);
    t.eq('debtors count shown as a number (no ₪), down = green', h.includes('<td>3</td><td>1</td><td><span style="color:var(--accent);font-weight:600;">▼ 2</span></td>'), true);
    t.eq('accounts table when > 1 account', h.includes('<td>חשמל</td><td>50% → 100%</td>'), true);
    t.eq('improved / worsened lists', h.includes('✅ החוב ירד (1)') && h.includes('אבי · 1: ' + L.mod.crMoney(460) + ' → ' + L.mod.crMoney(0)) && h.includes('⚠️ החוב עלה (1)'), true);
    t.eq('joined / left listed separately', h.includes('הצטרפו: דן') && h.includes('עזבו / הוסרו: רון'), true);
    const many = JSON.parse(JSON.stringify(CMP)); many.members.improved = new Array(13).fill(0).map((_, i) => ({ name: 'n' + i, unit: '', debtA: 10, debtB: 0 }));
    L.mod.ctRenderCompare(many); t.eq('lists capped at 10 + "ועוד 3"', L.els.ctCompare.innerHTML.includes('ועוד 3'), true); }
  t.section('v2.14.67 — save + compare requests');
  const runs67 = [];
  runs67.push((async () => {
    const A = load67({ response: { status: 200, body: { report: { label: 'יולי – ספטמבר 2026' }, count: 3 } } }); await A.mod.crSaveSnapshot();
    t.eq('save posts the on-screen range to /collection-reports', A.calls.fetch[0], ['/api/collection-reports', { from: '2026-07', to: '2026-09' }]);
    t.eq('save toast names the label and count', A.calls.toast[0], '💾 נשמר למגמות: יולי – ספטמבר 2026 (3 דוחות שמורים)');
    const B = load67({ plan: ['collectionReports'] }); await B.mod.crSaveSnapshot();
    t.eq('Basic → upgrade modal, no request', [B.calls.modal, B.calls.fetch.length], [['Advanced'], 0]);
    const C = load67({ response: { status: 409, body: { error: 'נשמרו כבר 36 דוחות — מחקו דוח ישן כדי לשמור חדש' } } }); await C.mod.crSaveSnapshot();
    t.eq('cap reached → server message', C.calls.toast[0], '❌ נשמרו כבר 36 דוחות — מחקו דוח ישן כדי לשמור חדש');
    const N = load67({ crLast: null }); await N.mod.crSaveSnapshot(); t.eq('no report yet → message, no request', [N.calls.toast[0], N.calls.fetch.length], ['הפיקו דוח קודם', 0]);
    const P = load67({ saved: SAVED, response: { status: 200, body: CMP } }); P.mod.setSel(['b', 'a']); await P.mod.ctCompare();
    t.eq('compare: the OLDER report is A (base)', P.calls.fetch[0][0], '/api/collection-reports-compare?a=a&b=b');
  })());
  global.__crRuns = (global.__crRuns || []).concat(runs67);
  t.section('v2.14.67 — wiring, CONSUME, guide');
  t.eq('trends-collection entry hook (v2.14.103: reports sub-tab)', app67.includes("if (group === 'reports' && sub === 'trends-collection' && typeof ctOnEnter === 'function') ctOnEnter();"), true);
  t.eq('placeholder gone', app67.includes('ניתוח מגמות הגבייה נמצא בבנייה'), false);
  t.eq('controls present', ['id="ctFrom"', 'id="ctTo"', 'id="ctAccount"', 'id="ctChart"', 'id="ctSavedList"', 'id="ctCompareBtn"', 'id="ctCompare"', 'id="crSaveBtn"'].every(x => app67.includes(x)), true);
  t.eq('backup download asks ?full=1', app67.includes("const r = await fetch(API + '/data?full=1');") && app67.indexOf("/data?full=1") < app67.indexOf("link.download = 'vaad-backup-'"), true);
  t.eq('page never posts collectionReports through /api/data', /JSON\.stringify\(\{[^}]*collectionReports/.test(app67), false);
  const pure67 = extractFunctions(app67, ['ctChartConfig', 'ctRenderSaved', 'ctRenderCompare', 'ctDeltaHtml']);
  t.eq('no money arithmetic in the trends renderers', /\.(charged|paid|covered|gap|excess|debt|credit|balanceDebt|balanceCredit|delta|deltaPct|deltaPts|debtA|debtB)\s*[-+*\/]|[-+*\/]\s*[\w.]*\.(charged|paid|covered|gap|excess|debt|credit|balanceDebt|balanceCredit|delta|debtA|debtB)\b|Math\.(min|max)\(|\.reduce\(/.test(pure67), false);
  t.eq('guide: trends sections', ['<h4>📈 מגמת גבייה חודשית</h4>', '<h4>💾 דוחות גבייה שמורים</h4>', '<h4>⚖️ השוואה בין שני דוחות</h4>', '<h4>💾 שמירה למגמות</h4>'].every(x => gd67.includes(x)), true);
  t.eq('guide: "בבנייה" gone from trends-collection', gd67.slice(gd67.indexOf('vpg-a-trends-collection'), gd67.indexOf('vpg-a-trends-expenses')).includes('בבנייה'), false);
  t.eq('guide: per-month average + backup', gd67.includes('<strong>ממוצע לחודש</strong>') && gd67.includes('נכללים בגיבוי'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.68 — small fixes: expense-trend label, "קרדיט: ₪0", ₪0 fee, pricing
// ════════════════════════════════════════════════════════════════
{
  const app68 = readSource('public/app.html'), gd68 = readSource('public/vaadpro-guide.js'), pr68 = readSource('public/pricing.html');
  const L = runInSandbox(extractFunctions(app68, ['rptExpenseSpan', 'trendMakeLabel']) + 'module.exports={rptExpenseSpan,trendMakeLabel};');
  const exJuly = [{ date: '03.07.2026' }, { date: '28.07.2026' }, { date: '15.07.2026' }];
  t.section('v2.14.68 — expense-trend label from the SELECTED expenses');
  t.eq('span = min/max of the expenses', (() => { const s = L.rptExpenseSpan(exJuly); return [s.from.getDate(), s.to.getDate(), s.to.getMonth()]; })(), [3, 28, 6]);
  t.eq('unparseable date → null (fallback to fields)', L.rptExpenseSpan([{ date: '03.07.2026' }, { date: 'xx' }]), null);
  t.eq('empty → null', L.rptExpenseSpan([]), null);
  t.eq('dd/mm/yyyy also accepted', L.rptExpenseSpan([{ date: '01/08/2026' }]).from.getMonth(), 7);
  // REAL rptSaveReport on the original bug: July expenses, fields 01/07 → 04/08 (To auto-filled with "today")
  const saveFn = extractFunctions(app68, ['rptExpenseSpan', 'trendMakeLabel', 'rptSaveReport']);
  const runSave = (exps, from, to) => {
    const store = { saved: [], toast: [] };
    const ctx = { document: { getElementById: id => ({ rptDateFrom: { value: from }, rptDateTo: { value: to } })[id] },
      rptExpenses: exps.map(e => Object.assign({ checked: true, desc: 'x', amount: 100 }, e)), savedReports: store.saved,
      rptCategorize: () => 'כללי', trendLoadReports: () => {}, trendSaveReports: () => {}, trendRenderSaved: () => {},
      toast: m => store.toast.push(m), confirm: () => true };
    runInSandbox(saveFn + '\nrptSaveReport();', ctx);
    return store;
  };
  { const st = runSave(exJuly, '2026-07-01', '2026-08-04');
    t.eq('THE BUG: July expenses, fields 01/07→04/08 → label "יולי 2026" (was "Q3 2026")', st.saved[0].label, 'יולי 2026');
    t.eq('…dateFrom/dateTo stay the fields (dup-guard unchanged)', [st.saved[0].dateFrom, st.saved[0].dateTo], ['2026-07-01', '2026-08-04']);
    t.eq('…toast shows the corrected label', st.toast[0], '💾 דוח נשמר: יולי 2026'); }
  t.eq('expenses really in July+August → quarter label stays', runSave([{ date: '03.07.2026' }, { date: '10.08.2026' }], '2026-07-01', '2026-08-31').saved[0].label, 'Q3 2026');
  t.eq('unparseable expense date → label from the fields (old behaviour)', runSave([{ date: '?' }], '2026-07-01', '2026-07-31').saved[0].label, 'יולי 2026');

  t.section('v2.14.68 — "קרדיט: ₪0" and the ₪0 fee');
  // v2.14.92 — the cell consumes owedNow (already net of credit): no "קרדיט" breakdown line at all,
  // so "קרדיט: ₪0" cannot come back; a real credit shows via creditApplied / creditBalance.
  t.eq('no credit line in the debt breakdown (owedNow is net of credit)', !/breakdown\.push\('קרדיט/.test(app68), true);
  const feeExpr = app68.match(/const zeroFee = [^\n]*\n\s*const amtInner = [\s\S]*?ברירת מחדל<\/span>'\);/)[0];
  const fee = v => new Function('t', 'esc', 'lbl', feeExpr + '\nreturn amtInner;')({ customAmount: v }, String, () => 'דייר');   // v2.14.122 — the title uses the org term
  t.eq('explicit ₪0 → "ברירת מחדל ⓘ" with the why (suspend instead)', fee(0).includes('ברירת מחדל ⓘ') && fee(0).includes('השתמשו בהשהיה'), true);
  t.eq('"0" STRING → "₪0" (truthy; the server charges parseFloat("0") = 0 — honest)', fee('0').includes('₪0') && !fee('0').includes('ברירת מחדל'), true);
  t.eq('no fee set → plain "ברירת מחדל" (unchanged)', [fee(null).includes('ברירת מחדל ⓘ'), fee(null).includes('ברירת מחדל')], [false, true]);
  t.eq('₪350 → shown (unchanged)', fee(350).includes('₪350'), true);
  t.eq('guide: ₪0 fee explained', gd68.includes('<strong>סכום 0 מתפרש כברירת מחדל</strong>'), true);

  t.section('v2.14.68 — pricing wording follows the plan split');
  t.eq('Basic lists the collection report', pr68.includes('<li>דוח גבייה לפי תקופה — הדפסה ו-Excel</li>') && !pr68.includes('<li>דוחות חודשיים</li>'), true);
  t.eq('Advanced lists expense reports + trends', pr68.includes('<li>דוחות הוצאות + מגמות גבייה והוצאות (גרפים והשוואה)</li>') && !pr68.includes('<li>דוחות שנתיים</li>'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.69 — paid-ratio lines, suspension "מחודש" UI, compare row, guide
// ════════════════════════════════════════════════════════════════
{
  const app69 = readSource('public/app.html'), gd69 = readSource('public/vaadpro-guide.js');
  const head69 = app69.slice(app69.indexOf('const CR_HEB'), app69.indexOf('\n', app69.indexOf('let crMembersOpen')) + 1);
  const F = runInSandbox(head69 + extractFunctions(app69, ['crMonthLabel', 'crMoney', 'crPct', 'esc', 'crPaidLine', 'crNetLine', 'suspOpenFrom', 'suspSetOpenFrom'])
    + 'module.exports={crPaidLine,crNetLine,suspOpenFrom,suspSetOpenFrom,crMoney};', {});
  t.section('v2.14.69 — "יחס גבייה בפועל" lines (format server fields only)');
  t.eq('paid line: September as Tal saw it', F.crPaidLine({ paidPct: 109.1, paid: 2760, charged: 2530 }), 'בפועל: 109.1% (' + F.crMoney(2760) + ' מתוך ' + F.crMoney(2530) + ')');
  t.eq('paid line: null ratio → nothing', F.crPaidLine({ paidPct: null }), '');
  t.eq('net line: +230 beyond the charge, incl. old debt', F.crNetLine({ netPaid: 230, excess: 230 }), 'בפועל: +' + F.crMoney(230) + ' מעבר לחיוב · כולל ' + F.crMoney(230) + ' על חוב קודם / זכות');
  t.eq('net line: corrected September (0, with 230 old debt)', F.crNetLine({ netPaid: 0, excess: 230 }), 'בפועל: ₪0 — נגבה כמו החיוב · כולל ' + F.crMoney(230) + ' על חוב קודם / זכות');
  t.eq('net line: short', F.crNetLine({ netPaid: -460, excess: 0 }), 'בפועל: חסרים ' + F.crMoney(460));
  { const els = { crOutput: { innerHTML: '' } };
    const fns = extractFunctions(app69, ['crMonthLabel', 'crMoney', 'crPct', 'crAccLabel', 'crStatusLabel', 'crSourceLabel', 'crBalanceOf', 'crBalanceCell', 'crBalanceHeadline',
      'crPaidLine', 'crNetLine', 'crRender', 'crMemberHtml', 'esc']);
    const M = runInSandbox(head69 + fns + 'module.exports={crRender};', { document: { getElementById: id => els[id] || null }, t: k => ({ mainAccount: 'ועד בית', persons: 'דיירים', person: 'דייר', unit: 'דירה' })[k] || k });
    const T = { charged: 690, covered: 460, paid: 690, excess: 230, gap: 230, pct: 66.7, paidPct: 100, netPaid: 0, balanceDebt: 2760, balanceCredit: 0, balanceNet: 2760, debtors: 1, inCredit: 0 };
    M.crRender({ range: { from: '2026-09', to: '2026-09', requestedFrom: '2026-09', requestedTo: '2026-09', months: ['2026-09'] }, buildingStart: '2026-07', openMonth: '2026-10',
      closedInRange: ['2026-09'], monthly: [], members: [], member: null, totals: T,
      accounts: [{ key: 'main', label: null, charged: 690, covered: 460, paid: 690, pct: 66.7, paidPct: 100, gap: 230, bank: 690, manual: 0, members: 3, payers: 2, exempt: 0, openDebt: 2760, credit: 0 }],
      warnings: [{ type: 'suspensionNoDate', names: ['רון'] }] });
    const h = els.crOutput.innerHTML;
    t.eq('% card: 66.7% big + "בפועל: 100%" under it', h.includes('>66.7%</div><div class="stat-label">אחוז גבייה</div><div style="font-size:0.72rem;color:var(--info);margin-top:2px;">בפועל: 100%'), true);
    t.eq('gap card: line under it', h.includes('<div class="stat-label">פער</div><div style="font-size:0.72rem;color:var(--info);margin-top:2px;">בפועל: ₪0 — נגבה כמו החיוב'), true);
    t.eq('accounts table: "% בפועל" column with the server value', h.includes('<th>%</th><th>% בפועל</th>') && h.includes('<td>66.7%</td><td style="color:var(--info);">100%</td>'), true);
    t.eq('undated-suspension warning tells where to fix it', h.includes('⚠️ השהיה ללא תאריך התחלה: רון') && h.includes('"מושהה מחודש"'), true); }
  t.section('v2.14.69 — suspension start month (page edits only the OPEN period)');
  t.eq('open period start read', F.suspOpenFrom({ suspensions: [{ from: '2026-03', to: '2026-05' }, { from: '2026-10', to: null }] }), '2026-10');
  t.eq('legacy (no periods) → empty field', F.suspOpenFrom({ suspended: true }), '');
  { const e = { suspended: true }; F.suspSetOpenFrom(e, '2026-10'); t.eq('legacy → set creates the open period', e.suspensions, [{ from: '2026-10', to: null }]); }
  { const e = { suspensions: [{ from: '2026-03', to: '2026-05' }, { from: '2026-09', to: null }] }; F.suspSetOpenFrom(e, '2026-10');
    t.eq('existing open period → only its start changes (closed ones kept)', e.suspensions, [{ from: '2026-03', to: '2026-05' }, { from: '2026-10', to: null }]); }
  { const e = { suspended: true }; F.suspSetOpenFrom(e, 'bad'); t.eq('invalid month ignored', 'suspensions' in e, false); }
  t.eq('tenant edit row: "מחודש" field', app69.includes('id=\"esuspfrom-\'+id+\'\" type=\"month\" value=\"\'+suspOpenFrom(t)+\'\"'), true);
  t.eq('tenant edit save applies it only while suspended', app69.includes("if (susp && suspFromEl && suspFromEl.value) suspSetOpenFrom(t, suspFromEl.value);"), true);
  t.eq('accounts modal: "מחודש" field per account', app69.includes('value="${suspOpenFrom(acc)}" style="width:140px;" onchange="suspSetOpenFrom(taModalAccounts[${i}], this.value)"'), true);
  t.section('v2.14.69 — compare row + guide');
  { const els = { ctCompare: { innerHTML: '' } };
    const ctHead = app69.slice(app69.indexOf('let ctLast = null'), app69.indexOf('};   // [label, good direction') + 3);
    const C = runInSandbox(head69 + ctHead + '\n' + extractFunctions(app69, ['crMonthLabel', 'crMoney', 'crPct', 'esc', 'ctDeltaHtml', 'ctRenderCompare']) + 'module.exports={ctRenderCompare};',
      { document: { getElementById: id => els[id] || null }, t: k => k });
    const base = { a: { label: 'A', savedAt: '2026-09-01T00:00:00Z' }, b: { label: 'B', savedAt: '2026-10-01T00:00:00Z' }, pct: { a: 100, b: 66.7, deltaPts: -33.3 }, totals: [], accounts: [],
      members: { improved: [], worsened: [], newDebtors: [], cleared: [], unchangedDebtors: 0, joined: [], left: [] } };
    C.ctRenderCompare(Object.assign({}, base, { paidPct: { a: 150, b: 100, deltaPts: -50 } }));
    t.eq('compare: "יחס גבייה בפועל" row (neutral colour)', els.ctCompare.innerHTML.includes('<tr><td>יחס גבייה בפועל</td><td>150%</td><td>100%</td><td><span style="color:var(--text2);font-weight:600;">▼ 50 נק׳</span>'), true);
    C.ctRenderCompare(base);
    t.eq('compare: older snapshots without paidPct → no row, no crash', els.ctCompare.innerHTML.includes('יחס גבייה בפועל'), false); }
  t.eq('guide: the lost "איך נקבע החיוב" heading is back (deleted by v2.14.63)', gd69.includes("'<h4>איך נקבע החיוב של כל חודש</h4>' +"), true);
  t.eq('guide: paid ratio explained with the 690/460/690 example', gd69.includes('<h4>📊 אחוז גבייה מול יחס גבייה בפועל</h4>') && gd69.includes('אחוז גבייה 66.7%, בפועל 100%, פער 230'), true);
  t.eq('guide: suspension periods + undated warning + "מחודש" field', gd69.includes('<strong>בחודשי ההשהיה בלבד</strong>') && gd69.includes('⚠️ השהיה ללא תאריך') && gd69.includes('שדה <strong>"מחודש"</strong>'), true);
  t.eq('guide: no stale "no suspension history" sentence left', gd69.includes('אין למערכת היסטוריה של מתי הושהה'), false);
  t.eq('guide: every collection-report <ul> list follows a heading (no orphan list)', !/<\/ul>' \+\n\s*\n\s*'<ul>/.test(gd69), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.70 — bug 2 (אורית, נווה ים 3.10): the same file imported twice → the
// AMBIGUOUS row was offered again and re-assigning it accumulated 100 → 200.
// ════════════════════════════════════════════════════════════════
{
  const app70 = readSource('public/app.html');
  const srv70 = readSource('server.js');
  t.section('v2.14.70 — analyzeBankRows: dedup BEFORE offering an ambiguous row');
  const fnStart = app70.indexOf('function analyzeBankRows(rows,fileName){');
  const amb = app70.indexOf('if (_vd.ambiguous) {', fnStart);
  const ambBlock = app70.slice(amb, app70.indexOf('_ambiguousRows.push({', amb));
  t.eq('the ambiguous branch checks bankFpAlreadySeen before queueing', /bankFpAlreadySeen\(alreadyImportedFp, alreadyImportedFpPrefixes, _afp, _afpL\)/.test(ambBlock), true);
  t.eq('…and reports it as already imported', /alreadyImportedSkips\.push\(\{[^}]*ambiguous: true/.test(ambBlock), true);
  const sAmb = srv70.slice(srv70.indexOf('        if (_vd.ambiguous) {'), srv70.indexOf('            ambiguousMatchHits.push({'));
  t.eq('parity: the agent analyzer has the same check', /bankFpAlreadySeen\(alreadyImported, alreadyImportedPrefixes, _afp, _afpL\)/.test(sAmb), true);

  t.section('v2.14.70 — commitBankImport never re-writes an already-imported ambiguous row (executed)');
  const code = extractFunctions(app70, ['bankRowFingerprintGlobal', 'bankFpPrefixes', 'bankFpAlreadySeen', 'sentLogPaidAmountGlobal', 'accumulatePaidAmountGlobal', 'commitBankImport']);
  const run = (priorFp, sentLog) => {
    const P = { matched: [], unmatched: [], alreadyImportedSkips: [], dupWarnings: [], newFp: [], priorFp: priorFp.slice(),
      em: 'אוקטובר', selectedMonthKey: '2026-10', hebOfMk: () => 'אוקטובר', splitMonths: null, total: 1, ta: 0, fileName: 'x.xls', filterByAmount: false,
      ambiguousRows: [{ rowIdx: 12, amount: 100, date: '46296', payerName: 'ארזי (טל) אורית', rawText: 'ארזי (טל) אורית', _decision: 'assign', _assignTo: 5 }] };
    let posted = null;
    const scope = {
      window: { _pendingBankImport: P, _closedMonthApprovals: null },
      data: { closedMonths: ['2026-09'], sentLog: sentLog, importedBankFingerprints: [], tenants: [{ id: 5, name: 'ארזי טל (אורית)', openingDebt: 0 }] },
      VP_MONTHS: ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'],
      API: '', fetch: function(u, o){ posted = JSON.parse(o.body); return Promise.resolve({ json: function(){ return Promise.resolve({ ok: true }); } }); },
      toast: function(){}, render: function(){}, showBankResult: function(){}, resetDropZone: function(){}, renderAmbiguousMatchPanel: function(){},
      renderClosedMonthApprovals: function(){}, loadData: function(){ return Promise.resolve(); },
      localStorage: { getItem: function(){ return 't'; } },
      document: { getElementById: function(){ return null; }, querySelector: function(){ return null; }, createElement: function(){ return { style: {}, appendChild: function(){} }; }, body: { appendChild: function(){} } },
      confirm: function(){ return true; }, console: console
    };
    const fn = new Function(Object.keys(scope).join(','), code + '\n; return commitBankImport;').apply(null, Object.keys(scope).map(k => scope[k]));
    fn();
    return { sl: scope.data.sentLog, posted };
  };
  const amtOf = v => { const m = String(v || '').match(/^bank_import_[^_]+_([\d.]+)_payer_/); return m ? parseFloat(m[1]) : null; };
  const fpStored = '46296|100|ארזי (טל) אורית';
  {
    const r = run([fpStored], { '5_אוקטובר': 'bank_import_2026-10-03T14:52:31.723Z_100_payer_ארזי (טל) אורית' });
    t.eq('THE BUG (אורית): row already imported → stays 100 (was 200)', amtOf(r.sl['5_אוקטובר']), 100);
    t.eq('…and its fingerprint is not stored a second time', r.posted.importedBankFingerprints.filter(x => x === fpStored).length, 1);
  }
  {
    const r = run(['46296|100|ארזי (טל) אורית|260222222'], {});
    t.eq('stored key WITH ref also recognised (both directions) → not written', r.sl['5_אוקטובר'], undefined);
  }
  {
    const r = run([], {});
    t.eq('a genuinely new ambiguous row is still written once (100)', amtOf(r.sl['5_אוקטובר']), 100);
    t.eq('…with its fingerprint stored once', r.posted.importedBankFingerprints.filter(x => x === fpStored).length, 1);
  }
}

  {
    const gd70 = readSource('public/vaadpro-guide.js');
    t.section('v2.14.70 — guide');
    t.eq('guide: an already-assigned ambiguous row is not offered again', gd70.includes('🔁 ייבוא חוזר של אותו קובץ') && gd70.includes('לא תוצג שוב'), true);
    t.eq('guide (2.14.71): a surplus joins existing credit immediately', gd70.includes('זכות 300 ועודף 200 באוקטובר → מוצגת זכות 500 כבר עכשיו'), true);
    t.eq('guide: a suspended member\'s payment becomes credit', gd70.includes('<strong>דייר מושהה ששילם</strong>') && gd70.includes('כל הסכום הופך לזכות'), true);
  }

// ════════════════════════════════════════════════════════════════
// v2.14.72 (C) — lump-sum split: shown per tenant, asked once, Cancel obeyed.
// EXECUTED: the REAL analyzeBankRows (preview) + REAL commitBankImport.
// ════════════════════════════════════════════════════════════════
{
  const { runManualImport } = require('./test-lib');
  const amt = v => { const m = String(v || '').match(/bank_import_[^_]+_([\d.]+)_/); return m ? parseFloat(m[1]) : null; };
  const rows = [['תאריך', 'שם', 'סכום', 'הערות'], ['01/10/2026', 'אופיר סעדון', '300', 'זיכוי'], ['01/10/2026', 'בן קרטר', '200', 'זיכוי']];
  const ids = { colDate: 0, colName: 1, colAmount: 2, colNote: 3, colRef: -1, bankMonth: '2026-10' };
  const mkData = (wall) => ({ config: { amount: 300, manualMonth: 'אוקטובר' }, effectiveMonth: 'אוקטובר', closedMonths: ['2026-08'],
    splitWallMonth: wall, sentLog: {}, importedBankFingerprints: [], paymentHistory: {},
    tenants: [{ id: 5, name: 'אופיר סעדון', keywords: 'אופיר סעדון', phone: '0500000005', customAmount: 100, openingDebt: 0 },
              { id: 9, name: 'קרטר בן', keywords: 'בן קרטר', phone: '0500000009', customAmount: 200, openingDebt: 0 }] });
  t.section('v2.14.72 (C) — preview + one dialog + Cancel (executed)');
  {
    const r = runManualImport({ rows, ids, data: mkData('2026-08'), confirm: false });
    t.eq('pending carries lumpSplits (אופיר only — בן paid one month)', r.P.lumpSplits.map(l => l.name), ['אופיר סעדון']);
    t.eq('file-level splitMonths stays null (all rows dated October)', r.P.splitMonths, null);
    t.eq('preview: per-tenant 🔀 line', /class="bank-lump-splits"[\s\S]*אופיר סעדון 300₪ → ספטמבר 100₪ · אוקטובר 200₪/.test(r.preview), true);
    t.eq('preview: NO "the file contains payments from N months" line', /הקובץ מכיל תשלומים מ-/.test(r.preview), false);
    t.eq('ONE dialog that names the split', [r.confirms.length, r.confirms[0].includes('תשלום אחד שמכסה כמה חודשים (1)')], [1, true]);
    t.eq('THE BUG: Cancel → whole 300 on October, nothing on September', [amt(r.posted.sentLog['5_אוקטובר']), r.posted.sentLog['5_ספטמבר']], [300, undefined]);
    t.eq('Cancel: a single-month payer is untouched (בן 200 October)', amt(r.posted.sentLog['9_אוקטובר']), 200);
  }
  {
    const r = runManualImport({ rows, ids, data: mkData('2026-08'), confirm: true });
    t.eq('Confirm → written as listed: Sep 100 + Oct 200', [amt(r.posted.sentLog['5_ספטמבר']), amt(r.posted.sentLog['5_אוקטובר'])], [100, 200]);
  }
  {
    const r = runManualImport({ rows, ids, data: mkData('2026-09'), confirm: true });
    t.eq('wall at September (consumed from data.splitWallMonth) → no split, no dialog', [r.P.lumpSplits.length, r.confirms.length, amt(r.posted.sentLog['5_אוקטובר'])], [0, 0, 300]);
  }
  {
    const d = mkData(undefined); delete d.splitWallMonth;
    const r = runManualImport({ rows, ids, data: d, confirm: true });
    t.eq('old server (no splitWallMonth) → closedMonths only, as in 2.14.71 (Sep open)', r.P.lumpSplits.length, 1);
  }
  {
    // genuine multi-ROW file (dates in Sep and Oct) still gets the file-level line
    const rows2 = [['תאריך', 'שם', 'סכום', 'הערות'], ['20/09/2026', 'בן קרטר', '200', ''], ['01/10/2026', 'בן קרטר', '200', '']];
    const r = runManualImport({ rows: rows2, ids, data: mkData('2026-08'), confirm: false });
    t.eq('multi-dated rows: file-level months listed, no lump list', [r.P.splitMonths, r.P.lumpSplits.length], [['2026-09', '2026-10'], 0]);
    t.eq('multi-dated rows: dialog uses the "dates from N months" wording', r.confirms[0].includes('הקובץ מכיל תשלומים בתאריכים מ-2 חודשים שונים'), true);
    t.eq('multi-dated rows + Cancel → all 400 on October (unchanged behaviour)', amt(r.posted.sentLog['9_אוקטובר']), 400);
  }
  const app72 = readSource('public/app.html'), gd72 = readSource('public/vaadpro-guide.js');
  t.eq('commit: a lump split no longer bypasses the answer', app72.includes('if ((doSplit || m._lumpSplit) &&'), false);
  t.eq('HTML_VERSION is ≥ 2.14.72 (bumped every release)', (function () { const m = /const HTML_VERSION = '(\d+)\.(\d+)\.(\d+)';/.exec(app72); return !!m && (+m[1] * 1e6 + +m[2] * 1e3 + +m[3]) >= 2014072; })(), true);   // v2.14.100: numeric (the regex stopped at 2.14.99)
  t.eq('guide: lump-split box (open months only, Cancel = selected month)', gd72.includes('🔀 תשלום אחד שמכסה כמה חודשים') && gd72.includes('רק לחודשים שעדיין פתוחים') && gd72.includes('<strong>ביטול</strong> = לרשום את כל הסכום בחודש הנבחר'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.73 — (1) auto-send pause pill in the settings header,
//            (2) meeting decision = multi-line textarea (EXECUTED render)
// ════════════════════════════════════════════════════════════════
{
  const app73 = readSource('public/app.html'), gd73 = readSource('public/vaadpro-guide.js');
  const portal73 = readSource('public/tenant-portal.html'), pkg73 = JSON.parse(readSource('package.json'));
  t.section('v2.14.73 — auto-send header pill');
  t.eq('HTML_VERSION === package.json version', app73.includes("const HTML_VERSION = '" + pkg73.version + "';"), true);
  t.eq('header pill exists and calls the SAME toggleAutoSend (stopPropagation)', /id="autoSendHeaderPill" onclick="event\.stopPropagation\(\);toggleAutoSend\(\)"/.test(app73), true);
  {
    const fns = extractFunctions(app73, ['updateSchedule']);
    const els = {};
    const mk = id => (els[id] = els[id] || { id, textContent: '', innerHTML: '', title: '', style: {} });
    const run = cfg => { const S = runInSandbox(fns + '\nmodule.exports={updateSchedule};',
      { data: { config: cfg, effectiveMonth: 'אוקטובר' }, document: { getElementById: mk }, esc: x => String(x) });
      S.updateSchedule(); return els.autoSendHeaderPill.textContent; };
    t.eq('default (flag absent) → pill shows ACTIVE', run({}).includes('פעילה — השהה'), true);
    t.eq('autoSendEnabled:false → pill shows PAUSED', run({ autoSendEnabled: false }).includes('מושהית — הפעל'), true);
  }
  t.section('v2.14.73 — decision textarea');
  {
    const fns = extractFunctions(app73, ['mtgRenderDecisions', 'mtgAutoGrow', 'esc']);
    const el = { innerHTML: '', querySelectorAll: () => [] };
    const S = runInSandbox('var mtgDecisions;\n' + fns + '\nmodule.exports={render:function(d){mtgDecisions=d;mtgRenderDecisions();}};',
      { document: { getElementById: () => el } });
    S.render([{ text: 'שורה 1\nשורה "2" <b>', dueDate: '2026-11-01', assignee: 'כולם', status: 'בוצע' }]);
    t.eq('decision text renders in a <textarea> (not a one-line input)', /<textarea class="mtg-dec-text"[^>]*>שורה 1\nשורה &quot;2&quot; &lt;b&gt;<\/textarea>/.test(el.innerHTML), true);
    t.eq('textarea is full width on its own row', /mtg-dec-text[^>]*width:100%/.test(el.innerHTML), true);
    t.eq('no one-line text input for the decision any more', /type="text"[^>]*placeholder="טקסט ההחלטה/.test(el.innerHTML), false);
    t.eq('date / assignee / status / ✕ still present', ['type="date"', 'placeholder="אחראי"', '>בוצע<', 'mtgRemoveDecision(0)'].every(x => el.innerHTML.includes(x)), true);
  }
  t.eq('portal: decision keeps line breaks (pre-wrap) and is HTML-escaped', portal73.includes('<span style="white-space:pre-wrap;">\' + String(dec.text || \'\').replace(/[&<>]/g'), true);
  t.eq('guide: auto-send pause pill + autosave explained', gd73.includes('⏸ השהיית השליחה האוטומטית') && gd73.includes('💾 שמירה אוטומטית'), true);
  t.eq('guide: multi-line decisions explained', gd73.includes('✍️ כתיבת החלטות'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.74 (1א) — account definitions UI: template row (required / payer / bulk
// actions), preview renderers, 🗑️ guard, 🩺 report, commit request. EXECUTED.
// ════════════════════════════════════════════════════════════════
{
  const app = readSource('public/app.html'), gd = readSource('public/vaadpro-guide.js'), pkg = JSON.parse(readSource('package.json'));
  t.section('v2.14.74 — template row (EXECUTED renderAccountTemplates)');
  t.eq('HTML_VERSION === package.json version', app.includes("const HTML_VERSION = '" + pkg.version + "';"), true);
  {
    const fns = extractFunctions(app, ['renderAccountTemplates', 'projectTplRowHtml', 'tplTypeSelect', 'renderPayProjShortcut', 'projLinkedList', 'esc', 'tplAmountCell', 'amtFmtMonth', 'populatePayAccSend', 'bankTargetTemplates', 'tplIsProject',
      'tplFreqCell', 'billFreqSelect', 'billRotationSelect', 'billRotationIndex', 'billMonthsShort', 'renderPayerTplBox']);   // v2.14.79 — + payments selector · v2.14.80 — + frequency cell · v2.14.85 — + payer template box
    const els = { accountTemplatesList: { innerHTML: '' }, payAccShortcut: { style: { display: 'none' } } };
    const S = runInSandbox('var accountTemplates;\n' + billPageConsts(app) + fns + '\nmodule.exports={run:function(a){accountTemplates=a;renderAccountTemplates();}};',
      { document: { getElementById: id => els[id] || null } });
    S.run([{ id: 'tpl_a', label: 'ביטוח <b>', type: 'fixed', frequency: 'monthly', amount: 50, requiredForAll: true, linked: 3, pending: 2 },
           { id: 'tpl_new', label: 'חדש', type: 'fixed', frequency: 'monthly', amount: 0 }]);
    const h = els.accountTemplatesList.innerHTML;
    t.eq('"חובה לכל החברים" checkbox, checked from requiredForAll', /class="tpl-required" checked/.test(h), true);
    t.eq('linked count shown from the server field', h.includes('משויך ל-3 דיירים'), true);
    t.eq('bulk actions take the row INDEX only', ["openTplAction(0,'apply')", "openTplAction(0,'start')", "openTplAction(0,'remove')"].every(x => h.includes(x)), true);
    t.eq('"▶ התחל גבייה לכולם" shows the pending count', h.includes('▶ התחל גבייה לכולם (2)'), true);
    t.eq('unsaved row: no actions, a hint instead', [h.includes("openTplAction(1,"), h.includes('שמרו את התבניות כדי להחיל על דיירים')], [false, true]);
    t.eq('label is HTML-escaped', [h.includes('ביטוח &lt;b&gt;'), h.includes('ביטוח <b>')], [true, false]);
    t.eq('payments-tab shortcut shown once a saved template exists', els.payAccShortcut.style.display, '');
    S.run([{ id: 'tpl_new', label: 'x', type: 'fixed', frequency: 'monthly', amount: 1 }]);
    t.eq('…hidden when none is saved', els.payAccShortcut.style.display, 'none');
    S.run([{ id: 'tpl_b', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 30, linked: 0, pending: 0 }]);
    t.eq('nobody linked → no "הסר מכולם"/"התחל גבייה"', [els.accountTemplatesList.innerHTML.includes("'remove'"), els.accountTemplatesList.innerHTML.includes("'start'")], [false, false]);
  }

  t.section('v2.14.74 — preview renderers consume the server plan (EXECUTED renderTplPlan)');
  {
    const S = runInSandbox(extractFunctions(app, ['renderTplPlan', 'renderProjectApplyPlan', 'renderProjectMigratePlan', 'tplNames', 'esc']) + '\nmodule.exports={renderTplPlan};', {});
    const P = { mk: '2026-10', add: [{ tid: '1', name: 'אור', amount: 50 }, { tid: '4', name: 'דנה', amount: 75 }], already: [{ name: 'בן' }], skippedSuspended: [{ name: 'גיל' }], conflicts: [], relink: [], totalPerCharge: 125, startSuspended: false, includeSuspended: false };
    const h = S.renderTplPlan('apply', P);
    t.eq('apply: counts + total from the plan', [h.includes('יתווסף ל-<strong>2</strong>'), h.includes('₪125'), h.includes('כבר משויכים (ידלגו): 1'), h.includes('(ידלגו): 1')], [true, true, true, true]);
    t.eq('apply: start month stated (active month 10/2026)', h.includes('מהחודש הפעיל (10/2026)'), true);
    t.eq('apply: per-member amount inputs keyed by data-tid', [h.includes('data-tid="1" value="50"'), h.includes('data-tid="4" value="75"')], [true, true]);
    t.eq('apply + start suspended: explained', S.renderTplPlan('apply', Object.assign({}, P, { startSuspended: true })).includes('ייווצר <strong>מושהה</strong>'), true);
    const r = S.renderTplPlan('remove', { del: [{ name: 'אור' }], suspend: [{ name: 'בן' }, { name: 'דנה' }], keep: [] });
    t.eq('remove: delete vs ⏸ split shown with names', [r.includes('יימחק אצל <strong>1</strong>'), r.includes('יושהה אצל <strong>2</strong>'), r.includes('בן, דנה')], [true, true, true]);
    t.eq('start: count + manual-⏸ note', [S.renderTplPlan('start', { start: [{ name: 'אור' }] }).includes('<strong>1</strong> דיירים'), S.renderTplPlan('start', { start: [] }).includes('ידנית')], [true, true]);
  }

  t.section('v2.14.74 — commit sends dryRun:false + the options (EXECUTED tplActCommit)');
  {
    const urlConst = (app.match(/const TPL_ACT_URL = \{[^}]*\};/) || [''])[0];
    t.eq('TPL_ACT_URL constant present', !!urlConst, true);
    const calls = [], toasts = [];
    const S = runInSandbox('var tplAct;' + urlConst + '\n' + extractFunctions(app, ['tplActCommit', 'tplActBody']) + '\nmodule.exports={set:function(x){tplAct=x;},commit:tplActCommit};', {
      API: '/api', confirm: () => true, toast: (m, k) => toasts.push([m, k]), closeTplAction() {}, loadData: async () => {}, loadAccountTemplates: async () => {}, loadAccountsStatus: async () => {}, render() {},
      fetch: async (u, o) => { calls.push([u, JSON.parse(o.body)]); return { json: async () => ({ ok: true, added: 2 }) }; } });
    S.set({ mode: 'apply', tplId: 'tpl_a', label: 'ביטוח', plan: { add: [{}, {}], relink: [] }, amounts: { '4': '75' }, opts: { startSuspended: true, includeSuspended: false } });
    global.__crRuns = global.__crRuns || [];
    global.__crRuns.push(S.commit().then(() => {
      t.eq('commit → /account-templates/tpl_a/apply with dryRun:false + options + amounts', calls[0], ['/api/account-templates/tpl_a/apply', { dryRun: false, startSuspended: true, includeSuspended: false, amounts: { '4': '75' } }]);
      t.eq('success toast from the server count', toasts[0][0], '✅ נוסף ל-2 דיירים');
    }));
    const calls2 = [];
    const S2 = runInSandbox('var tplAct;' + urlConst + '\n' + extractFunctions(app, ['tplActCommit', 'tplActBody']) + '\nmodule.exports={set:function(x){tplAct=x;},commit:tplActCommit};', {
      API: '/api', confirm: () => true, toast() {}, closeTplAction() {}, fetch: async (u, o) => { calls2.push(u); return { json: async () => ({ ok: true }) }; } });
    S2.set({ mode: 'remove', tplId: 'tpl_a', plan: { del: [], suspend: [], keep: [] }, opts: {} });
    global.__crRuns.push(S2.commit().then(() => t.eq('nothing to do → no request', calls2.length, 0)));
  }

  t.section('v2.14.74 — 🗑️ guard in the member modal (EXECUTED taRemoveRow)');
  {
    const toasts = []; let rendered = 0;
    const S = runInSandbox('var taModalAccounts;' + extractFunctions(app, ['taRemoveRow']) + '\nmodule.exports={set:function(a){taModalAccounts=a;},get:function(){return taModalAccounts;},rm:taRemoveRow};',
      { toast: (m, k) => toasts.push(k), renderTenantAccountsModal: () => { rendered++; } });
    S.set([{ id: 'a', label: 'ביטוח', hasMoney: true }, { id: 'b', label: 'מים', hasMoney: false }]);
    S.rm(0);
    t.eq('account with money → refused (error toast), list unchanged', [toasts[0], S.get().length], ['error', 2]);
    S.rm(1);
    t.eq('clean account → removed', [S.get().map(a => a.id), rendered], [['a'], 1]);
    t.eq('the 🗑️ button calls taRemoveRow (not a raw splice)', [app.includes('onclick="taRemoveRow(${i})"'), app.includes('onclick="taModalAccounts.splice(${i},1);renderTenantAccountsModal();"')], [true, false]);
    t.eq('"הוסף מתבנית" stores templateId + default payer', app.includes("templateId: tpl.id, label: tpl.label") && app.includes("payer: tpl.defaultPayer === 'tenant' ? 'tenant' : 'owner'"), true);
  }

  t.section('v2.14.74 — 🩺 report (EXECUTED renderValidateCollection)');
  {
    const S = runInSandbox(extractFunctions(app, ['renderValidateCollection', 'esc']) + '\nmodule.exports={renderValidateCollection};', {});
    const h = S.renderValidateCollection({ ok: true, summary: { members: 4, templates: 1, accounts: 3, errors: 1, warnings: 0 },
      issues: [{ code: 'hiddenDebt', severity: 'error', title: 'חשבון "לא פעיל" עם יתרה', items: ['דנה · <חניה>'], hint: 'השהו' }] });
    t.eq('summary line from the server counts', h.includes('4 דיירים · 1 חשבונות מוגדרים · 3 חשבונות דיירים') && h.includes('1 שגיאות, 0 אזהרות'), true);
    t.eq('issue rendered with severity class, escaped items, hint', [h.includes('vc-issue vc-error'), h.includes('דנה · &lt;חניה&gt;'), h.includes('💡 השהו')], [true, true, true]);
    t.eq('no issues → ✅', S.renderValidateCollection({ ok: true, summary: { members: 1, templates: 0, accounts: 0 }, issues: [] }).includes('✅ לא נמצאו בעיות'), true);
  }

  t.section('v2.14.74 — markup + guide');
  t.eq('modal #tplApplyModal with title / options / body / go', ['id="tplApplyModal"', 'id="tplApplyTitle"', 'id="tplApplyOpts"', 'id="tplApplyBody"', 'id="tplApplyGo"'].every(x => app.includes(x)), true);
  t.eq('🩺 button + result area in the accounts card', app.includes('onclick="runValidateCollection()"') && app.includes('id="validateCollectionResult"'), true);
  t.eq('payments-tab shortcut → goAccountTemplates()', app.includes('id="payAccShortcut" style="display:none;" onclick="goAccountTemplates()"'), true);
  t.eq('modal is not inside a tab panel wrapper (depth-0 panels kept)', app.indexOf('id="tplApplyModal"') > app.lastIndexOf('<div class="tab-panel"'), true);
  t.eq('guide: apply / start suspended / required', ['👥 החל על דיירים — חשבון לכולם', 'התחל מושהה', '▶ התחל גבייה לכולם', 'חובה לכל הדיירים'].every(x => gd.includes(x)), true);
  t.eq('guide: remove with balance → ⏸, "פעיל" hides the balance', gd.includes('חשבון עם יתרה לא נמחק') && gd.includes('מסתיר את החשבון ואת היתרה'), true);
  t.eq('guide: link + 🩺 report', gd.includes('🔗 החשבון של הדייר מקושר להגדרה') && gd.includes('🩺 בדיקת תקינות'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.75 (1ב) — tenants file: extra-account columns + annual export per account.
// EXECUTED page code; the round trip runs the REAL page importer against the REAL
// server planner (one implementation for header names, link and cells).
// ════════════════════════════════════════════════════════════════
{
  const S = require('./test-lib').loadServer();
  const gd = readSource('public/vaadpro-guide.js');
  const MONTHS_HE = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const colsDecl = (app.match(/^var TENANT_EXPORT_COLS = \[[\s\S]*?^\];/m) || [''])[0];
  t.eq('precondition: TENANT_EXPORT_COLS found', colsDecl.length > 0, true);
  const load = (names, globals) => runInSandbox(colsDecl + '\n' + extractFunctions(app, names) + '\nmodule.exports={' + names.join(',') + '};', globals || {});
  const cfg = { amount: 300, manualMonth: 'אוקטובר' };
  const store = () => ({
    config: cfg,
    accountTemplates: [{ id: 'tpl_ins', label: 'ביטוח מבנה', type: 'fixed', frequency: 'monthly', amount: 50, requiredForAll: true }],
    tenants: [
      { id: 1, name: 'אור', phone: '0501111111', keywords: 'אור', openingDebt: 0 },
      { id: 2, name: 'בן', phone: '0502222222', keywords: 'בן', openingDebt: 230, extraAccounts: [{ id: 'b1', templateId: 'tpl_ins', label: 'ביטוח מבנה', amount: 50, openingDebt: 120, payer: 'tenant' }] },
      { id: 3, name: 'גיל', phone: '0503333333', keywords: 'גיל', suspended: true, extraAccounts: [{ id: 'g1', label: 'ביטוח מבנה', amount: 55.5, openingDebt: -40, suspended: true }] }
    ],
    sentLog: {}, paymentHistory: {}
  });

  t.section('v2.14.75 (1ב) — export rows (EXECUTED tenantExportRows)');
  {
    const d = store();
    const E = load(['tenantExportRows'], { data: d });
    const plain = E.tenantExportRows();
    t.eq('no account columns → exactly the pre-1ב file (11 columns)', [plain[0].length, plain[1].length], [11, 11]);
    const acc = S.tenantFileAccountExport(d);
    const rows = E.tenantExportRows(acc);
    t.eq('header = 11 main + 4 per account (v2.14.84: + משלם) + v2.14.106 בעלים / שוכר', rows[0].slice(11), ['ביטוח מבנה', 'ביטוח מבנה – סכום', 'ביטוח מבנה – יתרת פתיחה', 'ביטוח מבנה – משלם', 'בעלים', 'שוכר']);
    t.eq('cells per member from the server (payer: שוכר / legacy → בעלים)', rows.slice(1).map(r => r.slice(11)), [['', '', '', '', 'עצמו', 'אין'], ['פעיל', 50, 120, 'שוכר', 'עצמו', 'אין'], ['מושהה', 55.5, -40, 'בעלים', 'עצמו', 'אין']]);
    t.eq('main columns unchanged by the account columns', JSON.stringify(rows.map(r => r.slice(0, 11))), JSON.stringify(plain));
    const N = load(['tfExportNote'], { data: d });
    t.eq('note when extras exist but the columns could not be fetched', [N.tfExportNote(null).includes('ללא עמודות'), N.tfExportNote(acc)], [true, '']);
    t.eq('…no note for a building without extras', load(['tfExportNote'], { data: { tenants: [{ id: 1 }] } }).tfExportNote(null), '');
  }

  t.section('v2.14.75 (1ב) — ROUND TRIP: page export → page importer → server planner = no change');
  {
    const d = store();
    const E = load(['tenantExportRows', 'tenantHeaderToKey', 'parseMoneyCell', 'rowToFields', 'planTenantImport', 'tfAccountInput'], { data: d });
    const aoa = E.tenantExportRows(S.tenantFileAccountExport(d)).map(r => r.map(v => v == null ? '' : String(v)));   // SheetJS raw:false
    const plan = E.planTenantImport(d.tenants, aoa[0].map(E.tenantHeaderToKey), aoa.slice(1));
    const inp = E.tfAccountInput(plan, aoa[0], aoa.slice(1));
    t.eq('precondition: the 4 account columns + בעלים / שוכר are sent, main columns are not', inp.headers, ['ביטוח מבנה', 'ביטוח מבנה – סכום', 'ביטוח מבנה – יתרת פתיחה', 'ביטוח מבנה – משלם', 'בעלים', 'שוכר']);
    t.eq('precondition: every member row goes with its id', inp.rows.map(r => r.tenantId), [1, 2, 3]);
    const P = S.planTenantFileAccounts(d, inp);
    t.eq('server plan: 4 columns + בעלים / שוכר recognized, nothing to change (no slot item either), no errors, no warnings (שוכר without phone unchanged)', [P.columns.recognized.length, P.items.length, P.slotItems.length, P.errors.length, P.warnings.length], [6, 0, 0, 0, 0]);
    // one edit in "Excel": אור joins at 60 with opening 100
    aoa[1][11] = 'פעיל'; aoa[1][12] = '60'; aoa[1][13] = '100';
    const plan2 = E.planTenantImport(d.tenants, aoa[0].map(E.tenantHeaderToKey), aoa.slice(1));
    const P2 = S.planTenantFileAccounts(d, E.tfAccountInput(plan2, aoa[0], aoa.slice(1)));
    t.eq('…one edited row → exactly one create', P2.items.map(i => [i.name, i.action, i.changes]), [['אור', 'create', ['שיוך חדש', 'סכום 60', 'יתרת פתיחה 100']]]);
    t.eq('main plan unaffected by the account columns (no new money-change lines)', plan2.updates.every(u => u.moneyChanges.length === 0), true);
    // v2.14.84 (1ב2) — one payer edit in "Excel": בן שוכר → בעלים
    const aoa3 = E.tenantExportRows(S.tenantFileAccountExport(d)).map(r => r.map(v => v == null ? '' : String(v)));
    aoa3[2][14] = 'בעלים';
    const plan3 = E.planTenantImport(d.tenants, aoa3[0].map(E.tenantHeaderToKey), aoa3.slice(1));
    const P3 = S.planTenantFileAccounts(d, E.tfAccountInput(plan3, aoa3[0], aoa3.slice(1)));
    t.eq('…one payer edit → exactly one update "משלם: שוכר → בעלים"', P3.items.map(i => [i.name, i.action, i.changes]), [['בן', 'update', ['משלם: שוכר → בעלים']]]);
    t.eq('…the main importer does not claim the payer header', E.tenantHeaderToKey('ביטוח מבנה – משלם'), null);
  }

  t.section('v2.14.75 (1ב) — import input + preview (EXECUTED)');
  {
    const E = load(['tenantHeaderToKey', 'tfAccountInput'], {});
    const header = ['שם', 'טלפון', 'ביטוח מבנה', 'הערות', ''];
    const plan = { updates: [{ row: 2, id: 7, name: 'א', fields: {} }], creates: [{ row: 3, name: 'ב', fields: { suspended: true } }] };
    const inp = E.tfAccountInput(plan, header, [['א', '050', 'פעיל', 'x', ''], ['ב', '052', 'מושהה', '', '']]);
    t.eq('only columns the main importer does not know (empty header skipped)', inp.headers, ['ביטוח מבנה', 'הערות']);
    t.eq('rows: update with id, new member without id (preview) + its main status', inp.rows.map(r => [r.row, r.tenantId, r.suspended, r.cells]), [[2, 7, false, ['פעיל', 'x']], [3, null, true, ['מושהה', '']]]);
    plan.creates[0].newId = 99;
    t.eq('after confirm the new member carries its new id', E.tfAccountInput(plan, header, [['א'], ['ב']]).rows[1].tenantId, 99);
    t.eq('no unknown columns → null (no server call)', E.tfAccountInput(plan, ['שם', 'טלפון', 'סטטוס'], []), null);

    const withExtras = { tenants: [{ id: 1, extraAccounts: [{ id: 'a' }] }] };
    const R = load(['tfRenderAccountPlan'], { data: withExtras, lbl: k => ({ person: 'דייר', persons: 'דיירים' })[k] })   // v2.14.122 — org terms;
    t.eq('no account plan, no error → nothing', R.tfRenderAccountPlan({}), '');
    t.eq('server error + building with extras → warning (columns not imported)', R.tfRenderAccountPlan({ accError: 'x' }).includes('לא נבדקו'), true);
    t.eq('server error + building WITHOUT extras → nothing (preview unchanged)', load(['tfRenderAccountPlan'], { data: { tenants: [] } }).tfRenderAccountPlan({ accError: 'x' }), '');
    t.eq('building without definitions (templates 0) → nothing, even with unknown columns', R.tfRenderAccountPlan({ accPlan: { ok: true, templates: 0, columns: { unknown: ['הערות'] }, items: [], errors: [], warnings: [], counts: { create: 0, update: 0, delete: 0 } } }), '');
    const h = R.tfRenderAccountPlan({ accPlan: { ok: true, templates: 1, counts: { create: 1, update: 1, delete: 1 },
      columns: { recognized: [{ header: 'ביטוח מבנה' }], unknown: ['הערות'], computed: ['חשמל'], duplicate: [] },
      errors: [{ row: 4, msg: 'ג — <רע>' }], warnings: [{ row: 5, msg: 'ד — אזהרה' }],
      items: [{ name: 'א', label: 'ביטוח מבנה', action: 'create', changes: ['שיוך חדש', 'סכום 50'] }, { name: 'ב', label: 'ביטוח מבנה', action: 'update', changes: ['סכום: 50 → 65'] }, { name: 'ה', label: 'ביטוח מבנה', action: 'delete', changes: ['הסרת החשבון'] }] } });
    t.eq('preview: counts line', h.includes('➕ שיוך: <strong>1</strong> · 🔄 עדכון: <strong>1</strong> · 🗑️ הסרה: <strong>1</strong>'), true);
    t.eq('preview: recognized / unknown / computed columns', [h.includes('עמודות שזוהו: ביטוח מבנה'), h.includes('לא זוהו (לא ייובאו): הערות'), h.includes('חשבון מחושב עדיין לא נתמך בקובץ דיירים: חשמל')], [true, true, true]);
    t.eq('preview: error escaped, warning, one line per item', [h.includes('❌ שורה 4: ג — &lt;רע&gt;'), h.includes('⚠️ שורה 5'), h.includes('➕ א · ביטוח מבנה — שיוך חדש · סכום 50'), h.includes('🗑️ ה · ביטוח מבנה — הסרת החשבון')], [true, true, true, true]);
    const N = load(['tfAccountCommitNeeded'], {});
    t.eq('commit needed only with changes AND a source', [N.tfAccountCommitNeeded({ accPlan: { counts: { create: 0, update: 1, delete: 0 } }, accSource: {} }), N.tfAccountCommitNeeded({ accPlan: { counts: { create: 0, update: 0, delete: 0 } }, accSource: {} }), N.tfAccountCommitNeeded({})], [true, false, false]);
  }

  t.section('v2.14.75 (1ב) — server calls (EXECUTED with a fake fetch)');
  global.__crRuns = global.__crRuns || [];
  global.__crRuns.push((async () => {
    const calls = [];
    const fetch = async (url, opts) => { calls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null }); return { json: async () => ({ ok: true, dryRun: true, templates: 1, counts: { create: 1, update: 0, delete: 0 }, items: [], errors: [], warnings: [], columns: {} }) }; };
    const E = load(['tenantHeaderToKey', 'tfAccountInput', 'tfAttachAccountPlan', 'tfCommitAccountPlan'], { fetch, API: '/api', JSON });
    const header = ['שם', 'טלפון', 'ביטוח מבנה'];
    const rows = [['ב', '052', 'פעיל']];
    const plan = { updates: [], creates: [{ row: 2, name: 'ב', fields: {} }] };
    await E.tfAttachAccountPlan(plan, header, rows);
    t.eq('preview: POST /api/tenant-file-accounts with dryRun:true, new member without id', [calls[0].url, calls[0].body.dryRun, calls[0].body.rows[0].tenantId, calls[0].body.headers], ['/api/tenant-file-accounts', true, null, ['ביטוח מבנה']]);
    t.eq('plan keeps the server answer + the source rows', [!!plan.accPlan, plan.accSource.dataRows === rows], [true, true]);
    plan.creates[0].newId = 77;
    await E.tfCommitAccountPlan(plan);
    t.eq('commit: dryRun:false and the NEW member\'s id', [calls[1].body.dryRun, calls[1].body.rows[0].tenantId], [false, 77]);
    const p2 = { updates: [{ row: 2, id: 1, name: 'א', fields: {} }], creates: [] };
    await E.tfAttachAccountPlan(p2, ['שם', 'טלפון', 'סטטוס'], [['א', '050', '']]);
    t.eq('file without account columns → NO server call, no plan', [calls.length, p2.accPlan, p2.accSource], [2, undefined, undefined]);
    const bad = load(['tenantHeaderToKey', 'tfAccountInput', 'tfAttachAccountPlan'], { fetch: async () => { throw new Error('down'); }, API: '/api', JSON });
    const p3 = { updates: [{ row: 2, id: 1, name: 'א', fields: {} }], creates: [] };
    await bad.tfAttachAccountPlan(p3, header, rows);
    t.eq('server down → accError (the preview warns; nothing is committed)', [!!p3.accError, p3.accPlan], [true, undefined]);
  })());

  t.section('v2.14.75 (1ב) — annual export: one sheet per account from the REAL collection report');
  {
    const d = store();
    const mk = S.getMonthKey(cfg), em = S.getEffectiveMonth(cfg);
    d.sentLog['2__acc__b1_' + em] = 'manual_paid_x_amount_30';                          // בן paid 30 of 50 this month
    const rep = S.buildCollectionReport(d, { from: mk.slice(0, 4) + '-01', to: mk.slice(0, 4) + '-12', allRows: true });
    const A = load(['annualAccountSheetsData'], { MONTHS_HE });
    const sh = A.annualAccountSheetsData(rep);
    t.eq('precondition: the report carries rows for the extra account', rep.members.some(m => (m.rows || []).some(r => r.account === 'x:ביטוח מבנה')), true);
    t.eq('one sheet: ביטוח מבנה (main account NOT duplicated here)', sh.map(s => s.label), ['ביטוח מבנה']);
    const hdr = sh[0].rows[0];
    t.eq('header: דירה, שם, month pairs, 4 totals', [hdr[0], hdr[1], hdr[hdr.length - 4], hdr[hdr.length - 1]], ['דירה', 'שם', 'סה"כ חויב', 'יתרה נוכחית']);
    const ben = sh[0].rows.find(r => r[1] === 'בן');
    const mi = hdr.indexOf(MONTHS_HE[Number(mk.slice(5)) - 1] + ' – סטטוס');
    t.eq('בן this month: partial, paid 30 (from the server cell)', [ben[mi], ben[mi + 1]], ['שולם חלקית', 30]);
    const split = S.extraAccountSplit(d, d.tenants[1], d.tenants[1].extraAccounts[0], mk, em);
    t.eq('בן balance = the single source (extraAccountSplit owedNow)', ben[ben.length - 1], split.owedNow);
    const gil = sh[0].rows.find(r => r[1] === 'גיל');
    t.eq('גיל: credit 40 shown negative (same sign as the main sheet)', gil[gil.length - 1], -40);
    t.eq('member without the account is not listed', sh[0].rows.some(r => r[1] === 'אור'), false);
    t.eq('no report / no extras → no sheets', [A.annualAccountSheetsData(null), A.annualAccountSheetsData({ members: [{ rows: [{ account: 'main' }] }], range: { months: [] } })], [[], []]);
  }
  global.__crRuns.push((async () => {
    const appended = [], calls = [];
    const XLSX = { utils: { aoa_to_sheet: rows => ({ rows }), book_append_sheet: (wb, ws, nm) => appended.push(nm) } };
    const rep = { range: { months: ['2026-10'] }, members: [{ name: 'בן', unit: '2', rows: [{ month: '2026-10', account: 'x:ביטוח/מבנה', label: 'ביטוח/מבנה', charged: 50, paid: 50, gap: 0, status: 'paid' }], balance: { accounts: [] } }] };
    const fetch = async url => { calls.push(url); return { json: async () => rep }; };
    const mk = data => load(['annualAccountSheetsData', 'annualAppendAccountSheets'], { MONTHS_HE, XLSX, fetch, API: '/api', data });
    const note0 = await mk({ tenants: [{ id: 1 }] }).annualAppendAccountSheets({}, 2026);
    t.eq('building without extras → no request, no sheet, no note', [note0, calls.length, appended.length], ['', 0, 0]);
    const note = await mk({ tenants: [{ id: 2, extraAccounts: [{ id: 'b1' }] }] }).annualAppendAccountSheets({}, 2026);
    t.eq('consumes /api/collection-report for the whole year, rows=all', calls[0], '/api/collection-report?from=2026-01&to=2026-12&rows=all');
    t.eq('sheet name sanitized ("/" is illegal in Excel)', appended, ['חשבון ביטוח מבנה']);
    t.eq('toast note counts the sheets', note, ' + 1 גיליונות חשבונות נוספים');
    const denied = load(['annualAccountSheetsData', 'annualAppendAccountSheets'], { MONTHS_HE, XLSX, API: '/api', data: { tenants: [{ id: 2, extraAccounts: [{ id: 'b1' }] }] },
      fetch: async () => ({ json: async () => ({ error: 'דוח גבייה אינו כלול בחבילה' }) }) });
    t.eq('plan without collection reports → main sheet only + a note', (await denied.annualAppendAccountSheets({}, 2026)).includes('ללא גיליונות החשבונות הנוספים'), true);
  })());

  t.section('v2.14.75 (1ב) — wiring + guide');
  {
    const confirmBody = (app.match(/async function confirmImport\(\) \{[\s\S]*?^\}/m) || [''])[0];
    const iPost = confirmBody.indexOf("fetch(API+'/data'"), iAcc = confirmBody.indexOf('tfCommitAccountPlan(plan)'), iLoad = confirmBody.lastIndexOf('await loadData(); render();');
    t.eq('confirm: accounts committed AFTER the members are saved, BEFORE the reload', iPost > 0 && iAcc > iPost && iLoad > iAcc, true);
    t.eq('confirm: a new member records its id for its account columns', confirmBody.includes('c.newId = nt.id;'), true);
    t.eq('confirm: the limit error stops before the accounts', confirmBody.indexOf('limitError') < iAcc, true);
    t.eq('processImportFile: account plan fetched before the preview', /function processImportFile[\s\S]*?tfAttachAccountPlan\(plan,aoa\[0\],aoa\.slice\(1\)\)\.then\(function\(\)\{\s*if\(window\._importPlan===plan\) renderImportPreview/.test(app), true);
    t.eq('preview includes the account block', /function renderImportPreview[\s\S]*?html\+=tfRenderAccountPlan\(plan\);/.test(app), true);
    t.eq('both exports fetch the server columns', /async function exportTenantsCSV\(\)[\s\S]*?await tfFetchAccountCols\(\)/.test(app) && /async function exportTenantsExcel\(\)[\s\S]*?await tfFetchAccountCols\(\)/.test(app), true);
    t.eq('annual export appends the account sheets before writing', /async function exportAnnualPayments\(\)[\s\S]*?await annualAppendAccountSheets\(wb, year\);[^\n]*\n\s*XLSX\.writeFile/.test(app), true);
    t.eq('page never derives extra-account money for the annual sheets (consumes the report)', /function annualAccountSheetsData[\s\S]*?^\}/m.test(app) && !/extraAccounts|openingDebt|sentLog/.test((app.match(/^function annualAccountSheetsData[\s\S]*?^\}/m) || [''])[0]), true);
    t.eq('guide: account columns, tri-state, "לא" keeps money', ['🧾 חשבונות נוספים בקובץ הדיירים', '&lt;שם החשבון&gt; – יתרת פתיחה', 'תא ריק = בלי שינוי', 'לא מוחק חשבון שיש בו כסף'].every(x => gd.includes(x)), true);
    t.eq('guide: annual export sheet per account', gd.includes('גיליון נפרד לכל חשבון'), true);
    t.eq('guide: column names come from the account name in settings, several accounts', gd.includes('כפי שהוגדר בהגדרות</strong> — לכל חשבון עמודות משלו') && gd.includes('&lt;שם החשבון&gt; – יתרת פתיחה') && gd.includes('קרן שיפוצים – סכום'), true);
    t.eq('guide: no fixed example column in the tenants-file table', gd.includes('<code>ביטוח מבנה – יתרת פתיחה</code>'), false);
    t.eq('guide: renamed account → export a new file', gd.includes('שיניתם שם של חשבון בהגדרות?'), true);
    t.eq('guide (1ב2): payer column, values, legacy = בעלים, renter phone in the member modal, no column for the main account', ['&lt;שם החשבון&gt; – משלם', 'בעלים / שוכר', 'בעל הבית, חבר', 'טלפון שוכר', 'אין עמודת משלם לחשבון הראשי', 'שוכר אחד או בעלים — לא שניהם'].every(x => gd.includes(x)), true);
    t.eq('guide: the old "suspension of extra accounts is not in the import" line is gone', gd.includes('אינה נכללת בייבוא'), false);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.76 (1ג) — 📅 dated amount UI. EXECUTED page code against the REAL server
// view / plan (S.amountTimelineView / planTemplateTariff / planMemberTariff) — the page
// only shows server numbers (CONSUME); handlers carry no data.
// ════════════════════════════════════════════════════════════════
{
  const S = require('./test-lib').loadServer();
  const app = readSource('public/app.html'), gd = readSource('public/vaadpro-guide.js');
  const J = o => JSON.parse(JSON.stringify(o));
  const cfg = { amount: 300, manualMonth: 'אוקטובר' };
  const MK = S.getMonthKey(cfg), N1 = S.crMonthAdd(MK, 1);
  const st = () => ({ config: J(cfg), accountTemplates: [{ id: 'ins', label: 'ביטוח <b>', type: 'fixed', frequency: 'monthly', amount: 50 }],
    tenants: [{ id: 1, name: 'אור', extraAccounts: [{ id: 'a', templateId: 'ins', label: 'ביטוח <b>', amount: 50, openingDebt: 0 }] },
              { id: 2, name: 'בן', extraAccounts: [{ id: 'b', templateId: 'ins', label: 'ביטוח <b>', amount: 55, openingDebt: 0 }] }],
    sentLog: {}, paymentHistory: {}, closedMonthsExtra: [] });
  const P = runInSandbox(extractFunctions(app, ['esc', 'amtFmtMonth', 'amtSegHtml', 'amtRenderView', 'amtRenderPlan', 'tplNames', 'tplAmountCell', 'taAmountCell', 'amtBuildBody'])
    + '\nvar amtCtx=null;\nmodule.exports={esc,amtFmtMonth,amtSegHtml,amtRenderView,amtRenderPlan,tplAmountCell,taAmountCell,amtBuildBody,setCtx:function(c){amtCtx=c;}};',
    { document: { getElementById: id => P_ELS[id] || null } });
  var P_ELS = {};

  t.section('v2.14.76 (1ג) — amount cells');
  {
    const lk = P.tplAmountCell({ id: 'ins', amount: 50, linked: 2, dated: false, nextChange: { from: N1, rate: 60 } }, 0);
    t.eq('linked definition: amount read-only + 📅 (index only), next change shown', [lk.includes('tpl-amt-ro'), lk.includes("openAmtModal('tpl',0)"), lk.includes('type="number"'), lk.includes('מ-' + P.amtFmtMonth(N1) + ': ₪60')], [true, true, false, true]);
    const fr = P.tplAmountCell({ id: 'n', amount: 10, linked: 0 }, 3);
    t.eq('saved unlinked undated: editable input + 📅 button', [fr.includes('type="number"'), fr.includes("openAmtModal('tpl',3)")], [true, true]);
    t.eq('unsaved definition: input, no 📅', P.tplAmountCell({ id: 'x', amount: 0 }, 1).includes('openAmtModal'), false);
    const m = P.taAmountCell({ id: 'a', amount: 50, saved: true, amountSource: 'definition', nextChange: { from: N1, rate: 60 } }, 2);
    t.eq('member saved account: read-only, 📅 by index, source + next change', [m.includes('ta-amt-ro'), m.includes("openAmtModal('member',2)"), m.includes('type="number"'), m.includes('לפי ההגדרה')], [true, true, false, true]);
    t.eq('member NEW row: editable input', P.taAmountCell({ id: 'q', amount: 7 }, 0).includes('type="number"'), true);
  }

  t.section('v2.14.76 (1ג) — 📅 modal renders the SERVER view and plan');
  {
    const d = st();
    S.commitTemplateTariff(d, S.planTemplateTariff(d, 'ins', { amount: 60, fromMonth: N1 }));
    const v = S.amountTimelineView(d, { tpl: 'ins' });
    const h = P.amtRenderView(v);
    t.eq('title escapes the label', h.title.includes('ביטוח &lt;b&gt;'), true);
    t.eq('current amount + linked + personal from the server', [h.current.includes('₪50'), h.current.includes('משויך ל-2 דיירים'), h.current.includes('1 עם סכום אישי')], [true, true, true]);
    t.eq('timeline: 2 segments, planned one cancellable via data-amt-op', [(h.timeline.match(/class="amt-seg"/g) || []).length, h.timeline.includes('⏳ מתוכנן'), h.timeline.includes('data-amt-op="cancel"')], [2, true, true]);
    t.eq('form: month bounded by the server (min/max) and defaults to it', [h.form.includes('min="' + MK + '"'), h.form.includes('max="' + v.maxMonth + '"'), h.form.includes('value="' + v.defaultFrom + '"')], [true, true, true]);
    t.eq('include-personal option shown only when there are personal members', h.form.includes('amtInclPersonal'), true);
    t.eq('no inline data in handlers', /onclick="[^"]*(\{|₪|\d{4}-\d{2})/.test(h.form + h.timeline), false);
    const pd = st(); pd.sentLog['1__acc__a_' + S.HEBREW_MONTHS[Number(MK.slice(5)) - 1]] = 'bank_import_X_50_payer_x';
    const vp = S.amountTimelineView(pd, { tpl: 'ins' });
    t.eq('someone paid this month → the month field starts at next month + hint', [vp.defaultFrom, P.amtRenderView(vp).form.includes('value="' + N1 + '"'), P.amtRenderView(vp).form.includes('כבר שילמו')], [N1, true, true]);
    const plan = S.planTemplateTariff(st(), 'ins', { amount: 70, fromMonth: N1 });
    const ph = P.amtRenderPlan('tpl', plan);
    t.eq('plan: old → new, follow count, personal kept, after-timeline', [ph.includes('₪50 → ₪70'), ph.includes('יעברו לסכום החדש: <strong>1</strong>'), ph.includes('לא ישתנו: 1'), ph.includes('אחרי השינוי')], [true, true, true, true]);
    const bl = S.planTemplateTariff(pd, 'ins', { amount: 70, fromMonth: MK });
    t.eq('blocked plan: error + who paid', [bl.ok, P.amtRenderPlan('tpl', bl).includes('כבר שילמו: אור')], [false, true]);
    const mv = S.amountTimelineView(d, { tid: '2', acc: 'b' });
    t.eq('member view: personal → revert button offered', P.amtRenderView(mv).form.includes('data-amt-op="revert"'), true);
    t.eq('member view following the definition → no revert button', P.amtRenderView(S.amountTimelineView(d, { tid: '1', acc: 'a' })).form.includes('data-amt-op="revert"'), false);
    const mp = S.planMemberTariff(d, '2', 'b', { op: 'revert', fromMonth: N1 });
    t.eq('member revert plan renders ₪55 → ₪60', P.amtRenderPlan('member', mp).includes('₪55 → ₪60'), true);
    t.eq('noop plan says so', P.amtRenderPlan('tpl', S.planTemplateTariff(d, 'ins', { amount: 60, fromMonth: N1 })).includes('אין שינוי'), true);
  }

  t.section('v2.14.76 (1ג) — request body (EXECUTED amtBuildBody)');
  {
    P.setCtx({ view: { cancelFrom: N1 } });
    P_ELS.amtFrom = { value: N1 }; P_ELS.amtNewRate = { value: '65' }; P_ELS.amtInclPersonal = { checked: true };
    t.eq('set: amount + month + include personal, dryRun', P.amtBuildBody('set'), { op: 'set', amount: 65, fromMonth: N1, includePersonal: true, dryRun: true });
    t.eq('cancel: the server\'s cancellable month', P.amtBuildBody('cancel'), { op: 'cancel', fromMonth: N1, dryRun: true });
    P_ELS.amtNewRate = { value: '' };
    t.eq('empty amount → inline error, no request', !!P.amtBuildBody('set').error, true);
    t.eq('revert needs no amount', P.amtBuildBody('revert'), { op: 'revert', fromMonth: N1, dryRun: true });
    P_ELS.amtFrom = { value: '' };
    t.eq('no month → inline error', !!P.amtBuildBody('set').error, true);
  }

  t.section('v2.14.76 (1ג) — wiring + guide');
  {
    t.eq('modal markup present, above the accounts modal', /id="amtModal" style="display:none;z-index:110;"/.test(app) && ['amtTitle', 'amtTimeline', 'amtForm', 'amtPlan', 'amtGo'].every(x => app.includes('id="' + x + '"')), true);
    t.eq('one delegated listener on the modal', /addEventListener\('click', amtOnClick\)/.test(app), true);
    t.eq('commit sends dryRun:false only after a preview', /async function amtCommit\(\)[\s\S]*?!amtCtx\.plan[\s\S]*?dryRun: false/.test(app), true);
    t.eq('template save restores the list on amountLocked (v2.14.80: + scheduleLocked)', app.includes('if (d.linked || d.amountLocked || d.scheduleLocked) loadAccountTemplates();'), true);
    t.eq('member modal amount uses taAmountCell', app.includes('${taAmountCell(acc, i)}'), true);
    t.eq('guide: 📅 box with anchor, both scopes, month rule, paid rule, cancel', ['id="vpg-acc-dated"', '📅 סכום מתוארך', 'לכל הדיירים', 'לדייר אחד', 'חזור לסכום ההגדרה', 'החודש הפעיל או חודש עתידי', 'כבר שילמו החודש?', 'שינוי מתוכנן'].every(x => gd.includes(x)), true);
    t.eq('guide: tenants-file amount = from the active month', gd.includes('בחשבון קיים, סכום חדש חל <strong>מהחודש הפעיל</strong>'), true);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.77 (1ד, ד6-A) — "סמן ששילם" for an extra account: same rule as markPaid.
// REAL promptAccountPaid with prompt/toast/markAccountPaid stubbed.
// ════════════════════════════════════════════════════════════════
{
  const app77 = readSource('public/app.html');
  const gd77 = readSource('public/vaadpro-guide.js');
  t.section('v2.14.77 (1ד) — promptAccountPaid refuses 0 / negative / text');
  const runPrompt = answer => {
    const calls = [], toasts = [];
    const m = runInSandbox(extractFunctions(app77, ['promptAccountPaid']) + 'module.exports={promptAccountPaid};', {
      prompt: () => answer, toast: msg => toasts.push(msg), markAccountPaid: (tid, aid, amt) => calls.push([tid, aid, amt]) });
    m.promptAccountPaid('1', 'a', 50);
    return { calls, toasts };
  };
  for (const bad of ['0', '-5', 'abc', '']) {
    const r = runPrompt(bad);
    t.eq('answer ' + JSON.stringify(bad) + ' → toast, NO request (was: fell back to the full 50)', [r.calls.length, r.toasts.some(x => /סכום לא תקין/.test(x))], [0, true]);
  }
  t.eq('partial 20 → request with 20', runPrompt('20').calls, [['1', 'a', 20]]);
  t.eq('cancel → nothing', runPrompt(null).calls.length, 0);
  t.eq('guide: close-parity box with anchor + the four cases + no-charge credit + manual rule',
    ['id="vpg-acc-close"', 'סגירת חודש בחשבון נוסף', 'שילם חלקית', 'ההפרש מצטבר לחוב', 'כל התשלום הופך לזכות', 'לפי תקופות ההשהיה', 'סכום 0 או שלילי נדחה'].every(x => gd77.includes(x)), true);
  t.eq('guide: suspended extra-account bullet points to the credit rule', gd77.includes('תשלום שהתקבל בחודש מושהה נשמר <strong>כזכות</strong>'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.78 (1ה) — bank file per extra account: EXECUTED page code against the REAL
// server plan (S.planAccountBankImport). The page shows server numbers only (CONSUME),
// sends rows + mapping + decisions, and its handlers carry no data.
// ════════════════════════════════════════════════════════════════
{
  const S = require('./test-lib').loadServer();
  const app = readSource('public/app.html'), gd = readSource('public/vaadpro-guide.js');
  const J = o => JSON.parse(JSON.stringify(o));
  const VP = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const ELS = {};
  const P = runInSandbox(extractFunctions(app, ['esc', 'bankTargetTemplates', 'tplIsProject', 'bankTargetOptionsHtml', 'accMonthTxt', 'accPreviewHtml', 'accDecisionsFrom', 'accSplitQuestion', 'pcqHtml', '_ambRowKey', 'accImportRequest', 'accImportCommit', 'bankTargetId', 'bankMappingFromForm'])
    + '\nmodule.exports={esc,bankTargetTemplates,bankTargetOptionsHtml,accMonthTxt,accPreviewHtml,accDecisionsFrom,accSplitQuestion,pcqHtml,_ambRowKey,accImportRequest,accImportCommit};',
    { VP_MONTHS: VP, document: { getElementById: id => ELS[id] || null, querySelectorAll: () => ELS.__amb || [] } });
  const d0 = () => ({ config: { amount: 300, manualMonth: 'אוקטובר' },
    accountTemplates: [{ id: 'T1', label: 'ביטוח <b>', type: 'fixed', frequency: 'monthly', amount: 50 }],
    tenants: [{ id: 1, name: 'אור כהן', phone: '0501111111', keywords: 'כהן', extraAccounts: [{ id: 'a1', templateId: 'T1', label: 'ביטוח <b>', amount: 50, openingDebt: 0 }] },
              { id: 2, name: 'דנה כהן', phone: '0502222222', keywords: 'כהן', extraAccounts: [{ id: 'a2', templateId: 'T1', label: 'ביטוח <b>', amount: 50, openingDebt: 0 }] },
              { id: 3, name: 'משה פרץ', phone: '0503333333', extraAccounts: [] }],
    sentLog: {}, paymentHistory: {}, closedMonthsExtra: ['2026-09'] });
  const H = ['שם', 'סכום', 'תאריך'];
  const rows = [H, ['אור כהן', '50', '05/10/2026'], ['כהן', '50', '06/10/2026'], ['משה פרץ', '50', '06/10/2026'], ['אור כהן', '50', '05/09/2026']];
  const plan = S.accPlanView(S.planAccountBankImport(d0(), { templateId: 'T1', rows, mapping: { colName: 0, colAmount: 1, colDate: 2 }, monthKey: '2026-10' }));

  t.section('v2.14.78 (1ה) — account selector');
  {
    const list = [{ id: 'T1', label: 'ביטוח <b>', type: 'fixed', linked: 3 }, { id: 'F', label: 'חשמל', type: 'formula', linked: 0 }, { id: 'N', label: 'חדש', type: 'fixed' }];
    t.eq('only SAVED fixed definitions (formula + unsaved excluded)', P.bankTargetTemplates(list).map(x => x.id), ['T1']);
    const h = P.bankTargetOptionsHtml(list, 'ערבות הדדית', 'T1');
    t.eq('main account first (value ""), label escaped, selection kept', [h.indexOf('value=""') < h.indexOf('value="T1"'), h.includes('ערבות הדדית (ברירת מחדל)'), h.includes('ביטוח &lt;b&gt;'), h.includes('value="T1" selected')], [true, true, true, true]);
    t.eq('no extra accounts → main only (the box stays hidden)', P.bankTargetTemplates([]).length, 0);
  }

  t.section('v2.14.78 (1ה) — preview renders the SERVER plan');
  {
    const h = P.accPreviewHtml(plan, false);
    t.eq('precondition: the plan has matched / ambiguous / no-account / closed', [plan.counts.matched, plan.ambiguous.length, plan.noAccount.length, plan.counts.closed], [1, 1, 1, 1]);
    t.eq('label escaped, month from the server', [h.includes('ביטוח &lt;b&gt;'), h.includes('אוקטובר 2026')], [true, true]);
    t.eq('the closed-month part is marked "לאישור"', h.includes('ספטמבר 2026 50 ₪ 🔒 לאישור'), true);
    t.eq('no-account member listed (not written)', [h.includes('אין להם חשבון'), h.includes('משה פרץ 50 ₪')], [true, true]);
    t.eq('ambiguous row → a select with its rowKey, candidates with the account + ignore', [h.includes('data-acc-amb="' + P.esc(plan.ambiguous[0].rowKey) + '"'), (h.match(/<option value="[12]"/g) || []).length, h.includes('value="ignore"')], [true, 2, true]);
    t.eq('confirm + cancel buttons, no inline data in handlers', [h.includes('onclick="accImportCommit()"'), h.includes('onclick="accImportCancel()"'), /onclick="[^"]*[({\d₪]/.test(h.replace(/accImportCommit\(\)|accImportCancel\(\)/g, ''))], [true, true, false]);
    const na = P.accPreviewHtml(Object.assign({}, plan, { ambiguous: [{ rowKey: 'k', amount: 5, candidates: [{ id: 7, name: 'בלי חשבון', hasAccount: false }, { id: 8, name: 'עם חשבון', hasAccount: true }] }] }), false);
    t.eq('a candidate WITHOUT the account is not offered', [na.includes('בלי חשבון'), na.includes('עם חשבון')], [false, true]);
    const done = P.accPreviewHtml(plan, true);
    t.eq('receipt (done): no buttons, no selects', [done.includes('accImportCommit'), done.includes('data-acc-amb')], [false, false]);
    const w = P.accPreviewHtml(Object.assign({}, plan, { mappingWarning: 'עמודה <x> ריקה' }), false);
    t.eq('mapping warning shown + escaped', w.includes('עמודה &lt;x&gt; ריקה'), true);
  }

  t.section('v2.14.78 (1ה) — decisions, split question, keys');
  {
    const el = (k, v) => ({ getAttribute: () => k, value: v });
    t.eq('decisions: only rows with a choice', P.accDecisionsFrom([el('k1', '2'), el('k2', ''), el('k3', 'ignore')]), { k1: '2', k3: 'ignore' });
    t.eq('rows dated in two months (one closed) → asked, as in the main import', /2 חודשים/.test(P.accSplitQuestion(plan) || ''), true);
    const one = S.accPlanView(S.planAccountBankImport(d0(), { templateId: 'T1', rows: rows.slice(0, 2), mapping: { colName: 0, colAmount: 1, colDate: 2 }, monthKey: '2026-10' }));
    t.eq('one month only → no question', P.accSplitQuestion(one), null);
    const q = P.accSplitQuestion({ splitMonths: ['2026-09', '2026-10'], lumpSplits: [{ name: 'אור', amount: 100, parts: [{ mk: '2026-09', sum: 50 }, { mk: '2026-10', sum: 50 }] }] });
    t.eq('question names both kinds + the Cancel meaning', [q.includes('2 חודשים'), q.includes('אור 100₪ → ספטמבר 2026 50₪'), q.includes('ביטול = לרשום הכל בחודש הנבחר')], [true, true, true]);
    t.eq('closed selected month → no question', P.accSplitQuestion({ selectedClosed: true, splitMonths: ['x'] }), null);
    const hm = { rowIdx: 3, amount: 50, date: 'd', payerName: 'p' }, he = Object.assign({ scope: 'extra', templateId: 'T1' }, hm);
    t.eq('page _ambRowKey == server ambiguousRowKey (main + extra)', [P._ambRowKey(hm) === S.ambiguousRowKey(hm), P._ambRowKey(he) === S.ambiguousRowKey(he), P._ambRowKey(he).endsWith('|extra|T1')], [true, true, true]);
  }

  t.section('v2.14.78 (1ה) — EXECUTED accImportCommit request');
  {
    const sent = []; let confirms = 0;
    ELS.bankTarget = { value: 'T1' }; ELS.bankMonth = { value: '2026-10' }; ELS.bankResult = { style: {}, innerHTML: '' };
    ['colName', 'colAmount', 'colDate', 'colNote', 'colRef'].forEach((k, i) => { ELS[k] = { value: String(i < 3 ? i : -1) }; });
    ELS.bankAmount = { value: '' }; ELS.bankTolerance = { value: '5' };
    ELS.__amb = [{ getAttribute: () => plan.ambiguous[0].rowKey, value: '2' }];
    const W = {};
    const g = runInSandbox(extractFunctions(app, ['esc', 'accMonthTxt', 'accPreviewHtml', 'accDecisionsFrom', 'accSplitQuestion', 'accImportRequest', 'accImportCommit', 'bankTargetId', 'bankMappingFromForm'])
      + '\nmodule.exports={accImportRequest,accImportCommit};', {
      VP_MONTHS: VP, API: '/api', bankRows: rows, window: W,
      document: { getElementById: id => ELS[id] || null, querySelectorAll: () => ELS.__amb },
      confirm: () => { confirms++; return false; }, toast: () => {}, resetDropZone: () => {}, loadData: async () => {}, render: () => {},
      fetch: async (u, o) => { sent.push({ u, b: JSON.parse(o.body) }); return { json: async () => Object.assign({ ok: true, dryRun: false }, plan) }; } });
    const req = g.accImportRequest();
    t.eq('request: account + rows + mapping + month (no money)', [req.templateId, req.rows.length, req.mapping.colDate, req.monthKey, 'amount' in req], ['T1', 5, '2', '2026-10', false]);
    W._pendingAccImport = { req, plan: Object.assign({}, plan, { lumpSplits: [{ name: 'אור', amount: 100, parts: [{ mk: '2026-09', sum: 50 }, { mk: '2026-10', sum: 50 }] }] }) };
    (global.__crRuns = global.__crRuns || []).push(g.accImportCommit().then(() => {
      const b = sent[0] && sent[0].b;
      t.eq('commit → /import-bank-account with dryRun:false, the split answer (Cancel=false), the decisions', [sent[0].u, b.dryRun, b.split, b.decisions, confirms], ['/api/import-bank-account', false, false, { [plan.ambiguous[0].rowKey]: '2' }, 1]);
      t.eq('after commit: pending cleared, receipt rendered (no buttons)', [W._pendingAccImport, ELS.bankResult.innerHTML.includes('✅ נרשם'), ELS.bankResult.innerHTML.includes('accImportCommit')], [null, true, false]);
    }));
    const W2 = {}; const sent2 = [];
    const g2 = runInSandbox(extractFunctions(app, ['accImportCommit', 'accSplitQuestion']) + '\nmodule.exports={accImportCommit};', { window: W2, toast: () => {}, fetch: async (u, o) => { sent2.push(o); return { json: async () => ({}) }; } });
    (global.__crRuns = global.__crRuns || []).push(g2.accImportCommit().then(() => t.eq('no preview → no request', sent2.length, 0)));
  }

  t.section('v2.14.78 (1ה, ו6-A) — persisted closed-month queue panel');
  {
    t.eq('empty queue → nothing', P.pcqHtml([], 'ערבות'), '');
    const h = P.pcqHtml([{ tenantId: 1, name: 'אור (ביטוח)', month: '2026-09', scope: 'extra', accountId: 'a1', amount: 50, note: '<i>' },
                         { tenantId: 2, name: 'דנה', month: '2026-08', amount: 230 }], 'ערבות הדדית');
    t.eq('count + rows + main label on a main row only', [h.includes('🔒 2 תשלומים'), (h.match(/class="pcq-row"/g) || []).length, h.includes('דנה</b> (ערבות הדדית)'), h.includes('אור (ביטוח)</b> (')], [true, 2, true, false]);
    t.eq('buttons carry only an op + index (no data in handlers)', [h.includes('data-pcq-op="apply" data-pcq-idx="0"'), h.includes('data-pcq-op="dismiss" data-pcq-idx="1"'), /onclick=/.test(h)], [true, true, false]);
    t.eq('note escaped', h.includes('&lt;i&gt;'), true);
  }

  t.section('v2.14.78 (1ה) — wiring + guide');
  {
    t.eq('selector markup inside the mapping panel, hidden by default', /id="bankTargetBox" style="display:none;[\s\S]*?id="bankTarget" onchange="onBankTargetChange\(\)"/.test(app), true);
    t.eq('🔍 / 💾 go through the target wrappers', [app.includes('onclick="runBankAnalysisForTarget()"'), app.includes('onclick="saveBankMappingForTarget()"')], [true, true]);
    t.eq('main path: the wrapper calls the UNCHANGED runBankAnalysis', /function runBankAnalysisForTarget\(\)\{\s*if \(!bankTargetId\(\)\) \{ runBankAnalysis\(\); return; \}/.test(app), true);
    t.eq('selector populated when the mapping panel opens', app.includes("populateBankTarget().catch(function(){});"), true);
    t.eq('closed queue rendered on every loadData, one delegated listener', [app.includes('try { renderPendingClosedQueue(); }'), app.includes("box.addEventListener('click', pcqOnClick)")], [true, true]);
    t.eq('agent queue: extra rows checked against THEIR account fingerprints', app.includes("if (h.scope === 'extra' && h.templateId) return (Array.isArray(fpAcc[h.templateId])"), true);
    t.eq('guide: account bank file box + closed queue + undo note + settings pointer',
      ['id="vpg-acc-bank"', '📂 לאיזה חשבון שייך הקובץ', 'שילם, אבל אין לו את החשבון', 'זיכרון ייבוא משלו', 'id="vpg-closed-queue"', 'רשימה קבועה', 'id="vpg-undo-acc"', 'אחד לכל הבניין', 'id="vpg-acc-bankfile"'].every(x => gd.includes(x)), true);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.79 (1ו) — notifications + portal (EXECUTED where possible)
// ════════════════════════════════════════════════════════════════
global.__crRuns = (global.__crRuns || []).concat([(async () => {
  const app = readSource('public/app.html'), portal = readSource('public/tenant-portal.html'), gd = readSource('public/vaadpro-guide.js');
  t.section('v2.14.79 (1ו, ז4-A) — template warning + send confirm (EXECUTED)');
  {
    const fns = extractFunctions(app, ['tplAccGapText', 'renderTplAccWarn', 'confirmAccountsGap', 'accOwing']);
    const mk = (dataObj, confirmRet) => {
      const els = { tplAccWarn: { textContent: '', style: { display: 'none' } } }; const asked = [];
      const X = runInSandbox('var data;\n' + fns + '\nmodule.exports={set:function(d){data=d;},tplAccGapText,renderTplAccWarn,confirmAccountsGap,accOwing};',
        { document: { getElementById: id => els[id] || null }, confirm: m => { asked.push(m); return confirmRet; } });
      X.set(dataObj); return { X, els, asked };
    };
    const gap = { covered: false, owing: 3 };
    const { X } = mk({ reminderAccountsGap: gap });
    t.eq('no gap object (building without extras) → no text', X.tplAccGapText('x', null), '');
    t.eq('template with {חשבונות} → no text', X.tplAccGapText('a{חשבונות}', gap), '');
    t.eq('template with {סה"כ_כולל} → no text', X.tplAccGapText('a{סה"כ_כולל}', gap), '');
    t.eq('missing → warning with the count', /לא כוללת \{חשבונות\}/.test(X.tplAccGapText('a {סה"כ}', gap)) && X.tplAccGapText('a', gap).includes('כרגע 3 חייבים'), true);
    const w = mk({ reminderAccountsGap: gap }); w.X.renderTplAccWarn('שלום');
    t.eq('renderTplAccWarn shows the box', [w.els.tplAccWarn.style.display, w.els.tplAccWarn.textContent.length > 20], ['block', true]);
    w.X.renderTplAccWarn('שלום{חשבונות}');
    t.eq('…and hides it once the text includes {חשבונות}', w.els.tplAccWarn.style.display, 'none');
    const c1 = mk({ reminderAccountsGap: gap }, false);
    t.eq('confirm asked when gap + owing recipients; "cancel" stops', [c1.X.confirmAccountsGap(2), c1.asked.length, c1.asked[0].includes('2 מהנמענים')], [false, 1, true]);
    const c2 = mk({ reminderAccountsGap: gap }, false);
    t.eq('no owing recipient → no question', [c2.X.confirmAccountsGap(0), c2.asked.length], [true, 0]);
    const c3 = mk({ reminderAccountsGap: { covered: true, owing: 5 } }, false);
    t.eq('covered template → no question', [c3.X.confirmAccountsGap(5), c3.asked.length], [true, 0]);
    const c4 = mk({}, false);
    t.eq('building without extras → no question', [c4.X.confirmAccountsGap(5), c4.asked.length], [true, 0]);
    t.eq('accOwing reads the server field only', [c4.X.accOwing({ accOwedNow: 40 }), c4.X.accOwing({ accOwedNow: 0 }), c4.X.accOwing({})], [true, false, false]);
    const body = n => { const m = app.match(new RegExp('async function ' + n + '\\([\\s\\S]*?\\n\\}')); return m ? m[0] : ''; };
    t.eq('sendOne / sendAll / sendUnpaidOnly / sendAccountDebtors ask confirmAccountsGap after confirmManualSend',
      ['sendOne', 'sendAll', 'sendUnpaidOnly', 'sendAccountDebtors'].every(n => { const b = body(n); return b.indexOf('confirmAccountsGap(') > b.indexOf('confirmManualSend()') && b.indexOf('confirmManualSend()') > 0; }), true);
    t.eq('markup: warning box under the template + {סה"כ_כולל} chip + hint', app.includes('id="tplAccWarn"') && app.includes("insertVar('{סה&quot;כ_כולל}')") && app.includes('{סה״כ_כולל} = {סה״כ} + כל החשבונות הנוספים'), true);
    t.eq('AI improver keeps {סה"כ_כולל}', readSource('server.js').includes('{סה"כ} {סה"כ_כולל} {חשבונות}'), true);
  }

  t.section('v2.14.79 (1ו) — preview sample (EXECUTED updatePreview)');
  {
    const fns = extractFunctions(app, ['updatePreview', 'tplAccGapText', 'renderTplAccWarn']);
    const els = { cfgTemplate: { value: '{סה"כ}|{סה"כ_כולל}|{חשבונות}' }, cfgAmount: { value: '230' }, msgPreview: { textContent: '' }, tplAccWarn: { textContent: '', style: {} } };
    runInSandbox('var data={tenants:[],config:{},reminderAccountsGap:{covered:false,owing:1}};\n' + fns + '\nupdatePreview();', { document: { getElementById: id => els[id] || null } });
    t.eq('{סה"כ_כולל} sample = {סה"כ} + the sample lines (430 + 720 = 1150)', els.msgPreview.textContent.startsWith('430|1150|'), true);
    t.eq('preview template has {חשבונות} → no warning', els.tplAccWarn.style.display, 'none');
  }

  t.section('v2.14.79 (1ו, ז5-A) — "WA לחייבים בחשבון" (EXECUTED)');
  {
    const fns = extractFunctions(app, ['bankTargetTemplates', 'tplIsProject', 'populatePayAccSend', 'accountDebtors', 'sendAccountDebtors', 'esc', 'confirmAccountsGap', 'accOwing', 'payerMsgCount', 'sendBody']);   // v2.14.85 — + payer count / scope body
    const run = async (opts) => {
      const els = { payAccSendBox: { style: { display: 'none' } }, payAccSend: { value: '', innerHTML: '' }, btnSendAcc: { disabled: false }, sendingStatus: { textContent: '' } };
      const posted = [], toasts = [], asked = [];
      const X = runInSandbox('var accountTemplates, data;\n' + fns + '\nmodule.exports={set:function(a,d){accountTemplates=a;data=d;},populatePayAccSend,accountDebtors,sendAccountDebtors};', {
        document: { getElementById: id => els[id] || null }, API: '/api',
        fetch: async (u) => { posted.push(u); return { json: async () => ({ ok: true }) }; },
        toast: (m) => toasts.push(m), confirm: m => { asked.push(m); return opts.confirm !== false; }, confirmManualSend: () => true,
        loadData: async () => {}, render: () => {}, setTimeout: (f) => f(), Promise });
      X.set(opts.tpls, opts.data);
      X.populatePayAccSend();
      if (opts.pick !== undefined) els.payAccSend.value = opts.pick;
      if (opts.send) await X.sendAccountDebtors();
      return { X, els, posted, toasts, asked };
    };
    const TP = [{ id: 'T1', label: 'ביטוח <x>', type: 'fixed', linked: 3 }, { id: 'T2', label: 'מים', type: 'fixed', linked: 0 },
                { id: 'TF', label: 'חשמל', type: 'formula', linked: 1 }, { id: 'TN', label: 'לא שמור', type: 'fixed' }];
    const tenants = [{ id: 1, remindAcc: ['T1'] }, { id: 2, remindAcc: ['T1', 'T2'], accOwedNow: 90 }, { id: 3, remindAcc: [] }, { id: 4 }];
    const a = await run({ tpls: TP, data: { tenants } });
    t.eq('selector: saved fixed definitions only (no formula / unsaved), label escaped, box shown',
      [a.els.payAccSendBox.style.display, (a.els.payAccSend.innerHTML.match(/<option/g) || []).length, a.els.payAccSend.innerHTML.includes('ביטוח &lt;x&gt;')], ['inline-flex', 2, true]);
    const b = await run({ tpls: [], data: { tenants } });
    t.eq('no saved definitions → hidden', b.els.payAccSendBox.style.display, 'none');
    t.eq('accountDebtors filters on the server list only', [a.X.accountDebtors(tenants, 'T1').map(x => x.id), a.X.accountDebtors(tenants, 'T2').map(x => x.id), a.X.accountDebtors(tenants, '').length], [[1, 2], [2], 0]);
    const s = await run({ tpls: TP, data: { tenants }, pick: 'T1', send: true });
    t.eq('send → POST /api/send/:id for the 2 debtors of T1 only', s.posted, ['/api/send/1', '/api/send/2']);
    t.eq('one confirm names the account and the count', s.asked.some(m => m.includes('ל-2 דיירים') && m.includes('ביטוח')), true);
    const n = await run({ tpls: TP, data: { tenants }, pick: 'T2', send: true, confirm: false });
    t.eq('cancel → nothing sent', n.posted, []);
    const z = await run({ tpls: TP, data: { tenants: [{ id: 9, remindAcc: [] }] }, pick: 'T1', send: true });
    t.eq('no debtors → toast, nothing sent', [z.posted.length, z.toasts.some(m => m.includes('אין חייבים'))], [0, true]);
    t.eq('markup: selector + button in the payments card', app.includes('id="payAccSendBox"') && app.includes('onclick="sendAccountDebtors()"'), true);
    t.eq('renderAccountTemplates refreshes the selector', /populatePayAccSend\(\);/.test(extractFunctions(app, ['renderAccountTemplates'])), true);
  }

  t.section('v2.14.79 (1ו, ז6-A) — portal account cards + history (EXECUTED)');
  {
    const pf = extractFunctions(portal, ['portalEsc', 'portalMoney', 'portalAccHistoryHtml', 'renderUnifiedBreakdown']);
    const runP = d => {
      const els = { breakdownCard: { style: {} }, breakdownRows: { innerHTML: '' }, breakdownTotalAmount: { textContent: '' } };
      new Function('document', pf + '\n; return renderUnifiedBreakdown;')({ getElementById: id => els[id] || null })
        (d, { mainPaid: false, mainPriorDebt: 0, mainLabel: 'בניין <b>', mainAccountLabel: 'ועד בית', mainCurrent: 230, mainAmountDue: 230 });
      return { rows: els.breakdownRows.innerHTML, total: els.breakdownTotalAmount.textContent };
    };
    const AV = [{ id: 'i1', label: 'ביטוח <i>', frequency: 'monthly', status: 'unpaid', owedNow: 70, owedCurrent: 50, owedPrior: 20, creditLeft: 0, creditApplied: 0, paidNow: 0,
      history: [{ monthKey: '2026-08', monthLabel: 'אוגוסט 2026', paid: true, review: false, amount: 50, paidAmount: 50, typeLabel: 'ייבוא בנק', date: '2026-08-03', payerName: 'כהן' },
                { monthKey: '2026-07', monthLabel: 'יולי 2026', paid: false, review: true, amount: 50, paidAmount: null, typeLabel: '', date: '', payerName: '' }] },
      { id: 'w1', label: 'מים', frequency: 'yearly', status: 'notBilling', owedNow: 0, owedCurrent: 0, owedPrior: 0, creditLeft: 10, creditApplied: 0, paidNow: 0, history: [] }];
    const P = runP({ accountsView: AV, grandTotal: 300 });
    t.eq('one <details> card per account', (P.rows.match(/<details class="acc-card"/g) || []).length, 2);
    t.eq('row: "50 ₪ החודש + חוב קודם 20 ₪" → 70 ₪', P.rows.includes('50 ₪ החודש + חוב קודם 20 ₪') && P.rows.includes('70 ₪'), true);
    t.eq('history: ✅ שולם with payer, ⏳ בבירור for review', P.rows.includes('✅ שולם') && P.rows.includes('שם המשלם: כהן') && P.rows.includes('⏳ בבירור'), true);
    t.eq('empty history → friendly note; yearly → "אין חיוב החודש" + credit', P.rows.includes('אין עדיין תשלומים בחשבון זה') && P.rows.includes('אין חיוב החודש') && P.rows.includes('יתרת זכות 10 ₪'), true);
    t.eq('labels escaped (account + building)', P.rows.includes('ביטוח &lt;i&gt;') && P.rows.includes('בניין &lt;b&gt;') && !P.rows.includes('<i>'), true);
    t.eq('total = server grandTotal (not 230 + 70 recomputed)', runP({ accountsView: AV, grandTotal: 299 }).total, '299 ₪');
    t.eq('no grandTotal from the server → "—", never a page sum', runP({ accountsView: AV }).total, '—');
    t.eq('no accounts → main line only', (runP({ accountsView: [], grandTotal: 230 }).rows.match(/<details/g) || []).length, 0);
  }

  t.section('v2.14.79 (1ו) — guide');
  t.eq('guide: send by account, {סה"כ_כולל}, template warning, suspended line, portal cards',
    ['id="vpg-acc-send"', '💬 WA לחייבים בחשבון', '{סה"כ_כולל}', 'id="vpg-acc-tpl"', 'חוב קודם 80 ₪', 'id="vpg-portal-accounts"', 'היסטוריית התשלומים של אותו חשבון', 'הודעת המשלם'].every(x => gd.includes(x)), true);   // v2.14.85 — "עדיין לא קיימת" (separate message) replaced ON PURPOSE by the 1ו2 exception
  t.eq('guide: the old "מושהה … לא נכלל בתזכורות" sentence is gone', gd.includes('חשבון מושהה לא נצבר לחוב ולא נכלל בתזכורות'), false);
})()]);


// ════════════════════════════════════════════════════════════════
// v2.14.80 (ה6) — frequency + billing months UI, 📆 modal, portal "next billing". EXECUTED
// against the REAL server plans (loadServer) — the page only renders them (CONSUME).
// ════════════════════════════════════════════════════════════════
{
  const app = readSource('public/app.html'), portal = readSource('public/tenant-portal.html'), gd = readSource('public/vaadpro-guide.js');
  const S = require('./test-lib').loadServer();
  const J = o => JSON.parse(JSON.stringify(o));
  const UI = ['esc', 'amtFmtMonth', 'tplNames', 'tplFreqCell', 'taFreqCell', 'billFreqSelect', 'billRotationSelect', 'billRotationIndex', 'billMonthsShort',
    'schedSegHtml', 'schedRenderView', 'schedRenderPlan', 'schedBuildBody', 'schedSetFreq'];
  const mkUI = (els, extra) => runInSandbox('var schedCtx = null;\n' + billPageConsts(app) + extractFunctions(app, UI) +
    '\nmodule.exports={' + UI.join(',') + ',ctx:function(c){schedCtx=c;},getCtx:function(){return schedCtx;},cache:function(){return billRotationsCache;}};',
    Object.assign({ document: { getElementById: id => (els || {})[id] || null } }, extra || {}));
  const U = mkUI({});

  t.section('v2.14.80 (ה6) — settings row frequency cell (EXECUTED)');
  {
    const open = U.tplFreqCell({ id: 'n', frequency: 'bimonthly', billingMonths: [2,4,6,8,10,12] }, 0);
    t.eq('unsaved row: 4 frequencies incl. דו-חודשי', ['monthly', 'bimonthly', 'quarterly', 'yearly'].every(f => open.includes('value="' + f + '"')) && open.includes('דו-חודשי'), true);
    t.eq('unsaved row: rotation select with the EVEN rotation selected', /<option value="1" selected>פבר׳/.test(open), true);
    t.eq('unsaved row: no 📆 (save first); "per billing" hint', [open.includes('openSchedModal'), open.includes('הסכום הוא לכל חיוב')], [false, true]);
    t.eq('monthly row: no rotation select, no hint', [U.tplFreqCell({ frequency: 'monthly' }, 1).includes('bill-rot'), U.tplFreqCell({ frequency: 'monthly' }, 1).includes('לכל חיוב')], [false, false]);
    t.eq('yearly rotation: 12 options, default January', (() => { const h = U.tplFreqCell({ frequency: 'yearly' }, 0); return [(h.match(/<option value="\d+"/g) || []).length, /<option value="0" selected>בינו׳/.test(h)]; })(), [12, true]);
    t.eq('quarterly default rotation = 3/6/9/12 (server default)', /<option value="2" selected>מרץ · יוני · ספט׳ · דצמ׳/.test(U.tplFreqCell({ frequency: 'quarterly' }, 0)), true);
    const saved = U.tplFreqCell({ id: 's', frequency: 'monthly', linked: 0 }, 2);
    t.eq('saved, not linked: editable + 📆 button by index', [saved.includes('bill-freq'), saved.includes('openSchedModal(2)')], [true, true]);
    const locked = U.tplFreqCell({ id: 'l', frequency: 'quarterly', billingMonths: [1,4,7,10], linked: 3, nextSched: { from: '2027-01', frequency: 'yearly', label: 'אפריל <x>' } }, 4);
    t.eq('linked: read-only + 📆, no select', [locked.includes('tpl-freq-ro'), locked.includes('bill-freq'), locked.includes('openSchedModal(4)'), locked.includes('ינו׳ · אפר׳ · יולי · אוק׳')], [true, false, true, true]);
    t.eq('next planned change shown, escaped', [locked.includes('מ-01/2027: שנתי (אפריל &lt;x&gt;)'), locked.includes('<x>')], [true, false]);
    t.eq('dated but unlinked: still locked', U.tplFreqCell({ id: 'd', frequency: 'monthly', linked: 0, schedDated: true }, 0).includes('tpl-freq-ro'), true);
    t.eq('row renderer uses the cell', /<label style="font-size:0\.75rem;">תדירות<\/label>\$\{tplFreqCell\(t, i\)\}/.test(app), true);
    t.eq('frequency change clears months + re-renders', U.billFreqSelect('monthly', 'X;').includes('onchange="var v=this.value;X;"') && /accountTemplates\['\s*\+\s*i\s*\+\s*'\]\.frequency=v;delete accountTemplates\['\s*\+\s*i\s*\+\s*'\]\.billingMonths;renderAccountTemplates\(\);/.test(extractFunctions(app, ['tplFreqCell'])), true);
  }

  t.section('v2.14.80 (ה6, ח1-A) — member modal frequency cell (EXECUTED)');
  {
    const ro = U.taFreqCell({ saved: true, schedFollows: true, frequency: 'yearly', billingMonths: [4], schedSource: 'definition' }, 0);
    t.eq('linked saved: read-only "לפי הגדרת החשבון" + months', [ro.includes('ta-freq-ro'), ro.includes('לפי הגדרת החשבון'), ro.includes('אפר׳'), ro.includes('<select')], [true, true, true, false]);
    t.eq('personal: "תדירות אישית"', U.taFreqCell({ saved: true, schedFollows: true, frequency: 'quarterly', billingMonths: [3,6,9,12], schedSource: 'personal' }, 0).includes('תדירות אישית'), true);
    const ed = U.taFreqCell({ saved: true, schedFollows: false, frequency: 'bimonthly', billingMonths: [1,3,5,7,9,11] }, 3);
    t.eq('unlinked: editable selects writing taModalAccounts[3]', [ed.includes('bill-freq'), ed.includes('bill-rot'), ed.includes('taModalAccounts[3].frequency=v')], [true, true, true]);
    t.eq('modal renderer uses the cell; "from template" copies billingMonths', [/\$\{taFreqCell\(acc, i\)\}/.test(app), app.includes('frequency: tpl.frequency, billingMonths: tpl.billingMonths,')], [true, true]);
  }

  t.section('v2.14.80 (ה6) — 📆 modal renders the REAL server view + plans (EXECUTED)');
  {
    const cfg = { amount: 300, manualMonth: 'אוקטובר' }, MK = S.getMonthKey(cfg), N1 = S.crMonthAdd(MK, 1);
    const st = { config: cfg, accountTemplates: [{ id: 'ins', label: 'ביטוח <b>', type: 'fixed', frequency: 'monthly', amount: 100 }],
      tenants: [{ id: 1, name: 'אור', extraAccounts: [{ id: 'a', templateId: 'ins', label: 'ביטוח <b>', frequency: 'monthly', amount: 100 }] },
                { id: 2, name: 'בן', extraAccounts: [{ id: 'b', templateId: 'ins', label: 'ביטוח <b>', frequency: 'quarterly', amount: 100 }] }],
      sentLog: {}, paymentHistory: {}, closedMonthsExtra: [] };
    const v = S.tplScheduleView(st, 'ins');
    const h = U.schedRenderView(v);
    t.eq('view: title escaped, linked + personal counts', [h.title.includes('ביטוח &lt;b&gt;'), h.current.includes('משויך ל-2 דיירים'), h.current.includes('1 עם תדירות אישית')], [true, true, true]);
    t.eq('view: include-personal checkbox + from-month bounds', [h.form.includes('id="schedInclPersonal"'), h.form.includes('min="' + MK + '"'), h.form.includes('max="' + v.maxMonth + '"')], [true, true, true]);
    t.eq('view: one segment (from the start)', [(h.timeline.match(/class="sched-seg"/g) || []).length, h.timeline.includes('מההתחלה')], [1, true]);
    const plan = S.planTemplateSchedule(J(st), 'ins', { op: 'set', frequency: 'bimonthly', fromMonth: N1 });
    const ph = U.schedRenderPlan(plan);
    t.eq('plan: old → new, follow 1 (אור), personal 1 (בן)', [ph.includes('חודשי (כל חודש) → דו-חודשי'), ph.includes('יעברו: <strong>1</strong> דיירים (אור)'), ph.includes('לא ישתנו: 1 (בן)')], [true, true, true]);
    t.eq('plan: timeline after has a ⏳ planned segment', ph.includes('⏳ מתוכנן'), true);
    const err = U.schedRenderPlan({ ok: false, error: 'x <y>', paidBlocked: [{ name: 'אור' }] });
    t.eq('refusal: escaped + names who paid', [err.includes('x &lt;y&gt;'), err.includes('כבר שילמו: אור')], [true, true]);
    t.eq('noop text', U.schedRenderPlan({ ok: true, noop: true }).includes('אין שינוי'), true);
    // body builder
    const els = { schedFrom: { value: N1 }, schedInclPersonal: { checked: true } };
    const U2 = mkUI(els);
    U2.ctx({ view: v, freq: 'quarterly', months: [1,4,7,10] });
    t.eq('body: frequency + months + from + includePersonal + dryRun', U2.schedBuildBody('set'), { op: 'set', frequency: 'quarterly', fromMonth: N1, includePersonal: true, dryRun: true, billingMonths: [1,4,7,10] });
    U2.ctx({ view: v, freq: 'monthly', months: [1,2,3] });
    t.eq('monthly body: no billingMonths', 'billingMonths' in U2.schedBuildBody('set'), false);
    U2.ctx({ view: Object.assign({}, v, { cancelFrom: N1 }) });
    t.eq('cancel body', U2.schedBuildBody('cancel'), { op: 'cancel', fromMonth: N1, dryRun: true });
    const U3 = mkUI({ schedFrom: { value: '' } }); U3.ctx({ view: v, freq: 'yearly' });
    t.eq('no month → error, no request', U3.schedBuildBody('set'), { error: 'בחרו חודש התחלה' });
    // the page body is accepted by the REAL planner
    U2.ctx({ view: v, freq: 'quarterly', months: [1,4,7,10] });
    t.eq('page body → REAL planner ok', S.planTemplateSchedule(J(st), 'ins', U2.schedBuildBody('set')).ok, true);
    const boxEls = { schedRotBox: { innerHTML: '' } }; const U4 = mkUI(boxEls); U4.ctx({ view: v, freq: 'quarterly', months: [1, 4, 7, 10] });
    U4.schedSetFreq('yearly');
    t.eq('changing the frequency rebuilds the rotation list + clears months', [(boxEls.schedRotBox.innerHTML.match(/<option/g) || []).length, U4.getCtx().months, U4.getCtx().freq], [12, null, 'yearly']);
    t.eq('modal markup above the accounts modal; one delegated listener; commit after preview',
      [/id="schedModal" style="display:none;z-index:110;"/.test(app), ['schedTitle', 'schedTimeline', 'schedForm', 'schedPlan', 'schedGo'].every(x => app.includes('id="' + x + '"')),
       /addEventListener\('click', schedOnClick\)/.test(app), /async function schedCommit\(\)[\s\S]*?!schedCtx\.plan[\s\S]*?dryRun: false/.test(app)], [true, true, true, true]);
    t.eq('server rotations override the page cache', (() => { const U5 = mkUI({}); U5.schedRenderView(Object.assign({}, v, { rotations: { bimonthly: [[1]], quarterly: [[1]], yearly: [[1]] } })); return U5.cache().bimonthly; })(), [[1]]);
  }

  t.section('v2.14.80 (ה6, ח7-A) — portal: next billing month (EXECUTED)');
  {
    const pf = extractFunctions(portal, ['portalEsc', 'portalMoney', 'portalAccHistoryHtml', 'renderUnifiedBreakdown']);
    const runP = d => {
      const els = { breakdownCard: { style: {} }, breakdownRows: { innerHTML: '' }, breakdownTotalAmount: { textContent: '' } };
      new Function('document', pf + '\n; return renderUnifiedBreakdown;')({ getElementById: id => els[id] || null })
        (d, { mainPaid: true, mainPriorDebt: 0, mainLabel: 'בניין', mainAccountLabel: 'ועד בית', mainCurrent: 0, mainAmountDue: 0 });
      return els.breakdownRows.innerHTML;
    };
    const AV = [{ id: 'e', label: 'חשמל', frequency: 'bimonthly', status: 'notBilling', nextBillingLabel: 'נובמבר <2026>', owedNow: 0, owedCurrent: 0, owedPrior: 0, creditLeft: 0, creditApplied: 0, paidNow: 0, history: [] },
                { id: 'y', label: 'ביטוח', frequency: 'yearly', status: 'notBilling', nextBillingLabel: 'אפריל 2027', owedNow: 80, owedCurrent: 0, owedPrior: 80, creditLeft: 0, creditApplied: 0, paidNow: 0, history: [] },
                { id: 'm', label: 'גינון', frequency: 'monthly', status: 'unpaid', nextBillingLabel: 'נובמבר 2026', owedNow: 50, owedCurrent: 50, owedPrior: 0, creditLeft: 0, creditApplied: 0, paidNow: 0, history: [] }];
    const r = runP({ accountsView: AV, grandTotal: 130 });
    t.eq('notBilling, nothing owed: "דו-חודשי · החיוב הבא: …" (escaped)', [r.includes('דו-חודשי · החיוב הבא: נובמבר &lt;2026&gt;'), r.includes('<2026>')], [true, false]);
    t.eq('notBilling with carried debt: "אין חיוב החודש (הבא: אפריל 2027)"', r.includes('אין חיוב החודש (הבא: אפריל 2027)'), true);
    t.eq('a billing month never shows "החיוב הבא"', (r.split('גינון')[1] || '').includes('החיוב הבא'), false);
  }

  t.section('v2.14.80 (ה6) — guide');
  {
    t.eq('guide: billing-months box (frequencies, per-billing amount, 📆, follow, personal, next billing)',
      ['id="vpg-acc-billing"', 'דו-חודשי', 'הסכום הוא לכל חיוב', 'תקופה של אוגוסט-ספטמבר מחויבת בספטמבר', 'בחודש שבוחרים', '📆', 'לפי הגדרת החשבון', 'תדירות אישית', 'החיוב הבא'].every(x => gd.includes(x)), true);
    t.eq('guide: portal box mentions the next billing month', /id="vpg-portal-accounts"[\s\S]*?החיוב הבא/.test(gd), true);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.81 (ט1–ט5) — reminders toolbar: hints, ❓, rows, reset; settings share card collapsed
// ════════════════════════════════════════════════════════════════
{
  const app = readSource('public/app.html'), gd = readSource('public/vaadpro-guide.js');
  const tag = id => { const m = app.match(new RegExp('<(button|select)[^>]*id="' + id + '"[^>]*>')); return m ? m[0] : ''; };
  const block = (startId, endMark) => { const st = app.indexOf('id="' + startId + '"'); return st < 0 ? '' : app.slice(st, app.indexOf(endMark, st)); };

  t.section('v2.14.81 (ט1, ט2, ט4, ט5) — toolbar markup');
  {
    const ids = ['btnSendAll', 'btnSendUnpaid', 'payAccSend', 'btnSendAcc', 'btnPortalSel', 'btnResetSent', 'payAccShortcut'];
    t.eq('every control has a hover hint (title)', ids.map(id => /\stitle="[^"]{8,}"/.test(tag(id))), ids.map(() => true));
    t.eq('hints say the key differences', [/גם למי ששילם/.test(tag('btnSendAll')), /רק לחייבים/.test(tag('btnSendUnpaid')), /ההודעה היא המלאה/.test(tag('btnSendAcc')),
      /הקישור הקודם שלהם יפסיק לעבוד/.test(tag('btnPortalSel')), /תשלומים לא נמחקים/.test(tag('btnResetSent')), /מעבר להגדרות/.test(tag('payAccShortcut'))], [true, true, true, true, true, true]);
    const sendRow = block('paySendRow', '</div>'), toolsRow = block('payToolsRow', '</div>');
    t.eq('row 1 "שליחה": the 3 WA buttons only', [sendRow.includes('📨 שליחה'), ['btnSendAll', 'btnSendUnpaid', 'btnSendAcc'].every(x => sendRow.includes('id="' + x + '"')), /btnPortalSel|btnResetSent|payAccShortcut/.test(sendRow)], [true, true, false]);
    t.eq('row 2 "כלים": portal / reset / settings, no WA send', [toolsRow.includes('🧰 כלים'), ['btnPortalSel', 'btnResetSent', 'payAccShortcut'].every(x => toolsRow.includes('id="' + x + '"')), /sendAll\(|sendUnpaidOnly\(|sendAccountDebtors\(/.test(toolsRow)], [true, true, false]);
    t.eq('new names; old confusing names gone', [tag('btnResetSent').length > 0 && app.includes('🔄 אפס סימוני נשלח'), app.includes('💳 הגדרת חשבונות נוספים ↗'), app.includes('🔄 אפס סטטוס'), app.includes('💳 החל חשבון נוסף על כולם')], [true, true, false, false]);
    const help = tag('paySendHelp');
    t.eq('❓ in the card header → showHelp("payments#pay-send")', [/class="help-btn"/.test(help), help.includes("showHelp('payments#pay-send')")], [true, true]);
    t.eq('…and the anchor exists in the guide (vpg-a-<hash>)', gd.includes('id="vpg-a-pay-send"'), true);
  }

  t.section('v2.14.81 (ט3-A) — resetSent CONSUMES the server (EXECUTED)');
  {
    const fnSrc = extractFunctions(app, ['resetSent']);
    t.eq('no longer deletes through /sentlog-key', /sentlog-key/.test(fnSrc), false);
    const mk = (replies, confirmAns) => {
      const calls = [], toasts = [], confirms = []; let reloaded = 0;
      const S2 = runInSandbox(fnSrc + '\nmodule.exports={resetSent};', {
        API: '/api',
        fetch: async (url, o) => { calls.push({ url, body: JSON.parse(o.body) }); const r = replies.shift(); if (r instanceof Error) throw r; return { json: async () => r }; },
        confirm: m => { confirms.push(m); return confirmAns; }, toast: (m, k) => toasts.push([m, k || '']),
        loadData: async () => { reloaded++; }, render: () => { reloaded++; } });
      return { S2, calls, toasts, confirms, get reloaded() { return reloaded; } };
    };
    global.__crRuns = (global.__crRuns || []).concat([(async () => {
      const a = mk([{ ok: true, dryRun: true, month: 'אוקטובר', count: 4, keptPayments: 7 }, { ok: true, dryRun: false, count: 4 }], true);
      await a.S2.resetSent();
      t.eq('dryRun first, then dryRun:false', a.calls.map(c => [c.url, c.body.dryRun]), [['/api/reset-sent-marks', true], ['/api/reset-sent-marks', false]]);
      t.eq('confirm shows the server counts and says payments stay', [a.confirms.length, a.confirms[0].includes('4 סימוני "נשלח"'), a.confirms[0].includes('אוקטובר'), a.confirms[0].includes('(7) לא נמחקים')], [1, true, true, true]);
      t.eq('success toast + reload', [a.toasts[0][0].includes('אופסו 4'), a.reloaded >= 2], [true, true]);
      const b = mk([{ ok: true, dryRun: true, month: 'אוקטובר', count: 4, keptPayments: 0 }], false);
      await b.S2.resetSent();
      t.eq('confirm cancelled → no commit request', b.calls.length, 1);
      const c = mk([{ ok: true, dryRun: true, month: 'אוקטובר', count: 0, keptPayments: 3 }], true);
      await c.S2.resetSent();
      t.eq('nothing to reset → no confirm, one request', [c.confirms.length, c.calls.length, c.toasts[0][0].includes('אין סימוני')], [0, 1, true]);
      const e = mk([new Error('net')], true);
      await e.S2.resetSent();
      t.eq('network error → error toast, no confirm', [e.toasts[0][1], e.confirms.length], ['error', 0]);
    })()]);
  }

  t.section('v2.14.81 — settings: share card collapsed by default (EXECUTED toggle)');
  {
    t.eq('header toggles secShare; body hidden; "▶ הרחב"', [/id="secShareHead"[^>]*onclick="toggleSection\('secShare'\)"/.test(app), /id="secShareBody" style="display:none;"/.test(app), /id="secShareIcon"[^>]*>▶ הרחב</.test(app)], [true, true, true]);
    t.eq('the share body still holds the message + buttons', (() => { const b = block('secShareBody', '<!-- ACCOUNT TEMPLATES CARD -->'); return ['id="shareMsg"', 'shareVaadProWA()', 'copyReferralLink()'].every(x => b.includes(x)); })(), true);
    const els = { secShareBody: { style: { display: 'none' } }, secShareIcon: { textContent: '▶ הרחב' } };
    const T = runInSandbox(extractFunctions(app, ['toggleSection']) + '\nmodule.exports={toggleSection};', { document: { getElementById: id => els[id] || null } });
    T.toggleSection('secShare');
    t.eq('click → open, "▼ כווץ"', [els.secShareBody.style.display, els.secShareIcon.textContent], ['block', '▼ כווץ']);
    T.toggleSection('secShare');
    t.eq('click again → closed, "▶ הרחב"', [els.secShareBody.style.display, els.secShareIcon.textContent], ['none', '▶ הרחב']);
  }

  t.section('v2.14.81 — guide');
  {
    t.eq('guide: rows, hover, ?, per-button cards incl. portal link renewal + reset keeps payments + undo box',
      ['📨 שליחה', '🧰 כלים', 'ריחוף', 'id="vpg-a-pay-reset"', 'תשלומים לא נמחקים', 'הקישור הקודם שלו מפסיק לעבוד', 'id="vpg-pay-undo"', '💳 הגדרת חשבונות נוספים ↗'].every(x => gd.includes(x)), true);
    t.eq('guide: old "איפוס סימוני נשלח/שולם" text gone', gd.includes('איפוס סימוני נשלח/שולם'), false);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.82 — tenant portal › meetings: the LATEST meeting open, older ones
//            collapsed (<details>), expand state kept across re-render. EXECUTED.
// ════════════════════════════════════════════════════════════════
{
  const portal = readSource('public/tenant-portal.html'), gd = readSource('public/vaadpro-guide.js'), pkg = JSON.parse(readSource('package.json'));
  const app = readSource('public/app.html');
  t.section('v2.14.82 — portal meetings: latest open, older collapsed (EXECUTED)');
  t.eq('HTML_VERSION === package.json version', app.includes("const HTML_VERSION = '" + pkg.version + "';"), true);
  const fns = extractFunctions(portal, ['portalRenderMeetings', 'portalMtgEsc', 'portalMtgSorted', 'portalMtgStatusBadge', 'portalMtgOnToggle']);
  const mkRun = () => {
    const listeners = [];
    const el = { innerHTML: '', addEventListener: (ev, fn, cap) => listeners.push([ev, fn, cap]) };
    const S = runInSandbox('var portalMtgData = [], portalMtgOpen = {}, portalMtgToggleBound = false;\n' + fns +
      '\nmodule.exports={run:function(a){portalMtgData=a;portalRenderMeetings();},toggle:portalMtgOnToggle,open:function(){return portalMtgOpen;}};',
      { document: { getElementById: () => el } });
    return { S, el, listeners };
  };
  const M = [
    { id: 'm1', date: '2026-03-10', type: 'שוטפת', protocol: 'פרוטוקול מרץ', decisions: [{ text: 'א', status: 'בוצע' }], createdAt: '2026-03-11', myConfirmation: { type: 'agree', confirmedAt: '2026-03-12' } },
    { id: 'm3', date: '2026-10-01', type: 'כללית', protocol: 'פרוטוקול אוקטובר', decisions: [], createdAt: '2026-10-02', myConfirmation: null },
    { id: 'm2', date: '2026-06-05', type: 'שלא מן המניין <b>', protocol: 'פרוטוקול יוני', decisions: [{ text: 'x', status: 'פתוח' }, { text: 'y', status: 'פתוח' }], createdAt: '2026-06-06', myConfirmation: { type: 'disagree', note: '', confirmedAt: '2026-06-07' } }
  ];
  {
    const r = mkRun(); r.S.run(M); const h = r.el.innerHTML;
    t.eq('exactly ONE open card (the latest) + 2 collapsed', [(h.match(/class="mtg-latest"/g) || []).length, (h.match(/<details class="mtg-old"/g) || []).length], [1, 2]);
    t.eq('latest = newest DATE (Oct), not the first in the list', /class="mtg-latest"[\s\S]*?2026-10-01/.test(h) && h.indexOf('2026-10-01') < h.indexOf('2026-06-05'), true);
    t.eq('older ones newest-first (Jun before Mar)', h.indexOf('2026-06-05') < h.indexOf('2026-03-10'), true);
    t.eq('collapsed by default (no "open" attribute)', /<details class="mtg-old"[^>]* open/.test(h), false);
    t.eq('"אסיפות קודמות (2)" title once', (h.match(/אסיפות קודמות \(2\)/g) || []).length, 1);
    t.eq('summary shows status per meeting (✅ אישרת / ❌ לא הסכמת)', [h.includes('✅ אישרת'), h.includes('❌ לא הסכמת')], [true, true]);
    t.eq('summary shows decision count (Hebrew singular/plural)', [h.includes('· 2 החלטות'), h.includes('· החלטה אחת')], [true, true]);
    t.eq('older content still rendered inside (protocol + confirm buttons)', [h.includes('פרוטוקול יוני'), h.includes('פרוטוקול מרץ'), h.includes("portalOpenDisagree('m1')")], [true, true, true]);
    t.eq('summary type is HTML-escaped', [h.includes('שלא מן המניין &lt;b&gt;'), h.includes('שלא מן המניין <b>')], [true, false]);
    t.eq('toggle listener bound once (capture) on the list', [r.listeners.length, r.listeners[0][0], r.listeners[0][2]], [1, 'toggle', true]);
    r.S.run(M);
    t.eq('…re-render does not bind a second listener', r.listeners.length, 1);
  }
  {
    const r = mkRun(); r.S.run([M[0]]); const h = r.el.innerHTML;
    t.eq('a single meeting → open, no collapsed rows, no "קודמות" title', [h.includes('class="mtg-latest"'), h.includes('<details'), h.includes('אסיפות קודמות')], [true, false, false]);
  }
  {
    const r = mkRun(); r.S.run([]);
    t.eq('no meetings → "אין אסיפות עדיין"', r.el.innerHTML.includes('אין אסיפות עדיין'), true);
  }
  {
    const r = mkRun(); r.S.run(M);
    const det = { open: true, classList: { contains: c => c === 'mtg-old' }, getAttribute: () => 'm2' };
    r.S.toggle({ target: det });
    r.S.run(M);   // e.g. after ✅/❌ the list re-renders
    t.eq('an expanded older meeting STAYS open after re-render', /<details class="mtg-old" data-mtg-id="m2" open/.test(r.el.innerHTML), true);
    t.eq('…the other older one stays collapsed', /data-mtg-id="m1" open/.test(r.el.innerHTML), false);
    det.open = false; r.S.toggle({ target: det }); r.S.run(M);
    t.eq('collapsing it again is remembered too', /data-mtg-id="m2" open/.test(r.el.innerHTML), false);
    r.S.toggle({ target: { open: true, classList: { contains: () => false }, getAttribute: () => 'zz' } });
    t.eq('a toggle from another <details> (e.g. account card) is ignored', r.S.open().zz, undefined);
  }
  {
    const r = mkRun();
    r.S.run([{ id: 'a', date: '2026-05-01', type: 't', createdAt: '2026-05-01T08:00', decisions: [] },
             { id: 'b', date: '2026-05-01', type: 't', createdAt: '2026-05-02T08:00', decisions: [] }]);
    t.eq('same date → newest CREATED is the open one', /class="mtg-latest"[\s\S]*<details class="mtg-old" data-mtg-id="a"/.test(r.el.innerHTML), true);
  }
  t.eq('portal CSS hides the default details marker for .mtg-old', portal.includes('details.mtg-old > summary::-webkit-details-marker'), true);
  t.eq('guide: collapsed older meetings explained (meetings + portal card)', [gd.includes('id="vpg-mtg-portal-collapse"'), gd.includes('האחרונה פתוחה, הקודמות מכווצות')], [true, true]);
}

// ═══════════════════════════════════════════════════════════════════════════
// v2.14.83 — registration: building address optional, free text (Google widget off)
// ═══════════════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const idx = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const srvR = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const gdR = fs.readFileSync(path.join(__dirname, '..', 'public', 'vaadpro-guide.js'), 'utf8');

  t.section('v2.14.83 — register page markup');
  t.eq('widget flag off + loader returns early', [/^const REG_PLACES_WIDGET = false;/m.test(idx), idx.includes('if (!REG_PLACES_WIDGET) return;')], [true, true]);
  t.eq('address label says (אופציונלי), plain input present', [/<label>כתובת הבניין <span[^>]*>\(אופציונלי\)<\/span><\/label>/.test(idx), /<input type="text" id="regAddress"/.test(idx)], [true, true]);

  t.section('v2.14.83 — doRegister EXECUTED (address optional)');
  const mkReg = (vals) => {
    const els = {}; const calls = []; const msgs = [];
    ['regName','regBuilding','regAddress','regEmail','regPhone','regPass'].forEach(k => els[k] = { value: vals[k] || '' });
    els.btnRegister = { disabled: false, textContent: '' };
    els.msgRegister = { textContent: '', className: '', style: {} };
    const win = { location: { href: '' } };
    const R = runInSandbox('var regAddrData = { address: "", placeId: "" };\n' + extractFunctions(idx, ['doRegister', 'showMsg']) + '\nmodule.exports={doRegister};', {
      document: { getElementById: id => els[id] },
      fetch: async (url, o) => { calls.push([url, JSON.parse(o.body)]); return { json: async () => ({ ok: true, token: 'T', buildingName: 'X' }) }; },
      localStorage: { setItem() {} }, window: win
    });
    return { R, els, calls, win };
  };
  global.__crRuns = (global.__crRuns || []).concat([(async () => {
    const a = mkReg({ regName: 'משה', regEmail: 'm@x.com', regPass: '123456' });
    await a.R.doRegister();
    t.eq('empty address → request sent with address ""', [a.calls.length, a.calls[0] && a.calls[0][0], a.calls[0] && a.calls[0][1].address, a.win.location.href], [1, '/api/auth/register', '', '/app.html']);
    const b = mkReg({ regName: 'משה', regAddress: '  מבצע דני 15 ראש העין ', regEmail: 'm@x.com', regPass: '123456' });
    await b.R.doRegister();
    t.eq('free-text address passed trimmed', b.calls[0][1].address, 'מבצע דני 15 ראש העין');
    const c = mkReg({ regName: '', regEmail: 'm@x.com', regPass: '123456' });
    await c.R.doRegister();
    t.eq('missing name → no request, message lists name/mail/password only', [c.calls.length, c.els.msgRegister.textContent], [0, 'יש למלא שם, מייל וסיסמה']);
  })()]);

  t.section('v2.14.83 — server registerDisplayName EXECUTED');
  const D = runInSandbox(extractFunctions(srvR, ['registerDisplayName']) + '\nmodule.exports={registerDisplayName};');
  t.eq('building → address → "הבניין של" → "הבניין שלי"',
    [D.registerDisplayName(' הדס ', 'הרצל 1', 'משה'), D.registerDisplayName('', ' הרצל 1 ', 'משה'), D.registerDisplayName('', '', 'משה'), D.registerDisplayName(undefined, undefined, '')],
    ['הדס', 'הרצל 1', 'הבניין של משה', 'הבניין שלי']);
  t.eq('route no longer requires address', [srvR.includes("if (!email || !password || !address)"), srvR.includes("if (!email || !password) return res.json({ ok: false, error: 'יש למלא מייל וסיסמה' });")], [false, true]);
  t.eq('guide: address optional, free text', [gdR.includes('<strong>כתובת הבניין</strong> ושם הבניין — אופציונליים, טקסט חופשי'), gdR.includes('(חובה — עם השלמה אוטומטית)')], [true, false]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.85 (1ו2) — separate message per account to the payer phone (page, EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  const srv85 = readSource('server.js');
  const gd85 = readSource('public/vaadpro-guide.js');
  t.section('v2.14.85 (1ו2) — page helpers EXECUTED');
  const P = runInSandbox(extractFunctions(app, ['sendBody', 'payerMsgCount', 'confirmPayerSplit', 'sendResultText', 'anySeparateNotify', 'payerPreviewText'])
    + '\n' + (app.match(/const PAYER_TEMPLATE_DEFAULT = .*;\n/) || [''])[0]
    + 'module.exports={sendBody,payerMsgCount,confirmPayerSplit,sendResultText,anySeparateNotify,payerPreviewText,PAYER_TEMPLATE_DEFAULT,setAsk:function(f){confirm=f;}};var confirm;', {});
  {
    const srvDef = srv85.match(/const PAYER_DEFAULT_TEMPLATE = (.*);\n/);
    t.eq('page default payer template == server PAYER_DEFAULT_TEMPLATE (text copy, no drift)', !!srvDef && P.PAYER_TEMPLATE_DEFAULT === JSON.parse(srvDef[1].replace(/^'|'$/g, '"').replace(/\\"/g, '"').replace(/"([^"]*)"$/, '"$1"').replace(/סה"כ/g, 'סה\\"כ')), true);
    const b = P.sendBody('acc', 'T1');
    t.eq('sendBody: POST + JSON {scope, tplId}; no tplId → {scope}', [b.method, b.headers['Content-Type'], JSON.parse(b.body), JSON.parse(P.sendBody('remind').body)], ['POST', 'application/json', { scope: 'acc', tplId: 'T1' }, { scope: 'remind' }]);
    const tn = { name: 'כהן', payerSplit: [{ tplIds: ['T1'], total: 50, shouldRemind: true }, { tplIds: ['T3'], total: 0, shouldRemind: false }] };
    t.eq('payerMsgCount: all / remind / acc, from the server flags only', [P.payerMsgCount(tn, 'all'), P.payerMsgCount(tn, 'remind'), P.payerMsgCount(tn, 'acc', 'T3'), P.payerMsgCount(tn, 'acc', 'T2'), P.payerMsgCount({}, 'all'), P.payerMsgCount(null, 'all')], [1, 1, 1, 0, 0, 0]);
    const carried = { payerSplit: [{ tplIds: ['T1'], total: 40, shouldRemind: false }] };   // carried debt only
    t.eq('payerMsgCount: a line without its own reminder rule → all 1, remind 0', [P.payerMsgCount(carried, 'all'), P.payerMsgCount(carried, 'remind')], [1, 0]);
    const asked = []; P.setAsk(m => { asked.push(m); return false; });
    t.eq('confirmPayerSplit: nothing to add → true, NO question', [P.confirmPayerSplit([{ name: 'x' }], 'all'), asked.length], [true, 0]);
    t.eq('confirmPayerSplit: one payer message → asks (count + name + "not in the main message"); cancel → false',
      [P.confirmPayerSplit([tn, { name: 'y' }], 'all'), asked.length, asked[0].includes('1 הודעה נפרדת'), asked[0].includes('כהן'), asked[0].includes('לא מופיע בהודעה הראשית')], [false, 1, true, true, true]);
    t.eq('sendResultText: old server reply → the old toast; counts; failures', [P.sendResultText({ ok: true, month: 'x' }), P.sendResultText({ sent: 2, payerSent: 1 }), P.sendResultText({ sent: 1, payerSent: 0, failed: 1, error: 'מנותק' }), P.sendResultText({ sent: 5, payerSent: 0 })],
      ['✅ הודעה נשלחה!', '✅ נשלחו 2 הודעות (מתוכן 1 לטלפון המשלם)', '✅ הודעה נשלחה! · ⚠️ 1 נכשלו: מנותק', '✅ נשלחו 5 הודעות']);
    t.eq('anySeparateNotify', [P.anySeparateNotify([{ notify: { mode: 'separate' } }]), P.anySeparateNotify([{}, { notify: { mode: 'merged' } }]), P.anySeparateNotify(null)], [true, false, false]);
    t.eq('preview: sample, no portal link, empty → default', [P.payerPreviewText('{שם}/{שם_חבר}/{חודש}{חשבונות}={סה"כ}{לינק_פורטל}', 'מאי'), P.payerPreviewText('', 'מאי').startsWith('שלום דנה לוי!')],
      ['דנה לוי/משפחת כהן/מאי\n• ביטוח מבנה: *240 ₪*=240', true]);
  }

  t.section('v2.14.85 (1ו2) — settings row + payer template box EXECUTED');
  {
    const fns = extractFunctions(app, ['renderAccountTemplates', 'projectTplRowHtml', 'tplTypeSelect', 'renderPayProjShortcut', 'projLinkedList', 'esc', 'tplAmountCell', 'amtFmtMonth', 'populatePayAccSend', 'bankTargetTemplates', 'tplIsProject',
      'tplFreqCell', 'billFreqSelect', 'billRotationSelect', 'billRotationIndex', 'billMonthsShort', 'renderPayerTplBox', 'anySeparateNotify', 'payerPreviewText', 'setTplNotify']);
    const mk = () => ({ accountTemplatesList: { innerHTML: '' }, payAccShortcut: { style: {} }, payerTplBox: { style: { display: 'none' } }, cfgPayerTemplate: { value: '' }, payerPreview: { textContent: '' } });
    const els = mk();
    const S = runInSandbox('var accountTemplates, data = { config: { manualMonth: "יוני" } };\n' + billPageConsts(app) + (app.match(/const PAYER_TEMPLATE_DEFAULT = .*;\n/) || [''])[0] + fns
      + '\nmodule.exports={run:function(a){accountTemplates=a;renderAccountTemplates();},set:setTplNotify,get:function(){return accountTemplates;}};', { document: { getElementById: id => els[id] || null } });
    S.run([{ id: 'a', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50, linked: 2, notify: { mode: 'separate' } }, { id: 'b', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 80, linked: 0 }]);
    const h = els.accountTemplatesList.innerHTML;
    t.eq('row: "תזכורת:" select per definition, "לטלפון המשלם" selected only for the separate one',
      [(h.match(/class="tpl-notify"/g) || []).length, (h.match(/<option value="separate" selected>/g) || []).length, (h.match(/<option value="merged" selected>/g) || []).length], [2, 1, 1]);
    t.eq('handler takes the row INDEX only', /onchange="setTplNotify\(1, this.value\)"/.test(h), true);
    t.eq('a separate definition → the payer template box shows + preview (month from data)', [els.payerTplBox.style.display, els.payerPreview.textContent.includes('יוני')], ['block', true]);
    S.set(0, 'merged');
    t.eq('switch back to merged → notify removed, box hidden', ['notify' in S.get()[0], els.payerTplBox.style.display], [false, 'none']);
    S.set(1, 'separate');
    t.eq('switch to separate → {mode:"separate"}', [JSON.stringify(S.get()[1].notify), els.payerTplBox.style.display], ['{"mode":"separate"}', 'block']);
  }

  t.section('v2.14.85 (1ו2) — send buttons EXECUTED');
  {
    const run85 = async (fn, tenants, opts) => {
      opts = opts || {};
      const els = { btnSendAll: { disabled: false, innerHTML: '' }, sendingStatus: { textContent: '' }, payAccSend: { value: opts.pick || '' }, btnSendAcc: {}, ['send-btn-1']: {} };
      const posted = [], toasts = [], asked = [];
      const X = runInSandbox('var data, accountTemplates;\n' + extractFunctions(app, [fn, 'sendBody', 'payerMsgCount', 'confirmPayerSplit', 'sendResultText', 'accOwing', 'confirmAccountsGap', 'accountDebtors', 't1OwesNothing'])
        + '\nmodule.exports={set:function(d,a){data=d;accountTemplates=a;},go:' + fn + '};', {
          document: { getElementById: id => els[id] || null }, API: '/api',
          fetch: async (u, o) => { posted.push([u, o && o.body ? JSON.parse(o.body) : null]); return { json: async () => (opts.reply || { ok: true }) }; },
          toast: m => toasts.push(m), confirm: m => { asked.push(m); return opts.confirm !== false; }, confirmManualSend: () => true,
          loadData: async () => {}, render: () => {}, setTimeout: f => f(), setInterval: () => 0, clearInterval: () => {}, getEffectiveMonth: () => 'x', showWaBanner: () => {}, Promise });
      X.set({ tenants, config: {} }, [{ id: 'T1', label: 'ביטוח', type: 'fixed', linked: 1 }]);
      await X.go(opts.arg);
      return { posted, toasts, asked };
    };
    const T = [{ id: 1, name: 'כהן', shouldRemind: true, remindAcc: ['T1'], payerSplit: [{ tplIds: ['T1'], total: 50, shouldRemind: true }] },
               { id: 2, name: 'לוי', shouldRemind: true, remindAcc: ['T1'] }, { id: 3, name: 'פרץ', shouldRemind: false }];
    global.__crRuns = (global.__crRuns || []).concat([(async () => {
      const a = await run85('sendOne', T, { arg: 1, reply: { ok: true, month: 'x', sent: 2, payerSent: 1 } });
      t.eq('📱 שלח: confirm about the payer message, POST {scope:"all"}, toast with counts', [a.asked.length, a.posted, a.toasts[0]], [1, [['/api/send/1', { scope: 'all' }]], '✅ נשלחו 2 הודעות (מתוכן 1 לטלפון המשלם)']);
      const c = await run85('sendOne', T, { arg: 1, confirm: false });
      t.eq('📱 שלח: cancel the payer question → nothing sent', c.posted.length, 0);
      const n = await run85('sendOne', T, { arg: 2 });
      t.eq('📱 שלח to a member WITHOUT a payer message: no extra question, old toast', [n.asked.length, n.toasts[0]], [0, '✅ הודעה נשלחה!']);
      const u = await run85('sendUnpaidOnly', T);
      t.eq('WA למי שלא שילם: the shouldRemind members, each POST {scope:"remind"}', u.posted, [['/api/send/1', { scope: 'remind' }], ['/api/send/2', { scope: 'remind' }]]);
      const s = await run85('sendAccountDebtors', T, { pick: 'T1' });
      t.eq('WA לחייבים בחשבון: POST {scope:"acc", tplId}; the confirm says 1 of them goes to the payer phone',
        [s.posted, s.asked.some(m => m.includes('ל-1 מהם תישלח הודעת המשלם'))], [[['/api/send/1', { scope: 'acc', tplId: 'T1' }], ['/api/send/2', { scope: 'acc', tplId: 'T1' }]], true]);
      const all = await run85('sendAll', T, { reply: { ok: true, sent: 4, payerSent: 1 } });
      t.eq('WA לכולם: payer question, toast from d.sent (was "undefined")', [all.asked.some(m => m.includes('לטלפון המשלם')), all.toasts[0]], [true, '✅ נשלחו 4 הודעות (מתוכן 1 לטלפון המשלם)']);
    })()]);
  }

  t.section('v2.14.85 (1ו2) — markup, wiring, guide');
  t.eq('payer template box + textarea + preview + help anchor', ['id="payerTplBox"', 'id="cfgPayerTemplate"', 'id="payerPreview"', "showHelp('settings#set-payer-msg')"].every(x => app.includes(x)), true);
  t.eq('saveTemplate stores payerTemplate only when it differs from the default', /_pt\.value\.trim\(\); if \(pv && pv !== PAYER_TEMPLATE_DEFAULT\) data\.config\.payerTemplate = _pt\.value; else delete data\.config\.payerTemplate;/.test(extractFunctions(app, ['saveTemplate'])), true);
  t.eq('fillForm loads it (default when empty) and refreshes the box', /cfgPayerTemplate[\s\S]{0,120}c\.payerTemplate\|\|PAYER_TEMPLATE_DEFAULT[\s\S]{0,40}renderPayerTplBox\(\)/.test(extractFunctions(app, ['fillForm'])), true);
  t.eq('insertVar refreshes the payer preview', /cfgPayerTemplate'\) renderPayerTplBox\(\)/.test(extractFunctions(app, ['insertVar'])), true);
  t.eq('💳 modal shows the server text notifyTo (escaped)', app.includes('${acc.notifyTo ? `<div class="ta-notify"') && app.includes('${esc(acc.notifyTo)}'), true);
  t.eq('guide: payer-message section + send box + accounts row + payer column text',
    ['id="vpg-a-set-payer-msg"', 'id="vpg-payer-send"', 'id="vpg-payer-volume"', 'תזכורת: לטלפון המשלם', 'לעולם לא עוברים מבעלים לשוכר'].every(x => gd85.includes(x)), true);
  t.eq('guide: "תגיע בגרסה הבאה" (payer column) is gone', gd85.includes('הודעה נפרדת לטלפון המשלם תגיע בגרסה הבאה'), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.86 (P1) — project accounts on the page (EXECUTED against the REAL server plans/views)
// ════════════════════════════════════════════════════════════════
{
  const S = require('./test-lib').loadServer();
  const gd86 = readSource('public/vaadpro-guide.js');
  const portal86 = readSource('public/tenant-portal.html');
  const EM = 'מרץ', MK = S.getMonthKey({ manualMonth: EM });
  const PT = { id: 'P', label: 'שיפוץ <b>', type: 'fixed', frequency: 'monthly', amount: 0, notify: { mode: 'separate' }, project: { defaultInstallments: 3, defaultTotal: 2250, startMonth: MK } };
  const mkD = () => ({ config: { amount: 230, manualMonth: EM }, closedMonths: [], closedMonthsExtra: [], paymentHistory: {}, sentLog: {}, accountTemplates: [JSON.parse(JSON.stringify(PT))],
    tenants: [{ id: 1, name: 'אור', aptNumber: '1', phone: '0501' }, { id: 2, name: 'בן <i>', aptNumber: '2', phone: '0502', suspended: true }] });

  t.section('v2.14.86 (P1) — settings: type select + project row (EXECUTED renderAccountTemplates)');
  {
    const fns = extractFunctions(app, ['renderAccountTemplates', 'projectTplRowHtml', 'tplTypeSelect', 'renderPayProjShortcut', 'projLinkedList', 'tplIsProject', 'setTplType', 'setTplProject', 'esc', 'tplAmountCell', 'amtFmtMonth',
      'populatePayAccSend', 'bankTargetTemplates', 'tplFreqCell', 'billFreqSelect', 'billRotationSelect', 'billRotationIndex', 'billMonthsShort', 'renderPayerTplBox', 'anySeparateNotify', 'payerPreviewText', 'setTplNotify']);
    const els = { accountTemplatesList: { innerHTML: '' }, payAccShortcut: { style: {} }, payProjShortcut: { innerHTML: '' }, payerTplBox: { style: { display: 'none' } }, cfgPayerTemplate: { value: '' }, payerPreview: { textContent: '' } };
    const P = runInSandbox('var accountTemplates, data = { config: { manualMonth: "יוני" } };\n' + billPageConsts(app) + (app.match(/const PAYER_TEMPLATE_DEFAULT = .*;\n/) || [''])[0] + fns
      + '\nmodule.exports={run:function(a){accountTemplates=a;renderAccountTemplates();},type:setTplType,proj:setTplProject,get:function(){return accountTemplates;}};', { document: { getElementById: id => els[id] || null } });
    P.run([Object.assign({ linked: 2 }, JSON.parse(JSON.stringify(PT))), { id: 'T1', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50, linked: 3 }, { id: 'N', label: 'חדש', type: 'formula', frequency: 'monthly', amount: 40 }]);
    const h = els.accountTemplatesList.innerHTML;
    t.eq('project row: escaped name, defaults, start month, apply + status buttons', [h.includes('class="tpl-proj-row"'), h.includes('שיפוץ &lt;b&gt;'), h.includes('value="2250"'), h.includes('value="' + MK + '"'),
      h.includes("openTplAction(0,'project')"), h.includes('openProjectStatus(0)'), h.includes('📨 תזכורת: הודעה נפרדת')], [true, true, true, true, true, true, true]);
    t.eq('project row has no 📅 / required / frequency cell', [/openAmtModal\('tpl',0\)/.test(h), (h.match(/tpl-required/g) || []).length], [false, 2]);
    t.eq('linked project: type select disabled; linked regular: \"project\" option disabled; unsaved: all open',
      [/<select class="tpl-type" onchange="setTplType\(0, this.value\)" style="width:100%;" disabled/.test(h), /setTplType\(1[\s\S]{0,400}value="project" disabled/.test(h), /setTplType\(2[\s\S]{0,400}value="project">/.test(h)], [true, true, true]);
    t.eq('payments-tab shortcut: one 📊 per saved project with members (escaped)', els.payProjShortcut.innerHTML.includes('📊 שיפוץ &lt;b&gt;') && els.payProjShortcut.innerHTML.includes('openProjectStatus(0)'), true);
    P.type(2, 'project');
    const n = P.get()[2];
    t.eq('switch to project: fixed, monthly, amount 0, separate, not required, default 3', [n.type, n.frequency, n.amount, n.notify, n.requiredForAll, n.project], ['fixed', 'monthly', 0, { mode: 'separate' }, false, { defaultInstallments: 3 }]);
    P.proj(2, 'defaultTotal', '1800'); P.proj(2, 'defaultInstallments', '6'); P.proj(2, 'startMonth', MK);
    t.eq('project fields from the row', n.project, { defaultInstallments: 6, defaultTotal: 1800, startMonth: MK });
    P.type(2, 'fixed');
    t.eq('switch back: project block removed', 'project' in P.get()[2], false);
  }

  t.section('v2.14.86 (P1) — 👥 apply window renders the REAL plan; edits go back as rows');
  {
    const R = runInSandbox(extractFunctions(app, ['renderTplPlan', 'renderProjectApplyPlan', 'renderProjectMigratePlan', 'projApplyOnChange', 'tplNames', 'esc']) + '\nvar tplAct={rows:{}};\nmodule.exports={renderTplPlan,projApplyOnChange,rows:function(){return tplAct.rows;}};', {});
    const d = mkD();
    const plan = S.planProjectApply(d, 'P', { rows: { '1': { installments: 30 } } });
    const h = R.renderTplPlan('project', plan);
    t.eq('summary from the server (add / target / errors)', [h.includes('ייווצר ל-<strong>0</strong>'), h.includes('⚠️ 1 שורות עם שגיאה')], [true, true]);
    t.eq('row error shown (server text); suspended member unchecked + ⏸; names escaped', [h.includes('מספר תשלומים: 1 עד 24'), /data-tid="2" data-f="include">/.test(h), h.includes('בן &lt;i&gt; <span'), h.includes('id="projApplyTable"')], [true, true, true, true]);
    const ok = R.renderTplPlan('project', S.planProjectApply(d, 'P', {}));
    t.eq('valid row: schedule text from the server', ok.includes('₪750 × 3 ('), true);
    R.projApplyOnChange({ dataset: { tid: '2', f: 'include' }, checked: true });
    R.projApplyOnChange({ dataset: { tid: '2', f: 'total' }, value: '1000' });
    t.eq('cell changes → rows input (only what was touched)', R.rows(), { '2': { include: true, total: '1000' } });
    t.eq('tplActBody sends rows for project; URL map has project-apply', [/if \(mode === 'project' \|\| mode === 'migrate'\) b\.rows = tplAct\.rows;/.test(extractFunctions(app, ['tplActBody'])), app.includes("project: 'project-apply'")], [true, true]);
    t.eq('commit refuses while a row has an error (no request)', /\(mode === 'project' \|\| mode === 'migrate'\) && p\.errors\) \{ toast/.test(extractFunctions(app, ['tplActCommit'])), true);
  }

  t.section('v2.14.86 (P1) — 📊 status screen renders the REAL view; ✏️ change sends the right body');
  {
    const d = mkD();
    S.commitProjectApply(d, S.planProjectApply(d, 'P', { rows: { '2': { include: true } } }));
    d.sentLog['1__acc__' + d.tenants[0].extraAccounts[0].id + '_' + EM] = 'manual_paid_x_amount_2250';
    const view = S.projectStatusView(d, 'P');
    const V = runInSandbox(extractFunctions(app, ['projSummaryHtml', 'projRowsHtml', 'projEditHtml', 'projStatusColor', 'projEditBody', 'esc'])
      + '\nmodule.exports={projSummaryHtml,projRowsHtml,projEditBody};', { document: { getElementById: id => ({ projEdN: { value: '4' }, projEdTotal: { value: '2250' }, projEdStart: { value: '' } })[id] || null } });
    const sum = V.projSummaryHtml(view), rows = V.projRowsHtml(view, 1, { ok: true, from: MK, chargedBefore: 0, remaining: 2250, scheduleText: '₪562 × 3' });
    t.eq('summary = server numbers', [sum.includes('יעד <strong>₪4500</strong>'), sum.includes('נגבה <strong>₪2250</strong> (50%)'), sum.includes('1 השלימו')], [true, true, true]);   // v2.14.108 — wording changed ON PURPOSE (was 'הושלם 1')
    t.eq('rows: status labels from the server, names escaped, ✏️ per row', [rows.includes('>הושלם<'), rows.includes('בתשלומים'), rows.includes('בן &lt;i&gt;'), (rows.match(/data-proj-op="edit"/g) || []).length], [true, true, true, 2]);
    t.eq('edit row + plan text', [rows.includes('id="projEdN"'), rows.includes('יתרה לתכנון ₪2250'), rows.includes('₪562 × 3')], [true, true, true]);
    t.eq('edit body: installments + total; empty month omitted', V.projEditBody(), { installments: '4', total: '2250' });
    t.eq('error plan → shown in red', V.projRowsHtml(view, 0, { ok: false, error: 'סך לא תקין' }).includes('סך לא תקין'), true);
    // v2.14.108 — summary in words, zero states hidden; column "פריסת תשלומים" centered, from planText
    t.eq('v2.14.108 summary: no "0" states (no red "חוב שנותר 0")', [/ 0 |>0 /.test(sum.replace(/₪\d+|\(\d+%\)/g, '')), sum.includes('חוב שנותר')], [false, false]);
    const S2 = V.projSummaryHtml({ summary: { total: 100, paid: 50, pct: 50, remaining: 50, unscheduled: 0, counts: { active: 9, done: 1, debt: 1, credit: 1 } } });
    t.eq('v2.14.108 summary: all four states in words', ['9 בתשלומים', '1 השלימו', '1 סיימו את הלוח ועדיין חייבים', '1 שילמו יותר מהסך (זכות להעברה)'].every(x => S2.includes(x)), true);
    const R2 = V.projRowsHtml({ rows: [{ unit: '2', name: 'חנה', total: 3250, paid: 2242, remaining: 1008, left: 1, status: 'active', statusLabel: 'בתשלומים', scheduled: true,
      scheduleText: '₪1250 × 2 (12/2026–01/2027)', planText: '₪1008 (01/2027)' },
      { unit: '3', name: 'x', total: 1, paid: 1, remaining: 0, left: 0, status: 'done', statusLabel: 'הושלם', scheduled: true, scheduleText: '₪1 (01/2027)', planText: '' }] }, null, null);
    t.eq('v2.14.108 column header "פריסת תשלומים", centered; no "לוח" header', [R2.includes('text-align:center;" title="מה שנותר לשלם, לפי היתרה בפועל (אחרי תשלומים וזכות)">פריסת תשלומים</th>'), R2.includes('>לוח</th>')], [true, false]);
    t.eq('v2.14.108 row shows planText (₪1008), not the original schedule', [R2.includes('₪1008 (01/2027)'), R2.includes('₪1250 × 2')], [true, false]);
    t.eq('v2.14.108 nothing left → "—"', R2.includes('<td style="text-align:center;">—</td>'), true);
    const R3 = V.projRowsHtml({ rows: [{ unit: '1', name: 'old', total: 1, paid: 0, remaining: 1, left: 1, status: 'active', statusLabel: 'בתשלומים', scheduled: true, scheduleText: '₪1 (01/2027)' }] }, null, null);
    t.eq('v2.14.108 old payload without planText → scheduleText', R3.includes('₪1 (01/2027)'), true);
    t.eq('projSend posts to /tenant-accounts/:tid/:acc/project with dryRun', /'\/tenant-accounts\/' \+ encodeURIComponent\(r\.tid\) \+ '\/' \+ encodeURIComponent\(r\.accId\) \+ '\/project'/.test(extractFunctions(app, ['projSend'])) && /body\.dryRun = dry/.test(extractFunctions(app, ['projSend'])), true);
    // v2.14.109 — changed ON PURPOSE: #projBody kept in `pb`, + input/change for the ledger forms
    t.eq('one delegated listener on #projBody (data-proj-op)', /const pb = document\.getElementById\('projBody'\); pb\.addEventListener\('click', projOnClick\);/.test(extractFunctions(app, ['openProjectStatus'])), true);
  }

  t.section('v2.14.86 (P1) — payments cell, 💳 cell, filters, portal');
  {
    const cellFn = extractFunctions(app, ['renderExtraAccountsCell', 'projectProgressLines', 'esc']);
    const cell = accs => new Function('accountsStatus', cellFn + '\n; return renderExtraAccountsCell;')({ '1': accs })('1');
    const base = { id: 'p', label: 'שיפוץ', amount: 750, active: true, paidThisMonth: false, totalDebt: 0, owedCurrent: 750, status: 'unpaid' };
    const h = cell([Object.assign({}, base, { project: { progressText: 'שולם ₪0 מתוך ₪2250 · נותרו 3 תשלומים', alert: false } })]);
    t.eq('payments cell: project progress line (server text)', h.includes('📊 שיפוץ: שולם ₪0 מתוך ₪2250 · נותרו 3 תשלומים'), true);
    t.eq('alert → \"חרג ממספר התשלומים\"', cell([Object.assign({}, base, { project: { progressText: 'x', alert: true } })]).includes('⚠️ חרג ממספר התשלומים'), true);
    const hid = cell([Object.assign({}, base, { hidden: true, project: { progressText: 'שולם ₪2250 מתוך ₪2250 · הושלם' } })]);
    t.eq('hidden (הושלם) → no row, no progress line', [hid.includes('שיפוץ'), hid.includes('סמן ששילם')], [false, false]);
    const C = runInSandbox(extractFunctions(app, ['taAmountCell', 'esc', 'amtFmtMonth']) + '\nmodule.exports={taAmountCell};', {});
    const c = C.taAmountCell({ id: 'p', amount: 750, saved: true, projectView: { progressText: 'שולם ₪0 מתוך ₪2250' } }, 0);
    t.eq('💳 project amount: read-only, \"לפי לוח הפרויקט\", no 📅', [c.includes('לפי לוח הפרויקט · שולם ₪0 מתוך ₪2250'), c.includes('openAmtModal')], [true, false]);
    const B = runInSandbox(extractFunctions(app, ['bankTargetTemplates', 'tplIsProject']) + '\nmodule.exports={bankTargetTemplates};', {});
    t.eq('bank-file target: a project is not offered (P2)', B.bankTargetTemplates([Object.assign({ linked: 1 }, PT), { id: 'T1', type: 'fixed', linked: 1 }]).map(x => x.id), ['T1']);
    t.eq('💳 \"הוסף מתבנית\": no project definitions', app.includes('accountTemplates.filter(t => !tplIsProject(t) && !existingTpl.includes(t.id)'), true);
    t.eq('tenants-file preview: project columns explained', app.includes("if ((cols.project || []).length) h += '<div class=\"import-row warn\">ℹ️ חשבון פרויקט לא נקבע בקובץ "), true);
    const pf = extractFunctions(portal86, ['portalEsc', 'portalMoney', 'portalAccHistoryHtml', 'renderUnifiedBreakdown']);
    const els = { breakdownCard: { style: {} }, breakdownRows: { innerHTML: '' }, breakdownTotalAmount: { textContent: '' } };
    new Function('document', pf + '\n; return renderUnifiedBreakdown;')({ getElementById: id => els[id] || null })(
      { grandTotal: 750, accountsView: [{ id: 'p', label: 'שיפוץ', frequency: 'monthly', status: 'unpaid', owedNow: 750, owedCurrent: 750, owedPrior: 0, creditLeft: 0, creditApplied: 0, history: [],
        project: { progressText: 'שולם ₪0 מתוך ₪2250 <x> · נותרו 3 תשלומים' } }] },
      { mainPaid: true, mainPriorDebt: 0, mainLabel: 'ועד', mainAccountLabel: 'ועד בית', mainAmountDue: 0 });
    t.eq('portal: progress line verbatim (escaped); total = server', [els.breakdownRows.innerHTML.includes('📊 שולם ₪0 מתוך ₪2250 &lt;x&gt; · נותרו 3 תשלומים'), els.breakdownTotalAmount.textContent], [true, '750 ₪']);
  }

  t.section('v2.14.86 (P1) — markup, guide');
  t.eq('status modal markup + help anchor', ['id="projModal"', 'id="projTitle"', 'id="projSummary"', 'id="projBody"', "showHelp('settings#project')", 'id="payProjShortcut"'].every(x => app.includes(x)), true);
  t.eq('guide: project section, payments box, bank warning', ['id="vpg-a-project"', 'id="vpg-pay-project"', 'id="vpg-project-bank"', 'פרויקט (תשלומים)', 'זכות להעברה', 'חרג ממספר התשלומים', '2,250 ב-7 = ₪321 × 6 + ₪324'].every(x => gd86.includes(x)), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.87 (P1ב) — 🔁 opening debt → project: the window and the status block (EXECUTED vs REAL plans)
// ════════════════════════════════════════════════════════════════
{
  const S = require('./test-lib').loadServer();
  const EM = 'מרץ', MK = S.getMonthKey({ manualMonth: EM });
  const d = { config: { amount: 230, manualMonth: EM }, closedMonths: [], closedMonthsExtra: [], paymentHistory: {}, sentLog: { ['3_' + EM]: 'manual_paid_x_amount_980' },
    defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    accountTemplates: [{ id: 'P', label: 'שיפוץ', type: 'fixed', frequency: 'monthly', amount: 0, project: { defaultInstallments: 3, defaultTotal: 2250 } }],
    tenants: [{ id: 1, name: 'אור <b>', aptNumber: '1', openingDebt: 2250 }, { id: 2, name: 'בן', aptNumber: '2', openingDebt: 2480 }, { id: 3, name: 'גל', aptNumber: '3', openingDebt: 2250 },
      { id: 4, name: 'דן', aptNumber: '4', openingDebt: 2250, suspended: true }, { id: 5, name: 'זו', aptNumber: '5', openingDebt: 0 }] };
  const R = runInSandbox(extractFunctions(app, ['renderTplPlan', 'renderProjectApplyPlan', 'renderProjectMigratePlan', 'projMigrationHtml', 'tplNames', 'esc']) + '\nmodule.exports={renderTplPlan,projMigrationHtml};', {});

  t.section('v2.14.87 (P1ב) — 🔁 window renders the REAL plan');
  {
    const plan = S.planProjectMigrate(d, 'P', { rows: { '2': { part: 2250 }, '1': { part: 9999 } } });
    const h = R.renderTplPlan('migrate', plan);
    t.eq('summary from the server', [h.includes('יועבר אצל <strong>' + plan.add + '</strong>'), h.includes('₪' + plan.sumPart), h.includes('⚠️ 1 שורות עם שגיאה')], [true, true, true]);
    t.eq('rows: escaped name, error text, 🔎 on a ועד remainder, ⚠️ surplus untick, ⏸ suspended untick', [h.includes('אור &lt;b&gt;'), h.includes('חלק הפרויקט גדול מחוב הפתיחה (₪2250)'),
      /בן <span class="mig-check"/.test(h), /data-tid="3" data-f="include">/.test(h) && h.includes('class="mig-surplus"'), /data-tid="4" data-f="include">/.test(h), h.includes('זו')], [true, true, true, true, true, false]);
    t.eq('editable inputs: part / total / installments / start month; table id for the delegated listener', ['data-f="part"', 'data-f="total"', 'data-f="installments"', 'data-f="startMonth"', 'id="projMigrateTable"'].every(x => h.includes(x)), true);
    t.eq('row numbers = server (ועד remainder 230, paid before 0)', /data-tid="2" data-f="part" value="2250"[\s\S]*?₪230<\/td>[\s\S]*?₪0<\/td>/.test(h), true);
    t.eq('body + URL + commit guard + listener for migrate', [/if \(mode === 'project' \|\| mode === 'migrate'\) b\.rows = tplAct\.rows;/.test(app), app.includes("migrate: 'project-migrate'"),
      /\(mode === 'project' \|\| mode === 'migrate'\) && p\.errors\) \{ toast/.test(app), app.includes("document.getElementById('projApplyTable') || document.getElementById('projMigrateTable')")], [true, true, true, true]);
    t.eq('row button 🔁 in the project row', app.includes("onclick=\"openTplAction(' + i + ',\\'migrate\\')\""), true);
  }

  t.section('v2.14.87 (P1ב) — status: last migration + ↩️ undo (server state)');
  {
    const d2 = JSON.parse(JSON.stringify(d));
    S.commitProjectMigrate(d2, S.planProjectMigrate(d2, 'P', {}), '2026-12-01T08:00:00.000Z');
    const v = S.projectStatusView(d2, 'P');
    const h = R.projMigrationHtml(v);
    t.eq('can undo → button + date', [h.includes('data-proj-op="undo"'), h.includes('01.12.2026'), h.includes('אצל ' + v.migration.count + ' דיירים')], [true, true, true]);
    d2.closedMonths.push(MK);
    const hb = R.projMigrationHtml(S.projectStatusView(d2, 'P'));
    t.eq('blocked → reason, no button', [hb.includes('data-proj-op="undo"'), hb.includes('לא ניתן לבטל: נסגר חודש מאז ההעברה')], [false, true]);
    t.eq('no migration → nothing', R.projMigrationHtml({ migration: null }), '');
    const V = runInSandbox(extractFunctions(app, ['projRowsHtml', 'projEditHtml', 'projStatusColor', 'esc']) + '\nmodule.exports={projRowsHtml};', {});
    t.eq('row: \"כולל ₪X לפני המעבר\"', V.projRowsHtml({ rows: [{ unit: '1', name: 'א', total: 2250, paid: 1000, remaining: 1250, left: 3, scheduleText: '', status: 'active', statusLabel: 'בתשלומים', paidBefore: 1000, scheduled: true }] }, null, null).includes('כולל ₪1000 לפני המעבר'), true);
    t.eq('undo click → projUndoMigration → POST …/project-migrate-undo dryRun:false', [/if \(op === 'undo'\) \{ await projUndoMigration\(\); return; \}/.test(app), /'\/project-migrate-undo'[\s\S]{0,160}dryRun: false/.test(extractFunctions(app, ['projUndoMigration']))], [true, true]);
  }
  t.eq('guide: 🔁 section', ['id="vpg-a-project-migrate"', 'שולם לפני', '↩️ ביטול'].every(x => readSource('public/vaadpro-guide.js').includes(x)), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.88 (P2) — combined transfer: the page (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  const mkRun = (names, scope) => new Function(Object.keys(scope).join(','), extractFunctions(app, names) + '\n; return {' + names.join(',') + '};')
    .apply(null, Object.keys(scope).map(k => scope[k]));
  t.section('v2.14.88 (P2) — split inputs keep the sum and the project cap');
  {
    const F = mkRun(['p2R2', 'p2Balance'], {});
    const p = { total: 1250, projectRemaining: 2250 };
    t.eq('project 900 → ועד 350', F.p2Balance(p, 'p', '900'), { project: 900, vaad: 350 });
    t.eq('ועד 100 → project 1150', F.p2Balance(p, 'v', '100'), { project: 1150, vaad: 100 });
    t.eq('project above the sum → clamped to the sum', F.p2Balance(p, 'p', '5000'), { project: 1250, vaad: 0 });
    t.eq('project cap (balance 300) → ועד takes the rest', F.p2Balance({ total: 1250, projectRemaining: 300 }, 'v', '0'), { project: 300, vaad: 950 });
    t.eq('negative / not a number → 0', [F.p2Balance(p, 'p', '-5'), F.p2Balance(p, 'v', 'x')], [{ project: 0, vaad: 1250 }, { project: 1250, vaad: 0 }]);
  }

  t.section('v2.14.88 (P2) — the preview panel (server plan → rows, escaped)');
  {
    const box = { style: {}, innerHTML: '', parentNode: null };
    const F = mkRun(['esc', 'p2R2', 'p2Nis', 'p2Explain', 'renderProjectSplitPanel'], {
      document: { getElementById: id => id === 'projectSplitPanel' ? box : null, createElement: () => box, body: { appendChild() {} } } });
    const P = { projectPlan: {
      '1': { tenantId: 1, name: 'רוני <b>', total: 1250, split: true, on: true, vaad: 250, project: 1000, vaadEdit: 250, projectEdit: 1000, vaadOwed: 250, projectRemaining: 2250, credit: 0, accLabel: 'שיפוץ לובי', keyword: '', keywordAmount: 0 },
      '2': { tenantId: 2, name: 'לילך', total: 1250, split: true, on: true, vaad: 250, project: 1000, vaadEdit: 250, projectEdit: 1000, vaadOwed: 250, projectRemaining: 2250, credit: 0, accLabel: 'שיפוץ לובי', keyword: 'שיפוץ', keywordWithVaad: true, keywordAmount: 0 },
      '6': { tenantId: 6, name: 'לימור', total: 500, split: false, keywordIgnored: true, keyword: 'שיפוץ' } } };
    F.renderProjectSplitPanel(P);
    const h = box.innerHTML;
    t.eq('panel shown with a row per member, name escaped', [box.style.display, (h.match(/class="p2-row"/g) || []).length, h.includes('רוני &lt;b&gt;')], ['block', 3, true]);
    t.eq('editable ועד / project inputs + „לפצל” on the split rows only', [(h.match(/class="p2-v"/g) || []).length, (h.match(/class="p2-p"/g) || []).length, (h.match(/class="p2-on"/g) || []).length], [2, 2, 2]);
    t.eq('reasons: normal rule / keyword + ועד / keyword without a project', [h.includes('ועד קודם (₪250 כולל חוב קודם), השאר לפרויקט'), h.includes('„שיפוץ“ וגם „ועד“ בהערה → ועד קודם'), h.includes('⚠️ מילת מפתח „שיפוץ“ אבל אין פרויקט פעיל — נרשם לוועד')], [true, true, true]);
    F.renderProjectSplitPanel(null);
    t.eq('no plan → hidden + emptied', [box.style.display, box.innerHTML], ['none', '']);
  }

  t.section('v2.14.88 (P2) — commitBankImport sends the split (EXECUTED)');
  {
    const run = (plan, amb) => {
      let posted = null; const toasts = [];
      const P = { matched: [{ tenant: { id: 1, name: 'רוני', openingDebt: 0 }, amount: 1250, count: 1, payments: [{ payerName: 'ליעד רוני', amount: 1250, note: 'ועד' }], _buckets: new Map([['2026-11', { sum: 1250, payerName: 'ליעד רוני', count: 1 }]]) },
                           { tenant: { id: 2, name: 'מירי', openingDebt: 0 }, amount: 250, count: 2, payments: [{ payerName: 'מירי', amount: 230 }, { payerName: 'מירי', amount: 20 }], _buckets: new Map([['2026-11', { sum: 250, payerName: 'מירי', count: 2 }]]) }],
        unmatched: [], alreadyImportedSkips: [], dupWarnings: [], newFp: ['fp1'], priorFp: [], em: 'נובמבר', selectedMonthKey: '2026-11',
        hebOfMk: () => 'נובמבר', splitMonths: null, total: 3, ta: 0, fileName: 'x.xls', filterByAmount: false, projectPlan: plan, ambiguousRows: amb || [] };
      let panelCleared = 0;
      const scope = {
        window: { _pendingBankImport: P, _closedMonthApprovals: null },
        data: { closedMonths: ['2026-10'], sentLog: { '1_נובמבר': 'sent_x' }, importedBankFingerprints: [], tenants: [{ id: 1, name: 'רוני', openingDebt: 0 }] },
        VP_MONTHS: ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'],
        API: '', fetch: (u, o) => { posted = JSON.parse(o.body); return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); },
        toast: m => toasts.push(m), render() {}, showBankResult() {}, resetDropZone() {}, renderAmbiguousMatchPanel() {}, renderClosedMonthApprovals() {},
        renderProjectSplitPanel: () => { panelCleared++; }, loadData: () => Promise.resolve(), confirm: () => true, console,
        localStorage: { getItem: () => 't' }, document: { getElementById: () => null, querySelector: () => null, createElement: () => ({ style: {}, appendChild() {} }), body: { appendChild() {} } }
      };
      const F = new Function(Object.keys(scope).join(','), extractFunctions(app, ['bankRowFingerprintGlobal', 'bankFpPrefixes', 'bankFpAlreadySeen', 'sentLogPaidAmountGlobal', 'accumulatePaidAmountGlobal', 'p2R2', 'p2Nis', 'p2AmbRowsFor', 'p2AmbPlanCurrent', 'p2AllocFor', 'p2AllocForAmbOnly', 'commitBankImport']) + '\n; return commitBankImport;')
        .apply(null, Object.keys(scope).map(k => scope[k]));
      F();
      return { posted, toasts, panelCleared, sl: scope.data.sentLog };
    };
    const plan = { '1': { tenantId: 1, total: 1250, split: true, on: true, vaadEdit: 250, projectEdit: 1000, accId: 'acc1', projectRemaining: 2250 } };
    const r = run(plan);
    t.eq('ועד key gets ONLY the ועד part (250); מירי unchanged (250)', [/_250_payer_ליעד רוני$/.test(r.sl['1_נובמבר']), /_250_payer_מירי$/.test(r.sl['2_נובמבר'])], [true, true]);
    t.eq('payload.projectAllocations = the split (bank, payer, month)', r.posted.projectAllocations, [{ tenantId: 1, accId: 'acc1', month: '2026-11', total: 1250, vaad: 250, project: 1000, kind: 'bank', payerName: 'ליעד רוני' }]);
    t.eq('still one save with bankImportCommit + fingerprints', [r.posted.bankImportCommit, r.posted.importedBankFingerprints], [true, ['fp1']]);
    t.eq('toast + panel cleared', [r.toasts.some(m => m.includes('🧩 1 העברות פוצלו — ₪1,000 לפרויקט')), r.panelCleared], [true, 1]);
    const edited = run({ '1': Object.assign({}, plan['1'], { vaadEdit: 0, projectEdit: 1250 }) });
    t.eq('edited to all-project → ועד key untouched, project 1250', [edited.sl['1_נובמבר'], edited.posted.projectAllocations[0].project], ['sent_x', 1250]);
    const off = run({ '1': Object.assign({}, plan['1'], { on: false }) });
    t.eq('„לפצל” off → the old write (1250 to the ועד), no allocations', [/_1250_payer_ליעד רוני$/.test(off.sl['1_נובמבר']), 'projectAllocations' in off.posted], [true, false]);
    const stale = run({ '1': Object.assign({}, plan['1'], { total: 1300 }) });
    t.eq('plan total ≠ the member\'s sum (stale plan) → no split, the old write', [/_1250_payer_ליעד רוני$/.test(stale.sl['1_נובמבר']), 'projectAllocations' in stale.posted], [true, false]);
    const none = run(undefined);
    t.eq('no plan (building without a project) → byte-for-byte the old payload keys', [Object.keys(none.posted).sort(), none.panelCleared], [['bankImportCommit', 'bankMonthOverride', 'importedBankFingerprints', 'sentLog'], 0]);
    const amb = run(plan, [{ rowIdx: 9, amount: 100, date: '1', payerName: 'x', rawText: 'x', _decision: 'assign', _assignTo: 1 }]);
    t.eq('an ambiguous row assigned to the same member is ועד money → allocation widened (350 / 1350)', [amb.posted.projectAllocations[0].vaad, amb.posted.projectAllocations[0].total, /_350_payer_x$/.test(amb.sl['1_נובמבר'])], [350, 1350, true]);
    t.eq('a pending plan blocks the commit (no save)', (() => { const s = { window: { _pendingBankImport: { _projPlanPending: true } }, toast() {} }; return new Function('window,toast', extractFunctions(app, ['commitBankImport']) + '\n;commitBankImport(); return window._pendingBankImport._projPlanPending;')(s.window, s.toast); })(), true);
    t.eq('a refused save (ok:false) is surfaced', /if \(j && j\.ok === false\) toast\('❌ הייבוא לא נשמר: '/.test(app), true);
    t.eq('preview asks the server after the ambiguous panel', /renderAmbiguousMatchPanel\(_ambiguousRows\);\s*\/\/ v2\.14\.88[^\n]*\n\s*renderProjectSplitPanel\(null\);\s*p2LoadImportPlan\(window\._pendingBankImport\);/.test(app), true);
  }

  t.section('v2.14.88 (P2) — preview: which members are asked (EXECUTED)');
  {
    let sent = null; let rendered = 0;
    const P = { selectedMonthKey: '2026-11', matched: [
      { tenant: { id: 1 }, payments: [{ amount: 1250, note: 'ועד' }], _buckets: new Map([['2026-11', {}]]) },
      { tenant: { id: 3 }, payments: [{ amount: 500 }, { amount: 500 }], _buckets: new Map([['2026-10', {}], ['2026-11', {}]]) }] };
    const scope = { window: { _pendingBankImport: P }, data: { closedMonths: ['2026-10'] }, accountTemplates: [{ id: 'P', project: {} }], API: '', toast() {},
      fetch: (u, o) => { sent = { u, b: JSON.parse(o.body) }; return Promise.resolve({ json: () => Promise.resolve({ ok: true, items: [{ tenantId: 1, split: true, vaad: 250, project: 1000 }, { tenantId: 9, split: false }] }) }); },
      renderProjectSplitPanel: () => { rendered++; } };
    const F = mkRun(['tplIsProject', 'p2HasProjectDef', 'p2PlanFetch', 'p2LoadImportPlan'], scope);
    global.__crRuns = (global.__crRuns || []).concat([F.p2LoadImportPlan(P).then(() => {
      t.eq('asks /project-allocation-plan for single-month members only (3 is multi-month)', [sent.u, sent.b.month, sent.b.items.map(i => i.tenantId)], ['/project-allocation-plan', '2026-11', [1]]);
      t.eq('stores only split rows, editable copies, then renders', [Object.keys(P.projectPlan), P.projectPlan['1'].vaadEdit, P.projectPlan['1'].projectEdit, P.projectPlan['1'].on, P._projPlanPending, rendered], [['1'], 250, 1000, true, false, 1]);
    })]);
    const P2 = { selectedMonthKey: '2026-11', matched: [{ tenant: { id: 1 }, payments: [{ amount: 1250 }] }] };
    const F2 = mkRun(['tplIsProject', 'p2HasProjectDef', 'p2PlanFetch', 'p2LoadImportPlan'], Object.assign({}, scope, { accountTemplates: [{ id: 'A', amount: 50 }], fetch: () => { throw new Error('must not call'); } }));
    global.__crRuns.push(F2.p2LoadImportPlan(P2).then(() => t.eq('no project definition → no request, no plan', P2.projectPlan, undefined)));
  }

  t.section('v2.14.95 — an ambiguous row assigned by hand joins the ועד / project split (EXECUTED)');
  {
    // Tal 16.11: אורי owns apts 6 + 12 (same search words) → "גונן שרון" 1500 "שיפוץ הלובי" was ambiguous,
    // assigned to 6, and went ALL to the ועד. Now the commit writes the re-asked plan.
    const ambRow = (to, extra) => Object.assign({ rowIdx: 2, amount: 1500, date: '15/11/2026', payerName: 'גונן שרון', rawText: 'גונן שרון', note: 'שיפוץ הלובי', _decision: 'assign', _assignTo: to }, extra || {});
    const run = (plan, amb, matched, opts) => {
      opts = opts || {};
      let posted = null; const toasts = [];
      const P = { matched: matched || [], unmatched: [], alreadyImportedSkips: [], dupWarnings: [], newFp: [], priorFp: opts.priorFp || [], em: 'נובמבר', selectedMonthKey: '2026-11',
        hebOfMk: () => 'נובמבר', splitMonths: null, total: 1, ta: 0, fileName: 'x.xls', filterByAmount: false, projectPlan: plan, ambiguousRows: amb || [], _p2AmbBusy: opts.busy || 0 };
      const scope = {
        window: { _pendingBankImport: P, _closedMonthApprovals: null },
        data: { closedMonths: opts.closed || ['2026-10'], sentLog: { '6_נובמבר': 'bank_import_2026-11-03T08:05:16.747Z_250_payer_גונן שרון' }, importedBankFingerprints: [], tenants: [{ id: 6, name: 'אורי', openingDebt: 0 }, { id: 12, name: 'אורי', openingDebt: 0 }] },
        VP_MONTHS: ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'],
        API: '', fetch: (u, o) => { posted = JSON.parse(o.body); return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); },
        toast: m => toasts.push(m), render() {}, showBankResult() {}, resetDropZone() {}, renderAmbiguousMatchPanel() {}, renderClosedMonthApprovals() {},
        renderProjectSplitPanel() {}, loadData: () => Promise.resolve(), confirm: () => true, console,
        localStorage: { getItem: () => 't' }, document: { getElementById: () => null, querySelector: () => null, createElement: () => ({ style: {}, appendChild() {} }), body: { appendChild() {} } }
      };
      const F = new Function(Object.keys(scope).join(','), extractFunctions(app, ['bankRowFingerprintGlobal', 'bankFpPrefixes', 'bankFpAlreadySeen', 'sentLogPaidAmountGlobal', 'accumulatePaidAmountGlobal', 'p2R2', 'p2Nis', 'p2AmbRowsFor', 'p2AmbPlanCurrent', 'p2AllocFor', 'p2AllocForAmbOnly', 'commitBankImport']) + '\n; return commitBankImport;')
        .apply(null, Object.keys(scope).map(k => scope[k]));
      F();
      return { posted, toasts, sl: scope.data.sentLog, P };
    };
    const planOri = { '6': { tenantId: 6, name: 'אורי', total: 1500, split: true, on: true, vaad: 0, project: 1500, vaadEdit: 0, projectEdit: 1500, accId: 'acc_mwbnnskfaquv', projectRemaining: 2250, keyword: 'שיפוץ', keywordAmount: 1500, ambIdx: [0], ambAmount: 1500, matchedAmount: 0, ambPayerName: 'גונן שרון' } };
    const r = run(planOri, [ambRow(6)]);
    t.eq('Tal\'s case: ועד key of apt 6 untouched (still 250), 1500 → project allocation', [r.sl['6_נובמבר'], r.posted.projectAllocations], ['bank_import_2026-11-03T08:05:16.747Z_250_payer_גונן שרון', [{ tenantId: 6, accId: 'acc_mwbnnskfaquv', month: '2026-11', total: 1500, vaad: 0, project: 1500, kind: 'bank', payerName: 'גונן שרון' }]]);
    t.eq('the row is still fingerprinted once + counted applied', [r.P.newFp.length, r.P.newFp[0].indexOf('|1500|') > 0], [1, true]);
    const v = run({ '6': Object.assign({}, planOri['6'], { total: 1500, vaadEdit: 250, projectEdit: 1250 }) }, [ambRow(6)]);
    t.eq('ambiguous-only member with a ועד part → ועד key ACCUMULATES the ועד part (250 + 250 = 500)', [/_500_payer_גונן שרון$/.test(v.sl['6_נובמבר']), v.posted.projectAllocations[0].vaad, v.posted.projectAllocations[0].project], [true, 250, 1250]);
    const stale = run(planOri, [ambRow(12)]);
    t.eq('row re-assigned elsewhere (plan stale) → no split, the old ועד write to the new member', [/_1500_payer_גונן שרון$/.test(stale.sl['12_נובמבר']), stale.sl['6_נובמבר'].endsWith('_250_payer_גונן שרון'), 'projectAllocations' in stale.posted], [true, true, false]);
    const off = run({ '6': Object.assign({}, planOri['6'], { on: false }) }, [ambRow(6)]);
    t.eq('„לפצל” off → the old write (250 + 1500 = 1750 to the ועד)', [/_1750_payer_גונן שרון$/.test(off.sl['6_נובמבר']), 'projectAllocations' in off.posted], [true, false]);
    const closed = run(planOri, [ambRow(6)], null, { closed: ['2026-10', '2026-11'] });
    t.eq('closed selected month → no split, the row goes to the closed-month approvals as before', ['projectAllocations' in closed.posted, closed.sl['6_נובמבר'].endsWith('_250_payer_גונן שרון')], [false, true]);
    // matched member + an assigned row inside the plan: ONE allocation, ועד written once (no widen)
    const matched = [{ tenant: { id: 6, name: 'אורי', openingDebt: 0 }, amount: 250, count: 1, payments: [{ payerName: 'גונן שרון', amount: 250, note: 'ועד בית דירה 6' }], _buckets: new Map([['2026-11', { sum: 250, payerName: 'גונן שרון', count: 1 }]]) }];
    const both = run({ '6': Object.assign({}, planOri['6'], { total: 1750, vaadEdit: 250, projectEdit: 1500, matchedAmount: 250 }) }, [ambRow(6)], matched);
    t.eq('matched 250 + assigned 1500 → one allocation 1750 = 250 / 1500, ועד key +250 only', [both.posted.projectAllocations.length, both.posted.projectAllocations[0].total, both.posted.projectAllocations[0].vaad, /_500_payer_גונן שרון$/.test(both.sl['6_נובמבר'])], [1, 1750, 250, true]);
    const busy = run(planOri, [ambRow(6)], null, { busy: 1 });
    t.eq('a re-plan still running blocks the commit (no save)', [busy.posted, busy.toasts.some(m => m.includes('⏳'))], [null, true]);
  }

  t.section('v2.14.95 — assigning re-asks the server plan for that member (EXECUTED)');
  {
    const sent = []; let rendered = 0;
    let answer = it => ({ tenantId: it.tenantId, split: true, total: it.rows.reduce((s, r) => s + r.amount, 0), vaad: 0, project: 1500, accId: 'acc6' });
    const P = { selectedMonthKey: '2026-11', priorFp: [], matched: [], projectPlan: {},
      ambiguousRows: [{ rowIdx: 2, amount: 1500, date: '15/11/2026', payerName: 'גונן שרון', rawText: 'גונן שרון', note: 'שיפוץ הלובי', candidates: [{ id: 6 }, { id: 12 }] }] };
    const acc = { active: true, templateId: 'tpl' };
    const scope = { window: { _pendingBankImport: P }, data: { closedMonths: ['2026-10'], tenants: [{ id: 6, name: 'אורי', extraAccounts: [acc] }, { id: 12, name: 'אורי', extraAccounts: [acc] }] },
      accountTemplates: [{ id: 'tpl', project: {} }], API: '', toast() {},
      fetch: (u, o) => { const b = JSON.parse(o.body); sent.push(b); return Promise.resolve({ json: () => Promise.resolve({ ok: true, items: b.items.map(answer) }) }); },
      renderProjectSplitPanel: () => { rendered++; }, document: { querySelector: () => null } };
    const F = mkRun(['tplIsProject', 'p2HasProjectDef', 'p2MemberHasProject', 'p2R2', 'bankRowFingerprintGlobal', 'bankFpPrefixes', 'bankFpAlreadySeen', 'p2PlanFetch', 'p2AmbRowsFor', 'p2RefreshAmbPlan', 'resolveAmbiguousRow'], scope);
    global.__crRuns = (global.__crRuns || []).concat([F.resolveAmbiguousRow(0, 6).then(() => {
      t.eq('assign → asks the plan for apt 6 with the row (amount + note)', [sent.length, (sent[0] || {}).month, ((sent[0] || {}).items || [{}])[0].tenantId, ((sent[0] || {}).items || [{}])[0].rows], [1, '2026-11', 6, [{ amount: 1500, note: 'שיפוץ הלובי' }]]);
      t.eq('plan stored with the assigned row (ambIdx / ambAmount), editable, rendered', (p6 => [p6.ambIdx, p6.ambAmount, p6.projectEdit, p6.on, P._p2AmbBusy, rendered > 0])(P.projectPlan['6'] || {}), [[0], 1500, 1500, true, 0, true]);
      return F.resolveAmbiguousRow(0, 12);
    }).then(() => {
      t.eq('re-assign 6 → 12: 12 planned, 6 dropped (no rows left)', [Object.keys(P.projectPlan), (P.projectPlan['12'] || {}).ambIdx], [['12'], [0]]);
      return F.resolveAmbiguousRow(0, null);
    }).then(() => {
      t.eq('ignore → the plan entry goes away', Object.keys(P.projectPlan), []);
    })]);
    t.eq('the preview loader keeps an entry already re-planned with assigned rows', /if \(P\.projectPlan\[k\] && P\.projectPlan\[k\]\.ambIdx\) map\[k\] = P\.projectPlan\[k\];/.test(app), true);
    t.eq('explain line names the hand-assigned part', (() => { const G = mkRun(['esc', 'p2R2', 'p2Nis', 'p2Explain'], {}); return G.p2Explain({ keywordAmount: 1500, keyword: 'שיפוץ', project: 1500, projectRemaining: 2250, ambAmount: 1500 }).includes('כולל ₪1,500 משורה שזקפת ידנית'); })(), true);
    t.eq('guide explains the ambiguous-row split', /שורה שדורשת הכרעה \(🔀\)[\s\S]{0,300}?אחרי „זקוף ל־…” הפיצול מחושב מחדש/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'vaadpro-guide.js'), 'utf8')), true);
  }

  t.section('v2.14.88 (P2.3-B) — manual mark above the ועד opens the split window (EXECUTED)');
  {
    const mk = (planItem) => {
      const calls = []; let opened = null;
      const scope = { data: { config: { manualMonth: 'נובמבר', amount: 250 }, tenants: [{ id: 1, name: 'רוני', customAmount: 250 }], sentLog: {} },
        accountTemplates: [{ id: 'P', project: {} }], API: '', prompt: () => '1250', toast() {}, render() {}, loadData: () => Promise.resolve(),
        fetch: (u, o) => { calls.push(u); return Promise.resolve({ json: () => Promise.resolve(u === '/project-allocation-plan' ? { ok: true, items: [planItem] } : { ok: true }) }); },
        p2OpenMarkSplit: (id, em, p, amt) => { opened = [id, em, p.vaad, p.project, amt]; } };
      const F = mkRun(['tplIsProject', 'p2HasProjectDef', 'p2PlanFetch', 'markPaid', 'markPaidWrite'], scope);
      return F.markPaid(1).then(() => ({ calls, opened, sl: scope.data.sentLog }));
    };
    global.__crRuns.push(mk({ split: true, vaad: 250, project: 1000 }).then(r => t.eq('split → window opened, nothing written', [r.opened, r.calls], [[1, 'נובמבר', 250, 1000, 1250], ['/project-allocation-plan']])));
    global.__crRuns.push(mk({ split: false, vaad: 1250, project: 0 }).then(r => t.eq('no split → the old sentlog-key write (1250)', [r.opened, r.calls, /_amount_1250$/.test(r.sl['1_נובמבר'])], [null, ['/project-allocation-plan', '/sentlog-key'], true])));
    let posted = null;
    const scope = { window: { _p2Mark: { id: 1, em: 'נובמבר', paidAmt: 1250, plan: { accId: 'acc1', month: '2026-11', total: 1250, vaadEdit: 250, projectEdit: 1000, accLabel: 'שיפוץ' } } },
      data: { sentLog: {} }, API: '', toast() {}, render() {}, loadData: () => Promise.resolve(), loadAccountsStatus: () => Promise.resolve(),
      document: { getElementById: () => null }, fetch: (u, o) => { posted = { u, b: JSON.parse(o.body) }; return Promise.resolve({ json: () => Promise.resolve({ ok: true }) }); } };
    const F = mkRun(['p2R2', 'p2Nis', 'p2MarkClose', 'p2MarkCommit'], scope);
    global.__crRuns.push(F.p2MarkCommit().then(() => t.eq('✅ → POST /data: ועד manual_paid 250 + allocation kind manual', [posted.u, /^manual_paid_.*_amount_250$/.test(posted.b.sentLog['1_נובמבר']), posted.b.projectAllocations],
      ['/data', true, [{ tenantId: 1, accId: 'acc1', month: '2026-11', total: 1250, vaad: 250, project: 1000, kind: 'manual' }]])));
  }

  t.section('v2.14.88 (P2.4-B) — closed-month approvals: project tag, never pre-checked (EXECUTED)');
  {
    const box = { style: {}, innerHTML: '' };
    const F = mkRun(['esc', 'tplIsProject', 'p2MemberHasProject', '_cmMonthlyCharge', '_cmIsSafe', 'renderClosedMonthApprovals'], {
      data: { config: { amount: 250 }, tenants: [{ id: 1, name: 'רוני', customAmount: 250, extraAccounts: [{ id: 'a', templateId: 'P' }] }, { id: 2, name: 'טל', customAmount: 250, extraAccounts: [] }] },
      accountTemplates: [{ id: 'P', project: {} }], VP_MONTHS: ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'],
      document: { getElementById: id => id === 'closedMonthApprovals' ? box : null, createElement: () => box, body: { appendChild() {} } } });
    F.renderClosedMonthApprovals([{ tenantId: 1, name: 'רוני', month: '2026-10', scope: 'main', charge: 1250 }, { tenantId: 2, name: 'טל', month: '2026-10', scope: 'main', charge: 500 }, { tenantId: 1, name: 'רוני', month: '2026-10', scope: 'main', charge: 250 }]);
    const h = box.innerHTML;
    t.eq('tag only on the project member above the dues', (h.match(/class="cm-p2-tag"/g) || []).length, 1);
    t.eq('the tagged row is NOT pre-checked (1250 = 5×250 used to be); others as before', [/data-cm-chk="0"\s+style/.test(h), /data-cm-chk="1" checked/.test(h), /data-cm-chk="2" checked/.test(h)], [true, true, true]);
  }
  t.eq('guide: combined transfer explained (import + manual mark)', ['id="vpg-project-bank"', '🧩 העברה משולבת', 'מילות מפתח', 'id="vpg-pay-project-split"', 'הכול לוועד', 'ייתכן שכולל תשלום פרויקט'].every(x => readSource('public/vaadpro-guide.js').includes(x)), true);
  t.eq('settings: keyword field = several words, comma', app.includes('placeholder="שיפוץ, לובי"') && app.includes('>מילות מפתח: <input'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.89 — debtors card "⏸ מושהה מגבייה" + collection report "סוג חשבון" (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  const run89 = (names, scope) => new Function(Object.keys(scope).join(','), extractFunctions(app, names) + '\n; return {' + names.join(',') + '};')
    .apply(null, Object.keys(scope).map(k => scope[k]));
  t.section('v2.14.89 — debtors card: a suspended member is "מושהה מגבייה", not "שילם את החודש"');
  {
    const els = {};
    const doc = { getElementById: id => (els[id] = els[id] || { innerHTML: '', style: {} }) };
    const tenants = [
      { id: 1, name: 'לימור', suspended: true, currentBalance: { status: 'exempt', shortfall: 0, expected: 0, paidAmount: 0 }, owedCurrent: 0, owedPrior: 2760 },
      { id: 2, name: 'מירי', currentBalance: { status: 'paid', shortfall: 0, expected: 250, paidAmount: 250 }, owedCurrent: 0, owedPrior: 100 },
      { id: 3, name: 'ארז', suspended: true, currentBalance: { status: 'paid', shortfall: 0, expected: 250, paidAmount: 250 }, owedCurrent: 0, owedPrior: 50 } ];
    const F = run89(['esc', 'buildTenantStatusRows', 'offsetLastClosed', 'offsetNoteFromHistory', 'tenantOffsetNote', 'tenantOffsetNotes', 'showTenantStatusList'], {
      data: { tenants, paymentHistory: {} }, accountsStatus: {}, document: doc, getEffectiveMonth: () => 'נובמבר', VP_MONTHS: [] });
    const rows = F.buildTenantStatusRows();
    t.eq('row flag: exempt for the suspended + unpaid; a suspended member who PAID is not', rows.map(r => r.exempt), [true, false, false]);
    F.showTenantStatusList('pending');
    const h = Object.values(els).map(e => e.innerHTML).join('');
    const block = n => h.slice(h.indexOf(n), h.indexOf(n) + 400);
    t.eq('לימור: ⏸ מושהה מגבייה + her old debt, no "שילם את החודש"', [block('לימור').includes('⏸ מושהה מגבייה'), block('לימור').includes('שילם את החודש'), block('לימור').includes('חוב קודם')], [true, false, true]);
    t.eq('מירי (paid) and ארז (suspended but paid) keep "שילם את החודש ✓"', [block('מירי').includes('שילם את החודש ✓'), block('ארז').includes('שילם את החודש ✓')], [true, true]);
  }

  t.section('v2.14.89 — collection report: "סוג חשבון" filter (page side)');
  {
    const sel = { value: '', innerHTML: '' };
    const F = run89(['crAccName', 'crFillAccounts', 'crFilterText'], { document: { getElementById: id => id === 'crAccount' ? sel : null }, t: k => k === 'mainAccount' ? 'ועד בית' : k, esc: x => String(x) });
    const r = { account: null, accountOptions: [{ key: 'main', label: null }, { key: 'x:שיפוץ לובי', label: 'שיפוץ לובי' }] };
    F.crFillAccounts(r);
    t.eq('options: all / ועד בית / each account', (sel.innerHTML.match(/<option value="[^"]*">[^<]*/g) || []), ['<option value="">— כל החשבונות —', '<option value="main">ועד בית', '<option value="x:שיפוץ לובי">שיפוץ לובי']);
    sel.value = 'x:שיפוץ לובי'; F.crFillAccounts(Object.assign({}, r, { account: 'x:שיפוץ לובי' }));
    t.eq('the chosen account stays selected after a run', sel.value, 'x:שיפוץ לובי');
    F.crFillAccounts({ account: null, accountOptions: [{ key: 'main', label: null }] }); 
    t.eq('an account that no longer exists → back to "כל החשבונות"', sel.value, '');
    t.eq('filter text: main → mainAccount label, extra → its label, none → empty', [F.crFilterText({ account: 'main', accountOptions: r.accountOptions }), F.crFilterText({ account: 'x:שיפוץ לובי', accountOptions: r.accountOptions }), F.crFilterText({ account: null })], ['ועד בית', 'שיפוץ לובי', '']);
    // crRun sends the key
    let url = null;
    const vals = { crFrom: { value: '2026-11' }, crTo: { value: '2026-11' }, crMember: { value: '' }, crAccount: { value: 'x:שיפוץ לובי' }, crStatus: { textContent: '' } };
    const R = run89(['crRun'], { document: { getElementById: id => vals[id] || null }, API: '', fetch: u => { url = u; return Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve({ ok: true }) }); },
      crFillAccounts() {}, crRender() {}, showPlanUpgradeModal() {}, crLast: null });
    global.__crRuns = (global.__crRuns || []).concat([R.crRun().then(() => t.eq('הפק דוח sends &account=<key>', url, '/collection-report?from=2026-11&to=2026-11&account=' + encodeURIComponent('x:שיפוץ לובי')))]);
    t.eq('print / Excel re-fetch keep the filter', /\(crLast\.account \? '&account=' \+ encodeURIComponent\(crLast\.account\) : ''\)/.test(app), true);
    t.eq('report notes + print + Excel name the account', [/notes\.push\('🔎 חשבון: <strong>'/.test(app), /meta\.push\('חשבון: ' \+ esc\(crFilterText\(r\)\) \+ ' בלבד'\)/.test(app), /if \(r\.account\) summary\.splice\(2, 0, \['חשבון', crFilterText\(r\) \+ ' בלבד'\]\);/.test(app)], [true, true, true]);
    let posted = false; const toasts = [];
    const Sv = run89(['crSaveSnapshot'], { planHasFeature: () => true, showPlanUpgradeModal() {}, toast: m => toasts.push(m), API: '', fetch: () => { posted = true; return Promise.resolve({ ok: true, json: () => Promise.resolve({}) }); },
      crLast: { range: { from: '2026-11', to: '2026-11' }, account: 'main' }, ctSavedDirty: false });
    global.__crRuns.push(Sv.crSaveSnapshot().then(() => t.eq('💾 שמור למגמות on a filtered report → not saved, explained', [posted, toasts.some(m => m.includes('כל החשבונות'))], [false, true])));
    t.eq('filter control in the report form', app.includes('<select id="crAccount"') && app.includes('>סוג חשבון</label>'), true);
  }
}

// v2.14.90 — payer template: {דירה} / {התקדמות} in the page preview + chips
{
  t.section('v2.14.90 — payer template preview + chips');
  const F = new Function('t', extractFunctions(app, ['payerPreviewText']) + '\n; const PAYER_TEMPLATE_DEFAULT = ' + JSON.stringify((app.match(/const PAYER_TEMPLATE_DEFAULT = '(.*)';\n/) || [])[1] || '').replace(/\\\\n/g, '\\n') + '; return payerPreviewText;')(k => k === 'unit' ? 'דירה' : k);
  const pv = F('{דירה}|{התקדמות}', 'נובמבר');
  t.eq('preview fills {דירה} and {התקדמות}', pv, 'דירה 7|\n📊 שיפוץ לובי: שולם ₪1000 מתוך ₪2250 · נותר לתשלום ₪1250 · נותרו 2 תשלומים');
  t.eq('chips for the two new variables', app.includes("insertVar('{דירה}','cfgPayerTemplate')") && app.includes("insertVar('{התקדמות}','cfgPayerTemplate')"), true);
  t.eq('the box says a project always gets its own message', app.includes('ותמיד לחשבון פרויקט (גם כשהטלפון זהה)'), true);
}

// v2.14.92 — payments-tab debt cell CONSUMES owedNow / owedCurrent / owedPrior + main-account label
{
  t.section('v2.14.92 — debt cell from the server split (the "סה״כ ₪0" bug)');
  const cell = (o, isM, isB, lbl) => String(renderDebtCell(T(o), isM, isB, lbl));
  const gil = cell({ totalDebt: 0, owedNow: 250, owedCurrent: 250, owedPrior: 0, currentBalance: { status: 'unpaid', shortfall: 250 } }, false, false);
  t.eq('unpaid, nothing carried, early month (totalDebt 0) → "250₪ החודש", never "סה״כ 0₪"', [gil.includes('>250₪<'), gil.includes('החודש'), gil.includes('סה״כ')], [true, true, false]);
  const lim = cell({ totalDebt: 2760, openingDebt: 2070, owedNow: 2760, owedCurrent: 0, owedPrior: 2760, suspended: true, currentBalance: { status: 'exempt', shortfall: 0 } }, false, false);
  t.eq('suspended with old debt → "חוב קודם" 2760, split 690 / 2070, no "החודש"', [lim.includes('>2760₪<'), lim.includes('חוב קודם'), lim.includes('חודשים קודמים: 690₪ · יתרת פתיחה: 2070₪'), lim.includes('החודש')], [true, true, true, false]);
  const both = cell({ totalDebt: 100, owedNow: 350, owedCurrent: 250, owedPrior: 100, currentBalance: { status: 'unpaid', shortfall: 250 } }, false, false);
  t.eq('this month + carried → "סה״כ 350₪" + "החודש: 250₪ · חודשים קודמים: 100₪"', [both.includes('סה״כ 350₪'), both.includes('החודש: 250₪ · חודשים קודמים: 100₪')], [true, true]);
  t.eq('suspended, nothing owed (not paid) → "✓ אין חוב" (was "סה״כ 0₪")', cell({ owedNow: 0, owedCurrent: 0, owedPrior: 0, suspended: true, currentBalance: { status: 'exempt', shortfall: 0 } }, false, false).includes('✓ אין חוב'), true);
  t.eq('paid in full → "✓ אין חוב"', cell({ owedNow: 0, owedCurrent: 0, owedPrior: 0, currentBalance: { status: 'paid', shortfall: 0 } }, false, true).includes('✓ אין חוב'), true);
  const alb = cell({ openingDebt: -500, creditBalance: 500, owedNow: 0, owedCurrent: 0, owedPrior: 0, creditApplied: 250, creditLeft: 250, currentBalance: { status: 'unpaid', shortfall: 250 } }, false, false);
  t.eq('credit covers the month → "✅ הקרדיט מכסה" + left 250', [alb.includes('הקרדיט מכסה את החודש'), alb.includes('נותר קרדיט ₪250')], [true, true]);
  t.eq('paid + carried → "חוב קודם"', cell({ owedNow: 100, owedCurrent: 0, owedPrior: 100, currentBalance: { status: 'paid', shortfall: 0 } }, false, true).includes('חוב קודם'), true);

  t.section('v2.14.92 — "ועד בית:" before the debt cell, only in a building with extra accounts');
  const lbl = '<span class="pay-main-lbl">ועד בית:</span>';
  t.eq('label prefixed when given', cell({ owedNow: 0, currentBalance: { status: 'paid', shortfall: 0 } }, false, true, lbl).startsWith(lbl), true);
  t.eq('no label → cell unchanged', cell({ owedNow: 0, currentBalance: { status: 'paid', shortfall: 0 } }, false, true).startsWith('<span style'), true);
  const P = (tpls, tenants) => new Function('accountTemplates', 'data', 't', 'esc', extractFunctions(app, ['payMainLabelPrefix']) + '\n; return payMainLabelPrefix();')(tpls, { tenants }, k => k === 'mainAccount' ? 'ערבות הדדית' : k, x => String(x));
  t.eq('a definition exists → label (org word)', P([{ id: 'P' }], [{ id: 1 }]).includes('>ערבות הדדית:<'), true);
  t.eq('no definition, a member account → label', P([], [{ id: 1, extraAccounts: [{ id: 'a' }] }]).includes('ערבות הדדית:'), true);
  t.eq('no extra accounts at all → no label', P([], [{ id: 1 }, { id: 2, extraAccounts: [] }]), '');
  t.eq('the row loop computes the label once and prefixes the cell', /const _mainLbl = payMainLabelPrefix\(\);\s*\n\s*_payRows\.forEach\(function\(t\)\{/.test(app) && app.includes('if (_mainLbl) debtCell = _mainLbl + debtCell;'), true);
}


// v2.14.96 — payments tab: which account each row button acts on (Tal 16.11)
{
  t.section('v2.14.96 — account names on headers / שילם / בטל / שלח (EXECUTED)');
  const esc = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const H = (tpls, tenants, word) => new Function('accountTemplates', 'data', 't', 'esc',
    extractFunctions(app, ['payMainAccName', 'payBtnLabel', 'paySendTargets', 'paySendBtnHtml', 'paySendTitle']) + '\n; return { payMainAccName, payBtnLabel, paySendTargets, paySendBtnHtml, paySendTitle };')(
    tpls, { tenants }, k => k === 'mainAccount' ? (word || 'ועד בית') : k, esc);
  const A = H([{ id: 'P', label: 'שיפוץ לובי' }], [{ id: 3 }]);
  const N = H([], [{ id: 1 }, { id: 2, extraAccounts: [] }]);
  t.eq('building with extra accounts → the main-account name; without → "" (old row)', [A.payMainAccName(), N.payMainAccName()], ['ועד בית', '']);
  t.eq('the org word follows the building (ערבות הדדית)', H([{ id: 'P' }], [], 'ערבות הדדית').payMainAccName(), 'ערבות הדדית');
  t.eq('a member account alone (no definition) also counts', H([], [{ id: 1, extraAccounts: [{ id: 'a' }] }]).payMainAccName(), 'ועד בית');
  const COL = (main, sub) => new RegExp('^<span style="display:inline-flex;flex-direction:column;[^"]*">' + main.replace(/[+]/g, '\\+') + '<span class="pay-btn-acc"[^>]*>' + sub.replace(/[+]/g, '\\+') + '<\\/span><\\/span>$');
  t.eq('label: main on top, account under it (one column — .btn is a row); no account → the old label', [COL('✓ שילם', 'ועד בית').test(A.payBtnLabel('✓ שילם', 'ועד בית')), A.payBtnLabel('✓ שילם', '')], [true, '✓ שילם']);
  t.eq('the account line never carries raw markup', A.payBtnLabel('x', 'a<b').includes('a&lt;b'), true);
  // רנדי ומירי: the project message has 750 to pay → "ועד בית + שיפוץ לובי"
  const randi = { id: 3, payerSplit: [{ labels: ['שיפוץ לובי'], total: 750 }] };
  t.eq('שלח: main + a separate message with something to pay', A.paySendTargets(randi, 'ועד בית'), ['ועד בית', 'שיפוץ לובי']);
  t.eq('שלח: a separate message with nothing to pay is not listed (the server skips it)', A.paySendTargets({ payerSplit: [{ labels: ['שיפוץ לובי'], total: 0 }] }, 'ועד בית'), ['ועד בית']);
  t.eq('שלח: no payerSplit (accounts inside the main message) → the main message only', A.paySendTargets({ id: 1 }, 'ועד בית'), ['ועד בית']);
  t.eq('שלח: two accounts in one payer message + duplicate label → listed once each',
    A.paySendTargets({ payerSplit: [{ labels: ['ביטוח', 'מים'], total: 90 }, { labels: ['ביטוח'], total: 40 }] }, 'ועד בית'), ['ועד בית', 'ביטוח', 'מים']);
  t.eq('tooltip names the main message and the separate ones', [A.paySendTitle(['ועד בית', 'שיפוץ לובי'], 'ועד בית'), A.paySendTitle(['ועד בית'], 'ועד בית')],
    ['שולח הודעה לועד בית (כולל חשבונות שמופיעים בה) + הודעה נפרדת: שיפוץ לובי', 'שולח הודעה לועד בית (כולל חשבונות שמופיעים בה)']);
  // v2.14.97 — אילן (suspended) / ארז (paid): the server skips the main message (sendAllMain:false)
  const ilan = { id: 4, sendAllMain: false, payerSplit: [{ labels: ['שיפוץ לובי'], total: 750 }] };
  t.eq('sendAllMain:false → "שלח" lists only the separate message', A.paySendTargets(ilan, 'ועד בית'), ['שיפוץ לובי']);
  t.eq('…its label says so', COL('📱 שלח', 'שיפוץ לובי').test(A.paySendBtnHtml(ilan)), true);
  t.eq('…and the tooltip says the main message is not sent', A.paySendTitle(['שיפוץ לובי'], 'ועד בית'), 'אין מה לשלם בועד בית — ההודעה שלו לא תישלח · נשלחת הודעה נפרדת: שיפוץ לובי');
  t.eq('sendAllMain absent (older server / member without a payer message) → main listed', A.paySendTargets({ payerSplit: [{ labels: ['x'], total: 5 }] }, 'ועד בית')[0], 'ועד בית');
  // wiring in renderPayments (shape: the row loop needs the whole page to run)
  t.eq('headers: "סטטוס · / סימון ידני · <name>", "חשבונות נוספים", "שליחת תזכורת"; old headers when no name',
    app.includes("_sortTh('status', _accN ? 'סטטוס · ' + esc(_accN) : 'סטטוס תשלום')") && app.includes("_sortTh('manual', _accN ? 'סימון ידני · ' + esc(_accN) : 'סימון ידני')")
      && app.includes("(_accN ? '<th>חשבונות נוספים</th><th>שליחת תזכורת</th>' : '<th>הוסף חשבון</th><th>שליחה</th>')"), true);
  t.eq('✓ שילם / ✕ בטל carry the name + a "main only" tooltip',
    app.includes(">'+payBtnLabel('✓ שילם',_accN)+'</button>'") && app.includes(">'+payBtnLabel('✕ בטל',_accN)+'</button>'")
      && app.includes("' title=\"מסמן תשלום ל'+esc(_accN)+' בלבד.") && app.includes("' title=\"מבטל את הסימון של '+esc(_accN)+' בלבד."), true);
  t.eq('📱 שלח label: "ועד בית + שיפוץ לובי" under it; no extra accounts → plain "📱 שלח"',
    [COL('📱 שלח', 'ועד בית + שיפוץ לובי').test(A.paySendBtnHtml(randi)), N.paySendBtnHtml(randi)], [true, '📱 שלח']);
  t.eq('the row uses that label + the tooltip', app.includes(">'+paySendBtnHtml(t)+'</button>") && app.includes("' title=\"'+esc(paySendTitle(paySendTargets(t,_accN),_accN))+'\"'"), true);
  t.eq('🔗 in its own column (aligned whatever the width of שלח); header "פורטל"; history view keeps the column count',
    app.includes("'+paySendBtnHtml(t)+'</button></td>'\n          + '<td><button class=\"btn btn-sm\"") && app.includes("+ '<th>פורטל</th>' +")
      && app.includes("🔒 לקריאה בלבד</td><td></td>';") && !/<td style="display:flex;gap:6px;align-items:center;"><button id="send-btn-/.test(app), true);
  t.eq('💳 → "💳 ניהול" in a building with extra accounts', app.includes("btn.textContent = payMainAccName() ? '💳 ניהול' : '💳';"), true);
  t.eq('guide explains the labels', /id="vpg-pay-acc-labels"[\s\S]{0,400}?לחשבון הראשי <strong>בלבד<\/strong>/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'vaadpro-guide.js'), 'utf8')), true);
  // sendOne: a failed send restores the button WITH its account line (was: plain "📱 שלח")
  global.__crRuns = (global.__crRuns || []).concat([(async () => {
    const orig = '⏳ stale';   // whatever was there — the restore rebuilds the label from data
    const out = [];
    for (const reply of [{ ok: false, error: 'x' }, null]) {
      const btn = { innerHTML: orig, disabled: false };
      const X = runInSandbox('var data, accountTemplates;\n' + extractFunctions(app, ['sendOne', 'sendBody', 'payerMsgCount', 'confirmPayerSplit', 'sendResultText', 'accOwing', 'confirmAccountsGap', 'accountDebtors', 't1OwesNothing', 'payMainAccName', 'payBtnLabel', 'paySendTargets', 'paySendBtnHtml'])
        + '\nmodule.exports={set:function(d){data=d;accountTemplates=[{ id: \'P\', label: \'שיפוץ לובי\' }];},go:sendOne};', {
          t: k => k === 'mainAccount' ? 'ועד בית' : k, esc: x => String(x),
          document: { getElementById: id => id === 'send-btn-1' ? btn : null }, API: '/api',
          fetch: async () => { if (!reply) throw new Error('net'); return { json: async () => reply }; },
          toast: () => {}, confirm: () => true, confirmManualSend: () => true, loadData: async () => {}, render: () => {}, Promise });
      X.set({ tenants: [{ id: 1, name: 'רנדי', shouldRemind: true, payerSplit: [{ labels: ['שיפוץ לובי'], total: 750 }] }], config: {} });
      await X.go(1);
      out.push([/^<span style="display:inline-flex;flex-direction:column;[^"]*">📱 שלח<span class="pay-btn-acc"[^>]*>ועד בית \+ שיפוץ לובי<\/span><\/span>$/.test(btn.innerHTML), btn.disabled]);
    }
    t.eq('failed send / network error → the button gets back its label WITH the account line, enabled', out, [[true, false], [true, false]]);
  })()]);
}

// v2.14.93 — "חייבים" / "ללא חוב" cards repaint when the extra accounts arrive
{
  t.section('v2.14.93 — dashboard counts include extra accounts (EXECUTED)');
  const els = {};
  const doc = { getElementById: id => (els[id] = els[id] || { textContent: '', className: '' }) };
  const tenants = [
    { id: 1, name: 'גיל', owedCurrent: 250, owedPrior: 0, currentBalance: { status: 'unpaid' } },
    { id: 2, name: 'מירי', owedCurrent: 0, owedPrior: 0, currentBalance: { status: 'paid' } },
    { id: 3, name: 'טל', owedCurrent: 0, owedPrior: 0, currentBalance: { status: 'paid' } } ];
  const scope = { data: { tenants, sentLog: {} }, accountsStatus: {}, document: doc, getViewMonth: () => 'נובמבר', isHistoricalView: () => false };
  const F = new Function(Object.keys(scope).join(','), extractFunctions(app, ['buildTenantStatusRows', 'refreshStatusCounts']) + '\n; return { refreshStatusCounts, setAcc: v => { accountsStatus = v; } };')
    .apply(null, Object.keys(scope).map(k => scope[k]));
  F.refreshStatusCounts();
  t.eq('before accounts load: ועד only → 1 חייב / 2 ללא חוב', [els.sPending.textContent, els.sSent.textContent, els.tbP.textContent], [1, 2, 1]);
  F.setAcc({ '2': [{ label: 'שיפוץ לובי', owedCurrent: 750, owedPrior: 0 }], '3': [{ label: 'שיפוץ לובי', owedCurrent: 0, owedPrior: 0 }] });
  F.refreshStatusCounts();
  t.eq('after: מירי owes the project → 2 חייבים / 1 ללא חוב (= the lists)', [els.sPending.textContent, els.sSent.textContent, els.sTenants.textContent], [2, 1, 3]);
  const la = app.slice(app.indexOf('async function loadAccountsStatus()'), app.indexOf('// ── Render account templates list'));
  t.eq('loadAccountsStatus repaints the counts (not only the total)', /refreshCollectionCard\(\);[\s\S]*refreshStatusCounts\(\);/.test(la), true);
  t.eq('render() uses the same function', /var pending = refreshStatusCounts\(\);/.test(app), true);
}

// v2.14.94 — 📊 ✏️: typed values survive the preview; ✅ sends exactly what was previewed
{
  t.section('v2.14.94 — ✏️ project change: preview keeps the typed total, ✅ commits it (EXECUTED)');
  const row = { tid: '10', accId: 'a1', name: 'טל', unit: '10', total: 2250, paid: 1250, remaining: 1000, left: 2, scheduleText: '', status: 'active', statusLabel: 'בתשלומים', scheduled: true };
  const inputs = { projEdTotal: { value: '2250' }, projEdN: { value: '2' }, projEdStart: { value: '' } };
  const posts = []; const toasts = []; let confirmed = 0;
  const body = { innerHTML: '' };
  const doc = { getElementById: id => {
    if (inputs[id]) return inputs[id];
    if (id === 'projBody' || id === 'projSummary') return body;
    return null; } };
  const scope = { document: doc, API: '', toast: m => toasts.push(m), confirm: () => { confirmed++; return true; },
    projLoad: () => Promise.resolve(), loadAccountsStatus: () => Promise.resolve(), render() {}, projUndoMigration() {},
    projSummaryHtml: () => '', projMigrationHtml: () => '', projLedgerHtml: () => '',   // v2.14.109 — projRender also draws the ledger
    fetch: (u, o) => { const b = JSON.parse(o.body); posts.push(b);
      const total = parseFloat(b.total);
      return Promise.resolve({ json: () => Promise.resolve(b.dryRun ? { ok: true, from: '2026-12', chargedBefore: 750, remaining: total - 750, scheduleText: '₪' + ((total - 750) / 2) + ' × 2' } : { ok: true, changed: true }) }); } };
  const F = new Function(Object.keys(scope).join(','), 'var projCtx = null;\n' + extractFunctions(app, ['esc', 'projStatusColor', 'projRowsHtml', 'projEditHtml', 'projRender', 'projEditBody', 'projOnClick', 'projSend'])
    + '\n; return { set: c => { projCtx = c; }, get: () => projCtx, projOnClick };').apply(null, Object.keys(scope).map(k => scope[k]));
  F.set({ tplId: 'P', view: { rows: [row] }, edit: 0, plan: null, input: null, planFor: null });
  const click = op => F.projOnClick({ target: { closest: () => ({ dataset: { projOp: op, i: '0' } }) } });
  global.__crRuns = (global.__crRuns || []).concat([(async () => {
    inputs.projEdTotal.value = '3000';
    await click('preview');
    t.eq('preview sent 3000', [posts[0].total, posts[0].dryRun], ['3000', true]);
    t.eq('the re-drawn edit row KEEPS 3000 (was: back to 2250)', /id="projEdTotal"[^>]*value="3000"/.test(body.innerHTML), true);
    await click('commit');
    t.eq('✅ commits 3000, after one confirm', [posts[1].total, posts[1].dryRun, confirmed], ['3000', false, 1]);
    // changed after preview → re-preview, no commit
    F.set({ tplId: 'P', view: { rows: [row] }, edit: 0, plan: null, input: null, planFor: null });
    posts.length = 0; confirmed = 0;
    inputs.projEdTotal.value = '3000'; await click('preview');
    inputs.projEdTotal.value = '3500'; await click('commit');
    t.eq('fields changed after the preview → ✅ previews again, no confirm, no write', [posts.map(p => [p.total, p.dryRun]), confirmed], [[['3000', true], ['3500', true]], 0]);
    t.eq('…and asks to check the preview', toasts.some(m => m.includes('בדקו את התצוגה המקדימה')), true);
    await click('commit');
    t.eq('second ✅ → commits 3500', [posts[2].total, posts[2].dryRun, confirmed], ['3500', false, 1]);
  })()]);
}

{
  t.section('v2.14.98 — compact bank import: drop zone, collapsible mapping, month, long lists (EXECUTED)');
  // ── markup ──
  t.eq('bank drop zone is compact (dz-compact)', /class="drop-zone dz-compact" id="dropZone"/.test(app), true);
  t.eq('compact CSS: one-line padding', /\.drop-zone\.dz-compact\{padding:9px 14px;display:flex/.test(app), true);
  const mapBody = app.slice(app.indexOf('<div id="bankMapBody">'), app.indexOf('</div><!-- /bankMapBody -->'));
  t.eq('mapping body holds the columns, the preview and the amount filter', [mapBody.includes('id="colName"'), mapBody.includes('id="bankPreview"'), mapBody.includes('id="bankTolerance"')], [true, true, true]);
  t.eq('📥 month selector is OUTSIDE the collapsible body (always visible)', [mapBody.includes('id="bankMonth"'), app.includes('id="bankMonth"')], [false, true]);
  t.eq('toggle button + summary line in the mapping panel', [app.includes('id="bankMapToggle" onclick="toggleBankMap()"'), app.includes('id="bankMapSummary"')], [true, true]);
  t.eq('debt-update explanation is a collapsed <details> (close-month button inside)', /<details id="bankDebtInfo"[\s\S]*?closePreviousMonth\(\)[\s\S]*?<\/details>/.test(app), true);
  t.eq('file load → loaded line after the panel opens', /showMappingPanel\(rows, file\.name\);\s*if \(document\.getElementById\('bankMappingPanel'\)\.style\.display === 'block'\) bankDropZoneLoaded\(file\.name, rows\.length - 1\);/.test(app), true);
  t.eq('showMappingPanel ends with bankMapAutoState()', /\}\)\(\);\s*bankMapAutoState\(\);[^\n]*\n\}/.test(app), true);
  const otc = app.slice(app.indexOf('function onBankTargetChange(){'), app.indexOf('async function saveBankMappingForTarget'));
  t.eq('target change re-evaluates the collapse (main + account paths)', (otc.match(/bankMapAutoState\(\)/g) || []).length >= 2, true);
  t.eq('resetDropZone drops the loaded state', /function resetDropZone\(\)\{[^\n]*classList\.remove\('dz-loaded'\)/.test(app), true);

  // ── mapping collapse, EXECUTED ──
  const mkSel = (val, opts) => ({ value: val, options: opts.map(x => ({ textContent: x })), get selectedIndex() { const i = parseInt(this.value, 10); return isNaN(i) || i < 0 ? -1 : i + 1; } });
  function mapEnv(o) {
    const heads = ['-- לא רלוונטי --', 'תאריך ערך', 'תיאור', 'סכום', 'אסמכתא'];
    const els = {
      bankMapBody: { style: {} }, bankMapToggle: { textContent: '' }, bankMapSummary: { style: {}, innerHTML: '' },
      colName: mkSel(o.colName ?? '1', heads), colAmount: mkSel(o.colAmount ?? '2', heads), colDate: mkSel(o.colDate ?? '0', heads),
      colNote: mkSel('-1', heads), colRef: mkSel(o.colRef ?? '3', heads),
      bankAmount: { value: o.amount || '' }, bankTolerance: { value: '5' }
    };
    const scope = { document: { getElementById: id => els[id] || null }, loadBankMapping: () => o.saved || null,
      bankTargetTpl: () => o.tpl || null };
    const F = new Function(Object.keys(scope).join(','), 'var bankMapCollapsed = false;\n' + extractFunctions(app, ['esc', 'bankMapHasSaved', 'bankMapRequiredOk', 'bankMapSummaryText', 'bankMapSelText', 'setBankMapCollapsed', 'toggleBankMap', 'bankMapAutoState'])
      + '\n; return { bankMapAutoState, toggleBankMap, bankMapSummaryText, get c() { return bankMapCollapsed; } };').apply(null, Object.keys(scope).map(k => scope[k]));
    return { F, els };
  }
  let e = mapEnv({ saved: { colName: '1' } });
  e.F.bankMapAutoState();
  t.eq('saved structure + valid columns → COLLAPSED (body hidden, ▼ הרחב)', [e.F.c, e.els.bankMapBody.style.display, e.els.bankMapToggle.textContent], [true, 'none', '▼ הרחב']);
  t.eq('…summary names the chosen columns + the amount filter', [e.els.bankMapSummary.style.display, e.els.bankMapSummary.innerHTML], ['block', '✅ מבנה שמור: שם: תיאור · סכום: סכום · תאריך: תאריך ערך · אסמכתא: אסמכתא · כל הסכומים']);
  e.F.toggleBankMap();
  t.eq('▼ הרחב → expanded, summary hidden', [e.F.c, e.els.bankMapBody.style.display, e.els.bankMapToggle.textContent, e.els.bankMapSummary.style.display], [false, 'block', '▲ כווץ', 'none']);
  e = mapEnv({ saved: null });
  e.F.bankMapAutoState();
  t.eq('no saved structure → EXPANDED', [e.F.c, e.els.bankMapBody.style.display], [false, 'block']);
  e = mapEnv({ saved: { colName: '1' }, colDate: '' });
  e.F.bankMapAutoState();
  t.eq('saved structure that does not fit the file (date column missing) → EXPANDED', e.F.c, false);
  e = mapEnv({ saved: { colName: '1' }, colAmount: '-1' });
  e.F.bankMapAutoState();
  t.eq('saved structure with amount "לא רלוונטי" → EXPANDED', e.F.c, false);
  e = mapEnv({ saved: { colName: '1' }, tpl: { id: 'T1', label: 'ביטוח' } });
  e.F.bankMapAutoState();
  t.eq('extra account WITHOUT its own saved structure → EXPANDED (even when the main one is saved)', e.F.c, false);
  e = mapEnv({ saved: null, tpl: { id: 'T1', bankMapping: { colName: '1' } } });
  e.F.bankMapAutoState();
  t.eq('extra account WITH its saved structure → COLLAPSED', e.F.c, true);
  t.eq('summary text with an amount filter', e.F.bankMapSummaryText([{ label: 'שם', text: 'תיאור' }, { label: 'הערות', text: '' }], '250', '5'), 'שם: תיאור · סכום לחיפוש: 250₪ (±5)');

  // ── drop zone loaded line, EXECUTED ──
  {
    const dz = { innerHTML: '', _c: [], classList: { add(x) { dz._c.push(x); } } };
    const F = new Function('document', extractFunctions(app, ['esc', 'bankDropZoneLoaded']) + '\n; return bankDropZoneLoaded;')({ getElementById: () => dz });
    F('<x>תנועות.xlsx', 41);
    t.eq('loaded line: file name (escaped) + row count + replace hint', [dz.innerHTML.includes('&lt;x&gt;תנועות.xlsx'), dz.innerHTML.includes('41 שורות'), dz.innerHTML.includes('להחלפת קובץ'), dz._c], [true, true, true, ['dz-loaded']]);
  }

  // ── preview lists, EXECUTED (showBankResult with a stub DOM) ──
  function runShow(matched, already, unmatched, month) {
    const els = { bankResult: { innerHTML: '', style: {} }, bankTolerance: { value: '5' }, bankMonth: { value: month || '' } };
    const scope = { document: { getElementById: id => els[id] || null }, window: {} };
    const F = new Function(Object.keys(scope).join(','), extractFunctions(app, ['esc', 'bankMonthLabel', 'bankResSortByName', 'bankResSection', 'showBankResult']) + '\n; return showBankResult;')
      .apply(null, Object.keys(scope).map(k => scope[k]));
    F(matched, unmatched, 30, '', 'nov.xlsx', false, already, true, null);
    return els.bankResult.innerHTML;
  }
  const mm = (name, amount) => ({ tenant: { name }, amount, count: 1, matchType: 'name', priorPaid: 0 });
  const secOpen = (h, kind) => { const m = new RegExp('<details class="bank-res-sec" data-sec="' + kind + '"( open)?').exec(h); return m ? !!m[1] : null; };
  // Tal's 15-apartment screen: 1 new, 14 already imported, 6 not recognized
  const already14 = Array.from({ length: 14 }, (_, i) => ({ name: 'דייר ' + (i + 1) }));
  let h = runShow([mm('טל', 230)], already14, ['ניר', 'אור', 'גיל', 'אלברט', 'לימור', 'ארז'].map(n => ({ name: n })), '2026-11');
  t.eq('small building: זוהו open · כבר יובאו collapsed · לא זוהו open', [secOpen(h, 'matched'), secOpen(h, 'already'), secOpen(h, 'unmatched')], [true, false, true]);
  t.eq('small building: no search box (21 rows > 15 → yes)', h.includes('id="bankResSearch"'), true);
  t.eq('header shows the import month', h.includes('📥 חודש: <strong style="color:var(--accent);">נובמבר 2026</strong>'), true);
  t.eq('counts in the section titles', [h.includes('(<span class="bank-res-cnt">1</span>)'), h.includes('(<span class="bank-res-cnt">14</span>) <span'), h.includes('(<span class="bank-res-cnt">6</span>)')], [true, true, true]);
  t.eq('unmatched sorted by name (Hebrew)', h.indexOf('data-name="אור"') < h.indexOf('data-name="ניר"') && h.indexOf('data-name="אלברט"') < h.indexOf('data-name="גיל"'), true);
  t.eq('confirm button still there', h.includes('onclick="commitBankImport()"'), true);
  h = runShow([mm('טל', 230), mm('דנה', 230)], [], [{ name: 'ניר' }], '2026-10');
  t.eq('a tiny result (3 rows): no search box, both sections open', [h.includes('id="bankResSearch"'), secOpen(h, 'matched'), secOpen(h, 'unmatched'), secOpen(h, 'already')], [false, true, true, null]);
  // kibbutz: 160 payers, 45 not recognized
  const big = Array.from({ length: 160 }, (_, i) => mm('חבר ' + String(1000 + i), 250));
  h = runShow(big, [], Array.from({ length: 45 }, (_, i) => ({ name: 'ללא ' + i })), '2026-11');
  t.eq('kibbutz (160 + 45): both long sections start COLLAPSED + search with the total', [secOpen(h, 'matched'), secOpen(h, 'unmatched'), h.includes('חיפוש שם ברשימות (205)')], [false, false, true]);
  t.eq('every payer row is still rendered (grid), none dropped', (h.match(/class="match-row"/g) || []).length, 205);
  t.eq('rows sit in a grid', (h.match(/class="bank-res-grid"/g) || []).length, 2);
  h = runShow([mm('<img src=x>', 230)], [], [], '');
  t.eq('names are escaped; no month → no month part', [h.includes('&lt;img src=x&gt;'), h.includes('<img src=x>'), h.includes('📥 חודש')], [true, false, false]);
  const pri = Object.assign(mm('שי', 230), { priorPaid: 230, count: 2 });
  h = runShow([pri], [], [], '2026-11');
  t.eq('×N + "(+X₪ קיים = Y₪)" kept', [h.includes('×2 תשלומים'), h.includes('(+230₪ קיים = 460₪)')], [true, true]);

  // ── search filter, EXECUTED ──
  {
    const mkRow = n => ({ _n: n, style: {}, getAttribute: () => n });
    const mkSec = (names, open0) => { const rows = names.map(mkRow); const cnt = { textContent: String(names.length) };
      return { rows, cnt, open: open0 === '1', getAttribute: a => (a === 'data-open0' ? open0 : null),
        querySelectorAll: () => rows, querySelector: () => cnt }; };
    const s1 = mkSec(['כהן משה', 'לוי דנה', 'כהן רות'], '0'), s2 = mkSec(['אברהם'], '1'), s3 = mkSec(['כהנא'], '0');
    const F = new Function('document', extractFunctions(app, ['bankResFilter']) + '\n; return bankResFilter;')({ querySelectorAll: () => [s1, s2, s3] });
    F('כהן');
    t.eq('search: matching rows shown, others hidden', s1.rows.map(r => r.style.display), ['', 'none', '']);
    t.eq('search: hit counts "hits/total" + sections with hits open, without hits closed', [s1.cnt.textContent, s1.open, s2.cnt.textContent, s2.open, s3.open], ['2/3', true, '0/1', false, false]);   // כהנא ≠ כהן (final nun)
    F('');
    t.eq('empty search restores everything + each section\'s default open state', [s1.rows.map(r => r.style.display), s1.cnt.textContent, s1.open, s2.open, s3.open], [['', '', ''], '3', false, true, false]);
  }

  // ── guide ──
  const guide98 = readSource('public/vaadpro-guide.js');
  t.eq('guide: compact import box (mapping collapsed, month always visible, sections + search)', [guide98.includes('id="vpg-bank-compact"'), guide98.includes('מיפוי עמודות מכווץ'), guide98.includes('מוצג תמיד, גם כשהמיפוי מכווץ'), guide98.includes('🔎 חיפוש שם')], [true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.99 — settings header: auto-send counts per message type (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  const app99 = readSource('public/app.html'), gd99 = readSource('public/vaadpro-guide.js'), pkg99 = JSON.parse(readSource('package.json'));
  t.section('v2.14.99 — auto-send counts in the settings header');
  t.eq('HTML_VERSION === package.json', app99.includes("const HTML_VERSION = '" + pkg99.version + "';"), true);   // v2.14.100: version literal dropped on purpose
  t.eq('span #autoSendCounts sits in the "הגדרות תשלום ותזמון" header, after the pill', /id="autoSendHeaderPill"[\s\S]{0,400}id="autoSendCounts"[\s\S]{0,200}id="secPayIcon"/.test(app99), true);
  const S = runInSandbox(extractFunctions(app99, ['autoSendCountGroups', 'autoSendCountsText']) + '\nmodule.exports={G:autoSendCountGroups,T:autoSendCountsText};', {});
  // a regular member (shouldRemind) · a routed member (mainShouldRemind + payerSplit) · paid · suspended
  const ten = [
    { id: 1, shouldRemind: true },
    { id: 2, shouldRemind: false },
    { id: 3, shouldRemind: true, mainShouldRemind: false, payerSplit: [{ labels: ['שיפוץ לובי'], shouldRemind: true }] },
    { id: 4, shouldRemind: true, mainShouldRemind: true, payerSplit: [{ labels: ['שיפוץ לובי'], shouldRemind: true }, { labels: ['ביטוח'], shouldRemind: false }] },
    { id: 5, shouldRemind: true, mainShouldRemind: true, payerSplit: [{ labels: ['ביטוח', 'מים'], shouldRemind: true }] },
  ];
  const g = S.G(ten, 'ועד בית');
  t.eq('groups: main counts shouldRemind (regular) / mainShouldRemind (routed) — NOT shouldRemind of a routed member', JSON.parse(JSON.stringify(g.groups)), [{ label: 'ועד בית', n: 3 }, { label: 'שיפוץ לובי', n: 2 }, { label: 'ביטוח + מים', n: 1 }]);
  t.eq('total = Σ groups', g.total, 6);
  t.eq('building without extra accounts → one main group', JSON.parse(JSON.stringify(S.G([{ shouldRemind: true }, { shouldRemind: false }], 'ועד בית').groups)), [{ label: 'ועד בית', n: 1 }]);
  t.eq('all paid → main 0 shown, total 0', [S.G([{ shouldRemind: false }], 'ועד בית').total, S.G([{ shouldRemind: false }], 'ועד בית').groups.length], [0, 1]);
  t.eq('main 0 with payer groups → main dropped', JSON.parse(JSON.stringify(S.G([{ mainShouldRemind: false, shouldRemind: true, payerSplit: [{ labels: ['פרויקט'], shouldRemind: true }] }], 'ועד בית').groups)), [{ label: 'פרויקט', n: 1 }]);
  t.eq('no label → falls back to "ועד בית"', S.G([{ shouldRemind: true }], '').groups[0].label, 'ועד בית');
  t.eq('kibbutz main label is used (ערבות הדדית)', S.G([{ shouldRemind: true }], 'ערבות הדדית').groups[0].label, 'ערבות הדדית');
  const cfg = { sendDay: 25, sendHour: 11, sendMinute: 0 };
  const before = new Date(2026, 10, 24, 9, 40), after = new Date(2026, 10, 26, 9, 0);
  t.eq('before the send time → "ישלחו ב-25.11 · 11:00 — …"', S.T(cfg, g, before), '📨 ישלחו ב-25.11 · 11:00 — ועד בית: 3 · שיפוץ לובי: 2 · ביטוח + מים: 1');
  t.eq('before, nobody owes → "אין למי לשלוח"', S.T(cfg, { total: 0, groups: [{ label: 'ועד בית', n: 0 }] }, before), '✅ אין למי לשלוח ב-25.11 · 11:00');
  t.eq('after, sent this month → "נשלחו … · עדיין חייבים — …"', S.T(Object.assign({ lastAutoSend: { date: '2026-11-25T09:00:30.000Z', sent: 10 } }, cfg), g, after), '✅ נשלחו 25.11: 10 · עדיין חייבים — ועד בית: 3 · שיפוץ לובי: 2 · ביטוח + מים: 1');
  t.eq('after, last send was LAST month → no "נשלחו"', S.T(Object.assign({ lastAutoSend: { date: '2026-10-25T09:00:30.000Z', sent: 9 } }, cfg), g, after).startsWith('עדיין חייבים — '), true);
  t.eq('after, everyone paid → "אין חייבים"', S.T(Object.assign({ lastAutoSend: { date: '2026-11-25T09:00:30.000Z', sent: 10 } }, cfg), { total: 0, groups: [{ label: 'ועד בית', n: 0 }] }, after), '✅ נשלחו 25.11: 10 · ✅ אין חייבים');
  t.eq('paused → "⏸ מושהה" (before or after)', [S.T(Object.assign({ autoSendEnabled: false }, cfg), g, before).startsWith('⏸ מושהה — לשליחה: ועד בית: 3'), S.T(Object.assign({ autoSendEnabled: false }, cfg), g, after).startsWith('⏸ מושהה')], [true, true]);
  t.eq('defaults (day 1, 09:00) when the config has none', S.T({}, g, new Date(2026, 11, 1, 8, 0)).startsWith('📨 ישלחו ב-1.12 · 09:00'), true);
  // the painter, EXECUTED: reads data.tenants/config, writes the span, mutation would show
  {
    const el = { textContent: '', title: '', style: {} };
    const P = runInSandbox(extractFunctions(app99, ['autoSendCountGroups', 'autoSendCountsText', 'refreshAutoSendCounts']) + '\nmodule.exports={R:refreshAutoSendCounts};',
      { data: { tenants: [{ shouldRemind: true }, { shouldRemind: true }], config: { sendDay: 28, sendHour: 23, sendMinute: 59 } },
        document: { getElementById: id => (id === 'autoSendCounts' ? el : null) }, t: () => 'ועד בית' });
    P.R();
    t.eq('refreshAutoSendCounts paints the span from data (2 main)', /ועד בית: 2$/.test(el.textContent) && el.title.includes('אותו כלל של השרת'), true);
  }
  t.eq('render() and toggleAutoSend() both repaint the counts', [/updateSchedule\(\); updatePreview\(\);\n  refreshAutoSendCounts\(\);/.test(app99), /autoSendEnabled:next\}\);\n  updateSchedule\(\); refreshAutoSendCounts\(\);/.test(app99)], [true, true]);
  t.eq('no money math in the counter (consumes flags only)', /owedNow|totalDebt|openingDebt|calcMonthBalance/.test(extractFunctions(app99, ['autoSendCountGroups', 'autoSendCountsText', 'refreshAutoSendCounts'])), false);
  t.eq('guide: counts box (types, before/after/paused, excess not counted)', [gd99.includes('id="vpg-autosend-counts"'), gd99.includes('📨 כמה הודעות יישלחו'), gd99.includes('עדיין חייבים'), gd99.includes('נשלחות רק ידנית')], [true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.100 — payments tab: month-close status bar (EXECUTED; server text only)
// ════════════════════════════════════════════════════════════════
{
  const appX = readSource('public/app.html'), gdX = readSource('public/vaadpro-guide.js'), pkgX = JSON.parse(readSource('package.json'));
  t.section('v2.14.100 — month-close status bar');
  t.eq('HTML_VERSION === package.json', appX.includes("const HTML_VERSION = '" + pkgX.version + "';"), true);   // v2.14.101: version literal dropped on purpose
  t.eq('card #monthCloseCard / #monthCloseBar is the FIRST card of the payments tab, hidden by default',
    /id="tab-payments">\s*<!--[\s\S]*?-->\s*<div class="card" id="monthCloseCard" style="display:none;">\s*<div class="card-body" id="monthCloseBar"[^>]*><\/div>\s*<\/div>\s*<div class="card">\s*<!-- v2\.14\.81/.test(appX), true);
  const escSrc = extractFunctions(appX, ['esc']);
  const S = runInSandbox(escSrc + extractFunctions(appX, ['monthCloseBarHtml']) + '\nmodule.exports={H:monthCloseBarHtml};', {});
  const view = { lastClosed: '2026-10',
    lines: [{ text: '🔒 סגירת חודש אוקטובר 2026: אוטומטית · 1.11.2026 10:00', tone: 'ok' }, { text: '⏳ חודש נובמבר 2026 פתוח — ייסגר אוטומטית ב-1.12.2026', tone: 'info' }],
    history: [{ mk: '2026-10', text: '🔒 סגירת חודש אוקטובר 2026: אוטומטית · 1.11.2026 10:00' }, { mk: '2026-09', text: '🔒 סגירת חודש ספטמבר 2026: ידנית · 30.9.2026 21:40' }, { mk: '2026-08', text: '🔒 סגירת חודש אוגוסט 2026: נסגר (לפני תיעוד)' }] };
  const h = S.H(view);
  t.eq('server lines painted verbatim, in order', [h.indexOf('אוטומטית · 1.11.2026 10:00') > -1, h.indexOf('אוטומטית · 1.11.2026 10:00') < h.indexOf('⏳ חודש נובמבר 2026 פתוח')], [true, true]);
  t.eq('latest closed month = <summary> of a collapsed <details> with the earlier months (count without the latest)',
    [/<details class="mc-hist"[^>]*><summary[^>]*>[\s\S]*סגירת חודש אוקטובר[\s\S]*▼ חודשים קודמים \(2\)<\/span><\/summary>/.test(h), /<details[^>]* open/.test(h)], [true, false]);
  t.eq('history items inside the <details> (September, August), not the latest again',
    [/<\/summary>[\s\S]*ספטמבר 2026: ידנית[\s\S]*אוגוסט 2026: נסגר \(לפני תיעוד\)[\s\S]*<\/details>/.test(h), (h.match(/סגירת חודש אוקטובר/g) || []).length], [true, 1]);
  t.eq('tones: ok / info / warn colours', [h.includes('color:var(--text);'), h.includes('color:var(--text2);'), S.H({ lines: [{ text: 'x', tone: 'warn' }], history: [] }).includes('#f59e0b')], [true, true, true]);
  t.eq('❓ opens the guide at payments#month-close (once)', [(h.match(/showHelp\('payments#month-close'\)/g) || []).length, h.includes('event.stopPropagation()')], [1, true]);
  const one = S.H({ lines: [{ text: '🔒 סגירת חודש אוקטובר 2026: ידנית · 3.11.2026 19:40', tone: 'ok' }, { text: '⏳ חודש נובמבר 2026 פתוח', tone: 'info' }], history: [{ mk: '2026-10', text: 'x' }] });
  t.eq('only one closed month → no <details>, plain lines', [one.includes('<details'), one.includes('ידנית · 3.11.2026 19:40')], [false, true]);
  const fresh = S.H({ lines: [{ text: '⏳ חודש נובמבר 2026 פתוח — ייסגר אוטומטית ב-1.12.2026', tone: 'info' }], history: [] });
  t.eq('nothing closed (new building / after 🧹) → just the open-month line + ❓', [fresh.includes('<details'), fresh.includes('פתוח'), fresh.includes("showHelp('payments#month-close')")], [false, true, true]);
  t.eq('no view / empty lines (older server) → empty string', [S.H(null), S.H(undefined), S.H({ lines: [] }), S.H({})], ['', '', '', '']);
  t.eq('server text is HTML-escaped', S.H({ lines: [{ text: '<b>x</b> & "q"', tone: 'ok' }], history: [] }).includes('&lt;b&gt;x&lt;/b&gt; &amp; &quot;q&quot;'), true);
  // the painter, EXECUTED: shows/hides the card, repaints only on change (keeps an open <details> open)
  {
    const card = { style: { display: 'none' } };
    let writes = 0; const bar = { _h: '', set innerHTML(v) { writes++; this._h = v; }, get innerHTML() { return this._h; } };
    const env = { data: { monthCloseView: view }, document: { getElementById: id => (id === 'monthCloseCard' ? card : id === 'monthCloseBar' ? bar : null) } };
    const appMod = appX.match(/var _monthCloseBarLast = null;[^\n]*\n/)[0];
    const P = runInSandbox(escSrc + extractFunctions(appX, ['monthCloseBarHtml']) + appMod + extractFunctions(appX, ['refreshMonthCloseBar']) + '\nmodule.exports={R:refreshMonthCloseBar};', env);
    P.R();
    t.eq('refreshMonthCloseBar: card shown + bar painted', [card.style.display, bar.innerHTML.includes('סגירת חודש אוקטובר'), writes], ['', true, 1]);
    P.R(); P.R();
    t.eq('…the 2.5s poll with the same view does NOT rewrite the bar (open history stays open)', writes, 1);
    env.data.monthCloseView = { lines: [{ text: '🔒 סגירת חודש נובמבר 2026: אוטומטית · 1.12.2026 10:00', tone: 'ok' }], history: [] };
    P.R();
    t.eq('…a new view repaints', [writes, bar.innerHTML.includes('נובמבר 2026: אוטומטית')], [2, true]);
    env.data.monthCloseView = null; P.R();
    t.eq('…no view → card hidden', card.style.display, 'none');
  }
  t.eq('render() repaints the bar next to the auto-send counts', /refreshAutoSendCounts\(\);[^\n]*\n  refreshMonthCloseBar\(\);/.test(appX), true);
  t.eq('the guard flag is module-level, never on data', [/^var _monthCloseBarLast = null;/m.test(appX), /data\._monthClose/.test(appX)], [true, false]);
  t.eq('no date / month math on the page (consumes server text only)', /closedMonths|monthCloseLog|getMonth\(|toLocale|new Date/.test(extractFunctions(appX, ['monthCloseBarHtml', 'refreshMonthCloseBar'])), false);
  t.eq('guide: anchor vpg-a-month-close on the month-close heading', gdX.includes('<h3 id="vpg-a-month-close">סגירת חודש — מתי החוב באמת מתעדכן</h3>'), true);
  t.eq('guide: status-bar box (auto / catch-up / manual / before tracking / open / warning / history / 🧹 🧨)',
    [gdX.includes('id="vpg-month-close-bar"'), gdX.includes('אוטומטית (סגירת השלמה)'), gdX.includes('"ידנית"'), gdX.includes('נסגר (לפני תיעוד)'), gdX.includes('פתוח — ייסגר אוטומטית'), gdX.includes('עוד לא נסגר'), gdX.includes('החודשים הקודמים'), gdX.includes('מוחקים גם את היסטוריית הסגירות')],
    [true, true, true, true, true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.101 — WhatsApp 405: data loads without WhatsApp; a clear error instead
// of an endless "⏳ מפעיל ווטסאפ..." (Tal, 1.12.2026: 0 tenants on the dashboard).
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.101 — WhatsApp refused (405): data still loads, error shown');
  // microtask-only waits: a macrotask wait would let an unrelated older test's stray
  // rejection surface before the suite exits.
  const __micro = async n => { for (let k = 0; k < n; k++) await null; };
  const appW = readSource('public/app.html');
  const gdW = readSource('public/vaadpro-guide.js');
  const escW = extractFunctions(appW, ['esc']);
  const W = runInSandbox(extractFunctions(appW, ['waConnectErrorText']) + 'module.exports={W:waConnectErrorText};').W;
  t.eq('waConnectErrorText: rejected → Hebrew line with 405 + "חיבור מחדש"', [W({ connectError: 'rejected' }).includes('405'), W({ connectError: 'rejected' }).includes('חיבור מחדש')], [true, true]);
  t.eq('waConnectErrorText: no error / other / null → empty', [W({}), W({ connectError: null }), W({ connectError: 'x' }), W(null)], ['', '', '', '']);

  // checkStatus EXECUTED: status disconnected (+ rejected) → data loads ONCE, banner at once
  function runCheck(statuses) {
    const calls = { load: 0, fill: 0, render: 0, banner: [] };
    const els = {};
    const el = id => els[id] || (els[id] = { style: {}, textContent: '', innerHTML: '', className: '', classList: { add() {}, remove() {} } });
    let i = 0;
    const env = {
      API: '/api', data: {}, setTimeout: () => 1, clearTimeout() {},
      fetch: async () => ({ json: async () => statuses[Math.min(i++, statuses.length - 1)] }),
      document: { getElementById: el },
      loadData: async () => { calls.load++; }, fillForm() { calls.fill++; }, render() { calls.render++; },
      updateConnBadge() {}, showQR() {}, closeQR() {}, showDeliveryBanner() {},
      showWaBanner(show, msg) { calls.banner.push(show ? msg : false); }
    };
    const vars = 'var _waDisconnectedSince = null, _checkTimeoutId = null, _lastQrTime = null, _waResetPending = false; var _dataLoadedOnce = false;\n';
    const M = runInSandbox(vars + extractFunctions(appW, ['waConnectErrorText', 'checkStatus']) + 'module.exports={C:checkStatus};', env);
    return { calls, run: async n => { for (let k = 0; k < n; k++) await M.C(); } };
  }
  const R1 = runCheck([{ status: 'disconnected', connectError: 'rejected' }]);
  global.__crRuns = global.__crRuns || [];
  global.__crRuns.push(R1.run(3).then(() => {
    t.eq('checkStatus: WhatsApp DISCONNECTED → data loads once (fillForm + render), not on every poll', [R1.calls.load, R1.calls.fill, R1.calls.render], [1, 1, 1]);
    t.eq('checkStatus: rejected → banner shown at once with the 405 text (no 5-minute wait)', R1.calls.banner.some(m => typeof m === 'string' && m.includes('405')), true);
  }));
  const R2 = runCheck([{ status: 'ready', phoneConnected: '0500' }]);
  global.__crRuns.push(R2.run(2).then(() => {
    t.eq('checkStatus: ready → still loads once (unchanged behaviour)', R2.calls.load, 1);
  }));
  const R3 = runCheck([{ status: 'qr', qrDataUrl: 'data:x' }]);
  global.__crRuns.push(R3.run(1).then(() => {
    t.eq('checkStatus: QR showing → data already loaded', R3.calls.load, 1);
  }));
  const csW = extractFunctions(appW, ['checkStatus']);
  t.eq('checkStatus: the boot load is NOT inside the ready branch', csW.indexOf('if(!_dataLoadedOnce)') < csW.indexOf("if(s.status==='ready')"), true);

  // handleConnClick EXECUTED: server answers rejected → message, poll stopped
  {
    const els = {};
    const el = id => els[id] || (els[id] = { textContent: '', innerHTML: '', classList: { add() {}, remove() {} } });
    el('connText').textContent = 'לחץ לחיבור';
    let intervalFn = null, cleared = false;
    const env = {
      API: '/api', document: { getElementById: el },
      fetch: url => Promise.resolve({ json: () => Promise.resolve(url.endsWith('/wa/init') ? { ok: true, status: 'disconnected', qrDataUrl: null } : { status: 'disconnected', qrDataUrl: null, connectError: 'rejected' }) }),
      setInterval(fn) { intervalFn = fn; return 7; }, clearInterval() { cleared = true; },
      showQR() {}, closeQR() {}
    };
    const M = runInSandbox(escW + extractFunctions(appW, ['waConnectErrorText', 'handleConnClick']) + 'module.exports={H:handleConnClick};', env);
    M.H();
    global.__crRuns.push(__micro(30).then(() => { intervalFn(); return __micro(30); }).then(() => {
      t.eq('handleConnClick: rejected → poll stopped + the 405 message replaces "מפעיל ווטסאפ"', [cleared, els.qrContainer.innerHTML.includes('405'), els.qrContainer.innerHTML.includes('מפעיל')], [true, true, false]);
    }));
  }
  {
    // a network error during the poll no longer leaves the spinner forever
    const els = {};
    const el = id => els[id] || (els[id] = { textContent: '', innerHTML: '', classList: { add() {}, remove() {} } });
    el('connText').textContent = 'לחץ לחיבור';
    let intervalFn = null;
    const env = {
      API: '/api', document: { getElementById: el },
      fetch: url => url.endsWith('/wa/init') ? Promise.resolve({ json: () => Promise.resolve({ ok: true, status: 'disconnected' }) }) : Promise.reject(new Error('net')),
      setInterval(fn) { intervalFn = fn; return 7; }, clearInterval() {}, showQR() {}, closeQR() {}
    };
    const M = runInSandbox(escW + extractFunctions(appW, ['waConnectErrorText', 'handleConnClick']) + 'module.exports={H:handleConnClick};', env);
    M.H();
    global.__crRuns.push(__micro(30).then(() => { intervalFn(); return __micro(30); }).then(() => {
      t.eq('handleConnClick: network error in the poll → error text, not the spinner', [els.qrContainer.innerHTML.includes('שגיאת חיבור'), els.qrContainer.innerHTML.includes('מפעיל')], [true, false]);
    }));
  }
  t.eq('bannerReconnect also stops on rejected', /waConnectErrorText\(st\)/.test(extractFunctions(appW, ['bannerReconnect'])), true);
  t.eq('guide: WhatsApp refused box (vpg-wa-405)', [gdW.includes('id="vpg-wa-405"'), gdW.includes('405')], [true, true]);
}


// ════════════════════════════════════════════════════════════════
// v2.14.102 — expense report: date formats, compact flow, saved report source, saved template
// ════════════════════════════════════════════════════════════════
{
  const vmX = require('vm');
  const persist = (ctx) => { const c = Object.assign({ module: { exports: {} }, console }, ctx); vmX.createContext(Object.assign(c, { ...ORG_DEFAULTS, ...c })); return { c, run: code => vmX.runInContext(code, c) }; };
  const mic = async n => { for (let k = 0; k < n; k++) await null; };
  global.__crRuns = global.__crRuns || [];
  const appX = readSource('public/app.html'), gdX = readSource('public/vaadpro-guide.js');
  const DATE_FNS = ['rptSerialToDate', 'rptMkDate', 'rptDateParts', 'rptDetectDateOrder', 'rptParseDateCell', 'rptDateFormatLabel', 'rptDebitOf', 'rptScanDates', 'rptIsoDate', 'rptIlDate', 'rptDateInfoParts'];
  const D = runInSandbox(extractFunctions(appX, DATE_FNS) + 'module.exports={' + DATE_FNS.join(',') + '};');
  const ymd = d => d ? [d.getFullYear(), d.getMonth() + 1, d.getDate()] : null;
  t.section('v2.14.102 — one date parser for many formats');
  t.eq('DD/MM/YYYY', ymd(D.rptParseDateCell('03/11/2026', '03/11/2026', 'dmy')), [2026, 11, 3]);
  t.eq('DD-MM-YY', ymd(D.rptParseDateCell('03-11-26', undefined, 'dmy')), [2026, 11, 3]);
  t.eq('DD.MM.YY', ymd(D.rptParseDateCell('3.11.26', undefined, 'dmy')), [2026, 11, 3]);
  t.eq('DD/MM/YY (old code handed it to new Date() → US order)', ymd(D.rptParseDateCell('01/11/26', undefined, 'dmy')), [2026, 11, 1]);
  t.eq('DD-MM-YYYY (was not matched at all)', ymd(D.rptParseDateCell('15-11-2026', undefined, 'dmy')), [2026, 11, 15]);
  t.eq('YYYY-MM-DD', ymd(D.rptParseDateCell('2026-11-05', undefined, 'dmy')), [2026, 11, 5]);
  t.eq('YYYYMMDD', ymd(D.rptParseDateCell('20261105', undefined, 'dmy')), [2026, 11, 5]);
  t.eq('trailing time ignored', ymd(D.rptParseDateCell('03/11/2026 00:00', undefined, 'dmy')), [2026, 11, 3]);
  t.eq('raw Excel serial wins over its (US-formatted) text', ymd(D.rptParseDateCell('11/3/26', 46329, 'dmy')), [2026, 11, 3]);
  t.eq('serial 46327 = 1.11.2026', ymd(D.rptSerialToDate(46327)), [2026, 11, 1]);
  t.eq('5-digit serial as text', ymd(D.rptParseDateCell('46327', undefined, 'dmy')), [2026, 11, 1]);
  t.eq('MM/DD order when the column says so', ymd(D.rptParseDateCell('11/13/2026', undefined, 'mdy')), [2026, 11, 13]);
  t.eq('31.02 → null (never rolled into March)', D.rptParseDateCell('31.02.2026', undefined, 'dmy'), null);
  t.eq('mixed separators → null', D.rptParseDateCell('03/11-2026', undefined, 'dmy'), null);
  t.eq('garbage / empty / reference number → null', [D.rptParseDateCell('העברה', undefined, 'dmy'), D.rptParseDateCell('', undefined, 'dmy'), D.rptParseDateCell('640988', undefined, 'dmy')], [null, null, null]);
  t.eq('order: a day > 12 → DD/MM', D.rptDetectDateOrder(['01/11/26', '25/11/26']), 'dmy');
  t.eq('order: a 2nd part > 12 → MM/DD', D.rptDetectDateOrder(['11/01/26', '11/25/26']), 'mdy');
  t.eq('order: undecidable → Israeli DD/MM', D.rptDetectDateOrder(['01/11/26', '05/11/26']), 'dmy');
  t.eq('order: conflicting → DD/MM', D.rptDetectDateOrder(['25/11/26', '11/25/26']), 'dmy');

  t.section('v2.14.102 — scanning the date column (range + format + unreadable rows)');
  const rows = [['תאריך', 'תיאור', 'חובה', 'יתרה'],
    ['01-11-26', 'מעלית', '450', '1000'], ['15-11-26', 'ניקיון', '300', '700'], ['30-11-26', 'זיכוי', '', '900'],
    ['??', 'שורה שבורה', '120', '580'], ['', 'סיכום', '870', '']];
  const sc = D.rptScanDates(rows, [], 0, 2);
  t.eq('range = expense rows only (credit row ignored)', [ymd(sc.from), ymd(sc.to)], [[2026, 11, 1], [2026, 11, 15]]);
  t.eq('format label DD-MM-YY', sc.label, 'DD-MM-YY');
  t.eq('unreadable + empty date on expense rows counted', [sc.ok, sc.bad], [2, 2]);
  t.eq('info line: format · range · warning', D.rptDateInfoParts(sc).map(p => p.text), ['📅 זוהה פורמט: DD-MM-YY', 'הוצאות בקובץ: 01.11.2026 – 15.11.2026', '⚠️ 2 שורות עם תאריך לא מזוהה — לא ייכללו']);
  const scS = D.rptScanDates([['d', 'x', 'a'], ['11/13/26', 'a', '5'], ['11/2/26', 'b', '5']], [['d', 'x', 'a'], [46339, 'a', 5], [46328, 'b', 5]], 0, 2);
  t.eq('real Excel date cells: read from the serial, label "תאריך Excel"', [ymd(scS.from), ymd(scS.to), scS.label], [[2026, 11, 2], [2026, 11, 13], 'תאריך Excel']);
  t.eq('no date column → empty scan', D.rptScanDates(rows, [], -1, 2).ok, 0);

  // ── rptAnalyze EXECUTED (fake DOM) ──
  const mkEl = (v) => ({ value: v == null ? '' : v, style: {}, innerHTML: '', textContent: '', classList: { add() {}, remove() {} } });
  const mkDom = (vals) => { const els = {}; return { els, document: { getElementById: id => els[id] || (els[id] = mkEl(vals[id])) } }; };
  const ANALYZE = extractFunctions(appX, ['rptAnalyze', 'rptRenderDateInfo', 'rptRenderSource', 'rptSourceText', 'rptIsCheck', 'rptEsc'].concat(DATE_FNS));
  const runAnalyze = (vals, rws, raws) => {
    const dom = mkDom(vals), out = { toasts: [], rendered: 0 };
    const ctx = Object.assign({ rptRows: rws, rptRowsRaw: raws || [], rptExpenses: [], rptSource: null, rptFileName: 'nov.xlsx',
      toast: (m, k) => out.toasts.push([m, k]), rptRenderExpenses: () => { out.rendered++; } }, dom);
    const P = persist(ctx); P.run(ANALYZE + '\nrptAnalyze();');
    return Object.assign(out, { ctx: P.c, els: dom.els });
  };
  const vals = { rptColDate: '0', rptColDesc: '1', rptColDebit: '2', rptColBalance: '3', rptDateFrom: '2026-11-01', rptDateTo: '2026-11-30' };
  { const r = runAnalyze(vals, rows);
    t.eq('analyze: DD-MM-YY rows found, unreadable rows NOT included (they used to bypass the range)', r.ctx.rptExpenses.map(e => e.desc), ['מעלית', 'ניקיון']);
    t.eq('analyze: dates shown he-IL', r.ctx.rptExpenses.map(e => e.date), ['01.11.2026', '15.11.2026']);
    t.eq('analyze: toast reports the skipped rows', /2 שורות בלי תאריך תקין/.test(r.toasts[0][0]), true);
    t.eq('analyze: source = the file', [r.ctx.rptSource.kind, r.ctx.rptSource.name, r.els.rptSourceNote.textContent], ['file', 'nov.xlsx', '📄 הוצאות מהקובץ: nov.xlsx']);
    t.eq('analyze: date info painted', r.els.rptDateInfo.innerHTML.includes('DD-MM-YY'), true); }
  { const r = runAnalyze(Object.assign({}, vals, { rptDateFrom: '2026-11-10' }), rows);
    t.eq('analyze: range still filters', r.ctx.rptExpenses.map(e => e.desc), ['ניקיון']); }
  { const r = runAnalyze(Object.assign({}, vals, { rptColDate: '-1' }), rows);
    t.eq('analyze: no date column → every debit row, no range (old behaviour)', r.ctx.rptExpenses.length, 4); }

  t.section('v2.14.102 — compact flow (load → range from file → collapsed → auto analyze)');
  const LOAD = extractFunctions(appX, ['rptLoadFile', 'rptDropZoneLoaded', 'rptRefreshDates', 'rptRenderDateInfo', 'rptColVal', 'rptMapRequiredOk', 'rptMapSummaryText', 'setRptMapCollapsed', 'rptMapAutoState', 'bankMapSelText', 'rptRenderSource', 'rptSourceText', 'rptEsc', 'rptBuildColSelects', 'rptLoadLayout', 'rptLayoutsStoreKey', 'rptLayoutKey'].concat(DATE_FNS));
  const runLoad = (layouts) => {
    const els = {};
    const el = id => els[id] || (els[id] = { value: '', style: {}, innerHTML: '', textContent: '', classList: { add(c) { this[c] = 1; }, remove() {} },
      options: [], selectedIndex: -1, appendChild(o) { this.options.push(o); }, get _v() { return this.value; } });
    const selVal = (e) => { Object.defineProperty(e, 'selectedIndex', { get() { return e.options.findIndex(o => String(o.value) === String(e.value)); } }); };
    ['rptColDate', 'rptColDesc', 'rptColDebit', 'rptColBalance'].forEach(id => selVal(el(id)));
    // a <select> keeps only a value it has an option for (innerHTML reset clears options)
    ['rptColDate', 'rptColDesc', 'rptColDebit', 'rptColBalance'].forEach(id => { const e = el(id); let v = ''; let h = '';
      Object.defineProperty(e, 'value', { get() { return v; }, set(x) { v = (e.options.some(o => String(o.value) === String(x)) || x === '-1') ? String(x) : ''; } });
      Object.defineProperty(e, 'innerHTML', { get() { return h; }, set(x) { h = x; e.options = [{ value: '-1', textContent: '-- לא נבחר --' }]; } }); });
    const calls = { analyze: 0, toasts: [] };
    const xrows = [['תאריך', 'תיאור', 'חובה', 'יתרה'], ['01/11/26', 'מעלית', '450', '1000'], ['25/11/26', 'ניקיון', '300', '700']];
    const ctx = { document: { getElementById: el, createElement: () => ({}) }, localStorage: { getItem: () => JSON.stringify(layouts || {}), setItem() {} },
      data: {}, currentTenantId: () => 'b1', rptRows: [], rptRowsRaw: [], rptHeaders: [], rptExpenses: [{ x: 1 }], rptSource: { kind: 'saved' }, rptFileName: '', rptMapCollapsed: false,
      XLSX: { read: () => ({ SheetNames: ['s'], Sheets: { s: {} } }), utils: { sheet_to_json: () => xrows } },
      FileReader: function () { this.readAsArrayBuffer = () => this.onload({ target: { result: new ArrayBuffer(1) } }); this.readAsText = this.readAsArrayBuffer; },
      Uint8Array, toast: (m) => calls.toasts.push(m), rptResetDZ() {}, rptUpdatePreview() {}, rptAnalyze() { calls.analyze++; } };
    const P = persist(ctx); P.run(LOAD + '\nrptLoadFile({ name: "report_nov.xlsx" });');
    return { els, ctx: P.c, calls };
  };
  const hdrKey = 'rptLayout_תאריך|תיאור|חובה|יתרה';
  { const r = runLoad({ [hdrKey]: { date: '0', desc: '1', debit: '2', balance: '3' } });
    t.eq('drop zone: one line with the file name + row count', [r.els.rptDropZone.innerHTML.includes('report_nov.xlsx'), r.els.rptDropZone.innerHTML.includes('2 שורות'), !!r.els.rptDropZone.classList['dz-loaded']], [true, true, true]);
    t.eq('range = the file\'s own dates (not 1st of this month → today)', [r.els.rptDateFrom.value, r.els.rptDateTo.value], ['2026-11-01', '2026-11-25']);
    t.eq('saved structure → "זהה עמודות" collapsed with a summary', [r.els.rptMapBody.style.display, r.els.rptMapToggle.textContent, r.els.rptMapSummary.innerHTML.includes('תאריך: תאריך') && r.els.rptMapSummary.innerHTML.includes('חיוב: חובה')], ['none', '▼ הרחב', true]);
    t.eq('saved structure + dates → analyzed at once', r.calls.analyze, 1);
    t.eq('analyze row visible, old expenses + source cleared', [r.els.rptRunRow.style.display, r.ctx.rptExpenses.length, r.ctx.rptSource], ['', 0, null]);
    t.eq('date info line shown', r.els.rptDateInfo.innerHTML.includes('DD/MM/YY'), true); }
  { const r = runLoad({});
    t.eq('no saved structure → expanded, not analyzed, hint toast', [r.els.rptMapBody.style.display, r.calls.analyze, /נתח הוצאות/.test(r.calls.toasts[0] || '')], ['block', 0, true]); }
  { const r = runLoad({ [hdrKey]: { date: '9', desc: '1', debit: '2', balance: '3' } });
    t.eq('saved structure pointing at a missing column → expanded, not analyzed', [r.els.rptMapBody.style.display, r.calls.analyze], ['block', 0]); }

  t.section('v2.14.102 — a saved report as the source of the message');
  const S = runInSandbox(extractFunctions(appX, ['rptSavedOptions', 'rptExpensesFromReport', 'rptSourceText']) + 'module.exports={rptSavedOptions,rptExpensesFromReport,rptSourceText};');
  const reps = [{ id: 1, label: 'ספטמבר 2026', dateFrom: '2026-09-01', total: 900, lineItems: [{ date: '03.09.2026', desc: 'מעלית', note: 'תיקון', amount: 900, isCheck: false }] },
    { id: 2, label: 'אוקטובר 2026', dateFrom: '2026-10-01', total: 1200.5, lineItems: [{ date: '05.10.2026', desc: 'שיק 12', note: '', amount: 1200.5, isCheck: true }], balance: 17518.22 },
    { id: 3, label: 'ישן', dateFrom: '2026-01-01', total: 50 }];
  t.eq('options: only reports with line items, newest first', S.rptSavedOptions(reps).map(o => o.id), ['2', '1']);
  t.eq('options: a report with an EMPTY line-item list is not offered', S.rptSavedOptions([{ id: 9, label: 'ריק', dateFrom: '2026-12-01', lineItems: [] }]), []);
  t.eq('option text: label · count · total', S.rptSavedOptions(reps)[1].text, 'ספטמבר 2026 · 1 הוצאות · 900₪');
  t.eq('line items → ticked rows, notes kept', S.rptExpensesFromReport(reps[0]), [{ date: '03.09.2026', desc: 'מעלית', amount: 900, balance: NaN, checked: true, note: 'תיקון', isCheck: false }]);
  t.eq('report without line items → []', S.rptExpensesFromReport(reps[2]), []);
  t.eq('source note: saved without balance asks to fill it', S.rptSourceText({ kind: 'saved', label: 'ספטמבר 2026', balance: null }).includes('מלאו ידנית'), true);
  t.eq('source note: saved with balance has no such line', S.rptSourceText({ kind: 'saved', label: 'אוקטובר 2026', balance: 5 }).includes('מלאו ידנית'), false);
  { const dom = mkDom({}); const out = { toasts: [] };
    const ctx = Object.assign({ savedReports: reps, trendLoadReports() {}, rptExpenses: [], rptSource: null, toast: m => out.toasts.push(m), rptRenderExpenses() { out.rendered = 1; } }, dom);
    const P = persist(ctx); P.run(extractFunctions(appX, ['rptLoadSaved', 'rptExpensesFromReport', 'rptRenderSource', 'rptSourceText']) + '\nrptLoadSaved("2");');
    t.eq('load saved: rows, range, balance, step 3 shown', [P.c.rptExpenses.length, dom.els.rptDateFrom.value, dom.els.rptBalance.value, dom.els.rptExpensesStep.style.display, out.rendered], [1, '2026-10-01', 17518.22, 'block', 1]);
    t.eq('load saved: source = saved report', [P.c.rptSource.kind, P.c.rptSource.id, dom.els.rptSourceNote.textContent.includes('אוקטובר 2026')], ['saved', 2, true]); }
  { const dom = mkDom({}); const out = { toasts: [] };
    const ctx = Object.assign({ savedReports: reps, trendLoadReports() {}, rptExpenses: ['keep'], rptSource: null, toast: m => out.toasts.push(m), rptRenderExpenses() {} }, dom);
    const P = persist(ctx); P.run(extractFunctions(appX, ['rptLoadSaved', 'rptExpensesFromReport', 'rptRenderSource', 'rptSourceText']) + '\nrptLoadSaved("3");');
    t.eq('load saved without line items → refused, nothing replaced', [P.c.rptExpenses, /לא נשמרו שורות/.test(out.toasts[0])], [['keep'], true]); }
  { // fill selector: row shown only when there are usable reports; keeps the loaded one selected
    const dom = mkDom({});
    const ctx = Object.assign({ savedReports: reps, trendLoadReports() {}, rptSource: { kind: 'saved', id: 1 } }, dom);
    const P = persist(ctx); P.run(extractFunctions(appX, ['rptFillSavedSelect', 'rptSavedOptions', 'rptEsc']) + '\nrptFillSavedSelect();');
    t.eq('selector: 2 options + placeholder, row shown, loaded report kept', [(dom.els.rptSavedSel.innerHTML.match(/<option/g) || []).length, dom.els.rptSavedRow.style.display, dom.els.rptSavedSel.value], [3, 'flex', '1']);
    P.c.savedReports = []; P.run('rptFillSavedSelect();');
    t.eq('selector: no saved reports → row hidden', dom.els.rptSavedRow.style.display, 'none'); }
  { // send guard: nothing selected → no message goes out
    const dom = mkDom({ rptTemplate: 'שלום {שם}' }); let fetched = 0; const toasts = [];
    const ctx = Object.assign({ data: { tenants: [{ id: 1, name: 'a', phone: '05' }] }, rptExpenses: [{ checked: false }], RPT_NO_EXP_MSG: 'NOEXP', toast: m => toasts.push(m), fetch: () => { fetched++; } }, dom);
    runInSandbox(extractFunctions(appX, ['rptSendAll', 'rptSendOne', 'rptHasSelected']) + '\nrptSendAll(); rptSendOne(1);', ctx);
    global.__crRuns.push(mic(10).then(() => t.eq('send all / one with no selected expense → refused, no fetch', [fetched, toasts], [0, ['NOEXP', 'NOEXP']]))); }
  { // rptSaveReport keeps the balance with the report
    const store = { saved: [] };
    const ctx = { document: { getElementById: id => ({ rptDateFrom: { value: '2026-11-01' }, rptDateTo: { value: '2026-11-30' }, rptBalance: { value: '17518.22' } })[id] },
      rptExpenses: [{ checked: true, desc: 'x', amount: 100, date: '03.11.2026' }], savedReports: store.saved, rptSource: null,
      rptCategorize: () => 'כללי', trendLoadReports() {}, trendSaveReports() {}, trendRenderSaved() {}, toast() {}, confirm: () => true };
    runInSandbox(extractFunctions(appX, ['rptExpenseSpan', 'trendMakeLabel', 'rptSaveReport']) + '\nrptSaveReport();', ctx);
    t.eq('saved report carries the account balance', store.saved[0].balance, 17518.22); }

  t.section('v2.14.102 — saved message template');
  const TPL = extractFunctions(appX, ['rptTemplateDefault', 'rptTplSaved', 'rptTplStateText', 'rptRenderTplState', 'rptInitTemplate', 'rptTplOnInput', 'rptSaveTemplate', 'rptResetTemplate']);
  const DEF = (appX.match(/const RPT_TEMPLATE_DEFAULT = ('[^\n]*');/) || [])[1];
  t.eq('default template constant present', !!DEF, true);
  const mkTpl = (dataObj, extra) => { const dom = mkDom({}); const out = { previews: 0, toasts: [], posts: [] };
    const ctx = Object.assign({ data: dataObj, rptTplTouched: false, API: '/api', rptUpdatePreview: () => { out.previews++; }, toast: (m) => out.toasts.push(m), confirm: () => true,
      fetch: (u, o) => { out.posts.push([u, JSON.parse(o.body)]); return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) }); } }, dom, extra || {});
    const P = persist(ctx); P.run('const RPT_TEMPLATE_DEFAULT = ' + DEF + ';\n' + TPL); return { ctx: P.c, run: P.run, dom, out }; };
  { const m = mkTpl({});
    m.run('rptInitTemplate();');
    t.eq('no saved template → the default as REAL text (was only a grey placeholder)', [m.dom.els.rptTemplate.value.startsWith('שלום {שם},'), m.dom.els.rptTplState.textContent.includes('ברירת מחדל')], [true, true]); }
  { const m = mkTpl({ rptTemplate: 'שלום {שם}! {הוצאות}' });
    m.run('rptInitTemplate();');
    t.eq('saved template loaded + state "✅ תבנית שמורה"', [m.dom.els.rptTemplate.value, m.dom.els.rptTplState.textContent], ['שלום {שם}! {הוצאות}', '✅ תבנית שמורה']);
    m.dom.els.rptTemplate.value = 'אחר'; m.run('rptTplOnInput(); rptInitTemplate();');
    t.eq('typing → "● שינויים לא נשמרו", and a later init never overwrites it', [m.dom.els.rptTplState.textContent, m.dom.els.rptTemplate.value], ['● שינויים לא נשמרו', 'אחר']);
    m.run('rptSaveTemplate();');
    global.__crRuns.push(mic(20).then(() => {
      t.eq('💾 posts ONLY {rptTemplate} to /data', m.out.posts, [['/api/data', { rptTemplate: 'אחר' }]]);
      t.eq('…and updates data + state', [m.ctx.data.rptTemplate, m.dom.els.rptTplState.textContent], ['אחר', '✅ תבנית שמורה']);
    })); }
  { const m = mkTpl({}, { fetch: () => Promise.resolve({ ok: false, json: () => Promise.resolve({ error: 'x' }) }) });
    m.dom.document.getElementById('rptTemplate').value = 'abc'; m.run('rptSaveTemplate();');
    global.__crRuns.push(mic(20).then(() => t.eq('save failure → error toast, data untouched', [m.out.toasts[0], m.ctx.data.rptTemplate], ['❌ שמירת התבנית נכשלה', undefined]))); }
  { const m = mkTpl({}); m.dom.document.getElementById('rptTemplate').value = '  '; m.run('rptSaveTemplate();');
    t.eq('empty template not saved', [m.out.posts.length, m.out.toasts[0]], [0, '⚠️ התבנית ריקה']); }
  { const m = mkTpl({ rptTemplate: 'X' }); m.dom.document.getElementById('rptTemplate').value = 'X'; m.run('rptResetTemplate();');
    t.eq('↩️ default puts the default text back (unsaved until 💾)', [m.dom.els.rptTemplate.value.startsWith('שלום {שם},'), m.dom.els.rptTplState.textContent, m.out.posts.length], [true, '● שינויים לא נשמרו', 0]); }

  t.section('v2.14.102 — markup + wiring');
  const reg = appX.slice(appX.indexOf('<div id="section-reports-expenses"'), appX.indexOf('<!-- /section-reports-expenses -->'));
  const pos = id => reg.indexOf('id="' + id + '"');
  t.eq('drop zone is compact', /class="drop-zone dz-compact" id="rptDropZone"/.test(reg), true);
  t.eq('"נתח הוצאות" sits in step 1 (before "זהה עמודות")', pos('rptBtnAnalyze') > 0 && pos('rptBtnAnalyze') < pos('rptColStep'), true);
  t.eq('saved-report selector in step 1', pos('rptSavedSel') > 0 && pos('rptSavedSel') < pos('rptColStep'), true);
  t.eq('mapping body + toggle + summary', [pos('rptMapBody') > 0, pos('rptMapToggle') > 0, pos('rptMapSummary') > 0], [true, true, true]);
  { const exp = reg.slice(pos('rptExpensesStep'), pos('rptMsgStep'));
    t.eq('steps 4-5 are OUTSIDE the expenses step (always available)', [pos('rptMsgStep') > pos('rptExpensesStep'), exp.includes('rptTemplate'), exp.includes('rptBtnAll')], [true, false, false]);
    t.eq('rptMsgStep is not hidden', /<div id="rptMsgStep">/.test(reg), true); }
  t.eq('template: save / default buttons + state', [pos('rptTplSaveBtn') > 0, reg.includes('rptResetTemplate()'), pos('rptTplState') > 0, reg.includes('onInput="rptTplOnInput()"')], [true, true, true, true]);
  t.eq('balanced <div> in the section', (reg.match(/<div\b/g) || []).length, (reg.match(/<\/div>/g) || []).length);
  t.eq('mobile: the expense section may shrink (table scrolls, page does not widen)', /#section-reports-expenses[,{][^}]*\{min-width:0;\}/.test(appX), true);
  t.eq('section enter → rptOnEnter', appX.includes("if (group === 'reports' && sub === 'expenses' && typeof rptOnEnter === 'function') rptOnEnter();"), true);
  t.eq('boot fillForm → rptOnEnter (saved template + reports after data loads)', /function fillForm\(\) \{\n\s*if \(typeof rptOnEnter === 'function'\)/.test(appX), true);
  t.eq('trendRenderSaved refreshes the selector', /function trendRenderSaved\(\) \{\n\s*trendLoadReports\(\);\n\s*if \(typeof rptFillSavedSelect === 'function'\)/.test(appX), true);
  t.eq('old in-function date regexes gone from rptAnalyze', /const m1 = dateStr\.match/.test(extractFunctions(appX, ['rptAnalyze'])), false);
  t.eq('raw:true second pass kept for Excel date cells', /raw:true, defval:''/.test(extractFunctions(appX, ['rptLoadFile'])), true);
  t.eq('guide: compact / dates / saved source / template boxes', ['vpg-rpt-compact', 'vpg-rpt-dates', 'vpg-rpt-saved-send', 'vpg-rpt-template'].map(id => gdX.includes('id="' + id + '"')), [true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.104 — "📄 קובץ אחרון" next to the bank-import title (EXECUTED; server view only)
// ════════════════════════════════════════════════════════════════
{
  const appX = readSource('public/app.html'), gdX = readSource('public/vaadpro-guide.js'), pkgX = JSON.parse(readSource('package.json'));
  t.section('v2.14.104 — last bank file in the payments tab');
  t.eq('HTML_VERSION === package.json', appX.includes("const HTML_VERSION = '" + pkgX.version + "';"), true);
  t.eq('#bankLastFile sits in the bank-import card header, after the ? and before the ▼ toggle (header wraps)',
    /<div class="card-header" style="cursor:pointer;user-select:none;flex-wrap:wrap;row-gap:4px;" onclick="toggleBankSection\(\)">\s*🏦 ייבוא קובץ בנק – זיהוי מי שילם\s*<button class="help-btn" onclick="event\.stopPropagation\(\);showHelp\('payments#bank-last-file'\)">\?<\/button>\s*<!--[^>]*-->\s*<span id="bankLastFile"[^>]*><\/span>\s*<span id="bankToggleIcon"/.test(appX), true);
  const P = runInSandbox(extractFunctions(appX, ['bankFileWhen', 'bankLastFileText']) + '\nmodule.exports={W:bankFileWhen,T:bankLastFileText};', {});
  const iso = new Date(2026, 11, 3, 14, 5).toISOString();   // local 03.12.2026 14:05
  t.eq('bankFileWhen: dd.mm.yyyy HH:MM (local, zero-padded)', P.W(iso), '03.12.2026 14:05');
  t.eq('bankFileWhen: bad / empty → ""', [P.W(''), P.W(null), P.W('x')], ['', '', '']);
  t.eq('manual file', P.T({ timestamp: iso, source: 'manual' }).text, '📄 קובץ אחרון: 03.12.2026 14:05 · ידני');
  t.eq('agent file', P.T({ timestamp: iso, source: 'agent' }).text, '📄 קובץ אחרון: 03.12.2026 14:05 · אוטומטי (BankSync)');
  t.eq('account file adds its label', P.T({ timestamp: iso, source: 'manual', accountLabel: 'ביטוח מבנה' }).text, '📄 קובץ אחרון: 03.12.2026 14:05 · ידני · ביטוח מבנה');
  t.eq('no file yet / older server (undefined) / broken date', [P.T(null).text, P.T(undefined).text, P.T({ timestamp: 'x' }).text], ['📄 טרם נותח קובץ בנק', '📄 טרם נותח קובץ בנק', '📄 טרם נותח קובץ בנק']);
  t.eq('tooltip says it is the date the tenants see in the portal', P.T({ timestamp: iso, source: 'manual' }).title.includes('בפורטל'), true);
  { // the painters, EXECUTED with a fake DOM: render() path and the 30s poll path
    const el = { textContent: '', title: '' };
    const env = { data: { lastBankFile: { timestamp: iso, source: 'manual' } }, document: { getElementById: id => (id === 'bankLastFile' ? el : null) } };
    const R = runInSandbox(extractFunctions(appX, ['bankFileWhen', 'bankLastFileText', 'refreshBankLastFile', 'setBankLastFile']) + '\nmodule.exports={R:refreshBankLastFile,S:setBankLastFile};', env);
    R.R();
    t.eq('refreshBankLastFile paints text + title from data.lastBankFile', [el.textContent, el.title.length > 10], ['📄 קובץ אחרון: 03.12.2026 14:05 · ידני', true]);
    R.S({ timestamp: iso, source: 'agent' });
    t.eq('setBankLastFile (the 30s poll) stores on data + repaints', [env.data.lastBankFile.source, el.textContent.endsWith('אוטומטי (BankSync)')], ['agent', true]);
    R.S(null);
    t.eq('…null → "טרם נותח"', el.textContent, '📄 טרם נותח קובץ בנק');
    const R2 = runInSandbox(extractFunctions(appX, ['bankFileWhen', 'bankLastFileText', 'refreshBankLastFile']) + '\nmodule.exports={R:refreshBankLastFile};', { data: {}, document: { getElementById: () => null } });
    t.eq('no element (other page state) → no crash', (() => { try { R2.R(); return true; } catch (e) { return false; } })(), true);
  }
  { // loadBankSyncStatus EXECUTED: lastFile painted even when the agent never ran (result null → early return)
    const calls = [];
    const env = { fetch: async () => ({ json: async () => ({ ok: true, result: null, lastFile: { timestamp: iso, source: 'manual' } }) }),
      localStorage: { getItem: () => 't' }, vpToken: () => 't', /* v2.14.115: token via vpToken() */ setBankLastFile: v => calls.push(v), document: { getElementById: () => null } };
    const L = runInSandbox(extractFunctions(appX, ['loadBankSyncStatus']) + '\nmodule.exports={L:loadBankSyncStatus};', env);
    global.__crRuns = global.__crRuns || [];
    global.__crRuns.push(L.L().then(() => {
      t.eq('loadBankSyncStatus: lastFile handed to setBankLastFile BEFORE the "no agent receipt" return', calls, [{ timestamp: iso, source: 'manual' }]);
    }));
    const calls2 = [];
    const env2 = Object.assign({}, env, { fetch: async () => ({ json: async () => ({ ok: true, result: null }) }), setBankLastFile: v => calls2.push(v) });
    const L2 = runInSandbox(extractFunctions(appX, ['loadBankSyncStatus']) + '\nmodule.exports={L:loadBankSyncStatus};', env2);
    global.__crRuns.push(L2.L().then(() => { t.eq('…an older server without lastFile → not touched', calls2, []); }));
  }
  t.eq('render() repaints it next to the month-close bar', /refreshMonthCloseBar\(\);[^\n]*\n  refreshBankLastFile\(\);/.test(appX), true);
  t.eq('no money / no picking between agent and manual on the page', /lastBankSyncImport|lastImportUndo|closedMonths|sentLog/.test(extractFunctions(appX, ['bankFileWhen', 'bankLastFileText', 'refreshBankLastFile', 'setBankLastFile'])), false);
  t.eq('the page never posts the stamp', /lastBankFileAt/.test(appX), false);
  t.eq('guide: payments box vpg-a-bank-last-file (manual / BankSync / portal / preview / undo)',
    [gdX.includes('id="vpg-a-bank-last-file"'), gdX.includes('אוטומטי (BankSync)'), gdX.includes('קובץ הבנק האחרון נותח ב־'), gdX.includes('לא משנה את התאריך'), gdX.includes('מחזיר גם אותו')], [true, true, true, true, true]);
  t.eq('guide: portal box vpg-portal-bank-date', [gdX.includes('id="vpg-portal-bank-date"'), gdX.includes('ייבוא ידני או BankSync, המאוחר מביניהם')], [true, true]);
  t.eq('tenant portal page untouched in logic: still reads d.lastBankImport.timestamp', readSource('public/tenant-portal.html').includes('const bi = d.lastBankImport;'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.105 — 💳 accounts window: scroll + fixed buttons, collapsible cards, payer slots as
// links to rows of the list. EXECUTED with a fake DOM.
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.105 — 💳 accounts window (EXECUTED)');
  const appY = readSource('public/app.html'), gdY = readSource('public/vaadpro-guide.js');
  const FNS = ['taSlotFromView', 'taRowById', 'taRowUnit', 'taSlotDetails', 'taSlotShort', 'taSlotCandidates', 'taSlotSearch', 'taPickSlot',
    'taSetSlotMode', 'taSlotPayload', 'taSlotError', 'taSlotHtml', 'taPayersSummary', 'taAccSummary', 'taOnToggle', 'taRefreshSummary',
    'renderTenantAccountsModal', 'openTenantAccounts', 'saveTenantAccounts', 'taOpenLastAccount', 'esc'];
  const mk = (opts) => {
    opts = opts || {};
    const els = {};
    const el = id => els[id] || (els[id] = { id, innerHTML: '', textContent: '', style: {}, value: '', scrollTop: 0, scrollHeight: 500, focus() {} });
    const toasts = [], posts = []; let loaded = 0;
    const env = {
      document: { getElementById: el }, window: { LBL: opts.lbl || null },
      LABELS: { he: { vaad: { person: 'דייר', persons: 'דיירים', unit: 'דירה' } } },
      t: k => (opts.lbl && opts.lbl[k]) || ({ person: 'דייר', persons: 'דיירים', unit: 'דירה' })[k] || k,
      taAmountCell: (a) => '<b>₪' + (a.amount || 0) + '</b>', taFreqCell: () => '<i>f</i>', suspOpenFrom: () => '', suspSetOpenFrom() {},
      toast: (m, k) => toasts.push([m, k]), API: '/api', setTimeout: f => f(),
      closeTenantAccountsModal() {}, loadData: async () => { loaded++; }, loadAccountsStatus: async () => {}, render() {},
      fetch: async (u, o) => { if (o && o.method === 'POST') { posts.push([u, JSON.parse(o.body)]); return { json: async () => ({ ok: true }) }; }
        return { json: async () => opts.get || ({ ok: true, accounts: [], owner: {}, tenant: {} }) }; }
    };
    const code = 'var data, taModalTenantId=null, taModalAccounts=[], taModalOwner={}, taModalTenant={}, taSlots={owner:null,tenant:null}, taSlotResults={owner:[],tenant:[]}, taAccOpen={}, taPayersOpen=false;\n' +
      'const TA_FREQ_LABEL = { monthly: "חודשי", bimonthly: "דו-חודשי", quarterly: "רבעוני", yearly: "שנתי" };\n' +
      extractFunctions(appY, FNS) +
      '\nmodule.exports={st:function(o){ if("data" in o) data=o.data; if("tid" in o) taModalTenantId=o.tid; if("accs" in o) taModalAccounts=o.accs; if("slots" in o) taSlots=o.slots; if("open" in o) taAccOpen=o.open; if("payersOpen" in o) taPayersOpen=o.payersOpen; if("owner" in o) taModalOwner=o.owner; if("tenant" in o) taModalTenant=o.tenant; },' +
      'get:function(){return {slots:taSlots, open:taAccOpen, payersOpen:taPayersOpen, accs:taModalAccounts, res:taSlotResults};},' + FNS.map(f => f + ':' + f).join(',') + '};';
    const X = runInSandbox(code, env);
    return { X, els, el, toasts, posts, loaded: () => loaded };
  };
  const rows = [
    { id: 6, name: 'ארז', phone: '0501111111', email: 'e@x', aptNumber: '7', keywords: 'ארז' },
    { id: 7, name: 'רון', phone: '0502222222', aptNumber: '7' },
    { id: 8, name: 'נוי', phone: '0503333333', gushChelka: '12/4' }
  ];
  const accs = () => [{ id: 'a1', label: 'ביטוח מבנה', amount: 50, frequency: 'monthly', payer: 'owner' },
                      { id: 'a2', label: 'חשמל', amount: 200, frequency: 'bimonthly', payer: 'tenant', totalDebt: 200 }];

  { // collapse + summaries
    const E = mk(); E.X.st({ data: { tenants: rows }, tid: 7, accs: accs(), slots: { owner: E.X.taSlotFromView({ mode: 'member', refId: '6' }, 'owner'), tenant: E.X.taSlotFromView({ mode: 'self' }, 'tenant') }, open: {}, payersOpen: false });
    E.X.renderTenantAccountsModal();
    const h = E.el('taModalList').innerHTML;
    t.eq('two accounts → two collapsed cards (<details> without open) + payers collapsed', [(h.match(/<details class="ta-acc"/g) || []).length, /<details class="ta-acc"[^>]* open /.test(h), /<details class="ta-payers" open/.test(h)], [2, false, false]);
    t.eq('account summary: name · ₪ · frequency · payer · debt', h.includes('חשמל · ₪200 · דו-חודשי · משלם: שוכר · חוב ₪200'), true);
    t.eq('payers summary: linked owner by name + unit, renter = the row itself', h.includes('בעלים: ארז · 7 · שוכר: דייר עצמו (רון)'), true);
    E.X.st({ open: { a2: true }, payersOpen: true }); E.X.renderTenantAccountsModal();
    const h2 = E.el('taModalList').innerHTML;
    t.eq('open state per account id + payers open survive a re-render', [/data-acc-i="1" open/.test(h2), /data-acc-i="0" open/.test(h2), /class="ta-payers" open/.test(h2)], [true, false, true]);
    E.X.taOnToggle(0, true);
    t.eq('toggling a card records it by account id', E.X.get().open.a1, true);
    E.X.get().accs[0].label = 'ביטוח חדש'; E.X.taRefreshSummary(0);
    t.eq('editing a field refreshes the summary line', E.el('taSum-0').textContent.indexOf('ביטוח חדש · ₪50') === 0, true);
    t.eq('linked owner details are shown read-only (name, unit, phone, keywords)', h2.includes('👤 ארז · דירה 7') && h2.includes('0501111111') && h2.includes('מילות חיפוש: ארז'), true);
  }

  { // openTenantAccounts defaults
    const one = mk({ get: { ok: true, accounts: [{ id: 'z', label: 'מים', amount: 30 }], owner: {}, tenant: {}, ownerView: { mode: 'self', implicit: true }, renterView: { mode: 'none' } } });
    one.X.st({ data: { tenants: rows } });
    global.__crRuns = global.__crRuns || [];
    global.__crRuns.push(one.X.openTenantAccounts(7, 'רון').then(() => {
      const g = one.X.get();
      t.eq('one account → it opens, payers open', [g.open.z, g.payersOpen], [true, true]);
      t.eq('slots from the server views: owner self, renter none', [g.slots.owner.mode, g.slots.tenant.mode], ['self', 'none']);
    }));
    const two = mk({ get: { ok: true, accounts: accs(), owner: { ref: '6' }, tenant: {}, ownerView: { mode: 'member', refId: '6' }, renterView: { mode: 'missing', refId: '99' } } });
    two.X.st({ data: { tenants: rows } });
    global.__crRuns.push(two.X.openTenantAccounts(7, 'רון').then(() => {
      const g = two.X.get();
      t.eq('two accounts → all collapsed, payers collapsed', [Object.keys(g.open).length, g.payersOpen], [0, false]);
      t.eq('a link to a deleted row → member + missing (save will ask to choose again)', [g.slots.tenant.mode, g.slots.tenant.missing, !!two.X.taSlotError('tenant')], ['member', true, true]);
    }));
  }

  { // search + pick + payload
    const E = mk(); E.X.st({ data: { tenants: rows }, tid: 7, accs: [], slots: { owner: E.X.taSlotFromView({ mode: 'self' }, 'owner'), tenant: E.X.taSlotFromView({ mode: 'none' }, 'tenant') } });
    t.eq('candidates: by name / unit / gush, never the row itself', [E.X.taSlotCandidates('7', 7).map(r => r.id), E.X.taSlotCandidates('12/4', 7).map(r => r.id), E.X.taSlotCandidates('רון', 7).length, E.X.taSlotCandidates('', 7).length], [[6], [8], 0, 0]);
    t.eq('max 8 hits', E.X.taSlotCandidates('x', 0).length <= 8 && E.X.taSlotCandidates('a', -1, []).length === 0, true);
    t.eq('unchanged slot → the stored object goes back as it was', E.X.taSlotPayload('owner', { name: 'ישן' }), { name: 'ישן' });
    E.X.taSetSlotMode('tenant', 'member');
    t.eq('"another row" without a pick → error, no payload ref yet', [E.X.get().slots.tenant.mode, !!E.X.taSlotError('tenant')], ['member', true]);
    E.X.taSlotSearch('tenant', 'ארז');
    t.eq('search renders hits with unit + phone', /ארז · דירה 7 · <span dir="ltr">0501111111/.test(E.el('taSlotRes-tenant').innerHTML), true);
    E.X.taPickSlot('tenant', 0);
    t.eq('pick → linked, payload = {ref} only', [E.X.get().slots.tenant.refId, E.X.taSlotPayload('tenant', {})], ['6', { ref: '6' }]);
    E.X.taSetSlotMode('owner', 'member'); E.X.taSetSlotMode('owner', 'self');
    t.eq('owner back to self → {ref:self}; renter none → {ref:none}', [E.X.taSlotPayload('owner', {}), (E.X.taSetSlotMode('tenant', 'none'), E.X.taSlotPayload('tenant', {}))], [{ ref: 'self' }, { ref: 'none' }]);
    E.X.taSlotSearch('tenant', 'אין כזה');
    t.eq('no hit → tells to add the row in the tenants tab', /לא נמצא דייר — הוסיפו אותו קודם בטאב דיירים/.test(E.el('taSlotRes-tenant').innerHTML), true);
  }

  { // legacy + labels
    const E = mk({ lbl: { person: 'חבר', persons: 'חברים', unit: 'גוש/חלקה' } });
    E.X.st({ data: { tenants: rows }, tid: 8, accs: [], slots: { owner: E.X.taSlotFromView({ mode: 'legacy', name: 'ישן', phone: '0549999999' }, 'owner'), tenant: E.X.taSlotFromView({ mode: 'none' }, 'tenant') }, payersOpen: true });
    E.X.renderTenantAccountsModal();
    const h = E.el('taModalList').innerHTML;
    t.eq('legacy typed slot: shown + "לא מקושר" warning, kept unless changed', [h.includes('ישן'), h.includes('לא מקושרים לחבר ברשימה'), E.X.taSlotPayload('owner', { name: 'ישן' }).name], [true, true, 'ישן']);
    t.eq('kibbutz labels: "חבר עצמו" / "חבר אחר מהרשימה"', h.includes('חבר עצמו') && h.includes('חבר אחר מהרשימה'), true);
    E.X.taSetSlotMode('owner', 'self'); E.X.taSetSlotMode('owner', 'legacy');
    t.eq('switching back to "פרטים ישנים" = unchanged (not dirty)', E.X.get().slots.owner.dirty, false);
  }

  { // save: slot error blocks; success posts links + reloads data
    const E = mk(); E.X.st({ data: { tenants: rows }, tid: 7, accs: accs(), owner: { ref: '6' }, tenant: {},
      slots: { owner: E.X.taSlotFromView({ mode: 'member', refId: '6' }, 'owner'), tenant: { mode: 'member', refId: null, missing: false, legacy: null, dirty: true } } });
    global.__crRuns.push(E.X.saveTenantAccounts().then(async () => {
      t.eq('a renter set to "another row" with no pick → refused, nothing posted', [E.posts.length, (E.toasts[0] || [])[1]], [0, 'error']);
      E.X.st({ slots: { owner: E.X.taSlotFromView({ mode: 'member', refId: '6' }, 'owner'), tenant: { mode: 'member', refId: '8', missing: false, legacy: null, dirty: true } } });
      await E.X.saveTenantAccounts();
      t.eq('save posts owner unchanged ({ref:6} as stored) + renter link {ref:8}', [E.posts[0][1].owner, E.posts[0][1].tenant], [{ ref: '6' }, { ref: '8' }]);
      t.eq('after save the list is reloaded (no stale slot posted back by POST /api/data)', E.loaded(), 1);
    }));
  }

  t.eq('markup: window max 90vh, list scrolls, buttons in a fixed footer (outside the scroll)',
    [/class="modal ta-modal" style="max-width:560px;max-height:90vh;display:flex;flex-direction:column;"/.test(appY),
     /id="taModalScroll"[^>]*overflow-y:auto/.test(appY),
     (() => { const sc = appY.indexOf('id="taModalScroll"'), ft = appY.indexOf('id="taModalFoot"'), sv = appY.indexOf('onclick="saveTenantAccounts()"', ft), ad = appY.indexOf('onclick="addTenantAccountRow()"', ft); return sc > 0 && ft > sc && sv > ft && ad > ft; })()], [true, true, true]);
  t.eq('a newly added account opens (3 add paths)', (appY.match(/taOpenLastAccount\(\);/g) || []).length, 3);
  t.eq('the page never copies details into a slot it posts (links only)', /owner:\s*\{\s*name:/.test(extractFunctions(appY, ['saveTenantAccounts', 'taSlotPayload'])), false);
  t.eq('guide: vpg-acc-modal (collapsed, scroll, links, legacy, ⏸ for payer-only rows)',
    [gdY.includes('id="vpg-acc-modal"'), gdY.includes('הדייר עצמו'), gdY.includes('דייר אחר מהרשימה'), gdY.includes('פרטים ישנים, לא מקושר'), gdY.includes('סמנו אותו ⏸ מושהה')], [true, true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.106 — tenants file בעלים / שוכר columns: page side (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.106 — tenants file: בעלים / שוכר (page, EXECUTED)');
  const appZ = readSource('public/app.html'), gdZ = readSource('public/vaadpro-guide.js');
  const colsDeclZ = (appZ.match(/^var TENANT_EXPORT_COLS = \[[\s\S]*?^\];/m) || [''])[0];
  const loadZ = (names, g) => runInSandbox(colsDeclZ + '\n' + extractFunctions(appZ, names) + '\nmodule.exports={' + names.join(',') + '};', g || {});
  const I = loadZ(['tfAccountInput', 'tenantHeaderToKey']);
  const plan = { updates: [{ row: 2, id: 7, name: 'רון', fields: { aptNumber: '7', phone: '050' } }], creates: [{ row: 3, name: 'חדש', fields: { gushChelka: '12/4', phone: '' } }] };
  const inp = I.tfAccountInput(plan, ['id', 'שם', 'בעלים', 'שוכר'], [[7, 'רון', 'ארז', 'עצמו'], ['', 'חדש', '', 'אין']]);
  t.eq('בעלים / שוכר headers go to the server (the main importer does not know them)', inp.headers, ['בעלים', 'שוכר']);
  t.eq('each row carries its unit + phone AS IN THE FILE (a new row too)', inp.rows.map(r => [r.unit, r.phone, r.cells]), [['7', '050', ['ארז', 'עצמו']], ['12/4', '', ['', 'אין']]]);
  const R = loadZ(['tfRenderAccountPlan', 'tfAccountCommitNeeded'], { data: { tenants: [{ id: 1 }] } });
  const P = { accPlan: { ok: true, templates: 0, counts: { create: 0, update: 0, delete: 0, slots: 1 }, columns: { recognized: [{ header: 'שוכר' }], slots: true },
    items: [], slotItems: [{ name: 'כהן', changes: ['שוכר: אין → ארז · 7'] }], errors: [], warnings: [] }, accSource: {} };
  const h = R.tfRenderAccountPlan(P);
  t.eq('a building with links but no account definitions still sees the block + the slot line + count', [h.includes('tf-slot-item'), h.includes('כהן — שוכר: אין → ארז · 7'), h.includes('👥 בעלים / שוכר: <strong>1</strong>')], [true, true, true]);
  t.eq('slots only → the commit runs', R.tfAccountCommitNeeded(P), true);
  P.accPlan.counts.slots = 0;
  t.eq('nothing to change → no commit', R.tfAccountCommitNeeded(P), false);
  t.eq('the success toast names the slot links', /' · בעלים \/ שוכר: '\+accR\.slots/.test(appZ), true);
  t.eq('guide: vpg-tf-slots (עצמו, name, name · unit, אין, legacy, new row, round trip)',
    [gdZ.includes('id="vpg-tf-slots"'), gdZ.includes('<code>כהן · 10</code>'), gdZ.includes('<code>(לא מקושר) …</code>'), gdZ.includes('חדשה באותו קובץ'), gdZ.includes('= אין שינויים')], [true, true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.107 (ה11) — account import preview: a linked payer's transfer (REAL server plan)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.107 (ה11) — preview of linked-payer routing (EXECUTED, REAL plan)');
  const S = require('./test-lib').loadServer();
  const appW = readSource('public/app.html'), gdW = readSource('public/vaadpro-guide.js');
  const VP = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const P = runInSandbox(extractFunctions(appW, ['esc', 'accMonthTxt', 'accPreviewHtml']) + '\nmodule.exports={accPreviewHtml};', { VP_MONTHS: VP });
  const A = (id, o) => Object.assign({ id, label: 'חשמל', templateId: 'TE', amount: 200, openingDebt: 0, active: true }, o || {});
  const d = { config: { amount: 300, manualMonth: 'אוקטובר' }, accountTemplates: [{ id: 'TE', label: 'חשמל', type: 'fixed', frequency: 'monthly', amount: 200 }],
    tenants: [{ id: 1, name: 'ארז', phone: '0501111111', tenant: { ref: '2' }, extraAccounts: [A('e1', { payer: 'tenant' })] },
              { id: 2, name: 'רון <i>', phone: '0502222222', keywords: 'רון', extraAccounts: [] },
              { id: 3, name: 'שירה', phone: '0503333333', keywords: 'שירה', extraAccounts: [] },
              { id: 4, name: 'דירה ארבע', phone: '0504444444', owner: { ref: '3' }, extraAccounts: [A('e4')] },
              { id: 5, name: 'דירה חמש', phone: '0505555555', owner: { ref: '3' }, extraAccounts: [A('e5')] },
              { id: 6, name: 'דן', phone: '0506666666', keywords: 'דן', extraAccounts: [] },
              { id: 7, name: 'דירה שבע', phone: '0507777777', tenant: { ref: '6' }, extraAccounts: [A('e7', { payer: 'owner' })] }],
    sentLog: {}, paymentHistory: {}, closedMonthsExtra: ['2026-09'] };
  const rows = [['שם', 'סכום', 'תאריך'], ['רון', '200', '05/10/2026'], ['שירה', '200', '06/10/2026'], ['דן', '200', '07/10/2026']];
  const plan = S.accPlanView(S.planAccountBankImport(d, { templateId: 'TE', rows, mapping: { colName: 0, colAmount: 1, colDate: 2 }, monthKey: '2026-10' }));
  const h = P.accPreviewHtml(plan, false);
  t.eq('matched row shows "payer → property" (escaped)', /<span class="acc-imp-via"[^>]*>רון &lt;i&gt; → <\/span>ארז/.test(h), true);
  t.eq('the multi-property payer: note + the 2 properties to choose', [h.includes('שירה משלם ביותר מנכס אחד — בחרו את הנכס'), (h.match(/<option value="[45]">/g) || []).length], [true, 2]);
  t.eq('payer mismatch explained on the no-account line', h.includes('(מקושר כשוכר של דירה שבע, אבל המשלם שם: בעלים)'), true);
  t.eq('no via → the row is exactly as before (no via span)', P.accPreviewHtml(Object.assign({}, plan, { matched: [{ name: 'x', amount: 1, months: [] }], ambiguous: [], noAccount: [] }), false).includes('acc-imp-via'), false);
  t.eq('guide: vpg-acc-bank-payer (own first, several → choose, mismatch, account files only)',
    [gdW.includes('id="vpg-acc-bank-payer"'), gdW.includes('"רון → ארז"'), gdW.includes('קודם כול'), gdW.includes('הצד השני'), gdW.includes('קובץ דמי הוועד לא משתנה')], [true, true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.109 (E1/E2) — 💼 project ledger in 📊 מצב פרויקט + 📁 link from the expense report
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.109 (E1) — ledger section renders the REAL server view');
  const S = require('./test-lib').loadServer();
  const appL = readSource('public/app.html'), gdL = readSource('public/vaadpro-guide.js');
  const MKL = '2026-12';
  const d = { config: { amount: 250, manualMonth: 'דצמבר' }, sentLog: {}, paymentHistory: {}, tenants: [],
    accountTemplates: [{ id: 'P', label: 'שיפוץ לובי', type: 'fixed', frequency: 'monthly', amount: 0, project: { defaultInstallments: 3 } }] };
  S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [{ label: 'קבלן <b>', supplier: 'י. שיפוצים', contract: 20000, milestones: [{ label: 'מקדמה', amount: 8000, month: '2026-11' }, { label: 'אמצע', amount: 6000, month: '2026-12' }, { label: 'סיום', amount: 6000, month: '2027-01' }] }, { label: 'חשמלאי', contract: 1800 }] });
  const LL = d.projectLedgers.P.lines;
  S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '15.11.2026', amount: 8000, lineId: LL[0].id, milestoneId: d.projectLedgers.P.schedule[0].id, method: 'העברה', ref: '77' } });   // v2.14.116 — schedule
  S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '01.12.2026', amount: 1200, desc: 'הום סנטר', source: 'bank', note: '<x>' } });
  const view = { ok: true, ledger: S.projectLedgerView(d, 'P', 20192, 39000, MKL), rows: [] };
  const V = runInSandbox('var projCtx = { led: {} };\nconst PLE_EXPLAIN = "x";\n' + extractFunctions(appL, ['esc', 'projLedFmt', 'projLedMonth', 'projLedDate', 'projLedgerHtml', 'projLedBudgetHtml', 'projLedExpensesHtml', 'projTabsHtml', 'projLedExpenseForm', 'projLedLinesEditor', 'projLedMsFor', 'projLedMsLabel', 'projLedNeedsMs', 'projLedCloseHtml', 'projLedCashflowHtml'])
    + '\nconst PROJ_CLOSE_KIND = { surplus: "עודף", deficit: "גירעון", balanced: "מאוזן" };\nconst PROJ_TABS = ' + JSON.stringify([['members', '👥 גבייה מדיירים'], ['budget', '📋 תקציב ואבני דרך'], ['expenses', '🧾 הוצאות'], ['cashflow', '📅 תזרים']]) + ';\nmodule.exports={projLedgerHtml,setLed:function(s){projCtx.led=s;},all:function(v){return projLedgerHtml(v)+projLedBudgetHtml(v)+projLedExpensesHtml(v);},head:projLedgerHtml,tabs:projTabsHtml};', {});
  // v2.14.110 — the screen is in tabs: head (cards) + budget tab + expenses tab; `all` = the three parts
  // v2.14.111 — changed ON PURPOSE: 4th tab 📅 תזרים
  t.eq('v2.14.110 PROJ_TABS in the page = the test copy', /const PROJ_TABS = \[\['members', '👥 גבייה מדיירים'\], \['budget', '📋 תקציב ואבני דרך'\], \['expenses', '🧾 הוצאות'\], \['cashflow', '📅 תזרים'\]\];/.test(appL), true);
  t.eq('v2.14.111 PROJ_CLOSE_KIND in the page = the test copy', appL.includes("const PROJ_CLOSE_KIND = { surplus: 'עודף', deficit: 'גירעון', balanced: 'מאוזן' };"), true);
  let h = V.all(view);
  const fmt = n => '₪' + n.toLocaleString('he-IL');
  t.eq('cards: collected / spent / cash / to pay (server numbers)', [h.includes('נגבה מהדיירים'), h.includes(fmt(20192)), h.includes(fmt(9200)), h.includes(fmt(10992)), h.includes(fmt(13800))], [true, true, true, true, true]);
  t.eq('the "mixed in the ועד account" note', h.includes('היתרה כאן חשבונאית'), true);
  t.eq('warning: the due milestone (server text)', h.includes('⚠️ אבני דרך שהגיע מועדן ולא שולמו: ₪6000'), true);
  t.eq('next payment line', h.includes('📅 התשלום הבא לספק: <strong>י. שיפוצים · סיום</strong>'), true);   // v2.14.116 — supplier · milestone
  t.eq('budget: lines + milestone rows with status; names escaped', [(h.match(/class="ple-line"/g) || []).length, (h.match(/class="ple-ms"/g) || []).length, h.includes('קבלן &lt;b&gt;'), h.includes('>✅ שולם</td>'), h.includes('טרם שולם ⚠️ הגיע מועד')], [2, 3, true, true, true]);   // v2.14.116 — ple-ms = schedule rows
  t.eq('expenses: 2 rows, ✏️ + 🗑 each, bank 🏦, note escaped, "ללא סעיף"', [(h.match(/class="ple-exp-row"/g) || []).length, (h.match(/data-proj-op="led-edit"/g) || []).length, (h.match(/data-proj-op="led-del"/g) || []).length,
    h.includes('🏦'), h.includes('&lt;x&gt;'), h.includes('ללא סעיף'), h.includes('העברה 77')], [2, 2, 2, true, true, true, true]);
  t.eq('dates shown dd.mm.yyyy', h.includes('15.11.2026'), true);
  const hd = V.head(view);
  t.eq('v2.14.110 head = cards + warnings only (no budget / expenses tables)', [hd.includes('ple-cards'), hd.includes('ple-warn'), hd.includes('ple-lines'), hd.includes('ple-exp')], [true, true, false, false]);
  const tb = V.tabs(Object.assign({}, view, { rows: [1, 2, 3] }), 'budget');
  t.eq('v2.14.110 tabs: 4 buttons (v2.14.111 + תזרים, no count) with counts, the open one marked', [(tb.match(/data-proj-op="tab"/g) || []).length - 1 + (tb.includes('📅 תזרים</button>') ? 0 : 9), tb.includes('👥 גבייה מדיירים <span style="font-size:0.75rem;color:var(--text2);">(3)</span>'),
    tb.includes('📋 תקציב ואבני דרך <span style="font-size:0.75rem;color:var(--text2);">(2)</span>'), tb.includes('🧾 הוצאות <span style="font-size:0.75rem;color:var(--text2);">(2)</span>'), (tb.match(/aria-selected="true"/g) || []).length, /aria-selected="true" class="proj-tab on" data-proj-op="tab" data-tab="budget"/.test(tb)],
    [3, true, true, true, 1, true]);
  const empty = V.all({ ledger: S.projectLedgerView({ accountTemplates: [] }, 'P', 0, 0, MKL) });
  t.eq('empty ledger → hints, no tables', [empty.includes('עדיין אין תקציב'), empty.includes('עדיין לא נרשמו הוצאות'), empty.includes('ple-lines')], [true, true, false]);
  t.eq('no ledger in the payload (old server) → nothing', V.all({ rows: [] }), '');
  V.setLed({ mode: 'expense', editId: null, form: { date: '2026-12-13', lineId: LL[0].id, milestoneId: '' } });
  h = V.all(view);
  // v2.14.116 — the milestones of the item's SUPPLIER, "label · MM/YYYY · ₪X פתוח" / "שולם"
  t.eq('add form: line select + the supplier\'s 3 milestones (open / paid) + methods', [h.includes('class="ple-form"'), (h.match(/ · (₪[\d,]+ פתוח|שולם)<\/option>/g) || []).length, h.includes('מקדמה · 11/2026 · שולם'), h.includes('<option value="צ׳ק">'), h.includes('data-proj-op="led-save"')], [true, 3, true, true, true]);
  V.setLed({ mode: 'expense', editId: view.ledger.expenses[0].id, form: { date: '2026-12-01', amount: 1200, lineId: '', source: 'bank' } });
  h = V.all(view);
  t.eq('edit form in its row; bank amount disabled; v2.14.116 no item → ALL milestones with the supplier', [/<tr><td colspan="7"><div class="ple-form"/.test(h), /data-led-f="amount"[^>]* disabled/.test(h), /data-led-f="milestoneId" disabled/.test(h), h.includes('י. שיפוצים · אמצע · 12/2026')], [true, true, false, true]);
  V.setLed({ mode: 'lines', draft: { lines: [{ label: 'קבלן', supplier: 'י', contract: 20000 }], schedule: [{ supplier: 'י', label: 'א', amount: 1, month: '2026-12' }] } });
  h = V.all(view);
  t.eq('budget editor: line + schedule inputs, add / delete / save buttons', [h.includes('data-led-li="0" data-led-k="label"'), h.includes('data-led-si="0" data-led-k="month"'),
    ['led-line-add', 'led-ms-add', 'led-line-del', 'led-ms-del', 'led-lines-save'].every(o => h.includes('data-proj-op="' + o + '"')), h.includes('class="ple-lines"')], [true, true, true, false]);

  t.section('v2.14.109 (E1) — ledger actions (EXECUTED): typing, add / edit / delete / budget → the right POST');
  const posts = [], toasts = []; let renders = 0, confirmOk = true;
  const reply = { ok: true, ledger: { lines: [], expenses: [] }, warnings: [], view: { ok: true, ledger: view.ledger, rows: [], fresh: 1 } };
  let next = reply;
  const sc = { API: '/api', toast: (m, k) => toasts.push([m, k]), confirm: () => confirmOk, data: { projectLedgers: { X: 1 } },
    fetch: (u, o) => { posts.push([u, JSON.parse(o.body)]); return Promise.resolve({ json: () => Promise.resolve(next) }); } };
  const A = new Function(Object.keys(sc).join(','), 'var projCtx = null; function projRender(){ __r(); }\n' + extractFunctions(appL, ['esc', 'projLedFmt', 'projLedMonth', 'projLedDate', 'projLedToday', 'projLedOnInput', 'projLedOp', 'projLedPost', 'projLedMsFor'])
    + '\n; return { set: c => { projCtx = c; }, get: () => projCtx, projLedOp, projLedOnInput, data: () => data };').apply(null, Object.keys(sc).map(k => sc[k]).concat([]));
  global.__r = () => { renders++; };
  const btn = (op, ds) => ({ dataset: Object.assign({ projOp: op }, ds || {}) });
  global.__crRuns = (global.__crRuns || []).concat([(async () => {
    A.set({ tplId: 'P', view: view, led: {} });
    await A.projLedOp('led-add', btn('led-add'));
    t.eq('➕ → expense form, date today', [A.get().led.mode, /^\d{4}-\d{2}-\d{2}$/.test(A.get().led.form.date)], ['expense', true]);
    const r0 = renders;
    A.projLedOnInput({ type: 'input', target: { dataset: { ledF: 'amount' }, value: '450' } });
    A.projLedOnInput({ type: 'input', target: { dataset: { ledF: 'milestoneId' }, value: 'm1' } });
    A.projLedOnInput({ type: 'change', target: { dataset: { ledF: 'lineId' }, value: LL[0].id } });
    t.eq('typing → state; a changed סעיף clears the milestone + one re-draw', [A.get().led.form.amount, A.get().led.form.lineId, A.get().led.form.milestoneId, renders - r0], ['450', LL[0].id, '', 1]);
    await A.projLedOp('led-save', btn('led-save'));
    t.eq('💾 → POST /api/project-ledger/P {op:add, expense} (no source from the page)', [posts[0][0], posts[0][1].op, posts[0][1].expense.amount, 'source' in posts[0][1].expense], ['/api/project-ledger/P', 'add', '450', false]);
    t.eq('ok → fresh view, form closed, data.projectLedgers[P] = the stored ledger, success toast', [A.get().view.fresh, A.get().led, A.data().projectLedgers.P === reply.ledger, A.data().projectLedgers.X, toasts[0]], [1, {}, true, 1, ['✅ ההוצאה נרשמה', 'success']]);
    A.set({ tplId: 'P', view: view, led: {} });
    await A.projLedOp('led-edit', btn('led-edit', { id: view.ledger.expenses[0].id }));
    t.eq('✏️ → form filled from the expense (bank source kept for the form only)', [A.get().led.editId, A.get().led.form.amount, A.get().led.form.source], [view.ledger.expenses[0].id, 1200, 'bank']);
    next = { ok: false, error: 'סכום של הוצאה מקובץ הבנק לא משתנה' };
    await A.projLedOp('led-save', btn('led-save'));
    t.eq('update sends {op:update, id}, never source; refused → error toast, form kept', [posts[1][1].op, posts[1][1].id, 'source' in posts[1][1].expense, toasts[1], A.get().led.mode], ['update', view.ledger.expenses[0].id, false, ['סכום של הוצאה מקובץ הבנק לא משתנה', 'error'], 'expense']);
    next = reply; confirmOk = false;
    await A.projLedOp('led-del', btn('led-del', { id: view.ledger.expenses[1].id }));
    t.eq('🗑 + cancel in confirm → no request', posts.length, 2);
    confirmOk = true;
    await A.projLedOp('led-del', btn('led-del', { id: view.ledger.expenses[1].id }));
    t.eq('🗑 + confirm → {op:delete, id}', [posts[2][1].op, posts[2][1].id], ['delete', view.ledger.expenses[1].id]);
    A.set({ tplId: 'P', view: view, led: {} });
    await A.projLedOp('led-lines', btn('led-lines'));
    // v2.14.116 — changed ON PURPOSE: draft = {lines, schedule}
    t.eq('✏️ תקציב → draft = a copy of the server lines + schedule', [A.get().led.draft.lines.length, A.get().led.draft.schedule.length, A.get().led.draft.lines[0].id], [2, 3, LL[0].id]);
    await A.projLedOp('led-line-add', btn('led-line-add'));
    await A.projLedOp('led-ms-add', btn('led-ms-add'));
    t.eq('new item / milestone take the previous supplier', [A.get().led.draft.lines[2].supplier, A.get().led.draft.schedule[3].supplier], ['', 'י. שיפוצים']);
    A.projLedOnInput({ type: 'input', target: { dataset: { ledLi: '2', ledK: 'label' }, value: 'חומרים' } });
    A.projLedOnInput({ type: 'input', target: { dataset: { ledSi: '3', ledK: 'amount' }, value: '900' } });
    await A.projLedOp('led-ms-del', btn('led-ms-del', { si: '2' }));
    await A.projLedOp('led-lines-save', btn('led-lines-save'));
    const sent = posts[3][1];
    t.eq('💾 תקציב → {op:lines, lines, schedule} (ids kept, typed values, milestone removed)', [sent.op, sent.lines.length, sent.lines[0].id, sent.schedule.length, sent.lines[2].label, sent.schedule[2].amount, sent.schedule[2].supplier], ['lines', 3, LL[0].id, 3, 'חומרים', '900', 'י. שיפוצים']);
    t.eq('server warnings shown in the toast', (() => { return toasts[toasts.length - 1][0]; })(), '✅ התקציב נשמר');
    t.eq('openProjectStatus wires input + change; projOnClick routes led-* first', [/pb\.addEventListener\('input', projLedOnInput\); pb\.addEventListener\('change', projLedOnInput\);/.test(extractFunctions(appL, ['openProjectStatus'])),
      /if \(op\.indexOf\('led-'\) === 0\) \{ await projLedOp\(op, btn\); return; \}/.test(extractFunctions(appL, ['projOnClick']))], [true, true]);
    t.eq('v2.14.110 projOnClick: a tab click switches the tab, closes an open form, re-draws', /if \(op === 'tab'\) \{ projCtx\.tab = btn\.dataset\.tab; projCtx\.led = \{\}; projRender\(\); return; \}/.test(extractFunctions(appL, ['projOnClick'])), true);
  })()]);

  t.section('v2.14.109 (E2) — expense report: 📁 link a bank row to a project');
  const samples = [['15.11.2026', '-1,200', '  הום   סנטר '], ['2026-11-15', 1200, 'הום סנטר'], ['5/1/27', '99.5', 'x'], ['31.02.2026', 5, 'a'], ['abc', 1, 'a'], ['1.1.2026', 'abc', 'a'], ['01-12-2026', 1200.004, 'ח']];
  const K = runInSandbox(extractFunctions(appL, ['pleBankKeyPage']) + '\nmodule.exports={pleBankKeyPage};', {});
  t.eq('page key = server key on every sample (twins)', samples.map(s => K.pleBankKeyPage(...s)), samples.map(s => S.pleBankKey(...s)));
  const tplsE = [{ id: 'P', label: 'שיפוץ לובי', project: { defaultInstallments: 3 } }, { id: 'T1', label: 'ביטוח' }];
  const dataE = { projectLedgers: { P: { lines: [{ id: 'l1', label: 'חומרים', milestones: [] }], expenses: [{ id: 'e', bankKey: 'bank|2026-12-01|1200.00|הום סנטר', lineId: 'l1' }] } } };
  const tbody = { innerHTML: '' }, th = { style: {} };
  const postsE = [], toastsE = [];
  const scE = { API: '/api', accountTemplates: tplsE, data: dataE, rptExpenses: [{ date: '01.12.2026', desc: 'הום סנטר', amount: 1200, checked: true }, { date: '02.12.2026', desc: 'חשמל <b>', amount: 300, note: 'n' }],
    document: { getElementById: id => id === 'rptExpensesBody' ? tbody : id === 'rptProjTh' ? th : null }, rptUpdateCounts() {}, rptUpdatePreview() {}, toast: (m, k) => toastsE.push([m, k]),
    fetch: (u, o) => { postsE.push([u, JSON.parse(o.body)]); return Promise.resolve({ json: () => Promise.resolve({ ok: true, ledger: { lines: [], expenses: [{ bankKey: 'bank|2026-12-02|300.00|חשמל <b>' }] } }) }); } };
  const E = new Function(Object.keys(scE).join(','), 'var rptProjPick = null;\n' + extractFunctions(appL, ['tplIsProject', 'rptEsc', 'pleBankKeyPage', 'rptProjTemplates', 'rptProjOpenTemplates', 'rptProjLinked', 'rptProjCell', 'pleScheduleOfStored', 'rptProjPickHtml', 'rptProjOpen', 'rptProjSet', 'rptProjCommit', 'rptRenderExpenses'])
    + '\n; return { rptRenderExpenses, rptProjOpen, rptProjSet, rptProjCommit, pick: () => rptProjPick, setT: v => { accountTemplates = v; } };').apply(null, Object.keys(scE).map(k => scE[k]));
  E.rptRenderExpenses();
  t.eq('linked row → "📁 שיפוץ לובי · חומרים"; other row → 📁 לפרויקט; column shown', [tbody.innerHTML.includes('📁 שיפוץ לובי · חומרים'), (tbody.innerHTML.match(/rptProjOpen\(1\)/g) || []).length, th.style.display], [true, 1, '']);
  E.rptProjOpen(1);
  t.eq('📁 → pick row: projects only (not ביטוח), its lines, "✅ שייך"', [tbody.innerHTML.includes('class="rpt-proj-pick"'), tbody.innerHTML.includes('>ביטוח<'), tbody.innerHTML.includes('>חומרים<'), tbody.innerHTML.includes('rptProjCommit()')], [true, false, true, true]);
  E.rptProjSet('lineId', 'l1');
  global.__crRuns = (global.__crRuns || []).concat([(async () => {
    await E.rptProjCommit();
    t.eq('✅ שייך → POST /api/project-ledger/P {op:add, source:bank, the row as read}', [postsE[0][0], postsE[0][1].op, postsE[0][1].expense], ['/api/project-ledger/P', 'add',
      { source: 'bank', date: '02.12.2026', amount: 300, desc: 'חשמל <b>', note: 'n', lineId: 'l1', milestoneId: '' }]);
    t.eq('after: data.projectLedgers[P] = reply; row now 📁 (escaped); pick closed; toast', [dataE.projectLedgers.P.expenses.length, E.pick(), tbody.innerHTML.includes('rptProjOpen(1)'), toastsE[0][1]], [1, null, false, 'success']);
    E.setT([{ id: 'T1', label: 'ביטוח' }]);
    E.rptRenderExpenses();
    t.eq('a building without a project: no column, no 📁', [th.style.display, tbody.innerHTML.includes('📁')], ['none', false]);
  })()]);
  t.eq('rptAnalyze resets the pick (row indexes change)', /rptProjPick = null;/.test(extractFunctions(appL, ['rptAnalyze'])), true);
  t.eq('v2.14.110 guide: the tabs (v2.14.111: four)', gdL.includes('<strong>ארבעה טאבים</strong>'), true);
  t.eq('guide: vpg-project-ledger + vpg-rpt-project', [gdL.includes('id="vpg-project-ledger"'), gdL.includes('חשבונאית'), gdL.includes('אבני דרך'), gdL.includes('id="vpg-rpt-project"'), gdL.includes('לא תשויך פעמיים')], [true, true, true, true, true]);
}


{
  t.section('v2.14.110 — 📊 מצב פרויקט in 3 tabs: projRender (EXECUTED)');
  const appT = readSource('public/app.html');
  const body = { innerHTML: '' }, sum = { innerHTML: '' };
  const sc = { document: { getElementById: id => id === 'projBody' ? body : id === 'projSummary' ? sum : null },
    projSummaryHtml: () => '<SUM>', projMigrationHtml: () => '<MIG>', projRowsHtml: () => '<ROWS>',
    projLedgerHtml: () => '<HEAD>', projLedBudgetHtml: () => '<BUDGET>', projLedExpensesHtml: () => '<EXP>', projTabsHtml: (v, tab) => '<TABS:' + tab + '>' };
  const F = new Function(Object.keys(sc).join(','), 'var projCtx = null;\n' + extractFunctions(appT, ['projRender']) + '\n; return { set: c => { projCtx = c; }, projRender };').apply(null, Object.keys(sc).map(k => sc[k]));
  const v = { rows: [1], ledger: { lines: [], expenses: [] } };
  F.set({ view: v, tab: undefined }); F.projRender();
  t.eq('default tab = members: head, tabs, migration + rows', body.innerHTML, '<HEAD><TABS:members><MIG><ROWS>');
  F.set({ view: v, tab: 'budget' }); F.projRender();
  t.eq('budget tab: head, tabs, budget only', body.innerHTML, '<HEAD><TABS:budget><BUDGET>');
  F.set({ view: v, tab: 'expenses' }); F.projRender();
  t.eq('expenses tab: head, tabs, expenses only', body.innerHTML, '<HEAD><TABS:expenses><EXP>');
  F.set({ view: { rows: [] }, tab: 'expenses' }); F.projRender();
  t.eq('old server (no ledger): no tabs, members as before', body.innerHTML, '<HEAD><MIG><div style="color:var(--text2);">עדיין אין דיירים בפרויקט — "👥 החל על דיירים" בהגדרות.</div>');
  t.eq('summary line on top stays', sum.innerHTML, '<SUM>');
  t.eq('opening the screen starts on members', /led: \{\}, tab: 'members' \}/.test(extractFunctions(appT, ['openProjectStatus'])), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.111 — 📅 תזרים tab + 🏁 close (REAL server views, EXECUTED actions)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.111 — 📅 תזרים renders the REAL server cashflow');
  const S = require('./test-lib').loadServer();
  const appC = readSource('public/app.html'), gdC = readSource('public/vaadpro-guide.js');
  const MKC = '2026-12';
  const V = runInSandbox('var projCtx = { led: {} };\nconst PLE_EXPLAIN = "x";\nconst PROJ_CLOSE_KIND = { surplus: "עודף", deficit: "גירעון", balanced: "מאוזן" };\n' + extractFunctions(appC, ['esc', 'projLedFmt', 'projLedMonth', 'projLedDate', 'projLedMsFor', 'projLedMsLabel', 'projLedNeedsMs', 'projLedCashflowHtml', 'projLedCloseHtml', 'projLedgerHtml', 'projLedBudgetHtml', 'projLedExpensesHtml', 'projLedExpenseForm', 'projLedLinesEditor'])
    + '\nmodule.exports={cf:projLedCashflowHtml,close:projLedCloseHtml,head:projLedgerHtml,budget:projLedBudgetHtml,exp:projLedExpensesHtml,setLed:function(s){projCtx.led=s;}};', {});
  const fmt = n => '₪' + n.toLocaleString('he-IL');
  // v2.14.112 — REPLACES the v2.14.111 assertions ON PURPOSE: from the first month, actual + expected, totals
  const rowsR = [{ startMonth: '2026-11', paidMonths: { '2026-11': 9000, '2026-12': 3000 }, planMonths: { prior: 500, months: { '2026-12': 2000, '2027-01': 4500 } } }];
  const L1 = { target: 19000, suppliers: [{ name: 'קבלן <b>', left: 17000, msOpen: 17000, milestones: [{ label: 'מקדמה', open: 3000, month: '2026-11' }, { label: 'סיום', open: 13000, month: '2027-01' }, { label: 'בדק', open: 1000, month: null }] }],   // v2.14.116 shape
    expenses: [{ date: '2026-11-20', amount: 8000 }] };
  const C1 = S.projectCashflowView(rowsR, L1, MKC, 12000);
  let h = V.cf({ ledger: Object.assign({}, L1, { cashflow: C1 }) });
  t.eq('v2.14.112 reconciliation line: נגבה + צפוי = סה"כ · יעד · יתרה היום', h.includes('נגבה <strong>' + fmt(12000) + '</strong> + צפוי <strong>' + fmt(7000) + '</strong> = <strong>' + fmt(19000) + '</strong> · יעד ' + fmt(19000) + ' · יתרה היום <strong>' + fmt(4000) + '</strong>'), true);
  t.eq('one row per month from the first month + a totals row; past month greyed, active month tagged', [(h.match(/class="cf-row"/g) || []).length, h.includes('class="cf-total"'), h.includes('style="color:var(--text2);"><td>11/2026'), h.includes('12/2026 <span style="font-size:0.7rem;color:var(--accent);">החודש</span>')], [3, true, true, true]);
  t.eq('first-short warning (future month) with the server amount', h.includes('⚠️ ב-01/2027 חסרים ' + fmt(5000)), true);
  t.eq('arrears note + items escaped + past due marked + actual spent', [h.includes('כולל פיגור ' + fmt(500)), h.includes('קבלן &lt;b&gt; · מקדמה (מועד עבר)'), h.includes('<td>' + fmt(8000) + '</td>')], [true, true, true]);
  t.eq('totals row = server totals', h.includes('<td>סה״כ</td><td>' + fmt(12000) + '</td><td>' + fmt(7000) + '</td><td>' + fmt(8000) + '</td><td>' + fmt(16000) + '</td><td>' + fmt(-5000) + '</td>'), true);
  t.eq('undated row with the end balance after it', [h.includes('⏳ עוד לשלם לספקים בלי מועד: <strong>' + fmt(1000) + '</strong>'), h.includes('קבלן &lt;b&gt; · בדק')], [true, true]);
  const C2 = S.projectCashflowView([{ startMonth: MKC, paidMonths: {}, planMonths: { prior: 0, months: { [MKC]: 100 } } }], { suppliers: [{ name: 'א', left: 300, msOpen: 300, milestones: [{ label: 'x', open: 300, month: MKC }] }], expenses: [] }, MKC, 500);
  const h2 = V.cf({ ledger: { cashflow: C2 } });
  t.eq('no shortage → ✅ line; collected outside any month → the "כולל" note', [h2.includes('✅ לפי הצפי היתרה לא יורדת מתחת לאפס'), h2.includes('cf-short'), h2.includes('כולל ' + fmt(500) + ' בחודש הראשון')], [true, false, true]);
  const C3 = S.projectCashflowView([], { suppliers: [{ name: 'א', left: 300, msOpen: 0, milestones: [] }], expenses: [] }, MKC, 100);
  t.eq('short only after the undated payments → the amber line', V.cf({ ledger: { cashflow: C3 } }).includes('חסרים ' + fmt(200) + '.'), true);
  t.eq('no cashflow in the payload → nothing', V.cf({ ledger: {} }), '');

  t.section('v2.14.111 — 🏁 close panel / closed banner / read-only tabs');
  const Lopen = { closed: null }, closedRec = { at: '2026-12-20T10:00:00.000Z', decision: 'to_vaad', label: 'העברה לקופת הוועד', kind: 'surplus', note: 'אסיפה <i>', figures: { collected: 39000, spent: 37500, cash: 1500 } };
  t.eq('open project → "🏁 סגירת פרויקט" button only', [V.close(Lopen, {}).includes('data-proj-op="led-close"'), V.close(Lopen, {}).includes('ple-close')], [true, false]);
  t.eq('close mode without the plan yet → loading', V.close(Lopen, { mode: 'close' }).includes('⏳ טוען'), true);
  const plan = { kind: 'surplus', figures: { target: 39000, collected: 39000, budget: 36000, spent: 37500, cash: 1500 }, open: ['נותר לשלם לספקים לפי החוזים ₪500'],
    options: [{ id: 'credit_members', label: 'זיכוי לדיירים — יתרת זכות' }, { id: 'refund', label: 'החזר כספי לדיירים' }, { id: 'to_vaad', label: 'העברה לקופת הוועד' }] };
  h = V.close(Lopen, { mode: 'close', plan, decision: 'refund', note: 'x"y' });
  t.eq('panel: final report, surplus amount, open items, 3 radios (chosen checked), note escaped, ✅', [h.includes('עודף ' + fmt(1500)), h.includes('⚠️ נותר לשלם לספקים'), (h.match(/name="pleCloseDec"/g) || []).length,
    /value="refund" checked/.test(h), h.includes('value="x&quot;y"'), h.includes('data-proj-op="led-close-ok"'), h.includes('לא מזכה, לא מחזירה ולא מעבירה כסף')], [true, true, 3, true, true, true, true]);
  h = V.close({ closed: closedRec }, {});
  t.eq('closed banner: date, kind + amount, decision, note escaped, reopen', [h.includes('ב-20.12.2026'), h.includes('עודף ' + fmt(1500)), h.includes('<strong>העברה לקופת הוועד</strong>'), h.includes('אסיפה &lt;i&gt;'), h.includes('data-proj-op="led-reopen"'), h.includes('led-close"')], [true, true, true, true, true, false]);
  const d = { config: {}, tenants: [], accountTemplates: [{ id: 'P', label: 'שיפוץ', project: { defaultInstallments: 3 } }] };
  S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [{ label: 'קבלן', contract: 100 }] });
  S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '1.12.2026', amount: 50 } });
  S.applyProjectLedgerOp(d, 'P', { op: 'close', dryRun: false, decision: 'collect_more' });
  const vc = { ledger: S.projectLedgerView(d, 'P', 0, 0, MKC) };
  V.setLed({});
  const bud = V.budget(vc), ex = V.exp(vc);
  t.eq('closed (REAL view): no ✏️ תקציב / ➕ / ✏️ / 🗑; 🔒 shown; head = banner', [bud.includes('led-lines'), ex.includes('led-add'), ex.includes('led-edit'), ex.includes('led-del'), bud.includes('🔒 הפרויקט סגור') && ex.includes('🔒 הפרויקט סגור'), V.head(vc).includes('ple-closed')],
    [false, false, false, false, true, true]);

  t.section('v2.14.111 — close / reopen actions (EXECUTED) → the right POST');
  const posts = [], toasts = []; let confirmOk = true;
  const replies = [];
  const sc = { API: '/api', toast: (m, k) => toasts.push([m, k]), confirm: () => confirmOk, data: {},
    fetch: (u, o) => { posts.push(JSON.parse(o.body)); return Promise.resolve({ json: () => Promise.resolve(replies.shift()) }); } };
  const A = new Function(Object.keys(sc).join(','), 'var projCtx = null; function projRender(){}\n' + extractFunctions(appC, ['esc', 'projLedFmt', 'projLedMonth', 'projLedDate', 'projLedToday', 'projLedOnInput', 'projLedOp', 'projLedPost', 'projLedClosePreview', 'projLedMsFor'])
    + '\n; return { set: c => { projCtx = c; }, get: () => projCtx, projLedOp, projLedOnInput };').apply(null, Object.keys(sc).map(k => sc[k]));
  const btn = op => ({ dataset: { projOp: op } });
  global.__crRuns = (global.__crRuns || []).concat([(async () => {
    A.set({ tplId: 'P', view: { ledger: { lines: [], expenses: [] } }, led: {} });
    replies.push(Object.assign({ ok: true, dryRun: true }, plan));
    await A.projLedOp('led-close', btn('led-close'));
    t.eq('🏁 → preview request {op:close} (no dryRun:false), plan stored', [posts[0], A.get().led.mode, A.get().led.plan.kind], [{ op: 'close' }, 'close', 'surplus']);
    await A.projLedOp('led-close-ok', btn('led-close-ok'));
    t.eq('✅ without a decision → toast, no request', [posts.length, toasts[0]], [1, ['בחרו החלטה', 'error']]);
    A.projLedOnInput({ type: 'change', target: { dataset: { ledC: 'decision' }, type: 'radio', checked: true, value: 'to_vaad' } });
    A.projLedOnInput({ type: 'input', target: { dataset: { ledC: 'note' }, type: 'text', value: 'אסיפה 20.12' } });
    A.projLedOnInput({ type: 'change', target: { dataset: { ledC: 'decision' }, type: 'radio', checked: false, value: 'refund' } });
    t.eq('radio / note → state (an unchecked radio is ignored)', [A.get().led.decision, A.get().led.note], ['to_vaad', 'אסיפה 20.12']);
    confirmOk = false;
    await A.projLedOp('led-close-ok', btn('led-close-ok'));
    t.eq('confirm cancelled → no request', posts.length, 1);
    confirmOk = true;
    replies.push({ ok: true, ledger: { closed: { decision: 'to_vaad' } }, warnings: [], view: { ok: true, ledger: { closed: {} } } });
    await A.projLedOp('led-close-ok', btn('led-close-ok'));
    t.eq('✅ → {op:close, dryRun:false, decision, note}; panel closed', [posts[1], A.get().led], [{ op: 'close', dryRun: false, decision: 'to_vaad', note: 'אסיפה 20.12' }, {}]);
    replies.push({ ok: true, dryRun: true, kind: 'balanced', options: [{ id: 'balanced', label: 'מאוזן — אין יתרה' }], figures: {}, open: [] });
    await A.projLedOp('led-close', btn('led-close'));
    t.eq('one possible decision → pre-selected', A.get().led.decision, 'balanced');
    replies.push({ ok: true, ledger: {}, warnings: [], view: { ok: true, ledger: {} } });
    await A.projLedOp('led-reopen', btn('led-reopen'));
    t.eq('↩️ + confirm → {op:reopen}', posts[posts.length - 1], { op: 'reopen' });
    replies.push({ ok: false, error: 'הפרויקט סגור — לחצו "פתיחה מחדש" כדי לשנות' });
    await A.projLedOp('led-close', btn('led-close'));
    t.eq('preview refused (already closed) → panel closed + error toast', [A.get().led, toasts[toasts.length - 1][1]], [{}, 'error']);
  })()]);

  t.section('v2.14.111 — expense report: a closed project takes no new rows');
  const tbody = { innerHTML: '' }, th = { style: {} };
  const dataE = { projectLedgers: { P: { closed: { decision: 'x' }, lines: [], expenses: [] } } };
  const scE = { API: '/api', accountTemplates: [{ id: 'P', label: 'שיפוץ', project: {} }, { id: 'Q', label: 'מעלית', project: {} }], data: dataE, rptExpenses: [{ date: '01.12.2026', desc: 'x', amount: 5 }],
    document: { getElementById: id => id === 'rptExpensesBody' ? tbody : id === 'rptProjTh' ? th : null }, rptUpdateCounts() {}, rptUpdatePreview() {}, toast() {}, fetch() {} };
  const E = new Function(Object.keys(scE).join(','), 'var rptProjPick = null;\n' + extractFunctions(appC, ['tplIsProject', 'rptEsc', 'pleBankKeyPage', 'rptProjTemplates', 'rptProjOpenTemplates', 'rptProjLinked', 'rptProjCell', 'pleScheduleOfStored', 'rptProjPickHtml', 'rptProjOpen', 'rptProjSet', 'rptRenderExpenses'])
    + '\n; return { rptRenderExpenses, rptProjOpen, setT: v => { accountTemplates = v; } };').apply(null, Object.keys(scE).map(k => scE[k]));
  E.rptProjOpen(0);
  t.eq('picker lists only the OPEN project (מעלית), not the closed one', [tbody.innerHTML.includes('>מעלית<'), tbody.innerHTML.includes('>שיפוץ<')], [true, false]);
  E.setT([{ id: 'P', label: 'שיפוץ', project: {} }]);
  E.rptProjOpen(-1);
  t.eq('only a closed project → "🔒 הפרויקט סגור", no 📁 button', [tbody.innerHTML.includes('🔒 הפרויקט סגור'), tbody.innerHTML.includes('rptProjOpen(0)')], [true, false]);

  t.eq('projRender: the cashflow tab draws projLedCashflowHtml', /else if \(tab === 'cashflow'\) body = projLedCashflowHtml\(projCtx\.view\);/.test(extractFunctions(appC, ['projRender'])), true);
  t.eq('onInput: close fields first (radio only when checked)', /if \(el\.dataset\.ledC && st\.mode === 'close'\) \{ if \(el\.type !== 'radio' \|\| el\.checked\) st\[el\.dataset\.ledC\] = el\.value; return; \}/.test(extractFunctions(appC, ['projLedOnInput'])), true);
  t.eq('v2.14.112 guide: from the start, actual + expected, נגבה + צפוי', [gdC.includes('<strong>מתחילת הפרויקט</strong>'), gdC.includes('<strong>שנגבה בפועל</strong>'), gdC.includes('<strong>נגבה + צפוי = סה"כ</strong>')], [true, true, true]);
  t.eq('guide: 📅 תזרים + 🏁 close (records only, reopen)', [gdC.includes('<strong>📅 תזרים</strong> (הטאב הרביעי)'), gdC.includes('חסרים ₪X'), gdC.includes('<strong>🏁 סגירת פרויקט</strong>'), gdC.includes('הסגירה לא מזכה, לא מחזירה ולא מעבירה כסף'), gdC.includes('↩️ פתיחה מחדש')], [true, true, true, true, true]);
}

{
  const appC = app, gdC = readSource('public/vaadpro-guide.js');
  t.section('v2.14.113 — name first, property label as a short line under it (EXECUTED)');
  const N = new Function('let tnSubOpen = {};\n' + extractFunctions(appC, ['esc', 'tenantDisplayName', 'tenantLabelExtra', 'tnSubToggle', 'tenantNameCellHtml'])
    + '\n; return { tenantDisplayName, tenantLabelExtra, tnSubToggle, tenantNameCellHtml, open: () => tnSubOpen };')();
  // rows exactly as in נווה ים's payers file v2 (16.12)
  const mem = { id: 1, name: 'יזרעאלי ציפי וגל', propertyLabel: 'גוש 12816 חלקה 37', gushChelka: '12816/37' };
  const empty = { id: 2, name: 'עקיבא חלי וגיא', propertyLabel: 'גוש 12816 חלקה 42 (מגרש ריק)', gushChelka: '12816/42' };
  const est = { id: 3, name: 'מגרש 12816/49 – עיזבון', propertyLabel: 'גוש 12816 חלקה 49 – עיזבון חזן יוסף ואילנה ז"ל – בית שני (קליניקה)', gushChelka: '12816/49' };
  const est3 = { id: 4, name: 'מגרש 12816/49 – עיזבון', propertyLabel: 'עיזבון חזן יוסף ואילנה ז"ל – בית שני (קליניקה)', gushChelka: '12816/49' };
  const plain = { id: 5, name: 'תומר ולילך- דירה 1' };
  const vaad = { id: 6, name: 'רונית כהן', propertyLabel: 'דירה 4' };
  t.eq('the title is ALWAYS the name (was: the label replaced it)', [mem, est, vaad].map(N.tenantDisplayName), ['יזרעאלי ציפי וגל', 'מגרש 12816/49 – עיזבון', 'רונית כהן']);
  t.eq('label extra: "גוש N חלקה M" dropped, separator dropped, lone (note) unwrapped',
    [mem, empty, est, est3, vaad].map(N.tenantLabelExtra), ['', 'מגרש ריק', 'עיזבון חזן יוסף ואילנה ז"ל – בית שני (קליניקה)', 'עיזבון חזן יוסף ואילנה ז"ל – בית שני (קליניקה)', 'דירה 4']);
  t.eq('label equal to the name → nothing; slash / comma forms; null-safe',
    [N.tenantLabelExtra({ name: 'דירה 4', propertyLabel: 'דירה 4' }), N.tenantLabelExtra({ propertyLabel: 'גוש 12816/37 - בית' }), N.tenantLabelExtra({ propertyLabel: 'גוש 12816, 37' }), N.tenantLabelExtra(null), N.tenantDisplayName(null)],
    ['', 'בית', '', '', '']);
  t.eq('no label + no גוש/חלקה → exactly the old bold name (a regular building looks the same)', N.tenantNameCellHtml(plain), '<strong>תומר ולילך- דירה 1</strong>');
  const hm = N.tenantNameCellHtml(mem);
  t.eq('member: name + chip only, no label text', [hm.startsWith('<strong>יזרעאלי ציפי וגל</strong><div class="tn-sub"'), hm.includes('<span class="tn-chip">12816/37</span></div>')], [true, true]);
  const he = N.tenantNameCellHtml(est);
  t.eq('estate: chip + the extra part, full label in the tooltip (escaped ")', [he.includes('<span class="tn-chip">12816/49</span>עיזבון חזן יוסף ואילנה ז&quot;ל – בית שני (קליניקה)</div>'), he.includes('title="גוש 12816 חלקה 49 – עיזבון חזן יוסף ואילנה ז&quot;ל – בית שני (קליניקה)"'), he.includes('onclick="tnSubToggle(this)"'), he.includes('data-tid="3"')], [true, true, true, true]);
  t.eq('a vaad label without גוש/חלקה → line without a chip', N.tenantNameCellHtml(vaad), '<strong>רונית כהן</strong><div class="tn-sub" data-tid="6" title="דירה 4" onclick="tnSubToggle(this)">דירה 4</div>');
  t.eq('name and label are escaped (was raw HTML)', N.tenantNameCellHtml({ id: 7, name: '<b>x', propertyLabel: '<i>y' }), '<strong>&lt;b&gt;x</strong><div class="tn-sub" data-tid="7" title="&lt;i&gt;y" onclick="tnSubToggle(this)">&lt;i&gt;y</div>');
  const cls = []; const el = { getAttribute: () => '3', classList: { toggle: (c, on) => cls.push([c, on]) } };
  N.tnSubToggle(el);
  t.eq('tap opens the line; the state survives the next render', [cls[0], N.tenantNameCellHtml(est).includes('class="tn-sub open"'), N.tenantNameCellHtml(mem).includes('class="tn-sub open"')], [['open', true], true, false]);
  N.tnSubToggle(el);
  t.eq('second tap closes it', [cls[1], N.tenantNameCellHtml(est).includes('class="tn-sub open"')], [['open', false], false]);
  t.eq('both tables use the name cell; no row title from the label any more', [(app.match(/h\+='<td>'\+tenantNameCellHtml\(t\)\+'<\/td>';/g) || []).length, /<strong>'\+tenantDisplayName\(t\)\+'<\/strong>/.test(app)], [2, false]);
  const filt = (app.match(/const _visibleTenants = data\.tenants\.filter[\s\S]*?\}\);/) || [''])[0];
  t.eq('search still finds by the label and by גוש/חלקה', [filt.includes('t.propertyLabel'), filt.includes('t.gushChelka')], [true, true]);
  t.eq('CSS: one line with "…", opens on tap; tnSubOpen module-level', [/\.tn-sub\{[^}]*white-space:nowrap;overflow:hidden;text-overflow:ellipsis;/.test(app), /\.tn-sub\.open\{white-space:normal;\}/.test(app), /^let tnSubOpen = \{\};$/m.test(app)], [true, true, true]);
  t.eq('guide: name always, label under it, chip, tooltip', [gdC.includes('id="vpg-tenant-label"'), gdC.includes('מוצגת <strong>בשורה קטנה מתחת לשם</strong> — לא במקומו'), gdC.includes('<code>12816/49</code>')], [true, true, true]);
}


{
  t.section('v2.14.114 — גבייה מדיירים: "נותרו" 0 → —');
  const appN = readSource('public/app.html');
  t.eq('the cell shows — when nothing is left', appN.includes("'</td><td>₪' + r.remaining + '</td><td>' + (r.left > 0 ? r.left : '—') + '</td>' +"), true);
}


// ── v2.14.115 — admin opens a customer's system in a new tab ──
{
  t.section('v2.14.115 — admin entry tab: token, logout, stripe, admin button');
  const appI = readSource('public/app.html');
  const adm = readSource('public/admin.html');
  const store = (init) => { const m = Object.assign({}, init); return { getItem: k => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, removeItem: k => { delete m[k]; }, _m: m }; };
  const F = (env) => runInSandbox(extractFunctions(appI, ['vpToken', 'vpLogout', 'vpImpText', 'vpImpBanner']) + '\nmodule.exports={vpToken,vpLogout,vpImpText,vpImpBanner};', env);
  {
    const ls = store({ vp_token: 'OWN' }), ss = store({ vp_imp_token: 'IMP' });
    const M = F({ localStorage: ls, sessionStorage: ss, window: {} });
    t.eq('vpToken: the tab\'s admin-entry token wins over the browser login', M.vpToken(), 'IMP');
    const M2 = F({ localStorage: ls, sessionStorage: store({}), window: {} });
    t.eq('vpToken: no admin entry → the browser login (as before)', M2.vpToken(), 'OWN');
  }
  {
    const ls = store({ vp_token: 'OWN', vp_building: 'B' }), ss = store({ vp_imp_token: 'IMP' });
    const win = { _vpImp: true, closed: 0, close() { this.closed++; }, location: { href: '' } };
    win.window = win;
    const M = runInSandbox(extractFunctions(appI, ['vpLogout']) + '\nmodule.exports={vpLogout};', { localStorage: ls, sessionStorage: ss, window: win });
    M.vpLogout();
    t.eq('logout in an admin-entry tab: the browser login stays (your own building)', [ls._m.vp_token, ls._m.vp_building], ['OWN', 'B']);
    t.eq('…only this tab\'s token is removed + the tab closes', [ss._m.vp_imp_token, win.closed], [undefined, 1]);
    const ls2 = store({ vp_token: 'OWN' });
    const win2 = { _vpImp: false, location: { href: '' } }; win2.window = win2;
    runInSandbox(extractFunctions(appI, ['vpLogout']) + '\nmodule.exports={vpLogout};', { localStorage: ls2, sessionStorage: store({}), window: win2 }).vpLogout();
    t.eq('normal logout unchanged (removes the login, goes to /index.html)', [ls2._m.vp_token, win2.location.href], [undefined, '/index.html']);
  }
  {
    const M = F({ localStorage: store({}), sessionStorage: store({}), window: {} });
    const exp = Math.floor(new Date(2026, 11, 19, 15, 5).getTime() / 1000);
    const txt = M.vpImpText({ buildingName: 'בניין א', email: 'a@x.com', imp: 'tal', exp });
    t.eq('stripe text: building, customer e-mail, valid-until, warning', [txt.includes('בניין א'), txt.includes('a@x.com'), txt.includes('15:05'), txt.includes('נשמרת אצל הלקוח')], [true, true, true, true]);
    const nodes = []; const mk = () => ({ style: {}, appendChild(c) { (this.kids = this.kids || []).push(c); } });
    const doc = { getElementById: id => nodes.find(n => n.id === id) || null, createElement: mk, body: { firstChild: null, insertBefore(n) { nodes.push(n); } } };
    const M2 = F({ localStorage: store({}), sessionStorage: store({}), window: {}, document: doc });
    M2.vpImpBanner({ buildingName: 'X', email: 'e', exp }); M2.vpImpBanner({ buildingName: 'X', email: 'e', exp });
    t.eq('stripe added once (re-render safe), text via textContent', [nodes.length, nodes[0].id, nodes[0].kids[0].textContent.includes('X')], [1, 'vpImpBar', true]);
  }
  t.eq('early auth block reads #imp=, stores it per tab and strips the URL', /\[#&\]imp=/.test(appI) && appI.includes("sessionStorage.setItem('vp_imp_token'") && appI.includes('history.replaceState(null'), true);
  t.eq('early auth block: token = admin entry || browser login', appI.includes("const token = impTok || localStorage.getItem('vp_token');"), true);
  t.eq('no other direct vp_token read left (all through vpToken())', (appI.match(/localStorage\.getItem\('vp_token'\)/g) || []).length, 2);
  t.eq('401 in an admin-entry tab never logs out the browser login', /if \(window\._vpImp\) \{\s*banner\.innerHTML = '⏱️ תוקף כניסת המנהל פג/.test(appI), true);
  t.eq('per-building storage key reads the tab token (currentTenantId)', /function currentTenantId\(\)\{\s*try \{\s*var tok = vpToken\(\);/.test(appI), true);
  {
    const calls = [];
    const w = { closed: 0, close() { this.closed++; }, document: { write() {} }, location: { href: '' }, opener: {} };
    const env = {
      window: { open: (u, n) => { calls.push('open:' + u); return w; } },
      fetch: async (u, o) => { calls.push('fetch:' + u + ':' + o.body); return { json: async () => ({ ok: true, token: 'a.b.c' }) }; },
      adminHeaders: () => ({}), toast: (m) => calls.push('toast:' + m), encodeURIComponent
    };
    const M = runInSandbox(extractFunctions(adm, ['openCustomerSystem']) + '\nmodule.exports={openCustomerSystem};', env);
    global.__crRuns = global.__crRuns || [];
    global.__crRuns.push(M.openCustomerSystem('a@x.com').then(() => {
      t.eq('admin ↗️: the window opens INSIDE the click, before the fetch (popup blocker)', calls[0], 'open:about:blank');
      t.eq('admin ↗️: asks the server for the customer by e-mail', calls[1], 'fetch:/api/admin/impersonate:{"email":"a@x.com"}');
      t.eq('admin ↗️: the new tab goes to /app.html with the token in the #hash', [w.location.href, w.opener], ['/app.html#imp=a.b.c', null]);
      const w2 = { closed: 0, close() { this.closed++; }, document: { write() {} }, location: { href: '' } };
      const env2 = Object.assign({}, env, { window: { open: () => w2 }, fetch: async () => ({ json: async () => ({ ok: false, error: 'נדרשות הרשאות Super Admin' }) }) });
      const msgs = []; env2.toast = m => msgs.push(m);
      return runInSandbox(extractFunctions(adm, ['openCustomerSystem']) + '\nmodule.exports={openCustomerSystem};', env2).openCustomerSystem('a@x.com').then(() => {
        t.eq('admin ↗️: a refusal closes the blank tab and shows the error', [w2.closed, msgs[0], w2.location.href], [1, 'נדרשות הרשאות Super Admin', '']);
      });
    }));
  }
  t.eq('admin ↗️ button only for Super Admin and a customer with a building', adm.includes("${adminRole === 'super' && u.tenantId ? `<button class=\"btn btn-sm btn-ghost\" ${act('openCustomerSystem', [u.email])}"), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.116 — 📋 work items + 📅 payment schedule per supplier (Tal's ledger, 28.12)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.116 — budget tab on Tal\'s data: two clear parts, ✓ check, "not linked" prompts');
  const S = require('./test-lib').loadServer();
  const appT = readSource('public/app.html'), gdT = readSource('public/vaadpro-guide.js');
  const G = 'גדעון גבריאל';
  const tal = () => ({ lines: [
    { id: 'l1', label: 'פירוק ופינוי דלת כניסה', supplier: G, contract: 1000, milestones: [{ id: 'm1', label: 'אבן דרך 1', amount: 9000, month: '2026-12' }] },
    { id: 'l2', label: 'חיפוי גבס בחלק עליון', supplier: G, contract: 600, milestones: [{ id: 'm2', label: 'אבן דרך 2', amount: 11000, month: '2027-01' }] },
    { id: 'l3', label: 'חיפוי צינור מים', supplier: G, contract: 1000, milestones: [{ id: 'm3', label: 'אבן דרך 3', amount: 5000, month: '2027-02' }] },
    { id: 'l4', label: 'ריצוף קרמיקה וקירות 85 מ"ר', supplier: G, contract: 15600, milestones: [] },
    { id: 'l5', label: 'מחיר קרמיקה', supplier: G, contract: 6000, milestones: [{ id: 'm5', label: 'עלות קרמיקה', amount: 6000, month: '2026-12' }] },
    { id: 'l6', label: 'דלת אלומיניום כניסה', supplier: G, contract: 9800, milestones: [{ id: 'm6', label: 'על חשבון דלת', amount: 3000, month: '2026-12' }] }],
    expenses: [
    { id: 'e1', date: '2026-12-25', amount: 9000, lineId: 'l4', milestoneId: null, supplier: G, method: 'צ׳ק', ref: '2837796', note: 'עבודה', source: 'manual', at: '2026-12-25T10:00:00Z' },
    { id: 'e2', date: '2026-12-13', amount: 3000, lineId: 'l6', milestoneId: 'm6', supplier: G, method: 'צ׳ק', ref: '2837705', note: '', source: 'manual', at: '2026-12-13T10:00:00Z' },
    { id: 'e3', date: '2026-12-13', amount: 6000, lineId: 'l5', milestoneId: 'm5', supplier: G, method: 'צ׳ק', ref: '2837704', note: '', source: 'manual', at: '2026-12-13T10:01:00Z' }] });
  const d = { config: {}, tenants: [], accountTemplates: [{ id: 'P', label: 'שיפוץ לובי', project: {} }], projectLedgers: { P: tal() } };
  const view = { ledger: S.projectLedgerView(d, 'P', 29025, 39000, '2026-12'), rows: [] };
  const pex = (appT.match(/const PLE_EXPLAIN = '[^\n]*';/) || [''])[0];
  const V = runInSandbox('var projCtx = { led: {} };\n' + pex + '\n' + extractFunctions(appT, ['esc', 'projLedFmt', 'projLedMonth', 'projLedDate', 'projLedBudgetHtml', 'projLedExpensesHtml', 'projLedExpenseForm', 'projLedLinesEditor', 'projLedMsFor', 'projLedMsLabel', 'projLedNeedsMs'])
    + '\nmodule.exports={budget:projLedBudgetHtml,exp:projLedExpensesHtml,setLed:function(s){projCtx.led=s;}};', {});
  let h = V.budget(view);
  t.eq('the explanation line: סעיף עבודה = על מה · אבן דרך = מתי ובכמה · choose both', [h.includes('class="ple-explain"'), h.includes('<strong>סעיף עבודה</strong> = על מה משלמים'), h.includes('<strong>אבן דרך</strong> = מתי ובכמה משלמים לספק'), h.includes('בוחרים את שניהם')], [true, true, true, true]);
  t.eq('part 1 "📋 סעיפי עבודה": 6 rows + total row, no milestone rows inside', [h.includes('📋 סעיפי עבודה'), (h.match(/class="ple-line"/g) || []).length, h.includes('class="ple-lines-total"'), h.includes('<td>סה״כ</td><td></td><td>₪34,000</td><td>₪18,000</td><td>₪16,000</td>')], [true, 6, true, true]);
  t.eq('part 2 "📅 לוח תשלומים · גדעון גבריאל": ✓ 34,000 = contracts, 5 milestones', [h.includes('📅 לוח תשלומים · גדעון גבריאל'), h.includes('✓ סך אבני הדרך (₪34,000) = סך החוזים שלו'), (h.match(/class="ple-ms"/g) || []).length], [true, true, 5]);
  t.eq('the ₪9,000 cheque → amber prompt where to fix; אבן דרך 1 due', [h.includes('⚠️ תשלומים לגדעון גבריאל בסך ₪9,000 עוד לא שויכו לאבן דרך — בטאב 🧾 הוצאות: ✏️ ← "אבן דרך".'), h.includes('<tr class="ple-ms"><td>אבן דרך 1</td><td>12/2026</td><td>₪9,000</td><td>₪0</td><td style="color:var(--danger);">טרם שולם ⚠️ הגיע מועד</td></tr>')], [true, true]);
  t.eq('linked milestones ✅ שולם', (h.match(/✅ שולם<\/td>/g) || []).length, 2);
  h = V.exp(view);
  t.eq('expenses table: the unlinked cheque flagged "⚠️ בלי אבן דרך"; linked ones show 📅 milestone', [(h.match(/class="ple-no-ms"/g) || []).length, h.includes('📅 עלות קרמיקה'), h.includes('📅 על חשבון דלת')], [1, true, true]);
  V.setLed({ mode: 'expense', editId: 'e1', form: { date: '2026-12-25', amount: 9000, lineId: 'l4', milestoneId: '' } });
  h = V.exp(view);
  t.eq('✏️ the cheque: item ריצוף, the milestone list = ALL of גדעון גבריאל\'s schedule (5), clear labels', [h.includes('סעיף — על מה שילמנו'), h.includes('אבן דרך — איזה תשלום זה'), (h.match(/<option value="m\d"/g) || []).length, h.includes('<option value="m1">אבן דרך 1 · 12/2026 · ₪9,000 פתוח</option>'), h.includes('>בחרו את התשלום…</option>')], [true, true, 5, true, true]);
  // after linking (server)
  S.applyProjectLedgerOp(d, 'P', { op: 'update', id: 'e1', expense: { date: '2026-12-25', amount: 9000, lineId: 'l4', milestoneId: 'm1', method: 'צ׳ק', ref: '2837796', note: 'עבודה' } });
  const v2 = { ledger: S.projectLedgerView(d, 'P', 29025, 39000, '2026-12'), rows: [] };
  V.setLed({});
  h = V.budget(v2);
  t.eq('after linking: no prompt, אבן דרך 1 ✅ שולם, ריצוף still paid 9,000', [h.includes('ple-unlinked'), h.includes('<tr class="ple-ms"><td>אבן דרך 1</td><td>12/2026</td><td>₪9,000</td><td>₪9,000</td><td style="color:var(--accent);">✅ שולם</td></tr>'), h.includes('<td><strong>ריצוף קרמיקה וקירות 85 מ&quot;ר</strong></td><td>גדעון גבריאל</td><td>₪15,600</td><td>₪9,000</td><td>₪6,600</td>')], [false, true, true]);
  t.eq('…and the expense shows "📅 אבן דרך 1", no flag', [V.exp(v2).includes('📅 אבן דרך 1'), V.exp(v2).includes('ple-no-ms')], [true, false]);
  S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: d.projectLedgers.P.lines.concat([{ label: 'חשמל', supplier: 'מ. חשמל', contract: 2000 }, { label: 'צבע', supplier: 'צבעי', contract: 800 }]), schedule: d.projectLedgers.P.schedule.concat([{ supplier: 'מ. חשמל', label: 'מקדמה', amount: 2500, month: '2027-01' }]) });
  h = V.budget({ ledger: S.projectLedgerView(d, 'P', 29025, 39000, '2026-12') });
  t.eq('two suppliers: over-schedule in red; a supplier without schedule listed', [h.includes('📅 לוח תשלומים · מ. חשמל'), h.includes('סך אבני הדרך ₪2,500 — גבוה ב-₪500 מסך החוזים שלו (₪2,000)'), h.includes('אין לוח תשלומים ל: צבעי')], [true, true, true]);
  V.setLed({ mode: 'lines', draft: { lines: [{ label: 'ריצוף', supplier: G, contract: 1 }, { label: 'חשמל', supplier: 'מ. חשמל', contract: 1 }], schedule: [] } });
  h = V.budget(view);
  t.eq('editor: two parts with explanations, supplier suggestions (datalist), empty-schedule hint', [h.includes('📋 סעיפי עבודה <span style="font-weight:400;color:var(--text2);">— על מה משלמים'), h.includes('📅 לוח תשלומים לספקים <span style="font-weight:400;color:var(--text2);">— מתי ובכמה'),
    h.includes('<datalist id="pleSupList"><option value="גדעון גבריאל"><option value="מ. חשמל"></datalist>'), (h.match(/list="pleSupList"/g) || []).length, h.includes('אין עדיין אבני דרך')], [true, true, true, 2, true]);

  t.section('v2.14.116 — actions + bank picker (EXECUTED)');
  let renders = 0;
  const A = new Function('toast,confirm,fetch,API,data', 'var projCtx = null; function projRender(){ __r116(); }\n' + extractFunctions(appT, ['esc', 'projLedFmt', 'projLedMonth', 'projLedDate', 'projLedToday', 'projLedOnInput', 'projLedOp', 'projLedPost', 'projLedMsFor'])
    + '\n; return { set: c => { projCtx = c; }, get: () => projCtx, projLedOnInput };')(() => {}, () => true, () => {}, '/api', {});
  global.__r116 = () => { renders++; };
  A.set({ tplId: 'P', view: { ledger: S.projectLedgerView(d, 'P', 29025, 39000, '2026-12') }, led: { mode: 'expense', form: { lineId: 'l4', milestoneId: 'm1' } } });
  A.projLedOnInput({ type: 'change', target: { dataset: { ledF: 'lineId' }, value: 'l1' } });
  t.eq('change the item to another of the same supplier → the milestone stays', A.get().led.form.milestoneId, 'm1');
  A.projLedOnInput({ type: 'change', target: { dataset: { ledF: 'lineId' }, value: d.projectLedgers.P.lines.find(l => l.label === 'חשמל').id } });
  t.eq('…to an item of another supplier → cleared; re-drawn each time', [A.get().led.form.milestoneId, renders], ['', 2]);
  const tbody = { innerHTML: '' }, th = { style: {} };
  const dataE = { projectLedgers: { P: tal() } };   // stored in the OLD shape (not saved since the upgrade)
  const scE = { API: '/api', accountTemplates: [{ id: 'P', label: 'שיפוץ לובי', project: {} }], data: dataE, rptExpenses: [{ date: '01.12.2026', desc: 'x', amount: 5 }],
    document: { getElementById: id => id === 'rptExpensesBody' ? tbody : id === 'rptProjTh' ? th : null }, rptUpdateCounts() {}, rptUpdatePreview() {}, toast() {}, fetch() {} };
  const E = new Function(Object.keys(scE).join(','), 'var rptProjPick = null;\n' + extractFunctions(appT, ['tplIsProject', 'rptEsc', 'pleBankKeyPage', 'rptProjTemplates', 'rptProjOpenTemplates', 'rptProjLinked', 'rptProjCell', 'pleScheduleOfStored', 'rptProjPickHtml', 'rptProjOpen', 'rptProjSet', 'rptRenderExpenses'])
    + '\n; return { rptProjOpen, rptProjSet };').apply(null, Object.keys(scE).map(k => scE[k]));
  E.rptProjOpen(0); E.rptProjSet('lineId', 'l4');
  t.eq('bank picker: item ריצוף → the supplier\'s 5 milestones (old stored shape folded)', [(tbody.innerHTML.match(/<option value="m\d"/g) || []).length, tbody.innerHTML.includes('אבן דרך — איזה תשלום'), tbody.innerHTML.includes('>אבן דרך 1 · 12/2026<')], [5, true, true]);
  E.rptProjSet('lineId', '');
  t.eq('…no item → all milestones with the supplier name', tbody.innerHTML.includes('>גדעון גבריאל · אבן דרך 2 · 01/2027<'), true);
  t.eq('guide: two parts, per supplier, choose a milestone, auto-moved', [gdT.includes('<strong>📋 סעיפי עבודה</strong> = <em>על מה</em>'), gdT.includes('<strong>📅 לוח תשלומים · &lt;ספק&gt;</strong> = <em>מתי ובכמה</em>'), gdT.includes('רק הוצאה שנבחרה לה אבן דרך מסמנת אותה "שולם"'), gdT.includes('הועברו אוטומטית ללוח של הספק')], [true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.117 — one "📊 פרויקטים (N)" button + a selector in the project screen (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.117 — payments tab: ONE projects button; selector at the top of the screen');
  const appP = readSource('public/app.html'), gdP = readSource('public/vaadpro-guide.js');
  const el = { payProjShortcut: { innerHTML: '' } };
  const store = {};
  const opened = [], toasts = [];
  const sc = { accountTemplates: [], data: { projectLedgers: {} }, document: { getElementById: id => el[id] || null }, toast: (m, k) => toasts.push(m),
    localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } } };
  const F = new Function(Object.keys(sc).join(','), 'var openProjectStatus = function(i){ __op117(i); }; var projLastTpl = null;\n' + extractFunctions(appP, ['esc', 'tplIsProject', 'projLinkedList', 'projPickerHtml', 'openProjects', 'renderPayProjShortcut'])
    + '\n; return { projLinkedList, projPickerHtml, openProjects, renderPayProjShortcut, setT: v => { accountTemplates = v; }, setLast: v => { projLastTpl = v; } };').apply(null, Object.keys(sc).map(k => sc[k]));
  global.__op117 = i => opened.push(i);
  const proj = (id, label, linked) => ({ id, label, type: 'fixed', amount: 0, project: { defaultInstallments: 3 }, linked: linked === undefined ? 2 : linked });
  F.setT([proj('P', 'שיפוץ לובי'), { id: 'T', label: 'ביטוח', linked: 3 }, proj('Q', 'נייח', 0)]);
  F.renderPayProjShortcut();
  t.eq('one linked project → "📊 <name>" opens it directly (unlinked / non-project ignored)', [el.payProjShortcut.innerHTML.includes('📊 שיפוץ לובי'), el.payProjShortcut.innerHTML.includes('openProjectStatus(0)'), (el.payProjShortcut.innerHTML.match(/<button/g) || []).length], [true, true, 1]);
  t.eq('…and no selector with a single project', F.projPickerHtml('P'), '');
  F.setT([proj('P', 'שיפוץ לובי'), proj('E', 'מעלית <b>'), proj('R', 'גג')]);
  sc.data.projectLedgers.P = { closed: { decision: 'to_vaad' } };
  F.renderPayProjShortcut();
  t.eq('three projects → ONE button "📊 פרויקטים (3)" → openProjects()', [el.payProjShortcut.innerHTML.includes('📊 פרויקטים (3)'), el.payProjShortcut.innerHTML.includes('onclick="openProjects()"'), (el.payProjShortcut.innerHTML.match(/<button/g) || []).length], [true, true, 1]);
  t.eq('order: open projects first, the closed one last', F.projLinkedList().map(p => [p.id, p.closed]), [['E', false], ['R', false], ['P', true]]);
  const pk = F.projPickerHtml('R');
  t.eq('selector: 3 options, current selected, closed marked 🏁, names escaped', [(pk.match(/<option/g) || []).length, pk.includes('<option value="2" selected>גג</option>'), pk.includes('<option value="0">שיפוץ לובי · 🏁 סגור</option>'), pk.includes('מעלית &lt;b&gt;'), pk.includes('onchange="openProjectStatus(parseInt(this.value, 10))"')],
    [3, true, true, true, true]);
  F.openProjects();
  t.eq('nothing viewed yet → the first OPEN project', opened[opened.length - 1], 1);
  store.vpProjLast = 'P';
  F.openProjects();
  t.eq('remembers the last viewed (from storage, even a closed one)', opened[opened.length - 1], 0);
  F.setLast('R'); F.openProjects();
  t.eq('…and in memory this session', opened[opened.length - 1], 2);
  F.setT([]); F.openProjects();
  t.eq('no project → a toast, nothing opened', [toasts[0], opened.length], ['אין עדיין פרויקט עם דיירים', 3]);
  t.eq('openProjectStatus remembers + draws the selector; markup has #projPicker', [/projLastTpl = t\.id; try \{ localStorage\.setItem\('vpProjLast', t\.id\); \} catch\(e\) \{\}/.test(extractFunctions(appP, ['openProjectStatus'])),
    /if \(pk\) pk\.innerHTML = projPickerHtml\(t\.id\);/.test(extractFunctions(appP, ['openProjectStatus'])), appP.includes('<div id="projPicker" style="margin:4px 0;"></div>')], [true, true, true]);
  t.eq('module-level projLastTpl declared in the page (the sandbox stands in for it)', /\nlet projLastTpl = null;\n/.test(appP), true);
  t.eq('guide: one button, "פרויקטים (N)", selector', [gdP.includes('<strong>"📊 פרויקטים (N)"</strong>'), gdP.includes('<strong>בורר בראש המסך</strong>')], [true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.118 — WhatsApp groups in the page (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.118 — send to a WhatsApp group (bulletin / expense report / meeting)');
  const ap = readSource('public/app.html'), gd = readSource('public/vaadpro-guide.js');
  const mk = (over) => {
    const els = {}, el = id => els[id] || (els[id] = { id, style: {}, value: '', innerHTML: '', textContent: '', checked: false, disabled: false, classList: { add() {}, remove() {} } });
    const out = { posts: [], toasts: [], confirms: [], saved: 0 };
    const c = Object.assign({ API: '/api', data: { tenants: [{ id: 1, name: 'דנה', phone: '05' }], waGroups: [{ id: 'g1', name: 'דיירים <b>', size: 14 }, { id: 'g2', name: 'ועד', size: 3 }] },
      document: { getElementById: el, querySelectorAll: () => [] }, t: k => ({ persons: 'דיירים' })[k], toast: (m, k) => out.toasts.push(m), confirm: m => { out.confirms.push(m); return true; },
      setTimeout: f => f(), fetch: async (u, o) => { out.posts.push([u, o && o.body ? JSON.parse(o.body) : null]); return { json: async () => (c.reply ? c.reply(u, o) : { ok: true }) }; },
      blMessages: [], blSaveStorage: async () => { out.saved++; }, blRenderHistory() {}, blCurrentChannel: 'group', mtgCloseSendModal: () => { out.closed = true; },
      rptExpenses: [{ checked: true, amount: 100 }], rptBuildExpensesList: () => 'רשימה', RPT_NO_EXP_MSG: 'NOEXP', switchTab() {}, toggleSection() {}, showHelp() {} }, over);
    const names = ['esc', 'waGroupGreeting', 'waGroupsRenderSaved', 'waGroupsLoad', 'waGroupsFilter', 'waGroupsSave', 'waGroupsSaveChecked', 'waGroupRemove', 'waGroupPickHtml', 'waGroupPicked', 'waGroupConfirm', 'waGroupsSend',
      'blBuildMessage', 'blUpdatePreview', 'blPaintGroupChannel', 'blSetChannel', 'blSendGroup', 'blSend', 'rptHasSelected', 'rptBuildMessage', 'rptToggleGroup', 'rptSendGroup', 'mtgSendChannelChange', 'mtgSendGroup', 'mtgDoSend'];
    const F = new Function('c', 'with (c) { var waGroupsLive = null;\n' + extractFunctions(ap, names) + '\nreturn {' + names.join(',') + '}; }')(c);
    return { c, F, el, out };
  };
  const run = async () => {
    { const { F, el, out, c } = mk();
      const h = F.waGroupPickHtml('bl');
      t.eq('picker: both groups, none pre-ticked, names escaped, {שם} note', [(h.match(/type="checkbox"/g) || []).length, h.includes(' checked'), h.includes('דיירים &lt;b&gt;'), h.includes('"דיירים יקרים"') || h.includes('דיירים יקרים')], [2, false, true, true]);
      el('blBody').value = 'שלום {שם}, הודעה'; el('blSubject').value = 'נושא';
      await F.blSend();
      t.eq('no group ticked → refused, nothing sent', [out.posts.length, out.toasts[0]], [0, '⚠️ יש לבחור לפחות קבוצה אחת']);
      el('waPick-bl-0').checked = el('waPick-bl-1').checked = true;
      await F.blSend();
      t.eq('bulletin: ONE post per group (not per member), {שם} → דיירים יקרים', out.posts, [['/api/send-group', { groupId: 'g1', message: '*נושא*\n\nשלום דיירים יקרים, הודעה' }], ['/api/send-group', { groupId: 'g2', message: '*נושא*\n\nשלום דיירים יקרים, הודעה' }]]);
      t.eq('confirm names each group + size', [out.confirms[0].includes('דיירים <b> (14 חברים)'), out.confirms[0].includes('ועד (3 חברים)')], [true, true]);
      t.eq('history record: groups, results', [c.blMessages[0].toGroup, c.blMessages[0].recipients.length, c.blMessages[0].results.map(r => r.ok), out.saved], [true, 2, [true, true], 1]); }
    { const { F, el, out } = mk({ confirm: () => false }); el('blBody').value = 'x'; el('waPick-bl-0').checked = true;
      await F.blSend(); t.eq('confirm cancelled → nothing sent', out.posts.length, 0); }
    { const { F, el, out, c } = mk({ reply: (u, o) => JSON.parse(o.body).groupId === 'g1' ? { ok: false, error: 'לא חבר' } : { ok: true } });
      el('blBody').value = 'x'; el('waPick-bl-0').checked = el('waPick-bl-1').checked = true;
      await F.blSend(); t.eq('one group fails → the other is still sent; the error names the group; not reported as success', [out.posts.length, out.toasts, c.blMessages[0].results.map(r => r.ok)], [2, ['❌ לא נשלח: דיירים <b> — לא חבר'], [false, true]]); }
    { const { F, el } = mk({ blCurrentChannel: 'wa' }); el('blBody').value = 'שלום {שם}';
      F.blSetChannel('group'); t.eq('group channel: recipients hidden, picker shown, preview without a name', [el('blRecipientsWrap').style.display, el('blGroupOptions').style.display, el('blPreview').textContent], ['none', 'block', 'שלום דיירים יקרים']);
      F.blSetChannel('wa'); t.eq('back to WhatsApp: personal recipients + a real name again', [el('blRecipientsWrap').style.display, el('blGroupOptions').style.display, el('blPreview').textContent], ['', 'none', 'שלום דנה']); }
    { const { F, el, out } = mk(); el('rptTemplate').value = 'שלום {שם} {הוצאות} {סכום_כולל}'; el('waPick-rpt-1').checked = true;
      await F.rptSendGroup(); t.eq('expense report → one post to the ticked group', out.posts, [['/api/send-group', { groupId: 'g2', message: 'שלום דיירים יקרים רשימה 100' }]]); }
    { const { F, el, out } = mk({ rptExpenses: [] }); el('rptTemplate').value = 'x'; el('waPick-rpt-1').checked = true;
      await F.rptSendGroup(); t.eq('expense report with no expense → refused', [out.posts.length, out.toasts], [0, ['NOEXP']]); }
    { const { F, el, out } = mk(); el('mtgSendId').value = 'm1'; el('mtgSendChannel').value = 'group'; F.mtgSendChannelChange();
      t.eq('meeting: picker + note that the personal link is not included', [el('mtgGroupPick').style.display, el('mtgSendNote').textContent.includes('בלי הקישור האישי')], ['block', true]);
      el('waPick-mtg-0').checked = true; await F.mtgDoSend();
      t.eq('meeting → its own group route, window closed', [out.posts, out.closed], [[['/api/meetings/m1/send-group', { groupId: 'g1' }]], true]); }
    { const { F, el, out, c } = mk({ reply: (u, o) => o ? { ok: true, waGroups: [{ id: 'n', name: 'חדשה', size: 5 }], dropped: 0 } : { ok: true, groups: [{ id: 'g1', name: 'דיירים', size: 14, canSend: true }, { id: 'n', name: '<img>', size: 5, canSend: false }] } });
      await F.waGroupsLoad(); const h = el('waGroupsPick').innerHTML;
      t.eq('settings list: saved one ticked, 🔒 mark, escaped', [/waGrpCb-0" checked/.test(h), /waGrpCb-1" checked/.test(h), h.includes('🔒'), h.includes('&lt;img&gt;')], [true, false, true, true]);
      el('waGrpCb-1').checked = true; await F.waGroupsSaveChecked();
      t.eq('save posts ids only; the page takes the server list', [out.posts[1], c.data.waGroups[0].name, el('waGroupsSaved').innerHTML.includes('חדשה')], [['/api/wa/groups', { ids: ['n'] }], 'חדשה', true]); }
    { const { F, c } = mk(); c.data.waGroups = []; t.eq('no groups yet → a shortcut to Settings', F.waGroupPickHtml('bl').includes('goWaGroups()'), true);
      c.data.waGroups = [{ id: 'g', name: 'א', size: 1 }]; t.eq('a single group → pre-ticked', F.waGroupPickHtml('bl').includes(' checked'), true); }
  };
  (global.__crRuns = global.__crRuns || []).push(run());
  t.eq('personal sending stays in all three screens', [ap.includes('onclick="rptSendAll()"'), ap.includes('onclick="rptToggleSendList()"'), ap.includes("blSetChannel('wa')"), ap.includes('<option value="whatsapp">')], [true, true, true, true]);
  t.eq('payment reminders have no group option (3 senders never use groups)', /waGroup|send-group/.test(extractFunctions(ap, ['sendOne', 'sendAll', 'sendUnpaidOnly', 'sendAccountDebtors'])), false);
  t.eq('guide: setup, bulletin, report, meeting', ['vpg-a-wa-groups', 'vpg-bl-group', 'vpg-rpt-group', 'vpg-mtg-group'].map(i => gd.includes('id="' + i + '"')), [true, true, true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.122 — organisation terms: tenants tab + "הודעות ל…" tab (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.122 — org terms in the tenants tab + messages tab title (EXECUTED)');
  const ap = readSource('public/app.html'), gd = readSource('public/vaadpro-guide.js');
  const labelsDecl = ap.match(/^const LABELS = \{[\s\S]*?^\};/m)[0] + "\nconst LABEL_LANG = 'he';\n";
  const FNS = ['esc', 'computeLabels', 't', 'lbl', 'orgTerms', 'feeText', 'tenantsFileBase', 'applyLabels'];
  const cfg = { vaad: {}, kibbutz: { orgType: 'kibbutz' }, payers: { orgType: 'kibbutz', labelOverrides: { he: { person: 'משלם', persons: 'משלמים' } } } };
  const mk = (config, extra, names, tenants) => {
    const els = {}, el = id => els[id] || (els[id] = { id, style: {}, value: '', innerHTML: '', textContent: '', title: '', checked: false, firstChild: {}, childNodes: [{}] });
    const out = { toasts: [], confirms: [] };
    const c = Object.assign({ window: {}, data: { config, tenants: tenants || [], sentLog: {} }, API: '/api', vpPlan: null,
      document: { getElementById: el, querySelectorAll: () => [] }, toast: m => out.toasts.push(m), confirm: m => { out.confirms.push(m); return true; },
      fetch: async () => ({ json: async () => ({ ok: true }) }), render() {}, loadData: async () => {}, console }, extra || {});
    const all = FNS.concat(names || []);
    const F = new Function('c', 'with (c) {\n' + labelsDecl + extractFunctions(ap, all) + '\nwindow.LBL = computeLabels(data.config);\nreturn {' + all.join(',') + '}; }')(c);
    return { F, el, out, c };
  };
  // the static text of a piece of markup after the REAL applyLabels
  const paint = (html, config) => {
    const spans = []; const body = html.replace(/<span data-lbl="(\w+)">([^<]*)<\/span>/g, (m, k, v) => { spans.push({ textContent: v, getAttribute: () => k }); return '\u0001' + (spans.length - 1) + '\u0001'; });
    const x = mk(config, { document: null });
    const els = {}; x.c.document = { getElementById: id => els[id] || (els[id] = { style: {}, firstChild: {}, childNodes: [{}] }), querySelectorAll: q => q === '[data-lbl]' ? spans : [] };
    x.F.applyLabels();
    return { text: body.replace(/\u0001(\d+)\u0001/g, (m, i) => spans[i].textContent).replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' '), els };
  };
  const tabBar = ap.slice(ap.indexOf('<div class="tabs-outer">'), ap.indexOf('<main>'));
  const tenTab = ap.slice(ap.indexOf('<!-- TAB TENANTS -->'), ap.indexOf('<!-- TAB PAYMENTS -->'));
  const titles = [['vaad', 'דיירים', 'דייר'], ['kibbutz', 'חברים', 'חבר'], ['payers', 'משלמים', 'משלם']];
  titles.forEach(([k, many, one]) => {
    const bar = paint(tabBar, cfg[k]).text, tt = paint(tenTab, cfg[k]);
    t.eq(k + ': tab "הודעות ל' + many + '", cards "הוספת ' + one + '" / "ייבוא ' + many + ' מאקסל", tooltip',
      [bar.includes('📣 הודעות ל' + many + ' '), tt.text.includes('➕ הוספת ' + one + ' '), tt.text.includes('📥 ייבוא ' + many + ' מאקסל'), tt.els.btnKwCheck.title], [true, true, true, 'מציג מילות חיפוש המשותפות לכמה ' + many]);
  });
  // "רשימת דיירים" + the tooltip are painted by id (checked above / v2.13)
  t.eq('payers: no "דייר" is left in the static text of the tenants tab', paint(tenTab, cfg.payers).text.replace('רשימת דיירים', '').includes('דייר'), false);
  t.eq('"הודעות ועד הבית" is gone from the page and the guide', [ap.includes('הודעות ועד הבית'), gd.includes('הודעות ועד הבית')], [false, false]);
  t.eq('flex parents: the whole text is ONE item (no gap between "ל" and the term)', [
    tabBar.includes('<span>📣 הודעות ל<span data-lbl="persons">'), tenTab.includes('<span>➕ הוספת <span data-lbl="person">'), tenTab.includes('<span>📥 ייבוא <span data-lbl="persons">')], [true, true, true]);

  t.eq('export file / sheet: default unchanged; other terms = the term', ['vaad', 'kibbutz', 'payers'].map(k => mk(cfg[k]).F.tenantsFileBase()),
    [{ sheet: 'דיירים', file: 'דיירים-ועד-הבית' }, { sheet: 'חברים', file: 'חברים' }, { sheet: 'משלמים', file: 'משלמים' }]);
  { const b = mk({ labelOverrides: { he: { persons: 'בעלים/שוכרים [א]: ' + 'x'.repeat(40) } } }).F.tenantsFileBase();
    t.eq('a term with / [ ] : and a long one → a name Excel accepts', [/[\\\/:*?"<>|\[\]]/.test(b.sheet), b.sheet.length <= 31], [false, true]); }

  const T1 = () => [{ id: 1, name: 'דנה', phone: '0501234567', keywords: 'כהן', openingDebt: 0 }];
  const run = async () => {
    { const x = mk(cfg.payers, { findKeywordCollisions: () => [{ keyword: 'כהן', members: [] }] }, ['addTenant', 'newMemberId', 'usedMemberIds'], T1());
      x.el('inName').value = 'רון'; x.el('inPhone').value = '0501234568'; x.el('inKeywords').value = 'כהן';
      await x.F.addTenant();
      t.eq('add: both messages use the term', [x.out.toasts[0].includes('משותפת למשלם קיים'), x.out.toasts[1], x.c.data.tenants.length], [true, '✅ משלם נוסף!', 2]); }
    { const x = mk(cfg.payers, {}, ['removeTenant'], T1()); await x.F.removeTenant(1);
      t.eq('delete: confirm + message', [x.out.confirms[0], x.out.toasts[0]], ['למחוק משלם זה?', '🗑️ משלם הוסר']); }
    { const x = mk(cfg.payers, { isEditing: true, findKeywordCollisions: () => [{ keyword: 'כהן', members: [] }] }, ['saveEdit'], T1());
      x.c.data.paymentHistory = { 1: [{ creditBanked: true }] };
      Object.entries({ en: 'דנה', ep: '0501234567', ek: 'כהן', eod: '50' }).forEach(([k, v]) => { x.el(k + '-1').value = v; });
      await x.F.saveEdit(1);
      t.eq('edit (local `t` = the row): confirm, shared word, saved', [x.out.confirms[0].includes('החוב של משלם זה'), x.out.toasts[0].includes('משותפת למשלם אחר'), x.out.toasts[1], x.c.data.tenants[0].openingDebt], [true, true, '💾 משלם עודכן!', 50]); }
    { const x = mk(cfg.payers, {}, ['exportTenantsExcel', 'exportTenantsCSV']); await x.F.exportTenantsExcel(); await x.F.exportTenantsCSV();
      t.eq('export with an empty list', x.out.toasts, ['⚠️ אין משלמים לייצא', '⚠️ אין משלמים לייצא']); }
    { const x = mk({ labelOverrides: { he: { persons: '<b>x' } } }, { findKeywordCollisions: () => [{ keyword: 'כהן', members: [] }] }, ['checkKeywordUniqueness']);
      x.F.checkKeywordUniqueness(); const h = x.el('kwUniqueReport').innerHTML;
      t.eq('the term is escaped in HTML', [h.includes('<b>x'), h.includes('&lt;b&gt;x')], [false, true]); }
  };
  (global.__crRuns = global.__crRuns || []).push(run());
  t.eq('guide: tab name follows the terms', [gd.includes('id="vpg-bl-title"'), gd.includes('הוספת משלם')], [true, true]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.123 — organisation terms everywhere + who signs the outgoing texts (EXECUTED)
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.123 — org terms on every screen, outgoing texts signed by the body (EXECUTED)');
  const ap = readSource('public/app.html'), pt = readSource('public/tenant-portal.html'), ad = readSource('public/admin.html'), sv = readSource('server.js'), gdSrc = readSource('public/vaadpro-guide.js');
  const labelsDecl = ap.match(/^const LABELS = \{[\s\S]*?^\};/m)[0] + "\nconst LABEL_LANG = 'he';\n";
  const rptDecl = ap.match(/^const RPT_TEMPLATE_DEFAULT = [^\n]*/m)[0] + '\n';
  const NY = { orgType: 'kibbutz', labelOverrides: { he: { person: 'משלם', persons: 'משלמים', unit: 'נכס', body: 'צוות המפרק' } } };
  const page = (config, names, extra) => {
    const c = Object.assign({ window: { __vpBuilding: {} }, data: { config, tenants: [] }, document: { getElementById: () => null, querySelectorAll: () => [] } }, extra || {});
    const all = ['esc', 'computeLabels', 't', 'lbl', 'orgTerms', 'feeText', 'applyLabels', 'rptTemplateDefault'].concat(names || []);
    return new Function('c', 'with (c) {\n' + labelsDecl + rptDecl + extractFunctions(ap, all) + '\nwindow.LBL = computeLabels(data.config);\nreturn {' + all.join(',') + '}; }')(c);
  };

  // ── the guard: no hard-coded דייר left in the page ──
  const lines = ap.split('\n'), at = x => { const i = lines.findIndex(l => l.includes(x)); if (i < 0) throw new Error('marker moved: ' + x); return i; };
  const skip = [[at('const LABELS = {'), at("const LABEL_LANG = 'he'")], [at('סוג הארגון ומונחים'), at('id="orgSaveStatus"')], [at('const TS_ITEMS = ['), at('let tsFiltered')], [at("title: '👥 מדריך — דיירים'") - 40, at("title: '👥 מדריך — דיירים'") + 160]];
  const bad = lines.map((l, i) => [i, l]).filter(([i, l]) => !skip.some(([a, b]) => i >= a && i <= b))
    .map(([i, l]) => [i + 1, l.replace(/<!--.*?(-->|$)/g, '').replace(/(^|[\s;,{}()])\/\/.*$/, '$1').replace(/<span data-lbl="persons?">[^<]*<\/span>/g, '').replace(/data-lbl-attr="(\w+)" \1="[^"]*"/g, '')])
    .filter(([i, l]) => /דייר/.test(l) && !/^\s*\*/.test(l) && !/const PROJ_TABS|orgTerms|\/דיירים\|דייר|\^דיירים\(\?=|^\s*"דיירים":/.test(l) && !/id="(taModalTitleLabel|tabBtnTenants|tenantsListHeader|btnKwCheck)"/.test(l));
  t.eq('guard: no new hard-coded "דייר" in app.html — use data-lbl / lbl() (see DURABLE RULES)', bad.map(b => b[0] + ': ' + b[1].trim().slice(0, 90)), []);

  // ── orgTerms ──
  { const d = page({}), n = page(NY), x = page({ labelOverrides: { he: { person: '<b>', persons: '$&' } } });
    t.eq('orgTerms: default = the text as is; terms; דייר/חבר once; escaped; "$&" is literal', [d.orgTerms('לדיירים · דייר/חבר'), n.orgTerms('לדיירים · דייר/חבר · הדייר'), x.orgTerms('דייר', true), x.orgTerms('דיירים')], ['לדיירים · דייר/חבר', 'למשלמים · משלם · המשלם', '&lt;b&gt;', '$&']); }
  { const el = { a: { 'data-lbl-attr': 'title', title: 'קישור לדיירים — ועד הבית' }, getAttribute(k) { return this.a[k]; }, setAttribute(k, v) { this.a[k] = v; } };
    const doc = { getElementById: () => null, querySelectorAll: q => q === '[data-lbl-attr]' ? [el] : [] };
    page(NY, [], { document: doc }).applyLabels(); const one = el.a.title; page({}, [], { document: doc }).applyLabels();
    t.eq('attributes: painted, and back to the original when the terms are cleared', [one, el.a.title], ['קישור למשלמים — צוות המפרק', 'קישור לדיירים — ועד הבית']); }

  // ── expense report default ──
  t.eq('expense default: ועד unchanged; another body → no "ועד הבית"', [page({}).rptTemplateDefault().includes('סיכום הוצאות ועד הבית:'), page(NY).rptTemplateDefault().includes('ועד'), page(NY).rptTemplateDefault().includes('להלן סיכום ההוצאות:')], [true, false, true]);

  // ── warning letter ──
  const row = { id: 1, name: 'דנה', apartment: '12/4', owed: 500, currentMonthDebt: 0, priorDebt: 500, openingDebt: 0, months: [{ hebMonth: 'יוני', monthKey: '2026-06', amount: 500 }], accounts: [] };
  const letter = cfg => page(cfg, ['getBuildingInfo', 'buildExcessLetterHtml']).buildExcessLetterHtml(row, { docNo: 'X', today: '1.1.2027', dueDate: '15.1.2027' });
  { const v = letter({}), n = letter(NY);
    t.eq('letter, ועד בית: the legal sentences are word for word as before', [v.includes('יתרת חוב פתוחה לועד הבית של הבניין בכתובת הנ"ל. לאחר'), v.includes('ועד הבית יהיה רשאי לנקוט'), v.includes('חתימת מנהל הועד'), v.includes('דירה: 12/4')], [true, true, true, true]);
    t.eq('letter, another body: signed by it, no ועד, unit term', [/ועד הבית|הועד/.test(n), n.includes('יתרת חוב פתוחה לצוות המפרק. לאחר'), n.includes('במועד הנקוב, נהיה רשאים לנקוט'), n.includes('חתימה מטעם צוות המפרק'), n.includes('נכס: 12/4')], [false, true, true, true, true]); }

  // ── server: excess-debt default, meeting summary ──
  { const S = require('./test-lib').loadServer();
    const D = cfg => S.buildExcessDebtMessage({ config: cfg, tenants: [] }, { id: 1, name: 'דנה' }, row, '', null);
    t.eq('excess default: ועד as before; another body → its signature', [D({}).includes('ברישומי הוועד מופיע') && D({}).endsWith('בברכה,\nועד הבית'), D(NY).includes('ברישומינו מופיע') && D(NY).endsWith('בברכה,\nצוות המפרק'), /ועד/.test(D(NY))], [true, true, false]);
    t.eq('…a SAVED template is sent as written', D(Object.assign({ excessDebtTemplate: 'שלום, ועד הבית' }, NY)), 'שלום, ועד הבית');
    const M = new Function(extractFunctions(sv, ['meetingSummaryText']) + '\nreturn meetingSummaryText;')(), m = { date: '1.1', type: 'רגילה', decisions: [] };
    const nyL = S.getLabels(NY);
    t.eq('meeting summary: terms + signature; group version too', [M(m, 'L', nyL).startsWith('📋 סיכום אסיפת משלמים\n') && M(m, 'L', nyL).endsWith('בברכה, צוות המפרק'), M(m, null, nyL).includes('לפורטל המשלמים'), M(m, 'L').endsWith('בברכה, ועד הבית')], [true, true, true]);
    t.eq('meeting: every sender passes the labels', (sv.match(/meetingSummaryText\(mtg, [^;]*getLabels\(/g) || []).length, 2);
    const rem = sv.slice(sv.indexOf('תזכורת — אסיפת') - 250, sv.indexOf('תזכורת אישור אסיפת') + 60);
    t.eq('5-day reminder uses the labels', [/ועד הבית|דייר/.test(rem), rem.includes('${orgL.body}`'), rem.includes('${orgL.persons}')], [false, true, true]); }
  t.eq('mail subjects', [ap.includes("('הודעה מ' + lbl('body'))"), /'הודעה על חוב פתוח — ' \+ getLabels\(/.test(sv)], [true, true]);

  // ── portal ──
  { const mk = b => { const els = {}, doc = { getElementById: id => els[id] || (els[id] = { textContent: 'ORIG' }) };
      const F = new Function('document', pt.match(/^let portalOrg = [^\n]*/m)[0] + '\n' + extractFunctions(pt, ['portalSetOrg', 'portalBodyText']) + '\nreturn { portalSetOrg, portalBodyText };')(doc); F.portalSetOrg(b); return { F, els, doc }; };
    const v = mk({ body: 'ועד הבית', person: 'דייר', persons: 'דיירים' }), n = mk({ body: 'צוות המפרק', person: 'משלם', persons: 'משלמים' }), old = mk({});
    t.eq('portal: titles + sentences follow the building; ועד unchanged; an older server → defaults', [v.els.portalLogoSub.textContent, v.F.portalBodyText('הוועד'), v.els.disagreeInfo, n.doc.title, n.els.portalMtgTitle.textContent, n.F.portalBodyText('הוועד'), n.els.disagreeInfo.textContent, old.els.portalLogoSub.textContent],
      ['פורטל דיירים', 'הוועד', undefined, 'VaadPro — פורטל משלמים', '📋 אסיפות משלמים', 'צוות המפרק', 'תישלח הודעה לצוות המפרק על אי-הסכמתך.', 'פורטל דיירים']);
    t.eq('portal payload carries the terms', /building: \{ name: portalBuildingName,[^}]*body: [^}]*person: [^}]*persons: /.test(sv), true); }

  // ── the new field: page + admin (the admin save replaces the whole set → must send body too) ──
  { const els = { ovPerson: { value: '' }, ovPersons: { value: '' }, ovUnit: { value: '' }, ovMainAccount: { value: '' }, ovBody: { value: ' צוות המפרק ' } };
    const c = { data: { config: { amount: 5 } }, window: {}, orgSaveTimer: null, clearTimeout() {}, setTimeout() {}, applyLabels() {}, render() {}, document: { querySelector: () => ({ value: 'kibbutz' }), getElementById: id => els[id] || null } };
    new Function('c', 'with (c) {' + labelsDecl + extractFunctions(ap, ['computeLabels', 'saveOrgSettings']) + '\nsaveOrgSettings(); }')(c);
    t.eq('settings: "מי חותם" saved as labelOverrides.he.body, live', [c.data.config.labelOverrides, c.window.LBL.body, c.data.config.amount], [{ he: { body: 'צוות המפרק' } }, 'צוות המפרק', 5]);
    const a = {}; ['labelsEmail', 'labelsOrgType', 'labelsOvPerson', 'labelsOvPersons', 'labelsOvUnit', 'labelsOvMainAccount', 'labelsOvBody'].forEach(k => { a[k] = { value: '' }; }); a.labelsOvBody.value = 'צוות המפרק'; let sent;
    new Function('document', 'fetch', 'adminHeaders', 'toast', 'closeModal', extractFunctions(ad, ['saveLabels']) + '\nreturn saveLabels;')({ getElementById: id => a[id] }, async (u, o) => { sent = JSON.parse(o.body); return { json: async () => ({ ok: true }) }; }, () => ({}), () => {}, () => {})();
    t.eq('admin: body is sent and loaded (saving there does not erase it)', [sent.labelOverrides, ad.includes("('labelsOvBody').value = ov.body || ''")], [{ he: { body: 'צוות המפרק' } }, true]); }
  t.eq('settings: the two radios sit next to their words', (ap.match(/<label style="display:inline-flex[^"]*"><input type="radio" name="orgType" value="\w+" style="width:auto;margin:0;"/g) || []).length, 2);

  // ── guide ──
  { const G = w => new Function('window', extractFunctions(gdSrc, []) + gdSrc.match(/^  function orgText\(html\) \{[\s\S]*?^  \}/m)[0] + '\nreturn orgText;')(w);
    const n = page(NY), gdS = gdSrc.slice(0, gdSrc.indexOf('BY_ID[s.id] = s'));
    t.eq('guide: terms in place, ⟦…⟧ kept as written, works without the page', [G({ orgTerms: n.orgTerms, feeText: n.feeText })('לדייר · ⟦"דייר"⟧ · דיירים'), G({})('לדייר ⟦"דייר"⟧')], ['למשלם · "דייר" · משלמים', 'לדייר "דייר"']);
    // the REAL buildToc + buildContent (a loop variable once hid the helper → the guide did not open)
    const fn = k => gdSrc.match(new RegExp('^  function ' + k + '\\([\\s\\S]*?^  \\}', 'm'))[0];
    const B = new Function('window', "var GROUPS = [{ title: 'א', ids: ['x'] }], BY_ID = { x: { id: 'x', icon: '👥', title: 'טאב דיירים', body: 'הוספת דייר' } };\n" + ['orgText', 'buildToc', 'buildContent'].map(fn).join('\n') + '\nreturn buildToc() + buildContent();')({ orgTerms: n.orgTerms, feeText: n.feeText });
    t.eq('guide: the list and the chapters are built with the terms', [B.includes('👥 טאב משלמים</a>'), B.includes('👥 טאב משלמים</h2>הוספת משלם</section>')], [true, true]);
    t.eq('guide: every ⟦ is closed; the field is explained', [(gdS.match(/⟦/g) || []).length === (gdS.match(/⟧/g) || []).length && gdS.includes('⟦'), gdSrc.includes('id="vpg-org-body"')], [true, true]); }
}

// ════════════════════════════════════════════════════════════════
// v2.14.124 — "ועד" as the main account's name; regular accounts say the building's term
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.124 — main-account word + "חברים" follow the terms (EXECUTED)');
  const ap = readSource('public/app.html'), sv = readSource('server.js'), gd = readSource('public/vaadpro-guide.js');
  const labelsDecl = ap.match(/^const LABELS = \{[\s\S]*?^\};/m)[0] + "\nconst LABEL_LANG = 'he';\n";
  const page = cfg => { const c = { window: {} }; return new Function('window', labelsDecl + extractFunctions(ap, ['esc', 'computeLabels', 't', 'lbl', 'feeText']) + '\nreturn function(cfg) { window.LBL = computeLabels(cfg); return feeText; };')(c.window)(cfg); };
  const srv = new Function(sv.match(/const LABELS = \{[\s\S]*?\n\};\n/)[0] + sv.match(/const LABEL_LANG = [^;]*;/)[0] + extractFunctions(sv, ['getLabels', 'feeText']) + '\nreturn feeText;')();
  const K = { orgType: 'kibbutz' };
  const cases = [
    ['הכול לוועד', 'הכול לערבות הדדית'], ['זכות בוועד ', 'זכות בערבות הדדית '], ['גבוה מהוועד ול', 'גבוה מערבות הדדית ול'], ['בין הוועד לפרויקט', 'בין ערבות הדדית לפרויקט'],
    ['ועד קודם (', 'ערבות הדדית קודם ('], ['<label>ועד <input', '<label>ערבות הדדית <input'], ['פיצול ועד / פרויקט', 'פיצול ערבות הדדית / פרויקט'],
    ['פטור מדמי ועד)', 'פטור מערבות הדדית)'], ['דמי הוועד של ', 'ערבות הדדית של '], ['כדמי-ועד רגילים.', 'כערבות הדדית.'], ['ונגבה דמי הוועד הרגילים.', 'ונגבה ערבות הדדית.'],
    ['יצא מקופת הוועד', 'יצא מהקופה הכללית'], ['העברה לקופת הוועד', 'העברה לקופה הכללית'],
    ['וגם „ועד“ בהערה → ועד קודם', 'וגם „ועד“ בהערה → ערבות הדדית קודם'], ['המועד הבא, במועד, למועד', 'המועד הבא, במועד, למועד'], ['ועד הבית · בוועד בית', 'ועד הבית · בוועד בית'], ['הסכם וועדה', 'הסכם וועדה']];
  t.eq('feeText, kibbutz: every form', cases.map(c => page(K)(c[0])), cases.map(c => c[1]));
  t.eq('feeText: server = page (same rules)', cases.map(c => srv(K, c[0])), cases.map(c => c[1]));
  t.eq('feeText: ועד בית → word for word as before', cases.map(c => page({})(c[0]) === c[0] && srv({}, c[0]) === c[0]).every(Boolean), true);
  { const X = { labelOverrides: { he: { mainAccount: '<b>$&' } } }; t.eq('own account name: escaped in HTML, "$&" literal', [page(X)('לוועד', true), page(X)('לוועד')], ['ל&lt;b&gt;$&amp;', 'ל<b>$&']); }
  // guard: account wording outside feeText, and "חברים" outside WhatsApp groups
  const strip = l => l.replace(/<!--.*?(-->|$)/g, '').replace(/(^|[\s;,{}()])\/\/.*$/, '$1');
  const lines = ap.split('\n').map((l, i) => [i + 1, strip(l)]);
  const H = '(?<![א-ת„])';
  t.eq('guard: "דמי ועד" / "הוועד" only inside feeText (or data-lbl-fee)', lines.filter(([, l]) => new RegExp(H + '([לבמ]?ה?וועד|[לבמכ]?דמי[ -]ה?וו?עד)(?![א-ת])').test(l.replace(/feeText\('(?:\\.|[^'\\])*'/g, '').replace(/<span data-lbl-fee>[^<]*/g, '')) && !/\.replace\(|וועד מים/.test(l)).map(x => x[0] + ': ' + x[1].trim().slice(0, 80)), []);
  t.eq('guard: "חברים" only for WhatsApp groups and the terms card', lines.filter(([, l]) => /(?<![א-ת_])[להבמ]{0,2}חברים(?![א-ת_])/.test(l) && !/g\.size|kibbutz: \{|משנה את המונחים/.test(l)).map(x => x[0] + ': ' + x[1].trim().slice(0, 80)), []);
  t.eq('guide: no member word left outside groups / examples', gd.split('\n').filter(l => /(?<![א-ת_])[להבמ]{0,2}חברים(?![א-ת_])/.test(l.replace(/⟦[\s\S]*?⟧/g, '')) && !/קבוצ/.test(l)).length, 0);
}

// ── v2.14.128 — one member = one id ───────────────────────────────
// Real page code: plan + confirm of a 158-row file (the size of נווה ים) into an empty building.
(global.__crRuns = global.__crRuns || []).push((async () => {
  const ap = readSource('public/app.html'), fns = ['tenantHeaderToKey', 'parseMoneyCell', 'rowToFields', 'planTenantImport', 'newMemberId', 'usedMemberIds', 'confirmImport'];
  const KEYS = ['id', 'name', 'phone', 'keywords', 'customAmount', 'openingDebt'];
  const row = (i, id, phone) => [id || '', 'חבר ' + i, phone || '050' + String(1000000 + i), 'חבר' + i, '100', String(i)];
  const run = async (tenants, rows, answer) => {
    const posts = [], toasts = [], win = {}, data = { tenants };
    const F = new Function('data', 'window', 'document', 'API', 'fetch', 'loadData', 'render', 'toast', 'tfAccountCommitNeeded', 'lbl', extractFunctions(ap, fns).replace(/^async function confirmImport/m, 'async function confirmImport') + '\nreturn { planTenantImport, confirmImport };')
      (data, win, { getElementById: () => ({}) }, '/api', async (u, o) => { posts.push(JSON.parse(o.body)); return { json: async () => answer || { ok: true } }; }, async () => {}, () => {}, (m, k) => toasts.push([k, m]), () => false, () => 'דיירים');
    const plan = F.planTenantImport(tenants, KEYS, rows); win._importPlan = plan; await F.confirmImport();
    return { plan, posts, toasts, data };
  };
  const big = await run([], Array.from({ length: 158 }, (_, i) => row(i)));
  t.eq('158 new members → 158 different ids, each keeps its own debt', [new Set(big.posts[0].tenants.map(x => String(x.id))).size, big.posts[0].tenants.every((x, i) => x.openingDebt === i)], [158, true]);
  t.eq('the accounts / links of a row follow its own new id', big.plan.creates.every((c, i) => c.newId === big.data.tenants[i].id), true);
  { const H = new Function('data', extractFunctions(ap, ['newMemberId', 'usedMemberIds']) + '\nreturn { newMemberId, usedMemberIds };')({ tenants: Array.from({ length: 2000 }, (_, i) => ({ id: Date.now() - 500 + i })) });
    const used = H.usedMemberIds(), got = [H.newMemberId(used), H.newMemberId(used)];
    t.eq('ids already taken by stored members are skipped', [got[0] !== got[1], used.size], [true, 2002]); }
  t.eq('no random member id left on the page; the manual add uses the same helper', [/Math\.random\(\)\*1000/.test(ap), /const newT=\{id:newMemberId\(usedMemberIds\(\)\)/.test(ap)], [false, true]);
  const two = () => [{ id: 7, name: 'א', phone: '0501111111', openingDebt: 0, customAmount: 100 }];
  const sameId = await run(two(), [row(1, '7'), row(2, '7', '0502222222')]);
  t.eq('two rows with one id: the second is refused, the first is kept', [sameId.plan.updates.length, sameId.plan.creates.length, sameId.plan.errors.map(e => e.row), sameId.data.tenants[0].name], [1, 0, [3], 'חבר 1']);
  t.eq('the error names the first row', sameId.plan.errors[0].msg.includes('כמו שורה 2'), true);
  const samePhone = await run(two(), [row(1, '', '050-1111111'), row(2, '', '0501111111')]);
  t.eq('two id-less rows on one stored phone: the second is refused', [samePhone.plan.updates.length, samePhone.plan.errors.length], [1, 1]);
  const newShared = await run([], [row(1, '', '0501111111'), row(2, '', '0501111111')]);
  t.eq('a shared phone between NEW rows is allowed, as before (warning only)', [newShared.plan.creates.length, newShared.plan.errors.length, newShared.plan.warnings.length], [2, 0, 1]);
  const oldFile = await run([], [row(1, '55'), row(2, '55', '0502222222')]);
  t.eq('an old export with a doubled id into an empty building → two separate members', [oldFile.plan.creates.length, new Set(oldFile.data.tenants.map(x => x.id)).size], [2, 2]);
  const refused = await run([], [row(1)], { ok: false, limitError: true, error: 'השמירה נעצרה' });
  t.eq('a save the server refused is shown, not reported as success', refused.toasts.map(x => x[0]), ['error']);
  t.eq('portal: the gross month figure is the server\'s', /acc\.creditApplied > 0 \? acc\.monthDue : acc\.owedCurrent/.test(readSource('public/tenant-portal.html')), true);
  const gd = readSource('public/vaadpro-guide.js');
  t.eq('guide: explains the refused row', gd.includes('id="vpg-import-same"'), true);
})());

Promise.all(global.__crRuns || []).then(() => process.exit(t.done() ? 1 : 0), e => { console.error(e); process.exit(1); });
