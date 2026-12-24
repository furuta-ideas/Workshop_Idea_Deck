// ① ディスカッションの記録: text, with pictures in between. A picture is a line of its own in
// the record, e.g. 〔グラレコ:3f9a…〕. The picture itself is stored apart (talkImageKey), so
// the record stays small and people can delete a picture by deleting its line.
export const pictureKinds = ['画像', 'グラレコ', 'AI画像', 'ペーパープロト', '会話の整理'];
export const pictureLine = /^〔(画像|グラレコ|AI画像|ペーパープロト|会話の整理):([a-f0-9]{8,64})〕$/;
export const pictureMark = (kind, id) => `〔${kind}:${id}〕`;
export const talkImageKey = (wsId, teamId, id) => `talk-image:${wsId}:${teamId}:${id}`;
export function pictures(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = pictureLine.exec(line.trim());
    if (m) out.push({ kind: m[1], id: m[2] });
  }
  return out;
}
// The words only: what the AI reads as the discussion.
export const withoutPictures = (text) =>
  String(text || '')
    .split('\n')
    .filter((line) => !pictureLine.test(line.trim()))
    .join('\n');
// The record in order: runs of text, and pictures.
export function recordParts(text) {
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
