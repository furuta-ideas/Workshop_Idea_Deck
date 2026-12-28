'use strict';
const $ = (q, root = document) => root.querySelector(q);
const $$ = (q, root = document) => [...root.querySelectorAll(q)];
const esc = (v) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const app = $('#app'),
  modal = $('#modal'),
  modalContent = $('#modal-content');
const build = globalThis.WORKSHOP_BUILD || { version: 'development', builtAt: '未ビルド' };
// Remaining Genspark credits under the e-mail address (administrators only).
const creditLabel = () =>
  me?.credit
    ? `<span class="credit-info" id="credit-info" title="${esc(me.credit.error || (me.credit.at ? '取得 ' + new Date(me.credit.at).toLocaleTimeString('ja-JP') : ''))}">${
        Number.isFinite(me.credit.balance)
          ? creditBar(me.credit)
          : me.credit.error
            ? 'Genspark残高：取得できません'
            : 'Genspark残高：確認中…'
      }</span>`
    : '';
// Remaining credits as a horizontal bar (meter colours: green → amber → red).
function creditBar({ balance, total }) {
  const max = Math.max(balance, Number.isFinite(total) ? total : balance, 1),
    percent = Math.round((balance / max) * 100);
  return `<span class="credit-text">Genspark残り ${Math.round(balance).toLocaleString('ja-JP')}${
    Number.isFinite(total) && total >= balance ? ` / ${Math.round(total).toLocaleString('ja-JP')}` : ''
  } クレジット（${percent}%）</span><meter class="credit-meter" min="0" max="${max}" low="${max * 0.2}" high="${max * 0.5}" optimum="${max}" value="${balance}" aria-label="Gensparkの残りクレジット ${percent}%"></meter>`;
}
const buildLabel = () =>
  `<small class="build-info">ビルド ${esc(build.builtAt)}（日本時間）</small>`;
// The settings button: three sliders. (The gear of earlier versions was drawn unevenly.)
const gearIcon = () =>
  '<svg class="settings-icon" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M4 6h9M19 6h1M4 12h3M13 12h7M4 18h10M20 18h0"/><circle cx="16" cy="6" r="2.5"/><circle cx="10" cy="12" r="2.5"/><circle cx="17" cy="18" r="2.5"/></svg>';
let sidebarCollapsed = false;
try {
  sidebarCollapsed = localStorage.getItem('workshop-sidebar-collapsed') === 'true';
} catch {}
let me,
  ws,
  workshops = [],
  tab = 0,
  teamId,
  selected = null,
  color = 0,
  zoom = 1,
  challenge,
  pending,
  editing = false,
  recording = null,
  toastTimer,
  polling = false;
const drafts = new Map();
// For each draft, the shared text the person started from (see typedChanges).
const draftBases = new Map();
// ?join=<id>: the QR code shown on the projector. Anyone whose email passes the one-time
// code becomes an editor of that workshop.
const joinId = new URL(location.href).searchParams.get('join');
const invitation = new URL(location.href).searchParams.get('workshop') || joinId;
// '/j': the short address on the join screen. Guests type their email and the workshop's
// 6-digit number (already filled in when they came by the QR code).
const joinPath = location.pathname === '/j';
const joinNumber = (new URL(location.href).searchParams.get('c') || '').replace(/\D/g, '').slice(0, 6);
const joining = joinPath || !!joinId;
// Steps (v0.39): 0 ① talk (the record of the discussion) / 1 ② mind map / 2 ③ the deck, the
// outline of the idea and its evaluation (the press release step of earlier versions is part
// of it) / 3 ④ paper prototypes and voting.
const titles = [
  '（発散）ワイガヤ',
  '（収束）マインドマップ',
  '（昇華）アイデアデッキ',
  '（評価）アイデア一覧',
];
const TAB = { talk: 0, map: 1, deck: 2, ideas: 3 };
// The colour theme of each step (the style sheet numbers them from the mind map).
const stepTone = () => (tab === TAB.talk ? 'w' : tab === TAB.ideas ? 3 : tab - 1);
// A picture in the ① record is a line of its own (see server/record.js).
const pictureLine = /^〔(画像|グラレコ|AI画像|ペーパープロト|会話の整理):([a-f0-9]{8,64})〕$/;
const pictureMark = (kind, id) => `〔${kind}:${id}〕`;
function recordParts(text) {
  const parts = [];
  let run = [];
  const flush = () => {
    if (run.join('\n').trim()) parts.push({ text: run.join('\n').replace(/^\n+|\n+$/g, '') });
    run = [];
  };
  for (const line of String(text || '').split('\n')) {
    const m = pictureLine.exec(line.trim());
    if (m) {
      flush();
      parts.push({ kind: m[1], id: m[2] });
    } else run.push(line);
  }
  flush();
  return parts;
}
const TALK_SEGMENT_MS = 60000;
// ① voice log: the microphone session that keeps running across the tabs.
let talk = null;
const adviceStates = new Map();
let mapDragId = null,
  mapConnectId = null,
  recordingStarting = false,
  inlineEdit = null,
  mapObserver = null,
  sessionEntered = false;
const mapCollapsed = new Map();
const cardSorts = new Map();
let voteUiKey = '';
let pendingAudio = null,
  transcribing = false,
  activeAdviceChat = null;
let lastTap = { id: null, at: 0 };
let mapFit = false,
  mapUndoBusy = false,
  pointerDragging = false,
  generationBusy = false;
const advicePhases = ['ideation', 'ideation', 'visualization', 'voting'];
const brand = () =>
  '<div class="brand"><span class="brand-mark" aria-hidden="true"><i></i><i></i><i></i><i></i></span><div><div class="brand-name">アイディアワークショップ支援ツール</div><div class="brand-sub">SMALL INSIGHTS. NEW POSSIBILITIES.</div></div></div>';
function toast(message, error = false) {
  const el = $('#toast');
  (modal.open ? modal : document.body).append(el);
  el.textContent = message;
  el.className = error ? 'error' : '';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 6000);
}
async function api(path, body) {
  const response = await fetch(path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json', 'X-CSRF-Token': me?.csrf || '' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  // A busy or over-quota server answers with an error page instead of data.
  const data = await response.json().catch(() => null);
  if (!data)
    throw Object.assign(
      Error(`サーバーが混み合っているか、利用上限に達しています（${response.status}）。少し待ってください`),
      { status: response.status },
    );
  if (!response.ok) {
    if (response.status === 401 && me) {
      me = null;
      login();
    }
    const error = Error(data.error || '処理に失敗しました');
    error.status = response.status;
    throw error;
  }
  return data;
}
async function apiStream(path, body, onDelta) {
  const response = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-CSRF-Token': me?.csrf || '',
      Accept: 'text/event-stream, application/json',
    },
    body: JSON.stringify(body),
  });
  const contentType = response.headers?.get?.('content-type') || '';
  if (contentType.includes('text/event-stream') && response.body?.getReader) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '',
      finalData = null;
    while (true) {
      const { done, value } = await reader.read();
      if (value) buf += decoder.decode(value, { stream: !done });
      const blocks = buf.split('\n\n');
      buf = done ? '' : blocks.pop() || '';
      for (const block of blocks) {
        let event = 'message',
          dataText = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) dataText += line.slice(5).trim();
        }
        if (!dataText) continue;
        const parsed = JSON.parse(dataText);
        if (event === 'delta' && typeof parsed.delta === 'string') onDelta?.(parsed.delta);
        else if (event === 'done') finalData = parsed;
        else if (event === 'error') throw Error(parsed.error || '処理に失敗しました');
      }
      if (done) break;
    }
    if (!finalData) throw Error('AIから完了応答が届きませんでした');
    return finalData;
  }
  const data = await response.json().catch(() => null);
  if (!data)
    throw Object.assign(
      Error(`サーバーが混み合っているか、利用上限に達しています（${response.status}）。少し待ってください`),
      { status: response.status },
    );
  if (!response.ok) {
    if (response.status === 401 && me) {
      me = null;
      login();
    }
    const error = Error(data.error || '処理に失敗しました');
    error.status = response.status;
    throw error;
  }
  return data;
}
const guarded = (fn) => async (e) => {
  try {
    await fn(e);
  } catch (err) {
    toast(err.message, true);
  }
};
function openDialog(content) {
  modal.classList.remove('qr-modal');
  modalContent.innerHTML = content;
  modal.showModal();
}
$('#modal-close').onclick = () => modal.close();
modal.addEventListener('click', (e) => {
  if (e.target === modal) modal.close();
});
// 班 are added, renamed and deleted by an administrator of a workshop in progress.
const canManageTeams = () => !!me?.admin && writable();
function teamDialog(existing) {
  if (!canManageTeams()) return;
  const only = Object.keys(ws.teams).length <= 1;
  openDialog(
    `<h2>${existing ? '班の名前の変更・削除' : '班を追加'}</h2><form id="team-form"><label for="team-name">班の名前</label><input id="team-name" maxlength="80" required value="${esc(existing?.name || '')}" placeholder="例：B班"><div class="row section-actions"><button class="primary">${existing ? '名前を変更' : '追加する'}</button>${existing ? `<button type="button" id="remove-team" class="danger"${disabled(!only)}>この班を削除</button>` : ''}</div>${existing && only ? '<p class="muted">最後の1班は削除できません。</p>' : ''}</form>`,
  );
  const input = $('#team-name');
  input.focus();
  input.select();
  $('#team-form').onsubmit = guarded(async (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    if (existing && name === existing.name) return modal.close();
    await action(existing ? 'renameTeam' : 'addTeam', existing ? { teamId: existing.id, name } : { name });
    modal.close();
    toast(existing ? `班の名前を「${name}」に変更しました` : `「${name}」を追加しました`);
  });
  if (existing)
    $('#remove-team').onclick = guarded(async () => {
      if (
        !confirm(
          `「${existing.name}」を削除しますか？\nこの班のディスカッションの記録・マインドマップ・デッキ・画像がすべて消え、元に戻せません。`,
        )
      )
        return;
      if (existing.id === teamId) {
        stopTalk();
        stopRecording();
      }
      const latest = await api(`/api/workshops/${ws.id}`);
      ws = await api(`/api/workshops/${ws.id}/action`, {
        action: 'removeTeam',
        payload: { teamId: existing.id },
        revision: latest.revision,
        requestId: crypto.randomUUID(),
      });
      pending = null;
      if (!ws.teams[teamId]) {
        teamId = Object.keys(ws.teams)[0];
        try {
          sessionStorage.setItem('workshop-team:' + ws.id, teamId);
        } catch {}
        selected = null;
        editing = false;
      }
      modal.close();
      render();
      toast(`「${existing.name}」を削除しました`);
    });
}
function team() {
  return ws?.teams[teamId];
}
function writable() {
  return (
    ws?.status === '進行中' &&
    !ws.deleted &&
    (!ws.createAttempt || ws.notion) &&
    !ws.notion?.provisioning &&
    ['管理者', '編集者'].includes(ws.role)
  );
}
function editableTeam() {
  return writable();
}
const disabled = (ok) => (ok ? '' : ' disabled');
function remember() {
  // Only text being typed is kept as a draft; untouched fields must follow the shared data
  // (the ① voice log keeps growing while other tabs are open).
  if (!ws || !team() || !editing) return;
  const fields = $$('[data-draft]');
  if (!fields.length) return;
  // Only the fields this person changed are kept (and later sent): the others must not
  // overwrite what other members of the team write in the meantime.
  const values = {},
    bases = {};
  for (const el of fields)
    if (el.value !== el.defaultValue) {
      values[el.dataset.draft] = el.value;
      bases[el.dataset.draft] = el.defaultValue;
    }
  const key = `${ws.id}/${teamId}/${tab}`;
  drafts.set(key, values);
  draftBases.set(key, bases);
}
function restore() {
  const key = `${ws?.id}/${teamId}/${tab}`,
    values = drafts.get(key);
  if (values)
    $$('[data-draft]').forEach((el) => {
      const name = el.dataset.draft;
      if (values[name] === undefined) return;
      if (draftBases.get(key)?.[name] !== undefined) el.defaultValue = draftBases.get(key)[name];
      el.value = values[name];
    });
}
function forgetDraft(key) {
  drafts.delete(key);
  draftBases.delete(key);
}
function clearDraft() {
  forgetDraft(`${ws.id}/${teamId}/${tab}`);
  editing = false;
}
// After a save: what was sent is no longer a change; anything typed since stays a draft.
function markSaved(sent) {
  const values = { transcript: sent.transcript, headline: sent.headline, who: sent.who, what: sent.what, how: sent.how, pressRelease: sent.pressRelease, evaluation: sent.evaluation };
  sent.features?.forEach((v, i) => {
    if (v !== sent.featuresBase?.[i]) values['feature-' + i] = v;
  });
  for (const step of [TAB.talk, TAB.deck]) {
    const key = `${ws.id}/${teamId}/${step}`,
      draft = drafts.get(key);
    if (!draft) continue;
    for (const [name, value] of Object.entries(values))
      if (value !== undefined && draft[name]?.replace(/\s*\n\s*/g, ' ') === value.replace(/\s*\n\s*/g, ' '))
        delete draft[name];
    if (!Object.keys(draft).length) forgetDraft(key);
  }
  let typing = false;
  for (const el of $$('[data-draft]')) {
    const value = values[el.dataset.draft];
    if (value !== undefined && el.value.replace(/\s*\n\s*/g, ' ') === value.replace(/\s*\n\s*/g, ' '))
      el.defaultValue = el.value;
    else if (el.value !== el.defaultValue) typing = true;
  }
  editing = typing;
  if (typing) remember();
}
// The outline and voice-log fields this person changed on the screen that is open.
function typedChanges() {
  const changes = {};
  for (const el of $$('[data-draft]')) {
    if (el.value === el.defaultValue) continue;
    const name = el.dataset.draft;
    if (name.startsWith('feature-')) continue;
    changes[name] = el.value;
    if (name === 'transcript') changes.transcriptBase = el.defaultValue;
  }
  const lines = [0, 1, 2].map((i) => $('#feature-' + i));
  if (lines.some((el) => el && el.value !== el.defaultValue)) {
    const line = (v) => String(v ?? '').replace(/\s*\n\s*/g, ' ');
    const current = (i) => team().discussion.features?.[i] || '';
    changes.featuresBase = lines.map((el, i) => line(el ? el.defaultValue : current(i)));
    changes.features = lines.map((el, i) => line(el ? el.value : current(i)));
  }
  return changes;
}
async function action(action, payload) {
  const activeWs = ws.id,
    activeTeam = teamId;
  // Workshop-wide settings are refused when anything changed since they were read, and in a
  // busy workshop something always has: read the latest revision just before.
  const revision = ['settings', 'addTeam', 'renameTeam', 'removeTeam'].includes(action)
    ? (await api(`/api/workshops/${ws.id}`)).revision
    : ws.revision;
  const result = await api(`/api/workshops/${ws.id}/action`, {
    action,
    payload,
    revision,
    requestId: crypto.randomUUID(),
  });
  if (ws?.id !== activeWs || teamId !== activeTeam) return result;
  ws = result;
  pending = null;
  if (['clearIdea', 'restoreIdea'].includes(action)) {
    clearDraft();
    forgetDraft(`${ws.id}/${teamId}/${TAB.deck}`);
  } else if (action === 'discussion') markSaved(payload);
  if (action === 'vote' && tab === TAB.map && !inlineEdit) refreshVotingUI(true);
  else renderKeeping();
  scheduleAdvice(
    {
      node: payload.id ? 'card_updated' : 'card_created',
      reparent: 'card_moved',
      reorderTopic: 'card_moved',
      standalone: 'card_moved',
      deleteNode: 'card_deleted',
      deck: 'card_shortlisted',
      discussion: 'visualization_updated',
    }[action] || 'timer_tick',
  );
  return result;
}
async function loadWorkshop(id) {
  remember();
  ws = await api(`/api/workshops/${id}`);
  // Everyone may work in any team; the team last opened in this browser tab comes back.
  let lastTeam = null;
  try {
    lastTeam = sessionStorage.getItem('workshop-team:' + ws.id);
  } catch {}
  teamId = ws.teams[lastTeam]
    ? lastTeam
    : ws.myTeam && ws.teams[ws.myTeam]
      ? ws.myTeam
      : Object.keys(ws.teams)[0];
  selected = null;
  pending = null;
  editing = false;
  try {
    sessionStorage.setItem('workshop-current', ws.id);
  } catch {}
  render();
}
// The screen to project: participants read the QR code, enter their email and the code.
async function showJoinQR() {
  const q = await api(`/api/workshops/${ws.id}/qr-data`);
  const address = q.url.replace(/^https?:\/\//, ''),
    number = `${q.code.slice(0, 3)} ${q.code.slice(3)}`;
  openDialog(
    `<section class="qr-screen join-screen"><h2>ワークショップに参加してください</h2><div class="qr-row"><div class="qr-text"><p class="qr-name">${esc(ws.name)}</p><p class="join-label">① このアドレスを開く</p><p class="join-url">${esc(address)}</p><p class="join-label">② メールアドレスと、この番号を入力する</p><p class="join-code">${esc(number)}</p><p class="join-label">③ メールに届いた4桁の認証コードを入力する</p></div><div class="join-qr"><img src="${q.dataUrl}" alt="参加用QRコード"><span>QRコードをPCに読み取っても開けます</span></div></div></section>`,
  );
  modal.classList.add('qr-modal');
}
// Back to #3, the workshop list.
function closeWorkshop() {
  remember();
  closeAdviceChat();
  stopTalk();
  stopRecording();
  ws = null;
  try {
    sessionStorage.removeItem('workshop-current');
  } catch {}
  render();
}
async function enter() {
  sessionEntered = true;
  me = await api('/api/me');
  workshops = await api('/api/workshops');
  let last = null;
  try {
    last = sessionStorage.getItem('workshop-current');
  } catch {}
  // A login shows the workshop list (#3). An invitation link, or a reload of this browser
  // tab, opens its workshop directly.
  // A guest's session is for one workshop: it opens at once.
  const target =
    workshops.find((w) => w.id === me.scope) ||
    workshops.find((w) => w.id === invitation) ||
    workshops.find((w) => w.id === last);
  if (target) await loadWorkshop(target.id);
  else {
    ws = null;
    render();
  }
}
// #2: the login card (email and one-time code only) on top of the opening picture.
function login() {
  app.dataset.view = 'login';
  sessionEntered = false;
  stopTalk();
  closeAdviceChat();
  ws = null;
  app.innerHTML = `<main class="opening"><section class="login-form opening-card"><span class="eyebrow">LET’S GET STARTED</span><h2>ワークショップへようこそ</h2><p class="muted">${joinPath ? 'メールアドレスと、会場に表示されているワークショップの番号を入力してください。メールに短い認証コードが届きます。' : joinId ? 'メールアドレスを入力すると、認証コードが届きます。コードを入力すると参加できます。' : invitation ? '招待されたワークショップの登録メールで参加してください。' : '登録済みのメールアドレスでログインしてください。'}</p><form id="login-form"><label for="email">メールアドレス</label><input id="email" type="email" autocomplete="username" placeholder="name@example.com" required maxlength="254">${joinPath ? `<label for="ws-code">ワークショップの番号（6桁）</label><input id="ws-code" class="ws-code" inputmode="numeric" autocomplete="off" pattern="[0-9 ]{6,7}" maxlength="7" placeholder="123456" required value="${esc(joinNumber)}">` : ''}<div id="otp-field" hidden><label for="otp" id="otp-label">メールに届いた6桁の認証コード</label><input id="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6"></div><div id="login-error" class="error" role="alert"></div><button class="primary" id="login-submit">認証コードを送信</button></form><div id="demo-area"></div>${joinPath ? '<a class="text-button login-switch" href="/">管理者・登録済みの方のログインはこちら</a>' : ''}${buildLabel()}<p class="login-foot">${joining ? '認証後24時間は、同じブラウザーならそのまま入れます。' : '認証後24時間は、同じメールアドレスなら認証コードなしで入れます。<br>登録のないメールアドレスは利用できません。参加登録についてはファシリテーターへご連絡ください。'}</p></section></main>`;
  challenge = null;
  $('#login-form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('#login-submit');
    btn.disabled = true;
    $('#login-error').textContent = '';
    try {
      if (!challenge) {
        const result = await api(joining ? '/api/join/start' : '/api/auth/start', {
          email: $('#email').value,
          ...(joinPath
            ? { code: $('#ws-code').value.replace(/\D/g, '') }
            : { workshopId: invitation }),
        });
        // Within 24 hours of an OTP login on this browser, no new code is needed.
        if (result.trusted) {
          me = { csrf: result.csrf };
          await enter();
          return;
        }
        challenge = result.challenge;
        $('#otp-field').hidden = false;
        $('#email').readOnly = true;
        if ($('#ws-code')) $('#ws-code').readOnly = true;
        // A guest's code is 4 digits; an admin's address keeps 6.
        const digits = result.digits || 6;
        $('#otp-label').textContent = `メールに届いた${digits}桁の認証コード`;
        $('#otp').maxLength = digits;
        $('#otp').pattern = `[0-9]{${digits}}`;
        btn.textContent = '認証して参加';
        $('#otp').required = true;
        $('#otp').focus();
        toast(result.message);
      } else {
        const done = await api(joining ? '/api/join/verify' : '/api/auth/verify', {
          challenge,
          code: $('#otp').value,
        });
        // A guest goes straight into the workshop they joined.
        if (done.workshopId)
          try {
            sessionStorage.setItem('workshop-current', done.workshopId);
          } catch {}
        await enter();
      }
    } catch (err) {
      $('#login-error').textContent = err.message;
    } finally {
      btn.disabled = false;
    }
  };
  api('/api/health')
    .then((h) => {
      if (!$('#login-form')) return;
      if (h.demo) {
        $('#login-form').hidden = true;
        $('.login-form > p.muted').textContent =
          '現在は体験モードです。下の参加ボタンを選んでください。メールアドレスや認証コードは不要です。';
        $('.login-foot').textContent =
          'OTPメールは送信されません。実際のメール認証には、送信元の接続設定が必要です。';
        $('#demo-area').innerHTML =
          '<div class="demo-panel"><strong>体験モードで参加</strong><p class="muted">メールは送信しません。本番認証・Notion・AI送信は無効です。</p><div class="row"><button data-demo="admin">管理者</button><button data-demo="editor">編集者</button><button data-demo="viewer">閲覧者</button></div></div>';
        $$('[data-demo]').forEach(
          (b) =>
            (b.onclick = guarded(async () => {
              await api('/api/demo', { email: `${b.dataset.demo}@example.test` });
              await enter();
            })),
        );
      } else if (!h.auth?.emailOtpReady) {
        $('#login-submit').disabled = true;
        $('#login-error').textContent =
          'OTPメールの送信設定がありません。管理者がメール送信元を設定してからご利用ください。';
      }
    })
    .catch(() => {});
}
// #3: the workshops this account can open, and the create button, on the opening picture.
const shelfOpen = { archived: false, deleted: false };
function workshopList() {
  app.dataset.view = 'list';
  const state = emptyWorkshopCopy();
  const icon = {
    archive:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M3 5h18v4H3zM5 9v10h14V9M10 13h4"/></svg>',
    restore:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5"/></svg>',
  };
  // Admins can put a workshop away (archive), delete it, bring it back, or remove it for good.
  const tools = (w) => {
    if (!me.admin) return '';
    const button = (state, label, body, extra = '') =>
      `<button type="button" class="card-tool${extra}" data-shelf="${state}" data-shelf-id="${esc(w.id)}" data-shelf-name="${esc(w.name)}" title="${label}" aria-label="${esc(w.name)}を${label}">${body}</button>`;
    return `<div class="card-tools">${
      w.deleted
        ? button('active', '元に戻す', icon.restore) + button('purge', '完全に削除', '✕', ' danger')
        : w.archived
          ? button('active', '一覧に戻す', icon.restore) + button('deleted', '削除', '✕', ' danger')
          : button('archived', 'アーカイブに移す', icon.archive) + button('deleted', '削除', '✕', ' danger')
    }</div>`;
  };
  const card = (w) =>
    `<div class="workshop-item"><button class="workshop-card${w.deleted ? ' deleted' : ''}" data-open-workshop="${esc(w.id)}" title="${esc(w.name)}"><span class="workshop-thumb" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i>${w.deleted ? '' : `<img data-thumb alt="" loading="lazy" src="/api/workshops/${encodeURIComponent(w.id)}/thumb?t=${Math.floor(Date.now() / 60000)}">`}</span><strong>${esc(w.name)}</strong><small>${esc([w.deleted ? '削除済み' : w.archived ? 'アーカイブ' : w.status, w.role, w.endDate ? '期限 ' + w.endDate : ''].filter(Boolean).join(' · '))}</small></button>${tools(w)}</div>`;
  const active = workshops.filter((w) => !w.deleted && !w.archived),
    archived = workshops.filter((w) => !w.deleted && w.archived),
    deleted = workshops.filter((w) => w.deleted);
  const shelf = (title, key, list) =>
    list.length
      ? `<details class="workshop-shelf" data-shelf-section="${key}"${shelfOpen[key] ? ' open' : ''}><summary>${title}（${list.length}）</summary><div class="workshop-grid">${list.map(card).join('')}</div></details>`
      : '';
  app.innerHTML = `<main class="opening"><section class="workshop-list"><header class="list-head"><div><h1>${me.admin ? '新しいワークショップを始める' : 'ワークショップに参加する'}</h1><p class="muted">${esc(me.email)}${me.demo ? '（ローカル体験モード）' : ''}</p></div>${me.admin ? '<button id="new-workshop" class="primary">＋ 作成</button>' : ''}</header><h2>ワークショップを再開する</h2>${
    active.length
      ? `<div class="workshop-grid">${active.map(card).join('')}</div>`
      : `<div class="empty"><strong>${workshops.length ? '使用中のワークショップはありません' : state[0]}</strong>${workshops.length ? '下のアーカイブ・削除済みから戻すか、「＋ 作成」で始められます。' : state[1]}</div>`
  }${shelf('アーカイブ', 'archived', archived)}${shelf('削除済み', 'deleted', deleted)}${buildLabel()}</section></main>`;
  if ($('#new-workshop')) $('#new-workshop').onclick = newWorkshopDialog;
  // No picture yet (empty workshop, or one that may not be opened): the placeholder shows.
  $$('[data-thumb]').forEach((img) => img.addEventListener('error', () => img.remove()));
  $$('[data-open-workshop]').forEach(
    (b) => (b.onclick = guarded(() => loadWorkshop(b.dataset.openWorkshop))),
  );
  $$('[data-shelf-section]').forEach((d) =>
    d.addEventListener('toggle', () => (shelfOpen[d.dataset.shelfSection] = d.open)),
  );
  $$('[data-shelf]').forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        const to = b.dataset.shelf,
          name = b.dataset.shelfName;
        if (
          to === 'deleted' &&
          !confirm(`「${name}」を削除しますか？\n「削除済み」に移り、あとで元に戻せます。`)
        )
          return;
        if (
          to === 'purge' &&
          !confirm(`「${name}」を完全に削除しますか？\nマップ・記録・画像がすべて消え、元に戻せません。`)
        )
          return;
        await api(`/api/workshops/${encodeURIComponent(b.dataset.shelfId)}/shelf`, { state: to });
        workshops = await api('/api/workshops');
        render();
        toast(
          {
            archived: 'アーカイブに移しました',
            deleted: '削除済みに移しました（元に戻せます）',
            active: '一覧に戻しました',
            purge: '完全に削除しました',
          }[to],
        );
      })),
  );
}
function render() {
  if (!me) {
    login();
    return;
  }
  if (!ws) {
    workshopList();
    return;
  }
  const t = team();
  app.dataset.view = 'workspace';
  app.innerHTML = `<header class="topbar">${brand()}${ws ? `<nav class="tabbar tab-tone-${stepTone()}" aria-label="ワークショップのステップ" role="tablist">${titles.map((s, i) => `<button class="tab ${i === tab ? 'active' : ''}" data-tab="${i}" role="tab" aria-selected="${i === tab}" aria-controls="step-content"><span class="step">${['①', '②', '③', '④', '⑤'][i]}</span><span class="tab-name">${esc(s).replace('（', '<span class="tab-detail">（').replace('）', '）</span>')}</span>${i === 0 ? `<i class="rec-dot" title="録音中"${talk ? '' : ' hidden'}></i>` : ''}</button>`).join('')}</nav>` : ''}<div class="workspace-identity"><span class="identity">${esc(me.email)}</span>${creditLabel()}${buildLabel()}${me.admin ? `<button id="settings" class="icon" aria-label="管理者設定">${gearIcon()}</button>` : ''}</div></header>${me.demo ? '<div class="warning">ローカル体験モード — 体験用データを別フォルダーに保存しています。本番認証・Notion・AI送信は無効です。</div>' : ''}<div class="shell${sidebarCollapsed ? ' sidebar-collapsed' : ''}"><aside class="sidebar"><div class="sidebar-tools"><button id="to-list" class="toolbar-icon" title="ワークショップ一覧へ戻る" aria-label="ワークショップ一覧へ戻る"${me.scope ? ' hidden' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/></svg></button><button id="toggle-sidebar" class="sidebar-toggle" aria-label="${sidebarCollapsed ? 'メニューを展開' : 'メニューを折りたたむ'}" aria-expanded="${!sidebarCollapsed}" title="${sidebarCollapsed ? 'メニューを展開' : 'メニューを折りたたむ'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M4 4h16v16H4zM9 4v16m6-12-3 4 3 4"/></svg></button></div><div class="workspace-tag" title="${esc(ws.theme || ws.name)}">${esc(ws.name)}</div>${me.admin && !me.demo ? '<button id="show-qr" class="text-button to-list">▦ 参加方法を表示</button>' : ''}<div class="sidebar-teams" id="sidebar-teams"${canManageTeams() ? ' data-manage title="空いているところをクリックすると、班を追加できます"' : ''}><label>班</label><div class="team-switch">${
    Object.values(ws?.teams || {})
      .map(
        (t, i) =>
          `<button data-team="${esc(t.id)}" title="${esc(t.name)}${t.id === teamId && canManageTeams() ? '（クリックで名前の変更・削除）' : ''}" class="${t.id === teamId ? 'active' : ''}"><span><i class="team-dot"></i>${esc(t.name)}</span>${t.id === teamId && canManageTeams() ? '<i class="team-edit" aria-hidden="true">✎</i>' : ''}</button>`,
      )
      .join('') || '<p class="muted">班の設定をお待ちください</p>'
  }</div>${canManageTeams() ? '<p class="team-hint" aria-hidden="true">＋ 空いているところをクリックして班を追加</p>' : ''}</div><div class="sidebar-foot">${me.notion?.enabled ? `<span class="connection" id="export-status">${exportStatus()}</span>` : `<span class="connection">● ${connectionLabel()}</span>`}</div></aside><main class="main" data-step="${stepTone()}">${ws ? `${!writable() ? '<div class="notice meta-badges">閲覧モードです。進行中のワークショップで編集権限があるときに操作できます。</div>' : ''}${me.admin && ws.notion?.conflict ? '<div class="warning meta-badges">Notionとの更新競合があります。管理者設定から解決してください。</div>' : ''}${teamNotice()}${ws.notion?.provisioning ? '<div class="notice">Notionのワークショップテンプレートを準備しています。完了すると自動でマップを表示します。</div>' : ''}${ws.creationError ? `<div class="warning">${esc(ws.creationError)}</div>` : ''}<div id="sync-banner"></div><section id="step-content" role="tabpanel">${t || tab === TAB.ideas ? stepContent() : '<div class="empty"><strong>班の設定をお待ちください</strong>管理者は、左の「班」の空いているところをクリックして作成できます。</div>'}</section>${t ? adviceView() : ''}` : ''}</main></div>`;
  $('#toggle-sidebar').onclick = guarded(async () => {
    if (inlineEdit && !(await commitInline())) return;
    sidebarCollapsed = !sidebarCollapsed;
    try {
      localStorage.setItem('workshop-sidebar-collapsed', String(sidebarCollapsed));
    } catch {}
    render();
    requestAnimationFrame(() => {
      if (mapFit) fitMap();
      else updateMapStage();
    });
  });
  if (me.admin) $('#settings').onclick = guarded(settings);
  if ($('#show-qr')) $('#show-qr').onclick = guarded(showJoinQR);
  // 班: an administrator adds one by clicking the empty part of the list, and renames or
  // deletes the open one by clicking its name.
  if (canManageTeams())
    $('#sidebar-teams').onclick = guarded(async (e) => {
      if (e.target.closest('[data-team]')) return;
      if (inlineEdit && !(await commitInline())) return;
      teamDialog();
    });
  $('#to-list').onclick = guarded(async () => {
    if (inlineEdit && !(await commitInline())) return;
    if (talk && !confirm('録音を停止して、ワークショップ一覧に戻りますか？')) return;
    closeWorkshop();
  });
  $$('[data-team]').forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        if (inlineEdit && !(await commitInline())) return;
        if (b.dataset.team === teamId && canManageTeams()) return teamDialog(team());
        if (talk && b.dataset.team !== teamId && !confirm('録音を停止して、班を切り替えますか？'))
          return;
        remember();
        if (b.dataset.team !== teamId) stopTalk();
        stopRecording();
        mapConnectId = null;
        teamId = b.dataset.team;
        try {
          sessionStorage.setItem('workshop-team:' + ws.id, teamId);
        } catch {}
        selected = null;
        editing = false;
        render();
      })),
  );
  $$('[data-tab]').forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        if (inlineEdit && !(await commitInline())) return;
        remember();
        stopRecording();
        mapConnectId = null;
        tab = Number(b.dataset.tab);
        editing = false;
        render();
      })),
  );
  if (t || tab === TAB.ideas) {
    bindStep();
    restore();
    // ① is drawn from the record, with what was being typed put back into it.
    if (tab === TAB.talk) {
      renderRecord();
      if (talk && $('#record')) $('#record').scrollTop = $('#record').scrollHeight;
    }
    $$('[data-draft]').forEach((el) =>
      el.addEventListener('input', () => {
        editing = true;
        remember();
      }),
    );
  }
  bindAdvice();
  scheduleAdvice('phase_entered');
  bindContentStatus();
  showPending();
  updateClocks();
}
function contentStatus() {
  if (!ws?.notion) return '';
  const s = ws.documentSync || {},
    problem = s.error || s.readError,
    time = (ms) => new Date(ms).toLocaleTimeString('ja-JP'),
    label = s.error
      ? s.retryable && s.retryAt
        ? `Notionに一時的に接続できません。${time(s.retryAt)}ごろ自動で再送します（編集は続けられます）`
        : 'Notionへの記録に失敗しました：' + esc(s.error)
      : s.readError
        ? 'Notionの履歴を読み込めません：' + esc(s.readError)
        : s.syncing
          ? '● Notionの「ワークショップの記録」へ書き込み中・編集は続けられます'
          : s.queued
            ? '● Notionへの書き出し待ち'
            : s.at
              ? `● 最終記録 ${time(s.at)}（「エクスポート」を押すと、変わった部分だけを「ワークショップの記録」に上書きします）`
              : '● この画面の下の「エクスポート」を押したときだけ、Notionの「ワークショップの記録」に書き出します';
  return `<div class="content-status ${problem ? 'content-warning' : ''}" role="status"><span>${label} </span><a href="https://www.notion.so/${ws.notion.pageId.replaceAll('-', '')}" target="_blank" rel="noopener">記録を開く ↗</a>${problem ? '<button id="retry-content-sync">同期を再試行</button>' : ''}</div>`;
}
let mapActivityTimer,
  lastMapActivitySent = 0;
function noteMapActivity() {
  if (!ws?.notion || !ws.documentSync?.queued || !editableTeam()) return;
  clearTimeout(mapActivityTimer);
  const activeWs = ws.id,
    activeTeam = teamId;
  mapActivityTimer = setTimeout(
    async () => {
      if (
        ws?.id !== activeWs ||
        teamId !== activeTeam ||
        !ws.documentSync?.queued ||
        !editableTeam()
      )
        return;
      lastMapActivitySent = Date.now();
      try {
        await api(`/api/workshops/${activeWs}/content-activity`, { teamId: activeTeam });
      } catch (e) {
        if (e.status === 409) noteMapActivity();
      }
    },
    Math.max(0, 1000 - (Date.now() - lastMapActivitySent)),
  );
}
for (const event of ['input', 'keydown', 'pointerdown', 'dragstart', 'dragover', 'drop', 'dragend'])
  app.addEventListener(
    event,
    (e) => {
      if (e.target.closest('.map-panel')) noteMapActivity();
    },
    true,
  );
function bindContentStatus() {
  if ($('#retry-content-sync'))
    $('#retry-content-sync').onclick = guarded(async () => {
      ws = await api(`/api/workshops/${ws.id}/content-sync`, {});
      render();
    });
  if ($('#reload-content-sync'))
    $('#reload-content-sync').onclick = guarded(async () => {
      if (
        ws.documentSync?.pending &&
        !confirm('未同期内容をバックアップし、Notionの内容を採用しますか？')
      )
        return;
      ws = await api(`/api/workshops/${ws.id}/content-sync`, { reload: true });
      render();
    });
}
function emptyWorkshopCopy() {
  const state = me.notion.state || (me.notion.enabled ? 'pending' : 'unconfigured');
  return me.demo
    ? ['ワークショップを作成しましょう', '現在はローカル体験モードです。']
    : state === 'unconfigured'
      ? [
          'Notion連携が未設定です',
          'ワークショップ一覧と参加者の権限を、まだ読み込めていません。管理者によるNotion接続設定が必要です。',
        ]
      : state === 'pending'
        ? [
            'Notionと同期しています',
            'ワークショップ一覧と参加者の権限を確認しています。接続後は自動で表示を更新します。',
          ]
        : ['error', 'stale'].includes(state)
          ? [
              'Notionの接続を確認してください',
              '一覧と権限を再確認できません。接続設定・ページの共有権限・同期結果を管理者に確認してください。',
            ]
          : [
              '表示可能なワークショップがありません',
              '参加登録・ワークショップの状態・期限を管理者に確認してください。',
            ];
}
// Save text typed but not saved yet: on the open step, and drafts left on ① (the voice log
// typed by hand) and ④ (the outline) of this team. Nothing is sent when nothing was typed.
async function saveTypedText() {
  if (!ws || !team() || !editableTeam()) return;
  const draft = (step) => drafts.get(`${ws.id}/${teamId}/${step}`);
  const base = (step, name) => draftBases.get(`${ws.id}/${teamId}/${step}`)?.[name];
  const open = (tab === TAB.talk && $('#transcript')) || (tab === TAB.deck && $('#discussion-form'));
  const payload = open && editing ? typedChanges() : {};
  const outline = tab === TAB.deck && open ? null : draft(TAB.deck);
  if (outline) {
    for (const key of ['headline', 'who', 'what', 'how', 'pressRelease', 'evaluation'])
      if (outline[key] !== undefined) payload[key] = outline[key];
    if ([0, 1, 2].some((i) => outline['feature-' + i] !== undefined)) {
      const line = (v) => String(v ?? '').replace(/\s*\n\s*/g, ' ');
      const current = (i) => team().discussion.features?.[i] || '';
      payload.featuresBase = [0, 1, 2].map((i) => line(base(TAB.deck, 'feature-' + i) ?? current(i)));
      payload.features = [0, 1, 2].map((i) => line(outline['feature-' + i] ?? payload.featuresBase[i]));
    }
  }
  if (!(tab === 0 && open) && draft(0)?.transcript !== undefined) {
    payload.transcript = draft(0).transcript;
    payload.transcriptBase = base(0, 'transcript');
  }
  if (!Object.keys(payload).length) return;
  await action('discussion', { teamId, ...payload });
}
// What the last 「Notionへエクスポート」 did.
function exportStatus() {
  const d = ws?.documentSync || {},
    time = (ms) => new Date(ms).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  if (d.syncing || d.queued) return d.error ? `● 再送待ち：${esc(d.error)}` : '● Notionへ書き出し中…';
  if (d.error) return `● 書き出しに失敗：${esc(d.error)}`;
  return d.at ? `● ${time(d.at)} に書き出し済み` : '● まだ書き出していません';
}
function connectionLabel() {
  if (me.demo) return 'ローカル体験モード';
  return (
    {
      unconfigured: 'Notion未接続',
      pending: 'Notion接続あり',
      error: 'Notion接続あり（前回の同期は失敗）',
      stale: 'Notion接続あり',
      ready: 'Notion接続あり',
    }[me.notion.state] || (me.notion.enabled ? 'Notion連携あり' : 'Notion未接続')
  );
}
function stepContent() {
  if (tab === 0) return talkView();
  if (tab === 1) return mapView();
  if (tab === 2) return cardDeckView();
  return ideaView();
}
function mapNodes() {
  const nodes = [...team().nodes];
  if (inlineEdit?.isNew && inlineEdit.wsId === ws.id && inlineEdit.teamId === teamId) {
    const draft = {
      id: inlineEdit.id,
      text: inlineEdit.text,
      parent: inlineEdit.parent,
      group: inlineEdit.group,
    };
    const anchor = nodes.findIndex((n) => n.id === inlineEdit.anchorId);
    if (anchor < 0) nodes.push(draft);
    else {
      const descendants = new Set([inlineEdit.anchorId]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const n of nodes)
          if (descendants.has(n.parent) && !descendants.has(n.id)) {
            descendants.add(n.id);
            changed = true;
          }
      }
      let at = anchor;
      nodes.forEach((n, i) => {
        if (descendants.has(n.id)) at = i;
      });
      nodes.splice(at + 1, 0, draft);
    }
  }
  return nodes;
}
function collapsedTopics() {
  const key = adviceKey();
  if (!mapCollapsed.has(key)) mapCollapsed.set(key, new Set());
  return mapCollapsed.get(key);
}
function descendantCount(id, nodes = team().nodes) {
  if (id === 'theme') return nodes.length;
  const visited = new Set();
  let frontier = [id];
  while (frontier.length) {
    const next = [];
    for (const n of nodes)
      if (frontier.includes(n.parent) && !visited.has(n.id)) {
        visited.add(n.id);
        next.push(n.id);
      }
    frontier = next;
  }
  return visited.size;
}
// ②: the background colours a topic can be given (0: none). The text keeps its dark colour,
// and each of these is light enough for it to read well.
const topicTones = [
  [0, 'なし'],
  [1, '緑'],
  [2, 'オレンジ'],
  [3, '青'],
  [4, '紫'],
  [5, 'ピンク'],
];
function mapView() {
  const t = team(),
    nodes = mapNodes(),
    closed = collapsedTopics(),
    canEdit = editableTeam();
  const topic = (n, depth) => {
    const edit = inlineEdit?.id === n.id;
    return `<div class="topic-box depth-${Math.min(4, depth)}"><${edit ? 'input' : 'button'} class="node ${selected === n.id ? 'selected' : ''} ${edit ? 'topic-editor' : ''}${!edit && isImageTopic(n) ? ' image-node' : ''}${n.group ? ` tone-${n.group}` : ''}" ${edit ? `id="topic-editor" value="${esc(inlineEdit.text)}" maxlength="500" aria-label="トピックを編集"` : `data-node="${n.id}" data-map-target="${n.id}" draggable="${canEdit}" title="ダブルクリックで編集。Enterで同じ階層、Insertで子トピック"`} data-depth="${depth}" data-topic-id="${n.id}">${edit ? '' : isImageTopic(n) ? `<img class="node-picture" src="${topicImageUrl(n)}" alt="貼り付けた画像" draggable="false"${n.image.w && n.image.h ? ` width="${n.image.w}" height="${n.image.h}"` : ''}></button>` : `<span>${esc(n.text)}</span></button>`}${edit ? '' : nodes.some((c) => c.parent === n.id) ? `<button class="topic-toggle" data-collapse="${n.id}" aria-label="${esc(n.text)}を${closed.has(n.id) ? '展開' : '折り畳む'}" aria-expanded="${!closed.has(n.id)}">${closed.has(n.id) ? descendantCount(n.id, nodes) : '−'}</button>` : ''}${edit ? '' : `<span class="topic-votes" data-topic-votes="${n.id}">${topicVoteContents(n)}</span>`}${!edit && n.image && !isImageTopic(n) ? `<button type="button" class="topic-image" data-topic-image="${n.id}" title="クリックで拡大"><img src="${topicImageUrl(n)}" alt="${esc(n.text)}の画像"${n.image.w && n.image.h ? ` width="${n.image.w}" height="${n.image.h}"` : ''}></button>` : ''}</div>`;
  };
  const branch = (parent, depth = 1) => {
    if (depth > 500) return '';
    const children = nodes.filter((n) =>
      parent === 'theme' ? n.parent === parent || n.parent === null : n.parent === parent,
    );
    if (!children.length) return '';
    return `<ul class="branches">${children.map((n) => `<li class="tree-item">${topic(n, depth)}${closed.has(n.id) ? '' : branch(n.id, depth + 1)}</li>`).join('')}</ul>`;
  };
  const rootEdit = inlineEdit?.id === 'theme';
  const fab = (id, label, title, icon) =>
    `<button type="button" id="${id}" title="${title}" aria-label="${title}">${icon}<span>${label}</span></button>`;
  const svg = (body) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  return `<div class="map-layout"><div class="panel map-panel"><div class="panel-title"><h3>マインドマップ <span class="muted">${esc(t.name)} · ${t.nodes.length} 項目</span></h3><div class="board-actions"><span class="map-tools-off" hidden><button id="move-topic-up" class="toolbar-icon" title="上へ移動" aria-label="トピックを上へ移動"${disabled(canEdit && !!selected && selected !== 'theme')}>↑</button><button id="move-topic-down" class="toolbar-icon" title="下へ移動" aria-label="トピックを下へ移動"${disabled(canEdit && !!selected && selected !== 'theme')}>↓</button><button id="new-topic" class="text-button"${disabled(canEdit)}>＋ トピック</button><button id="undo-map" class="text-button" title="マップ操作を取り消す（Ctrl＋Z・最大20操作）"${disabled(canEdit && !mapUndoBusy)}>↶ 元に戻す</button><button id="copy-outline" class="text-button" title="選択した枝をコピー（Ctrl＋C）">コピー</button><button id="paste-outline" class="text-button" title="階層を保って貼り付け（Ctrl＋V）"${disabled(canEdit)}>貼り付け</button><button id="map-record" class="toolbar-icon ${recording?.destination === 'map' ? 'is-recording' : ''}" aria-label="${recording?.destination === 'map' ? '音声入力を停止' : 'マイクで音声入力'}" title="音声入力"${disabled(canEdit)}>${micIcon()}</button><button id="topic-actions" class="toolbar-icon" aria-label="トピックの操作" title="選択中のトピックを操作"${disabled(canEdit && !!selected)}>⋯</button></span><button id="collapse-all" class="text-button">全て折り畳む</button><button id="expand-all" class="text-button">全て展開</button><button id="zoom-out" class="text-button" aria-label="縮小">−</button><span id="zoom-label">${Math.round(zoom * 100)}%</span><button id="fit-map" class="toolbar-icon" aria-label="画面サイズに合わせて全トピックを表示" title="画面サイズに合わせる"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5M7 7h10v10H7z"/></svg></button><button id="zoom-in" class="text-button" aria-label="拡大">＋</button></div></div>
  <div class="map-scroll" data-map-zone="detach"><div class="map-stage" id="map-stage"><div class="mindmap" id="mindmap"><svg id="map-links" class="map-links" aria-hidden="true"></svg><div class="connected-map"><div class="topic-box central-topic">${rootEdit ? `<input id="topic-editor" class="map-root topic-editor" value="${esc(inlineEdit.text)}" maxlength="500" aria-label="中心トピックを編集">` : `<button class="map-root ${selected === 'theme' ? 'selected' : ''}" data-map-target="theme" title="ダブルクリックで中心トピックを編集">${esc(t.rootText || ws.theme)}</button>`}${nodes.some((n) => n.parent === 'theme' || n.parent === null) ? `<button class="topic-toggle" data-collapse="theme" aria-label="中心トピックを${closed.has('theme') ? '展開' : '折り畳む'}" aria-expanded="${!closed.has('theme')}">${closed.has('theme') ? descendantCount('theme', nodes) : '−'}</button>` : ''}</div>${closed.has('theme') ? '' : branch('theme')}</div></div></div></div>${
    canEdit
      ? `<div class="map-add" role="group" aria-label="選んだトピックの操作"><button type="button" id="unpin-fab" class="fab-mini" title="選んだトピックへの自分の票を1票取り消す" aria-label="選んだトピックへの自分の票を1票取り消す" hidden>−1</button>${fab('pin-fab', 'PIN', '選んだトピックに投票する（押すたびに1票）', svg('<path d="M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Z"/><path d="M12 14v7"/>'))}${fab('color-fab', '色', '選んだトピックの背景色を変える', svg('<path d="M12 3a9 9 0 1 0 0 18c1.2 0 2-.9 2-2 0-1.3-1-1.7-1-2.8 0-.8.7-1.5 1.6-1.5H17a4 4 0 0 0 4-4c0-4.2-4-7.7-9-7.7Z"/><circle cx="7.6" cy="11.6" r="1.1" fill="currentColor"/><circle cx="10.6" cy="7.6" r="1.1" fill="currentColor"/><circle cx="15.4" cy="7.9" r="1.1" fill="currentColor"/>'))}${fab('edit-fab', '編集', '選んだトピックの文字を編集（F2・ダブルタップ）', svg('<path d="M4 20l1-4L16 5l3 3L8 19l-4 1Z"/><path d="M14 7l3 3"/>'))}${fab('multi-fab', '複数', '複数の項目を選んで、まとめて削除・コピー', svg('<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/><path d="M14 7l2 2 4-4M4 17l2 2 4-4"/>'))}${fab('add-sibling-fab', '並列', '同じ階層に追加（Enter）', svg('<rect x="2" y="3" width="12" height="6" rx="2"/><rect x="2" y="15" width="12" height="6" rx="2" fill="currentColor" fill-opacity=".3"/><path d="M19.5 15v6M16.5 18h6"/>'))}${fab('add-child-fab', '子', '子トピックを追加（Insert）', svg('<rect x="2" y="3" width="9" height="6" rx="2"/><path d="M6.5 9v8h3.5"/><rect x="10" y="14" width="9" height="6" rx="2" fill="currentColor" fill-opacity=".3"/><path d="M19 3v6M16 6h6"/>'))}<div class="color-pop" id="color-pop" role="group" aria-label="背景色" hidden>${topicTones.map(([group, label]) => `<button type="button" class="tone-swatch tone-${group}" data-tone="${group}" title="${label}" aria-label="背景色：${label}">${group ? '' : '<span aria-hidden="true">なし</span>'}</button>`).join('')}</div></div>`
      : ''
  }<div class="map-help" role="status">${mapConnectId ? '接続先をクリックしてください' : 'ダブルクリック／ダブルタップ／「編集」：文字を編集 · Enter：同階層 · Insert：子 · Delete：枝ごと削除 · Ctrl＋Z：取り消し · ドラッグ：移動 · Ctrl＋クリック／余白をドラッグで囲む／「複数」：複数選択してまとめて削除 · Ctrl＋C：子ごとコピー · 右クリック／長押し：メニュー · PIN：選んだトピックに投票 · Ctrl＋V：選んだトピックの子に画像を貼り付け'}</div></div></div>`;
}
function topicActionsDialog() {
  if (!editableTeam() || !selected) return;
  const node = team().nodes.find((n) => n.id === selected),
    root = selected === 'theme';
  if (!node && !root) return;
  const mine = node ? ws.votes.cards.mine[node.id] || 0 : 0;
  openDialog(
    `<h2>トピックの操作</h2><p>${esc(root ? team().rootText || ws.theme : node.text)}</p><div class="topic-menu"><button id="edit-topic">文字を編集（F2）</button><button id="add-sibling">同階層を追加（Enter）</button><button id="add-child-topic">子を追加（Insert）</button>${root ? '' : `<button id="vote-topic">投票する（PIN）</button>${mine ? `<button id="unvote-topic">自分の票を1票取り消す（いま${mine}票）</button>` : ''}<button id="connect-node">接続先を選ぶ</button><button id="detach-node">枝ごと切り離す</button><button id="delete-node" class="danger">削除（Delete）</button><div class="colors">${topicTones.map(([group, label]) => `<button class="color tone-swatch tone-${group}" data-topic-color="${group}" aria-label="背景色：${label}" title="${label}" aria-pressed="${(node.group || 0) === group}"></button>`).join('')}</div>`}</div>`,
  );
  $('#edit-topic').onclick = () => {
    modal.close();
    beginInline(selected);
  };
  $('#add-sibling').onclick = () => {
    modal.close();
    beginInline(selected, 'sibling');
  };
  $('#add-child-topic').onclick = () => {
    modal.close();
    beginInline(selected, 'child');
  };
  if (!root) {
    $('#vote-topic').onclick = guarded(async () => {
      modal.close();
      await voteTopic(1);
    });
    if ($('#unvote-topic'))
      $('#unvote-topic').onclick = guarded(async () => {
        modal.close();
        await voteTopic(-1);
      });
    $('#connect-node').onclick = () => {
      modal.close();
      mapConnectId = selected;
      render();
    };
    $('#detach-node').onclick = guarded(async () => {
      await moveMapNode(selected, null);
      modal.close();
    });
    $('#delete-node').onclick = () => deleteMapTopic(selected);
    $$('[data-topic-color]').forEach(
      (b) =>
        (b.onclick = guarded(async () => {
          await action('node', {
            teamId,
            id: node.id,
            text: node.text,
            group: Number(b.dataset.topicColor),
          });
          modal.close();
        })),
    );
  }
}
// ② PIN: one more vote (or one less of one's own) for the selected topic.
async function voteTopic(delta) {
  if (!editableTeam()) return;
  if (inlineEdit && !(await commitInline())) return;
  const node = team().nodes.find((n) => n.id === selected);
  if (!node) return toast('投票するトピックを選んでから、PINを押してください');
  await action('vote', { phase: 'cards', target: node.id, delta });
}
function updateMapStage() {
  const canvas = $('#mindmap'),
    scroll = $('.map-scroll'),
    stage = $('#map-stage');
  if (!canvas || !scroll || !stage) return;
  const width = canvas.offsetWidth,
    height = canvas.offsetHeight,
    availableWidth = Math.max(1, scroll.clientWidth - 24),
    availableHeight = Math.max(1, scroll.clientHeight - 24);
  stage.style.width = `${Math.max(availableWidth, width * zoom)}px`;
  stage.style.height = `${Math.max(availableHeight, height * zoom)}px`;
  canvas.style.left = `${Math.max(0, (availableWidth - width * zoom) / 2)}px`;
  canvas.style.top = `${Math.max(0, (availableHeight - height * zoom) / 2)}px`;
  canvas.style.transform = `scale(${zoom})`;
  $('#zoom-label').textContent =
    `${zoom < 0.1 ? (zoom * 100).toFixed(1) : Math.round(zoom * 100)}%`;
  drawMapLinks();
}
// A resize can feed back into itself (zoom label width → toolbar wrap → map height →
// zoom). Remember recent sizes and ignore a size we just left, which breaks the
// oscillation without missing real resizes.
let mapSizeLog = [];
function onMapResize() {
  const canvas = $('#mindmap'),
    scroll = $('.map-scroll');
  if (!canvas || !scroll) return;
  const key = `${scroll.clientWidth}x${scroll.clientHeight}/${canvas.offsetWidth}x${canvas.offsetHeight}`,
    now = performance.now();
  mapSizeLog = mapSizeLog.filter((e) => now - e.at < 400);
  if (mapSizeLog.at(-1)?.key === key) return;
  if (mapSizeLog.some((e) => e.key === key)) {
    mapSizeLog.push({ key, at: now });
    return;
  }
  mapSizeLog.push({ key, at: now });
  if (mapFit) fitMap();
  else updateMapStage();
}
function fitMap() {
  const canvas = $('#mindmap'),
    scroll = $('.map-scroll');
  if (!canvas || !scroll) return;
  if (canvas.offsetWidth && canvas.offsetHeight)
    zoom = Math.min(
      1,
      Math.max(1, scroll.clientWidth - 24) / canvas.offsetWidth,
      Math.max(1, scroll.clientHeight - 24) / canvas.offsetHeight,
    );
  updateMapStage();
  scroll.scrollLeft = 0;
  scroll.scrollTop = 0;
}

function drawMapLinks() {
  const canvas = $('#mindmap'),
    svg = $('#map-links');
  if (!canvas || !svg) return;
  const base = canvas.getBoundingClientRect(),
    paths = [];
  const all = mapNodes();
  for (const button of $$('[data-topic-id]')) {
    const n = all.find((x) => x.id === button.dataset.topicId);
    if (!n?.parent) continue;
    const parent = n.parent === 'theme' ? $('.map-root') : $(`[data-topic-id="${n.parent}"]`);
    if (!parent) continue;
    const a = parent.getBoundingClientRect(),
      b = button.getBoundingClientRect();
    const x1 = (a.right - base.left) / zoom,
      y1 = (a.top + a.height / 2 - base.top) / zoom,
      x2 = (b.left - base.left) / zoom,
      y2 = (b.top + b.height / 2 - base.top) / zoom;
    const depth = Number(button.dataset.depth),
      color =
        depth === 1 ? '#181192' : depth === 2 ? '#8f2114' : depth === 3 ? '#f15e51' : '#82786c';
    paths.push(
      `<path d="M${x1},${y1} C${x1 + (x2 - x1) * 0.55},${y1} ${x1 + (x2 - x1) * 0.45},${y2} ${x2},${y2}" stroke="${color}" stroke-width="${depth === 1 ? 3.2 : 1.2}" fill="none"/>`,
    );
  }
  svg.setAttribute('width', String(canvas.offsetWidth));
  svg.setAttribute('height', String(canvas.offsetHeight));
  svg.innerHTML = paths.join('');
}

function micIcon() {
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8" y="2" width="8" height="13" rx="4"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8"/></svg>';
}
function robotIcon() {
  return '<svg viewBox="0 0 88 88" width="76" height="76" fill="none" aria-hidden="true"><path d="M44 18V9" stroke="#187c72" stroke-width="4"/><circle cx="44" cy="7" r="5" fill="#e8b852"/><rect x="14" y="20" width="60" height="48" rx="18" fill="#d9f0eb" stroke="#247d75" stroke-width="3"/><rect x="23" y="30" width="42" height="25" rx="10" fill="#fff"/><circle cx="34" cy="41" r="4" fill="#226259"/><circle cx="54" cy="41" r="4" fill="#226259"/><path d="M36 51q8 7 16 0" stroke="#226259" stroke-width="3" stroke-linecap="round"/><path d="M7 35v16M81 35v16M31 73l-3 8M57 73l3 8" stroke="#247d75" stroke-width="5" stroke-linecap="round"/><circle cx="21" cy="53" r="4" fill="#f2b2a0"/><circle cx="67" cy="53" r="4" fill="#f2b2a0"/></svg>';
}
function adviceKey() {
  return `${ws.id}/${teamId}`;
}
const characterNames = { kashi: 'かっしー', leafy: 'リーフィー' };
const characterLabels = { kashi: 'かっしー（男の子）', leafy: 'リーフィー（女の子）' };
// The one character shown for this workshop (set in 設定の基本情報).
const currentCharacter = () => (ws?.character === 'leafy' ? 'leafy' : 'kashi');
function characterAvatar(character, state = 'idle', small = false) {
  const pose =
    state === 'thinking'
      ? 'thinking'
      : state === 'speaking'
        ? 'speaking'
        : state === 'insight'
          ? 'insight'
          : 'idle';
  return `<span class="mascot-avatar mascot-${pose} ${small ? 'mascot-small' : ''}"><img src="/characters/${character}-${pose}.png" alt="${characterNames[character]}" width="100" height="100"></span>`;
}
function adviceScreen() {
  const selector = tab === TAB.map ? '[data-node]' : '[data-card],[data-deck-card]';
  return {
    visibleTopicIds:
      tab === TAB.ideas || tab === TAB.talk
        ? undefined
        : [
            ...new Set(
              $$(selector, $('#step-content')).map(
                (e) => e.dataset.node || e.dataset.card || e.dataset.deckCard,
              ),
            ),
          ],
    selectedTopicId: selected,
    ...(tab === TAB.deck ? { discussion: discussionValues() } : {}),
    ...(inlineEdit
      ? { topicDraft: { id: inlineEdit.id, text: inlineEdit.text, isNew: inlineEdit.isNew } }
      : {}),
  };
}
// One-click requests in the assistant chat, per tab. The intent id tells the
// server what shape of answer to ask Genspark for.
const quickPrompts = {
  ideation: [
    ['summary', '①の要点まとめ', '①の会話の要点をまとめて。'],
    ['maptree', '🌳 マップ案を作る', '①の会話を、マインドマップのツリー案にして。'],
    ['analysis', '🔍 深く分析', 'これまでの議論を深く分析して、次に考えるべきことを教えて。'],
    [
      'group',
      'グループ分けして',
      '表示中のトピックを意味の近さでグループ分けして、グループ名と理由を教えて。',
    ],
    ['gaps', '足りない視点は？', 'いまのトピックに足りない視点を3つ、問いの形で教えて。'],
    ['deepen', '選んだ枝を深掘り', '選択中のトピックを深掘りする子トピックの案を出して。'],
  ],
  // ③: choosing the cards, and putting the idea into words.
  visualization: [
    [
      'deck',
      'デッキ候補を選んで',
      '票と内容から、組み合わせると新しさが出るカードを最大5枚選んで、その狙いを教えて。',
    ],
    [
      'pattern',
      '票の傾向は？',
      '票が集まったカードの共通点と、そこから見える企画の方向性を教えて。',
    ],
    [
      'headline',
      '一言で言うと×3案',
      '議論の内容を踏まえて、一言で言うと何なのか、切り口の違う案を3つ考えて。',
    ],
    ['www', 'Who/What/How整理', '議論の内容から Who・What・How を整理して。'],
    ['features', '３つの特長の案', 'この企画の３つの特長を、重ならない切り口で提案して。'],
    ['critique', '弱点と改善案', 'この企画の弱点やリスクと、その改善案を教えて。'],
    ['analysis', '🔍 深く分析', 'これまでの議論を深く分析して、次に考えるべきことを教えて。'],
  ],
  voting: [
    ['compare', '案を比較して', '各チームの案の強み・弱みを比較して、投票の観点を3つ提案して。'],
  ],
};
const optionLabels = {
  headline: '一言で言うと',
  who: 'Who',
  what: 'What',
  how: 'How',
  feature1: '特長１',
  feature2: '特長２',
  feature3: '特長３',
  keywords: 'キーワード',
  topic: 'トピック追加',
};
// Requests answered at length (the server's deepIntents).
const deepIntents = ['summary', 'maptree', 'analysis'];
const typedIntent = (q) =>
  /(マップ|ツリー)[^。\n]{0,10}(して|作って|つくって|まとめて|化)/.test(q)
    ? 'maptree'
    : /分析して/.test(q)
      ? 'analysis'
      : undefined;
// The proposed tree, chosen lines only, added to the map in one step: a colour per branch.
async function addTree(chat, message) {
  const picked = message.tree.filter((n) => !n.off);
  if (!picked.length) return toast('追加する項目を選んでください', true);
  let branch = -1;
  const groups = picked.map((n) => {
    if (!n.depth) branch++;
    return (branch % 7) + 1;
  });
  await action('pasteOutline', {
    teamId: chat.context.teamId,
    anchorId: 'theme',
    placement: 'child',
    text: picked.map((n) => '\t'.repeat(n.depth) + n.text).join('\n'),
    groups,
  });
  message.treeAdded = true;
  toast(`${picked.length}件をマップに追加しました。②のマップでCtrl＋Zを押すと取り消せます`);
}
// Ticking a line ticks its parents; clearing it clears everything under it.
function tickTree(tree, index, on) {
  tree[index].off = !on;
  for (let i = index + 1; i < tree.length && tree[i].depth > tree[index].depth; i++) tree[i].off = !on;
  if (on)
    for (let i = index - 1, depth = tree[index].depth; i >= 0 && depth > 0; i--)
      if (tree[i].depth < depth) {
        tree[i].off = false;
        depth = tree[i].depth;
      }
}
async function adoptOption(option) {
  if (option.field === 'topic')
    return action('createTopic', {
      teamId,
      anchorId:
        selected && (selected === 'theme' || team().nodes.some((n) => n.id === selected))
          ? selected
          : 'theme',
      placement: 'child',
      text: option.value,
    });
  const d = team().discussion;
  if (option.field.startsWith('feature')) {
    const features = [...(d.features || ['', '', ''])];
    while (features.length < 3) features.push('');
    features[Number(option.field.slice(-1)) - 1] = option.value;
    return action('discussion', { teamId, features, featuresBase: d.features || ['', '', ''] });
  }
  return action('discussion', { teamId, [option.field]: option.value });
}
function chatActions(m, index) {
  if (m.role !== 'assistant') return '';
  const canEdit = !!(ws && editableTeam() && ws.id === activeAdviceChat?.context.wsId);
  const options = (m.options || [])
    .map(
      (o, i) =>
        `<li>${o.field === 'topic' ? '' : `<span class="option-field">${esc(optionLabels[o.field] || o.field)}</span>`}<span class="option-value">${esc(o.value)}</span><button type="button" class="option-add" data-adopt="${index}:${i}" title="${o.adopted ? '反映済み' : o.field === 'topic' ? 'マップに追加' : '③に反映'}" aria-label="${esc(o.value)}を${o.field === 'topic' ? 'マップに追加' : '③に反映'}"${disabled(canEdit && !o.adopted)}>${o.adopted ? '✓' : '＋'}</button>${o.reason ? `<small>${esc(o.reason)}</small>` : ''}</li>`,
    )
    .join('');
  const groups = m.groups?.length
    ? `<div class="chat-groups"><strong>グループ案</strong> ${m.groups.map((g) => esc(g.name) + '（' + g.nodeIds.length + '）').join(' / ')} ${m.proposal ? `<button type="button" class="chip" data-apply-groups="${index}"${disabled(canEdit)}>マップの色に適用</button>` : m.groupsApplied ? '<span class="pill">適用済み</span>' : ''}</div>`
    : '';
  const topics = (m.options || []).filter((o) => o.field === 'topic' && !o.adopted);
  const all =
    topics.length > 1
      ? `<button type="button" class="chip" data-adopt-all="${index}"${disabled(canEdit)}>トピック${topics.length}件をまとめて追加</button>`
      : '';
  const tree = m.tree?.length
    ? `<div class="chat-tree"><strong>マップ案</strong><ul>${m.tree.map((n, i) => `<li class="depth-${n.depth}"><label><input type="checkbox" data-tree="${index}:${i}"${n.off ? '' : ' checked'}${disabled(canEdit && !m.treeAdded)}><span>${esc(n.text)}</span></label></li>`).join('')}</ul><button type="button" class="primary" data-add-tree="${index}"${disabled(canEdit && !m.treeAdded)}>${m.treeAdded ? '✓ マップに追加しました' : 'チェックした項目をマップにまとめて追加'}</button></div>`
    : '';
  return tree + (options ? `<ul class="chat-options">${options}</ul>` : '') + all + groups;
}
// ---- AI chat: a pane on the right that stays open while the team works ----------------
// The pane lives outside #app, so the regular redraws of the workspace do not touch what is
// being typed in it.
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const chats = new Map();
let chatOpen = false,
  chatVoiceSession = null;
const chatPane = document.createElement('aside');
chatPane.id = 'chat-pane';
chatPane.hidden = true;
chatPane.setAttribute('aria-label', 'AIチャット');
document.body.append(chatPane);
const chatContext = () => ({
  wsId: ws.id,
  teamId,
  phase: advicePhases[tab],
  stage: titles[tab],
  team: team().name,
});
const refitMap = () =>
  requestAnimationFrame(() => {
    if (tab === TAB.map && ws && $('#mindmap')) mapFit ? fitMap() : updateMapStage();
  });
function openAdviceChat() {
  if (!ws || !team()) return;
  const key = adviceKey();
  if (!chats.has(key))
    chats.set(key, {
      messages: [],
      draft: '',
      attachments: [],
      quotes: [],
      character: currentCharacter(),
    });
  const chat = chats.get(key);
  chat.attachments ||= [];
  chat.quotes ||= [];
  chat.character = currentCharacter();
  chat.context = chatContext();
  chat.screen = adviceScreen();
  chatOpen = true;
  document.body.classList.add('chat-open');
  chatPane.hidden = false;
  fitChatPane();
  $('.chat-toggle')?.setAttribute('hidden', '');
  renderAdviceChat(chat);
  refitMap();
}
async function addChatImageFile(chat, file) {
  if (!file || !file.type?.startsWith('image/')) return;
  chat.attachments ||= [];
  if (chat.attachments.length >= 3) throw Error('画像は3枚まで添付できます');
  const pic = await shrinkPicture(file);
  chat.attachments.push({
    image: pic.image,
    dataUrl: `data:image/jpeg;base64,${pic.image}`,
  });
  if (activeAdviceChat === chat && chatOpen) renderAdviceChat(chat, false);
}
function quoteToAdviceChat(quote) {
  if (!ws || !team()) return;
  if (!chatOpen) openAdviceChat();
  const chat = activeAdviceChat;
  if (!chat) return;
  chat.quotes ||= [];
  if (quote.kind === 'text') {
    const snippet = String(quote.text || '').trim();
    if (!snippet) throw Error('引用する会話がありません');
    if (!chat.quotes.some((q) => q.kind === 'text' && q.text === snippet)) {
      if (chat.quotes.length >= 6) throw Error('引用は6件までです');
      chat.quotes.push({ kind: 'text', text: snippet });
    }
  } else if (quote.kind === 'image') {
    if (!chat.quotes.some((q) => q.kind === 'image' && q.id === quote.id)) {
      if (chat.quotes.length >= 6) throw Error('引用は6件までです');
      chat.quotes.push({
        kind: 'image',
        id: quote.id,
        pictureKind: quote.pictureKind || '画像',
        wsId: ws.id,
        teamId,
      });
    }
  }
  renderAdviceChat(chat, true);
}
async function openTalkQuotePicker(chat) {
  const raw = ($('#transcript')?.value ?? team()?.discussion.transcript) || '';
  const parts = recordParts(raw).filter((p) => p.id || String(p.text || '').trim());
  if (!parts.length) throw Error('①「ワイガヤ」に引用できる会話や画像がまだありません');
  // A tidied conversation is quoted as its words.
  for (const p of parts)
    if (p.kind === tidyKind) {
      p.text = `【${tidyKind}】\n${await tidyQuote(p.id)}`;
      delete p.id;
    }
  const items = parts
    .map((p, i) =>
      p.id
        ? `<label class="quote-pick-item"><input type="checkbox" data-pick-quote="${i}"><img src="${talkImageUrl(p.id)}" alt="${esc(pictureLabel(p.kind))}"><span>${esc(pictureLabel(p.kind))}</span></label>`
        : `<label class="quote-pick-item"><input type="checkbox" data-pick-quote="${i}"><span>${esc([...p.text.trim()].slice(0, 120).join('') + ([...p.text.trim()].length > 120 ? '…' : ''))}</span></label>`,
    )
    .join('');
  openDialog(
    `<h2>① ワイガヤから引用</h2><p class="muted">AIチャットに引用したい会話や画像を選んでください。</p><div class="quote-picker">${items}</div><div class="row section-actions"><button type="button" id="apply-talk-quotes" class="primary">AIチャットに引用する</button></div>`,
  );
  $('#apply-talk-quotes').onclick = guarded(() => {
    const picked = $$('[data-pick-quote]:checked', modalContent).map((el) => parts[Number(el.dataset.pickQuote)]);
    if (!picked.length) throw Error('引用する項目を1つ以上選んでください');
    for (const p of picked)
      quoteToAdviceChat(
        p.id
          ? { kind: 'image', id: p.id, pictureKind: p.kind }
          : { kind: 'text', text: [...p.text.trim()].slice(0, 2000).join('') },
      );
    modal.close();
  });
}
function closeAdviceChat() {
  stopChatVoice();
  chatOpen = false;
  activeAdviceChat = null;
  document.body.classList.remove('chat-open');
  chatPane.hidden = true;
  chatPane.innerHTML = '';
  $('.chat-toggle')?.removeAttribute('hidden');
  refitMap();
}
// After a redraw of the workspace: follow the step (and team) the user moved to.
function syncAdviceChat() {
  if (!chatOpen) return;
  if (!ws || !team()) return closeAdviceChat();
  const chat = activeAdviceChat;
  if (!chat || chat !== chats.get(adviceKey())) return openAdviceChat();
  if (chat.context.phase !== advicePhases[tab] || chat.context.stage !== titles[tab]) {
    chat.context = chatContext();
    renderAdviceChat(chat, false);
  }
}
function renderAdviceChat(chat, focus = true) {
  activeAdviceChat = chat;
  chat.attachments ||= [];
  chat.quotes ||= [];
  const busy = !!chat.busy,
    listening = !!chatVoiceSession,
    here = ws?.id === chat.context.wsId,
    canMake = here && editableTeam(),
    hasPendingExtras = chat.attachments.length > 0 || chat.quotes.length > 0;
  const picture = (m, i) =>
    m.picture
      ? `<button type="button" class="chat-picture image-open" data-chat-picture="${i}" aria-label="${esc(pictureLabel(m.picture.kind))}を拡大" title="クリックで拡大"><img src="${talkImageUrl(m.picture.id, m.picture.wsId, m.picture.teamId)}" alt="${esc(pictureLabel(m.picture.kind))}"></button>`
      : '';
  const userExtras = (m, i) => {
    const quotes = (m.quotes || [])
      .map((q, qi) =>
        q.kind === 'image'
          ? `<button type="button" class="chat-quote-thumb image-open" data-chat-user-quote-pic="${i}:${qi}" title="クリックで拡大"><img src="${talkImageUrl(q.id, q.wsId, q.teamId)}" alt="${esc(pictureLabel(q.pictureKind))}"><span>${esc(pictureLabel(q.pictureKind))}</span></button>`
          : `<blockquote class="chat-user-quote">${esc([...q.text].slice(0, 120).join('') + ([...q.text].length > 120 ? '…' : ''))}</blockquote>`,
      )
      .join('');
    const attaches = (m.attachments || [])
      .map(
        (a, ai) =>
          `<button type="button" class="chat-picture image-open" data-chat-user-attach="${i}:${ai}" title="クリックで拡大"><img src="${a.dataUrl}" alt="添付画像"></button>`,
      )
      .join('');
    return quotes || attaches ? `<div class="chat-user-extras">${quotes}${attaches}</div>` : '';
  };
  const pendingExtras = hasPendingExtras
    ? `<div class="chat-pending-items">${chat.quotes
        .map((q, i) =>
          q.kind === 'image'
            ? `<span class="chat-quote-chip"><img src="${talkImageUrl(q.id, q.wsId, q.teamId)}" alt="${esc(pictureLabel(q.pictureKind))}"><span>引用：${esc(pictureLabel(q.pictureKind))}</span><button type="button" data-remove-quote="${i}" aria-label="引用を外す">×</button></span>`
            : `<span class="chat-quote-chip"><span>❝ ${esc([...q.text].slice(0, 36).join('') + ([...q.text].length > 36 ? '…' : ''))}</span><button type="button" data-remove-quote="${i}" aria-label="引用を外す">×</button></span>`,
        )
        .join('')}${chat.attachments
        .map(
          (a, i) =>
            `<span class="chat-attach-chip"><img src="${a.dataUrl}" alt="添付画像"><button type="button" data-remove-attach="${i}" aria-label="添付画像を削除">×</button></span>`,
        )
        .join('')}</div>`
    : '';
  chatPane.innerHTML = `<section class="character-chat"><div class="chat-heading"><div class="character-picker">${characterAvatar(chat.character, busy ? 'thinking' : 'speaking', true)}<h2>AIチャット</h2></div><button id="chat-close" class="icon" aria-label="AIチャットを閉じる">×</button></div>
    <div class="chat-tools"><button type="button" id="chat-graphic" class="graphic-button" title="①の記録と②のマインドマップから、会議のグラフィックレコーディング（1枚の絵）を作り、①の記録の末尾に追加します"${disabled(canMake && !busy && !chat.drawing)}>🖍 グラレコを作成</button><button type="button" id="chat-tidy" class="graphic-button" title="①の記録の会話を、誤字脱字を直し、句読点・改行・箇条書きで読みやすく整理して、記録の末尾に追加します（元の会話は変わりません）"${disabled(canMake && !busy)}>📝 会話の整理</button><button type="button" id="chat-quote-talk" class="quote-talk-button" title="①のディスカッションの記録（会話や画像）から選んで引用します"${disabled(!busy)}>❝ ワイガヤから引用</button></div>
    <p class="chat-context">${esc(chat.context.stage)} · ${esc(chat.context.team)}${aiAvailable('questions') ? '' : ' · Genspark 未接続'}</p>
    <div id="chat-log" class="chat-log" role="log" aria-live="polite">${chat.messages.length ? chat.messages.map((m, i) => `<article class="chat-message chat-${m.role}">${m.role === 'assistant' ? characterAvatar(m.character || 'kashi', 'insight', true) : ''}<div><small>${m.role === 'user' ? 'あなた' : 'AIアシスタント'}</small>${userExtras(m, i)}${m.rich ? `<div class="tidy-body">${tidyHtml(m.text)}</div>` : `<p>${esc(m.text)}</p>`}${m.tidy ? `<div class="tidy-body">${tidyHtml(m.tidy)}</div>` : ''}${picture(m, i)}${chatActions(m, i)}</div></article>`).join('') : `<p class="chat-welcome">ご相談やご依頼をお書きください。いま開いている画面と、①のディスカッションの記録を踏まえてお答えします。<br>画像の貼り付け（Ctrl＋V）や①ワイガヤの会話・画像の引用もできます。「〜の画像を作成して」とご依頼いただくと、画像を生成して①の記録の末尾に追加します。</p>`}${busy ? `<p class="chat-thinking" role="status">${esc(chat.busyLabel || '考えています')}<span aria-hidden="true">…</span></p>` : ''}${chat.drawing ? `<p class="chat-thinking chat-drawing" role="status">${esc(drawingLabel(chat))}</p>` : ''}</div>
    <p id="chat-error" class="error" role="alert">${esc(chat.error || '')}</p>
    <div class="quick-prompts" role="group" aria-label="よく使う相談">${(quickPrompts[chat.context.phase] || []).map(([id, label]) => `<button type="button" class="chip" data-quick="${id}"${disabled(!busy)}>${esc(label)}</button>`).join('')}</div>
    <form id="advice-chat-form">${pendingExtras}<label class="sr-only" for="advice-question">相談したいこと</label><textarea id="advice-question" maxlength="2000" rows="3" placeholder="ご相談・ご依頼を入力（Ctrl＋Enterで送信／画像貼り付け Ctrl＋V 可）"${disabled(!busy)}>${esc(chat.draft)}</textarea><div class="row between chat-send-row"><div class="row chat-input-actions"><button type="button" id="chat-voice" class="${listening ? 'is-recording' : ''}" aria-pressed="${listening}"${disabled(!busy)}>${micIcon()} ${listening ? '入力を終える' : '声で入力'}</button><button type="button" id="chat-add-image" title="画像を添付します（貼り付け Ctrl＋V も可）"${disabled(!busy)}>＋ 画像</button><input type="file" id="chat-image-file" accept="image/*" hidden></div><button type="submit" id="chat-send" class="primary"${disabled(!busy)}>${busy ? '処理中…' : '送信 ↗'}</button></div></form></section>`;
  $('#chat-close').onclick = closeAdviceChat;
  $('#advice-question').oninput = (e) => (chat.draft = e.target.value);
  $('#advice-question').onkeydown = (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      $('#advice-chat-form').requestSubmit();
    }
  };
  $('#advice-question').onpaste = (e) => {
    const file = [...(e.clipboardData?.items || [])]
      .find((item) => item.type.startsWith('image/'))
      ?.getAsFile();
    if (!file) return;
    e.preventDefault();
    void guarded(() => addChatImageFile(chat, file))();
  };
  $('#chat-add-image').onclick = () => $('#chat-image-file')?.click();
  $('#chat-image-file').onchange = guarded(async (e) => {
    const files = [...(e.target.files || [])];
    e.target.value = '';
    for (const file of files) await addChatImageFile(chat, file);
  });
  $$('[data-remove-attach]', chatPane).forEach(
    (b) =>
      (b.onclick = () => {
        chat.attachments.splice(Number(b.dataset.removeAttach), 1);
        renderAdviceChat(chat, false);
      }),
  );
  $$('[data-remove-quote]', chatPane).forEach(
    (b) =>
      (b.onclick = () => {
        chat.quotes.splice(Number(b.dataset.removeQuote), 1);
        renderAdviceChat(chat, false);
      }),
  );
  $('#chat-quote-talk').onclick = guarded(() => openTalkQuotePicker(chat));
  $('#chat-voice').onclick = guarded(() => chatVoice(chat));
  $('#chat-graphic').onclick = guarded(() => chatPicture(chat, 'graphic', 'グラレコを作成してください。'));
  $('#chat-tidy').onclick = guarded(() => chatTidy(chat));
  $$('[data-chat-picture]', chatPane).forEach(
    (b) =>
      (b.onclick = () => {
        const p = chat.messages[Number(b.dataset.chatPicture)]?.picture;
        if (p) showRecordPicture(p.id, p.kind, p.wsId, p.teamId);
      }),
  );
  $$('[data-chat-user-attach]', chatPane).forEach(
    (b) =>
      (b.onclick = () => {
        const [mi, ai] = b.dataset.chatUserAttach.split(':').map(Number);
        const a = chat.messages[mi]?.attachments?.[ai];
        if (a) openDialog(`<h2>添付画像</h2><img class="image-large" src="${a.dataUrl}" alt="添付画像">`);
      }),
  );
  $$('[data-chat-user-quote-pic]', chatPane).forEach(
    (b) =>
      (b.onclick = () => {
        const [mi, qi] = b.dataset.chatUserQuotePic.split(':').map(Number);
        const q = chat.messages[mi]?.quotes?.[qi];
        if (q) showRecordPicture(q.id, q.pictureKind, q.wsId, q.teamId);
      }),
  );
  $$('[data-quick]', chatPane).forEach(
    (b) =>
      (b.onclick = () => {
        const found = (quickPrompts[chat.context.phase] || []).find(
          ([id]) => id === b.dataset.quick,
        );
        if (!found || chat.busy) return;
        chat.intent = found[0];
        chat.draft = found[2];
        $('#advice-chat-form').requestSubmit();
      }),
  );
  $$('[data-adopt]', chatPane).forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        const [index, option] = b.dataset.adopt.split(':').map(Number);
        const picked = chat.messages[index]?.options?.[option];
        if (!picked) return;
        await adoptOption(picked);
        picked.adopted = true;
        toast(`「${optionLabels[picked.field]}」に反映しました`);
        renderAdviceChat(chat, false);
      })),
  );
  $$('[data-adopt-all]', chatPane).forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        const m = chat.messages[Number(b.dataset.adoptAll)];
        const topics = (m?.options || []).filter((o) => o.field === 'topic' && !o.adopted);
        if (!topics.length) return;
        b.disabled = true;
        await action('pasteOutline', {
          teamId: chat.context.teamId,
          anchorId:
            selected && team().nodes.some((n) => n.id === selected) ? selected : 'theme',
          placement: 'child',
          text: topics.map((o) => o.value.replace(/\s+/g, ' ')).join('\n'),
        });
        for (const o of topics) o.adopted = true;
        toast(`${topics.length}件をマップに追加しました`);
        renderAdviceChat(chat, false);
      })),
  );
  $$('[data-tree]', chatPane).forEach(
    (b) =>
      (b.onchange = () => {
        const [index, line] = b.dataset.tree.split(':').map(Number);
        tickTree(chat.messages[index].tree, line, b.checked);
        const log = $('#chat-log'),
          top = log.scrollTop;
        renderAdviceChat(chat, false);
        $('#chat-log').scrollTop = top;
      }),
  );
  $$('[data-add-tree]', chatPane).forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        const m = chat.messages[Number(b.dataset.addTree)];
        if (!m?.tree || m.treeAdded) return;
        b.disabled = true;
        try {
          await addTree(chat, m);
        } finally {
          renderAdviceChat(chat, false);
        }
      })),
  );
  $$('[data-apply-groups]', chatPane).forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        const m = chat.messages[Number(b.dataset.applyGroups)];
        if (!m?.proposal) return;
        ws = await api(`/api/workshops/${ws.id}/apply`, { proposal: m.proposal });
        m.proposal = null;
        m.groupsApplied = true;
        render();
        toast('グループ分けをマップの色に適用しました（Ctrl+Zで戻せます）');
        renderAdviceChat(chat, false);
      })),
  );
  $('#advice-chat-form').onsubmit = guarded(async (e) => {
    e.preventDefault();
    if (chat.busy) return;
    stopChatVoice();
    // The field itself is read too: some keyboards (dictation, predictive text) put words
    // in without telling the page.
    const question = ($('#advice-question')?.value || chat.draft).trim();
    const attachments = [...(chat.attachments || [])];
    const quotes = [...(chat.quotes || [])];
    if (!question && !attachments.length && !quotes.length) return $('#advice-question').focus();
    // A request for a picture is made as a picture, not answered in words.
    if (question && !attachments.length && !quotes.length && pictureRequest(question))
      return chatPicture(chat, graphicRequest(question) ? 'graphic' : 'chat', question);
    const intent = chat.intent || typedIntent(question);
    chat.intent = null;
    const deep = deepIntents.includes(intent);
    // Re-read the board so the answer uses the step and the screen shown right now.
    if (ws?.id === chat.context.wsId && teamId === chat.context.teamId) {
      chat.context = chatContext();
      chat.screen = adviceScreen();
    }
    const conversation = chat.messages.slice(-10).map(({ role, text }) => ({ role, text }));
    const displayQuestion = question || '添付した画像・引用について教えてください。';
    chat.messages.push({ role: 'user', text: displayQuestion, attachments, quotes });
    chat.draft = '';
    chat.attachments = [];
    chat.quotes = [];
    chat.busy = true;
    chat.busyLabel = deep ? '①の会話全体を読んで考えています' : '';
    chat.error = '';
    renderAdviceChat(chat, false);
    try {
      // What is being typed in the record is part of the talk that is read.
      if (deep && ws?.id === chat.context.wsId && teamId === chat.context.teamId)
        await saveTypedText();
      let streamedText = '';
      const result = await apiStream(
        `/api/workshops/${chat.context.wsId}/advice`,
        {
          teamId: chat.context.teamId,
          phase: chat.context.phase,
          event: 'help_requested',
          question,
          ...(attachments.length ? { images: attachments.map((a) => ({ image: a.image })) } : {}),
          ...(quotes.length
            ? {
                quotes: quotes.map((q) =>
                  q.kind === 'text'
                    ? { kind: 'text', text: q.text }
                    : { kind: 'image', id: q.id, pictureKind: q.pictureKind },
                ),
              }
            : {}),
          ...(intent ? { intent } : {}),
          character: chat.character,
          conversation,
          screen: chat.screen,
          stream: true,
          ui: {},
        },
        (delta) => {
          streamedText += delta;
          const box = $('.chat-thinking:not(.chat-drawing)', chatPane);
          if (box) {
            box.textContent = streamedText;
            const log = $('#chat-log');
            if (log) log.scrollTop = log.scrollHeight;
          }
        },
      );
      if (!result.should_speak || result.source !== 'ai')
        throw Error('Gensparkから回答が届きませんでした。接続状態を確認して再送してください。');
      chat.messages.push({
        role: 'assistant',
        text: result.bubble_text,
        character: result.character || chat.character,
        options: result.options || [],
        rich: deep,
        tree: result.tree || [],
        proposal: result.proposal || null,
        groups: result.suggested_clusters || [],
      });
      chat.messages = chat.messages.slice(-30);
    } catch (err) {
      chat.error = err.message;
      chat.draft = question;
      chat.attachments = attachments;
      chat.quotes = quotes;
      chat.messages.pop();
    } finally {
      chat.busy = false;
      if (activeAdviceChat === chat && chatOpen) renderAdviceChat(chat);
    }
  });
  const log = $('#chat-log');
  log.scrollTop = log.scrollHeight;
  fitChatPane();
  if (focus && !busy && !listening) $('#advice-question').focus();
}
// 「〜の画像を作成して」「イラストにして」「〜の絵を描いて」: the chat makes a picture.
const pictureRequest = (q) =>
  /(画像|イラスト|絵|図解|ポスター|ロゴ|スケッチ|アイコン|バナー|イメージ図|ビジュアル|グラレコ|グラフィックレコーディング)[^。\n]{0,16}(生成|作成|作って|つくって|作り|制作|描いて|描き|出力|にして|化して)|(描いて|イラスト化|画像化|図解して|ビジュアル化して)/.test(
    q,
  );
const graphicRequest = (q) => /グラレコ|グラフィックレコーディング/.test(q);
// Make a グラレコ or a picture of what was asked for, and put it at the end of the ① record.
// The team keeps working (and chatting) while it is drawn.
let drawingBusy = false;
const drawingLabel = (chat) =>
  `${chat.drawing.name}を作成しています（${Math.round((Date.now() - chat.drawing.started) / 1000)}秒経過・通常1〜3分）。このまま会話やマップの作業を続けられます。`;
// Redraw without taking the cursor away from whoever is typing.
function refreshChat(chat) {
  if (activeAdviceChat !== chat || !chatOpen) return;
  const field = $('#advice-question'),
    typing = field && document.activeElement === field,
    at = typing ? [field.selectionStart, field.selectionEnd] : null;
  renderAdviceChat(chat, false);
  if (at) {
    $('#advice-question').focus();
    $('#advice-question').setSelectionRange(...at);
  }
}
async function chatPicture(chat, kind, question) {
  if (chat.busy) return;
  stopChatVoice();
  const name = kind === 'graphic' ? 'グラレコ' : '画像';
  if (drawingBusy) {
    chat.error = 'いま別の画像を作成中です。できあがってから、もう一度お試しください。';
    return refreshChat(chat);
  }
  const request = { role: 'user', text: question };
  chat.messages.push(request);
  if (chat.draft.trim() === question || $('#advice-question')?.value.trim() === question) chat.draft = '';
  chat.drawing = { name, started: Date.now() };
  chat.error = '';
  renderAdviceChat(chat, false);
  const origin = chat.context;
  let claimed = false;
  const timer = setInterval(() => {
    const line = $('.chat-drawing', chatPane);
    if (line && chat.drawing && activeAdviceChat === chat) line.textContent = drawingLabel(chat);
  }, 1000);
  try {
    if (!aiAvailable('image'))
      throw Error('AI接続が未設定です。管理者が設定画面の「Gensparkに再接続」から接続してください。');
    drawingBusy = claimed = true;
    // What is being typed in the record or the outline is part of the material.
    if (ws?.id === origin.wsId && teamId === origin.teamId) await saveTypedText();
    const p = await api(`/api/workshops/${origin.wsId}/ai`, {
      task: 'image',
      teamId: origin.teamId,
      kind,
      apply: true,
      ...(kind === 'chat' ? { prompt: question } : {}),
    });
    let result, addedPicture;
    if (p.applied && p.workshop) {
      result = p.workshop;
      addedPicture = p.addedPicture;
    } else {
      let converted = {};
      if (typeof p.result.pngBase64 !== 'string') {
        if (typeof p.result.imageBase64 !== 'string' || !['image/jpeg', 'image/webp'].includes(p.result.mime))
          throw Error('画像が返りませんでした。もう一度お試しください。');
        const img = new Image();
        img.src = `data:${p.result.mime};base64,${p.result.imageBase64}`;
        converted = { pngBase64: await pngFromImage(img) };
      }
      result = await api(`/api/workshops/${origin.wsId}/apply`, { proposal: p.proposal, ...converted });
      addedPicture = result.addedPicture;
    }
    if (ws?.id === origin.wsId) {
      // Text being typed stays; the banner offers the newer record.
      if (editing || inlineEdit) {
        pending = result;
        showPending();
      } else {
        ws = result;
        renderKeeping();
      }
    }
    chat.messages.push({
      role: 'assistant',
      text: `${name}を作成し、①「（発散）ワイガヤ」のディスカッションの記録の末尾に追加しました。画像をクリックすると拡大します。`,
      character: chat.character,
      picture: addedPicture
        ? { ...addedPicture, wsId: origin.wsId, teamId: origin.teamId }
        : null,
    });
    chat.messages = chat.messages.slice(-30);
    if (!chatOpen) toast(`${name}ができあがり、①の記録の末尾に追加しました`);
  } catch (err) {
    chat.error = err.message;
    chat.messages = chat.messages.filter((m) => m !== request);
    if (kind === 'chat' && !chat.draft) chat.draft = question;
    if (!chatOpen) toast(err.message, true);
  } finally {
    clearInterval(timer);
    if (claimed) drawingBusy = false;
    chat.drawing = null;
    refreshChat(chat);
  }
}
// 「会話の整理」: rewrite what was said so it reads well, and put it at the end of the ① record.
async function chatTidy(chat) {
  if (chat.busy) return;
  stopChatVoice();
  chat.messages.push({ role: 'user', text: '会話を整理してください。' });
  chat.busy = true;
  chat.busyLabel = '会話を整理しています（長い記録は数分かかります）';
  chat.error = '';
  renderAdviceChat(chat, false);
  const origin = chat.context;
  let claimed = false;
  try {
    if (!aiAvailable('tidy'))
      throw Error('AI接続が未設定です。管理者が設定画面の「Gensparkに再接続」から接続してください。');
    if (generationBusy) throw Error('ほかの作成が終わってから、もう一度お試しください。');
    generationBusy = claimed = true;
    // What is being typed in the record is part of the material.
    if (ws?.id === origin.wsId && teamId === origin.teamId) await saveTypedText();
    const p = await api(`/api/workshops/${origin.wsId}/ai`, {
      task: 'tidy',
      teamId: origin.teamId,
      apply: true,
    });
    tidyTexts.set(p.addedPicture.id, p.result.text);
    if (ws?.id === origin.wsId) {
      // Text being typed stays; the banner offers the newer record.
      if (editing || inlineEdit) {
        pending = p.workshop;
        showPending();
      } else {
        ws = p.workshop;
        renderKeeping();
        const box = $('#record');
        if (box) box.scrollTop = box.scrollHeight;
      }
    }
    chat.messages.push({
      role: 'assistant',
      character: chat.character,
      text: `会話を整理して、①「（発散）ワイガヤ」のディスカッションの記録の末尾に追加しました。${p.notice ? `${p.notice}。` : ''}`,
      tidy: p.result.text,
    });
    chat.messages = chat.messages.slice(-30);
  } catch (err) {
    chat.error = err.message;
    chat.messages.pop();
  } finally {
    if (claimed) generationBusy = false;
    chat.busy = false;
    chat.busyLabel = '';
    if (activeAdviceChat === chat && chatOpen) renderAdviceChat(chat);
  }
}
// iPad: the on-screen keyboard covers the bottom of the page, where 「送信」 is, and Enter
// only starts a new line, so a message could not be sent. The pane follows the part of the
// screen that is really visible (above the keyboard).
function fitChatPane() {
  const view = window.visualViewport;
  if (!view || chatPane.hidden) return;
  chatPane.style.top = `${Math.max(0, view.offsetTop)}px`;
  chatPane.style.bottom = 'auto';
  chatPane.style.height = `${view.height}px`;
}
window.visualViewport?.addEventListener('resize', fitChatPane);
window.visualViewport?.addEventListener('scroll', fitChatPane);
// Voice input for the chat: the browser's own speech recognition (free, as you speak); where
// the browser has none, a short recording is turned into text by Genspark.
function stopChatVoice() {
  const session = chatVoiceSession;
  if (session) session.stop();
}
async function chatVoice(chat) {
  if (chatVoiceSession) return stopChatVoice();
  const base = chat.draft.trim() ? chat.draft.trim() + ' ' : '';
  const show = () => {
    const el = $('#advice-question');
    if (el && activeAdviceChat === chat) el.value = chat.draft;
  };
  const finish = () => {
    chatVoiceSession = null;
    resumeTalk();
    if (activeAdviceChat === chat && chatOpen) renderAdviceChat(chat);
  };
  if (SpeechRec) {
    const rec = new SpeechRec();
    let finals = '';
    rec.lang = 'ja-JP';
    rec.continuous = true;
    rec.interimResults = true;
    rec.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const words = e.results[i][0].transcript;
        if (e.results[i].isFinal) finals += words;
        else interim += words;
      }
      chat.draft = base + finals + interim;
      show();
    };
    rec.onerror = (e) => {
      if (!['no-speech', 'aborted'].includes(e.error))
        chat.error = `音声入力を使えませんでした（${e.error}）。マイクの許可を確認してください。`;
    };
    rec.onend = () => {
      chat.draft = (base + finals).trim() || chat.draft;
      finish();
    };
    pauseTalk();
    chatVoiceSession = { stop: () => rec.stop() };
    rec.start();
  } else {
    if (!aiAvailable('transcribe') || !navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
      throw Error('このブラウザーでは声で入力できません（Chrome／Edgeで使えます）');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true }),
      recorder = new MediaRecorder(stream),
      chunks = [],
      origin = chat.context;
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.onstop = async () => {
      clearTimeout(limit);
      stream.getTracks().forEach((t) => t.stop());
      try {
        const payload = await recordingPayload(
          new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }),
        );
        const p = await api(`/api/workshops/${origin.wsId}/ai`, {
          task: 'transcribe',
          teamId: origin.teamId,
          ...payload,
          destination: 'map',
        });
        chat.draft = (base + String(p.result.text || '')).trim();
      } catch (e) {
        chat.error = e.message;
      } finally {
        finish();
      }
    };
    const limit = setTimeout(() => recorder.state === 'recording' && recorder.stop(), 60000);
    chatVoiceSession = { stop: () => recorder.state === 'recording' && recorder.stop() };
    recorder.start();
  }
  renderAdviceChat(chat, false);
}
// The button that opens the chat; the green advice area of earlier versions is gone, which
// leaves the whole height to each step.
function adviceView() {
  if (!team()) return '';
  return `<button id="next-advice" class="chat-toggle" aria-label="AIチャットを開く"${chatOpen ? ' hidden' : ''}${disabled(writable())}>${characterAvatar(currentCharacter(), 'idle', true)}<span>AIチャット</span></button>`;
}
function bindAdvice() {
  if ($('#next-advice')) $('#next-advice').onclick = openAdviceChat;
  syncAdviceChat();
}
// Automatic advice ended with the advice area: the chat answers when asked.
function scheduleAdvice() {}

function sidebarStatus() {
  if (!ws) return '';
  return `<div class="sidebar-meta"><span class="pill">${esc(ws.status)}</span><span>${esc(ws.role)}</span>${ws.endDate ? `<small>期限 ${esc(ws.endDate)}</small>` : ''}</div>`;
}
function teamNotice() {
  return '';
}

function aiAvailable(task) {
  return me.ai.approved.some(
    (p) =>
      p.id === me.ai.provider && p.ready && p.approvalReference && p.capabilities?.includes(task),
  );
}
function aiStatus(task) {
  return aiAvailable(task)
    ? `接続先: ${me.ai.approved.find((p) => p.id === me.ai.provider).label} / ${me.ai.model || '無料・低コストを自動選択'}`
    : 'AI接続・社内認可は未設定です。キーボードで入力できます。';
}
function topicVoteContents(n) {
  const total = ws.votes.cards.totals[n.id] || 0,
    mine = ws.votes.cards.mine[n.id] || 0;
  return total > 0
    ? `<span class="topic-total" aria-label="${total}票" title="${total}票${mine ? `（うち自分 ${mine}票）` : ''}">${total}</span>`
    : '';
}
function refreshVotingUI(force = false) {
  if (!ws || !team() || pointerDragging) return;
  const key = `${ws.id}/${teamId}/${tab}/${ws.revision}/${editableTeam()}`;
  if (!force && key === voteUiKey) return;
  voteUiKey = key;
  $$('[data-topic-votes]').forEach((el) => {
    const n = team().nodes.find((n) => n.id === el.dataset.topicVotes);
    if (n) el.innerHTML = topicVoteContents(n);
  });
  refreshPin();
  if (tab === TAB.map) requestAnimationFrame(() => (mapFit ? fitMap() : updateMapStage()));
}
// The −1 next to PIN shows only when the selected topic has a vote of one's own.
function refreshPin() {
  const undo = $('#unpin-fab');
  if (undo) undo.hidden = !(ws.votes.cards.mine[selected] > 0);
}
function mapShape(w) {
  const t = w.teams[teamId];
  return JSON.stringify([
    w.name,
    w.theme,
    w.status,
    w.deleted,
    w.role,
    w.myTeam,
    w.notion?.error,
    w.notion?.conflict,
    w.notion?.provisioning,
    w.creationError,
    Object.values(w.teams).map((t) => [t.id, t.name]),
    t?.rootText,
    t?.nodes.map(({ id, text, parent, group, image }) => ({ id, text, parent, group, image: image?.key })),
  ]);
}
function bindVoting() {
  $$('[data-vote]').forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        b.disabled = true;
        try {
          await action('vote', {
            phase: b.dataset.vote,
            target: b.dataset.target,
            delta: Number(b.dataset.delta),
          });
        } finally {
          if (b.isConnected) b.disabled = false;
        }
      })),
  );
}
function sticky(n) {
  const total = ws.votes.cards.totals[n.id] || 0;
  return `<article class="sticky g${n.group}"${editableTeam() ? ' draggable="true"' : ''} data-card="${n.id}"><span class="badge" aria-label="${total}票">${total}</span><p>${esc(n.text)}</p><div class="sticky-votes"><button class="plus" data-add-deck="${n.id}" aria-label="デッキへ追加"${disabled(editableTeam() && !team().deck.includes(n.id) && team().deck.length < 5)}>＋</button></div></article>`;
}
function cardView() {
  const nodes = team().nodes.filter(
    (n) => (ws.votes.cards.totals[n.id] || 0) > 0 && !team().deck.includes(n.id),
  );
  nodes.sort(
    (a, b) =>
      (ws.votes.cards.totals[b.id] || 0) - (ws.votes.cards.totals[a.id] || 0) ||
      team().nodes.indexOf(a) - team().nodes.indexOf(b),
  );
  return foldSection(
    'cards',
    `絞込み済みカード <span class="muted">${nodes.length}</span>`,
    '',
    nodes.length
      ? `<div class="sticky-grid">${nodes.map((n) => sticky(n)).join('')}</div>`
      : '<div class="empty">絞込み済みカードはありません。②のマインドマップで、トピックを選んで「PIN」を押すと、ここに並びます。</div>',
    'narrowed-cards',
  );
}
// ③: 「▼」 folds a section away (「▶」), and it stays folded for this team in this browser.
let foldedSections = new Set();
try {
  foldedSections = new Set(JSON.parse(localStorage.getItem('workshop-folded') || '[]'));
} catch {}
const foldKey = (name) => `${adviceKey()}/${name}`;
function foldSection(name, title, actions, body, extraClass = '') {
  const closed = foldedSections.has(foldKey(name));
  return `<section class="panel fold-section ${extraClass}" data-fold="${name}"><div class="panel-title fold-title"><button type="button" class="fold-toggle" data-fold-toggle="${name}" aria-expanded="${!closed}"><span class="fold-mark" aria-hidden="true">${closed ? '▶' : '▼'}</span><h3>${title}</h3></button>${actions}</div><div class="fold-body"${closed ? ' hidden' : ''}>${body}</div></section>`;
}
function bindFolds() {
  $$('[data-fold-toggle]').forEach(
    (b) =>
      (b.onclick = () => {
        const key = foldKey(b.dataset.foldToggle),
          closed = !foldedSections.has(key);
        closed ? foldedSections.add(key) : foldedSections.delete(key);
        try {
          localStorage.setItem('workshop-folded', JSON.stringify([...foldedSections].slice(-200)));
        } catch {}
        // In place: what is being typed in the section stays.
        const section = b.closest('[data-fold]');
        $('.fold-body', section).hidden = closed;
        $('.fold-mark', section).textContent = closed ? '▶' : '▼';
        b.setAttribute('aria-expanded', String(!closed));
      }),
  );
}

function deckPositions() {
  const t = team(),
    slots = Array(5).fill(null),
    seen = new Set();
  (t.deckSlots || []).slice(0, 5).forEach((id, i) => {
    if (t.deck.includes(id) && !seen.has(id)) {
      slots[i] = id;
      seen.add(id);
    }
  });
  for (const id of t.deck)
    if (!seen.has(id)) {
      const at = slots.indexOf(null);
      if (at >= 0) {
        slots[at] = id;
        seen.add(id);
      }
    }
  return slots;
}
// ③ deck history: each saved deck is "デッキ＃n"; a deck not saved yet takes the next number.
const deckIcon = () =>
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="7" y="3" width="13" height="16" rx="2"/><path d="M4 7v12a2 2 0 0 0 2 2h10"/></svg>';
function deckHistory(canEdit) {
  const t = team(),
    ideas = t.ideas || [],
    chips = ideas.map((idea, i) => {
      const active = idea.id === t.activeIdeaId,
        name = deckName(t, idea, i);
      return active
        ? `<button type="button" class="deck-chip active" data-rename-deck="${idea.id}" aria-current="true" title="${canEdit ? 'クリックして名前を変更' : esc(name)}"${disabled(canEdit)}>${deckIcon()}<span>${esc(name)}</span></button>`
        : `<button type="button" class="deck-chip" data-deck-idea="${idea.id}" aria-pressed="false" title="${esc(idea.title || name)}（クリックで切り替え）"${disabled(canEdit)}>${deckIcon()}<span>${esc(name)}</span></button>`;
    });
  if (!ideas.some((i) => i.id === t.activeIdeaId))
    chips.push(
      `<button type="button" class="deck-chip active" data-rename-deck="" aria-current="true" title="${canEdit ? '編集中のデッキ（クリックして名前を変更）' : '編集中のデッキ'}"${disabled(canEdit)}>${deckIcon()}<span>${esc(deckName(t, null, ideas.length))}</span></button>`,
    );
  return `<div class="deck-history" role="group" aria-label="デッキの切り替え">${chips.join('')}<button type="button" id="new-deck" class="deck-add" aria-label="新しいデッキを追加" title="新しいデッキを追加（今のデッキは保存して、いつでも戻れます）"${disabled(canEdit)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="8" width="11" height="13" rx="2"/><path d="M6.5 8V5.5a2 2 0 0 1 2-2H16a2 2 0 0 1 2 2V12"/><path d="M19 15v6M16 18h6"/></svg><span>デッキを追加</span></button></div>`;
}
// A deck is "デッキ＃n" until it is given a name. The deck being edited may have a name that
// is not saved with it yet (team.deckName).
function deckName(t, idea, index) {
  const own = idea && idea.id === t.activeIdeaId ? (t.deckName ?? idea.name) : idea ? idea.name : t.deckName;
  return own || `デッキ＃${index + 1}`;
}
function activeDeckName(t = team()) {
  const ideas = t.ideas || [],
    at = ideas.findIndex((i) => i.id === t.activeIdeaId);
  return deckName(t, at >= 0 ? ideas[at] : null, at >= 0 ? at : ideas.length);
}
function renameDeckDialog(ideaId) {
  if (!editableTeam()) return;
  const t = team(),
    ideas = t.ideas || [],
    at = ideaId ? ideas.findIndex((i) => i.id === ideaId) : -1,
    index = at >= 0 ? at : ideas.length,
    current = deckName(t, at >= 0 ? ideas[at] : null, index),
    standard = `デッキ＃${index + 1}`;
  openDialog(
    `<h2>デッキの名前を変更</h2><form id="deck-name-form"><label for="deck-name">デッキの名前</label><input id="deck-name" maxlength="40" value="${esc(current === standard ? '' : current)}" placeholder="${standard}"><p class="muted">空欄にすると「${standard}」に戻ります。</p><button class="primary section-actions">名前を保存</button></form>`,
  );
  const input = $('#deck-name');
  input.focus();
  input.select();
  $('#deck-name-form').onsubmit = guarded(async (e) => {
    e.preventDefault();
    // What is being typed in the outline is saved first, so the redraw does not lose it.
    if (editing) await action('discussion', { teamId, ...typedChanges() });
    await action('renameDeck', { teamId, ...(ideaId ? { ideaId } : {}), name: input.value.trim() });
    modal.close();
    toast('デッキの名前を変更しました');
  });
}
const scaleClass = () =>
  `text-scale-${[100, 115, 130, 150].includes(ws.textScale) ? ws.textScale : 115}`;
// ① ワイガヤ: the voice log. While recording is on, speech keeps being added to this record,
// which ②–⑤ use as the context of the discussion.
function talkView() {
  const d = team().discussion,
    canEdit = editableTeam(),
    on = !!talk;
  return `<div class="deck-discussion talk-view ${scaleClass()}"><div class="panel talk-panel"><form id="talk-form"><div class="row between discussion-heading"><h3>ディスカッションの記録</h3><div class="row talk-controls">${SpeechRec && aiAvailable('transcribe') ? `<label class="talk-engine" for="talk-engine">文字起こし</label><select id="talk-engine"${on ? ' disabled' : ''}><option value="browser"${talkEngine() === 'browser' ? ' selected' : ''}>ブラウザー（無料）</option><option value="genspark"${talkEngine() === 'genspark' ? ' selected' : ''}>Genspark（句読点あり・クレジット使用）</option></select>` : ''}<button type="button" id="quote-talk-to-chat" class="text-button" title="選択中の会話（または記録の会話・画像）をAIチャットに引用します">💬 AIチャットに引用</button><button type="button" id="add-record-picture" class="text-button" title="画像を記録の末尾に追加します（記録の上で貼り付け（Ctrl＋V）もできます）"${disabled(canEdit)}>＋ 画像を追加</button><input type="file" id="record-picture-file" accept="image/*" hidden><button type="button" id="record-discussion" class="${on ? 'is-recording' : ''}" aria-pressed="${on}"${disabled(canEdit)}>${micIcon()} ${on ? '録音を停止' : '録音開始'}</button></div></div><div id="audio-status">${talkStatus()}</div>
  <textarea id="transcript" data-draft="transcript" maxlength="100000" hidden${disabled(canEdit)}>${esc(d.transcript)}</textarea>
  <div id="record" class="record transcript" role="group" aria-label="ディスカッションの記録"></div>
  <div class="row between"><span class="save-hint">${talkEngine() === 'browser' ? '録音がONの間は、話したそばから文字にして自動で保存します（無料。ほかのタブに移っても続きます）。文章や画像は、あとから修正・削除できます' : '録音がONの間は、約１分ごとに文字にして自動で保存します（Gensparkのクレジットを使います。ほかのタブに移っても続きます）。文章や画像は、あとから修正・削除できます'}</span></div>${talkEngine() === 'genspark' ? `<p class="muted">${aiStatus('transcribe')}</p>` : ''}</form></div></div>`;
}
// ① The record on the screen: its text in fields that can be edited, and its pictures between
// them. The hidden #transcript holds the whole record (pictures as their lines); the fields
// are drawn from it, and what is typed in them is written back to it.
const recordHint =
  '「録音開始」を押すと、停止するまで話した内容が文字になって、ここにたまっていきます。キーボードで入力・修正もできます。画像は、貼り付け（Ctrl＋V）か「＋ 画像を追加」で入れられます。AIチャットで作ったグラレコや画像、会話の整理、③で作った模擬プレス・ペーパープロトも、この記録の末尾に入ります。';
const talkImageUrl = (id, wsId = ws.id, team_ = teamId) =>
  `/api/workshops/${encodeURIComponent(wsId)}/talk-image?team=${encodeURIComponent(team_)}&image=${encodeURIComponent(id)}&v=${encodeURIComponent(id)}`;
const pictureLabel = (kind) => (kind === '画像' ? '貼り付けた画像' : kind);
function renderRecord() {
  const box = $('#record'),
    source = $('#transcript');
  if (!box || !source) return;
  const canEdit = editableTeam(),
    active = document.activeElement,
    focusId = active && box.contains(active) ? active.id : '',
    caret =
      focusId && typeof active.selectionStart === 'number'
        ? [active.selectionStart, active.selectionEnd]
        : null,
    parts = recordParts(source.value);
  // There is always a place to type at the end.
  if (!parts.length || parts.at(-1).id) parts.push({ text: '' });
  let n = 0;
  box.innerHTML = parts
    .map((p, i) =>
      p.kind === tidyKind
        ? `<figure class="record-picture record-tidy" data-picture="${p.id}" data-kind="${p.kind}"><figcaption><span>${tidyKind}</span><span class="record-picture-actions"><button type="button" class="text-button" data-quote-picture="${p.id}" title="この整理をAIチャットに引用します">💬 引用</button>${canEdit ? `<button type="button" class="text-button danger" data-remove-picture="${p.id}" aria-label="${tidyKind}を削除">削除</button>` : ''}</span></figcaption><div class="tidy-body" data-tidy="${p.id}">${tidyTexts.has(p.id) ? tidyHtml(tidyTexts.get(p.id)) : '<p class="muted">読み込んでいます…</p>'}</div></figure>`
        : p.id
        ? `<figure class="record-picture" data-picture="${p.id}" data-kind="${p.kind}"><button type="button" class="image-open" data-show-picture="${p.id}" aria-label="${pictureLabel(p.kind)}を拡大" title="クリックで拡大"><img src="${talkImageUrl(p.id)}" alt="${pictureLabel(p.kind)}" loading="lazy"></button><figcaption><span>${pictureLabel(p.kind)}</span><span class="record-picture-actions"><button type="button" class="text-button" data-quote-picture="${p.id}" title="この画像をAIチャットに引用します">💬 引用</button>${canEdit ? `<button type="button" class="text-button danger" data-remove-picture="${p.id}" aria-label="${pictureLabel(p.kind)}を削除">削除</button>` : ''}</span></figcaption></figure>`
        : `<textarea id="record-text-${n++}" class="record-text" data-record-text rows="1" aria-label="記録の文章"${i === parts.length - 1 && parts.length === 1 && !p.text ? ` placeholder="${recordHint}"` : ''}${disabled(canEdit)}>${esc(p.text)}</textarea>`,
    )
    .join('');
  $$('[data-record-text]', box).forEach((el) => {
    el.oninput = () => {
      sizeRecordText(el);
      source.value = composeRecord();
      source.dispatchEvent(new Event('input', { bubbles: true }));
    };
    el.onchange = guarded(saveTranscript);
  });
  $$('[data-show-picture]', box).forEach(
    (b) =>
      (b.onclick = () =>
        showRecordPicture(b.dataset.showPicture, b.closest('[data-kind]').dataset.kind)),
  );
  $$('[data-quote-picture]', box).forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        const pictureKind = b.closest('[data-kind]').dataset.kind;
        quoteToAdviceChat(
          pictureKind === tidyKind
            ? { kind: 'text', text: await tidyQuote(b.dataset.quotePicture) }
            : { kind: 'image', id: b.dataset.quotePicture, pictureKind },
        );
      })),
  );
  $$('[data-tidy]', box).forEach(async (el) => {
    if (tidyTexts.has(el.dataset.tidy)) return;
    try {
      el.innerHTML = tidyHtml(await loadTidy(el.dataset.tidy));
    } catch {
      el.innerHTML = '<p class="muted">整理した文章を読み込めませんでした</p>';
    }
  });
  $$('[data-remove-picture]', box).forEach(
    (b) => (b.onclick = guarded(() => removeRecordPicture(b.dataset.removePicture))),
  );
  // A picture changes the height of the record when it has loaded.
  $$('img', box).forEach((img) =>
    img.addEventListener('load', () => talk && (box.scrollTop = box.scrollHeight), { once: true }),
  );
  $$('[data-record-text]', box).forEach(sizeRecordText);
  const next = focusId && document.getElementById(focusId);
  if (next) {
    next.focus({ preventScroll: true });
    if (caret)
      try {
        next.setSelectionRange(...caret);
      } catch {}
  }
}
function sizeRecordText(el) {
  el.style.height = 'auto';
  if (el.scrollHeight) el.style.height = `${el.scrollHeight + 2}px`;
}
window.addEventListener('resize', () => $$('[data-record-text]').forEach(sizeRecordText));
function composeRecord() {
  const out = [];
  for (const el of $('#record')?.children || [])
    if (el.matches('[data-record-text]')) {
      const value = el.value.replace(/^\n+|\n+$/g, '');
      if (value.trim()) out.push(value);
    } else if (el.dataset.picture) out.push(pictureMark(el.dataset.kind, el.dataset.picture));
  return out.join('\n');
}
// 「会話の整理」: kept beside the pictures, as words, and read once.
const tidyKind = '会話の整理';
const tidyTexts = new Map();
async function loadTidy(id, wsId = ws.id, team_ = teamId) {
  if (!tidyTexts.has(id)) tidyTexts.set(id, (await api(talkImageUrl(id, wsId, team_))).text);
  return tidyTexts.get(id);
}
const tidyQuote = async (id) => [...(await loadTidy(id)).replace(/\*\*/g, '')].slice(0, 2000).join('');
// Lines starting with ・ become a list, blank lines part the topics, **words** are keywords.
function tidyHtml(text) {
  const marked = (line) => esc(line).replace(/\*\*(.+?)\*\*/g, '<strong class="keyword">$1</strong>');
  const out = [];
  let items = [];
  const flush = () => {
    if (items.length) out.push(`<ul>${items.map((item) => `<li>${marked(item)}</li>`).join('')}</ul>`);
    items = [];
  };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const item = /^(?:・|•|[-*]\s)\s*(.*)$/.exec(line);
    if (item) items.push(item[1]);
    else {
      flush();
      out.push(line ? `<p>${marked(line)}</p>` : '<p class="tidy-gap" aria-hidden="true"></p>');
    }
  }
  flush();
  return out.join('');
}
function showRecordPicture(id, kind, wsId = ws.id, team_ = teamId) {
  const url = talkImageUrl(id, wsId, team_);
  openDialog(
    `<h2>${esc(pictureLabel(kind))}</h2><img class="image-large" src="${url}" alt="${esc(pictureLabel(kind))}"><div class="row section-actions"><a class="text-button" href="${url}" download="${esc(kind)}.png">画像を保存 ↓</a></div>`,
  );
}
async function removeRecordPicture(id) {
  const source = $('#transcript');
  if (!source || !editableTeam()) return;
  const what = recordParts(source.value).find((p) => p.id === id)?.kind === tidyKind ? tidyKind : '画像';
  if (!confirm(`この${what}を記録から削除しますか？`)) return;
  const activeWs = ws.id,
    key = `${ws.id}/${teamId}/${TAB.talk}`;
  const result = await api(`/api/workshops/${ws.id}/action`, {
    action: 'discussion',
    payload: {
      teamId,
      // What is being typed is saved with it.
      transcript: source.value
        .split('\n')
        .filter((line) => pictureLine.exec(line.trim())?.[2] !== id)
        .join('\n'),
      transcriptBase: source.defaultValue,
    },
    revision: ws.revision,
    requestId: crypto.randomUUID(),
  });
  if (ws?.id !== activeWs) return;
  ws = result;
  pending = null;
  forgetDraft(key);
  editing = false;
  render();
  toast(`${what}を記録から削除しました`);
}
// A picture for the record or the map is made smaller first (at most 1600 px, JPEG), so a
// screenshot or a photo does not weigh the workshop down.
async function shrinkPicture(file) {
  const url = URL.createObjectURL(file),
    img = new Image();
  try {
    await new Promise((ok, ng) => {
      img.onload = ok;
      img.onerror = () => ng(Error('この画像は読み込めませんでした'));
      img.src = url;
    });
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight)),
      canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    return {
      image: canvas.toDataURL('image/jpeg', 0.85).split(',')[1],
      width: canvas.width,
      height: canvas.height,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}
// ① A pasted or chosen picture goes to the end of the record.
async function addRecordPicture(file) {
  if (!editableTeam()) return;
  const activeWs = ws.id,
    activeTeam = teamId,
    picture = await shrinkPicture(file);
  // Text being typed is saved first, so the picture comes after it.
  await saveTranscript();
  const result = await api(`/api/workshops/${activeWs}/talk-image`, { teamId: activeTeam, ...picture });
  if (ws?.id !== activeWs || teamId !== activeTeam) return;
  ws = result;
  pending = null;
  if (!editing) forgetDraft(`${ws.id}/${teamId}/${TAB.talk}`);
  render();
  const box = $('#record');
  if (box) box.scrollTop = box.scrollHeight;
  toast('画像を記録の末尾に追加しました');
}

function deckPanel(canEdit) {
  const t = team();
  return `<div class="panel casino-deck"><div class="panel-title"><h3>アイデアデッキ <span class="muted">${t.deck.length} / 5 枚</span></h3>${deckHistory(canEdit)}</div><div class="deck" id="deck">${Array.from(
    { length: 5 },
    (_, i) => {
      const n = t.nodes.find((n) => n.id === deckPositions()[i]);
      return `<div class="slot ${n ? 'filled' : ''}" data-slot="${i}">${n ? `<article class="deck-card sticky g${n.group}" data-deck-card="${n.id}"><span class="badge">${ws.votes.cards.totals[n.id] || 0}</span><button class="remove" data-remove-deck="${n.id}" aria-label="デッキから外す"${disabled(canEdit)}>×</button><p>${esc(n.text)}</p></article>` : '<span aria-hidden="true">＋</span>'}<span class="slot-number">0${i + 1}</span></div>`;
    },
  ).join('')}</div></div>`;
}
// ③ カードで議論深耕: the five-card deck, and below it the cards that got votes in ②.
function cardDeckView() {
  const t = team(),
    d = t.discussion,
    canEdit = editableTeam();
  const field = (key, label, max, placeholder = '') =>
    `<div class="outline-field"><label for="${key}">${label}</label><input id="${key}" data-draft="${key}" maxlength="${max}" value="${esc(d[key] || '')}" placeholder="${placeholder}"${disabled(canEdit)}></div>`;
  const overview = `${field('headline', '一言で言うと', 100, '企画の価値を一言で')}
  <div class="outline-row">${field('who', 'Who', 40, '誰に')}${field('what', 'What', 40, 'どんな価値を提供するか')}${field('how', 'How', 120, 'どうやって実現するか')}</div>
  <fieldset class="features"><legend>３つの特長</legend><div class="outline-row">${[0, 1, 2].map((i) => `<div><label class="sr-only" for="feature-${i}">特長${i + 1}</label><textarea id="feature-${i}" data-draft="feature-${i}" class="feature-line" rows="2" maxlength="200" placeholder="${i + 1}．特長を１行の文章で"${disabled(canEdit)}>${esc(d.features?.[i] || '')}</textarea></div>`).join('')}</div></fieldset>
  <p class="save-hint">入力した内容は自動で保存します。作成した模擬プレスとペーパープロトは、この下と、①のディスカッションの記録の末尾に入ります。</p>
  <section class="press-panel" id="press-panel">${pressPaper(d)}<details class="press-edit"${pressEditOpen ? ' open' : ''}><summary>模擬プレスの原稿を修正する</summary><textarea id="pressRelease" data-draft="pressRelease" class="press-release" maxlength="3000" placeholder="生成した原稿がここに入ります。確認・修正できます"${disabled(canEdit)}>${esc(d.pressRelease || '')}</textarea><p class="muted">【タイトル】【リード見出し】【リード】【記事】ラベル｜小見出し【ポイント】の行で紙面の場所が決まります。この欄を閉じると、修正が上の紙面に反映されます。</p></details></section>
  ${
    t.image
      ? `<figure class="proto-figure" id="proto-figure"><button type="button" class="image-open" data-image="${esc(t.id)}" aria-label="ペーパープロトタイプを拡大" title="クリックで拡大"><img src="${teamImageUrl(t)}" alt="ペーパープロトタイプ"></button><figcaption>ペーパープロトタイプ（${esc(activeDeckName(t))}）· ④で各班の案と見比べて投票できます</figcaption></figure>`
      : '<p class="muted proto-empty">「ペーパープロト作成」を押すと、概要と模擬プレスの内容を１枚の画像にして、ここに入れます。</p>'
  }`;
  const actions = `<div class="row fold-actions"><button type="button" data-ai="summarize" class="primary" title="選んだカードと①の記録から、一言で言うと・Who・What・How・３つの特長を書き出します"${disabled(canEdit)}>✧ 自動生成</button><button type="button" data-ai="pressRelease" class="primary generate-button press-button" title="アイデアの概要と選んだカードを中心に、模擬プレスリリースを作ります"${disabled(canEdit)}>模擬プレスの作成</button><button type="button" data-ai="image" class="visualize-button generate-button" title="アイデアの概要と選んだカードを中心に、１枚の画像（ペーパープロトタイプ）を作ります（1〜3分）"${disabled(canEdit)}>ペーパープロト作成</button></div>`;
  return `<div class="deck-workspace">${deckPanel(canEdit)}${cardView()}</div>
  <div class="deck-discussion deck-sheet idea-sheet press-sheet ${scaleClass()}"><form id="discussion-form">${foldSection('overview', 'アイデアの概要', actions, overview, 'overview-section')}${foldSection(
    'evaluation',
    'アイデアの評価',
    `<div class="row fold-actions"><button type="button" data-ai="evaluate" class="primary" title="アイデアの概要と選んだカードを中心に、4つの切り口（各25点・100点満点）で評価します"${disabled(canEdit)}>✧ 自動評価</button></div>`,
    assessmentView(d.assessment),
    'evaluation-section',
  )}</form></div>`;
}
// ③ アイデアの評価: the four points of view, 25 points each (see server/evaluation.js).
const evaluationAxes = [
  ['urgency', '課題の切実さ'],
  ['value', '価値の大きさ'],
  ['clarity', '価値の伝わり易さ'],
  ['business', '事業の大きさ'],
];
// The evaluation as a page: the total out of 100 first, then what is good, then advice for
// each point of view with its score.
function assessmentView(e) {
  if (!e)
    return '<p class="muted assessment-empty">「自動評価」を押すと、このアイデアを「課題の切実さ」「価値の大きさ」「価値の伝わり易さ」「事業の大きさ」の4つの切り口（各25点・100点満点）で評価し、良い点と、点数を伸ばすためのアドバイスをここに表示します。</p>';
  const when = new Date(e.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `<article class="assessment" id="assessment" aria-label="アイデアの評価">
    <header class="assessment-total"><div class="assessment-score"><span class="assessment-number">${e.total}</span><span class="assessment-max">/ 100点</span></div><div class="assessment-head"><span class="eyebrow">総合評価</span><progress class="assessment-bar" max="100" value="${e.total}" aria-label="総合評価 ${e.total}点 / 100点"></progress>${e.summary ? `<p class="assessment-summary">${esc(e.summary)}</p>` : ''}<small class="muted">${esc(when)} に評価（${esc(activeDeckName())}）。概要やデッキを直したら、もう一度「自動評価」を押すと更新できます。</small></div></header>
    ${e.good?.length ? `<section class="assessment-good"><h4>良い点</h4><ul>${e.good.map((line) => `<li>${esc(line)}</li>`).join('')}</ul></section>` : ''}
    <section class="assessment-advice"><h4>点数を伸ばすためのアドバイス</h4><div class="assessment-axes">${evaluationAxes
      .map(
        ([key, name], i) =>
          `<article class="assessment-axis" data-axis="${key}"><header><span class="axis-name">${['①', '②', '③', '④'][i]} ${name}</span><span class="axis-score"><strong>${e.scores?.[key] ?? 0}</strong> / 25点</span></header><progress class="assessment-bar" max="25" value="${e.scores?.[key] ?? 0}" aria-label="${name} ${e.scores?.[key] ?? 0}点 / 25点"></progress><p>${esc(e.advice?.[key] || '')}</p></article>`,
      )
      .join('')}</div></section></article>`;
}
// The press release text → the parts of a newspaper page. The text keeps simple marks that
// people can edit by hand:
//   【タイトル】… 【リード見出し】… 【リード】… 【記事】ラベル｜小見出し (+ body lines) …
//   【ポイント】見出し (+ ・items)
// Older releases (a title, then 【…】 sections) are read too: each section becomes an article.
function pressParts(value) {
  const out = { title: '', leadHead: '', lead: [], articles: [], points: null, loose: [] };
  let current = null,
    awaitingTitle = false;
  for (const raw of String(value || '').split('\n')) {
    const line = raw.trim().replace(/^[#＃]+\s*/, '');
    if (!line) continue;
    const mark = /^【\s*([^】]+?)\s*】\s*(.*)$/.exec(line);
    if (mark) {
      const tag = mark[1],
        rest = mark[2].trim();
      if (tag === 'タイトル' || tag === '見出し') {
        if (rest) out.title = rest;
        else awaitingTitle = true;
        current = null;
      } else if (tag === 'リード見出し') {
        out.leadHead = rest;
        current = null;
      } else if (tag === 'リード' || tag === '主文') {
        current = out.lead;
        if (rest) current.push(rest);
      } else if (tag === '本文') {
        current = out.loose;
        if (rest) current.push(rest);
      } else if (tag === 'ポイント') {
        out.points = { heading: rest, items: [] };
        current = out.points.items;
      } else {
        // 【記事】ラベル｜小見出し, or any other 【…】 heading of an older release.
        const [first, ...more] = (tag === '記事' ? rest : tag).split(/[｜|]/);
        const article = {
          label: more.length ? first.trim() : '',
          heading: (more.length ? more.join('｜') : first).trim(),
          body: tag === '記事' || !rest ? [] : [rest],
        };
        out.articles.push(article);
        current = article.body;
      }
      continue;
    }
    if (awaitingTitle) {
      out.title = line;
      awaitingTitle = false;
    } else if (current)
      current.push(current === out.points?.items ? line.replace(/^[・\-*●]\s*/, '') : line);
    else out.loose.push(line);
  }
  if (!out.title && out.loose.length > 1) out.title = out.loose.shift();
  if (!out.lead.length && out.loose.length) {
    out.lead = out.loose;
    out.loose = [];
  }
  return out;
}
// The page itself, after a morning paper: cream paper, dark ink, a masthead with the title and
// a boxed date and team, a double rule, the lead across the page, then two columns of articles.
function pressPaper(d) {
  if (!String(d.pressRelease || '').trim())
    return '<p class="muted press-empty">「模擬プレスの作成」を押すと、ここに新聞の紙面のような模擬プレスリリースが入ります。</p>';
  const p = pressParts(d.pressRelease),
    t = team(),
    ideas = t.ideas || [],
    at = ideas.findIndex((i) => i.id === t.activeIdeaId),
    date = new Date().toLocaleDateString('ja-JP', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'short',
    }),
    paragraphs = (lines) => lines.map((line) => `<p>${esc(line)}</p>`).join('');
  return `<article class="press-paper np"><header class="np-mast"><h2 class="np-title">${esc(p.title || d.headline || '模擬プレスリリース')}</h2><div class="np-box"><strong>模擬プレスリリース</strong><span>${esc(date)}</span><span>${esc(t.name)}</span><span>${esc(activeDeckName(t))}</span></div></header>${
    p.leadHead || p.lead.length
      ? `<section class="np-lead">${p.leadHead ? `<h3>${esc(p.leadHead)}</h3>` : ''}${paragraphs(p.lead)}</section>`
      : ''
  }${
    p.articles.length
      ? `<div class="np-cols">${p.articles.map((a) => `<section class="np-article">${a.label ? `<span class="np-kicker">${esc(a.label)}</span>` : ''}<h4>${esc(a.heading)}</h4>${paragraphs(a.body)}</section>`).join('')}</div>`
      : ''
  }${
    p.points?.items.length
      ? `<section class="np-points"><span class="np-kicker">POINT</span><h4>${esc(p.points.heading || 'ポイント')}</h4><ul>${p.points.items.map((item) => `<li>${esc(item)}</li>`).join('')}</ul></section>`
      : ''
  }${p.loose.length ? `<section class="np-lead np-rest">${paragraphs(p.loose)}</section>` : ''}<footer class="np-foot"><span>${esc(ws.name)}</span><span>ワークショップで作成した模擬のプレスリリースです</span></footer></article>`;
}
let pressEditOpen = false;
// ④ saves what was typed as soon as a field is left; there is no save button.
// ① saves what was typed in the record as soon as the field is left (there is no save button).
async function saveTranscript() {
  const input = $('#transcript');
  if (!editing || tab !== TAB.talk || !input || !editableTeam()) return;
  const activeWs = ws.id,
    activeTeam = teamId,
    key = `${activeWs}/${activeTeam}/${TAB.talk}`,
    text = input.value;
  if (text === input.defaultValue) return void (editing = false);
  const result = await api(`/api/workshops/${ws.id}/action`, {
    action: 'discussion',
    payload: { teamId: activeTeam, transcript: text, transcriptBase: input.defaultValue },
    revision: ws.revision,
    requestId: crypto.randomUUID(),
  });
  if (ws?.id !== activeWs) return;
  ws = result;
  pending = null;
  if (drafts.get(key)?.transcript === text) forgetDraft(key);
  const now = $('#transcript');
  if (tab === TAB.talk && teamId === activeTeam && now?.value === text) {
    editing = false;
    // Lines others added meanwhile were merged in by the server: show them.
    const merged = ws.teams[activeTeam].discussion.transcript;
    now.value = now.defaultValue = merged;
    if (merged.trim() !== text.trim()) renderRecord();
  }
}
async function saveOutline() {
  if (!editing || !$('#discussion-form') || !editableTeam()) return;
  const activeWs = ws.id,
    activeTeam = teamId,
    changes = typedChanges();
  if (!Object.keys(changes).length) return void (editing = false);
  const result = await api(`/api/workshops/${ws.id}/action`, {
    action: 'discussion',
    payload: { teamId, ...changes },
    revision: ws.revision,
    requestId: crypto.randomUUID(),
  });
  if (ws?.id !== activeWs || teamId !== activeTeam) return;
  ws = result;
  pending = null;
  markSaved(changes);
}
// ④ 模擬プレスの作成: the deck chosen in ③, the outline of the idea on one screen, and below
// them the generated press release.
const teamImageUrl = (t) =>
  `/api/workshops/${encodeURIComponent(ws.id)}/team-image?team=${encodeURIComponent(t.id)}&v=${encodeURIComponent(t.image?.key || '')}`;
// ④ shows every deck that has a generated image as its own entry.
function ideaEntries() {
  const out = [];
  for (const t of Object.values(ws.teams)) {
    (t.ideas || []).forEach((idea, i) => {
      if (idea.image)
        out.push({ team: t, target: idea.id, label: deckName(t, idea, i), discussion: idea.discussion, src: `/api/workshops/${encodeURIComponent(ws.id)}/idea-image?idea=${encodeURIComponent(idea.id)}&v=${encodeURIComponent(idea.image.key)}` });
    });
    // Images made before decks were saved belong to the team itself.
    if (t.image && !(t.ideas || []).some((i) => i.id === t.activeIdeaId && i.image))
      out.push({ team: t, target: t.id, label: '', discussion: t.discussion, src: teamImageUrl(t) });
  }
  return out;
}
function ideaView() {
  const teams = ideaEntries(),
    can = writable();
  return `<div class="panel"><div class="panel-title"><h3>チームのアイディア <span class="muted">${teams.length} 件</span></h3><span class="muted">どの班の案にも、何票でも投票できます</span></div>${teams.length ? `<div class="ideas-grid">${teams.map((e) => { const t = e.team, k = e.target, name = esc(t.name + (e.label ? ' ' + e.label : '')); return `<article class="idea"><span class="badge">${ws.votes.ideas.totals[k] || 0}</span><button class="image-open" data-idea-entry="${k}" aria-label="${name}の画像を拡大"><img src="${e.src}" alt="${esc(e.discussion.what || t.name + 'のアイディア')}"></button><div class="idea-body"><h3>${esc(t.name)}${e.label ? ` <span class="pill deck-pill">${esc(e.label)}</span>` : ''}</h3>${e.discussion.headline ? `<p><strong>${esc(e.discussion.headline)}</strong></p>` : ''}<p>${esc(e.discussion.what || 'チームのアイディア')}</p><div class="sticky-votes"><button data-vote="ideas" data-target="${k}" data-delta="-1" aria-label="${name}の投票を取り消す"${disabled(can && (ws.votes.ideas.mine[k] || 0) > 0)}>−</button><span>あなたの投票 ${ws.votes.ideas.mine[k] || 0}</span><button data-vote="ideas" data-target="${k}" data-delta="1" aria-label="${name}へ投票する"${disabled(can)}>＋</button></div></div></article>`; }).join('')}</div>` : '<div class="empty"><span class="symbol">▧</span><strong>チームのアイディアが、ここに集まります。</strong>生成した画像を、全チームで見比べて投票できます。<br>画像は③の「ペーパープロト作成」で作ります。</div>'}</div>`;
}
function selectTopic(id) {
  selected = id;
  color = team().nodes.find((n) => n.id === id)?.group ?? color;
  $$('[data-node],.map-root').forEach((b) =>
    b.classList.toggle('selected', (b.dataset.node || 'theme') === id),
  );
  const actions = $('#topic-actions');
  if (actions) actions.disabled = !editableTeam() || !selected;
  for (const [selector, direction] of [
    ['#move-topic-up', -1],
    ['#move-topic-down', 1],
  ]) {
    const button = $(selector);
    if (button) button.disabled = !editableTeam() || !siblingTarget(id, direction);
  }
  if ($('#color-pop')) $('#color-pop').hidden = true;
  refreshPin();
  applyMarks();
}
// ② A box drawn with the mouse on the empty part of the map chooses the branches it touches
// (instead of selecting the words on the screen, which loses the levels and colours).
function bindMapBox() {
  const scroll = $('.map-scroll');
  if (!scroll) return;
  scroll.addEventListener('pointerdown', (start) => {
    if (start.button !== 0 || start.pointerType !== 'mouse' || inlineEdit || editing) return;
    if (start.target.closest('button,input,textarea')) return;
    // The scroll bars keep working.
    const area = scroll.getBoundingClientRect();
    if (
      start.target === scroll &&
      (start.clientX - area.left > (scroll.clientWidth || Infinity) ||
        start.clientY - area.top > (scroll.clientHeight || Infinity))
    )
      return;
    start.preventDefault();
    document.activeElement?.blur?.();
    document.getSelection()?.removeAllRanges();
    const before = new Set(start.ctrlKey || start.metaKey ? marked : []),
      controller = new AbortController();
    let box;
    const finish = () => {
      controller.abort();
      // A click on the empty map clears what was chosen.
      if (!box && !before.size) marked.clear();
      box?.remove();
      applyMarks();
      const count = markedRoots().length;
      if (box && count) toast(`${count}件の枝を選びました。Ctrl＋Cで子ごとコピーできます`);
    };
    document.addEventListener(
      'pointermove',
      (event) => {
        if (!box && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6) return;
        if (!box) {
          box = document.createElement('div');
          box.className = 'map-select-box';
          document.body.appendChild(box);
        }
        const left = Math.min(start.clientX, event.clientX),
          top = Math.min(start.clientY, event.clientY),
          right = Math.max(start.clientX, event.clientX),
          bottom = Math.max(start.clientY, event.clientY);
        Object.assign(box.style, {
          left: `${left}px`,
          top: `${top}px`,
          width: `${right - left}px`,
          height: `${bottom - top}px`,
        });
        marked = new Set(before);
        $$('#mindmap [data-node]').forEach((node) => {
          const r = node.getBoundingClientRect();
          if (r.left < right && r.right > left && r.top < bottom && r.bottom > top)
            marked.add(node.dataset.node);
        });
        applyMarks();
      },
      { signal: controller.signal },
    );
    document.addEventListener('pointerup', finish, { signal: controller.signal });
    document.addEventListener('pointercancel', finish, { signal: controller.signal });
  });
}
function siblingTarget(id, direction) {
  const node = team()?.nodes.find((n) => n.id === id);
  if (!node) return null;
  const siblings = team().nodes.filter((n) => (n.parent || 'theme') === (node.parent || 'theme'));
  return siblings[siblings.findIndex((n) => n.id === id) + direction];
}
async function moveTopicVertical(id, direction) {
  if (!editableTeam() || inlineEdit || editing) return;
  const target = siblingTarget(id, direction);
  if (!target) return;
  selected = id;
  await action('reorderTopic', {
    teamId,
    id,
    targetId: target.id,
    position: direction < 0 ? 'before' : 'after',
  });
  requestAnimationFrame(() => $(`[data-node="${id}"]`)?.focus({ preventScroll: true }));
}
// ② Several branches can be chosen at once (Ctrl＋click, or a box drawn with the mouse) and
// are copied together, each with everything under it.
let marked = new Set(),
  markMode = false; // 「複数」: each tap adds or removes a branch (touch screens).
function deleteMarkedTopics() {
  return guarded(async () => {
    if (!editableTeam() || inlineEdit || editing) return;
    const ids = markedRoots().map((n) => n.id);
    if (!ids.length) return;
    const before = team().nodes.length;
    selected = 'theme';
    if (modal.open) modal.close();
    await action('deleteNode', { teamId, ids });
    marked.clear();
    markMode = false;
    render();
    toast(`${before - team().nodes.length}件のトピックをまとめて削除しました。Ctrl＋Zで取り消せます`);
  })();
}
// What is chosen, and what can be done with it, shown over the map.
function markBar(count) {
  $('#mark-bar')?.remove();
  $('#multi-fab')?.setAttribute('aria-pressed', String(markMode));
  if (!count && !markMode) return;
  const bar = document.createElement('div');
  bar.id = 'mark-bar';
  bar.className = 'mark-bar';
  bar.innerHTML = `<span role="status">${count ? `${count}件を選択中（子を含む）` : '選ぶ項目をタップしてください'}</span><button type="button" id="mark-delete" class="danger"${disabled(count && editableTeam())}>まとめて削除</button><button type="button" id="mark-clear">解除</button>`;
  $('.map-panel')?.appendChild(bar);
  $('#mark-delete').onclick = () => deleteMarkedTopics();
  $('#mark-clear').onclick = () => {
    marked.clear();
    markMode = false;
    applyMarks();
  };
}
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented || !['Delete', 'Backspace'].includes(event.key)) return;
  if (!marked.size || !mapClipboardTarget(event)) return;
  event.preventDefault();
  deleteMarkedTopics();
});
function markedRoots() {
  const nodes = team().nodes,
    byId = new Map(nodes.map((n) => [n.id, n]));
  return nodes.filter((n) => {
    if (!marked.has(n.id)) return false;
    const seen = new Set();
    for (let p = byId.get(n.parent); p && !seen.has(p.id); p = byId.get(p.parent)) {
      if (marked.has(p.id)) return false;
      seen.add(p.id);
    }
    return true;
  });
}
function applyMarks() {
  if (!$('#mindmap')) return;
  const known = new Set(team().nodes.map((n) => n.id));
  for (const id of marked) if (!known.has(id)) marked.delete(id);
  const inside = new Set(marked);
  let changed = inside.size > 0;
  while (changed) {
    changed = false;
    for (const n of team().nodes)
      if (inside.has(n.parent) && !inside.has(n.id)) {
        inside.add(n.id);
        changed = true;
      }
  }
  $$('#mindmap [data-node]').forEach((b) => b.classList.toggle('marked', inside.has(b.dataset.node)));
  markBar(inside.size);
}
// The clipboard holds text only, so the colours of what was copied are remembered here (in
// this browser) and put back when exactly that text is pasted.
let copiedColors = null;
const clipKey = (text) => String(text).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
function rememberColors(text, groups) {
  copiedColors = { text: clipKey(text), groups };
  try {
    localStorage.setItem('workshop-map-copy', JSON.stringify(copiedColors));
  } catch {}
}
function colorsFor(text) {
  let saved = copiedColors;
  try {
    saved = JSON.parse(localStorage.getItem('workshop-map-copy')) || saved;
  } catch {}
  return saved?.text === clipKey(text) ? saved.groups : undefined;
}
// The chosen branches (or the selected one) as indented text.
function outlineText() {
  const t = team(),
    lines = [],
    groups = [];
  const visit = (id, depth) => {
    const node = t.nodes.find((n) => n.id === id);
    if (!node) return;
    lines.push('\t'.repeat(depth) + node.text.replace(/[\r\n\t]+/g, ' '));
    groups.push(node.group || 0);
    for (const child of t.nodes.filter((n) => n.parent === id)) visit(child.id, depth + 1);
  };
  const roots = markedRoots(),
    anchorId = selected || 'theme';
  if (roots.length) roots.forEach((n) => visit(n.id, 0));
  else if (anchorId === 'theme') {
    lines.push((t.rootText || ws.theme).replace(/[\r\n\t]+/g, ' '));
    groups.push(0);
    for (const n of t.nodes.filter((n) => n.parent === 'theme' || n.parent === null))
      visit(n.id, 1);
  } else visit(anchorId, 0);
  const text = lines.join('\r\n');
  rememberColors(text, groups);
  return text;
}
async function pasteMapOutline(text, anchorId = selected || 'theme', placement = 'child') {
  if (!editableTeam()) throw Error('自分のチームの編集可能なマップで貼り付けてください');
  if (inlineEdit || editing) throw Error('文字の編集を確定してから貼り付けてください');
  const before = new Set(team().nodes.map((n) => n.id));
  collapsedTopics().delete(anchorId);
  const groups = colorsFor(text);
  if (anchorId !== 'theme' && !team().nodes.some((n) => n.id === anchorId)) anchorId = 'theme';
  await action('pasteOutline', { text, anchorId, placement, teamId, ...(groups ? { groups } : {}) });
  const first = team().nodes.find((n) => !before.has(n.id));
  if (first) selectTopic(first.id);
  toast(`${team().nodes.length - before.size}件のトピックを階層ごと貼り付けました`);
}
function pasteOutlineDialog() {
  const anchorId = selected || 'theme';
  if (!editableTeam() || inlineEdit) return;
  openDialog(
    `<h2>トピックを貼り付け</h2><p class="muted">MindManagerでコピーした内容を下に貼り付けてください。TAB・スペースの字下げを階層として取り込みます。</p><form id="paste-outline-form"><label for="paste-outline-text">コピーしたトピック</label><textarea id="paste-outline-text" rows="12" maxlength="512000" spellcheck="false" required></textarea><label for="paste-outline-position">追加する場所</label><select id="paste-outline-position"><option value="child">選択トピックの子として追加</option><option value="sibling">選択トピックと同じ階層に追加</option></select><button class="primary section-actions">階層を保って貼り付ける</button></form>`,
  );
  $('#paste-outline-text').focus();
  $('#paste-outline-form').onsubmit = guarded(async (e) => {
    e.preventDefault();
    const button = e.target.querySelector('button');
    button.disabled = true;
    try {
      await pasteMapOutline(
        $('#paste-outline-text').value,
        anchorId,
        $('#paste-outline-position').value,
      );
      modal.close();
    } finally {
      button.disabled = false;
    }
  });
}
async function copyOutline() {
  const text = outlineText();
  try {
    await navigator.clipboard.writeText(text);
    toast('選んだトピックと子孫をMindManager互換テキストでコピーしました');
  } catch {
    openDialog(
      `<h2>トピックをコピー</h2><p>下の文字をCtrl＋Cでコピーできます。</p><textarea id="copy-outline-text" rows="12" readonly>${esc(text)}</textarea>`,
    );
    $('#copy-outline-text').select();
  }
}
const mapClipboardTarget = (event) =>
  sessionEntered &&
  me &&
  ws &&
  team() &&
  tab === 1 &&
  !modal.open &&
  !inlineEdit &&
  !editing &&
  !event.target.closest?.('input,textarea,[contenteditable="true"]');
document.addEventListener('paste', (event) => {
  if (!mapClipboardTarget(event) || !editableTeam()) return;
  // Copied text becomes topics. Mind map apps (MindManager and others) put a picture of the
  // map on the clipboard together with its text: the text wins. Only a clipboard that holds
  // a picture and no text (a screenshot, a copied image) pastes a picture topic.
  const text = event.clipboardData?.getData('text/plain');
  if (text?.trim()) {
    event.preventDefault();
    void guarded(() => pasteMapOutline(text))();
    return;
  }
  const picture = [...(event.clipboardData?.items || [])]
    .find((item) => item.kind === 'file' && item.type.startsWith('image/'))
    ?.getAsFile();
  if (!picture) return;
  event.preventDefault();
  void guarded(() => pasteTopicImage(picture))();
});
document.addEventListener('copy', (event) => {
  if (!mapClipboardTarget(event) || document.getSelection()?.toString()) return;
  if (!event.clipboardData) return;
  event.clipboardData.setData('text/plain', outlineText());
  event.preventDefault();
});
// Put a pasted picture on the selected topic. It is made smaller first (at most 1600 px,
// JPEG), so a screenshot or a photo does not weigh the workshop down.
async function pasteTopicImage(file) {
  // The picture becomes a child of the selected topic (of the centre when none is selected).
  const parentId = selected && team().nodes.some((n) => n.id === selected) ? selected : 'theme';
  ws = await api(`/api/workshops/${ws.id}/node-image`, {
    teamId,
    parentId,
    ...(await shrinkPicture(file)),
  });
  // Show it even if its parent was folded.
  collapsedTopics().delete(parentId);
  render();
  toast('画像をトピックとして貼り付けました（ダブルクリックで拡大、Deleteで削除、Ctrl＋Zで取り消し）');
}
// A topic that is a pasted picture (its text is only a placeholder).
const isImageTopic = (n) => !!n.image && n.text === '（画像）';
const topicImageUrl = (n) =>
  `/api/workshops/${encodeURIComponent(ws.id)}/node-image?team=${encodeURIComponent(teamId)}&node=${encodeURIComponent(n.id)}&v=${encodeURIComponent(n.image.key)}`;
function showTopicImage(id) {
  const n = team().nodes.find((x) => x.id === id);
  if (!n?.image) return;
  openDialog(
    `<h2>${esc(n.text)}</h2><img class="image-large" src="${topicImageUrl(n)}" alt="${esc(n.text)}の画像"><div class="row section-actions"><button id="remove-topic-image"${disabled(editableTeam())}>${isImageTopic(n) ? 'この画像を削除' : 'この画像を外す'}</button></div>`,
  );
  $('#remove-topic-image').onclick = guarded(async () => {
    // A picture topic is deleted as a topic (Ctrl+Z brings it back).
    if (isImageTopic(n)) return deleteMapTopic(id);
    ws = await api(`/api/workshops/${ws.id}/node-image`, { teamId, nodeId: id, remove: true });
    modal.close();
    render();
  });
}
function beginInline(id, placement) {
  if (!editableTeam() || recording || recordingStarting) return;
  if (inlineEdit) return;
  if (editing) return toast('入力欄の内容を保存してからトピックを編集してください', true);
  const anchor = team().nodes.find((n) => n.id === id);
  if (id !== 'theme' && !anchor) return;
  const isNew = !!placement;
  inlineEdit = {
    id: isNew ? crypto.randomUUID() : id,
    isNew,
    anchorId: id,
    placement,
    wsId: ws.id,
    teamId,
    text: isNew ? '' : id === 'theme' ? team().rootText || ws.theme : anchor?.text || '',
    parent: isNew
      ? id === 'theme'
        ? 'theme'
        : placement === 'child'
          ? id
          : anchor?.parent
      : anchor?.parent,
    group: anchor?.group || 0,
  };
  if (isNew) collapsedTopics().delete(inlineEdit.parent);
  selected = inlineEdit.id;
  render();
}
function commitInline() {
  const edit = inlineEdit;
  if (!edit) return Promise.resolve(true);
  if (edit.commitPromise) return edit.commitPromise;
  edit.commitPromise = commitInlineNow();
  edit.commitPromise.finally(() => {
    delete edit.commitPromise;
  });
  return edit.commitPromise;
}
async function commitInlineNow() {
  const edit = inlineEdit;
  if (!edit) return true;
  if (edit.saving) return false;
  if (!edit.text.trim()) {
    inlineEdit = null;
    editing = false;
    selected = edit.isNew ? edit.anchorId : edit.id;
    if (selected !== 'theme' && !team().nodes.some((n) => n.id === selected)) selected = 'theme';
    render();
    return true;
  }
  edit.saving = true;
  try {
    const before = new Set(team().nodes.map((n) => n.id));
    const result = await api(`/api/workshops/${edit.wsId}/action`, {
      action: edit.isNew ? 'createTopic' : edit.id === 'theme' ? 'topicTheme' : 'node',
      payload: {
        teamId: edit.teamId,
        id: edit.id,
        text: edit.text,
        placement: edit.placement,
        anchorId: edit.anchorId,
      },
      revision: ws.revision,
      requestId: crypto.randomUUID(),
    });
    inlineEdit = null;
    ws = result;
    selected = edit.isNew ? team().nodes.find((n) => !before.has(n.id))?.id : edit.id;
    clearDraft();
    render();
    scheduleAdvice(edit.isNew ? 'card_created' : 'card_updated');
    return true;
  } catch (e) {
    edit.saving = false;
    if ([400, 404, 409].includes(e.status)) {
      // Take the latest board and keep what is being typed, so Enter works again at once.
      try {
        const latest = await api(`/api/workshops/${edit.wsId}`);
        if (ws?.id === latest.id) ws = latest;
        pending = null;
        // The topic it hung on was deleted by another member: it goes to the centre.
        if (edit.isNew && edit.anchorId !== 'theme' && !team()?.nodes.some((n) => n.id === edit.anchorId))
          Object.assign(edit, { anchorId: 'theme', parent: 'theme', placement: 'child' });
      } catch {}
    }
    toast(e.message, true);
    $('#topic-editor')?.focus();
    return false;
  }
}
// Use pointer events so dragging also works in embedded browsers and between topic rows.
// Native HTML drag events alone never fire on some embedded browser surfaces.
function pointerDrag(source, label, resolve, drop) {
  source.draggable = false;
  source.style.touchAction = 'none';
  source.onpointerdown = (start) => {
    if (
      start.button !== 0 ||
      !editableTeam() ||
      inlineEdit ||
      (editing && tab === 1) ||
      pointerDragging
    )
      return;
    if (
      start.target.closest('button,input,textarea') &&
      start.target.closest('button,input,textarea') !== source
    )
      return;
    const controller = new AbortController();
    let active = false,
      ghost,
      destination;
    const cleanMarkers = () =>
      $$('.map-drop-active,.map-drop-before,.map-drop-after,.dragover').forEach((el) =>
        el.classList.remove('map-drop-active', 'map-drop-before', 'map-drop-after', 'dragover'),
      );
    const finish = (event, cancel = false) => {
      if (event.pointerId !== start.pointerId) return;
      controller.abort();
      if (!active) return;
      source.releasePointerCapture?.(start.pointerId);
      ghost?.remove();
      source.classList.remove('dragging');
      cleanMarkers();
      pointerDragging = false;
      mapDragId = null;
      // The click following pointerup must not select a stale element or vote.
      const suppressClick = (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      document.addEventListener('click', suppressClick, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', suppressClick, true), 0);
      if (!cancel && destination) void guarded(() => drop(destination))();
    };
    document.addEventListener(
      'pointermove',
      (event) => {
        if (event.pointerId !== start.pointerId) return;
        if (!active && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6)
          return;
        event.preventDefault();
        if (!active) {
          active = pointerDragging = true;
          source.setPointerCapture?.(start.pointerId);
          source.classList.add('dragging');
          ghost = document.createElement('div');
          ghost.className = 'pointer-drag-ghost';
          ghost.textContent = label;
          document.body.appendChild(ghost);
        }
        ghost.style.left = `${event.clientX + 14}px`;
        ghost.style.top = `${event.clientY + 12}px`;
        cleanMarkers();
        destination = resolve(event, start);
        if (destination) destination.element.classList.add(destination.className);
        const scroll = $('.map-scroll');
        if (scroll && tab === 1) {
          const r = scroll.getBoundingClientRect();
          if (event.clientY < r.top + 30) scroll.scrollTop -= 18;
          if (event.clientY > r.bottom - 30) scroll.scrollTop += 18;
        }
      },
      { signal: controller.signal, passive: false },
    );
    document.addEventListener('pointerup', (e) => finish(e), { signal: controller.signal });
    document.addEventListener('pointercancel', (e) => finish(e, true), {
      signal: controller.signal,
    });
    window.addEventListener('blur', () => finish({ pointerId: start.pointerId }, true), {
      signal: controller.signal,
    });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape') finish({ pointerId: start.pointerId }, true);
      },
      { signal: controller.signal },
    );
  };
}
function bindMapPointerDrag() {
  $$('[data-node]').forEach((source) => {
    const id = source.dataset.node,
      node = team().nodes.find((n) => n.id === id);
    pointerDrag(
      source,
      node.text,
      (event, start) => {
        mapDragId = id;
        const scroll = $('.map-scroll').getBoundingClientRect();
        if (
          event.clientX < scroll.left ||
          event.clientX > scroll.right ||
          event.clientY < scroll.top ||
          event.clientY > scroll.bottom
        )
          return null;
        let target = document
          .elementFromPoint(event.clientX, event.clientY)
          ?.closest('[data-map-target]');
        let position = 'child';
        const hit = target && team().nodes.find((n) => n.id === target.dataset.mapTarget),
          bounds = target?.getBoundingClientRect(),
          childTarget =
            target &&
            target.dataset.mapTarget !== id &&
            (target.dataset.mapTarget === 'theme' ||
              (hit && (hit.parent || 'theme') !== (node.parent || 'theme')) ||
              (event.clientX > bounds.left + bounds.width * 0.7 &&
                event.clientY > bounds.top + bounds.height * 0.25 &&
                event.clientY < bounds.bottom - bounds.height * 0.25));
        // A predominantly vertical gesture reorders siblings even in the gaps between them.
        if (Math.abs(event.clientX - start.clientX) < 70 && !childTarget) {
          const siblings = $$('[data-node]').filter((b) => {
            const n = team().nodes.find((n) => n.id === b.dataset.node);
            return n.id !== id && (n.parent || 'theme') === (node.parent || 'theme');
          });
          target = siblings.sort((a, b) => {
            const ar = a.getBoundingClientRect(),
              br = b.getBoundingClientRect();
            return (
              Math.abs(event.clientY - (ar.top + ar.bottom) / 2) -
              Math.abs(event.clientY - (br.top + br.bottom) / 2)
            );
          })[0];
          if (target) {
            const r = target.getBoundingClientRect();
            position = event.clientY < (r.top + r.bottom) / 2 ? 'before' : 'after';
          }
        } else if (target && target.dataset.mapTarget !== 'theme') {
          const r = target.getBoundingClientRect(),
            ratio = (event.clientY - r.top) / r.height;
          position = ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : 'child';
        }
        if (!target || target.dataset.mapTarget === id) return null;
        const targetId = target.dataset.mapTarget;
        let ancestor = targetId;
        while (ancestor && ancestor !== 'theme') {
          if (ancestor === id) return null;
          ancestor = team().nodes.find((n) => n.id === ancestor)?.parent;
        }
        return {
          element: target,
          className: position === 'child' ? 'map-drop-active' : `map-drop-${position}`,
          targetId,
          position,
        };
      },
      async ({ targetId, position }) => {
        selected = id;
        if (position === 'child') await moveMapNode(id, targetId);
        else await action('reorderTopic', { teamId, id, targetId, position });
      },
    );
  });
}
function bindMap() {
  $('#mindmap').style.transform = `scale(${zoom})`;
  $('#undo-map').onclick = guarded(undoMapAction);
  $('#copy-outline').onclick = guarded(copyOutline);
  $('#paste-outline').onclick = pasteOutlineDialog;
  $('#move-topic-up').onclick = guarded(() => moveTopicVertical(selected, -1));
  $('#move-topic-down').onclick = guarded(() => moveTopicVertical(selected, 1));
  const zoomTo = (n) => {
    mapFit = false;
    zoom = Math.min(2, Math.max(0.02, n));
    $('#mindmap').style.transform = `scale(${zoom})`;
    updateMapStage();
  };
  $('#zoom-in').onclick = () => zoomTo(zoom + 0.1);
  $('#zoom-out').onclick = () => zoomTo(zoom - 0.1);
  $('#collapse-all').onclick = guarded(async () => {
    if (inlineEdit && !(await commitInline())) return;
    for (const n of team().nodes) collapsedTopics().add(n.id);
    collapsedTopics().add('theme');
    render();
  });
  $('#expand-all').onclick = guarded(async () => {
    if (inlineEdit && !(await commitInline())) return;
    collapsedTopics().clear();
    render();
  });
  $$('[data-collapse]').forEach(
    (b) =>
      (b.onclick = guarded(async () => {
        if (inlineEdit && !(await commitInline())) return;
        const closed = collapsedTopics(),
          id = b.dataset.collapse;
        closed.has(id) ? closed.delete(id) : closed.add(id);
        render();
      })),
  );
  $('#new-topic').onclick = guarded(async () => {
    if (inlineEdit && !(await commitInline())) return;
    beginInline('theme', 'child');
  });
  // PIN votes for the selected topic (each press is one more vote); 色 gives it a background.
  if ($('#pin-fab')) {
    for (const id of ['pin-fab', 'unpin-fab', 'color-fab'])
      $('#' + id).onmousedown = (e) => e.preventDefault();
    $('#pin-fab').onclick = guarded(() => voteTopic(1));
    $('#unpin-fab').onclick = guarded(() => voteTopic(-1));
    $('#color-fab').onclick = guarded(async () => {
      if (inlineEdit && !(await commitInline())) return;
      if (!team().nodes.some((n) => n.id === selected))
        return toast('色を変えるトピックを選んでから、「色」を押してください');
      $('#color-pop').hidden = !$('#color-pop').hidden;
    });
    $$('[data-tone]').forEach(
      (b) =>
        (b.onclick = guarded(async () => {
          const node = team().nodes.find((n) => n.id === selected);
          $('#color-pop').hidden = true;
          if (!node) return;
          await action('node', {
            teamId,
            id: node.id,
            text: node.text,
            group: Number(b.dataset.tone),
          });
        })),
    );
  }
  if ($('#multi-fab')) {
    $('#multi-fab').onmousedown = (e) => e.preventDefault();
    $('#multi-fab').onclick = guarded(async () => {
      if (inlineEdit && !(await commitInline())) return;
      markMode = !markMode;
      if (!markMode) marked.clear();
      else if (team().nodes.some((n) => n.id === selected)) marked.add(selected);
      applyMarks();
    });
  }
  applyMarks();
  // …and no F2 key or dependable double-click: 編集 opens the selected topic. It is opened
  // within the tap itself, which is what lets an iPad show its keyboard.
  if ($('#edit-fab')) {
    $('#edit-fab').onmousedown = (e) => e.preventDefault();
    $('#edit-fab').onclick = () => {
      if (inlineEdit) return $('#topic-editor')?.focus();
      if (selected !== 'theme' && !team().nodes.some((n) => n.id === selected))
        return toast('編集するトピックを選んでから、「編集」を押してください');
      beginInline(selected);
    };
  }
  // Touch screens have no Enter / Insert key: the same two additions as buttons.
  for (const [selector, placement] of [
    ['#add-sibling-fab', 'sibling'],
    ['#add-child-fab', 'child'],
  ]) {
    const button = $(selector);
    if (!button) continue;
    // Keep the focus (and the phone keyboard) on the topic being typed.
    button.onmousedown = (e) => e.preventDefault();
    button.onclick = guarded(async () => {
      if (inlineEdit) {
        const hasText = !!inlineEdit.text.trim();
        if (!(await commitInline()) || !hasText) return;
      }
      const known = selected === 'theme' || team().nodes.some((n) => n.id === selected);
      beginInline(known ? selected : 'theme', placement);
    });
  }
  $('#map-record').onclick = guarded(() => recordAudio('map'));
  $('#topic-actions').onclick = topicActionsDialog;
  $('#fit-map').onclick = guarded(async () => {
    if (inlineEdit && !(await commitInline())) return;
    collapsedTopics().clear();
    mapFit = true;
    render();
    requestAnimationFrame(fitMap);
  });
  const input = $('#topic-editor');
  if (input) {
    const resize = () => {
      input.style.width = `${Math.max(
        120,
        Math.min(
          2400,
          [...input.value].reduce((n, c) => n + (/[^\x00-\xff]/.test(c) ? 24 : 14), 36),
        ),
      )}px`;
      drawMapLinks();
    };
    input.oninput = () => {
      inlineEdit.text = input.value;
      editing = true;
      resize();
    };
    input.onkeydown = guarded(async (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        selected = inlineEdit.isNew ? inlineEdit.anchorId : inlineEdit.id;
        inlineEdit = null;
        clearDraft();
        render();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const hasText = !!inlineEdit?.text.trim();
        if ((await commitInline()) && hasText) beginInline(selected, 'sibling');
      } else if (e.key === 'Insert') {
        e.preventDefault();
        const hasText = !!inlineEdit?.text.trim();
        if ((await commitInline()) && hasText) beginInline(selected, 'child');
      }
    });
    input.onblur = () => {
      if (inlineEdit && !inlineEdit.saving) void commitInline();
    };
    resize();
    input.focus();
    input.select();
  }
  $$('[data-map-target]').forEach((button) => {
    const id = button.dataset.mapTarget;
    let touched = false;
    button.addEventListener('pointerdown', (e) => (touched = !!e.pointerType && e.pointerType !== 'mouse'));
    button.onclick = guarded(async (event) => {
      if (mapConnectId) {
        const source = mapConnectId;
        mapConnectId = null;
        if (source !== id) await moveMapNode(source, id);
        return;
      }
      if (inlineEdit) return;
      if (editing && selected !== id) return toast('入力欄の内容を保存してください', true);
      // Ctrl（⌘）＋クリック (or 「複数」) adds or removes a branch; a plain click starts again.
      if (markMode && id === 'theme') return;
      if ((markMode || event.ctrlKey || event.metaKey) && id !== 'theme') {
        if (!markMode && !marked.size && selected !== id && team().nodes.some((n) => n.id === selected))
          marked.add(selected);
        marked.has(id) ? marked.delete(id) : marked.add(id);
        selectTopic(id);
        return;
      }
      marked.clear();
      // Two taps on the same topic are a double-click. The first one may have redrawn the
      // map, so the tap before is remembered outside the button.
      const twice = touched && lastTap.id === id && Date.now() - lastTap.at < 450;
      lastTap = twice || !touched ? { id: null, at: 0 } : { id, at: Date.now() };
      selectTopic(id);
      if (twice) button.ondblclick();
    });
    // A picture opens larger; a text topic is edited.
    button.ondblclick = () => {
      const n = team().nodes.find((x) => x.id === id);
      if (n && isImageTopic(n)) showTopicImage(id);
      else beginInline(id);
    };
    button.oncontextmenu = (e) => {
      if (editableTeam()) {
        e.preventDefault();
        selectTopic(id);
        topicActionsDialog();
      }
    };
    button.onkeydown = (e) => {
      if (e.isComposing) return;
      if (['Enter', 'Insert', 'F2', 'Delete'].includes(e.key)) {
        e.preventDefault();
        if (e.key === 'Delete' && marked.size) deleteMarkedTopics();
        else if (e.key === 'Delete' && id !== 'theme') deleteMapTopic(id);
        else
          beginInline(id, e.key === 'Enter' ? 'sibling' : e.key === 'Insert' ? 'child' : undefined);
      }
    };
    if (id === 'theme') return;
    button.ondragstart = (e) => {
      if (!editableTeam() || editing || inlineEdit) {
        e.preventDefault();
        return;
      }
      mapDragId = id;
      e.dataTransfer.setData('application/x-workshop-node', id);
      e.dataTransfer.effectAllowed = 'move';
      button.classList.add('dragging');
    };
    button.ondragend = () => {
      mapDragId = null;
      $$('.map-drop-active,.map-drop-before,.map-drop-after,.dragging').forEach((el) =>
        el.classList.remove('map-drop-active', 'map-drop-before', 'map-drop-after', 'dragging'),
      );
    };
  });
  $$('[data-map-target],[data-map-zone]').forEach((target) => {
    const dropPosition = (e) => {
      if (!target.dataset.mapTarget || target.dataset.mapTarget === 'theme') return 'child';
      const rect = target.getBoundingClientRect(),
        ratio = (e.clientY - rect.top) / Math.max(1, rect.height);
      return ratio < 0.28 ? 'before' : ratio > 0.72 ? 'after' : 'child';
    };
    target.ondragover = (e) => {
      if (editableTeam() && mapDragId) {
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        target.classList.remove('map-drop-active', 'map-drop-before', 'map-drop-after');
        target.classList.add(
          dropPosition(e) === 'child' ? 'map-drop-active' : `map-drop-${dropPosition(e)}`,
        );
      }
    };
    target.ondragleave = (e) => {
      if (!target.contains(e.relatedTarget))
        target.classList.remove('map-drop-active', 'map-drop-before', 'map-drop-after');
    };
    target.ondrop = guarded(async (e) => {
      e.preventDefault();
      e.stopPropagation();
      target.classList.remove('map-drop-active', 'map-drop-before', 'map-drop-after');
      const id = e.dataTransfer?.getData('application/x-workshop-node') || mapDragId;
      mapDragId = null;
      if (!editableTeam() || !team().nodes.some((n) => n.id === id)) return;
      if (target.dataset.mapZone === 'delete') return deleteMapTopic(id);
      if (target.dataset.mapTarget === id) return;
      const position = dropPosition(e);
      if (!e.shiftKey && target.dataset.mapTarget && position !== 'child') {
        await action('reorderTopic', { teamId, id, targetId: target.dataset.mapTarget, position });
        return;
      }
      await moveMapNode(
        id,
        e.shiftKey ? null : target.dataset.mapTarget || null,
        target.dataset.mapZone === 'standalone',
      );
    });
    if (target.dataset.mapZone && target.tagName === 'BUTTON')
      target.onclick = guarded(async () => {
        if (!selected || selected === 'theme') return toast('操作するトピックを選択してください');
        if (target.dataset.mapZone === 'delete') deleteMapTopic(selected);
        else await moveMapNode(selected, null, true);
      });
  });
  bindMapPointerDrag();
  bindMapBox();
  requestAnimationFrame(() => (mapFit ? fitMap() : updateMapStage()));
  mapObserver?.disconnect();
  if (window.ResizeObserver) {
    mapObserver = new ResizeObserver(onMapResize);
    mapObserver.observe($('#mindmap'));
    mapObserver.observe($('.map-scroll'));
  }
  document.fonts?.ready.then(() => (mapFit ? fitMap() : updateMapStage()));
  selectTopic(selected);
}
async function moveMapNode(id, parent, standalone = false) {
  if (!editableTeam()) throw Error('他チームは閲覧のみです');
  if (editing || inlineEdit) throw Error('編集中の内容を保存してください');
  if (parent) collapsedTopics().delete(parent);
  await action(standalone ? 'standalone' : 'reparent', { teamId, id, parent });
}
function deleteMapTopic(id) {
  return guarded(async () => {
    if (!editableTeam() || inlineEdit || editing) return;
    const node = team().nodes.find((n) => n.id === id);
    if (!node) return;
    const count = descendantCount(id) + 1;
    selected = node.parent || 'theme';
    if (modal.open) modal.close();
    await action('deleteNode', { teamId, id });
    toast(count + '件のトピックを削除しました。Ctrl＋Zで取り消せます');
  })();
}
async function undoMapAction() {
  if (!editableTeam() || inlineEdit || editing || mapUndoBusy) return;
  mapUndoBusy = true;
  const button = $('#undo-map');
  if (button) button.disabled = true;
  const previous = new Set(team().nodes.map((n) => n.id));
  try {
    await action('undoMap', { teamId });
    const restored = team().nodes.find((n) => !previous.has(n.id));
    selected =
      restored?.id ||
      (selected === 'theme' || team().nodes.some((n) => n.id === selected) ? selected : 'theme');
    if (restored) {
      let parent = restored.parent;
      while (parent) {
        collapsedTopics().delete(parent);
        parent = team().nodes.find((n) => n.id === parent)?.parent;
      }
    }
    render();
    toast('前のマップ操作を取り消しました');
  } finally {
    mapUndoBusy = false;
    if ($('#undo-map')) $('#undo-map').disabled = !editableTeam();
  }
}
document.addEventListener('keydown', (event) => {
  if (
    !(event.ctrlKey || event.metaKey) ||
    event.shiftKey ||
    event.altKey ||
    event.key.toLowerCase() !== 'z' ||
    !sessionEntered ||
    !me ||
    !ws ||
    !team() ||
    tab !== 1 ||
    modal.open ||
    inlineEdit ||
    editing ||
    event.target.closest?.('input,textarea,select,[contenteditable="true"]')
  )
    return;
  event.preventDefault();
  if (!event.repeat) void guarded(undoMapAction)();
});

// While the AI works: a spinner with what is being made, so nobody wonders if it started.
const busyLabels = {
  summarize: 'アイデアの概要を作成しています…',
  evaluate: 'アイデアを4つの切り口で評価しています…',
  pressRelease: '模擬プレスリリースを作成しています…',
  image: 'ペーパープロトタイプを生成しています…（1〜3分かかります）',
};
const busyBox = document.createElement('div');
busyBox.id = 'busy';
busyBox.hidden = true;
busyBox.setAttribute('role', 'status');
busyBox.innerHTML = '<i class="spinner" aria-hidden="true"></i><span></span>';
document.body.append(busyBox);
function showBusy(label) {
  busyBox.lastChild.textContent = label;
  busyBox.hidden = false;
}
function hideBusy() {
  busyBox.hidden = true;
}
function bindStep() {
  if (tab === TAB.map) bindMap();
  bindVoting();
  bindFolds();
  $$('[data-ai]')
    .filter((b) => b.id !== 'map-record')
    .forEach(
      (b) =>
        (b.onclick = guarded(async () => {
          if (generationBusy) return;
          // What this browser knows about the AI connection may be old (the app was updated,
          // or Genspark was connected in another window): ask once more before giving up.
          if (!aiAvailable(b.dataset.ai)) me = await api('/api/me');
          if (!aiAvailable(b.dataset.ai))
            throw Error(
              me.ai.approved.some((p) => p.id === me.ai.provider && p.ready)
                ? 'この機能は、いまのAI接続では使えません。ページを再読み込みして、もう一度お試しください。'
                : 'Gensparkに接続していません。管理者が設定画面の「Gensparkにブラウザーで接続」から接続してください。',
            );
          generationBusy = true;
          b.disabled = true;
          showBusy(busyLabels[b.dataset.ai] || 'AIが処理しています…');
          try {
            // The AI uses what is on the screen right now, typed text included.
            if (tab === TAB.deck) {
              const changes = typedChanges();
              if (Object.keys(changes).length) await action('discussion', { teamId, ...changes });
            }
            $$('[data-ai]').forEach((button) => (button.disabled = true));
            await runAI(b.dataset.ai);
          } finally {
            hideBusy();
            generationBusy = false;
            $$('[data-ai]').forEach((button) => (button.disabled = !editableTeam()));
          }
        })),
    );
  if (tab === TAB.deck) {
    $$('[data-card],[data-deck-card]').forEach((c) =>
      c.addEventListener('dragstart', (e) => {
        if (!editableTeam()) {
          e.preventDefault();
          return;
        }
        e.dataTransfer.setData('text/plain', c.dataset.card || c.dataset.deckCard);
        e.dataTransfer.effectAllowed = 'copy';
      }),
    );
    const add = async (nodeId, index) => {
      if (!editableTeam()) throw Error('他チームは閲覧のみです');
      if (editing) await action('discussion', { teamId, ...typedChanges() });
      if (!team().nodes.some((n) => n.id === nodeId))
        throw Error('配置するカードを確認してください');
      const slots = deckPositions(),
        previous = slots.indexOf(nodeId);
      index = Math.min(4, index);
      if (previous === index) return;
      const displaced = slots[index];
      if (previous >= 0) slots[previous] = displaced;
      else if (displaced) {
        const empty = slots.indexOf(null);
        if (empty < 0) throw Error('デッキは最大５枚です');
        slots[empty] = displaced;
      }
      slots[index] = nodeId;
      await action('deck', { teamId, ids: slots.filter(Boolean), slots });
    };
    $$('[data-card],[data-deck-card]').forEach((source) => {
      const id = source.dataset.card || source.dataset.deckCard;
      pointerDrag(
        source,
        team().nodes.find((n) => n.id === id)?.text || '',
        (event) => {
          const slot = document
            .elementFromPoint(event.clientX, event.clientY)
            ?.closest('[data-slot]');
          return slot
            ? { element: slot, className: 'dragover', index: Number(slot.dataset.slot) }
            : null;
        },
        ({ index }) => add(id, index),
      );
    });
    $$('[data-slot]').forEach((slot) => {
      slot.ondragover = (e) => {
        if (editableTeam()) {
          e.preventDefault();
          slot.classList.add('dragover');
        }
      };
      slot.ondragleave = () => slot.classList.remove('dragover');
      slot.ondrop = guarded(async (e) => {
        e.preventDefault();
        e.stopPropagation();
        slot.classList.remove('dragover');
        await add(e.dataTransfer.getData('text/plain'), Number(slot.dataset.slot));
      });
    });
    $$('[data-add-deck]').forEach(
      (b) => (b.onclick = guarded(() => add(b.dataset.addDeck, deckPositions().indexOf(null)))),
    );
    $$('[data-remove-deck]').forEach(
      (b) =>
        (b.onclick = guarded(async () => {
          if (editing) await action('discussion', { teamId, ...typedChanges() });
          await action('deck', {
            teamId,
            ids: team().deck.filter((x) => x !== b.dataset.removeDeck),
            slots: deckPositions().map((id) => (id === b.dataset.removeDeck ? null : id)),
          });
        })),
    );
    // ③ deck history: the deck being left is saved with its unsent edits.
    const switchDeck = async (name, payload, message) => {
      await action(name, { teamId, ...typedChanges(), ...payload });
      clearDraft();
      render();
      toast(message);
    };
    $('#new-deck')?.addEventListener(
      'click',
      guarded(async () => {
        if (recording) return toast('録音を停止してから新しいデッキにしてください');
        if (!confirm('今のデッキを保存して、新しい空のデッキを追加しますか？（デッキのアイコンでいつでも戻れます。①の記録はそのまま残ります）')) return;
        await switchDeck('clearIdea', {}, '新しいデッキを追加しました');
      }),
    );
    // The open deck's own chip renames it.
    $$('[data-rename-deck]').forEach(
      (b) => (b.onclick = () => renameDeckDialog(b.dataset.renameDeck || null)),
    );
    $$('[data-deck-idea]').forEach((b) =>
      b.addEventListener(
        'click',
        guarded(async () => {
          if (recording) return toast('録音を停止してからデッキを切り替えてください');
          await switchDeck('restoreIdea', { ideaId: b.dataset.deckIdea }, b.textContent.trim() + 'に戻しました');
        }),
      ),
    );
    if ($('#discussion-form')) {
      $('#discussion-form').onsubmit = guarded(async (e) => {
        e.preventDefault();
        await action('discussion', { teamId, ...typedChanges(), snapshot: true });
        toast(
          ws.notion ? '記録を保存しました。Notionの履歴に追加します' : '議論の記録を保存しました',
        );
      });
      $$('#discussion-form [data-draft]').forEach((el) =>
        el.addEventListener('change', guarded(saveOutline)),
      );
      // Closing 「原稿を修正する」 puts the corrected text into the article above.
      $('.press-edit').addEventListener(
        'toggle',
        guarded(async (e) => {
          pressEditOpen = e.target.open;
          if (e.target.open) return;
          await saveOutline();
          render();
        }),
      );
    }
  }
  if (tab === TAB.talk && $('#talk-form')) {
    $('#transcript')?.addEventListener('change', guarded(saveTranscript));
    // A picture: pasted on the record, or chosen with 「＋ 画像を追加」.
    $('#record').addEventListener('paste', (event) => {
      const picture = [...(event.clipboardData?.items || [])]
        .find((item) => item.kind === 'file' && item.type.startsWith('image/'))
        ?.getAsFile();
      // Copied text that comes with a picture of itself (from Office, for example) is text.
      if (!picture || event.clipboardData.getData('text/plain')?.trim()) return;
      event.preventDefault();
      void guarded(() => addRecordPicture(picture))();
    });
    $('#quote-talk-to-chat').onmousedown = (e) => e.preventDefault();
    $('#quote-talk-to-chat').onclick = guarded(() => {
      const active = document.activeElement;
      if (active?.matches?.('[data-record-text]')) {
        const start = active.selectionStart ?? 0,
          end = active.selectionEnd ?? 0;
        if (start !== end) {
          const selectedText = active.value.slice(start, end).trim();
          if (selectedText)
            return quoteToAdviceChat({ kind: 'text', text: [...selectedText].slice(0, 2000).join('') });
        }
      }
      if (!chatOpen) openAdviceChat();
      openTalkQuotePicker(activeAdviceChat);
    });
    $('#add-record-picture').onclick = () => $('#record-picture-file').click();
    $('#record-picture-file').onchange = guarded(async (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) await addRecordPicture(file);
    });
    $('#talk-form').onsubmit = guarded(async (e) => {
      e.preventDefault();
      await action('discussion', { teamId, ...typedChanges(), snapshot: true });
      toast(ws.notion ? '記録を保存しました。Notionの履歴に追加します' : '議論の記録を保存しました');
    });
    $('#record-discussion').onclick = guarded(async () => {
      if (talk) {
        stopTalk();
        render();
      } else await startTalk();
    });
    if ($('#talk-engine'))
      $('#talk-engine').onchange = (e) => {
        try {
          localStorage.setItem('workshop-talk-engine', e.target.value);
        } catch {}
        render();
      };
  }
  $$('[data-topic-image]').forEach((b) => {
    b.onclick = () => showTopicImage(b.dataset.topicImage);
    // The branch lines follow once a picture of unknown size has loaded.
    b.firstChild.addEventListener('load', () => tab === 1 && $('#map-links') && drawMapLinks());
  });
  $$('[data-idea-entry]').forEach(
    (b) =>
      (b.onclick = () => {
        const e = ideaEntries().find((x) => x.target === b.dataset.ideaEntry);
        if (e)
          openDialog(
            `<h2>${esc(e.team.name)}${e.label ? ' · ' + e.label : ''}</h2><img class="image-large" src="${e.src}" alt="アイディア拡大画像"><div class="summary-preview">${summaryHTML(e.discussion)}</div>`,
          );
      }),
  );
  $$('[data-image]').forEach(
    (b) =>
      (b.onclick = () =>
        openDialog(
          `<h2>${esc(ws.teams[b.dataset.image].name)}</h2><img class="image-large" src="${teamImageUrl(ws.teams[b.dataset.image])}" alt="アイディア拡大画像"><div class="summary-preview">${summaryHTML(ws.teams[b.dataset.image].discussion)}</div>`,
        )),
  );
}
function discussionValues() {
  return {
    ...Object.fromEntries(
      ['transcript', 'headline', 'pressRelease', 'what', 'who', 'how', 'points', 'keywords', 'evaluation'].map(
        (k) => [k, $('#' + k)?.value ?? team().discussion[k] ?? ''],
      ),
    ),
    features: [0, 1, 2].map(
      (i) => String($('#feature-' + i)?.value ?? team().discussion.features?.[i] ?? '').replace(/\s*\n\s*/g, ' '),
    ),
  };
}
function summaryHTML(d) {
  const words = String(d.keywords || '')
    .split(/[、,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const bold = (v) => {
    const value = String(v || '');
    if (!words.length) return esc(value);
    const pattern = new RegExp(
      words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
      'g',
    );
    let end = 0,
      out = '';
    for (const m of value.matchAll(pattern)) {
      out += esc(value.slice(end, m.index)) + `<strong>${esc(m[0])}</strong>`;
      end = m.index + m[0].length;
    }
    return out + esc(value.slice(end));
  };
  return `一言で言うと　${bold(d.headline)}\nWho　${bold(d.who)}\nWhat　${bold(d.what)}\nHow　${bold(d.how)}\n\n３つの特長\n${(
    d.features || []
  )
    .filter(Boolean)
    .map((x) => '・' + bold(x))
    .join('\n')}\n\n${bold(d.pressRelease)}\n\n${String(d.points || '')
    .split('\n')
    .filter(Boolean)
    .map((x) => '・' + bold(x))
    .join('\n')}`;
}
async function runAI(task, extra = {}) {
  const origin = { workshop: ws.id, teamId, tab, teamName: team().name };
  const stayed = () => ws?.id === origin.workshop && teamId === origin.teamId && tab === origin.tab;
  // A result is saved to the team that asked for it, wherever the person is by then: it
  // takes minutes and costs credits, so it must not be thrown away.
  const applyResult = async (converted = {}) => {
    const result =
      p.applied && p.workshop && !converted.pngBase64
        ? p.workshop
        : await api(`/api/workshops/${origin.workshop}/apply`, {
            proposal: p.proposal,
            ...converted,
          });
    if (stayed()) {
      ws = result;
      clearDraft();
      return true;
    }
    if (ws?.id === origin.workshop && !editing && !inlineEdit) {
      ws = result;
      render();
    }
    return false;
  };
  if (editing && !(task === 'transcribe' && extra.destination === 'map'))
    throw Error('AI処理の前に、入力した内容を保存してください。');
  toast('承認済みの接続先で処理しています…');
  const canApplyDirectly = ['summarize', 'evaluate', 'pressRelease', 'image'].includes(task);
  const requestBody = {
    task,
    teamId,
    ...extra,
    ...(canApplyDirectly ? { apply: true } : {}),
    ...(task === 'pressRelease' ? { stream: true } : {}),
  };
  let streamedPress = '';
  const p =
    task === 'pressRelease'
      ? await apiStream(`/api/workshops/${ws.id}/ai`, requestBody, (delta) => {
          streamedPress += delta;
          if (!stayed()) return;
          const panel = $('#press-panel');
          if (!panel) return;
          foldedSections.delete(foldKey('overview'));
          let live = $('#press-stream-preview', panel);
          if (!live) {
            panel.insertAdjacentHTML(
              'afterbegin',
              '<pre id="press-stream-preview" class="press-stream"></pre>',
            );
            live = $('#press-stream-preview', panel);
          }
          if (live) live.textContent = streamedPress;
        })
      : await api(`/api/workshops/${ws.id}/ai`, requestBody);
  if (['transcribe', 'questions'].includes(task) && !stayed())
    throw Error(
      '処理中に画面が切り替わりました。元のチームの画面で結果を確認してください。録音は保持しています。',
    );
  if (task === 'transcribe' && extra.destination === 'map') {
    const text = p.result.text || p.result.transcript || '';
    openDialog(
      `<h2>音声入力を確認</h2><p class="muted">内容を修正し、新しいトピックとしてマップ内で確認してください。</p><textarea id="voice-preview" maxlength="500">${esc(text)}</textarea><button id="use-voice" class="primary">トピックに入力</button>`,
    );
    $('#use-voice').onclick = guarded(() => {
      const text = $('#voice-preview').value;
      if (text.length > 500) throw Error('500文字以内にしてください');
      modal.close();
      beginInline('theme', 'child');
      if (inlineEdit) {
        inlineEdit.text = text;
        render();
      }
    });
    return;
  }
  if (task === 'questions') {
    const questions = Array.isArray(p.result.questions) ? p.result.questions : [];
    openDialog(
      `<h2>視点をひろげる質問</h2><div class="proposal">${esc(questions.join('\n\n') || p.result.text || '質問が返りませんでした')}</div><p class="muted">質問をヒントに、回答をマップの新しい項目として入力してください。</p>`,
    );
    return;
  }
  if (task === 'transcribe' && extra.destination === 'discussion') {
    const text = String(p.result.text || '').trim(),
      input = $('#transcript');
    if (!text || !input)
      throw Error('認識した文字を追加できませんでした。録音を保存・再送できます。');
    const combined = [input.value.trim(), text].filter(Boolean).join('\n');
    if ([...combined].length > 30000)
      throw Error('議論記録が30000文字を超えます。録音を保存してから記録を整理してください');
    input.value = combined;
    renderRecord();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    remember();
    await saveTranscript();
    toast('認識した文字を記録に追加しました');
    return;
  }
  // ③: what was made shows in 「アイデアの概要」, also when that section was folded away.
  const showOverview = (selector) => {
    foldedSections.delete(foldKey('overview'));
    render();
    $(selector)?.scrollIntoView?.({ block: 'start' });
  };
  if (task === 'evaluate') {
    if (!(await applyResult())) return toast(`${origin.teamName}のアイデアを評価して保存しました`);
    foldedSections.delete(foldKey('evaluation'));
    render();
    $('[data-fold="evaluation"]')?.scrollIntoView?.({ block: 'start' });
    toast(`アイデアを評価しました（${team().discussion.assessment?.total ?? '-'}点 / 100点）`);
    return;
  }
  // What could not be taken in (a picture, say) is said after the result.
  const noted = (message) => toast(p.notice ? `${message}。${p.notice}` : message);
  if (task === 'summarize' || task === 'pressRelease') {
    const label = task === 'summarize' ? 'アイデアの概要' : '模擬プレス';
    if (!(await applyResult()))
      return noted(`${origin.teamName}の${label}を作成して保存しました`);
    if (task === 'pressRelease') pressEditOpen = false;
    showOverview(task === 'pressRelease' ? '#press-panel' : '[data-fold="overview"]');
    noted(
      task === 'summarize'
        ? 'アイデアの概要を書き出しました。自由に書き直してください'
        : '模擬プレスを作成しました。①のディスカッションの記録の末尾にも追加しました',
    );
    return;
  }
  const imageData =
    task === 'image'
      ? p.applied && p.workshop
        ? 'applied'
        : typeof p.result?.pngBase64 === 'string'
          ? `data:image/png;base64,${p.result.pngBase64}`
          : typeof p.result?.imageBase64 === 'string' && ['image/jpeg', 'image/webp'].includes(p.result.mime)
            ? `data:${p.result.mime};base64,${p.result.imageBase64}`
            : null
      : null;
  // A picture is applied at once (a review dialog closed by mistake used to lose a picture
  // that had already cost credits). Only if that fails does the review dialog below appear,
  // so the picture can still be applied by hand.
  if (task === 'image' && imageData) {
    try {
      let converted = {};
      if (imageData !== 'applied' && typeof p.result?.pngBase64 !== 'string') {
        const img = new Image();
        img.src = imageData;
        converted = { pngBase64: await pngFromImage(img) };
      }
      if (!(await applyResult(converted)))
        return noted(`${origin.teamName}のペーパープロトタイプを作成して保存しました`);
      showOverview('#proto-figure');
      noted(
        'ペーパープロトタイプを作成しました。①のディスカッションの記録の末尾と、④の一覧にも追加しました',
      );
      return;
    } catch (error) {
      toast(`画像の保存に失敗しました（${error.message}）。下の画面から保存し直せます`, true);
    }
  }
  const preview = imageData
      ? `<img class="image-large" id="ai-image-preview" src="${esc(imageData)}" alt="生成画像の適用前プレビュー">`
      : `<div class="proposal">${esc(task === 'pressRelease' ? p.result.text : JSON.stringify(p.result, null, 2))}</div>`;
  openDialog(
    `<h2>AI提案をレビュー</h2><p class="muted">内容を確認してから、チームの共有データに適用してください。${task === 'image' ? '画像の差替時は、このデッキの画像への投票がリセットされます。' : ''}</p>${preview}<div class="row section-actions"><button id="apply-ai" class="primary">確認して適用</button><button id="discard-ai">今回は適用しない</button></div>`,
  );
  $('#discard-ai').onclick = () => modal.close();
  $('#apply-ai').onclick = guarded(async () => {
    const converted =
      task === 'image' && typeof p.result.pngBase64 !== 'string'
        ? { pngBase64: await pngFromImage($('#ai-image-preview')) }
        : {};
    ws = await api(`/api/workshops/${ws.id}/apply`, { proposal: p.proposal, ...converted });
    clearDraft();
    modal.close();
    foldedSections.delete(foldKey('overview'));
    render();
    $(task === 'image' ? '#proto-figure' : '#press-panel')?.scrollIntoView?.({ block: 'start' });
    toast('確認したAI提案を適用しました');
  });
}
// Convert a previewed JPEG/WebP to PNG (at most 2048 px wide) for the team image.
async function pngFromImage(img) {
  if (!img) throw Error('プレビュー画像がありません');
  if (!img.complete) await new Promise((ok, ng) => ((img.onload = ok), (img.onerror = ng)));
  // Keep the upload under the server's 8 MB request limit.
  for (let width = Math.min(2048, img.naturalWidth); ; width = Math.round(width * 0.8)) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.round((img.naturalHeight * width) / img.naturalWidth);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const base64 = canvas.toDataURL('image/png').split(',')[1];
    if (base64.length < 7 * 1024 * 1024 || width < 800) return base64;
  }
}
function recordingStatus() {
  if (recording)
    return '<div class="recording-status" role="status"><span>● 録音中 <span id="recording-time">00:00</span></span><label>入力レベル <meter id="recording-level" min="0" max="100" value="0"></meter></label></div>';
  if (transcribing) return '<p class="recording-status" role="status">Gensparkで文字起こし中…</p>';
  if (pendingAudio?.workshop === ws.id && pendingAudio.teamId === teamId)
    return `<div class="recording-status"><span>${pendingAudio.error ? esc(pendingAudio.error) : '録音データを保持しています'}</span>${pendingAudio.error ? '<button type="button" id="retry-recording">文字起こしを再送</button>' : ''}<button type="button" id="download-recording">録音を保存 ↓</button></div>`;
  return '';
}
async function recordingPayload(blob) {
  let data = blob;
  const Context = window.AudioContext || window.webkitAudioContext,
    Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (Context && Offline) {
    const context = new Context();
    try {
      const decoded = await context.decodeAudioData(await blob.arrayBuffer());
      if (decoded.duration < 0.25)
        throw Error('録音が短すぎます。１秒以上話してから停止してください。');
      if (decoded.duration > 181)
        throw Error('録音は３分以内に区切ってください。元の録音は保存できます。');
      const offline = new Offline(1, Math.ceil(decoded.duration * 16000), 16000),
        source = offline.createBufferSource();
      source.buffer = decoded;
      source.connect(offline.destination);
      source.start();
      const mono = (await offline.startRendering()).getChannelData(0),
        buffer = new ArrayBuffer(44 + mono.length * 2),
        view = new DataView(buffer);
      const write = (at, text) => {
        for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
      };
      write(0, 'RIFF');
      view.setUint32(4, buffer.byteLength - 8, true);
      write(8, 'WAVE');
      write(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, 16000, true);
      view.setUint32(28, 32000, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      write(36, 'data');
      view.setUint32(40, mono.length * 2, true);
      for (let i = 0; i < mono.length; i++) {
        const n = Math.max(-1, Math.min(1, mono[i]));
        view.setInt16(44 + i * 2, n < 0 ? n * 32768 : n * 32767, true);
      }
      data = new Blob([buffer], { type: 'audio/wav' });
    } finally {
      await context.close();
    }
  }
  if (data.size > 6 * 1024 * 1024)
    throw Error('録音が大きすぎます。短く区切ってください。元の録音は保存できます。');
  const bytes = new Uint8Array(await data.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 32768)
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return { audio: btoa(binary), mimeType: data.type || blob.type };
}
async function processRecording(session) {
  if (transcribing) return;
  if (session.workshop !== ws.id || session.teamId !== teamId)
    throw Error('録音したチームに戻って再送してください');
  transcribing = true;
  session.error = '';
  remember();
  render();
  try {
    session.payload ||= await recordingPayload(session.blob);
    if (session.destination === 'discussion' && editing)
      await action('discussion', { teamId, ...typedChanges() });
    await runAI('transcribe', { ...session.payload, destination: session.destination });
  } catch (error) {
    session.error = error.message;
    toast(error.message, true);
  } finally {
    transcribing = false;
    const status = $('#audio-status');
    if (status) {
      status.innerHTML = recordingStatus();
      bindRecordingRecovery();
    }
  }
}
function bindRecordingRecovery() {
  if ($('#retry-recording'))
    $('#retry-recording').onclick = guarded(() => processRecording(pendingAudio));
  if ($('#download-recording'))
    $('#download-recording').onclick = () => {
      const url = URL.createObjectURL(pendingAudio.blob),
        link = document.createElement('a');
      link.href = url;
      link.download =
        'workshop-recording.' +
        (pendingAudio.blob.type.includes('mp4')
          ? 'm4a'
          : pendingAudio.blob.type.includes('ogg')
            ? 'ogg'
            : 'webm');
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
}
async function recordAudio(destination) {
  if (transcribing) throw Error('文字起こしが終わるまでお待ちください');
  if (recording) {
    if (recording.recorder.state === 'recording') recording.recorder.stop();
    return;
  }
  if (recordingStarting) return;
  if (talk) throw Error('①の録音中は、マップの音声入力を使えません');
  if (!aiAvailable('transcribe'))
    throw Error('認可済み音声認識が未設定です。キーボードで入力してください。');
  if (!editableTeam()) throw Error('このチームは閲覧のみです');
  if (editing && destination !== 'map') throw Error('録音の前に入力内容を保存してください');
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
    throw Error('このブラウザーでは録音できません。HTTPS環境を確認してください。');
  const original = { workshop: ws.id, teamId, tab };
  recordingStarting = true;
  remember();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } finally {
    recordingStarting = false;
  }
  if (original.workshop !== ws?.id || original.teamId !== teamId || original.tab !== tab) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const chunks = [],
    mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) =>
      MediaRecorder.isTypeSupported(t),
    );
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined),
    session = { recorder, stream, destination };
  let size = 0;
  recording = session;
  recorder.ondataavailable = (e) => {
    chunks.push(e.data);
    size += e.data.size;
    if (size > 6 * 1024 * 1024 && recorder.state === 'recording') recorder.stop();
  };
  recorder.onstop = async () => {
    clearTimeout(session.limit);
    clearInterval(session.meterTimer);
    void session.meterContext?.close();
    stream.getTracks().forEach((t) => t.stop());
    if (recording === session) recording = null;
    const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });
    pendingAudio = { blob, destination, ...original };
    remember();
    render();
    if (original.workshop !== ws?.id || original.teamId !== teamId || original.tab !== tab) return;
    if (blob.size < 128) {
      pendingAudio.error = '録音データが空です。マイクを選び、音量を確認してください。';
      render();
      return;
    }
    await processRecording(pendingAudio);
  };
  recorder.onerror = () => {
    toast('録音中にエラーが発生しました。マイクの接続を確認してください。', true);
    if (recorder.state === 'recording') recorder.stop();
  };
  session.limit = setTimeout(() => {
    if (recorder.state === 'recording') recorder.stop();
  }, 180000);
  session.startedAt = Date.now();
  try {
    const Context = window.AudioContext || window.webkitAudioContext;
    if (Context) {
      session.meterContext = new Context();
      const analyser = session.meterContext.createAnalyser();
      analyser.fftSize = 256;
      session.meterContext.createMediaStreamSource(stream).connect(analyser);
      const levels = new Uint8Array(analyser.fftSize);
      session.meterTimer = setInterval(() => {
        analyser.getByteTimeDomainData(levels);
        const rms = Math.sqrt(
            levels.reduce((sum, n) => sum + ((n - 128) / 128) ** 2, 0) / levels.length,
          ),
          meter = $('#recording-level'),
          time = $('#recording-time');
        if (meter) meter.value = Math.min(100, rms * 400);
        if (time) {
          const n = Math.floor((Date.now() - session.startedAt) / 1000);
          time.textContent =
            String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
        }
      }, 150);
    }
  } catch {}
  recorder.start(1000);
  render();
  toast('録音中です。もう一度マイクボタンを押すと停止します。');
}
function stopRecording() {
  const session = recording;
  if (!session) return;
  recording = null;
  clearTimeout(session.limit);
  clearInterval(session.meterTimer);
  void session.meterContext?.close();
  session.recorder.onstop = () => session.stream.getTracks().forEach((t) => t.stop());
  if (session.recorder.state === 'recording') session.recorder.stop();
  session.stream.getTracks().forEach((t) => t.stop());
}

// ---- ① voice log -------------------------------------------------------------
// While it is on, speech keeps being added to the team's record on the server, on any tab.
// Two engines: the browser's own speech recognition (free, text as you speak), or one-minute
// recordings turned into text by Genspark (uses credits; better punctuation).
let talkNote = '';
const TALK_FLUSH_MS = 8000;
function talkEngine() {
  let saved = '';
  try {
    saved = localStorage.getItem('workshop-talk-engine') || '';
  } catch {}
  if (saved === 'genspark' && aiAvailable('transcribe')) return 'genspark';
  return SpeechRec ? 'browser' : 'genspark';
}
function talkStatus() {
  if (talk)
    return `<div class="recording-status" role="status"><span>● 録音中 <span id="talk-time">00:00</span></span><span id="talk-queue"></span>${talk.engine === 'browser' ? '<span id="talk-interim" class="talk-interim"></span>' : '<label>入力レベル <meter id="recording-level" min="0" max="100" value="0"></meter></label>'}</div><p class="recording-status talk-error" id="talk-error"${talk.error ? '' : ' hidden'}>${esc(talk.error)}</p>`;
  return talkNote ? `<p class="recording-status" role="status">${esc(talkNote)}</p>` : '';
}
function refreshTalk() {
  $$('.rec-dot').forEach((el) => (el.hidden = !talk));
  if (!talk) return;
  const time = $('#talk-time'),
    queue = $('#talk-queue'),
    interim = $('#talk-interim'),
    n = Math.floor((Date.now() - talk.startedAt) / 1000),
    two = (v) => String(v).padStart(2, '0');
  if (time)
    time.textContent =
      (n >= 3600 ? Math.floor(n / 3600) + ':' : '') +
      two(Math.floor((n % 3600) / 60)) +
      ':' +
      two(n % 60);
  if (queue)
    queue.textContent = talk.waiting
      ? talk.engine === 'browser'
        ? '保存中…'
        : `文字起こし中 ${talk.waiting}件`
      : '';
  if (interim) interim.textContent = [...talk.buffer, talk.interim].filter(Boolean).join('。');
  const trouble = $('#talk-error');
  if (trouble) {
    trouble.textContent = talk.error;
    trouble.hidden = !talk.error;
  }
}
async function startTalk() {
  if (talk || recordingStarting) return;
  if (recording) throw Error('マップの音声入力を停止してから開始してください');
  const engine = talkEngine();
  if (engine === 'genspark' && !aiAvailable('transcribe'))
    throw Error(
      'このブラウザーには音声認識がなく、Gensparkの音声認識も未設定です。Chrome／Edgeで開くか、キーボードで入力してください。',
    );
  if (!editableTeam()) throw Error('このワークショップは閲覧のみです');
  if (editing) throw Error('録音の前に入力内容を保存してください');
  const origin = { workshop: ws.id, teamId };
  const session = {
    ...origin,
    engine,
    startedAt: Date.now(),
    waiting: 0,
    error: '',
    buffer: [],
    interim: '',
    queue: Promise.resolve(),
  };
  if (engine === 'browser') {
    talk = session;
    talkNote = '';
    talkStartMark(session);
    talkListen(session);
    session.flushTimer = setInterval(() => {
      talkWatch(session);
      talkFlush(session);
    }, TALK_FLUSH_MS);
  } else {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
      throw Error('このブラウザーでは録音できません。HTTPS環境を確認してください。');
    recordingStarting = true;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } finally {
      recordingStarting = false;
    }
    if (origin.workshop !== ws?.id || origin.teamId !== teamId) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    session.stream = stream;
    talk = session;
    talkNote = '';
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (Context) {
        session.meterContext = new Context();
        const analyser = session.meterContext.createAnalyser();
        analyser.fftSize = 256;
        session.meterContext.createMediaStreamSource(stream).connect(analyser);
        const levels = new Uint8Array(analyser.fftSize);
        session.meterTimer = setInterval(() => {
          analyser.getByteTimeDomainData(levels);
          const rms = Math.sqrt(
              levels.reduce((sum, n) => sum + ((n - 128) / 128) ** 2, 0) / levels.length,
            ),
            meter = $('#recording-level');
          if (meter) meter.value = Math.min(100, rms * 400);
        }, 150);
      }
    } catch {}
    talkStartMark(session);
    talkSegment(session);
  }
  render();
  toast('録音を開始しました。停止するまで、話した内容が記録にたまっていきます。');
}
// Browser engine: recognition ends by itself after a pause in speech, so it is started again
// for as long as the recording is on.
function talkListen(session) {
  const rec = new SpeechRec();
  session.rec = rec;
  rec.lang = 'ja-JP';
  rec.continuous = true;
  rec.interimResults = true;
  rec.onstart = () => {
    session.listening = true;
    session.heard = Date.now();
    session.started = true;
  };
  rec.onresult = (e) => {
    session.heard = Date.now();
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const words = e.results[i][0].transcript.trim();
      if (!words) continue;
      if (e.results[i].isFinal) session.buffer.push(words);
      else interim += words;
    }
    session.interim = interim;
    refreshTalk();
  };
  rec.onerror = (e) => {
    // Refused before it ever listened: the microphone is not allowed. Later refusals
    // (another app took the microphone, the tab was in the background) are retried.
    if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error) && !session.started) {
      session.fatal = true;
      session.error =
        'マイクまたは音声認識を使えません。ブラウザーのマイクの許可を確認してください。';
    } else if (!['no-speech', 'aborted'].includes(e.error))
      session.error = `音声認識が中断しました（${e.error}）。自動で再開します。`;
  };
  rec.onend = () => {
    session.interim = '';
    session.listening = false;
    if (talk === session && session.fatal) {
      stopTalk();
      render();
    } else if (talk === session && !session.paused)
      setTimeout(() => {
        if (talk === session && !session.paused && session.rec === rec) talkListen(session);
      }, 300);
    else if (talk !== session) talkFlush(session);
  };
  try {
    rec.start();
  } catch {
    // Started too soon after the last one ended: the watchdog below tries again.
    session.listening = false;
  }
}
// Recognition can die without telling (no end event, or a start that was refused). While
// the recording is on, make sure a recogniser is running.
function talkWatch(session) {
  if (talk !== session || session.engine !== 'browser' || session.paused || session.fatal) return;
  const quiet = Date.now() - (session.heard || session.startedAt);
  if (!session.listening || quiet > 90000) {
    try {
      session.rec.onend = null;
      session.rec.abort();
    } catch {}
    session.heard = Date.now();
    talkListen(session);
  }
}
// The AI chat's voice input needs the recogniser for a moment.
function pauseTalk() {
  if (talk?.engine !== 'browser' || talk.paused) return;
  talk.paused = true;
  talk.rec?.stop();
}
function resumeTalk() {
  if (talk?.engine !== 'browser' || !talk.paused) return;
  talk.paused = false;
  talkListen(talk);
}
// Each recording starts with a numbered line (＃01 10:15:30) and ends with a divider, so
// the record shows where one recording stops and the next begins.
const clockTime = () => new Date().toLocaleTimeString('ja-JP', { hour12: false });
function talkMark(session, line) {
  session.waiting++;
  session.queue = session.queue.then(async () => {
    try {
      const latest = await api(`/api/workshops/${session.workshop}/transcript`, {
        teamId: session.teamId,
        text: typeof line === 'function' ? line() : line,
      });
      talkApplied(session, latest, typeof line === 'function' ? line() : line);
    } catch (e) {
      session.error = `記録に書き込めませんでした：${e.message}`;
    } finally {
      session.waiting--;
      talkFinished(session);
      refreshTalk();
    }
  });
}
function talkStartMark(session) {
  const n = (String(ws.teams[session.teamId]?.discussion.transcript || '').match(/^#\d+ /gm) || [])
    .length;
  talkMark(session, `#${String(n + 1).padStart(2, '0')} ${clockTime()}`);
}
const talkEndMark = (session) =>
  talkMark(session, () => `―――――――― 録音終了 ${clockTime()} ――――――――`);
// Recognised sentences are sent every few seconds, in order.
function talkFlush(session) {
  if (!session.buffer.length) return talkFinished(session);
  // The server takes 5,000 characters at a time. After a network outage much more may be
  // waiting: sent all at once it was refused for good, and nothing was saved any more.
  if ([...session.buffer[0]].length > 4800) {
    const long = [...session.buffer.shift()];
    session.buffer.unshift(long.slice(0, 4800).join(''), long.slice(4800).join(''));
  }
  let count = 1,
    size = session.buffer[0].length;
  while (count < session.buffer.length && size + session.buffer[count].length + 1 < 4800)
    size += session.buffer[count++].length + 1;
  const words = session.buffer.splice(0, count).join('。') + '。';
  session.waiting++;
  session.queue = session.queue.then(async () => {
    try {
      const latest = await api(`/api/workshops/${session.workshop}/transcript`, {
        teamId: session.teamId,
        text: words,
      });
      talkApplied(session, latest, words);
      session.error = '';
      if (talk !== session && session.buffer.length) talkFlush(session);
    } catch (e) {
      session.buffer.unshift(words.replace(/。$/, ''));
      session.error = `保存を再試行しています：${e.message}`;
    } finally {
      session.waiting--;
      talkFinished(session);
      refreshTalk();
    }
  });
}
// Genspark engine: the microphone is recorded in one-minute pieces.
function talkSegment(session) {
  const chunks = [],
    mimeType = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'].find((t) =>
      MediaRecorder.isTypeSupported(t),
    ),
    recorder = new MediaRecorder(session.stream, mimeType ? { mimeType } : undefined);
  session.recorder = recorder;
  recorder.ondataavailable = (e) => chunks.push(e.data);
  recorder.onstop = () => {
    clearTimeout(session.timer);
    // The next piece starts at once, so almost nothing is lost between pieces.
    if (talk === session) talkSegment(session);
    else session.stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || 'audio/webm' });
    if (blob.size >= 128) {
      session.waiting++;
      session.queue = session.queue.then(() => talkTranscribe(session, blob));
    } else talkFinished(session);
    refreshTalk();
  };
  recorder.onerror = () => {
    session.error = '録音中にエラーが発生しました。マイクの接続を確認してください。';
    if (recorder.state === 'recording') recorder.stop();
  };
  session.timer = setTimeout(() => {
    if (recorder.state === 'recording') recorder.stop();
  }, TALK_SEGMENT_MS);
  recorder.start(1000);
}
function stopTalk() {
  const session = talk;
  if (!session) return;
  talk = null;
  clearTimeout(session.timer);
  clearInterval(session.meterTimer);
  clearInterval(session.flushTimer);
  void session.meterContext?.close();
  talkNote = '録音を停止しました。残りの音声を文字にしています…';
  if (session.engine === 'browser') {
    // The recogniser hands over its last words when it ends; then they are sent.
    if (session.paused || !session.rec) talkFlush(session);
    else
      try {
        session.rec.stop();
      } catch {
        talkFlush(session);
      }
    setTimeout(() => {
      talkFlush(session);
      talkEndMark(session);
    }, 1500);
    return;
  }
  // The last piece joins the queue when the recorder stops; the divider follows it.
  setTimeout(() => talkEndMark(session), 400);
  // Stopping the recorder hands its last piece to the transcription queue.
  if (session.recorder?.state === 'recording') session.recorder.stop();
  else {
    session.stream.getTracks().forEach((t) => t.stop());
    talkFinished(session);
  }
}
function talkFinished(session) {
  if (talk === session || session.waiting || session.buffer.length) return;
  talkNote = session.error || (talk ? talkNote : '録音を停止しました。記録は保存済みです。');
  const status = $('#audio-status');
  if (status && tab === 0 && !talk) status.innerHTML = talkStatus();
}
async function talkTranscribe(session, blob) {
  try {
    const payload = await recordingPayload(blob);
    const p = await api(`/api/workshops/${session.workshop}/ai`, {
      task: 'transcribe',
      teamId: session.teamId,
      ...payload,
      destination: 'discussion',
    });
    const words = String(p.result.text || '').trim();
    if (words) {
      const latest = await api(`/api/workshops/${session.workshop}/apply`, {
        proposal: p.proposal,
      });
      talkApplied(session, latest, words);
    }
    session.error = '';
  } catch (e) {
    // A piece with no speech at its very end is too short to transcribe; that is not an error.
    if (!/短すぎ/.test(e.message))
      session.error = `文字にできなかった区間があります：${e.message}`;
  } finally {
    session.waiting--;
    talkFinished(session);
    refreshTalk();
  }
}
function talkApplied(session, latest, words) {
  if (ws?.id !== session.workshop || teamId !== session.teamId || tab !== TAB.talk) {
    // A draft typed in ① earlier gets the new words too, so saving it later loses nothing.
    const draft = drafts.get(`${session.workshop}/${session.teamId}/0`);
    if (draft?.transcript !== undefined) {
      draft.transcript = [draft.transcript.trim(), words].filter(Boolean).join('\n');
      const bases = draftBases.get(`${session.workshop}/${session.teamId}/0`);
      if (bases?.transcript !== undefined)
        bases.transcript = [bases.transcript.trim(), words].filter(Boolean).join('\n');
    }
    return;
  }
  // On the other tabs the regular refresh picks the new record up.
  const input = $('#transcript');
  if (editing && input) {
    // Text being typed stays; the new words join it, as they already did on the server.
    ws = latest;
    const typed = input.value,
      base = input.defaultValue;
    input.defaultValue = [base.trim(), words].filter(Boolean).join('\n');
    input.value = [typed.trim(), words].filter(Boolean).join('\n');
    remember();
    renderRecord();
    if ($('#record')) $('#record').scrollTop = $('#record').scrollHeight;
  } else if (!modal.open) {
    ws = latest;
    renderKeeping();
  }
}
function updateClocks() {
  if (!ws) return;
  refreshTalk();
  refreshVotingUI();
}
function accountDialog() {
  openDialog(
    `<h2>アカウント設定</h2><p class="muted">${esc(me.email)}</p><form id="password-form"><label for="current-password">現在のパスワード（初回設定は空欄）</label><input id="current-password" type="password" autocomplete="current-password" maxlength="200"><label for="new-password">新しいパスワード（12〜200文字）</label><input id="new-password" type="password" autocomplete="new-password" minlength="12" maxlength="200" required><label for="confirm-password">新しいパスワードを再入力</label><input id="confirm-password" type="password" autocomplete="new-password" minlength="12" maxlength="200" required><p class="muted">初回設定はログインから15分以内に行ってください。変更すると、他のログイン済み端末はログアウトします。</p><button class="primary">パスワードを保存</button></form>`,
  );
  $('#password-form').onsubmit = guarded(async (e) => {
    e.preventDefault();
    if ($('#new-password').value !== $('#confirm-password').value)
      throw Error('確認用パスワードが一致しません');
    await api('/api/password', {
      password: $('#new-password').value,
      currentPassword: $('#current-password').value,
    });
    modal.close();
    toast('パスワードを保存しました');
  });
}
function newWorkshopDialog() {
  openDialog(
    '<h2>ワークショップを作成</h2><form id="create-workshop"><label for="ws-name">ワークショップ名</label><input id="ws-name" required maxlength="200"><label for="ws-theme">テーマ</label><textarea id="ws-theme" maxlength="500"></textarea><label for="ws-end">終了日（日本時間の23:59まで有効）</label><input id="ws-end" type="date"><p class="muted">Notion接続済みの場合は、ワークショップ一覧へ「ワークショップテンプレート」で自動登録します。</p><button class="primary">作成する</button></form>',
  );
  const creationRequestId = crypto.randomUUID();
  $('#create-workshop').onsubmit = guarded(async (e) => {
    e.preventDefault();
    const submit = e.target.querySelector('button');
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const result = await api('/api/workshops', {
        requestId: creationRequestId,
        name: $('#ws-name').value,
        theme: $('#ws-theme').value || $('#ws-name').value,
        endDate: $('#ws-end').value || null,
      });
      modal.close();
      workshops = await api('/api/workshops');
      await loadWorkshop(result.id);
    } finally {
      submit.disabled = false;
    }
  });
}
// The facilitator document is a settings block followed by the prompt; only the prompt is edited.
function splitFacilitator(markdown) {
  const m = /^([\s\S]*?```facilitator-config[\s\S]*?```)([\s\S]*)$/.exec(markdown);
  return m ? { head: m[1], prompt: m[2].trim() } : { head: '', prompt: markdown };
}
// The bar at the bottom also has 「エクスポート」 (to Notion), left of 「保存」.
const saveBar = (position) =>
  `<div class="settings-savebar"><span class="settings-save-status" role="status"></span>${
    position === 'bottom' && ws
      ? `<span class="connection" id="settings-export-status">${me.notion?.enabled ? exportStatus() : '● Notion未接続'}</span><button type="button" id="export-notion" class="save-log export-notion" title="${me.notion?.enabled ? 'いまの内容（記録・設定・アクセス者一覧）をNotionの「ワークショップの記録」に書き出します（押したときだけ書き出します）' : 'Notionに接続すると書き出せます'}"${disabled(writable() && me.notion?.enabled)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 15V4m0 0L8 8m4-4 4 4M5 14v6h14v-6"/></svg><span>エクスポート</span></button>`
      : ''
  }<button id="save-settings-${position}" form="settings-form" class="primary">保存</button></div>`;
// Shown to connect, reconnect on error, or switch to another Genspark account.
function aiReconnect() {
  const ready = me.ai.approved.some((p) => p.id === me.ai.provider && p.ready),
    refused = /（401）/.test(me.ai.lastError?.message || '');
  if (ready && !refused) {
    if (me.ai.provider !== 'genspark-gsk') return '';
    const email = me.credit?.accountEmail;
    return `<section class="genspark-browser-login genspark-connected"><h3>Gensparkアカウント接続</h3><p class="muted" id="genspark-account-line">現在の接続アカウント：<strong>${esc(email || '接続済み（メール未取得）')}</strong></p><p class="muted">切り替える場合は、ブラウザーで切り替え先の Genspark アカウントにログインした状態で下のボタンを押してください。</p><button type="button" id="genspark-browser-login">別のGensparkアカウントで接続し直す</button><div id="genspark-login-status" role="status"></div></section>`;
  }
  return `<section class="genspark-browser-login"><h3>Gensparkに再接続</h3><p class="warning">${refused ? 'Gensparkの接続が無効になっています。' : 'Gensparkに接続していないため、AI機能を使えません。'}</p><button type="button" id="genspark-browser-login" class="primary">Gensparkにブラウザーで接続</button><div id="genspark-login-status" role="status"></div></section>`;
}
async function settings() {
  me = await api('/api/me');
  const facilitator = await api('/api/facilitator');
  const teams = Object.values(ws?.teams || {}),
    connection = me.notion;
  const document_ = splitFacilitator(facilitator.markdown);
  const option = (value, label, selectedValue) =>
    `<option value="${value}"${value === selectedValue ? ' selected' : ''}>${label}</option>`;
  const prompt = (id, label, value, max) =>
    `<label for="${id}">${label}</label><textarea id="${id}" class="generation-prompt" maxlength="${max}">${esc(value)}</textarea>`;
  const basics = ws
    ? `<section id="basic-settings"><h3>基本情報</h3>
      <div class="grid"><div><label for="meta-name">名前</label><input id="meta-name" value="${esc(ws.name)}" required maxlength="200"></div><div><label for="meta-status">ステータス</label><select id="meta-status">${['未着手', '進行中', '完了（変更不可）', '破棄（閲覧不可）'].map((s) => option(s, s, ws.status)).join('')}</select></div><div><label for="meta-theme">テーマ</label><textarea id="meta-theme" maxlength="500" rows="2">${esc(ws.theme)}</textarea></div><div><label for="meta-end">終了日（日本時間・当日まで有効）</label><input type="date" id="meta-end" value="${esc(ws.endDate?.slice(0, 10) || '')}"></div></div>
      <div class="grid"><div><label for="text-scale">文字サイズ（①の記録と③の企画欄）</label><select id="text-scale"${disabled(writable())}>${[
        [100, '標準'],
        [115, '大きい（既定）'],
        [130, 'さらに大きい'],
        [150, '特大'],
      ]
        .map(([v, l]) => option(v, `${l}（${v}%）`, ws.textScale || 115))
        .join('')}</select></div><div><label for="ai-character">AIチャットのキャラクター</label><select id="ai-character"${disabled(writable())}>${Object.entries(characterLabels).map(([v, l]) => option(v, l, currentCharacter())).join('')}</select></div></div>
      <p class="muted">完了は閲覧のみ、破棄は参加者の閲覧を停止します。班の追加・名前の変更・削除は、画面左の「班」で行います。 <button type="button" id="delete-workshop" class="text-button danger">このワークショップを削除する</button></p></section>`
    : '';
  // アクセス者一覧: who may open this workshop, and as what.
  const roles = ['管理者', '編集者', '閲覧者'];
  const people = Object.entries(ws?.members || {}).sort(
    ([a, x], [b, y]) => roles.indexOf(x.role) - roles.indexOf(y.role) || a.localeCompare(b),
  );
  const access = ws
    ? `<section id="access-settings"><h3>アクセス者一覧 <span class="muted">${people.length}人</span></h3><p class="muted">ワークショップを作成した人は管理者、「参加方法を表示」から入った人は編集者になります。ここで権限を変えると、すぐに反映されます。管理者にした人は、次に通常のログイン画面から入ったときに管理者として操作できます。</p><div class="access-list">${
        people
          .map(
            ([email, m]) =>
              `<div class="access-row"><span class="access-email">${esc(email)}${email === me.email ? '<small>（自分）</small>' : ''}</span><select data-member="${esc(email)}" aria-label="${esc(email)}の権限"${disabled(email !== me.email && !ws.deleted)}>${roles.map((r) => option(r, r, m.role)).join('')}</select></div>`,
          )
          .join('') || '<p class="muted">まだいません</p>'
      }</div></section>`
    : '';
  const usageLabels = {
    questions: 'AIチャット',
    summarize: '自動生成',
    pressRelease: '模擬プレス',
    evaluate: '自動評価',
    tidy: '会話の整理',
    image: '画像生成',
    transcribe: '音声文字起こし',
  };
  const usageRows = Object.entries(me.credit?.usage || {})
    .filter(([, u]) => u?.count > 0)
    .map(([task, u]) => {
      const avg = Math.round((u.total / u.count) * 10) / 10;
      return `<span>${esc(usageLabels[task] || task)}：平均 ${avg} / 直近 ${u.last} クレジット（${u.count}回）</span>`;
    })
    .join(' · ');
  const aiModelsSection = `<section id="ai-model-settings"><h3>AIモデル・速度・クレジット設定</h3>
    <div class="grid">
      <div><label for="ai-chat-model">AIチャット・自動生成のモデル</label><select id="ai-chat-model"><option value="">自動（最速・軽量モデルを優先）</option>${me.ai.chatModel ? `<option value="${esc(me.ai.chatModel)}" selected>${esc(me.ai.chatModel)}</option>` : ''}</select></div>
      <div><label for="ai-text-model">模擬プレス・自動評価のモデル</label><select id="ai-text-model"><option value="">自動（無料・低コストモデルを優先）</option>${me.ai.model ? `<option value="${esc(me.ai.model)}" selected>${esc(me.ai.model)}</option>` : ''}</select></div>
      <div><label for="ai-image-quality">画像生成の画質（モデル：${esc(me.ai.imageModel || 'gpt-image-2.5')}）</label><select id="ai-image-quality">${option('standard', '標準（1K・高速・クレジット節約）', me.ai.imageQuality || 'standard')}${option('high', '高精細（2K・flare・時間長め）', me.ai.imageQuality || 'standard')}</select></div>
    </div>
    ${usageRows ? `<p class="muted credit-usage-summary">${usageRows}</p>` : '<p class="muted">チャットや概要生成は軽量モデル、画像生成は GPT Image 2.5 を維持したまま画質（標準1K / 高精細2K）を選べます。</p>'}
  </section>`;
  const prompts = `<section id="prompt-settings"><h3>AIへの指示（プロンプト）</h3>${prompt('facilitator-prompt', 'AIファシリテータ用プロンプト', document_.prompt, 100000)}${prompt('ai-press-prompt', '模擬プレスリリース用プロンプト', me.ai.pressReleasePrompt || '', 6000)}${prompt('ai-prompt', 'ペーパープロト用プロンプト', me.ai.imagePrompt || '', 6000)}${prompt('ai-graphic-prompt', '会議グラレコ用プロンプト', me.ai.graphicPrompt || '', 6000)}</section>`;
  openDialog(
    `<div class="settings"><div class="eyebrow">FACILITATOR SETTINGS</div><h2>ワークショップの設定</h2>${saveBar('top')}<form id="settings-form" novalidate>${basics}${aiModelsSection}${prompts}</form>${aiReconnect()}${access}<section><h3>Notion連携</h3>${contentStatus()}<p class="muted">${connection.enabled ? '長期API接続を設定済み。' : '長期APIトークンとWS一覧のデータソースIDは、サーバー環境変数で設定してください。'} ${connection.at ? '最終同期 ' + new Date(connection.at).toLocaleString('ja-JP') : ''}</p>${connection.error ? `<div class="warning">${esc(connection.error)}</div>` : ''}<div class="row section-actions"><button id="notion-sync"${disabled(connection.enabled)}>今すぐ同期</button>${ws && !ws.notion ? `<button id="notion-publish"${disabled(connection.enabled && !ws.createAttempt)}>このWSをNotionへ接続</button>` : ''}</div>${ws?.createAttempt && !ws.notion ? '<p class="error">ページ作成結果が不明です。docs/NOTION.mdの照合手順を確認してください。</p>' : ''}${ws?.notion?.conflict ? `<div class="conflict"><strong>更新の競合</strong><pre class="proposal">${esc(JSON.stringify(ws.notion.conflict.remote, null, 2))}</pre><div class="row"><button data-resolve="notion">Notion側を採用</button><button data-resolve="app">アプリ側を採用</button></div></div>` : ''}</section>${ws ? `<section><h3>成果物の保存</h3><p class="muted">WSの状態を「完了（変更不可）」にすると、管理者がPNG・Markdownを保存できます。</p>${ws.status === '完了（変更不可）' ? teams.map((t) => `<div class="export-links"><strong class="muted">${esc(t.name)}</strong><a href="/api/workshops/${ws.id}/export?team=${t.id}&format=md">文章 Markdown ↓</a>${t.image ? `<a href="/api/workshops/${ws.id}/export?team=${t.id}&format=png">画像 PNG ↓</a>` : ''}</div>`).join('') : ''}<button id="notion-results"${disabled(ws.status === '完了（変更不可）' && !!ws.notion && connection.enabled)}>NotionのWS配下へ成果を保存</button></section>` : ''}${saveBar('bottom')}</div>`,
  );
  bindContentStatus();
  bindSettingsSave(facilitator, document_);
  if (me.ai.provider === 'genspark-gsk' && me.ai.approved.some((p) => p.id === 'genspark-gsk' && p.ready)) {
    void api('/api/ai/models')
      .then((catalog) => {
        if (!modal.open || !Array.isArray(catalog?.models)) return;
        const fill = (sel, current, autoLabel) => {
          if (!sel) return;
          const opts = [`<option value="">${esc(autoLabel)}</option>`];
          const seen = new Set(['']);
          for (const m of catalog.models) {
            seen.add(m.id);
            const tag = m.free ? '（無料）' : m.cost !== null ? `（コスト ${m.cost}）` : '';
            opts.push(`<option value="${esc(m.id)}">${esc(m.id)}${tag}</option>`);
          }
          if (current && !seen.has(current))
            opts.push(`<option value="${esc(current)}">${esc(current)}</option>`);
          sel.innerHTML = opts.join('');
          sel.value = current;
        };
        fill(
          $('#ai-chat-model'),
          me.ai.chatModel || '',
          `自動（最速・軽量: ${catalog.autoFastModel || catalog.autoTextModel || '既定'}）`,
        );
        fill(
          $('#ai-text-model'),
          me.ai.model || '',
          `自動（低コスト優先: ${catalog.autoTextModel || '既定'}）`,
        );
      })
      .catch(() => {});
  }
  if (ws) {
    $('#delete-workshop').onclick = guarded(async () => {
      if (!confirm('このWSを削除し、参加者の閲覧を停止しますか？管理者の記録は残ります。')) return;
      ws = await api(`/api/workshops/${ws.id}/meta`, {
        revision: (await api(`/api/workshops/${ws.id}`)).revision,
        deleted: true,
      });
      modal.close();
      workshops = await api('/api/workshops');
      render();
    });
    // アクセス者一覧: a role is saved as soon as it is chosen.
    $$('[data-member]').forEach(
      (select) =>
        (select.onchange = async () => {
          const email = select.dataset.member,
            before = ws.members?.[email]?.role;
          select.disabled = true;
          try {
            ws = await api(`/api/workshops/${ws.id}/members`, { email, role: select.value });
            settingsStatus(`${email} の権限を「${select.value}」に変更しました`);
          } catch (error) {
            select.value = before;
            settingsStatus(error.message, true);
          } finally {
            select.disabled = false;
          }
        }),
    );
    // 「エクスポート」: what is being typed (here, or left as a draft on ① or ③) goes too.
    $('#export-notion').onclick = guarded(async () => {
      const button = $('#export-notion');
      button.disabled = true;
      try {
        await saveTypedText();
        ws = await api(`/api/workshops/${ws.id}/export`, {});
        $('#settings-export-status').innerHTML = exportStatus();
        if ($('#export-status')) $('#export-status').innerHTML = exportStatus();
        settingsStatus('Notionへの書き出しを始めました。終わると、画面左下に時刻が出ます');
      } catch (error) {
        settingsStatus(error.message, true);
        throw error;
      } finally {
        button.disabled = !(writable() && me.notion?.enabled);
      }
    });
    if ($('#notion-publish'))
      $('#notion-publish').onclick = guarded(async () => {
        ws = await api(`/api/workshops/${ws.id}/publish`, {});
        await refreshSettings('Notionページと参加者DBを作成しました');
      });
    $$('[data-resolve]').forEach(
      (b) =>
        (b.onclick = guarded(async () => {
          await api(`/api/workshops/${ws.id}/resolve`, { choice: b.dataset.resolve });
          ws = await api(`/api/workshops/${ws.id}`);
          await refreshSettings('競合を解決しました');
        })),
    );
    $('#notion-results').onclick = guarded(async () => {
      await api(`/api/workshops/${ws.id}/results`, {});
      toast('NotionのWS配下へ成果を保存しました');
    });
  }
  $('#notion-sync').onclick = guarded(async () => {
    await api('/api/notion/sync', {});
    if (ws) ws = await api(`/api/workshops/${ws.id}`);
    await refreshSettings('Notionと同期しました');
  });
  if ($('#genspark-browser-login')) bindGensparkLogin();
}
// Messages inside the dialog: a toast would be hidden behind it.
function settingsStatus(message, error = false) {
  $$('.settings-save-status').forEach((el) => {
    el.textContent = message;
    el.classList.toggle('error', error);
  });
}
// One 「保存」 for the whole screen; only what was changed is sent.
function bindSettingsSave(facilitator, document_) {
  const form = $('#settings-form');
  const initial = new Map($$('input,select,textarea', form).map((el) => [el.id, el.value]));
  const changed = (...ids) => ids.some((id) => $('#' + id) && $('#' + id).value !== initial.get(id));
  let saving = false;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (saving) return;
    const invalid = $$('input:not([disabled]),textarea', form).find((el) => !el.checkValidity());
    if (invalid) {
      invalid.reportValidity();
      invalid.focus();
      return settingsStatus('入力内容を確認してください', true);
    }
    if (!$('#facilitator-prompt').value.trim())
      return settingsStatus('AIファシリテータ用プロンプトを入力してください', true);
    saving = true;
    settingsStatus('保存しています…');
    try {
      if (ws) {
        // Votes and display first: 「完了」 below would refuse them afterwards.
        const values = {};
        if (changed('text-scale')) values.textScale = Number($('#text-scale').value);
        if (changed('ai-character')) values.character = $('#ai-character').value;
        if (Object.keys(values).length) await action('settings', values);
        if (changed('meta-name', 'meta-theme', 'meta-status', 'meta-end'))
          ws = await api(`/api/workshops/${ws.id}/meta`, {
            revision: (await api(`/api/workshops/${ws.id}`)).revision,
            name: $('#meta-name').value,
            theme: $('#meta-theme').value,
            status: $('#meta-status').value,
            endDate: $('#meta-end').value || null,
          });
      }
      if (changed('facilitator-prompt')) {
        const saved = await api('/api/facilitator', {
          markdown: `${document_.head}\n\n${$('#facilitator-prompt').value.trim()}\n`.trimStart(),
          version: facilitator.version,
        });
        Object.assign(facilitator, saved);
        me.facilitator = saved;
      }
      if (
        changed(
          'ai-chat-model',
          'ai-text-model',
          'ai-image-quality',
          'ai-press-prompt',
          'ai-prompt',
          'ai-graphic-prompt',
        )
      )
        me.ai = await api('/api/ai/settings', {
          provider: me.ai.provider,
          model: $('#ai-text-model') ? $('#ai-text-model').value : me.ai.model,
          chatModel: $('#ai-chat-model') ? $('#ai-chat-model').value : me.ai.chatModel,
          imageQuality: $('#ai-image-quality') ? $('#ai-image-quality').value : me.ai.imageQuality,
          imagePrompt: $('#ai-prompt').value,
          graphicPrompt: $('#ai-graphic-prompt').value,
          pressReleasePrompt: $('#ai-press-prompt').value,
        });
      await refreshSettings('設定を保存しました');
      settingsStatus('保存しました');
    } catch (error) {
      settingsStatus(error.message, true);
      toast(error.message, true);
    } finally {
      saving = false;
    }
  };
}
function bindGensparkLogin() {
  $('#genspark-browser-login').onclick = guarded(async () => {
    const button = $('#genspark-browser-login'),
      status = $('#genspark-login-status');
    button.disabled = true;
    try {
      const login = await api('/api/ai/login/start', {});
      status.innerHTML = `<p><a href="${esc(login.authUrl)}" target="_blank" rel="noopener noreferrer">Gensparkを開いて接続を許可する ↗</a></p><p>認証が終わったら、この画面へ戻ってください。</p>`;
      window.open(login.authUrl, '_blank', 'noopener,noreferrer');
      const pollLogin = async () => {
        if (!status.isConnected) return;
        if (Date.now() > login.expiresAt) {
          status.textContent = '認証期限が切れました。接続ボタンからやり直してください。';
          button.disabled = false;
          return;
        }
        try {
          const result = await api('/api/ai/login/poll', { requestId: login.requestId });
          if (result.status === 'connected') {
            me.ai = result.ai;
            if (result.credit) me.credit = result.credit;
            const creditEl = $('#credit-info');
            if (creditEl) creditEl.outerHTML = creditLabel();
            const acctEl = $('#genspark-account-line');
            if (acctEl)
              acctEl.innerHTML = `現在の接続アカウント：<strong>${esc(me.credit?.accountEmail || '接続済み')}</strong>`;
            status.textContent = me.credit?.accountEmail
              ? `Genspark（${me.credit.accountEmail}）に接続しました。AIアドバイス・録音・画像生成を使用できます。`
              : 'Genspark 接続済み。AIアドバイス・録音・画像生成を使用できます。';
            button.disabled = false;
            return;
          }
          if (result.status === 'expired') {
            status.textContent = '認証期限が切れました。やり直してください。';
            button.disabled = false;
            return;
          }
          setTimeout(pollLogin, login.pollMs);
        } catch (error) {
          status.textContent = error.message;
          button.disabled = false;
        }
      };
      setTimeout(pollLogin, login.pollMs);
    } catch (error) {
      button.disabled = false;
      throw error;
    }
  });
}
async function refreshSettings(message) {
  workshops = await api('/api/workshops');
  modal.close();
  render();
  await settings();
  toast(message);
}
function showPending() {
  const el = $('#sync-banner');
  if (!el) return;
  el.innerHTML = pending
    ? '<div class="warning sync-banner">チームの共有内容が更新されました。入力中の内容は画面に保持しています。<button id="load-pending" class="text-button">最新の共有内容を表示</button></div>'
    : '';
  if (pending)
    $('#load-pending').onclick = () => {
      remember();
      if (
        inlineEdit &&
        !inlineEdit.isNew &&
        !pending.teams[teamId]?.nodes.some((n) => n.id === inlineEdit.id) &&
        inlineEdit.id !== 'theme'
      ) {
        inlineEdit.id = crypto.randomUUID();
        inlineEdit.isNew = true;
        inlineEdit.parent = 'theme';
        inlineEdit.anchorId = 'theme';
        inlineEdit.placement = 'child';
      }
      ws = pending;
      pending = null;
      editing = false;
      render();
      toast(
        '共有内容を更新しました。入力中の内容は入力欄に保持しています。保存前に内容を確認してください。',
      );
    };
}
let pollTrouble = '';
// Every refresh is a request, and a room of thirty makes many: while a workshop is open the
// account and the list are asked about only now and then.
const POLL_MS = 5000,
  ACCOUNT_MS = 30000;
let accountAt = 0;
// What the open step shows. Another team's work changes the workshop too, and redrawing for
// it took away the cursor and the scroll position every few seconds.
function screenShape(w) {
  const t = w.teams[teamId],
    outline = (d) => ({ ...d, transcript: undefined, rounds: undefined });
  const common = [
    w.name,
    w.theme,
    w.status,
    w.deleted,
    w.role,
    w.myTeam,
    w.textScale,
    w.character,
    w.creationError,
    w.notion?.pageId,
    w.notion?.error,
    w.notion?.conflict,
    w.notion?.provisioning,
    w.members,
    Object.values(w.teams).map((x) => [x.id, x.name]),
  ];
  const step =
    tab === TAB.talk
      ? [t?.discussion.transcript]
      : tab === TAB.ideas
        ? [
            w.votes.ideas,
            Object.values(w.teams).map((x) => [x.image?.key, x.ideas, x.activeIdeaId, outline(x.discussion)]),
          ]
        : [
            t?.nodes,
            t?.deck,
            t?.deckSlots,
            t?.ideas,
            t?.activeIdeaId,
            t?.image?.key,
            t?.deckName,
            t && (tab === TAB.deck ? outline(t.discussion) : null),
            t?.nodes.map((n) => [w.votes.cards.totals[n.id], w.votes.cards.mine[n.id]]),
            Object.values(w.votes.cards.mine),
          ];
  return JSON.stringify([common, step]);
}
// A redraw caused by someone else keeps the cursor and the scroll positions.
const keptScroll = ['.main', '#record', '#step-content', '.sidebar', '.sticky-grid', '.ideas-grid', '.press-panel', '.outline-panel', '.talk-panel', '.map-scroll'];
function renderKeeping() {
  const focused = document.activeElement,
    id = focused && app.contains(focused) ? focused.id : '',
    caret = id && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd] : null,
    positions = keptScroll.map((q) => {
      const el = $(q);
      if (!el) return null;
      // The voice log read at its end keeps following the newest words.
      const end = q === '#record' && el.scrollTop + el.clientHeight >= el.scrollHeight - 30;
      return [end ? Infinity : el.scrollTop, el.scrollLeft];
    }),
    page = [window.scrollX, window.scrollY];
  render();
  const scroll = () =>
    keptScroll.forEach((q, i) => {
      const el = $(q);
      if (!el || !positions[i]) return;
      const [top, left] = positions[i];
      el.scrollTop = top === Infinity ? el.scrollHeight : top;
      el.scrollLeft = left;
    });
  scroll();
  // The map gets its size in the next frame, and the record once its text is laid out.
  if (tab === TAB.map || tab === TAB.talk) requestAnimationFrame(scroll);
  if (page[0] || page[1]) window.scrollTo(...page);
  const next = id && document.getElementById(id);
  if (next && id !== 'topic-editor') {
    next.focus({ preventScroll: true });
    if (caret)
      try {
        next.setSelectionRange(...caret);
      } catch {}
  }
}
async function poll() {
  if (
    !sessionEntered ||
    !me ||
    inlineEdit ||
    polling ||
    document.visibilityState === 'hidden' ||
    modal.open ||
    recording ||
    recordingStarting ||
    pointerDragging ||
    mapDragId ||
    mapConnectId
  )
    return;
  polling = true;
  try {
    const account = !ws || Date.now() - accountAt >= ACCOUNT_MS;
    const [latestMe, latestList] = account
      ? await Promise.all([api('/api/me'), api('/api/workshops')])
      : [me, workshops];
    if (account) accountAt = Date.now();
    if (pointerDragging) return;
    const roleChanged = latestMe.admin !== me.admin;
    const stateChanged = latestMe.notion.state !== me.notion.state;
    const listChanged = JSON.stringify(latestList) !== JSON.stringify(workshops);
    me = latestMe;
    workshops = latestList;
    const credit = $('#credit-info');
    if (credit) credit.outerHTML = creditLabel();
    if (!ws) {
      // #3, the workshop list: keep it current.
      if (roleChanged || stateChanged || listChanged) render();
      return;
    }
    if (roleChanged && workshops.some((w) => w.id === ws.id)) {
      await loadWorkshop(ws.id);
      return;
    }
    const askedFor = ws.id;
    const asked = await api(`/api/workshops/${askedFor}?since=${encodeURIComponent(ws.revision)}`);
    if (pointerDragging || ws?.id !== askedFor) return;
    // An answer older than what a save of this browser already returned is dropped.
    if (!asked.unchanged && asked.revision < ws.revision) return;
    // Nothing changed: keep the board as it is (only the Notion export state may move).
    const latest = asked.unchanged
      ? { ...ws, documentSync: asked.documentSync ?? ws.documentSync }
      : asked;
    if (tab === 1 && !stateChanged && !listChanged && mapShape(latest) === mapShape(ws)) {
      ws = latest;
      refreshVotingUI();
      updateClocks();
      if ($('#export-status')) $('#export-status').innerHTML = exportStatus();
    } else if (latest.revision !== ws.revision || stateChanged || listChanged) {
      const visible = stateChanged || listChanged || screenShape(latest) !== screenShape(ws);
      if (!visible) {
        ws = latest;
        if ($('#export-status')) $('#export-status').innerHTML = exportStatus();
      } else if (editing) {
        pending = latest;
        showPending();
      } else {
        ws = latest;
        renderKeeping();
      }
    } else if (JSON.stringify(latest.documentSync) !== JSON.stringify(ws.documentSync)) {
      ws.documentSync = latest.documentSync;
      if ($('#export-status')) $('#export-status').innerHTML = exportStatus();
      const status = $('.content-status');
      if (status) status.outerHTML = contentStatus();
      bindContentStatus();
    }
    pollTrouble = '';
  } catch (e) {
    // Stay where we are: the next refresh tries again. Say so once, not every 3 seconds.
    if (me && pollTrouble !== e.message) {
      pollTrouble = e.message;
      toast(`最新の内容を取得できませんでした（${e.message}）。作業は続けられます`, true);
    }
  } finally {
    polling = false;
  }
}
window.addEventListener('beforeunload', () => {
  if (recording) recording.stream.getTracks().forEach((t) => t.stop());
  talk?.stream?.getTracks().forEach((t) => t.stop());
  talk?.rec?.stop();
});
setInterval(updateClocks, 1000);
setInterval(poll, POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void poll();
});
const started = performance.now();
// #1 → #2/#3: the opening picture first; a saved login (24 hours) goes straight to the list.
// On the guest address ('/j') the join card always shows — also in a browser that is logged
// in already (an admin trying it out saw the workshop list instead). Only a guest who has
// joined on this browser goes straight back into that workshop.
(joinPath
  ? api('/api/me').then((who) => {
      if (!who.scope) throw Error('show the join card');
      return enter();
    })
  : enter()
).catch(() => {
  me = null;
  login();
});
setTimeout(
  () => {
    $('#splash')?.remove();
    app.hidden = false;
  },
  Math.max(0, 2000 - (performance.now() - started)),
);
