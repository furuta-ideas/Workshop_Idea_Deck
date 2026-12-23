// ③ の「自動生成」「模擬プレスリリース」「ペーパープロト」を、作り直すたびに
// ① ワイガヤの新しい会話と画像を取り込んで磨き込むための材料づくり。
import { pictureLine } from './record.js';

export const pressEnd = '【模擬プレスリリースここまで】';
const pressStart = /^【模擬プレスリリース｜.*】$/;

export const refinementPolicy =
  '「企画内容」や「前回の模擬プレスリリース」、前回のペーパープロトがある場合は、それを土台にして良い部分を残し、磨き込みます。「前回の作成以降の新しい会話」があれば、そこで加わった点・変わった点・決まった点を必ず反映します。「画像の内容」は、チームがワイガヤに貼った画像の説明です。企画に関係する要素を取り入れます。';

// What people said: the record without picture lines and without the press releases the
// app itself added. Older records have no end line, so their block ends after the list
// of points (【ポイント】).
export function conversationOnly(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (pictureLine.test(line) || line === pressEnd) continue;
    if (!pressStart.test(line)) {
      out.push(lines[i]);
      continue;
    }
    let end = i + 1;
    while (end < lines.length && lines[end].trim() !== pressEnd && !pressStart.test(lines[end].trim()))
      end++;
    if (lines[end]?.trim() === pressEnd) {
      i = end;
      continue;
    }
    let points = i + 1;
    while (points < end && !lines[points].trim().startsWith('【ポイント】')) points++;
    if (points === end) continue;
    while (points + 1 < end && /^([・•\-]|$)/.test(lines[points + 1].trim())) points++;
    i = points;
  }
  return out.join('\n');
}

// Where the last generation had read to: the end of the conversation at that time.
export const conversationMark = (conversation) => [...conversation.trimEnd()].slice(-200).join('');

// The part said since then; null when that place can no longer be found (edited or summarised).
export function splitConversation(conversation, mark) {
  const at = mark ? conversation.lastIndexOf(mark) : -1;
  if (at < 0) return null;
  return { before: conversation.slice(0, at + mark.length), after: conversation.slice(at + mark.length).trim() };
}
