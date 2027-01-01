// v2.14.125 — the money / render fixtures are written for 2026. From 1.1.2027 "today" in them was a
// different year and they failed for that reason only. Start the clock of these suites at 30.12.2026;
// New Year itself is tested with its own frozen clock (test-money-server.js › v2_14_125).
// VP_TEST_NOW=<ISO> runs them on another day.
const RealDate = Date;
const shift = +new RealDate(process.env.VP_TEST_NOW || '2026-12-30T10:00:00Z') - RealDate.now();
globalThis.Date = class Date extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(RealDate.now() + shift); }
  static now() { return RealDate.now() + shift; }
};
