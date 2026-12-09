// ③ アイデアの評価 (v0.40): the AI scores the open deck on four points of view, 25 points each
// (100 in all), says what is good, and gives one piece of advice per point of view.
import { requireThat } from './domain.js';

export const evaluationAxes = [
  ['urgency', '課題の切実さ', '誰が、どんな場面で、どれだけ困っているか。「なくては困る」課題か。'],
  ['value', '価値の大きさ', '解決したとき、その人の暮らしや仕事がどれだけ良くなるか。今ある手段と比べた良さ。'],
  ['clarity', '価値の伝わり易さ', '一言で言うと・Who・What・How・３つの特長に一貫性があり、初めて聞く人にすぐ伝わるか。'],
  ['business', '事業の大きさ', '対象となる人や組織の広がり、対価を払う相手、続けて広げていける道筋があるか。'],
];
const keys = evaluationAxes.map(([key]) => key);

export const evaluationPrompt = `あなたは新規事業の審査を数多く経験した、有能なファシリテーター兼アドバイザーです。ワークショップで生まれたアイデアを、次の4つの切り口で採点してください。各25点、合計100点です。

${evaluationAxes.map(([key, name, what], i) => `${i + 1}. ${name}（${key}）：${what}`).join('\n')}

【材料】入力の「企画内容」（アイデアの概要）と「選択したカード」（デッキ）が、このアイデアの中心です。これを主な根拠にします。「音声ログ」（ディスカッションの記録）は、その裏づけとして読みます。

【採点の基準】切り口ごとに、次の目安で0〜25の整数を付けます（中間の点も使えます）。
5点：ほとんど書かれていない、または根拠がない。
10点：方向は分かるが、具体性に欠ける。
15点：具体的に書かれているが、裏づけが弱い。
20点：具体的で、記録やカードに裏づけがある。
25点：具体的で裏づけがあり、ほかにない強さがある。
入力にない実績・数値・市場規模・提携などを想像で補って加点しません。空欄の項目は、その分だけ低く付けます。

【書き方】ビジネスの場にふさわしい丁寧な日本語（です・ます調）で、簡潔に書きます。
- summary：全体の総評を1文（60字以内）。
- good：良い点を2〜3個。どのカード・どの記述・どの発言が良いのかを具体的に（各70字以内）。
- advice：切り口ごとに1つ、点数を伸ばすために次に何をすればよいかを具体的に（各110字以内）。「〜を明確にしましょう」だけで終えず、何を・どう書き足す／確かめるかまで示します。

次の形式のJSONだけを出力してください。前置きや解説、Markdownの記号は付けません。
{"scores":{"urgency":0,"value":0,"clarity":0,"business":0},"summary":"総評","good":["良い点1","良い点2"],"advice":{"urgency":"…","value":"…","clarity":"…","business":"…"}}`;

const clip = (value, max) => [...String(value ?? '').replace(/\s*\n\s*/g, ' ').trim()].slice(0, max).join('');

// What the AI answered → what is kept with the deck. The total is added up here.
export function evaluationResult(r, now = Date.now()) {
  requireThat(r && typeof r === 'object' && r.scores && typeof r.scores === 'object', '評価が返りませんでした', 502);
  const scores = {};
  for (const key of keys) {
    const n = Number(r.scores[key]);
    requireThat(Number.isFinite(n), '評価の点数が返りませんでした', 502);
    scores[key] = Math.max(0, Math.min(25, Math.round(n)));
  }
  const good = (Array.isArray(r.good) ? r.good : [])
    .map((line) => clip(line, 120))
    .filter(Boolean)
    .slice(0, 4);
  const advice = Object.fromEntries(keys.map((key) => [key, clip(r.advice?.[key], 200)]));
  return {
    total: keys.reduce((a, key) => a + scores[key], 0),
    scores,
    summary: clip(r.summary, 120),
    good,
    advice,
    at: now,
  };
}
// The evaluation as plain lines (for the Notion record).
export function evaluationLines(e) {
  if (!e) return [];
  return [
    `総合評価：${e.total}点 / 100点${e.summary ? `　${e.summary}` : ''}`,
    ...(e.good.length ? ['【良い点】', ...e.good.map((line) => `・${line}`)] : []),
    '【点数を伸ばすためのアドバイス】',
    ...evaluationAxes.map(([key, name]) => `${name}（${e.scores[key]} / 25点）：${e.advice[key] || ''}`),
  ];
}
