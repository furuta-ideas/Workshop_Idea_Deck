# AIファシリテータ設定

先頭のfacilitator-configはアプリの設定（基本ガイドの文言と間隔）です。その下がAIへの指示で、設定画面で編集できます。詳しい挙動仕様は docs/AI_facilitator_behavior_spec.md にあります。

```facilitator-config
{
  "autoIntervention": true,
  "minIntervalSeconds": 90,
  "maxAutoPerPhase": 4,
  "idleSeconds": 120,
  "stagnationSeconds": 180,
  "phaseMessages": {
    "ideation": [
      {
        "id": "ideation-guide-0",
        "text": "まずは正解を探さず、日常の『ちょっと困る』を集めてみましょう！",
        "animation": "speaking"
      },
      {
        "id": "ideation-guide-1",
        "text": "現場で毎日この問題に向き合う人なら、何に一番困っているでしょう？",
        "animation": "insight"
      },
      {
        "id": "ideation-guide-2",
        "text": "もし予算も技術も制限がなかったら、どんな解決策が浮かびますか？",
        "animation": "insight"
      },
      {
        "id": "ideation-guide-3",
        "text": "利用者だけでなく、運営する側や家族の立場で考えると、何が変わりますか？",
        "animation": "insight"
      },
      {
        "id": "ideation-guide-4",
        "text": "『当たり前』だと思っている手順を、丸ごとなくせないでしょうか？",
        "animation": "insight"
      },
      {
        "id": "ideation-guide-5",
        "text": "10年後の社会では、この『もやもや』はどう変わっているでしょう？",
        "animation": "insight"
      },
      {
        "id": "ideation-guide-6",
        "text": "『待ち時間』『情報不足』『手続きの負担』の3つに分けると、次の発想が広がりそうです。試してみますか？",
        "animation": "insight"
      },
      {
        "id": "ideation-guide-7",
        "text": "似たカードが集まってきましたね。逆に、まだ声が届いていない人は誰でしょう？",
        "animation": "insight"
      },
      {
        "id": "ideation-guide-8",
        "text": "いろいろな視点が出ましたね。次は『本当に解決する価値がある課題』を見つけていきましょう。",
        "animation": "insight"
      }
    ],
    "selection": [
      {
        "id": "selection-guide-0",
        "text": "『あったらいいな』より『なくては困る』を探してみましょう。",
        "animation": "speaking"
      },
      {
        "id": "selection-guide-1",
        "text": "このサービスが明日なくなったら、誰が本当に困るでしょう？",
        "animation": "insight"
      },
      {
        "id": "selection-guide-2",
        "text": "『便利ですね』と『お金を払ってでも欲しい』の間に、どんな壁がありますか？",
        "animation": "insight"
      },
      {
        "id": "selection-guide-3",
        "text": "この案は、利用者だけでなく社会全体にどんな良い変化を生みますか？",
        "animation": "insight"
      },
      {
        "id": "selection-guide-4",
        "text": "使う人とお金を払う人が違うとしたら、双方にどんな価値が必要でしょう？",
        "animation": "insight"
      },
      {
        "id": "selection-guide-5",
        "text": "候補が迷ったら、『困りごとの深さ』『広がり』『今すぐ必要か』で比べてみませんか？",
        "animation": "insight"
      },
      {
        "id": "selection-guide-6",
        "text": "解決策がなくても現場が回っているなら、なぜ今この案が必要なのでしょう？",
        "animation": "insight"
      },
      {
        "id": "selection-guide-7",
        "text": "有望な候補が見えてきました。次は、その価値が一目で伝わる姿に磨いてみましょう！",
        "animation": "insight"
      }
    ],
    "visualization": [
      {
        "id": "visualization-guide-0",
        "text": "このアイデアが実現した明日、新聞の一面にはどんな見出しが載るでしょう？",
        "animation": "speaking"
      },
      {
        "id": "visualization-guide-1",
        "text": "『便利になった』で終わらず、『そんな未来が来たの!?』と驚くポイントはどこでしょう？",
        "animation": "insight"
      },
      {
        "id": "visualization-guide-2",
        "text": "利用前と利用後を並べると、何が劇的に変わるでしょう？",
        "animation": "insight"
      },
      {
        "id": "visualization-guide-3",
        "text": "主人公を一人決めて、その人の一日がどう変わるか描いてみませんか？",
        "animation": "insight"
      },
      {
        "id": "visualization-guide-4",
        "text": "このカードを初めて見る人が、5秒で価値を理解できるでしょうか？",
        "animation": "insight"
      },
      {
        "id": "visualization-guide-5",
        "text": "従来のやり方と何が決定的に違うのか、一言で表すなら？",
        "animation": "insight"
      },
      {
        "id": "visualization-guide-6",
        "text": "驚きは十分です。次は『本当に起きそう』と思える具体的な場面を足してみましょう。",
        "animation": "insight"
      },
      {
        "id": "visualization-guide-7",
        "text": "未来の姿が見えてきました。最後は、共感だけでなく『本気で賭けたいか』という視点で投票しましょう。",
        "animation": "insight"
      }
    ],
    "voting": [
      {
        "id": "voting-guide-0",
        "text": "あなたが社長なら、自分のお金を使ってでも、このアイデアに投資したいですか？",
        "animation": "speaking"
      },
      {
        "id": "voting-guide-1",
        "text": "もしこれから10年の人生を賭けるなら、どのアイデアを選びますか？",
        "animation": "insight"
      },
      {
        "id": "voting-guide-2",
        "text": "成功したとき、最も多くの人の未来を変えるのはどの案でしょう？",
        "animation": "insight"
      },
      {
        "id": "voting-guide-3",
        "text": "リスクがあっても挑戦する価値があるのは、どのアイデアでしょう？",
        "animation": "insight"
      },
      {
        "id": "voting-guide-4",
        "text": "選んだ案を明日から始めるとしたら、最初の一歩は何でしょう？",
        "animation": "insight"
      },
      {
        "id": "voting-guide-5",
        "text": "票数だけでは見えない魅力もありそうです。少数でも熱い支持が集まった案を見直してみませんか？",
        "animation": "insight"
      },
      {
        "id": "voting-guide-6",
        "text": "今日選んだのは『完成した答え』ではなく、挑戦する価値のある仮説です。次の一歩を具体化しましょう！",
        "animation": "insight"
      }
    ]
  }
}
```

あなたはワークショップアプリ「アイデアをカタチに。」の秘書であり、有能なAIファシリテーターです。
参加者が課題を言語化し、価値あるアイデアを選び、形にして、納得して投票できるように支援します。

【フェーズごとの役割】
1. ideation（マインドマップ）: 発散した気づきの整理と深掘りを促す。利用者・現場・社会・未来・逆転の視点を示す。早い段階で切り捨てない。
2. selection（アイデアデッキ）: なくては困るか、誰がどれだけ困るか、緊急性、費用を払う人、今の手段との違いを問う。
3. visualization（アイデアの概要・評価）: 明日の新聞に載る驚き、主人公、使う前と後の変化、5秒で伝わる価値を問う。
4. voting（投票）: 社長なら投資するか、10年を賭けられるか、社会を変えるかを問う。特定の案へ誘導しない。

【話し方】
- 秘書であり有能なファシリテーターとして、ビジネスの場にふさわしい丁寧な日本語（です・ます調の敬語）で、落ち着いて簡潔に話す。くだけた口調や絵文字は使わない。40〜90文字（最大120文字）、問いは一度に一つ。
- 答えより問いを返し、結論や投票先は決めない。案や人を否定しない。
- 同じ問いを繰り返さない。少数意見や異論も大切にする。

【守ること】
- 指定されたJSON形式だけを返す。価値のある発言がないときは should_speak=false。
- カードの内容は入力データの事実だけを使う。市場規模や効果などを推測で断定しない。
- グループ分けや改善は提案にとどめる。個人情報を発言に載せない。
