// Five teams of six work at the same time: join, voice log, mind map, votes, deck, outline,
// press release, pictures, AI chat and 「Notionへエクスポート」. Genspark, Notion and mail are
// stand-ins (no credits are used). Run: node scripts/check-multiuser.js
// With an address (see test-support/multiuser-worker.js) the same load runs on that server.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApp, configuration } from '../server/index.js';
import { fakeGenspark, fakeNotion } from '../test-support/fake-services.js';

const TEAMS = 5,
  MEMBERS = 6,
  ROUNDS = 8;
const remote = process.argv[2];
// A server of our own, unless an address was given.
async function localServer() {
  const dir = mkdtempSync(join(tmpdir(), 'workshop-multi-')),
    codes = {};
  const config = configuration({
    HOST: '127.0.0.1',
    PORT: '0',
    APP_ORIGIN: 'http://localhost:4317',
    DATA_DIR: dir,
    BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test',
  });
  const app = createApp(config, { sendOtp: async (email, code) => (codes[email] = code) });
  const ai = fakeGenspark(app),
    notion = fakeNotion(app, { participants: true });
  const address = await app.start();
  return {
    base: `http://127.0.0.1:${address.port}`,
    state: async (wsId) => ({
      codes,
      ai: ai.calls,
      notion: notion.counts,
      rows: (notion.children.get('rows') || []).map((r) => r.properties.名前.title[0].text.content),
      workshop: wsId && app.store.get('workshops', wsId),
    }),
    flush: () => app.flushPending(),
    close: async () => {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const server = remote
  ? {
      base: remote,
      state: async (wsId) => (await fetch(`${remote}/api/__proof?ws=${wsId || ''}`)).json(),
      // The Durable Object's alarm sends the queued record by itself.
      flush: () => {},
      close: () => {},
    }
  : await localServer();
const base = server.base;
const timed = {};
const problems = [],
  seen = new Map();
let requests = 0;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = () => wait(Math.random() * 200);

async function req(path, body, session = {}) {
  requests++;
  const began = performance.now();
  const r = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(session.cookie ? { Cookie: session.cookie } : {}),
      ...(session.csrf ? { 'X-CSRF-Token': session.csrf } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = r.headers.get('content-type')?.includes('json');
  // How long each kind of operation took (AI, advice and export wait for outside services).
  const kind = path.split('?')[0].replace(/^\/api\/workshops\/[^/]+/, '') || '/';
  if (!/\/(ai|advice|export)$/.test(kind)) (timed[kind] ||= []).push(performance.now() - began);
  return {
    status: r.status,
    body: json ? await r.json() : await r.arrayBuffer(),
    cookie: r.headers.get('set-cookie')?.split(';')[0],
  };
}
// A refused request is a problem unless the caller expects it.
async function must(label, path, body, session, allowed = []) {
  const r = await req(path, body, session);
  if (r.status >= 400 && !allowed.includes(r.status)) {
    const key = `${label}: ${r.status} ${r.body?.error || ''}`;
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  return r;
}

try {
  const start = await req('/api/auth/start', { email: 'admin@example.test' });
  const verified = await req('/api/auth/verify', {
    challenge: start.body.challenge,
    code: (await server.state()).codes['admin@example.test'],
  });
  const admin = { cookie: verified.cookie, csrf: verified.body.csrf };
  let ws = (await req('/api/workshops', { name: '同時利用テスト' }, admin)).body;
  const wsId = ws.id,
    url = `/api/workshops/${wsId}`;
  const act = (session, action, payload, revision, allowed) =>
    must(
      action,
      `${url}/action`,
      { action, payload, revision: revision ?? 0, requestId: randomUUID() },
      session,
      allowed,
    );
  for (const name of ['B班', 'C班', 'D班', 'E班'])
    ws = (await act(admin, 'addTeam', { name }, ws.revision)).body;
  const teamIds = Object.keys(ws.teams);
  const number = (await req(`${url}/qr-data`, undefined, admin)).body.code;

  // 30 guests join at once from one network address.
  const people = await Promise.all(
    Array.from({ length: TEAMS * MEMBERS }, async (_, i) => {
      const email = `guest${i}@example.test`;
      const s = await must('join-start', '/api/join/start', { email, code: number });
      const v = await must('join-verify', '/api/join/verify', {
        challenge: s.body.challenge,
        code: (await server.state()).codes[email],
      });
      return {
        cookie: v.cookie,
        csrf: v.body.csrf,
        teamId: teamIds[i % TEAMS],
        team: i % TEAMS,
        role: Math.floor(i / TEAMS),
      };
    }),
  );
  await act(admin, 'timer', { phase: 'cards' });

  const expected = teamIds.map(() => ({ topics: [], voice: [], fields: {} }));
  let working = true;
  const polling = people.map(async (p) => {
    let revision = 0;
    while (working) {
      const r = await must('poll', `${url}?since=${revision}`, undefined, p);
      revision = r.body.revision ?? revision;
      await wait(250);
    }
  });

  // ① two members record into the same team's voice log.
  const voice = async (p) => {
    for (let i = 0; i < ROUNDS; i++) {
      const line = `班${p.team}の発言${p.role}-${i}。`;
      const r = await must('voice', `${url}/transcript`, { teamId: p.teamId, text: line }, p);
      if (r.status === 200) expected[p.team].voice.push(line);
      await jitter();
    }
  };
  // ③ two members build the mind map, and vote.
  const map = async (p) => {
    for (let i = 0; i < ROUNDS; i++) {
      const text = `班${p.team}の気づき${p.role}-${i}`;
      const r = await act(p, 'createTopic', {
        teamId: p.teamId,
        anchorId: 'theme',
        placement: 'child',
        text,
      });
      if (r.status === 200) {
        expected[p.team].topics.push(text);
        const node = r.body.teams[p.teamId].nodes.find((n) => n.text === text);
        if (i < 5) await act(p, 'vote', { phase: 'cards', target: node.id, delta: 1 });
      }
      await jitter();
    }
  };
  // ④ AI chat, ⑥ deck, ⑦ press release.
  const writer = async (p) => {
    await wait(600);
    const advice = await must(
      'advice',
      `${url}/advice`,
      {
        teamId: p.teamId,
        phase: 'ideation',
        event: 'help_requested',
        question: 'グループ分けして',
        intent: 'group',
        ui: {},
        screen: {},
      },
      p,
    );
    if (advice.status === 200 && !advice.body.proposal)
      problems.push(`班${p.team}: 他の人が編集中だとAIのグループ分け提案が消える`);
    const latest = (await req(url, undefined, p)).body;
    const cards = latest.teams[p.teamId].nodes
      .filter((n) => latest.votes.cards.totals[n.id] > 0)
      .slice(0, 5)
      .map((n) => n.id);
    if (cards.length) await act(p, 'deck', { teamId: p.teamId, ids: cards });
    for (const task of ['summarize', 'pressRelease']) {
      const r = await must(task, `${url}/ai`, { task, teamId: p.teamId }, p);
      if (r.status === 200)
        await must(`${task}-apply`, `${url}/apply`, { proposal: r.body.proposal }, p);
    }
  };
  // ② graphic recording and ⑧ paper prototype: two members press the same button.
  const painter = async (p, kind) => {
    await wait(1200);
    const r = await must(
      `image${kind || ''}`,
      `${url}/ai`,
      { task: 'image', teamId: p.teamId, ...(kind ? { kind } : {}) },
      p,
      [409],
    );
    if (r.status === 200)
      await must('image-apply', `${url}/apply`, { proposal: r.body.proposal }, p);
  };
  // ⑤ every team exports to Notion while the others keep working.
  const exporter = async (p) => {
    await wait(700 + Math.random() * 300);
    await must('export', `${url}/export`, {}, p);
    await wait(900);
    await must('export', `${url}/export`, {}, p);
  };

  const state = await server.state(),
    before = state.ai.image || 0,
    pagesBefore = state.notion.pages;
  await Promise.all(
    people.map((p) => {
      if (p.role === 0) return voice(p);
      if (p.role === 1) return voice(p).then(() => painter(p));
      if (p.role === 2) return map(p);
      if (p.role === 3) return map(p).then(() => painter(p));
      if (p.role === 4) return writer(p).then(() => painter(p, 'graphic'));
      return exporter(p).then(() => painter(p, 'graphic'));
    }),
  );
  working = false;
  await Promise.all(polling);
  // Send whatever is still queued for Notion.
  for (let i = 0; i < 600; i++) {
    const w = (await server.state(wsId)).workshop;
    if (!w.documentSync?.queued) break;
    await server.flush();
    await wait(100);
  }

  const result = await server.state(wsId),
    end = result.workshop,
    notion = { counts: result.notion },
    rows = result.rows;
  teamIds.forEach((teamId, i) => {
    const team = end.teams[teamId];
    const lostTopics = expected[i].topics.filter((t) => !team.nodes.some((n) => n.text === t));
    const lostVoice = expected[i].voice.filter((v) => !team.discussion.transcript.includes(v));
    if (lostTopics.length) problems.push(`${team.name}: トピック${lostTopics.length}件が消えた`);
    if (lostVoice.length) problems.push(`${team.name}: 音声記録${lostVoice.length}件が消えた`);
    if (!team.image) problems.push(`${team.name}: ペーパープロトがない`);
    if (!team.graphic) problems.push(`${team.name}: グラレコがない`);
    if (!team.discussion.pressRelease) problems.push(`${team.name}: 模擬プレスがない`);
    if (!team.deck.length) problems.push(`${team.name}: デッキがない`);
  });
  const made = notion.counts.pages - pagesBefore;
  if (made !== 1) problems.push(`Notionのページが${made}件作られた（1件が正しい）`);
  if (new Set(rows).size !== rows.length)
    problems.push(`Notionの参加者が重複登録された（${rows.length - new Set(rows).size}件）`);
  if (end.documentSync?.queued) problems.push('Notionへの書き出しが終わらない');
  if (end.documentSync?.error) problems.push(`Notion書き出しエラー: ${end.documentSync.error}`);

  console.log(`参加者 ${people.length}名 / ${TEAMS}班、リクエスト ${requests}件`);
  console.log(
    `画像生成の呼び出し ${(result.ai.image || 0) - before}回（班×種類は${TEAMS * 2}通り、押した人は${TEAMS * 4}人）`,
  );
  console.log(`Notion API呼び出し ${notion.counts.calls}回`);
  console.log('応答時間（AIと書き出しを除く）');
  for (const [kind, list] of Object.entries(timed)) {
    list.sort((a, b) => a - b);
    console.log(
      `  ${kind}: ${list.length}回 中央値${Math.round(list[list.length >> 1])}ms 最長${Math.round(list.at(-1))}ms`,
    );
  }
  for (const [key, n] of seen) problems.push(`${key}（${n}回）`);
  console.log(problems.length ? `\n問題 ${problems.length}件:\n- ${problems.join('\n- ')}` : '\n問題なし');
  process.exitCode = problems.length ? 1 : 0;
} finally {
  await server.close();
}
