// 구글 캘린더 읽기 전용 로그인 승인을 받아 토큰을 저장하는 스크립트입니다. (한 번만 실행)
//
// 사용법: node google_auth.js
//   1. 브라우저가 열리면 구글 계정으로 로그인하고 "일정 보기" 권한을 승인합니다.
//   2. 승인 결과는 이 컴퓨터(127.0.0.1)로만 돌아오며, 받은 토큰은 config/google_token.json에 저장됩니다.
//
// 요청하는 권한: 기본은 calendar.readonly (읽기만 가능). --write를 붙이면 calendar.events가 더해집니다.
// 예: node google_auth.js --force --write   (기존 토큰은 새 승인이 성공했을 때만 교체됩니다.)
// 토큰과 비밀번호는 화면에 출력하지 않습니다.

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { exec } = require('child_process');
const { loadEnv } = require('./fetch_mail.js');

const CONFIG = path.join(__dirname, 'config');
// 기본은 읽기 전용입니다. --write를 붙이면 일정 등록·수정 권한(calendar.events)을 함께 요청합니다.
// calendar.events만으로는 캘린더 목록을 읽을 수 없어 calendar.readonly를 함께 요청합니다.
// 일정 삭제·변경은 README.md 3장에 따라 실행 전에 반드시 [컨펌 필요]로 승인받습니다.
const WRITE = process.argv.includes('--write');
const BASE = 'https://www.googleapis.com/auth/';
const SCOPES = WRITE ? ['calendar.readonly', 'calendar.events'] : ['calendar.readonly'];
const SCOPE = SCOPES.map((s) => BASE + s).join(' ');
const TOKEN_PATH = path.join(CONFIG, 'google_token.json');
const WAIT_MS = 5 * 60 * 1000;

const b64url = (buffer) => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function main() {
  const env = loadEnv(path.join(CONFIG, 'calendar.env'));
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = env;
  if (!clientId || !clientSecret) throw new Error('calendar.env의 GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET을 확인해 주세요.');
  if (fs.existsSync(TOKEN_PATH) && !process.argv.includes('--force')) {
    throw new Error('이미 google_token.json이 있습니다. 다시 받으려면 --force를 붙여 주세요. (기존 파일은 덮어쓰지 않고 중단합니다.)');
  }

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/') { res.writeHead(404).end(); return; }
      const error = url.searchParams.get('error');
      const ok = !error && url.searchParams.get('state') === state && url.searchParams.get('code');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(ok ? '<h3>승인이 완료되었습니다. 이 창을 닫으셔도 됩니다.</h3>' : '<h3>승인에 실패했습니다. 터미널을 확인해 주세요.</h3>');
      server.close();
      clearTimeout(timer);
      if (ok) resolve(url.searchParams.get('code'));
      else reject(new Error(error ? `승인이 거절되었습니다 (${error}).` : '승인 응답이 올바르지 않습니다.'));
    });
    const timer = setTimeout(() => { server.close(); reject(new Error('5분 안에 승인이 완료되지 않아 중단했습니다.')); }, WAIT_MS);
    server.listen(0, '127.0.0.1', () => {
      const redirectUri = `http://127.0.0.1:${server.address().port}`;
      server.redirectUri = redirectUri;
      const authUrl = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'consent', state, code_challenge: challenge, code_challenge_method: 'S256',
      });
      process.env.__REDIRECT = redirectUri;
      console.log('브라우저에서 구글 로그인 후 "일정 보기" 권한을 승인해 주세요. (5분 안에)');
      console.log('창이 자동으로 열리지 않으면 아래 주소를 브라우저에 붙여 넣어 주세요.\n' + authUrl);
      exec(`start "" "${authUrl}"`);
    });
  });

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret,
      redirect_uri: process.env.__REDIRECT, code_verifier: verifier,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const token = await response.json();
  if (!response.ok) throw new Error(`토큰 발급 실패 (${response.status} ${token.error || ''}).`);
  if (!token.refresh_token) throw new Error('refresh_token을 받지 못했습니다. 구글 계정의 앱 접근 권한을 삭제한 뒤 다시 실행해 주세요.');
  const missing = SCOPES.filter((s) => !String(token.scope || '').includes(BASE + s));
  if (missing.length) throw new Error(`승인되지 않은 권한이 있습니다: ${missing.join(', ')}. 승인 화면에서 모든 권한을 허용해 주세요.`);

  fs.writeFileSync(TOKEN_PATH, JSON.stringify({
    refresh_token: token.refresh_token, scope: token.scope, token_type: token.token_type, saved_at: new Date().toISOString(),
  }, null, 2));
  console.log(`[완료] ${WRITE ? '일정 읽기와 등록·수정' : '일정 읽기 전용'} 권한을 승인받아 토큰을 저장했습니다. (권한: ${token.scope.split(' ').map((s) => s.split('/').pop()).join(', ')})`);
}

main().catch((error) => {
  console.error(`[에러] ${error.message}`);
  process.exitCode = 1;
});
