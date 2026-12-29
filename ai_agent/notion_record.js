// 메일 요약을 노션 "메일 요약" 데이터베이스에 적재합니다. 기존 행은 수정하거나 삭제하지 않습니다.
//
// 사용법 (표준 입력으로 JSON 배열을 전달)
//   node notion_record.js --dry-run < rows.json   적재하지 않고 신규/중복만 확인
//   node notion_record.js < rows.json             신규 건만 적재
//
// 항목 형식
//   { "category": "긴급|중요|참고|기타", "title": "제목", "date": "2026-01-01T09:00:00+09:00",
//     "from": "보낸 사람", "summary": "내용 요약" }

const path = require('path');
const { loadEnv } = require('./fetch_mail.js');

const CATEGORIES = ['긴급', '중요', '참고', '기타'];
const PROPERTIES = { '제목': 'title', '날짜': 'date', '발신자': 'rich_text', '내용 요약': 'rich_text', '분류': 'select' };

// 적재할 때 제목 앞에서 떼는 말머리와 같은 규칙입니다. ([긴급], [중요], [안내…] 등 한 번만 뗍니다.)
const PREFIX = /^\s*\[(긴급|중요|보통|참고|기타|필독|안내)[^\]]*\]\s*/;
// 말머리를 뺀 제목과 분 단위 시각이 같으면 같은 메일로 봅니다.
// 노션에 저장된 제목("[분류] 원제목")과 새로 들어온 제목("원제목")을 같은 규칙으로 맞춰 비교하므로,
// 원제목에 [일정 안내], [포지션 알림]처럼 원래 대괄호가 있어도 중복을 정확히 찾습니다.
const key = (title, date) => `${title.replace(PREFIX, '').trim()}|${Math.floor(Date.parse(date) / 60000)}`;

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const rows = JSON.parse(input);
  for (const row of rows) {
    if (!CATEGORIES.includes(row.category) || !row.title || !row.from || !row.summary || Number.isNaN(Date.parse(row.date))) {
      throw new Error(`항목 형식을 확인해 주세요: ${row.title || '(제목 없음)'}`);
    }
  }

  const env = loadEnv(path.join(__dirname, 'config', 'email.env'));
  const id = (env.NOTION_DATABASE_ID || '').split('?')[0].replace(/-/g, '').match(/[0-9a-f]{32}/i);
  if (!env.NOTION_TOKEN || !id) throw new Error('email.env의 NOTION_TOKEN, NOTION_DATABASE_ID를 확인해 주세요.');

  const api = async (method, url, body) => {
    const response = await fetch(`https://api.notion.com/v1/${url}`, {
      method,
      headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, 'Notion-Version': '2022-06-28', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const json = await response.json();
    if (!response.ok) throw new Error(`노션 요청 실패 (${response.status} ${json.code})`);
    return json;
  };

  const database = await api('GET', `databases/${id[0]}`);
  const wrong = Object.entries(PROPERTIES).filter(([name, type]) => database.properties[name]?.type !== type);
  if (wrong.length) {
    throw new Error(`[컨펌 필요] 노션 칸 구성이 다릅니다: ${wrong.map(([name]) => name).join(', ')}. 임의로 바꾸지 않았습니다.`);
  }

  const known = new Set();
  let cursor;
  do {
    const page = await api('POST', `databases/${id[0]}/query`, { page_size: 100, start_cursor: cursor });
    for (const row of page.results) {
      const title = row.properties['제목'].title.map((t) => t.plain_text).join('');
      const date = row.properties['날짜'].date?.start;
      if (date) known.add(key(title, date));
    }
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);

  const text = (content) => [{ text: { content: content.slice(0, 2000) } }];
  let added = 0;
  let skipped = 0;
  const failed = [];
  for (const row of rows) {
    const rowKey = key(row.title, row.date);
    if (known.has(rowKey)) {
      skipped += 1;
      continue;
    }
    known.add(rowKey);
    const title = `[${row.category}] ${row.title.replace(PREFIX, '')}`;
    if (dryRun) {
      console.log(`신규: ${title}`);
      added += 1;
      continue;
    }
    try {
      await api('POST', 'pages', {
        parent: { database_id: id[0] },
        properties: {
          '제목': { title: text(title) },
          '날짜': { date: { start: row.date } },
          '발신자': { rich_text: text(row.from) },
          '내용 요약': { rich_text: text(row.summary) },
          '분류': { select: { name: row.category } },
        },
      });
      added += 1;
    } catch (error) {
      failed.push(`${title}: ${error.message}`);
    }
  }
  console.log(`${dryRun ? '[미리보기] 신규' : '적재'} ${added}건, 중복 제외 ${skipped}건, 실패 ${failed.length}건`);
  for (const line of failed) console.log(`실패: ${line}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[에러] ${error.message}`);
  process.exitCode = 1;
});
