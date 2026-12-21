#!/usr/bin/env node
// Makes the value for DEVELOPER_UNLOCK_SHA256 in learning-model.js from a passphrase
// that you choose. The passphrase is read without echo and is not saved anywhere.
//   node scripts/developer_unlock_hash.cjs
// Only the printed 64 hex digits go into the code; keep the passphrase to yourself.
'use strict';
const crypto = require('node:crypto');

const SALT = 'abema-comment-analyzer/developer-limit/v1';
const ITERATIONS = 600000;
const MIN_LENGTH = 16;

function unlockHash(passphrase) {
  const token = crypto.pbkdf2Sync(Buffer.from(passphrase, 'utf8'), Buffer.from(SALT, 'utf8'), ITERATIONS, 32, 'sha256');
  return crypto.createHash('sha256').update(token).digest('hex');
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) {
      let text = '';
      input.setEncoding('utf8');
      input.on('data', chunk => { text += chunk; }).on('end', () => resolve(text.replace(/\r?\n$/, ''))).on('error', reject);
      return;
    }
    process.stderr.write(prompt);
    input.setRawMode(true); input.resume(); input.setEncoding('utf8');
    let value = '';
    const done = result => { input.setRawMode(false); input.pause(); input.removeListener('data', onData); process.stderr.write('\n'); resolve(result); };
    function onData(chunk) {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done(value);
        if (ch === '\u0003') { process.stderr.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('');
        else value += ch;
      }
    }
    input.on('data', onData);
  });
}

async function main() {
  const first = await readHidden('合言葉: ');
  if ([...first].length < MIN_LENGTH) throw new Error(`合言葉は${MIN_LENGTH}文字以上にしてください。`);
  if (process.stdin.isTTY && await readHidden('もう一度: ') !== first) throw new Error('2回の入力が一致しません。');
  process.stdout.write(unlockHash(first) + '\n');
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exit(1); });
module.exports = { unlockHash, SALT, ITERATIONS, MIN_LENGTH };
