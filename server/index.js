import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import QRCode from 'qrcode';
import { mapThumbnail } from './thumbnail.js';
import { Store, id, hash, normalizeEmail, passwordHash, newWorkshop } from './store.js';
import { Auth, rateLimit } from './auth.js';
import { AI } from './ai.js';
import { Notion } from './notion.js';
import { validatePNG } from './png.js';
import { Facilitator } from './facilitator.js';
import { captureMap, recordMapUndo } from './map-history.js';
import { audioType } from './audio.js';
import { Join } from './join.js';
import { ideaById, ideaImageKey, markIdeaDraft, saveIdea } from './ideas.js';
import { pictureLine, pictureMark, pictures, talkImageKey, withoutPictures } from './record.js';
import {
  conversationMark,
  conversationOnly,
  pressEnd,
  refinementPolicy,
  splitConversation,
} from './refine.js';
import { tidyChunks, tidyKind, tidyLimit } from './tidy.js';
import { chatImagePrompt, generationPolicy } from './generation-prompts.js';
import { evaluationResult } from './evaluation.js';
import {
  Fault,
  requireThat,
  text,
  access,
  view,
  mutate,
  createWorkshop,
  updateMeta,
  teamFor,
  markdown,
  expire,
} from './domain.js';

const root = import.meta.url ? resolve(dirname(fileURLToPath(import.meta.url)), '..') : '/bundle';
export function configuration(env = process.env) {
  const config = {
    host: env.HOST || '127.0.0.1',
    port: Number(env.PORT || 4317),
    origin: env.APP_ORIGIN || 'http://localhost:4317',
    // The short address of the guest login page ('/j'), shown on the join screen unless the
    // admin saves another one. https://x.gd/4IAs1 leads to this app's own '/j'.
    joinUrl:
      env.JOIN_SHORT_URL ??
      (/^https:\/\/workshop-idea-deck\.spiral-up\.workers\.dev\/?$/i.test(
        String(env.APP_ORIGIN || '').trim(),
      )
        ? 'https://x.gd/4IAs1'
        : ''),
    rpId: env.RP_ID || 'localhost',
    secure: env.SECURE_COOKIE === 'true',
    dataDir: resolve(env.DATA_DIR || join(root, 'data')),
    demo: false,
    adminEmail: normalizeEmail(env.BOOTSTRAP_ADMIN_EMAIL),
    adminPassword: env.BOOTSTRAP_ADMIN_PASSWORD,
    smtp: {
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT || 587),
      secure: env.SMTP_SECURE === 'true',
      user: env.SMTP_USER,
      password: env.SMTP_PASSWORD,
      from: env.SMTP_FROM,
    },
    notionToken: env.NOTION_TOKEN,
    notionSource: env.NOTION_WORKSHOPS_SOURCE,
    pollSeconds: Math.max(15, Number(env.NOTION_POLL_SECONDS || 30)),
    providers: JSON.parse(env.AI_APPROVED_PROVIDERS || '[]'),
  };
  const origin = new URL(config.origin);
  requireThat(['http:', 'https:'].includes(origin.protocol), 'APP_ORIGINの形式が不正です');
  requireThat(origin.origin === config.origin, 'APP_ORIGINは末尾スラッシュなしのオリジンです');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
    requireThat(
      origin.protocol === 'https:' && config.secure,
      '外部公開にはHTTPSとSECURE_COOKIE=trueが必要です',
    );
  return config;
}
export function createApp(config = configuration(), overrides = {}) {
  if (!overrides.store) mkdirSync(config.dataDir, { recursive: true });
  const store = overrides.store || new Store(join(config.dataDir, 'workshop.sqlite'));
  const auth = new Auth(store, config, overrides.sendOtp),
    ai = new AI(store, config, overrides.aiTransport),
    notion = new Notion(store, config, overrides.notionTransport);
  const facilitator = new Facilitator(store, config, ai);
  // v0.39: the one グラレコ a team had becomes a picture in its ① record, where every
  // グラレコ made from now on is kept.
  for (const w of store.all('workshops')) {
    let moved = false;
    for (const team of Object.values(w.teams || {})) {
      if (!team.graphic) continue;
      const old = store.get('kv', `graphic:${w.id}:${team.id}`);
      if (old?.base64) {
        const pictureId = String(team.graphic.key || hash(old.base64)).slice(0, 32);
        store.put('kv', talkImageKey(w.id, team.id, pictureId), {
          mime: 'image/png',
          base64: old.base64,
          w: old.width || 0,
          h: old.height || 0,
        });
        team.discussion.transcript = [team.discussion.transcript, pictureMark('グラレコ', pictureId)]
          .filter(Boolean)
          .join('\n');
        store.del('kv', `graphic:${w.id}:${team.id}`);
      }
      delete team.graphic;
      moved = true;
    }
    if (moved) {
      w.revision++;
      store.put('workshops', w.id, w);
    }
  }
  const joining = new Join(store, auth, config, notion);
  if (config.adminEmail && !store.get('users', config.adminEmail))
    store.put('users', config.adminEmail, {
      id: id(),
      email: config.adminEmail,
      admin: true,
      passkeys: [],
      ...(config.adminPassword ? { password: passwordHash(config.adminPassword) } : {}),
    });
  // AI settings are written into every Notion history entry (設定情報) and
  // read back from the newest entry when they were edited in Notion.
  // Global settings changed: refresh 「設定情報（アプリの最新設定）」 on every Notion-linked workshop.
  const settingsChanged = () => {
    for (const w of store.all('workshops')) if (w.notion && !w.deleted) notion.content.scheduleSettings(w);
  };
  notion.settingsProvider = () => {
    const s = ai.settings();
    return [
      {
        key: 'ai:pressReleasePrompt',
        label: '模擬プレスリリース作成用プロンプト',
        value: s.pressReleasePrompt,
      },
      { key: 'ai:imagePrompt', label: 'ペーパープロト作成用プロンプト', value: s.imagePrompt },
      { key: 'ai:graphicPrompt', label: '会議グラレコ作成用プロンプト', value: s.graphicPrompt },
      { key: 'ai:model', label: 'AIモデル（空欄＝Genspark既定）', value: s.model },
      { key: 'ai:chatModel', label: 'AIチャットのモデル（空欄＝軽いモデルを自動選択）', value: s.chatModel || '' },
      { key: 'ai:imageModel', label: '画像モデル（ペーパープロト・グラレコ）', value: s.imageModel },
      { key: 'ai:imageQuality', label: '画像画質（standard=1K・高速 / high=2K・flare）', value: s.imageQuality || 'standard' },
      {
        key: 'ai:facilitator',
        label: 'AIファシリテータの動作（md）',
        value: facilitator.document(),
      },
    ];
  };
  notion.settingsConsumer = (rows) => {
    const value = (key) => rows.find((r) => r.key === key)?.value;
    const current = ai.settings();
    const next = {
      ...current,
      ...(value('ai:pressReleasePrompt') !== undefined
        ? { pressReleasePrompt: value('ai:pressReleasePrompt') }
        : {}),
      ...(value('ai:imagePrompt') !== undefined ? { imagePrompt: value('ai:imagePrompt') } : {}),
      ...(value('ai:model') !== undefined ? { model: value('ai:model') } : {}),
      ...(value('ai:chatModel') !== undefined ? { chatModel: value('ai:chatModel') } : {}),
      ...(value('ai:imageQuality') !== undefined ? { imageQuality: value('ai:imageQuality') } : {}),
    };
    try {
      if (JSON.stringify(next) !== JSON.stringify(current)) ai.save(next);
      const md = value('ai:facilitator');
      if (md && md !== facilitator.document())
        facilitator.save({ version: facilitator.settings().version, markdown: md }, 'notion');
    } catch (e) {
      console.error('Notion settings ignored:', e.message);
    }
  };
  let remoteWrite = false;
  const available = () =>
    requireThat(
      !notion.running && !notion.authorityRunning && !remoteWrite && !notion.content.active.size,
      'Notionと同期しています。少し待って再操作してください',
      409,
    );
  // ① voice log: new words join the team's record. When the record is full, its older part
  // is replaced by a compact AI summary (or dropped if the AI fails), so recording never stops.
  const TRANSCRIPT_MAX = 100000,
    TRANSCRIPT_KEEP = 60000;
  const tailText = (v) => [...String(v).trim()].slice(-TRANSCRIPT_MAX).join('');
  const compacting = new Set();
  const grownTranscript = async (current, words, email) => {
    const all = [...`${current}\n${words}`.trim()];
    if (all.length <= TRANSCRIPT_MAX) return all.join('');
    let summary = '';
    try {
      const r = await ai.run(
        'summarize',
        { mode: 'compact', transcript: all.slice(0, all.length - TRANSCRIPT_KEEP).join('') },
        email,
      );
      summary = [...String(r?.text || '').trim()].slice(0, 6000).join('');
    } catch {}
    // Pictures in the part that is summarised stay in the record.
    const kept = all
      .slice(0, all.length - TRANSCRIPT_KEEP)
      .join('')
      .split('\n')
      .filter((line) => pictureLine.test(line.trim()));
    return (
      (summary ? `【ここまでの議論の要約】\n${summary}\n\n` : '') +
      (kept.length ? kept.join('\n') + '\n' : '') +
      (summary ? '【続きの記録】\n' : '') +
      all.slice(-TRANSCRIPT_KEEP).join('')
    );
  };
  // Put a block (a picture's line, a generated press release) at the end of a team's record.
  const addToRecord = (team, block) => {
    team.discussion.transcript = tailText(`${team.discussion.transcript || ''}\n${block}`);
  };
  const deckLabel = (team) => {
    const ideas = team.ideas || [],
      at = ideas.findIndex((i) => i.id === team.activeIdeaId);
    return (
      (at >= 0 ? (team.deckName ?? ideas[at].name) : team.deckName) ||
      `デッキ＃${at >= 0 ? at + 1 : ideas.length + 1}`
    );
  };
  // Keep a picture for the ① record and return its id.
  const keepPicture = (ws, team, kind, picture) => {
    const pictureId = hash(`${picture.base64.length}:${picture.base64.slice(0, 4000)}:${id()}`).slice(0, 32);
    store.put('kv', talkImageKey(ws.id, team.id, pictureId), picture);
    addToRecord(team, pictureMark(kind, pictureId));
    return { id: pictureId, kind };
  };
  // Add words to a team's voice log. Several members record at once, and making the summary
  // of a full log takes a while: words added meanwhile are kept, and only one summary is made.
  const appendTranscript = async (wsId, user, teamId, words) => {
    const key = `${wsId}:${teamId}`;
    const read = () => {
      const ws = store.get('workshops', wsId);
      access(store, ws, user, true);
      return { ws, team: teamFor(ws, user, teamId) };
    };
    let { ws, team } = read();
    const before = team.discussion.transcript;
    if (compacting.has(key))
      team.discussion.transcript = `${before}\n${words}`.trim();
    else {
      compacting.add(key);
      let next;
      try {
        next = await grownTranscript(before, words, user.email);
      } finally {
        compacting.delete(key);
      }
      ({ ws, team } = read());
      const now = team.discussion.transcript;
      team.discussion.transcript =
        now === before
          ? next
          : tailText(now.startsWith(before) ? next + now.slice(before.length) : `${now}\n${words}`);
    }
    return { ws, team };
  };
  // Making a picture or a text costs credits: one at a time per team and kind.
  const generating = new Set();
  const generationNames = {
    image: 'ペーパープロト',
    graphic: 'グラレコ',
    chat: 'AIチャットの画像',
    summarize: 'たたき台',
    evaluate: 'アイデアの評価',
    pressRelease: '模擬プレス',
    tidy: '会話の整理',
  };
  // The QR code as an SVG picture, drawn from the code's own squares. (The library's PNG
  // output needs Node's zlib streams, which a Cloudflare Worker does not have.)
  const qrSvgDataUrl = (value) => {
    const { size, data } = QRCode.create(value, { errorCorrectionLevel: 'M' }).modules,
      margin = 3;
    let path = '';
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++)
        if (data[y * size + x]) path += `M${x + margin} ${y + margin}h1v1h-1z`;
    const side = size + margin * 2;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges"><rect width="${side}" height="${side}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
    return 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  };
  const remote = async (fn) => {
    available();
    remoteWrite = true;
    try {
      return await fn();
    } finally {
      remoteWrite = false;
    }
  };
  const userFor = (req) => {
    const user = auth.user(req);
    // A guest session never has admin rights, whatever the address.
    if (user.scope) {
      user.admin = false;
      return user;
    }
    user.admin =
      !!user.admin ||
      store
        .all('workshops')
        .some(
          (w) =>
            !w.deleted &&
            w.members[user.email]?.role === '管理者',
        );
    return user;
  };
  const json = (res, value, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  };
  const createSSE = (res) => {
    let active = false;
    const send = (event, data) => {
      if (!active) {
        active = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
      }
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    return {
      active: () => active,
      delta: (chunk) => chunk && send('delta', { delta: chunk }),
      done: (payload) => {
        send('done', payload);
        res.end();
      },
      error: (message) => {
        send('error', { error: message });
        res.end();
      },
    };
  };
  const read = async (req) => {
    let n = 0,
      parts = [];
    for await (const b of req) {
      n += b.length;
      requireThat(n < 12 * 1024 * 1024, '入力が大きすぎます', 413);
      parts.push(b);
    }
    try {
      return JSON.parse(Buffer.concat(parts).toString() || '{}');
    } catch {
      throw new Fault(400, 'JSON形式が不正です');
    }
  };
  // Pictures are asked for by a key of their content, so the browser may keep them: without
  // this every vote made every participant download every picture again.
  const sendPicture = (res, url, type, base64) => {
    res.setHeader('Content-Type', type);
    if (url.searchParams.get('v'))
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    res.end(Buffer.from(base64, 'base64'));
  };
  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    let sse = null;
    try {
      const url = new URL(req.url, config.origin),
        path = url.pathname;
      if (!path.startsWith('/api/')) {
        requireThat(req.method === 'GET', '未対応のメソッドです', 405);
        const assets = {
          '/': 'public/index.html',
          '/j': 'public/index.html',
          '/app.js': 'public/app.js',
          '/build-info.js': 'public/build-info.js',
          '/style.css': 'public/style.css',
          '/WorkShop_Top.png': 'public/WorkShop_Top.png',
          '/webauthn.js': 'node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js',
          '/fonts/BIZUDPGothic-Regular.ttf': 'public/fonts/BIZUDPGothic-Regular.ttf',
          '/fonts/BIZUDPGothic-Bold.ttf': 'public/fonts/BIZUDPGothic-Bold.ttf',
        };
        const file =
          assets[path] ||
          (/^\/characters\/(kashi|leafy)-(idle|thinking|speaking|insight)\.png$/.test(path)
            ? 'public' + path
            : undefined);
        requireThat(file && existsSync(join(root, file)), 'ファイルがありません', 404);
        res.setHeader(
          'Content-Type',
          file.endsWith('.ttf')
            ? 'font/ttf'
            : file.endsWith('.html')
              ? 'text/html; charset=utf-8'
              : file.endsWith('.css')
                ? 'text/css; charset=utf-8'
                : file.endsWith('.png')
                  ? 'image/png'
                  : 'text/javascript; charset=utf-8',
        );
        res.end(readFileSync(join(root, file)));
        return;
      }
      requireThat(
        !req.headers.origin || req.headers.origin === config.origin,
        'オリジンが一致しません',
        403,
      );
      const write = req.method !== 'GET';
      const body = write ? await read(req) : {};
      const ip =
        (config.clientIpHeader && req.headers[config.clientIpHeader]) ||
        req.socket.remoteAddress ||
        'unknown';
      if (path === '/api/health') {
        json(res, {
          ok: true,
          name: 'アイディアワークショップ支援ツール',
          demo: config.demo,
          auth: { emailOtpReady: auth.emailOtpReady() },
        });
        return;
      }
      if (path === '/api/auth/start' && req.method === 'POST') {
        // A whole room logs in from one network address.
        rateLimit(store, `login-start:${ip}`, 300, 600000);
        json(res, await auth.start(body, ip, req, res));
        return;
      }
      if (path === '/api/join/start' && req.method === 'POST') {
        json(res, await joining.start(body, ip));
        return;
      }
      if (path === '/api/join/verify' && req.method === 'POST') {
        rateLimit(store, `join-verify:${ip}`, 600, 600000);
        json(res, await joining.verify(body, res, remote));
        return;
      }
      if (path === '/api/join/status' && req.method === 'GET') {
        json(res, joining.status(req, res));
        return;
      }
      if (path === '/api/auth/verify' && req.method === 'POST') {
        rateLimit(store, `verify:${ip}`, 600, 600000);
        json(res, auth.verify(body, res));
        return;
      }
      if (path === '/api/auth/passkey/options' && req.method === 'POST') {
        json(res, await auth.options('login', null, body, ip));
        return;
      }
      if (path === '/api/auth/passkey/verify' && req.method === 'POST') {
        json(res, await auth.passkey('login', null, body, res));
        return;
      }
      if (path === '/api/demo' && req.method === 'POST') {
        requireThat(
          config.demo && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip),
          'この機能は利用できません',
          404,
        );
        requireThat(
          [
            'admin@example.test',
            'editor@example.test',
            'viewer@example.test',
            'other@example.test',
          ].includes(body.email),
          '体験ユーザーがありません',
        );
        json(res, auth.session(body.email, res));
        return;
      }
      const user = userFor(req);
      if (write)
        requireThat(
          req.headers['x-csrf-token'] === user.session.csrf,
          'セッションを再読込してください',
          403,
        );
      // A guest session is for one workshop. A passkey or password would turn it into a
      // lasting login to everything this address can open.
      requireThat(
        !user.scope || (path !== '/api/password' && !path.startsWith('/api/auth/register/')),
        'ゲストはパスキーやパスワードを登録できません',
        403,
      );
      if (path === '/api/me') {
        let credit;
        if (user.admin && ai.gskKey()) {
          const forceRefresh = url.searchParams.get('refresh') === '1';
          if (forceRefresh || (!ai.creditStatus().accountEmail && ai.credit.at === 0))
            await ai.refreshCredit(forceRefresh);
          else void ai.refreshCredit();
          credit = ai.creditStatus();
        }
        json(res, {
          email: user.email,
          admin: user.admin,
          // A guest: the workshop this session is for.
          scope: user.scope,
          // The guest login page, and the short address for it that the admin registered.
          join: {
            page: `${config.origin}/j`,
            url: store.get('kv', 'join-url')?.url || '',
            standard: config.joinUrl || '',
          },
          csrf: user.session.csrf,
          demo: config.demo,
          auth: { emailOtpReady: auth.emailOtpReady() },
          ai: ai.publicSettings(),
          facilitator: facilitator.settings(),
          notion: user.admin ? notion.status() : notion.connectionState(),
          // Admins see the remaining Genspark credits; refreshed at most every 5 minutes.
          credit,
        });
        return;
      }
      if (path === '/api/join-url' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        const value = String(body.url ?? '').trim();
        requireThat(
          !value || (/^https:\/\/[^\s<>"']{3,200}$/.test(value) && URL.canParse(value)),
          '短縮URLは https:// で始まるアドレスを入力してください',
        );
        store.put('kv', 'join-url', { url: value });
        json(res, { url: value });
        return;
      }
      if (path === '/api/logout' && req.method === 'POST') {
        store.db.prepare('DELETE FROM sessions WHERE token=?').run(user.session.token);
        res.setHeader('Set-Cookie', 'wid_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
        json(res, { ok: true });
        return;
      }
      if (path === '/api/password' && req.method === 'POST') {
        rateLimit(store, `password:${user.email}`, 10, 600000);
        json(res, auth.setPassword(user, body));
        return;
      }
      if (path === '/api/auth/register/options' && req.method === 'POST') {
        json(res, await auth.options('register', user, body, ip));
        return;
      }
      if (path === '/api/auth/register/verify' && req.method === 'POST') {
        json(res, await auth.passkey('register', user, body, res));
        return;
      }
      if (path === '/api/ai/settings' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        const saved = ai.save(body);
        settingsChanged();
        json(res, saved);
        return;
      }
      if (path === '/api/ai/diagnose' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        rateLimit(store, `ai-diagnose:${user.email}`, 10, 600000);
        json(res, await ai.diagnose());
        return;
      }
      if (path === '/api/ai/image-models' && req.method === 'GET') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        json(res, await ai.imageModels());
        return;
      }
      if (path === '/api/ai/models' && req.method === 'GET') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        json(res, await ai.textModels());
        return;
      }
      if (path === '/api/ai/connect' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        rateLimit(store, `ai-connect:${user.email}`, 5, 600000);
        json(res, await ai.connect(body.apiKey));
        return;
      }
      if (path === '/api/ai/login/start' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        rateLimit(store, `ai-login:${user.email}`, 5, 600000);
        json(res, await ai.beginLogin(user.email));
        return;
      }
      if (path === '/api/ai/login/poll' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        requireThat(
          typeof body.requestId === 'string' && body.requestId.length <= 100,
          '認証IDが不正です',
        );
        json(res, await ai.finishLogin(body.requestId, user.email));
        return;
      }
      if (path === '/api/facilitator') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        const result = req.method === 'POST' ? facilitator.save(body, user.email) : facilitator.settings(true);
        if (req.method === 'POST') settingsChanged();
        json(res, result);
        return;
      }
      if (path === '/api/facilitator/export' && req.method === 'GET') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="ai-facilitator.md"');
        res.end(facilitator.document());
        return;
      }
      if (path === '/api/notion/sync' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        available();
        json(res, await notion.sync());
        return;
      }
      if (path === '/api/workshops') {
        if (req.method === 'POST') {
          requireThat(user.admin, '管理者のみ操作できます', 403);
          const creationKey =
            body.requestId && `workshop-create:${hash(user.email)}:${body.requestId}`;
          if (body.requestId)
            requireThat(
              typeof body.requestId === 'string' && /^[a-z0-9-]{1,100}$/i.test(body.requestId),
              '作成操作IDが不正です',
            );
          const saved = creationKey && store.get('kv', creationKey);
          if (saved) {
            json(res, view(store.get('workshops', saved.workshopId), user), 201);
            return;
          }
          // v0.27: made in the app at once. (It used to need Notion's template, and failed
          // with it.) The Notion page is created by the first 「Notionへエクスポート」.
          const created = createWorkshop(store, user, body);
          if (creationKey) store.put('kv', creationKey, { workshopId: created.id });
          json(res, view(created, user), 201);
          return;
        }
        requireThat(req.method === 'GET', '未対応のメソッドです', 405);
        const workshops = [];
        for (const ws of store.all('workshops')) {
          if (user.scope && user.scope !== ws.id) continue;
          try {
            access(store, ws, user);
            if (!ws.deleted || user.admin)
              workshops.push({
                id: ws.id,
                name: ws.name,
                status: ws.status,
                endDate: ws.endDate,
                role: user.admin ? '管理者' : ws.members[user.email]?.role,
                deleted: !!ws.deleted,
                archived: !!ws.archived,
              });
          } catch (e) {
            if (![403, 503].includes(e.status)) throw e;
          }
        }
        json(res, workshops);
        return;
      }
      const match = /^\/api\/workshops\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      requireThat(match, 'APIがありません', 404);
      const [, wsId, route] = match;
      // A guest's session opens the one workshop it joined.
      requireThat(!user.scope || user.scope === wsId, 'このワークショップには参加していません', 403);
      let ws = store.get('workshops', wsId);
      access(store, ws, user);
      if (!route && req.method === 'GET' && url.searchParams.has('since')) {
        access(store, ws, user);
        if (String(ws.revision) === url.searchParams.get('since')) {
          json(res, { unchanged: true, revision: ws.revision, documentSync: ws.documentSync || null });
          return;
        }
      }
      if (!route && req.method === 'GET') {
        json(res, view(ws, user));
        return;
      }
      const parseImageUpload = (data) => {
        requireThat(
          typeof data === 'string' && data.length > 20 && data.length < 4 * 1024 * 1024,
          '画像が大きすぎます。小さくしてから貼り付けてください',
          413,
        );
        const head = Buffer.from(data.slice(0, 24), 'base64').toString('latin1');
        const mime = head.startsWith('\x89PNG')
          ? 'image/png'
          : head.startsWith('\xff\xd8')
            ? 'image/jpeg'
            : head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'
              ? 'image/webp'
              : null;
        requireThat(mime, 'PNG・JPEG・WebPの画像を貼り付けてください');
        return mime;
      };
      const describeCachedImage = async (cacheKey, picture) => {
        const cached = store.get('kv', cacheKey)?.text;
        if (cached) return cached;
        if (ai.settings().provider !== 'genspark-gsk' || !ai.gskKey()) return '';
        try {
          const note = await ai.genspark.describeImage(ai.gskKey(), picture);
          store.put('kv', cacheKey, { text: note });
          return note;
        } catch (e) {
          throw new Fault(
            502,
            /scope/i.test(e?.message)
              ? '画像の内容を読み取れませんでした（Gensparkのキーに understand_images の権限を追加してください）'
              : e?.message || '画像の内容を読み取れませんでした',
          );
        }
      };
      if (route === 'advice' && req.method === 'POST') {
        rateLimit(store, `facilitation:${user.email}`, 40, 600000, { memory: true });
        let adviceBody = body;
        if (body.images !== undefined || body.quotes !== undefined) {
          access(store, ws, user, true);
          const team = teamFor(ws, user, body.teamId);
          const rawImages = body.images === undefined ? [] : body.images;
          const rawQuotes = body.quotes === undefined ? [] : body.quotes;
          requireThat(Array.isArray(rawImages) && rawImages.length <= 3, '画像は3枚まで添付できます');
          requireThat(Array.isArray(rawQuotes) && rawQuotes.length <= 6, '引用は6件までです');
          const attachedImages = await Promise.all(
            rawImages.map(async (item) => {
              const b64 = item?.image ?? item?.base64;
              const mime = parseImageUpload(b64);
              const note = await describeCachedImage(`chat-image-note:${hash(b64)}`, {
                mime,
                base64: b64,
              });
              return note || '（添付画像）';
            }),
          );
          const quotedMaterials = await Promise.all(
            rawQuotes.map(async (q) => {
              requireThat(q && ['text', 'image'].includes(q.kind), '引用の形式が不正です');
              if (q.kind === 'text') {
                const snippet = text(q.text, 2000);
                requireThat(snippet, '引用する文章が空です');
                return { kind: 'text', text: snippet };
              }
              const pictureId = String(q.id || '');
              requireThat(/^[a-f0-9]{8,64}$/.test(pictureId), '引用する画像が見つかりません', 404);
              const pic =
                store.get('kv', talkImageKey(ws.id, team.id, pictureId)) ||
                store.get('kv', ideaImageKey(ws.id, pictureId));
              requireThat(pic?.base64, '引用する画像が見つかりません', 404);
              const note = await describeCachedImage(
                `talk-image-note:${ws.id}:${team.id}:${pictureId}`,
                pic,
              );
              return {
                kind: 'image',
                label: text(q.pictureKind || '画像', 40),
                description: note || '（ワイガヤの画像）',
              };
            }),
          );
          adviceBody = { ...body, attachedImages, quotedMaterials };
        }
        if (body.stream === true) sse = createSSE(res);
        const adviceResult = await facilitator.advise(
          ws,
          user,
          adviceBody,
          undefined,
          sse ? (chunk) => sse.delta(chunk) : undefined,
        );
        if (sse?.active()) sse.done(adviceResult);
        else json(res, adviceResult);
        return;
      }
      if (route === 'join-requests' && req.method === 'GET') {
        json(res, joining.pending(ws, user));
        return;
      }
      if (route === 'join-approve' && req.method === 'POST') {
        available();
        json(res, await remote(() => joining.decide(ws, user, body)));
        return;
      }
      if (route === 'qr-data' && req.method === 'GET') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        json(res, {
          // The short address the admin registered, else the guest login page itself.
          url: store.get('kv', 'join-url')?.url || config.joinUrl || `${config.origin}/j`,
          code: joining.code(ws),
          dataUrl: qrSvgDataUrl(`${config.origin}/j?c=${joining.code(ws)}`),
        });
        return;
      }
      // The picture on the workshop list: a generated image if there is one, else the map.
      if (route === 'thumb' && req.method === 'GET') {
        let png = null;
        for (const t of Object.values(ws.teams)) {
          const idea = [...(t.ideas || [])].reverse().find((i) => i.image);
          png =
            t.image?.base64 ||
            (idea && store.get('kv', ideaImageKey(ws.id, idea.image.key))?.base64) ||
            null;
          if (png) break;
        }
        const svg = png ? null : mapThumbnail(ws);
        requireThat(png || svg, 'サムネイルがありません', 404);
        res.setHeader('Content-Type', png ? 'image/png' : 'image/svg+xml; charset=utf-8');
        res.end(png ? Buffer.from(png, 'base64') : svg);
        return;
      }
      if (route === 'idea-image' && req.method === 'GET') {
        const found = ideaById(ws, url.searchParams.get('idea')),
          image = found?.idea.image && store.get('kv', ideaImageKey(ws.id, found.idea.image.key));
        requireThat(image, '画像がありません', 404);
        sendPicture(res, url, 'image/png', image.base64);
        return;
      }
      if (route === 'idea-restore' && req.method === 'POST') {
        access(store, ws, user, true);
        teamFor(ws, user, body.teamId);
        let source = 'saved-pending';
        if (ws.notion && !ws.documentSync?.pending && !notion.content.active.has(ws.id)) {
          await notion.content.pull(ws, undefined, true);
          ws = store.get('workshops', ws.id);
          source = 'notion';
          requireThat(
            !ws.documentSync?.error,
            ws.documentSync?.error || 'Notionの記録を読み込めません',
            409,
          );
        }
        const restored = mutate(store, user, ws.id, {
          action: 'restoreIdea',
          payload: { teamId: body.teamId, ideaId: body.ideaId },
          revision: ws.revision,
          requestId: body.requestId,
        });
        json(res, { ...view(restored, user), restoreSource: source });
        return;
      }
      if (route === 'advice-feedback' && req.method === 'POST') {
        json(res, facilitator.feedback(ws, user, body));
        return;
      }
      if (route === 'action' && req.method === 'POST') {
        if (body.action === 'addTeam') available();
        json(res, view(await notion.content.change(user, wsId, body), user));
        return;
      }
      if (route === 'content-activity' && req.method === 'POST') {
        json(res, notion.content.activity(user, wsId, body.teamId));
        return;
      }
      if (route === 'content-sync' && req.method === 'POST') {
        access(store, ws, user, true);
        if (body.reload) {
          available();
          requireThat(user.admin, '管理者のみ操作できます', 403);
          store.put('kv', `notion-pending-backup:${ws.id}:${Date.now()}`, structuredClone(ws));
          const reloaded = await remote(() =>
            notion.content.pull(ws, undefined, true, { discardPending: true }),
          );
          requireThat(
            reloaded && !ws.documentSync?.error,
            ws.documentSync?.error ||
              '再読込み中に編集がありました。編集は保存されています。内容を確認して再操作してください',
            409,
          );
        } else notion.content.requestRetry(wsId);
        json(res, view(store.get('workshops', ws.id), user));
        return;
      }
      // 「Notionへエクスポート」: the only time the record is written to Notion.
      if (route === 'export' && req.method === 'POST') {
        access(store, ws, user, true);
        requireThat(notion.enabled(), 'Notionに接続していません。管理者がNotionの接続を設定すると書き出せます', 409);
        rateLimit(store, `notion-export:${user.email}`, 20, 600000);
        ws = await notion.ensurePage(ws);
        // People who joined by QR code are added to the participants list in Notion.
        void notion.pushMembers(ws).catch((e) => console.error('Notion members:', e.message));
        json(res, view(notion.content.exportNow(ws), user));
        return;
      }
      // A team's current picture (the answers carry only its key).
      if (route === 'team-image' && req.method === 'GET') {
        const image = ws.teams[url.searchParams.get('team')]?.image;
        requireThat(image?.base64, '画像がありません', 404);
        sendPicture(res, url, 'image/png', image.base64);
        return;
      }
      if (route === 'node-image' && req.method === 'GET') {
        const image = store.get(
          'kv',
          `node-image:${ws.id}:${url.searchParams.get('team')}:${url.searchParams.get('node')}`,
        );
        requireThat(image?.base64, '画像がありません', 404);
        sendPicture(res, url, image.mime, image.base64);
        return;
      }
      if (route === 'node-image' && req.method === 'POST') {
        access(store, ws, user, true);
        const team = teamFor(ws, user, body.teamId),
          mapBefore = captureMap(ws, team);
        let node = team.nodes.find((n) => n.id === body.nodeId);
        // With parentId the picture becomes a new topic under that parent ('theme' = centre).
        const fresh = body.parentId !== undefined && !body.remove;
        if (fresh) {
          requireThat(
            body.parentId === 'theme' || team.nodes.some((n) => n.id === body.parentId),
            '貼り付け先のトピックがありません',
            404,
          );
          requireThat(team.nodes.length < 500, '項目は500件以内です');
          node = { id: id(), text: '（画像）', parent: body.parentId, group: 0 };
        }
        requireThat(node, '画像を付けるトピックを選んでください', 404);
        const key = `node-image:${ws.id}:${team.id}:${node.id}`;
        if (body.remove) {
          store.del('kv', key);
          delete node.image;
        } else {
          rateLimit(store, `node-image:${user.email}`, 60, 600000);
          requireThat(
            typeof body.image === 'string' && body.image.length > 20 && body.image.length < 4 * 1024 * 1024,
            '画像が大きすぎます。小さくしてから貼り付けてください',
            413,
          );
          const head = Buffer.from(body.image.slice(0, 24), 'base64').toString('latin1');
          const mime = head.startsWith('\x89PNG')
            ? 'image/png'
            : head.startsWith('\xff\xd8')
              ? 'image/jpeg'
              : head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP'
                ? 'image/webp'
                : null;
          requireThat(mime, 'PNG・JPEG・WebPの画像を貼り付けてください');
          const size = (v) => (Number.isInteger(v) && v > 0 && v <= 20000 ? v : 0);
          store.put('kv', key, { mime, base64: body.image });
          node.image = { key: hash(body.image).slice(0, 16), w: size(body.width), h: size(body.height) };
          if (fresh) {
            team.nodes.push(node);
            // Ctrl+Z takes the pasted picture away again.
            recordMapUndo(store, ws, team, user, mapBefore);
          }
        }
        ws.revision++;
        store.put('workshops', ws.id, ws);
        json(res, view(ws, user));
        return;
      }
      // A picture in the ① record: pasted, a グラレコ, made in the AI chat, or a paper
      // prototype (which is stored with its deck).
      if (route === 'talk-image' && req.method === 'GET') {
        const pictureId = String(url.searchParams.get('image') || '');
        requireThat(/^[a-f0-9]{8,64}$/.test(pictureId), '画像がありません', 404);
        const image =
          store.get('kv', talkImageKey(ws.id, url.searchParams.get('team'), pictureId)) ||
          store.get('kv', ideaImageKey(ws.id, pictureId));
        // 「会話の整理」 is kept like a picture of the record, as words.
        if (typeof image?.text === 'string') return json(res, { text: image.text });
        requireThat(image?.base64, '画像がありません', 404);
        sendPicture(res, url, image.mime || 'image/png', image.base64);
        return;
      }
      if (route === 'talk-image' && req.method === 'POST') {
        access(store, ws, user, true);
        const team = teamFor(ws, user, body.teamId);
        rateLimit(store, `talk-image:${user.email}`, 60, 600000);
        const mime = parseImageUpload(body.image);
        const size = (v) => (Number.isInteger(v) && v > 0 && v <= 20000 ? v : 0);
        const added = keepPicture(ws, team, '画像', {
          mime,
          base64: body.image,
          w: size(body.width),
          h: size(body.height),
        });
        ws.revision++;
        store.put('workshops', ws.id, ws);
        json(res, { ...view(ws, user), addedPicture: added });
        return;
      }
      if (route === 'shelf' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        requireThat(['active', 'archived', 'deleted', 'purge'].includes(body.state), '操作が不正です');
        if (body.state === 'purge') {
          requireThat(ws.deleted, '完全に削除できるのは、削除済みのワークショップだけです', 409);
          store.purgeWorkshop(ws.id);
          store.audit('workshop-purge', { wsId: ws.id, actor: hash(user.email) });
          json(res, { ok: true });
          return;
        }
        ws.deleted = body.state === 'deleted';
        ws.archived = body.state === 'archived';
        // Back in use: a workshop that was discarded (or expired) can be worked on again.
        if (body.state === 'active' && !['進行中', '完了（変更不可）'].includes(ws.status)) {
          ws.status = '進行中';
          if (ws.endDate && new Date(`${ws.endDate}T23:59:59+09:00`).getTime() < Date.now())
            ws.endDate = null;
        }
        ws.revision++;
        store.put('workshops', ws.id, ws);
        store.audit('workshop-shelf', { wsId: ws.id, state: body.state, actor: hash(user.email) });
        json(res, { ok: true, deleted: ws.deleted, archived: ws.archived, status: ws.status });
        return;
      }
      if (route === 'meta' && req.method === 'POST') {
        available();
        json(res, view(updateMeta(store, user, wsId, body), user));
        return;
      }
      if (route === 'members' && req.method === 'POST') {
        available();
        requireThat(user.admin, '管理者のみ操作できます', 403);
        requireThat(!ws.deleted, '削除済みです');
        const email = normalizeEmail(body.email);
        requireThat(
          email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),
          'メールアドレスを確認してください',
        );
        requireThat(['管理者', '編集者', '閲覧者'].includes(body.role), '権限が不正です');
        requireThat(!body.teamId || ws.teams[body.teamId], 'チームがありません');
        if (body.password) {
          requireThat(!ws.notion, 'Notion参加者のパスワードは別途管理します');
          requireThat(
            typeof body.password === 'string' &&
              body.password.length >= 12 &&
              body.password.length <= 200,
            'パスワードは12〜200文字です',
          );
        }
        // v0.39 アクセス者一覧: the role is changed in the app at once; Notion's list gets it
        // at the next export.
        const current = ws.members[email];
        requireThat(email !== user.email || body.role === current?.role, '自分の権限は変更できません');
        requireThat(
          current?.role !== '管理者' ||
            body.role === '管理者' ||
            Object.entries(ws.members).some(([e, m]) => e !== email && m.role === '管理者'),
          '管理者は1人以上必要です',
        );
        ws.members[email] = {
          ...current,
          role: body.role,
          teamId: body.teamId || current?.teamId || null,
          ...(ws.notion ? (current?.notionPageId ? { roleLocal: true } : { local: true }) : {}),
        };
        ws.revision++;
        store.put('workshops', ws.id, ws);
        const account = store.get('users', email) || {
          id: id(),
          email,
          admin: false,
          passkeys: [],
        };
        if (body.password) account.password = passwordHash(body.password);
        store.put('users', email, account);
        json(res, view(store.get('workshops', wsId), user));
        return;
      }
      if (route === 'qr' && req.method === 'GET') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        res.setHeader('Content-Type', 'image/png');
        res.end(await QRCode.toBuffer(`${config.origin}/?join=${encodeURIComponent(ws.id)}`));
        return;
      }
      if (route === 'publish' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        requireThat(!ws.notion, '接続済みです');
        json(res, view(await remote(() => notion.publishNew(ws)), user));
        return;
      }
      if (route === 'resolve' && req.method === 'POST') {
        requireThat(user.admin, '管理者のみ操作できます', 403);
        json(res, await remote(() => notion.resolve(wsId, body.choice)));
        return;
      }
      if (route === 'results' && req.method === 'POST') {
        requireThat(
          user.admin && ws.status === '完了（変更不可）',
          '完了後に管理者が保存できます',
          403,
        );
        json(res, await remote(() => notion.saveResults(ws)));
        return;
      }
      if (route === 'export' && req.method === 'GET') {
        requireThat(
          user.admin && ws.status === '完了（変更不可）',
          '完了後に管理者がエクスポートできます',
          403,
        );
        const team = teamFor(ws, user, url.searchParams.get('team'), false);
        const image = url.searchParams.get('format') === 'png';
        if (image) requireThat(team.image, '画像がありません', 404);
        res.setHeader('Content-Type', image ? 'image/png' : 'text/markdown; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${ws.id}-${team.id}.${image ? 'png' : 'md'}"`,
        );
        res.end(image ? Buffer.from(team.image.base64, 'base64') : markdown(ws, team));
        return;
      }
      // ① voice log typed by the browser's own speech recognition (no AI credits).
      if (route === 'transcript' && req.method === 'POST') {
        access(store, ws, user, true);
        teamFor(ws, user, body.teamId);
        const words = text(body.text, 5000);
        requireThat(words, '追加する文字がありません');
        rateLimit(store, `voice-text:${user.email}`, 200, 600000);
        ({ ws } = await appendTranscript(wsId, user, body.teamId, words));
        ws.revision++;
        store.put('workshops', ws.id, ws);
        if (ws.notion)
          ws = notion.content.schedule(ws, body.teamId, 'auto', Date.now(), undefined, 600000);
        json(res, view(ws, user));
        return;
      }
      // The pictures pasted into ① (newest four), each read once and remembered as words.
      const pictureNotes = async (team, warnings) => {
        const found = pictures(team.discussion.transcript)
          .filter((p) => p.kind !== 'ペーパープロト' && p.kind !== tidyKind)
          .slice(-4)
          .map((p) => ({ ...p, picture: store.get('kv', talkImageKey(wsId, team.id, p.id)) }))
          .filter((p) => p.picture?.base64);
        if (!found.length || ai.settings().provider !== 'genspark-gsk' || !ai.gskKey())
          return { notes: [], found };
        const notes = await Promise.all(
          found.map(async (p) => {
            const noteKey = `talk-image-note:${wsId}:${team.id}:${p.id}`;
            let note = store.get('kv', noteKey)?.text;
            if (!note)
              try {
                note = await ai.genspark.describeImage(ai.gskKey(), p.picture);
                store.put('kv', noteKey, { text: note });
              } catch (e) {
                warnings.add(
                  /scope/i.test(e?.message)
                    ? '画像の内容は反映できませんでした（Gensparkのキーに understand_images の権限を追加してください）'
                    : '一部の画像の内容は反映できませんでした',
                );
              }
            return note ? `${p.kind}：${note}` : '';
          }),
        );
        return { notes: notes.filter(Boolean), found };
      };
      const compactVoice = (transcript, max) => {
        const raw = withoutPictures(transcript);
        const chars = [...raw];
        if (chars.length <= max) return raw;
        const marker = '【続きの記録】';
        const markerAt = raw.indexOf(marker);
        if (raw.startsWith('【ここまでの議論の要約】') && markerAt > 0) {
          const summaryLimit = Math.min(3000, Math.floor(max * 0.4));
          const summary = [...raw.slice(0, markerAt).trim()].slice(0, summaryLimit).join('');
          const tailLimit = Math.max(0, max - [...summary].length - 2);
          return `${summary}\n\n${chars.slice(-tailLimit).join('')}`;
        }
        return chars.slice(-max).join('');
      };
      const compactOutline = (discussion, { includePress = false, includePoints = true } = {}) => {
        const out = {};
        for (const key of ['headline', 'who', 'what', 'how', 'keywords']) {
          const v = String(discussion[key] || '').trim();
          if (v) out[key] = v;
        }
        if (Array.isArray(discussion.features) && discussion.features.some((x) => String(x || '').trim()))
          out.features = discussion.features.map((x) => String(x || '').trim()).filter(Boolean);
        if (includePoints && String(discussion.points || '').trim())
          out.points = String(discussion.points).trim();
        if (includePress && String(discussion.pressRelease || '').trim())
          out.pressRelease = String(discussion.pressRelease).trim();
        return out;
      };
      const mindMapLines = (nodes) => {
        const lines = [];
        const walk = (parent, depth) => {
          for (const n of nodes.filter((x) =>
            parent === 'theme' ? x.parent === 'theme' || x.parent === null : x.parent === parent,
          )) {
            if (depth > 6 || lines.length >= 150) return;
            lines.push('  '.repeat(depth) + '・' + n.text);
            walk(n.id, depth + 1);
          }
        };
        walk('theme', 0);
        return lines;
      };
      const applyAiResult = async (p, pngBase64) => {
        let currentWs = store.get('workshops', wsId);
        access(store, currentWs, user, true);
        let team = teamFor(currentWs, user, p.teamId);
        const r = p.result;
        let mapBefore = captureMap(currentWs, team),
          added;
        if (p.task === 'image' && (p.kind === 'graphic' || p.kind === 'chat')) {
          const image = validatePNG(typeof r.pngBase64 === 'string' ? r.pngBase64 : pngBase64);
          added = keepPicture(currentWs, team, p.kind === 'graphic' ? 'グラレコ' : 'AI画像', {
            mime: 'image/png',
            base64: image.base64,
            w: image.width || 0,
            h: image.height || 0,
          });
        } else if (p.task === 'image') {
          team.image = validatePNG(typeof r.pngBase64 === 'string' ? r.pngBase64 : pngBase64);
          const idea = saveIdea(store, currentWs, team);
          for (const key of [team.id, idea.id]) {
            if (currentWs.notionVoteBaseline?.ideas) delete currentWs.notionVoteBaseline.ideas[key];
            for (const ballot of Object.values(currentWs.votes.ideas)) delete ballot[key];
          }
          added = { id: idea.image.key, kind: 'ペーパープロト' };
          addToRecord(team, pictureMark(added.kind, added.id));
        } else if (p.task === 'tidy') {
          const words = [...String(r.text || '').trim()].slice(0, 60000).join('');
          requireThat(words, '整理した文章が返りませんでした', 502);
          added = { id: hash(`${words.length}:${id()}`).slice(0, 32), kind: tidyKind };
          store.put('kv', talkImageKey(currentWs.id, team.id, added.id), { text: words });
          addToRecord(team, pictureMark(added.kind, added.id));
        } else if (p.task === 'transcribe') {
          if (p.destination === 'map') {
            requireThat(team.nodes.length < 500, '項目は500件以内です');
            const words = text(r.text, 500);
            requireThat(words, '文字起こしが空でした');
            team.nodes.push({ id: id(), text: words, parent: null, group: 0 });
          } else {
            ({ ws: currentWs, team } = await appendTranscript(
              wsId,
              user,
              p.teamId,
              text(r.text, 30000),
            ));
            mapBefore = captureMap(currentWs, team);
          }
        } else if (p.task === 'summarize') {
          for (const [key, max] of Object.entries({
            headline: 100,
            what: 40,
            who: 40,
            how: 120,
            points: 5000,
            keywords: 500,
          }))
            if (r[key] !== undefined)
              team.discussion[key] = [...String(r[key]).trim()].slice(0, max).join('');
          if (Array.isArray(r.features))
            team.discussion.features = [0, 1, 2].map((i) =>
              [...String(r.features[i] ?? '').replace(/\s*\n\s*/g, ' ').trim()]
                .slice(0, 200)
                .join(''),
            );
        } else if (p.task === 'evaluate') {
          team.discussion.assessment = evaluationResult(r);
        } else if (p.task === 'pressRelease') {
          team.discussion.pressRelease = [...String(r.text || '').trim()].slice(0, 3000).join('');
          requireThat(team.discussion.pressRelease, '原稿が返りませんでした', 502);
          addToRecord(
            team,
            `【模擬プレスリリース｜${deckLabel(team)}】\n${team.discussion.pressRelease}\n${pressEnd}`,
          );
        } else if (p.task === 'keywords') team.discussion.keywords = text(r.keywords, 500);
        else if (p.task === 'classify') {
          const before = team.nodes.map((n) => ({ id: n.id, group: n.group }));
          requireThat(Array.isArray(r.groups) && r.groups.length <= 8, '分類形式が不正です', 502);
          const seen = new Set();
          for (const [i, g] of r.groups.entries()) {
            requireThat(Array.isArray(g.nodeIds), '分類形式が不正です', 502);
            for (const nodeId of g.nodeIds) {
              requireThat(!seen.has(nodeId), '分類が重複しています', 502);
              seen.add(nodeId);
              const node = team.nodes.find((n) => n.id === nodeId);
              if (!node && p.fromChat) continue;
              requireThat(node, '分類項目が不正です', 502);
              node.group = (i + 1) % 8;
            }
          }
          team.lastGrouping = {
            before,
            applied: team.nodes.map((n) => ({ id: n.id, group: n.group })),
          };
        } else throw new Fault(400, '質問は画面で参照し、回答を項目へ追加してください');
        recordMapUndo(store, currentWs, team, user, mapBefore);
        currentWs.revision++;
        store.put('workshops', currentWs.id, currentWs);
        if (currentWs.notion && p.task === 'image')
          currentWs = notion.content.schedule(currentWs, p.teamId, 'image');
        else if (
          currentWs.notion &&
          (['summarize', 'pressRelease', 'keywords', 'evaluate', 'tidy'].includes(p.task) ||
            (p.task === 'transcribe' && p.destination !== 'map'))
        )
          currentWs = notion.content.schedule(
            currentWs,
            p.teamId,
            'auto',
            Date.now(),
            undefined,
            p.task === 'transcribe' ? 600000 : undefined,
          );
        return { ws: currentWs, added };
      };
      if (route === 'ai' && req.method === 'POST') {
        access(store, ws, user, true);
        const team = teamFor(ws, user, body.teamId);
        // ① sends one recording a minute while it is on; it has its own allowance.
        if (body.task === 'transcribe') rateLimit(store, `ai-voice:${user.email}`, 40, 600000);
        else rateLimit(store, `ai:${user.email}`, 30, 600000);
        const revision = ws.revision;
        let input = {
          theme: team.rootText || ws.theme,
          nodes: team.nodes,
          deck: team.deck,
          discussion: team.discussion,
        };
        const voice = (max) => compactVoice(team.discussion.transcript, max);
        let overrides;
        if (['summarize', 'pressRelease', 'image', 'evaluate'].includes(body.task)) {
          const outline = compactOutline(team.discussion, {
            includePress: body.task === 'evaluate',
            includePoints: body.task === 'pressRelease' || body.task === 'evaluate',
          });
          const sparseOutline = !outline.headline && !outline.who && !outline.what && !outline.how;
          if (body.task === 'image' && sparseOutline) {
            if (team.discussion.points?.trim())
              outline.points = [...team.discussion.points.trim()].slice(0, 400).join('');
            if (team.discussion.pressRelease?.trim())
              outline.pressRelease = [...team.discussion.pressRelease.trim()].slice(0, 500).join('');
          }
          const voiceLimit =
            body.task === 'image'
              ? 1200
              : body.task === 'pressRelease'
                ? sparseOutline
                  ? 10000
                  : 6000
                : body.task === 'evaluate'
                  ? 10000
                  : 12000;
          const mapOutline = body.task === 'summarize' ? mindMapLines(team.nodes) : null;
          input = {
            theme: input.theme,
            選択したカード: team.deck
              .map((cardId) => team.nodes.find((n) => n.id === cardId)?.text)
              .filter(Boolean),
            企画内容: outline,
            音声ログ: voice(voiceLimit),
            ...(mapOutline?.length ? { マインドマップ: mapOutline.join('\n') } : {}),
            // v0.39: the outline and the deck lead; the discussion is the background.
            ...(['summarize', 'evaluate'].includes(body.task) ? {} : { 作成方針: generationPolicy }),
          };
        }
        if (body.task === 'evaluate')
          requireThat(
            team.deck.length ||
              ['headline', 'who', 'what', 'how'].some((key) => team.discussion[key]?.trim()) ||
              team.discussion.features?.some(Boolean),
            '評価するアイデアがまだありません。デッキにカードを置くか、アイデアの概要を書いてください',
          );
        // AIチャット: a picture of what was asked for in the chat.
        if (body.task === 'image' && body.kind === 'chat') {
          const wish = text(body.prompt, 2000);
          requireThat(wish, '作成したい画像の内容を入力してください');
          input = { 依頼: wish, テーマ: input.theme, ディスカッションの記録: voice(1500) };
          overrides = { imagePrompt: chatImagePrompt };
        }
        // グラレコ: one picture of the meeting from the voice log and the mind map.
        if (body.task === 'image' && body.kind === 'graphic') {
          const lines = mindMapLines(team.nodes);
          requireThat(
            lines.length || withoutPictures(team.discussion.transcript).trim(),
            'グラレコにする音声ログかマインドマップがまだありません',
          );
          // The title on the picture: month/day (Japan time) and the workshop's name.
          const day = new Date(Date.now() + 9 * 3600000);
          input = {
            タイトル: `${day.getUTCMonth() + 1}/${day.getUTCDate()} ${ws.name}`,
            テーマ: input.theme,
            マインドマップ: lines.join('\n'),
            音声ログ: voice(5000),
          };
          overrides = { imagePrompt: ai.settings().graphicPrompt };
        }
        if (body.task === 'transcribe') {
          requireThat(
            audioType(body.mimeType).extension &&
              typeof body.audio === 'string' &&
              body.audio.length < 8 * 1024 * 1024 &&
              ['map', 'discussion'].includes(body.destination),
            '録音形式またはサイズを確認してください',
          );
          input = { audio: body.audio, mimeType: body.mimeType };
        }
        // 会話の整理: everything that was said, without pictures and generated drafts.
        let talkChunks = null;
        const warnings = new Set();
        if (body.task === 'tidy') {
          const talk = [...conversationOnly(team.discussion.transcript).trim()];
          requireThat(talk.length, '整理する会話がまだありません');
          if (talk.length > tidyLimit)
            warnings.add(`記録が長いため、新しい方の${tidyLimit}文字を整理しました`);
          talkChunks = tidyChunks(talk.slice(-tidyLimit).join(''));
        }
        const kind =
          body.task === 'image' && ['graphic', 'chat'].includes(body.kind) ? body.kind : body.task;
        const busy = generationNames[kind] && `${wsId}:${body.teamId}:${kind}`;
        requireThat(
          !busy || !generating.has(busy),
          `同じ班の人が「${generationNames[kind]}」を作成中です。できあがると画面に反映されます`,
          409,
        );
        if (busy) generating.add(busy);
        if (body.stream === true && body.task === 'pressRelease') sse = createSSE(res);
        const refining =
          ['summarize', 'pressRelease', 'image'].includes(body.task) &&
          !(body.task === 'image' && ['graphic', 'chat'].includes(body.kind));
        let mark = '';
        let result;
        try {
          if (refining) {
            // Only what people said, so that generated drafts do not push the talk out.
            const talk = conversationOnly(team.discussion.transcript);
            mark = conversationMark(talk);
            const limit = body.task === 'image' ? 3000 : body.task === 'summarize' ? 12000 : null;
            const max = limit || (input.企画内容.headline || input.企画内容.what ? 6000 : 10000);
            const split = splitConversation(talk, team.discussion.aiMarks?.[body.task]);
            if (split?.after) {
              const fresh = [...split.after].slice(-max).join('');
              const room = Math.max(0, max - [...fresh].length);
              input.音声ログ = room ? compactVoice(split.before, room) : '';
              input['前回の作成以降の新しい会話'] = fresh;
            } else input.音声ログ = compactVoice(talk, max);
            input.作成方針 = [input.作成方針, refinementPolicy].filter(Boolean).join('');
            if (body.task === 'pressRelease' && team.discussion.pressRelease?.trim())
              input['前回の模擬プレスリリース'] = team.discussion.pressRelease.trim();
            const { notes, found } = await pictureNotes(team, warnings);
            if (notes.length) input['画像の内容'] = notes.join('\n');
            if (body.task === 'image') {
              // The last prototype is the base; the team's newest pictures come with it.
              const references = [
                ...(team.image?.base64 ? [{ mime: 'image/png', base64: team.image.base64 }] : []),
                ...found.slice(-3).map((p) => p.picture),
              ];
              if (references.length) {
                input['参考画像'] = references;
                input['参考画像の説明'] = team.image?.base64
                  ? '1枚目は前回のペーパープロトです。これを土台に改良します。2枚目以降はチームが貼った画像です。'
                  : '添付の画像はチームが貼った画像です。内容を参考にします。';
                input.warnings = warnings;
              }
            }
          }
          if (talkChunks) {
            // A few pieces at a time, kept in their order.
            const parts = [];
            for (let i = 0; i < talkChunks.length; i += 3)
              parts.push(
                ...(await Promise.all(
                  talkChunks
                    .slice(i, i + 3)
                    .map((transcript) =>
                      ai.run('tidy', { テーマ: team.rootText || ws.theme, transcript }, user.email),
                    ),
                )),
              );
            result = { text: parts.map((p) => String(p?.text || '').trim()).join('\n\n') };
          } else
            result = await ai.run(
              body.task,
              input,
              user.email,
              overrides,
              sse ? (chunk) => sse.delta(chunk) : undefined,
            );
        } finally {
          if (busy) generating.delete(busy);
        }
        ws = store.get('workshops', wsId);
        access(store, ws, user, true);
        const done = teamFor(ws, user, body.teamId);
        if (refining && mark) {
          done.discussion.aiMarks = { ...done.discussion.aiMarks, [body.task]: mark };
          store.put('workshops', ws.id, ws);
        }
        const notice = [...warnings].join('。');
        const taskKind =
          body.task === 'image' && ['graphic', 'chat'].includes(body.kind) ? body.kind : undefined;
        const canDirectApply =
          body.apply === true &&
          (['summarize', 'evaluate', 'pressRelease', 'keywords', 'tidy'].includes(body.task) ||
            (body.task === 'image' && typeof result?.pngBase64 === 'string'));
        if (canDirectApply) {
          const applied = await applyAiResult({
            task: body.task,
            kind: taskKind,
            teamId: body.teamId,
            destination: body.destination,
            result,
          });
          const payload = {
            proposal: null,
            applied: true,
            task: body.task,
            result: body.task === 'image' ? {} : result,
            workshop: view(applied.ws, user),
            ...(applied.added ? { addedPicture: applied.added } : {}),
            ...(notice ? { notice } : {}),
          };
          if (sse?.active()) sse.done(payload);
          else json(res, payload);
          return;
        }
        // Image generation takes minutes and other teams keep editing meanwhile, so a
        // workshop-wide revision change must not throw the (already paid) result away.
        const proposal = id();
        store.put('challenges', proposal, {
          type: 'ai',
          email: user.email,
          wsId,
          teamId: body.teamId,
          revision,
          task: body.task,
          kind: taskKind,
          destination: body.destination,
          result,
          expires: Date.now() + 600000,
        });
        const payload = { proposal, applied: false, task: body.task, result, ...(notice ? { notice } : {}) };
        if (sse?.active()) sse.done(payload);
        else json(res, payload);
        return;
      }
      if (route === 'apply' && req.method === 'POST') {
        access(store, ws, user, true);
        const p = store.get('challenges', body.proposal);
        requireThat(
          p?.type === 'ai' && p.email === user.email && p.wsId === wsId && p.expires > Date.now(),
          '提案が無効または期限切れです',
        );
        const applied = await applyAiResult(p, body.pngBase64);
        store.del('challenges', body.proposal);
        json(res, { ...view(applied.ws, user), ...(applied.added ? { addedPicture: applied.added } : {}) });
        return;
      }
      throw new Fault(404, 'APIがありません');
    } catch (e) {
      const msg = e instanceof Fault ? e.message : '処理に失敗しました。サーバー設定を確認してください';
      if (sse?.active()) sse.error(msg);
      else if (!res.headersSent) json(res, { error: msg }, e.status || 500);
      else res.end();
      if (!(e instanceof Fault)) console.error(e.name, e.message);
    }
  });
  let interval, contentInterval, contentTask;
  const flushContent = () => {
    if (contentTask) return contentTask;
    if (remoteWrite) return;
    const due = notion.content.due();
    if (!due) return;
    contentTask = notion.content
      .flushScheduled(due.id)
      .catch((e) => console.error('Notion content:', e.message))
      .finally(() => {
        contentTask = null;
      });
    return contentTask;
  };
  const maintenance = () => {
    if (remoteWrite) return;
    if (notion.running) return;
    const workshops = store.all('workshops');
    for (const ws of workshops) expire(store, ws);
    // v0.27: Notion is never synced by itself. (A sync used to mark workshops deleted when
    // their Notion pages were removed.) 管理者設定の「同期」 still imports on request.
    const syncing = null;
    const now = Date.now();
    store.db.prepare('DELETE FROM sessions WHERE expires<?').run(now);
    store.db.prepare("DELETE FROM challenges WHERE json_extract(body,'$.expires') < ?").run(now);
    store.db
      .prepare("DELETE FROM requests WHERE json_extract(body,'$.at') < ?")
      .run(now - 86400000);
    store.db
      .prepare("DELETE FROM kv WHERE id LIKE 'limit:%' AND json_extract(body,'$.until') < ?")
      .run(now);
    return syncing;
  };
  return {
    server,
    store,
    auth,
    ai,
    notion,
    facilitator,
    maintain: maintenance,
    flushPending: flushContent,
    start: async () => {
      await new Promise((r) => server.listen(config.port, config.host, r));
      notion.content.recoverScheduled();
      maintenance();
      interval = setInterval(maintenance, config.pollSeconds * 1000);
      interval.unref();
      contentInterval = setInterval(flushContent, 1000);
      contentInterval.unref();
      return server.address();
    },
    close: async () => {
      clearInterval(interval);
      clearInterval(contentInterval);
      await new Promise((r) => server.close(r));
      await notion.running;
      await notion.authorityRunning;
      await contentTask;
      store.close();
    },
  };
}
if (
  import.meta.url &&
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const config = configuration();
  const app = createApp(config);
  await app.start();
  console.log(`アイディアワークショップ支援ツール: ${config.origin}`);
}
