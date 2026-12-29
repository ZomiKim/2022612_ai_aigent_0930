// 노션 "데일리 브리핑" 데이터베이스에 브리핑을 기록합니다. (의존 패키지 없음)
// 사용법 (내용은 표준 입력으로 JSON을 전달합니다: {"title":"…","date":"YYYY-MM-DD","content":"…"})
//   node notion_briefing.js check YYYY-MM-DD            같은 날짜의 페이지가 있는지 조회합니다. (읽기 전용)
//   node notion_briefing.js add [--dry-run] < 요청.json   같은 날짜 페이지가 없을 때만 새로 기록합니다. 있으면 아무것도 하지 않습니다.
//   node notion_briefing.js append --approved < 요청.json 사용자가 승인한 뒤에만, 기존 페이지 본문에 내용을 덧붙입니다.
// 기존 페이지의 제목·날짜·내용(칸)과 기존 본문은 지우거나 바꾸지 않습니다.
// 연결 정보는 config/briefing.env 의 NOTION_TOKEN, NOTION_DATABASE_ID 를 사용하며 값은 출력하지 않습니다.
'use strict';
const path = require('path');
const { loadEnv } = require('./fetch_mail.js');

const fail = (m) => { throw new Error(m); };
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '') && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

const env = loadEnv(path.join(__dirname, 'config', 'briefing.env'));
if (!env.NOTION_TOKEN || !env.NOTION_DATABASE_ID) fail('briefing.env에 NOTION_TOKEN 또는 NOTION_DATABASE_ID가 없습니다.');
const DB = (env.NOTION_DATABASE_ID.split('?')[0].replace(/-/g, '').match(/[0-9a-f]{32}/i) || [])[0];
if (!DB) fail('NOTION_DATABASE_ID 형식이 올바르지 않습니다.');
const H = { Authorization: `Bearer ${env.NOTION_TOKEN}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' };

async function api(method, url, body) {
  const r = await fetch(`https://api.notion.com/v1${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) fail(`노션 요청 실패 (${r.status} ${j.code || ''}): ${(j.message || '').slice(0, 160)}`);
  return j;
}

const plain = (rt) => (rt || []).map((x) => x.plain_text).join('');
const chunks = (s, n = 1900) => { const out = []; for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n)); return out; };

async function findByDate(date) {
  const q = await api('POST', `/databases/${DB}/query`, { page_size: 20, filter: { property: '날짜', date: { equals: date } } });
  return q.results.map((p) => ({ id: p.id, title: plain(p.properties['제목'].title), date: p.properties['날짜'].date?.start }));
}

function readSpec(raw) {
  let spec;
  try { spec = JSON.parse(raw); } catch { fail('표준 입력의 JSON 형식이 올바르지 않습니다.'); }
  if (!spec.title || !String(spec.title).trim()) fail('제목(title)이 필요합니다.');
  if (!isDate(spec.date)) fail('날짜(date)는 YYYY-MM-DD 형식의 실제 날짜여야 합니다. 브리핑 대상이 불명확하면 사용자에게 확인해 주세요.');
  if (!spec.content || !String(spec.content).trim()) fail('내용(content)이 필요합니다.');
  return { title: String(spec.title).trim(), date: spec.date, content: String(spec.content).trim() };
}

const describe = (hits) => hits.map((h) => `- ${h.title} (${h.date}, pageId=${h.id.replace(/-/g, '')})`).join('\n');

async function check(date) {
  if (!isDate(date)) fail('사용법: node notion_briefing.js check YYYY-MM-DD');
  const hits = await findByDate(date);
  console.log(hits.length ? `${date}의 브리핑 페이지가 이미 ${hits.length}건 있습니다.\n${describe(hits)}` : `${date}의 브리핑 페이지가 없습니다.`);
}

async function add(spec, dry) {
  const hits = await findByDate(spec.date);
  if (hits.length) {
    console.log(`[확인 필요] ${spec.date}의 브리핑 페이지가 이미 있어 새로 만들지 않았습니다. 추가 기록·수정 여부를 사용자에게 확인해 주세요.\n${describe(hits)}`);
    process.exitCode = 2;
    return;
  }
  console.log(`${dry ? '[미리보기] 아직 기록하지 않았습니다.' : '[실행] 브리핑 노션 기록'}\n\n제목: ${spec.title}\n날짜: ${spec.date}\n내용: ${spec.content}`);
  if (dry) return;
  const page = await api('POST', '/pages', {
    parent: { database_id: DB },
    properties: {
      제목: { title: [{ text: { content: spec.title.slice(0, 1900) } }] },
      날짜: { date: { start: spec.date } },
      '브리핑 내용': { rich_text: chunks(spec.content).map((c) => ({ text: { content: c } })) },
    },
  });
  const v = await api('GET', `/pages/${page.id}`);
  if (plain(v.properties['제목'].title) !== spec.title.slice(0, 1900) || v.properties['날짜'].date?.start !== spec.date || plain(v.properties['브리핑 내용'].rich_text) !== spec.content) {
    fail('기록은 되었으나 재조회 결과가 요청과 다릅니다. 노션에서 확인해 주세요.');
  }
  console.log(`\n[완료] 기록하고 노션에서 다시 조회해 반영을 확인했습니다. (pageId=${page.id.replace(/-/g, '')})`);
}

async function append(spec, approved) {
  if (!approved) fail('덧붙이기는 사용자 승인이 필요합니다. 승인받은 뒤 --approved를 붙여 실행해 주세요.');
  const hits = await findByDate(spec.date);
  if (hits.length === 0) fail(`${spec.date}의 브리핑 페이지가 없습니다. 새로 기록하려면 add를 사용하세요.`);
  if (hits.length > 1) fail(`${spec.date}의 브리핑 페이지가 ${hits.length}건입니다. 대상을 사용자에게 확인해 주세요.\n${describe(hits)}`);
  const page = hits[0];
  const before = (await api('GET', `/blocks/${page.id}/children?page_size=100`)).results.length;
  console.log(`[실행] 기존 페이지에 내용 덧붙이기\n\n대상: ${page.title} (${page.date})\n덧붙일 내용: ${spec.content}`);
  await api('PATCH', `/blocks/${page.id}/children`, {
    children: chunks(spec.content).map((c) => ({ object: 'block', type: 'paragraph', paragraph: { rich_text: [{ type: 'text', text: { content: c } }] } })),
  });
  const after = (await api('GET', `/blocks/${page.id}/children?page_size=100`)).results.length;
  if (after <= before) fail('덧붙인 뒤 재조회했으나 본문이 늘지 않았습니다. 노션에서 확인해 주세요.');
  console.log('\n[완료] 덧붙이고 노션에서 다시 조회해 반영을 확인했습니다. (기존 내용은 그대로입니다.)');
}

(async () => {
  const [action, arg] = [process.argv[2], process.argv[3]];
  if (action === 'check') return check(arg);
  if (!['add', 'append'].includes(action)) fail('사용법: node notion_briefing.js [check YYYY-MM-DD | add [--dry-run] | append --approved] < 요청.json');
  let raw = '';
  for await (const c of process.stdin) raw += c;
  const spec = readSpec(raw);
  if (action === 'add') return add(spec, process.argv.includes('--dry-run'));
  return append(spec, process.argv.includes('--approved'));
})().catch((e) => { console.log(`[에러 원인] ${e.message}\n[현재 상태] 노션은 변경되지 않았습니다. (재조회 단계 오류면 노션에서 직접 확인이 필요합니다.)`); process.exitCode = 1; });
