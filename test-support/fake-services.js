// In-memory stand-ins for Genspark and Notion, with delays like the real services.
// Used by the multi-user checks: no credits, no mail and no real Notion pages.
import { testPNG } from './fixtures.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function fakeGenspark(app, { delay = 300, image = testPNG(1600, 900) } = {}) {
  const calls = {};
  app.store.put('kv', 'genspark-credential', { key: 'gsk_multiuser_fixture_only' });
  app.store.put('kv', 'ai', { provider: 'genspark-gsk', model: 'fixture-model' });
  app.ai.genspark.request = async () => ({ credits_balance: 1000 });
  app.ai.genspark.webSearch = async () => null;
  app.ai.genspark.run = async (task, input) => {
    calls[task] = (calls[task] || 0) + 1;
    // Pictures take the longest, as with the real service.
    await wait(task === 'image' ? delay * 6 : delay);
    if (task === 'transcribe') return { text: '音声の文字起こしです。' };
    if (task === 'image') return { pngBase64: image };
    if (task === 'pressRelease') return { text: '【タイトル】模擬の見出し\n【リード】本文です。' };
    if (task === 'summarize')
      // Longer than the 40-character fields, as a real model sometimes answers.
      return {
        headline: '見出し案',
        who: '地域で一人で暮らしていて話し相手を探している高齢者とその家族や近所のみなさんと支援する団体の方々です',
        what: '価値',
        how: '方法',
        features: ['一', '二', '三'],
        points: '論点',
        keywords: '語',
      };
    const nodeIds = (input.cards || []).map((c) => c.id);
    return {
      should_speak: true,
      message_id: `fixture-${calls[task]}`,
      phase: input.phase,
      message_type: 'help_answer',
      robot_animation: 'speaking',
      bubble_text: 'グループに分けました。',
      duration_ms: 10000,
      reason_code: 'FIXTURE',
      suggested_clusters: nodeIds.length ? [{ name: 'まとまり', nodeIds }] : [],
    };
  };
  return { calls };
}

export function fakeNotion(app, { delay = 40, participants = false } = {}) {
  const pages = new Map(),
    children = new Map(),
    counts = { calls: 0, pages: 0 };
  let n = 0;
  const next = (kind) => `${kind}-${++n}`;
  app.notion.config.notionToken = 'fixture';
  app.notion.config.notionSource = 'source';
  app.notion.liveTransport = false;
  app.notion.transport = async (url, options = {}) => {
    counts.calls++;
    await wait(delay);
    const path = url.replace('https://api.notion.com/v1/', '').split('?')[0],
      method = options.method || 'GET',
      body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined,
      ok = (value) => ({ ok: true, status: 200, json: async () => value });
    let m;
    if (path === 'pages' && method === 'POST') {
      const id = next('page');
      if (body.parent.data_source_id === 'source') counts.pages++;
      const page = { id, last_edited_time: 'now', properties: body.properties, parent: body.parent };
      pages.set(id, page);
      if (body.parent.data_source_id === 'participants')
        children.set('rows', [...(children.get('rows') || []), page]);
      else if (participants)
        children.set(id, [
          { id: 'db', type: 'child_database', child_database: { title: '参加者一覧' } },
        ]);
      return ok(page);
    }
    if ((m = /^pages\/(.+)$/.exec(path)))
      return ok(pages.get(m[1]) || { id: m[1], last_edited_time: 'now' });
    if (path === 'databases/db') return ok({ data_sources: [{ id: 'participants' }] });
    if (path === 'data_sources/participants/query')
      return ok({ results: children.get('rows') || [], has_more: false });
    if ((m = /^blocks\/(.+)\/children$/.exec(path))) {
      const list = children.get(m[1]) || [];
      if (method === 'GET') return ok({ results: list, has_more: false });
      const made = body.children.map((b) => ({ ...b, id: next('block') }));
      const at = body.position?.after_block
        ? list.findIndex((b) => b.id === body.position.after_block.id) + 1
        : body.position?.type === 'start'
          ? 0
          : list.length;
      list.splice(at, 0, ...made);
      children.set(m[1], list);
      // Nested children are listable, as in Notion.
      for (const b of made)
        if (b[b.type]?.children)
          children.set(
            b.id,
            b[b.type].children.map((c) => ({ ...c, id: next('block') })),
          );
      return ok({ results: made });
    }
    if ((m = /^blocks\/(.+)$/.exec(path))) {
      for (const list of children.values()) {
        const i = list.findIndex((b) => b.id === m[1]);
        if (i >= 0 && body?.in_trash) list.splice(i, 1);
      }
      return ok({});
    }
    if (path === 'file_uploads') return ok({ id: next('upload') });
    return ok({});
  };
  return { counts, children, pages };
}
