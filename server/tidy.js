// ① ワイガヤの「会話の整理」: 話した内容を、意味を変えずに読みやすく清書する。
// 結果は記録の末尾の1件（〔会話の整理:…〕）になり、元の会話は書き換えない。
export const tidyKind = '会話の整理';
export const tidyPrompt = `あなたはワークショップの会話を清書する編集者です。入力の「transcript」は、話し言葉の文字起こしや手入力の記録です。次のとおりに整理してください。
・誤字脱字、聞き取り違いと分かる言葉を直し、句読点を付けます。「えー」「あのー」などの意味のない言葉や、言い直しの重複は除きます。
・要約はしません。発言の内容、順番、数字、固有名詞は落とさず、書かれていないことを足しません。
・話題の切れ目で改行し、話題の間は1行空けます。
・並べて挙げている内容は、行の先頭に「・」を付けた箇条書きにします。
・重要なキーワード（課題、アイデア、決まったこと、数字など）は **キーワード** のように半角アスタリスク2個で囲みます。1つの段落で1〜3個までにします。
・見出し記号（#）や表は使いません。
前置きや説明は書かず、整理した本文だけを返信してください。`;

export const tidyLimit = 40000;

// Cut a long record into pieces a model can rewrite in full, at line or sentence ends.
export function tidyChunks(text, max = 4000) {
  const pieces = [];
  for (const line of String(text || '').split('\n')) {
    let rest = [...line];
    while (rest.length > max) {
      const end = rest.slice(0, max).lastIndexOf('。');
      const cut = end > max / 2 ? end + 1 : max;
      pieces.push(rest.slice(0, cut).join(''));
      rest = rest.slice(cut);
    }
    pieces.push(rest.join(''));
  }
  const chunks = [];
  let current = '';
  for (const piece of pieces) {
    if (current && current.length + piece.length + 1 > max) {
      chunks.push(current);
      current = piece;
    } else current = current ? `${current}\n${piece}` : piece;
  }
  if (current.trim()) chunks.push(current);
  return chunks;
}

// The marked keywords of one line, as runs: { text, keyword }.
export const tidyRuns = (line) =>
  String(line)
    .split(/\*\*(.+?)\*\*/)
    .map((text, i) => ({ text, keyword: i % 2 === 1 }))
    .filter((run) => run.text);
