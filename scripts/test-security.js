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
  return { p, call, ready, dir, port, log: () => log, stop: () => { p.kill(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} } };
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
    const thrown = await (async () => { const m = await call('POST', '/api/maintenance', { name: 'x', frequencyMonths: 1, alertTo: 5 }, H(A)); return call('POST', '/api/maintenance/' + m.b.task.id + '/alert', {}, H(A)); })(); ok('an async route that throws → 500, not a crash', thrown.s === 500, thrown);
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
    // v2.14.128 — one member = one id (the real route)
    const ids = async () => (await call('GET', '/api/data', undefined, H(A))).b.tenants.map(x => x.id);
    const before128 = JSON.stringify(await ids()), dupe = await call('POST', '/api/data', { tenants: [{ id: 1, name: 'dana' }, { id: 9, name: 'x' }, { id: 9, name: 'y' }] }, H(A));
    ok('two members with one id → refused with a message, nothing saved', dupe.b.ok === false && dupe.b.limitError === true && /אותו מזהה/.test(dupe.b.error) && JSON.stringify(await ids()) === before128);
    ok('a full backup restore is not blocked, and saving afterwards still works', (await call('POST', '/api/data', { tenants: [{ id: 1, name: 'dana' }, { id: 9, name: 'x' }, { id: 9, name: 'y' }], paymentHistory: {} }, H(A))).b.ok === true && (await call('POST', '/api/data', { tenants: [{ id: 1, name: 'dana' }, { id: 9, name: 'x2' }, { id: 9, name: 'y' }] }, H(A))).b.ok === true);
    await call('POST', '/api/data', { tenants: [{ id: 1, name: 'dana' }, { id: 1.5, name: 'b' }, { id: 'a1-b2', name: 'c' }] }, H(A));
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

// ── v2.14.120 ──────────────────────────────────────────────────
async function round2() {
  const crypto = require('crypto'), src = read('server.js');
  const box = { require, Buffer, Math, String, Array, crypto2fa: crypto, console }; vm.createContext(box);
  vm.runInContext("const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';\n" + ['b32Encode', 'b32Decode', 'totpAt', 'totpStep', 'mailCap'].map(n => fnSrc(src, n)).join(''), box);
  section('120 · two-step codes (RFC 6238 vectors)');
  const RFC = box.b32Encode(Buffer.from('12345678901234567890'));
  ok('secret coding + the standard test times', RFC === 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' && [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']].every(([s, c]) => box.totpAt(RFC, Math.floor(s / 30)) === c));
  ok('±30s accepted, 90s not, a used step refused', box.totpStep(RFC, '287082', 0, 80000) === 1 && box.totpStep(RFC, '287082', 0, 150000) === 0 && box.totpStep(RFC, '287082', 1, 59000) === 0);
  ok('mail cap: 300 · large building ×2 · trial 50', box.mailCap({ tenants: [1] }, { plan: 'basic' }) === 300 && box.mailCap({ tenants: Array(200) }, { plan: 'premium' }) === 400 && box.mailCap({}, { plan: 'trial' }) === 50);
  const otp = (secret, off) => box.totpAt(secret, Math.floor(Date.now() / 30000) + (off || 0));

  const S = boot();
  try {
    await S.ready(); const { call } = S; const AT = t => ({ 'x-admin-token': t }), H = t => ({ Authorization: 'Bearer ' + t });
    const ip = n => ({ 'x-real-ip': '10.0.0.' + n });
    const login = (body, h) => call('POST', '/api/admin/login', Object.assign({ email: 'admin@t.test', password: 'adminpass' }, body), h);
    const reg = async n => (await call('POST', '/api/auth/register', { email: n + '@t.test', password: 'secret1', buildingName: n })).b.token;
    const A = await reg('vaad'), Z = await reg('gone');
    section('120 · sessions end when they should');
    let T = (await login()).b.token;
    ok('customer signed in', (await call('GET', '/api/data', undefined, H(A))).s === 200);
    await call('POST', '/api/admin/reset-password', { email: 'vaad@t.test', newPassword: 'secret2' }, AT(T));
    ok('password change → the old session is out', (await call('GET', '/api/data', undefined, H(A))).s === 401);
    const A2 = (await call('POST', '/api/auth/login', { email: 'vaad@t.test', password: 'secret2' })).b.token;
    ok('new sign-in works', (await call('GET', '/api/data', undefined, H(A2))).s === 200);
    const imp = (await call('POST', '/api/admin/impersonate', { email: 'vaad@t.test' }, AT(T))).b.token;
    ok('↗️ admin entry works after a password change', (await call('GET', '/api/data', undefined, H(imp))).s === 200);
    await call('POST', '/api/admin/delete-customer', { email: 'gone@t.test' }, AT(T));
    ok('deleted customer → out, nothing written', (await call('POST', '/api/data', { tenants: [] }, H(Z))).s === 401);
    section('120 · viewer reads only');
    ok('short admin password → refused', (await call('POST', '/api/admin/admins', { email: 'v@t.test', name: 'v', role: 'viewer', password: 'short123' }, AT(T))).b.ok === false);
    await call('POST', '/api/admin/admins', { email: 'v@t.test', name: 'v', role: 'viewer', password: 'viewer-pass-1' }, AT(T));
    const V = (await login({ email: 'v@t.test', password: 'viewer-pass-1' })).b.token;
    ok('reads', (await call('GET', '/api/admin/tenants', undefined, AT(V))).s === 200);
    const writes = [...src.matchAll(/^app\.(post|patch|put|delete)\('(\/api\/admin\/[^']+)', (?:adminAuth|superAdmin)Middleware/gm)].filter(m => !m[2].includes('/2fa/'));
    const got = []; for (const [, m, u] of writes) got.push((await call(m.toUpperCase(), u.replace(/:\w+/g, 'x'), {}, AT(V))).s);
    ok('EVERY admin write route refuses a viewer (' + writes.length + ')', writes.length > 25 && got.every(s => s === 403), writes.map((w, i) => w[2] + ' ' + got[i]).filter((x, i) => got[i] !== 403));
    ok('…also the AI helper', (await call('POST', '/api/ai-improve', { text: 'x' }, AT(V))).s !== 200 || (await call('POST', '/api/ai-improve', { text: 'x' }, AT(V))).b.ok === false);
    const vid = (await call('GET', '/api/admin/admins', undefined, AT(T))).b.admins.find(a => a.role === 'viewer').id;
    await call('DELETE', '/api/admin/admins/' + vid, undefined, AT(T));
    ok('deleted admin → out at once', (await call('GET', '/api/admin/tenants', undefined, AT(V))).s === 401);
    ok('the last Super Admin still cannot be removed', (await call('DELETE', '/api/admin/admins/super-1', undefined, AT(T))).b.ok === false);
    section('120 · two-step sign-in, whole life');
    ok('needs the password again', (await call('POST', '/api/admin/2fa/setup', { password: 'nope' }, AT(T))).b.ok === false);
    const su = (await call('POST', '/api/admin/2fa/setup', { password: 'adminpass' }, AT(T))).b;
    ok('setup: QR + secret; sign-in not affected before a code proves it', su.ok && /^data:image\/png/.test(su.qr) && (await login()).b.ok === true);
    ok('wrong code → not enabled', (await call('POST', '/api/admin/2fa/enable', { code: '000000' }, AT(T))).b.ok === false);
    const en = (await call('POST', '/api/admin/2fa/enable', { code: otp(su.secret) }, AT(T))).b;
    ok('enabled: 10 codes; other sessions out, this one continues', en.ok && en.codes.length === 10 && (await call('GET', '/api/admin/tenants', undefined, AT(T))).s === 401 && (await call('GET', '/api/admin/tenants', undefined, AT(en.token))).s === 200);
    T = en.token;
    const n1 = (await login()).b; ok('password only → asks for a code, no token', n1.ok === false && n1.needCode === true && !n1.token);
    ok('wrong password never reveals that a code is needed', !(await login({ password: 'x' })).b.needCode);
    ok('the code used to enable cannot be used again', (await login({ code: otp(su.secret) })).b.ok === false);
    const c1 = otp(su.secret, 1), in1 = (await login({ code: c1 })).b; ok('a new code signs in; the same code twice does not', in1.ok === true && (await login({ code: c1 })).b.ok === false);
    ok('a backup code works once (any case, no dash)', (await login({ code: en.codes[0].toLowerCase().replace('-', '') })).b.ok === true && (await login({ code: en.codes[0] })).b.ok === false && (await call('GET', '/api/admin/2fa/status', undefined, AT(T))).b.backupLeft === 9);
    const raw = fs.readFileSync(path.join(S.dir, '_admins.json'), 'utf8'); ok('backup codes are stored only as hashes', !en.codes.some(c => raw.includes(c) || raw.includes(c.replace('-', ''))));
    ok('the list never carries the secret', !JSON.stringify((await call('GET', '/api/admin/admins', undefined, AT(T))).b).includes(su.secret));
    const own = (await call('POST', '/api/admin/admins/super-1/password', { password: 'adminpass-long' }, AT(T))).b;
    ok('own password change: this screen gets a new session, the old one is out', own.ok && (await call('GET', '/api/admin/tenants', undefined, AT(own.token))).s === 200 && (await call('GET', '/api/admin/tenants', undefined, AT(T))).s === 401);
    const off = (await call('POST', '/api/admin/2fa/disable', { password: 'adminpass-long', code: en.codes[1] }, AT(own.token))).b;
    ok('disable needs password + code; then password alone signs in', off.ok === true && (await login({ password: 'adminpass-long' })).b.ok === true);
    T = off.token;
    section('120 · guessing is limited');
    let blocked = 0; for (let i = 0; i < 12; i++) if ((await call('POST', '/api/auth/login', { email: 'vaad@t.test', password: 'bad' + i }, ip(1))).s === 429) blocked++;
    ok('8 wrong passwords, then 429', blocked === 4, blocked);
    ok('the owner from another address is not locked out', (await call('POST', '/api/auth/login', { email: 'vaad@t.test', password: 'secret2' }, ip(2))).b.ok === true);
    ok('another account from the same address is not blocked', (await call('POST', '/api/auth/login', { email: 'x@t.test', password: 'bad' }, ip(1))).s === 200);
    let okN = 0; for (let i = 0; i < 30; i++) if ((await call('POST', '/api/auth/login', { email: 'vaad@t.test', password: 'secret2' }, ip(3))).b.ok) okN++;
    ok('correct sign-ins never count', okN === 30, okN);
    const par = await Promise.all(Array.from({ length: 30 }, (_, i) => call('POST', '/api/admin/login', { email: 'admin@t.test', password: 'p' + i }, ip(4))));
    ok('30 guesses at the same moment → only 8 are checked', par.filter(r => r.s !== 429).length === 8);
    let sp = 0; for (let i = 0; i < 25; i++) if ((await call('POST', '/api/auth/register', { email: 'r' + i + '@t.test', password: 'secret1' }, ip(5))).s === 429) sp++;
    ok('registrations from one address: 20 an hour', sp === 5, sp);
    section('120 · mail only to the building list');
    await call('POST', '/api/data', { tenants: [{ id: 1, name: 'א', phone: '', email: 'Dana@mail.co.il' }] }, H(A2));
    const mail = async (to, o) => (await call('POST', '/api/send-email-tenant', Object.assign({ to, subject: 's', body: 'b' }, o), H(A2))).b.error || '';
    const NO = 'רק לכתובת שמופיעה ברשימת הבניין';
    ok('a stranger / a list / a joined address → refused', (await mail('x@evil.co')).includes(NO) && (await mail(['dana@mail.co.il', 'x@evil.co'])).includes(NO) && (await mail('dana@mail.co.il,x@evil.co')).includes(NO));
    ok('a member (any case) and the committee itself pass the check', !(await mail('dana@mail.co.il')).includes(NO) && !(await mail('vaad@t.test')).includes(NO));
    const F = src.slice(src.indexOf('const mailCount'), src.indexOf('async function sendBuildingMail'));
    const m = vm.runInNewContext('(() => {' + F + fnSrc(src, 'validEmail') + 'return takeMail;})()', { loadTenantData: () => ({ tenants: [{ email: 'a@b.co' }] }), loadUsers: () => [{ tenantId: 'T', plan: 'basic' }], Map, Set, Date, Math });
    let sent = 0; while (!m('T', 'a@b.co', false) && sent < 1000) sent++; ok('300 a day, then a clear message', sent === 300 && m('T', 'a@b.co', false).includes('מכסת'), sent);
    let ext = 0; while (!m('U', 'tech@x.co', true) && ext < 100) ext++; ok('saved outside technicians: 20 a day', ext === 20, ext);
    const direct = [...src.matchAll(/sendEmailResend\(\s*([\w.]+)/g)].map(x => x[1]); ok('no building route sends mail around the check', !direct.some(x => /tenant|^email$/.test(x) && x !== 'email') && direct.filter(x => x === 'email').length === 2 /* welcome + forgot */, direct);
    ok('guide explains the mail limit', ['id="vpg-mail-limit"', 'עד 300 ביום', 'עד 20 ביום'].every(x => read('public/vaadpro-guide.js').includes(x)));
    section('120 · AI: the prompt is ours');
    const ai = src.slice(src.indexOf("app.post('/api/ai-improve'")); ok('nothing from the request but text / instruction / context', !/req\.body\.(system|user)|\{ system, user \} = req\.body/.test(ai));
    ok('no token → 401', (await call('POST', '/api/ai-improve', { text: 'x' })).s === 401);
  } finally { S.stop(); }
}

// ── v2.14.121 ──────────────────────────────────────────────────
async function round3() {
  const src = read('server.js'), app = read('public/app.html'), J = JSON.stringify, dirs = [];
  const { spawnSync } = require('child_process'), base = Object.assign({}, process.env); ['RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID', 'NODE_ENV', 'BACKUP_KEY'].forEach(k => delete base[k]);
  section('121 · encrypted off-site backup');
  const D = require('./decrypt-backup');
  const enc = vm.runInNewContext('(() => {' + fnSrc(src, 'encryptBackup') + 'return encryptBackup;})()', { require, Buffer });
  const zip = Buffer.from('PK\x03\x04 _users.json passHash'), box = enc(zip, 'a-long-backup-key-1');
  ok('nothing readable in the file; opens with the key', !box.includes('passHash') && box.subarray(0, 5).toString() === 'VPBK1' && D.decryptBackup(box, 'a-long-backup-key-1').equals(zip));
  const refuses = (b, k) => { try { D.decryptBackup(b, k); return false; } catch (e) { return true; } };
  const bent = Buffer.from(box); bent[bent.length - 1] ^= 1;
  ok('wrong key / changed file / plain ZIP → refused', refuses(box, 'other') && refuses(bent, 'a-long-backup-key-1') && refuses(zip, 'x'));
  ok('two copies of the same data differ', !enc(zip, 'k').equals(enc(zip, 'k')));
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vpdec-')), f = path.join(d, 'b.zip.enc'); fs.writeFileSync(f, box);
    const r = spawnSync(process.execPath, [path.join(__dirname, 'decrypt-backup.js'), f], { env: Object.assign({}, base, { BACKUP_KEY: 'a-long-backup-key-1' }) });
    ok('decrypt-backup.js from the command line', r.status === 0 && fs.readFileSync(path.join(d, 'b.zip')).equals(zip), String(r.stderr)); dirs.push(d);
  }
  section('121 · no secret in the code');
  const d0 = fs.mkdtempSync(path.join(os.tmpdir(), 'vpsec-')); dirs.push(d0);
  const noKey = spawnSync(process.execPath, ['server.js'], { cwd: ROOT, timeout: 20000, env: Object.assign({}, base, { RAILWAY_ENVIRONMENT: 'production', JWT_SECRET: '', DATA_DIR: d0, PORT: '0' }) });
  ok('production without JWT_SECRET → stops with a clear line', noKey.status === 1 && /JWT_SECRET is not set/.test(String(noKey.stderr)), noKey.status);
  ok('the old defaults are gone', !/vaadpro-secret-change|vaadpro-bridge-secret|VaadPro2025/.test(src));
  const S = boot({ BACKUP_KEY: '' });
  try {
    await S.ready(); const { call } = S, U = path.join(S.dir, '_users.json');
    const users = fs.existsSync(U) ? U : path.join(S.dir, fs.readdirSync(S.dir).find(f => /users\.json$/.test(f) && !/admin/.test(f)) || '_users.json');
    const reg = n => call('POST', '/api/auth/register', { email: n + '@t.test', password: 'secret1', buildingName: n }), H = t => ({ Authorization: 'Bearer ' + t });
    section('121 · the users file');
    const many = await Promise.all(Array.from({ length: 8 }, (_, i) => reg('p' + i)));
    const file = fs.existsSync(U) ? U : users, list = () => JSON.parse(fs.readFileSync(file, 'utf8'));
    ok('8 sign-ups at the same moment → 8 customers', many.every(r => r.b.ok) && list().length === 8, list().length);
    const T = many[0].b.token;
    fs.writeFileSync(file, '[{"broken'); 
    ok('broken file → read from .bak; customers still signed in', (await call('GET', '/api/data', undefined, H(T))).s === 200);
    ok('the broken file is kept aside', fs.readdirSync(S.dir).some(f => f.startsWith(path.basename(file) + '.corrupt-')));
    fs.writeFileSync(file, '[{"broken'); fs.writeFileSync(file + '.bak', '');
    const r1 = await reg('late'), r2 = await call('GET', '/api/data', undefined, H(T));
    ok('both broken → an error, and the file is NOT replaced by an empty list', r1.s === 500 && r2.s === 503 && fs.readFileSync(file, 'utf8') === '[{"broken', [r1.s, r2.s]);
    ok('and the server is still up', S.p.exitCode === null);
    section('121 · browser protections');
    const root = 'http://127.0.0.1:' + S.port;
    const h = (await fetch(root + '/app.html')).headers, csp = h.get('content-security-policy') || '';
    ok('no frames, no outside scripts, no x-powered-by', h.get('x-frame-options') === 'DENY' && /frame-ancestors 'none'/.test(csp) && /script-src 'self' 'unsafe-inline';/.test(csp) && !h.get('x-powered-by'), csp);
    const cors = async o => (await fetch(root + '/api/maps-key', { headers: { Origin: o } })).headers.get('access-control-allow-origin');
    ok('another site cannot read the API; ours can', !(await cors('https://evil.co')) && await cors('https://vaadpro.org') === 'https://vaadpro.org');
    ok('HSTS only behind https', !h.get('strict-transport-security') && !!(await fetch(root + '/', { headers: { 'x-forwarded-proto': 'https' } })).headers.get('strict-transport-security'));
    const big = { email: 'x@t.test', password: 'x', pad: 'a'.repeat(200 * 1024) };
    ok('200KB without a sign-in → 413', (await call('POST', '/api/auth/login', big)).s === 413 && (await call('POST', '/api/auth/login', big, H('fake.token.here'))).s === 413);
    ok('every page loads scripts only from us', ['app', 'admin', 'index', 'tenant-portal', 'pricing', 'reset-password'].every(p => !/<script[^>]+src=["'](https?:)?\/\//.test(read('public/' + p + '.html'))));
    ok('xlsx + Chart.js are in public/vendor', (await fetch(root + '/vendor/xlsx.full.min.js')).status === 200 && (await fetch(root + '/vendor/chart.umd.js')).status === 200 && app.includes('/vendor/xlsx.full.min.js'));
  } finally { S.stop(); }
  const S2 = boot();
  try {
    await S2.ready(); const { call } = S2, H = t => ({ Authorization: 'Bearer ' + t });
    section('121 · backups cannot fill the disk');
    const t = (await call('POST', '/api/auth/register', { email: 'a@t.test', password: 'secret1', buildingName: 'a' })).b.token, t2 = (await call('POST', '/api/auth/register', { email: 'b@t.test', password: 'secret1', buildingName: 'b' })).b.token;
    ok('a signed-in customer may still send a large body', (await call('POST', '/api/data', { tenants: [{ id: 1, name: 'x', phone: '', notes: 'a'.repeat(300 * 1024) }] }, H(t))).s === 200);
    let n = 0; for (let i = 0; i < 33; i++) if ((await call('POST', '/api/backup-now', {}, H(t))).b.ok) n++;
    ok('30 a day per building; another building is not affected', n === 30 && (await call('POST', '/api/backup-now', {}, H(t2))).b.ok === true, n);
    await call('POST', '/api/data', { importedBankFingerprints: ['x'] }, H(t));
    const c = await call('POST', '/api/clear-import-fingerprints', { dryRun: false }, H(t));
    ok('at the limit the action is refused, not done without a copy', c.s === 429 && /גיבוי/.test(c.b.error) && ((src.match(/if \(backupDenied\(req, res\)\) return;/g) || []).length === 4), c);
    ok('page: restore stops when the safety copy was refused', /snap\.status === 429[\s\S]{0,120}return;/.test(app));
    const B = fs.mkdtempSync(path.join(os.tmpdir(), 'vpcap-')); dirs.push(B);
    for (let i = 0; i < 70; i++) for (const k of ['manual', 'daily']) { const f = path.join(B, 'backup-' + k + '-2026-01-01_' + String(100000 + i) + '.zip'); fs.writeFileSync(f, ''); if (i < 65) fs.utimesSync(f, 1, 1); }
    vm.runInNewContext('const BACKUP_MAX_PER_KIND = 60, HOUR = 3600000;' + fnSrc(src, 'capBackups') + 'capBackups();', { fs, path, BACKUPS_DIR: B, console, Date });
    const cnt = k => fs.readdirSync(B).filter(f => f.includes(k)).length; ok('old extra copies are removed, daily ones are not touched', cnt('manual') === 60 && cnt('daily') === 70, [cnt('manual'), cnt('daily')]);
  } finally { S2.stop(); }
  dirs.forEach(d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} });
}

(async () => {
  try { pages(); await server(); await round2(); await round3(); } catch (e) { failed.push('crash: ' + e.message); console.error(e); }
  console.log(failed.length ? `\n  ❌ security: ${failed.length} FAILED (${failed.join(' · ')})` : `\n  ✅ security: ${pass} passed`);
  process.exit(failed.length ? 1 : 0);
})();
