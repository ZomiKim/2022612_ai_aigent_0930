// 구글 캘린더 연동을 읽기 전용으로 확인하고, 오늘(KST) 일정을 보여 주는 스크립트입니다.
// 일정을 만들거나 바꾸거나 지우지 않습니다.
//
// 사용법: node calendar_check.js

const fs = require('fs');
const path = require('path');
const { loadEnv } = require('./fetch_mail.js');

const CONFIG = path.join(__dirname, 'config');

async function api(url, accessToken) {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20000) });
  const json = await response.json();
  if (!response.ok) {
    const reason = json.error?.errors?.[0]?.reason || json.error?.status || response.status;
    throw new Error(`캘린더 요청 실패 (${response.status} ${reason}). ${json.error?.message || ''}`.trim());
  }
  return json;
}

async function main() {
  const env = loadEnv(path.join(CONFIG, 'calendar.env'));
  const tokenPath = path.join(CONFIG, 'google_token.json');
  if (!fs.existsSync(tokenPath)) throw new Error('google_token.json이 없습니다. 먼저 node google_auth.js로 승인해 주세요.');
  const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));

  const refreshed = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token', refresh_token: saved.refresh_token,
      client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
    }),
    signal: AbortSignal.timeout(20000),
  });
  const access = await refreshed.json();
  if (!refreshed.ok) throw new Error(`액세스 토큰 갱신 실패 (${refreshed.status} ${access.error || ''}). 다시 승인이 필요할 수 있습니다.`);
  console.log('토큰 갱신: 정상');

  const list = await api('https://www.googleapis.com/calendar/v3/users/me/calendarList?maxResults=50', access.access_token);
  console.log(`접근 가능한 캘린더: ${list.items.length}개`);
  const primary = list.items.find((c) => c.primary) || list.items[0];
  if (!primary) throw new Error('접근 가능한 캘린더가 없습니다.');

  const kst = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const params = new URLSearchParams({
    timeMin: `${kst}T00:00:00+09:00`, timeMax: `${kst}T23:59:59+09:00`,
    singleEvents: 'true', orderBy: 'startTime', maxResults: '50',
  });
  const events = await api(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(primary.id)}/events?${params}`, access.access_token);
  console.log(`기본 캘린더의 오늘(${kst}) 일정: ${events.items.length}건`);
  for (const event of events.items) {
    const start = event.start?.dateTime ? event.start.dateTime.slice(11, 16) : '종일';
    const end = event.end?.dateTime ? `~${event.end.dateTime.slice(11, 16)}` : '';
    console.log(`- ${start}${end} ${event.summary || '(제목 없음)'}`);
  }
  console.log('[완료] 읽기 전용 연동 확인이 끝났습니다.');
}

main().catch((error) => {
  console.error(`[에러] ${error.message}`);
  process.exitCode = 1;
});
