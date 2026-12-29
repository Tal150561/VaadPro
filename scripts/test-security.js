/**
 * test-security.js — v2.14.119. Runs the REAL server (temp DATA_DIR, random port) and the
 * REAL page functions against hostile input. Each check = a hole that was open in 2.14.118.
 */
const fs = require('fs'), os = require('os'), path = require('path'), vm = require('vm');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
let pass = 0; const failed = [];
const ok = (name, cond, info) => { if (cond) { pass++; console.log('    ✓ ' + name); } else { failed.push(name); console.log('    ✗ ' + name + (info !== undefined ? '  → ' + JSON.stringify(info).slice(0, 300) : '')); } };
const section = s => console.log('\n  ── ' + s + ' ──');
const EVIL = '<img src=x onerror=1>"\'`)';
const noTag = h => !/<img/i.test(h);

// ── pages ──────────────────────────────────────────────────────
function fnSrc(src, name) {
  const m = src.match(new RegExp('^(?:async )?function ' + name + '\\s*\\([\\s\\S]*?^\\}', 'm'));
  if (!m) throw new Error('function not found: ' + name);
  return m[0] + '\n';
}
function pageCtx(src, names, vars) {
  const els = {};
  const el = id => els[id] || (els[id] = { id, innerHTML: '', textContent: '', value: '', style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, querySelectorAll: () => [], addEventListener() {} });
  const ctx = Object.assign({ console, document: { getElementById: el, querySelectorAll: () => [], addEventListener() {} } }, vars);
  vm.createContext(ctx);
  vm.runInContext(names.map(n => fnSrc(src, n)).join('\n'), ctx);
  return { ctx, el };
}
function pages() {
  const admin = read('public/admin.html'), app = read('public/app.html'), portal = read('public/tenant-portal.html');
  section('pages: hostile text stays text');
  {
    const u = { email: EVIL, fullName: EVIL, buildingName: EVIL, phone: EVIL, tenantId: 't1', plan: 'trial', trialEnd: '2030-01-01', createdAt: '2026-01-01' };
    const { ctx, el } = pageCtx(admin, ['esc', 'act', 'renderCustomers', 'renderMsgLog', 'renderCRMCalls', 'renderCRMTasks', 'renderCRMHistory', 'renderLeads', 'renderRecipients'],
      { adminRole: 'super', planLabel: x => x, formatDate: x => x, formatDateTime: x => x, allLeads: [{ id: EVIL, name: EVIL, email: EVIL, phone: EVIL, source: EVIL, notes: EVIL, status: EVIL }], allCustomers: [u], currentRecipTab: 'customers', updateSelectedCount() {} });
    ctx.renderCustomers([u]); const h = el('customersBody').innerHTML;
    ok('admin customers: name / phone / building / mail from the public form', noTag(h) && h.includes('&lt;img'), h);
    const arg = /data-act="openCRM" data-args="([^"]*)"/.exec(h);
    const back = arg && JSON.parse(arg[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#96;/g, '`').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    ok('admin buttons: the data reaches the handler unchanged', back && back[0] === 't1' && back[1] === EVIL, back);
    ctx.renderMsgLog([{ to: EVIL, subject: EVIL, channel: 'email', status: 'sent' }]); ok('admin message log', noTag(el('msgLogBody').innerHTML));
    ctx.renderCRMCalls([{ id: EVIL, summary: EVIL }]); ctx.renderCRMTasks([{ id: EVIL, text: EVIL }]); ctx.renderCRMHistory([{ message: EVIL }]);
    ok('admin CRM: calls, tasks, history', ['crmCallsList', 'crmTasksList', 'crmHistoryList'].every(i => el(i).innerHTML && noTag(el(i).innerHTML)));
    ctx.renderLeads(); ctx.renderRecipients(); ok('admin leads + recipients', noTag(el('leadsBody').innerHTML) && noTag(el('recipientsList').innerHTML));
    ok('admin: no onclick built from customer data', !/onclick='[a-zA-Z]+\("\$\{/.test(admin));
    const allow = (/const fns = \{([^}]*)\}/.exec(admin) || [])[1] || '';
    const used = [...new Set([...admin.matchAll(/\bact\('(\w+)'/g)].map(m => m[1]))];
    ok('admin: every data-act function is in the listener and defined', used.length >= 10 && used.every(f => new RegExp('\\b' + f + '\\b').test(allow) && new RegExp('function ' + f + '\\(').test(admin)), used);
    const nav = pageCtx(admin, ['showPage'], { event: { currentTarget: {} }, window: { innerWidth: 1200 }, sidebarPinned: false });
    let threw = false; try { nav.ctx.showPage('messaging'); } catch (e) { threw = true; }
    ok('📨 from a customer row opens the messages page (delegated click)', !threw);
    ok('admin session is not in localStorage', !/localStorage\.(get|set)Item\('vaadpro_admin_/.test(admin) && /sessionStorage\.removeItem\('vaadpro_admin_'/.test(app));
  }
  {
    const t = { id: EVIL, status: EVIL, category: EVIL, description: EVIL, location: 'דירה', floor: EVIL, entrance: EVIL, tenantName: EVIL, vendor: EVIL, cost: EVIL, lastNote: EVIL, createdAt: '2026-01-01' };
    const { ctx, el } = pageCtx(app, ['esc', 'tktRender', 'tktOpenEdit'], { tktData: [t], TKT_STATUS_COLOR: {}, openModal() {}, tktCurrentId: null });
    ctx.tktRender(); ctx.tktOpenEdit(EVIL);
    ok('committee tickets list + edit window', noTag(el('tktList').innerHTML) && noTag(el('tktEditInfo').innerHTML) && el('tktEditInfo').innerHTML.includes('&lt;img'));
    const P = pageCtx(portal, ['portalEsc', 'renderTktPortalList'], { TKT_STATUS_COLOR_P: {} });
    P.ctx.renderTktPortalList([t]); ok('portal tickets list', noTag(P.el('tktPortalList').innerHTML) && P.el('tktPortalList').innerHTML.includes('&lt;img'));
    ok('meeting confirmations: name + note escaped', !/\$\{c\.name\}/.test(app) && !/'\+c\.confirmation\.note\+'/.test(app));
  }
}

// ── server ─────────────────────────────────────────────────────
function boot(extra) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsec-')), port = 20000 + Math.floor(Math.random() * 20000);
  const env = Object.assign({}, process.env, { DATA_DIR: dir, PORT: String(port), JWT_SECRET: 'test-jwt', BRIDGE_SECRET: 'test-bridge', ADMIN_EMAIL: 'admin@t.test', ADMIN_PASSWORD: 'adminpass', RESEND_API_KEY: '', SMTP_USER: '', SMTP_HOST: '', ANTHROPIC_API_KEY: '', WA_MODE: 'server' }, extra || {});
  const p = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; p.stdout.on('data', d => log += d); p.stderr.on('data', d => log += d);
  const B = 'http://127.0.0.1:' + port;
  const call = async (method, url, body, headers) => {
    const r = await fetch(B + url, { method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers), body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    const text = await r.text(); let b; try { b = JSON.parse(text); } catch (e) { b = text; } return { s: r.status, b };
  };
  const ready = async () => { for (let i = 0; i < 100; i++) { try { await call('GET', '/api/maps-key'); return; } catch (e) { await new Promise(r => setTimeout(r, 150)); } } throw new Error('server did not start\n' + log.slice(-1500)); };
  return { p, call, ready, dir, log: () => log, stop: () => { p.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} } };
}
async function server() {
  const S = boot();
  try {
    await S.ready();
    const { call } = S;
    const reg = async (n, x) => (await call('POST', '/api/auth/register', Object.assign({ email: n + '@t.test', password: 'secret1', buildingName: n }, x))).b;
    const H = t => ({ Authorization: 'Bearer ' + t });
    const A = (await reg('victim')).token, E = (await reg('evil', { fullName: '<img src=x onerror=1>דנה', phone: '<b>050', buildingName: 'צה"ל 5' })).token;
    section('1. no customer can touch another building');
    await call('POST', '/api/data', { tenants: [{ id: 1, name: 'dana', phone: '' }] }, H(A));
    await call('POST', '/api/data', { paymentHistory: { 1: [{ month: '2026-05', paid: true, amount: 300, type: 'manual' }] } }, H(A));
    const ph = async () => JSON.stringify((await call('GET', '/api/data', undefined, H(A))).b.paymentHistory);
    const before = await ph();
    for (const u of ['fix-payment?tenantId=1&month=2026-05&paid=false&', 'fix-month?month=2026-05&', 'fix-wasent?']) ok('/api/admin/' + u.split('?')[0] + ' is gone', (await call('GET', '/api/admin/' + u + 'token=' + E)).s === 404);
    ok('the other building is unchanged', before.includes('2026-05') && await ph() === before);
    section('2. registration: plain text + a real address');
    const ad = (await call('POST', '/api/admin/login', { email: 'admin@t.test', password: 'adminpass' })).b.token, AH = { 'x-admin-token': ad };
    const u = (await call('GET', '/api/admin/tenants', undefined, AH)).b.users.find(x => x.email === 'evil@t.test');
    ok('< > never stored; Hebrew and quotes kept', !/[<>]/.test(u.fullName + u.phone) && u.fullName.includes('דנה') && u.buildingName === 'צה"ל 5', u);
    ok('markup in the mail address → refused', (await reg('x', { email: '"><img src=x>@t.test' })).ok === false);
    ok('a normal address works (dots, plus)', (await reg('x', { email: ' Tal.b+1@mail.co.il ' })).ok === true);
    section('3. a malformed request never stops the server');
    for (const [url, body] of [['/api/auth/login', { email: {}, password: 'x' }], ['/api/auth/login', { email: 'a@b.co', password: ['x'] }], ['/api/auth/register', { email: 'n@t.test', password: 123456 }], ['/api/auth/forgot', { email: [] }], ['/api/auth/reset', { token: {}, password: 'x' }], ['/api/admin/login', { email: 5, password: 'x' }]])
      ok(url + ' ' + JSON.stringify(body) + ' → 400', (await call('POST', url, body)).s === 400);
    const bad = await call('POST', '/api/auth/login', '{bad'); ok('broken JSON → 400 JSON without a stack trace', bad.s === 400 && bad.b.ok === false && !JSON.stringify(bad.b).includes('server.js'), bad);
    const thrown = await call('POST', '/api/send-email-tenant', { to: 'a@b.co', subject: 's', body: { x: 1 } }, H(A)); ok('an async route that throws → 500, not a crash', thrown.s === 500, thrown);
    ok('still alive, login still works', (await call('POST', '/api/auth/login', { email: 'victim@t.test', password: 'secret1' })).b.ok === true && S.p.exitCode === null);
    section('4. portal text: closed lists + caps');
    const pt = (await call('POST', '/api/portal/token', { tenantId: '1' }, H(A))).b.token;
    ok('unknown category → refused', (await call('POST', '/api/portal/ticket', { token: pt, category: '<img>', description: 'd' })).b.ok === false);
    const tk = await call('POST', '/api/portal/ticket', { token: pt, category: 'חשמל', description: 'שורה 1\nשורה 2 ' + 'x'.repeat(5000), location: 'דירה', floor: '3', priority: '<b>' });
    const t0 = (await call('GET', '/api/tickets', undefined, H(A))).b.tickets[0];
    ok('a real ticket works: text kept, capped, priority from the list', tk.b.ok && t0.description.startsWith('שורה 1\nשורה 2') && t0.description.length <= 2000 && t0.location === 'דירה' && t0.floor === '3' && t0.priority === 'רגיל', t0);
    await call('POST', '/api/meetings', { date: '2026-12-01' }, H(A));
    const mid = (await call('GET', '/api/meetings', undefined, H(A))).b.meetings[0].id;
    ok('meeting answer still saved', (await call('POST', '/api/portal/meetings/' + mid + '/confirm', { token: pt, type: 'disagree', note: 'לא מסכים' })).b.ok === true && (await call('GET', '/api/portal/meetings?token=' + pt)).b.meetings[0].myConfirmation.note === 'לא מסכים');
    ok('an id that could leave onclick → 400, nothing saved', (await call('POST', '/api/data', { tenants: [{ id: '1);x(', name: 'n' }] }, H(A))).s === 400 && (await call('GET', '/api/data', undefined, H(A))).b.tenants[0].name === 'dana');
    ok('normal ids pass (number, decimal, uuid)', (await call('POST', '/api/data', { tenants: [{ id: 1, name: 'dana' }, { id: 1.5, name: 'b' }, { id: 'a1-b2', name: 'c' }] }, H(A))).b.ok === true);
    section('5. Bridge + installer closed in server mode');
    const sec = { 'x-bridge-secret': 'test-bridge' };
    for (const [m, url, b, h] of [['GET', '/api/bridge/config', undefined, H(E)], ['GET', '/api/bridge/download', undefined, H(E)], ['POST', '/api/bridge/status', { tenantId: 't', status: 'qr', qrDataUrl: 'x' }, sec], ['GET', '/api/bridge/queue/t', undefined, sec], ['POST', '/api/bridge/ack', {}, sec], ['GET', '/API/Bridge/config', undefined, H(E)], ['POST', '/api/installer/token', {}, H(E)], ['POST', '/api/installer/redeem', { token: 'x' }], ['GET', '/api/admin/init-modules?secret=test-bridge'], ['GET', '/vaadpro-setup.bat'], ['GET', '/vaadpro-setup.ps1']])
      ok(m + ' ' + url.split('?')[0] + ' → 410', (await call(m, url, b, h)).s === 410);
    ok('WhatsApp status route still answers', (await call('GET', '/api/status', undefined, H(A))).b.status === 'disconnected');
    ok('?secret= never leaks in an answer', !JSON.stringify((await call('GET', '/api/bridge/config', undefined, H(E))).b).includes('test-bridge'));
  } finally { S.stop(); }
  const C = boot({ WA_MODE: 'cloud', HTTPS_PROXY: '' });
  try {
    await C.ready();
    ok('WA_MODE=cloud keeps the Bridge working', (await C.call('POST', '/api/bridge/status', { tenantId: 't', status: 'ready' }, { 'x-bridge-secret': 'test-bridge' })).b.ok === true);
  } finally { C.stop(); }
}

(async () => {
  try { pages(); await server(); } catch (e) { failed.push('crash: ' + e.message); console.error(e); }
  console.log(failed.length ? `\n  ❌ security: ${failed.length} FAILED (${failed.join(' · ')})` : `\n  ✅ security: ${pass} passed`);
  process.exit(failed.length ? 1 : 0);
})();
