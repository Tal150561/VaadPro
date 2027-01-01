// ════════════════════════════════════════════════════════════════
// test-lib.js — shared harness for VaadPro's money-math tests
// ════════════════════════════════════════════════════════════════
// WHY THIS EXISTS: server.js is a single 5k-line file that binds an Express
// app and a Baileys socket at require() time, so it cannot simply be
// require()'d from a test. Instead we EXTRACT the pure functions by name and
// evaluate them in an isolated vm context. That keeps the tests running
// against the REAL source — no copies to drift out of sync.
//
// ⚠️ If you rename a function in server.js, these tests fail loudly. That is
// intentional: a silent rename is exactly how a mirror drifts.

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

function readSource(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// Pull top-level `function name(...) { ... }` blocks out of a source string.
// Relies on the codebase convention that top-level functions start at column 0
// and close with a `}` at column 0.
function extractFunctions(src, names, { optional = [] } = {}) {
  let out = '';
  const missing = [];
  for (const name of names) {
    const re = new RegExp('^(?:async )?function ' + name + '\\s*\\([\\s\\S]*?^\\}', 'm');
    const m = src.match(re);
    if (m) out += m[0] + '\n';
    else if (!optional.includes(name)) missing.push(name);
  }
  if (missing.length) {
    throw new Error(
      'test-lib: function(s) not found in source: ' + missing.join(', ') +
      '\n  → they were renamed or deleted. Update the test or restore the function.'
    );
  }
  return out;
}

// v2.14.123 — page functions write דייר / דיירים through lbl() / orgTerms(). A test that is not
// about the terms gets the default ones (ועד בית); an extracted real function wins over these.
const ORG_DEFAULTS = {
  lbl: k => ({ person: 'דייר', persons: 'דיירים', unit: 'דירה', body: 'ועד הבית', mainAccount: 'ועד בית' })[k],
  orgTerms: s => String(s),
  feeText: s => String(s),   // v2.14.124
  esc: s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
};
function runInSandbox(code, extraGlobals = {}) {
  const ctx = Object.assign({ module: { exports: {} }, console, Date, JSON, Math, parseFloat, parseInt, isNaN, String, Object, Array }, ORG_DEFAULTS, extraGlobals);
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx.module.exports;
}

// ── Load the server's money functions ──────────────────────────────
const SERVER_FNS = [
  'ilDay', 'getEffectiveMonth', 'getMonthKey', 'calcNextDue',   // v2.14.127: ilDay
  'parseSentLogAmount', 'sentLogIsPayment', 'getExpectedAmount',
  'calcMonthBalance', 'getDerivedCredit', 'calcShortfallFromSentLog',
  'calcTotalDebt', 'getCreditBalance', 'recordPayment',
  // Column A (v2.13.16) — fixed-amount tariff history
  'monthInInterval', 'pickRateFromIntervals', 'resolveTariffRate',
  'closeAndOpenInterval', 'seedTariffsIfMissing',
  // Stage 3 (v2.13.18) — partial-payment balance reminder
  // v2.14.36 — tenantOwesActiveExtra: shared extra-account "still owes" helper
  // (autoSendShouldRemind closes over it — must be extracted alongside it).
  'buildBalanceLine', 'buildOffsetBlock', 'tenantOwesActiveExtra', 'autoSendShouldRemind',
  // v2.14.18 — {שורת_חוב_קודם} whole-line prior-debt placeholder
  'buildPriorDebtLine',
  // v2.14.54 — active-month split + reminder figures (design A)
  'splitCurrentMonthDebt', 'buildReminderFigures',
  // v2.14.19 — {שורת_זכות} whole-line credit placeholder
  'buildCreditLine', 'buildCreditLinesFig',
  // v2.13.23 — year-boundary-safe Hebrew-month → monthKey
  'hebMonthToMonthKey',
  // v2.14.125 — year of a stored key + the previous month before its close
  'sentLogMonthKey', 'sentLogStaleKeys', 'archiveOldSentLog', 'sentLogValueFor', 'mainCloseView', 'closeMonthUnpaidForBuilding', 'extraPendingClose', 'monthCloseCatchUpDue', 'closeExtraAccountsUnpaid',
  // v2.14.0 — חייבים חריגים (excessive debt)
  'getExcessDebtThreshold', 'buildDebtDetail', 'buildExcessDebtRows',
  'buildDebtDetailBlock', 'buildExcessDebtMessage', 'excessDefaultTemplate', 'feeText',
  // v2.14.60 — collection report (read-only)
  'crMonthAdd', 'crMonthsBetween', 'crTenantCreatedMonth', 'crBuildingStartMonth',
  'crCell', 'crMainMonth', 'crExtraMonth', 'crAccountKey', 'buildCollectionReport',
  // v2.14.63/64 — extra-account split / balance as of now (single source for extras)
  'extraAccountSplit', 'extraAccountBalance', 'extraMonthKeyFor',
  // v2.14.67 — collection trends (Phase 3)
  'crReportLabel', 'buildCollectionSnapshot', 'crSnapshotMeta', 'compareCollectionSnapshots', 'buildCollectionTrend',
  // v2.14.69 — suspension periods
  'monthBeforeKey', 'splitWallMonthKey', 'normalizeSuspensionPeriods', 'crSuspendedIn', 'crSuspensionUndated',
  // v2.14.70 — the charge frozen into a payment record (suspended month → 0)
  'paymentRateForMonth',
  // v2.14.74 (1א) — account definitions: templateId link, apply to all, validation
  'tplNameKey', 'accTemplateFor', 'accHasMoney', 'accLinkedToTemplate', 'accFromTemplate',
  'planApplyTemplate', 'commitApplyTemplate', 'planRemoveTemplate', 'commitRemoveTemplate',
  'planStartBilling', 'commitStartBilling', 'countLinkedToTemplate', 'stampTemplateIds',
  'applyRequiredAccounts', 'validateCollection',
  // v2.14.75 (1ב) — tenants file: extra-account columns
  'tfAccHeaders', 'tfParseAccountHeader', 'tfParseStatusCell', 'tfParseMoneyCell', 'tfParsePayerCell', 'tfPayerLabel',
  'tfSlotHeaders', 'tfSlotNorm', 'tfParseSlotHeader', 'tfRowUnit', 'tfRowRefText', 'tfSlotExportCell', 'tfSlotColumnsOn', 'tfParseSlotCell', 'tfSlotText',
  'tenantFileAccountExport', 'planTenantFileAccounts', 'commitTenantFileAccounts',
  // v2.14.76 (1ג) — dated amounts for extra accounts
  'extraIvAt', 'tplAmountForMonth', 'extraAmountForMonth', 'extraAmountSource', 'extraIntervalsFrom',
  'extraCancelFrom', 'extraPaidInMonth', 'extraValidateFromMonth', 'extraFmtMonth', 'extraSeedOwn',
  'extraAmountTimeline', 'extraCancellable', 'planTemplateTariff', 'commitTemplateTariff',
  'planMemberTariff', 'commitMemberTariff', 'amountTimelineView',
  // v2.14.80 (ה6) — billing months + bimonthly (the ONE billing predicate + 📆 by month)
  'billRotations', 'billDefaultMonths', 'billMatchRotation', 'billNormalize', 'billEntryAt', 'tplScheduleAt',
  'extraScheduleAt', 'extraBillsInMonth', 'extraNextBillingMonth', 'billMonthsLabel', 'billScheduleFrom',
  'billValidateFromMonth', 'tplScheduleTimeline', 'tplScheduleCancellable', 'planTemplateSchedule',
  'commitTemplateSchedule', 'tplScheduleView', 'tplBillingInvalid', 'tplBillingStore', 'tplBillingKeep',
  'extraBillingFieldsForSave', 'extraBillingView',
  // v2.14.81 (ט3-A) — reset only the "sent" marks of the month
  'planResetSentMarks',
  // v2.14.78 (1ה) — a bank file per extra account (the shared engine parts + the new engine)
  'bankRowFingerprint', 'bankFpPrefixes', 'bankFpAlreadySeen', 'bankRowMonthKey', 'groupMatchesByMonth',
  'prevMonthKey', 'monthsNamedInNote', 'splitOverpayAcrossMonths', 'kwMatchCount', 'scoreTenantRowMatch',
  'compareScore', 'resolveRowCandidates', 'accumulatePaidAmount', 'mergeExtraPaymentHistory',
  'phMoneyView', 'buildImportUndo', 'planImportUndo',
  'accBankParseRows', 'accBankAptNumbers', 'accBankMappingWarning', 'accFpList', 'ambiguousRowKey',
  'accPayerRoutes', 'planAccountBankImport', 'accPlanView', 'commitAccountBankImport', 'runAccountBankImport', 'accAgentReceipt', 'sanitizeBankMapping',
  // v2.14.104 — last bank file analyzed (display only)
  'bankFileStamp', 'lastBankFileView',
  // v2.14.79 (1ו) — notifications + portal: the one reminder composer, {חשבונות}, the
  // template-gap check, the per-account send selector, the portal's account cards
  'payerSlotResolve', 'payerSlotView', 'resolvePayerPhone', 'buildAccountsBlock', 'composeReminder', 'reminderAccountsGap', 'remindAccountIds', 'portalAccountsView',
  // v2.14.85 (1ו2) — a separate message per account to the payer phone (planner + sender)
  'waPhoneKey', 'accNotifySeparate', 'payerNameFor', 'memberMessageSplit', 'composePayerMessage', 'planMemberMessages',
  'markPayerSent', 'pickMemberMessages', 'sendRoutedMember', 'payerSplitView', 'accNotifyText',
  // v2.14.86 (P1) — project accounts: personal installment schedules, status, change one member
  'isProjectTpl', 'accIsProject', 'projectSanitize', 'projectSplitTotal', 'projectSegments', 'projectIntervals',
  'projectEndMonth', 'projectScheduleText', 'projectPlanText', 'projectValidate', 'projectMemberView', 'projectStatusView', 'projectHidden',
  'planProjectApply', 'commitProjectApply', 'planProjectChange', 'commitProjectChange',
  // v2.14.87 (P1ב) — opening debt → project account
  'projectMigrateUnpaidLast', 'projectMigrateSurplusNow', 'planProjectMigrate', 'commitProjectMigrate', 'planProjectMigrateUndo', 'commitProjectMigrateUndo',
  // v2.14.88 (P2) — combined transfer: ועד + project
  // v2.14.109 (E1/E2) — project ledger: budget + milestones + expenses (never read by money fns)
  'pleNum', 'pleText', 'pleDate', 'pleBankKey', 'pleId', 'pleLedgerOf', 'pleSanitizeLines', 'pleSanitizeExpense',
  'pleBankKeyOwner', 'projectLedgerView', 'applyProjectLedgerOp',
  // v2.14.111 — 📅 תזרים + 🏁 close
  'projectPlanMonths', 'projectPaidMonths', 'projectCashflowView', 'planProjectClose',
  'projectKeywordList', 'noteHasProjectWord', 'noteMentionsVaad', 'projectAllocAccount', 'planProjectAllocation',
  'validateProjectAllocations', 'writeProjectAllocations', 'payerUnitText', 'payerProgressText', 'getLabels'
];

// v2.14.76 (1ג) — every money path of an extra account resolves its amount through
// extraAmountForMonth. Loaders that extract a single money function pull these in too.
// v2.14.77 (1ד) — + crSuspendedIn: the close and the payment-freeze sites test suspension BY PERIOD.
// v2.14.80 (ה6) — + the billing-months resolver: the split, the report and the PROTECTED close
// decide "is this a billing month" through extraBillsInMonth.
const EXTRA_AMOUNT_FNS = ['monthInInterval', 'extraIvAt', 'tplAmountForMonth', 'extraAmountForMonth', 'accTemplateFor', 'tplNameKey', 'crAccountKey', 'crSuspendedIn',
  'billRotations', 'billDefaultMonths', 'billMatchRotation', 'billNormalize', 'billEntryAt', 'extraScheduleAt', 'extraBillsInMonth',
  'extraPendingClose', 'monthBeforeKey', 'monthCloseCatchUpDue', 'closeExtraAccountsUnpaid'];   // v2.14.125

// nowIso (v2.14.125) — freeze today inside the server functions (New Year, the 1st of a month).
function loadServer(nowIso) {
  const src = readSource('server.js');
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/);
  if (!months) throw new Error('test-lib: HEBREW_MONTHS not found in server.js');
  // v2.14.0 — module-level constants the excessive-debt helpers close over.
  const exDefault = src.match(/const EXCESS_DEBT_DEFAULT = \d+;/);
  const exTpl = src.match(/const EXCESS_DEBT_DEFAULT_TEMPLATE =[\s\S]*?';\n/);
  if (!exDefault) throw new Error('test-lib: EXCESS_DEBT_DEFAULT not found in server.js');
  if (!exTpl) throw new Error('test-lib: EXCESS_DEBT_DEFAULT_TEMPLATE not found in server.js');
  const splitHe = src.match(/const SPLIT_MONTHS_HE = \[[^\]]*\];/);   // v2.14.78 — monthsNamedInNote
  const remTpl = src.match(/const REMINDER_DEFAULT_TEMPLATE = .*;\n/);   // v2.14.79 — reminderAccountsGap
  const billFreqs = src.match(/const BILL_FREQS = \[[^\]]*\];/);   // v2.14.80 (ה6)
  if (!billFreqs) throw new Error('test-lib: BILL_FREQS not found in server.js');
  if (!remTpl) throw new Error('test-lib: REMINDER_DEFAULT_TEMPLATE not found in server.js');
  const payTpl = src.match(/const PAYER_DEFAULT_TEMPLATE = .*;\n/);   // v2.14.85 (1ו2)
  if (!payTpl) throw new Error('test-lib: PAYER_DEFAULT_TEMPLATE not found in server.js');
  const projMax = src.match(/const PROJECT_MAX_INSTALLMENTS = \d+;/);   // v2.14.86 (P1)
  if (!projMax) throw new Error('test-lib: PROJECT_MAX_INSTALLMENTS not found in server.js');
  const pleMax = src.match(/const PLE_MAX = \{[^}]*\};\nconst PLE_METHODS = \[[^\]]*\];/);   // v2.14.109
  const pleClose = src.match(/const PLE_CLOSE = \{[\s\S]*?\n\};/);   // v2.14.111
  if (!pleClose) throw new Error('test-lib: PLE_CLOSE not found in server.js');
  if (!pleMax) throw new Error('test-lib: PLE_MAX / PLE_METHODS not found in server.js');
  // v2.14.90 — payerUnitText reads getLabels (LABELS + LABEL_LANG)
  const labelsSrc = src.match(/const LABELS = \{[\s\S]*?\n\};\n/);
  const labelLang = src.match(/const LABEL_LANG = [^;]*;/);
  if (!labelsSrc || !labelLang) throw new Error('test-lib: LABELS / LABEL_LANG not found in server.js');
  const code = labelLang[0] + '\n' + labelsSrc[0] + months[0] + '\n' + projMax[0] + '\n' + pleMax[0] + '\n' + pleClose[0] + '\n' + billFreqs[0] + '\n' + (splitHe ? splitHe[0] + '\n' : '') + exDefault[0] + '\n' + exTpl[0] + '\n' + remTpl[0] + payTpl[0]
    + 'function getOrCreatePortalUrl(){ return "https://portal.test/x"; }\n'
    + extractFunctions(src, SERVER_FNS)
    + 'module.exports={' + SERVER_FNS.join(',') + ',HEBREW_MONTHS,PAYER_DEFAULT_TEMPLATE};';
  return runInSandbox(code, nowIso ? { Date: class extends Date { constructor(...a) { super(...(a.length ? a : [nowIso])); } static now() { return +new Date(nowIso); } } } : {});
}

// ── Load the Agent bank-import analyzer (Fix #0 / v2.13.15) ────────
// analyzeBankRowsServer is the server-side (Agent) port of the manual
// analyzeBankRows. Fix #0 removed its openingDebt netting so accrual lives
// ONLY in closeMonthUnpaid. Extracted here so the test runs against the REAL
// source: re-introducing applyPaymentToDebt(tenant, ...) inside it must fail.
function loadBankAnalyzer() {
  const src = readSource('server.js');
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/);
  const splitMonths = src.match(/const SPLIT_MONTHS_HE = \[[^\]]*\];/);
  const code = (months ? months[0] + '\n' : '')
    + (splitMonths ? splitMonths[0] + '\n' : '')
    + extractFunctions(src, ['ilDay', 'getEffectiveMonth', 'getMonthKey', 'monthBeforeKey', 'splitWallMonthKey', 'applyPaymentToDebt', 'bankRowFingerprint', 'bankFpPrefixes', 'bankFpAlreadySeen', 'bankRowMonthKey', 'groupMatchesByMonth', 'prevMonthKey', 'monthsNamedInNote', 'splitOverpayAcrossMonths', 'monthInInterval', 'pickRateFromIntervals', 'resolveTariffRate', 'kwMatchCount', 'scoreTenantRowMatch', 'compareScore', 'resolveRowCandidates', 'parseSentLogAmount', 'accumulatePaidAmount', 'mergeExtraPaymentHistory', 'analyzeBankRowsServer', 'extraIvAt', 'tplAmountForMonth', 'extraAmountForMonth', 'accTemplateFor', 'tplNameKey', 'crAccountKey', 'crSuspendedIn'])
    + 'module.exports={getMonthKey,splitWallMonthKey,applyPaymentToDebt,bankRowFingerprint,bankRowMonthKey,groupMatchesByMonth,splitOverpayAcrossMonths,resolveTariffRate,parseSentLogAmount,accumulatePaidAmount,mergeExtraPaymentHistory,analyzeBankRowsServer};';
  return runInSandbox(code);
}

// ── Load the REAL closeMonthUnpaid (Stage 4 / v2.13.21) ───────────
// closeMonthUnpaid is the ONLY function that accrues debt to disk. Stage 4 added
// the `overpay < 0` partial-payment shortfall branch. We extract it and inject
// stubs for its only external deps (loadUsers / loadTenantData / saveTenantData)
// so the test runs the ACTUAL accrual logic, not a copy. saveTenantData captures
// the written patch so the test can assert openingDebt + shortfallBanked.
// It also needs the money helpers in scope (none, actually — it is self-contained
// on HEBREW_MONTHS + the injected I/O), so we extract just the function.
// v2.14.31 — extract the REAL closeExtraAccountsUnpaid for suspension tests.
function loadCloseExtra() {
  const src = readSource('server.js');
  const code = extractFunctions(src, ['closeExtraAccountsUnpaid'].concat(EXTRA_AMOUNT_FNS))
    + 'module.exports={closeExtraAccountsUnpaid};';
  const mod = runInSandbox(code, {});
  return mod.closeExtraAccountsUnpaid;
}

// ── v2.14.100 — month-close LOG + payments-tab view (REAL source) ──────────
// monthCloseLogSrc(src) = the consts + every helper the 3 close paths and GET /api/data
// use for the log, ready to prepend in a sandbox. loadMonthCloseLog() exposes them.
const MONTH_CLOSE_FNS = ['noteMonthClose', 'mcIlParts', 'mcMonthLabel', 'mcSourceLabel', 'mcPartText', 'buildMonthCloseView', 'monthBeforeKey', 'getLabels', 't'];
function monthCloseLogSrc(src) {
  const srcs = MONTH_CLOSE_SRC_CONSTS.map(re => {
    const m = src.match(re);
    if (!m) throw new Error('test-lib: month-close const not found: ' + re);
    return m[0];
  });
  return srcs.join('\n') + '\n' + extractFunctions(src, MONTH_CLOSE_FNS);
}
const MONTH_CLOSE_SRC_CONSTS = [/const LABEL_LANG = [^;]*;/, /const LABELS = \{[\s\S]*?\n\};\n/,
  /const MONTH_CLOSE_SOURCES = \[[^\]]*\];/, /const MONTH_CLOSE_LOG_MAX = \d+;/];
function loadMonthCloseLog() {
  const src = readSource('server.js');
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  const code = months + '\n' + monthCloseLogSrc(src)
    + 'module.exports={' + MONTH_CLOSE_FNS.join(',') + '};';
  return runInSandbox(code);
}
// Runs the REAL POST /api/close-previous-month body (frozen now) against one building.
function loadCloseRoute(building, nowDate) {
  const src = readSource('server.js');
  const start = src.indexOf("app.post('/api/close-previous-month'");
  if (start < 0) throw new Error('test-lib: /api/close-previous-month route not found');
  const bodyStart = src.indexOf('=> {', start) + 4;
  let depth = 1, i = bodyStart;
  while (i < src.length && depth > 0) { const ch = src[i]; if (ch === '{') depth++; else if (ch === '}') depth--; i++; }
  const handlerBody = src.slice(bodyStart, i - 1);
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  const saved = [], captured = {};
  const code = months + '\n' + monthCloseLogSrc(src)
    + extractFunctions(src, ['closeMonthUnpaidForBuilding', 'closeExtraAccountsForBuilding', 'closeExtraAccountsUnpaid', 'pickRateFromIntervals', 'resolveTariffRate', 'ilDay', 'getMonthKey'].concat(EXTRA_AMOUNT_FNS))
    + 'function handler(req, res) {' + handlerBody + '}\nmodule.exports = { handler };';
  const stubs = {
    loadTenantData: () => building,
    saveTenantData: (id, patch) => { saved.push({ id, patch: JSON.parse(JSON.stringify(patch)) }); },
    console: { log() {}, error() {}, warn() {} },
    Date: nowDate ? class extends Date { constructor(...a){ super(...(a.length?a:[nowDate])); } } : Date
  };
  const mod = runInSandbox(code, stubs);
  const res = { status() { return res; }, json: (o) => { captured.result = o; } };
  mod.handler({ user: { tenantId: 'T1' }, body: {} }, res);
  return { result: captured.result, saved, building };
}

function loadCloseMonth(building, nowDate) {
  const src = readSource('server.js');
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/);
  if (!months) throw new Error('test-lib: HEBREW_MONTHS not found');
  const code = months[0] + '\n' + monthCloseLogSrc(src)   // v2.14.100 — the day-1 cron stamps the log
    + extractFunctions(src, ['closeMonthUnpaidForBuilding', 'closeMonthUnpaid'])
    + 'module.exports={closeMonthUnpaid, closeMonthUnpaidForBuilding};';
  // building is mutated in place by closeMonthUnpaid via the loadTenantData ref.
  const saved = [];
  const stubs = {
    loadUsers: () => [{ tenantId: 'T1' }],
    loadTenantData: () => building,
    saveTenantData: (id, patch) => { saved.push({ id, patch }); },
    // Freeze "now" so prevKey/prevHebMonth are deterministic.
    Date: nowDate ? class extends Date { constructor(...a){ super(...(a.length?a:[nowDate])); } } : Date
  };
  const mod = runInSandbox(code, stubs);
  return { run: mod.closeMonthUnpaid, runForBuilding: mod.closeMonthUnpaidForBuilding, saved, building };
}

// ── Load the /api/sentlog-key DELETE-branch cleanup (v2.13.14) ─────
// The "unmark paid" path (markUnpaid / resetSent / delete-tenant) posts value:null
// to /api/sentlog-key. v2.13.14 made that branch ALSO strip the matching
// manual/bank paymentHistory record, so closeMonthUnpaid can't resurrect a
// cancelled payment (the "orphan record" bug). That logic lives INLINE in the
// route handler, not in a named function, so we cannot extractFunctions() it.
// Instead we lift the exact filter predicate out of the route source by a stable
// anchor and expose it as a testable function. If the cleanup is ever removed,
// the anchor vanishes and this throws — a loud regression signal.
function loadSentlogKeyDelete() {
  const src = readSource('server.js');
  // Anchor on the route so we only match the real handler, then find the
  // paymentHistory-cleanup filter inside its delete branch.
  const routeIdx = src.indexOf("app.post('/api/sentlog-key'");
  if (routeIdx < 0) throw new Error('test-lib: /api/sentlog-key route not found');
  const region = src.slice(routeIdx, routeIdx + 3000);
  // The delete branch filters out paid records of type manual|bank for the month.
  const m = region.match(/d\.paymentHistory\[tenantId\]\s*=\s*d\.paymentHistory\[tenantId\]\.filter\(\s*([\s\S]*?)\);/);
  if (!m) {
    throw new Error(
      'test-lib: unmark-cleanup filter NOT FOUND in /api/sentlog-key delete branch.\n' +
      '  → the paymentHistory cleanup (v2.13.14) was removed. The "orphan record"\n' +
      '    bug is back: closeMonthUnpaid will resurrect a cancelled payment.'
    );
  }
  // The extracted arrow is `r => <expr>` where <expr> closes over `monthKey`.
  // Re-bind both as explicit params so the REAL predicate body drives the test.
  const body = m[1].trim().replace(/^r\s*=>\s*/, '');
  const predicate = new Function('r', 'monthKey', 'return (' + body + ');');
  // Apply the REAL filter for a given tenant's records + resolved monthKey.
  return function cleanupOnUnmark(records, monthKey) {
    return records.filter(r => predicate(r, monthKey));
  };
}

// ── Load the /api/reset-building-payments handler (v2.14.3) ───────
// Clean-slate wipe of bank-import payment data. Extracts the REAL route body and
// runs it against stubbed loadTenantData/saveTenantData/createBackup so the test
// drives the actual delete/preserve logic, not a copy. saveTenantData captures
// the patch so the test can assert exactly what was written. dryRun path is also
// exercised (it returns before any write).
function loadResetPayments(building, reqBody) {
  const src = readSource('server.js');
  const start = src.indexOf("app.post('/api/reset-building-payments'");
  if (start < 0) throw new Error('test-lib: /api/reset-building-payments route not found');
  // Grab from the handler's opening `(req, res) => {` to its matching close.
  const bodyStart = src.indexOf('=> {', start) + 4;
  // Walk braces to find the end of the arrow body.
  let depth = 1, i = bodyStart;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  const handlerBody = src.slice(bodyStart, i - 1);
  const saved = [];
  let backupCalled = 0;
  const captured = {};
  const stubs = {
    loadTenantData: () => building,
    saveTenantData: (id, patch) => { saved.push({ id, patch }); Object.assign(building, patch); },
    createBackup: () => { backupCalled++; return '/x/backup-pre-restore-test.zip'; },
    backupDenied: () => false,   // v2.14.121 — the per-building limit is tested in test-security
    path: { basename: (p) => String(p).split('/').pop() },
    console,
    req: { user: { tenantId: 'T1' }, body: reqBody || {} },
    res: { json: (o) => { captured.result = o; } }
  };
  const code = 'function handler(req, res) {' + handlerBody + '}\nmodule.exports = { handler };';
  const mod = runInSandbox(code, stubs);
  mod.handler(stubs.req, stubs.res);
  return { result: captured.result, saved, backupCalled, building };
}


// ── Load the /api/admin/reset-building-full handler (v2.14.51) ──────────────
// ADMIN-only FULL wipe of ONE building (replaces v2.14.43's openingDebt-only
// reset). Extracts the REAL route body and runs it against stubbed loadUsers /
// loadTenantData / saveTenantData / createBackup. The REAL seedTariffsIfMissing +
// pickRateFromIntervals are extracted from server.js and prepended, so the
// personalTariffs re-seed is exercised against production code, not a copy.
function loadResetBuildingFull(building, reqBody, users) {
  const src = readSource('server.js');
  const start = src.indexOf("app.post('/api/admin/reset-building-full'");
  if (start < 0) throw new Error('test-lib: /api/admin/reset-building-full route not found');
  const bodyStart = src.indexOf('=> {', start) + 4;
  let depth = 1, i = bodyStart;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  const handlerBody = src.slice(bodyStart, i - 1);
  const saved = [];
  let backupCalled = 0;
  const captured = {};
  const userList = users || [{ tenantId: 'T1', buildingName: 'בניין בדיקה' }];
  const stubs = {
    loadUsers: () => userList,
    loadTenantData: () => building,
    saveTenantData: (id, patch) => { saved.push({ id, patch }); Object.assign(building, patch); },
    createBackup: () => { backupCalled++; return '/x/backup-pre-restore-test.zip'; },
    backupDenied: () => false,   // v2.14.121 — the per-building limit is tested in test-security
    path: { basename: (p) => String(p).split('/').pop() },
    Set,
    console,
    req: { body: reqBody || {} },
    res: { json: (o) => { captured.result = o; } }
  };
  const code = extractFunctions(src, ['pickRateFromIntervals', 'monthInInterval', 'seedTariffsIfMissing'])
    + 'function handler(req, res) {' + handlerBody + '}\nmodule.exports = { handler };';
  const mod = runInSandbox(code, stubs);
  mod.handler(stubs.req, stubs.res);
  return { result: captured.result, saved, backupCalled, building };
}


// ── v2.14.53 — undo-last-import pure helpers ─────────────────────────────
// Extracts the REAL buildImportUndo / planImportUndo / phMoneyView from server.js.
function loadImportUndo() {
  const src = readSource('server.js');
  const code = extractFunctions(src, ['phMoneyView', 'buildImportUndo', 'planImportUndo', 'bankFileStamp', 'lastBankFileView'])
    + 'module.exports = { phMoneyView, buildImportUndo, planImportUndo, bankFileStamp, lastBankFileView };';
  return runInSandbox(code, { Set });
}

// Runs the REAL /api/undo-last-import route body against stubs (like the reset loaders).
function loadUndoRoute(building, reqBody) {
  const src = readSource('server.js');
  const start = src.indexOf("app.post('/api/undo-last-import'");
  if (start < 0) throw new Error('test-lib: /api/undo-last-import route not found');
  const bodyStart = src.indexOf('=> {', start) + 4;
  let depth = 1, i = bodyStart;
  while (i < src.length && depth > 0) { const ch = src[i]; if (ch === '{') depth++; else if (ch === '}') depth--; i++; }
  const handlerBody = src.slice(bodyStart, i - 1);
  const saved = []; let backupCalled = 0; const captured = {};
  const stubs = {
    loadTenantData: () => building,
    saveTenantData: (id, patch) => { saved.push({ id, patch }); Object.assign(building, patch); },
    createBackup: () => { backupCalled++; return '/x/backup-pre-restore-test.zip'; },
    backupDenied: () => false,   // v2.14.121 — the per-building limit is tested in test-security
    path: { basename: (p) => String(p).split('/').pop() },
    Set, console,
    req: { user: { tenantId: 'T1' }, body: reqBody || {} },
    res: { json: (o) => { captured.result = o; } }
  };
  const code = extractFunctions(src, ['phMoneyView', 'planImportUndo'])
    + 'function handler(req, res) {' + handlerBody + '}\nmodule.exports = { handler };';
  runInSandbox(code, stubs).handler(stubs.req, stubs.res);
  return { result: captured.result, saved, backupCalled, building };
}


// ── Load the /api/apply-closed-month-payment handler (v2.14.39) ──────
// FIX 2: the sanctioned reverse-accrual for a late payment to an ALREADY-CLOSED
// month. Lifts the REAL route body and runs it against stubbed load/save so the
// test drives the actual shipped logic (receipt guard, openingDebt subtraction,
// sentLog write). The handler closes over resolveTariffRate + HEBREW_MONTHS, so
// we inject those (extracted verbatim from server.js) into the sandbox.
function loadApplyClosedMonth(building, reqBody, nowIso) {
  const src = readSource('server.js');
  const start = src.indexOf("app.post('/api/apply-closed-month-payment'");
  if (start < 0) throw new Error('test-lib: /api/apply-closed-month-payment route not found');
  const bodyStart = src.indexOf('=> {', start) + 4;
  let depth = 1, i = bodyStart;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  const handlerBody = src.slice(bodyStart, i - 1);
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  const saved = [];
  const captured = {};
  const stubs = {
    loadTenantData: () => building,
    saveTenantData: (id, patch) => { saved.push({ id, patch }); Object.assign(building, patch); },
    console,
    req: { user: { tenantId: 'T1' }, body: reqBody || {} },
    res: {
      _status: 200,
      status(c){ this._status = c; return this; },
      json(o){ captured.result = o; captured.status = this._status; }
    }
  };
  const code = months + '\n'
    + extractFunctions(src, ['pickRateFromIntervals', 'resolveTariffRate', 'ilDay', 'getMonthKey', 'crMonthAdd'].concat(EXTRA_AMOUNT_FNS))   // v2.14.76 (1ג)
    + 'function handler(req, res) {' + handlerBody + '}\nmodule.exports = { handler };';
  if (nowIso) stubs.Date = class extends Date { constructor(...a) { super(...(a.length ? a : [nowIso])); } };   // v2.14.127
  const mod = runInSandbox(code, stubs);
  mod.handler(stubs.req, stubs.res);
  return { result: captured.result, status: captured.status, saved, building };
}


// ── Load the /api/apply-ambiguous-match handler (v2.14.42) ──────────
// Resolves ONE agent-queued ambiguous row: records the payment to the chosen
// tenant (accumulating onto any existing amount), fingerprints it, and drops it
// from d.pendingAmbiguousMatches. The overlap guard no-ops a row already written
// by a manual import (fingerprint present). Lifts the REAL route body.
function loadApplyAmbiguous(building, reqBody) {
  const src = readSource('server.js');
  const start = src.indexOf("app.post('/api/apply-ambiguous-match'");
  if (start < 0) throw new Error('test-lib: /api/apply-ambiguous-match route not found');
  const bodyStart = src.indexOf('=> {', start) + 4;
  let depth = 1, i = bodyStart;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    i++;
  }
  const handlerBody = src.slice(bodyStart, i - 1);
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  const saved = [];
  const captured = {};
  const stubs = {
    loadTenantData: () => building,
    saveTenantData: (id, patch) => { saved.push({ id, patch }); Object.assign(building, patch); },
    console,
    req: { user: { tenantId: 'T1' }, body: reqBody || {} },
    res: {
      _status: 200,
      status(c){ this._status = c; return this; },
      json(o){ captured.result = o; captured.status = this._status; }
    }
  };
  const code = months + '\n'
    + extractFunctions(src, ['ilDay', 'getMonthKey', 'bankRowFingerprint', 'bankFpPrefixes', 'bankFpAlreadySeen', 'bankRowMonthKey', 'monthInInterval', 'pickRateFromIntervals', 'resolveTariffRate', 'crSuspendedIn', 'paymentRateForMonth', 'applyPaymentToDebt', 'recordPayment', 'parseSentLogAmount', 'accumulatePaidAmount',
         // v2.14.78 (1ה) — the extra-account branch + the shared row key
         'ambiguousRowKey', 'accFpList', 'accLinkedToTemplate', 'mergeExtraPaymentHistory', 'extraIvAt', 'tplAmountForMonth', 'extraAmountForMonth', 'accTemplateFor', 'tplNameKey', 'crAccountKey', 'getLabels'])
    + src.match(/const LABELS = \{[\s\S]*?\n\};\n/)[0] + src.match(/const LABEL_LANG = [^;]*;/)[0]
    + 'function handler(req, res) {' + handlerBody + '}\nmodule.exports = { handler };';
  const mod = runInSandbox(code, stubs);
  mod.handler(stubs.req, stubs.res);
  return { result: captured.result, status: captured.status, saved, building };
}


// lives inline in a route handler. If you change the route, change this too —
// the E2E test asserts the shape the frontend depends on.
function enrichTenants(S, d) {
  const mkNow = S.getMonthKey(d.config || {});
  const emNow = S.getEffectiveMonth(d.config || {});
  return (d.tenants || []).map(t => {
    const tid = String(t.id);
    const hist = (d.paymentHistory || {})[tid] || [];
    const live = t.customAmount || (d.config && d.config.amount) || 300;
    const monthBalances = {};
    Object.keys(d.sentLog || {}).forEach(key => {
      if (key.includes('__acc__')) return;
      const sep = key.lastIndexOf('_');
      if (sep < 0 || String(key.slice(0, sep)) !== tid) return;
      const heb = key.slice(sep + 1);
      const idx = S.HEBREW_MONTHS.indexOf(heb);
      if (idx < 0) return;
      const mKey = String(mkNow).split('-')[0] + '-' + String(idx + 1).padStart(2, '0');
      monthBalances[heb] = S.calcMonthBalance(d.sentLog[key], S.getExpectedAmount(hist, mKey, live));
    });
    const emBal = monthBalances[emNow] || S.calcMonthBalance(null, S.getExpectedAmount(hist, mkNow, live));
    return Object.assign({}, t, {
      creditBalance: S.getCreditBalance(d, tid),
      totalDebt: S.calcTotalDebt(d, tid, mkNow),
      effectiveAmount: live,
      monthBalances,
      currentBalance: emBal
    });
  });
}

// ── Run the REAL GET /api/portal/:token handler (v2.14.56) ─────────
// Replaces the old `portalCurrent` COPY of the amountDue block (a copy cannot
// catch a regression in the route). The handler body is extracted verbatim from
// server.js and run against the real server functions; only I/O is stubbed.
// Returns the JSON payload the portal page receives.
function loadPortalRoute(d, tenantId) {
  const src = readSource('server.js');
  const head = "app.get('/api/portal/:token', (req, res) => {";
  const st = src.indexOf(head);
  if (st < 0) throw new Error('test-lib: portal route not found in server.js');
  const en = src.indexOf('\n});\n', st);
  const body = src.slice(st + head.length, en);
  const S = loadServer();
  const g = Object.assign({}, S, {
    loadPortalTokens: () => ({ tk: { tenantId: String(tenantId), tenantDataId: 'B', expires: Date.now() + 1e9 } }),
    savePortalTokens() {}, renewPortalEntry: () => false, loadTenantData: () => d, loadUsers: () => [],
    getLabels: () => ({}), t: () => 'x'
  });
  const names = Object.keys(g);
  const fn = new Function(...names, 'req', 'res', body);
  let out;
  fn(...names.map(n => g[n]), { params: { token: 'tk' } },
     { json: o => { out = o; }, status() { return this; } });
  return out;
}

// ── Run the REAL POST /api/send/:id handler (v2.14.57) ─────────────
// Returns the WhatsApp text that would be sent (sendWaMsg captured; save/
// recordPayment stubbed). End-to-end guard for the reminder placeholders.
async function loadSendOneRoute(d, tenantId) {
  const src = readSource('server.js');
  const head = "app.post('/api/send/:id', authMiddleware, async (req, res) => {";
  const st = src.indexOf(head);
  if (st < 0) throw new Error('test-lib: send-one route not found in server.js');
  const body = src.slice(st + head.length, src.indexOf('\n});\n', st));
  const S = loadServer();
  const months60 = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  const X = runInSandbox(months60 + '\n' + extractFunctions(src, ['payerSlotResolve', 'resolvePayerPhone', 'buildAccountsBlock', 'extraAccountSplit', 'extraMonthKeyFor',
      'ilDay', 'getMonthKey', 'hebMonthToMonthKey', 'sentLogIsPayment', 'parseSentLogAmount'].concat(EXTRA_AMOUNT_FNS))
    + 'module.exports={resolvePayerPhone,buildAccountsBlock};');
  let msg = null;
  const g = Object.assign({}, S, X, {
    loadTenantData: () => d, sendWaMsg: async (a, b, m) => { msg = m; },
    saveTenantData() {}, recordPayment() {}, getOrCreatePortalUrl: () => 'URL'
  });
  // v2.14.79 — the route delegates to composeReminder; rebuild it over THIS scope so it
  // sees the route's stubs (getOrCreatePortalUrl → 'URL'), not loadServer's sandbox stub.
  { const n0 = Object.keys(g);
    g.composeReminder = new Function(...n0, extractFunctions(src, ['composeReminder']) + '\n; return composeReminder;')(...n0.map(n => g[n])); }
  const names = Object.keys(g);
  const AF = Object.getPrototypeOf(async function () {}).constructor;
  const fn = new AF(...names, 'req', 'res', body);
  await fn(...names.map(n => g[n]), { params: { id: String(tenantId) }, user: { tenantId: 'B' } }, { json() {} });
  return msg;
}

// Back-compat wrapper for the contract tests: the portal's `current` block, now
// produced by the REAL route (amount/monthKey/sentKey args are derived by the
// route itself and ignored here).
function portalCurrent(S, d, tid) {
  return loadPortalRoute(d, tid).current;
}

// ── Extract a JS region from an HTML page and make it runnable ─────
function extractHtmlRegion(rel, startMarker, endMarker) {
  const src = readSource(rel);
  const i = src.indexOf(startMarker);
  if (i < 0) throw new Error('test-lib: start marker not found in ' + rel + ': ' + startMarker.slice(0, 40));
  const j = src.indexOf(endMarker, i);
  if (j < 0) throw new Error('test-lib: end marker not found in ' + rel + ': ' + endMarker.slice(0, 40));
  return src.slice(i, j);
}

// ── Tiny assertion helpers ─────────────────────────────────────────
function makeRunner(title) {
  let pass = 0, fail = 0;
  const failures = [];
  return {
    section(name) { console.log('\n  ── ' + name + ' ──'); },
    eq(name, actual, expected) {
      const a = JSON.stringify(actual), e = JSON.stringify(expected);
      if (a === e) { pass++; console.log('    ✓ ' + name); }
      else {
        fail++; failures.push(name);
        console.log('    ✗ ' + name + '\n        got:      ' + a + '\n        expected: ' + e);
      }
    },
    noThrow(name, fn) {
      try { fn(); pass++; console.log('    ✓ ' + name); }
      catch (e) {
        fail++; failures.push(name);
        console.log('    ✗ ' + name + ' → THREW: ' + e.message);
      }
    },
    done() {
      console.log('\n  ' + (fail === 0 ? '✅ ' + title + ': ' + pass + ' passed'
                                       : '❌ ' + title + ': ' + fail + ' FAILED (' + failures.join(', ') + ')'));
      return fail;
    }
  };
}

// ── Load the WA delivery-suspect pure function (v2.14.47) ──────────
// evaluateDeliverySuspect is a PURE decision fn (no I/O, no module constants),
// so it extracts cleanly and is tested in isolation from the live socket glue.
function loadDeliverySuspect() {
  const src = readSource('server.js');
  const code = extractFunctions(src, ['evaluateDeliverySuspect'])
    + 'module.exports={evaluateDeliverySuspect};';
  return runInSandbox(code);
}

// ── v2.14.72 — the MANUAL import, executed end to end (REAL app.html code) ──────
// Runs the live analyzeBankRows (detect + preview) and commitBankImport (the
// confirm + sentLog write + the POST payload) with a stub DOM. Lesson of 2.14.70/71:
// a "replay" that INJECTS the payment never exercises the analyzer — the lump split
// that lost אופיר's 200 lived exactly there. This runs the analyzer for real.
// Top-level helpers are pulled on demand from the LIVE source (ReferenceError →
// extract that function), extended to the first end that PARSES, because
// analyzeBankRows holds column-0 nested copies of shared helpers (extractFunctions
// would stop at the first column-0 '}').
function extractFunctionParsed(src, name) {
  const i = src.search(new RegExp('\\n(?:async )?function ' + name + '\\s*\\(')) + 1;
  if (i <= 0) throw new Error('test-lib: function not found in source: ' + name);
  let j = i;
  for (;;) {
    j = src.indexOf('\n}', j + 1);
    if (j < 0) throw new Error('test-lib: function does not parse: ' + name);
    const cand = src.slice(i, j + 2);
    try { new Function(cand); return cand; } catch (e) { /* not the end yet */ }
  }
}
function runManualImport(opts) {
  const app = opts.appSrc || readSource('public/app.html');
  const data = opts.data;                       // what GET /api/data shipped (mutated)
  const ids = Object.assign({ bankAmount: '', bankTolerance: '5' }, opts.ids || {});
  const els = {};
  const el = id => els[id] || (els[id] = { id, value: ids[id] !== undefined ? String(ids[id]) : '', style: {}, innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    setAttribute() {}, addEventListener() {}, scrollIntoView() {} });
  const confirms = [];
  const env = {
    document: { getElementById: el, querySelector: () => null, querySelectorAll: () => [], createElement: () => el('_n' + Math.random()), body: { appendChild() {} } },
    window: {}, data, API: '', toast: () => {}, render: () => {}, resetDropZone: () => {}, renderClosedMonthApprovals: a => { env._approvals = a; },
    loadData: () => Promise.resolve(), localStorage: { getItem: () => null, setItem() {} }, sessionStorage: { getItem: () => null, setItem() {} },
    console: { log() {}, warn() {}, error() {} }, alert: () => {}, setTimeout: () => 0,
    confirm: q => { confirms.push(q); return typeof opts.confirm === 'function' ? opts.confirm(q) : !!opts.confirm; },
    fetch: (u, o) => { env._posted = o && o.body ? JSON.parse(o.body) : null; return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: true }) }); },
    lbl: ORG_DEFAULTS.lbl, feeText: ORG_DEFAULTS.feeText,   // v2.14.123
    accountTemplates: []   // v2.14.88 (P2) — page global read by the preview's split step
  };
  Object.assign(env, opts.env || {});
  const names = new Set(['analyzeBankRows', 'commitBankImport', 'showBankResult', 'parseDate',
    'p2HasProjectDef', 'tplIsProject']);   // v2.14.88 — read inside the ASYNC split step (a rejection there is not caught by the retry loop)
  const snap = JSON.stringify({ sentLog: data.sentLog || {}, fp: data.importedBankFingerprints || [] });
  for (let guard = 0; guard < 200; guard++) {
    const s0 = JSON.parse(snap); data.sentLog = s0.sentLog; data.importedBankFingerprints = s0.fp;
    confirms.length = 0; env._posted = null; env._approvals = null; env.window._pendingBankImport = null;
    let src = ''; names.forEach(n => { src += extractFunctionParsed(app, n) + '\n'; });
    const keys = Object.keys(env);
    try {
      const fn = new Function(...keys, src + '\n;return {analyzeBankRows,commitBankImport};')(...keys.map(k => env[k]));
      fn.analyzeBankRows(opts.rows, opts.fileName || 'bank.xls');
      const P = env.window._pendingBankImport;
      const preview = el('bankResult').innerHTML;
      if (opts.decide) opts.decide(P);
      if (opts.commit !== false) fn.commitBankImport();
      return { P, preview, confirms: confirms.slice(), posted: env._posted, approvals: env._approvals, data };
    } catch (e) {
      const m = /^(\w+) is not defined/.exec(e.message);
      if (!m || !new RegExp('\\n(?:async )?function ' + m[1] + '\\(').test(app)) throw e;
      names.add(m[1]);
    }
  }
  throw new Error('test-lib: runManualImport could not resolve dependencies');
}
// The REAL POST /api/data sentLog-sync block (same slice as the v2.14.70 chain test).
function runDataSync(S, disk, posted) {
  const src = readSource('server.js');
  const pd = src.slice(src.indexOf("app.post('/api/data', authMiddleware, (req, res) => {"));
  const blk = pd.slice(pd.indexOf('  if (req.body.sentLog) {'), pd.indexOf('  if (_undoPrev) {'));
  const body = { sentLog: posted.sentLog, bankMonthOverride: posted.bankMonthOverride };
  new Function('req', 'loadTenantData', 'seedTariffsIfMissing', 'getMonthKey', 'hebMonthToMonthKey', 'sentLogMonthKey', 'sentLogStaleKeys', 'crMonthAdd', 'paymentRateForMonth', 'recordPayment', 'console', blk)
    ({ body, user: { tenantId: 'B' } }, () => disk, S.seedTariffsIfMissing, S.getMonthKey, S.hebMonthToMonthKey, S.sentLogMonthKey, S.sentLogStaleKeys, S.crMonthAdd, S.paymentRateForMonth, S.recordPayment, { error() {}, log() {} });
  disk.sentLog = body.sentLog; disk.paymentHistory = body.paymentHistory;
  if (body.tenants) disk.tenants = body.tenants; if (body.defaultTariffs) disk.defaultTariffs = body.defaultTariffs;
  if (posted.importedBankFingerprints) disk.importedBankFingerprints = posted.importedBankFingerprints;
  return disk;
}

module.exports = {
  EXTRA_AMOUNT_FNS,
  readSource, extractFunctions, runInSandbox, extractFunctionParsed, runManualImport, runDataSync,
  loadServer, loadBankAnalyzer, loadCloseMonth, loadMonthCloseLog, loadCloseRoute, monthCloseLogSrc, MONTH_CLOSE_FNS, loadCloseExtra, loadSentlogKeyDelete, loadResetPayments, loadResetBuildingFull, loadImportUndo, loadUndoRoute, loadApplyClosedMonth, loadApplyAmbiguous, loadDeliverySuspect, enrichTenants, portalCurrent, loadPortalRoute, loadSendOneRoute,
  extractHtmlRegion, makeRunner, ORG_DEFAULTS
};
