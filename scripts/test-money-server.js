require('./test-clock');   // v2.14.125 — first line on purpose
// ════════════════════════════════════════════════════════════════
// test-money-server.js — server-side debt/credit math
// Run: npm test    (or: node scripts/test-money-server.js)
// ════════════════════════════════════════════════════════════════
// Covers the original bug report: "the system marks paid/unpaid regardless of
// the amount actually received", for BOTH per-tenant customAmount and the
// building default.
//
// ⚠️ Invariants these tests defend (see SKILL "sentLog / paymentHistory"):
//   • amount PAID   comes from the sentLog VALUE (source of truth)
//   • amount DUE    comes from paymentHistory.amount (tariff frozen at pay time)
//   • the `paid` FLAG is never consulted for money decisions
//   • overpay ⇒ credit immediately, NOT only after closeMonthUnpaid
//   • a negative openingDebt means the surplus is already banked ⇒ do not
//     count derived credit again (double-count guard)

const { loadServer, makeRunner } = require('./test-lib');

const S = loadServer();
const t = makeRunner('server money math');
const TS = '2026-07-15T10:00:00.000Z';
const J = o => JSON.parse(JSON.stringify(o));

const bank = (amt, payer) => 'bank_import_' + TS + '_' + amt + '_payer_' + (payer || 'x');
const manual = amt => 'manual_paid_' + TS + '_amount_' + amt;

// ── parseSentLogAmount ────────────────────────────────────────────
t.section('parseSentLogAmount — reading what actually arrived');
t.eq('bank, full', S.parseSentLogAmount(bank(450)), 450);
t.eq('bank, decimal', S.parseSentLogAmount(bank(1200.5)), 1200.5);
t.eq('bank, payer name contains "_"', S.parseSentLogAmount(bank(430, 'a_b')), 430);
t.eq('bank, Hebrew payer', S.parseSentLogAmount(bank(430, 'ברקן טל')), 430);
t.eq('manual', S.parseSentLogAmount(manual(500)), 500);
t.eq('reminder is not a payment', S.parseSentLogAmount('sent_' + TS), null);
t.eq('empty', S.parseSentLogAmount(''), null);
t.eq('legacy bank value with no amount', S.parseSentLogAmount('bank_import_' + TS), null);

// ── calcMonthBalance — the core primitive ─────────────────────────
t.section('calcMonthBalance — the reported bug');
t.eq('THE BUG: 300 paid on a 450 fee ⇒ partial, 150 short',
  S.calcMonthBalance(bank(300), 450),
  { status: 'partial', paidAmount: 300, expected: 450, shortfall: 150, credit: 0 });
t.eq('exact payment ⇒ paid, nothing owed',
  S.calcMonthBalance(bank(450), 450),
  { status: 'paid', paidAmount: 450, expected: 450, shortfall: 0, credit: 0 });
t.eq('overpay 600/450 ⇒ paid + 150 credit',
  S.calcMonthBalance(bank(600), 450),
  { status: 'paid', paidAmount: 600, expected: 450, shortfall: 0, credit: 150 });
t.eq('no sentLog entry ⇒ unpaid',
  S.calcMonthBalance('', 450),
  { status: 'unpaid', paidAmount: 0, expected: 450, shortfall: 450, credit: 0 });
t.eq('reminder only ⇒ reminded, NOT paid (the "Tami" rule)',
  S.calcMonthBalance('sent_' + TS, 230),
  { status: 'reminded', paidAmount: 0, expected: 230, shortfall: 230, credit: 0 });
t.eq('legacy value, no amount ⇒ treat as full (no retroactive debt)',
  S.calcMonthBalance('bank_import_' + TS, 450),
  { status: 'paid', paidAmount: 450, expected: 450, shortfall: 0, credit: 0 });
t.eq('default-amount tenant, partial 200/300',
  S.calcMonthBalance(manual(200), 300),
  { status: 'partial', paidAmount: 200, expected: 300, shortfall: 100, credit: 0 });

// ── getExpectedAmount — frozen tariff ─────────────────────────────
t.section('getExpectedAmount — the frozen tariff guard');
const hist = [
  { month: '2026-03', amount: 450, paid: true },
  { month: '2026-04', amount: 450, paid: false },
  { month: '2026-05', amount: 0, type: 'wa_sent' }
];
t.eq('historical month keeps its own tariff', S.getExpectedAmount(hist, '2026-03', 500), 450);
t.eq('no record ⇒ fall back to the live amount', S.getExpectedAmount(hist, '2026-07', 500), 500);
t.eq('wa_sent rows are ignored', S.getExpectedAmount(hist, '2026-05', 230), 230);
t.eq('the paid FLAG is never consulted, only `amount`',
  S.getExpectedAmount([{ month: '2026-06', amount: 230, paid: true }], '2026-06', 500), 230);

// ── Debt / credit end to end ──────────────────────────────────────
const cfg = { amount: 300 };
const T = (customAmount, openingDebt, sentLog, ph) => ({
  config: cfg,
  tenants: [{ id: '1', customAmount, openingDebt }],
  sentLog, paymentHistory: { '1': ph }
});
const debt = d => S.calcTotalDebt(J(d), '1', '2026-07');
const credit = d => S.getCreditBalance(J(d), '1');

t.section('calcTotalDebt / getCreditBalance');
t.eq('full payment ⇒ no debt',
  debt(T(450, 0, { '1_יולי': bank(450) }, [{ month: '2026-07', paid: true, amount: 450 }])), 0);
t.eq('partial 300/450 ⇒ debt 150',
  debt(T(450, 0, { '1_יולי': bank(300) }, [{ month: '2026-07', paid: true, amount: 450 }])), 150);
t.eq('partial + prior openingDebt 200 ⇒ 350',
  debt(T(450, 200, { '1_יולי': bank(300) }, [{ month: '2026-07', paid: true, amount: 450 }])), 350);
t.eq('unpaid history month ⇒ debt 450',
  debt(T(450, 0, {}, [{ month: '2026-06', paid: false, amount: 450 }])), 450);
t.eq('reminder only ⇒ still owed',
  debt(T(230, 0, { '1_יוני': 'sent_' + TS }, [{ month: '2026-06', paid: false, amount: 230 }])), 230);
t.eq('two partial months accumulate',
  debt(T(450, 0, { '1_יוני': bank(300), '1_יולי': bank(350) },
    [{ month: '2026-06', paid: true, amount: 450 }, { month: '2026-07', paid: true, amount: 450 }])), 250);

t.section('credit — must be symmetric with shortfall');
t.eq("Tal's case: 430 paid on a 230 fee ⇒ credit 200 IMMEDIATELY",
  credit(T(null, 0, { '1_יולי': bank(430) }, [{ month: '2026-07', paid: true, amount: 230 }])), 200);
t.eq('DOUBLE-COUNT GUARD: after closeMonthUnpaid banked it (openingDebt −550) ⇒ still 550, not 1100',
  credit(T(450, -550, { '1_יולי': bank(1000) }, [{ month: '2026-07', paid: true, amount: 450 }])), 550);
t.eq('overpay 600/450 ⇒ credit 150',
  credit(T(450, 0, { '1_יולי': bank(600) }, [{ month: '2026-07', paid: true, amount: 450 }])), 150);
t.eq('existing credit absorbs a later shortfall (550 − 150 = 400)',
  credit(T(450, -550, { '1_יולי': bank(300) }, [{ month: '2026-07', paid: true, amount: 450 }])), 400);
t.eq('surplus smaller than a later shortfall ⇒ net debt',
  debt(T(450, 0, { '1_יוני': bank(500) , '1_יולי': bank(200) },
    [{ month: '2026-06', paid: true, amount: 450 }, { month: '2026-07', paid: true, amount: 450 }])), 200);

t.section('tariff change must not invent debt retroactively');
t.eq('paid 450 in March, fee later raised to 500 ⇒ still no debt',
  debt(T(500, 0, { '1_מרץ': bank(450) }, [{ month: '2026-03', paid: true, amount: 450 }])), 0);

t.section('isolation');
t.eq('__acc__ (extra-account) keys are ignored',
  debt(T(450, 0, { '1__acc__acc_9_יולי': bank(10), '1_יולי': bank(450) },
    [{ month: '2026-07', paid: true, amount: 450 }])), 0);
t.eq('legacy ISO-style sentLog key is ignored',
  debt(T(450, 0, { '1_2026-04': bank(1), '1_יולי': bank(450) },
    [{ month: '2026-07', paid: true, amount: 450 }])), 0);
t.eq("another tenant's sentLog does not leak in",
  S.calcTotalDebt(J({
    config: cfg,
    tenants: [{ id: '1', customAmount: 450, openingDebt: 0 }, { id: '2', customAmount: 450, openingDebt: 0 }],
    sentLog: { '2_יולי': bank(100), '1_יולי': bank(450) },
    paymentHistory: { '1': [{ month: '2026-07', paid: true, amount: 450 }], '2': [] }
  }), '1', '2026-07'), 0);

// ── The original complaint: a different amount per tenant ─────────
t.section('★ per-tenant customAmount (the original report)');
const building = {
  config: { amount: 300 },
  tenants: [
    { id: '101', customAmount: 180, openingDebt: 0 },
    { id: '102', customAmount: 230, openingDebt: 0 },
    { id: '103', customAmount: 450, openingDebt: 0 },
    { id: '104', customAmount: 800, openingDebt: 0 },
    { id: '105', customAmount: null, openingDebt: 0 }
  ],
  sentLog: {
    '101_יולי': bank(180), '102_יולי': bank(150), '103_יולי': bank(600),
    '104_יולי': bank(500), '105_יולי': bank(250)
  },
  paymentHistory: {
    '101': [{ month: '2026-07', paid: true, amount: 180 }],
    '102': [{ month: '2026-07', paid: true, amount: 230 }],
    '103': [{ month: '2026-07', paid: true, amount: 450 }],
    '104': [{ month: '2026-07', paid: true, amount: 800 }],
    '105': [{ month: '2026-07', paid: true, amount: 300 }]
  }
};
t.eq('180/180 exact ⇒ 0', S.calcTotalDebt(J(building), '101', '2026-07'), 0);
t.eq('150/230 partial ⇒ 80', S.calcTotalDebt(J(building), '102', '2026-07'), 80);
t.eq('600/450 overpay ⇒ debt 0', S.calcTotalDebt(J(building), '103', '2026-07'), 0);
t.eq('600/450 overpay ⇒ credit 150', S.getCreditBalance(J(building), '103'), 150);
t.eq('500/800 partial ⇒ 300', S.calcTotalDebt(J(building), '104', '2026-07'), 300);
t.eq('default 250/300 partial ⇒ 50', S.calcTotalDebt(J(building), '105', '2026-07'), 50);

t.section('customAmount edge cases');
const noHist = {
  config: cfg,
  tenants: [{ id: '201', customAmount: 450, openingDebt: 0 }, { id: '202', customAmount: null, openingDebt: 0 }],
  sentLog: { '201_יולי': bank(300), '202_יולי': bank(200) },
  paymentHistory: {}
};
t.eq('no paymentHistory ⇒ falls back to customAmount (450), not the default',
  S.calcTotalDebt(J(noHist), '201', '2026-07'), 150);
t.eq('no paymentHistory, no customAmount ⇒ falls back to config.amount (300)',
  S.calcTotalDebt(J(noHist), '202', '2026-07'), 100);
t.eq('customAmount = 0 is falsy ⇒ default applies',
  S.calcTotalDebt(J(T(0, 0, { '1_יולי': bank(300) }, [])), '1', '2026-07'), 0);

// ── customAmount changed BEFORE payment (the v2.13.14 bug) ────────
// approach A: the amount owed is decided at PAYMENT time. A stale frozen
// record from an earlier reminder must not win once the tenant pays.
t.section('★ customAmount changed before marking paid (v2.13.14)');
{
  const mk = S.getMonthKey({});
  // recordPayment with the LIVE amount (350) must overwrite a stale 230 record.
  const d = {
    config: { amount: 230 },
    tenants: [{ id: 'tal', customAmount: 350, openingDebt: 0, name: 'טל' }],
    sentLog: { '1_ignored': '' },
    paymentHistory: { tal: [{ month: mk, paid: true, amount: 230, paidAmount: 0, type: 'manual' }] }
  };
  // This mirrors exactly what the /sentlog-key manual-mark branch now does:
  const live = d.tenants[0].customAmount || d.config.amount || 300;
  // (recordPayment is loaded by loadServer)
  const S2 = require('./test-lib').loadServer();
  S2.recordPayment(d, 'tal', mk, 'manual', live, 'טל', '', 150);
  t.eq('stale 230 record is refreshed to the live 350', d.paymentHistory.tal[0].amount, 350);
  t.eq('paidAmount kept at 150', d.paymentHistory.tal[0].paidAmount, 150);
}
// And the expected amount must equal the refreshed tariff, giving debt 350-150.
{
  const S2 = require('./test-lib').loadServer();
  const mk = S2.getMonthKey({});
  const d = {
    config: { amount: 230 },
    tenants: [{ id: 'tal', customAmount: 350, openingDebt: 0, name: 'טל' }],
    sentLog: { ['tal_' + S2.HEBREW_MONTHS[parseInt(mk.split('-')[1]) - 1]]: 'manual_paid_x_amount_150' },
    paymentHistory: { tal: [{ month: mk, paid: true, amount: 350, paidAmount: 150, type: 'manual' }] }
  };
  t.eq('debt after refreshed tariff = 350 − 150 = 200', S2.calcTotalDebt(JSON.parse(JSON.stringify(d)), 'tal', mk), 200);
}
// A GENUINE historical tariff change must STILL be frozen (the guard we keep).
{
  const S2 = require('./test-lib').loadServer();
  const d = {
    config: { amount: 300 },
    tenants: [{ id: 'x', customAmount: 500, openingDebt: 0 }],
    sentLog: { '1_ignored': '' },
    paymentHistory: { x: [{ month: '2026-03', paid: true, amount: 450, paidAmount: 450, type: 'manual' }] }
  };
  // March was paid at 450; raising the fee to 500 today must not add debt to March.
  t.eq('a settled historical month keeps its own tariff (no retroactive debt)',
    S2.getExpectedAmount(d.paymentHistory.x, '2026-03', 500), 450);
}

// ════════════════════════════════════════════════════════════════
// Fix #0 (v2.13.15) — the Agent import path must NOT net openingDebt.
// Accrual lives ONLY in closeMonthUnpaid, so a bank import via the Agent
// (analyzeBankRowsServer) leaves openingDebt untouched — identical footprint
// to the manual path (which only sets sentLog). Re-introducing the netting
// call (applyPaymentToDebt inside analyzeBankRowsServer) MUST fail these.
// ════════════════════════════════════════════════════════════════
t.section('Fix #0 — Agent import does not net openingDebt');
{
  const { loadBankAnalyzer } = require('./test-lib');
  const B = loadBankAnalyzer();

  // helper: one tenant with an opening debt, one bank row that matches by name.
  const runImport = (openingDebt, rowAmount) => {
    const rows = [
      ['שם', 'סכום'],            // header
      ['דוד כהן', String(rowAmount)]
    ];
    const mapping = { colName: 0, colAmount: 1, colDate: -1, colNote: -1 };
    const tenants = [{ id: 'dk', name: 'דוד כהן', phone: '0501234567', keywords: '', customAmount: 230, openingDebt }];
    return B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-07', { amount: 230 });
  };

  // (a) a payment larger than the debt used to zero openingDebt — now it must stay put.
  {
    const r = runImport(500, 230);
    t.eq('matched the tenant', r.matched.length, 1);
    t.eq('openingDebt is UNCHANGED by the import (was 500)', r.updatedTenants[0].openingDebt, 500);
    t.eq('sentLog is set on match', String(r.newSentLog['dk_יולי'] || '').startsWith('bank_import_'), true);
  }
  // (b) a partial payment used to reduce openingDebt — now it must stay put.
  {
    const r = runImport(300, 100);
    t.eq('openingDebt is UNCHANGED by a partial import (was 300)', r.updatedTenants[0].openingDebt, 300);
  }
  // (c) debtReduced is now always false (no netting happens at import time).
  {
    const r = runImport(500, 230);
    t.eq('matched[].debtReduced is false (netting deferred to closeMonthUnpaid)', r.matched[0].debtReduced, false);
  }
  // (d) applyPaymentToDebt itself is unchanged (kept for Stage 3/4) — it still nets
  //     when called directly. This proves the fix removed the CALL, not the logic.
  {
    const tt = { openingDebt: 500 };
    const out = B.applyPaymentToDebt(tt, 230);
    t.eq('applyPaymentToDebt still nets when called directly (logic intact)', tt.openingDebt, 270);
    t.eq('applyPaymentToDebt returns creditForMonth 0 on partial', out.creditForMonth, 0);
  }
}

// ════════════════════════════════════════════════════════════════
// BANK-IMPORT DEDUP (v2.14.3) — the "צבי אלתר 434" bug
// ════════════════════════════════════════════════════════════════
// A bank file has no unique transaction id, so identity = date + amount + name
// (Tal's decision). Two failures existed:
//   • two IDENTICAL rows (same tenant+amount+date) in ONE file were both counted
//     (seenRowIdx dedups only by row index), summing to double the real payment.
//   • re-importing the same file (or overlapping month files) re-counted everything.
// Both had to be fixed for the MAIN account AND for extra accounts (the locked
// "whatever is true for the main account is true for extra accounts" rule).
{
  const { loadBankAnalyzer } = require('./test-lib');
  const B = loadBankAnalyzer();
  const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1 };

  t.section('Bank dedup — fingerprint helper');
  t.eq('217 and 217.00 collide', B.bankRowFingerprint('31/05', 217, 'צבי אלתר'),
                                  B.bankRowFingerprint('31/05', 217.00, 'צבי אלתר'));
  t.eq('whitespace/case normalised', B.bankRowFingerprint(' 31/05 ', 217, ' Zvi '),
                                     B.bankRowFingerprint('31/05', 217, 'zvi'));
  t.eq('different date → different fp', B.bankRowFingerprint('31/05', 217, 'x') !== B.bankRowFingerprint('29/06', 217, 'x'), true);
  t.eq('different amount → different fp', B.bankRowFingerprint('31/05', 217, 'x') !== B.bankRowFingerprint('31/05', 218, 'x'), true);

  // ── v2.14.28 (A): אסמכתא (reference) as optional 4th fingerprint component ──
  t.section('Bank dedup — v2.14.28: אסמכתא distinguishes same-day/same-amount rows');
  // Absent ref ⇒ byte-identical to the old 3-part key (back-compat / existing files).
  t.eq('no ref → identical to 3-part key', B.bankRowFingerprint('19/08', 230, 'שחם חנה'),
                                            B.bankRowFingerprint('19/08', 230, 'שחם חנה', ''));
  t.eq('null ref → identical to 3-part key', B.bankRowFingerprint('19/08', 230, 'שחם חנה'),
                                             B.bankRowFingerprint('19/08', 230, 'שחם חנה', null));
  t.eq('undefined ref → identical to 3-part key', B.bankRowFingerprint('19/08', 230, 'שחם חנה'),
                                                  B.bankRowFingerprint('19/08', 230, 'שחם חנה', undefined));
  // The reported bug: TWO genuine payments, identical date+amount+name, DIFFERENT אסמכתא.
  t.eq('different ref → DIFFERENT fp (two genuine payments)',
       B.bankRowFingerprint('19/08', 230, 'שחם חנה', '589592') !== B.bankRowFingerprint('19/08', 230, 'שחם חנה', '589593'), true);
  // SAME ref (re-import of the same file) still collides → cross-import dedup preserved.
  t.eq('same ref → same fp (re-import still deduped)',
       B.bankRowFingerprint('19/08', 230, 'שחם חנה', '589592'), B.bankRowFingerprint('19/08', 230, 'שחם חנה', '589592'));
  t.eq('ref whitespace/case normalised', B.bankRowFingerprint('19/08', 230, 'x', ' 589592 '),
                                          B.bankRowFingerprint('19/08', 230, 'x', '589592'));
  // Exact key format — guards against "always append ref" breaking stored (3-part)
  // fingerprints, and keeps the server byte-identical to the client key string.
  t.eq('no-ref key is exactly 3-part', B.bankRowFingerprint('19/08', 230, 'שחם חנה'), '19/08|230|שחם חנה');
  t.eq('with-ref key is exactly 4-part', B.bankRowFingerprint('19/08', 230, 'שחם חנה', '589592'), '19/08|230|שחם חנה|589592');

  t.section('Bank dedup — v2.14.28: real חנה case — 2 genuine payments both counted (main)');
  {
    // The exact uploaded file: שחם חנה, 19/8, 230, twice, אסמכתא 589592 vs 589593.
    // colRef mapped → distinct fingerprints → BOTH counted, NO duplicate warning.
    const refMapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, colRef: 3 };
    const rows = [
      ['שם', 'סכום', 'תאריך', 'אסמכתא'],
      ['שחם חנה', '230', '19/08/2026', '589592'],
      ['שחם חנה', '230', '19/08/2026', '589593'],
    ];
    const tenants = [{ id: 'H', name: 'שחם חנה', phone: '0500000000', keywords: '', customAmount: 230, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, refMapping, tenants, {}, '2026-08', { amount: 230 }, new Set());
    const amt = parseFloat(String(r.newSentLog['H_אוגוסט']).match(/bank_import_[^_]+_([\d.]+)_/)[1]);
    t.eq('BOTH payments counted → 460 (not 230)', amt, 460);
    t.eq('NO duplicate warning (genuine, distinct אסמכתא)', r.duplicateWarnings.length, 0);
    t.eq('two fingerprints consumed', r.newFingerprints.length, 2);

    // Contrast: WITHOUT the ref column (colRef:-1) the two rows still collapse to
    // one — proving the fix is what distinguishes them, and that legacy behaviour
    // is unchanged when no אסמכתא column is mapped.
    const noRefMapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1 };
    const r2 = B.analyzeBankRowsServer(rows, noRefMapping, tenants, {}, '2026-08', { amount: 230 }, new Set());
    const amt2 = parseFloat(String(r2.newSentLog['H_אוגוסט']).match(/bank_import_[^_]+_([\d.]+)_/)[1]);
    t.eq('without ref column → still collapses to 230 (legacy)', amt2, 230);
    t.eq('without ref column → duplicate warning surfaced', r2.duplicateWarnings.length, 1);
  }

  t.section('Bank dedup — v2.14.28: same אסמכתא re-import still deduped (cross-import)');
  {
    const refMapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, colRef: 3 };
    const rows = [
      ['שם', 'סכום', 'תאריך', 'אסמכתא'],
      ['שחם חנה', '230', '19/08/2026', '589592'],
    ];
    const tenants = [{ id: 'H', name: 'שחם חנה', phone: '0500000000', keywords: '', customAmount: 230, openingDebt: 0 }];
    const r1 = B.analyzeBankRowsServer(rows, refMapping, tenants, {}, '2026-08', { amount: 230 }, new Set());
    t.eq('first import records one fingerprint', r1.newFingerprints.length, 1);
    const prior = new Set(r1.newFingerprints);
    const r2 = B.analyzeBankRowsServer(rows, refMapping, tenants, {}, '2026-08', { amount: 230 }, prior);
    t.eq('re-import of SAME file+ref adds no new fingerprints', r2.newFingerprints.length, 0);
    t.eq('re-import is skipped, not double-counted', (r2.alreadyImportedSkips||[]).length, 1);
  }

  t.section('Bank dedup — v2.14.29: prior import WITHOUT ref still de-dupes after mapping ref');
  {
    // The exact reported regression: a file was imported LAST MONTH with no
    // אסמכתא column mapped → fingerprints stored as 3-part (legacy). Now the admin
    // maps the ref column and re-imports the SAME file. Those rows must still read
    // "already imported" (via the legacy fallback), NOT re-appear as new.
    const refMapping   = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, colRef: 3 };
    const noRefMapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1 };
    const rows = [
      ['שם', 'סכום', 'תאריך', 'אסמכתא'],
      ['ברקן טל', '230', '17/08/2026', '3367'],
    ];
    const tenants = [{ id: 'T', name: 'ברקן טל', phone: '0500000000', keywords: '', customAmount: 230, openingDebt: 0 }];
    // Prior import: NO ref column → legacy 3-part fingerprint stored.
    const r1 = B.analyzeBankRowsServer(rows, noRefMapping, tenants, {}, '2026-08', { amount: 230 }, new Set());
    t.eq('prior import stored a legacy (3-part) fingerprint', r1.newFingerprints.length, 1);
    t.eq('legacy fp has no ref part', r1.newFingerprints[0].split('|').length, 3);
    const prior = new Set(r1.newFingerprints);
    // Re-import the SAME file, now WITH ref mapped.
    const r2 = B.analyzeBankRowsServer(rows, refMapping, tenants, {}, '2026-08', { amount: 230 }, prior);
    t.eq('re-import with ref mapped adds NO new fingerprints', r2.newFingerprints.length, 0);
    t.eq('re-import is reported as already-imported, not matched', r2.matched.length, 0);
    t.eq('already-imported skip surfaced', (r2.alreadyImportedSkips||[]).length, 1);
  }

  t.section('Bank dedup — v2.14.29: legacy fallback does NOT re-collapse two genuine rows');
  {
    // Same-day/amount/name, distinct ref. One was already imported (as 4-part).
    // The OTHER must still count — the legacy fallback must not swallow it just
    // because they share a 3-part key.
    const refMapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, colRef: 3 };
    const rowA = [['שם','סכום','תאריך','אסמכתא'], ['שחם חנה','230','19/08/2026','589592']];
    const rowB = [['שם','סכום','תאריך','אסמכתא'], ['שחם חנה','230','19/08/2026','589593']];
    const tenants = [{ id: 'H', name: 'שחם חנה', phone: '0500000000', keywords: '', customAmount: 230, openingDebt: 0 }];
    const r1 = B.analyzeBankRowsServer(rowA, refMapping, tenants, {}, '2026-08', { amount: 230 }, new Set());
    t.eq('first payment (589592) imported', r1.newFingerprints.length, 1);
    const prior = new Set(r1.newFingerprints);
    const r2 = B.analyzeBankRowsServer(rowB, refMapping, tenants, {}, '2026-08', { amount: 230 }, prior);
    t.eq('second payment (589593) still counts — NOT swallowed by legacy fallback', r2.matched.length, 1);
    t.eq('second payment records a new fingerprint', r2.newFingerprints.length, 1);
    t.eq('second payment not reported as already-imported', (r2.alreadyImportedSkips||[]).length, 0);
  }

  t.section('Bank dedup — in-file duplicate counted once (main account)');
  {
    // צבי אלתר appears TWICE with 217 on the SAME date — the exact reported bug.
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['צבי אלתר', '217', '31/05/2026'],
      ['צבי אלתר', '217', '31/05/2026'],  // identical duplicate
    ];
    const tenants = [{ id: 'Z', name: 'צבי אלתר', phone: '0528064806', keywords: '', customAmount: 217, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 217 }, new Set());
    t.eq('matched once, not twice', r.matched.length, 1);
    // v2.14.4 (#3): both rows are dated 31/05 → they route to מאי (their own month),
    // NOT to the chosen יוני. Dedup still collapses the identical pair to a single 217.
    const amt = parseFloat(String(r.newSentLog['Z_מאי']).match(/bank_import_[^_]+_([\d.]+)_/)[1]);
    t.eq('sentLog amount is 217 (single), NOT 434', amt, 217);
    t.eq('routed to מאי (row date), not the chosen יוני', r.newSentLog['Z_יוני'], undefined);
    t.eq('a duplicate warning was surfaced', r.duplicateWarnings.length, 1);
    t.eq('warning names the tenant', r.duplicateWarnings[0].name, 'צבי אלתר');
    t.eq('one fingerprint consumed', r.newFingerprints.length, 1);
  }

  t.section('Bank dedup — genuine two different dates: split by month (v2.14.4 #3)');
  {
    // Real two-month payment: May 31 + June 29, DIFFERENT dates → both count, but
    // now each is recorded in ITS OWN month (May→מאי, June→יוני) instead of being
    // summed into the chosen month. This is exactly the #3 multi-month-split fix.
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['צבי אלתר', '217', '31/05/2026'],
      ['צבי אלתר', '217', '29/06/2026'],
    ];
    const tenants = [{ id: 'Z', name: 'צבי אלתר', phone: '0528064806', keywords: '', customAmount: 217, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 217 }, new Set());
    const may  = parseFloat(String(r.newSentLog['Z_מאי']).match(/bank_import_[^_]+_([\d.]+)_/)[1]);
    const june = parseFloat(String(r.newSentLog['Z_יוני']).match(/bank_import_[^_]+_([\d.]+)_/)[1]);
    t.eq('May payment recorded in מאי (217)', may, 217);
    t.eq('June payment recorded in יוני (217)', june, 217);
    t.eq('NOT summed into one month', may === 217 && june === 217, true);
    t.eq('matched row reports monthsSplit=2', r.matched[0].monthsSplit, 2);
    t.eq('no duplicate warning', r.duplicateWarnings.length, 0);
    t.eq('two fingerprints consumed', r.newFingerprints.length, 2);
  }

  t.section('Bank dedup — cross-import: re-import is skipped');
  {
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['צבי אלתר', '217', '29/06/2026'],
    ];
    const tenants = [{ id: 'Z', name: 'צבי אלתר', phone: '0528064806', keywords: '', customAmount: 217, openingDebt: 0 }];
    // First import: fingerprint consumed.
    const r1 = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 217 }, new Set());
    t.eq('first import matches', r1.matched.length, 1);
    t.eq('first import records the fingerprint', r1.newFingerprints.length, 1);
    // Second import of the SAME row, with the prior fingerprint remembered.
    const prior = new Set(r1.newFingerprints);
    const r2 = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 217 }, prior);
    t.eq('re-import matches NOTHING (already imported)', r2.matched.length, 0);
    t.eq('re-import adds no new fingerprints', r2.newFingerprints.length, 0);
  }

  t.section('Bank dedup — extra accounts get the SAME treatment');
  {
    // A tenant with a ביטוח collection account, matched by keyword "ביטוח".
    // Two identical ביטוח rows same date → counted once. Then re-import → skipped.
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['ביטוח מבנה', '50', '05/06/2026'],
      ['ביטוח מבנה', '50', '05/06/2026'],  // duplicate
    ];
    const tenants = [{
      id: 'Z', name: 'לא-מזוהה-ראשי', phone: '0500000000', keywords: '', customAmount: 217, openingDebt: 0,
      extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח' }]
    }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 217 }, new Set());
    const extra = r.matched.filter(m => m.matchType === 'extra_account');
    t.eq('extra account matched once, not twice', extra.length, 1);
    t.eq('extra account amount is 50 (single), NOT 100', extra[0].amount, 50);
    t.eq('extra duplicate surfaced a warning', r.duplicateWarnings.some(w => w.scope === 'extra'), true);
    // Re-import → extra account skipped too.
    const prior = new Set(r.newFingerprints);
    const r2 = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 217 }, prior);
    t.eq('extra account re-import matches nothing', r2.matched.filter(m => m.matchType === 'extra_account').length, 0);
  }
}

// ════════════════════════════════════════════════════════════════
// #3 — MULTI-MONTH IMPORT SPLIT (v2.14.4)
// ════════════════════════════════════════════════════════════════
// A bank file spanning >1 month, imported into one chosen month, used to sum
// every payment into ONE bank_import for the chosen month (the extra months read
// as a phantom overpayment credit). Fix: each payment is recorded in its OWN
// month by the row's date. Single-month files are unchanged; rows with no date
// fall back to the chosen month. Symmetric for the main account and extras.
{
  const { loadBankAnalyzer } = require('./test-lib');
  const B = loadBankAnalyzer();
  const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1 };

  t.section('#3 helpers — bankRowMonthKey parses every bank date format');
  t.eq('DD/MM/YYYY', B.bankRowMonthKey('31/05/2026'), '2026-05');
  t.eq('DD.MM.YYYY',  B.bankRowMonthKey('29.06.2026'), '2026-06');
  t.eq('YYYY-MM-DD',  B.bankRowMonthKey('2026-04-10'), '2026-04');
  t.eq('Excel serial (≈ 15/07/2026)', B.bankRowMonthKey('46218'), '2026-07');
  t.eq('empty → null (caller falls back)', B.bankRowMonthKey(''), null);
  t.eq('garbage → null', B.bankRowMonthKey('not-a-date'), null);

  t.section('v2.14.16 — numeric non-date values must NOT parse to January');
  // Root cause of the "everything tagged ינואר" bug: a bare number that is NOT an
  // Excel serial (asmachta / amount / bank code) fell through to new Date("6819"),
  // which JS reads as YEAR 6819 → month January. Must now be null so the caller
  // falls back to the chosen import month.
  t.eq('4-digit asmachta 6819 → null (not 6819-01)', B.bankRowMonthKey('6819'), null);
  t.eq('asmachta 3156 → null',                        B.bankRowMonthKey('3156'), null);
  t.eq('amount 230 → null (not 0230-01)',             B.bankRowMonthKey('230'),  null);
  t.eq('bank code 10 → null',                         B.bankRowMonthKey('10'),   null);
  t.eq('long asmachta 767735 → null',                 B.bankRowMonthKey('767735'), null);
  t.eq('20-digit ref → null',        B.bankRowMonthKey('26072609234169250010'), null);
  // Real dates still work (regression guard for the fix).
  t.eq('real serial still July',     B.bankRowMonthKey('46229'), '2026-07');
  t.eq('real DD/MM/YYYY still works', B.bankRowMonthKey('26/07/2026'), '2026-07');

  t.section('#3 helpers — groupMatchesByMonth buckets by month');
  {
    const g = B.groupMatchesByMonth([
      { amount: 100, date: '05/04/2026', payerName: 'A' },
      { amount: 200, date: '06/04/2026', payerName: 'A' },
      { amount: 300, date: '07/05/2026', payerName: 'A' },
    ], '2026-06');
    t.eq('two distinct months', g.distinctMonths, 2);
    t.eq('April bucket sums 100+200', g.buckets.get('2026-04').sum, 300);
    t.eq('May bucket = 300', g.buckets.get('2026-05').sum, 300);
    t.eq('no June bucket (nothing dated June)', g.buckets.has('2026-06'), false);
  }
  {
    const g = B.groupMatchesByMonth([
      { amount: 100, date: '', payerName: 'A' },          // no date → fallback
      { amount: 50,  date: 'junk', payerName: 'A' },       // unparseable → fallback
    ], '2026-06');
    t.eq('undated rows land in the fallback month', g.buckets.get('2026-06').sum, 150);
    t.eq('distinctMonths counts only DATED months (0 here)', g.distinctMonths, 0);
  }

  t.section('#3 — single-month file is UNCHANGED (one key, chosen month)');
  {
    // All rows dated June, chosen June → exactly the old behaviour: one יוני key.
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['דנה כהן', '300', '03/06/2026'],
      ['דנה כהן', '300', '20/06/2026'],
    ];
    const tenants = [{ id: 'D', name: 'דנה כהן', phone: '0501112222', keywords: '', customAmount: 300, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 300 }, new Set());
    const keys = Object.keys(r.newSentLog).filter(k => k.startsWith('D_'));
    t.eq('exactly one main sentLog key', keys.length, 1);
    t.eq('it is יוני', keys[0], 'D_יוני');
    const amt = parseFloat(String(r.newSentLog['D_יוני']).match(/bank_import_[^_]+_([\d.]+)_/)[1]);
    t.eq('summed within the same month (600)', amt, 600);
    t.eq('monthsSplit = 1', r.matched[0].monthsSplit, 1);
  }

  t.section('#3 — three-month file splits into three months');
  {
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['דנה כהן', '300', '10/04/2026'],
      ['דנה כהן', '300', '10/05/2026'],
      ['דנה כהן', '300', '10/06/2026'],
    ];
    const tenants = [{ id: 'D', name: 'דנה כהן', phone: '0501112222', keywords: '', customAmount: 300, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 300 }, new Set());
    const amt = (heb) => parseFloat(String(r.newSentLog['D_' + heb]).match(/bank_import_[^_]+_([\d.]+)_/)[1]);
    t.eq('אפריל = 300', amt('אפריל'), 300);
    t.eq('מאי = 300',   amt('מאי'),   300);
    t.eq('יוני = 300',  amt('יוני'),  300);
    t.eq('three distinct month keys', Object.keys(r.newSentLog).filter(k => k.startsWith('D_')).length, 3);
    t.eq('monthsSplit = 3', r.matched[0].monthsSplit, 3);
    t.eq('reported total still 900', r.matched[0].amount, 900);
  }

  t.section('#3 — undated rows fall back to the chosen month');
  {
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['דנה כהן', '300', '10/04/2026'],  // April
      ['דנה כהן', '300', ''],            // no date → chosen (June)
    ];
    const tenants = [{ id: 'D', name: 'דנה כהן', phone: '0501112222', keywords: '', customAmount: 300, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 300 }, new Set());
    t.eq('April row → אפריל', parseFloat(String(r.newSentLog['D_אפריל']).match(/_([\d.]+)_payer/)[1]), 300);
    t.eq('undated row → chosen יוני', parseFloat(String(r.newSentLog['D_יוני']).match(/_([\d.]+)_payer/)[1]), 300);
  }

  t.section('v2.14.16 — agent path: numeric non-date column falls back, NOT January');
  {
    // Twin of the manual-path bug: if colDate points at a numeric non-date column
    // (asmachta / a stale per-building mapping), the row date is a bare number. It
    // must fall back to the chosen import month, never ינואר (new Date("6819")=yr 6819).
    const badMapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, bankAmount: '300', bankTolerance: '5' };
    const rows = [
      ['שם', 'סכום', 'אסמכתא'],
      ['דנה כהן', '300', '6819'],
      ['דנה כהן', '300', '3156'],
    ];
    const tenants = [{ id: 'D', name: 'דנה כהן', phone: '0501112222', keywords: '', customAmount: 300, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, badMapping, tenants, {}, '2026-07', { amount: 300 }, new Set());
    t.eq('no ינואר key was written', r.newSentLog['D_ינואר'], undefined);
    t.eq('both rows fell back to chosen יולי', parseFloat(String(r.newSentLog['D_יולי']).match(/bank_import_[^_]+_([\d.]+)_/)[1]), 600);
    t.eq('single (chosen) month bucket', Object.keys(r.newSentLog).filter(k => k.startsWith('D_')).length, 1);
  }

  t.section('#3 — year boundary: December file imported in January');
  {
    // Chosen month January 2026; a row dated 15/12/2025 must land in 2025-12 (דצמבר),
    // not 2026-12. bankRowMonthKey reads the real year off the row date directly.
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['דנה כהן', '300', '15/12/2025'],
    ];
    const tenants = [{ id: 'D', name: 'דנה כהן', phone: '0501112222', keywords: '', customAmount: 300, openingDebt: 0 }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-01', { amount: 300 }, new Set());
    t.eq('recorded under דצמבר', !!r.newSentLog['D_דצמבר'], true);
    t.eq('not under ינואר', r.newSentLog['D_ינואר'], undefined);
  }

  t.section('#3 — extra accounts split by month too (symmetric)');
  {
    // ביטוח collected across April + May, imported into June. Each month gets its
    // own key AND its own paymentHistory record — the locked "main == extra" rule.
    const rows = [
      ['שם', 'סכום', 'תאריך'],
      ['ביטוח מבנה', '50', '05/04/2026'],
      ['ביטוח מבנה', '50', '05/05/2026'],
    ];
    const tenants = [{
      id: 'Z', name: 'לא-מזוהה', phone: '0500000000', keywords: '', customAmount: 217, openingDebt: 0,
      extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח' }]
    }];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-06', { amount: 217 }, new Set());
    t.eq('ביטוח אפריל key set', !!r.newSentLog['Z__acc__a1_אפריל'], true);
    t.eq('ביטוח מאי key set',   !!r.newSentLog['Z__acc__a1_מאי'],   true);
    t.eq('NOT collapsed into יוני', r.newSentLog['Z__acc__a1_יוני'], undefined);
    const ph = r.newPaymentHistory['Z__acc__a1'] || [];
    t.eq('two extra-account paymentHistory records', ph.length, 2);
    t.eq('one for 2026-04', ph.some(x => x.month === '2026-04' && x.paidAmount === 50), true);
    t.eq('one for 2026-05', ph.some(x => x.month === '2026-05' && x.paidAmount === 50), true);
  }
}

// ════════════════════════════════════════════════════════════════
// RESET BUILDING PAYMENTS (v2.14.3) — clean slate for a new building
// ════════════════════════════════════════════════════════════════
// Wipes ALL bank-import-derived data (sentLog, paymentHistory, fingerprints,
// lastBankSyncImport) + zeros openingDebt (main + extra accounts), while NEVER
// touching tenant settings (name/phone/keywords/customAmount/personalTariffs/
// extraAccounts definitions) or building config. Scoped to ONE building.
{
  const { loadResetPayments } = require('./test-lib');
  const makeBuilding = () => ({
    config: { amount: 217, whatsappTemplate: 'שלום {שם}' },
    defaultTariffs: [{ rate: 217, startDate: '2000-01-01', endDate: null }],
    tenants: [
      { id: 'Z', name: 'צבי אלתר', phone: '0528064806', keywords: 'אלתר', customAmount: 217, openingDebt: 217,
        personalTariffs: [{ rate: 217, startDate: '2026-01-01', endDate: null }],
        extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח', openingDebt: 30 }] },
      { id: 'R', name: 'רוני מרחבי', phone: '0500000000', keywords: '', customAmount: 239, openingDebt: 0 }
    ],
    sentLog: { 'Z_יוני': 'bank_import_x_434_payer_צבי', 'R_יוני': 'bank_import_x_956_payer_רוני', 'Z__acc__a1_יוני': 'bank_import_x_50_payer_צבי' },
    paymentHistory: { 'Z': [{ month: '2026-06', paid: true, amount: 217, paidAmount: 434 }], 'Z__acc__a1': [{ month: '2026-06', paid: true, amount: 50, paidAmount: 50 }] },
    importedBankFingerprints: ['31/05|217|צבי אלתר', '29/06|217|צבי אלתר'],
    lastBankSyncImport: { timestamp: 'x', matched: 9 },
    // v2.14.8 — a previous manual/cron close left these markers. The reset MUST
    // clear them, else a fresh close after re-import is a NO-OP → ₪0 fake debt.
    closedMonths: ['2026-05', '2026-06'],
    closedMonthsExtra: ['2026-05', '2026-06']
  });

  t.section('Reset payments — dryRun previews without writing');
  {
    const b = makeBuilding();
    const r = loadResetPayments(b, { dryRun: true });
    t.eq('dryRun reported', r.result.dryRun, true);
    t.eq('dryRun wrote NOTHING', r.saved.length, 0);
    t.eq('dryRun took no backup', r.backupCalled, 0);
    t.eq('counts sentLog main', r.result.summary.sentLogMain, 2);
    t.eq('counts sentLog extra', r.result.summary.sentLogExtra, 1);
    t.eq('counts paymentHistory main', r.result.summary.paymentHistoryRecordsMain, 1);
    t.eq('counts paymentHistory extra', r.result.summary.paymentHistoryRecordsExtra, 1);
    t.eq('counts tenants with openingDebt', r.result.summary.tenantsWithOpeningDebt, 1);
    t.eq('counts extra accounts with openingDebt', r.result.summary.extraAccountsWithOpeningDebt, 1);
    t.eq('counts fingerprints', r.result.summary.importedFingerprints, 2);
    // dryRun must NOT mutate the building object.
    t.eq('dryRun left sentLog intact', Object.keys(b.sentLog).length, 3);
    t.eq('dryRun left openingDebt intact', b.tenants[0].openingDebt, 217);
  }

  t.section('Reset payments — real run wipes payment data, keeps settings');
  {
    const b = makeBuilding();
    const r = loadResetPayments(b, { dryRun: false });
    t.eq('took a backup FIRST', r.backupCalled, 1);
    t.eq('wrote exactly once', r.saved.length, 1);
    const patch = r.saved[0].patch;
    // Deleted.
    t.eq('sentLog emptied', Object.keys(patch.sentLog).length, 0);
    t.eq('paymentHistory emptied', Object.keys(patch.paymentHistory).length, 0);
    t.eq('fingerprints emptied', patch.importedBankFingerprints.length, 0);
    t.eq('lastBankSyncImport cleared', patch.lastBankSyncImport, null);
    // v2.14.8 — close markers cleared so a fresh close accrues real debt.
    t.eq('closedMonths cleared', patch.closedMonths.length, 0);
    t.eq('closedMonthsExtra cleared', patch.closedMonthsExtra.length, 0);
    // v2.14.43 — the client reset NO LONGER touches openingDebt or the tenants
    // list at all (that irreversible half moved to the admin-only endpoint).
    t.eq('tenants NOT in patch (openingDebt untouched by client reset)', patch.tenants, undefined);
    // config is NOT in the patch (never sent → never touched).
    t.eq('config not in patch (untouched)', patch.config, undefined);
    t.eq('defaultTariffs not in patch (untouched)', patch.defaultTariffs, undefined);
    t.eq('receipt returns backup filename', r.result.backupFile, 'backup-pre-restore-test.zip');
    // The building's real openingDebt survives the client reset.
    t.eq('building openingDebt survived (main)', b.tenants[0].openingDebt, 217);
    t.eq('building openingDebt survived (extra)', b.tenants[0].extraAccounts[0].openingDebt, 30);
  }

  // ── v2.14.51 — admin-only FULL building wipe (replaces openingDebt-only) ──
  const withQueues = () => Object.assign(makeBuilding(), {
    pendingClosedMonthPayments: [{ tenantId: 'Z', month: '2026-05' }],
    pendingAmbiguousMatches: [{ row: 'x' }, { row: 'y' }]
  });

  t.section('Admin full reset — dryRun previews without writing');
  {
    const { loadResetBuildingFull } = require('./test-lib');
    const b = withQueues();
    const users = [{ tenantId: 'T1', buildingName: 'בניין הבדיקה' }];
    const r = loadResetBuildingFull(b, { tenantId: 'T1', dryRun: true }, users);
    const s = r.result.summary;
    t.eq('dryRun ok', r.result.ok === true && r.result.dryRun === true, true);
    t.eq('returns building name for the confirm dialog', s.buildingName, 'בניין הבדיקה');
    t.eq('counts tenants with openingDebt', s.tenantsWithOpeningDebt, 1);
    t.eq('counts extra accounts with openingDebt', s.extraAccountsWithOpeningDebt, 1);
    t.eq('counts tenants with personalTariffs', s.tenantsWithPersonalTariffs, 1);
    t.eq('counts sentLog main', s.sentLogMain, 2);
    t.eq('counts sentLog extra', s.sentLogExtra, 1);
    t.eq('counts paymentHistory main', s.paymentHistoryRecordsMain, 1);
    t.eq('counts paymentHistory extra', s.paymentHistoryRecordsExtra, 1);
    t.eq('counts fingerprints', s.importedFingerprints, 2);
    t.eq('counts closed months (main+extra)', s.closedMonths, 4);
    t.eq('counts pending queue items', s.pendingQueued, 3);
    t.eq('dryRun wrote nothing', r.saved.length, 0);
    t.eq('dryRun took no backup', r.backupCalled, 0);
    t.eq('dryRun left openingDebt intact', b.tenants[0].openingDebt, 217);
    t.eq('dryRun left sentLog intact', Object.keys(b.sentLog).length, 3);
  }

  t.section('Admin full reset — real run wipes all money results, keeps tenants + settings');
  {
    const { loadResetBuildingFull } = require('./test-lib');
    const b = withQueues();
    const cfgBefore = JSON.stringify(b.config), dtBefore = JSON.stringify(b.defaultTariffs);
    const users = [{ tenantId: 'T1', buildingName: 'בניין הבדיקה' }];
    const r = loadResetBuildingFull(b, { tenantId: 'T1', dryRun: false }, users);
    t.eq('took a backup FIRST', r.backupCalled, 1);
    t.eq('wrote exactly once', r.saved.length, 1);
    const patch = r.saved[0].patch;
    // Wiped — main AND extra (main == extra).
    t.eq('tenant openingDebt zeroed', patch.tenants[0].openingDebt, 0);
    t.eq('extra account openingDebt zeroed', patch.tenants[0].extraAccounts[0].openingDebt, 0);
    t.eq('sentLog emptied (main + __acc__)', Object.keys(patch.sentLog).length, 0);
    t.eq('paymentHistory emptied (main + __acc__)', Object.keys(patch.paymentHistory).length, 0);
    t.eq('fingerprints emptied', patch.importedBankFingerprints.length, 0);
    t.eq('lastBankSyncImport cleared', patch.lastBankSyncImport, null);
    t.eq('closedMonths cleared', patch.closedMonths.length, 0);
    t.eq('closedMonthsExtra cleared', patch.closedMonthsExtra.length, 0);
    t.eq('pendingClosedMonthPayments cleared', patch.pendingClosedMonthPayments.length, 0);
    t.eq('pendingAmbiguousMatches cleared', patch.pendingAmbiguousMatches.length, 0);
    // personalTariffs dropped + re-seeded from customAmount by the REAL seed rule:
    // Z (217 == default 217) rides the default → no personal interval;
    // R (239 != 217) gets ONE open interval from 2000-01-01 at 239.
    t.eq('Z old personal interval (2026-01-01) removed, rides default', patch.tenants[0].personalTariffs, undefined);
    t.eq('R re-seeded: one interval', (patch.tenants[1].personalTariffs || []).length, 1);
    t.eq('R re-seeded rate = customAmount', patch.tenants[1].personalTariffs[0].rate, 239);
    t.eq('R re-seeded from 2000-01-01', patch.tenants[1].personalTariffs[0].startDate, '2000-01-01');
    // Kept.
    t.eq('tenant count kept', patch.tenants.length, 2);
    t.eq('tenant name kept', patch.tenants[0].name, 'צבי אלתר');
    t.eq('tenant phone kept', patch.tenants[0].phone, '0528064806');
    t.eq('keywords kept', patch.tenants[0].keywords, 'אלתר');
    t.eq('customAmount kept', patch.tenants[0].customAmount, 217);
    t.eq('extraAccount definition kept (label)', patch.tenants[0].extraAccounts[0].label, 'ביטוח');
    t.eq('extraAccount amount kept', patch.tenants[0].extraAccounts[0].amount, 50);
    t.eq('config not in patch', patch.config, undefined);
    t.eq('defaultTariffs not in patch (already existed)', patch.defaultTariffs, undefined);
    t.eq('config byte-unchanged', JSON.stringify(b.config), cfgBefore);
    t.eq('defaultTariffs byte-unchanged', JSON.stringify(b.defaultTariffs), dtBefore);
    t.eq('receipt returns backup filename', r.result.backupFile, 'backup-pre-restore-test.zip');
  }

  t.section('Admin full reset — rejects an unknown tenantId');
  {
    const { loadResetBuildingFull } = require('./test-lib');
    const b = makeBuilding();
    const users = [{ tenantId: 'T1', buildingName: 'בניין הבדיקה' }];
    const r = loadResetBuildingFull(b, { tenantId: 'GHOST', dryRun: false }, users);
    t.eq('rejected unknown tenantId', r.result.ok, false);
    t.eq('nothing written for bad id', r.saved.length, 0);
    t.eq('no backup for bad id', r.backupCalled, 0);
  }

  // REGRESSION (נווה ים, 2026-09-25): after the admin reset, importing a tenants
  // file with חוב_התחלתי 7,200 showed 6,700 — a leftover ₪500 overpayment in
  // sentLog was netted against the new opening balance. After a FULL reset the
  // displayed debt must equal the file value exactly, with zero credit.
  t.section('Admin full reset — re-imported opening debt is shown exactly (נווה ים)');
  {
    const { loadResetBuildingFull } = require('./test-lib');
    const mk = () => ({
      config: { amount: 200 },
      defaultTariffs: [{ rate: 200, startDate: '2000-01-01', endDate: null }],
      tenants: [{ id: 'OR', name: 'משפחת אור', phone: '0528333131', customAmount: 200, openingDebt: 0 }],
      sentLog: { 'OR_יוני': 'bank_import_x_700_payer_אור' },
      paymentHistory: { 'OR': [{ month: '2026-06', paid: true, amount: 200, paidAmount: 700 }] }
    });
    // Baseline — documents the bug: without wiping sentLog the leftover credit nets.
    const before = mk();
    before.tenants[0].openingDebt = 7200;              // tenants-file import
    const leaked = S.calcTotalDebt(before, 'OR', '2026-06');
    t.eq('without full reset: leftover credit nets the file value (< 7200)', leaked < 7200, true);
    // Fixed path: full reset → tenants-file import → exact file value.
    const b = mk();
    loadResetBuildingFull(b, { tenantId: 'T1', dryRun: false });
    b.tenants[0].openingDebt = 7200;                   // tenants-file import
    t.eq('after full reset + import: debt == file value', S.calcTotalDebt(b, 'OR', '2026-06'), 7200);
    t.eq('after full reset + import: no phantom credit', S.getCreditBalance(b, 'OR'), 0);
  }
}

// ════════════════════════════════════════════════════════════════
// COLUMN A — fixed-amount tariff history (v2.13.16)
// ════════════════════════════════════════════════════════════════
// The phantom-debt fix: a retroactive import must freeze the tariff in effect
// FOR the imported month, not today's customAmount. These tests run against the
// REAL server helpers extracted by test-lib (monthInInterval, pickRateFromIntervals,
// resolveTariffRate, closeAndOpenInterval, seedTariffsIfMissing).

t.section('Column A — monthInInterval');
t.eq('month inside an open interval', S.monthInInterval('2026-05', { rate: 230, startDate: '2026-01-01', endDate: null }), true);
t.eq('month before start', S.monthInInterval('2025-12', { rate: 230, startDate: '2026-01-01', endDate: null }), false);
t.eq('month inside a closed interval', S.monthInInterval('2026-03', { rate: 230, startDate: '2026-01-01', endDate: '2026-06-30' }), true);
t.eq('month after a closed interval', S.monthInInterval('2026-07', { rate: 230, startDate: '2026-01-01', endDate: '2026-06-30' }), false);
t.eq('start month itself is covered (mid-month start)', S.monthInInterval('2026-01', { rate: 230, startDate: '2026-01-15', endDate: null }), true);

t.section('Column A — pickRateFromIntervals (latest start wins)');
t.eq('empty → null', S.pickRateFromIntervals([], '2026-05'), null);
t.eq('single open interval', S.pickRateFromIntervals([{ rate: 230, startDate: '2026-01-01', endDate: null }], '2026-05'), 230);
t.eq('picks the historical closed interval for an old month',
  S.pickRateFromIntervals([
    { rate: 230, startDate: '2026-01-01', endDate: '2026-06-30' },
    { rate: 350, startDate: '2026-07-01', endDate: null }
  ], '2026-04'), 230);
t.eq('picks the current open interval for a recent month',
  S.pickRateFromIntervals([
    { rate: 230, startDate: '2026-01-01', endDate: '2026-06-30' },
    { rate: 350, startDate: '2026-07-01', endDate: null }
  ], '2026-08'), 350);
t.eq('no interval covers the month → null', S.pickRateFromIntervals([{ rate: 230, startDate: '2026-05-01', endDate: null }], '2026-01'), null);

t.section('Column A — resolveTariffRate (THE resolution order)');
{
  const dflt = [{ rate: 300, startDate: '2000-01-01', endDate: null }];
  // 1. personal override wins
  const tenantWithPersonal = { personalTariffs: [{ rate: 230, startDate: '2026-01-01', endDate: null }] };
  t.eq('personal overrides default', S.resolveTariffRate(tenantWithPersonal, dflt, '2026-05', 999), 230);
  // 2. falls to default when no personal covers the month
  t.eq('default when no personal', S.resolveTariffRate({ personalTariffs: [] }, dflt, '2026-05', 999), 300);
  // 3. legacy fallback when nothing resolves
  t.eq('legacy fallback when no tables', S.resolveTariffRate({}, null, '2026-05', 250), 250);
  // 4. NEVER a silent 0/undefined — returns the numeric fallback
  t.eq('never silent undefined — returns numeric fallback', S.resolveTariffRate({}, [], '2026-05', 300), 300);
}

t.section('Column A — v2.13.28: ZERO-LIFE interval (set-then-revert same month)');
{
  // Tal's second incident: personal tariff 350 set 18/07, reverted 19/07.
  // The corpse [18/07 -> 19/07] swallowed ALL of July via month-prefix compare,
  // so a 230 bank payment was scored against expected=350 => phantom 120 debt.
  const dflt = [{ rate: 230, startDate: '2000-01-01', endDate: null }];
  const zl = { rate: 350, startDate: '2026-07-18', endDate: '2026-07-19' };

  t.eq('zero-life interval does NOT claim its own month',
    S.monthInInterval('2026-07', zl), false);
  t.eq('zero-life interval claims no later month',
    S.monthInInterval('2026-08', zl), false);
  t.eq('zero-life interval claims no earlier month',
    S.monthInInterval('2026-06', zl), false);

  const tal = { id: 'tal', personalTariffs: [zl] };
  t.eq('July resolves to building default 230, not the reverted 350',
    S.resolveTariffRate(tal, dflt, '2026-07', 230), 230);
  t.eq('230 paid against 230 expected => NO shortfall',
    S.calcMonthBalance('bank_import_1721_230_payer_TAL', 230).shortfall, 0);
  t.eq('230 paid against 230 expected => status paid',
    S.calcMonthBalance('bank_import_1721_230_payer_TAL', 230).status, 'paid');

  // --- guards: the fix must NOT swallow legitimate intervals ---
  t.eq('a STILL-OPEN mid-month change keeps owning its month',
    S.resolveTariffRate({ personalTariffs: [{ rate: 350, startDate: '2026-07-18', endDate: null }] },
      dflt, '2026-07', 230), 350);
  const multi = { personalTariffs: [{ rate: 400, startDate: '2026-03-05', endDate: '2026-06-20' }] };
  t.eq('real multi-month interval still owns its start month',
    S.resolveTariffRate(multi, dflt, '2026-03', 230), 400);
  t.eq('real multi-month interval still owns its end month',
    S.resolveTariffRate(multi, dflt, '2026-06', 230), 400);
  t.eq('real multi-month interval owns a middle month',
    S.resolveTariffRate(multi, dflt, '2026-05', 230), 400);
  t.eq('month after a real interval falls back to default',
    S.resolveTariffRate(multi, dflt, '2026-07', 230), 230);
}

t.section('Column A — THE phantom-debt bug: retroactive import uses HISTORICAL rate');
{
  // Tal's real incident: on 230 Jan–Jun, changed to 350 in July, then imported
  // old Apr/May/Jun files. Old code stamped 350 (today) → 3×120 = 360 phantom debt.
  const tenant = { id: 't1', personalTariffs: [
    { rate: 230, startDate: '2026-01-01', endDate: '2026-06-30' },
    { rate: 350, startDate: '2026-07-01', endDate: null }
  ]};
  const dflt = [{ rate: 300, startDate: '2000-01-01', endDate: null }];
  // Importing April (a closed-interval month) must freeze 230, NOT 350.
  t.eq('retroactive April import freezes 230, not today\'s 350',
    S.resolveTariffRate(tenant, dflt, '2026-04', 350), 230);
  t.eq('retroactive May import freezes 230', S.resolveTariffRate(tenant, dflt, '2026-05', 350), 230);
  t.eq('current-month (July) payment freezes 350', S.resolveTariffRate(tenant, dflt, '2026-07', 350), 350);
  // The full record then carries the correct expected, so calcMonthBalance is right:
  const aprBal = S.calcMonthBalance(bank(230), S.resolveTariffRate(tenant, dflt, '2026-04', 350));
  t.eq('April 230/230 reads as PAID (no phantom shortfall)',
    aprBal, { status: 'paid', paidAmount: 230, expected: 230, shortfall: 0, credit: 0 });
}

t.section('Column A — closeAndOpenInterval');
{
  const before = [{ rate: 230, startDate: '2026-01-01', endDate: null }];
  const after = S.closeAndOpenInterval(before, 350, '2026-07-18');
  t.eq('open interval is closed at asOf', after[0].endDate, '2026-07-18');
  t.eq('new open interval opened at asOf', after[1], { rate: 350, startDate: '2026-07-18', endDate: null });
  t.eq('same-rate re-save is a no-op (no churn)',
    S.closeAndOpenInterval([{ rate: 230, startDate: '2026-01-01', endDate: null }], 230, '2026-07-18').length, 1);
  t.eq('opening on an empty array', S.closeAndOpenInterval([], 300, '2026-07-18'),
    [{ rate: 300, startDate: '2026-07-18', endDate: null }]);
}

t.section('Column A — delete reverts to default (past keeps override)');
{
  // "revert to default": close the open personal interval, don't open a new one.
  const arr = [{ rate: 230, startDate: '2026-01-01', endDate: null }];
  const open = arr.find(iv => iv.endDate == null);
  open.endDate = '2026-07-18';
  const dflt = [{ rate: 300, startDate: '2000-01-01', endDate: null }];
  const tenant = { personalTariffs: arr };
  t.eq('past month still uses the override 230', S.resolveTariffRate(tenant, dflt, '2026-03', 999), 230);
  t.eq('month after deletion reverts to default 300', S.resolveTariffRate(tenant, dflt, '2026-08', 999), 300);
}

t.section('Column A — seedTariffsIfMissing (lazy migration)');
{
  // customAmount == default → NO personalTariffs (rides default).
  const dOnDefault = { config: { amount: 300 }, tenants: [{ id: 'a', customAmount: 300 }] };
  const seeded1 = S.seedTariffsIfMissing(dOnDefault);
  t.eq('seeding happened (defaultTariffs created)', seeded1, true);
  t.eq('defaultTariffs seeded from config.amount', dOnDefault.defaultTariffs, [{ rate: 300, startDate: '2000-01-01', endDate: null }]);
  t.eq('tenant on default gets NO personalTariffs', dOnDefault.tenants[0].personalTariffs, undefined);

  // customAmount != default → one open personal interval.
  const dDiffers = { config: { amount: 300 }, tenants: [{ id: 'b', customAmount: 230 }] };
  S.seedTariffsIfMissing(dDiffers);
  t.eq('tenant differing from default gets one open personal interval',
    dDiffers.tenants[0].personalTariffs, [{ rate: 230, startDate: '2000-01-01', endDate: null }]);

  // Idempotent: second seed is a no-op.
  t.eq('second seed is a no-op', S.seedTariffsIfMissing(dDiffers), false);

  // null customAmount → rides default, no personal.
  const dNull = { config: { amount: 300 }, tenants: [{ id: 'c', customAmount: null }] };
  S.seedTariffsIfMissing(dNull);
  t.eq('null customAmount → no personalTariffs', dNull.tenants[0].personalTariffs, undefined);
}

// ════════════════════════════════════════════════════════════════
// STAGE 3 — partial-payment balance reminder (v2.13.18)
// ════════════════════════════════════════════════════════════════
// A partial payer must (a) get a {יתרה} balance line, and (b) NOT be skipped by
// AutoSend. A full payer gets neither. Delegates to calcMonthBalance (one source).

t.section('Stage 3 — buildBalanceLine ({יתרה})');
{
  // Pin the effective month to מאי (May) so the sentLog key + mk line up.
  const cfg = { amount: 230, manualMonth: 'מאי' };
  const mk = '2026-05';
  const mkTenant = { id: 'p1', name: 'דנה' };
  // partial: paid 150 of 230 → line present
  const dPartial = { config: cfg, sentLog: { 'p1_מאי': 'bank_import_2026-05-10T00:00:00Z_150_payer_x' }, paymentHistory: {}, tenants: [mkTenant] };
  t.eq('partial payer gets a balance line',
    S.buildBalanceLine(dPartial, mkTenant, mk), 'שילמת 150 ₪, נותר לתשלום: *80 ₪*');
  // full: paid 230 → empty
  const dFull = { config: cfg, sentLog: { 'p1_מאי': 'bank_import_2026-05-10T00:00:00Z_230_payer_x' }, paymentHistory: {}, tenants: [mkTenant] };
  t.eq('full payer gets no balance line', S.buildBalanceLine(dFull, mkTenant, mk), '');
  // unpaid: no sentLog payment → empty
  const dUnpaid = { config: cfg, sentLog: {}, paymentHistory: {}, tenants: [mkTenant] };
  t.eq('unpaid tenant gets no balance line', S.buildBalanceLine(dUnpaid, mkTenant, mk), '');
  // reminded only: sent_ → empty
  const dReminded = { config: cfg, sentLog: { 'p1_מאי': 'sent_2026-05-10T00:00:00Z' }, paymentHistory: {}, tenants: [mkTenant] };
  t.eq('reminded-only tenant gets no balance line', S.buildBalanceLine(dReminded, mkTenant, mk), '');
  // overpay: paid 300 of 230 → NOT partial → empty (credit, not balance)
  const dOver = { config: cfg, sentLog: { 'p1_מאי': 'bank_import_2026-05-10T00:00:00Z_300_payer_x' }, paymentHistory: {}, tenants: [mkTenant] };
  t.eq('overpayer gets no balance line', S.buildBalanceLine(dOver, mkTenant, mk), '');
}

t.section('v2.14.30 — autoSendShouldRemind (skip ONLY a full payment)');
{
  const cfg = { amount: 230, manualMonth: 'מאי' };
  const mk = '2026-05';
  const tn = { id: 'p2', name: 'עמית' };
  const mk2 = (sl) => ({ config: cfg, sentLog: sl, paymentHistory: {}, tenants: [tn] });
  t.eq('nothing yet → remind', S.autoSendShouldRemind(mk2({}), tn, mk), true);
  // ⚠️ v2.14.30 — behaviour CHANGED: a `sent_` marker (manual OR a prior auto
  // reminder) no longer skips an unpaid tenant. This is the root-cause fix — a
  // manual nudge from the תשלומים tab must NOT suppress the scheduled send.
  t.eq('reminded (sent_) but UNPAID → still remind (v2.14.30)',
    S.autoSendShouldRemind(mk2({ 'p2_מאי': 'sent_2026-05-10T00:00:00Z' }), tn, mk), true);
  t.eq('full payment → skip',
    S.autoSendShouldRemind(mk2({ 'p2_מאי': 'bank_import_2026-05-10T00:00:00Z_230_payer_x' }), tn, mk), false);
  t.eq('PARTIAL payment → remind',
    S.autoSendShouldRemind(mk2({ 'p2_מאי': 'bank_import_2026-05-10T00:00:00Z_150_payer_x' }), tn, mk), true);
  t.eq('overpayment (full+credit) → skip',
    S.autoSendShouldRemind(mk2({ 'p2_מאי': 'bank_import_2026-05-10T00:00:00Z_300_payer_x' }), tn, mk), false);
  // Combined real-world case: operator reminded manually, tenant then paid in full
  // → must skip (the payment, not the reminder, is what stops the auto-send).
  t.eq('manually reminded THEN paid in full → skip',
    S.autoSendShouldRemind(mk2({ 'p2_מאי': 'manual_paid_2026-05-12T00:00:00Z_amount_230' }), tn, mk), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.31 — collection suspension (השהיית גבייה): exempt tenants/accounts
// ════════════════════════════════════════════════════════════════
// Design: 1A boolean flag · 2C per-entity (main tenant.suspended, per-account
// acc.suspended, independent) · 3A prior debt kept, only forward accrual frozen
// · 4A a distinct 'exempt' status. Runs the REAL close functions + real
// autoSendShouldRemind (no re-implementation).
t.section('v2.14.31 — suspension: main account no accrual on close (3A)');
{
  const { loadCloseMonth } = require('./test-lib');
  // Two tenants, neither paid מאי. One suspended, one not. Close 2026-05 on Jun 1.
  const mkBld = () => ({
    config: { amount: 300, manualMonth: 'מאי' },
    sentLog: {}, paymentHistory: {}, closedMonths: [],
    tenants: [
      { id: 'a', name: 'רגיל',  openingDebt: 0 },
      { id: 'b', name: 'מושהה', openingDebt: 100, suspended: true }
    ]
  });
  const bld = mkBld();
  const h = loadCloseMonth(bld, new Date('2026-06-01T06:00:00Z'));
  h.runForBuilding(bld, '2026-05', 'מאי');
  const norm = bld.tenants.find(x => x.id === 'a');
  const susp = bld.tenants.find(x => x.id === 'b');
  t.eq('normal tenant accrued the month (0→300)', norm.openingDebt, 300);
  t.eq('suspended tenant did NOT accrue (openingDebt unchanged)', susp.openingDebt, 100);
}

t.section('v2.14.31 — suspension: extra account no accrual on close (2C+3A)');
{
  const loadCloseExtra = require('./test-lib').loadCloseExtra;
  const closeExtra = loadCloseExtra();
  // One tenant, two extra accounts, neither paid. Account #1 suspended.
  const d = { paymentHistory: {} };
  const tenant = { id: 't', name: 'דייר', extraAccounts: [
    { id: 'ins', label: 'ביטוח', amount: 200, openingDebt: 50, suspended: true },
    { id: 'ele', label: 'חשמל',  amount: 80,  openingDebt: 0 }
  ] };
  const closed = closeExtra(d, tenant, '2026-05');
  const ins = tenant.extraAccounts.find(a => a.id === 'ins');
  const ele = tenant.extraAccounts.find(a => a.id === 'ele');
  t.eq('suspended account did NOT accrue (50 unchanged)', ins.openingDebt, 50);
  t.eq('active account DID accrue (0→80)', ele.openingDebt, 80);
  t.eq('only the non-suspended account counted as closed', closed, 1);
}

t.section('v2.14.31 — suspension: autoSend respects per-account rule (2C)');
{
  const cfg = { amount: 230, manualMonth: 'מאי' };
  const mk = '2026-05';
  // Suspended MAIN, but has an ACTIVE unpaid extra → still remind (for the extra).
  const tnExtra = { id: 's1', name: 'מושהה+ביטוח', suspended: true,
    extraAccounts: [{ id: 'ins', label: 'ביטוח', amount: 200, active: true }] };
  t.eq('suspended main + unpaid active extra → remind',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnExtra] }, tnExtra, mk), true);
  // Suspended MAIN, extra also suspended → nothing to send.
  const tnBoth = { id: 's2', name: 'הכל מושהה', suspended: true,
    extraAccounts: [{ id: 'ins', label: 'ביטוח', amount: 200, active: true, suspended: true }] };
  t.eq('suspended main + suspended extra → skip',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnBoth] }, tnBoth, mk), false);
  // Suspended MAIN, extra already paid → nothing to send.
  const tnPaid = { id: 's3', name: 'מושהה+שולם', suspended: true,
    extraAccounts: [{ id: 'ins', label: 'ביטוח', amount: 200, active: true }] };
  t.eq('suspended main + extra paid → skip',
    S.autoSendShouldRemind({ config: cfg,
      sentLog: { 's3__acc__ins_מאי': 'manual_paid_2026-05-10T00:00:00Z_amount_200' },
      paymentHistory: {}, tenants: [tnPaid] }, tnPaid, mk), false);
  // Suspended MAIN, no extras at all → skip.
  const tnNone = { id: 's4', name: 'מושהה בלבד', suspended: true, extraAccounts: [] };
  t.eq('suspended main + no extras → skip',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnNone] }, tnNone, mk), false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.36 — credit-in-advance gate in autoSendShouldRemind (design B+1)
// ════════════════════════════════════════════════════════════════
// A tenant who paid several months ahead has NO sentLog entry for the current
// month (nothing landed this month), yet owes nothing — the charge is covered by
// banked credit (negative openingDebt). The pre-v2.14.36 `!val → remind` rule
// nagged them. The gate consults getCreditBalance (authoritative) and suppresses
// the MAIN reminder when credit ≥ the month charge; an unpaid ACTIVE extra is
// still its own reason to remind (per-account, symmetric with the suspended rule).
// Runs the REAL autoSendShouldRemind + REAL getCreditBalance — no re-implementation.
t.section('v2.14.36 — autoSend: credit-in-advance suppresses the reminder');
{
  const cfg = { amount: 300, manualMonth: 'יולי' };
  const mk  = '2026-07';
  // Banked credit of 600 (paid 2 months ahead) → openingDebt -600, no sentLog this
  // month. getCreditBalance = 600 ≥ 300 month charge → MAIN covered → skip.
  const tnCredit = { id: 'c1', name: 'שילם מראש', openingDebt: -600 };
  t.eq('credit 600 ≥ charge 300, no sentLog → SKIP (was the bug)',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnCredit] }, tnCredit, mk), false);
  // Exactly one month of credit (300) → still covers this month → skip.
  const tnExact = { id: 'c2', name: 'קרדיט מדויק', openingDebt: -300 };
  t.eq('credit 300 == charge 300 → SKIP',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnExact] }, tnExact, mk), false);
  // Credit smaller than the month charge (partial credit) → NOT covered → remind.
  const tnShort = { id: 'c3', name: 'קרדיט חלקי', openingDebt: -100 };
  t.eq('credit 100 < charge 300 → REMIND (other direction)',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnShort] }, tnShort, mk), true);
  // No credit at all, no sentLog → the ordinary unpaid case → remind (unchanged).
  const tnPlain = { id: 'c4', name: 'רגיל חייב', openingDebt: 0 };
  t.eq('no credit, no sentLog → REMIND (unchanged baseline)',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnPlain] }, tnPlain, mk), true);
  // main==extra: credit covers the MAIN charge, but an ACTIVE extra is unpaid this
  // month → still remind (the body will carry only the extra line downstream).
  const tnCredExtra = { id: 'c5', name: 'קרדיט + חשמל חייב', openingDebt: -600,
    extraAccounts: [{ id: 'ele', label: 'חשמל', amount: 80, active: true }] };
  t.eq('credit covers main BUT active extra unpaid → REMIND (per-account)',
    S.autoSendShouldRemind({ config: cfg, sentLog: {}, paymentHistory: {}, tenants: [tnCredExtra] }, tnCredExtra, mk), true);
  // Same, but the extra is already paid → nothing owed anywhere → skip.
  const tnCredExtraPaid = { id: 'c6', name: 'קרדיט + חשמל שולם', openingDebt: -600,
    extraAccounts: [{ id: 'ele', label: 'חשמל', amount: 80, active: true }] };
  t.eq('credit covers main AND extra paid → SKIP',
    S.autoSendShouldRemind({ config: cfg,
      sentLog: { 'c6__acc__ele_יולי': 'manual_paid_2026-07-03T00:00:00Z_amount_80' },
      paymentHistory: {}, tenants: [tnCredExtraPaid] }, tnCredExtraPaid, mk), false);
  // A real PARTIAL payment this month (val present) must NOT be swallowed by the
  // credit gate — the gate only touches the no-sentLog case. Partial → remind.
  const tnPartial = { id: 'c7', name: 'קרדיט אבל שילם חלקית החודש', openingDebt: -600 };
  t.eq('partial payment this month still REMINDS (gate is no-sentLog only)',
    S.autoSendShouldRemind({ config: cfg,
      sentLog: { 'c7_יולי': 'bank_import_2026-07-05T00:00:00Z_100_payer_x' },
      paymentHistory: {}, tenants: [tnPartial] }, tnPartial, mk), true);
}

// ════════════════════════════════════════════════════════════════
// Stage 4 (v2.13.21) — closeMonthUnpaid accrues partial-payment shortfall
// ════════════════════════════════════════════════════════════════
// The ONLY stage that touches debt logic. Runs the REAL closeMonthUnpaid via
// loadCloseMonth (stubbed I/O), so re-removing the overpay<0 branch fails here.
const { loadCloseMonth } = require('./test-lib');

t.section('Stage 4 — closeMonthUnpaid partial-payment shortfall accrual');
{
  // Freeze "now" to 1 July 2026 → prevKey = 2026-06 (June), prevHebMonth = יוני.
  const NOW = new Date('2026-07-01T08:00:00.000Z');
  const cfg = { amount: 230 };

  // Helper: build a one-tenant building for June (prevKey), run close, return
  // the tenant + the captured save patch.
  const runClose = (tenant, sentLog) => {
    const building = { config: cfg, tenants: [tenant], paymentHistory: { [tenant.id]: [] }, sentLog: sentLog || {} };
    if (tenant._hist) building.paymentHistory[tenant.id] = tenant._hist;
    const { run, saved } = loadCloseMonth(building, NOW);
    run();
    return { tenant: building.tenants[0], saved, building };
  };

  // (a) PARTIAL payment (paid 150 / expected 230) → shortfall 80 accrues.
  {
    const tn = { id: 'p1', name: 'לימור', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 150, type: 'bank' }] };
    const { tenant } = runClose(tn, { 'p1_יוני': bank(150) });
    t.eq('partial 150/230 → openingDebt += 80', tenant.openingDebt, 80);
  }

  // (a′) The record is stamped shortfallBanked:true (double-count marker).
  {
    const tn = { id: 'p1', name: 'לימור', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 150, type: 'bank' }] };
    const { building } = runClose(tn, { 'p1_יוני': bank(150) });
    const rec = building.paymentHistory['p1'].find(r => r.month === '2026-06');
    t.eq('partial record stamped shortfallBanked:true', rec.shortfallBanked, true);
    t.eq('partial record kept paid:true (money did arrive)', rec.paid, true);
  }

  // (b) PARTIAL on top of existing debt → adds to it.
  {
    const tn = { id: 'p1', name: 'לימור', customAmount: 230, openingDebt: 100,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 200, type: 'bank' }] };
    const { tenant } = runClose(tn, { 'p1_יוני': bank(200) });
    t.eq('partial 200/230 with prior debt 100 → 130', tenant.openingDebt, 130);
  }

  // (c) FULL payment (230/230) → no accrual, no marker.
  {
    const tn = { id: 'p1', name: 'x', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 230, type: 'bank' }] };
    const { tenant, building } = runClose(tn, { 'p1_יוני': bank(230) });
    t.eq('full payment → openingDebt stays 0', tenant.openingDebt, 0);
    const rec = building.paymentHistory['p1'].find(r => r.month === '2026-06');
    t.eq('full payment → no shortfallBanked marker', !!rec.shortfallBanked, false);
  }

  // (d) OVERPAYMENT (300/230) → credit (negative openingDebt), unchanged behaviour.
  {
    const tn = { id: 'p1', name: 'x', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 300, type: 'bank' }] };
    const { tenant } = runClose(tn, { 'p1_יוני': bank(300) });
    t.eq('overpay 300/230 → openingDebt −70 (credit)', tenant.openingDebt, -70);
  }

  // (e) FROZEN expected wins over live customAmount (Column A drift guard).
  // Tenant paid 230 in June (frozen amount:230) but fee was RAISED to 350 today.
  // Shortfall must be 0 (paid full 230 of the June rate), NOT 120.
  {
    const tn = { id: 'p1', name: 'x', customAmount: 350, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 230, type: 'bank' }] };
    const { tenant } = runClose(tn, { 'p1_יוני': bank(230) });
    t.eq('frozen June rate 230 (not live 350) → no phantom shortfall', tenant.openingDebt, 0);
  }

  // (f) No record at all → full month accrues (pre-existing behaviour, unchanged).
  {
    const tn = { id: 'p1', name: 'x', customAmount: 230, openingDebt: 0, _hist: [] };
    const { tenant } = runClose(tn, {});
    t.eq('no record → full 230 accrues', tenant.openingDebt, 230);
  }
}

t.section('Stage 4 — double-count guard (banked shortfall not re-added live)');
{
  // After closeMonthUnpaid has banked June's 80 shortfall into openingDebt AND
  // stamped shortfallBanked:true, the live derivation must NOT add it again —
  // symmetric with the negative-openingDebt credit guard (getDerivedCredit).
  const cfg = { amount: 230, manualMonth: 'יולי' }; // current month = July, so June is history
  const base = tid => ({
    config: cfg,
    sentLog: { [tid + '_יוני']: bank(150) }, // June: partial 150/230 (shortfall 80)
    tenants: [{ id: tid, name: 'לימור', customAmount: 230, openingDebt: 80 }],
    paymentHistory: { [tid]: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 150, type: 'bank', shortfallBanked: true }] }
  });

  const d1 = base('p1');
  t.eq('shortfallBanked June skipped by calcShortfallFromSentLog',
    S.calcShortfallFromSentLog(d1, 'p1', { year: 2026 }).total, 0);
  // totalDebt = openingDebt(80) + historyDebt(0, record is paid) + live shortfall(0, banked) = 80
  t.eq('totalDebt = 80 (banked once, not doubled to 160)',
    S.calcTotalDebt(d1, 'p1', '2026-07'), 80);

  // Contrast: WITHOUT the banked marker (mid-month, pre-close) the live shortfall
  // DOES count — openingDebt 0, live shortfall 80 → 80. (Not doubled either way.)
  const d2 = base('p2');
  d2.tenants[0].openingDebt = 0;
  d2.paymentHistory['p2'][0].shortfallBanked = false;
  t.eq('un-banked partial counts live (pre-close)',
    S.calcShortfallFromSentLog(d2, 'p2', { year: 2026 }).total, 80);
  t.eq('totalDebt pre-close = 80 (live shortfall only)',
    S.calcTotalDebt(d2, 'p2', '2026-07'), 80);
}

// ════════════════════════════════════════════════════════════════
// bug #4 (v2.14.5) — creditBanked: phantom credit after month close
// ════════════════════════════════════════════════════════════════
// Symmetric with Stage 4's shortfallBanked. The overpay branch of
// closeMonthUnpaid banks a surplus into (negative) openingDebt; it must now
// stamp creditBanked:true so the live derivation (calcShortfallFromSentLog)
// skips that month and does not count the same surplus twice. The crux the
// v2.13.8 number-only guard could NOT solve: openingDebt can be EXACTLY 0
// both post-close (a prior debt equal to the overpay consumed the surplus) and
// pre-close (a fresh live overpayment, openingDebt untouched) — data-identical
// except for the marker.
t.section('bug #4 — closeMonthUnpaid stamps creditBanked on overpay');
{
  const NOW = new Date('2026-07-01T08:00:00.000Z'); // prev = June / יוני
  const runClose = (tenant, sentLog) => {
    const building = { config: { amount: 230 }, tenants: [tenant],
      paymentHistory: { [tenant.id]: tenant._hist || [] }, sentLog: sentLog || {} };
    const { run } = loadCloseMonth(building, NOW);
    run();
    return { tenant: building.tenants[0], building };
  };

  // (a) OVERPAY 300/230 → surplus 70 banked AND record stamped creditBanked:true.
  {
    const tn = { id: 'c1', name: 'x', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 300, type: 'bank' }] };
    const { tenant, building } = runClose(tn, { 'c1_יוני': bank(300) });
    t.eq('overpay 300/230 → openingDebt −70 (credit banked)', tenant.openingDebt, -70);
    const rec = building.paymentHistory['c1'].find(r => r.month === '2026-06');
    t.eq('overpay record stamped creditBanked:true', rec.creditBanked, true);
    t.eq('overpay record kept paid:true', rec.paid, true);
  }

  // (b) THE CRUX — prior debt exactly equal to the overpay → openingDebt lands
  // at EXACTLY 0 post-close. Number alone is ambiguous; the marker disambiguates.
  {
    const tn = { id: 'c2', name: 'x', customAmount: 230, openingDebt: 70,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 300, type: 'bank' }] };
    const { tenant, building } = runClose(tn, { 'c2_יוני': bank(300) });
    t.eq('prior debt 70 consumed by 70 surplus → openingDebt EXACTLY 0', tenant.openingDebt, 0);
    const rec = building.paymentHistory['c2'].find(r => r.month === '2026-06');
    t.eq('still stamped creditBanked even though openingDebt is 0', rec.creditBanked, true);
  }

  // (c) FULL / PARTIAL / no-record → NO creditBanked marker (only overpay stamps).
  {
    const full = { id: 'c3', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 230, type: 'bank' }] };
    const { building } = runClose(full, { 'c3_יוני': bank(230) });
    const rec = building.paymentHistory['c3'].find(r => r.month === '2026-06');
    t.eq('full payment → no creditBanked marker', !!rec.creditBanked, false);

    const part = { id: 'c4', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 150, type: 'bank' }] };
    const { building: b2 } = runClose(part, { 'c4_יוני': bank(150) });
    const rec2 = b2.paymentHistory['c4'].find(r => r.month === '2026-06');
    t.eq('partial → shortfallBanked, NOT creditBanked', !!rec2.creditBanked, false);
    t.eq('partial → shortfallBanked still set', rec2.shortfallBanked, true);
  }
}

t.section('bug #4 — no phantom credit after month close (marker skip)');
{
  const cfg = { amount: 230, manualMonth: 'יולי' }; // current month July → June is history
  // June overpay 400/230 (surplus 170) already banked by closeMonthUnpaid.
  const base = (tid, openingDebt, creditBanked) => ({
    config: cfg,
    sentLog: { [tid + '_יוני']: bank(400) },
    tenants: [{ id: tid, name: 'x', customAmount: 230, openingDebt }],
    paymentHistory: { [tid]: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 400, type: 'bank', creditBanked }] }
  });

  // POST-CLOSE, openingDebt −170 (legacy negative guard would also catch this).
  const dNeg = base('p1', -170, true);
  t.eq('credit-banked June skipped → live creditTotal 0 (marker suppresses it)',
    S.calcShortfallFromSentLog(dNeg, 'p1', { year: 2026 }).creditTotal, 0);
  // The surplus lives ONLY in the negative openingDebt now; getCreditBalance
  // surfaces it from there (−openingDebt) → 170, not 170+170.
  t.eq('getCreditBalance post-close = 170, NOT 340 (no double-count)',
    S.getCreditBalance(dNeg, 'p1'), 170);

  // THE CRUX POST-CLOSE: openingDebt EXACTLY 0 (prior debt 170 ate the surplus).
  // The number guard (<0) can't see it; only the creditBanked marker suppresses
  // the phantom. Correct credit here = 0 (surplus already spent paying the debt).
  const dZero = base('p2', 0, true);
  t.eq('CRUX: openingDebt 0 + creditBanked → NO phantom credit (0)',
    S.getCreditBalance(dZero, 'p2'), 0);
  t.eq('CRUX: openingDebt 0 + creditBanked → totalDebt 0',
    S.calcTotalDebt(dZero, 'p2', '2026-07'), 0);

  // CONTRAST — PRE-CLOSE: same openingDebt 0, same sentLog surplus, but NO marker
  // yet (closeMonthUnpaid hasn't run). The live credit MUST still show (v2.13.8
  // real-time credit). This is the case a naive `<=0` guard would have broken.
  const dLive = base('p3', 0, false);
  t.eq('pre-close live overpayment still credits 170 (real-time credit intact)',
    S.getCreditBalance(dLive, 'p3'), 170);

  // Interaction: a credit-banked June PLUS a live partial in July.
  // June credit suppressed (banked); July partial 100 short counts live.
  const dMix = {
    config: cfg,
    sentLog: { 'p4_יוני': bank(400), 'p4_יולי': bank(130) },
    tenants: [{ id: 'p4', name: 'x', customAmount: 230, openingDebt: -170 }],
    paymentHistory: { 'p4': [
      { month: '2026-06', paid: true, amount: 230, paidAmount: 400, type: 'bank', creditBanked: true },
      { month: '2026-07', paid: true, amount: 230, paidAmount: 130, type: 'bank' }
    ] }
  };
  // banked June credit skipped; July shortfall 100 live. net credit = 170 − 100 = 70.
  t.eq('banked June credit + live July shortfall → net credit 70',
    S.getCreditBalance(dMix, 'p4'), 70);
}

// ════════════════════════════════════════════════════════════════
// markUnpaid orphan cleanup (v2.13.14) — a cancelled payment must NOT
// be resurrected by closeMonthUnpaid on the 1st of the month.
// ════════════════════════════════════════════════════════════════
// The bug: markUnpaid / resetSent / delete-tenant used to delete ONLY the
// sentLog key, leaving the paid paymentHistory record behind. closeMonthUnpaid
// reads that record's paidAmount and re-derives credit/debt from the dead
// payment — the "Tami" shape (paid:true with no confirming sentLog).
// The fix: the /api/sentlog-key delete branch also strips the matching
// manual/bank record. These tests run the REAL cleanup predicate (extracted
// from the route) AND the REAL closeMonthUnpaid, so removing either fails here.
const { loadSentlogKeyDelete } = require('./test-lib');

t.section('markUnpaid cleanup — the real delete-branch predicate (v2.13.14)');
{
  const cleanup = loadSentlogKeyDelete(); // throws loudly if the fix was removed
  // June orphan (manual) removed; unrelated May bank record survives.
  const recs = [
    { month: '2026-06', paid: true, type: 'manual', amount: 230, paidAmount: 230, date: '2026-07-18' },
    { month: '2026-05', paid: true, type: 'bank',   amount: 230, paidAmount: 230, date: '2026-05-10' }
  ];
  const after = cleanup(recs, '2026-06');
  t.eq('June manual record removed on unmark', after.length, 1);
  t.eq('unrelated May record survives', after[0].month, '2026-05');

  // A wa_sent-only record for the month must NOT be touched (no payment to undo).
  const waOnly = [{ month: '2026-06', paid: false, type: 'wa_sent', date: '2026-06-05' }];
  t.eq('wa_sent record is left intact on unmark',
    cleanup(waOnly, '2026-06').length, 1);

  // A bank record for the unmarked month is removed too (same as manual).
  const bankRec = [{ month: '2026-06', paid: true, type: 'bank', amount: 230, paidAmount: 230 }];
  t.eq('bank record for the month removed on unmark',
    cleanup(bankRec, '2026-06').length, 0);
}

t.section('markUnpaid → closeMonthUnpaid — cancelled payment is NOT resurrected');
{
  const cleanup = loadSentlogKeyDelete();
  const NOW = new Date('2026-07-01T08:00:00.000Z'); // prevKey = 2026-06 (June)
  const cfg = { amount: 230 };

  // ── Scenario: tenant was marked paid for June (manual 230), then the manager
  // clicks "✕ בטל". The sentLog key is deleted AND the paymentHistory record is
  // stripped by the real cleanup. On the 1st, closeMonthUnpaid runs.
  {
    const tid = 'u1';
    // State BEFORE unmark: paid record + confirming sentLog.
    let hist = [{ month: '2026-06', paid: true, type: 'manual', amount: 230, paidAmount: 230, date: '2026-06-20' }];
    // ── Unmark: delete sentLog key (not modelled here) + run the REAL cleanup.
    hist = cleanup(hist, '2026-06');
    t.eq('after unmark: no June record left', hist.length, 0);

    // ── 1st of month: run the REAL closeMonthUnpaid with the cleaned state.
    const building = {
      config: cfg,
      tenants: [{ id: tid, name: 'דן', customAmount: 230, openingDebt: 0 }],
      paymentHistory: { [tid]: hist },
      sentLog: {} // key was deleted on unmark
    };
    const { run } = loadCloseMonth(building, NOW);
    run();
    const tenant = building.tenants[0];
    // Correct outcome: the month is treated as genuinely UNPAID (payment was
    // cancelled) → full 230 accrues. NOT a resurrected credit, NOT 0.
    t.eq('cancelled payment → June accrues as unpaid (230), no resurrection',
      tenant.openingDebt, 230);
  }

  // ── Contrast (proves the test bites): if the orphan record SURVIVES (old buggy
  // behaviour — cleanup skipped), closeMonthUnpaid reads it as paid and does NOT
  // accrue the 230. This is the resurrection the fix prevents.
  {
    const tid = 'u2';
    const building = {
      config: cfg,
      tenants: [{ id: tid, name: 'דן', customAmount: 230, openingDebt: 0 }],
      // Orphan left behind (simulating the pre-v2.13.14 bug): paid:true, no sentLog.
      paymentHistory: { [tid]: [{ month: '2026-06', paid: true, type: 'manual', amount: 230, paidAmount: 230 }] },
      sentLog: {}
    };
    const { run } = loadCloseMonth(building, NOW);
    run();
    t.eq('WITHOUT cleanup the orphan suppresses accrual (openingDebt stays 0) — the bug',
      building.tenants[0].openingDebt, 0);
  }
}

// ── hebMonthToMonthKey — year-boundary safety (v2.13.23) ──────────
// sentLog keys carry no year; the year is inferred from a reference monthKey,
// correcting for the Dec↔Jan boundary. Old "approach A" mis-yeared a December
// file imported in January. These lock the correct behaviour and prove the
// same-year (99%) path is untouched.
t.section('hebMonthToMonthKey — Dec↔Jan year boundary');
t.eq('THE FIX: December file imported in January → previous year',
  S.hebMonthToMonthKey('דצמבר', '2027-01'), '2026-12');
t.eq('November imported in January → previous year',
  S.hebMonthToMonthKey('נובמבר', '2026-01'), '2025-11');
t.eq('same-year, current month (June in July) — UNCHANGED',
  S.hebMonthToMonthKey('יוני', '2026-07'), '2026-06');
t.eq('same-year, same month (Jan in Jan) — boundary, NOT flipped',
  S.hebMonthToMonthKey('ינואר', '2026-01'), '2026-01');
t.eq('same-year, current month (July in July)',
  S.hebMonthToMonthKey('יולי', '2026-07'), '2026-07');
t.eq('same-year, several months back (Feb in December)',
  S.hebMonthToMonthKey('פברואר', '2026-12'), '2026-02');
t.eq('December imported in December (same month) — not flipped',
  S.hebMonthToMonthKey('דצמבר', '2026-12'), '2026-12');
t.eq('legacy ISO key (not a Hebrew month) → null (caller skips)',
  S.hebMonthToMonthKey('2026-04', '2026-07'), null);
t.eq('empty string → null',
  S.hebMonthToMonthKey('', '2026-07'), null);
t.eq('malformed ref monthKey → null (no silent wrong date)',
  S.hebMonthToMonthKey('יוני', 'garbage'), null);

// ── v2.14.7 — multi-month file FORWARD-STEP must NOT flip the year ─────────
// Tal's reported bug (backup 2026-07-27): a bank file whose selected reference
// month was יוני (2026-06) also contained יולי rows (v2.14.4 multi-month split).
// The old `monthNum > refMon` test filed יולי under 2025-07 instead of 2026-07.
// The fix is `monthNum - refMon > 6`: a SMALL forward step (≤6) is the same
// collection cycle (current year); only a LARGE forward gap (>6) is a real
// Dec-in-Jan year wrap. These lock the fix AND prove the wrap still works.
t.section('hebMonthToMonthKey — multi-month forward step (v2.14.7)');
t.eq('THE BUG: יולי in a יוני-referenced file → SAME year, not previous',
  S.hebMonthToMonthKey('יולי', '2026-06'), '2026-07');
t.eq('מאי in a יוני-referenced file → same year (backward step, unchanged)',
  S.hebMonthToMonthKey('מאי', '2026-06'), '2026-05');
t.eq('יוני in a יוני-referenced file → same month, same year',
  S.hebMonthToMonthKey('יוני', '2026-06'), '2026-06');
t.eq('אוגוסט (2 months forward) in a יוני file → same year',
  S.hebMonthToMonthKey('אוגוסט', '2026-06'), '2026-08');
t.eq('אוקטובר (4 months forward) in a יוני file → same year',
  S.hebMonthToMonthKey('אוקטובר', '2026-06'), '2026-10');
t.eq('boundary: exactly 6 months forward (דצמבר in a יוני file) = NOT flipped, same year',
  S.hebMonthToMonthKey('דצמבר', '2026-06'), '2026-12'); // 12-6=6, and 6 > 6 is false → same year
t.eq('נובמבר (5 forward) in a יוני file → same year',
  S.hebMonthToMonthKey('נובמבר', '2026-06'), '2026-11');
t.eq('WRAP STILL WORKS: 7 months forward flips (דצמבר in a מאי file → previous year)',
  S.hebMonthToMonthKey('דצמבר', '2026-05'), '2025-12'); // 12-5=7, 7 > 6 → previous year
t.eq('ינואר (6 back) in a יולי file → same year',
  S.hebMonthToMonthKey('ינואר', '2026-07'), '2026-01');

// ══════════════════════════════════════════════════════════════════
// v2.14.0 — חייבים חריגים (excessive debt)
// ══════════════════════════════════════════════════════════════════
// ⚠️ The load-bearing assertion here is RECONCILIATION: the itemised
// month-by-month lines shown to the tenant MUST sum to the `owed` figure the
// tenant is being chased for. A letter whose lines do not add up to its own
// total is worse than no letter. Two real gaps were caught this way during
// development: the ACTIVE month (no sentLog row yet) and openingDebt (carried
// forward, not month-attributable) were both in `owed` but absent from the list.
const exBuild = (over) => Object.assign({
  config: { amount: 230, manualMonth: '', excessDebtThreshold: 1000 },
  tenants: [], sentLog: {}, paymentHistory: {}
}, over);

t.section('חוב חריג — threshold resolution');
t.eq('unset → default 1000', S.getExcessDebtThreshold({}), 1000);
t.eq('configured value wins', S.getExcessDebtThreshold({ excessDebtThreshold: 2500 }), 2500);
t.eq('zero falls back to default', S.getExcessDebtThreshold({ excessDebtThreshold: 0 }), 1000);
t.eq('negative falls back to default', S.getExcessDebtThreshold({ excessDebtThreshold: -5 }), 1000);
t.eq('numeric string accepted', S.getExcessDebtThreshold({ excessDebtThreshold: '1500' }), 1500);

const exD1 = exBuild({
  tenants: [
    { id: 1, name: 'לימור', openingDebt: 1380, extraAccounts: [] },
    { id: 2, name: 'דנה',  openingDebt: 0,    extraAccounts: [] }
  ],
  paymentHistory: { '1': [
    { month: '2026-04', paid: false, type: 'unpaid_rollover', amount: 230 },
    { month: '2026-05', paid: false, type: 'unpaid_rollover', amount: 230 },
    { month: '2026-06', paid: false, type: 'unpaid_rollover', amount: 230 }
  ]}
});
const exR1 = S.buildExcessDebtRows(exD1);

t.section('חוב חריג — filtering by threshold');
t.eq('only the over-threshold tenant is listed', exR1.rows.length, 1);
t.eq('listed tenant is לימור', exR1.rows[0].name, 'לימור');
t.eq('לימור owed = 2300 (1380 opening + 4×230)', exR1.rows[0].owed, 2300);
t.eq('דנה (230 < 1000) excluded', !!(!exR1.rows.some(r => r.name === 'דנה')), true);

t.section('⭐ חוב חריג — itemised detail RECONCILES with the total');
const exDet1 = S.buildDebtDetail(exD1, exD1.tenants[0], '2026-07');
t.eq('months + openingDebt equal the owed figure',
  Math.round((exDet1.months.reduce((s, m) => s + m.shortfall, 0) + exDet1.openingDebt) * 100) / 100,
  exR1.rows[0].owed);
t.eq('the ACTIVE month is itemised even with no sentLog/history row', !!(exDet1.months.some(m => m.monthKey === '2026-07' && m.shortfall === 230)), true);
t.eq('openingDebt surfaced separately (not month-attributable)', exDet1.openingDebt, 1380);
t.eq('openingDebt appears in the rendered block', !!(S.buildDebtDetailBlock(exDet1).includes('1380')), true);

const exD2 = exBuild({
  // manualMonth pins July as the ACTIVE month so it lines up with the fixture's
  // July sentLog + paymentHistory. Without this the report runs on the real
  // current month (August) and — correctly — also charges the empty active
  // month, so owed would be 130+230+950. The scenario under test is a PARTIAL
  // payment in the active month, so the active month IS July.
  config: { amount: 230, manualMonth: 'יולי', excessDebtThreshold: 1000 },
  tenants: [{ id: 3, name: 'אור', openingDebt: 0,
    extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 50, active: true, openingDebt: 900 }] }],
  sentLog: { '3_יולי': 'bank_import_2026-07-05_100_payer_אור' },
  paymentHistory: {
    '3': [{ month: '2026-07', paid: true, type: 'bank', amount: 230, paidAmount: 100 }],
    '3__acc__a1': []
  }
});
const exR2 = S.buildExcessDebtRows(exD2).rows[0];

t.section('חוב חריג — partial payment + extra accounts');
t.eq('partial shortfall is 130, not the full 230', exR2.currentMonthDebt, 130);
t.eq('extras = 50 current + 900 account debt', exR2.extrasTotal, 950);
t.eq('owed = 130 + 950', exR2.owed, 1080);
t.eq('the partial month is labelled partial', !!(exR2.months.some(m => m.status === 'partial' && m.shortfall === 130)), true);
t.eq('detail reconciles with owed',
  Math.round((exR2.months.reduce((s, m) => s + m.shortfall, 0)
            + exR2.accounts.reduce((s, a) => s + a.total, 0)) * 100) / 100,
  exR2.owed);
const exBlk2 = S.buildDebtDetailBlock(exR2);
t.eq('block states how much was actually paid', !!(exBlk2.includes('שולם 100 ₪ מתוך 230 ₪')), true);
t.eq('block names the extra account', !!(exBlk2.includes('ביטוח')), true);
t.eq("block shows the account's own prior debt", !!(exBlk2.includes('900')), true);

t.section('חוב חריג — exclusions');
const exD3 = exBuild({
  tenants: [{ id: 4, name: 'שולם', openingDebt: 0, extraAccounts: [] }],
  sentLog: { '4_יולי': 'bank_import_2026-07-05_230_payer_שולם' },
  paymentHistory: { '4': [{ month: '2026-07', paid: true, type: 'bank', amount: 230, paidAmount: 230 }] }
});
t.eq('a fully-paid tenant is never listed', S.buildExcessDebtRows(exD3).rows.length, 0);

const exD4 = exBuild({
  tenants: [{ id: 5, name: 'תזכורת', openingDebt: 2000, extraAccounts: [] }],
  paymentHistory: { '5': [{ month: '2026-06', paid: false, type: 'wa_sent', amount: 230 }] }
});
t.eq('a wa_sent row is NOT itemised as a charge', !!(!S.buildExcessDebtRows(exD4).rows[0].months.some(m => m.monthKey === '2026-06')), true);

const exD5 = exBuild({
  config: { amount: 230, manualMonth: '', excessDebtThreshold: 230 },
  tenants: [{ id: 6, name: 'בדיוק', openingDebt: 0, extraAccounts: [] }]
});
t.eq('a debt exactly AT the threshold is included (>=)',
  S.buildExcessDebtRows(exD5).rows.length, 1);

t.section('חוב חריג — message composition');
const exMsg = S.buildExcessDebtMessage(exD1, exD1.tenants[0], exR1.rows[0], null, 'tid');
t.eq('{שם} replaced with the tenant name', !!(exMsg.includes('לימור')), true);
t.eq('{סה"כ_חוב} replaced with the owed figure', !!(exMsg.includes('2300')), true);
t.eq('{פירוט_חוב} replaced by the month list', !!(exMsg.includes('אפריל')), true);
t.eq('no unreplaced placeholder remains', !!(!/\{[^}]*\}/.test(exMsg)), true);
const exCustom = S.buildExcessDebtMessage(exD1, exD1.tenants[0], exR1.rows[0],
  'חוב: {סה"כ_חוב}₪', 'tid');
t.eq('a custom template overrides the default', exCustom, 'חוב: 2300₪');

t.section('v2.14.1 — openingDebt must ride on the ROW, not only in detail');
// ⚠️ Tal reported לימור's carried-forward debt missing from the on-screen list.
// buildDebtDetail computed it correctly all along, but buildExcessDebtRows did
// not copy it onto the row — so it reached the letter (buildDebtDetailBlock)
// and NOT the modal. The row-level RECONCILIATION below is what makes that
// class of omission impossible to ship again.
const exD6 = exBuild({
  config: { amount: 230, manualMonth: '', excessDebtThreshold: 100 },
  tenants: [{ id: 7, name: 'לימור', openingDebt: 1380, extraAccounts: [] }],
  paymentHistory: { '7': [{ month: '2026-04', paid: false, type: 'unpaid_rollover', amount: 230 }] }
});
const exR6 = S.buildExcessDebtRows(exD6).rows[0];
t.eq('the row exposes openingDebt', exR6.openingDebt, 1380);
t.eq('⭐ ROW-level reconciliation: months + accounts + openingDebt === owed',
  Math.round((exR6.months.reduce((s, m) => s + m.shortfall, 0)
            + exR6.accounts.reduce((s, a) => s + a.total, 0)
            + exR6.openingDebt) * 100) / 100,
  exR6.owed);
t.eq('a tenant with no carried debt reports 0, not undefined',
  S.buildExcessDebtRows(exBuild({
    config: { amount: 230, manualMonth: '', excessDebtThreshold: 100 },
    tenants: [{ id: 8, name: 'נקי', openingDebt: 0, extraAccounts: [] }]
  })).rows[0].openingDebt, 0);
t.eq('the letter names it the same as the screen',
  S.buildDebtDetailBlock(S.buildDebtDetail(exD6, exD6.tenants[0], '2026-07'))
    .includes('חוב התחלתי / פתוח'), true);

// ⚠️ REGRESSION (v2.14.1) — the LETTER route rebuilt a PARTIAL detail object
// ({months, accounts} only), dropping openingDebt, so the message read
// "סה״כ 1610 ₪" above lines totalling 230 ₪. The helper tests above passed
// because they call buildDebtDetailBlock directly and never saw that literal.
// This asserts the END-TO-END message, which is what the tenant receives.
const exMsg6 = S.buildExcessDebtMessage(exD6, exD6.tenants[0], exR6, null, 'tid');
t.eq('⭐ the composed MESSAGE itemises openingDebt (not just the helper)',
  exMsg6.includes('חוב התחלתי / פתוח') && exMsg6.includes('1380'), true);
{
  // every ₪ figure in the body must add up to the stated total
  const lineSum = (exMsg6.match(/\*(\d+(?:\.\d+)?) ₪\*/g) || [])
    .map(s => parseFloat(s.replace(/[^\d.]/g, '')))
    .slice(1)                       // [0] is the headline total itself
    .reduce((a, b) => a + b, 0);
  t.eq('⭐ MESSAGE reconciles: itemised lines sum to the stated total',
    lineSum, exR6.owed);
}

// ════════════════════════════════════════════════════════════════
// v2.14.8 — closeMonthUnpaid IDEMPOTENCY GUARD (closedMonths marker)
// ════════════════════════════════════════════════════════════════
// The old note claimed closeMonthUnpaid was idempotent so a manual button could
// "call it AS-IS". That was FALSE — a second run on the SAME previous month
// double-accrued. These tests prove: (1) a FIRST run accrues exactly once (the
// existing behaviour), and (2) a SECOND run on the same month is a NO-OP for
// ALL FIVE branches. loadCloseMonth returns the SAME building on every
// loadTenantData() call, so calling run() twice simulates a double-click / a
// cron firing twice after a Railway redeploy on the 1st.
t.section('v2.14.8 — closeMonthUnpaid double-run is a NO-OP (all 5 branches)');
{
  const NOW = new Date('2026-07-01T08:00:00.000Z'); // prevKey 2026-06, prevHeb יוני
  const cfg = { amount: 230 };

  // Build a one-tenant building, run close TWICE, return openingDebt after each.
  const runTwice = (tenant, sentLog) => {
    const building = { config: cfg, tenants: [tenant], paymentHistory: { [tenant.id]: [] }, sentLog: sentLog || {} };
    if (tenant._hist) building.paymentHistory[tenant.id] = tenant._hist;
    const { run } = loadCloseMonth(building, NOW);
    run();
    const after1 = building.tenants[0].openingDebt;
    run(); // ← the double-run that used to double-accrue
    const after2 = building.tenants[0].openingDebt;
    return { after1, after2, building };
  };

  // Branch 1 — unpaid, NO record (the "no paymentHistory record" path).
  {
    const tn = { id: 'u1', name: 'א', customAmount: 300, openingDebt: 0 };
    const { after1, after2 } = runTwice(tn, {});
    t.eq('unpaid-no-record: 1st run accrues 300', after1, 300);
    t.eq('unpaid-no-record: 2nd run NO-OP (still 300, not 600)', after2, 300);
  }

  // Branch 2 — unpaid, WITH a paid:false record.
  {
    const tn = { id: 'u2', name: 'ב', customAmount: 300, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: false, amount: 300 }] };
    const { after1, after2 } = runTwice(tn, {});
    t.eq('unpaid-with-record: 1st run accrues 300', after1, 300);
    t.eq('unpaid-with-record: 2nd run NO-OP (still 300, not 600)', after2, 300);
  }

  // Branch 3 — partial payment (shortfall accrual).
  {
    const tn = { id: 'p1', name: 'ג', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 150, type: 'bank' }] };
    const { after1, after2 } = runTwice(tn, { 'p1_יוני': bank(150) });
    t.eq('partial: 1st run accrues 80 shortfall', after1, 80);
    t.eq('partial: 2nd run NO-OP (still 80, not 160)', after2, 80);
  }

  // Branch 4 — overpay (credit banked into negative openingDebt).
  {
    const tn = { id: 'o1', name: 'ד', customAmount: 230, openingDebt: 0,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 400, type: 'bank' }] };
    const { after1, after2 } = runTwice(tn, { 'o1_יוני': bank(400) });
    t.eq('overpay: 1st run banks −170 credit', after1, -170);
    t.eq('overpay: 2nd run NO-OP (still −170, not −340)', after2, -170);
  }

  // Branch 5 — full payment (no accrual either way, but marker still set).
  {
    const tn = { id: 'f1', name: 'ה', customAmount: 230, openingDebt: 50,
      _hist: [{ month: '2026-06', paid: true, amount: 230, paidAmount: 230, type: 'bank' }] };
    const { after1, after2, building } = runTwice(tn, { 'f1_יוני': bank(230) });
    t.eq('full-pay: 1st run leaves openingDebt untouched (50)', after1, 50);
    t.eq('full-pay: 2nd run NO-OP (still 50)', after2, 50);
    t.eq('full-pay: month marked closed even with no accrual',
      (building.closedMonths || []).includes('2026-06'), true);
  }
}

// The marker is written to the SAVE patch (so it persists to disk, not just memory).
t.section('v2.14.8 — closedMonths persisted in the save patch');
{
  const NOW = new Date('2026-07-01T08:00:00.000Z');
  const building = { config: { amount: 300 }, tenants: [{ id: 'x', name: 'ז', customAmount: 300, openingDebt: 0 }],
    paymentHistory: { x: [] }, sentLog: {} };
  const { run, saved } = loadCloseMonth(building, NOW);
  run();
  const patch = saved.find(s => s.patch && s.patch.closedMonths);
  t.eq('save patch includes closedMonths', !!patch, true);
  t.eq('save patch closedMonths contains 2026-06',
    !!patch && patch.patch.closedMonths.includes('2026-06'), true);
}

// MUTATION-VERIFY the guard: with the guard REMOVED, the double-run test above
// WOULD fail (double accrual). We prove that here by extracting the helper,
// stripping the guard line, and confirming the second run then doubles.
t.section('v2.14.8 — mutation check: removing the guard re-breaks double-run');
{
  const { readSource, extractFunctions, runInSandbox } = require('./test-lib');
  const src = readSource('server.js');
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  let code = months + '\n'
    + extractFunctions(src, ['closeMonthUnpaidForBuilding']);
  // Strip BOTH the early-return NO-OP and the marker push → back to non-idempotent.
  code = code.replace('if (d.closedMonths.includes(prevKey)) return { changed: false, closed: 0 };', '/* guard removed */');
  code += '\nmodule.exports={closeMonthUnpaidForBuilding};';
  const mod = runInSandbox(code, {});
  const d = { config: { amount: 300 }, tenants: [{ id: 'm', name: 'ח', customAmount: 300, openingDebt: 0 }],
    paymentHistory: { m: [] }, sentLog: {}, closedMonths: [] };
  mod.closeMonthUnpaidForBuilding(d, '2026-06', 'יוני');
  const a1 = d.tenants[0].openingDebt;
  mod.closeMonthUnpaidForBuilding(d, '2026-06', 'יוני');
  const a2 = d.tenants[0].openingDebt;
  t.eq('mutation: guard-removed 1st run = 300', a1, 300);
  t.eq('mutation: guard-removed 2nd run DOUBLES to 600 (proves guard is load-bearing)', a2, 600);
}

// ════════════════════════════════════════════════════════════════
// v2.14.8 — EXTRA ACCOUNTS idempotency (closedMonthsExtra marker)
// ════════════════════════════════════════════════════════════════
// Locked principle: what's true for the main account is true for extra accounts.
// closeExtraAccountsForBuilding must ALSO be double-run safe, via its OWN
// separate marker (closedMonthsExtra), so the two independent passes don't
// collide.
t.section('v2.14.8 — extra-accounts double-run is a NO-OP');
{
  const { readSource, extractFunctions, runInSandbox } = require('./test-lib');
  const src = readSource('server.js');
  const code = extractFunctions(src, ['closeExtraAccountsForBuilding', 'closeExtraAccountsUnpaid'].concat(require('./test-lib').EXTRA_AMOUNT_FNS))
    + '\nmodule.exports={closeExtraAccountsForBuilding};';
  const mod = runInSandbox(code, {});

  // One tenant with one monthly extra account, no payment record → unpaid accrues.
  const mkBuilding = () => ({
    tenants: [{ id: 't1', name: 'דייר', extraAccounts: [
      { id: 'a1', amount: 120, frequency: 'monthly', openingDebt: 0 }
    ] }],
    paymentHistory: {}
  });

  const d = mkBuilding();
  const r1 = mod.closeExtraAccountsForBuilding(d, '2026-06');
  const acc1 = d.tenants[0].extraAccounts[0].openingDebt;
  const r2 = mod.closeExtraAccountsForBuilding(d, '2026-06');
  const acc2 = d.tenants[0].extraAccounts[0].openingDebt;
  t.eq('extra: 1st run accrues 120 to account openingDebt', acc1, 120);
  t.eq('extra: 2nd run NO-OP (still 120, not 240)', acc2, 120);
  t.eq('extra: 2nd run reports changed:false', r2.changed, false);
  t.eq('extra: closedMonthsExtra marker set', (d.closedMonthsExtra || []).includes('2026-06'), true);

  // The extra marker is INDEPENDENT of the main marker — closing extra must not
  // be blocked by main already being closed, and vice-versa.
  const d2 = mkBuilding();
  d2.closedMonths = ['2026-06']; // main already closed…
  const r = mod.closeExtraAccountsForBuilding(d2, '2026-06');
  t.eq('extra: main closedMonths does NOT block extra close', r.closed, 1);
  t.eq('extra: extra still accrues when only main was closed',
    d2.tenants[0].extraAccounts[0].openingDebt, 120);
}

// ════════════════════════════════════════════════════════════════
// v2.14.9 — the "₪288 bug": new-tenant tariff must open retroactively
// ════════════════════════════════════════════════════════════════
// ROOT CAUSE (proven on Tal's real backup): when a tenant is CREATED via
// POST /api/data with a customAmount ≠ the building default, the tenant-tariff
// maintenance branch opened the personal interval at `today`. Importing a bank
// payment for a PAST month then found no personal rate for that month, fell
// through to the building default (288), froze the WRONG expected amount into
// paymentHistory.amount, and month-close accrued a phantom shortfall — every
// tenant collapsing to exactly openingDebt = config.amount (288).
//
// FIX (server.js ~1761): new-tenant interval opens at '2000-01-01' (matching
// seedTariffsIfMissing), so the fee applies to historical months too. An
// EXISTING tenant's fee CHANGE still opens at `today` (forward-only) — a
// different, correct rule that this fix must NOT disturb.
t.section('v2.14.9 — ₪288 bug: new-tenant tariff resolves for past months');
{
  const dflt = [{ rate: 288, startDate: '2000-01-01', endDate: null }];

  // THE BUG: interval opened at "today" → a past month falls to the 288 default.
  const buggy = S.closeAndOpenInterval([], 217, '2026-07-25');
  const tBuggy = { personalTariffs: buggy };
  t.eq('bug repro: today-dated interval → May resolves to WRONG 288',
    S.resolveTariffRate(tBuggy, dflt, '2026-05', 217), 288);
  t.eq('bug repro: today-dated interval → June resolves to WRONG 288',
    S.resolveTariffRate(tBuggy, dflt, '2026-06', 217), 288);

  // THE FIX: interval opened at 2000-01-01 → every month resolves to 217.
  const fixed = S.closeAndOpenInterval([], 217, '2000-01-01');
  const tFixed = { personalTariffs: fixed };
  t.eq('fix: interval opens at 2000-01-01', fixed[0].startDate, '2000-01-01');
  t.eq('fix: May resolves to correct 217',  S.resolveTariffRate(tFixed, dflt, '2026-05', 217), 217);
  t.eq('fix: June resolves to correct 217', S.resolveTariffRate(tFixed, dflt, '2026-06', 217), 217);
  t.eq('fix: July resolves to correct 217', S.resolveTariffRate(tFixed, dflt, '2026-07', 217), 217);
}

t.section('v2.14.9 — future fee CHANGE on an existing tenant still forward-only');
{
  const dflt = [{ rate: 288, startDate: '2000-01-01', endDate: null }];
  // Tenant created today under the fix (retroactive 217), THEN 3 months later
  // (2026-10-25) the fee changes 217 → 250. Past months must keep 217; Oct+ = 250.
  let pt = S.closeAndOpenInterval([], 217, '2000-01-01');          // create (fixed path)
  pt = S.closeAndOpenInterval(pt, 250, '2026-10-25');             // existing-tenant change (today path, unchanged)
  const tn = { personalTariffs: pt };
  t.eq('past month (June) keeps OLD 217',  S.resolveTariffRate(tn, dflt, '2026-06', 217), 217);
  t.eq('month before change (Sep) keeps 217', S.resolveTariffRate(tn, dflt, '2026-09', 217), 217);
  t.eq('change month (Oct) is NEW 250',     S.resolveTariffRate(tn, dflt, '2026-10', 250), 250);
  t.eq('after change (Dec) is NEW 250',     S.resolveTariffRate(tn, dflt, '2026-12', 250), 250);
  // The retroactive interval was closed at the change date — no overlap.
  t.eq('retro interval closed at change date', pt[0].endDate, '2026-10-25');
  t.eq('new interval open-ended', pt[1].endDate, null);
}

// ════════════════════════════════════════════════════════════════
// v2.14.12 — debt-offset transparency note (additive, math unchanged)
// ════════════════════════════════════════════════════════════════
// When a month-close surplus offsets prior openingDebt, the record now carries
// a debtOffset breakdown {monthCharge, surplus, priorDebtPaid, newCredit} so
// the tenant view / WhatsApp / export can explain "X covered the month, Y
// offset prior debt". This must NOT change the accrual math — only annotate.
t.section('v2.14.12 — debtOffset note records the split without changing math');
{
  const NOW = new Date('2026-07-01T08:00:00.000Z'); // closes 2026-06
  const mk = (opening, fee, paid) => {
    const b = { config:{amount:fee}, tenants:[{id:'t1',name:'א',customAmount:fee,openingDebt:opening}],
      paymentHistory:{ t1:[{month:'2026-06',paid:true,amount:fee,paidAmount:paid,type:'bank'}] }, sentLog:{} };
    const { run } = loadCloseMonth(b, NOW); run();
    return b;
  };

  // Surplus fully absorbed by prior debt (no leftover credit): opening 1000, fee 100, paid 800.
  let b = mk(1000, 100, 800);
  let rec = b.paymentHistory.t1.find(r => r.month === '2026-06');
  t.eq('offset present', !!rec.debtOffset, true);
  t.eq('monthCharge = 100', rec.debtOffset.monthCharge, 100);
  t.eq('surplus = 700', rec.debtOffset.surplus, 700);
  t.eq('priorDebtPaid = 700 (all surplus hit debt)', rec.debtOffset.priorDebtPaid, 700);
  t.eq('newCredit = 0 (debt not fully cleared)', rec.debtOffset.newCredit, 0);
  t.eq('openingDebt after = 300 (math intact)', b.tenants[0].openingDebt, 300);

  // Surplus exceeds prior debt → leftover becomes credit: opening 478, fee 239, paid 956.
  b = mk(478, 239, 956);
  rec = b.paymentHistory.t1.find(r => r.month === '2026-06');
  t.eq('surplus = 717', rec.debtOffset.surplus, 717);
  t.eq('priorDebtPaid = 478 (capped at prior debt)', rec.debtOffset.priorDebtPaid, 478);
  t.eq('newCredit = 239 (leftover surplus)', rec.debtOffset.newCredit, 239);
  t.eq('openingDebt after = -239 (credit; math intact)', b.tenants[0].openingDebt, -239);

  // No prior debt → whole surplus is credit: opening 0, fee 217, paid 434.
  b = mk(0, 217, 434);
  rec = b.paymentHistory.t1.find(r => r.month === '2026-06');
  t.eq('no-debt: priorDebtPaid = 0', rec.debtOffset.priorDebtPaid, 0);
  t.eq('no-debt: newCredit = 217', rec.debtOffset.newCredit, 217);

  // Exact-fee payment → no surplus → NO debtOffset stamped.
  b = mk(217, 217, 217);
  rec = b.paymentHistory.t1.find(r => r.month === '2026-06');
  t.eq('exact-fee payment: no debtOffset', rec.debtOffset === undefined, true);
  t.eq('exact-fee: openingDebt unchanged (217)', b.tenants[0].openingDebt, 217);
}

t.section('v2.14.12 — buildOffsetBlock renders the {פירוט_קיזוז} placeholder');
{
  const yr = new Date().getFullYear();
  // debt paid down + leftover credit
  let d = { paymentHistory: { t1: [
    { month: yr+'-06', debtOffset: { monthCharge: 239, surplus: 717, priorDebtPaid: 478, newCredit: 239 } }
  ] } };
  let block = S.buildOffsetBlock(d, { id: 't1' });
  t.eq('block names the month charge', block.includes('*239 ₪* עבור דמי החודש'), true);
  t.eq('block names the prior-debt paydown', block.includes('*478 ₪* קוזזו מחוב קודם'), true);
  t.eq('block names the credit', block.includes('*239 ₪* נשמרו כיתרת זכות'), true);

  // no debtOffset anywhere → empty (opt-in template shows nothing)
  d = { paymentHistory: { t1: [ { month: yr+'-06', paid: true } ] } };
  t.eq('no offset → empty block', S.buildOffsetBlock(d, { id: 't1' }), '');

  // picks the MOST RECENT offset record
  d = { paymentHistory: { t1: [
    { month: yr+'-05', debtOffset: { monthCharge: 100, surplus: 50, priorDebtPaid: 50, newCredit: 0 } },
    { month: yr+'-06', debtOffset: { monthCharge: 100, surplus: 30, priorDebtPaid: 0,  newCredit: 30 } }
  ] } };
  block = S.buildOffsetBlock(d, { id: 't1' });
  t.eq('uses the latest month (June, credit 30)', block.includes('*30 ₪* נשמרו כיתרת זכות'), true);
  t.eq('does not use the older May record', block.includes('קוזזו מחוב קודם'), false);
}

t.section('v2.14.108 — {פירוט_קיזוז}: only the offset of the last closed month on (11.12 backup shape)');
{
  const off = (m, c, cr) => ({ month: m, paid: true, debtOffset: { monthCharge: c, surplus: cr, priorDebtPaid: 0, newCredit: cr } });
  // תמי: September credit 230, months closed through November → nothing (it was used up long ago)
  let d = { closedMonths: ['2026-09','2026-10','2026-11'], paymentHistory: { t9: [ off('2026-09', 230, 230), { month: '2026-11', paid: true } ] } };
  t.eq('September offset, Nov closed → empty', S.buildOffsetBlock(d, { id: 't9' }), '');
  // גיל/נורית: October credit 250 → empty
  d.paymentHistory.t8 = [ off('2026-10', 230, 250) ];
  t.eq('October offset, Nov closed → empty', S.buildOffsetBlock(d, { id: 't8' }), '');
  // offset of the last closed month → shown
  d.paymentHistory.t7 = [ off('2026-11', 250, 100) ];
  t.eq('November offset, Nov closed → shown', S.buildOffsetBlock(d, { id: 't7' }).includes('*100 ₪* נשמרו כיתרת זכות'), true);
  // offset on the open month (later than the last close) → shown
  d.paymentHistory.t6 = [ off('2026-12', 250, 50) ];
  t.eq('open-month offset → shown', S.buildOffsetBlock(d, { id: 't6' }).includes('*50 ₪*'), true);
  // no closed month at all (new building) → latest shown, as before
  t.eq('no closedMonths → latest shown', S.buildOffsetBlock({ paymentHistory: d.paymentHistory }, { id: 't9' }).includes('*230 ₪*'), true);
  // the extra-account history key never feeds this placeholder
  d.paymentHistory['t5__acc__a'] = [ off('2026-11', 750, 250) ];
  t.eq('extra-account offset does not leak into {פירוט_קיזוז}', S.buildOffsetBlock(d, { id: 't5' }), '');
}

t.section('v2.14.18 — buildPriorDebtLine renders the {שורת_חוב_קודם} placeholder');
{
  // debt > 0 → whole labelled line, with the ₪ and bold markers
  t.eq('positive debt → labelled line', S.buildPriorDebtLine(478), 'חוב קודם: *478 ₪*');
  // zero debt → EMPTY (no orphaned "חוב קודם:" heading) — the whole point
  t.eq('zero debt → empty (no dangling heading)', S.buildPriorDebtLine(0), '');
  // negative (credit) → empty, never a negative "prior debt"
  t.eq('credit (negative) → empty', S.buildPriorDebtLine(-239), '');
  // non-numeric / undefined → empty, not "NaN"
  t.eq('undefined → empty', S.buildPriorDebtLine(undefined), '');
  t.eq('null → empty', S.buildPriorDebtLine(null), '');
  // string number (defensive) → coerced
  t.eq('numeric string → coerced to line', S.buildPriorDebtLine('120'), 'חוב קודם: *120 ₪*');
  // contrast with the bare {חוב_קודם}: this line carries its own label so it
  // NEVER leaves a heading behind, whereas the bare placeholder now yields 0.
  t.eq('line is self-contained (starts with the label)', S.buildPriorDebtLine(50).startsWith('חוב קודם:'), true);
}

t.section('v2.14.19 — buildCreditLine renders the {שורת_זכות} placeholder');
{
  // credit > 0 → whole labelled line
  t.eq('positive credit → labelled line', S.buildCreditLine(120), 'יתרת זכות: *120 ₪*');
  // zero credit → EMPTY (no orphaned "יתרת זכות:" heading)
  t.eq('zero credit → empty', S.buildCreditLine(0), '');
  // negative (defensive — getCreditBalance never returns <0, but guard anyway)
  t.eq('negative → empty', S.buildCreditLine(-50), '');
  t.eq('undefined → empty', S.buildCreditLine(undefined), '');
  t.eq('null → empty', S.buildCreditLine(null), '');
  t.eq('numeric string → coerced', S.buildCreditLine('90'), 'יתרת זכות: *90 ₪*');
  t.eq('line is self-contained', S.buildCreditLine(50).startsWith('יתרת זכות:'), true);
}

t.section('v2.14.19 — debt and credit are mutually exclusive (both lines never render together)');
{
  // A tenant in DEBT: calcTotalDebt > 0, getCreditBalance === 0.
  // openingDebt 300 (arrears), no payments.
  const dDebt = { config: { amount: 230 }, sentLog: {}, paymentHistory: {},
    tenants: [{ id: 'd1', name: 'חייב', openingDebt: 300, customAmount: 230 }] };
  const debt = S.calcTotalDebt(dDebt, 'd1', '2026-05');
  const creditWhenDebt = S.getCreditBalance(dDebt, 'd1');
  t.eq('debtor: debt line present', S.buildPriorDebtLine(debt).length > 0, true);
  t.eq('debtor: credit line EMPTY', S.buildCreditLine(creditWhenDebt), '');

  // A tenant in CREDIT: negative openingDebt (prepaid), no unpaid history.
  const dCredit = { config: { amount: 230 }, sentLog: {}, paymentHistory: {},
    tenants: [{ id: 'c1', name: 'זכאי', openingDebt: -120, customAmount: 230 }] };
  const debt2 = S.calcTotalDebt(dCredit, 'c1', '2026-05');
  const credit2 = S.getCreditBalance(dCredit, 'c1');
  t.eq('creditor: credit line present', S.buildCreditLine(credit2), 'יתרת זכות: *120 ₪*');
  t.eq('creditor: debt line EMPTY', S.buildPriorDebtLine(debt2), '');
}

// ════════════════════════════════════════════════════════════════
// v2.14.23 — apt-note→apartment matching (AGENT path, analyzeBankRowsServer)
// Runs the REAL server analyzer end-to-end. Priority-0: a bank note naming an
// apartment routes the row to the tenant whose aptNumber matches, BEFORE the
// ambiguous full-name check. Guard: a note naming a DIFFERENT apt cannot fall
// to name/phone. Main account only — extra accounts untouched (§5).
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.23 — apt-note match (agent path, real analyzeBankRowsServer)');
  const { analyzeBankRowsServer } = require('./test-lib').loadBankAnalyzer();

  // Mapping mirrors the real Otsar file: name col 2, amount col 6, note col 10.
  const mapping = { colName:2, colAmount:6, colDate:-1, colNote:10, bankAmount:'', bankTolerance:5 };
  const hdr = ['h','h','שם','h','h','h','סכום','h','h','h','הערות'];
  const rowNote = (name, amt, note) => { const r=['','',name,'','','',String(amt),'','','','']; r[10]=note; return r; };
  const run = (rows, tenants) =>
    analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-07', { amount: 450 }, new Set());

  // Case A — the REAL RTL row from the July file: "6 וועד בית דירה".
  {
    const res = run([hdr, rowNote('וזנה ירין', 450, '6 וועד בית דירה')],
      [{ id:'T1', name:'וזנה ירין', phone:'0500000001', keywords:'', aptNumber:'6' }]);
    t.eq('A: real RTL note matches by apt', res.matched.length, 1);
    t.eq('A: match type is apt', res.matched[0] && res.matched[0].matchType, 'apt');
  }

  // Case C — two same-named owners (apt 6 / apt 7); note says "דירה 7" → T7 wins.
  {
    const res = run([hdr, rowNote('משה כהן', 450, 'דירה 7')], [
      { id:'T6', name:'משה כהן', phone:'0500000006', keywords:'', aptNumber:'6' },
      { id:'T7', name:'משה כהן', phone:'0500000007', keywords:'', aptNumber:'7' }
    ]);
    t.eq('C: exactly one match', res.matched.length, 1);
    t.eq('C: routed to the apt-7 owner (not first-iterated apt-6)',
      res.matched[0] && res.matched[0].tenantId, 'T7');
    t.eq('C: apt-6 owner correctly excluded',
      res.unmatched.some(u => u.tenantId === 'T6'), true);
  }

  // Case D — REGRESSION: no aptNumber anywhere → name-match, unchanged behavior.
  {
    const res = run([hdr, rowNote('משה כהן', 450, 'דירה 7')],
      [{ id:'T7', name:'משה כהן', phone:'0500000007', keywords:'' }]);
    t.eq('D: no aptNumber → falls to name-match', res.matched[0] && res.matched[0].matchType, 'name');
  }

  // Case E — REGRESSION: note has NO apartment → keyword still works as before.
  {
    const res = run([hdr, rowNote('כהן ביטוח', 450, 'ועד בית יולי')],
      [{ id:'T8', name:'משה כהן', phone:'0500000008', keywords:'כהן ביטוח', aptNumber:'8' }]);
    t.eq('E: note without apt → keyword match unaffected',
      res.matched[0] && res.matched[0].matchType, 'keyword');
  }

  // Case F — REGRESSION (the wrong-apt case Tal flagged): a single tenant with
  // aptNumber=6 whose note MISTYPES "דירה 7" — but NO tenant owns apt 7. The
  // guard must NOT block; the tenant is still found by keyword/name. This is the
  // difference between "note names another owner's apt" (block) and "note names
  // an apt nobody owns" (payer typo → don't block).
  {
    const res = run([hdr, rowNote('משה כהן', 450, 'דירה 7')],
      [{ id:'T9', name:'משה כהן', phone:'0521234567', keywords:'כהן מ', aptNumber:'6' }]);
    t.eq('F: wrong apt nobody owns → still matched (not blocked)', res.matched.length, 1);
    t.eq('F: falls back to name/keyword, not apt',
      res.matched[0] && res.matched[0].matchType !== 'apt', true);
    t.eq('F: not left unmatched', res.unmatched.length, 0);
  }

  // ── v2.14.24 REGRESSION (real Otsar file, 2026-08) ────────────────
  // Bug reported by Tal: Vazana paid 230 with note "8 וועד דירה" — he meant
  // MONTH 8 (August), not apartment 8. The extractor pulled apartment "8", and
  // Gil (aptNumber 8) was handed Vazana's row on TOP of his own → ×2 / 460.
  // Fix: apt-note is a TIE-BREAKER only — it may route a row to a tenant ONLY
  // when that tenant also matches the row by keyword/phone/name. A misleading
  // number in someone else's note can no longer steal an unrelated row.
  {
    // Two real rows, both 230. Gil's own row (name "זמיר נורית וזמיר") and
    // Vazana's row (name "וזנה ירין", note "8 וועד דירה").
    const rows = [
      hdr,
      rowNote('זמיר נורית וזמיר', 230, ' '),
      rowNote('וזנה ירין',        230, '8 וועד דירה')
    ];
    const tenants = [
      { id:'GIL',  name:'גיל זמיר',  phone:'054313223', keywords:'זמיר, נורית, וזמיר, גיל', aptNumber:'8' },
      { id:'VAZ',  name:'ירין וזנה', phone:'0500000009', keywords:'וזנה, ירין',            aptNumber:'' }
    ];
    const res = analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-08', { amount: 230 }, new Set());
    const gil = res.matched.find(m => m.tenantId === 'GIL');
    const vaz = res.matched.find(m => m.tenantId === 'VAZ');
    t.eq('G: Gil total is 230, not 460 (no stolen row)', gil && gil.amount, 230);
    t.eq('G: Gil NOT matched by apt (name/keyword basis)', gil && gil.matchType !== 'apt', true);
    t.eq('G: Vazana matched on her own row (guard did not block)', vaz && vaz.amount, 230);
    t.eq('G: exactly two tenants matched', res.matched.length, 2);
    t.eq('G: nobody left unmatched', res.unmatched.length, 0);
  }
}

// ════════════════════════════════════════════════════════════════════════
// v2.14.38 — lump-sum single-row split across months (the Randi/apt-3 bug)
// A tenant who falls behind and pays ONE transfer covering several months
// (460=2×230, note "יולי אוגוסט") used to land wholly on the row's date-month
// as a phantom overpayment. analyzeBankRowsServer now fans it out per month.
// Mutation targets: removing the split → the FIRST test (two months) fails;
// ignoring isPaid → the "skip already-paid month" test fails.
// ════════════════════════════════════════════════════════════════════════
{
  const { loadBankAnalyzer } = require('./test-lib');
  const B = loadBankAnalyzer();
  const dft = [{ rate: 230, startDate: '2000-01-01', endDate: null }];
  // v2.14.72: the split may only fill OPEN months (after the last closed month). These
  // cases model "May was the last close → June/July/August are open and unpaid" —
  // explicit, so they no longer depend on the clock (with NO close at all, the wall is
  // the month before today's active month: see the v2.14.72 wall section below).
  const OPEN_SINCE_MAY = ['2026-05'];
  const tOf = () => ([{ id: 'R', name: 'מירי', phone: '0527247713', keywords: 'סיגולים, מירי', aptNumber: '3', customAmount: null }]);
  const amtOf = (sl, heb) => parseFloat(String(sl['R_' + heb]).match(/bank_import_[^_]+_([\d.]+)_/)[1]);

  t.section('v2.14.38 — lump-sum split: note names the months');
  {
    const rows = [['שם','סכום','תאריך','הערה'], ['סיגולים מירי','460','07/08/2026','ועד הבית יולי אוגוסט']];
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
    const r = B.analyzeBankRowsServer(rows, mapping, tOf(), {}, '2026-08', { amount: 230 }, new Set(), {}, dft, OPEN_SINCE_MAY);
    t.eq('split into TWO months', r.matched[0].monthsSplit, 2);
    t.eq('July key written = 230', amtOf(r.newSentLog, 'יולי'), 230);
    t.eq('August key written = 230 (NOT 460)', amtOf(r.newSentLog, 'אוגוסט'), 230);
    t.eq('splitMonths reported', JSON.stringify(r.matched[0].splitMonths), JSON.stringify(['2026-07','2026-08']));
  }

  t.section('v2.14.38 — lump-sum split: no note, backfill unpaid priors');
  {
    const rows = [['שם','סכום','תאריך','הערה'], ['סיגולים מירי','690','07/08/2026','']];
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
    const r = B.analyzeBankRowsServer(rows, mapping, tOf(), {}, '2026-08', { amount: 230 }, new Set(), {}, dft, OPEN_SINCE_MAY);
    t.eq('x3 → three months', r.matched[0].monthsSplit, 3);
    t.eq('June=230', amtOf(r.newSentLog, 'יוני'), 230);
    t.eq('July=230', amtOf(r.newSentLog, 'יולי'), 230);
    t.eq('August=230', amtOf(r.newSentLog, 'אוגוסט'), 230);
  }

  t.section('v2.14.38 — lump-sum split: never overwrites an already-paid month');
  {
    // July already paid (in sentLog). 460 in Aug ⇒ backfill must SKIP July and use June.
    const sl = { 'R_יולי': 'bank_import_2026-07-01T00:00:00.000Z_230_payer_x' };
    const rows = [['שם','סכום','תאריך','הערה'], ['סיגולים מירי','460','07/08/2026','']];
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
    const r = B.analyzeBankRowsServer(rows, mapping, tOf(), sl, '2026-08', { amount: 230 }, new Set(), {}, dft, OPEN_SINCE_MAY);
    t.eq('July NOT overwritten (still original)', r.newSentLog['R_יולי'], sl['R_יולי']);
    t.eq('June filled instead', amtOf(r.newSentLog, 'יוני'), 230);
    t.eq('August=230', amtOf(r.newSentLog, 'אוגוסט'), 230);
  }

  t.section('v2.14.38 — no split on exact single charge (byte-identical path)');
  {
    const rows = [['שם','סכום','תאריך','הערה'], ['סיגולים מירי','230','07/08/2026','']];
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
    const r = B.analyzeBankRowsServer(rows, mapping, tOf(), {}, '2026-08', { amount: 230 }, new Set(), {}, dft, OPEN_SINCE_MAY);
    t.eq('single charge → one month only', r.matched[0].monthsSplit, 1);
    t.eq('August=230', amtOf(r.newSentLog, 'אוגוסט'), 230);
    t.eq('no July key', r.newSentLog['R_יולי'], undefined);
  }

  // ════════════════════════════════════════════════════════════════
  // v2.14.39 — FIX 2: closed-month payment approval (reverse-accrual)
  // via the REAL /api/apply-closed-month-payment route handler.
  // ════════════════════════════════════════════════════════════════
  t.section('v2.14.39 — closed-month reverse-accrual (main account)');
  {
    const { loadApplyClosedMonth } = require('./test-lib');
    // Tenant owes 230 accrued for July (July already closed).
    const mkBuilding = () => ({
      config: { amount: 230 },
      closedMonths: ['2026-07'],
      closedMonthsExtra: [],
      tenants: [{ id: 'R', name: 'רנדי', customAmount: 230, openingDebt: 230 }],
      paymentHistory: { R: [] },
      sentLog: {}
    });

    // 1) First approval → openingDebt 230→0, record carries the receipt, sentLog set.
    const b1 = mkBuilding();
    const r1 = loadApplyClosedMonth(b1, { tenantId: 'R', month: '2026-07', scope: 'main', paidAmount: 230, payerName: 'רנדי' });
    t.eq('applied=true', r1.result && r1.result.applied, true);
    t.eq('openingDebt 230→0', b1.tenants[0].openingDebt, 0);
    t.eq('reversed 230', r1.result.reversed, 230);
    const rec1 = b1.paymentHistory.R.find(x => x.month === '2026-07');
    t.eq('record has receipt (debtOffset.reversedFrom)', !!(rec1 && rec1.debtOffset && rec1.debtOffset.reversedFrom === '2026-07'), true);
    t.eq('sentLog July set to manual_paid', !!(String(b1.sentLog['R_יולי'] || '').startsWith('manual_paid')), true);

    // 2) SECOND approval on the SAME building → NO-OP (receipt guard). openingDebt stays 0.
    const r2 = loadApplyClosedMonth(b1, { tenantId: 'R', month: '2026-07', scope: 'main', paidAmount: 230 });
    t.eq('second approval applied=false', r2.result && r2.result.applied, false);
    t.eq('second approval alreadyApplied=true', r2.result && r2.result.alreadyApplied, true);
    t.eq('openingDebt STILL 0 (no double subtract)', b1.tenants[0].openingDebt, 0);

    // 3) Month not actually closed → 409, no write.
    const b3 = mkBuilding(); b3.closedMonths = [];
    const r3 = loadApplyClosedMonth(b3, { tenantId: 'R', month: '2026-07', scope: 'main' });
    t.eq('not-closed month → status 409', r3.status, 409);
    t.eq('not-closed month → openingDebt untouched', b3.tenants[0].openingDebt, 230);
  }

  // ════════════════════════════════════════════════════════════════
  // v2.14.39a — reverse-accrual applies FULL paidAmount; excess → credit
  // (openingDebt may go negative). openingDebt values below are POST-close
  // (already accrued), matching what the live endpoint receives.
  // The 7 rows mirror the Hebrew table locked with Tal (session 22).
  // ════════════════════════════════════════════════════════════════
  t.section('v2.14.39a — full-payment reverse-accrual + excess→credit');
  {
    const { loadApplyClosedMonth } = require('./test-lib');
    const mk = (openingDebtPostClose, charge) => ({
      config: { amount: charge },
      closedMonths: ['2026-08'],
      closedMonthsExtra: [],
      tenants: [{ id: 'R', name: 'אור', customAmount: charge, openingDebt: openingDebtPostClose }],
      paymentHistory: { R: [] },
      sentLog: {}
    });
    const apply = (b, paid) => loadApplyClosedMonth(b, { tenantId: 'R', month: '2026-08', scope: 'main', paidAmount: paid, payerName: 'אור' });

    // Row 1 — no prior debt, charge 200 accrued at close (=200), paid 1000 → −800 (credit 800)
    { const b = mk(200, 200); const r = apply(b, 1000);
      t.eq('row1 openingDebt 200→−800', b.tenants[0].openingDebt, -800);
      t.eq('row1 reversed=1000 (full paid)', r.result.reversed, 1000); }

    // Row 2 — prior debt 300 + charge 200 = 500 post-close, paid 1000 → −500 (credit 500)
    { const b = mk(500, 200); const r = apply(b, 1000);
      t.eq('row2 openingDebt 500→−500', b.tenants[0].openingDebt, -500); }

    // Row 3 — prior debt 900 + charge 200 = 1100 post-close, paid 1000 → 100 (debt 100, no credit)
    { const b = mk(1100, 200); const r = apply(b, 1000);
      t.eq('row3 openingDebt 1100→100 (debt remains)', b.tenants[0].openingDebt, 100); }

    // Row 4 — no prior debt, charge 200 (=200 post-close), paid exactly 200 → 0
    { const b = mk(200, 200); apply(b, 200);
      t.eq('row4 exact payment → openingDebt 0', b.tenants[0].openingDebt, 0); }

    // Row 5 — prior debt 500 + charge 200 = 700 post-close, paid only 200 → 500 remains
    { const b = mk(700, 200); apply(b, 200);
      t.eq('row5 partial → openingDebt 500 remains', b.tenants[0].openingDebt, 500); }

    // Row 7 — idempotency with credit: approve 1000 (→−800), re-approve → STILL −800 (not −1800)
    { const b = mk(200, 200);
      apply(b, 1000);
      t.eq('row7 first approval → −800', b.tenants[0].openingDebt, -800);
      const r2 = apply(b, 1000);
      t.eq('row7 re-approval applied=false', r2.result && r2.result.applied, false);
      t.eq('row7 credit NOT doubled (still −800)', b.tenants[0].openingDebt, -800); }

    // receipt records the FULL reversed amount (needed so a guard reads the right figure)
    { const b = mk(200, 200); apply(b, 1000);
      const rec = b.paymentHistory.R.find(x => x.month === '2026-08');
      t.eq('receipt reversedAmount = full paid (1000)', rec && rec.debtOffset && rec.debtOffset.reversedAmount, 1000); }

    // v2.14.39b — אוסנת case: member with monthly dues = 0 pays 100 → full 100 becomes
    // credit. The old `charge>0` guard wrongly blocked this (400 "דמי החודש אינם חיוביים").
    { const b = mk(0, 0); // openingDebt 0, charge 0
      const r = apply(b, 100);
      t.eq('dues=0 member: applied=true (not blocked)', r.result && r.result.applied, true);
      t.eq('dues=0 member: 100 → credit (openingDebt −100)', b.tenants[0].openingDebt, -100); }

    // guard still rejects a non-positive PAID amount
    { const b = mk(200, 200);
      const r = apply(b, 0);
      t.eq('paid=0 → rejected 400', r.status, 400); }
  }

  t.section('v2.14.39 — closed-month reverse-accrual (extra account)');
  {
    const { loadApplyClosedMonth } = require('./test-lib');
    const b = {
      config: { amount: 230 },
      closedMonths: [],
      closedMonthsExtra: ['2026-07'],
      tenants: [{ id: 'R', name: 'רנדי', extraAccounts: [{ id: 'A1', label: 'ביטוח', amount: 50, openingDebt: 50 }] }],
      paymentHistory: {},
      extraPaymentHistory: { 'R__acc__A1': [] },
      sentLog: {}
    };
    const r = loadApplyClosedMonth(b, { tenantId: 'R', month: '2026-07', scope: 'extra', accountId: 'A1' });
    t.eq('extra applied=true', r.result && r.result.applied, true);
    t.eq('extra acc.openingDebt 50→0', b.tenants[0].extraAccounts[0].openingDebt, 0);
    // v2.14.78 (1ה, ו6-A): the record lives in paymentHistory (the store every reader uses), not d.extraPaymentHistory.
    const rec = (b.paymentHistory['R__acc__A1'] || []).find(x => x.month === '2026-07');
    t.eq('extra record has receipt', !!(rec && rec.debtOffset && rec.debtOffset.reversedFrom === '2026-07'), true);
    t.eq('extra sentLog key set', !!(String(b.sentLog['R__acc__A1_יולי'] || '').startsWith('manual_paid')), true);
    // idempotency on extra too
    const r2 = loadApplyClosedMonth(b, { tenantId: 'R', month: '2026-07', scope: 'extra', accountId: 'A1' });
    t.eq('extra second approval no-op', r2.result && r2.result.applied, false);
    t.eq('extra openingDebt still 0', b.tenants[0].extraAccounts[0].openingDebt, 0);
  }

  t.section('v2.14.39 — agent import queues closed-month hits, never reverse-accrues');
  {
    const { loadBankAnalyzer } = require('./test-lib');
    const B2 = loadBankAnalyzer();
    const dft = {};
    // July closed; a 230 payment dated in July arrives via the agent analyzer.
    const rows = [['שם','סכום','תאריך','הערה'], ['סיגולים מירי','230','15/07/2026','']];
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
    const tenants = [{ id: 'R', name: 'מירי', phone: '0527247713', keywords: 'סיגולים, מירי', aptNumber: '3', customAmount: null }];
    const r = B2.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-07', { amount: 230 }, new Set(), {}, dft, ['2026-07'], []);
    t.eq('agent surfaces closedMonthHits', !!(Array.isArray(r.closedMonthHits) && r.closedMonthHits.length === 1), true);
    t.eq('hit month is July', r.closedMonthHits[0] && r.closedMonthHits[0].month, '2026-07');
    t.eq('hit scope main', r.closedMonthHits[0] && r.closedMonthHits[0].scope, 'main');
    t.eq('hit carries bucket-sum amount (230)', r.closedMonthHits[0] && r.closedMonthHits[0].amount, 230);
  }
}

// ── v2.14.41 (A): agent NEVER guesses ambiguous rows — queues them ──────────
{
  t.section('v2.14.41 — agent ambiguous-match (never guesses, queues instead)');
  const { loadBankAnalyzer } = require("./test-lib");
  const B = loadBankAnalyzer();
  const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: 3, colRef: -1 };

  // Two כהן, no distinguisher; a bare "כהן" row → ambiguous, must NOT be written.
  {
    const rows = [
      ['שם', 'סכום', 'תאריך', 'הערות'],
      ['כהן', '300', '10/08/2026', 'ערבות הדדית'],
    ];
    const tenants = [
      { id: 'A', name: 'כהן לוי', phone: '0500000001', keywords: 'כהן', customAmount: 300, openingDebt: 0 },
      { id: 'B', name: 'כהן כהן', phone: '0500000002', keywords: 'כהן', customAmount: 300, openingDebt: 0 },
    ];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-08', { amount: 300 }, new Set());
    t.eq('ambiguous row NOT written to sentLog (A)', r.newSentLog['A_אוגוסט'] == null, true);
    t.eq('ambiguous row NOT written to sentLog (B)', r.newSentLog['B_אוגוסט'] == null, true);
    t.eq('agent surfaces ambiguousMatchHits', Array.isArray(r.ambiguousMatchHits) && r.ambiguousMatchHits.length === 1, true);
    t.eq('hit lists both candidates', r.ambiguousMatchHits[0].candidates.length, 2);
    t.eq('no fingerprint consumed for ambiguous row', r.newFingerprints.length, 0);
  }

  // Clear full-name win → NOT ambiguous, written normally.
  {
    const rows = [
      ['שם', 'סכום', 'תאריך', 'הערות'],
      ['נועה ברקן', '230', '10/08/2026', 'ערבות הדדית'],
    ];
    const tenants = [
      { id: 'N', name: 'נועה ברקן', phone: '0500000003', keywords: 'נועה,ברקן', customAmount: 230, openingDebt: 0 },
      { id: 'O', name: 'עומר ברקן', phone: '0500000004', keywords: 'עומר,ברקן', customAmount: 230, openingDebt: 0 },
    ];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-08', { amount: 230 }, new Set());
    t.eq('clear winner written (נועה)', String(r.newSentLog['N_אוגוסט'] || '').startsWith('bank_import'), true);
    t.eq('other candidate NOT written (עומר)', r.newSentLog['O_אוגוסט'] == null, true);
    t.eq('no ambiguous hit for clear full-name', (r.ambiguousMatchHits || []).length, 0);
  }

  // Two identical "כהן 150" rows → BOTH queued as separate ambiguous hits (no swallow).
  {
    const rows = [
      ['שם', 'סכום', 'תאריך', 'הערות'],
      ['כהן', '150', '10/08/2026', 'זיכוי'],
      ['כהן', '150', '09/08/2026', 'זיכוי'],
    ];
    const tenants = [
      { id: 'A', name: 'כהן לוי', phone: '0500000001', keywords: 'כהן', customAmount: 150, openingDebt: 0 },
      { id: 'B', name: 'כהן כהן', phone: '0500000002', keywords: 'כהן', customAmount: 150, openingDebt: 0 },
    ];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-08', { amount: 150 }, new Set());
    t.eq('two identical ambiguous rows both queued (no swallow)', (r.ambiguousMatchHits || []).length, 2);
    t.eq('neither written', r.newSentLog['A_אוגוסט'] == null && r.newSentLog['B_אוגוסט'] == null, true);
  }

  // apt-note resolves ambiguity → auto-assigned, NOT queued.
  {
    const rows = [
      ['שם', 'סכום', 'תאריך', 'הערות'],
      ['כהן', '400', '10/08/2026', 'ועד בית דירה 6'],
    ];
    const tenants = [
      { id: 'A', name: 'כהן לוי', phone: '0500000001', keywords: 'כהן', aptNumber: '5', customAmount: 400, openingDebt: 0 },
      { id: 'B', name: 'כהן כהן', phone: '0500000002', keywords: 'כהן', aptNumber: '6', customAmount: 400, openingDebt: 0 },
    ];
    const r = B.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-08', { amount: 400 }, new Set());
    t.eq('apt-note resolves → written to the apt-6 owner (B)', String(r.newSentLog['B_אוגוסט'] || '').startsWith('bank_import'), true);
    t.eq('apt-note resolves → NOT queued as ambiguous', (r.ambiguousMatchHits || []).length, 0);
  }
}
// ── v2.14.42: /api/apply-ambiguous-match — resolve agent-queued rows ──────────
{
  t.section('v2.14.42 — apply-ambiguous-match (accumulate, overlap guard, drop)');
  const { loadApplyAmbiguous } = require('./test-lib');
  const rowKeyOf = h => [h.rowIdx, h.amount, h.date||'', h.payerName||'', h.scope||'main'].join('|');

  const mkBuilding = () => ({
    config: { amount: 300 },
    closedMonths: [], closedMonthsExtra: [],
    defaultTariffs: {},
    tenants: [
      { id: 'A', name: 'כהן א', customAmount: 300, openingDebt: 0 },
      { id: 'B', name: 'כהן ב', customAmount: 300, openingDebt: 0 }
    ],
    paymentHistory: {}, sentLog: {},
    importedBankFingerprints: [],
    pendingAmbiguousMatches: [
      { rowIdx: 2, amount: 300, date: '10/08/2026', payerName: 'כהן', rawText: 'כהן', scope: 'main',
        candidates: [{ id: 'A', name: 'כהן א' }, { id: 'B', name: 'כהן ב' }] }
    ]
  });

  // 1) assign → payment written to chosen tenant, row dropped, fingerprint added
  {
    const b = mkBuilding();
    const rk = rowKeyOf(b.pendingAmbiguousMatches[0]);
    const r = loadApplyAmbiguous(b, { rowKey: rk, tenantId: 'A', decision: 'assign' });
    t.eq('applied=true', r.result && r.result.applied, true);
    t.eq('written to A (300)', /bank_import_[^_]+_300_/.test(String(b.sentLog['A_אוגוסט']||'')), true);
    t.eq('row dropped from queue', b.pendingAmbiguousMatches.length, 0);
    t.eq('fingerprint persisted', b.importedBankFingerprints.length, 1);
    t.eq('B untouched', b.sentLog['B_אוגוסט'] == null, true);
  }

  // 2) ACCUMULATE onto an existing amount (A already paid 230)
  {
    const b = mkBuilding();
    b.sentLog['A_אוגוסט'] = 'bank_import_ISO_230_payer_x';
    const rk = rowKeyOf(b.pendingAmbiguousMatches[0]);
    loadApplyAmbiguous(b, { rowKey: rk, tenantId: 'A', decision: 'assign' });
    t.eq('accumulates 230+300=530', /bank_import_[^_]+_530_/.test(String(b.sentLog['A_אוגוסט']||'')), true);
  }

  // 3) OVERLAP GUARD — fingerprint already present (manual import wrote it) → no write, just drop
  {
    const b = mkBuilding();
    const row = b.pendingAmbiguousMatches[0];
    // precompute the 3-part fingerprint the endpoint checks
    const dd = String(row.date).trim().toLowerCase().replace(/\s+/g,' ');
    const aa = String(Math.round((row.amount)*100)/100);
    const nn = String(row.rawText).trim().toLowerCase().replace(/\s+/g,' ');
    b.importedBankFingerprints = [dd+'|'+aa+'|'+nn];
    const rk = rowKeyOf(row);
    const r = loadApplyAmbiguous(b, { rowKey: rk, tenantId: 'A', decision: 'assign' });
    t.eq('overlap → applied=false', r.result.applied, false);
    t.eq('overlap → alreadyWritten flagged', r.result.alreadyWritten, true);
    t.eq('overlap → NOT written again', b.sentLog['A_אוגוסט'] == null, true);
    t.eq('overlap → still dropped from queue', b.pendingAmbiguousMatches.length, 0);
  }

  // 4) ignore → nothing written, row dropped
  {
    const b = mkBuilding();
    const rk = rowKeyOf(b.pendingAmbiguousMatches[0]);
    const r = loadApplyAmbiguous(b, { rowKey: rk, decision: 'ignore' });
    t.eq('ignore → applied=false', r.result.applied, false);
    t.eq('ignore → nothing written', Object.keys(b.sentLog).length, 0);
    t.eq('ignore → row dropped', b.pendingAmbiguousMatches.length, 0);
  }

  // 5) unknown rowKey → no-op notFound (idempotent double-click safety)
  {
    const b = mkBuilding();
    const r = loadApplyAmbiguous(b, { rowKey: 'nonexistent|1|x|y|main', tenantId: 'A', decision: 'assign' });
    t.eq('unknown key → notFound', r.result.notFound, true);
    t.eq('unknown key → queue intact', b.pendingAmbiguousMatches.length, 1);
  }
}

// ── evaluateDeliverySuspect — WA delivery self-heal detection (v2.14.47) ──
// PURE decision fn: "≥ minFails sends stale-undelivered AND nothing delivered
// since the oldest of them" ⇒ session likely corrupt. A few offline recipients
// among successful sends must NOT trip it.
{
  const { loadDeliverySuspect } = require('./test-lib');
  const { evaluateDeliverySuspect } = loadDeliverySuspect();
  t.section('evaluateDeliverySuspect — delivery-failure detection');
  const NOW = 1000000;
  const G = 240000, MAX = 1800000, MIN = 3;   // mirror live WA_DELIVERY_* constants
  const stale = { ts: NOW - 300000 };          // 5 min old: past grace, within window
  const fresh = { ts: NOW - 60000 };           // 1 min old: still inside grace
  const aged  = { ts: NOW - 2000000 };         // >30 min: aged out, ignored
  const ev = (undelivered, lastDeliveredAt) => evaluateDeliverySuspect({
    now: NOW, undelivered, lastDeliveredAt: lastDeliveredAt || 0,
    graceMs: G, minFails: MIN, maxAgeMs: MAX
  });

  t.eq('empty → not suspect', ev([]).suspect, false);
  t.eq('3 stale, never delivered → suspect', ev([stale,stale,stale], 0).suspect, true);
  t.eq('3 stale → staleFails counted', ev([stale,stale,stale], 0).staleFails, 3);
  t.eq('2 stale → below min → not suspect', ev([stale,stale], 0).suspect, false);
  t.eq('3 fresh (within grace) → not suspect yet', ev([fresh,fresh,fresh], 0).suspect, false);
  t.eq('3 aged-out (past max) → ignored → not suspect', ev([aged,aged,aged], 0).suspect, false);
  // a delivery AFTER the stale sends ⇒ session alive ⇒ not suspect
  t.eq('3 stale but delivered since → not suspect', ev([stale,stale,stale], NOW - 100000).suspect, false);
  // a delivery BEFORE the stale sends ⇒ nothing acked since ⇒ suspect
  t.eq('3 stale, last delivery predates them → suspect', ev([stale,stale,stale], NOW - 500000).suspect, true);
  // fresh ones don't count toward the threshold
  t.eq('2 stale + 2 fresh → still below min → not suspect', ev([stale,stale,fresh,fresh], 0).suspect, false);
}

// ════════════════════════════════════════════════════════════════
// v2.14.53 — UNDO LAST BANK IMPORT (real buildImportUndo / planImportUndo / route)
// ════════════════════════════════════════════════════════════════
{
  const { loadImportUndo, loadUndoRoute } = require('./test-lib');
  const U = loadImportUndo();
  const J = v => JSON.parse(JSON.stringify(v));
  // Building BEFORE the import: A paid June earlier (manual); B, C nothing yet.
  const base = () => ({
    config: { amount: 200 },
    defaultTariffs: [{ rate: 200, startDate: '2000-01-01', endDate: null }],
    tenants: [
      { id: 'A', name: 'אלף', customAmount: 200, openingDebt: 0 },
      { id: 'B', name: 'בית', customAmount: 200, openingDebt: 1000 },
      { id: 'C', name: 'גימל', customAmount: 200, openingDebt: 0,
        extraAccounts: [{ id: 'x1', label: 'ביטוח', amount: 40, openingDebt: 0 }] }
    ],
    sentLog: { 'A_יוני': 'manual_paid_2026-06-02_amount_200', 'B_ספטמבר': 'wa_sent_2026-09-01' },
    paymentHistory: { 'A': [{ month: '2026-06', paid: true, amount: 200, paidAmount: 200, date: '2026-06-02', type: 'manual', name: 'אלף', payerName: '' }] },
    importedBankFingerprints: ['old1', 'old2'],
    lastBankSyncImport: { timestamp: 'prev', month: 'אוגוסט' },
    closedMonths: ['2026-08'], closedMonthsExtra: ['2026-08']
  });
  // The import: B pays 700 for September (overwrites B's wa_sent), C pays 200 +
  // extra account 40, A's June record is merely RE-DATED by the sync (no money change),
  // 2 new fingerprints, a queued ambiguous row, and a new receipt.
  const importPatch = (prev) => {
    const ph = J(prev.paymentHistory);
    ph.A[0].date = '2026-09-25';                                        // re-date only
    ph.B = [{ month: '2026-09', paid: true, amount: 200, paidAmount: 700, date: '2026-09-25', type: 'bank', name: 'בית', payerName: 'בית' }];
    ph.C = [{ month: '2026-09', paid: true, amount: 200, paidAmount: 200, date: '2026-09-25', type: 'bank', name: 'גימל', payerName: 'גימל' }];
    ph['C__acc__x1'] = [{ month: '2026-09', paid: true, amount: 40, paidAmount: 40, date: '2026-09-25', type: 'bank' }];
    return {
      sentLog: Object.assign(J(prev.sentLog), {
        'B_ספטמבר': 'bank_import_2026-09-25T10:00_700_payer_בית',
        'C_ספטמבר': 'bank_import_2026-09-25T10:00_200_payer_גימל',
        'C__acc__x1_ספטמבר': 'bank_import_2026-09-25T10:00_40_payer_גימל'
      }),
      paymentHistory: ph,
      importedBankFingerprints: prev.importedBankFingerprints.concat(['new1', 'new2']),
      pendingAmbiguousMatches: [{ rowIdx: 7, amount: 300 }],
      lastBankSyncImport: { timestamp: 'now', month: 'ספטמבר' }
    };
  };
  const imported = () => {           // prev + import applied + undo record stored
    const b = base(); const prev = J(b); const patch = importPatch(prev);
    const rec = U.buildImportUndo(prev, patch, { source: 'agent', month: '2026-09' });
    Object.assign(b, patch, { lastImportUndo: rec });
    return { b, rec, prev };
  };

  t.section('Undo import — buildImportUndo records exactly what the import changed');
  {
    const { rec } = imported();
    t.eq('record built', !!rec, true);
    t.eq('source/month kept', rec.source + '|' + rec.month, 'agent|2026-09');
    t.eq('sentLog keys touched = 3 (B, C, C__acc__)', Object.keys(rec.sentLogAfter).sort().join(','), ['B_ספטמבר', 'C_ספטמבר', 'C__acc__x1_ספטמבר'].sort().join(','));
    t.eq('overwritten key remembers its previous value', rec.sentLogBefore['B_ספטמבר'], 'wa_sent_2026-09-01');
    t.eq('new key remembers it was absent (null)', rec.sentLogBefore['C_ספטמבר'], null);
    t.eq('extra-account key recorded (main == extra)', rec.sentLogBefore['C__acc__x1_ספטמבר'], null);
    t.eq('paymentHistory: re-date-only tenant A NOT recorded', Object.prototype.hasOwnProperty.call(rec.phAfter, 'A'), false);
    t.eq('paymentHistory: B, C, C__acc__x1 recorded', Object.keys(rec.phAfter).sort().join(','), ['B', 'C', 'C__acc__x1'].sort().join(','));
    t.eq('fingerprints added', rec.fingerprintsAdded.join(','), 'new1,new2');
    t.eq('queue before/after captured', rec.queues.pendingAmbiguousMatches.before === null && rec.queues.pendingAmbiguousMatches.after.length === 1, true);
    t.eq('previous receipt kept', rec.lastBankSyncImportBefore.timestamp, 'prev');
    t.eq('closed months at import time', rec.closedMonthsAt.join(','), '2026-08');
    t.eq('touched tenants = B, C (A excluded)', rec.tenantIds.slice().sort().join(','), 'B,C');
  }

  t.section('Undo import — idle run (nothing changed) produces NO record');
  {
    const prev = base();
    const idle = { sentLog: J(prev.sentLog), paymentHistory: J(prev.paymentHistory), importedBankFingerprints: prev.importedBankFingerprints.slice(), lastBankSyncImport: { timestamp: 'idle' } };
    idle.paymentHistory.A[0].date = '2026-09-25';   // even a re-date is not a change
    t.eq('buildImportUndo → null', U.buildImportUndo(prev, idle, { source: 'agent' }), null);
  }

  t.section('Undo import — plan restores the pre-import state exactly');
  {
    const { b, prev } = imported();
    const plan = U.planImportUndo(b);
    t.eq('plan ok', plan.ok, true);
    const after = Object.assign(J(b), plan.patch);
    t.eq('sentLog back to pre-import', JSON.stringify(after.sentLog), JSON.stringify(prev.sentLog));
    t.eq('B paymentHistory removed', after.paymentHistory.B, undefined);
    t.eq('C__acc__x1 paymentHistory removed', after.paymentHistory['C__acc__x1'], undefined);
    t.eq('A paymentHistory money unchanged', JSON.stringify(U.phMoneyView(after.paymentHistory.A)), JSON.stringify(U.phMoneyView(prev.paymentHistory.A)));
    t.eq('fingerprints back to pre-import', after.importedBankFingerprints.join(','), 'old1,old2');
    t.eq('queue restored (was absent → [])', after.pendingAmbiguousMatches.length, 0);
    t.eq('previous receipt restored', after.lastBankSyncImport.timestamp, 'prev');
    t.eq('undo record consumed (one level only)', after.lastImportUndo, null);
    t.eq('openingDebt never in the patch', plan.patch.tenants, undefined);
    t.eq('summary: 2 tenants', plan.summary.tenants, 2);
    t.eq('summary names', plan.summary.names.slice().sort().join(','), ['בית', 'גימל'].sort().join(','));
    t.eq('second undo → none', U.planImportUndo(after).reason, 'none');
  }

  t.section('Undo import — money view: debt returns to the pre-import figure');
  {
    const { b, prev } = imported();
    const debtBefore = S.calcTotalDebt(prev, 'B', '2026-09');
    const debtImported = S.calcTotalDebt(b, 'B', '2026-09');
    const after = Object.assign(J(b), U.planImportUndo(b).patch);
    t.eq('import changed B\'s debt', debtImported !== debtBefore, true);
    t.eq('after undo B\'s debt == pre-import', S.calcTotalDebt(after, 'B', '2026-09'), debtBefore);
    t.eq('after undo B has no credit from the undone payment', S.getCreditBalance(after, 'B'), S.getCreditBalance(prev, 'B'));
  }

  t.section('Undo import — BLOCKED when a month was closed after the import (2A)');
  {
    const { b } = imported();
    b.closedMonths = ['2026-08', '2026-09'];
    const plan = U.planImportUndo(b);
    t.eq('blocked: closed', plan.ok === false && plan.reason === 'closed', true);
    t.eq('names the closed month', plan.months.join(','), '2026-09');
    const b2 = imported().b; b2.closedMonthsExtra = ['2026-08', '2026-09'];
    t.eq('extra-account close also blocks (main == extra)', U.planImportUndo(b2).reason, 'closed');
  }

  t.section('Undo import — BLOCKED when something the import wrote was changed (conflict A)');
  {
    const { b } = imported();
    delete b.sentLog['C_ספטמבר'];                    // operator pressed "בטל" for גימל
    const plan = U.planImportUndo(b);
    t.eq('blocked: changed', plan.ok === false && plan.reason === 'changed', true);
    t.eq('names the changed tenant', plan.names.join(','), 'גימל');
    const b2 = imported().b;
    b2.paymentHistory['C__acc__x1'][0].paidAmount = 10; // extra-account history changed
    t.eq('extra-account change blocks + names the tenant', U.planImportUndo(b2).names.join(','), 'גימל');
    const b3 = imported().b;
    b3.pendingAmbiguousMatches = [];                  // queued row resolved afterwards
    const p3 = U.planImportUndo(b3);
    t.eq('queue resolved afterwards blocks', p3.reason === 'changed' && p3.queueConflict === true, true);
  }

  t.section('Undo import — later re-date or unrelated tenant change does NOT block');
  {
    const { b } = imported();
    b.paymentHistory.B[0].date = '2026-09-30';        // recordPayment re-ran on another day
    b.sentLog['A_ספטמבר'] = 'manual_paid_2026-09-26_amount_200'; // unrelated tenant marked
    b.paymentHistory.A.push({ month: '2026-09', paid: true, amount: 200, paidAmount: 200, date: '2026-09-26', type: 'manual' });
    const plan = U.planImportUndo(b);
    t.eq('still undoable', plan.ok, true);
    const after = Object.assign(J(b), plan.patch);
    t.eq('unrelated manual mark survives the undo', after.sentLog['A_ספטמבר'], 'manual_paid_2026-09-26_amount_200');
    t.eq('B import removed', after.sentLog['B_ספטמבר'], 'wa_sent_2026-09-01');
  }

  t.section('Undo import — fingerprints dropped by the 5000 cap come back');
  {
    const prev = base();
    const patch = { sentLog: Object.assign(J(prev.sentLog), { 'C_ספטמבר': 'bank_import_x_200_payer_ג' }), importedBankFingerprints: ['old2', 'new1'] };
    const b = Object.assign(J(prev), patch, { lastImportUndo: U.buildImportUndo(prev, patch, { source: 'manual' }) });
    const after = Object.assign(J(b), U.planImportUndo(b).patch);
    t.eq('dropped + kept, new removed', after.importedBankFingerprints.slice().sort().join(','), 'old1,old2');
    t.eq('manual record has no receipt key → receipt untouched', Object.prototype.hasOwnProperty.call(U.planImportUndo(b).patch, 'lastBankSyncImport'), false);
  }

  t.section('Undo import — route: dryRun previews, real run backs up then writes');
  {
    const { b } = imported();
    const r = loadUndoRoute(b, { dryRun: true });
    t.eq('dryRun ok', r.result.ok === true && r.result.dryRun === true, true);
    t.eq('dryRun wrote nothing', r.saved.length + r.backupCalled, 0);
    const r2 = loadUndoRoute(b, { dryRun: false });
    t.eq('real run: backup taken', r2.backupCalled, 1);
    t.eq('real run: one write', r2.saved.length, 1);
    t.eq('real run: record consumed', b.lastImportUndo, null);
    const r3 = loadUndoRoute(b, { dryRun: false });
    t.eq('second run: blocked none, nothing written', r3.result.blocked === true && r3.result.reason === 'none' && r3.saved.length === 0 && r3.backupCalled === 0, true);
    const { b: bc } = imported(); bc.closedMonths.push('2026-09');
    const r4 = loadUndoRoute(bc, { dryRun: false });
    t.eq('closed: blocked, no backup, no write', r4.result.reason === 'closed' && r4.saved.length === 0 && r4.backupCalled === 0, true);
  }

  t.section('Undo import — both resets forget the undo record');
  {
    const { loadResetPayments, loadResetBuildingFull } = require('./test-lib');
    const { b } = imported();
    const r = loadResetPayments(b, { dryRun: false });
    t.eq('client 🧹 clears lastImportUndo', r.saved[0].patch.lastImportUndo, null);
    const { b: b2 } = imported();
    const r2 = loadResetBuildingFull(b2, { tenantId: 'T1', dryRun: false });
    t.eq('admin 🧨 clears lastImportUndo', r2.saved[0].patch.lastImportUndo, null);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.54 — reminder figures (design A): {סכום} = still owed THIS month,
// {חוב_קודם} = carried-over only, {סה"כ} = sum. Bug (Tal, תמי דירה 9): debt
// 230 + paid September 230 → reminder read 230 + 230 = 460. Partial payers were
// double-counted (shortfall inside calcTotalDebt AND the full tariff on top).
// ════════════════════════════════════════════════════════════════
{
  const SEP = 'ספטמבר';
  const bld = (sl, od, extra) => Object.assign({
    config: { amount: 230, manualMonth: SEP },
    tenants: [{ id: 9, name: 'תמי', openingDebt: od }],
    sentLog: sl, paymentHistory: {}
  }, extra || {});
  const mkS = S.getMonthKey({ manualMonth: SEP });
  const F = d => S.buildReminderFigures(d, d.tenants[0], mkS, SEP, 230);
  const fig = f => [f.monthDue, f.priorDebt, f.total].join('/');

  t.section('v2.14.54 — buildReminderFigures: the 4 reported cases');
  t.eq('THE BUG (תמי): prior 230, paid Sept in full → 0 / 230 / 230',
    fig(F(bld({ '9_ספטמבר': bank(230) }, 230))), '0/230/230');
  t.eq('partial, no prior debt: paid 100 of 230 → 130 / 0 / 130 (was 360)',
    fig(F(bld({ '9_ספטמבר': bank(100) }, 0))), '130/0/130');
  t.eq('partial + prior 230: paid 100 → 130 / 230 / 360 (was 590)',
    fig(F(bld({ '9_ספטמבר': bank(100) }, 230))), '130/230/360');
  t.eq('unpaid + prior 230 → 230 / 230 / 460 (unchanged)',
    fig(F(bld({}, 230))), '230/230/460');

  t.section('v2.14.54 — buildReminderFigures: edges');
  t.eq('reminded-only (sent_) counts as unpaid → full tariff',
    fig(F(bld({ '9_ספטמבר': 'sent_' + TS }, 0))), '230/0/230');
  t.eq('manual_paid full, no debt → 0 / 0 / 0',
    fig(F(bld({ '9_ספטמבר': manual(230) }, 0))), '0/0/0');
  t.eq('overpaid (300 on 230) with prior 230 → 0 / 160 / 160 (surplus nets prior)',
    fig(F(bld({ '9_ספטמבר': bank(300) }, 230))), '0/160/160');
  t.eq('legacy payment value (no amount) → treated as paid → 0 due',
    fig(F(bld({ '9_ספטמבר': 'bank_import_' + TS }, 230))), '0/230/230');
  {
    const d = bld({}, 0); d.tenants[0].suspended = true;
    t.eq('suspended main, unpaid → exempt, 0 due', fig(F(d)), '0/0/0');
    const d2 = bld({}, 120); d2.tenants[0].suspended = true;
    t.eq('suspended with prior 120 → 0 / 120 / 120', fig(F(d2)), '0/120/120');
  }
  {
    // current month already carries an UNPAID history row (e.g. a closed
    // month re-opened): calcTotalDebt counts it — priorDebt must not.
    const d = bld({}, 0, { paymentHistory: { '9': [{ month: mkS, paid: false, amount: 230, type: 'bank' }] } });
    t.eq('unpaid current-month history row → 230 / 0 / 230 (no double count)', fig(F(d)), '230/0/230');
  }
  t.eq('monthDue uses the CALLER-resolved tariff when unpaid',
    S.buildReminderFigures(bld({}, 0), bld({}, 0).tenants[0], mkS, SEP, 250).monthDue, 250);
  t.eq('status surfaced for the caller', F(bld({ '9_ספטמבר': bank(100) }, 0)).status, 'partial');

  t.section('v2.14.54 — splitCurrentMonthDebt: /api/data shape, map optional');
  {
    const d = bld({ '9_ספטמבר': bank(100) }, 230);
    const a = S.splitCurrentMonthDebt(d, d.tenants[0], mkS, SEP);
    const mb = { [SEP]: S.calcMonthBalance(bank(100), 230) };
    const b = S.splitCurrentMonthDebt(d, d.tenants[0], mkS, SEP, mb);
    t.eq('totalDebt == calcTotalDebt', a.totalDebt, S.calcTotalDebt(d, '9', mkS));
    t.eq('priorDebt excludes current shortfall', a.priorDebt, 230);
    t.eq('with / without monthBalances map → identical', JSON.stringify(a), JSON.stringify(b));
    t.eq('reads only — data untouched', JSON.stringify(d), JSON.stringify(bld({ '9_ספטמבר': bank(100) }, 230)));
  }
  t.section('v2.14.54 — rendered reminder (real placeholder helpers)');
  {
    const f = F(bld({ '9_ספטמבר': bank(230) }, 230));
    const msg = 'ועד בית: *{סכום} ₪*\n{שורת_חוב_קודם}\nסה"כ: {סה"כ}'
      .replace(/{סכום}/g, f.monthDue)
      .replace(/{שורת_חוב_קודם}/g, S.buildPriorDebtLine(f.priorDebt))
      .replace(/{סה"כ}/g, f.total);
    t.eq('תמי message', msg, 'ועד בית: *0 ₪*\nחוב קודם: *230 ₪*\nסה"כ: 230');
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.55 — חייבים חריגים consume splitCurrentMonthDebt; suspended tenant's
// ACTIVE month is exempt in the list AND in the itemised detail (design 3A).
// Bug: a suspended tenant with no debt was listed with owed = full tariff.
// ════════════════════════════════════════════════════════════════
{
  const SEP = 'ספטמבר';
  const mkS = S.getMonthKey({ manualMonth: SEP });
  const B = (tenants, sl, ph) => ({ config: { amount: 230, manualMonth: SEP, excessDebtThreshold: 100 },
    tenants, sentLog: sl || {}, paymentHistory: ph || {} });
  const row = (d, id) => S.buildExcessDebtRows(d).rows.find(r => r.id === String(id));

  t.section('v2.14.55 — excess-debt list: suspended active month is exempt');
  t.eq('THE BUG: suspended, no debt → NOT listed (was owed 230)',
    row(B([{ id: 1, name: 'A', openingDebt: 0, suspended: true }]), 1), undefined);
  {
    const r = row(B([{ id: 1, name: 'A', openingDebt: 300, suspended: true }]), 1);
    t.eq('suspended + prior 300 → owed 300 (was 530)', r && r.owed, 300);
    t.eq('suspended + prior 300 → current 0 / prior 300', r && (r.currentMonthDebt + '/' + r.priorDebt), '0/300');
  }
  t.eq('suspended, reminded (sent_) → still exempt, not listed',
    row(B([{ id: 1, name: 'A', openingDebt: 0, suspended: true }], { '1_ספטמבר': 'sent_' + TS }), 1), undefined);
  t.eq('suspended, paid during suspension → not listed',
    row(B([{ id: 1, name: 'A', openingDebt: 0, suspended: true }], { '1_ספטמבר': bank(230) }), 1), undefined);
  {
    const r = row(B([{ id: 1, name: 'A', openingDebt: 300 }]), 1);
    t.eq('ACTIVE tenant unchanged: unpaid + prior 300 → owed 530', r && r.owed, 530);
    t.eq('ACTIVE tenant unchanged: current 230 / prior 300', r && (r.currentMonthDebt + '/' + r.priorDebt), '230/300');
  }
  {
    const r = row(B([{ id: 1, name: 'A', openingDebt: 230 }], { '1_ספטמבר': bank(100) }), 1);
    t.eq('ACTIVE partial 100/230 + prior 230 → 130 / 230 / 360', r && [r.currentMonthDebt, r.priorDebt, r.owed].join('/'), '130/230/360');
  }

  t.section('v2.14.55 — buildDebtDetail: suspended active month not itemised');
  {
    const tn = { id: 1, name: 'A', openingDebt: 300, suspended: true };
    const det = S.buildDebtDetail(B([tn], { '1_ספטמבר': 'sent_' + TS }), tn, mkS);
    t.eq('no active-month line (sentLog path a)', det.months.length, 0);
    t.eq('openingDebt still itemised', det.openingDebt, 300);
    t.eq('monthsTotal = 300 (letter adds up to the row)', det.monthsTotal, 300);
    const det2 = S.buildDebtDetail(B([tn]), tn, mkS);
    t.eq('no active-month line (synthetic path c)', det2.months.length, 0);
  }
  {
    const tn = { id: 1, name: 'A', openingDebt: 0, suspended: true };
    const ph = { '1': [{ month: '2026-08', paid: false, amount: 230, type: 'bank' }] };
    const det = S.buildDebtDetail(B([tn], {}, ph), tn, mkS);
    t.eq('suspended: PRIOR unpaid month (אוגוסט) still itemised', det.months.map(m => m.monthKey).join(','), '2026-08');
  }
  {
    const tn = { id: 1, name: 'A', openingDebt: 0 };
    const det = S.buildDebtDetail(B([tn]), tn, mkS);
    t.eq('ACTIVE tenant: active month still itemised (unchanged)', det.months.map(m => m.hebMonth).join(','), SEP);
  }

  t.section('v2.14.55 — parity: list row == split + extras for every tenant');
  {
    const d = B([
      { id: 1, name: 'A', openingDebt: 300, suspended: true },
      { id: 2, name: 'B', openingDebt: 230 },
      { id: 3, name: 'C', openingDebt: 500 },
      { id: 4, name: 'D', openingDebt: 0 }
    ], { '2_ספטמבר': bank(100), '3_ספטמבר': bank(230), '4_ספטמבר': 'sent_' + TS });
    const rows = S.buildExcessDebtRows(d).rows;
    const ok = rows.every(r => {
      const tn = d.tenants.find(x => String(x.id) === r.id);
      const sp = S.splitCurrentMonthDebt(d, tn, mkS, SEP);
      const want = Math.round((sp.owedNow + r.extrasTotal) * 100) / 100;   // v2.14.57 — credit-aware
      return r.owed === want;
    });
    t.eq('every listed row matches splitCurrentMonthDebt', ok && rows.length === 4, true);
    t.eq('every row: detail total (months+openingDebt+extras) == owed',
      rows.every(r => Math.round((r.months.reduce((a, m) => a + m.shortfall, 0) + r.openingDebt + r.extrasTotal) * 100) / 100 === r.owed), true);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.56 — portal runs the REAL route; consumes buildReminderFigures;
// suspended = exempt; tariff via resolveTariffRate; history reconciliation is
// display-only for real (copies) and stale "paid" → review (design B, Tal).
// ════════════════════════════════════════════════════════════════
{
  const { loadPortalRoute } = require('./test-lib');
  const SEP = 'ספטמבר';
  const mkS = S.getMonthKey({ manualMonth: SEP });
  const P = (tn, sl, ph, extra) => Object.assign({ config: { amount: 230, manualMonth: SEP },
    tenants: [Object.assign({ id: 9, name: 'תמי', openingDebt: 0 }, tn)], sentLog: sl || {}, paymentHistory: ph || {} }, extra || {});
  const run = d => loadPortalRoute(d, 9);
  const cur = d => run(d).current;

  t.section('v2.14.56 — portal: the verified divergences');
  {
    const c = cur(P({ openingDebt: 230 }, { '9_ספטמבר': bank(230) }));
    t.eq('תמי (paid + prior 230) → due 230 / monthDue 0 / prior 230', [c.amountDue, c.monthDue, c.priorDebt].join('/'), '230/0/230');
  }
  {
    const c = cur(P({ suspended: true }));
    t.eq('THE BUG: suspended, no debt → due 0 (was 230)', c.amountDue, 0);
    t.eq('suspended → status exempt', c.status, 'exempt');
    t.eq('suspended → balance.status exempt', c.balance.status, 'exempt');
    const c2 = cur(P({ suspended: true, openingDebt: 120 }));
    t.eq('suspended + prior 120 → due 120 (was 350)', c2.amountDue, 120);
    const c3 = cur(P({ suspended: true }, { '9_ספטמבר': bank(230) }));
    t.eq('paid during suspension → status paid, due 0', c3.status + '/' + c3.amountDue, 'paid/0');
  }
  {
    const d = P({}, { '9_ספטמבר': bank(230) }, { '9': [{ month: '2026-07', paid: true, amount: 230, type: 'bank' }] });
    const out = run(d);
    t.eq('THE BUG: stale paid:true (July, no sentLog) → prior 0 (was 230)', out.current.priorDebt, 0);
    const jul = out.history.find(r => r.monthKey === '2026-07');
    t.eq('…July shown as review, not paid', jul && (jul.review + '/' + jul.paid), 'true/false');
    t.eq('…stored record NOT mutated (display-only for real)', d.paymentHistory['9'][0].paid, true);
    t.eq('…portal prior == dashboard split prior',
      out.current.priorDebt, S.splitCurrentMonthDebt(d, d.tenants[0], mkS, SEP).priorDebt);
  }
  {
    const d = P({ customAmount: 230, personalTariffs: [{ rate: 250, startDate: '2026-01-01', endDate: null }] });
    const c = cur(d);
    t.eq('THE BUG: personal tariff 250 → due 250 (was 230)', c.amountDue, 250);
    t.eq('…current.amount = resolved tariff', c.amount, 250);
  }

  t.section('v2.14.56 — portal: unchanged behaviour & review scope');
  {
    const out = run(P({}, { '9_ספטמבר': bank(230) }, { '9': [{ month: '2026-07', paid: true, amount: 230, type: 'bank' }] },
      { sentLog: { '9_ספטמבר': bank(230), '9_יולי': bank(230) } }));
    const jul = out.history.find(r => r.monthKey === '2026-07');
    t.eq('July WITH sentLog payment → paid, no review', jul && (jul.paid + '/' + jul.review), 'true/false');
  }
  {
    const out = run(P({}, {}, { '9': [{ month: mkS, paid: true, amount: 230, type: 'bank' }] }));
    const cm = out.history.find(r => r.monthKey === mkS);
    t.eq('current month paid:true but no sentLog → unpaid (not review), due 230',
      cm && (cm.paid + '/' + cm.review + '/' + out.current.amountDue), 'false/false/230');
  }
  {
    const c = cur(P({ openingDebt: -100 }));
    t.eq('credit 100 still netted in the portal → due 130', c.amountDue, 130);
    const c2 = cur(P({}, { '9_ספטמבר': bank(100) }));
    t.eq('partial 100/230 → monthDue 130 / due 130', c2.monthDue + '/' + c2.amountDue, '130/130');
  }
  {
    const d = P({ extraAccounts: [{ id: 'a1', label: 'חניה', amount: 50 }] }, {},
      { '9__acc__a1': [{ month: '2026-07', paid: false, amount: 50 }, { month: '2026-08', paid: true, amount: 50 }] });
    const before = JSON.stringify(d);
    run(d);
    t.eq('route leaves the whole building data untouched (main + __acc__)', JSON.stringify(d), before);
  }

  t.section('v2.14.56 — parity: portal due == WA total − credit, prior == dashboard');
  {
    const cases = [
      P({ openingDebt: 230 }, { '9_ספטמבר': bank(100) }),
      P({ openingDebt: 500 }, { '9_ספטמבר': 'sent_' + TS }),
      P({ suspended: true, openingDebt: 80 }),
      P({}, { '9_ספטמבר': manual(230) })
    ];
    const ok = cases.every(d => {
      const c = cur(d);
      const f = S.buildReminderFigures(d, d.tenants[0], mkS, SEP, 230);
      const cr = S.getCreditBalance(d, '9');
      return c.amountDue === Math.max(0, Math.round((f.total - cr) * 100) / 100)
        && c.priorDebt === S.splitCurrentMonthDebt(d, d.tenants[0], mkS, SEP).priorDebt;
    });
    t.eq('4 mixed cases agree with the shared helpers', ok, true);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.57 — CREDIT NETTED IMMEDIATELY (design A, Tal 2026-09-27).
// Verified bug: credit 100 + unpaid → portal 130 but WA "סה"כ 230" and the
// dashboard card 230; credit 400 covering the month → WA "סה"כ 230"; credit 100
// + partial 100/230 → really 30, but portal/WA/dashboard all said 130 (the
// clamped priorDebt dropped the absorbed credit).
// ════════════════════════════════════════════════════════════════
const SEP57 = 'ספטמבר';
const mk57 = S.getMonthKey({ manualMonth: SEP57 });
const C57 = (od, sl, extra) => Object.assign({
  config: { amount: 230, manualMonth: SEP57, excessDebtThreshold: 10,
            template: 'ועד בית: {סכום} | {שורת_חוב_קודם} | {שורת_זכות} | זכות {יתרת_זכות} | סה"כ {סה"כ}' },
  tenants: [{ id: 9, name: 'X', phone: '1', openingDebt: od }], sentLog: sl || {}, paymentHistory: {}
}, extra || {});
const sp57 = d => S.splitCurrentMonthDebt(d, d.tenants[0], mk57, SEP57);
const k57 = o => [o.owedNow, o.owedCurrent, o.owedPrior, o.creditApplied, o.creditLeft].join('/');

t.section('v2.14.57 — splitCurrentMonthDebt: owedNow/owedCurrent/owedPrior/creditApplied/creditLeft');
t.eq('THE BUG: credit 100, unpaid → 130 (applied 100, left 0)', k57(sp57(C57(-100))), '130/130/0/100/0');
t.eq('THE BUG: credit 400 covers the month → 0 (applied 230, left 170)', k57(sp57(C57(-400))), '0/0/0/230/170');
t.eq('overpay 300/230 this month → 0, credit 70 LEFT (not applied)', k57(sp57(C57(0, { '9_ספטמבר': bank(300) }))), '0/0/0/0/70');
t.eq('THE BUG: credit 100 + partial 100/230 → 30 (was 130)', k57(sp57(C57(-100, { '9_ספטמבר': bank(100) }))), '30/30/0/100/0');
t.eq('credit exactly the fee (−230), unpaid → 0 / applied 230 / left 0', k57(sp57(C57(-230))), '0/0/0/230/0');
t.eq('no credit: Tami (prior 230, paid) → 230 / 0 / 230', k57(sp57(C57(230, { '9_ספטמבר': bank(230) }))), '230/0/230/0/0');
t.eq('no credit: unpaid + prior 230 → 460 / 230 / 230', k57(sp57(C57(230))), '460/230/230/0/0');
t.eq('no credit: partial 100 + prior 230 → 360 / 130 / 230', k57(sp57(C57(230, { '9_ספטמבר': bank(100) }))), '360/130/230/0/0');
{
  const d = C57(-100); d.tenants[0].suspended = true;
  t.eq('suspended + credit 100 → 0 due, credit 100 left', k57(sp57(d)), '0/0/0/0/100');
}
t.eq('owedNow == calcTotalDebt when the month is already inside it (partial, no credit)',
  sp57(C57(0, { '9_ספטמבר': bank(100) })).owedNow, S.calcTotalDebt(C57(0, { '9_ספטמבר': bank(100) }), '9', mk57));
t.eq('chargeOverride (resolved tariff 250) drives an unpaid month',
  S.splitCurrentMonthDebt(C57(-100), C57(-100).tenants[0], mk57, SEP57, undefined, 250).owedNow, 150);

t.section('v2.14.57 — buildReminderFigures.total is net of credit');
t.eq('credit 100, unpaid → total 130', S.buildReminderFigures(C57(-100), C57(-100).tenants[0], mk57, SEP57, 230).total, 130);
t.eq('credit 400 → total 0', S.buildReminderFigures(C57(-400), C57(-400).tenants[0], mk57, SEP57, 230).total, 0);

t.section('v2.14.57 — buildCreditLinesFig');
t.eq('applied only', S.buildCreditLinesFig({ creditApplied: 100, creditLeft: 0 }), 'קוזזה יתרת זכות: *100 ₪*');
t.eq('applied + left', S.buildCreditLinesFig({ creditApplied: 230, creditLeft: 170 }), 'קוזזה יתרת זכות: *230 ₪*\nיתרת זכות: *170 ₪*');
t.eq('left only', S.buildCreditLinesFig({ creditApplied: 0, creditLeft: 70 }), 'יתרת זכות: *70 ₪*');
t.eq('none → empty', S.buildCreditLinesFig({ creditApplied: 0, creditLeft: 0 }), '');

t.section('v2.14.57 — portal (REAL route) nets credit, ships the split');
{
  const { loadPortalRoute } = require('./test-lib');
  const pc = d => loadPortalRoute(d, 9).current;
  const f = c => [c.amountDue, c.creditApplied, c.creditLeft].join('/');
  t.eq('credit 100, unpaid → 130 / 100 / 0', f(pc(C57(-100))), '130/100/0');
  t.eq('credit 400 → 0 / 230 / 170', f(pc(C57(-400))), '0/230/170');
  t.eq('overpay 70 → 0 / 0 / 70', f(pc(C57(0, { '9_ספטמבר': bank(300) }))), '0/0/70');
  t.eq('THE BUG: credit 100 + partial 100 → 30 (was 130)', f(pc(C57(-100, { '9_ספטמבר': bank(100) }))), '30/100/0');
}

t.section('v2.14.57 — חייבים חריגים: row + letter net the credit');
{
  const d = C57(-100, { '9_ספטמבר': bank(100) });
  const r = S.buildExcessDebtRows(d).rows[0];
  t.eq('row owed 30 (current 30, prior 0, applied 100)', r && [r.owed, r.currentMonthDebt, r.priorDebt, r.creditApplied].join('/'), '30/30/0/100');
  const itemised = Math.round((r.months.reduce((a, m) => a + m.shortfall, 0) + r.openingDebt - r.creditApplied + r.extrasTotal) * 100) / 100;
  t.eq('itemised lines − credit == owed', itemised, r.owed);
  const letter = S.buildExcessDebtMessage(d, d.tenants[0], r, 'סה"כ {סה"כ_חוב}\n{פירוט_חוב}', null);
  t.eq('letter shows the credit offset line', letter.includes('• קוזזה יתרת זכות: *-100 ₪*'), true);
  t.eq('letter total 30', letter.startsWith('סה"כ 30'), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.58 — ACCUMULATE a second payment of the same month across SEPARATE imports
// (Tami, דירה 9): prior debt 230; paid 230 on 2.9 (import #1) and 230 on 27.9
// (import #2). sentLog holds ONE key per tenant-month and every import path wrote
// it with `=` → the second import OVERWROTE the first → paidAmount 230 → the June
// debt survived month-close. Extra accounts were worse: `continue` dropped the
// second payment while its fingerprint was saved (lost for good).
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.58 — accumulate across separate imports (Tami)');
  const { loadBankAnalyzer, loadServer, loadCloseMonth, loadApplyAmbiguous } = require('./test-lib');
  const B = loadBankAnalyzer();
  const S58 = loadServer();
  const amtOf = v => { const m = String(v || '').match(/^bank_import_[^_]+_([\d.]+)_payer_/); return m ? parseFloat(m[1]) : null; };
  const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, colRef: 3 };
  const tamiT = () => [{ id: 9, name: 'זהבי תמר', phone: '0500000009', keywords: '', customAmount: 230, openingDebt: 230 }];
  const row2  = ['זהבי תמר', '230', '02/09/2026', '75790'];
  const row27 = ['זהבי תמר', '230', '27/09/2026', '650918'];
  const hdr = ['שם', 'סכום', 'תאריך', 'אסמכתא'];

  // helpers: the parser + accumulator
  t.eq('parseSentLogAmount reads manual_paid amount, NOT the ISO year', B.parseSentLogAmount('manual_paid_2026-09-28T10:00:00.000Z_amount_230'), 230);
  t.eq('accumulate onto bank_import 230 + 230 = 460', B.accumulatePaidAmount('bank_import_2026-09-02T10:00:00.000Z_230_payer_x', 230), 460);
  t.eq('accumulate onto manual_paid 100 + 130 = 230', B.accumulatePaidAmount('manual_paid_2026-09-03T10:00:00.000Z_amount_100', 130), 230);
  t.eq('reminder (sent_) contributes 0', B.accumulatePaidAmount('sent_2026-09-01T10:00:00.000Z', 230), 230);
  t.eq('empty contributes 0', B.accumulatePaidAmount(undefined, 230), 230);
  t.eq('cents are rounded', B.accumulatePaidAmount('bank_import_X_0.1_payer_x', 0.2), 0.3);

  // AGENT, main: import #1 (only the 2.9 row), then import #2 (whole file)
  const r1 = B.analyzeBankRowsServer([hdr, row2], mapping, tamiT(), {}, '2026-09', { amount: 230 }, new Set(), {}, {}, ['2026-08'], []);
  t.eq('import #1 → 230', amtOf(r1.newSentLog['9_ספטמבר']), 230);
  const prior = new Set(r1.newFingerprints);
  const r2 = B.analyzeBankRowsServer([hdr, row27, row2], mapping, tamiT(), r1.newSentLog, '2026-09', { amount: 230 }, prior, {}, {}, ['2026-08'], []);
  t.eq('THE BUG: import #2 ACCUMULATES → 460 (was 230)', amtOf(r2.newSentLog['9_ספטמבר']), 460);
  t.eq('the 2.9 row is skipped as already imported', (r2.alreadyImportedSkips || []).length, 1);
  t.eq('only the new row is fingerprinted', r2.newFingerprints.length, 1);
  // re-import the same file a third time → nothing new, stays 460
  const prior3 = new Set([...prior, ...r2.newFingerprints]);
  const r3 = B.analyzeBankRowsServer([hdr, row27, row2], mapping, tamiT(), r2.newSentLog, '2026-09', { amount: 230 }, prior3, {}, {}, ['2026-08'], []);
  t.eq('re-import of the same file → still 460 (no double count)', amtOf(r3.newSentLog['9_ספטמבר']), 460);
  t.eq('re-import → no tenant matched', r3.matched.length, 0);
  // both rows in ONE import were already summed before the fix — unchanged
  const rBoth = B.analyzeBankRowsServer([hdr, row27, row2], mapping, tamiT(), {}, '2026-09', { amount: 230 }, new Set(), {}, {}, ['2026-08'], []);
  t.eq('both rows in one import → 460 (unchanged)', amtOf(rBoth.newSentLog['9_ספטמבר']), 460);
  // on top of a MANUAL mark
  const rMan = B.analyzeBankRowsServer([hdr, row27], mapping, tamiT(), { '9_ספטמבר': 'manual_paid_2026-09-05T10:00:00.000Z_amount_100' }, '2026-09', { amount: 230 }, new Set(), {}, {}, ['2026-08'], []);
  t.eq('bank row on top of manual 100 → 330', amtOf(rMan.newSentLog['9_ספטמבר']), 330);
  // a CLOSED month keeps the single-value write (money goes via the closed-month queue)
  const rClosed = B.analyzeBankRowsServer([hdr, ['זהבי תמר', '230', '20/08/2026', '1']], mapping, tamiT(), { '9_אוגוסט': 'bank_import_2026-08-02T10:00:00.000Z_230_payer_x' }, '2026-09', { amount: 230 }, new Set(), {}, {}, ['2026-08'], []);
  t.eq('closed month → NOT accumulated (230, queued instead)', amtOf(rClosed.newSentLog['9_אוגוסט']), 230);
  t.eq('closed month → queued for approval', (rClosed.closedMonthHits || []).length, 1);

  // END TO END: sentLog → recordPayment (as /api/import-bank does) → month-close
  const closeWith = (slVal) => {
    const b = { config: { amount: 230 }, tenants: tamiT(), sentLog: { '9_ספטמבר': slVal }, paymentHistory: {}, closedMonths: ['2026-08'] };
    S58.recordPayment(b, '9', '2026-09', 'bank', 230, 'זהבי תמר', 'x', amtOf(slVal));
    const C = loadCloseMonth(b, new Date('2026-10-01T06:00:00Z'));
    const ow = console.log; console.log = () => {};
    try { C.runForBuilding(b, '2026-09', 'ספטמבר'); } finally { console.log = ow; }
    return b.tenants[0].openingDebt;
  };
  t.eq('END-TO-END: accumulated 460 → openingDebt 0 after close', closeWith(r2.newSentLog['9_ספטמבר']), 0);
  t.eq('END-TO-END contrast: overwritten 230 → debt stays 230', closeWith(r1.newSentLog['9_ספטמבר']), 230);

  t.section('v2.14.58 — extra accounts: second payment accumulates (was silently lost)');
  const extraT = () => [{ id: 'Z', name: 'לא-מזוהה-ראשי', phone: '0500000000', keywords: '', customAmount: 217, openingDebt: 0,
    extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח' }] }];
  const e1 = ['ביטוח מבנה', '50', '05/09/2026', '11'];
  const e2 = ['ביטוח מבנה', '50', '25/09/2026', '12'];
  const x1 = B.analyzeBankRowsServer([hdr, e1], mapping, extraT(), {}, '2026-09', { amount: 217 }, new Set(), {}, {}, [], ['2026-08']);
  t.eq('extra import #1 → 50', amtOf(x1.newSentLog['Z__acc__a1_ספטמבר']), 50);
  const x2 = B.analyzeBankRowsServer([hdr, e1, e2], mapping, extraT(), x1.newSentLog, '2026-09', { amount: 217 }, new Set(x1.newFingerprints), {}, {}, [], ['2026-08']);
  t.eq('THE BUG (extra): import #2 ACCUMULATES → 100', amtOf(x2.newSentLog['Z__acc__a1_ספטמבר']), 100);
  t.eq('extra: second payment is REPORTED as matched (was silent)', x2.matched.filter(m => m.matchType === 'extra_account').length, 1);
  t.eq('extra: reported amount = the NEW money (50)', x2.matched.filter(m => m.matchType === 'extra_account')[0].amount, 50);
  t.eq('extra: history record carries the month TOTAL (100)', x2.newPaymentHistory['Z__acc__a1'][0].paidAmount, 100);
  // extra CLOSED month already paid → still skipped (unchanged)
  const xC = B.analyzeBankRowsServer([hdr, ['ביטוח מבנה', '50', '25/08/2026', '13']], mapping, extraT(), { 'Z__acc__a1_אוגוסט': 'bank_import_X_50_payer_x' }, '2026-09', { amount: 217 }, new Set(), {}, {}, [], ['2026-08']);
  t.eq('extra closed+paid month → not written (unchanged)', amtOf(xC.newSentLog['Z__acc__a1_אוגוסט']), 50);

  // merge: UPSERT per account-month (close reads the FIRST record via find())
  const merged = { 'Z__acc__a1': [{ month: '2026-09', paid: true, amount: 50, paidAmount: 50, date: '2026-09-05', type: 'bank_import' }] };
  B.mergeExtraPaymentHistory(merged, x2.newPaymentHistory);
  t.eq('merge: still ONE record for the month', merged['Z__acc__a1'].filter(r => r.month === '2026-09').length, 1);
  t.eq('merge: that record holds the total (100)', merged['Z__acc__a1'][0].paidAmount, 100);
  const merged2 = { k: [{ month: '2026-07', paid: true, paidAmount: 50, date: 'd', type: 'bank_import' }] };
  B.mergeExtraPaymentHistory(merged2, { k: [{ month: '2026-09', paid: true, paidAmount: 50, date: 'd', type: 'bank_import' }] });
  t.eq('merge: a new month is appended', merged2.k.length, 2);
  const merged3 = { k: [{ month: '2026-09', paid: true, paidAmount: 50, date: 'd', type: 'bank_import' }] };
  B.mergeExtraPaymentHistory(merged3, { k: [{ month: '2026-09', paid: true, paidAmount: 50, date: 'd', type: 'bank_import' }] });
  t.eq('merge: identical record → no-op', merged3.k.length, 1);
  // end to end through the REAL extra close
  {
    const { loadCloseExtra } = require('./test-lib');
    const closeExtra = loadCloseExtra();
    const tn = extraT()[0];
    const d = { paymentHistory: merged };
    closeExtra(d, tn, '2026-09');
    t.eq('END-TO-END extra: paid 100 vs 50 → credit 50 (openingDebt -50)', tn.extraAccounts[0].openingDebt, -50);
  }

  t.section('v2.14.58 — undo of an ACCUMULATED import restores the earlier 230 (Tal\'s live test path)');
  {
    const { loadImportUndo } = require('./test-lib');
    const U = loadImportUndo();
    const J = o => JSON.parse(JSON.stringify(o));
    const before = { tenants: tamiT(), closedMonths: ['2026-08'], closedMonthsExtra: [],
      sentLog: { '9_ספטמבר': 'bank_import_2026-09-02T10:00:00.000Z_230_payer_זהבי תמר' },
      paymentHistory: { '9': [{ month: '2026-09', paid: true, amount: 230, paidAmount: 230, date: '2026-09-02', type: 'bank', name: 'תמי', payerName: 'x' }] },
      importedBankFingerprints: ['fp-2.9'] };
    const patch = { sentLog: { '9_ספטמבר': r2.newSentLog['9_ספטמבר'] },
      paymentHistory: { '9': [{ month: '2026-09', paid: true, amount: 230, paidAmount: 460, date: '2026-09-28', type: 'bank', name: 'תמי', payerName: 'x' }] },
      importedBankFingerprints: ['fp-2.9', 'fp-27.9'] };
    const rec = U.buildImportUndo(before, patch, { source: 'manual', month: '2026-09' });
    const after = Object.assign(J(before), J(patch), { lastImportUndo: rec });
    const plan = U.planImportUndo(after);
    t.eq('undo allowed (no close since)', plan.ok, true);
    const undone = Object.assign(J(after), plan.patch);
    t.eq('undo → sentLog back to 230', amtOf(undone.sentLog['9_ספטמבר']), 230);
    t.eq('undo → history back to 230', undone.paymentHistory['9'][0].paidAmount, 230);
    t.eq('undo → 27.9 fingerprint removed (re-import sees it as new)', undone.importedBankFingerprints.includes('fp-27.9'), false);
    t.eq('undo → 2.9 fingerprint kept', undone.importedBankFingerprints.includes('fp-2.9'), true);
  }

  t.section('v2.14.58 — apply-ambiguous-match: manual_paid parse + history total');
  const rowKeyOf = h => [h.rowIdx, h.amount, h.date||'', h.payerName||'', h.scope||'main'].join('|');
  const mkB = (sl) => ({
    config: { amount: 300 }, closedMonths: [], closedMonthsExtra: [], defaultTariffs: {},
    tenants: [{ id: 'A', name: 'כהן א', customAmount: 300, openingDebt: 0 }, { id: 'B', name: 'כהן ב', customAmount: 300, openingDebt: 0 }],
    paymentHistory: {}, sentLog: sl || {}, importedBankFingerprints: [],
    pendingAmbiguousMatches: [{ rowIdx: 2, amount: 300, date: '10/08/2026', payerName: 'כהן', rawText: 'כהן', scope: 'main',
      candidates: [{ id: 'A', name: 'כהן א' }, { id: 'B', name: 'כהן ב' }] }]
  });
  {
    const b = mkB({ 'A_אוגוסט': 'manual_paid_2026-08-03T10:00:00.000Z_amount_100' });
    loadApplyAmbiguous(b, { rowKey: rowKeyOf(b.pendingAmbiguousMatches[0]), tenantId: 'A', decision: 'assign' });
    t.eq('THE BUG: manual 100 + 300 = 400 (was 2026+300)', amtOf(b.sentLog['A_אוגוסט']), 400);
    t.eq('history record carries the TOTAL (400, not 300)', b.paymentHistory.A.find(r => r.month === '2026-08').paidAmount, 400);
  }
  {
    const b = mkB({ 'A_אוגוסט': 'bank_import_2026-08-02T10:00:00.000Z_230_payer_x' });
    loadApplyAmbiguous(b, { rowKey: rowKeyOf(b.pendingAmbiguousMatches[0]), tenantId: 'A', decision: 'assign' });
    t.eq('bank 230 + 300 → history total 530', b.paymentHistory.A.find(r => r.month === '2026-08').paidAmount, 530);
  }
}

async function v2_14_57_async() {
  t.section('v2.14.57 — WA send-one (REAL route) text');
  const { loadSendOneRoute } = require('./test-lib');
  const m = async d => loadSendOneRoute(d, 9);
  t.eq('THE BUG: credit 100, unpaid',
    await m(C57(-100)), 'ועד בית: 230 |  | קוזזה יתרת זכות: *100 ₪* | זכות 0 | סה"כ 130');
  t.eq('THE BUG: credit 400 covers the month',
    await m(C57(-400)), 'ועד בית: 230 |  | קוזזה יתרת זכות: *230 ₪*\nיתרת זכות: *170 ₪* | זכות 170 | סה"כ 0');
  t.eq('overpay 70 (unchanged shape)',
    await m(C57(0, { '9_ספטמבר': bank(300) })), 'ועד בית: 0 |  | יתרת זכות: *70 ₪* | זכות 70 | סה"כ 0');
  t.eq('THE BUG: credit 100 + partial 100',
    await m(C57(-100, { '9_ספטמבר': bank(100) })), 'ועד בית: 130 |  | קוזזה יתרת זכות: *100 ₪* | זכות 0 | סה"כ 30');
  t.eq('no credit — Tami unchanged',
    await m(C57(230, { '9_ספטמבר': bank(230) })), 'ועד בית: 0 | חוב קודם: *230 ₪* |  | זכות 0 | סה"כ 230');
  t.eq('no credit — unpaid + prior unchanged',
    await m(C57(230)), 'ועד בית: 230 | חוב קודם: *230 ₪* |  | זכות 0 | סה"כ 460');
}


// ════════════════════════════════════════════════════════════════
// v2.14.60 — COLLECTION REPORT (buildCollectionReport) — read-only
// Neve-Yam-shaped fixture: main + extra accounts, dated personal tariff,
// partial / overpay / suspended / quarterly / near-duplicate labels.
// ════════════════════════════════════════════════════════════════
{
  const { loadCloseMonth, loadCloseExtra } = require('./test-lib');
  const R = (d, o) => S.buildCollectionReport(d, Object.assign({ mkNow: '2026-09', emNow: 'ספטמבר' }, o || {}));
  const rec = (month, amount, paidAmount, type, extra) => Object.assign({ month, paid: true, amount, paidAmount, date: '2026-01-01', type, name: '', payerName: '' }, extra || {});
  const BI = a => 'bank_import_2026-09-05T10:00:00.000Z_' + a + '_payer_x';
  const MP = a => 'manual_paid_2026-09-05T10:00:00.000Z_amount_' + a;
  function fixture() {
    return {
      config: { amount: 230 },
      defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
      closedMonths: ['2026-07', '2026-08'], closedMonthsExtra: ['2026-07', '2026-08'],
      tenants: [
        { id: 1, name: 'אבי', aptNumber: '1', openingDebt: 230 },
        { id: 2, name: 'בתיה', aptNumber: '2', customAmount: 350, openingDebt: 300,
          personalTariffs: [{ rate: 300, startDate: '2000-01-01', endDate: '2026-08-15' }, { rate: 350, startDate: '2026-08-15', endDate: null }] },
        { id: 3, name: 'גד', aptNumber: '3', openingDebt: -230 },
        { id: 4, name: 'דנה', aptNumber: '4', suspended: true, openingDebt: 0 },
        { id: 5, name: 'הדס', gushChelka: '12/4', openingDebt: 0,
          extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100, openingDebt: 100 }, { id: 'e2', label: 'מים', amount: 90, frequency: 'quarterly' }] },
        { id: 6, name: 'ורד', aptNumber: '6', openingDebt: 0,
          extraAccounts: [{ id: 'e3', label: ' חשמל', amount: 100 }, { id: 'e4', label: 'חשמל-', amount: 20 }] }
      ],
      paymentHistory: {
        '1': [rec('2026-07', 230, 230, 'bank')],
        '2': [rec('2026-08', 350, 350, 'manual')],
        '3': [rec('2026-07', 230, 460, 'bank', { creditBanked: true }), rec('2026-08', 230, 230, 'bank')],
        '5': [rec('2026-07', 230, 230, 'manual'), rec('2026-08', 230, 230, 'manual')],
        '6': [rec('2026-07', 230, 230, 'bank'), rec('2026-08', 230, 230, 'bank')],
        '5__acc__e1': [rec('2026-07', 100, 100, 'bank')],
        '6__acc__e3': [rec('2026-07', 100, 100, 'bank'), rec('2026-08', 100, 100, 'bank')]
      },
      sentLog: {
        '1_ספטמבר': BI(230), '2_ספטמבר': MP(100), '3_ספטמבר': 'sent_2026-09-01T09:00:00.000Z',
        '5_ספטמבר': MP(230), '6_ספטמבר': BI(230),
        '5__acc__e1_ספטמבר': BI(100), '6__acc__e3_ספטמבר': BI(100),
        // stale last-year key that must NOT be read for a closed month
        '1_אוגוסט': BI(999)
      }
    };
  }
  const acc = (r, key) => r.accounts.find(a => a.key === key);
  const mem = (r, id) => r.members.find(m => String(m.id) === String(id));

  t.section('v2.14.60 — collection report: main account (Jul–Sep, 2 closed + open)');
  {
    const d = fixture();
    const before = JSON.stringify(d);
    const r = R(d, { from: '2026-07', to: '2026-09' });
    t.eq('READ-ONLY: building data unchanged', JSON.stringify(d), before);
    t.eq('range = 3 months', r.range.months, ['2026-07', '2026-08', '2026-09']);
    t.eq('closed months in range', r.closedInRange, ['2026-07', '2026-08']);
    t.eq('open month reported', r.openMonth, '2026-09');
    const m = acc(r, 'main');
    t.eq('main: charged 3760', m.charged, 3760);
    t.eq('main: paid (נגבה בפועל) 2980', m.paid, 2980);
    t.eq('main: covered (כיסוי חיוב) 2750', m.covered, 2750);
    t.eq('main: excess 230 (גד overpaid July)', m.excess, 230);
    t.eq('main: gap 1010 = charged − covered', m.gap, 1010);
    t.eq('main: pct 73.1 (covered/charged, never > 100)', m.pct, 73.1);
    t.eq('main: bank 1840 / manual 1140', [m.bank, m.manual], [1840, 1140]);
    t.eq('main: members 6, payers 5, debtors 3, exempt 1', [m.members, m.payers, m.debtors, m.exempt], [6, 5, 3, 1]);
  }
  t.section('v2.14.60 — per member (the rules behind the numbers)');
  {
    const r = R(fixture(), { from: '2026-07', to: '2026-09' });
    t.eq('אבי: closed Aug with NO record = charged & unpaid (close deleted it)', [mem(r, 1).charged, mem(r, 1).paid, mem(r, 1).gap], [690, 460, 230]);
    t.eq('אבי: stale sentLog "_אוגוסט" NOT read for a closed month', mem(r, 1).paid, 460);
    t.eq('בתיה: Jul charge from DATED tariff 300, Aug frozen 350, Sep live 350', mem(r, 2).charged, 1000);
    t.eq('בתיה: Sep partial 100 → paid 450, gap 550', [mem(r, 2).paid, mem(r, 2).gap], [450, 550]);
    t.eq('גד: overpay counted as paid 690, covered 460, excess 230', [mem(r, 3).paid, mem(r, 3).covered, mem(r, 3).excess], [690, 460, 230]);
    t.eq('גד: a reminder (sent_) is not a payment → gap 230', mem(r, 3).gap, 230);
    t.eq('דנה (suspended): charged 0, gap 0', [mem(r, 4).charged, mem(r, 4).gap, mem(r, 4).suspended], [0, 0, true]);
    t.eq('unit: aptNumber, else gushChelka', [mem(r, 1).unit, mem(r, 5).unit], ['1', '12/4']);
    t.eq('members sorted by gap desc, tie → name (גד 230 before הדס 190)', r.members.slice(0, 4).map(x => x.name + ':' + x.gap), ['בתיה:550', 'אבי:230', 'גד:230', 'הדס:190']);
  }
  t.section('v2.14.60 — extra accounts (main == extra)');
  {
    const r = R(fixture(), { from: '2026-07', to: '2026-09' });
    const el = acc(r, 'x:חשמל');
    t.eq('"חשמל" and " חשמל" grouped into ONE account', !!el && el.members === 2, true);
    t.eq('חשמל: charged 600, paid 500, gap 100', [el.charged, el.paid, el.gap], [600, 500, 100]);
    t.eq('חשמל: closed Aug with no record = unpaid 100 (הדס)', mem(r, 5).gap >= 100, true);
    const w = acc(r, 'x:מים');
    t.eq('מים quarterly: only Sep billed (90), Jul/Aug skipped', [w.charged, w.members], [90, 1]);
    const d4 = acc(r, 'x:חשמל-');
    t.eq('"חשמל-" is its own row (60 unpaid)', [d4.charged, d4.paid], [60, 0]);
    t.eq('near-duplicate label warning (+ v2.14.69 undated-suspension warning for דנה)', r.warnings, [{ type: 'similarLabels', labels: ['חשמל', 'חשמל-'] }, { type: 'suspensionNoDate', names: ['דנה'] }]);
    t.eq('main row first', r.accounts[0].key, 'main');
    t.eq('totals = sum of accounts (4510 charged)', r.totals.charged, 4510);
    t.eq('totals.covered = main + extras', r.totals.covered, 2750 + 500 + 0 + 0);
    t.eq('totals.pct', r.totals.pct, Math.round(3250 / 4510 * 1000) / 10);
  }
  t.section('v2.14.60 — internal consistency');
  {
    const r = R(fixture(), { from: '2026-07', to: '2026-09' });
    const sum = (arr, k) => Math.round(arr.reduce((s, x) => s + x[k], 0) * 100) / 100;
    ['charged', 'paid', 'covered', 'gap'].forEach(k => {
      t.eq('Σ members.' + k + ' == totals.' + k, sum(r.members, k), r.totals[k]);
    });
    ['charged', 'paid', 'covered'].forEach(k => {
      t.eq('Σ monthly.' + k + ' == totals.' + k, sum(r.monthly, k), r.totals[k]);
    });
    t.eq('covered never exceeds charged per account', r.accounts.every(a => a.covered <= a.charged), true);
  }
  t.section('v2.14.60 — member drill-down');
  {
    const r = R(fixture(), { from: '2026-07', to: '2026-09', tenantId: '2' });
    t.eq('detail returned for the chosen member only', r.member && r.member.name, 'בתיה');
    t.eq('detail rows: 3 months of main', r.member.rows.map(x => x.month + ':' + x.status), ['2026-07:unpaid', '2026-08:paid', '2026-09:partial']);
    t.eq('detail row source', r.member.rows.map(x => x.source), [null, 'manual', 'manual']);
    const S2 = S.splitCurrentMonthDebt(fixture(), fixture().tenants[1], '2026-09', 'ספטמבר', null);
    t.eq('owedNow CONSUMED from splitCurrentMonthDebt', r.member.owedNow, S2.owedNow);
    const r5 = R(fixture(), { from: '2026-07', to: '2026-09', tenantId: 5 });
    t.eq('member with extras: rows include each account', [...new Set(r5.member.rows.map(x => x.account))], ['main', 'x:חשמל', 'x:מים']);
    t.eq('no tenantId → member null', R(fixture(), { from: '2026-07', to: '2026-09' }).member, null);
  }
  t.section('v2.14.60 — range clamping, building start, member start');
  {
    const r = R(fixture(), { from: '2025-01', to: '2026-12' });
    t.eq('from clamped to building start (first closed month)', r.range.from, '2026-07');
    t.eq('to clamped to the open month', r.range.to, '2026-09');
    t.eq('requested range echoed', [r.range.requestedFrom, r.range.requestedTo], ['2025-01', '2026-12']);
    t.eq('invalid range → no months', R(fixture(), { from: '2026-09', to: '2026-07' }).range.months, []);
    const d = fixture();
    const newId = new Date(2026, 7, 10, 12).getTime();   // created 10 Aug 2026
    d.tenants.push({ id: newId, name: 'חדש', openingDebt: 0 });
    const rn = R(d, { from: '2026-07', to: '2026-09' });
    t.eq('member created in Aug is NOT charged for Jul', mem(rn, newId).charged, 460);
    t.eq('member start month exposed', mem(rn, newId).startMonth, '2026-08');
    d.paymentHistory[String(newId)] = [rec('2026-07', 230, 230, 'bank')];
    t.eq('…unless they have an earlier paid record (backfilled) → Jul counted', mem(R(d, { from: '2026-07', to: '2026-09' }), newId).charged, 690);
    t.eq('small legacy ids are not treated as timestamps', S.crTenantCreatedMonth({ id: 5 }), null);
    t.eq('building with no history → starts at the open month', S.crBuildingStartMonth({}, '2026-09'), '2026-09');
  }
  t.section('v2.14.60 — suspended edge cases');
  {
    const d = fixture();
    d.sentLog['4_ספטמבר'] = MP(100);
    const r = R(d, { from: '2026-09', to: '2026-09' });
    t.eq('suspended partial payer: charged 0 but cash 100 still "נגבה בפועל"', [mem(r, 4).charged, mem(r, 4).paid], [0, 100]);
    d.sentLog['4_ספטמבר'] = MP(230);
    t.eq('suspended who paid in full: charged normally (like /api/data)', mem(R(d, { from: '2026-09', to: '2026-09' }), 4).charged, 230);
    const d2 = fixture(); d2.tenants[4].extraAccounts[0].suspended = true;
    const r2 = R(d2, { from: '2026-07', to: '2026-09' });
    t.eq('suspended EXTRA: unpaid Aug exempt, paid months still charged', acc(r2, 'x:חשמל').charged, 500);
    t.eq('suspended EXTRA counted in exempt', acc(r2, 'x:חשמל').exempt, 1);
    const d3 = fixture(); d3.tenants[4].extraAccounts[0].active = false;
    t.eq('inactive extra account skipped', acc(R(d3, { from: '2026-07', to: '2026-09' }), 'x:חשמל').members, 1);
  }
  t.section('v2.14.61 — allRows (print / Excel detail)');
  {
    const plain = R(fixture(), { from: '2026-07', to: '2026-09' });
    t.eq('default: members carry NO rows (light payload)', plain.members.some(m => 'rows' in m), false);
    const full = R(fixture(), { from: '2026-07', to: '2026-09', allRows: true });
    t.eq('allRows: every member carries rows', full.members.every(m => Array.isArray(m.rows)), true);
    const r2 = n => Math.round(n * 100) / 100;
    t.eq('allRows: Σ rows == member figures (every member)', full.members.every(m =>
      ['charged', 'paid', 'covered', 'gap'].every(k => r2(m.rows.reduce((s, x) => s + x[k], 0)) === m[k])), true);
    t.eq('allRows: totals unchanged', full.totals, plain.totals);
    t.eq('allRows: הדס rows = 3 main + 3 חשמל + 1 מים', full.members.find(m => m.id === 5).rows.length, 7);
    t.eq('allRows: member created later has no rows before its start', (() => {
      const d = fixture(); const id = new Date(2026, 7, 10, 12).getTime(); d.tenants.push({ id, name: 'חדש' });
      return R(d, { from: '2026-07', to: '2026-09', allRows: true }).members.find(m => m.id === id).rows.map(x => x.month);
    })(), ['2026-08', '2026-09']);
    const withM = R(fixture(), { from: '2026-07', to: '2026-09', allRows: true, tenantId: 2 });
    t.eq('allRows + tenantId: drill-down still returned', withM.member.rows.length, 3);
  }
  t.section('v2.14.63 — extraAccountBalance (as of now)');
  {
    const B = (acc, extra) => S.extraAccountBalance(Object.assign({ sentLog: {}, paymentHistory: {}, closedMonthsExtra: [] }, extra || {}),
      { id: 9 }, Object.assign({ id: 'e1', label: 'חשמל', amount: 100 }, acc), '2026-09', 'ספטמבר');
    const SL = v => ({ sentLog: { '9__acc__e1_ספטמבר': v } });
    t.eq('credit 1000, open month unpaid → credit 900', B({ openingDebt: -1000 }), { debt: 0, credit: 900 });
    t.eq('credit 1000, paid 100 → credit 1000', B({ openingDebt: -1000 }, SL(BI(100))), { debt: 0, credit: 1000 });
    t.eq('clean, overpaid 300 → live credit 200', B({ openingDebt: 0 }, SL(BI(300))), { debt: 0, credit: 200 });
    t.eq('debtor 50, month unpaid → debt 150', B({ openingDebt: 50 }), { debt: 150, credit: 0 });
    t.eq('partial 40 of 100 → debt 60', B({ openingDebt: 0 }, SL(MP(40))), { debt: 60, credit: 0 });
    t.eq('legacy payment value without amount → full', B({ openingDebt: 0 }, SL('bank_import_x')), { debt: 0, credit: 0 });
    t.eq('suspended, unpaid → exempt (credit untouched)', B({ openingDebt: -1000, suspended: true }), { debt: 0, credit: 1000 });
    t.eq('quarterly, Sep IS billing → charged', B({ openingDebt: 0, frequency: 'quarterly' }), { debt: 100, credit: 0 });
    t.eq('yearly, Sep not billing → nothing', B({ openingDebt: -50, frequency: 'yearly' }), { debt: 0, credit: 50 });
    t.eq('unpaid history record of an unclosed month is added', B({ openingDebt: 0 },
      { paymentHistory: { '9__acc__e1': [{ month: '2026-08', paid: false, amount: 100, type: 'manual' }] } }), { debt: 200, credit: 0 });
    t.eq('wa_sent record ignored', B({ openingDebt: 0 },
      { paymentHistory: { '9__acc__e1': [{ month: '2026-08', paid: false, amount: 100, type: 'wa_sent' }] } }), { debt: 100, credit: 0 });
    t.eq('current month already closed → only the banked balance', B({ openingDebt: -300 }, { closedMonthsExtra: ['2026-09'] }), { debt: 0, credit: 300 });
    t.eq('inactive → null', B({ active: false }), null);
  }
  t.section('v2.14.63 — report balances: consumed, per member / account / building');
  {
    const d = fixture();
    const r = R(d, { from: '2026-07', to: '2026-09' });
    const tn = id => d.tenants.find(x => x.id === id);
    [1, 2, 3, 4, 5, 6].forEach(id => {
      const sp = S.splitCurrentMonthDebt(fixture(), tn(id), '2026-09', 'ספטמבר', null);
      const mb = mem(r, id).balance.accounts.find(a => a.key === 'main');
      t.eq('member ' + id + ': main balance CONSUMED from splitCurrentMonthDebt', [mb.debt, mb.credit], [sp.owedNow, sp.creditLeft]);
    });
    t.eq('גד (credit 230 covers Sep) → balanced', [mem(r, 3).balance.debt, mem(r, 3).balance.credit], [0, 0]);
    t.eq('הדס extras: חשמל 100 (carried) + מים 90 (quarterly Sep) → debt 190', mem(r, 5).balance.debt, 190);
    t.eq('הדס balance lists main + each extra with a balance', mem(r, 5).balance.accounts.map(a => a.key + ':' + a.debt), ['main:0', 'x:חשמל:100', 'x:מים:90']);
    t.eq('ורד: " חשמל" paid → not listed, "חשמל-" 20 → debt 20', [mem(r, 6).balance.debt, mem(r, 6).balance.accounts.map(a => a.key)], [20, ['main', 'x:חשמל-']]);
    t.eq('account openDebt/credit = Σ member balances', r.accounts.every(a => {
      const sd = Math.round(r.members.reduce((x, m) => x + ((m.balance.accounts.find(b => b.key === a.key) || {}).debt || 0), 0) * 100) / 100;
      const sc = Math.round(r.members.reduce((x, m) => x + ((m.balance.accounts.find(b => b.key === a.key) || {}).credit || 0), 0) * 100) / 100;
      return sd === a.openDebt && sc === a.credit;
    }), true);
    t.eq('totals.balanceDebt = Σ members debt', r.totals.balanceDebt, Math.round(r.members.reduce((x, m) => x + m.balance.debt, 0) * 100) / 100);
    t.eq('totals.balanceNet = debt − credit', r.totals.balanceNet, Math.round((r.totals.balanceDebt - r.totals.balanceCredit) * 100) / 100);
    t.eq('totals.debtors counts members with debt', r.totals.debtors, r.members.filter(m => m.balance.debt > 0).length);
    t.eq('balance is range-independent (July-only report, same balances)', R(fixture(), { from: '2026-07', to: '2026-07' }).totals.balanceDebt, r.totals.balanceDebt);
    const rj = R(fixture(), { from: '2026-07', to: '2026-07' });
    t.eq('account with a balance but no rows in range still listed (מים, July)', !!rj.accounts.find(a => a.key === 'x:מים' && a.members === 0 && a.openDebt === 90), true);
  }
  t.section('v2.14.63 — the prepaid member: gap in range, but credit today');
  {
    const d = fixture();
    d.tenants.push({ id: 7, name: 'מראש', openingDebt: -2530 });   // prepaid, nothing recorded in Sep
    const r = R(d, { from: '2026-09', to: '2026-09' });
    const m7 = mem(r, 7);
    t.eq('Sep: charged 230, paid 0 → gap 230 (honest cash view)', [m7.charged, m7.paid, m7.gap], [230, 0, 230]);
    t.eq('balance today: no debt, credit 2300 (2530 − Sep)', [m7.balance.debt, m7.balance.credit], [0, 2300]);
    t.eq('building credit total includes it', r.totals.balanceCredit >= 2300 && r.totals.inCredit >= 1, true);
    const withM = R(d, { from: '2026-09', to: '2026-09', tenantId: 7 });
    t.eq('drill-down carries the same balance', withM.member.balance, m7.balance);
  }
  t.section('v2.14.60 — END-TO-END: the same month reports the same before and after the REAL month-close');
  {
    // August still OPEN (mkNow 2026-08). Payments live in sentLog + synced history.
    const open = {
      config: { amount: 230 },
      defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
      closedMonths: ['2026-07'], closedMonthsExtra: ['2026-07'],
      tenants: [
        { id: 1, name: 'full', openingDebt: 0 },
        { id: 2, name: 'none', openingDebt: 0 },
        { id: 3, name: 'partial', openingDebt: 0 },
        { id: 4, name: 'over', openingDebt: 230 },
        { id: 5, name: 'reminded', openingDebt: 0,
          extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100 }, { id: 'e2', label: 'חניה', amount: 50 }] }
      ],
      paymentHistory: {
        '1': [rec('2026-07', 230, 230, 'bank'), rec('2026-08', 230, 230, 'bank')],
        '3': [rec('2026-08', 230, 100, 'manual')],
        '4': [rec('2026-08', 230, 460, 'bank')],
        '5': [{ month: '2026-08', paid: false, amount: 230, paidAmount: 230, type: 'wa_sent' }],
        '5__acc__e1': [rec('2026-08', 100, 100, 'bank')]
      },
      sentLog: { '1_אוגוסט': BI(230), '3_אוגוסט': MP(100), '4_אוגוסט': BI(460), '5_אוגוסט': 'sent_x',
                 '5__acc__e1_אוגוסט': BI(100) }
    };
    const pre = S.buildCollectionReport(open, { from: '2026-08', to: '2026-08', mkNow: '2026-08', emNow: 'אוגוסט' });
    const d = JSON.parse(JSON.stringify(open));
    const cm = loadCloseMonth(d);
    cm.runForBuilding(d, '2026-08', 'אוגוסט');
    const closeExtra = loadCloseExtra();
    d.tenants.forEach(tn => closeExtra(d, tn, '2026-08'));
    d.closedMonthsExtra.push('2026-08');
    t.eq('real close ran: Aug now closed', d.closedMonths.includes('2026-08'), true);
    t.eq('real close deleted the unpaid record (none has no Aug record)', (d.paymentHistory['2'] || []).some(r => r.month === '2026-08'), false);
    const post = S.buildCollectionReport(d, { from: '2026-08', to: '2026-08', mkNow: '2026-09', emNow: 'ספטמבר' });
    const pick = r => r.members.map(m => [m.name, m.charged, m.paid, m.covered, m.gap]).sort();
    t.eq('per-member figures identical before/after close', pick(post), pick(pre));
    t.eq('account figures identical before/after close', post.accounts.map(a => [a.key, a.charged, a.paid, a.covered, a.gap]),
      pre.accounts.map(a => [a.key, a.charged, a.paid, a.covered, a.gap]));
    t.eq('Aug totals: charged 5×230+150, covered 230+0+100+230+0+100', [post.totals.charged, post.totals.covered], [1300, 660]);
    t.eq('Aug paid (cash) 230+100+460+100', post.totals.paid, 890);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.62 — month-close CONSUMES a credit instead of wiping it
// (Tal, 2026-09-30: a member who prepaid a year became a debtor at the
// first close without a payment). REAL closeMonthUnpaidForBuilding +
// closeExtraAccountsUnpaid + /api/apply-closed-month-payment.
// ════════════════════════════════════════════════════════════════
{
  const { loadCloseMonth, loadCloseExtra, loadApplyClosedMonth } = require('./test-lib');
  const closeExtra = loadCloseExtra();
  const BIa = a => 'bank_import_2026-09-03T10:00:00.000Z_' + a + '_payer_x';
  const mk = over => Object.assign({
    config: { amount: 230 }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    closedMonths: ['2026-08'], closedMonthsExtra: ['2026-08'], sentLog: {}, paymentHistory: {}
  }, over);
  const close = (d, key, heb) => { loadCloseMonth(d).runForBuilding(d, key, heb); d.tenants.forEach(tn => closeExtra(d, tn, key)); };

  t.section('v2.14.62 — THE BUG: prepaid a year (12×230) in September');
  {
    const d = mk({
      tenants: [{ id: 1, name: 'מראש', openingDebt: 0 }],
      paymentHistory: { '1': [{ month: '2026-09', paid: true, amount: 230, paidAmount: 2760, type: 'bank' }] },
      sentLog: { '1_ספטמבר': BIa(2760) }
    });
    close(d, '2026-09', 'ספטמבר');
    t.eq('after Sep close: credit 2530 (overpay branch, unchanged)', d.tenants[0].openingDebt, -2530);
    close(d, '2026-10', 'אוקטובר');
    t.eq('after Oct close (nothing paid): credit 2300 — was: DEBT 230', d.tenants[0].openingDebt, -2300);
    close(d, '2026-11', 'נובמבר');
    t.eq('after Nov close: credit 2070 — was: debt 460', d.tenants[0].openingDebt, -2070);
    t.eq('getCreditBalance = 2070', S.getCreditBalance(d, '1'), 2070);
    t.eq('calcTotalDebt = 0', S.calcTotalDebt(d, '1', '2026-12'), 0);
    for (let m = 12; m <= 20; m++) {
      const y = m <= 12 ? 2026 : 2027, mm = m <= 12 ? m : m - 12;
      close(d, y + '-' + String(mm).padStart(2, '0'), S.HEBREW_MONTHS[mm - 1]);
    }
    t.eq('after 11 more closes (Oct..Aug): credit fully used → 0', d.tenants[0].openingDebt, 0);
    close(d, '2027-09', 'ספטמבר');
    t.eq('13th month unpaid → normal debt 230', d.tenants[0].openingDebt, 230);
  }
  t.section('v2.14.62 — main account: every branch');
  {
    const d = mk({ tenants: [{ id: 1, openingDebt: -100 }] });
    close(d, '2026-09', 'ספטמבר');
    t.eq('credit 100 < charge 230 → debt 130', d.tenants[0].openingDebt, 130);
    const d2 = mk({ tenants: [{ id: 1, openingDebt: 230 }] });
    close(d2, '2026-09', 'ספטמבר');
    t.eq('REGRESSION: debtor 230 unpaid → 460 (unchanged)', d2.tenants[0].openingDebt, 460);
    const d3 = mk({ tenants: [{ id: 1, openingDebt: 0 }] });
    close(d3, '2026-09', 'ספטמבר');
    t.eq('REGRESSION: clean 0 unpaid → 230 (unchanged)', d3.tenants[0].openingDebt, 230);
    const d4 = mk({ tenants: [{ id: 1, openingDebt: -500 }],
      paymentHistory: { '1': [{ month: '2026-09', paid: false, amount: 230, paidAmount: 230, type: 'wa_sent' }] } });
    close(d4, '2026-09', 'ספטמבר');
    t.eq('unpaid-RECORD branch: credit 500 → 270', d4.tenants[0].openingDebt, -270);
    t.eq('unpaid-record branch still deletes the record', d4.paymentHistory['1'].length, 0);
    const d5 = mk({ tenants: [{ id: 1, openingDebt: -500, customAmount: 350 }] });
    close(d5, '2026-09', 'ספטמבר');
    t.eq('personal fee 350: credit 500 → 150', d5.tenants[0].openingDebt, -150);
    const d6 = mk({ tenants: [{ id: 1, openingDebt: -500, suspended: true }] });
    close(d6, '2026-09', 'ספטמבר');
    t.eq('suspended: credit untouched', d6.tenants[0].openingDebt, -500);
    const d7 = mk({ tenants: [{ id: 1, openingDebt: -500 }], closedMonths: ['2026-08', '2026-09'] });
    close(d7, '2026-09', 'ספטמבר');
    t.eq('idempotent: already-closed month → credit untouched', d7.tenants[0].openingDebt, -500);
    const d8 = mk({ tenants: [{ id: 1, openingDebt: -500 }],
      paymentHistory: { '1': [{ month: '2026-09', paid: true, amount: 230, paidAmount: 100, type: 'manual' }] },
      sentLog: { '1_ספטמבר': 'manual_paid_2026-09-05T10:00:00.000Z_amount_100' } });
    close(d8, '2026-09', 'ספטמבר');
    t.eq('partial 100/230 on credit 500 → 370 (branch never clamped)', d8.tenants[0].openingDebt, -370);
  }
  t.section('v2.14.62 — extra accounts (main == extra)');
  {
    const d = mk({ tenants: [{ id: 1, openingDebt: 0, extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100, openingDebt: -1100 }] }] });
    close(d, '2026-09', 'ספטמבר');
    t.eq('no record: credit 1100 → 1000 — was: DEBT 100', d.tenants[0].extraAccounts[0].openingDebt, -1000);
    d.paymentHistory['1__acc__e1'] = [{ month: '2026-10', paid: false, amount: 100, type: 'wa_sent' }];
    close(d, '2026-10', 'אוקטובר');
    t.eq('unpaid-record branch: 1000 → 900', d.tenants[0].extraAccounts[0].openingDebt, -900);
    const d2 = mk({ tenants: [{ id: 1, openingDebt: 0, extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100, openingDebt: 50 }] }] });
    close(d2, '2026-09', 'ספטמבר');
    t.eq('REGRESSION: extra debtor 50 → 150 (unchanged)', d2.tenants[0].extraAccounts[0].openingDebt, 150);
    const d3 = mk({ tenants: [{ id: 1, openingDebt: 0, extraAccounts: [{ id: 'e1', label: 'מים', amount: 90, frequency: 'quarterly', openingDebt: -200 }] }] });
    close(d3, '2026-10', 'אוקטובר');
    t.eq('quarterly, non-billing month: credit untouched', d3.tenants[0].extraAccounts[0].openingDebt, -200);
    const d4 = mk({ tenants: [{ id: 1, openingDebt: 0, extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100, openingDebt: -300, suspended: true }] }] });
    close(d4, '2026-09', 'ספטמבר');
    t.eq('suspended extra: credit untouched', d4.tenants[0].extraAccounts[0].openingDebt, -300);
  }
  t.section('v2.14.62 — a late payment for a month closed on top of a credit restores it');
  {
    const d = mk({ tenants: [{ id: 'R', name: 'ר', customAmount: 230, openingDebt: -2530 }], paymentHistory: { R: [] } });
    close(d, '2026-09', 'ספטמבר');
    t.eq('Sep closed unpaid on credit 2530 → 2300', d.tenants[0].openingDebt, -2300);
    const r = loadApplyClosedMonth(d, { tenantId: 'R', month: '2026-09', scope: 'main', paidAmount: 230, payerName: 'ר' });
    t.eq('late Sep payment applied', r.result && r.result.applied, true);
    t.eq('credit back to 2530 (no floor, no double count)', d.tenants[0].openingDebt, -2530);
    const r2 = loadApplyClosedMonth(d, { tenantId: 'R', month: '2026-09', scope: 'main', paidAmount: 230 });
    t.eq('second approval is a NO-OP (receipt)', [r2.result.applied, d.tenants[0].openingDebt], [false, -2530]);
  }
  t.section('v2.14.62 — screens agree after the close (consume path)');
  {
    const d = mk({
      tenants: [{ id: 1, name: 'מראש', openingDebt: 0 }],
      paymentHistory: { '1': [{ month: '2026-09', paid: true, amount: 230, paidAmount: 2760, type: 'bank' }] },
      sentLog: { '1_ספטמבר': BIa(2760) }
    });
    close(d, '2026-09', 'ספטמבר'); close(d, '2026-10', 'אוקטובר');
    const sp = S.splitCurrentMonthDebt(d, d.tenants[0], '2026-11', 'נובמבר', null);
    t.eq('November open: owedNow 0 (credit covers)', sp.owedNow, 0);
    t.eq('November open: creditLeft 2070 after this month', sp.creditLeft, 2070);
  }
}


// v2.14.62 — scripts/check-credit-at-risk.js (read-only) — EXECUTED on a temp DATA_DIR
{
  const cp = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpcr-'));
  const b = { config: { amount: 230, buildingName: 'בדיקה' }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    closedMonths: ['2026-07', '2026-08'],
    tenants: [
      { id: 1, name: 'רוני', openingDebt: -239 },
      { id: 2, name: 'שילם', openingDebt: -500 },
      { id: 3, name: 'חייב', openingDebt: 230 },
      { id: 4, name: 'מושהה', openingDebt: -300, suspended: true },
      { id: 5, name: 'עבר', openingDebt: 230, extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100, openingDebt: -400 }] }],
    paymentHistory: { '2': [{ month: '2026-09', paid: true, amount: 230, paidAmount: 230, type: 'bank' }],
      '5': [{ month: '2026-07', paid: true, amount: 230, paidAmount: 690, type: 'bank', creditBanked: true, debtOffset: { newCredit: 460 } }] },
    sentLog: { '2_ספטמבר': 'bank_import_2026-09-03T10:00:00.000Z_230_payer_x' } };
  const file = path.join(dir, 'B1.json');
  fs.writeFileSync(file, JSON.stringify(b));
  fs.writeFileSync(path.join(dir, 'users.json'), '[]');
  const before = fs.readFileSync(file, 'utf8');
  const out = cp.execFileSync('node', [path.join(__dirname, 'check-credit-at-risk.js'), 'B1', '--month', '2026-09'],
    { env: Object.assign({}, process.env, { DATA_DIR: dir }), encoding: 'utf8' });
  t.section('v2.14.62 — check-credit-at-risk.js');
  t.eq('READ-ONLY: data file unchanged', fs.readFileSync(file, 'utf8'), before);
  t.eq('רוני: old wipes to debt 230, fixed keeps credit 9', out.includes('רוני · ראשי: היום זכות 239 → בקוד הישן חוב 230 | בקוד המתוקן זכות 9'), true);
  t.eq('extra account listed (credit 400 → old debt 100 / fixed credit 300)', out.includes('עבר · חשמל: היום זכות 400 → בקוד הישן חוב 100 | בקוד המתוקן זכות 300'), true);
  t.eq('member who paid Sep NOT listed', out.includes('שילם ·'), false);
  t.eq('plain debtor NOT listed', out.includes('חייב ·'), false);
  t.eq('suspended NOT listed', out.includes('מושהה ·'), false);
  t.eq('past-wipe heuristic flags "עבר"', out.includes('🔎 עבר: נצברה זכות 460 בסגירת 2026-07'), true);
  t.eq('summary counts', out.includes('סיכום: 1 בניינים · 2 חשבונות שהסגירה הבאה משפיעה עליהם · 1 חשדות מהעבר.'), true);
  const all = cp.execFileSync('node', [path.join(__dirname, 'check-credit-at-risk.js'), '--all', '--month', '2026-09'],
    { env: Object.assign({}, process.env, { DATA_DIR: dir }), encoding: 'utf8' });
  t.eq('--all skips non-building files (users.json)', all.includes('סיכום: 1 בניינים'), true);
  fs.rmSync(dir, { recursive: true, force: true });
}


// ════════════════════════════════════════════════════════════════
// v2.14.64 — 0c stage 2: ONE source for extra-account money (extraAccountSplit)
// consumed by: report, WA {חשבונות}, auto-send, חייבים חריגים detail,
// /api/accounts-status, /api/tenant-accounts, tenant portal.
// ════════════════════════════════════════════════════════════════
const v2_14_64_async = async () => {
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const BIx = a => 'bank_import_2026-09-03T10:00:00.000Z_' + a + '_payer_x';
  const MPx = a => 'manual_paid_2026-09-03T10:00:00.000Z_amount_' + a;
  // config.manualMonth pins the active month to ספטמבר 2026 (current year) for every consumer.
  const base = over => Object.assign({ config: { amount: 230, manualMonth: 'ספטמבר' }, closedMonths: [], closedMonthsExtra: [],
    paymentHistory: {}, sentLog: {}, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }] }, over);
  const MK = S.getMonthKey({ manualMonth: 'ספטמבר' }), EM = 'ספטמבר';
  const SP = (d, acc) => S.extraAccountSplit(d, { id: 9 }, acc, MK, EM);
  const A = o => Object.assign({ id: 'e1', label: 'חשמל', amount: 100 }, o);
  const slx = (v) => ({ sentLog: { ['9__acc__e1_' + EM]: v } });

  t.section('v2.14.64 — extraAccountSplit: every state');
  const pick = x => x && [x.status, x.owedCurrent, x.owedPrior, x.owedNow, x.creditLeft, x.creditApplied];
  t.eq('plain unpaid', pick(SP(base(), A({}))), ['unpaid', 100, 0, 100, 0, 0]);
  t.eq('unpaid + carried debt 50', pick(SP(base(), A({ openingDebt: 50 }))), ['unpaid', 100, 50, 150, 0, 0]);
  t.eq('credit 1000 covers the month', pick(SP(base(), A({ openingDebt: -1000 }))), ['covered', 0, 0, 0, 900, 100]);
  t.eq('credit 30 < month 100 → owes 70', pick(SP(base(), A({ openingDebt: -30 }))), ['unpaid', 70, 0, 70, 0, 30]);
  t.eq('partial 40 of 100', pick(SP(base(slx(MPx(40))), A({}))), ['partial', 60, 0, 60, 0, 0]);
  t.eq('overpaid 300 → live credit 200', pick(SP(base(slx(BIx(300))), A({}))), ['paid', 0, 0, 0, 200, 0]);
  t.eq('paid month + carried debt 50', pick(SP(base(slx(BIx(100))), A({ openingDebt: 50 }))), ['paid', 0, 50, 50, 0, 0]);
  t.eq('quarterly, Sep IS billing', pick(SP(base(), A({ frequency: 'quarterly' }))), ['unpaid', 100, 0, 100, 0, 0]);
  t.eq('yearly, Sep not billing', pick(SP(base(), A({ frequency: 'yearly' }))), ['notBilling', 0, 0, 0, 0, 0]);
  t.eq('yearly, not billing, carried debt 80', pick(SP(base(), A({ frequency: 'yearly', openingDebt: 80 }))), ['notBilling', 0, 80, 80, 0, 0]);
  t.eq('suspended, unpaid → exempt, carried debt kept (3A)', pick(SP(base(), A({ suspended: true, openingDebt: 50 }))), ['exempt', 0, 50, 50, 0, 0]);
  t.eq('suspended, paid in full → normal paid', pick(SP(base(slx(BIx(100))), A({ suspended: true }))), ['paid', 0, 0, 0, 0, 0]);
  t.eq('month already closed → only carried', pick(SP(base({ closedMonthsExtra: [MK] }), A({ openingDebt: -300 }))), ['notBilling', 0, 0, 0, 300, 0]);
  t.eq('inactive → null', SP(base(), A({ active: false })), null);
  const states = [A({}), A({ openingDebt: 50 }), A({ openingDebt: -1000 }), A({ openingDebt: -30 }), A({ frequency: 'yearly', openingDebt: 80 })];
  t.eq('invariant: owedCurrent + owedPrior == owedNow (all states)', states.every(a => { const x = SP(base(), a); return Math.round((x.owedCurrent + x.owedPrior) * 100) === Math.round(x.owedNow * 100); }), true);
  t.eq('extraAccountBalance == {owedNow, creditLeft} (report API unchanged)', states.every(a => {
    const x = SP(base(), a), b = S.extraAccountBalance(base(), { id: 9 }, a, MK, EM); return b.debt === x.owedNow && b.credit === x.creditLeft; }), true);

  // WA {חשבונות} block — the REAL buildAccountsBlock with its real dependencies
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  const WA = lib.runInSandbox(months + '\n' + lib.extractFunctions(src, ['payerSlotResolve', 'resolvePayerPhone', 'buildAccountsBlock', 'extraAccountSplit', 'extraMonthKeyFor',
    'ilDay', 'getMonthKey', 'hebMonthToMonthKey', 'sentLogIsPayment', 'parseSentLogAmount'].concat(lib.EXTRA_AMOUNT_FNS)) + 'module.exports={buildAccountsBlock};');
  const block = (d, accs) => WA.buildAccountsBlock(d, { id: 9, name: 'x', extraAccounts: accs }, EM).block;
  t.section('v2.14.64 — WA {חשבונות}: byte-identical where it was right, fixed where it was wrong');
  t.eq('unpaid → "• חשמל: *100 ₪*" (unchanged)', block(base(), [A({})]), '\n• חשמל: *100 ₪*');
  t.eq('carried debt → same old format (unchanged)', block(base(), [A({ openingDebt: 50 })]), '\n• חשמל: *100 ₪* + חוב קודם 50 ₪ = *150 ₪*');
  t.eq('paid, nothing carried → no line (unchanged)', block(base(slx(BIx(100))), [A({})]), '');
  // v2.14.79 (1ו, ז3-A) — CHANGED ON PURPOSE: a suspended account's carried debt is shown
  // (parity with a suspended main account); the month itself stays exempt.
  t.eq('suspended → carried debt line only (ז3-A, was: no line)', block(base(), [A({ suspended: true, openingDebt: 50 })]), '\n• חשמל: חוב קודם *50 ₪*');
  t.eq('suspended, nothing carried → no line', block(base(), [A({ suspended: true })]), '');
  t.eq('FIX: credit covers → no line (was "*100 ₪*")', block(base(), [A({ openingDebt: -1000 })]), '');
  t.eq('FIX: credit 30 → "*70 ₪*" (was 100)', block(base(), [A({ openingDebt: -30 })]), '\n• חשמל: *70 ₪*');
  t.eq('FIX: yearly, not billing → no line (was billed monthly)', block(base(), [A({ frequency: 'yearly' })]), '');
  t.eq('FIX: partial 40 → "*60 ₪*" (was hidden as paid)', block(base(slx(MPx(40))), [A({})]), '\n• חשמל: *60 ₪*');
  t.eq('FIX: paid month but carried debt → "חוב קודם *50 ₪*" (was hidden)', block(base(slx(BIx(100))), [A({ openingDebt: 50 })]), '\n• חשמל: חוב קודם *50 ₪*');

  t.section('v2.14.64 — auto-send decision (tenantOwesActiveExtra / autoSendShouldRemind)');
  const owes = (d, accs) => S.tenantOwesActiveExtra(d, { id: 9, extraAccounts: accs }, EM);
  t.eq('unpaid → owes (unchanged)', owes(base(), [A({})]), true);
  t.eq('paid → no (unchanged)', owes(base(slx(BIx(100))), [A({})]), false);
  t.eq('FIX: credit covers → no (was yes: a prepaid member got reminders)', owes(base(), [A({ openingDebt: -1000 })]), false);
  t.eq('FIX: not a billing month → no', owes(base(), [A({ frequency: 'yearly' })]), false);
  t.eq('FIX: partial → yes', owes(base(slx(MPx(40))), [A({})]), true);
  t.eq('paid + only carried debt → no (same rule as the main account)', owes(base(slx(BIx(100))), [A({ openingDebt: 50 })]), false);
  const tnS = { id: 9, name: 'מושהה', suspended: true, extraAccounts: [A({ openingDebt: -1000 })] };
  t.eq('suspended main + extra covered by credit → SKIP (was: remind)', S.autoSendShouldRemind(base({ tenants: [tnS] }), tnS, MK), false);

  t.section('v2.14.64 — חייבים חריגים detail: total == owedNow, lines add up');
  const det = (d, accs) => S.buildDebtDetail(d, { id: 9, name: 'x', openingDebt: 0, extraAccounts: accs }, MK).accounts;
  { const a = det(base(), [A({ openingDebt: -30 })])[0];
    t.eq('credit 30: total 70', a.total, 70);
    t.eq('credit 30: creditApplied line', a.creditApplied, 30);
    t.eq('credit 30: months 100 − credit 30 == total', a.months.reduce((x, m) => x + m.amount, 0) + a.openingDebt - (a.creditApplied || 0), a.total); }
  t.eq('credit covers → account not listed', det(base(), [A({ openingDebt: -1000 })]).length, 0);
  t.eq('partial 40 → current month 60 (was 0: hidden)', det(base(slx(MPx(40))), [A({})])[0].months.map(m => m.amount), [60]);
  t.eq('yearly not billing, carried 80 → no month line, total 80', (() => { const a = det(base(), [A({ frequency: 'yearly', openingDebt: 80 })])[0]; return [a.months.length, a.openingDebt, a.total]; })(), [0, 80, 80]);
  t.eq('suspended with carried debt → carried only (0c: month exempt)', (() => { const a = det(base(), [A({ suspended: true, openingDebt: 50 })])[0]; return [a.months.length, a.total]; })(), [0, 50]);
  t.eq('detail block prints the credit line', S.buildDebtDetailBlock({ months: [], accounts: det(base(), [A({ openingDebt: -30 })]) }).includes('◦ קוזזה יתרת זכות: *-30 ₪*'), true);

  // Route runners (REAL handler bodies)
  const route = (head, d, params) => {
    const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head);
    const body = src.slice(st + head.length, src.indexOf('\n});\n', st));
    const g = Object.assign({}, S, { loadTenantData: () => d });
    const names = Object.keys(g); let out;
    new Function(...names, 'req', 'res', body)(...names.map(n => g[n]), { params: params || {}, user: { tenantId: 'B' } }, { json: o => { out = o; }, status() { return this; } });
    return out;
  };
  const ACC = [A({ id: 'c', label: 'מכוסה', openingDebt: -1000 }), A({ id: 'p', label: 'חלקי' }), A({ id: 'y', label: 'שנתי', frequency: 'yearly', openingDebt: 80 }),
               A({ id: 'd', label: 'חייב', openingDebt: 50 }), A({ id: 's', label: 'מושהה', suspended: true, openingDebt: 20 }), A({ id: 'k', label: 'זכות30', openingDebt: -30 })];
  const D = base({ tenants: [{ id: 9, name: 'נ', openingDebt: 0, extraAccounts: ACC }], sentLog: { ['9__acc__p_' + EM]: MPx(40) } });
  const expected = {}; ACC.forEach(a => { expected[a.id] = SP(D, a).owedNow; });

  t.section('v2.14.64 — ONE NUMBER EVERYWHERE (same fixture through every consumer)');
  const st = route("app.get('/api/accounts-status', authMiddleware, (req, res) => {", D);
  t.eq('accounts-status: owedNow == split (all 6)', st.status['9'].map(x => x.owedNow), ACC.map(a => expected[a.id]));
  t.eq('accounts-status: owedCurrent + owedPrior == owedNow', st.status['9'].every(x => Math.round((x.owedCurrent + x.owedPrior) * 100) === Math.round(x.owedNow * 100)), true);
  t.eq('accounts-status: paidThisMonth keeps its meaning (partial has a payment)', st.status['9'].find(x => x.id === 'p').paidThisMonth, true);
  t.eq('accounts-status: statuses', st.status['9'].map(x => x.status), ['covered', 'partial', 'notBilling', 'unpaid', 'exempt', 'unpaid']);
  const ta = route("app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {", D, { tenantId: '9' });
  t.eq('tenant-accounts: owedNow == split', ta.accounts.map(x => x.owedNow), ACC.map(a => expected[a.id]));
  t.eq('tenant-accounts: credit exposed (מכוסה 900)', ta.accounts.find(x => x.id === 'c').creditLeft, 900);
  const portal = lib.loadPortalRoute(D, 9);
  t.eq('portal: extraBalances owedNow == split', ACC.map(a => portal.extraBalances[a.id].owedNow), ACC.map(a => expected[a.id]));
  t.eq('portal: suspended flag passed to the page', portal.tenant.extraAccounts.find(x => x.id === 's').suspended, true);
  const rep = S.buildCollectionReport(D, { from: MK, to: MK, mkNow: MK, emNow: EM });
  t.eq('report: Σ extra balance == Σ split', rep.members[0].balance.accounts.filter(b => b.key !== 'main').reduce((x, b) => x + b.debt, 0),
    ACC.reduce((x, a) => x + expected[a.id], 0));
  const dd = S.buildDebtDetail(D, D.tenants[0], MK);
  t.eq('debt detail: Σ account totals == Σ split owedNow', dd.accountsTotal, Math.round(ACC.reduce((x, a) => x + expected[a.id], 0) * 100) / 100);
  const wa = block(D, ACC);
  // v2.14.79 (1ו, ז3-A) — the suspended account's carried 20 is now shown (was absent).
  t.eq('WA block: covered absent; partial 60, yearly carried 80, debtor 150, suspended carried 20, credit30 70',
    wa, '\n• חלקי: *60 ₪*\n• שנתי: חוב קודם *80 ₪*\n• חייב: *100 ₪* + חוב קודם 50 ₪ = *150 ₪*\n• מושהה: חוב קודם *20 ₪*\n• זכות30: *70 ₪*');
  t.eq('WA block total == Σ split owedNow (ONE NUMBER, 1ו)', WA.buildAccountsBlock(D, D.tenants[0], EM).total,
    Math.round(ACC.reduce((x, a) => x + expected[a.id], 0) * 100) / 100);
  const msg = await lib.loadSendOneRoute(Object.assign({}, D, { config: Object.assign({}, D.config, { template: 'שלום {שם}{חשבונות}' }) }), 9);
  t.eq('send-one (REAL route): the WhatsApp text carries the same block', msg && msg.includes('• זכות30: *70 ₪*') && !msg.includes('מכוסה'), true);
};


// ════════════════════════════════════════════════════════════════
// v2.14.66 — INCIDENT 2026-10-01: (1) cross-import dedup in both directions,
// (2) month-close catch-up after a missed 1st. REAL functions.
// ════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const B = lib.loadBankAnalyzer();
  const FP = lib.runInSandbox(lib.extractFunctions(src, ['bankRowFingerprint', 'bankFpPrefixes', 'bankFpAlreadySeen']) + 'module.exports={bankRowFingerprint,bankFpPrefixes,bankFpAlreadySeen};');
  t.section('v2.14.66 — dedup helpers, on the REAL fingerprints of 1.10');
  const stored = ['46290|230|שר שלום לילך ואו|640988', '46267|230|זהבי תמר|75790', '46200|230|ישן בלי אסמכתא'];
  const seen = new Set(stored), pre = FP.bankFpPrefixes(stored);
  const chk = (d, a, n, r) => FP.bankFpAlreadySeen(seen, pre, FP.bankRowFingerprint(d, a, n, r), FP.bankRowFingerprint(d, a, n));
  t.eq('INCIDENT: same row WITHOUT ref vs stored WITH ref → duplicate (was: new!)', chk('46290', 230, 'שר שלום לילך ואו', ''), true);
  t.eq('same row with the SAME ref → duplicate (unchanged)', chk('46290', 230, 'שר שלום לילך ואו', '640988'), true);
  t.eq('same date/amount/name, DIFFERENT ref → NEW (שחם double payment, v2.14.28)', chk('46290', 230, 'שר שלום לילך ואו', '640989'), false);
  t.eq('incoming WITH ref vs stored legacy 3-part → duplicate (v2.14.29, unchanged)', chk('46200', 230, 'ישן בלי אסמכתא', '111'), true);
  t.eq('different amount → new', chk('46290', 460, 'שר שלום לילך ואו', ''), false);
  t.eq('different date → new', chk('46291', 230, 'שר שלום לילך ואו', ''), false);
  t.eq('prefixes only from 4-part keys', [...pre].sort(), ['46267|230|זהבי תמר', '46290|230|שר שלום לילך ואו'].sort());

  t.section('v2.14.66 — INCIDENT end-to-end through the REAL agent analyzer (open September)');
  const mk = () => ({ config: { amount: 230 }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    closedMonths: ['2026-08'], closedMonthsExtra: ['2026-08'], sentLog: {}, paymentHistory: {}, importedBankFingerprints: [],
    tenants: [{ id: 1, name: 'תומר', phone: '0501111111', keywords: 'תומר', customAmount: 230, openingDebt: 0 },
              { id: 9, name: 'תמי', phone: '0502222222', keywords: 'תמי', customAmount: 230, openingDebt: 0,
                extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100, matchKeywords: 'חשמל' }] }] });
  const imp = (d, rows, mapping, monthKey) => {
    const r = B.analyzeBankRowsServer(rows, mapping, d.tenants, d.sentLog, monthKey, d.config, new Set(d.importedBankFingerprints),
      d.paymentHistory, d.defaultTariffs, d.closedMonths, d.closedMonthsExtra);
    d.sentLog = r.newSentLog; d.importedBankFingerprints = d.importedBankFingerprints.concat(r.newFingerprints || []);
    return r;
  };
  const withRef = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, colRef: 3 };
  const noRef   = { colName: 0, colAmount: 1, colDate: 2, colNote: -1, colRef: -1 };
  const sepWithRef = [['שם', 'סכום', 'תאריך', 'אסמכתא'], ['תומר', '230', '46267', '640988'], ['תמי', '460', '46268', '75790']];
  const sepNoRef   = [['שם', 'סכום', 'תאריך'], ['תומר', '230', '46267'], ['תמי', '460', '46268']];
  const d = mk();
  const r1 = imp(d, sepWithRef, withRef, '2026-09');
  t.eq('September import (with אסמכתא): 2 matched', r1.matched.length, 2);
  const before = JSON.stringify(d.sentLog);
  const r2 = imp(d, sepNoRef, noRef, '2026-09');
  t.eq('1.10 agent file WITHOUT אסמכתא: 0 matched (was 2 → doubled)', r2.matched.length, 0);
  t.eq('…both reported as already imported', (r2.alreadyImportedSkips || []).length, 2);
  t.eq('…sentLog untouched (no accumulate: תומר stays 230, תמי 460)', JSON.stringify(r2.newSentLog), before);
  t.eq('…no new fingerprints', (r2.newFingerprints || []).length, 0);
  const r3 = imp(d, [['שם', 'סכום', 'תאריך', 'אסמכתא'], ['תומר', '230', '46267', '640999']], withRef, '2026-09');
  t.eq('a GENUINE 2nd payment (other אסמכתא, same day/amount) is still counted', r3.matched.length, 1);
  // extra account (main == extra) — fixture shape of the existing extra-dedup test
  { const tx = [{ id: 'Z', name: 'לא-מזוהה-ראשי', phone: '0500000000', keywords: '', customAmount: 230, openingDebt: 0,
      extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח' }] }];
    const ex1 = B.analyzeBankRowsServer([['שם', 'סכום', 'תאריך', 'אסמכתא'], ['ביטוח מבנה', '50', '46269', '5551']], withRef, tx, {}, '2026-09', { amount: 230 }, new Set());
    t.eq('extra account: September row (with אסמכתא) matched', ex1.matched.filter(m => m.matchType === 'extra_account').length, 1);
    const ex2 = B.analyzeBankRowsServer([['שם', 'סכום', 'תאריך'], ['ביטוח מבנה', '50', '46269']], noRef, tx, {}, '2026-09', { amount: 230 }, new Set(ex1.newFingerprints));
    t.eq('extra account: same row WITHOUT אסמכתא → not counted again (was: counted)', ex2.matched.filter(m => m.matchType === 'extra_account').length, 0);
    t.eq('extra account: reported as already imported (scope extra)', (ex2.alreadyImportedSkips || []).some(x => x.scope === 'extra'), true); }
  t.eq('pending-queue overlap guard uses the same rule', src.includes('const alreadyWritten = bankFpAlreadySeen(new Set(fpList), bankFpPrefixes(fpList), fp, fpLegacy);'), true);

  t.section('v2.14.66 — month-close catch-up (REAL close functions)');
  const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
  const CU = (buildings, nowDate) => {
    const saved = [], backups = [];
    const code = months + '\n' + lib.extractFunctions(src, ['monthBeforeKey', 'monthCloseCatchUpDue', 'catchUpMonthClose',
      'closeMonthUnpaidForBuilding', 'closeExtraAccountsForBuilding', 'closeExtraAccountsUnpaid', 'pickRateFromIntervals', 'resolveTariffRate'].concat(require('./test-lib').EXTRA_AMOUNT_FNS))
      + lib.monthCloseLogSrc(src)   // v2.14.100 — catch-up stamps the close log
      + 'module.exports={catchUpMonthClose,monthCloseCatchUpDue,monthBeforeKey};';
    const m = lib.runInSandbox(code, {
      loadUsers: () => Object.keys(buildings).map(id => ({ tenantId: id })),
      loadTenantData: id => buildings[id], saveTenantData: (id, p) => saved.push({ id, keys: Object.keys(p).sort() }),
      createBackup: tag => backups.push(tag), console: { log() {}, error() {}, warn() {} } });
    return { r: m.catchUpMonthClose(nowDate), saved, backups, m };
  };
  const bld = (closed, closedX, od) => ({ config: { amount: 230 }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    closedMonths: closed, closedMonthsExtra: closedX, sentLog: {}, paymentHistory: {},
    tenants: [{ id: 1, name: 'א', openingDebt: od || 0, customAmount: 230 }] });
  { const m = CU({}, new Date(2026, 9, 1, 16)).m;
    t.eq('monthBeforeKey 2026-09 → 2026-08; 2027-01 → 2026-12', [m.monthBeforeKey('2026-09'), m.monthBeforeKey('2027-01')], ['2026-08', '2026-12']);
    t.eq('due: prev open + month before closed', m.monthCloseCatchUpDue(['2026-07', '2026-08'], '2026-09'), true);
    t.eq('not due: prev already closed', m.monthCloseCatchUpDue(['2026-08', '2026-09'], '2026-09'), false);
    t.eq('not due: new building (nothing closed)', m.monthCloseCatchUpDue([], '2026-09'), false);
    t.eq('not due: gap (month before not closed)', m.monthCloseCatchUpDue(['2026-07'], '2026-09'), false); }
  { const tal = bld(['2026-07', '2026-08'], ['2026-07', '2026-08'], 1840);
    const fresh = bld([], [], 0), done = bld(['2026-08', '2026-09'], ['2026-08', '2026-09'], 0);
    const run = CU({ TAL: tal, NEW: fresh, DONE: done }, new Date(2026, 9, 1, 16, 13));
    t.eq("Tal's building (Aug closed, Sep open, 1.10 16:13) → September closed", tal.closedMonths, ['2026-07', '2026-08', '2026-09']);
    t.eq('…extras marker too (main == extra)', tal.closedMonthsExtra.includes('2026-09'), true);
    t.eq('…unpaid September accrued (1840 → 2070, like the regular close)', tal.tenants[0].openingDebt, 2070);
    t.eq('…saved once with the close fields', run.saved.filter(x => x.id === 'TAL').length, 1);
    t.eq('new building (nothing closed) untouched', [fresh.closedMonths.length, fresh.tenants[0].openingDebt], [0, 0]);
    t.eq('already-closed building untouched', done.tenants[0].openingDebt, 0);
    t.eq('one pre-catch-up backup', run.backups, ['pre-catchup-close']);
    t.eq('result lists the building', [run.r.prevKey, run.r.main], ['2026-09', ['TAL']]);
    const again = CU({ TAL: tal }, new Date(2026, 9, 2, 8));
    t.eq('second run is a NO-OP (no save, no backup, no double accrual)', [again.saved.length, again.backups.length, tal.tenants[0].openingDebt], [0, 0, 2070]); }
  { const y = bld(['2026-11'], ['2026-11'], 0);
    CU({ Y: y }, new Date(2027, 0, 3, 9));
    t.eq('year boundary: 3.1.2027 closes December 2026', y.closedMonths.includes('2026-12'), true); }
  t.section('v2.14.66 — wiring');
  t.eq('cron: day 1 unchanged, other days run the catch-up', /if \(today\.getDate\(\) === 1\) \{\s*console\.log\('\[runMaintenanceCron\] ראשון לחודש — מריץ closeMonthUnpaid'\);\s*closeMonthUnpaid\(\);\s*\} else \{[\s\S]{0,200}catchUpMonthClose\(new Date\(\)\)/.test(src), true);
  t.eq('boot catch-up after 2 min, skipped on the 1st before 09:00', /setTimeout\(\(\) => \{\s*const n = new Date\(\);\s*if \(n\.getDate\(\) === 1 && n\.getHours\(\) < 9\) return;\s*try \{ catchUpMonthClose\(n\);/.test(src) && src.includes('}, 2 * 60 * 1000);'), true);
}


// ════════════════════════════════════════════════════════════════
// v2.14.67 — collection trends (Phase 3): snapshots, compare, live series,
// routes (REAL handler bodies), GET /api/data strip.
// ════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  if (!src.includes('const COLLECTION_REPORTS_MAX = 36;')) { console.error('  ❌ v2.14.67 consts moved'); process.exit(1); }
  const CONSTS = src.match(/const COLLECTION_REPORTS_MAX = 36;/)[0] + '\n' + src.match(/const CR_MONTH_RE = [^\n]*;/)[0];
  const BI7 = a => 'bank_import_2026-09-03T10:00:00.000Z_' + a + '_payer_x';
  const fx = () => ({ config: { amount: 230 }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    closedMonths: ['2026-07', '2026-08'], closedMonthsExtra: ['2026-07', '2026-08'],
    tenants: [{ id: 1, name: 'אבי', aptNumber: '1', openingDebt: 460 },
              { id: 2, name: 'בתיה', aptNumber: '2', openingDebt: 0, extraAccounts: [{ id: 'e1', label: 'חשמל', amount: 100 }] },
              { id: 3, name: 'גד', aptNumber: '3', openingDebt: 0 }],
    paymentHistory: { '1': [{ month: '2026-07', paid: true, amount: 230, paidAmount: 230, type: 'bank' }],
                      '2': [{ month: '2026-07', paid: true, amount: 230, paidAmount: 230, type: 'bank' }, { month: '2026-08', paid: true, amount: 230, paidAmount: 230, type: 'bank' }],
                      '2__acc__e1': [{ month: '2026-07', paid: true, amount: 100, paidAmount: 100, type: 'bank' }],
                      '3': [{ month: '2026-07', paid: true, amount: 230, paidAmount: 230, type: 'bank' }, { month: '2026-08', paid: true, amount: 230, paidAmount: 230, type: 'bank' }] },
    sentLog: { '2_ספטמבר': BI7(230), '3_ספטמבר': BI7(230), '2__acc__e1_ספטמבר': BI7(100) } });
  const R = (d, o) => S.buildCollectionReport(d, Object.assign({ mkNow: '2026-09', emNow: 'ספטמבר' }, o));

  t.section('v2.14.67 — labels + monthly per-account series');
  t.eq('label: one month', S.crReportLabel('2026-09', '2026-09'), 'ספטמבר 2026');
  t.eq('label: same year', S.crReportLabel('2026-07', '2026-09'), 'יולי – ספטמבר 2026');
  t.eq('label: across years', S.crReportLabel('2025-11', '2026-01'), 'נובמבר 2025 – ינואר 2026');
  const rep = R(fx(), { from: '2026-07', to: '2026-09' });
  t.eq('monthly: Σ byAccount == month totals (every month)', rep.monthly.every(m => ['charged', 'paid', 'covered'].every(k =>
    Math.round(Object.values(m.byAccount).reduce((x, v) => x + v[k], 0) * 100) === Math.round(m[k] * 100))), true);
  t.eq('monthly: חשמל has its own series', rep.monthly.map(m => (m.byAccount['x:חשמל'] || {}).covered), [100, 0, 100]);

  t.section('v2.14.67 — snapshot (frozen, slim)');
  const sn = S.buildCollectionSnapshot(rep, 111, '2026-10-01T10:00:00.000Z');
  t.eq('snapshot meta', [sn.id, sn.label, sn.includesOpenMonth, sn.range.months.length], ['111', 'יולי – ספטמבר 2026', true, 3]);
  t.eq('snapshot keeps totals incl. balances of that day', [sn.totals.charged, sn.totals.balanceDebt], [rep.totals.charged, rep.totals.balanceDebt]);
  t.eq('snapshot members are slim (no monthly rows)', sn.members.every(m => !('rows' in m) && 'balance' in m && Object.keys(m.balance).sort().join() === 'credit,debt'), true);
  t.eq('snapshot does not alias the report (frozen copy of members)', sn.members[0] !== rep.members[0], true);
  t.eq('meta drops members, keeps totals', (() => { const m = S.crSnapshotMeta(sn); return [!('members' in m) || typeof m.members === 'number', m.totals.charged]; })(), [true, rep.totals.charged]);

  t.section('v2.14.67 — compare A → B');
  const dA = fx(); const snA = S.buildCollectionSnapshot(R(dA, { from: '2026-07', to: '2026-08' }), 1, '2026-09-01T00:00:00Z');
  const dB = fx(); dB.tenants[0].openingDebt = 0; dB.sentLog['1_ספטמבר'] = BI7(230);    // אבי cleared his debt
  dB.tenants[2].openingDebt = 690;                                                        // גד became a debtor
  dB.tenants.push({ id: 4, name: 'דן', aptNumber: '4', openingDebt: 0 });
  const snB = S.buildCollectionSnapshot(R(dB, { from: '2026-07', to: '2026-09' }), 2, '2026-10-01T00:00:00Z');
  const c = S.compareCollectionSnapshots(snA, snB);
  const tl = k => c.totals.find(x => x.key === k);
  t.eq('totals: delta = B − A', tl('charged').delta, Math.round((snB.totals.charged - snA.totals.charged) * 100) / 100);
  t.eq('totals: per-month average uses each period length (2 vs 3)', [tl('chargedPerMonth').a, tl('chargedPerMonth').b],
    [Math.round(snA.totals.charged / 2 * 100) / 100, Math.round(snB.totals.charged / 3 * 100) / 100]);
  t.eq('pct: delta in points', c.pct.deltaPts, Math.round((snB.totals.pct - snA.totals.pct) * 10) / 10);
  t.eq('deltaPct null when A is 0', c.totals.every(x => x.a !== 0 || x.deltaPct === null), true);
  t.eq('members: אבי improved (debt down)', c.members.improved.map(m => m.name), ['אבי']);
  t.eq('members: גד worsened (+690)', c.members.worsened.map(m => [m.name, m.debtDelta]), [['גד', 690]]);
  t.eq('members: new debtor גד, cleared אבי', [c.members.newDebtors, c.members.cleared], [['3'], ['1']]);
  t.eq('members: דן (only in B) is NOT judged as worse / new debtor', c.members.improved.concat(c.members.worsened).some(m => m.id === '4') || c.members.newDebtors.includes('4'), false);
  t.eq('members: דן listed as joined (with his debt in B)', c.members.joined.map(m => [m.name, m.debtB]), [['דן', 230]]);
  t.eq('members: nobody left', c.members.left, []);
  t.eq('accounts: union incl. חשמל with pct points', c.accounts.map(a => a.key).sort(), ['main', 'x:חשמל'].sort());

  t.section('v2.14.67 — live trend series');
  const d0 = fx();
  const all = S.buildCollectionTrend(d0, { from: '2026-07', to: '2026-09', account: 'all', mkNow: '2026-09', emNow: 'ספטמבר' });
  t.eq('series has every month', all.series.map(x => x.month), ['2026-07', '2026-08', '2026-09']);
  t.eq('series == report.monthly (all)', all.series.map(x => x.covered), R(fx(), { from: '2026-07', to: '2026-09' }).monthly.map(m => m.covered));
  t.eq('pct = covered/charged (one decimal)', all.series.every(x => x.charged > 0 ? x.pct === Math.round(x.covered / x.charged * 1000) / 10 : x.pct === null), true);
  const el = S.buildCollectionTrend(fx(), { from: '2026-07', to: '2026-09', account: 'x:חשמל', mkNow: '2026-09', emNow: 'ספטמבר' });
  t.eq('account filter x:חשמל', el.series.map(x => [x.charged, x.covered]), [[100, 100], [100, 0], [100, 100]]);
  t.eq('unknown account → zeros, pct null', S.buildCollectionTrend(fx(), { from: '2026-07', to: '2026-07', account: 'x:אין', mkNow: '2026-09', emNow: 'ספטמבר' }).series[0], { month: '2026-07', charged: 0, paid: 0, covered: 0, pct: null });
  t.eq('account list for the dropdown', all.accounts.map(a => a.key), ['main', 'x:חשמל']);

  t.section('v2.14.67 — routes (REAL handlers) with the REAL plan gate');
  const plansSrc = src.match(/const PLANS = \{[\s\S]*?\n\};/)[0];
  const PL = lib.runInSandbox(plansSrc + '\n' + lib.extractFunctions(src, ['getPlan', 'planHasFeature']) + 'module.exports={planHasFeature};');
  const helpers = lib.runInSandbox; // eslint quiet
  const body = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head); return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const reqFn = lib.extractFunctions(src, ['crRequireTrends']);
  const run = (head, store, plan, req) => {
    const out = { status: 200 };
    const g = Object.assign({}, S, { planHasFeature: PL.planHasFeature, loadUsers: () => [{ tenantId: 'B', plan }],
      loadTenantData: () => JSON.parse(JSON.stringify(store.d)), saveTenantData: (id, p) => { Object.assign(store.d, p); store.saves++; } });
    const names = Object.keys(g);
    const fn = new Function(...names, 'req', 'res', CONSTS + '\n' + reqFn + '\n' + body(head));
    fn(...names.map(n => g[n]), Object.assign({ user: { tenantId: 'B' }, query: {}, params: {}, body: {} }, req),
      { status(c) { out.status = c; return this; }, json(o) { out.body = o; } });
    return out;
  };
  const H = { save: "app.post('/api/collection-reports', authMiddleware, (req, res) => {", list: "app.get('/api/collection-reports', authMiddleware, (req, res) => {",
              cmp: "app.get('/api/collection-reports-compare', authMiddleware, (req, res) => {", del: "app.delete('/api/collection-reports/:id', authMiddleware, (req, res) => {",
              trend: "app.get('/api/collection-trend', authMiddleware, (req, res) => {" };
  const store = { d: fx(), saves: 0 };
  t.eq('save on Basic → 403 Advanced', [run(H.save, store, 'basic', { body: { from: '2026-07', to: '2026-08' } }).status, store.saves], [403, 0]);
  t.eq('save bad range → 400', run(H.save, store, 'advanced', { body: { from: '2026-09', to: '2026-07' } }).status, 400);
  t.eq('save range before the building started → 400 (no months)', run(H.save, store, 'advanced', { body: { from: '2020-01', to: '2020-02' } }).status, 400);
  const s1 = run(H.save, store, 'advanced', { body: { from: '2026-07', to: '2026-08' } });
  t.eq('save → 200 + meta + count', [s1.status, s1.body.report.label, s1.body.count], [200, 'יולי – אוגוסט 2026', 1]);
  t.eq('stored snapshot computed by the SERVER (totals == report)', store.d.collectionReports[0].totals.charged, R(fx(), { from: '2026-07', to: '2026-08' }).totals.charged);
  { const t0 = Date.now(); while (Date.now() - t0 < 3) {} }   // v2.14.87 — snapshot ids come from Date.now(): two saves in the same ms collided (flaky compare/delete)
  const s2 = run(H.save, store, 'trial', { body: { from: '2026-07', to: '2026-09' } });
  t.eq('trial ("all") can save', s2.status, 200);
  const ls = run(H.list, store, 'advanced', {});
  t.eq('list: newest first, meta only (members = count)', [ls.body.reports.length, typeof ls.body.reports[0].members, ls.body.max], [2, 'number', 36]);
  t.eq('list on Basic → 403', run(H.list, store, 'basic', {}).status, 403);
  const [i1, i2] = store.d.collectionReports.map(x => x.id);
  t.eq('compare → 200 with deltas', (() => { const r = run(H.cmp, store, 'advanced', { query: { a: i1, b: i2 } }); return [r.status, Array.isArray(r.body.totals)]; })(), [200, true]);
  t.eq('compare same id → 400', run(H.cmp, store, 'advanced', { query: { a: i1, b: i1 } }).status, 400);
  t.eq('compare missing → 404', run(H.cmp, store, 'advanced', { query: { a: i1, b: 'nope' } }).status, 404);
  t.eq('trend → 200 / Basic 403 / bad range 400', [run(H.trend, store, 'advanced', { query: { from: '2026-07', to: '2026-09' } }).status,
    run(H.trend, store, 'basic', { query: { from: '2026-07', to: '2026-09' } }).status, run(H.trend, store, 'advanced', { query: { from: 'x', to: 'y' } }).status], [200, 403, 400]);
  t.eq('delete missing → 404', run(H.del, store, 'advanced', { params: { id: 'nope' } }).status, 404);
  t.eq('delete → 200, one left', (() => { const r = run(H.del, store, 'advanced', { params: { id: i1 } }); return [r.status, store.d.collectionReports.length]; })(), [200, 1]);
  { const full = { d: fx(), saves: 0 }; full.d.collectionReports = new Array(36).fill(0).map((_, i) => ({ id: 'x' + i, savedAt: '2026', label: 'l', range: { from: '2026-07', to: '2026-07', months: ['2026-07'] }, totals: {}, members: [] }));
    const r = run(H.save, full, 'advanced', { body: { from: '2026-07', to: '2026-08' } });
    t.eq('cap 36 → 409, nothing saved', [r.status, full.saves], [409, 0]); }
  t.eq('routes never write via saveTenantData anything but collectionReports', [H.save, H.del].every(h => /saveTenantData\(req\.user\.tenantId, \{ collectionReports: [^}]+\}\)/.test(body(h))), true);

  t.section('v2.14.67 — GET /api/data keeps saved reports out of the 2.5s poll');
  const gd = body("app.get('/api/data', authMiddleware, (req, res) => {");
  const strip = gd.slice(gd.indexOf('  // v2.14.67 — saved collection reports are large'), gd.lastIndexOf('res.json(d);'));
  const runStrip = q => { const d = { tenants: [], collectionReports: [{ id: 'a' }, { id: 'b' }] }; new Function('req', 'd', strip)({ query: q }, d); return d; };
  t.eq('poll: reports stripped, count kept', (() => { const d = runStrip({}); return ['collectionReports' in d, d.collectionReportsCount]; })(), [false, 2]);
  t.eq('?full=1 (backup download): reports included', runStrip({ full: '1' }).collectionReports.length, 2);
  t.eq('strip sits right before the final res.json(d)', /delete d\.collectionReports;\s*\}\s*res\.json\(d\);\s*$/.test(gd), true);
}


// ════════════════════════════════════════════════════════════════
// v2.14.69 — suspension PERIODS + "יחס גבייה בפועל" (Tal: לימור suspended from
// 1.10 still owes September; the paid ratio must be visible on the same cards)
// ════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const N = (prev, next, mk) => S.normalizeSuspensionPeriods(prev, next, mk || '2026-10');
  t.section('v2.14.69 — normalizeSuspensionPeriods');
  t.eq('off → on opens a period at the active month', N({}, { suspended: true }).suspensions, [{ from: '2026-10', to: null }]);
  t.eq('new tenant created suspended → period', N(undefined, { suspended: true }).suspensions, [{ from: '2026-10', to: null }]);
  t.eq('on → off closes at the month before', N({ suspended: true, suspensions: [{ from: '2026-06', to: null }] }, { suspensions: [{ from: '2026-06', to: null }] }).suspensions, [{ from: '2026-06', to: '2026-09' }]);
  t.eq('opened and closed in the same month → dropped', 'suspensions' in N({ suspended: true, suspensions: [{ from: '2026-10', to: null }] }, { suspensions: [{ from: '2026-10', to: null }] }), false);
  t.eq('LEGACY (suspended before 2.14.69, no period) stays undated', 'suspensions' in N({ suspended: true }, { suspended: true }), false);
  t.eq('page sets the start month (לימור → 2026-10)', N({ suspended: true }, { suspended: true, suspensions: [{ from: '2026-10', to: null }] }).suspensions, [{ from: '2026-10', to: null }]);
  t.eq('a future start month is clamped to the active month', N({ suspended: true }, { suspended: true, suspensions: [{ from: '2027-03', to: null }] }).suspensions, [{ from: '2026-10', to: null }]);
  t.eq('page omitted the field → previous periods are kept', N({ suspended: true, suspensions: [{ from: '2026-04', to: null }] }, { suspended: true }).suspensions, [{ from: '2026-04', to: null }]);
  t.eq('re-suspend keeps the old closed period + opens a new one', N({ suspensions: [{ from: '2026-03', to: '2026-05' }] }, { suspended: true }).suspensions, [{ from: '2026-03', to: '2026-05' }, { from: '2026-10', to: null }]);
  t.eq('two open periods collapse to the latest', N({ suspended: true }, { suspended: true, suspensions: [{ from: '2026-02', to: null }, { from: '2026-07', to: null }] }).suspensions, [{ from: '2026-07', to: null }]);
  t.eq('garbage entries dropped', N({}, { suspended: true, suspensions: [null, { from: 'x' }, 5] }).suspensions, [{ from: '2026-10', to: null }]);
  t.section('v2.14.69 — crSuspendedIn');
  const per = { suspended: true, suspensions: [{ from: '2026-10', to: null }] };
  t.eq('before the period → charged', [S.crSuspendedIn(per, '2026-09'), S.crSuspendedIn(per, '2026-10'), S.crSuspendedIn(per, '2026-12')], [false, true, true]);
  const closed = { suspensions: [{ from: '2026-03', to: '2026-05' }] };
  t.eq('closed period → only inside', ['2026-02', '2026-03', '2026-05', '2026-06'].map(m => S.crSuspendedIn(closed, m)), [false, true, true, false]);
  t.eq('legacy (suspended, no period) → every month', [S.crSuspendedIn({ suspended: true }, '2025-01'), S.crSuspensionUndated({ suspended: true })], [true, true]);
  t.eq('not suspended, no periods → never', S.crSuspendedIn({}, '2026-09'), false);

  t.section('v2.14.69 — THE CASE: September with לימור suspended from 1.10');
  const fx = withPeriod => ({ config: { amount: 230 }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    closedMonths: ['2026-08', '2026-09'], closedMonthsExtra: ['2026-08', '2026-09'], sentLog: {},
    tenants: [{ id: 1, name: 'אבי', openingDebt: 0 }, { id: 9, name: 'תמי', openingDebt: -230 },
              Object.assign({ id: 4, name: 'לימור', openingDebt: 2070, suspended: true }, withPeriod ? { suspensions: [{ from: '2026-10', to: null }] } : {})],
    paymentHistory: { '1': [{ month: '2026-08', paid: true, amount: 230, paidAmount: 230, type: 'bank' }, { month: '2026-09', paid: true, amount: 230, paidAmount: 230, type: 'bank' }],
                      '9': [{ month: '2026-08', paid: true, amount: 230, paidAmount: 230, type: 'bank' }, { month: '2026-09', paid: true, amount: 230, paidAmount: 460, type: 'bank', creditBanked: true }] } });
  const rep = d => S.buildCollectionReport(d, { from: '2026-09', to: '2026-09', mkNow: '2026-10', emNow: 'אוקטובר' });
  { const r = rep(fx(true)), T = r.totals, L = r.members.find(m => m.id === 4);
    t.eq('dated: לימור CHARGED for September (unpaid)', [L.charged, L.paid, L.gap], [230, 0, 230]);
    t.eq('dated: charged 690 · covered 460 · paid 690 · gap 230', [T.charged, T.covered, T.paid, T.gap], [690, 460, 690, 230]);
    t.eq('dated: אחוז גבייה 66.7 (covered ÷ charged)', T.pct, 66.7);
    t.eq('dated: יחס בפועל 100 (paid ÷ charged), netPaid 0, excess 230 (תמי\'s June debt)', [T.paidPct, T.netPaid, T.excess], [100, 0, 230]);
    t.eq('dated: no undated-suspension warning', r.warnings.some(w => w.type === 'suspensionNoDate'), false);
    t.eq('dated: main account row carries paidPct / netPaid', [r.accounts[0].paidPct, r.accounts[0].netPaid], [100, 0]);
    const oct = S.buildCollectionReport(fx(true), { from: '2026-10', to: '2026-10', mkNow: '2026-10', emNow: 'אוקטובר' });
    t.eq('dated: October (inside the period) → exempt', oct.members.find(m => m.id === 4).charged, 0); }
  { const r = rep(fx(false)), T = r.totals;
    t.eq('LEGACY (no date): old behaviour — לימור exempt, 100% / paid 150%', [T.charged, T.pct, T.paidPct, T.netPaid], [460, 100, 150, 230]);
    t.eq('LEGACY: warning names her', r.warnings.find(w => w.type === 'suspensionNoDate').names, ['לימור']); }
  t.eq('paidPct null when nothing charged', S.buildCollectionReport({ config: { amount: 230 }, tenants: [], closedMonths: ['2026-08'], paymentHistory: {}, sentLog: {} },
    { from: '2026-09', to: '2026-09', mkNow: '2026-10', emNow: 'אוקטובר' }).totals.paidPct, null);
  { const d = fx(true); d.tenants[0].extraAccounts = [{ id: 'e1', label: 'חשמל', amount: 100, suspended: true, suspensions: [{ from: '2026-10', to: null }] }];
    const r = rep(d);
    t.eq('extra account (main == extra): suspended from Oct → September charged', r.accounts.find(a => a.key === 'x:חשמל').charged, 100); }

  t.section('v2.14.69 — save paths keep the periods (REAL code)');
  const pd = src.slice(src.indexOf("app.post('/api/data', authMiddleware, (req, res) => {"));
  const blkS = pd.slice(pd.indexOf('    // ── v2.14.69: suspension periods'), pd.indexOf('    // ── Column A (v2.13.16)'));
  const prevD = { config: { manualMonth: 'אוקטובר' }, tenants: [{ id: 4, name: 'לימור' }, { id: 5, name: 'רון', suspended: true, suspensions: [{ from: '2026-04', to: null }],
    extraAccounts: [{ id: 'x', label: 'חשמל', amount: 100 }] }] };
  const body = { tenants: [{ id: 4, name: 'לימור', suspended: true }, { id: 5, name: 'רון', extraAccounts: [{ id: 'x', label: 'חשמל', amount: 100, suspended: true }] }, { id: 6, name: 'חדש', suspended: true }] };
  new Function('req', 'loadTenantData', 'getMonthKey', 'normalizeSuspensionPeriods', 'console', blkS)
    ({ body, user: { tenantId: 'B' } }, () => prevD, S.getMonthKey, S.normalizeSuspensionPeriods, { error() {} });
  const mkNow = S.getMonthKey({ manualMonth: 'אוקטובר' });
  t.eq('POST /api/data: לימור suspended now → period from the active month', body.tenants[0].suspensions, [{ from: mkNow, to: null }]);
  t.eq('POST /api/data: רון un-suspended → his period closed', body.tenants[1].suspensions[0].to !== null, true);
  t.eq('POST /api/data: רון\'s extra account suspended → its own period', body.tenants[1].extraAccounts[0].suspensions, [{ from: mkNow, to: null }]);
  t.eq('POST /api/data: a NEW tenant created suspended → period', body.tenants[2].suspensions, [{ from: mkNow, to: null }]);
  // POST /api/tenant-accounts — the REAL handler (the dropped-suspension bug)
  const ta = src.indexOf("app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {");
  const taBody = src.slice(ta + "app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {".length, src.indexOf('\n});\n', ta));
  const runTA = (store, accounts) => { let out;
    // v2.14.74: the handler now also uses accHasMoney / accTemplateFor / crAccountKey (deletion guard, templateId)
    // v2.14.76: + extraAmountForMonth / tplAmountForMonth (saved amount kept, dated seed for new accounts)
    // v2.14.80 (ה6): + extraBillingFieldsForSave (frequency / billing months of a saved linked account kept)
    new Function('loadTenantData', 'saveTenantData', 'getMonthKey', 'normalizeSuspensionPeriods', 'accHasMoney', 'accTemplateFor', 'crAccountKey', 'extraAmountForMonth', 'tplAmountForMonth', 'extraBillingFieldsForSave', 'req', 'res', taBody)
      (() => store, (id, p) => Object.assign(store, p), S.getMonthKey, S.normalizeSuspensionPeriods, S.accHasMoney, S.accTemplateFor, S.crAccountKey, S.extraAmountForMonth, S.tplAmountForMonth, S.extraBillingFieldsForSave,
       { user: { tenantId: 'B' }, params: { tenantId: '7' }, body: { accounts } }, { json: o => { out = o; } });
    return out; };
  const st = { config: { manualMonth: 'אוקטובר' }, tenants: [{ id: 7, name: 'ת', extraAccounts: [{ id: 'a1', label: 'מים', amount: 90, openingDebt: 0 }] }] };
  runTA(st, [{ id: 'a1', label: 'מים', amount: 90, openingDebt: 0, suspended: true }]);
  t.eq('FIX: the modal\'s ⏸ on an extra account is now SAVED (was dropped)', st.tenants[0].extraAccounts[0].suspended, true);
  t.eq('…and its period opened', st.tenants[0].extraAccounts[0].suspensions, [{ from: mkNow, to: null }]);
  runTA(st, [{ id: 'a1', label: 'מים', amount: 90, openingDebt: 0, suspensions: [{ from: '2026-08', to: null }], suspended: true }]);
  t.eq('modal "מחודש" sets the start month', st.tenants[0].extraAccounts[0].suspensions, [{ from: '2026-08', to: null }]);
  runTA(st, [{ id: 'a1', label: 'מים', amount: 90, openingDebt: 0 }]);
  t.eq('un-suspend from the modal → flag removed, period closed', [st.tenants[0].extraAccounts[0].suspended, st.tenants[0].extraAccounts[0].suspensions[0].to !== null], [undefined, true]);

  t.section('v2.14.69 — compare carries the paid ratio');
  const s1 = S.buildCollectionSnapshot(rep(fx(false)), 1, '2026-10-01T00:00:00Z'), s2 = S.buildCollectionSnapshot(rep(fx(true)), 2, '2026-10-02T00:00:00Z');
  t.eq('snapshot totals keep paidPct', [s1.totals.paidPct, s2.totals.paidPct], [150, 100]);
  t.eq('compare.paidPct a/b/deltaPts', S.compareCollectionSnapshots(s1, s2).paidPct, { a: 150, b: 100, deltaPts: -50 });
  const old = JSON.parse(JSON.stringify(s1)); delete old.totals.paidPct;
  t.eq('older snapshot without paidPct → nulls (no crash)', S.compareCollectionSnapshots(old, s2).paidPct, { a: null, b: 100, deltaPts: null });
}

// ════════════════════════════════════════════════════════════════
// v2.14.70 — נווה ים 3.10: (1) a manual import rewrote CLOSED months' records
// (creditBanked lost → September surplus counted twice), (2) an already-imported
// ambiguous row was offered again and accumulated, (3) a suspended member's
// payment was judged against the full tariff. THE FULL CHAIN, REAL code:
// manual import (POST /api/data) → REAL month-close → next month's manual import.
// ════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const pd = src.slice(src.indexOf("app.post('/api/data', authMiddleware, (req, res) => {"));
  const blk = pd.slice(pd.indexOf('  if (req.body.sentLog) {'), pd.indexOf('  if (_undoPrev) {'));
  // The page posts its WHOLE sentLog (app.html commitBankImport) — reproduce exactly that.
  const sync = (disk, newKeys, month) => {
    const body = { sentLog: Object.assign({}, disk.sentLog, newKeys), bankMonthOverride: month };
    new Function('req', 'loadTenantData', 'seedTariffsIfMissing', 'getMonthKey', 'hebMonthToMonthKey', 'sentLogMonthKey', 'sentLogStaleKeys', 'crMonthAdd', 'paymentRateForMonth', 'recordPayment', 'console', blk)
      ({ body, user: { tenantId: 'B' } }, () => disk, S.seedTariffsIfMissing, S.getMonthKey, S.hebMonthToMonthKey, S.sentLogMonthKey, S.sentLogStaleKeys, S.crMonthAdd, S.paymentRateForMonth, S.recordPayment, { error() {}, log() {} });
    disk.sentLog = body.sentLog; disk.paymentHistory = body.paymentHistory;
    if (body.tenants) disk.tenants = body.tenants; if (body.defaultTariffs) disk.defaultTariffs = body.defaultTariffs;
    return body;
  };
  const bk = (amt, payer, ts) => 'bank_import_' + (ts || '2026-09-29T06:55:21.179Z') + '_' + amt + '_payer_' + payer;
  const T = (id, name, fee, opening, extra) => Object.assign({ id, name, customAmount: fee, openingDebt: opening,
    personalTariffs: fee ? [{ rate: fee, startDate: '2000-01-01', endDate: null }] : undefined }, extra || {});
  const fx = () => ({
    config: { amount: 300, monthMode: 'manual', manualMonth: 'אוקטובר' },
    defaultTariffs: [{ rate: 300, startDate: '2000-01-01', endDate: null }],
    tenants: [T(1, 'בן', 200, 1300), T(2, 'אדרי', 200, 3400), T(3, 'אופיר', 100, 3400), T(4, 'חלקי', 200, 0),
              T(5, 'אורית', null, 0, { suspended: true, suspensions: [{ from: '2026-10', to: null }] }),
              T(6, 'אוסנת', null, 0, { suspended: true })],
    sentLog: {}, paymentHistory: {}, closedMonths: ['2026-08'], closedMonthsExtra: ['2026-08']
  });
  const d = fx();
  // 29.9 — September manual import
  sync(d, { '1_ספטמבר': bk(300, 'בן קרטר'), '2_ספטמבר': bk(500, 'אדרי'), '3_ספטמבר': bk(100, 'אופיר'), '4_ספטמבר': bk(150, 'חלקי') }, '2026-09');
  // 1.10 — the REAL close of September
  const C = lib.loadCloseMonth(d, new Date('2026-10-01T08:00:00'));
  const _log = console.log; console.log = () => {};
  C.runForBuilding(d, '2026-09', 'ספטמבר');
  console.log = _log;
  const deb = id => S.calcTotalDebt(d, String(id), '2026-10');
  t.section('v2.14.70 — chain: Sept import → REAL close (preconditions)');
  t.eq('precondition: close banked September (בן 1300+200−300=1200, אדרי 3100, אופיר 3400, חלקי 50)',
    d.tenants.slice(0, 4).map(x => x.openingDebt), [1200, 3100, 3400, 50]);
  const sep = id => (d.paymentHistory[String(id)] || []).find(r => r.month === '2026-09');
  t.eq('precondition: creditBanked on בן + אדרי, shortfallBanked on חלקי', [!!sep(1).creditBanked, !!sep(2).creditBanked, !!sep(4).shortfallBanked], [true, true, true]);
  t.eq('precondition: displayed debt right before October (1200 / 3100 / 50)', [deb(1), deb(2), deb(4)], [1200, 3100, 50]);
  const sepBefore = J([sep(1), sep(2), sep(3), sep(4)]);

  // 3.10 — October manual import (the page posts the WHOLE sentLog, September included)
  sync(d, { '1_אוקטובר': bk(350, 'בן קרטר', '2026-10-03T14:52:31.723Z'), '2_אוקטובר': bk(700, 'אדרי', '2026-10-03T14:52:31.723Z'),
            '3_אוקטובר': bk(300, 'אופיר', '2026-10-03T14:52:31.723Z'), '4_אוקטובר': bk(200, 'חלקי', '2026-10-03T14:52:31.723Z'),
            '5_אוקטובר': bk(100, 'ארזי (טל) אורית', '2026-10-03T14:52:31.723Z') }, '2026-10');
  t.section('v2.14.70 — bug 1: a manual import never rewrites a CLOSED month');
  t.eq('THE BUG: September records byte-identical after the October import (stamps kept)', J([sep(1), sep(2), sep(3), sep(4)]), sepBefore);
  t.eq('THE CASE בן: 1200 + 200 − 350 = 1050 (was 950)', deb(1), 1050);
  t.eq('THE CASE אדרי: 3100 + 200 − 700 = 2600 (was 2300)', deb(2), 2600);
  t.eq('אופיר (no Sept surplus) unchanged: 3200', deb(3), 3200);
  t.eq('closed PARTIAL not doubled: חלקי 50 + 200 − 200 = 50 (was 100)', deb(4), 50);
  t.eq('October records were written (open month still syncs)', ['1', '2', '3', '4'].map(id => d.paymentHistory[id].some(r => r.month === '2026-10' && r.paid)), [true, true, true, true]);
  {
    // unchanged open-month key with a paid record → kept as is (no churn)
    d.paymentHistory['1'].find(r => r.month === '2026-10').date = 'KEEP';
    sync(d, {}, '2026-10');
    t.eq('unchanged open-month key → record NOT rewritten', d.paymentHistory['1'].find(r => r.month === '2026-10').date, 'KEEP');
    // changed open-month key → rewritten (accumulated amount reaches the record)
    sync(d, { '1_אוקטובר': bk(550, 'בן קרטר', '2026-10-04T10:00:00.000Z') }, '2026-10');
    t.eq('changed open-month key → record updated (paidAmount 550)', d.paymentHistory['1'].find(r => r.month === '2026-10').paidAmount, 550);
    // changed CLOSED-month key with a paid record → still frozen
    sync(d, { '2_ספטמבר': bk(900, 'אדרי', '2026-10-04T10:00:00.000Z') }, '2026-10');
    t.eq('changed CLOSED-month key → record frozen (paidAmount 500, creditBanked kept)', [sep(2).paidAmount, !!sep(2).creditBanked], [500, true]);
    // a payment key with NO record → still created (heal path kept)
    delete d.paymentHistory['3'];
    sync(d, {}, '2026-10');
    t.eq('payment key without a record → record created (heal kept)', (d.paymentHistory['3'] || []).some(r => r.month === '2026-10' && r.paid), true);
  }

  t.section('v2.14.70 — bug 3: a suspended member pays → credit, never phantom debt');
  t.eq('paymentRateForMonth: inside the dated period → 0', S.paymentRateForMonth(d.tenants[4], d.defaultTariffs, '2026-10', 300), 0);
  t.eq('paymentRateForMonth: the month BEFORE the period → full tariff 300', S.paymentRateForMonth(d.tenants[4], d.defaultTariffs, '2026-09', 300), 300);
  t.eq('paymentRateForMonth: legacy undated suspension → 0', S.paymentRateForMonth(d.tenants[5], d.defaultTariffs, '2026-11', 300), 0);
  t.eq('paymentRateForMonth: not suspended → resolveTariffRate (200)', S.paymentRateForMonth(d.tenants[0], d.defaultTariffs, '2026-10', 300), 200);
  const orit = d.paymentHistory['5'].find(r => r.month === '2026-10');
  t.eq('THE CASE אורית: October record frozen at 0 (was 300 → "חלקי 100/300")', orit.amount, 0);
  t.eq('אורית: no debt, credit 100', [S.calcTotalDebt(d, '5', '2026-10'), S.getCreditBalance(d, '5')], [0, 100]);
  sync(d, { '6_נובמבר': bk(100, 'ארזי אוסנת', '2026-11-02T10:00:00.000Z') }, '2026-11');
  t.eq('אוסנת (legacy suspended) pays in November → frozen 0 → credit, no debt', [d.paymentHistory['6'].find(r => r.month === '2026-11').amount, S.calcTotalDebt(d, '6', '2026-11')], [0, 0]);
  t.eq('every payment-freeze site uses paymentRateForMonth (sync, sentlog-key, agent, apply-ambiguous)',
    (src.match(/= paymentRateForMonth\(tenant,/g) || []).length, 4);
  t.eq('repair-tariffs skips suspended months (never "repairs" 0 back to the tariff)',
    /app\.post\('\/api\/repair-tariffs'[\s\S]*?if \(crSuspendedIn\(tenant, rec\.month\)\) continue;[\s\S]*?const correct = resolveTariffRate/.test(src), true);
  {
    // apply-ambiguous-match (REAL handler) for a suspended member → amount 0
    const b = { config: { amount: 300 }, defaultTariffs: [{ rate: 300, startDate: '2000-01-01', endDate: null }],
      tenants: [{ id: 9, name: 'אורית', suspended: true, suspensions: [{ from: '2026-10', to: null }] }], sentLog: {}, paymentHistory: {},
      importedBankFingerprints: [], pendingAmbiguousMatches: [{ rowIdx: 3, amount: 100, date: '01/10/2026', payerName: 'ארזי (טל) אורית', rawText: 'ארזי (טל) אורית', scope: 'main' }] };
    const r = lib.loadApplyAmbiguous(b, { rowKey: '3|100|01/10/2026|ארזי (טל) אורית|main', tenantId: 9 });
    t.eq('apply-ambiguous (REAL): suspended member → record amount 0', [r.result.applied, b.paymentHistory['9'][0].amount], [true, 0]);
  }

  t.section('v2.14.70 — bug 2: an already-imported AMBIGUOUS row is not offered again (agent)');
  const B70 = lib.loadBankAnalyzer();
  const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: 3, colRef: 4 };
  const rows = [['שם', 'סכום', 'תאריך', 'הערות', 'אסמכתא'], ['כהן', '100', '01/10/2026', 'זיכוי', '260222222']];
  const tenants = [{ id: 'A', name: 'כהן לוי', phone: '0500000001', keywords: 'כהן', customAmount: 300, openingDebt: 0 },
                   { id: 'B', name: 'כהן כהן', phone: '0500000002', keywords: 'כהן', customAmount: 300, openingDebt: 0 }];
  const first = B70.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-10', { amount: 300 }, new Set());
  t.eq('precondition: first run → row is ambiguous (queued)', first.ambiguousMatchHits.length, 1);
  // what the assign path stores: date|amount|rawText WITHOUT ref (the אורית key)
  const stored = B70.bankRowFingerprint('01/10/2026', 100, 'כהן', '');
  const again = B70.analyzeBankRowsServer(rows, mapping, tenants, {}, '2026-10', { amount: 300 }, new Set([stored]));
  t.eq('THE BUG: re-run of the same file → NOT queued again', again.ambiguousMatchHits.length, 0);
  t.eq('…surfaced as already imported instead', again.alreadyImportedSkips.some(x => x.ambiguous === true && x.amount === 100), true);
  t.eq('…and nothing written', [again.newSentLog['A_אוקטובר'], again.newSentLog['B_אוקטובר']], [undefined, undefined]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.71 — the negative-openingDebt belt hid credit that can never have been
// banked: the OPEN month (קרטר דורית 300 instead of 500 until the close) and a month
// close SKIPPED for a suspended member (אוסנת 200 instead of 300 — FOREVER).
// ════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const bk = (amt, p) => 'bank_import_2026-10-03T14:52:31.723Z_' + amt + '_payer_' + p;
  const base = extra => Object.assign({ config: { amount: 300, monthMode: 'manual', manualMonth: 'אוקטובר' },
    defaultTariffs: [{ rate: 300, startDate: '2000-01-01', endDate: null }], closedMonths: ['2026-09'], closedMonthsExtra: ['2026-09'] }, extra);
  t.section('v2.14.71 — belt narrowed: never-bankable credit counts under a negative openingDebt');
  {
    const d = base({ tenants: [{ id: 14, name: 'קרטר דורית', customAmount: 200, openingDebt: -300, personalTariffs: [{ rate: 200, startDate: '2000-01-01', endDate: null }] }],
      sentLog: { '14_אוקטובר': bk(400, 'קרטר') }, paymentHistory: { '14': [{ month: '2026-10', paid: true, amount: 200, paidAmount: 400, type: 'bank' }] } });
    t.eq('THE CASE קרטר דורית: credit 300 + October surplus 200 = 500 (was 300 until the close)', S.getCreditBalance(d, '14'), 500);
    t.eq('…no debt', S.calcTotalDebt(d, '14', '2026-10'), 0);
    const C = lib.loadCloseMonth(d, new Date('2026-11-01T08:00:00'));
    const _l = console.log; console.log = () => {}; C.runForBuilding(d, '2026-10', 'אוקטובר'); console.log = _l;
    t.eq('precondition: REAL close banks it (openingDebt −500, creditBanked)', [d.tenants[0].openingDebt, !!d.paymentHistory['14'][0].creditBanked], [-500, true]);
    t.eq('after the close: still 500 — not doubled to 700', S.getCreditBalance(d, '14'), 500);
  }
  {
    const d = base({ closedMonths: [], closedMonthsExtra: [],
      tenants: [{ id: 6, name: 'אוסנת', customAmount: null, openingDebt: -200, suspended: true }],
      sentLog: { '6_אוקטובר': bk(100, 'ארזי אוסנת') }, paymentHistory: { '6': [{ month: '2026-10', paid: true, amount: 0, paidAmount: 100, type: 'bank' }] } });
    t.eq('THE CASE אוסנת (after 🧹, nothing closed): credit 200 + 100 = 300 (was 200)', S.getCreditBalance(d, '6'), 300);
    const C = lib.loadCloseMonth(d, new Date('2026-11-01T08:00:00'));
    C.runForBuilding(d, '2026-10', 'אוקטובר');
    t.eq('precondition: the REAL close SKIPS her (suspended) — openingDebt stays −200, October now closed', [d.tenants[0].openingDebt, d.closedMonths.includes('2026-10')], [-200, true]);
    t.eq('after the close: still 300 — the ₪0 month close skipped is never lost', S.getCreditBalance(d, '6'), 300);
  }
  {
    const d = base({ tenants: [{ id: 7, name: 'ותיק', customAmount: 200, openingDebt: -300 }],
      sentLog: { '7_ספטמבר': bk(500, 'x') }, paymentHistory: { '7': [{ month: '2026-09', paid: true, amount: 200, paidAmount: 500, type: 'bank' }] } });
    t.eq('legacy belt KEPT: closed month, no stamp, negative openingDebt → 300 (not 600)', S.getCreditBalance(d, '7'), 300);
  }
  {
    const d = base({ config: { amount: 300, monthMode: 'manual', manualMonth: 'ינואר' }, closedMonths: ['2025-12'],
      tenants: [{ id: 8, name: 'דצמבר', customAmount: 200, openingDebt: -300 }],
      sentLog: { '8_דצמבר': bk(500, 'x') }, paymentHistory: { '8': [{ month: '2025-12', paid: true, amount: 200, paidAmount: 500, type: 'bank' }] } });
    t.eq('year boundary: a December key read in January is NOT treated as open → belt applies (300)', S.getCreditBalance(d, '8'), 300);
  }
  {
    const d = base({ tenants: [{ id: 1, name: 'בן', customAmount: 200, openingDebt: 1200 }],
      sentLog: { '1_אוקטובר': bk(350, 'x') }, paymentHistory: { '1': [{ month: '2026-10', paid: true, amount: 200, paidAmount: 350, type: 'bank' }] } });
    t.eq('positive openingDebt unchanged: בן 1,050', S.calcTotalDebt(d, '1', '2026-10'), 1050);
  }
}

// ════════════════════════════════════════════════════════════════════════
// v2.14.72 — נווה ים 3.10 (2nd report): the lump-sum split parked money INSIDE
// openingDebt. After 🧹 closedMonths is empty, so splitOverpayAcrossMonths saw
// August/September as "open & unpaid": אופיר 300 = 3×100 → Aug/Sep/Oct (200 gone,
// 3,400 instead of 3,200); קרטר דורית 400 = 2×200 → Sep/Oct (credit 300 not 500).
// Fix: ONE wall rule — splitWallMonthKey = last closed month, else the month before
// the active month (= calcShortfallFromSentLog's _lastClosed). Agent (main + extra)
// and the manual import (data.splitWallMonth) both use it.
// THE REAL FILE, THE REAL CODE: app.html analyzeBankRows → commitBankImport →
// POST /api/data sync → calcTotalDebt / getCreditBalance. No injected payments.
// ════════════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const B = lib.loadBankAnalyzer();
  const mkNow = S.getMonthKey({ manualMonth: 'אוקטובר' });          // active month of the fixture
  const yr = mkNow.split('-')[0];

  t.section('v2.14.72 — splitWallMonthKey (the one wall rule)');
  t.eq('closed months → the LATEST closed month', S.splitWallMonthKey(['2026-07', '2026-09', '2026-08'], {}), '2026-09');
  t.eq('nothing closed (after 🧹) → the month BEFORE the active month', S.splitWallMonthKey([], { manualMonth: 'אוקטובר' }), yr + '-09');
  t.eq('closedMonths missing → same fallback', S.splitWallMonthKey(undefined, { manualMonth: 'אוקטובר' }), yr + '-09');
  t.eq('garbage entries ignored', S.splitWallMonthKey(['x', '', null, '2026-08'], {}), '2026-08');
  t.eq('year boundary: active January → wall is December of the previous year', S.splitWallMonthKey([], { manualMonth: 'ינואר' }), (parseInt(yr) - 1) + '-12');
  t.eq('the agent analyzer uses the SAME function', B.splitWallMonthKey([], { manualMonth: 'אוקטובר' }), S.splitWallMonthKey([], { manualMonth: 'אוקטובר' }));
  {
    // parity with the credit side: a month is "open" for calcShortfallFromSentLog
    // exactly when it is above the wall (v2.14.71) — both sides now agree.
    const bk = (a) => 'bank_import_2026-10-03T14:52:31.723Z_' + a + '_payer_x';
    const d = { config: { amount: 300, manualMonth: 'אוקטובר' }, closedMonths: [], tenants: [{ id: 1, name: 'x', customAmount: 100, openingDebt: 0 }],
      sentLog: { '1_ספטמבר': bk(300), '1_אוקטובר': bk(300) }, paymentHistory: {} };
    const sf = S.calcShortfallFromSentLog(d, '1', { year: parseInt(yr) });
    const wall = S.splitWallMonthKey(d.closedMonths, d.config);
    t.eq('parity: credit counted live ONLY for months above the wall (Oct yes, Sep no)', [sf.creditLive, wall], [200, yr + '-09']);
  }
  const srcS = lib.readSource('server.js');
  t.eq('GET /api/data ships splitWallMonth + splitWallMonthExtra', /d\.splitWallMonth\s*=\s*splitWallMonthKey\(d\.closedMonths, d\.config\);[\s\S]{0,80}d\.splitWallMonthExtra\s*=\s*splitWallMonthKey\(d\.closedMonthsExtra, d\.config\);/.test(srcS), true);
  t.eq('agent main split: isClosed = closedMonths OR <= wall', srcS.includes('const isClosedMonth = (mk) => _closedMain.has(mk) || mk <= _wallMain;'), true);
  t.eq('agent extra split: isClosed = closedMonthsExtra OR <= its OWN wall', srcS.includes('const isClosedAccMonth = (mk) => _closedExtra.has(mk) || mk <= _wallExtra;'), true);

  // ── the real file (exactly what the browser's SheetJS read gives: serial dates) ──
  const ROWS = [
    ['תאריך רישום','תאריך ערך','שם','בנק','סניף','חשבון','סכום','סוג תנועה','אסמכתא','הערות'],
    [46296,46296,'אור שחם ובז',11,302,173566,100,'זיכוי מבנק',401285,'תשלום לערבות הדדית'],
    [46296,46296,'אופיר סעדון',10,747,365226,300,'זיכוי',26080911,'זיכוי מידי'],
    [46296,46296,'אלעד ארזי',14,348,581936,0,'זיכוי מבנק',5982,'(ועד הבית יולי אוגוסט (הערת לקוח'],
    [46296,46296,'אגוזי תומר והילה',11,56,3974546,0,'זיכוי מבנק',152411,'תשלום לערבות הדדית'],
    [46296,46296,'ארזי אוסנת',4,22,103268,100,'זיכוי מבנק',623253,'תשלום חוב ערבות הדדית'],
    [46296,46296,'בן קרטר',12,613,699043,350,'זיכוי מבנק',4111,'ערבות הדדית'],
    [46296,46296,'אטיאס חנית מסיקה',31,93,200300,350,'זיכוי מבנק',324026,'זיכוי מיידי'],
    [46296,46296,'אבינועם ניסים ועמליה',12,613,699999,100,'זיכוי',777456,'זיכוי'],
    [46296,46296,'ארביב הרצל ואמיליה',17,56,420131,500,'זיכוי מבנק',299565,'ערבות הדדית אוגוסט 2026'],
    [46296,46296,'אדרי חיים ועדי',9,1,704560,700,'זיכוי מבנק',111336,'זיכוי'],
    [46296,46296,'ארזי (טל) אורית',10,747,333322,100,'זיכוי',260222222,'זיכוי'],
    [46296,46296,'קרטר דורית ואריה',9,1,704560,400,'זיכוי מבנק',111336,'זיכוי'],
  ];
  const IDS = { colName: 2, colAmount: 6, colDate: 0, colNote: 9, colRef: 8, bankMonth: '2026-10' };
  const AGENT_MAP = { colName: 2, colAmount: 6, colDate: 0, colNote: 9, colRef: 8 };
  const T = (id, name, kw, fee, od, x) => Object.assign({ id, name, keywords: kw, phone: '05' + String(id).padStart(8, '0'), customAmount: fee, openingDebt: od,
    personalTariffs: fee ? [{ rate: fee, startDate: '2000-01-01', endDate: null }] : undefined }, x || {});
  // נווה ים right after 🧹 התחלה נקייה: openingDebt = Tal's "30/9" column, nothing closed.
  const fixture = (closed) => ({
    config: { amount: 300, monthMode: 'manual', manualMonth: 'אוקטובר' },
    defaultTariffs: [{ rate: 300, startDate: '2000-01-01', endDate: null }],
    tenants: [T(1, 'מגרש 1 - אדריאן דודסקו', 'אדריאן, דודסקו', null, 0), T(2, 'מגרש 2- טל ברקן', 'טל', null, 0),
      T(3, 'גוש 12 , חלקה 2', 'אורלי', null, 600), T(4, 'אור שחם ובז', 'בז, אור שחם ובז', 200, 6700),
      T(5, 'אופיר סעדון', 'אופיר סעדון', 100, 3400), T(6, 'אלעד ארזי', 'אלעד ארזי', 100, 1400),
      T(7, 'אגוזי תומר והילה', 'אגוזי, תומר והילה', 200, -300), T(8, 'ארזי אוסנת', 'אוסנת, ארזי אוסנת', null, -200, { suspended: true }),
      T(9, 'קרטר בן', 'בן, בן קרטר', 200, 1200), T(10, 'אטיאס חנית מסיקה', 'חנית, אטיאס חנית', 100, 4550),
      T(11, 'אבינועם ניסים ועמליה', 'ניסים, עמליה, אבינועם ניסים ועמליה', 200, 0), T(12, 'ארביב הרצל ואמיליה', 'הרצל, אמיליה, ארביב', null, 0, { suspended: true }),
      T(13, 'אדרי חיים ועדי', 'אדרי, אדרי חיים ועדי', 200, 3100), T(14, 'קרטר דורית ואריה', 'דורית, אריה, קרטר', 200, -300),
      T(15, 'ארזי טל (אורית)', 'ארזי טל, טל, ארזי אורית', null, 0, { suspended: true, suspensions: [{ from: '2026-10', to: null }] })],
    sentLog: {}, paymentHistory: {}, closedMonths: closed || [], closedMonthsExtra: closed || [], importedBankFingerprints: [] });
  // GET /api/data as the page receives it
  const shipped = disk => Object.assign(JSON.parse(JSON.stringify(disk)), { effectiveMonth: 'אוקטובר', currentAutoMonth: 'אוקטובר',
    splitWallMonth: S.splitWallMonthKey(disk.closedMonths, disk.config), splitWallMonthExtra: S.splitWallMonthKey(disk.closedMonthsExtra, disk.config) });
  const assignOrit = P => (P.ambiguousRows || []).forEach(r => { r._decision = 'assign'; r._assignTo = 15; });   // what Tal did
  const manual = (closed, answer) => {
    const disk = fixture(closed);
    const r = lib.runManualImport({ rows: ROWS, ids: IDS, data: shipped(disk), confirm: answer, decide: assignOrit });
    lib.runDataSync(S, disk, r.posted);
    return { r, disk };
  };
  const bal = (disk, id) => ({ debt: S.calcTotalDebt(disk, String(id), mkNow), credit: S.getCreditBalance(disk, String(id)) });
  const ALL = disk => disk.tenants.map(x => [x.name, bal(disk, x.id)]);
  // Tal's check sheet (= screenshot 3 for everyone the split did not touch)
  const EXPECT = [
    ['מגרש 1 - אדריאן דודסקו', { debt: 0, credit: 0 }], ['מגרש 2- טל ברקן', { debt: 0, credit: 0 }], ['גוש 12 , חלקה 2', { debt: 600, credit: 0 }],
    ['אור שחם ובז', { debt: 6800, credit: 0 }], ['אופיר סעדון', { debt: 3200, credit: 0 }], ['אלעד ארזי', { debt: 1400, credit: 0 }],
    ['אגוזי תומר והילה', { debt: 0, credit: 300 }], ['ארזי אוסנת', { debt: 0, credit: 300 }], ['קרטר בן', { debt: 1050, credit: 0 }],
    ['אטיאס חנית מסיקה', { debt: 4300, credit: 0 }], ['אבינועם ניסים ועמליה', { debt: 100, credit: 0 }], ['ארביב הרצל ואמיליה', { debt: 0, credit: 500 }],
    ['אדרי חיים ועדי', { debt: 2600, credit: 0 }], ['קרטר דורית ואריה', { debt: 0, credit: 500 }], ['ארזי טל (אורית)', { debt: 0, credit: 100 }]];

  t.section('v2.14.72 — THE INCIDENT, manual import (REAL analyze → REAL commit → REAL sync), after 🧹');
  for (const answer of [false, true]) {
    const { r, disk } = manual([], answer);
    const lbl = answer ? '[אישור]' : '[ביטול]';
    t.eq(lbl + ' preview equals Tal\'s screen: 9 identified · 1 ambiguous · 6 not identified', [r.P.matched.length, r.P.ambiguousRows.length, r.P.unmatched.length], [9, 1, 6]);
    t.eq(lbl + ' THE BUG (msg): no "file contains payments from N months" for an all-October file', [r.P.splitMonths, /הקובץ מכיל תשלומים מ-/.test(r.preview)], [null, false]);
    t.eq(lbl + ' nothing to split → no dialog at all', r.confirms.length, 0);
    t.eq(lbl + ' THE BUG (money): NO payment parked on August/September', Object.keys(disk.sentLog).filter(k => /_(אוגוסט|ספטמבר)$/.test(k)), []);
    t.eq(lbl + ' אופיר: whole 300 on October', B.parseSentLogAmount(disk.sentLog['5_אוקטובר']), 300);
    t.eq(lbl + ' every member equals Tal\'s sheet (אופיר 3,200 · קרטר דורית credit 500 · all others unchanged)', ALL(disk), EXPECT);
  }

  t.section('v2.14.72 — the AGENT path, same file, same state');
  {
    const disk = fixture([]);
    const res = B.analyzeBankRowsServer(ROWS, AGENT_MAP, disk.tenants, {}, '2026-10', disk.config, new Set(), {}, disk.defaultTariffs, disk.closedMonths, disk.closedMonthsExtra);
    t.eq('agent: NO key on August/September', Object.keys(res.newSentLog).filter(k => /_(אוגוסט|ספטמבר)$/.test(k)), []);
    t.eq('agent: אופיר 300 and קרטר דורית 400 stay whole on October', [B.parseSentLogAmount(res.newSentLog['5_אוקטובר']), B.parseSentLogAmount(res.newSentLog['14_אוקטובר'])], [300, 400]);
    t.eq('agent: ambiguous אורית row still queued (not guessed)', res.ambiguousMatchHits.length, 1);
  }

  t.section('v2.14.72 — what must STILL work: a genuinely OPEN month is still filled');
  {
    // August closed, September NOT yet closed (its charge is NOT in openingDebt) → the
    // split may fill September; October keeps the rest as credit.
    const { r, disk } = manual(['2026-08'], true);
    const op = r.P.lumpSplits.find(l => l.name === 'אופיר סעדון');
    t.eq('lumpSplits lists אופיר: Sep 100 · Oct 200 (Aug closed = wall)', op && op.parts, [{ mk: '2026-09', sum: 100 }, { mk: '2026-10', sum: 200 }]);
    t.eq('lumpSplits lists קרטר דורית: Sep 200 · Oct 200', (r.P.lumpSplits.find(l => l.name === 'קרטר דורית ואריה') || {}).parts, [{ mk: '2026-09', sum: 200 }, { mk: '2026-10', sum: 200 }]);
    t.eq('the file itself is still ONE month (no "N months" line)', r.P.splitMonths, null);
    t.eq('preview shows the per-tenant 🔀 line', /class="bank-lump-splits"[\s\S]*אופיר סעדון 300₪ → ספטמבר 100₪ · אוקטובר 200₪/.test(r.preview), true);
    t.eq('ONE dialog, naming the tenants and months', [r.confirms.length, /אופיר סעדון 300₪ → ספטמבר 100₪ · אוקטובר 200₪/.test(r.confirms[0]), /ביטול = לרשום הכל בחודש הנבחר בלבד/.test(r.confirms[0])], [1, true, true]);
    t.eq('[אישור] written as listed: Sep 100 + Oct 200', [B.parseSentLogAmount(disk.sentLog['5_ספטמבר']), B.parseSentLogAmount(disk.sentLog['5_אוקטובר'])], [100, 200]);
    const agent = B.analyzeBankRowsServer(ROWS, AGENT_MAP, fixture(['2026-08']).tenants, {}, '2026-10', disk.config, new Set(), {}, disk.defaultTariffs, ['2026-08'], ['2026-08']);
    t.eq('agent (parity): Sep 100 + Oct 200', [B.parseSentLogAmount(agent.newSentLog['5_ספטמבר']), B.parseSentLogAmount(agent.newSentLog['5_אוקטובר'])], [100, 200]);
  }
  {
    const { disk } = manual(['2026-08'], false);
    t.eq('[ביטול] now really means "all in the selected month": אופיר 300 on October, nothing on September',
      [B.parseSentLogAmount(disk.sentLog['5_אוקטובר']), disk.sentLog['5_ספטמבר']], [300, undefined]);
  }

  t.section('v2.14.72 — extra accounts (main == extra): the extra split obeys its OWN wall');
  {
    const tenants = [{ id: 'E', name: 'דייר', phone: '0500000009', keywords: 'דייר', customAmount: 100, openingDebt: 0,
      extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 40, matchKeywords: 'ביטוח מבנה', openingDebt: 0 }] }];
    const rows = [['שם', 'סכום', 'תאריך', 'הערות'], ['ביטוח מבנה', '120', '01/10/2026', '']];
    const map = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
    const cfg = { amount: 300, manualMonth: 'אוקטובר' };
    const keysOf = res => Object.keys(res.newSentLog).filter(k => k.includes('__acc__'));
    const none = B.analyzeBankRowsServer(rows, map, J(tenants), {}, '2026-10', cfg, new Set(), {}, null, [], []);
    t.eq('extra, nothing closed: 120 = 3×40 stays on October (no Aug/Sep)', keysOf(none).filter(k => /_(אוגוסט|ספטמבר)$/.test(k)), []);
    const open = B.analyzeBankRowsServer(rows, map, J(tenants), {}, '2026-10', cfg, new Set(), {}, null, ['2026-09'], ['2026-07']);
    t.eq('extra wall comes from closedMonthsExtra (July) — NOT the main marker (Sep): Aug + Sep filled',
      keysOf(open).filter(k => /_(אוגוסט|ספטמבר)$/.test(k)).length, 2);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.74 (1א) — account DEFINITIONS: templateId link (ה1-A), apply to all (ש2-A),
// start suspended (C), remove with balance → ⏸ (5A), template deletion guard (6A),
// required accounts for new members, פ15, validation report. REAL route bodies.
// Every assertion that a write did NOT happen also asserts its precondition.
// ════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const routeBody = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head);
    return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const run = (head, store, params, body) => {
    const code = routeBody(head); let out; const saves = [];
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves.push(Object.keys(p)); Object.assign(store, J(p)); } });
    const names = Object.keys(g);
    new Function(...names, 'req', 'res', code)(...names.map(n => g[n]),
      { params: params || {}, body: body || {}, user: { tenantId: 'B' } }, { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const APPLY = "app.post('/api/account-templates/:id/apply', authMiddleware, (req, res) => {";
  const REMOVE = "app.post('/api/account-templates/:id/remove', authMiddleware, (req, res) => {";
  const START = "app.post('/api/account-templates/:id/start-billing', authMiddleware, (req, res) => {";
  const TPLS = "app.post('/api/account-templates', authMiddleware, (req, res) => {";
  const TA_POST = "app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const TA_GET = "app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const VALID = "app.get('/api/validate-collection', authMiddleware, (req, res) => {";
  const cfg = { amount: 300, manualMonth: 'אוקטובר' };
  const MK = S.getMonthKey(cfg), EMk = S.getEffectiveMonth(cfg);
  const TPL = { id: 'tpl_ins', label: 'ביטוח מבנה', type: 'fixed', frequency: 'monthly', amount: 50, requiredForAll: true };
  const fx = () => ({
    config: J(cfg), accountTemplates: [J(TPL)],
    tenants: [
      { id: 1, name: 'אור', phone: '0501111111' },
      { id: 2, name: 'בן', phone: '0502222222', extraAccounts: [{ id: 'acc_old', label: ' ביטוח  מבנה ', amount: 50, openingDebt: 120, active: true }] },
      { id: 3, name: 'גיל', phone: '0503333333', suspended: true },
      { id: 4, name: 'דנה', phone: '0504444444', extraAccounts: [{ id: 'w', label: 'מים', amount: 30, openingDebt: 0 }] }
    ],
    sentLog: { '1_אוקטובר': 'bank_import_x_300_payer_a' }, paymentHistory: { '1': [{ month: MK, paid: true, amount: 300 }] }
  });
  const accOf = (st, tid, tplId) => (st.tenants.find(t => String(t.id) === String(tid)).extraAccounts || []).find(a => a.templateId === tplId);

  t.section('v2.14.74 (1א) — accTemplateFor: the link (ה1-A) + lazy name migration');
  {
    const L = [{ id: 'a', label: 'ביטוח מבנה' }, { id: 'b', label: 'מים' }];
    t.eq('name-only account → linked by normalized name (spaces/case)', S.accTemplateFor({ label: '  ביטוח   מבנה ' }, L).id, 'a');
    t.eq('templateId wins after a rename', S.accTemplateFor({ templateId: 'a', label: 'שם ישן' }, [{ id: 'a', label: 'ביטוח חדש' }]).id, 'a');
    t.eq('stale templateId → falls back to the name', S.accTemplateFor({ templateId: 'gone', label: 'מים' }, L).id, 'b');
    t.eq('duplicate template names → ambiguous → null (never guessed)', S.accTemplateFor({ label: 'מים' }, [{ id: 'x', label: 'מים' }, { id: 'y', label: ' מים' }]), null);
    t.eq('no templates → null', S.accTemplateFor({ label: 'מים' }, []), null);
  }

  t.section('v2.14.74 (1א) — accHasMoney: what blocks a delete');
  {
    const d = { sentLog: { '7__acc__a_אוקטובר': 'bank_import_x_50', '7__acc__r_אוקטובר': 'sent_2026-10-01' }, paymentHistory: { '7__acc__h': [{ month: '2026-09', paid: false, amount: 50 }], '7__acc__w': [{ type: 'wa_sent', month: '2026-09' }] } };
    t.eq('openingDebt ≠ 0 (debt)', S.accHasMoney(d, 7, { id: 'z', openingDebt: 40 }), true);
    t.eq('openingDebt < 0 (credit)', S.accHasMoney(d, 7, { id: 'z', openingDebt: -10 }), true);
    t.eq('a recorded payment in sentLog', S.accHasMoney(d, 7, { id: 'a', openingDebt: 0 }), true);
    t.eq('payment history record', S.accHasMoney(d, 7, { id: 'h', openingDebt: 0 }), true);
    t.eq('a reminder marker only → clean', S.accHasMoney(d, 7, { id: 'r', openingDebt: 0 }), false);
    t.eq('wa_sent record only → clean', S.accHasMoney(d, 7, { id: 'w', openingDebt: 0 }), false);
    t.eq('another member\'s key does not count', S.accHasMoney(d, 77, { id: 'a', openingDebt: 0 }), false);
  }

  t.section('v2.14.74 (1א) — 👥 החל על חברים: dryRun, commit, idempotent, money untouched');
  {
    const st = fx(); const before = J(st);
    const dry = run(APPLY, st, { id: 'tpl_ins' }, {}).out;
    t.eq('dryRun is the DEFAULT (no dryRun field) → nothing saved', JSON.stringify(st), JSON.stringify(before));
    t.eq('preview: add = אור + דנה', dry.add.map(a => a.name), ['אור', 'דנה']);
    t.eq('preview: בן already has it (by name) → skipped + relink', [dry.already.map(a => a.name), dry.relink.map(r => r.tid)], [['בן'], ['2']]);
    t.eq('preview: suspended member skipped by default', dry.skippedSuspended.map(a => a.name), ['גיל']);
    t.eq('preview: total per charge 2×50', dry.totalPerCharge, 100);
    const c = run(APPLY, st, { id: 'tpl_ins' }, { dryRun: false });
    t.eq('commit: 2 added, 1 relinked', [c.out.added, c.out.relinked], [2, 1]);
    t.eq('commit writes ONLY tenants', c.saves, [['tenants']]);
    const a1 = accOf(st, 1, 'tpl_ins');
    t.eq('new account = template, opening 0, active, owner', [a1.label, a1.amount, a1.openingDebt, a1.active, a1.payer, a1.frequency, a1.suspended], ['ביטוח מבנה', 50, 0, true, 'owner', 'monthly', undefined]);
    t.eq('בן: SAME account, templateId stamped, debt 120 untouched', [st.tenants[1].extraAccounts.length, st.tenants[1].extraAccounts[0].id, st.tenants[1].extraAccounts[0].templateId, st.tenants[1].extraAccounts[0].openingDebt], [1, 'acc_old', 'tpl_ins', 120]);
    t.eq('דנה keeps her מים account + gets ביטוח', st.tenants[3].extraAccounts.map(a => a.label), ['מים', 'ביטוח מבנה']);
    t.eq('גיל (suspended member) untouched', st.tenants[2].extraAccounts, undefined);
    t.eq('sentLog / paymentHistory / main openingDebt byte-identical', JSON.stringify([st.sentLog, st.paymentHistory, st.tenants.map(x => x.openingDebt)]), JSON.stringify([before.sentLog, before.paymentHistory, before.tenants.map(x => x.openingDebt)]));
    t.eq('the new account is charged from the active month (split: unpaid 50)', (() => { const sp = S.extraAccountSplit(st, st.tenants[0], a1, MK, EMk); return [sp.charge, sp.status]; })(), [50, 'unpaid']);
    const snap = JSON.stringify(st);
    const again = run(APPLY, st, { id: 'tpl_ins' }, { dryRun: false });
    t.eq('second run is a NO-OP (idempotent by templateId)', [again.out.added, again.out.relinked, again.saves.length, JSON.stringify(st) === snap], [0, 0, 0, true]);
  }
  {
    const st = fx();
    run(APPLY, st, { id: 'tpl_ins' }, { dryRun: false, includeSuspended: true, amounts: { '4': 75, '1': '-5' } });
    t.eq('amounts: per-member override 75; invalid (-5) → template 50', [accOf(st, 4, 'tpl_ins').amount, accOf(st, 1, 'tpl_ins').amount], [75, 50]);
    t.eq('includeSuspended → גיל gets the account', !!accOf(st, 3, 'tpl_ins'), true);
    t.eq('unknown template → error, nothing saved', run(APPLY, st, { id: 'nope' }, { dryRun: false }).saves.length, 0);
    st.accountTemplates.push({ id: 'tpl_el', label: 'חשמל', type: 'formula', frequency: 'monthly', amount: 0 });
    t.eq('computed (formula) account → refused in 1א', run(APPLY, st, { id: 'tpl_el' }, { dryRun: false }).out.ok, false);
  }
  {
    const st = fx(); st.accountTemplates.push({ id: 'tpl_dup', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 30 });
    st.accountTemplates.push({ id: 'tpl_dup2', label: 'מים ', type: 'fixed', frequency: 'monthly', amount: 30 });
    const dry = run(APPLY, st, { id: 'tpl_dup' }, {}).out;
    t.eq('duplicate names: a member who already has a same-named account is a conflict, never a twin', [dry.conflicts.map(c => c.name), dry.add.map(a => a.name)], [['דנה'], ['אור', 'בן']]);
  }

  {
    const st = fx(); st.tenants[0].extraAccounts = [{ id: 'r1', templateId: 'tpl_ins', label: 'שם שהשתנה', amount: 50, openingDebt: 0 }];
    const dry = run(APPLY, st, { id: 'tpl_ins' }, {}).out;
    t.eq('linked by templateId under ANOTHER name → already (not added, not a conflict)', [dry.already.map(a => a.name), dry.add.map(a => a.name), dry.conflicts.length], [['אור', 'בן'], ['דנה'], 0]);
    const stale = S.planApplyTemplate(st, 'tpl_ins', {});
    run(APPLY, st, { id: 'tpl_ins' }, { dryRun: false });
    t.eq('commit belt: a STALE plan (computed before the commit) adds nothing twice', [S.commitApplyTemplate(st, stale).added, st.tenants[3].extraAccounts.filter(a => a.templateId === 'tpl_ins').length], [0, 1]);
  }

  t.section('v2.14.74 (1א) — start suspended (C) + ▶ התחל גבייה לכולם');
  {
    const st = fx();
    run(APPLY, st, { id: 'tpl_ins' }, { dryRun: false, startSuspended: true });
    const a1 = accOf(st, 1, 'tpl_ins');
    t.eq('precondition: account created suspended, marked byApply, period from the active month', [a1.suspended, a1.suspendedByApply, a1.suspensions], [true, true, [{ from: MK, to: null }]]);
    t.eq('suspended → split exempt, owes 0', (() => { const sp = S.extraAccountSplit(st, st.tenants[0], a1, MK, EMk); return [sp.status, sp.owedNow]; })(), ['exempt', 0]);
    const close = lib.loadCloseExtra();
    const dc = J(st); close(dc, dc.tenants[0], MK);
    t.eq('REAL close skips it → openingDebt stays 0', accOf(dc, 1, 'tpl_ins').openingDebt, 0);
    accOf(st, 4, 'tpl_ins').suspendedByApply = undefined;                       // דנה: a MANUAL suspension
    delete accOf(st, 4, 'tpl_ins').suspendedByApply;
    const dry = run(START, st, { id: 'tpl_ins' }, {}).out;
    t.eq('preview lists only apply-suspended accounts (not a manual ⏸)', dry.start.map(s => s.name), ['אור']);
    const c = run(START, st, { id: 'tpl_ins' }, { dryRun: false }).out;
    t.eq('started 1', c.started, 1);
    t.eq('released: flag + marker gone; same-month period dropped', [accOf(st, 1, 'tpl_ins').suspended, accOf(st, 1, 'tpl_ins').suspendedByApply, accOf(st, 1, 'tpl_ins').suspensions], [undefined, undefined, undefined]);
    t.eq('…now charged (split unpaid 50)', S.extraAccountSplit(st, st.tenants[0], accOf(st, 1, 'tpl_ins'), MK, EMk).status, 'unpaid');
    t.eq('manual ⏸ (דנה) NOT lifted', accOf(st, 4, 'tpl_ins').suspended, true);
  }

  t.section('v2.14.74 (1א) — הסר מכולם: clean → deleted, with balance → ⏸ (never "inactive")');
  {
    const st = fx();
    run(APPLY, st, { id: 'tpl_ins' }, { dryRun: false });
    st.sentLog['4__acc__' + accOf(st, 4, 'tpl_ins').id + '_' + EMk] = 'manual_paid_x_amount_50';
    const dry = run(REMOVE, st, { id: 'tpl_ins' }, {}).out;
    t.eq('preview: delete אור, suspend בן (debt) + דנה (payment)', [dry.del.map(r => r.name), dry.suspend.map(r => r.name)], [['אור'], ['בן', 'דנה']]);
    const c = run(REMOVE, st, { id: 'tpl_ins' }, { dryRun: false }).out;
    t.eq('commit: 1 deleted, 2 suspended', [c.deleted, c.suspended], [1, 2]);
    t.eq('אור: account gone', accOf(st, 1, 'tpl_ins'), undefined);
    const b = st.tenants[1].extraAccounts[0];
    t.eq('בן: suspended, still ACTIVE, debt 120 kept and still visible', [b.suspended, b.active !== false, b.openingDebt, S.extraAccountSplit(st, st.tenants[1], b, MK, EMk).owedNow], [true, true, 120, 120]);
    t.eq('…with a suspension period', b.suspensions, [{ from: MK, to: null }]);
  }

  t.section('v2.14.74 (1א) — POST /api/account-templates: names, deletion guard (6A), rename keeps the link');
  {
    const st = fx(); run(APPLY, st, { id: 'tpl_ins' }, { dryRun: false });
    const keep = JSON.stringify(st);
    const del = run(TPLS, st, {}, { templates: [] });
    t.eq('deleting a template linked to 3 members → refused with the count, nothing saved', [del.out.ok, del.out.linked, del.saves.length, JSON.stringify(st) === keep], [false, 3, 0, true]);
    t.eq('duplicate names → refused', run(TPLS, st, {}, { templates: [J(TPL), Object.assign(J(TPL), { id: 'tpl_2', label: 'ביטוח  מבנה' })] }).out.ok, false);
    const free = fx(); free.tenants.forEach(x => { delete x.extraAccounts; });
    t.eq('precondition: nobody linked', S.countLinkedToTemplate(free, free.accountTemplates[0], free.accountTemplates), 0);
    t.eq('…then deleting it is allowed', run(TPLS, free, {}, { templates: [] }).out.ok, true);
    const rn = fx();
    t.eq('precondition: בן linked by NAME only', [rn.tenants[1].extraAccounts[0].templateId, S.accTemplateFor(rn.tenants[1].extraAccounts[0], rn.accountTemplates).id], [undefined, 'tpl_ins']);
    const r = run(TPLS, rn, {}, { templates: [Object.assign(J(TPL), { label: 'ביטוח דירה' })] });
    t.eq('rename: templateId stamped from the OLD list → link survives', [r.out.stamped, S.accTemplateFor(rn.tenants[1].extraAccounts[0], rn.accountTemplates).id], [1, 'tpl_ins']);
    t.eq('flags sanitized (requiredForAll kept, junk payer dropped)', (() => { const x = fx(); run(TPLS, x, {}, { templates: [Object.assign(J(TPL), { defaultPayer: 'zz' })] }); return [x.accountTemplates[0].requiredForAll, 'defaultPayer' in x.accountTemplates[0]]; })(), [true, false]);
  }

  t.section('v2.14.74 (1א) — POST /api/tenant-accounts: delete guard, פ15, templateId kept');
  {
    const st = fx();
    const blocked = run(TA_POST, st, { tenantId: '2' }, { accounts: [] });
    t.eq('deleting בן\'s account (debt 120) → refused, account kept', [blocked.out.ok, blocked.saves.length, st.tenants[1].extraAccounts.length], [false, 0, 1]);
    const ok = run(TA_POST, st, { tenantId: '4' }, { accounts: [] });
    t.eq('precondition: דנה\'s מים is clean', S.accHasMoney(fx(), 4, fx().tenants[3].extraAccounts[0]), false);
    t.eq('…deleting a clean account is allowed', [ok.out.ok, st.tenants[3].extraAccounts.length], [true, 0]);
    const p15 = fx();
    t.eq('precondition: stored openingDebt 120', p15.tenants[1].extraAccounts[0].openingDebt, 120);
    run(TA_POST, p15, { tenantId: '2' }, { accounts: [{ id: 'acc_old', label: 'ביטוח מבנה', amount: 50 }] });
    t.eq('פ15: posted WITHOUT openingDebt → keeps 120 (was NaN → null)', p15.tenants[1].extraAccounts[0].openingDebt, 120);
    t.eq('…and the name link becomes templateId', p15.tenants[1].extraAccounts[0].templateId, 'tpl_ins');
    run(TA_POST, p15, { tenantId: '2' }, { accounts: [{ id: 'acc_old', label: 'ביטוח מבנה', amount: 50, openingDebt: 0 }] });
    t.eq('an explicit 0 is still saved as 0', p15.tenants[1].extraAccounts[0].openingDebt, 0);
    const ap = fx(); run(APPLY, ap, { id: 'tpl_ins' }, { dryRun: false, startSuspended: true });
    const a = accOf(ap, 1, 'tpl_ins');
    run(TA_POST, ap, { tenantId: '1' }, { accounts: [Object.assign(J(a), { label: 'שם אחר' })] });
    t.eq('modal save keeps templateId (rename-safe) + suspendedByApply', [accOf(ap, 1, 'tpl_ins') && accOf(ap, 1, 'tpl_ins').label, accOf(ap, 1, 'tpl_ins').suspendedByApply], ['שם אחר', true]);
    const g = run(TA_GET, fx(), { tenantId: '2' }).out;
    t.eq('GET exposes hasMoney (🗑️ guard in the modal)', g.accounts[0].hasMoney, true);
  }

  t.section('v2.14.74 (1א) — POST /api/data: new member gets required accounts; existing keep theirs');
  {
    const st0 = src.indexOf('// ── v2.14.74 (1א): extra-account DEFINITIONS on the big write path');
    const blk = src.slice(src.indexOf('try {', st0), src.indexOf("} catch (e) { console.error('[required accounts]'", st0)) + '} catch (e) { throw e; }';
    const runSync = (disk, tenants) => { const body = { tenants };
      new Function('req', 'loadTenantData', 'getMonthKey', 'applyRequiredAccounts', 'console', blk)
        ({ body, user: { tenantId: 'B' } }, () => disk, S.getMonthKey, S.applyRequiredAccounts, console); return body.tenants; };
    const disk = fx(); run(APPLY, disk, { id: 'tpl_ins' }, { dryRun: false });
    const page = J(disk.tenants).map(x => { delete x.extraAccounts; return x; });   // a page that never loaded them
    page.push({ id: 9, name: 'חדש', phone: '0509999999' }, { id: 10, name: 'מושהה', phone: '0501010101', suspended: true });
    const out = runSync(disk, page);
    t.eq('existing members posted WITHOUT extraAccounts keep the stored ones', out.slice(0, 4).map(x => (x.extraAccounts || []).length), disk.tenants.map(x => (x.extraAccounts || []).length));
    const n9 = out.find(x => x.id === 9).extraAccounts;
    t.eq('new member → required account (template, 50, linked)', [n9.length, n9[0].templateId, n9[0].amount, n9[0].openingDebt], [1, 'tpl_ins', 50, 0]);
    t.eq('new member created suspended → account suspended (no byApply marker)', [out.find(x => x.id === 10).extraAccounts[0].suspended, out.find(x => x.id === 10).extraAccounts[0].suspendedByApply], [true, undefined]);
    const noReq = fx(); delete noReq.accountTemplates[0].requiredForAll;
    t.eq('template NOT required → new member gets nothing', runSync(noReq, [{ id: 9, name: 'חדש' }])[0].extraAccounts, undefined);
    const plain = { config: J(cfg), tenants: [{ id: 1, name: 'א', customAmount: 230 }] };
    const pg = [{ id: 1, name: 'א', customAmount: 250 }, { id: 2, name: 'ב' }]; const pgBefore = JSON.stringify(pg);
    t.eq('building WITHOUT extra accounts: posted tenants byte-identical (main path untouched)', JSON.stringify(runSync(plain, pg)), pgBefore);
    const posted = [{ id: 2, name: 'בן', extraAccounts: [] }];
    t.eq('an explicit extraAccounts array is respected (not carried over)', runSync(fx(), posted)[0].extraAccounts, []);
  }

  t.section('v2.14.74 (1א) — 🩺 GET /api/validate-collection (read-only)');
  {
    const st = fx();
    st.accountTemplates.push({ id: 'tpl_z', label: 'קרן', type: 'fixed', frequency: 'monthly', amount: 0 });
    st.tenants[3].extraAccounts.push({ id: 'off', label: 'חניה', amount: 20, openingDebt: 60, active: false });
    st.tenants[3].extraAccounts.push({ id: 'z0', label: 'קרן', amount: 0, openingDebt: 0, payer: 'tenant' });
    const before = JSON.stringify(st);
    const v = run(VALID, st).out;
    const by = c => (v.issues.find(i => i.code === c) || { items: [] }).items;
    t.eq('read-only: store byte-identical', JSON.stringify(st), before);
    t.eq('missing required: אור, גיל, דנה (בן linked by name)', by('missingRequired'), ['אור', 'גיל', 'דנה']);
    t.eq('hidden debt: inactive חניה with ₪60', by('hiddenDebt'), ['דנה · חניה (₪60)']);
    t.eq('unlinked: מים, חניה', by('unlinked'), ['דנה · מים', 'דנה · חניה']);
    t.eq('zero template + zero active account', [by('zeroTemplate'), by('zeroAccount')], [['קרן'], ['דנה · קרן']]);
    t.eq('payer = tenant without a tenant phone', by('payerNoPhone'), ['דנה · קרן']);
    t.eq('name-only links reported as info', by('nameOnlyLink'), ['בן · ביטוח מבנה', 'דנה · קרן']);
    t.eq('summary counts errors', [v.summary.members, v.summary.templates, v.summary.errors], [4, 2, 2]);
    const clean = { config: J(cfg), tenants: [{ id: 1, name: 'א', phone: '050' }] };
    t.eq('building without extras → no issues', S.validateCollection(clean).issues, []);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.75 (1ב) — tenants file: extra-account columns (פ9). Three columns per FIXED
// definition, tri-state (absent column / empty cell = untouched), export → import = no-op,
// "לא" never deletes money, new members get required accounts once (never a twin).
// REAL route bodies; every "nothing happened" assertion also asserts its precondition.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const routeBody = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head);
    return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const run = (head, store, body) => {
    const code = routeBody(head); let out; const saves = [];
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves.push(Object.keys(p)); Object.assign(store, J(p)); } });
    const names = Object.keys(g);
    new Function(...names, 'req', 'res', code)(...names.map(n => g[n]),
      { params: {}, body: body || {}, user: { tenantId: 'B' } }, { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const POST = "app.post('/api/tenant-file-accounts', authMiddleware, (req, res) => {";
  const GET = "app.get('/api/tenant-file-accounts', authMiddleware, (req, res) => {";
  const cfg = { amount: 300, manualMonth: 'אוקטובר' };
  const MK = S.getMonthKey(cfg), EMk = S.getEffectiveMonth(cfg);
  const fx = () => ({
    config: J(cfg),
    accountTemplates: [
      { id: 'tpl_ins', label: 'ביטוח מבנה', type: 'fixed', frequency: 'monthly', amount: 50, requiredForAll: true },
      { id: 'tpl_w', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 30 },
      { id: 'tpl_el', label: 'חשמל', type: 'formula', frequency: 'monthly', amount: 0 }
    ],
    tenants: [
      { id: 1, name: 'אור', phone: '0501111111' },
      { id: 2, name: 'בן', phone: '0502222222', extraAccounts: [{ id: 'b1', templateId: 'tpl_ins', label: 'ביטוח מבנה', amount: 50, openingDebt: 120, active: true }] },
      { id: 3, name: 'גיל', phone: '0503333333', extraAccounts: [{ id: 'g1', label: 'ביטוח מבנה', amount: 55.5, openingDebt: -40, suspended: true, suspensions: [{ from: '2026-09', to: null }] }] },
      { id: 4, name: 'דנה', phone: '0504444444', extraAccounts: [{ id: 'd1', templateId: 'tpl_w', label: 'מים', amount: 30, openingDebt: 0 }, { id: 'd2', label: 'ביטוח מבנה', amount: 50, openingDebt: 60, active: false }] }
    ],
    sentLog: { '1_אוקטובר': 'bank_import_x_300' }, paymentHistory: { '1': [{ month: MK, paid: true, amount: 300 }] }
  });
  const accOf = (st, tid, tplId) => (st.tenants.find(t => String(t.id) === String(tid)).extraAccounts || []).find(a => S.accTemplateFor(a, st.accountTemplates) && S.accTemplateFor(a, st.accountTemplates).id === tplId);
  const H = ['ביטוח מבנה', 'ביטוח מבנה – סכום', 'ביטוח מבנה – יתרת פתיחה'];
  const row = (n, tid, cells, extra) => Object.assign({ row: n, tenantId: tid, name: 'x' + n, cells }, extra || {});

  t.section('v2.14.75 (1ב) — headers + cells');
  {
    const T = fx().accountTemplates;
    t.eq('exact name → status', S.tfParseAccountHeader(' ביטוח  מבנה ', T), { tplId: 'tpl_ins', field: 'status' });
    t.eq('"– סכום" / "-סכום" / "_סכום" → amount', ['ביטוח מבנה – סכום', 'ביטוח מבנה-סכום', 'ביטוח מבנה_סכום'].map(h => S.tfParseAccountHeader(h, T).field), ['amount', 'amount', 'amount']);
    t.eq('"– יתרת פתיחה" / "– חוב התחלתי" → openingDebt', ['ביטוח מבנה – יתרת פתיחה', 'מים - חוב התחלתי'].map(h => [S.tfParseAccountHeader(h, T).tplId, S.tfParseAccountHeader(h, T).field]), [['tpl_ins', 'openingDebt'], ['tpl_w', 'openingDebt']]);
    t.eq('no separator ("ביטוח מבנהסכום") → not a column', S.tfParseAccountHeader('ביטוח מבנהסכום', T), null);
    t.eq('unknown suffix / unknown name → null', [S.tfParseAccountHeader('מים – הערה', T), S.tfParseAccountHeader('גינה', T)], [null, null]);
    t.eq('longest name wins ("מים חמים – סכום" ≠ "מים")', S.tfParseAccountHeader('מים חמים – סכום', T.concat([{ id: 'tpl_hw', label: 'מים חמים', type: 'fixed' }])).tplId, 'tpl_hw');
    t.eq('status values', ['', 'פעיל', 'כן', 'מושהה', 'לא', 'לא פעיל'].map(v => S.tfParseStatusCell(v).value), [null, 'active', 'active', 'suspended', 'none', null]);
    t.eq('unrecognized status → error', S.tfParseStatusCell('אולי').ok, false);
    t.eq('money: "" → null (no change), "1,200 ₪" → 1200, "0" → 0', [S.tfParseMoneyCell('', true).value, S.tfParseMoneyCell('1,200 ₪', true).value, S.tfParseMoneyCell('0', false).value], [null, 1200, 0]);
    t.eq('money: negative allowed only for the opening balance', [S.tfParseMoneyCell('-40', true).value, S.tfParseMoneyCell('-40', false).ok, S.tfParseMoneyCell('abc', true).ok], [-40, false, false]);
  }

  t.section('v2.14.75 (1ב) — GET: export columns + cells (read-only)');
  {
    const st = fx(); const before = JSON.stringify(st);
    const e = run(GET, st).out;
    t.eq('read-only', JSON.stringify(st), before);
    t.eq('4 columns per FIXED definition (v2.14.84: + משלם; computed חשמל excluded) + v2.14.106 בעלים / שוכר at the end', e.headers, H.concat(['ביטוח מבנה – משלם', 'מים', 'מים – סכום', 'מים – יתרת פתיחה', 'מים – משלם', 'בעלים', 'שוכר']));
    t.eq('not linked → empty cells (v2.14.106: + בעלים עצמו / שוכר אין)', e.byTenant['1'], ['', '', '', '', '', '', '', '', 'עצמו', 'אין']);
    t.eq('linked active with debt', e.byTenant['2'].slice(0, 3), ['פעיל', 50, 120]);
    t.eq('linked by NAME only, suspended, credit, decimal amount', e.byTenant['3'].slice(0, 3), ['מושהה', 55.5, -40]);
    t.eq('inactive account → "לא פעיל" (never silently "פעיל"); legacy payer → בעלים', e.byTenant['4'].slice(0, 8), ['לא פעיל', 50, 60, 'בעלים', 'פעיל', 30, 0, 'בעלים']);
    t.eq('building without definitions → no columns', run(GET, { config: J(cfg), tenants: [{ id: 1 }] }).out.headers, []);
  }

  t.section('v2.14.75 (1ב) — ROUND TRIP: export → import = no change');
  {
    const st = fx(); const e = run(GET, st).out; const before = JSON.stringify(st);
    // what Excel hands back (raw:false → strings)
    const rows = st.tenants.map((x, i) => row(i + 2, x.id, e.byTenant[String(x.id)].map(v => String(v))));
    const dry = run(POST, st, { headers: e.headers, rows }).out;
    t.eq('precondition: columns recognized (8 incl. משלם + v2.14.106 בעלים / שוכר)', dry.columns.recognized.length, 10);
    t.eq('plan: nothing to do, no errors', [dry.items.length, dry.errors.length, dry.warnings.length], [0, 0, 0]);
    const c = run(POST, st, { headers: e.headers, rows, dryRun: false });
    t.eq('commit: 0 writes, store byte-identical', [c.out.created + c.out.updated + c.out.deleted, c.saves.length, JSON.stringify(st) === before], [0, 0, true]);
  }

  t.section('v2.14.75 (1ב) — import: create / update / suspend / remove');
  {
    const st = fx(); const before = J(st);
    const rows = [
      row(2, 1, ['פעיל', '', '200']),          // אור: new link, template amount, opening 200
      row(3, 2, ['', '65', '']),               // בן: amount only
      row(4, 3, ['פעיל', '', '0']),            // גיל: un-suspend + opening 0
      row(5, 4, ['', '', ''])                  // דנה: blank → untouched (inactive stays)
    ];
    const dry = run(POST, st, { headers: H, rows });
    t.eq('dryRun is the DEFAULT → nothing saved', [dry.saves.length, JSON.stringify(st) === JSON.stringify(before)], [0, true]);
    t.eq('plan counts', dry.out.counts, { create: 1, update: 2, delete: 0, slots: 0 });
    t.eq('preview lines', dry.out.items.map(i => [i.name, i.action, i.changes]), [
      ['אור', 'create', ['שיוך חדש', 'סכום 50', 'יתרת פתיחה 200']],
      ['בן', 'update', ['סכום: 50 → 65 (מ-10/2026)']],
      ['גיל', 'update', ['יתרת פתיחה: -40 → 0', 'סטטוס: מושהה → פעיל']]]);
    const c = run(POST, st, { headers: H, rows, dryRun: false });
    t.eq('commit: 1 created, 2 updated; writes ONLY tenants', [c.out.created, c.out.updated, c.saves], [1, 2, [['tenants']]]);
    const a1 = accOf(st, 1, 'tpl_ins');
    t.eq('אור: linked account from the definition, opening 200', [a1.templateId, a1.amount, a1.openingDebt, a1.active, a1.suspended], ['tpl_ins', 50, 200, true, undefined]);
    t.eq('…the single source (extraAccountSplit) now shows prior 200 + month 50', (() => { const sp = S.extraAccountSplit(st, st.tenants[0], a1, MK, EMk); return [sp.prior, sp.charge, sp.owedNow]; })(), [200, 50, 250]);
    t.eq('בן: amount 65, debt 120 kept', [accOf(st, 2, 'tpl_ins').amount, accOf(st, 2, 'tpl_ins').openingDebt], [65, 120]);
    const g = accOf(st, 3, 'tpl_ins');
    t.eq('גיל: un-suspended, period closed at the month before, templateId stamped', [g.suspended, g.suspensions, g.templateId], [undefined, [{ from: '2026-09', to: S.monthBeforeKey(MK) }], 'tpl_ins']);
    t.eq('דנה (blank cells): untouched — inactive account stays inactive', JSON.stringify(st.tenants[3]), JSON.stringify(before.tenants[3]));
    t.eq('sentLog / paymentHistory / main openingDebt byte-identical', JSON.stringify([st.sentLog, st.paymentHistory, st.tenants.map(x => x.openingDebt)]), JSON.stringify([before.sentLog, before.paymentHistory, before.tenants.map(x => x.openingDebt)]));
    const snap = JSON.stringify(st);
    const again = run(POST, st, { headers: H, rows, dryRun: false });
    t.eq('same file again → NO-OP (idempotent)', [again.out.created + again.out.updated, again.saves.length, JSON.stringify(st) === snap], [0, 0, true]);
  }
  {
    const st = fx();
    const c = run(POST, st, { headers: H, rows: [row(2, 2, ['מושהה', '', '']), row(3, 1, ['מושהה', '45', ''])], dryRun: false }).out;
    t.eq('"מושהה": בן suspended with a period; אור created suspended at 45', [accOf(st, 2, 'tpl_ins').suspended, accOf(st, 2, 'tpl_ins').suspensions, accOf(st, 1, 'tpl_ins').suspended, accOf(st, 1, 'tpl_ins').amount, c.created], [true, [{ from: MK, to: null }], true, 45, 1]);
    t.eq('…created suspended by the FILE is not "▶ התחל גבייה" material (no byApply marker)', accOf(st, 1, 'tpl_ins').suspendedByApply, undefined);
    t.eq('…suspended → exempt in the split (owes only the opening balance)', S.extraAccountSplit(st, st.tenants[1], accOf(st, 2, 'tpl_ins'), MK, EMk).status, 'exempt');
  }
  {
    const st = fx(); st.tenants[0].extraAccounts = [{ id: 'o1', templateId: 'tpl_ins', label: 'ביטוח מבנה', amount: 50, openingDebt: 0 }];
    t.eq('precondition: אור\'s account is clean, בן\'s has 120', [S.accHasMoney(st, 1, st.tenants[0].extraAccounts[0]), S.accHasMoney(st, 2, st.tenants[1].extraAccounts[0])], [false, true]);
    const r = run(POST, st, { headers: H, rows: [row(2, 1, ['לא', '', '']), row(3, 2, ['לא', '', ''])], dryRun: false });
    t.eq('"לא": clean account deleted; account with money NOT deleted (warning)', [r.out.deleted, accOf(st, 1, 'tpl_ins'), !!accOf(st, 2, 'tpl_ins'), r.out.warnings.length], [1, undefined, true, 1]);
    t.eq('…the warning tells to write "מושהה"', /מושהה/.test(r.out.warnings[0].msg), true);
    const stale = S.planTenantFileAccounts(st, { headers: H, rows: [row(2, 4, ['לא', '', ''])] });
    t.eq('precondition: דנה\'s inactive ביטוח has 60 → planner already refuses', stale.items.length, 0);
    const st2 = fx(); st2.tenants[0].extraAccounts = [{ id: 'o1', templateId: 'tpl_ins', label: 'ביטוח מבנה', amount: 50, openingDebt: 0 }];
    const plan = S.planTenantFileAccounts(st2, { headers: H, rows: [row(2, 1, ['לא', '', ''])] });
    t.eq('precondition: a stale plan says delete', plan.items.map(i => i.action), ['delete']);
    st2.sentLog['1__acc__o1_' + EMk] = 'bank_import_x_50';                      // money arrives after the plan
    const st3 = fx();
    const cplan = S.planTenantFileAccounts(st3, { headers: H, rows: [row(2, 1, ['פעיל', '', ''])] });
    t.eq('precondition: a stale plan says create for אור', cplan.items.map(i => i.action), ['create']);
    st3.tenants[0].extraAccounts = [{ id: 'late', templateId: 'tpl_ins', label: 'ביטוח מבנה', amount: 50, openingDebt: 0 }];
    t.eq('commit belt: already linked meanwhile → no twin', [S.commitTenantFileAccounts(st3, cplan).created, st3.tenants[0].extraAccounts.length], [0, 1]);
    t.eq('commit belt: money appeared → NOT deleted', [S.commitTenantFileAccounts(st2, plan).deleted, !!accOf(st2, 1, 'tpl_ins')], [0, true]);
  }

  t.section('v2.14.75 (1ב) — tri-state, errors and conflicts');
  {
    const st = fx(); const before = JSON.stringify(st);
    const onlyOd = run(POST, st, { headers: ['ביטוח מבנה – יתרת פתיחה'], rows: [row(2, 2, ['10']), row(3, 1, ['70'])], dryRun: false }).out;
    t.eq('opening-balance column ALONE: בן 120 → 10; amount/status untouched', [accOf(st, 2, 'tpl_ins').openingDebt, accOf(st, 2, 'tpl_ins').amount, accOf(st, 2, 'tpl_ins').suspended], [10, 50, undefined]);
    t.eq('…a member without the account is NOT linked by a number alone (warning, nothing created)', [onlyOd.created, accOf(st, 1, 'tpl_ins'), onlyOd.warnings.length], [0, undefined, 1]);
    const st2 = fx(); const b2 = JSON.stringify(st2);
    const bad = run(POST, st2, { headers: H, rows: [row(2, 2, ['אולי', '', '']), row(3, 2, ['', '-5', '']), row(4, 2, ['לא', '', '5'])], dryRun: false }).out;
    t.eq('bad status / negative amount / "לא"+value → 3 row errors, nothing written', [bad.errors.length, JSON.stringify(st2) === b2], [3, true]);
    const st3 = fx(); st3.tenants[0].extraAccounts = [{ id: 'z', templateId: 'tpl_w', label: 'ביטוח מבנה', amount: 1, openingDebt: 0 }];
    const cf = run(POST, st3, { headers: H, rows: [row(2, 1, ['פעיל', '', ''])], dryRun: false }).out;
    t.eq('same-named account linked ELSEWHERE → error, never a twin', [cf.errors.length, cf.created, st3.tenants[0].extraAccounts.length], [1, 0, 1]);
    const cols = run(POST, fx(), { headers: ['חשמל', 'גינה', 'ביטוח מבנה', 'ביטוח  מבנה'], rows: [] }).out.columns;
    t.eq('computed / unknown / duplicate columns reported, not imported', [cols.computed, cols.unknown, cols.duplicate, cols.recognized.length], [['חשמל'], ['גינה'], ['ביטוח  מבנה'], 1]);
    t.eq('unknown member id → row error', run(POST, fx(), { headers: H, rows: [row(2, 99, ['פעיל', '', ''])] }).out.errors.length, 1);
    t.eq('zero amount → warning', run(POST, fx(), { headers: H, rows: [row(2, 1, ['פעיל', '0', ''])] }).out.warnings.length, 1);
    t.eq('"פעיל" on an INACTIVE account reactivates it (the change says the balance will show)', run(POST, fx(), { headers: H, rows: [row(2, 4, ['פעיל', '', ''])] }).out.items[0].changes[0].includes('לא פעיל'), true);
    t.eq('invalid request → refused', run(POST, fx(), { headers: 'x' }).out.ok, false);
    void before;
  }

  t.section('v2.14.75 (1ב) — NEW members: required account once (POST /api/data → file columns)');
  {
    const st0 = src.indexOf('// ── v2.14.74 (1א): extra-account DEFINITIONS on the big write path');
    const blk = src.slice(src.indexOf('try {', st0), src.indexOf("} catch (e) { console.error('[required accounts]'", st0)) + '} catch (e) { throw e; }';
    const runSync = (disk, tenants) => { const body = { tenants };
      new Function('req', 'loadTenantData', 'getMonthKey', 'applyRequiredAccounts', 'console', blk)
        ({ body, user: { tenantId: 'B' } }, () => disk, S.getMonthKey, S.applyRequiredAccounts, console); return body.tenants; };
    const st = fx();
    const newRows = [row(6, null, ['פעיל', '70', '15'], { name: 'חדש' }), row(7, null, ['', '', ''], { name: 'רגיל' }), row(8, null, ['', '', '', 'פעיל', '', ''], { name: 'מים' })];
    const H6 = H.concat(['מים', 'מים – סכום', 'מים – יתרת פתיחה']);
    const dry = run(POST, st, { headers: H6, rows: newRows }).out;
    t.eq('preview of a new member = an UPDATE of the required account it will get (not a 2nd create)', dry.items.filter(i => i.name === 'חדש').map(i => [i.action, i.isNew]), [['update', true]]);
    t.eq('preview: non-required מים = create; blank row = nothing', dry.items.filter(i => i.name !== 'חדש').map(i => [i.name, i.label, i.action]), [['מים', 'מים', 'create']]);
    const page = J(st.tenants).concat([{ id: 50, name: 'חדש', phone: '0505' }, { id: 51, name: 'רגיל', phone: '0506' }, { id: 52, name: 'מים', phone: '0507' }]);
    st.tenants = runSync(J(st), page);                                           // REAL POST /api/data block
    t.eq('precondition: POST /api/data gave each new member the required ביטוח', [50, 51, 52].map(id => !!accOf(st, id, 'tpl_ins')), [true, true, true]);
    const commitRows = newRows.map((r, i) => Object.assign({}, r, { tenantId: [50, 51, 52][i] }));
    const c = run(POST, st, { headers: H6, rows: commitRows, dryRun: false }).out;
    const n = st.tenants.find(x => x.id === 50).extraAccounts;
    t.eq('חדש: ONE ביטוח account, amount 70, opening 15', [n.length, n[0].amount, n[0].openingDebt], [1, 70, 15]);
    t.eq('רגיל: required account untouched (template amount, 0)', [accOf(st, 51, 'tpl_ins').amount, accOf(st, 51, 'tpl_ins').openingDebt], [50, 0]);
    t.eq('מים: ביטוח (required) + מים (file)', st.tenants.find(x => x.id === 52).extraAccounts.map(a => a.label), ['ביטוח מבנה', 'מים']);
    t.eq('commit counts', [c.created, c.updated], [1, 1]);
  }

  t.section('v2.14.75 (1ב) — column names come from the SETTINGS (any names, several accounts)');
  {
    const st = { config: J(cfg), accountTemplates: [
      { id: 'a', label: 'קרן שיפוצים', type: 'fixed', frequency: 'monthly', amount: 80 },
      { id: 'b', label: 'גינון', type: 'fixed', frequency: 'quarterly', amount: 120 },
      { id: 'c', label: 'חניה מקורה', type: 'fixed', frequency: 'monthly', amount: 40 }],
      tenants: [{ id: 1, name: 'אור', extraAccounts: [{ id: 'x', templateId: 'a', label: 'קרן שיפוצים', amount: 80, openingDebt: 160 }] },
                { id: 2, name: 'בן', extraAccounts: [{ id: 'y', templateId: 'c', label: 'חניה מקורה', amount: 40, openingDebt: 0, suspended: true }] }],
      sentLog: {}, paymentHistory: {} };
    const e = run(GET, st).out;
    t.eq('3 accounts → 12 columns, each named by its definition', e.headers, ['קרן שיפוצים', 'קרן שיפוצים – סכום', 'קרן שיפוצים – יתרת פתיחה', 'קרן שיפוצים – משלם', 'גינון', 'גינון – סכום', 'גינון – יתרת פתיחה', 'גינון – משלם', 'חניה מקורה', 'חניה מקורה – סכום', 'חניה מקורה – יתרת פתיחה', 'חניה מקורה – משלם', 'בעלים', 'שוכר']);
    t.eq('no column carries a fixed example name', e.headers.some(h => h.includes('ביטוח')), false);
    t.eq('each account in its own cells', [e.byTenant['1'].slice(0, 12), e.byTenant['2'].slice(0, 12)], [['פעיל', 80, 160, 'בעלים', '', '', '', '', '', '', '', ''], ['', '', '', '', '', '', '', '', 'מושהה', 40, 0, 'בעלים']]);
    const rows = [{ row: 2, tenantId: 2, name: 'בן', cells: ['', '', '', '', 'פעיל', '', '300', '', 'פעיל', '', '', ''] }];
    const c = run(POST, st, { headers: e.headers, rows, dryRun: false }).out;
    t.eq('one row edits two different accounts independently', [c.created, c.updated, accOf(st, 2, 'b').openingDebt, accOf(st, 2, 'b').amount, accOf(st, 2, 'c').suspended, accOf(st, 1, 'a').openingDebt], [1, 1, 300, 120, undefined, 160]);
    st.accountTemplates[1].label = 'גינון ופיתוח';                                   // renamed in settings
    const e2 = run(GET, st).out;
    t.eq('rename in settings → the export uses the NEW name (link kept by templateId)', [e2.headers[4], e2.byTenant['2'][4]], ['גינון ופיתוח', 'פעיל']);
    const old = run(POST, st, { headers: e.headers, rows: [] }).out.columns;
    t.eq('an OLD file with the old name → reported as unknown, not imported', old.unknown.includes('גינון') && !old.recognized.some(r => r.header === 'גינון'), true);
  }

  t.section('v2.14.75 (1ב) — building without extra accounts');
  {
    const st = { config: J(cfg), tenants: [{ id: 1, name: 'א' }] }; const b = JSON.stringify(st);
    const r = run(POST, st, { headers: ['הערות'], rows: [row(2, 1, ['משהו'])], dryRun: false });
    t.eq('no definitions → templates 0, nothing recognized, nothing written', [r.out.ok, r.saves.length, JSON.stringify(st) === b], [true, 0, true]);
    t.eq('…dry plan reports templates: 0 (the page shows nothing)', run(POST, st, { headers: ['הערות'], rows: [] }).out.templates, 0);
  }

  // ════════════════════════════════════════════════════════════════
  // v2.14.84 (1ב2) — "<שם החשבון> – משלם" column. Locked (Tal 2026-11-09): ת1-A values
  // (בעלים/בעל הבית/חבר/owner · שוכר/tenant), ת2-A legacy undefined = בעלים (no write),
  // ת3-A bad value = row error, ת4-A "לא"+payer = contradiction, ת5-A renter-phone warning
  // only on change/create, ת6-A always allowed / immediate / not dated, ת7-A no renter columns.
  // Payer = ROUTING, never money: every case also asserts money stores byte-identical.
  // ════════════════════════════════════════════════════════════════
  const HP = H.concat(['ביטוח מבנה – משלם']);
  const money = st => JSON.stringify([st.sentLog, st.paymentHistory, st.tenants.map(x => [x.openingDebt, (x.extraAccounts || []).map(a => [a.amount, a.openingDebt, a.amountTariffs])])]);
  const withRenter = (st, tid, phone) => { st.tenants.find(x => x.id === tid).tenant = { name: 'שוכר ' + tid, phone: phone || '', email: '' }; return st; };

  t.section('v2.14.84 (1ב2) — payer header + cell parsing');
  {
    const T = fx().accountTemplates;
    t.eq('"– משלם" / "-מי משלם" / "_payer" / "מים: משלם" → payer', ['ביטוח מבנה – משלם', 'ביטוח מבנה-מי משלם', 'ביטוח מבנה_payer', 'מים: משלם'].map(h => { const r = S.tfParseAccountHeader(h, T); return r && [r.tplId, r.field]; }),
      [['tpl_ins', 'payer'], ['tpl_ins', 'payer'], ['tpl_ins', 'payer'], ['tpl_w', 'payer']]);
    t.eq('"משלם" alone / no separator → not an account column', [S.tfParseAccountHeader('משלם', T), S.tfParseAccountHeader('ביטוח מבנהמשלם', T)], [null, null]);
    t.eq('owner aliases (ת1-A)', ['בעלים', ' בעל  הבית ', 'בעלת הבית', 'חבר', 'חברה', 'OWNER'].map(v => S.tfParsePayerCell(v).value), ['owner', 'owner', 'owner', 'owner', 'owner', 'owner']);
    t.eq('renter aliases', ['שוכר', 'שוכרת', 'Tenant', 'renter'].map(v => S.tfParsePayerCell(v).value), ['tenant', 'tenant', 'tenant', 'tenant']);
    t.eq('empty → null (no change)', [S.tfParsePayerCell('').value, S.tfParsePayerCell(null).value, S.tfParsePayerCell('  ').value], [null, null, null]);
    t.eq('"דייר" / "שניהם" / "בעלים ושוכר" → error (one payer per account, ה13-A)', ['דייר', 'שניהם', 'בעלים ושוכר'].map(v => S.tfParsePayerCell(v).ok), [false, false, false]);
    t.eq('label: legacy undefined → בעלים', [S.tfPayerLabel(undefined), S.tfPayerLabel('owner'), S.tfPayerLabel('tenant')], ['בעלים', 'בעלים', 'שוכר']);
  }

  t.section('v2.14.84 (1ב2) — export writes the current payer');
  {
    const st = fx(); st.tenants[1].extraAccounts[0].payer = 'tenant'; st.tenants[2].extraAccounts[0].payer = 'owner';
    const e = run(GET, st).out;
    t.eq('payer column follows the 3 existing ones', e.headers.slice(0, 4), HP);
    t.eq('tenant → שוכר · owner → בעלים · legacy undefined → בעלים · unlinked → ""', [e.byTenant['2'][3], e.byTenant['3'][3], e.byTenant['4'][7], e.byTenant['1'][3]], ['שוכר', 'בעלים', 'בעלים', '']);
  }

  t.section('v2.14.84 (1ב2) — ROUND TRIP with payers = 0 changes, 0 warnings, 0 writes');
  {
    const st = fx(); st.tenants[1].extraAccounts[0].payer = 'tenant';             // שוכר WITHOUT a renter phone
    st.tenants[3].extraAccounts[0].payer = 'owner';
    t.eq('precondition: a שוכר payer with no renter phone exists', !(st.tenants[1].tenant && st.tenants[1].tenant.phone), true);
    const e = run(GET, st).out; const before = JSON.stringify(st);
    const rows = st.tenants.map((x, i) => row(i + 2, x.id, e.byTenant[String(x.id)].map(v => String(v))));
    const dry = run(POST, st, { headers: e.headers, rows }).out;
    t.eq('precondition: 8 columns recognized, 2 of them payer', [dry.columns.recognized.length, dry.columns.recognized.filter(c => c.field === 'payer').length], [10, 2]);
    t.eq('plan: 0 items, 0 errors, 0 warnings (ת5-A: unchanged שוכר is not re-warned)', [dry.items.length, dry.errors.length, dry.warnings.length], [0, 0, 0]);
    const c = run(POST, st, { headers: e.headers, rows, dryRun: false });
    t.eq('commit: 0 writes, legacy undefined NOT stamped "owner" (ת2-A)', [c.saves.length, JSON.stringify(st) === before, st.tenants[3].extraAccounts[1].payer], [0, true, undefined]);
  }

  t.section('v2.14.84 (1ב2) — update / create / defaults');
  {
    const st = withRenter(fx(), 2, '0529999999'); const m0 = money(st);
    const sp0 = JSON.stringify(S.extraAccountSplit(st, st.tenants[1], st.tenants[1].extraAccounts[0], MK, EMk));
    const r = run(POST, st, { headers: HP, rows: [row(2, 2, ['', '', '', 'שוכר']), row(3, 3, ['', '', '', 'בעלים'])], dryRun: false });
    t.eq('בן: legacy → שוכר (renter has a phone → no warning); גיל: "בעלים" on legacy = no change', [r.out.updated, r.out.warnings.length, accOf(st, 2, 'tpl_ins').payer, accOf(st, 3, 'tpl_ins').payer], [1, 0, 'tenant', undefined]);
    t.eq('…writes ONLY tenants; money stores byte-identical; split identical', [r.saves, money(st) === m0, JSON.stringify(S.extraAccountSplit(st, st.tenants[1], st.tenants[1].extraAccounts[0], MK, EMk)) === sp0], [[['tenants']], true, true]);
    const back = run(POST, st, { headers: HP, rows: [row(2, 2, ['', '', '', 'חבר'])] }).out;
    t.eq('שוכר → "חבר" = back to בעלים, the preview says so', back.items.map(i => i.changes), [['משלם: שוכר → בעלים']]);
    run(POST, st, { headers: HP, rows: [row(2, 2, ['', '', '', 'חבר'])], dryRun: false });
    t.eq('…committed', accOf(st, 2, 'tpl_ins').payer, 'owner');
  }
  {
    const st = fx(); st.accountTemplates[1].defaultPayer = 'tenant';               // מים: default = שוכר
    withRenter(st, 1, '0521');
    const H8 = HP.concat(['מים', 'מים – סכום', 'מים – יתרת פתיחה', 'מים – משלם']);
    const dry = run(POST, st, { headers: H8, rows: [row(2, 1, ['פעיל', '', '', 'שוכר', 'פעיל', '', '', ''])] }).out;
    t.eq('create with payer: the preview shows "משלם שוכר"; no cell → no payer line', dry.items.map(i => [i.label, i.changes]), [['ביטוח מבנה', ['שיוך חדש', 'סכום 50', 'משלם שוכר']], ['מים', ['שיוך חדש', 'סכום 30']]]);
    run(POST, st, { headers: H8, rows: [row(2, 1, ['פעיל', '', '', 'שוכר', 'פעיל', '', '', ''])], dryRun: false });
    t.eq('…ביטוח payer = file (שוכר); מים payer = the definition default (שוכר)', [accOf(st, 1, 'tpl_ins').payer, accOf(st, 1, 'tpl_w').payer], ['tenant', 'tenant']);
    const st2 = fx();
    run(POST, st2, { headers: HP, rows: [row(2, 1, ['מושהה', '', '', 'בעלים'])], dryRun: false });
    t.eq('create suspended + בעלים → owner, suspended', [accOf(st2, 1, 'tpl_ins').payer, accOf(st2, 1, 'tpl_ins').suspended], ['owner', true]);
  }

  t.section('v2.14.84 (1ב2) — tri-state, errors, contradiction (ת3-A, ת4-A)');
  {
    const st = fx(); const b = JSON.stringify(st);
    const un = run(POST, st, { headers: HP, rows: [row(2, 1, ['', '', '', 'שוכר'])], dryRun: false }).out;
    t.eq('payer for a NOT linked member → warning, nothing created', [un.created, un.warnings.length, /משלם/.test((un.warnings[0] || {}).msg), JSON.stringify(st) === b], [0, 1, true, true]);
    const bad = run(POST, st, { headers: HP, rows: [row(2, 2, ['', '99', '', 'דייר'])], dryRun: false }).out;
    t.eq('bad payer → row error; the SAME account\'s amount is not applied either', [bad.errors.length, /משלם/.test((bad.errors[0] || {}).msg), accOf(st, 2, 'tpl_ins').amount, JSON.stringify(st) === b], [1, true, 50, true]);
    const st2 = fx(); st2.tenants[0].extraAccounts = [{ id: 'o1', templateId: 'tpl_ins', label: 'ביטוח מבנה', amount: 50, openingDebt: 0 }];
    t.eq('precondition: the account is clean (would be deleted by "לא" alone)', S.accHasMoney(st2, 1, st2.tenants[0].extraAccounts[0]), false);
    const b2 = JSON.stringify(st2);
    const cx = run(POST, st2, { headers: HP, rows: [row(2, 1, ['לא', '', '', 'שוכר'])], dryRun: false }).out;
    t.eq('"לא" + payer → contradiction error, account NOT deleted', [cx.errors.length, cx.deleted, JSON.stringify(st2) === b2], [1, 0, true]);
    const old = fx(); old.tenants[1].extraAccounts[0].payer = 'tenant'; const ob = JSON.stringify(old);
    const r3 = run(POST, old, { headers: H, rows: [row(2, 2, ['פעיל', '', ''])], dryRun: false });
    t.eq('an OLD 3-column file (no payer column) → payers untouched', [r3.saves.length, JSON.stringify(old) === ob, accOf(old, 2, 'tpl_ins').payer], [0, true, 'tenant']);
    const alone = fx(); withRenter(alone, 2, '052');
    const r4 = run(POST, alone, { headers: ['ביטוח מבנה – משלם'], rows: [row(2, 2, ['שוכר'])], dryRun: false }).out;
    t.eq('payer column ALONE updates only the payer', [r4.updated, accOf(alone, 2, 'tpl_ins').payer, accOf(alone, 2, 'tpl_ins').amount, accOf(alone, 2, 'tpl_ins').openingDebt], [1, 'tenant', 50, 120]);
  }

  t.section('v2.14.84 (1ב2) — renter-phone warning only on change/create (ת5-A)');
  {
    const st = fx(); withRenter(st, 2, '');                                      // a renter slot WITHOUT a phone
    const r = run(POST, st, { headers: HP, rows: [row(2, 2, ['', '', '', 'שוכר'])], dryRun: false }).out;
    t.eq('change to שוכר, no renter phone → warning, but the payer IS saved', [r.warnings.length, /טלפון שוכר/.test((r.warnings[0] || {}).msg), accOf(st, 2, 'tpl_ins').payer], [1, true, 'tenant']);
    const again = run(POST, st, { headers: HP, rows: [row(2, 2, ['', '', '', 'שוכר'])] }).out;
    t.eq('same file again (already שוכר) → no item, no warning', [again.items.length, again.warnings.length], [0, 0]);
    const cr = run(POST, fx(), { headers: HP, rows: [row(2, 1, ['פעיל', '', '', 'שוכר'])] }).out;
    t.eq('create with שוכר and no renter at all → warning', cr.warnings.filter(w => /טלפון שוכר/.test(w.msg)).length, 1);
    const ok = run(POST, withRenter(fx(), 1, '0521'), { headers: HP, rows: [row(2, 1, ['פעיל', '', '', 'שוכר'])] }).out;
    t.eq('create with שוכר and a renter phone → no warning', ok.warnings.length, 0);
    const own = run(POST, fx(), { headers: HP, rows: [row(2, 2, ['', '', '', 'בעלים'])] }).out;
    t.eq('בעלים never warns about the renter', own.warnings.length, 0);
  }

  t.section('v2.14.84 (1ב2) — routing, not money: always allowed, immediate (ת6-A)');
  {
    const pd = withRenter(fx(), 2, '052'); pd.sentLog['2__acc__b1_' + EMk] = 'manual_paid_x_amount_50';
    t.eq('precondition: בן already paid the active month', S.extraPaidInMonth(pd, 2, pd.tenants[1].extraAccounts[0], MK), true);
    const m0 = money(pd);
    const p = run(POST, pd, { headers: HP, rows: [row(2, 2, ['', '70', '', 'שוכר'])], dryRun: false }).out;
    t.eq('paid month: the amount is refused (ג4-B), the payer still changes', [accOf(pd, 2, 'tpl_ins').amount, accOf(pd, 2, 'tpl_ins').payer, p.warnings.some(w => /כבר שולם/.test(w.msg)), money(pd) === m0], [50, 'tenant', true, true]);
    const sus = withRenter(fx(), 3, '053'); const g0 = J(accOf(sus, 3, 'tpl_ins'));
    run(POST, sus, { headers: HP, rows: [row(2, 3, ['', '', '', 'שוכר'])], dryRun: false });
    const g = accOf(sus, 3, 'tpl_ins');
    t.eq('suspended account: payer changes, suspension + periods untouched', [g.payer, g.suspended, JSON.stringify(g.suspensions) === JSON.stringify(g0.suspensions)], ['tenant', true, true]);
    const ina = withRenter(fx(), 4, '054');
    run(POST, ina, { headers: HP, rows: [row(2, 4, ['לא פעיל', '', '', 'שוכר'])], dryRun: false });
    const d2 = ina.tenants[3].extraAccounts.find(a => a.id === 'd2');
    t.eq('"לא פעיל" account: payer changes, it is NOT reactivated', [d2.payer, d2.active], ['tenant', false]);
    t.eq('no dated payer store was created', [Object.keys(g).some(k => /payer/i.test(k) && k !== 'payer'), Object.keys(d2).some(k => /payer/i.test(k) && k !== 'payer')], [false, false]);
  }

  t.section('v2.14.84 (1ב2) — NEW member: payer on the required account it will get');
  {
    const st = fx();
    const dry = run(POST, st, { headers: HP, rows: [row(6, null, ['', '', '', 'שוכר'], { name: 'חדש' })] }).out;
    t.eq('preview: update of the simulated required account, payer line + renter warning', [dry.items.map(i => [i.action, i.isNew, i.changes]), dry.warnings.length], [[['update', true, ['משלם: בעלים → שוכר']]], 1]);
    t.eq('…dry plan wrote nothing', dry.items.every(i => i.tid === null), true);
    st.tenants.push({ id: 60, name: 'חדש', extraAccounts: [S.accFromTemplate(st.accountTemplates[0], { extraAccounts: [] }, MK, {})] });
    run(POST, st, { headers: HP, rows: [row(6, 60, ['', '', '', 'שוכר'], { name: 'חדש' })], dryRun: false });
    t.eq('commit by the new id → ONE account, payer שוכר', [st.tenants.find(x => x.id === 60).extraAccounts.length, accOf(st, 60, 'tpl_ins').payer], [1, 'tenant']);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.76 (1ג) — DATED AMOUNTS for extra accounts (spec 1.7, פ4). Locked: ג1-A
// personal › definition › legacy · ג2-A the protected close reads the dated amount ·
// ג3-A month resolution, active/future only · ג4-B active month refused once paid ·
// ג5-A acc.amount = mirror · ג6-A member change by month + back to the definition.
// REAL route bodies + the REAL close / analyzer; every "unchanged" asserts its precondition.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const lib = require('./test-lib');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const routeBody = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head);
    return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const run = (head, store, body, params, query) => {
    const code = routeBody(head); let out; const saves = [];
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves.push(Object.keys(p)); Object.assign(store, J(p)); } });
    const names = Object.keys(g);
    new Function(...names, 'req', 'res', code)(...names.map(n => g[n]),
      { params: params || {}, body: body || {}, query: query || {}, user: { tenantId: 'B' } }, { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const TPL = "app.post('/api/account-templates/:id/tariff', authMiddleware, (req, res) => {";
  const MEM = "app.post('/api/tenant-accounts/:tenantId/:accountId/tariff', authMiddleware, (req, res) => {";
  const TL = "app.get('/api/amount-timeline', authMiddleware, (req, res) => {";
  const TSAVE = "app.post('/api/account-templates', authMiddleware, (req, res) => {";
  const TGET = "app.get('/api/account-templates', authMiddleware, (req, res) => {";
  const TACC = "app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const TACCG = "app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const MARK = "app.post('/api/mark-account-paid/:tenantId/:accountId', authMiddleware, (req, res) => {";
  const cfg = { amount: 300, manualMonth: 'אוקטובר' };
  const MK = S.getMonthKey(cfg);                    // the active month
  const N1 = S.crMonthAdd(MK, 1), N2 = S.crMonthAdd(MK, 2), N3 = S.crMonthAdd(MK, 3), P1 = S.crMonthAdd(MK, -1);
  const heb = mk => S.HEBREW_MONTHS[Number(mk.slice(5)) - 1];
  const amt = (d, tid, accId, mk) => S.extraAmountForMonth(d, d.tenants.find(x => String(x.id) === String(tid)).extraAccounts.find(a => a.id === accId), mk);
  const fx = () => ({
    config: J(cfg),
    accountTemplates: [{ id: 'ins', label: 'ביטוח מבנה', type: 'fixed', frequency: 'monthly', amount: 50 }],
    tenants: [
      { id: 1, name: 'אור', extraAccounts: [{ id: 'a', templateId: 'ins', label: 'ביטוח מבנה', amount: 50, openingDebt: 0 }] },
      { id: 2, name: 'בן', extraAccounts: [{ id: 'b', templateId: 'ins', label: 'ביטוח מבנה', amount: 55, openingDebt: 0 }] },   // own amount (1א per-member edit)
      { id: 3, name: 'גיל', extraAccounts: [{ id: 'g', label: 'ביטוח מבנה', amount: 50, openingDebt: 0 }] },                     // linked by name
      { id: 4, name: 'דנה' }
    ],
    sentLog: {}, paymentHistory: {}, closedMonthsExtra: [P1]
  });

  t.section('v2.14.76 (1ג) — intervals by month (pure)');
  {
    const base = [{ rate: 100, startDate: '2000-01-01', endDate: null }];
    const a = S.extraIntervalsFrom(base, { rate: 120 }, '2027-01');
    t.eq('change from 01/2027 closes the old interval at the new start', a, [{ rate: 100, startDate: '2000-01-01', endDate: '2027-01-01' }, { rate: 120, startDate: '2027-01-01', endDate: null }]);
    const tp = { amount: 100, amountTariffs: a };
    t.eq('12/2026 = 100 · 01/2027 = 120 · 1999-era month = 100 (retroactive seed)', [S.tplAmountForMonth(tp, '2026-12'), S.tplAmountForMonth(tp, '2027-01'), S.tplAmountForMonth(tp, '2001-05')], [100, 120, 100]);
    const b = S.extraIntervalsFrom(a, { rate: 90 }, '2026-11');
    t.eq('an earlier change REPLACES the planned one after it', b.map(x => [x.rate, x.startDate, x.endDate]), [[100, '2000-01-01', '2026-11-01'], [90, '2026-11-01', null]]);
    const c = S.extraIntervalsFrom(S.extraIntervalsFrom(base, { rate: 110 }, '2027-02'), { rate: 130 }, '2027-03');
    t.eq('a ONE-MONTH interval still owns its month (no zero-life misfire)', [S.tplAmountForMonth({ amountTariffs: c }, '2027-01'), S.tplAmountForMonth({ amountTariffs: c }, '2027-02'), S.tplAmountForMonth({ amountTariffs: c }, '2027-03')], [100, 110, 130]);
    t.eq('cancel the LAST planned change → the previous interval reopens', S.extraCancelFrom(c, '2027-03').map(x => [x.rate, x.endDate]), [[100, '2027-02-01'], [110, null]]);
    t.eq('cancel of a change that is not the last → refused (null)', S.extraCancelFrom(c, '2027-02'), null);
    const d = { accountTemplates: [{ id: 'T', label: 'X', amount: 100, amountTariffs: S.extraIntervalsFrom(base, { rate: 140 }, '2027-03') }] };
    const acc = { id: 'q', templateId: 'T', label: 'X', amount: 80, amountTariffs: S.extraIntervalsFrom([{ rate: 80, startDate: '2000-01-01', endDate: null }], { follow: true }, '2027-01') };
    t.eq('personal 80 → back to the definition from 01/2027 → follows its later change', [S.extraAmountForMonth(d, acc, '2026-12'), S.extraAmountForMonth(d, acc, '2027-01'), S.extraAmountForMonth(d, acc, '2027-03')], [80, 100, 140]);
    t.eq('sources: personal / definition', [S.extraAmountSource(d, acc, '2026-12'), S.extraAmountSource(d, acc, '2027-01')], ['personal', 'definition']);
    t.eq('legacy account (no dates anywhere) → acc.amount, exactly as before', S.extraAmountForMonth({}, { id: 'z', amount: 37 }, '2019-01'), 37);
    t.eq('legacy zero/empty amount → 0 (same as parseFloat || 0)', [S.extraAmountForMonth({}, { id: 'z', amount: '' }, MK), S.extraAmountForMonth({}, { id: 'z' }, MK)], [0, 0]);
  }

  t.section('v2.14.76 (1ג) — change for everyone (REAL route)');
  {
    const st = fx(); const before = JSON.stringify(st);
    const dry = run(TPL, st, { amount: 60, fromMonth: N1 }, { id: 'ins' });
    t.eq('dryRun is the DEFAULT → nothing saved', [dry.out.ok, dry.out.dryRun, dry.saves.length, JSON.stringify(st) === before], [true, true, 0, true]);
    t.eq('plan: אור + גיל follow (50 → 60), בן keeps his own 55', [dry.out.follow.map(f => [f.name, f.from, f.to]), dry.out.personal.map(p => [p.name, p.amount])], [[['אור', 50, 60], ['גיל', 50, 60]], [['בן', 55]]]);
    t.eq('plan: first change seeds the definition + בן\'s own amount', [dry.out.seedTemplate, dry.out.seedPersonal], [true, ['2']]);
    const c = run(TPL, st, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    t.eq('commit writes accountTemplates + tenants', [c.out.changed, c.saves], [true, [['accountTemplates', 'tenants']]]);
    t.eq('אור: active month 50, next month 60', [amt(st, 1, 'a', MK), amt(st, 1, 'a', N1), amt(st, 1, 'a', N3)], [50, 60, 60]);
    t.eq('גיל (name link): follows too + templateId stamped', [amt(st, 3, 'g', N1), st.tenants[2].extraAccounts[0].templateId], [60, 'ins']);
    t.eq('בן: keeps 55 before AND after', [amt(st, 2, 'b', MK), amt(st, 2, 'b', N1)], [55, 55]);
    t.eq('PAST months keep their amount (retroactive seed 2000-01)', [amt(st, 1, 'a', P1), amt(st, 1, 'a', '2024-03')], [50, 50]);
    t.eq('ג5 mirror: tpl.amount / acc.amount = the ACTIVE month (50)', [st.accountTemplates[0].amount, st.tenants[0].extraAccounts[0].amount], [50, 50]);
    const again = run(TPL, st, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    t.eq('same change again → no-op (idempotent)', [again.out.changed, again.saves.length], [false, 0]);
    const tl = run(TL, st, null, null, { tpl: 'ins' }).out;
    t.eq('timeline (server): 50 until this month, 60 from next; cancellable', [tl.segments.map(s => [s.from, s.to, s.rate]), tl.cancelFrom], [[['2000-01', MK, 50], [N1, null, 60]], N1]);
    const can = run(TPL, st, { op: 'cancel', fromMonth: N1, dryRun: false }, { id: 'ins' });
    t.eq('cancel the planned change → 50 again from next month', [can.out.changed, amt(st, 1, 'a', N1)], [true, 50]);
  }

  t.section('v2.14.76 (1ג) — ג3 / ג4 guards');
  {
    const st = fx();
    const past = run(TPL, st, { amount: 60, fromMonth: S.crMonthAdd(MK, -2), dryRun: false }, { id: 'ins' });   // not closed — refused for being past
    t.eq('a past month → refused, nothing saved', [past.out.ok, past.saves.length, /העבר לא משתנה/.test(past.out.error)], [false, 0, true]);
    t.eq('more than 24 months ahead → refused', run(TPL, st, { amount: 60, fromMonth: S.crMonthAdd(MK, 25) }, { id: 'ins' }).out.ok, false);
    t.eq('bad amount / bad month → refused', [run(TPL, st, { amount: -1, fromMonth: N1 }, { id: 'ins' }).out.ok, run(TPL, st, { amount: 60, fromMonth: '2026-13' }, { id: 'ins' }).out.ok], [false, false]);
    const stc = fx(); stc.closedMonthsExtra.push(MK);
    t.eq('the active month already closed → refused', run(TPL, stc, { amount: 60, fromMonth: MK }, { id: 'ins' }).out.ok, false);
    const free = fx();
    const ok = run(TPL, free, { amount: 60, fromMonth: MK, dryRun: false }, { id: 'ins' });
    t.eq('active month, nobody paid yet → allowed; the split charges 60 now', [ok.out.changed, S.extraAccountSplit(free, free.tenants[0], free.tenants[0].extraAccounts[0], MK, heb(MK)).charge], [true, 60]);
    const adv = fx(); run(TPL, adv, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    adv.config.manualMonth = heb(N1);                                    // the month rolls over; nothing rewrote the mirror
    t.eq('precondition: active month is now N1, the mirror still 50', [S.getMonthKey(adv.config), adv.tenants[0].extraAccounts[0].amount], [N1, 50]);
    t.eq('the SPLIT charges the dated 60 in N1 (never the stale mirror)', S.extraAccountSplit(adv, adv.tenants[0], adv.tenants[0].extraAccounts[0], N1, heb(N1)).charge, 60);
    const paid = fx(); paid.sentLog['1__acc__a_' + heb(MK)] = 'bank_import_X_50_payer_x';
    t.eq('precondition: אור paid the active month', S.extraPaidInMonth(paid, 1, paid.tenants[0].extraAccounts[0], MK), true);
    const bl = run(TPL, paid, { amount: 60, fromMonth: MK, dryRun: false }, { id: 'ins' });
    t.eq('ג4-B: someone paid this month → refused, NOTHING saved, suggests next month', [bl.out.ok, bl.out.code, bl.out.paidBlocked.map(p => p.name), bl.out.suggest, bl.saves.length], [false, 'paidThisMonth', ['אור'], N1, 0]);
    t.eq('…next month is allowed', run(TPL, paid, { amount: 60, fromMonth: N1 }, { id: 'ins' }).out.ok, true);
    const ph = fx(); ph.paymentHistory['3__acc__g'] = [{ month: MK, paid: true, amount: 50, paidAmount: 50, type: 'manual' }];
    t.eq('ג4-B also reads a paid history record', run(TPL, ph, { amount: 60, fromMonth: MK }, { id: 'ins' }).out.code, 'paidThisMonth');
    const ip = fx();
    const inc = run(TPL, ip, { amount: 60, fromMonth: N1, includePersonal: true, dryRun: false }, { id: 'ins' });
    t.eq('"include personal": בן follows from next month, keeps 55 before', [inc.out.changed, amt(ip, 2, 'b', MK), amt(ip, 2, 'b', N1)], [true, 55, 60]);
    t.eq('formula definition → refused', run(TPL, Object.assign(fx(), { accountTemplates: [{ id: 'ins', label: 'ביטוח מבנה', type: 'formula', frequency: 'monthly', amount: 0 }] }), { amount: 1, fromMonth: N1 }, { id: 'ins' }).out.ok, false);
  }

  t.section('v2.14.76 (1ג) — one member (REAL route)');
  {
    const st = fx();
    run(TPL, st, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    const m = run(MEM, st, { amount: 70, fromMonth: N2, dryRun: false }, { tenantId: '1', accountId: 'a' });
    t.eq('אור 70 from N2: N1 = 60 (definition), N2 = 70 (own)', [m.out.changed, amt(st, 1, 'a', N1), amt(st, 1, 'a', N2)], [true, 60, 70]);
    t.eq('other members unchanged', amt(st, 3, 'g', N2), 60);
    const r = run(MEM, st, { op: 'revert', fromMonth: N3, dryRun: false }, { tenantId: '1', accountId: 'a' });
    t.eq('↩ back to the definition from N3', [r.out.changed, amt(st, 1, 'a', N2), amt(st, 1, 'a', N3), S.extraAmountSource(st, st.tenants[0].extraAccounts[0], N3)], [true, 70, 60, 'definition']);
    const tl = run(TL, st, null, null, { tid: '1', acc: 'a' }).out;
    t.eq('member timeline (server)', tl.segments.map(s => [s.from, s.rate, s.source]), [['2000-01', 50, 'definition'], [N1, 60, 'definition'], [N2, 70, 'personal'], [N3, 60, 'definition']]);
    const c = run(MEM, st, { op: 'cancel', fromMonth: N3, dryRun: false }, { tenantId: '1', accountId: 'a' });
    t.eq('cancel the planned revert → 70 continues', [c.out.changed, amt(st, 1, 'a', N3)], [true, 70]);
    const und = fx();
    t.eq('revert while the definition has no dates → refused (explains)', run(MEM, und, { op: 'revert', fromMonth: N1 }, { tenantId: '1', accountId: 'a' }).out.ok, false);
    const leg = fx(); leg.tenants[3].extraAccounts = [{ id: 'w', label: 'מים', amount: 30, openingDebt: 0 }];
    run(MEM, leg, { amount: 35, fromMonth: N1, dryRun: false }, { tenantId: '4', accountId: 'w' });
    t.eq('unlinked account: own dates, past keeps 30', [amt(leg, 4, 'w', MK), amt(leg, 4, 'w', N1)], [30, 35]);
    const pd = fx(); pd.sentLog['2__acc__b_' + heb(MK)] = 'manual_paid_X_amount_55';
    const bl = run(MEM, pd, { amount: 40, fromMonth: MK, dryRun: false }, { tenantId: '2', accountId: 'b' });
    t.eq('ג4-B for one member: paid this month → refused, nothing saved', [bl.out.ok, bl.out.code, bl.saves.length], [false, 'paidThisMonth', 0]);
  }

  t.section('v2.14.76 (1ג, ג2-A) — the PROTECTED close charges the closed month\'s dated amount (REAL)');
  {
    const close = lib.loadCloseExtra();
    const st = fx();
    run(TPL, st, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    const acc = st.tenants[0].extraAccounts[0];
    t.eq('precondition: the mirror still says 50, N1 is 60', [acc.amount, amt(st, 1, 'a', N1)], [50, 60]);
    close(st, st.tenants[0], N1);
    t.eq('close of N1 (unpaid) accrues 60, not the mirror 50', acc.openingDebt, 60);
    close(st, st.tenants[0], MK);
    t.eq('close of the active month (unpaid) accrues 50', acc.openingDebt, 110);
    const b = st.tenants[1]; close(st, b, N1);
    t.eq('בן (own 55) accrues 55 in N1', b.extraAccounts[0].openingDebt, 55);
    const leg = { tenants: [{ id: 9, extraAccounts: [{ id: 'l', label: 'x', amount: 40, openingDebt: 0 }] }], paymentHistory: {} };
    close(leg, leg.tenants[0], MK);
    t.eq('legacy account without dates → same as before (live amount 40)', leg.tenants[0].extraAccounts[0].openingDebt, 40);
  }

  t.section('v2.14.76 (1ג) — report: a change never rewrites past months');
  {
    const st = fx();
    st.paymentHistory['1__acc__a'] = [{ month: P1, paid: true, amount: 45, paidAmount: 50, type: 'bank' }];
    const rep = () => S.buildCollectionReport(st, { from: P1, to: N2, mkNow: MK, emNow: heb(MK) });
    const cell = (r, m) => { const a = r.accounts.find(x => x.key === 'x:ביטוח מבנה'); return a && a.months ? a.months.find(x => x.month === m) : null; };
    const charged = r => r.accounts.find(x => x.key === 'x:ביטוח מבנה').charged;
    const past = () => S.buildCollectionReport(st, { from: P1, to: MK, mkNow: MK, emNow: heb(MK) });
    const r0 = past();
    t.eq('precondition: P1..MK charged > 0', charged(r0) > 0, true);
    run(TPL, st, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    run(MEM, st, { amount: 80, fromMonth: N1, dryRun: false }, { tenantId: '1', accountId: 'a' });
    t.eq('P1..MK report is IDENTICAL after the change (past never rewritten)', JSON.stringify(past().accounts), JSON.stringify(r0.accounts));
    const c = { closed: new Set(), closedExtra: new Set([P1]), sentLogFloor: MK, mkNow: MK };
    t.eq('closed PAID month: the FROZEN charge (45) wins over the dated amount (50)', [S.crExtraMonth(st, st.tenants[0], st.tenants[0].extraAccounts[0], P1, c).charged, amt(st, 1, 'a', P1)], [45, 50]);
    t.eq('N1 report month: 80 (own) / 60 (definition)', [S.crExtraMonth(st, st.tenants[0], st.tenants[0].extraAccounts[0], N1, c).charged, S.crExtraMonth(st, st.tenants[2], st.tenants[2].extraAccounts[0], N1, c).charged], [80, 60]);
  }

  t.section('v2.14.76 (1ג) — payments freeze the month\'s dated amount (agent + manual)');
  {
    const B = lib.loadBankAnalyzer();
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1 };
    const tpls = [{ id: 'ins', label: 'ביטוח', amount: 50, amountTariffs: [{ rate: 50, startDate: '2000-01-01', endDate: '2026-09-01' }, { rate: 70, startDate: '2026-09-01', endDate: null }] }];
    const tn = () => [{ id: 'Z', name: 'לא-מזוהה-ראשי', phone: '0500000000', keywords: '', customAmount: 217, openingDebt: 0,
      extraAccounts: [{ id: 'a1', templateId: 'ins', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח' }] }];
    const r = B.analyzeBankRowsServer([['שם', 'סכום', 'תאריך'], ['ביטוח מבנה', '70', '05/09/2026']], mapping, tn(), {}, '2026-09', { amount: 217 }, new Set(), {}, {}, [], ['2026-07'], tpls);
    t.eq('agent: the September record freezes 70 (dated), not the mirror 50', r.newPaymentHistory['Z__acc__a1'][0].amount, 70);
    const r8 = B.analyzeBankRowsServer([['שם', 'סכום', 'תאריך'], ['ביטוח מבנה', '50', '05/08/2026']], mapping, tn(), {}, '2026-08', { amount: 217 }, new Set(), {}, {}, [], ['2026-07'], tpls);
    t.eq('agent: an August payment freezes 50', r8.newPaymentHistory['Z__acc__a1'][0].amount, 50);
    const rl = B.analyzeBankRowsServer([['שם', 'סכום', 'תאריך'], ['ביטוח מבנה', '50', '05/09/2026']], mapping, tn(), {}, '2026-09', { amount: 217 }, new Set(), {}, {}, [], ['2026-07']);
    t.eq('agent without templates (old caller) → the account amount, as before', rl.newPaymentHistory['Z__acc__a1'][0].amount, 50);
    const st = fx(); run(TPL, st, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    st.config.manualMonth = heb(N1);                                      // mirror still 50
    const mk = run(MARK, st, {}, { tenantId: '1', accountId: 'a' });
    const rec = st.paymentHistory['1__acc__a'].find(x => x.month === N1);
    t.eq('manual "סמן ששילם": frozen + default paid = the dated 60', [mk.out.ok, rec.amount, rec.paidAmount], [true, 60, 60]);
  }

  t.section('v2.14.76 (1ג) — save paths keep dates (definitions, member modal, tenants file)');
  {
    const st = fx(); run(TPL, st, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    const g = run(TGET, st).out.templates[0];
    t.eq('GET definitions: amount = active month, dated, next change', [g.amount, g.dated, g.nextChange], [50, true, { from: N1, rate: 60 }]);
    const page = J(g); delete page.amountTariffs;                       // a page never sends the dates back
    const sv = run(TSAVE, st, { templates: [page] });
    t.eq('settings save without dates → dates KEPT, display fields not stored', [sv.out.ok, st.accountTemplates[0].amountTariffs.length, 'dated' in st.accountTemplates[0], 'nextChange' in st.accountTemplates[0]], [true, 2, false, false]);
    const ed = J(page); ed.amount = 99;
    const rf = run(TSAVE, st, { templates: [ed] });
    t.eq('settings: editing a dated amount → refused (points to 📅), nothing saved', [rf.out.ok, rf.out.amountLocked, rf.saves.length], [false, 'ins', 0]);
    const lk = fx(); const e2 = J(lk.accountTemplates[0]); e2.amount = 70;
    t.eq('settings: a LINKED undated definition → refused too', run(TSAVE, lk, { templates: [e2] }).out.ok, false);
    const fr = { config: J(cfg), tenants: [], accountTemplates: [{ id: 'n', label: 'חדש', type: 'fixed', frequency: 'monthly', amount: 10 }] };
    const e3 = J(fr.accountTemplates[0]); e3.amount = 12;
    t.eq('settings: an unlinked undated definition → still editable', [run(TSAVE, fr, { templates: [e3] }).out.ok, fr.accountTemplates[0].amount], [true, 12]);

    const accs = run(TACCG, st, null, { tenantId: '1' }).out.accounts;
    t.eq('member GET: amount = active month, source, next change', [accs[0].amount, accs[0].amountSource, accs[0].nextChange], [50, 'definition', { from: N1, rate: 60 }]);
    const sent = J(accs); sent[0].amount = 99;
    const sa = run(TACC, st, { accounts: sent }, { tenantId: '1' });
    t.eq('member modal save: a saved amount is NOT changed by the form (reported)', [sa.out.ok, sa.out.amountIgnored, amt(st, 1, 'a', MK), amt(st, 1, 'a', N1)], [true, ['ביטוח מבנה'], 50, 60]);
    const lg = fx(); lg.tenants[3].extraAccounts = [{ id: 'w', label: 'מים', amount: 30, openingDebt: 0 }];
    const lgs = run(TACC, lg, { accounts: [{ id: 'w', label: 'מים', amount: 99, openingDebt: 0 }] }, { tenantId: '4' });
    t.eq('legacy saved account: the form cannot rewrite its amount (history safe)', [lgs.out.amountIgnored, lg.tenants[3].extraAccounts[0].amount, amt(lg, 4, 'w', P1)], [['מים'], 30, 30]);
    t.eq('…dates survive the form save', st.tenants[0].extraAccounts[0].amountTariffs === undefined ? 'follows' : 'own', 'follows');
    const d4 = run(TACC, st, { accounts: [{ id: 'n4', templateId: 'ins', label: 'ביטוח מבנה', amount: 45 }] }, { tenantId: '4' });
    t.eq('new account on a DATED definition with 45 → its own 45 for every month', [d4.out.ok, amt(st, 4, 'n4', P1), amt(st, 4, 'n4', N2)], [true, 45, 45]);
    run(TACC, st, { accounts: [{ id: 'n4', templateId: 'ins', label: 'ביטוח מבנה', amount: 45 }, { id: 'n5', templateId: 'ins', label: 'x', amount: 50 }] }, { tenantId: '4' });

    const ap = fx(); run(TPL, ap, { amount: 60, fromMonth: N1, dryRun: false }, { id: 'ins' });
    const t4 = ap.tenants[3]; t4.extraAccounts = [S.accFromTemplate(ap.accountTemplates[0], t4, MK, {})];
    t.eq('apply (accFromTemplate) at the definition amount → follows (no own dates)', [t4.extraAccounts[0].amountTariffs, S.extraAmountForMonth(ap, t4.extraAccounts[0], N1)], [undefined, 60]);
    const o = S.accFromTemplate(ap.accountTemplates[0], t4, MK, { amount: 40, id: 'o' });
    t.eq('apply with a different amount → own amount for every month', [S.extraAmountForMonth(ap, o, MK), S.extraAmountForMonth(ap, o, N1)], [40, 40]);
  }

  t.section('v2.14.76 (1ג) — tenants file "סכום" = a change from the active month');
  {
    const POST = "app.post('/api/tenant-file-accounts', authMiddleware, (req, res) => {";
    const GET = "app.get('/api/tenant-file-accounts', authMiddleware, (req, res) => {";
    const st = fx();
    const e = run(GET, st).out;
    const rows = [{ row: 2, tenantId: 1, name: 'אור', cells: ['', '65', ''] }];
    const c = run(POST, st, { headers: e.headers, rows, dryRun: false }).out;
    t.eq('file 65 for אור → updated; previous month keeps 50', [c.updated, amt(st, 1, 'a', MK), amt(st, 1, 'a', P1)], [1, 65, 50]);
    t.eq('export → import of the SAME file = no-op (round trip)', run(POST, st, { headers: run(GET, st).out.headers, rows: [{ row: 2, tenantId: 1, name: 'אור', cells: run(GET, st).out.byTenant['1'].map(String) }] }).out.items.length, 0);
    const pd = fx(); pd.sentLog['1__acc__a_' + heb(MK)] = 'bank_import_X_50_payer_x';
    const p = run(POST, pd, { headers: e.headers, rows, dryRun: false }).out;
    t.eq('paid this month → warning, amount NOT changed (ג4-B)', [p.updated, amt(pd, 1, 'a', MK), p.warnings.some(w => /כבר שולם החודש/.test(w.msg))], [0, 50, true]);
  }

  t.section('v2.14.76 (1ג) — a building without extra accounts is untouched');
  {
    const st = { config: J(cfg), tenants: [{ id: 1, name: 'א' }], sentLog: {}, paymentHistory: {} }; const b = JSON.stringify(st);
    t.eq('template route on a building without definitions → refused, nothing written', [run(TPL, st, { amount: 1, fromMonth: N1, dryRun: false }, { id: 'x' }).out.ok, JSON.stringify(st) === b], [false, true]);
    t.eq('timeline of an unknown account → error, read-only', [run(TL, st, null, null, { tid: '1', acc: 'q' }).out.ok, JSON.stringify(st) === b], [false, true]);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.77 (1ד) — CLOSE PARITY for extra accounts (spec 1.3, פ5, פ10, פ12). Locked
// (Tal 2026-10-24): ד1-A four cases + creditBanked/shortfallBanked/debtOffset · ד2-A
// frozen record amount · ד3-A a no-charge month skips the CHARGE, not the payment ·
// ד4-A suspension by PERIOD · ד5-A suspended month freezes 0 (agent + manual) ·
// ד6-A manual mark = main markPaid (explicit amount, ≤0 refused) · ד7-A no rewrite.
// REAL protected close, REAL main close, REAL analyzer, REAL route body.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const lib = require('./test-lib');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const close = lib.loadCloseExtra();
  const quietMain = () => { const m = lib.loadCloseMonth({ tenants: [] }); return m.runForBuilding; };
  const mainClose = quietMain();
  const P = '2026-09', HEB_P = 'ספטמבר';

  t.section('v2.14.77 (1ד, ד1-A) — the four close cases are IDENTICAL to the main account');
  {
    // [label, openingDebt before, record or null, ...]
    const cases = [
      ['unpaid, no record',           0,    null],
      ['unpaid, credit before',       -500, null],
      ['unpaid record (paid:false)',  100,  { paid: false, amount: 300 }],
      ['full payment',                100,  { paid: true, amount: 300, paidAmount: 300 }],
      ['overpay, no prior debt',      0,    { paid: true, amount: 300, paidAmount: 450 }],
      ['overpay, prior debt 100',     100,  { paid: true, amount: 300, paidAmount: 450 }],
      ['overpay > prior debt',        100,  { paid: true, amount: 300, paidAmount: 800 }],
      ['partial payment',             0,    { paid: true, amount: 300, paidAmount: 120 }],
      ['partial, with credit',        -50,  { paid: true, amount: 300, paidAmount: 200 }]
    ];
    for (const [label, od, rec] of cases) {
      const recM = rec ? Object.assign({ month: P, type: 'bank' }, J(rec)) : null;
      const m = { config: { amount: 300 }, tenants: [{ id: 'm', name: 'm', customAmount: 300, openingDebt: od }],
        paymentHistory: { m: recM ? [recM] : [] }, sentLog: { ['m_' + HEB_P]: 'bank_import_X_' + (rec ? rec.paidAmount : 0) + '_payer_x' }, closedMonths: [] };
      const cm = mainClose(m, P, HEB_P);
      const recX = rec ? Object.assign({ month: P, type: 'bank_import' }, J(rec)) : null;
      const x = { tenants: [{ id: 'x', name: 'x', extraAccounts: [{ id: 'a', label: 'ביטוח', amount: 300, openingDebt: od }] }],
        paymentHistory: { 'x__acc__a': recX ? [recX] : [] } };
      const cx = close(x, x.tenants[0], P);
      const mRec = (m.paymentHistory.m || []).find(r => r.month === P) || null;
      const xRec = (x.paymentHistory['x__acc__a'] || []).find(r => r.month === P) || null;
      const view = r => r ? { creditBanked: !!r.creditBanked, shortfallBanked: !!r.shortfallBanked, debtOffset: r.debtOffset || null } : null;
      t.eq('parity — ' + label + ': openingDebt, closed count, record + stamps',
        [x.tenants[0].extraAccounts[0].openingDebt, cx, view(xRec)],
        [m.tenants[0].openingDebt, cm.closed, view(mRec)]);
    }
    // precondition for the partial case: the money really moved (not vacuous parity on 0)
    const x = { tenants: [{ id: 'x', extraAccounts: [{ id: 'a', amount: 50, openingDebt: 0 }] }],
      paymentHistory: { 'x__acc__a': [{ month: P, paid: true, amount: 50, paidAmount: 30, type: 'bank_import' }] } };
    close(x, x.tenants[0], P);
    t.eq('partial 30/50 → shortfall 20 banked + stamp (was: lost)', [x.tenants[0].extraAccounts[0].openingDebt, x.paymentHistory['x__acc__a'][0].shortfallBanked], [20, true]);
  }

  t.section('v2.14.77 (1ד, ד2-A) — the paid branch reads the FROZEN record amount');
  {
    const x = { tenants: [{ id: 'x', extraAccounts: [{ id: 'a', amount: 50, openingDebt: 0 }] }],
      paymentHistory: { 'x__acc__a': [{ month: P, paid: true, amount: 45, paidAmount: 50, type: 'bank_import' }] } };
    t.eq('precondition: the dated amount (50) differs from the frozen 45', lib.loadServer().extraAmountForMonth(x, x.tenants[0].extraAccounts[0], P), 50);
    close(x, x.tenants[0], P);
    t.eq('paid 50 on a frozen 45 → credit 5 (not "full")', [x.tenants[0].extraAccounts[0].openingDebt, x.paymentHistory['x__acc__a'][0].creditBanked], [-5, true]);
    const u = { tenants: [{ id: 'x', extraAccounts: [{ id: 'a', amount: 50, openingDebt: 0 }] }], paymentHistory: { 'x__acc__a': [{ month: P, paid: false, amount: 45 }] } };
    close(u, u.tenants[0], P);
    t.eq('unpaid record → the dated amount, as the main account (live, not the record)', u.tenants[0].extraAccounts[0].openingDebt, 50);
  }

  t.section('v2.14.77 (1ד, ד3-A) — a no-charge month skips the CHARGE, not the payment');
  {
    const mk = (acc, rec) => ({ tenants: [{ id: 'x', extraAccounts: [Object.assign({ id: 'a', label: 'ב', openingDebt: 0 }, acc)] }],
      paymentHistory: { 'x__acc__a': rec ? [Object.assign({ month: P, type: 'bank_import' }, rec)] : [] } });
    const od = b => b.tenants[0].extraAccounts[0].openingDebt;
    // suspended by period (פ12)
    const s1 = mk({ amount: 300, suspended: true, suspensions: [{ from: '2026-08', to: null }] }, { paid: true, amount: 300, paidAmount: 100 });
    t.eq('suspended month, paid 100 on a (pre-1ד) frozen 300 → credit 100, not shortfall 200', [close(s1, s1.tenants[0], P), od(s1), s1.paymentHistory['x__acc__a'][0].creditBanked], [0, -100, true]);
    const s0 = mk({ amount: 300, suspended: true, suspensions: [{ from: '2026-08', to: null }] }, { paid: true, amount: 0, paidAmount: 100 });
    close(s0, s0.tenants[0], P);
    t.eq('suspended month, frozen 0 (ד5-A record) paid 100 → credit 100', od(s0), -100);
    const s2 = mk({ amount: 300, suspended: true, suspensions: [{ from: '2026-08', to: null }] }, null);
    t.eq('suspended month, no payment → nothing accrues', [close(s2, s2.tenants[0], P), od(s2)], [0, 0]);
    const s3 = mk({ amount: 300, suspended: true, suspensions: [{ from: '2026-08', to: null }] }, { paid: false, amount: 300 });
    close(s3, s3.tenants[0], P);
    t.eq('suspended month, unpaid record → no debt AND the record is dropped (split would bill it)', [od(s3), s3.paymentHistory['x__acc__a'].length], [0, 0]);
    // non-billing month (quarterly) — paid in February
    const q = mk({ amount: 300, frequency: 'quarterly' }, null);
    q.paymentHistory['x__acc__a'] = [{ month: '2026-02', paid: true, amount: 300, paidAmount: 300, type: 'bank_import' }];
    close(q, q.tenants[0], '2026-02');
    t.eq('quarterly paid in February (not a billing month) → credit 300 (was: lost)', od(q), -300);
    close(q, q.tenants[0], '2026-03');
    t.eq('…March (billing) unpaid → the 300 consumes the credit → 0', od(q), 0);
    const y = mk({ amount: 600, frequency: 'yearly' }, { paid: true, amount: 600, paidAmount: 600 });
    close(y, y.tenants[0], P);
    t.eq('yearly paid in September → credit 600', od(y), -600);
    const z = mk({ amount: 0 }, { paid: true, amount: 0, paidAmount: 40 });
    close(z, z.tenants[0], P);
    t.eq('zero-amount month paid 40 → credit 40', od(z), -40);
    const zn = mk({ amount: 0 }, null);
    t.eq('zero-amount month, no payment → nothing', [close(zn, zn.tenants[0], P), od(zn)], [0, 0]);
    const qn = mk({ amount: 300, frequency: 'quarterly' }, null);
    t.eq('non-billing month, no payment → nothing (unchanged behaviour)', [close(qn, qn.tenants[0], '2026-02'), od(qn)], [0, 0]);
    const ina = mk({ amount: 300, active: false }, { paid: true, amount: 300, paidAmount: 500 });
    close(ina, ina.tenants[0], P);
    t.eq('inactive account → still skipped entirely (unchanged)', od(ina), 0);
  }

  t.section('v2.14.77 (1ד, ד4-A) — suspension is read BY PERIOD at close');
  {
    const b = { tenants: [{ id: 'x', extraAccounts: [{ id: 'a', amount: 300, openingDebt: 0, suspended: true, suspensions: [{ from: '2026-10', to: null }] }] }], paymentHistory: {} };
    t.eq('precondition: suspended NOW (flag true), period starts October', b.tenants[0].extraAccounts[0].suspended, true);
    close(b, b.tenants[0], P);
    t.eq('September (before the period) is still charged — the flag alone used to exempt it', b.tenants[0].extraAccounts[0].openingDebt, 300);
    const ended = { tenants: [{ id: 'x', extraAccounts: [{ id: 'a', amount: 300, openingDebt: 0, suspensions: [{ from: '2026-08', to: '2026-09' }] }] }], paymentHistory: {} };
    close(ended, ended.tenants[0], P);
    t.eq('suspension ended in September (flag now off) → September still exempt', ended.tenants[0].extraAccounts[0].openingDebt, 0);
    const legacy = { tenants: [{ id: 'x', extraAccounts: [{ id: 'a', amount: 300, openingDebt: 0, suspended: true }] }], paymentHistory: {} };
    close(legacy, legacy.tenants[0], P);
    t.eq('legacy flag-only suspension (no periods) → every month exempt, as before', legacy.tenants[0].extraAccounts[0].openingDebt, 0);
  }

  t.section('v2.14.77 (1ד) — double close is a NO-OP (REAL closeExtraAccountsForBuilding)');
  {
    const code = lib.extractFunctions(src, ['closeExtraAccountsForBuilding', 'closeExtraAccountsUnpaid'].concat(lib.EXTRA_AMOUNT_FNS)) + '\nmodule.exports={closeExtraAccountsForBuilding};';
    const F = lib.runInSandbox(code, {}).closeExtraAccountsForBuilding;
    const b = { tenants: [{ id: 'x', extraAccounts: [{ id: 'a', amount: 50, openingDebt: 0 }, { id: 'c', amount: 50, openingDebt: 0 }] }],
      paymentHistory: { 'x__acc__a': [{ month: P, paid: true, amount: 50, paidAmount: 30 }], 'x__acc__c': [{ month: P, paid: true, amount: 50, paidAmount: 80 }] } };
    F(b, P); const snap = JSON.stringify(b);
    t.eq('first run: partial → 20, overpay → credit 30', b.tenants[0].extraAccounts.map(a => a.openingDebt), [20, -30]);
    t.eq('second run changes NOTHING', [F(b, P).changed, JSON.stringify(b) === snap], [false, true]);
  }

  t.section('v2.14.77 (1ד) — CHAIN: agent import (partial) → REAL close → split of the next month');
  {
    const S2 = lib.loadServer();
    const B = lib.loadBankAnalyzer();
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1 };
    const tenants = [{ id: 'Z', name: 'לא-מזוהה-ראשי', phone: '0500000000', keywords: '', customAmount: 217, openingDebt: 0,
      extraAccounts: [{ id: 'a1', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח', openingDebt: 0 }] }];
    const r = B.analyzeBankRowsServer([['שם', 'סכום', 'תאריך'], ['ביטוח מבנה', '30', '05/09/2026']], mapping, tenants, {}, P, { amount: 217 }, new Set(), {}, {}, [], ['2026-07']);
    const d = { config: { amount: 217, manualMonth: 'אוקטובר' }, tenants, sentLog: r.newSentLog, paymentHistory: r.newPaymentHistory, closedMonthsExtra: [] };
    const rec = d.paymentHistory['Z__acc__a1'].find(x => x.month === P);
    t.eq('precondition: the import wrote a partial record (30 of 50)', [rec.amount, rec.paidAmount], [50, 30]);
    close(d, d.tenants[0], P); d.closedMonthsExtra.push(P);
    const sp = S2.extraAccountSplit(d, d.tenants[0], d.tenants[0].extraAccounts[0], '2026-10', 'אוקטובר');
    t.eq('October split: prior debt 20 (the September shortfall) + October 50', [sp.prior, sp.owedPrior, sp.owedCurrent], [20, 20, 50]);
  }

  t.section('v2.14.77 (1ד, ד5-A) — a payment in a suspended month freezes 0 (agent)');
  {
    const B = lib.loadBankAnalyzer();
    const mapping = { colName: 0, colAmount: 1, colDate: 2, colNote: -1 };
    const tn = susp => [{ id: 'Z', name: 'לא-מזוהה-ראשי', phone: '0500000000', keywords: '', customAmount: 217, openingDebt: 0,
      extraAccounts: [Object.assign({ id: 'a1', label: 'ביטוח', amount: 50, active: true, matchKeywords: 'ביטוח' }, susp)] }];
    const run1 = susp => B.analyzeBankRowsServer([['שם', 'סכום', 'תאריך'], ['ביטוח מבנה', '50', '05/09/2026']], mapping, tn(susp), {}, P, { amount: 217 }, new Set(), {}, {}, [], ['2026-07']).newPaymentHistory['Z__acc__a1'][0].amount;
    t.eq('not suspended → 50 (unchanged)', run1({}), 50);
    t.eq('suspended from August → 0', run1({ suspended: true, suspensions: [{ from: '2026-08', to: null }] }), 0);
    t.eq('suspension starts in October → September still 50 (by period)', run1({ suspended: true, suspensions: [{ from: '2026-10', to: null }] }), 50);
  }

  t.section('v2.14.77 (1ד, ד5-A + ד6-A) — manual "סמן ששילם" (REAL route)');
  {
    const head = "app.post('/api/mark-account-paid/:tenantId/:accountId', authMiddleware, (req, res) => {";
    const st0 = src.indexOf(head);
    const body = src.slice(st0 + head.length, src.indexOf('\n});\n', st0));
    const S3 = lib.loadServer();
    const run = (store, reqBody) => { let out; let saved = 0;
      const g = Object.assign({}, S3, { loadTenantData: () => store, saveTenantData: (id, p) => { saved++; Object.assign(store, J(p)); } });
      const names = Object.keys(g);
      new Function(...names, 'req', 'res', body)(...names.map(n => g[n]), { params: { tenantId: '1', accountId: 'a' }, body: reqBody, user: { tenantId: 'B' } }, { json: o => { out = o; } });
      return { out, saved }; };
    const fx = acc => ({ config: { amount: 300, manualMonth: 'אוקטובר' }, tenants: [{ id: 1, name: 'אור', extraAccounts: [Object.assign({ id: 'a', label: 'ביטוח', amount: 50, openingDebt: 0 }, acc || {})] }], sentLog: {}, paymentHistory: {} });
    const rec = st => (st.paymentHistory['1__acc__a'] || [])[0];
    for (const bad of [0, '0', -5, 'abc']) {
      const st = fx(); const r = run(st, { paidAmount: bad });
      t.eq('paidAmount ' + JSON.stringify(bad) + ' → refused, nothing saved (was: 0 → full amount)', [r.out.ok, r.saved, rec(st)], [false, 0, undefined]);
    }
    const p = fx(); run(p, { paidAmount: 20 });
    t.eq('partial 20 → record amount 50, paid 20, sentLog carries 20', [rec(p).amount, rec(p).paidAmount, /_amount_20$/.test(p.sentLog['1__acc__a_אוקטובר'])], [50, 20, true]);
    const n = fx(); run(n, {});
    t.eq('no amount sent (old caller) → the month amount, as before', [rec(n).paidAmount], [50]);
    const s = fx({ suspended: true, suspensions: [{ from: '2026-09', to: null }] }); run(s, { paidAmount: 50 });
    t.eq('suspended month → frozen 0, paid 50 (all credit at close)', [rec(s).amount, rec(s).paidAmount], [0, 50]);
    const sn = fx({ suspended: true, suspensions: [{ from: '2026-09', to: null }] }); const rn = run(sn, {});
    t.eq('suspended month + no amount → refused (nothing to default to)', [rn.out.ok, rn.saved], [false, 0]);
    const k = fx(); run(k, { paidAmount: 20 }); close(k, k.tenants[0], '2026-10');
    t.eq('…then the REAL close banks the 30 shortfall', [k.tenants[0].extraAccounts[0].openingDebt, rec(k).shortfallBanked], [30, true]);
  }

  t.section('v2.14.77 (1ד) — the MAIN account is untouched');
  {
    const orig = src.match(/^function closeMonthUnpaidForBuilding\s*\([\s\S]*?^\}/m)[0];
    t.eq('main close does not reference extra-account helpers', /crSuspendedIn|extraAmountForMonth/.test(orig), false);
  }
}

// ════════════════════════════════════════════════════════════════
// v2.14.78 (1ה) — A BANK FILE PER EXTRA ACCOUNT (spec 1.2, פ2, פ3, פ6). Locked (Tal
// 2026-10-24): ו1-A sibling engine (main engines byte-identical) · ו2-B fingerprints per
// account · ו3-A every member scored, no-account winner listed · ו4-A preview + re-plan ·
// ו5-A agent targetTemplateId → queues · ו6-A closed month never written + one store.
// REAL planner, REAL close, REAL main analyzer (parity), REAL route bodies.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const lib = require('./test-lib');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const close = lib.loadCloseExtra();
  const MAP = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
  const NOW = '2026-10-20T10:00:00.000Z';
  const fx = (over) => Object.assign({
    config: { amount: 300, manualMonth: 'אוקטובר' },
    accountTemplates: [{ id: 'T1', label: 'ביטוח מבנה', type: 'fixed', frequency: 'monthly', amount: 50 },
                       { id: 'T2', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 80 }],
    tenants: [
      { id: 1, name: 'אור כהן', phone: '0501111111', keywords: '', openingDebt: 0, extraAccounts: [{ id: 'a1', label: 'ביטוח מבנה', templateId: 'T1', amount: 50, openingDebt: 0 }, { id: 'w1', label: 'מים', templateId: 'T2', amount: 80, openingDebt: 0 }] },
      { id: 2, name: 'דנה לוי', phone: '0502222222', keywords: '', openingDebt: 0, extraAccounts: [{ id: 'a2', label: 'ביטוח מבנה', templateId: 'T1', amount: 50, openingDebt: 0 }] },
      { id: 3, name: 'משה פרץ', phone: '0503333333', keywords: '', openingDebt: 0, extraAccounts: [] },
      { id: 4, name: 'רות שמש', phone: '0504444444', keywords: '', openingDebt: 0, extraAccounts: [{ id: 'a4', label: 'ביטוח מבנה', templateId: 'T1', amount: 50, openingDebt: 0, active: false }] },
      { id: 5, name: 'גיל בר', phone: '0505555555', keywords: 'גילי', openingDebt: 0, extraAccounts: [{ id: 'a5', label: 'ביטוח מבנה', amount: 50, openingDebt: 0, matchKeywords: 'בר ביטוח' }] }
    ],
    sentLog: {}, paymentHistory: {}, closedMonths: ['2026-09'], closedMonthsExtra: ['2026-09'], importedBankFingerprints: []
  }, over || {});
  const H = ['שם', 'סכום', 'תאריך', 'הערה'];
  const plan = (d, rows, o) => S.planAccountBankImport(d, Object.assign({ templateId: 'T1', rows: [H].concat(rows), mapping: MAP, monthKey: '2026-10', nowIso: NOW }, o || {}));
  const commit = (d, rows, o, co) => { const r = S.runAccountBankImport(d, Object.assign({ templateId: 'T1', rows: [H].concat(rows), mapping: MAP, monthKey: '2026-10', nowIso: NOW }, o || {}), co || { source: 'manual' });
    if (r.patch) Object.assign(d, J(r.patch)); return r; };
  const ids = arr => arr.map(x => x.tenantId);

  t.section('v2.14.78 (1ה) — the account engine: who paid, who has no account');
  {
    const d = fx();
    const p = plan(d, [['אור כהן', '50', '05/10/2026', ''], ['משה פרץ', '50', '06/10/2026', ''], ['רות שמש', '50', '06/10/2026', ''],
                       ['לא ידוע בכלל', '70', '06/10/2026', ''], ['בר ביטוח', '50', '07/10/2026', '']]);
    t.eq('matched: אור (name) + גיל via the ACCOUNT matchKeywords (ו3-A)', [ids(p.matched), p.matched.map(m => m.matchType)], [[1, 5], ['name', 'keyword']]);
    t.eq('גיל linked by NAME (no templateId) — lazy link works', p.matched[1].accountId, 'a5');
    t.eq('a member WITHOUT the account is listed, never written (ו3-A)', p.noAccount.map(x => [x.tenantId, x.reason]), [[3, 'none'], [4, 'inactive']]);
    t.eq('a row nobody matches → unrecognized', p.unrecognized.map(x => x.amount), [70]);
    t.eq('unpaid = linked ACTIVE members with no payment (דנה only)', ids(p.unpaid), [2]);
    t.eq('writes: sentLog on the account keys only', Object.keys(p.writes.sentLog).sort(), ['1__acc__a1_אוקטובר', '5__acc__a5_אוקטובר']);
    t.eq('frozen record amount = the dated amount (50)', p.writes.history['1__acc__a1'][0].amount, 50);
    t.eq('no-account rows are NOT fingerprinted (importable after linking)', p.writes.fingerprints.length, 2);
    t.eq('the plan never touches main sentLog keys', Object.keys(p.writes.sentLog).some(k => !k.includes('__acc__')), false);
  }

  t.section('v2.14.78 (1ה, פ3 / ו2-B) — fingerprints per account');
  {
    const d = fx();
    const row = ['אור כהן', '50', '05/10/2026', ''];
    d.importedBankFingerprints = [S.bankRowFingerprint('05/10/2026', 50, 'אור כהן', '')];   // the SAME transaction in the MAIN file
    const r = commit(d, [row]);
    t.eq('THE BUG פ3: a payment identical to a MAIN row is still written to the account', r.plan.counts.written, 1);
    t.eq('the main fingerprint list is not touched', d.importedBankFingerprints.length, 1);
    t.eq('the account keeps its own list', d.importedBankFingerprintsAcc.T1.length, 1);
    const p2 = S.planAccountBankImport(d, { templateId: 'T2', rows: [H, ['אור כהן', '50', '05/10/2026', '']], mapping: MAP, monthKey: '2026-10' });
    t.eq('…and the same transaction in ANOTHER account file is a separate payment', p2.counts.written, 1);
    const p3 = plan(d, [row]);
    t.eq('re-import of the same account file → already imported, nothing written', [p3.counts.alreadyImported, p3.counts.written, p3.unpaid.some(u => u.tenantId === 1)], [1, 0, false]);
    const p4 = plan(fx(), [row, row]);
    t.eq('duplicate inside the file → counted once + warned', [p4.counts.written, p4.duplicates.length, p4.matched[0].amount], [1, 1, 50]);
    const big = fx({ importedBankFingerprintsAcc: { T1: Array.from({ length: 5000 }, (_, i) => 'x' + i), T2: ['keep'] } });
    commit(big, [row]);
    t.eq('cap 5000 PER account; other accounts untouched', [big.importedBankFingerprintsAcc.T1.length, big.importedBankFingerprintsAcc.T1[4999], big.importedBankFingerprintsAcc.T2], [5000, S.bankRowFingerprint('05/10/2026', 50, 'אור כהן', ''), ['keep']]);
  }

  t.section('v2.14.78 (1ה) — open month accumulates · split · suspension');
  {
    const d = fx({ sentLog: { '1__acc__a1_אוקטובר': bank(20, 'אור') } });
    const p = plan(d, [['אור כהן', '30', '15/10/2026', '']]);
    t.eq('open month ACCUMULATES 20 + 30 = 50 (v2.14.58 parity)', [S.parseSentLogAmount(p.writes.sentLog['1__acc__a1_אוקטובר']), p.matched[0].priorPaid], [50, 20]);
    const ds = fx({ closedMonthsExtra: ['2026-08'] });
    const sp = plan(ds, [['אור כהן', '100', '05/10/2026', '']]);
    t.eq('a lump 100 (2×50) backfills the open unpaid September → Sep 50 + Oct 50', [sp.lumpSplits.length, Object.keys(sp.writes.sentLog).sort()], [1, ['1__acc__a1_אוקטובר', '1__acc__a1_ספטמבר']]);
    const ns = plan(ds, [['אור כהן', '100', '05/10/2026', '']], { split: false });
    t.eq('split:false (Cancel) → the whole 100 on the selected month', [Object.keys(ns.writes.sentLog), S.parseSentLogAmount(ns.writes.sentLog['1__acc__a1_אוקטובר'])], [['1__acc__a1_אוקטובר'], 100]);
    const wall = plan(fx(), [['אור כהן', '100', '05/10/2026', '']]);
    t.eq('the wall: a closed September is never backfilled → 100 stays on October (credit)', [wall.lumpSplits.length, Object.keys(wall.writes.sentLog)], [0, ['1__acc__a1_אוקטובר']]);
    const nc = plan(fx({ closedMonthsExtra: [] }), [['אור כהן', '100', '05/10/2026', '']]);
    t.eq('the wall with NO closed month (after 🧹): September is inside the opening balance → not backfilled', [nc.lumpSplits.length, Object.keys(nc.writes.sentLog)], [0, ['1__acc__a1_אוקטובר']]);
    const mr = plan(ds, [['אור כהן', '50', '05/09/2026', ''], ['אור כהן', '50', '05/10/2026', '']]);
    t.eq('rows dated in two months → splitMonths reported for the question', mr.splitMonths, ['2026-09', '2026-10']);
    const su = fx(); su.tenants[0].extraAccounts[0].suspended = true; su.tenants[0].extraAccounts[0].suspensions = [{ from: '2026-10', to: null }];
    t.eq('suspended month → frozen 0 (ד5-A parity)', plan(su, [['אור כהן', '50', '05/10/2026', '']]).writes.history['1__acc__a1'][0].amount, 0);
  }

  t.section('v2.14.78 (1ה, ו6-A) — closed months: never written, queued');
  {
    const d = fx();
    const r = commit(d, [['אור כהן', '50', '05/09/2026', ''], ['דנה לוי', '50', '05/10/2026', '']]);
    t.eq('a row dated in a CLOSED month → queue hit, not written', [r.plan.closedHits.map(h => [h.tenantId, h.month, h.scope, h.accountId]), Object.keys(r.plan.writes.sentLog)],
      [[[1, '2026-09', 'extra', 'a1']], ['2__acc__a2_אוקטובר']]);
    t.eq('the hit is persisted in pendingClosedMonthPayments', d.pendingClosedMonthPayments.map(h => [h.tenantId, h.month, h.source]), [[1, '2026-09', 'manual']]);
    t.eq('its fingerprint is stored (re-import does not queue it twice)', plan(d, [['אור כהן', '50', '05/09/2026', '']]).counts.alreadyImported, 1);
    const sel = fx();
    const rs = commit(sel, [['אור כהן', '50', '05/10/2026', ''], ['דנה לוי', '100', '05/10/2026', '']], { monthKey: '2026-09' });
    t.eq('selected month CLOSED → every member\'s FULL amount to approval, nothing written', [rs.plan.closedHits.map(h => [h.month, h.amount]), rs.plan.counts.written], [[['2026-09', 50], ['2026-09', 100]], 0]);
    commit(sel, [['אור כהן', '50', '06/10/2026', '']], { monthKey: '2026-09' });
    t.eq('queue de-duped on member+month+account', sel.pendingClosedMonthPayments.filter(h => h.tenantId === 1).length, 1);
  }

  t.section('v2.14.78 (1ה) — ambiguous rows: never guessed');
  {
    const d = fx();
    d.tenants[0].keywords = 'כהן'; d.tenants[1].keywords = 'כהן';
    const rows = [['כהן', '50', '05/10/2026', '']];
    const p = plan(d, rows);
    const h = p.ambiguous[0];
    t.eq('a tie → ambiguous, both candidates with hasAccount', [p.ambiguous.length, h.candidates.map(c => [c.id, c.hasAccount]), p.counts.written, p.writes.fingerprints.length], [1, [[1, true], [2, true]], 0, 0]);
    t.eq('row key carries the account (main key unchanged)', [h.rowKey.endsWith('|extra|T1'), S.ambiguousRowKey({ rowIdx: 0, amount: 5, date: 'x', payerName: 'p' })], [true, '0|5|x|p|main']);
    const a = plan(d, rows, { decisions: { [h.rowKey]: 2 } });
    t.eq('decision → written to the CHOSEN member + fingerprinted', [Object.keys(a.writes.sentLog), a.writes.fingerprints.length], [['2__acc__a2_אוקטובר'], 1]);
    t.eq('a member who is not a candidate → invalid, nothing written', plan(d, rows, { decisions: { [h.rowKey]: 5 } }).ambiguous[0].decision, 'invalid');
    t.eq('ignore → nothing written', plan(d, rows, { decisions: { [h.rowKey]: 'ignore' } }).counts.written, 0);
    const ag = fx(); ag.tenants[0].keywords = 'כהן'; ag.tenants[1].keywords = 'כהן';
    commit(ag, rows, {}, { source: 'agent', queueAmbiguous: true });
    t.eq('agent → the row is parked in pendingAmbiguousMatches (scope extra, templateId)', ag.pendingAmbiguousMatches.map(x => [x.scope, x.templateId, x.amount]), [['extra', 'T1', 50]]);
    commit(ag, rows, {}, { source: 'agent', queueAmbiguous: true });
    t.eq('a second agent run does not queue it twice', ag.pendingAmbiguousMatches.length, 1);
  }

  t.section('v2.14.78 (1ה) — PARITY: same rows → same member as the MAIN engine');
  {
    const B = lib.loadBankAnalyzer();
    const tn = [
      { id: 1, name: 'אורי לוי', phone: '0501111111', keywords: 'לוי', aptNumber: 6, customAmount: 50, openingDebt: 0 },
      { id: 2, name: 'אורי לוי', phone: '0502222222', keywords: 'לוי', aptNumber: 12, customAmount: 50, openingDebt: 0 },
      { id: 3, name: 'שרה גל', phone: '0543334444', keywords: '', aptNumber: 3, customAmount: 50, openingDebt: 0 },
      { id: 4, name: 'בן קרטר', phone: '0505555555', keywords: 'בן,קרטר', aptNumber: 4, customAmount: 50, openingDebt: 0 },
      { id: 5, name: 'רון קרטר', phone: '0506666666', keywords: 'קרטר', aptNumber: 5, customAmount: 50, openingDebt: 0 }
    ];
    const rows = [H, ['אורי לוי', '50', '03/10/2026', '6 וועד בית דירה'], ['אורי לוי', '50', '04/10/2026', 'דירה 12'],
      ['העברה 3334444', '50', '05/10/2026', ''], ['בן קרטר', '50', '06/10/2026', ''], ['קרטר', '50', '07/10/2026', ''], ['אורי לוי', '50', '08/10/2026', '']];
    const main = B.analyzeBankRowsServer(rows, MAP, J(tn), {}, '2026-10', { amount: 50 }, new Set(), {}, null, [], [], []);
    const acc = S.planAccountBankImport({ config: { amount: 50, manualMonth: 'אוקטובר' }, accountTemplates: [{ id: 'T1', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50 }],
      tenants: J(tn).map(x => Object.assign(x, { extraAccounts: [{ id: 'a' + x.id, label: 'ביטוח', templateId: 'T1', amount: 50, openingDebt: 0 }] })),
      sentLog: {}, paymentHistory: {}, closedMonthsExtra: [] }, { templateId: 'T1', rows, mapping: MAP, monthKey: '2026-10' });
    const sum = list => list.map(m => [m.tenantId, m.amount]).sort((a, b) => a[0] - b[0]);
    t.eq('precondition: the file exercises apt-note, phone, keyword-count and an ambiguous tie', [main.matched.length, main.ambiguousMatchHits.length > 0], [4, true]);
    t.eq('matched members + amounts IDENTICAL to analyzeBankRowsServer', sum(acc.matched), sum(main.matched));
    const amb = list => list.map(h => [h.rowIdx, h.candidates.map(c => c.id)]).sort((a, b) => a[0] - b[0]);
    t.eq('ambiguous rows IDENTICAL (row + candidates)', amb(acc.ambiguous), amb(main.ambiguousMatchHits));
    t.eq('row parsing IDENTICAL (heuristic amount scan, no amount column)', S.accBankParseRows([H, ['x', '1,234', '2026', '5'], ['y', '']], { colName: 0 }).mr.map(m => m.amount), [1234]);
  }

  t.section('v2.14.78 (1ה) — CHAIN: import → REAL close → import');
  {
    const d = fx({ closedMonthsExtra: ['2026-08'], config: { amount: 300, manualMonth: 'ספטמבר' } });
    commit(d, [['אור כהן', '30', '05/09/2026', '']], { monthKey: '2026-09' });
    t.eq('precondition: September partial 30 of 50 recorded', [d.paymentHistory['1__acc__a1'][0].amount, d.paymentHistory['1__acc__a1'][0].paidAmount], [50, 30]);
    d.tenants.forEach(tn => close(d, tn, '2026-09')); d.closedMonthsExtra.push('2026-09');
    t.eq('REAL close banks the 20 shortfall (1ד parity)', [d.tenants[0].extraAccounts[0].openingDebt, d.paymentHistory['1__acc__a1'][0].shortfallBanked], [20, true]);
    t.eq('…and דנה, who did not pay, accrues 50', d.tenants[1].extraAccounts[0].openingDebt, 50);
    d.config.manualMonth = 'אוקטובר';
    const again = commit(d, [['אור כהן', '30', '05/09/2026', ''], ['אור כהן', '70', '05/10/2026', '']]);
    t.eq('the September row again → already imported (not queued, not written)', [again.plan.counts.alreadyImported, again.plan.closedHits.length], [1, 0]);
    t.eq('October 70 written once', S.parseSentLogAmount(d.sentLog['1__acc__a1_אוקטובר']), 70);
    const sp = S.extraAccountSplit(d, d.tenants[0], d.tenants[0].extraAccounts[0], '2026-10', 'אוקטובר');
    t.eq('split: prior 20 + 50 − 70 = 0 owed', [sp.prior, sp.owedNow, sp.creditLeft], [20, 0, 0]);
  }

  t.section('v2.14.78 (1ה) — undo (one level, account fingerprints)');
  {
    const d = fx({ importedBankFingerprints: ['m1'], importedBankFingerprintsAcc: { T2: ['w'] }, sentLog: { '2_אוקטובר': bank(300) } });
    const before = J({ sentLog: d.sentLog, paymentHistory: d.paymentHistory, fa: d.importedBankFingerprintsAcc });
    const r = commit(d, [['אור כהן', '50', '05/10/2026', '']]);
    t.eq('undo record written (source manual, account label)', [!!r.patch.lastImportUndo, r.patch.lastImportUndo.accountLabel, (r.patch.lastImportUndo.fpAccAdded || {}).T1.length], [true, 'ביטוח מבנה', 1]);
    const u = S.planImportUndo(d);
    t.eq('plan ok, summary counts the account fingerprint', [u.ok, u.summary.fingerprints], [true, 1]);
    Object.assign(d, J(u.patch));
    t.eq('undo restores sentLog + history + account fingerprints, main list untouched',
      [J({ sentLog: d.sentLog, paymentHistory: d.paymentHistory, fa: d.importedBankFingerprintsAcc }), d.importedBankFingerprints], [Object.assign(before, { fa: { T2: ['w'], T1: [] } }), ['m1']]);
    const c = fx(); commit(c, [['אור כהן', '50', '05/10/2026', '']]); c.closedMonthsExtra = c.closedMonthsExtra.concat(['2026-10']);
    t.eq('a close after the import blocks the undo (2A)', S.planImportUndo(c).reason, 'closed');
    const m = S.buildImportUndo({ sentLog: {}, importedBankFingerprints: [] }, { sentLog: { k: 'v' }, importedBankFingerprints: ['f'] }, {});
    t.eq('a MAIN import record has no account fields (unchanged shape)', [m.fpAccAdded, m.fpAccDropped], [undefined, undefined]);
  }

  const routeBody = (head) => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head); return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const runRoute = (head, store, req, extra) => {
    const body = routeBody(head); let out, status = 200; let saves = 0;
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves++; Object.assign(store, J(p)); }, console: { error() {}, log() {} } }, extra || {});
    const names = Object.keys(g);
    const res = { status(c) { status = c; return res; }, json(o) { out = o; } };
    new Function(...names, 'req', 'res', body)(...names.map(n => g[n]), Object.assign({ user: { tenantId: 'B' }, body: {}, params: {} }, req), res);
    return { out, status, saves };
  };

  t.section('v2.14.78 (1ה, ו4-A) — REAL /api/import-bank-account');
  {
    const head = "app.post('/api/import-bank-account', authMiddleware, (req, res) => {";
    const d = fx();
    const rows = [H, ['אור כהן', '50', '05/10/2026', '']];
    const dry = runRoute(head, d, { body: { templateId: 'T1', rows, mapping: MAP, monthKey: '2026-10' } });
    t.eq('dryRun is the DEFAULT: preview, nothing saved, no writes in the answer', [dry.out.dryRun, dry.saves, dry.out.writes, dry.out.counts.written], [true, 0, undefined, 1]);
    const go = runRoute(head, d, { body: { templateId: 'T1', rows, mapping: MAP, monthKey: '2026-10', dryRun: false } });
    t.eq('dryRun:false re-plans and saves once', [go.out.saved, go.saves, S.parseSentLogAmount(d.sentLog['1__acc__a1_אוקטובר'])], [true, 1, 50]);
    const twice = runRoute(head, d, { body: { templateId: 'T1', rows, mapping: MAP, monthKey: '2026-10', dryRun: false } });
    t.eq('the same commit again → nothing written (idempotent)', [twice.out.counts.written, S.parseSentLogAmount(d.sentLog['1__acc__a1_אוקטובר'])], [0, 50]);
    t.eq('bad rows → 400', runRoute(head, fx(), { body: { templateId: 'T1', rows: 'x' } }).status, 400);
    t.eq('unknown account → refused', runRoute(head, fx(), { body: { templateId: 'nope', rows, mapping: MAP } }).out.ok, false);
    const f = fx(); f.accountTemplates[0].type = 'formula';
    t.eq('a computed (formula) account → refused (stage 2)', runRoute(head, f, { body: { templateId: 'T1', rows, mapping: MAP } }).out.ok, false);
    const w = runRoute(head, fx(), { body: { templateId: 'T1', rows: [['שם', 'סכום', 'תאריך'], ['', '50', '']], mapping: MAP } });
    t.eq('a mapped column empty in every row → mappingWarning', /שם \/ תיאור/.test(w.out.mappingWarning || ''), true);
  }

  t.section('v2.14.78 (1ה, ו5-A) — REAL /api/import-bank with targetTemplateId (agent)');
  {
    const head = "app.post('/api/import-bank', bankSyncAuth, upload.single('file'), (req, res) => {";
    const rows = [H, ['אור כהן', '50', '05/10/2026', ''], ['דנה לוי', '50', '05/09/2026', '']];
    const XLSX = { read: () => ({ SheetNames: ['s'], Sheets: { s: {} } }), utils: { sheet_to_json: () => rows } };
    const d = fx({ bankMapping: { colName: 0, colAmount: 1 } });
    d.accountTemplates[0].bankMapping = MAP;
    const r = runRoute(head, d, { file: { buffer: 'x' }, body: { targetTemplateId: 'T1', monthKey: '2026-10' } }, { XLSX });
    t.eq('agent → the account engine with the ACCOUNT mapping (date column read)', [r.out.ok, r.out.accountLabel, r.out.matched, r.out.closedMonthHits.length], [true, 'ביטוח מבנה', 2, 1]);
    t.eq('written to the account key; closed September queued (source agent)', [S.parseSentLogAmount(d.sentLog['1__acc__a1_אוקטובר']), d.pendingClosedMonthPayments.map(h => [h.tenantId, h.source])], [50, [[2, 'agent']]]);
    t.eq('receipt + undo written, main fingerprints untouched', [d.lastBankSyncImport.accountLabel, d.lastImportUndo.source, d.importedBankFingerprints.length], ['ביטוח מבנה', 'agent', 0]);
    t.eq('unknown targetTemplateId → 400, nothing saved', runRoute(head, fx(), { file: { buffer: 'x' }, body: { targetTemplateId: 'zz' } }, { XLSX }).status, 400);
    t.eq('paused agent → 423 also for an account file', runRoute(head, fx({ bankSyncPaused: true }), { file: { buffer: 'x' }, body: { targetTemplateId: 'T1' } }, { XLSX }).status, 423);
  }

  t.section('v2.14.78 (1ה) — REAL /api/apply-ambiguous-match for an account row');
  {
    const mk = () => { const d = fx(); d.tenants[0].keywords = 'כהן'; d.tenants[1].keywords = 'כהן'; commit(d, [['כהן', '50', '05/10/2026', '']], {}, { source: 'agent', queueAmbiguous: true }); return d; };
    const d = mk(); const key = S.ambiguousRowKey(d.pendingAmbiguousMatches[0]);
    const r = lib.loadApplyAmbiguous(d, { rowKey: key, tenantId: 2 });
    t.eq('assign → the CHOSEN member\'s ACCOUNT key, account fingerprint, row dropped', [r.result.applied, S.parseSentLogAmount(d.sentLog['2__acc__a2_אוקטובר']), d.importedBankFingerprintsAcc.T1.length, d.pendingAmbiguousMatches.length, !!d.sentLog['2_אוקטובר']], [true, 50, 1, 0, false]);
    t.eq('history record on the account (frozen 50)', d.paymentHistory['2__acc__a2'][0].amount, 50);
    const n = mk(); const rn = lib.loadApplyAmbiguous(n, { rowKey: S.ambiguousRowKey(n.pendingAmbiguousMatches[0]), tenantId: 3 });
    t.eq('a member without the account → 400, nothing written, row kept', [rn.status, n.pendingAmbiguousMatches.length, Object.keys(n.sentLog).length], [400, 1, 0]);
    const c = mk(); c.pendingAmbiguousMatches[0].date = '05/09/2026'; const ck = S.ambiguousRowKey(c.pendingAmbiguousMatches[0]);
    const rc = lib.loadApplyAmbiguous(c, { rowKey: ck, tenantId: 1 });
    t.eq('a CLOSED month → moved to the closed-month queue, not written', [rc.result.queuedClosed, c.pendingClosedMonthPayments.map(h => [h.tenantId, h.month, h.accountId]), Object.keys(c.sentLog).length], [true, [[1, '2026-09', 'a1']], 0]);
    const w = mk(); w.importedBankFingerprintsAcc = { T1: [S.bankRowFingerprint('05/10/2026', 50, 'כהן', '')] };
    const rw = lib.loadApplyAmbiguous(w, { rowKey: S.ambiguousRowKey(w.pendingAmbiguousMatches[0]), tenantId: 1 });
    t.eq('already in the ACCOUNT store → no write, dropped', [rw.result.alreadyWritten, rw.result.applied, w.pendingAmbiguousMatches.length], [true, false, 0]);
  }

  t.section('v2.14.78 (1ה, ו6-A) — closed-month payment for an account: ONE store');
  {
    const d = fx({ extraPaymentHistory: {} });
    d.tenants[0].extraAccounts[0].openingDebt = 50;
    const r = lib.loadApplyClosedMonth(d, { tenantId: 1, month: '2026-09', scope: 'extra', accountId: 'a1', paidAmount: 50 });
    t.eq('the record lands in paymentHistory (was d.extraPaymentHistory)', [r.result.applied, (d.paymentHistory['1__acc__a1'] || []).length, (d.extraPaymentHistory['1__acc__a1'] || []).length], [true, 1, 0]);
    t.eq('the patch no longer writes extraPaymentHistory', 'extraPaymentHistory' in r.saved[0].patch, false);
    const legacy = fx({ extraPaymentHistory: { '1__acc__a1': [{ month: '2026-09', paid: true, debtOffset: { reversedFrom: '2026-09' } }] } });
    legacy.tenants[0].extraAccounts[0].openingDebt = 0;
    const rl = lib.loadApplyClosedMonth(legacy, { tenantId: 1, month: '2026-09', scope: 'extra', accountId: 'a1', paidAmount: 50 });
    t.eq('a LEGACY receipt (old store) still blocks a second subtraction', [rl.result.alreadyApplied, legacy.tenants[0].extraAccounts[0].openingDebt], [true, 0]);
    const S2 = fx(); S2.paymentHistory['1__acc__a1'] = [{ month: '2026-09', paid: true, amount: 50, paidAmount: 50, type: 'bank_import', debtOffset: { reversedFrom: '2026-09' } }];
    t.eq('split is unaffected by the paid closed record (no phantom debt)', S.extraAccountSplit(S2, S2.tenants[0], S2.tenants[0].extraAccounts[0], '2026-10', 'אוקטובר').prior, 0);
  }

  t.section('v2.14.78 (1ה) — mapping per account · dismiss · resets');
  {
    const head = "app.post('/api/account-templates/:id/bank-mapping', authMiddleware, (req, res) => {";
    const d = fx();
    const r = runRoute(head, d, { params: { id: 'T1' }, body: { mapping: { colName: '2', colAmount: 'x', colDate: 9, bankAmount: '50', bankTolerance: '-1' } } });
    t.eq('saved on the definition, sanitized', d.accountTemplates[0].bankMapping, { colName: '2', colAmount: '-1', colDate: '9', colNote: '-1', colRef: '-1', bankAmount: '50', bankTolerance: '5' });
    t.eq('other definitions untouched', d.accountTemplates[1].bankMapping, undefined);
    t.eq('unknown account → refused', runRoute(head, d, { params: { id: 'zz' }, body: { mapping: {} } }).out.ok, false);
    const tp = routeBody("app.post('/api/account-templates', authMiddleware, (req, res) => {");
    t.eq('template save keeps the stored bankMapping (never from the page)', /delete t\.bankMapping;[\s\S]*old\.bankMapping/.test(tp), true);
    const dh = "app.post('/api/dismiss-closed-month-payment', authMiddleware, (req, res) => {";
    const q = fx({ pendingClosedMonthPayments: [{ tenantId: 1, month: '2026-09', scope: 'extra', accountId: 'a1' }, { tenantId: 1, month: '2026-09' }] });
    const rd = runRoute(dh, q, { body: { tenantId: 1, month: '2026-09', scope: 'extra', accountId: 'a1' } });
    t.eq('dismiss drops ONLY that row (the main row of the same month stays)', [rd.out.removed, q.pendingClosedMonthPayments], [1, [{ tenantId: 1, month: '2026-09' }]]);
    const rp = lib.loadResetPayments(fx({ importedBankFingerprintsAcc: { T1: ['x'] } }), {});
    t.eq('🧹 clears the account fingerprints too', rp.saved[0].patch.importedBankFingerprintsAcc, {});
    const rf = lib.loadResetBuildingFull(fx({ importedBankFingerprintsAcc: { T1: ['x'] } }), { tenantId: 'T1' }, [{ tenantId: 'T1' }]);
    t.eq('🧨 clears the account fingerprints too', rf.saved[0].patch.importedBankFingerprintsAcc, {});
  }

  t.section('v2.14.78 (1ה) — the MAIN account is untouched');
  {
    const fn = n => src.match(new RegExp('^function ' + n + '\\s*\\([\\s\\S]*?^\\}', 'm'))[0];
    t.eq('analyzeBankRowsServer never reads the account store', /importedBankFingerprintsAcc/.test(fn('analyzeBankRowsServer')), false);
    t.eq('the account engine never reads/writes the MAIN fingerprint list', /importedBankFingerprints\b(?!Acc)/.test(fn('planAccountBankImport') + fn('commitAccountBankImport')), false);
    t.eq('the account engine never writes openingDebt', /openingDebt\s*=/.test(fn('planAccountBankImport') + fn('commitAccountBankImport')), false);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.79 (1ו) — notifications + portal. Decisions ז1–ז7, all A.
// ════════════════════════════════════════════════════════════════
const v2_14_79_async = async () => {
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const BIx = a => 'bank_import_2026-09-03T10:00:00.000Z_' + a + '_payer_x';
  const MPx = a => 'manual_paid_2026-09-03T10:00:00.000Z_amount_' + a;
  const EM = 'ספטמבר', MK = S.getMonthKey({ manualMonth: EM });
  const PREV = S.crMonthAdd(MK, -1), PREV_HEB = S.HEBREW_MONTHS[Number(PREV.slice(5)) - 1];
  const TPLS = [{ id: 'T1', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50 },
                { id: 'T2', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 80 }];
  const base = over => Object.assign({ config: { amount: 230, manualMonth: EM }, closedMonths: [], closedMonthsExtra: [],
    paymentHistory: {}, sentLog: {}, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }], accountTemplates: J(TPLS) }, over);
  const ins = o => Object.assign({ id: 'i1', label: 'ביטוח', amount: 50, templateId: 'T1' }, o);
  const wat = o => Object.assign({ id: 'w1', label: 'מים', amount: 80, templateId: 'T2' }, o);
  const ctx = d => ({ tenantDataId: 'B', month: EM, mk: MK, amount: 230 });
  const compose = (d, tn, tmpl) => S.composeReminder(d, tn, tmpl, ctx(d)).msg;

  // ── ז7-A golden: a FROZEN copy of the v2.14.78 chain (send-one / send-all / auto) ──
  t.section('v2.14.79 (1ו, ז7-A) — composeReminder == the frozen v2.14.78 chain');
  const frozen78 = (d, tenant, tmpl) => {
    const month = EM, mk = MK, amount = 230;
    const fig = S.buildReminderFigures(d, tenant, mk, month, amount);
    const { block: accountsBlock } = S.buildAccountsBlock(d, tenant, month);
    const portalUrl1 = tmpl.includes('{לינק_פורטל}') ? 'https://portal.test/x' : '';
    const balanceLine1 = S.buildBalanceLine(d, tenant, mk);
    return tmpl
      .replace(/{שם}/g, tenant.name).replace(/{חודש}/g, month).replace(/{סכום}/g, fig.monthDue)
      .replace(/{שורת_חוב_קודם}/g, S.buildPriorDebtLine(fig.priorDebt))
      .replace(/{חוב_קודם}/g, fig.priorDebt > 0 ? fig.priorDebt : 0)
      .replace(/{שורת_זכות}/g, S.buildCreditLinesFig(fig))
      .replace(/{יתרת_זכות}/g, fig.creditLeft > 0 ? fig.creditLeft : 0)
      .replace(/{סה"כ}/g, fig.total).replace(/{חשבונות}/g, accountsBlock).replace(/{יתרה}/g, balanceLine1)
      .replace(/{פירוט_קיזוז}/g, S.buildOffsetBlock(d, tenant)).replace(/{לינק_פורטל}/g, portalUrl1);
  };
  const ALL = 'שלום {שם}! {חודש}\nהסכום: *{סכום} ₪*\n{שורת_חוב_קודם}\n{חוב_קודם}|{שורת_זכות}|{יתרת_זכות}|{סה"כ}{חשבונות}\n{יתרה}\n{פירוט_קיזוז}\n{לינק_פורטל}';
  const GT = [
    { id: 1, name: 'א', openingDebt: 0 }, { id: 2, name: 'ב', openingDebt: 460, extraAccounts: [ins({ openingDebt: 30 })] },
    { id: 3, name: 'ג', openingDebt: -100, extraAccounts: [ins({ openingDebt: -200 })] }, { id: 4, name: 'ד', suspended: true, extraAccounts: [ins(), wat({ frequency: 'yearly', openingDebt: 40 })] },
    { id: 5, name: 'ה', openingDebt: 230, customAmount: 300 }, { id: 6, name: 'ו', extraAccounts: [ins()] }
  ];
  const GD = base({ tenants: GT, sentLog: { ['1_' + EM]: BIx(230), ['2_' + EM]: MPx(100), ['3_' + EM]: 'sent_x', ['6_' + EM]: BIx(500), ['2__acc__i1_' + EM]: MPx(20) },
    paymentHistory: { '2': [{ month: PREV, paid: false, amount: 230 }], '6': [{ month: PREV, paid: true, amount: 230, debtOffset: { monthCharge: 230, priorDebtPaid: 100, newCredit: 0 } }] } });
  const goldenMsgs = GT.map(tn => compose(GD, tn, ALL));
  t.eq('golden: 6 members × every old placeholder — byte-identical', GT.map(tn => frozen78(GD, tn, ALL)), goldenMsgs);
  t.eq('golden precondition: non-trivial (accounts, credit, offset, portal all exercised)',
    [goldenMsgs.some(m => m.includes('• ביטוח')), goldenMsgs.some(m => m.includes('קוזזה יתרת זכות')), goldenMsgs.some(m => m.includes('מתוך תשלומך')), goldenMsgs.every(m => m.includes('https://portal.test/x')), new Set(goldenMsgs).size],
    [true, true, true, true, 6]);
  const DEF = 'שלום {שם}!\nתזכורת לתשלום ועד הבית לחודש {חודש}.\nהסכום: *{סכום} ₪*\n\nתודה!';
  t.eq('golden: default template too', GT.map(tn => frozen78(GD, tn, DEF)), GT.map(tn => compose(GD, tn, DEF)));
  t.eq('no {לינק_פורטל} → no portal URL created (same side effect as before)', (() => {
    let calls = 0; const n0 = Object.keys(S); const g = Object.assign({}, S, { getOrCreatePortalUrl: () => { calls++; return 'U'; } });
    const fn = new Function(...Object.keys(g), lib.extractFunctions(src, ['composeReminder']) + '; return composeReminder;')(...Object.keys(g).map(k => g[k]));
    fn(GD, GT[0], 'שלום {שם}', ctx()); const a = calls; fn(GD, GT[0], '{לינק_פורטל}', ctx()); return [a, calls]; })(), [0, 1]);

  // ── ז2-A {סה"כ_כולל} ──
  t.section('v2.14.79 (1ו, ז2-A) — {סה"כ_כולל} = {סה"כ} + Σ the {חשבונות} lines');
  {
    const tn = { id: 7, name: 'ז', extraAccounts: [ins(), wat({ frequency: 'yearly', openingDebt: 40 })] };
    const d = base({ tenants: [tn] });
    t.eq('main 230 + insurance 50 + water carried 40 → "230|320"', compose(d, tn, '{סה"כ}|{סה"כ_כולל}'), '230|320');
    const r = S.composeReminder(d, tn, '{סה"כ_כולל}', ctx());
    t.eq('grandTotal == fig.total + block.total', r.grandTotal, r.fig.total + S.buildAccountsBlock(d, tn, EM).total);
    const lines = (S.buildAccountsBlock(d, tn, EM).block.match(/= \*([\d.]+) ₪\*|: \*([\d.]+) ₪\*$|חוב קודם \*([\d.]+) ₪\*/gm) || []).map(x => parseFloat(x.replace(/[^\d.]/g, '')));
    t.eq('{סה"כ_כולל} − {סה"כ} == the sum of the printed lines (50 + 40)', [lines.reduce((a, b) => a + b, 0), r.grandTotal - r.fig.total], [90, 90]);
    t.eq('{סה"כ} regex does not eat {סה"כ_כולל} (order-independent)', compose(d, tn, '{סה"כ_כולל}{סה"כ}'), '320230');
    const tnS = { id: 8, name: 'ח', suspended: true, extraAccounts: [ins()] };
    t.eq('suspended main + unpaid extra → "{סכום}|{סה"כ_כולל}" = "0|50"', compose(base({ tenants: [tnS] }), tnS, '{סכום}|{סה"כ_כולל}'), '0|50');
    const tnC = { id: 9, name: 'ט', openingDebt: -300, extraAccounts: [ins()] };
    t.eq('main covered by credit → total main 0 + extra 50', compose(base({ tenants: [tnC] }), tnC, '{סה"כ}|{סה"כ_כולל}'), '0|50');
    const tnN = { id: 10, name: 'י' };
    t.eq('no extra accounts → {סה"כ_כולל} == {סה"כ}', compose(base({ tenants: [tnN] }), tnN, '{סה"כ}|{סה"כ_כולל}'), '230|230');
    const msg = await lib.loadSendOneRoute(base({ tenants: [tn], config: { amount: 230, manualMonth: EM, template: 'סה"כ: {סה"כ_כולל}{חשבונות}' } }), 7);
    t.eq('REAL send-one route: "סה"כ: 320" + the lines', msg, 'סה"כ: 320\n• ביטוח: *50 ₪*\n• מים: חוב קודם *40 ₪*');
  }

  // ── ז3-A suspended extra ──
  t.section('v2.14.79 (1ו, ז3-A) — suspended extra account: carried debt shown, month exempt');
  {
    const tn = { id: 11, name: 'כ', extraAccounts: [ins({ suspended: true, openingDebt: 70 })] };
    const d = base({ tenants: [tn], sentLog: { ['11_' + EM]: BIx(230) } });
    t.eq('line = carried only', S.buildAccountsBlock(d, tn, EM).block, '\n• ביטוח: חוב קודם *70 ₪*');
    t.eq('the month is NOT charged (70, not 120)', S.buildAccountsBlock(d, tn, EM).total, 70);
    t.eq('carried debt alone does not trigger the auto send (main paid)', [S.tenantOwesActiveExtra(d, tn, EM), S.autoSendShouldRemind(d, tn, MK)], [false, false]);
    const tnP = { id: 12, name: 'ל', extraAccounts: [ins({ suspended: true, suspensions: [{ from: MK, to: null }], openingDebt: 0 })] };
    t.eq('suspended, nothing carried → no line', S.buildAccountsBlock(base({ tenants: [tnP] }), tnP, EM).block, '');
    t.eq('inactive account (active:false) still never shown', S.buildAccountsBlock(base(), { id: 13, extraAccounts: [ins({ active: false, openingDebt: 70 })] }, EM).block, '');
  }

  // ── ז5-A remindAccountIds ──
  t.section('v2.14.79 (1ו, ז5-A) — remindAccountIds (the "WA לחייבים בחשבון" selector)');
  {
    const R = (accs, over) => { const tn = { id: 20, name: 'מ', extraAccounts: accs }; return S.remindAccountIds(base(Object.assign({ tenants: [tn] }, over || {})), tn, MK, EM); };
    const sl = v => ({ sentLog: { ['20__acc__i1_' + EM]: v } });
    t.eq('unpaid → [T1]', R([ins()]), ['T1']);
    t.eq('paid in full → []', R([ins()], sl(BIx(50))), []);
    t.eq('partial → [T1]', R([ins()], sl(MPx(20))), ['T1']);
    t.eq('credit covers the month → []', R([ins({ openingDebt: -100 })]), []);
    t.eq('paid + carried only → [] (same rule as the auto send)', R([ins({ openingDebt: 70 })], sl(BIx(50))), []);
    t.eq('suspended → []', R([ins({ suspended: true, openingDebt: 70 })]), []);
    t.eq('inactive → []', R([ins({ active: false })]), []);
    t.eq('not a billing month (yearly) → []', R([ins({ frequency: 'yearly' })]), []);
    t.eq('no templateId, same name → linked by name → [T1]', R([{ id: 'x', label: 'ביטוח', amount: 50 }]), ['T1']);
    t.eq('unlinked (no definition with that name) → []', R([{ id: 'x', label: 'חניה', amount: 50 }]), []);
    t.eq('two accounts → [T1, T2]', R([ins(), wat()]), ['T1', 'T2']);
    t.eq('consistent with tenantOwesActiveExtra', (() => { const tn = { id: 20, extraAccounts: [ins(), wat({ openingDebt: -500 })] }; const d = base({ tenants: [tn] });
      return [S.remindAccountIds(d, tn, MK, EM).length > 0, S.tenantOwesActiveExtra(d, tn, EM)]; })(), [true, true]);
  }

  // ── ז4-A reminderAccountsGap ──
  t.section('v2.14.79 (1ו, ז4-A) — reminderAccountsGap');
  {
    const G = (tenants, template) => S.reminderAccountsGap(base({ tenants, config: Object.assign({ amount: 230, manualMonth: EM }, template !== undefined ? { template } : {}) }));
    t.eq('no member has an extra account → null (payload unchanged)', G([{ id: 1 }, { id: 2, extraAccounts: [] }]), null);
    t.eq('only inactive accounts → null', G([{ id: 1, extraAccounts: [ins({ active: false })] }]), null);
    const T3 = [{ id: 1, extraAccounts: [ins()] }, { id: 2, extraAccounts: [ins({ openingDebt: -500 })] }, { id: 3, extraAccounts: [ins({ suspended: true, openingDebt: 30 })] }];
    t.eq('default template → not covered, owing 2 (unpaid + suspended carried; credit-covered not)', G(T3), { covered: false, owing: 2 });
    t.eq('{חשבונות} → covered', G(T3, 'x{חשבונות}').covered, true);
    t.eq('{סה"כ_כולל} → covered', G(T3, 'x {סה"כ_כולל}').covered, true);
    t.eq('{סה"כ} alone → NOT covered', G(T3, 'x {סה"כ}').covered, false);
  }

  // ── /api/data (REAL handler) ──
  t.section('v2.14.79 (1ו) — GET /api/data: new fields only where extras exist');
  {
    const head = "app.get('/api/data', authMiddleware, (req, res) => {";
    const st = src.indexOf(head); const body = src.slice(st + head.length, src.indexOf('\n});\n', st));
    const runData = d => { const g = Object.assign({}, S, { loadTenantData: () => d, SERVER_VERSION: 'x', getLabels: () => ({}) });
      const names = Object.keys(g); let out;
      new Function(...names, 'req', 'res', body)(...names.map(n => g[n]), { query: {}, user: { tenantId: 'B' } }, { json: o => { out = o; } }); return out; };
    const no = runData(base({ tenants: [{ id: 1, name: 'א' }, { id: 2, name: 'ב', openingDebt: 100 }] }));
    t.eq('no extras: no remindAcc / accOwedNow / reminderAccountsGap keys', [no.tenants.some(x => 'remindAcc' in x || 'accOwedNow' in x), 'reminderAccountsGap' in no], [false, false]);
    const yes = runData(base({ tenants: [{ id: 1, name: 'א' }, { id: 2, name: 'ב', extraAccounts: [ins(), wat({ openingDebt: 40 })] }],
      sentLog: { ['2__acc__w1_' + EM]: BIx(80) } }));
    const t2 = yes.tenants.find(x => x.id === 2);
    t.eq('member with extras: remindAcc [T1] (water paid), accOwedNow 90 (50 + carried 40)', [t2.remindAcc, t2.accOwedNow], [['T1'], 90]);
    t.eq('member without extras in the same building: no new keys', 'remindAcc' in yes.tenants.find(x => x.id === 1), false);
    t.eq('reminderAccountsGap shipped (default template)', yes.reminderAccountsGap, { covered: false, owing: 1 });
  }

  // ── ז6-A portal ──
  t.section('v2.14.79 (1ו, ז6-A) — portal: accountsView + grandTotal from the server');
  {
    const tn = { id: 30, name: 'נ', openingDebt: 100, extraAccounts: [ins({ openingDebt: 20 }), wat({ frequency: 'yearly', openingDebt: -10 }), ins({ id: 'off', label: 'כבוי', active: false, openingDebt: 999 })] };
    const OLD1 = S.crMonthAdd(MK, -2), OLD1_HEB = S.HEBREW_MONTHS[Number(OLD1.slice(5)) - 1];
    const ph = { '30__acc__i1': [
      { month: MK, paid: true, amount: 50, paidAmount: 50, type: 'bank_import' },                 // current, no sentLog → not paid
      { month: PREV, paid: true, amount: 50, paidAmount: 50, type: 'bank_import', payerName: 'כהן' }, // confirmed by sentLog → paid
      { month: OLD1, paid: true, amount: 50, type: 'manual' },                                     // no sentLog → review
      { month: PREV, type: 'wa_sent', amount: 50 }                                                  // never shown
    ] };
    const d = base({ tenants: [tn], paymentHistory: J(ph), sentLog: { ['30__acc__i1_' + PREV_HEB]: BIx(50) } });
    const before = JSON.stringify(d);
    const p = lib.loadPortalRoute(d, 30);
    t.eq('read-only: stored data untouched', JSON.stringify(d), before);
    t.eq('inactive account not shown; 2 cards', p.accountsView.map(a => a.id), ['i1', 'w1']);
    t.eq('money == extraAccountSplit (owedNow / owedCurrent / owedPrior / creditLeft)', p.accountsView.map(a => [a.owedNow, a.owedCurrent, a.owedPrior, a.creditLeft]),
      tn.extraAccounts.slice(0, 2).map(a => { const x = S.extraAccountSplit(d, tn, a, MK, EM); return [x.owedNow, x.owedCurrent, x.owedPrior, x.creditLeft]; }));
    t.eq('grandTotal == current.amountDue + Σ owedNow', p.grandTotal, Math.round((p.current.amountDue + p.accountsView.reduce((x, a) => x + a.owedNow, 0)) * 100) / 100);
    t.eq('grandTotal precondition: both parts non-zero', [p.current.amountDue > 0, p.accountsView[0].owedNow > 0], [true, true]);
    const h = p.accountsView[0].history;
    t.eq('history: wa_sent excluded, newest first', h.map(r => r.monthKey), [MK, PREV, OLD1]);
    t.eq('current month: paid only if the account sentLog says so (none → unpaid, not review)', [h[0].paid, h[0].review], [false, false]);
    t.eq('confirmed older month → ✅ paid + payer + type label', [h[1].paid, h[1].review, h[1].payerName, h[1].typeLabel], [true, false, 'כהן', 'ייבוא בנק']);
    t.eq('unconfirmed paid month → ⏳ בבירור (main parity)', [h[2].paid, h[2].review], [false, true]);
    t.eq('history capped at 12', (() => { const many = []; for (let i = 1; i <= 15; i++) many.push({ month: S.crMonthAdd(MK, -i), paid: false, amount: 50 });
      return S.portalAccountsView(base({ paymentHistory: { '30__acc__i1': many } }), { id: 30, extraAccounts: [ins()] }, MK, EM)[0].history.length; })(), 12);
    const pn = lib.loadPortalRoute(base({ tenants: [{ id: 40, name: 'ס', openingDebt: 50 }] }), 40);
    t.eq('member without extras: accountsView [] and grandTotal == amountDue', [pn.accountsView, pn.grandTotal], [[], pn.current.amountDue]);
    t.eq('old payload kept for a cached page (extraBalances present)', !!p.extraBalances && p.extraBalances.i1.owedNow === p.accountsView[0].owedNow, true);
  }
};


// ════════════════════════════════════════════════════════════════
// v2.14.80 (ה6) — billing months + bimonthly (Tal, 2026-10-25, ח1–ח7 A, ח6 B)
// ONE predicate (extraBillsInMonth) for split / report / PROTECTED close; dated schedule
// on the DEFINITION, linked members follow; legacy data resolves exactly as before.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const closeExtra = require('./test-lib').loadCloseExtra();
  const routeBody = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head);
    return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const run = (head, store, body, params, query) => {
    const code = routeBody(head); let out; const saves = [];
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves.push(Object.keys(p).sort()); Object.assign(store, J(p)); } });
    const names = Object.keys(g);
    new Function(...names, 'req', 'res', code)(...names.map(n => g[n]),
      { params: params || {}, body: body || {}, query: query || {}, user: { tenantId: 'B' } }, { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const SCH = "app.post('/api/account-templates/:id/schedule', authMiddleware, (req, res) => {";
  const SCHV = "app.get('/api/billing-schedule', authMiddleware, (req, res) => {";
  const TSAVE = "app.post('/api/account-templates', authMiddleware, (req, res) => {";
  const TGET = "app.get('/api/account-templates', authMiddleware, (req, res) => {";
  const TACC = "app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const TACCG = "app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const cfg = { amount: 300, manualMonth: 'אוקטובר' };
  const MK = S.getMonthKey(cfg), EM = 'אוקטובר';
  const N1 = S.crMonthAdd(MK, 1), N2 = S.crMonthAdd(MK, 2), N3 = S.crMonthAdd(MK, 3), P1 = S.crMonthAdd(MK, -1), P2 = S.crMonthAdd(MK, -2);
  const heb = mk => S.HEBREW_MONTHS[Number(mk.slice(5)) - 1];
  const yr = MK.slice(0, 4), m2 = n => yr + '-' + String(n).padStart(2, '0');
  // the FROZEN v2.14.79 expression (golden reference for legacy data)
  const OLD = (acc, mk) => { const mon = Number(mk.slice(5)); return !(acc.frequency === 'quarterly' && mon % 3 !== 0) && !(acc.frequency === 'yearly' && mon !== 1); };
  const fx = () => ({
    config: J(cfg),
    accountTemplates: [{ id: 'ins', label: 'ביטוח מבנה', type: 'fixed', frequency: 'monthly', amount: 100 }],
    tenants: [
      { id: 1, name: 'אור', extraAccounts: [{ id: 'a', templateId: 'ins', label: 'ביטוח מבנה', frequency: 'monthly', amount: 100, openingDebt: 0 }] },
      { id: 2, name: 'בן', extraAccounts: [{ id: 'b', templateId: 'ins', label: 'ביטוח מבנה', frequency: 'quarterly', amount: 100, openingDebt: 0 }] },   // own frequency (old modal edit)
      { id: 3, name: 'גיל', extraAccounts: [{ id: 'g', label: 'ביטוח מבנה', frequency: 'monthly', amount: 100, openingDebt: 0 }] },                       // linked by name
      { id: 4, name: 'דנה', extraAccounts: [{ id: 'w', label: 'מים', frequency: 'monthly', amount: 40, openingDebt: 0 }] }                               // unlinked
    ],
    sentLog: {}, paymentHistory: {}, closedMonths: [P2], closedMonthsExtra: [P1]
  });

  t.section('v2.14.80 (ה6) — billing months: pure helpers');
  {
    t.eq('legacy normalize: none/monthly/quarterly/yearly/unknown', [undefined, 'monthly', 'quarterly', 'yearly', 'weekly'].map(f => S.billNormalize(f)),
      [{ frequency: 'monthly', billingMonths: [1,2,3,4,5,6,7,8,9,10,11,12] }, { frequency: 'monthly', billingMonths: [1,2,3,4,5,6,7,8,9,10,11,12] },
       { frequency: 'quarterly', billingMonths: [3,6,9,12] }, { frequency: 'yearly', billingMonths: [1] }, { frequency: 'monthly', billingMonths: [1,2,3,4,5,6,7,8,9,10,11,12] }]);
    t.eq('ח3-A bimonthly default = ODD months', S.billNormalize('bimonthly').billingMonths, [1,3,5,7,9,11]);
    t.eq('a valid rotation is kept (sorted, deduped)', [S.billNormalize('quarterly', [10, 1, 7, 4, 4]).billingMonths, S.billNormalize('yearly', [4]).billingMonths, S.billNormalize('bimonthly', [12,2,4,6,8,10]).billingMonths],
      [[1,4,7,10], [4], [2,4,6,8,10,12]]);
    t.eq('an INVALID set falls back to the default (never a free set — ח2-A)', [S.billNormalize('quarterly', [1, 2]).billingMonths, S.billNormalize('yearly', [1, 7]).billingMonths, S.billNormalize('bimonthly', [1, 2]).billingMonths],
      [[3,6,9,12], [1], [1,3,5,7,9,11]]);
    t.eq('billMatchRotation: quarterly 1/4/7/10 ok, 1/2 → null, yearly 4 ok', [!!S.billMatchRotation('quarterly', [1,4,7,10]), S.billMatchRotation('quarterly', [1,2]), S.billMatchRotation('yearly', [4])], [true, null, [4]]);
    t.eq('rotation counts: bimonthly 2, quarterly 3, yearly 12', ['bimonthly', 'quarterly', 'yearly'].map(f => S.billRotations(f).length), [2, 3, 12]);
    // GOLDEN — legacy accounts: the new predicate == the frozen v2.14.79 expression, 5 frequencies × 24 months
    let diff = 0;
    ['monthly', undefined, 'quarterly', 'yearly', 'weird'].forEach(f => { for (let i = 0; i < 24; i++) { const mk = S.crMonthAdd('2026-01', i);
      if (S.extraBillsInMonth({}, { id: 'x', label: 'Q', frequency: f }, mk) !== OLD({ frequency: f }, mk)) diff++; } });
    t.eq('GOLDEN: legacy data bills EXACTLY as v2.14.79 (120 cases)', diff, 0);
    const bi = { id: 'x', label: 'Q', frequency: 'bimonthly' };
    t.eq('bimonthly odd: Jan/Mar/Sep bill, Feb/Aug do not', ['01', '02', '03', '08', '09'].map(m => S.extraBillsInMonth({}, bi, yr + '-' + m)), [true, false, true, false, true]);
    t.eq('bimonthly even rotation', ['01', '02'].map(m => S.extraBillsInMonth({}, Object.assign({}, bi, { billingMonths: [2,4,6,8,10,12] }), yr + '-' + m)), [false, true]);
    t.eq('quarterly rotation 1/4/7/10', [1, 3, 4, 7].map(n => S.extraBillsInMonth({}, { id: 'x', frequency: 'quarterly', billingMonths: [1,4,7,10] }, m2(n))), [true, false, true, true]);
    t.eq('yearly in April (insurance renewing in April)', [1, 4].map(n => S.extraBillsInMonth({}, { id: 'x', frequency: 'yearly', billingMonths: [4] }, m2(n))), [false, true]);
    // schedule resolution: personal › definition › own fields
    const tpl = { id: 'T', label: 'D', frequency: 'monthly', billingSchedule: [{ from: '2000-01', frequency: 'monthly', billingMonths: [1,2,3,4,5,6,7,8,9,10,11,12] }, { from: '2027-01', frequency: 'bimonthly', billingMonths: [2,4,6,8,10,12] }] };
    const d = { accountTemplates: [tpl] };
    const fol = { id: 'f', templateId: 'T', label: 'D', frequency: 'quarterly' };   // own field ignored once the definition is dated
    t.eq('linked member FOLLOWS the dated definition (Dec monthly, Jan 2027 not billed, Feb billed)', ['2026-11', '2027-01', '2027-02'].map(m => S.extraBillsInMonth(d, fol, m)), [true, false, true]);
    t.eq('source: definition', S.extraScheduleAt(d, fol, '2027-02').source, 'definition');
    const per = { id: 'p', templateId: 'T', label: 'D', billingSchedule: [{ from: '2000-01', frequency: 'yearly', billingMonths: [4] }, { from: '2027-03', follow: true }] };
    t.eq('personal yearly-April, then back to the definition from 03/2027', ['2026-04', '2026-05', '2027-03', '2027-04'].map(m => S.extraBillsInMonth(d, per, m)), [true, false, false, true]);
    t.eq('sources: personal → definition', [S.extraScheduleAt(d, per, '2026-04').source, S.extraScheduleAt(d, per, '2027-04').source], ['personal', 'definition']);
    t.eq('an UNLINKED account (other name) ignores the definition', S.extraScheduleAt(d, { id: 'u', label: 'אחר', frequency: 'quarterly' }, '2027-02').source, 'fixed');
    t.eq('next billing month', [S.extraNextBillingMonth({}, bi, '2026-10'), S.extraNextBillingMonth({}, { id: 'y', frequency: 'yearly', billingMonths: [4] }, '2026-10'), S.extraNextBillingMonth({}, { id: 'm' }, '2026-10')], ['2026-11', '2027-04', '2026-11']);
    t.eq('labels', [S.billMonthsLabel(S.billNormalize('monthly')), S.billMonthsLabel(S.billNormalize('quarterly'))], ['כל חודש', 'מרץ · יוני · ספטמבר · דצמבר']);
    const base = [{ from: '2000-01', frequency: 'monthly', billingMonths: [1,2,3,4,5,6,7,8,9,10,11,12] }, { from: '2027-05', frequency: 'yearly', billingMonths: [5] }];
    t.eq('billScheduleFrom: an earlier change REPLACES the planned one after it', S.billScheduleFrom(base, { frequency: 'bimonthly' }, '2027-02').map(e => [e.from, e.frequency]), [['2000-01', 'monthly'], ['2027-02', 'bimonthly']]);
    t.eq('billScheduleFrom: a change equal to the one in force is not added', S.billScheduleFrom(base, { frequency: 'monthly' }, '2027-02').length, 1);
  }

  t.section('v2.14.80 (ה6) — the PROTECTED close reads the billing months (REAL closeExtraAccountsUnpaid)');
  {
    const mk1 = (acc, ph) => ({ config: J(cfg), accountTemplates: [], paymentHistory: ph || {}, sentLog: {} });
    const runClose = (acc, prevKey, ph) => { const d = mk1(acc, ph); const tn = { id: 9, extraAccounts: [acc] }; const n = closeExtra(d, tn, prevKey); return { od: acc.openingDebt, n, d }; };
    t.eq('bimonthly odd: Feb closes with NO charge, Mar accrues 200', [runClose({ id: 'b', amount: 200, frequency: 'bimonthly', openingDebt: 0 }, m2(2)).od, runClose({ id: 'b', amount: 200, frequency: 'bimonthly', openingDebt: 0 }, m2(3)).od], [0, 200]);
    t.eq('bimonthly even: Feb accrues, Mar does not', [runClose({ id: 'b', amount: 200, frequency: 'bimonthly', billingMonths: [2,4,6,8,10,12], openingDebt: 0 }, m2(2)).od, runClose({ id: 'b', amount: 200, frequency: 'bimonthly', billingMonths: [2,4,6,8,10,12], openingDebt: 0 }, m2(3)).od], [200, 0]);
    t.eq('yearly April: January no charge (was: charged under legacy yearly), April accrues', [runClose({ id: 'y', amount: 600, frequency: 'yearly', billingMonths: [4], openingDebt: 0 }, m2(1)).od, runClose({ id: 'y', amount: 600, frequency: 'yearly', billingMonths: [4], openingDebt: 0 }, m2(4)).od], [0, 600]);
    const paidMar = { '9__acc__y': [{ month: m2(3), paid: true, amount: 0, paidAmount: 600, type: 'bank' }] };
    t.eq('yearly April paid in March (not a billing month) → credit 600 (ד3-A kept)', runClose({ id: 'y', amount: 600, frequency: 'yearly', billingMonths: [4], openingDebt: 0 }, m2(3), paidMar).od, -600);
    t.eq('legacy quarterly unchanged: Feb no charge, Mar 300', [runClose({ id: 'q', amount: 300, frequency: 'quarterly', openingDebt: 0 }, m2(2)).od, runClose({ id: 'q', amount: 300, frequency: 'quarterly', openingDebt: 0 }, m2(3)).od], [0, 300]);
    // a dated definition: monthly until 12/2026, quarterly 1/4/7/10 from 01/2027
    const tplD = { id: 'T', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 100,
      billingSchedule: [{ from: '2000-01', frequency: 'monthly', billingMonths: [1,2,3,4,5,6,7,8,9,10,11,12] }, { from: '2027-01', frequency: 'quarterly', billingMonths: [1,4,7,10] }] };
    const dd = () => ({ config: J(cfg), accountTemplates: [tplD], paymentHistory: {}, sentLog: {} });
    const c1 = dd(), a1 = { id: 'k', templateId: 'T', label: 'ביטוח', amount: 100, openingDebt: 0 }; closeExtra(c1, { id: 9, extraAccounts: [a1] }, '2026-12');
    const c2 = dd(), a2 = { id: 'k', templateId: 'T', label: 'ביטוח', amount: 100, openingDebt: 0 }; closeExtra(c2, { id: 9, extraAccounts: [a2] }, '2027-02');
    const c3 = dd(), a3 = { id: 'k', templateId: 'T', label: 'ביטוח', amount: 100, openingDebt: 0 }; closeExtra(c3, { id: 9, extraAccounts: [a3] }, '2027-04');
    t.eq('dated definition: Dec 2026 (monthly) accrues, Feb 2027 not, Apr 2027 accrues', [a1.openingDebt, a2.openingDebt, a3.openingDebt], [100, 0, 100]);
  }

  t.section('v2.14.80 (ה6) — split + report consume the same predicate');
  {
    const mkd = acc => ({ config: J(cfg), accountTemplates: [], tenants: [{ id: 5, name: 'ה', extraAccounts: [acc] }], paymentHistory: {}, sentLog: {}, closedMonths: ['2026-01'], closedMonthsExtra: [] });
    const accOn = { id: 'b', label: 'חשמל', amount: 200, frequency: 'bimonthly', billingMonths: Number(MK.slice(5)) % 2 ? [1,3,5,7,9,11] : [2,4,6,8,10,12] };
    const accOff = Object.assign({}, accOn, { billingMonths: Number(MK.slice(5)) % 2 ? [2,4,6,8,10,12] : [1,3,5,7,9,11] });
    const sOn = S.extraAccountSplit(mkd(accOn), { id: 5 }, accOn, MK, EM), sOff = S.extraAccountSplit(mkd(accOff), { id: 5 }, accOff, MK, EM);
    t.eq('split: billing month → charge 200 unpaid; off month → notBilling 0', [sOn.charge, sOn.status, sOff.charge, sOff.status], [200, 'unpaid', 0, 'notBilling']);
    const R = (d, from, to) => S.buildCollectionReport(d, { from, to, mkNow: MK, emNow: EM });
    const accY = { id: 'y', label: 'ביטוח', amount: 600, frequency: 'yearly', billingMonths: [4] };
    const r = R(mkd(accY), m2(1), m2(6));
    t.eq('report: yearly April billed once (600) in Jan–Jun', r.accounts.find(a => a.key === 'x:ביטוח').charged, 600);
    const r2 = R(mkd(accY), m2(1), m2(3));
    t.eq('report: yearly April — nothing billed Jan–Mar (legacy yearly would bill January)', (r2.accounts.find(a => a.key === 'x:ביטוח') || { charged: 0 }).charged, 0);
    const accB = { id: 'b', label: 'חשמל', amount: 200, frequency: 'bimonthly' };
    t.eq('report: bimonthly 200 over Jan–Jun = 3 billings (600), not 6', R(mkd(accB), m2(1), m2(6)).accounts.find(a => a.key === 'x:חשמל').charged, 600);
  }

  t.section('v2.14.80 (ה6, ח4-A) — a dated change never rewrites the report\'s past');
  {
    const st = fx();
    st.closedMonthsExtra = [P2, P1]; st.closedMonths = [S.crMonthAdd(MK, -6)];
    const R = d => S.buildCollectionReport(d, { from: S.crMonthAdd(MK, -5), to: P1, mkNow: MK, emNow: EM }).accounts.find(a => a.key === 'x:ביטוח מבנה'); const RC = d => (R(d) || { charged: 0 }).charged;
    const before = RC(st);
    t.eq('precondition: the past was charged', before > 0, true);
    const c = run(SCH, st, { op: 'set', frequency: 'yearly', billingMonths: [Number(N1.slice(5))], fromMonth: N1, dryRun: false }, { id: 'ins' });
    t.eq('commit ok', c.out.ok && c.out.changed, true);
    t.eq('past report identical after the change (dated)', RC(st), before);
    const st2 = fx(); st2.closedMonthsExtra = [P2, P1]; st2.closedMonths = [S.crMonthAdd(MK, -6)];
    const before2 = RC(st2); st2.accountTemplates[0].frequency = 'yearly'; st2.tenants.forEach(t0 => (t0.extraAccounts || []).forEach(a => { if (a.label === 'ביטוח מבנה') a.frequency = 'yearly'; }));
    t.eq('WHY: an undated in-place edit WOULD rewrite the past (reference)', RC(st2) !== before2, true);
  }

  t.section('v2.14.80 (ה6) — 📆 schedule route (REAL code)');
  {
    const st = fx(); const before = JSON.stringify(st);
    const dry = run(SCH, st, { op: 'set', frequency: 'bimonthly', fromMonth: N1 }, { id: 'ins' });
    t.eq('dryRun is the DEFAULT → nothing saved', [dry.out.ok, dry.out.dryRun, dry.saves.length, JSON.stringify(st) === before], [true, true, 0, true]);
    t.eq('plan: follow אור + גיל (name link); בן has his own frequency → personal', [dry.out.follow.map(x => x.name), dry.out.personal.map(x => x.name), dry.out.seedPersonal], [['אור', 'גיל'], ['בן'], ['2']]);
    t.eq('plan labels: monthly → bimonthly odd (default)', [dry.out.oldFrequency, dry.out.frequency, dry.out.billingMonths], ['monthly', 'bimonthly', [1,3,5,7,9,11]]);
    const com = run(SCH, st, { op: 'set', frequency: 'bimonthly', fromMonth: N1, dryRun: false }, { id: 'ins' });
    t.eq('commit writes accountTemplates + tenants only', [com.out.changed, com.out.members, com.saves], [true, 2, [['accountTemplates', 'tenants']]]);
    const tp = st.accountTemplates[0];
    t.eq('definition seeded from 2000 + the change', tp.billingSchedule.map(e => [e.from, e.frequency]), [['2000-01', 'monthly'], [N1, 'bimonthly']]);
    t.eq('mirror = the ACTIVE month (still monthly)', tp.frequency, 'monthly');
    const acc = id => st.tenants.find(x => x.id === id).extraAccounts[0];
    t.eq('בן frozen as personal (quarterly from 2000)', acc(2).billingSchedule, [{ from: '2000-01', frequency: 'quarterly', billingMonths: [3,6,9,12] }]);
    t.eq('גיל gets templateId stamped', acc(3).templateId, 'ins');
    t.eq('members follow from N1', [N1, N2].map(m => S.extraBillsInMonth(st, acc(1), m)), [Number(N1.slice(5)) % 2 === 1, Number(N2.slice(5)) % 2 === 1]);
    t.eq('unlinked דנה untouched', st.tenants[3].extraAccounts[0], { id: 'w', label: 'מים', frequency: 'monthly', amount: 40, openingDebt: 0 });
    const again = run(SCH, st, { op: 'set', frequency: 'bimonthly', fromMonth: N1, dryRun: false }, { id: 'ins' });
    t.eq('same change again → noop, nothing saved (idempotent)', [again.out.changed, again.saves.length], [false, 0]);
    // include personal
    const inc = run(SCH, st, { op: 'set', frequency: 'quarterly', billingMonths: [1,4,7,10], fromMonth: N2, includePersonal: true, dryRun: false }, { id: 'ins' });
    t.eq('includePersonal: בן follows from N2, keeps quarterly before', [inc.out.ok, acc(2).billingSchedule.map(e => e.follow === true ? 'follow' : e.frequency)], [true, ['quarterly', 'follow']]);
    t.eq('בן: before N2 personal, from N2 the definition', [S.extraScheduleAt(st, acc(2), N1).source, S.extraScheduleAt(st, acc(2), N2).source], ['personal', 'definition']);
    t.eq('replaced planned change is reported', run(SCH, st, { op: 'set', frequency: 'yearly', fromMonth: N1 }, { id: 'ins' }).out.replaced.map(r => r.from), [N1, N2]);
    // view
    const v = run(SCHV, st, {}, {}, { tpl: 'ins' }).out;
    t.eq('GET view: active month + segments + cancellable', [v.ok, v.frequency, v.segments.length, v.cancelFrom, v.linked], [true, 'monthly', 3, N2, 3]);
    // cancel
    const cn = run(SCH, st, { op: 'cancel', fromMonth: N2, dryRun: false }, { id: 'ins' });
    t.eq('cancel the last planned change', [cn.out.changed, st.accountTemplates[0].billingSchedule.map(e => e.from)], [true, ['2000-01', N1]]);
    t.eq('cancel of a month without a planned change → refused', run(SCH, st, { op: 'cancel', fromMonth: N3 }, { id: 'ins' }).out.ok, false);
    // guards
    const g = b => run(SCH, fx(), b, { id: 'ins' }).out;
    t.eq('guards: past / closed / > 24 months / bad frequency / bad rotation / unknown template', [
      g({ frequency: 'yearly', fromMonth: P2 }).ok, g({ frequency: 'yearly', fromMonth: P1 }).ok, g({ frequency: 'yearly', fromMonth: S.crMonthAdd(MK, 25) }).ok,
      g({ frequency: 'weekly', fromMonth: N1 }).ok, g({ frequency: 'quarterly', billingMonths: [1, 2], fromMonth: N1 }).ok, run(SCH, fx(), { frequency: 'yearly', fromMonth: N1 }, { id: 'nope' }).out.ok], [false, false, false, false, false, false]);
    const fxF = fx(); fxF.accountTemplates[0].type = 'formula';
    t.eq('formula definition refused', run(SCH, fxF, { frequency: 'yearly', fromMonth: N1 }, { id: 'ins' }).out.ok, false);
    // paid guard (ג4-B analog)
    const pd = fx(); pd.sentLog['1__acc__a_' + EM] = manual(100);
    const offNow = (Number(MK.slice(5)) % 12) + 1;   // a yearly month that is NOT the active month → MK stops billing
    const blk = run(SCH, pd, { frequency: 'yearly', billingMonths: [offNow], fromMonth: MK }, { id: 'ins' }).out;
    t.eq('paid this month + the change stops billing the active month → refused, suggests next month', [blk.ok, blk.code, blk.paidBlocked.map(x => x.name), blk.suggest], [false, 'paidThisMonth', ['אור'], N1]);
    const okp = run(SCH, pd, { frequency: 'yearly', billingMonths: [Number(MK.slice(5))], fromMonth: MK }, { id: 'ins' }).out;
    t.eq('paid this month but the active month STAYS billed → allowed', okp.ok, true);
    t.eq('next month is always allowed', run(SCH, pd, { frequency: 'yearly', billingMonths: [offNow], fromMonth: N1 }, { id: 'ins' }).out.ok, true);
  }

  t.section('v2.14.80 (ה6) — settings save / GET (REAL code)');
  {
    const st = fx();
    const tplsGet = () => run(TGET, st, {}).out;
    const gq = tplsGet();
    t.eq('GET: billingLabel + rotations for the page', [gq.templates[0].billingLabel, gq.templates[0].schedDated, gq.billingRotations.bimonthly.length], ['כל חודש', false, 2]);
    // saving the GET payload back unchanged → stored definition unchanged (no new keys)
    const stored0 = J(st.accountTemplates);
    const sv = run(TSAVE, st, { templates: J(gq.templates) });
    t.eq('round trip GET → POST: ok, stored definition byte-identical', [sv.out.ok, JSON.stringify(st.accountTemplates) === JSON.stringify(stored0)], [true, true]);
    // locked: linked definition, frequency edit refused
    const lk = run(TSAVE, st, { templates: [(() => { const x = Object.assign(J(gq.templates[0]), { frequency: 'yearly' }); delete x.billingMonths; return x; })()] });   // = what the page sends (frequency change clears months)
    t.eq('linked definition: frequency edit refused (scheduleLocked), nothing saved', [lk.out.ok, lk.out.scheduleLocked, lk.saves.length], [false, 'ins', 0]);
    // new definitions
    const nw = run(TSAVE, st, { templates: J(gq.templates).concat([{ id: 'el', label: 'חשמל', type: 'fixed', frequency: 'bimonthly', amount: 200, billingMonths: [2,4,6,8,10,12] },
      { id: 'q', label: 'גינון', type: 'fixed', frequency: 'quarterly', amount: 90, billingMonths: [3,6,9,12] }]) });
    const byId = id => st.accountTemplates.find(x => x.id === id);
    t.eq('new bimonthly-even saved with its months; default quarterly → no field', [nw.out.ok, byId('el').billingMonths, 'billingMonths' in byId('q')], [true, [2,4,6,8,10,12], false]);
    t.eq('invalid rotation refused', run(TSAVE, st, { templates: [{ id: 'z', label: 'Z', type: 'fixed', frequency: 'quarterly', amount: 1, billingMonths: [1, 2] }] }).out.ok, false);
    t.eq('bimonthly is a valid frequency', S.tplBillingInvalid({ label: 'x', frequency: 'bimonthly' }), null);
    // dated definition: save keeps the stored schedule (never from the page)
    run(SCH, st, { op: 'set', frequency: 'bimonthly', fromMonth: N1, dryRun: false }, { id: 'ins' });
    const sched = J(st.accountTemplates.find(x => x.id === 'ins').billingSchedule);
    const g2 = tplsGet();
    const ins2 = g2.templates.find(x => x.id === 'ins');
    t.eq('GET: schedDated + nextSched', [ins2.schedDated, ins2.nextSched && ins2.nextSched.from, ins2.nextSched && ins2.nextSched.frequency], [true, N1, 'bimonthly']);
    const evil = J(g2.templates); evil.find(x => x.id === 'ins').billingSchedule = [{ from: '2000-01', frequency: 'yearly' }];
    t.eq('POST cannot overwrite the stored schedule', [run(TSAVE, st, { templates: evil }).out.ok, JSON.stringify(st.accountTemplates.find(x => x.id === 'ins').billingSchedule) === JSON.stringify(sched)], [true, true]);
    const st3 = fx(); st3.accountTemplates.push({ id: 'free', label: 'חופשי', type: 'fixed', frequency: 'monthly', amount: 10 });
    const g3 = run(TGET, st3, {}).out.templates; g3.find(x => x.id === 'free').billingSchedule = [{ from: '2000-01', frequency: 'yearly', billingMonths: [7] }];
    run(TSAVE, st3, { templates: g3 });
    t.eq('an undated definition: a schedule sent by the page is NOT stored', 'billingSchedule' in st3.accountTemplates.find(x => x.id === 'free'), false);
    t.eq('display fields not stored', ['billingLabel', 'schedDated', 'nextSched', 'linked'].some(k => k in st.accountTemplates.find(x => x.id === 'ins')), false);
  }

  t.section('v2.14.80 (ה6, ח1-A) — member accounts (REAL code)');
  {
    const st = fx();
    const g = run(TACCG, st, {}, { tenantId: '4' }).out.accounts[0];
    t.eq('GET unlinked: follows nothing, own monthly', [g.schedFollows, g.frequency, g.billingLabel, g.schedSource], [false, 'monthly', 'כל חודש', 'fixed']);
    const g1 = run(TACCG, st, {}, { tenantId: '2' }).out.accounts[0];
    t.eq('GET linked: schedFollows + next billing month', [g1.schedFollows, g1.frequency, g1.nextBilling], [true, 'quarterly', S.extraNextBillingMonth(st, st.tenants[1].extraAccounts[0], MK)]);
    // linked: an edit from the page is ignored
    run(TACC, st, { accounts: [Object.assign(J(g1), { frequency: 'yearly' })] }, { tenantId: '2' });
    t.eq('linked saved account: frequency edit ignored (follows the definition)', st.tenants[1].extraAccounts[0].frequency, 'quarterly');
    // unlinked: the edit applies, bimonthly + rotation
    run(TACC, st, { accounts: [Object.assign(J(g), { frequency: 'bimonthly', billingMonths: [2,4,6,8,10,12] })] }, { tenantId: '4' });
    t.eq('unlinked: bimonthly-even saved', [st.tenants[3].extraAccounts[0].frequency, st.tenants[3].extraAccounts[0].billingMonths], ['bimonthly', [2,4,6,8,10,12]]);
    run(TACC, st, { accounts: [Object.assign(J(g), { frequency: 'quarterly', billingMonths: [3,6,9,12] })] }, { tenantId: '4' });
    t.eq('unlinked: default rotation → no field stored', 'billingMonths' in st.tenants[3].extraAccounts[0], false);
    // a personal schedule survives a modal save
    st.tenants[1].extraAccounts[0].billingSchedule = [{ from: '2000-01', frequency: 'yearly', billingMonths: [4] }];
    run(TACC, st, { accounts: [J(run(TACCG, st, {}, { tenantId: '2' }).out.accounts[0])] }, { tenantId: '2' });
    t.eq('billingSchedule kept on save', st.tenants[1].extraAccounts[0].billingSchedule, [{ from: '2000-01', frequency: 'yearly', billingMonths: [4] }]);
    // legacy account round trip: no new keys
    const lg = fx(); const lacc0 = J(lg.tenants[3].extraAccounts[0]);
    run(TACC, lg, { accounts: [J(run(TACCG, lg, {}, { tenantId: '4' }).out.accounts[0])] }, { tenantId: '4' });
    const lacc1 = lg.tenants[3].extraAccounts[0];
    t.eq('legacy account GET → POST: no billing keys added', ['billingMonths', 'billingSchedule', 'billingLabel', 'schedFollows'].some(k => k in lacc1), false);
    t.eq('legacy account GET → POST: frequency unchanged', lacc1.frequency, lacc0.frequency);
  }

  t.section('v2.14.80 (ה6) — accFromTemplate + portal');
  {
    const tY = { id: 'y', label: 'ביטוח', type: 'fixed', frequency: 'yearly', amount: 600, billingMonths: [4] };
    const a = S.accFromTemplate(tY, { id: 1, extraAccounts: [] }, MK, {});
    t.eq('new member from a yearly-April definition → billingMonths [4]', [a.frequency, a.billingMonths], ['yearly', [4]]);
    const b = S.accFromTemplate({ id: 'q', label: 'ג', type: 'fixed', frequency: 'quarterly', amount: 90 }, { id: 1, extraAccounts: [] }, MK, {});
    t.eq('default rotation → no billingMonths field (legacy shape)', [b.frequency, 'billingMonths' in b], ['quarterly', false]);
    const off = (Number(MK.slice(5)) % 12) + 1;
    const tn = { id: 30, name: 'פ', extraAccounts: [{ id: 'y1', label: 'ביטוח', amount: 600, frequency: 'yearly', billingMonths: [off], openingDebt: 0 }] };
    const v = S.portalAccountsView({ config: J(cfg), accountTemplates: [], tenants: [tn], paymentHistory: {}, sentLog: {} }, tn, MK, EM)[0];
    t.eq('portal: notBilling + next billing month text', [v.status, v.nextBilling, v.nextBillingLabel], ['notBilling', N1, S.HEBREW_MONTHS[off - 1] + ' ' + N1.slice(0, 4)]);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.81 (ט3-A) — "🔄 אפס סימוני נשלח": only the "sent" marks of the active month
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const head = "app.post('/api/reset-sent-marks', authMiddleware, (req, res) => {";
  const body = (() => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found'); return src.slice(st + head.length, src.indexOf('\n});\n', st)); })();
  const run = (store, b) => { let out; const saves = [];
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves.push(Object.keys(p).sort()); Object.assign(store, J(p)); } });
    const names = Object.keys(g);
    new Function(...names, 'req', 'res', body)(...names.map(n => g[n]), { params: {}, body: b || {}, query: {}, user: { tenantId: 'B' } }, { json: o => { out = o; }, status() { return this; } });
    return { out, saves }; };
  const fx = () => ({
    config: { amount: 300, manualMonth: 'אוקטובר' },
    tenants: [{ id: 1, name: 'א' }, { id: 2, name: 'ב' }, { id: 3, name: 'ג' }],
    sentLog: {
      '1_אוקטובר': 'sent_2026-10-01T09:00:00.000Z',
      '2_אוקטובר': manual(300),
      '3_אוקטובר': bank(300, 'ג'),
      '1__acc__a_אוקטובר': 'sent_2026-10-01T09:00:00.000Z',
      '2__acc__b_אוקטובר': manual(50),
      '1_ספטמבר': 'sent_2026-09-01T09:00:00.000Z'
    },
    paymentHistory: { '2': [{ month: '2026-10', paid: true, amount: 300, paidAmount: 300, type: 'manual' }],
                      '2__acc__b': [{ month: '2026-10', paid: true, amount: 50, paidAmount: 50, type: 'manual' }] }
  });

  t.section('v2.14.81 (ט3-A) — reset only the "sent" marks (REAL route)');
  {
    const st = fx(); const before = JSON.stringify(st);
    const p = S.planResetSentMarks(st);
    t.eq('plan: month + the 2 "sent" keys (main + extra account), 3 payments kept', [p.month, p.remove.slice().sort(), p.keptPayments], ['אוקטובר', ['1__acc__a_אוקטובר', '1_אוקטובר'], 3]);
    const dry = run(st, {});
    t.eq('dryRun is the DEFAULT → counts only, nothing saved', [dry.out.dryRun, dry.out.count, dry.out.keptPayments, dry.saves.length, JSON.stringify(st) === before], [true, 2, 3, 0, true]);
    const com = run(st, { dryRun: false });
    t.eq('commit: 2 removed, writes sentLog ONLY', [com.out.ok, com.out.count, com.saves], [true, 2, [['sentLog']]]);
    t.eq('payments of the month KEPT (main manual + bank + extra-account manual)', [st.sentLog['2_אוקטובר'], st.sentLog['3_אוקטובר'], st.sentLog['2__acc__b_אוקטובר']], [manual(300), bank(300, 'ג'), manual(50)]);
    t.eq('the "sent" marks are gone', ['1_אוקטובר' in st.sentLog, '1__acc__a_אוקטובר' in st.sentLog], [false, false]);
    t.eq('another month untouched', st.sentLog['1_ספטמבר'], 'sent_2026-09-01T09:00:00.000Z');
    t.eq('paymentHistory untouched', JSON.stringify(st.paymentHistory), JSON.stringify(fx().paymentHistory));
    const again = run(st, { dryRun: false });
    t.eq('second run: 0, nothing saved', [again.out.count, again.saves.length], [0, 0]);
    t.eq('empty sentLog → 0', S.planResetSentMarks({ config: { manualMonth: 'אוקטובר' } }).count, 0);
  }
}


// ════════════════════════════════════════════════════════════════
// v2.14.85 (1ו2) — a SEPARATE message per account to the PAYER phone (ל1–ל10, all A)
// Pure helpers + the REAL routes (send-one / send-all / GET /api/data / account-templates /
// tenant-accounts) + the REAL doAutoSend + the REAL protected extra close.
// ════════════════════════════════════════════════════════════════
const v2_14_85_async = async () => {
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const EM = 'ספטמבר', MK = S.getMonthKey({ manualMonth: EM });
  const BI = a => 'bank_import_2026-09-03T10:00:00.000Z_' + a + '_payer_x';
  const MP = a => 'manual_paid_2026-09-03T10:00:00.000Z_amount_' + a;
  const TPL = () => [
    { id: 'T1', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50, notify: { mode: 'separate' } },
    { id: 'T2', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 80 },
    { id: 'T3', label: 'גינון', type: 'fixed', frequency: 'monthly', amount: 30, notify: { mode: 'separate' } }];
  const ins = o => Object.assign({ id: 'i1', label: 'ביטוח', amount: 50, templateId: 'T1', payer: 'tenant' }, o);
  const wat = o => Object.assign({ id: 'w1', label: 'מים', amount: 80, templateId: 'T2', payer: 'tenant' }, o);
  const gar = o => Object.assign({ id: 'g1', label: 'גינון', amount: 30, templateId: 'T3', payer: 'tenant' }, o);
  const mem = (id, o) => Object.assign({ id, name: 'חבר' + id, phone: '050111111' + id, tenant: { name: 'שוכר' + id, phone: '052222222' + id } }, o);
  const base = over => Object.assign({ config: { amount: 230, manualMonth: EM, template: 'שלום {שם}! {סכום}{חשבונות} כולל {סה"כ_כולל}' },
    closedMonths: [], closedMonthsExtra: [], paymentHistory: {}, sentLog: {},
    defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }], accountTemplates: TPL() }, over);
  const ctx = d => ({ tenantDataId: 'B', month: EM, mk: MK, amount: 230, mainTmpl: d.config.template, payerTmpl: d.config.payerTemplate });

  t.section('v2.14.85 (1ו2, ל8-A) — resolvePayerPhone never crosses owner ↔ renter');
  {
    const r = (tn, payer) => S.resolvePayerPhone(tn, { payer });
    const M = { phone: '0500000001', owner: {}, tenant: { phone: '0520000002' } };
    t.eq('THE BUG: payer owner + EMPTY owner slot + renter phone → MAIN phone (was the renter)', r(M, 'owner'), '0500000001');
    t.eq('legacy payer undefined (= owner) → MAIN phone (was the renter)', r(M, undefined), '0500000001');
    t.eq('payer renter → renter phone', r(M, 'tenant'), '0520000002');
    t.eq('payer renter, no renter phone, owner slot filled → MAIN (not the owner)', r({ phone: '0500000001', owner: { phone: '0530000003' }, tenant: {} }, 'tenant'), '0500000001');
    t.eq('payer owner, owner slot filled → owner phone', r({ phone: '0500000001', owner: { phone: ' 0530000003 ' }, tenant: { phone: '0520000002' } }, 'owner'), '0530000003');
    t.eq('no slots at all → main (trimmed)', r({ phone: ' 0500000001 ' }, 'tenant'), '0500000001');
  }

  t.section('v2.14.85 (1ו2) — waPhoneKey / accNotifySeparate / payerNameFor');
  {
    t.eq('waPhoneKey = sendWaMsg normalization (digits, 0→972)', [S.waPhoneKey('050-111 1111'), S.waPhoneKey('+972501111111'), S.waPhoneKey(''), S.waPhoneKey(null)], ['972501111111', '972501111111', '', '']);
    const d = base({});
    t.eq('linked "separate" → true; merged → false', [S.accNotifySeparate(d, ins()), S.accNotifySeparate(d, wat())], [true, false]);
    t.eq('name link (no templateId) follows the definition', S.accNotifySeparate(d, { id: 'x', label: 'ביטוח' }), true);
    t.eq('unlinked account (no definition) → merged', S.accNotifySeparate(d, { id: 'x', label: 'חניה' }), false);
    t.eq('building without notify anywhere → false', S.accNotifySeparate(base({ accountTemplates: TPL().map(x => { delete x.notify; return x; }) }), ins()), false);
    t.eq('payer name: renter slot name, else member name', [S.payerNameFor(mem(1), ins()), S.payerNameFor(mem(1, { tenant: { phone: '1' } }), ins()), S.payerNameFor(mem(1, { owner: { name: 'בעלי' } }), ins({ payer: 'owner' }))], ['שוכר1', 'חבר1', 'בעלי']);
  }

  t.section('v2.14.85 (1ו2, ל1/ל4/ל9) — memberMessageSplit');
  {
    const d = base({});
    const m1 = mem(1, { extraAccounts: [ins(), wat()] });
    const snap = JSON.stringify(m1);
    const s1 = S.memberMessageSplit(d, m1);
    t.eq('separate + renter phone ≠ main → ONE payer group (ביטוח); merged מים stays', [s1.routed, s1.groups.length, s1.groups[0].phone, s1.groups[0].name, s1.groups[0].accounts.map(a => a.id), s1.mainTenant.extraAccounts.map(a => a.id)], [true, 1, '0522222221', 'שוכר1', ['i1'], ['w1']]);
    t.eq('the member object itself is NOT changed (shallow copy)', [JSON.stringify(m1) === snap, s1.mainTenant !== m1, s1.mainTenant.id], [true, true, 1]);
    const m2 = mem(2, { tenant: { name: 'ש', phone: '0529999999' }, extraAccounts: [ins({ payer: 'owner' })] });
    const s2 = S.memberMessageSplit(d, m2);
    t.eq('payer owner + empty owner slot → main phone → NOT routed, mainTenant is the SAME object', [s2.routed, s2.mainTenant === m2], [false, true]);
    const m3 = mem(3, { phone: '050-1111113', tenant: { phone: '+972501111113' }, extraAccounts: [ins()] });
    t.eq('renter phone == main phone (other format) → stays in the main message (ה12-ב)', S.memberMessageSplit(d, m3).routed, false);
    const m4 = mem(4, { extraAccounts: [ins(), gar(), wat()] });
    const s4 = S.memberMessageSplit(d, m4);
    t.eq('two separate accounts, same payer → ONE group with both', [s4.groups.length, s4.groups[0].accounts.map(a => a.id), s4.mainTenant.extraAccounts.map(a => a.id)], [1, ['i1', 'g1'], ['w1']]);
    const m5 = mem(5, { extraAccounts: [ins(), gar({ payer: 'owner' })], owner: { name: 'ב', phone: '0533333335' } });
    t.eq('different payers → two groups (owner + renter)', S.memberMessageSplit(d, m5).groups.map(g => g.phone), ['0522222225', '0533333335']);
    t.eq('inactive separate account → not routed', S.memberMessageSplit(d, mem(6, { extraAccounts: [ins({ active: false })] })).routed, false);
    t.eq('renter with no phone → main → not routed', S.memberMessageSplit(d, mem(7, { tenant: { name: 'x' }, extraAccounts: [ins()] })).routed, false);
    t.eq('no extras → not routed', S.memberMessageSplit(d, { id: 8, phone: '1' }).routed, false);
  }

  t.section('v2.14.85 (1ו2, ל3/ל4/ל5) — composePayerMessage + planMemberMessages');
  {
    const d = base({ tenants: [] });
    const m1 = mem(1, { extraAccounts: [ins({ openingDebt: 20 }), wat()] });
    const msgs = S.planMemberMessages(d, m1, ctx(d));
    t.eq('two messages: main first (main phone), payer second (renter phone)', msgs.map(m => [m.kind, m.phone]), [['main', '0501111111'], ['payer', '0522222221']]);
    t.eq('payer message = DEFAULT template, only its account, its total',
      msgs[1].msg, 'שלום שוכר1!\nתזכורת לתשלום עבור חבר1 לחודש ספטמבר:\n• ביטוח: *50 ₪* + חוב קודם 20 ₪ = *70 ₪*\nסה"כ לתשלום לחודש ספטמבר: *70 ₪*\n\nתודה!');   // v2.14.90: new default (no unit in this fixture → {דירה} = member name)
    t.eq('payer view fields', [msgs[1].accIds, msgs[1].tplIds, msgs[1].labels, msgs[1].total, msgs[1].shouldRemind], [['i1'], ['T1'], ['ביטוח'], 70, true]);
    t.eq('MAIN message has NO ביטוח line, {סה"כ_כולל} = 230 + מים 80 only', [msgs[0].msg.includes('ביטוח'), msgs[0].msg, msgs[0].total], [false, 'שלום חבר1! 230\n• מים: *80 ₪* כולל 310', 310]);
    t.eq('main message == composeReminder over the member WITHOUT ביטוח (the composer is unchanged)',
      msgs[0].msg, S.composeReminder(d, Object.assign({}, m1, { extraAccounts: [m1.extraAccounts[1]] }), d.config.template, ctx(d)).msg);
    const g = S.memberMessageSplit(d, m1).groups[0];
    const pm = S.composePayerMessage(d, m1, g, 'היי {שם} ({שם_חבר}) {חודש}{חשבונות} = {סה"כ}/{סה"כ_כולל} {לינק_פורטל}!', ctx(d));
    t.eq('custom payer template: every placeholder; NO portal link', pm.msg, 'היי שוכר1 (חבר1) ספטמבר\n• ביטוח: *50 ₪* + חוב קודם 20 ₪ = *70 ₪* = 70/70 !');
    t.eq('empty payer template → the default', S.composePayerMessage(d, m1, g, '', ctx(d)).msg.startsWith('שלום שוכר1!'), true);
    // a building with NO separate definition: the plan is exactly today's message
    const dn = base({ accountTemplates: TPL().map(x => { delete x.notify; return x; }) });
    const pn = S.planMemberMessages(dn, m1, ctx(dn));
    t.eq('no separate definition → ONE message, byte-identical to composeReminder(member)', [pn.length, pn[0].msg === S.composeReminder(dn, m1, dn.config.template, ctx(dn)).msg, pn[0].shouldRemind === S.autoSendShouldRemind(dn, m1, MK)], [1, true, true]);
  }

  t.section('v2.14.85 (1ו2, ל5-A) — each message by its own rule');
  {
    const dec = (sl, accO) => { const d = base({ sentLog: sl || {} }); return S.planMemberMessages(d, mem(1, { extraAccounts: [ins(accO), wat()] }), ctx(d)).map(m => m.shouldRemind); };
    t.eq('main + water paid, renter owes ביטוח → main NO, payer YES (the member is not nagged)', dec({ ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80) }), [false, true]);
    t.eq('main unpaid, ביטוח paid → main YES, payer NO', dec({ ['1__acc__i1_' + EM]: BI(50) }), [true, false]);
    // v2.14.91 (Tal 12.11) — CHANGED ON PURPOSE: a main account PAID in full no longer skips the
    // member when an extra account in the main message is still owed this month (was the tracked
    // 2.14.84 rule: extras counted only in the suspended / credit-in-advance branches).
    t.eq('main paid, water unpaid (stays in main), ביטוח paid → main YES (for the water), payer NO', dec({ ['1_' + EM]: BI(230), ['1__acc__i1_' + EM]: BI(50) }), [true, false]);
    t.eq('main + water paid, ביטוח paid → nothing to send', dec({ ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80), ['1__acc__i1_' + EM]: BI(50) }), [false, false]);
    t.eq('ביטוח suspended → payer NO', dec({}, { suspended: true })[1], false);
    t.eq('ביטוח month paid, carried debt only → payer NO (carried debt alone never sends)', dec({ ['1__acc__i1_' + EM]: BI(50) }, { openingDebt: 40 })[1], false);
    t.eq('v2.14.91: the WHOLE member in case 1 (main + water paid, ביטוח owed) → YES — the cron pre-check now sees the payer message', S.autoSendShouldRemind(base({ sentLog: { ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80) } }), mem(1, { extraAccounts: [ins(), wat()] }), MK), true);
    t.eq('main SUSPENDED, water paid, ביטוח unpaid: 2.14.84 reminded the MEMBER for the renter\'s debt → now main NO, payer YES', (() => { const d = base({ sentLog: { ['1__acc__w1_' + EM]: BI(80) } }); const m = mem(1, { suspended: true, extraAccounts: [ins(), wat()] }); return [S.autoSendShouldRemind(d, m, MK), S.planMemberMessages(d, m, ctx(d)).map(x => x.shouldRemind)]; })(), [true, [false, true]]);
  }

  t.section('v2.14.85 (1ו2, ל7) — pickMemberMessages scopes');
  {
    const M = [{ kind: 'main', shouldRemind: false, total: 0, tplIds: [] }, { kind: 'payer', shouldRemind: true, total: 50, tplIds: ['T1'] }, { kind: 'payer', shouldRemind: false, total: 0, tplIds: ['T3'] }];
    // v2.14.97 (Tal 16.11) — CHANGED ON PURPOSE: was "'all' → main always + payer with a line" (ל7).
    // A main message with nothing to pay (paid / suspended ועד) is no longer sent next to a payer message.
    t.eq("'all' → main with nothing to pay is NOT sent next to a payer with a line", S.pickMemberMessages(M, 'all').map(m => m.tplIds[0] || 'main'), ['T1']);
    const M2 = [Object.assign({}, M[0], { total: 230 }), M[1], M[2]];
    t.eq("'all' → main WITH something to pay + payer with a line", S.pickMemberMessages(M2, 'all').map(m => m.tplIds[0] || 'main'), ['main', 'T1']);
    t.eq("'all' → nothing to pay anywhere → the main message (as before)", S.pickMemberMessages([M[0], M[2]], 'all').map(m => m.tplIds[0] || 'main'), ['main']);
    t.eq("'remind' → own decisions only", S.pickMemberMessages(M, 'remind').map(m => m.tplIds[0] || 'main'), ['T1']);
    t.eq("'acc' → the payer message holding X, else main", [S.pickMemberMessages(M, 'acc', 'T3')[0].tplIds[0], S.pickMemberMessages(M, 'acc', 'T2')[0].kind, S.pickMemberMessages(M, 'acc', '')[0].kind], ['T3', 'main', 'main']);
  }

  t.section('v2.14.85 (1ו2, ל6) — markPayerSent');
  {
    const d = { sentLog: { ['1__acc__g1_' + EM]: MP(10) } };
    const n = S.markPayerSent(d, { id: 1 }, ['i1', 'g1'], EM, '2026-09-05T00:00:00.000Z');
    t.eq('sent_ on the unpaid account, a PAYMENT is never overwritten', [n, d.sentLog['1__acc__i1_' + EM], d.sentLog['1__acc__g1_' + EM]], [1, 'sent_2026-09-05T00:00:00.000Z', MP(10)]);
    t.eq('no paymentHistory created', 'paymentHistory' in d, false);
    t.eq('the account split reads the mark as NOT paid', S.extraAccountSplit(base({ sentLog: { ['1__acc__i1_' + EM]: 'sent_x' } }), mem(1), ins(), MK, EM).owedCurrent, 50);
  }

  // ── REAL routes ──────────────────────────────────────────────────
  const bodyOf = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head); return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const AF = Object.getPrototypeOf(async function () {}).constructor;
  const env = (d, opts) => {
    opts = opts || {};
    const sends = [], saves = []; let portal = 0;
    const g = Object.assign({}, S, {
      loadTenantData: () => d, saveTenantData: (id, p) => { saves.push(Object.keys(p).sort()); },
      sendWaMsg: async (tid, phone, msg) => { if (opts.failPhone && phone === opts.failPhone) throw new Error('WhatsApp מנותק'); sends.push({ phone, msg }); },
      setTimeout: f => f(), getOrCreatePortalUrl: () => { portal++; return 'URL'; }, SERVER_VERSION: 'x', getLabels: () => ({}),
      loadUsers: () => [], console: { log() {}, error() {} }
    });
    const rebuild = n => { const k = Object.keys(g); g[n] = new Function(...k, lib.extractFunctions(src, [n]) + '\n; return ' + n + ';')(...k.map(x => g[x])); };
    rebuild('composeReminder'); rebuild('planMemberMessages'); rebuild('sendRoutedMember');
    return { g, sends, saves, portal: () => portal };
  };
  const runSend = async (d, id, body, opts) => {
    const E = env(d, opts); const names = Object.keys(E.g); let out;
    await new AF(...names, 'req', 'res', bodyOf("app.post('/api/send/:id', authMiddleware, async (req, res) => {"))(...names.map(n => E.g[n]),
      { params: { id: String(id) }, body: body || {}, user: { tenantId: 'B' } }, { json: o => { out = o; } });
    return { out, sends: E.sends, saves: E.saves, d };
  };

  t.section('v2.14.85 (1ו2) — REAL /api/send/:id');
  {
    const fx = (sl, accO) => base({ tenants: [mem(1, { extraAccounts: [ins(accO), wat()] }), mem(9, { extraAccounts: [wat()] })], sentLog: sl || {} });
    const a = await runSend(fx(), 1);
    t.eq('📱 שלח (all): main → main phone, payer → renter phone', a.sends.map(s => s.phone), ['0501111111', '0522222221']);
    // v2.14.97 (Tal 16.11, אילן / ארז) — ועד paid (water in the main message paid too), ביטוח owed:
    // 📱 שלח sends ONLY the payer message — no "ועד בית: 0 ₪" message, the main month is untouched.
    const z = await runSend(fx({ ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80) }), 1);
    t.eq('v2.14.97: main paid + payer owes → 📱 שלח sends ONLY the payer message; main untouched, no wa_sent',
      [z.sends.map(s => s.phone), z.out.sent, z.out.payerSent, z.d.sentLog['1_' + EM], ((z.d.paymentHistory || {})['1'] || []).length], [['0522222221'], 1, 1, BI(230), 0]);
    t.eq('response counts', [a.out.ok, a.out.sent, a.out.payerSent, a.out.failed], [true, 2, 1, 0]);
    t.eq('main: sent_ + wa_sent record (as today); account: sent_ mark, NO history key', [/^sent_/.test(a.d.sentLog['1_' + EM]), (a.d.paymentHistory['1'] || []).map(r => r.type), /^sent_/.test(a.d.sentLog['1__acc__i1_' + EM]), '1__acc__i1' in a.d.paymentHistory], [true, ['wa_sent'], true, false]);
    t.eq('the merged account (מים) gets no mark', '1__acc__w1_' + EM in a.d.sentLog, false);
    t.eq('saved once: sentLog + paymentHistory', a.saves, [['paymentHistory', 'sentLog']]);
    const r = await runSend(fx({ ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80) }), 1, { scope: 'remind' });
    t.eq("scope 'remind', member paid, renter owes → ONLY the renter", [r.sends.map(s => s.phone), r.out.sent, r.d.sentLog['1_' + EM]], [['0522222221'], 1, BI(230)]);
    const c1 = await runSend(fx(), 1, { scope: 'acc', tplId: 'T1' });
    const c2 = await runSend(fx(), 1, { scope: 'acc', tplId: 'T2' });
    t.eq("scope 'acc': ביטוח → payer message only; מים → main only", [c1.sends.map(s => s.phone), c2.sends.map(s => s.phone)], [['0522222221'], ['0501111111']]);
    const f = await runSend(fx(), 1, {}, { failPhone: '0522222221' });
    t.eq('payer send fails → main delivered, failed 1, account NOT marked', [f.out.ok, f.out.sent, f.out.failed, f.out.error, '1__acc__i1_' + EM in f.d.sentLog], [true, 1, 1, 'WhatsApp מנותק', false]);
    const ff = await runSend(fx(), 1, {}, { failPhone: '0501111111' });
    t.eq('main fails, payer delivered → ok, main NOT marked', [ff.out.ok, ff.out.sent, '1_' + EM in ff.d.sentLog, /^sent_/.test(ff.d.sentLog['1__acc__i1_' + EM])], [true, 1, false, true]);
    const p = await runSend(fx({ ['1__acc__i1_' + EM]: MP(20) }), 1);
    t.eq('partial account payment: payer message sent for the 30 left, the payment is kept', [((p.sends[1] || {}).msg || '').includes('*30 ₪*'), p.d.sentLog['1__acc__i1_' + EM]], [true, MP(20)]);
    const nr = await runSend(fx(), 9);
    t.eq('member WITHOUT a payer message: one message, today\'s exact text, response {ok, month} only',
      [nr.sends.length, (nr.sends[0] || {}).msg === S.composeReminder(nr.d, nr.d.tenants[1], nr.d.config.template, ctx(nr.d)).msg, Object.keys(nr.out).sort()], [1, true, ['month', 'ok']]);
    const nb = await runSend(base({ accountTemplates: TPL().map(x => { delete x.notify; return x; }), tenants: [mem(1, { extraAccounts: [ins(), wat()] })] }), 1, { scope: 'acc', tplId: 'T1' });
    t.eq('building without "separate": scope ignored → the full message to the main phone (as 2.14.84)', [nb.sends.length, nb.sends[0].phone, nb.sends[0].msg.includes('ביטוח')], [1, '0501111111', true]);
  }

  t.section('v2.14.85 (1ו2) — REAL /api/send-all');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, {}), mem(3, { extraAccounts: [ins({ openingDebt: 0 })], tenant: {} })],
      sentLog: { ['1__acc__i1_' + EM]: BI(50) } });
    const E = env(d); const names = Object.keys(E.g); let out;
    await new AF(...names, 'req', 'res', bodyOf("app.post('/api/send-all', authMiddleware, async (req, res) => {"))(...names.map(n => E.g[n]), { body: {}, user: { tenantId: 'B' } }, { json: o => { out = o; } });
    t.eq('member 1: ביטוח paid → no payer message (no line); everyone gets the main', E.sends.map(s => s.phone), ['0501111111', '0501111112', '0501111113']);
    t.eq('response', [out.ok, out.sent, out.payerSent], [true, 3, 0]);
    const d2 = base({ tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, {})] });
    const E2 = env(d2); const n2 = Object.keys(E2.g); let o2;
    await new AF(...n2, 'req', 'res', bodyOf("app.post('/api/send-all', authMiddleware, async (req, res) => {"))(...n2.map(n => E2.g[n]), { body: {}, user: { tenantId: 'B' } }, { json: o => { o2 = o; } });
    t.eq('member 1 owes ביטוח → main + renter; member 2 main', [E2.sends.map(s => s.phone), o2.sent, o2.payerSent], [['0501111111', '0522222221', '0501111112'], 3, 1]);
  }

  t.section('v2.14.85 (1ו2, ל5-A) — REAL doAutoSend');
  {
    const run = async d => { const E = env(d); const k = Object.keys(E.g);
      const fn = new Function(...k, lib.extractFunctions(src, ['doAutoSend']) + '\n; return doAutoSend;')(...k.map(x => E.g[x]));
      const r = await fn({ tenantId: 'B', email: 'x@y' }); return { r, sends: E.sends, d }; };
    const a = await run(base({ tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, {}), mem(3, {})],
      sentLog: { ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80), ['3_' + EM]: BI(230) } }));
    t.eq('member 1 paid, renter owes → ONLY the renter; member 2 unpaid → main; member 3 paid → nothing', a.sends.map(s => s.phone), ['0522222221', '0501111112']);
    t.eq('result + markers', [a.r.sent, a.r.failed, a.d.sentLog['1_' + EM], /^sent_/.test(a.d.sentLog['1__acc__i1_' + EM]), /^sent_/.test(a.d.sentLog['2_' + EM])], [2, 0, BI(230), true, true]);
    t.eq('lastAutoSend counts messages', a.d.config.lastAutoSend.sent, 2);
    const b = await run(base({ tenants: [mem(1, { extraAccounts: [ins(), wat()] })], sentLog: { ['1__acc__i1_' + EM]: BI(50) } }));
    t.eq('renter paid, member owes → only the main phone, ביטוח not in it', [b.sends.map(s => s.phone), b.sends[0].msg.includes('ביטוח')], [['0501111111'], false]);
  }

  t.section('v2.14.91 — reminders for an extra account still owed when the ועד is paid (REAL doAutoSend + the cron pre-check)');
  {
    const run = async d => { const E = env(d); const k = Object.keys(E.g);
      const fn = new Function(...k, lib.extractFunctions(src, ['doAutoSend']) + '\n; return doAutoSend;')(...k.map(x => E.g[x]));
      const r = await fn({ tenantId: 'B', email: 'x@y' }); return { r, sends: E.sends, d }; };
    const plain = o => base(Object.assign({ accountTemplates: TPL().map(x => { delete x.notify; return x; }) }, o));   // kibbutz-like: extras inside the main message
    const a = await run(plain({ tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, { extraAccounts: [ins(), wat()] })],
      sentLog: { ['1_' + EM]: BI(230), ['2_' + EM]: BI(230), ['2__acc__i1_' + EM]: BI(50), ['2__acc__w1_' + EM]: BI(80) } }));
    t.eq('main paid, extras owed (merged) → reminded; main + extras paid → not', [a.sends.map(s => s.phone), a.r.sent], [['0501111111'], 1]);
    t.eq('…the reminder carries the extra lines', /ביטוח/.test(a.sends[0].msg) && /מים/.test(a.sends[0].msg), true);
    t.eq('…the paid ועד keeps its payment (no sent_ over it)', a.d.sentLog['1_' + EM], BI(230));
    const pre = d => (d.tenants || []).some(t => S.autoSendShouldRemind(d, t, MK));   // = the cron pre-check line
    const allPaid = plain({ tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, {})], sentLog: { ['1_' + EM]: BI(230), ['2_' + EM]: BI(230) } });
    t.eq('cron pre-check: EVERY member paid the ועד, one still owes extras → runs (was: skipped the whole send)', pre(allPaid), true);
    const nothing = plain({ tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, {})], sentLog: { ['1_' + EM]: BI(230), ['2_' + EM]: BI(230), ['1__acc__i1_' + EM]: BI(50), ['1__acc__w1_' + EM]: BI(80) } });
    t.eq('cron pre-check: nothing owed this month → does not run', pre(nothing), false);
    const carried = plain({ tenants: [mem(1, { extraAccounts: [ins({ openingDebt: 40 }), wat()] })], sentLog: { ['1_' + EM]: BI(230), ['1__acc__i1_' + EM]: BI(50), ['1__acc__w1_' + EM]: BI(80) } });
    t.eq('carried extra debt alone (month paid) → no reminder (unchanged rule)', S.autoSendShouldRemind(carried, carried.tenants[0], MK), false);
    const susp = plain({ tenants: [mem(1, { extraAccounts: [ins({ suspended: true }), wat()] })], sentLog: { ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80) } });
    t.eq('a suspended extra account → no reminder', S.autoSendShouldRemind(susp, susp.tenants[0], MK), false);
    t.eq('the cron pre-check still asks autoSendShouldRemind for every member', /const hasUnsent = \(d\.tenants \|\| \[\]\)\.some\(t => autoSendShouldRemind\(d, t, mk\)\);/.test(src), true);
  }

  t.section('v2.14.85 (1ו2) — REAL GET /api/data');
  {
    const runData = d => { const E = env(d); const names = Object.keys(E.g); let out;
      new Function(...names, 'req', 'res', bodyOf("app.get('/api/data', authMiddleware, (req, res) => {"))(...names.map(n => E.g[n]), { query: {}, user: { tenantId: 'B' } }, { json: o => { out = o; } });
      return { out, portal: E.portal() }; };
    const d = base({ config: { amount: 230, manualMonth: EM, template: 'שלום {שם} {לינק_פורטל}{חשבונות}' },
      tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, { extraAccounts: [wat()] }), mem(3, {})], sentLog: { ['1_' + EM]: BI(230), ['1__acc__w1_' + EM]: BI(80) } });
    const { out, portal } = runData(d);
    const t1 = out.tenants.find(x => x.id === 1);
    t.eq('routed member: shouldRemind true (renter owes), mainShouldRemind false, accOwedNow = main block only (0)', [t1.shouldRemind, t1.mainShouldRemind, t1.accOwedNow], [true, false, 0]);
    t.eq('payerSplit = the server view', t1.payerSplit, [{ phone: '0522222221', name: 'שוכר1', tplIds: ['T1'], labels: ['ביטוח'], total: 50, shouldRemind: true }]);
    t.eq('v2.14.97: sendAllMain false (main paid, renter owes) — the page labels "שלח" from it', t1.sendAllMain, false);
    const d2 = base({ config: { amount: 230, manualMonth: EM, template: 'x' }, tenants: [mem(1, { extraAccounts: [ins(), wat()] })], sentLog: {} });
    t.eq('v2.14.97: main owes → sendAllMain true', runData(d2).out.tenants[0].sendAllMain, true);
    t.eq('other members: no payerSplit / mainShouldRemind / sendAllMain keys', out.tenants.filter(x => x.id !== 1).some(x => 'payerSplit' in x || 'mainShouldRemind' in x || 'sendAllMain' in x), false);
    t.eq('the 2.5s poll never creates a portal link', portal, 0);
    t.eq('reminderAccountsGap counts the MAIN message only (member 1 owes only via the renter)', out.reminderAccountsGap, { covered: true, owing: 1 });
    const dn = base({ accountTemplates: TPL().map(x => { delete x.notify; return x; }), tenants: [mem(1, { extraAccounts: [ins(), wat()] })] });
    t.eq('building without "separate": no new keys at all', 'payerSplit' in runData(dn).out.tenants[0], false);
  }

  t.section('v2.14.85 (1ו2, ל2-A) — REAL POST /api/account-templates stores only {mode:"separate"}');
  {
    const d = base({ tenants: [] });
    const E = env(d); E.g.saveTenantData = (id, p) => Object.assign(d, J(p)); const names = Object.keys(E.g); let out;
    const tp = [{ id: 'T1', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50, notify: { mode: 'separate', template: 'x', hack: 1 } },
                { id: 'T2', label: 'מים', type: 'fixed', frequency: 'monthly', amount: 80, notify: { mode: 'merged' } },
                { id: 'T3', label: 'גינון', type: 'fixed', frequency: 'monthly', amount: 30 }];
    new Function(...names, 'req', 'res', bodyOf("app.post('/api/account-templates', authMiddleware, (req, res) => {"))(...names.map(n => E.g[n]), { body: { templates: tp }, user: { tenantId: 'B' } }, { json: o => { out = o; } });
    t.eq('saved: separate kept clean, merged/absent → no notify key', [out.ok, d.accountTemplates.map(x => x.notify === undefined ? '-' : JSON.stringify(x.notify))], [true, ['{"mode":"separate"}', '-', '-']]);
  }

  t.section('v2.14.85 (1ו2) — 💳 GET /api/tenant-accounts: where the reminder goes (display)');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [ins(), wat()] }), mem(2, { tenant: {}, extraAccounts: [ins()] })] });
    const run = id => { const E = env(d); const names = Object.keys(E.g); let out;
      new Function(...names, 'req', 'res', bodyOf("app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {"))(...names.map(n => E.g[n]), { params: { tenantId: String(id) }, user: { tenantId: 'B' } }, { json: o => { out = o; } }); return out; };
    const a = run(1);
    t.eq('separate → "הודעה נפרדת לטלפון … (שוכר1)"; merged → no notifyTo', [a.accounts[0].notifyTo, 'notifyTo' in a.accounts[1]], ['📨 הודעה נפרדת לטלפון 0522222221 (שוכר1)', false]);
    t.eq('separate but no renter phone → in the main message', run(2).accounts[0].notifyTo, '📨 בהודעה הראשית (טלפון המשלם = הטלפון הראשי)');
    t.eq('POST /api/tenant-accounts field list does not carry notifyTo (display only)', /notifyTo/.test(bodyOf("app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {")), false);
  }

  t.section('v2.14.85 (1ו2, ל6) — the PROTECTED close is not affected by a payer send');
  {
    const closeExtraAccountsUnpaid = lib.loadCloseExtra();
    const mk = () => base({ tenants: [mem(1, { extraAccounts: [ins(), wat()] })] });
    const sent = (await runSend(mk(), 1)).d, clean = mk();
    const PK = MK;
    closeExtraAccountsUnpaid(sent, sent.tenants[0], PK); closeExtraAccountsUnpaid(clean, clean.tenants[0], PK);
    t.eq('close after a payer send == close without it (openingDebt + account history)', [sent.tenants[0].extraAccounts.map(a => a.openingDebt), JSON.stringify(sent.paymentHistory['1__acc__i1'] || [])],
      [clean.tenants[0].extraAccounts.map(a => a.openingDebt), JSON.stringify(clean.paymentHistory['1__acc__i1'] || [])]);
  }
};


// ════════════════════════════════════════════════════════════════
// v2.14.86 (P1) — PROJECT ACCOUNTS: a one-time collection in installments
// (spec v2.4 "עדכון 9.11.2026 (ג)", ק1–ק11 + Tal 10.11.2026). REAL helpers, REAL routes,
// REAL protected close. Money paths see an ordinary fixed account with personal intervals.
// ════════════════════════════════════════════════════════════════
const v2_14_86_async = async () => {
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const closeExtraAccountsUnpaid = lib.loadCloseExtra();
  const HM = S.HEBREW_MONTHS;
  const EM = 'מרץ', MK = S.getMonthKey({ manualMonth: EM });
  const M = n => S.crMonthAdd(MK, n);
  const heb = mk => HM[Number(String(mk).slice(5)) - 1];
  const MP = a => 'manual_paid_2026-03-03T10:00:00.000Z_amount_' + a;
  const PT = o => Object.assign({ id: 'P', label: 'שיפוץ', type: 'fixed', frequency: 'monthly', amount: 0, notify: { mode: 'separate' },
    project: { defaultInstallments: 3, defaultTotal: 2250 } }, o);
  const INS = { id: 'T1', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50 };
  const mem = (id, o) => Object.assign({ id, name: 'דייר' + id, aptNumber: String(id), phone: '050111111' + id }, o);
  const base = over => Object.assign({ config: { amount: 230, manualMonth: EM, template: 'שלום {שם}! {סכום}{חשבונות}' },
    closedMonths: [], closedMonthsExtra: [], paymentHistory: {}, sentLog: {},
    defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }], accountTemplates: [PT()] }, over);
  const projAcc = (tot, n, start, o) => Object.assign({ id: 'pa', templateId: 'P', label: 'שיפוץ', type: 'fixed', frequency: 'monthly', amount: 0, openingDebt: 0,
    payer: 'owner', active: true, amountTariffs: S.projectIntervals(start, tot, n), project: { total: tot, installments: n, startMonth: start } }, o);
  const setMonth = (d, mk) => { d.config.manualMonth = heb(mk); };
  const pay = (d, tid, accId, mk, amount, charge) => {
    d.sentLog[tid + '__acc__' + accId + '_' + heb(mk)] = MP(amount);
    (d.paymentHistory[tid + '__acc__' + accId] = d.paymentHistory[tid + '__acc__' + accId] || []).push({ month: mk, paid: true, amount: charge, paidAmount: amount, type: 'manual' });
  };

  t.section('v2.14.86 (P1, ק1) — installments: rounded DOWN, the remainder in the last');
  {
    t.eq('2250 / 3 = 750 × 3', S.projectSplitTotal(2250, 3), { base: 750, last: 750 });
    t.eq('2250 / 7 = 321 × 6 + 324', S.projectSplitTotal(2250, 7), { base: 321, last: 324 });
    t.eq('1000.5 / 3 = 333, 333, 334.5', S.projectSplitTotal(1000.5, 3), { base: 333, last: 334.5 });
    const iv = S.projectIntervals(M(1), 2250, 7);
    t.eq('intervals: 0 until the start · 321 · last 324 · 0 open-ended', iv.map(x => [x.rate, x.startDate, x.endDate]),
      [[0, '2000-01-01', M(1) + '-01'], [321, M(1) + '-01', M(7) + '-01'], [324, M(7) + '-01', M(8) + '-01'], [0, M(8) + '-01', null]]);
    const acc = { amountTariffs: iv };
    const amts = []; for (let i = 0; i <= 9; i++) amts.push(S.extraAmountForMonth({ accountTemplates: [] }, acc, M(i)));
    t.eq('extraAmountForMonth month by month (the SAME resolver every money path uses)', amts, [0, 321, 321, 321, 321, 321, 321, 324, 0, 0]);
    t.eq('Σ charges = total', amts.reduce((a, b) => a + b, 0), 2250);
    t.eq('one installment → the whole total in one month', S.projectSegments(M(0), 500, 1).map(x => x.rate), [500, 0]);
    t.eq('projectEndMonth = last charged month', S.projectEndMonth(iv), M(7));
    t.eq('schedule text (server)', S.projectScheduleText({ accountTemplates: [] }, acc, M(1)), '₪321 × 6 (' + S.extraFmtMonth(M(1)) + '–' + S.extraFmtMonth(M(6)) + ') · ₪324 (' + S.extraFmtMonth(M(7)) + ')');
  }

  t.section('v2.14.86 (P1) — projectValidate / projectSanitize (≤ 24, active or future month)');
  {
    const d = base({ tenants: [] });
    t.eq('ok', S.projectValidate(d, 2250, 3, MK).ok, true);
    t.eq('25 installments → refused', S.projectValidate(d, 2250, 25, MK).error, 'מספר תשלומים: 1 עד 24');
    t.eq('24 installments → ok', S.projectValidate(d, 2400, 24, MK).ok, true);
    t.eq('0 / text total → refused', [S.projectValidate(d, 0, 3, MK).ok, S.projectValidate(d, 'x', 3, MK).ok], [false, false]);
    t.eq('past month → refused (the past never changes)', S.projectValidate(d, 2250, 3, M(-1)).ok, false);
    t.eq('total smaller than the number of installments → refused', S.projectValidate(d, 2, 3, MK).error, 'הסך קטן ממספר התשלומים — בחרו פחות תשלומים');
    t.eq('sanitize: bad fields dropped, installments default 3', S.projectSanitize({ startMonth: '2026-13', defaultInstallments: 99, defaultTotal: -5, noteKeyword: '  שיפוץ  ', x: 1 }), { defaultInstallments: 3, noteKeyword: 'שיפוץ' });
  }

  t.section('v2.14.86 (P1) — 👥 החל על דיירים: plan / commit (definitions only)');
  {
    const d = base({ tenants: [mem(1), mem(2, { suspended: true }), mem(3), mem(4, { extraAccounts: [{ id: 'x', label: 'שיפוץ', amount: 10 }] })],
      sentLog: { ['1_' + EM]: MP(230) }, paymentHistory: { '1': [{ month: MK, paid: true, amount: 230 }] } });
    d.accountTemplates[0].templateIdLinkFix = undefined;
    const before = J(d);
    const p = S.planProjectApply(d, 'P', { rows: { '3': { total: 1000, installments: 4, startMonth: M(2) } } });
    t.eq('defaults: suspended member not included; the rest included', p.rows.map(r => [r.name, r.include]), [['דייר1', true], ['דייר2', false], ['דייר3', true]]);
    t.eq('same-name unlinked account → linked by name → already (never a twin)', p.already.map(a => a.name), ['דייר4']);
    t.eq('row 1: defaults 2250 / 3 from the active month', [p.rows[0].total, p.rows[0].installments, p.rows[0].startMonth, p.rows[0].base, p.rows[0].last], [2250, 3, MK, 750, 750]);
    t.eq('row 3: own values', [p.rows[2].total, p.rows[2].installments, p.rows[2].startMonth, p.rows[2].scheduleText], [1000, 4, M(2), '₪250 × 4 (' + S.extraFmtMonth(M(2)) + '–' + S.extraFmtMonth(M(5)) + ')']);
    t.eq('summary', [p.add, p.sumTotal, p.errors], [2, 3250, 0]);
    t.eq('the plan writes nothing', JSON.stringify(d), JSON.stringify(before));
    const bad = S.planProjectApply(d, 'P', { rows: { '1': { installments: 30 } } });
    t.eq('a bad row → error on the row, counted', [bad.rows[0].error, bad.errors, bad.add], ['מספר תשלומים: 1 עד 24', 1, 1]);
    const c = S.commitProjectApply(d, p);
    t.eq('commit: 2 added', c.added, 2);
    const a1 = d.tenants[0].extraAccounts[0];
    t.eq('account: linked, monthly, owner, active, opening 0, project block', [a1.templateId, a1.frequency, a1.payer, a1.active, a1.openingDebt, a1.project], ['P', 'monthly', 'owner', true, 0, { total: 2250, installments: 3, startMonth: MK }]);
    t.eq('amount mirror = the active month installment', a1.amount, 750);
    t.eq('suspended member untouched', d.tenants[1].extraAccounts, undefined);
    t.eq('sentLog / paymentHistory / main openingDebt byte-identical', JSON.stringify([d.sentLog, d.paymentHistory, d.tenants.map(x => x.openingDebt)]), JSON.stringify([before.sentLog, before.paymentHistory, before.tenants.map(x => x.openingDebt)]));
    t.eq('idempotent: commit again → 0 added', S.commitProjectApply(d, p).added, 0);
    t.eq('split of the active month: 750 unpaid', (() => { const s = S.extraAccountSplit(d, d.tenants[0], a1, MK, EM); return [s.charge, s.status]; })(), [750, 'unpaid']);
    t.eq('a project that starts later: no charge now', S.extraAccountSplit(d, d.tenants[2], d.tenants[2].extraAccounts[0], MK, EM).charge, 0);
    t.eq('not a project definition → refused', S.planProjectApply(base({ accountTemplates: [INS], tenants: [] }), 'T1', {}).ok, false);
  }

  t.section('v2.14.86 (P1, Tal 10.11) — a payment ≠ plan carries to the next installment (REAL protected close)');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    const tn = d.tenants[0], acc = tn.extraAccounts[0];
    let v = S.projectMemberView(d, tn, acc, MK, EM);
    t.eq('start: active, 0 of 2250, 3 left', [v.status, v.paid, v.remaining, v.left, v.progressText], ['active', 0, 2250, 3, 'שולם ₪0 מתוך ₪2250 · נותרו 3 תשלומים']);
    pay(d, 1, 'pa', MK, 1000, 750);
    v = S.projectMemberView(d, tn, acc, MK, EM);
    t.eq('paid 1000 in month 1 (open) → paid 1000, remaining 1250, 2 left', [v.paid, v.remaining, v.left], [1000, 1250, 2]);
    closeExtraAccountsUnpaid(d, tn, MK); setMonth(d, M(1));
    t.eq('close: the 250 overpay banked as the account credit', acc.openingDebt, -250);
    let sp = S.extraAccountSplit(d, tn, acc, M(1), heb(M(1)));
    t.eq('month 2: due 750 − 250 = 500', sp.owedCurrent, 500);
    pay(d, 1, 'pa', M(1), 300, 750);
    closeExtraAccountsUnpaid(d, tn, M(1)); setMonth(d, M(2));
    sp = S.extraAccountSplit(d, tn, acc, M(2), heb(M(2)));
    t.eq('paid 300 in month 2 → month 3 due 750 + 200 carried = 950', [sp.owedCurrent, sp.owedPrior, sp.owedNow], [750, 200, 950]);
    v = S.projectMemberView(d, tn, acc, M(2), heb(M(2)));
    t.eq('month 3 view: paid 1300, remaining 950, behind', [v.paid, v.remaining, v.left, v.status, v.behind], [1300, 950, 1, 'active', true]);
    pay(d, 1, 'pa', M(2), 950, 750);
    v = S.projectMemberView(d, tn, acc, M(2), heb(M(2)));
    t.eq('paid 950 → הושלם (remaining 0)', [v.status, v.paid, v.remaining], ['done', 2250, 0]);
    closeExtraAccountsUnpaid(d, tn, M(2)); setMonth(d, M(3));
    v = S.projectMemberView(d, tn, acc, M(3), heb(M(3)));
    t.eq('after the end, closed: still done, no charge', [v.status, acc.openingDebt, S.extraAccountSplit(d, tn, acc, M(3), heb(M(3))).charge], ['done', 0, 0]);
    t.eq('projectHidden → true', S.projectHidden(d, tn, acc, M(3), heb(M(3))), true);
  }

  t.section('v2.14.86 (P1, ק6) — חוב שנותר (alert) · זכות להעברה');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    const tn = d.tenants[0], acc = tn.extraAccounts[0];
    pay(d, 1, 'pa', MK, 750, 750); closeExtraAccountsUnpaid(d, tn, MK);
    closeExtraAccountsUnpaid(d, tn, M(1)); setMonth(d, M(2));
    const v = S.projectMemberView(d, tn, acc, M(2), heb(M(2)));
    t.eq('schedule ended, 750 unpaid → חוב שנותר + alert, reminders continue', [v.status, v.statusLabel, v.alert, v.remaining, v.owedNow], ['debt', 'חוב שנותר', true, 750, 750]);
    t.eq('the payer decision still sends (owed this month? no — carried only)', S.tenantOwesActiveExtra(d, tn, heb(M(2))), false);
    const d2 = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    pay(d2, 1, 'pa', MK, 1700, 750);
    const v2 = S.projectMemberView(d2, d2.tenants[0], d2.tenants[0].extraAccounts[0], MK, EM);
    t.eq('paid 1700 of 1500 → זכות להעברה (remaining −200), NOT hidden', [v2.status, v2.remaining, S.projectHidden(d2, d2.tenants[0], d2.tenants[0].extraAccounts[0], MK, EM)], ['credit', -200, false]);
  }

  t.section('v2.14.108 — "פריסת תשלומים" (planText) from the ACTUAL balance; pieces add up to remaining');
  {
    const F = (m) => S.extraFmtMonth(m);
    const sumPlan = (txt) => (String(txt).match(/(פיגור )?₪(\d+(?:\.\d+)?)( × (\d+))?/g) || [])
      .reduce((s, x) => { const m = x.match(/₪(\d+(?:\.\d+)?)( × (\d+))?/); return s + parseFloat(m[1]) * (m[3] ? Number(m[3]) : 1); }, 0);
    // A — nothing paid: the original schedule, and planText = scheduleText-shaped
    let d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    let v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('A: nothing paid → ₪750 × 2', v.planText, '₪750 × 2 (' + F(MK) + '–' + F(M(1)) + ')');
    // B — active month paid → only the later month (חנה / טל case: "1250 × 2" was wrong)
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    pay(d, 1, 'pa', MK, 750, 750);
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('B: this month paid → only ₪750 (next month)', [v.planText, v.remaining], ['₪750 (' + F(M(1)) + ')', 750]);
    t.eq('B: the old scheduleText still shows the original plan (kept for other readers)', v.scheduleText, '₪750 × 2 (' + F(MK) + '–' + F(M(1)) + ')');
    // C — credit (prepaid 900) covers this month and lowers the next (חנה: 1008)
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK, { openingDebt: -900 })] })] });
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('C: credit 900 → this month covered, next ₪600', [v.planText, v.remaining], ['₪600 (' + F(M(1)) + ')', 600]);
    // D — credit bigger than the whole plan → no month, "זכות ₪100"
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK, { openingDebt: -1600 })] })] });
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('D: credit beyond the plan → "זכות ₪100", remaining −100', [v.planText, v.remaining], ['זכות ₪100', -100]);
    // E — partial this month (500 of 750) → the rest of this month + next month
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    pay(d, 1, 'pa', MK, 500, 750);
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('E: partial → ₪250 now + ₪750 next', v.planText, '₪250 (' + F(MK) + ') · ₪750 (' + F(M(1)) + ')');
    t.eq('E: pieces add up to remaining', sumPlan(v.planText), v.remaining);
    // F — schedule over, 750 unpaid → arrears only
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    pay(d, 1, 'pa', MK, 750, 750); closeExtraAccountsUnpaid(d, d.tenants[0], MK);
    closeExtraAccountsUnpaid(d, d.tenants[0], M(1)); setMonth(d, M(2));
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], M(2), heb(M(2)));
    t.eq('F: after the end → "פיגור ₪750" = remaining', [v.planText, v.remaining], ['פיגור ₪750', 750]);
    // G — no start month → '' (as scheduleText)
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK, { project: { total: 1500, installments: 2 } })] })] });
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('G: no start month → empty', v.planText, '');
    // H — the 11.12 backup: every row's plan adds up to its remaining
    const fs = require('fs'), BK = '/mnt/user-data/uploads/8388e467-vaad-backup-2026-12-11.json';
    if (fs.existsSync(BK)) {
      const real = JSON.parse(fs.readFileSync(BK, 'utf8'));
      const rv = S.projectStatusView(real, 'tpl_1794331065868');
      t.eq('H: real backup — Σ plan = remaining for all ' + rv.rows.length + ' rows', rv.rows.every(r => sumPlan(r.planText) === r.remaining), true);
      t.eq('H: חנה (1008) / תמי (1000 + 1250)', [rv.rows.find(r => r.name === 'חנה').planText, rv.rows.find(r => r.name === 'תמי').planText],
        ['₪1008 (01/2027)', '₪1000 (12/2026) · ₪1250 (01/2027)']);
    }
  }

  t.section('v2.14.86 (P1) — projectStatusView');
  {
    const d = base({ tenants: [mem(2, { extraAccounts: [projAcc(2250, 3, MK)] }), mem(1, { extraAccounts: [projAcc(900, 3, MK, { id: 'pb' })] }), mem(3)] });
    pay(d, 1, 'pb', MK, 900, 300);
    const v = S.projectStatusView(d, 'P');
    t.eq('rows sorted by unit; only members with the project', v.rows.map(r => r.unit), ['1', '2']);
    t.eq('summary: total / paid / remaining / pct / counts', [v.summary.total, v.summary.paid, v.summary.remaining, v.summary.pct, v.summary.counts], [3150, 900, 2250, 28.6, { active: 1, done: 1, debt: 0, credit: 0 }]);
    t.eq('not a project → error', S.projectStatusView(base({ accountTemplates: [INS] }), 'T1').ok, false);
    const d2 = base({ tenants: [mem(1, { extraAccounts: [{ id: 'q', templateId: 'P', label: 'שיפוץ', amount: 0, active: true }] })] });
    t.eq('a linked account without a schedule → counted as unscheduled', S.projectStatusView(d2, 'P').summary.unscheduled, 1);
  }

  t.section('v2.14.109 (E1/E2) — project ledger: dates, bank key, budget lines, expenses');
  {
    t.eq('pleDate: YYYY-MM-DD / d.m.yyyy / d/m/yy', [S.pleDate('2026-11-05'), S.pleDate('5.11.2026'), S.pleDate('05/11/26'), S.pleDate('5-1-2027')], ['2026-11-05', '2026-11-05', '2026-11-05', '2027-01-05']);
    t.eq('pleDate: not a real day / junk → null', [S.pleDate('31.02.2026'), S.pleDate('2026-13-01'), S.pleDate(''), S.pleDate('אתמול'), S.pleDate(null)], [null, null, null, null, null]);
    t.eq('bank key: date normalized, amount abs + 2 decimals, spaces folded', S.pleBankKey('15.11.2026', '-1,200', '  הום   סנטר '), 'bank|2026-11-15|1200.00|הום סנטר');
    t.eq('bank key: same row in another date format → same key', S.pleBankKey('2026-11-15', 1200, 'הום סנטר'), S.pleBankKey('15/11/26', '1200.00', 'הום סנטר'));
    t.eq('bank key: bad date / amount → empty', [S.pleBankKey('x', 1, 'a'), S.pleBankKey('1.1.2026', 'abc', 'a')], ['', '']);
    const E = { lines: [], expenses: [] };
    let s = S.pleSanitizeLines([{ label: '', contract: 5 }, { label: 'קבלן', contract: -1 }, { label: 'חשמל', contract: 100, milestones: [{ label: 'א', amount: 0 }, { label: 'ב', amount: 50, month: '2026-13' }] }], E);
    t.eq('lines: missing name / negative contract / milestone 0 / bad month → errors', [s.ok, s.errors.length], [false, 4]);
    s = S.pleSanitizeLines([{ label: ' קבלן ', supplier: 'י. שיפוצים', contract: '20,000', milestones: [{ label: '', amount: 15000, month: '2026-11' }, { label: 'סיום', amount: 8000 }] }], E);
    // v2.14.116 — changed ON PURPOSE: milestones live in the supplier schedule (an old-style array is folded in)
    t.eq('lines: clean; old-style milestones → schedule with the line\'s supplier; name given; month optional', [s.ok, s.lines[0].label, s.lines[0].contract, 'milestones' in s.lines[0], s.schedule.map(m => [m.supplier, m.label, m.amount, m.month])],
      [true, 'קבלן', 20000, false, [['י. שיפוצים', 'אבן דרך 1', 15000, '2026-11'], ['י. שיפוצים', 'סיום', 8000, null]]]);
    t.eq('schedule above the supplier\'s contracts → warning (saved)', s.warnings, ['לוח התשלומים של י. שיפוצים (₪23000) גבוה מסך החוזים שלו (₪20000)']);
    const s2 = S.pleSanitizeLines({ lines: [Object.assign({}, s.lines[0], { label: 'קבלן ראשי' }), { id: 'forged', label: 'חדש' }], schedule: [Object.assign({}, s.schedule[0]), { id: 'forged2', supplier: 'x', label: 'y', amount: 1 }] }, { lines: s.lines, schedule: s.schedule, expenses: [] });
    t.eq('lines: re-save keeps the ids of existing lines + milestones; a foreign id is replaced', [s2.lines[0].id === s.lines[0].id, s2.schedule[0].id === s.schedule[0].id, s2.lines[1].id !== 'forged', s2.schedule[1].id !== 'forged2'], [true, true, true, true]);
    t.eq('lines: more than 30 → refused', S.pleSanitizeLines(Array.from({ length: 31 }, (_, i) => ({ label: 'x' + i })), E).ok, false);
    const LG = { lines: s.lines, schedule: s.schedule, expenses: [] }, l0 = s.lines[0];
    t.eq('expense: bad date / 0 / unknown line / milestone of nothing', [S.pleSanitizeExpense({ date: 'x', amount: 1 }, LG).error, S.pleSanitizeExpense({ date: '1.1.2026', amount: 0 }, LG).ok,
      S.pleSanitizeExpense({ date: '1.1.2026', amount: 5, lineId: 'nope' }, LG).ok, S.pleSanitizeExpense({ date: '1.1.2026', amount: 5, milestoneId: 'nope' }, LG).ok], ['תאריך לא תקין', false, false, false]);
    t.eq('v2.14.116 a milestone WITHOUT a work item is fine (any milestone of the schedule); supplier from the milestone', [S.pleSanitizeExpense({ date: '1.1.2026', amount: 5, milestoneId: s.schedule[0].id }, LG).ok, S.pleSanitizeExpense({ date: '1.1.2026', amount: 5, milestoneId: s.schedule[0].id }, LG).exp.supplier], [true, 'י. שיפוצים']);
    const ex = S.pleSanitizeExpense({ date: '15.11.2026', amount: '15,000', lineId: l0.id, milestoneId: s.schedule[0].id, method: 'צ׳ק', ref: '1234', method2: 'x' }, LG).exp;
    t.eq('expense: clean record; supplier defaults to the line supplier; manual', [ex.date, ex.amount, ex.supplier, ex.method, ex.ref, ex.source, 'bankKey' in ex], ['2026-11-15', 15000, 'י. שיפוצים', 'צ׳ק', '1234', 'manual', false]);
    t.eq('expense: unknown method → empty', S.pleSanitizeExpense({ date: '1.1.2026', amount: 5, method: 'ביטקוין' }, LG).exp.method, '');
    const bx = S.pleSanitizeExpense({ date: '01.12.2026', amount: 1200, desc: 'הום סנטר', source: 'bank' }, LG).exp;
    t.eq('bank expense: key + desc kept', [bx.source, bx.bankKey, bx.desc], ['bank', 'bank|2026-12-01|1200.00|הום סנטר', 'הום סנטר']);
    t.eq('bank expense update: amount cannot change; note can', [S.pleSanitizeExpense({ date: '01.12.2026', amount: 1300 }, LG, bx).ok, S.pleSanitizeExpense({ date: '01.12.2026', amount: 1200, note: 'דבק' }, LG, bx).exp],
      [false, Object.assign({}, bx, { note: 'דבק', supplier: '' })]);
  }

  t.section('v2.14.109 (E1/E2) — applyProjectLedgerOp: writes ONLY d.projectLedgers; guards');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    d.accountTemplates.push({ id: 'P2', label: 'מעלית', type: 'fixed', frequency: 'monthly', amount: 0, project: { defaultInstallments: 2 } });
    const before = J(d);
    t.eq('not a project / unknown → refused, nothing written', [S.applyProjectLedgerOp(d, 'T1', { op: 'lines', lines: [] }).ok, S.applyProjectLedgerOp(d, 'zz', { op: 'add' }).ok, 'projectLedgers' in d], [false, false, false]);
    t.eq('unknown op → refused', S.applyProjectLedgerOp(d, 'P', { op: 'hack' }).error, 'פעולה לא מוכרת');
    let r = S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [{ label: 'קבלן', contract: 20000, milestones: [{ label: 'מקדמה', amount: 8000, month: M(-1) }, { label: 'סיום', amount: 12000, month: M(1) }] }, { label: 'חומרים', contract: 4500 }] });
    t.eq('lines saved', [r.ok, d.projectLedgers.P.lines.length], [true, 2]);
    const L = d.projectLedgers.P.lines, SC = d.projectLedgers.P.schedule;   // v2.14.116 — milestones in the schedule
    t.eq('v2.14.116 stored: lines without milestones + schedule', [L.some(l => 'milestones' in l), SC.map(m => [m.label, m.amount])], [false, [['מקדמה', 8000], ['סיום', 12000]]]);
    r = S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '10.11.2026', amount: 8000, lineId: L[0].id, milestoneId: SC[0].id } });
    r = S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '01.12.2026', amount: 1200, desc: 'הום סנטר', source: 'bank', lineId: L[1].id } });
    t.eq('two expenses', d.projectLedgers.P.expenses.length, 2);
    t.eq('the same bank row again (other format) → refused with the project name', S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '2026-12-01', amount: '1,200', desc: 'הום  סנטר', source: 'bank' } }).error, 'השורה הזו כבר משויכת לפרויקט "שיפוץ"');
    t.eq('…also into ANOTHER project → refused', S.applyProjectLedgerOp(d, 'P2', { op: 'add', expense: { date: '1.12.2026', amount: 1200, desc: 'הום סנטר', source: 'bank' } }).ok, false);
    t.eq('a manual expense with the same date/amount is NOT a duplicate', S.applyProjectLedgerOp(d, 'P2', { op: 'add', expense: { date: '1.12.2026', amount: 1200 } }).ok, true);
    t.eq('removing a line / milestone that has expenses → refused, nothing changed', [S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [L[0]] }).ok,
      S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [L[0], L[1]], schedule: [SC[1]] }).ok, d.projectLedgers.P.lines.length], [false, false, 2]);
    const e1 = d.projectLedgers.P.expenses[0];
    r = S.applyProjectLedgerOp(d, 'P', { op: 'update', id: e1.id, expense: { date: '11.11.2026', amount: 7500, lineId: L[0].id, milestoneId: SC[0].id, note: 'תוקן' } });
    t.eq('update: same id + at; new values', [r.ok, d.projectLedgers.P.expenses[0].id, d.projectLedgers.P.expenses[0].at, d.projectLedgers.P.expenses[0].amount, d.projectLedgers.P.expenses[0].note], [true, e1.id, e1.at, 7500, 'תוקן']);
    t.eq('update / delete an unknown id → refused', [S.applyProjectLedgerOp(d, 'P', { op: 'update', id: 'x', expense: {} }).ok, S.applyProjectLedgerOp(d, 'P', { op: 'delete', id: 'x' }).ok], [false, false]);
    r = S.applyProjectLedgerOp(d, 'P', { op: 'delete', id: d.projectLedgers.P.expenses[1].id });
    t.eq('delete → the bank row can be linked again', [r.ok, S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '1.12.2026', amount: 1200, desc: 'הום סנטר', source: 'bank' } }).ok], [true, true]);
    const after = J(d); delete after.projectLedgers;
    t.eq('tenants / sentLog / paymentHistory / closedMonths / config untouched by every op', JSON.stringify(after), JSON.stringify(before));
    const fnSrc = n => { const m = src.match(new RegExp('^(?:async )?function ' + n + '\\s*\\([\\s\\S]*?^\\}', 'm')); return m ? m[0] : ''; };
    const money = ['recordPayment', 'closeMonthUnpaid', 'closeMonthUnpaidForBuilding', 'closeExtraAccountsUnpaid', 'calcTotalDebt', 'extraAccountSplit', 'splitCurrentMonthDebt', 'analyzeBankRowsServer', 'projectMemberView', 'planAccountBankImport'];
    t.eq('no money function reads the ledger', money.filter(n => /projectLedgers|projectLedgerView|ple[A-Z]/.test(fnSrc(n))), []);
    t.eq('POST /api/data drops projectLedgers (server-owned)', /if \(req\.body && 'projectLedgers' in req\.body\) delete req\.body\.projectLedgers;/.test(src.slice(src.indexOf("app.post('/api/data'"), src.indexOf("app.post('/api/data'") + 1500)), true);
  }

  t.section('v2.14.109 (E1) — projectLedgerView: income from the members view, budget / milestones / warnings');
  {
    const d = base({ tenants: [] });
    S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [{ label: 'קבלן', supplier: 'י', contract: 20000, milestones: [{ label: 'מקדמה', amount: 8000, month: M(-1) }, { label: 'אמצע', amount: 6000, month: MK }, { label: 'סיום', amount: 6000, month: M(2) }] },
      { label: 'חומרים', contract: 1000 }] });
    const L = d.projectLedgers.P.lines, SC = d.projectLedgers.P.schedule;   // v2.14.116
    S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '1.1.2026', amount: 8000, lineId: L[0].id, milestoneId: SC[0].id } });
    S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '2.1.2026', amount: 2000, lineId: L[0].id, milestoneId: SC[1].id } });
    S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '3.1.2026', amount: 1500, lineId: L[1].id } });
    S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '4.1.2026', amount: 300 } });
    let v = S.projectLedgerView(d, 'P', 20192, 39000, MK);
    t.eq('totals: collected / spent / cash / budget / toPay / unassigned', [v.collected, v.spent, v.cash, v.budget, v.toPay, v.unassigned], [20192, 11800, 8392, 21000, 10000, 300]);
    t.eq('milestones: paid / partial (due now) / open (later)', v.schedule.map(m => [m.status, m.due, m.open]), [['paid', false, 0], ['partial', true, 4000], ['open', false, 6000]]);
    t.eq('v2.14.116 suppliers: contracts / schedule / ✓ / unlinked', v.suppliers.map(sp => [sp.name, sp.contracts, sp.scheduled, sp.match, sp.unlinked, sp.milestones.length]), [['י', 20000, 20000, true, 0, 3], ['כללי', 1000, 0, false, 1800, 0]]);
    t.eq('dueNow = the open part of milestones up to the active month', v.dueNow, 4000);
    t.eq('next = the nearest later milestone; short when above the cash', [v.next.month, v.next.amount, v.next.label, v.next.short], [M(2), 6000, 'י · סיום', false]);   // v2.14.116 — supplier · milestone
    t.eq('warnings: due milestone, overspent line', v.warnings, ['חריגה בסעיף "חומרים": שולם ₪1500 מול חוזה ₪1000', 'אבני דרך שהגיע מועדן ולא שולמו: ₪4000']);
    t.eq('expenses newest first, with the line / milestone names', v.expenses.map(e => [e.date, e.lineLabel, e.milestoneLabel]), [['2026-01-04', '', ''], ['2026-01-03', 'חומרים', ''], ['2026-01-02', 'קבלן', 'אמצע'], ['2026-01-01', 'קבלן', 'מקדמה']]);
    v = S.projectLedgerView(d, 'P', 3000, 15000, MK);
    t.eq('low collection: budget above target, due above cash, negative cash', v.warnings.slice(1), ['התקציב (₪21000) גבוה מיעד הגבייה (₪15000) — חסרים ₪6000',
      'אבני דרך שהגיע מועדן ולא שולמו: ₪4000 — יותר מהיתרה בקופת הפרויקט (₪-8800)', 'שולם לספקים יותר ממה שנגבה מהדיירים — הפער (₪8800) יצא מקופת הוועד']);
    t.eq('next is "short" when above the cash', v.next.short, true);
    const e = S.projectLedgerView(base({ tenants: [] }), 'P', 0, 0, MK);
    t.eq('no ledger yet → empty view, no warnings', [e.empty, e.lines, e.expenses, e.warnings, e.next, e.cash], [true, [], [], [], null, 0]);
    const d2 = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] }), mem(2, { extraAccounts: [projAcc(2250, 3, MK, { id: 'pb' })] })] });
    pay(d2, 1, 'pa', MK, 750, 750);
    S.applyProjectLedgerOp(d2, 'P', { op: 'add', expense: { date: '1.1.2026', amount: 500 } });
    const sv = S.projectStatusView(d2, 'P');
    t.eq('projectStatusView.ledger: collected = summary.paid, target = summary.total (never recomputed)', [sv.ledger.collected, sv.ledger.target, sv.summary.paid, sv.summary.total, sv.ledger.cash], [750, 4500, 750, 4500, 250]);
  }

  t.section('v2.14.116 — payment schedule per supplier (Tal 28.12: ₪9,000 cheque paid, milestone still "טרם שולם")');
  {
    const tal = () => {   // Tal's ledger as stored by v2.14.115 (screenshots 28.12) — the OLD shape
      const G = 'גדעון גבריאל';
      return { lines: [
        { id: 'l1', label: 'פירוק ופינוי דלת כניסה', supplier: G, contract: 1000, milestones: [{ id: 'm1', label: 'אבן דרך 1', amount: 9000, month: '2026-12' }] },
        { id: 'l2', label: 'חיפוי גבס בחלק עליון', supplier: G, contract: 600, milestones: [{ id: 'm2', label: 'אבן דרך 2', amount: 11000, month: '2027-01' }] },
        { id: 'l3', label: 'חיפוי צינור מים', supplier: G, contract: 1000, milestones: [{ id: 'm3', label: 'אבן דרך 3', amount: 5000, month: '2027-02' }] },
        { id: 'l4', label: 'ריצוף קרמיקה וקירות 85 מ"ר', supplier: G, contract: 15600, milestones: [] },
        { id: 'l5', label: 'מחיר קרמיקה', supplier: G, contract: 6000, milestones: [{ id: 'm5', label: 'עלות קרמיקה', amount: 6000, month: '2026-12' }] },
        { id: 'l6', label: 'דלת אלומיניום כניסה', supplier: G, contract: 9800, milestones: [{ id: 'm6', label: 'על חשבון דלת', amount: 3000, month: '2026-12' }] }],
        expenses: [
        { id: 'e1', date: '2026-12-25', amount: 9000, lineId: 'l4', milestoneId: null, supplier: G, method: 'צ׳ק', ref: '2837796', note: 'עבודה', source: 'manual', at: '2026-12-25T10:00:00Z' },
        { id: 'e2', date: '2026-12-13', amount: 3000, lineId: 'l6', milestoneId: 'm6', supplier: G, method: 'צ׳ק', ref: '2837705', note: '', source: 'manual', at: '2026-12-13T10:00:00Z' },
        { id: 'e3', date: '2026-12-13', amount: 6000, lineId: 'l5', milestoneId: 'm5', supplier: G, method: 'צ׳ק', ref: '2837704', note: '', source: 'manual', at: '2026-12-13T10:01:00Z' }] };
    };
    const d = { config: {}, tenants: [], accountTemplates: [{ id: 'P', label: 'שיפוץ לובי', type: 'fixed', frequency: 'monthly', amount: 0, project: { defaultInstallments: 3 } }], projectLedgers: { P: tal() } };
    const lo = S.pleLedgerOf(d, 'P');
    t.eq('old shape folded on read: lines without milestones, schedule with the line\'s supplier, ids KEPT', [lo.lines.some(l => 'milestones' in l), lo.schedule.map(m => [m.id, m.supplier, m.label, m.amount])],
      [false, [['m1', 'גדעון גבריאל', 'אבן דרך 1', 9000], ['m2', 'גדעון גבריאל', 'אבן דרך 2', 11000], ['m3', 'גדעון גבריאל', 'אבן דרך 3', 5000], ['m5', 'גדעון גבריאל', 'עלות קרמיקה', 6000], ['m6', 'גדעון גבריאל', 'על חשבון דלת', 3000]]]);
    t.eq('reading does not write (stored data untouched until a save)', Array.isArray(d.projectLedgers.P.schedule), false);
    let v = S.projectLedgerView(d, 'P', 29025, 39000, '2026-12');
    const g = v.suppliers[0];
    t.eq('supplier block: contracts 34,000 = schedule 34,000 ✓; ₪9,000 unlinked', [v.suppliers.length, g.name, g.contracts, g.scheduled, g.match, g.unlinked, g.msOpen], [1, 'גדעון גבריאל', 34000, 34000, true, 9000, 25000]);
    t.eq('already-linked expenses still count (ids kept): עלות קרמיקה + על חשבון דלת = שולם', g.milestones.map(m => m.statusLabel), ['טרם שולם', 'טרם שולם', 'טרם שולם', 'שולם', 'שולם']);
    t.eq('the clear warning: unlinked payments → where to fix', v.warnings[0], 'תשלומים לגדעון גבריאל בסך ₪9000 לא שויכו לאבן דרך — בטאב הוצאות: ✏️ ← בחרו אבן דרך. עד אז אבני הדרך נשארות "טרם שולם".');
    t.eq('work items unchanged: ריצוף paid 9,000 / left 6,600; to pay 16,000; cash 11,025', [v.lines[3].paid, v.lines[3].left, v.toPay, v.cash], [9000, 6600, 16000, 11025]);
    // the fix Tal makes after deploying: ✏️ the cheque → "אבן דרך 1" (work item stays ריצוף)
    const r = S.applyProjectLedgerOp(d, 'P', { op: 'update', id: 'e1', expense: { date: '2026-12-25', amount: 9000, lineId: 'l4', milestoneId: 'm1', method: 'צ׳ק', ref: '2837796', note: 'עבודה' } });
    t.eq('link the cheque to "אבן דרך 1" (work item ריצוף) → accepted; stored in the NEW shape', [r.ok, Array.isArray(d.projectLedgers.P.schedule), d.projectLedgers.P.lines.some(l => 'milestones' in l), d.projectLedgers.P.schedule.length], [true, true, false, 5]);
    v = S.projectLedgerView(d, 'P', 29025, 39000, '2026-12');
    t.eq('after: אבן דרך 1 = שולם, no warnings, ריצוף still paid 9,000', [v.suppliers[0].milestones[0].statusLabel, v.warnings, v.lines[3].paid, v.dueNow, v.suppliers[0].unlinked], ['שולם', [], 9000, 0, 0]);
    t.eq('next payment = אבן דרך 2 · 01/2027 · ₪11,000', [v.next.label, v.next.month, v.next.amount], ['גדעון גבריאל · אבן דרך 2', '2027-01', 11000]);
    const cf = S.projectCashflowView([], v, '2026-12', 29025);
    t.eq('cashflow after: due = the open milestones only (no double count of the ₪9,000)', [cf.totals.due, cf.months.map(m => [m.month, m.due])], [16000, [['2026-12', 0], ['2027-01', 11000], ['2027-02', 5000]]]);
    t.eq('removing a milestone that has an expense → refused with its name', S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: d.projectLedgers.P.lines, schedule: d.projectLedgers.P.schedule.filter(m => m.id !== 'm1') }).error, 'אי אפשר למחוק את אבן הדרך "אבן דרך 1" — יש לה הוצאות. העבירו או מחקו אותן קודם.');
    const nw = S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: d.projectLedgers.P.lines.concat([{ label: 'חשמל', supplier: 'מ. חשמל', contract: 2000 }]), schedule: d.projectLedgers.P.schedule.concat([{ supplier: 'מ. חשמל', label: 'מקדמה', amount: 500, month: '2027-01' }]) });
    v = S.projectLedgerView(d, 'P', 29025, 39000, '2026-12');
    t.eq('a second supplier → its own block; gap shown (500 of 2,000)', [nw.ok, v.suppliers.map(sp => [sp.name, sp.contracts, sp.scheduled, sp.match, sp.diff])], [true, [['גדעון גבריאל', 34000, 34000, true, 0], ['מ. חשמל', 2000, 500, false, -1500]]]);
    t.eq('cashflow undated: the supplier contract not covered by milestones', S.projectCashflowView([], v, '2026-12', 29025).undated, { amount: 1500, items: ['מ. חשמל · יתרת חוזים בלי אבן דרך'] });
    t.eq('schedule over 60 → refused', S.pleSanitizeLines({ lines: [], schedule: Array.from({ length: 61 }, () => ({ supplier: 'x', label: 'a', amount: 1 })) }, { lines: [], schedule: [], expenses: [] }).ok, false);
  }

  t.section('v2.14.111 — planMonths = the "פריסת תשלומים" pieces as numbers');
  {
    const sumM = pm => Object.values(pm.months).reduce((s, x) => s + x, 0) + pm.prior;
    let d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    let v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('nothing paid → this month + next', v.planMonths, { prior: 0, months: { [MK]: 750, [M(1)]: 750 }, credit: 0 });
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK, { openingDebt: -900 })] })] });
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('credit 900 → next month 600 only (as planText "₪600")', [v.planMonths.months, sumM(v.planMonths) === v.remaining], [{ [M(1)]: 600 }, true]);
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK, { openingDebt: -1600 })] })] });
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('credit beyond the plan → no months, credit 100', [v.planMonths.months, v.planMonths.credit], [{}, 100]);
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    pay(d, 1, 'pa', MK, 750, 750); closeExtraAccountsUnpaid(d, d.tenants[0], MK);
    closeExtraAccountsUnpaid(d, d.tenants[0], M(1)); setMonth(d, M(2));
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], M(2), heb(M(2)));
    t.eq('after the end, 750 unpaid → prior 750 (= "פיגור ₪750")', [v.planMonths.prior, v.planMonths.months, sumM(v.planMonths) === v.remaining], [750, {}, true]);
    d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] });
    pay(d, 1, 'pa', MK, 500, 750);
    v = S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    t.eq('partial → 250 now + 750 next; Σ = remaining', [v.planMonths.months, sumM(v.planMonths) === v.remaining], [{ [MK]: 250, [M(1)]: 750 }, true]);
  }

  t.section('v2.14.112 — 📅 projectCashflowView: from the first month, actual + expected, adds up to the top line');
  {
    // REPLACES the v2.14.111 section ON PURPOSE (Tal 13.12: the table started at the active month and ignored what was collected)
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, M(-1))] }), mem(2, { extraAccounts: [projAcc(2250, 3, M(-1), { id: 'pb' })] })] });
    setMonth(d, M(-1));
    pay(d, 1, 'pa', M(-1), 750, 750);
    closeExtraAccountsUnpaid(d, d.tenants[0], M(-1)); closeExtraAccountsUnpaid(d, d.tenants[1], M(-1));
    d.closedMonthsExtra.push(M(-1)); setMonth(d, MK);
    pay(d, 1, 'pa', MK, 750, 750);
    S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [{ label: 'קבלן', contract: 10000, milestones: [{ label: 'מקדמה', amount: 1000, month: M(-1) }, { label: 'אמצע', amount: 2000, month: MK },
      { label: 'סיום', amount: 5000, month: M(1) }, { label: 'בדק', amount: 500 }] }] });
    const ln = d.projectLedgers.P.lines[0], SC = d.projectLedgers.P.schedule;   // v2.14.116
    S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: M(-1) + '-15', amount: 1000, lineId: ln.id, milestoneId: SC[0].id } });
    const v = S.projectStatusView(d, 'P'), cf = v.ledger.cashflow;
    t.eq('rows carry paidMonths = the collection report cell per month', v.rows.map(r => r.paidMonths), [{ [M(-1)]: 750, [MK]: 750 }, {}]);
    t.eq('starts at the project\'s first month (not the active month)', cf.months.map(m => [m.month, m.past, m.current]), [[M(-1), true, false], [MK, false, true], [M(1), false, false]]);
    t.eq('paid (actual) / expected (from the active month, arrears in it) / spent (by expense date) / due (open milestones)', cf.months.map(m => [m.paid, m.expected, m.prior, m.spent, m.due]),
      [[750, 0, 0, 1000, 0], [750, 1500, 750, 0, 2000], [0, 1500, 0, 0, 5000]]);
    t.eq('running balance from 0; past month short only highlighted; firstShort = first FUTURE short', [cf.months.map(m => [m.balance, m.short]), cf.firstShort], [[[-250, true], [0, false], [-3500, true]], { month: M(1), amount: 3500 }]);
    t.eq('balanceNow = collected − spent so far = the card', [cf.balanceNow, v.ledger.cash], [500, 500]);
    t.eq('totals: נגבה + צפוי = יעד; נגבה = summary.paid; צפוי = summary.remaining', [cf.totals.paid, cf.totals.expected, cf.totals.income, v.summary.paid, v.summary.remaining, v.summary.total], [1500, 3000, 4500, 1500, 3000, 4500]);
    t.eq('totals out + undated + end', [cf.totals.spent, cf.totals.due, cf.undated, cf.end, cf.endAfterUndated, cf.adjust],
      [1000, 7000, { amount: 2000, items: ['כללי · בדק', 'כללי · יתרת חוזים בלי אבן דרך'] }, -3500, -5500, 0]);   // v2.14.116 — per supplier (no supplier = כללי)
    const c2 = S.projectCashflowView([{ startMonth: MK, paidMonths: {}, planMonths: { prior: 0, months: { [MK]: 100 } } }],
      { lines: [], expenses: [{ date: S.crMonthAdd(MK, -3) + '-01', amount: 50 }] }, MK, 300);
    t.eq('collected not in any month (e.g. before a migration) → "adjust" in the first month; an expense before the first month → first month', [c2.adjust, c2.months.map(m => [m.month, m.paid, m.spent, m.balance])], [300, [[MK, 300, 50, 350]]]);
    const c3 = S.projectCashflowView([], { suppliers: [{ name: 'א', left: 300, msOpen: 0, milestones: [] }], expenses: [] }, MK, 100);   // v2.14.116 shape
    t.eq('no schedule, contract without milestones → only the active month; short only after the undated row', [c3.months.length, c3.firstShort, c3.shortAfterUndated], [1, null, 200]);
    const c4 = S.projectCashflowView([{ startMonth: M(-2), paidMonths: {}, planMonths: { prior: 0, months: { [MK]: 10 } } }], { lines: [], expenses: [] }, MK, 0);
    t.eq('a start month with no payment still opens the table', c4.months.map(m => m.month), [M(-2), M(-1), MK]);
    const dO = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, M(-1))] })] });
    setMonth(dO, M(-1)); pay(dO, 1, 'pa', M(-1), 1000, 750); closeExtraAccountsUnpaid(dO, dO.tenants[0], M(-1)); dO.closedMonthsExtra.push(M(-1)); setMonth(dO, MK);
    const vO = S.projectStatusView(dO, 'P');
    t.eq('overpay in a month counts in full (1000 of 750) and Σ paid = the top line', [vO.rows[0].paidMonths, vO.ledger.cashflow.totals.paid, vO.summary.paid, vO.ledger.cashflow.adjust], [{ [M(-1)]: 1000 }, 1000, 1000, 0]);
    t.eq('…and נגבה + צפוי still = יעד', vO.ledger.cashflow.totals.income, vO.summary.total);
  }

  t.section('v2.14.111 — 🏁 close: preview, decision by balance, read-only, reopen');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    pay(d, 1, 'pa', MK, 750, 750);
    S.applyProjectLedgerOp(d, 'P', { op: 'lines', lines: [{ label: 'קבלן', contract: 1000 }] });
    S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '1.1.2026', amount: 500, lineId: d.projectLedgers.P.lines[0].id } });
    const before = J(d);
    const pv = S.applyProjectLedgerOp(d, 'P', { op: 'close' });
    t.eq('close preview (default): surplus 250, the 3 surplus decisions, open items, nothing written', [pv.dryRun, pv.kind, pv.figures.cash, pv.options.map(o => o.id), pv.open.length, JSON.stringify(d) === JSON.stringify(before)],
      [true, 'surplus', 250, ['credit_members', 'refund', 'to_vaad'], 2, true]);
    t.eq('open items text', pv.open, ['דיירים עוד חייבים לפרויקט ₪1500 (הגבייה ממשיכה גם אחרי הסגירה)', 'נותר לשלם לספקים לפי החוזים ₪500']);
    t.eq('a decision that does not fit the balance → refused', S.applyProjectLedgerOp(d, 'P', { op: 'close', dryRun: false, decision: 'from_vaad' }).ok, false);
    const c = S.applyProjectLedgerOp(d, 'P', { op: 'close', dryRun: false, decision: 'to_vaad', note: 'החלטת אסיפה 20.12' });
    const cl = d.projectLedgers.P.closed;
    t.eq('closed: decision + label + kind + note + figures snapshot', [c.ok, cl.decision, cl.label, cl.kind, cl.note, cl.figures.cash, !!cl.at], [true, 'to_vaad', 'העברה לקופת הוועד', 'surplus', 'החלטת אסיפה 20.12', 250, true]);
    const ro = 'הפרויקט סגור — לחצו "פתיחה מחדש" כדי לשנות';
    t.eq('closed → add / lines / delete / close again refused', ['add', 'lines', 'delete', 'close'].map(op => S.applyProjectLedgerOp(d, 'P', { op, lines: [], expense: { date: '1.1.2026', amount: 1 }, id: 'x' }).error), [ro, ro, ro, ro]);
    const sv = S.projectStatusView(d, 'P');
    t.eq('status view: ledger.closed shown, warnings hidden', [sv.ledger.closed.decision, sv.ledger.warnings], ['to_vaad', []]);
    t.eq('reopen → open again, trace kept, edits work', [S.applyProjectLedgerOp(d, 'P', { op: 'reopen' }).ok, d.projectLedgers.P.closed, d.projectLedgers.P.reopened.was.decision,
      S.applyProjectLedgerOp(d, 'P', { op: 'add', expense: { date: '2.1.2026', amount: 10 } }).ok, !!d.projectLedgers.P.reopened], [true, undefined, 'to_vaad', true, true]);
    t.eq('reopen when not closed → refused', S.applyProjectLedgerOp(d, 'P', { op: 'reopen' }).ok, false);
    const z = base({ tenants: [] });
    t.eq('balanced → "מאוזן" only; deficit → collect_more / from_vaad', [S.applyProjectLedgerOp(z, 'P', { op: 'close' }).options.map(o => o.id),
      (S.applyProjectLedgerOp(z, 'P', { op: 'add', expense: { date: '1.1.2026', amount: 5 } }), S.applyProjectLedgerOp(z, 'P', { op: 'close' }).options.map(o => o.id))], [['balanced'], ['collect_more', 'from_vaad']]);
    const after = J(d); delete after.projectLedgers; const bf = J(before); delete bf.projectLedgers;
    t.eq('close / reopen never touch tenants / sentLog / history', JSON.stringify(after), JSON.stringify(bf));
  }

  t.section('v2.14.114 — "נותרו" counts the payments left AFTER credit (= פריסת תשלומים)');
  {
    // Tal 16.12: members 3 / 7 prepaid January → ₪0 · הושלם but "נותרו 1"
    const mk1 = paid => { const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK)] })] }); if (paid) pay(d, 1, 'pa', MK, paid, 750); return d; };
    const vw = d => S.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], MK, EM);
    let v = vw(mk1(1500));
    t.eq('prepaid the last month → remaining 0, הושלם, left 0, no plan', [v.remaining, v.status, v.left, v.planText], [0, 'done', 0, '']);
    v = vw(mk1(1000));
    t.eq('partial prepay (credit 250) → the last month still a payment: left 1', [v.remaining, v.left, v.planMonths.months], [500, 1, { [M(1)]: 500 }]);
    v = vw(mk1(0));
    t.eq('nothing paid → left 2 (this month + next)', v.left, 2);
    v = vw(mk1(750));
    t.eq('this month paid → left 1', v.left, 1);
    const d0 = base({ tenants: [mem(1, { extraAccounts: [projAcc(1500, 2, MK, { openingDebt: -1500 })] })] });
    t.eq('credit covering the whole plan → left 0', vw(d0).left, 0);
    const dW = mk1(1000);
    t.eq('{התקדמות}: "נותר תשלום אחרון" only when one payment is really left', S.payerProgressText(dW, dW.tenants[0], dW.tenants[0].extraAccounts, MK, EM).includes('נותר תשלום אחרון'), true);
    const dN = mk1(0);
    t.eq('{התקדמות}: two left → "נותרו 2 תשלומים"', S.payerProgressText(dN, dN.tenants[0], dN.tenants[0].extraAccounts, MK, EM).includes('נותרו 2 תשלומים'), true);
    t.eq('left = number of planMonths months (one source)', /const planMonths = projectPlanMonths\(d, acc, mkNow, sp, end\);\n  const left = Object\.keys\(planMonths\.months\)\.length;/.test(src), true);
  }

  t.section('v2.14.86 (P1) — ✏️ change one member\'s schedule (past never changes)');
  {
    const mk = () => base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, M(-2))] })] });
    const d = mk();
    const p = S.planProjectChange(d, 1, 'pa', { installments: 4 });
    t.eq('charged before the active month (2 × 750) → remaining 750 over 4', [p.ok, p.from, p.chargedBefore, p.remaining, p.scheduleText], [true, MK, 1500, 750, '₪187 × 3 (' + S.extraFmtMonth(MK) + '–' + S.extraFmtMonth(M(2)) + ') · ₪189 (' + S.extraFmtMonth(M(3)) + ')']);
    S.commitProjectChange(d, p);
    const acc = d.tenants[0].extraAccounts[0];
    t.eq('the months before the change keep 750', [S.extraAmountForMonth(d, acc, M(-2)), S.extraAmountForMonth(d, acc, M(-1))], [750, 750]);
    t.eq('from the active month: 187, 187, 187, 189, then 0', [0, 1, 2, 3, 4].map(i => S.extraAmountForMonth(d, acc, M(i))), [187, 187, 187, 189, 0]);
    t.eq('project block: installments 2 + 4, start kept', acc.project, { total: 2250, installments: 6, startMonth: M(-2) });
    t.eq('idempotent: same change again → unchanged', S.commitProjectChange(d, S.planProjectChange(d, 1, 'pa', { installments: 4 })).changed, false);
    const d2 = mk(); pay(d2, 1, 'pa', MK, 750, 750);
    const p2 = S.planProjectChange(d2, 1, 'pa', { installments: 2 });
    t.eq('active month already paid → starts next month (ג4-B); this month counts as charged', [p2.from, p2.chargedBefore, p2.remaining], [M(1), 2250, 0]);
    t.eq('…and an explicit active month is refused', S.planProjectChange(d2, 1, 'pa', { installments: 2, startMonth: MK }).ok, false);
    t.eq('new total below what was charged → refused', S.planProjectChange(mk(), 1, 'pa', { total: 1000, installments: 2 }).ok, false);
    t.eq('higher total → spread on the rest', S.planProjectChange(mk(), 1, 'pa', { total: 3000, installments: 3 }).remaining, 1500);
    t.eq('not a project account → refused', S.planProjectChange(base({ accountTemplates: [PT(), INS], tenants: [mem(1, { extraAccounts: [{ id: 'i', templateId: 'T1', label: 'ביטוח', amount: 50 }] })] }), 1, 'i', { installments: 2 }).ok, false);
    const d3 = base({ tenants: [mem(1, { extraAccounts: [{ id: 'q', templateId: 'P', label: 'שיפוץ', amount: 0, active: true }] })] });
    const p3 = S.planProjectChange(d3, 1, 'q', { total: 900, installments: 3 });
    S.commitProjectChange(d3, p3);
    t.eq('an unscheduled account gets a schedule from the active month', [0, 1, 2, 3].map(i => S.extraAmountForMonth(d3, d3.tenants[0].extraAccounts[0], M(i))).concat([S.extraAmountForMonth(d3, d3.tenants[0].extraAccounts[0], M(-1))]), [300, 300, 300, 0, 0]);
  }

  t.section('v2.14.86 (P1) — every other path refuses / skips a project');
  {
    const d = base({ accountTemplates: [PT(), INS], tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    t.eq('📅 definition tariff → refused (project reason)', /פרויקט/.test(S.planTemplateTariff(d, 'P', { amount: 10, fromMonth: MK }).error), true);
    t.eq('📅 member tariff → refused (project reason)', /פרויקט/.test(S.planMemberTariff(d, 1, 'pa', { amount: 10, fromMonth: MK }).error), true);
    t.eq('📆 schedule → refused (project reason)', /פרויקט/.test(S.planTemplateSchedule(d, 'P', { frequency: 'quarterly', fromMonth: MK }).error), true);
    t.eq('generic \"החל על חברים\" → refused (project reason)', /פרויקט/.test(S.planApplyTemplate(d, 'P', {}).error), true);
    t.eq('bank file per account → refused (P2)', /P2/.test(S.planAccountBankImport(d, { templateId: 'P', rows: [['a']], mapping: {}, monthKey: MK }).error), true);
    t.eq('required-for-all never attaches a project', (() => { const m = mem(9); S.applyRequiredAccounts(Object.assign(J(d), { accountTemplates: [PT({ requiredForAll: true })] }), m, MK); return m.extraAccounts; })(), undefined);
    const ex = S.tenantFileAccountExport(d);
    t.eq('tenants file export: no project columns', ex.headers.some(h => /שיפוץ/.test(h)), false);
    const pl = S.planTenantFileAccounts(d, { headers: ['שיפוץ', 'שיפוץ – סכום'], rows: [] });
    t.eq('tenants file import: project columns reported, not used', [pl.columns.project, pl.columns.recognized.length], [['שיפוץ', 'שיפוץ – סכום'], 0]);
    const vc = S.validateCollection(Object.assign(J(d), { tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, M(2))] }), mem(2, { extraAccounts: [{ id: 'q', templateId: 'P', label: 'שיפוץ', amount: 0, active: true }] })] }));
    const codes = vc.issues.map(i => i.code);
    t.eq('🩺: no ₪0 warnings for a project; unscheduled reported', [codes.includes('zeroTemplate'), codes.includes('zeroAccount'), (vc.issues.find(i => i.code === 'projectNoSchedule') || {}).items], [false, false, ['דייר2 · שיפוץ']]);
  }

  t.section('v2.14.86 (P1, Tal 10.11 — A) — a project is ALWAYS its own message, also to the main phone');
  {
    const d = base({ accountTemplates: [PT(), Object.assign({}, INS, { notify: { mode: 'separate' } })],
      tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK), { id: 'i', templateId: 'T1', label: 'ביטוח', amount: 50, payer: 'owner', active: true }] })] });
    const sp = S.memberMessageSplit(d, d.tenants[0]);
    t.eq('project → routed to the MAIN phone; a separate non-project on the same phone stays merged (ל1)', [sp.routed, sp.groups.map(g => [g.phone, g.accounts.map(a => a.id)]), sp.mainTenant.extraAccounts.map(a => a.id)], [true, [['0501111111', ['pa']]], ['i']]);
    t.eq('💳 notifyTo text', S.accNotifyText(d, d.tenants[0], d.tenants[0].extraAccounts[0]), '📨 הודעה נפרדת לטלפון הראשי (פרויקט)');
    const nd = base({ accountTemplates: [INS], tenants: [mem(1, { extraAccounts: [{ id: 'i', templateId: 'T1', label: 'ביטוח', amount: 50, active: true }] })] });
    t.eq('a building without a project: not routed (same object)', [S.memberMessageSplit(nd, nd.tenants[0]).routed, S.memberMessageSplit(nd, nd.tenants[0]).mainTenant === nd.tenants[0]], [false, true]);
    const ctx = { tenantDataId: 'B', month: EM, mk: MK, amount: 230, mainTmpl: d.config.template };
    d.sentLog['1_' + EM] = MP(230);
    const msgs = S.planMemberMessages(d, d.tenants[0], ctx);
    // v2.14.91 — the merged ביטוח (50, unpaid) is still owed in the MAIN message → main reminds for it
    t.eq('member paid the ועד, not the installment (ביטוח unpaid in the main message) → main: remind (ביטוח), project: remind', msgs.map(m => [m.kind, m.shouldRemind]), [['main', true], ['payer', true]]);
    const dI = J(d); dI.sentLog['1__acc__i_' + EM] = MP(50);
    t.eq('…ביטוח paid too → main: no remind, project message: remind', S.planMemberMessages(dI, dI.tenants[0], ctx).map(m => [m.kind, m.shouldRemind]), [['main', false], ['payer', true]]);
    t.eq('the project message lists the installment', /שיפוץ: \*750 ₪\*/.test(msgs[1].msg), true);
    t.eq('the main message does not', /שיפוץ/.test(msgs[0].msg), false);
  }

  // ── REAL routes ──────────────────────────────────────────────────
  const bodyOf = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head); return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const AF = Object.getPrototypeOf(async function () {}).constructor;
  const run = async (head, d, req, extra) => {
    const saves = []; let out;
    const g = Object.assign({}, S, { loadTenantData: () => d, saveTenantData: (id, p) => { saves.push(Object.keys(p).sort()); Object.assign(d, J(p)); },
      sendWaMsg: async () => {}, setTimeout: f => f(), getOrCreatePortalUrl: () => 'URL', console: { log() {}, error() {} } }, extra || {});
    const names = Object.keys(g);
    await new AF(...names, 'req', 'res', bodyOf(head))(...names.map(n => g[n]), Object.assign({ params: {}, body: {}, query: {}, user: { tenantId: 'B' } }, req),
      { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const APPLY = "app.post('/api/account-templates/:id/project-apply', authMiddleware, (req, res) => {";
  const STATUS = "app.get('/api/project-status', authMiddleware, (req, res) => {";
  const CHANGE = "app.post('/api/tenant-accounts/:tenantId/:accountId/project', authMiddleware, (req, res) => {";
  const TPLS = "app.post('/api/account-templates', authMiddleware, (req, res) => {";
  const TA_POST = "app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const TA_GET = "app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const ACC_ST = "app.get('/api/accounts-status', authMiddleware, (req, res) => {";

  t.section('v2.14.86 (P1) — REAL project routes: dryRun default, commit re-plans, writes only tenants');
  {
    const d = base({ tenants: [mem(1), mem(2)] });
    const before = J(d);
    const dry = await run(APPLY, d, { params: { id: 'P' }, body: { rows: { '2': { include: false } } } });
    t.eq('apply: dryRun DEFAULT → nothing saved', [dry.out.dryRun, dry.out.add, dry.saves.length, JSON.stringify(d) === JSON.stringify(before)], [true, 1, 0, true]);
    const badC = await run(APPLY, d, { params: { id: 'P' }, body: { dryRun: false, rows: { '1': { installments: 40 } } } });
    t.eq('apply commit with an error row → refused, nothing saved', [badC.out.ok, badC.saves.length], [false, 0]);
    const c = await run(APPLY, d, { params: { id: 'P' }, body: { dryRun: false, rows: { '2': { include: false } } } });
    t.eq('apply commit → 1 added, saves ONLY tenants', [c.out.added, c.saves], [1, [['tenants']]]);
    const st = await run(STATUS, d, { query: { tpl: 'P' } });
    t.eq('status route', [st.out.ok, st.out.rows.length, st.out.rows[0].progressText], [true, 1, 'שולם ₪0 מתוך ₪2250 · נותרו 3 תשלומים']);
    const accId = d.tenants[0].extraAccounts[0].id;
    const ch = await run(CHANGE, d, { params: { tenantId: '1', accountId: accId }, body: { installments: 5 } });
    t.eq('change: dryRun DEFAULT, no intervals in the reply', [ch.out.dryRun, ch.out.remaining, 'intervals' in ch.out, ch.saves.length], [true, 2250, false, 0]);
    const cc = await run(CHANGE, d, { params: { tenantId: '1', accountId: accId }, body: { installments: 5, dryRun: false } });
    t.eq('change commit → saved, 450 × 5', [cc.out.changed, cc.saves, S.extraAmountForMonth(d, d.tenants[0].extraAccounts[0], MK)], [true, [['tenants']], 450]);
    t.eq('sentLog / paymentHistory untouched by all project routes', JSON.stringify([d.sentLog, d.paymentHistory]), JSON.stringify([before.sentLog, before.paymentHistory]));
  }

  t.section('v2.14.109 (E1) — REAL POST /api/project-ledger/:tplId');
  {
    const LED = "app.post('/api/project-ledger/:tplId', authMiddleware, (req, res) => {";
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    const before = J(d);
    const bad = await run(LED, d, { params: { tplId: 'P' }, body: { op: 'add', expense: { date: 'x', amount: 5 } } });
    t.eq('refused → nothing saved', [bad.out.ok, bad.out.error, bad.saves.length], [false, 'תאריך לא תקין', 0]);
    const np = await run(LED, d, { params: { tplId: 'T1' }, body: { op: 'lines', lines: [] } });
    t.eq('not a project → refused', [np.out.ok, np.saves.length], [false, 0]);
    const ok = await run(LED, d, { params: { tplId: 'P' }, body: { op: 'lines', lines: [{ label: 'קבלן', contract: 1000, milestones: [{ label: 'א', amount: 2000 }] }] } });
    t.eq('saved: ONLY projectLedgers; reply = stored ledger + warnings + fresh status view with the ledger',
      [ok.out.ok, ok.saves, ok.out.ledger.lines[0].label, ok.out.warnings.length, ok.out.view.ok, ok.out.view.ledger.budget], [true, [['projectLedgers']], 'קבלן', 1, true, 1000]);
    const ad = await run(LED, d, { params: { tplId: 'P' }, body: { op: 'add', expense: { date: '1.11.2026', amount: 400, lineId: d.projectLedgers.P.lines[0].id } } });
    t.eq('add → view.ledger spent 400', [ad.out.ok, ad.out.view.ledger.spent, ad.saves], [true, 400, [['projectLedgers']]]);
    const after = J(d); delete after.projectLedgers;
    t.eq('everything else untouched', JSON.stringify(after), JSON.stringify(before));
  }

  t.section('v2.14.111 — REAL route: close preview saves nothing; close commit saves only projectLedgers');
  {
    const LED = "app.post('/api/project-ledger/:tplId', authMiddleware, (req, res) => {";
    const d = base({ tenants: [] });
    const pv = await run(LED, d, { params: { tplId: 'P' }, body: { op: 'close' } });
    t.eq('preview → dryRun, no save', [pv.out.dryRun, pv.out.kind, pv.saves.length], [true, 'balanced', 0]);
    const cc = await run(LED, d, { params: { tplId: 'P' }, body: { op: 'close', dryRun: false, decision: 'balanced' } });
    t.eq('commit → saved projectLedgers only; view shows closed', [cc.out.ok, cc.saves, cc.out.view.ledger.closed.decision], [true, [['projectLedgers']], 'balanced']);
  }

  t.section('v2.14.86 (P1, ק9–ק11) — REAL POST /api/account-templates: project sanitized + type lock');
  {
    const d = base({ accountTemplates: [], tenants: [] });
    const r = await run(TPLS, d, { body: { templates: [{ id: 'P', label: 'שיפוץ', type: 'fixed', frequency: 'quarterly', billingMonths: [3, 6, 9, 12], amount: 99, requiredForAll: true,
      project: { startMonth: M(1), defaultInstallments: 3, defaultTotal: 2250, noteKeyword: 'שיפוץ', hack: 1 } }, { id: 'T1', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50, project: null }] } });
    const p = d.accountTemplates[0];
    t.eq('project stored: fixed, monthly, amount 0, no required, separate, clean block', [r.out.ok, p.type, p.frequency, p.billingMonths, p.amount, p.requiredForAll, p.notify, p.project],
      [true, 'fixed', 'monthly', undefined, 0, undefined, { mode: 'separate' }, { startMonth: M(1), defaultInstallments: 3, defaultTotal: 2250, noteKeyword: 'שיפוץ' }]);
    t.eq('a non-project keeps no project key', 'project' in d.accountTemplates[1], false);
    const d2 = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    const r2 = await run(TPLS, d2, { body: { templates: [{ id: 'P', label: 'שיפוץ', type: 'fixed', frequency: 'monthly', amount: 0 }] } });
    t.eq('linked project → switching it to a regular account is refused', [r2.out.ok, r2.out.typeLocked, isFinite(d2.accountTemplates[0].project.defaultInstallments)], [false, 'P', true]);
    const d3 = base({ accountTemplates: [INS], tenants: [mem(1, { extraAccounts: [{ id: 'i', templateId: 'T1', label: 'ביטוח', amount: 50 }] })] });
    const r3 = await run(TPLS, d3, { body: { templates: [Object.assign({}, INS, { amount: 0, project: { defaultInstallments: 3 } })] } });
    t.eq('linked regular → switching to a project is refused', [r3.out.ok, r3.out.typeLocked], [false, 'T1']);
  }

  t.section('v2.14.86 (P1) — REAL 💳 routes keep the schedule; accounts-status hides \"הושלם\"');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    const sent = J(d.tenants[0].extraAccounts).map(a => { delete a.project; delete a.amountTariffs; a.amount = 999; return a; });
    await run(TA_POST, d, { params: { tenantId: '1' }, body: { accounts: sent } });
    const a = d.tenants[0].extraAccounts[0];
    t.eq('💳 save (page without project / intervals) → project + schedule kept', [a.project, a.amountTariffs.length, S.extraAmountForMonth(d, a, MK)], [{ total: 2250, installments: 3, startMonth: MK }, 3, 750]);
    const g = await run(TA_GET, d, { params: { tenantId: '1' } });
    t.eq('💳 GET: projectView (display) + notifyTo', [g.out.accounts[0].projectView.statusLabel, g.out.accounts[0].notifyTo], ['בתשלומים', '📨 הודעה נפרדת לטלפון הראשי (פרויקט)']);
    let s = await run(ACC_ST, d, {});
    t.eq('accounts-status: progress, not hidden', [s.out.status['1'][0].project.progressText, s.out.status['1'][0].hidden], ['שולם ₪0 מתוך ₪2250 · נותרו 3 תשלומים', false]);
    pay(d, 1, 'pa', MK, 2250, 750);
    s = await run(ACC_ST, d, {});
    t.eq('paid in full → hidden in the payments tab', [s.out.status['1'][0].hidden, s.out.status['1'][0].project.status], [true, 'done']);
    const nd = base({ accountTemplates: [INS], tenants: [mem(1, { extraAccounts: [{ id: 'i', templateId: 'T1', label: 'ביטוח', amount: 50 }] })] });
    const ns = await run(ACC_ST, nd, {});
    t.eq('a regular account: no project / hidden keys', ['project' in ns.out.status['1'][0], 'hidden' in ns.out.status['1'][0]], [false, false]);
  }

  t.section('v2.14.86 (P1, ק6) — REAL portal: progress line; \"הושלם\" leaves the portal');
  {
    const d = base({ tenants: [mem(1, { extraAccounts: [projAcc(2250, 3, MK)] })] });
    let p = lib.loadPortalRoute(d, 1);
    const card = p.accountsView.find(x => x.id === 'pa');
    t.eq('portal card: project progress (server text)', [card.project.progressText, card.project.left, p.grandTotal], ['שולם ₪0 מתוך ₪2250 · נותרו 3 תשלומים', 3, 980]);
    pay(d, 1, 'pa', MK, 2250, 750);
    p = lib.loadPortalRoute(d, 1);
    t.eq('paid in full → card gone; grandTotal = main only', [p.accountsView.some(x => x.id === 'pa'), p.grandTotal], [false, 230]);
  }
};


// ════════════════════════════════════════════════════════════════
// v2.14.87 (P1ב) — opening debt (the old way) → project account. REAL main close first,
// then the REAL plan / commit / undo and routes. Locked נ1–נ6 (Tal 10.11.2026).
// ════════════════════════════════════════════════════════════════
const v2_14_87_async = async () => {
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const HM = S.HEBREW_MONTHS;
  const EM = 'מרץ', MK = S.getMonthKey({ manualMonth: EM });
  const M = n => S.crMonthAdd(MK, n);
  const heb = mk => HM[Number(String(mk).slice(5)) - 1];
  const MP = a => 'manual_paid_2026-03-03T10:00:00.000Z_amount_' + a;
  const PT = o => Object.assign({ id: 'P', label: 'שיפוץ', type: 'fixed', frequency: 'monthly', amount: 0, notify: { mode: 'separate' },
    project: { defaultInstallments: 3, defaultTotal: 2250 } }, o);
  const mem = (id, od, o) => Object.assign({ id, name: 'דייר' + id, aptNumber: String(id), phone: '05011111' + id, openingDebt: od }, o);
  const paidMain = (d, tid, mk, amt) => {
    d.sentLog[tid + '_' + heb(mk)] = MP(amt);
    (d.paymentHistory[String(tid)] = d.paymentHistory[String(tid)] || []).push({ month: mk, paid: true, amount: 230, paidAmount: amt, type: 'manual' });
  };
  // The old way: 2250 written into every owner's opening debt; month MK paid / not paid; then the REAL close.
  const oldWay = () => {
    const d = { config: { amount: 230, manualMonth: EM }, closedMonths: [M(-1)], closedMonthsExtra: [], paymentHistory: {}, sentLog: {},
      defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }], accountTemplates: [PT()],
      tenants: [mem(1, 2250), mem(2, 2250), mem(3, 2250), mem(4, 8), mem(5, 2250, { suspended: true }), mem(6, 0), mem(7, 2250)] };
    paidMain(d, 1, MK, 230); paidMain(d, 2, MK, 1230); paidMain(d, 6, MK, 230); paidMain(d, 7, MK, 230);
    lib.loadCloseMonth(d).runForBuilding(d, MK, EM);
    d.config.manualMonth = heb(M(1));
    return d;
  };

  t.section('v2.14.87 (P1ב) — the suggestion after the REAL main close (Tal\'s building shape)');
  {
    const d = oldWay();
    t.eq('the REAL close: 2250 / 1250 (1000 surplus) / 2480 / 238 / 2250 (suspended) / 0 / 2250', d.tenants.map(x => x.openingDebt), [2250, 1250, 2480, 238, 2250, 0, 2250]);
    const p = S.planProjectMigrate(d, 'P', { rows: { '7': { include: false } } });
    const R = Object.fromEntries(p.rows.map(r => [r.tid, r]));
    t.eq('rows = members with opening debt > 0 (no 6)', p.rows.map(r => r.tid), ['1', '2', '3', '4', '5', '7']);
    t.eq('paid ועד → whole debt is project', [R[1].part, R[1].leftVaad, R[1].paidBefore, R[1].include, R[1].check], [2250, 0, 0, true, false]);
    t.eq('paid 1000 extra the old way → part 1250, paidBefore 1000', [R[2].part, R[2].leftVaad, R[2].paidBefore], [1250, 0, 1000]);
    t.eq('unpaid ועד month stays ועד (🔎)', [R[3].unpaidLast, R[3].part, R[3].leftVaad, R[3].check], [230, 2250, 230, true]);
    t.eq('credit used for the project (8 left) + unpaid month → part 8, paidBefore 2242', [R[4].part, R[4].leftVaad, R[4].paidBefore], [8, 230, 2242]);
    t.eq('suspended member: suggested, NOT ticked (נ3)', [R[5].suggest, R[5].include, R[5].unpaidLast], [2250, false, 0]);
    t.eq('operator untick', R[7].include, false);
    t.eq('schedule on the part only', [R[2].scheduleText, R[1].scheduleText], ['₪416 × 2 (' + S.extraFmtMonth(M(1)) + '–' + S.extraFmtMonth(M(2)) + ') · ₪418 (' + S.extraFmtMonth(M(3)) + ')', '₪750 × 3 (' + S.extraFmtMonth(M(1)) + '–' + S.extraFmtMonth(M(3)) + ')']);
    t.eq('summary', [p.add, p.sumPart, p.sumTotal, p.errors], [4, 5758, 9000, 0]);
  }

  t.section('v2.14.87 (P1ב, נ2) — a ועד surplus in the ACTIVE month is flagged and not ticked');
  {
    const d = oldWay();
    d.sentLog['1_' + heb(M(1))] = MP(980);
    d.paymentHistory['1'].push({ month: M(1), paid: true, amount: 230, paidAmount: 980, type: 'manual' });
    const r = S.planProjectMigrate(d, 'P', {}).rows.find(x => x.tid === '1');
    t.eq('surplusNow 750 → not ticked', [r.surplusNow, r.include], [750, false]);
    t.eq('the operator can still tick it', S.planProjectMigrate(d, 'P', { rows: { '1': { include: true } } }).rows.find(x => x.tid === '1').include, true);
  }

  t.section('v2.14.87 (P1ב) — validation');
  {
    const d = oldWay();
    const err = rows => Object.fromEntries(S.planProjectMigrate(d, 'P', { rows }).rows.filter(r => r.error).map(r => [r.tid, r.error]));
    t.eq('part > opening debt / > total / 0 / 30 installments', err({ '1': { part: 3000, total: 4000 }, '2': { part: 2300, total: 2250 }, '3': { part: 0 }, '7': { installments: 30 } }),
      { '1': 'חלק הפרויקט גדול מחוב הפתיחה (₪2250)', '2': 'חלק הפרויקט גדול מחוב הפתיחה (₪1250)', '3': 'חלק הפרויקט חייב להיות גדול מ-0', '7': 'מספר תשלומים: 1 עד 24' });
    t.eq('part > total', err({ '1': { part: 2250, total: 2000 } }), { '1': 'חלק הפרויקט גדול מסך הפרויקט' });
    const nc = oldWay(); nc.closedMonths = nc.closedMonths.filter(m => m !== MK);
    t.eq('last month NOT closed → nothing subtracted (unpaidLast 0)', [S.projectMigrateUnpaidLast(nc, nc.tenants[2], M(1)), S.projectMigrateUnpaidLast(d, d.tenants[2], M(1))], [0, 230]);
    const d2 = oldWay(); d2.accountTemplates = [PT({ project: { defaultInstallments: 3 } })];
    t.eq('no default total on the definition → refused', /סך לדייר/.test(S.planProjectMigrate(d2, 'P', {}).error), true);
    t.eq('not a project → refused', S.planProjectMigrate(Object.assign(oldWay(), { accountTemplates: [{ id: 'T1', label: 'ביטוח', type: 'fixed', amount: 50 }] }), 'T1', {}).ok, false);
    const before = JSON.stringify(d); S.planProjectMigrate(d, 'P', {});
    t.eq('the plan writes nothing', JSON.stringify(d), before);
  }

  t.section('v2.14.87 (P1ב) — commit: ועד debt down, project account with paidBefore, log; money untouched');
  {
    const d = oldWay();
    const keep = JSON.stringify([d.sentLog, d.paymentHistory, d.closedMonths]);
    const p = S.planProjectMigrate(d, 'P', { rows: { '5': { include: true }, '7': { include: false } } });
    const c = S.commitProjectMigrate(d, p, '2026-12-01T08:00:00.000Z');
    t.eq('moved 5', c.moved, 5);
    t.eq('opening debts after (7 unticked → untouched)', d.tenants.map(x => x.openingDebt), [0, 0, 230, 230, 0, 0, 2250]);
    const a2 = d.tenants[1].extraAccounts[0];
    t.eq('account: project block with paidBefore + migrated part', a2.project, { total: 2250, installments: 3, startMonth: M(1), paidBefore: 1000, migratedFromOpeningDebt: 1250 });
    t.eq('account opening debt 0; schedule Σ = part', [a2.openingDebt, [1, 2, 3, 4].reduce((s, i) => s + S.extraAmountForMonth(d, a2, M(i)), 0)], [0, 1250]);
    t.eq('sentLog / paymentHistory / closedMonths byte-identical', JSON.stringify([d.sentLog, d.paymentHistory, d.closedMonths]), keep);
    const log = d.projectMigrations[0];
    t.eq('log: per member before/after/part', [log.tplId, log.mk, log.at, log.rows.map(r => [r.tid, r.odBefore, r.odAfter, r.part])],
      ['P', M(1), '2026-12-01T08:00:00.000Z', [['1', 2250, 0, 2250], ['2', 1250, 0, 1250], ['3', 2480, 230, 2250], ['4', 238, 230, 8], ['5', 2250, 0, 2250]]]);
    t.eq('idempotent: commit the same plan again → 0, no second log', [S.commitProjectMigrate(d, p).moved, d.projectMigrations.length], [0, 1]);
    const v = S.projectStatusView(d, 'P');
    const r2 = v.rows.find(r => r.tid === '2'), r4 = v.rows.find(r => r.tid === '4');
    t.eq('status: paid = paidBefore, remaining = part', [r2.paid, r2.remaining, r2.paidBefore, r4.paid, r4.remaining], [1000, 1250, 1000, 2242, 8]);
    t.eq('status summary + migration info', [v.summary.total, v.summary.paid, v.summary.remaining, v.migration.count, v.migration.canUndo], [11250, 3242, 8008, 5, true]);
    t.eq('the ועד split of the active month is untouched by the move', S.extraAccountSplit(d, d.tenants[2], d.tenants[2].extraAccounts[0], M(1), heb(M(1))).charge, 750);
    const d2 = oldWay(); const p2 = S.planProjectMigrate(d2, 'P', {}); d2.tenants[0].openingDebt = 100;
    t.eq('belt: debt changed between preview and commit → that member skipped', [S.commitProjectMigrate(d2, p2).moved, d2.tenants[0].openingDebt, (d2.tenants[0].extraAccounts || []).length], [4, 100, 0]);
  }

  t.section('v2.14.87 (P1ב, נ4) — one-level undo, blocked after any change');
  {
    const fresh = () => { const d = oldWay(); S.commitProjectMigrate(d, S.planProjectMigrate(d, 'P', {})); return d; };
    const d = fresh();
    const u = S.planProjectMigrateUndo(d, 'P');
    t.eq('undo possible', [u.ok, u.canUndo, u.count], [true, true, 5]);
    S.commitProjectMigrateUndo(d, u);
    t.eq('undo: opening debts back, accounts gone, entry undone', [d.tenants.map(x => x.openingDebt), d.tenants.some(x => (x.extraAccounts || []).length), d.projectMigrations[0].undone], [[2250, 1250, 2480, 238, 2250, 0, 2250], false, true]);
    t.eq('second undo → nothing to undo', S.planProjectMigrateUndo(d, 'P').error, 'אין העברה לביטול');
    const blk = mut => { const x = fresh(); mut(x); const pl = S.planProjectMigrateUndo(x, 'P'); return [pl.canUndo, pl.blocks.join(' | ')]; };
    t.eq('blocked: a month closed since', blk(x => x.closedMonths.push(M(1)))[1], 'נסגר חודש מאז ההעברה');
    t.eq('blocked: opening debt changed', blk(x => { x.tenants[0].openingDebt = 5; }), [false, 'דייר1: חוב הפתיחה שונה']);
    t.eq('blocked: schedule changed (✏️)', blk(x => S.commitProjectChange(x, S.planProjectChange(x, 1, x.tenants[0].extraAccounts[0].id, { installments: 5 }))), [false, 'דייר1: הלוח שונה']);
    t.eq('blocked: a payment on the project', blk(x => { x.sentLog['2__acc__' + x.tenants[1].extraAccounts[0].id + '_' + heb(M(1))] = MP(416); }), [false, 'דייר2: נרשם תשלום או תזכורת']);
    t.eq('blocked: a reminder on the project', blk(x => { x.sentLog['2__acc__' + x.tenants[1].extraAccounts[0].id + '_' + heb(M(1))] = 'sent_2026'; })[0], false);
    t.eq('blocked: account removed', blk(x => { x.tenants[0].extraAccounts = []; }), [false, 'דייר1: החשבון נמחק']);
    t.eq('a blocked undo does not commit', (() => { const x = fresh(); x.closedMonths.push(M(1)); S.commitProjectMigrateUndo(x, S.planProjectMigrateUndo(x, 'P')); return x.tenants[0].openingDebt; })(), 0);
    t.eq('another project\'s undo → refused', /פרויקט אחר/.test(S.planProjectMigrateUndo(fresh(), 'Q').error), true);
    const sv = fresh(); sv.closedMonths.push(M(1));
    t.eq('status: migration shown, undo blocked with reason', [sv && S.projectStatusView(sv, 'P').migration.canUndo, S.projectStatusView(sv, 'P').migration.blocks], [false, ['נסגר חודש מאז ההעברה']]);
  }

  t.section('v2.14.87 (P1ב) — the next REAL closes after the move: ועד and project apart');
  {
    const d = oldWay();
    S.commitProjectMigrate(d, S.planProjectMigrate(d, 'P', {}));
    paidMain(d, 1, M(1), 230);
    lib.loadCloseMonth(d).runForBuilding(d, M(1), heb(M(1)));
    const closeExtra = lib.loadCloseExtra();
    d.tenants.forEach(x => closeExtra(d, x, M(1)));
    t.eq('member 1 paid ועד, not the installment → ועד 0, project carried 750', [d.tenants[0].openingDebt, d.tenants[0].extraAccounts[0].openingDebt], [0, 750]);
    t.eq('member 3 (230 ועד left) paid nothing → ועד 460, project 750', [d.tenants[2].openingDebt, d.tenants[2].extraAccounts[0].openingDebt], [460, 750]);
  }

  // ── REAL routes ──────────────────────────────────────────────────
  const bodyOf = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head); return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const AF = Object.getPrototypeOf(async function () {}).constructor;
  const run = async (head, d, req) => {
    const saves = []; let out;
    const g = Object.assign({}, S, { loadTenantData: () => d, saveTenantData: (id, p) => { saves.push(Object.keys(p).sort()); Object.assign(d, J(p)); } });
    const names = Object.keys(g);
    await new AF(...names, 'req', 'res', bodyOf(head))(...names.map(n => g[n]), Object.assign({ params: {}, body: {}, query: {}, user: { tenantId: 'B' } }, req),
      { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const MIG = "app.post('/api/account-templates/:id/project-migrate', authMiddleware, (req, res) => {";
  const UNDO = "app.post('/api/account-templates/:id/project-migrate-undo', authMiddleware, (req, res) => {";

  t.section('v2.14.87 (P1ב) — REAL routes: dryRun default, commit re-plans, saves only tenants + log');
  {
    const d = oldWay(); const before = JSON.stringify(d);
    const dry = await run(MIG, d, { params: { id: 'P' } });
    t.eq('migrate: dryRun DEFAULT → nothing saved', [dry.out.dryRun, dry.out.add, dry.saves.length, JSON.stringify(d) === before], [true, 5, 0, true]);
    const bad = await run(MIG, d, { params: { id: 'P' }, body: { dryRun: false, rows: { '1': { part: 9999 } } } });
    t.eq('commit with an error row → refused, nothing saved', [bad.out.ok, bad.saves.length], [false, 0]);
    const c = await run(MIG, d, { params: { id: 'P' }, body: { dryRun: false } });
    t.eq('commit → moved 5, saves tenants + projectMigrations only', [c.out.moved, c.saves], [5, [['projectMigrations', 'tenants']]]);
    const ud = await run(UNDO, d, { params: { id: 'P' } });
    t.eq('undo: dryRun DEFAULT', [ud.out.dryRun, ud.out.canUndo, ud.saves.length], [true, true, 0]);
    const uc = await run(UNDO, d, { params: { id: 'P' }, body: { dryRun: false } });
    t.eq('undo commit → restored', [uc.out.undone, uc.saves, d.tenants.map(x => x.openingDebt)], [5, [['projectMigrations', 'tenants']], [2250, 1250, 2480, 238, 2250, 0, 2250]]);
    const d2 = oldWay(); await run(MIG, d2, { params: { id: 'P' }, body: { dryRun: false } }); d2.closedMonths.push(M(1));
    const ub = await run(UNDO, d2, { params: { id: 'P' }, body: { dryRun: false } });
    t.eq('blocked undo → error with the reason, nothing saved', [ub.out.ok, /נסגר חודש/.test(ub.out.error), ub.saves.length], [false, true, 0]);
    t.eq('POST /api/data never carries projectMigrations (server-owned)', /app\.post\('\/api\/data'[^\n]*\n  if \(req\.body && 'projectMigrations' in req\.body\) delete req\.body\.projectMigrations;/.test(src), true);
  }
};

// ════════════════════════════════════════════════════════════════
// v2.14.88 (P2) — a combined transfer: ועד + project (manual import + manual mark)
// Rule (Tal 11.11): keyword without "ועד" → project; else ועד first (month + old debt,
// net of credit), the rest to the project up to its balance, then ועד credit.
// ════════════════════════════════════════════════════════════════
const v2_14_88_async = async () => {
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  const HM = S.HEBREW_MONTHS;
  const EM = 'נובמבר', MK = S.getMonthKey({ manualMonth: EM });
  const M = n => S.crMonthAdd(MK, n);
  const heb = mk => HM[Number(String(mk).slice(5)) - 1];
  const BK = (a, p) => 'bank_import_2026-11-08T10:00:00.000Z_' + a + '_payer_' + (p || 'x');
  const PT = o => Object.assign({ id: 'P', label: 'שיפוץ לובי', type: 'fixed', frequency: 'monthly', amount: 0, notify: { mode: 'separate' },
    project: { startMonth: MK, defaultInstallments: 3, defaultTotal: 2250, noteKeyword: 'שיפוץ, לובי' } }, o);
  const mem = (id, od, o) => Object.assign({ id, name: 'דייר' + id, aptNumber: String(id), phone: '05011111' + id, openingDebt: od, customAmount: 250,
    personalTariffs: [{ rate: 250, startDate: '2000-01-01', endDate: null }] }, o);
  const fx = () => {
    const d = { config: { amount: 250, manualMonth: EM }, closedMonths: [M(-1)], closedMonthsExtra: [M(-1)], paymentHistory: {}, sentLog: {},
      defaultTariffs: [{ rate: 250, startDate: '2000-01-01', endDate: null }], accountTemplates: [PT()],
      tenants: [mem(1, 0), mem(2, 0), mem(3, -100), mem(4, 500), mem(5, 0), mem(6, 0)] };
    S.commitProjectApply(d, S.planProjectApply(d, 'P', { rows: { '6': { include: false } } }));
    d.tenants[4].extraAccounts[0].suspended = true;
    return d;
  };
  const T = (d, id) => d.tenants.find(x => x.id === id);
  const acc = (d, id) => T(d, id).extraAccounts[0];
  const plan = (d, id, rows, mk) => S.planProjectAllocation(d, T(d, id), rows, mk || MK);
  const VP = p => [p.split, p.vaad, p.project];

  t.section('v2.14.88 (P2) — the allocation rule (planProjectAllocation, read-only)');
  {
    const d = fx(); const before = JSON.stringify(d);
    t.eq('fixture: 5 project accounts, member 6 has none', d.tenants.map(x => (x.extraAccounts || []).length), [1, 1, 1, 1, 1, 0]);
    t.eq('keyword list: comma / semicolon, trimmed, deduped, 1-letter dropped', S.projectKeywordList({ project: { noteKeyword: 'שיפוץ, לובי;x ,  שיפוץ' } }), ['שיפוץ', 'לובי']);
    t.eq('no keyword: ועד 250 first, the rest (1000) to the project', VP(plan(d, 1, [{ amount: 1250, note: '(ועד בית (הערת לקוח' }])), [true, 250, 1000]);
    const lil = plan(d, 1, [{ amount: 1250, note: '1000 שח שיפוץ 250 ועד בית' }]);
    t.eq('keyword + "ועד" in the same note → the normal rule (לילך)', [VP(lil), lil.keywordWithVaad, lil.keyword], [[true, 250, 1000], true, 'שיפוץ']);
    const kw = plan(d, 1, [{ amount: 1250, note: 'לובי' }]);
    t.eq('keyword alone → the WHOLE row to the project', [VP(kw), kw.keywordAmount, kw.keyword], [[true, 0, 1250], 1250, 'לובי']);
    t.eq('one prefix letter is the same word ("הלובי")', VP(plan(d, 1, [{ amount: 1250, note: 'תשלום הלובי' }])), [true, 0, 1250]);
    t.eq('a longer word is not the keyword ("לוביסט") → normal rule', VP(plan(d, 1, [{ amount: 1250, note: 'לוביסט' }])), [true, 250, 1000]);
    const cap = plan(d, 1, [{ amount: 3000, note: 'לשיפוץ' }]);
    t.eq('keyword above the project balance → project 2250, rest by the rule: ועד 250 + credit 500', [VP(cap), cap.credit, cap.projectRemaining], [[true, 750, 2250], 500, 2250]);
    t.eq('old ועד debt is covered BEFORE the project (500 + 250 → project 500)', VP(plan(d, 4, [{ amount: 1250, note: '' }])), [true, 750, 500]);
    t.eq('ועד credit nets first (−100 → ועד owes 150)', [VP(plan(d, 3, [{ amount: 1250, note: '' }])), plan(d, 3, [{ amount: 1250, note: '' }]).vaadOwed], [[true, 150, 1100], 150]);
    const mir = plan(d, 2, [{ amount: 230, note: 'ועד נובמבר' }, { amount: 20, note: 'השלמה ועד' }]);
    t.eq('230 + 20 (two rows) = the ועד → no split', [VP(mir), mir.reason], [[false, 250, 0], 'noRemainder']);
    const no = plan(d, 6, [{ amount: 500, note: 'שיפוץ' }]);
    t.eq('keyword, member without a project → ועד + note (P2.5-A)', [VP(no), no.reason, no.keywordIgnored, no.keyword], [[false, 500, 0], 'noProject', true, 'שיפוץ']);
    t.eq('suspended project account → no split', [plan(d, 5, [{ amount: 1250 }]).split, plan(d, 5, [{ amount: 1250 }]).reason], [false, 'suspended']);
    t.eq('not the active month → no split', [plan(d, 1, [{ amount: 1250 }], M(-1)).split, plan(d, 1, [{ amount: 1250 }], M(-1)).reason], [false, 'notActiveMonth']);
    const dc = fx(); dc.closedMonthsExtra.push(MK);
    t.eq('active month closed for the accounts → no split', plan(dc, 1, [{ amount: 1250 }]).reason, 'closed');
    const dp = fx(); dp.sentLog['1__acc__' + acc(dp, 1).id + '_' + EM] = BK(750);
    t.eq('installment already paid this month → balance 1500, prepay continues', [VP(plan(dp, 1, [{ amount: 2000 }])), plan(dp, 1, [{ amount: 2000 }]).credit], [[true, 500, 1500], 250]);
    const dv = fx(); dv.sentLog['1_' + EM] = BK(250);
    t.eq('ועד already paid this month → the whole transfer to the project', VP(plan(dv, 1, [{ amount: 1000 }])), [true, 0, 1000]);
    const dd = fx(); dd.sentLog['1__acc__' + acc(dd, 1).id + '_' + EM] = BK(2250);
    t.eq('project fully paid → no split (rest = ועד credit)', [plan(dd, 1, [{ amount: 1250 }]).split, plan(dd, 1, [{ amount: 1250 }]).reason], [false, 'done']);
    t.eq('the plan writes nothing', JSON.stringify(d) === before, true);
  }

  // The REAL POST /api/data sentLog-sync block, with projectAllocations (req._projAllocs).
  const pd = src.slice(src.indexOf("app.post('/api/data', authMiddleware, (req, res) => {"));
  const blk = pd.slice(pd.indexOf('  if (req.body.sentLog) {'), pd.indexOf('  if (_undoPrev) {'));
  const sync = (disk, newKeys, allocs) => {
    const body = { sentLog: Object.assign({}, disk.sentLog, newKeys), bankMonthOverride: MK };
    let status = 200, out = null;
    const res = { status(c) { status = c; return this; }, json(o) { out = o; return o; } };
    new Function('req', 'res', 'loadTenantData', 'seedTariffsIfMissing', 'getMonthKey', 'hebMonthToMonthKey', 'sentLogMonthKey', 'sentLogStaleKeys', 'crMonthAdd', 'paymentRateForMonth', 'recordPayment',
      'validateProjectAllocations', 'writeProjectAllocations', 'console', blk)
      ({ body, user: { tenantId: 'B' }, _projAllocs: allocs || null }, res, () => JSON.parse(JSON.stringify(disk)), S.seedTariffsIfMissing, S.getMonthKey, S.hebMonthToMonthKey, S.sentLogMonthKey, S.sentLogStaleKeys, S.crMonthAdd,
        S.paymentRateForMonth, S.recordPayment, S.validateProjectAllocations, S.writeProjectAllocations, { error() {}, log() {} });
    if (status !== 200) return { status, out, body };
    const prev = JSON.parse(JSON.stringify(disk));
    disk.sentLog = body.sentLog; disk.paymentHistory = body.paymentHistory;
    if (body.tenants) disk.tenants = body.tenants; if (body.defaultTariffs) disk.defaultTariffs = body.defaultTariffs;
    return { status, out, body, prev };
  };
  const AL = (d, id, o) => Object.assign({ tenantId: id, accId: acc(d, id).id, month: MK, total: 1250, vaad: 250, project: 1000, kind: 'bank', payerName: 'ליעד רוני' }, o);
  const pk = (d, id) => id + '__acc__' + acc(d, id).id;

  t.section('v2.14.88 (P2) — POST /api/data writes the project part in the SAME save (REAL sync block)');
  {
    const d = fx();
    const r = sync(d, { ['1_' + EM]: BK(250, 'ליעד רוני') }, [AL(d, 1)]);
    t.eq('saved', r.status, 200);
    t.eq('ועד key = 250 (the ועד part only)', S.parseSentLogAmount(d.sentLog['1_' + EM]), 250);
    t.eq('project key = 1000, bank_import, payer kept', [S.parseSentLogAmount(d.sentLog[pk(d, 1) + '_' + EM]), /^bank_import_.*_payer_ליעד רוני$/.test(d.sentLog[pk(d, 1) + '_' + EM])], [1000, true]);
    const rec = d.paymentHistory[pk(d, 1)].find(x => x.month === MK);
    t.eq('project history: one record, charge 750, paid 1000, split receipt', [d.paymentHistory[pk(d, 1)].length, rec.amount, rec.paidAmount, rec.paid, rec.projectSplit], [1, 750, 1000, true, { total: 1250, vaad: 250, project: 1000 }]);
    t.eq('ועד history: recordPayment 250 (sanctioned path)', d.paymentHistory['1'].find(x => x.month === MK).paidAmount, 250);
    t.eq('member view after: paid 1000, remaining 1250', [S.projectMemberView(d, T(d, 1), acc(d, 1), MK, EM).paid, S.projectMemberView(d, T(d, 1), acc(d, 1), MK, EM).remaining], [1000, 1250]);
    const r2 = sync(d, {}, [AL(d, 1, { total: 1250, vaad: 0, project: 1250, payerName: 'x' })]);
    t.eq('a second import ADDS to the project month (1000 + 1250 = 2250), one record', [r2.status, S.parseSentLogAmount(d.sentLog[pk(d, 1) + '_' + EM]), d.paymentHistory[pk(d, 1)].length], [200, 2250, 1]);
    t.eq('vaad 0 → the ועד key untouched', S.parseSentLogAmount(d.sentLog['1_' + EM]), 250);
    const plain = fx(); const rp = sync(plain, { ['2_' + EM]: BK(250) }, null);
    t.eq('no allocations → exactly the old save (no account keys)', [rp.status, Object.keys(plain.sentLog).filter(k => k.includes('__acc__')).length], [200, 0]);
  }

  t.section('v2.14.88 (P2) — the server refuses a split that no longer fits (whole save, nothing written)');
  {
    const bad = (mut, keys) => { const d = fx(); const before = JSON.stringify(d); const a = AL(d, 1); const k = keys || { ['1_' + EM]: BK(250) }; const o = mut(d, a, k) || [a]; const r = sync(d, k, o); return [r.status, r.out && r.out.ok, JSON.stringify(d) === before, (r.out && r.out.error) || '']; };
    let x = bad((d, a) => { a.project = 900; });
    t.eq('sum ≠ total → 400', [x[0], x[1], x[2], /≠ הסכום/.test(x[3])], [400, false, true, true]);
    x = bad((d, a, k) => { a.total = 3250; a.project = 3000; k['1_' + EM] = BK(250); });
    t.eq('project above the balance → 400', [x[0], /יותר מיתרת הפרויקט/.test(x[3])], [400, true]);
    x = bad((d, a) => { a.month = M(-1); });
    t.eq('not the active month → 400', [x[0], /רק בחודש הפעיל/.test(x[3])], [400, true]);
    x = bad(d => { acc(d, 1).suspended = true; });
    t.eq('project account suspended → 400', [x[0], /לא פעיל/.test(x[3])], [400, true]);
    x = bad((d, a, k) => { k['1_' + EM] = BK(1250); });
    t.eq('ועד key holds the WHOLE sum (page wrote the old way) → 400', [x[0], /סכום הוועד לא תואם/.test(x[3])], [400, true]);
    x = bad((d, a, k) => { a.vaad = 0; a.project = 1250; });
    t.eq('vaad 0 but the ועד key changed → 400', [x[0], /ללא שינוי/.test(x[3])], [400, true]);
    x = bad((d, a) => [a, Object.assign({}, a)]);
    t.eq('same member twice → 400', [x[0], /פעמיים/.test(x[3])], [400, true]);
    x = bad(d => { d.closedMonths.push(MK); });
    t.eq('active month closed → 400', [x[0], /סגור/.test(x[3])], [400, true]);
    x = bad((d, a) => { d.sentLog['1_' + EM] = 'manual_paid_2026-11-01T00:00:00.000Z_amount_250'; a.kind = 'manual'; }, { ['1_' + EM]: 'manual_paid_2026-11-09T00:00:00.000Z_amount_250' });
    t.eq('manual mark on a month already paid → 400', [x[0], /כבר סומן/.test(x[3])], [400, true]);
    const d = fx(); d.sentLog['1_' + EM] = BK(100);
    const r = sync(d, { ['1_' + EM]: BK(350) }, [AL(d, 1)]);
    t.eq('bank: ועד ADDS to an earlier import (100 + 250 = 350) → accepted', [r.status, S.parseSentLogAmount(d.sentLog['1_' + EM])], [200, 350]);
  }

  t.section('v2.14.88 (P2) — manual mark (kind manual) + undo covers BOTH accounts');
  {
    const d = fx();
    const r = sync(d, { ['1_' + EM]: 'manual_paid_2026-11-09T00:00:00.000Z_amount_250' }, [AL(d, 1, { kind: 'manual' })]);
    t.eq('manual: ועד manual_paid 250, project manual_paid 1000, type manual', [r.status, S.parseSentLogAmount(d.sentLog['1_' + EM]), /^manual_paid_.*_amount_1000$/.test(d.sentLog[pk(d, 1) + '_' + EM]), d.paymentHistory[pk(d, 1)][0].type], [200, 250, true, 'manual']);
    const d2 = fx(); const prev = JSON.parse(JSON.stringify(d2));
    const r2 = sync(d2, { ['1_' + EM]: BK(250) }, [AL(d2, 1)]);
    const u = S.buildImportUndo(prev, r2.body, { source: 'manual', month: MK });
    t.eq('undo record lists the ועד AND the project key, both histories', [Object.keys(u.sentLogBefore).sort(), Object.keys(u.phBefore).sort()], [['1_' + EM, pk(d2, 1) + '_' + EM].sort(), ['1', pk(d2, 1)].sort()]);
    d2.lastImportUndo = u;
    const ur = lib.loadUndoRoute(d2, {});
    t.eq('↩️ undo → both accounts back to before', [ur.result && ur.result.ok, d2.sentLog['1_' + EM] || null, d2.sentLog[pk(d2, 1) + '_' + EM] || null, (d2.paymentHistory[pk(d2, 1)] || []).length], [true, null, null, 0]);
  }

  t.section('v2.14.88 (P2) — the REAL closes keep ועד and project apart (prepay = project credit)');
  {
    const d = fx();
    sync(d, { ['1_' + EM]: BK(250) }, [AL(d, 1)]);
    sync(d, { ['4_' + EM]: BK(750) }, [AL(d, 4, { vaad: 750, project: 500 })]);
    lib.loadCloseMonth(d).runForBuilding(d, MK, EM);
    const closeExtra = lib.loadCloseExtra();
    d.tenants.forEach(x => closeExtra(d, x, MK));
    t.eq('member 1: ועד 0; project 1000 − 750 → credit 250', [T(d, 1).openingDebt, acc(d, 1).openingDebt], [0, -250]);
    t.eq('member 4: old ועד debt 500 cleared by the ועד part; project short 250', [T(d, 4).openingDebt, acc(d, 4).openingDebt], [0, 250]);
    d.config.manualMonth = heb(M(1)); d.closedMonths.push(MK); d.closedMonthsExtra.push(MK);
    const v1 = S.projectMemberView(d, T(d, 1), acc(d, 1), M(1), heb(M(1)));
    t.eq('next month: member 1 owes 500 (750 − 250 credit), remaining 1250', [v1.owedNow, v1.remaining], [500, 1250]);
  }

  // ── REAL route ──────────────────────────────────────────────────
  const bodyOf = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head); return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const AF = Object.getPrototypeOf(async function () {}).constructor;
  const run = async (head, d, req) => {
    const saves = []; let out;
    const g = Object.assign({}, S, { loadTenantData: () => d, saveTenantData: (id, p) => { saves.push(Object.keys(p).sort()); } });
    const names = Object.keys(g);
    await new AF(...names, 'req', 'res', bodyOf(head))(...names.map(n => g[n]), Object.assign({ params: {}, body: {}, query: {}, user: { tenantId: 'B' } }, req),
      { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const PLAN = "app.post('/api/project-allocation-plan', authMiddleware, (req, res) => {";
  t.section('v2.14.88 (P2) — REAL route: POST /api/project-allocation-plan (read-only)');
  {
    const d = fx();
    const r = await run(PLAN, d, { body: { month: MK, items: [{ tenantId: 1, rows: [{ amount: 1250, note: 'ועד' }] }, { tenantId: 6, rows: [{ amount: 250 }] }, { tenantId: 999, rows: [] }] } });
    t.eq('plans per known member, nothing saved', [r.out.ok, r.out.hasProject, r.out.items.map(VP), r.saves.length], [true, true, [[true, 250, 1000], [false, 250, 0]], 0]);
    const nd = fx(); nd.accountTemplates = [];
    const r2 = await run(PLAN, nd, { body: { items: [{ tenantId: 1, rows: [{ amount: 1250 }] }] } });
    t.eq('a building without a project → hasProject false, no items', [r2.out.hasProject, r2.out.items.length], [false, 0]);
    t.eq('POST /api/data drops projectAllocations from the body (never persisted)', /if \(req\.body && 'projectAllocations' in req\.body\) delete req\.body\.projectAllocations;/.test(src), true);
    t.eq('POST /api/data: allocations without sentLog → 400', /if \(req\._projAllocs && !req\.body\.sentLog\) return res\.status\(400\)/.test(src), true);
  }
};

// ════════════════════════════════════════════════════════════════
// v2.14.89 — collection report: account filter ("סוג חשבון")
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.89 — buildCollectionReport({account}) counts ONE account');
  const EM = 'נובמבר', MK = S.getMonthKey({ manualMonth: EM });
  const d = { config: { amount: 250, manualMonth: EM }, closedMonths: [], closedMonthsExtra: [], paymentHistory: {}, sentLog: {},
    defaultTariffs: [{ rate: 250, startDate: '2000-01-01', endDate: null }],
    accountTemplates: [{ id: 'P', label: 'שיפוץ לובי', type: 'fixed', frequency: 'monthly', amount: 0, notify: { mode: 'separate' }, project: { startMonth: MK, defaultInstallments: 3, defaultTotal: 2250 } }],
    tenants: [1, 2, 3].map(i => ({ id: i, name: 'דייר' + i, aptNumber: String(i), openingDebt: 0, customAmount: 250, personalTariffs: [{ rate: 250, startDate: '2000-01-01', endDate: null }] })) };
  S.commitProjectApply(d, S.planProjectApply(d, 'P', { rows: { '3': { include: false } } }));
  d.sentLog['1_' + EM] = 'bank_import_2026-11-08T10:00:00.000Z_250_payer_x';
  d.sentLog['1__acc__' + d.tenants[0].extraAccounts[0].id + '_' + EM] = 'bank_import_2026-11-08T10:00:00.000Z_1000_payer_x';
  const all = S.buildCollectionReport(d, { from: MK, to: MK });
  const pk = 'x:שיפוץ לובי';
  t.eq('options: every account of the building (main first)', all.accountOptions, [{ key: 'main', label: null }, { key: pk, label: 'שיפוץ לובי' }]);
  t.eq('no filter → account null, both rows', [all.account, all.accounts.map(a => a.key)], [null, ['main', pk]]);
  const m = S.buildCollectionReport(d, { from: MK, to: MK, account: 'main' });
  const p = S.buildCollectionReport(d, { from: MK, to: MK, account: pk });
  t.eq('main only: charged 750, paid 250, one account row', [m.account, m.totals.charged, m.totals.paid, m.accounts.map(a => a.key), m.members.length], ['main', 750, 250, ['main'], 3]);
  t.eq('project only: charged 1500, paid 1000, no ועד row, member without the project dropped', [p.totals.charged, p.totals.paid, p.accounts.map(a => a.key), p.members.map(x => x.id).sort()], [1500, 1000, [pk], [1, 2]]);
  t.eq('filtered parts add up to the whole (charged / paid / debt / credit)', [m.totals.charged + p.totals.charged, m.totals.paid + p.totals.paid, m.totals.balanceDebt + p.totals.balanceDebt, m.totals.balanceCredit + p.totals.balanceCredit],
    [all.totals.charged, all.totals.paid, all.totals.balanceDebt, all.totals.balanceCredit]);
  t.eq('member balance = that account only (דייר1: project credit 250, no ועד)', p.members.find(x => x.id === 1).balance, { debt: 0, credit: 250, accounts: [{ key: pk, label: 'שיפוץ לובי', debt: 0, credit: 250 }] });
  t.eq('monthly series filtered too', [p.monthly[0].charged, Object.keys(p.monthly[0].byAccount)], [1500, [pk]]);
  const one = S.buildCollectionReport(d, { from: MK, to: MK, account: pk, tenantId: 3 });
  t.eq('a requested member without the account is still returned (empty)', [one.member && one.member.id, one.member && one.member.charged], [3, 0]);
  t.eq('unknown account → empty report, nothing thrown', [S.buildCollectionReport(d, { from: MK, to: MK, account: 'x:אין' }).totals.charged], [0]);
  const src89 = require('./test-lib').readSource('server.js');
  t.eq('route: account must be main or x:<label>; passed through', /const account = \/\^\(main\|x:\.\{1,120\}\)\$\/\.test\(String\(req\.query\.account \|\| ''\)\)/.test(src89) && /allRows: req\.query\.rows === 'all', account \}\)/.test(src89), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.90 — payer message: {דירה} + {התקדמות} (project progress) + new default
// ════════════════════════════════════════════════════════════════
{
  t.section('v2.14.90 — {דירה}: the org unit word + the member unit');
  t.eq('vaad: "דירה 6"', S.payerUnitText({ config: {} }, { name: 'אורי', aptNumber: '6' }), 'דירה 6');
  t.eq('kibbutz: "גוש/חלקה 12/4"', S.payerUnitText({ config: { orgType: 'kibbutz' } }, { name: 'אבי', gushChelka: '12/4' }), 'גוש/חלקה 12/4');
  t.eq('label override is used', S.payerUnitText({ config: { labelOverrides: { he: { unit: 'יחידה' } } } }, { name: 'x', aptNumber: '3' }), 'יחידה 3');
  t.eq('no unit → the member name', S.payerUnitText({ config: {} }, { name: 'חבר1' }), 'חבר1');

  t.section('v2.14.90 — {התקדמות}: one 📊 line per ACTIVE project account (consumed from projectMemberView)');
  const EM = 'נובמבר', MK = S.getMonthKey({ manualMonth: EM });
  const fx = () => {
    const d = { config: { amount: 250, manualMonth: EM }, closedMonths: [], closedMonthsExtra: [], paymentHistory: {}, sentLog: {},
      defaultTariffs: [{ rate: 250, startDate: '2000-01-01', endDate: null }],
      accountTemplates: [{ id: 'P', label: 'שיפוץ לובי', type: 'fixed', frequency: 'monthly', amount: 0, notify: { mode: 'separate' }, project: { startMonth: MK, defaultInstallments: 3, defaultTotal: 2250 } },
                         { id: 'B', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50, notify: { mode: 'separate' } }],
      tenants: [6, 12].map(n => ({ id: n, name: 'אורי', aptNumber: String(n), phone: '0544825217', openingDebt: 0, customAmount: 250, personalTariffs: [{ rate: 250, startDate: '2000-01-01', endDate: null }] })) };
    S.commitProjectApply(d, S.planProjectApply(d, 'P', {}));
    return d;
  };
  const d = fx(); const T6 = d.tenants[0], acc6 = T6.extraAccounts[0];
  t.eq('nothing paid: full line', S.payerProgressText(d, T6, [acc6], MK, EM), '\n📊 שיפוץ לובי: שולם ₪0 מתוך ₪2250 · נותר לתשלום ₪2250 · נותרו 3 תשלומים');
  d.sentLog['6__acc__' + acc6.id + '_' + EM] = 'bank_import_2026-11-08T10:00:00.000Z_1000_payer_x';
  t.eq('1000 paid (750 due + 250 ahead): paid / remaining / 2 left', S.payerProgressText(d, T6, [acc6], MK, EM), '\n📊 שיפוץ לובי: שולם ₪1000 מתוך ₪2250 · נותר לתשלום ₪1250 · נותרו 2 תשלומים');
  const d1 = fx(); d1.tenants[0].extraAccounts[0].openingDebt = -1492;   // חנה-like: one installment of 8 left later
  const v1 = S.projectMemberView(d1, d1.tenants[0], d1.tenants[0].extraAccounts[0], MK, EM);
  t.eq('one installment left → "נותר תשלום אחרון"', S.payerProgressText(d1, d1.tenants[0], d1.tenants[0].extraAccounts[0] ? [d1.tenants[0].extraAccounts[0]] : [], MK, EM).endsWith(v1.left === 1 ? ' · נותר תשלום אחרון' : ' · נותרו ' + v1.left + ' תשלומים'), true);
  const dOne = fx(); S.commitProjectChange(dOne, S.planProjectChange(dOne, 6, dOne.tenants[0].extraAccounts[0].id, { total: 2250, installments: 1 }));
  t.eq('a single installment left → "נותר תשלום אחרון" (not "נותרו 1")', S.payerProgressText(dOne, dOne.tenants[0], [dOne.tenants[0].extraAccounts[0]], MK, EM), '\n📊 שיפוץ לובי: שולם ₪0 מתוך ₪2250 · נותר לתשלום ₪2250 · נותר תשלום אחרון');
  const dd = fx(); dd.sentLog['6__acc__' + dd.tenants[0].extraAccounts[0].id + '_' + EM] = 'bank_import_2026-11-08T10:00:00.000Z_2250_payer_x';
  t.eq('project done → no line', S.payerProgressText(dd, dd.tenants[0], [dd.tenants[0].extraAccounts[0]], MK, EM), '');
  t.eq('a non-project account → no line', S.payerProgressText(d, T6, [{ id: 'b1', label: 'ביטוח', templateId: 'B', active: true }], MK, EM), '');

  t.section('v2.14.90 — two apartments, one owner: two DIFFERENT messages (default template)');
  const dm = fx();
  const msg = n => S.planMemberMessages(dm, dm.tenants.find(x => x.id === n), { tenantDataId: 'B', month: EM, mk: MK, amount: 250, mainTmpl: '', payerTmpl: undefined }).filter(m => m.kind === 'payer').map(m => m.msg)[0];
  t.eq('apt 6', msg(6), 'שלום אורי!\nתזכורת לתשלום עבור דירה 6 לחודש נובמבר:\n• שיפוץ לובי: *750 ₪*\n📊 שיפוץ לובי: שולם ₪0 מתוך ₪2250 · נותר לתשלום ₪2250 · נותרו 3 תשלומים\nסה"כ לתשלום לחודש נובמבר: *750 ₪*\n\nתודה!');
  t.eq('apt 12 differs only by the unit', msg(12), msg(6).replace('דירה 6', 'דירה 12'));
  const custom = S.planMemberMessages(dm, dm.tenants[0], { tenantDataId: 'B', month: EM, mk: MK, amount: 250, mainTmpl: '', payerTmpl: 'היי {שם}, {סה"כ}' }).filter(m => m.kind === 'payer')[0].msg;
  t.eq('a saved custom template without the new variables is unchanged', custom, 'היי אורי, 750');
  const withVars = S.planMemberMessages(dm, dm.tenants[0], { tenantDataId: 'B', month: EM, mk: MK, amount: 250, mainTmpl: '', payerTmpl: '{דירה}|{התקדמות}' }).filter(m => m.kind === 'payer')[0].msg;
  t.eq('custom template with both variables', withVars, 'דירה 6|\n📊 שיפוץ לובי: שולם ₪0 מתוך ₪2250 · נותר לתשלום ₪2250 · נותרו 3 תשלומים');
}

// ════════════════════════════════════════════════════════════════
// v2.14.100 — month-close LOG (when + how) + the payments-tab view
// ════════════════════════════════════════════════════════════════
{
  const lib = require('./test-lib');
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const M = lib.loadMonthCloseLog();
  const il = (y, mo, d, h, mi) => new Date(Date.UTC(y, mo - 1, d, h - 2, mi || 0));   // Israel winter time (UTC+2)

  t.section('v2.14.100 — noteMonthClose (server-owned log)');
  { const d = {};
    t.eq('cron stamp written', [M.noteMonthClose(d, '2026-10', 'main', 'cron', '2026-11-01T08:00:12.000Z'), d.monthCloseLog['2026-10'].main], [true, { at: '2026-11-01T08:00:12.000Z', source: 'cron' }]);
    M.noteMonthClose(d, '2026-10', 'extra', 'cron', '2026-11-01T08:05:00.000Z');
    t.eq('extra stamp kept next to main', Object.keys(d.monthCloseLog['2026-10']).sort(), ['extra', 'main']);
    M.noteMonthClose(d, '2026-10', 'main', 'manual', '2026-11-03T19:00:00.000Z');
    t.eq('a NEW close overwrites that part only', [d.monthCloseLog['2026-10'].main.source, d.monthCloseLog['2026-10'].extra.source], ['manual', 'cron']);
    t.eq('bad month / part / source refused, nothing written', [M.noteMonthClose(d, '2026-1', 'main', 'cron'), M.noteMonthClose(d, '2026-11', 'x', 'cron'), M.noteMonthClose(d, '2026-11', 'main', 'agent'), Object.keys(d.monthCloseLog)], [false, false, false, ['2026-10']]);
    const big = {}; for (let i = 0; i < 40; i++) M.noteMonthClose(big, (2023 + Math.floor(i / 12)) + '-' + String(i % 12 + 1).padStart(2, '0'), 'main', 'cron', '2026-01-01T00:00:00.000Z');
    t.eq('capped at 36 months (oldest dropped)', [Object.keys(big.monthCloseLog).length, Object.keys(big.monthCloseLog).sort()[0]], [36, '2023-05']);
    const junk = { monthCloseLog: [1, 2] }; M.noteMonthClose(junk, '2026-10', 'main', 'cron', '2026-11-01T08:00:00.000Z');
    t.eq('a non-object log is replaced', Object.keys(junk.monthCloseLog), ['2026-10']); }

  t.section('v2.14.100 — buildMonthCloseView (Israel time, server text)');
  { const base = () => ({ config: {}, tenants: [{ id: 1, name: 'א' }], closedMonths: ['2026-09', '2026-10'], closedMonthsExtra: [],
      monthCloseLog: { '2026-10': { main: { at: '2026-11-01T08:00:12.000Z', source: 'cron' } } } });
    const v = M.buildMonthCloseView(base(), il(2026, 11, 27, 9, 49));
    t.eq('line 1 = latest closed month, cron, IL time (UTC 08:00 → 10:00)', v.lines[0], { text: '🔒 סגירת חודש אוקטובר 2026: אוטומטית · 1.11.2026 10:00', tone: 'ok' });
    t.eq('line 2 = the open month + next close date', v.lines[1], { text: '⏳ חודש נובמבר 2026 פתוח — ייסגר אוטומטית ב-1.12.2026', tone: 'info' });
    t.eq('exactly 2 lines when the previous month is closed', v.lines.length, 2);
    t.eq('history newest first; a month closed before v2.14.100 → "לפני תיעוד"', v.history, [
      { mk: '2026-10', text: '🔒 סגירת חודש אוקטובר 2026: אוטומטית · 1.11.2026 10:00' },
      { mk: '2026-09', text: '🔒 סגירת חודש ספטמבר 2026: נסגר (לפני תיעוד)' }]);
    t.eq('lastClosed', v.lastClosed, '2026-10');
    const m = base(); m.monthCloseLog['2026-10'].main = { at: '2026-10-31T19:40:00.000Z', source: 'manual' };
    t.eq('manual', M.buildMonthCloseView(m, il(2026, 11, 27, 9)).lines[0].text, '🔒 סגירת חודש אוקטובר 2026: ידנית · 31.10.2026 21:40');
    const c = base(); c.monthCloseLog['2026-10'].main = { at: '2026-11-01T14:13:00.000Z', source: 'catchup' };
    t.eq('catch-up', M.buildMonthCloseView(c, il(2026, 11, 27, 9)).lines[0].text, '🔒 סגירת חודש אוקטובר 2026: אוטומטית (סגירת השלמה) · 1.11.2026 16:13');
    const s = base(); s.monthCloseLog['2026-10'].main = { at: '2026-07-01T08:00:00.000Z', source: 'cron' };
    t.eq('summer time: UTC 08:00 → 11:00', M.buildMonthCloseView(s, il(2026, 11, 27, 9)).lines[0].text.endsWith('1.7.2026 11:00'), true);
    // the 1st of the month, before the close ran
    const day1 = M.buildMonthCloseView(base(), il(2026, 12, 1, 9, 0));
    t.eq('1st of the month, previous month still open → "תתבצע אוטומטית היום"', day1.lines.map(x => x.text), [
      '🔒 סגירת חודש אוקטובר 2026: אוטומטית · 1.11.2026 10:00',
      '⏳ סגירת חודש נובמבר 2026 תתבצע אוטומטית היום',
      '⏳ חודש דצמבר 2026 פתוח — ייסגר אוטומטית ב-1.1.2027']);
    const late = M.buildMonthCloseView(base(), il(2026, 12, 3, 9, 0));
    t.eq('3rd of the month, previous still open → warning (catch-up / manual)', late.lines[1], { text: '⚠️ חודש נובמבר 2026 עוד לא נסגר — ייסגר אוטומטית בסגירת השלמה, או עכשיו ידנית (📅 סגור חודש קודם)', tone: 'warn' });
    const fresh = M.buildMonthCloseView({ config: {}, tenants: [{ id: 1 }], closedMonths: [], closedMonthsExtra: [] }, il(2026, 11, 27, 9));
    t.eq('new building (nothing closed, e.g. after 🧹): only the open-month line, no warning', [fresh.lines, fresh.history, fresh.lastClosed],
      [[{ text: '⏳ חודש נובמבר 2026 פתוח — ייסגר אוטומטית ב-1.12.2026', tone: 'info' }], [], null]);
    const stale = base(); stale.closedMonths = []; 
    t.eq('a log entry for a month that is NOT closed is never shown (stale log)', M.buildMonthCloseView(stale, il(2026, 11, 27, 9)).history, []); }

  t.section('v2.14.100 — extra accounts: one line when both closed the same way, split when they differ');
  { const x = (extra) => ({ config: {}, tenants: [{ id: 1, extraAccounts: [{ id: 'a' }] }], closedMonths: ['2026-10'], closedMonthsExtra: extra ? ['2026-10'] : [],
      monthCloseLog: { '2026-10': Object.assign({ main: { at: '2026-11-01T08:00:12.000Z', source: 'cron' } }, extra || {}) } });
    t.eq('same source (08:00 / 08:05 cron) → ONE line', M.buildMonthCloseView(x({ extra: { at: '2026-11-01T08:05:00.000Z', source: 'cron' } }), il(2026, 11, 27, 9)).lines[0].text,
      '🔒 סגירת חודש אוקטובר 2026: אוטומטית · 1.11.2026 10:00');
    t.eq('different source → both parts named', M.buildMonthCloseView(x({ extra: { at: '2026-11-02T14:13:00.000Z', source: 'catchup' } }), il(2026, 11, 27, 9)).lines[0].text,
      '🔒 סגירת חודש אוקטובר 2026: ועד בית — אוטומטית · 1.11.2026 10:00 · חשבונות נוספים — אוטומטית (סגירת השלמה) · 2.11.2026 16:13');
    t.eq('extras not closed yet → said so', M.buildMonthCloseView(x(null), il(2026, 11, 27, 9)).lines[0].text,
      '🔒 סגירת חודש אוקטובר 2026: ועד בית — אוטומטית · 1.11.2026 10:00 · חשבונות נוספים — עוד לא נסגרו');
    const kib = x({ extra: { at: '2026-11-02T14:13:00.000Z', source: 'manual' } }); kib.config = { orgType: 'kibbutz' };
    t.eq('kibbutz: main account label from getLabels', M.buildMonthCloseView(kib, il(2026, 11, 27, 9)).lines[0].text.includes('ערבות הדדית — '), true);
    t.eq('a building without extra accounts never mentions them', M.buildMonthCloseView({ config: {}, tenants: [{ id: 1 }], closedMonths: ['2026-10'], closedMonthsExtra: [] }, il(2026, 11, 27, 9)).lines[0].text.includes('חשבונות נוספים'), false); }

  t.section('v2.14.100 — the 3 close paths stamp the log (REAL code)');
  const bld = (closed, closedX) => ({ config: { amount: 230 }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: null }],
    closedMonths: closed, closedMonthsExtra: closedX, sentLog: {}, paymentHistory: {},
    tenants: [{ id: 1, name: 'א', openingDebt: 0, customAmount: 230 }] });
  { // day-1 cron (REAL closeMonthUnpaid)
    const b = bld(['2026-09'], ['2026-09']);
    const r = lib.loadCloseMonth(b, new Date('2026-11-01T08:00:30.000Z'));
    r.run();
    t.eq('cron: October closed + stamped "cron" with the run time', [b.closedMonths.includes('2026-10'), b.monthCloseLog['2026-10'].main], [true, { at: '2026-11-01T08:00:30.000Z', source: 'cron' }]);
    t.eq('cron: the log is in the same save', Object.keys(r.saved[0].patch).includes('monthCloseLog'), true);
    t.eq('cron: accrual unchanged (230 unpaid → openingDebt 230)', b.tenants[0].openingDebt, 230);
    const before = JSON.stringify(b.monthCloseLog); r.run();
    t.eq('cron: a second run is a no-op (no new save, stamp unchanged)', [r.saved.length, JSON.stringify(b.monthCloseLog)], [1, before]); }
  { // manual route (REAL body)
    const b = bld(['2026-09'], ['2026-09']); b.tenants[0].extraAccounts = [];
    const r = lib.loadCloseRoute(b, new Date('2026-11-03T17:40:00.000Z'));
    t.eq('manual: ok + October closed', [r.result.ok, r.result.month, b.closedMonths.includes('2026-10'), b.closedMonthsExtra.includes('2026-10')], [true, '2026-10', true, true]);
    t.eq('manual: both parts stamped "manual"', [b.monthCloseLog['2026-10'].main.source, b.monthCloseLog['2026-10'].extra.source, b.monthCloseLog['2026-10'].main.at], ['manual', 'manual', '2026-11-03T17:40:00.000Z']);
    t.eq('manual: the log is saved', r.saved[0].patch.monthCloseLog['2026-10'].main.source, 'manual');
    const r2 = lib.loadCloseRoute(b, new Date('2026-11-04T10:00:00.000Z'));
    t.eq('manual: second click = alreadyClosed, no save, stamp kept', [r2.result.alreadyClosed, r2.saved.length, b.monthCloseLog['2026-10'].main.at], [true, 0, '2026-11-03T17:40:00.000Z']);
    const half = bld(['2026-09', '2026-10'], ['2026-09']);
    half.monthCloseLog = { '2026-10': { main: { at: '2026-11-01T08:00:00.000Z', source: 'cron' } } };
    lib.loadCloseRoute(half, new Date('2026-11-04T10:00:00.000Z'));
    t.eq('manual after the cron closed main only → only the extra part stamped manual', [half.monthCloseLog['2026-10'].main.source, half.monthCloseLog['2026-10'].extra.source], ['cron', 'manual']); }
  { // catch-up (REAL catchUpMonthClose, same harness as v2.14.66)
    const months = src.match(/const HEBREW_MONTHS = \[[^\]]*\];/)[0];
    const b = bld(['2026-07', '2026-08'], ['2026-07', '2026-08']); const saved = [];
    const code = months + '\n' + lib.extractFunctions(src, ['monthCloseCatchUpDue', 'catchUpMonthClose',
      'closeMonthUnpaidForBuilding', 'closeExtraAccountsForBuilding', 'closeExtraAccountsUnpaid', 'pickRateFromIntervals', 'resolveTariffRate'].concat(lib.EXTRA_AMOUNT_FNS))
      + lib.monthCloseLogSrc(src) + 'module.exports={catchUpMonthClose};';
    const m = lib.runInSandbox(code, { loadUsers: () => [{ tenantId: 'B' }], loadTenantData: () => b, saveTenantData: (id, p) => saved.push(Object.keys(p).sort()),
      createBackup() {}, console: { log() {}, error() {}, warn() {} } });
    m.catchUpMonthClose(new Date(2026, 9, 1, 16, 13));
    t.eq('catch-up: September stamped "catchup" (main + extra)', [b.monthCloseLog['2026-09'].main.source, b.monthCloseLog['2026-09'].extra.source], ['catchup', 'catchup']);
    t.eq('catch-up: one save carrying the log', [saved.length, saved[0].includes('monthCloseLog')], [1, true]); }
  t.eq('extras cron (runMaintenanceCronWithAccounts) stamps "extra"/"cron" and saves the log',
    /closeExtraAccountsForBuilding\(d, prevKey\);\s*totalClosed \+= n;\s*if \(changed\) \{\s*noteMonthClose\(d, prevKey, 'extra', 'cron'\);[^\n]*\n\s*saveTenantData\(user\.tenantId, \{[^}]*monthCloseLog: d\.monthCloseLog \}\);/.test(src), true);
  t.eq('protected close helpers never touch the log', ['closeMonthUnpaidForBuilding', 'closeExtraAccountsForBuilding', 'closeExtraAccountsUnpaid', 'recordPayment']
    .every(f => !lib.extractFunctions(src, [f]).includes('monthCloseLog') && !lib.extractFunctions(src, [f]).includes('noteMonthClose')), true);

  t.section('v2.14.100 — resets clear the log with closedMonths (REAL routes)');
  { const b = bld(['2026-10'], ['2026-10']); b.monthCloseLog = { '2026-10': { main: { at: 'x', source: 'cron' } } };
    lib.loadResetPayments(b, { dryRun: false });
    t.eq('🧹 התחלה נקייה: log emptied together with closedMonths', [b.closedMonths, b.monthCloseLog], [[], {}]);
    t.eq('🧹 → the view shows only the open month', M.buildMonthCloseView(b, il(2026, 11, 27, 9)).history, []);
    const r = lib.loadCloseRoute(b, new Date('2026-11-27T08:00:00.000Z'));
    t.eq('🧹 → a fresh manual close stamps anew', [r.result.ok, b.monthCloseLog['2026-10'].main.source], [true, 'manual']); }
  { const b = bld(['2026-10'], ['2026-10']); b.monthCloseLog = { '2026-10': { main: { at: 'x', source: 'cron' } } };
    lib.loadResetBuildingFull(b, { tenantId: 'T1', dryRun: false });
    t.eq('🧨 ניקוי מלא: log emptied too', [b.closedMonths, b.monthCloseLog], [[], {}]); }

  t.section('v2.14.100 — wiring: GET /api/data ships the view, POST /api/data never writes the log');
  t.eq('GET /api/data builds monthCloseView (guarded)', src.includes("try { d.monthCloseView = buildMonthCloseView(d, new Date()); } catch (e) { d.monthCloseView = null; }"), true);
  t.eq('POST /api/data drops monthCloseLog + monthCloseView from the body', src.includes("if (req.body && 'monthCloseLog' in req.body) delete req.body.monthCloseLog;") && src.includes("if (req.body && 'monthCloseView' in req.body) delete req.body.monthCloseView;"), true);
  const strip = src.indexOf("if (req.body && 'monthCloseLog' in req.body)"), projStrip = src.indexOf("if (req.body && 'projectMigrations' in req.body)");
  t.eq('…next to the projectMigrations strip (before the body is used)', strip > projStrip && strip - projStrip < 300, true);
}


// ════════════════════════════════════════════════════════════════
// v2.14.104 — "קובץ הבנק האחרון נותח ב־": the newest bank file, manual OR agent
// Tal 3.12.2026: the portal showed 01.09.2026 08:00 (the PAUSED agent's last receipt)
// while every later file was imported by hand. lastBankFileView = newest of
// lastBankFileAt (NEW, server-owned), lastBankSyncImport (agent), lastImportUndo.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const lib = require('./test-lib');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const U = lib.loadImportUndo();
  const V = U.lastBankFileView;
  const AGENT_SEPT = { timestamp: '2026-09-01T05:00:00.000Z', month: 'אוגוסט', matched: 3, unmatched: 3, alreadyImported: 6 };

  t.section('v2.14.104 — lastBankFileView: the newest file wins');
  t.eq('nothing imported → null', [V({}), V(null), V({ lastBankFileAt: null, lastBankSyncImport: null, lastImportUndo: null })], [null, null, null]);
  t.eq('agent receipt only (pre-2.14.104 building) → the agent time, source agent', V({ lastBankSyncImport: AGENT_SEPT }),
    { timestamp: '2026-09-01T05:00:00.000Z', source: 'agent', month: 'אוגוסט', accountLabel: null });
  t.eq('THE CASE: agent paused since 1.9, manual import 3.12 (undo record from before this version) → 3.12, manual',
    [V({ lastBankSyncImport: AGENT_SEPT, lastImportUndo: { timestamp: '2026-12-03T12:20:00.000Z', source: 'manual', month: '2026-12' } }).timestamp,
     V({ lastBankSyncImport: AGENT_SEPT, lastImportUndo: { timestamp: '2026-12-03T12:20:00.000Z', source: 'manual', month: '2026-12' } }).source],
    ['2026-12-03T12:20:00.000Z', 'manual']);
  t.eq('the new stamp beats an older agent receipt', V({ lastBankSyncImport: AGENT_SEPT, lastBankFileAt: { at: '2026-11-20T08:00:00.000Z', source: 'manual', month: '2026-11' } }).timestamp, '2026-11-20T08:00:00.000Z');
  t.eq('…and an agent run AFTER a manual import wins again', V({ lastBankSyncImport: { timestamp: '2026-12-04T06:00:00.000Z' }, lastBankFileAt: { at: '2026-12-03T12:20:00.000Z', source: 'manual' } }).source, 'agent');
  t.eq('account file keeps its label', V({ lastBankFileAt: { at: '2026-12-03T12:20:00.000Z', source: 'manual', month: '2026-12', accountLabel: 'ביטוח מבנה' } }).accountLabel, 'ביטוח מבנה');
  t.eq('a broken timestamp is ignored, never chosen', V({ lastBankFileAt: { at: 'not-a-date', source: 'manual' }, lastBankSyncImport: AGENT_SEPT }).timestamp, AGENT_SEPT.timestamp);
  t.eq('unknown source → manual (only "agent" is agent)', V({ lastBankFileAt: { at: '2026-12-01T00:00:00.000Z', source: 'x' } }).source, 'manual');
  { const s = U.bankFileStamp('agent', '2026-12', 'מים'), m = U.bankFileStamp(undefined, null);
    t.eq('bankFileStamp: ISO now + source + month + label (manual default, no label key when none)',
      [!isNaN(Date.parse(s.at)), s.source, s.month, s.accountLabel, m.source, m.month, 'accountLabel' in m], [true, 'agent', '2026-12', 'מים', 'manual', null, false]); }

  t.section('v2.14.104 — the tenant portal shows the newest file (REAL route)');
  { const S0 = lib.loadServer();
    const d = { config: { amount: 230, manualMonth: 'דצמבר' }, tenants: [{ id: 1, name: 'טל', phone: '0501', openingDebt: 0, extraAccounts: [] }],
      sentLog: {}, paymentHistory: {}, lastBankSyncImport: AGENT_SEPT,
      lastImportUndo: { timestamp: '2026-12-03T12:20:00.000Z', source: 'manual', month: '2026-12' } };
    const out = lib.loadPortalRoute(d, 1);
    t.eq('portal lastBankImport = the manual import of 3.12, not the agent of 1.9', out && out.lastBankImport, { timestamp: '2026-12-03T12:20:00.000Z', month: '2026-12' });
    d.lastImportUndo = null; d.lastBankFileAt = null;
    t.eq('…agent only → unchanged shape (timestamp + month)', lib.loadPortalRoute(d, 1).lastBankImport, { timestamp: AGENT_SEPT.timestamp, month: 'אוגוסט' });
    d.lastBankSyncImport = null;
    t.eq('…nothing → null (the portal shows its generic note)', lib.loadPortalRoute(d, 1).lastBankImport, null);
    void S0; }

  t.section('v2.14.104 — undo restores the previous "last file"');
  { const prev = { sentLog: {}, paymentHistory: {}, importedBankFingerprints: [], lastBankFileAt: { at: '2026-11-01T08:00:00.000Z', source: 'agent', month: '2026-10' } };
    const patch = { sentLog: { '1_דצמבר': 'manual_paid_2026-12-03T12:20:00.000Z_amount_230' }, paymentHistory: {}, importedBankFingerprints: ['a'],
      lastBankFileAt: { at: '2026-12-03T12:20:00.000Z', source: 'manual', month: '2026-12' } };
    const rec = U.buildImportUndo(prev, patch, { source: 'manual', month: '2026-12' });
    t.eq('the undo record keeps the stamp BEFORE the import', rec.lastBankFileAtBefore, prev.lastBankFileAt);
    const d = Object.assign({}, prev, patch, { lastImportUndo: rec, tenants: [{ id: 1, name: 'טל' }] });
    const pl = U.planImportUndo(d);
    t.eq('planImportUndo restores it', [pl.ok, (pl.patch || {}).lastBankFileAt], [true, prev.lastBankFileAt]);
    const recNone = U.buildImportUndo({ sentLog: {}, paymentHistory: {} }, { sentLog: { '1_דצמבר': 'manual_paid_x_amount_230' }, paymentHistory: {}, lastBankFileAt: { at: '2026-12-03T12:20:00.000Z', source: 'manual' } }, { source: 'manual' });
    t.eq('first import ever: before = null → undo sets it back to null (view falls back to the agent receipt)', [recNone.lastBankFileAtBefore, U.planImportUndo(Object.assign({ tenants: [] }, { sentLog: { '1_דצמבר': 'manual_paid_x_amount_230' }, paymentHistory: {}, lastImportUndo: recNone })).patch.lastBankFileAt], [null, null]);
    const recOld = U.buildImportUndo({ sentLog: {}, paymentHistory: {} }, { sentLog: { k_דצמבר: 'manual_paid_x_amount_1' }, paymentHistory: {} }, { source: 'manual' });
    t.eq('a patch without a stamp (older code path) → no key in the record, undo does not touch it',
      ['lastBankFileAtBefore' in recOld, 'lastBankFileAt' in U.planImportUndo({ tenants: [], sentLog: { k_דצמבר: 'manual_paid_x_amount_1' }, paymentHistory: {}, lastImportUndo: recOld }).patch], [false, false]);
    const idle = U.buildImportUndo(prev, { sentLog: {}, paymentHistory: {}, importedBankFingerprints: [], lastBankFileAt: { at: 'x', source: 'agent' } }, { source: 'agent' });
    t.eq('an idle agent run (no money change) still returns null — the stamp alone never creates an undo record', idle, null); }

  t.section('v2.14.104 — account bank files stamp too (REAL runAccountBankImport)');
  { const S1 = lib.loadServer();
    const d = { config: { amount: 300, manualMonth: 'אוקטובר' }, accountTemplates: [{ id: 'T1', label: 'ביטוח מבנה', type: 'fixed', frequency: 'monthly', amount: 50 }],
      tenants: [{ id: 1, name: 'אור כהן', phone: '0501111111', keywords: '', openingDebt: 0, extraAccounts: [{ id: 'a1', label: 'ביטוח מבנה', templateId: 'T1', amount: 50, openingDebt: 0 }] }],
      sentLog: {}, paymentHistory: {}, closedMonths: ['2026-09'], closedMonthsExtra: ['2026-09'], importedBankFingerprints: [],
      lastBankFileAt: { at: '2026-10-01T05:00:00.000Z', source: 'agent', month: '2026-09' } };
    const rows = [['שם', 'סכום', 'תאריך', 'הערה'], ['אור כהן', 50, '05/10/2026', 'ביטוח']];
    const r = S1.runAccountBankImport(d, { templateId: 'T1', rows, mapping: { colName: 0, colAmount: 1, colDate: 2, colNote: 3 }, monthKey: '2026-10', nowIso: '2026-10-20T10:00:00.000Z' }, { source: 'manual' });
    t.eq('precondition: the row matched', r.plan.ok && r.plan.matched.length, 1);
    t.eq('manual account file → stamp manual + month + account label', (st => [st.source, st.month, st.accountLabel, !isNaN(Date.parse(st.at))])(r.patch.lastBankFileAt || {}), ['manual', r.plan.month, 'ביטוח מבנה', true]);   // month = the plan's own label (display only)
    t.eq('…its undo record keeps the previous stamp', r.patch.lastImportUndo && r.patch.lastImportUndo.lastBankFileAtBefore, d.lastBankFileAt);
    const ra = S1.runAccountBankImport(J(d), { templateId: 'T1', rows, mapping: { colName: 0, colAmount: 1, colDate: 2, colNote: 3 }, monthKey: '2026-10', nowIso: '2026-10-20T10:00:00.000Z' }, { source: 'agent', receipt: S1.accAgentReceipt });
    t.eq('agent account file → stamp agent', (ra.patch.lastBankFileAt || {}).source, 'agent'); }

  t.section('v2.14.104 — resets clear the stamp (REAL routes)');
  { const b = { tenants: [], sentLog: { x: 1 }, paymentHistory: {}, lastBankFileAt: { at: '2026-12-03T12:20:00.000Z', source: 'manual' }, lastBankSyncImport: AGENT_SEPT };
    lib.loadResetPayments(b, { dryRun: false });
    t.eq('🧹 התחלה נקייה → lastBankFileAt null (and the view null)', [b.lastBankFileAt, V(b)], [null, null]); }
  { const b = { tenants: [{ id: 'T1x', name: 'x' }], sentLog: {}, paymentHistory: {}, lastBankFileAt: { at: '2026-12-03T12:20:00.000Z', source: 'manual' } };
    lib.loadResetBuildingFull(b, { tenantId: 'T1', dryRun: false });
    t.eq('🧨 ניקוי מלא → lastBankFileAt null', b.lastBankFileAt, null); }

  t.section('v2.14.104 — wiring (manual import, agent, GET/POST /api/data, last-bank-import)');
  const pd = src.slice(src.indexOf("app.post('/api/data', authMiddleware, (req, res) => {"));
  t.eq('POST /api/data drops lastBankFileAt + lastBankFile from the body (server-owned / display)',
    [pd.indexOf("if (req.body && 'lastBankFileAt' in req.body) delete req.body.lastBankFileAt;") > -1, pd.indexOf("if (req.body && 'lastBankFile' in req.body) delete req.body.lastBankFile;") > -1], [true, true]);
  { const strip = pd.indexOf("delete req.body.lastBankFileAt;"), stamp = pd.indexOf("if (req.body.bankImportCommit) req.body.lastBankFileAt = bankFileStamp('manual', _undoMonth);"), undo = pd.indexOf('buildImportUndo(_undoPrev, req.body');
    t.eq('…the manual commit (bankImportCommit) is stamped AFTER the strip and BEFORE the undo snapshot is built', [strip > -1, stamp > strip, undo > stamp], [true, true, true]); }
  { // EXECUTE the strip + stamp lines of the real route head
    const head = pd.slice(pd.indexOf('{') + 1, pd.indexOf('delete req.body.bankImportCommit;'));
    const lines = head.split('\n').filter(l => /lastBankFile|bankImportCommit\) req\.body\.lastBankFileAt|const _undoMonth/.test(l)).join('\n');
    const run = body => { const req = { body }; new Function('req', 'bankFileStamp', lines)(req, U.bankFileStamp); return req.body; };
    const b1 = run({ lastBankFileAt: { at: 'forged' }, lastBankFile: { x: 1 }, tenants: [] });
    t.eq('EXECUTED: a plain save cannot write the stamp (forged value dropped)', ['lastBankFileAt' in b1, 'lastBankFile' in b1], [false, false]);
    const b2 = run({ lastBankFileAt: { at: 'forged' }, bankImportCommit: true, bankMonthOverride: '2026-12', sentLog: {} });
    t.eq('EXECUTED: a bank-import commit gets a fresh server stamp (manual, the import month)', (st => [st.source, st.month, st.at !== 'forged'])(b2.lastBankFileAt || {}), ['manual', '2026-12', true]); }
  t.eq('agent /api/import-bank: snapshot + save carry the stamp (agent, same time as the receipt)',
    [/lastBankSyncImport: d\.lastBankSyncImport === undefined \? null : d\.lastBankSyncImport,\s*lastBankFileAt: d\.lastBankFileAt === undefined \? null : d\.lastBankFileAt,/.test(src),
     src.includes("importSave.lastBankFileAt = { at: importResult.timestamp, source: 'agent', month: month || null };")], [true, true]);
  { const iSave = src.indexOf("importSave.lastBankFileAt = {"), iUndo = src.indexOf("buildImportUndo(_undoPrev, importSave");
    t.eq('…stamped before the agent undo record is built', iSave > -1 && iUndo > iSave, true); }
  t.eq('GET /api/data ships lastBankFile (guarded)', src.includes('try { d.lastBankFile = lastBankFileView(d); } catch (e) { d.lastBankFile = null; }'), true);
  t.eq('GET /api/last-bank-import also returns lastFile', /res\.json\(\{ ok: true, result: d\.lastBankSyncImport \|\| null, lastFile \}\)/.test(src), true);
  t.eq('the portal reads lastBankFileView, no longer the agent receipt directly',
    [/lastBankImport: \(\(\) => \{\s*try \{ const v = lastBankFileView\(d\);/.test(src), /lastBankImport: d\.lastBankSyncImport/.test(src)], [true, false]);
  t.eq('money code never reads the stamp', ['recordPayment', 'closeMonthUnpaid', 'closeMonthUnpaidForBuilding', 'closeExtraAccountsUnpaid', 'calcTotalDebt', 'extraAccountSplit', 'splitCurrentMonthDebt', 'analyzeBankRowsServer', 'planAccountBankImport', 'commitAccountBankImport']
    .every(f => !/lastBankFile/.test(lib.extractFunctions(src, [f]))), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.105 — payer slots (בעלים / שוכר) as LINKS to rows of the list. Details come from the
// linked row (never copied); legacy typed slots keep working; REAL route bodies.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const routeBody = head => { const st = src.indexOf(head); if (st < 0) throw new Error('route not found: ' + head);
    return src.slice(st + head.length, src.indexOf('\n});\n', st)); };
  const run = (head, store, params, body) => {
    const code = routeBody(head); let out; const saves = [];
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves.push(Object.keys(p)); Object.assign(store, J(p)); } });
    const names = Object.keys(g);
    new Function(...names, 'req', 'res', code)(...names.map(n => g[n]),
      { params: params || {}, body: body || {}, user: { tenantId: 'B' } }, { json: o => { out = o; }, status() { return this; } });
    return { out, saves };
  };
  const TA_POST = "app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const TA_GET = "app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {";
  const fx = () => ({
    config: { amount: 300, manualMonth: 'דצמבר' },
    accountTemplates: [{ id: 'tw', label: 'חשמל', type: 'fixed', frequency: 'monthly', amount: 200, notify: { mode: 'separate' } }],
    tenants: [
      { id: 6, name: 'ארז (בעלים)', phone: '0501111111', email: 'erez@x', aptNumber: '7', keywords: 'ארז', suspended: true },
      { id: 7, name: 'רון (שוכר)', phone: '0502222222', email: 'ron@x', aptNumber: '7', keywords: 'רון',
        owner: { ref: '6' }, tenant: { ref: 'self' },
        extraAccounts: [{ id: 'e1', templateId: 'tw', label: 'חשמל', amount: 200, openingDebt: 0, payer: 'owner', active: true }] },
      { id: 8, name: 'נוי', phone: '0503333333', owner: { name: 'ישן', phone: '0549999999', email: '' },
        extraAccounts: [{ id: 'e2', label: 'מים', amount: 30, payer: 'owner' }] },
      { id: 9, name: 'שי', phone: '0504444444' }
    ],
    sentLog: {}, paymentHistory: {}
  });

  t.section('v2.14.105 — payerSlotResolve: the modes');
  {
    const d = fx(), T = id => d.tenants.find(x => x.id === id);
    t.eq('owner = link to another row → that row\'s details', (r => [r.mode, r.refId, r.name, r.phone, r.email])(S.payerSlotResolve(d, T(7), 'owner')), ['member', '6', 'ארז (בעלים)', '0501111111', 'erez@x']);
    t.eq('renter = self → this row\'s details', (r => [r.mode, r.name, r.phone])(S.payerSlotResolve(d, T(7), 'tenant')), ['self', 'רון (שוכר)', '0502222222']);
    t.eq('typed slot (no ref) = legacy, as stored', (r => [r.mode, r.name, r.phone])(S.payerSlotResolve(d, T(8), 'owner')), ['legacy', 'ישן', '0549999999']);
    t.eq('empty owner slot = the row itself (implicit — the old fallback)', (r => [r.mode, r.implicit, r.phone])(S.payerSlotResolve(d, T(9), 'owner')), ['self', true, '0504444444']);
    t.eq('empty renter slot = none', (r => [r.mode, r.phone])(S.payerSlotResolve(d, T(9), 'tenant')), ['none', '']);
    t.eq('link to a deleted row → missing, no phone', (r => [r.mode, r.refId, r.phone])(S.payerSlotResolve(d, Object.assign({}, T(9), { tenant: { ref: '404' } }), 'tenant')), ['missing', '404', '']);
    t.eq('link to its own id → self', S.payerSlotResolve(d, Object.assign({}, T(9), { owner: { ref: '9' } }), 'owner').mode, 'self');
    t.eq('payerSlotView adds the linked row\'s unit', S.payerSlotView(d, T(7), 'owner').unit, '7');
  }

  t.section('v2.14.105 — resolvePayerPhone / payerNameFor follow the LINKED row');
  {
    const d = fx(), T = id => d.tenants.find(x => x.id === id);
    const acc = T(7).extraAccounts[0];
    t.eq('owner payer → the linked owner row\'s phone', S.resolvePayerPhone(T(7), acc, d), '0501111111');
    t.eq('…and name', S.payerNameFor(T(7), acc, d), 'ארז (בעלים)');
    T(6).phone = '0507777777';
    t.eq('a change in the linked row is followed (nothing copied)', S.resolvePayerPhone(T(7), acc, d), '0507777777');
    t.eq('renter payer + renter = self → this row\'s phone', S.resolvePayerPhone(T(7), { payer: 'tenant' }, d), '0502222222');
    t.eq('legacy typed slot → unchanged behaviour', S.resolvePayerPhone(T(8), { payer: 'owner' }, d), '0549999999');
    t.eq('missing link → falls back to the row phone (never crosses)', S.resolvePayerPhone(Object.assign({}, T(9), { tenant: { ref: '404' } }), { payer: 'tenant' }, d), '0504444444');
    t.eq('no d passed (old caller) → a link cannot resolve → row phone', S.resolvePayerPhone(T(7), acc), '0502222222');
    t.eq('empty renter → row phone (ל8 unchanged)', S.resolvePayerPhone(T(9), { payer: 'tenant' }, d), '0504444444');
  }

  t.section('v2.14.105 — a separate account goes to the linked owner\'s phone');
  {
    const d = fx(), T7 = d.tenants.find(x => x.id === 7);
    const sp = S.memberMessageSplit(d, T7);
    t.eq('routed to the owner row\'s phone, named after it', [sp.routed, sp.groups.length, (sp.groups[0] || {}).phone, (sp.groups[0] || {}).name], [true, 1, '0501111111', 'ארז (בעלים)']);
    t.eq('accNotifyText names the linked owner', S.accNotifyText(d, T7, T7.extraAccounts[0]), '📨 הודעה נפרדת לטלפון 0501111111 (ארז (בעלים))');
  }

  t.section('v2.14.105 — validation + tenants file count a linked renter phone');
  {
    const d = fx();
    d.tenants[3].extraAccounts = [{ id: 'x', label: 'מים', amount: 30, payer: 'tenant' }];
    d.tenants[3].tenant = { ref: '6' };
    const v = S.validateCollection(d);
    const pn = (v.issues || []).find(i => i.code === 'payerNoPhone');
    t.eq('linked renter with a phone → not reported as "no phone"', !pn || !pn.items.some(x => x.indexOf('שי') === 0), true);
    d.tenants[3].tenant = undefined;
    const v2 = S.validateCollection(d);
    const pn2 = (v2.issues || []).find(i => i.code === 'payerNoPhone');
    t.eq('precondition: without a renter it IS reported', !!pn2 && pn2.items.some(x => x.indexOf('שי') === 0), true);
  }

  t.section('v2.14.105 — POST /api/tenant-accounts stores only the link');
  {
    const post = (st, tid, body) => run(TA_POST, st, { tenantId: String(tid) }, Object.assign({ accounts: J(st.tenants.find(x => x.id === tid).extraAccounts || []) }, body));
    let st = fx(); let r = post(st, 9, { owner: { ref: '6', name: 'זיוף', phone: '000' }, tenant: { ref: 'self' } });
    const T9 = () => st.tenants.find(x => x.id === 9);
    t.eq('owner link to row 6 → stored as {ref} only (no copied details)', [r.out.ok, JSON.stringify(T9().owner)], [true, '{"ref":"6"}']);
    t.eq('renter self → {ref:self}', JSON.stringify(T9().tenant), '{"ref":"self"}');
    st = fx(); post(st, 9, { owner: { ref: '9' }, tenant: { ref: 'none' } });
    t.eq('link to its own id → self; renter none → removed', [JSON.stringify(T9().owner), T9().tenant], ['{"ref":"self"}', undefined]);
    st = fx(); post(st, 9, { owner: { ref: 'none' } });
    t.eq('owner "none" → the row itself', JSON.stringify(T9().owner), '{"ref":"self"}');
    st = fx(); const before = J(st); r = post(st, 9, { tenant: { ref: '404' } });
    t.eq('unknown row → refused, NOTHING saved', [r.out.ok, r.saves.length, JSON.stringify(st) === JSON.stringify(before)], [false, 0, true]);
    t.eq('…with a Hebrew reason naming the slot', /שוכר/.test(r.out.error || ''), true);
    st = fx(); post(st, 8, { owner: { name: ' ישן ', phone: '054-999-9999', email: '' } });
    t.eq('legacy typed slot (no ref) → saved as before (trim, digits)', JSON.stringify(st.tenants.find(x => x.id === 8).owner), '{"name":"ישן","phone":"0549999999","email":""}');
    st = fx(); post(st, 7, {});
    t.eq('slots not sent → untouched', [JSON.stringify(st.tenants.find(x => x.id === 7).owner), JSON.stringify(st.tenants.find(x => x.id === 7).tenant)], ['{"ref":"6"}', '{"ref":"self"}']);
  }

  t.section('v2.14.105 — GET /api/tenant-accounts ships the resolved views');
  {
    const st = fx(); const g = run(TA_GET, st, { tenantId: '7' }).out;
    t.eq('ownerView = the linked row', [g.ownerView.mode, g.ownerView.name, g.ownerView.unit], ['member', 'ארז (בעלים)', '7']);
    t.eq('renterView = self', [g.renterView.mode, g.renterView.phone], ['self', '0502222222']);
    t.eq('raw owner / tenant still shipped (page sends them back unchanged)', [JSON.stringify(g.owner), JSON.stringify(g.tenant)], ['{"ref":"6"}', '{"ref":"self"}']);
  }
  t.eq('money code never reads the slots', ['recordPayment', 'closeMonthUnpaid', 'closeExtraAccountsUnpaid', 'calcTotalDebt', 'extraAccountSplit', 'splitCurrentMonthDebt', 'analyzeBankRowsServer']
    .every(f => !/payerSlot|\.owner\b|tenant\.tenant/.test(require('./test-lib').extractFunctions(src, [f]))), true);
}

// ════════════════════════════════════════════════════════════════
// v2.14.106 — tenants file: "בעלים" / "שוכר" columns (links to rows; tri-state; round trip 0)
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const head = "app.post('/api/tenant-file-accounts', authMiddleware, (req, res) => {";
  const body = src.slice(src.indexOf(head) + head.length, src.indexOf('\n});\n', src.indexOf(head)));
  const route = (store, b) => { let out; const saves = [];
    const g = Object.assign({}, S, { loadTenantData: () => store, saveTenantData: (id, p) => { saves.push(Object.keys(p)); Object.assign(store, J(p)); } });
    const names = Object.keys(g);
    new Function(...names, 'req', 'res', body)(...names.map(n => g[n]), { body: b, user: { tenantId: 'B' } }, { json: o => { out = o; } });
    return { out, saves }; };
  const fx = () => ({
    config: { amount: 300, manualMonth: 'דצמבר' },
    accountTemplates: [{ id: 'tw', label: 'חשמל', type: 'fixed', frequency: 'monthly', amount: 200 }],
    tenants: [
      { id: 6, name: 'ארז', phone: '0501111111', aptNumber: '7', suspended: true },
      { id: 7, name: 'רון', phone: '0502222222', aptNumber: '7', owner: { ref: '6' }, tenant: { ref: 'self' } },
      { id: 8, name: 'נוי', phone: '0503333333', aptNumber: '8', owner: { name: 'ישן', phone: '0549999999', email: '' } },
      { id: 9, name: 'כהן', phone: '0504444444', aptNumber: '9' },
      { id: 10, name: 'כהן', phone: '', aptNumber: '10' }
    ],
    sentLog: { '9_דצמבר': 'bank_import_x_300_payer_a' }, paymentHistory: { '9': [{ month: '2026-12', paid: true, amount: 300 }] }
  });
  const fileRows = (d, e) => d.tenants.map((t, i) => ({ row: i + 2, tenantId: t.id, name: t.name, unit: t.aptNumber, phone: t.phone, cells: e.byTenant[String(t.id)] }));

  t.section('v2.14.106 — export: בעלים / שוכר columns');
  {
    const d = fx(); const e = S.tenantFileAccountExport(d);
    t.eq('columns at the end', e.headers.slice(-2), ['בעלים', 'שוכר']);
    const c = id => e.byTenant[String(id)].slice(-2);
    t.eq('link → the row\'s name; renter self → עצמו', c(7), ['ארז', 'עצמו']);
    t.eq('legacy typed slot → "(לא מקושר) …"; no renter → אין', c(8), ['(לא מקושר) ישן', 'אין']);
    t.eq('default owner → עצמו', c(9), ['עצמו', 'אין']);
    d.tenants[3].tenant = { ref: '10' };
    t.eq('a shared name → "name · unit"', S.tenantFileAccountExport(d).byTenant['9'].slice(-1), ['כהן · 10']);
    d.tenants[3].tenant = { ref: '404' };
    t.eq('a link to a deleted row → empty (no change on import)', S.tenantFileAccountExport(d).byTenant['9'].slice(-1), ['']);
    const plain = { config: {}, tenants: [{ id: 1, name: 'א', phone: '1' }] };
    t.eq('no definitions + no links → no columns (file unchanged for a plain building)', S.tenantFileAccountExport(plain).headers, []);
    plain.tenants[0].tenant = { ref: 'self' };
    t.eq('…a link set → the columns appear', S.tenantFileAccountExport(plain).headers, ['בעלים', 'שוכר']);
  }

  t.section('v2.14.106 — ROUND TRIP export → import = no change');
  {
    const d = fx(); d.tenants[3].tenant = { ref: '10' };
    const e = S.tenantFileAccountExport(d);
    const P = S.planTenantFileAccounts(d, { headers: e.headers, rows: fileRows(d, e).map(r => Object.assign(r, { cells: r.cells.map(x => String(x)) })) });
    t.eq('0 slot items, 0 errors (links, shared name, legacy, אין, עצמו)', [P.slotItems.length, P.errors.length, P.items.length], [0, 0, 0]);
  }

  t.section('v2.14.106 — cell parsing');
  {
    const C = [{ id: '6', name: 'ארז', unit: '7' }, { id: '9', name: 'כהן', unit: '9' }, { id: '10', name: 'כהן', unit: '10' }, { id: '7', name: 'רון', unit: '7' }];
    const P = (v, w, self) => S.tfParseSlotCell(v, w || 'tenant', C, self || '7');
    t.eq('empty / "(לא מקושר) …" → no change', [P('').value, P('(לא מקושר) ישן').value], [null, null]);
    t.eq('עצמו / החבר עצמו → self', [P('עצמו').value, P(' החבר עצמו ').value], ['self', 'self']);
    t.eq('its own name → self', P('רון').value, 'self');
    t.eq('a unique name → that row', P('ארז').value, '6');
    t.eq('"name · unit" → that row', P('כהן · 10').value, '10');
    t.eq('#id → that row', P('#9').value, '9');
    t.eq('renter אין → none', P('אין').value, 'none');
    t.eq('owner אין → error', [P('אין', 'owner').ok, /בעלים/.test(P('אין', 'owner').error)], [false, true]);
    t.eq('unknown name → error', [P('משה').ok, /לא נמצא/.test(P('משה').error)], [false, true]);
    t.eq('shared name without unit → error that shows how', [P('כהן').ok, /כהן · 9/.test(P('כהן').error)], [false, true]);
  }

  t.section('v2.14.106 — plan + commit (REAL route)');
  {
    const st = fx(); const before = J(st);
    const hdr = ['בעלים', 'שוכר'];
    const rowsIn = [
      { row: 2, tenantId: 9, name: 'כהן', unit: '9', phone: '0504444444', cells: ['', 'ארז'] },
      { row: 3, tenantId: 7, name: 'רון', unit: '7', phone: '0502222222', cells: ['עצמו', 'אין'] },
      { row: 4, tenantId: 8, name: 'נוי', unit: '8', phone: '0503333333', cells: ['(לא מקושר) ישן', 'כהן · 10'] },
      { row: 5, tenantId: null, name: 'שוכר חדש', unit: '9', phone: '0505555555', cells: ['', ''] },
      { row: 6, tenantId: 6, name: 'ארז', unit: '7', phone: '0501111111', cells: ['', 'שוכר חדש'] }
    ];
    const dry = route(st, { headers: hdr, rows: rowsIn }).out;
    t.eq('dryRun is the DEFAULT → nothing saved', JSON.stringify(st), JSON.stringify(before));
    t.eq('preview lines', dry.slotItems.map(i => i.name + ': ' + i.changes[0]),
      ['כהן: שוכר: אין → ארז · 7', 'רון: בעלים: ארז · 7 → עצמו', 'רון: שוכר: עצמו → אין', 'נוי: שוכר: אין → כהן · 10', 'ארז: שוכר: אין → שוכר חדש · 9']);
    t.eq('legacy owner untouched by its own export text', dry.slotItems.some(i => i.name === 'נוי' && i.which === 'owner'), false);
    t.eq('a link to a row with no phone → warning', dry.warnings.some(w => /נוי · שוכר — לדייר המקושר אין טלפון/.test(w.msg)), true);
    t.eq('counts.slots', dry.counts.slots, 5);
    // commit: the page saved the new member first → it has an id now
    st.tenants.push({ id: 11, name: 'שוכר חדש', phone: '0505555555', aptNumber: '9' });
    rowsIn[3].tenantId = 11;
    const r = route(st, { headers: hdr, rows: rowsIn, dryRun: false });
    const T = id => st.tenants.find(x => x.id === id);
    t.eq('commit: 5 links, saves tenants only', [r.out.slots, r.saves], [5, [['tenants']]]);
    t.eq('stored as links only', [JSON.stringify(T(9).tenant), JSON.stringify(T(7).owner), T(7).tenant, JSON.stringify(T(8).tenant), JSON.stringify(T(6).tenant)],
      ['{"ref":"6"}', '{"ref":"self"}', undefined, '{"ref":"10"}', '{"ref":"11"}']);
    t.eq('legacy owner kept as typed', JSON.stringify(T(8).owner), '{"name":"ישן","phone":"0549999999","email":""}');
    t.eq('money untouched', [JSON.stringify(st.sentLog), JSON.stringify(st.paymentHistory)], [JSON.stringify(before.sentLog), JSON.stringify(before.paymentHistory)]);
    const again = route(st, { headers: hdr, rows: rowsIn, dryRun: false });
    t.eq('second run → nothing (idempotent)', [again.out.slots, again.saves.length], [0, 0]);
    t.eq('the linked new member is routed: ארז renter phone = the new row', S.resolvePayerPhone(T(6), { payer: 'tenant' }, st), '0505555555');
  }
  t.eq('renamed in the same file → the file name is used to find it', (() => {
    const d = fx();
    const P = S.planTenantFileAccounts(d, { headers: ['שוכר'], rows: [{ row: 2, tenantId: 6, name: 'ארז לוי', unit: '7', cells: [''] }, { row: 3, tenantId: 9, name: 'כהן', unit: '9', cells: ['ארז לוי'] }] });
    return [P.errors.length, P.slotItems.length && P.slotItems[0].ref];
  })(), [0, '6']);
}

// ════════════════════════════════════════════════════════════════
// v2.14.107 (ה11) — account bank file: a payer row WITHOUT the account that is LINKED as the
// payer (by acc.payer) of a row WITH it → that row's account. REAL planner / commit.
// ════════════════════════════════════════════════════════════════
{
  const fs = require('fs'), path = require('path');
  const lib = require('./test-lib');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const MAP = { colName: 0, colAmount: 1, colDate: 2, colNote: 3 };
  const NOW = '2026-10-20T10:00:00.000Z';
  const H = ['שם', 'סכום', 'תאריך', 'הערה'];
  const A = (id, o) => Object.assign({ id, label: 'חשמל', templateId: 'TE', amount: 200, openingDebt: 0, active: true }, o || {});
  const fx = () => ({
    config: { amount: 300, manualMonth: 'אוקטובר' },
    accountTemplates: [{ id: 'TE', label: 'חשמל', type: 'fixed', frequency: 'monthly', amount: 200 }],
    tenants: [
      { id: 1, name: 'ארז בעלים', phone: '0501111111', aptNumber: '7', tenant: { ref: '2' }, extraAccounts: [A('e1', { payer: 'tenant' })] },
      { id: 2, name: 'רון שוכר', phone: '0502222222', aptNumber: '7', suspended: true, extraAccounts: [] },
      { id: 3, name: 'שירה משכירה', phone: '0503333333', suspended: true, extraAccounts: [] },
      { id: 4, name: 'דירה ארבע', phone: '0504444444', aptNumber: '4', owner: { ref: '3' }, extraAccounts: [A('e4', { payer: 'owner' })] },
      { id: 5, name: 'דירה חמש', phone: '0505555555', aptNumber: '5', owner: { ref: '3' }, extraAccounts: [A('e5', { payer: 'owner' })] },
      { id: 6, name: 'דן כץ', phone: '0506666666', suspended: true, extraAccounts: [] },
      { id: 7, name: 'דירה שבע', phone: '0507777777', aptNumber: '17', tenant: { ref: '6' }, extraAccounts: [A('e7', { payer: 'owner' })] },
      { id: 8, name: 'נוי אור', phone: '0508888888', extraAccounts: [A('e8')] },
      { id: 9, name: 'דירה תשע', phone: '0509999999', aptNumber: '19', tenant: { ref: '8' }, extraAccounts: [A('e9', { payer: 'tenant' })] },
      { id: 10, name: 'משה לבד', phone: '0500000000', extraAccounts: [] }
    ],
    sentLog: {}, paymentHistory: {}, closedMonths: ['2026-09'], closedMonthsExtra: ['2026-09'], importedBankFingerprints: []
  });
  const plan = (d, rows, o) => S.planAccountBankImport(d, Object.assign({ templateId: 'TE', rows: [H].concat(rows), mapping: MAP, monthKey: '2026-10', nowIso: NOW }, o || {}));
  const R = {
    ron: ['רון שוכר', '200', '05/10/2026', ''], shira: ['שירה משכירה', '200', '06/10/2026', ''], dan: ['דן כץ', '200', '07/10/2026', ''],
    noy: ['נוי אור', '200', '08/10/2026', ''], moshe: ['משה לבד', '200', '09/10/2026', ''] };

  t.section('v2.14.107 (ה11) — routing a linked payer\'s transfer');
  {
    const d = fx(); const before = J(d);
    const p = plan(d, [R.ron, R.shira, R.dan, R.noy, R.moshe]);
    const m1 = p.matched.find(x => x.tenantId === 1);
    t.eq('רון (renter of apt 7, no account) → written to ארז\'s חשמל (payer = שוכר)', [!!m1, m1 && m1.amount, m1 && m1.via.map(v => v.name)], [true, 200, ['רון שוכר']]);
    t.eq('…the write is on ארז\'s account key', Object.keys(p.writes.sentLog).includes('1__acc__e1_אוקטובר'), true);
    t.eq('…the bank payer name is kept on the record', p.writes.history['1__acc__e1'][0].payerName, 'רון שוכר');
    const amb = p.ambiguous.find(a => a.viaPayer && a.viaPayer.name === 'שירה משכירה');
    t.eq('שירה owns 2 apartments → ambiguous, candidates = the 2 properties, nothing written', [!!amb, amb && amb.candidates.map(c => c.id), Object.keys(p.writes.sentLog).some(k => /^[45]__/.test(k))], [true, [4, 5], false]);
    const nd = p.noAccount.find(x => x.tenantId === 6);
    t.eq('דן is linked as renter of apt 17, but that account is paid by the owner → not written, explained', [!!nd, nd && nd.linkedTo], [true, [{ id: 7, name: 'דירה שבע', slot: 'tenant', payer: 'owner' }]]);
    t.eq('נוי has an account of her own → her own (never apt 19)', [p.matched.some(x => x.tenantId === 8), p.matched.some(x => x.tenantId === 9)], [true, false]);
    t.eq('משה: no account, no link → no account (as before, no linkedTo)', (x => [!!x, x && x.linkedTo])(p.noAccount.find(x => x.tenantId === 10)), [true, undefined]);
    t.eq('the plan is read-only', JSON.stringify(d), JSON.stringify(before));
    t.eq('ארז not listed unpaid; apts 4 / 5 still unpaid (undecided)', [p.unpaid.some(u => u.tenantId === 1), p.unpaid.filter(u => [4, 5].includes(u.tenantId)).length], [false, 2]);
    const k1 = plan(d, [R.shira]).ambiguous[0].rowKey;   // the key of THIS file (row index is part of it)
    const p2 = plan(d, [R.shira], { decisions: { [k1]: '5' } });
    t.eq('operator picks apt 5 → written to apt 5 via שירה', [Object.keys(p2.writes.sentLog), p2.matched[0].via.map(v => v.name)], [['5__acc__e5_אוקטובר'], ['שירה משכירה']]);
    const p3 = plan(d, [R.shira], { decisions: { [k1]: '10' } });
    t.eq('a pick outside the routes → invalid, nothing written', [p3.ambiguous[0].decision, Object.keys(p3.writes.sentLog).length], ['invalid', 0]);
  }

  t.section('v2.14.107 (ה11) — guards');
  {
    const d = fx(); d.tenants[0].extraAccounts[0].active = false;
    t.eq('the property account is "לא פעיל" → no route (no account, as before)', plan(d, [R.ron]).noAccount.map(x => x.tenantId), [2]);
    const d2 = fx(); d2.tenants[0].tenant = { name: 'רון שוכר', phone: '0502222222' };
    t.eq('a legacy TYPED renter (not a link) → no route', plan(d2, [R.ron]).matched.length, 0);
    const d3 = fx(); d3.tenants[0].extraAccounts[0].payer = 'owner';
    t.eq('payer switched to בעלים → רון is not the payer → explained, not written', (p => [p.matched.length, p.noAccount[0].linkedTo[0].payer])(plan(d3, [R.ron])), [0, 'owner']);
  }

  t.section('v2.14.107 (ה11) — commit, fingerprints, re-import, agent queue');
  {
    const d = fx();
    const r = S.runAccountBankImport(d, { templateId: 'TE', rows: [H, R.ron], mapping: MAP, monthKey: '2026-10', nowIso: NOW }, { source: 'manual' });
    Object.assign(d, J(r.patch));
    t.eq('commit: ארז\'s account paid 200, history record, fingerprint in the ACCOUNT store', [S.parseSentLogAmount(d.sentLog['1__acc__e1_אוקטובר']), (d.paymentHistory['1__acc__e1'] || []).length, (d.importedBankFingerprintsAcc.TE || []).length], [200, 1, 1]);
    t.eq('…the main fingerprints untouched', d.importedBankFingerprints, []);
    const again = plan(d, [R.ron]);
    t.eq('the same file again → already imported, nothing written', [again.alreadyImported.length, Object.keys(again.writes.sentLog).length], [1, 0]);
    const sp = S.extraAccountSplit(d, d.tenants[0], d.tenants[0].extraAccounts[0], '2026-10', 'אוקטובר');
    t.eq('the split sees ארז\'s חשמל as paid', [sp.paidNow, sp.owedCurrent], [200, 0]);
    const da = fx();
    const ra = S.runAccountBankImport(da, { templateId: 'TE', rows: [H, R.shira], mapping: MAP, monthKey: '2026-10', nowIso: NOW }, { source: 'agent', queueAmbiguous: true });
    const q = ((ra.patch || {}).pendingAmbiguousMatches || []).find(h => h.viaPayer);
    t.eq('agent: שירה\'s row is queued for the operator (extra scope, both properties)', [!!q, q && q.scope, q && q.templateId, q && q.candidates.map(c => c.id)], [true, 'extra', 'TE', [4, 5]]);
  }
  t.eq('the MAIN ועד import never routes by links (analyzeBankRowsServer untouched)', /payerSlot|accPayerRoutes/.test(lib.extractFunctions(src, ['analyzeBankRowsServer'])), false);
  t.eq('money core never reads links', ['recordPayment', 'closeMonthUnpaid', 'closeExtraAccountsUnpaid', 'calcTotalDebt', 'extraAccountSplit'].every(f => !/payerSlot|accPayerRoutes/.test(lib.extractFunctions(src, [f]))), true);
}


// ── v2.14.115 — admin opens a customer's system (impersonation token) ──────
function v2_14_115() {
  const lib = require('./test-lib');
  const src = lib.readSource('server.js');
  t.section('v2.14.115 — /api/admin/impersonate + authMiddleware with an admin-entry token');
  const jwt = require('jsonwebtoken');
  const SECRET = 'test-secret';
  const grab = (anchor) => {
    const start = src.indexOf(anchor);
    if (start < 0) throw new Error('anchor not found: ' + anchor);
    const bodyStart = src.indexOf('=> {', start) + 4;
    let depth = 1, i = bodyStart;
    while (i < src.length && depth > 0) { const ch = src[i]; if (ch === '{') depth++; else if (ch === '}') depth--; i++; }
    return src.slice(bodyStart, i - 1);
  };
  const future = new Date(Date.now() + 10 * 86400000).toISOString();
  const past = new Date(Date.now() - 86400000).toISOString();
  const mkUsers = () => [
    { id: 'u1', email: 'a@x.com', tenantId: 'T1', buildingName: 'בניין א', fullName: 'אבי', plan: 'trial', trialEnd: past },
    { id: 'u2', email: 'b@x.com', tenantId: 'T2', buildingName: 'בניין ב', plan: 'basic', suspended: true },
    { id: 'u3', email: 'c@x.com', buildingName: 'ללא בניין', plan: 'basic' },
    { id: 'u4', email: 'd@x.com', tenantId: 'T4', buildingName: 'בניין ד', plan: 'trial', trialEnd: future }
  ];
  const crm = {};
  const routeBody = grab("app.post('/api/admin/impersonate'");
  const runRoute = (body, users) => {
    const out = {};
    const env = { jwt, JWT_SECRET: SECRET, IMPERSONATE_TTL: '2h', loadUsers: () => users || mkUsers(), console: { log() {}, warn() {} },
      uuidv4: () => 'id1', getCRMCard: id => crm[id] || { notes: [], tasks: [], status: '', calls: [] }, saveCRMCard: (id, c) => { crm[id] = c; } };
    const mod = lib.runInSandbox('function handler(req, res) {' + routeBody + '}\nmodule.exports={handler};', env);
    mod.handler({ body, adminUser: { email: 'tal@admin' } }, { json: o => { out.r = o; } });
    return out.r;
  };
  const r = runRoute({ email: 'A@X.com ' });
  const dec = r && r.token ? jwt.verify(r.token, SECRET) : {};
  t.eq('known e-mail (any case / spaces) → ok + token', [r.ok, typeof r.token], [true, 'string']);
  t.eq('token = the customer\'s identity + imp = the admin', [dec.userId, dec.tenantId, dec.email, dec.buildingName, dec.imp], ['u1', 'T1', 'a@x.com', 'בניין א', 'tal@admin']);
  t.eq('token lives 2 hours (not 30 days like a login)', dec.exp - dec.iat, 7200);
  t.eq('the entry is logged on the customer\'s CRM card', [(crm.T1.calls || [])[0].kind, /tal@admin/.test(crm.T1.calls[0].summary)], ['impersonate', true]);
  t.eq('unknown e-mail → refused, no token', [runRoute({ email: 'zz@x.com' }).ok, runRoute({ email: 'zz@x.com' }).token], [false, undefined]);
  t.eq('no e-mail → refused', runRoute({}).ok, false);
  t.eq('user without a building → refused', runRoute({ email: 'c@x.com' }).ok, false);
  t.eq('route is Super Admin only', /app\.post\('\/api\/admin\/impersonate',\s*superAdminMiddleware/.test(src), true);
  t.eq('the reply never carries a password hash', JSON.stringify(r).includes('passHash'), false);

  const mw = lib.runInSandbox(lib.extractFunctions(src, ['authMiddleware']) + '\nmodule.exports={authMiddleware};',
    { jwt, JWT_SECRET: SECRET, loadUsers: () => mkUsers() }).authMiddleware;
  const call = (payload) => {
    const out = { status: 200, next: false };
    const tok = jwt.sign(payload, SECRET, { expiresIn: '1h' });
    mw({ headers: { authorization: 'Bearer ' + tok } }, { status(c) { out.status = c; return this; }, json(o) { out.body = o; return this; } }, () => { out.next = true; });
    return out;
  };
  t.eq('customer login, expired trial → 402 (unchanged)', call({ userId: 'u1', tenantId: 'T1' }).status, 402);
  t.eq('admin entry, expired trial → allowed', call({ userId: 'u1', tenantId: 'T1', imp: 'tal@admin' }).next, true);
  t.eq('customer login, suspended → 403 (unchanged)', call({ userId: 'u2', tenantId: 'T2' }).status, 403);
  t.eq('admin entry, suspended → allowed', call({ userId: 'u2', tenantId: 'T2', imp: 'tal@admin' }).next, true);
  t.eq('customer login, active trial → allowed (unchanged)', call({ userId: 'u4', tenantId: 'T4' }).next, true);
  t.eq('admin entry for a deleted user → 401', [call({ userId: 'gone', tenantId: 'TX', imp: 'tal@admin' }).status, call({ userId: 'gone', tenantId: 'TX', imp: 'tal@admin' }).next], [401, false]);
  t.eq('v2.14.120: a deleted user with a normal token → 401 (was allowed; changed ON PURPOSE)', [call({ userId: 'gone', tenantId: 'TX' }).status, call({ userId: 'gone', tenantId: 'TX' }).next], [401, false]);
}

// ════════════════════════════════════════════════════════════════
// v2.14.125 — INCIDENT 1.1.2027: on New Year's morning every member who paid the old fee got a
// phantom debt, and the project ignored December until the 08:00 close. REAL functions, frozen clock.
// ════════════════════════════════════════════════════════════════
function v2_14_125() {
  const lib = require('./test-lib');
  t.section('v2.14.125 — New Year: year of a stored month + the 1st before the close');
  const HEB = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const J1 = '2027-01-01T06:20:00Z', D31 = '2026-12-31T20:00:00Z';
  const N = lib.loadServer(J1), O = lib.loadServer(D31);
  const bk = (m, amt) => 'bank_import_2026-' + String(m).padStart(2, '0') + '-20T07:00:00.000Z_' + amt + '_payer_X';
  const AC = () => ({ id: 'p1', label: 'שיפוץ', type: 'fixed', frequency: 'monthly', amount: 1250, openingDebt: -500, payer: 'owner', active: true,
    amountTariffs: [{ rate: 0, startDate: '2000-01-01', endDate: '2026-11-01' }, { rate: 750, startDate: '2026-11-01', endDate: '2026-12-01' },
      { rate: 1250, startDate: '2026-12-01', endDate: '2027-02-01' }, { rate: 0, startDate: '2027-02-01', endDate: null }],
    project: { total: 3250, installments: 3, startMonth: '2026-11' } });
  const fx = () => {
    const d = { config: { amount: 250 }, defaultTariffs: [{ rate: 230, startDate: '2000-01-01', endDate: '2026-11-01' }, { rate: 250, startDate: '2026-11-01', endDate: null }],
      tenants: [{ id: 1, name: 'א', customAmount: null, openingDebt: 0, extraAccounts: [AC()] }, { id: 2, name: 'ב', customAmount: null, openingDebt: 0 }, { id: 3, name: 'ג', customAmount: null, openingDebt: 0 }],
      closedMonths: ['2026-09', '2026-10', '2026-11'], closedMonthsExtra: ['2026-09', '2026-10', '2026-11'], sentLog: {}, paymentHistory: {} };
    for (const id of [1, 2]) { d.paymentHistory[id] = [];
      for (let m = 4; m <= 12; m++) { const fee = m < 11 ? 230 : 250, paid = id === 2 && m === 10 ? 480 : fee;
        d.sentLog[id + '_' + HEB[m - 1]] = bk(m, paid);
        d.paymentHistory[id].push(Object.assign({ month: '2026-' + String(m).padStart(2, '0'), paid: true, amount: fee, paidAmount: paid, type: 'bank' }, paid > fee ? { creditBanked: true } : {})); } }
    // 3: a closed partial month, already in openingDebt
    d.tenants[2].openingDebt = 130; d.sentLog['3_ספטמבר'] = bk(9, 100); d.sentLog['3_דצמבר'] = bk(12, 250);
    d.paymentHistory[3] = [{ month: '2026-09', paid: true, amount: 230, paidAmount: 100, type: 'bank', shortfallBanked: true }, { month: '2026-12', paid: true, amount: 250, paidAmount: 250, type: 'bank' }];
    const K = '1__acc__p1'; d.sentLog[K + '_נובמבר'] = bk(11, 1250); d.sentLog[K + '_דצמבר'] = bk(12, 750);
    d.paymentHistory[K] = [{ month: '2026-11', paid: true, amount: 750, paidAmount: 1250, creditBanked: true }, { month: '2026-12', paid: true, amount: 1250, paidAmount: 750 }];
    return d;
  };
  const main = (S, d, i) => { const s = S.splitCurrentMonthDebt(d, d.tenants[i], S.getMonthKey(d.config), S.getEffectiveMonth(d.config)); return [s.owedNow, s.priorDebt, s.credit]; };
  const ext = (S, d) => { const s = S.extraAccountSplit(d, d.tenants[0], d.tenants[0].extraAccounts[0], S.getMonthKey(d.config), S.getEffectiveMonth(d.config)); return [s.owedNow, s.creditLeft]; };
  t.eq('1.1: paid the old fee all year → only January (was 250 + 140)', main(N, fx(), 0), [250, 0, 0]);
  t.eq('1.1: a surplus already banked is not counted again', main(N, fx(), 1), [250, 0, 0]);
  t.eq('1.1: a partial already banked is not counted twice', main(N, fx(), 2), [380, 130, 0]);
  t.eq('1.1: debt letter lists only January', N.buildDebtDetail(fx(), fx().tenants[1], '2027-01').months.map(m => m.monthKey), ['2027-01']);
  t.eq('1.1 before the close: project = 1,250 (was 750)', ext(N, fx()), [1250, 0]);
  { const d = fx(); const before = JSON.stringify(d); ext(N, d); t.eq('the preview of the close writes nothing', JSON.stringify(d), before);
    const pv = N.projectMemberView(d, d.tenants[0], d.tenants[0].extraAccounts[0], '2027-01', 'ינואר'); t.eq('progress = what was really paid', [pv.paid, pv.remaining], [2000, 1250]);
    N.closeExtraAccountsUnpaid(d, d.tenants[0], '2026-12'); d.closedMonthsExtra.push('2026-12');
    t.eq('after the REAL close: same number', ext(N, d), [1250, 0]); }
  t.eq('31.12: unchanged', [main(O, fx(), 0), ext(O, fx())], [[0, 0, 0], [0, 0]]);
  { const d = fx(); d.closedMonthsExtra = []; t.eq('a building that never closed a month: openingDebt as is', ext(N, d), [750, 0]); }
  { const d = fx(); const K = '1__acc__p1'; delete d.sentLog[K + '_דצמבר']; d.paymentHistory[K].pop(); t.eq('December not paid at all → in the debt before the close too', ext(N, d), [2000, 0]);
    d.paymentHistory[K].push({ month: '2026-12', paid: false, amount: 1250 }); t.eq('…an unpaid record is not counted twice', ext(N, d), [2000, 0]); }
  const mk = (h, v, ref, hist) => N.sentLogMonthKey(h, v, ref, hist);
  t.eq('year comes from the value', [mk('אפריל', bk(5, 230), '2027-01'), mk('דצמבר', 'manual_paid_2027-01-03T08:00:00Z_amount_250', '2027-01'), mk('ינואר', 'sent_2027-01-25T09:00:00Z', '2027-06')], ['2026-04', '2026-12', '2027-01']);
  t.eq('January paid ahead in December → by its record', mk('ינואר', bk(12, 250), '2027-01', [{ month: '2027-01', paid: true }]), '2027-01');
  t.eq('April 2026 marked late, in January 2027 → by its record', mk('אפריל', 'manual_paid_2027-01-01T06:21:00Z_amount_230', '2027-01', [{ month: '2026-04', paid: true }]), '2026-04');
  t.eq('no date in the value → reference year, as before', mk('אפריל', 'x', '2026-06'), '2026-04');
  { const src = lib.readSource('server.js'); const pd = src.slice(src.indexOf("app.post('/api/data', authMiddleware, (req, res) => {"));
    const blk = pd.slice(pd.indexOf('  if (req.body.sentLog) {'), pd.indexOf('  if (_undoPrev) {'));
    const d = fx(); const body = { sentLog: Object.assign({}, d.sentLog, { '1_ינואר': 'bank_import_2027-01-05T07:00:00.000Z_250_payer_X' }), bankMonthOverride: '2027-01' };
    new Function('req', 'loadTenantData', 'seedTariffsIfMissing', 'getMonthKey', 'hebMonthToMonthKey', 'sentLogMonthKey', 'sentLogStaleKeys', 'crMonthAdd', 'paymentRateForMonth', 'recordPayment', 'console', blk)
      ({ body, user: { tenantId: 'B' } }, () => d, N.seedTariffsIfMissing, N.getMonthKey, N.hebMonthToMonthKey, N.sentLogMonthKey, N.sentLogStaleKeys, N.crMonthAdd, N.paymentRateForMonth, N.recordPayment, { error() {}, log() {} });
    t.eq('January bank import adds January only (was + April–July 2027)', body.paymentHistory[1].map(r => r.month).filter(m => m > '2026-12'), ['2027-01']);
    t.eq('…and nothing for a member who did not pay', body.paymentHistory[2].filter(r => r.month > '2026-12').length, 0); }
  { const { findFutureCopies } = require('./check-newyear'); const d = fx(); const clean = findFutureCopies(d, '2027-01').length;
    d.paymentHistory[1].push({ month: '2027-04', paid: true, amount: 250, paidAmount: 230, type: 'bank' }, { month: '2027-01', paid: true, amount: 250, paidAmount: 250, type: 'bank' });
    d.sentLog['2_פברואר'] = 'bank_import_2027-01-05T07:00:00.000Z_250_payer_X'; d.paymentHistory[2].push({ month: '2027-02', paid: true, amount: 250, paidAmount: 250, type: 'bank' });
    t.eq('check-newyear: finds only the copied record; a payment in advance is left alone', [clean, findFutureCopies(d, '2027-01').map(h => h.tid + ' ' + h.month)], [0, ['1 2027-04']]); }
}
v2_14_125();

// v2.14.126 — last year's month is archived when it leaves the 12-month window; MAIN on the 1st.
function v2_14_126() {
  const lib = require('./test-lib');
  t.section('v2.14.126 — sentLog archive (every month, two years) + main debt on the 1st');
  const HEB = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const J = x => JSON.parse(JSON.stringify(x));
  const val = (mk, a) => 'bank_import_' + mk + '-10T08:00:00.000Z_' + a + '_payer_X';
  // member 1 pays every month on the 10th, 2026-04 → 2028-03; member 2 never pays; both have an extra account.
  let d = { config: { amount: 250 }, defaultTariffs: [{ rate: 250, startDate: '2000-01-01', endDate: null }], closedMonths: ['2026-03'], closedMonthsExtra: ['2026-03'], sentLog: {}, paymentHistory: { 1: [], 2: [] },
    tenants: [1, 2].map(id => ({ id, name: 'm' + id, customAmount: null, openingDebt: 0, extraAccounts: [{ id: 'x', label: 'ביטוח', type: 'fixed', frequency: 'monthly', amount: 50, openingDebt: 0, active: true }] })) };
  const bad = []; let months = 0;
  for (let y = 2026, m = 4; y < 2028 || m <= 3; m === 12 ? (m = 1, y++) : m++) {
    const mk = y + '-' + String(m).padStart(2, '0'), h = HEB[m - 1]; months++;
    const A = lib.loadServer(mk + '-02T10:00:00Z');
    const prev = A.monthBeforeKey(mk);
    if (!d.closedMonths.includes(prev)) { A.closeMonthUnpaidForBuilding(d, prev, HEB[Number(prev.slice(5)) - 1]); d.tenants.forEach(x => A.closeExtraAccountsUnpaid(d, x, prev)); d.closedMonthsExtra.push(prev); }
    d = A.archiveOldSentLog(d);
    const sp = i => A.splitCurrentMonthDebt(d, d.tenants[i], mk, h), ex = i => A.extraAccountSplit(d, d.tenants[i], d.tenants[i].extraAccounts[0], mk, h);
    if (sp(0).owedNow !== 250 || sp(0).emBal.status !== 'unpaid' || ex(0).owedNow !== 50) bad.push(mk + ' start: ' + JSON.stringify([sp(0).owedNow, sp(0).emBal.status, ex(0).owedNow]));
    if (!A.autoSendShouldRemind(d, d.tenants[0], mk)) bad.push(mk + ' no reminder');
    d.sentLog['2_' + h] = 'sent_' + mk + '-05T08:00:00.000Z';
    if (Object.keys(d.sentLog).some(k => k.startsWith('1_') && k.endsWith('_' + h))) bad.push(mk + ' key not free');
    for (const k of ['1', '1__acc__x']) { const fee = k === '1' ? 250 : 50;
      d.sentLog[k + '_' + h] = val(mk, A.accumulatePaidAmount(d.sentLog[k + '_' + h], fee)); (d.paymentHistory[k] = d.paymentHistory[k] || []).push({ month: mk, paid: true, amount: fee, paidAmount: fee, type: 'bank' }); }
    d = A.archiveOldSentLog(d);
    if (sp(0).owedNow !== 0 || ex(0).owedNow !== 0) bad.push(mk + ' after paying: ' + sp(0).owedNow + '/' + ex(0).owedNow);
    if (sp(1).owedNow !== 250 * months || ex(1).owedNow !== 50 * months) bad.push(mk + ' debtor: ' + sp(1).owedNow + '/' + ex(1).owedNow + ' want ' + 250 * months);
    if (d.sentLog['2_' + h] === undefined) bad.push(mk + ' reminder mark lost');
    if (A.archiveOldSentLog(d) !== d || JSON.stringify(A.archiveOldSentLog(J(d))) !== JSON.stringify(d)) bad.push(mk + ' not idempotent');
  }
  t.eq('24 months in a row, main + extra: each month opens unpaid, pays once, debt adds up', [months, bad], [24, []]);
  { const all = Object.values(d.sentLogArchive).reduce((s, x) => s + Object.keys(x).length, 0) + Object.keys(d.sentLog).length; t.eq('nothing deleted: 24 × (2 payments + 1 reminder)', all, 72); }

  const Ap = lib.loadServer('2027-04-05T08:00:00Z');
  const base = () => ({ config: { amount: 250 }, closedMonths: ['2027-03'], closedMonthsExtra: ['2027-03'], tenants: [{ id: 1, name: 'א', openingDebt: 0 }], sentLog: { '1_אפריל': val('2026-04', 230), '1_מאי': val('2026-05', 230) }, paymentHistory: { 1: [{ month: '2026-04', paid: true, amount: 230, paidAmount: 230 }, { month: '2026-05', paid: true, amount: 230, paidAmount: 230 }] } });
  { const x = Ap.archiveOldSentLog(base()); t.eq('April 2026 leaves, May 2026 stays', [Object.keys(x.sentLog), Object.keys(x.sentLogArchive)], [['1_מאי'], ['2026-04']]);
    t.eq('the old month is still readable by its real date', [Ap.sentLogValueFor(x, '1', '2026-04') === val('2026-04', 230), Ap.sentLogValueFor(x, '1', '2027-04'), Ap.sentLogValueFor(x, '1', '2026-05') === val('2026-05', 230)], [true, undefined, true]); }
  { const x = base(); x.sentLog['1_אפריל'] = 'sent_2027-04-02T08:00:00.000Z'; t.eq('this year\'s reminder is never archived', Ap.archiveOldSentLog(x).sentLog['1_אפריל'], 'sent_2027-04-02T08:00:00.000Z');
    x.sentLog['1_אפריל'] = val('2027-04', 250); t.eq('this year\'s payment without a record yet is never archived', Ap.archiveOldSentLog(x).sentLog['1_אפריל'], val('2027-04', 250)); }
  t.eq('a payment of April 2027 without its record is not pulled back to April 2026', Ap.sentLogMonthKey('אפריל', val('2027-04', 250), '2027-04', [{ month: '2026-04', paid: true }]), '2027-04');
  { const x = base(); x.sentLog['1_אפריל'] = 'paid'; t.eq('a value without a date goes by its record', Object.keys(Ap.archiveOldSentLog(x).sentLogArchive), ['2026-04']); }
  { const x = base(); x.config.manualMonth = 'מאי'; t.eq('a month set by hand ahead frees that month too', Object.keys(Ap.archiveOldSentLog(x).sentLog), []); }
  { // credit of a suspended month lives ONLY in the stored value (month-close never banks it)
    const x = base(); x.tenants[0].openingDebt = -200; x.sentLog = { '1_אפריל': val('2026-04', 100) }; x.paymentHistory[1] = [{ month: '2026-04', paid: true, amount: 0, paidAmount: 100 }];
    t.eq('credit of a suspended month survives the archive', [Ap.getCreditBalance(x, '1'), Ap.getCreditBalance(Ap.archiveOldSentLog(x), '1')], [300, 300]); }
  { const src = lib.readSource('server.js');
    const fn = n => lib.extractFunctions(src, [n]);
    t.eq('runs on every load and every save', [/return archiveOldSentLog\(JSON\.parse/.test(fn('loadTenantData')), /archiveOldSentLog\(Object\.assign\(current, patch\)\)/.test(fn('saveTenantData'))], [true, true]);
    t.eq('🧹 and 🧨 empty the archive', (src.match(/sentLogArchive: \{\},/g) || []).length, 2); }

  // the 1st, before the close
  const F = lib.loadServer('2027-02-01T06:00:00Z');
  const one = (x) => Object.assign({ config: { amount: 250 }, closedMonths: ['2026-12'], closedMonthsExtra: ['2026-12'], sentLog: {}, paymentHistory: {} }, x);
  const own = (d2) => { const before = JSON.stringify(d2); const s = F.splitCurrentMonthDebt(d2, d2.tenants[0], '2027-02', 'פברואר'); const a = [s.owedNow, s.owedPrior, s.credit];
    if (JSON.stringify(d2) !== before) a.push('WROTE'); F.closeMonthUnpaidForBuilding(d2, '2027-01', 'ינואר'); const q = F.splitCurrentMonthDebt(d2, d2.tenants[0], '2027-02', 'פברואר'); a.push([q.owedNow, q.owedPrior, q.credit].join() === a.slice(0, 3).join()); return a; };
  const T = (o, more) => one(Object.assign({ tenants: [Object.assign({ id: 1, name: 'א', openingDebt: 0 }, o)] }, more));
  t.eq('January unpaid → in the debt before the close; same after it', own(T({})), [500, 250, 0, true]);
  t.eq('unpaid + reminded', own(T({}, { sentLog: { '1_ינואר': 'sent_2027-01-25T09:00:00Z' }, paymentHistory: { 1: [{ month: '2027-01', paid: false, type: 'wa_sent', amount: 250 }] } })), [500, 250, 0, true]);
  t.eq('partial 100', own(T({}, { sentLog: { '1_ינואר': val('2027-01', 100) }, paymentHistory: { 1: [{ month: '2027-01', paid: true, amount: 250, paidAmount: 100 }] } })), [400, 150, 0, true]);
  t.eq('surplus 100', own(T({}, { sentLog: { '1_ינואר': val('2027-01', 350) }, paymentHistory: { 1: [{ month: '2027-01', paid: true, amount: 250, paidAmount: 350 }] } })), [150, 0, 100, true]);
  t.eq('credit 250 covers January, not February', own(T({ openingDebt: -250 })), [250, 0, 0, true]);
  t.eq('suspended → nothing added', own(T({ suspended: true, openingDebt: 70 })), [70, 70, 0, true]);
  t.eq('a building that never closed a month → as before', F.splitCurrentMonthDebt(T({}, { closedMonths: [] }), T({}).tenants[0], '2027-02', 'פברואר').owedNow, 250);
  { const x = T({}); const row = F.buildExcessDebtRows(Object.assign(x, { config: { amount: 250, excessDebtThreshold: 100 } })).rows[0]; t.eq('debt letter adds up on the 1st', [row.owed, row.months.reduce((s, m) => s + m.shortfall, 0) + row.openingDebt], [500, 500]); }
}
v2_14_126();

function v2_14_128() {
  const lib = require('./test-lib');
  t.section('v2.14.128 — one member = one id; 0c: the portal card gets the gross month from the server');
  const src = lib.readSource('server.js'), { newDuplicateIds: nd } = lib.runInSandbox(lib.extractFunctions(src, ['newDuplicateIds']) + 'module.exports={newDuplicateIds};');
  const L = (...ids) => ids.map(id => ({ id }));
  t.eq('two new rows with one id (number / text are the same id)', nd(L(1), L(1, 2, '2')), ['2']);
  t.eq('a new row on a stored id', nd(L(1), L(1, 1)), ['1']);
  t.eq('ids already doubled in the store do not block a save', nd(L(1, 1, 2), L(1, 1, 2, 3)), []);
  t.eq('a third row on a doubled id is new', nd(L(1, 1), L(1, 1, 1)), ['1']);
  t.eq('no members / empty', [nd(undefined, L(1)), nd(L(1), [])], [[], []]);
  const { findDuplicateIds } = require('./check-duplicate-ids');
  t.eq('the scan: who shares, and how many ledger keys', findDuplicateIds({ tenants: [{ id: 1, name: 'א' }, { id: 12, name: 'ב' }, { id: '1', name: 'ג' }], paymentHistory: { 1: [], 12: [], '1__acc__x': [] }, sentLog: { '1_מאי': 'x', '12_מאי': 'x' }, sentLogArchive: { '2026-01': { '1_ינואר': 'x' } } }),
    [{ id: '1', rows: [{ row: 2, name: 'א' }, { row: 4, name: 'ג' }], ledger: 4 }]);
  const S3 = lib.loadServer(), mk = S3.getMonthKey({}), em = S3.getEffectiveMonth({});
  const d = { config: {}, tenants: [{ id: 1, name: 'א', customAmount: 100, extraAccounts: [{ id: 'a', label: 'ביטוח', type: 'fixed', amount: 300, openingDebt: -50 }, { id: 's', label: 'מושהה', amount: 40, openingDebt: 20, suspended: true }] }], sentLog: { ['1__acc__a_' + em]: 'manual_paid_x_amount_100' }, paymentHistory: {} };
  const v = lib.loadPortalRoute(d, 1).accountsView;
  t.eq('REAL portal route: monthDue = split.monthDue (gross), owedCurrent net of credit', v.map(a => [a.monthDue, a.owedCurrent, a.owedNow]), [[200, 150, 150], [0, 0, 20]]);
  const det = S3.buildDebtDetail(d, d.tenants[0], mk).accounts;
  t.eq('0c: suspended account — letter, portal and split agree (carried debt only)', [det.find(a => a.label === 'מושהה').total, det.find(a => a.label === 'מושהה').months.length, S3.extraAccountSplit(d, d.tenants[0], d.tenants[0].extraAccounts[1], mk, em).owedNow], [20, 0, 20]);
}
v2_14_128();

v2_14_115();
(async () => { await v2_14_57_async(); await v2_14_64_async(); await v2_14_79_async(); await v2_14_85_async(); await v2_14_86_async(); await v2_14_87_async(); await v2_14_88_async(); process.exit(t.done() ? 1 : 0); })();
