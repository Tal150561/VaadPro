// ════════════════════════════════════════════════════════════════════
//  VaadPro — server.js
//  Israeli HOA (ועד בית) management SaaS. Node/Express, JSON files on a
//  Railway volume (/app/data), no database.
// ────────────────────────────────────────────────────────────────────
//  NAVIGATION MAP (search for "SECTION n —")
//    1  Plans & feature gating          13  Building maintenance
//    2  Users store                     14  Month close (DEBT ACCRUAL)
//    3  Tenant data store (Layer 1)     15  Cron jobs
//    4  Backup layers 2 & 3             16  Password reset / heartbeat
//    5  JWT auth middleware             17  Legacy installer / Bridge
//    6  WhatsApp engine (Baileys)       18  Tenant portal
//    7  Month keys & Hebrew months      19  Tickets
//    8  MONEY CORE (debt/credit)        20  Meetings
//    9  Email helpers & auth routes     21  Bank import (BankSync)
//   10  Tenant API routes               22  Multi-account
//   11  Message composition & sending   23  AI assist, boot & startup
//   12  Admin system & CRM
// ────────────────────────────────────────────────────────────────────
//  NON-NEGOTIABLE INVARIANTS (full detail in the vaadpro SKILL)
//   • sentLog is the SOURCE OF TRUTH for payment status.
//     paymentHistory is DERIVED. Never let the latter override the former.
//   • Hebrew month names are INTERNAL DATA KEYS inside sentLog
//     (e.g. `tenantId_מאי`). Only the display layer is translatable.
//   • openingDebt accrues in closeMonthUnpaid and NOWHERE ELSE.
//   • recordPayment() is called only from its sanctioned paths
//     (/api/data sync, /api/sentlog-key, /api/import-bank).
//   • Disk-writing paths → conservative (log anomalies, don't auto-fix).
//     Read-only/display paths → aggressive reconciliation is safe.
//   • Never copy-paste send logic; reuse buildAccountsBlock/buildBalanceLine.
//   • Railway runs UTC — convert to Asia/Jerusalem before comparing times.
//
//  ⚠️ WHEN YOU CHANGE A FUNCTION, UPDATE ITS DOC BLOCK IN THE SAME COMMIT.
//     A stale comment is worse than no comment — it actively misleads.
//     If a function is deleted or its contract changes, the JSDoc above it
//     and any SECTION banner text that describes it must change too.
// ════════════════════════════════════════════════════════════════════
/**
 * VaadPro – SaaS Server v1.9.0
 * Multi-tenant ועד הבית management
 */

const express   = require('express');
const cors      = require('cors');
const path      = require('path');
const fs        = require('fs');
const bcrypt    = require('bcryptjs');
const jwt       = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');
const XLSX   = require('xlsx');
// v2.14.101 — MUST run BEFORE require('@whiskeysockets/baileys'): WhatsApp rejects a
// companion that identifies as Platform.WEB (405 before any QR, and an already-linked
// session cannot log in). Patches node_modules to Platform.MACOS — idempotent, never
// throws (see scripts/patch-baileys.js; also run by npm postinstall).
let BAILEYS_PATCH = { status: 'not-run' };
try { BAILEYS_PATCH = require('./scripts/patch-baileys').applyBaileysPatch(); }
catch (e) { console.log('[baileys-patch] not loaded: ' + e.message); }
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const qrcode    = require('qrcode');

const app  = express();
// ── v2.14.119 — a rejected async route must answer 500, never kill the process ──
// Express 4 ignores the promise an async handler returns, so ONE malformed request
// (e.g. login with email:{}) was an unhandled rejection → Node exits → every building
// and every WhatsApp session goes down. Wrapped here once, for every route below.
function asyncSafe(h) {
  if (typeof h !== 'function' || h.length > 3) return h;   // not a handler / error middleware
  return function (req, res, next) {
    const p = h.call(this, req, res, next);
    if (p && typeof p.catch === 'function') p.catch(next);
    return p;
  };
}
['get', 'post', 'put', 'patch', 'delete'].forEach(m => {
  const orig = app[m].bind(app);
  app[m] = (route, ...handlers) => handlers.length ? orig(route, ...handlers.map(asyncSafe)) : orig(route);   // app.get('setting') has no handlers
});
// Background promises (WhatsApp, mail): log and go on. Real exceptions still crash (state unknown).
process.on('unhandledRejection', e => console.error('[unhandledRejection]', e && e.stack ? e.stack : e));

// v2.14.37 — single source of truth for the running server version. Read from
// package.json so the boot banner and the /api/data stamp can NEVER drift from
// the deployed version again (the banner used to be a hand-edited string).
let SERVER_VERSION = '';
try { SERVER_VERSION = require('./package.json').version || ''; } catch (e) { SERVER_VERSION = ''; }
const PORT = process.env.PORT || 3002;

// ── קבצי Bridge מוטמעים ─────────────────────────────────────────
const BRIDGE_JS_CONTENT = "/**\n * VaadPro Bridge \u2013 \u05d2\u05e8\u05e1\u05ea \u05dc\u05e7\u05d5\u05d7\n * \u05d0\u05dc \u05ea\u05e2\u05e8\u05d5\u05da \u05e7\u05d5\u05d1\u05e5 \u05d6\u05d4\n */\n\nconst { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');\nconst { Boom } = require('@hapi/boom');\nconst qrcode = require('qrcode');\nconst https  = require('https');\nconst http   = require('http');\nconst fs     = require('fs');\nconst path   = require('path');\n\n// \u2500\u2500 \u05e7\u05e8\u05d0 \u05d4\u05d2\u05d3\u05e8\u05d5\u05ea \u05de\u05e7\u05d5\u05d1\u05e5 config.json \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\nconst CONFIG_FILE = path.join(__dirname, 'config.json');\nif (!fs.existsSync(CONFIG_FILE)) {\n  console.error('\u274c \u05e7\u05d5\u05d1\u05e5 config.json \u05dc\u05d0 \u05e0\u05de\u05e6\u05d0!');\n  console.error('   \u05e6\u05d5\u05e8 \u05e7\u05d5\u05d1\u05e5 config.json \u05e2\u05dd \u05d4\u05e4\u05e8\u05d8\u05d9\u05dd \u05e9\u05e7\u05d9\u05d1\u05dc\u05ea \u05d1-\u05d0\u05d9\u05de\u05d9\u05d9\u05dc.');\n  process.exit(1);\n}\nconst config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));\nconst { cloudUrl, bridgeSecret, tenantId } = config;\nif (!cloudUrl || !bridgeSecret || !tenantId) {\n  console.error('\u274c config.json \u05d7\u05e1\u05e8\u05d9\u05dd \u05e4\u05e8\u05d8\u05d9\u05dd. \u05d5\u05d3\u05d0 \u05e9\u05d9\u05e9 cloudUrl, bridgeSecret, tenantId.');\n  process.exit(1);\n}\n\n// Suppress internal crypto noise from Baileys\nconst _stderrWrite = process.stderr.write.bind(process.stderr);\nprocess.stderr.write = (chunk, ...args) => {\n  const m = chunk.toString();\n  if (m.includes('Bad MAC') || m.includes('Failed to decrypt') || m.includes('Session error')) return true;\n  return _stderrWrite(chunk, ...args);\n};\n\nconst AUTH_DIR      = './wa-auth';\nconst POLL_INTERVAL = 5000;\nconst HEALTH_INTERVAL = 60000;\n\n// \u2500\u2500 HTTP \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\nfunction apiCall(method, urlPath, body) {\n  return new Promise((resolve, reject) => {\n    const url = new URL(cloudUrl + urlPath);\n    const isHttps = url.protocol === 'https:';\n    const lib  = isHttps ? https : http;\n    const data = body ? JSON.stringify(body) : null;\n    const opts = {\n      hostname: url.hostname,\n      port: url.port || (isHttps ? 443 : 80),\n      path: url.pathname + (url.search || ''),\n      method,\n      headers: {\n        'Content-Type': 'application/json',\n        'x-bridge-secret': bridgeSecret,\n        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {})\n      },\n      timeout: 10000\n    };\n    const req = lib.request(opts, (res) => {\n      let raw = '';\n      res.on('data', d => raw += d);\n      res.on('end', () => { try { resolve(JSON.parse(raw)); } catch(e) { resolve({ ok: false }); } });\n    });\n    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });\n    req.on('error', reject);\n    if (data) req.write(data);\n    req.end();\n  });\n}\n\nasync function pushStatus(status, qrDataUrl, phone) {\n  try {\n    await apiCall('POST', '/api/bridge/status', { tenantId, status, qrDataUrl, phone });\n    if (status === 'ready') console.log(`\u2705 WhatsApp connected! (${phone})`);\n    else if (status === 'qr') console.log('\ud83d\udcf1 Waiting for QR scan in the app...');\n    else console.log(`\u2139\ufe0f  Status: ${status}`);\n  } catch(e) { /* \u05d1\u05e9\u05e7\u05d8 */ }\n}\n\n// \u2500\u2500 Polling \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\nlet isPolling = false, pollTimer = null, sock = null, waReady = false;\n\nfunction startPolling() {\n  if (pollTimer) return;\n  pollTimer = setInterval(pollAndSend, POLL_INTERVAL);\n}\n\nfunction stopPolling() {\n  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }\n}\n\nasync function pollAndSend() {\n  if (isPolling || !waReady || !sock) return;\n  isPolling = true;\n  try {\n    const res = await apiCall('GET', `/api/bridge/queue/${tenantId}`, null);\n    if (res.cmds && res.cmds.includes(\"reset-auth\")) {\n      console.log(\"🔄 reset-auth received — clearing WA session...\");\n      waReady = false; stopPolling();\n      if (sock) { try { await sock.logout(); } catch(e) {} }\n      fs.rmSync(AUTH_DIR, { recursive: true, force: true });\n      console.log(\"✅ wa-auth cleared — restarting...\");\n      setTimeout(initWA, 1000);\n      return;\n    }\n    if (!res.pending || !res.pending.length) return;\n    for (const msg of res.pending) {\n      let ok = false, error = '';\n      try {\n        const jid = msg.phone.replace(/\\D/g, '') + '@s.whatsapp.net';\n        await sock.sendMessage(jid, { text: msg.message });\n        ok = true;\n        console.log(`\ud83d\udce4 Message sent to ${msg.phone}`);\n      } catch(e) { error = e.message; console.error(`\u274c Send error:`, error); }\n      await apiCall('POST', '/api/bridge/ack', { tenantId, msgId: msg.msgId, ok, error });\n    }\n  } catch(e) { /* \u05d1\u05e9\u05e7\u05d8 */ }\n  finally { isPolling = false; }\n}\n\nsetInterval(async () => {\n  if (!waReady) return;\n  try { await pushStatus('ready', null, sock?.user?.id?.split(':')[0] || null); } catch(e) {}\n}, HEALTH_INTERVAL);\n\n// \u2500\u2500 Baileys \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\nasync function initWA() {\n  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);\n  const { version } = await fetchLatestBaileysVersion();\n\n  sock = makeWASocket({\n    version,\n    auth: state,\n    printQRInTerminal: false,\n    logger: {\n      level: 'silent',\n      trace(){}, debug(){}, info(){}, warn(){}, error(){}, fatal(){}, child(){ return this; }\n    },\n    browser: ['VaadPro', 'Chrome', '1.0'],\n    connectTimeoutMs: 30000,\n    keepAliveIntervalMs: 30000,\n  });\n\n  sock.ev.on('connection.update', async (update) => {\n    const { connection, lastDisconnect, qr } = update;\n\n    if (qr) {\n      waReady = false; stopPolling();\n      const qrDataUrl = await qrcode.toDataURL(qr);\n      await pushStatus('qr', qrDataUrl, null);\n      console.log('');\n      console.log('\ud83d\udc46 Open VaadPro in browser -> Click Connect WhatsApp -> Scan QR');\n      console.log('');\n    }\n\n    if (connection === 'open') {\n      waReady = true;\n      const phone = sock.user?.id?.split(':')[0] || null;\n      await pushStatus('ready', null, phone);\n      startPolling();\n    }\n\n    if (connection === 'close') {\n      waReady = false; stopPolling();\n      const statusCode = (lastDisconnect?.error instanceof Boom)\n        ? lastDisconnect.error.output.statusCode : 0;\n\n      await pushStatus('disconnected', null, null);\n\n      if (statusCode === DisconnectReason.loggedOut) {\n        console.log('\u26a0\ufe0f  Logged out - clearing auth and restarting...');\n        fs.rmSync(AUTH_DIR, { recursive: true, force: true });\n        setTimeout(initWA, 3000);\n      } else {\n        console.log('\ud83d\udd04 Reconnecting...');\n        setTimeout(initWA, 5000);\n      }\n    }\n  });\n\n  sock.ev.on('creds.update', saveCreds);\n}\n\n// \u2500\u2500 Start \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\nconsole.log('');\nconsole.log('\u2554\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2557');\nconsole.log('\u2551   VaadPro Bridge                     \u2551');\nconsole.log('\u255a\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u2550\u255d');\nconsole.log('');\nconsole.log('Connecting to VaadPro server...');\ninitWA().catch(console.error);\n";
const BRIDGE_PKG_CONTENT = "{\n  \"name\": \"vaadpro-bridge\",\n  \"version\": \"1.0.0\",\n  \"description\": \"VaadPro Bridge \u2013 \u05d7\u05d9\u05d1\u05d5\u05e8 \u05d5\u05d5\u05d8\u05e1\u05d0\u05e4\",\n  \"main\": \"bridge.js\",\n  \"type\": \"commonjs\",\n  \"scripts\": {\n    \"start\": \"node bridge.js\"\n  },\n  \"dependencies\": {\n    \"@whiskeysockets/baileys\": \"6.7.24\",\n    \"@hapi/boom\": \"^10.0.1\",\n    \"qrcode\": \"^1.5.3\"\n  }\n}\n";
const BRIDGE_INSTALL_BAT = '@echo off\ntitle VaadPro Bridge - Install\necho.\necho  VaadPro Bridge - Installation\necho  ==============================\necho.\necho  Installing... please wait (~2 min)\necho.\nnpm install\nif %errorlevel% neq 0 (\n    echo  ERROR: Installation failed.\n    pause\n    exit /b 1\n)\necho.\necho  Done! Now double-click start.bat to run.\necho.\npause\n';
const BRIDGE_START_BAT = '@echo off\ntitle VaadPro Bridge\ncolor 0A\necho.\necho  VaadPro Bridge - Running\necho  Do NOT close this window!\necho.\nnode bridge.js\necho.\necho  Bridge stopped.\npause\ngoto :eof\n';
const BRIDGE_INSTALL_SH = '#!/bin/bash\necho \necho VaadPro Bridge - Installation\necho ==============================\necho \necho Installing... please wait\necho \nnpm install\necho \necho Done! Run: ./start.sh\necho \n';
const BRIDGE_START_SH = '#!/bin/bash\nBRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"\n\necho ""\necho " ========================================"\necho "   VaadPro Bridge Launcher"\necho " ========================================"\necho ""\n\n# Check Node.js\nif ! command -v node &>/dev/null; then\n    echo " ERROR: Node.js is not installed."\n    echo " Go to https://nodejs.org and install the LTS version."\n    echo ""\n    exit 1\nfi\n\n# Check bridge.js\nif [ ! -f "$BRIDGE_DIR/bridge.js" ]; then\n    echo " ERROR: bridge.js not found in $BRIDGE_DIR"\n    exit 1\nfi\n\n# Install if needed\nif [ ! -d "$BRIDGE_DIR/node_modules" ]; then\n    echo " Installing dependencies (one-time, ~2 min)..."\n    cd "$BRIDGE_DIR" && npm install\n    echo " Done!"\n    echo ""\nfi\n\n# Create Desktop shortcut (Mac only, one-time)\nSHORTCUT="$HOME/Desktop/VaadPro Bridge.command"\nif [ ! -f "$SHORTCUT" ]; then\n    echo "#!/bin/bash" > "$SHORTCUT"\n    echo "cd \\"$BRIDGE_DIR\\" && ./VaadPro-Start.sh" >> "$SHORTCUT"\n    chmod +x "$SHORTCUT"\n    echo " Shortcut created on Desktop: VaadPro Bridge"\n    echo ""\nfi\n\n# Start Bridge\necho " Starting VaadPro Bridge..."\necho " Do NOT close this window!"\necho ""\n\ncd "$BRIDGE_DIR"\nnode bridge.js\n\necho ""\necho " Bridge stopped. Press Enter to restart or Ctrl+C to exit."\nread\nexec "$0"\n';const BRIDGE_README = '# VaadPro Bridge\n\n## Installation (one-time)\n1. Double-click install.bat\n2. Wait ~2 minutes\n\n## Daily use\n1. Double-click start.bat\n2. Do NOT close the window!\n3. Scan QR in the app (first time only)\n\n## Support: vaadpro15@gmail.com\n';

const VAADPRO_START_BAT = Buffer.from("406563686f206f66660a7365746c6f63616c20656e61626c6564656c61796564657870616e73696f6e0a7469746c65205661616450726f20427269646765204c61756e636865720a0a736574204252494447455f4449523d257e6470300a69662022254252494447455f4449523a7e2d3125223d3d225c2220736574204252494447455f4449523d254252494447455f4449523a7e302c2d31250a0a73657420424a544d503d255553455250524f46494c45255c7661616470726f5f6272696467655f746d702e6a730a736574204e4d544d503d255553455250524f46494c45255c7661616470726f5f6e6d5f746d702e7a69700a0a3a3a20446f776e6c6f6164206272696467652e6a73206966206d697373696e670a6966206e6f742065786973742022254252494447455f444952255c6272696467652e6a732220280a202020206563686f2020446f776e6c6f6164696e67206272696467652e6a732e2e2e0a20202020706f7765727368656c6c202d4e6f50726f66696c65202d457865637574696f6e506f6c69637920427970617373202d436f6d6d616e642022496e766f6b652d57656252657175657374202768747470733a2f2f7661616470726f2e6f72672f6170692f6272696467652f6272696467652d6a732d7075626c696327202d4f757446696c65202725424a544d502527202d557365426173696350617273696e67220a202020206966206578697374202225424a544d502522206d6f7665202f79202225424a544d5025222022254252494447455f444952255c6272696467652e6a7322203e6e756c20323e26310a290a0a6966206e6f742065786973742022254252494447455f444952255c6272696467652e6a732220280a202020206563686f20204552524f523a206272696467652e6a73206e6f7420666f756e642e0a20202020706175736520262065786974202f6220310a290a0a3a3a20436865636b204e6f64652e6a730a736574204e4f44455f4558453d0a7768657265206e6f6465203e6e756c20323e263120262620736574204e4f44455f4558453d6e6f64650a6966206e6f7420646566696e6564204e4f44455f4558452069662065786973742022433a5c50726f6772616d2046696c65735c6e6f64656a735c6e6f64652e657865222073657420224e4f44455f4558453d433a5c50726f6772616d2046696c65735c6e6f64656a735c6e6f64652e657865220a6966206e6f7420646566696e6564204e4f44455f4558452069662065786973742022433a5c50726f6772616d2046696c65732028783836295c6e6f64656a735c6e6f64652e657865222073657420224e4f44455f4558453d433a5c50726f6772616d2046696c65732028783836295c6e6f64656a735c6e6f64652e657865220a0a3a3a20496e7374616c6c204e6f64652e6a73206966206e6f7420666f756e640a6966206e6f7420646566696e6564204e4f44455f45584520280a202020206563686f2e0a202020206563686f20204e6f64652e6a73206e6f7420666f756e642e20446f776e6c6f6164696e6720616e6420696e7374616c6c696e67206175746f6d61746963616c6c792e2e2e0a202020206563686f202054686973206d61792074616b6520322d33206d696e757465732e20506c6561736520776169742e0a202020206563686f2e0a20202020706f7765727368656c6c202d4e6f50726f66696c65202d457865637574696f6e506f6c69637920427970617373202d436f6d6d616e642022496e766f6b652d57656252657175657374202768747470733a2f2f6e6f64656a732e6f72672f646973742f7632302e31312e312f6e6f64652d7632302e31312e312d7836342e6d736927202d4f757446696c652027255553455250524f46494c45255c6e6f64655f73657475702e6d736927202d557365426173696350617273696e673b2053746172742d50726f63657373206d736965786563202d417267756d656e744c69737420272f6920255553455250524f46494c45255c6e6f64655f73657475702e6d7369202f7175696574202f6e6f7265737461727427202d576169743b2052656d6f76652d4974656d2027255553455250524f46494c45255c6e6f64655f73657475702e6d736927202d466f726365220a2020202073657420224e4f44455f4558453d433a5c50726f6772616d2046696c65735c6e6f64656a735c6e6f64652e657865220a202020206563686f2e0a202020206563686f20204e6f64652e6a7320696e7374616c6c65642120506c65617365207265737461727420796f757220636f6d707574657220616e642072756e205661616450726f2042726964676520616761696e2e0a2020202070617573650a2020202065786974202f6220300a290a0a3a3a20446f776e6c6f616420616e642065787472616374206e6f64655f6d6f64756c6573206966206d697373696e670a6966206e6f742065786973742022254252494447455f444952255c6e6f64655f6d6f64756c65732220280a202020206563686f2e0a202020206563686f20203d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d0a202020206563686f202020446f776e6c6f6164696e672042726964676520646570656e64656e636965732e2e2e0a202020206563686f202020506c656173652077616974205e287e3330207365636f6e64735e292e0a202020206563686f20203d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d0a202020206563686f2e0a20202020706f7765727368656c6c202d4e6f50726f66696c65202d457865637574696f6e506f6c69637920427970617373202d436f6d6d616e642022496e766f6b652d57656252657175657374202768747470733a2f2f7661616470726f2e6f72672f6170692f6272696467652f6e6f64652d6d6f64756c657327202d4f757446696c652027254e4d544d502527202d557365426173696350617273696e67220a2020202069662065786973742022254e4d544d50252220280a20202020202020206563686f202045787472616374696e672e2e2e0a2020202020202020706f7765727368656c6c202d4e6f50726f66696c65202d457865637574696f6e506f6c69637920427970617373202d436f6d6d616e6420225b53797374656d2e494f2e436f6d7072657373696f6e2e5a697046696c655d3a3a45787472616374546f4469726563746f72792827254e4d544d5025272c2027254252494447455f444952252729220a202020202020202064656c2022254e4d544d502522203e6e756c20323e26310a20202020202020206563686f2020446f6e65210a20202020202020206563686f2e0a20202020290a290a0a3a3a2046616c6c6261636b20746f206e706d20696e7374616c6c206966207374696c6c206d697373696e670a6966206e6f742065786973742022254252494447455f444952255c6e6f64655f6d6f64756c65732220280a202020206563686f2e0a202020206563686f2020547279696e67206e706d20696e7374616c6c2061732066616c6c6261636b2e2e2e0a2020202070757368642022254252494447455f44495225220a202020206e706d20696e7374616c6c0a20202020706f70640a290a0a3a3a2046696e616c20636865636b0a6966206e6f742065786973742022254252494447455f444952255c6e6f64655f6d6f64756c65732220280a202020206563686f2e0a202020206563686f20204552524f523a204661696c656420746f20696e7374616c6c20646570656e64656e63696573210a2020202070617573650a2020202065786974202f6220310a290a0a3a3a204175746f2d757064617465206272696467652e6a732066726f6d207365727665720a706f7765727368656c6c202d4e6f50726f66696c65202d457865637574696f6e506f6c69637920427970617373202d436f6d6d616e642022496e766f6b652d57656252657175657374202768747470733a2f2f7661616470726f2e6f72672f6170692f6272696467652f6272696467652d6a732d7075626c696327202d4f757446696c65202725424a544d502527202d557365426173696350617273696e6722203e6e756c20323e26310a6966206578697374202225424a544d502522206d6f7665202f79202225424a544d5025222022254252494447455f444952255c6272696467652e6a7322203e6e756c20323e26310a0a3a3a20437265617465204465736b746f702073686f7274637574202866697273742074696d65290a736574202253484f52544355543d255553455250524f46494c45255c4465736b746f705c5661616450726f204272696467652e6c6e6b220a6966206e6f7420657869737420222553484f5254435554252220280a20202020706f7765727368656c6c202d4e6f50726f66696c65202d457865637574696f6e506f6c69637920427970617373202d436f6d6d616e6420222477733d4e65772d4f626a656374202d436f6d4f626a65637420575363726970742e5368656c6c3b2024733d2477732e43726561746553686f727463757428272553484f52544355542527293b2024732e546172676574506174683d27254252494447455f444952255c5661616450726f2d53746172742e626174273b2024732e576f726b696e674469726563746f72793d27254252494447455f44495225273b2024732e4465736372697074696f6e3d275661616450726f20427269646765273b2024732e536176652829220a290a0a3a3a20436865636b20696620616c72656164792072756e6e696e670a7461736b6c697374202f4649202257494e444f575449544c45206571205661616450726f204272696467652a2220323e6e756c207c2066696e64202f492022636d642e65786522203e6e756c0a696620256572726f726c6576656c253d3d3020280a202020206563686f20205661616450726f2042726964676520697320616c72656164792072756e6e696e672e20436865636b20796f7572207461736b6261722e0a20202020706175736520262065786974202f6220300a290a0a3a3a205374617274204272696467650a737461727420225661616450726f204272696467652220636d64202f6b20226364202f642022254252494447455f4449522522202626206563686f2e202626206563686f20203d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d202626206563686f2020205661616450726f20427269646765202d2052756e6e696e67202626206563686f202020446f204e4f5420636c6f736520746869732077696e646f7721202626206563686f20203d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d3d202626206563686f2e2026262022254e4f44455f4558452522206272696467652e6a73220a65786974202f6220300a", "hex").toString("utf8");
const VAADPRO_START_SH = '#!/bin/bash\nBRIDGE_DIR="$(cd "$(dirname "$0")" && pwd)"\n\necho ""\necho " ========================================"\necho "   VaadPro Bridge Launcher"\necho " ========================================"\necho ""\n\n# Check Node.js\nif ! command -v node &>/dev/null; then\n    echo " ERROR: Node.js is not installed."\n    echo " Go to https://nodejs.org and install the LTS version."\n    echo ""\n    exit 1\nfi\n\n# Download bridge.js if missing\nif [ ! -f "$BRIDGE_DIR/bridge.js" ]; then\n    echo " Downloading bridge.js..."\n    curl -s "https://vaadpro.org/api/bridge/bridge-js-public" -o "$BRIDGE_DIR/bridge.js"\nfi\n\nif [ ! -f "$BRIDGE_DIR/bridge.js" ]; then\n    echo " ERROR: bridge.js not found in $BRIDGE_DIR"\n    exit 1\nfi\n\n# Install node_modules if needed\nif [ ! -d "$BRIDGE_DIR/node_modules" ]; then\n    echo " Downloading dependencies..."\n    curl -s "https://vaadpro.org/api/bridge/node-modules" -o /tmp/vaadpro_nm.zip\n    if [ -f /tmp/vaadpro_nm.zip ]; then\n        unzip -o /tmp/vaadpro_nm.zip -d "$BRIDGE_DIR" && rm /tmp/vaadpro_nm.zip\n    else\n        cd "$BRIDGE_DIR" && npm install\n    fi\nfi\n\n# Auto-update bridge.js\ncurl -s "https://vaadpro.org/api/bridge/bridge-js-public" -o /tmp/vaadpro_bridge.js 2>/dev/null\nif [ -f /tmp/vaadpro_bridge.js ]; then\n    mv /tmp/vaadpro_bridge.js "$BRIDGE_DIR/bridge.js"\nfi\n\n# Create Desktop shortcut (Mac only, one-time)\nSHORTCUT="$HOME/Desktop/VaadPro Bridge.command"\nif [ ! -f "$SHORTCUT" ]; then\n    echo "#!/bin/bash" > "$SHORTCUT"\n    echo "cd \\"$BRIDGE_DIR\\" && ./VaadPro-Start.sh" >> "$SHORTCUT"\n    chmod +x "$SHORTCUT"\nfi\n\n# Start Bridge\necho " Starting VaadPro Bridge..."\necho " Do NOT close this window!"\necho ""\n\ncd "$BRIDGE_DIR"\nnode bridge.js\n\necho ""\necho " Bridge stopped. Press Enter to restart or Ctrl+C to exit."\nread\nexec "$0"\n';
// v2.14.121 — no secret is written in the code any more. On Railway a missing JWT_SECRET stops
// the boot (a known default = anyone can sign himself in); on a dev machine a random one is used.
const IS_PROD = !!(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.NODE_ENV === 'production');
if (!process.env.JWT_SECRET && IS_PROD) {
  console.error('❌ JWT_SECRET is not set. Add it in Railway → Variables (64 random characters) and deploy again.');
  process.exit(1);
}
const randomSecret = () => require('crypto').randomBytes(32).toString('hex');
const JWT_SECRET = process.env.JWT_SECRET || randomSecret();
if (JWT_SECRET.length < 24) console.warn('⚠️ JWT_SECRET is short — use at least 32 random characters.');

// ── Directories ──────────────────────────────────────────────────
const DATA_DIR  = process.env.DATA_DIR || path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, '_users.json');
const WA_SESSIONS_DIR = process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'wa_sessions') : path.join(__dirname, 'wa_sessions');
[DATA_DIR, WA_SESSIONS_DIR].forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });


// ====================================================================
// SECTION 1 — PLANS & FEATURE GATING
// Subscription tiers, tenant caps and per-feature access checks.
// ====================================================================
// ── Plans ────────────────────────────────────────────────────────
const PLANS = {
  trial:    { maxTenants: 20,  features: 'all' },
  basic:    { maxTenants: 20,  features: ['tenants','payments','whatsapp','maintenance','bulletin','collectionReports'] },
  advanced: { maxTenants: 50,  features: ['tenants','payments','whatsapp','maintenance','bulletin','email','collectionReports','reports','trends'] },
  premium:  { maxTenants: 999, features: 'all' },
  unlimited:{ maxTenants: 999, features: 'all' },
  suspended:{ maxTenants: 0,   features: [] }
};

/**
 * Resolve a plan name to its PLANS entry.
 * Unknown / missing plan names fall back to `trial` — never undefined, so
 * callers can always read `.maxTenants` / `.features` without a guard.
 * @param {string} planName
 * @returns {{maxTenants:number, features:'all'|string[]}}
 */
function getPlan(planName) {
  return PLANS[planName] || PLANS['trial'];
}

/**
 * Feature-gate check for a plan. `features:'all'` short-circuits to true.
 * @param {string} planName
 * @param {string} feature - e.g. 'reports', 'email', 'trends'
 * @returns {boolean}
 */
function planHasFeature(planName, feature) {
  const p = getPlan(planName);
  return p.features === 'all' || (Array.isArray(p.features) && p.features.includes(feature));
}

/**
 * Max tenants allowed for a user. A per-user `maxTenantsOverride` (set by
 * Super Admin) wins over the plan's own limit.
 * @param {{plan:string, maxTenantsOverride?:number}} user
 * @returns {number}
 */
function getPlanMaxTenants(user) {
  if (user.maxTenantsOverride) return user.maxTenantsOverride;
  return getPlan(user.plan).maxTenants;
}

// ── Middleware ───────────────────────────────────────────────────
app.disable('x-powered-by');
// v2.14.121 — browser protections. The pages use inline scripts, so 'unsafe-inline' stays; what
// this blocks is code from other sites, sending data out with fetch, and showing the site in a
// frame. ⚠️ A new outside script / font / image host must be added here (Google Places on the
// sign-up page is off — REG_PLACES_WIDGET; turning it on needs https://maps.googleapis.com).
const CSP = ["default-src 'self'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com", "img-src 'self' data: blob:", "connect-src 'self'", "object-src 'none'",
  "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"].join('; ');
app.use((req, res, next) => {
  res.set({ 'Content-Security-Policy': CSP, 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  if (req.headers['x-forwarded-proto'] === 'https') res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
});
// Only our own pages call the API from a browser. (BankSync sends from Node — CORS does not apply.)
const OWN_ORIGINS = ['https://vaadpro.org', 'https://www.vaadpro.org'];
try { if (process.env.APP_URL) OWN_ORIGINS.push(new URL(process.env.APP_URL).origin); } catch (e) {}
app.use(cors({ origin: OWN_ORIGINS }));
// A large body (backup restore, attachment) is read only for a signed-in user or admin; before
// this, anyone could make the server hold 25MB per request.
const smallJson = express.json({ limit: '100kb' }), bigJson = express.json({ limit: '25mb' });
function hasValidToken(req) {
  const u = String(req.headers['authorization'] || '').split(' ')[1], a = String(req.headers['x-admin-token'] || '').replace('Bearer ', '');
  try { if (u) { jwt.verify(u, JWT_SECRET); return true; } } catch (e) {}
  try { if (a) { jwt.verify(a, ADMIN_JWT_SECRET); return true; } } catch (e) {}
  return false;
}
app.use((req, res, next) => (hasValidToken(req) ? bigJson : smallJson)(req, res, next));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── v2.14.119 — input checks for PUBLIC routes (before any lookup) ──────────────
// Credentials must be plain strings: an object / array / number here reached
// email.toLowerCase() and bcrypt and threw.
function authStringsMiddleware(req, res, next) {
  const b = req.body || {};
  for (const k of ['email', 'password', 'token', 'newPassword', 'oldEmail', 'newEmail']) {
    if (b[k] != null && (typeof b[k] !== 'string' || b[k].length > 400)) return res.status(400).json({ ok: false, error: 'פרטים לא תקינים' });
  }
  next();
}
app.use(['/api/auth', '/api/admin'], authStringsMiddleware);

/** One line of plain text: no < > or control characters, trimmed, capped. */
function cleanLine(v, max) {
  if (v == null || typeof v === 'object') return '';
  return String(v).replace(/[<>\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 120);
}
/** Free text written by a resident: a string, line breaks kept, capped. Escaped by the pages. */
function cleanText(v, max) {
  if (v == null || typeof v === 'object') return '';
  return String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max || 1000);
}
function validEmail(v) {
  return typeof v === 'string' && v.length <= 200 && /^[^\s@<>()"'`\\,;:&]+@[^\s@<>()"'`\\,;:&]+\.[^\s@<>()"'`\\,;:&.]{2,}$/.test(v);
}
function escHtmlSrv(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
// ── v2.14.120 — rate limits (in memory: one process; a restart clears them) ─────
// Client address = X-Real-IP, which Railway's edge sets and overwrites. NOT 'trust proxy':
// the hop count is not fixed there. Limits per address are WIDE on purpose — if the edge
// ever sends one address for everybody, normal use must not be blocked. The tight limit
// is per address + account.
const rlHits = new Map();   // key → { n, until }
const MIN15 = 15 * 60 * 1000, HOUR = 60 * 60 * 1000;
function clientIp(req) { return String(req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || '?').slice(0, 64); }
/** Count one attempt. Returns 0 when allowed, else the minutes to wait. */
function rlTake(key, max, windowMs) {
  const now = Date.now(); let e = rlHits.get(key);
  if (!e || e.until <= now) { e = { n: 0, until: now + windowMs }; rlHits.set(key, e); }
  if (e.n >= max) return Math.max(1, Math.ceil((e.until - now) / 60000));
  e.n++; return 0;
}
function rlBack(key) { const e = rlHits.get(key); if (e && e.n > 0) e.n--; }
setInterval(() => { const now = Date.now(); rlHits.forEach((e, k) => { if (e.until <= now) rlHits.delete(k); }); }, 10 * 60 * 1000).unref();
function rlDeny(res, min) { res.status(429).json({ ok: false, error: 'יותר מדי ניסיונות — נסו שוב בעוד ' + min + ' דקות' }); }
/**
 * Sign-in guard. Counted BEFORE the password check (parallel guesses cannot slip through)
 * and given back on success, so only failures add up.
 * @returns {{wait:number, ok:Function}} wait > 0 → refuse; ok() after a correct password
 */
function loginGuard(req, kind, email) {
  const ip = clientIp(req), who = String(email).toLowerCase();
  const keys = [[kind + ':pair:' + ip + ':' + who, 8], [kind + ':who:' + who, 50], [kind + ':ip:' + ip, 100]];
  const taken = [];
  for (const [k, max] of keys) {
    const wait = rlTake(k, max, MIN15);
    if (wait) { taken.forEach(rlBack); return { wait, ok() {} }; }
    taken.push(k);
  }
  return { wait: 0, ok: clear => { taken.forEach(rlBack); if (clear) rlHits.delete(taken[0]); } };
}
// Compared when the account does not exist, so the answer takes the same time.
const DUMMY_HASH = bcrypt.hashSync(uuidv4(), 10);

// ── v2.14.120 — TOTP (RFC 6238, SHA-1, 6 digits, 30s) for the admin panel ───────
const crypto2fa = require('crypto');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32Encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = ((val << 8) | b) & 0xffff; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  return bits ? out + B32[(val << (5 - bits)) & 31] : out;
}
function b32Decode(s) {
  let bits = 0, val = 0; const out = [];
  for (const c of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) { val = ((val << 5) | B32.indexOf(c)) & 0xffff; bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function totpAt(secret, step) {
  const msg = Buffer.alloc(8); msg.writeUInt32BE(Math.floor(step / 0x100000000), 0); msg.writeUInt32BE(step >>> 0, 4);
  const h = crypto2fa.createHmac('sha1', b32Decode(secret)).update(msg).digest(), o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
/** @returns {number} the matching 30s step (±1 for clock drift, newer than lastStep), or 0 */
function totpStep(secret, code, lastStep, nowMs) {
  const c = String(code || '').replace(/\s/g, ''), now = Math.floor((nowMs || Date.now()) / 30000);
  if (!/^\d{6}$/.test(c)) return 0;
  for (const s of [now, now - 1, now + 1]) if (s > (lastStep || 0) && totpAt(secret, s) === c) return s;
  return 0;
}
const codeHash = c => crypto2fa.createHash('sha256').update(String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '')).digest('hex');
function newBackupCodes() {
  const one = () => Array.from({ length: 5 }, () => B32[crypto2fa.randomInt(32)]).join('');
  return Array.from({ length: 10 }, () => one() + '-' + one());
}
/** Check a 6-digit or a backup code. MUTATES the admin record (last step / used code) → save it. */
function use2faCode(admin, code) {
  const t = admin.totp; if (!t || !t.secret) return false;
  const step = totpStep(t.secret, code, t.lastStep);
  if (step) { t.lastStep = step; return true; }
  const i = (t.backup || []).indexOf(codeHash(code));
  if (i < 0) return false;
  t.backup.splice(i, 1); return true;
}

/**
 * v2.14.128 — member ids that appear on more than one row of `next` and did NOT already appear
 * as often in `prev`. One id = one ledger: two members on one id share payments, debt, credit
 * and links. (Ids already doubled in the store are left alone, or no save would ever pass.)
 * @param {object[]} prev stored members @param {object[]} next posted members @returns {string[]}
 */
function newDuplicateIds(prev, next) {
  const count = list => { const m = new Map(); (Array.isArray(list) ? list : []).forEach(t => { if (t && t.id != null) m.set(String(t.id), (m.get(String(t.id)) || 0) + 1); }); return m; };
  const before = count(prev);
  return [...count(next)].filter(([id, n]) => n > 1 && n > (before.get(id) || 0)).map(([id]) => id);
}
/** Ids are written into onclick="fn(<id>)" by the page → refuse any that could leave it. */
function hasUnsafeId(list) {
  return Array.isArray(list) && list.some(x => x && x.id != null && (typeof x.id === 'object' || /[\s<>"'`()&;\\]/.test(String(x.id))));
}


// ====================================================================
// SECTION 2 — USERS STORE
// users.json: accounts, plans, tenantId → building mapping.
// ====================================================================
// ── Users store ──────────────────────────────────────────────────
// v2.14.121 — one safe way to keep a JSON file, the same as the buildings' files:
// write .tmp → keep the previous version as .bak → rename.
function writeStore(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  if (fs.existsSync(file)) { try { fs.copyFileSync(file, file + '.bak'); } catch (e) { /* best effort */ } }
  fs.renameSync(tmp, file);
}
const keptCorrupt = new Set();
/** Unreadable file: put a copy aside (once per run) so the next save cannot erase the evidence. */
function keepCorrupt(file) {
  if (keptCorrupt.has(file)) return; keptCorrupt.add(file);
  try { fs.copyFileSync(file, file + '.corrupt-' + Date.now()); } catch (e) {}
}
/**
 * Read a JSON file; unreadable → its .bak. Both unreadable → `empty`, or with strict an
 * error: an "empty" users list would be saved over every customer at the next sign-up.
 */
function readStore(file, empty, strict) {
  if (!fs.existsSync(file)) return empty;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.error('[Store] unreadable: ' + path.basename(file), e.message); }
  keepCorrupt(file);
  try { const v = JSON.parse(fs.readFileSync(file + '.bak', 'utf8')); console.warn('[Store] recovered from .bak: ' + path.basename(file)); return v; } catch (e) {}
  if (strict) throw Object.assign(new Error('store unreadable: ' + path.basename(file)), { code: 'STORE' });
  return empty;
}
function loadUsers() { return readStore(USERS_FILE, [], true); }

/**
 * Persist the whole users array to USERS_FILE (full overwrite, not a patch).
 * Callers must loadUsers() → mutate → saveUsers() to avoid clobbering.
 * @param {object[]} users
 */
function saveUsers(users) {
  writeStore(USERS_FILE, users);
}

// ====================================================================
// SECTION 3 — TENANT DATA STORE  (BACKUP LAYER 1)
// One JSON file per building on the Railway volume. Atomic write +
// .bak fallback. Every money read/write in the app funnels through here.
// ====================================================================

// ── Tenant data store ────────────────────────────────────────────
function tenantFile(tenantId) {
  return path.join(DATA_DIR, tenantId + '.json');
}

/**
 * Read one building's data file.
 * BACKUP LAYER 1 (read side): if the primary JSON is corrupt/unparseable we
 * fall back to the `.bak` sibling written by saveTenantData before giving up.
 * Never throws and never returns undefined — an unreadable/absent file yields
 * an empty shape so every caller can read `.tenants` / `.sentLog` safely.
 * @param {string} tenantId
 * @returns {{tenants:object[], sentLog:object, config:object, reports:object[], rptLayouts:object}}
 */
function loadTenantData(tenantId) {
  const f = tenantFile(tenantId);
  const empty = () => ({ tenants: [], sentLog: {}, config: {}, reports: [], rptLayouts: {} });
  if (!fs.existsSync(f)) return empty();
  try {
    return archiveOldSentLog(JSON.parse(fs.readFileSync(f, 'utf8')));   // v2.14.126
  } catch(e) {
    // Layer 1 (backup): primary file is corrupt — try the .bak before giving up.
    console.error('[Data] Failed to parse ' + tenantId + '.json:', e.message);
    const backup = f + '.bak';
    if (fs.existsSync(backup)) {
      try {
        const recovered = JSON.parse(fs.readFileSync(backup, 'utf8'));
        console.log('[Data] Recovered ' + tenantId + ' from backup file (.bak)');
        return archiveOldSentLog(recovered);
      } catch(e2) { console.error('[Data] .bak for ' + tenantId + ' also unreadable:', e2.message); }
    }
    keepCorrupt(f);   // v2.14.121
    return empty();
  }
}

/**
 * Shallow-merge `patch` into the building's data file and persist it.
 *
 * BACKUP LAYER 1 (write side) — atomic write: .tmp → copy current to .bak →
 * rename. Guarantees the money file is never left 0-byte / half-written if
 * Railway is killed mid-write.
 *
 * ⚠️ TOP-LEVEL MERGE ONLY. `Object.assign` replaces whole keys — posting a
 * partial `sentLog` REPLACES the stored sentLog, it does not merge into it.
 * Read-modify-write the full sub-object before calling.
 * ⚠️ DISK-WRITING PATH. Per the "conservative on disk" rule, callers must not
 * add speculative reconciliation here; anomalies get logged, not auto-fixed.
 * @param {string} tenantId
 * @param {object} patch - top-level keys to overwrite
 * @returns {object} the merged object that was written
 */
function saveTenantData(tenantId, patch) {
  const current = loadTenantData(tenantId);
  const merged  = archiveOldSentLog(Object.assign(current, patch));   // v2.14.126 — also a page opened before the month changed
  const f       = tenantFile(tenantId);
  const tmp     = f + '.tmp';
  const backup  = f + '.bak';
  const data    = JSON.stringify(merged, null, 2);
  // Layer 1 (backup): atomic write — write .tmp → back up current to .bak → atomic rename.
  // Same pattern already proven on _portal_tokens.json. Prevents a 0-byte / half-written
  // money file if Railway crashes mid-write.
  fs.writeFileSync(tmp, data, 'utf8');
  if (fs.existsSync(f)) {
    try { fs.copyFileSync(f, backup); } catch(e) { /* non-fatal — backup is best-effort */ }
  }
  fs.renameSync(tmp, f);
  return merged;
}

// ====================================================================
// SECTION 4 — BACKUP LAYERS 2 & 3
// Layer 2 = daily point-in-time ZIP of the whole data dir (on-volume).
// Layer 3 = the newest ZIP emailed off-site — the only copy that
// survives total loss of the Railway volume.
// ====================================================================

// ════════════════════════════════════════════════════════════════
// Backup Layer 2 — rolling daily snapshots of ALL data files
// ════════════════════════════════════════════════════════════════
// Staged backup plan (Neve Yam v3.4 §7) — שכבה 2.
// Layer 1 = atomic write per file (saveTenantData). Layer 2 = a daily
// point-in-time ZIP of the ENTIRE data dir, kept BACKUP_KEEP_DAYS back,
// plus an extra snapshot taken right before any manual restore.
//
// Design decisions (confirmed with operator):
//  - ONE system-wide snapshot per run (not per-tenant) — disaster recovery
//    is all-or-nothing, and shared files (_portal_tokens etc.) span tenants.
//  - Retention via env var BACKUP_KEEP_DAYS (default 14) — SaaS-level knob,
//    not a per-vaad setting (a tenant must not be able to disable backups).
//  - Captures the WHOLE data dir minus regenerable/transient/huge things,
//    so a file added in a FUTURE version is included automatically (e.g.
//    meterReadings — plan §9.6). No per-file enumeration to forget.
//  - Pure-Node ZIP writer — zero new npm deps, no shelling out (Hebrew
//    filenames + child_process quoting is a footgun). Deflate, UTF-8 flag.
//
// EXCLUDES (never backed up): the _backups dir itself (no recursion),
// wa_sessions (binary Baileys creds — regenerable by re-scanning QR, and
// large), bridge-node-modules.zip (huge, regenerable), and *.tmp / *.bak
// (transient — .bak is itself a Layer-1 artifact, no point nesting it).

const BACKUPS_DIR     = path.join(DATA_DIR, '_backups');
const BACKUP_CONFIG_FILE = path.join(DATA_DIR, '_backup_config.json');
if (!fs.existsSync(BACKUPS_DIR)) { try { fs.mkdirSync(BACKUPS_DIR, { recursive: true }); } catch(e) {} }

// Retention is runtime-configurable from the admin panel (super only) and
// persisted to _backup_config.json. Precedence on boot:
//   1) saved value in _backup_config.json (set via admin)
//   2) env BACKUP_KEEP_DAYS
//   3) default 14
// Clamped to a sane 1..365 range.
//
// Layer 3 (off-site email) settings also live here:
//   emailFreq ∈ {'off','daily','weekly','monthly'} (default 'weekly')
//   lastEmailSent: ISO string of the last successful off-site email (for cadence)
const _VALID_EMAIL_FREQ = ['off', 'daily', 'weekly', 'monthly'];
// Coerce+clamp a keepDays value into 1..365; non-numeric → default 14.
function _clampKeepDays(n) { n = parseInt(n, 10); if (!Number.isFinite(n)) return 14; return Math.max(1, Math.min(365, n)); }
/**
 * Read backup settings with precedence: saved _backup_config.json → env
 * BACKUP_KEEP_DAYS → default. keepDays is clamped to 1..365; an invalid
 * emailFreq is ignored rather than stored. Never throws.
 * @returns {{keepDays:number, emailFreq:'off'|'daily'|'weekly'|'monthly', lastEmailSent:string|null}}
 */
function loadBackupConfig() {
  let keepDays = null, emailFreq = null, lastEmailSent = null;
  try {
    if (fs.existsSync(BACKUP_CONFIG_FILE)) {
      const c = JSON.parse(fs.readFileSync(BACKUP_CONFIG_FILE, 'utf8'));
      if (c) {
        if (c.keepDays != null) keepDays = _clampKeepDays(c.keepDays);
        if (typeof c.emailFreq === 'string' && _VALID_EMAIL_FREQ.includes(c.emailFreq)) emailFreq = c.emailFreq;
        if (c.lastEmailSent) lastEmailSent = c.lastEmailSent;
      }
    }
  } catch(e) { console.error('[Backup] config read failed:', e.message); }
  if (keepDays == null) keepDays = process.env.BACKUP_KEEP_DAYS ? _clampKeepDays(process.env.BACKUP_KEEP_DAYS) : 14;
  if (emailFreq == null) emailFreq = 'weekly';
  return { keepDays, emailFreq, lastEmailSent };
}
/**
 * Merge `patch` into backup settings and persist atomically (.tmp → rename).
 * Values are validated/clamped on the way in; only known keys are stored.
 * @param {{keepDays?:number, emailFreq?:string, lastEmailSent?:string|null}} patch
 * @returns {object} the settings actually written
 */
function saveBackupConfig(patch) {
  const cur = loadBackupConfig();
  const next = {
    keepDays: cur.keepDays,
    emailFreq: cur.emailFreq,
    lastEmailSent: cur.lastEmailSent || null
  };
  if (patch && patch.keepDays != null) next.keepDays = _clampKeepDays(patch.keepDays);
  if (patch && typeof patch.emailFreq === 'string' && _VALID_EMAIL_FREQ.includes(patch.emailFreq)) next.emailFreq = patch.emailFreq;
  if (patch && 'lastEmailSent' in patch) next.lastEmailSent = patch.lastEmailSent;
  // Atomic write (same discipline as Layer 1)
  const tmp = BACKUP_CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, BACKUP_CONFIG_FILE);
  return next;
}
// Convenience reader for just the retention window. @returns {number}
function getBackupKeepDays() { return loadBackupConfig().keepDays; }

// CRC-32 table (built once)
const _crc32Table = (() => {
  let c, t = [];
  for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; }
  return t;
})();
// CRC-32 of a buffer — required by the ZIP local/central headers.
function _crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = _crc32Table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// Minimal pure-Node ZIP writer. files: [{ name, data:Buffer }]. Deflate + UTF-8.
function _writeZip(files, outPath) {
  const zlib = require('zlib');
  const chunks = [], central = [];
  let offset = 0;
  const dosTime = 0, dosDate = 0x21; // fixed 1980-01-01 — avoids tz noise
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const crc  = _crc32(f.data);
    const comp = zlib.deflateRawSync(f.data);
    const store = comp.length >= f.data.length;
    const method = store ? 0 : 8;
    const body = store ? f.data : comp;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8); lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(f.data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(method, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(f.data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([ch, nameBuf]));
    offset += lh.length + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  // Atomic: write .tmp then rename (same discipline as Layer 1)
  const tmp = outPath + '.tmp';
  fs.writeFileSync(tmp, Buffer.concat([...chunks, cd, eocd]));
  fs.renameSync(tmp, outPath);
}

// Collect every data file worth backing up (top-level of DATA_DIR only).
// SHARED helper — Layer 3 (off-site) and a future "full manual backup"
// button must both call THIS, so there is one definition of "all data".
function collectAllDataFiles() {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(DATA_DIR, { withFileTypes: true }); } catch(e) { return out; }
  for (const ent of entries) {
    if (!ent.isFile()) continue;                 // skip dirs (_backups, wa_sessions)
    const name = ent.name;
    if (name.endsWith('.tmp') || name.endsWith('.bak') || name.includes('.corrupt-')) continue;  // transient
    if (name === 'bridge-node-modules.zip') continue;              // huge, regenerable
    try {
      const data = fs.readFileSync(path.join(DATA_DIR, name));
      out.push({ name, data });
    } catch(e) { console.error('[Backup] skip unreadable file', name, e.message); }
  }
  return out;
}

// Create one snapshot. reason ∈ {'daily','pre-restore','manual'}. Returns path or null.
function createBackup(reason) {
  try {
    const files = collectAllDataFiles();
    if (!files.length) { console.warn('[Backup] no data files to back up — skipping'); return null; }
    // Israel-local timestamp so filenames line up with the operator's day
    const ilNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' }));
    const pad = n => String(n).padStart(2, '0');
    const ts = `${ilNow.getFullYear()}-${pad(ilNow.getMonth()+1)}-${pad(ilNow.getDate())}_${pad(ilNow.getHours())}${pad(ilNow.getMinutes())}${pad(ilNow.getSeconds())}`;
    const safeReason = (reason || 'manual').replace(/[^a-z0-9-]/gi, '');
    const outPath = path.join(BACKUPS_DIR, `backup-${safeReason}-${ts}.zip`);
    _writeZip(files, outPath);
    const sizeKb = Math.round(fs.statSync(outPath).size / 1024);
    console.log(`[Backup] created ${path.basename(outPath)} — ${files.length} files, ${sizeKb}KB`);
    pruneOldBackups();
    capBackups();
    return outPath;
  } catch(e) {
    console.error('[Backup] createBackup failed:', e.message);
    return null;  // never throw — a backup failure must not break the caller
  }
}

// v2.14.121 — a customer's action (restore / reset / undo import) takes a snapshot of the WHOLE
// system, so it is limited per building; otherwise a loop fills the volume. The action is refused
// at the limit rather than done without a snapshot. Old ones above the cap go before the
// keep-days, but nothing from the last 7 days: one building must not push out another's undo copy.
const BACKUPS_PER_BUILDING_DAY = 30, BACKUP_MAX_PER_KIND = 60;
function backupDenied(req, res) {
  if (!rlTake('backup:' + req.user.tenantId, BACKUPS_PER_BUILDING_DAY, 24 * HOUR)) return false;
  res.status(429).json({ ok: false, error: 'הפעולה יוצרת גיבוי, ונוצרו כבר ' + BACKUPS_PER_BUILDING_DAY + ' ביממה האחרונה — נסו שוב מחר' });
  return true;
}
function capBackups() {
  try {
    const weekAgo = Date.now() - 7 * 24 * HOUR, kinds = {};
    fs.readdirSync(BACKUPS_DIR).forEach(f => { const m = /^backup-(.+)-\d{4}-\d{2}-\d{2}_\d{6}\.zip$/.exec(f); if (m && m[1] !== 'daily') (kinds[m[1]] = kinds[m[1]] || []).push(f); });
    Object.values(kinds).forEach(l => l.sort().slice(0, -BACKUP_MAX_PER_KIND).map(f => path.join(BACKUPS_DIR, f)).filter(p => fs.statSync(p).mtimeMs < weekAgo).forEach(p => fs.unlinkSync(p)));
  } catch (e) { console.error('[Backup] cap failed:', e.message); }
}

// v2.14.121 — the copy that leaves by mail is encrypted with BACKUP_KEY (Railway variable, kept
// ALSO outside Railway). File: "VPBK1" · salt 16 · iv 12 · tag 16 · data (AES-256-GCM, key by
// scrypt). Open it on any computer: node scripts/decrypt-backup.js <file>
function backupKeyOk() { return String(process.env.BACKUP_KEY || '').length >= 16; }
function encryptBackup(buf, pass) {
  const c = require('crypto'), salt = c.randomBytes(16), iv = c.randomBytes(12);
  const x = c.createCipheriv('aes-256-gcm', c.scryptSync(pass, salt, 32), iv), data = Buffer.concat([x.update(buf), x.final()]);
  return Buffer.concat([Buffer.from('VPBK1'), salt, iv, x.getAuthTag(), data]);
}

// Delete snapshots older than BACKUP_KEEP_DAYS (by mtime). Best-effort.
function pruneOldBackups() {
  try {
    const keepDays = getBackupKeepDays();
    const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
    let removed = 0;
    for (const f of fs.readdirSync(BACKUPS_DIR)) {
      if (!f.startsWith('backup-') || !f.endsWith('.zip')) continue;
      const fp = path.join(BACKUPS_DIR, f);
      try {
        if (fs.statSync(fp).mtimeMs < cutoff) { fs.unlinkSync(fp); removed++; }
      } catch(e) { /* skip */ }
    }
    if (removed > 0) console.log(`[Backup] pruned ${removed} backup(s) older than ${keepDays} days`);
  } catch(e) { console.error('[Backup] prune failed:', e.message); }
}

// ── Backup Layer 3 — off-site copy via email (Resend) ───────────────
// Attaches the latest ZIP to an email to ADMIN_EMAIL. The ONLY copy that
// survives total loss of the Railway volume. Frequency is admin-controlled
// (off/daily/weekly/monthly, default weekly). Uses the existing Resend key
// but a DEDICATED sender (sendEmailResend has no attachment support).
const RESEND_MAX_ATTACH_MB = 25; // Resend hard limit ~25MB

/**
 * BACKUP LAYER 3 — email the snapshot ZIP off-site to ADMIN_EMAIL.
 * The only copy that survives total loss of the Railway volume.
 * Uses a DEDICATED Resend call rather than sendEmailResend(), which has no
 * attachment support. Best-effort: resolves false on failure, never throws,
 * so a mail outage can never break the backup cron.
 * @param {string} zipPath - path of the snapshot to attach
 * @param {string} reason  - shown in the subject ('daily' | 'manual' | ...)
 * @returns {Promise<boolean>} true if the email was accepted
 */
async function sendBackupEmail(zipPath, reason) {
  const adminEmail = process.env.ADMIN_EMAIL || '';
  if (!adminEmail) { console.log('[Backup] ADMIN_EMAIL not set — skipping off-site email'); return false; }
  if (!RESEND_API_KEY) { console.log('[Backup] RESEND_API_KEY not set — skipping off-site email'); return false; }
  let buf;
  try { buf = fs.readFileSync(zipPath); } catch(e) { console.error('[Backup] cannot read zip for email:', e.message); return false; }
  const sizeMb = buf.length / (1024 * 1024);
  if (sizeMb > RESEND_MAX_ATTACH_MB) {
    console.error(`[Backup] zip ${sizeMb.toFixed(1)}MB exceeds Resend ${RESEND_MAX_ATTACH_MB}MB limit — off-site email NOT sent. Consider R2/S3 for off-site at this scale.`);
    // Still notify the admin (without attachment) so the failure is visible
    try {
      await sendEmailResend(adminEmail, '⚠️ גיבוי VaadPro גדול מדי לאימייל',
        `<div dir="rtl">הגיבוי היומי (${Math.round(sizeMb)}MB) חורג ממגבלת ${RESEND_MAX_ATTACH_MB}MB של האימייל ולא נשלח כקובץ מצורף.<br>הגיבוי קיים בשרת (שכבות 1+2). כדאי לשקול מעבר לאחסון off-site (R2/S3).</div>`);
    } catch(e) {}
    return false;
  }
  const enc = backupKeyOk();
  if (enc) buf = encryptBackup(buf, process.env.BACKUP_KEY);
  else console.warn('[Backup] BACKUP_KEY is missing or shorter than 16 characters — the off-site mail is NOT encrypted');
  const fname = path.basename(zipPath) + (enc ? '.enc' : '');
  const ilNow = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
  let tenantCount = 0;
  try { tenantCount = (loadUsers() || []).length; } catch(e) {}
  const fromAddr = SMTP_FROM || 'VaadPro <onboarding@resend.dev>';
  const subject = `גיבוי VaadPro — ${ilNow}`;
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.7;color:#222;max-width:560px;">
<h2 style="margin:0 0 12px">🛡️ גיבוי VaadPro</h2>
גיבוי אוטומטי של כל נתוני המערכת מצורף להודעה זו.<br><br>
<strong>תאריך:</strong> ${ilNow}<br>
<strong>לקוחות במערכת:</strong> ${tenantCount}<br>
<strong>גודל הגיבוי:</strong> ${Math.round(buf.length/1024)}KB<br>
<strong>קובץ:</strong> ${fname}<br><br>
<em style="color:#666;font-size:13px;">שמור הודעה זו — זהו עותק off-site של כל נתוני המערכת, מחוץ לשרת. ${enc ? 'הקובץ מוצפן. לפתיחה, מתיקיית הפרויקט: <span dir="ltr">node scripts/decrypt-backup.js ' + fname + '</span> עם המפתח BACKUP_KEY. אחר כך ' : '⚠️ הקובץ אינו מוצפן — הגדירו BACKUP_KEY ב-Railway. לשחזור: '}פתח את ה-ZIP והעלה את הקובץ הרצוי דרך "שחזור מגיבוי".</em>
<hr style="margin:20px 0;border:none;border-top:1px solid #eee;">
<p style="font-size:12px;color:#999;">VaadPro — גיבוי אוטומטי (שכבה 3)</p>
</div>`;
  const payload = {
    from: fromAddr, to: adminEmail, subject, html,
    attachments: [{ filename: fname, content: buf.toString('base64') }]
  };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || JSON.stringify(data));
    console.log(`[Backup] off-site email sent to ${adminEmail} (${fname}, ${Math.round(buf.length/1024)}KB)`);
    return true;
  } catch(e) {
    console.error('[Backup] off-site email failed:', e.message);
    return false;
  }
}

// Decide if an off-site email is due now, based on emailFreq + lastEmailSent.
function offsiteEmailDue() {
  const cfg = loadBackupConfig();
  if (cfg.emailFreq === 'off') return false;
  if (!cfg.lastEmailSent) return true; // never sent → send now
  const last = new Date(cfg.lastEmailSent).getTime();
  if (isNaN(last)) return true;
  const days = (Date.now() - last) / (24 * 60 * 60 * 1000);
  if (cfg.emailFreq === 'daily')   return days >= 1;
  if (cfg.emailFreq === 'weekly')  return days >= 7;
  if (cfg.emailFreq === 'monthly') return days >= 30;
  return false;
}

// Create a fresh snapshot and email it off-site (if due / forced). Updates lastEmailSent.
async function runOffsiteBackup(force) {
  if (!force && !offsiteEmailDue()) return false;
  const zip = createBackup('daily');
  if (!zip) return false;
  const ok = await sendBackupEmail(zip, 'offsite');
  if (ok) saveBackupConfig({ lastEmailSent: new Date().toISOString() });
  return ok;
}

// ====================================================================
// SECTION 5 — JWT AUTH MIDDLEWARE
// ====================================================================

// ── JWT Auth middleware ──────────────────────────────────────────
function authMiddleware(req, res, next) {
  const header = req.headers['authorization'];
  const token  = header && header.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'לא מחובר' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // בדיקת trial בכל request — חוסם גם token קיים
    const users = loadUsers();
    const user  = users.find(u => decoded.userId ? u.id === decoded.userId : u.tenantId === decoded.tenantId);
    // v2.14.120 — a deleted customer, or a token from before the last password change, is out at once.
    if (!user || (user.tokenVersion || 0) !== (decoded.tv || 0)) return res.status(401).json({ error: 'פג תוקף החיבור – התחבר מחדש' });
    // v2.14.115 — כניסת מנהל-על (decoded.imp) לא נחסמת ע"י ניסיון שפג / השעיה:
    // המנהל צריך לראות גם בניין חסום. לקוח רגיל — בדיוק כמו קודם.
    if (!decoded.imp) {
      if (user && user.plan === 'trial' && user.plan !== 'unlimited' && new Date(user.trialEnd) < new Date()) {
        return res.status(402).json({ error: 'תקופת הניסיון הסתיימה – צור קשר לחידוש המנוי', expired: true });
      }
      if (user && user.suspended) {
        return res.status(403).json({ error: 'החשבון מושהה – צור קשר עם התמיכה', suspended: true });
      }
    }
    req.user = decoded;
    next();
  } catch(e) {
    if (e.code === 'STORE') return res.status(503).json({ error: 'תקלה זמנית בשרת — נסו שוב' });   // v2.14.121 — not a sign-out
    res.status(401).json({ error: 'פג תוקף החיבור – התחבר מחדש' });
  }
}

const WA_MODE = process.env.WA_MODE || 'server'; // 'server' (Baileys on Railway) | 'cloud' (external Bridge) | 'local' (legacy)
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || randomSecret();

// ====================================================================
// SECTION 6 — WHATSAPP ENGINE (Baileys, server mode)
// Per-building socket, QR burn-protection, restart handling and the
// single send entry point (sendWaMsg).
// ====================================================================

// ── WhatsApp state (used in both modes) ─────────────────────────
const waClients = {}; // tenantId → { client?, status, qrData, phone, restarting, healthTimer }
const deletedTenants = new Set(); // tenantId-ים שנמחקו — חוסם reconnect/init של session יתום

/**
 * Get (lazily creating) the in-memory WhatsApp state slot for a building.
 * State is process-local — a Railway restart wipes it, which is why sessions
 * are re-initialised from disk on boot. Always returns an object.
 * @param {string} tenantId
 * @returns {{client:object|null, status:string, qrData:string|null, phone:string|null, restarting:boolean, healthTimer:*, qrCount:number, qrTimer:*}}
 */
function getWa(tenantId) {
  if (!waClients[tenantId]) {
    waClients[tenantId] = { client: null, status: 'disconnected', qrData: null, phone: null, restarting: false, healthTimer: null, qrCount: 0, qrTimer: null, msgStore: new Map(), deliveries: new Map(), deliverySuspect: false, lastDeliveredAt: 0 };
  }
  return waClients[tenantId];
}

// ── Baileys WA Engine (server mode) ─────────────────────────────
// Silent pino logger — suppresses Baileys internal noise in Railway logs
const pinoLogger = require('pino')({ level: 'silent' });

// ── QR burn-protection ──────────────────────────────────────────
// אם המשתמש לא סורק את הברקוד, Baileys ממשיך לייצר QR חדש כל ~20ש'.
// כל QR נספר אצל WhatsApp כניסיון linking, ואחרי כמה כאלה WhatsApp חוסם
// זמנית ("Can't link new devices right now"). כדי למנוע זאת — סוגרים את
// ה-socket אחרי מספר מוגבל של QR-ים בלי סריקה.
const QR_MAX_REFRESHES = 4;        // עד 4 QR-ים (~1.5 דק') ואז סוגרים
const QR_IDLE_TIMEOUT_MS = 90000;  // או 90ש' ללא סריקה — מה שמגיע קודם

// ── Connection-refused guard (v2.14.101) ────────────────────────
// 1.12.2026: WhatsApp answered 405 on every connect; the close handler re-inited
// every 5s FOREVER and each "חיבור" click / poll started ANOTHER chain (log showed
// a 405 every 1–2s). Now: ONE pending reconnect per building (scheduleWaReconnect),
// initWa refuses to run twice at once (wa.initPending), and after WA_REJECT_MAX
// consecutive 405s (no QR, no open in between) the building stops and reports
// connectError 'rejected' to the page instead of looping.
const WA_REJECT_MAX = 3;

/**
 * Schedule the ONE reconnect of a building (replaces a pending one).
 * @param {string} tenantId
 * @param {number} ms
 */
function scheduleWaReconnect(tenantId, ms) {
  const wa = getWa(tenantId);
  if (wa.reconnectTimer) clearTimeout(wa.reconnectTimer);
  wa.reconnectTimer = setTimeout(() => { wa.reconnectTimer = null; initWa(tenantId); }, ms);
}

/**
 * Pure: what to do when a socket closes BEFORE/AFTER a QR, by status code.
 * @param {number} statusCode
 * @param {number} rejectCount - consecutive 405s so far (before this one)
 * @returns {{action:'stop-rejected'|'retry', rejectCount:number}}
 */
function waRejectDecision(statusCode, rejectCount) {
  if (statusCode !== 405) return { action: 'retry', rejectCount: 0 };
  const n = (rejectCount || 0) + 1;
  return { action: n >= WA_REJECT_MAX ? 'stop-rejected' : 'retry', rejectCount: n };
}

// ── WhatsApp delivery-tracking + self-heal (v2.14.47) ────────────
// getMessage lets Baileys re-encrypt & resend a message when the recipient's
// device asks for a retry (the "Waiting for this message" case) — that needs a
// small store of recently-sent messages. Delivery tracking watches for the
// double-tick (status ≥ 3); if several sends age past the grace window with
// NOTHING delivered, the building's session is flagged as a likely-corrupt
// "delivery suspect" so the UI can prompt a reset before a tenant complains.
const WA_MSG_STORE_MAX       = 500;            // recent sent messages kept for retry-resend
const WA_DELIVERY_GRACE_MS   = 4 * 60 * 1000;  // undelivered longer than this counts as a failure
const WA_DELIVERY_MIN_FAILS  = 3;              // ≥ this many stale-undelivered (0 delivered) → suspect
const WA_DELIVERY_MAX_AGE_MS = 30 * 60 * 1000; // stop tracking a send after this

/**
 * Cancel the pending QR idle-timeout for a WA slot. Safe on a null/absent
 * timer, so it can be called unconditionally on any state change.
 * @param {object} wa - a getWa() slot
 */
function stopQrWatch(wa) {
  if (wa && wa.qrTimer) { clearTimeout(wa.qrTimer); wa.qrTimer = null; }
}

/**
 * QR BURN-PROTECTION: close a socket that has been showing a QR nobody scanned.
 * Every regenerated QR counts at WhatsApp as a link attempt; too many in a row
 * gets the number temporarily blocked ("Can't link new devices right now").
 * No-ops unless status is still 'qr' (already scanned/closed in the meantime).
 * Leaves status 'qr_expired' so the UI can prompt for a fresh QR.
 * @param {string} tenantId
 * @param {string} reason - logged ('idle timeout' | 'max refreshes')
 */
function closeIdleQr(tenantId, reason) {
  const wa = getWa(tenantId);
  stopQrWatch(wa);
  if (wa.status !== 'qr') return; // נסרק/נסגר בינתיים — אין מה לעשות
  console.log(`[WA:${tenantId}] QR idle — closing socket (${reason})`);
  if (wa.client) { try { wa.client.end(undefined); } catch(e) {} }
  wa.client = null;
  wa.status = 'qr_expired';
  wa.qrData = null;
  wa.qrCount = 0;
}

/**
 * Tear down and re-initialise a building's Baileys socket after a drop.
 * Guarded by `wa.restarting` so concurrent disconnect events collapse into a
 * single restart. Waits 3s before initWa() to let the old socket settle.
 * @param {string} tenantId
 * @param {string} reason - logged
 */
async function restartWa(tenantId, reason) {
  const wa = getWa(tenantId);
  if (wa.restarting) return;
  wa.restarting = true;
  wa.status = 'disconnected';
  wa.phone  = null;
  console.log(`[WA:${tenantId}] restart: ${reason}`);
  // Close existing sock if any
  if (wa.client) {
    try { wa.client.end(undefined); } catch(e) {}
    wa.client = null;
  }
  await new Promise(r => setTimeout(r, 3000));
  wa.restarting = false;
  initWa(tenantId);
}

/**
 * FULL server-mode WA reset for ONE building — the "scenario B" clean wipe used
 * after the Baileys library upgrade (v2.14.17). Unlike restartWa (which only
 * re-inits the socket keeping the same creds), this DELETES the on-disk session
 * so the next connect forces a fresh QR scan and brand-new Signal-protocol keys
 * — the actual cure for the "Waiting for this message" decrypt failures that a
 * stale creds set produced.
 *
 * Reuses the exact deferred-cleanup pattern from delete-customer: logout()/end()
 * is async and can rewrite creds.json AFTER the rmSync, so a second rmSync is
 * scheduled 8s later. Sets `wa.resetPending` so /api/status can tell the UI to
 * show the reconnect banner IMMEDIATELY (bypassing the normal 5-minute delay);
 * the flag is cleared on the next successful `connection === 'open'`.
 * @param {string} tenantId
 * @returns {boolean} true if a server-mode reset ran (false for non-server modes)
 */
function resetBuildingWa(tenantId) {
  if (WA_MODE !== 'server') return false;
  const wa = getWa(tenantId);
  const sessionDir = path.join(WA_SESSIONS_DIR, tenantId);
  stopQrWatch(wa);
  if (wa.client) {
    try { wa.client.logout(); } catch(e) { try { wa.client.end(undefined); } catch(e2) {} }
  }
  wa.client = null;
  wa.status = 'disconnected';
  wa.phone  = null;
  wa.qrData = null;
  wa.qrCount = 0;
  // v2.14.101 — a reset is a fresh start: drop a pending reconnect of the old loop
  // (it would re-init before the 8s re-clean below) and the 405 stop state.
  if (wa.reconnectTimer) { clearTimeout(wa.reconnectTimer); wa.reconnectTimer = null; }
  wa.rejectCount = 0; wa.connectError = null;
  wa.resetPending = true; // UI: show reconnect banner immediately
  try { if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true }); } catch(e) {}
  // logout() is async and may rewrite creds AFTER the rmSync above — re-clean.
  setTimeout(() => {
    try { if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true }); } catch(e) {}
  }, 8000);
  console.log(`[wa/reset] server-mode session wiped for ${tenantId} — awaiting fresh QR`);
  return true;
}

/**
 * Decide whether a building's WA session looks corrupt from delivery evidence.
 * PURE — no I/O, no module constants — so it is unit-testable in isolation.
 * "Suspect" = at least `minFails` sent messages have aged past the grace window
 * still undelivered, AND nothing has been delivered since the oldest of them was
 * sent. A few offline recipients among successful sends do NOT trip it (there
 * would be a recent delivery); a dead session — everything out, nothing acked —
 * does. Called periodically by sweepDeliveries().
 * @param {{now:number, undelivered:Array<{ts:number}>, lastDeliveredAt:number, graceMs:number, minFails:number, maxAgeMs:number}} o
 * @returns {{suspect:boolean, staleFails:number}}
 */
function evaluateDeliverySuspect(o) {
  const now = o.now;
  const undelivered = o.undelivered || [];
  const lastDeliveredAt = o.lastDeliveredAt || 0;
  let staleFails = 0;
  let oldestStaleTs = 0;
  for (let i = 0; i < undelivered.length; i++) {
    const ts = undelivered[i].ts;
    const age = now - ts;
    if (age > o.graceMs && age <= o.maxAgeMs) {
      staleFails++;
      if (!oldestStaleTs || ts < oldestStaleTs) oldestStaleTs = ts;
    }
  }
  const nothingDeliveredSince = !lastDeliveredAt || (oldestStaleTs > 0 && lastDeliveredAt < oldestStaleTs);
  const suspect = staleFails >= o.minFails && nothingDeliveredSince;
  return { suspect: suspect, staleFails: staleFails };
}

// Periodic sweep (one global timer): purge aged sends and recompute each
// building's delivery-suspect flag from the tracked (undelivered) sends.
function sweepDeliveries() {
  const now = Date.now();
  for (const tenantId of Object.keys(waClients)) {
    const wa = waClients[tenantId];
    if (!wa || !wa.deliveries) continue;
    for (const [id, rec] of wa.deliveries) {
      if (now - rec.ts > WA_DELIVERY_MAX_AGE_MS) wa.deliveries.delete(id);
    }
    const undelivered = [];
    for (const rec of wa.deliveries.values()) undelivered.push(rec);
    const r = evaluateDeliverySuspect({
      now: now,
      undelivered: undelivered,
      lastDeliveredAt: wa.lastDeliveredAt || 0,
      graceMs: WA_DELIVERY_GRACE_MS,
      minFails: WA_DELIVERY_MIN_FAILS,
      maxAgeMs: WA_DELIVERY_MAX_AGE_MS
    });
    if (r.suspect && !wa.deliverySuspect) {
      console.log(`[WA:${tenantId}] ⚠️ delivery-suspect: ${r.staleFails} messages undelivered, nothing acked — session may be corrupt`);
    }
    wa.deliverySuspect = r.suspect;
  }
}
let _deliverySweepTimer = null;
function startDeliverySweep() {
  if (_deliverySweepTimer || WA_MODE !== 'server') return;
  _deliverySweepTimer = setInterval(sweepDeliveries, 60000);
}
startDeliverySweep();

/**
 * Start a Baileys socket for one building and wire its event handlers
 * (QR → store for the UI, open → mark ready, close → decide restart vs stop).
 * Auth state lives at /app/data/wa_sessions/{tenantId}/ so a scanned session
 * survives redeploys. Refuses to start for a tenant in `deletedTenants`.
 * Failures self-schedule a retry rather than throwing to the caller.
 * @param {string} tenantId
 */
async function initWa(tenantId) {
  if (WA_MODE !== 'server') return; // Only run in server mode
  if (deletedTenants.has(tenantId)) {
    console.log(`[WA:${tenantId}] init skipped — tenant deleted`);
    return;
  }
  const wa = getWa(tenantId);
  // v2.14.101 — one chain per building: a second call while a socket is being
  // built (or already exists) is a no-op; a pending reconnect is superseded.
  // (a start older than 60s is treated as hung — e.g. a version fetch that never answered)
  if (wa.initPending && Date.now() - wa.initPending < 60000) { console.log(`[WA:${tenantId}] init skipped — already starting`); return; }
  if (wa.reconnectTimer) { clearTimeout(wa.reconnectTimer); wa.reconnectTimer = null; }
  wa.initPending = Date.now();
  const sessionDir = path.join(WA_SESSIONS_DIR, tenantId);
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  // אתחול מונה QR לכל ניסיון חיבור חדש
  stopQrWatch(wa);
  wa.qrCount = 0;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: pinoLogger,
      browser: ['VaadPro', 'Chrome', '1.0'],
      connectTimeoutMs: 60000,
      keepAliveIntervalMs: 30000,
      retryRequestDelayMs: 2000,
      markOnlineOnConnect: false, // v2.14.47 — reduce session desync vs the phone's primary session
      getMessage: async (key) => { // v2.14.47 — feed Baileys the original text so it can re-encrypt & resend on a retry receipt ("Waiting for this message" self-heal)
        try { return (wa.msgStore && wa.msgStore.get(key.id)) || undefined; }
        catch (e) { return undefined; }
      },
    });

    wa.client = sock;
    wa.initPending = false;

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        wa.rejectCount = 0; wa.connectError = null; // v2.14.101 — WhatsApp accepted us
        wa.status = 'qr';
        wa.qrData = await qrcode.toDataURL(qr);
        wa.qrCount = (wa.qrCount || 0) + 1;
        console.log(`[WA:${tenantId}] QR ready (#${wa.qrCount}) — waiting for scan`);
        // אם נשרפו יותר מדי QR-ים בלי סריקה — סגור כדי לא לעורר חסימת WhatsApp
        if (wa.qrCount >= QR_MAX_REFRESHES) {
          closeIdleQr(tenantId, `${QR_MAX_REFRESHES} QRs unscanned`);
          return;
        }
        // אפס טיימר idle — סגירה אם המשתמש נוטש את המסך
        stopQrWatch(wa);
        wa.qrTimer = setTimeout(() => closeIdleQr(tenantId, 'idle timeout'), QR_IDLE_TIMEOUT_MS);
      }

      if (connection === 'open') {
        wa.rejectCount = 0; wa.connectError = null; // v2.14.101
        wa.status = 'ready';
        wa.qrData = null;
        stopQrWatch(wa);
        wa.qrCount = 0;
        wa.resetPending = false; // reconnected after a reset — clear the banner flag
        if (wa.deliveries) wa.deliveries.clear(); wa.deliverySuspect = false; // v2.14.47 — fresh socket: reset delivery tracking
        wa.phone  = sock.user?.id?.split(':')[0] || null;
        console.log(`[WA:${tenantId}] connected — ${wa.phone}`);
        // עדכן firstConnectedAt / lastConnectedAt — מוציא מ"ממתינים להתקנה" באדמין
        try {
          const users = loadUsers();
          const user = users.find(u => u.tenantId === tenantId);
          if (user) {
            if (!user.firstConnectedAt) user.firstConnectedAt = new Date().toISOString();
            user.lastConnectedAt = new Date().toISOString();
            saveUsers(users);
            console.log(`[WA:${tenantId}] lastConnectedAt saved`);
          }
        } catch(e) { console.error(`[WA:${tenantId}] failed to save lastConnectedAt:`, e.message); }
      }

      if (connection === 'close') {
        stopQrWatch(wa);
        // אם סגרנו בכוונה QR נטוש — אל תפעיל reconnect (זה היה שורף עוד QR-ים)
        if (wa.status === 'qr_expired') {
          wa.phone = null;
          wa.client = null;
          console.log(`[WA:${tenantId}] closed after idle QR — not reconnecting (user must click again)`);
          return;
        }
        wa.status = 'disconnected';
        wa.phone  = null;
        wa.client = null;
        const statusCode = (lastDisconnect?.error instanceof Boom)
          ? lastDisconnect.error.output?.statusCode : 0;
        console.log(`[WA:${tenantId}] closed — code=${statusCode}`);

        if (statusCode === DisconnectReason.loggedOut) {
          // Logged out from phone — clear session, wait for new QR scan
          console.log(`[WA:${tenantId}] logged out — clearing session`);
          try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch(e) {}
          wa.status = 'disconnected';
          // Do NOT auto-restart — user must click "Connect WhatsApp" again
        } else {
          // v2.14.101 — repeated 405 = WhatsApp refuses this client: stop, tell the page.
          const dec = waRejectDecision(statusCode, wa.rejectCount);
          wa.rejectCount = dec.rejectCount;
          if (dec.action === 'stop-rejected') {
            wa.connectError = 'rejected';
            console.log(`[WA:${tenantId}] WhatsApp refused the connection ${dec.rejectCount}× (405) — stopped; user must click again`);
            return;
          }
          // Network/timeout disconnect — auto reconnect (ONE pending timer per building)
          console.log(`[WA:${tenantId}] reconnecting in 5s...`);
          scheduleWaReconnect(tenantId, 5000);
        }
      }
    });

    sock.ev.on('creds.update', saveCreds);

    // v2.14.47 — delivery receipts: a double-tick (status ≥ 3) means the recipient's
    // device actually received & decrypted the message. Drop it from the undelivered
    // set and remember we had a live delivery (which clears any suspicion).
    sock.ev.on('messages.update', (updates) => {
      try {
        for (const u of updates) {
          if (u && u.key && u.key.fromMe && u.update && typeof u.update.status === 'number' && u.update.status >= 3) {
            if (wa.deliveries) wa.deliveries.delete(u.key.id);
            wa.lastDeliveredAt = Date.now();
            wa.deliverySuspect = false;
          }
        }
      } catch (e) {}
    });

  } catch(e) {
    console.error(`[WA:${tenantId}] init error:`, e.message);
    wa.initPending = false;
    wa.status = 'disconnected';
    wa.client = null;
    setTimeout(() => restartWa(tenantId, 'init: '+e.message), 8000);
  }
}

/**
 * Send one WhatsApp text message on behalf of a building.
 *
 * ⚠️ ALWAYS sends through THAT building's own session. The old cross-tenant
 * fallback was removed deliberately: it sent messages from a stranger's number
 * and broke lastConnectedAt tracking. Do not reintroduce it.
 *
 * Normalises the phone to E.164-digits (leading 0 → 972). Branches on WA_MODE:
 * 'server' = Baileys here on Railway (the live path); 'cloud' = queue for an
 * external Bridge to poll; 'local' = legacy whatsapp-web.js.
 * @param {string} tenantId - building whose session sends; falsy = any ready session
 * @param {string} phone    - Israeli or international format
 * @param {string} message  - already-rendered text (placeholders resolved by caller)
 * @throws {Error} Hebrew user-facing message when no session is connected
 */
async function sendWaMsg(tenantId, phone, message) {
  // חובה לשלוח דרך ה-session של הלקוח עצמו — לעולם לא דרך מספר של לקוח אחר.
  // (fallback חוצה-לקוחות נמחק: הוא גרם להודעות להישלח ממספר זר ומנע שמירת lastConnectedAt)
  let resolvedTenantId = tenantId;
  if (!resolvedTenantId) {
    // רק כשאין tenantId בכלל (קריאה כללית) — קח כל session מחובר
    resolvedTenantId = Object.keys(waClients).find(id => waClients[id] && waClients[id].status === 'ready');
  }
  if (!resolvedTenantId) throw new Error('WhatsApp לא מחובר. לחץ על "חיבור WhatsApp" וסרוק את הברקוד.');
  const wa = getWa(resolvedTenantId);
  if (wa.status !== 'ready') throw new Error('WhatsApp מנותק — לחץ "חיבור WhatsApp" וסרוק ברקוד.');
  let normalized = phone.replace(/\D/g, '');
  if (normalized.startsWith('0')) normalized = '972' + normalized.slice(1);

  if (WA_MODE === 'server') {
    // Baileys running on Railway — send directly
    if (!wa.client) throw new Error('WhatsApp לא מחובר — סרוק ברקוד חדש');
    const jid = normalized + '@s.whatsapp.net';
    const sent = await wa.client.sendMessage(jid, { text: message });
    // v2.14.47 — remember the message (retry-resend store) and track it for delivery.
    try {
      if (sent && sent.key && sent.key.id) {
        if (!wa.msgStore) wa.msgStore = new Map();
        wa.msgStore.set(sent.key.id, sent.message);
        if (wa.msgStore.size > WA_MSG_STORE_MAX) wa.msgStore.delete(wa.msgStore.keys().next().value);
        if (!wa.deliveries) wa.deliveries = new Map();
        wa.deliveries.set(sent.key.id, { ts: Date.now() });
      }
    } catch (e) {}
    return;
  }

  if (WA_MODE === 'cloud') {
    // External Bridge polling mode (legacy)
    const queue = sendQueue[tenantId] = sendQueue[tenantId] || [];
    return new Promise((resolve, reject) => {
      const msgId = Date.now() + '_' + Math.random().toString(36).slice(2);
      queue.push({ msgId, phone: normalized, message, resolve, reject, ts: Date.now() });
      setTimeout(() => reject(new Error('Bridge timeout – וודא שה-WA Bridge מחובר')), 30000);
    });
  }

  // WA_MODE === 'local' (legacy — whatsapp-web.js, kept for backward compat)
  try {
    await wa.client.sendMessage(normalized + '@c.us', message);
  } catch(e) {
    throw new Error('WhatsApp התנתק – מתחבר מחדש, נסה שוב בעוד 15 שניות');
  }
}

// ── WhatsApp GROUPS (v2.14.118) ──────────────────────────────────
// One message to a WhatsApp group instead of one per member — ONLY for general
// content (bulletin / expense report / meeting summary). Payment reminders, debts
// and personal portal links never go through here.
const WA_GROUPS_CACHE_MS = 2 * 60 * 1000; // WhatsApp rate-limits the "all groups" query

/**
 * Pure: a Baileys GroupMetadata → what the page may see (never the members list).
 * canSend is false only when the group is admins-only AND we are known NOT to be an admin.
 * @param {object} meta - GroupMetadata
 * @param {{id?:string, lid?:string}} me - sock.user
 * @returns {{id:string, name:string, size:number, canSend:boolean}}
 */
function waGroupView(meta, me) {
  const bare = j => String(j || '').split('@')[0].split(':')[0];
  const mine = [bare(me && me.id), bare(me && me.lid)].filter(Boolean);
  const parts = Array.isArray(meta.participants) ? meta.participants : [];
  const self = parts.find(p => [p.id, p.jid, p.lid].some(j => j && mine.includes(bare(j))));
  return {
    id: String(meta.id),
    name: String(meta.subject || 'קבוצה ללא שם').slice(0, 120),
    size: Number(meta.size) || parts.length || 0,
    canSend: !(meta.announce && self && !self.admin)
  };
}

/** The building's own ready Baileys socket, or a Hebrew error. Server mode only. */
function waGroupClient(tenantId) {
  if (WA_MODE !== 'server') throw new Error('שליחה לקבוצה זמינה רק בחיבור ווטסאפ מהשרת');
  const wa = getWa(tenantId);
  if (wa.status !== 'ready' || !wa.client) throw new Error('WhatsApp מנותק — לחץ "חיבור WhatsApp" וסרוק ברקוד.');
  return wa;
}

/** Baileys group error → a Hebrew message the operator can act on. */
function waGroupError(e) {
  const m = String((e && e.message) || e || '');
  if (/forbidden|not-authorized|item-not-found|not-acceptable/i.test(m)) return 'המספר המחובר אינו חבר בקבוצה (או שהקבוצה נמחקה)';
  if (/rate-overlimit/i.test(m)) return 'WhatsApp מגביל כרגע את טעינת הקבוצות — נסו שוב בעוד כמה דקות';
  return m || 'שגיאה בשליחה לקבוצה';
}

/**
 * All groups of the connected number, by name (community parents skipped — nobody
 * can write to them). Cached per number for WA_GROUPS_CACHE_MS.
 * @param {string} tenantId
 * @returns {Promise<Array<{id,name,size,canSend}>>}
 */
async function listWaGroups(tenantId) {
  const wa = waGroupClient(tenantId);
  const c = wa.groupsCache;
  if (c && c.phone === wa.phone && Date.now() - c.at < WA_GROUPS_CACHE_MS) return c.list;
  const all = await wa.client.groupFetchAllParticipating();
  const list = Object.values(all || {}).filter(g => g && g.id && !g.isCommunity)
    .map(g => waGroupView(g, wa.client.user)).sort((a, b) => a.name.localeCompare(b.name, 'he'));
  wa.groupsCache = { at: Date.now(), phone: wa.phone, list };
  return list;
}

/**
 * Pure: which groups to store for the building. Name + size come from WhatsApp, never
 * from the page. live = null (WhatsApp down) → only already-saved groups can be kept.
 * @returns {{groups:Array<{id,name,size}>, unknown:string[]}}
 */
function planWaGroups(ids, saved, live) {
  const src = new Map((live || saved || []).map(g => [g.id, g]));
  const groups = [], unknown = [];
  [...new Set((Array.isArray(ids) ? ids : []).map(String))].forEach(id => {
    const g = src.get(id);
    if (g) groups.push({ id: g.id, name: g.name, size: g.size }); else unknown.push(id);
  });
  return { groups, unknown };
}

/**
 * Send ONE text message to a group through the building's own session.
 * ⚠️ Not added to wa.deliveries: group receipts arrive as 'message-receipt.update'
 * (not 'messages.update'), so a tracked group send would never be "delivered" and
 * three of them would raise a false delivery-suspect banner.
 * ⚠️ Writes no sentLog / paymentHistory.
 * @param {string} tenantId
 * @param {{id:string, name:string}} group - a SAVED group of this building
 * @param {string} message
 */
async function sendWaGroupMsg(tenantId, group, message) {
  const wa = waGroupClient(tenantId);
  if (!/^[\w.-]+@g\.us$/.test(group.id)) throw new Error('מזהה קבוצה לא תקין');
  let view;
  try { view = waGroupView(await wa.client.groupMetadata(group.id), wa.client.user); }
  catch (e) { throw new Error(waGroupError(e)); }
  if (!view.canSend) throw new Error('בקבוצה זו רק מנהלים יכולים לכתוב — הגדירו את המספר המחובר כמנהל');
  let sent;
  try { sent = await wa.client.sendMessage(group.id, { text: message }); }
  catch (e) { throw new Error(waGroupError(e)); }
  if (sent && sent.key && sent.key.id) {   // for the "waiting for this message" retry
    if (!wa.msgStore) wa.msgStore = new Map();
    wa.msgStore.set(sent.key.id, sent.message);
    if (wa.msgStore.size > WA_MSG_STORE_MAX) wa.msgStore.delete(wa.msgStore.keys().next().value);
  }
}

// ── Send Queue (cloud mode) ──────────────────────────────────────
const sendQueue  = {}; // tenantId → [{msgId, phone, message, resolve, reject}]
const bridgeCmds = {}; // tenantId → ['reset-auth', ...]

// ── v2.14.119 — Bridge + installer are OFF in server mode (Baileys on Railway) ──
// BRIDGE_SECRET is ONE secret for all buildings and /api/bridge/config gave it to any
// customer; with it, /api/bridge/status could show a forged QR to another building.
// Nothing in server mode uses these routes. Kept for WA_MODE=cloud only.
const LEGACY_BRIDGE_PATHS = ['/api/bridge', '/api/installer', '/api/admin/init-modules', '/vaadpro-start.bat', '/vaadpro-setup.bat', '/vaadpro-setup.sh', '/vaadpro-setup.ps1'];
app.use(LEGACY_BRIDGE_PATHS, (req, res, next) => {
  if (WA_MODE === 'cloud') return next();
  res.status(410).json({ ok: false, error: 'לא זמין — ווטסאפ מתחבר ישירות מהאתר' });
});

// ── Bridge API routes (נקראים מה-WA Bridge על המחשב המקומי) ────

// Bridge: עדכון סטטוס WA
app.post('/api/bridge/status', (req, res) => {
  if (req.headers['x-bridge-secret'] !== BRIDGE_SECRET) return res.status(403).json({ error: 'אסור' });
  const { tenantId, status, qrDataUrl, phone } = req.body;
  if (!tenantId) return res.json({ ok: false });
  const wa = getWa(tenantId);
  wa.status = status || 'disconnected';
  wa.qrData = qrDataUrl || null;
  wa.phone  = phone || null;
  wa.lastSeen = Date.now(); // heartbeat timestamp
  // שמור lastConnectedAt בקובץ המשתמש בכל חיבור
  if (status === 'ready' && phone) {
    const users = loadUsers();
    const user = users.find(u => u.tenantId === tenantId);
    if (user) {
      if (!user.firstConnectedAt) user.firstConnectedAt = new Date().toISOString();
      user.lastConnectedAt = new Date().toISOString();
      saveUsers(users);
    }
  }
  console.log(`[Bridge:${tenantId}] status=${status} phone=${phone||'-'}`);
  res.json({ ok: true });
});

// Bridge: משוך הודעות לשליחה (polling)
app.get('/api/bridge/queue/:tenantId', (req, res) => {
  if (req.headers['x-bridge-secret'] !== BRIDGE_SECRET) return res.status(403).json({ error: 'אסור' });
  const { tenantId } = req.params;
  const queue = sendQueue[tenantId] || [];
  const pending = queue.map(m => ({ msgId: m.msgId, phone: m.phone, message: m.message }));
  const cmds = bridgeCmds[tenantId] || [];
  bridgeCmds[tenantId] = []; // clear after sending
  res.json({ pending, cmds });
});

// Reset WhatsApp auth — clears the session so a fresh QR must be scanned.
// server mode: wipe the on-disk session HERE (resetBuildingWa) then re-init to
//   produce a new QR. This is the live Railway path (v2.14.17 upgrade cure).
// cloud mode: queue a reset-auth command for the external Bridge to execute.
app.post('/api/wa/reset-auth', authMiddleware, (req, res) => {
  const { tenantId } = req.user;
  const wa = getWa(tenantId);

  if (WA_MODE === 'server') {
    resetBuildingWa(tenantId);
    // Re-init after the deferred creds cleanup settles so the new socket starts
    // from a truly empty session and emits a fresh QR.
    setTimeout(() => initWa(tenantId), 9000);
    console.log(`[wa/reset-auth] server-mode reset for ${tenantId}`);
    return res.json({ ok: true });
  }

  // cloud / local — queue for the Bridge (unchanged behaviour)
  if (!bridgeCmds[tenantId]) bridgeCmds[tenantId] = [];
  bridgeCmds[tenantId].push('reset-auth');
  wa.status = 'disconnected';
  wa.phone  = null;
  wa.qrData = null;
  console.log(`[wa/reset-auth] reset-auth queued for Bridge ${tenantId}`);
  res.json({ ok: true });
});

// Bridge: דווח על תוצאת שליחה
app.post('/api/bridge/ack', (req, res) => {
  if (req.headers['x-bridge-secret'] !== BRIDGE_SECRET) return res.status(403).json({ error: 'אסור' });
  const { tenantId, msgId, ok, error } = req.body;
  const queue = sendQueue[tenantId];
  if (!queue) return res.json({ ok: true });
  const idx = queue.findIndex(m => m.msgId === msgId);
  if (idx === -1) return res.json({ ok: true });
  const [msg] = queue.splice(idx, 1);
  if (ok) msg.resolve();
  else msg.reject(new Error(error || 'שגיאה בשליחה'));

// ====================================================================
// SECTION 7 — MONTH KEYS & HEBREW MONTH MAPPING
// Hebrew month names are INTERNAL DATA KEYS in sentLog — the display
// layer alone is translatable. Never rename them.
// ====================================================================
  res.json({ ok: true });
});

// ── Helpers ──────────────────────────────────────────────────────
// v2.14.127 — today in ISRAEL, 'YYYY-MM-DD' (Railway runs UTC). On the 1st, until 02:00 / 03:00,
// the server was still in the previous month while the page was in the new one: a payment marked at
// 00:30 on 1.1.2027 was filed as January 2026 and disappeared. The ACTIVE month and the start day of
// a tariff use this clock. The month-close jobs keep their own (08:00 server time).
function ilDay(dt) {
  const f = ilDay.f || (ilDay.f = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }));
  return f.format(dt || new Date());
}
function getEffectiveMonth(config) {
  const names = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  if (config && config.manualMonth) return config.manualMonth;
  return names[Number(ilDay().slice(5, 7)) - 1];
}

// Returns YYYY-MM key for paymentHistory (independent of display month name)
const HEBREW_MONTHS = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];

// Convert a Hebrew month name → 'YYYY-MM', inferring the year relative to a
// reference monthKey (usually the current/import month). sentLog keys carry no
// year, so we take it from `refMonthKey` — but correct for the year boundary:
// if the key's month is FAR LATER in the calendar than the reference month, it
// belongs to the PREVIOUS year (e.g. importing a דצמבר file while the reference
// month is ינואר → the file is last December, not next December). This replaces
// the old "approach A" (blind year-from-mk) which mis-yeared Dec-imported-in-Jan.
// Returns null for a non-Hebrew-month key (e.g. legacy ISO key _2026-04) so the
// caller skips it, identical to the old indexOf<0 behaviour.
//
// ⚠️ v2.14.7 — the year-flip threshold is `> 6`, NOT `> 0`. The old `> 0` test
// mis-yeared any FORWARD month relative to the reference, which broke the v2.14.4
// multi-month bank-file split: a file whose selected/reference month is יוני but
// that also contains יולי rows would file יולי under the PREVIOUS year (2025-07
// instead of 2026-07 — Tal's reported bug, backup 2026-07-27). Distinguish the
// two forward cases by GAP SIZE:
//   • small forward step (≤ 6 months, e.g. יולי vs ref יוני) = same collection
//     cycle, current year — a normal multi-month file spanning into next month.
//   • large forward step (> 6 months, e.g. דצמבר vs ref ינואר = 11) = a genuine
//     year wrap, previous year.
// A real bank file is never ~10 months in the FUTURE, so `> 6` cleanly separates
// "next-month row in a multi-month file" from "last-year Dec-in-Jan". Every prior
// year-boundary test (Dec-in-Jan, Nov-in-Jan, Feb-in-Dec, same-month) is byte-
// identical under this rule — only the ≤6-month forward gaps change.
// NOTE: still assumes the file is < 1 year old (true for every real import); a
// file older than a year would still mis-year. That edge needs an explicit year
// picker in the UI — out of scope here.
function hebMonthToMonthKey(hebMonth, refMonthKey) {
  const monthIdx = HEBREW_MONTHS.indexOf(hebMonth);
  if (monthIdx < 0) return null;
  const monthNum = monthIdx + 1; // 1..12
  const parts = String(refMonthKey).split('-');
  let year = parseInt(parts[0], 10);
  const refMon = parseInt(parts[1], 10);
  if (!Number.isFinite(year) || !Number.isFinite(refMon)) return null;
  // Only a LARGE forward gap (> 6 months) is a real year wrap → previous year.
  // A small forward step (≤ 6) is a multi-month file's next-month row, same year.
  if (monthNum - refMon > 6) year -= 1;
  return year + '-' + String(monthNum).padStart(2, '0');
}

// ── v2.14.125 — which YEAR a STORED sentLog key belongs to (incident 1.1.2027) ──
// A sentLog key has a Hebrew month name and no year. Reading it with the CURRENT year
// turned every 2026 payment into a 2027 one on 1 January: no frozen record was found for
// 2027-04, the live fee (250) was used against the 230 that was paid → ₪140 phantom debt,
// and the creditBanked / shortfallBanked stamps were missed. The value itself carries the
// date it was written (bank_import_<ISO> / manual_paid_<ISO> / sent_<ISO>), so the year is
// resolved against THAT date, never against today. A month paid ahead over New Year (written
// in December for January), or an old month marked late (April 2026 marked in January 2027),
// is recognised by its own paymentHistory record.
// A value with no date → the reference year, exactly as before.
function sentLogMonthKey(hebMonth, val, refMonthKey, history) {
  const idx = HEBREW_MONTHS.indexOf(hebMonth);
  if (idx < 0) return null;
  const mm = String(idx + 1).padStart(2, '0');
  const st = /^(?:bank_import|manual_paid|sent)_(\d{4}-(?:0[1-9]|1[0-2]))-(\d{2})(?:T(2[1-3]):[\d:.]+Z)?/.exec(String(val || ''));
  // v2.14.127 — the stamp is UTC; late on the last day of a month it is already the 1st in Israel
  if (st && st[3] && Number(st[2]) >= 28) st[1] = ilDay(new Date(st[1] + '-' + st[2] + 'T' + st[3] + ':30:00Z')).slice(0, 7);
  if (!st) return String(refMonthKey).split('-')[0] + '-' + mm;
  const mk = hebMonthToMonthKey(hebMonth, st[1]);
  const has = k => (history || []).some(r => r && r.month === k && r.type !== 'wa_sent');
  const next = (parseInt(mk, 10) + 1) + '-' + mm, prev = (parseInt(mk, 10) - 1) + '-' + mm;
  // v2.14.126 — written IN its own month → no guess (a record of the same month a year ago must not
  // pull April 2027 back to 2026); next year only for an earlier month, last year only for a later one.
  if (mk === st[1] || has(mk)) return mk;
  return (mk < st[1] && has(next)) ? next : (mk > st[1] && has(prev)) ? prev : mk;
}

// ── v2.14.126 — SENTLOG ARCHIVE: last year's month leaves before the new one starts ──
// A sentLog key has room for ONE April. Without this, in April 2027 the April 2026 payment was
// still there: everybody looked paid, a manual mark was refused, a bank row was ADDED to it
// (230 + 250 = 480) and nobody was reminded. Locked with Tal 2027-01-01 (archive, not new keys).
// Rule: the screens and both imports work on the last 12 months (active month − 11 … active).
// A value of an older month moves, as is, to d.sentLogArchive['YYYY-MM'][key]. Nothing is deleted.
// It runs inside loadTenantData / saveTenantData, so EVERY building, route and cron sees a clean
// sentLog, with no cron of its own: a load never writes, the next ordinary save stores it.
// main == extra: __acc__ keys too.
function sentLogStaleKeys(sentLog, paymentHistory, floorMk) {
  const out = [];
  for (const key of Object.keys(sentLog || {})) {
    const sep = key.lastIndexOf('_');
    const idx = sep < 0 ? -1 : HEBREW_MONTHS.indexOf(key.slice(sep + 1));
    if (idx < 0) continue;                                       // legacy / ISO key — untouched
    const val = sentLog[key], mm = '-' + String(idx + 1).padStart(2, '0');
    const at = String(val || '').indexOf('_20');                 // fast path: written in its own month (almost all)
    const ym = at > 0 ? val.slice(at + 1, at + 8) : '';
    if (ym.slice(4) === mm) { if (ym < floorMk) out.push({ key, mk: ym }); continue; }
    const hist = (paymentHistory || {})[key.slice(0, sep)] || [];
    let mk;
    if (/^(?:bank_import|manual_paid|sent)_\d{4}-\d{2}-\d{2}/.test(String(val || ''))) {
      mk = sentLogMonthKey(key.slice(sep + 1), val, floorMk, hist);
    } else {                                                     // no date in the value → its newest record
      mk = hist.filter(r => r && r.type !== 'wa_sent' && String(r.month).endsWith(mm)).map(r => r.month).sort().pop() || null;
    }
    if (mk && mk < floorMk) out.push({ key, mk });
  }
  return out;
}
function archiveOldSentLog(d) {
  if (!d || !d.sentLog || typeof d.sentLog !== 'object') return d;
  const cal = getMonthKey({}), act = getMonthKey(d.config || {});
  const stale = sentLogStaleKeys(d.sentLog, d.paymentHistory, crMonthAdd(act > cal ? act : cal, -11));
  if (!stale.length) return d;
  const ar = Object.assign({}, d.sentLogArchive || {}), gone = new Set(), fresh = new Set();
  for (const { key, mk } of stale) {
    if (!fresh.has(mk)) { ar[mk] = Object.assign({}, ar[mk] || {}); fresh.add(mk); }
    if (ar[mk][key] === undefined) ar[mk][key] = d.sentLog[key];
    gone.add(key);
  }
  const sl = {};
  for (const key of Object.keys(d.sentLog)) if (!gone.has(key)) sl[key] = d.sentLog[key];
  d.sentLog = sl; d.sentLogArchive = ar;
  return d;
}
// The stored value of an account (tenant id, or "<id>__acc__<acc>") for a real month YYYY-MM.
function sentLogValueFor(d, prefix, mk) {
  const key = prefix + '_' + HEBREW_MONTHS[Number(String(mk).slice(5)) - 1];
  const old = (((d && d.sentLogArchive) || {})[mk] || {})[key];
  return old !== undefined ? old : ((d && d.sentLog) || {})[key];
}

// ════════════════════════════════════════════════════════════════
// PARTIAL PAYMENT SUPPORT (v2.13.8) — Stage 1: derivation only
// ════════════════════════════════════════════════════════════════
// ⚠️ READ-ONLY. Nothing here writes to disk or mutates openingDebt.
// Accrual to openingDebt stays EXCLUSIVELY in closeMonthUnpaid.
//
// Two stores, two roles (see SKILL "sentLog / paymentHistory Architecture"):
//   • HOW MUCH ARRIVED -> sentLog VALUE. Source of truth. Both import paths
//     (Agent /api/import-bank and manual POST /api/data) encode it identically.
//   • HOW MUCH WAS DUE -> paymentHistory.amount — the tariff FROZEN at payment
//     time. Required: reading the live customAmount for a historical month
//     would retroactively invent debt on settled months after any tariff change.
// ⚠️ The paymentHistory `paid` FLAG is NEVER read here. That flag is what
//    produced the v2.13.2 "Tami" divergence. The `amount` field is a different
//    field with a different history and is safe. Do not conflate the two.

// Parse the amount actually paid out of a sentLog VALUE.
//   bank_import_<ISO>_<AMOUNT>_payer_<NAME>  |  manual_paid_<ISO>_amount_<AMOUNT>
// Returns null for reminders (sent_) and for legacy values with no amount.
function parseSentLogAmount(val) {
  const s = String(val || '');
  if (!s) return null;
  if (s.startsWith('bank_import')) {
    const m = s.match(/^bank_import_[^_]+_([\d.]+)_payer_/);
    return m ? parseFloat(m[1]) : null;
  }
  if (s.startsWith('manual_paid')) {
    const m = s.match(/_amount_([\d.]+)/);
    return m ? parseFloat(m[1]) : null;
  }
  return null;
}

// v2.14.58 — ACCUMULATE a newly-imported bank amount onto whatever the SAME
// tenant-month already holds (bank_import or manual_paid). sentLog has ONE key per
// tenant-month, so a plain `=` OVERWRITES: Tami paid 230 on 2.9 (import #1) and 230
// on 27.9 (import #2) → the second write replaced the first → paidAmount 230, the
// June debt never cleared at month-close. Safe against double counting because a
// row that was already imported is skipped by its fingerprint BEFORE any write.
// A reminder (sent_) or empty value contributes 0. Uses parseSentLogAmount (the
// correct manual_paid parser — `manual_paid_([\d.]+)` grabbed the ISO year 2026).
function accumulatePaidAmount(prevVal, addAmount) {
  const prev = parseSentLogAmount(prevVal) || 0;
  return Math.round((prev + (parseFloat(addAmount) || 0)) * 100) / 100;
}

// v2.14.58 — merge the agent's extra-account paymentHistory additions into the
// stored history. ONE record per account-month (UPSERT), same rule as the main
// account whose recordPayment replaces the month record. Required because
// closeExtraAccountsUnpaid reads the month with find() — i.e. only the FIRST
// record — so appending a second record for the same month (the accumulated
// total) would be ignored at close. An identical record (re-import echo) is a
// no-op, exactly as before. Mutates and returns `merged`.
function mergeExtraPaymentHistory(merged, additions) {
  for (const [key, records] of Object.entries(additions || {})) {
    if (!merged[key]) merged[key] = [];
    for (const rec of records) {
      const dup = merged[key].some(r =>
        r.month === rec.month && r.type === rec.type &&
        (parseFloat(r.paidAmount) || 0) === (parseFloat(rec.paidAmount) || 0) &&
        r.date === rec.date);
      if (dup) continue;
      const idx = merged[key].findIndex(r => r.month === rec.month);
      if (idx >= 0) merged[key][idx] = rec;   // accumulated total replaces the month record
      else merged[key].push(rec);
    }
  }
  return merged;
}

// Does sentLog say a payment (of any size) arrived? Same predicate the rest of
// the codebase already uses — kept identical on purpose.
function sentLogIsPayment(val) {
  const s = String(val || '');
  return s.startsWith('bank_import') || s.startsWith('manual_paid');
}

// Expected charge for a month: frozen paymentHistory.amount, else live fallback.
// ⚠️ READ-PATH function. It reads what was FROZEN into paymentHistory at payment
// time. It intentionally does NOT do interval lookup — the tariff table (below)
// is consulted at FREEZE time only, then the resolved rate is frozen here as
// `amount`. Do not wire resolveTariffRate into this function; that would make
// past months mutate whenever the tariff table changes (the exact bug we fix).
function getExpectedAmount(history, monthKey, fallbackAmount) {
  const rec = (history || []).find(r => r.month === monthKey && r.type !== 'wa_sent');
  if (rec && rec.amount != null && !isNaN(parseFloat(rec.amount))) return parseFloat(rec.amount);
  return parseFloat(fallbackAmount) || 0;
}

// ════════════════════════════════════════════════════════════════
// COLUMN A — fixed-amount tariff history (v2.13.16)
// ════════════════════════════════════════════════════════════════
// The phantom-debt fix. A retroactive bank/manual import must freeze the tariff
// that was in effect FOR THE IMPORTED MONTH, not today's customAmount. The
// system now stores tariff INTERVALS instead of a single scalar:
//
//   • Building default:  tenantData.defaultTariffs = [{ rate, startDate, endDate|null }]
//   • Per-tenant override: tenant.personalTariffs   = [{ rate, startDate, endDate|null }]
//
// endDate:null = the currently-open interval. A change (fee raise / per-tenant
// amount) CLOSES the open interval (endDate = today) and OPENS a new one — the
// past never mutates. See SKILL "The column-A model (locked with Tal, session 2)".
//
// ⚠️ These helpers are used at FREEZE time only (the 3 write sites: /api/sentlog-key
// manual mark, /api/data sentLog-sync loop, /api/import-bank). Display/read paths
// keep reading the frozen paymentHistory.amount via getExpectedAmount above.

// Is a monthKey ("YYYY-MM") within [startDate, endDate]? Dates are "YYYY-MM-DD"
// (or "YYYY-MM"); we compare on the year-month prefix so a mid-month startDate
// still covers its own month. endDate:null / '' = open (covers everything after
// startDate).
//
// ⚠️ v2.13.28 — ZERO-LIFE INTERVAL GUARD (Tal's phantom ₪120).
// A tariff that was set AND reverted inside the same month never governed a
// billing cycle, but month-prefix comparison made it swallow the whole month:
//   set 350 on 2026-07-18, revert on 2026-07-19
//   -> [{rate:350, start:'2026-07-18', end:'2026-07-19'}]
//   -> start prefix '2026-07' <= '2026-07' <= end prefix '2026-07'  => MATCH
// The bank import then froze expected=350 against a ₪230 payment => ₪120 debt
// that no reset could clear (the frozen amount, not sentLog, was wrong).
// Rule: if an interval both OPENS and CLOSES within monthKey, it is a
// same-month correction and does not own that month — fall through to the next
// interval / building default. It still owns nothing before it, and a genuine
// mid-month change that stays open (endDate:null) is unaffected.
function monthInInterval(monthKey, interval) {
  if (!interval || !interval.startDate) return false;
  const mk = String(monthKey).slice(0, 7);
  const start = String(interval.startDate).slice(0, 7);
  if (mk < start) return false;
  if (interval.endDate == null || interval.endDate === '') return true;
  const end = String(interval.endDate).slice(0, 7);
  // Opened and closed inside the same month as monthKey -> zero-life, skip it.
  if (start === mk && end === mk) return false;
  return mk <= end;
}

// Pick the rate from an interval array for a given month. If several match
// (shouldn't happen with disciplined close/open, but be defensive), the one with
// the LATEST startDate wins. Returns null when nothing matches.
function pickRateFromIntervals(intervals, monthKey) {
  if (!Array.isArray(intervals) || !intervals.length) return null;
  let best = null;
  for (const iv of intervals) {
    if (!monthInInterval(monthKey, iv)) continue;
    if (iv.rate == null || isNaN(parseFloat(iv.rate))) continue;
    if (!best || String(iv.startDate) > String(best.startDate)) best = iv;
  }
  return best ? parseFloat(best.rate) : null;
}

// The heart of Column A — resolve the tariff to FREEZE for `monthKey`.
// Resolution order (locked with Tal, session 2):
//   1. tenant.personalTariffs interval containing monthKey  -> its rate
//   2. defaultTariffs interval containing monthKey          -> its rate
//   3. legacyFallback (current customAmount || config.amount) — legacy data we
//      cannot reconstruct. NEVER returns 0/undefined silently: if even the
//      fallback is missing/zero we still return the numeric fallback (caller +
//      migration guarantee a non-zero default exists). A silent 0 is an inverse
//      phantom-debt (a tenant who owes money recorded as owing nothing).
function resolveTariffRate(tenant, defaultTariffs, monthKey, legacyFallback) {
  const personal = pickRateFromIntervals(tenant && tenant.personalTariffs, monthKey);
  if (personal != null) return personal;
  const dflt = pickRateFromIntervals(defaultTariffs, monthKey);
  if (dflt != null) return dflt;
  return parseFloat(legacyFallback) || 0;
}

// ── v2.14.70 — the charge to FREEZE into a payment record (bug 3, נווה ים 3.10) ──
// A member suspended in a month owes NOTHING for it (month-close skips them), so a
// payment that month is all credit. Before 2.14.70 every payment path froze the full
// tariff (אורית, suspended from 10/26, paid 100 → "חלקי 100/300" + phantom debt; and
// the suspended member is never closed, so it never banked and stayed forever).
// main == extra: extraAccountSplit already exempts a suspended account's month.
// Used by EVERY payment-freeze site: POST /api/data sync, /api/sentlog-key manual
// mark, the agent import, /api/apply-ambiguous-match. resolveTariffRate (tracked)
// is unchanged; repair-tariffs skips suspended months for the same reason.
function paymentRateForMonth(tenant, defaultTariffs, monthKey, legacyFallback) {
  if (crSuspendedIn(tenant, monthKey)) return 0;
  return resolveTariffRate(tenant, defaultTariffs, monthKey, legacyFallback);
}

// Close the open interval (endDate=null) at `asOf` and open a new one at `rate`.
// Used when a fee changes. Mutates + returns the array. Idempotent-ish: if the
// open interval already has this exact rate, it's a no-op (no churn on re-save).
function closeAndOpenInterval(intervals, rate, asOf) {
  const arr = Array.isArray(intervals) ? intervals.slice() : [];
  const day = String(asOf || new Date().toISOString().split('T')[0]).slice(0, 10);
  const open = arr.find(iv => iv.endDate == null || iv.endDate === '');
  if (open && parseFloat(open.rate) === parseFloat(rate)) return arr; // unchanged
  if (open) {
    // Close yesterday so the new interval starts today without a 1-day overlap.
    open.endDate = day;
  }
  arr.push({ rate: parseFloat(rate), startDate: day, endDate: null });
  return arr;
}

// Lazy seed (SKILL migration decision: LAZY, no bulk boot write). Given a
// building's tenantData, ensure defaultTariffs exists; if absent, seed ONE open
// interval from the building's current default amount. Per-tenant personalTariffs
// are seeded only when a tenant's customAmount differs from the default. Returns
// true if anything was seeded (so the caller can persist).
function seedTariffsIfMissing(tenantData) {
  let changed = false;
  const buildingDefault = (tenantData.config && tenantData.config.amount) || 300;
  if (!Array.isArray(tenantData.defaultTariffs) || !tenantData.defaultTariffs.length) {
    tenantData.defaultTariffs = [{ rate: parseFloat(buildingDefault), startDate: '2000-01-01', endDate: null }];
    changed = true;
  }
  const dfltRate = pickRateFromIntervals(tenantData.defaultTariffs, '2999-12') // open interval rate
                  ?? parseFloat(buildingDefault);
  (tenantData.tenants || []).forEach(t => {
    if (Array.isArray(t.personalTariffs) && t.personalTariffs.length) return; // already has history
    const ca = t.customAmount;
    if (ca != null && ca !== '' && parseFloat(ca) !== parseFloat(dfltRate)) {
      // customAmount differs from default -> one open personal interval.
      t.personalTariffs = [{ rate: parseFloat(ca), startDate: '2000-01-01', endDate: null }];
      changed = true;
    }
    // customAmount == default (or null) -> no personalTariffs; tenant rides default.
  });
  return changed;

// ====================================================================
// SECTION 8 — MONEY CORE: balances, debt, credit
// ⚠️ The highest-risk code in the project. Derived from sentLog only.
// Read-only: nothing here writes to disk or mutates openingDebt.
// ====================================================================
}

// Per-month balance derived ONLY from sentLog + the frozen expected amount.
// status: 'paid' | 'partial' | 'unpaid' | 'reminded'
function calcMonthBalance(sentLogVal, expectedAmount) {
  const expected = parseFloat(expectedAmount) || 0;
  if (!sentLogIsPayment(sentLogVal)) {
    return {
      status: String(sentLogVal || '').startsWith('sent_') ? 'reminded' : 'unpaid',
      paidAmount: 0, expected, shortfall: expected, credit: 0
    };
  }
  const parsed = parseSentLogAmount(sentLogVal);
  // Legacy value with no amount encoded -> treat as a full payment (preserves
  // pre-v2.13.8 behaviour for existing data; no retroactive debt).
  if (parsed === null) return { status: 'paid', paidAmount: expected, expected, shortfall: 0, credit: 0 };
  const diff = Math.round((parsed - expected) * 100) / 100;
  if (diff < 0) return { status: 'partial', paidAmount: parsed, expected, shortfall: Math.abs(diff), credit: 0 };
  return { status: 'paid', paidAmount: parsed, expected, shortfall: 0, credit: diff };
}

// ⚠️⚠️ DOUBLE-COUNT GUARD — read this before touching credit logic.
// An overpayment is visible in TWO places, but only ever counts ONCE:
//   1. Derived live from sentLog (surplus in the month value)  -> pre-close
//   2. Written into a NEGATIVE openingDebt by closeMonthUnpaid -> post-close (1st)
// After closeMonthUnpaid runs, both are true at the same time; naively adding
// them would double the tenant's credit. Rule: a NEGATIVE openingDebt means the
// surplus has ALREADY been banked to disk, so the derived credit is suppressed.
// (openingDebt >= 0 -> nothing banked yet -> derived credit is the only source.)
// This mirrors the "conservative on disk, aggressive on display" rule: we never
// write here, we only decide which of the two already-existing sources to trust.
// ⚠️ bug #4 (v2.14.5): the PRIMARY double-count guard now lives in
// calcShortfallFromSentLog, which SKIPS any month whose paymentHistory record
// carries `creditBanked:true` (stamped by closeMonthUnpaid's overpay branch,
// symmetric with shortfallBanked). That marker — not this number — is what
// distinguishes "surplus already banked" from a live pre-close overpayment,
// because both states can share openingDebt===0 exactly (a prior debt equal to
// the overpay consumes the surplus on close, landing at 0). The `openingDebt<0`
// test below is kept as a secondary belt-and-braces for legacy records written
// before creditBanked existed (no marker, but a negative openingDebt still
// proves the surplus was banked). Do NOT change `<0` to `<=0` — openingDebt===0
// is ambiguous and the marker resolves it, not the threshold.
// ⭐ v2.14.71 — the belt was too wide: with a negative openingDebt it zeroed ALL live
// credit, including credit that can NEVER have been banked: the OPEN month (not closed
// yet) and a month month-close SKIPPED (suspended member, record frozen at ₪0 by
// paymentRateForMonth). קרטר דורית (credit 300, paid +200 in October) showed 300 until
// the close; אוסנת (suspended, credit 200, paid 100) showed 200 FOREVER — close skips her.
// calcShortfallFromSentLog now reports that never-bankable part as `creditLive`; under a
// negative openingDebt only it counts. Closed, non-zero months without a marker (legacy,
// pre-v2.14.5) stay suppressed exactly as before.
function getDerivedCredit(tenantData, tenantId, creditTotal, creditLive) {
  if (!creditTotal) return 0;
  const openingDebt = parseFloat(
    (tenantData.tenants || []).find(t => String(t.id) === String(tenantId))?.openingDebt || 0
  );
  if (openingDebt < 0) return Math.min(creditTotal, parseFloat(creditLive) || 0); // legacy belt — see note above
  return creditTotal;
}

// Sum of unpaid + short-paid amounts across ALL months present in sentLog for a
// tenant, EXCLUDING the month keys' current-month handling (callers decide).
// Derives every month from sentLog; paymentHistory supplies only frozen amounts.
function calcShortfallFromSentLog(tenantData, tenantId, opts) {
  const o = opts || {};
  const sentLog = tenantData.sentLog || {};
  const history = (tenantData.paymentHistory || {})[String(tenantId)] || [];
  const tenant  = (tenantData.tenants || []).find(t => String(t.id) === String(tenantId));
  const live    = (tenant && tenant.customAmount) || (tenantData.config && tenantData.config.amount) || 300;
  const year    = o.year || new Date().getFullYear();
  let total = 0;
  let creditTotal = 0;
  let creditLive = 0;   // v2.14.71 — credit that can never have been banked (see getDerivedCredit)
  const _closed = Array.isArray(tenantData.closedMonths) ? tenantData.closedMonths.filter(m => /^\d{4}-\d{2}$/.test(String(m))) : [];
  const _lastClosed = _closed.length ? _closed.slice().sort()[_closed.length - 1]
    : ((typeof getMonthKey === 'function' && typeof monthBeforeKey === 'function') ? monthBeforeKey(getMonthKey(tenantData.config || {})) : '');
  // Upper bound: the key's year is inferred (current year), so a December key read in
  // January lands in the FUTURE — that is last year's month, not an open one.
  const _mkNowLive = (typeof getMonthKey === 'function') ? getMonthKey(tenantData.config || {}) : '9999-12';
  const months = [];
  // v2.14.126 — archived months still count until they are banked (e.g. the credit of a suspended
  // month, which month-close never banks): the same rules below, the real month from the archive.
  const entries = [], own = String(tenantId) + '_';
  for (const key in sentLog) if (key.startsWith(own)) entries.push([key, sentLog[key], null]);
  for (const [mk, vals] of Object.entries(tenantData.sentLogArchive || {})) {
    for (const key in (vals || {})) if (key.startsWith(own)) entries.push([key, vals[key], mk]);
  }
  entries.forEach(([key, slVal, archivedMk]) => {
    if (key.includes('__acc__')) return;                 // extra accounts: separate path
    const lastSep = key.lastIndexOf('_');
    if (lastSep < 0) return;
    if (String(key.slice(0, lastSep)) !== String(tenantId)) return;
    const hebMonth = key.slice(lastSep + 1);
    const idx = HEBREW_MONTHS.indexOf(hebMonth);
    if (idx < 0) return;                                  // legacy/ISO key -> untouched
    const monthKey = archivedMk || sentLogMonthKey(hebMonth, slVal, year + '-12', history);   // v2.14.125
    if (o.excludeMonthKey && monthKey === o.excludeMonthKey) return;
    const expected = getExpectedAmount(history, monthKey, live);
    const bal = calcMonthBalance(slVal, expected);
    if (bal.status === 'partial') {
      // ⚠️ Stage 4 double-count guard (symmetric with getDerivedCredit).
      // Once closeMonthUnpaid banks a partial-payment shortfall into openingDebt
      // it stamps `shortfallBanked:true` on that month's paymentHistory record.
      // sentLog still shows the partial bank_import, so this live derivation would
      // otherwise add the SAME shortfall again (already in openingDebt) → doubled
      // debt. Skip a month whose shortfall is already banked. (Un-banked partials
      // — e.g. current month before the 1st — still count live, as before.)
      const rec = (history || []).find(r => r.month === monthKey && r.type !== 'wa_sent');
      if (rec && rec.shortfallBanked) return;
      total += bal.shortfall; months.push({ monthKey, hebMonth, shortfall: bal.shortfall });
    }
    // v2.13.8: overpayment in a month is credit the moment it lands — do NOT
    // wait for closeMonthUnpaid to write a negative openingDebt on the 1st.
    else if (bal.credit > 0) {
      // ⚠️ bug #4 double-count guard (v2.14.5) — symmetric with the shortfallBanked
      // skip above and with getDerivedCredit. Once closeMonthUnpaid banks an
      // overpayment surplus into openingDebt it stamps `creditBanked:true` on that
      // month's paymentHistory record. sentLog still shows the overpaying
      // bank_import, so this live derivation would otherwise add the SAME credit
      // again (already in openingDebt) → doubled credit / phantom credit after
      // month close. Skip a month whose credit is already banked. Un-banked
      // overpayments (current month, pre-close) still count live, as before.
      const rec = (history || []).find(r => r.month === monthKey && r.type !== 'wa_sent');
      if (rec && rec.creditBanked) return;
      creditTotal += bal.credit; months.push({ monthKey, hebMonth, credit: bal.credit });
      // v2.14.71 — never bankable: the month is still OPEN (after the last closed month),
      // or close skipped it (record frozen at ₪0 for a suspended month, no close stamp).
      const _skippedByClose = rec && parseFloat(rec.amount) === 0 && !rec.shortfallBanked && !rec.debtOffset;
      if ((_lastClosed && monthKey > _lastClosed && monthKey <= _mkNowLive) || _skippedByClose) creditLive += bal.credit;
    }
  });
  return {
    total: Math.round(total * 100) / 100,
    creditTotal: Math.round(creditTotal * 100) / 100,
    creditLive: Math.round(creditLive * 100) / 100,
    months
  };
}

// Calculate total cumulative debt for a tenant:
// unpaid paymentHistory months + openingDebt (includes current month)
// openingDebt can be negative (tenant has credit) — it offsets historyDebt
function calcTotalDebt(tenantData, tenantId, currentMonthKey) {
  const openingDebt = parseFloat(
    (tenantData.tenants || []).find(t => String(t.id) === String(tenantId))?.openingDebt || 0
  );
  const history = (tenantData.paymentHistory || {})[String(tenantId)] || [];
  const historyDebt = history
    .filter(r => !r.paid && r.type !== 'wa_sent')
    .reduce((s, r) => s + (r.amount || 0), 0);
  // v2.13.8: add short-paid months (paid < expected). Derived from sentLog only;
  // openingDebt is NOT mutated here (accrual stays in closeMonthUnpaid).
  // currentMonthKey is NOT excluded: a partial payment this month is real debt now.
  const sf = calcShortfallFromSentLog(tenantData, tenantId, {
    year: currentMonthKey ? parseInt(String(currentMonthKey).split('-')[0]) : undefined
  });
  // ⚠️ Overpayment counts as credit IMMEDIATELY (sf.creditTotal), symmetric with
  // sf.total. Once closeMonthUnpaid runs it writes the same surplus into a
  // negative openingDebt — see getDerivedCredit() for the double-count guard.
  const derivedCredit = getDerivedCredit(tenantData, tenantId, sf.creditTotal, sf.creditLive);
  // openingDebt can be negative (credit from overpayment) — offsets historyDebt
  // Math.max(0,...) — total debt shown cannot be negative; credit shown separately via getCreditBalance()
  return Math.max(0, historyDebt + openingDebt + sf.total - derivedCredit);
}

// Returns the credit balance (positive number = tenant has credit).
// Credit exists when openingDebt is negative and no unpaid history debt.
function getCreditBalance(tenantData, tenantId) {
  const openingDebt = parseFloat(
    (tenantData.tenants || []).find(t => String(t.id) === String(tenantId))?.openingDebt || 0
  );
  const history = (tenantData.paymentHistory || {})[String(tenantId)] || [];
  const historyDebt = history
    .filter(r => !r.paid && r.type !== 'wa_sent')
    .reduce((s, r) => s + (r.amount || 0), 0);
  const sf = calcShortfallFromSentLog(tenantData, tenantId, {});
  // v2.13.8: credit is SYMMETRIC with shortfall — an overpayment is credit the
  // moment the bank row lands, not only after closeMonthUnpaid writes a negative
  // openingDebt on the 1st. The old `if (openingDebt >= 0) return 0` early-exit
  // hid all pre-close credit and is deliberately removed.
  const derivedCredit = getDerivedCredit(tenantData, tenantId, sf.creditTotal, sf.creditLive);
  // Net: positive means credit remaining after covering any unpaid history/shortfall
  const net = -(historyDebt + openingDebt) + derivedCredit - sf.total;
  return Math.max(0, Math.round(net * 100) / 100);
}

/**
 * Current billing month as a 'YYYY-MM' key for paymentHistory.
 * Honours `config.manualMonth` (a Hebrew month name) by mapping it back to a
 * number against the CURRENT year, otherwise uses today's date.
 * ⚠️ Year is always the current year — see the known December↔January boundary
 * edge case; hebMonthToMonthKey() handles that correctly for import paths.
 * @param {{manualMonth?:string}} config
 * @returns {string} 'YYYY-MM'
 */
function getMonthKey(config) {
  // If manual month is set, map Hebrew name back to YYYY-MM
  if (config && config.manualMonth) {
    const idx = HEBREW_MONTHS.indexOf(config.manualMonth);
    const nowMon = Number(ilDay().slice(5, 7)) - 1;
    let year = Number(ilDay().slice(0, 4));
    // v2.14.125 — a month fixed by hand in December and read in January is last year's
    // (same > 6 rule as hebMonthToMonthKey; was December of the NEW year)
    if (idx - nowMon > 6) year -= 1;
    const month = idx >= 0 ? idx + 1 : nowMon + 1;
    return year + '-' + String(month).padStart(2,'0');
  }
  return ilDay().slice(0, 7);
}

// Write a payment record to paymentHistory (permanent archive, never reset)
// paidAmount: the actual amount the tenant paid (may differ from the monthly fee)
function recordPayment(tenantData, tenantId, monthKey, type, amount, tenantName, payerName, paidAmount) {
  if (!tenantData.paymentHistory) tenantData.paymentHistory = {};
  if (!tenantData.paymentHistory[tenantId]) tenantData.paymentHistory[tenantId] = [];
  // wa_sent = תזכורת בלבד, לא תשלום
  const isPaid = (type === 'manual' || type === 'bank');
  const record = {
    month:      monthKey,
    paid:       isPaid,
    amount:     amount || 0,
    paidAmount: (paidAmount != null && isPaid) ? parseFloat(paidAmount) : (amount || 0),
    date:       new Date().toISOString().split('T')[0],
    type:       type, // 'wa_sent' | 'manual' | 'bank'
    name:       tenantName || '',
    payerName:  payerName || ''
  };
  const existing = tenantData.paymentHistory[tenantId].findIndex(r => r.month === monthKey);
  if (existing >= 0) {
    // אל תדרוס תשלום אמיתי עם תזכורת
    if (!isPaid && tenantData.paymentHistory[tenantId][existing].paid) return;
    tenantData.paymentHistory[tenantId][existing] = record;
  } else {
    tenantData.paymentHistory[tenantId].push(record);
  }
}

// ====================================================================
// SECTION 9 — EMAIL HELPERS & AUTH ROUTES
// Resend transport, welcome/notification mail, register / login / me.
// ====================================================================

// ════════════════════════════════════════════════════════════════
// AUTH ROUTES
// ════════════════════════════════════════════════════════════════

// ── Email helper (אימייל ברוכה) ─────────────────────────────────
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = parseInt(process.env.SMTP_PORT || '587');
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const SMTP_FROM = process.env.SMTP_FROM || 'VaadPro <noreply@vaadpro.co.il>';
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';

/**
 * Send a plain-text/HTML email via Resend. No attachment support — use
 * sendBackupEmail() for those. Best-effort: logs and resolves falsy on
 * failure so a mail outage never breaks the calling flow.
 * @param {string} to
 * @param {string} subject
 * @param {string} body
 * @returns {Promise<boolean>}
 */
async function sendEmailResend(to, subject, body) {
  const fromAddr = SMTP_FROM || 'VaadPro <onboarding@resend.dev>';
  const adminEmail = process.env.ADMIN_EMAIL || '';
  const isHtml = /<(html|body|img|div|p|br|h[1-6]|table|span|ul|ol|li|a )[^>]*>/i.test(body);
  const payload = { from: fromAddr, to, subject };
  if (isHtml) { payload.html = body; } else { payload.text = body; }
  if (adminEmail) payload.reply_to = adminEmail;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.message || JSON.stringify(data));
  return data;
}

// ── v2.14.120 — mail a BUILDING sends goes only to its own list, with a daily cap ──
// (It leaves from VaadPro's address: an open form here = spam and phishing in our name.)
// Cap: 300 a day, twice the members in a building of 150+, 50 during a trial. External
// maintenance contacts (technicians saved on a task) stay possible, up to 20 a day.
const mailCount = new Map();   // tenantId → { day, n, ext }
function buildingMails(d, user) {
  const s = new Set(), add = v => { const m = typeof v === 'string' ? v.trim().toLowerCase() : ''; if (m && !/[\s,;<>]/.test(m)) s.add(m); };
  ((d && d.tenants) || []).forEach(t => { if (!t) return; add(t.email); add(t.owner && t.owner.email); add(t.tenant && t.tenant.email); });
  add(user && user.email); return s;
}
function mailCap(d, user) { return user && user.plan === 'trial' ? 50 : Math.max(300, 2 * ((d && d.tenants) || []).length); }
/** Checks + counts one mail. @returns {string} '' = allowed, else the reason (Hebrew) */
function takeMail(tenantId, to, external) {
  const d = loadTenantData(tenantId), user = loadUsers().find(u => u.tenantId === tenantId);
  const inList = typeof to === 'string' && buildingMails(d, user).has(to.trim().toLowerCase());
  if (!inList && !(external && validEmail(to))) return 'אפשר לשלוח מייל רק לכתובת שמופיעה ברשימת הבניין';
  const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });
  let c = mailCount.get(tenantId); if (!c || c.day !== day) { c = { day, n: 0, ext: 0 }; mailCount.set(tenantId, c); }
  const cap = mailCap(d, user);
  if (c.n >= cap) return 'הגעתם למכסת המיילים היומית (' + cap + '). אפשר להמשיך מחר';
  if (!inList && c.ext >= 20) return 'הגעתם למכסה היומית של 20 מיילים לאנשי קשר חיצוניים';
  c.n++; if (!inList) c.ext++;
  return '';
}
async function sendBuildingMail(tenantId, to, subject, html, external) {
  const no = takeMail(tenantId, to, external); if (no) throw new Error(no);
  return sendEmailResend(to.trim(), subject, html);
}

/**
 * Welcome email sent once on successful registration.
 * Fire-and-forget — a failure must never fail the signup request itself.
 * @param {string} email
 * @param {string} buildingName
 * @param {string} tenantId
 */
async function sendWelcomeEmail(email, buildingName, tenantId) {
  if (!RESEND_API_KEY && (!SMTP_HOST || !SMTP_USER)) {
    console.log('[Email] Email not configured — skipping welcome email');
    return;
  }
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';
  const subject = 'ברוכים הבאים ל-VaadPro! 🏢';
  const body = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.8;color:#222;max-width:560px;">
<img src="${appUrl}/VaadPro-Logo.png" width="220" style="display:block;margin-bottom:24px;">

שלום,

תודה שנרשמת ל-VaadPro! 🎉
החשבון עבור <strong>${escHtmlSrv(buildingName)}</strong> נוצר בהצלחה.
יש לך <strong>30 יום ניסיון חינם</strong> עם כל הפיצ'רים פתוחים.

<hr style="margin:16px 0;border:none;border-top:1px solid #eee;">
<strong>לחיבור WhatsApp — רק לסרוק ברקוד:</strong>
<hr style="margin:8px 0;border:none;border-top:1px solid #eee;">

<strong>1. כנס לאפליקציה</strong>
היכנס עם האימייל והסיסמה שבחרת בהרשמה.

<strong>2. לחץ "חיבור WhatsApp"</strong>
בהגדרות ← לחץ על כפתור "חיבור WhatsApp". יוצג ברקוד QR.

<strong>3. סרוק עם הטלפון</strong>
פתח WhatsApp בטלפון ← הגדרות ← מכשירים מקושרים ← קישור מכשיר ← סרוק את הברקוד שעל המסך ← מחובר ✅

<em style="color:#666;font-size:13px;">אין צורך בהורדה או התקנה כלשהי — הכל פועל מהדפדפן.</em>

<a href="${appUrl}" style="display:inline-block;background:#25D366;color:#000;padding:12px 28px;border-radius:8px;text-decoration:none;font-weight:bold;margin-top:16px;">כנס לאפליקציה ←</a>

<br><br>
לשאלות: <a href="mailto:vaadpro15@gmail.com" style="color:#25D366;">vaadpro15@gmail.com</a>

<hr style="margin:24px 0;border:none;border-top:1px solid #eee;">
<p style="font-size:12px;color:#999;">VaadPro — ניהול ועד הבית החכם | <a href="${appUrl}" style="color:#999;">vaadpro.org</a></p>
</div>`;

  try {
    await sendEmailResend(email, subject, body);
    console.log('[Email] welcome sent to ' + email);
  } catch(e) {
    console.error('[Email] welcome failed:', e.message);
  }
}

// ── התראת Super Admin על הרשמת לקוח חדש (אימייל) ──────────
// נשלח לכתובת ADMIN_EMAIL — fire-and-forget, לעולם לא מפיל את ההרשמה.
async function notifyAdminNewSignup(user) {
  const adminEmail = process.env.ADMIN_EMAIL || '';
  if (!adminEmail) { console.log('[Admin notify] ADMIN_EMAIL not set - skipping new-signup alert'); return; }
  if (!RESEND_API_KEY && (!SMTP_HOST || !SMTP_USER)) { console.log('[Admin notify] email not configured - skipping'); return; }
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';
  const when = new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const subject = '\u{1F195} לקוח חדש נרשם ל-VaadPro: ' + (user.buildingName || user.address || user.email);
  const esc = (s) => String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
  const row = (label, val) => val ? ('<tr><td style="padding:4px 12px 4px 0;color:#888;white-space:nowrap">' + label + '</td><td style="padding:4px 0;font-weight:bold">' + esc(val) + '</td></tr>') : '';
  const body = '<div dir="rtl" style="font-family:Arial,sans-serif;font-size:15px;line-height:1.7;color:#222;max-width:560px;">'
    + '<h2 style="margin:0 0 12px;font-size:18px;">\u{1F195} לקוח חדש נרשם למערכת</h2>'
    + '<table style="border-collapse:collapse;margin:8px 0 16px;">'
    + row('שם בניין / תצוגה:', user.buildingName)
    + row('כתובת:', user.address)
    + row('איש קשר:', user.fullName)
    + row('טלפון:', user.phone)
    + row('אימייל:', user.email)
    + row('נרשם ב:', when)
    + '</table>'
    + '<a href="' + appUrl + '/admin" style="display:inline-block;background:#6366f1;color:#fff;padding:10px 24px;border-radius:8px;text-decoration:none;font-weight:bold;">פתח פאנל אדמין &#8592;</a>'
    + '<p style="font-size:12px;color:#999;margin-top:20px;">הלקוח טרם חיבר WhatsApp - יופיע ב"ממתינים לחיבור WhatsApp".</p>'
    + '</div>';
  try {
    await sendEmailResend(adminEmail, subject, body);
    console.log('[Admin notify] new-signup alert sent to ' + adminEmail + ' for ' + user.email);
  } catch(e) {
    console.error('[Admin notify] failed:', e.message);
  }
}

// מפתח Google Maps (ציבורי — מוגבל ב-referrer בצד Google). מאפשר החלפת מפתח דרך env var בלי deploy.
app.get('/api/maps-key', (req, res) => {
  res.json({ key: process.env.GOOGLE_MAPS_KEY || '' });
});

// הרשמה
// v2.14.83 — שם תצוגה לבניין בהרשמה (כתובת ושם בניין אופציונליים)
function registerDisplayName(buildingName, address, fullName) {
  const b = String(buildingName || '').trim();
  if (b) return b;
  const a = String(address || '').trim();
  if (a) return a;
  const f = String(fullName || '').trim();
  return f ? ('הבניין של ' + f) : 'הבניין שלי';
}

app.post('/api/auth/register', async (req, res) => {
  const { email: rawEmail, password } = req.body;
  const email = typeof rawEmail === 'string' ? rawEmail.trim() : '';
  // v2.14.119 — shown in the admin panel and in mails: plain text only.
  const buildingName = cleanLine(req.body.buildingName, 120), address = cleanLine(req.body.address, 200);
  const fullName = cleanLine(req.body.fullName, 100), phone = cleanLine(req.body.phone, 30), placeId = cleanLine(req.body.placeId, 300);
  // v2.14.83 — כתובת ושם בניין אופציונליים (טקסט חופשי). חובה: מייל + סיסמה.
  if (!email || !password) return res.json({ ok: false, error: 'יש למלא מייל וסיסמה' });
  const regWait = rlTake('reg:' + clientIp(req), 20, HOUR); if (regWait) return rlDeny(res, regWait);   // v2.14.120
  if (!validEmail(email)) return res.json({ ok: false, error: 'כתובת המייל לא תקינה' });
  if (password.length < 6) return res.json({ ok: false, error: 'סיסמה חייבת להכיל לפחות 6 תווים' });

  const passHash = await bcrypt.hash(password, 10);   // v2.14.121 — before the read: nothing may run between loadUsers and saveUsers
  const users = loadUsers();
  if (users.find(u => u.email === email.toLowerCase())) return res.json({ ok: false, error: 'אימייל זה כבר רשום' });

  // שם תצוגה: שם הבניין → כתובת → "הבניין של <שם>" → "הבניין שלי"
  const displayName = registerDisplayName(buildingName, address, fullName);

  const tenantId  = uuidv4();
  const trialEnd  = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 יום

  const user = { id: uuidv4(), email: email.toLowerCase(), passHash, tenantId, buildingName: displayName, address: String(address||'').trim(), buildingPlaceId: placeId||'', phone: phone||'', fullName: fullName||'', plan: 'trial', trialEnd, createdAt: new Date().toISOString() };
  users.push(user);
  saveUsers(users);

  // צור קובץ נתונים ראשוני לבניין
  saveTenantData(tenantId, { tenants: [], sentLog: {}, config: { amount: 300, sendDay: 1, sendHour: 9, sendMinute: 0, monthMode: 'auto', manualMonth: '', template: 'שלום {שם}! 👋\nתזכורת לתשלום ועד הבית לחודש {חודש}.\nהסכום: *{סכום} ₪*\n\nתודה! 🙏' }, reports: [], rptLayouts: {} });

  const token = jwt.sign({ userId: user.id, tenantId, email: user.email, buildingName: displayName, fullName: fullName||'' }, JWT_SECRET, { expiresIn: '30d' });
  // שלח אימייל ברוכה (לא חוסם את התשובה)
  sendWelcomeEmail(user.email, displayName, tenantId).catch(() => {});
  // התראה ל-Super Admin על לקוח חדש (לא חוסם, לא מפיל את ההרשמה)
  notifyAdminNewSignup(user).catch(() => {});
  res.json({ ok: true, token, buildingName: displayName, plan: 'trial', trialEnd });
});

// התחברות
app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.json({ ok: false, error: 'יש למלא אימייל וסיסמה' });

  const guard = loginGuard(req, 'login', email); if (guard.wait) return rlDeny(res, guard.wait);   // v2.14.120
  const users = loadUsers();
  const user  = users.find(u => u.email === email.toLowerCase());
  const ok = await bcrypt.compare(password, user ? user.passHash : DUMMY_HASH);
  if (!user || !ok) return res.json({ ok: false, error: 'אימייל או סיסמה שגויים' });
  guard.ok(true);

  // בדוק תוקף מנוי
  const now = new Date();
  if (user.plan === 'trial' && new Date(user.trialEnd) < now) {
    return res.json({ ok: false, error: 'תקופת הניסיון הסתיימה – צור קשר לחידוש המנוי', expired: true });
  }

  const token = jwt.sign({ userId: user.id, tenantId: user.tenantId, email: user.email, buildingName: user.buildingName, fullName: user.fullName||'', tv: user.tokenVersion || 0 }, JWT_SECRET, { expiresIn: '30d' });
  res.json({ ok: true, token, buildingName: user.buildingName, plan: user.plan, trialEnd: user.trialEnd });
});

// פרטי משתמש מחובר
app.get('/api/auth/me', authMiddleware, (req, res) => {
  const users = loadUsers();
  const user  = users.find(u => u.id === req.user.userId);
  if (!user) return res.status(404).json({ error: 'משתמש לא נמצא' });
  res.json({ email: user.email, buildingName: user.buildingName, address: user.address, plan: user.plan, trialEnd: user.trialEnd });
});

// Plan info — מחזיר plan + features + מגבלות ל-client
app.get('/api/plan', authMiddleware, (req, res) => {
  const users = loadUsers();
  const user  = users.find(u => u.tenantId === req.user.tenantId);
  if (!user) return res.status(404).json({ error: 'משתמש לא נמצא' });
  const plan = getPlan(user.plan);
  const d    = loadTenantData(req.user.tenantId);
  res.json({
    plan:       user.plan,
    features:   plan.features,
    maxTenants: getPlanMaxTenants(user),
    currentTenants: (d.tenants || []).length,
    trialEnd:   user.trialEnd || null
  });
});

// ====================================================================
// SECTION 10 — TENANT API ROUTES (auth-protected)
// Data CRUD, sentLog edits, backup trigger, WA init/reconnect.
// ====================================================================

// ════════════════════════════════════════════════════════════════
// TENANT API ROUTES (כל route מוגן ב-auth)
// ════════════════════════════════════════════════════════════════

// Status WhatsApp
app.get('/api/status', authMiddleware, (req, res) => {
  const { tenantId } = req.user;
  const wa = getWa(tenantId);
  const d  = loadTenantData(tenantId);
  console.log(`[status] tenantId=${tenantId} waStatus=${wa.status} phone=${wa.phone}`);
  // qr_expired (סגרנו QR נטוש) → מציגים למשתמש "מנותק" כדי שילחץ חיבור מחדש
  const outStatus = wa.restarting ? 'reconnecting'
                  : (wa.status === 'qr_expired' ? 'disconnected' : wa.status);
  res.json({
    status:          outStatus,
    qrDataUrl:       wa.status === 'qr_expired' ? null : wa.qrData,
    phoneConnected:  wa.phone,
    resetPending:    !!wa.resetPending, // true after a reset → UI shows banner immediately
    deliverySuspect: !!wa.deliverySuspect, // v2.14.47 — sends undelivered → UI shows amber banner
    connectError:    wa.connectError || null, // v2.14.101 — 'rejected' = WhatsApp answered 405 repeatedly
    effectiveMonth:  getEffectiveMonth(d.config),
    currentAutoMonth: getEffectiveMonth(d.config)
  });
});

// Data CRUD
// ════════════════════════════════════════════════════════════════
// v2.14.67 — COLLECTION TRENDS (Phase 3): saved snapshots, compare, live series
// ════════════════════════════════════════════════════════════════
// Locked design (SKILL "📌 COLLECTION REPORT", option C = both):
//   • a SAVED snapshot freezes what the server computed at save time — incl. the
//     balances "as of that day", which can never be reconstructed later;
//   • the LIVE monthly series comes straight from buildCollectionReport.monthly;
//   • every number (snapshot, deltas, %) is computed HERE; pages only format.
// Stored in d.collectionReports — written ONLY by the routes below, never through
// POST /api/data (pages send partial patches; saveTenantData merges by key), and
// stripped from GET /api/data (polled every 2.5s) unless ?full=1 (backup download).
const COLLECTION_REPORTS_MAX = 36;

function crReportLabel(from, to) {
  const lab = mk => HEBREW_MONTHS[Number(String(mk).slice(5)) - 1] || mk;
  const y = mk => String(mk).slice(0, 4);
  if (!from) return '';
  if (from === to) return lab(from) + ' ' + y(from);
  if (y(from) === y(to)) return lab(from) + ' – ' + lab(to) + ' ' + y(to);
  return lab(from) + ' ' + y(from) + ' – ' + lab(to) + ' ' + y(to);
}

// Slim, frozen copy of a report (no per-month member rows, no drill-down).
function buildCollectionSnapshot(rep, id, savedAt) {
  const months = (rep.range && rep.range.months) || [];
  return {
    id: String(id), savedAt: savedAt,
    label: crReportLabel(rep.range.from, rep.range.to),
    range: { from: rep.range.from, to: rep.range.to, months },
    openMonth: rep.openMonth,
    includesOpenMonth: months.indexOf(rep.openMonth) !== -1,
    totals: rep.totals,
    accounts: rep.accounts,
    monthly: rep.monthly,
    members: (rep.members || []).map(m => ({
      id: m.id, name: m.name, unit: m.unit, suspended: !!m.suspended,
      charged: m.charged, paid: m.paid, covered: m.covered, excess: m.excess, gap: m.gap,
      balance: m.balance ? { debt: m.balance.debt, credit: m.balance.credit } : { debt: 0, credit: 0 }
    }))
  };
}

function crSnapshotMeta(sn) {
  return { id: sn.id, savedAt: sn.savedAt, label: sn.label, range: { from: sn.range.from, to: sn.range.to, months: (sn.range.months || []).length },
    includesOpenMonth: !!sn.includesOpenMonth, totals: sn.totals, members: (sn.members || []).length };
}

// A → B deltas. Totals are also given per month (periods may differ in length).
function compareCollectionSnapshots(a, b) {
  const r2 = n => Math.round((parseFloat(n) || 0) * 100) / 100;
  const pctDelta = (x, y) => (x ? Math.round((y - x) / Math.abs(x) * 1000) / 10 : null);
  const line = (key, va, vb) => ({ key, a: r2(va), b: r2(vb), delta: r2(vb - va), deltaPct: pctDelta(va, vb) });
  const ma = Math.max(1, (a.range.months || []).length), mb = Math.max(1, (b.range.months || []).length);
  const T = (sn, k) => parseFloat((sn.totals || {})[k]) || 0;
  const totals = [
    line('charged', T(a, 'charged'), T(b, 'charged')),
    line('covered', T(a, 'covered'), T(b, 'covered')),
    line('paid', T(a, 'paid'), T(b, 'paid')),
    line('gap', T(a, 'gap'), T(b, 'gap')),
    line('chargedPerMonth', T(a, 'charged') / ma, T(b, 'charged') / mb),
    line('coveredPerMonth', T(a, 'covered') / ma, T(b, 'covered') / mb),
    line('balanceDebt', T(a, 'balanceDebt'), T(b, 'balanceDebt')),
    line('balanceCredit', T(a, 'balanceCredit'), T(b, 'balanceCredit')),
    line('debtors', T(a, 'debtors'), T(b, 'debtors'))
  ];
  const ppA = (a.totals || {}).paidPct, ppB = (b.totals || {}).paidPct;
  const paidPct = { a: ppA == null ? null : ppA, b: ppB == null ? null : ppB,
    deltaPts: (ppA == null || ppB == null) ? null : Math.round((ppB - ppA) * 10) / 10 };   // v2.14.69 (older snapshots: null)
  const pctA = (a.totals || {}).pct, pctB = (b.totals || {}).pct;
  const pct = { a: pctA == null ? null : pctA, b: pctB == null ? null : pctB,
    deltaPts: (pctA == null || pctB == null) ? null : Math.round((pctB - pctA) * 10) / 10 };
  // accounts: union by key
  const accKeys = [];
  [a, b].forEach(sn => (sn.accounts || []).forEach(x => { if (accKeys.indexOf(x.key) === -1) accKeys.push(x.key); }));
  const accounts = accKeys.map(k => {
    const xa = (a.accounts || []).find(x => x.key === k) || {}, xb = (b.accounts || []).find(x => x.key === k) || {};
    return { key: k, label: xa.label || xb.label || null,
      charged: line('charged', xa.charged, xb.charged), covered: line('covered', xa.covered, xb.covered),
      gap: line('gap', xa.gap, xb.gap), openDebt: line('openDebt', xa.openDebt, xb.openDebt), credit: line('credit', xa.credit, xb.credit),
      pct: { a: xa.pct == null ? null : xa.pct, b: xb.pct == null ? null : xb.pct,
             deltaPts: (xa.pct == null || xb.pct == null) ? null : Math.round((xb.pct - xa.pct) * 10) / 10 } };
  });
  // members: debt balance on each save day (the one figure only a snapshot keeps)
  const ids = [];
  [a, b].forEach(sn => (sn.members || []).forEach(m => { if (ids.indexOf(String(m.id)) === -1) ids.push(String(m.id)); }));
  const members = ids.map(id => {
    const x = (a.members || []).find(m => String(m.id) === id), y = (b.members || []).find(m => String(m.id) === id);
    const da = x ? x.balance.debt : 0, db = y ? y.balance.debt : 0;
    return { id, name: (y || x).name, unit: (y || x).unit, inA: !!x, inB: !!y,
      debtA: r2(da), debtB: r2(db), debtDelta: r2(db - da),
      creditA: r2(x ? x.balance.credit : 0), creditB: r2(y ? y.balance.credit : 0),
      gapA: r2(x ? x.gap : 0), gapB: r2(y ? y.gap : 0) };
  });
  // Movement is judged only for members present in BOTH snapshots; someone who
  // joined (only in B) or left (only in A) is listed separately, never as "worse".
  const both = members.filter(m => m.inA && m.inB);
  const improved = both.filter(m => m.debtDelta < 0).sort((p, q) => p.debtDelta - q.debtDelta);
  const worsened = both.filter(m => m.debtDelta > 0).sort((p, q) => q.debtDelta - p.debtDelta);
  return {
    a: crSnapshotMeta(a), b: crSnapshotMeta(b), totals, pct, paidPct, accounts,
    members: { improved, worsened,
      newDebtors: both.filter(m => m.debtA === 0 && m.debtB > 0).map(m => m.id),
      cleared: both.filter(m => m.debtA > 0 && m.debtB === 0).map(m => m.id),
      unchangedDebtors: both.filter(m => m.debtA > 0 && m.debtDelta === 0).length,
      joined: members.filter(m => !m.inA && m.inB).map(m => ({ id: m.id, name: m.name, unit: m.unit, debtB: m.debtB })),
      left: members.filter(m => m.inA && !m.inB).map(m => ({ id: m.id, name: m.name, unit: m.unit, debtA: m.debtA })) }
  };
}

// Live monthly series for one account filter: 'all' | 'main' | 'x:<label>'.
function buildCollectionTrend(d, opts) {
  opts = opts || {};
  const rep = buildCollectionReport(d, { from: opts.from, to: opts.to, mkNow: opts.mkNow, emNow: opts.emNow });
  const acc = opts.account || 'all';
  const series = rep.monthly.map(m => {
    const v = acc === 'all' ? m : (m.byAccount[acc] || { charged: 0, paid: 0, covered: 0 });
    return { month: m.month, charged: v.charged, paid: v.paid, covered: v.covered,
      pct: v.charged > 0 ? Math.round(v.covered / v.charged * 1000) / 10 : null };
  });
  return { range: rep.range, openMonth: rep.openMonth, account: acc,
    accounts: rep.accounts.map(a => ({ key: a.key, label: a.label })), series };
}

function crRequireTrends(req, res) {
  const user = loadUsers().find(u => u.tenantId === req.user.tenantId);
  if (!user) { res.status(404).json({ error: 'משתמש לא נמצא' }); return false; }
  if (!planHasFeature(user.plan, 'trends')) { res.status(403).json({ error: 'מגמות גבייה אינן כלולות בחבילה', requiredPlan: 'Advanced' }); return false; }
  return true;
}
const CR_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

app.post('/api/collection-reports', authMiddleware, (req, res) => {
  try {
    if (!crRequireTrends(req, res)) return;
    const from = String((req.body || {}).from || ''), to = String((req.body || {}).to || '');
    if (!CR_MONTH_RE.test(from) || !CR_MONTH_RE.test(to) || from > to) return res.status(400).json({ error: 'טווח חודשים לא תקין' });
    const d = loadTenantData(req.user.tenantId);
    const list = Array.isArray(d.collectionReports) ? d.collectionReports : [];
    if (list.length >= COLLECTION_REPORTS_MAX) return res.status(409).json({ error: `נשמרו כבר ${COLLECTION_REPORTS_MAX} דוחות — מחקו דוח ישן כדי לשמור חדש`, max: COLLECTION_REPORTS_MAX });
    const rep = buildCollectionReport(d, { from, to });
    if (!rep.range.months.length) return res.status(400).json({ error: 'אין חודשי גבייה בטווח שנבחר' });
    const sn = buildCollectionSnapshot(rep, Date.now(), new Date().toISOString());
    saveTenantData(req.user.tenantId, { collectionReports: list.concat([sn]) });
    res.json({ ok: true, report: crSnapshotMeta(sn), count: list.length + 1 });
  } catch (e) { console.error('[collection-reports save]', e); res.status(500).json({ error: 'שגיאה בשמירת הדוח' }); }
});

app.get('/api/collection-reports', authMiddleware, (req, res) => {
  try {
    if (!crRequireTrends(req, res)) return;
    const d = loadTenantData(req.user.tenantId);
    const list = (Array.isArray(d.collectionReports) ? d.collectionReports : []).map(crSnapshotMeta)
      .sort((x, y) => String(y.savedAt).localeCompare(String(x.savedAt)));
    res.json({ reports: list, max: COLLECTION_REPORTS_MAX });
  } catch (e) { console.error('[collection-reports list]', e); res.status(500).json({ error: 'שגיאה' }); }
});

app.get('/api/collection-reports-compare', authMiddleware, (req, res) => {
  try {
    if (!crRequireTrends(req, res)) return;
    const d = loadTenantData(req.user.tenantId);
    const list = Array.isArray(d.collectionReports) ? d.collectionReports : [];
    const a = list.find(x => x.id === String(req.query.a || '')), b = list.find(x => x.id === String(req.query.b || ''));
    if (!a || !b) return res.status(404).json({ error: 'דוח לא נמצא' });
    if (a.id === b.id) return res.status(400).json({ error: 'בחרו שני דוחות שונים' });
    res.json(compareCollectionSnapshots(a, b));
  } catch (e) { console.error('[collection-reports compare]', e); res.status(500).json({ error: 'שגיאה בהשוואה' }); }
});

app.delete('/api/collection-reports/:id', authMiddleware, (req, res) => {
  try {
    if (!crRequireTrends(req, res)) return;
    const d = loadTenantData(req.user.tenantId);
    const list = Array.isArray(d.collectionReports) ? d.collectionReports : [];
    const next = list.filter(x => x.id !== String(req.params.id));
    if (next.length === list.length) return res.status(404).json({ error: 'דוח לא נמצא' });
    saveTenantData(req.user.tenantId, { collectionReports: next });
    res.json({ ok: true, count: next.length });
  } catch (e) { console.error('[collection-reports delete]', e); res.status(500).json({ error: 'שגיאה במחיקה' }); }
});

app.get('/api/collection-trend', authMiddleware, (req, res) => {
  try {
    if (!crRequireTrends(req, res)) return;
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!CR_MONTH_RE.test(from) || !CR_MONTH_RE.test(to) || from > to) return res.status(400).json({ error: 'טווח חודשים לא תקין' });
    const d = loadTenantData(req.user.tenantId);
    res.json(buildCollectionTrend(d, { from, to, account: String(req.query.account || 'all') }));
  } catch (e) { console.error('[collection-trend]', e); res.status(500).json({ error: 'שגיאה בהפקת המגמה' }); }
});

// v2.14.60 — collection report (read-only). Plan feature 'collectionReports' (Basic+).
app.get('/api/collection-report', authMiddleware, (req, res) => {
  try {
    const user = loadUsers().find(u => u.tenantId === req.user.tenantId);
    if (!user) return res.status(404).json({ error: 'משתמש לא נמצא' });
    if (!planHasFeature(user.plan, 'collectionReports')) {
      return res.status(403).json({ error: 'דוח גבייה אינו כלול בחבילה', requiredPlan: 'Basic' });
    }
    const re = /^\d{4}-(0[1-9]|1[0-2])$/;
    const from = String(req.query.from || ''), to = String(req.query.to || '');
    if (!re.test(from) || !re.test(to) || from > to) {
      return res.status(400).json({ error: 'טווח חודשים לא תקין' });
    }
    const d = loadTenantData(req.user.tenantId);
    // v2.14.89 — optional account filter: 'main' or 'x:<label>' (anything else = all accounts)
    const account = /^(main|x:.{1,120})$/.test(String(req.query.account || '')) ? String(req.query.account) : null;
    res.json(buildCollectionReport(d, { from, to, tenantId: req.query.tenantId || null, allRows: req.query.rows === 'all', account }));
  } catch (e) {
    console.error('[collection-report]', e);
    res.status(500).json({ error: 'שגיאה בהפקת הדוח' });
  }
});

app.get('/api/data', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  // v2.14.37 — ship the running server version so the frontend can compare it to
  // the HTML version it was loaded with and warn the operator to hard-refresh
  // (Ctrl+Shift+R) when the browser is holding a stale cached app.html.
  d.serverVersion     = SERVER_VERSION;
  d.effectiveMonth    = getEffectiveMonth(d.config);
  d.currentAutoMonth  = getEffectiveMonth(d.config);
  // v2.14.72 — the lump-sum split wall for the manual import (app.html consumes it).
  d.splitWallMonth      = splitWallMonthKey(d.closedMonths, d.config);
  d.splitWallMonthExtra = splitWallMonthKey(d.closedMonthsExtra, d.config);
  // v2.14.100 — payments-tab header "סגירת חודש X: אוטומטית/ידנית · <when>" (server text)
  try { d.monthCloseView = buildMonthCloseView(d, new Date()); } catch (e) { d.monthCloseView = null; }
  // v2.14.104 — payments-tab header "📄 קובץ בנק אחרון: <when> · ידני/אוטומטי"
  try { d.lastBankFile = lastBankFileView(d); } catch (e) { d.lastBankFile = null; }
  // Stage 2: computed labels (orgType + overrides) so the frontend mirrors the
  // SAME LABELS + fallback as the server. orgType absent -> vaad -> existing strings.
  d.labels = getLabels(d.config);
  // ⚠️ v2.13.10 — SINGLE SOURCE OF TRUTH for all money math.
  // The server computes every derived figure ONCE and ships it; app.html and
  // tenant-portal.html CONSUME these and must NEVER recompute debt/credit
  // locally. Duplicated client-side math is what produced both the "paid +
  // 30 due" portal contradiction and the payments-tab "שולם" on a partial
  // payment. Same rule as buildAccountsBlock (v2.12.0): one definition, many
  // call sites. If a new figure is needed by a screen, ADD IT HERE — do not
  // recompute it in the page.
  if (d.tenants) {
    const mkNow = getMonthKey(d.config || {});
    const emNow = getEffectiveMonth(d.config || {});
    d.tenants = d.tenants.map(t => {
      const tid  = String(t.id);
      const hist = (d.paymentHistory || {})[tid] || [];
      const live = t.customAmount || (d.config && d.config.amount) || 300;
      // ⏸ v2.14.31 — suspended tenant: the ACTIVE month is exempt (expected=0,
      // no shortfall) — handled inside splitCurrentMonthDebt (v2.14.54). Prior
      // debt (openingDebt/history) is still surfaced via totalDebt/priorDebt
      // (design 3A). A suspended main account does not affect its extra
      // accounts (design 2C — those carry their own flag).
      // Per-month balance map for every month present in sentLog (main account).
      const monthBalances = {};
      Object.keys(d.sentLog || {}).forEach(key => {
        if (key.includes('__acc__')) return;
        const sep = key.lastIndexOf('_');
        if (sep < 0 || String(key.slice(0, sep)) !== tid) return;
        const heb = key.slice(sep + 1);
        const idx = HEBREW_MONTHS.indexOf(heb);
        if (idx < 0) return; // legacy/ISO key — untouched
        const mKey = sentLogMonthKey(heb, d.sentLog[key], mkNow, hist);   // v2.14.125
        monthBalances[heb] = calcMonthBalance(d.sentLog[key], getExpectedAmount(hist, mKey, live));
      });
      // v2.14.54 — the active-month split (emBal / totalNow / priorDebt) now lives in
      // ONE helper, splitCurrentMonthDebt(), shared with every reminder send path
      // (send-one / send-all / AutoSend). Behaviour here is byte-for-byte the same
      // as the previous inline code; see the helper for the full rationale.
      const _split = splitCurrentMonthDebt(d, t, mkNow, emNow, monthBalances);
      const emBal = _split.emBal;
      const totalNow = _split.totalDebt;
      return {
        ...t,
        creditBalance: _split.credit,
        totalDebt:     totalNow,
        priorDebt:     _split.priorDebt, // accrued debt BEFORE the active month
        // 💳 v2.14.57 — credit-aware "owed right now" (design A). Screens use
        // these instead of shortfall + priorDebt so a credit is netted everywhere.
        owedNow:       _split.owedNow,
        owedCurrent:   _split.owedCurrent,   // part of owedNow that is THIS month
        owedPrior:     _split.owedPrior,     // part of owedNow carried from before
        creditApplied: _split.creditApplied, // credit that reduced this month's bill
        creditLeft:    _split.creditLeft,    // credit still standing after that
        effectiveAmount: live,        // resolved customAmount || config.amount || 300
        monthBalances,                // { hebMonth: {status, paidAmount, expected, shortfall, credit} }
        currentBalance: emBal,        // balance for the ACTIVE month (em)
        // 💬 v2.14.36 — AUTHORITATIVE "still owes a reminder this month?" flag.
        // Computed by the SAME function the cron/auto path uses (autoSendShouldRemind),
        // so the "שלח רק לחייבים" button consumes this instead of re-deriving the
        // decision from sentLog in the browser (CONSUME, DO NOT COMPUTE). This makes
        // the button honour credit-in-advance / suspended / paid-in-full exactly like
        // the automatic send. NOTE: "שלח לכולם" is deliberately NOT gated by this.
        shouldRemind:  autoSendShouldRemind(d, t, mkNow),
        // v2.14.79 (1ו) — ONLY for a member with extra accounts (a building without
        // extras gets a byte-identical payload): remindAcc = definition ids still owed
        // THIS month (ז5-A selector), accOwedNow = what {חשבונות} would show (ז4-A).
        ...(((t.extraAccounts || []).length) ? {
          remindAcc:  remindAccountIds(d, t, mkNow, emNow),
          accOwedNow: buildAccountsBlock(d, t, emNow).total
        } : {}),
        // v2.14.85 (1ו2) — ONLY for a member with a payer message (absent otherwise):
        // shouldRemind = any of his messages would go; mainShouldRemind = the main one;
        // accOwedNow = what the MAIN message's {חשבונות} shows (ל4); payerSplit = the
        // payer messages (phone, name, definition ids, total, own decision).
        ...(((t.extraAccounts || []).length) ? (() => {
          try {
            const spD = memberMessageSplit(d, t);
            if (!spD.routed) return {};
            // mainTmpl '' → no text is built for the main message (and no portal link is ever
            // created by the 2.5s poll); only the decisions and the payer totals are used here.
            const msgsD = planMemberMessages(d, t, { tenantDataId: req.user.tenantId, month: emNow, mk: mkNow, amount: live,
              mainTmpl: '', payerTmpl: (d.config || {}).payerTemplate });
            // v2.14.97 — sendAllMain: does "📱 שלח" / "WA לכולם" (scope 'all') send the main message?
            return { shouldRemind: msgsD.some(m => m.shouldRemind), mainShouldRemind: msgsD[0].shouldRemind,
              sendAllMain: pickMemberMessages(msgsD, 'all').some(m => m.kind === 'main'),
              accOwedNow: buildAccountsBlock(d, spD.mainTenant, emNow).total, payerSplit: payerSplitView(msgsD) };
          } catch (e) { console.error('[data] payerSplit', e.message); return {}; }
        })() : {})
      };
    });
    // v2.14.79 (1ו, ז4-A) — template vs extra accounts (absent when no member has one).
    try {
      const gap = reminderAccountsGap(d);
      if (gap) d.reminderAccountsGap = gap;
    } catch (e) { console.error('[data] reminderAccountsGap', e.message); }
  }
  // v2.14.67 — saved collection reports are large and only the trends screen needs
  // them (own routes); keep them out of the 2.5s poll. The backup download asks ?full=1.
  if (req.query.full !== '1' && Array.isArray(d.collectionReports)) {
    d.collectionReportsCount = d.collectionReports.length;
    delete d.collectionReports;
  }
  res.json(d);
});

// ── עדכון sentLog key בודד — ללא סנכרון paymentHistory ──────────────
// להשתמש בזה במקום POST /api/data כשרוצים רק לעדכן/למחוק key ספציפי
// (markPaid, markUnpaid, resetSent, sendOne — לא bank import)
// ── v2.14.81 (ט3-A) — "🔄 אפס סימוני נשלח": removes ONLY the "sent" marks of the active
// month (main + extra accounts). A PAYMENT mark (manual_paid / bank_import) and every
// paymentHistory record are untouched. (Before: the page deleted EVERY key of the month
// through /sentlog-key — wiping the month's payments, main AND extra-account sentLog.)
function planResetSentMarks(d) {
  const month = getEffectiveMonth((d && d.config) || {});
  const log = (d && d.sentLog) || {};
  const keys = Object.keys(log).filter(k => k.endsWith('_' + month));
  const remove = keys.filter(k => !sentLogIsPayment(log[k]));
  return { ok: true, month, remove, count: remove.length, keptPayments: keys.length - remove.length };
}

// POST /api/reset-sent-marks — dryRun DEFAULT (counts for the confirm); dryRun:false re-plans
// against the stored data and writes sentLog only.
app.post('/api/reset-sent-marks', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const plan = planResetSentMarks(d);
  const out = { ok: true, month: plan.month, count: plan.count, keptPayments: plan.keptPayments };
  if ((req.body || {}).dryRun !== false) return res.json(Object.assign({ dryRun: true }, out));
  if (plan.count) { plan.remove.forEach(k => { delete d.sentLog[k]; }); saveTenantData(req.user.tenantId, { sentLog: d.sentLog }); }
  res.json(Object.assign({ dryRun: false }, out));
});

app.post('/api/sentlog-key', authMiddleware, (req, res) => {
  const { key, value } = req.body; // value=null → מחיקה
  if (!key) return res.json({ ok: false, error: 'חסר key' });
  const d = loadTenantData(req.user.tenantId);
  if (!d.sentLog) d.sentLog = {};
  if (!d.paymentHistory) d.paymentHistory = {};

  // ⚠️ v2.13.14 — this endpoint MUST keep paymentHistory in sync with sentLog.
  // Previously it wrote ONLY sentLog, which caused two bugs:
  //   • markPaid → sentLog set, but no paymentHistory record → the frozen tariff
  //     was never (re)written, so a customAmount changed BEFORE marking paid was
  //     ignored and the OLD amount stuck (Tal: 350 fee, but 230 used).
  //   • markUnpaid → sentLog deleted, but the paid paymentHistory record
  //     survived → closeMonthUnpaid on the 1st resurrected the credit/debt.
  // Resolve the tenant + Hebrew month → monthKey so we can record/clear properly.
  const lastSep = String(key).lastIndexOf('_');
  const tenantId = lastSep >= 0 ? String(key).slice(0, lastSep) : null;
  const hebMonth = lastSep >= 0 ? String(key).slice(lastSep + 1) : null;
  const tenant = tenantId ? (d.tenants || []).find(t => String(t.id) === tenantId) : null;
  // Year-boundary safe (v2.13.23): infer the year relative to the current month.
  // v2.14.125 — un-marking: the year is in the stored value. Marking: the month selector only
  // goes BACK 12 months, so a month later than the active one is last year's.
  const _mkSl = getMonthKey(d.config || {});
  const _oldSl = (d.sentLog || {})[key];
  let monthKey = hebMonth ? hebMonthToMonthKey(hebMonth, _mkSl) : null;
  if (monthKey && (value === null || value === undefined) && _oldSl) monthKey = sentLogMonthKey(hebMonth, _oldSl, _mkSl, d.paymentHistory[tenantId]);
  else if (monthKey && monthKey > _mkSl) monthKey = (parseInt(monthKey, 10) - 1) + monthKey.slice(4);

  if (value === null || value === undefined) {
    delete d.sentLog[key];
    // Keep paymentHistory consistent: drop the matching PAID record so a manual
    // "unmark" cannot be resurrected by closeMonthUnpaid. (Do NOT touch a
    // wa_sent-only record — there was no payment to remove.)
    if (tenantId && monthKey && d.paymentHistory[tenantId]) {
      d.paymentHistory[tenantId] = d.paymentHistory[tenantId].filter(
        r => !(r.month === monthKey && (r.type === 'manual' || r.type === 'bank'))
      );
    }
    saveTenantData(req.user.tenantId, { sentLog: d.sentLog, paymentHistory: d.paymentHistory });
    return res.json({ ok: true });
  }

  // אם כבר קיים manual_paid או bank_import — לא דורסים את ה-sentLog
  const existing = String(d.sentLog[key] || '');
  if (existing.startsWith('manual_paid') || existing.startsWith('bank_import')) {
    return res.json({ ok: true, skipped: true });
  }
  d.sentLog[key] = value;

  // If this write is an actual PAYMENT (manual mark), freeze the CURRENT tariff
  // now — approach A: the amount owed is decided at payment time, not at the
  // time an earlier reminder was sent. recordPayment overwrites any stale record
  // for this month, so a customAmount changed before marking paid takes effect.
  if (String(value).startsWith('manual_paid') && tenant && monthKey) {
    // Column A (v2.13.16): freeze the tariff that was in effect FOR monthKey,
    // not today's customAmount. resolveTariffRate consults personalTariffs ->
    // defaultTariffs -> legacy customAmount. Lazy-seed the tables first.
    const seeded = seedTariffsIfMissing(d);
    const liveAmount = tenant.customAmount || (d.config && d.config.amount) || 300;
    const expected   = paymentRateForMonth(tenant, d.defaultTariffs, monthKey, liveAmount);   // v2.14.70: suspended month → 0
    const amtMatch = String(value).match(/_amount_([\d.]+)/);
    const paidAmount = amtMatch ? parseFloat(amtMatch[1]) : expected;
    recordPayment(d, tenantId, monthKey, 'manual', expected, tenant.name, '', paidAmount);
    const savePayload = { sentLog: d.sentLog, paymentHistory: d.paymentHistory };
    if (seeded) { savePayload.defaultTariffs = d.defaultTariffs; savePayload.tenants = d.tenants; }
    saveTenantData(req.user.tenantId, savePayload);
    return res.json({ ok: true });
  }

  saveTenantData(req.user.tenantId, { sentLog: d.sentLog });
  res.json({ ok: true });
});

// ⚠️⚠️ THE BIG WRITE PATH — the most dangerous route in the file. Read this.
// Full-object save of a building's data from the frontend. Because
// saveTenantData does a TOP-LEVEL merge, whatever the client posts REPLACES
// that key wholesale.
// Responsibilities, in order:
//   1. Plan limit check on `tenants`.
//   2. Column A upkeep: a changed customAmount CLOSES the tenant's open
//      personalTariffs interval and OPENS a new one, so past months keep
//      resolving to their historical rate (the phantom-debt fix). Interval
//      history the client omitted is carried forward.
//   3. sentLog → paymentHistory sync: each new payment key freezes the
//      resolved tariff into paymentHistory.amount and calls recordPayment().
//      The month is derived from the HEBREW MONTH NAME encoded in the key via
//      hebMonthToMonthKey (v2.13.6 fix) — NOT blindly from the current mk.
// ⚠️ sentLog is the source of truth; paymentHistory is derived. Never invert.
// ⚠️ recordPayment() is called here as a SANCTIONED path. Do not add new call
//    sites elsewhere.
// ⚠️ When repairing corrupt data, bypass this route (direct file edit / a
//    dedicated fix endpoint) so the sync logic doesn't re-fire on bad input.
app.post('/api/data', authMiddleware, (req, res) => {
  if (req.body && 'projectMigrations' in req.body) delete req.body.projectMigrations;   // v2.14.87 (P1ב) — server-owned log
  if (req.body && 'monthCloseLog' in req.body) delete req.body.monthCloseLog;           // v2.14.100 — server-owned (written only by the 3 close paths)
  if (req.body && 'monthCloseView' in req.body) delete req.body.monthCloseView;         // v2.14.100 — display-only, built by GET /api/data
  if (req.body && 'lastBankFileAt' in req.body) delete req.body.lastBankFileAt;         // v2.14.104 — server-owned (stamped by bank-file commits)
  if (req.body && 'lastBankFile' in req.body) delete req.body.lastBankFile;             // v2.14.104 — display-only, built by GET /api/data
  if (req.body && 'projectLedgers' in req.body) delete req.body.projectLedgers;         // v2.14.109 — server-owned (POST /api/project-ledger only)
  if (req.body && 'waGroups' in req.body) delete req.body.waGroups;                     // v2.14.118 — server-owned (POST /api/wa/groups only)
  if (req.body && (hasUnsafeId(req.body.tenants) || hasUnsafeId(req.body.reports) || hasUnsafeId(req.body.blMessages))) return res.status(400).json({ ok: false, error: 'מזהה לא תקין בנתונים' });   // v2.14.119
  // v2.14.88 (P2) — the project part of combined transfers (manual import / manual mark).
  // Never persisted; checked and written inside the sentLog sync below (same save).
  // (kept on `req`, not in a local: the sync block below is also run standalone by the tests)
  req._projAllocs = (req.body && Array.isArray(req.body.projectAllocations) && req.body.projectAllocations.length) ? req.body.projectAllocations : null;
  if (req.body && 'projectAllocations' in req.body) delete req.body.projectAllocations;
  if (req._projAllocs && !req.body.sentLog) return res.status(400).json({ ok: false, error: 'פיצול פרויקט: חסר sentLog' });
  // v2.14.128 — a save may not create two members with one id. limitError = the key that every page
  // version already shows (and then reloads). A full backup restore carries paymentHistory → not blocked.
  if (Array.isArray(req.body.tenants) && !req.body.paymentHistory) {
    const _prevD = loadTenantData(req.user.tenantId);
    if (newDuplicateIds(_prevD.tenants, req.body.tenants).length) return res.json({ ok: false, limitError: true, error: 'השמירה נעצרה: שני ' + getLabels(_prevD.config || {}).persons + ' קיבלו אותו מזהה. רעננו את הדף (Ctrl+Shift+R) ונסו שוב.' });
  }
  // בדוק מגבלת דיירים אם יש עדכון של רשימת דיירים
  if (req.body.tenants) {
    const users = loadUsers();
    const user  = users.find(u => u.tenantId === req.user.tenantId);
    if (user) {
      const maxT = getPlanMaxTenants(user);
      const planName = user.plan.charAt(0).toUpperCase() + user.plan.slice(1);
      if (req.body.tenants.length > maxT) {
        return res.json({ ok: false, limitError: true, error: `הגעת למגבלת ${maxT} ${getLabels(loadTenantData(req.user.tenantId).config || {}).persons} בתוכנית ${planName} — צור קשר לשדרוג`, max: maxT });
      }
    }
    // ── v2.14.69: suspension periods (tenant + each extra account) ──────
    try {
      const prevD = loadTenantData(req.user.tenantId);
      const mkS = getMonthKey(prevD.config || {});
      const prevById = new Map((prevD.tenants || []).map(x => [String(x.id), x]));
      req.body.tenants.forEach(nt => {
        const pt = prevById.get(String(nt && nt.id));
        normalizeSuspensionPeriods(pt, nt, mkS);
        (nt && Array.isArray(nt.extraAccounts) ? nt.extraAccounts : []).forEach(na => {
          const pa = pt && Array.isArray(pt.extraAccounts) ? pt.extraAccounts.find(x => x.id === na.id) : null;
          normalizeSuspensionPeriods(pa, na, mkS);
        });
      });
    } catch (e) { console.error('[suspension periods]', e.message); }
    // ── v2.14.74 (1א): extra-account DEFINITIONS on the big write path ──────
    // (a) a posted EXISTING member without an extraAccounts field keeps the stored ones
    //     (a page that just added a member and hasn't reloaded must not wipe accounts the
    //     server attached); (b) a NEW member gets every "חובה לכל החברים" account.
    //     Buildings without extra accounts: nothing to carry, nothing to add → unchanged.
    try {
      const prevX = loadTenantData(req.user.tenantId);
      const mkX = getMonthKey(prevX.config || {});
      const tplsX = prevX.accountTemplates || [];
      const prevByIdX = new Map((prevX.tenants || []).map(x => [String(x.id), x]));
      req.body.tenants.forEach(nt => {
        if (!nt || typeof nt !== 'object') return;
        const pt = prevByIdX.get(String(nt.id));
        if (pt) { if (nt.extraAccounts === undefined && Array.isArray(pt.extraAccounts)) nt.extraAccounts = pt.extraAccounts; return; }
        if (tplsX.some(t => t && t.requiredForAll === true)) applyRequiredAccounts(tplsX, nt, mkX);
      });
    } catch (e) { console.error('[required accounts]', e.message); }
    // ── Column A (v2.13.16): maintain personalTariffs on fee change ──────
    // The tenants tab edits a scalar customAmount. Per the locked model, a fee
    // change must CLOSE the tenant's open personalTariffs interval and OPEN a new
    // one (past months keep resolving to their historical rate). We diff each
    // posted tenant against the stored one; on a customAmount change we close/open.
    // Carry forward existing personalTariffs the client didn't send (the tenants
    // tab doesn't know about the interval array yet — checkpoint 2 adds the UI).
    try {
      const prev = loadTenantData(req.user.tenantId);
      const prevById = {};
      (prev.tenants || []).forEach(t => { prevById[String(t.id)] = t; });
      const dfltRateNow = pickRateFromIntervals(prev.defaultTariffs, '2999-12');
      const today = ilDay();   // v2.14.127
      req.body.tenants.forEach(t => {
        const before = prevById[String(t.id)];
        // Preserve any interval history the client omitted.
        if (before && Array.isArray(before.personalTariffs) && !Array.isArray(t.personalTariffs)) {
          t.personalTariffs = before.personalTariffs;
        }
        const newAmt = (t.customAmount == null || t.customAmount === '') ? null : parseFloat(t.customAmount);
        const oldAmt = before && before.customAmount != null && before.customAmount !== '' ? parseFloat(before.customAmount) : null;
        if (!before) {
          // NEW tenant: open a personal interval only if the fee differs from the
          // building default (matches seed logic; keeps tenants-on-default clean).
          // ⚠️ v2.14.9 — open the interval from 2000-01-01, NOT `today`. A newly
          // created tenant's customAmount is their fee FROM THE START, not "as of
          // the day the record was created". If it opened at `today`, importing a
          // bank payment for a PAST month (May/June) would find no personal rate
          // for that month, fall through to the building default, freeze the WRONG
          // expected amount into paymentHistory, and month-close would then accrue
          // a phantom shortfall (the "₪288 bug"). seedTariffsIfMissing already uses
          // 2000-01-01 for exactly this reason; this create path must match it.
          // (Existing-tenant fee CHANGES below still use `today` — a change applies
          // forward only, preserving historical months. Different case, different rule.)
          if (newAmt != null && dfltRateNow != null && newAmt !== dfltRateNow) {
            t.personalTariffs = closeAndOpenInterval([], newAmt, '2000-01-01');
          }
        } else if (newAmt !== oldAmt) {
          if (newAmt == null) {
            // Fee cleared -> revert to building default from today forward: close the
            // open personal interval, don't open a new one.
            const arr = Array.isArray(t.personalTariffs) ? t.personalTariffs.slice() : [];
            const open = arr.find(iv => iv.endDate == null || iv.endDate === '');
            if (open) open.endDate = today;
            // v2.13.28 — drop zero-life intervals (opened AND closed on the same
            // day / in the same month). Tal set 350 and reverted the next day;
            // the corpse stayed in the array and won resolution for all of July.
            // monthInInterval now also ignores these at read time, but pruning
            // here keeps the stored history honest for the tariff modal.
            t.personalTariffs = arr.filter(iv =>
              !(iv.endDate && String(iv.startDate).slice(0, 7) === String(iv.endDate).slice(0, 7))
            );
          } else {
            t.personalTariffs = closeAndOpenInterval(t.personalTariffs, newAmt, today);
          }
        }
      });
    } catch (e) { console.error('[tariff-maint]', e.message); }
  }
  // ── Column A (v2.13.16): building-default tariff maintenance ─────────
  // When the building fee (config.amount) changes, close the open defaultTariffs
  // interval and open a new one — so past months keep their historical default.
  // Tenants with an active personalTariffs override are unaffected (resolution
  // checks personal first). This is the "מעלים דמי ועד לכולם" behaviour.
  if (req.body.config && req.body.config.amount != null) {
    try {
      const prevCfg = loadTenantData(req.user.tenantId);
      const oldAmt = prevCfg.config && prevCfg.config.amount != null ? parseFloat(prevCfg.config.amount) : null;
      const newAmt = parseFloat(req.body.config.amount);
      let dt = Array.isArray(prevCfg.defaultTariffs) ? prevCfg.defaultTariffs.slice() : null;
      if (!dt || !dt.length) {
        // First time: seed one open interval at the NEW amount (no history to preserve).
        dt = [{ rate: newAmt, startDate: '2000-01-01', endDate: null }];
      } else if (oldAmt == null || newAmt !== oldAmt) {
        dt = closeAndOpenInterval(dt, newAmt, ilDay());   // v2.14.127
      }
      if (req.body.defaultTariffs == null) req.body.defaultTariffs = dt;
    } catch (e) { console.error('[default-tariff-maint]', e.message); }
  }
  // v2.14.53 — manual bank import commit: snapshot the pre-import state so the
  // import can be undone. Read fresh from disk BEFORE the paymentHistory sync.
  const _undoPrev = req.body.bankImportCommit ? loadTenantData(req.user.tenantId) : null;
  const _undoMonth = req.body.bankMonthOverride || null;
  // v2.14.104 — a manual bank-file commit stamps "last file analyzed" (portal + payments tab)
  if (req.body.bankImportCommit) req.body.lastBankFileAt = bankFileStamp('manual', _undoMonth);
  delete req.body.bankImportCommit; // never persisted
  // If sentLog is being updated, sync manual/bank payments to paymentHistory
  if (req.body.sentLog) {
    const current = loadTenantData(req.user.tenantId);
    const config  = current.config || {};
    if (req._projAllocs) {   // v2.14.88 (P2) — refuse the WHOLE save if a split no longer fits
      const _pv = validateProjectAllocations(current, req.body.sentLog, req._projAllocs);
      if (!_pv.ok) return res.status(400).json({ ok: false, error: _pv.error });
    }
    // v2.14.126 — a page opened before the month changed still posts last year's keys; they are
    // in the archive already, and the sync below must not file them as this year's payments.
    { const _mkA = getMonthKey({}), _mkB = getMonthKey(config);
      sentLogStaleKeys(req.body.sentLog, current.paymentHistory, crMonthAdd(_mkB > _mkA ? _mkB : _mkA, -11)).forEach(x => { delete req.body.sentLog[x.key]; }); }
    // Column A (v2.13.16): lazy-seed tariff tables so the per-key freeze below
    // can resolve the historical rate for each imported month.
    const seededSync = seedTariffsIfMissing(current);
    // Use bankMonthOverride if provided (from bank import month selector), else current month
    const mk = req.body.bankMonthOverride || getMonthKey(config);
    const tenants = current.tenants || [];
    if (!current.paymentHistory) current.paymentHistory = {};
    // ⭐ v2.14.70 — FIX (נווה ים 3.10, bug 1): the page posts its WHOLE sentLog on every
    // manual bank import. This loop used to call recordPayment for EVERY payment key in
    // it, and recordPayment REPLACES the month record — so each manual import rewrote
    // the records of months that were ALREADY CLOSED, wiping the creditBanked /
    // shortfallBanked / debtOffset stamps month-close had put there. The live derivation
    // then counted the closed month's surplus a SECOND time (בן: 1,200 → 950 instead of
    // 1,050; אור, אטיאס, אדרי the same; a closed partial would double the debt).
    // Rule: a key whose month already has a PAID record is synced only when its value
    // CHANGED, and NEVER when that month is closed (a closed month changes only through
    // the closed-month approval flow). recordPayment itself is untouched (protected).
    const _syncPrevSent = current.sentLog || {};
    const _syncClosed = new Set(Array.isArray(current.closedMonths) ? current.closedMonths : []);
    // ⚠️ Record each payment against the month named IN ITS OWN sentLog key,
    // NOT against `mk` (current month / bankMonthOverride). The old code used `mk`
    // for every entry, so a stray old bank_import value present anywhere in the
    // posted sentLog would be re-recorded as paid:true for the CURRENT month —
    // this is exactly what wrote the bogus June record for tenant "תמי" (see SKILL
    // "sentLog/paymentHistory divergence"). The sentLog key is `tenantId_<hebMonth>`.
    // Year is inferred relative to `mk` via hebMonthToMonthKey — YEAR-BOUNDARY
    // SAFE (v2.13.23): a December file imported in January is correctly dated to
    // the previous year, not the next. (Superseded the old blind "year-from-mk".)
    Object.entries(req.body.sentLog).forEach(([key, val]) => {
      if (!val) return;
      if (key.includes('__acc__')) return; // extra accounts handled by the dedicated import path
      // Derive tenantId + month from the key end (month name has no '_', so split from the last '_').
      const lastSep = key.lastIndexOf('_');
      if (lastSep < 0) return;
      const tenantId = key.slice(0, lastSep);
      const hebMonth = key.slice(lastSep + 1);
      // v2.14.125 — a value that did NOT change in this save keeps the year it was written in;
      // in January the old rule filed April–July of last year as paid months of THIS year.
      const keyMonthKey = (String(_syncPrevSent[key] || '') === String(val))
        ? sentLogMonthKey(hebMonth, val, mk, current.paymentHistory[tenantId])
        : hebMonthToMonthKey(hebMonth, mk);
      if (!keyMonthKey) return; // unexpected key (e.g. legacy ISO key like _2026-04) — leave untouched
      const tenant = tenants.find(t => String(t.id) === tenantId);
      if (!tenant) return;
      const _rec = (current.paymentHistory[tenantId] || []).find(r => r.month === keyMonthKey && r.type !== 'wa_sent');
      if (_rec && _rec.paid) {
        if (_syncClosed.has(keyMonthKey)) return;                        // closed month → frozen
        if (String(_syncPrevSent[key] || '') === String(val)) return;    // unchanged → keep the record as is
      }
      // Column A: freeze the tariff in effect FOR keyMonthKey (the key's own
      // month), NOT the live customAmount. This is the retroactive-import fix —
      // importing an old-month file no longer stamps today's rate onto it.
      const legacyFallback = tenant.customAmount || (config.amount || 300);
      const amount = paymentRateForMonth(tenant, current.defaultTariffs, keyMonthKey, legacyFallback);   // v2.14.70: suspended month → 0
      let type = null;
      let payerName = '';
      let paidAmount = null;
      if (String(val).startsWith('manual_paid')) {
        type = 'manual';
        // Extract paidAmount stored as: manual_paid_TIMESTAMP_amount_XXX
        const amtMatch = String(val).match(/_amount_([\d.]+)/);
        if (amtMatch) paidAmount = parseFloat(amtMatch[1]);
      } else if (String(val).startsWith('bank_import')) {
        type = 'bank';
        // Extract payer name stored as: bank_import_..._amount_payer_NAME
        const payerMatch = String(val).match(/_payer_(.+)$/);
        if (payerMatch) payerName = payerMatch[1];
        // Extract paid amount: bank_import_TIMESTAMP_AMOUNT_payer_...
        const bankAmtMatch = String(val).match(/bank_import_[^_]+_([\d.]+)_/);
        if (bankAmtMatch) paidAmount = parseFloat(bankAmtMatch[1]);
      }
      if (type) recordPayment(current, tenantId, keyMonthKey, type, amount, tenant.name, payerName, paidAmount);
    });
    if (req._projAllocs) {   // v2.14.88 (P2) — project part: account sentLog + history, in this save
      const _pw = writeProjectAllocations(current, req._projAllocs);
      Object.assign(req.body.sentLog, _pw.sentLog);
    }
    req.body.paymentHistory = current.paymentHistory;
    // Column A: persist lazily-seeded tariff tables (only if the caller didn't
    // already send them and seeding actually happened).
    if (seededSync) {
      if (req.body.defaultTariffs == null) req.body.defaultTariffs = current.defaultTariffs;
      if (req.body.tenants == null) req.body.tenants = current.tenants;
    }
    delete req.body.bankMonthOverride; // don't save this field to tenant data
  }
  if (_undoPrev) {
    try {
      const rec = buildImportUndo(_undoPrev, req.body, { source: 'manual', month: _undoMonth });
      if (rec) req.body.lastImportUndo = rec;   // null → keep the previous record
    } catch (e) { console.error('[undo-snapshot manual]', e.message); } // never block a save
  }
  const merged = saveTenantData(req.user.tenantId, req.body);
  res.json({ ok: true, effectiveMonth: getEffectiveMonth(merged.config), data: merged });
});

// ── POST /api/repair-tariffs — re-freeze stale paymentHistory.amount ────
// v2.13.28 — REPAIR PATH for the zero-life-interval bug (Tal's phantom ₪120).
//
// Why this endpoint has to exist: the v2.13.28 resolver fix corrects every
// FUTURE freeze, but the wrong number was already written into
// paymentHistory[tid][].amount. getExpectedAmount deliberately trusts that
// stored value and never re-resolves (the v2.13.16 contract), and the
// sentLog-sync loop in POST /api/data only runs when the caller posts a
// `sentLog` — editing a tenant or reverting a tariff posts `{tenants}` only.
// So nothing self-heals: the stale amount is permanent until re-frozen here.
//
// What it does: for every main-account payment record, recompute the expected
// tariff for that record's OWN month with the corrected resolver, and rewrite
// `amount` if it differs. It NEVER touches `paidAmount` (what the tenant
// actually transferred), `paid`, `type`, `date`, `sentLog`, or `openingDebt`.
// Only the expected-charge column is repaired, so the debt recomputes correctly.
app.post('/api/repair-tariffs', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const config = d.config || {};
  const mkNow = getMonthKey(config);
  const dryRun = !!(req.body && req.body.dryRun);
  const changes = [];

  seedTariffsIfMissing(d);

  for (const tenant of (d.tenants || [])) {
    const tid = String(tenant.id);
    const hist = (d.paymentHistory || {})[tid];
    if (!Array.isArray(hist)) continue;
    const legacyFallback = tenant.customAmount || config.amount || 300;
    for (const rec of hist) {
      if (!rec || rec.type === 'wa_sent') continue;      // reminders carry no charge
      if (!rec.month) continue;
      if (crSuspendedIn(tenant, rec.month)) continue;    // v2.14.70: a suspended month is frozen at 0 on purpose
      const correct = resolveTariffRate(tenant, d.defaultTariffs, rec.month, legacyFallback);
      const stored  = parseFloat(rec.amount);
      if (isNaN(correct) || correct <= 0) continue;      // never write a silent 0
      if (!isNaN(stored) && Math.abs(stored - correct) < 0.005) continue; // already right
      changes.push({
        tenant: tenant.name || tid, tenantId: tid, month: rec.month,
        from: isNaN(stored) ? null : stored, to: correct,
        paidAmount: rec.paidAmount != null ? parseFloat(rec.paidAmount) : null
      });
      if (!dryRun) rec.amount = correct;
    }
  }

  if (!dryRun && changes.length) {
    saveTenantData(req.user.tenantId, { paymentHistory: d.paymentHistory, tenants: d.tenants, defaultTariffs: d.defaultTariffs });
  }
  console.log(`[repair-tariffs] tenant=${req.user.tenantId} dryRun=${dryRun} fixed=${changes.length}`);
  res.json({ ok: true, dryRun, count: changes.length, changes, monthNow: mkNow });
});

// ====================================================================
// v2.14.53 — UNDO LAST BANK IMPORT (both paths: manual UI + BankSync agent)
// Design locked with Tal 2026-09-25: 1B (both paths), 2A (blocked once a month
// was closed after the import), 3A (last import only, one level), conflicts = A
// (if anything the import wrote was changed afterwards → BLOCK, list who).
//
// buildImportUndo(prev, patch, meta) — called right BEFORE an import's save.
//   Diffs the pre-import state against the save patch and records, per touched
//   key, the value BEFORE and AFTER (sentLog + paymentHistory, main AND __acc__
//   keys alike — main == extra), the fingerprints added/dropped, the pending
//   queues, the previous lastBankSyncImport receipt, and the closed-month lists
//   at import time. Returns null when the import changed nothing money-related,
//   so an idle agent run can never overwrite a real undo record.
// planImportUndo(d) — pure. Validates the record against the CURRENT state and
//   returns { ok, patch, summary } or { ok:false, reason, ... }. Never writes.
//   Reasons: 'none' | 'closed' (a month closed after import) | 'changed'
//   (a touched key no longer equals what the import wrote).
// Debt-core untouched: openingDebt is never read or written here.
// ====================================================================
// paymentHistory records carry `date` = the day recordPayment last ran, and the
// manual path re-runs recordPayment for EVERY sentLog entry on each save — so an
// unrelated tenant's record gets re-dated with no real change. Money identity
// therefore ignores `date` (otherwise every earlier payer would look "touched").
// ── v2.14.104 — "last bank file analyzed" (DISPLAY ONLY, never read for money) ──
// d.lastBankFileAt = {at, source:'agent'|'manual', month, accountLabel?} is server-owned:
// written by every bank-file commit (manual main import via POST /api/data
// bankImportCommit, BankSync agent /api/import-bank, account files manual + agent via
// runAccountBankImport), restored by the import undo, cleared by 🧹 / 🧨, stripped from
// POST /api/data bodies. lastBankFileView(d) = the NEWEST of lastBankFileAt, the agent
// receipt lastBankSyncImport and the undo record lastImportUndo (so a building whose
// last manual import predates v2.14.104 still shows it). Before v2.14.104 the portal
// read lastBankSyncImport only → an agent-paused building showed a months-old date.
function bankFileStamp(source, month, accountLabel) {
  const o = { at: new Date().toISOString(), source: source === 'agent' ? 'agent' : 'manual', month: month || null };
  if (accountLabel) o.accountLabel = String(accountLabel);
  return o;
}
function lastBankFileView(d) {
  if (!d) return null;
  const src = s => (s === 'agent' ? 'agent' : 'manual');
  const cands = [];
  const f = d.lastBankFileAt;
  if (f && f.at) cands.push({ timestamp: f.at, source: src(f.source), month: f.month || null, accountLabel: f.accountLabel || null });
  const a = d.lastBankSyncImport;
  if (a && a.timestamp) cands.push({ timestamp: a.timestamp, source: 'agent', month: a.month || null, accountLabel: a.accountLabel || null });
  const u = d.lastImportUndo;
  if (u && u.timestamp) cands.push({ timestamp: u.timestamp, source: src(u.source), month: u.month || null, accountLabel: u.accountLabel || null });
  let best = null, bestT = -Infinity;
  for (const x of cands) { const t = Date.parse(x.timestamp); if (isFinite(t) && t > bestT) { best = x; bestT = t; } }
  return best;
}

function phMoneyView(arr) {
  if (!Array.isArray(arr)) return arr === undefined ? null : arr;
  return arr.map(r => { if (!r || typeof r !== 'object') return r; const c = Object.assign({}, r); delete c.date; return c; });
}

function buildImportUndo(prev, patch, meta) {
  const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
  const clone = v => (v === undefined || v === null) ? null : JSON.parse(JSON.stringify(v));
  const rec = {
    id: String(Date.now()),
    timestamp: new Date().toISOString(),
    source: (meta && meta.source) || 'manual',
    month: (meta && meta.month) || null,
    sentLogBefore: {}, sentLogAfter: {},
    phBefore: {}, phAfter: {},
    fingerprintsAdded: [], fingerprintsDropped: [],
    queues: {},
    closedMonthsAt: Array.isArray(prev.closedMonths) ? prev.closedMonths.slice() : [],
    closedMonthsExtraAt: Array.isArray(prev.closedMonthsExtra) ? prev.closedMonthsExtra.slice() : []
  };
  let changed = false;
  if (patch.sentLog) {
    const pS = prev.sentLog || {}, nS = patch.sentLog;
    for (const k of new Set([...Object.keys(pS), ...Object.keys(nS)])) {
      if (!same(pS[k], nS[k])) { rec.sentLogBefore[k] = clone(pS[k]); rec.sentLogAfter[k] = clone(nS[k]); changed = true; }
    }
  }
  if (patch.paymentHistory) {
    const pP = prev.paymentHistory || {}, nP = patch.paymentHistory;
    for (const k of new Set([...Object.keys(pP), ...Object.keys(nP)])) {
      if (!same(phMoneyView(pP[k]), phMoneyView(nP[k]))) { rec.phBefore[k] = clone(pP[k]); rec.phAfter[k] = clone(nP[k]); changed = true; }
    }
  }
  if (Array.isArray(patch.importedBankFingerprints)) {
    const before = Array.isArray(prev.importedBankFingerprints) ? prev.importedBankFingerprints : [];
    const bSet = new Set(before), aSet = new Set(patch.importedBankFingerprints);
    rec.fingerprintsAdded   = patch.importedBankFingerprints.filter(f => !bSet.has(f));
    rec.fingerprintsDropped = before.filter(f => !aSet.has(f));
    if (rec.fingerprintsAdded.length || rec.fingerprintsDropped.length) changed = true;
  }
  // v2.14.78 (1ה, ו2-B) — the per-account fingerprint store. Present only in an account
  // import's patch → main imports produce exactly the record they produced before.
  if (patch.importedBankFingerprintsAcc && typeof patch.importedBankFingerprintsAcc === 'object') {
    const pA = prev.importedBankFingerprintsAcc || {}, nA = patch.importedBankFingerprintsAcc;
    for (const id of new Set([...Object.keys(pA), ...Object.keys(nA)])) {
      const b = Array.isArray(pA[id]) ? pA[id] : [], a = Array.isArray(nA[id]) ? nA[id] : [];
      const bS = new Set(b), aS = new Set(a);
      const add = a.filter(f => !bS.has(f)), drop = b.filter(f => !aS.has(f));
      if (add.length || drop.length) {
        (rec.fpAccAdded = rec.fpAccAdded || {})[id] = add;
        (rec.fpAccDropped = rec.fpAccDropped || {})[id] = drop;
        changed = true;
      }
    }
  }
  for (const q of ['pendingClosedMonthPayments', 'pendingAmbiguousMatches']) {
    if (patch[q] !== undefined && !same(prev[q], patch[q])) {
      rec.queues[q] = { before: clone(prev[q]), after: clone(patch[q]) };
      changed = true;
    }
  }
  if (!changed) return null;
  if (patch.lastBankSyncImport !== undefined) rec.lastBankSyncImportBefore = clone(prev.lastBankSyncImport);
  if (patch.lastBankFileAt !== undefined) rec.lastBankFileAtBefore = clone(prev.lastBankFileAt);   // v2.14.104
  // Tenants the import touched (for the UI summary) — key prefix before the
  // first '__acc__' / last '_<hebMonth>' (sentLog) or the whole key (history).
  const ids = new Set();
  Object.keys(rec.sentLogAfter).forEach(k => { const b = k.split('__acc__')[0]; ids.add(b.includes('_') && !k.includes('__acc__') ? b.slice(0, b.lastIndexOf('_')) : b); });
  Object.keys(rec.phAfter).forEach(k => ids.add(k.split('__acc__')[0]));
  rec.tenantIds = Array.from(ids);
  return rec;
}

function planImportUndo(d) {
  const u = d && d.lastImportUndo;
  if (!u) return { ok: false, reason: 'none' };
  const same = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
  const nameOf = id => ((d.tenants || []).find(t => String(t.id) === String(id)) || {}).name || String(id);
  // 2A — a month closed AFTER the import already baked it into openingDebt.
  const atM = new Set(u.closedMonthsAt || []), atE = new Set(u.closedMonthsExtraAt || []);
  const newlyClosed = (d.closedMonths || []).filter(m => !atM.has(m))
    .concat((d.closedMonthsExtra || []).filter(m => !atE.has(m)));
  if (newlyClosed.length) return { ok: false, reason: 'closed', months: Array.from(new Set(newlyClosed)).sort() };
  // Conflicts (A) — every key the import wrote must still hold exactly what it wrote.
  const conflictIds = new Set();
  const sl = d.sentLog || {}, ph = d.paymentHistory || {};
  for (const k of Object.keys(u.sentLogAfter || {})) {
    if (!same(sl[k], u.sentLogAfter[k])) conflictIds.add(k.includes('__acc__') ? k.split('__acc__')[0] : k.slice(0, k.lastIndexOf('_')));
  }
  for (const k of Object.keys(u.phAfter || {})) {
    if (!same(phMoneyView(ph[k]), phMoneyView(u.phAfter[k]))) conflictIds.add(k.split('__acc__')[0]);
  }
  let queueConflict = false;
  for (const q of Object.keys(u.queues || {})) {
    if (!same(d[q], u.queues[q].after)) queueConflict = true;
  }
  if (conflictIds.size || queueConflict) {
    return { ok: false, reason: 'changed', names: Array.from(conflictIds).map(nameOf), queueConflict };
  }
  // Build the restore patch.
  const sentLog = Object.assign({}, sl);
  for (const [k, v] of Object.entries(u.sentLogBefore || {})) { if (v === null) delete sentLog[k]; else sentLog[k] = v; }
  const paymentHistory = Object.assign({}, ph);
  for (const [k, v] of Object.entries(u.phBefore || {})) { if (v === null) delete paymentHistory[k]; else paymentHistory[k] = v; }
  const added = new Set(u.fingerprintsAdded || []);
  const fps = (u.fingerprintsDropped || []).concat((d.importedBankFingerprints || []).filter(f => !added.has(f)));
  const patch = { sentLog, paymentHistory, importedBankFingerprints: fps, lastImportUndo: null };
  if (u.fpAccAdded || u.fpAccDropped) {   // v2.14.78 (1ה) — the account's own fingerprints
    const cur = (d.importedBankFingerprintsAcc && typeof d.importedBankFingerprintsAcc === 'object') ? d.importedBankFingerprintsAcc : {};
    const outA = Object.assign({}, cur);
    for (const id of new Set([...Object.keys(u.fpAccAdded || {}), ...Object.keys(u.fpAccDropped || {})])) {
      const addS = new Set((u.fpAccAdded || {})[id] || []);
      outA[id] = ((u.fpAccDropped || {})[id] || []).concat((Array.isArray(cur[id]) ? cur[id] : []).filter(f => !addS.has(f)));
    }
    patch.importedBankFingerprintsAcc = outA;
  }
  for (const q of Object.keys(u.queues || {})) patch[q] = u.queues[q].before === null ? [] : u.queues[q].before;
  if (Object.prototype.hasOwnProperty.call(u, 'lastBankSyncImportBefore')) patch.lastBankSyncImport = u.lastBankSyncImportBefore;
  if (Object.prototype.hasOwnProperty.call(u, 'lastBankFileAtBefore')) patch.lastBankFileAt = u.lastBankFileAtBefore;   // v2.14.104
  const summary = {
    timestamp: u.timestamp, source: u.source, month: u.month,
    tenants: (u.tenantIds || []).length,
    names: (u.tenantIds || []).map(nameOf),
    sentLogKeys: Object.keys(u.sentLogAfter || {}).length,
    fingerprints: (u.fingerprintsAdded || []).length + Object.values(u.fpAccAdded || {}).reduce((n, a) => n + a.length, 0),
    accountLabel: u.accountLabel || null
  };
  return { ok: true, patch, summary };
}

// ── POST /api/undo-last-import — v2.14.53 ─────────────────────────────────────
// Reverts ONLY the most recent bank import (manual or agent) of THIS building,
// using the lastImportUndo record written at import time. {dryRun} previews.
// Blocked (nothing written) when: no record / a month was closed after the
// import / something the import wrote was changed afterwards. Backs up first.
app.post('/api/undo-last-import', authMiddleware, (req, res) => {
  const dryRun = !!(req.body && req.body.dryRun);
  const d = loadTenantData(req.user.tenantId);
  const plan = planImportUndo(d);
  if (!plan.ok) {
    console.log(`[undo-last-import] tenant=${req.user.tenantId} BLOCKED reason=${plan.reason}`);
    return res.json(Object.assign({ ok: false, blocked: true }, plan));
  }
  if (dryRun) return res.json({ ok: true, dryRun: true, summary: plan.summary });
  if (backupDenied(req, res)) return;   // v2.14.121
  const backupFile = createBackup('pre-restore');
  saveTenantData(req.user.tenantId, plan.patch);
  console.log(`[undo-last-import] tenant=${req.user.tenantId} DONE. backup=${backupFile ? path.basename(backupFile) : '(failed)'}`, plan.summary);
  res.json({ ok: true, dryRun: false, summary: plan.summary, backupFile: backupFile ? path.basename(backupFile) : null });
});

// ── POST /api/reset-building-payments — clean slate for bank-import data ────
// v2.14.3 — for a NEW building whose imported payment data is all wrong, wipe
// EVERYTHING that came from a bank-file import and start fresh, WITHOUT touching
// tenant settings or building config.
//
// SCOPE — this building ONLY. It reads/writes exactly req.user.tenantId; it has
// no tenant-wide fan-out (unlike /api/fix-payment-history {mode:'all'}, which
// hits every tenant and once wiped a whole building — see OPERATIONAL SAFETY).
//
// DELETES (all "results of import"):
//   • sentLog            — every key, main + __acc__ (extra accounts)
//   • paymentHistory     — every record, main + __acc__
//   • importedBankFingerprints — so the dedup memory starts empty (re-import allowed)
//   • lastBankSyncImport — the import receipt (display only)
//   • closedMonths / closedMonthsExtra — so a fresh manual close accrues again
//
// NEVER TOUCHES (settings, not results): the tenants list, names, phones,
// keywords, customAmount, personalTariffs, extraAccounts definitions, config,
// defaultTariffs, templates, WhatsApp — AND (v2.14.43) openingDebt.
//
// v2.14.43 — openingDebt is NO LONGER zeroed here. Because the on-disk value is a
// mix of the original hand-entry AND accrual from bad imports (not separable after
// closeMonthUnpaid), zeroing it is IRREVERSIBLE — the genuine opening debts are
// gone. That irreversible action moved to the admin-only
// /api/admin/reset-building-full (v2.14.51 — full wipe, per-building, human-gated). A client
// who entered a wrong opening debt fixes it the safe way: edit the tenant, or
// re-import a tenants file with corrected חוב_התחלתי — both surgical & recoverable.
//
// SAFETY: always takes a pre-reset backup first (createBackup('pre-restore')),
// and supports {dryRun:true} to preview the exact counts before writing.
app.post('/api/reset-building-payments', authMiddleware, (req, res) => {
  const dryRun = !!(req.body && req.body.dryRun);
  const d = loadTenantData(req.user.tenantId);

  // Count what WOULD be removed (for the dry-run preview + the real-run receipt).
  const sentLog = d.sentLog || {};
  const paymentHistory = d.paymentHistory || {};
  const sentLogKeys = Object.keys(sentLog);
  const sentLogMain  = sentLogKeys.filter(k => !k.includes('__acc__')).length;
  const sentLogExtra = sentLogKeys.filter(k =>  k.includes('__acc__')).length;
  let phRecordsMain = 0, phRecordsExtra = 0;
  for (const [key, arr] of Object.entries(paymentHistory)) {
    const n = Array.isArray(arr) ? arr.length : 0;
    if (key.includes('__acc__')) phRecordsExtra += n; else phRecordsMain += n;
  }
  const tenants = d.tenants || [];
  const tenantsWithOpeningDebt = tenants.filter(t => (parseFloat(t.openingDebt) || 0) !== 0).length;
  let extraAccountsWithOpeningDebt = 0;
  for (const t of tenants) {
    for (const acc of (t.extraAccounts || [])) {
      if ((parseFloat(acc.openingDebt) || 0) !== 0) extraAccountsWithOpeningDebt++;
    }
  }
  const fingerprints = Array.isArray(d.importedBankFingerprints) ? d.importedBankFingerprints.length : 0;

  const summary = {
    sentLogMain, sentLogExtra,
    paymentHistoryRecordsMain: phRecordsMain, paymentHistoryRecordsExtra: phRecordsExtra,
    tenantsWithOpeningDebt, extraAccountsWithOpeningDebt,
    importedFingerprints: fingerprints,
    hadLastBankSyncImport: !!d.lastBankSyncImport,
    tenantsTotal: tenants.length
  };

  if (dryRun) {
    console.log(`[reset-building-payments] tenant=${req.user.tenantId} DRY RUN`, summary);
    return res.json({ ok: true, dryRun: true, summary });
  }

  // ── Real run — back up FIRST, then wipe. ──────────────────────────
  if (backupDenied(req, res)) return;   // v2.14.121
  const backupFile = createBackup('pre-restore');

  // v2.14.43 — openingDebt is intentionally NOT touched here (moved to the
  // admin-only endpoint, since v2.14.51 /api/admin/reset-building-full). tenants/extraAccounts definitions stay byte-untouched.
  saveTenantData(req.user.tenantId, {
    sentLog: {},
    sentLogArchive: {},   // v2.14.126
    paymentHistory: {},
    importedBankFingerprints: [],
    importedBankFingerprintsAcc: {},   // v2.14.78 (1ה) — per-account dedup memory
    lastBankSyncImport: null,
    lastBankFileAt: null,              // v2.14.104
    // v2.14.8 — a payment reset must also forget which months were "closed",
    // otherwise a stale marker makes a fresh manual close a NO-OP (no accrual)
    // and the building shows ₪0 debt where real debt is due. Reset = "no month
    // has been closed yet", symmetric main + extra.
    closedMonths: [],
    closedMonthsExtra: [],
    monthCloseLog: {},   // v2.14.100 — no month is closed → no close stamps either
    // v2.14.53 — an undo record would point at data that no longer exists.
    lastImportUndo: null
  });

  console.log(`[reset-building-payments] tenant=${req.user.tenantId} DONE. backup=${backupFile ? path.basename(backupFile) : '(failed)'}`, summary);
  res.json({ ok: true, dryRun: false, summary, backupFile: backupFile ? path.basename(backupFile) : null });
});

// ── POST /api/admin/reset-building-full — ADMIN-only FULL wipe, per building ────
// v2.14.51 — REPLACES v2.14.43's /api/admin/reset-building-opening-debt, which
// zeroed ONLY openingDebt. That left sentLog/paymentHistory behind, so after the
// admin "reset" the rows still read "שילם (בנק)" with a credit, and re-importing
// a tenants file NETTED the new חוב_התחלתי against the stale bank payments
// (נווה ים: file 7,200 − leftover 500 credit = 6,700 shown). Verified live
// 2026-09-25: client 🧹 + re-import gave the exact file values → the gap was the
// admin endpoint's scope, not the money math.
//
// Decision (Tal, 2026-09-25): the admin tool is the IRREVERSIBLE "start over" —
// wipe every money RESULT of the building, keep the tenant list + settings, then
// the operator re-imports the tenants file to set the opening balances.
//
// WIPES (main + __acc__ symmetric — main == extra rule):
//   • openingDebt → 0 on every tenant AND every extra account
//   • personalTariffs → removed, then RE-SEEDED from customAmount via the same
//     seedTariffsIfMissing() the lazy path uses (open interval from 2000-01-01)
//   • sentLog, paymentHistory, importedBankFingerprints, lastBankSyncImport
//   • closedMonths / closedMonthsExtra (a fresh close must accrue again)
//   • pendingClosedMonthPayments / pendingAmbiguousMatches (orphans otherwise)
// KEEPS: tenants list (names, phones, keywords, customAmount, suspension,
//   propertyLabel, extraAccounts DEFINITIONS), config, defaultTariffs,
//   templates, bankMapping, WhatsApp, maintenance.
//
// SAFETY: validates tenantId against loadUsers(); createBackup('pre-restore')
// BEFORE writing; {dryRun} returns the exact counts. SCOPE: one tenantId, no fan-out.
// Debt-core untouched — this route only writes a patch through saveTenantData.
app.post('/api/admin/reset-building-full', superAdminMiddleware, (req, res) => {
  const { tenantId, dryRun } = req.body || {};
  const users = loadUsers();
  const validIds = new Set(users.map(u => u.tenantId));
  if (!tenantId || !validIds.has(tenantId)) {
    return res.json({ ok: false, error: 'ציין tenantId תקין' });
  }

  const d = loadTenantData(tenantId);
  const tenants = d.tenants || [];
  const sentLogKeys = Object.keys(d.sentLog || {});
  let phRecordsMain = 0, phRecordsExtra = 0;
  for (const [key, arr] of Object.entries(d.paymentHistory || {})) {
    const n = Array.isArray(arr) ? arr.length : 0;
    if (key.includes('__acc__')) phRecordsExtra += n; else phRecordsMain += n;
  }
  let extraAccountsWithOpeningDebt = 0;
  for (const t of tenants) {
    for (const acc of (t.extraAccounts || [])) {
      if ((parseFloat(acc.openingDebt) || 0) !== 0) extraAccountsWithOpeningDebt++;
    }
  }
  const pendingCount = (Array.isArray(d.pendingClosedMonthPayments) ? d.pendingClosedMonthPayments.length : 0)
                     + (Array.isArray(d.pendingAmbiguousMatches)    ? d.pendingAmbiguousMatches.length    : 0);
  const buildingName = (users.find(u => u.tenantId === tenantId) || {}).buildingName || tenantId;
  const summary = {
    buildingName,
    tenantsTotal: tenants.length,
    tenantsWithOpeningDebt: tenants.filter(t => (parseFloat(t.openingDebt) || 0) !== 0).length,
    extraAccountsWithOpeningDebt,
    tenantsWithPersonalTariffs: tenants.filter(t => Array.isArray(t.personalTariffs) && t.personalTariffs.length).length,
    sentLogMain:  sentLogKeys.filter(k => !k.includes('__acc__')).length,
    sentLogExtra: sentLogKeys.filter(k =>  k.includes('__acc__')).length,
    paymentHistoryRecordsMain: phRecordsMain,
    paymentHistoryRecordsExtra: phRecordsExtra,
    importedFingerprints: Array.isArray(d.importedBankFingerprints) ? d.importedBankFingerprints.length : 0,
    closedMonths: (Array.isArray(d.closedMonths) ? d.closedMonths.length : 0)
                + (Array.isArray(d.closedMonthsExtra) ? d.closedMonthsExtra.length : 0),
    pendingQueued: pendingCount,
    hadLastBankSyncImport: !!d.lastBankSyncImport
  };

  if (dryRun) {
    console.log(`[admin/reset-building-full] tenant=${tenantId} DRY RUN`, summary);
    return res.json({ ok: true, dryRun: true, summary });
  }

  const backupFile = createBackup('pre-restore');

  const cleanedTenants = tenants.map(t => {
    const copy = Object.assign({}, t, { openingDebt: 0 });
    delete copy.personalTariffs;
    if (Array.isArray(t.extraAccounts)) {
      copy.extraAccounts = t.extraAccounts.map(acc => Object.assign({}, acc, { openingDebt: 0 }));
    }
    return copy;
  });
  // Re-seed tariff history from customAmount — the SAME rule as the lazy seed,
  // on a holder object so the real `d` is not mutated before the save.
  const hadDefaultTariffs = Array.isArray(d.defaultTariffs) && d.defaultTariffs.length > 0;
  const seedHolder = { config: d.config, defaultTariffs: d.defaultTariffs, tenants: cleanedTenants };
  seedTariffsIfMissing(seedHolder);

  const patch = {
    tenants: seedHolder.tenants,
    sentLog: {},
    sentLogArchive: {},   // v2.14.126
    paymentHistory: {},
    importedBankFingerprints: [],
    importedBankFingerprintsAcc: {},   // v2.14.78 (1ה)
    lastBankSyncImport: null,
    lastBankFileAt: null,           // v2.14.104
    closedMonths: [],
    closedMonthsExtra: [],
    monthCloseLog: {},              // v2.14.100
    pendingClosedMonthPayments: [],
    pendingAmbiguousMatches: [],
    lastImportUndo: null            // v2.14.53
  };
  if (!hadDefaultTariffs) patch.defaultTariffs = seedHolder.defaultTariffs;
  saveTenantData(tenantId, patch);
  console.log(`[admin/reset-building-full] tenant=${tenantId} DONE. backup=${backupFile ? path.basename(backupFile) : '(failed)'}`, summary);
  res.json({ ok: true, dryRun: false, summary, backupFile: backupFile ? path.basename(backupFile) : null });
});

// ── POST /api/clear-import-fingerprints ───────────────────────────────────────
// SURGICAL companion to /api/reset-building-payments. Clears ONLY the bank-import
// dedup memory (importedBankFingerprints) for THIS building. Nothing else is
// touched — sentLog, paymentHistory, openingDebt, closedMonths, tenants all stay.
//
// WHY THIS EXISTS: a bad/cancelled import (e.g. the ינואר mis-tag, pre-v2.14.16
// when detection auto-saved fingerprints) leaves fingerprints behind that block a
// correct re-import of the same file — every row is skipped as "already imported".
// This lets the admin forget just that dedup memory and re-import cleanly, WITHOUT
// the nuclear reset that also zeroes debts. Post-v2.14.16 the two-step import no
// longer creates fingerprints until the admin confirms, so this is mainly for
// cleaning up files imported by older versions.
//
// SCOPE: this building only (req.user.tenantId). Backs up first; supports dryRun.
app.post('/api/clear-import-fingerprints', authMiddleware, (req, res) => {
  const dryRun = !!(req.body && req.body.dryRun);
  const d = loadTenantData(req.user.tenantId);
  const count = (Array.isArray(d.importedBankFingerprints) ? d.importedBankFingerprints.length : 0)
    + Object.values(d.importedBankFingerprintsAcc || {}).reduce((n, a) => n + (Array.isArray(a) ? a.length : 0), 0);   // v2.14.78 (1ה)

  if (dryRun) {
    console.log(`[clear-import-fingerprints] tenant=${req.user.tenantId} DRY RUN — ${count} fingerprints`);
    return res.json({ ok: true, dryRun: true, fingerprints: count });
  }
  if (backupDenied(req, res)) return;   // v2.14.121
  const backupFile = createBackup('pre-clear-fingerprints');
  saveTenantData(req.user.tenantId, { importedBankFingerprints: [], importedBankFingerprintsAcc: {} });
  console.log(`[clear-import-fingerprints] tenant=${req.user.tenantId} DONE — cleared ${count}. backup=${backupFile ? path.basename(backupFile) : '(failed)'}`);
  res.json({ ok: true, dryRun: false, cleared: count, backupFile: backupFile ? path.basename(backupFile) : null });
});

// Backup Layer 2 — manual / pre-restore snapshot trigger.
// Called by the frontend (restoreData) BEFORE a manual restore overwrites data,
// so an accidental restore from a wrong/old file is itself recoverable.
// System-wide snapshot (not per-tenant) — same artifact as the daily cron.
app.post('/api/backup-now', authMiddleware, (req, res) => {
  if (backupDenied(req, res)) return;   // v2.14.121
  const reason = (req.body && req.body.reason === 'pre-restore') ? 'pre-restore' : 'manual';
  const p = createBackup(reason);
  res.json({ ok: !!p, file: p ? path.basename(p) : null });
});

// Init WhatsApp — server mode: start Baileys, return QR / status
app.post('/api/wa/init', authMiddleware, (req, res) => {
  const { tenantId } = req.user;
  const wa = getWa(tenantId);
  console.log(`[wa/init] mode=${WA_MODE} tenantId=${tenantId} status=${wa.status}`);

  if (WA_MODE === 'server') {
    if (!wa.client && !wa.restarting && wa.status !== 'qr' && !(wa.initPending && Date.now() - wa.initPending < 60000) && !wa.reconnectTimer) {
      console.log(`[wa/init] starting Baileys for ${tenantId}`);
      wa.rejectCount = 0; wa.connectError = null; // a user click = a fresh try
      initWa(tenantId);
    }
    const outStatus = wa.restarting ? 'reconnecting'
                    : (wa.status === 'qr_expired' ? 'reconnecting' : wa.status);
    return res.json({ ok: true, status: outStatus, qrDataUrl: wa.qrData });
  }

  if (WA_MODE === 'cloud') {
    return res.json({ ok: true, status: wa.status, qrDataUrl: wa.qrData });
  }

  // WA_MODE === 'local' (legacy)
  if (!wa.client) {
    console.log(`[wa/init] starting local WA for ${tenantId}`);
    initWa(tenantId);
  }
  res.json({ ok: true, status: wa.restarting ? 'reconnecting' : wa.status, qrDataUrl: wa.qrData });
});

// v2.14.118 — groups of the connected number (loaded only on the operator's click)
app.get('/api/wa/groups', authMiddleware, async (req, res) => {
  try { res.json({ ok: true, groups: await listWaGroups(req.user.tenantId) }); }
  catch (e) { res.json({ ok: false, error: waGroupError(e) }); }
});

// v2.14.118 — choose the building's groups. Writes ONLY { waGroups }.
app.post('/api/wa/groups', authMiddleware, async (req, res) => {
  const ids = req.body && req.body.ids;
  if (!Array.isArray(ids)) return res.json({ ok: false, error: 'חסר מידע' });
  let live = null, err = null;
  try { live = await listWaGroups(req.user.tenantId); } catch (e) { err = waGroupError(e); }
  const plan = planWaGroups(ids, loadTenantData(req.user.tenantId).waGroups, live);
  if (!live && plan.unknown.length) return res.json({ ok: false, error: err });
  saveTenantData(req.user.tenantId, { waGroups: plan.groups });
  res.json({ ok: true, waGroups: plan.groups, dropped: plan.unknown.length });
});

// Reconnect WhatsApp
app.post('/api/reconnect', authMiddleware, async (req, res) => {
  await restartWa(req.user.tenantId, 'manual');
  res.json({ ok: true });
});

// ====================================================================
// SECTION 11 — MESSAGE COMPOSITION & SENDING
// Labels/terminology (getLabels/t), the {חשבונות} and {יתרה} blocks,
// the AutoSend skip predicate, and the send routes.
// ⚠️ Never copy-paste send logic — reuse these helpers.
// ====================================================================

// ─────────────────────────────────────────────────────────────────────────────
// buildAccountsBlock(d, tenant, month) — SINGLE source of truth for the {חשבונות}
// block. Replaces the 3 duplicated copies (send / send-all / AutoSend).
// Returns: { block, recipients }
//   block      — the '\n'-prefixed accounts text (or '' when none open), IDENTICAL
//                 byte-for-byte to the old code when no openingDebt and no payer.
//   recipients — Map<payerPhone, [accLabels]> for future per-payer routing (שלב 1
//                 surfaces the data; actual split-send is OUT of scope). Reminder is
//                 still sent to the tenant's main phone in this stage.
// ─────────────────────────────────────────────────
// LABELS / getLabels(config) / t(labels, key) — שלב 2 (Neve Yam)
// SINGLE source of truth for visible terminology. Same principle as
// buildAccountsBlock: server AND frontend (app.html) mirror the SAME LABELS
// + the SAME staged fallback, so there is zero drift between UI / email / PDF.
//
// Layers: (A) LABELS global hardcoded, language-keyed, two base sets (vaad/kibbutz).
//         (B) config.orgType ('vaad' default | 'kibbutz')  — per-customer choice.
//         (C) config.labelOverrides[lang][key]             — per-customer override.
//
// t(labels, key) staged fallback (never empty):
//   labelOverrides[lang][key] ?? LABELS[lang][orgType][key] ?? LABELS['he']['vaad'][key]
//
// ⚠ DEFAULT RULE: orgType missing → 'vaad' → overrides empty → t() returns the
//   EXISTING strings → an existing vaad customer sees ZERO change (byte-identical).
// Minimal key set this stage: org / person / persons / unit / body.
// ──────────────────────────────────────────────────
const LABELS = {
  he: {
    vaad: {
      org:         'ועד הבית',
      person:      'דייר',
      persons:     'דיירים',
      unit:        'דירה',
      body:        'ועד הבית',
      mainAccount: 'ועד בית'   // v2.14.40 — name of the primary collection account
    },
    kibbutz: {
      org:         'קיבוץ',
      person:      'חבר',
      persons:     'חברים',
      unit:        'גוש/חלקה', // v2.14.40 — kibbutz has no apartment number
      body:        'הנהלת הקיבוץ',
      mainAccount: 'ערבות הדדית' // v2.14.40 — kibbutz primary account name
    }
  }
};
const LABEL_LANG = 'he'; // שלב 2: he בלבד. המבנה מוכן לשפות נוספות בלי שינוי מבנה.

// getLabels(config) → flat { key: value } for the customer's orgType, overrides applied.
function getLabels(config) {
  config = config || {};
  const orgType = (config.orgType === 'kibbutz') ? 'kibbutz' : 'vaad';
  const lang = LABEL_LANG;
  const base = (LABELS[lang] && LABELS[lang][orgType]) || LABELS.he.vaad;
  const fallback = LABELS.he.vaad;
  const ov = (config.labelOverrides && config.labelOverrides[lang]) || {};
  const out = {};
  Object.keys(fallback).forEach(function (k) {
    const o = ov[k];
    out[k] = (o != null && String(o).trim() !== '') ? String(o)
           : (base[k] != null ? base[k] : fallback[k]);
  });
  return out;
}

// t(labels, key) — single label lookup off a computed labels object.
function t(labels, key) {
  if (labels && labels[key] != null) return labels[key];
  return (LABELS.he.vaad[key] != null) ? LABELS.he.vaad[key] : key;
}

// Phone resolution per account (v2.14.85, 1ו2 ל8-A — fixed fallback):
//   payer 'tenant'            → renter-slot phone → main tenant.phone
//   payer 'owner' / undefined → owner-slot phone  → main tenant.phone
// NEVER crosses owner ↔ renter. Until v2.14.84 an owner payer with an EMPTY owner slot
// fell to the RENTER phone before tenant.phone (legacy undefined too) — at נווה ים
// (owner slot empty, member phone in tenant.phone) a member's "בעלים" account would have
// been routed to his renter. Harmless until 1ו2 (nothing sent by it); fixed before use.
// ─────────────────────────────────────────────────────────────────────────────
// v2.14.105 — a payer slot (tenant.owner / tenant.tenant) may be a LINK to a row of the
// member list: { ref:'self' } = this row itself, { ref:'<memberId>' } = another row. Name /
// phone / e-mail then come from that row (never copied → a change in the tenants tab follows).
// A slot WITHOUT ref keeps the old typed fields (legacy) and works exactly as before.
// mode: self | member | missing (linked row deleted) | legacy | none.
// An empty OWNER slot = the row itself (implicit — the pre-2.14.105 fallback); an empty
// RENTER slot = none.
function payerSlotResolve(d, tenant, which) {
  const slot = (which === 'tenant' ? tenant.tenant : tenant.owner) || {};
  const pick = (o) => ({ name: String(o.name || '').trim(), phone: String(o.phone || '').trim(), email: String(o.email || '').trim() });
  const ref = slot && slot.ref != null ? String(slot.ref) : '';
  if (ref === 'self') return Object.assign({ mode: 'self', refId: String(tenant.id) }, pick(tenant));
  if (ref) {
    const m = ((d && d.tenants) || []).find(x => x && String(x.id) === ref);
    if (!m) return { mode: 'missing', refId: ref, name: '', phone: '', email: '' };
    if (String(m.id) === String(tenant.id)) return Object.assign({ mode: 'self', refId: ref }, pick(tenant));
    return Object.assign({ mode: 'member', refId: ref }, pick(m));
  }
  const legacy = pick(slot);
  if (legacy.name || legacy.phone || legacy.email) return Object.assign({ mode: 'legacy', refId: null }, legacy);
  if (which === 'tenant') return { mode: 'none', refId: null, name: '', phone: '', email: '' };
  return Object.assign({ mode: 'self', refId: String(tenant.id), implicit: true }, pick(tenant));
}

// Display view of a slot for the 💳 modal (adds the linked row's unit text).
function payerSlotView(d, tenant, which) {
  const r = payerSlotResolve(d, tenant, which);
  const row = r.mode === 'member' ? ((d.tenants || []).find(x => x && String(x.id) === r.refId)) : (r.mode === 'self' ? tenant : null);
  if (row) r.unit = String(row.aptNumber || row.gushChelka || row.propertyLabel || '').trim();
  return r;
}

function resolvePayerPhone(tenant, acc, d) {
  const payer = acc && acc.payer; // 'owner' | 'tenant' | undefined (= owner)
  const which = payer === 'tenant' ? 'tenant' : 'owner';
  const r = payerSlotResolve(d || { tenants: [] }, tenant, which);   // v2.14.105 — links
  if (r.phone) return r.phone;
  return String(tenant.phone || '').trim();
}

/**
 * SINGLE SOURCE OF TRUTH for the {חשבונות} placeholder. Replaced three
 * duplicated copies (send / send-all / AutoSend) — do not inline a fourth.
 *
 * `block` is byte-identical to the pre-refactor text when the tenant has no
 * openingDebt and no per-account payer, so existing buildings see no change.
 * `recipients` surfaces per-payer routing data for a later stage; reminders
 * still go to the tenant's main phone today.
 * @param {object} d      - the building's tenantData
 * @param {object} tenant - the tenant row
 * @param {string} month  - Hebrew month name (sentLog display month)
 * @returns {{block:string, recipients:Map<string,string[]>}} block is '' when no accounts are open
 */
function buildAccountsBlock(d, tenant, month) {
  // ⏸ v2.14.79 (1ו, ז3-A) — PARITY with the main account: a suspended extra account is
  // exempt for the MONTH (extraAccountSplit → charge 0, owedCurrent 0), but its debt from
  // BEFORE is still owed and is shown as "• L: חוב קודם *X ₪*" — exactly like a suspended
  // main account keeps {שורת_חוב_קודם}. Until v2.14.78 the account was filtered out here
  // and its carried debt vanished from every reminder. Carried debt alone does NOT trigger
  // the automatic send (tenantOwesActiveExtra reads owedCurrent — unchanged).
  // active===false is still filtered (its balance is hidden everywhere — 1א finding).
  const extraAccounts = (tenant.extraAccounts || []).filter(a => a.active !== false);
  const recipients = {};
  if (!extraAccounts.length) return { block: '', recipients, total: 0 };
  // v2.14.64 (0c) — CONSUMES extraAccountSplit (was: its own "paid? amount + max(0,openingDebt)").
  // Byte-identical for the common cases (unpaid month → "• L: *amount ₪*"; with carried
  // debt → "… + חוב קודם X ₪ = *total ₪*"; paid → no line). Fixed: a credit now reduces or
  // removes the line; a non-billing month (quarterly/yearly) is not billed; a PARTIAL
  // payment shows the shortfall (was hidden as "paid"); carried debt of a paid month is shown.
  const mk = extraMonthKeyFor(d, month);

  let total = 0;   // v2.14.79 (1ו, ז2-A) — Σ owedNow of the lines shown → {סה"כ_כולל}
  const lines = extraAccounts.map(acc => {
    const sp = extraAccountSplit(d, tenant, acc, mk, month);
    if (!sp || !(sp.owedNow > 0)) return null;
    total += sp.owedNow;
    let line;
    if (sp.owedCurrent > 0 && sp.owedPrior > 0) {
      line = `• ${acc.label}: *${sp.owedCurrent} ₪* + חוב קודם ${sp.owedPrior} ₪ = *${sp.owedNow} ₪*`;
    } else if (sp.owedCurrent > 0) {
      line = `• ${acc.label}: *${sp.owedCurrent} ₪*`;
    } else {
      line = `• ${acc.label}: חוב קודם *${sp.owedPrior} ₪*`;
    }

    // track intended recipient (data only — no split-send in שלב 1)
    const phone = resolvePayerPhone(tenant, acc, d);
    if (phone) {
      if (!recipients[phone]) recipients[phone] = [];
      recipients[phone].push(acc.label);
    }
    return line;
  }).filter(Boolean);

  const block = lines.length ? '\n' + lines.join('\n') : '';
  return { block, recipients, total: Math.round(total * 100) / 100 };
}

// ════════════════════════════════════════════════════════════════
// STAGE 3 — partial-payment balance reminder (v2.13.18)
// ════════════════════════════════════════════════════════════════
// buildBalanceLine(d, tenant, mk) — the {יתרה} placeholder. Returns the balance
// sentence ONLY when the tenant short-paid the CURRENT month (sentLog value is a
// bank_import/manual_paid whose amount < the expected tariff). Empty otherwise —
// exactly like {חוב_קודם} appears only when there is prior debt.
//
// SINGLE SOURCE OF TRUTH: partial detection is delegated to calcMonthBalance (the
// one place, per the locked design). This helper does NOT reimplement the maths —
// it reads calcMonthBalance's {status,paidAmount,shortfall} and formats one line.
// Full payments and unpaid months return '' so the reminder text is unchanged for
// everyone except genuine partial payers.
function buildBalanceLine(d, tenant, mk) {
  const sentLog = d.sentLog || {};
  const month = getEffectiveMonth(d.config || {});
  const key = tenant.id + '_' + month;
  const val = sentLog[key];
  if (!sentLogIsPayment(val)) return '';           // unpaid / reminded → no balance line
  const history = (d.paymentHistory || {})[String(tenant.id)] || [];
  const live = (tenant.customAmount) || ((d.config || {}).amount) || 300;
  const expected = getExpectedAmount(history, mk, live);
  const bal = calcMonthBalance(val, expected);
  if (bal.status !== 'partial') return '';         // paid in full → no balance line
  return 'שילמת ' + bal.paidAmount + ' ₪, נותר לתשלום: *' + bal.shortfall + ' ₪*';
}

// ── Active-month debt split (v2.14.54) ─────────────────────────────
// SINGLE SOURCE OF TRUTH for "how much of the tenant's debt is THIS month, and
// how much is carried over". Extracted verbatim from GET /api/data (v2.13.32
// priorDebt logic, same as the portal) so the reminder send paths stop doing
// their own `amount + calcTotalDebt` arithmetic.
//
// calcTotalDebt is ACCRUED debt: it folds in the current month ONLY when that
// month is short-paid (partial) OR already has an unpaid paymentHistory row. It
// does NOT include a current month that simply has no record yet. So
//     priorDebt = calcTotalDebt − (what calcTotalDebt already counted for now)
// ⏸ suspended → the active month is exempt (unless actually paid).
// `monthBalances` is optional (the /api/data map); when absent the active
// month's balance is derived from its sentLog value directly — same result.
// Read-only: no money written, debt-core untouched.
//
// 💳 v2.14.57 — CREDIT IS NETTED IMMEDIATELY (design A, Tal 2026-09-27).
// Before: priorDebt was clamped at 0, so a credit that the partial-shortfall
// absorbed (openingDebt −100, paid 100 of 230 → really owes 30) vanished and
// every screen said 130; and an unpaid month with credit 100 read 230 on the
// dashboard / WA while the portal said 130. One formula now:
//   owedNow = max(0, totalDebt − curInTotal + monthDue − credit)
// where curInTotal = what calcTotalDebt already counted for the active month,
// monthDue = what the active month still owes (chargeOverride for an unpaid
// month when the caller resolved the tariff; else emBal.shortfall), and
// credit = getCreditBalance (≥0; mutually exclusive with totalDebt>0).
// Derived display splits (all ≥0):
//   creditApplied = monthDue + priorDebt − owedNow   (credit that reduced this bill)
//   creditLeft    = credit − (monthDue + priorDebt)  (credit still on the books)
//   owedCurrent   = min(monthDue, owedNow), owedPrior = owedNow − owedCurrent
// Month-close still owns every write — nothing here touches openingDebt.
// ── v2.14.126 — MAIN account on the 1st, before the close (twin of extraPendingClose) ──
// Until the close at 08:00 (server) an unpaid previous month was missing from the debt. While
// that close is due, the REAL closeMonthUnpaidForBuilding runs on a COPY of this one member and
// the callers read the copy. Nothing is written. Returns { d, t } (the originals when not due).
function mainCloseView(d, t, mkNow) {
  const prev = monthBeforeKey(mkNow);
  if (!monthCloseCatchUpDue(d.closedMonths, prev)) return { d, t };
  const tid = String(t.id), t2 = Object.assign({}, t);
  const v = Object.assign({}, d, { tenants: [t2], closedMonths: d.closedMonths.slice(),
    paymentHistory: { [tid]: ((d.paymentHistory || {})[tid] || []).map(r => Object.assign({}, r)) } });
  const log = console.log, warn = console.warn;   // the protected close logs every member; a preview must not
  try { console.log = console.warn = () => {}; closeMonthUnpaidForBuilding(v, prev, HEBREW_MONTHS[Number(prev.slice(5)) - 1]); }
  finally { console.log = log; console.warn = warn; }
  return { d: v, t: t2 };
}

function splitCurrentMonthDebt(d, t, mkNow, emNow, monthBalances, chargeOverride) {
  { const _v = mainCloseView(d, t, mkNow); d = _v.d; t = _v.t; }   // v2.14.126
  const tid  = String(t.id);
  const hist = (d.paymentHistory || {})[tid] || [];
  const live = t.customAmount || (d.config && d.config.amount) || 300;
  const suspended = (t.suspended === true);
  let emBal = (monthBalances && monthBalances[emNow])
    || calcMonthBalance((d.sentLog || {})[tid + '_' + emNow], getExpectedAmount(hist, mkNow, live));
  if (suspended && emBal.status !== 'paid') {
    emBal = { status: 'exempt', paidAmount: 0, expected: 0, shortfall: 0, credit: 0 };
  }
  const totalDebt = calcTotalDebt(d, tid, mkNow);
  const curInTotal = suspended ? 0 : (
    (emBal.status === 'partial' ? (parseFloat(emBal.shortfall) || 0) : 0) +
    (hist.some(r => r.month === mkNow && !r.paid && r.type !== 'wa_sent')
      ? (parseFloat((hist.find(r => r.month === mkNow) || {}).amount) || 0) : 0));
  const r2 = n => Math.round(n * 100) / 100;
  const priorDebt = Math.max(0, r2(totalDebt - curInTotal));
  const st = emBal.status;
  let monthDue;
  if (st === 'paid' || st === 'exempt') monthDue = 0;
  else if (st === 'partial') monthDue = parseFloat(emBal.shortfall) || 0;
  else monthDue = (chargeOverride !== undefined && chargeOverride !== null)
    ? (parseFloat(chargeOverride) || 0) : (parseFloat(emBal.shortfall) || 0);   // unpaid / reminded
  monthDue = r2(monthDue);
  const credit = getCreditBalance(d, tid);
  const owedNow = Math.max(0, r2(totalDebt - curInTotal + monthDue - credit));
  const creditApplied = Math.max(0, r2(monthDue + priorDebt - owedNow));
  const creditLeft = Math.max(0, r2(credit - (monthDue + priorDebt)));
  const owedCurrent = Math.min(monthDue, owedNow);
  const owedPrior = r2(owedNow - owedCurrent);
  return { emBal, totalDebt, priorDebt, monthDue, credit, owedNow, creditApplied, creditLeft, owedCurrent, owedPrior };
}

// ════════════════════════════════════════════════════════════════
// COLLECTION REPORT (דוח גבייה) — v2.14.60 — READ-ONLY
// ════════════════════════════════════════════════════════════════
// Design locked with Tal (2026-09-30), see SKILL "📌 COLLECTION REPORT":
//   • range = BILLING months (YYYY-MM..YYYY-MM). There is no bank value-date per
//     payment (paymentHistory.date = recording date, sentLog = import timestamp).
//   • computed HERE, consumed by the page (CONSUME-NOT-COMPUTE). Writes NOTHING.
//   • two measures: paid ("נגבה בפועל", may exceed the charge) and covered
//     ("כיסוי חיוב" = min(paid, charged)) → collection % never exceeds 100.
//   • main == extra: every extra account is reported with the same rules.
// Per-month source of truth (mirrors the screens and month-close):
//   • OPEN month (not in closedMonths, within sentLog's 12-month window) →
//     sentLog via calcMonthBalance; expected = getExpectedAmount (frozen record),
//     fallback = live amount for the active month, resolveTariffRate for others.
//   • CLOSED month → paymentHistory. closeMonthUnpaidForBuilding DELETES an unpaid
//     month's record (and moves the charge into openingDebt), so a closed month
//     with no paid record = charged & unpaid; its charge is reconstructed with
//     resolveTariffRate (dated tariffs), falling back to the live amount — the
//     same `customAmount || config.amount || 300` expression month-close uses.
//   • Extra accounts: charge = live acc.amount on billing months only
//     (monthly / quarterly 3,6,9,12 / yearly 1), exactly like closeExtraAccountsUnpaid;
//     skipped when active===false.
//   • Suspension is a CURRENT flag (no history exists): a suspended main/extra
//     account that did not pay in full is "exempt" (charged 0). Cash that did come
//     in is still counted as "נגבה בפועל".
//   • A member is reported from max(building start, the month the member was
//     created — tenant ids are Date.now() at creation) and never later than the
//     member's first paid record. Building start = earliest closed month or paid
//     record; months before it are outside the system and are not counted.
// ⚠️ Touches no debt-core function; calls only read helpers.
function crMonthAdd(mk, n) {
  const p = String(mk).split('-').map(Number);
  const t = p[0] * 12 + (p[1] - 1) + n;
  return Math.floor(t / 12) + '-' + String((t % 12) + 1).padStart(2, '0');
}

function crMonthsBetween(from, to) {
  const out = [];
  const re = /^\d{4}-(0[1-9]|1[0-2])$/;
  if (!re.test(String(from)) || !re.test(String(to)) || from > to) return out;
  let m = from;
  while (m <= to && out.length < 60) { out.push(m); m = crMonthAdd(m, 1); }
  return out;
}

// Month a tenant record was created, from its Date.now() id. null when the id is
// not a plausible timestamp (legacy / small numeric ids / test fixtures).
function crTenantCreatedMonth(t) {
  const n = Number(t && t.id);
  if (!Number.isFinite(n) || n < 1577836800000 || n > Date.now() + 86400000) return null; // 2020-01-01..tomorrow
  const dt = new Date(n);
  return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
}

function crBuildingStartMonth(d, mkNow) {
  let s = null;
  const take = m => { m = String(m || ''); if (/^\d{4}-\d{2}$/.test(m) && (s === null || m < s)) s = m; };
  (d.closedMonths || []).forEach(take);
  (d.closedMonthsExtra || []).forEach(take);
  Object.keys(d.paymentHistory || {}).forEach(k => (d.paymentHistory[k] || []).forEach(r => { if (r && r.paid) take(r.month); }));
  return (s !== null && s <= mkNow) ? s : mkNow;
}

function crCell(charged, paid, source, status) {
  const r2 = n => Math.round((parseFloat(n) || 0) * 100) / 100;
  charged = r2(charged); paid = r2(paid);
  return {
    charged, paid,
    covered: r2(Math.min(paid, charged)),
    excess:  r2(Math.max(0, paid - charged)),
    gap:     r2(Math.max(0, charged - paid)),
    source, status
  };
}

function crMainMonth(d, t, M, c) {
  const tid  = String(t.id);
  const hist = (d.paymentHistory || {})[tid] || [];
  // Same expression as closeMonthUnpaidForBuilding / /api/data (kept identical on purpose).
  const live = t.customAmount || (d.config && d.config.amount) || 300;
  const useSentLog = !c.closed.has(M) && M >= c.sentLogFloor && M <= c.mkNow;
  let charged, paid, source = null, status;
  if (useSentLog) {
    const slVal = (d.sentLog || {})[tid + '_' + HEBREW_MONTHS[Number(M.slice(5)) - 1]];
    const fallback = (M === c.mkNow) ? live : resolveTariffRate(t, d.defaultTariffs, M, live);
    const bal = calcMonthBalance(slVal, getExpectedAmount(hist, M, fallback));
    charged = bal.expected; paid = bal.paidAmount; status = bal.status === 'reminded' ? 'unpaid' : bal.status;
    if (sentLogIsPayment(slVal)) source = String(slVal).startsWith('bank_import') ? 'bank' : 'manual';
  } else {
    const rec = hist.find(r => r.month === M && r.type !== 'wa_sent' && r.paid);
    if (rec) {
      charged = (rec.amount != null && !isNaN(parseFloat(rec.amount))) ? parseFloat(rec.amount)
        : resolveTariffRate(t, d.defaultTariffs, M, live);
      paid = parseFloat(rec.paidAmount ?? rec.amount ?? charged) || 0;   // same read as month-close
      source = rec.type === 'bank' ? 'bank' : 'manual';
      status = paid < charged ? 'partial' : 'paid';
    } else {
      charged = resolveTariffRate(t, d.defaultTariffs, M, live); paid = 0; status = 'unpaid';
    }
  }
  if (crSuspendedIn(t, M) && status !== 'paid') { charged = 0; status = 'exempt'; }   // v2.14.69: by period
  return crCell(charged, paid, source, status);
}

// null → the account has nothing to report for M (not a billing month and no money).
function crExtraMonth(d, t, acc, M, c) {
  if (!acc || acc.active === false) return null;
  const tid = String(t.id);
  const mon = Number(M.slice(5));
  const billing = extraBillsInMonth(d, acc, M);   // v2.14.80 (ה6) — dated billing months, never today's
  const amount = extraAmountForMonth(d, acc, M);   // v2.14.76 (1ג) — the month's dated amount, never today's
  const useSentLog = !c.closedExtra.has(M) && M >= c.sentLogFloor && M <= c.mkNow;
  let paid = 0, source = null, frozen = null;
  if (useSentLog) {
    const v = (d.sentLog || {})[tid + '__acc__' + acc.id + '_' + HEBREW_MONTHS[mon - 1]];
    if (sentLogIsPayment(v)) {
      const p = parseSentLogAmount(v);
      paid = p !== null ? p : (billing ? amount : 0);
      source = String(v).startsWith('bank_import') ? 'bank' : 'manual';
    }
  } else {
    const hist = (d.paymentHistory || {})[tid + '__acc__' + acc.id] || [];
    const rec = hist.find(r => r.month === M && r.type !== 'wa_sent' && r.paid);
    if (rec) {
      paid = parseFloat(rec.paidAmount ?? rec.amount ?? amount) || 0; source = rec.type === 'bank' ? 'bank' : 'manual';
      if (rec.amount != null && !isNaN(parseFloat(rec.amount))) frozen = parseFloat(rec.amount);   // 1ג: closed paid month = frozen charge
    }
  }
  const chargeAmt = frozen !== null ? frozen : amount;
  let charged = (billing && chargeAmt > 0) ? chargeAmt : 0;
  if (charged === 0 && paid <= 0) return null;
  let status = paid <= 0 ? 'unpaid' : (paid < charged ? 'partial' : 'paid');
  if (crSuspendedIn(acc, M) && status !== 'paid') { charged = 0; status = 'exempt'; }   // v2.14.69: by period
  return crCell(charged, paid, source, status);
}

// Grouping key for an extra account across members: trimmed, single-spaced label.
function crAccountKey(label) {
  return String(label || '').trim().replace(/\s+/g, ' ') || 'חשבון נוסף';
}

// ══ v2.14.76 (1ג) — DATED AMOUNTS for extra accounts (spec 1.7, פ4) ═══════════════
// Locked with Tal 2026-10-24: ג1-A personal › definition › acc.amount (legacy) · ג2-A the
// protected close reads this resolver (one line) · ג3-A month resolution, active or a
// future month only · ג4-B a change FROM THE ACTIVE MONTH is refused while an affected
// member already paid that month (choose next month) · ג5-A acc.amount / tpl.amount are a
// MIRROR of the active month for display — money paths never read them once dated
// amounts exist · ג6-A per-member change by month + "back to the definition".
// Intervals: [{rate, startDate:'YYYY-MM-01', endDate|null}] — same shape and the same
// monthInInterval as the main account; a change CLOSES the previous interval at the new
// start (latest start wins, exactly like closeAndOpenInterval). A member interval may be
// {follow:true} = "the definition's amount from here on" (used by ↩ חזור להגדרה).
// A first change seeds from 2000-01-01, so the months before it keep their amount.
function extraIvAt(intervals, monthKey) {
  if (!Array.isArray(intervals) || !intervals.length) return null;
  let best = null;
  for (const iv of intervals) {
    if (!iv || !monthInInterval(monthKey, iv)) continue;
    const usable = iv.follow === true || (iv.rate != null && iv.rate !== '' && isFinite(parseFloat(iv.rate)));
    if (!usable) continue;
    if (!best || String(iv.startDate) > String(best.startDate)) best = iv;
  }
  return best;
}

// The definition's amount for a month (its dated amounts, else its single amount).
function tplAmountForMonth(tpl, monthKey) {
  if (!tpl) return 0;
  const iv = extraIvAt(tpl.amountTariffs, monthKey);
  if (iv && iv.follow !== true) return parseFloat(iv.rate);
  return parseFloat(tpl.amount) || 0;
}

// THE amount of an extra account for a month. Every money path reads this.
function extraAmountForMonth(d, acc, monthKey) {
  if (!acc) return 0;
  const own = extraIvAt(acc.amountTariffs, monthKey);
  if (own && own.follow !== true) return parseFloat(own.rate);
  const tpl = accTemplateFor(acc, (d && d.accountTemplates) || []);
  if (tpl) {
    const iv = extraIvAt(tpl.amountTariffs, monthKey);
    if (iv && iv.follow !== true) return parseFloat(iv.rate);
  }
  return parseFloat(acc.amount) || 0;
}

// Where the month's amount comes from: 'personal' | 'definition' | 'fixed' (legacy scalar).
function extraAmountSource(d, acc, monthKey) {
  const own = extraIvAt(acc && acc.amountTariffs, monthKey);
  if (own && own.follow !== true) return 'personal';
  const tpl = accTemplateFor(acc, (d && d.accountTemplates) || []);
  if (tpl && (() => { const iv = extraIvAt(tpl.amountTariffs, monthKey); return iv && iv.follow !== true; })()) return 'definition';
  return 'fixed';
}

// New interval list: everything starting at/after fromMk is replaced, the interval that
// covers fromMk is closed at its start, and `entry` ({rate} | {follow:true}) opens there.
function extraIntervalsFrom(intervals, entry, fromMk) {
  const start = String(fromMk).slice(0, 7) + '-01';
  const out = [];
  (Array.isArray(intervals) ? intervals : []).forEach(iv => {
    if (!iv || !iv.startDate) return;
    if (String(iv.startDate).slice(0, 7) >= start.slice(0, 7)) return;
    const c = Object.assign({}, iv);
    if (c.endDate == null || c.endDate === '' || String(c.endDate).slice(0, 7) >= start.slice(0, 7)) c.endDate = start;
    out.push(c);
  });
  out.push(entry && entry.follow === true
    ? { follow: true, startDate: start, endDate: null }
    : { rate: Math.round(parseFloat(entry.rate) * 100) / 100, startDate: start, endDate: null });
  return out;
}

// Cancel a PLANNED change: only the last interval, only when it starts at fromMk.
// The interval before it is reopened. null → nothing to cancel.
function extraCancelFrom(intervals, fromMk) {
  const list = (Array.isArray(intervals) ? intervals : []).filter(iv => iv && iv.startDate);
  if (list.length < 2) return null;
  const sorted = list.slice().sort((a, b) => String(a.startDate) < String(b.startDate) ? -1 : 1);
  const last = sorted[sorted.length - 1];
  if (String(last.startDate).slice(0, 7) !== String(fromMk).slice(0, 7)) return null;
  const out = sorted.slice(0, -1).map(iv => Object.assign({}, iv));
  const prev = out[out.length - 1];
  if (prev.endDate != null && String(prev.endDate).slice(0, 7) === String(fromMk).slice(0, 7)) prev.endDate = null;
  return out;
}

// Did this member account record a payment for month mk? (ג4-B guard)
function extraPaidInMonth(d, tid, acc, mk) {
  if (!acc) return false;
  const phKey = String(tid) + '__acc__' + acc.id;
  const heb = HEBREW_MONTHS[Number(String(mk).slice(5)) - 1];
  if (sentLogIsPayment(((d && d.sentLog) || {})[phKey + '_' + heb])) return true;
  return (((d && d.paymentHistory) || {})[phKey] || []).some(r => r && r.month === mk && r.paid && r.type !== 'wa_sent');
}

// ג3-A — a change starts in the active month or a future month (≤ 24 months), never in a closed month.
function extraValidateFromMonth(d, fromMk) {
  const mkNow = getMonthKey((d && d.config) || {});
  const m = String(fromMk || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) return { ok: false, error: 'בחרו חודש התחלה' };
  if (m < mkNow) return { ok: false, error: 'לא ניתן לשנות סכום לחודש שעבר — העבר לא משתנה. בחרו את החודש הפעיל או חודש עתידי.' };
  if (m > crMonthAdd(mkNow, 24)) return { ok: false, error: 'ניתן לתכנן שינוי עד שנתיים קדימה' };
  if (Array.isArray(d && d.closedMonthsExtra) && d.closedMonthsExtra.includes(m)) return { ok: false, error: 'החודש כבר נסגר — העבר לא משתנה' };
  return { ok: true, mkNow };
}

function extraFmtMonth(mk) { return String(mk).slice(5, 7) + '/' + String(mk).slice(0, 4); }

// First personal intervals for an account that has none: follow the definition when it
// is dated AND the account's amount equals it; otherwise freeze the account's own amount.
function extraSeedOwn(d, acc, tpl, mkNow) {
  if (Array.isArray(acc.amountTariffs) && acc.amountTariffs.length) return false;
  const r2 = n => Math.round(n * 100) / 100;
  const tplDated = !!(tpl && Array.isArray(tpl.amountTariffs) && tpl.amountTariffs.length);
  const own = r2(parseFloat(acc.amount) || 0);
  acc.amountTariffs = (tplDated && own === r2(tplAmountForMonth(tpl, mkNow)))
    ? [{ follow: true, startDate: '2000-01-01', endDate: null }]
    : [{ rate: own, startDate: '2000-01-01', endDate: null }];
  return true;
}

// Timeline for display (server-side, CONSUMED by the page). acc null → definition only.
function extraAmountTimeline(d, acc, tpl) {
  const mkNow = getMonthKey((d && d.config) || {});
  const starts = new Set(['2000-01']);
  [(acc && acc.amountTariffs) || [], (tpl && tpl.amountTariffs) || []].forEach(list => {
    (Array.isArray(list) ? list : []).forEach(iv => { if (iv && iv.startDate) starts.add(String(iv.startDate).slice(0, 7)); });
  });
  const months = Array.from(starts).sort();
  const segs = [];
  months.forEach(m => {
    const rate = Math.round((acc ? extraAmountForMonth(d, acc, m) : tplAmountForMonth(tpl, m)) * 100) / 100;
    const source = acc ? extraAmountSource(d, acc, m) : 'definition';
    const last = segs[segs.length - 1];
    if (last && last.rate === rate && last.source === source) return;
    segs.push({ from: m, rate, source });
  });
  segs.forEach((s, i) => {
    s.to = segs[i + 1] ? crMonthAdd(segs[i + 1].from, -1) : null;
    s.current = s.from <= mkNow && (s.to === null || s.to >= mkNow);
    s.future = s.from > mkNow;
  });
  return segs;
}

// The planned change that can still be cancelled (last interval, starts after the active month).
function extraCancellable(intervals, mkNow) {
  const list = (Array.isArray(intervals) ? intervals : []).filter(iv => iv && iv.startDate);
  if (list.length < 2) return null;
  const last = list.slice().sort((a, b) => String(a.startDate) < String(b.startDate) ? -1 : 1).pop();
  const m = String(last.startDate).slice(0, 7);
  return m > mkNow ? m : null;
}

// ── Change for everyone on the definition (POST /api/account-templates/:id/tariff) ──
// body: {op:'set', amount, fromMonth, includePersonal} | {op:'cancel', fromMonth}
function planTemplateTariff(d, tplId, body) {
  body = body || {};
  const r2 = n => Math.round(n * 100) / 100;
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות — שמרו את ההגדרות ונסו שוב' };
  if ((tpl.type || 'fixed') !== 'fixed') return { ok: false, error: 'סכום מתוארך זמין לחשבון קבוע בלבד' };
  if (isProjectTpl(tpl)) return { ok: false, error: 'בחשבון פרויקט הסכומים אישיים — שינוי לוח ל' + getLabels((d && d.config) || {}).person + ' דרך 📊 מצב פרויקט' };   // v2.14.86 (P1)
  const op = body.op === 'cancel' ? 'cancel' : 'set';
  const v = extraValidateFromMonth(d, body.fromMonth);
  if (!v.ok) return v;
  const mkNow = v.mkNow, fromMonth = String(body.fromMonth);
  const tplDated = Array.isArray(tpl.amountTariffs) && tpl.amountTariffs.length > 0;
  const curTplNow = r2(tplAmountForMonth(tpl, mkNow));
  let amount = null, intervalsAfter;
  if (op === 'cancel') {
    if (!tplDated || extraCancellable(tpl.amountTariffs, mkNow) !== fromMonth) return { ok: false, error: 'אין שינוי מתוכנן שמתחיל ב-' + extraFmtMonth(fromMonth) };
    intervalsAfter = extraCancelFrom(tpl.amountTariffs, fromMonth);
  } else {
    const a = parseFloat(body.amount);
    if (body.amount === '' || body.amount == null || !isFinite(a) || a < 0) return { ok: false, error: 'סכום לא תקין' };
    amount = r2(a);
    const base = tplDated ? tpl.amountTariffs : [{ rate: r2(parseFloat(tpl.amount) || 0), startDate: '2000-01-01', endDate: null }];
    intervalsAfter = extraIntervalsFrom(base, { rate: amount }, fromMonth);
  }
  const replaced = (tplDated && op === 'set') ? tpl.amountTariffs.filter(iv => iv && String(iv.startDate).slice(0, 7) >= fromMonth
    && !(String(iv.startDate).slice(0, 7) === fromMonth && parseFloat(iv.rate) === amount && (iv.endDate == null || iv.endDate === '')))
    .map(iv => ({ rate: iv.rate, from: String(iv.startDate).slice(0, 7) })) : [];
  const virtTpl = Object.assign({}, tpl, { amountTariffs: intervalsAfter });
  const includePersonal = body.includePersonal === true;
  const follow = [], personal = [], seedPersonal = [], paidBlocked = [], revertPersonal = [];
  for (const t of (d.tenants || [])) {
    const acc = accLinkedToTemplate(t, tpl, templates);
    if (!acc) continue;
    const tid = String(t.id), name = t.name || tid;
    const hasOwn = Array.isArray(acc.amountTariffs) && acc.amountTariffs.length > 0;
    const own = hasOwn ? extraIvAt(acc.amountTariffs, fromMonth) : null;
    const accNow = r2(parseFloat(acc.amount) || 0);
    let isPersonal;
    if (hasOwn) isPersonal = !!(own && own.follow !== true);
    else isPersonal = accNow !== curTplNow;
    if (!hasOwn && isPersonal) seedPersonal.push(tid);
    const fromAmt = r2(extraAmountForMonth(d, acc, fromMonth));
    if (isPersonal && !(includePersonal && op === 'set')) { personal.push({ tid, name, amount: fromAmt }); continue; }
    if (isPersonal) revertPersonal.push(tid);
    const toAmt = r2(tplAmountForMonth(virtTpl, fromMonth));
    follow.push({ tid, name, from: fromAmt, to: toAmt, suspended: acc.suspended === true });
    if (fromMonth === mkNow && fromAmt !== toAmt && extraPaidInMonth(d, tid, acc, mkNow)) paidBlocked.push({ tid, name });
  }
  if (paidBlocked.length) {
    return { ok: false, code: 'paidThisMonth', paidBlocked, suggest: crMonthAdd(mkNow, 1),
      error: paidBlocked.length + ' ' + getLabels((d && d.config) || {}).persons + ' כבר שילמו את ' + extraFmtMonth(mkNow) + ' לפי הסכום הקודם, ולכן אי אפשר לשנות את החודש הפעיל. בחרו ' + extraFmtMonth(crMonthAdd(mkNow, 1)) + ' או חודש מאוחר יותר.' };
  }
  const oldAmount = r2(tplAmountForMonth(tpl, fromMonth));
  const noop = (op === 'set' && oldAmount === amount && !replaced.length && !revertPersonal.length)
    || (tplDated && JSON.stringify(intervalsAfter) === JSON.stringify(tpl.amountTariffs) && !seedPersonal.length && !revertPersonal.length);
  return { ok: true, op, tplId: tpl.id, label: crAccountKey(tpl.label), mkNow, fromMonth, amount, oldAmount, noop,
    seedTemplate: !tplDated, seedPersonal, revertPersonal, includePersonal, replaced,
    follow, personal, intervalsAfter,
    timelineAfter: extraAmountTimeline(d, null, virtTpl) };
}

function commitTemplateTariff(d, plan) {
  const r2 = n => Math.round(n * 100) / 100;
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === plan.tplId);
  if (!tpl || !plan.ok || plan.noop) return { changed: false, members: 0 };
  const mkNow = plan.mkNow;
  const linked = [];
  for (const t of (d.tenants || [])) {
    const acc = accLinkedToTemplate(t, tpl, templates);
    if (acc) linked.push({ t, acc });
  }
  // Seed BEFORE the definition becomes dated: a member on a different amount keeps it.
  linked.forEach(({ t, acc }) => {
    if (plan.seedPersonal.includes(String(t.id)) && !(Array.isArray(acc.amountTariffs) && acc.amountTariffs.length)) {
      acc.amountTariffs = [{ rate: r2(parseFloat(acc.amount) || 0), startDate: '2000-01-01', endDate: null }];
    }
    if (acc.templateId !== tpl.id) acc.templateId = tpl.id;
  });
  if (!(Array.isArray(tpl.amountTariffs) && tpl.amountTariffs.length)) {
    tpl.amountTariffs = [{ rate: r2(parseFloat(tpl.amount) || 0), startDate: '2000-01-01', endDate: null }];
  }
  tpl.amountTariffs = plan.op === 'cancel' ? (extraCancelFrom(tpl.amountTariffs, plan.fromMonth) || tpl.amountTariffs)
                                           : extraIntervalsFrom(tpl.amountTariffs, { rate: plan.amount }, plan.fromMonth);
  linked.forEach(({ t, acc }) => {
    if (plan.revertPersonal.includes(String(t.id))) acc.amountTariffs = extraIntervalsFrom(acc.amountTariffs, { follow: true }, plan.fromMonth);
  });
  tpl.amount = r2(tplAmountForMonth(tpl, mkNow));                                   // ג5 mirror
  linked.forEach(({ acc }) => { acc.amount = r2(extraAmountForMonth(d, acc, mkNow)); });
  return { changed: true, members: plan.follow.length };
}

// ── One member (POST /api/tenant-accounts/:tid/:accId/tariff) ──
// body: {op:'set', amount, fromMonth} | {op:'revert', fromMonth} | {op:'cancel', fromMonth}
function planMemberTariff(d, tid, accId, body) {
  body = body || {};
  const r2 = n => Math.round(n * 100) / 100;
  const t = (d.tenants || []).find(x => String(x.id) === String(tid));
  if (!t) return { ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' };
  const acc = (t.extraAccounts || []).find(a => a && String(a.id) === String(accId));
  if (!acc) return { ok: false, error: 'החשבון לא נמצא — שמרו את החשבונות ונסו שוב' };
  if ((acc.type || 'fixed') !== 'fixed') return { ok: false, error: 'סכום מתוארך זמין לחשבון קבוע בלבד' };
  if (accIsProject(d, acc)) return { ok: false, error: 'חשבון פרויקט — שינוי לוח התשלומים דרך 📊 מצב פרויקט' };   // v2.14.86 (P1)
  const op = ['revert', 'cancel'].includes(body.op) ? body.op : 'set';
  const v = extraValidateFromMonth(d, body.fromMonth);
  if (!v.ok) return v;
  const mkNow = v.mkNow, fromMonth = String(body.fromMonth);
  const tpl = accTemplateFor(acc, d.accountTemplates || []);
  const tplDated = !!(tpl && Array.isArray(tpl.amountTariffs) && tpl.amountTariffs.length);
  const virt = Object.assign({}, acc, { amountTariffs: (acc.amountTariffs || []).map(iv => Object.assign({}, iv)) });
  extraSeedOwn(d, virt, tpl, mkNow);
  let amount = null;
  if (op === 'cancel') {
    if (extraCancellable(acc.amountTariffs, mkNow) !== fromMonth) return { ok: false, error: 'אין שינוי מתוכנן שמתחיל ב-' + extraFmtMonth(fromMonth) };
    virt.amountTariffs = extraCancelFrom(acc.amountTariffs, fromMonth);
  } else if (op === 'revert') {
    if (!tplDated) return { ok: false, error: 'להגדרה עדיין אין סכום מתוארך. כדי להשוות לסכום ההגדרה, קבעו ₪' + r2(parseFloat(tpl ? tpl.amount : 0) || 0) + ' מהחודש הרצוי.' };
    virt.amountTariffs = extraIntervalsFrom(virt.amountTariffs, { follow: true }, fromMonth);
  } else {
    const a = parseFloat(body.amount);
    if (body.amount === '' || body.amount == null || !isFinite(a) || a < 0) return { ok: false, error: 'סכום לא תקין' };
    amount = r2(a);
    virt.amountTariffs = extraIntervalsFrom(virt.amountTariffs, { rate: amount }, fromMonth);
  }
  const fromAmt = r2(extraAmountForMonth(d, acc, fromMonth));
  const toAmt = r2(extraAmountForMonth(d, virt, fromMonth));
  if (op !== 'cancel' && fromMonth === mkNow && fromAmt !== toAmt && extraPaidInMonth(d, tid, acc, mkNow)) {
    return { ok: false, code: 'paidThisMonth', suggest: crMonthAdd(mkNow, 1),
      error: (t.name || tid) + ' כבר שילם את ' + extraFmtMonth(mkNow) + ' לפי הסכום הקודם, ולכן אי אפשר לשנות את החודש הפעיל. בחרו ' + extraFmtMonth(crMonthAdd(mkNow, 1)) + ' או חודש מאוחר יותר.' };
  }
  const later = (acc.amountTariffs || []).some(iv => iv && String(iv.startDate).slice(0, 7) > fromMonth);
  const noop = (op !== 'cancel' && fromAmt === toAmt && !later && extraAmountSource(d, acc, fromMonth) === extraAmountSource(d, virt, fromMonth))
    || JSON.stringify(virt.amountTariffs) === JSON.stringify(acc.amountTariffs || null);
  return { ok: true, op, tid: String(t.id), accId: acc.id, name: t.name || String(t.id), label: crAccountKey(acc.label),
    mkNow, fromMonth, amount, from: fromAmt, to: toAmt, noop, intervalsAfter: virt.amountTariffs,
    timelineAfter: extraAmountTimeline(d, virt, tpl) };
}

function commitMemberTariff(d, plan) {
  if (!plan.ok || plan.noop) return { changed: false };
  const t = (d.tenants || []).find(x => String(x.id) === String(plan.tid));
  const acc = t && (t.extraAccounts || []).find(a => a && String(a.id) === String(plan.accId));
  if (!acc) return { changed: false };
  acc.amountTariffs = plan.intervalsAfter.map(iv => Object.assign({}, iv));
  const tpl = accTemplateFor(acc, d.accountTemplates || []);
  if (tpl && acc.templateId !== tpl.id) acc.templateId = tpl.id;
  acc.amount = Math.round(extraAmountForMonth(d, acc, plan.mkNow) * 100) / 100;   // ג5 mirror
  return { changed: true };
}

// Read-only view for 📅 (GET /api/amount-timeline). q: {tpl} | {tid, acc}
function amountTimelineView(d, q) {
  const mkNow = getMonthKey((d && d.config) || {});
  const templates = (d && d.accountTemplates) || [];
  const base = { ok: true, mkNow, nextMonth: crMonthAdd(mkNow, 1), maxMonth: crMonthAdd(mkNow, 24) };
  if (q && q.tpl) {
    const tpl = templates.find(t => t && t.id === q.tpl);
    if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות — שמרו את ההגדרות ונסו שוב' };
    let personal = 0, linked = 0, paidNow = 0;
    (d.tenants || []).forEach(t => {
      const a = accLinkedToTemplate(t, tpl, templates); if (!a) return;
      linked++;
      if (extraPaidInMonth(d, t.id, a, mkNow)) paidNow++;
      if (extraAmountSource(d, a, mkNow) === 'personal' || (!(a.amountTariffs || []).length && !(tpl.amountTariffs || []).length
          && Math.round((parseFloat(a.amount) || 0) * 100) !== Math.round((parseFloat(tpl.amount) || 0) * 100))) personal++;
    });
    return Object.assign(base, { scope: 'tpl', tplId: tpl.id, label: crAccountKey(tpl.label), amountNow: Math.round(tplAmountForMonth(tpl, mkNow) * 100) / 100,
      dated: Array.isArray(tpl.amountTariffs) && tpl.amountTariffs.length > 0, linked, personal, paidNow,
      defaultFrom: paidNow > 0 ? crMonthAdd(mkNow, 1) : mkNow,   // ג4-B: someone paid → next month
      segments: extraAmountTimeline(d, null, tpl), cancelFrom: extraCancellable(tpl.amountTariffs, mkNow) });
  }
  const t = (d.tenants || []).find(x => q && String(x.id) === String(q.tid));
  const acc = t && (t.extraAccounts || []).find(a => a && String(a.id) === String(q.acc));
  if (!acc) return { ok: false, error: 'החשבון לא נמצא — שמרו את החשבונות ונסו שוב' };
  const tpl = accTemplateFor(acc, templates);
  return Object.assign(base, { scope: 'member', tid: String(t.id), accId: acc.id, name: t.name || String(t.id), label: crAccountKey(acc.label),
    amountNow: Math.round(extraAmountForMonth(d, acc, mkNow) * 100) / 100, source: extraAmountSource(d, acc, mkNow),
    canRevert: !!(tpl && Array.isArray(tpl.amountTariffs) && tpl.amountTariffs.length), tplLabel: tpl ? crAccountKey(tpl.label) : null,
    paidThisMonth: extraPaidInMonth(d, t.id, acc, mkNow),
    defaultFrom: extraPaidInMonth(d, t.id, acc, mkNow) ? crMonthAdd(mkNow, 1) : mkNow,
    segments: extraAmountTimeline(d, acc, tpl), cancelFrom: extraCancellable(acc.amountTariffs, mkNow) });
}

// ════════════════════════════════════════════════════════════════════════════════════
// v2.14.80 (ה6) — BILLING MONTHS + BIMONTHLY for extra accounts (Tal, 2026-10-25, ח1–ח7)
// ח1-A the schedule lives on the DEFINITION; a linked member follows it (a change in
//      Settings reaches every member). An unlinked account keeps its own fields.
// ח2-A a rotation per frequency: bimonthly odd/even · quarterly one of 3 · yearly any
//      month. Stored as `billingMonths` (sorted 1–12); absent/invalid = today's default.
// ח3-A bimonthly default = ODD months (spec: period 8-9 is billed in September).
// ח4-A a change is DATED — `billingSchedule: [{from:'YYYY-MM', frequency, billingMonths}]`
//      (or {from, follow:true} on a member = "the definition from here on"); the active
//      or a future month, never a closed one → the report never changes the past.
// ח5-A ONE predicate `extraBillsInMonth` — split, report and the PROTECTED close read it.
// Legacy data (no billingMonths, no billingSchedule) resolves EXACTLY as before:
// quarterly → 3/6/9/12, yearly → January, anything else → every month.
// The amount of a non-monthly account is the amount PER BILLING PERIOD (unchanged).
// ════════════════════════════════════════════════════════════════════════════════════
const BILL_FREQS = ['monthly', 'bimonthly', 'quarterly', 'yearly'];

// Every valid rotation of a frequency (arrays of month numbers 1–12, ascending).
function billRotations(freq) {
  const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  if (freq === 'bimonthly') return [[1, 3, 5, 7, 9, 11], [2, 4, 6, 8, 10, 12]];
  if (freq === 'quarterly') return [[1, 4, 7, 10], [2, 5, 8, 11], [3, 6, 9, 12]];
  if (freq === 'yearly') return all.map(m => [m]);
  return [all];
}

function billDefaultMonths(freq) {
  if (freq === 'bimonthly') return [1, 3, 5, 7, 9, 11];
  if (freq === 'quarterly') return [3, 6, 9, 12];
  if (freq === 'yearly') return [1];
  return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
}

// The rotation of `freq` equal to `months`, or null.
function billMatchRotation(freq, months) {
  if (!Array.isArray(months) || !months.length) return null;
  const want = JSON.stringify(Array.from(new Set(months.map(Number))).sort((a, b) => a - b));
  return billRotations(freq).find(r => JSON.stringify(r) === want) || null;
}

// {frequency, billingMonths} for any stored pair (legacy-safe; never throws).
function billNormalize(freq, months) {
  const f = ['monthly', 'bimonthly', 'quarterly', 'yearly'].includes(freq) ? freq : 'monthly';   // = BILL_FREQS (inline: extracted by tests)
  const rot = f === 'monthly' ? null : billMatchRotation(f, months);
  return { frequency: f, billingMonths: (rot || billDefaultMonths(f)).slice() };
}

// Latest schedule entry starting at/before mk, or null.
function billEntryAt(schedule, mk) {
  if (!Array.isArray(schedule) || !schedule.length) return null;
  let best = null;
  for (const e of schedule) {
    if (!e || !/^\d{4}-\d{2}$/.test(String(e.from || ''))) continue;
    if (String(e.from) > String(mk)) continue;
    if (!best || String(e.from) > String(best.from)) best = e;
  }
  return best;
}

// A definition's schedule for a month (its dated schedule, else its own fields).
function tplScheduleAt(tpl, mk) {
  if (!tpl) return billNormalize('monthly');
  const e = billEntryAt(tpl.billingSchedule, mk);
  if (e && e.follow !== true) return billNormalize(e.frequency, e.billingMonths);
  return billNormalize(tpl.frequency, tpl.billingMonths);
}

// THE schedule of an extra account for a month: personal › definition › own fields.
function extraScheduleAt(d, acc, mk) {
  if (!acc) return Object.assign(billNormalize('monthly'), { source: 'fixed' });
  const own = billEntryAt(acc.billingSchedule, mk);
  if (own && own.follow !== true) return Object.assign(billNormalize(own.frequency, own.billingMonths), { source: 'personal' });
  const tpl = accTemplateFor(acc, (d && d.accountTemplates) || []);
  if (tpl) {
    const e = billEntryAt(tpl.billingSchedule, mk);
    if (e && e.follow !== true) return Object.assign(billNormalize(e.frequency, e.billingMonths), { source: 'definition' });
  }
  return Object.assign(billNormalize(acc.frequency, acc.billingMonths), { source: 'fixed' });
}

// ⭐ Does the account BILL in month mk? (split, collection report, PROTECTED close)
function extraBillsInMonth(d, acc, mk) {
  const mon = Number(String(mk).slice(5, 7));
  return extraScheduleAt(d, acc, mk).billingMonths.includes(mon);
}

// The first billing month AFTER mk (≤ 24 months ahead), or null.
function extraNextBillingMonth(d, acc, mk) {
  for (let i = 1; i <= 24; i++) {
    const m = crMonthAdd(mk, i);
    if (extraBillsInMonth(d, acc, m)) return m;
  }
  return null;
}

// "ינואר · מרץ · …" (monthly → "כל חודש").
function billMonthsLabel(spec) {
  if (!spec || spec.frequency === 'monthly') return 'כל חודש';
  return (spec.billingMonths || []).map(m => HEBREW_MONTHS[m - 1]).join(' · ');
}

// New schedule: entries starting at/after fromMk are replaced by `entry` (from fromMk).
// An entry equal to the one in force just before fromMk is not added (no-op change).
function billScheduleFrom(schedule, entry, fromMk) {
  const out = (Array.isArray(schedule) ? schedule : []).filter(e => e && String(e.from) < String(fromMk)).map(e => Object.assign({}, e));
  out.sort((a, b) => String(a.from) < String(b.from) ? -1 : 1);
  const add = entry && entry.follow === true ? { from: fromMk, follow: true }
    : Object.assign({ from: fromMk }, billNormalize(entry.frequency, entry.billingMonths));
  const prev = out[out.length - 1];
  const same = prev && (add.follow === true ? prev.follow === true
    : prev.follow !== true && JSON.stringify(billNormalize(prev.frequency, prev.billingMonths)) === JSON.stringify(billNormalize(add.frequency, add.billingMonths)));
  if (!same) out.push(add);
  return out;
}

// ח4-A — a schedule change starts in the active month or a future month (≤ 24), never a closed one.
function billValidateFromMonth(d, fromMk) {
  const mkNow = getMonthKey((d && d.config) || {});
  const m = String(fromMk || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) return { ok: false, error: 'בחרו חודש התחלה' };
  if (m < mkNow) return { ok: false, error: 'לא ניתן לשנות תדירות לחודש שעבר — העבר לא משתנה. בחרו את החודש הפעיל או חודש עתידי.' };
  if (m > crMonthAdd(mkNow, 24)) return { ok: false, error: 'ניתן לתכנן שינוי עד שנתיים קדימה' };
  if (Array.isArray(d && d.closedMonthsExtra) && d.closedMonthsExtra.includes(m)) return { ok: false, error: 'החודש כבר נסגר — העבר לא משתנה' };
  return { ok: true, mkNow };
}

// Display segments of a definition's schedule (CONSUMED by the page).
function tplScheduleTimeline(tpl, mkNow) {
  const starts = ['2000-01'].concat(((tpl && tpl.billingSchedule) || []).filter(e => e && e.from).map(e => String(e.from)));
  const months = Array.from(new Set(starts)).sort();
  const segs = [];
  months.forEach(m => {
    const s = tplScheduleAt(tpl, m);
    const last = segs[segs.length - 1];
    if (last && last.frequency === s.frequency && JSON.stringify(last.billingMonths) === JSON.stringify(s.billingMonths)) return;
    segs.push({ from: m, frequency: s.frequency, billingMonths: s.billingMonths, label: billMonthsLabel(s) });
  });
  segs.forEach((s, i) => {
    s.to = segs[i + 1] ? crMonthAdd(segs[i + 1].from, -1) : null;
    s.current = s.from <= mkNow && (s.to === null || s.to >= mkNow);
    s.future = s.from > mkNow;
  });
  return segs;
}

// A planned change that can be cancelled: the last entry, starting after the active month.
function tplScheduleCancellable(tpl, mkNow) {
  const list = ((tpl && tpl.billingSchedule) || []).filter(e => e && e.from);
  if (list.length < 2) return null;
  const last = list.slice().sort((a, b) => String(a.from) < String(b.from) ? -1 : 1).pop();
  return String(last.from) > mkNow ? String(last.from) : null;
}

// ── 📆 change for everyone on the definition (POST /api/account-templates/:id/schedule) ──
// body: {op:'set', frequency, billingMonths, fromMonth, includePersonal} | {op:'cancel', fromMonth}
function planTemplateSchedule(d, tplId, body) {
  body = body || {};
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות — שמרו את ההגדרות ונסו שוב' };
  if ((tpl.type || 'fixed') !== 'fixed') return { ok: false, error: 'שינוי תדירות זמין לחשבון קבוע בלבד' };
  if (isProjectTpl(tpl)) return { ok: false, error: 'חשבון פרויקט נגבה כל חודש — אין שינוי תדירות' };   // v2.14.86 (P1)
  const op = body.op === 'cancel' ? 'cancel' : 'set';
  const v = billValidateFromMonth(d, body.fromMonth);
  if (!v.ok) return v;
  const mkNow = v.mkNow, fromMonth = String(body.fromMonth);
  const tplDated = Array.isArray(tpl.billingSchedule) && tpl.billingSchedule.length > 0;
  const base = tplDated ? tpl.billingSchedule : [Object.assign({ from: '2000-01' }, billNormalize(tpl.frequency, tpl.billingMonths))];
  let spec = null, after;
  if (op === 'cancel') {
    if (!tplDated || tplScheduleCancellable(tpl, mkNow) !== fromMonth) return { ok: false, error: 'אין שינוי מתוכנן שמתחיל ב-' + extraFmtMonth(fromMonth) };
    after = tpl.billingSchedule.filter(e => !(e && String(e.from) === fromMonth)).map(e => Object.assign({}, e));
  } else {
    if (!BILL_FREQS.includes(body.frequency)) return { ok: false, error: 'תדירות לא תקינה' };
    if (body.frequency !== 'monthly' && body.billingMonths != null && !billMatchRotation(body.frequency, body.billingMonths)) return { ok: false, error: 'חודשי החיוב לא תקינים לתדירות הזו' };
    spec = billNormalize(body.frequency, body.billingMonths);
    after = billScheduleFrom(base, spec, fromMonth);
  }
  const virtTpl = Object.assign({}, tpl, { billingSchedule: after });
  const replaced = (tplDated && op === 'set') ? tpl.billingSchedule.filter(e => e && String(e.from) >= fromMonth)
    .map(e => ({ from: String(e.from), label: billMonthsLabel(billNormalize(e.frequency, e.billingMonths)), frequency: billNormalize(e.frequency).frequency }))
    .filter(r => !(r.from === fromMonth && spec && r.frequency === spec.frequency && r.label === billMonthsLabel(spec))) : [];
  const includePersonal = body.includePersonal === true;
  const tplLegacy = JSON.stringify(billNormalize(tpl.frequency, tpl.billingMonths));
  const follow = [], personal = [], seedPersonal = [], revertPersonal = [], paidBlocked = [];
  for (const t of (d.tenants || [])) {
    const acc = accLinkedToTemplate(t, tpl, templates);
    if (!acc) continue;
    const tid = String(t.id), name = t.name || tid;
    const hasOwn = Array.isArray(acc.billingSchedule) && acc.billingSchedule.length > 0;
    const own = hasOwn ? billEntryAt(acc.billingSchedule, fromMonth) : null;
    let isPersonal;
    if (hasOwn) isPersonal = !!(own && own.follow !== true);
    else isPersonal = !tplDated && JSON.stringify(billNormalize(acc.frequency, acc.billingMonths)) !== tplLegacy;
    if (!hasOwn && isPersonal) seedPersonal.push(tid);
    const fromSpec = extraScheduleAt(d, acc, fromMonth);
    if (isPersonal && !(includePersonal && op === 'set')) { personal.push({ tid, name, label: billMonthsLabel(fromSpec), frequency: fromSpec.frequency }); continue; }
    if (isPersonal) revertPersonal.push(tid);
    const toSpec = tplScheduleAt(virtTpl, fromMonth);
    follow.push({ tid, name, from: billMonthsLabel(fromSpec), to: billMonthsLabel(toSpec), suspended: acc.suspended === true });
    if (fromMonth === mkNow && fromSpec.billingMonths.includes(Number(mkNow.slice(5))) !== toSpec.billingMonths.includes(Number(mkNow.slice(5)))
        && extraPaidInMonth(d, tid, acc, mkNow)) paidBlocked.push({ tid, name });
  }
  if (paidBlocked.length) {
    return { ok: false, code: 'paidThisMonth', paidBlocked, suggest: crMonthAdd(mkNow, 1),
      error: paidBlocked.length + ' ' + getLabels((d && d.config) || {}).persons + ' כבר שילמו את ' + extraFmtMonth(mkNow) + ', והשינוי משנה אם החודש הזה מחויב — אי אפשר לשנות את החודש הפעיל. בחרו ' + extraFmtMonth(crMonthAdd(mkNow, 1)) + ' או חודש מאוחר יותר.' };
  }
  const oldSpec = tplScheduleAt(tpl, fromMonth);
  const noop = (op === 'set' && JSON.stringify(oldSpec) === JSON.stringify(spec) && !replaced.length && !revertPersonal.length)
    || (tplDated && JSON.stringify(after) === JSON.stringify(tpl.billingSchedule) && !seedPersonal.length && !revertPersonal.length);
  return { ok: true, op, tplId: tpl.id, label: crAccountKey(tpl.label), mkNow, fromMonth, noop,
    frequency: spec ? spec.frequency : null, billingMonths: spec ? spec.billingMonths : null,
    newLabel: spec ? billMonthsLabel(spec) : null, oldLabel: billMonthsLabel(oldSpec), oldFrequency: oldSpec.frequency,
    seedTemplate: !tplDated, seedPersonal, revertPersonal, includePersonal, replaced, follow, personal, scheduleAfter: after,
    timelineAfter: tplScheduleTimeline(virtTpl, mkNow) };
}

function commitTemplateSchedule(d, plan) {
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === plan.tplId);
  if (!tpl || !plan.ok || plan.noop) return { changed: false, members: 0 };
  const mkNow = plan.mkNow;
  const linked = [];
  for (const t of (d.tenants || [])) {
    const acc = accLinkedToTemplate(t, tpl, templates);
    if (acc) linked.push({ t, acc });
  }
  // Seed BEFORE the definition gets a schedule: a member on a different rotation keeps it.
  linked.forEach(({ t, acc }) => {
    if (plan.seedPersonal.includes(String(t.id)) && !(Array.isArray(acc.billingSchedule) && acc.billingSchedule.length)) {
      acc.billingSchedule = [Object.assign({ from: '2000-01' }, billNormalize(acc.frequency, acc.billingMonths))];
    }
    if (acc.templateId !== tpl.id) acc.templateId = tpl.id;
  });
  if (!(Array.isArray(tpl.billingSchedule) && tpl.billingSchedule.length)) {
    tpl.billingSchedule = [Object.assign({ from: '2000-01' }, billNormalize(tpl.frequency, tpl.billingMonths))];
  }
  tpl.billingSchedule = plan.op === 'cancel'
    ? tpl.billingSchedule.filter(e => !(e && String(e.from) === plan.fromMonth))
    : billScheduleFrom(tpl.billingSchedule, { frequency: plan.frequency, billingMonths: plan.billingMonths }, plan.fromMonth);
  linked.forEach(({ t, acc }) => {
    if (plan.revertPersonal.includes(String(t.id))) acc.billingSchedule = billScheduleFrom(acc.billingSchedule, { follow: true }, plan.fromMonth);
  });
  // Mirrors of the active month (display / old readers); money reads the schedule.
  const tNow = tplScheduleAt(tpl, mkNow);
  tpl.frequency = tNow.frequency; tpl.billingMonths = tNow.billingMonths;
  linked.forEach(({ acc }) => { const s = extraScheduleAt(d, acc, mkNow); acc.frequency = s.frequency; acc.billingMonths = s.billingMonths; });
  return { changed: true, members: plan.follow.length };
}

// Read-only view for the 📆 modal (GET /api/billing-schedule?tpl=).
function tplScheduleView(d, tplId) {
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות — שמרו את ההגדרות ונסו שוב' };
  const mkNow = getMonthKey((d && d.config) || {});
  const now = tplScheduleAt(tpl, mkNow);
  let linked = 0, personal = 0, paidNow = 0;
  for (const t of (d.tenants || [])) {
    const acc = accLinkedToTemplate(t, tpl, templates);
    if (!acc) continue;
    linked++;
    const hasOwn = Array.isArray(acc.billingSchedule) && acc.billingSchedule.length > 0;
    const own = hasOwn ? billEntryAt(acc.billingSchedule, mkNow) : null;
    const isPersonal = hasOwn ? !!(own && own.follow !== true)
      : !(Array.isArray(tpl.billingSchedule) && tpl.billingSchedule.length) && JSON.stringify(billNormalize(acc.frequency, acc.billingMonths)) !== JSON.stringify(billNormalize(tpl.frequency, tpl.billingMonths));
    if (isPersonal) personal++;
    if (extraPaidInMonth(d, t.id, acc, mkNow)) paidNow++;
  }
  return { ok: true, tplId: tpl.id, label: crAccountKey(tpl.label), mkNow, nextMonth: crMonthAdd(mkNow, 1), maxMonth: crMonthAdd(mkNow, 24),
    frequency: now.frequency, billingMonths: now.billingMonths, labelNow: billMonthsLabel(now), linked, personal, paidNow,
    rotations: { bimonthly: billRotations('bimonthly'), quarterly: billRotations('quarterly'), yearly: billRotations('yearly') },
    segments: tplScheduleTimeline(tpl, mkNow), cancelFrom: tplScheduleCancellable(tpl, mkNow) };
}


// ── Save-path helpers (one name per route, so the routes stay small) ──
// POST /api/account-templates: validation of frequency + rotation. null = OK.
function tplBillingInvalid(t) {
  if (!['monthly', 'bimonthly', 'quarterly', 'yearly'].includes(t.frequency)) return 'תדירות לא תקינה: ' + t.frequency;
  if (t.frequency !== 'monthly' && t.billingMonths != null && !billMatchRotation(t.frequency, t.billingMonths)) return 'חודשי החיוב לא תקינים: ' + crAccountKey(t.label);
  return null;
}

// Stored form: display fields dropped; billingMonths kept only when not the default rotation.
function tplBillingStore(t) {
  delete t.billingLabel; delete t.schedDated; delete t.nextSched;
  const nb = billNormalize(t.frequency, t.billingMonths);
  if (nb.frequency === 'monthly' || JSON.stringify(nb.billingMonths) === JSON.stringify(billDefaultMonths(nb.frequency))) delete t.billingMonths;
  else t.billingMonths = nb.billingMonths;
  return t;
}

// ח4-A — a definition that is DATED or linked to members changes its billing months only
// through 📆; the stored schedule is kept (never from the page) and the fields mirror it.
// Returns an error response object, or null.
function tplBillingKeep(old, t, linkedCount, mk) {
  if (Array.isArray(old.billingSchedule) && old.billingSchedule.length) t.billingSchedule = old.billingSchedule;
  const sWas = JSON.stringify(tplScheduleAt(old, mk)), sSent = JSON.stringify(billNormalize(t.frequency, t.billingMonths));
  if (sWas !== sSent && (t.billingSchedule || linkedCount > 0)) {
    return { ok: false, error: 'התדירות של "' + crAccountKey(old.label) + '" משתנה דרך 📆 (מחודש מסוים) — כך החודשים הקודמים נשארים כפי שחויבו.', scheduleLocked: t.id };
  }
  if (t.billingSchedule) { const sN = tplScheduleAt(t, mk); t.frequency = sN.frequency; t.billingMonths = sN.billingMonths; tplBillingStore(t); }
  return null;
}

// POST /api/tenant-accounts: ח1-A — a SAVED account linked to a definition keeps its stored
// frequency / billing months (it follows the definition); an unlinked or new account takes
// what was sent (normalized; bimonthly allowed). Its dated schedule is always kept.
function extraBillingFieldsForSave(prev, sent, linked) {
  const src = (prev && linked) ? prev : (sent || {});
  const nb = billNormalize(src.frequency || 'monthly', src.billingMonths);
  const out = { frequency: src.frequency || 'monthly' };
  if (nb.frequency !== 'monthly' && JSON.stringify(nb.billingMonths) !== JSON.stringify(billDefaultMonths(nb.frequency))) out.billingMonths = nb.billingMonths;
  if (prev && Array.isArray(prev.billingSchedule) && prev.billingSchedule.length) out.billingSchedule = prev.billingSchedule;
  return out;
}

// GET /api/tenant-accounts: the active month's billing months (resolved) + source.
function extraBillingView(d, acc, mk) {
  const s = extraScheduleAt(d, acc, mk);
  return { frequency: s.frequency, billingMonths: s.billingMonths, billingLabel: billMonthsLabel(s), schedSource: s.source,
    schedFollows: !!accTemplateFor(acc, (d && d.accountTemplates) || []), nextBilling: extraNextBillingMonth(d, acc, mk) };
}

// ── v2.14.64 — extra-account split AS OF NOW: THE single source for extras (0c) ──
// Every screen/message that shows an extra account's money consumes THIS (report,
// WA {חשבונות}, auto-send decision, חייבים חריגים detail, accounts-status, tenant-
// accounts modal, tenant portal). Same shape as the main account's
// splitCurrentMonthDebt. Mirrors the month-close rules (closeExtraAccountsUnpaid):
//   prior   = acc.openingDebt (negative = credit, v2.14.62) + unpaid non-wa_sent
//             history records of months other than mkNow (not yet closed)
//   OPEN month (skipped when mkNow ∈ closedMonthsExtra): charge = acc.amount on
//             billing months only (quarterly 3/6/9/12, yearly 1); suspended and
//             not paid in full → exempt (charge 0); paidNow from sentLog (legacy
//             value without an amount = full); a payment above the charge = live credit
//   net = prior + charge − paidNow  →  owedNow / creditLeft
//   owedCurrent = min(monthDue, owedNow)   (this month, after credit)
//   owedPrior   = owedNow − owedCurrent
// Returns null for an inactive account.
// ── v2.14.125 — the previous month between the 1st at 00:00 and its close at 08:00 (server) ──
// The split below reads openingDebt + the ACTIVE month. Until the close runs, the previous
// month was in neither, so a payment made in it disappeared from the account (1.1.2027: a
// project showed 750 instead of 1,250). While that close is still due, run the REAL close on a
// COPY of this one account and read its result. Nothing is written. Same "due" rule as the
// catch-up: a building that never closed a month is untouched.
function extraPendingClose(d, t, acc, mkNow) {
  const prev = monthBeforeKey(mkNow);
  if (!monthCloseCatchUpDue(d.closedMonthsExtra, prev)) return null;
  const phKey = String(t.id) + '__acc__' + acc.id;
  const a = Object.assign({}, acc);
  const v = Object.assign({}, d, { paymentHistory: { [phKey]: ((d.paymentHistory || {})[phKey] || []).map(r => Object.assign({}, r)) } });
  closeExtraAccountsUnpaid(v, { id: t.id, extraAccounts: [a] }, prev);
  return { openingDebt: parseFloat(a.openingDebt) || 0, history: v.paymentHistory[phKey] };
}

function extraAccountSplit(d, t, acc, mkNow, emNow) {
  if (!acc || acc.active === false) return null;
  const r2 = n => Math.round(n * 100) / 100;
  const tid = String(t.id);
  const phKey = tid + '__acc__' + acc.id;
  const pend = extraPendingClose(d, t, acc, mkNow);   // v2.14.125
  const banked = pend ? pend.openingDebt : (parseFloat(acc.openingDebt) || 0);
  let histDebt = 0;
  (pend ? pend.history : ((d.paymentHistory || {})[phKey] || [])).forEach(r => {
    if (r && !r.paid && r.type !== 'wa_sent' && r.month !== mkNow) histDebt += parseFloat(r.amount) || 0;
  });
  const prior = r2(banked + histDebt);
  const amount = extraAmountForMonth(d, acc, mkNow);   // v2.14.76 (1ג) — dated amount of the active month
  const billing = extraBillsInMonth(d, acc, mkNow);   // v2.14.80 (ה6) — billing months (bimonthly / rotation / dated)
  const closedNow = Array.isArray(d.closedMonthsExtra) && d.closedMonthsExtra.includes(mkNow);
  let charge = 0, paidNow = 0, paidFlag = false;
  if (!closedNow) {
    const v = (d.sentLog || {})[phKey + '_' + emNow];
    paidFlag = sentLogIsPayment(v);
    if (paidFlag) { const p = parseSentLogAmount(v); paidNow = p !== null ? p : (billing ? amount : 0); }
    charge = (billing && amount > 0) ? amount : 0;
  }
  const suspended = acc.suspended === true;
  const exempt = suspended && charge > 0 && paidNow < charge;
  if (exempt) charge = 0;
  const monthDue = r2(Math.max(0, charge - paidNow));
  const net = r2(prior + charge - paidNow);
  const owedNow = Math.max(0, net);
  const creditLeft = Math.max(0, r2(-net));
  const owedCurrent = r2(Math.min(monthDue, owedNow));
  const owedPrior = r2(owedNow - owedCurrent);
  const creditApplied = r2(Math.max(0, monthDue + Math.max(0, prior) - owedNow));
  let status;
  if (exempt) status = 'exempt';
  else if (charge <= 0) status = paidFlag ? 'paid' : 'notBilling';
  else if (paidNow >= charge) status = 'paid';
  else if (paidNow > 0) status = 'partial';
  else if (owedCurrent === 0) status = 'covered';         // unpaid, but credit covers the month
  else status = 'unpaid';
  return { billing, suspended, charge: r2(charge), paidNow: r2(paidNow), paidFlag, monthDue, prior, histDebt: r2(histDebt), banked: r2(banked),
           owedNow, creditLeft, owedCurrent, owedPrior, creditApplied, status };
}

// Hebrew display month (sentLog key month) → 'YYYY-MM', year from the active month.
function extraMonthKeyFor(d, hebMonth) {
  const mkNow = getMonthKey((d && d.config) || {});
  return hebMonthToMonthKey(hebMonth, mkNow) || mkNow;
}

// { debt, credit } as of now — kept for the collection report (v2.14.63 API).
function extraAccountBalance(d, t, acc, mkNow, emNow) {
  const s = extraAccountSplit(d, t, acc, mkNow, emNow);
  return s ? { debt: s.owedNow, credit: s.creditLeft } : null;
}

// opts.allRows (v2.14.61): every member also carries rows[] — for print / Excel.
function buildCollectionReport(d, opts) {
  opts = opts || {};
  const r2 = n => Math.round((parseFloat(n) || 0) * 100) / 100;
  const mkNow = opts.mkNow || getMonthKey(d.config || {});
  const emNow = opts.emNow || getEffectiveMonth(d.config || {});
  const reqFrom = String(opts.from || mkNow), reqTo = String(opts.to || mkNow);
  const buildingStart = crBuildingStartMonth(d, mkNow);
  const from = reqFrom < buildingStart ? buildingStart : reqFrom;
  const to = reqTo > mkNow ? mkNow : reqTo;
  const months = crMonthsBetween(from, to);
  const c = {
    mkNow,
    sentLogFloor: crMonthAdd(mkNow, -11),
    closed: new Set(d.closedMonths || []),
    closedExtra: new Set(d.closedMonthsExtra || [])
  };
  const accounts = new Map();   // key → aggregate
  const monthly = new Map(months.map(M => [M, { month: M, charged: 0, paid: 0, covered: 0, byAccount: {} }]));
  const acc0 = (key, label) => {
    if (!accounts.has(key)) accounts.set(key, { key, label, charged: 0, paid: 0, covered: 0, excess: 0, gap: 0,
      bank: 0, manual: 0, openDebt: 0, credit: 0, _members: new Set(), _payers: new Set(), _debtors: new Set(), _exempt: new Set() });
    return accounts.get(key);
  };
  acc0('main', null);
  const members = [];
  let detail = null;
  const wantId = opts.tenantId != null && opts.tenantId !== '' ? String(opts.tenantId) : null;
  // v2.14.89 — account filter ("סוג חשבון"): 'main' or 'x:<label>'. Every aggregate below
  // (accounts, totals, monthly, members, balances) then counts THAT account only.
  const onlyAcc = (opts.account && typeof opts.account === 'string') ? opts.account : null;
  const accountOptions = new Map([['main', null]]);

  for (const t of (d.tenants || [])) {
    const tid = String(t.id);
    let firstPaid = null;
    Object.keys(d.paymentHistory || {}).forEach(k => {
      if (k !== tid && k.indexOf(tid + '__acc__') !== 0) return;
      (d.paymentHistory[k] || []).forEach(r => { if (r && r.paid && /^\d{4}-\d{2}$/.test(String(r.month)) && (!firstPaid || r.month < firstPaid)) firstPaid = r.month; });
    });
    let tStart = buildingStart;
    const created = crTenantCreatedMonth(t);
    if (created && created > tStart) tStart = created;
    if (firstPaid && firstPaid < tStart) tStart = firstPaid;

    const m = { id: t.id, name: t.name || '', unit: t.aptNumber || t.gushChelka || t.propertyLabel || '',
      suspended: t.suspended === true, charged: 0, paid: 0, covered: 0, excess: 0, gap: 0, startMonth: tStart };
    const rows = [];
    let inAcc = !onlyAcc;
    const add = (key, label, M, cell) => {
      if (onlyAcc && key !== onlyAcc) return;
      inAcc = true;
      const a = acc0(key, label);
      a.charged += cell.charged; a.paid += cell.paid; a.covered += cell.covered; a.excess += cell.excess; a.gap += cell.gap;
      if (cell.source === 'bank') a.bank += cell.paid; else if (cell.source === 'manual') a.manual += cell.paid;
      a._members.add(tid);
      if (cell.paid > 0) a._payers.add(tid);
      if (cell.gap > 0) a._debtors.add(tid);
      if (cell.status === 'exempt') a._exempt.add(tid);
      const mm = monthly.get(M);
      mm.charged += cell.charged; mm.paid += cell.paid; mm.covered += cell.covered;
      // v2.14.67 — per-account monthly series (live trend chart, account filter)
      const ma = mm.byAccount[key] || (mm.byAccount[key] = { label, charged: 0, paid: 0, covered: 0 });
      ma.charged += cell.charged; ma.paid += cell.paid; ma.covered += cell.covered;
      m.charged += cell.charged; m.paid += cell.paid; m.covered += cell.covered; m.excess += cell.excess; m.gap += cell.gap;
      if (wantId === tid || opts.allRows) rows.push(Object.assign({ month: M, account: key, label }, cell));
    };
    for (const M of months) {
      if (M < tStart) continue;
      add('main', null, M, crMainMonth(d, t, M, c));
      for (const acc of (t.extraAccounts || [])) {
        if (onlyAcc && 'x:' + crAccountKey(acc.label) !== onlyAcc) continue;
        const cell = crExtraMonth(d, t, acc, M, c);
        if (cell) add('x:' + crAccountKey(acc.label), crAccountKey(acc.label), M, cell);
      }
    }
    ['charged', 'paid', 'covered', 'excess', 'gap'].forEach(k => { m[k] = r2(m[k]); });
    if (opts.allRows) m.rows = rows;   // v2.14.61 — print/Excel detail (rows=all)
    // v2.14.63 — balance AS OF NOW (not end of range): main consumed from
    // splitCurrentMonthDebt (owedNow / creditLeft), extras from extraAccountBalance.
    const split = splitCurrentMonthDebt(d, t, mkNow, emNow, null);
    let balAccounts = [{ key: 'main', label: null, debt: r2(split.owedNow), credit: r2(split.creditLeft) }];
    for (const acc of (t.extraAccounts || [])) {
      accountOptions.set('x:' + crAccountKey(acc.label), crAccountKey(acc.label));
      const b = extraAccountBalance(d, t, acc, mkNow, emNow);
      if (b && (b.debt > 0 || b.credit > 0)) balAccounts.push({ key: 'x:' + crAccountKey(acc.label), label: crAccountKey(acc.label), debt: b.debt, credit: b.credit });
    }
    if (onlyAcc) {
      balAccounts = balAccounts.filter(b => b.key === onlyAcc);
      // a member with no such account (no month cell, no balance) is not in a filtered report
      if (!inAcc && wantId !== tid && !balAccounts.some(b => b.debt > 0 || b.credit > 0)) continue;
    }
    m.balance = {
      debt: r2(balAccounts.reduce((sum, b) => sum + b.debt, 0)),
      credit: r2(balAccounts.reduce((sum, b) => sum + b.credit, 0)),
      accounts: balAccounts
    };
    balAccounts.forEach(b => { const a = acc0(b.key, b.label); a.openDebt += b.debt; a.credit += b.credit; });
    members.push(m);
    if (wantId === tid) {
      detail = Object.assign({}, m, { rows, owedNow: split.owedNow, credit: split.creditLeft });
    }
  }

  const accList = [...accounts.values()].map(a => {
    const out = { key: a.key, label: a.label };
    ['charged', 'paid', 'covered', 'excess', 'gap', 'bank', 'manual', 'openDebt', 'credit'].forEach(k => { out[k] = r2(a[k]); });
    out.pct = out.charged > 0 ? Math.round(out.covered / out.charged * 1000) / 10 : null;
    out.paidPct = out.charged > 0 ? Math.round(out.paid / out.charged * 1000) / 10 : null;   // v2.14.69 — יחס גבייה בפועל
    out.netPaid = r2(out.paid - out.charged);
    out.members = a._members.size; out.payers = a._payers.size; out.debtors = a._debtors.size; out.exempt = a._exempt.size;
    return out;
  }).filter(a => (onlyAcc ? a.key === onlyAcc : (a.key === 'main' || a.members > 0 || a.openDebt > 0 || a.credit > 0)));
  accList.sort((x, y) => (x.key === 'main' ? -1 : y.key === 'main' ? 1 : String(x.label).localeCompare(String(y.label), 'he')));

  const totals = { charged: 0, paid: 0, covered: 0, excess: 0, gap: 0 };
  accList.forEach(a => { Object.keys(totals).forEach(k => { totals[k] += a[k]; }); });
  Object.keys(totals).forEach(k => { totals[k] = r2(totals[k]); });
  totals.pct = totals.charged > 0 ? Math.round(totals.covered / totals.charged * 1000) / 10 : null;
  // v2.14.69 — יחס גבייה בפועל (cash ÷ charge, may exceed 100) + net cash vs. charge
  totals.paidPct = totals.charged > 0 ? Math.round(totals.paid / totals.charged * 1000) / 10 : null;
  totals.netPaid = r2(totals.paid - totals.charged);
  // v2.14.63 — building balances AS OF NOW (debts and credits are NOT netted per member
  // across accounts: credit on electricity does not pay the committee fee).
  totals.balanceDebt = r2(accList.reduce((sum, a) => sum + a.openDebt, 0));
  totals.balanceCredit = r2(accList.reduce((sum, a) => sum + a.credit, 0));
  totals.balanceNet = r2(totals.balanceDebt - totals.balanceCredit);
  totals.debtors = members.filter(m => m.balance.debt > 0).length;
  totals.inCredit = members.filter(m => m.balance.credit > 0).length;

  // Near-duplicate extra-account labels ("חשמל" / "חשמל-" / "חשמל ") split into two rows.
  const warnings = [];
  const loose = new Map();
  accList.forEach(a => {
    if (a.key === 'main') return;
    const k = String(a.label).replace(/[\s"'׳״\-_.]/g, '').toLowerCase();
    if (!loose.has(k)) loose.set(k, []);
    loose.get(k).push(a.label);
  });
  loose.forEach(list => { if (list.length > 1) warnings.push({ type: 'similarLabels', labels: list }); });
  // v2.14.69 — suspended without a start month → past months are exempted (legacy); ask for the date.
  const undated = [];
  (d.tenants || []).forEach(t => {
    if (crSuspensionUndated(t)) undated.push(t.name || String(t.id));
    (t.extraAccounts || []).forEach(a => { if (a.active !== false && crSuspensionUndated(a)) undated.push((t.name || t.id) + ' · ' + (a.label || 'חשבון נוסף')); });
  });
  if (undated.length) warnings.push({ type: 'suspensionNoDate', names: undated });

  members.sort((a, b) => (b.gap - a.gap) || String(a.name).localeCompare(String(b.name), 'he'));
  return {
    range: { from: months[0] || null, to: months[months.length - 1] || null, requestedFrom: reqFrom, requestedTo: reqTo, months },
    buildingStart, openMonth: mkNow,
    closedInRange: months.filter(M => c.closed.has(M)),
    accounts: accList, totals,
    monthly: [...monthly.values()].map(x => {
      const byAccount = {};
      Object.keys(x.byAccount).forEach(k => { const v = x.byAccount[k]; byAccount[k] = { label: v.label, charged: r2(v.charged), paid: r2(v.paid), covered: r2(v.covered) }; });
      return { month: x.month, charged: r2(x.charged), paid: r2(x.paid), covered: r2(x.covered), byAccount };
    }),
    members, member: detail, warnings,
    // v2.14.89 — the filter in force + every account the building has (the page's "סוג חשבון")
    account: onlyAcc,
    accountOptions: [...accountOptions.entries()].map(([key, label]) => ({ key, label }))
      .sort((x, y) => (x.key === 'main' ? -1 : y.key === 'main' ? 1 : String(x.label).localeCompare(String(y.label), 'he')))
  };
}

// ── Reminder figures (v2.14.54) — feeds the amount, prior-debt and total placeholders
// Design A (Tal, 2026-09-27): {סכום} = what is STILL OWED for the active month.
//   unpaid / reminded → the full tariff (`amount`, resolved by the caller)
//   partial           → the shortfall            (e.g. paid 100 of 230 → 130)
//   paid in full      → 0
//   suspended/exempt  → 0
// priorDebt = carried-over debt only (never the current month's shortfall — that
// was the double count: "חלקי 100/230" used to read 230 + חוב קודם 130 = 360).
// total = monthDue + priorDebt. Shared by send-one / send-all / AutoSend — never
// copied. Consumes splitCurrentMonthDebt; no new money math.
function buildReminderFigures(d, tenant, mkNow, emNow, amount) {
  // v2.14.57 — thin view over splitCurrentMonthDebt (credit-aware). `total` is
  // what the tenant owes RIGHT NOW, after any credit (was monthDue + priorDebt).
  const sp = splitCurrentMonthDebt(d, tenant, mkNow, emNow, undefined, amount);
  return {
    monthDue: sp.monthDue, priorDebt: sp.priorDebt, total: sp.owedNow,
    creditApplied: sp.creditApplied, creditLeft: sp.creditLeft,
    status: sp.emBal.status, balance: sp.emBal
  };
}

// ── {שורת_חוב_קודם} placeholder (v2.14.18) ────────────────────────
// A WHOLE prior-debt LINE ("חוב קודם: *478 ₪*"), or '' when there is no
// prior debt. Unlike the bare {חוב_קודם} (the NUMBER only), this carries its
// own label, so the line disappears entirely when debt===0 — no orphaned
// "חוב קודם:" heading left dangling for tenants who owe nothing. Same
// appear-only-when-relevant contract as {יתרה} / {פירוט_קיזוז}. Takes the
// already-computed main-account debt (calcTotalDebt) — no new debt source,
// no money math here. Shared by ALL send paths (send-one/send-all/cron) —
// never copied. NOTE: prior debt on EXTRA accounts is already shown per
// account inside {חשבונות}; this line is the MAIN-account carry-over only.
function buildPriorDebtLine(debt) {
  const n = Number(debt) || 0;
  if (n <= 0) return '';
  return 'חוב קודם: *' + n + ' ₪*';
}

// ── {שורת_זכות} placeholder (v2.14.19) ────────────────────────────
// A WHOLE credit LINE ("יתרת זכות: *X ₪*"), or '' when there is no credit.
// SYMMETRIC with buildPriorDebtLine: a tenant is either in debt or in credit,
// never both (getCreditBalance returns 0 when there is debt, calcTotalDebt
// returns 0 when there is credit), so a template may safely include BOTH the
// debt line and the credit line — only the relevant one renders. Takes the
// already-computed getCreditBalance result (always ≥ 0, rounded) — no money
// math here, no new source. Shared by ALL send paths — never copied.
function buildCreditLine(credit) {
  const n = Number(credit) || 0;
  if (n <= 0) return '';
  return 'יתרת זכות: *' + n + ' ₪*';
}

// 💳 v2.14.57 — {שורת_זכות} for the reminder paths, fed by buildReminderFigures.
// Up to two lines: the credit that was OFFSET against this bill (so the tenant
// sees why {סה"כ} is lower than {סכום} + חוב קודם), then any credit still left.
// Empty when neither applies. Formatting only — figures come from the helper.
function buildCreditLinesFig(fig) {
  const out = [];
  const applied = Number(fig && fig.creditApplied) || 0;
  if (applied > 0) out.push('קוזזה יתרת זכות: *' + applied + ' ₪*');
  const left = buildCreditLine(fig && fig.creditLeft);
  if (left) out.push(left);
  return out.join('\n');
}

// ── {פירוט_קיזוז} placeholder (v2.14.12) ──────────────────────────
// Human-readable "your payment covered X for the month and Y went to prior
// debt / credit". Reads the debtOffset that closeMonthUnpaid stamps on the
// most recent paymentHistory record. Returns '' when no offset happened, so
// an opt-in template that includes {פירוט_קיזוז} simply shows nothing for
// tenants who didn't offset debt (no forced text, respects the WA boundary).
// Shared by ALL send paths (send-one / send-all / cron) — never copied.
function buildOffsetBlock(d, tenant) {
  const history = (d.paymentHistory || {})[String(tenant.id)] || [];
  // most recent record (by month key) that carries a debtOffset
  let best = null;
  for (const r of history) {
    if (r && r.debtOffset && (!best || String(r.month) > String(best.month))) best = r;
  }
  if (!best) return '';
  // v2.14.108 — only the offset of the last CLOSED month on (same rule as the debtors-list
  // note, app tenantOffsetNotes). An old one (e.g. September's credit, used up long ago)
  // no longer goes out in every reminder. No closed month yet → the latest (as before).
  // Extra accounts need no line here: {חשבונות} already prints "קוזזה יתרת זכות" per account.
  let lastClosed = '';
  (Array.isArray(d.closedMonths) ? d.closedMonths : []).forEach(mk => { if (String(mk) > lastClosed) lastClosed = String(mk); });
  if (lastClosed && String(best.month) < lastClosed) return '';
  const o = best.debtOffset;
  const parts = [];
  if (o.priorDebtPaid > 0) parts.push('*' + o.priorDebtPaid + ' ₪* קוזזו מחוב קודם');
  if (o.newCredit > 0)     parts.push('*' + o.newCredit + ' ₪* נשמרו כיתרת זכות');
  if (!parts.length) return '';
  return 'מתוך תשלומך: *' + o.monthCharge + ' ₪* עבור דמי החודש, ו' + parts.join(', ו') + '.';
}

// Should AutoSend still remind this tenant for the current month?
// ⚠️ v2.14.30 — the rule is now "remind everyone who has NOT paid in full",
// regardless of whether a reminder (manual OR a prior auto reminder) already
// went out. A `sent_` marker used to SKIP the tenant — that was the root cause
// of "auto-send never fires": the operator would remind everyone manually from
// the תשלומים tab, which stamped `sent_` on every unpaid tenant, and the 25th
// cron then saw everyone "already reminded" and sent nothing. The whole point
// of a SCHEDULED send is that it fires on its date for every debtor, so a manual
// nudge must NOT suppress it. Double-fire of the CRON itself on the same day is
// prevented separately by the config.lastAutoSend daily guard in runAutoSendCron.
// Skip ONLY a full payment. Delegates status to calcMonthBalance — the one source.
// Does this tenant still owe on any ACTIVE, non-suspended extra account for the
// active (Hebrew) month `em`? Per-account (design 2C): an unpaid extra account is
// its own reason to remind, independent of the main account's state. Extracted
// (v2.14.36) so the suspended branch AND the new main-account-credit branch share
// ONE definition instead of two copies (CONSUME, DO NOT COMPUTE).
function tenantOwesActiveExtra(d, tenant, em) {
  // v2.14.64 (0c) — CONSUMES extraAccountSplit: "owes this month" = owedCurrent > 0
  // (after credit). Same rule as the main account (a paid month with only carried
  // debt does not trigger the auto-reminder). Fixed: credit covering the month and
  // non-billing months (quarterly/yearly) no longer trigger; a partial payment does.
  const mk = extraMonthKeyFor(d, em);
  return (tenant.extraAccounts || []).some(acc => {
    if (acc.active === false || acc.suspended === true) return false;
    const sp = extraAccountSplit(d, tenant, acc, mk, em);
    return !!sp && sp.owedCurrent > 0;
  });
}

function autoSendShouldRemind(d, tenant, mk) {
  const sentLog = d.sentLog || {};
  const month = getEffectiveMonth(d.config || {});
  // ⏸ v2.14.31 — main account suspended (exempt). The main-account charge is NOT
  // a reason to remind. But design 2C is per-account: if the tenant still has an
  // ACTIVE, non-suspended extra account that is unpaid this month, we DO remind
  // (the reminder body will contain only the extra-account line — the main line
  // is suppressed by waMessageForTenant / the suspended-main check downstream).
  if (tenant.suspended === true) {
    return tenantOwesActiveExtra(d, tenant, month);   // remind only if an extra account is still owed
  }
  const val = sentLog[tenant.id + '_' + month];
  // 💳 v2.14.36 — CREDIT-IN-ADVANCE gate (design B+1, per-account).
  // A tenant who paid ahead (e.g. 3 months in one go) has NO sentLog entry for the
  // current month, so the `!val` branch below used to treat them as an unpaid
  // debtor and remind them — even though they owe nothing. Before that branch,
  // check the AUTHORITATIVE credit balance (getCreditBalance — the same figure the
  // dashboard and portal show, with the double-count guard). If credit covers the
  // MAIN-account charge for this month, the main account is NOT a reason to remind.
  // Symmetric with the suspended branch: an active extra account that is still
  // unpaid this month is its own reason to remind (the reminder body then carries
  // only the extra-account line). Guarded so this ONLY suppresses the "silent"
  // no-sentLog case — a real partial/short payment (val present) still falls
  // through to the balance check below unchanged.
  if (!val) {
    const live0 = (tenant.customAmount) || ((d.config || {}).amount) || 300;
    const monthCharge = getExpectedAmount((d.paymentHistory || {})[String(tenant.id)] || [], mk, live0);
    const credit = getCreditBalance(mainCloseView(d, tenant, mk).d, String(tenant.id));   // v2.14.126
    if (credit >= monthCharge && monthCharge >= 0) {
      // Main account is covered by credit → remind ONLY if an extra account owes.
      return tenantOwesActiveExtra(d, tenant, month);
    }
    return true;                                    // nothing yet, no covering credit → remind (unpaid)
  }
  if (String(val).startsWith('sent_')) return true; // reminded (manual/auto) but UNPAID → still remind
  if (!sentLogIsPayment(val)) return true;          // unknown non-payment → remind
  const history = (d.paymentHistory || {})[String(tenant.id)] || [];
  const live = (tenant.customAmount) || ((d.config || {}).amount) || 300;
  const expected = getExpectedAmount(history, mk, live);
  const bal = calcMonthBalance(val, expected);
  // partial → remind for the balance. v2.14.91 — paid in full: the MAIN account is no
  // reason to remind, but an active extra account (project, insurance, …) still owed THIS
  // month is (same rule as the suspended / credit-covered branches above). Before, a member
  // who paid ועד but owed an extra account was never auto-reminded, and when EVERY member
  // had paid ועד the cron pre-check below bailed and sent nothing at all.
  if (bal.status !== 'paid') return true;
  return tenantOwesActiveExtra(d, tenant, month);
}

// ════════════════════════════════════════════════════════════════
// SECTION 11b — EXCESSIVE DEBT (חוב חריג) — v2.14.0
// ════════════════════════════════════════════════════════════════
// A tenant is "חריג" when their TOTAL owed right now (current-month shortfall
// + prior accrued debt + extra accounts) is >= config.excessDebtThreshold.
//
// ⚠️ SINGLE SOURCE OF TRUTH (v2.13.10 rule). Nothing here re-derives money.
// Every figure is read from the SAME primitives the dashboard and the portal
// already use: calcMonthBalance / getExpectedAmount for the active month,
// calcTotalDebt for the accrued total, and the extraAccounts shape that
// GET /api/accounts-status already returns. The per-month LIST below is new
// PRESENTATION over existing data — it introduces no new arithmetic.

/** Default threshold (₪) above which a debt is considered "חריג". */
const EXCESS_DEBT_DEFAULT = 1000;

/**
 * Resolve the configured excessive-debt threshold for a building.
 * @param {object} config - tenantData.config
 * @returns {number} positive threshold; falls back to EXCESS_DEBT_DEFAULT.
 */
function getExcessDebtThreshold(config) {
  const v = parseFloat((config || {}).excessDebtThreshold);
  return (isFinite(v) && v > 0) ? v : EXCESS_DEBT_DEFAULT;
}

/**
 * Month-by-month unpaid detail for ONE tenant, main account + extra accounts.
 *
 * ⚠️ Reads only: sentLog (source of truth for what arrived), the FROZEN
 * paymentHistory.amount via getExpectedAmount (source of truth for what was
 * due), and calcMonthBalance to classify. It never calls resolveTariffRate —
 * the v2.13.16/v2.13.28 contract says read paths trust the frozen amount.
 *
 * @param {object} d        - tenant data file
 * @param {object} tenant   - the tenant object
 * @param {string} mkNow    - active month key 'YYYY-MM'
 * @returns {{months:Array,accounts:Array,monthsTotal:number,accountsTotal:number}}
 *   months[]   = [{monthKey, hebMonth, expected, paidAmount, shortfall, status}]
 *   accounts[] = [{label, months:[{monthKey,hebMonth,amount}], openingDebt, total}]
 */
function buildDebtDetail(d, tenant, mkNow) {
  { const _m = mainCloseView(d, tenant, mkNow); if (_m.d !== d) { d = Object.assign({}, d, { closedMonths: _m.d.closedMonths, paymentHistory: Object.assign({}, d.paymentHistory, _m.d.paymentHistory) }); tenant = _m.t; } }   // v2.14.126
  const tid     = String(tenant.id);
  const sentLog = d.sentLog || {};
  const history = (d.paymentHistory || {})[tid] || [];
  const live    = tenant.customAmount || ((d.config || {}).amount) || 300;
  const year    = parseInt(String(mkNow).split('-')[0]);
  const months  = [];
  // ⏸ v2.14.55 — suspended main account: the ACTIVE month is exempt (same rule as
  // splitCurrentMonthDebt / design 3A), so it must not be itemised in (a) or (c).
  // Prior months and openingDebt are still listed — they are real debt.
  const suspendedNow = (tenant.suspended === true);

  // (a) months that HAVE a sentLog entry but are unpaid / short-paid.
  Object.keys(sentLog).forEach(key => {
    if (key.includes('__acc__')) return;
    const sep = key.lastIndexOf('_');
    if (sep < 0 || String(key.slice(0, sep)) !== tid) return;
    const heb = key.slice(sep + 1);
    const idx = HEBREW_MONTHS.indexOf(heb);
    if (idx < 0) return;                                  // legacy/ISO key — skip
    const mKey = sentLogMonthKey(heb, sentLog[key], year + '-12', history);   // v2.14.125
    if (suspendedNow && mKey === mkNow) return;            // ⏸ active month exempt
    const expected = getExpectedAmount(history, mKey, live);
    const bal = calcMonthBalance(sentLog[key], expected);
    if (bal.status === 'paid' || bal.credit > 0) return;   // nothing owed for this month
    months.push({
      monthKey: mKey, hebMonth: heb,
      expected: bal.expected, paidAmount: bal.paidAmount,
      shortfall: bal.status === 'partial' ? bal.shortfall : bal.expected,
      status: bal.status
    });
  });

  // (b) accrued unpaid rows that have NO sentLog entry (written by
  //     closeMonthUnpaid / unpaid_rollover). Skip wa_sent (a reminder is not a charge).
  const seen = new Set(months.map(m => m.monthKey));
  history.filter(r => !r.paid && r.type !== 'wa_sent' && !seen.has(r.month))
         .forEach(r => {
    const idx = parseInt(String(r.month).split('-')[1]) - 1;
    months.push({
      monthKey: r.month,
      hebMonth: HEBREW_MONTHS[idx] || r.month,
      expected: parseFloat(r.amount) || 0, paidAmount: 0,
      shortfall: parseFloat(r.amount) || 0, status: 'unpaid'
    });
  });

  // (c) the ACTIVE month when it is owed but has neither a sentLog entry nor a
  //     history row yet (closeMonthUnpaid has not run for it). calcTotalDebt
  //     omits it too, which is exactly why the dashboard adds
  //     currentBalance.shortfall on top — see the v2.13.31 rule. Without this
  //     the itemised list would silently under-report the very month being
  //     chased (₪230 present in the total, absent from the letter).
  if (!suspendedNow && !months.some(m => m.monthKey === mkNow)) {
    const expNow = getExpectedAmount(history, mkNow, live);
    const balNow = calcMonthBalance(sentLog[tid + '_' + getEffectiveMonth(d.config || {})], expNow);
    if (balNow.status !== 'paid' && balNow.credit <= 0) {
      const owedNow = balNow.status === 'partial' ? balNow.shortfall : balNow.expected;
      if (owedNow > 0) months.push({
        monthKey: mkNow, hebMonth: getEffectiveMonth(d.config || {}),
        expected: balNow.expected, paidAmount: balNow.paidAmount,
        shortfall: owedNow, status: balNow.status
      });
    }
  }

  months.sort((a, b) => String(a.monthKey).localeCompare(String(b.monthKey)));

  // (d) openingDebt is carried-forward debt with NO month attribution — it
  //     cannot be itemised per month, but it MUST appear or the itemised lines
  //     will not add up to the total the tenant is being chased for.
  const openingDebt = Math.max(0, parseFloat(tenant.openingDebt) || 0);

  // (e) extra accounts — v2.14.64 (0c): CONSUMES extraAccountSplit. total == the
  // account's owedNow (the same number the report, portal and WA show). Itemised:
  // unpaid not-yet-closed months + this month's due (billing months only; exempt when
  // suspended; shortfall when partial) + carried debt, minus a credit offset line when
  // the account carries credit — so the lines always add up to the total.
  const em = getEffectiveMonth(d.config || {});
  const accounts = [];
  const r2e = n => Math.round(n * 100) / 100;
  for (const acc of (tenant.extraAccounts || [])) {
    const sp = extraAccountSplit(d, tenant, acc, mkNow, em);
    if (!sp || !(sp.owedNow > 0)) continue;
    const phKey = tid + '__acc__' + acc.id;
    const accHist = (d.paymentHistory || {})[phKey] || [];
    const accMonths = accHist
      .filter(r => !r.paid && r.type !== 'wa_sent' && r.month !== mkNow)
      .map(r => ({
        monthKey: r.month,
        hebMonth: HEBREW_MONTHS[parseInt(String(r.month).split('-')[1]) - 1] || r.month,
        amount: parseFloat(r.amount) || 0
      }));
    if (sp.monthDue > 0) accMonths.push({ monthKey: mkNow, hebMonth: em, amount: sp.monthDue });
    const openingDebt = Math.max(0, sp.banked);
    const listed = r2e(accMonths.reduce((s, m) => s + m.amount, 0) + openingDebt);
    const creditApplied = r2e(Math.max(0, listed - sp.owedNow));
    accMonths.sort((a, b) => String(a.monthKey).localeCompare(String(b.monthKey)));
    const row = { label: acc.label || 'חשבון נוסף', months: accMonths, openingDebt, total: sp.owedNow };
    if (creditApplied > 0) row.creditApplied = creditApplied;
    accounts.push(row);
  }

  return {
    months, accounts, openingDebt,
    monthsTotal:   Math.round((months.reduce((s, m) => s + m.shortfall, 0) + openingDebt) * 100) / 100,
    accountsTotal: Math.round(accounts.reduce((s, a) => s + a.total, 0) * 100) / 100
  };
}

/**
 * Build the list of tenants whose total owed >= threshold.
 *
 * ⚠️ `owed` is computed with the SAME expression as the dashboard's
 * buildTenantStatusRows() / computeCollectionBreakdown() in app.html:
 *     current-month shortfall + priorDebt + extra accounts.
 * If that expression ever changes, change it here too (see the v2.13.31/32
 * lesson — two copies of a debt split is how the card and its list diverged).
 *
 * @param {object} d - tenant data file
 * @returns {{threshold:number, rows:Array}}
 */
function buildExcessDebtRows(d) {
  const mkNow = getMonthKey(d.config || {});
  const emNow = getEffectiveMonth(d.config || {});
  const threshold = getExcessDebtThreshold(d.config);
  const rows = [];
  for (const tenant of (d.tenants || [])) {
    const tid  = String(tenant.id);
    // v2.14.55 — consumes the SAME split as /api/data and the WA send paths
    // (splitCurrentMonthDebt). The old inline copy had no suspension handling, so
    // a suspended (exempt) tenant was listed with the full active-month tariff as
    // "current" debt and could be chased for a month they do not owe.
    const split = splitCurrentMonthDebt(d, tenant, mkNow, emNow);
    // 💳 v2.14.57 — credit-aware parts (sum == split.owedNow).
    const priorDebt = split.owedPrior;
    const currentMonthDebt = split.owedCurrent;                                      // exempt → 0
    const creditApplied = split.creditApplied;

    const detail = buildDebtDetail(d, tenant, mkNow);
    const owed = Math.round((currentMonthDebt + priorDebt + detail.accountsTotal) * 100) / 100;
    if (owed < threshold) continue;
    rows.push({
      id: tid, name: tenant.name || '(ללא שם)',
      phone: tenant.phone || '', email: tenant.email || '',
      apartment: tenant.apartment || '',
      currentMonthDebt, priorDebt, creditApplied,
      extrasTotal: detail.accountsTotal,
      owed,
      // ⚠️ v2.14.1 — openingDebt MUST ride on the row, not only inside `detail`.
      // It is carried-forward debt with no month attribution, so it appears in
      // no month line, and was missing from BOTH the modal and the letter
      // (the letter's caller rebuilt a partial detail object) — so לימור's
      // ₪1380 sat in her total with nothing accounting for it.
      openingDebt: detail.openingDebt,
      months: detail.months, accounts: detail.accounts,
      alerts: Array.isArray(tenant.excessDebtAlerts) ? tenant.excessDebtAlerts : []
    });
  }
  rows.sort((a, b) => b.owed - a.owed);
  return { threshold, rows };
}

/**
 * Render the {פירוט_חוב} placeholder — a month-by-month plain-text breakdown
 * used by the WhatsApp / email / letter alert. Pure formatting over
 * buildDebtDetail(); no money is computed here.
 * @returns {string} '' when nothing is owed.
 */
function buildDebtDetailBlock(detail) {
  const lines = [];
  for (const m of (detail.months || [])) {
    lines.push(m.status === 'partial'
      ? `• ${m.hebMonth}: שולם ${m.paidAmount} ₪ מתוך ${m.expected} ₪ — נותר *${m.shortfall} ₪*`
      : `• ${m.hebMonth}: *${m.shortfall} ₪*`);
  }
  if ((detail.openingDebt || 0) > 0) {
    lines.push(`• חוב התחלתי / פתוח: *${detail.openingDebt} ₪*`);
  }
  // 💳 v2.14.57 — credit offset, so the itemised lines add up to the total.
  if ((detail.creditApplied || 0) > 0) {
    lines.push(`• קוזזה יתרת זכות: *-${detail.creditApplied} ₪*`);
  }
  for (const a of (detail.accounts || [])) {
    lines.push(`• ${a.label}:`);
    for (const m of a.months) lines.push(`   ◦ ${m.hebMonth}: *${m.amount} ₪*`);
    if (a.openingDebt > 0) lines.push(`   ◦ חוב קודם: *${a.openingDebt} ₪*`);
    if ((a.creditApplied || 0) > 0) lines.push(`   ◦ קוזזה יתרת זכות: *-${a.creditApplied} ₪*`);   // v2.14.64
  }
  return lines.length ? lines.join('\n') : '';
}

/** Default template for the excessive-debt alert (used when none is configured). */
const EXCESS_DEBT_DEFAULT_TEMPLATE =
  'שלום {שם},\n\n' +
  'ברישומי הוועד מופיע חוב פתוח על סך *{סה"כ_חוב} ₪*.\n\n' +
  'פירוט החוב:\n{פירוט_חוב}\n\n' +
  'נודה להסדרת התשלום בהקדם. אם ההודעה אינה תואמת את רישומיך, נשמח שתיצור קשר.\n\n' +
  'בברכה,\nועד הבית';
// v2.14.124 — "ועד" as the main account's name in a fixed text; same rules as feeText in app.html.
function feeText(cfg, s) {
  const M = getLabels(cfg || {}).mainAccount;
  if (M === 'ועד בית') return String(s);
  return String(s).replace(/מקופת הוועד/g, 'מהקופה הכללית').replace(/לקופת הוועד/g, 'לקופה הכללית')
    .replace(/דמי[ -]ועד רגילים|דמי הוועד הרגילים|דמי[ -]ה?וו?עד(?![א-ת])/g, () => M)
    .replace(/(^|[^א-ת„"])([לבמ]?)ה?וו?עד(?![א-ת”“"]| בית| הבית)/g, (w, before, pre) => before + pre + M);
}
// v2.14.123 — the default follows the organisation (config labels): any body but ועד הבית gets
// a neutral first line and its own signature. A saved template is never changed.
function excessDefaultTemplate(cfg) {
  const body = getLabels(cfg || {}).body;
  if (body === 'ועד הבית') return EXCESS_DEBT_DEFAULT_TEMPLATE;
  return EXCESS_DEBT_DEFAULT_TEMPLATE.replace('ברישומי הוועד', 'ברישומינו').replace(/ועד הבית$/, () => body);
}

/**
 * Compose the alert message for one excessive-debt row.
 * Reuses the shared placeholder helpers — never a copy of send logic.
 */
function buildExcessDebtMessage(d, tenant, row, tmpl, tenantDataId) {
  const template = tmpl || (d.config || {}).excessDebtTemplate || excessDefaultTemplate(d.config);
  const month = getEffectiveMonth(d.config || {});
  // ⚠️ v2.14.1 — pass openingDebt through. Rebuilding a PARTIAL object here
  // ({months, accounts} only) silently dropped the carried-forward debt from the
  // letter, so the message read "סה״כ 1610 ₪" above a list totalling 230 ₪.
  // Caught by the live-server test, not by the helper tests — those exercised
  // buildDebtDetailBlock directly and never saw this hand-built literal.
  // Prefer spreading the row over enumerating fields.
  const detailBlock = buildDebtDetailBlock({
    months: row.months, accounts: row.accounts, openingDebt: row.openingDebt,
    creditApplied: row.creditApplied
  });
  const portalUrl = (template.includes('{לינק_פורטל}') && tenantDataId)
    ? getOrCreatePortalUrl(tenantDataId, tenant.id, tenant.name)
    : '';
  // Credit placeholders: a tenant ON the חריגים list has debt, so credit is 0
  // here — but wire them anyway so a stray {שורת_זכות}/{יתרת_זכות} in the letter
  // template renders empty/0 rather than leaking the literal placeholder text.
  const exCredit = getCreditBalance(mainCloseView(d, tenant, getMonthKey(d.config || {})).d, tenant.id);   // v2.14.126
  return template
    .replace(/{שם}/g, tenant.name || '')
    .replace(/{חודש}/g, month)
    .replace(/{סה"כ_חוב}/g, row.owed)
    .replace(/{סה״כ_חוב}/g, row.owed)
    .replace(/{פירוט_חוב}/g, detailBlock)
    .replace(/{שורת_חוב_קודם}/g, buildPriorDebtLine(row.priorDebt))
    .replace(/{חוב_קודם}/g, row.priorDebt > 0 ? row.priorDebt : 0)
    .replace(/{שורת_זכות}/g, buildCreditLine(exCredit))
    .replace(/{יתרת_זכות}/g, exCredit > 0 ? exCredit : 0)
    .replace(/{לינק_פורטל}/g, portalUrl);
}

// GET /api/excess-debt — the "חייבים חריגים" list + the active threshold.
app.get('/api/excess-debt', authMiddleware, (req, res) => {
  try {
    const d = loadTenantData(req.user.tenantId);
    const out = buildExcessDebtRows(d);
    res.json({ ok: true, threshold: out.threshold, month: getEffectiveMonth(d.config || {}), rows: out.rows });
  } catch (e) {
    console.error('[excess-debt]', e.message);
    res.json({ ok: false, error: e.message });
  }
});

// POST /api/excess-debt/preview — rendered message for ONE tenant (no send, no write).
app.post('/api/excess-debt/preview', authMiddleware, (req, res) => {
  try {
    const { tenantId, template } = req.body || {};
    const d = loadTenantData(req.user.tenantId);
    const row = buildExcessDebtRows(d).rows.find(r => String(r.id) === String(tenantId));
    if (!row) return res.json({ ok: false, error: 'ה' + getLabels((d && d.config) || {}).person + ' אינו ברשימת החריגים' });
    const tenant = d.tenants.find(t => String(t.id) === String(tenantId));
    res.json({ ok: true, message: buildExcessDebtMessage(d, tenant, row, template, req.user.tenantId), row });
  } catch (e) {
    console.error('[excess-debt/preview]', e.message);
    res.json({ ok: false, error: e.message });
  }
});

// POST /api/excess-debt/send — send the alert via WhatsApp or email and STAMP the tenant.
//
// ⚠️ Deliberately does NOT touch sentLog, paymentHistory, openingDebt or any
// tariff table. An alert is a NOTIFICATION, not a payment event — recording it
// in sentLog would mark the month "reminded" and suppress the real AutoSend
// reminder. The only write is the tenant's own excessDebtAlerts[] audit trail.
app.post('/api/excess-debt/send', authMiddleware, async (req, res) => {
  const { tenantId, channel, template } = req.body || {};
  if (!tenantId || !channel) return res.json({ ok: false, error: 'חסרים פרטים' });
  try {
    const d = loadTenantData(req.user.tenantId);
    const row = buildExcessDebtRows(d).rows.find(r => String(r.id) === String(tenantId));
    if (!row) return res.json({ ok: false, error: 'ה' + getLabels((d && d.config) || {}).person + ' אינו ברשימת החריגים' });
    const tenant = d.tenants.find(t => String(t.id) === String(tenantId));
    const msg = buildExcessDebtMessage(d, tenant, row, template, req.user.tenantId);

    if (channel === 'wa') {
      if (!tenant.phone) return res.json({ ok: false, error: 'ל' + getLabels((d && d.config) || {}).person + ' אין מספר טלפון' });
      await sendWaMsg(req.user.tenantId, tenant.phone, msg);
    } else if (channel === 'email') {
      if (!tenant.email) return res.json({ ok: false, error: 'ל' + getLabels((d && d.config) || {}).person + ' אין כתובת מייל' });
      await sendBuildingMail(req.user.tenantId, tenant.email, 'הודעה על חוב פתוח — ' + getLabels((d && d.config) || {}).body, escHtmlSrv(msg).replace(/\n/g, '<br>'));
    } else if (channel !== 'letter') {
      return res.json({ ok: false, error: 'ערוץ לא מוכר' });
    }

    // Audit trail on the tenant card (full history — date + channel + debt at the time).
    const entry = { date: new Date().toISOString(), channel, amount: row.owed };
    const tenants = (d.tenants || []).map(t => String(t.id) === String(tenantId)
      ? { ...t, excessDebtAlerts: [...(Array.isArray(t.excessDebtAlerts) ? t.excessDebtAlerts : []), entry] }
      : t);
    saveTenantData(req.user.tenantId, { tenants });
    res.json({ ok: true, sentAt: entry.date, channel, amount: row.owed });
  } catch (e) {
    console.error('[excess-debt/send]', e.message);
    res.json({ ok: false, error: e.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════
// v2.14.79 (1ו, ז7-A) — composeReminder: the ONE reminder composer. Until v2.14.78 the
// same .replace() chain was copied in /api/send/:id, /api/send-all and doAutoSend, so a
// new placeholder meant three edits (and three chances to drift). The chain below is
// the v2.14.78 chain BYTE-FOR-BYTE, in the same order, with the same side effects
// (getOrCreatePortalUrl only when the template asks for {לינק_פורטל}); a golden test
// runs a frozen copy of the old chain against it. The ONE addition, at the END:
//   {סה"כ_כולל} (ז2-A) = {סה"כ} (main, after credit) + Σ owedNow of the lines that
//   {חשבונות} shows (buildAccountsBlock.total). {סה"כ} itself is unchanged.
// Formatting only — every figure comes from buildReminderFigures / buildAccountsBlock.
// Callers keep their own sentLog / recordPayment / send logic (untouched).
// ctx: { tenantDataId, month (Hebrew, effective), mk ('YYYY-MM'), amount (Column A rate) }
// ══════════════════════════════════════════════════════════════════════════
function composeReminder(d, tenant, tmpl, ctx) {
  const fig = buildReminderFigures(d, tenant, ctx.mk, ctx.month, ctx.amount);
  const acc = buildAccountsBlock(d, tenant, ctx.month);
  const portalUrl = tmpl.includes('{לינק_פורטל}')
    ? getOrCreatePortalUrl(ctx.tenantDataId, tenant.id, tenant.name)
    : '';
  const balanceLine = buildBalanceLine(d, tenant, ctx.mk);
  const grandTotal = Math.round(((Number(fig.total) || 0) + (Number(acc.total) || 0)) * 100) / 100;
  const msg = tmpl
    .replace(/{שם}/g, tenant.name)
    .replace(/{חודש}/g, ctx.month)
    .replace(/{סכום}/g, fig.monthDue)
    .replace(/{שורת_חוב_קודם}/g, buildPriorDebtLine(fig.priorDebt))
    .replace(/{חוב_קודם}/g, fig.priorDebt > 0 ? fig.priorDebt : 0)
    .replace(/{שורת_זכות}/g, buildCreditLinesFig(fig))
    .replace(/{יתרת_זכות}/g, fig.creditLeft > 0 ? fig.creditLeft : 0)
    .replace(/{סה"כ}/g, fig.total)
    .replace(/{חשבונות}/g, acc.block)
    .replace(/{יתרה}/g, balanceLine)
    .replace(/{פירוט_קיזוז}/g, buildOffsetBlock(d, tenant))
    .replace(/{לינק_פורטל}/g, portalUrl)
    .replace(/{סה"כ_כולל}/g, grandTotal);
  return { msg, fig, accountsBlock: acc.block, accountsTotal: acc.total, grandTotal };
}

// v2.14.79 (1ו, ז4-A) — does the reminder template show the extra accounts? Returns
// null for a building where no member has an active extra account (→ /api/data and the
// page stay byte-identical). Otherwise { covered, owing }: covered = the template has
// {חשבונות} or {סה"כ_כולל}; owing = members whose {חשבונות} would show a line right now
// (they would get a reminder that does not mention it). Read-only; nothing is changed.
const REMINDER_DEFAULT_TEMPLATE = 'שלום {שם}!\nתזכורת לתשלום ועד הבית לחודש {חודש}.\nהסכום: *{סכום} ₪*\n\nתודה!';
function reminderAccountsGap(d) {
  const tenants = (d && d.tenants) || [];
  const hasExtras = tenants.some(t => (t.extraAccounts || []).some(a => a && a.active !== false));
  if (!hasExtras) return null;
  const tmpl = String(((d.config || {}).template) || REMINDER_DEFAULT_TEMPLATE);
  const covered = tmpl.includes('{חשבונות}') || tmpl.includes('{סה"כ_כולל}');
  const em = getEffectiveMonth(d.config || {});
  let owing = 0;
  for (const t of tenants) {
    if (!(t.extraAccounts || []).length) continue;
    if (buildAccountsBlock(d, memberMessageSplit(d, t).mainTenant, em).total > 0) owing++;   // v2.14.85 (ל4) — the MAIN message only
  }
  return { covered, owing };
}

// v2.14.79 (1ו, ז5-A) — per member, for the payments-tab \"WA לחייבים בחשבון X\" selector:
// the DEFINITION ids (templateId, lazy name link via accTemplateFor) of the extra accounts
// this member still owes THIS month — the same rule as tenantOwesActiveExtra (active, not
// suspended, owedCurrent > 0 after credit). An account not linked to a definition is not
// selectable (it shows in 🩺). CONSUME: the page filters on this list, never on money.
function remindAccountIds(d, tenant, mk, em) {
  const tpls = Array.isArray(d.accountTemplates) ? d.accountTemplates : [];
  const out = [];
  for (const acc of (tenant.extraAccounts || [])) {
    if (!acc || acc.active === false || acc.suspended === true) continue;
    const sp = extraAccountSplit(d, tenant, acc, mk, em);
    if (!sp || !(sp.owedCurrent > 0)) continue;
    const tpl = accTemplateFor(acc, tpls);
    if (tpl && tpl.id && !out.includes(tpl.id)) out.push(tpl.id);
  }
  return out;
}

// ══════════════════════════════════════════════════════════════════════════
// v2.14.85 (1ו2) — a SEPARATE message per extra account to the PAYER phone (נווה ים).
// Locked (Tal, 2026-11-09, ל1–ל10 all A; spec ה5-ב, ה12-ב, ה13-א):
//  ל1 an account leaves the main message ONLY when its definition is "separate" AND its
//     payer phone (normalized like sendWaMsg) differs from the member's main phone; same
//     phone → it stays a line of {חשבונות} in the main message (ה12-ב: a member who pays
//     everything gets ONE message).
//  ל2 the switch lives on the DEFINITION: tpl.notify = {mode:'separate'}; absent = merged
//     (every other building byte-identical). Unlinked account → merged.
//  ל3 ONE building template config.payerTemplate (default below) for a message that may
//     group several accounts: {שם} payer, {שם_חבר}, {חודש}, {חשבונות} (the group only),
//     {סה"כ} (Σ owedNow of the group). No portal link (the member's portal shows his own
//     accounts) — {לינק_פורטל} is removed from it.
//  ל4 the main message is composed for a SHALLOW COPY of the member whose extraAccounts
//     omit the routed ones → composeReminder / buildAccountsBlock / autoSendShouldRemind
//     run UNCHANGED (byte-identical) on it.
//  ל5 main decision = autoSendShouldRemind(copy); payer decision = tenantOwesActiveExtra over
//     the group (active, not suspended, owedCurrent > 0). Carried debt alone never sends.
//  ל6 delivered payer message → 'sent_<ISO>' on tid__acc__<id>_<month> of each account in
//     it (never over a payment); NO paymentHistory record (closeExtraAccountsUnpaid finds
//     the month with find() and does not skip wa_sent).
//  ל9 grouping is per member only.
// ══════════════════════════════════════════════════════════════════════════
// v2.14.90 — default names the unit ({דירה}) and shows project progress ({התקדמות}); Tal 12.11.
const PAYER_DEFAULT_TEMPLATE = 'שלום {שם}!\nתזכורת לתשלום עבור {דירה} לחודש {חודש}:{חשבונות}{התקדמות}\nסה"כ לתשלום לחודש {חודש}: *{סה"כ} ₪*\n\nתודה!';

// Same normalization as sendWaMsg (digits, leading 0 → 972) — used only to compare phones.
function waPhoneKey(phone) {
  let s = String(phone || '').replace(/\D/g, '');
  if (s.startsWith('0')) s = '972' + s.slice(1);
  return s;
}

// ל2 — is this account's definition set to "separate message to the payer"?
function accNotifySeparate(d, acc) {
  const tpl = accTemplateFor(acc, Array.isArray(d && d.accountTemplates) ? d.accountTemplates : []);
  return !!(tpl && tpl.notify && tpl.notify.mode === 'separate');
}

// Name for {שם} of a payer message: the payer slot's name, else the member's name.
function payerNameFor(tenant, acc, d) {
  const r = payerSlotResolve(d || { tenants: [] }, tenant, acc && acc.payer === 'tenant' ? 'tenant' : 'owner');   // v2.14.105 — links
  return r.name || String(tenant.name || '');
}

// ל1 / ל4 / ל9 — split ONE member into the main message (a shallow copy without the routed
// accounts) and payer groups { phone, key, name, accounts[] } keyed by normalized phone.
// No routed account → { routed:false, mainTenant: tenant (the SAME object) }.
function memberMessageSplit(d, tenant) {
  const mainKey = waPhoneKey(tenant && tenant.phone);
  const keep = [], groups = [], byKey = {};
  for (const acc of ((tenant && tenant.extraAccounts) || [])) {
    // v2.14.86 (P1, Tal 10.11.2026 — A) — a PROJECT account is always its own message, also
    // when the payer's phone IS the main phone (otherwise autoSendShouldRemind would skip a
    // member who paid the ועד but not the installment). Other accounts: ל1 unchanged.
    const proj = !!acc && accIsProject(d, acc);
    if (!acc || acc.active === false || (!proj && !accNotifySeparate(d, acc))) { keep.push(acc); continue; }
    const phone = resolvePayerPhone(tenant, acc, d);
    const k = waPhoneKey(phone);
    if (!k || (k === mainKey && !proj)) { keep.push(acc); continue; }
    if (!byKey[k]) { byKey[k] = { phone, key: k, name: payerNameFor(tenant, acc, d), accounts: [] }; groups.push(byKey[k]); }
    byKey[k].accounts.push(acc);
  }
  if (!groups.length) return { routed: false, mainTenant: tenant, groups: [] };
  return { routed: true, mainTenant: Object.assign({}, tenant, { extraAccounts: keep }), groups };
}

// ל3 — the payer message. Figures = buildAccountsBlock over the group (CONSUME).
// v2.14.90 — {דירה}: the org's unit word + the member's unit ("דירה 6"); no unit → member name.
function payerUnitText(d, tenant) {
  const num = String(tenant.aptNumber || tenant.gushChelka || tenant.propertyLabel || '').trim();
  if (!num) return String(tenant.name || '');
  return (getLabels((d && d.config) || {}).unit || 'דירה') + ' ' + num;
}
// v2.14.90 — {התקדמות}: one "📊" line per ACTIVE project account in the message. Figures
// are CONSUMED from projectMemberView (the same view the payments tab shows); '' otherwise.
function payerProgressText(d, tenant, accounts, mk, em) {
  const cfg = (d && d.config) || {};
  const mkX = mk || getMonthKey(cfg), emX = em || getEffectiveMonth(cfg);
  let out = '';
  for (const acc of (accounts || [])) {
    if (!acc || !accIsProject(d, acc)) continue;
    const v = projectMemberView(d, tenant, acc, mkX, emX);
    if (!v || !(v.total > 0) || v.status !== 'active') continue;
    out += '\n📊 ' + (acc.label || 'פרויקט') + ': שולם ₪' + v.paid + ' מתוך ₪' + v.total + ' · נותר לתשלום ₪' + v.remaining +
      (v.left > 1 ? ' · נותרו ' + v.left + ' תשלומים' : v.left === 1 ? ' · נותר תשלום אחרון' : '');
  }
  return out;
}

function composePayerMessage(d, tenant, group, tmpl, ctx) {
  const pseudo = Object.assign({}, tenant, { extraAccounts: group.accounts });
  const acc = buildAccountsBlock(d, pseudo, ctx.month);
  const msg = String(tmpl || PAYER_DEFAULT_TEMPLATE)
    .replace(/{דירה}/g, payerUnitText(d, tenant))
    .replace(/{התקדמות}/g, payerProgressText(d, tenant, group.accounts, ctx.mk, ctx.month))
    .replace(/{שם_חבר}/g, String(tenant.name || ''))
    .replace(/{שם}/g, group.name)
    .replace(/{חודש}/g, ctx.month)
    .replace(/{חשבונות}/g, acc.block)
    .replace(/{סה"כ_כולל}/g, acc.total)
    .replace(/{סה"כ}/g, acc.total)
    .replace(/{לינק_פורטל}/g, '');
  return { msg, block: acc.block, total: acc.total };
}

// ל7 — every message ONE member gets this month, in send order (main first).
// ctx: { tenantDataId, month, mk, amount, mainTmpl, payerTmpl }
function planMemberMessages(d, tenant, ctx) {
  const sp = memberMessageSplit(d, tenant);
  const main = composeReminder(d, sp.mainTenant, ctx.mainTmpl, ctx);
  const out = [{ kind: 'main', phone: tenant.phone, name: tenant.name, msg: main.msg, accIds: [], tplIds: [],
    total: main.grandTotal, shouldRemind: autoSendShouldRemind(d, sp.mainTenant, ctx.mk) }];
  const tpls = Array.isArray(d.accountTemplates) ? d.accountTemplates : [];
  for (const g of sp.groups) {
    const pm = composePayerMessage(d, tenant, g, ctx.payerTmpl, ctx);
    const pseudo = Object.assign({}, tenant, { extraAccounts: g.accounts });
    out.push({ kind: 'payer', phone: g.phone, name: g.name, msg: pm.msg,
      accIds: g.accounts.map(a => a.id),
      tplIds: g.accounts.map(a => { const t = accTemplateFor(a, tpls); return t && t.id; }).filter(Boolean),
      labels: g.accounts.map(a => a.label),
      total: pm.total, shouldRemind: tenantOwesActiveExtra(d, pseudo, ctx.month) });
  }
  return out;
}

// ל6 — mark the accounts of a delivered payer message (never over a payment).
function markPayerSent(d, tenant, accIds, month, iso) {
  if (!d.sentLog) d.sentLog = {};
  let n = 0;
  for (const id of (accIds || [])) {
    const k = String(tenant.id) + '__acc__' + id + '_' + month;
    if (sentLogIsPayment(d.sentLog[k])) continue;
    d.sentLog[k] = 'sent_' + (iso || new Date().toISOString());
    n++;
  }
  return n;
}

// ל7 — which messages a send path delivers for a member that HAS a payer message.
//   'all'    (📱 שלח, WA לכולם): main only if it has something to pay (v2.14.97) + each payer message with a line; nothing to pay anywhere → main
//   'remind' (WA למי שלא שילם, automatic): every message whose own rule says remind
//   'acc'    (WA לחייבים בחשבון X): the payer message holding X, else the main message
function pickMemberMessages(msgs, scope, tplId) {
  if (scope === 'remind') return msgs.filter(m => m.shouldRemind);
  if (scope === 'acc') {
    const g = msgs.find(m => m.kind === 'payer' && tplId && m.tplIds.includes(tplId));
    return g ? [g] : [msgs[0]];
  }
  // v2.14.97 (Tal 16.11) — CHANGED ON PURPOSE (was ל7 "main always", 9.11 — before P1 made a
  // project ALWAYS its own message): the main message goes only when it has something to pay
  // (total > 0). A member who paid / is suspended from the ועד but owes the project got
  // "ועד בית: 0 ₪ · סה"כ לתשלום: 0". Nothing to pay anywhere → the main message, as before
  // (the page asks "אין לו מה לשלם — לשלוח בכל זאת?" first).
  const payers = msgs.filter(m => m.kind === 'payer' && m.total > 0);
  if (!payers.length) return [msgs[0]];
  return (msgs[0].total > 0 ? [msgs[0]] : []).concat(payers);
}

// Delivers the picked messages of ONE routed member. Main message = the SAME bookkeeping as
// the existing paths (sentLog 'sent_' unless a payment, recordPayment wa_sent); payer
// message = markPayerSent only. Caller saves. Returns counts + the first error.
async function sendRoutedMember(d, tenant, msgs, ctx, opts) {
  opts = opts || {};
  const pick = pickMemberMessages(msgs, opts.scope || 'all', opts.tplId);
  let sent = 0, payerSent = 0, failed = 0, error = '';
  for (let i = 0; i < pick.length; i++) {
    const m = pick[i];
    if (i > 0 && opts.delayMs) await new Promise(r => setTimeout(r, opts.delayMs));
    try {
      await sendWaMsg(ctx.tenantDataId, m.phone, m.msg);
      if (m.kind === 'main') {
        const key = tenant.id + '_' + ctx.month;
        if (!sentLogIsPayment(d.sentLog[key])) d.sentLog[key] = 'sent_' + new Date().toISOString();
        recordPayment(d, String(tenant.id), ctx.mk, 'wa_sent', ctx.amount, tenant.name);
      } else {
        markPayerSent(d, tenant, m.accIds, ctx.month);
        payerSent++;
      }
      sent++;
    } catch (e) {
      failed++;
      if (!error) error = e.message || 'שגיאה לא ידועה';
    }
  }
  return { planned: pick.length, sent, payerSent, failed, error };
}

// /api/data view (only for a member that HAS a payer message): what the page needs to
// count and filter — never money it re-derives (CONSUME).
function payerSplitView(msgs) {
  return msgs.filter(m => m.kind === 'payer').map(m => ({
    phone: m.phone, name: m.name, tplIds: m.tplIds, labels: m.labels, total: m.total, shouldRemind: m.shouldRemind
  }));
}

// 💳 member modal (GET /api/tenant-accounts): where this account's reminder goes.
function accNotifyText(d, tenant, acc) {
  const proj = !!acc && accIsProject(d, acc);   // v2.14.86 (P1) — a project is always a separate message
  if (!acc || acc.active === false || (!proj && !accNotifySeparate(d, acc))) return '';
  const phone = resolvePayerPhone(tenant, acc, d);
  const k = waPhoneKey(phone);
  if (!k) return '📨 הודעה נפרדת — אין טלפון';
  if (proj && k === waPhoneKey(tenant.phone)) return '📨 הודעה נפרדת לטלפון הראשי (פרויקט)';
  if (k === waPhoneKey(tenant.phone)) return '📨 בהודעה הראשית (טלפון המשלם = הטלפון הראשי)';
  return '📨 הודעה נפרדת לטלפון ' + phone + ' (' + payerNameFor(tenant, acc, d) + ')';
}

// Send to single tenant
app.post('/api/send/:id', authMiddleware, async (req, res) => {
  const d      = loadTenantData(req.user.tenantId);
  const tenant = d.tenants.find(t => String(t.id) === req.params.id);
  if (!tenant) return res.json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });
  const month  = getEffectiveMonth(d.config);
  const globalAmount = (d.config||{}).amount || 300;
  const mk     = getMonthKey(d.config);
  // Column A: reminder amount = current-month tariff (personal override -> default
  // -> legacy customAmount). No seeding here (read/display path); absent tables
  // fall back to customAmount, preserving pre-v2.13.16 behavior exactly.
  const amount = resolveTariffRate(tenant, d.defaultTariffs, mk, tenant.customAmount || globalAmount);
  const tmpl   = (d.config||{}).template || 'שלום {שם}!\nתזכורת לתשלום ועד הבית לחודש {חודש}.\nהסכום: *{סכום} ₪*\n\nתודה!';
  // v2.14.54 — figures consume buildReminderFigures (design A): {סכום} = what is
  // still owed THIS month, prior debt excludes the current month. Was
  // `amount + calcTotalDebt` → a tenant who paid the month + had prior debt got
  // 230 + 230 = 460 instead of 230; a partial payer was double-counted.
  // v2.14.79 (1ו, ז7-A) — composeReminder: the one composer (was an inline .replace chain here).
  // v2.14.85 (1ו2, ל7-A) — a member whose account goes to a DIFFERENT payer phone is sent
  // through the planner (main message without that account + one message per payer phone).
  // Every other member: the code below, unchanged. body.scope: 'all' (default) | 'remind' | 'acc'.
  const _sp = memberMessageSplit(d, tenant);
  if (_sp.routed) {
    const ctxR = { tenantDataId: req.user.tenantId, month, mk, amount, mainTmpl: tmpl, payerTmpl: (d.config || {}).payerTemplate };
    const bR = req.body || {};
    const r = await sendRoutedMember(d, tenant, planMemberMessages(d, tenant, ctxR), ctxR,
      { scope: bR.scope === 'remind' || bR.scope === 'acc' ? bR.scope : 'all', tplId: bR.tplId, delayMs: 800 });
    if (r.sent > 0) saveTenantData(req.user.tenantId, { sentLog: d.sentLog, paymentHistory: d.paymentHistory });
    if (!r.sent && r.failed) return res.json({ ok: false, error: r.error });
    return res.json({ ok: true, month, sent: r.sent, payerSent: r.payerSent, failed: r.failed, error: r.failed ? r.error : null });
  }
  const { msg } = composeReminder(d, tenant, tmpl, { tenantDataId: req.user.tenantId, month, mk, amount });
  try {
    await sendWaMsg(req.user.tenantId, tenant.phone, msg);
    const key = tenant.id+'_'+month;
    // אל תדרוס תשלום קיים (bank_import / manual_paid) עם תזכורת WA
    const existingVal = String(d.sentLog[key] || '');
    if (!existingVal.startsWith('manual_paid') && !existingVal.startsWith('bank_import')) {
      d.sentLog[key] = 'sent_'+new Date().toISOString();
    }
    // Record to permanent history
    const mk = getMonthKey(d.config);
    recordPayment(d, String(tenant.id), mk, 'wa_sent', amount, tenant.name);
    saveTenantData(req.user.tenantId, { sentLog: d.sentLog, paymentHistory: d.paymentHistory });
    res.json({ ok: true, month });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// Send all
app.post('/api/send-all', authMiddleware, async (req, res) => {
  const d      = loadTenantData(req.user.tenantId);
  const month  = getEffectiveMonth(d.config);
  const globalAmount = (d.config||{}).amount || 300;
  const tmpl   = (d.config||{}).template || 'שלום {שם}!\nתזכורת לתשלום ועד הבית לחודש {חודש}.\nהסכום: *{סכום} ₪*\n\nתודה!';
  const mk = getMonthKey(d.config);
  let sent = 0, payerSent = 0;
  for (const tenant of d.tenants) {
    const amount = resolveTariffRate(tenant, d.defaultTariffs, mk, tenant.customAmount || globalAmount);
    // v2.14.85 (1ו2, ל7-A) — a member with a payer message: main + each payer message with a line.
    if (memberMessageSplit(d, tenant).routed) {
      const ctxR = { tenantDataId: req.user.tenantId, month, mk, amount, mainTmpl: tmpl, payerTmpl: (d.config || {}).payerTemplate };
      const r = await sendRoutedMember(d, tenant, planMemberMessages(d, tenant, ctxR), ctxR, { scope: 'all', delayMs: 1200 });
      sent += r.sent; payerSent += r.payerSent;
      if (r.failed) console.error(`[send-all:${req.user.tenantId}]`, tenant.name, r.error);
      await new Promise(r2 => setTimeout(r2, 1200));
      continue;
    }
    // v2.14.79 (1ו, ז7-A) — composeReminder: the one composer (was an inline .replace chain here).
    const { msg } = composeReminder(d, tenant, tmpl, { tenantDataId: req.user.tenantId, month, mk, amount });
    try {
      await sendWaMsg(req.user.tenantId, tenant.phone, msg);
      const saKey = tenant.id+'_'+month;
      const saExisting = String(d.sentLog[saKey] || '');
      if (!saExisting.startsWith('manual_paid') && !saExisting.startsWith('bank_import')) {
        d.sentLog[saKey] = 'sent_'+new Date().toISOString();
      }
      recordPayment(d, String(tenant.id), mk, 'wa_sent', amount, tenant.name);
      sent++;
      await new Promise(r=>setTimeout(r,1200));
    }
    catch(e) { console.error(`[send-all:${req.user.tenantId}]`, tenant.name, e.message); }
  }
  saveTenantData(req.user.tenantId, { sentLog: d.sentLog, paymentHistory: d.paymentHistory });
  res.json({ ok: true, sent, payerSent });
});

// Manual resend-auto: same logic as cron, triggered from settings UI
app.post('/api/resend-auto', authMiddleware, async (req, res) => {
  try {
    const users = loadUsers();
    const user = users.find(u => u.tenantId === req.user.tenantId);
    if (!user) return res.json({ ok: false, error: 'user not found' });
    const result = await doAutoSend(user);
    res.json({ ok: true, sent: result.sent, failed: result.failed || 0, error: result.error || null, month: result.month });
  } catch(e) {
    console.error('[resend-auto]', e.message);
    res.json({ ok: false, error: e.message });
  }
});

// Generic send message
app.post('/api/send-message', authMiddleware, async (req, res) => {
  const { phone, message, tenantName } = req.body;
  if (!phone || !message) return res.json({ ok: false, error: 'חסר מידע' });
  try {
    await sendWaMsg(req.user.tenantId, phone, message);
    res.json({ ok: true });
  } catch(e) {
    const isDisconnected = e.message && (e.message.includes('מנותק') || e.message.includes('not connected') || e.message.includes('socket'));
    const displayError = isDisconnected
      ? (tenantName ? `ההודעה לא נשלחה ל${tenantName} — WhatsApp מנותק. לחץ "חיבור WhatsApp" וסרוק ברקוד.` : 'WhatsApp מנותק — לחץ "חיבור WhatsApp" וסרוק ברקוד.')
      : e.message;
    res.json({ ok: false, error: displayError, disconnected: isDisconnected });
  }
});

// v2.14.118 — one general message to ONE saved group of this building.
app.post('/api/send-group', authMiddleware, async (req, res) => {
  const { groupId, message } = req.body || {};
  if (!groupId || !message || !String(message).trim()) return res.json({ ok: false, error: 'חסר מידע' });
  const group = (loadTenantData(req.user.tenantId).waGroups || []).find(g => g.id === groupId);
  if (!group) return res.json({ ok: false, error: 'הקבוצה לא מוגדרת לבניין — בחרו אותה בהגדרות › חיבור ווטסאפ' });
  if (/tenant-portal\.html\?token=/.test(message)) return res.json({ ok: false, error: 'ההודעה כוללת קישור אישי לפורטל — אי אפשר לשלוח אותו לקבוצה' });
  try { await sendWaGroupMsg(req.user.tenantId, group, String(message)); res.json({ ok: true }); }
  catch (e) { res.json({ ok: false, error: e.message }); }
});

// הורדת config.json מותאם אישית ללקוח
app.get('/api/bridge/config', authMiddleware, (req, res) => {
  const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
  const config = {
    cloudUrl:     appUrl,
    bridgeSecret: BRIDGE_SECRET,
    tenantId:     req.user.tenantId
  };
  res.setHeader('Content-Disposition', 'attachment; filename="config.json"');
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(config, null, 2));
});

// ── הורדת חבילת Bridge מלאה (ZIP עם config מובנה) ──────────────
app.get('/api/bridge/download', authMiddleware, (req, res) => {
  const appUrl = process.env.APP_URL || `https://${req.headers.host}`;
  const config = {
    cloudUrl:     appUrl,
    bridgeSecret: BRIDGE_SECRET,
    tenantId:     req.user.tenantId
  };
  const configJson = JSON.stringify(config, null, 2);

  // קבצי ה-Bridge מוטמעים בקוד
  const BRIDGE_FILES = {
    'config.json':        configJson,
    'bridge.js':          BRIDGE_JS_CONTENT,
    'package.json':       BRIDGE_PKG_CONTENT,
    'install.bat':        BRIDGE_INSTALL_BAT,
    'start.bat':          BRIDGE_START_BAT,
    'install.sh':         BRIDGE_INSTALL_SH,
    'start.sh':           BRIDGE_START_SH,
    'VaadPro-Start.bat':  VAADPRO_START_BAT,
    'VaadPro-Start.sh':   VAADPRO_START_SH,
    'README.md':          BRIDGE_README
  };

  // בנה ZIP ידנית (פורמט ZIP פשוט ללא דחיסה - Stored)
  const buildZip = (files) => {
    const parts = [];
    const centralDir = [];
    let offset = 0;

    for (const [name, content] of Object.entries(files)) {
      const nameBuf  = Buffer.from(name, 'utf8');
      const dataBuf  = Buffer.from(content, 'utf8');
      const crc      = crc32(dataBuf);
      const now      = new Date();
      const dosDate  = ((now.getFullYear()-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate();
      const dosTime  = (now.getHours()<<11)|(now.getMinutes()<<5)|(Math.floor(now.getSeconds()/2));

      // Local file header
      const lh = Buffer.alloc(30 + nameBuf.length);
      lh.writeUInt32LE(0x04034b50,0);  // signature
      lh.writeUInt16LE(20,4);           // version needed
      lh.writeUInt16LE(0,6);            // flags
      lh.writeUInt16LE(0,8);            // compression (stored)
      lh.writeUInt16LE(dosTime,10);
      lh.writeUInt16LE(dosDate,12);
      lh.writeUInt32LE(crc,14);
      lh.writeUInt32LE(dataBuf.length,18);
      lh.writeUInt32LE(dataBuf.length,22);
      lh.writeUInt16LE(nameBuf.length,26);
      lh.writeUInt16LE(0,28);
      nameBuf.copy(lh,30);

      parts.push(lh, dataBuf);

      // Central directory entry
      const cd = Buffer.alloc(46 + nameBuf.length);
      cd.writeUInt32LE(0x02014b50,0);
      cd.writeUInt16LE(20,4);
      cd.writeUInt16LE(20,6);
      cd.writeUInt16LE(0,8);
      cd.writeUInt16LE(0,10);
      cd.writeUInt16LE(dosTime,12);
      cd.writeUInt16LE(dosDate,14);
      cd.writeUInt32LE(crc,16);
      cd.writeUInt32LE(dataBuf.length,20);
      cd.writeUInt32LE(dataBuf.length,24);
      cd.writeUInt16LE(nameBuf.length,28);
      cd.writeUInt16LE(0,30);
      cd.writeUInt16LE(0,32);
      cd.writeUInt16LE(0,34);
      cd.writeUInt16LE(0,36);
      cd.writeUInt32LE(0,38);
      cd.writeUInt32LE(offset,42);
      nameBuf.copy(cd,46);
      centralDir.push(cd);

      offset += lh.length + dataBuf.length;
    }

    const cdBuf   = Buffer.concat(centralDir);
    const eocd    = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50,0);
    eocd.writeUInt16LE(0,4);
    eocd.writeUInt16LE(0,6);
    eocd.writeUInt16LE(centralDir.length,8);
    eocd.writeUInt16LE(centralDir.length,10);
    eocd.writeUInt32LE(cdBuf.length,12);
    eocd.writeUInt32LE(offset,16);
    eocd.writeUInt16LE(0,20);

    return Buffer.concat([...parts, cdBuf, eocd]);
  };

  // CRC-32
  const crc32 = (() => {
    const table = new Uint32Array(256);
    for(let i=0;i<256;i++){let c=i;for(let j=0;j<8;j++)c=c&1?0xEDB88320^(c>>>1):c>>>1;table[i]=c;}
    return (buf) => {
      let crc=0xFFFFFFFF;
      for(let i=0;i<buf.length;i++)crc=table[(crc^buf[i])&0xFF]^(crc>>>8);
      return (crc^0xFFFFFFFF)>>>0;
    };
  })();

  try {
    const zipBuf = buildZip(BRIDGE_FILES);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="VaadPro-Bridge.zip"');
    res.setHeader('Content-Length', zipBuf.length);
    res.send(zipBuf);
  } catch(e) {
    console.error('[bridge/download]', e.message);
    res.status(500).json({ error: e.message });
  }
});


// ====================================================================
// SECTION 12 — ADMIN SYSTEM & CRM
// Admin auth/roles, customer management, leads, templates, message log.
// ====================================================================

// ════════════════════════════════════════════════════════════════
// ════════════════════════════════════════════════════════════════
// ADMIN SYSTEM v1.4
// ════════════════════════════════════════════════════════════════
const ADMIN_USERS_FILE = path.join(DATA_DIR, '_admins.json');
const TEMPLATES_FILE = path.join(DATA_DIR, '_templates.json');
const LEADS_FILE = path.join(DATA_DIR, '_leads.json');
const INSTALL_STATUS_FILE = path.join(DATA_DIR, '_install_status.json');

/**
 * Read the installer status map. Missing/corrupt file yields {}. @returns {object} */
function loadInstallStatus() {
  return readStore(INSTALL_STATUS_FILE, {});
}
// Persist the installer status map (full replace).
function saveInstallStatus(s) { writeStore(INSTALL_STATUS_FILE, s); }

/**
 * Read the CRM leads array. Missing/corrupt file yields []. @returns {object[]} */
function loadLeads() {
  return readStore(LEADS_FILE, []);
}
// Persist the CRM leads array (full replace).
function saveLeads(leads) { writeStore(LEADS_FILE, leads); }
const CRM_FILE = path.join(DATA_DIR, '_crm.json');

/**
 * Read the whole CRM store (id → card). Missing/corrupt file yields {}.
 * @returns {Object<string,{notes:object[],tasks:object[],status:string,calls:object[]}>} */
function loadCRM() {
  return readStore(CRM_FILE, {});
}
// Persist the whole CRM store (full replace).
function saveCRM(data) { writeStore(CRM_FILE, data); }
// Read one CRM card, returning an empty card shape when absent (never undefined).
function getCRMCard(id) { const c = loadCRM(); return c[id] || { notes: [], tasks: [], status: '', calls: [] }; }
// Write one CRM card back into the store (read-modify-write of the whole file).
function saveCRMCard(id, card) { const c = loadCRM(); c[id] = card; saveCRM(c); }
const MSG_LOG_FILE = path.join(DATA_DIR, '_msglog.json');

/**
 * Read saved admin message templates. Missing/corrupt file yields []. @returns {object[]} */
function loadTemplates() {
  return readStore(TEMPLATES_FILE, []);
}
// Persist admin message templates (full replace).
function saveTemplates(t) { writeStore(TEMPLATES_FILE, t); }

/**
 * Read the admin outbound-message log. Missing/corrupt file yields []. @returns {object[]} */
function loadMsgLog() {
  return readStore(MSG_LOG_FILE, []);
}
/**
 * Append one entry to the admin message log (capped — oldest trimmed).
 * Best-effort audit trail; a write failure must not fail the send it records.
 * @param {object} entry
 */
function addMsgLog(entry) {
  const log = loadMsgLog();
  log.unshift({ ...entry, ts: new Date().toISOString() });
  // מחיקה אוטומטית: שמור רק 90 ימים אחרונים (מקסימום 1000 רשומות)
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
  const cleaned = log.filter(e => new Date(e.ts) > cutoff).slice(0, 1000);
  writeStore(MSG_LOG_FILE, cleaned);
}
const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || JWT_SECRET + '-admin';

/**
 * Read admin users, seeding the bootstrap Super Admin from env on first run
 * so a fresh deploy is never locked out.
 * @returns {object[]}
 */
function loadAdmins() {
  if (!fs.existsSync(ADMIN_USERS_FILE)) {
    const firstPass = process.env.ADMIN_PASSWORD || randomSecret().slice(0, 16);   // v2.14.121 — was a password written in the code
    if (!process.env.ADMIN_PASSWORD) console.warn('[admin] first Super Admin created. Password: ' + firstPass + '  ← sign in and change it now');
    const defaultAdmin = [{
      id: 'super-1',
      email: process.env.ADMIN_EMAIL || 'admin@vaadpro.co.il',
      name: 'Super Admin',
      role: 'super',
      passHash: bcrypt.hashSync(firstPass, 10)
    }];
    writeStore(ADMIN_USERS_FILE, defaultAdmin);
    return defaultAdmin;
  }
  try {
    const admins = readStore(ADMIN_USERS_FILE, [], true);
    // מיגרציה — הוסף role=super לadmins ישנים
    let changed = false;
    admins.forEach(a => {
      if (!a.role) { a.role = 'super'; changed = true; }
      if (!a.id) { a.id = require('uuid').v4(); changed = true; }
      if (!a.name) { a.name = a.email.split('@')[0]; changed = true; }
    });
    if (changed) writeStore(ADMIN_USERS_FILE, admins);
    return admins;
  } catch(e) { return []; }
}
// Persist admin users (full replace).
function saveAdmins(admins) { writeStore(ADMIN_USERS_FILE, admins); }

// v2.14.120 — recovery: lost phone AND backup codes → set ADMIN_2FA_RESET=<admin e-mail> in
// Railway, deploy, sign in with the password only, then DELETE the variable.
(() => {
  const who = String(process.env.ADMIN_2FA_RESET || '').toLowerCase().trim(); if (!who) return;
  const admins = loadAdmins(), a = admins.find(x => (x.email || '').toLowerCase() === who);
  if (a && a.totp) { delete a.totp; a.tokenVersion = (a.tokenVersion || 0) + 1; saveAdmins(admins); }
  console.warn('[2fa] ADMIN_2FA_RESET is set — two-step sign-in ' + (a ? 'removed for ' + who : 'NOT changed: no such admin') + '. Delete the variable now.');
})();

/**
 * v2.14.120 — the ONE place an admin token is checked. The account must still exist, the
 * token must be from after the last password / 2FA change, and the ROLE comes from the
 * stored account (not from the token). A viewer may only read.
 * @returns {{admin?:object, status?:number, error?:string}}
 */
function checkAdmin(req) {
  const token = String(req.headers['x-admin-token'] || '').replace('Bearer ', '');
  if (!token) return { status: 401, error: 'לא מחובר' };
  let dec; try { dec = jwt.verify(token, ADMIN_JWT_SECRET); } catch (e) { return { status: 401, error: 'פג תוקף החיבור' }; }
  if (!dec.isAdmin) return { status: 403, error: 'אסור' };
  const a = loadAdmins().find(x => x.email === dec.email);
  if (!a || (a.tokenVersion || 0) !== (dec.tv || 0)) return { status: 401, error: 'פג תוקף החיבור' };
  const role = a.role || 'admin';
  const reads = req.method === 'GET' || req.method === 'HEAD';
  if (role === 'viewer' && !reads && !/^\/api\/admin\/2fa\//i.test(req.path)) return { status: 403, error: 'אין הרשאה — צופה בלבד' };
  return { admin: { id: a.id, email: a.email, isAdmin: true, role, name: a.name || '' } };
}
function adminToken(a) {
  return jwt.sign({ email: a.email, isAdmin: true, role: a.role || 'admin', name: a.name || '', tv: a.tokenVersion || 0 }, ADMIN_JWT_SECRET, { expiresIn: '7d' });
}
// Kept on the routes that name it; checkAdmin already blocks a viewer on EVERY write.
function viewerBlockMiddleware(req, res, next) {
  if (req.adminUser && req.adminUser.role === 'viewer') return res.status(403).json({ ok: false, error: 'אין הרשאה — צופה בלבד' });
  next();
}

/** Express middleware — require a valid admin (any role; a viewer only reads). Sets `req.adminUser`. */
function adminAuthMiddleware(req, res, next) {
  const c = checkAdmin(req);
  if (!c.admin) return res.status(c.status).json({ ok: false, error: c.error });
  req.adminUser = c.admin; next();
}

// Super Admin בלבד
function superAdminMiddleware(req, res, next) {
  const c = checkAdmin(req);
  if (!c.admin) return res.status(c.status).json({ ok: false, error: c.error });
  if (c.admin.role !== 'super') return res.status(403).json({ ok: false, error: 'נדרשות הרשאות Super Admin' });
  req.adminUser = c.admin; next();
}

// ── Admin Login ──────────────────────────────────────────────────
// v2.14.120 — with two-step on: right password and no code → {needCode:true}; the page asks
// for the code and sends everything again. A wrong code counts as a failed sign-in.
app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.json({ ok: false, error: 'יש למלא אימייל וסיסמה' });
  const guard = loginGuard(req, 'admin', email); if (guard.wait) return rlDeny(res, guard.wait);
  const found = loadAdmins().find(a => a.email === email.toLowerCase());
  const ok = await bcrypt.compare(password, found ? found.passHash : DUMMY_HASH);
  if (!found || !ok) return res.json({ ok: false, error: 'אימייל או סיסמה שגויים' });
  const admins = loadAdmins(), admin = admins.find(a => a.email === found.email);   // fresh copy after the await
  if (!admin) return res.json({ ok: false, error: 'אימייל או סיסמה שגויים' });
  if (admin.totp && admin.totp.on) {
    const code = String(req.body.code || '').slice(0, 20);
    if (!code) { guard.ok(false); return res.json({ ok: false, needCode: true }); }
    const wait = rlTake('admin:code:' + admin.email, 10, MIN15); if (wait) return rlDeny(res, wait);
    if (!use2faCode(admin, code)) return res.json({ ok: false, needCode: true, error: 'קוד שגוי או שכבר נוצל' });
    rlHits.delete('admin:code:' + admin.email);
    saveAdmins(admins);
  }
  guard.ok(true);
  res.json({ ok: true, token: adminToken(admin), email: admin.email, role: admin.role || 'admin', name: admin.name || '', twofa: !!(admin.totp && admin.totp.on) });
});

// ── v2.14.120 — two-step sign-in, each admin for himself ─────────
app.get('/api/admin/2fa/status', adminAuthMiddleware, (req, res) => {
  const t = (loadAdmins().find(a => a.email === req.adminUser.email) || {}).totp;
  res.json({ ok: true, on: !!(t && t.on), backupLeft: t && t.on ? (t.backup || []).length : 0 });
});
/** Password again before any change: a borrowed open screen is not enough. */
async function adminPasswordOk(req, res) {
  const guard = loginGuard(req, 'admin', req.adminUser.email); if (guard.wait) { rlDeny(res, guard.wait); return false; }
  const a = loadAdmins().find(x => x.email === req.adminUser.email);
  if (!a || !await bcrypt.compare(String(req.body.password || ''), a.passHash)) { res.json({ ok: false, error: 'סיסמה שגויה' }); return false; }
  guard.ok(true); return true;
}
app.post('/api/admin/2fa/setup', adminAuthMiddleware, async (req, res) => {
  if (!await adminPasswordOk(req, res)) return;
  const secret = b32Encode(crypto2fa.randomBytes(20));
  const qr = await require('qrcode').toDataURL('otpauth://totp/' + encodeURIComponent('VaadPro:' + req.adminUser.email) + '?secret=' + secret + '&issuer=VaadPro', { margin: 1, width: 220 });
  const admins = loadAdmins(), a = admins.find(x => x.email === req.adminUser.email);
  if (a.totp && a.totp.on) return res.json({ ok: false, error: 'האימות כבר פעיל' });
  a.totp = { on: false, secret };   // not asked at sign-in until a code proves the phone has it
  saveAdmins(admins);
  res.json({ ok: true, qr, secret });
});
app.post('/api/admin/2fa/enable', adminAuthMiddleware, (req, res) => {
  const wait = rlTake('admin:code:' + req.adminUser.email, 10, MIN15); if (wait) return rlDeny(res, wait);
  const admins = loadAdmins(), a = admins.find(x => x.email === req.adminUser.email), t = a.totp;
  if (!t || !t.secret || t.on) return res.json({ ok: false, error: 'התחילו את ההפעלה מחדש' });
  const step = totpStep(t.secret, req.body.code, 0);
  if (!step) return res.json({ ok: false, error: 'קוד שגוי — ודאו שהשעה בטלפון מתעדכנת אוטומטית' });
  const codes = newBackupCodes();
  a.totp = { on: true, secret: t.secret, lastStep: step, backup: codes.map(codeHash), at: new Date().toISOString() };
  a.tokenVersion = (a.tokenVersion || 0) + 1;   // other open sessions must sign in with a code
  saveAdmins(admins); rlHits.delete('admin:code:' + a.email);
  console.log('[2fa] enabled for ' + a.email);
  res.json({ ok: true, codes, token: adminToken(a) });
});
app.post('/api/admin/2fa/disable', adminAuthMiddleware, async (req, res) => {
  if (!await adminPasswordOk(req, res)) return;
  const wait = rlTake('admin:code:' + req.adminUser.email, 10, MIN15); if (wait) return rlDeny(res, wait);
  const admins = loadAdmins(), a = admins.find(x => x.email === req.adminUser.email);
  if (!a.totp || !a.totp.on) return res.json({ ok: false, error: 'האימות לא פעיל' });
  if (!use2faCode(a, String(req.body.code || '').slice(0, 20))) return res.json({ ok: false, error: 'קוד שגוי או שכבר נוצל' });
  delete a.totp; a.tokenVersion = (a.tokenVersion || 0) + 1; saveAdmins(admins);
  console.log('[2fa] disabled for ' + a.email);
  res.json({ ok: true, token: adminToken(a) });
});
// Another admin lost his phone (Super Admin only; not for yourself).
app.post('/api/admin/admins/:id/2fa-reset', superAdminMiddleware, (req, res) => {
  const admins = loadAdmins(), a = admins.find(x => x.id === req.params.id);
  if (!a || a.email === req.adminUser.email) return res.json({ ok: false, error: 'לא נמצא' });
  delete a.totp; a.tokenVersion = (a.tokenVersion || 0) + 1; saveAdmins(admins);
  res.json({ ok: true });
});

// ── Admin: ניהול משתמשי Admin ──────────────────────────────────
app.get('/api/admin/admins', superAdminMiddleware, (req, res) => {
  const admins = loadAdmins().map(a => ({ id: a.id, email: a.email, name: a.name, role: a.role, twofa: !!(a.totp && a.totp.on) }));
  res.json({ admins });
});

// Create an admin user (Super Admin only). Password is bcrypt-hashed here.
app.post('/api/admin/admins', superAdminMiddleware, async (req, res) => {
  const { email, password, name, role } = req.body;
  if (!email || !password || !name) return res.json({ ok: false, error: 'חסרים שדות חובה' });
  if (!validEmail(email)) return res.json({ ok: false, error: 'כתובת המייל לא תקינה' });
  if (password.length < 10) return res.json({ ok: false, error: 'סיסמת אדמין: לפחות 10 תווים' });   // v2.14.120
  if (!['admin', 'super', 'viewer'].includes(role)) return res.json({ ok: false, error: 'תפקיד לא תקין' });
  const passHash = await bcrypt.hash(password, 10);
  const admins = loadAdmins();
  if (admins.find(a => a.email === email.toLowerCase())) return res.json({ ok: false, error: 'אימייל כבר קיים' });
  admins.push({ id: require('uuid').v4(), email: email.toLowerCase(), name, role, passHash });
  saveAdmins(admins);
  res.json({ ok: true });
});

// Delete an admin user (Super Admin only). Refuses to remove the last Super Admin.
app.delete('/api/admin/admins/:id', superAdminMiddleware, (req, res) => {
  const admins = loadAdmins();
  const target = admins.find(a => a.id === req.params.id);
  if (!target) return res.json({ ok: false, error: 'לא נמצא' });
  if (target.role === 'super' && admins.filter(a => a.role === 'super').length === 1)
    return res.json({ ok: false, error: 'חייב להישאר לפחות Super Admin אחד' });
  saveAdmins(admins.filter(a => a.id !== req.params.id));
  res.json({ ok: true });
});

// Reset another admin's password (Super Admin only).
app.post('/api/admin/admins/:id/password', superAdminMiddleware, async (req, res) => {
  const { password } = req.body;
  if (!password || password.length < 10) return res.json({ ok: false, error: 'סיסמת אדמין: לפחות 10 תווים' });
  const passHash = await bcrypt.hash(password, 10);
  const admins = loadAdmins();
  const idx = admins.findIndex(a => a.id === req.params.id);
  if (idx < 0) return res.json({ ok: false, error: 'לא נמצא' });
  admins[idx].passHash = passHash;
  admins[idx].tokenVersion = (admins[idx].tokenVersion || 0) + 1;   // v2.14.120 — signs out his open sessions
  saveAdmins(admins);
  // my own password: a new token for THIS screen, every other one is out
  res.json(Object.assign({ ok: true }, admins[idx].email === req.adminUser.email ? { token: adminToken(admins[idx]) } : {}));
});

// ── Admin: רשימת לקוחות ─────────────────────────────────────────
app.get('/api/admin/tenants', adminAuthMiddleware, (req, res) => {
  const users = loadUsers().map(u => ({
    email: u.email, buildingName: u.buildingName, address: u.address,
    fullName: u.fullName||'', phone: u.phone||'',
    plan: u.plan, trialEnd: u.trialEnd, createdAt: u.createdAt,
    tenantId: u.tenantId
  }));
  res.json({ count: users.length, users });
});

// ── Admin: שינוי plan ───────────────────────────────────────────
app.post('/api/admin/set-plan', superAdminMiddleware, (req, res) => {
  const { email, plan, maxTenantsOverride } = req.body;
  const users = loadUsers();
  const user = users.find(u => u.email === email.toLowerCase());
  if (!user) return res.json({ ok: false, error: 'משתמש לא נמצא' });
  if (!['trial','basic','advanced','premium','unlimited','suspended'].includes(plan)) {
    return res.json({ ok: false, error: 'plan לא תקין' });
  }
  user.plan = plan;
  if (maxTenantsOverride && maxTenantsOverride > 0) {
    user.maxTenantsOverride = maxTenantsOverride;
  } else {
    delete user.maxTenantsOverride;
  }
  if (plan === 'trial') {
    user.trialEnd = new Date(Date.now() + 30*24*60*60*1000).toISOString();
    delete user.suspended;
  } else if (plan === 'unlimited') {
    delete user.trialEnd;
    delete user.suspended;
  } else if (plan === 'suspended') {
    user.suspended = true;
    delete user.trialEnd;
  } else {
    delete user.trialEnd;
    delete user.suspended;
  }
  // Reset trial email flags when plan changes
  delete user._trialEmailSent;
  saveUsers(users);
  res.json({ ok: true, email, plan });
});

// ── Admin: הארכת מנוי ───────────────────────────────────────────
app.post('/api/admin/extend-trial', adminAuthMiddleware, (req, res) => {
  const { email, days } = req.body;
  if (!email || !days || days < 1) return res.json({ ok: false, error: 'פרמטרים חסרים' });
  const users = loadUsers();
  const user = users.find(u => u.email === email.toLowerCase());
  if (!user) return res.json({ ok: false, error: 'משתמש לא נמצא' });
  // אם אין trialEnd — קבע מהיום
  const base = user.trialEnd && new Date(user.trialEnd) > new Date()
    ? new Date(user.trialEnd)
    : new Date();
  user.trialEnd = new Date(base.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  if (user.plan !== 'trial') user.plan = 'trial';
  delete user.suspended;
  delete user._trialEmailSent;
  saveUsers(users);
  res.json({ ok: true, email, trialEnd: user.trialEnd, days });
});

// ── Admin: ניקוי לוג שליחות ─────────────────────────────────────
// ── תיקון נתונים: מחק רשומות paymentHistory שגויות לחודש ספציפי (של הלקוח המחובר בלבד) ──
// תיקון נתונים — שני מצבים:
//   mode='inconsistent' (מומלץ, ברירת מחדל): מוחק רק רשומות paymentHistory
//        ש"שולם" אבל סותרות את sentLog (מקור האמת). פותר בדיוק את התקלה של
//        קובץ בנק ישן שכתב paid:true בלי שsentLog עודכן. רשומות תקינות נשמרות.
//   mode='all' (ההתנהגות הישנה): מוחק את כל רשומות החודש — גס, משאיר לתאימות לאחור.
// dryRun=true: רק מדווח מה היה נמחק, בלי לשמור — לתצוגה למשתמש לפני אישור.
//
// המפתחות ב-paymentHistory הם או tenantId רגיל או '<tenantId>__acc__<accId>'
// לחשבונות נוספים. החודש ב-sentLog הוא שם החודש העברי, ולא YYYY-MM, ולכן
// משווים מול שם החודש הנגזר מ-config של אותו חודש.
app.post('/api/fix-payment-history', authMiddleware, (req, res) => {
  const { month } = req.body;
  const mode   = req.body.mode === 'all' ? 'all' : 'inconsistent';
  const dryRun = req.body.dryRun === true;
  if (!month || !/^\d{4}-\d{2}$/.test(month)) return res.json({ ok: false, error: 'חסר month תקין (YYYY-MM)' });
  try {
    const d = loadTenantData(req.user.tenantId);
    if (!d.paymentHistory) return res.json({ ok: true, fixed: 0, removed: [], message: 'אין paymentHistory' });

    const sentLog = d.sentLog || {};
    // שם החודש העברי עבור החודש שנבחר (sentLog ממופתח בשם חודש, לא ב-YYYY-MM)
    const [yy, mm] = month.split('-').map(Number);
    const HEB_MONTHS = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
    const hebMonthName = HEB_MONTHS[mm - 1];

    // האם sentLog אומר ש"שולם" עבור tenantId נתון בחודש הזה?
    const sentSaysPaid = (tenantId) => {
      const v = sentLogValueFor(d, tenantId, month);   // v2.14.126 — that month, not its namesake
      if (!v) return false;
      const s = String(v);
      return s.startsWith('manual_paid') || s.startsWith('bank_import');
    };

    const removed = [];   // לתיעוד/תצוגה: מה נמחק (או יימחק ב-dry-run)
    let fixed = 0;

    Object.keys(d.paymentHistory).forEach(key => {
      // הוצא את ה-tenantId הבסיסי גם ממפתח של חשבון נוסף
      const baseTenantId = key.split('__acc__')[0];
      const tenant = (d.tenants || []).find(t => String(t.id) === String(baseTenantId));
      const tenantName = tenant ? tenant.name : baseTenantId;

      const before = d.paymentHistory[key].length;
      d.paymentHistory[key] = d.paymentHistory[key].filter(r => {
        if (r.month !== month) return true; // חודש אחר — לא נוגעים
        if (mode === 'all') {
          // התנהגות ישנה: מחק את כל רשומות החודש
          removed.push({ tenant: tenantName, key, paid: r.paid, amount: r.amount, type: r.type, reason: 'all' });
          return false;
        }
        // mode='inconsistent': מחק רק אם הרשומה "שולם" אך sentLog לא מאשר
        const recordSaysPaid = r.paid === true;
        if (recordSaysPaid && !sentSaysPaid(baseTenantId)) {
          removed.push({ tenant: tenantName, key, paid: r.paid, amount: r.amount, type: r.type, reason: 'sentLog לא מאשר תשלום' });
          return false; // מוחק את הרשומה הסותרת
        }
        return true; // רשומה תקינה (תואמת sentLog, או רשומת "לא שולם") — נשמרת
      });
      fixed += before - d.paymentHistory[key].length;
    });

    if (dryRun) {
      return res.json({
        ok: true, dryRun: true, fixed, removed,
        message: fixed > 0
          ? `נמצאו ${fixed} רשומות שגויות ל-${month}` +
            (mode === 'inconsistent' ? ' (סותרות את sentLog)' : '')
          : `לא נמצאו רשומות למחיקה ל-${month}`
      });
    }

    if (fixed > 0) saveTenantData(req.user.tenantId, { paymentHistory: d.paymentHistory });
    res.json({
      ok: true, fixed, removed,
      message: fixed > 0 ? `נמחקו ${fixed} רשומות שגויות ל-${month}` : `לא נמצאו רשומות למחיקה ל-${month}`
    });
  } catch(e) { res.json({ ok: false, error: e.message }); }
});

// Truncate the admin outbound-message log. Audit data only — touches no building data.
app.post('/api/admin/msglog/clean', adminAuthMiddleware, (req, res) => {
  const { days } = req.body;
  const d = parseInt(days) || 90;
  const log = loadMsgLog();
  const cutoff = new Date(Date.now() - d * 24 * 60 * 60 * 1000);
  const before = log.length;
  const cleaned = log.filter(e => new Date(e.ts) > cutoff);
  writeStore(MSG_LOG_FILE, cleaned);
  res.json({ ok: true, removed: before - cleaned.length, remaining: cleaned.length });
});

// ── Tenant: שליחת מייל עם קובץ מצורף ───────────────────────────
app.post('/api/send-email-tenant', authMiddleware, async (req, res) => {
  const { to, subject, body, attachment } = req.body;
  if (!to || !subject || !body) return res.json({ ok: false, error: 'חסרים פרטים' });
  if (typeof subject !== 'string' || typeof body !== 'string') return res.json({ ok: false, error: 'פרטים לא תקינים' });
  const noMail = takeMail(req.user.tenantId, to, false); if (noMail) return res.json({ ok: false, error: noMail });   // v2.14.120
  try {
    const fromAddr = SMTP_FROM || 'VaadPro <onboarding@resend.dev>';
    const adminEmail = process.env.ADMIN_EMAIL || '';
    const isHtml = /<(html|body|img|div|p|br|h[1-6]|table|span)[^>]*>/i.test(body);
    const payload = { from: fromAddr, to, subject };
    if (isHtml) { payload.html = body.replace(/\n/g, '<br>'); } else { payload.text = body; }
    if (adminEmail) payload.reply_to = adminEmail;
    if (attachment && attachment.content && attachment.filename) {
      payload.attachments = [{
        filename: attachment.filename,
        content:  attachment.content,
        type:     attachment.type || 'application/octet-stream'
      }];
    }
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await r.json();
    if (!r.ok) throw new Error(data.message || JSON.stringify(data));
    addMsgLog({ channel: 'email', to, subject, message: body.slice(0,100), status: 'sent' });
    res.json({ ok: true });
  } catch(e) {
    console.error('[send-email-tenant]', e.message);
    addMsgLog({ channel: 'email', to, subject, message: body.slice(0,100), status: 'failed', error: e.message });
    res.json({ ok: false, error: e.message });
  }
});

// ── Admin: שליחת מייל (Resend / SMTP fallback) ─────────────────
app.post('/api/admin/send-email', adminAuthMiddleware, viewerBlockMiddleware, async (req, res) => {
  const { to, subject, body, attachment } = req.body;
  if (!to || !subject || !body) return res.json({ ok: false, error: 'חסרים שדות' });
  try {
    if (RESEND_API_KEY) {
      // שלח דרך Resend עם קובץ מצורף אם יש
      const fromAddr = SMTP_FROM || 'VaadPro <onboarding@resend.dev>';
      const adminEmail = process.env.ADMIN_EMAIL || '';
      const isHtml = /<(html|body|img|div|p|br|h[1-6]|table|span)[^>]*>/i.test(body);
      const payload = { from: fromAddr, to, subject };
      if (isHtml) { payload.html = body.replace(/\n/g, '<br>'); } else { payload.text = body; }
      if (adminEmail) payload.reply_to = adminEmail;
      if (attachment && attachment.content && attachment.filename) {
        payload.attachments = [{ filename: attachment.filename, content: attachment.content, type: attachment.type||'application/octet-stream' }];
      }
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.message || JSON.stringify(data));
    } else if (SMTP_USER) {
      const nodemailer = require('nodemailer');
      let transportConfig;
      if (!SMTP_HOST || SMTP_HOST.includes('gmail') || SMTP_USER.includes('gmail.com')) {
        transportConfig = { service: 'gmail', auth: { user: SMTP_USER, pass: SMTP_PASS } };
      } else {
        transportConfig = { host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465, auth: { user: SMTP_USER, pass: SMTP_PASS } };
      }
      const transporter = require('nodemailer').createTransport(transportConfig);
      await transporter.sendMail({ from: SMTP_FROM || SMTP_USER, to, subject, text: body });
    } else {
      return res.json({ ok: false, error: 'לא מוגדר שירות מייל (RESEND_API_KEY או SMTP_USER)' });
    }
    addMsgLog({ channel: 'email', to, subject, message: body, status: 'sent' });
    res.json({ ok: true });
  } catch(e) {
    console.error('[Admin:send-email]', e.message);
    addMsgLog({ channel: 'email', to, subject, message: body, status: 'failed', error: e.message });
    res.json({ ok: false, error: e.message });
  }
});

// ── Admin: שליחת WA ─────────────────────────────────────────────
app.post('/api/admin/send-wa', adminAuthMiddleware, viewerBlockMiddleware, async (req, res) => {
  const { phone, message, tenantId, sendToOwner } = req.body;
  if (!message) return res.json({ ok: false, error: 'חסרה הודעה' });

  // בחר bridge לשליחה — כל bridge פעיל
  const bridgeTenantId = Object.keys(waClients).find(id => {
    const wa = waClients[id];
    return wa && (wa.status === 'connected' || wa.status === 'ready');
  });
  if (!bridgeTenantId) return res.json({ ok: false, error: 'אין Bridge מחובר. חבר WA תחילה.' });

  // אם sendToOwner — שלח לטלפון של בעל ה-tenantId
  let targetPhone = phone;
  if (sendToOwner && tenantId) {
    const users = loadUsers();
    const user = users.find(u => u.tenantId === tenantId);
    if (!user) return res.json({ ok: false, error: 'לקוח לא נמצא' });
    if (!user.phone) return res.json({ ok: false, error: `ללקוח ${user.email} אין מספר טלפון בפרופיל` });
    targetPhone = user.phone;
  }

  if (!targetPhone) return res.json({ ok: false, error: 'חסר מספר טלפון' });

  try {
    await sendWaMsg(bridgeTenantId, targetPhone, message);
    addMsgLog({ channel: 'wa', to: targetPhone, message, status: 'sent', contactId: tenantId||'' });
    res.json({ ok: true });
  } catch(e) {
    console.error('[Admin:send-wa]', e.message);
    addMsgLog({ channel: 'wa', to: targetPhone, message, status: 'failed', error: e.message });
    res.json({ ok: false, error: e.message });
  }
});

// ── Admin: עדכון טלפון לקוח ────────────────────────────────────
app.post('/api/admin/set-phone', adminAuthMiddleware, (req, res) => {
  const { email, phone } = req.body;
  if (!email || !phone) return res.json({ ok: false, error: 'חסרים שדות' });
  const users = loadUsers();
  const user = users.find(u => u.email === email.toLowerCase());
  if (!user) return res.json({ ok: false, error: 'משתמש לא נמצא' });
  user.phone = phone;
  saveUsers(users);
  res.json({ ok: true });
});

// ── Admin: רשימת Bridges פעילים ────────────────────────────────
app.get('/api/admin/bridges', adminAuthMiddleware, (req, res) => {
  const bridges = Object.entries(waClients).map(([tenantId, wa]) => {
    const users = loadUsers();
    const user = users.find(u => u.tenantId === tenantId);
    return { tenantId, status: wa.status, phone: wa.phone, email: user ? user.email : tenantId, buildingName: user ? user.buildingName : '' };
  }).filter(b => b.status === 'connected' || b.status === 'ready');
  res.json({ bridges });
});

// ── Admin: CRM ──────────────────────────────────────────────────

// קבל כרטיית לקוח/ליד
app.get('/api/admin/crm/:id', adminAuthMiddleware, (req, res) => {
  const card = getCRMCard(req.params.id);
  // הוסף היסטוריית הודעות מהלוג
  const log = loadMsgLog().filter(l => l.contactId === req.params.id);

  // בניין snapshot — רק ללקוחות (tenantId קיים ב-_users)
  let buildingSnapshot = null;
  const users = loadUsers();
  const user = users.find(u => u.tenantId === req.params.id);
  if (user) {
    const td = loadTenantData(user.tenantId);
    const tenants = td.tenants || [];
    const numTenants = tenants.length;
    // ספור חשבונות: כל דייר = 1 (חשבון ראשי) + extraAccounts שלו
    const totalAccounts = tenants.reduce((sum, t) => sum + 1 + (t.extraAccounts ? t.extraAccounts.length : 0), 0);
    const avgAccountsPerTenant = numTenants > 0 ? Math.round((totalAccounts / numTenants) * 10) / 10 : 0;
    // BankAgent — השתמש בנתוני הריצה האחרונה
    const lastBankSync = td.lastBankSyncImport || null;
    // WhatsApp bridge
    const waStatus = waClients[user.tenantId] ? waClients[user.tenantId].status : null;
    // Clearing house — placeholder לעתיד
    const clearingHouse = user.clearingHouse || null;

    buildingSnapshot = {
      numTenants,
      totalAccounts,
      avgAccountsPerTenant,
      lastBankSync,
      waStatus,
      clearingHouse,
      plan: user.plan,
      createdAt: user.createdAt,
      billing: user.billing || null,
      email: user.email
    };
  }

  res.json({ ok: true, card, msgHistory: log, buildingSnapshot });
});

// שמור כרטיית לקוח/ליד
app.post('/api/admin/crm/:id', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const card = getCRMCard(req.params.id);
  const updated = Object.assign(card, req.body);
  saveCRMCard(req.params.id, updated);
  // If status changed, sync it to _leads.json as well
  if (req.body.status !== undefined) {
    const leads = loadLeads();
    const lead = leads.find(l => l.id === req.params.id);
    if (lead) {
      lead.status = req.body.status;
      saveLeads(leads);
    }
  }
  res.json({ ok: true });
});

// הוסף סיכום שיחה
app.post('/api/admin/crm/:id/call', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const { summary } = req.body;
  if (!summary) return res.json({ ok: false, error: 'חסר סיכום' });
  const card = getCRMCard(req.params.id);
  if (!card.calls) card.calls = [];
  card.calls.unshift({ id: uuidv4(), summary, ts: new Date().toISOString() });
  saveCRMCard(req.params.id, card);
  res.json({ ok: true });
});

// הוסף משימה
app.post('/api/admin/crm/:id/task', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const { text, dueDate } = req.body;
  if (!text) return res.json({ ok: false, error: 'חסר טקסט' });
  const card = getCRMCard(req.params.id);
  if (!card.tasks) card.tasks = [];
  card.tasks.unshift({ id: uuidv4(), text, dueDate: dueDate||'', done: false, ts: new Date().toISOString() });
  saveCRMCard(req.params.id, card);
  res.json({ ok: true });
});

// עדכן סטטוס משימה
app.patch('/api/admin/crm/:id/task/:taskId', adminAuthMiddleware, (req, res) => {
  const card = getCRMCard(req.params.id);
  const task = (card.tasks||[]).find(t => t.id === req.params.taskId);
  if (!task) return res.json({ ok: false, error: 'משימה לא נמצאה' });
  task.done = req.body.done;
  saveCRMCard(req.params.id, card);
  res.json({ ok: true });
});

// מחק פריט (שיחה/משימה)
app.delete('/api/admin/crm/:id/:type/:itemId', adminAuthMiddleware, (req, res) => {
  const card = getCRMCard(req.params.id);
  const key = req.params.type === 'call' ? 'calls' : 'tasks';
  card[key] = (card[key]||[]).filter(x => x.id !== req.params.itemId);
  saveCRMCard(req.params.id, card);
  res.json({ ok: true });
});

// ── Admin: לידים ────────────────────────────────────────────────
app.get('/api/admin/leads', adminAuthMiddleware, (req, res) => {
  res.json({ leads: loadLeads() });
});

// Create or update a CRM lead.
app.post('/api/admin/leads', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const { id, name, phone, email, source, status, notes } = req.body;
  if (!name) return res.json({ ok: false, error: 'שם חובה' });
  const leads = loadLeads();
  const existing = leads.findIndex(l => l.id === id);
  const lead = { id: id || require('uuid').v4(), name, phone: phone||'', email: email||'', source: source||'', status: status||'חדש', notes: notes||'', createdAt: existing>=0 ? leads[existing].createdAt : new Date().toISOString() };
  if (existing >= 0) leads[existing] = lead;
  else leads.unshift(lead);
  saveLeads(leads);
  res.json({ ok: true, lead });
});

// Delete a CRM lead. Does not touch the lead's CRM card (notes/tasks/calls).
app.delete('/api/admin/leads/:id', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const leads = loadLeads().filter(l => l.id !== req.params.id);
  saveLeads(leads);
  res.json({ ok: true });
});

// Bulk-import leads from pasted rows. Existing leads matched by phone are updated, not duplicated.
app.post('/api/admin/leads/import', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const { leads: newLeads } = req.body;
  if (!Array.isArray(newLeads)) return res.json({ ok: false, error: 'פורמט שגוי' });
  const leads = loadLeads();
  let added = 0;
  newLeads.forEach(l => {
    if (!l.name) return;
    leads.unshift({ id: require('uuid').v4(), name: l.name||'', phone: l.phone||'', email: l.email||'', source: l.source||'CSV', status: l.status||'חדש', notes: l.notes||'', createdAt: new Date().toISOString() });
    added++;
  });
  saveLeads(leads);
  res.json({ ok: true, added });
});

// ── Admin: תבניות הודעות ────────────────────────────────────────
app.get('/api/admin/templates', adminAuthMiddleware, (req, res) => {
  res.json({ templates: loadTemplates() });
});

// Create or update an admin message template.
app.post('/api/admin/templates', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const { name, channel, subject, body } = req.body;
  if (!name || !body) return res.json({ ok: false, error: 'חסרים שדות' });
  const templates = loadTemplates();
  const existing = templates.findIndex(t => t.id === req.body.id);
  const template = { id: req.body.id || uuidv4(), name, channel: channel||'wa', subject: subject||'', body, updatedAt: new Date().toISOString() };
  if (existing >= 0) templates[existing] = template;
  else templates.unshift(template);
  saveTemplates(templates);
  res.json({ ok: true, template });
});

// Delete an admin message template.
app.delete('/api/admin/templates/:id', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const templates = loadTemplates().filter(t => t.id !== req.params.id);
  saveTemplates(templates);
  res.json({ ok: true });
});

// ── Admin: לוג שליחות ───────────────────────────────────────────
app.get('/api/admin/msglog', adminAuthMiddleware, (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  const log = loadMsgLog().slice(0, limit);
  res.json({ log });
});

// ── Admin: שרת קובץ admin.html ──────────────────────────────────
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

// ════════════════════════════════════════════════════════════════
// TRIAL MANAGEMENT
// ════════════════════════════════════════════════════════════════

async function sendTrialEmail(user, type) {
  if (!RESEND_API_KEY && !SMTP_USER) return;
  const daysLeft = type === 'warning' ? 3 : 0;
  const subject = type === 'warning'
    ? 'VaadPro — נותרו 3 ימים לתקופת הניסיון שלך ⏰'
    : 'VaadPro — תקופת הניסיון שלך הסתיימה 🔔';
  const body = type === 'warning'
    ? `שלום ${user.fullName||user.buildingName||''},

תקופת הניסיון שלך ב-VaadPro תסתיים בעוד 3 ימים.

כדי להמשיך ליהנות מהשירות ולא לאבד גישה — צור איתנו קשר לחידוש המנוי.

אימייל: vaadpro15@gmail.com

תודה שאתה משתמש ב-VaadPro!
צוות VaadPro`
    : `שלום ${user.fullName||user.buildingName||''},

תקופת הניסיון החינמית שלך ב-VaadPro הסתיימה היום.

כדי להמשיך לשלוח תזכורות תשלום לדיירים — צור איתנו קשר לחידוש המנוי.

אימייל: vaadpro15@gmail.com
טלפון: צור קשר דרך הווטסאפ

צוות VaadPro`;
  try {
    if (RESEND_API_KEY) {
      await sendEmailResend(user.email, subject, body);
    } else {
      const nodemailer = require('nodemailer');
      const t = nodemailer.createTransport({ service:'gmail', auth:{ user:SMTP_USER, pass:SMTP_PASS } });
      await t.sendMail({ from: SMTP_FROM||SMTP_USER, to: user.email, subject, text: body });
    }
    console.log(`[Trial] ${type} email sent to ${user.email}`);
    return true;
  } catch(e) {
    console.error(`[Trial] email failed for ${user.email}:`, e.message);
    return false;
  }
}

/**
 * Scheduled sweep over all users: warn on trials nearing expiry and suspend
 * those past it. Idempotent per day — safe to re-run manually from the admin
 * panel. Never throws; per-user failures are logged and skipped.
 */
// v2.14.121 — marked on a FRESH list: saving the one read before the mails went out would undo
// a sign-up or a password change made meanwhile.
function markTrialMail(id, kind, now) {
  const users = loadUsers(), u = users.find(x => x.id === id); if (!u) return;
  u._trialEmailSent = { ...(u._trialEmailSent || {}), [kind]: now.toISOString() };
  saveUsers(users);
}
async function runTrialCheck() {
  const users = loadUsers();
  const now   = new Date();
  let warned = 0, expired = 0;

  for (const user of users) {
    if (user.plan !== 'trial' || !user.trialEnd || user.plan === 'unlimited') continue;
    const end      = new Date(user.trialEnd);
    const daysLeft = Math.ceil((end - now) / (1000 * 60 * 60 * 24));
    const lastSent = user._trialEmailSent || {};

    if (daysLeft <= 0 && !lastSent.expired) {
      await sendTrialEmail(user, 'expired');
      markTrialMail(user.id, 'expired', now);
      expired++;
    } else if (daysLeft <= 3 && daysLeft > 0 && !lastSent.warning) {
      await sendTrialEmail(user, 'warning');
      markTrialMail(user.id, 'warning', now);
      warned++;
    }
  }

  if (warned > 0 || expired > 0) {
    console.log(`[Trial] check done: ${warned} warnings, ${expired} expired emails sent`);
  }
  return { warned, expired };
}

// הרץ בדיקה כל 24 שעות
setInterval(runTrialCheck, 24 * 60 * 60 * 1000);
// הרץ גם בהפעלה (אחרי 30 שניות)
setTimeout(runTrialCheck, 30 * 1000);

// ── Admin: עריכת לקוח ───────────────────────────────────────────
// ── v2.14.115 — Admin: כניסה למערכת של לקוח (Super Admin בלבד) ──────
// הסיסמאות שמורות כ-bcrypt — אי אפשר לשחזר אותן, ולכן לא "נכנסים עם הסיסמה".
// במקום זה השרת מנפיק JWT רגיל של אותו משתמש, קצר-מועד (2 שעות) ומסומן imp:<admin>.
// app.html שומר אותו ב-sessionStorage (לשונית אחת בלבד) — לא נוגע ב-vp_token של
// הדפדפן, כך שכניסה לבניין לקוח לא מחליפה את הבניין שלך בלשוניות אחרות.
// כל כניסה נרשמת בכרטיס ה-CRM של הלקוח + בלוג.
const IMPERSONATE_TTL = '2h';
app.post('/api/admin/impersonate', superAdminMiddleware, (req, res) => {
  const email = String((req.body && req.body.email) || '').toLowerCase().trim();
  if (!email) return res.json({ ok: false, error: 'חסר אימייל' });
  const user = loadUsers().find(u => (u.email || '').toLowerCase() === email);
  if (!user) return res.json({ ok: false, error: 'משתמש לא נמצא' });
  if (!user.tenantId) return res.json({ ok: false, error: 'אין בניין משויך למשתמש זה' });
  const by = (req.adminUser && req.adminUser.email) || 'admin';
  const token = jwt.sign({
    userId: user.id, tenantId: user.tenantId, email: user.email,
    buildingName: user.buildingName, fullName: user.fullName || '', tv: user.tokenVersion || 0, imp: by
  }, JWT_SECRET, { expiresIn: IMPERSONATE_TTL });
  console.log(`[impersonate] ${by} → ${user.email} (${user.tenantId})`);
  try {
    const card = getCRMCard(user.tenantId);
    if (!card.calls) card.calls = [];
    card.calls.unshift({ id: uuidv4(), summary: '👁️ כניסת מנהל-על למערכת הלקוח (' + by + ')', ts: new Date().toISOString(), kind: 'impersonate' });
    saveCRMCard(user.tenantId, card);
  } catch (e) { console.warn('[impersonate] CRM log failed:', e.message); }
  res.json({ ok: true, token, buildingName: user.buildingName || '', expiresIn: IMPERSONATE_TTL });
});

app.post('/api/admin/edit-customer', superAdminMiddleware, async (req, res) => {
  const { oldEmail, newEmail, fullName, phone, buildingName, address, password, billing } = req.body;
  if (!oldEmail || !newEmail) return res.json({ ok: false, error: 'חסר אימייל' });
  const newHash = password && password.length >= 6 ? await bcrypt.hash(password, 10) : null;   // v2.14.121 — before the read
  const users = loadUsers();
  const idx = users.findIndex(u => u.email === oldEmail.toLowerCase());
  if (idx < 0) return res.json({ ok: false, error: 'לקוח לא נמצא' });
  // בדוק שהאימייל החדש לא תפוס (אם שונה)
  const newEmailLower = newEmail.toLowerCase();
  if (newEmailLower !== oldEmail.toLowerCase()) {
    if (users.find(u => u.email === newEmailLower)) {
      return res.json({ ok: false, error: 'אימייל זה כבר קיים במערכת' });
    }
    users[idx].email = newEmailLower;
  }
  if (fullName !== undefined) users[idx].fullName = fullName;
  if (phone !== undefined) users[idx].phone = phone;
  if (buildingName) users[idx].buildingName = buildingName;
  if (address !== undefined) users[idx].address = address;
  if (newHash) {
    users[idx].passHash = newHash;
    users[idx].tokenVersion = (users[idx].tokenVersion || 0) + 1;   // v2.14.120
  }
  // billing info (SaaS-level payment tracking)
  if (billing !== undefined) {
    users[idx].billing = billing;
  }
  saveUsers(users);
  res.json({ ok: true });
});

// ── Stage 2: Super-Admin label-override editor ──────────────────────────────
// Reads/writes config.orgType + config.labelOverrides for a customer's tenant
// data file (by email). Writes merge into the EXISTING config (saveTenantData does
// a top-level Object.assign, so we load → merge config → save the whole config).
app.get('/api/admin/labels/:email', superAdminMiddleware, (req, res) => {
  const users = loadUsers();
  const user  = users.find(u => u.email === String(req.params.email || '').toLowerCase());
  if (!user) return res.json({ ok: false, error: 'לקוח לא נמצא' });
  const d = loadTenantData(user.tenantId);
  const cfg = d.config || {};
  res.json({
    ok: true,
    orgType: (cfg.orgType === 'kibbutz') ? 'kibbutz' : 'vaad',
    labelOverrides: cfg.labelOverrides || {},
    labels: getLabels(cfg),
    baseSets: LABELS.he
  });
});

// Stage 2 — write a customer's orgType / labelOverrides (Super Admin only).
// Empty overrides fall through to the built-in vaad labels, so an existing
// customer sees byte-identical text.
app.post('/api/admin/labels/:email', superAdminMiddleware, (req, res) => {
  const users = loadUsers();
  const user  = users.find(u => u.email === String(req.params.email || '').toLowerCase());
  if (!user) return res.json({ ok: false, error: 'לקוח לא נמצא' });
  const { orgType, labelOverrides } = req.body || {};
  const d = loadTenantData(user.tenantId);
  const cfg = Object.assign({}, d.config || {});
  if (orgType === 'vaad' || orgType === 'kibbutz') cfg.orgType = orgType;
  if (labelOverrides && typeof labelOverrides === 'object') {
    // sanitize: keep only known keys under he, drop empties
    const he = {};
    const allowed = Object.keys(LABELS.he.vaad);
    const src = labelOverrides.he || {};
    allowed.forEach(function (k) {
      if (src[k] != null && String(src[k]).trim() !== '') he[k] = String(src[k]).trim();
    });
    cfg.labelOverrides = Object.keys(he).length ? { he: he } : {};
  }
  saveTenantData(user.tenantId, { config: cfg });
  res.json({ ok: true, labels: getLabels(cfg) });
});

// ── Admin: מחיקת לקוח ───────────────────────────────────────────
app.post('/api/admin/delete-customer', superAdminMiddleware, (req, res) => {
  const { email } = req.body;
  if (!email) return res.json({ ok: false, error: 'חסר אימייל' });
  let users = loadUsers();
  const user = users.find(u => u.email === email.toLowerCase());
  if (!user) return res.json({ ok: false, error: 'לקוח לא נמצא' });
  // סגור Baileys session ושחרר RAM לפני מחיקת הנתונים
  const { tenantId } = user;
  // סמן כמחוק — חוסם reconnect מושהה (setTimeout) ו-reconnect בעליית שרת
  deletedTenants.add(tenantId);
  const wa = waClients[tenantId];
  if (wa) {
    stopQrWatch(wa);
    // logout אמיתי מנתק את ה-device אצל WhatsApp (end() לבד משאיר חיבור חי שמתחבר מחדש)
    if (wa.client) {
      try { wa.client.logout(); } catch(e) {
        try { wa.client.end(undefined); } catch(e2) {}
      }
    }
    delete waClients[tenantId];
    console.log(`[delete-customer] WA session logged out and freed for ${tenantId}`);
  }
  // מחק קובץ נתוני הבניין
  const tf = tenantFile(tenantId);
  if (fs.existsSync(tf)) fs.unlinkSync(tf);
  // מחק תיקיית WA session מהדיסק
  const sessionDir = path.join(WA_SESSIONS_DIR, tenantId);
  if (fs.existsSync(sessionDir)) {
    try { fs.rmSync(sessionDir, { recursive: true, force: true }); } catch(e) {}
    console.log(`[delete-customer] WA session dir deleted for ${tenantId}`);
  }
  // ניקוי חוזר מושהה — logout הוא אסינכרוני ועלול לכתוב מחדש creds.json אחרי המחיקה
  setTimeout(() => {
    try {
      if (fs.existsSync(sessionDir)) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        console.log(`[delete-customer] WA session dir re-cleaned for ${tenantId}`);
      }
    } catch(e) {}
  }, 8000);
  // הסר מרשימת המשתמשים
  users = users.filter(u => u.email !== email.toLowerCase());
  saveUsers(users);
  res.json({ ok: true });
});

// ── Admin: זיהוי וניקוי sessions יתומים (WA session בלי user) ──────
// GET = רשימה בלבד (preview). POST = מנתק, מוחק תיקייה ומסיר מהזיכרון.
app.get('/api/admin/orphan-sessions', superAdminMiddleware, (req, res) => {
  const users = loadUsers();
  const validIds = new Set(users.map(u => u.tenantId));
  const orphans = [];
  // sessions על הדיסק
  let dirs = [];
  try { dirs = fs.readdirSync(WA_SESSIONS_DIR); } catch(e) {}
  dirs.forEach(d => {
    try {
      const sd = path.join(WA_SESSIONS_DIR, d);
      if (!fs.statSync(sd).isDirectory()) return;
      if (!validIds.has(d)) {
        const wa = waClients[d];
        orphans.push({ tenantId: d, onDisk: true, inMemory: !!wa, status: wa ? wa.status : null, phone: wa ? wa.phone : null });
      }
    } catch(e) {}
  });
  // sessions בזיכרון בלבד (בלי תיקייה)
  Object.keys(waClients).forEach(tid => {
    if (!validIds.has(tid) && !orphans.find(o => o.tenantId === tid)) {
      orphans.push({ tenantId: tid, onDisk: false, inMemory: true, status: waClients[tid].status, phone: waClients[tid].phone });
    }
  });
  res.json({ ok: true, count: orphans.length, orphans });
});

// Delete WA session dirs on the volume with no matching user (freed disk after tenant deletion).
app.post('/api/admin/orphan-sessions/clean', superAdminMiddleware, (req, res) => {
  const users = loadUsers();
  const validIds = new Set(users.map(u => u.tenantId));
  const { tenantId } = req.body; // אופציונלי — ניקוי ספציפי; בלעדיו מנקה את כל היתומים
  const cleaned = [];
  const targets = new Set();
  let dirs = [];
  try { dirs = fs.readdirSync(WA_SESSIONS_DIR); } catch(e) {}
  dirs.forEach(d => { if (!validIds.has(d)) targets.add(d); });
  Object.keys(waClients).forEach(tid => { if (!validIds.has(tid)) targets.add(tid); });
  targets.forEach(tid => {
    if (tenantId && tid !== tenantId) return;
    deletedTenants.add(tid);
    const wa = waClients[tid];
    if (wa) {
      stopQrWatch(wa);
      if (wa.client) { try { wa.client.logout(); } catch(e) { try { wa.client.end(undefined); } catch(e2) {} } }
      delete waClients[tid];
    }
    const sd = path.join(WA_SESSIONS_DIR, tid);
    try { if (fs.existsSync(sd)) fs.rmSync(sd, { recursive: true, force: true }); } catch(e) {}
    setTimeout(() => { try { if (fs.existsSync(sd)) fs.rmSync(sd, { recursive: true, force: true }); } catch(e) {} }, 8000);
    cleaned.push(tid);
    console.log(`[orphan-clean] removed orphan session ${tid}`);
  });
  res.json({ ok: true, cleaned, count: cleaned.length });
});

// ── Admin: אפס חיבור WhatsApp לבניין/כל הבניינים (שדרוג Baileys) ────
// GET  = רשימת הבניינים הרשומים + סטטוס ה-WA שלהם (preview לפני reset).
// POST = מבצע reset אמיתי (מוחק session, מאלץ QR חדש). body: { tenantId } לבניין
//        בודד, או { all:true } לכל הבניינים הרשומים. server mode בלבד.
// שונה מ-orphan-sessions/clean: זה מאפס בניינים *פעילים* (עם משתמש), לא יתומים.
app.get('/api/admin/wa-buildings', superAdminMiddleware, (req, res) => {
  const users = loadUsers();
  const buildings = users.map(u => {
    const wa = waClients[u.tenantId];
    return {
      tenantId: u.tenantId,
      email:    u.email,
      status:   wa ? wa.status : 'disconnected',
      phone:    wa ? wa.phone : null
    };
  });
  res.json({ ok: true, mode: WA_MODE, count: buildings.length, buildings });
});

app.post('/api/admin/reset-building-wa', superAdminMiddleware, (req, res) => {
  if (WA_MODE !== 'server') {
    return res.json({ ok: false, error: 'reset זמין רק ב-server mode' });
  }
  const { tenantId, all } = req.body || {};
  const users = loadUsers();
  const validIds = new Set(users.map(u => u.tenantId));

  let targets = [];
  if (all) {
    targets = users.map(u => u.tenantId);
  } else if (tenantId && validIds.has(tenantId)) {
    targets = [tenantId];
  } else {
    return res.json({ ok: false, error: 'ציין tenantId תקין או all:true' });
  }

  const reset = [];
  targets.forEach(tid => {
    if (resetBuildingWa(tid)) {
      // Re-init after deferred creds cleanup so a fresh QR is produced.
      setTimeout(() => initWa(tid), 9000);
      reset.push(tid);
    }
  });
  console.log(`[admin/reset-building-wa] reset ${reset.length} building(s): ${reset.join(', ')}`);
  res.json({ ok: true, reset, count: reset.length });
});

// ── Admin: הגדרות גיבוי (שכבה 2) — Super Admin בלבד ───────────────
// GET: מחזיר את מספר ימי השמירה הנוכחי + רשימת הגיבויים הקיימים
app.get('/api/admin/backup-settings', superAdminMiddleware, (req, res) => {
  let backups = [];
  try {
    backups = fs.readdirSync(BACKUPS_DIR)
      .filter(f => f.startsWith('backup-') && f.endsWith('.zip'))
      .map(f => {
        const fp = path.join(BACKUPS_DIR, f);
        let size = 0, mtime = null;
        try { const st = fs.statSync(fp); size = st.size; mtime = st.mtime.toISOString(); } catch(e) {}
        return { name: f, sizeKb: Math.round(size / 1024), mtime };
      })
      .sort((a, b) => (b.mtime || '').localeCompare(a.mtime || ''));
  } catch(e) {}
  const cfg = loadBackupConfig();
  res.json({
    ok: true,
    keepDays: cfg.keepDays,
    emailFreq: cfg.emailFreq,
    lastEmailSent: cfg.lastEmailSent || null,
    adminEmailSet: !!(process.env.ADMIN_EMAIL),
    encrypted: backupKeyOk(),   // v2.14.121
    count: backups.length,
    backups: backups.slice(0, 30)
  });
});

// POST { keepDays?, emailFreq? } — עדכון הגדרות גיבוי (נשמר ל-_backup_config.json, נכנס לתוקף מיד)
app.post('/api/admin/backup-settings', superAdminMiddleware, (req, res) => {
  const { keepDays, emailFreq } = req.body || {};
  const patch = {};
  if (keepDays != null) {
    if (isNaN(parseInt(keepDays, 10))) return res.json({ ok: false, error: 'מספר ימים לא תקין' });
    patch.keepDays = keepDays;
  }
  if (emailFreq != null) {
    if (!['off','daily','weekly','monthly'].includes(emailFreq)) return res.json({ ok: false, error: 'תדירות לא תקינה' });
    patch.emailFreq = emailFreq;
  }
  if (!Object.keys(patch).length) return res.json({ ok: false, error: 'אין מה לעדכן' });
  const cfg = saveBackupConfig(patch);
  console.log(`[Backup] settings updated (keepDays=${cfg.keepDays}, emailFreq=${cfg.emailFreq}) by admin ${req.adminUser && req.adminUser.email}`);
  if (patch.keepDays != null) pruneOldBackups(); // החל מיד — מחק גיבויים שחורגים מהסף החדש
  res.json({ ok: true, keepDays: cfg.keepDays, emailFreq: cfg.emailFreq });
});

// POST — שלח גיבוי off-site עכשיו (בדיקה / כפוי), ללא תלות בתדירות (Super Admin)
app.post('/api/admin/backup-email-now', superAdminMiddleware, async (req, res) => {
  if (!process.env.ADMIN_EMAIL) return res.json({ ok: false, error: 'ADMIN_EMAIL לא מוגדר ב-Railway' });
  if (!RESEND_API_KEY) return res.json({ ok: false, error: 'RESEND_API_KEY לא מוגדר' });
  try {
    const ok = await runOffsiteBackup(true);
    res.json({ ok, error: ok ? null : 'השליחה נכשלה — בדוק לוגים' });
  } catch(e) {
    res.json({ ok: false, error: e.message });
  }
});

// POST — צור גיבוי ידני עכשיו (Super Admin)
app.post('/api/admin/backup-now', superAdminMiddleware, (req, res) => {
  const p = createBackup('manual');
  res.json({ ok: !!p, file: p ? path.basename(p) : null });
});

// POST { file } — מחק גיבוי בודד לפי שם (Super Admin)
app.post('/api/admin/backup-delete', superAdminMiddleware, (req, res) => {
  const { file } = req.body || {};
  // ולידציה קפדנית — רק שם קובץ backup-*.zip, ללא נתיבים (מניעת path traversal)
  if (!file || typeof file !== 'string' ||
      file !== path.basename(file) ||           // אסור תווי נתיב
      !/^backup-[a-z-]+-\d[\d_-]*\.zip$/i.test(file)) {
    return res.json({ ok: false, error: 'שם קובץ לא תקין' });
  }
  const fp = path.join(BACKUPS_DIR, file);
  // ודא שהקובץ אכן בתוך BACKUPS_DIR אחרי resolve
  if (path.dirname(fp) !== BACKUPS_DIR || !fs.existsSync(fp)) {
    return res.json({ ok: false, error: 'הגיבוי לא נמצא' });
  }
  try {
    fs.unlinkSync(fp);
    console.log(`[Backup] deleted ${file} by admin ${req.adminUser && req.adminUser.email}`);
    res.json({ ok: true });
  } catch(e) {
    res.json({ ok: false, error: 'מחיקה נכשלה: ' + e.message });
  }
});

// GET ?file=... — הורדת גיבוי בודד (Super Admin). ולידציה זהה למחיקה (מניעת path traversal)
app.get('/api/admin/backup-download', superAdminMiddleware, (req, res) => {
  const file = req.query.file;
  if (!file || typeof file !== 'string' ||
      file !== path.basename(file) ||
      !/^backup-[a-z-]+-\d[\d_-]*\.zip$/i.test(file)) {
    return res.status(400).json({ ok: false, error: 'שם קובץ לא תקין' });
  }
  const fp = path.join(BACKUPS_DIR, file);
  if (path.dirname(fp) !== BACKUPS_DIR || !fs.existsSync(fp)) {
    return res.status(404).json({ ok: false, error: 'הגיבוי לא נמצא' });
  }
  console.log(`[Backup] downloaded ${file} by admin ${req.adminUser && req.adminUser.email}`);
  res.download(fp, file);
});

// GET — בריאות מערכת (Super Admin): גרסה, uptime, זיכרון, דיסק, לקוחות, WhatsApp
app.get('/api/admin/system-health', superAdminMiddleware, (req, res) => {
  const now = Date.now();
  // — לקוחות —
  let total = 0, active = 0, suspended = 0, trial = 0, expiringSoon = 0, waConnected = 0, waDisconnected = 0, waDeliverySuspect = 0;
  const waDeliverySuspectList = []; // v2.14.49 — which buildings are suspect (name, not just count)
  try {
    const users = loadUsers();
    total = users.length;
    for (const u of users) {
      if (u.suspended === true) suspended++; else active++;
      if (u.plan === 'trial') {
        trial++;
        const te = u.trialEnd ? new Date(u.trialEnd).getTime() : 0;
        if (te && te > now && te - now < 30 * 24 * 60 * 60 * 1000) expiringSoon++;
      }
      const waSlot = waClients[u.tenantId];
      const st = waSlot ? waSlot.status : null;
      if (st === 'ready') waConnected++; else waDisconnected++;
      if (waSlot && waSlot.deliverySuspect) { waDeliverySuspect++; waDeliverySuspectList.push({ tenantId: u.tenantId, name: u.buildingName || u.address || u.email }); }
    }
  } catch(e) {}
  // — נתוני קבצים על הווליום —
  let dataSizeKb = 0, dataFiles = 0;
  try {
    for (const f of fs.readdirSync(DATA_DIR)) {
      if (f.endsWith('.json')) {
        try { dataSizeKb += fs.statSync(path.join(DATA_DIR, f)).size; dataFiles++; } catch(e) {}
      }
    }
    dataSizeKb = Math.round(dataSizeKb / 1024);
  } catch(e) {}
  // — גיבויים —
  let backupCount = 0, lastBackupMtime = null, backupsSizeKb = 0;
  try {
    for (const f of fs.readdirSync(BACKUPS_DIR)) {
      if (f.startsWith('backup-') && f.endsWith('.zip')) {
        backupCount++;
        try {
          const st = fs.statSync(path.join(BACKUPS_DIR, f));
          backupsSizeKb += st.size;
          if (!lastBackupMtime || st.mtimeMs > lastBackupMtime) lastBackupMtime = st.mtimeMs;
        } catch(e) {}
      }
    }
    backupsSizeKb = Math.round(backupsSizeKb / 1024);
  } catch(e) {}
  const mem = process.memoryUsage();
  res.json({
    ok: true,
    version: SERVER_VERSION || '',
    nodeVersion: process.version,
    uptimeSec: Math.round(process.uptime()),
    serverTime: new Date().toISOString(),
    memRssMb: Math.round(mem.rss / 1048576),
    memHeapMb: Math.round(mem.heapUsed / 1048576),
    customers: { total, active, suspended, trial, expiringSoon },
    whatsapp: { connected: waConnected, disconnected: waDisconnected, deliverySuspect: waDeliverySuspect, deliverySuspectList: waDeliverySuspectList },
    data: { files: dataFiles, sizeKb: dataSizeKb },
    backups: { count: backupCount, sizeKb: backupsSizeKb, lastMtime: lastBackupMtime ? new Date(lastBackupMtime).toISOString() : null }
  });
});

// POST — נקה גיבויי startup ישנים (משאיר את האחרון; daily/pre-restore/manual לא נגעים)
app.post('/api/admin/backup-clean-startup', superAdminMiddleware, (req, res) => {
  let removed = 0;
  try {
    const startups = fs.readdirSync(BACKUPS_DIR)
      .filter(f => /^backup-startup-[\d_-]+\.zip$/i.test(f))
      .map(f => {
        const fp = path.join(BACKUPS_DIR, f);
        let mtime = 0; try { mtime = fs.statSync(fp).mtimeMs; } catch(e) {}
        return { f, fp, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime); // החדש ראשון
    // השאר את גיבוי ה-startup האחרון; מחק את כל השאר
    for (let i = 1; i < startups.length; i++) {
      try { fs.unlinkSync(startups[i].fp); removed++; } catch(e) {}
    }
    if (removed > 0) console.log(`[Backup] cleaned ${removed} old startup backup(s) by admin ${req.adminUser && req.adminUser.email}`);
  } catch(e) {
    return res.json({ ok: false, error: e.message });
  }
  res.json({ ok: true, removed });
});

// ── Admin: עדכון סטטוס התקנה ידני ─────────────────────────────
app.post('/api/admin/install-status', adminAuthMiddleware, viewerBlockMiddleware, (req, res) => {
  const { email, status } = req.body;
  if (!email || !status) return res.json({ ok: false, error: 'חסרים פרטים' });
  const statuses = loadInstallStatus();
  statuses[email] = { status, updatedAt: new Date().toISOString() };
  saveInstallStatus(statuses);
  res.json({ ok: true });
});

// Admin dashboard list: customers registered but with no completed install yet.
app.get('/api/admin/waiting-install', adminAuthMiddleware, (req, res) => {
  const users = loadUsers();
  const now = new Date();
  const minDays = parseInt(req.query.days) || 0;
  const statuses = loadInstallStatus();
  const waiting = users
    .filter(u => {
      if (u.plan === 'suspended') return false;
      const daysSince = (now - new Date(u.createdAt)) / (1000*60*60*24);
      if (daysSince < minDays) return false;
      // הוסתר ידנית (הותקן / לא מעוניין)
      const st = statuses[u.email];
      if (st && (st.status === 'installed' || st.status === 'not_interested')) return false;
      // בדוק אם חיבר Bridge לאחרונה (30 ימים)
      const wa = waClients[u.tenantId];
      const activeInMemory = wa && wa.phone;
      const lastConn = u.lastConnectedAt ? new Date(u.lastConnectedAt) : null;
      const daysSinceConn = lastConn ? (now - lastConn) / (1000*60*60*24) : Infinity;
      const recentlyConnected = activeInMemory || daysSinceConn < 30;
      return !recentlyConnected;
    })
    .map(u => {
      const wa = waClients[u.tenantId];
      let waStatus = 'none';
      if (wa) {
        if (wa.status === 'ready' || wa.status === 'connected') waStatus = 'ready';
        else if (wa.status === 'qr') waStatus = 'qr';
        else if (wa.status === 'qr_expired') waStatus = 'qr_expired';
        else if (wa.status === 'reconnecting') waStatus = 'reconnecting';
        else waStatus = wa.status || 'connecting';
      }
      return {
        email: u.email,
        fullName: u.fullName||'',
        buildingName: u.buildingName||'',
        address: u.address||'',
        buildingPlaceId: u.buildingPlaceId||'',
        phone: u.phone||'',
        createdAt: u.createdAt,
        daysSince: Math.floor((now - new Date(u.createdAt)) / (1000*60*60*24)),
        plan: u.plan,
        trialEnd: u.trialEnd||null,
        maxTenantsOverride: u.maxTenantsOverride||null,
        lastConnectedAt: u.lastConnectedAt||null,
        waStatus,
        installStatus: (statuses[u.email] && statuses[u.email].status) || 'pending'
      };
    })
    .sort((a,b) => b.daysSince - a.daysSince);
  res.json({ waiting });
});

// ── Admin: הרצת בדיקת Trial ידנית ──────────────────────────────
app.post('/api/admin/trial-check', adminAuthMiddleware, async (req, res) => {
  const result = await runTrialCheck();
  res.json({ ok: true, ...result });
});

// ── Admin: לקוחות שפג/עומד לפוג ─────────────────────────────────
app.get('/api/admin/trials', adminAuthMiddleware, (req, res) => {
  const now   = new Date();
  const users = loadUsers();
  const trials = users
    .filter(u => u.plan === 'trial' && u.trialEnd)
    .map(u => {
      const end      = new Date(u.trialEnd);
      const daysLeft = Math.ceil((end - now) / (1000 * 60 * 60 * 24));
      return { email: u.email, fullName: u.fullName||'', buildingName: u.buildingName, phone: u.phone||'', trialEnd: u.trialEnd, daysLeft, expired: daysLeft <= 0 };
    })
    .sort((a, b) => a.daysLeft - b.daysLeft);
  res.json({ trials });
});

// ====================================================================
// SECTION 13 — BUILDING MAINTENANCE MODULE
// ====================================================================

// ═══════════════════════════════════════════════════════════════
// ── תחזוקת בניין (Maintenance Module) ──────────────────────────
// ═══════════════════════════════════════════════════════════════

const DEFAULT_MAINTENANCE_TASKS = [
  { name: 'בדיקת מעלית',            frequencyMonths: 12, alertDaysBefore: 30, icon: '🛗' },
  { name: 'בדיקת מטפי כיבוי',       frequencyMonths: 12, alertDaysBefore: 30, icon: '🧯' },
  { name: 'בדיקת גלאי עשן',          frequencyMonths: 12, alertDaysBefore: 30, icon: '🔔' },
  { name: 'חידוש ביטוח בניין',       frequencyMonths: 12, alertDaysBefore: 45, icon: '📋' },
  { name: 'בדיקת גנרטור',            frequencyMonths: 6,  alertDaysBefore: 14, icon: '⚡' },
  { name: 'ניקוי מאגר / מיכל מים',  frequencyMonths: 6,  alertDaysBefore: 14, icon: '💧' },
  { name: 'בדיקת דוד שמש',           frequencyMonths: 6,  alertDaysBefore: 14, icon: '☀️' },
  { name: 'בדיקת תאורת חירום',       frequencyMonths: 3,  alertDaysBefore: 14, icon: '💡' },
  { name: 'ניקוי גג וביוב',          frequencyMonths: 6,  alertDaysBefore: 14, icon: '🏠' },
  { name: 'טיפול גינה',              frequencyMonths: 1,  alertDaysBefore: 3,  icon: '🌿' },
];

/**
 * Read a building's maintenance task list. @param {string} tenantId @returns {object[]} */
function loadMaintenance(tenantId) {
  const d = loadTenantData(tenantId);
  return d.maintenance || [];
}

/**
 * Persist a building's maintenance task list (full replace of the array).
 * @param {string} tenantId @param {object[]} tasks */
function saveMaintenance(tenantId, tasks) {
  saveTenantData(tenantId, { maintenance: tasks });
}

/**
 * Next due date = lastDone + frequencyMonths, as 'YYYY-MM-DD'.
 * Returns null when the task has never been done (nothing to schedule from).
 * @param {string|null} lastDone - 'YYYY-MM-DD'
 * @param {number} frequencyMonths
 * @returns {string|null}
 */
function calcNextDue(lastDone, frequencyMonths) {
  if (!lastDone) return null;
  // v2.14.127 — 30.1 + 1 month = 28.2 (was 2.3: the short month was skipped, and the task stayed
  // on the 1st from then on)
  const p = String(lastDone).slice(0, 10).split('-').map(Number);
  const last = new Date(Date.UTC(p[0], p[1] - 1 + Number(frequencyMonths) + 1, 0));
  if (isNaN(last.getTime())) return null;
  return last.toISOString().slice(0, 8) + String(Math.min(p[2], last.getUTCDate())).padStart(2, '0');
}

// GET — רשימת משימות תחזוקה
app.get('/api/maintenance', authMiddleware, (req, res) => {
  const tasks = loadMaintenance(req.user.tenantId);
  res.json({ tasks });
});

// GET — ברירת מחדל מוצעת
app.get('/api/maintenance/defaults', authMiddleware, (req, res) => {
  res.json({ defaults: DEFAULT_MAINTENANCE_TASKS });
});

// POST — הוסף משימה
app.post('/api/maintenance', authMiddleware, (req, res) => {
  const tasks = loadMaintenance(req.user.tenantId);
  const { name, frequencyMonths, alertDaysBefore, alertTo, alertMethod, notes, icon, lastDone } = req.body;
  if (!name || !frequencyMonths) return res.json({ ok: false, error: 'שם ותדירות הם שדות חובה' });
  const task = {
    id: uuidv4(),
    name, icon: icon || '🔧',
    frequencyMonths: Number(frequencyMonths),
    alertDaysBefore: Number(alertDaysBefore) || 14,
    alertTo: alertTo || [],
    alertMethod: alertMethod || ['whatsapp'],
    notes: notes || '',
    lastDone: lastDone || null,
    nextDue: lastDone ? calcNextDue(lastDone, Number(frequencyMonths)) : null,
    createdAt: new Date().toISOString()
  };
  tasks.push(task);
  saveMaintenance(req.user.tenantId, tasks);
  res.json({ ok: true, task });
});

// PUT — עדכון משימה
app.put('/api/maintenance/:id', authMiddleware, (req, res) => {
  const tasks = loadMaintenance(req.user.tenantId);
  const idx = tasks.findIndex(t => t.id === req.params.id);
  if (idx === -1) return res.json({ ok: false, error: 'משימה לא נמצאה' });
  const updated = Object.assign(tasks[idx], req.body);
  updated.nextDue = updated.lastDone ? calcNextDue(updated.lastDone, updated.frequencyMonths) : null;
  tasks[idx] = updated;
  saveMaintenance(req.user.tenantId, tasks);
  res.json({ ok: true, task: updated });
});

// POST — סמן "בוצע" → מחשב תאריך הבא
app.post('/api/maintenance/:id/done', authMiddleware, (req, res) => {
  const tasks = loadMaintenance(req.user.tenantId);
  const task = tasks.find(t => t.id === req.params.id);
  if (!task) return res.json({ ok: false, error: 'משימה לא נמצאה' });
  const doneDate = req.body.date || new Date().toISOString().split('T')[0];
  task.lastDone = doneDate;
  task.nextDue  = calcNextDue(doneDate, task.frequencyMonths);
  saveMaintenance(req.user.tenantId, tasks);
  res.json({ ok: true, task });
});

// DELETE — מחק משימה
app.delete('/api/maintenance/:id', authMiddleware, (req, res) => {
  let tasks = loadMaintenance(req.user.tenantId);
  tasks = tasks.filter(t => t.id !== req.params.id);
  saveMaintenance(req.user.tenantId, tasks);
  res.json({ ok: true });
});

// POST — שלח תזכורת ידנית
app.post('/api/maintenance/:id/alert', authMiddleware, async (req, res) => {
  const tasks = loadMaintenance(req.user.tenantId);
  const task  = tasks.find(t => t.id === req.params.id);
  if (!task) return res.json({ ok: false, error: 'משימה לא נמצאה' });

  const d = loadTenantData(req.user.tenantId);
  const nextDueStr = task.nextDue || '(לא נקבע)';
  const msg = `🔧 תזכורת תחזוקה — VaadPro\n\n${task.icon || '🔧'} *${task.name}*\nתאריך יעד: ${nextDueStr}\n\n${task.notes ? 'הערות: ' + task.notes : ''}`.trim();

  let sentWa = 0, sentEmail = 0, errors = [];

  for (const recipient of (task.alertTo || [])) {
    // recipient יכול להיות tenant id או אובייקט {phone, email, name}
    let phone = null, email = null, name = '';
    if (typeof recipient !== 'object') {
      // חפש בדיירים — השווה כstring כי id יכול להיות number או string
      const tenant = (d.tenants || []).find(t => String(t.id) === String(recipient));
      if (tenant) { phone = tenant.phone; email = tenant.email; name = tenant.name; }
    } else {
      phone = recipient.phone; email = recipient.email; name = recipient.name || '';
    }

    if ((task.alertMethod || []).includes('whatsapp') && phone) {
      try { await sendWaMsg(req.user.tenantId, phone, msg); sentWa++; }
      catch(e) { errors.push(`WA ${name}: ${e.message}`); }
    }
    if ((task.alertMethod || []).includes('email') && email) {
      try {
        await sendBuildingMail(req.user.tenantId, email, `תזכורת תחזוקה: ${task.name}`, escHtmlSrv(msg).replace(/\n/g, '<br>'), true);
        sentEmail++;
      } catch(e) { errors.push(`Email ${name}: ${e.message}`); }
    }
  }

  // לוג התראה
  task.lastAlertSent = new Date().toISOString();
  saveMaintenance(req.user.tenantId, tasks);

  res.json({ ok: true, sentWa, sentEmail, errors });
});

// ── Manual "close previous month now" (v2.14.8) ───────────────────
// Lets a user trigger the previous-month debt accrual on demand instead of
// waiting for the 1st-of-month cron. Scoped to the CALLER's building only
// (req.user.tenantId) — unlike the cron, which sweeps every building. Closes
// BOTH the main account (closeMonthUnpaidForBuilding) AND extra accounts
// (closeExtraAccountsForBuilding), per the locked "main == extra" principle.
// Both are idempotency-guarded (closedMonths / closedMonthsExtra), so a
// double-click is a safe NO-OP — no double accrual. Does NOT accept a month
// parameter: it always closes the PREVIOUS calendar month, same as the cron.
app.post('/api/close-previous-month', authMiddleware, (req, res) => {
  try {
    const prevKey      = monthBeforeKey(getMonthKey({}));   // v2.14.127 — the month the page names (Israel)
    const prevHebMonth = HEBREW_MONTHS[Number(prevKey.slice(5)) - 1];

    const d = loadTenantData(req.user.tenantId);
    if (!d.tenants || !d.tenants.length) {
      return res.json({ ok: true, month: prevKey, closed: 0, closedExtra: 0, alreadyClosed: false, note: 'אין דיירים' });
    }

    // Snapshot "already closed?" BEFORE the calls (the helpers push the marker).
    const wasMainClosed  = Array.isArray(d.closedMonths)      && d.closedMonths.includes(prevKey);
    const wasExtraClosed = Array.isArray(d.closedMonthsExtra) && d.closedMonthsExtra.includes(prevKey);

    const main  = closeMonthUnpaidForBuilding(d, prevKey, prevHebMonth);
    const extra = closeExtraAccountsForBuilding(d, prevKey);

    if (main.changed || extra.changed) {
      // v2.14.100 — stamp only the part this click actually closed
      if (main.changed)  noteMonthClose(d, prevKey, 'main', 'manual');
      if (extra.changed) noteMonthClose(d, prevKey, 'extra', 'manual');
      saveTenantData(req.user.tenantId, {
        tenants: d.tenants,
        paymentHistory: d.paymentHistory,
        closedMonths: d.closedMonths,
        closedMonthsExtra: d.closedMonthsExtra,
        monthCloseLog: d.monthCloseLog
      });
    }

    return res.json({
      ok: true,
      month: prevKey,
      hebMonth: prevHebMonth,
      closed: main.closed,
      closedExtra: extra.closed,
      alreadyClosed: wasMainClosed && wasExtraClosed
    });
  } catch (e) {
    console.error('[close-previous-month]', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// ── POST /api/apply-closed-month-payment ────────────────────────────
// FIX 2 (v2.14.39) — the ONLY sanctioned reverse-accrual. When a late payment
// arrives for a month that is ALREADY closed (its debt already accrued into
// openingDebt by closeMonthUnpaidForBuilding), the automatic split refuses to
// touch it (GUARDRAIL 3 — closed month = wall). This endpoint applies it, but
// ONLY on explicit operator approval, and ONLY ONCE.
//
// ⚠️ This is a SECOND writer of openingDebt besides closeMonthUnpaidForBuilding.
// The whole safety of the feature rests on the RECEIPT: a debtOffset stamp with
// reversedFrom===month on a paymentHistory record for that month. Before
// subtracting, we look for that receipt; if present, we NO-OP. So a double
// click, a page reload + re-click, an agent re-detect, or a redeploy can never
// subtract twice — the Randi bug cannot be reborn from this direction.
//
// The accrual MATH in closeMonthUnpaidForBuilding is NOT touched (byte-identical).
// This endpoint only reverses, per-payment, what close already accrued.
app.post('/api/apply-closed-month-payment', authMiddleware, (req, res) => {
  try {
    const { tenantId, month, scope, accountId, paidAmount, payerName } = req.body || {};
    if (!tenantId || !month) return res.status(400).json({ ok: false, error: 'tenantId ו-month נדרשים' });
    if (!/^\d{4}-\d{2}$/.test(String(month))) return res.status(400).json({ ok: false, error: 'month חייב להיות בפורמט YYYY-MM' });

    const d = loadTenantData(req.user.tenantId);
    const tid = String(tenantId);
    const tenant = (d.tenants || []).find(t => String(t.id) === tid);
    if (!tenant) return res.status(404).json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });

    const isExtra = scope === 'extra';
    // Confirm the month really is closed for the relevant space — otherwise this
    // is not a closed-month payment at all and the normal paths should handle it.
    const closedList = isExtra
      ? (Array.isArray(d.closedMonthsExtra) ? d.closedMonthsExtra : [])
      : (Array.isArray(d.closedMonths) ? d.closedMonths : []);
    if (!closedList.includes(month)) {
      return res.status(409).json({ ok: false, error: `חודש ${month} אינו סגור ל${isExtra ? 'חשבון נוסף' : 'חשבון הראשי'} — השתמש בנתיב הרגיל, לא בזקיפה.` });
    }

    const mIdx  = parseInt(String(month).split('-')[1]) - 1;
    const heb   = HEBREW_MONTHS[mIdx];

    let acc = null;
    if (isExtra) {
      acc = (tenant.extraAccounts || []).find(a => String(a.id) === String(accountId));
      if (!acc) return res.status(404).json({ ok: false, error: 'חשבון נוסף לא נמצא' });
    }

    // Per-month charge, tariff-aware for the main account (frozen historical rate),
    // acc.amount for an extra account. NOTE (v2.14.39b): since v2.14.39a the debt
    // math subtracts the FULL paidAmount and no longer depends on `charge`; charge
    // is only metadata on the record + receipt. So we must NOT block a member whose
    // monthly dues are 0 (e.g. a member who owes nothing monthly but sent money —
    // the whole payment legitimately becomes credit). The real invariant is that
    // the PAID amount is positive; that is checked after `paid` is resolved below.
    const charge = isExtra
      ? extraAmountForMonth(d, acc, month)   // v2.14.76 (1ג) — the month's dated amount
      : resolveTariffRate(tenant, d.defaultTariffs, month, (tenant.customAmount) || (d.config && d.config.amount) || 300);

    // paymentHistory key + record space (main vs extra).
    // v2.14.78 (1ה, ו6-A): ONE store for both — an extra account's record goes to
    // paymentHistory[tid__acc__id], the key every reader uses (split, report, portal,
    // accHasMoney). Before, it went to a separate d.extraPaymentHistory nobody read.
    const phKey = isExtra ? (tid + '__acc__' + acc.id) : tid;
    const store = d.paymentHistory || (d.paymentHistory = {});
    if (!store[phKey]) store[phKey] = [];
    const recs = store[phKey];

    // ── RECEIPT GUARD (the load-bearing safety property) ──────────────
    // If ANY record for this month already carries a reverse-accrual receipt,
    // this payment was already applied → NO-OP. Idempotent by construction.
    // v2.14.78: an extra account's receipt may still sit in the legacy store.
    const legacyRecs = isExtra && d.extraPaymentHistory && Array.isArray(d.extraPaymentHistory[phKey]) ? d.extraPaymentHistory[phKey] : [];
    const already = recs.concat(legacyRecs).find(r => r.month === month && r.debtOffset && r.debtOffset.reversedFrom === month);
    if (already) {
      return res.json({ ok: true, applied: false, alreadyApplied: true, month, charge, openingDebt: tenant.openingDebt, note: 'כבר נזקף — לא בוצעה פעולה נוספת' });
    }

    // ── Reverse the accrual: openingDebt -= FULL paidAmount (v2.14.39a) ──
    // The operator's approval IS the authorization that this payment belongs to
    // this account (dues / ערבות הדדית). So we subtract the WHOLE amount paid, not
    // just the month charge: it first swallows the accrued month debt + any prior
    // openingDebt, and any remainder drives openingDebt NEGATIVE — which every
    // derivation (getCreditBalance) reads as forward CREDIT. This is safe ONLY
    // because a human confirmed the payment (the "התעלם" button is the escape hatch
    // for non-dues money). No floor: a genuine overpayment legitimately becomes
    // credit, exactly like a live overpayment on an OPEN month. Idempotency is still
    // enforced by the receipt guard above — this can run at most once per payment.
    const before = isExtra
      ? (parseFloat(acc.openingDebt) || 0)   // extra accounts carry their own openingDebt
      : (parseFloat(tenant.openingDebt) || 0); // main; may already be negative (existing credit)
    const paid   = paidAmount != null ? (parseFloat(paidAmount) || 0) : charge;
    if (!(paid > 0)) return res.status(400).json({ ok: false, error: 'סכום התשלום לזקיפה אינו חיובי' });
    const reversed = paid;                               // full amount applied
    const after  = Math.round((before - reversed) * 100) / 100; // may be negative → credit
    if (isExtra) {
      acc.openingDebt = after; // extra accounts carry their own openingDebt
    } else {
      tenant.openingDebt = after;
    }

    // ── Write the settled record + the RECEIPT ────────────────────────
    // Remove any stale non-receipt record for this month first (there shouldn't be
    // one — close deletes unpaid records — but be defensive), then add the settled
    // record carrying the receipt. sentLog is set so status reads paid.
    const kept = recs.filter(r => r.month !== month);
    kept.push({
      month,
      paid: true,
      amount: charge,
      paidAmount: paid,
      date: new Date().toISOString().split('T')[0],
      type: isExtra ? 'bank_import' : 'manual',
      name: tenant.name,
      payerName: payerName || '',
      debtOffset: {
        reversedFrom: month,      // ← the receipt: proves this month was reverse-accrued
        monthCharge: charge,
        reversedAmount: reversed, // full paidAmount applied to openingDebt (v2.14.39a)
        appliedAt: new Date().toISOString()
      }
    });
    store[phKey] = kept;

    // sentLog key so the month reads as paid in every derivation.
    const slKey = isExtra ? (phKey + '_' + heb) : (tid + '_' + heb);
    // v2.14.127 — a month older than the 12-month window goes to the archive: its name in sentLog
    // belongs to THIS year's month by now (approving July 2026 in July 2027 erased July 2027).
    if (!d.sentLog) d.sentLog = {};
    const slVal = `manual_paid_${new Date().toISOString()}_${paid}_payer_${payerName || ''}`;
    if (month < crMonthAdd(getMonthKey({}), -11)) {
      d.sentLogArchive = Object.assign({}, d.sentLogArchive || {});
      d.sentLogArchive[month] = Object.assign({}, d.sentLogArchive[month] || {}, { [slKey]: slVal });
    } else d.sentLog[slKey] = slVal;

    // Drop this hit from the pending queue (match tenant+month+scope+account).
    if (Array.isArray(d.pendingClosedMonthPayments)) {
      d.pendingClosedMonthPayments = d.pendingClosedMonthPayments.filter(h =>
        !(String(h.tenantId) === tid && h.month === month && (h.scope || 'main') === (scope || 'main') && String(h.accountId || '') === String(accountId || ''))
      );
    }

    const savePatch = { sentLog: d.sentLog, paymentHistory: d.paymentHistory, tenants: d.tenants };
    if (d.sentLogArchive) savePatch.sentLogArchive = d.sentLogArchive;
    if (Array.isArray(d.pendingClosedMonthPayments)) savePatch.pendingClosedMonthPayments = d.pendingClosedMonthPayments;
    saveTenantData(req.user.tenantId, savePatch);

    return res.json({ ok: true, applied: true, month, scope: scope || 'main', accountId: accountId || null, charge, reversed, openingDebtBefore: before, openingDebt: after });
  } catch (e) {
    console.error('[apply-closed-month-payment]', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// ── POST /api/apply-ambiguous-match (v2.14.42) ──────────────────────
// Resolve ONE row the AGENT parked in d.pendingAmbiguousMatches because a bank
// line matched 2+ members with no tie-breaker. Unlike the closed-month endpoint
// this does NOT reverse-accrue — the payment's month is OPEN, so it is recorded
// exactly like a normal bank import to the tenant the OPERATOR picked. The row is
// then removed from the queue. Idempotency + the manual/agent overlap are handled
// by the shared bank fingerprint: if the same row was already written by a manual
// import, its fingerprint is in importedBankFingerprints and we treat this as a
// no-op drop (never a double-write).
app.post('/api/apply-ambiguous-match', authMiddleware, (req, res) => {
  try {
    const { rowKey, tenantId, decision } = req.body || {};
    if (!rowKey) return res.status(400).json({ ok: false, error: 'rowKey נדרש' });
    if (decision !== 'ignore' && !tenantId) return res.status(400).json({ ok: false, error: 'tenantId נדרש לשיוך' });

    const d = loadTenantData(req.user.tenantId);
    const queue = Array.isArray(d.pendingAmbiguousMatches) ? d.pendingAmbiguousMatches : [];
    // rowKey identifies the queued row (rowIdx+amount+date+payer+scope), same shape
    // the agent de-dupes on, so it is stable across reloads.
    // v2.14.78 (1ה): ambiguousRowKey — main rows byte-identical to the old key; an
    // extra-account row (scope 'extra') also carries its templateId.
    const keyOf = ambiguousRowKey;
    const row = queue.find(h => keyOf(h) === rowKey);
    if (!row) return res.json({ ok: true, applied: false, notFound: true, note: 'השורה כבר טופלה או הוסרה' });

    // ── v2.14.78 (1ה, ו5-A): a row from an EXTRA ACCOUNT's file ──────────
    // Same rules as the main branch below, on the account's keys: the chosen member must
    // have the account; the account's OWN fingerprints decide "already written"; a CLOSED
    // month is never written — the row moves to the closed-month queue (operator approval).
    if (row.scope === 'extra' && row.templateId) {
      const tplR = (d.accountTemplates || []).find(t => t && t.id === row.templateId);
      const fpAcc = accFpList(d, row.templateId).slice();
      const fpA  = bankRowFingerprint(row.date, row.amount, row.rawText || row.payerName || '', '');
      const fpAL = bankRowFingerprint(row.date, row.amount, row.rawText || row.payerName || '');
      const writtenA = bankFpAlreadySeen(new Set(fpAcc), bankFpPrefixes(fpAcc), fpA, fpAL);
      let appliedA = false, queuedClosed = false, tenantA = null;
      const patchA = {};
      if (decision !== 'ignore' && !writtenA) {
        tenantA = (d.tenants || []).find(t => String(t.id) === String(tenantId));
        if (!tenantA) return res.status(404).json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });
        const accA = tplR ? accLinkedToTemplate(tenantA, tplR, d.accountTemplates || []) : null;
        if (!accA || accA.active === false) return res.status(400).json({ ok: false, error: 'ל' + getLabels((d && d.config) || {}).person + ' הזה אין חשבון ' + (row.accountLabel || '') + ' פעיל — שייכו אותו קודם, או בחרו ' + getLabels((d && d.config) || {}).person + ' אחר.' });
        const mk = bankRowMonthKey(row.date) || getMonthKey(d.config);
        if ((d.closedMonthsExtra || []).includes(mk)) {
          const q = Array.isArray(d.pendingClosedMonthPayments) ? d.pendingClosedMonthPayments : [];
          const k = [tenantA.id, mk, 'extra', accA.id].join('|');
          if (!q.some(h => [h.tenantId, h.month, h.scope || 'main', h.accountId || ''].join('|') === k)) {
            q.push({ detectedAt: new Date().toISOString(), source: 'ambiguous', tenantId: tenantA.id, name: tenantA.name + ' (' + (row.accountLabel || '') + ')',
              month: mk, scope: 'extra', accountId: accA.id, templateId: row.templateId, amount: row.amount, charge: row.amount,
              payerName: row.payerName || '', note: row.note || '', prevDebt: Math.round((parseFloat(accA.openingDebt) || 0) * 100) / 100 });
          }
          patchA.pendingClosedMonthPayments = q;
          queuedClosed = true;
        } else {
          const phKey = String(tenantA.id) + '__acc__' + accA.id;
          const slKey = phKey + '_' + HEBREW_MONTHS[parseInt(String(mk).split('-')[1]) - 1];
          const accrued = accumulatePaidAmount((d.sentLog || {})[slKey], row.amount);
          d.sentLog = Object.assign({}, d.sentLog || {});
          d.sentLog[slKey] = `bank_import_${new Date().toISOString()}_${accrued}_payer_${row.payerName || ''}`;
          const add = {}; add[phKey] = [{ month: mk, paid: true, amount: crSuspendedIn(accA, mk) ? 0 : extraAmountForMonth(d, accA, mk),
            paidAmount: accrued, date: new Date().toISOString().split('T')[0], type: 'bank_import', name: tenantA.name, payerName: row.payerName || '' }];
          patchA.sentLog = d.sentLog;
          patchA.paymentHistory = mergeExtraPaymentHistory(d.paymentHistory || (d.paymentHistory = {}), add);
          appliedA = true;
        }
        fpAcc.push(fpA);
        patchA.importedBankFingerprintsAcc = Object.assign({}, d.importedBankFingerprintsAcc || {}, { [row.templateId]: fpAcc.length > 5000 ? fpAcc.slice(fpAcc.length - 5000) : fpAcc });
      }
      d.pendingAmbiguousMatches = queue.filter(h => keyOf(h) !== rowKey);
      patchA.pendingAmbiguousMatches = d.pendingAmbiguousMatches;
      saveTenantData(req.user.tenantId, patchA);
      return res.json({ ok: true, applied: appliedA, queuedClosed, alreadyWritten: writtenA, decision: decision || 'assign',
                        tenantName: tenantA ? tenantA.name : null, remaining: d.pendingAmbiguousMatches.length });
    }

    // Shared-fingerprint overlap guard: if a manual import already wrote this row,
    // its fingerprint is present → do NOT write again, just drop from the queue.
    const fpList = Array.isArray(d.importedBankFingerprints) ? d.importedBankFingerprints : [];
    const fp = bankRowFingerprint(row.date, row.amount, row.rawText || row.payerName || '', '');
    const fpLegacy = bankRowFingerprint(row.date, row.amount, row.rawText || row.payerName || '');
    const alreadyWritten = bankFpAlreadySeen(new Set(fpList), bankFpPrefixes(fpList), fp, fpLegacy);   // v2.14.66: both directions

    let applied = false, tenant = null;
    if (decision !== 'ignore' && !alreadyWritten) {
      const tid = String(tenantId);
      tenant = (d.tenants || []).find(t => String(t.id) === tid);
      if (!tenant) return res.status(404).json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });

      // Resolve the payment's month from its date (fallback: current month), Hebrew key.
      const mk = bankRowMonthKey(row.date) || getMonthKey(d.config);
      const heb = HEBREW_MONTHS[parseInt(String(mk).split('-')[1]) - 1];
      const slKey = tid + '_' + heb;

      // ACCUMULATE onto any existing amount for this tenant-month (same rule as the
      // manual ambiguous-apply: two rows to one member, or agent-on-top-of-existing,
      // must sum — never overwrite).
      // v2.14.58: shared helper — the old inline `manual_paid_([\d.]+)` parse read the
      // ISO YEAR (2026) out of a manual_paid value and added it to the payment.
      const accrued = accumulatePaidAmount((d.sentLog || {})[slKey], row.amount);
      if (!d.sentLog) d.sentLog = {};
      d.sentLog[slKey] = `bank_import_${new Date().toISOString()}_${accrued}_payer_${row.payerName || ''}`;

      // paymentHistory record for the resolved tenant + month.
      const tdForHistory = { paymentHistory: d.paymentHistory || (d.paymentHistory = {}) };
      const rate = paymentRateForMonth(tenant, d.defaultTariffs, mk, (tenant.customAmount) || (d.config && d.config.amount) || 300);   // v2.14.70: suspended month → 0
      // v2.14.58: the month record carries the ACCUMULATED total (recordPayment
      // replaces the month record; closeMonthUnpaid reads its paidAmount).
      recordPayment(tdForHistory, tid, mk, 'bank', rate, tenant.name, row.payerName || '', accrued);

      // Persist the fingerprint so a later manual/agent run won't re-import this row.
      if (!fpList.includes(fp)) fpList.push(fp);
      d.importedBankFingerprints = fpList.length > 5000 ? fpList.slice(fpList.length - 5000) : fpList;
      applied = true;
    }

    // Drop the row from the queue in every branch (assigned, ignored, or already-written).
    d.pendingAmbiguousMatches = queue.filter(h => keyOf(h) !== rowKey);

    const savePatch = { pendingAmbiguousMatches: d.pendingAmbiguousMatches };
    if (applied) { savePatch.sentLog = d.sentLog; savePatch.paymentHistory = d.paymentHistory; savePatch.importedBankFingerprints = d.importedBankFingerprints; }
    saveTenantData(req.user.tenantId, savePatch);

    return res.json({ ok: true, applied, alreadyWritten, decision: decision || 'assign',
                      tenantName: tenant ? tenant.name : null, remaining: d.pendingAmbiguousMatches.length });
  } catch (e) {
    console.error('[apply-ambiguous-match]', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// ====================================================================
// SECTION 14 — MONTH CLOSE  (⚠️ DEBT ACCRUAL)
// closeMonthUnpaid is the ONLY place unpaid balances accrue into
// openingDebt. Do not replicate this logic anywhere else.
// ====================================================================

// ── סגירת חודש — רישום דיירים שלא שילמו ───────────────────────
// רץ ב-1 לחודש, כותב paid:false לכל דייר שאין לו רשומה לחודש הקודם.
// לא נוגע ברשומות קיימות — רק מוסיף חסרות.
// ── Per-building month-close (extracted v2.14.8, Option A) ─────────
// Extracted VERBATIM from closeMonthUnpaid's per-building loop body so the
// accrual logic is reused, never copied. closeMonthUnpaid (global cron path)
// AND the manual POST /api/close-previous-month endpoint both call this.
// ⭐ IDEMPOTENCY GUARD (v2.14.8): a per-building d.closedMonths[] marker makes
// re-running the SAME prevKey a NO-OP. closeMonthUnpaid was NOT idempotent —
// a second run double-accrued (unpaid 300→600, partial shortfall, overpay
// credit). It was safe only because the cron is gated to getDate()===1; a
// manual button (or a Railway redeploy firing the cron twice on the 1st)
// would double-accrue without this guard. shortfallBanked/creditBanked guard
// the live DISPLAY derivation against a single close — they do NOT make the
// accrual re-runnable. This marker does.
// Returns { changed, closed }. Mutates d (tenants[].openingDebt, paymentHistory,
// closedMonths) in place; the CALLER is responsible for saveTenantData.
function closeMonthUnpaidForBuilding(d, prevKey, prevHebMonth) {
  if (!d.paymentHistory) d.paymentHistory = {};
  if (!Array.isArray(d.closedMonths)) d.closedMonths = [];
  // ⭐ Already closed this month for this building → NO-OP (prevents double-accrual).
  if (d.closedMonths.includes(prevKey)) return { changed: false, closed: 0 };

  let changed = false;
  let closed  = 0;

      for (const tenant of d.tenants) {
        const tid = String(tenant.id);
        if (!d.paymentHistory[tid]) d.paymentHistory[tid] = [];

        // ⏸ v2.14.31 — collection suspension (exempt). A tenant flagged
        // suspended===true accrues NO new debt for the closing month. Existing
        // openingDebt/history is untouched (design 3A: prior debt is kept &
        // displayed, only forward accrual freezes). Skip BEFORE any amount math.
        if (tenant.suspended === true) continue;

        const amount = parseFloat(tenant.customAmount || (d.config && d.config.amount) || 300);

        // בדוק אם יש רשומה לחודש הקודם
        const existing = d.paymentHistory[tid].find(r => r.month === prevKey);

        if (existing) {
          // רשומה קיימת — אם לא שולמה, צבור ל-openingDebt ומחק את הרשומה
          if (!existing.paid) {
            // ⭐ v2.14.62 — CREDIT IS CONSUMED, NOT WIPED. The old `Math.max(0, openingDebt)`
            // erased an existing credit (negative openingDebt) the first time a month closed
            // unpaid, and opened a debt instead (prepaid member: credit 2530 → debt 230).
            // The charge is now deducted from the credit; for openingDebt >= 0 the result is
            // byte-for-byte the old one. Partial/overpay branches never clamped.
            tenant.openingDebt = Math.round(
              ((parseFloat(tenant.openingDebt) || 0) + amount) * 100
            ) / 100;
            d.paymentHistory[tid] = d.paymentHistory[tid].filter(r => r.month !== prevKey);
            changed = true;
            closed++;
          } else {
            // ⚠️ הרשומה אומרת paid:true — אמת מול sentLog (מקור האמת).
            // אם sentLog של החודש הקודם לא מאשר תשלום (לא bank_import/manual_paid),
            // זו רשומה חשודה כמו מקרה "תמי" (paid:true שנכתב בלי אישור sentLog).
            // מצב שמרני מכוון: רק מזהירים בלוג, לא פועלים אוטומטית — כי מחיקת
            // רשומת paid:true אוטומטית עלולה לחייב שלא בצדק אם קיים מסלול תשלום
            // שכותב paid בלי sentLog. בדיקה/תיקון ידני דרך הכפתור "תקן נתונים".
            const slVal = String((d.sentLog || {})[tid + '_' + prevHebMonth] || '');
            const sentSaysPaid = slVal.startsWith('bank_import') || slVal.startsWith('manual_paid');
            if (!sentSaysPaid) {
              console.warn(`[closeMonthUnpaid] ⚠️ סתירה: דייר ${tenant.name} (${tid}) — paymentHistory אומר שולם ל-${prevKey} אך sentLog[${prevHebMonth}]="${slVal || '(ריק)'}" לא מאשר. לא בוצעה פעולה אוטומטית — בדוק ידנית (כפתור "תקן נתונים").`);
            }
            // paid:true מכסה גם תשלום מלא, גם עודף וגם תשלום *חלקי*
            // (recordPayment קובע paid לפי סוג התשלום, לא לפי הסכום — לכן
            // תשלום חלקי נכתב paid:true עם paidAmount<amount). משווים את מה
            // ששולם בפועל מול הסכום ה"מוקפא" של אותו חודש (Column A) — לא מול
            // customAmount החי, אחרת שינוי תעריף מאוחר יסיט את המחסור/העודף.
            const expectedPrev = parseFloat(existing.amount ?? amount) || amount;
            const paidAmt = parseFloat(existing.paidAmount ?? existing.amount ?? expectedPrev);
            const overpay = Math.round((paidAmt - expectedPrev) * 100) / 100;
            if (overpay > 0) {
              // הפחת עודף מ-openingDebt (יכול להפוך שלילי = קרדיט)
              const debtBefore = parseFloat(tenant.openingDebt) || 0;
              tenant.openingDebt = Math.round(
                ((parseFloat(tenant.openingDebt) || 0) - overpay) * 100
              ) / 100;
              // ⭐ v2.14.12 — transparency note: split the surplus into how much
              // paid down PRIOR debt vs how much became forward credit. Additive
              // record data only — does NOT change the accrual math above.
              const priorDebtPaid = Math.round(Math.max(0, Math.min(overpay, debtBefore)) * 100) / 100;
              const newCredit     = Math.round(Math.max(0, overpay - Math.max(0, debtBefore)) * 100) / 100;
              existing.debtOffset = {
                monthCharge: expectedPrev,    // כמה כיסה את דמי החודש
                surplus: overpay,             // העודף מעבר לדמי החודש
                priorDebtPaid: priorDebtPaid, // כמה מהעודף קיזז חוב קודם
                newCredit: newCredit          // כמה מהעודף הפך ליתרת זכות
              };
              // ⭐ bug #4 (v2.14.5) — סמן שהעודף כבר נצבר לדיסק, סימטרי ל-
              // shortfallBanked. הגזירה החיה (calcShortfallFromSentLog) תדלג על
              // חודש עם creditBanked כדי לא לספור את אותו עודף פעם שנייה. בלי
              // הסימון, מצב שלאחר-סגירה עם openingDebt=0 בדיוק (כשחוב קודם בלע
              // את העודף) זהה-בנתונים למצב שלפני-סגירה עם עודף אמיתי → אי אפשר
              // להבחין ביניהם לפי openingDebt בלבד. הסימון מבחין; המספר לא יכול.
              existing.creditBanked = true;
              changed = true;
              console.log(`[closeMonthUnpaid] עודף תשלום לדייר ${tenant.name}: ${overpay} ₪ → openingDebt=${tenant.openingDebt}`);
            } else if (overpay < 0) {
              // ⭐ Stage 4 — תשלום חלקי: צבור את המחסור (shortfall) ל-openingDebt.
              // עד עכשיו מחסור בסגירת חודש נעלם בשקט (אובדן הכנסה). כעת הוא
              // נצבר לחוב, בדיוק כפי שחודש שלא שולם כלל נצבר.
              const shortfall = Math.abs(overpay);
              tenant.openingDebt = Math.round(
                ((parseFloat(tenant.openingDebt) || 0) + shortfall) * 100
              ) / 100;
              // סמן את הרשומה כ"מחסור נצבר" כדי שהגזירה החיה
              // (calcShortfallFromSentLog) לא תספור את אותו מחסור פעם שנייה —
              // sentLog עדיין מציג bank_import חלקי. שומר על הרשומה כ-paid:true
              // (הכסף אכן שולם חלקית) ולא מוחק אותה.
              existing.shortfallBanked = true;
              changed = true;
              closed++;
              console.log(`[closeMonthUnpaid] תשלום חלקי לדייר ${tenant.name}: שולם ${paidAmt}/${expectedPrev} ₪ → נצבר מחסור ${shortfall} ₪ → openingDebt=${tenant.openingDebt}`);
            }
            // תשלום מלא (overpay===0) — אין צורך בפעולה, הרשומה כבר paid:true
          }
        } else {
          // אין רשומה כלל — הדייר לא שילם ולא נרשם → צבור ל-openingDebt
          // ⭐ v2.14.62 — CREDIT IS CONSUMED, NOT WIPED. The old `Math.max(0, openingDebt)`
          // erased an existing credit (negative openingDebt) the first time a month closed
          // unpaid, and opened a debt instead (prepaid member: credit 2530 → debt 230).
          // The charge is now deducted from the credit; for openingDebt >= 0 the result is
          // byte-for-byte the old one. Partial/overpay branches never clamped.
          tenant.openingDebt = Math.round(
            ((parseFloat(tenant.openingDebt) || 0) + amount) * 100
          ) / 100;
          changed = true;
          closed++;
        }
      }

  // ⭐ Mark this month closed for this building so a re-run is a NO-OP.
  // Push regardless of `changed`: even an all-paid month is legitimately
  // "closed", and marking it prevents a later re-run from accruing if data
  // changes underneath (e.g. a paid record later deleted).
  d.closedMonths.push(prevKey);
  changed = true;

  return { changed, closed };
}

function closeMonthUnpaid() {
  const now = new Date();
  // חודש קודם כ-YYYY-MM
  const prevDate  = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevKey   = prevDate.getFullYear() + '-' + String(prevDate.getMonth() + 1).padStart(2, '0');
  const prevHebMonth = HEBREW_MONTHS[prevDate.getMonth()]; // שם עברי לחודש הקודם (למפתח sentLog)

  const users = loadUsers();
  let closed = 0;

  for (const user of users) {
    if (!user.tenantId) continue;
    try {
      const d = loadTenantData(user.tenantId);
      if (!d.tenants || !d.tenants.length) continue;
      if (!d.paymentHistory) d.paymentHistory = {};

      const { changed, closed: n } = closeMonthUnpaidForBuilding(d, prevKey, prevHebMonth);
      closed += n;

      if (changed) {
        noteMonthClose(d, prevKey, 'main', 'cron');   // v2.14.100 — when + how (display only)
        saveTenantData(user.tenantId, { tenants: d.tenants, paymentHistory: d.paymentHistory, closedMonths: d.closedMonths, monthCloseLog: d.monthCloseLog });
      }
    } catch(e) {
      console.error(`[closeMonthUnpaid:${user.tenantId}]`, e.message);
    }
  }

  if (closed > 0) console.log(`[closeMonthUnpaid] נצברו ${closed} חובות לחודש ${prevKey} ל-openingDebt`);
  else console.log(`[closeMonthUnpaid] כל הדיירים שילמו לחודש ${prevKey}`);

// ====================================================================
// SECTION 15 — CRON JOBS
// Inline cron since v2.9 — there is no scheduler.js in this repo.
// ⚠️ Railway runs UTC; convert to Asia/Jerusalem before comparing times.
// ====================================================================
}
// ── Cron יומי — בדיקת תחזוקה ───────────────────────────────────
// ── v2.14.66 — month-close CATCH-UP (incident 2026-10-01) ─────────────────────
// The regular close runs ONLY inside the 08:00 (server time) cron on the 1st, and the
// cron timer is armed at process start. A deploy/restart on the 1st after 08:00 → the
// timer is armed for the 2nd, where getDate() !== 1 → the previous month is NEVER
// closed (Tal's building, 1.10: September stayed open after the 2.14.65 deploy).
// Catch-up closes the previous month for a building ONLY when it is still open AND
// the month before it IS closed — i.e. the building was live in the system through
// that month. A building onboarded mid-month (nothing closed yet) is never charged
// for a month its opening balance already covers (same as before). Main == extra:
// extras use closedMonthsExtra the same way. Idempotent (the close functions check
// their own markers). The day-1 path (closeMonthUnpaid / runMaintenanceCronWithAccounts)
// is untouched.
function monthBeforeKey(mk) {
  const p = String(mk).split('-').map(Number);
  const t = p[0] * 12 + (p[1] - 1) - 1;
  return Math.floor(t / 12) + '-' + String((t % 12) + 1).padStart(2, '0');
}
// ── v2.14.72 — the lump-sum split WALL (נווה ים 3.10, אופיר / קרטר דורית) ─────
// A month <= this key is ALREADY inside openingDebt: the last closed month, or —
// when nothing is marked closed (a fresh building, or right after 🧹 התחלה נקייה)
// — the month BEFORE the active month (the tenants file is "as of the END of the
// previous month"; the close catch-up honours the same convention). SAME rule as
// calcShortfallFromSentLog's _lastClosed (v2.14.71). splitOverpayAcrossMonths must
// never place money on such a month: its charge is already in openingDebt, so the
// money would simply vanish (אופיר 300 = 3×100 → Aug/Sep/Oct, 200 lost).
// Used by the agent analyzer (main + extra) and shipped to app.html as
// data.splitWallMonth / data.splitWallMonthExtra (CONSUME, do not compute).
function splitWallMonthKey(closedArr, config) {
  const c = Array.isArray(closedArr) ? closedArr.filter(m => /^\d{4}-\d{2}$/.test(String(m))) : [];
  if (c.length) return c.slice().sort()[c.length - 1];
  return monthBeforeKey(getMonthKey(config || {}));
}
// ── v2.14.69 — suspension PERIODS (tenant + extra account) ─────────────────────
// `suspended` is the CURRENT state; `suspensions: [{from:'YYYY-MM', to:'YYYY-MM'|null}]`
// records WHEN. Kept by the server on every save path (POST /api/data tenants,
// POST /api/tenant-accounts): off→on opens a period at the active month; on→off closes
// it at the month before (a period opened and closed in the same month is dropped).
// A tenant suspended BEFORE v2.14.69 has no period ("legacy") — left undated until
// Tal sets "מושהה מחודש"; the report then keeps the old behaviour (exempt every month)
// and warns. Only the collection report reads the periods (past months); month-close,
// reminders and the current-month split keep using the current flag.
function normalizeSuspensionPeriods(prevEnt, nextEnt, mk) {
  if (!nextEnt || typeof nextEnt !== 'object') return nextEnt;
  const wasS = !!prevEnt && prevEnt.suspended === true;
  const isS = nextEnt.suspended === true;
  const src = Array.isArray(nextEnt.suspensions) ? nextEnt.suspensions
            : (prevEnt && Array.isArray(prevEnt.suspensions) ? prevEnt.suspensions : []);
  const ok = m => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
  let list = src.filter(p => p && typeof p === 'object')
    .map(p => ({ from: ok(p.from) ? p.from : null, to: ok(p.to) ? p.to : null }))
    .filter(p => p.from || p.to);
  // at most ONE open period (the latest by from)
  const opens = list.filter(p => !p.to).sort((x, y) => String(x.from).localeCompare(String(y.from)));
  if (opens.length > 1) list = list.filter(p => p.to || p === opens[opens.length - 1]);
  const open = list.find(p => !p.to);
  if (open && open.from && open.from > mk) open.from = mk;           // never in the future
  if (isS) {
    if (!open && !wasS) list.push({ from: mk, to: null });
  } else if (open) {
    const to = monthBeforeKey(mk);
    if (open.from && to < open.from) list = list.filter(p => p !== open);
    else open.to = to;
  }
  list.sort((x, y) => String(x.from || '').localeCompare(String(y.from || '')));
  if (list.length) nextEnt.suspensions = list; else delete nextEnt.suspensions;
  return nextEnt;
}

// Was this tenant / extra account suspended in month M? (collection report only)
function crSuspendedIn(ent, M) {
  if (!ent) return false;
  const ps = Array.isArray(ent.suspensions) ? ent.suspensions : [];
  if (ps.some(p => (!p.from || p.from <= M) && (!p.to || M <= p.to))) return true;
  // legacy: suspended now but no open dated period → exempt every month (pre-2.14.69 behaviour)
  return ent.suspended === true && !ps.some(p => !p.to);
}

function crSuspensionUndated(ent) {
  return !!ent && ent.suspended === true && !(Array.isArray(ent.suspensions) && ent.suspensions.some(p => p && !p.to && p.from));
}

function monthCloseCatchUpDue(closed, prevKey) {
  const c = Array.isArray(closed) ? closed : [];
  return !c.includes(prevKey) && c.includes(monthBeforeKey(prevKey));
}
function catchUpMonthClose(now) {
  now = now || new Date();
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevKey = prevDate.getFullYear() + '-' + String(prevDate.getMonth() + 1).padStart(2, '0');
  const prevHeb = HEBREW_MONTHS[prevDate.getMonth()];
  const result = { prevKey, main: [], extra: [] };
  let backedUp = false;
  for (const user of loadUsers()) {
    if (!user.tenantId) continue;
    try {
      const d = loadTenantData(user.tenantId);
      if (!d.tenants || !d.tenants.length) continue;
      const dueMain = monthCloseCatchUpDue(d.closedMonths, prevKey);
      const dueExtra = monthCloseCatchUpDue(d.closedMonthsExtra, prevKey);
      if (!dueMain && !dueExtra) continue;
      if (!backedUp) { createBackup('pre-catchup-close'); backedUp = true; }
      if (!d.paymentHistory) d.paymentHistory = {};
      const patch = {};
      if (dueMain) {
        const r = closeMonthUnpaidForBuilding(d, prevKey, prevHeb);
        if (r.changed) {
          noteMonthClose(d, prevKey, 'main', 'catchup');   // v2.14.100
          Object.assign(patch, { tenants: d.tenants, paymentHistory: d.paymentHistory, closedMonths: d.closedMonths, monthCloseLog: d.monthCloseLog });
        }
        result.main.push(user.tenantId);
      }
      if (dueExtra) {
        const r = closeExtraAccountsForBuilding(d, prevKey);
        if (r.changed) {
          noteMonthClose(d, prevKey, 'extra', 'catchup');   // v2.14.100
          Object.assign(patch, { tenants: d.tenants, paymentHistory: d.paymentHistory, closedMonthsExtra: d.closedMonthsExtra, monthCloseLog: d.monthCloseLog });
        }
        result.extra.push(user.tenantId);
      }
      if (Object.keys(patch).length) saveTenantData(user.tenantId, patch);
    } catch (e) {
      console.error(`[catchUpMonthClose:${user.tenantId}]`, e.message);
    }
  }
  if (result.main.length || result.extra.length) {
    console.log(`[catchUpMonthClose] ${prevKey}: main ${result.main.length} · extra ${result.extra.length} בניינים נסגרו בהשלמה`);
  }
  return result;
}

// ── v2.14.100 — month-close LOG (when + how each month was closed) ─────────────
// d.monthCloseLog = { 'YYYY-MM': { main?: {at, source}, extra?: {at, source} } }
//   source: 'cron' (1st of the month) · 'catchup' (catchUpMonthClose) · 'manual' (📅 button)
// SERVER-OWNED and DISPLAY-ONLY: written only by the 3 close paths, AFTER the protected
// close helpers ran (closeMonthUnpaidForBuilding / closeExtraAccountsForBuilding are
// untouched); POST /api/data drops it from the body; 🧹 / 🧨 reset it with closedMonths.
// No money path reads it. Months closed before v2.14.100 have no entry → "לפני תיעוד".
const MONTH_CLOSE_SOURCES = ['cron', 'catchup', 'manual'];
const MONTH_CLOSE_LOG_MAX = 36;
function noteMonthClose(d, mk, part, source, atIso) {
  if (!d || !/^\d{4}-\d{2}$/.test(String(mk))) return false;
  if (part !== 'main' && part !== 'extra') return false;
  if (MONTH_CLOSE_SOURCES.indexOf(source) < 0) return false;
  if (!d.monthCloseLog || typeof d.monthCloseLog !== 'object' || Array.isArray(d.monthCloseLog)) d.monthCloseLog = {};
  const prev = d.monthCloseLog[mk];
  const e = (prev && typeof prev === 'object' && !Array.isArray(prev)) ? prev : {};
  // A NEW close of the month is the truth (e.g. after a reset) → overwrite that part.
  e[part] = { at: atIso || new Date().toISOString(), source };
  d.monthCloseLog[mk] = e;
  const keys = Object.keys(d.monthCloseLog).sort();
  while (keys.length > MONTH_CLOSE_LOG_MAX) delete d.monthCloseLog[keys.shift()];
  return true;
}
// Israel-time parts of a Date → {y, m, day, hh, mi} (display / calendar only).
function mcIlParts(dt) {
  const t = dt instanceof Date ? dt : new Date(dt);
  if (isNaN(t.getTime())) return null;
  const o = {};
  new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(t).forEach(p => { o[p.type] = p.value; });
  return { y: +o.year, m: +o.month, day: +o.day, hh: String(o.hour).padStart(2, '0'), mi: String(o.minute).padStart(2, '0') };
}
function mcMonthLabel(mk) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(mk || ''));
  return m ? (HEBREW_MONTHS[+m[2] - 1] + ' ' + m[1]) : String(mk || '');
}
function mcSourceLabel(src) {
  return src === 'manual' ? 'ידנית' : src === 'catchup' ? 'אוטומטית (סגירת השלמה)' : src === 'cron' ? 'אוטומטית' : '';
}
// One part's text: "אוטומטית · 1.11.2026 10:00" / "נסגר (לפני תיעוד)" / null when that part is open.
function mcPartText(closedSet, entry, mk) {
  if (!closedSet.has(mk)) return null;
  const p = entry && entry.at ? mcIlParts(entry.at) : null;
  const lbl = entry ? mcSourceLabel(entry.source) : '';
  if (!p || !lbl) return 'נסגר (לפני תיעוד)';
  return lbl + ' · ' + p.day + '.' + p.m + '.' + p.y + ' ' + p.hh + ':' + p.mi;
}
// The view the payments tab shows (pure; now = a Date). Shape:
//   { lines: [{text, tone:'ok'|'warn'|'info'}], history: [{mk, text}], lastClosed }
// lines[0] = the latest closed month (main; + extra when it differs), then the state of
// the previous / current calendar month. history = every closed month, newest first.
function buildMonthCloseView(d, now) {
  const valid = a => (Array.isArray(a) ? a : []).filter(m => /^\d{4}-\d{2}$/.test(String(m)));
  const cm = new Set(valid(d.closedMonths)), cx = new Set(valid(d.closedMonthsExtra));
  const log = (d.monthCloseLog && typeof d.monthCloseLog === 'object' && !Array.isArray(d.monthCloseLog)) ? d.monthCloseLog : {};
  const hasExtra = cx.size > 0 || (d.tenants || []).some(t => Array.isArray(t && t.extraAccounts) && t.extraAccounts.length > 0);
  const itemText = mk => {
    const e = log[mk] || {};
    const tm = mcPartText(cm, e.main, mk), tx = hasExtra ? mcPartText(cx, e.extra, mk) : null;
    const head = '🔒 סגירת חודש ' + mcMonthLabel(mk) + ': ';
    if (!hasExtra) return tm ? head + tm : null;
    if (tm && tx && (tm === tx || (e.main && e.extra && e.main.source === e.extra.source))) return head + tm;
    const parts = [];
    parts.push(t(getLabels(d.config), 'mainAccount') + ' — ' + (tm || 'עוד לא נסגר'));
    parts.push('חשבונות נוספים — ' + (tx || 'עוד לא נסגרו'));
    return head + parts.join(' · ');
  };
  const all = Array.from(new Set(Array.from(cm).concat(Array.from(cx)))).sort().reverse();
  const history = all.map(mk => ({ mk, text: itemText(mk) })).filter(h => h.text);
  const lines = [];
  if (history.length) lines.push({ text: history[0].text, tone: 'ok' });
  const p = mcIlParts(now || new Date());
  if (p) {
    const cur = p.y + '-' + String(p.m).padStart(2, '0');
    const prev = monthBeforeKey(cur);
    const nm = p.m === 12 ? 1 : p.m + 1, ny = p.m === 12 ? p.y + 1 : p.y;
    if (!cm.has(prev) && cm.size > 0) {
      lines.push(p.day === 1
        ? { text: '⏳ סגירת חודש ' + mcMonthLabel(prev) + ' תתבצע אוטומטית היום', tone: 'info' }
        : { text: '⚠️ חודש ' + mcMonthLabel(prev) + ' עוד לא נסגר — ייסגר אוטומטית בסגירת השלמה, או עכשיו ידנית (📅 סגור חודש קודם)', tone: 'warn' });
    }
    if (!cm.has(cur)) lines.push({ text: '⏳ חודש ' + mcMonthLabel(cur) + ' פתוח — ייסגר אוטומטית ב-1.' + nm + '.' + ny, tone: 'info' });
  }
  return { lines, history, lastClosed: history.length ? history[0].mk : null };
}

async function runMaintenanceCron() {
  const users = loadUsers();
  const today = new Date();
  today.setHours(0,0,0,0);
  let alertsSent = 0;

  // ב-1 לחודש — סגור את החודש הקודם (רשום מי לא שילם)
  if (today.getDate() === 1) {
    console.log('[runMaintenanceCron] ראשון לחודש — מריץ closeMonthUnpaid');
    closeMonthUnpaid();
  } else {
    // v2.14.66 — a 1st that was missed (restart after 08:00) is closed on the next run.
    try { catchUpMonthClose(new Date()); } catch (e) { console.error('[catchUpMonthClose]', e.message); }
  }

  // Backup Layer 2 — daily rolling snapshot of all data files (then prune old)
  createBackup('daily');

  // Backup Layer 3 — off-site email (only if due per admin frequency: off/daily/weekly/monthly)
  runOffsiteBackup(false).catch(e => console.error('[Backup] offsite cron error:', e.message));

  for (const user of users) {
    if (!user.tenantId) continue;
    try {
      const tasks = loadMaintenance(user.tenantId);
      const d = loadTenantData(user.tenantId);

      for (const task of tasks) {
        if (!task.nextDue || !task.alertTo || task.alertTo.length === 0) continue;

        const due = new Date(task.nextDue);
        due.setHours(0,0,0,0);
        const daysUntil = Math.ceil((due - today) / (1000*60*60*24));

        // שלח התראה אם הגיע יום ההתראה ועוד לא נשלחה היום
        if (daysUntil <= task.alertDaysBefore && daysUntil >= 0) {
          const lastAlertDate = task.lastAlertSent ? new Date(task.lastAlertSent).toDateString() : null;
          if (lastAlertDate === today.toDateString()) continue; // כבר נשלח היום

          const msg = `🔧 תזכורת תחזוקה — VaadPro\n\n${task.icon || '🔧'} *${task.name}*\nתאריך יעד: ${task.nextDue}\nנותרו: ${daysUntil} ימים\n\n${task.notes ? 'הערות: ' + task.notes : ''}`.trim();

          for (const recipient of task.alertTo) {
            let phone = null, email = null;
            if (typeof recipient !== 'object') {
              const tenant = (d.tenants || []).find(t => String(t.id) === String(recipient));
              if (tenant) { phone = tenant.phone; email = tenant.email; }
            } else { phone = recipient.phone; email = recipient.email; }

            if ((task.alertMethod || []).includes('whatsapp') && phone) {
              try { await sendWaMsg(user.tenantId, phone, msg); alertsSent++; } catch(e) {}
            }
            if ((task.alertMethod || []).includes('email') && email) {
              try { await sendBuildingMail(user.tenantId, email, `תזכורת תחזוקה: ${task.name}`, escHtmlSrv(msg).replace(/\n/g, '<br>'), true); alertsSent++; } catch(e) {}
            }
          }
          task.lastAlertSent = new Date().toISOString();
        }
      }
      saveMaintenance(user.tenantId, tasks);
    } catch(e) { console.error(`[MaintenanceCron:${user.tenantId}]`, e.message); }
  }
  if (alertsSent > 0) console.log(`[MaintenanceCron] נשלחו ${alertsSent} התראות תחזוקה`);

  // ── תזכורת אישור אסיפות — 5 ימים אחרי שליחת הסיכום ──────────────
  await runMeetingReminderCron();
}

/**
 * Per-minute cron: send WhatsApp reminders for meetings whose reminder time
 * has arrived.
 * ⚠️ Railway runs UTC — all schedule comparisons convert to Asia/Jerusalem
 * first. Marks each meeting as reminded so a restart can't double-send.
 */
async function runMeetingReminderCron() {
  const users = loadUsers();
  const today = new Date(); today.setHours(0,0,0,0);
  const REMINDER_DAYS = 5;
  let remindersSent = 0;

  for (const user of users) {
    if (!user.tenantId) continue;
    try {
      const meetings = loadMeetings(user.tenantId);
      const d = loadTenantData(user.tenantId);
      const tenants = (d.tenants || []).filter(t => t.active !== false);

      for (const mtg of meetings) {
        if (!mtg.summarySentAt) continue; // סיכום טרם נשלח
        const sentDate = new Date(mtg.summarySentAt); sentDate.setHours(0,0,0,0);
        const daysSince = Math.floor((today - sentDate) / (1000*60*60*24));
        if (daysSince !== REMINDER_DAYS) continue;
        if (mtg.reminderSentAt) continue; // תזכורת כבר נשלחה

        const confirmed = mtg.confirmations || {};
        const unconfirmed = tenants.filter(t => !confirmed[String(t.id)]);
        if (!unconfirmed.length) continue;

        const orgL = getLabels(d.config || {});
        const msg = `📋 תזכורת — אסיפת ${orgL.persons} ${mtg.date}\n\nטרם אישרת קריאת פרוטוקול האסיפה.\nניתן לאשר דרך פורטל ה${orgL.persons}.\n\nתודה, ${orgL.body}`;

        for (const tenant of unconfirmed) {
          try {
            if (tenant.phone) await sendWaMsg(user.tenantId, tenant.phone, msg);
            else if (tenant.email) await sendBuildingMail(user.tenantId, tenant.email, `תזכורת אישור אסיפת ${orgL.persons} — ${mtg.date}`, escHtmlSrv(msg).replace(/\n/g,'<br>'));
            remindersSent++;
          } catch(e) {}
        }
        mtg.reminderSentAt = new Date().toISOString();
      }
      saveMeetings(user.tenantId, meetings);
    } catch(e) { console.error(`[MeetingReminder:${user.tenantId}]`, e.message); }
  }
  if (remindersSent > 0) console.log(`[MeetingReminder] נשלחו ${remindersSent} תזכורות אישור אסיפות`);
}

// ── Auto-send cron — runs every minute, checks each tenant's schedule ──
// Helper: execute the actual send logic for a tenant (used by cron + manual resend)
async function doAutoSend(user) {
  const d = loadTenantData(user.tenantId);
  const config = d.config || {};
  const month  = getEffectiveMonth(config);
  const mk     = getMonthKey(config);
  const globalAmount = config.amount || 300;
  const tmpl = config.template || 'שלום {שם}!\nתזכורת לתשלום ועד הבית לחודש {חודש}.\nהסכום: *{סכום} ₪*\n\nתודה!';
  let sent = 0;
  // Part 3 (v2.14.30) — surface auto-send failures to the operator. We tally how
  // many targeted tenants FAILED to send and remember the first error message, so
  // the settings card can show "האוטומטי ב-25.8 נכשל: WhatsApp מנותק" instead of
  // the failure hiding only in the server log.
  let failed = 0;
  let firstErr = '';

  for (const tenant of (d.tenants || [])) {
    const key = tenant.id + '_' + month;
    // v2.14.85 (1ו2, ל5-A) — a member with a payer message: each message by its OWN rule
    // (main = autoSendShouldRemind on the member without the routed accounts; payer = the
    // group still owes this month). Every other member: the code below, unchanged.
    if (memberMessageSplit(d, tenant).routed) {
      const amountR = resolveTariffRate(tenant, d.defaultTariffs, mk, tenant.customAmount || globalAmount);
      const ctxR = { tenantDataId: user.tenantId, month, mk, amount: amountR, mainTmpl: tmpl, payerTmpl: config.payerTemplate };
      const r = await sendRoutedMember(d, tenant, planMemberMessages(d, tenant, ctxR), ctxR, { scope: 'remind', delayMs: 1200 });
      sent += r.sent; failed += r.failed;
      if (r.failed && !firstErr) firstErr = r.error;
      if (r.failed) console.error(`[AutoSend] ${user.email} → ${tenant.name}: ${r.error}`);
      if (r.planned) await new Promise(r2 => setTimeout(r2, 1200));
      continue;
    }
    // Stage 3 (v2.13.18) + v2.14.30: remind anyone not paid in full — a partial
    // payer for the balance, AND anyone already reminded manually (a manual nudge
    // no longer suppresses the scheduled send). autoSendShouldRemind is the single
    // decision source: paid→skip, everyone else→remind.
    if (!autoSendShouldRemind(d, tenant, mk)) continue;
    const amount = resolveTariffRate(tenant, d.defaultTariffs, mk, tenant.customAmount || globalAmount);
    // v2.14.79 (1ו, ז7-A) — composeReminder: the one composer (was an inline .replace chain here).
    const { msg } = composeReminder(d, tenant, tmpl, { tenantDataId: user.tenantId, month, mk, amount });
        try {
      await sendWaMsg(user.tenantId, tenant.phone, msg);
      // Stage 3: a reminder must NOT clobber the bank_import/manual_paid value of a
      // partial payer (that would erase the record of what they DID pay, and next
      // run would treat them as fully unpaid). Only write 'sent_' when the current
      // value is not a payment.
      if (!sentLogIsPayment(d.sentLog[key])) {
        d.sentLog[key] = 'sent_' + new Date().toISOString();
      }
      recordPayment(d, String(tenant.id), mk, 'wa_sent', amount, tenant.name);
      sent++;
      await new Promise(r => setTimeout(r, 1200));
    } catch(e) {
      failed++;
      if (!firstErr) firstErr = e.message || 'שגיאה לא ידועה';
      console.error(`[AutoSend] ${user.email} → ${tenant.name}: ${e.message}`);
    }
  }

  const nowIso = new Date().toISOString();
  // Part 3 (v2.14.30) — record BOTH outcomes on config for the UI:
  //   • lastAutoSend      — the last run that actually delivered ≥1 message.
  //   • lastAutoSendError — the last run that had ≥1 failure (cleared on a fully
  //     clean run). `failed` counts only tenants we TRIED and couldn't reach.
  if (sent > 0)  d.config.lastAutoSend = { date: nowIso, sent, month };
  if (failed > 0) {
    d.config.lastAutoSendError = { date: nowIso, failed, sent, month, error: firstErr };
  } else if (sent > 0) {
    // a fully successful run clears any stale error banner
    if (d.config.lastAutoSendError) delete d.config.lastAutoSendError;
  }

  if (sent > 0 || failed > 0) {
    saveTenantData(user.tenantId, { sentLog: d.sentLog, paymentHistory: d.paymentHistory, config: d.config });
  }
  if (sent > 0 && failed === 0) {
    console.log(`[AutoSend] ✅ ${user.email} — sent to ${sent} unpaid tenants for ${month}`);
  } else if (failed > 0) {
    console.log(`[AutoSend] ⚠️ ${user.email} — ${sent} sent, ${failed} FAILED for ${month} (${firstErr})`);
  } else {
    console.log(`[AutoSend] ${user.email} — no unsent unpaid tenants for ${month}`);
  }
  return { sent, failed, month, error: failed > 0 ? firstErr : null };
}

/**
 * Per-minute cron: for each building whose configured AutoSend time has
 * arrived, send this month's payment reminders.
 * ⚠️ Railway runs UTC — comparisons convert to Asia/Jerusalem first.
 * Skip decisions are delegated to autoSendShouldRemind() (partial payers are
 * still reminded); message text reuses buildAccountsBlock/buildBalanceLine
 * rather than re-implementing placeholder logic.
 * ⚠️ Writes sentLog `sent_` markers — a change here affects payment state.
 */
async function runAutoSendCron() {
  // Use Israel time (UTC+2 winter / UTC+3 summer) for all schedule comparisons
  const nowUtc = new Date();
  const ilStr = nowUtc.toLocaleString('en-US', { timeZone: 'Asia/Jerusalem' });
  const now = new Date(ilStr);
  const currentDay  = now.getDate();
  const currentHour = now.getHours();
  const currentMin  = now.getMinutes();
  const users = loadUsers();

  for (const user of users) {
    if (!user.tenantId) continue;
    if (user.plan === 'suspended') continue;

    try {
      const d = loadTenantData(user.tenantId);
      const config = d.config || {};
      // Part 4 (v2.14.30) — pause switch. A building can turn the scheduled send
      // OFF entirely. Default ON: the flag is opt-OUT, so an absent flag (every
      // existing customer) keeps sending exactly as before. Checked FIRST, before
      // any date/time work.
      if (config.autoSendEnabled === false) continue;
      const sendDay    = parseInt(config.sendDay)    || 1;
      const sendHour   = parseInt(config.sendHour)   || 9;
      const sendMinute = parseInt(config.sendMinute) || 0;

      // Build a Date for the configured send time today
      const scheduledToday = new Date(now);
      scheduledToday.setHours(sendHour, sendMinute, 0, 0);
      const diffMin = (now - scheduledToday) / 60000; // positive = we are past scheduled time

      // Day must match; time window: 0..15 minutes after scheduled time
      if (currentDay !== sendDay)        continue;
      if (diffMin < 0 || diffMin >= 15)  continue;

      // Guard: already auto-sent today? (prevent double-send within the 15-min window)
      const lastAS = config.lastAutoSend || {};
      if (lastAS.date) {
        const lastDate = new Date(lastAS.date);
        if (lastDate.getFullYear() === now.getFullYear() &&
            lastDate.getMonth()    === now.getMonth()    &&
            lastDate.getDate()     === now.getDate()) {
          console.log(`[AutoSend] ${user.email} — already sent today, skipping`);
          continue;
        }
      }

      // Part 2 (v2.14.30) — "unsent" now means "has NOT paid in full". A `sent_`
      // reminder marker (manual or auto) no longer counts as done: the scheduled
      // send must still reach an unpaid tenant even if they were nudged manually.
      // Mirrors autoSendShouldRemind so the pre-check and the per-tenant decision
      // agree (otherwise the cron would bail here and never enter doAutoSend).
      const month = getEffectiveMonth(config);
      const mk    = getMonthKey(config);
      // v2.14.91 — autoSendShouldRemind now counts an extra account still owed this month
      // (incl. accounts sent as their own payer message), so this asks "does ANYONE have a
      // message to send", not only "did anyone not pay ועד".
      const hasUnsent = (d.tenants || []).some(t => autoSendShouldRemind(d, t, mk));
      if (!hasUnsent) {
        console.log(`[AutoSend] ${user.email} — all tenants already paid for ${month}, skipping`);
        continue;
      }

      await doAutoSend(user);
    } catch(e) {
      console.error(`[AutoSend] error for ${user.email}:`, e.message);
    }
  }
}

// הרץ cron כל יום ב-08:00 (maintenance) + כל דקה (auto-send scheduler)
function scheduleDailyCron() {
  const now  = new Date();
  const next = new Date();
  next.setHours(8, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  const delay = next - now;
  setTimeout(() => {
    runMaintenanceCron();
    setInterval(runMaintenanceCron, 24 * 60 * 60 * 1000);
  }, delay);
  console.log(`[MaintenanceCron] יופעל ב-${next.toLocaleTimeString('he-IL')}`);
}
scheduleDailyCron();
// v2.14.66 — catch-up shortly after boot: a restart on the 1st after the 08:00 run
// (or any later day) closes a still-open previous month. On the 1st before 09:00 the
// regular 08:00 / 08:05 runs are still ahead, so the catch-up stays out of their way.
setTimeout(() => {
  const n = new Date();
  if (n.getDate() === 1 && n.getHours() < 9) return;
  try { catchUpMonthClose(n); } catch (e) { console.error('[catchUpMonthClose boot]', e.message); }
}, 2 * 60 * 1000);

// Auto-send: check every minute
setInterval(runAutoSendCron, 60 * 1000);
// Also run once at startup (after 10s) to catch any missed sends
setTimeout(runAutoSendCron, 10 * 1000);
console.log('[AutoSend] scheduler active — checking every minute');

// Backup Layer 2 — take a snapshot ~30s after boot (catches missed daily runs
// after a deploy / restart), then the daily cron handles the rest.
setTimeout(() => createBackup('startup'), 30 * 1000);
console.log(`[Backup] Layer 2 active — daily snapshots, keeping ${getBackupKeepDays()} days`);


// ====================================================================
// SECTION 16 — PASSWORD RESET & BRIDGE HEARTBEAT
// ====================================================================

// ── שכחתי סיסמה ─────────────────────────────────────────────────
const resetTokens = {}; // token → { email, expires }

// Password reset — step 1: issue a time-limited token and email it.
// Always replies ok:true regardless of whether the email exists (no account enumeration).
app.post('/api/auth/forgot', async (req, res) => {
  const { email } = req.body;
  if (!email) return res.json({ ok: false, error: 'יש להזין אימייל' });
  const fWait = rlTake('forgot:ip:' + clientIp(req), 30, HOUR); if (fWait) return rlDeny(res, fWait);   // v2.14.120
  if (rlTake('forgot:' + email.toLowerCase(), 4, HOUR)) return res.json({ ok: true });   // same answer, no more mails
  const users = loadUsers();
  const user = users.find(u => u.email === email.toLowerCase());
  // Always return ok to prevent email enumeration
  if (!user) return res.json({ ok: true });

  const token   = uuidv4();
  const expires = Date.now() + 60 * 60 * 1000; // 1 hour
  resetTokens[token] = { email: email.toLowerCase(), expires };

  const appUrl  = process.env.APP_URL || 'https://vaadpro.org';
  const resetUrl = `${appUrl}/reset-password.html?token=${token}`;

  try {
    await sendEmailResend(email, 'איפוס סיסמה — VaadPro', `שלום,

קיבלנו בקשה לאיפוס הסיסמה שלך ב-VaadPro.

לחץ על הלינק הבא לאיפוס הסיסמה:
${resetUrl}

הלינק תקף לשעה אחת.

אם לא ביקשת איפוס סיסמה — התעלם ממייל זה.

צוות VaadPro`);
    console.log(`[Reset] sent to ${email}`);
  } catch(e) {
    console.error('[Reset] email failed:', e.message);
  }
  res.json({ ok: true });
});

// Password reset — step 2: verify the token, set the new bcrypt hash, consume the token.
app.post('/api/auth/reset', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.json({ ok: false, error: 'פרמטרים חסרים' });
  if (password.length < 6) return res.json({ ok: false, error: 'סיסמה חייבת להכיל לפחות 6 תווים' });

  const rWait = rlTake('reset:' + clientIp(req), 60, HOUR); if (rWait) return rlDeny(res, rWait);   // v2.14.120
  const entry = Object.prototype.hasOwnProperty.call(resetTokens, token) ? resetTokens[token] : null;
  if (!entry) return res.json({ ok: false, error: 'הלינק אינו תקין' });
  if (Date.now() > entry.expires) {
    delete resetTokens[token];
    return res.json({ ok: false, error: 'הלינק פג תוקף — בקש לינק חדש' });
  }

  delete resetTokens[token];   // one use, also for two requests at once
  const passHash = await bcrypt.hash(password, 10);
  const users = loadUsers();
  const user  = users.find(u => u.email === entry.email);
  if (!user) return res.json({ ok: false, error: 'משתמש לא נמצא' });

  user.passHash = passHash;
  user.tokenVersion = (user.tokenVersion || 0) + 1;   // v2.14.120 — signs out every open session
  saveUsers(users);
  console.log(`[Reset] password reset for ${entry.email}`);
  res.json({ ok: true });
});

// ── Admin: שליחת קישור איפוס סיסמה ללקוח ─────────────────────────
// משתמש באותו מנגנון token של /api/auth/forgot — לא מייצר לוגיקת reset חדשה.
// בניגוד ל-/api/auth/forgot, כאן כן מחזירים שגיאה אם הלקוח לא נמצא
// (אין חשש enumeration — הנתיב מוגן ב-superAdminMiddleware).
app.post('/api/admin/send-reset-link', superAdminMiddleware, async (req, res) => {
  const { email } = req.body;
  if (!email) return res.json({ ok: false, error: 'חסר אימייל' });
  const users = loadUsers();
  const user  = users.find(u => u.email === email.toLowerCase());
  if (!user) return res.json({ ok: false, error: 'לקוח לא נמצא' });

  const token   = uuidv4();
  const expires = Date.now() + 60 * 60 * 1000; // 1 hour
  resetTokens[token] = { email: user.email, expires };

  const appUrl   = process.env.APP_URL || 'https://vaadpro.org';
  const resetUrl = `${appUrl}/reset-password.html?token=${token}`;

  try {
    await sendEmailResend(user.email, 'איפוס סיסמה — VaadPro', `שלום,

צוות VaadPro יזם עבורך איפוס סיסמה.

לחץ על הלינק הבא לבחירת סיסמה חדשה:
${resetUrl}

הלינק תקף לשעה אחת.

אם לא ביקשת זאת — פנה אלינו.

צוות VaadPro`);
    console.log(`[Reset] admin-initiated link sent to ${user.email}`);
    res.json({ ok: true });
  } catch (e) {
    console.error('[Reset] admin link email failed:', e.message);
    res.json({ ok: false, error: 'שליחת המייל נכשלה' });
  }
});

// ── Admin: איפוס סיסמה ידני ──────────────────────────────────────
app.post('/api/admin/reset-password', superAdminMiddleware, async (req, res) => {
  const { email, newPassword } = req.body;
  if (!email || !newPassword) return res.json({ ok: false, error: 'פרמטרים חסרים' });
  if (newPassword.length < 6) return res.json({ ok: false, error: 'סיסמה חייבת להכיל לפחות 6 תווים' });
  const passHash = await bcrypt.hash(newPassword, 10);
  const users = loadUsers();
  const user  = users.find(u => u.email === email.toLowerCase());
  if (!user) return res.json({ ok: false, error: 'משתמש לא נמצא' });
  user.passHash = passHash;
  user.tokenVersion = (user.tokenVersion || 0) + 1;   // v2.14.120
  saveUsers(users);
  res.json({ ok: true });
});


// ── Bridge heartbeat timeout ─────────────────────────────────────
// אם ה-Bridge לא שלח heartbeat תוך 3 דקות → סמן כמנותק
setInterval(() => {
  const now = Date.now();
  const TIMEOUT = 3 * 60 * 1000; // 3 minutes
  for (const [tid, wa] of Object.entries(waClients)) {
    if (wa.status === 'ready' && wa.lastSeen && (now - wa.lastSeen) > TIMEOUT) {
      console.log(`[Bridge:${tid}] heartbeat timeout — marking disconnected`);
      wa.status = 'disconnected';
    }
  }
}, 60 * 1000); // check every minute


// ====================================================================
// SECTION 17 — LEGACY INSTALLER / BRIDGE DISTRIBUTION
// Bridge-era setup scripts. Kept for backward compatibility;
// removal pending a UI reference audit.
// ====================================================================

// ── Installer Token System ───────────────────────────────────────
const installTokens = {}; // token → { tenantId, expires }

// Generate install token (called from app - requires auth)
app.post('/api/installer/token', authMiddleware, (req, res) => {
  const token = Math.random().toString(36).substring(2, 8).toUpperCase(); // 6-char code e.g. "X7K2M9"
  installTokens[token] = {
    tenantId: req.user.tenantId,
    expires:  Date.now() + 30 * 60 * 1000 // 30 minutes
  };
  console.log(`[Installer] token generated for ${req.user.tenantId}: ${token}`);
  res.json({ ok: true, token });
});

// Redeem install token → return config.json (public, no auth)
app.post('/api/installer/redeem', (req, res) => {
  const { token } = req.body;
  if (!token) return res.json({ ok: false, error: 'Missing token' });
  const entry = installTokens[token.toUpperCase()];
  if (!entry) return res.json({ ok: false, error: 'Invalid code' });
  if (Date.now() > entry.expires) {
    delete installTokens[token.toUpperCase()];
    return res.json({ ok: false, error: 'Code expired — generate a new one' });
  }
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';
  const config = {
    cloudUrl:     appUrl,
    bridgeSecret: BRIDGE_SECRET,
    tenantId:     entry.tenantId
  };
  delete installTokens[token.toUpperCase()]; // one-time use
  console.log(`[Installer] token redeemed for ${entry.tenantId}`);
  res.json({ ok: true, config });
});

// Serve VaadPro-Setup.bat (public)
app.get('/vaadpro-start.bat', (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="VaadPro-Start.bat"');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.send(VAADPRO_START_BAT);
});

// LEGACY installer route (Bridge era). Removal pending a UI reference audit.
app.get('/vaadpro-setup.bat', (req, res) => {
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';
  const bat = generateSetupBat(appUrl);
  res.setHeader('Content-Disposition', 'attachment; filename="VaadPro-Setup.bat"');
  res.setHeader('Content-Type', 'application/octet-stream');
  res.send(bat);
});

function generateSetupPs1(appUrl) {
  return `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$appUrl = '` + appUrl + `'
$logFile = [System.IO.Path]::Combine([System.Environment]::GetFolderPath('Desktop'), 'VaadPro-Setup-Log.txt')
function Log($msg) { Add-Content -Path $logFile -Value ((Get-Date -Format 'HH:mm:ss') + ' ' + $msg) }
'VaadPro Setup Log - ' + (Get-Date) | Out-File $logFile

$form = New-Object System.Windows.Forms.Form
$form.Text = 'VaadPro Setup'
$form.Size = New-Object System.Drawing.Size(440, 260)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.TopMost = $true

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = 'Enter your installation code from VaadPro Settings:'
$lbl.Location = New-Object System.Drawing.Point(20, 20)
$lbl.Size = New-Object System.Drawing.Size(400, 30)
$form.Controls.Add($lbl)

$lbl2 = New-Object System.Windows.Forms.Label
$lbl2.Text = 'Settings page -> Get Installation Code'
$lbl2.Location = New-Object System.Drawing.Point(20, 48)
$lbl2.Size = New-Object System.Drawing.Size(400, 20)
$lbl2.ForeColor = [System.Drawing.Color]::Gray
$form.Controls.Add($lbl2)

$txt = New-Object System.Windows.Forms.TextBox
$txt.Location = New-Object System.Drawing.Point(20, 80)
$txt.Size = New-Object System.Drawing.Size(220, 28)
$txt.Font = New-Object System.Drawing.Font('Consolas', 16, [System.Drawing.FontStyle]::Bold)
$txt.CharacterCasing = 'Upper'
$txt.MaxLength = 6
$form.Controls.Add($txt)

$btn = New-Object System.Windows.Forms.Button
$btn.Text = 'Install'
$btn.Location = New-Object System.Drawing.Point(250, 78)
$btn.Size = New-Object System.Drawing.Size(90, 32)
$btn.BackColor = [System.Drawing.Color]::FromArgb(37, 211, 102)
$btn.FlatStyle = 'Flat'
$form.AcceptButton = $btn
$form.Controls.Add($btn)

$status = New-Object System.Windows.Forms.Label
$status.Location = New-Object System.Drawing.Point(20, 125)
$status.Size = New-Object System.Drawing.Size(400, 90)
$status.Text = ''
$status.Font = New-Object System.Drawing.Font('Arial', 9)
$form.Controls.Add($status)

$btn.Add_Click({
  $code = $txt.Text.Trim().ToUpper()
  if ($code.Length -lt 4) { $status.Text = 'Please enter your 6-digit code'; return }
  $btn.Enabled = $false
  $status.ForeColor = [System.Drawing.Color]::Black
  try {
    Log 'Starting installation...'
    $status.Text = 'Step 1/5: Connecting to VaadPro...'; $form.Refresh()
    $body = '{"token":"' + $code + '"}'
    $resp = Invoke-RestMethod -Uri ($appUrl + '/api/installer/redeem') -Method POST -Body $body -ContentType 'application/json' -UseBasicParsing
    if (-not $resp.ok) { $status.ForeColor = [System.Drawing.Color]::Red; $status.Text = 'Error: ' + $resp.error; $btn.Enabled = $true; Log ('Error: ' + $resp.error); return }
    Log 'Step 1: Connected OK'

    $installDir = [System.IO.Path]::Combine([System.Environment]::GetFolderPath('MyDocuments'), 'VaadPro-Bridge')
    New-Item -ItemType Directory -Force -Path $installDir | Out-Null

    $status.Text = 'Step 2/5: Saving configuration...'; $form.Refresh()
    $resp.config | ConvertTo-Json -Depth 5 | Set-Content -Path ([System.IO.Path]::Combine($installDir, 'config.json')) -Encoding UTF8 -NoNewline:$false; [System.IO.File]::WriteAllText([System.IO.Path]::Combine($installDir, 'config.json'), ($resp.config | ConvertTo-Json -Depth 5), [System.Text.UTF8Encoding]::new($false))
    Log 'Step 2: Config saved'

    $status.Text = 'Step 3/5: Downloading Bridge files...'; $form.Refresh()
    $zipPath = [System.IO.Path]::Combine($installDir, 'VaadPro-Bridge.zip')
    Invoke-WebRequest -Uri ($appUrl + '/api/bridge/download-files') -OutFile $zipPath -UseBasicParsing
    Expand-Archive -Path $zipPath -DestinationPath $installDir -Force
    Remove-Item $zipPath -Force
    Log 'Step 3: Bridge downloaded'

    $batPath = [System.IO.Path]::Combine($installDir, 'VaadPro-Start.bat')
    $status.Text = 'Step 4/5: Checking Node.js...'; $form.Refresh()
    $nodePath = [System.IO.Path]::Combine([System.Environment]::GetFolderPath('ProgramFiles'), 'nodejs', 'node.exe')
    if (-not (Test-Path $nodePath)) {
      $status.Text = 'Step 4/5: Installing Node.js (2-3 min)...'; $form.Refresh()
      Log 'Step 4: Installing Node.js...'
      $msiPath = [System.IO.Path]::Combine($env:TEMP, 'node_setup.msi')
      Invoke-WebRequest 'https://nodejs.org/dist/v20.11.1/node-v20.11.1-x64.msi' -OutFile $msiPath -UseBasicParsing
      Start-Process msiexec.exe -ArgumentList ('/i "' + $msiPath + '" /quiet /norestart') -Wait -Verb RunAs
      Remove-Item $msiPath -Force
      # Add shortcut to Windows Startup with correct WorkingDirectory
      $startupDir = [System.Environment]::GetFolderPath('Startup')
      $startupShortcut = [System.IO.Path]::Combine($startupDir, 'VaadPro Bridge.lnk')
      try {
        $ws2 = New-Object -ComObject WScript.Shell
        $s2 = $ws2.CreateShortcut($startupShortcut)
        $s2.TargetPath = $batPath
        $s2.WorkingDirectory = $installDir
        $s2.Description = 'VaadPro Bridge'
        $s2.Save()
      } catch {
        Log ('Startup shortcut skipped (non-ASCII path): ' + $_.Exception.Message)
      }
      Log 'Step 4: Node.js installed - restart required'
      $status.ForeColor = [System.Drawing.Color]::FromArgb(0, 100, 200)
      $status.Text = 'Node.js installed successfully!' + [char]13 + [char]10 + [char]13 + [char]10 + 'IMPORTANT: Please restart your computer.' + [char]13 + [char]10 + 'VaadPro Bridge will start automatically after restart.'
      $form.Refresh()
      [System.Windows.Forms.MessageBox]::Show('Node.js has been installed.' + [char]13 + [char]10 + [char]13 + [char]10 + 'Please restart your computer now.' + [char]13 + [char]10 + 'VaadPro Bridge will start automatically after restart.', 'Restart Required', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::Information) | Out-Null
      $form.Close()
      return
    }
    $env:PATH = $env:PATH + ';' + [System.IO.Path]::Combine([System.Environment]::GetFolderPath('ProgramFiles'), 'nodejs')
    Log 'Step 4: Node.js OK'

    $status.Text = 'Step 5/5: Installing Bridge dependencies...'; $form.Refresh()
    Log 'Downloading pre-built node_modules...'
    $nmZipPath = [System.IO.Path]::Combine($installDir, 'node_modules.zip')
    try {
      Invoke-WebRequest -Uri ($appUrl + '/api/bridge/node-modules') -OutFile $nmZipPath -UseBasicParsing
      if (Test-Path -LiteralPath $nmZipPath) {
        Expand-Archive -Path $nmZipPath -DestinationPath $installDir -Force
        Remove-Item $nmZipPath -Force
        Log 'node_modules downloaded and extracted OK'
      } else {
        Log 'node_modules zip not found - falling back to npm install'
        throw 'Download failed'
      }
    } catch {
      Log ('node_modules download failed: ' + $_.Exception.Message + ' - trying npm install')
      $pf = [System.Environment]::GetFolderPath('ProgramFiles')
      $npmCmd2 = [System.IO.Path]::Combine($pf, 'nodejs', 'npm.cmd')
      if (Test-Path -LiteralPath $npmCmd2) {
        $proc = Start-Process $npmCmd2 -ArgumentList 'install' -WorkingDirectory $installDir -Wait -WindowStyle Hidden -PassThru
        Log ('npm exit code: ' + $proc.ExitCode)
      } else {
        Log 'ERROR: npm not found - please run npm install manually in VaadPro-Bridge folder'
      }
    }
    Log 'Step 5: npm install done'

    $batPath = [System.IO.Path]::Combine($installDir, 'VaadPro-Start.bat')
    $desktopPath = [System.Environment]::GetFolderPath('Desktop')
    $shortcutPath = [System.IO.Path]::Combine($desktopPath, 'VaadPro Bridge.lnk')
    try {
      $ws = New-Object -ComObject WScript.Shell
      $s = $ws.CreateShortcut($shortcutPath)
      $s.TargetPath = $batPath
      $s.WorkingDirectory = $installDir
      $s.Description = 'VaadPro Bridge'
      $s.Save()
      Log 'Shortcut created'
    } catch {
      Log ('Desktop shortcut skipped (non-ASCII path): ' + $_.Exception.Message)
      try {
        $fallbackPath = [System.IO.Path]::Combine($desktopPath, 'VaadPro Bridge.bat')
        Set-Content -Path $fallbackPath -Value ('@echo off' + [char]13 + [char]10 + 'cd /d "' + $installDir + '"' + [char]13 + [char]10 + 'start "" "' + $batPath + '"') -Encoding ASCII
        Log 'Fallback .bat shortcut created on Desktop'
      } catch {
        Log ('Fallback shortcut also failed: ' + $_.Exception.Message)
      }
    }

    $status.ForeColor = [System.Drawing.Color]::FromArgb(0, 150, 50)
    $status.Text = 'Installation complete! Starting VaadPro Bridge...'
    $form.Refresh()
    Log 'Installation complete!'
    Start-Sleep -Seconds 2
    $form.Close()
    # Open new CMD with refreshed PATH so Node.js is found
    $bridgeJs = [System.IO.Path]::Combine($installDir, 'bridge.js')
    Start-Process 'cmd' -ArgumentList ('/k node "' + $bridgeJs + '"') -WorkingDirectory $installDir
  } catch {
    $errMsg = $_.Exception.Message
    $errLine = $_.InvocationInfo.ScriptLineNumber
    $errScript = $_.InvocationInfo.Line.Trim()
    Log ('ERROR: ' + $errMsg)
    Log ('  at line ' + $errLine + ': ' + $errScript)
    Log ('  StackTrace: ' + $_.ScriptStackTrace)
    $status.ForeColor = [System.Drawing.Color]::Red
    $status.Text = 'Error: ' + $errMsg + [char]13 + [char]10 + 'Check VaadPro-Setup-Log.txt on Desktop'
    $btn.Enabled = $true
  }
})

$form.ShowDialog() | Out-Null
`;
}

function generateSetupBat(appUrl) {
  return `@echo off
title VaadPro Setup
echo.
echo  ========================================
echo   VaadPro Setup
echo  ========================================
echo.

:: Download and run PS1 from server
set PS1=%TEMP%\\vaadpro_setup.ps1
powershell -NoProfile -ExecutionPolicy Bypass -Command "Invoke-WebRequest -Uri '` + appUrl + `/vaadpro-setup.ps1' -OutFile '%PS1%' -UseBasicParsing"
if not exist "%PS1%" (
    echo  ERROR: Could not download setup script.
    echo  Please check your internet connection.
    pause
    exit /b 1
)
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%"
del "%PS1%" 2>nul
`;
}


// Serve Mac setup script (public)
app.get('/vaadpro-setup.sh', (req, res) => {
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';
  const sh = `#!/bin/bash
LOG="$HOME/Desktop/VaadPro-Setup-Log.txt"
echo "VaadPro Setup Log - $(date)" > "$LOG"
INSTALL_DIR="$HOME/Documents/VaadPro-Bridge"

echo ""
echo " ========================================"
echo "   VaadPro Setup for Mac"
echo " ========================================"
echo ""

# Get install code
echo -n "Enter your installation code from VaadPro Settings: "
read CODE
CODE=$(echo "$CODE" | tr '[:lower:]' '[:upper:]')

echo "$(date +%H:%M:%S) Connecting to VaadPro..." >> "$LOG"
echo "Step 1/5: Connecting to VaadPro..."

# Redeem token
RESP=$(curl -s -X POST "${appUrl}/api/installer/redeem" \\
  -H "Content-Type: application/json" \\
  -d "{\"token\":\"$CODE\"}")

OK=$(echo "$RESP" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('ok','false'))" 2>/dev/null)
if [ "$OK" != "True" ] && [ "$OK" != "true" ]; then
  ERR=$(echo "$RESP" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('error','Unknown error'))" 2>/dev/null)
  echo ""
  echo " ERROR: $ERR"
  echo "$(date +%H:%M:%S) ERROR: $ERR" >> "$LOG"
  exit 1
fi

echo "$(date +%H:%M:%S) Step 1: Connected OK" >> "$LOG"
echo "Step 1/5: Connected OK"

# Save config
mkdir -p "$INSTALL_DIR"
echo "$RESP" | python3 -c "import sys,json; d=json.load(sys.stdin); print(json.dumps(d['config'], indent=2))" > "$INSTALL_DIR/config.json"
echo "$(date +%H:%M:%S) Step 2: Config saved" >> "$LOG"
echo "Step 2/5: Config saved"

# Download bridge files
echo "Step 3/5: Downloading Bridge files..."
curl -s "${appUrl}/api/bridge/download-files" -o "$INSTALL_DIR/bridge.zip"
if [ ! -f "$INSTALL_DIR/bridge.zip" ]; then
  echo " ERROR: Failed to download Bridge files."
  echo "$(date +%H:%M:%S) ERROR: bridge.zip download failed" >> "$LOG"
  exit 1
fi
cd "$INSTALL_DIR" && unzip -o bridge.zip && rm bridge.zip
echo "$(date +%H:%M:%S) Step 3: Bridge downloaded" >> "$LOG"
echo "Step 3/5: Bridge files downloaded"

# Check / install Node.js
echo "Step 4/5: Checking Node.js..."
if ! command -v node &>/dev/null; then
  echo " Node.js not found. Installing... (this may take 2-3 minutes)"
  echo "$(date +%H:%M:%S) Step 4: Installing Node.js..." >> "$LOG"
  if command -v brew &>/dev/null; then
    brew install node
  else
    curl -s "https://nodejs.org/dist/v20.11.1/node-v20.11.1.pkg" -o /tmp/node.pkg
    sudo installer -pkg /tmp/node.pkg -target /
    rm /tmp/node.pkg
  fi
  # Reload PATH so node/npm are available immediately
  export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
fi
if ! command -v node &>/dev/null; then
  echo " ERROR: Node.js installation failed."
  echo " Please install manually from https://nodejs.org and run this script again."
  echo "$(date +%H:%M:%S) ERROR: Node.js not found after install" >> "$LOG"
  exit 1
fi
echo "$(date +%H:%M:%S) Step 4: Node.js OK ($(node -v))" >> "$LOG"
echo "Step 4/5: Node.js OK ($(node -v))"

# Install dependencies
echo "Step 5/5: Installing Bridge dependencies..."
echo " This may take 2-3 minutes. Please wait."
echo "$(date +%H:%M:%S) Running npm install..." >> "$LOG"
cd "$INSTALL_DIR"

# Try downloading pre-built node_modules first (faster)
NM_ZIP="$INSTALL_DIR/node_modules.zip"
curl -s --fail "${appUrl}/api/bridge/node-modules" -o "$NM_ZIP" 2>/dev/null
if [ -f "$NM_ZIP" ] && [ -s "$NM_ZIP" ]; then
  echo " Extracting pre-built dependencies..."
  unzip -o "$NM_ZIP" -d "$INSTALL_DIR" >> "$LOG" 2>&1 && rm "$NM_ZIP"
  echo "$(date +%H:%M:%S) node_modules extracted from zip" >> "$LOG"
else
  rm -f "$NM_ZIP"
  echo " Running npm install..."
  npm install 2>&1 | tee -a "$LOG"
fi

# Verify node_modules
if [ ! -d "$INSTALL_DIR/node_modules" ]; then
  echo ""
  echo " ERROR: node_modules missing after install!"
  echo " Please open Terminal and run:"
  echo "   cd \"$INSTALL_DIR\" && npm install"
  echo "$(date +%H:%M:%S) ERROR: node_modules missing" >> "$LOG"
  exit 1
fi
echo "$(date +%H:%M:%S) Step 5: dependencies installed OK" >> "$LOG"
echo "Step 5/5: Dependencies installed"

# Create Desktop shortcut
SHORTCUT="$HOME/Desktop/VaadPro Bridge.command"
echo "#!/bin/bash" > "$SHORTCUT"
echo "cd \"$INSTALL_DIR\" && ./VaadPro-Start.sh" >> "$SHORTCUT"
chmod +x "$SHORTCUT"
echo "$(date +%H:%M:%S) Shortcut created" >> "$LOG"

echo ""
echo " ========================================"
echo "   Installation complete!"
echo "   Starting VaadPro Bridge..."
echo " ========================================"
echo ""
echo "$(date +%H:%M:%S) Installation complete!" >> "$LOG"

# Start bridge directly
cd "$INSTALL_DIR"
node bridge.js
`;
  res.setHeader('Content-Disposition', 'attachment; filename="VaadPro-Setup.sh"');
  res.setHeader('Content-Type', 'application/x-sh');
  res.send(sh);
});

// Serve setup PS1 (public)
app.get('/vaadpro-setup.ps1', (req, res) => {
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';
  res.setHeader('Content-Type', 'text/plain');
  res.send(generateSetupPs1(appUrl));
});

// Serve bridge files without config (for installer)
// Auto-download node_modules on first start
const MODULES_ZIP_URL = 'https://github.com/Tal150561/VaadPro/releases/download/v1.0-modules/node_modules.zip';
const MODULES_ZIP_PATH = path.join(DATA_DIR, 'bridge-node-modules.zip');

async function ensureNodeModulesZip() {
  if (fs.existsSync(MODULES_ZIP_PATH)) {
    console.log('[modules] bridge-node-modules.zip already exists');
    return;
  }
  console.log('[modules] Downloading bridge-node-modules.zip from GitHub...');
  try {
    await new Promise((resolve, reject) => {
      const file = fs.createWriteStream(MODULES_ZIP_PATH);
      const follow = (url) => {
        const lib = url.startsWith('https') ? require('https') : require('http');
        lib.get(url, (res) => {
          if (res.statusCode === 301 || res.statusCode === 302) {
            return follow(res.headers.location);
          }
          res.pipe(file);
          file.on('finish', () => { file.close(); resolve(); });
        }).on('error', (e) => { fs.unlink(MODULES_ZIP_PATH, () => {}); reject(e); });
      };
      follow(MODULES_ZIP_URL);
    });
    console.log('[modules] Downloaded successfully');
  } catch(e) {
    console.error('[modules] Download failed:', e.message);
  }
}
if (WA_MODE === 'cloud') ensureNodeModulesZip();   // v2.14.119 — Bridge only

// Admin endpoint to re-download manually
app.get('/api/admin/init-modules', async (req, res) => {
  if (req.query.secret !== process.env.BRIDGE_SECRET) return res.status(403).json({ error: 'forbidden' });
  if (fs.existsSync(MODULES_ZIP_PATH)) fs.unlinkSync(MODULES_ZIP_PATH);
  await ensureNodeModulesZip();
  res.json({ ok: fs.existsSync(MODULES_ZIP_PATH), path: MODULES_ZIP_PATH });
});

// Serve pre-built node_modules (uploaded to DATA_DIR)
app.get('/api/bridge/node-modules', (req, res) => {
  const nmZip = path.join(DATA_DIR, 'bridge-node-modules.zip');
  if (!fs.existsSync(nmZip)) {
    return res.status(404).json({ error: 'node_modules not available' });
  }
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="node_modules.zip"');
  fs.createReadStream(nmZip).pipe(res);
});

// Serve bridge.js publicly for auto-update in VaadPro-Start.bat
app.get('/api/bridge/bridge-js-public', (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="bridge.js"');
  res.setHeader('Content-Type', 'application/javascript');
  res.send(BRIDGE_JS_CONTENT);
});

// Serve bridge.js only (for update without reinstall)
app.get('/api/bridge/bridge-js', authMiddleware, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="bridge.js"');
  res.setHeader('Content-Type', 'application/javascript');
  res.send(BRIDGE_JS_CONTENT);
});

// Serve the Bridge installer payload files. Legacy Bridge distribution path.
app.get('/api/bridge/download-files', (req, res) => {
  const FILES = {
    'bridge.js':         BRIDGE_JS_CONTENT,
    'package.json':      BRIDGE_PKG_CONTENT,
    'VaadPro-Start.bat': VAADPRO_START_BAT,
    'VaadPro-Start.sh':  VAADPRO_START_SH,
  };
  const buildZipSimple = (files) => {
    const parts = [], centralDir = [];
    let offset = 0;
    const crc32 = (buf) => {
      let crc = 0xFFFFFFFF;
      const table = [];
      for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        table[i] = c;
      }
      for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
      return (crc ^ 0xFFFFFFFF) >>> 0;
    };
    for (const [name, content] of Object.entries(files)) {
      const nameBuf = Buffer.from(name, 'utf8');
      const dataBuf = Buffer.from(content, 'utf8');
      const crc = crc32(dataBuf);
      const now = new Date();
      const dosDate = ((now.getFullYear()-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate();
      const dosTime = (now.getHours()<<11)|(now.getMinutes()<<5)|(Math.floor(now.getSeconds()/2));
      const lh = Buffer.alloc(30 + nameBuf.length);
      lh.writeUInt32LE(0x04034b50,0); lh.writeUInt16LE(20,4); lh.writeUInt16LE(0,6);
      lh.writeUInt16LE(0,8); lh.writeUInt16LE(dosTime,10); lh.writeUInt16LE(dosDate,12);
      lh.writeUInt32LE(crc,14); lh.writeUInt32LE(dataBuf.length,18); lh.writeUInt32LE(dataBuf.length,22);
      lh.writeUInt16LE(nameBuf.length,26); lh.writeUInt16LE(0,28); nameBuf.copy(lh,30);
      parts.push(lh, dataBuf);
      const cd = Buffer.alloc(46 + nameBuf.length);
      cd.writeUInt32LE(0x02014b50,0); cd.writeUInt16LE(20,4); cd.writeUInt16LE(20,6);
      cd.writeUInt16LE(0,8); cd.writeUInt16LE(0,10); cd.writeUInt16LE(dosTime,12);
      cd.writeUInt16LE(dosDate,14); cd.writeUInt32LE(crc,16); cd.writeUInt32LE(dataBuf.length,20);
      cd.writeUInt32LE(dataBuf.length,24); cd.writeUInt16LE(nameBuf.length,28);
      cd.writeUInt16LE(0,30); cd.writeUInt16LE(0,32); cd.writeUInt16LE(0,34);
      cd.writeUInt16LE(0,36); cd.writeUInt32LE(0,38); cd.writeUInt32LE(offset,42);
      nameBuf.copy(cd,46);
      centralDir.push(cd);
      offset += lh.length + dataBuf.length;
    }
    const cdBuf = Buffer.concat(centralDir);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50,0); eocd.writeUInt16LE(0,4); eocd.writeUInt16LE(0,6);
    eocd.writeUInt16LE(centralDir.length,8); eocd.writeUInt16LE(centralDir.length,10);
    eocd.writeUInt32LE(cdBuf.length,12); eocd.writeUInt32LE(offset,16); eocd.writeUInt16LE(0,20);
    return Buffer.concat([...parts, cdBuf, eocd]);
  };
  const zipBuf = buildZipSimple(FILES);
  res.setHeader('Content-Type', 'application/zip');
  res.send(zipBuf);
});

// ====================================================================
// SECTION 18 — TENANT PORTAL
// Token-based read-only view for residents.
// Read path → aggressive reconciliation is safe here (no disk writes).
// ⚠️ Specific /api/portal/* routes must precede the :token catch-all.
// ====================================================================

// ── Tenant Portal ────────────────────────────────────────────────
const PORTAL_TOKENS_FILE = path.join(DATA_DIR, '_portal_tokens.json');

/**
 * Read the shared tenant-portal token map (token → {tenantDataId, tenantId}).
 * Missing/corrupt file yields {}. @returns {object} */
function loadPortalTokens() {
  if (!fs.existsSync(PORTAL_TOKENS_FILE)) return {};
  try {
    const raw = fs.readFileSync(PORTAL_TOKENS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || Array.isArray(parsed)) {
      console.error('[Portal] _portal_tokens.json has unexpected format — returning empty');
      return {};
    }
    return parsed;
  } catch(e) {
    console.error('[Portal] Failed to parse _portal_tokens.json:', e.message);
    // Try backup file before giving up
    const backup = PORTAL_TOKENS_FILE + '.bak';
    if (fs.existsSync(backup)) {
      try {
        const raw2 = fs.readFileSync(backup, 'utf8');
        const parsed2 = JSON.parse(raw2);
        console.log('[Portal] Recovered tokens from backup file');
        return parsed2;
      } catch(e2) { /* backup also bad */ }
    }
    return {};
  }
}

/**
 * Persist the portal token map atomically (.tmp → rename). Shared across all
 * buildings — read-modify-write the whole map, never a partial overwrite.
 * @param {object} tokens */
function savePortalTokens(tokens) {
  const tmp = PORTAL_TOKENS_FILE + '.tmp';
  const backup = PORTAL_TOKENS_FILE + '.bak';
  const data = JSON.stringify(tokens, null, 2);
  // Atomic write: write to .tmp, backup existing, rename
  fs.writeFileSync(tmp, data);
  if (fs.existsSync(PORTAL_TOKENS_FILE)) {
    try { fs.copyFileSync(PORTAL_TOKENS_FILE, backup); } catch(e) { /* non-fatal */ }
  }
  fs.renameSync(tmp, PORTAL_TOKENS_FILE);
}

// Helper: קבל/צור portal URL לדייר (לשימוש בשליחת WA)
// v2.14.127 — a link in use never expires: a year from the LAST time it was opened or sent (was a
// year from the day it was made → saved bookmarks would die one after the other). Written at most
// once in 30 days. Returns true when the caller has to save.
const PORTAL_LINK_MS = 365 * 24 * 60 * 60 * 1000;
function renewPortalEntry(entry, now) {
  if (!entry || !(entry.expires > now) || entry.expires - now > PORTAL_LINK_MS - 30 * 24 * 60 * 60 * 1000) return false;
  entry.expires = now + PORTAL_LINK_MS;
  return true;
}
function getOrCreatePortalUrl(tenantDataId, tenantId, tenantName) {
  const tokens = loadPortalTokens();
  const now = Date.now();
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';
  // נקה פגי תוקף
  Object.keys(tokens).forEach(k => { if (tokens[k].expires < now) delete tokens[k]; });
  // חפש token קיים
  const existing = Object.entries(tokens).find(([, v]) =>
    v.tenantDataId === tenantDataId && v.tenantId === String(tenantId) && v.expires > now
  );
  if (existing) {
    if (renewPortalEntry(existing[1], now)) savePortalTokens(tokens);
    return appUrl + '/tenant-portal.html?token=' + existing[0];
  }
  // צור חדש
  const token = require('uuid').v4().replace(/-/g,'').substring(0,20);
  tokens[token] = {
    tenantDataId,
    tenantId:   String(tenantId),
    tenantName: tenantName || String(tenantId),
    createdAt:  now,
    expires:    now + 365 * 24 * 60 * 60 * 1000
  };
  savePortalTokens(tokens);
  return appUrl + '/tenant-portal.html?token=' + token;
}

// Generate portal token for a specific tenant (called from app)
app.post('/api/portal/token', authMiddleware, (req, res) => {
  const { tenantId, forceNew } = req.body;
  if (!tenantId) return res.json({ ok: false, error: 'Missing tenantId' });
  const d = loadTenantData(req.user.tenantId);
  const tenant = d.tenants.find(t => String(t.id) === String(tenantId));
  if (!tenant) return res.json({ ok: false, error: 'Tenant not found' });

  const tokens = loadPortalTokens();
  const now = Date.now();
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';

  // Clean expired tokens
  Object.keys(tokens).forEach(k => { if (tokens[k].expires < now) delete tokens[k]; });

  if (forceNew) {
    // Delete all existing tokens for this tenant before creating a new one
    Object.keys(tokens).forEach(k => {
      if (tokens[k].tenantDataId === req.user.tenantId && tokens[k].tenantId === String(tenantId)) {
        delete tokens[k];
      }
    });
    console.log('[Portal] forceNew — deleted old tokens for tenant', tenantId);
  } else {
    // Reuse existing valid token if present
    const existingEntry = Object.entries(tokens).find(([, v]) =>
      v.tenantDataId === req.user.tenantId &&
      v.tenantId === String(tenantId) &&
      v.expires > now
    );
    if (existingEntry) {
      if (renewPortalEntry(existingEntry[1], now)) savePortalTokens(tokens);
      console.log('[Portal] reusing existing token for tenant', tenantId);
      return res.json({ ok: true, token: existingEntry[0], url: appUrl + '/tenant-portal.html?token=' + existingEntry[0] });
    }
  }

  console.log('[Portal] creating new token for tenant', tenantId, '- file has', Object.keys(tokens).length, 'tokens');
  const token = require('uuid').v4().replace(/-/g,'').substring(0,20);
  tokens[token] = {
    tenantDataId: req.user.tenantId,
    tenantId:     String(tenantId),
    tenantName:   tenant.name || String(tenantId),
    createdAt:    now,
    expires:      now + 365 * 24 * 60 * 60 * 1000 // 1 year
  };
  savePortalTokens(tokens);
  const url = appUrl + '/tenant-portal.html?token=' + token;
  res.json({ ok: true, token, url });
});

// Reset portal tokens for this account (force new token generation)
app.delete('/api/portal/tokens', authMiddleware, (req, res) => {
  const tokens = loadPortalTokens();
  let removed = 0;
  Object.keys(tokens).forEach(k => {
    if (tokens[k].tenantDataId === req.user.tenantId) {
      delete tokens[k];
      removed++;
    }
  });
  savePortalTokens(tokens);
  console.log('[Portal] Reset', removed, 'tokens for', req.user.tenantId);
  res.json({ ok: true, removed });
});

// Debug endpoint — check token status without exposing tenant data (admin-only via ADMIN_JWT_SECRET)
// GET /api/portal/meetings — tenant views meetings via portal
app.get('/api/portal/meetings', (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(401).json({ ok: false, error: 'חסר token' });
  const tokens = loadPortalTokens();
  const entry  = tokens[token];
  if (!entry || Date.now() > entry.expires) return res.status(401).json({ ok: false, error: 'לינק לא תקין' });
  const meetings = loadMeetings(entry.tenantDataId);
  // Return meetings with confirmation status for this tenant (without other tenants' data)
  const result = meetings.map(m => ({
    id: m.id,
    date: m.date,
    type: m.type,
    attendees: m.attendees,
    protocol: m.protocol,
    decisions: m.decisions,
    createdAt: m.createdAt,
    myConfirmation: (m.confirmations || {})[entry.tenantId] || null
  }));
  res.json({ ok: true, meetings: result });
});

// POST /api/portal/meetings/:id/confirm — tenant confirms meeting
app.post('/api/portal/meetings/:id/confirm', async (req, res) => {
  const { token } = req.body;
  const type = req.body.type === 'disagree' ? 'disagree' : 'agree', note = cleanText(req.body.note, 1000);   // v2.14.119
  if (!token) return res.status(401).json({ ok: false });
  const tokens = loadPortalTokens();
  const entry  = tokens[token];
  if (!entry || Date.now() > entry.expires) return res.status(401).json({ ok: false, error: 'לינק לא תקין' });
  const meetings = loadMeetings(entry.tenantDataId);
  const mtg = meetings.find(m => m.id === req.params.id);
  if (!mtg) return res.status(404).json({ ok: false, error: 'אסיפה לא נמצאה' });
  if (!mtg.confirmations) mtg.confirmations = {};
  mtg.confirmations[entry.tenantId] = {
    name: entry.tenantName || entry.tenantId,
    confirmedAt: new Date().toISOString(),
    type: type || 'agree',
    note: note || ''
  };
  saveMeetings(entry.tenantDataId, meetings);

  // אם לא מסכים — שלח התראה לוועד
  if (type === 'disagree') {
    try {
      const d = loadTenantData(entry.tenantDataId);
      const users = loadUsers();
      const user = users.find(u => (u.tenantId || u.id) === entry.tenantDataId);
      const tenantName = entry.tenantName || entry.tenantId;
      const msg = `⚠️ VaadPro — אי-הסכמה לאסיפה\n\n${(getLabels((d && d.config) || {}).person === 'דייר') ? 'דייר/ת' : getLabels((d && d.config) || {}).person} ${tenantName} לא הסכים/ה להחלטות אסיפת ${mtg.date}${note ? '\n\nהערה: ' + note : ''}`;
      if (user && d.config && d.config.vaadPhone) {
        await sendWaMsg(entry.tenantDataId, d.config.vaadPhone, msg);
      } else if (user && user.email) {
        await sendEmailResend(user.email, `אי-הסכמה לאסיפה — ${mtg.date}`, escHtmlSrv(msg).replace(/\n/g,'<br>'));
      }
    } catch(e) { /* התראה נכשלה — לא קריטי */ }
  }

  res.json({ ok: true });
});

// GET /api/meetings/:id/confirmations — ועד רואה מי אישר
app.get('/api/meetings/:id/confirmations', authMiddleware, (req, res) => {
  const meetings = loadMeetings(req.user.tenantId);
  const mtg = meetings.find(m => m.id === req.params.id);
  if (!mtg) return res.status(404).json({ ok: false, error: 'לא נמצא' });
  const d = loadTenantData(req.user.tenantId);
  const tenants = (d.tenants || []).filter(t => t.active !== false);
  const confirmed = mtg.confirmations || {};
  const result = tenants.map(t => ({
    tenantId: String(t.id),
    name: t.name,
    confirmation: confirmed[String(t.id)] || null
  }));
  res.json({ ok: true, confirmations: result, total: tenants.length, confirmedCount: Object.keys(confirmed).length });
});

// ── IMPORTANT: All specific /api/portal/* routes must be declared BEFORE
//    the wildcard GET /api/portal/:token, otherwise Express will match
//    e.g. "tickets" as the :token param and return "לינק לא תקין".

// v2.14.119 — GET /api/admin/fix-payment, fix-month and fix-wasent were REMOVED: they accepted any
// customer's token and wrote paymentHistory in EVERY building. One building → POST /api/fix-payment-history.

// Read-only diagnostic dump of what the portal computes for one token. No writes.
app.get('/api/portal/debug/:token', (req, res) => {
  const isAdmin = !!checkAdmin(req).admin;
  const tokens = loadPortalTokens();
  const entry = tokens[req.params.token];
  if (!entry) return res.json({ found: false, total: Object.keys(tokens).length });
  return res.json({
    found: true,
    expired: Date.now() > entry.expires,
    expiresAt: new Date(entry.expires).toISOString(),
    createdAt: entry.createdAt ? new Date(entry.createdAt).toISOString() : 'unknown',
    tenantId: isAdmin ? entry.tenantId : '***',
    tenantDataId: isAdmin ? entry.tenantDataId : '***',
    total: Object.keys(tokens).length
  });
});

// POST /api/portal/ticket — tenant opens ticket via portal
app.post('/api/portal/ticket', (req, res) => {
  const { token, category } = req.body;
  // v2.14.119 — closed lists + length caps: this text comes from a public link.
  const description = cleanText(req.body.description, 2000), floor = cleanLine(req.body.floor, 20), entrance = cleanLine(req.body.entrance, 20);
  const location = req.body.location === 'דירה' ? 'דירה' : 'כללי', priority = req.body.priority === 'דחוף' ? 'דחוף' : 'רגיל';
  if (!token || !category || !description) return res.json({ ok: false, error: 'חסרים פרטים' });
  if (rlTake('ticket:' + String(token).slice(0, 40), 15, 24 * HOUR)) return res.json({ ok: false, error: 'נפתחו היום הרבה תקלות מהקישור הזה — פנו טלפונית או נסו מחר' });   // v2.14.120
  if (!TICKET_CATEGORIES.includes(category)) return res.json({ ok: false, error: 'קטגוריה לא תקינה' });
  const tokens = loadPortalTokens();
  const entry  = tokens[token];
  if (!entry || Date.now() > entry.expires) return res.status(401).json({ ok: false, error: 'לינק לא תקין' });
  const d      = loadTenantData(entry.tenantDataId);
  const tenant = d.tenants.find(t => String(t.id) === entry.tenantId);
  if (!tenant) return res.status(404).json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });
  const tickets = loadTickets(entry.tenantDataId);
  const ticket = {
    id:          nextTicketId(tickets),
    category,
    description,
    location:    location || 'כללי',
    floor:       floor || '',
    entrance:    entrance || '',
    priority:    priority || 'רגיל',
    status:      'פתוח',
    vendor:      '',
    cost:        null,
    tenantId:    entry.tenantId,
    tenantName:  tenant.name,
    tenantPhone: tenant.phone,
    openedByVaad: false,
    createdAt:   new Date().toISOString(),
    updatedAt:   new Date().toISOString(),
    lastNote:    '',
    history:     [{ status: 'פתוח', note: '', ts: new Date().toISOString(), by: tenant.name }]
  };
  tickets.unshift(ticket);
  saveTickets(entry.tenantDataId, tickets);
  res.json({ ok: true, ticketId: ticket.id });
});

// GET /api/portal/tickets — tenant views own tickets via portal
app.get('/api/portal/tickets', (req, res) => {
  const { token } = req.query;
  if (!token) return res.status(401).json({ ok: false, error: 'חסר token' });
  const tokens = loadPortalTokens();
  const entry  = tokens[token];
  if (!entry || Date.now() > entry.expires) return res.status(401).json({ ok: false, error: 'לינק לא תקין' });
  let tickets = loadTickets(entry.tenantDataId);
  const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear() - 1);
  tickets = tickets
    .filter(t => String(t.tenantId) === entry.tenantId && new Date(t.createdAt) > cutoff)
    .map(t => ({
      id: t.id, category: t.category, description: t.description,
      location: t.location, floor: t.floor, entrance: t.entrance,
      priority: t.priority, status: t.status, cost: t.cost,
      createdAt: t.createdAt, updatedAt: t.updatedAt, lastNote: t.lastNote
    }));
  res.json({ ok: true, tickets, categories: TICKET_CATEGORIES });
});

// PATCH /api/portal/ticket/:id/close — tenant closes own ticket
app.patch('/api/portal/ticket/:id/close', (req, res) => {
  const { token } = req.body;
  if (!token) return res.status(401).json({ ok: false });
  const tokens = loadPortalTokens();
  const entry  = tokens[token];
  if (!entry || Date.now() > entry.expires) return res.status(401).json({ ok: false });
  const tickets = loadTickets(entry.tenantDataId);
  const ticket  = tickets.find(t => t.id === req.params.id && String(t.tenantId) === entry.tenantId);
  if (!ticket) return res.status(404).json({ ok: false, error: 'טיקט לא נמצא' });
  ticket.status    = 'נסגר';
  ticket.lastNote  = cleanText(req.body.note, 500) || 'נסגר על ידי הדייר';
  ticket.updatedAt = new Date().toISOString();
  ticket.history.push({ status: 'נסגר', note: ticket.lastNote, ts: new Date().toISOString(), by: entry.tenantId });
  saveTickets(entry.tenantDataId, tickets);
  res.json({ ok: true });
});

// Get portal data (public - token only)
// ══════════════════════════════════════════════════════════════════════════
// v2.14.79 (1ו, ז6-A) — the tenant portal's view of each extra account, built HERE so
// the page renders it verbatim (CONSUME). Money = extraAccountSplit (same numbers as the
// report, the reminder and the committee screens). History = the account's last 12
// records (wa_sent excluded), on COPIES, with the SAME reconciliation as the main
// account's portal history: the active month reads paid from the account's sentLog key;
// an older month stored paid:true with no confirming sentLog payment shows as neutral
// \"⏳ בבירור\" (review), never as unpaid. Display only — nothing is written.
// An inactive account (active:false) is not shown (extraAccountSplit → null), as today.
// ══════════════════════════════════════════════════════════════════════════
function portalAccountsView(d, tenant, mk, em) {
  const tid = String(tenant.id);
  const sentLog = d.sentLog || {};
  const isPay = v => { const x = String(v || ''); return x.startsWith('bank_import') || x.startsWith('manual_paid'); };
  const label = k => { const p = String(k).split('-'); return (HEBREW_MONTHS[parseInt(p[1], 10) - 1] || k) + ' ' + p[0]; };
  const typeLabel = t => t === 'bank_import' || t === 'bank' ? 'ייבוא בנק' : t === 'manual' ? 'סומן ידנית' : '';
  const out = [];
  for (const acc of (tenant.extraAccounts || [])) {
    const sp = extraAccountSplit(d, tenant, acc, mk, em);
    if (!sp) continue;
    // v2.14.86 (P1, ק6) — a project shows its progress; after "הושלם" it leaves the portal.
    const pv = accIsProject(d, acc) ? projectMemberView(d, tenant, acc, mk, em) : null;
    if (pv && pv.status === 'done') continue;
    const phKey = tid + '__acc__' + acc.id;
    const recs = ((d.paymentHistory || {})[phKey] || [])
      .filter(r => r && r.type !== 'wa_sent' && r.month)
      .map(r => Object.assign({}, r))
      .sort((a, b) => String(b.month).localeCompare(String(a.month)))
      .slice(0, 12);
    const history = recs.map(r => {
      let paid = r.paid === true, review = false;
      if (r.month === mk) paid = isPay(sentLog[phKey + '_' + em]);
      else if (paid) {
        if (!isPay(sentLogValueFor(d, phKey, r.month))) { paid = false; review = true; }
      }
      const pa = parseFloat(r.paidAmount);
      return { monthKey: r.month, monthLabel: label(r.month), paid, review,
        amount: parseFloat(r.amount) || 0, paidAmount: isFinite(pa) ? pa : null,
        date: r.date || '', type: r.type || '', typeLabel: typeLabel(r.type), payerName: r.payerName || '' };
    });
    // v2.14.80 (ה6, ח7-A) — resolved frequency + the next billing month (server text).
    const sP = extraScheduleAt(d, acc, mk), nbP = extraNextBillingMonth(d, acc, mk);
    out.push({ id: acc.id, label: acc.label || 'חשבון נוסף', frequency: sP.frequency,
      billingLabel: billMonthsLabel(sP), nextBilling: nbP, nextBillingLabel: nbP ? HEBREW_MONTHS[Number(nbP.slice(5)) - 1] + ' ' + nbP.slice(0, 4) : '',
      suspended: acc.suspended === true, status: sp.status, charge: sp.charge, paidNow: sp.paidNow,
      monthDue: sp.monthDue,   // v2.14.128 (0c) — gross month due; the page used to subtract by itself
      owedCurrent: sp.owedCurrent, owedPrior: sp.owedPrior, owedNow: sp.owedNow,
      creditLeft: sp.creditLeft, creditApplied: sp.creditApplied, history,
      ...(pv ? { project: { total: pv.total, paid: pv.paid, remaining: pv.remaining, left: pv.left, status: pv.status, statusLabel: pv.statusLabel, progressText: pv.progressText } } : {}) });
  }
  return out;
}

app.get('/api/portal/:token', (req, res) => {
  const tokens = loadPortalTokens();
  const entry = tokens[req.params.token];
  if (!entry) return res.status(404).json({ ok: false, error: 'לינק לא תקין' });
  if (Date.now() > entry.expires) {
    delete tokens[req.params.token];
    savePortalTokens(tokens);
    return res.status(410).json({ ok: false, error: 'לינק פג תוקף' });
  }
  if (renewPortalEntry(entry, Date.now())) savePortalTokens(tokens);   // v2.14.127
    const d = loadTenantData(entry.tenantDataId);
  const tenant = d.tenants.find(t => String(t.id) === entry.tenantId);
  if (!tenant) return res.status(404).json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });

  const config = d.config || {};
  // Building display name lives on the USER account (users.json), not in config
  // (confirmed v2.14.27). entry.tenantDataId === the owner's tenantId, so look the
  // user up and use its buildingName; fall back to config only if ever set there.
  const portalUser = loadUsers().find(u => u.tenantId === entry.tenantDataId);
  const portalBuildingName = (portalUser && portalUser.buildingName)
    ? portalUser.buildingName
    : (config.buildingName || '');
  const globalAmount = config.amount || 300;
  const currentMonthKey = getMonthKey(config);
  const currentMonthName = getEffectiveMonth(config);
  // v2.14.56 — the month's tariff via resolveTariffRate (same as the WA reminder),
  // not raw customAmount: after a tariff change the portal showed the OLD fee.
  const amount = resolveTariffRate(tenant, d.defaultTariffs, currentMonthKey, tenant.customAmount || globalAmount);

  // Get payment history for this tenant (last 12 months)
  // סנן wa_sent — תזכורות אינן תשלומים ואין להציגן כחוב בפורטל
  // ⚠️ v2.14.56 — SHALLOW COPIES. The reconciliation below rewrites `paid` for
  // display; on the original objects that leaked into calcTotalDebt (called later
  // in this handler) and the tenant saw debt the ועד does not see on the
  // dashboard. Copies keep the display fix display-only, for real.
  const history = ((d.paymentHistory || {})[entry.tenantId] || [])
    .map(r => Object.assign({}, r))
    .filter(r => r.type !== 'wa_sent')
    .sort((a, b) => b.month.localeCompare(a.month))
    .slice(0, 12);

  // Current month status from sentLog
  const sentKey = entry.tenantId + '_' + currentMonthName;
  const sentVal = (d.sentLog || {})[sentKey] || null;
  let currentStatus = 'unpaid';
  let currentType = null;
  if (sentVal) {
    if (String(sentVal).startsWith('manual_paid')) { currentStatus = 'paid'; currentType = 'manual'; }
    else if (String(sentVal).startsWith('bank_import')) { currentStatus = 'paid'; currentType = 'bank'; }
    else if (String(sentVal).startsWith('sent_')) { currentStatus = 'reminded'; currentType = 'wa_sent'; }
  }
  // ⏸ v2.14.56 — suspended main account: the active month is exempt (design 3A,
  // same as splitCurrentMonthDebt). A payment made during suspension still shows
  // as paid.
  if (tenant.suspended === true && currentStatus !== 'paid') { currentStatus = 'exempt'; currentType = null; }

  // ⚠️ Reconcile the current month between the two stores. sentLog is the
  // documented source of truth for the portal's current-month status, but the
  // history list reads `paid` from paymentHistory. These can diverge — e.g. an
  // OLD bank file gets imported, recordPayment writes paid:true into
  // paymentHistory for the current month, yet sentLog for the current month was
  // never set to bank_import. That makes the current month show "ממתין לתשלום"
  // in the card AND "שולם" in the history at the same time.
  // Force the current-month history record to agree with sentLog so the portal
  // never shows two contradictory states for the same month.
  // NOTE: `history` items are still references into d.paymentHistory (filter/slice
  // copy the array, not the objects). Mutating r.paid here is display-only — this
  // is a READ endpoint with no saveTenantData, so nothing persists to disk. Safe,
  // and consistent with the pre-existing current-month mutation below.
  const currentPaidBySentLog = (currentStatus === 'paid');
  for (const r of history) {
    if (r.month === currentMonthKey) {
      r.paid = currentPaidBySentLog;
      if (!currentPaidBySentLog) {
        // Strip stale "paid" metadata so the row renders cleanly as unpaid.
        r.type = currentType || r.type;
        r.amount = r.amount; // keep amount for the unpaid-debt calc
      }
    } else if (r.paid) {
      // ⚠️ Extended reconciliation (Diff 3): historical months too, not just current.
      // A paid:true record with no confirming sentLog entry for that month (the
      // "תמי" case) must NOT paint the month as "שולם" in the portal history.
      // sentLog is the source of truth. Display-only — does not touch the debt calc
      // or disk. (Aggressive here, unlike the conservative closeMonthUnpaid warning,
      // precisely BECAUSE this is display-only and reversible; closeMonthUnpaid writes
      // openingDebt to disk so it only warns. See SKILL.)
      const rSlVal = String(sentLogValueFor(d, entry.tenantId, r.month) || '');
      const rPaidBySl = rSlVal.startsWith('bank_import') || rSlVal.startsWith('manual_paid');
      // v2.14.56 (design B, Tal): NOT "unpaid" — the money calc does not count this
      // month as debt (calcTotalDebt reads paid:true; closeMonthUnpaid only warns).
      // Show a neutral "⏳ בבירור" instead, so the portal never lists a month as
      // unpaid while leaving it out of the amount due. Resolves itself once the
      // ועד fixes the data ("תקן נתונים").
      if (!rPaidBySl) { r.paid = false; r.review = true; }
    }
  }

  // Build Hebrew month label for display
  const MONTH_NAMES = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  const monthLabel = (mk) => {
    const [y, m] = mk.split('-');
    return MONTH_NAMES[parseInt(m)-1] + ' ' + y;
  };

  const typeLabel = (t) => {
    if (t === 'bank') return 'ייבוא בנק';
    if (t === 'manual') return 'סומן ידנית';
    if (t === 'wa_sent') return 'נשלחה תזכורת';
    return '';
  };

  // Get payerName for current month from paymentHistory if available
  const currentRecord = ((d.paymentHistory || {})[entry.tenantId] || [])
    .find(r => r.month === currentMonthKey);
  const currentPayerName = currentRecord ? (currentRecord.payerName || '') : '';

  // v2.14.79 (1ו) — computed before res.json so grandTotal can consume it (same code).
  const _current = (() => {
    // ⚠️ v2.13.10 — amountDue is computed HERE, server-side, and the portal
    // page renders it verbatim. Previously tenant-portal.html did this math
    // itself and produced "שולם ✅" together with "לתשלום 30 ₪": the surplus
    // was born from THIS month's payment and was then subtracted from this
    // month's own charge again. One source of truth prevents that class of bug.
    // v2.14.56 — consumes buildReminderFigures → splitCurrentMonthDebt, the SAME
    // split as the dashboard (/api/data), the WA reminder and חייבים חריגים. The
    // previous inline copy had no suspension handling and read the display-
    // mutated history. Reads the ORIGINAL d.paymentHistory (see copies above).
    const fig    = buildReminderFigures(d, tenant, currentMonthKey, currentMonthName, amount);
    const bal    = fig.balance;                 // {status,paidAmount,expected,shortfall,credit}; 'exempt' when suspended
    const credit = getCreditBalance(mainCloseView(d, tenant, currentMonthKey).d, entry.tenantId);   // v2.14.126
    const od     = parseFloat(tenant.openingDebt) || 0;
    const priorDebt = fig.priorDebt;
    // 💳 v2.14.57 — fig.total is already net of credit (splitCurrentMonthDebt).
    const amountDue = fig.total;
    return {
      monthKey:   currentMonthKey,
      monthLabel: currentMonthName,
      amount,
      status:     currentStatus,
      type:       currentType,
      typeLabel:  typeLabel(currentType),
      payerName:  currentPayerName,
      // ── computed, consume-only ──
      balance:      bal,            // {status,paidAmount,expected,shortfall,credit}
      amountDue:    amountDue,      // what the tenant actually owes right now
      monthDue:     fig.monthDue,   // v2.14.56 — still owed for THIS month (0 paid/exempt, shortfall if partial)
      creditApplied: fig.creditApplied, // v2.14.57 — credit that reduced amountDue
      creditLeft:   fig.creditLeft,     // v2.14.57 — credit still standing after that
      priorDebt:    priorDebt,
      creditBalance: credit,
      openingDebt:  od
    };
  })();
  const _accountsView = portalAccountsView(d, tenant, currentMonthKey, currentMonthName);
  res.json({
    ok: true,
    tenant: { name: tenant.name, openingDebt: parseFloat(tenant.openingDebt) || 0, creditBalance: _current.creditBalance,
      extraAccounts: (tenant.extraAccounts || []).map(a => ({
        id: a.id, label: a.label, amount: extraAmountForMonth(d, a, getMonthKey(d.config || {})), frequency: extraScheduleAt(d, a, getMonthKey(d.config || {})).frequency, openingDebt: a.openingDebt || 0, active: a.active !== false,
        suspended: a.suspended === true
      }))
    },
    building: { name: portalBuildingName, org: t(getLabels(d.config), 'org'), body: t(getLabels(d.config), 'body'), person: t(getLabels(d.config), 'person'), persons: t(getLabels(d.config), 'persons'), mainAccount: t(getLabels(d.config), 'mainAccount') },
    current: _current,
    // v2.14.79 (1ו, ז6-A) — per-account cards + the grand total, from the server.
    accountsView: _accountsView,
    grandTotal: Math.round(((Number(_current.amountDue) || 0) + _accountsView.reduce((s, a) => s + (Number(a.owedNow) || 0), 0)) * 100) / 100,
    history: history.map(r => ({
      monthKey:   r.month,
      monthLabel: monthLabel(r.month),
      paid:       r.paid,
      review:     r.review === true,  // v2.14.56 — "⏳ בבירור" (see reconciliation)
      amount:     r.amount,
      date:       r.date,
      type:       r.type,
      typeLabel:  typeLabel(r.type),
      name:       r.name,
      payerName:  r.payerName || ''
    })),
    extraPaymentHistory: (() => {
      const result = {};
      for (const acc of (tenant.extraAccounts || [])) {
        const phKey = String(entry.tenantId) + '__acc__' + acc.id;
        const recs = ((d.paymentHistory || {})[phKey] || [])
          .map(r => Object.assign({}, r))       // v2.14.56 — copies: never mutate/sort the stored array
          .sort((a, b) => b.month.localeCompare(a.month)).slice(0, 12);
        // ⚠️ Same reconciliation as the main account (see comment above): the
        // per-account sentLog key is the source of truth for the current month.
        // An old bank import can write paid:true into the account's paymentHistory
        // without the matching sentLog entry — force the current-month record to
        // agree with sentLog so "שולם"/"ממתין" can never contradict each other.
        const accSentKey = phKey + '_' + currentMonthName;
        const accSentVal = String((d.sentLog || {})[accSentKey] || '');
        const accPaidBySentLog = accSentVal.startsWith('manual_paid') || accSentVal.startsWith('bank_import');
        for (const r of recs) {
          if (r.month === currentMonthKey) r.paid = accPaidBySentLog;
        }
        result[acc.id] = recs;
      }
      return result;
    })(),
    // v2.14.64 (0c) — the money of each extra account, CONSUMED from extraAccountSplit
    // (same numbers as the report, the WA reminder and the committee screens). The
    // portal page renders these verbatim; it no longer re-derives debt client-side.
    extraBalances: (() => {
      const out = {};
      for (const acc of (tenant.extraAccounts || [])) {
        const sp = extraAccountSplit(d, tenant, acc, currentMonthKey, currentMonthName);
        if (!sp) continue;
        out[acc.id] = { status: sp.status, owedNow: sp.owedNow, owedCurrent: sp.owedCurrent, owedPrior: sp.owedPrior,
          creditLeft: sp.creditLeft, creditApplied: sp.creditApplied, charge: sp.charge, paidNow: sp.paidNow };
      }
      return out;
    })(),
    // Authoritative current-month paid flag per extra account (from sentLog).
    // The frontend uses THIS — never the raw paymentHistory record — to decide
    // the current-month status badge for each account.
    extraCurrentStatus: (() => {
      const status = {};
      for (const acc of (tenant.extraAccounts || [])) {
        const accSentKey = String(entry.tenantId) + '__acc__' + acc.id + '_' + currentMonthName;
        const v = String((d.sentLog || {})[accSentKey] || '');
        status[acc.id] = (v.startsWith('manual_paid') || v.startsWith('bank_import')) ? 'paid' : 'unpaid';
      }
      return status;
    })(),
    // v2.14.104 — the newest bank file analyzed, manual OR agent (was: the agent receipt only)
    lastBankImport: (() => {
      try { const v = lastBankFileView(d); return v ? { timestamp: v.timestamp, month: v.month } : null; }
      catch (e) { return null; }
    })()
  });
});


// ====================================================================
// SECTION 19 — TICKETS (תיעוד תקלות)
// ====================================================================

// ── Tickets (תיעוד תקלות) ─────────────────────────────────────────

const TICKET_CATEGORIES = ['אינסטלטור','חשמל','מעלית','גנרטור','שערים/דלתות','ניקיון','נזילה','תאורה','אינטרנט/תקשורת','אחר'];
const TICKET_STATUSES   = ['פתוח','בטיפול','ממתין לחומרים','נקבע תור','נסגר','לא רלוונטי'];

/**
 * Path of a building's tickets file. @param {string} tenantDataId @returns {string} */
function ticketsFile(tenantDataId) {
  return path.join(DATA_DIR, tenantDataId + '_tickets.json');
}
/**
 * Read a building's maintenance tickets. Missing/corrupt yields [].
 * @param {string} tenantDataId @returns {object[]} */
function loadTickets(tenantDataId) {
  const f = ticketsFile(tenantDataId);
  return readStore(f, []);
}
/**
 * Persist a building's tickets (full replace).
 * @param {string} tenantDataId @param {object[]} tickets */
function saveTickets(tenantDataId, tickets) {
  writeStore(ticketsFile(tenantDataId), tickets);
}
/**
 * Next free numeric ticket id (max existing + 1, 1 when empty).
 * @param {object[]} tickets @returns {number} */
function nextTicketId(tickets) {
  const year = new Date().getFullYear();
  const existing = tickets
    .map(t => { const m = String(t.id||'').match(/^(\d{4})-(\d+)$/); return m ? parseInt(m[2]) : 0; })
    .filter(n => tickets.find(t => String(t.id||'').startsWith(year+'-')));
  const nums = tickets
    .map(t => { const m = String(t.id||'').match(/^\d{4}-(\d+)$/); return m && String(t.id).startsWith(year+'-') ? parseInt(m[1]) : 0; });
  const max = nums.length ? Math.max(...nums) : 0;
  return year + '-' + String(max + 1).padStart(3, '0');
}

const STATUS_MESSAGES = {
  'פתוח':               (t) => `קיבלנו את הדיווח שלך על ${t.category}. מספר טיקט: #${t.id}.\nנעדכן אותך בהתקדמות 🙏`,
  'בטיפול':             (t) => `הטיקט #${t.id} (${t.category}) נמצא בטיפול.${t.lastNote?' '+t.lastNote:''}`,
  'ממתין לחומרים':      (t) => `הטיקט #${t.id} (${t.category}) ממתין לחומרים/ספק.${t.lastNote?' '+t.lastNote:''}`,
  'נקבע תור':           (t) => `נקבע תור לטיפול בטיקט #${t.id} (${t.category}).${t.lastNote?' '+t.lastNote:''}`,
  'נסגר':               (t) => `הטיקט #${t.id} (${t.category}) נסגר. ✅${t.lastNote?' '+t.lastNote:''}\nאם הבעיה חזרה — פתח טיקט חדש.`,
  'לא רלוונטי':         (t) => `הטיקט #${t.id} (${t.category}) סומן כלא רלוונטי.${t.lastNote?' '+t.lastNote:''}`
};

// GET /api/tickets — list all tickets (ועד)
app.get('/api/tickets', authMiddleware, (req, res) => {
  let tickets = loadTickets(req.user.tenantId);
  // Clean tickets older than 12 months
  const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear() - 1);
  tickets = tickets.filter(t => new Date(t.createdAt) > cutoff);
  res.json({ ok: true, tickets, categories: TICKET_CATEGORIES, statuses: TICKET_STATUSES });
});

// POST /api/tickets — open new ticket (ועד)
app.post('/api/tickets', authMiddleware, (req, res) => {
  const { category, description, location, floor, entrance, priority, vendor, openedByVaad, tenantId: reportingTenantId } = req.body;
  if (!category || !description) return res.json({ ok: false, error: 'חסרים פרטים' });
  const tickets = loadTickets(req.user.tenantId);
  const d = loadTenantData(req.user.tenantId);
  const tenant = reportingTenantId ? d.tenants.find(t => String(t.id) === String(reportingTenantId)) : null;
  const ticket = {
    id:          nextTicketId(tickets),
    category:    category,
    description: description,
    location:    location || 'כללי', // 'דירה' | 'כללי'
    floor:       floor || '',
    entrance:    entrance || '',
    priority:    priority || 'רגיל', // 'דחוף' | 'רגיל'
    status:      'פתוח',
    vendor:      vendor || '',
    cost:        null,
    tenantId:    reportingTenantId || null,
    tenantName:  tenant ? tenant.name : (openedByVaad ? getLabels((d && d.config) || {}).body : ''),
    tenantPhone: tenant ? tenant.phone : '',
    openedByVaad: !!openedByVaad,
    createdAt:   new Date().toISOString(),
    updatedAt:   new Date().toISOString(),
    lastNote:    '',
    history:     [{ status: 'פתוח', note: '', ts: new Date().toISOString(), by: 'ועד' }]
  };
  tickets.unshift(ticket);
  saveTickets(req.user.tenantId, tickets);
  // Send WA to tenant if has phone
  if (ticket.tenantPhone) {
    const msg = STATUS_MESSAGES['פתוח'](ticket);
    sendWaMsg(req.user.tenantId, ticket.tenantPhone, msg).catch(() => {});
  }
  res.json({ ok: true, ticket });
});

// PATCH /api/tickets/:id — update status/note/cost (ועד)
app.patch('/api/tickets/:id', authMiddleware, async (req, res) => {
  const tickets = loadTickets(req.user.tenantId);
  const ticket  = tickets.find(t => t.id === req.params.id);
  if (!ticket) return res.status(404).json({ ok: false, error: 'טיקט לא נמצא' });
  const { status, note, cost, vendor, sendWa } = req.body;
  const oldStatus = ticket.status;
  if (status)  ticket.status   = status;
  if (note !== undefined) ticket.lastNote = note;
  if (cost  !== undefined) ticket.cost    = cost;
  if (vendor !== undefined) ticket.vendor = vendor;
  ticket.updatedAt = new Date().toISOString();
  ticket.history.push({ status: ticket.status, note: note || '', ts: new Date().toISOString(), by: 'ועד' });
  saveTickets(req.user.tenantId, tickets);
  // Send WA if requested or status changed
  if (ticket.tenantPhone && (sendWa || status !== oldStatus)) {
    const msgFn = STATUS_MESSAGES[ticket.status];
    if (msgFn) {
      try { await sendWaMsg(req.user.tenantId, ticket.tenantPhone, msgFn(ticket)); }
      catch(e) { console.error('[Tickets] WA send failed:', e.message); }
    }
  }
  res.json({ ok: true, ticket });
});

// DELETE /api/tickets/:id — delete ticket (ועד)
app.delete('/api/tickets/:id', authMiddleware, (req, res) => {
  let tickets = loadTickets(req.user.tenantId);
  tickets = tickets.filter(t => t.id !== req.params.id);
  saveTickets(req.user.tenantId, tickets);
  res.json({ ok: true });
});


// ====================================================================
// SECTION 20 — MEETINGS MODULE
// ====================================================================

// ════════════════════════════════════════════════════════════════════
// MEETINGS API — אסיפות דיירים
// ════════════════════════════════════════════════════════════════════

function meetingsFile(tenantId) {
  return path.join(DATA_DIR, tenantId + '_meetings.json');
}
/**
 * Read a building's meetings. Missing/corrupt yields [].
 * @param {string} tenantId @returns {object[]} */
function loadMeetings(tenantId) {
  const f = meetingsFile(tenantId);
  return readStore(f, []);
}
/**
 * Persist a building's meetings (full replace).
 * @param {string} tenantId @param {object[]} meetings */
function saveMeetings(tenantId, meetings) {
  writeStore(meetingsFile(tenantId), meetings);
}
/**
 * Next free numeric meeting id (max existing + 1, 1 when empty).
 * @param {object[]} meetings @returns {number} */
function nextMeetingId(meetings) {
  const nums = meetings.map(m => { const n = parseInt((m.id||'').replace('mtg_','')); return isNaN(n) ? 0 : n; });
  return 'mtg_' + String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4, '0');
}

// GET /api/meetings
app.get('/api/meetings', authMiddleware, (req, res) => {
  const meetings = loadMeetings(req.user.tenantId);
  res.json({ ok: true, meetings });
});

// POST /api/meetings — create
app.post('/api/meetings', authMiddleware, (req, res) => {
  const { date, type, attendees, protocol, decisions } = req.body;
  if (!date) return res.status(400).json({ ok: false, error: 'תאריך חובה' });
  const meetings = loadMeetings(req.user.tenantId);
  const meeting = {
    id: nextMeetingId(meetings),
    date,
    type: type || 'אסיפה כללית',
    attendees: attendees || [],
    protocol: protocol || '',
    decisions: (decisions || []).map((d, i) => ({
      id: i + 1,
      text: d.text || '',
      dueDate: d.dueDate || '',
      assignee: d.assignee || '',
      status: d.status || 'פתוח'
    })),
    createdAt: new Date().toISOString()
  };
  meetings.unshift(meeting);
  saveMeetings(req.user.tenantId, meetings);
  res.json({ ok: true, meeting });
});

// PUT /api/meetings/:id — update
app.put('/api/meetings/:id', authMiddleware, (req, res) => {
  const meetings = loadMeetings(req.user.tenantId);
  const idx = meetings.findIndex(m => m.id === req.params.id);
  if (idx === -1) return res.status(404).json({ ok: false, error: 'לא נמצא' });
  const { date, type, attendees, protocol, decisions } = req.body;
  meetings[idx] = {
    ...meetings[idx],
    date: date ?? meetings[idx].date,
    type: type ?? meetings[idx].type,
    attendees: attendees ?? meetings[idx].attendees,
    protocol: protocol ?? meetings[idx].protocol,
    decisions: decisions ? decisions.map((d, i) => ({
      id: d.id || i + 1,
      text: d.text || '',
      dueDate: d.dueDate || '',
      assignee: d.assignee || '',
      status: d.status || 'פתוח'
    })) : meetings[idx].decisions,
    updatedAt: new Date().toISOString()
  };
  saveMeetings(req.user.tenantId, meetings);
  res.json({ ok: true, meeting: meetings[idx] });
});

// PATCH /api/meetings/:id/decision/:decId — update single decision status
app.patch('/api/meetings/:id/decision/:decId', authMiddleware, (req, res) => {
  const meetings = loadMeetings(req.user.tenantId);
  const mtg = meetings.find(m => m.id === req.params.id);
  if (!mtg) return res.status(404).json({ ok: false, error: 'אסיפה לא נמצאה' });
  const dec = (mtg.decisions || []).find(d => String(d.id) === req.params.decId);
  if (!dec) return res.status(404).json({ ok: false, error: 'החלטה לא נמצאה' });
  if (req.body.status) dec.status = req.body.status;
  if (req.body.assignee !== undefined) dec.assignee = req.body.assignee;
  if (req.body.dueDate !== undefined) dec.dueDate = req.body.dueDate;
  saveMeetings(req.user.tenantId, meetings);
  res.json({ ok: true, decision: dec });
});

// DELETE /api/meetings/:id
app.delete('/api/meetings/:id', authMiddleware, (req, res) => {
  let meetings = loadMeetings(req.user.tenantId);
  meetings = meetings.filter(m => m.id !== req.params.id);
  saveMeetings(req.user.tenantId, meetings);
  res.json({ ok: true });
});

/**
 * Meeting summary text. With a link = the personal message (the link confirms reading
 * for ONE member). Without = the group version: no personal link in it.
 * @param {object} mtg
 * @param {string|null} portalLink
 * @param {object} [L] getLabels(config) — who meets (persons) and who signs (body)
 */
function meetingSummaryText(mtg, portalLink, L) {
  L = L || { persons: 'דיירים', body: 'ועד הבית' };
  const decisionsText = (mtg.decisions || []).map((dec, i) =>
    `${i+1}. ${dec.text}${dec.dueDate ? ' (יעד: '+dec.dueDate+')' : ''}${dec.assignee ? ' — '+dec.assignee : ''}`
  ).join('\n');
  return `📋 סיכום אסיפת ${L.persons}\n` +
    `תאריך: ${mtg.date}\n` +
    `סוג: ${mtg.type}\n\n` +
    (mtg.protocol ? `📝 פרוטוקול:\n${mtg.protocol}\n\n` : '') +
    (decisionsText ? `✅ החלטות:\n${decisionsText}\n\n` : '') +
    (portalLink ? `🔗 לאישור קריאה:\n${portalLink}\n\n` : `🔗 לאישור קריאה: דרך הקישור האישי שלכם לפורטל ה${L.persons}\n\n`) +
    `בברכה, ${L.body}`;
}

// v2.14.118 — the summary to ONE saved group. Does NOT set summarySentAt: that starts the
// personal "טרם אישרת" reminder after 5 days, and here nobody got a personal link.
app.post('/api/meetings/:id/send-group', authMiddleware, async (req, res) => {
  const tid = req.user.tenantId;
  const mtg = loadMeetings(tid).find(m => m.id === req.params.id);
  if (!mtg) return res.status(404).json({ ok: false, error: 'אסיפה לא נמצאה' });
  const group = (loadTenantData(tid).waGroups || []).find(g => g.id === (req.body && req.body.groupId));
  if (!group) return res.json({ ok: false, error: 'הקבוצה לא מוגדרת לבניין — בחרו אותה בהגדרות › חיבור ווטסאפ' });
  try { await sendWaGroupMsg(tid, group, meetingSummaryText(mtg, null, getLabels(loadTenantData(tid).config || {}))); }
  catch (e) { return res.json({ ok: false, error: e.message }); }
  res.json({ ok: true });
});

// POST /api/meetings/:id/send-summary — שליחה ידנית לדיירים
app.post('/api/meetings/:id/send-summary', authMiddleware, async (req, res) => {
  const { channel } = req.body; // 'whatsapp' | 'email' | 'both'
  const meetings = loadMeetings(req.user.tenantId);
  const mtg = meetings.find(m => m.id === req.params.id);
  if (!mtg) return res.status(404).json({ ok: false, error: 'אסיפה לא נמצאה' });
  const d = loadTenantData(req.user.tenantId);
  const tenants = (d.tenants || []).filter(t => t.active !== false);
  const appUrl = process.env.APP_URL || 'https://vaadpro.org';

  // טען tokens קיימים לכל הדיירים
  const allTokens = loadPortalTokens();
  const now = Date.now();

  // בנה מפה: tenantId → token
  const tokenMap = {};
  Object.entries(allTokens).forEach(([tok, entry]) => {
    if (entry.tenantDataId === req.user.tenantId && entry.expires > now) {
      tokenMap[entry.tenantId] = tok;
    }
  });

  const results = { whatsapp: 0, email: 0, errors: [] };

  for (const tenant of tenants) {
    try {
      // מצא/צור token לדייר זה
      let tok = tokenMap[String(tenant.id)];
      if (!tok) {
        // אין token קיים — צור חדש
        tok = require('uuid').v4().replace(/-/g,'').substring(0,20);
        allTokens[tok] = {
          tenantDataId: req.user.tenantId,
          tenantId:     String(tenant.id),
          tenantName:   tenant.name || String(tenant.id),
          createdAt:    now,
          expires:      now + 365 * 24 * 60 * 60 * 1000
        };
        tokenMap[String(tenant.id)] = tok;
      }

      const portalLink = `${appUrl}/tenant-portal.html?token=${tok}`;

      const summary = meetingSummaryText(mtg, portalLink, getLabels(d.config || {}));

      if ((channel === 'whatsapp' || channel === 'both') && tenant.phone) {
        await sendWaMsg(req.user.tenantId, tenant.phone, summary);
        results.whatsapp++;
      }
      if ((channel === 'email' || channel === 'both') && tenant.email) {
        await sendBuildingMail(
          req.user.tenantId, tenant.email,
          `סיכום אסיפת ${getLabels(d.config || {}).persons} — ${mtg.date}`,
          escHtmlSrv(summary).replace(/\n/g, '<br>').replace(portalLink, `<a href="${portalLink}">${portalLink}</a>`)
        );
        results.email++;
      }
    } catch(e) { results.errors.push(e.message); }
  }

  // שמור tokens חדשים שנוצרו
  savePortalTokens(allTokens);

  res.json({ ok: true, results });
  // שמור תאריך שליחת הסיכום (לצורך תזכורת אישור אחרי 5 ימים)
  mtg.summarySentAt = new Date().toISOString();
  saveMeetings(req.user.tenantId, meetings);
});

// ── סוף MEETINGS API ──────────────────────────────────────────────


// ── Start ────────────────────────────────────────────────────────

// ====================================================================
// SECTION 21 — BANK IMPORT (BankSync Agent target)
// API-key-authenticated ingest from the otsar-agent scraper, plus the
// server-side row analysis and payment→debt application.
// ⚠️ A write path into sentLog — same care as /api/data.
// ====================================================================

// ════════════════════════════════════════════════════════════════════
// BANK SYNC API
// ════════════════════════════════════════════════════════════════════

// ── Multer — memory storage ────────────────────────────────────────
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ── API key auth middleware ────────────────────────────────────────
function bankSyncAuth(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) return res.status(401).json({ ok: false, error: 'Missing x-api-key header' });
  const users = loadUsers();
  const user  = users.find(u => {
    const d = loadTenantData(u.tenantId || u.id);
    return d.config && d.config.bankSyncApiKey === apiKey;
  });
  if (!user) return res.status(401).json({ ok: false, error: 'Invalid API key' });
  req.user = { tenantId: user.tenantId || user.id };
  next();
}

// ── applyPaymentToDebt ─────────────────────────────────────────────
// Applies a payment amount against a tenant's openingDebt first,
// then returns how much (if any) remains as credit for the current month.
// Mutates tenant.openingDebt in-place. Returns { debtReduced, creditForMonth }.
// ⚠️ NO LIVE CALLERS as of Fix #0 (v2.13.15). It was previously called from the
// Agent import path (analyzeBankRowsServer); that call was removed so accrual lives
// ONLY in closeMonthUnpaid. Kept intentionally — the "payment applies to prior debt
// first" logic is needed by the Stage 3/4 partial-payment work. Do NOT re-wire it into
// any import path without re-opening the Agent/manual-divergence question.
function applyPaymentToDebt(tenant, amount) {
  const debt = Math.max(0, parseFloat(tenant.openingDebt) || 0);
  if (debt === 0) return { debtReduced: 0, creditForMonth: amount };
  if (amount >= debt) {
    tenant.openingDebt = 0;
    return { debtReduced: debt, creditForMonth: amount - debt };
  }
  tenant.openingDebt = Math.round((debt - amount) * 100) / 100;
  return { debtReduced: amount, creditForMonth: 0 };
}

// ── bankRowFingerprint — stable identity of a single bank transaction ──
// A bank file has no unique transaction id, so a transaction is identified by
// date + amount + name/description (Tal's decision). This is used for TWO kinds
// of deduplication, and BOTH apply equally to the main account and to extra
// (collection) accounts — the locked "whatever is true for the main account is
// true for extra accounts" rule:
//   • in-file dedup   — two identical rows in ONE file are counted once (with a
//     warning surfaced, since a genuine same-day double-payment is possible).
//   • cross-import dedup — a fingerprint already imported this run is skipped, so
//     re-importing the same file (or overlapping month files) never double-counts.
// Normalisation: trim, lowercase, collapse internal whitespace, strip a trailing
// ".0"/",00" style decimal on the amount so "217" and "217.00" match. Returns a
// short stable string. Date is used as-is (the file's own date text) — we do NOT
// parse it, so two rows only collide when the file itself repeats the same date
// string, which is exactly the duplicate case we want to catch.
// v2.14.28 (A): OPTIONAL 4th component `ref` — the bank אסמכתא (reference no.).
// The reference number is the one field a bank guarantees is UNIQUE per
// transaction. Without it, two GENUINE same-day payments of the same amount by
// the same payer (e.g. שחם חנה paying twice on 19/8, אסמכתא 589592 vs 589593)
// collapse to one fingerprint and the second is silently swallowed as a
// duplicate. When a ref is present we append it, so those two rows get DISTINCT
// fingerprints and both are counted. When it is ABSENT (''/-1 mapping, or a
// file with no reference column) the fingerprint is byte-identical to the old
// 3-part key — so every existing file, test, and stored fingerprint is
// unaffected. Cross-import dedup still holds: re-importing the SAME file carries
// the SAME ref, so the fingerprint matches and the row is skipped.
function bankRowFingerprint(dateVal, amount, nameOrDesc, ref) {
  const d = String(dateVal || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const a = String(Math.round((parseFloat(amount) || 0) * 100) / 100);
  const n = String(nameOrDesc || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const r = String(ref == null ? '' : ref).trim().toLowerCase().replace(/\s+/g, ' ');
  return r ? (d + '|' + a + '|' + n + '|' + r) : (d + '|' + a + '|' + n);
}

// ── v2.14.66 — cross-import dedup in BOTH directions (incident 2026-10-01) ──
// v2.14.29 covered "incoming row WITH a ref vs. a stored key WITHOUT one" (fpLegacy).
// The reverse was missing: September was imported with the אסמכתא column
// ("46290|230|שר שלום לילך ואו|640988"), and on 1.10 the BankSync file arrived
// WITHOUT refs ("46290|230|שר שלום לילך ואו") → not recognised → the v2.14.58
// accumulate path added it on top → every payer's September doubled (תומר 460,
// תמי 920) and showed as fake credit. Rule: an incoming row that has NO ref is a
// duplicate of a stored key whose first three parts (date|amount|name) match.
// An incoming row WITH a ref keeps the old behaviour: a different ref is a different
// transaction (the שחם חנה same-day double payment, v2.14.28) and is NOT skipped.
function bankFpPrefixes(fps) {
  const out = new Set();
  for (const f of (fps || [])) {
    const parts = String(f).split('|');
    if (parts.length >= 4) out.add(parts.slice(0, -1).join('|'));
  }
  return out;
}
function bankFpAlreadySeen(seen, prefixes, fp, fpLegacy) {
  if (seen.has(fp) || seen.has(fpLegacy)) return true;
  return fp === fpLegacy && !!prefixes && prefixes.has(fpLegacy);   // incoming has no ref
}

// ── bankRowMonthKey (v2.14.4, #3 multi-month split) ────────────────
// Parse a bank-file date cell to a 'YYYY-MM' key. Mirrors the client parseDate()
// in app.html EXACTLY (Excel serial, DD/MM/YYYY, DD.MM.YYYY, YYYY-MM-DD, then a
// permissive fallback) so the manual and Agent paths group rows into the same
// months. Returns null when the cell has no parseable date — the caller then
// falls the row back to the chosen import month (safe, = pre-split behaviour).
function bankRowMonthKey(dateVal) {
  if (dateVal === '' || dateVal === null || dateVal === undefined) return null;
  const s = String(dateVal).trim();
  let d = null;
  const n = parseFloat(s);
  if (!isNaN(n) && n > 40000 && n < 60000) {
    const dd = new Date((n - 25569) * 86400 * 1000);
    if (!isNaN(dd.getTime())) d = dd;
  }
  if (!d && /^\d{1,2}\/\d{1,2}\/\d{4}$/.test(s))   { const p = s.split('/'); d = new Date(p[2], p[1]-1, p[0]); }
  if (!d && /^\d{1,2}\.\d{1,2}\.\d{4}/.test(s))    { const p = s.split('.'); d = new Date(p[2], p[1]-1, p[0]); }
  // v2.14.127 — DD/MM/YY, DD.MM.YY (was read the American way: 01/02/27 → January, or not at all)
  const yy = d ? null : /^(\d{1,2})[\/.](\d{1,2})[\/.](\d{2})$/.exec(s);
  if (yy && +yy[1] >= 1 && +yy[1] <= 31 && +yy[2] >= 1 && +yy[2] <= 12) d = new Date(2000 + (+yy[3]), +yy[2] - 1, +yy[1]);
  if (!d && /^\d{4}-\d{2}-\d{2}/.test(s))          { d = new Date(s); }
  // ⚠️ Guard (mirrors client parseDate): a bare number that isn't an Excel serial
  // is an אסמכתא / סכום / קוד בנק, NOT a date. `new Date("6819")` = year 6819 →
  // January. Never fall through to Date() for numeric strings.
  if (!d && /^[\d.]+$/.test(s)) return null;
  if (!d) { const dd = new Date(dateVal); if (!isNaN(dd.getTime())) d = dd; }
  if (!d || isNaN(d.getTime())) return null;
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
}

// ══ splitOverpayAcrossMonths (v2.14.38) — see scripts/lib-split-overpay.js ══
// ⚠️ DUPLICATED VERBATIM in public/app.html and unit-tested in
// scripts/test-split-overpay.js. Keep all copies identical.
const SPLIT_MONTHS_HE = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];

// mk "YYYY-MM" → previous month key. "2026-01" → "2025-12".
function prevMonthKey(mk) {
  const p = String(mk).split('-');
  let y = parseInt(p[0]), m = parseInt(p[1]);
  m -= 1;
  if (m < 1) { m = 12; y -= 1; }
  return y + '-' + String(m).padStart(2, '0');
}

// Extract DISTINCT Hebrew month keys named in a free-text note, resolved against
// refYear. Word-bounded so "מאיה" doesn't match "מאי". Returns YYYY-MM strings in
// the order the months appear on the calendar (not the order typed). Empty if none.
// v2.14.127 — refMon = the month the money arrived in. A named month more than half a year AHEAD
// of it is last year's ("דצמבר ינואר" paid in January 2027 = 2026-12 + 2027-01; before, half the
// payment went to December 2027 and the member stayed in debt). No refMon → refYear, as before.
function monthsNamedInNote(note, refYear, refMon) {
  if (!note) return [];
  const s = String(note);
  const found = new Set();
  for (let i = 0; i < SPLIT_MONTHS_HE.length; i++) {
    const name = SPLIT_MONTHS_HE[i];
    const re = new RegExp('(?:^|[\\s,/(\\-])' + name + '(?=[\\s,/)\\-]|$)');
    if (re.test(s)) found.add((refYear - (refMon && i + 1 - refMon > 6 ? 1 : 0)) + '-' + String(i + 1).padStart(2, '0'));
  }
  return Array.from(found).sort();
}

/**
 * Expand overpaying single-month buckets into per-month buckets.
 *
 * @param {Map} buckets  monthKey → { sum, payerName, count }  (from groupMatchesByMonth; MUTATED & returned)
 * @param {object} opts
 *   @param {(mk:string)=>number}  chargeForMonth  per-month charge (tariff-aware); >0
 *   @param {(mk:string)=>boolean} isPaid          true if that month already has a paid/bank_import sentLog
 *   @param {string}  [note]      the row's note text (for strategy A)
 *   @param {number}  [refYear]   year to resolve note month-names against (default: year of the bucket)
 *   @param {number}  [maxBack]   safety cap on how many months back to fill (default 12)
 * @returns {{buckets:Map, split:boolean, months:string[]}} split=true if any expansion happened
 */
function splitOverpayAcrossMonths(buckets, opts) {
  opts = opts || {};
  const chargeForMonth = typeof opts.chargeForMonth === 'function' ? opts.chargeForMonth : () => 0;
  const isPaid = typeof opts.isPaid === 'function' ? opts.isPaid : () => false;
  const isClosed = typeof opts.isClosed === 'function' ? opts.isClosed : () => false;
  const maxBack = opts.maxBack != null ? opts.maxBack : 12;
  const note = opts.note || '';

  // GUARDRAIL 3 (v2.14.39): "blocked" = a month the split may NOT silently place
  // money on — already paid OR already closed (debt accrued to disk at close).
  const isBlocked = (mk) => isPaid(mk) || isClosed(mk);

  // Only ever act on a SINGLE-bucket, SINGLE-row payment. A file that already has
  // multiple dated months (real multi-row) is left exactly as groupMatchesByMonth
  // produced it — that path already works. count>1 means several rows summed into
  // one month (e.g. two same-day transfers) — also left alone (ambiguous; not our
  // case). This keeps the common path byte-identical.
  if (!buckets || buckets.size !== 1) return { buckets, split: false, months: [] };
  const onlyMk = buckets.keys().next().value;
  const b = buckets.get(onlyMk);
  if (!b || b.count !== 1) return { buckets, split: false, months: [] };

  const charge = chargeForMonth(onlyMk);
  if (!(charge > 0)) return { buckets, split: false, months: [] };

  // Clean integer multiple ≥2? (tolerate 1-agora rounding)
  const ratio = b.sum / charge;
  const mult = Math.round(ratio);
  if (mult < 2 || Math.abs(b.sum - mult * charge) > 0.011) {
    return { buckets, split: false, months: [] };
  }

  // ── Strategy A: note names exactly `mult` months ──────────────────────
  const refYear = opts.refYear != null ? opts.refYear : parseInt(String(onlyMk).split('-')[0]);
  const named = monthsNamedInNote(note, refYear, Number(String(onlyMk).split('-')[1]));
  let targetMonths = null;
  if (named.length === mult) {
    // Use the named months verbatim (they may include the row's own month). Only
    // accept if none of them is already paid EXCEPT the row's own month (which is
    // the bucket we're replacing). If a *different* named month is already paid,
    // decline strategy A and fall through to backward-fill (safer).
    // GUARDRAIL 3: a closed named month blocks strategy A exactly like a paid one.
    const conflict = named.some(mk => mk !== onlyMk && isBlocked(mk));
    if (!conflict) targetMonths = named.slice();
  }

  // ── Strategy B: backward-fill unpaid prior months, oldest→newest ──────
  if (!targetMonths) {
    // Collect the row's own month plus as many UNPAID prior months as needed to
    // absorb `mult` charges. Walk backward from the month BEFORE onlyMk, skipping
    // paid months, until we've gathered (mult-1) unpaid priors (the row's own
    // month is always target #1). Whatever we can't place stays as credit on
    // onlyMk (handled below by the leftover).
    // GUARDRAIL 3: closed month = WALL (stop; never reach past it — the payment is
    // for the month just missed, not an older one), paid month = GAP (skip, walk on).
    const priors = [];
    let cur = prevMonthKey(onlyMk);
    let steps = 0;
    while (priors.length < mult - 1 && steps < maxBack) {
      if (isClosed(cur)) break;
      if (!isPaid(cur)) priors.push(cur);
      cur = prevMonthKey(cur);
      steps++;
    }
    priors.reverse(); // oldest → newest
    targetMonths = priors.concat([onlyMk]); // own month last
  }

  // Nothing to do if the split collapses back to the single original month.
  if (targetMonths.length <= 1 && targetMonths[0] === onlyMk) {
    // But there may still be leftover credit (mult>1 yet no unpaid priors found).
    // Leave the whole sum on onlyMk exactly as-is → it reads as a legitimate
    // advance-payment credit. This is the "conservative, don't push forward" case.
    return { buckets, split: false, months: [] };
  }

  // Build the new bucket set. Each target month gets exactly one charge; the
  // ORIGINAL month absorbs any leftover (advance credit) so the money always
  // balances to b.sum to the agora.
  const newBuckets = new Map();
  let placed = 0;
  for (const mk of targetMonths) {
    const c = chargeForMonth(mk) || charge;
    newBuckets.set(mk, { sum: Math.round(c * 100) / 100, payerName: b.payerName, count: 1 });
    placed = Math.round((placed + c) * 100) / 100;
  }
  const leftover = Math.round((b.sum - placed) * 100) / 100;
  if (Math.abs(leftover) > 0.011) {
    // Remainder → credit on the original month (advance). Add on top of its charge.
    const ob = newBuckets.get(onlyMk);
    ob.sum = Math.round((ob.sum + leftover) * 100) / 100;
  }

  return { buckets: newBuckets, split: true, months: targetMonths.slice() };
}

// ── groupMatchesByMonth (v2.14.4, #3 multi-month split) ────────────
// Given a tenant's matched rows (each `{amount, date, ...}`), bucket them by the
// month parsed from `date`. Rows with no parseable date fall into `fallbackMk`
// (the chosen import month). Returns a Map monthKey→{sum, payerName, count} plus
// `distinctMonths` (how many DISTINCT dated months appeared, for the split
// confirm/warning). When every row lands in ONE month the result is a single
// bucket → the write below is byte-identical to the old single-key behaviour.
function groupMatchesByMonth(matches, fallbackMk) {
  const buckets = new Map(); // monthKey -> { sum, payerName, count }
  const datedMonths = new Set();
  for (const m of matches) {
    const parsed = bankRowMonthKey(m.date != null ? m.date : m.dateVal);
    if (parsed) datedMonths.add(parsed);
    const mk = parsed || fallbackMk;
    let b = buckets.get(mk);
    if (!b) { b = { sum: 0, payerName: m.payerName || '', count: 0 }; buckets.set(mk, b); }
    b.sum = Math.round((b.sum + m.amount) * 100) / 100;
    b.count += 1;
    if (!b.payerName && m.payerName) b.payerName = m.payerName;
  }
  return { buckets, distinctMonths: datedMonths.size };
}

// ── v2.14.41 tiered bank-row matcher (A) ───────────────────────────────────
// ⚠️ DUPLICATED VERBATIM from scripts/lib-match-score.js and public/app.html.
// Bodies of kwMatchCount/scoreTenantRowMatch/compareScore/resolveRowCandidates
// must stay md5-identical across all three (same rule as splitOverpayAcrossMonths).
// See the lib for the full rationale. Score each (row,tenant) into a QUALITY TIER
// (apt 4 > name 3 > keyword-COUNT 2 > phone 1); a row with ≥2 candidates tied at
// the top is AMBIGUOUS. The AGENT never guesses an ambiguous row — it queues it.
function kwMatchCount(kws, rt) {
  if (!kws || !kws.length) return 0;
  var n = 0;
  for (var i = 0; i < kws.length; i++) {
    var k = kws[i];
    if (!k || k.length < 2) continue;
    var esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(?:^|[\\s,/(-])' + esc + '(?=[\\s,/)-]|$)').test(rt)) n++;
  }
  return n;
}
function scoreTenantRowMatch(fields, rt, rtDigits, noteApts, aptBlocked) {
  var kw = fields.kw || [];
  var ps = fields.ps || '';
  var nameParts = fields.nameParts || [];
  var aptNum = fields.aptNum || '';
  var kwCount = kwMatchCount(kw, rt);
  var phoneHit = !!(ps && rtDigits.indexOf(ps) >= 0);
  var uniqParts = nameParts.filter(function (p, i) { return nameParts.indexOf(p) === i; });
  var nameHit = uniqParts.length >= 2 && uniqParts.every(function (p) { return rt.indexOf(p) >= 0; });
  var nameBasisMatch = (kwCount > 0) || phoneHit || nameHit;
  if (aptNum && noteApts.indexOf(aptNum) >= 0 && nameBasisMatch) {
    return { tier: 4, kwCount: kwCount, matchType: 'apt' };
  }
  if (aptBlocked) return null;
  if (nameHit)      return { tier: 3, kwCount: kwCount, matchType: 'name' };
  if (kwCount > 0)  return { tier: 2, kwCount: kwCount, matchType: 'keyword' };
  if (phoneHit)     return { tier: 1, kwCount: kwCount, matchType: 'phone' };
  return null;
}
function compareScore(a, b) {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tier === 2 && b.tier === 2) return a.kwCount - b.kwCount;
  return 0;
}
function resolveRowCandidates(candidates) {
  if (!candidates || !candidates.length) return { winner: null, ambiguous: false, top: [] };
  var best = candidates[0];
  for (var i = 1; i < candidates.length; i++) {
    if (compareScore(candidates[i].score, best.score) > 0) best = candidates[i];
  }
  var top = candidates.filter(function (c) { return compareScore(c.score, best.score) === 0; });
  if (top.length === 1) return { winner: top[0].id, ambiguous: false, top: top };
  return { winner: null, ambiguous: true, top: top };
}

// ── analyzeBankRows (server-side port of client logic) ─────────────
// `importedFingerprints` (optional Set) carries fingerprints already imported in
// PRIOR runs; matched rows whose fingerprint is in it are skipped (cross-import
// dedup). The function ADDS the fingerprints it consumes to that same Set, and
// also returns `newFingerprints` (the ones consumed this run) so the caller can
// persist them. In-file duplicates (same fingerprint twice in THIS file) are
// counted once and reported in `duplicateWarnings`.
//
// v2.14.4 (#3): a matched tenant's rows are now grouped by each row's OWN month
// (from its date) via groupMatchesByMonth, and one sentLog key is written PER
// month — so a multi-month file records each payment in its month instead of
// summing them all into the chosen month (which read as a phantom overpayment
// credit). Single-month files are unchanged. `em`/`monthKey` remain the FALLBACK
// month for rows with no parseable date, and the reported `month` for the UI.
function analyzeBankRowsServer(rows, mapping, tenants, sentLog, monthKey, config, importedFingerprints, paymentHistory, defaultTariffs, closedMonths, closedMonthsExtra, accountTemplates) {
  const _amtCtx = { accountTemplates: Array.isArray(accountTemplates) ? accountTemplates : [] };   // v2.14.76 (1ג)
  // GUARDRAIL 3 (v2.14.39): the agent import path is UNATTENDED — it never does the
  // closed-month reverse-accrual (that requires human approval in the UI). It only
  // needs to NOT silently write onto a closed month. We pass isClosed into the split
  // so a closed month acts as a wall; any late closed-month payment stays as credit
  // and is surfaced to the operator via `closedMonthHits` for manual resolution.
  const _closedMain  = Array.isArray(closedMonths)      ? new Set(closedMonths)      : new Set();
  const _closedExtra = Array.isArray(closedMonthsExtra) ? new Set(closedMonthsExtra) : new Set();
  // v2.14.72: the split wall — every month <= it is already inside openingDebt
  // (see splitWallMonthKey). Main and extra each use their OWN close marker.
  const _wallMain  = splitWallMonthKey(closedMonths, config);
  const _wallExtra = splitWallMonthKey(closedMonthsExtra, config);
  const closedMonthHits = [];
  const iName   = parseInt(mapping.colName   ?? -1);
  const iAmount = parseInt(mapping.colAmount ?? -1);
  const iDate   = parseInt(mapping.colDate   ?? -1);
  const iNote   = parseInt(mapping.colNote   ?? -1);
  const iRef    = parseInt(mapping.colRef    ?? -1); // v2.14.28: bank אסמכתא column (optional)
  const ta      = mapping.bankAmount ? parseFloat(mapping.bankAmount) : null;
  const tol     = parseFloat(mapping.bankTolerance ?? 5);
  const filterByAmount = ta !== null && !isNaN(ta) && ta > 0;
  const min = filterByAmount ? ta - tol : -Infinity;
  const max = filterByAmount ? ta + tol :  Infinity;

  const dataRows = rows.slice(1);
  const mr = [];

  dataRows.forEach((row, rowIdx) => {
    let matchAmount = null;
    if (iAmount >= 0) {
      const cell = row[iAmount];
      if (cell !== null && cell !== '' && cell !== undefined) {
        const n = parseFloat(String(cell).replace(/[,\s₪]/g, ''));
        if (!isNaN(n) && n > 0) {
          if (filterByAmount) { if (n >= min && n <= max) matchAmount = n; }
          else matchAmount = n;
        }
      }
    } else {
      row.forEach(cell => {
        if (matchAmount !== null || (!cell && cell !== 0)) return;
        const n = parseFloat(String(cell).replace(/[,\s₪]/g, ''));
        if (isNaN(n) || n <= 0 || n < 10 || n > 500000) return;
        if (n >= 1900 && n <= 2100) return;
        if (Number.isInteger(n) && n <= 31) return;
        if (filterByAmount) { if (n >= min && n <= max) matchAmount = n; }
        else matchAmount = n;
      });
    }
    if (matchAmount !== null) {
      mr.push({
        row, amount: matchAmount, rowIdx,
        nameVal: iName >= 0 ? String(row[iName] || '') : row.join(' '),
        dateVal: iDate >= 0 ? String(row[iDate] || '') : '',
        noteVal: iNote >= 0 ? String(row[iNote] || '') : '',
        refVal:  iRef  >= 0 ? String(row[iRef]  || '') : '', // v2.14.28
      });
    }
  });

  const MONTHS_HE = ['ינואר','פברואר','מרץ','אפריל','מאי','יוני','יולי','אוגוסט','ספטמבר','אוקטובר','נובמבר','דצמבר'];
  // fallbackMk = the chosen import month as YYYY-MM (used for rows with no
  // parseable date). em = its Hebrew name (also the reported `month` for the UI).
  const fallbackMk = monthKey || getMonthKey(config);
  const em = MONTHS_HE[parseInt(fallbackMk.split('-')[1]) - 1];
  const defaultTariffs0 = defaultTariffs || null;
  // Hebrew month name for any YYYY-MM key produced by the per-row grouping.
  const hebOfMk = (mk) => MONTHS_HE[parseInt(String(mk).split('-')[1]) - 1];

  /**
   * Whitespace/punctuation-bounded keyword match used by bank-row analysis to
   * map a transaction description to a tenant. Word-bounded on purpose so a
   * short name can't match inside a longer word; keywords under 2 chars are
   * ignored as too ambiguous. Regex metacharacters in keywords are escaped.
   * @param {string[]} kws - candidate keywords
   * @param {string} rt    - the raw transaction text
   * @returns {boolean}
   */
  function kwMatches(kws, rt) {
    return kws.some(k => {
      if (!k || k.length < 2) return false;
      const esc = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp('(?:^|[\\s,/(-])' + esc + '(?=[\\s,/)-]|$)').test(rt);
    });
  }

  // ── apt-note→apartment extraction (v2.14.23) ──────────────────────
  // Pull candidate apartment numbers (1–3 standalone digits) out of a bank
  // note. RTL-safe: does NOT require the digit to sit next to the word "דירה"
  // (Otsar writes "6 וועד בית דירה" — 6 at the start, דירה at the end). Only
  // returns numbers when the note actually mentions דירה/דירת (requireDira),
  // which for free filters out reference numbers (534684 → 6 digits) and years
  // (2026 → 4 digits) and stray counts ("תשלום 3 חודשים" has no "דירה").
  // Returns an array of numeric STRINGS (e.g. ["6"]). Empty if no apt hint.
  // ⚠️ DUPLICATED verbatim in app.html analyzeBankRows (no shared client/server
  // module in this repo — same pattern as kwMatches/bankRowFingerprint). Keep
  // the two copies in sync; a change here must be mirrored there.
  function extractAptNumbersFromNote(note) {
    if (!note) return [];
    const s = String(note);
    if (!/דיר[הת]/.test(s)) return [];               // requireDira=true (locked 4.1)
    const nums = s.match(/(?:^|[^\d])(\d{1,3})(?![\d])/g); // 1–3 standalone digits
    if (!nums) return [];
    return nums.map(x => x.replace(/\D/g, '')).filter(Boolean);
  }

  const matched = [], unmatched = [];
  const newSentLog = Object.assign({}, sentLog);
  const newPaymentHistory = {}; // extra accounts payment history additions
  // Deep-clone tenants so we can mutate openingDebt safely
  const updatedTenants = tenants.map(t => Object.assign({}, t));

  // ── Dedup state (main + extra accounts share it) ──────────────────
  // alreadyImported = fingerprints seen in PRIOR imports (cross-import dedup).
  // consumedFingerprints = fingerprints this run actually attributed to a row, so
  // (a) a duplicate row inside THIS file is not counted twice, and (b) the caller
  // can persist them to block a future re-import. duplicateWarnings surfaces any
  // in-file duplicate so a genuine same-day double-payment is never dropped silently.
  // Duck-typed, not `instanceof Set` — a Set built in another realm (e.g. the test
  // sandbox, or any future caller) fails instanceof but still works. Accept anything
  // with .has/.add; otherwise seed from an array; otherwise empty.
  const alreadyImported =
    (importedFingerprints && typeof importedFingerprints.has === 'function' && typeof importedFingerprints.add === 'function')
      ? importedFingerprints
      : new Set(Array.isArray(importedFingerprints) ? importedFingerprints : []);
  // v2.14.66: 3-part prefixes of PRIOR 4-part keys (computed once, prior runs only).
  const alreadyImportedPrefixes = bankFpPrefixes(alreadyImported);
  const consumedFingerprints = new Set();
  const newFingerprints = [];
  const duplicateWarnings = [];
  // v2.14.20 (agent-path display-only): rows skipped because an IDENTICAL transaction
  // (date+amount+name) was already imported in a PRIOR run. Previously silent on this
  // path — which made a re-imported file report "0 matched, N unmatched" and look
  // broken (the confusing zero Tal hit on 2026-08-01). Now counted and returned so the
  // banner/agent can say "0 new, N already imported" instead. Mirrors the manual path's
  // v2.14.16 `alreadyImportedSkips`. No money math — a skipped row was already recorded
  // in its original import; this only reclassifies it out of "unmatched" for reporting.
  const alreadyImportedSkips = [];

  // v2.14.23: apartment numbers actually assigned to tenants in THIS building.
  // The note-guard uses it so a note only blocks the weaker keyword/phone/name
  // checks when it names an apartment that belongs to a DIFFERENT tenant (real
  // ambiguity). A note naming an apartment nobody owns — e.g. the payer typed
  // the wrong number — must NOT suppress a tenant's own keyword/name match.
  const aptNumbersInBuilding = new Set(
    updatedTenants
      .map(t => (t.aptNumber != null ? String(t.aptNumber).replace(/\D/g, '') : ''))
      .filter(Boolean)
  );

  // ── v2.14.41 (A) ROW-CENTRIC PRE-PASS (agent path) ────────────────────────
  // Mirrors the manual analyzeBankRows pre-pass. Scores every tenant per row with
  // the shared tiered engine and resolves a single winner or flags AMBIGUOUS.
  // The tenant loop below only lets the WINNER claim a row. Ambiguous rows are
  // collected into ambiguousMatchHits and returned; the AGENT NEVER guesses them
  // — /api/import-bank queues them for manual resolution in the UI. Clean rows
  // import exactly as before.
  const _tenantFields = updatedTenants.map(t => ({
    id: t.id, tenant: t,
    kw: t.keywords ? t.keywords.split(',').map(k => k.trim().toLowerCase()).filter(Boolean) : [],
    ps: (t.phone || '').replace(/\D/g, '').slice(-7),
    nameParts: (t.name || '').trim().toLowerCase().split(/\s+/).filter(p => p.length > 1),
    aptNum: t.aptNumber != null ? String(t.aptNumber).replace(/\D/g, '') : ''
  }));
  const _rowVerdict = {};
  mr.forEach(m => {
    const rt = (m.nameVal || m.row.join(' ')).toLowerCase();
    const rtDigits = m.row.join(' ').toLowerCase().replace(/\D/g, '');
    const noteApts = extractAptNumbersFromNote(m.noteVal);
    const cands = [];
    _tenantFields.forEach(tf => {
      const aptBlocked = noteApts.some(n =>
        n !== tf.aptNum && _tenantFields.some(o => {
          if (o.id === tf.id || o.aptNum !== n) return false;
          return kwMatchCount(o.kw, rt) > 0 ||
                 (o.ps && rtDigits.indexOf(o.ps) >= 0) ||
                 (o.nameParts.length >= 2 && o.nameParts.every(p => rt.indexOf(p) >= 0));
        })) && !(tf.aptNum && noteApts.indexOf(tf.aptNum) >= 0);
      const sc = scoreTenantRowMatch(tf, rt, rtDigits, noteApts, aptBlocked);
      if (sc) cands.push({ id: tf.id, name: tf.tenant.name, score: sc, tenant: tf.tenant });
    });
    const verdict = resolveRowCandidates(cands);
    _rowVerdict[m.rowIdx] = { winnerId: verdict.winner, ambiguous: verdict.ambiguous, top: verdict.top };
  });
  const ambiguousMatchHits = [];
  const _ambiguousSeen = new Set();

  updatedTenants.forEach(tenant => {
    const kw = tenant.keywords
      ? tenant.keywords.split(',').map(k => k.trim().toLowerCase()).filter(Boolean)
      : [];
    const ps = tenant.phone.replace(/\D/g, '').slice(-7);
    const nameParts = tenant.name.trim().toLowerCase().split(/\s+/).filter(p => p.length > 1);
    // v2.14.23: apartment number for note-based disambiguation (main account
    // only; extra accounts out of scope). Normalized to a numeric string.
    const aptNum = tenant.aptNumber != null ? String(tenant.aptNumber).replace(/\D/g, '') : '';
    const seenRowIdx = new Set();
    const tenantMatches = [];
    // v2.14.20: true when this tenant's ONLY matching rows were already imported in a
    // prior run — so they belong in "already imported", not "unmatched" (mirrors the
    // manual path's `tenantHadPriorImport`).
    let tenantHadPriorImport = false;

    mr.forEach(m => {
      if (seenRowIdx.has(m.rowIdx)) return;
      const rt = (m.nameVal || m.row.join(' ')).toLowerCase();
      const rtFull = m.row.join(' ').toLowerCase();
      let type = null;
      // ── Priority 0 (v2.14.23): apt-note match. Only when this tenant has an
      // aptNumber AND the row's note names that apartment. Wins over name-match
      // so two same-named owners are disambiguated by the note before we ever
      // fall through to the ambiguous full-name check. Hybrid/verifying: the
      // tenant's own aptNumber must appear among the note's extracted numbers —
      // it never guesses an apartment. ──
      const noteApts = extractAptNumbersFromNote(m.noteVal);
      // v2.14.24 (BUGFIX): apt-note match is a TIE-BREAKER only — never a
      // standalone matcher. Bug: a note "8 וועד דירה" (payer meant month 8 /
      // August) extracted apartment 8, and Gil (apt 8) was handed a DIFFERENT
      // tenant's row → ×2/460. Root cause: apt-match attributed a row to a tenant
      // by number alone, with no requirement that the row's name/keywords match
      // that tenant — so a misleading number in the note (month/amount/reference)
      // stole an unrelated tenant's row. Fix: the apartment number only
      // disambiguates among candidates that ALREADY match by name/keyword; it
      // never adds a new candidate. (Matches the SKILL goal: "aptNumber
      // disambiguates two identical names".)
      const nameBasisMatch =
        (kw.length && kwMatches(kw, rt)) ||
        (ps && rtFull.replace(/\D/g,'').includes(ps)) ||
        (nameParts.length >= 2 && nameParts.every(p => rt.includes(p)));
      if (aptNum && noteApts.includes(aptNum) && nameBasisMatch)     type = 'apt';
      // Guard (v2.14.23, refined): block the weaker keyword/phone/name checks for
      // THIS tenant only when the note names an apartment that belongs to a
      // DIFFERENT existing tenant. That is the real ambiguity — two same-named
      // owners, note names the OTHER one's apartment → don't let it fall to a
      // name-match on this one. A note naming an apartment nobody owns (payer
      // typo) does NOT block: the tenant is still found by keyword/name as before.
      // Tenants with no aptNumber, and buildings not using the feature, are
      // entirely unaffected → full regression.
      // v2.14.24: the guard now blocks ONLY when the note names another EXISTING
      // tenant's apartment AND that other tenant also matches THIS row by name/
      // keyword — i.e. a genuine same-name ambiguity where the note points at the
      // OTHER owner. A note whose number happens to equal some apt but where no
      // name-matching owner claims the row (payer wrote a month/amount, e.g.
      // Vazana's "8 וועד דירה" = August) must NOT block this tenant's own match.
      const rowNameMatchesTenant = t2 => {
        const kw2 = t2.keywords ? t2.keywords.split(',').map(k=>k.trim().toLowerCase()).filter(Boolean) : [];
        const ps2 = t2.phone.replace(/\D/g,'').slice(-7);
        const np2 = t2.name.trim().toLowerCase().split(/\s+/).filter(p=>p.length>1);
        return (kw2.length && kwMatches(kw2, rt)) ||
               (ps2 && rtFull.replace(/\D/g,'').includes(ps2)) ||
               (np2.length >= 2 && np2.every(p => rt.includes(p)));
      };
      const noteNamesOthersApt = noteApts.some(n =>
        n !== aptNum &&
        updatedTenants.some(o => o.id !== tenant.id &&
          String(o.aptNumber != null ? o.aptNumber : '').replace(/\D/g,'') === n &&
          rowNameMatchesTenant(o)));
      const noteBlocksThisTenant = noteNamesOthersApt && (!aptNum || !noteApts.includes(aptNum));
      if (!type && !noteBlocksThisTenant && kw.length && kwMatches(kw, rt))                  type = 'keyword';
      if (!type && !noteBlocksThisTenant && ps && rtFull.replace(/\D/g,'').includes(ps))   type = 'phone';
      if (!type && !noteBlocksThisTenant && nameParts.length >= 2 && nameParts.every(p => rt.includes(p))) type = 'name';
      if (!type) return;
      // ── v2.14.41 (A): consult the row verdict. Winner-only claim; ambiguous
      // rows are queued for manual resolution and never written by the agent. ──
      const _vd = _rowVerdict[m.rowIdx];
      if (_vd) {
        if (_vd.ambiguous) {
          seenRowIdx.add(m.rowIdx);
          // v2.14.70 (bug 2, אורית 3.10): dedup BEFORE queueing. An ambiguous row that a
          // previous run already wrote (its fingerprint is stored) is "already imported",
          // never offered again — re-assigning it ACCUMULATED the money a second time.
          if (!_ambiguousSeen.has(m.rowIdx)) {
            const _afp  = bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '), m.refVal);
            const _afpL = bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '));
            if (bankFpAlreadySeen(alreadyImported, alreadyImportedPrefixes, _afp, _afpL)) {
              _ambiguousSeen.add(m.rowIdx);
              alreadyImportedSkips.push({ tenantId: null, name: m.nameVal || '', amount: m.amount, date: m.dateVal || '', scope: 'main', ambiguous: true });
              return;
            }
          }
          if (!_ambiguousSeen.has(m.rowIdx)) {
            _ambiguousSeen.add(m.rowIdx);
            ambiguousMatchHits.push({
              rowIdx: m.rowIdx, amount: m.amount, date: m.dateVal || '', note: m.noteVal || '',
              payerName: m.nameVal || '', rawText: (m.nameVal || m.row.join(' ')), scope: 'main',
              candidates: _vd.top.map(c => ({ id: c.id, name: c.name, tier: c.score.tier, kwCount: c.score.kwCount }))
            });
          }
          return;
        }
        if (_vd.winnerId != null && _vd.winnerId !== tenant.id) return;
      }
      // ── Fingerprint dedup (main account) ──────────────────────────
      // v2.14.29: cross-import checks BOTH the 4-part key (with ref) and the
      // legacy 3-part key, so a file imported before the אסמכתא column was mapped
      // still de-dupes. In-file + storage stay on the 4-part key.
      const fp       = bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '), m.refVal);
      const fpLegacy = bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '));
      if (bankFpAlreadySeen(alreadyImported, alreadyImportedPrefixes, fp, fpLegacy)) {    // imported before (any key, v2.14.66) → skip, but surface it
        seenRowIdx.add(m.rowIdx);
        tenantHadPriorImport = true;
        alreadyImportedSkips.push({ tenantId: tenant.id, name: tenant.name, amount: m.amount, date: m.dateVal || '', scope: 'main' });
        return;
      }
      if (consumedFingerprints.has(fp)) {                                 // duplicate in THIS file
        seenRowIdx.add(m.rowIdx);
        duplicateWarnings.push({ tenantId: tenant.id, name: tenant.name, amount: m.amount, date: m.dateVal, scope: 'main' });
        return;
      }
      seenRowIdx.add(m.rowIdx);
      consumedFingerprints.add(fp);
      newFingerprints.push(fp);
      tenantMatches.push({ amount: m.amount, matchType: type, payerName: m.nameVal, date: m.dateVal, note: m.noteVal });
    });

    if (tenantMatches.length > 0) {
      const totalAmount = tenantMatches.reduce((s, m) => s + m.amount, 0);
      // ── Fix #0 (v2.13.15): do NOT net the payment against openingDebt here. ──
      // Previously this called applyPaymentToDebt(tenant, totalAmount), which mutated
      // tenant.openingDebt at IMPORT time and was persisted to disk (saveTenantData ...
      // tenants: updatedTenants). The MANUAL bank-import path (browser analyzeBankRows
      // -> POST /api/data) never did this — it only sets sentLog. So the same bank file
      // produced different openingDebt depending on the path (Agent vs manual), and the
      // Agent-side netting double-counted once closeMonthUnpaid also accrued the shortfall.
      // Accrual now lives EXCLUSIVELY in closeMonthUnpaid (the single disk-writing debt
      // path), so both import paths are identical: they set sentLog and nothing else.
      // The response shape is unchanged (matched/unmatched/month); the Agent only reads
      // counts + month, never debtReduced.
      // Always mark sentLog on bank match — even if payment only covered old debt.
      // Bug #7 fix: old guard `if (creditForMonth > 0)` caused AutoSend to fire on tenants who already paid.
      //
      // ── v2.14.4 (#3): write ONE sentLog key PER month, grouped by each row's date. ──
      // A multi-month file records each payment in its own month instead of summing
      // them into `em` (which read as a phantom overpayment). Single-month files
      // produce exactly one bucket → byte-identical to the old single-key write.
      // Rows with no parseable date fall back to `fallbackMk` (the chosen month).
      const grouped0 = groupMatchesByMonth(tenantMatches, fallbackMk);
      // ── v2.14.38: split a single lump-sum row that covers several months ──
      // A tenant who fell behind and pays 2×/3× the monthly charge in ONE transfer
      // (often noting "יולי אוגוסט") arrived as ONE bucket → phantom overpayment.
      // splitOverpayAcrossMonths fans it out into per-month buckets (note-named
      // first, else backfill unpaid priors oldest→newest, leftover=advance credit).
      // Guardrails: clean multiple only, never overwrites an already-paid month,
      // tariff-aware charge. No split ⇒ buckets unchanged (single-month identical).
      const noteText = (tenantMatches[0] && tenantMatches[0].note) || '';
      const chargeForMonth = (mk) => resolveTariffRate(
        tenant, defaultTariffs0, mk,
        (tenant.customAmount) || (config && config.amount) || 300
      );
      const isPaidMonth = (mk) => {
        const heb = hebOfMk(mk);
        const v = String(newSentLog[tenant.id + '_' + heb] || '');
        return v.startsWith('bank_import') || v.startsWith('manual_paid');
      };
      const isClosedMonth = (mk) => _closedMain.has(mk) || mk <= _wallMain; // GUARDRAIL 3 + v2.14.72 wall
      const { buckets } = splitOverpayAcrossMonths(grouped0.buckets, {
        chargeForMonth, isPaid: isPaidMonth, isClosed: isClosedMonth, note: noteText
      });
      // GUARDRAIL 3 — surface (do NOT auto-apply) a payment whose own month is
      // already closed: the split left it as credit; the operator resolves it in
      // the UI via the closed-month approval path. Agent never reverse-accrues.
      for (const [mk, b] of buckets) {
        if (_closedMain.has(mk)) {
          closedMonthHits.push({ tenantId: tenant.id, name: tenant.name, month: mk, scope: 'main', amount: b.sum });
        }
      }
      for (const [mk, b] of buckets) {
        const hebMk = hebOfMk(mk);
        const slKeyMain = tenant.id + '_' + hebMk;
        // v2.14.58: ACCUMULATE onto an earlier import of the same OPEN month (Tami:
        // 230 on 2.9 + 230 on 27.9 = 460). A CLOSED month keeps the old single-value
        // write — its money is resolved through the closed-month queue above.
        const amtMain = _closedMain.has(mk) ? b.sum : accumulatePaidAmount(newSentLog[slKeyMain], b.sum);
        newSentLog[slKeyMain] = `bank_import_${new Date().toISOString()}_${amtMain}_payer_${b.payerName}`;
      }
      matched.push({ tenantId: tenant.id, name: tenant.name, amount: totalAmount, matchType: tenantMatches[0].matchType, debtReduced: false, monthsSplit: buckets.size, splitMonths: Array.from(buckets.keys()) });
    } else if (!tenantHadPriorImport) {
      // Only genuinely unrecognized tenants go here. A tenant whose sole rows were
      // already imported in a prior run is reported in `alreadyImportedSkips`, not
      // as "לא שילם" — they were counted in their original import (v2.14.20).
      unmatched.push({ tenantId: tenant.id, name: tenant.name });
    }

    // ── זיהוי חשבונות נוספים ──────────────────────────────────
    // בודק שורות שלא שויכו לחשבון הראשי — לפי matchKeywords של כל חשבון נוסף
    const extraAccounts = (tenant.extraAccounts || []).filter(a => a.active !== false);
    if (extraAccounts.length) {
      const usedRowIdxForMain = new Set(seenRowIdx); // שורות שכבר שויכו לחשבון הראשי
      extraAccounts.forEach(acc => {
        if (!acc.matchKeywords || !acc.matchKeywords.trim()) return;
        const accKw = acc.matchKeywords.split(',').map(k => k.trim().toLowerCase()).filter(Boolean);
        if (!accKw.length) return;
        // חפש שורות מתאימות (התאמה לחודש נעשית אחר כך ב-groupMatchesByMonth)
        const accMatches = [];
        mr.forEach(m => {
          if (usedRowIdxForMain.has(m.rowIdx)) return; // שורה שכבר שויכה לחשבון ראשי
          const rt = (m.nameVal || m.row.join(' ')).toLowerCase();
          if (!kwMatches(accKw, rt)) return;
          // ── Fingerprint dedup (extra account) — same rule as the main account ──
          // v2.14.29: cross-import checks both 4-part and legacy 3-part keys.
          const fp       = bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '), m.refVal);
          const fpLegacy = bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '));
          if (bankFpAlreadySeen(alreadyImported, alreadyImportedPrefixes, fp, fpLegacy)) {            // imported before (any key, v2.14.66) → skip, but surface it
            usedRowIdxForMain.add(m.rowIdx);
            alreadyImportedSkips.push({ tenantId: tenant.id, name: `${tenant.name} (${acc.label})`, amount: m.amount, date: m.dateVal || '', scope: 'extra', accountId: acc.id });
            return;
          }
          if (consumedFingerprints.has(fp)) {                                        // duplicate in THIS file
            usedRowIdxForMain.add(m.rowIdx);
            duplicateWarnings.push({ tenantId: tenant.id, name: `${tenant.name} (${acc.label})`, amount: m.amount, date: m.dateVal, scope: 'extra', accountId: acc.id });
            return;
          }
          consumedFingerprints.add(fp);
          newFingerprints.push(fp);
          accMatches.push({ amount: m.amount, payerName: m.nameVal, rowIdx: m.rowIdx, date: m.dateVal, note: m.noteVal });
        });
        if (accMatches.length > 0) {
          // ── v2.14.4 (#3): split extra-account payments by month too (symmetric). ──
          // One sentLog key + one paymentHistory record PER month. The "already paid"
          // guard is now checked per TARGET month (not only for `em`), so importing a
          // second month's file does not skip a month already marked by an earlier import.
          const phKey = String(tenant.id) + '__acc__' + acc.id;
          const grouped0Acc = groupMatchesByMonth(accMatches, fallbackMk);
          // ── v2.14.38: lump-sum split for extra accounts (symmetric with main). ──
          // v2.14.76 (1ג) — charge = the account's DATED amount for each month (was the
          // live acc.amount). isPaid reads the extra-account sentLog key (phKey_<heb>).
          const accChargeFor = (mk) => extraAmountForMonth(_amtCtx, acc, mk);
          const accCharge = accChargeFor(fallbackMk);
          const accNote = (accMatches[0] && accMatches[0].note) || '';
          const isPaidAccMonth = (mk) => {
            const heb = hebOfMk(mk);
            const v = String(newSentLog[phKey + '_' + heb] || '');
            return v.startsWith('bank_import') || v.startsWith('manual_paid');
          };
          // GUARDRAIL 3: extra accounts close against the SEPARATE closedMonthsExtra marker.
          const isClosedAccMonth = (mk) => _closedExtra.has(mk) || mk <= _wallExtra; // + v2.14.72 wall
          const { buckets } = accCharge > 0
            ? splitOverpayAcrossMonths(grouped0Acc.buckets, {
                chargeForMonth: accChargeFor, isPaid: isPaidAccMonth, isClosed: isClosedAccMonth, note: accNote
              })
            : grouped0Acc;
          for (const [mk, b] of buckets) {
            if (_closedExtra.has(mk)) {
              closedMonthHits.push({ tenantId: tenant.id, name: `${tenant.name} (${acc.label})`, month: mk, scope: 'extra', accountId: acc.id, amount: b.sum });
            }
          }
          let anyWritten = false;
          let reportedTotal = 0;
          const reportedPayer = (accMatches[0] && accMatches[0].payerName) || '';
          for (const [mk, b] of buckets) {
            const hebMk = hebOfMk(mk);
            const slKeyM = phKey + '_' + hebMk;
            const prev = newSentLog[slKeyM];
            const prevPaid = prev && (String(prev).startsWith('manual_paid') || String(prev).startsWith('bank_import'));
            // v2.14.58: a CLOSED month that is already paid keeps the old skip (the
            // money goes through the closed-month queue). An OPEN month that is
            // already paid now ACCUMULATES — previously `continue` dropped the second
            // payment SILENTLY while its fingerprint was still saved, so it was lost
            // for good (never written, never reported, never re-importable).
            if (prevPaid && _closedExtra.has(mk)) continue; // כבר שולם לחודש סגור
            const accPaid = accumulatePaidAmount(prev, b.sum);
            newSentLog[slKeyM] = `bank_import_${new Date().toISOString()}_${accPaid}_payer_${b.payerName}`;
            if (!newPaymentHistory[phKey]) newPaymentHistory[phKey] = [];
            newPaymentHistory[phKey].push({
              month: mk,
              paid: true,
              amount: crSuspendedIn(acc, mk) ? 0 : accChargeFor(mk),   // v2.14.76 (1ג) dated amount · v2.14.77 (1ד, ד5-A) suspended month → 0, as paymentRateForMonth
              paidAmount: accPaid,   // v2.14.58: the month's TOTAL (upserted by mergeExtraPaymentHistory)
              date: new Date().toISOString().split('T')[0],
              type: 'bank_import',
              name: tenant.name,
              payerName: b.payerName
            });
            anyWritten = true;
            reportedTotal += b.sum;
          }
          // סמן שורות ששויכו כדי שלא ישויכו שוב
          accMatches.forEach(m => usedRowIdxForMain.add(m.rowIdx));
          if (anyWritten) {
            matched.push({
              tenantId: tenant.id,
              name: `${tenant.name} (${acc.label})`,
              amount: reportedTotal,
              matchType: 'extra_account',
              accountId: acc.id,
              accountLabel: acc.label,
              monthsSplit: buckets.size
            });
          }
        }
      });
    }
  }); // end updatedTenants.forEach

  return { matched, unmatched, newSentLog, newPaymentHistory, updatedTenants, month: em, newFingerprints, duplicateWarnings, alreadyImportedSkips, closedMonthHits, ambiguousMatchHits };
}

// ── GET /api/last-bank-import ─────────────────────────────────────
app.get('/api/last-bank-import', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  let lastFile = null;
  try { lastFile = lastBankFileView(d); } catch (e) { lastFile = null; }
  res.json({ ok: true, result: d.lastBankSyncImport || null, lastFile });   // v2.14.104 + lastFile (manual OR agent)
});

// ── GET /api/bank-mapping ──────────────────────────────────────────
app.get('/api/bank-mapping', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  res.json({ ok: true, mapping: d.bankMapping || null });
});

// ── POST /api/bank-mapping ─────────────────────────────────────────
app.post('/api/bank-mapping', authMiddleware, (req, res) => {
  const { colName, colAmount, colDate, colNote, colRef, bankAmount, bankTolerance } = req.body;
  const d = loadTenantData(req.user.tenantId);
  if (!d.config.bankSyncApiKey) {
    d.config.bankSyncApiKey = uuidv4();
  }
  const mapping = { colName, colAmount, colDate, colNote, colRef, bankAmount, bankTolerance };
  saveTenantData(req.user.tenantId, { bankMapping: mapping, config: d.config });
  res.json({ ok: true, mapping, apiKey: d.config.bankSyncApiKey });
});

// ── POST /api/import-bank ──────────────────────────────────────────
// ── POST /api/banksync-pause (v2.14.42) ─────────────────────────────
// Toggle the agent pause flag. Body: { paused: true|false }. authMiddleware (the
// operator), not bankSyncAuth — this is the human turning the agent off/on.
app.post('/api/banksync-pause', authMiddleware, (req, res) => {
  try {
    const paused = !!(req.body && req.body.paused);
    saveTenantData(req.user.tenantId, { bankSyncPaused: paused });
    return res.json({ ok: true, paused });
  } catch (e) {
    console.error('[banksync-pause]', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/import-bank', bankSyncAuth, upload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ ok: false, error: 'No file uploaded' });
    const d = loadTenantData(req.user.tenantId);
    // v2.14.42: operator can PAUSE the agent to avoid colliding with a manual import
    // in progress. The agent runs locally but uploads here, so gating at the endpoint
    // stops it regardless. Manual imports (POST /api/data) are unaffected.
    if (d.bankSyncPaused) return res.status(423).json({ ok: false, paused: true, error: 'BankSync מושהה ידנית — הייבוא האוטומטי מושבת זמנית.' });
    if (!d.bankMapping) return res.status(400).json({ ok: false, error: 'No bank mapping saved. Open VaadPro and click BankSync button first.' });

    const wb   = XLSX.read(req.file.buffer, { type: 'buffer' });
    const ws   = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    const monthKey = req.body.monthKey || null;

    // v2.14.78 (1ה, ו5-A) — a file for ONE extra account (targetTemplateId). Its own
    // engine, its own fingerprints, its own mapping (tpl.bankMapping, else the building's).
    // Without the parameter nothing below changes.
    if (req.body.targetTemplateId) {
      const tplA = (d.accountTemplates || []).find(t => t && t.id === req.body.targetTemplateId);
      if (!tplA) return res.status(400).json({ ok: false, error: 'targetTemplateId לא נמצא בהגדרות החשבונות' });
      const rA = runAccountBankImport(d, { templateId: tplA.id, rows, mapping: tplA.bankMapping || d.bankMapping, monthKey },
        { source: 'agent', queueAmbiguous: true, receipt: accAgentReceipt });
      if (!rA.plan.ok) return res.status(400).json(rA.plan);
      saveTenantData(req.user.tenantId, rA.patch);
      const pA = rA.plan;
      return res.json({ ok: true, targetTemplateId: pA.templateId, accountLabel: pA.label, month: pA.month,
        matched: pA.matched.length, unmatched: pA.unpaid.length, matchedTenants: accAgentReceipt(pA).matchedTenants, unmatchedTenants: pA.unpaid,
        alreadyImported: pA.alreadyImported.length, alreadyImportedTenants: pA.alreadyImported, duplicateWarnings: pA.duplicates,
        closedMonthHits: pA.closedHits, ambiguousMatchHits: pA.ambiguous, noAccount: pA.noAccount, mappingWarning: pA.mappingWarning });
    }

    // Cross-import dedup: fingerprints of transactions imported in prior runs.
    // Re-importing the same file (or an overlapping month file) will skip any row
    // whose fingerprint is already here, so nothing is counted twice.
    const importedFp = new Set(Array.isArray(d.importedBankFingerprints) ? d.importedBankFingerprints : []);
    // v2.14.53 — pre-import snapshot for "undo last import" (deep copy: the
    // analysis below may mutate d's objects in place).
    const _undoPrev = JSON.parse(JSON.stringify({
      sentLog: d.sentLog || {}, paymentHistory: d.paymentHistory || {},
      importedBankFingerprints: d.importedBankFingerprints || [],
      pendingClosedMonthPayments: d.pendingClosedMonthPayments === undefined ? null : d.pendingClosedMonthPayments,
      pendingAmbiguousMatches: d.pendingAmbiguousMatches === undefined ? null : d.pendingAmbiguousMatches,
      lastBankSyncImport: d.lastBankSyncImport === undefined ? null : d.lastBankSyncImport,
      lastBankFileAt: d.lastBankFileAt === undefined ? null : d.lastBankFileAt,   // v2.14.104
      closedMonths: d.closedMonths || [], closedMonthsExtra: d.closedMonthsExtra || []
    }));

    const { matched, unmatched, newSentLog, newPaymentHistory, updatedTenants, month, newFingerprints, duplicateWarnings, alreadyImportedSkips, closedMonthHits, ambiguousMatchHits } = analyzeBankRowsServer(
      rows, d.bankMapping, d.tenants || [], d.sentLog || {}, monthKey, d.config, importedFp, d.paymentHistory || {}, d.defaultTariffs,
      d.closedMonths, d.closedMonthsExtra, d.accountTemplates
    );

    // רשום paymentHistory לדיירים רגילים שזוהו
    const tenantDataForHistory = { paymentHistory: Object.assign({}, d.paymentHistory || {}) };
    // Column A (v2.13.16): lazy-seed tariff tables so a retroactive import freezes
    // the historical rate for importMonthKey, not today's customAmount.
    const seededImport = seedTariffsIfMissing(d);
    const importMonthKey = monthKey || getMonthKey({});
    // ── v2.14.38: record paymentHistory against EACH month written to sentLog, not
    // only the single fallback `month`. Before, this loop read one key (tenantId_month)
    // and wrote ONE paymentHistory record — so a split payment (v2.14.4 multi-row, or
    // the v2.14.38 lump-sum split) left its extra months in sentLog with NO matching
    // paymentHistory record, and the credit/debt math (which reads both) diverged.
    // `m.splitMonths` (YYYY-MM keys returned by analyzeBankRowsServer) drives it now;
    // absent (older shape) ⇒ fall back to the single importMonthKey (identical to before).
    matched.forEach(m => {
      if (String(m.tenantId).includes('__acc__')) return; // extraAccounts מטופלים בנפרד
      const tenant = (d.tenants || []).find(t => String(t.id) === String(m.tenantId));
      const legacyFallback = (tenant && tenant.customAmount) || (d.config && d.config.amount) || 300;
      const monthsToRecord = (Array.isArray(m.splitMonths) && m.splitMonths.length)
        ? m.splitMonths
        : [importMonthKey];
      monthsToRecord.forEach(mkISO => {
        const hebMk = HEBREW_MONTHS[parseInt(String(mkISO).split('-')[1]) - 1];
        const slKey = String(m.tenantId) + '_' + hebMk;
        const slVal = String(newSentLog[slKey] || '');
        if (!(slVal.startsWith('bank_import') || slVal.startsWith('manual_paid'))) return;
        let payerName = '', paidAmount = null;
        const payerMatch = slVal.match(/_payer_(.+)$/);
        if (payerMatch) payerName = payerMatch[1];
        const amtMatch = slVal.match(/bank_import_[^_]+_([\d.]+)_/);
        if (amtMatch) paidAmount = parseFloat(amtMatch[1]);
        const amount = paymentRateForMonth(tenant, d.defaultTariffs, mkISO, legacyFallback);   // v2.14.70: suspended month → 0
        recordPayment(tenantDataForHistory, String(m.tenantId), mkISO, 'bank', amount, m.name, payerName, paidAmount);
      });
    });

    // מיזוג paymentHistory של חשבונות נוספים עם הקיים
    // ⚠️ Belt-and-suspenders against re-import compounding: fingerprint dedup above
    // already prevents a re-imported transaction from producing a record here, but
    // the old blind `.concat` would still duplicate a bank_import record for the same
    // {month, paidAmount, date} if it ever slipped through. Skip a record that already
    // exists for that account+month+paidAmount+date. Same rule as the main account,
    // whose recordPayment REPLACES the month record rather than appending.
    const mergedPaymentHistory = tenantDataForHistory.paymentHistory;
    // v2.14.58: UPSERT per account-month (see mergeExtraPaymentHistory).
    mergeExtraPaymentHistory(mergedPaymentHistory, newPaymentHistory);

    const importResult = {
      timestamp: new Date().toISOString(),
      month,
      matched: matched.length,
      unmatched: unmatched.length,
      matchedTenants: matched,
      unmatchedTenants: unmatched,
      // v2.14.20: rows skipped as already-imported in a prior run. Surfaced so the
      // banner can show "N already imported" instead of counting them as unmatched.
      alreadyImported: (alreadyImportedSkips || []).length,
      alreadyImportedTenants: alreadyImportedSkips || [],
    };
    // Fix #0 (v2.13.15): tenants are NO LONGER written from this route. Since the
    // openingDebt netting was removed above, updatedTenants is an unmodified clone —
    // persisting it would be a no-op that risks clobbering a concurrent tenant edit.
    // Accrual is deferred to closeMonthUnpaid. We now write ONLY sentLog + paymentHistory
    // + the import receipt, exactly like the manual path's footprint (sentLog only, plus
    // the server-side paymentHistory sync).
    // Column A (v2.13.16): persist ONLY the building-level defaultTariffs if it was
    // lazily seeded. We deliberately do NOT write `tenants` here (honoring Fix #0) —
    // per-tenant personalTariffs seeding stays in-memory for this request's freeze and
    // re-seeds deterministically from customAmount on any later path; the freeze above
    // already used the seeded values, so history is correct either way.
    // Persist the union of prior + newly-consumed fingerprints (cross-import dedup
    // memory). Capped to the most recent 5000 so a long-lived building's list can't
    // grow without bound; the oldest fingerprints falling off only means a very old
    // transaction could be re-imported, which is harmless (the month is long closed).
    const allFp = Array.from(importedFp);
    for (const fp of (newFingerprints || [])) allFp.push(fp);
    const cappedFp = allFp.length > 5000 ? allFp.slice(allFp.length - 5000) : allFp;

    const importSave = { sentLog: newSentLog, paymentHistory: mergedPaymentHistory, lastBankSyncImport: importResult, importedBankFingerprints: cappedFp };
    importSave.lastBankFileAt = { at: importResult.timestamp, source: 'agent', month: month || null };   // v2.14.104
    if (seededImport && d.defaultTariffs) importSave.defaultTariffs = d.defaultTariffs;
    // GUARDRAIL 3 (agent): a late payment for an already-closed month was NOT applied
    // to the closed month (the split treated it as a wall). Queue it so the operator
    // can resolve it in the UI via the closed-month approval path. Merge with any
    // existing pending queue, de-duping on tenant+month+scope+account so repeated
    // unattended runs of the same file don't pile up duplicates.
    if (Array.isArray(closedMonthHits) && closedMonthHits.length) {
      const prevQ = Array.isArray(d.pendingClosedMonthPayments) ? d.pendingClosedMonthPayments : [];
      const keyOf = h => [h.tenantId, h.month, h.scope || 'main', h.accountId || ''].join('|');
      const seen = new Set(prevQ.map(keyOf));
      const merged = prevQ.slice();
      for (const h of closedMonthHits) {
        if (!seen.has(keyOf(h))) { seen.add(keyOf(h)); merged.push(Object.assign({ detectedAt: new Date().toISOString(), source: 'agent' }, h)); }
      }
      importSave.pendingClosedMonthPayments = merged;
    }
    // ── v2.14.41 (A): queue ambiguous-match rows for manual UI resolution. The
    // agent NEVER guesses which member a tied row belongs to — it parks the row in
    // pendingAmbiguousMatches (de-duped on rowIdx+amount+date+payer) so the operator
    // decides later, exactly the "never write money under ambiguity" principle.
    if (Array.isArray(ambiguousMatchHits) && ambiguousMatchHits.length) {
      const prevA = Array.isArray(d.pendingAmbiguousMatches) ? d.pendingAmbiguousMatches : [];
      const keyOfA = h => [h.rowIdx, h.amount, h.date || '', h.payerName || '', h.scope || 'main'].join('|');
      const seenA = new Set(prevA.map(keyOfA));
      const mergedA = prevA.slice();
      for (const h of ambiguousMatchHits) {
        if (!seenA.has(keyOfA(h))) { seenA.add(keyOfA(h)); mergedA.push(Object.assign({ detectedAt: new Date().toISOString(), source: 'agent', month }, h)); }
      }
      importSave.pendingAmbiguousMatches = mergedA;
    }
    // v2.14.53 — undo record. null when this run changed nothing money-related
    // (e.g. a scheduled re-run where every row was already imported) → the
    // previous undo record is kept, so an idle run never erases it.
    try {
      const _undoRec = buildImportUndo(_undoPrev, importSave, { source: 'agent', month: month || monthKey || null });
      if (_undoRec) importSave.lastImportUndo = _undoRec;
    } catch (e) { console.error('[undo-snapshot agent]', e.message); } // never block an import
    saveTenantData(req.user.tenantId, importSave);

    res.json({ ok: true, month, matched: matched.length, unmatched: unmatched.length, matchedTenants: matched, unmatchedTenants: unmatched, alreadyImported: (alreadyImportedSkips || []).length, alreadyImportedTenants: alreadyImportedSkips || [], duplicateWarnings: duplicateWarnings || [], closedMonthHits: closedMonthHits || [], ambiguousMatchHits: ambiguousMatchHits || [] });
  } catch (err) {
    console.error('[import-bank]', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});


// ════════════════════════════════════════════════════════════════════
// v2.14.78 (1ה) — A BANK FILE PER EXTRA ACCOUNT (spec 1.2, פ2, פ3, פ6)
// Decisions locked with Tal 2026-10-24 (all recommendations):
//   ו1-A  a SIBLING engine. analyzeBankRowsServer (agent, main) and the page's
//         analyzeBankRows stay BYTE-IDENTICAL. Built from the SAME shared parts:
//         scoreTenantRowMatch / resolveRowCandidates (who paid), bankRowFingerprint +
//         bankFpAlreadySeen (dedup), groupMatchesByMonth + splitOverpayAcrossMonths +
//         the split wall (which month), extraAmountForMonth + crSuspendedIn (the
//         frozen charge, 1ג/1ד), accumulatePaidAmount (v2.14.58).
//   ו2-B  fingerprints in a SEPARATE store per definition,
//         d.importedBankFingerprintsAcc[templateId] (cap 5000 EACH). The main list and
//         its 5000 cap are never read or written here (300 members × 2 accounts × 12
//         months would have evicted main fingerprints within a year). A payment of the
//         same date+amount+name in the main file and in an account file is two payments.
//   ו3-A  EVERY member is scored with the main engine (name, keywords, phone, apt) plus
//         the account's matchKeywords as extra keywords. A winner who has no such
//         account (or an inactive one) is LISTED, never written; nothing is guessed.
//   ו4-A  the page parses + maps the file, the server previews (dryRun) and RE-PLANS
//         on commit. Same rules as the main manual import: month selector (fallback
//         for undated rows), the split question (split:false = the whole amount on the
//         selected month), a CLOSED selected month sends every member's FULL amount to
//         approval, ambiguous rows need a decision, an open month ACCUMULATES.
//   ו5-A  the agent passes targetTemplateId to /api/import-bank → this engine; it never
//         guesses: ambiguous rows → pendingAmbiguousMatches (scope 'extra'), closed-month
//         money → pendingClosedMonthPayments.
//   ו6-A  money for a CLOSED month is never written here — it goes to the queue and is
//         applied only by /api/apply-closed-month-payment (operator approval).
// Writes ONLY sentLog + paymentHistory (tid__acc__id keys), the account's fingerprints
// and the queues. openingDebt moves only at month close (closeExtraAccountsUnpaid).
// ════════════════════════════════════════════════════════════════════

// Rows with an amount. ⚠️ Same parsing as analyzeBankRowsServer (amount column or the
// heuristic scan, bankAmount ± bankTolerance filter) — copied, because that function is
// tracked byte-identical (ו1-A). A parity test runs both on the same file.
function accBankParseRows(rows, mapping) {
  mapping = mapping || {};
  const iName   = parseInt(mapping.colName   ?? -1);
  const iAmount = parseInt(mapping.colAmount ?? -1);
  const iDate   = parseInt(mapping.colDate   ?? -1);
  const iNote   = parseInt(mapping.colNote   ?? -1);
  const iRef    = parseInt(mapping.colRef    ?? -1);
  const ta      = mapping.bankAmount ? parseFloat(mapping.bankAmount) : null;
  const tol     = parseFloat(mapping.bankTolerance ?? 5);
  const filterByAmount = ta !== null && !isNaN(ta) && ta > 0;
  const min = filterByAmount ? ta - tol : -Infinity;
  const max = filterByAmount ? ta + tol :  Infinity;
  const mr = [];
  (Array.isArray(rows) ? rows : []).slice(1).forEach((row, rowIdx) => {
    if (!Array.isArray(row)) return;
    let matchAmount = null;
    if (iAmount >= 0) {
      const cell = row[iAmount];
      if (cell !== null && cell !== '' && cell !== undefined) {
        const n = parseFloat(String(cell).replace(/[,\s₪]/g, ''));
        if (!isNaN(n) && n > 0) {
          if (filterByAmount) { if (n >= min && n <= max) matchAmount = n; }
          else matchAmount = n;
        }
      }
    } else {
      row.forEach(cell => {
        if (matchAmount !== null || (!cell && cell !== 0)) return;
        const n = parseFloat(String(cell).replace(/[,\s₪]/g, ''));
        if (isNaN(n) || n <= 0 || n < 10 || n > 500000) return;
        if (n >= 1900 && n <= 2100) return;
        if (Number.isInteger(n) && n <= 31) return;
        if (filterByAmount) { if (n >= min && n <= max) matchAmount = n; }
        else matchAmount = n;
      });
    }
    if (matchAmount !== null) {
      mr.push({
        row, amount: matchAmount, rowIdx,
        nameVal: iName >= 0 ? String(row[iName] || '') : row.join(' '),
        dateVal: iDate >= 0 ? String(row[iDate] || '') : '',
        noteVal: iNote >= 0 ? String(row[iNote] || '') : '',
        refVal:  iRef  >= 0 ? String(row[iRef]  || '') : ''
      });
    }
  });
  return { mr, cols: { iName, iAmount, iDate, iNote, iRef } };
}

// ⚠️ Same as the nested extractAptNumbersFromNote in analyzeBankRowsServer / app.html
// (requireDira, 1–3 standalone digits). Kept in sync by the parity test.
function accBankAptNumbers(note) {
  if (!note) return [];
  const s = String(note);
  if (!/דיר[הת]/.test(s)) return [];
  const nums = s.match(/(?:^|[^\d])(\d{1,3})(?![\d])/g);
  if (!nums) return [];
  return nums.map(x => x.replace(/\D/g, '')).filter(Boolean);
}

// A mapped column that is empty on EVERY data row → the file's structure differs from
// the saved mapping. Warn before writing anything (never a silent import).
function accBankMappingWarning(rows, cols) {
  const data = (Array.isArray(rows) ? rows : []).slice(1).filter(r => Array.isArray(r));
  if (!data.length) return 'אין שורות נתונים בקובץ';
  const names = { iName: 'שם / תיאור', iAmount: 'סכום', iDate: 'תאריך' };
  const empty = Object.keys(names).filter(k => cols[k] >= 0 &&
    data.every(r => r[cols[k]] === undefined || r[cols[k]] === null || String(r[cols[k]]).trim() === ''));
  return empty.length ? 'העמודות ' + empty.map(k => '"' + names[k] + '"').join(', ') + ' ריקות בכל השורות — ייתכן שמבנה הקובץ שונה מהמבנה השמור לחשבון.' : null;
}

// The account's own fingerprint list (ו2-B). Never the main importedBankFingerprints.
function accFpList(d, templateId) {
  const m = d && d.importedBankFingerprintsAcc;
  const a = (m && typeof m === 'object') ? m[templateId] : null;
  return Array.isArray(a) ? a : [];
}

// Identity of a queued ambiguous row. Main rows: byte-identical to the v2.14.41 key;
// an account row appends its templateId (two account files can't collide).
function ambiguousRowKey(h) {
  return [h.rowIdx, h.amount, h.date || '', h.payerName || '', h.scope || 'main']
    .concat(h.templateId ? [h.templateId] : []).join('|');
}

// v2.14.107 (ה11) — rows whose account of THIS definition is paid by a LINKED row.
// fields = planAccountBankImport's member list. Returns Map(payerRowId → [{f, which}]) of
// rows f with a live account whose payer slot (owner / tenant, by acc.payer) links to that
// payer row (a link, never 'self'), and Map(payerRowId → [{f, which}]) of rows that link to it
// in the OTHER slot only (payer mismatch — explained, never written).
function accPayerRoutes(d, fields) {
  const routes = new Map(), other = new Map();
  const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  fields.forEach(f => {
    if (!(f && f.acc && f.acc.active !== false)) return;
    const which = f.acc.payer === 'tenant' ? 'tenant' : 'owner';
    ['owner', 'tenant'].forEach(w => {
      const v = payerSlotResolve(d, f.tenant, w);
      if (v.mode !== 'member' || String(v.refId) === String(f.id)) return;
      push(w === which ? routes : other, String(v.refId), { f, which: w });
    });
  });
  return { routes, other };
}

// PURE. input: { templateId, rows, mapping, monthKey, split, decisions, nowIso }.
// Returns the preview AND the exact writes (plan.writes) — commit re-plans and applies.
function planAccountBankImport(d, input) {
  input = input || {};
  const r2 = n => Math.round((parseFloat(n) || 0) * 100) / 100;
  const templates = Array.isArray(d.accountTemplates) ? d.accountTemplates : [];
  const tpl = templates.find(t => t && t.id === input.templateId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות › חשבונות נוספים' };
  if (tpl.type === 'formula') return { ok: false, error: 'חשבון מחושב — קליטת קובץ בנק תתווסף בשלב 2' };
  if (isProjectTpl(tpl)) return { ok: false, error: feeText((d && d.config) || {}, 'חשבון פרויקט נגבה לאותו חשבון בנק של הוועד — הקצאת העברה משולבת תתווסף ב-P2. בינתיים: סימון ידני בחשבון הפרויקט.') };   // v2.14.86 (P1)
  const rows = Array.isArray(input.rows) ? input.rows : [];
  if (rows.length < 2) return { ok: false, error: 'הקובץ ריק' };
  const mapping = input.mapping || tpl.bankMapping || d.bankMapping || {};
  const config = d.config || {};
  const fallbackMk = /^\d{4}-\d{2}$/.test(String(input.monthKey || '')) ? String(input.monthKey) : getMonthKey(config);
  const hebOf = mk => HEBREW_MONTHS[parseInt(String(mk).split('-')[1]) - 1];
  const closedExtra = new Set(Array.isArray(d.closedMonthsExtra) ? d.closedMonthsExtra : []);
  const wallExtra = splitWallMonthKey(d.closedMonthsExtra, config);
  const selectedClosed = closedExtra.has(fallbackMk);
  const split = input.split !== false;
  const decisions = (input.decisions && typeof input.decisions === 'object') ? input.decisions : {};
  const nowIso = input.nowIso || new Date().toISOString();
  const today = nowIso.split('T')[0];
  const label = crAccountKey(tpl.label);
  const parsed = accBankParseRows(rows, mapping);
  const prior = accFpList(d, tpl.id);
  const priorSet = new Set(prior);
  const priorPrefixes = bankFpPrefixes(prior);
  const consumed = new Set();
  const newFp = [];
  const fields = (Array.isArray(d.tenants) ? d.tenants : []).map(t => {
    const acc = accLinkedToTemplate(t, tpl, templates);
    const kw = (t.keywords ? String(t.keywords).split(',') : [])
      .concat(acc && acc.matchKeywords ? String(acc.matchKeywords).split(',') : [])
      .map(k => k.trim().toLowerCase()).filter(Boolean);
    return { id: t.id, tenant: t, acc, kw,
      ps: String(t.phone || '').replace(/\D/g, '').slice(-7),
      nameParts: String(t.name || '').trim().toLowerCase().split(/\s+/).filter(p => p.length > 1),
      aptNum: t.aptNumber != null ? String(t.aptNumber).replace(/\D/g, '') : '' };
  });
  const byId = new Map(fields.map(f => [String(f.id), f]));
  const live = f => !!(f && f.acc && f.acc.active !== false);
  const payerRoutes = accPayerRoutes(d, fields);   // v2.14.107 (ה11)
  const out = { ok: true, templateId: tpl.id, label, month: hebOf(fallbackMk), monthKey: fallbackMk, selectedClosed, split,
    matched: [], noAccount: [], unpaid: [], unrecognized: [], alreadyImported: [], duplicates: [], ambiguous: [], closedHits: [],
    splitMonths: null, lumpSplits: [], mappingWarning: accBankMappingWarning(rows, parsed.cols), rowsWithAmount: parsed.mr.length,
    writes: { sentLog: {}, history: {}, fingerprints: newFp }, counts: {} };
  const perMember = new Map();
  const priorSkip = new Set();
  const fpOf  = m => bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '), m.refVal);
  const fpLeg = m => bankRowFingerprint(m.dateVal, m.amount, m.nameVal || m.row.join(' '));
  const claim = (f, m, matchType, via) => {
    const fp = fpOf(m);
    if (bankFpAlreadySeen(priorSet, priorPrefixes, fp, fpLeg(m))) {
      priorSkip.add(String(f.id));
      out.alreadyImported.push({ tenantId: f.id, name: f.tenant.name, amount: m.amount, date: m.dateVal || '' });
      return;
    }
    if (consumed.has(fp)) { out.duplicates.push({ tenantId: f.id, name: f.tenant.name, amount: m.amount, date: m.dateVal || '' }); return; }
    consumed.add(fp); newFp.push(fp);
    if (!perMember.has(String(f.id))) perMember.set(String(f.id), { f, rows: [] });
    perMember.get(String(f.id)).rows.push({ amount: m.amount, matchType, payerName: m.nameVal, date: m.dateVal, note: m.noteVal, via: via || null });
  };

  parsed.mr.forEach(m => {
    const rt = (m.nameVal || m.row.join(' ')).toLowerCase();
    const rtDigits = m.row.join(' ').toLowerCase().replace(/\D/g, '');
    const noteApts = accBankAptNumbers(m.noteVal);
    const cands = [];
    fields.forEach(tf => {
      const aptBlocked = noteApts.some(n =>
        n !== tf.aptNum && fields.some(o => {
          if (o.id === tf.id || o.aptNum !== n) return false;
          return kwMatchCount(o.kw, rt) > 0 ||
                 (o.ps && rtDigits.indexOf(o.ps) >= 0) ||
                 (o.nameParts.length >= 2 && o.nameParts.every(p => rt.indexOf(p) >= 0));
        })) && !(tf.aptNum && noteApts.indexOf(tf.aptNum) >= 0);
      const sc = scoreTenantRowMatch(tf, rt, rtDigits, noteApts, aptBlocked);
      if (sc) cands.push({ id: tf.id, name: tf.tenant.name, score: sc, f: tf });
    });
    if (!cands.length) { out.unrecognized.push({ amount: m.amount, date: m.dateVal || '', payerName: m.nameVal || '' }); return; }
    const v = resolveRowCandidates(cands);
    if (v.ambiguous) {
      if (bankFpAlreadySeen(priorSet, priorPrefixes, fpOf(m), fpLeg(m))) {
        out.alreadyImported.push({ tenantId: null, name: m.nameVal || '', amount: m.amount, date: m.dateVal || '', ambiguous: true });
        return;
      }
      const h = { rowIdx: m.rowIdx, amount: m.amount, date: m.dateVal || '', note: m.noteVal || '', payerName: m.nameVal || '',
        rawText: (m.nameVal || m.row.join(' ')), scope: 'extra', templateId: tpl.id, accountLabel: label,
        candidates: v.top.map(c => ({ id: c.id, name: c.name, tier: c.score.tier, kwCount: c.score.kwCount, hasAccount: live(c.f) })) };
      h.rowKey = ambiguousRowKey(h);
      const dec = decisions[h.rowKey];
      if (dec === 'ignore') h.decision = 'ignore';
      else if (dec !== undefined && dec !== null && dec !== '') {
        const f = byId.get(String(dec));
        if (f && live(f) && h.candidates.some(c => String(c.id) === String(dec))) { h.decision = 'assign'; h.assignTo = f.id; claim(f, m, 'manual'); }
        else h.decision = 'invalid';
      }
      out.ambiguous.push(h);
      return;
    }
    const f = byId.get(String(v.winner));
    if (!live(f)) {
      // v2.14.107 (ה11) — the payer row has no (live) account of its own, but it is LINKED as
      // the payer (בעלים / שוכר, by acc.payer) of a row that has it → that row's account.
      // Own account always first (this branch runs only without one). Several → the operator.
      const rts = payerRoutes.routes.get(String(f.id)) || [];
      const via = { id: f.id, name: f.tenant.name };
      if (rts.length === 1) { claim(rts[0].f, m, v.top[0].score.matchType, via); return; }
      if (rts.length > 1) {
        if (bankFpAlreadySeen(priorSet, priorPrefixes, fpOf(m), fpLeg(m))) {
          out.alreadyImported.push({ tenantId: null, name: m.nameVal || '', amount: m.amount, date: m.dateVal || '', ambiguous: true });
          return;
        }
        const h = { rowIdx: m.rowIdx, amount: m.amount, date: m.dateVal || '', note: m.noteVal || '', payerName: m.nameVal || '',
          rawText: (m.nameVal || m.row.join(' ')), scope: 'extra', templateId: tpl.id, accountLabel: label, viaPayer: via,
          candidates: rts.map(r => ({ id: r.f.id, name: r.f.tenant.name, tier: v.top[0].score.tier, kwCount: v.top[0].score.kwCount, hasAccount: true })) };
        h.rowKey = ambiguousRowKey(h);
        const dec = decisions[h.rowKey];
        if (dec === 'ignore') h.decision = 'ignore';
        else if (dec !== undefined && dec !== null && dec !== '') {
          const r = rts.find(x => String(x.f.id) === String(dec));
          if (r) { h.decision = 'assign'; h.assignTo = r.f.id; claim(r.f, m, 'manual', via); }
          else h.decision = 'invalid';
        }
        out.ambiguous.push(h);
        return;
      }
      const oth = payerRoutes.other.get(String(f.id)) || [];
      out.noAccount.push(Object.assign({ tenantId: f.id, name: f.tenant.name, amount: m.amount, date: m.dateVal || '', reason: f.acc ? 'inactive' : 'none' },
        oth.length ? { linkedTo: oth.map(o => ({ id: o.f.id, name: o.f.tenant.name, slot: o.which, payer: o.f.acc.payer === 'tenant' ? 'tenant' : 'owner' })) } : {}));
      return;
    }
    claim(f, m, v.top[0].score.matchType);
  });

  const sl = Object.assign({}, d.sentLog || {});
  const hist = out.writes.history;
  const multiMonths = new Set();
  perMember.forEach(({ f, rows: ms }) => {
    const acc = f.acc;
    const phKey = String(f.id) + '__acc__' + acc.id;
    const total = r2(ms.reduce((s, x) => s + x.amount, 0));
    const payer = (ms[0] && ms[0].payerName) || '';
    const note = (ms[0] && ms[0].note) || '';
    const chargeFor = mk => extraAmountForMonth(d, acc, mk);
    const entry = { tenantId: f.id, accountId: acc.id, name: f.tenant.name, amount: total, count: ms.length,
      matchType: ms[0].matchType, priorPaid: 0, lumpSplit: false, months: [] };
    // v2.14.107 (ה11) — paid by a linked payer row: who (display; the bank payer name is kept as is)
    const vias = []; ms.forEach(x => { if (x.via && !vias.some(v => String(v.id) === String(x.via.id))) vias.push(x.via); });
    if (vias.length) entry.via = vias;
    const hit = (mk, sum, p) => {
      out.closedHits.push({ tenantId: f.id, name: f.tenant.name + ' (' + label + ')', month: mk, scope: 'extra', accountId: acc.id,
        templateId: tpl.id, amount: r2(sum), charge: r2(sum), payerName: p || '', note, prevDebt: r2(acc.openingDebt) });
      entry.months.push({ mk, sum: r2(sum), closed: true });
    };
    const write = (mk, sum, p) => {
      const key = phKey + '_' + hebOf(mk);
      entry.priorPaid = r2(entry.priorPaid + (parseSentLogAmount(sl[key]) || 0));
      const paidTotal = accumulatePaidAmount(sl[key], sum);
      sl[key] = `bank_import_${nowIso}_${paidTotal}_payer_${p || ''}`;
      out.writes.sentLog[key] = sl[key];
      if (!hist[phKey]) hist[phKey] = [];
      const rec = { month: mk, paid: true, amount: crSuspendedIn(acc, mk) ? 0 : chargeFor(mk), paidAmount: paidTotal,
        date: today, type: 'bank_import', name: f.tenant.name, payerName: p || '' };
      const i = hist[phKey].findIndex(r => r.month === mk);
      if (i >= 0) hist[phKey][i] = rec; else hist[phKey].push(rec);
      entry.months.push({ mk, sum: r2(sum), closed: false });
    };
    if (selectedClosed) { hit(fallbackMk, total, payer); out.matched.push(entry); return; }
    const grouped = groupMatchesByMonth(ms, fallbackMk);
    let buckets = grouped.buckets;
    if (chargeFor(fallbackMk) > 0) {
      const sp = splitOverpayAcrossMonths(grouped.buckets, {
        chargeForMonth: chargeFor,
        isPaid: mk => sentLogIsPayment(sl[phKey + '_' + hebOf(mk)]),
        isClosed: mk => closedExtra.has(mk) || mk <= wallExtra,
        note
      });
      buckets = sp.buckets;
      entry.lumpSplit = !!sp.split && buckets.size > 1;
    }
    if (buckets.size > 1) {
      if (entry.lumpSplit) {
        const parts = Array.from(buckets.entries()).map(([mk, b]) => ({ mk, sum: b.sum })).sort((a, b) => a.mk < b.mk ? -1 : 1);
        out.lumpSplits.push({ name: f.tenant.name, amount: total, parts });
      } else buckets.forEach((_b, mk) => multiMonths.add(mk));
    }
    if (buckets.size > 1 && !split) write(fallbackMk, total, payer);
    else buckets.forEach((b, mk) => { if (closedExtra.has(mk)) hit(mk, b.sum, b.payerName || payer); else write(mk, b.sum, b.payerName || payer); });
    out.matched.push(entry);
  });

  out.splitMonths = multiMonths.size ? Array.from(multiMonths).sort() : null;
  fields.forEach(f => {
    if (live(f) && !perMember.has(String(f.id)) && !priorSkip.has(String(f.id))) out.unpaid.push({ tenantId: f.id, name: f.tenant.name });
  });
  out.counts = {
    matched: out.matched.length,
    payments: out.matched.reduce((s, x) => s + x.count, 0),
    written: Object.keys(out.writes.sentLog).length,
    closed: out.closedHits.length,
    noAccount: out.noAccount.length,
    unrecognized: out.unrecognized.length,
    alreadyImported: out.alreadyImported.length,
    duplicates: out.duplicates.length,
    ambiguousOpen: out.ambiguous.filter(h => !h.decision || h.decision === 'invalid').length
  };
  return out;
}

// The plan WITHOUT its writes (what the page sees).
function accPlanView(plan) {
  const v = Object.assign({}, plan);
  delete v.writes;
  return v;
}

// PURE. The save patch for a plan. opts.source 'manual'|'agent'; opts.queueAmbiguous
// (agent) parks every undecided ambiguous row in pendingAmbiguousMatches.
function commitAccountBankImport(d, plan, opts) {
  opts = opts || {};
  const patch = {};
  const w = plan.writes;
  const at = opts.nowIso || new Date().toISOString();
  if (Object.keys(w.sentLog).length) {
    patch.sentLog = Object.assign({}, d.sentLog || {}, w.sentLog);
    patch.paymentHistory = mergeExtraPaymentHistory(JSON.parse(JSON.stringify(d.paymentHistory || {})), w.history);
  }
  if (w.fingerprints.length) {
    const all = accFpList(d, plan.templateId).concat(w.fingerprints);
    const store = Object.assign({}, (d.importedBankFingerprintsAcc && typeof d.importedBankFingerprintsAcc === 'object') ? d.importedBankFingerprintsAcc : {});
    store[plan.templateId] = all.length > 5000 ? all.slice(all.length - 5000) : all;
    patch.importedBankFingerprintsAcc = store;
  }
  if (plan.closedHits.length) {
    const prevQ = Array.isArray(d.pendingClosedMonthPayments) ? d.pendingClosedMonthPayments : [];
    const keyOf = h => [h.tenantId, h.month, h.scope || 'main', h.accountId || ''].join('|');
    const seen = new Set(prevQ.map(keyOf));
    const merged = prevQ.slice();
    for (const h of plan.closedHits) {
      if (seen.has(keyOf(h))) continue;
      seen.add(keyOf(h));
      merged.push(Object.assign({ detectedAt: at, source: opts.source || 'manual' }, h));
    }
    if (merged.length !== prevQ.length) patch.pendingClosedMonthPayments = merged;
  }
  if (opts.queueAmbiguous) {
    const open = plan.ambiguous.filter(h => !h.decision);
    if (open.length) {
      const prevA = Array.isArray(d.pendingAmbiguousMatches) ? d.pendingAmbiguousMatches : [];
      const seenA = new Set(prevA.map(ambiguousRowKey));
      const mergedA = prevA.slice();
      for (const h of open) {
        if (seenA.has(ambiguousRowKey(h))) continue;
        seenA.add(ambiguousRowKey(h));
        const q = Object.assign({ detectedAt: at, source: opts.source || 'agent', month: plan.month }, h);
        delete q.rowKey; delete q.decision; delete q.assignTo;
        mergedA.push(q);
      }
      if (mergedA.length !== prevA.length) patch.pendingAmbiguousMatches = mergedA;
    }
  }
  return patch;
}

// Plan + patch + the undo record (one level, shared with the main imports — פ17).
function runAccountBankImport(d, input, opts) {
  opts = opts || {};
  const plan = planAccountBankImport(d, input);
  if (!plan.ok) return { plan, patch: null };
  const prev = JSON.parse(JSON.stringify({
    sentLog: d.sentLog || {}, paymentHistory: d.paymentHistory || {},
    importedBankFingerprints: d.importedBankFingerprints || [],
    importedBankFingerprintsAcc: d.importedBankFingerprintsAcc || {},
    pendingClosedMonthPayments: d.pendingClosedMonthPayments === undefined ? null : d.pendingClosedMonthPayments,
    pendingAmbiguousMatches: d.pendingAmbiguousMatches === undefined ? null : d.pendingAmbiguousMatches,
    lastBankSyncImport: d.lastBankSyncImport === undefined ? null : d.lastBankSyncImport,
    lastBankFileAt: d.lastBankFileAt === undefined ? null : d.lastBankFileAt,   // v2.14.104
    closedMonths: d.closedMonths || [], closedMonthsExtra: d.closedMonthsExtra || []
  }));
  const patch = commitAccountBankImport(d, plan, opts);
  if (typeof opts.receipt === 'function') patch.lastBankSyncImport = opts.receipt(plan);
  patch.lastBankFileAt = bankFileStamp(opts.source || 'manual', plan.month, plan.label);   // v2.14.104
  try {
    const u = buildImportUndo(prev, patch, { source: opts.source || 'manual', month: plan.month });
    if (u) { u.templateId = plan.templateId; u.accountLabel = plan.label; patch.lastImportUndo = u; }
  } catch (e) { console.error('[undo-snapshot account]', e.message); }   // never block an import
  return { plan, patch };
}

// The agent's receipt (lastBankSyncImport) for an account file — same fields the banner reads.
function accAgentReceipt(plan) {
  return {
    timestamp: new Date().toISOString(), month: plan.month, templateId: plan.templateId, accountLabel: plan.label,
    matched: plan.matched.length, unmatched: plan.unpaid.length,
    matchedTenants: plan.matched.map(m => ({ tenantId: m.tenantId, name: m.name + ' (' + plan.label + ')', amount: m.amount,
      matchType: 'extra_account', accountId: m.accountId, accountLabel: plan.label })),
    unmatchedTenants: plan.unpaid,
    alreadyImported: plan.alreadyImported.length, alreadyImportedTenants: plan.alreadyImported,
    noAccount: plan.noAccount
  };
}

// ── POST /api/import-bank-account — v2.14.78 (1ה, manual) ──────────────────
// Body: { templateId, rows, mapping, monthKey, split, decisions, dryRun }. dryRun is the
// DEFAULT (preview); only dryRun:false writes, after RE-PLANNING against the stored data.
// The page never sends money — only the parsed rows, the mapping and its decisions.
app.post('/api/import-bank-account', authMiddleware, (req, res) => {
  try {
    const b = req.body || {};
    if (!Array.isArray(b.rows) || b.rows.length > 20001 || b.rows.some(r => !Array.isArray(r) || r.length > 200)) {
      return res.status(400).json({ ok: false, error: 'קובץ לא תקין (עד 20,000 שורות)' });
    }
    const d = loadTenantData(req.user.tenantId);
    const input = { templateId: b.templateId, rows: b.rows, mapping: b.mapping, monthKey: b.monthKey, split: b.split, decisions: b.decisions };
    if (b.dryRun !== false) {
      const plan = planAccountBankImport(d, input);
      return res.json(plan.ok ? Object.assign({ dryRun: true }, accPlanView(plan)) : plan);
    }
    const r = runAccountBankImport(d, input, { source: 'manual' });
    if (!r.plan.ok) return res.json(r.plan);
    const saved = Object.keys(r.patch).length > 0;
    if (saved) saveTenantData(req.user.tenantId, r.patch);
    return res.json(Object.assign({ dryRun: false, saved }, accPlanView(r.plan)));
  } catch (e) {
    console.error('[import-bank-account]', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
});

// ── POST /api/account-templates/:id/bank-mapping — v2.14.78 (1ה, ו4) ─────────
// The column mapping of THIS account's bank file, saved on the definition (server, building
// level → every browser and the agent see the same). Empty = the building's mapping.
function sanitizeBankMapping(m) {
  if (!m || typeof m !== 'object') return null;
  const out = {};
  for (const k of ['colName', 'colAmount', 'colDate', 'colNote', 'colRef']) {
    const n = parseInt(m[k]);
    out[k] = String(isFinite(n) && n >= -1 && n < 200 ? n : -1);
  }
  const ba = parseFloat(m.bankAmount);
  out.bankAmount = isFinite(ba) && ba > 0 ? String(ba) : '';
  const bt = parseFloat(m.bankTolerance);
  out.bankTolerance = String(isFinite(bt) && bt >= 0 ? bt : 5);
  return out;
}
app.post('/api/account-templates/:id/bank-mapping', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const list = Array.isArray(d.accountTemplates) ? d.accountTemplates : [];
  const tpl = list.find(t => t && t.id === req.params.id);
  if (!tpl) return res.json({ ok: false, error: 'החשבון לא נמצא — שמרו קודם את ההגדרות' });
  const m = sanitizeBankMapping(req.body && req.body.mapping);
  if (m) tpl.bankMapping = m; else delete tpl.bankMapping;
  saveTenantData(req.user.tenantId, { accountTemplates: list });
  res.json({ ok: true, mapping: tpl.bankMapping || null });
});

// ── POST /api/dismiss-closed-month-payment — v2.14.78 (1ה, ו6-A) ─────────────
// "התעלם" on a PERSISTED closed-month queue row (main or extra): drops it, writes no money.
app.post('/api/dismiss-closed-month-payment', authMiddleware, (req, res) => {
  const { tenantId, month, scope, accountId } = req.body || {};
  const d = loadTenantData(req.user.tenantId);
  const q = Array.isArray(d.pendingClosedMonthPayments) ? d.pendingClosedMonthPayments : [];
  const kept = q.filter(h => !(String(h.tenantId) === String(tenantId) && h.month === month &&
    (h.scope || 'main') === (scope || 'main') && String(h.accountId || '') === String(accountId || '')));
  if (kept.length !== q.length) saveTenantData(req.user.tenantId, { pendingClosedMonthPayments: kept });
  res.json({ ok: true, removed: q.length - kept.length, remaining: kept.length });
});


// ====================================================================
// SECTION 22 — MULTI-ACCOUNT (collection accounts)
// Account templates, per-tenant overrides, and the extra-accounts
// month close. Neve Yam multi-stage data model.
// ====================================================================

// ════════════════════════════════════════════════════════════════
// MULTI-ACCOUNT FEATURE (v2.10)
// ════════════════════════════════════════════════════════════════
// Design principle: ADDITIVE ONLY.
// Existing tenants without accounts[] continue to work exactly as before.
// New accounts[] live alongside the existing openingDebt/customAmount fields.
// paymentHistory for extra accounts uses key: tenantId + '__acc__' + accountId
// sentLog for extra accounts uses key: tenantId + '__acc__' + accountId + '_' + month
// ════════════════════════════════════════════════════════════════

// ── v2.14.74 (1א) — account DEFINITIONS: templateId link, apply to all, validation ──
// The building template (d.accountTemplates) is the account's definition; a member's
// account points at it with `templateId` (decision ה1-A, 2026-10-24). Keys of sentLog /
// paymentHistory stay tid__acc__<acc.id> → no history migration. LAZY migration: an
// account without a (valid) templateId is linked to the ONE template with the same
// normalized name; the link is stamped only by an explicit action (template save, apply,
// the member's accounts modal save) — never by a bulk write at boot.
// ⚠️ None of this touches money: extraAccountSplit / closeExtraAccountsUnpaid unchanged.
function tplNameKey(label) {
  return crAccountKey(label).toLowerCase();
}

// The template this member account belongs to, or null (unlinked / ambiguous name).
function accTemplateFor(acc, templates) {
  const list = Array.isArray(templates) ? templates.filter(t => t && t.id) : [];
  if (!acc || !list.length) return null;
  if (acc.templateId) {
    const byId = list.find(t => t.id === acc.templateId);
    if (byId) return byId;
  }
  const k = tplNameKey(acc.label);
  const byName = list.filter(t => tplNameKey(t.label) === k);
  return byName.length === 1 ? byName[0] : null;
}

// Does this extra account carry money (balance, payment history or a recorded payment)?
// Such an account is never deleted — it is suspended instead (decision 1א-5A): an
// `active:false` account disappears from extraAccountSplit / close → its debt would hide.
function accHasMoney(d, tid, acc) {
  if (!acc) return false;
  const od = parseFloat(acc.openingDebt);
  if (isFinite(od) && od !== 0) return true;
  const phKey = String(tid) + '__acc__' + acc.id;
  const ph = ((d && d.paymentHistory) || {})[phKey];
  if (Array.isArray(ph) && ph.some(r => r && r.type !== 'wa_sent')) return true;
  const sl = (d && d.sentLog) || {};
  const pre = phKey + '_';
  return Object.keys(sl).some(k => k.startsWith(pre) && sentLogIsPayment(sl[k]));
}

// The member account linked to `tpl` (by id, else by unique name), or null.
function accLinkedToTemplate(tenant, tpl, templates) {
  const accs = (tenant && Array.isArray(tenant.extraAccounts)) ? tenant.extraAccounts : [];
  return accs.find(a => { const m = accTemplateFor(a, templates); return !!m && m.id === tpl.id; }) || null;
}

// A new member account built from a template. opts: {amount, suspended, byApply, id}
function accFromTemplate(tpl, tenant, mk, opts) {
  opts = opts || {};
  const r2 = n => Math.round(n * 100) / 100;
  const ov = parseFloat(opts.amount);
  const base = r2(tplAmountForMonth(tpl, mk));   // v2.14.76 (1ג) — the definition's amount for the start month
  const amount = (opts.amount !== undefined && opts.amount !== null && opts.amount !== '' && isFinite(ov) && ov >= 0)
    ? r2(ov) : base;
  const taken = new Set(((tenant && tenant.extraAccounts) || []).map(a => a && a.id));
  let id = opts.id || ('acc_' + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36));
  while (taken.has(id)) id += 'x';
  const acc = {
    id, templateId: tpl.id, label: crAccountKey(tpl.label), type: tpl.type || 'fixed',
    frequency: tpl.frequency || 'monthly', amount, openingDebt: 0, matchKeywords: '', formulaNote: '',
    payer: tpl.defaultPayer === 'tenant' ? 'tenant' : 'owner', active: true
  };
  // v2.14.80 (ה6) — the definition's billing months for the start month (a dated
  // definition is followed anyway; this keeps the member's own fields consistent).
  { const sF = tplScheduleAt(tpl, mk); acc.frequency = sF.frequency;
    if (sF.frequency !== 'monthly' && JSON.stringify(sF.billingMonths) !== JSON.stringify(billDefaultMonths(sF.frequency))) acc.billingMonths = sF.billingMonths; }
  // v2.14.76 (1ג) — on a DATED definition, a different amount is this member's own
  // amount (from the start, like a new main-account tariff); equal = follows the definition.
  if (Array.isArray(tpl.amountTariffs) && tpl.amountTariffs.length && amount !== base) {
    acc.amountTariffs = [{ rate: amount, startDate: '2000-01-01', endDate: null }];
  }
  if (opts.suspended === true) {
    acc.suspended = true;
    if (opts.byApply === true) acc.suspendedByApply = true;   // released by "▶ התחל גבייה לכולם"
    normalizeSuspensionPeriods(null, acc, mk);
  }
  return acc;
}

// Dry plan of "החל על חברים". opts: {startSuspended, includeSuspended, amounts:{tid:amount}}
function planApplyTemplate(d, tplId, opts) {
  opts = opts || {};
  const r2 = n => Math.round(n * 100) / 100;
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות — שמרו את ההגדרות ונסו שוב' };
  if ((tpl.type || 'fixed') !== 'fixed') return { ok: false, error: 'החלה על כל ה' + getLabels((d && d.config) || {}).persons + ' זמינה כרגע לחשבון קבוע בלבד' };
  if (isProjectTpl(tpl)) return { ok: false, error: 'חשבון פרויקט — השתמשו ב"👥 החל על ' + getLabels((d && d.config) || {}).persons + '" של הפרויקט (סך, תשלומים וחודש לכל ' + getLabels((d && d.config) || {}).person + ')' };   // v2.14.86 (P1)
  const k = tplNameKey(tpl.label);
  const amounts = (opts.amounts && typeof opts.amounts === 'object') ? opts.amounts : {};
  const add = [], already = [], skippedSuspended = [], relink = [], conflicts = [];
  for (const t of (d.tenants || [])) {
    const tid = String(t.id), name = t.name || tid;
    const linked = accLinkedToTemplate(t, tpl, templates);
    if (linked) {
      already.push({ tid, name });
      if (linked.templateId !== tpl.id) relink.push({ tid, accId: linked.id });
      continue;
    }
    // same name but not linkable (duplicate names / linked elsewhere) → never add a twin
    if (((t.extraAccounts) || []).some(a => a && tplNameKey(a.label) === k)) { conflicts.push({ tid, name }); continue; }
    if (t.suspended === true && opts.includeSuspended !== true) { skippedSuspended.push({ tid, name }); continue; }
    const ov = amounts[tid];
    const pv = parseFloat(ov);
    const amount = (ov !== undefined && ov !== null && ov !== '' && isFinite(pv) && pv >= 0) ? r2(pv) : r2(tplAmountForMonth(tpl, getMonthKey(d.config || {})));
    add.push({ tid, name, amount });
  }
  const totalPerCharge = r2(add.reduce((s, a) => s + a.amount, 0));
  return { ok: true, tpl: { id: tpl.id, label: tpl.label, amount: tplAmountForMonth(tpl, getMonthKey(d.config || {})), frequency: tpl.frequency || 'monthly' },
    mk: getMonthKey(d.config || {}), startSuspended: opts.startSuspended === true, includeSuspended: opts.includeSuspended === true,
    add, already, skippedSuspended, relink, conflicts, totalPerCharge };
}

function commitApplyTemplate(d, plan) {
  const tpl = (d.accountTemplates || []).find(t => t && t.id === plan.tpl.id);
  const byId = new Map((d.tenants || []).map(t => [String(t.id), t]));
  let added = 0, relinked = 0;
  plan.relink.forEach(r => {
    const t = byId.get(r.tid); const a = t && (t.extraAccounts || []).find(x => x.id === r.accId);
    if (a) { a.templateId = tpl.id; relinked++; }
  });
  plan.add.forEach(p => {
    const t = byId.get(p.tid); if (!t) return;
    if (accLinkedToTemplate(t, tpl, d.accountTemplates)) return;            // idempotent belt
    if (!Array.isArray(t.extraAccounts)) t.extraAccounts = [];
    t.extraAccounts.push(accFromTemplate(tpl, t, plan.mk, { amount: p.amount, suspended: plan.startSuspended, byApply: true }));
    added++;
  });
  return { added, relinked };
}

// Dry plan of "הסר מכולם": clean accounts are deleted; an account with money is suspended.
function planRemoveTemplate(d, tplId) {
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות' };
  const del = [], suspend = [], keep = [];
  for (const t of (d.tenants || [])) {
    const a = accLinkedToTemplate(t, tpl, templates);
    if (!a) continue;
    const row = { tid: String(t.id), name: t.name || String(t.id), accId: a.id };
    if (!accHasMoney(d, t.id, a)) del.push(row);
    else if (a.suspended === true) keep.push(row);
    else suspend.push(row);
  }
  return { ok: true, tpl: { id: tpl.id, label: tpl.label }, mk: getMonthKey(d.config || {}), del, suspend, keep };
}

function commitRemoveTemplate(d, plan) {
  const byId = new Map((d.tenants || []).map(t => [String(t.id), t]));
  let deleted = 0, suspended = 0;
  plan.del.forEach(r => {
    const t = byId.get(r.tid); if (!t || !Array.isArray(t.extraAccounts)) return;
    const a = t.extraAccounts.find(x => x.id === r.accId);
    if (!a || accHasMoney(d, t.id, a)) return;                               // belt: money appeared
    t.extraAccounts = t.extraAccounts.filter(x => x.id !== r.accId); deleted++;
  });
  plan.suspend.forEach(r => {
    const t = byId.get(r.tid); const a = t && (t.extraAccounts || []).find(x => x.id === r.accId);
    if (!a || a.suspended === true) return;
    const prev = Object.assign({}, a);
    a.suspended = true; normalizeSuspensionPeriods(prev, a, plan.mk); suspended++;
  });
  return { deleted, suspended };
}

// "▶ התחל גבייה לכולם" — releases ONLY accounts that "החל על חברים" created suspended.
// A suspension the operator set by hand is never lifted here.
function planStartBilling(d, tplId) {
  const templates = d.accountTemplates || [];
  const tpl = templates.find(t => t && t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות' };
  const start = [];
  for (const t of (d.tenants || [])) {
    const a = accLinkedToTemplate(t, tpl, templates);
    if (a && a.suspended === true && a.suspendedByApply === true) start.push({ tid: String(t.id), name: t.name || String(t.id), accId: a.id });
  }
  return { ok: true, tpl: { id: tpl.id, label: tpl.label }, mk: getMonthKey(d.config || {}), start };
}

function commitStartBilling(d, plan) {
  const byId = new Map((d.tenants || []).map(t => [String(t.id), t]));
  let started = 0;
  plan.start.forEach(r => {
    const t = byId.get(r.tid); const a = t && (t.extraAccounts || []).find(x => x.id === r.accId);
    if (!a || a.suspended !== true || a.suspendedByApply !== true) return;
    const prev = Object.assign({}, a);
    delete a.suspended; delete a.suspendedByApply;
    normalizeSuspensionPeriods(prev, a, plan.mk); started++;
  });
  return { started };
}

// Members whose account is linked to a template (template-deletion guard, 1א-6A).
function countLinkedToTemplate(d, tpl, templates) {
  return (d.tenants || []).filter(t => !!accLinkedToTemplate(t, tpl, templates)).length;
}

// Stamp templateId on accounts linked by NAME only (lazy migration, explicit action).
function stampTemplateIds(d, templates) {
  let n = 0;
  for (const t of (d.tenants || [])) {
    for (const a of (t.extraAccounts || [])) {
      const m = accTemplateFor(a, templates);
      if (m && a.templateId !== m.id) { a.templateId = m.id; n++; }
    }
  }
  return n;
}

// A NEW member (POST /api/data, manual add or tenants-file import) gets every
// "חובה לכל החברים" template. A member created suspended gets it suspended too.
function applyRequiredAccounts(templates, tenant, mk) {
  const list = (Array.isArray(templates) ? templates : []).filter(t => t && t.id && t.requiredForAll === true && (t.type || 'fixed') === 'fixed' && !isProjectTpl(t));   // v2.14.86 (ק10) — never a project
  let added = 0;
  for (const tpl of list) {
    if (accLinkedToTemplate(tenant, tpl, templates)) continue;
    if ((tenant.extraAccounts || []).some(a => a && tplNameKey(a.label) === tplNameKey(tpl.label))) continue;
    if (!Array.isArray(tenant.extraAccounts)) tenant.extraAccounts = [];
    tenant.extraAccounts.push(accFromTemplate(tpl, tenant, mk, { suspended: tenant.suspended === true }));
    added++;
  }
  return added;
}

// ══ v2.14.86 (P1) — PROJECT ACCOUNTS: a one-time collection in installments ══════════
// Spec v2.4 "עדכון 9.11.2026 (ג)", locked ק1–ק11 + Tal 10.11.2026: a payment that differs
// from the plan carries to the next installment (the account's own close already banks
// the shortfall / overpay — nothing new), ≤ 24 installments (extraValidateFromMonth kept),
// an alert when a balance is left after the last installment, and a project reminder is
// ALWAYS its own message — also to the member's main phone (memberMessageSplit).
// Storage (ק9): a project DEFINITION is type 'fixed' + a `project` block; the money of a
// member is his PERSONAL amountTariffs (the 1ג intervals): 0 until the start · the
// installment · the last installment (rounding remainder) · 0 after the end. Every money
// path (split, the PROTECTED close, report, import) sees an ordinary fixed account.
// Nothing here writes sentLog, paymentHistory or openingDebt.
const PROJECT_MAX_INSTALLMENTS = 24;

function isProjectTpl(tpl) {
  return !!(tpl && tpl.project && typeof tpl.project === 'object' && !Array.isArray(tpl.project));
}

// The member account belongs to a project definition (by templateId, else unique name).
function accIsProject(d, acc) {
  if (!acc) return false;
  return isProjectTpl(accTemplateFor(acc, (d && Array.isArray(d.accountTemplates)) ? d.accountTemplates : []));
}

// The definition's project block, cleaned: {startMonth?, defaultInstallments, defaultTotal?, noteKeyword?}.
function projectSanitize(p) {
  p = (p && typeof p === 'object') ? p : {};
  const out = {};
  const sm = String(p.startMonth || '');
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(sm)) out.startMonth = sm;
  const n = parseInt(p.defaultInstallments, 10);
  out.defaultInstallments = (Number.isInteger(n) && n >= 1 && n <= PROJECT_MAX_INSTALLMENTS) ? n : 3;
  const tot = Math.round(parseFloat(p.defaultTotal) * 100) / 100;
  if (isFinite(tot) && tot > 0) out.defaultTotal = tot;
  const kw = String(p.noteKeyword || '').trim().slice(0, 60);
  if (kw) out.noteKeyword = kw;
  return out;
}

// ק1 — installment = total / n rounded DOWN to a whole shekel; the remainder goes to the last.
function projectSplitTotal(total, n) {
  const t = Math.round(parseFloat(total) * 100) / 100;
  const base = Math.floor(t / n);
  return { base, last: Math.round((t - base * (n - 1)) * 100) / 100 };
}

// Intervals from fromMk on: the installments, then 0 open-ended.
function projectSegments(fromMk, total, n) {
  const d1 = m => m + '-01';
  const endMk = crMonthAdd(fromMk, n);
  if (!(Math.round(parseFloat(total) * 100) > 0)) return [{ rate: 0, startDate: d1(fromMk), endDate: null }];
  const { base, last } = projectSplitTotal(total, n);
  const out = [];
  if (n > 1 && last !== base) {
    const lastMk = crMonthAdd(fromMk, n - 1);
    out.push({ rate: base, startDate: d1(fromMk), endDate: d1(lastMk) });
    out.push({ rate: last, startDate: d1(lastMk), endDate: d1(endMk) });
  } else {
    out.push({ rate: n > 1 ? base : last, startDate: d1(fromMk), endDate: d1(endMk) });
  }
  out.push({ rate: 0, startDate: d1(endMk), endDate: null });
  return out;
}

// A member's full schedule: 0 from 2000-01 (the months before the start are never charged).
function projectIntervals(startMk, total, n) {
  return [{ rate: 0, startDate: '2000-01-01', endDate: startMk + '-01' }].concat(projectSegments(startMk, total, n));
}

// The last month that charges something (null = none).
function projectEndMonth(intervals) {
  const list = (Array.isArray(intervals) ? intervals : []).filter(iv => iv && iv.startDate)
    .slice().sort((a, b) => String(a.startDate) < String(b.startDate) ? -1 : 1);
  let end = null;
  list.forEach((iv, i) => {
    if (!(parseFloat(iv.rate) > 0)) return;
    const next = list[i + 1];
    const e = next ? crMonthAdd(String(next.startDate).slice(0, 7), -1) : null;
    if (e === null) { end = '9999-12'; return; }
    if (!end || e > end) end = e;
  });
  return end;
}

// "₪750 × 3 (12/2026–02/2027)" — server text, the page shows it as is.
function projectScheduleText(d, acc, fromMk) {
  const end = projectEndMonth(acc && acc.amountTariffs);
  if (!end || end === '9999-12') return '';
  const parts = [];
  for (let m = fromMk; m <= end; m = crMonthAdd(m, 1)) {
    const a = Math.round(extraAmountForMonth(d, acc, m) * 100) / 100;
    if (!(a > 0)) continue;
    const last = parts[parts.length - 1];
    if (last && last.rate === a && crMonthAdd(last.to, 1) === m) { last.to = m; last.n++; }
    else parts.push({ rate: a, from: m, to: m, n: 1 });
  }
  return parts.map(p => '₪' + p.rate + (p.n > 1 ? ' × ' + p.n + ' (' + extraFmtMonth(p.from) + '–' + extraFmtMonth(p.to) + ')' : ' (' + extraFmtMonth(p.from) + ')')).join(' · ');
}

// Validate one member's plan. → {ok, base, last, endMonth} | {ok:false, error}
function projectValidate(d, total, n, startMk) {
  const t = Math.round(parseFloat(total) * 100) / 100;
  if (!(isFinite(t) && t > 0)) return { ok: false, error: 'סך לא תקין' };
  const k = Number(n);
  if (!(Number.isInteger(k) && k >= 1 && k <= PROJECT_MAX_INSTALLMENTS)) return { ok: false, error: 'מספר תשלומים: 1 עד ' + PROJECT_MAX_INSTALLMENTS };
  const v = extraValidateFromMonth(d, startMk);
  if (!v.ok) return v;
  const sp = projectSplitTotal(t, k);
  if (!(sp.base >= 1)) return { ok: false, error: 'הסך קטן ממספר התשלומים — בחרו פחות תשלומים' };
  return { ok: true, total: t, n: k, base: sp.base, last: sp.last, endMonth: crMonthAdd(String(startMk), k - 1) };
}

// v2.14.108 — "פריסת תשלומים": what is STILL to pay, month by month, from the ACTUAL
// balance (not the original schedule). Pieces: arrears (owedPrior) · the active month
// (owedCurrent, already net of credit) · each later month of the schedule MINUS the
// credit still on the books (creditLeft), consumed month by month as the close does.
// The pieces add up to `remaining` (≥ 0); credit beyond the whole plan → "זכות ₪X".
// Display only (reads extraAccountSplit + extraAmountForMonth; writes nothing).
function projectPlanText(d, acc, mkNow, sp, end) {
  const r2 = n => Math.round(n * 100) / 100;
  const out = [];
  if (sp.owedPrior > 0) out.push('פיגור ₪' + r2(sp.owedPrior));
  const parts = [];
  const push = (m, a) => {
    const last = parts[parts.length - 1];
    if (last && last.rate === a && crMonthAdd(last.to, 1) === m) { last.to = m; last.n++; }
    else parts.push({ rate: a, from: m, to: m, n: 1 });
  };
  if (sp.owedCurrent > 0) push(mkNow, r2(sp.owedCurrent));
  let credit = r2(sp.creditLeft || 0);
  if (end && end !== '9999-12') {
    for (let m = crMonthAdd(mkNow, 1); m <= end; m = crMonthAdd(m, 1)) {
      let a = r2(extraAmountForMonth(d, acc, m));
      if (!(a > 0)) continue;
      const use = Math.min(credit, a);
      a = r2(a - use); credit = r2(credit - use);
      if (a > 0) push(m, a);
    }
  }
  parts.forEach(p => out.push('₪' + p.rate + (p.n > 1 ? ' × ' + p.n + ' (' + extraFmtMonth(p.from) + '–' + extraFmtMonth(p.to) + ')' : ' (' + extraFmtMonth(p.from) + ')')));
  if (credit > 0) out.push('זכות ₪' + credit);
  return out.join(' · ');
}

// v2.14.111 — the same pieces as projectPlanText, as numbers: {prior, months:{mk: amount}, credit}.
// Feeds the 📅 תזרים tab. Same loop (credit consumed month by month); a test keeps both equal.
function projectPlanMonths(d, acc, mkNow, sp, end) {
  const r2 = n => Math.round(n * 100) / 100;
  const months = {};
  if (sp.owedCurrent > 0) months[mkNow] = r2(sp.owedCurrent);
  let credit = r2(sp.creditLeft || 0);
  if (end && end !== '9999-12') {
    for (let m = crMonthAdd(mkNow, 1); m <= end; m = crMonthAdd(m, 1)) {
      let a = r2(extraAmountForMonth(d, acc, m));
      if (!(a > 0)) continue;
      const use = Math.min(credit, a);
      a = r2(a - use); credit = r2(credit - use);
      if (a > 0) months[m] = a;
    }
  }
  return { prior: sp.owedPrior > 0 ? r2(sp.owedPrior) : 0, months, credit };
}

// ק6 — one member's project state (server-side; the page / portal CONSUME it).
// remaining = what is still owed now (split: debt − credit) + the installments still to come.
function projectMemberView(d, t, acc, mkNow, emNow) {
  const r2 = n => Math.round(n * 100) / 100;
  const sp = extraAccountSplit(d, t, acc, mkNow, emNow);
  if (!sp) return null;
  const p = (acc && acc.project) || {};
  const total = r2(parseFloat(p.total) || 0);
  const end = projectEndMonth(acc.amountTariffs);
  let future = 0;
  if (end && end !== '9999-12') {
    for (let m = crMonthAdd(mkNow, 1); m <= end; m = crMonthAdd(m, 1)) {
      const a = extraAmountForMonth(d, acc, m);
      if (a > 0) future += a;
    }
  }
  // v2.14.114 — "נותרו" = the payments still to make AFTER credit (the same pieces as
  // "פריסת תשלומים"). Before: every billing month was counted, so a member who prepaid
  // the last month showed "1" next to ₪0 / הושלם (Tal 16.12).
  const planMonths = projectPlanMonths(d, acc, mkNow, sp, end);
  const left = Object.keys(planMonths.months).length;
  const remaining = r2(sp.owedNow - sp.creditLeft + future);
  const paid = r2(total - remaining);
  let status;
  if (remaining < 0) status = 'credit';
  else if (remaining === 0) status = 'done';
  else if (end && end !== '9999-12' && mkNow > end) status = 'debt';
  else status = 'active';
  const label = { active: 'בתשלומים', done: 'הושלם', debt: 'חוב שנותר', credit: 'זכות להעברה' }[status];
  const startMonth = /^\d{4}-\d{2}$/.test(String(p.startMonth || '')) ? p.startMonth : null;
  return {
    total, paid, remaining, left, status, statusLabel: label,
    alert: status === 'debt',
    behind: status === 'active' && sp.owedPrior > 0,
    startsLater: !!(startMonth && startMonth > mkNow),
    startMonth, endMonth: end && end !== '9999-12' ? end : null,
    scheduled: !!(startMonth && end),
    owedNow: sp.owedNow, owedCurrent: sp.owedCurrent, owedPrior: sp.owedPrior, creditLeft: sp.creditLeft,
    suspended: acc.suspended === true,
    paidBefore: parseFloat(p.paidBefore) > 0 ? Math.round(parseFloat(p.paidBefore) * 100) / 100 : 0,   // v2.14.87 (P1ב) — display
    scheduleText: startMonth ? projectScheduleText(d, acc, mkNow > startMonth ? mkNow : startMonth) : '',
    planText: startMonth ? projectPlanText(d, acc, mkNow, sp, end) : '',   // v2.14.108 — from the actual balance
    planMonths,   // v2.14.111 — the same pieces as numbers (📅 תזרים); v2.14.114 also feeds `left`
    progressText: total > 0 ? 'שולם ₪' + paid + ' מתוך ₪' + total + (status === 'active' ? ' · נותרו ' + left + ' תשלומים' : ' · ' + label) : ''
  };
}

// "📊 מצב פרויקט" — read-only screen of one project definition.
function projectStatusView(d, tplId) {
  const r2 = n => Math.round(n * 100) / 100;
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const tpl = templates.find(t => t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות' };
  if (!isProjectTpl(tpl)) return { ok: false, error: 'זה לא חשבון פרויקט' };
  const mkNow = getMonthKey(d.config || {}), emNow = getEffectiveMonth(d.config || {});
  const rows = [];
  const counts = { active: 0, done: 0, debt: 0, credit: 0 };
  let sumTotal = 0, sumPaid = 0, sumRemaining = 0;
  for (const t of (d.tenants || [])) {
    const acc = accLinkedToTemplate(t, tpl, templates);
    if (!acc || acc.active === false) continue;
    const v = projectMemberView(d, t, acc, mkNow, emNow);
    if (!v) continue;
    rows.push(Object.assign({ tid: String(t.id), accId: acc.id, name: t.name || String(t.id), unit: t.aptNumber || t.propertyLabel || '' }, v,
      { paidMonths: projectPaidMonths(d, t, acc, v.startMonth, mkNow) }));   // v2.14.112 — actual collection per month (📅 תזרים)
    counts[v.status]++;
    sumTotal += v.total; sumPaid += v.paid; sumRemaining += Math.max(0, v.remaining);
  }
  rows.sort((a, b) => String(a.unit).localeCompare(String(b.unit), 'he', { numeric: true }) || String(a.name).localeCompare(String(b.name), 'he'));
  // v2.14.87 (P1ב) — the last opening-debt migration of THIS project (display + undo state)
  const lastMig = (Array.isArray(d.projectMigrations) ? d.projectMigrations : []).slice(-1)[0];
  const migration = lastMig && lastMig.tplId === tpl.id && lastMig.undone !== true
    ? (() => { const u = planProjectMigrateUndo(d, tpl.id); return { at: lastMig.at, count: lastMig.rows.length, canUndo: !!u.canUndo, blocks: u.blocks || [] }; })() : null;
  return { ok: true, tplId: tpl.id, label: crAccountKey(tpl.label), mkNow, project: projectSanitize(tpl.project), rows, migration,
    summary: { members: rows.length, total: r2(sumTotal), paid: r2(sumPaid), remaining: r2(sumRemaining),
      pct: sumTotal > 0 ? Math.round(sumPaid / sumTotal * 1000) / 10 : 0, counts,
      unscheduled: rows.filter(r => !r.scheduled).length,
      allDone: rows.length > 0 && counts.done === rows.length },
    // v2.14.109 — budget / milestones / expenses (income = the summary above, never recomputed)
    // v2.14.111 — + cashflow (📅 תזרים) · v2.14.112 — from the first month: rows' paidMonths + planMonths
    ledger: (() => { const L = projectLedgerView(d, tpl.id, r2(sumPaid), r2(sumTotal), mkNow); L.cashflow = projectCashflowView(rows, L, mkNow, r2(sumPaid)); return L; })() };
}

// ══ v2.14.109 (E1/E2) — project ledger: budget + milestones + expenses ══════════
// Tal 13.12: the collected money is MIXED in the ועד bank account → the project "cash" is
// an ACCOUNTING balance (collected from members − paid to suppliers), never a bank balance.
// Stored per project definition in d.projectLedgers[tplId] = {lines, expenses, updatedAt}.
// Server-owned: written ONLY by POST /api/project-ledger/:tplId (POST /api/data drops it).
// Never read by any money function (recordPayment / closes / splits / debt / bank import).
const PLE_MAX = { lines: 30, milestones: 60, expenses: 1000, text: 60, note: 200, ref: 40, amount: 10000000 };
const PLE_METHODS = ['העברה', 'צ׳ק', 'מזומן', 'כרטיס אשראי', 'הוראת קבע', 'אחר'];

function pleNum(x) {
  const n = typeof x === 'number' ? x : parseFloat(String(x == null ? '' : x).replace(/[,₪\s]/g, ''));
  return isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

function pleText(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// 'YYYY-MM-DD' | 'd.m.yyyy' | 'd/m/yyyy' | 'd-m-yy' → 'YYYY-MM-DD' (a real calendar day), else null.
function pleDate(s) {
  const str = String(s == null ? '' : s).trim();
  let y, m, dd, mt;
  if ((mt = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) { y = +mt[1]; m = +mt[2]; dd = +mt[3]; }
  else if ((mt = str.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/))) { dd = +mt[1]; m = +mt[2]; y = +mt[3]; if (y < 100) y += 2000; }
  else return null;
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || dd < 1) return null;
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (dd > dim) return null;
  return y + '-' + String(m).padStart(2, '0') + '-' + String(dd).padStart(2, '0');
}

// The identity of a bank-file debit row (expense report). app.html has a byte-equal twin
// (pleBankKeyPage) — a render test compares both on the same samples.
function pleBankKey(date, amount, desc) {
  const dt = pleDate(date), a = pleNum(amount);
  if (!dt || !isFinite(a)) return '';
  return 'bank|' + dt + '|' + Math.abs(a).toFixed(2) + '|' + String(desc == null ? '' : desc).replace(/\s+/g, ' ').trim();
}

function pleId(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// v2.14.116 — milestones moved OFF the work items into a per-supplier payment schedule
// (Tal 28.12: a contractor's אבני דרך are his payment plan for the whole job, not per item).
// Old data (lines[].milestones) is folded in on read, ids kept → linked expenses stay linked;
// the next save writes the new shape.
function pleLedgerOf(d, tplId) {
  const all = (d && d.projectLedgers && typeof d.projectLedgers === 'object') ? d.projectLedgers : {};
  const L = all[tplId];
  const rawLines = L && Array.isArray(L.lines) ? L.lines : [];
  const schedule = L && Array.isArray(L.schedule) ? L.schedule.slice() : [];
  const lines = rawLines.map(l => {
    (l && Array.isArray(l.milestones) ? l.milestones : []).forEach(m => schedule.push({ id: m.id, supplier: l.supplier || '', label: m.label, amount: m.amount, month: m.month || null }));
    const c = Object.assign({}, l); delete c.milestones; return c;
  });
  return {
    lines, schedule,
    expenses: L && Array.isArray(L.expenses) ? L.expenses : [],
    updatedAt: L && L.updatedAt ? L.updatedAt : null,
    closed: L && L.closed && typeof L.closed === 'object' ? L.closed : null,   // v2.14.111
    reopened: L && L.reopened ? L.reopened : null
  };
}

// The budget editor's lines → clean lines. A line / milestone that has expenses cannot be
// removed (move or delete the expenses first). Ids of existing lines are kept.
// v2.14.116 — the budget editor → {lines (work items), schedule (supplier payment plan)}.
// input = {lines, schedule}; an old-style array of lines with milestones is accepted too.
// Ids kept. A work item / milestone that has expenses cannot be removed. Warnings: a
// supplier's schedule above his contracts.
function pleSanitizeLines(input, ledger) {
  const errors = [], warnings = [];
  let linesIn, schedIn;
  if (Array.isArray(input)) {
    linesIn = input; schedIn = [];
    input.forEach(l => (l && Array.isArray(l.milestones) ? l.milestones : []).forEach(m => schedIn.push(Object.assign({ supplier: l.supplier || '' }, m))));
  } else if (input && typeof input === 'object' && Array.isArray(input.lines)) {
    linesIn = input.lines; schedIn = Array.isArray(input.schedule) ? input.schedule : [];
  } else return { ok: false, errors: ['רשימת סעיפים לא תקינה'] };
  if (linesIn.length > PLE_MAX.lines) return { ok: false, errors: ['עד ' + PLE_MAX.lines + ' סעיפים'] };
  if (schedIn.length > PLE_MAX.milestones) return { ok: false, errors: ['עד ' + PLE_MAX.milestones + ' אבני דרך בלוח התשלומים'] };
  const prevIds = new Set((ledger.lines || []).map(l => l.id));
  const prevMs = new Set((ledger.schedule || []).map(m => m.id));
  const lines = [];
  linesIn.forEach((raw, i) => {
    const r = raw || {};
    const n = i + 1;
    const label = pleText(r.label, PLE_MAX.text);
    const id = (typeof r.id === 'string' && prevIds.has(r.id)) ? r.id : pleId('pl_');
    if (!label) errors.push('סעיף ' + n + ': חסר שם');
    const contract = (r.contract === '' || r.contract == null) ? 0 : pleNum(r.contract);
    if (!isFinite(contract) || contract < 0 || contract > PLE_MAX.amount) errors.push('סעיף ' + n + ': סכום חוזה לא תקין');
    lines.push({ id, label, supplier: pleText(r.supplier, PLE_MAX.text), contract: isFinite(contract) ? contract : 0 });
  });
  const schedule = [];
  schedIn.forEach((raw, j) => {
    const m = raw || {};
    const supplier = pleText(m.supplier, PLE_MAX.text);
    const mLabel = pleText(m.label, PLE_MAX.text) || ('אבן דרך ' + (j + 1));
    const amt = pleNum(m.amount);
    const month = String(m.month || '').trim();
    const who = (supplier || 'כללי') + ', ' + mLabel;
    if (!isFinite(amt) || amt <= 0 || amt > PLE_MAX.amount) errors.push(who + ': סכום לא תקין');
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) errors.push(who + ': חודש לא תקין');
    const id = (typeof m.id === 'string' && prevMs.has(m.id)) ? m.id : pleId('pm_');
    schedule.push({ id, supplier, label: mLabel, amount: isFinite(amt) ? amt : 0, month: month || null });
  });
  // a supplier's payment plan above the total of his contracts → warning (saved)
  const r2 = n => Math.round(n * 100) / 100;
  const sups = Array.from(new Set(schedule.map(m => m.supplier)));
  sups.forEach(sp => {
    const sch = r2(schedule.filter(m => m.supplier === sp).reduce((t, m) => t + m.amount, 0));
    const con = r2(lines.filter(l => l.supplier === sp).reduce((t, l) => t + l.contract, 0));
    if (con > 0 && sch > con + 0.005) warnings.push('לוח התשלומים של ' + (sp || 'כללי') + ' (₪' + sch + ') גבוה מסך החוזים שלו (₪' + con + ')');
  });
  const keepIds = new Set(lines.map(l => l.id));
  const keepMs = new Set(schedule.map(m => m.id));
  (ledger.expenses || []).forEach(e => {
    if (e.lineId && !keepIds.has(e.lineId)) {
      const old = (ledger.lines || []).find(l => l.id === e.lineId);
      errors.push('אי אפשר למחוק את הסעיף "' + (old ? old.label : '') + '" — יש לו הוצאות. העבירו או מחקו אותן קודם.');
    }
    if (e.milestoneId && !keepMs.has(e.milestoneId)) {
      const old = (ledger.schedule || []).find(m => m.id === e.milestoneId);
      errors.push('אי אפשר למחוק את אבן הדרך "' + (old ? old.label : '') + '" — יש לה הוצאות. העבירו או מחקו אותן קודם.');
    }
  });
  return { ok: errors.length === 0, lines, schedule, errors: Array.from(new Set(errors)), warnings };
}

// One expense from the page → a clean record, or an error. `prev` = the stored record (update).
function pleSanitizeExpense(raw, ledger, prev) {
  const e = raw || {};
  const date = pleDate(e.date);
  if (!date) return { ok: false, error: 'תאריך לא תקין' };
  const amount = pleNum(e.amount);
  if (!isFinite(amount) || amount <= 0 || amount > PLE_MAX.amount) return { ok: false, error: 'סכום לא תקין (חייב להיות גדול מ-0)' };
  let lineId = typeof e.lineId === 'string' ? e.lineId : '';
  let milestoneId = typeof e.milestoneId === 'string' ? e.milestoneId : '';
  let line = null;
  if (lineId) {
    line = (ledger.lines || []).find(l => l.id === lineId);
    if (!line) return { ok: false, error: 'הסעיף לא נמצא — רעננו את המסך' };
  }
  let ms = null;   // v2.14.116 — any milestone of the payment schedule (not tied to the work item)
  if (milestoneId) {
    ms = (ledger.schedule || []).find(m => m.id === milestoneId);
    if (!ms) return { ok: false, error: 'אבן הדרך לא נמצאה — רעננו את המסך' };
  }
  const method = PLE_METHODS.includes(e.method) ? e.method : '';
  const source = prev ? prev.source : (e.source === 'bank' ? 'bank' : 'manual');
  const out = {
    id: prev ? prev.id : pleId('pe_'),
    date, amount, lineId: lineId || null, milestoneId: milestoneId || null,
    supplier: pleText(e.supplier, PLE_MAX.text) || (line && line.supplier) || (ms && ms.supplier) || '',
    method, ref: pleText(e.ref, PLE_MAX.ref), note: pleText(e.note, PLE_MAX.note), source,
    at: prev ? prev.at : new Date().toISOString()
  };
  if (source === 'bank') {
    const key = prev ? prev.bankKey : pleBankKey(e.date, e.amount, e.desc);
    if (!key) return { ok: false, error: 'שורת הבנק לא תקינה' };
    out.bankKey = key;
    out.desc = prev ? (prev.desc || '') : pleText(e.desc, PLE_MAX.note);
    if (prev && Math.abs(amount - prev.amount) > 0.005) return { ok: false, error: 'סכום של הוצאה מקובץ הבנק לא משתנה (אפשר למחוק ולשייך מחדש)' };
  }
  return { ok: true, exp: out };
}

// Which project (if any) already holds this bank row. Over ALL projects of the building.
function pleBankKeyOwner(d, key) {
  if (!key) return null;
  const all = (d && d.projectLedgers && typeof d.projectLedgers === 'object') ? d.projectLedgers : {};
  for (const tplId of Object.keys(all)) {
    const L = all[tplId];
    if (L && Array.isArray(L.expenses) && L.expenses.some(e => e && e.bankKey === key)) return tplId;
  }
  return null;
}

// The ledger part of "📊 מצב פרויקט". collected / target come from the members' view
// (projectStatusView summary) — this function never computes member money itself.
// The ledger part of "📊 מצב פרויקט". collected / target come from the members' view
// (projectStatusView summary) — this function never computes member money itself.
// v2.14.116 — work items (lines: contract / paid / left) and, separately, per supplier:
// contracts, the payment schedule (milestones paid / open / due) and a ✓ / gap check.
function projectLedgerView(d, tplId, collected, target, mkNow) {
  const r2 = n => Math.round(n * 100) / 100;
  const L = pleLedgerOf(d, tplId);
  const exps = L.expenses.filter(e => e && isFinite(e.amount));
  const lineOf = id => L.lines.find(l => l.id === id);
  const msOf = id => L.schedule.find(m => m.id === id);
  const byLine = {}, byMs = {};
  let unassigned = 0;
  exps.forEach(e => {
    if (e.lineId) byLine[e.lineId] = (byLine[e.lineId] || 0) + e.amount; else unassigned += e.amount;
    if (e.milestoneId && msOf(e.milestoneId)) byMs[e.milestoneId] = (byMs[e.milestoneId] || 0) + e.amount;
  });
  const warnings = [];
  let budget = 0, dueNow = 0;
  const upcoming = [];
  const lines = L.lines.map(l => {
    const paid = r2(byLine[l.id] || 0);
    budget += l.contract || 0;
    const left = r2((l.contract || 0) - paid);
    if (l.contract > 0 && paid > l.contract + 0.005) warnings.push('חריגה בסעיף "' + l.label + '": שולם ₪' + paid + ' מול חוזה ₪' + l.contract);
    return { id: l.id, label: l.label, supplier: l.supplier || '', contract: l.contract || 0, paid, left };
  });
  // suppliers: in the order they first appear (work items, then the schedule)
  const order = [];
  lines.forEach(l => { if (!order.includes(l.supplier)) order.push(l.supplier); });
  L.schedule.forEach(m => { if (!order.includes(m.supplier || '')) order.push(m.supplier || ''); });
  const schedule = L.schedule.map(m => {
    const mp = r2(byMs[m.id] || 0);
    const status = mp >= m.amount - 0.005 ? 'paid' : (mp > 0 ? 'partial' : 'open');
    const open = r2(Math.max(0, m.amount - mp));
    const due = status !== 'paid' && !!m.month && !!mkNow && m.month <= mkNow;
    const name = m.supplier || 'כללי';
    if (due) dueNow += open;
    else if (status !== 'paid' && m.month) upcoming.push({ month: m.month, amount: open, label: name + ' · ' + m.label });
    return { id: m.id, supplier: m.supplier || '', label: m.label, amount: m.amount, month: m.month || null, paid: mp, open, status, due,
      statusLabel: { paid: 'שולם', partial: 'שולם חלקית', open: 'טרם שולם' }[status] };
  });
  const supplierOfExp = e => { const l = e.lineId ? lineOf(e.lineId) : null; return l ? (l.supplier || '') : (e.supplier || ''); };
  const suppliers = order.map(sp => {
    const ls = lines.filter(l => l.supplier === sp);
    const ms = schedule.filter(m => m.supplier === sp);
    const contracts = r2(ls.reduce((t, l) => t + l.contract, 0));
    const paid = r2(ls.reduce((t, l) => t + l.paid, 0));
    const left = r2(ls.reduce((t, l) => t + Math.max(0, l.left), 0));
    const scheduled = r2(ms.reduce((t, m) => t + m.amount, 0));
    const msOpen = r2(ms.reduce((t, m) => t + m.open, 0));
    const unlinked = r2(exps.filter(e => !e.milestoneId && supplierOfExp(e) === sp).reduce((t, e) => t + e.amount, 0));
    const name = sp || 'כללי';
    if (ms.length && unlinked > 0 && msOpen > 0) warnings.push('תשלומים ל' + name + ' בסך ₪' + unlinked + ' לא שויכו לאבן דרך — בטאב הוצאות: ✏️ ← בחרו אבן דרך. עד אז אבני הדרך נשארות "טרם שולם".');
    if (contracts > 0 && scheduled > contracts + 0.005) warnings.push('לוח התשלומים של ' + name + ' (₪' + scheduled + ') גבוה מסך החוזים שלו (₪' + contracts + ')');
    return { supplier: sp, name, contracts, paid, left, scheduled, msOpen, unlinked, diff: r2(scheduled - contracts),
      match: ms.length > 0 && Math.abs(scheduled - contracts) < 0.005, milestones: ms };
  });
  const spent = r2(exps.reduce((t, e) => t + e.amount, 0));
  budget = r2(budget); dueNow = r2(dueNow);
  const cash = r2((collected || 0) - spent);
  const toPay = r2(lines.reduce((t, l) => t + Math.max(0, l.left), 0));
  if (budget > 0 && target > 0 && budget > target + 0.005) warnings.push('התקציב (₪' + budget + ') גבוה מיעד הגבייה (₪' + r2(target) + ') — חסרים ₪' + r2(budget - target));
  if (dueNow > 0) warnings.push('אבני דרך שהגיע מועדן ולא שולמו: ₪' + dueNow + (dueNow > cash ? ' — יותר מהיתרה בקופת הפרויקט (₪' + cash + ')' : ''));
  if (cash < 0) warnings.push('שולם לספקים יותר ממה שנגבה מה' + getLabels((d && d.config) || {}).persons + ' — הפער (₪' + r2(-cash) + feeText((d && d.config) || {}, ') יצא מקופת הוועד'));
  upcoming.sort((a, b) => a.month < b.month ? -1 : a.month > b.month ? 1 : 0);
  const next = upcoming.length ? upcoming[0] : null;
  const expenses = exps.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.at || '').localeCompare(a.at || '')).map(e => {
    const l = e.lineId ? lineOf(e.lineId) : null;
    const m = e.milestoneId ? msOf(e.milestoneId) : null;
    return Object.assign({}, e, { lineLabel: l ? l.label : '', milestoneLabel: m ? m.label : '' });
  });
  return {
    collected: r2(collected || 0), target: r2(target || 0), spent, cash, budget, toPay, dueNow, unassigned: r2(unassigned),
    next: next ? { month: next.month, amount: next.amount, label: next.label, short: next.amount > cash } : null,
    lines, schedule, suppliers, expenses, warnings: L.closed ? [] : warnings, methods: PLE_METHODS.slice(), updatedAt: L.updatedAt,
    closed: L.closed || null,   // v2.14.111 — {at, decision, label, note, figures}; warnings hidden once closed
    empty: L.lines.length === 0 && L.schedule.length === 0 && exps.length === 0
  };
}

// ══ v2.14.112 — 📅 תזרים, connected to the collection (Tal 13.12: "לא מציג תמונה אמיתית") ══
// From the project's FIRST month (not the active month): each month shows what was ACTUALLY
// collected (the collection report's own per-month cell, crExtraMonth) and, from the active
// month on, what is still expected (planMonths). Expenses: actual (by expense date) + open
// milestones (past due → active month). Running balance from 0 at the start.
// Σ collected (+ any reconciling amount, e.g. paid before a migration) = summary.paid, so the
// table adds up to the top line: נגבה + צפוי = יעד.
function projectPaidMonths(d, t, acc, startMonth, mkNow) {
  const out = {};
  const c = { mkNow, sentLogFloor: crMonthAdd(mkNow, -11), closed: new Set(d.closedMonths || []), closedExtra: new Set(d.closedMonthsExtra || []) };
  const from = /^\d{4}-\d{2}$/.test(String(startMonth || '')) && startMonth < mkNow ? startMonth : mkNow;
  for (let m = from; m <= mkNow; m = crMonthAdd(m, 1)) {
    const cell = crExtraMonth(d, t, acc, m, c);
    if (cell && cell.paid > 0) out[m] = cell.paid;
  }
  return out;
}

// rows = projectStatusView rows (planMonths, paidMonths, startMonth); L = projectLedgerView;
// collected = summary.paid (the top line).
function projectCashflowView(rows, L, mkNow, collected) {
  const r2 = n => Math.round(n * 100) / 100;
  const paid = {}, exp = {}, spent = {}, due = {}, dueItems = {};
  let prior = 0, first = mkNow, last = mkNow;
  const seen = m => { if (m < first) first = m; if (m > last) last = m; };
  (rows || []).forEach(r => {
    if (r.startMonth) seen(r.startMonth < mkNow ? r.startMonth : mkNow);
    const pm = r.paidMonths || {};
    Object.keys(pm).forEach(m => { paid[m] = (paid[m] || 0) + pm[m]; seen(m); });
    const pl = r.planMonths || { prior: 0, months: {} };
    prior += pl.prior || 0;
    Object.keys(pl.months || {}).forEach(m => { exp[m] = (exp[m] || 0) + pl.months[m]; seen(m); });
  });
  ((L && L.expenses) || []).forEach(e => { const m = String(e.date || '').slice(0, 7); if (/^\d{4}-\d{2}$/.test(m)) { spent[m] = (spent[m] || 0) + e.amount; } });
  let undatedOut = 0;
  const undatedItems = [];
  // v2.14.116 — per supplier: his schedule's open milestones; contract money not covered by any
  // milestone → "ללא מועד"
  ((L && L.suppliers) || []).forEach(sp => {
    sp.milestones.forEach(m => {
      if (!(m.open > 0)) return;
      if (!m.month) { undatedOut += m.open; undatedItems.push(sp.name + ' · ' + m.label); return; }
      const mk = m.month < mkNow ? mkNow : m.month;
      due[mk] = (due[mk] || 0) + m.open;
      (dueItems[mk] = dueItems[mk] || []).push(sp.name + ' · ' + m.label + (m.month < mkNow ? ' (מועד עבר)' : ''));
      seen(mk);
    });
    const rest = r2(sp.left - sp.msOpen);
    if (rest > 0) { undatedOut += rest; undatedItems.push(sp.name + ' · יתרת חוזים בלי אבן דרך'); }
  });
  // expenses dated before the first month count in the first month
  Object.keys(spent).forEach(m => { if (m < first) { spent[first] = (spent[first] || 0) + spent[m]; delete spent[m]; } else seen(m); });
  const sumPaid = r2(Object.keys(paid).reduce((s, m) => s + paid[m], 0));
  const adjust = r2((collected || 0) - sumPaid);   // e.g. paid before a migration / opening credit
  const months = [];
  let bal = 0, firstShort = null, balanceNow = 0;
  for (let m = first; m <= last && months.length < 72; m = crMonthAdd(m, 1)) {
    const p = r2((paid[m] || 0) + (m === first ? adjust : 0));
    const x = m >= mkNow ? r2((exp[m] || 0) + (m === mkNow ? prior : 0)) : 0;
    const s = r2(spent[m] || 0), o = r2(due[m] || 0);
    if (m === mkNow) balanceNow = r2(bal + p - s);
    bal = r2(bal + p + x - s - o);
    const short = bal < 0;
    if (short && m >= mkNow && !firstShort) firstShort = { month: m, amount: r2(-bal) };
    months.push({ month: m, past: m < mkNow, current: m === mkNow, paid: p, expected: x, prior: m === mkNow ? r2(prior) : 0,
      spent: s, due: o, items: dueItems[m] || [], balance: bal, short });
  }
  const tot = k => r2(months.reduce((s, x) => s + x[k], 0));
  const totals = { paid: tot('paid'), expected: tot('expected'), spent: tot('spent'), due: tot('due') };
  totals.income = r2(totals.paid + totals.expected);
  totals.out = r2(totals.spent + totals.due);
  return { first, months, totals, adjust, prior: r2(prior), balanceNow,
    undated: { amount: r2(undatedOut), items: undatedItems },
    end: bal, endAfterUndated: r2(bal - undatedOut), firstShort,
    shortAfterUndated: !firstShort && r2(bal - undatedOut) < 0 ? r2(undatedOut - bal) : 0 };
}

// ══ v2.14.111 — 🏁 project close: a recorded decision (no money moves) ══
const PLE_CLOSE = {
  surplus: [['credit_members', 'זיכוי לדיירים — יתרת זכות'], ['refund', 'החזר כספי לדיירים'], ['to_vaad', 'העברה לקופת הוועד']],
  deficit: [['collect_more', 'גבייה נוספת מהדיירים'], ['from_vaad', 'מימון מקופת הוועד']],
  balanced: [['balanced', 'מאוזן — אין יתרה']]
};

// The close preview from the live status view: figures, which decisions fit the balance, and
// what is still open (members owing, suppliers to pay) — shown, never blocking.
function planProjectClose(view) {
  const L = view.ledger, s = view.summary;
  const kind = L.cash > 0.005 ? 'surplus' : (L.cash < -0.005 ? 'deficit' : 'balanced');
  const open = [];
  if (s.remaining > 0) open.push('דיירים עוד חייבים לפרויקט ₪' + s.remaining + ' (הגבייה ממשיכה גם אחרי הסגירה)');
  if (L.toPay > 0) open.push('נותר לשלם לספקים לפי החוזים ₪' + L.toPay);
  return { ok: true, kind, options: PLE_CLOSE[kind].map(o => ({ id: o[0], label: o[1] })),
    figures: { collected: L.collected, spent: L.spent, cash: L.cash, budget: L.budget, target: L.target, remaining: s.remaining, toPay: L.toPay },
    open };
}

// POST /api/project-ledger/:tplId — {op:'lines', lines} | {op:'add', expense} | {op:'update', id, expense} | {op:'delete', id}.
// Returns {ok, ledger (the stored object), error?, warnings?}. Never touches anything but d.projectLedgers.
function applyProjectLedgerOp(d, tplId, body) {
  const b = body || {};
  const tpl = (d.accountTemplates || []).find(t => t && t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות' };
  if (!isProjectTpl(tpl)) return { ok: false, error: 'זה לא חשבון פרויקט' };
  const L = pleLedgerOf(d, tplId);
  const next = { lines: L.lines.slice(), schedule: L.schedule.slice(), expenses: L.expenses.slice(), closed: L.closed };   // v2.14.116 + schedule
  let warnings = [];
  // v2.14.111 — a closed project is read-only until "פתיחה מחדש"
  if (L.closed && b.op !== 'reopen') return { ok: false, error: 'הפרויקט סגור — לחצו "פתיחה מחדש" כדי לשנות' };
  if (b.op === 'close') {
    const view = projectStatusView(d, tplId);
    const plan = planProjectClose(view);
    if (b.dryRun !== false) return Object.assign({ dryRun: true }, plan);
    const opt = plan.options.find(o => o.id === b.decision);
    if (!opt) return { ok: false, error: 'בחרו החלטה שמתאימה ליתרה (' + plan.options.map(o => o.label).join(' / ') + ')' };
    next.closed = { at: new Date().toISOString(), decision: opt.id, label: opt.label, kind: plan.kind, note: pleText(b.note, PLE_MAX.note), figures: plan.figures };
  } else if (b.op === 'reopen') {
    if (!L.closed) return { ok: false, error: 'הפרויקט לא סגור' };
    next.closed = null;
    next.reopened = { at: new Date().toISOString(), was: L.closed };
  } else if (b.op === 'lines') {
    const s = pleSanitizeLines(Array.isArray(b.schedule) ? { lines: b.lines, schedule: b.schedule } : b.lines, L);   // v2.14.116
    if (!s.ok) return { ok: false, error: s.errors.join(' · '), errors: s.errors };
    next.lines = s.lines; next.schedule = s.schedule; warnings = s.warnings;
  } else if (b.op === 'add') {
    if (next.expenses.length >= PLE_MAX.expenses) return { ok: false, error: 'הגעתם למספר ההוצאות המרבי בפרויקט' };
    const s = pleSanitizeExpense(b.expense, L, null);
    if (!s.ok) return s;
    if (s.exp.source === 'bank') {
      const owner = pleBankKeyOwner(d, s.exp.bankKey);
      if (owner) {
        const ot = (d.accountTemplates || []).find(t => t && t.id === owner);
        return { ok: false, error: 'השורה הזו כבר משויכת לפרויקט "' + (ot ? crAccountKey(ot.label) : owner) + '"' };
      }
    }
    next.expenses.push(s.exp);
  } else if (b.op === 'update' || b.op === 'delete') {
    const i = next.expenses.findIndex(e => e && e.id === b.id);
    if (i < 0) return { ok: false, error: 'ההוצאה לא נמצאה — רעננו את המסך' };
    if (b.op === 'delete') next.expenses.splice(i, 1);
    else {
      const s = pleSanitizeExpense(b.expense, L, next.expenses[i]);
      if (!s.ok) return s;
      next.expenses[i] = s.exp;
    }
  } else return { ok: false, error: 'פעולה לא מוכרת' };
  if (!next.closed) delete next.closed;
  if (!next.reopened && L.reopened) next.reopened = L.reopened;   // keep the last reopen trace
  next.updatedAt = new Date().toISOString();
  const all = Object.assign({}, (d.projectLedgers && typeof d.projectLedgers === 'object') ? d.projectLedgers : {});
  all[tplId] = next;
  d.projectLedgers = all;
  return { ok: true, ledger: next, warnings };
}

// Hidden after "הושלם" (ק6): portal, payments tab, messages (nothing owed). Kept in reports.
function projectHidden(d, t, acc, mk, em) {
  if (!accIsProject(d, acc)) return false;
  const v = projectMemberView(d, t, acc, mk, em);
  return !!(v && v.status === 'done');
}

// ── "👥 החל על דיירים" of a project (POST /api/account-templates/:id/project-apply) ──
// body.rows = { tid: {include, total, installments, startMonth} } — absent = the defaults.
function planProjectApply(d, tplId, body) {
  body = body || {};
  const r2 = n => Math.round(n * 100) / 100;
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const tpl = templates.find(t => t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות — שמרו את ההגדרות ונסו שוב' };
  if (!isProjectTpl(tpl)) return { ok: false, error: 'זה לא חשבון פרויקט' };
  const P = projectSanitize(tpl.project);
  const mkNow = getMonthKey(d.config || {});
  const defStart = P.startMonth && P.startMonth > mkNow ? P.startMonth : mkNow;
  const inRows = (body.rows && typeof body.rows === 'object') ? body.rows : {};
  const k = tplNameKey(tpl.label);
  const rows = [], already = [], conflicts = [];
  for (const t of (d.tenants || [])) {
    const tid = String(t.id), name = t.name || tid;
    if (accLinkedToTemplate(t, tpl, templates)) { already.push({ tid, name }); continue; }
    if ((t.extraAccounts || []).some(a => a && tplNameKey(a.label) === k)) { conflicts.push({ tid, name }); continue; }
    const inp = (inRows[tid] && typeof inRows[tid] === 'object') ? inRows[tid] : {};
    const include = inp.include === undefined ? t.suspended !== true : inp.include === true;
    const totalIn = inp.total !== undefined && inp.total !== null && inp.total !== '' ? parseFloat(inp.total) : (P.defaultTotal || null);
    const nIn = inp.installments !== undefined && inp.installments !== null && inp.installments !== '' ? Number(inp.installments) : P.defaultInstallments;
    const start = inp.startMonth ? String(inp.startMonth) : defStart;
    const row = { tid, name, unit: t.aptNumber || t.propertyLabel || '', suspended: t.suspended === true, include,
      total: totalIn === null || !isFinite(totalIn) ? null : r2(totalIn), installments: nIn, startMonth: start };
    if (include) {
      const v = projectValidate(d, totalIn, nIn, start);
      if (!v.ok) row.error = v.error;
      else {
        Object.assign(row, { base: v.base, last: v.last, endMonth: v.endMonth });
        row.scheduleText = projectScheduleText(d, { amountTariffs: projectIntervals(start, v.total, v.n) }, start);
      }
    }
    rows.push(row);
  }
  const ok = rows.filter(r => r.include && !r.error);
  return { ok: true, tplId: tpl.id, label: crAccountKey(tpl.label), mkNow, defaults: { startMonth: defStart, installments: P.defaultInstallments, total: P.defaultTotal || null },
    rows, already, conflicts, add: ok.length, errors: rows.filter(r => r.include && r.error).length,
    sumTotal: r2(ok.reduce((s, r) => s + r.total, 0)) };
}

// Commit: re-checks the link (belt) → idempotent. Writes ONLY tenant.extraAccounts definitions.
function commitProjectApply(d, plan) {
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const tpl = templates.find(t => t.id === plan.tplId);
  if (!tpl || !isProjectTpl(tpl)) return { added: 0 };
  const mkNow = getMonthKey(d.config || {});
  let added = 0;
  for (const r of plan.rows) {
    if (!r.include || r.error) continue;
    const t = (d.tenants || []).find(x => String(x.id) === r.tid);
    if (!t || accLinkedToTemplate(t, tpl, templates)) continue;
    const acc = accFromTemplate(tpl, t, mkNow);
    acc.amountTariffs = projectIntervals(r.startMonth, r.total, r.installments);
    acc.project = { total: r.total, installments: r.installments, startMonth: r.startMonth };
    acc.amount = Math.round(extraAmountForMonth(d, acc, mkNow) * 100) / 100;   // mirror of the active month (display)
    if (!Array.isArray(t.extraAccounts)) t.extraAccounts = [];
    t.extraAccounts.push(acc);
    added++;
  }
  return { added };
}

// ── Change one member's schedule (POST /api/tenant-accounts/:tid/:accId/project) ──
// Spec: the balance to plan = total − what was CHARGED in the months before the change;
// the change starts in the active month, or the next one when the active month is already
// paid (ג4-B); the past never changes. Unpaid charges stay as carried debt (not re-planned).
// body: {total?, installments, startMonth?}
function planProjectChange(d, tid, accId, body) {
  body = body || {};
  const r2 = n => Math.round(n * 100) / 100;
  const t = (d.tenants || []).find(x => String(x.id) === String(tid));
  if (!t) return { ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' };
  const acc = (t.extraAccounts || []).find(a => a && String(a.id) === String(accId));
  if (!acc) return { ok: false, error: 'החשבון לא נמצא' };
  if (!accIsProject(d, acc)) return { ok: false, error: 'זה לא חשבון פרויקט' };
  if (acc.active === false) return { ok: false, error: 'החשבון לא פעיל' };
  const mkNow = getMonthKey(d.config || {});
  const p = acc.project || {};
  const pStart = /^\d{4}-\d{2}$/.test(String(p.startMonth || '')) ? String(p.startMonth) : null;
  const paidNow = extraPaidInMonth(d, tid, acc, mkNow);
  const minFrom = paidNow ? crMonthAdd(mkNow, 1) : mkNow;
  let from = minFrom;
  if (body.startMonth) {
    from = String(body.startMonth);
    if (from < minFrom) return { ok: false, error: paidNow ? 'החודש הפעיל כבר שולם — השינוי ייכנס מ-' + extraFmtMonth(minFrom) : 'לא ניתן לשנות חודש שעבר — העבר לא משתנה' };
  } else if (pStart && pStart > from) from = pStart;
  const v = extraValidateFromMonth(d, from);
  if (!v.ok) return v;
  let chargedBefore = 0, before = 0;
  if (pStart) for (let m = pStart; m < from; m = crMonthAdd(m, 1)) {
    const a = extraAmountForMonth(d, acc, m);
    if (a > 0) { chargedBefore += a; before++; }
  }
  chargedBefore = r2(chargedBefore);
  const total = body.total !== undefined && body.total !== null && body.total !== '' ? r2(parseFloat(body.total)) : r2(parseFloat(p.total) || 0);
  if (!(isFinite(total) && total > 0)) return { ok: false, error: 'סך לא תקין' };
  const remaining = r2(total - chargedBefore);
  if (remaining < 0) return { ok: false, error: 'כבר חויבו ₪' + chargedBefore + ' — יותר מהסך החדש' };
  const n = Number(body.installments);
  if (remaining > 0) {
    if (!(Number.isInteger(n) && n >= 1 && n <= PROJECT_MAX_INSTALLMENTS)) return { ok: false, error: 'מספר תשלומים: 1 עד ' + PROJECT_MAX_INSTALLMENTS };
    if (!(projectSplitTotal(remaining, n).base >= 1)) return { ok: false, error: 'היתרה קטנה ממספר התשלומים — בחרו פחות תשלומים' };
  }
  const seed = Array.isArray(acc.amountTariffs) && acc.amountTariffs.length ? acc.amountTariffs : [{ rate: 0, startDate: '2000-01-01', endDate: null }];
  // extraIntervalsFrom closes the covering interval at `from` and drops later ones; its own
  // opened entry is replaced by the new segments.
  const intervals = extraIntervalsFrom(seed, { rate: 0 }, from).slice(0, -1).concat(projectSegments(from, remaining, remaining > 0 ? n : 1));
  const project = { total, installments: before + (remaining > 0 ? n : 0), startMonth: pStart && pStart < from ? pStart : from };
  const sim = Object.assign({}, acc, { amountTariffs: intervals });
  return { ok: true, tid: String(t.id), accId: acc.id, name: t.name || String(t.id), from, paidNow, total, chargedBefore, remaining,
    installments: remaining > 0 ? n : 0, scheduleText: projectScheduleText(d, sim, from), intervals, project };
}

function commitProjectChange(d, plan) {
  const t = (d.tenants || []).find(x => String(x.id) === plan.tid);
  const acc = t && (t.extraAccounts || []).find(a => a && a.id === plan.accId);
  if (!acc) return { changed: false };
  const before = JSON.stringify([acc.amountTariffs, acc.project]);
  acc.amountTariffs = plan.intervals;
  acc.project = plan.project;
  acc.amount = Math.round(extraAmountForMonth(d, acc, getMonthKey(d.config || {})) * 100) / 100;
  return { changed: before !== JSON.stringify([acc.amountTariffs, acc.project]) };
}

// ══ v2.14.87 (P1ב) — move the project part of the ועד opening debt into a project account ══
// Locked with Tal 10.11.2026 (נ1–נ6): a one-time, single-building tool. Per ticked member:
// main openingDebt −= part; a project account is created with the FULL total, the schedule
// spread on `part` only, and paidBefore = total − part (what was already paid / credited the
// old way). נ1 — a CONSCIOUS exception to "only the close writes openingDebt" (like the
// tenants file): preview first, logged in d.projectMigrations (before/after per member).
// נ2 — a member with a ועד surplus in the ACTIVE month (money that may belong to the project
// and is not closed yet) is flagged and not ticked by default. נ3 — ticked by default: debt > 0,
// not suspended, no surplus flag. נ4 — one-level undo, blocked after a close / any change.
// Nothing here writes sentLog or paymentHistory.

// What the member did NOT pay of the main account in the last CLOSED month (it sits in the
// opening debt and is ועד, not project). Used only for the suggestion — the operator edits.
function projectMigrateUnpaidLast(d, t, mkNow) {
  const last = crMonthAdd(mkNow, -1);
  if (!(Array.isArray(d.closedMonths) && d.closedMonths.includes(last))) return 0;
  if (t.suspended === true || crSuspendedIn(t, last)) return 0;   // a suspended member is not charged at the close
  const hist = (d.paymentHistory || {})[String(t.id)] || [];
  const rec = hist.find(r => r && r.month === last && r.type !== 'wa_sent');
  const r2 = n => Math.round(n * 100) / 100;
  if (rec && rec.paid === true) {
    if (!rec.shortfallBanked) return 0;
    return Math.max(0, r2((parseFloat(rec.amount) || 0) - (parseFloat(rec.paidAmount ?? rec.amount) || 0)));
  }
  const fb = parseFloat(t.customAmount || (d.config && d.config.amount)) || 0;
  return r2(getExpectedAmount(hist, last, resolveTariffRate(t, d.defaultTariffs || [], last, fb)));
}

// נ2 — a ועד payment above this month's charge, not closed yet (could be project money).
function projectMigrateSurplusNow(d, t, mkNow, emNow) {
  const paid = parseSentLogAmount((d.sentLog || {})[String(t.id) + '_' + emNow]);
  if (!(paid > 0)) return 0;
  const hist = (d.paymentHistory || {})[String(t.id)] || [];
  const fb = parseFloat(t.customAmount || (d.config && d.config.amount)) || 0;
  const charge = getExpectedAmount(hist, mkNow, paymentRateForMonth(t, d.defaultTariffs || [], mkNow, fb));
  return Math.max(0, Math.round((paid - charge) * 100) / 100);
}

// body.rows = { tid: {include, part, total, installments, startMonth} } — absent = suggestions.
function planProjectMigrate(d, tplId, body) {
  body = body || {};
  const r2 = n => Math.round(n * 100) / 100;
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const tpl = templates.find(t => t.id === tplId);
  if (!tpl) return { ok: false, error: 'החשבון לא נמצא בהגדרות — שמרו את ההגדרות ונסו שוב' };
  if (!isProjectTpl(tpl)) return { ok: false, error: 'זה לא חשבון פרויקט' };
  const P = projectSanitize(tpl.project);
  if (!P.defaultTotal) return { ok: false, error: 'קבעו \"סך ל' + getLabels((d && d.config) || {}).person + '\" בהגדרת הפרויקט ושמרו — הוא הבסיס להצעה' };
  const mkNow = getMonthKey(d.config || {}), emNow = getEffectiveMonth(d.config || {});
  const defStart = P.startMonth && P.startMonth > mkNow ? P.startMonth : mkNow;
  const inRows = (body.rows && typeof body.rows === 'object') ? body.rows : {};
  const k = tplNameKey(tpl.label);
  const rows = [], already = [];
  for (const t of (d.tenants || [])) {
    const tid = String(t.id), name = t.name || tid;
    const od = r2(parseFloat(t.openingDebt) || 0);
    if (accLinkedToTemplate(t, tpl, templates) || (t.extraAccounts || []).some(a => a && tplNameKey(a.label) === k)) { if (od > 0) already.push({ tid, name }); continue; }
    if (!(od > 0)) continue;
    const inp = (inRows[tid] && typeof inRows[tid] === 'object') ? inRows[tid] : {};
    const unpaidLast = projectMigrateUnpaidLast(d, t, mkNow);
    const surplusNow = projectMigrateSurplusNow(d, t, mkNow, emNow);
    const has = v => v !== undefined && v !== null && v !== '';
    const total = has(inp.total) ? r2(parseFloat(inp.total)) : P.defaultTotal;
    const suggest = r2(Math.max(0, Math.min(od - unpaidLast, total)));
    const part = has(inp.part) ? r2(parseFloat(inp.part)) : suggest;
    const n = has(inp.installments) ? Number(inp.installments) : P.defaultInstallments;
    const start = inp.startMonth ? String(inp.startMonth) : defStart;
    const include = inp.include === undefined ? (t.suspended !== true && !(surplusNow > 0) && suggest > 0) : inp.include === true;
    const row = { tid, name, unit: t.aptNumber || t.propertyLabel || '', suspended: t.suspended === true, include,
      od, unpaidLast, surplusNow, suggest, part, total, installments: n, startMonth: start,
      leftVaad: isFinite(part) ? r2(od - part) : null, paidBefore: isFinite(part) && isFinite(total) ? r2(total - part) : null };
    if (include) {
      let err = null;
      if (!(isFinite(total) && total > 0)) err = 'סך לא תקין';
      else if (!(isFinite(part) && part > 0)) err = 'חלק הפרויקט חייב להיות גדול מ-0';
      else if (part > od) err = 'חלק הפרויקט גדול מחוב הפתיחה (₪' + od + ')';
      else if (part > total) err = 'חלק הפרויקט גדול מסך הפרויקט';
      if (!err) { const v = projectValidate(d, part, n, start); if (!v.ok) err = v.error; }
      if (err) row.error = err;
      else row.scheduleText = projectScheduleText(d, { amountTariffs: projectIntervals(start, part, n) }, start);
    }
    row.check = !!(row.include && !row.error && row.leftVaad > 0);   // ועד debt stays — look at it
    rows.push(row);
  }
  const ok = rows.filter(r => r.include && !r.error);
  return { ok: true, tplId: tpl.id, label: crAccountKey(tpl.label), mkNow, defaults: { total: P.defaultTotal, installments: P.defaultInstallments, startMonth: defStart },
    rows, already, add: ok.length, errors: rows.filter(r => r.include && r.error).length,
    sumPart: r2(ok.reduce((s, r) => s + r.part, 0)), sumTotal: r2(ok.reduce((s, r) => s + r.total, 0)) };
}

function commitProjectMigrate(d, plan, at) {
  const r2 = n => Math.round(n * 100) / 100;
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const tpl = templates.find(t => t.id === plan.tplId);
  if (!tpl || !isProjectTpl(tpl)) return { moved: 0 };
  const mkNow = getMonthKey(d.config || {});
  const log = [];
  for (const r of plan.rows) {
    if (!r.include || r.error) continue;
    const t = (d.tenants || []).find(x => String(x.id) === r.tid);
    if (!t || accLinkedToTemplate(t, tpl, templates)) continue;
    const odBefore = r2(parseFloat(t.openingDebt) || 0);
    if (odBefore !== r.od) continue;   // changed since the preview — skip (belt)
    const acc = accFromTemplate(tpl, t, mkNow);
    acc.amountTariffs = projectIntervals(r.startMonth, r.part, r.installments);
    acc.project = { total: r.total, installments: r.installments, startMonth: r.startMonth, paidBefore: r.paidBefore, migratedFromOpeningDebt: r.part };
    acc.amount = r2(extraAmountForMonth(d, acc, mkNow));
    if (!Array.isArray(t.extraAccounts)) t.extraAccounts = [];
    t.extraAccounts.push(acc);
    t.openingDebt = r2(odBefore - r.part);
    log.push({ tid: r.tid, name: r.name, accId: acc.id, odBefore, odAfter: t.openingDebt, part: r.part, total: r.total,
      sched: JSON.stringify([acc.amountTariffs, acc.project]) });
  }
  if (!log.length) return { moved: 0 };
  if (!Array.isArray(d.projectMigrations)) d.projectMigrations = [];
  d.projectMigrations.push({ id: 'pm_' + Date.now().toString(36), at: at || new Date().toISOString(), tplId: tpl.id, label: crAccountKey(tpl.label), mk: mkNow, rows: log });
  if (d.projectMigrations.length > 20) d.projectMigrations = d.projectMigrations.slice(-20);
  return { moved: log.length };
}

// נ4 — undo the LAST migration (one level). Blocked when a month was closed since, or
// anything the migration wrote changed afterwards (opening debt, the account, its schedule,
// a payment or reminder on it).
function planProjectMigrateUndo(d, tplId) {
  const list = Array.isArray(d.projectMigrations) ? d.projectMigrations : [];
  const last = list[list.length - 1];
  if (!last || last.undone === true) return { ok: false, error: 'אין העברה לביטול' };
  if (tplId && last.tplId !== tplId) return { ok: false, error: 'ההעברה האחרונה שייכת לפרויקט אחר (\"' + last.label + '\")' };
  const blocks = [];
  const closedAfter = (d.closedMonths || []).concat(d.closedMonthsExtra || []).some(m => String(m).slice(0, 7) >= last.mk);
  if (closedAfter) blocks.push('נסגר חודש מאז ההעברה');
  for (const r of last.rows) {
    const t = (d.tenants || []).find(x => String(x.id) === r.tid);
    const acc = t && (t.extraAccounts || []).find(a => a && a.id === r.accId);
    if (!t || !acc) { blocks.push(r.name + ': החשבון נמחק'); continue; }
    if (Math.round((parseFloat(t.openingDebt) || 0) * 100) / 100 !== r.odAfter) blocks.push(r.name + ': חוב הפתיחה שונה');
    if (JSON.stringify([acc.amountTariffs, acc.project]) !== r.sched) blocks.push(r.name + ': הלוח שונה');
    const ph = r.tid + '__acc__' + r.accId;
    if (((d.paymentHistory || {})[ph] || []).length || Object.keys(d.sentLog || {}).some(k2 => k2.startsWith(ph + '_')) || (parseFloat(acc.openingDebt) || 0) !== 0)
      blocks.push(r.name + ': נרשם תשלום או תזכורת');
  }
  return { ok: true, id: last.id, at: last.at, label: last.label, count: last.rows.length, canUndo: blocks.length === 0, blocks };
}

function commitProjectMigrateUndo(d, plan) {
  if (!plan.canUndo) return { undone: 0 };
  const last = d.projectMigrations[d.projectMigrations.length - 1];
  if (!last || last.id !== plan.id) return { undone: 0 };
  for (const r of last.rows) {
    const t = d.tenants.find(x => String(x.id) === r.tid);
    t.extraAccounts = (t.extraAccounts || []).filter(a => !(a && a.id === r.accId));
    t.openingDebt = r.odBefore;
  }
  last.undone = true;
  last.undoneAt = new Date().toISOString();
  return { undone: last.rows.length };
}

// ════════════════════════════════════════════════════════════════
// v2.14.88 (P2) — a combined transfer: ועד + project (manual import + manual mark)
// ════════════════════════════════════════════════════════════════
// Locked with Tal (11.11.2026, supersedes spec ק2/ק3 and P2.1-B):
//   • a row whose note has a project keyword (e.g. "שיפוץ", "לובי") and does NOT
//     mention "ועד" → the whole row goes to the project, up to the member's project
//     balance. Keyword + "ועד" in the same note → the normal rule (לילך, 8.11).
//   • normal rule: ועד first (this month + old ועד debt, net of credit =
//     splitCurrentMonthDebt.owedNow), the remainder to the project (this installment,
//     arrears and prepayment) up to its balance; anything left → ועד credit.
//   • only the ACTIVE month, open in both closedMonths and closedMonthsExtra; a member
//     with no active, unsuspended project account with a balance → no split.
// READ-ONLY. The ועד part is written as an ordinary ועד payment (the PROTECTED close
// turns its surplus into the old-debt offset / credit, as today); the project part is
// written by writeProjectAllocations through POST /api/data (one save, so the import
// undo record covers both accounts). No protected function changes.
function projectKeywordList(tpl) {
  const raw = String((tpl && tpl.project && tpl.project.noteKeyword) || '');
  const out = [];
  raw.split(/[,;،]/).map(s => s.trim()).forEach(w => { if (w.length >= 2 && out.indexOf(w) < 0) out.push(w); });
  return out;
}

// A whole word, optionally behind ONE Hebrew prefix letter (ו ה ב ל מ ש כ): "לשיפוץ", "הלובי".
function noteHasProjectWord(note, words) {
  const s = String(note || '');
  if (!s || !Array.isArray(words)) return null;
  for (const w of words) {
    const esc = String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(?:^|[^\\u05D0-\\u05EAA-Za-z0-9])[והבלמשכ]?' + esc + '(?=[^\\u05D0-\\u05EAA-Za-z0-9]|$)').test(s)) return w;
  }
  return null;
}

function noteMentionsVaad(note) {
  return /ועד/.test(String(note || ''));
}

// The member's project account that can take money now (earliest start first), or why not.
function projectAllocAccount(d, t, mkNow, emNow) {
  const templates = Array.isArray(d.accountTemplates) ? d.accountTemplates : [];
  const accs = (t.extraAccounts || []).filter(a => a && accIsProject(d, a));
  if (!accs.length) return { reason: 'noProject' };
  const live = accs.filter(a => a.active !== false && a.suspended !== true);
  if (!live.length) return { reason: 'suspended' };
  const withView = live.map(a => ({ acc: a, tpl: accTemplateFor(a, templates), view: projectMemberView(d, t, a, mkNow, emNow) }))
    .filter(x => x.view && x.view.remaining > 0);
  if (!withView.length) return { reason: 'done' };
  withView.sort((a, b) => String((a.acc.project || {}).startMonth || '') < String((b.acc.project || {}).startMonth || '') ? -1 : 1);
  return withView[0];
}

// rows: [{amount, note}] — the member's rows that land in month `mk` (one bucket).
function planProjectAllocation(d, t, rows, mk) {
  const r2 = n => Math.round(n * 100) / 100;
  const cfg = d.config || {};
  const mkNow = getMonthKey(cfg), emNow = getEffectiveMonth(cfg);
  const list = (Array.isArray(rows) ? rows : []).map(r => ({ amount: r2(parseFloat(r && r.amount) || 0), note: String((r && r.note) || '') }))
    .filter(r => r.amount > 0);
  const total = r2(list.reduce((s, r) => s + r.amount, 0));
  const out = { tenantId: t.id, name: t.name || '', month: mk || mkNow, total, split: false, vaad: total, project: 0,
    reason: '', keywordIgnored: false, keyword: '', keywordWithVaad: false };
  if (!(total > 0)) { out.reason = 'noAmount'; return out; }
  // a project keyword in a note of a member with no usable project → P2.5-A note
  const allWords = [];
  (d.accountTemplates || []).forEach(tp => { if (isProjectTpl(tp)) projectKeywordList(tp).forEach(w => { if (allWords.indexOf(w) < 0) allWords.push(w); }); });
  const anyKw = list.map(r => noteHasProjectWord(r.note, allWords)).filter(Boolean)[0] || '';
  if ((mk || mkNow) !== mkNow) { out.reason = 'notActiveMonth'; return out; }
  if ((Array.isArray(d.closedMonths) && d.closedMonths.includes(mkNow)) ||
      (Array.isArray(d.closedMonthsExtra) && d.closedMonthsExtra.includes(mkNow))) { out.reason = 'closed'; return out; }
  const pick = projectAllocAccount(d, t, mkNow, emNow);
  if (!pick.acc) { out.reason = pick.reason; if (anyKw) { out.keywordIgnored = true; out.keyword = anyKw; } return out; }
  const words = projectKeywordList(pick.tpl);
  let kwAmount = 0, kwWord = '', kwVaad = false;
  list.forEach(r => {
    const w = noteHasProjectWord(r.note, words);
    if (!w) return;
    if (noteMentionsVaad(r.note)) { kwVaad = true; return; }
    kwAmount = r2(kwAmount + r.amount); kwWord = kwWord || w;
  });
  const live = t.customAmount || cfg.amount || 300;
  const charge = paymentRateForMonth(t, d.defaultTariffs, mkNow, live);
  const vaadOwed = r2(Math.max(0, splitCurrentMonthDebt(d, t, mkNow, emNow, undefined, charge).owedNow));
  const projRem = r2(pick.view.remaining);
  const p1 = r2(Math.min(kwAmount, projRem));
  const rest = r2(total - p1);
  const v1 = r2(Math.min(rest, vaadOwed));
  const p2 = r2(Math.max(0, Math.min(rest - v1, projRem - p1)));
  const project = r2(p1 + p2);
  Object.assign(out, {
    accId: pick.acc.id, accLabel: pick.acc.label || '', vaadOwed, projectRemaining: projRem,
    keyword: kwWord || (kwVaad ? (words.find(w => list.some(r => noteHasProjectWord(r.note, [w]))) || '') : ''),
    keywordWithVaad: kwVaad && !kwAmount, keywordAmount: kwAmount
  });
  if (!(project > 0)) { out.reason = 'noRemainder'; return out; }
  out.split = true;
  out.project = project;
  out.vaad = r2(total - project);
  out.credit = r2(Math.max(0, out.vaad - vaadOwed));
  return out;
}

// POST /api/data { projectAllocations } — checked against the state ON DISK (`pre`) and the
// POSTED sentLog. Every allocation must still fit: sum, project ≤ balance, active open month,
// a live project account, and the ועד key holds exactly the ועד part. Returns {ok, error}.
function validateProjectAllocations(pre, postedSentLog, allocs) {
  const r2 = n => Math.round(n * 100) / 100;
  const cfg = pre.config || {};
  const mkNow = getMonthKey(cfg), emNow = getEffectiveMonth(cfg);
  if (!Array.isArray(allocs)) return { ok: false, error: 'פיצול פרויקט: נתונים לא תקינים' };
  if (!postedSentLog || typeof postedSentLog !== 'object') return { ok: false, error: 'פיצול פרויקט: חסר sentLog' };
  if ((Array.isArray(pre.closedMonths) && pre.closedMonths.includes(mkNow)) ||
      (Array.isArray(pre.closedMonthsExtra) && pre.closedMonthsExtra.includes(mkNow))) return { ok: false, error: 'פיצול פרויקט: החודש הפעיל סגור' };
  const seen = new Set();
  for (const a of allocs) {
    const tid = String(a && a.tenantId);
    const t = (pre.tenants || []).find(x => String(x.id) === tid);
    if (!t) return { ok: false, error: 'פיצול פרויקט: ' + getLabels((pre && pre.config) || {}).person + ' לא נמצא' };
    if (seen.has(tid)) return { ok: false, error: 'פיצול פרויקט: ' + getLabels((pre && pre.config) || {}).person + ' מופיע פעמיים — ' + (t.name || tid) };
    seen.add(tid);
    if (a.month && a.month !== mkNow) return { ok: false, error: 'פיצול פרויקט: רק בחודש הפעיל — ' + (t.name || tid) };
    const total = r2(parseFloat(a.total)), vaad = r2(parseFloat(a.vaad)), project = r2(parseFloat(a.project));
    if (!(total > 0) || !(project > 0) || !(vaad >= 0) || r2(vaad + project) !== total) return { ok: false, error: feeText((pre && pre.config) || {}, 'פיצול פרויקט: ועד + פרויקט ≠ הסכום — ') + (t.name || tid) };
    const acc = (t.extraAccounts || []).find(x => x && x.id === a.accId);
    if (!acc || !accIsProject(pre, acc) || acc.active === false || acc.suspended === true) return { ok: false, error: 'פיצול פרויקט: חשבון הפרויקט לא פעיל — ' + (t.name || tid) };
    const view = projectMemberView(pre, t, acc, mkNow, emNow);
    if (!view || project > r2(view.remaining) + 0.005) return { ok: false, error: 'פיצול פרויקט: יותר מיתרת הפרויקט (₪' + (view ? view.remaining : 0) + ') — ' + (t.name || tid) };
    const key = tid + '_' + emNow;
    const before = (pre.sentLog || {})[key], after = postedSentLog[key];
    const kind = a.kind === 'manual' ? 'manual' : 'bank';
    if (kind === 'manual' && sentLogIsPayment(before)) return { ok: false, error: feeText((pre && pre.config) || {}, 'פיצול פרויקט: הוועד של החודש כבר סומן כשולם — ') + (t.name || tid) };
    if (vaad > 0) {
      const want = kind === 'manual' ? vaad : r2((parseSentLogAmount(before) || 0) + vaad);
      if (!sentLogIsPayment(after) || r2(parseSentLogAmount(after) || 0) !== want) return { ok: false, error: feeText((pre && pre.config) || {}, 'פיצול פרויקט: סכום הוועד לא תואם — ') + (t.name || tid) };
    } else if (String(after || '') !== String(before || '')) return { ok: false, error: feeText((pre && pre.config) || {}, 'פיצול פרויקט: הוועד היה אמור להישאר ללא שינוי — ') + (t.name || tid) };
  }
  return { ok: true };
}

// Writes the project part of each (validated) allocation into d.sentLog + d.paymentHistory,
// ADDING to what the account-month already holds (one record per account-month, as the
// extra-account import engine writes). Returns {sentLog: {key: value}} — the keys written.
function writeProjectAllocations(d, allocs, opts) {
  opts = opts || {};
  const r2 = n => Math.round(n * 100) / 100;
  const cfg = d.config || {};
  const mkNow = getMonthKey(cfg), emNow = getEffectiveMonth(cfg);
  const nowIso = opts.nowIso || new Date().toISOString();
  const today = nowIso.split('T')[0];
  const written = {};
  if (!d.sentLog) d.sentLog = {};
  if (!d.paymentHistory) d.paymentHistory = {};
  for (const a of allocs) {
    const tid = String(a.tenantId);
    const t = (d.tenants || []).find(x => String(x.id) === tid);
    const acc = t && (t.extraAccounts || []).find(x => x && x.id === a.accId);
    if (!acc) continue;
    const project = r2(parseFloat(a.project));
    const phKey = tid + '__acc__' + acc.id;
    const key = phKey + '_' + emNow;
    const paid = accumulatePaidAmount(d.sentLog[key], project);
    const manual = a.kind === 'manual';
    const payer = String(a.payerName || '');
    d.sentLog[key] = manual ? ('manual_paid_' + nowIso + '_amount_' + paid) : ('bank_import_' + nowIso + '_' + paid + '_payer_' + payer);
    written[key] = d.sentLog[key];
    if (!d.paymentHistory[phKey]) d.paymentHistory[phKey] = [];
    const rec = { month: mkNow, paid: true, amount: crSuspendedIn(acc, mkNow) ? 0 : extraAmountForMonth(d, acc, mkNow),
      paidAmount: paid, date: today, type: manual ? 'manual' : 'bank_import', name: t.name, payerName: payer,
      projectSplit: { total: r2(parseFloat(a.total)), vaad: r2(parseFloat(a.vaad)), project } };
    const i = d.paymentHistory[phKey].findIndex(r => r && r.month === mkNow);
    if (i >= 0) d.paymentHistory[phKey][i] = rec; else d.paymentHistory[phKey].push(rec);
  }
  return { sentLog: written };
}

// GET /api/validate-collection — READ-ONLY health report before billing (basic, 1א).
function validateCollection(d) {
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const tenants = d.tenants || [];
  const issues = [];
  const push = (code, severity, title, items, hint) => { if (items.length) issues.push({ code, severity, title, items, hint: hint || '' }); };
  // templates
  const seen = {}; templates.forEach(t => { const k = tplNameKey(t.label); (seen[k] = seen[k] || []).push(crAccountKey(t.label)); });
  push('dupTemplateNames', 'error', 'שם חשבון מופיע פעמיים בהגדרות', Object.values(seen).filter(v => v.length > 1).map(v => v[0]),
    'חשבונות בלי קישור לא יזוהו. תנו לכל חשבון שם ייחודי.');
  push('zeroTemplate', 'warn', 'חשבון בהגדרות עם סכום ₪0', templates.filter(t => (t.type || 'fixed') === 'fixed' && !isProjectTpl(t) && !((parseFloat(t.amount) || 0) > 0)).map(t => crAccountKey(t.label)));
  // required accounts missing
  templates.filter(t => t.requiredForAll === true).forEach(tpl => {
    push('missingRequired', 'error', 'חשבון חובה חסר: ' + crAccountKey(tpl.label),
      tenants.filter(t => !accLinkedToTemplate(t, tpl, templates)).map(t => t.name || String(t.id)),
      'השתמשו ב"👥 החל על ' + getLabels((d && d.config) || {}).persons + '" בהגדרות › חשבונות נוספים.');
  });
  const unlinked = [], nameOnly = [], zeroAcc = [], hidden = [], payerNoPhone = [], projNoSchedule = [];
  tenants.forEach(t => {
    const nm = t.name || String(t.id);
    (t.extraAccounts || []).forEach(a => {
      if (!a) return;
      const lbl = crAccountKey(a.label);
      const m = accTemplateFor(a, templates);
      if (templates.length && !m) unlinked.push(nm + ' · ' + lbl);
      else if (m && a.templateId !== m.id) nameOnly.push(nm + ' · ' + lbl);
      const odebt = parseFloat(a.openingDebt) || 0;
      const unpaidHist = (((d.paymentHistory || {})[String(t.id) + '__acc__' + a.id]) || []).some(r => r && !r.paid && r.type !== 'wa_sent');
      if (a.active === false) { if (odebt !== 0 || unpaidHist) hidden.push(nm + ' · ' + lbl + ' (₪' + odebt + ')'); return; }
      const proj = m && isProjectTpl(m);   // v2.14.86 (P1) — a project is ₪0 outside its schedule by design
      if (proj && !(a.project && a.project.startMonth && Array.isArray(a.amountTariffs) && a.amountTariffs.length)) projNoSchedule.push(nm + ' · ' + lbl);
      if (!proj && a.suspended !== true && (a.type || 'fixed') === 'fixed' && !(extraAmountForMonth(d, a, getMonthKey(d.config || {})) > 0)) zeroAcc.push(nm + ' · ' + lbl);
      if (a.payer === 'tenant' && !payerSlotResolve(d, t, 'tenant').phone) payerNoPhone.push(nm + ' · ' + lbl);
    });
  });
  push('hiddenDebt', 'error', 'חשבון "לא פעיל" עם יתרה — היתרה לא מוצגת ולא נגבית', hidden,
    'החזירו את החשבון לפעיל וסמנו "⏸ השהה גבייה" במקום — כך היתרה נשמרת ונראית.');
  push('zeroAccount', 'warn', 'חשבון פעיל עם סכום ₪0 — לא יחויב לעולם', zeroAcc);
  push('projectNoSchedule', 'warn', 'חשבון פרויקט בלי לוח תשלומים — לא יחויב', projNoSchedule,
    'פתחו 📊 מצב פרויקט ← ✏️ שנה לוח, וקבעו סך ומספר תשלומים.');
  push('unlinked', 'warn', 'חשבון ' + getLabels((d && d.config) || {}).person + ' שלא מקושר לאף חשבון בהגדרות', unlinked,
    'לא ייכלל ב"החל על ' + getLabels((d && d.config) || {}).persons + '" / "הסר מכולם". השוו את השם לשם שבהגדרות.');
  push('payerNoPhone', 'info', 'משלם = שוכר, אבל אין טלפון שוכר (נשלח לטלפון הראשי)', payerNoPhone);
  push('nameOnlyLink', 'info', 'מקושר לפי שם בלבד — יקושר קבוע בשמירה הבאה', nameOnly);
  push('memberNoPhone', 'warn', getLabels((d && d.config) || {}).person + ' בלי טלפון', tenants.filter(t => !String(t.phone || '').trim()).map(t => t.name || String(t.id)));
  const accounts = tenants.reduce((s, t) => s + ((t.extraAccounts || []).length), 0);
  return { ok: true, summary: { members: tenants.length, templates: templates.length, accounts,
    errors: issues.filter(i => i.severity === 'error').length, warnings: issues.filter(i => i.severity === 'warn').length }, issues };
}

// ── v2.14.75 (1ב) — tenants file: extra-account columns (פ9) ─────────────────
// Three columns per FIXED account definition: "<שם>" (שיוך/סטטוס), "<שם> – סכום",
// "<שם> – יתרת פתיחה" (+ v2.14.84 (1ב2) a 4th: "<שם> – משלם" = בעלים / שוכר). TRI-STATE: a missing column or an empty cell never touches
// anything; only an explicit value changes the account. Export → import is a no-op.
// Writes ONLY tenant.extraAccounts DEFINITIONS (create / amount / openingDebt /
// ⏸ / delete a CLEAN account). Never sentLog or paymentHistory. The opening balance
// is a definition, exactly like the main account's חוב_התחלתי in the same file.
function tfAccHeaders(tpl) {
  const L = crAccountKey(tpl && tpl.label);
  return [L, L + ' – סכום', L + ' – יתרת פתיחה', L + ' – משלם'];   // v2.14.84 (1ב2) — + payer
}

// Raw header → { tplId, field: 'status' | 'amount' | 'openingDebt' } or null.
// The longest matching definition name wins ("חשמל" vs "חשמל חניה").
function tfParseAccountHeader(raw, templates) {
  const h = String(raw == null ? '' : raw).replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!h) return null;
  const list = (Array.isArray(templates) ? templates : []).filter(t => t && t.id)
    .map(t => ({ tpl: t, k: tplNameKey(t.label) })).sort((a, b) => b.k.length - a.k.length);
  const SUFFIX = { 'סכום': 'amount', 'סכום חודשי': 'amount', 'תשלום': 'amount', 'תשלום חודשי': 'amount',
    'יתרת פתיחה': 'openingDebt', 'חוב התחלתי': 'openingDebt', 'יתרה': 'openingDebt',
    'שיוך': 'status', 'סטטוס': 'status',
    'משלם': 'payer', 'מי משלם': 'payer', 'payer': 'payer' };          // v2.14.84 (1ב2)
  for (const { tpl, k } of list) {
    if (h === k) return { tplId: tpl.id, field: 'status' };
    if (h.length > k.length && h.startsWith(k)) {
      const tail = h.slice(k.length);
      if (!/^[\s\-–—:_|/]/.test(tail)) continue;          // a separator is required
      const rest = tail.replace(/^[\s\-–—:_|/]+/, '').replace(/_/g, ' ').trim();
      if (SUFFIX[rest]) return { tplId: tpl.id, field: SUFFIX[rest] };
    }
  }
  return null;
}

// Status cell → {ok, value: 'active' | 'suspended' | 'none' | null(no change)} or {ok:false, error}.
function tfParseStatusCell(raw) {
  const v = String(raw == null ? '' : raw).trim().toLowerCase();
  if (v === '' || v === 'לא פעיל') return { ok: true, value: null };   // "לא פעיל" = what the export writes for an inactive account
  if (['פעיל', 'פעילה', 'כן', 'yes', 'y', 'v', '✓', '1', 'true', 'active'].includes(v)) return { ok: true, value: 'active' };
  if (['מושהה', 'מושהית', 'השהיה', 'מושעה', 'suspended', 'hold', 'pause', '⏸'].includes(v)) return { ok: true, value: 'suspended' };
  if (['לא', 'no', 'n', '0', 'false', 'הסר', 'ללא', 'none', 'x', '✗'].includes(v)) return { ok: true, value: 'none' };
  return { ok: false, error: 'ערך לא מזוהה ("' + String(raw).trim() + '") — פעיל / מושהה / לא' };
}

// v2.14.84 (1ב2) — payer cell → {ok, value: 'owner' | 'tenant' | null(no change)} or {ok:false, error}.
// Locked ת1-A: "בעלים" also accepts בעל/ת הבית, חבר/ה (kibbutz member = the owner). "דייר" is
// NOT accepted — in a ועד בית everybody is a דייר. One payer per account (ה13-A).
function tfParsePayerCell(raw) {
  const v = String(raw == null ? '' : raw).replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (v === '') return { ok: true, value: null };
  if (['בעלים', 'בעל הבית', 'בעלת הבית', 'בעל בית', 'חבר', 'חברה', 'owner'].includes(v)) return { ok: true, value: 'owner' };
  if (['שוכר', 'שוכרת', 'tenant', 'renter'].includes(v)) return { ok: true, value: 'tenant' };
  return { ok: false, error: 'ערך לא מזוהה ("' + String(raw).trim() + '") — בעלים / שוכר' };
}
// undefined (legacy) = בעלים (ת2-A)
function tfPayerLabel(p) {
  return p === 'tenant' ? 'שוכר' : 'בעלים';
}

// Money cell → {ok, value: number | null(no change)} or {ok:false, error}.
function tfParseMoneyCell(raw, allowNegative) {
  let s = String(raw == null ? '' : raw).trim();
  if (s === '') return { ok: true, value: null };
  s = s.replace(/[₪,\s\u200e\u200f]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return { ok: false, error: 'ערך לא מספרי' };
  const n = Math.round(parseFloat(s) * 100) / 100;
  if (!isFinite(n)) return { ok: false, error: 'ערך לא מספרי' };
  if (n < 0 && !allowNegative) return { ok: false, error: 'ערך שלילי לא מותר' };
  return { ok: true, value: n };
}

// ── v2.14.106 — tenants file: "בעלים" / "שוכר" columns (payer slots = links, v2.14.105) ──
// One pair per row (not per account — who pays each account is "<שם החשבון> – משלם").
// Cell: "עצמו" · a row's name · "name · unit" when the name is not unique · "#<id>" ·
// "אין" (renter only) · "(לא מקושר) …" (= the export of a legacy typed slot → no change) ·
// empty (no change). TRI-STATE like every account column. Links only — never copies details.
function tfSlotHeaders() { return ['בעלים', 'שוכר']; }
function tfSlotNorm(v) {
  return String(v == null ? '' : v).replace(/[‎‏‪-‮]/g, '').trim().replace(/\s+/g, ' ').toLowerCase();
}
// raw header → 'owner' | 'tenant' | null
function tfParseSlotHeader(raw) {
  const h = tfSlotNorm(raw).replace(/_/g, ' ');
  if (['בעלים', 'בעל הבית', 'owner'].includes(h)) return 'owner';
  if (['שוכר', 'שוכרים', 'tenant', 'renter'].includes(h)) return 'tenant';
  return null;
}
function tfRowUnit(r) { return String((r && (r.aptNumber || r.gushChelka || r.propertyLabel)) || '').trim(); }
// The text the export writes for a row: its name, or "name · unit" when the name is shared.
function tfRowRefText(rows, r) {
  const n = String(r.name || '').trim();
  const same = rows.filter(x => x && tfSlotNorm(x.name) === tfSlotNorm(n));
  if (same.length <= 1) return n;
  const u = tfRowUnit(r);
  const sameU = same.filter(x => tfSlotNorm(tfRowUnit(x)) === tfSlotNorm(u));
  return sameU.length <= 1 && u ? n + ' · ' + u : '#' + r.id;
}
// Export cell of a slot.
function tfSlotExportCell(d, t, which) {
  const v = payerSlotResolve(d, t, which);
  if (v.mode === 'self') return 'עצמו';
  if (v.mode === 'none') return 'אין';
  if (v.mode === 'missing') return '';
  if (v.mode === 'legacy') return '(לא מקושר) ' + (v.name || v.phone || v.email);
  const m = (d.tenants || []).find(x => x && String(x.id) === String(v.refId));
  return m ? tfRowRefText(d.tenants || [], m) : '';
}
// Building shows the two columns when it has account definitions or any slot is set.
function tfSlotColumnsOn(d) {
  if ((d.accountTemplates || []).some(t => t && t.id)) return true;
  return (d.tenants || []).some(t => t && ['owner', 'tenant'].some(w => { const v = payerSlotResolve(d, t, w); return v.mode !== 'none' && !v.implicit; }));
}
// Parse a cell against the candidate rows [{id, name, unit}] → {ok, value: null | 'self' |
// 'none' | '<id>'} or {ok:false, error}. selfId = the row's own id (a link to it = self).
function tfParseSlotCell(raw, which, cands, selfId) {
  const v = tfSlotNorm(raw);
  if (!v || v.startsWith('(לא מקושר)')) return { ok: true, value: null };
  if (['עצמו', 'הדייר עצמו', 'החבר עצמו', 'self'].includes(v)) return { ok: true, value: 'self' };
  if (['אין', 'ללא', 'none', '-', '—'].includes(v)) {
    return which === 'tenant' ? { ok: true, value: 'none' } : { ok: false, error: 'בעלים לא יכול להיות "אין" — כתבו "עצמו" או שם' };
  }
  let hits;
  if (/^#\S+$/.test(v)) hits = cands.filter(c => String(c.id) === v.slice(1));
  else if (v.indexOf('·') > -1) {
    const [n, u] = v.split('·').map(x => x.trim());
    hits = cands.filter(c => tfSlotNorm(c.name) === n && tfSlotNorm(c.unit) === u);
  } else hits = cands.filter(c => tfSlotNorm(c.name) === v);
  if (!hits.length) return { ok: false, error: '"' + String(raw).trim() + '" לא נמצא ברשימה' };
  if (hits.length > 1) return { ok: false, error: 'יש ' + hits.length + ' בשם "' + String(raw).trim() + '" — כתבו שם · ' + 'דירה (למשל "' + hits[0].name + ' · ' + (hits[0].unit || '?') + '")' };
  return { ok: true, value: String(hits[0].id) === String(selfId) ? 'self' : String(hits[0].id) };
}
// Short text of a slot for the preview line.
function tfSlotText(d, cands, which, val) {
  if (val === 'self') return 'עצמו';
  if (val === 'none') return 'אין';
  const c = cands.find(x => String(x.id) === String(val));
  return c ? c.name + (c.unit ? ' · ' + c.unit : '') : String(val);
}

// GET /api/tenant-file-accounts — the columns + each member's cells, for the export.
function tenantFileAccountExport(d) {
  const all = (d.accountTemplates || []).filter(t => t && t.id);
  const fixed = all.filter(t => (t.type || 'fixed') === 'fixed' && !isProjectTpl(t));   // v2.14.86 (P1) — a project is set in its own window, not in the file
  const headers = [];
  fixed.forEach(tpl => headers.push(...tfAccHeaders(tpl)));
  const slotsOn = tfSlotColumnsOn(d);                 // v2.14.106 — בעלים / שוכר after the account columns
  if (slotsOn) headers.push(...tfSlotHeaders());
  const byTenant = {};
  (d.tenants || []).forEach(t => {
    const row = [];
    fixed.forEach(tpl => {
      const a = accLinkedToTemplate(t, tpl, all);
      if (!a) { row.push('', '', '', ''); return; }
      row.push(a.active === false ? 'לא פעיל' : (a.suspended === true ? 'מושהה' : 'פעיל'));
      row.push(extraAmountForMonth(d, a, getMonthKey(d.config || {})));   // v2.14.76 — active month's amount
      row.push(Math.round((parseFloat(a.openingDebt) || 0) * 100) / 100);
      row.push(tfPayerLabel(a.payer));                                    // v2.14.84 (1ב2) — legacy undefined → בעלים
    });
    if (slotsOn) { row.push(tfSlotExportCell(d, t, 'owner'), tfSlotExportCell(d, t, 'tenant')); }   // v2.14.106
    byTenant[String(t.id)] = row;
  });
  return { ok: true, headers, templates: fixed.length, byTenant, slots: slotsOn };
}

// Dry plan. input = { headers: [raw account headers], rows: [{ row, tenantId|null, name,
// suspended, cells: [raw, aligned with headers] }] }. A row without tenantId is a NEW
// member (preview only): it is simulated with the "חובה לכל החברים" accounts it will get.
// The commit RE-PLANS against the stored data (never trusts a client plan) → idempotent.
function planTenantFileAccounts(d, input) {
  const r2 = n => Math.round(n * 100) / 100;
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const headers = (input && Array.isArray(input.headers)) ? input.headers : [];
  const rows = (input && Array.isArray(input.rows)) ? input.rows : [];
  const mk = getMonthKey(d.config || {});
  const cols = [], unknown = [], computed = [], duplicate = [], project = [];
  const slotCols = {};                                 // v2.14.106 — which → column index
  headers.forEach((h, idx) => {
    const name = String(h == null ? '' : h).trim();
    const sw = tfParseSlotHeader(h);
    if (sw) { if (slotCols[sw] !== undefined) duplicate.push(name); else slotCols[sw] = idx; return; }
    const p = tfParseAccountHeader(h, templates);
    if (!p) { if (name) unknown.push(name); return; }
    const tpl = templates.find(t => t.id === p.tplId);
    if ((tpl.type || 'fixed') !== 'fixed') { computed.push(name); return; }
    if (isProjectTpl(tpl)) { project.push(name); return; }   // v2.14.86 (P1)
    if (cols.some(c => c.tplId === p.tplId && c.field === p.field)) { duplicate.push(name); return; }
    cols.push({ idx, tplId: p.tplId, field: p.field, header: name, label: crAccountKey(tpl.label) });
  });
  const tplIds = [];
  cols.forEach(c => { if (!tplIds.includes(c.tplId)) tplIds.push(c.tplId); });
  const byId = new Map((d.tenants || []).map(t => [String(t.id), t]));
  const items = [], errors = [], warnings = [], slotItems = [];
  // v2.14.106 — candidate rows for בעלים / שוכר: stored rows (name / unit / phone as in the
  // FILE when the row is in it) + the file's new rows ('__new_<row>', preview only).
  let _slotCands = null;
  const slotCands = () => {
    if (_slotCands) return _slotCands;
    const inFile = new Map();
    rows.forEach(r => { if (r && r.tenantId !== undefined && r.tenantId !== null && r.tenantId !== '') inFile.set(String(r.tenantId), r); });
    _slotCands = (d.tenants || []).filter(Boolean).map(t => {
      const f = inFile.get(String(t.id));
      return { id: String(t.id), name: String((f && f.name) || t.name || ''), unit: (f && f.unit !== undefined) ? String(f.unit) : tfRowUnit(t), phone: (f && f.phone !== undefined) ? f.phone : t.phone };
    });
    rows.forEach(r => { if (r && !(r.tenantId !== undefined && r.tenantId !== null && r.tenantId !== '')) _slotCands.push({ id: '__new_' + r.row, name: String(r.name || ''), unit: String(r.unit || ''), phone: r.phone }); });
    return _slotCands;
  };
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const row = r.row, cells = Array.isArray(r.cells) ? r.cells : [];
    let t, isNew = false;
    if (r.tenantId !== undefined && r.tenantId !== null && r.tenantId !== '') {
      t = byId.get(String(r.tenantId));
      if (!t) { errors.push({ row, msg: (r.name || '') + ' — ה' + getLabels((d && d.config) || {}).person + ' לא נמצא במערכת; החשבונות שלו לא עודכנו' }); continue; }
    } else {
      isNew = true;
      t = { id: '__new_' + row, name: r.name || '', suspended: r.suspended === true, extraAccounts: [] };
      applyRequiredAccounts(templates, t, mk);
    }
    const name = t.name || r.name || String(t.id);
    // v2.14.106 — בעלים / שוכר cells (links to rows of the list, incl. new rows of this file)
    for (const which of ['owner', 'tenant']) {
      if (slotCols[which] === undefined) continue;
      const pc = tfParseSlotCell(cells[slotCols[which]], which, slotCands(), t.id);
      const wl = which === 'owner' ? 'בעלים' : 'שוכר';
      if (!pc.ok) { errors.push({ row, msg: name + ' · ' + wl + ' — ' + pc.error + ' — לא עודכן' }); continue; }
      if (pc.value === null) continue;
      const cur = payerSlotResolve(d, t, which);
      const curVal = cur.mode === 'self' ? 'self' : cur.mode === 'none' ? 'none' : (cur.mode === 'member' ? String(cur.refId) : '#legacy');
      if (curVal === pc.value) continue;                                           // same → no-op
      const curTxt = cur.mode === 'legacy' ? '(לא מקושר) ' + (cur.name || cur.phone) : cur.mode === 'missing' ? 'מקושר לשורה שנמחקה' : tfSlotText(d, slotCands(), which, curVal);
      slotItems.push({ row, tid: isNew ? null : String(t.id), isNew, name, which, ref: pc.value, changes: [wl + ': ' + curTxt + ' → ' + tfSlotText(d, slotCands(), which, pc.value)] });
      if (pc.value !== 'none') {
        const tgt = pc.value === 'self' ? { phone: r.phone !== undefined ? r.phone : t.phone } : slotCands().find(c => String(c.id) === pc.value);
        if (tgt && !String(tgt.phone || '').trim()) warnings.push({ row, msg: name + ' · ' + wl + ' — ל' + getLabels((d && d.config) || {}).person + ' המקושר אין טלפון; תזכורות של חשבון שהוא משלם יגיעו לטלפון הראשי.' });
      }
    }
    for (const tplId of tplIds) {
      const tpl = templates.find(x => x.id === tplId);
      const label = crAccountKey(tpl.label);
      const cell = f => { const c = cols.find(x => x.tplId === tplId && x.field === f); return c ? cells[c.idx] : ''; };
      const st = tfParseStatusCell(cell('status'));
      const am = tfParseMoneyCell(cell('amount'), false);
      const od = tfParseMoneyCell(cell('openingDebt'), true);
      const py = tfParsePayerCell(cell('payer'));                           // v2.14.84 (1ב2)
      const bad = [];
      if (!st.ok) bad.push(label + ': ' + st.error);
      if (!am.ok) bad.push(label + ' – סכום: ' + am.error);
      if (!od.ok) bad.push(label + ' – יתרת פתיחה: ' + od.error);
      if (!py.ok) bad.push(label + ' – משלם: ' + py.error);
      if (bad.length) { errors.push({ row, msg: name + ' — ' + bad.join(' · ') + ' — החשבון לא עודכן' }); continue; }
      const status = st.value, amount = am.value, opening = od.value, payer = py.value;
      if (status === null && amount === null && opening === null && payer === null) continue;   // nothing asked → untouched
      // v2.14.84 (1ב2, ת5-A) — "שוכר" set by the file while the member has no renter phone → warning
      const noRenterPhone = !payerSlotResolve(d, t, 'tenant').phone;   // v2.14.105 — a linked renter row counts
      const warnRenter = () => warnings.push({ row, msg: name + ' · ' + label + ' — משלם = שוכר, אבל אין ל' + getLabels((d && d.config) || {}).person + ' טלפון שוכר. המשלם נשמר; הזינו טלפון שוכר ב-💳 חשבונות ה' + getLabels((d && d.config) || {}).person + '.' });
      const base = { row, tid: isNew ? null : String(t.id), isNew, name, tplId, label };
      const acc = accLinkedToTemplate(t, tpl, templates);
      if (status === 'none') {
        if (amount !== null || opening !== null || payer !== null) { errors.push({ row, msg: name + ' · ' + label + ' — "לא" יחד עם סכום, יתרה או משלם — סתירה, החשבון לא עודכן' }); continue; }
        if (!acc) continue;
        if (!isNew && accHasMoney(d, t.id, acc)) {
          warnings.push({ row, msg: name + ' · ' + label + ' — יש יתרה או היסטוריית תשלומים, החשבון לא הוסר. כדי לעצור גבייה כתבו "מושהה".' });
          continue;
        }
        items.push(Object.assign(base, { action: 'delete', changes: ['הסרת החשבון'] }));
        continue;
      }
      if (!acc) {
        if ((t.extraAccounts || []).some(a => a && tplNameKey(a.label) === tplNameKey(tpl.label))) {
          errors.push({ row, msg: name + ' · ' + label + ' — ל' + getLabels((d && d.config) || {}).person + ' יש חשבון באותו שם שאינו מקושר להגדרה; לא נוצר חשבון כפול' });
          continue;
        }
        if (status === null) {
          warnings.push({ row, msg: name + ' · ' + label + ' — הוזנו סכום, יתרה או משלם, אבל ה' + getLabels((d && d.config) || {}).person + ' לא משויך לחשבון. כדי לשייך כתבו "פעיל" או "מושהה" בעמודה "' + label + '".' });
          continue;
        }
        const amt = amount !== null ? amount : r2(tplAmountForMonth(tpl, mk));
        const changes = ['שיוך חדש' + (status === 'suspended' ? ' (מושהה)' : ''), 'סכום ' + amt];
        if (opening !== null && opening !== 0) changes.push('יתרת פתיחה ' + opening);
        const effP = payer !== null ? payer : (tpl.defaultPayer === 'tenant' ? 'tenant' : 'owner');   // no cell → the definition's default
        if (payer !== null) changes.push('משלם ' + tfPayerLabel(payer));
        if (!(amt > 0)) warnings.push({ row, msg: name + ' · ' + label + ' — סכום ₪0: החשבון לא יחויב' });
        if (effP === 'tenant' && noRenterPhone) warnRenter();
        items.push(Object.assign(base, { action: 'create', status, amount, openingDebt: opening, payer, changes }));
        continue;
      }
      const ch = [], set = {};
      const curAmt = r2(extraAmountForMonth(d, acc, mk));   // v2.14.76 (1ג) — active month's dated amount
      if (amount !== null && curAmt !== amount) {
        // ג6-A: a file amount = a change FROM THE ACTIVE MONTH (earlier months keep theirs);
        // ג4-B: refused when the member already paid the active month.
        if (!isNew && extraPaidInMonth(d, t.id, acc, mk)) {
          warnings.push({ row, msg: name + ' · ' + label + ' — כבר שולם החודש לפי ₪' + curAmt + ', הסכום לא שונה. כדי לשנות מחודש הבא: 💳 חשבונות › 📅 סכום מתוארך.' });
        } else {
          ch.push('סכום: ' + curAmt + ' → ' + amount + ' (מ-' + extraFmtMonth(mk) + ')'); set.amount = amount;
          if (!(amount > 0)) warnings.push({ row, msg: name + ' · ' + label + ' — סכום ₪0: החשבון לא יחויב' });
        }
      }
      const curOd = r2(parseFloat(acc.openingDebt) || 0);
      if (opening !== null && curOd !== opening) { ch.push('יתרת פתיחה: ' + curOd + ' → ' + opening); set.openingDebt = opening; }
      // v2.14.84 (1ב2) — payer = routing, not money (ת6-A): allowed on a suspended / "לא פעיל" /
      // already-paid account, immediate, not dated. Legacy undefined = בעלים (ת2-A → no write).
      const curP = acc.payer === 'tenant' ? 'tenant' : 'owner';
      if (payer !== null && payer !== curP) {
        ch.push('משלם: ' + tfPayerLabel(curP) + ' → ' + tfPayerLabel(payer)); set.payer = payer;
        if (payer === 'tenant' && noRenterPhone) warnRenter();
      }
      if (status !== null) {
        if (acc.active === false) { ch.push('חשבון "לא פעיל" → פעיל (היתרה תוצג ותיגבה)'); set.reactivate = true; }
        const curS = acc.suspended === true;
        if (status === 'suspended' && !curS) { ch.push('סטטוס: פעיל → מושהה'); set.suspended = true; }
        if (status === 'active' && curS) { ch.push('סטטוס: מושהה → פעיל'); set.suspended = false; }
      }
      if (!ch.length) continue;                                                     // same values → no-op
      items.push(Object.assign(base, { action: 'update', set, changes: ch }));
    }
  }
  const counts = { create: 0, update: 0, delete: 0, slots: slotItems.length };
  items.forEach(it => { counts[it.action]++; });
  const slotHdr = ['owner', 'tenant'].filter(w => slotCols[w] !== undefined).map(w => ({ header: String(headers[slotCols[w]]).trim(), label: w === 'owner' ? 'בעלים' : 'שוכר', field: 'slot' }));
  return { ok: true, mk, templates: templates.length,
    columns: { recognized: cols.map(c => ({ header: c.header, label: c.label, field: c.field })).concat(slotHdr), unknown, computed, duplicate, project, slots: slotHdr.length > 0 },
    items, slotItems, errors, warnings, counts };
}

// Apply a plan made against THIS store (the route re-plans just before). Belts re-check
// the link (no twin) and the money guard (never delete an account that has money).
function commitTenantFileAccounts(d, plan) {
  const templates = (d.accountTemplates || []).filter(t => t && t.id);
  const byId = new Map((d.tenants || []).map(t => [String(t.id), t]));
  let created = 0, updated = 0, deleted = 0;
  for (const it of (plan.items || [])) {
    if (it.tid === null || it.tid === undefined) continue;                          // preview-only (new member)
    const t = byId.get(String(it.tid)); if (!t) continue;
    const tpl = templates.find(x => x.id === it.tplId); if (!tpl) continue;
    const acc = accLinkedToTemplate(t, tpl, templates);
    if (it.action === 'create') {
      if (acc) continue;
      if (!Array.isArray(t.extraAccounts)) t.extraAccounts = [];
      const a = accFromTemplate(tpl, t, plan.mk, { amount: it.amount, suspended: it.status === 'suspended' });
      if (it.openingDebt !== null && it.openingDebt !== undefined) a.openingDebt = it.openingDebt;
      if (it.payer === 'owner' || it.payer === 'tenant') a.payer = it.payer;   // v2.14.84 (1ב2); else the definition's default
      t.extraAccounts.push(a); created++;
    } else if (it.action === 'update') {
      if (!acc) continue;
      const prev = Object.assign({}, acc);
      const s = it.set || {};
      if (s.amount !== undefined) {
        // v2.14.76 (1ג) — dated change from the active month, never a rewrite of the past
        const mp = planMemberTariff(d, t.id, acc.id, { op: 'set', amount: s.amount, fromMonth: plan.mk });
        if (mp.ok) commitMemberTariff(d, mp);
      }
      if (s.openingDebt !== undefined) acc.openingDebt = s.openingDebt;
      if (s.payer === 'owner' || s.payer === 'tenant') acc.payer = s.payer;   // v2.14.84 (1ב2)
      if (s.reactivate === true) acc.active = true;
      if (s.suspended === true) acc.suspended = true;
      if (s.suspended === false) { delete acc.suspended; delete acc.suspendedByApply; }
      if (s.suspended !== undefined) normalizeSuspensionPeriods(prev, acc, plan.mk);
      if (acc.templateId !== tpl.id) acc.templateId = tpl.id;
      updated++;
    } else if (it.action === 'delete') {
      if (!acc || accHasMoney(d, t.id, acc)) continue;
      t.extraAccounts = t.extraAccounts.filter(x => x !== acc); deleted++;
    }
  }
  // v2.14.106 — בעלים / שוכר links. A row of this file that was new at preview is a stored
  // row now (the page saves the members first and re-plans), so every ref is a real id here.
  let slots = 0;
  for (const it of (plan.slotItems || [])) {
    if (it.tid === null || it.tid === undefined) continue;
    const t = byId.get(String(it.tid)); if (!t) continue;
    if (it.ref !== 'self' && it.ref !== 'none' && !byId.has(String(it.ref))) continue;   // belt: the row must exist
    if (it.ref === 'none') { if (it.which === 'tenant') delete t.tenant; }
    else if (it.which === 'owner') t.owner = it.ref === 'self' ? { ref: 'self' } : { ref: String(it.ref) };
    else t.tenant = it.ref === 'self' ? { ref: 'self' } : { ref: String(it.ref) };
    slots++;
  }
  return { created, updated, deleted, slots };
}

// ── Account Templates (config-level) ──────────────────────────
// GET /api/account-templates — returns building-level account template list
app.get('/api/account-templates', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  // v2.14.74 (1א) — display counts per template (members linked / created-suspended
  // waiting for "▶ התחל גבייה"). Computed here, stripped again on save.
  const tpls = d.accountTemplates || [];
  const out = tpls.map(t => {
    if (!t || !t.id) return t;
    const ps = planStartBilling(d, t.id);
    // v2.14.76 (1ג) — display-only: the active month's amount + the next planned change.
    const mkT = getMonthKey(d.config || {});
    const nx = extraAmountTimeline(d, null, t).find(x => x.future);
    return Object.assign({}, t, { linked: countLinkedToTemplate(d, t, tpls), pending: ps.ok ? ps.start.length : 0,
      amount: Math.round(tplAmountForMonth(t, mkT) * 100) / 100, dated: Array.isArray(t.amountTariffs) && t.amountTariffs.length > 0,
      nextChange: nx ? { from: nx.from, rate: nx.rate } : null },
      // v2.14.80 (ה6) — display-only: the active month's billing months + the next planned
      // schedule change; schedLocked = changes only through 📆 (dated or linked to members).
      (() => {
        const sNow = tplScheduleAt(t, mkT);
        const nxS = tplScheduleTimeline(t, mkT).find(x => x.future);
        const schedDated = Array.isArray(t.billingSchedule) && t.billingSchedule.length > 0;
        return { frequency: sNow.frequency, billingMonths: sNow.billingMonths, billingLabel: billMonthsLabel(sNow), schedDated,
          nextSched: nxS ? { from: nxS.from, label: nxS.label, frequency: nxS.frequency } : null };
      })());
  });
  res.json({ ok: true, templates: out,
    billingRotations: { bimonthly: billRotations('bimonthly'), quarterly: billRotations('quarterly'), yearly: billRotations('yearly') } });
});

// POST /api/account-templates — save building-level account templates
app.post('/api/account-templates', authMiddleware, (req, res) => {
  const { templates } = req.body;
  if (!Array.isArray(templates)) return res.json({ ok: false, error: 'templates must be array' });
  // v2.14.86 (P1, ק9–ק11) — "פרויקט" is a third type IN THE PAGE only: stored as 'fixed' + a
  // `project` block; monthly, never "חובה לכל החברים", always a separate message, amount 0
  // (the money is each member's personal schedule — the definition's amount is never billed).
  for (const t of templates) {
    if (!t || typeof t !== 'object') continue;
    if (isProjectTpl(t)) {
      t.project = projectSanitize(t.project);
      t.type = 'fixed'; t.frequency = 'monthly'; delete t.billingMonths;
      t.amount = 0; delete t.requiredForAll; t.notify = { mode: 'separate' };
    } else delete t.project;
  }
  // Validate each template
  for (const t of templates) {
    if (!t.id || !t.label) return res.json({ ok: false, error: 'כל תבנית חייבת id ו-label' });
    if (!['fixed', 'formula'].includes(t.type)) return res.json({ ok: false, error: 'סוג חשבון לא תקין: ' + t.type });
    const badB = tplBillingInvalid(t);   // v2.14.80 (ה6) — + bimonthly, + a valid rotation
    if (badB) return res.json({ ok: false, error: badB });
  }
  // ── v2.14.74 (1א) ─────────────────────────────────────────────
  // (a) names unique — the lazy name-link needs it; (b) flags sanitized;
  // (c) a template linked to members cannot be deleted (decision 6A);
  // (d) accounts linked by NAME get templateId stamped from the OLD list, so a rename
  //     keeps the link (ה1-A). Money untouched.
  const d = loadTenantData(req.user.tenantId);
  const keys = templates.map(t => tplNameKey(t.label));
  const dupK = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dupK !== undefined) return res.json({ ok: false, error: 'שם חשבון מופיע פעמיים: ' + crAccountKey(templates[keys.indexOf(dupK)].label) });
  // v2.14.76 (1ג) — dated amounts live on the SERVER: kept from the stored definition (never
  // taken from the page). The amount of a definition that is dated or linked to members
  // changes only through 📅 (by month) — a silent edit here would rewrite the past.
  const mkS = getMonthKey(d.config || {});
  for (const t of templates) {
    const old = (d.accountTemplates || []).find(p => p && p.id === t.id);
    delete t.amountTariffs;
    delete t.billingSchedule;                                              // v2.14.80 (ה6) — saved only via /schedule
    tplBillingStore(t);                                                    // display fields dropped; default rotation not stored
    delete t.bankMapping;                                                  // v2.14.78 (1ה) — saved only via /bank-mapping
    if (old && old.bankMapping) t.bankMapping = old.bankMapping;
    if (!old) continue;
    // v2.14.86 (P1) — a definition linked to members never switches between project and not
    if (isProjectTpl(old) !== isProjectTpl(t) && countLinkedToTemplate(d, old, d.accountTemplates || []) > 0) {
      return res.json({ ok: false, error: 'לא ניתן לשנות את סוג החשבון "' + crAccountKey(old.label) + '" (פרויקט / לא פרויקט) כשהוא משויך ל' + getLabels((d && d.config) || {}).persons, typeLocked: t.id });
    }
    if (Array.isArray(old.amountTariffs) && old.amountTariffs.length) t.amountTariffs = old.amountTariffs;
    const was = Math.round(tplAmountForMonth(old, mkS) * 100) / 100;
    const sent = Math.round((parseFloat(t.amount) || 0) * 100) / 100;
    if (sent !== was && (t.amountTariffs || countLinkedToTemplate(d, old, d.accountTemplates || []) > 0)) {
      return res.json({ ok: false, error: 'הסכום של "' + crAccountKey(old.label) + '" משתנה דרך 📅 סכום מתוארך (מחודש מסוים) — כך החודשים הקודמים נשארים בסכום שלהם.', amountLocked: t.id });
    }
    if (t.amountTariffs) t.amount = was;                                 // mirror of the active month
    // v2.14.80 (ה6, ח4-A) — billing months of a definition that is DATED or linked to members
    // change only through 📆 (from a month) — a silent edit here would rewrite the report's past.
    const lockB = tplBillingKeep(old, t, countLinkedToTemplate(d, old, d.accountTemplates || []), mkS);
    if (lockB) return res.json(lockB);
  }
  templates.forEach(t => {
    delete t.linked; delete t.pending; delete t.dated; delete t.nextChange;   // display-only (GET), never stored
    if (t.requiredForAll === true) t.requiredForAll = true; else delete t.requiredForAll;
    if (t.defaultPayer !== 'tenant') delete t.defaultPayer;
    // v2.14.85 (1ו2, ל2-A) — only {mode:'separate'} is stored; anything else = merged (absent).
    if (t.notify && t.notify.mode === 'separate') t.notify = { mode: 'separate' }; else delete t.notify;
  });
  const prevT = d.accountTemplates || [];
  for (const p of prevT) {
    if (!p || templates.some(t => t.id === p.id)) continue;
    const n = countLinkedToTemplate(d, p, prevT);
    if (n > 0) return res.json({ ok: false, error: 'לא ניתן למחוק את "' + crAccountKey(p.label) + '" — משויך ל-' + n + ' ' + getLabels((d && d.config) || {}).persons + '. השתמשו קודם ב"הסר מכולם".', linked: n, templateId: p.id });
  }
  const stamped = stampTemplateIds(d, prevT);
  const payload = { accountTemplates: templates };
  if (stamped > 0) payload.tenants = d.tenants;
  saveTenantData(req.user.tenantId, payload);
  res.json({ ok: true, stamped });
});

// ── v2.14.74 (1א) — "👥 החל על חברים" / "הסר מכולם" / "▶ התחל גבייה לכולם" ──
// Each: dryRun (DEFAULT — only an explicit dryRun:false writes) → preview; commit → write.
// Writes ONLY tenant.extraAccounts DEFINITIONS (add / suspend / delete a clean account /
// stamp templateId). Never openingDebt, sentLog or paymentHistory.
app.post('/api/account-templates/:id/apply', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planApplyTemplate(d, req.params.id, { startSuspended: b.startSuspended === true, includeSuspended: b.includeSuspended === true, amounts: b.amounts });
  if (!plan.ok) return res.json(plan);
  if (b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  const r = commitApplyTemplate(d, plan);
  if (r.added || r.relinked) saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json({ ok: true, dryRun: false, added: r.added, relinked: r.relinked, already: plan.already.length, skippedSuspended: plan.skippedSuspended.length, conflicts: plan.conflicts.length });
});

app.post('/api/account-templates/:id/remove', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planRemoveTemplate(d, req.params.id);
  if (!plan.ok) return res.json(plan);
  if (b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  const r = commitRemoveTemplate(d, plan);
  if (r.deleted || r.suspended) saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json({ ok: true, dryRun: false, deleted: r.deleted, suspended: r.suspended, kept: plan.keep.length });
});

app.post('/api/account-templates/:id/start-billing', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planStartBilling(d, req.params.id);
  if (!plan.ok) return res.json(plan);
  if (b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  const r = commitStartBilling(d, plan);
  if (r.started) saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json({ ok: true, dryRun: false, started: r.started });
});

// ── v2.14.86 (P1) — project accounts: apply with a personal schedule · status · change one member ──
// dryRun is the DEFAULT; only dryRun:false writes, after RE-PLANNING against the stored data.
// Writes ONLY tenant.extraAccounts definitions (account, project block, personal amountTariffs).
app.post('/api/account-templates/:id/project-apply', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planProjectApply(d, req.params.id, { rows: b.rows });
  if (!plan.ok) return res.json(plan);
  if (b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  if (plan.errors) return res.json({ ok: false, error: 'יש ' + plan.errors + ' שורות עם שגיאה — תקנו אותן או בטלו את הסימון' });
  const r = commitProjectApply(d, plan);
  if (r.added) saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json({ ok: true, dryRun: false, added: r.added, already: plan.already.length, conflicts: plan.conflicts.length });
});

// v2.14.87 (P1ב) — move the project part of the opening debt; dryRun DEFAULT; commit re-plans.
// Writes tenants (openingDebt + the new accounts) and projectMigrations ONLY.
app.post('/api/account-templates/:id/project-migrate', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planProjectMigrate(d, req.params.id, { rows: b.rows });
  if (!plan.ok) return res.json(plan);
  if (b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  if (plan.errors) return res.json({ ok: false, error: 'יש ' + plan.errors + ' שורות עם שגיאה — תקנו אותן או בטלו את הסימון' });
  const r = commitProjectMigrate(d, plan);
  if (r.moved) saveTenantData(req.user.tenantId, { tenants: d.tenants, projectMigrations: d.projectMigrations });
  res.json({ ok: true, dryRun: false, moved: r.moved });
});

app.post('/api/account-templates/:id/project-migrate-undo', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const plan = planProjectMigrateUndo(d, req.params.id);
  if (!plan.ok) return res.json(plan);
  if ((req.body || {}).dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  if (!plan.canUndo) return res.json({ ok: false, error: 'לא ניתן לבטל: ' + plan.blocks.join(' · ') });
  const r = commitProjectMigrateUndo(d, plan);
  if (r.undone) saveTenantData(req.user.tenantId, { tenants: d.tenants, projectMigrations: d.projectMigrations });
  res.json({ ok: true, dryRun: false, undone: r.undone });
});

app.get('/api/project-status', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  res.json(projectStatusView(d, String((req.query && req.query.tpl) || '')));
});

// v2.14.109 — project ledger (budget + milestones + expenses). Writes ONLY projectLedgers.
app.post('/api/project-ledger/:tplId', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const r = applyProjectLedgerOp(d, String(req.params.tplId || ''), req.body || {});
  if (!r.ok || r.dryRun) return res.json(r);   // v2.14.111 — close preview saves nothing
  saveTenantData(req.user.tenantId, { projectLedgers: d.projectLedgers });
  res.json({ ok: true, ledger: r.ledger, warnings: r.warnings || [], view: projectStatusView(d, String(req.params.tplId || '')) });
});

app.post('/api/tenant-accounts/:tenantId/:accountId/project', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planProjectChange(d, req.params.tenantId, req.params.accountId, b);
  if (!plan.ok) return res.json(plan);
  const view = Object.assign({}, plan); delete view.intervals;
  if (b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, view));
  const r = commitProjectChange(d, plan);
  if (r.changed) saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json(Object.assign({ dryRun: false, changed: r.changed }, view));
});

// GET /api/validate-collection — read-only health report (1א basic)
app.get('/api/validate-collection', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  res.json(validateCollection(d));
});

// ── v2.14.75 (1ב) — tenants file: extra-account columns ──────────────────────
// GET: columns + cells for the export. POST: dryRun (DEFAULT) → plan; dryRun:false →
// re-plan against the stored data and apply. Writes ONLY tenants (definitions).
app.get('/api/tenant-file-accounts', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  res.json(tenantFileAccountExport(d));
});

app.post('/api/tenant-file-accounts', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  if (!Array.isArray(b.headers) || !Array.isArray(b.rows)) return res.json({ ok: false, error: 'בקשה לא תקינה' });
  if (b.headers.length > 300 || b.rows.length > 5000) return res.json({ ok: false, error: 'הקובץ גדול מדי' });
  const plan = planTenantFileAccounts(d, { headers: b.headers, rows: b.rows });
  if (b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  const r = commitTenantFileAccounts(d, plan);
  if (r.created || r.updated || r.deleted || r.slots) saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json({ ok: true, dryRun: false, created: r.created, updated: r.updated, deleted: r.deleted, slots: r.slots, errors: plan.errors, warnings: plan.warnings });
});

// ── Per-Tenant Account Overrides ──────────────────────────────
// GET /api/tenant-accounts/:tenantId — returns this tenant's account list
app.get('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const tid = req.params.tenantId;
  const tenant = (d.tenants || []).find(t => String(t.id) === String(tid));
  if (!tenant) return res.json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });
  const accounts = tenant.extraAccounts || [];
  // v2.14.64 (0c) — CONSUMES extraAccountSplit. totalDebt keeps its meaning (debt from
  // BEFORE this month, after credit) = owedPrior; the split fields are added for display.
  const mkA = getMonthKey(d.config || {}), emA = getEffectiveMonth(d.config || {});
  const enriched = accounts.map(acc => {
    const phKey = String(tid) + '__acc__' + acc.id;
    const history = (d.paymentHistory || {})[phKey] || [];
    const historyDebt = history.filter(r => !r.paid && r.type !== 'wa_sent' && r.month !== mkA).reduce((s, r) => s + (parseFloat(r.amount) || 0), 0);
    const sp = extraAccountSplit(d, tenant, acc, mkA, emA);
    const hasMoney = accHasMoney(d, tid, acc);   // v2.14.76 (1ג) — amount = the active month's dated amount
    const dated = { amount: Math.round(extraAmountForMonth(d, acc, mkA) * 100) / 100, amountSource: extraAmountSource(d, acc, mkA), saved: true,
      nextChange: (() => { const tl = extraAmountTimeline(d, acc, accTemplateFor(acc, d.accountTemplates || [])); const f = tl.find(x => x.future); return f ? { from: f.from, rate: f.rate } : null; })() };
    // v2.14.80 (ה6) — the active month's billing months (resolved) + where they come from.
    // A LINKED account follows the definition (ח1-A) → the modal shows it read-only.
    Object.assign(dated, extraBillingView(d, acc, mkA));
    const nt = accNotifyText(d, tenant, acc);   // v2.14.85 (1ו2) — where this account's reminder goes (display)
    if (nt) dated.notifyTo = nt;
    if (accIsProject(d, acc)) { const pv = projectMemberView(d, tenant, acc, mkA, emA); if (pv) dated.projectView = pv; }   // v2.14.86 (P1) — display
    if (!sp) return { ...acc, ...dated, totalDebt: 0, historyDebt, hasMoney };
    return { ...acc, ...dated, totalDebt: sp.owedPrior, historyDebt, hasMoney,
      owedCurrent: sp.owedCurrent, owedPrior: sp.owedPrior, owedNow: sp.owedNow, creditLeft: sp.creditLeft,
      creditApplied: sp.creditApplied, monthDue: sp.monthDue, charge: sp.charge, paidNow: sp.paidNow, status: sp.status };
  });
  // v2.14.105 — ownerView / renterView = the resolved slot (link → that row's details), for display.
  res.json({ ok: true, accounts: enriched, owner: tenant.owner || {}, tenant: tenant.tenant || {},
    ownerView: payerSlotView(d, tenant, 'owner'), renterView: payerSlotView(d, tenant, 'tenant') });
});

// POST /api/tenant-accounts/:tenantId — save tenant's extra accounts
app.post('/api/tenant-accounts/:tenantId', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const tid = req.params.tenantId;
  const tenantIdx = (d.tenants || []).findIndex(t => String(t.id) === String(tid));
  if (tenantIdx < 0) return res.json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });
  const { accounts } = req.body;
  if (!Array.isArray(accounts)) return res.json({ ok: false, error: 'accounts must be array' });
  // Preserve existing openingDebt values — only update amount/label fields
  const existing = d.tenants[tenantIdx].extraAccounts || [];
  // v2.14.74 (1א-5A) — an account with a balance / payment history is never deleted
  // (it would take its debt and history with it). The modal offers ⏸ instead.
  const goneWithMoney = existing.filter(e => e && !accounts.some(a => a && a.id === e.id) && accHasMoney(d, tid, e));
  if (goneWithMoney.length) {
    return res.json({ ok: false, error: 'לא ניתן למחוק חשבון עם יתרה או היסטוריית תשלומים: ' + goneWithMoney.map(e => crAccountKey(e.label)).join(', ') + ' — סמנו "⏸ השהה גבייה" במקום.', blocked: goneWithMoney.map(e => e.id) });
  }
  const tplsA = d.accountTemplates || [];
  const merged = accounts.map(acc => {
    const prev = existing.find(e => e.id === acc.id);
    // v2.14.74 (פ15) — `parseFloat(x) ?? y` never fell back (NaN is not nullish): an
    // account posted without openingDebt was saved as NaN (→ null). Explicit finite check.
    const odSent = parseFloat(acc.openingDebt), odPrev = prev ? parseFloat(prev.openingDebt) : NaN;
    // v2.14.74 (ה1-A) — templateId kept (was dropped by this field list); lazy name link.
    const tplA = accTemplateFor({ templateId: acc.templateId || (prev && prev.templateId), label: acc.label }, tplsA);
    return {
      id:          acc.id,
      ...(tplA ? { templateId: tplA.id } : {}),
      label:       acc.label,
      type:        acc.type || 'fixed',
      // v2.14.80 (ה6, ח1-A) — a SAVED account linked to a definition follows the definition:
      // its own frequency / billing months are kept as stored (the modal shows them read-only).
      // An unlinked or new account takes what was sent (normalized; bimonthly allowed).
      ...extraBillingFieldsForSave(prev, acc, !!tplA),
      // v2.14.76 (1ג, ג6-A) — a SAVED account's amount changes only through 📅 (by month);
      // this form keeps the stored amount + dated history. A NEW account takes the sent amount.
      amount:      prev ? (parseFloat(prev.amount) || 0) : (parseFloat(acc.amount) || 0),
      ...(prev && Array.isArray(prev.amountTariffs) && prev.amountTariffs.length ? { amountTariffs: prev.amountTariffs } : {}),
      ...(prev && prev.project && typeof prev.project === 'object' ? { project: prev.project } : {}),   // v2.14.86 (P1) — server-only, never from the page
      openingDebt: isFinite(odSent) ? odSent : (isFinite(odPrev) ? odPrev : 0),
      matchKeywords: acc.matchKeywords || '',
      formulaNote: acc.formulaNote || '',
      payer:       (acc.payer === 'owner' || acc.payer === 'tenant') ? acc.payer : (prev && prev.payer) || 'owner', // שלב 1: מי משלם
      active:      acc.active !== false, // default true
    };
  });
  // v2.14.69 — FIX: the per-account ⏸ suspension (v2.14.31, design 2C) was DROPPED here
  // (the field list above never carried it) → the modal's checkbox never persisted.
  // Persist it + keep its suspension periods.
  const mkA = getMonthKey(d.config || {});
  merged.forEach((m, i) => {
    const sent = accounts[i] || {};
    if (sent.suspended === true) m.suspended = true;
    const prev = existing.find(e => e.id === m.id);
    if (m.suspended === true && prev && prev.suspendedByApply === true) m.suspendedByApply = true;   // v2.14.74
    if (Array.isArray(sent.suspensions)) m.suspensions = sent.suspensions;
    normalizeSuspensionPeriods(prev, m, mkA);
  });
  // v2.14.76 (1ג) — a new account on a DATED definition with a different amount = its own amount.
  const amountIgnored = [];
  merged.forEach((m, i) => {
    const prev = existing.find(e => e.id === m.id);
    if (prev) {
      const sentAmt = parseFloat((accounts[i] || {}).amount);
      if (isFinite(sentAmt) && Math.round(sentAmt * 100) !== Math.round(extraAmountForMonth(d, prev, mkA) * 100)) amountIgnored.push(crAccountKey(m.label));
      return;
    }
    const tplN = accTemplateFor(m, tplsA);
    if (tplN && Array.isArray(tplN.amountTariffs) && tplN.amountTariffs.length) {
      const base = Math.round(tplAmountForMonth(tplN, mkA) * 100) / 100;
      if (Math.round(m.amount * 100) / 100 !== base) m.amountTariffs = [{ rate: Math.round(m.amount * 100) / 100, startDate: '2000-01-01', endDate: null }];
    }
  });
  // שלב 1: שמירת סלוטי בעלים/שוכר (אם נשלחו) — שדות שם/טלפון/אימייל לכל סלוט
  // v2.14.105 — a slot may be a LINK: { ref:'self' } / { ref:'<memberId>' } (an existing row;
  // its own id = 'self') / { ref:'none' } (no renter; for the owner = the row itself). A link
  // stores ONLY the ref — details are always read from the linked row. Without ref = legacy typed
  // fields, saved as before. An unknown member id is refused.
  const slotErr = [];
  const cleanSlot = (o, which) => {
    if (!o || typeof o !== 'object') return undefined;
    if (o.ref != null && String(o.ref) !== '') {
      const ref = String(o.ref);
      if (ref === 'none') return which === 'owner' ? { ref: 'self' } : undefined;
      if (ref === 'self' || ref === String(tid)) return { ref: 'self' };
      if (!(d.tenants || []).some(x => x && String(x.id) === ref)) { slotErr.push(which); return undefined; }
      return { ref };
    }
    return {
      name:  String(o.name  || '').trim(),
      phone: String(o.phone || '').trim().replace(/\D/g, ''),
      email: String(o.email || '').trim(),
    };
  };
  const ownerC  = req.body.owner  !== undefined ? cleanSlot(req.body.owner, 'owner')   : null;
  const renterC = req.body.tenant !== undefined ? cleanSlot(req.body.tenant, 'tenant') : null;
  if (slotErr.length) return res.json({ ok: false, error: 'ה' + getLabels((d && d.config) || {}).person + ' המקושר לא נמצא ברשימה (' + slotErr.map(w => w === 'owner' ? 'בעלים' : 'שוכר').join(', ') + ') — רעננו ובחרו שוב.' });
  d.tenants[tenantIdx].extraAccounts = merged;   // v2.14.105 — after the slot check (a refused save changes nothing)
  if (req.body.owner  !== undefined) d.tenants[tenantIdx].owner  = ownerC;
  if (req.body.tenant !== undefined) d.tenants[tenantIdx].tenant = renterC;
  saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json({ ok: true, amountIgnored });
});

// ── v2.14.76 (1ג) — 📅 dated amount: timeline + change by month ────────────────────────
// GET /api/amount-timeline?tpl=<id>  |  ?tid=<tenant>&acc=<account>  — read-only, for the page.
app.get('/api/amount-timeline', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  res.json(amountTimelineView(d, req.query || {}));
});

// POST /api/account-templates/:id/tariff — everyone on the definition. dryRun DEFAULT;
// dryRun:false RE-PLANS against the stored data, then writes accountTemplates + tenants.
app.post('/api/account-templates/:id/tariff', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planTemplateTariff(d, req.params.id, b);
  if (!plan.ok || b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  const r = commitTemplateTariff(d, plan);
  if (r.changed) saveTenantData(req.user.tenantId, { accountTemplates: d.accountTemplates, tenants: d.tenants });
  res.json({ ok: true, dryRun: false, changed: r.changed, members: r.members, fromMonth: plan.fromMonth });
});

// ── v2.14.80 (ה6) — 📆 billing months by month (definition scope) ──────────────────────
// GET /api/billing-schedule?tpl=<id> — read-only view for the page.
app.get('/api/billing-schedule', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  res.json(tplScheduleView(d, String((req.query || {}).tpl || '')));
});

// POST /api/account-templates/:id/schedule — dryRun DEFAULT; dryRun:false RE-PLANS against
// the stored data, then writes accountTemplates + tenants (definitions only — no money).
app.post('/api/account-templates/:id/schedule', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planTemplateSchedule(d, req.params.id, b);
  if (!plan.ok || b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  const r = commitTemplateSchedule(d, plan);
  if (r.changed) saveTenantData(req.user.tenantId, { accountTemplates: d.accountTemplates, tenants: d.tenants });
  res.json({ ok: true, dryRun: false, changed: r.changed, members: r.members, fromMonth: plan.fromMonth });
});

// POST /api/tenant-accounts/:tenantId/:accountId/tariff — one member. Same contract.
app.post('/api/tenant-accounts/:tenantId/:accountId/tariff', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const b = req.body || {};
  const plan = planMemberTariff(d, req.params.tenantId, req.params.accountId, b);
  if (!plan.ok || b.dryRun !== false) return res.json(Object.assign({ dryRun: true }, plan));
  const r = commitMemberTariff(d, plan);
  if (r.changed) saveTenantData(req.user.tenantId, { tenants: d.tenants });
  res.json({ ok: true, dryRun: false, changed: r.changed, fromMonth: plan.fromMonth });
});

// v2.14.88 (P2) — READ-ONLY: how each member's combined transfer splits (ועד / project).
// body {month?: 'YYYY-MM', items: [{tenantId, rows: [{amount, note}]}]}. A building without
// a project definition answers {hasProject:false, items: []} (the page then shows nothing).
app.post('/api/project-allocation-plan', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const hasProject = (d.accountTemplates || []).some(t => isProjectTpl(t));
  const mkNow = getMonthKey(d.config || {});
  if (!hasProject) return res.json({ ok: true, hasProject: false, mkNow, items: [] });
  const items = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 2000) : [];
  const mk = (req.body && /^\d{4}-\d{2}$/.test(String(req.body.month || ''))) ? req.body.month : mkNow;
  const out = [];
  for (const it of items) {
    const t = (d.tenants || []).find(x => String(x.id) === String(it && it.tenantId));
    if (t) out.push(planProjectAllocation(d, t, it.rows, mk));
  }
  res.json({ ok: true, hasProject: true, mkNow, items: out });
});

// POST /api/mark-account-paid/:tenantId/:accountId — manual payment for extra account
app.post('/api/mark-account-paid/:tenantId/:accountId', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const tid = String(req.params.tenantId);
  const accId = req.params.accountId;
  const tenant = (d.tenants || []).find(t => String(t.id) === tid);
  if (!tenant) return res.json({ ok: false, error: getLabels((d && d.config) || {}).person + ' לא נמצא' });
  const acc = (tenant.extraAccounts || []).find(a => a.id === accId);
  if (!acc) return res.json({ ok: false, error: 'חשבון לא נמצא' });

  const mk = getMonthKey(d.config);
  const { paidAmount } = req.body || {};
  // v2.14.76 (1ג) dated amount · v2.14.77 (1ד, ד5-A) a suspended month freezes 0, as the
  // main account's paymentRateForMonth — the whole payment then becomes credit at close.
  const amtMk = crSuspendedIn(acc, mk) ? 0 : extraAmountForMonth(d, acc, mk);
  // v2.14.77 (1ד, ד6-A — parity with the main markPaid): an explicit amount, partial allowed;
  // 0 / negative / not a number is REFUSED (was: falsy-0 fell back to the full amount, פ10).
  // No amount sent at all → the month's amount (old API callers).
  const noAmount = paidAmount === undefined || paidAmount === null || paidAmount === '';
  const paidIn = noAmount ? amtMk : parseFloat(paidAmount);
  if (!(paidIn > 0)) return res.json({ ok: false, error: 'סכום לא תקין' });
  const paid = Math.round(paidIn * 100) / 100;
  const phKey = tid + '__acc__' + accId;
  if (!d.paymentHistory) d.paymentHistory = {};
  if (!d.paymentHistory[phKey]) d.paymentHistory[phKey] = [];

  // Deduplicate: don't overwrite if already paid this month
  const existing = d.paymentHistory[phKey].findIndex(r => r.month === mk);
  const record = {
    month: mk, paid: true, amount: amtMk,
    paidAmount: paid, date: new Date().toISOString().split('T')[0],
    type: 'manual', name: tenant.name
  };
  // Also update sentLog for this account+month
  const slKey = tid + '__acc__' + accId + '_' + getEffectiveMonth(d.config);
  d.sentLog = d.sentLog || {};
  d.sentLog[slKey] = 'manual_paid_' + new Date().toISOString() + '_amount_' + paid;

  if (existing >= 0) {
    if (d.paymentHistory[phKey][existing].paid) return res.json({ ok: true, alreadyPaid: true });
    d.paymentHistory[phKey][existing] = record;
  } else {
    d.paymentHistory[phKey].push(record);
  }
  saveTenantData(req.user.tenantId, { paymentHistory: d.paymentHistory, sentLog: d.sentLog });
  res.json({ ok: true });
});

// POST /api/mark-account-unpaid/:tenantId/:accountId — undo manual payment
app.post('/api/mark-account-unpaid/:tenantId/:accountId', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const tid = String(req.params.tenantId);
  const accId = req.params.accountId;
  const mk = getMonthKey(d.config);
  const em = getEffectiveMonth(d.config);
  const phKey = tid + '__acc__' + accId;
  if (d.paymentHistory && d.paymentHistory[phKey]) {
    d.paymentHistory[phKey] = d.paymentHistory[phKey].filter(r => r.month !== mk);
  }
  const slKey = tid + '__acc__' + accId + '_' + em;
  if (d.sentLog) delete d.sentLog[slKey];
  saveTenantData(req.user.tenantId, { paymentHistory: d.paymentHistory, sentLog: d.sentLog });
  res.json({ ok: true });
});

// GET /api/accounts-status — returns payment status of all extra accounts for current month
// Used by app.html to display per-account paid/unpaid in the tenant list
app.get('/api/accounts-status', authMiddleware, (req, res) => {
  const d = loadTenantData(req.user.tenantId);
  const mk = getMonthKey(d.config);
  const em = getEffectiveMonth(d.config);
  const result = {};
  for (const tenant of (d.tenants || [])) {
    const tid = String(tenant.id);
    const accounts = tenant.extraAccounts || [];
    if (!accounts.length) continue;
    result[tid] = accounts.map(acc => {
      const phKey = tid + '__acc__' + acc.id;
      const slKey = tid + '__acc__' + acc.id + '_' + em;
      const history = (d.paymentHistory || {})[phKey] || [];
      const paidThisMonth = history.some(r => r.month === mk && r.paid)
                         || String(d.sentLog[slKey] || '').startsWith('manual_paid')
                         || String(d.sentLog[slKey] || '').startsWith('bank_import');
      const historyDebt = history.filter(r => !r.paid && r.type !== 'wa_sent' && r.month !== mk).reduce((s, r) => s + (parseFloat(r.amount) || 0), 0);
      const openingDebt = parseFloat(acc.openingDebt) || 0;
      // v2.14.64 (0c) — money CONSUMED from extraAccountSplit. paidThisMonth keeps its
      // meaning (a payment landed → drives the "בטל"/"סמן ששילם" buttons); totalDebt =
      // debt from BEFORE this month after credit (owedPrior); pages read owedCurrent /
      // owedPrior / creditLeft / status instead of re-deriving from amount.
      const sp = extraAccountSplit(d, tenant, acc, mk, em);
      return {
        id: acc.id, label: acc.label, amount: extraAmountForMonth(d, acc, mk),   // v2.14.76 — active month's dated amount
        frequency: extraScheduleAt(d, acc, mk).frequency, active: acc.active !== false,   // v2.14.80 (ה6) — resolved
        suspended: acc.suspended === true,
        paidThisMonth, totalDebt: sp ? sp.owedPrior : 0, historyDebt, openingDebt,
        owedCurrent: sp ? sp.owedCurrent : 0, owedPrior: sp ? sp.owedPrior : 0, owedNow: sp ? sp.owedNow : 0,
        creditLeft: sp ? sp.creditLeft : 0, creditApplied: sp ? sp.creditApplied : 0,
        monthDue: sp ? sp.monthDue : 0, paidNow: sp ? sp.paidNow : 0, status: sp ? sp.status : 'inactive',
        // v2.14.86 (P1, ק6) — project progress (server text) + hidden after "הושלם"
        ...(() => { if (!accIsProject(d, acc)) return {}; const pv = projectMemberView(d, tenant, acc, mk, em);
          return pv ? { project: { progressText: pv.progressText, status: pv.status, statusLabel: pv.statusLabel, alert: pv.alert }, hidden: pv.status === 'done' } : {}; })()
      };
    });
  }
  res.json({ ok: true, status: result });
});

// ── closeMonthUnpaid extension for extra accounts ─────────────
// Called from within closeMonthUnpaid() — processes extraAccounts per tenant
// Returns number of accounts closed
function closeExtraAccountsUnpaid(d, tenant, prevKey) {
  let closed = 0;
  const tid = String(tenant.id);
  const accounts = tenant.extraAccounts || [];
  if (!accounts.length) return 0;

  for (const acc of accounts) {
    if (acc.active === false) continue;
    // ⭐ v2.14.77 (1ד) — CLOSE PARITY with closeMonthUnpaidForBuilding (Tal, 2026-10-24:
    // ד1-A … ד4-A). A month that carries NO charge — suspended BY PERIOD (ד4-A,
    // crSuspendedIn; legacy flag-only suspension still means every month), not a billing
    // month (quarterly 3/6/9/12, yearly January), or a zero amount — skips the CHARGE, not
    // the PAYMENT (ד3-A): until v2.14.76 a `continue` here dropped the whole month, so a
    // payment made in it (shown as credit while the month was open) vanished at close.
    // Main gets the same outcome from the live derivation (calcShortfallFromSentLog);
    // extraAccountSplit reads only the open month, so for an extra account the credit
    // must be banked HERE. Design 2C kept: each account is suspended independently.
    const billing = extraBillsInMonth(d, acc, prevKey);   // v2.14.80 (ה6, ח5-A) — the closed month's billing months (legacy = 3/6/9/12, January)
    const dated = extraAmountForMonth(d, acc, prevKey);   // v2.14.76 (1ג, ג2-A) — the closed month's dated amount
    const amount = (billing && !crSuspendedIn(acc, prevKey) && dated > 0) ? dated : 0;

    const phKey = tid + '__acc__' + acc.id;
    const hist = d.paymentHistory[phKey] || [];
    const existing = hist.find(r => r.month === prevKey);
    if (existing) {
      if (!existing.paid) {
        // Unpaid — accumulate to account's openingDebt
        // ⭐ v2.14.62 — credit consumed, not wiped (main == extra). See closeMonthUnpaidForBuilding.
        if (amount > 0) {
          acc.openingDebt = Math.round(
            ((parseFloat(acc.openingDebt) || 0) + amount) * 100
          ) / 100;
          closed++;
        }
        // The unpaid record is dropped either way: extraAccountSplit counts every unpaid
        // record of a past month as debt (histDebt), so leaving one in a no-charge month
        // would bill a month that carries no charge.
        d.paymentHistory[phKey] = hist.filter(r => r.month !== prevKey);
      } else {
        // Paid — the SAME three branches as the main account (ד1-A), against the amount
        // FROZEN on the record (ד2-A, Column A) — a no-charge month expects 0, so every
        // shekel paid in it becomes credit (ד3-A).
        const expected = amount > 0 ? (parseFloat(existing.amount ?? amount) || amount) : 0;
        const paidAmt = parseFloat(existing.paidAmount ?? existing.amount ?? expected);
        const overpay = Math.round((paidAmt - expected) * 100) / 100;
        if (overpay > 0) {
          const debtBefore = parseFloat(acc.openingDebt) || 0;
          acc.openingDebt = Math.round(
            ((parseFloat(acc.openingDebt) || 0) - overpay) * 100
          ) / 100;
          // Transparency note + double-count stamp, exactly as the main account (v2.14.12 / bug #4).
          const priorDebtPaid = Math.round(Math.max(0, Math.min(overpay, debtBefore)) * 100) / 100;
          const newCredit     = Math.round(Math.max(0, overpay - Math.max(0, debtBefore)) * 100) / 100;
          existing.debtOffset = {
            monthCharge: expected,
            surplus: overpay,
            priorDebtPaid: priorDebtPaid,
            newCredit: newCredit
          };
          existing.creditBanked = true;
        } else if (overpay < 0) {
          // Partial payment — the shortfall accrues (until v2.14.76 it was lost silently).
          const shortfall = Math.abs(overpay);
          acc.openingDebt = Math.round(
            ((parseFloat(acc.openingDebt) || 0) + shortfall) * 100
          ) / 100;
          existing.shortfallBanked = true;
          closed++;
        }
        // Full payment (overpay === 0) — nothing to do.
      }
    } else if (amount > 0) {
      // No record — unpaid, accumulate
      // ⭐ v2.14.62 — credit consumed, not wiped (main == extra). See closeMonthUnpaidForBuilding.
      acc.openingDebt = Math.round(
        ((parseFloat(acc.openingDebt) || 0) + amount) * 100
      ) / 100;
      closed++;
    }
  }
  return closed;
}

// ── Per-building extra-accounts month-close (v2.14.8, Option A) ────
// Wraps the per-tenant closeExtraAccountsUnpaid loop for ONE building, with the
// SAME idempotency contract as closeMonthUnpaidForBuilding. Uses a SEPARATE
// marker d.closedMonthsExtra[] (NOT the main d.closedMonths) because the main
// close and the extra-accounts close are two independent passes — sharing one
// marker would make the second pass skip after the first. Per Tal's locked
// principle "what's true for the main account is true for extra accounts too",
// extra accounts get the same double-accrual protection.
// Returns { changed, closed }. Mutates d in place; caller saves.
function closeExtraAccountsForBuilding(d, prevKey) {
  if (!d.paymentHistory) d.paymentHistory = {};
  if (!Array.isArray(d.closedMonthsExtra)) d.closedMonthsExtra = [];
  if (d.closedMonthsExtra.includes(prevKey)) return { changed: false, closed: 0 };

  let changed = false;
  let closed  = 0;
  for (const tenant of (d.tenants || [])) {
    const n = closeExtraAccountsUnpaid(d, tenant, prevKey);
    if (n > 0) { changed = true; closed += n; }
  }

  // Mark closed regardless of `changed` so a re-run is a NO-OP even when this
  // month had no extra-account debt to accrue.
  d.closedMonthsExtra.push(prevKey);
  changed = true;
  return { changed, closed };
}

// ── Extra accounts monthly close ─────────────────────────────
// Runs on the 1st alongside the original scheduleDailyCron.
// Only touches extraAccounts[].openingDebt — never touches tenant.openingDebt.
async function runMaintenanceCronWithAccounts() {
  // Only close extra accounts on the 1st of the month
  const now = new Date();
  if (now.getDate() !== 1) return;
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevKey  = prevDate.getFullYear() + '-' + String(prevDate.getMonth() + 1).padStart(2, '0');
  const users = loadUsers();
  let totalClosed = 0;
  for (const user of users) {
    if (!user.tenantId) continue;
    try {
      const d = loadTenantData(user.tenantId);
      if (!d.tenants || !d.tenants.length) continue;
      if (!d.paymentHistory) d.paymentHistory = {};
      const { changed, closed: n } = closeExtraAccountsForBuilding(d, prevKey);
      totalClosed += n;
      if (changed) {
        noteMonthClose(d, prevKey, 'extra', 'cron');   // v2.14.100
        saveTenantData(user.tenantId, { tenants: d.tenants, paymentHistory: d.paymentHistory, closedMonthsExtra: d.closedMonthsExtra, monthCloseLog: d.monthCloseLog });
      }
    } catch(e) {
      console.error(`[closeExtraAccounts:${user.tenantId}]`, e.message);
    }
  }
  if (totalClosed > 0) console.log(`[closeExtraAccounts] נצברו ${totalClosed} חובות חשבונות נוספים לחודש ${prevKey}`);
}

// Run extra-accounts cron daily at 08:05 (5 min after original maintenance cron)
// so it always runs after the main cron has finished.
function scheduleDailyCronWithAccounts() {
  const now  = new Date();
  const next = new Date();
  next.setHours(8, 5, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  const delay = next - now;
  setTimeout(() => {
    runMaintenanceCronWithAccounts();
    setInterval(runMaintenanceCronWithAccounts, 24 * 60 * 60 * 1000);
  }, delay);
  console.log(`[ExtraAccountsCron] יופעל ב-${next.toLocaleTimeString('he-IL')}`);
}
// Note: scheduleDailyCron() was already called above — the new one runs additionally
// to handle the extra accounts layer. Both are safe to run together because
// the original only touches tenant.openingDebt and the new one only touches acc.openingDebt.
scheduleDailyCronWithAccounts();

// ====================================================================
// SECTION 23 — AI ASSIST, BOOT & STARTUP
// Claude proxy for text improvement, WA session auto-reconnect on
// boot, and app.listen().
// ====================================================================

// ── POST /api/ai-improve ─────────────────────────────────────────
// Anthropic Claude proxy — ANTHROPIC_API_KEY stays server-side only
// v2.14.120 — the PROMPT is built here. The page used to send it, so any account could run
// any request on our key. Now: only "improve this message", capped in length and per day.
const AI_KINDS = {
  settings: { sys: 'אתה עוזר למנהלי ועד בית לשפר הודעות WhatsApp בעברית. כללים: כתוב בעברית טבעית ומכובדת. שמור על כל הפלייסהולדרים בפורמט {משתנה} בדיוק. הפלייסהולדרים: {שם} {חודש} {סכום} {שורת_חוב_קודם} {חוב_קודם} {שורת_זכות} {יתרת_זכות} {סה"כ} {סה"כ_כולל} {חשבונות} {יתרה} {לינק_פורטל}', ask: 'תעשה יותר ידידותית ומזמינה לתשלום' },
  bulletin: { sys: 'אתה עוזר למנהלי ועד בית לשפר הודעות WhatsApp בעברית. כללים: כתוב בעברית טבעית ומכובדת. שמור על כל הפלייסהולדרים בפורמט {משתנה}. הפלייסהולדרים: {שם} {תאריך}', ask: 'תעשה יותר ידידותית ומזמינה' },
  admin:    { sys: 'אתה עוזר לנציגי VaadPro לשפר הודעות WhatsApp ומייל בעברית. כתוב בעברית טבעית ומקצועית. שמור על כל הפלייסהולדרים בפורמט {משתנה} בדיוק', ask: 'תעשה יותר מקצועית וברורה' }
};
app.post('/api/ai-improve', (req, res, next) => {
  if (!req.headers['x-admin-token']) return authMiddleware(req, res, next);
  adminAuthMiddleware(req, res, next);
}, async (req, res) => {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return res.json({ ok: false, error: 'ANTHROPIC_API_KEY not configured on server' });
  const text = cleanText(req.body.text, 4000), instruction = cleanLine(req.body.instruction, 300);
  const kind = req.adminUser ? AI_KINDS.admin : (req.body.context === 'settings' ? AI_KINDS.settings : AI_KINDS.bulletin);
  if (!text) return res.json({ ok: false, error: 'רעננו את הדף (Ctrl+Shift+R) ונסו שוב' });
  if (rlTake('ai:' + (req.adminUser ? req.adminUser.email : req.user.tenantId), 40, 24 * HOUR)) return res.json({ ok: false, error: 'הגעתם ל-40 שיפורים ביום — אפשר להמשיך מחר' });
  const system = kind.sys + '. עסוק רק בשיפור ההודעה. החזר רק את ההודעה המשופרת בלבד, ללא הסברים וללא מרכאות.';
  const user = (instruction ? 'שפר לפי: "' + instruction + '"' : 'שפר את ההודעה — ' + kind.ask) + '\n\nהודעה:\n' + text;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        system: system || '',
        messages: [{ role: 'user', content: user }]
      })
    });
    const data = await r.json();
    const result = data?.content?.[0]?.text?.trim();
    if (result) return res.json({ ok: true, result });
    const errDetail = data?.error?.message || JSON.stringify(data).slice(0, 200);
    console.error('[ai-improve] Anthropic bad response:', errDetail);
    return res.json({ ok: false, error: 'Claude: ' + errDetail });
  } catch (e) {
    console.error('[ai-improve] error:', e.message);
    return res.json({ ok: false, error: e.message });
  }
});

// ── Auto-reconnect existing WA sessions on server startup (Railway restart) ──
// בלי זה: אחרי כל deploy כל ה-sessions נשארים disconnected בזיכרון,
// connection='open' לא נורה, ו-lastConnectedAt לא מתעדכן → לקוחות תקועים ב"ממתינים".
function reconnectExistingSessions() {
  if (WA_MODE !== 'server') return;
  let dirs = [];
  try { dirs = fs.readdirSync(WA_SESSIONS_DIR); } catch(e) { return; }
  const valid = dirs.filter(d => {
    try {
      const sd = path.join(WA_SESSIONS_DIR, d);
      if (!fs.statSync(sd).isDirectory()) return false;
      // session תקין = יש קובץ creds.json
      return fs.existsSync(path.join(sd, 'creds.json'));
    } catch(e) { return false; }
  });
  console.log(`[WA] startup reconnect — found ${valid.length} saved session(s)`);
  valid.forEach((tenantId, i) => {
    // השהיה מדורגת כדי לא להעמיס את הזיכרון/רשת בבת אחת
    setTimeout(() => {
      console.log(`[WA] reconnecting saved session: ${tenantId}`);
      try { initWa(tenantId); } catch(e) { console.error(`[WA] reconnect ${tenantId} failed:`, e.message); }
    }, i * 4000);
  });
}

// ── v2.14.119 — last middleware: every route error ends here (JSON, no stack to the client) ──
app.use((err, req, res, next) => {
  const status = (err && err.status >= 400 && err.status < 500) ? err.status : 500;
  if (status === 500) console.error('[route error]', req.method, req.path, err && err.stack ? err.stack : err);
  if (res.headersSent) return next(err);
  res.status(status).json({ ok: false, error: status === 413 ? 'הקובץ גדול מדי' : status < 500 ? 'בקשה לא תקינה' : 'שגיאת שרת' });
});

app.listen(PORT, () => {
  console.log('');
  console.log('╔══════════════════════════════════════╗');
  console.log('║   VaadPro v' + (SERVER_VERSION || '?') + ' – SaaS Server     ║');
  console.log('║   http://localhost:' + PORT + '              ║');
  console.log('╚══════════════════════════════════════╝');
  console.log('');
  const modeLabel = WA_MODE === 'server' ? '🚀 Server (Baileys on Railway)' : WA_MODE === 'cloud' ? '☁️  Cloud (WA Bridge)' : '💻 Local (legacy)';
  console.log('Mode:      ', modeLabel);
  console.log('Admin URL:  /admin');
  console.log('');
  if (WA_MODE === 'server') {
    console.log('WhatsApp: Baileys runs on Railway — customers scan QR in browser');
  } else if (WA_MODE === 'cloud') {
    console.log('WhatsApp: cloud mode – waiting for WA Bridge connections');
  } else {
    console.log('WhatsApp: local mode (legacy)');
  }
  console.log('');
  // הפעל reconnect ל-sessions קיימים אחרי שהשרת עלה
  setTimeout(reconnectExistingSessions, 2000);
});
