// Several people at the same time: the real screen script (in jsdom) against the real
// server, with stand-ins for Genspark, Notion and mail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webcrypto, randomUUID } from 'node:crypto';
import { JSDOM, VirtualConsole } from 'jsdom';
import { createApp, configuration } from '../server/index.js';
import { id, newWorkshop, newTeam } from '../server/store.js';
import { fakeGenspark, fakeNotion } from '../test-support/fake-services.js';

const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'),
  html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const wait = (ms = 80) => new Promise((r) => setTimeout(r, ms));

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'workshop-multi-'));
  const config = configuration({
    HOST: '127.0.0.1',
    PORT: '0',
    APP_ORIGIN: 'http://localhost:4317',
    DATA_DIR: dir,
  });
  const app = createApp(config, { sendOtp: async () => {} });
  const ai = fakeGenspark(app, { delay: 100 });
  const address = await app.start(),
    base = `http://127.0.0.1:${address.port}`;
  const windows = [];
  t.after(async () => {
    for (const w of windows) w.close();
    await wait();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ws = newWorkshop('同時利用', 'a@example.test'),
    team = Object.values(ws.teams)[0],
    other = newTeam('B班');
  ws.teams[other.id] = other;
  team.nodes.push({ id: 'n1', text: '最初の気づき', parent: 'theme', group: 0 });
  const member = (email) => {
    app.store.put('users', email, { id: id(), email, admin: false, passkeys: [] });
    const latest = app.store.get('workshops', ws.id) || ws;
    latest.members[email] = { role: '編集者', teamId: team.id };
    app.store.put('workshops', ws.id, latest);
    let cookie;
    const { csrf } = app.auth.session(email, {
      setHeader: (_k, v) => (cookie = [v].flat()[0].split(';')[0]),
    });
    return { email, cookie, csrf };
  };
  app.store.put('workshops', ws.id, ws);
  const req = async (who, path, body) => {
    const r = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Cookie: who.cookie,
        ...(body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': who.csrf } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json(), headers: r.headers };
  };
  const url = `/api/workshops/${ws.id}`;
  const act = (who, action, payload) =>
    req(who, `${url}/action`, { action, payload, revision: 0, requestId: randomUUID() });
  const saved = () => app.store.get('workshops', ws.id).teams[team.id];
  // A browser of one member, opened on the given step.
  const open = async (who, step, extra = () => {}) => {
    const errors = [];
    const dom = new JSDOM(html, {
      url: 'http://localhost:4317',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
      virtualConsole: new VirtualConsole().on('jsdomError', (e) => errors.push(e)),
    });
    const { window } = dom;
    windows.push(window);
    const timers = {};
    window.setInterval = (fn, ms) => ((timers[ms] = fn), 1);
    window.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    window.HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    Object.defineProperty(window, 'crypto', { value: webcrypto });
    window.fetch = (path, options = {}) =>
      fetch(base + path, {
        ...options,
        headers: { ...options.headers, Cookie: who.cookie, 'X-CSRF-Token': who.csrf },
      });
    window.sessionStorage.setItem('workshop-current', ws.id);
    extra(window);
    window.eval(script);
    await wait(250);
    const doc = window.document;
    const go = async (n) => {
      doc.querySelector(`[data-tab="${n}"]`).click();
      await wait();
    };
    await go(step);
    // /api/me carries the real CSRF token only for the session that asks.
    const type = (selector, value) => {
      const el = doc.querySelector(selector);
      el.value = value;
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    const leave = async (selector) => {
      doc.querySelector(selector).dispatchEvent(new window.Event('change', { bubbles: true }));
      await wait(200);
    };
    const poll = async () => {
      await timers[5000]();
      await wait();
    };
    return { window, doc, timers, errors, type, leave, poll, go };
  };
  return { app, ai, ws, team, other, member, req, act, url, saved, open };
}

test('同時利用: ③の自分の入力の保存が、他の人の入力と音声記録を上書きしない', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test'),
    b = f.member('b@example.test');
  const screen = await f.open(a, 2);
  screen.type('#headline', 'Aさんの見出し');
  // While A is typing, B fills other fields and speech is added to the record.
  await f.act(b, 'discussion', { teamId: f.team.id, who: 'Bさんの対象', features: ['Bの特長', '', ''] });
  await f.req(b, `${f.url}/transcript`, { teamId: f.team.id, text: '録音された発言。' });
  await screen.poll();
  screen.type('#feature-1', 'Aの特長');
  await screen.leave('#headline');
  const d = f.saved().discussion;
  assert.equal(d.headline, 'Aさんの見出し');
  assert.equal(d.who, 'Bさんの対象');
  assert.deepEqual(d.features, ['Bの特長', 'Aの特長', '']);
  assert.match(d.transcript, /録音された発言/);
});

test('同時利用: ①の記録を手で直している間に増えた発言が消えない', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test'),
    b = f.member('b@example.test');
  await f.req(b, `${f.url}/transcript`, { teamId: f.team.id, text: '一つ目の発言。' });
  const screen = await f.open(a, 0);
  screen.type('#transcript', '一つ目の発言（Aが修正）。');
  await f.req(b, `${f.url}/transcript`, { teamId: f.team.id, text: '二つ目の発言。' });
  await screen.poll();
  await screen.leave('#transcript');
  assert.equal(f.saved().discussion.transcript, '一つ目の発言（Aが修正）。\n二つ目の発言。');
});

test('同時利用: 他の班の作業では画面を描き直さず、自分の班の更新ではカーソルを保つ', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test'),
    b = f.member('b@example.test');
  const screen = await f.open(a, 2);
  const field = screen.doc.querySelector('#headline');
  field.focus();
  await f.act(b, 'createTopic', { teamId: f.other.id, anchorId: 'theme', placement: 'child', text: '他班' });
  await screen.poll();
  assert.equal(screen.doc.querySelector('#headline'), field);
  await f.act(b, 'discussion', { teamId: f.team.id, who: '更新された対象' });
  await screen.poll();
  assert.equal(screen.doc.querySelector('#who').value, '更新された対象');
  assert.equal(screen.doc.activeElement.id, 'headline');
});

test('同時利用: 同じ班の画像生成は1回だけ。AIが長く答えても保存できる', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test'),
    b = f.member('b@example.test');
  const make = (who) => f.req(who, `${f.url}/ai`, { task: 'image', teamId: f.team.id });
  const results = await Promise.all([make(a), make(b)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(f.ai.calls.image, 1);
  const draft = await f.req(a, `${f.url}/ai`, { task: 'summarize', teamId: f.team.id });
  const applied = await f.req(a, `${f.url}/apply`, { proposal: draft.body.proposal });
  assert.equal(applied.status, 200);
  assert.equal([...f.saved().discussion.who].length, 40);
});

test('同時利用: 画像の生成中に別の画面へ移っても、できた画像は保存される', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test');
  const screen = await f.open(a, 2);
  screen.doc.querySelector('.visualize-button').click();
  await wait(150);
  await screen.go(1);
  await wait(1000);
  assert.ok(f.saved().image);
  assert.equal(screen.doc.querySelector('[data-tab="1"]').getAttribute('aria-selected'), 'true');
  const picture = await fetch(
    `http://127.0.0.1:${f.app.server.address().port}${f.url}/team-image?team=${f.team.id}&v=x`,
    { headers: { Cookie: a.cookie } },
  );
  assert.match(picture.headers.get('cache-control'), /immutable/);
});

test('同時利用: 長い通信断の後でも、たまった発言を分けてすべて保存する', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test');
  let recognition;
  const screen = await f.open(a, 0, (window) => {
    window.SpeechRecognition = class {
      constructor() {
        recognition = this;
      }
      start() {
        this.onstart?.();
      }
      stop() {}
      abort() {}
    };
  });
  screen.doc.querySelector('#record-discussion').click();
  await wait(200);
  const sentences = Array.from({ length: 8 }, (_, i) => `${i}番目` + 'あ'.repeat(1000));
  recognition.onresult({
    resultIndex: 0,
    results: sentences.map((s) => Object.assign([{ transcript: s }], { isFinal: true })),
  });
  for (let i = 0; i < 3; i++) {
    screen.timers[8000]();
    await wait(200);
  }
  const transcript = f.saved().discussion.transcript;
  for (const s of sentences) assert.ok(transcript.includes(s.slice(0, 5)), s.slice(0, 5));
});

test('同時利用: Notionへの書き出しが重なってもページは1つで、その間の編集が残る', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test'),
    b = f.member('b@example.test'),
    notion = fakeNotion(f.app, { delay: 80, participants: true });
  const exports = [a, b].map((who) => f.req(who, `${f.url}/export`, {}));
  await wait(40);
  await f.act(b, 'createTopic', { teamId: f.team.id, anchorId: 'theme', placement: 'child', text: '書き出し中の1' });
  await Promise.all(exports);
  const again = f.req(a, `${f.url}/export`, {});
  await wait(20);
  await f.act(b, 'createTopic', { teamId: f.team.id, anchorId: 'theme', placement: 'child', text: '書き出し中の2' });
  assert.equal((await again).status, 200);
  await wait(900);
  assert.equal(notion.counts.pages, 1);
  const texts = f.saved().nodes.map((n) => n.text);
  assert.ok(texts.includes('書き出し中の1') && texts.includes('書き出し中の2'), texts.join());
  const rows = (notion.children.get('rows') || []).map((r) => r.properties.名前.title[0].text.content);
  assert.equal(new Set(rows).size, rows.length);
});

test('同時利用: 満杯の記録を要約している間の、他の班の編集が消えない', async (t) => {
  const f = await setup(t),
    a = f.member('a@example.test'),
    b = f.member('b@example.test');
  const w = f.app.store.get('workshops', f.ws.id);
  w.teams[f.team.id].discussion.transcript = 'あ'.repeat(99999);
  f.app.store.put('workshops', w.id, w);
  const recording = await f.req(a, `${f.url}/ai`, {
    task: 'transcribe',
    teamId: f.team.id,
    mimeType: 'audio/wav',
    audio: 'AAAA',
    destination: 'discussion',
  });
  const applying = f.req(a, `${f.url}/apply`, { proposal: recording.body.proposal });
  await wait(30);
  await f.act(b, 'createTopic', { teamId: f.other.id, anchorId: 'theme', placement: 'child', text: '要約中の他班' });
  await f.req(b, `${f.url}/transcript`, { teamId: f.team.id, text: '要約中の発言。' });
  assert.equal((await applying).status, 200);
  const end = f.app.store.get('workshops', f.ws.id);
  assert.ok(end.teams[f.other.id].nodes.some((n) => n.text === '要約中の他班'));
  assert.match(end.teams[f.team.id].discussion.transcript, /要約中の発言/);
  assert.match(end.teams[f.team.id].discussion.transcript, /文字起こしです/);
});
