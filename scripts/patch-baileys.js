/**
 * patch-baileys.js — v2.14.101
 *
 * WhatsApp (2026) rejects a companion that identifies as Platform.WEB: the
 * socket closes with 405 "Connection Failure" BEFORE any QR is emitted, and an
 * already-linked session cannot log in either (Tal's building, 1.12.2026:
 * `[WA:…] closed — code=405` every few seconds). Upstream Baileys (6.7.24 and
 * 7.0.0-rc14) still sends WEB in getUserAgent(). The fix used by other
 * Baileys projects: send Platform.MACOS instead. Only that one field changes —
 * webSubPlatform stays WEB_BROWSER (browser tuple 'Chrome', no syncFullHistory),
 * which is the combination that gets a QR (Baileys #2880).
 *
 * Runs twice, both idempotent:
 *   1. npm postinstall (package.json) — patches node_modules at build time;
 *   2. top of server.js, BEFORE require('@whiskeysockets/baileys') — so a
 *      build that skipped postinstall is still patched at boot.
 * Never throws to the caller: a failure is logged and the server starts as before.
 */
'use strict';
const fs   = require('fs');
const path = require('path');

const MARK = '/* vaadpro-platform-patch */';
const WEB_RE = /proto\.ClientPayload\.UserAgent\.Platform\.WEB\b/g;

/**
 * Pure: patch the source of validate-connection.js.
 * Only the getUserAgent() body is touched (WEB_BROWSER in getWebInfo is a
 * different enum and is not matched — `\b` stops at "WEB_").
 * @param {string} src
 * @returns {{src:string, status:'patched'|'already'|'notfound'}}
 */
function patchPlatformSource(src) {
  if (typeof src !== 'string') return { src, status: 'notfound' };
  if (src.includes(MARK)) return { src, status: 'already' };
  const start = src.indexOf('getUserAgent');
  if (start < 0) return { src, status: 'notfound' };
  // body of getUserAgent = from its name to the next top-level "};"
  const end = src.indexOf('\n};', start);
  if (end < 0) return { src, status: 'notfound' };
  const body = src.slice(start, end);
  if (!WEB_RE.test(body)) return { src, status: 'notfound' };
  WEB_RE.lastIndex = 0;
  const patched = body.replace(WEB_RE, 'proto.ClientPayload.UserAgent.Platform.MACOS ' + MARK);
  return { src: src.slice(0, start) + patched + src.slice(end), status: 'patched' };
}

/** Locate node_modules/@whiskeysockets/baileys/lib/Utils/validate-connection.js */
function locateValidateConnection(fromDir) {
  const candidates = [];
  try {
    const main = require.resolve('@whiskeysockets/baileys', { paths: [fromDir || process.cwd()] });
    candidates.push(path.join(path.dirname(main), 'Utils', 'validate-connection.js'));
  } catch (e) { /* not resolvable — fall back to the plain path */ }
  candidates.push(path.join(fromDir || process.cwd(), 'node_modules', '@whiskeysockets', 'baileys', 'lib', 'Utils', 'validate-connection.js'));
  return candidates.find(p => { try { return fs.existsSync(p); } catch (e) { return false; } }) || null;
}

/**
 * Apply the patch on disk. Idempotent; never throws.
 * @param {{log?:Function, dir?:string}} [opts]
 * @returns {{status:string, file:string|null, error?:string}}
 */
function applyBaileysPatch(opts) {
  const log = (opts && opts.log) || console.log;
  const dir = (opts && opts.dir) || path.join(__dirname, '..');
  let file = null;
  try {
    file = locateValidateConnection(dir);
    if (!file) { log('[baileys-patch] validate-connection.js not found — skipped'); return { status: 'missing', file: null }; }
    const src = fs.readFileSync(file, 'utf8');
    const r = patchPlatformSource(src);
    if (r.status === 'patched') fs.writeFileSync(file, r.src, 'utf8');
    log(`[baileys-patch] platform=MACOS — ${r.status}`);
    return { status: r.status, file };
  } catch (e) {
    log('[baileys-patch] failed: ' + e.message);
    return { status: 'error', file, error: e.message };
  }
}

module.exports = { patchPlatformSource, locateValidateConnection, applyBaileysPatch, MARK };

if (require.main === module) applyBaileysPatch();
