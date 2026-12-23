import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationMark, conversationOnly, pressEnd, splitConversation } from '../server/refine.js';
import { Genspark } from '../server/genspark.js';

test('会話だけを取り出す：画像の行と、アプリが追加した模擬プレス（新旧の形）を除く', () => {
  const record = [
    '受付が遅い。',
    '〔画像:abcdef1234567890〕',
    '【模擬プレスリリース｜デッキ＃1】',
    '【タイトル】古い原稿',
    '【ポイント】３つの特長',
    '・速い',
    '・安い',
    '予約したい。',
    '【模擬プレスリリース｜デッキ＃2】',
    '【タイトル】新しい原稿',
    '本文',
    pressEnd,
    '通知がほしい。',
  ].join('\n');
  assert.equal(conversationOnly(record), '受付が遅い。\n予約したい。\n通知がほしい。');
});

test('前回より後の会話を分ける。見つからないときは分けない', () => {
  const mark = conversationMark('受付が遅い。\n');
  assert.equal(splitConversation('受付が遅い。\n予約したい。', mark).after, '予約したい。');
  assert.equal(splitConversation('要約された記録', mark), null);
  assert.equal(splitConversation('受付が遅い。', ''), null);
});

test('画像はGensparkに送ってから読み取り、ペーパープロトには参考画像として渡す', async () => {
  const bodies = {};
  const json = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
  const g = new Genspark(async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/file/upload_url'))
      return json({ status: 'ok', data: { upload_url: 'https://store.blob.core.windows.net/a?sig=1', file_wrapper_url: 'https://www.genspark.ai/api/files/s/x' } });
    if (u.startsWith('https://store.blob.core.windows.net/')) {
      assert.equal(init.method, 'PUT');
      assert.equal(init.headers['X-Api-Key'], undefined);
      return json({});
    }
    if (u.endsWith('/understand_images')) {
      bodies.read = JSON.parse(init.body);
      return json({ version: 1, status: 'ok', data: { analysis: '受付の行列を描いた手書きの絵' } });
    }
    if (u.endsWith('/image_generation')) {
      bodies.draw = JSON.parse(init.body);
      return json({ version: 1, status: 'error', message: 'stop here' });
    }
    return json({ tools: [] });
  });
  const picture = { mime: 'image/png', base64: 'aGVsbG8=' };
  assert.equal(await g.describeImage('gsk_test', picture), '受付の行列を描いた手書きの絵');
  assert.deepEqual(bodies.read.image_urls, ['https://www.genspark.ai/api/files/s/x']);
  await assert.rejects(
    g.run('image', { 企画内容: { headline: '予約' }, 前回の作成以降の新しい会話: '通知がほしい', 参考画像: [picture] }, 'gsk_test', { imagePrompt: '作る' }),
  );
  assert.deepEqual(bodies.draw.image_urls, ['https://www.genspark.ai/api/files/s/x']);
  assert.match(bodies.draw.query, /新しい会話：通知がほしい/);
  assert.doesNotMatch(bodies.draw.query, /aGVsbG8=/);
});
