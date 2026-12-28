import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { webcrypto } from 'node:crypto';
import { newWorkshop, newTeam } from '../server/store.js';
import { view } from '../server/domain.js';
import { parseOutline } from '../server/outline.js';
import { clearIdea, restoreIdea } from '../server/ideas.js';

const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
async function setup(t, role = '管理者', loginState, viewState = {}) {
  const mapBackups = [];
  const errors = [],
    calls = [],
    admin = { email: 'admin@example.test', admin: role === '管理者' };
  let ws = newWorkshop('画面テスト', admin.email),
    team = Object.values(ws.teams)[0];
  ws.members[admin.email].role = role;
  team.nodes.push({ id: 'node-1', text: '地域のつながり', group: 0, parent: null });
  const other = newTeam('B班');
  other.nodes.push({ id: 'other-1', text: '他チームの気づき', group: 0, parent: null });
  ws.teams[other.id] = other;
  if (viewState.content) {
    ws.notion = { pageId: 'notion-page', checkedAt: Date.now() };
    ws.documentSync = viewState.documentSync || { pending: false, error: null };
  }
  const dom = new JSDOM(html, {
    url: viewState.url || 'http://localhost:4317',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole().on('jsdomError', (e) => errors.push(e)),
  });
  const { window } = dom;
  const state = {
    admin: admin.admin,
    available: true,
    notion: { enabled: false, state: 'unconfigured' },
    ...viewState,
  };
  window.setInterval = (fn, milliseconds) => {
    if (milliseconds === 5000) state.poll = fn;
    if (milliseconds === 1000) state.tick = fn;
    return 1;
  };
  t.after(() => window.close());
  window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  Object.defineProperty(window, 'crypto', { value: webcrypto });
  window.fetch = async (path, options = {}) => {
    calls.push({ path, body: options.body && JSON.parse(options.body) });
    if (loginState && !state.joined && path === '/api/me')
      return { ok: false, status: 401, json: async () => ({ error: 'ログインしてください' }) };
    let data;
    if (path === '/api/health') data = loginState || { demo: false, auth: { emailOtpReady: true } };
    else if (path === '/api/me')
      data = {
        email: admin.email,
        admin: state.admin,
        csrf: 'test',
        scope: state.scope ? ws.id : undefined,
        demo: false,
        ai: state.ai || {
          provider: 'genspark-enterprise',
          model: '',
          imagePrompt: '',
          approved: [],
        },
        notion: state.notion,
      };
    else if (path === '/api/facilitator')
      data = {
        markdown: readFileSync(new URL('../config/ai-facilitator.md', import.meta.url), 'utf8'),
        version: 'test',
        policy: {},
      };
    else if (path.endsWith('/advice')) data = state.adviceResponse || { should_speak: false };
    else if (path.endsWith('/ai')) {
      if (state.failAudio)
        return {
          ok: false,
          status: 502,
          json: async () => ({ error: '録音の認識結果が空でした' }),
        };
      data = state.aiResponse || {
        result: { text: 'テスト音声のテストです。' },
        proposal: 'audio-test',
      };
    } else if (path === '/api/join/start')
      data = { challenge: 'join-1', digits: 4, message: 'メールに4桁の認証コードを送りました。' };
    else if (path === '/api/join/verify') {
      state.joined = true;
      data = { status: 'approved', workshopId: ws.id, csrf: 'test' };
    } else if (path.endsWith('/qr-data'))
      data = { url: 'http://localhost:4317/j', code: '482913', dataUrl: 'data:image/png;base64,AAAA' };
    else if (path.endsWith('/transcript')) {
      team.discussion.transcript = [team.discussion.transcript, JSON.parse(options.body).text]
        .filter(Boolean)
        .join('\n');
      ws.revision++;
      data = view(ws, admin);
    } else if (path.endsWith('/apply')) {
      let added;
      if (state.onApply) added = state.onApply(team);
      else
        team.discussion.transcript = [team.discussion.transcript, 'テスト音声のテストです。']
          .filter(Boolean)
          .join('\n');
      ws.revision++;
      data = { ...view(ws, admin), ...(added ? { addedPicture: added } : {}) };
    } else if (path.endsWith('/talk-image') && options.body) {
      // A pasted picture joins the end of the record as a line of its own.
      const pictureId = `abcd${String(calls.length).padStart(4, '0')}`;
      team.discussion.transcript = [team.discussion.transcript, `〔画像:${pictureId}〕`]
        .filter(Boolean)
        .join('\n');
      ws.revision++;
      data = { ...view(ws, admin), addedPicture: { id: pictureId, kind: '画像' } };
    } else if (path.includes('/talk-image?')) data = { text: state.tidyText };
    else if (path.endsWith('/members')) {
      const body = JSON.parse(options.body);
      ws.members[body.email] = { ...ws.members[body.email], role: body.role };
      ws.revision++;
      data = view(ws, admin);
    } else if (path.endsWith('/export') && options.body) {
      ws.documentSync = { queued: true, pending: true, error: null };
      data = view(ws, admin);
    } else if (path.endsWith('/content-sync')) {
      ws.documentSync = { pending: false, error: null };
      data = view(ws, admin);
    } else if (path === '/api/workshops')
      data = state.available
        ? [{ id: ws.id, name: ws.name, status: ws.status }, ...(state.others || [])]
        : [];
    else if (path === `/api/workshops/${ws.id}`) data = view(ws, { ...admin, admin: state.admin });
    // The regular refresh asks first whether anything changed (as the server does).
    else if (path.startsWith(`/api/workshops/${ws.id}?since=`)) {
      state.sinceAsked = (state.sinceAsked || 0) + 1;
      data =
        path.endsWith(`?since=${ws.revision}`)
          ? { unchanged: true, revision: ws.revision, documentSync: ws.documentSync || null }
          : view(ws, { ...admin, admin: state.admin });
    }
    else if (path.endsWith('/action')) {
      if (state.actionConflict) {
        state.actionConflict = false;
        ws.revision++;
        return {
          ok: false,
          status: 409,
          json: async () => ({ error: 'Notion側の変更を確認してください' }),
        };
      }
      if (state.actionGate) await state.actionGate;
      const body = JSON.parse(options.body);
      if (
        [
          'node',
          'createTopic',
          'pasteOutline',
          'topicTheme',
          'reparent',
          'reorderTopic',
          'standalone',
          'deleteNode',
        ].includes(body.action)
      )
        mapBackups.push(structuredClone({ nodes: team.nodes, rootText: team.rootText }));
      if (body.action === 'undoMap') Object.assign(team, mapBackups.pop());
      if (body.action === 'deleteNode') {
        const removed = new Set([body.payload.id]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const n of team.nodes)
            if (removed.has(n.parent) && !removed.has(n.id)) {
              removed.add(n.id);
              changed = true;
            }
        }
        team.nodes = team.nodes.filter((n) => !removed.has(n.id));
      }
      if (body.action === 'node' && team.nodes.some((n) => n.id === body.payload.id))
        Object.assign(
          team.nodes.find((n) => n.id === body.payload.id),
          body.payload,
        );
      else if (body.action === 'node')
        team.nodes.push({
          id: 'node-2',
          text: body.payload.text,
          parent: null,
          group: body.payload.group,
        });
      if (body.action === 'createTopic') {
        const p = body.payload,
          anchor = team.nodes.find((n) => n.id === p.anchorId);
        team.nodes.push({
          id: 'topic-' + team.nodes.length,
          text: p.text,
          group: 0,
          parent:
            p.anchorId === 'theme' ? 'theme' : p.placement === 'child' ? anchor.id : anchor.parent,
        });
      }
      if (body.action === 'pasteOutline') {
        const p = body.payload,
          outline = parseOutline(p.text),
          before = team.nodes.length;
        outline.forEach((n, i) =>
          team.nodes.push({
            id: 'pasted-' + (before + i),
            text: n.text,
            group: p.groups?.[i] ?? 0,
            parent: n.parentIndex === null ? p.anchorId : 'pasted-' + (before + n.parentIndex),
          }),
        );
      }
      if (body.action === 'vote') {
        const p = body.payload,
          ballot = (ws.votes[p.phase][admin.email] ||= {});
        ballot[p.target] = (ballot[p.target] || 0) + p.delta;
        if (!ballot[p.target]) delete ballot[p.target];
      }
      if (body.action === 'addTeam') {
        const added = newTeam(body.payload.name);
        ws.teams[added.id] = added;
      }
      if (body.action === 'renameTeam') ws.teams[body.payload.teamId].name = body.payload.name;
      if (body.action === 'removeTeam') delete ws.teams[body.payload.teamId];
      if (body.action === 'renameDeck') {
        const idea = team.ideas?.find((i) => i.id === body.payload.ideaId);
        if (idea) idea.name = body.payload.name;
        if (!idea || idea.id === team.activeIdeaId) team.deckName = body.payload.name;
      }
      if (body.action === 'reorderTopic') {
        const p = body.payload,
          n = team.nodes.find((n) => n.id === p.id),
          target = team.nodes.find((n) => n.id === p.targetId);
        n.parent = target.parent;
        const at = team.nodes.indexOf(n);
        team.nodes.splice(at, 1);
        team.nodes.splice(team.nodes.indexOf(target) + (p.position === 'after' ? 1 : 0), 0, n);
      }
      // ③ deck history runs the server's own functions; images are not stored here.
      const kv = { put() {}, get() { return null; } };
      if (body.action === 'clearIdea') clearIdea(kv, ws, team, body.payload);
      if (body.action === 'restoreIdea') {
        const { patchDiscussion } = await import('../server/ideas.js');
        const idea = team.ideas.find((i) => i.id === body.payload.ideaId);
        if (team.activeIdeaId !== idea.id) patchDiscussion(team, body.payload);
        restoreIdea(kv, ws, team, idea);
      }
      if (body.action === 'reparent')
        team.nodes.find((n) => n.id === body.payload.id).parent = body.payload.parent;
      if (body.action === 'deck') {
        team.deck = [...body.payload.ids];
        team.deckSlots = body.payload.slots || [
          ...team.deck,
          ...Array(5 - team.deck.length).fill(null),
        ];
      }
      if (body.action === 'discussion') Object.assign(team.discussion, body.payload);
      ws.revision++;
      data = view(ws, admin);
    } else data = { ok: true };
    return { ok: true, status: 200, json: async () => data };
  };
  if (viewState.speech) window.SpeechRecognition = viewState.speech;
  window.eval(readFileSync(new URL('../public/build-info.js', import.meta.url), 'utf8'));
  window.eval(script);
  await settle();
  // A saved login opens the workshop list (#3); the tests start on ②, the mind map.
  if (!viewState.landing) {
    window.document.querySelector('[data-open-workshop]')?.click();
    await settle();
    window.document.querySelector('[data-tab="1"]')?.click();
    await settle();
  }
  return { dom, window, doc: window.document, calls, errors, ws, team, state };
}
const settle = () => new Promise((r) => setTimeout(r, 40));
const click = (f, selector) => {
  const el = f.doc.querySelector(selector);
  assert.ok(el, selector);
  el.click();
};

test('DOM: 助言ボタンで会話を開き、キャラクターを選び、質問と画面の未保存内容を送る', async (t) => {
  const f = await setup(t);
  f.ws.character = 'leafy';
  f.ws.revision++;
  await f.state.poll();
  f.state.adviceResponse = {
    should_speak: true,
    source: 'ai',
    character: 'leafy',
    bubble_text: 'この企画なら、小さな体験会から試すとよさそうです。',
  };
  click(f, '[data-tab="2"]');
  f.doc.querySelector('#headline').value = '未保存のアイデア';
  click(f, '#next-advice');
  assert.ok(f.doc.querySelector('#advice-question'),f.errors.map(e=>e.detail?.stack || e.message).join('\n'));
  // Only the workshop's character appears; the admin picked リーフィー.
  assert.equal(f.doc.querySelectorAll('.character-picker img').length, 1);
  assert.equal(f.doc.querySelector('.character-picker img').getAttribute('alt'), 'リーフィー');
  // The chat is a pane on the right; the green advice area and its button are gone.
  assert.equal(f.doc.querySelector('#chat-pane').hidden, false);
  assert.ok(f.doc.querySelector('#chat-pane #chat-voice'));
  // v0.39: the heading is 「AIチャット」 alone (no character name), with 「グラレコを作成」
  // under it; the words are polite business Japanese.
  assert.equal(f.doc.querySelector('#chat-pane .chat-heading').textContent.replace(/×/, '').trim(), 'AIチャット');
  assert.equal(f.doc.querySelector('#chat-pane .chat-heading .eyebrow'), null);
  assert.match(f.doc.querySelector('#chat-pane .chat-tools #chat-graphic').textContent, /グラレコを作成/);
  assert.match(f.doc.querySelector('.chat-welcome').textContent, /ご相談やご依頼をお書きください/);
  assert.doesNotMatch(f.doc.querySelector('#chat-pane').textContent, /教えてね|答えるよ/);
  assert.equal(f.doc.querySelector('#chat-send').type, 'submit');
  assert.equal(f.doc.querySelector('.ai-advice'), null);
  assert.equal(f.doc.querySelector('.chat-toggle').hidden, true);
  assert.ok(f.doc.body.classList.contains('chat-open'));
  const input = f.doc.querySelector('#advice-question');
  input.value = 'この企画の最初の一歩は？';
  input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  f.doc
    .querySelector('#advice-chat-form')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const call = f.calls.filter((c) => c.path.endsWith('/advice') && c.body.question).at(-1);
  assert.equal(call.body.question, 'この企画の最初の一歩は？');
  assert.equal(call.body.character, 'leafy');
  assert.equal(call.body.screen.discussion.headline, '未保存のアイデア');
  assert.match(f.doc.querySelector('#chat-log').textContent, /小さな体験会/);
  assert.equal(f.doc.querySelector('#headline').value, '未保存のアイデア');
  assert.equal(f.doc.querySelector('.chat-assistant img').getAttribute('alt'), 'リーフィー');
  // The pane stays open on other steps, with what is being typed, and follows the step.
  const typing = f.doc.querySelector('#advice-question');
  typing.value = '続きの質問';
  typing.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  click(f, '[data-tab="1"]');
  assert.equal(f.doc.querySelector('#chat-pane').hidden, false);
  assert.equal(f.doc.querySelector('#advice-question').value, '続きの質問');
  assert.match(f.doc.querySelector('.chat-context').textContent, /（収束）マインドマップ/);
  assert.doesNotMatch(f.doc.querySelector('#chat-log').textContent, /かっしー|リーフィー/);
  assert.match(f.doc.querySelector('#chat-log').textContent, /小さな体験会/);
  click(f, '#chat-close');
  assert.equal(f.doc.querySelector('#chat-pane').hidden, true);
  assert.equal(f.doc.querySelector('.chat-toggle').hidden, false);
  assert.equal(f.doc.body.classList.contains('chat-open'), false);
});

test('DOM: ①の録音はONの間、区切りごとに文字にして記録へ足し続け、ほかのタブでも止まらない', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [
      {
        id: 'genspark-gsk',
        ready: true,
        approvalReference: 'Genspark',
        capabilities: ['transcribe'],
      },
    ],
    model: '',
  };
  const f = await setup(t, '管理者', undefined, { ai });
  // A deterministic MediaRecorder with real Blob/arrayBuffer support; no actual microphone.
  f.window.Blob = Blob;
  let stopped = 0;
  const recorders = [];
  Object.defineProperty(f.window.navigator, 'mediaDevices', {
    value: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => stopped++ }] }) },
  });
  class Recorder {
    static isTypeSupported() {
      return true;
    }
    constructor() {
      this.mimeType = 'audio/webm;codecs=opus';
      this.state = 'inactive';
      recorders.push(this);
    }
    start() {
      this.state = 'recording';
    }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: new Blob([new Uint8Array(256)], { type: this.mimeType }) });
      void this.onstop();
    }
  }
  f.window.MediaRecorder = Recorder;
  // Recording exists only in ①.
  assert.equal(f.doc.querySelector('#record-discussion'), null);
  click(f, '[data-tab="0"]');
  click(f, '#record-discussion');
  await settle();
  assert.ok(f.doc.querySelector('#recording-level'));
  assert.equal(f.doc.querySelector('.rec-dot').hidden, false);
  assert.match(f.doc.querySelector('#record-discussion').textContent, /録音を停止/);
  // The first one-minute piece ends: it is transcribed and saved, and the next piece starts.
  recorders[0].stop();
  await settle();
  await settle();
  assert.equal(recorders.length, 2);
  assert.equal(recorders[1].state, 'recording');
  assert.equal(stopped, 0);
  // The recording starts with its number and the time.
  assert.match(f.team.discussion.transcript, /^#01 \d{1,2}:\d\d:\d\d\nテスト音声のテストです。$/);
  assert.equal(f.doc.querySelector('#transcript').value, f.team.discussion.transcript);
  // Moving to another step keeps the recording on; a failed piece does not stop it.
  click(f, '[data-tab="1"]');
  assert.equal(f.doc.querySelector('.rec-dot').hidden, false);
  f.state.failAudio = true;
  recorders[1].stop();
  await settle();
  await settle();
  assert.equal(recorders.length, 3);
  f.state.failAudio = false;
  click(f, '[data-tab="0"]');
  assert.match(f.doc.querySelector('#audio-status').textContent, /文字にできなかった区間/);
  // Stopping hands over the last piece and releases the microphone.
  click(f, '#record-discussion');
  await settle();
  await settle();
  assert.ok(stopped > 0);
  assert.equal(recorders.length, 3);
  assert.equal(f.doc.querySelector('.rec-dot').hidden, true);
  assert.match(f.doc.querySelector('#record-discussion').textContent, /録音開始/);
  assert.equal(f.calls.filter((c) => c.path.endsWith('/ai')).length, 3);
  // …and ends with a divider; the next recording gets the next number.
  await new Promise((r) => setTimeout(r, 500));
  assert.match(
    f.team.discussion.transcript,
    /^#01 [\d:]+\nテスト音声のテストです。\nテスト音声のテストです。\n―+ 録音終了 [\d:]+ ―+$/,
  );
  await f.state.poll();
  click(f, '#record-discussion');
  await settle();
  assert.match(f.team.discussion.transcript, /録音終了 [\d:]+ ―+\n#02 [\d:]+$/);
});

test('DOM: PINは選んだトピックに押すたびに1票。−1で自分の票だけ取り消せ、投票してもノードとスクロール位置を保持', async (t) => {
  const f = await setup(t);
  f.team.nodes.push({ id: 'node-b', text: '別の案', parent: 'theme', group: 1 });
  f.ws.votes.cards['other@example.test'] = { 'node-b': 1 };
  f.ws.revision++;
  await f.state.poll();
  // v0.39: no VOTING TIME, no start / close buttons, no remaining count.
  assert.equal(f.doc.querySelector('[data-timer]'), null);
  assert.equal(f.doc.querySelector('[data-stop]'), null);
  assert.equal(f.doc.querySelector('.vote-bar'), null);
  assert.doesNotMatch(f.doc.querySelector('.map-panel').textContent, /VOTING TIME|残り|締切/);
  const votes = () => f.calls.filter((c) => c.body?.action === 'vote');
  // PIN, 色, 並列, 子 — in this order, at the bottom of the map.
  assert.deepEqual(
    [...f.doc.querySelectorAll('.map-add > button:not([hidden])')].map((b) => b.textContent),
    ['PIN', '色', '編集', '複数', '並列', '子'],
  );
  // Nothing selected: PIN only says what to do.
  click(f, '#pin-fab');
  await settle();
  assert.equal(votes().length, 0);
  click(f, '[data-node="node-1"]');
  const node = f.doc.querySelector('[data-node="node-1"]'),
    panel = f.doc.querySelector('.map-panel'),
    scroll = f.doc.querySelector('.map-scroll');
  scroll.scrollLeft = 120;
  scroll.scrollTop = 80;
  assert.equal(f.doc.querySelector('#unpin-fab').hidden, true);
  // Each press is one more vote: 1, 2, …
  click(f, '#pin-fab');
  await settle();
  assert.equal(f.doc.querySelector('[data-topic-votes="node-1"] .topic-total').textContent, '1');
  click(f, '#pin-fab');
  await settle();
  assert.equal(f.doc.querySelector('[data-topic-votes="node-1"] .topic-total').textContent, '2');
  assert.deepEqual(votes().at(-1).body.payload, { phase: 'cards', target: 'node-1', delta: 1 });
  assert.equal(f.doc.querySelector('[data-node="node-1"]'), node);
  assert.equal(f.doc.querySelector('.map-panel'), panel);
  assert.equal(scroll.scrollLeft, 120);
  assert.equal(scroll.scrollTop, 80);
  // The red badge shows the total; −1 appears for one's own votes only.
  assert.equal(f.doc.querySelector('#unpin-fab').hidden, false);
  click(f, '[data-node="node-b"]');
  assert.equal(f.doc.querySelector('[data-topic-votes="node-b"] .topic-total').textContent, '1');
  assert.equal(f.doc.querySelector('#unpin-fab').hidden, true);
  click(f, '[data-node="node-1"]');
  click(f, '#unpin-fab');
  await settle();
  assert.equal(f.doc.querySelector('[data-topic-votes="node-1"] .topic-total').textContent, '1');
  click(f, '#unpin-fab');
  await settle();
  assert.equal(f.doc.querySelector('[data-topic-votes="node-1"] .topic-total'), null);
  assert.equal(f.doc.querySelector('#unpin-fab').hidden, true);
  // ③ lists the topics that have votes.
  click(f, '[data-tab="2"]');
  assert.deepEqual(
    [...f.doc.querySelectorAll('[data-card]')].map((n) => n.dataset.card),
    ['node-b'],
  );
  assert.doesNotMatch(f.doc.querySelector('#step-content').textContent, /あなたの投票/);
  assert.equal(f.doc.querySelector('#step-content [data-vote]'), null);
});

test('DOM: 「色」で選んだトピックの背景色を5色から選べ、「なし」で戻せる。文字色は変えない', async (t) => {
  const f = await setup(t);
  // Nothing selected: the palette stays closed.
  click(f, '#color-fab');
  await settle();
  assert.equal(f.doc.querySelector('#color-pop').hidden, true);
  click(f, '[data-node="node-1"]');
  click(f, '#color-fab');
  await settle();
  assert.equal(f.doc.querySelector('#color-pop').hidden, false);
  assert.deepEqual(
    [...f.doc.querySelectorAll('#color-pop [data-tone]')].map((b) => b.dataset.tone),
    ['0', '1', '2', '3', '4', '5'],
  );
  click(f, '#color-pop [data-tone="3"]');
  await settle();
  const sent = f.calls.filter((c) => c.body?.action === 'node').at(-1).body.payload;
  assert.equal(sent.id, 'node-1');
  assert.equal(sent.group, 3);
  assert.equal(sent.text, '地域のつながり');
  assert.ok(f.doc.querySelector('[data-node="node-1"]').classList.contains('tone-3'));
  // Still selected, so another colour (or none) is one more press away.
  assert.ok(f.doc.querySelector('[data-node="node-1"]').classList.contains('selected'));
  click(f, '#color-fab');
  await settle();
  click(f, '#color-pop [data-tone="0"]');
  await settle();
  assert.equal(f.doc.querySelector('[data-node="node-1"]').className.includes('tone-'), false);
  // The same five colours are in the topic menu (right click / long press).
  f.doc.querySelector('[data-node="node-1"]').dispatchEvent(
    new f.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
  );
  assert.equal(f.doc.querySelectorAll('#modal [data-topic-color]').length, 6);
  assert.ok(f.doc.querySelector('#modal #vote-topic'));
});

test('DOM: ③は5枠のデッキの下に、②で票が入ったカードだけを得票の多い順に並べる', async (t) => {
  const f = await setup(t);
  f.team.nodes.push(
    { id: 'node-b', text: 'B', parent: 'theme', group: 1 },
    { id: 'node-c', text: 'C', parent: 'theme', group: 2 },
  );
  f.ws.votes.cards = {
    'other@example.test': { 'node-1': 2, 'node-b': 5 },
    'admin@example.test': { 'node-1': 1 },
  };
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="2"]');
  assert.deepEqual(
    [...f.doc.querySelectorAll('[data-card]')].map((n) => n.dataset.card),
    ['node-b', 'node-1'],
  );
  const panels = f.doc.querySelector('.deck-workspace').children;
  assert.ok(panels[0].classList.contains('casino-deck'));
  assert.ok(panels[1].classList.contains('narrowed-cards'));
  assert.match(panels[1].querySelector('h3').textContent, /絞込み済みカード/);
  assert.equal(f.doc.querySelectorAll('[data-slot]').length, 5);
  // v0.39: the outline, the press release and the paper prototype are on this step too:
  // アイデアデッキ (always shown), then three sections that fold: ▼ → ▶.
  assert.match(f.doc.querySelector('.casino-deck h3').textContent, /アイデアデッキ/);
  assert.equal(f.doc.querySelector('.casino-deck [data-fold-toggle]'), null);
  assert.deepEqual(
    [...f.doc.querySelectorAll('[data-fold]')].map((s) => s.querySelector('h3').textContent.replace(/\s*\d+$/, '')),
    ['絞込み済みカード', 'アイデアの概要', 'アイデアの評価'],
  );
  assert.ok(f.doc.querySelector('#discussion-form #headline'));
  // アイデアの評価 has the AI's evaluation only (no field to type in).
  assert.ok(f.doc.querySelector('#discussion-form [data-fold="evaluation"] [data-ai="evaluate"]'));
  assert.equal(f.doc.querySelector('#evaluation'), null);
  const overview = f.doc.querySelector('[data-fold="overview"]');
  assert.deepEqual(
    [...overview.querySelectorAll('.fold-actions button')].map((b) => b.textContent.replace('✧ ', '')),
    ['自動生成', '模擬プレスの作成', 'ペーパープロト作成'],
  );
  assert.equal(overview.querySelector('.fold-mark').textContent, '▼');
  assert.equal(overview.querySelector('.fold-body').hidden, false);
  // Folding keeps what is being typed (the section is hidden, not redrawn).
  const headline = f.doc.querySelector('#headline');
  headline.value = '入力中の見出し';
  headline.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  click(f, '[data-fold-toggle="overview"]');
  assert.equal(overview.querySelector('.fold-mark').textContent, '▶');
  assert.equal(overview.querySelector('.fold-body').hidden, true);
  assert.equal(overview.querySelector('[data-fold-toggle]').getAttribute('aria-expanded'), 'false');
  assert.equal(f.doc.querySelector('#headline'), headline);
  assert.equal(headline.value, '入力中の見出し');
  // It stays folded when the step is opened again, and unfolds with one more press.
  click(f, '[data-tab="1"]');
  click(f, '[data-tab="2"]');
  assert.equal(f.doc.querySelector('[data-fold="overview"] .fold-body').hidden, true);
  assert.equal(f.doc.querySelector('[data-fold="cards"] .fold-body').hidden, false);
  click(f, '[data-fold-toggle="overview"]');
  assert.equal(f.doc.querySelector('[data-fold="overview"] .fold-body').hidden, false);
  assert.equal(f.doc.querySelector('#headline').value, '入力中の見出し');
  assert.equal(f.doc.querySelector('#step-content [data-vote]'), null);
});

test('DOM: 上下ボタン・ドラッグの挿入線で兄弟の順番を変え、Alt上下は何もしない', async (t) => {
  const f = await setup(t);
  f.team.nodes.push({ id: 'node-b', text: 'B', parent: 'theme', group: 1 });
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-node="node-1"]');
  click(f, '#move-topic-down');
  await settle();
  assert.equal(
    f.calls.filter((c) => c.body?.action === 'reorderTopic').at(-1).body.payload.position,
    'after',
  );
  assert.deepEqual(
    f.team.nodes.map((n) => n.id),
    ['node-b', 'node-1'],
  );
  f.doc
    .querySelector('[data-node="node-1"]')
    .dispatchEvent(
      new f.window.KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }),
    );
  await settle();
  assert.deepEqual(
    f.team.nodes.map((n) => n.id),
    ['node-b', 'node-1'],
  );
  const source = f.doc.querySelector('[data-node="node-b"]'),
    target = f.doc.querySelector('[data-node="node-1"]');
  target.getBoundingClientRect = () => ({
    top: 100,
    height: 30,
    left: 100,
    right: 250,
    width: 150,
    bottom: 130,
  });
  const transfer = { setData() {}, getData: () => 'node-b' };
  const event = (type) => {
    const e = new f.window.MouseEvent(type, { bubbles: true, cancelable: true, clientY: 101 });
    Object.defineProperty(e, 'dataTransfer', { value: transfer });
    return e;
  };
  source.dispatchEvent(event('dragstart'));
  target.dispatchEvent(event('dragover'));
  assert.ok(target.classList.contains('map-drop-before'));
  target.dispatchEvent(event('drop'));
  await settle();
  assert.deepEqual(
    f.team.nodes.map((n) => n.id),
    ['node-b', 'node-1'],
  );
});

test('DOM: Deleteとメニュー削除は確認なしで子孫を消し、Ctrl+Zとボタンで枝を戻せる', async (t) => {
  const f = await setup(t);
  f.team.nodes.push(
    { id: 'child', text: '子の気づき', parent: 'node-1', group: 1 },
    { id: 'grandchild', text: '孫の気づき', parent: 'child', group: 2 },
  );
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-node="node-1"]');
  f.doc
    .querySelector('[data-node="node-1"]')
    .dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
  await settle();
  assert.equal(f.doc.querySelector('#confirm-delete-node'), null);
  assert.equal(f.doc.querySelector('#modal').open, false);
  assert.equal(f.team.nodes.length, 0);
  const undo = new f.window.KeyboardEvent('keydown', {
    key: 'z',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  f.doc.querySelector('.map-root').dispatchEvent(undo);
  await settle();
  assert.equal(undo.defaultPrevented, true);
  assert.equal(f.team.nodes.length, 3);
  assert.equal(f.team.nodes[2].parent, 'child');
  click(f, '[data-node="node-1"]');
  click(f, '#topic-actions');
  click(f, '#delete-node');
  await settle();
  assert.equal(f.team.nodes.length, 0);
  assert.equal(f.doc.querySelector('#modal').open, false);
  click(f, '#undo-map');
  await settle();
  assert.equal(f.team.nodes.length, 3);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 文字入力中のCtrl+Zと閲覧者のCtrl+Zはマップ取消APIへ送らない', async (t) => {
  const f = await setup(t);
  click(f, '#new-topic');
  const input = f.doc.querySelector('#topic-editor');
  const undo = new f.window.KeyboardEvent('keydown', {
    key: 'z',
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  input.dispatchEvent(undo);
  await settle();
  assert.equal(undo.defaultPrevented, false);
  assert.equal(
    f.calls.some((c) => c.body?.action === 'undoMap'),
    false,
  );
  const viewer = await setup(t, '閲覧者');
  assert.equal(viewer.doc.querySelector('#undo-map').disabled, true);
  viewer.doc
    .querySelector('.map-root')
    .dispatchEvent(
      new viewer.window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }),
    );
  await settle();
  assert.equal(
    viewer.calls.some((c) => c.body?.action === 'undoMap'),
    false,
  );
});

test('DOM: MindManagerの8項目をCtrl+V相当で階層追加し、折り畳んだ枝もTAB形式でコピー', async (t) => {
  const f = await setup(t);
  click(f, '[data-node="node-1"]');
  const text = readFileSync(
    new URL('../test-support/mindmanager-copy.txt', import.meta.url),
    'utf8',
  );
  const paste = new f.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => text } });
  f.doc.querySelector('[data-node="node-1"]').dispatchEvent(paste);
  await settle();
  assert.equal(paste.defaultPrevented, true);
  assert.equal(f.team.nodes.length, 9);
  assert.equal(
    f.calls.filter((c) => c.path.endsWith('/action') && c.body.action === 'pasteOutline').length,
    1,
  );
  assert.equal(f.team.nodes[1].parent, 'node-1');
  click(f, '#collapse-all');
  await settle();
  let copied;
  const copy = new f.window.Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(copy, 'clipboardData', {
    value: {
      setData: (type, value) => {
        assert.equal(type, 'text/plain');
        copied = value;
      },
    },
  });
  f.doc.querySelector('.map-root').dispatchEvent(copy);
  assert.equal(copy.defaultPrevented, true);
  assert.deepEqual(parseOutline(copied), parseOutline(text));
  assert.ok(copied.includes('\r\n\t'));
});

test('DOM: 貼付けダイアログで階層を選べ、文字入力中・閲覧者にはマップ貼付けを割り込ませない', async (t) => {
  const f = await setup(t);
  click(f, '#paste-outline');
  f.doc.querySelector('#paste-outline-text').value = '親\n\t子';
  f.doc.querySelector('#paste-outline-position').value = 'sibling';
  f.doc
    .querySelector('#paste-outline-form')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  assert.equal(
    f.calls.find((c) => c.body?.action === 'pasteOutline').body.payload.placement,
    'sibling',
  );
  click(f, '#new-topic');
  const paste = new f.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => '入力の中の文章' } });
  f.doc.querySelector('#topic-editor').dispatchEvent(paste);
  assert.equal(paste.defaultPrevented, false);
  const viewer = await setup(t, '閲覧者');
  assert.equal(viewer.doc.querySelector('#paste-outline').disabled, true);
  const denied = new viewer.window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(denied, 'clipboardData', { value: { getData: () => '追加しない' } });
  viewer.doc.querySelector('.map-root').dispatchEvent(denied);
  await settle();
  assert.equal(
    viewer.calls.some((c) => c.body?.action === 'pasteOutline'),
    false,
  );
});

for (const confirm of ['Enter', 'Insert', 'blur', 'Escape']) {
  test(`DOM: 空トピックを${confirm}で取り消した後も選択・直接編集・追加が続けられる`, async (t) => {
    const f = await setup(t);
    const count = f.team.nodes.length;
    click(f, '#new-topic');
    const input = f.doc.querySelector('#topic-editor');
    input.value = '   ';
    input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
    if (confirm === 'blur') input.dispatchEvent(new f.window.FocusEvent('blur'));
    else
      input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: confirm, bubbles: true }));
    await settle();
    assert.equal(f.doc.querySelector('#topic-editor'), null);
    assert.equal(f.calls.filter((c) => c.path.endsWith('/action')).length, 0);
    assert.equal(f.team.nodes.length, count);
    click(f, '[data-node="node-1"]');
    assert.equal(f.doc.querySelector('[data-node="node-1"]').classList.contains('selected'), true);
    f.doc
      .querySelector('[data-node="node-1"]')
      .dispatchEvent(new f.window.MouseEvent('dblclick', { bubbles: true }));
    assert.equal(f.doc.querySelector('#topic-editor').value, '地域のつながり');
    f.doc
      .querySelector('#topic-editor')
      .dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    click(f, '#new-topic');
    assert.ok(f.doc.querySelector('#topic-editor'));
    assert.deepEqual(
      f.errors.map((e) => e.message),
      [],
    );
  });
}

test('DOM: ビルド日時をログイン・認証入力・メインに同じ固定値で表示し、上端タブと収納メニューを保つ', async (t) => {
  const f = await setup(t, '管理者', undefined, { landing: true });
  const label = f.doc.querySelector('.build-info').textContent;
  assert.match(label, /ビルド \d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}/);
  assert.doesNotMatch(label, /v\d/);
  click(f, '[data-open-workshop]');
  await settle();
  assert.equal(f.doc.querySelector('.workspace-identity .build-info').textContent, label);
  assert.equal(f.doc.querySelectorAll('.topbar [data-tab]').length, 4);
  assert.equal(f.doc.querySelector('.main .content-status'), null);
  assert.equal(f.doc.querySelector('#register-key'), null);
  assert.equal(f.doc.querySelector('#logout'), null);
  assert.equal(f.doc.querySelector('#account'), null);
  // v0.39: the settings button is three sliders, drawn at a fixed square size.
  assert.ok(f.doc.querySelector('#settings svg.settings-icon'));
  assert.equal(f.doc.querySelector('#settings svg').getAttribute('width'), '22');
  assert.equal(f.doc.querySelectorAll('#settings svg circle').length, 3);
  click(f, '#toggle-sidebar');
  await settle();
  assert.equal(f.doc.querySelector('.shell').classList.contains('sidebar-collapsed'), true);
  assert.equal(f.doc.querySelector('#toggle-sidebar').getAttribute('aria-expanded'), 'false');
  click(f, '[data-tab="1"]');
  assert.equal(f.doc.querySelector('.shell').classList.contains('sidebar-collapsed'), true);
  click(f, '#toggle-sidebar');
  await settle();
  assert.equal(f.doc.querySelector('.shell').classList.contains('sidebar-collapsed'), false);
  const auth = await setup(t, '管理者', { demo: false, auth: { emailOtpReady: true } });
  assert.equal(auth.doc.querySelector('.login-form .build-info').textContent, label);
});
test('DOM: 4タブ・管理者設定・マップから付箋・デッキ・議論フォームが描画される', async (t) => {
  const f = await setup(t);
  assert.equal(f.doc.querySelectorAll('[data-tab]').length, 4);
  assert.match(f.doc.querySelector('.map-root').textContent, /画面テスト/);
  assert.ok(f.doc.querySelector('#settings'));
  click(f, '#new-topic');
  const topic = f.doc.querySelector('#topic-editor');
  topic.value = '新しい気づき';
  topic.dispatchEvent(new f.window.Event('input'));
  topic.dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  assert.equal(f.doc.querySelectorAll('[data-node]').length, 2);
  f.ws.votes.cards['admin@example.test'] = Object.fromEntries(f.team.nodes.map((n) => [n.id, 1]));
  f.ws.revision++;
  await f.state.poll();
  // ③: the deck, the voted cards, the outline (Who / What / How in one row) and the buttons
  // that make the press release and the paper prototype.
  click(f, '[data-tab="2"]');
  assert.equal(f.doc.querySelectorAll('[data-card]').length, 2);
  assert.equal(f.doc.querySelectorAll('[data-slot]').length, 5);
  assert.ok(f.doc.querySelector('#discussion-form'));
  assert.equal(f.doc.querySelector('#record-discussion'), null);
  assert.equal(f.doc.querySelector('#transcript'), null);
  assert.deepEqual(
    [...f.doc.querySelectorAll('.outline-row')[0].querySelectorAll('input')].map((i) => i.id),
    ['who', 'what', 'how'],
  );
  assert.equal(f.doc.querySelectorAll('.outline-row .feature-line').length, 3);
  assert.match(f.doc.querySelector('[data-ai="pressRelease"]').textContent, /模擬プレスの作成/);
  // ③ has no save or preview button; it saves by itself. 「自動生成」「模擬プレスの作成」
  // 「ペーパープロト作成」 stand side by side beside 「アイデアの概要」.
  assert.match(f.doc.querySelector('.fold-actions [data-ai="image"]').textContent, /ペーパープロト作成/);
  assert.equal(f.doc.querySelector('#preview-summary'), null);
  assert.doesNotMatch(f.doc.querySelector('#discussion-form').textContent, /記録を保存/);
  assert.match(f.doc.querySelector('[data-ai="summarize"]').textContent, /自動生成/);
  assert.doesNotMatch(f.doc.querySelector('#step-content').textContent, /たたき台|アイデアの輪郭/);
  assert.ok(f.doc.querySelector('#press-panel #pressRelease'));
  // The generated text is laid out as a newspaper page: the title in the masthead with a box
  // for date and team, the lead across the page, then articles with a label and a heading.
  f.team.discussion.pressRelease = [
    '【タイトル】駅前から始まる新しい日常',
    '【リード見出し】夜の街を、AIと住民で見守る',
    '【リード】人手が足りない夜間の見守りを、AIカメラと住民アプリで支える構想だ。',
    '【記事】課題の背景｜担い手が足りない',
    '夜間の巡回は人手に頼ってきた。',
    '高齢化で続けにくくなっている。',
    '【記事】提供する価値｜気づきを自動で届ける',
    '異常を検知して担当者へ知らせる。',
    '【ポイント】３つの特長',
    '・夜も休日も見守る',
    '・判断を学ぶ',
  ].join('\n');
  f.ws.revision++;
  await f.state.poll();
  const paper = f.doc.querySelector('.press-paper.np');
  assert.equal(paper.querySelector('.np-mast .np-title').textContent, '駅前から始まる新しい日常');
  const mast = [...paper.querySelectorAll('.np-box > *')].map((x) => x.textContent);
  assert.equal(mast[0], '模擬プレスリリース');
  assert.match(mast[1], /^\d{4}年\d{1,2}月\d{1,2}日/);
  assert.deepEqual(mast.slice(2), ['A班', 'デッキ＃1']);
  assert.equal(paper.querySelector('.np-lead h3').textContent, '夜の街を、AIと住民で見守る');
  assert.match(paper.querySelector('.np-lead p').textContent, /^人手が足りない夜間の見守り/);
  const articles = [...paper.querySelectorAll('.np-cols .np-article')];
  assert.deepEqual(
    articles.map((a) => [a.querySelector('.np-kicker').textContent, a.querySelector('h4').textContent, a.querySelectorAll('p').length]),
    [
      ['課題の背景', '担い手が足りない', 2],
      ['提供する価値', '気づきを自動で届ける', 1],
    ],
  );
  assert.equal(paper.querySelector('.np-points h4').textContent, '３つの特長');
  assert.deepEqual(
    [...paper.querySelectorAll('.np-points li')].map((x) => x.textContent),
    ['夜も休日も見守る', '判断を学ぶ'],
  );
  assert.doesNotMatch(paper.textContent, /【|｜|・夜も/);
  // A release written before this form (a title, then 【…】 sections) is still readable.
  f.team.discussion.pressRelease = '##【タイトル】\n古い形式の見出し\n\n##【本文】\n最初の段落です。\n【課題の背景】\n人手が足りません。';
  f.ws.revision++;
  await f.state.poll();
  assert.equal(f.doc.querySelector('.np-title').textContent, '古い形式の見出し');
  assert.equal(f.doc.querySelector('.np-lead p').textContent, '最初の段落です。');
  assert.equal(f.doc.querySelector('.np-article h4').textContent, '課題の背景');
  assert.equal(f.doc.querySelector('.np-article p').textContent, '人手が足りません。');
  assert.doesNotMatch(f.doc.querySelector('.press-paper').textContent, /##|本文】/);
  // Leaving a field saves it, without redrawing the form.
  const what = f.doc.querySelector('#what');
  what.value = '地域の交流';
  what.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  what.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  await settle();
  const saved = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
  assert.equal(saved.body.action, 'discussion');
  assert.equal(saved.body.payload.what, '地域の交流');
  assert.equal(saved.body.payload.snapshot, undefined);
  assert.equal(f.doc.querySelector('#what'), what);
  // Correcting the text and closing 「原稿を修正する」 updates the article.
  const details = f.doc.querySelector('.press-edit'),
    draft = f.doc.querySelector('#pressRelease');
  details.open = true;
  details.dispatchEvent(new f.window.Event('toggle'));
  draft.value = '【タイトル】直した見出し\n本文を直しました。';
  draft.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  details.open = false;
  details.dispatchEvent(new f.window.Event('toggle'));
  await settle();
  assert.equal(f.doc.querySelector('.press-paper h2').textContent, '直した見出し');
  assert.equal(f.doc.querySelector('.np-lead p').textContent, '本文を直しました。');
  assert.equal(f.doc.querySelector('.press-edit').open, false);
  // ④: compare the paper prototypes and vote. No timer, no number of votes left.
  click(f, '[data-tab="3"]');
  assert.match(f.doc.querySelector('#step-content').textContent, /チームのアイディア/);
  assert.equal(f.doc.querySelector('[data-ai="image"]'), null);
  assert.doesNotMatch(f.doc.querySelector('#step-content').textContent, /VOTING TIME|残り|締切/);
  assert.equal(f.doc.querySelector('[data-timer]'), null);
  // ①: the voice log.
  click(f, '[data-tab="0"]');
  assert.ok(f.doc.querySelector('#talk-form #record-discussion'));
  assert.ok(f.doc.querySelector('#talk-form #transcript'));
  // v0.39: no グラレコ buttons, no グラフィックレコーディング area, no 「画像を保存」 here.
  assert.equal(f.doc.querySelector('#step-content [data-kind="graphic"]'), null);
  assert.equal(f.doc.querySelector('.graphic-panel'), null);
  assert.doesNotMatch(f.doc.querySelector('#step-content').textContent, /グラレコを作成|グラレコを見る|画像を保存/);
  // Sidebar: the theme on top; no workshop list box, status or version.
  // Sidebar: icon tools right under the brand, then the workshop's title (not its memo).
  assert.equal(f.doc.querySelector('.sidebar > :first-child').className, 'sidebar-tools');
  assert.deepEqual(
    [...f.doc.querySelectorAll('.sidebar-tools button')].map((b) => [b.id, b.textContent.trim()]),
    [
      ['to-list', ''],
      ['toggle-sidebar', ''],
    ],
  );
  assert.equal(f.doc.querySelector('.workspace-tag').textContent, '画面テスト');
  // No save buttons: ① saves what was typed as soon as the field is left.
  assert.equal(f.doc.querySelector('#save-log'), null);
  assert.equal(f.doc.querySelector('#talk-form button.primary'), null);
  // The record is typed in the field shown in it (the whole record is kept in #transcript).
  assert.equal(f.doc.querySelector('#transcript').hidden, true);
  const box = f.doc.querySelector('#record [data-record-text]');
  assert.match(box.placeholder, /録音開始/);
  box.value = '手で書いた記録';
  box.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  assert.equal(f.doc.querySelector('#transcript').value, '手で書いた記録');
  box.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  await settle();
  const logged = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
  assert.equal(logged.body.payload.transcript, '手で書いた記録');
  assert.equal(f.team.discussion.transcript, '手で書いた記録');
  // ②: only fold / unfold / zoom show in the bar (no グラレコ buttons, no voting bar).
  click(f, '[data-tab="1"]');
  assert.deepEqual(
    [...f.doc.querySelectorAll('.board-actions > button, .board-actions > span:not([hidden])')].map(
      (b) => b.id,
    ),
    ['collapse-all', 'expand-all', 'zoom-out', 'zoom-label', 'fit-map', 'zoom-in'],
  );
  assert.equal(f.doc.querySelector('#new-topic').closest('[hidden]').className, 'map-tools-off');
  assert.equal(f.doc.querySelector('.map-panel .vote-bar'), null);
  assert.equal(f.doc.querySelector('.map-panel [data-kind="graphic"]'), null);
  click(f, '[data-tab="0"]');
  assert.equal(f.doc.querySelector('#workshop-select'), null);
  assert.equal(f.doc.querySelector('.sidebar-meta'), null);
  assert.doesNotMatch(f.doc.querySelector('.sidebar').textContent, /v\d+\.\d+/);
  assert.doesNotMatch(f.doc.querySelector('.workspace-identity').textContent, /v\d+\.\d+/);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});
test('DOM: 閲覧者に設定歯車を表示せず、編集や音声認識も無効', async (t) => {
  const f = await setup(t, '閲覧者');
  assert.equal(f.doc.querySelector('#settings'), null);
  assert.equal(f.doc.querySelector('#node-text'), null);
  assert.equal(f.doc.querySelector('#new-topic').disabled, true);
  assert.ok(f.doc.querySelector('#map-record').disabled);
  assert.match(f.doc.querySelector('.notice').textContent, /閲覧モード/);
  assert.equal(f.calls.filter((c) => c.path.includes('/ai')).length, 0);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});
test('DOM: 設定画面は1つの保存ボタンを上下に持ち、不要な欄を出さない', async (t) => {
  const f = await setup(t);
  click(f, '#settings');
  await settle();
  for (const selector of [
    '#save-settings-top',
    '#save-settings-bottom',
    '#text-scale',
    '#ai-character',
    // v0.39: who may open the workshop, and the export to Notion beside 「保存」.
    '#access-settings',
    '#export-notion',
    '#facilitator-prompt',
    '#ai-press-prompt',
    '#ai-prompt',
    '#ai-graphic-prompt',
    // Not connected here, so the way to connect is shown.
    '#genspark-browser-login',
  ])
    assert.ok(f.doc.querySelector(selector), selector);
  // 「エクスポート」 is at the bottom only, left of 「保存」; without Notion it cannot be pressed.
  assert.deepEqual(
    [...f.doc.querySelectorAll('.settings-savebar')].map((bar) =>
      [...bar.querySelectorAll('button')].map((b) => b.textContent.trim()),
    ),
    [['保存'], ['エクスポート', '保存']],
  );
  assert.equal(f.doc.querySelector('#export-notion').disabled, true);
  // The creator is the administrator; nobody changes their own role.
  assert.deepEqual(
    [...f.doc.querySelectorAll('#access-settings .access-row')].map((row) => [
      row.querySelector('.access-email').textContent,
      row.querySelector('select').value,
      row.querySelector('select').disabled,
    ]),
    [['admin@example.test（自分）', '管理者', true]],
  );
  for (const selector of [
    // v0.39: votes have no limit and no time; teams are managed in the sidebar.
    '#budget-cards',
    '#budget-ideas',
    '#vote-minutes',
    '#add-team',
    '#team-name',
    '#member-form',
    '#join-url-form',
    '#join-page',
    '#ai-model',
    '#ai-image-model',
    '#genspark-api-key',
    '#genspark-diagnose',
    '#facilitator-md',
  ])
    assert.equal(f.doc.querySelector(selector), null, selector);
  assert.ok(f.doc.querySelector('#notion-sync').disabled);
  assert.ok(!f.doc.querySelector('#facilitator-prompt').value.includes('facilitator-config'));
  assert.equal(f.doc.querySelector('#ai-prompt').value, '');
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 体験モードはメール認証フォームを隠し、参加ボタンを案内する', async (t) => {
  const f = await setup(t, '管理者', { demo: true, auth: { emailOtpReady: false } });
  assert.equal(f.doc.querySelector('#login-form').hidden, true);
  assert.equal(f.doc.querySelector('#passkey-login'), null);
  assert.equal(f.doc.querySelector('#password'), null);
  assert.ok(f.doc.querySelector('.opening .opening-card'));
  assert.equal(f.doc.querySelectorAll('[data-demo]').length, 3);
  assert.match(f.doc.querySelector('.login-foot').textContent, /OTPメールは送信されません/);
});

test('DOM: 通常モードでもメール送信が未設定なら理由を表示して無効化する', async (t) => {
  const f = await setup(t, '管理者', { demo: false, auth: { emailOtpReady: false } });
  assert.equal(f.doc.querySelector('#login-submit').disabled, true);
  assert.match(f.doc.querySelector('#login-error').textContent, /送信設定がありません/);
});

test('DOM: Notion未接続と同期失敗を明示し、同期後は空一覧と管理者権限を自動更新', async (t) => {
  const f = await setup(t, '閲覧者', undefined, { available: false });
  assert.match(f.doc.querySelector('.workshop-list .empty').textContent, /Notion連携が未設定/);
  assert.equal(f.doc.querySelector('#settings'), null);
  f.state.notion = { enabled: true, state: 'error' };
  await f.state.poll();
  assert.match(f.doc.querySelector('.workshop-list .empty').textContent, /Notionの接続を確認/);
  f.state.notion = { enabled: true, state: 'ready' };
  f.state.admin = true;
  f.state.available = true;
  await f.state.poll();
  // The list fills in by itself; the admin can now create and open workshops.
  assert.ok(f.doc.querySelector('#new-workshop'));
  click(f, '[data-open-workshop]');
  await settle();
  assert.ok(f.doc.querySelector('#settings'));
  click(f, '[data-tab="1"]');
  assert.ok(f.doc.querySelector('.map-root'));
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 保存済みセッションはログインを省いてワークショップ一覧を表示し、選ぶと開き、一覧へ戻れる', async (t) => {
  const f = await setup(t, '管理者', undefined, { landing: true });
  assert.equal(f.doc.querySelector('#login-form'), null);
  assert.ok(f.calls.some((c) => c.path === '/api/me'));
  assert.ok(f.doc.querySelector('.opening .workshop-list'));
  assert.match(f.doc.querySelector('.workshop-list').textContent, /新しいワークショップを始める/);
  assert.match(f.doc.querySelector('.workshop-list').textContent, /ワークショップを再開する/);
  assert.ok(f.doc.querySelector('#new-workshop'));
  assert.equal(f.doc.querySelectorAll('[data-open-workshop]').length, 1);
  // Each card shows the workshop's picture; if there is none, the placeholder stays.
  const thumb = f.doc.querySelector('[data-open-workshop] img[data-thumb]');
  assert.ok(thumb.getAttribute('src').startsWith('/api/workshops/') && thumb.getAttribute('src').includes('/thumb?t='));
  thumb.dispatchEvent(new f.window.Event('error'));
  assert.equal(f.doc.querySelector('[data-open-workshop] img'), null);
  assert.equal(f.doc.querySelectorAll('[data-open-workshop] .workshop-thumb i').length, 5);
  assert.match(f.doc.querySelector('[data-open-workshop]').textContent, /画面テスト/);
  assert.equal(f.doc.querySelectorAll('[data-tab]').length, 0);
  click(f, '[data-open-workshop]');
  await settle();
  assert.equal(f.doc.querySelectorAll('[data-tab]').length, 4);
  // A workshop opens on ①, the voice log.
  assert.ok(f.doc.querySelector('#talk-form'));
  click(f, '#to-list');
  await settle();
  assert.ok(f.doc.querySelector('.workshop-list'));
  // Staying on the list: the regular refresh must not open a workshop by itself.
  await f.state.poll();
  assert.ok(f.doc.querySelector('.workshop-list'));
  // Without a saved login: the card with email and one-time code only.
  const guest = await setup(t, '管理者', { demo: false, auth: { emailOtpReady: true } });
  assert.ok(guest.doc.querySelector('.opening #login-form #email'));
  assert.ok(guest.doc.querySelector('#otp-field'));
  assert.equal(guest.doc.querySelector('#password'), null);
  assert.equal(guest.doc.querySelector('#passkey-login'), null);
});

test('DOM: 班の割当はなく、どの班でも編集・AIチャットができる', async (t) => {
  const f = await setup(t),
    buttons = f.doc.querySelectorAll('[data-team]');
  buttons[1].click();
  await settle();
  assert.match(f.doc.querySelector('#step-content').textContent, /他チームの気づき/);
  assert.equal(f.doc.querySelector('#node-text'), null);
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  assert.equal(f.doc.querySelector('#next-advice').disabled, false);
  assert.equal(f.doc.querySelector('.team-readonly'), null);
  assert.doesNotMatch(f.doc.querySelector('.team-switch').textContent, /閲覧|参加中/);
  assert.equal(f.doc.querySelector('.page-top'), null);
  assert.equal(f.doc.querySelector('#node-parent'), null);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: ダブルクリックで直接編集、Enterで同階層、Insertで子、折り畳みで件数表示', async (t) => {
  const f = await setup(t);
  let button = f.doc.querySelector('[data-node]');
  button.click();
  button.dispatchEvent(new f.window.MouseEvent('dblclick', { bubbles: true }));
  let editor = f.doc.querySelector('#topic-editor');
  assert.ok(editor);
  editor.value = '変更した気づき';
  editor.dispatchEvent(new f.window.Event('input'));
  editor.dispatchEvent(
    new f.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
  );
  await settle();
  assert.ok(f.doc.querySelector('#topic-editor'));
  editor = f.doc.querySelector('#topic-editor');
  editor.value = '同じ階層';
  editor.dispatchEvent(new f.window.Event('input'));
  editor.dispatchEvent(
    new f.window.KeyboardEvent('keydown', { key: 'Insert', bubbles: true, cancelable: true }),
  );
  await settle();
  editor = f.doc.querySelector('#topic-editor');
  editor.value = '子の項目';
  editor.dispatchEvent(new f.window.Event('input'));
  editor.dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  const operations = f.calls.filter((c) => c.path.endsWith('/action'));
  assert.equal(operations[0].body.action, 'node');
  assert.equal(operations[1].body.payload.placement, 'sibling');
  assert.equal(operations[2].body.payload.placement, 'child');
  const toggle = f.doc.querySelector('[data-collapse]:not([data-collapse="theme"])');
  assert.ok(toggle);
  toggle.click();
  assert.match(toggle.textContent, /−/);
  assert.ok(
    f.doc.querySelector('[data-collapse]:not([data-collapse="theme"])').textContent.includes('1'),
  );
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 未接続マイクは録音許可やAI送信を行わず、入力中の文字を保持する', async (t) => {
  const f = await setup(t);
  click(f, '#new-topic');
  const input = f.doc.querySelector('#topic-editor');
  input.value = '途中のメモ';
  input.dispatchEvent(new f.window.Event('input'));
  click(f, '#map-record');
  await settle();
  assert.equal(f.doc.querySelector('#topic-editor').value, '途中のメモ');
  assert.match(f.doc.querySelector('#toast').textContent, /未設定/);
  assert.equal(
    f.calls.some((c) => c.path.endsWith('/ai')),
    false,
  );
});

test('DOM: ドラッグで接続し、折り畳みはデータを書き換えず展開できる', async (t) => {
  const f = await setup(t),
    node = f.doc.querySelector('[data-node]'),
    root = f.doc.querySelector('.map-root');
  const values = new Map(),
    transfer = { setData: (k, v) => values.set(k, v), getData: (k) => values.get(k) };
  const dispatch = (target, type) => {
    const e = new f.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'dataTransfer', { value: transfer });
    target.dispatchEvent(e);
  };
  dispatch(node, 'dragstart');
  dispatch(root, 'dragover');
  dispatch(root, 'drop');
  await settle();
  assert.equal(f.team.nodes[0].parent, 'theme');
  assert.ok(f.doc.querySelector('#map-links path'));
  const before = f.calls.filter((c) => c.path.endsWith('/action')).length;
  click(f, '[data-collapse="theme"]');
  assert.equal(f.doc.querySelectorAll('[data-node]').length, 0);
  assert.equal(f.doc.querySelector('[data-collapse="theme"]').textContent, '1');
  click(f, '[data-collapse="theme"]');
  assert.equal(f.doc.querySelectorAll('[data-node]').length, 1);
  assert.equal(f.calls.filter((c) => c.path.endsWith('/action')).length, before);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 全体表示は折り畳みを展開し、縦横を収める縮尺を計算。編集パネル・単独枠は存在しない', async (t) => {
  const f = await setup(t);
  assert.equal(f.doc.querySelector('#node-form'), null);
  assert.equal(f.doc.querySelector('.loose-area'), null);
  assert.equal(f.doc.querySelector('.map-actions'), null);
  const proto = f.window.HTMLElement.prototype;
  Object.defineProperty(proto, 'offsetWidth', {
    configurable: true,
    get() {
      return this.id === 'mindmap' ? 1800 : 0;
    },
  });
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get() {
      return this.id === 'mindmap' ? 900 : 0;
    },
  });
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get() {
      return this.classList.contains('map-scroll') ? 924 : 0;
    },
  });
  Object.defineProperty(proto, 'clientHeight', {
    configurable: true,
    get() {
      return this.classList.contains('map-scroll') ? 474 : 0;
    },
  });
  click(f, '#collapse-all');
  assert.equal(f.doc.querySelectorAll('[data-node]').length, 0);
  const before = f.calls.filter((c) => c.path.endsWith('/action')).length;
  click(f, '#fit-map');
  await settle();
  assert.equal(f.doc.querySelectorAll('[data-node]').length, 1);
  assert.equal(f.doc.querySelector('#zoom-label').textContent, '50%');
  assert.equal(f.doc.querySelector('#mindmap').style.transform, 'scale(0.5)');
  assert.equal(f.calls.filter((c) => c.path.endsWith('/action')).length, before);
  assert.ok(f.doc.querySelector('#next-advice.chat-toggle'));
  for (const [tab, tone] of [['0', 'w'], ['1', '0'], ['2', '1'], ['3', '3']]) {
    click(f, `[data-tab="${tab}"]`);
    assert.ok(f.doc.querySelector(`.tabbar.tab-tone-${tone}`));
    assert.equal(f.doc.querySelector('.main').dataset.step, tone);
  }
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 得票カードをデッキへドロップし、カードを別スロットへ移動・除去。閲覧時は変更不可', async (t) => {
  const f = await setup(t);
  f.team.nodes.push({ id: 'node-b', text: '別の気づき', group: 1, parent: null });
  f.ws.votes.cards['admin@example.test'] = { 'node-1': 1, 'node-b': 1 };
  click(f, '[data-tab="2"]');
  const drop = async (id, index) => {
    const target = f.doc.querySelector(`[data-slot="${index}"]`),
      e = new f.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'dataTransfer', { value: { getData: () => id } });
    target.dispatchEvent(e);
    await settle();
  };
  await drop('node-1', 0);
  assert.ok(f.doc.querySelector('[data-slot="0"] > .deck-card.g0'));
  assert.equal(f.doc.querySelector('[data-deck-card]').draggable, false);
  assert.equal(typeof f.doc.querySelector('[data-deck-card]').onpointerdown, 'function');
  await drop('node-b', 1);
  await drop('node-b', 0);
  assert.deepEqual(f.team.deck, ['node-b', 'node-1']);
  assert.equal(f.doc.querySelector('[data-slot="0"] [data-deck-card]').dataset.deckCard, 'node-b');
  click(f, '[data-remove-deck="node-b"]');
  await settle();
  assert.deepEqual(f.team.deck, ['node-1']);
  f.doc.querySelectorAll('[data-team]')[1].click();
  await settle();
  const before = f.calls.filter((c) => c.path.endsWith('/action')).length;
  await drop('node-1', 0);
  assert.equal(f.calls.filter((c) => c.path.endsWith('/action')).length, before);
  // The other team's deck takes only that team's cards.
  assert.match(f.doc.querySelector('#toast').textContent, /配置するカードを確認/);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 入力の保存中に全体表示を押しても二重追加せず、保存完了後に全体へ切り替える', async (t) => {
  const f = await setup(t);
  let release;
  f.state.actionGate = new Promise((resolve) => (release = resolve));
  click(f, '#new-topic');
  const input = f.doc.querySelector('#topic-editor');
  input.value = '保存中でも一度だけ追加';
  input.dispatchEvent(new f.window.Event('input'));
  input.dispatchEvent(new f.window.FocusEvent('blur'));
  click(f, '#fit-map');
  assert.equal(f.calls.filter((c) => c.path.endsWith('/action')).length, 1);
  release();
  await settle();
  assert.equal(f.team.nodes.filter((n) => n.text === '保存中でも一度だけ追加').length, 1);
  assert.equal(f.doc.querySelector('#topic-editor'), null);
  assert.equal(f.doc.querySelectorAll('[data-node]').length, 2);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 新しいタブ名、Notion未同期の明示、再同期後の編集再開', async (t) => {
  const f = await setup(t, '管理者', undefined, {
    content: true,
    documentSync: { pending: true, error: '接続を確認してください' },
  });
  const labels = [...f.doc.querySelectorAll('[data-tab]')].map((b) => b.textContent);
  assert.deepEqual(labels, [
    '①（発散）ワイガヤ',
    '②（収束）マインドマップ',
    '③（昇華）アイデアデッキ',
    '④（評価）アイデア一覧',
  ]);
  assert.equal(f.doc.querySelector('.main .content-status'), null);
  click(f, '#settings');
  await settle();
  assert.match(f.doc.querySelector('.content-status').textContent, /記録に失敗/);
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  click(f, '#retry-content-sync');
  await settle();
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  f.doc.querySelector('#modal-close').click();
  click(f, '#settings');
  await settle();
  assert.match(f.doc.querySelector('.content-status').textContent, /ワークショップの記録/);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 10秒同期待ち中も続けて編集でき、入力中の活動を通知する', async (t) => {
  const f = await setup(t, '管理者', undefined, {
    content: true,
    documentSync: { pending: true, queued: true, dueAt: Date.now() + 10000, error: null },
  });
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  assert.equal(f.doc.querySelector('.main .content-status'), null);
  assert.equal(f.doc.querySelector('#retry-content-sync'), null);
  click(f, '#new-topic');
  const input = f.doc.querySelector('#topic-editor');
  input.value = '連続して入力';
  input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  await settle();
  assert.ok(
    f.calls.some((c) => c.path.endsWith('/content-activity') && c.body.teamId === f.team.id),
  );
  input.dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  assert.ok(f.team.nodes.some((n) => n.text === '連続して入力'));
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 同期中・同期障害中も編集でき、同期状態だけの更新ではマップを再描画しない', async (t) => {
  const f = await setup(t, '管理者', undefined, {
    content: true,
    documentSync: { pending: true, syncing: true, error: null },
  });
  const panel = f.doc.querySelector('.map-panel');
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  assert.equal(f.doc.querySelector('.main .content-status'), null);
  f.ws.documentSync = { pending: false, syncing: false, error: null };
  await f.state.poll();
  assert.equal(f.doc.querySelector('.map-panel'), panel);
  assert.equal(f.doc.querySelector('.main .content-status'), null);
  f.ws.documentSync = { pending: true, syncing: false, error: 'Notion側の更新を確認してください' };
  await f.state.poll();
  assert.equal(f.doc.querySelector('.map-panel'), panel);
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  assert.equal(f.doc.querySelector('.main .content-status'), null);
  click(f, '#new-topic');
  const editor = f.doc.querySelector('#topic-editor');
  editor.value = '同期障害中も書ける';
  editor.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  await f.state.poll();
  assert.equal(f.doc.querySelector('#topic-editor'), editor);
  editor.dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  assert.ok(f.team.nodes.some((n) => n.text === '同期障害中も書ける'));
});

test('DOM: 保存が競合で拒否されても入力を保持し、最新の内容を自動で取り込んで、もう一度確定すれば保存できる', async (t) => {
  const f = await setup(t);
  f.state.actionConflict = true;
  const node = f.doc.querySelector('[data-node]');
  node.dispatchEvent(new f.window.MouseEvent('dblclick', { bubbles: true }));
  let input = f.doc.querySelector('#topic-editor');
  input.value = '保存したい入力';
  input.dispatchEvent(new f.window.Event('input'));
  input.dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  // Refused once: what was typed stays, and the latest board is taken in by itself.
  input = f.doc.querySelector('#topic-editor');
  assert.equal(input.value, '保存したい入力');
  assert.equal(f.doc.querySelector('#load-pending'), null);
  const sent = f.calls.filter((c) => String(c.path).endsWith('/action'));
  // Confirming again saves it, with the latest version of the board.
  input.dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  assert.equal(f.team.nodes[0].text, '保存したい入力');
  const again = f.calls.filter((c) => String(c.path).endsWith('/action')).at(-1);
  assert.equal(again.body.revision, f.ws.revision - 1);
  assert.ok(f.calls.filter((c) => String(c.path).endsWith('/action')).length > sent.length);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: AIアシスタントのチップで種類付き相談を送り、候補を③へ反映できる', async (t) => {
  const f = await setup(t);
  f.state.adviceResponse = {
    should_speak: true,
    source: 'ai',
    character: 'kashi',
    bubble_text: '3つの案です。',
    options: [
      { field: 'headline', value: '駅から始まる新しい日常', reason: '生活者視点' },
      { field: 'feature2', value: '誰でもすぐ使える' },
    ],
  };
  click(f, '[data-tab="2"]');
  click(f, '#next-advice');
  const chips = [...f.doc.querySelectorAll('[data-quick]')].map((b) => b.textContent);
  // ③ helps with choosing the cards and with putting the idea into words.
  assert.ok(chips.includes('一言で言うと×3案'));
  assert.ok(chips.includes('デッキ候補を選んで'));
  assert.ok(chips.includes('弱点と改善案'));
  click(f, '[data-quick="headline"]');
  await settle();
  const call = f.calls.filter((c) => c.path.endsWith('/advice') && c.body.question).at(-1);
  assert.equal(call.body.intent, 'headline');
  assert.equal(call.body.phase, 'visualization');
  assert.match(call.body.question, /一言で言うと/);
  assert.match(f.doc.querySelector('.chat-options').textContent, /駅から始まる新しい日常/);
  click(f, '[data-adopt$=":0"]');
  await settle();
  const adopt = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
  assert.equal(adopt.body.action, 'discussion');
  assert.equal(adopt.body.payload.headline, '駅から始まる新しい日常');
  click(f, '[data-adopt$=":1"]');
  await settle();
  const feature = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
  assert.equal(feature.body.payload.features[1], '誰でもすぐ使える');
});

test('DOM: ③の「記録を保存」はNotion履歴への記録を依頼する', async (t) => {
  const f = await setup(t);
  click(f, '[data-tab="2"]');
  f.doc.querySelector('#headline').value = '保存する一言';
  f.doc
    .querySelector('#discussion-form')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const call = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
  assert.equal(call.body.action, 'discussion');
  assert.equal(call.body.payload.snapshot, true);
  assert.equal(call.body.payload.headline, '保存する一言');
});

test('DOM: ③は既定で文字を大きくし、絞込み済みカードの＋でデッキへ追加できる', async (t) => {
  const f = await setup(t);
  click(f, '[data-tab="2"]');
  const wrap = f.doc.querySelector('.deck-discussion');
  assert.ok(wrap.classList.contains('text-scale-115'));
  const plus = [...f.doc.querySelectorAll('[data-add-deck]')].find((b) => !b.disabled);
  if (plus) {
    plus.click();
    await settle();
    const call = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
    assert.equal(call.body.action, 'deck');
    assert.ok(call.body.payload.ids.includes(plus.dataset.addDeck));
  }
  assert.equal(f.doc.querySelector('[data-ai="image"]').textContent.includes('ペーパープロト'), true);
});

test('DOM: ③「デッキを追加」で今のデッキを＃1に残して空にし、アイコンで戻れる。クリックで名前を変えられ、④はデッキごとに表示', async (t) => {
  const f = await setup(t);
  f.window.confirm = () => true;
  click(f, '[data-tab="2"]');
  assert.match(f.doc.querySelector('.deck-history').textContent, /デッキ＃1/);
  // v0.39: the button that adds a deck is a stack of cards with a plus, and says so.
  const adder = f.doc.querySelector('#new-deck');
  assert.match(adder.textContent, /デッキを追加/);
  assert.equal(adder.getAttribute('aria-label'), '新しいデッキを追加');
  assert.ok(adder.querySelector('svg rect') && adder.querySelector('svg path'));
  const headline = f.doc.querySelector('#headline');
  headline.value = '最初の案';
  headline.dispatchEvent(new f.window.Event('input'));
  click(f, '#new-deck');
  await settle();
  const call = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
  assert.equal(call.body.action, 'clearIdea');
  assert.equal(call.body.payload.headline, '最初の案');
  assert.equal(f.doc.querySelector('#headline').value, '');
  const chip = f.doc.querySelector('[data-deck-idea]');
  assert.equal(chip.textContent.trim(), 'デッキ＃1');
  assert.match(f.doc.querySelector('.deck-chip.active').textContent, /デッキ＃2/);
  chip.click();
  await settle();
  assert.equal(f.doc.querySelector('#headline').value, '最初の案');
  assert.equal(f.doc.querySelector('.deck-chip.active').textContent.trim(), 'デッキ＃1');
  assert.equal(f.calls.filter((c) => c.body?.action === 'restoreIdea').length, 1);
  // The open deck's chip renames it (the default name is 「デッキ＃n」).
  click(f, '.deck-chip.active[data-rename-deck]');
  const name = f.doc.querySelector('#deck-name');
  assert.equal(name.value, '');
  assert.equal(name.placeholder, 'デッキ＃1');
  name.value = '夜間の見守り案';
  f.doc
    .querySelector('#deck-name-form')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const renamed = f.calls.filter((c) => c.body?.action === 'renameDeck').at(-1).body.payload;
  assert.equal(renamed.name, '夜間の見守り案');
  assert.equal(renamed.ideaId, f.team.ideas[0].id);
  assert.equal(f.doc.querySelector('.deck-chip.active').textContent.trim(), '夜間の見守り案');
  assert.equal(f.doc.querySelector('#modal').open, false);
  // Still one switch only: clicking the open deck never switched decks.
  assert.equal(f.calls.filter((c) => c.body?.action === 'restoreIdea').length, 1);
  // ④: each deck with an image is its own entry and vote target, under its name.
  f.team.ideas[0].image = { key: 'k1', width: 16, height: 9 };
  f.team.ideas.push({ ...structuredClone(f.team.ideas[0]), id: 'idea-2', name: '', image: { key: 'k2', width: 16, height: 9 } });
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="3"]');
  await settle();
  const entries = [...f.doc.querySelectorAll('.idea')];
  assert.equal(entries.length, 2);
  assert.match(entries[0].textContent, /夜間の見守り案/);
  assert.match(entries[1].textContent, /デッキ＃2/);
  // Voting is always open, with no limit.
  assert.equal(entries[1].querySelector('[data-vote="ideas"][data-delta="1"]').disabled, false);
  assert.equal(entries[1].querySelector('[data-vote="ideas"][data-delta="-1"]').disabled, true);
  assert.equal(entries[1].querySelector('[data-vote="ideas"][data-delta="1"]').dataset.target, 'idea-2');
  assert.match(entries[0].querySelector('img').getAttribute('src'), /idea-image\?idea=/);
});

test('DOM: ①のディスカッションの記録は手入力でも保存でき、③の整理の材料になる', async (t) => {
  const f = await setup(t);
  f.team.discussion.transcript = '録音で話したこと';
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="0"]');
  assert.equal(f.doc.querySelector('#record-discussion').disabled, false);
  assert.equal(f.doc.querySelector('#transcript').value, '録音で話したこと');
  assert.equal(f.doc.querySelector('#transcript').maxLength, 100000);
  const box = f.doc.querySelector('#record [data-record-text]');
  assert.equal(box.value, '録音で話したこと');
  box.value = '録音で話したこと\nあとから書き足したこと';
  box.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  f.doc
    .querySelector('#talk-form')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const call = f.calls.filter((c) => c.path.endsWith('/action')).at(-1);
  assert.equal(call.body.action, 'discussion');
  assert.equal(call.body.payload.snapshot, true);
  assert.match(call.body.payload.transcript, /あとから書き足したこと/);
  assert.match(f.team.discussion.transcript, /あとから書き足したこと/);
  click(f, '[data-tab="2"]');
  assert.equal(f.doc.querySelector('#transcript'), null);
  assert.ok(f.doc.querySelector('[data-ai="summarize"]'));
});

test('DOM: ①の記録は文章の間に画像を並べ、画像は貼り付け・追加・拡大・削除ができ、文章もその場で直せる', async (t) => {
  const f = await setup(t);
  f.window.confirm = () => true;
  f.team.discussion.transcript = [
    '最初に話したこと',
    '〔グラレコ:aaaaaaaa11112222〕',
    '続けて話したこと',
    '〔ペーパープロト:bbbbbbbb11112222〕',
  ].join('\n');
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="0"]');
  const shape = () =>
    [...f.doc.querySelector('#record').children].map((el) =>
      el.matches('[data-record-text]') ? el.value : `${el.dataset.kind}:${el.dataset.picture}`,
    );
  // Text, picture, text, picture, and a place to type at the end.
  assert.deepEqual(shape(), [
    '最初に話したこと',
    'グラレコ:aaaaaaaa11112222',
    '続けて話したこと',
    'ペーパープロト:bbbbbbbb11112222',
    '',
  ]);
  const first = f.doc.querySelector('[data-picture="aaaaaaaa11112222"]');
  assert.ok(first.querySelector('img').getAttribute('src').includes(`/talk-image?team=${f.team.id}&image=aaaaaaaa11112222`));
  assert.equal(first.querySelector('figcaption span').textContent, 'グラレコ');
  // Click: larger.
  click(f, '[data-show-picture="aaaaaaaa11112222"]');
  assert.ok(f.doc.querySelector('#modal-content img.image-large').getAttribute('src').includes('image=aaaaaaaa11112222'));
  f.doc.querySelector('#modal-close').click();
  // Text between the pictures is corrected where it is; the pictures keep their places.
  const middle = f.doc.querySelectorAll('#record [data-record-text]')[1];
  middle.value = '続けて話したこと（修正）';
  middle.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  middle.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  await settle();
  let saved = f.calls.filter((c) => c.body?.action === 'discussion').at(-1).body.payload;
  assert.equal(
    saved.transcript,
    '最初に話したこと\n〔グラレコ:aaaaaaaa11112222〕\n続けて話したこと（修正）\n〔ペーパープロト:bbbbbbbb11112222〕',
  );
  assert.match(saved.transcriptBase, /^最初に話したこと\n〔グラレコ/);
  // Deleting all of a text takes it out of the record.
  const head = f.doc.querySelectorAll('#record [data-record-text]')[0];
  head.value = '';
  head.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  head.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  await settle();
  saved = f.calls.filter((c) => c.body?.action === 'discussion').at(-1).body.payload;
  assert.ok(saved.transcript.startsWith('〔グラレコ:aaaaaaaa11112222〕\n続けて'));
  // 「削除」 on a picture takes its line out of the record.
  click(f, '[data-remove-picture="aaaaaaaa11112222"]');
  await settle();
  saved = f.calls.filter((c) => c.body?.action === 'discussion').at(-1).body.payload;
  assert.equal(saved.transcript, '続けて話したこと（修正）\n〔ペーパープロト:bbbbbbbb11112222〕');
  assert.deepEqual(shape(), ['続けて話したこと（修正）', 'ペーパープロト:bbbbbbbb11112222', '']);
  // A pasted picture is made smaller, sent, and shown at the end of the record.
  f.window.URL.createObjectURL = () => 'blob:fixture';
  f.window.URL.revokeObjectURL = () => {};
  f.window.Image = class {
    set src(_value) {
      this.naturalWidth = 3200;
      this.naturalHeight = 1800;
      setTimeout(() => this.onload(), 0);
    }
  };
  f.window.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
  f.window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,QUJD';
  const paste = (items, text = '') => {
    const event = new f.window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items, getData: () => text } });
    f.doc.querySelector('#record [data-record-text]').dispatchEvent(event);
    return event;
  };
  const file = { kind: 'file', type: 'image/png', getAsFile: () => ({}) };
  // Text (also text that comes with a picture of itself) is pasted as text by the browser.
  assert.equal(paste([{ kind: 'string', type: 'text/plain' }], '文章').defaultPrevented, false);
  assert.equal(paste([file], '表の文字').defaultPrevented, false);
  assert.equal(paste([file]).defaultPrevented, true);
  await settle();
  await settle();
  const sent = f.calls.filter((c) => String(c.path).endsWith('/talk-image')).at(-1).body;
  assert.deepEqual(sent, { teamId: f.team.id, image: 'QUJD', width: 1600, height: 900 });
  assert.equal(shape().length, 4);
  assert.match(shape()[2], /^画像:abcd/);
  assert.equal(f.doc.querySelector('.record-picture:last-of-type figcaption span').textContent, '貼り付けた画像');
  // 「＋ 画像を追加」 does the same from a file (for tablets and phones).
  assert.ok(f.doc.querySelector('#add-record-picture'));
  assert.equal(f.doc.querySelector('#record-picture-file').accept, 'image/*');
  // A viewer reads the record but cannot change it.
  const viewer = await setup(t, '閲覧者');
  viewer.team.discussion.transcript = '記録\n〔画像:cccccccc11112222〕';
  viewer.ws.revision++;
  await viewer.state.poll();
  click(viewer, '[data-tab="0"]');
  assert.equal(viewer.doc.querySelector('#record [data-record-text]').disabled, true);
  assert.ok(viewer.doc.querySelector('[data-show-picture]'));
  assert.equal(viewer.doc.querySelector('[data-remove-picture]'), null);
  assert.equal(viewer.doc.querySelector('#add-record-picture').disabled, true);
  assert.deepEqual(
    [...f.errors, ...viewer.errors].map((e) => e.message),
    [],
  );
});

test('DOM: 班は左の一覧で管理する。空いているところで追加、開いている班の名前で変更・削除（管理者のみ）', async (t) => {
  const f = await setup(t);
  f.window.confirm = () => true;
  const names = () => [...f.doc.querySelectorAll('[data-team]')].map((b) => b.textContent.replace('✎', '').trim());
  assert.equal(f.doc.querySelector('.sidebar-teams > label').textContent, '班');
  assert.doesNotMatch(f.doc.querySelector('.sidebar').textContent, /TEAMS/);
  // The export button moved to the settings screen.
  assert.equal(f.doc.querySelector('.sidebar #export-notion'), null);
  assert.deepEqual(names(), ['A班', 'B班']);
  const submit = async (value) => {
    f.doc.querySelector('#team-name').value = value;
    f.doc
      .querySelector('#team-form')
      .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
    await settle();
  };
  // The empty part of the list: add.
  click(f, '#sidebar-teams');
  await settle();
  assert.match(f.doc.querySelector('#modal-content h2').textContent, /班を追加/);
  assert.equal(f.doc.querySelector('#remove-team'), null);
  await submit('C班');
  assert.equal(f.calls.filter((c) => c.body?.action === 'addTeam').at(-1).body.payload.name, 'C班');
  assert.deepEqual(names(), ['A班', 'B班', 'C班']);
  // Another team's name: switches to it (no dialog).
  click(f, `[data-team="${Object.values(f.ws.teams)[1].id}"]`);
  await settle();
  assert.equal(f.doc.querySelector('#modal').open, false);
  assert.equal(f.doc.querySelector('[data-team].active').textContent.replace('✎', '').trim(), 'B班');
  // The open team's name: rename or delete.
  click(f, '[data-team].active');
  await settle();
  assert.match(f.doc.querySelector('#modal-content h2').textContent, /名前の変更・削除/);
  assert.equal(f.doc.querySelector('#team-name').value, 'B班');
  await submit('企画班');
  const renamed = f.calls.filter((c) => c.body?.action === 'renameTeam').at(-1).body.payload;
  assert.deepEqual(renamed, { teamId: Object.values(f.ws.teams)[1].id, name: '企画班' });
  assert.deepEqual(names(), ['A班', '企画班', 'C班']);
  click(f, '[data-team].active');
  await settle();
  click(f, '#remove-team');
  await settle();
  assert.equal(f.calls.filter((c) => c.body?.action === 'removeTeam').length, 1);
  assert.deepEqual(names(), ['A班', 'C班']);
  // The screen moves to a team that still exists.
  assert.equal(f.doc.querySelector('[data-team].active').textContent.replace('✎', '').trim(), 'A班');
  assert.ok(f.doc.querySelector('.map-root'));
  // An editor only switches teams: no hint, no dialog.
  const editor = await setup(t, '編集者');
  assert.equal(editor.doc.querySelector('.team-hint'), null);
  click(editor, '#sidebar-teams');
  click(editor, '[data-team].active');
  await settle();
  assert.ok(!editor.doc.querySelector('#modal').open);
  assert.equal(editor.calls.some((c) => ['addTeam', 'renameTeam', 'removeTeam'].includes(c.body?.action)), false);
  assert.deepEqual(
    [...f.errors, ...editor.errors].map((e) => e.message),
    [],
  );
});

test('DOM: ①はブラウザーの音声認識を優先し、聞き取った文をまとめて記録へ送り、認識が切れても続ける', async (t) => {
  const recs = [];
  class Speech {
    constructor() {
      recs.push(this);
    }
    start() {
      if (Speech.refuse) throw Error('InvalidStateError');
      this.on = true;
      this.onstart?.();
    }
    abort() {
      this.on = false;
    }
    stop() {
      this.on = false;
      this.onend?.();
    }
    say(text, isFinal = true) {
      this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal })] });
    }
  }
  const f = await setup(t, '管理者', undefined, { speech: Speech });
  let flush;
  const timers = f.window.setInterval;
  f.window.setInterval = (fn, ms) => (ms === 8000 ? ((flush = fn), 1) : timers(fn, ms));
  click(f, '[data-tab="0"]');
  assert.match(f.doc.querySelector('.save-hint').textContent, /無料/);
  // No AI connection is needed for the browser engine.
  click(f, '#record-discussion');
  await settle();
  assert.equal(recs.length, 1);
  assert.equal(recs[0].lang, 'ja-JP');
  assert.equal(f.doc.querySelector('.rec-dot').hidden, false);
  recs[0].say('駅前は夜に人手が足りない');
  recs[0].say('見守りを自動にしたい');
  recs[0].say('まだ途中', false);
  // Only the start line (number and time) has been written so far.
  const marks = f.calls.filter((c) => c.path.endsWith('/transcript'));
  assert.equal(marks.length, 1);
  assert.match(marks[0].body.text, /^#01 \d{1,2}:\d\d:\d\d$/);
  flush();
  await settle();
  const sent = f.calls.filter((c) => c.path.endsWith('/transcript')).slice(1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, '駅前は夜に人手が足りない。見守りを自動にしたい。');
  assert.match(f.doc.querySelector('#transcript').value, /見守りを自動にしたい。/);
  assert.equal(f.calls.filter((c) => c.path.endsWith('/ai')).length, 0);
  // Recognition ends after a pause in speech: it starts again by itself.
  recs[0].onend();
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(recs.length, 2);
  // Stopping sends what is left.
  recs[1].say('最後のひとこと');
  click(f, '#record-discussion');
  await settle();
  assert.equal(recs[1].on, false);
  assert.equal(f.doc.querySelector('.rec-dot').hidden, true);
  assert.match(f.team.discussion.transcript, /最後のひとこと。$/);
  // A divider closes the recording.
  await new Promise((r) => setTimeout(r, 1700));
  assert.match(f.team.discussion.transcript, /最後のひとこと。\n―+ 録音終了 [\d:]+ ―+$/);
});

test('DOM: ①の録音は、認識が黙って止まっても・保存に失敗しても・更新の取得に失敗しても続く', async (t) => {
  const recs = [];
  class Speech {
    constructor() {
      recs.push(this);
    }
    start() {
      if (Speech.refuse) throw Error('InvalidStateError');
      this.on = true;
      this.onstart?.();
    }
    abort() {
      this.on = false;
    }
    stop() {
      this.on = false;
      this.onend?.();
    }
    say(text) {
      this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: text }], { isFinal: true })] });
    }
  }
  const f = await setup(t, '編集者', undefined, { speech: Speech });
  let tick;
  const timers = f.window.setInterval;
  f.window.setInterval = (fn, ms) => (ms === 8000 ? ((tick = fn), 1) : timers(fn, ms));
  click(f, '[data-tab="0"]');
  click(f, '#record-discussion');
  await settle();
  assert.equal(recs.length, 1);
  // 1. The recogniser ends and its restart is refused: nothing would listen any more.
  Speech.refuse = true;
  recs[0].on = false;
  recs[0].onend();
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(recs.filter((r) => r.on).length, 0);
  Speech.refuse = false;
  tick();
  await settle();
  assert.equal(recs.at(-1).on, true);
  assert.equal(f.doc.querySelector('.rec-dot').hidden, false);
  // 2. A save fails (server or network trouble): the words are sent again, not dropped.
  const fetch = f.window.fetch;
  let fail = true;
  f.window.fetch = (path, options) =>
    fail && String(path).endsWith('/transcript')
      ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: '一時的に利用できません' }) })
      : fetch(path, options);
  recs.at(-1).say('大事な発言');
  tick();
  await settle();
  assert.doesNotMatch(f.team.discussion.transcript, /大事な発言/);
  assert.match(f.doc.querySelector('#audio-status').textContent, /保存を再試行/);
  fail = false;
  tick();
  await settle();
  assert.match(f.team.discussion.transcript, /大事な発言。/);
  // 3. The regular refresh fails, and the workshop is missing from the list for a moment
  //    (as when Notion was slow): the workshop stays open and the recording stays on.
  f.window.fetch = (path, options) =>
    path === '/api/workshops'
      ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: '同期中です' }) })
      : fetch(path, options);
  await f.state.poll();
  f.state.available = false;
  f.window.fetch = fetch;
  await f.state.poll();
  assert.ok(f.doc.querySelector('#talk-form'));
  assert.equal(f.doc.querySelector('.rec-dot').hidden, false);
  assert.equal(recs.at(-1).on, true);
  assert.equal(f.doc.querySelector('#record-discussion').disabled, false);
});

test('DOM: Notionへは設定画面の「エクスポート」を押したときだけ書き出し、グラレコと画像はAIチャットから作って①の記録の末尾に入る', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [{ id: 'genspark-gsk', ready: true, approvalReference: 'Genspark', capabilities: ['image', 'questions'] }],
    model: '',
  };
  const f = await setup(t, '管理者', undefined, {
    ai,
    content: true,
    notion: { enabled: true, state: 'ready' },
  });
  // v0.39: the sidebar only says what the last export did; the button is in the settings.
  assert.match(f.doc.querySelector('#export-status').textContent, /まだ書き出していません/);
  assert.equal(f.doc.querySelector('.sidebar #export-notion'), null);
  const actions = () => f.calls.filter((c) => String(c.path).endsWith('/action'));
  const exports = () => f.calls.filter((c) => String(c.path).endsWith('/export'));
  // Nothing typed: the export is the only request.
  click(f, '#settings');
  await settle();
  const before = actions().length;
  assert.equal(f.doc.querySelector('#export-notion').disabled, false);
  click(f, '#export-notion');
  await settle();
  assert.equal(exports().length, 1);
  assert.equal(actions().length, before);
  assert.match(f.doc.querySelector('#settings-export-status').textContent, /書き出し中/);
  assert.match(f.doc.querySelector('#export-status').textContent, /書き出し中/);
  assert.match(f.doc.querySelector('.settings-save-status').textContent, /書き出しを始めました/);
  f.doc.querySelector('#modal-close').click();
  // Text typed on ① (not saved) and an outline left as a draft on ③ are saved first, in
  // one request, and only then exported.
  click(f, '[data-tab="2"]');
  const headline = f.doc.querySelector('#headline');
  headline.value = '書きかけの一言';
  headline.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  click(f, '[data-tab="0"]');
  const log = f.doc.querySelector('#record [data-record-text]');
  log.value = '手で書き足した記録';
  log.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  click(f, '#settings');
  await settle();
  const order = [];
  const tracked = f.window.fetch;
  f.window.fetch = (path, options) => {
    if (/\/(action|export)$/.test(String(path))) order.push(String(path).split('/').pop());
    return tracked(path, options);
  };
  click(f, '#export-notion');
  await settle();
  await settle();
  assert.deepEqual(order, ['action', 'export']);
  const saved = actions().at(-1).body;
  assert.equal(saved.action, 'discussion');
  assert.equal(saved.payload.transcript, '手で書き足した記録');
  assert.equal(saved.payload.headline, '書きかけの一言');
  assert.equal(f.team.discussion.transcript, '手で書き足した記録');
  assert.equal(f.team.discussion.headline, '書きかけの一言');
  f.doc.querySelector('#modal-close').click();
  // The drafts are gone: going back to ③ shows what was saved, not an old draft.
  click(f, '[data-tab="2"]');
  assert.equal(f.doc.querySelector('#headline').value, '書きかけの一言');
  click(f, '[data-tab="1"]');
  f.window.fetch = tracked;
  f.ws.documentSync = { queued: false, pending: false, error: null, at: Date.now() };
  await f.state.poll();
  assert.match(f.doc.querySelector('#export-status').textContent, /に書き出し済み/);
  // Notion trouble is not shown to block anyone: editing stays enabled.
  f.ws.notion.error = 'Notion APIに接続できません';
  f.ws.revision++;
  await f.state.poll();
  assert.equal(f.doc.querySelector('#new-topic').disabled, false);
  assert.doesNotMatch(f.doc.querySelector('.main').textContent, /Notion APIに接続できません/);
  // グラレコ: the button under the chat's heading. Asked with kind=graphic, saved at once
  // (no review dialog), and put at the end of the ① record — where earlier ones stay.
  const made = [];
  f.state.aiResponse = { result: { pngBase64: 'AAAA' }, proposal: 'picture-1' };
  f.state.onApply = (team) => {
    const kind = made.length ? 'AI画像' : 'グラレコ',
      added = { id: `9999aaa${made.length}`, kind };
    made.push(added);
    team.discussion.transcript = `${team.discussion.transcript}\n〔${kind}:${added.id}〕`;
    return added;
  };
  click(f, '[data-tab="0"]');
  assert.equal(f.doc.querySelector('#step-content [data-kind="graphic"]'), null);
  click(f, '#next-advice');
  click(f, '#chat-graphic');
  await settle();
  await settle();
  let asked = f.calls.filter((c) => String(c.path).endsWith('/ai')).at(-1);
  assert.equal(asked.body.task, 'image');
  assert.equal(asked.body.kind, 'graphic');
  assert.equal(asked.body.prompt, undefined);
  assert.equal(f.doc.querySelector('#apply-ai'), null);
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/apply')).at(-1).body.proposal, 'picture-1');
  // In the record (which is open): the picture, after the text. Click: larger.
  const shape = () =>
    [...f.doc.querySelector('#record').children].map((el) =>
      el.matches('[data-record-text]') ? el.value : `${el.dataset.kind}:${el.dataset.picture}`,
    );
  assert.deepEqual(shape(), ['手で書き足した記録', 'グラレコ:9999aaa0', '']);
  // In the chat: a polite answer with the picture; a click enlarges it.
  const answer = f.doc.querySelector('.chat-assistant');
  assert.match(answer.textContent, /グラレコを作成し、①「（発散）ワイガヤ」のディスカッションの記録の末尾に追加しました/);
  assert.ok(answer.querySelector('.chat-picture img').getAttribute('src').includes('image=9999aaa0'));
  click(f, '.chat-picture');
  assert.ok(f.doc.querySelector('#modal-content img.image-large').getAttribute('src').includes('image=9999aaa0'));
  f.doc.querySelector('#modal-close').click();
  // 「〜の画像を作成して」 typed in the chat makes a picture of that (kind=chat, the words as
  // the request) instead of an answer in words, and it joins the record too.
  const ask = async (words) => {
    const input = f.doc.querySelector('#advice-question');
    input.value = words;
    input.dispatchEvent(new f.window.Event('input', { bubbles: true }));
    f.doc
      .querySelector('#advice-chat-form')
      .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    await settle();
  };
  await ask('受付ロボットのイラストを作成して');
  asked = f.calls.filter((c) => String(c.path).endsWith('/ai')).at(-1);
  assert.deepEqual(
    [asked.body.task, asked.body.kind, asked.body.prompt],
    ['image', 'chat', '受付ロボットのイラストを作成して'],
  );
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/advice') && c.body.question).length, 0);
  assert.deepEqual(shape(), ['手で書き足した記録', 'グラレコ:9999aaa0', 'AI画像:9999aaa1', '']);
  assert.equal(f.doc.querySelectorAll('.chat-picture').length, 2);
  assert.equal(f.doc.querySelector('#advice-question').value, '');
  // An ordinary question is still answered in words.
  f.state.adviceResponse = { should_speak: true, source: 'ai', character: 'kashi', bubble_text: '論点は3つございます。' };
  await ask('このイラストの意味を教えてください');
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/ai')).length, 2);
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/advice') && c.body.question).length, 1);
  assert.match(f.doc.querySelector('#chat-log').textContent, /論点は3つございます。/);
  // ② has no グラレコ buttons any more.
  click(f, '[data-tab="1"]');
  assert.equal(f.doc.querySelector('.board-actions [data-kind="graphic"]'), null);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 参加ページ（/j）はメール・ワークショップの番号・4桁の認証コードで入り、そのワークショップが開く', async (t) => {
  const f = await setup(
    t,
    '編集者',
    { demo: false, auth: { emailOtpReady: true } },
    { url: 'http://localhost:4317/j?c=482913' },
  );
  assert.match(f.doc.querySelector('.login-form > p.muted').textContent, /ワークショップの番号/);
  // Arriving by the QR code fills the number in.
  assert.equal(f.doc.querySelector('#ws-code').value, '482913');
  const submit = () =>
    f.doc
      .querySelector('#login-form')
      .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  f.doc.querySelector('#email').value = 'guest@example.test';
  f.doc.querySelector('#ws-code').value = '482 913';
  submit();
  await settle();
  const start = f.calls.find((c) => c.path === '/api/join/start');
  assert.deepEqual(start.body, { email: 'guest@example.test', code: '482913' });
  assert.equal(f.calls.some((c) => c.path === '/api/auth/start'), false);
  // The emailed code is 4 digits.
  assert.equal(f.doc.querySelector('#otp-field').hidden, false);
  assert.match(f.doc.querySelector('#otp-label').textContent, /4桁/);
  assert.equal(f.doc.querySelector('#otp').maxLength, 4);
  f.doc.querySelector('#otp').value = '4271';
  submit();
  await settle();
  await settle();
  const verify = f.calls.find((c) => c.path === '/api/join/verify');
  assert.deepEqual(verify.body, { challenge: 'join-1', code: '4271' });
  // Logged in, and straight into the workshop (not the list).
  assert.equal(f.doc.querySelector('.workshop-list'), null);
  assert.equal(f.doc.querySelectorAll('[data-tab]').length, 4);
  // A guest's session is for that workshop only: no way back to a list of boards.
  assert.equal(f.doc.querySelector('#to-list').hidden, false);
  const guest = await setup(t, '編集者', undefined, { scope: true });
  assert.equal(guest.doc.querySelector('.workshop-list'), null);
  assert.equal(guest.doc.querySelectorAll('[data-tab]').length, 4);
  assert.equal(guest.doc.querySelector('#to-list').hidden, true);
  // The ordinary address has no number field.
  const plain = await setup(t, '編集者', { demo: false, auth: { emailOtpReady: true } });
  assert.equal(plain.doc.querySelector('#ws-code'), null);
});

test('DOM: 管理者は投影用の参加画面（短いアドレスと6桁の番号）を大きく表示でき、設定に班の割当はない', async (t) => {
  const f = await setup(t);
  assert.match(f.doc.querySelector('#show-qr').textContent, /参加方法を表示/);
  click(f, '#show-qr');
  await settle();
  assert.ok(f.doc.querySelector('#modal').classList.contains('qr-modal'));
  assert.equal(f.doc.querySelector('.join-url').textContent, 'localhost:4317/j');
  assert.equal(f.doc.querySelector('.join-code').textContent, '482 913');
  assert.equal(f.doc.querySelector('.join-qr span').textContent, 'QRコードをPCに読み取っても開けます');
  assert.match(f.doc.querySelector('.join-screen').textContent, /4桁の認証コード/);
  assert.ok(f.doc.querySelector('.join-qr img').getAttribute('src').startsWith('data:image/'));
  f.doc.querySelector('#modal-close').click();
  click(f, '#settings');
  await settle();
  assert.equal(f.doc.querySelector('#modal').classList.contains('qr-modal'), false);
  assert.equal(f.doc.querySelector('#member-team'), null);
  assert.equal(f.doc.querySelector('#member-role'), null);
  const viewer = await setup(t, '閲覧者');
  assert.equal(viewer.doc.querySelector('#show-qr'), null);
});

test('DOM: マインドマップは、選んだトピックに画像を貼り付けて表示し、クリックで拡大・削除できる', async (t) => {
  const f = await setup(t);
  f.team.nodes[0].image = { key: 'abc123', w: 800, h: 450 };
  f.ws.revision++;
  await f.state.poll();
  const picture = f.doc.querySelector('[data-topic-image="node-1"] img');
  assert.ok(picture.getAttribute('src').includes('/node-image?team='));
  assert.ok(picture.getAttribute('src').endsWith('&node=node-1&v=abc123'));
  assert.deepEqual([picture.getAttribute('width'), picture.getAttribute('height')], ['800', '450']);
  assert.match(f.doc.querySelector('.map-help').textContent, /画像を貼り付け/);
  // Click: larger, with a button to take it off.
  const fetch = f.window.fetch;
  f.window.fetch = (path, options) => {
    if (String(path).endsWith('/node-image')) {
      f.calls.push({ path, body: JSON.parse(options.body) });
      delete f.team.nodes[0].image;
      f.ws.revision++;
      return Promise.resolve({ ok: true, status: 200, json: async () => view(f.ws, { email: 'admin@example.test', admin: true }) });
    }
    return fetch(path, options);
  };
  click(f, '[data-topic-image="node-1"]');
  assert.ok(f.doc.querySelector('#modal-content img.image-large'));
  click(f, '#remove-topic-image');
  await settle();
  const removed = f.calls.filter((c) => String(c.path).endsWith('/node-image')).at(-1);
  assert.deepEqual(removed.body, { teamId: f.team.id, nodeId: 'node-1', remove: true });
  assert.equal(f.doc.querySelector('[data-topic-image]'), null);
  // A pasted picture becomes a child topic of the selected topic (of the centre if none).
  f.window.URL.createObjectURL = () => 'blob:fixture';
  f.window.URL.revokeObjectURL = () => {};
  f.window.Image = class {
    set src(_value) {
      this.naturalWidth = 3200;
      this.naturalHeight = 1800;
      setTimeout(() => this.onload(), 0);
    }
  };
  f.window.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
  f.window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,QUJD';
  const posts = [];
  f.window.fetch = (path, options) => {
    if (String(path).endsWith('/node-image')) {
      const body = JSON.parse(options.body);
      posts.push(body);
      f.team.nodes.push({ id: 'pic-' + posts.length, text: '（画像）', parent: body.parentId, group: 0, image: { key: 'k' + posts.length, w: body.width, h: body.height } });
      f.ws.revision++;
      return Promise.resolve({ ok: true, status: 200, json: async () => view(f.ws, { email: 'admin@example.test', admin: true }) });
    }
    return fetch(path, options);
  };
  const paste = () => {
    const event = new f.window.Event('paste', { bubbles: true, cancelable: true });
    event.clipboardData = {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => ({ type: 'image/png' }) }],
      getData: () => '',
    };
    f.doc.dispatchEvent(event);
    return event;
  };
  click(f, '[data-node="node-1"]');
  assert.equal(paste().defaultPrevented, true);
  await settle();
  await settle();
  // Made smaller before it is sent (at most 1600 px), under the selected topic.
  assert.deepEqual(posts[0], { teamId: f.team.id, parentId: 'node-1', image: 'QUJD', width: 1600, height: 900 });
  // It is a topic of the map: a node showing the picture, nested under its parent, so it can
  // be selected, folded with its parent, moved and deleted like any topic.
  const node = f.doc.querySelector('[data-node="pic-1"]');
  assert.ok(node.classList.contains('image-node'));
  assert.ok(node.querySelector('img.node-picture').getAttribute('src').includes('node=pic-1'));
  assert.ok(node.closest('.branches').parentElement.querySelector('[data-node="node-1"]'));
  assert.ok(f.doc.querySelector('[data-collapse="node-1"]'));
  assert.equal(f.doc.querySelector('[data-topic-image="pic-1"]'), null);
  click(f, '[data-collapse="node-1"]');
  assert.equal(f.doc.querySelector('[data-node="pic-1"]'), null);
  click(f, '[data-collapse="node-1"]');
  // Double-click: larger, with a delete button that deletes the topic.
  f.doc.querySelector('[data-node="pic-1"]').dispatchEvent(new f.window.MouseEvent('dblclick', { bubbles: true }));
  assert.ok(f.doc.querySelector('#modal-content img.image-large'));
  assert.equal(f.doc.querySelector('#topic-editor'), null);
  assert.match(f.doc.querySelector('#remove-topic-image').textContent, /この画像を削除/);
  click(f, '#remove-topic-image');
  await settle();
  const deleted = f.calls.filter((c) => String(c.path).endsWith('/action')).at(-1);
  assert.equal(deleted.body.action, 'deleteNode');
  assert.equal(deleted.body.payload.id, 'pic-1');
  assert.equal(f.doc.querySelector('[data-node="pic-1"]'), null);
  // With no topic selected it goes under the centre.
  click(f, '[data-map-target="theme"]');
  paste();
  await settle();
  await settle();
  assert.equal(posts[1].parentId, 'theme');
  // A mind map app copies its text and a picture of the map together: the text is pasted as
  // a tree of topics, and no picture is added.
  const outline = [
    '真ん中のトピック',
    '  １段目のトピックです。',
    '    ２段目のトピックです。',
    '      ３段目のトピックです。',
    '        ４段ぺのトピックです。',
    '  Enterキーで同じ階層のトピックを追加できます。',
    '  トピックをダブルクリックすると、文字を変更できます。',
    '  写真もコピペで入れられます。',
  ].join('\r\n');
  const both = new f.window.Event('paste', { bubbles: true, cancelable: true });
  both.clipboardData = {
    items: [
      { kind: 'string', type: 'text/plain' },
      { kind: 'file', type: 'image/png', getAsFile: () => ({ type: 'image/png' }) },
    ],
    getData: (type) => (type === 'text/plain' ? outline : ''),
  };
  f.doc.dispatchEvent(both);
  await settle();
  assert.equal(both.defaultPrevented, true);
  assert.equal(posts.length, 2);
  const pasted = f.calls.filter((c) => String(c.path).endsWith('/action')).at(-1);
  assert.equal(pasted.body.action, 'pasteOutline');
  assert.equal(pasted.body.payload.text, outline);
  const tree = f.team.nodes.filter((n) => n.id.startsWith('pasted-'));
  const byText = (t) => tree.find((n) => n.text === t);
  assert.equal(tree.length, 8);
  assert.equal(byText('１段目のトピックです。').parent, byText('真ん中のトピック').id);
  assert.equal(byText('４段ぺのトピックです。').parent, byText('３段目のトピックです。').id);
  assert.equal(byText('写真もコピペで入れられます。').parent, byText('真ん中のトピック').id);
});

test('DOM: ③の「自動生成」と「模擬プレスの作成」は確認ダイアログなしでアイデアの概要に反映し、デッキに置いたカードは下段に出さない', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [
      {
        id: 'genspark-gsk',
        ready: true,
        approvalReference: 'Genspark',
        capabilities: ['summarize', 'pressRelease'],
      },
    ],
    model: '',
  };
  const f = await setup(t, '管理者', undefined, { ai });
  f.team.nodes.push({ id: 'node-b', text: '別の気づき', group: 1, parent: null });
  f.ws.votes.cards['admin@example.test'] = { 'node-1': 1, 'node-b': 2 };
  f.team.deck = ['node-b'];
  f.team.deckSlots = ['node-b', null, null, null, null];
  f.ws.revision++;
  await f.state.poll();
  // ③: node-b is on the deck, so only node-1 is listed below.
  click(f, '[data-tab="2"]');
  assert.deepEqual(
    [...f.doc.querySelectorAll('.narrowed-cards [data-card]')].map((n) => n.dataset.card),
    ['node-1'],
  );
  assert.equal(f.doc.querySelector('[data-deck-card]').dataset.deckCard, 'node-b');
  // The results show although 「アイデアの概要」 was folded away.
  click(f, '[data-fold-toggle="overview"]');
  assert.equal(f.doc.querySelector('[data-fold="overview"] .fold-body').hidden, true);
  f.state.aiResponse = { result: { headline: '案' }, proposal: 'draft-1' };
  f.state.onApply = (team) =>
    Object.assign(team.discussion, {
      headline: '止まらない街を守る',
      who: '自治体',
      what: '見守り',
      how: 'AIカメラ',
      features: ['夜も見守る', '判断を学ぶ', '住民が参加'],
    });
  click(f, '[data-ai="summarize"]');
  await settle();
  await settle();
  assert.ok(!f.doc.querySelector('#modal').open);
  assert.equal(f.doc.querySelector('#apply-ai'), null);
  assert.equal(f.calls.filter((c) => c.path.endsWith('/apply')).at(-1).body.proposal, 'draft-1');
  assert.equal(f.doc.querySelector('[data-fold="overview"] .fold-body').hidden, false);
  assert.equal(f.doc.querySelector('#headline').value, '止まらない街を守る');
  assert.equal(f.doc.querySelector('#who').value, '自治体');
  assert.deepEqual(
    [...f.doc.querySelectorAll('.feature-line')].map((x) => x.value),
    ['夜も見守る', '判断を学ぶ', '住民が参加'],
  );
  assert.match(f.doc.querySelector('#toast').textContent, /アイデアの概要を書き出しました/);
  f.state.aiResponse = { result: { text: '原稿' }, proposal: 'press-1' };
  f.state.onApply = (team) => {
    team.discussion.pressRelease = '【タイトル】新しい街\n本文です。';
  };
  click(f, '[data-ai="pressRelease"]');
  await settle();
  await settle();
  assert.equal(f.doc.querySelector('#apply-ai'), null);
  // The press release is put into 「アイデアの概要」, as a newspaper page.
  assert.equal(f.doc.querySelector('[data-fold="overview"] .press-paper h2').textContent, '新しい街');
  assert.match(f.doc.querySelector('#toast').textContent, /①のディスカッションの記録の末尾にも追加しました/);
  // While the AI worked a spinner said what was being made; it is gone when done.
  assert.match(f.doc.querySelector('#busy').textContent, /模擬プレスリリースを作成しています/);
  assert.equal(f.doc.querySelector('#busy').hidden, true);
  // AI chat proposals: no 「トピック追加」 label, an icon button.
  f.state.adviceResponse = {
    should_speak: true,
    source: 'ai',
    character: 'kashi',
    bubble_text: '案です。',
    options: [{ field: 'topic', value: 'AIで事前予知' }, { field: 'headline', value: '一言' }],
  };
  click(f, '#next-advice');
  const q = f.doc.querySelector('#advice-question');
  q.value = '案を出して';
  q.dispatchEvent(new f.window.Event('input', { bubbles: true }));
  f.doc
    .querySelector('#advice-chat-form')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const items = [...f.doc.querySelectorAll('.chat-options li')];
  assert.equal(items[0].querySelector('.option-field'), null);
  assert.equal(items[0].querySelector('.option-add').textContent, '＋');
  assert.equal(items[0].querySelector('.option-add').title, 'マップに追加');
  assert.equal(items[1].querySelector('.option-field').textContent, '一言で言うと');
  assert.equal(items[1].querySelector('.option-add').title, '③に反映');
  // The assistant is not named after the character; the character's picture stays.
  assert.equal(f.doc.querySelector('.chat-message.chat-assistant small').textContent, 'AIアシスタント');
  assert.equal(f.doc.querySelector('.chat-message.chat-assistant img').getAttribute('alt'), 'かっしー');
});

test('DOM: 一覧で管理者はアーカイブ・削除・復元・完全削除ができ、作成の失敗はダイアログの上に表示される', async (t) => {
  const f = await setup(t, '管理者', undefined, {
    landing: true,
    others: [
      { id: 'arch', name: 'しまった会議', status: '進行中', archived: true },
      { id: 'gone', name: '消した会議', status: '破棄（閲覧不可）', deleted: true },
    ],
  });
  // In use on top; archived and deleted ones in their own folded sections.
  assert.deepEqual(
    [...f.doc.querySelectorAll('.workshop-list > .workshop-grid [data-open-workshop]')].map((b) => b.dataset.openWorkshop),
    [f.ws.id],
  );
  const section = (key) => f.doc.querySelector(`[data-shelf-section="${key}"]`);
  assert.match(section('archived').querySelector('summary').textContent, /アーカイブ（1）/);
  assert.match(section('deleted').querySelector('summary').textContent, /削除済み（1）/);
  assert.equal(section('deleted').open, false);
  const toolsOf = (id) =>
    [...f.doc.querySelectorAll(`[data-shelf-id="${id}"]`)].map((b) => [b.dataset.shelf, b.title]);
  assert.deepEqual(toolsOf(f.ws.id), [
    ['archived', 'アーカイブに移す'],
    ['deleted', '削除'],
  ]);
  assert.deepEqual(toolsOf('arch'), [
    ['active', '一覧に戻す'],
    ['deleted', '削除'],
  ]);
  assert.deepEqual(toolsOf('gone'), [
    ['active', '元に戻す'],
    ['purge', '完全に削除'],
  ]);
  const fetch = f.window.fetch,
    asked = [];
  f.window.fetch = (path, options) => {
    if (String(path).endsWith('/shelf')) {
      asked.push([String(path).split('/')[3], JSON.parse(options.body).state]);
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
    }
    return fetch(path, options);
  };
  // Archiving asks nothing; deleting and purging ask first, and "no" does nothing.
  let answer = false;
  const questions = [];
  f.window.confirm = (text) => (questions.push(text), answer);
  f.doc.querySelector(`[data-shelf-id="${f.ws.id}"][data-shelf="archived"]`).click();
  await settle();
  assert.deepEqual(asked, [[f.ws.id, 'archived']]);
  assert.equal(questions.length, 0);
  f.doc.querySelector('[data-shelf-id="gone"][data-shelf="purge"]').click();
  await settle();
  assert.equal(asked.length, 1);
  assert.match(questions[0], /完全に削除しますか？[\s\S]*元に戻せません/);
  answer = true;
  f.doc.querySelector('[data-shelf-id="gone"][data-shelf="purge"]').click();
  await settle();
  f.doc.querySelector('[data-shelf-id="gone"][data-shelf="active"]').click();
  await settle();
  assert.deepEqual(asked.slice(1), [
    ['gone', 'purge'],
    ['gone', 'active'],
  ]);
  assert.match(f.doc.querySelector('#toast').textContent, /一覧に戻しました/);
  // Viewers and editors get no such buttons.
  const editor = await setup(t, '編集者', undefined, { landing: true });
  assert.equal(editor.doc.querySelector('[data-shelf]'), null);
  // A failed create shows its reason on top of the dialog, not behind it.
  f.window.fetch = (path, options) =>
    path === '/api/workshops' && options?.method === 'POST'
      ? Promise.resolve({ ok: false, status: 409, json: async () => ({ error: '作成できませんでした' }) })
      : fetch(path, options);
  click(f, '#new-workshop');
  f.doc.querySelector('#ws-name').value = 'テスト5';
  f.doc
    .querySelector('#create-workshop')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  const toast = f.doc.querySelector('#toast');
  assert.match(toast.textContent, /作成できませんでした/);
  assert.equal(toast.parentElement.id, 'modal');
});

test('DOM: 参加ページ（/j）は、ログイン済みのブラウザーでも参加画面を出す。参加済みのゲストだけはそのまま入る', async (t) => {
  // An admin who is logged in opens the guest address: the join card, not the workshop list.
  const admin = await setup(t, '管理者', undefined, { url: 'http://localhost:4317/j', landing: true });
  assert.ok(admin.doc.querySelector('#login-form #ws-code'));
  assert.equal(admin.doc.querySelector('.workshop-list'), null);
  assert.equal(admin.doc.querySelector('[data-tab]'), null);
  assert.equal(admin.doc.querySelector('.login-switch').getAttribute('href'), '/');
  // The regular refresh must not replace the card with the list either.
  await admin.state.poll();
  assert.ok(admin.doc.querySelector('#login-form #ws-code'));
  // A guest who joined on this browser comes straight back into the workshop.
  const guest = await setup(t, '編集者', undefined, {
    url: 'http://localhost:4317/j',
    landing: true,
    scope: true,
  });
  assert.equal(guest.doc.querySelector('#login-form'), null);
  assert.equal(guest.doc.querySelectorAll('[data-tab]').length, 4);
});

test('DOM: ペーパープロトタイプは生成後すぐに保存され、③のアイデアの概要に入る（保存に失敗したときだけ手動で保存できる）', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [{ id: 'genspark-gsk', ready: true, approvalReference: 'Genspark', capabilities: ['image'] }],
    model: '',
  };
  const f = await setup(t, '管理者', undefined, { ai });
  f.state.aiResponse = { result: { pngBase64: 'AAAA' }, proposal: 'proto-1' };
  f.state.onApply = (team) => {
    team.image = { base64: 'AAAA', width: 16, height: 9 };
    team.discussion.transcript = '話したこと\n〔ペーパープロト:cccc1111dddd2222〕';
    return { id: 'cccc1111dddd2222', kind: 'ペーパープロト' };
  };
  click(f, '[data-tab="2"]');
  assert.equal(f.doc.querySelector('#proto-figure'), null);
  assert.match(f.doc.querySelector('.proto-empty').textContent, /ペーパープロト作成/);
  click(f, '[data-ai="image"]');
  await settle();
  await settle();
  const applied = f.calls.filter((c) => String(c.path).endsWith('/apply'));
  assert.equal(applied.length, 1);
  assert.equal(applied[0].body.proposal, 'proto-1');
  assert.equal(f.doc.querySelector('#apply-ai'), null);
  // v0.39: still on ③, with the picture in 「アイデアの概要」 (a click enlarges it) …
  assert.ok(f.doc.querySelector('.tab.active[data-tab="2"]'));
  assert.ok(!f.doc.querySelector('#modal').open);
  const figure = f.doc.querySelector('[data-fold="overview"] #proto-figure');
  assert.ok(figure.querySelector('img').getAttribute('src').includes('/team-image?team='));
  assert.match(f.doc.querySelector('#toast').textContent, /ペーパープロトタイプを作成しました。①のディスカッションの記録の末尾と、④の一覧にも追加しました/);
  click(f, '#proto-figure .image-open');
  assert.ok(f.doc.querySelector('#modal-content img.image-large'));
  f.doc.querySelector('#modal-close').click();
  // … at the end of the ① record …
  click(f, '[data-tab="0"]');
  assert.equal(f.doc.querySelector('#record .record-picture').dataset.kind, 'ペーパープロト');
  assert.ok(f.doc.querySelector('#record .record-picture img').getAttribute('src').includes('image=cccc1111dddd2222'));
  // … and on ④, where the teams' pictures are compared.
  click(f, '[data-tab="3"]');
  assert.equal(f.doc.querySelectorAll('.idea').length, 1);
  // If saving fails, the picture is not lost: the dialog to save it by hand appears.
  const fetch = f.window.fetch;
  let fail = true;
  f.window.fetch = (path, options) =>
    fail && String(path).endsWith('/apply')
      ? Promise.resolve({ ok: false, status: 503, json: async () => ({ error: '一時的に保存できません' }) })
      : fetch(path, options);
  f.state.aiResponse = { result: { pngBase64: 'BBBB' }, proposal: 'proto-2' };
  click(f, '[data-tab="2"]');
  click(f, '[data-ai="image"]');
  await settle();
  await settle();
  assert.ok(f.doc.querySelector('#apply-ai'));
  assert.equal(f.doc.querySelector('#ai-image-preview').getAttribute('src'), 'data:image/png;base64,BBBB');
  assert.match(f.doc.querySelector('#toast').textContent, /保存し直せます/);
  fail = false;
  click(f, '#apply-ai');
  await settle();
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/apply')).at(-1).body.proposal, 'proto-2');
});

test('DOM: タッチ用の「並列」「子」ボタンでEnter／Insertと同じ位置にトピックを追加する', async (t) => {
  const f = await setup(t);
  const type = async (text) => {
    const input = f.doc.querySelector('#topic-editor');
    assert.ok(input);
    input.value = text;
    input.dispatchEvent(new f.window.Event('input'));
  };
  // Nothing typed yet: 並列 on the centre starts a first-level topic.
  click(f, '#add-sibling-fab');
  await type('親');
  // 子 while typing saves the topic and opens its child.
  click(f, '#add-child-fab');
  await settle();
  await type('子ども');
  // 並列 while typing saves it and opens the next one on the same level.
  click(f, '#add-sibling-fab');
  await settle();
  await type('きょうだい');
  f.doc.querySelector('#topic-editor').dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  const byText = (text) => f.team.nodes.find((n) => n.text === text);
  assert.equal(byText('子ども').parent, byText('親').id);
  assert.equal(byText('きょうだい').parent, byText('親').id);
  // A selected topic, not being edited: 子 opens an editor under it.
  f.doc.querySelector(`[data-node="${byText('子ども').id}"]`).click();
  await settle();
  click(f, '#add-child-fab');
  await type('孫');
  f.doc.querySelector('#topic-editor').dispatchEvent(new f.window.FocusEvent('blur'));
  await settle();
  assert.equal(byText('孫').parent, byText('子ども').id);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
  const viewer = await setup(t, '閲覧者');
  assert.equal(viewer.doc.querySelector('.map-add'), null);
});

test('DOM: 設定の1つの保存で、変えた項目だけを表示・基本情報・プロンプトに反映し、アクセス者一覧の権限は選んだときに変わる', async (t) => {
  const f = await setup(t);
  // Two people came in from the join screen (editors), one is a viewer.
  f.ws.members['guest@example.test'] = { role: '編集者', teamId: null, local: true };
  f.ws.members['reader@example.test'] = { role: '閲覧者', teamId: null };
  f.ws.revision++;
  await f.state.poll();
  click(f, '#settings');
  await settle();
  const set = (selector, value) => (f.doc.querySelector(selector).value = value);
  // アクセス者一覧: administrators first, then editors, then viewers.
  const rows = () =>
    [...f.doc.querySelectorAll('#access-settings .access-row')].map((row) => [
      row.querySelector('select').dataset.member,
      row.querySelector('select').value,
    ]);
  assert.deepEqual(rows(), [
    ['admin@example.test', '管理者'],
    ['guest@example.test', '編集者'],
    ['reader@example.test', '閲覧者'],
  ]);
  assert.deepEqual(
    [...f.doc.querySelector('[data-member="guest@example.test"]').options].map((o) => o.value),
    ['管理者', '編集者', '閲覧者'],
  );
  const guest = f.doc.querySelector('[data-member="guest@example.test"]');
  guest.value = '閲覧者';
  guest.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  await settle();
  assert.deepEqual(f.calls.filter((c) => String(c.path).endsWith('/members')).at(-1).body, {
    email: 'guest@example.test',
    role: '閲覧者',
  });
  assert.equal(f.ws.members['guest@example.test'].role, '閲覧者');
  assert.match(f.doc.querySelector('.settings-save-status').textContent, /guest@example\.test の権限を「閲覧者」に変更しました/);
  const reader = f.doc.querySelector('[data-member="reader@example.test"]');
  reader.value = '管理者';
  reader.dispatchEvent(new f.window.Event('change', { bubbles: true }));
  await settle();
  assert.equal(f.ws.members['reader@example.test'].role, '管理者');
  set('#text-scale', '150');
  set('#meta-name', '新しい名前');
  set('#ai-prompt', '新しいプロンプト');
  const before = f.calls.length;
  click(f, '#save-settings-bottom');
  await settle();
  const sent = f.calls.slice(before).filter((c) => c.body);
  const settingsCall = sent.find((c) => c.body.action === 'settings');
  // v0.39: no numbers of votes and no voting time.
  assert.deepEqual(settingsCall.body.payload, { textScale: 150 });
  assert.equal(sent.find((c) => c.path.endsWith('/meta')).body.name, '新しい名前');
  assert.equal(sent.find((c) => c.path === '/api/ai/settings').body.imagePrompt, '新しいプロンプト');
  assert.equal(sent.some((c) => c.path === '/api/facilitator'), false);
});

test('DOM: ③の「自動評価」は100点満点の合計→良い点→4つの切り口の点数つきアドバイスの順に、見やすく表示する', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [{ id: 'genspark-gsk', ready: true, approvalReference: 'Genspark', capabilities: ['evaluate'] }],
    model: '',
  };
  const f = await setup(t, '管理者', undefined, { ai });
  click(f, '[data-tab="2"]');
  const section = () => f.doc.querySelector('[data-fold="evaluation"]');
  // Before: what the button will do, and the button beside the heading.
  assert.equal(f.doc.querySelector('#assessment'), null);
  assert.match(section().querySelector('.assessment-empty').textContent, /各25点・100点満点/);
  assert.match(section().querySelector('.fold-actions [data-ai="evaluate"]').textContent, /自動評価/);
  f.state.aiResponse = { result: { scores: {} }, proposal: 'evaluation-1' };
  f.state.onApply = (team) => {
    team.discussion.assessment = {
      total: 68,
      scores: { urgency: 21, value: 18, clarity: 17, business: 12 },
      summary: '課題は切実です。事業の広がりを示すと、さらに伸びます。',
      good: ['夜間の見守りという場面が具体的です。', '住民が参加できる点が<独自>です。'],
      advice: {
        urgency: '困っている人数を1地区で確かめましょう。',
        value: '今の巡回との差を数字で書き足しましょう。',
        clarity: '「一言で言うと」を20字以内にしましょう。',
        business: '費用を払う相手を自治体以外にも挙げましょう。',
      },
      at: Date.UTC(2026, 11, 9, 4, 0),
    };
  };
  // It shows although the section was folded away.
  click(f, '[data-fold-toggle="evaluation"]');
  click(f, '[data-ai="evaluate"]');
  await settle();
  await settle();
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/ai')).at(-1).body.task, 'evaluate');
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/apply')).at(-1).body.proposal, 'evaluation-1');
  assert.equal(f.doc.querySelector('#apply-ai'), null);
  assert.equal(section().querySelector('.fold-body').hidden, false);
  const page = f.doc.querySelector('#assessment');
  // 1. the total out of 100, 2. what is good, 3. advice per point of view with its score.
  assert.deepEqual(
    [...page.children].map((el) => el.className),
    ['assessment-total', 'assessment-good', 'assessment-advice'],
  );
  assert.equal(page.querySelector('.assessment-number').textContent, '68');
  assert.match(page.querySelector('.assessment-max').textContent, /100点/);
  assert.equal(page.querySelector('.assessment-total progress').value, 68);
  assert.match(page.querySelector('.assessment-summary').textContent, /課題は切実です/);
  assert.equal(page.querySelector('.assessment-good h4').textContent, '良い点');
  assert.deepEqual(
    [...page.querySelectorAll('.assessment-good li')].map((li) => li.textContent),
    ['夜間の見守りという場面が具体的です。', '住民が参加できる点が<独自>です。'],
  );
  assert.equal(page.querySelector('.assessment-advice h4').textContent, '点数を伸ばすためのアドバイス');
  assert.deepEqual(
    [...page.querySelectorAll('.assessment-axis')].map((a) => [
      a.querySelector('.axis-name').textContent,
      a.querySelector('.axis-score').textContent,
      a.querySelector('progress').value,
      a.querySelector('p').textContent,
    ]),
    [
      ['① 課題の切実さ', '21 / 25点', 21, '困っている人数を1地区で確かめましょう。'],
      ['② 価値の大きさ', '18 / 25点', 18, '今の巡回との差を数字で書き足しましょう。'],
      ['③ 価値の伝わり易さ', '17 / 25点', 17, '「一言で言うと」を20字以内にしましょう。'],
      ['④ 事業の大きさ', '12 / 25点', 12, '費用を払う相手を自治体以外にも挙げましょう。'],
    ],
  );
  // No inline styles (the page's security policy refuses them): the bars are <progress>.
  assert.equal(page.querySelector('[style]'), null);
  assert.match(f.doc.querySelector('#toast').textContent, /68点 \/ 100点/);
  // v0.40.2: no notes field under it.
  assert.equal(section().querySelector('textarea'), null);
  assert.doesNotMatch(section().textContent, /評価メモ/);
  assert.deepEqual(
    f.errors.map((e) => e.message),
    [],
  );
});

test('DOM: 管理者設定でチャットモデル・画像画質（Image2.5維持）を変更して保存でき、1往復保存も動く', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [{ id: 'genspark-gsk', ready: true, approvalReference: 'Genspark', capabilities: ['summarize', 'image', 'questions'] }],
    model: '',
    chatModel: '',
    imageModel: 'gpt-image-2.5',
    imageQuality: 'standard',
  };
  const f = await setup(t, '管理者', undefined, { ai });
  click(f, '#settings');
  await settle();
  assert.equal(f.doc.querySelector('#ai-image-quality').value, 'standard');
  f.doc.querySelector('#ai-image-quality').value = 'high';
  click(f, '#save-settings-bottom');
  await settle();
  const savedSettings = f.calls.filter((c) => c.path === '/api/ai/settings').at(-1).body;
  assert.equal(savedSettings.imageQuality, 'high');

  // Direct one-step apply response skips /apply round-trip.
  f.doc.querySelector('#modal-close').click();
  click(f, '[data-tab="2"]');
  const applyCallsBefore = f.calls.filter((c) => String(c.path).endsWith('/apply')).length;
  f.team.discussion.headline = '新しい見出し';
  f.state.aiResponse = {
    proposal: null,
    applied: true,
    task: 'summarize',
    result: { headline: '1往復で見出し' },
    workshop: (() => {
      const next = structuredClone(view(f.ws, { email: 'admin@example.test', admin: true }));
      next.teams[f.team.id].discussion.headline = '1往復で見出し';
      return next;
    })(),
  };
  click(f, '[data-ai="summarize"]');
  await settle();
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/apply')).length, applyCallsBefore);
  assert.equal(f.doc.querySelector('#headline').value, '1往復で見出し');
});

test('DOM: Genspark接続済みでも設定画面に現在のアカウントと再接続ボタンを出し、切り替え後に表示を更新する', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [{ id: 'genspark-gsk', ready: true, approvalReference: 'Genspark', capabilities: ['questions'] }],
    model: '',
    chatModel: '',
    imageModel: 'gpt-image-2.5',
    imageQuality: 'standard',
  };
  const f = await setup(t, '管理者', undefined, {
    ai,
    credit: { balance: 1200, total: 2000, accountEmail: 'first@example.test', usage: {} },
  });
  // Check /api/me mock in setup returns credit? Let's override fetch for /api/me and login endpoints.
  const baseFetch = f.window.fetch;
  f.window.fetch = async (path, options = {}) => {
    if (path === '/api/me') {
      const r = await baseFetch(path, options);
      const data = await r.json();
      data.credit = { balance: 1200, total: 2000, accountEmail: 'first@example.test', usage: {} };
      return { ok: true, status: 200, json: async () => data };
    }
    if (path === '/api/ai/login/start')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          requestId: 'req-switch',
          authUrl: 'https://www.genspark.ai/auth?code=switch',
          pollMs: 1,
          expiresAt: Date.now() + 60000,
        }),
      };
    if (path === '/api/ai/login/poll')
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'connected',
          ai,
          credit: { balance: 900, total: 1000, accountEmail: 'second@example.test', usage: {} },
        }),
      };
    return baseFetch(path, options);
  };
  f.window.open = () => {};
  f.window.setTimeout = (fn) => {
    fn();
    return 1;
  };
  click(f, '#settings');
  await settle();
  assert.match(f.doc.querySelector('#genspark-account-line').textContent, /first@example\.test/);
  assert.match(f.doc.querySelector('#genspark-browser-login').textContent, /別のGensparkアカウントで接続し直す/);
  click(f, '#genspark-browser-login');
  await settle();
  await settle();
  assert.match(f.doc.querySelector('#genspark-account-line').textContent, /second@example\.test/);
  assert.match(f.doc.querySelector('#genspark-login-status').textContent, /second@example\.test/);
});

test('DOM: ①ワイガヤの会話や画像をAIチャットに引用し、チャット欄へ画像を貼って送信できる', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [{ id: 'genspark-gsk', ready: true, approvalReference: 'Genspark', capabilities: ['questions'] }],
    model: '',
    chatModel: '',
    imageModel: 'gpt-image-2.5',
    imageQuality: 'standard',
  };
  const f = await setup(t, '管理者', undefined, { ai });
  f.team.discussion.transcript = '駅前の駐輪場が足りない\n〔画像:abcd1234〕';
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="0"]');

  // Quote conversation text via #quote-talk-to-chat picker & image directly from ①ワイガヤ.
  assert.ok(f.doc.querySelector('#quote-talk-to-chat'));
  assert.ok(f.doc.querySelector('[data-quote-picture="abcd1234"]'));
  click(f, '#quote-talk-to-chat');
  assert.ok(!f.doc.querySelector('#chat-pane').hidden);
  const firstCheckbox = f.doc.querySelector('[data-pick-quote="0"]');
  firstCheckbox.checked = true;
  click(f, '#apply-talk-quotes');
  assert.equal(f.doc.querySelectorAll('.chat-quote-chip').length, 1);
  click(f, '[data-quote-picture="abcd1234"]');
  assert.equal(f.doc.querySelectorAll('.chat-quote-chip').length, 2);

  // Paste an image into #advice-question.
  assert.ok(f.doc.querySelector('#chat-add-image'));
  assert.ok(f.doc.querySelector('#chat-quote-talk'));
  f.window.URL.createObjectURL = () => 'blob:fake';
  f.window.URL.revokeObjectURL = () => {};
  f.window.Image = class {
    set src(_) {
      this.naturalWidth = 100;
      this.naturalHeight = 80;
      queueMicrotask(() => this.onload?.());
    }
  };
  f.window.HTMLCanvasElement.prototype.getContext = () => ({ fillRect() {}, drawImage() {} });
  f.window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,QUJDREVGRw==';
  const pasteEvent = new f.window.Event('paste', { bubbles: true, cancelable: true });
  pasteEvent.clipboardData = {
    items: [{ type: 'image/png', getAsFile: () => ({ type: 'image/png' }) }],
  };
  f.doc.querySelector('#advice-question').dispatchEvent(pasteEvent);
  await settle();
  assert.equal(f.doc.querySelectorAll('.chat-attach-chip').length, 1);

  f.state.adviceResponse = {
    should_speak: true,
    source: 'ai',
    character: 'kashi',
    bubble_text: '引用と画像を確認しました。',
  };
  f.doc
    .querySelector('#advice-chat-form')
    .dispatchEvent(new f.window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();

  const call = f.calls.filter((c) => c.path.endsWith('/advice') && c.body).at(-1).body;
  assert.equal(call.images.length, 1);
  assert.equal(call.images[0].image, 'QUJDREVGRw==');
  assert.equal(call.quotes.length, 2);
  assert.equal(call.quotes[0].kind, 'text');
  assert.match(call.quotes[0].text, /駅前の駐輪場が足りない/);
  assert.equal(call.quotes[1].kind, 'image');
  assert.equal(call.quotes[1].id, 'abcd1234');
  assert.equal(f.doc.querySelectorAll('.chat-quote-chip').length, 0);
  assert.equal(f.doc.querySelectorAll('.chat-attach-chip').length, 0);
  assert.ok(f.doc.querySelector('.chat-message.chat-user .chat-user-extras'));
  assert.match(f.doc.querySelector('.chat-message.chat-assistant').textContent, /引用と画像を確認しました/);
});

test('DOM: 「会話の整理」は結果を①の記録の末尾とAIチャットに表示し、キーワードを目立たせる', async (t) => {
  const ai = {
    provider: 'genspark-gsk',
    approved: [{ id: 'genspark-gsk', ready: true, approvalReference: 'Genspark', capabilities: ['tidy'] }],
    model: '',
  };
  const f = await setup(t, '管理者', undefined, { ai });
  const text = '受付の**待ち時間**が長いです。\n\n・予約できる\n・<b>通知</b>が届く';
  f.team.discussion.transcript = 'うけつけのまちじかん\n〔会話の整理:aaaa1111bbbb2222〕';
  f.ws.revision++;
  f.state.tidyText = '前に整理した**内容**';
  await f.state.poll();
  click(f, '[data-tab="0"]');
  await settle();
  // An earlier one is read and drawn in the record.
  assert.equal(f.doc.querySelector('#record .record-tidy strong.keyword').textContent, '内容');
  f.state.aiResponse = {
    applied: true,
    result: { text },
    workshop: {
      ...f.ws,
      revision: f.ws.revision + 1,
      teams: {
        ...f.ws.teams,
        [f.team.id]: {
          ...f.team,
          discussion: {
            ...f.team.discussion,
            transcript: f.team.discussion.transcript + '\n〔会話の整理:cccc3333dddd4444〕',
          },
        },
      },
    },
    addedPicture: { id: 'cccc3333dddd4444', kind: '会話の整理' },
  };
  click(f, '#next-advice');
  click(f, '#chat-tidy');
  await settle();
  await settle();
  assert.equal(f.calls.filter((c) => String(c.path).endsWith('/ai')).at(-1).body.task, 'tidy');
  for (const box of [
    f.doc.querySelector('#record [data-tidy="cccc3333dddd4444"]'),
    f.doc.querySelector('#chat-pane .chat-assistant .tidy-body'),
  ]) {
    assert.equal(box.querySelector('strong.keyword').textContent, '待ち時間');
    assert.equal(box.querySelectorAll('li').length, 2);
    assert.equal(box.querySelector('b'), null);
  }
});

test('DOM: iPadでは「編集」ボタンとダブルタップで、マップのトピックの文字を直せる', async (t) => {
  const f = await setup(t);
  click(f, '[data-tab="1"]');
  const node = () => f.doc.querySelector('[data-node="node-1"]');
  const close = async () => {
    f.doc
      .querySelector('#topic-editor')
      .dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await settle();
  };
  node().click();
  await settle();
  click(f, '#edit-fab');
  assert.equal(f.doc.querySelector('#topic-editor').value, '地域のつながり');
  assert.equal(f.doc.activeElement.id, 'topic-editor');
  await close();
  const tap = () => {
    const down = new f.window.Event('pointerdown', { bubbles: true });
    Object.assign(down, { pointerType: 'touch', button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    node().dispatchEvent(down);
    const up = new f.window.Event('pointerup', { bubbles: true });
    Object.assign(up, { pointerId: 1 });
    node().dispatchEvent(up);
    node().click();
  };
  tap();
  assert.equal(f.doc.querySelector('#topic-editor'), null);
  tap();
  assert.equal(f.doc.querySelector('#topic-editor').value, '地域のつながり');
});

test('DOM: 複数の枝を選んでコピーすると、階層と色を保って貼り付けられる', async (t) => {
  const f = await setup(t);
  f.team.nodes.push(
    { id: 'kid', text: '子の項目', parent: 'node-1', group: 2 },
    { id: 'b', text: '別の枝', parent: 'theme', group: 3 },
    { id: 'c', text: '選ばない枝', parent: 'theme', group: 4 },
  );
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="1"]');
  const pick = (id, init) =>
    f.doc
      .querySelector(`[data-node="${id}"]`)
      .dispatchEvent(new f.window.MouseEvent('click', { bubbles: true, ...init }));
  pick('node-1');
  await settle();
  pick('b', { ctrlKey: true });
  await settle();
  assert.deepEqual(
    [...f.doc.querySelectorAll('#mindmap .node.marked')].map((n) => n.dataset.node).sort(),
    ['b', 'kid', 'node-1'],
  );
  let copied;
  const copy = new f.window.Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(copy, 'clipboardData', { value: { setData: (type, v) => (copied = v) } });
  f.doc.querySelector('.map-root').dispatchEvent(copy);
  assert.equal(copied, '地域のつながり\r\n\t子の項目\r\n別の枝');
  f.doc.querySelector('.map-root').click();
  await settle();
  assert.equal(f.doc.querySelectorAll('#mindmap .node.marked').length, 0);
  const paste = new f.window.Event('paste', { bubbles: true, cancelable: true });
  // The system clipboard may change the line ends.
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => copied.replace(/\r/g, '') } });
  f.doc.querySelector('.map-root').dispatchEvent(paste);
  await settle();
  const sent = f.calls.find((c) => c.body?.action === 'pasteOutline').body.payload;
  assert.deepEqual(sent.groups, [f.team.nodes[0].group, 2, 3]);
  assert.equal(sent.anchorId, 'theme');
});

test('DOM: マップの余白をマウスでドラッグすると、囲んだ枝をまとめて選ぶ', async (t) => {
  const f = await setup(t);
  f.team.nodes.push({ id: 'b', text: '別の枝', parent: 'theme', group: 3 });
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="1"]');
  for (const [i, node] of [...f.doc.querySelectorAll('#mindmap [data-node]')].entries())
    node.getBoundingClientRect = () => ({ left: 100, right: 200, top: 100 + i * 50, bottom: 130 + i * 50 });
  const pointer = (target, type, x, y) => {
    const e = new f.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
    Object.assign(e, { pointerType: 'mouse' });
    target.dispatchEvent(e);
  };
  pointer(f.doc.querySelector('.map-stage'), 'pointerdown', 50, 50);
  pointer(f.doc, 'pointermove', 300, 300);
  pointer(f.doc, 'pointerup', 300, 300);
  assert.equal(f.doc.querySelectorAll('#mindmap .node.marked').length, 2);
  assert.equal(f.doc.querySelector('.map-select-box'), null);
  pointer(f.doc.querySelector('.map-stage'), 'pointerdown', 50, 50);
  pointer(f.doc, 'pointerup', 50, 50);
  assert.equal(f.doc.querySelectorAll('#mindmap .node.marked').length, 0);
});

test('DOM: 「複数」で選んだ枝をまとめて削除できる（Deleteキーでも）', async (t) => {
  const f = await setup(t);
  f.team.nodes.push(
    { id: 'kid', text: '子の項目', parent: 'node-1', group: 0 },
    { id: 'b', text: '別の枝', parent: 'theme', group: 0 },
    { id: 'c', text: '残す枝', parent: 'theme', group: 0 },
  );
  f.ws.revision++;
  await f.state.poll();
  click(f, '[data-tab="1"]');
  click(f, '#multi-fab');
  click(f, '[data-node="node-1"]');
  await settle();
  click(f, '[data-node="b"]');
  await settle();
  assert.match(f.doc.querySelector('#mark-bar').textContent, /3件を選択中/);
  click(f, '#mark-delete');
  await settle();
  await settle();
  const sent = f.calls.filter((c) => String(c.path).endsWith('/action')).at(-1);
  assert.equal(sent.body.action, 'deleteNode');
  assert.deepEqual(sent.body.payload.ids, ['node-1', 'b']);
  assert.deepEqual(f.errors.map((e) => e.message), []);
});

test('DOM: マップ案はチェックした項目をまとめてマップに追加できる', async (t) => {
  const f = await setup(t);
  f.state.adviceResponse = {
    should_speak: true,
    source: 'ai',
    character: 'kashi',
    bubble_text: '2つの切り口で分けました。',
    tree: [
      { text: '課題', depth: 0 },
      { text: '待ち時間', depth: 1 },
      { text: '対象外', depth: 0 },
      { text: '対象外の子', depth: 1 },
    ],
  };
  click(f, '[data-tab="0"]');
  click(f, '#next-advice');
  click(f, '[data-quick="maptree"]');
  await settle();
  await settle();
  assert.equal(f.calls.filter((c) => c.path.endsWith('/advice')).at(-1).body.intent, 'maptree');
  const boxes = f.doc.querySelectorAll('.chat-tree input');
  assert.equal(boxes.length, 4);
  boxes[2].checked = false;
  boxes[2].dispatchEvent(new f.window.Event('change', { bubbles: true }));
  assert.equal(f.doc.querySelectorAll('.chat-tree input:checked').length, 2);
  click(f, '[data-add-tree]');
  await settle();
  await settle();
  const sent = f.calls.filter((c) => String(c.path).endsWith('/action')).at(-1);
  assert.equal(sent.body.action, 'pasteOutline');
  assert.equal(sent.body.payload.text, '課題\n\t待ち時間');
  assert.deepEqual(sent.body.payload.groups, [1, 1]);
});
