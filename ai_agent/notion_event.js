// 노션 "일정 관리" 데이터베이스 일정 등록 / 수정 / 삭제 (의존 패키지 없음)
// 사용법 (일정 내용은 표준 입력으로 JSON을 전달합니다.)
//   node notion_event.js add     [--dry-run] < 요청.json
//   node notion_event.js update  [--dry-run] < 요청.json
//   node notion_event.js delete  [--dry-run] < 요청.json
// --dry-run: 노션을 바꾸지 않고 처리 내용만 보여 줍니다. 없으면 바로 실행합니다. (사용자 직접 지시 기준)
// 등록 예: { "title": "팀 회의", "category": "내부업무", "date": "2026-12-28", "startTime": "14:00", "endTime": "15:00",
//            "location": "회의실", "attendees": ["기획팀 이수정 대리"], "description": "안건 점검" }
//   종일: { "title": "연차", "category": "개인일정", "date": "2026-12-28", "allDay": true, "endDate": "2026-12-30" }  (종료일 포함)
//   category: 구글 분류(회식·개인일정 등) 또는 노션 카테고리(개인·업무·교육·운동·여행·관계·가족) 모두 가능
// 수정 예: { "match": { "date": "2026-12-28", "title": "팀 회의" }, "changes": { "startTime": "15:00", "endTime": "16:00" } }
// 삭제 예: { "match": { "date": "2026-12-28", "title": "팀 회의" } }   (노션 휴지통으로 이동, 복구 가능)
// 연결 정보는 config/calendar.env 의 NOTION_TOKEN, NOTION_DATABASE_ID(데이터베이스 ID)를 사용하며 값은 출력하지 않습니다.
'use strict';
const path = require('path');
const { loadEnv } = require('./fetch_mail.js');

const API = 'https://api.notion.com/v1';
// 구글 분류 → 노션 카테고리 (calendar_manager.md 7-3)
const GOOGLE_TO_NOTION = {
  개인일정: '개인', 개인약속: '관계', 내부업무: '업무', 외부업무: '업무', 회식: '업무',
  야외운동: '운동', 실내운동: '운동', 여행: '여행', 공부: '교육',
};
const NOTION_CATEGORIES = ['개인', '업무', '교육', '운동', '여행', '관계', '가족'];

const fail = (m) => { throw new Error(m); };
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const isTime = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v || '');

const env = loadEnv(path.join(__dirname, 'config', 'calendar.env'));
if (!env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) fail('calendar.env에 NOTION_TOKEN 또는 NOTION_DATABASE_ID가 없습니다.');
const DB = (env.NOTION_DATABASE_ID.split('?')[0].replace(/-/g, '').match(/[0-9a-f]{32}/i) || [])[0];
if (!DB) fail('NOTION_DATABASE_ID 형식이 올바르지 않습니다.');
const H = { Authorization: `Bearer ${env.NOTION_TOKEN}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' };

async function api(method, url, body) {
  const r = await fetch(API + url, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) fail(`노션 요청 실패 (${r.status} ${j.code || ''}): ${(j.message || '').slice(0, 160)}`);
  return j;
}

function categoryOf(c) {
  if (NOTION_CATEGORIES.includes(c)) return c;
  if (Object.hasOwn(GOOGLE_TO_NOTION, c)) return GOOGLE_TO_NOTION[c];
  return fail(`분류가 올바르지 않습니다. 사용자에게 확인해 주세요: ${[...Object.keys(GOOGLE_TO_NOTION), ...NOTION_CATEGORIES.filter((x) => x === '가족')].join(', ')} 또는 노션 카테고리(${NOTION_CATEGORIES.join(', ')})`);
}

// date·시간 입력 → 노션 date 속성 (종료일 포함)
function dateOf(t) {
  if (!isDate(t.date)) fail('날짜(date, YYYY-MM-DD)가 필요합니다.');
  if (t.allDay) {
    if (t.endDate && !isDate(t.endDate)) fail('종료일(endDate) 형식이 올바르지 않습니다.');
    if (t.endDate && t.endDate < t.date) fail('종료일이 시작일보다 빠릅니다.');
    return { start: t.date, end: t.endDate && t.endDate !== t.date ? t.endDate : null };
  }
  if (!isTime(t.startTime)) fail('시작 시간(startTime, HH:MM)이 필요합니다. 종일 일정이면 "allDay": true를 지정해 주세요.');
  // 사용자 지시(2026-12-24): 단일 일정은 종료 시간을 묻지 않는다. 노션은 시작 시각만으로 등록한다.
  if (!t.endTime && !t.endDate) return { start: `${t.date}T${t.startTime}:00+09:00`, end: null };
  if (!isTime(t.endTime)) fail('종료 시간(endTime, HH:MM)이 확인되지 않았습니다. 여러 날에 걸친 일정은 임의로 정하지 않고 사용자에게 확인해 주세요.');
  const endDate = t.endDate || t.date;
  if (!isDate(endDate)) fail('종료일(endDate) 형식이 올바르지 않습니다.');
  const s = `${t.date}T${t.startTime}:00+09:00`, e = `${endDate}T${t.endTime}:00+09:00`;
  if (e <= s) fail('종료 시각이 시작 시각보다 늦어야 합니다.');
  return { start: s, end: e }; // +09:00 오프셋을 포함하므로 time_zone은 함께 보내지 않는다
}

function checkDateRules(t) {
  const today = kstToday();
  if (Number(t.date.slice(0, 4)) >= Number(today.slice(0, 4)) + 2 && !t.futureYearConfirmed) fail(`${t.date}는 2년 이상 뒤입니다. 날짜가 맞는지 사용자에게 확인한 뒤 "futureYearConfirmed": true를 지정해 주세요.`);
  if (t.repeat) fail('노션 캘린더는 반복 일정을 지원하지 않습니다. 사용자에게 날짜별로 등록할지 확인해 주세요.');
}

// 본문(장소·참석자·설명) ↔ 텍스트 줄
const LABELS = { location: '장소', attendees: '참석자', description: '설명' };
const bodyLines = (b) => Object.keys(LABELS).filter((k) => b[k] && (!Array.isArray(b[k]) || b[k].length)).map((k) => `${LABELS[k]}: ${Array.isArray(b[k]) ? b[k].join(', ') : b[k]}`);
const para = (text) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: text.slice(0, 1900) } }] } });

const plain = (rt) => (rt || []).map((x) => x.plain_text).join('');
function show(e) { // 페이지 → 요약 객체
  const p = e.properties, d = p['날짜'].date || {};
  return { id: e.id, title: plain(p['일정'].title), category: p['카테고리'].select?.name || '(없음)', start: d.start, end: d.end, done: p['완료'].checkbox };
}
const dayOf = (s) => (s || '').slice(0, 10);
const fmtRange = (r) => (r.start && r.start.length > 10 ? `${r.start.slice(0, 10)} ${r.start.slice(11, 16)}${r.end ? ` ~ ${r.end.slice(0, 10) === r.start.slice(0, 10) ? '' : r.end.slice(0, 10) + ' '}${r.end.slice(11, 16)}` : ''}` : `${r.start} (종일)${r.end ? ` ~ ${r.end} (포함)` : ''}`);

async function findByTitleDate(title, date) { // 해당 날짜에 걸치는 같은 제목 일정
  const q = await api('POST', `/databases/${DB}/query`, { page_size: 100, filter: { and: [{ property: '일정', title: { equals: title } }, { property: '날짜', date: { on_or_before: date } }] }, sorts: [{ property: '날짜', direction: 'descending' }] });
  return q.results.map(show).filter((r) => dayOf(r.end || r.start) >= date && dayOf(r.start) <= date);
}
async function sameDay(date) {
  const q = await api('POST', `/databases/${DB}/query`, { page_size: 100, filter: { and: [{ property: '날짜', date: { on_or_before: date } }] }, sorts: [{ property: '날짜', direction: 'descending' }] });
  return q.results.map(show).filter((r) => dayOf(r.end || r.start) >= date && dayOf(r.start) <= date);
}
const pageBody = async (id) => (await api('GET', `/blocks/${id}/children?page_size=100`)).results;
const textOfBlocks = (bl) => bl.filter((b) => b.type === 'paragraph').map((b) => plain(b.paragraph.rich_text));

async function add(spec, dry) {
  if (!spec.title || !String(spec.title).trim()) fail('일정명(title)이 필요합니다.');
  checkDateRules(spec);
  const cat = categoryOf(spec.category), date = dateOf(spec);
  const same = await sameDay(spec.date);
  const dup = same.filter((r) => r.title === spec.title.trim());
  const lines = bodyLines(spec);
  console.log(`${dry ? '[미리보기] 아직 등록하지 않았습니다.' : '[실행] 노션 일정 등록'}\n\n일정명: ${spec.title}\n날짜·시간: ${fmtRange(date)}\n카테고리: ${cat}\n본문: ${lines.length ? lines.join(' / ') : '(없음)'}`);
  console.log(`같은 날 기존 일정: ${same.length ? same.map((r) => `${r.title}(${fmtRange(r)})`).join(', ') : '없음'}`);
  if (spec.date < kstToday()) console.log('※ 과거 날짜입니다. 지정한 날짜 그대로 처리합니다.');
  if (dup.length) console.log(`※ 같은 날짜·제목의 일정이 이미 ${dup.length}건 있습니다. (중복 가능성 안내)`);
  if (dry) return;
  const page = await api('POST', '/pages', {
    parent: { database_id: DB },
    properties: { 일정: { title: [{ text: { content: spec.title.trim() } }] }, 날짜: { date }, 카테고리: { select: { name: cat } } },
    children: lines.map(para),
  });
  const v = show(await api('GET', `/pages/${page.id}`));
  if (v.title !== spec.title.trim() || v.start !== (await api('GET', `/pages/${page.id}`)).properties['날짜'].date.start) fail('등록은 되었으나 재조회 결과가 요청과 다릅니다. 노션에서 확인해 주세요.');
  console.log(`\n[완료] 등록하고 노션에서 다시 조회해 반영을 확인했습니다. (pageId=${page.id.replace(/-/g, '')})`);
}

async function target(m) {
  if (!m || !isDate(m.date) || !m.title) fail('대상 일정을 지정해 주세요: "match": { "date": "YYYY-MM-DD", "title": "일정명" }');
  const hits = await findByTitleDate(m.title, m.date);
  if (hits.length === 0) fail(`${m.date}에 "${m.title}" 일정이 없습니다. (노션 기준)`);
  if (hits.length > 1) fail(`${m.date}에 "${m.title}" 일정이 ${hits.length}건입니다. 시간·분류 등으로 대상을 사용자에게 확인해 주세요: ${hits.map((r) => fmtRange(r)).join(' / ')}`);
  return hits[0];
}

async function update(spec, dry) {
  const cur = await target(spec.match), ch = spec.changes || {};
  const allowed = ['title', 'category', 'date', 'endDate', 'startTime', 'endTime', 'allDay', 'location', 'description', 'attendees', 'futureYearConfirmed'];
  const bad = Object.keys(ch).filter((k) => !allowed.includes(k));
  if (!Object.keys(ch).length || bad.length) fail(bad.length ? `변경할 수 없는 항목입니다: ${bad.join(', ')}` : '변경할 내용(changes)이 없습니다.');
  const props = {}; const report = [];
  if ('title' in ch) { props['일정'] = { title: [{ text: { content: String(ch.title).trim() } }] }; report.push(`일정명: ${cur.title} → ${ch.title}`); }
  if ('category' in ch) { const c = categoryOf(ch.category); props['카테고리'] = { select: { name: c } }; report.push(`카테고리: ${cur.category} → ${c}`); }
  if (['date', 'endDate', 'startTime', 'endTime', 'allDay'].some((k) => k in ch)) {
    const isAllDay = cur.start.length === 10;
    const merged = {
      allDay: 'allDay' in ch ? ch.allDay : isAllDay,
      date: ch.date || dayOf(cur.start),
      endDate: 'endDate' in ch ? ch.endDate : (cur.end ? dayOf(cur.end) : undefined),
      startTime: ch.startTime || (isAllDay ? undefined : cur.start.slice(11, 16)),
      endTime: ch.endTime || (isAllDay || !cur.end ? undefined : cur.end.slice(11, 16)),
      futureYearConfirmed: ch.futureYearConfirmed,
    };
    if (ch.date && !('endDate' in ch) && cur.end) merged.endDate = undefined; // 날짜만 옮기면 기존 종료일은 버립니다
    checkDateRules(merged);
    const d = dateOf(merged); props['날짜'] = { date: d };
    report.push(`날짜·시간: ${fmtRange(cur)} → ${fmtRange(d)}`);
  }
  let newLines = null;
  if (['location', 'description', 'attendees'].some((k) => k in ch)) {
    const old = Object.fromEntries(textOfBlocks(await pageBody(cur.id)).map((t) => { const i = t.indexOf(': '); return [t.slice(0, i), t.slice(i + 2)]; }));
    const b = { location: old['장소'], attendees: old['참석자'], description: old['설명'] };
    for (const k of ['location', 'attendees', 'description']) if (k in ch) b[k] = ch[k];
    newLines = bodyLines(b); report.push(`본문: ${newLines.join(' / ') || '(없음)'}`);
  }
  console.log(`${dry ? '[미리보기] 아직 수정하지 않았습니다.' : '[실행] 노션 일정 수정'}\n\n대상: ${cur.title} (${fmtRange(cur)})\n${report.map((r) => `- ${r}`).join('\n')}`);
  if (dry) return;
  if (Object.keys(props).length) await api('PATCH', `/pages/${cur.id}`, { properties: props });
  if (newLines) {
    for (const bl of (await pageBody(cur.id)).filter((x) => x.type === 'paragraph')) await api('DELETE', `/blocks/${bl.id}`);
    if (newLines.length) await api('PATCH', `/blocks/${cur.id}/children`, { children: newLines.map(para) });
  }
  const v = show(await api('GET', `/pages/${cur.id}`));
  if ('title' in ch && v.title !== String(ch.title).trim()) fail('수정 후 재조회 결과가 요청과 다릅니다.');
  console.log(`\n[완료] 수정하고 노션에서 다시 조회해 반영을 확인했습니다. (pageId=${cur.id.replace(/-/g, '')})`);
}

async function del(spec, dry) {
  const cur = await target(spec.match);
  console.log(`${dry ? '[미리보기] 아직 삭제하지 않았습니다.' : '[실행] 노션 일정 삭제'}\n\n삭제할 일정: ${cur.title}\n날짜·시간: ${fmtRange(cur)}\n카테고리: ${cur.category}\n※ 노션 휴지통으로 이동하며 복구할 수 있습니다.`);
  if (dry) return;
  await api('PATCH', `/pages/${cur.id}`, { archived: true });
  const left = (await findByTitleDate(spec.match.title, spec.match.date)).filter((r) => r.id === cur.id);
  if (left.length) fail('삭제 후에도 일정이 조회됩니다. 노션에서 확인해 주세요.');
  console.log('\n[완료] 삭제하고 노션에서 다시 조회해 삭제를 확인했습니다.');
}

(async () => {
  const action = process.argv[2], dry = process.argv.includes('--dry-run');
  const actions = { add, update, delete: del };
  if (!actions[action]) fail('사용법: node notion_event.js [add | update | delete] [--dry-run] < 요청.json');
  let raw = '';
  for await (const c of process.stdin) raw += c;
  let spec;
  try { spec = JSON.parse(raw); } catch { fail('표준 입력의 JSON 형식이 올바르지 않습니다.'); }
  await actions[action](spec, dry);
})().catch((e) => { console.log(`[에러 원인] ${e.message}\n[현재 상태] 노션 일정은 변경되지 않았습니다. (재조회 단계 오류면 노션에서 직접 확인이 필요합니다.)`); process.exit(1); });
