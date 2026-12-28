import { Fault, requireThat } from './domain.js';
import { audioType, extractTranscript } from './audio.js';
import { evaluationPrompt } from './evaluation.js';
import { tidyPrompt } from './tidy.js';

const origin = 'https://www.genspark.ai';
const schemas = {
  questions: '{"questions":["質問"]}',
  classify: '{"groups":[{"name":"観点","nodeIds":["既存のID"]}]}（最大8組）',
  summarize:
    '{"headline":"100文字以内","who":"40文字以内","what":"40文字以内","how":"120文字以内","features":["特長１を１行の文章で（60文字以内）","特長２","特長３"],"points":"論点を改行で列挙","keywords":"語1、語2"}',
  keywords: '{"keywords":"語1、語2"}',
};
// Genspark's edge WAF admits /api/tool_cli/ calls that carry a short-lived token
// pass (same contract as the official gsk CLI, native-waf.js). Without it, calls from
// a server or a Cloudflare Worker can be refused before they reach Genspark.
const passShape = /^\d{10}-[A-Za-z0-9_-]{43}$/;
const PASS_MS = 240000,
  PASS_FAILURE_MS = 15000;
// The most affordable ChatGPT Image 2.x model; at standard quality it costs no credits on
// Genspark Plus/Pro and about 5 credits at 1K on the free plan.
export const premiumImageModel = 'gpt-image-2.5';
// v0.24: the owner's prompts ask for GPT Image 2.5, so that is the default now.
export const defaultImageModel = premiumImageModel;
// Premium image models (2.5 and later) support 2K and the "flare" tier when imageQuality === 'high'.
const premiumImage = /^gpt-image-2\.[5-9]/;
const nonTextModel = /image|audio|embed|tts/i;
const slowReasoningModel = /thinking|reason|deep-research|\bo[134]\b/i;
const fastPatterns = [/flash-lite/i, /nano/i, /haiku/i, /flash/i, /mini/i, /lite|instant|fast/i];
function modelCost(models, id) {
  const c = models[id]?.cost;
  const n = c && typeof c === 'object' ? Number(c.input ?? 0) + Number(c.output ?? 0) : NaN;
  return Number.isFinite(n) ? n : null;
}
function fastRank(id) {
  const idx = fastPatterns.findIndex((re) => re.test(id));
  if (idx >= 0) return slowReasoningModel.test(id) ? idx + 20 : idx;
  return slowReasoningModel.test(id) ? 200 : 100;
}
// A model that answers quickly, by the usual names of the light model lines; '' if none.
export function pickFastModel(models) {
  const ids = Object.keys(models || {}).filter(
    (id) => !nonTextModel.test(id) && !slowReasoningModel.test(id),
  );
  for (const name of fastPatterns) {
    const matches = ids
      .filter((id) => name.test(id))
      .sort((a, b) => (modelCost(models, a) ?? Infinity) - (modelCost(models, b) ?? Infinity));
    if (matches.length) return matches[0];
  }
  return '';
}
// For the long answers (summary, map tree, analysis): a capable model that is not one of
// the slow "thinking" ones; '' if the catalog has none by these names.
export function pickDeepModel(models) {
  const ids = Object.keys(models || {}).filter(
    (id) =>
      !nonTextModel.test(id) &&
      !slowReasoningModel.test(id) &&
      !/(^|[-_./])(mini|nano|lite|flash)($|[-_./])/i.test(id),
  );
  for (const name of [/sonnet/i, /gemini.*pro/i, /gpt-5/i]) {
    const matches = ids
      .filter((id) => name.test(id))
      .sort((a, b) => (modelCost(models, a) ?? Infinity) - (modelCost(models, b) ?? Infinity));
    if (matches.length) return matches[0];
  }
  return '';
}
export function pickTextModel(models, fallback) {
  const all = Object.keys(models || {});
  const textIds = all.filter((id) => !nonTextModel.test(id));
  const ids = textIds.length ? textIds : all;
  const priced = ids
    .filter((id) => modelCost(models, id) !== null)
    .sort((a, b) => modelCost(models, a) - modelCost(models, b) || fastRank(a) - fastRank(b));
  if (priced.length) return priced[0];
  const flagged = ids
    .filter((id) => models[id]?.free === true || /(^|[-_/])free($|[-_/])/i.test(id))
    .sort((a, b) => fastRank(a) - fastRank(b));
  if (flagged.length) return flagged[0];
  const light = ids
    .filter((id) => /haiku|flash|mini|lite|nano/i.test(id))
    .sort((a, b) => fastRank(a) - fastRank(b));
  return light[0] || fallback || ids[0] || '';
}
// Extract the string value of a single JSON field incrementally as tokens stream in.
export function createJsonFieldStreamer(fieldName, onDelta) {
  const needle = `"${fieldName}"`;
  let buf = '',
    phase = 'search',
    escaped = false,
    unicode = null;
  const emit = (ch) => {
    if (ch) onDelta(ch);
  };
  return (chunk) => {
    if (phase === 'done' || !chunk) return;
    buf += chunk;
    if (phase === 'search') {
      const idx = buf.indexOf(needle);
      if (idx < 0) {
        buf = buf.slice(-needle.length);
        return;
      }
      buf = buf.slice(idx + needle.length);
      phase = 'colon';
    }
    if (phase === 'colon') {
      const m = /^\s*:\s*"/.exec(buf);
      if (!m) {
        if (buf.length > 32 && !/^\s*(?::\s*)?$/.test(buf)) phase = 'done';
        return;
      }
      buf = buf.slice(m[0].length);
      phase = 'value';
    }
    let out = '';
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i];
      if (unicode !== null) {
        unicode += ch;
        if (unicode.length === 4) {
          const code = Number.parseInt(unicode, 16);
          if (Number.isFinite(code)) out += String.fromCharCode(code);
          unicode = null;
        }
        continue;
      }
      if (escaped) {
        escaped = false;
        if (ch === 'n') out += '\n';
        else if (ch === 'r') out += '\r';
        else if (ch === 't') out += '\t';
        else if (ch === 'u') unicode = '';
        else out += ch;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        emit(out);
        phase = 'done';
        buf = '';
        return;
      }
      out += ch;
    }
    emit(out);
    buf = '';
  };
}
// Format image-generation input concisely instead of raw JSON, keeping only useful fields.
export function formatImagePayload(payload) {
  if (!payload || typeof payload !== 'object') return String(payload || '');
  const lines = [];
  const push = (label, value) => {
    const s = String(value ?? '').trim();
    if (s) lines.push(`${label}：${s}`);
  };
  push('タイトル', payload['タイトル']);
  push('依頼', payload['依頼']);
  push('テーマ', payload.theme || payload['テーマ']);
  if (Array.isArray(payload['選択したカード']) && payload['選択したカード'].length)
    lines.push(`選択したカード：${payload['選択したカード'].join('／')}`);
  const outline = payload['企画内容'] || payload.discussion;
  if (outline && typeof outline === 'object') {
    push('一言で言うと', outline.headline);
    push('対象（Who）', outline.who);
    push('提供価値（What）', outline.what);
    push('実現方法（How）', outline.how);
    if (Array.isArray(outline.features) && outline.features.some((f) => String(f || '').trim()))
      lines.push(
        `特長：${outline.features
          .map((f) => String(f || '').trim())
          .filter(Boolean)
          .join('／')}`,
      );
    push('キーワード', outline.keywords);
    if (outline.points && !outline.headline && !outline.what)
      push('論点', [...String(outline.points)].slice(0, 400).join(''));
    if (outline.pressRelease && !outline.headline && !outline.what)
      push('プレスリリース要点', [...String(outline.pressRelease)].slice(0, 500).join(''));
  }
  push('マインドマップ', payload['マインドマップ']);
  push('ディスカッションの記録', payload['ディスカッションの記録']);
  push('音声ログ', payload['音声ログ']);
  push('前回の作成以降の新しい会話', payload['前回の作成以降の新しい会話']);
  push('画像の内容', payload['画像の内容']);
  push('参考画像の説明', payload['参考画像の説明']);
  push('作成方針', payload['作成方針']);
  return lines.length ? lines.join('\n') : JSON.stringify(payload);
}
// Readable detail from a Genspark error body, without echoing anything long.
function detail(raw) {
  try {
    const j = JSON.parse(raw);
    const m = j?.message || j?.detail?.message || j?.detail || j?.error?.message || j?.error;
    return typeof m === 'string' ? m.slice(0, 200) : '';
  } catch {
    return '';
  }
}
// Why Genspark refused a text request, in words the person at the screen can act on.
async function textFailure(r, model, key) {
  let reason = '';
  try {
    const raw = await r.text();
    reason = detail(raw) || (raw.trim().startsWith('<') ? '' : raw.trim().slice(0, 200));
  } catch {}
  reason = reason.replaceAll(key, '***');
  // The plan's monthly API allowance is used up: say when it comes back, in Japan time.
  if (r.status === 402 && /API usage is used up|budget.?exhausted/i.test(reason)) {
    const day = /resets (\d{4})-(\d{2})-(\d{2})/.exec(reason);
    const when = day ? `${day[1]}年${Number(day[2])}月${Number(day[3])}日の午前9時ごろにリセットされます。` : '';
    return `Gensparkの今月分のAPI利用枠を使い切りました（402）。${when}すぐに使うには、Gensparkで従量課金（Pay-as-you-go）を有効にするか、利用枠のある別のアカウントに設定画面から接続し直してください。`;
  }
  const hint =
    r.status === 401
      ? '設定画面の「Gensparkにブラウザーで接続」から接続し直してください。'
      : r.status === 402 || /credit|balance|quota|insufficient/i.test(reason)
        ? 'Gensparkのクレジット残高とプランを確認してください。'
        : r.status === 429
          ? '少し時間をおいて、もう一度お試しください。'
          : '';
  return `Gensparkの文章生成に失敗しました（${r.status}）${hint}［モデル：${model}${reason ? `／理由：${reason}` : ''}］`;
}
// The answer's text is spent from Genspark credits instead of the plan's API allowance:
// one message to the general agent (agent_ask). It needs the key's 'create_task' scope.
function agentFailure(status, final) {
  if (final?.code === 'TOOL_NOT_IN_KEY_SCOPES')
    return 'Gensparkの「Settings → API keys → Manage scopes」で、接続中のキーに create_task を追加すると、クレジットを使って続けられます。';
  const why = String(final?.message || '').slice(0, 200);
  return `クレジットを使う方法でも生成できませんでした（${status}${why ? '：' + why : ''}）。二重の消費を避けるため、自動再送は行いません。`;
}
export class Genspark {
  constructor(transport) {
    this.transport = transport;
    this.passes = new Map();
    this.schemas = new Map();
  }
  async admission(key) {
    if (!key?.startsWith('gsk-')) return {};
    const cached = this.passes.get(key);
    if (cached && cached.until > Date.now())
      return cached.pass ? { 'X-Genspark-Token-Pass': cached.pass } : {};
    let pass = null;
    try {
      const r = await this.transport(`${origin}/api/native-waf/token-pass?family=tool`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
        headers: { 'X-Api-Key': key },
      });
      if (r?.ok) {
        const raw = await r.text();
        const data = raw.length < 4096 ? JSON.parse(raw)?.data : null;
        if (data?.family === 'tool' && passShape.test(data?.token || '')) pass = data.token;
      }
    } catch {}
    this.passes.set(key, { pass, until: Date.now() + (pass ? PASS_MS : PASS_FAILURE_MS) });
    return pass ? { 'X-Genspark-Token-Pass': pass } : {};
  }
  async loginRequest(path, body) {
    const r = await this.transport(`${origin}/api/cli_auth/${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      ...(body
        ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    });
    requireThat(r.ok, `Gensparkのブラウザー認証に接続できません（${r.status}）`, 502);
    return r.json();
  }
  async beginLogin() {
    const result = await this.loginRequest('device_code', {}),
      url = new URL(result.auth_url);
    requireThat(
      url.origin === origin &&
        !url.username &&
        !url.password &&
        typeof result.device_code === 'string' &&
        result.device_code.length < 1000,
      'Genspark認証URLの形式が不正です',
      502,
    );
    return {
      deviceCode: result.device_code,
      authUrl: url.href,
      interval: Math.min(30, Math.max(2, Number(result.poll_interval) || 5)),
      expiresIn: Math.min(900, Math.max(60, Number(result.expires_in) || 300)),
    };
  }
  pollLogin(code) {
    return this.loginRequest(`token?code=${encodeURIComponent(code)}`);
  }
  async send(path, key, body, timeout) {
    return this.transport(`${origin}/api/tool_cli/${path}`, {
      method: body ? 'POST' : 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
      headers: {
        'X-Api-Key': key,
        'Content-Type': 'application/json',
        ...(await this.admission(key)),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }
  async request(path, key, body, { ndjson = false, timeout = 180000, envelope = false } = {}) {
    let r = await this.send(path, key, body, timeout);
    // A 403 from the edge WAF means the call never reached Genspark (stale or missing
    // pass), so one retry with a fresh pass cannot generate twice.
    if (r.status === 403) {
      const why = await r.text().catch(() => '');
      this.passes.delete(key);
      if (!/gsk_|api key|token/i.test(why)) r = await this.send(path, key, body, timeout);
      else r = { ok: false, status: 403, text: async () => why };
    }
    if (!r.ok) {
      const why = detail(await r.text().catch(() => '')) || (r.status === 403 ? 'Gensparkの入口（WAF）で拒否されました' : '');
      if (r.status === 403) this.passes.delete(key);
      throw new Fault(
        502,
        r.status === 401
          ? 'Genspark APIキーを確認してください（401）'
          : r.status === 429
            ? 'Gensparkの利用回数の上限に達しました。少し待ってから再実行してください（429）'
            : `Genspark接続に失敗しました（${r.status}）${why ? '：' + why : ''}`,
      );
    }
    const raw = await r.text();
    requireThat(raw.length < 12 * 1024 * 1024, 'Gensparkの応答が大きすぎます', 502);
    if (!ndjson) return JSON.parse(raw);
    let final;
    for (const line of raw.trim().split('\n')) {
      try {
        const item = JSON.parse(line);
        if ((item.version ?? 1) <= 1 && item.status) final = item;
      } catch {}
    }
    requireThat(
      final?.status === 'ok',
      `Gensparkの生成が完了しませんでした${final?.message ? '（' + String(final.message).slice(0, 200) + '）' : ''}。重複生成を避けるため、自動再送は行いません`,
      502,
    );
    return envelope ? final : final.data;
  }
  // Admin connection test: each step's HTTP status, without the key or any content.
  async diagnose(key) {
    const steps = [],
      step = async (name, run) => {
        const started = Date.now();
        try {
          const r = await run();
          const raw = await r.text().catch(() => '');
          steps.push({ name, status: r.status, ok: r.ok, detail: r.ok ? '' : detail(raw) || raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160), ms: Date.now() - started });
          return r.ok ? raw : null;
        } catch (e) {
          steps.push({ name, status: 0, ok: false, detail: `${e?.name || 'Error'}: ${String(e?.message || e).slice(0, 160)}`, ms: Date.now() - started });
          return null;
        }
      };
    const keyType = key?.startsWith('gsk-') ? 'gsk-' : key?.startsWith('gsk_') ? 'gsk_' : 'other';
    if (keyType === 'gsk-')
      await step('WAF通行証', () =>
        this.transport(`${origin}/api/native-waf/token-pass?family=tool`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { 'X-Api-Key': key } }),
      );
    this.passes.delete(key);
    await step('アカウント確認（me）', () => this.send('me', key, undefined, 20000));
    const tools = await step('ツール一覧（tools）', () => this.send('tools', key, undefined, 20000));
    let toolCount = null;
    try { toolCount = JSON.parse(tools || 'null')?.tools?.length ?? null; } catch {}
    return { keyType, steps, toolCount, ok: steps.every((s) => s.ok) };
  }
  async verify(key) {
    const result = await this.request('me', key, undefined, { timeout: 20000 });
    requireThat(result && result.status !== 'error', 'Genspark APIキーを確認してください', 502);
    return result;
  }
  async textCatalog(key) {
    // Discover the official proxy URL and permitted model catalog instead of guessing endpoints.
    // The catalog rarely changes; asking for it on every chat message made replies slow.
    this.catalogs ||= new Map();
    let cached = this.catalogs.get(key);
    if (!cached || cached.until < Date.now()) {
      cached = { catalog: await this.request('opencode-config', key), until: Date.now() + 600000 };
      this.catalogs.set(key, cached);
    }
    const catalog = cached.catalog;
    const provider = catalog.provider?.['genspark-llm-proxy'];
    requireThat(
      provider?.options?.baseURL && provider.models,
      'Gensparkの文章生成モデル一覧を取得できません',
      502,
    );
    const base = new URL(provider.options.baseURL);
    requireThat(
      base.protocol === 'https:' &&
        (base.hostname === 'genspark.ai' || base.hostname.endsWith('.genspark.ai')) &&
        !base.username &&
        !base.password &&
        !base.search &&
        !base.hash,
      'Gensparkの接続先を確認してください',
      502,
    );
    const fallback = catalog.model?.startsWith('genspark-llm-proxy/')
      ? catalog.model.slice('genspark-llm-proxy/'.length)
      : '';
    return {
      base,
      models: provider.models,
      fastModel: pickFastModel(provider.models),
      textModel: pickTextModel(provider.models, fallback),
      deepModel: pickDeepModel(provider.models),
      defaultModel: fallback,
    };
  }
  // Put a picture in the account's own file store, so that Genspark's tools can read it.
  async uploadImage(key, { mime = 'image/png', base64 }) {
    const made = await this.request(
      'file/upload_url',
      key,
      { content_type: mime, name: `workshop.${mime.split('/')[1] || 'png'}` },
      { timeout: 30000 },
    );
    const { upload_url: target, file_wrapper_url: file } = made?.data || made || {};
    const url = typeof target === 'string' ? new URL(target) : null;
    requireThat(
      url?.protocol === 'https:' && url.hostname.endsWith('.blob.core.windows.net') && typeof file === 'string',
      '画像を送れませんでした',
      502,
    );
    const r = await this.transport(url.href, {
      method: 'PUT',
      redirect: 'manual',
      signal: AbortSignal.timeout(60000),
      headers: { 'Content-Type': mime, 'x-ms-blob-type': 'BlockBlob' },
      body: Buffer.from(base64, 'base64'),
    });
    requireThat(r.ok, `画像を送れませんでした（${r.status}）`, 502);
    return file;
  }
  // What a picture shows, in words (Genspark's understand_images tool).
  async describeImage(key, picture) {
    const data = await this.request(
      'understand_images',
      key,
      {
        image_urls: [await this.uploadImage(key, picture)],
        instruction:
          'ワークショップで貼られた画像です。書かれている文字と、描かれている内容・アイデアの要点を、日本語400字以内で説明してください。',
      },
      { ndjson: true, timeout: 90000 },
    );
    const found = [];
    const walk = (v, depth) => {
      if (typeof v === 'string') {
        if (!/^(https?:|\/api\/|data:)/.test(v)) found.push(v.trim());
      } else if (v && typeof v === 'object' && depth < 6)
        Object.values(v).forEach((x) => walk(x, depth + 1));
    };
    walk(data, 0);
    const text = found.sort((a, b) => b.length - a.length)[0] || '';
    requireThat(text, '画像の内容を読み取れませんでした', 502);
    return [...text].slice(0, 600).join('');
  }
  async agentText(message, key, emit) {
    const r = await this.send('agent_ask', key, { message, task_type: 'super_agent' }, 180000);
    let pending = '',
      final;
    const read = (line) => {
      try {
        const item = JSON.parse(line);
        if (item.status) final = item;
        else if (typeof item.delta === 'string') emit?.(item.delta);
      } catch {}
    };
    if (r.body?.getReader) {
      const reader = r.body.getReader(),
        decoder = new TextDecoder('utf-8');
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (value) {
          size += value.length;
          requireThat(size < 4 * 1024 * 1024, '文章生成の応答が大きすぎます', 502);
          pending += decoder.decode(value, { stream: !done });
        }
        const lines = pending.split('\n');
        pending = done ? '' : lines.pop() || '';
        lines.forEach(read);
        if (done) break;
      }
    } else (await r.text()).split('\n').forEach(read);
    if (!r.ok || final?.status !== 'ok') throw new Fault(502, agentFailure(r.status, final));
    return [final.data?.result_content?.last_message].flat().filter((x) => typeof x === 'string').join('');
  }
  async text(task, payload, key, setting, onDelta) {
    const { base, models, fastModel, textModel, deepModel, defaultModel } =
      await this.textCatalog(key);
    const { mode, systemInstructions, responseSchema, depth, ...userPayload } = payload || {};
    // AIチャット・圧縮・概要抽出/分類は軽量モデルを優先し、模擬プレスと評価は設定または最安・軽量モデルを使う。
    const chatMode = mode === 'facilitation' || mode === 'compact';
    const lightTask = ['summarize', 'keywords', 'classify', 'questions', 'tidy'].includes(task);
    const model =
      (depth === 'deep' && (setting.model || deepModel || textModel)) ||
      (chatMode && (setting.chatModel || fastModel)) ||
      setting.model ||
      (lightTask && fastModel) ||
      textModel;
    requireThat(
      model && Object.hasOwn(models, model),
      'Gensparkで利用できる文章モデルがありません。開発者に文章モデルの指定を依頼してください',
      503,
    );
    const instruction =
      task === 'pressRelease'
        ? setting.pressReleasePrompt
        : task === 'evaluate'
          ? evaluationPrompt
          : task === 'tidy'
            ? tidyPrompt
          : mode === 'compact'
            ? '次のtranscriptはワークショップの議論の文字起こしです。誰が何を課題と感じ、どんなアイデア・根拠・結論・未解決の論点が出たかを落とさずに、日本語の箇条書きで3000字以内に圧縮してください。固有名詞と数字は残します。{"text":"…"} の形式のJSONのみを出力してください。'
            : mode === 'facilitation'
              ? `${systemInstructions}\n次のresponseSchemaに厳密に従うJSONのみを出力してください：\n${JSON.stringify(responseSchema)}`
              : `日本語で回答し、次の形式のJSONのみを出力してください：${schemas[task]}`;
    const wantStream = typeof onDelta === 'function' && (task === 'pressRelease' || mode === 'facilitation');
    // The catalog can list a model the proxy then refuses. Such a refusal costs nothing, so
    // the request is made again with the next model (and without streaming) before giving up.
    const others = [defaultModel, textModel, fastModel].filter(
      (id, i, all) => id && id !== model && Object.hasOwn(models, id) && all.indexOf(id) === i,
    );
    const attempts = [
      { model, stream: wantStream },
      ...(wantStream ? [{ model, stream: false }] : []),
      ...others.map((id) => ({ model: id, stream: wantStream })),
    ];
    let r, used;
    for (used of attempts) {
      r = await this.transport(`${base.href.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(180000),
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: used.model,
          messages: [
            { role: 'system', content: instruction },
            { role: 'user', content: JSON.stringify(userPayload) },
          ],
          stream: used.stream,
        }),
      });
      // A refused key, an empty balance or too many requests: another model would not help.
      if (r.ok || [401, 402, 403, 429].includes(r.status)) break;
    }
    let content = '';
    const emit =
      wantStream && mode === 'facilitation' ? createJsonFieldStreamer('bubble_text', onDelta) : wantStream ? onDelta : null;
    const contentType = r.headers?.get?.('content-type') || '';
    if (!r.ok) {
      const failure = await textFailure(r, used.model, key);
      // Only an exhausted allowance (402) moves to credits: that request cost nothing.
      if (r.status !== 402) throw new Fault(502, failure);
      try {
        content = await this.agentText(
          `${instruction}\n道具や検索は使わず、ファイルも作らず、指定された形式の本文だけを返信してください。\n\n入力：${JSON.stringify(userPayload)}`,
          key,
          emit,
        );
      } catch (e) {
        throw new Fault(502, `${failure} ${e instanceof Fault ? e.message : 'クレジットを使う方法の接続にも失敗しました。'}`);
      }
      requireThat(content.length < 200000, '文章生成の応答が大きすぎます', 502);
    } else if (wantStream && contentType.includes('text/event-stream') && r.body?.getReader) {
      const reader = r.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let pending = '';
      while (true) {
        const { done, value } = await reader.read();
        if (value) pending += decoder.decode(value, { stream: !done });
        const lines = pending.split('\n');
        pending = done ? '' : lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const chunk = JSON.parse(data);
            const delta = chunk.choices?.[0]?.delta?.content;
            if (typeof delta === 'string' && delta) {
              content += delta;
              requireThat(content.length < 200000, '文章生成の応答が大きすぎます', 502);
              emit(delta);
            } else if (!content && typeof chunk.choices?.[0]?.message?.content === 'string') {
              content = chunk.choices[0].message.content;
            }
          } catch {}
        }
        if (done) break;
      }
    } else {
      const raw = await r.text();
      requireThat(raw.length < 200000, '文章生成の応答が大きすぎます', 502);
      content = JSON.parse(raw).choices?.[0]?.message?.content;
    }
    requireThat(
      typeof content === 'string' && content.trim(),
      'Gensparkから文章が返りませんでした',
      502,
    );
    if (task === 'pressRelease') return { text: content.trim() };
    if (task === 'tidy')
      return { text: content.trim().replace(/^```[a-z]*\s*/, '').replace(/\s*```$/, '') };
    const plain = content.trim().replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
    try {
      return JSON.parse(plain);
    } catch {}
    // A model sometimes puts a sentence before or after the JSON it was asked for.
    const from = plain.indexOf('{'),
      to = plain.lastIndexOf('}');
    try {
      if (from >= 0 && to > from) return JSON.parse(plain.slice(from, to + 1));
    } catch {}
    throw new Fault(502, 'Gensparkの回答を読み取れませんでした。もう一度お試しください');
  }
  // The live image_generation schema from Genspark: which models this key may use.
  async imageSchema(key) {
    const cached = this.schemas.get(key);
    if (cached && cached.until > Date.now()) return cached.schema;
    const list = await this.request('tools', key, undefined, { timeout: 20000 });
    const tool = (list?.tools || []).find((t) => t?.name === 'image_generation');
    const props = tool?.parameters?.properties || {};
    const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
    const schema = {
      models: strings(props.model?.enum),
      tiers: strings(props.tier?.enum),
      sizes: strings(props.image_size?.enum),
    };
    this.schemas.set(key, { schema, until: Date.now() + 600000 });
    return schema;
  }
  // Genspark's web_search tool, for chat questions that need facts from the web. Returns
  // up to 8 results as {title, snippet, url}; null when the tool is not available.
  async webSearch(key, query) {
    this.toolLists ||= new Map();
    let cached = this.toolLists.get(key);
    if (!cached || cached.until < Date.now()) {
      const list = await this.request('tools', key, undefined, { timeout: 20000 });
      cached = { tools: list?.tools || [], until: Date.now() + 600000 };
      this.toolLists.set(key, cached);
    }
    const tool = cached.tools.find((t) => t?.name === 'web_search');
    if (!tool) return null;
    const names = Object.keys(tool.parameters?.properties || {});
    const param = ['q', 'query', 'queries'].find((n) => names.includes(n)) || names[0] || 'q';
    const type = tool.parameters?.properties?.[param]?.type;
    const data = await this.request(
      'web_search',
      key,
      { [param]: type === 'array' ? [query] : query },
      { ndjson: true, timeout: 45000 },
    );
    const found = [];
    const walk = (v, depth) => {
      if (!v || typeof v !== 'object' || depth > 6 || found.length >= 8) return;
      if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
      const title = v.title || v.name,
        snippet = v.snippet || v.description || v.content || v.summary || v.text,
        url = v.link || v.url;
      if (typeof title === 'string' && typeof snippet === 'string')
        found.push({
          title: title.slice(0, 200),
          snippet: snippet.slice(0, 900),
          url: typeof url === 'string' ? url.slice(0, 300) : undefined,
        });
      else Object.values(v).forEach((x) => walk(x, depth + 1));
    };
    walk(data, 0);
    return found.length ? found : JSON.stringify(data ?? '').slice(0, 6000) || null;
  }
  async run(task, payload, key, setting, onDelta) {
    if (task === 'image') {
      const model = setting.imageModel || defaultImageModel;
      const highQuality = setting.imageQuality === 'high';
      let schema = null;
      try {
        schema = await this.imageSchema(key);
      } catch {}
      if (schema?.models.length)
        requireThat(
          schema.models.includes(model),
          `Gensparkでは画像モデル「${model}」を現在使えません。開発者に画像モデルの変更を依頼してください（利用可能：${schema.models.filter((m) => m.includes('gpt-image')).join('、') || schema.models.slice(0, 8).join('、')}）`,
          400,
        );
      const references = [];
      for (const picture of payload['参考画像'] || [])
        try {
          references.push(await this.uploadImage(key, picture));
        } catch {
          payload.warnings?.add('一部の画像は参考にできませんでした');
        }
      const data = await this.request(
        'image_generation',
        key,
        {
          query: `${setting.imagePrompt}\n\n企画内容：\n${formatImagePayload(payload)}\n出力形式はPNG画像。`,
          model,
          aspect_ratio: '16:9',
          ...(references.length ? { image_urls: references } : {}),
          image_size:
            highQuality && premiumImage.test(model)
              ? !schema?.sizes.length || schema.sizes.includes('2k')
                ? '2k'
                : 'auto'
              : !schema?.sizes.length || schema.sizes.includes('1k')
                ? '1k'
                : 'auto',
          ...(highQuality &&
          premiumImage.test(model) &&
          (!schema?.tiers.length || schema.tiers.includes('flare'))
            ? { tier: 'flare' }
            : {}),
        },
        { ndjson: true, timeout: 300000 },
      );
      const url = data?.generated_images?.[0]?.image_urls?.[0];
      requireThat(typeof url === 'string', 'Gensparkから画像が返りませんでした', 502);
      const allowed = [
        'genspark.ai',
        'gensparksite.com',
        'gensparkspace.com',
        'genaicdn.com',
        'gensparkpublicblob.blob.core.windows.net',
      ];
      const check = (u) =>
        requireThat(
          u.protocol === 'https:' &&
            (allowed.some((h) => u.hostname === h || u.hostname.endsWith('.' + h)) ||
              u.hostname.endsWith('.blob.core.windows.net')) &&
            !u.username &&
            !u.password,
          `Gensparkの画像URLを確認してください（${u.hostname}）`,
          502,
        );
      // A file wrapper link (/api/files/…) answers 403 by itself. Like the official CLI's
      // `gsk download`, ask file/download for the real, signed download address first.
      let imageUrl = new URL(url, origin),
        image;
      if (imageUrl.pathname.includes('/api/files/') && !imageUrl.searchParams.has('token')) {
        try {
          const resolved = await this.request(
            'file/download',
            key,
            { file_wrapper_url: url },
            { ndjson: true, timeout: 30000 },
          );
          const direct = (resolved?.data || resolved)?.download_url;
          if (typeof direct === 'string') imageUrl = new URL(direct, origin);
        } catch {}
      }
      // Follow at most 3 redirects, each checked against the same host list.
      for (let hop = 0; ; hop++) {
        check(imageUrl);
        // Genspark's own file links answer 403 without the account's key; the storage and
        // CDN hosts get no credentials.
        const own = imageUrl.hostname === 'genspark.ai' || imageUrl.hostname.endsWith('.genspark.ai');
        image = await this.transport(imageUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(30000),
          headers: {
            Accept: 'image/*',
            'User-Agent': 'Mozilla/5.0 (compatible; WorkshopIdeaDeck)',
            ...(own ? { 'X-Api-Key': key, ...(await this.admission(key)) } : {}),
          },
        });
        const next = image.headers?.get?.('location');
        if (image.status >= 300 && image.status < 400 && next && hop < 3) {
          imageUrl = new URL(next, imageUrl);
          continue;
        }
        break;
      }
      requireThat(
        image.ok,
        `生成画像を取得できませんでした（${image.status}・${imageUrl.hostname}）`,
        502,
      );
      const bytes = Buffer.from(await image.arrayBuffer());
      requireThat(bytes.length <= 8 * 1024 * 1024, '生成画像が大きすぎます', 502);
      // Genspark may hand back JPEG or WebP. PNG is stored as is; other formats are
      // previewed and converted to PNG in the browser when the team applies them.
      const mime = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
        ? 'image/png'
        : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
          ? 'image/jpeg'
          : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
            ? 'image/webp'
            : null;
      requireThat(mime, 'Gensparkから対応していない形式の画像が返りました', 502);
      return mime === 'image/png'
        ? { pngBase64: bytes.toString('base64') }
        : { imageBase64: bytes.toString('base64'), mime };
    }
    if (task === 'transcribe') {
      const format = audioType(payload.mimeType);
      requireThat(format.extension, '対応していない録音形式です');
      // Follow the official CLI's get-upload-url + private blob upload contract.
      const upload = await this.request(
        'file/upload_url',
        key,
        {
          content_type: payload.mimeType,
          name: `discussion.${format.extension}`,
        },
        { ndjson: true },
      );
      const info = upload.data || upload,
        url = info.file_wrapper_url;
      requireThat(
        typeof url === 'string' && typeof info.upload_url === 'string',
        'Gensparkの録音アップロード応答を確認してください',
        502,
      );
      const destination = new URL(info.upload_url);
      requireThat(
        destination.protocol === 'https:' &&
          destination.hostname.endsWith('.blob.core.windows.net') &&
          !destination.username &&
          !destination.password,
        'Gensparkの録音保存先を確認してください',
        502,
      );
      const uploaded = await this.transport(destination, {
        method: 'PUT',
        redirect: 'manual',
        signal: AbortSignal.timeout(60000),
        headers: { 'Content-Type': payload.mimeType, 'x-ms-blob-type': 'BlockBlob' },
        body: Buffer.from(payload.audio, 'base64'),
      });
      requireThat(uploaded.ok, 'Gensparkへの録音アップロードに失敗しました', 502);
      const wrapper = new URL(url, origin);
      requireThat(wrapper.origin === origin, 'Gensparkの録音URLを確認してください', 502);
      const data = await this.request(
        'audio_transcribe',
        key,
        {
          audio_urls: [wrapper.href],
          model: 'gemini-3-flash-preview',
          prompt:
            '日本語のアイデアワークショップの会話です。聞こえた発話を日本語で正確に文字起こししてください。無音や認識不能な箇所に内容を補わないでください。',
        },
        { ndjson: true, envelope: true },
      );
      const text = extractTranscript(data);
      requireThat(
        text.trim(),
        'Gensparkの認識結果に文字が含まれていませんでした。録音を保存・再送できます。マイクの入力レベルも確認してください',
        502,
      );
      return { text };
    }
    return this.text(task, payload, key, setting, onDelta);
  }
}
