/**
 * decrypt-backup.js (v2.14.121) — opens an encrypted off-site backup.
 *   node scripts/decrypt-backup.js backup-daily-….zip.enc
 * Asks for the key (BACKUP_KEY). Needs only Node — no server, no npm install, no Railway.
 */
const fs = require('fs'), crypto = require('crypto'), readline = require('readline');
function decryptBackup(buf, pass) {
  if (buf.subarray(0, 5).toString() !== 'VPBK1') throw new Error('זה לא קובץ גיבוי מוצפן של VaadPro');
  const d = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(pass, buf.subarray(5, 21), 32), buf.subarray(21, 33));
  d.setAuthTag(buf.subarray(33, 49));
  try { return Buffer.concat([d.update(buf.subarray(49)), d.final()]); } catch (e) { throw new Error('המפתח שגוי, או שהקובץ פגום'); }
}
module.exports = { decryptBackup };
if (require.main === module) {
  const file = process.argv[2];
  if (!file) { console.error('שימוש: node scripts/decrypt-backup.js <קובץ.zip.enc>'); process.exit(1); }
  const run = pass => {
    try {
      const out = file.replace(/\.enc$/, '').replace(/(\.zip)?$/, '.zip');
      if (fs.existsSync(out)) throw new Error('הקובץ כבר קיים: ' + out);
      fs.writeFileSync(out, decryptBackup(fs.readFileSync(file), String(pass).trim()));
      console.log('✅ נפתח: ' + out);
    } catch (e) { console.error('❌ ' + e.message); process.exitCode = 1; }
  };
  if (process.env.BACKUP_KEY) run(process.env.BACKUP_KEY);
  else { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question('BACKUP_KEY: ', a => { rl.close(); run(a); }); }
}
