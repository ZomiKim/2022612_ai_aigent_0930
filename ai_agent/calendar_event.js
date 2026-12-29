// 구글 캘린더 일정을 등록·수정·삭제하는 스크립트입니다. (규칙: workspace/01_Daily_Briefing/skill/calendar_manager.md)
//
// 사용법 (일정 내용은 표준 입력으로 JSON을 전달합니다. 별도 파일로 저장하지 않습니다.)
//   node calendar_event.js add     < 요청.json    미리보기와 승인 코드만 보여 줍니다. (캘린더를 바꾸지 않음)
//   node calendar_event.js update  < 요청.json
//   node calendar_event.js delete  < 요청.json
//   node calendar_event.js <동작> --confirm <코드> < 같은 요청.json    승인한 내용 그대로 반영
//
// add 요청 예)
//   { "title": "팀 회의", "category": "내부업무", "date": "2026-12-28", "startTime": "14:00", "endTime": "15:00",
//     "location": "본사 3층", "description": "안건 검토", "attendees": ["김OO", "이OO"], "reminderMinutes": [30] }
//   종일: { "title": "연차", "category": "개인일정", "date": "2026-12-28", "allDay": true, "endDate": "2026-12-30" }
//   반복: "repeat": { "freq": "WEEKLY", "count": 4 }  (freq: DAILY|WEEKLY|MONTHLY|YEARLY, count 또는 until)
//
// update / delete 요청 예) 대상은 날짜+제목(match) 또는 eventId로 지정합니다.
//   { "match": { "date": "2026-12-28", "title": "팀 회의" }, "changes": { "startTime": "15:00", "endTime": "16:00" } }
//   { "match": { "date": "2026-12-28", "title": "팀 회의" } }
//   반복 일정은 "scope": "instance"(해당 회차만) 또는 "all"(전체)을 반드시 지정합니다.
//
// 지키는 규칙: 시간대 KST / 종료 시간이 없으면 만들지 않음 / 분류가 없으면 만들지 않음 / 참석자는 이메일 초대 없이
// 설명에 텍스트로만 기록 / 알림 설정은 요청 때만 / 기본 캘린더 기준 중복·시간 충돌 안내 / 반영 후 다시 조회해 확인.
// 승인 코드는 요청 내용이 한 글자라도 바뀌면 달라집니다. 토큰과 인증 정보는 출력하지 않습니다.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadEnv } = require('./fetch_mail.js');

const CONFIG = path.join(__dirname, 'config');
const API = 'https://www.googleapis.com/calendar/v3';
const TZ = 'Asia/Seoul';

// 분류 → [색상 이름, Google 이벤트 색상 ID]  (색상 ID는 calendar colors API로 확인한 값)
const COLORS = {
  회식: ['Grape', '3'], 개인일정: ['Basil', '10'], 개인약속: ['Blueberry', '9'], 내부업무: ['Banana', '5'],
  외부업무: ['Tomato', '11'], 야외운동: ['Tangerine', '6'], 실내운동: ['Flamingo', '4'], 여행: ['Tomato', '11'], 공부: ['Tomato', '11'],
};
const COLOR_NAME = Object.fromEntries(Object.values(COLORS).map(([name, id]) => [id, name]));

const fail = (message) => { throw new Error(message); };
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

function isDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
const isTime = (value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value || '');
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

// ---------- 요청 검증과 일정 본문 만들기 ----------

// 날짜·시간 입력(date, endDate, startTime, endTime, allDay)에서 start/end를 만듭니다.
function buildTimes(t) {
  if (!isDate(t.date)) fail('date는 YYYY-MM-DD 형식의 실제 날짜여야 합니다.');
  const endDate = t.endDate || t.date;
  if (!isDate(endDate)) fail('endDate는 YYYY-MM-DD 형식의 실제 날짜여야 합니다.');
  if (endDate < t.date) fail('종료일이 시작일보다 앞섭니다.');
  const year = Number(t.date.slice(0, 4));
  const thisYear = Number(kstToday().slice(0, 4));
  if (year >= thisYear + 2 && !t.futureYearConfirmed) {
    fail(`입력한 연도(${year})가 현재 연도보다 2년 이상 뒤입니다. 사용자에게 날짜가 맞는지 확인한 뒤 "futureYearConfirmed": true를 넣어 주세요.`);
  }
  if (t.allDay) {
    return { start: { date: t.date }, end: { date: addDays(endDate, 1) }, label: endDate === t.date ? `${t.date} (종일)` : `${t.date} ~ ${endDate} (종일)` };
  }
  if (!isTime(t.startTime)) fail('시작 시간(startTime, HH:MM)이 필요합니다. 종일 일정이면 "allDay": true를 지정해 주세요.');
  if (!t.endTime && !t.endDate) {
    // 사용자 지시(2026-12-24): 단일 일정은 종료 시간을 묻지 않는다. 구글은 종료가 필요하므로 구글 기본 길이(1시간)로 둔다.
    const kst = new Date(new Date(`${t.date}T${t.startTime}:00+09:00`).getTime() + 3600e3 + 9 * 3600e3).toISOString();
    return {
      start: { dateTime: `${t.date}T${t.startTime}:00+09:00`, timeZone: TZ },
      end: { dateTime: `${kst.slice(0, 19)}+09:00`, timeZone: TZ },
      label: `${t.date} ${t.startTime} (종료 시간 미지정 · 구글 기본 1시간)`,
    };
  }
  if (!isTime(t.endTime)) fail('종료 시간(endTime, HH:MM)이 필요합니다. 여러 날에 걸친 일정은 종료 시간을 임의로 정하지 않으니 사용자에게 확인해 주세요.');
  if (`${endDate}T${t.endTime}` <= `${t.date}T${t.startTime}`) fail('종료 시간이 시작 시간보다 늦어야 합니다.');
  return {
    start: { dateTime: `${t.date}T${t.startTime}:00+09:00`, timeZone: TZ },
    end: { dateTime: `${endDate}T${t.endTime}:00+09:00`, timeZone: TZ },
    label: `${t.date} ${t.startTime} ~ ${endDate === t.date ? '' : `${endDate} `}${t.endTime}`,
  };
}

function colorOf(category) {
  if (!Object.hasOwn(COLORS, category)) fail(`분류가 올바르지 않습니다. 다음 중 하나를 사용자에게 확인해 주세요: ${Object.keys(COLORS).join(', ')}`);
  return COLORS[category];
}

function describe(spec) {
  const parts = [];
  if (spec.description) parts.push(String(spec.description).trim());
  if (Array.isArray(spec.attendees) && spec.attendees.length) parts.push(`참석자: ${spec.attendees.join(', ')}`);
  return parts.join('\n');
}

function recurrenceOf(repeat, allDay) {
  if (!repeat) return undefined;
  if (!['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(repeat.freq)) fail('repeat.freq는 DAILY, WEEKLY, MONTHLY, YEARLY 중 하나여야 합니다.');
  if (!repeat.count && !repeat.until) fail('반복 횟수(count) 또는 종료일(until)이 필요합니다. 끝없는 반복은 만들지 않습니다.');
  if (repeat.count && (!Number.isInteger(repeat.count) || repeat.count < 1 || repeat.count > 366)) fail('repeat.count는 1~366 사이의 정수여야 합니다.');
  let rule = `RRULE:FREQ=${repeat.freq}`;
  if (repeat.interval) rule += `;INTERVAL=${Number(repeat.interval)}`;
  if (repeat.count) rule += `;COUNT=${repeat.count}`;
  else {
    if (!isDate(repeat.until)) fail('repeat.until은 YYYY-MM-DD 형식이어야 합니다.');
    const ymd = repeat.until.replace(/-/g, '');
    rule += allDay ? `;UNTIL=${ymd}` : `;UNTIL=${ymd}T145959Z`; // KST 23:59:59
  }
  return [rule];
}

function buildNewEvent(spec) {
  if (!spec.title || !String(spec.title).trim()) fail('일정명(title)이 필요합니다.');
  const [colorName, colorId] = colorOf(spec.category);
  const times = buildTimes(spec);
  const event = {
    summary: String(spec.title).trim(),
    start: times.start,
    end: times.end,
    colorId,
  };
  if (spec.location) event.location = String(spec.location).trim();
  const description = describe(spec);
  if (description) event.description = description;
  const recurrence = recurrenceOf(spec.repeat, !!spec.allDay);
  if (recurrence) event.recurrence = recurrence;
  if (Array.isArray(spec.reminderMinutes) && spec.reminderMinutes.length) {
    if (!spec.reminderMinutes.every((m) => Number.isInteger(m) && m >= 0 && m <= 40320)) fail('reminderMinutes는 0 이상의 정수(분) 목록이어야 합니다.');
    event.reminders = { useDefault: false, overrides: spec.reminderMinutes.map((minutes) => ({ method: 'popup', minutes })) };
  }
  return { event, times, colorName };
}

// ---------- 구글 캘린더 호출 ----------

async function getAccessToken() {
  const env = loadEnv(path.join(CONFIG, 'calendar.env'));
  const tokenPath = path.join(CONFIG, 'google_token.json');
  if (!fs.existsSync(tokenPath)) fail('google_token.json이 없습니다. 먼저 node google_auth.js --write로 승인해 주세요.');
  const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
  if (!String(saved.scope || '').includes('calendar.events')) fail('일정 등록·수정 권한이 없습니다. node google_auth.js --force --write로 다시 승인해 주세요.');
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: saved.refresh_token, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET }),
    signal: AbortSignal.timeout(20000),
  });
  const json = await response.json();
  if (!response.ok) fail(`액세스 토큰 갱신 실패 (${response.status} ${json.error || ''}). 다시 승인이 필요할 수 있습니다.`);
  return json.access_token;
}

async function api(token, method, url, body) {
  const response = await fetch(`${API}${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 204) return null;
  const json = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(`캘린더 요청 실패 (${response.status} ${json.error?.errors?.[0]?.reason || json.error?.status || ''}). ${json.error?.message || ''}`.trim());
    err.status = response.status;
    throw err;
  }
  return json;
}

const calId = (id) => encodeURIComponent(id);

async function primaryCalendar(token) {
  const list = await api(token, 'GET', '/users/me/calendarList?maxResults=50');
  const primary = list.items.find((c) => c.primary);
  if (!primary) fail('기본 캘린더를 찾지 못했습니다.');
  return primary.id;
}

async function eventsBetween(token, cal, fromDate, toDateExclusive, q) {
  const params = new URLSearchParams({
    timeMin: `${fromDate}T00:00:00+09:00`, timeMax: `${toDateExclusive}T00:00:00+09:00`, singleEvents: 'true', orderBy: 'startTime', maxResults: '100',
  });
  if (q) params.set('q', q);
  return (await api(token, 'GET', `/calendars/${calId(cal)}/events?${params}`)).items || [];
}

// ---------- 표시 보조 ----------

function whenOf(event) {
  if (event.start?.date) {
    const last = addDays(event.end.date, -1);
    return last === event.start.date ? `${event.start.date} (종일)` : `${event.start.date} ~ ${last} (종일)`;
  }
  const s = event.start.dateTime, e = event.end.dateTime;
  return `${s.slice(0, 10)} ${s.slice(11, 16)} ~ ${s.slice(0, 10) === e.slice(0, 10) ? '' : `${e.slice(0, 10)} `}${e.slice(11, 16)}`;
}

const rangeOf = (event) => (event.start.date
  ? [Date.parse(`${event.start.date}T00:00:00+09:00`), Date.parse(`${event.end.date}T00:00:00+09:00`)]
  : [Date.parse(event.start.dateTime), Date.parse(event.end.dateTime)]);

// 새 일정과 같은 날 이미 있는 일정을 찾아 중복·시간 충돌 가능성을 알려 줍니다. 판단과 삭제·변경은 하지 않습니다.
async function findNeighbors(token, cal, newEvent, ignoreId) {
  const first = (newEvent.start.date || newEvent.start.dateTime.slice(0, 10));
  const lastExclusive = newEvent.end.date || addDays(newEvent.end.dateTime.slice(0, 10), 1);
  const existing = (await eventsBetween(token, cal, first, lastExclusive)).filter((e) => e.id !== ignoreId && e.status !== 'cancelled');
  const [ns, ne] = rangeOf(newEvent);
  return existing.map((e) => {
    const [es, ee] = rangeOf(e);
    return {
      event: e,
      sameTitle: (e.summary || '') === newEvent.summary,
      overlap: es < ne && ns < ee,
    };
  });
}

function printNeighbors(neighbors) {
  if (!neighbors.length) { console.log('같은 날 기존 일정: 없음'); return; }
  console.log(`같은 날 기존 일정: ${neighbors.length}건`);
  for (const { event, sameTitle, overlap } of neighbors) {
    const flags = [sameTitle ? '같은 제목(중복 가능성)' : '', overlap ? '시간 겹침' : ''].filter(Boolean).join(', ');
    console.log(`  - ${whenOf(event)} ${event.summary || '(제목 없음)'}${flags ? `  ← ${flags}` : ''}`);
  }
  if (neighbors.some((n) => n.sameTitle || n.overlap)) console.log('  ※ 중복 또는 시간 충돌 가능성이 있습니다. 기존 일정을 유지할지 새 일정을 등록할지 사용자 결정이 필요합니다.');
}

const approvalCode = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 8);

function printCommon(extra) {
  if (kstToday() > extra.date) console.log('※ 과거 날짜입니다. 사용자가 지정한 날짜가 맞는지 확인해 주세요.');
}

// ---------- 대상 일정 찾기 (수정·삭제) ----------

async function resolveTarget(token, cal, spec) {
  let event;
  if (spec.eventId) {
    event = await api(token, 'GET', `/calendars/${calId(cal)}/events/${encodeURIComponent(spec.eventId)}`).catch((e) => {
      if (e.status === 404) fail('eventId에 해당하는 일정을 찾지 못했습니다.');
      throw e;
    });
    if (event.status === 'cancelled') fail('이미 삭제된 일정입니다.');
  } else {
    const m = spec.match || {};
    if (!isDate(m.date) || !m.title) fail('대상 일정을 지정해 주세요: "match": { "date": "YYYY-MM-DD", "title": "일정명" } 또는 "eventId".');
    const hits = (await eventsBetween(token, cal, m.date, addDays(m.date, 1))).filter((e) => (e.summary || '') === m.title && e.status !== 'cancelled');
    if (hits.length === 0) fail(`${m.date}에 "${m.title}" 일정이 없습니다. (기본 캘린더 기준)`);
    if (hits.length > 1) {
      console.error(`같은 이름의 일정이 ${hits.length}건 있습니다. 대상을 사용자에게 확인한 뒤 eventId로 지정해 주세요.`);
      for (const h of hits) console.error(`  - eventId=${h.id}  ${whenOf(h)}  ${h.summary}${h.location ? ` / ${h.location}` : ''}`);
      fail('대상 일정이 하나로 정해지지 않았습니다.');
    }
    [event] = hits;
  }
  const recurring = !!(event.recurringEventId || event.recurrence);
  let scope = 'instance';
  if (recurring) {
    if (!['instance', 'all'].includes(spec.scope)) fail('반복 일정입니다. "scope": "instance"(해당 회차만) 또는 "all"(전체 반복) 중 사용자에게 확인해 지정해 주세요.');
    scope = spec.scope;
  }
  const targetId = recurring && scope === 'all' ? (event.recurringEventId || event.id) : event.id;
  return { event, recurring, scope, targetId };
}

// 기존 일정에서 날짜·시간 입력값을 되살립니다.
function timesFrom(event) {
  if (event.start.date) return { allDay: true, date: event.start.date, endDate: addDays(event.end.date, -1) };
  return {
    allDay: false, date: event.start.dateTime.slice(0, 10), startTime: event.start.dateTime.slice(11, 16),
    endDate: event.end.dateTime.slice(0, 10), endTime: event.end.dateTime.slice(11, 16),
  };
}

// ---------- 동작 ----------

async function readSpec() {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  if (!input.trim()) fail('표준 입력으로 JSON 요청을 전달해 주세요.');
  try { return JSON.parse(input); } catch { fail('요청 JSON을 해석하지 못했습니다.'); }
  return null;
}

async function actionAdd(spec, confirm) {
  const { event, times, colorName } = buildNewEvent(spec);
  const token = await getAccessToken();
  const cal = await primaryCalendar(token);
  const neighbors = await findNeighbors(token, cal, event);
  const code = approvalCode(['add', cal, event]);

  console.log(confirm ? '[실행] 일정 등록\n' : '[컨펌 필요] 아직 등록하지 않았습니다.\n');
  console.log(`캘린더: 기본 캘린더\n일정명: ${event.summary}\n날짜·시간: ${times.label}\n장소: ${event.location || '(없음)'}`);
  console.log(`분류·색상: ${spec.category} · ${colorName}\n참석자: ${spec.attendees?.length ? `${spec.attendees.join(', ')} (초대 메일 없이 설명에 기록)` : '(없음)'}`);
  console.log(`반복: ${event.recurrence ? event.recurrence[0] : '(없음)'}\n알림: ${event.reminders ? `${spec.reminderMinutes.join(', ')}분 전` : '기존 기본 설정 유지'}`);
  if (event.description) console.log(`설명: ${event.description.replace(/\n/g, ' / ')}`);
  printCommon({ date: spec.date });
  printNeighbors(neighbors);

  if (!confirm) { console.log(`\n이 내용으로 등록하려면 같은 요청에 --confirm ${code} 를 붙여 실행하세요.`); return; }
  if (confirm !== code) fail('승인 코드가 다릅니다. 요청이 바뀌었을 수 있으니 미리보기부터 다시 확인해 주세요.');

  const created = await api(token, 'POST', `/calendars/${calId(cal)}/events?sendUpdates=none`, event);
  const check = await api(token, 'GET', `/calendars/${calId(cal)}/events/${created.id}`);
  const ok = check.summary === event.summary && check.colorId === event.colorId && check.status !== 'cancelled'
    && (event.start.date ? check.start.date === event.start.date : Date.parse(check.start.dateTime) === Date.parse(event.start.dateTime));
  console.log(ok ? `\n[완료] 등록하고 캘린더에서 다시 조회해 반영을 확인했습니다. (eventId=${created.id})` : '\n[확인 필요] 등록은 되었으나 조회한 값이 요청과 다릅니다. 캘린더를 직접 확인해 주세요.');
  if (!ok) process.exitCode = 1;
}

async function actionUpdate(spec, confirm) {
  const changes = spec.changes || {};
  const keys = Object.keys(changes);
  if (!keys.length) fail('변경할 항목(changes)이 없습니다.');
  const allowed = ['title', 'category', 'date', 'endDate', 'startTime', 'endTime', 'location', 'description', 'attendees', 'futureYearConfirmed'];
  const bad = keys.filter((k) => !allowed.includes(k));
  if (bad.length) fail(`수정할 수 없는 항목입니다: ${bad.join(', ')} (가능: ${allowed.join(', ')})`);

  const token = await getAccessToken();
  const cal = await primaryCalendar(token);
  const { event, recurring, scope, targetId } = await resolveTarget(token, cal, spec);
  const patch = {};
  const lines = [];
  const show = (label, before, after) => lines.push(`  - ${label}: ${before || '(없음)'} → ${after || '(없음)'}`);

  if ('title' in changes) { patch.summary = String(changes.title).trim(); show('일정명', event.summary, patch.summary); }
  if ('location' in changes) { patch.location = String(changes.location).trim(); show('장소', event.location, patch.location); }
  if ('category' in changes) {
    const [name, id] = colorOf(changes.category);
    patch.colorId = id;
    show('분류·색상', COLOR_NAME[event.colorId] || '기본 색상', `${changes.category} · ${name}`);
  }
  if ('description' in changes || 'attendees' in changes) {
    patch.description = describe({ description: 'description' in changes ? changes.description : (event.description || '').replace(/\n?참석자: .*$/s, ''), attendees: 'attendees' in changes ? changes.attendees : undefined });
    if (!('attendees' in changes)) {
      const old = (event.description || '').match(/참석자: .*$/s);
      if (old) patch.description = [patch.description, old[0]].filter(Boolean).join('\n');
    }
    show('설명', (event.description || '').replace(/\n/g, ' / '), patch.description.replace(/\n/g, ' / '));
  }
  const timeKeys = ['date', 'endDate', 'startTime', 'endTime'].filter((k) => k in changes);
  if (timeKeys.length) {
    if (recurring && scope === 'all') fail('반복 일정 전체의 날짜·시간 변경은 지원하지 않습니다. 해당 회차만 변경하거나 사용자와 방식을 다시 정해 주세요.');
    const merged = { ...timesFrom(event), ...changes };
    if (merged.allDay && (changes.startTime || changes.endTime)) fail('종일 일정에는 시작·종료 시간을 지정할 수 없습니다.');
    const times = buildTimes(merged);
    patch.start = times.start;
    patch.end = times.end;
    show('날짜·시간', whenOf(event), times.label);
  }
  if (!Object.keys(patch).length) fail('실제로 바뀌는 내용이 없습니다.');

  const code = approvalCode(['update', cal, targetId, patch]);
  console.log(confirm ? '[실행] 일정 수정\n' : '[컨펌 필요] 아직 수정하지 않았습니다.\n');
  console.log(`대상: ${event.summary} (${whenOf(event)}) eventId=${targetId}${recurring ? ` · 반복 일정 · ${scope === 'all' ? '전체 반복' : '해당 회차만'}` : ''}`);
  console.log('변경 내용 (아래 항목만 바뀌고, 나머지 정보는 그대로 유지됩니다):');
  lines.forEach((l) => console.log(l));
  if (patch.start) {
    const preview = { summary: patch.summary || event.summary, start: patch.start, end: patch.end };
    printNeighbors(await findNeighbors(token, cal, preview, event.id));
  }
  if (!confirm) { console.log(`\n이 내용으로 수정하려면 같은 요청에 --confirm ${code} 를 붙여 실행하세요.`); return; }
  if (confirm !== code) fail('승인 코드가 다릅니다. 요청이 바뀌었거나 대상 일정이 달라졌을 수 있으니 미리보기부터 다시 확인해 주세요.');

  await api(token, 'PATCH', `/calendars/${calId(cal)}/events/${encodeURIComponent(targetId)}?sendUpdates=none`, patch);
  const check = await api(token, 'GET', `/calendars/${calId(cal)}/events/${encodeURIComponent(targetId)}`);
  const ok = (!patch.summary || check.summary === patch.summary) && (!patch.colorId || check.colorId === patch.colorId)
    && (!patch.location || check.location === patch.location) && (!patch.start || (patch.start.date ? check.start.date === patch.start.date : Date.parse(check.start.dateTime) === Date.parse(patch.start.dateTime)));
  console.log(ok ? '\n[완료] 수정하고 캘린더에서 다시 조회해 반영을 확인했습니다.' : '\n[확인 필요] 수정은 되었으나 조회한 값이 요청과 다릅니다. 캘린더를 직접 확인해 주세요.');
  if (!ok) process.exitCode = 1;
}

async function actionDelete(spec, confirm) {
  const token = await getAccessToken();
  const cal = await primaryCalendar(token);
  const { event, recurring, scope, targetId } = await resolveTarget(token, cal, spec);
  const code = approvalCode(['delete', cal, targetId, event.summary, whenOf(event)]);

  console.log(confirm ? '[실행] 일정 삭제\n' : '[컨펌 필요] 아직 삭제하지 않았습니다.\n');
  console.log(`삭제할 일정: ${event.summary}\n날짜·시간: ${whenOf(event)}\n장소: ${event.location || '(없음)'}`);
  console.log(`분류·색상: ${COLOR_NAME[event.colorId] || '기본 색상'}\n반복 일정: ${recurring ? (scope === 'all' ? '예 · 전체 반복 삭제' : '예 · 해당 회차만 삭제') : '아니요'}`);
  console.log(`참석자(초대): ${(event.attendees || []).length}명${(event.attendees || []).length ? ' (삭제 알림은 보내지 않음)' : ''}\n설명: ${event.description ? '있음' : '없음'}`);
  console.log('※ 삭제한 일정은 구글 캘린더 휴지통에서 약 30일 안에 복원할 수 있습니다.');
  if (!confirm) { console.log(`\n이 일정을 삭제하려면 같은 요청에 --confirm ${code} 를 붙여 실행하세요.`); return; }
  if (confirm !== code) fail('승인 코드가 다릅니다. 요청이 바뀌었거나 대상 일정이 달라졌을 수 있으니 미리보기부터 다시 확인해 주세요.');

  await api(token, 'DELETE', `/calendars/${calId(cal)}/events/${encodeURIComponent(targetId)}?sendUpdates=none`);
  const gone = await api(token, 'GET', `/calendars/${calId(cal)}/events/${encodeURIComponent(targetId)}`).then((e) => e.status === 'cancelled').catch((e) => e.status === 404 || e.status === 410);
  console.log(gone ? '\n[완료] 삭제하고 캘린더에서 다시 조회해 삭제를 확인했습니다.' : '\n[확인 필요] 삭제 요청은 보냈으나 삭제 여부를 확인하지 못했습니다. 캘린더를 직접 확인해 주세요.');
  if (!gone) process.exitCode = 1;
}

async function main() {
  const args = process.argv.slice(2);
  const action = args[0];
  const at = args.indexOf('--confirm');
  const confirm = at >= 0 ? args[at + 1] : '';
  if (at >= 0 && !confirm) fail('--confirm 뒤에 승인 코드를 입력해 주세요.');
  const actions = { add: actionAdd, update: actionUpdate, delete: actionDelete };
  if (!actions[action]) fail('사용법: node calendar_event.js [add | update | delete] [--confirm <코드>] < 요청.json');
  await actions[action](await readSpec(), confirm);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[에러] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { buildNewEvent, buildTimes, recurrenceOf, COLORS };
