// 초안 파일을 메일 계정의 "임시보관함"에 저장하는 스크립트입니다. 메일을 보내지는 않습니다.
//
// 사용법
//   node save_draft.js naver <초안.md>      네이버 임시보관함에 저장
//   node save_draft.js google <초안.md>     구글 임시보관함에 저장
//
// 초안 파일 형식은 send_mail.js와 같습니다. 받는 사람(To)이 [확인 필요: ...]이거나 비어 있으면
// 받는 사람 없이 저장하며, 임시보관함에서 주소를 채운 뒤 직접 보낼 수 있습니다.
// 기존 메일은 읽거나 바꾸거나 지우지 않고, 새 임시 메일 1건만 추가합니다.

const fs = require('fs');
const path = require('path');
const tls = require('tls');
const crypto = require('crypto');
const { loadEnv, getAccount } = require('./fetch_mail.js');

const ENV_PATH = path.join(__dirname, 'config', 'email.env');
const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

function parseDraft(text) {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const blank = lines.indexOf('');
  if (blank < 0) throw new Error('머리말과 본문 사이에 빈 줄이 필요합니다.');
  const headers = {};
  for (const line of lines.slice(0, blank)) {
    const match = line.match(/^(To|Cc|Subject|In-Reply-To|From-Name):\s*(.*?)\s*$/i);
    if (!match) throw new Error(`알 수 없는 머리말입니다: ${line.split(':')[0]}`);
    headers[match[1].toLowerCase()] = match[2];
  }
  if (headers.cc) throw new Error('참조(Cc)가 있는 메일은 저장하지 않습니다. (단체 메일 제외 원칙)');
  const to = (headers.to || '').split(',').map((a) => a.trim()).filter((a) => a && !a.startsWith('[확인 필요'));
  if (to.length > 1) throw new Error('받는 사람이 2명 이상인 메일은 저장하지 않습니다. (단체 메일 제외 원칙)');
  if (to.some((a) => !ADDRESS.test(a))) throw new Error(`메일 주소 형식을 확인해 주세요: ${to.join(', ')}`);
  const draft = {
    to,
    subject: headers.subject || '',
    inReplyTo: headers['in-reply-to'] || '',
    fromName: headers['from-name'] || '',
    body: lines.slice(blank + 1).join('\n').trim(),
  };
  if (/[<>"@]/.test(draft.fromName)) throw new Error('From-Name에는 < > " @ 문자를 쓸 수 없습니다.');
  if (!draft.subject || !draft.body) throw new Error('제목과 본문은 꼭 필요합니다.');
  return draft;
}

function buildMessage(from, draft, messageId) {
  const encodeWords = (text) => (text.match(/[\s\S]{1,15}/gu) || [])
    .map((chunk) => `=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`)
    .join('\r\n ');
  const headers = [
    `From: ${draft.fromName ? `${encodeWords(draft.fromName)} <${from}>` : from}`,
    ...(draft.to.length ? [`To: ${draft.to[0]}`] : []),
    `Subject: ${encodeWords(draft.subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${messageId}`,
    ...(draft.inReplyTo && /^<[^<>\s]+>$/.test(draft.inReplyTo) ? [`In-Reply-To: ${draft.inReplyTo}`, `References: ${draft.inReplyTo}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(draft.body.replace(/\n/g, '\r\n')).toString('base64').match(/.{1,76}/g).join('\r\n');
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

// 재시도하지 않습니다. 저장 결과가 불확실하면 임시보관함을 먼저 확인해야 합니다.
function saveDraft({ user, password, host }, message, messageId) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: 993, servername: host });
    let buffer = '';
    let tag = 0;
    let pending = null;
    let appended = false;

    const fail = (error) => {
      socket.destroy();
      reject(appended ? new Error(`저장 결과가 불확실합니다. 다시 저장하지 말고 임시보관함을 확인해 주세요. (${error.message})`) : error);
    };

    const quote = (value) => `"${value.replace(/[\\"]/g, '\\$&')}"`;
    const command = (text, literal) => new Promise((ok, bad) => {
      pending = { id: `A${++tag}`, ok, bad, literal };
      socket.write(`${pending.id} ${text}\r\n`);
    });

    const check = () => {
      if (!pending) return;
      if (pending.literal !== undefined && /(?:^|\r\n)\+[^\r\n]*\r\n/.test(buffer)) {
        const { literal } = pending;
        pending.literal = undefined;
        buffer = '';
        appended = true;
        socket.write(`${literal}\r\n`);
        return;
      }
      const done = buffer.match(new RegExp(`(?:^|\\r\\n)${pending.id} (OK|NO|BAD)[^\\r\\n]*\\r\\n`));
      if (!done) return;
      const { ok, bad } = pending;
      const response = buffer;
      pending = null;
      buffer = '';
      if (done[1] === 'OK') ok(response);
      else bad(new Error(`메일 서버가 요청을 거절했습니다 (${done[1]}). 계정과 IMAP 사용 설정을 확인해 주세요.`));
    };

    async function run() {
      await command(`LOGIN ${quote(user)} ${quote(password)}`);
      const list = await command('LIST "" "*"');
      const boxes = [...list.matchAll(/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.+?)\r?$/gim)].map((m) => ({ flags: m[1], name: m[2] }));
      const box = boxes.find((b) => /\\Drafts/i.test(b.flags)) || boxes.find((b) => /^"?(drafts?|&.*)"?$/i.test(b.name) && /draft/i.test(b.name));
      if (!box) throw new Error('임시보관함 폴더를 찾지 못했습니다.');
      await command(`APPEND ${box.name} (\\Draft) {${Buffer.byteLength(message, 'latin1')}}`, message);
      await command(`EXAMINE ${box.name}`);
      const found = await command(`SEARCH HEADER Message-ID ${quote(messageId)}`);
      const count = ((found.match(/^\* SEARCH ?(.*)$/m) || [])[1] || '').trim().split(/\s+/).filter(Boolean).length;
      await command('LOGOUT').catch(() => {});
      socket.end();
      resolve({ folder: box.name, found: count });
    }

    let started = false;
    socket.setEncoding('latin1');
    socket.setTimeout(20000, () => fail(new Error('서버 응답 시간이 초과되었습니다.')));
    socket.on('error', fail);
    socket.on('close', () => { if (!pending) return; fail(new Error('서버와의 연결이 끊어졌습니다.')); });
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (!started) {
        if (!buffer.includes('\r\n')) return;
        started = true;
        buffer = '';
        run().catch(fail);
        return;
      }
      check();
    });
  });
}

async function main() {
  const [provider, file] = process.argv.slice(2);
  if (!['naver', 'google'].includes(provider) || !file) {
    throw new Error('사용법: node save_draft.js [naver | google] <초안.md>');
  }
  const draft = parseDraft(fs.readFileSync(file, 'utf8'));
  const env = loadEnv(ENV_PATH);
  const account = getAccount(env, provider);
  if (account.problems.length) throw new Error(account.problems.join(', '));
  const address = account.user.includes('@') ? account.user : `${account.user}@${provider === 'naver' ? 'naver.com' : 'gmail.com'}`;
  const messageId = `<${crypto.randomUUID()}@${address.split('@')[1]}>`;
  const message = buildMessage(address, draft, messageId);
  const result = await saveDraft({ user: account.user, password: account.password, host: account.host }, message, messageId);
  console.log(`[완료] ${provider} 임시보관함에 저장했습니다. (폴더: ${result.folder}, 확인된 건수: ${result.found})`);
  console.log(draft.to.length ? '메일은 보내지 않았습니다.' : '받는 사람은 비어 있습니다. 임시보관함에서 주소를 채운 뒤 보내 주세요. 메일은 보내지 않았습니다.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[에러] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseDraft, buildMessage };
