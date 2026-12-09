import { id, newWorkshop, newTeam, normalizeEmail } from './store.js';
import { requireThat, Fault, expire, markdown } from './domain.js';
import { NotionContent } from './notion-content.js';

const rt = (content) => [{ type: 'text', text: { content } }];
const title = (p) => (p?.title || []).map((x) => x.plain_text || x.text?.content || '').join('');
const blockTitle = (b) =>
  (b[b.type]?.rich_text || []).map((x) => x.plain_text ?? x.text?.content ?? '').join('');
const participantName = (name) => /^参加者一覧(?:\s*[（(]\d+[）)])*$/.test(name || '');
const visibleState = (w) =>
  JSON.stringify({
    name: w.name,
    status: w.status,
    endDate: w.endDate,
    deleted: w.deleted,
    members: w.members,
    teams: Object.values(w.teams).map((t) => ({ id: t.id, name: t.name })),
    error: w.notion?.error,
    conflict: w.notion?.conflict,
    provisioning: w.notion?.provisioning,
  });
export const participantSchema = {
  名前: { title: {} },
  選択: { select: { options: ['管理者', '編集者', '閲覧者'].map((name) => ({ name })) } },
  OTP認証結果: { select: { options: [{ name: '認証済' }] } },
  OTP認証日時: { date: {} },
};
// The participants DB may use select or multi_select for グループ (people often
// switch it in Notion). Read the first group either way and write in the DB's type.
const groupTypes = ['select', 'multi_select'];
export const groupName = (prop) =>
  prop?.type === 'multi_select' || Array.isArray(prop?.multi_select)
    ? prop.multi_select?.[0]?.name
    : prop?.select?.name;
const groupValue = (type, name) =>
  type === 'multi_select' ? { multi_select: name ? [{ name }] : [] } : { select: name ? { name } : null };
export class Notion {
  constructor(store, config, transport = fetch) {
    this.store = store;
    this.config = config;
    this.liveTransport = transport === fetch;
    this.transport = this.liveTransport ? fetch.bind(globalThis) : transport;
    this.running = null;
    this.provisions = new Map();
    this.ensuring = new Map();
    this.pushing = new Map();
    this.content = new NotionContent(this);
    this.lastRequestAt = 0;
  }
  enabled() {
    return !!(this.config.notionToken && this.config.notionSource);
  }
  async call(path, method = 'GET', body) {
    requireThat(this.enabled(), 'Notion連携が未設定です', 503);
    const form = body instanceof FormData;
    if (this.liveTransport) {
      const now = Date.now(),
        wait = Math.max(0, this.lastRequestAt + 350 - now);
      this.lastRequestAt = now + wait;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    const response = await this.transport(`https://api.notion.com/v1/${path}`, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization: `Bearer ${this.config.notionToken}`,
        'Notion-Version': '2026-03-11',
        ...(!form ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? (form ? body : JSON.stringify(body)) : undefined,
    });
    if (!response.ok) {
      const error = new Fault(
        502,
        `Notion同期失敗（HTTP ${response.status}）。設定・共有権限を確認してください`,
      );
      error.notionStatus = response.status;
      throw error;
    }
    return response.json();
  }
  checkpointNotion(ws, fields) {
    const live = this.store.get('workshops', ws.id);
    if (!live) this.store.put('workshops', ws.id, ws);
    else {
      live.notion ||= {};
      for (const field of fields) live.notion[field] = ws.notion[field];
      this.store.put('workshops', live.id, live);
    }
  }
  commitPoll(ws, baseline) {
    const remoteChanged = visibleState(ws) !== visibleState(baseline);
    const current = this.store.get('workshops', ws.id);
    this.content.preserveIncoming(ws, baseline, true);
    ws.revision = (current?.revision ?? baseline.revision) + (remoteChanged ? 1 : 0);
    expire(this.store, ws);
    this.store.put('workshops', ws.id, ws);
    return ws;
  }
  async list(path, method = 'GET') {
    const results = [];
    let cursor;
    do {
      const r = await this.call(
        method === 'GET' ? `${path}${cursor ? `?start_cursor=${cursor}` : ''}` : path,
        method,
        method === 'POST'
          ? { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }
          : undefined,
      );
      results.push(...r.results);
      cursor = r.has_more ? r.next_cursor : null;
    } while (cursor);
    return results;
  }
  async sourceFor(ws, create = false) {
    if (ws.notion.participantSource) return ws.notion.participantSource;
    const children = await this.list(`blocks/${ws.notion.pageId}/children`);
    const dbs = children.filter(
      (b) => b.type === 'child_database' && participantName(b.child_database.title),
    );
    requireThat(dbs.length <= 1, '参加者一覧DBが複数あります。構成を確認してください', 409);
    let db;
    if (dbs.length) db = await this.call(`databases/${dbs[0].id}`);
    else if (create) {
      requireThat(
        !ws.notion.childCreateAttempt,
        '子DB作成結果が不明です。Notion側を確認し再接続してください',
        409,
      );
      ws.notion.childCreateAttempt = true;
      this.checkpointNotion(ws, ['childCreateAttempt']);
      db = await this.call('databases', 'POST', {
        parent: { type: 'page_id', page_id: ws.notion.pageId },
        title: rt('参加者一覧'),
        is_inline: true,
        initial_data_source: { properties: participantSchema },
      });
    } else throw new Fault(409, '参加者一覧DBがありません。テンプレートから追加してください');
    requireThat(
      db.data_sources?.length === 1,
      '参加者一覧DBのデータソースを一意に特定できません',
      409,
    );
    if (ws.notion.templateId)
      requireThat(
        db.parent?.page_id?.replaceAll('-', '') === ws.notion.pageId.replaceAll('-', ''),
        'テンプレートの参加者一覧は新しいWS配下の独立DBにしてください',
        409,
      );
    ws.notion.participantSource = db.data_sources[0].id;
    this.checkpointNotion(ws, ['participantSource']);
    return ws.notion.participantSource;
  }
  async pullMembers(ws) {
    const source = await this.sourceFor(ws);
    const schema = await this.call(`data_sources/${source}`);
    for (const [name, type] of Object.entries({
      名前: 'title',
      選択: 'select',
      OTP認証結果: 'select',
      OTP認証日時: 'date',
    }))
      requireThat(
        [type].flat().includes(schema.properties?.[name]?.type),
        `参加者DBの「${name}」を${[type].flat().join('または')}型で用意してください`,
        409,
      );
    // v0.19: グループ is optional and no longer written; team assignment is gone.
    ws.notion.groupType = schema.properties.グループ?.type || null;
    const rows = await this.list(`data_sources/${source}/query`, 'POST'),
      members = {};
    const liveTeams = this.store.get('workshops', ws.id)?.teams || {};
    for (const row of rows.filter((x) => !x.archived && !x.in_trash)) {
      const email = normalizeEmail(title(row.properties.名前)),
        role = row.properties.選択?.select?.name;
      if (
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        !['管理者', '編集者', '閲覧者'].includes(role)
      )
        continue;
      requireThat(!members[email], '参加者メールが重複しています。Notion側で修正してください', 409);
      const group = groupName(row.properties.グループ);
      let team =
        Object.values(liveTeams).find((t) => t.name === group) ||
        Object.values(ws.teams).find((t) => t.name === group);
      if (team) ws.teams[team.id] = structuredClone(team);
      if (group && !team) {
        team = newTeam(group);
        ws.teams[team.id] = team;
      }
      // A role changed in the app's アクセス者一覧 stays until the next export has sent it.
      const edited = ws.members?.[email]?.roleLocal ? ws.members[email].role : null;
      members[email] = {
        role: edited || role,
        teamId: team?.id || null,
        notionPageId: row.id,
        ...(edited && edited !== role ? { roleLocal: true } : {}),
      };
      const user = this.store.get('users', email) || {
        email,
        id: id(),
        admin: false,
        passkeys: [],
      };
      this.store.put('users', email, user);
    }
    // People who joined by QR code and are not in Notion's list yet stay members.
    for (const [email, member] of Object.entries(ws.members || {}))
      if (member.local && !members[email]) members[email] = member;
    ws.members = members;
  }
  meta(page) {
    return {
      name: title(page.properties.名前),
      endDate: page.properties.終了日?.date?.end || page.properties.終了日?.date?.start || null,
      status: page.properties.ステータス?.status?.name || '未着手',
    };
  }
  properties(ws) {
    return {
      名前: { title: rt(ws.name) },
      終了日: { date: ws.endDate ? { start: ws.endDate } : null },
      ステータス: { status: { name: ws.status } },
    };
  }
  async workshopTemplate() {
    const matches = [];
    let cursor;
    do {
      const query = new URLSearchParams({
        page_size: '100',
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      const result = await this.call(`data_sources/${this.config.notionSource}/templates?${query}`);
      matches.push(
        ...(result.templates || []).filter((t) => t.name.trim() === 'ワークショップテンプレート'),
      );
      cursor = result.has_more ? result.next_cursor : null;
    } while (cursor);
    requireThat(
      matches.length === 1,
      'WS一覧に「ワークショップテンプレート」を1つ用意し、接続へ共有してください',
      409,
    );
    return matches[0];
  }
  async publishNew(ws, selectedTemplate) {
    requireThat(
      !ws.createAttempt,
      'Notionページ作成結果が不明です。重複作成を防ぐため手動の照合が必要です',
      409,
    );
    const template = selectedTemplate || (await this.workshopTemplate());
    ws = this.store.get('workshops', ws.id) || ws;
    requireThat(!ws.createAttempt, 'Notionページを作成中です', 409);
    ws.createAttempt = true;
    this.store.put('workshops', ws.id, ws);
    const page = await this.call('pages', 'POST', {
      parent: { type: 'data_source_id', data_source_id: this.config.notionSource },
      properties: this.properties(ws),
      template: { type: 'template_id', template_id: template.id, timezone: 'Asia/Tokyo' },
    });
    ws = this.store.get('workshops', ws.id) || ws;
    ws.notion = {
      pageId: page.id,
      baseEdited: page.last_edited_time,
      checkedAt: 0,
      provisioning: true,
      templateId: template.id,
      templateStartedAt: Date.now(),
    };
    ws.dirty = false;
    this.store.put('workshops', ws.id, ws);
    return this.store.get('workshops', ws.id);
  }
  async completeProvision(ws) {
    if (this.provisions.has(ws.id)) return this.provisions.get(ws.id);
    const work = this.provision(ws);
    this.provisions.set(ws.id, work);
    try {
      return await work;
    } finally {
      this.provisions.delete(ws.id);
    }
  }
  async provision(ws) {
    if (ws.notion.templateId) {
      const blocks = await this.list(`blocks/${ws.notion.pageId}/children`);
      // v0.14: the template needs only the participant list; the history
      // heading is created on the first save if it is missing.
      const ready = blocks.some(
        (b) => b.type === 'child_database' && participantName(b.child_database.title),
      );
      if (!ready) {
        requireThat(
          Date.now() - ws.notion.templateStartedAt < 600000,
          'テンプレートの展開が完了しません。参加者一覧DBを確認してください',
          409,
        );
        return false;
      }
      for (const b of blocks) {
        const name = b.type === 'toggle' && /^チーム[：:]\s*(.+)$/.exec(blockTitle(b))?.[1]?.trim();
        if (name && !Object.values(ws.teams).some((t) => t.name === name)) {
          const team = newTeam(name);
          ws.teams[team.id] = team;
        }
      }
      this.store.put('workshops', ws.id, ws);
    }
    const source = await this.sourceFor(ws, true);
    const existing = await this.list(`data_sources/${source}/query`, 'POST');
    for (const [email, member] of Object.entries(ws.members)) {
      if (!existing.some((p) => normalizeEmail(title(p.properties.名前)) === email)) {
        await this.call('pages', 'POST', {
          parent: { type: 'data_source_id', data_source_id: source },
          properties: {
            名前: { title: rt(email) },
            選択: { select: { name: member.role } },
          },
        });
      }
    }
    if (ws.notion.templateId) {
      await this.pullMembers(ws);
      const page = await this.call(`pages/${ws.notion.pageId}`, 'PATCH', {
        properties: this.properties(ws),
      });
      ws.notion.baseEdited = page.last_edited_time;
      ws.notion.checkedAt = Date.now();
      this.store.put('workshops', ws.id, ws);
      const imported = await this.content.pull(ws, undefined, true);
      requireThat(
        imported && !ws.documentSync?.readError,
        ws.documentSync?.readError || 'テンプレート本文を読み込めません',
        409,
      );
      ws = this.store.get('workshops', ws.id);
      for (const team of Object.values(ws.teams)) team.rootText ||= ws.theme;
    }
    ws.notion.provisioning = false;
    delete ws.notion.error;
    ws.revision++;
    this.store.put('workshops', ws.id, ws);
    return true;
  }
  async sync() {
    if (this.running) return this.running;
    this.running = this.perform().finally(() => {
      this.running = null;
    });
    return this.running;
  }
  refreshAuthority() {
    if (this.authorityRunning) return this.authorityRunning;
    this.authorityRunning = (async () => {
      for (const ws of this.store
        .all('workshops')
        .filter((w) => w.notion?.checkedAt && Date.now() - w.notion.checkedAt >= 20000)) {
        const baseline = structuredClone(ws);
        try {
          const page = await this.call(`pages/${ws.notion.pageId}`);
          await this.pullMembers(ws);
          const meta = this.meta(page);
          if (!ws.dirty) Object.assign(ws, meta);
          else if (ws.notion.baseEdited !== page.last_edited_time)
            ws.notion.conflict = { remote: meta, edited: page.last_edited_time };
          ws.notion.checkedAt = Date.now();
          delete ws.notion.error;
        } catch (e) {
          ws.notion.error = e.message;
        }
        this.commitPoll(ws, baseline);
      }
    })().finally(() => {
      this.authorityRunning = null;
    });
    return this.authorityRunning;
  }
  async perform() {
    requireThat(this.enabled(), 'Notion連携が未設定です', 503);
    try {
      const schema = await this.call(`data_sources/${this.config.notionSource}`);
      for (const [name, type] of Object.entries({
        名前: 'title',
        終了日: 'date',
        ステータス: 'status',
      }))
        requireThat(
          schema.properties?.[name]?.type === type,
          `WS一覧の「${name}」の型が不正です`,
          409,
        );
      const remote = await this.list(`data_sources/${this.config.notionSource}/query`, 'POST');
      for (const page of remote) {
        let ws = this.store.all('workshops').find((w) => w.notion?.pageId === page.id);
        if (!ws) {
          ws = newWorkshop(this.meta(page).name, '');
          ws.members = {};
          ws.teams = {};
          ws.notion = { pageId: page.id, baseEdited: page.last_edited_time };
        }
        let baseline = structuredClone(ws);
        try {
          if (ws.notion.provisioning) {
            if (!(await this.completeProvision(ws))) continue;
            ws = this.store.get('workshops', ws.id);
            baseline = structuredClone(ws);
            Object.assign(page, await this.call(`pages/${ws.notion.pageId}`));
          }
          await this.pullMembers(ws);
          const meta = this.meta(page);
          if (ws.dirty && ws.notion.baseEdited !== page.last_edited_time) {
            ws.notion.conflict = { remote: meta, edited: page.last_edited_time };
          } else if (ws.dirty) {
            const updated = await this.call(`pages/${page.id}`, 'PATCH', {
              properties: this.properties(ws),
              ...(ws.deleted ? { archived: true } : {}),
            });
            ws.notion.baseEdited = updated.last_edited_time;
            ws.dirty = false;
          } else {
            Object.assign(ws, meta);
            ws.notion.baseEdited = page.last_edited_time;
          }
          ws.notion.checkedAt = Date.now();
          delete ws.notion.error;
          // Publish fresh membership before a potentially long document read.
          this.commitPoll(ws, baseline);
          ws = this.store.get('workshops', ws.id);
          baseline = structuredClone(ws);
          await this.content.pull(ws, page.last_edited_time);
        } catch (e) {
          ws.notion.error = e.message;
          this.commitPoll(ws, baseline);
        }
      }
      const ids = new Set(remote.map((p) => p.id));
      for (const ws of this.store
        .all('workshops')
        .filter((w) => w.notion && !ids.has(w.notion.pageId))) {
        const baseline = structuredClone(ws);
        try {
          const p = await this.call(`pages/${ws.notion.pageId}`);
          // Removed from the list in Notion: the workshop in the app stays as it is.
          if (!p.archived && !p.in_trash) Object.assign(ws, this.meta(p));
          ws.notion.checkedAt = Date.now();
          this.commitPoll(ws, baseline);
        } catch {
          ws.notion.error = 'Notionページへアクセスできません';
          this.commitPoll(ws, baseline);
        }
      }
      this.store.put('kv', 'notion-sync', { at: Date.now(), error: null });
      return this.status();
    } catch (e) {
      for (const ws of this.store.all('workshops').filter((w) => w.notion)) {
        if (ws.notion.error !== e.message) ws.revision++;
        ws.notion.error = e.message;
        this.store.put('workshops', ws.id, ws);
      }
      this.store.put('kv', 'notion-sync', { at: Date.now(), error: e.message });
      throw e;
    }
  }
  status() {
    return {
      ...this.connectionState(),
      ...(this.store.get('kv', 'notion-sync') || {}),
      workshops: this.store
        .all('workshops')
        .filter((w) => w.notion)
        .map((w) => ({
          id: w.id,
          error: w.notion.error,
          conflict: w.notion.conflict,
          dirty: w.dirty,
        })),
    };
  }
  connectionState() {
    if (!this.enabled()) return { enabled: false, state: 'unconfigured' };
    const sync = this.store.get('kv', 'notion-sync');
    if (!sync) return { enabled: true, state: 'pending' };
    const workshops = this.store.all('workshops').filter((w) => w.notion);
    const state =
      sync.error || workshops.some((w) => w.notion.error || w.notion.conflict)
        ? 'error'
        : 'ready';
    return { enabled: true, state, at: sync.at };
  }
  async resolve(wsId, choice) {
    const ws = this.store.get('workshops', wsId);
    requireThat(ws?.notion?.conflict, '競合がありません');
    const current = await this.call(`pages/${ws.notion.pageId}`);
    requireThat(
      current.last_edited_time === ws.notion.conflict.edited,
      'Notionが再更新されました。再同期してください',
      409,
    );
    requireThat(['notion', 'app'].includes(choice), '競合の解決方法が不正です');
    if (choice === 'notion') {
      Object.assign(ws, ws.notion.conflict.remote);
      ws.dirty = false;
    } else ws.dirty = true;
    ws.notion.baseEdited = current.last_edited_time;
    delete ws.notion.conflict;
    ws.revision++;
    this.store.put('workshops', ws.id, ws);
    return this.sync();
  }
  // The workshop's page in Notion, for the export. Made when the workshop has none yet, or
  // when the old one was removed in Notion.
  // Several teams press 「Notionへエクスポート」 at the same moment: they share one check, so
  // only one page is made. The workshop is read again after every wait, because the others
  // keep editing while Notion answers.
  ensurePage(ws) {
    let work = this.ensuring.get(ws.id);
    if (!work) {
      work = this.makePage(ws.id).finally(() => this.ensuring.delete(ws.id));
      this.ensuring.set(ws.id, work);
    }
    return work;
  }
  async makePage(wsId) {
    requireThat(this.enabled(), 'Notion連携が未設定です', 503);
    const ws = this.store.get('workshops', wsId);
    if (ws.notion?.pageId) {
      try {
        const page = await this.call(`pages/${ws.notion.pageId}`);
        if (!page.archived && !page.in_trash) return this.store.get('workshops', wsId);
      } catch (e) {
        // Notion itself is in trouble: say so. A page that is gone (404) is made again.
        if (!e.notionStatus || e.notionStatus === 429 || e.notionStatus >= 500) throw e;
      }
    }
    const page = await this.call('pages', 'POST', {
      parent: { type: 'data_source_id', data_source_id: this.config.notionSource },
      properties: this.properties(ws),
    });
    const latest = this.store.get('workshops', ws.id);
    latest.notion = { pageId: page.id, baseEdited: page.last_edited_time, checkedAt: Date.now() };
    latest.dirty = false;
    latest.revision++;
    this.store.put('workshops', latest.id, latest);
    // The record of the old page does not describe the new one.
    this.store.del('kv', `notion-content:${ws.id}`);
    return latest;
  }
  // Add the members Notion's participants list does not have yet (QR code joiners).
  // One run at a time per workshop, so nobody is added twice.
  pushMembers(ws) {
    const run = (this.pushing.get(ws.id) || Promise.resolve())
      .catch(() => {})
      .then(() => this.addMissingMembers(this.store.get('workshops', ws.id)));
    this.pushing.set(ws.id, run);
    return run;
  }
  async addMissingMembers(ws) {
    const source = await this.sourceFor(ws);
    const rows = await this.list(`data_sources/${source}/query`, 'POST');
    const listed = new Map(
      rows.filter((x) => !x.archived && !x.in_trash).map((p) => [normalizeEmail(title(p.properties.名前)), p]),
    );
    let sent = false;
    for (const [email, member] of Object.entries(ws.members)) {
      const row = listed.get(email);
      if (!row)
        await this.call('pages', 'POST', {
          parent: { type: 'data_source_id', data_source_id: source },
          properties: { 名前: { title: rt(email) }, 選択: { select: { name: member.role } } },
        });
      // A role changed in the app's アクセス者一覧.
      else if (row.properties.選択?.select?.name !== member.role)
        await this.call(`pages/${row.id}`, 'PATCH', {
          properties: { 選択: { select: { name: member.role } } },
        });
      sent ||= !!member.roleLocal;
    }
    if (!sent) return;
    const latest = this.store.get('workshops', ws.id);
    for (const member of Object.values(latest?.members || {})) delete member.roleLocal;
    if (latest) this.store.put('workshops', latest.id, latest);
  }
  async setMember(ws, email, member) {
    const source = await this.sourceFor(ws);
    const old = ws.members[email];
    const properties = {
      名前: { title: rt(email) },
      選択: { select: { name: member.role } },
    };
    await this.call(
      old?.notionPageId ? `pages/${old.notionPageId}` : 'pages',
      old?.notionPageId ? 'PATCH' : 'POST',
      old?.notionPageId
        ? { properties }
        : { parent: { type: 'data_source_id', data_source_id: source }, properties },
    );
    await this.sync();
  }
  async saveResults(ws) {
    requireThat(ws.notion, '先にNotionへ接続してください', 409);
    const output = [];
    for (const team of Object.values(ws.teams)) {
      const marker = `Workshop result: ${ws.id}/${team.id}/r${ws.revision}`;
      const children = await this.list(`blocks/${ws.notion.pageId}/children`);
      const found = children.find(
        (b) =>
          b.type === 'child_page' && b.child_page.title === `${team.name} 成果 r${ws.revision}`,
      );
      if (found) {
        output.push(found.id);
        continue;
      }
      const blocks = [];
      const md = markdown(ws, team);
      for (let i = 0; i < md.length; i += 1800)
        blocks.push({
          object: 'block',
          type: 'paragraph',
          paragraph: { rich_text: rt(md.slice(i, i + 1800)) },
        });
      if (team.image) {
        const upload = await this.call('file_uploads', 'POST', {
          mode: 'single_part',
          filename: `${team.id}.png`,
          content_type: 'image/png',
        });
        const form = new FormData();
        form.append(
          'file',
          new Blob([Buffer.from(team.image.base64, 'base64')], { type: 'image/png' }),
          `${team.id}.png`,
        );
        await this.call(`file_uploads/${upload.id}/send`, 'POST', form);
        blocks.push({
          object: 'block',
          type: 'image',
          image: { type: 'file_upload', file_upload: { id: upload.id } },
        });
      }
      requireThat(blocks.length <= 100, '成果が大きすぎます。Markdownをエクスポートしてください');
      const page = await this.call('pages', 'POST', {
        parent: { type: 'page_id', page_id: ws.notion.pageId },
        properties: { title: { title: rt(`${team.name} 成果 r${ws.revision}`) } },
        children: [
          { object: 'block', type: 'paragraph', paragraph: { rich_text: rt(marker) } },
          ...blocks,
        ],
      });
      output.push(page.id);
    }
    return { pages: output };
  }
}
