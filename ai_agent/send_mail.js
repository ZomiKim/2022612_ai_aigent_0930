// 초안 파일을 메일로 보내는 스크립트입니다. 승인 코드가 없으면 보내지 않고 미리보기만 합니다.
//
// 사용법
//   node send_mail.js naver <초안.md>                     미리보기와 승인 코드 확인 (접속 안 함)
//   node send_mail.js naver <초안.md> --confirm <코드>    승인한 내용 그대로 발송
//
// 초안 파일 형식 (머리말 다음에 빈 줄, 그 아래가 본문)
//   To: someone@example.com
//   Cc: other@example.com
//   Subject: 제목
//   From-Name: 보내는 사람 표시 이름 (선택, 보내는 주소는 계정 설정 그대로)
//
//   본문

const fs = require('fs');
const path = require('path');
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const { loadEnv, getAccount, mask } = require('./fetch_mail.js');

const ENV_PATH = path.join(__dirname, 'config', 'email.env');

const SMTP = {
  naver: { prefix: 'NAVER', host: 'smtp.naver.com', domain: 'naver.com' },
  google: { prefix: 'GOOGLE', host: 'smtp.gmail.com', domain: 'gmail.com' },
};

const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

function parseDraft(text) {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  const blank = lines.indexOf('');
  if (blank < 0) throw new Error('머리말(To, Subject)과 본문 사이에 빈 줄이 필요합니다.');

  const headers = {};
  for (const line of lines.slice(0, blank)) {
    const match = line.match(/^(To|Cc|Subject|In-Reply-To|From-Name):\s*(.*?)\s*$/i);
    if (!match) throw new Error(`알 수 없는 머리말입니다: ${line.split(':')[0]}`);
    headers[match[1].toLowerCase()] = match[2];
  }

  const addresses = (value = '') => value.split(',').map((a) => a.trim()).filter(Boolean);
  const draft = {
    to: addresses(headers.to),
    cc: addresses(headers.cc),
    subject: headers.subject || '',
    inReplyTo: headers['in-reply-to'] || '',
    fromName: headers['from-name'] || '',
    body: lines.slice(blank + 1).join('\n').trim(),
  };
  const invalid = [...draft.to, ...draft.cc].filter((a) => !ADDRESS.test(a));
  if (invalid.length) throw new Error(`메일 주소 형식을 확인해 주세요: ${invalid.join(', ')}`);
  if (!draft.to.length || !draft.subject || !draft.body) throw new Error('받는 사람, 제목, 본문은 꼭 필요합니다.');
  if (/[<>"@]/.test(draft.fromName)) throw new Error('From-Name에는 < > " @ 문자를 쓸 수 없습니다. 보내는 주소는 계정 설정 그대로 사용됩니다.');
  if (draft.inReplyTo && !/^<[^<>\s]+>$/.test(draft.inReplyTo)) throw new Error('In-Reply-To 값은 <메일 ID> 형식이어야 합니다.');
  return draft;
}

// 승인 코드는 계정과 초안 내용으로 만듭니다. 한 글자라도 바뀌면 다시 승인받아야 합니다.
function approvalCode(provider, draft) {
  return crypto.createHash('sha256').update(JSON.stringify([provider, draft])).digest('hex').slice(0, 8);
}

function buildMessage(from, draft) {
  const encodeWords = (text) => (text.match(/[\s\S]{1,15}/gu) || [])
    .map((chunk) => `=?UTF-8?B?${Buffer.from(chunk).toString('base64')}?=`)
    .join('\r\n ');
  const headers = [
    `From: ${draft.fromName ? `${encodeWords(draft.fromName)} <${from}>` : from}`,
    `To: ${draft.to.join(',\r\n ')}`,
    ...(draft.cc.length ? [`Cc: ${draft.cc.join(',\r\n ')}`] : []),
    `Subject: ${encodeWords(draft.subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${from.split('@')[1]}>`,
    ...(draft.inReplyTo ? [`In-Reply-To: ${draft.inReplyTo}`, `References: ${draft.inReplyTo}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
  ];
  const body = Buffer.from(draft.body.replace(/\n/g, '\r\n')).toString('base64').match(/.{1,76}/g).join('\r\n');
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`;
}

// 재시도하지 않습니다. 결과가 불확실하면 보낸편지함을 먼저 확인해야 합니다.
// 465번 포트는 처음부터 암호화(SSL/TLS)로 연결하고, 587번 포트는 연결한 뒤 STARTTLS로 암호화합니다.
// 두 경우 모두 서버 인증서를 검증하며, 암호화되기 전에는 계정 정보를 보내지 않습니다.
function send({ user, password, host, port }, draft, connect = () => (port === 587 ? net.connect({ host, port }) : tls.connect({ host, port, servername: host }))) {
  return new Promise((resolve, reject) => {
    let socket = connect();
    let buffer = '';
    let waiting = null;
    let dataSent = false;

    const fail = (error) => {
      socket.destroy();
      reject(dataSent ? new Error(`발송 결과가 불확실합니다. 다시 보내지 말고 보낸편지함을 확인해 주세요. (${error.message})`) : error);
    };

    const reply = () => new Promise((done) => { waiting = done; });
    const expect = async (line, code) => {
      const next = reply();
      if (line !== null) socket.write(`${line}\r\n`);
      const response = await next;
      if (!response.startsWith(code)) {
        // 서버가 분명히 거절한 경우는 발송되지 않은 것입니다.
        dataSent = false;
        throw new Error(`메일 서버가 거절했습니다 (응답 코드 ${response.slice(0, 3)}).`);
      }
    };

    async function run(greeting) {
      await greeting.then((response) => {
        if (!response.startsWith('220')) throw new Error('메일 서버에 연결할 수 없습니다.');
      });
      await expect('EHLO localhost', '250');
      if (port === 587) {
        await expect('STARTTLS', '220');
        await upgrade();
        await expect('EHLO localhost', '250');
      }
      await expect(`AUTH PLAIN ${Buffer.from(`\0${user}\0${password}`).toString('base64')}`, '235');
      await expect(`MAIL FROM:<${user}>`, '250');
      for (const to of [...draft.to, ...draft.cc]) await expect(`RCPT TO:<${to}>`, '25');
      await expect('DATA', '354');
      const message = buildMessage(user, draft);
      dataSent = true;
      await expect(`${message}.`, '250');
      socket.end('QUIT\r\n');
      resolve();
    }

    const attach = (sock) => {
      sock.setEncoding('latin1');
      sock.setTimeout(20000, () => fail(new Error('서버 응답 시간이 초과되었습니다.')));
      sock.on('error', fail);
      sock.on('close', () => fail(new Error('서버와의 연결이 끊어졌습니다.')));
      sock.on('data', (chunk) => {
        buffer += chunk;
        // 여러 줄 응답은 "코드 + 공백"으로 시작하는 줄에서 끝납니다.
        const last = buffer.match(/(?:^|\r\n)(\d{3} [^\r\n]*)\r\n$/);
        if (!last || !waiting) return;
        const done = waiting;
        waiting = null;
        buffer = '';
        done(last[1]);
      });
    };

    // STARTTLS 승인 뒤 같은 연결을 암호화 연결로 바꿉니다.
    const upgrade = () => new Promise((ok, bad) => {
      const plain = socket;
      plain.removeAllListeners('data');
      plain.removeAllListeners('error');
      plain.removeAllListeners('close');
      plain.setTimeout(0);
      buffer = '';
      const secure = tls.connect({ socket: plain, servername: host });
      secure.once('secureConnect', ok);
      secure.once('error', bad);
      socket = secure;
      attach(secure);
    });

    attach(socket);
    run(reply()).catch(fail);
  });
}

async function main() {
  const [provider, file, flag, code] = process.argv.slice(2);
  if (!Object.hasOwn(SMTP, provider) || !file) {
    throw new Error('사용법: node send_mail.js [naver | google] <초안.md> [--confirm <코드>]');
  }
  const draft = parseDraft(fs.readFileSync(file, 'utf8'));
  const expected = approvalCode(provider, draft);

  if (flag !== '--confirm') {
    const content = `보내는 사람 표시 이름: ${draft.fromName || '(계정 기본값)'}\n받는 사람: ${draft.to.join(', ')}\n참조: ${draft.cc.join(', ') || '(없음)'}\n제목: ${draft.subject}\n첨부: (지원하지 않음)\n\n${draft.body}`;
    console.log(`[컨펌 필요] 아직 보내지 않았습니다.\n보내는 계정: ${provider}\n`);
    console.log(mask(content));
    if (mask(content) !== content) console.log('\n※ 주의: 민감 정보로 보이는 값이 있어 ***로 가렸습니다. 초안에는 원문이 들어 있습니다.');
    console.log(`\n이 내용으로 보내려면:\n  node send_mail.js ${provider} "${file}" --confirm ${expected}`);
    return;
  }
  if (code !== expected) throw new Error('승인 코드가 다릅니다. 초안이 바뀌었을 수 있으니 미리보기부터 다시 확인해 주세요.');

  const env = loadEnv(ENV_PATH);
  const account = getAccount(env, provider);
  if (account.problems.length) throw new Error(account.problems.join(', '));
  const { prefix, host, domain } = SMTP[provider];

  await send({
    user: account.user.includes('@') ? account.user : `${account.user}@${domain}`,
    password: account.password,
    host: env[`${prefix}_SMTP_SERVER`] || host,
    port: Number(env[`${prefix}_SMTP_PORT`]) || 465,
  }, draft);
  console.log('[완료] 메일을 보냈습니다.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[에러] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseDraft, approvalCode, buildMessage, send };
