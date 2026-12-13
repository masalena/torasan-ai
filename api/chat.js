import { readFileSync } from 'node:fs';

function getSupabaseConfig() {
  return {
    url: process.env.SUPABASE_URL?.replace(/\/$/, ''),
    key: process.env.SUPABASE_PUBLISHABLE_KEY
  };
}

// =====================================================
// 画面から選べるモデル(許可リスト)
//   id           : 画面とやり取りする名前(画面の選択肢の識別に使う)
//   apiModelId   : 実際にGoogleやGatewayへ送るモデル名
//   provider     : 'gemini' は Google の API に直接(GEMINI_API_KEY)、
//                  'gateway' は Vercel AI Gateway(AI_GATEWAY_API_KEY)
//   mode         : 'easy' / 'sharp' / 'gemma' は、それぞれの追加の文章をプロンプトに足す。
//                  null は、追加の文章を足さない(Flash-Lite は今のまま)
//   thinkingLevels が空のモデルは、思考レベルを指定できない(画面からの指定は無視する)
// 3.8 Flash は、同じモデルをイージーとシャープの2つの選択肢に分けている。
// =====================================================
const MODEL_OPTIONS = [
  {
    id: 'gemini-3.8-flash-easy',
    apiModelId: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash(イージー)',
    provider: 'gemini',
    mode: 'easy',
    thinkingLevels: ['LOW', 'MEDIUM', 'HIGH']
  },
  {
    id: 'gemini-3.8-flash-sharp',
    apiModelId: 'gemini-3.8-flash',
    label: 'Gemini 3.8 Flash(シャープ)',
    provider: 'gemini',
    mode: 'sharp',
    thinkingLevels: ['LOW', 'MEDIUM', 'HIGH']
  },
  {
    id: 'gemini-3.1-flash-lite',
    apiModelId: 'gemini-3.1-flash-lite',
    label: 'Gemini 3.1 Flash-Lite',
    provider: 'gemini',
    mode: null,
    thinkingLevels: ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']
  },
  {
    id: 'google/gemma-4-31b-it',
    apiModelId: 'google/gemma-4-31b-it',
    label: 'Gemma 4 31B ('parasail', 'friendli')',
    provider: 'gateway',
    mode: 'gemma',
    thinkingLevels: []
  }
];

const DEFAULT_MODEL_ID = 'gemini-3.8-flash-easy';
const DEFAULT_THINKING_LEVEL = 'LOW';

// Vercel AI Gateway(OpenAI互換のChat Completions)。デモ(api/demo.js)と同じ設定。
const GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/chat/completions';

// Gateway 経由のモデルを動かす業者の固定。ここに書いた業者にだけ送る。
const GATEWAY_PROVIDERS_ONLY = ['parasail', 'friendli'];

// Gateway 経由のモデルに許す出力の長さ(思考トークンも含まれる場合がある)
const GATEWAY_MAX_TOKENS = 16384;

// Vercel Hobby は1回の呼び出しが300秒で切れるので、その前にこちらで打ち切る。
const GATEWAY_TIMEOUT_MS = 290000;

// =====================================================
// プロンプトのファイル(デモ・api/demo.js と同じ組み立て方)
// 最初の隠しメッセージ = dual-mode + 追加の文章 + reference
//   イージー(3.8 Flash)  : masato-easy-addendum.txt(必須)
//   シャープ(3.8 Flash)  : masato-sharp-addendum.txt(なければ、追加なし)
//   Gemma 4              : masato-gemma-addendum.txt(なければ、追加なし)
//   3.1 Flash-Lite       : 追加なし(今のまま)
// =====================================================
const CORE_FILE = '../prompts/masato-core.txt';
const DUAL_MODE_FILE = '../prompts/masato-dual-mode.txt';
const REFERENCE_FILE = '../prompts/masato-reference.txt';
const EASY_ADDENDUM_FILE = '../prompts/masato-easy-addendum.txt';
const SHARP_ADDENDUM_FILE = '../prompts/masato-sharp-addendum.txt';
const GEMMA_ADDENDUM_FILE = '../prompts/masato-gemma-addendum.txt';

// システム指示の末尾に足す、言語の一文(デモと同じ)
const LANGUAGE_RULE =
  "Reply in the same language as the user's latest message.";

// 最新の質問の末尾に足す、言語の指示(デモと同じ)。
// モデルに送るときだけ足し、保存する履歴と画面の表示には入れない。
const USER_LANGUAGE_SUFFIX =
  '\n\n(Write your entire answer in the same language as the question above, ' +
  'including all headings and labels. ' +
  'If the question is in English, answer fully in English.)';

// 最初の隠しメッセージ(追加プロトコル)に対する、AIの返事の代わりに履歴へ入れる固定の返事(デモと同じ)。
// これにより、新しい会話を始めるときにAIを呼ばなくなる。
const SETUP_REPLY = 'OS v6.2　私が責任を持ってお手伝いします。';

// Google Gemini APIの有料ティア料金(USD / 100万トークン)。
// Gemini 3.8 Flashは2027-01-01から料金が変わるため、回答時点の料金を保存する。
// Gemma 4(Gateway経由)は、本人が調べた単価(入力 $0.14 / 出力 $0.40)を使う。業者の単価が変わったら、ここを直す。
function getModelPricing(modelId, date = new Date()) {
  // 画面用の名前(gemini-3.8-flash-easy など)でも、実際のモデル名でも調べられる
  const option = MODEL_OPTIONS.find(model => model.id === modelId);
  const apiModelId = option?.apiModelId || modelId;

  if (apiModelId === 'gemini-3.1-flash-lite') {
    return { input: 0.25, output: 1.50 };
  }

  if (apiModelId === 'gemini-3.8-flash') {
    const changeDate = new Date('2027-01-01T00:00:00Z');
    return date < changeDate
      ? { input: 0.75, output: 3.75 }
      : { input: 1.50, output: 7.50 };
  }

  if (apiModelId === 'google/gemma-4-31b-it') {
    return { input: 0.14, output: 0.40 };
  }

  return null;
}

// 出力トークン数は、通常の回答トークン + 思考トークン。
// thoughtsTokenCount が省略された場合は、totalTokenCount - promptTokenCount
// から推定し、それもなければ通常の回答トークン数を使う。
function getBilledOutputTokenCount(meta = {}) {
  if (Number.isFinite(meta.billedOutputTokenCount)) {
    return Math.max(0, meta.billedOutputTokenCount);
  }

  if (
    Number.isFinite(meta.totalTokenCount) &&
    Number.isFinite(meta.promptTokenCount)
  ) {
    return Math.max(0, meta.totalTokenCount - meta.promptTokenCount);
  }

  if (
    Number.isFinite(meta.candidatesTokenCount) &&
    Number.isFinite(meta.thoughtsTokenCount)
  ) {
    return Math.max(0, meta.candidatesTokenCount + meta.thoughtsTokenCount);
  }

  if (Number.isFinite(meta.candidatesTokenCount)) {
    return Math.max(0, meta.candidatesTokenCount);
  }

  return null;
}

function estimateCostUsd(modelId, usage, savedPricing = null) {
  const inputTokens = usage?.promptTokenCount;
  const outputTokens = getBilledOutputTokenCount(usage);
  const pricing = savedPricing || getModelPricing(modelId);

  if (
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    !Number.isFinite(pricing?.input) ||
    !Number.isFinite(pricing?.output)
  ) {
    return null;
  }

  return Number((
    inputTokens * pricing.input / 1_000_000 +
    outputTokens * pricing.output / 1_000_000
  ).toFixed(8));
}

function getConversationMetrics(history) {
  const replies = visibleHistory(history).filter(item =>
    item?.role === 'model' && !item.appMetadata?.hidden
  );

  let inputTokens = 0;
  let outputTokens = 0;
  let responseTimeMs = 0;
  let estimatedCostUsd = 0;
  let inputKnown = false;
  let outputKnown = false;
  let responseTimeKnown = false;
  let costKnownCount = 0;

  for (const reply of replies) {
    const meta = reply.appMetadata || {};

    if (Number.isFinite(meta.promptTokenCount)) {
      inputTokens += meta.promptTokenCount;
      inputKnown = true;
    }

    const billedOutputTokens = getBilledOutputTokenCount(meta);
    if (Number.isFinite(billedOutputTokens)) {
      outputTokens += billedOutputTokens;
      outputKnown = true;
    }

    if (Number.isFinite(meta.elapsedMs)) {
      responseTimeMs += meta.elapsedMs;
      responseTimeKnown = true;
    }

    // 以前の履歴に費用が保存されていない場合も、回答時に保存した料金で再計算する。
    const answerCost = Number.isFinite(meta.estimatedCostUsd)
      ? meta.estimatedCostUsd
      : estimateCostUsd(meta.modelId, meta, meta.pricing);

    if (Number.isFinite(answerCost)) {
      estimatedCostUsd += answerCost;
      costKnownCount += 1;
    }
  }

  return {
    responseCount: replies.length,
    inputTokenCount: inputKnown ? inputTokens : null,
    outputTokenCount: outputKnown ? outputTokens : null,
    responseTimeMs: responseTimeKnown ? responseTimeMs : null,
    estimatedCostUsd: costKnownCount > 0 ? Number(estimatedCostUsd.toFixed(8)) : null,
    costKnownCount
  };
}

// 画面から届いたモデルの選択(modelId は画面用の名前)を許可リストで調べて、
//   optionId : 画面用の名前
//   modelId  : 実際に送るモデル名
//   provider : 呼び出し先
//   mode     : プロンプトに足す追加の文章の種類
// を返す。
function getModelSettings(modelId, thinkingLevel) {
  const selectedModel =
    MODEL_OPTIONS.find(model => model.id === modelId) ||
    MODEL_OPTIONS.find(model => model.id === DEFAULT_MODEL_ID);

  const base = {
    optionId: selectedModel.id,
    modelId: selectedModel.apiModelId,
    provider: selectedModel.provider,
    mode: selectedModel.mode
  };

  // 思考レベルを指定できないモデル(Gemma 4)では、画面からの指定は無視する
  if (selectedModel.thinkingLevels.length === 0) {
    return { ...base, thinkingLevel: null };
  }

  const requestedLevel = String(
    thinkingLevel || DEFAULT_THINKING_LEVEL
  ).toUpperCase();

  if (!selectedModel.thinkingLevels.includes(requestedLevel)) {
    const error = new Error(
      `${selectedModel.label}では思考設定「${requestedLevel}」を利用できません。`
    );
    error.status = 400;
    throw error;
  }

  return { ...base, thinkingLevel: requestedLevel };
}

function readPrompt(path) {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

// ファイルがなければ、空の文字列を返す(あってもなくてもよいファイル用)
function readOptionalPrompt(path) {
  try {
    return readPrompt(path);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return '';
    }

    throw error;
  }
}

function getText(content) {
  return (content?.parts || [])
    .filter(part => part.text)
    .map(part => part.text)
    .join('\n');
}

// 画面に出さない最初の2件(追加プロトコルと、それに対するAIの返事)の判定。
// 新しい会話では、この2件に appMetadata.hidden の印が付く。
// 印のない古い会話は、最初のメッセージがとても長い場合(追加プロトコルと同じ)も、隠す。
// プロンプトのファイルを直しても、文章が一致するかどうかには左右されない。
const INITIAL_PROMPT_MIN_LENGTH = 1500;

function hasInitialPair(history) {
  const first = history?.[0];
  const second = history?.[1];

  if (first?.role !== 'user' || second?.role !== 'model') {
    return false;
  }

  if (first.appMetadata?.hidden === true) {
    return true;
  }

  return getText(first).length >= INITIAL_PROMPT_MIN_LENGTH;
}

function visibleHistory(history) {
  const list = Array.isArray(history) ? history : [];

  return hasInitialPair(list) ? list.slice(2) : list;
}

// ----- 最初の隠しメッセージの組み立て(デモと同じ並び) -----
// dual-mode + 追加の文章 + reference。追加の文章は、選んだモデルで決まる。
function buildInitialPrompt(provider, mode) {
  let prompt = readPrompt(DUAL_MODE_FILE);

  if (provider === 'gateway') {
    // Gemma 4 専用: Easy・Sharp の追加文は使わず、Gemma専用のファイルだけを足す(なければ追加なし)
    const gemmaExtra = readOptionalPrompt(GEMMA_ADDENDUM_FILE);

    if (gemmaExtra.trim()) {
      prompt += '\n\n' + gemmaExtra;
    }
  } else if (mode === 'easy') {
    prompt += '\n\n' + readPrompt(EASY_ADDENDUM_FILE);
  } else if (mode === 'sharp') {
    const sharpExtra = readOptionalPrompt(SHARP_ADDENDUM_FILE);

    if (sharpExtra.trim()) {
      prompt += '\n\n' + sharpExtra;
    }
  }
  // mode が null(3.1 Flash-Lite)のときは、追加なし

  return prompt + '\n\n' + readPrompt(REFERENCE_FILE);
}

// 隠しメッセージ2件(追加プロトコルと、固定の返事)
function createSetupPair(initialPrompt) {
  return [
    {
      role: 'user',
      parts: [{ text: initialPrompt }],
      appMetadata: { hidden: true }
    },
    {
      role: 'model',
      parts: [{ text: SETUP_REPLY }],
      appMetadata: { hidden: true }
    }
  ];
}

// 会話の途中でモデルが切り替わっても、いま選ばれているモデルの追加プロトコルで動くように、
// 履歴の最初の2件を、毎回、いまの設定で作り直す(3件目以降の会話は、そのまま)。
// 最初の2件が見つからない履歴(想定外の形)は、触らない。
function refreshSetupPair(history, initialPrompt) {
  if (!hasInitialPair(history)) {
    return history;
  }

  return [...createSetupPair(initialPrompt), ...history.slice(2)];
}

// モデルに送る内容の、最新の質問の末尾にだけ、言語の指示を足す。
// 元の履歴は変えない(保存や画面の表示には、足した文が入らない)。
function withLanguageSuffix(contents) {
  const copy = contents.map(item => ({ ...item }));
  const last = copy[copy.length - 1];

  if (last?.role === 'user') {
    const text = (last.parts || []).map(part => part.text).join('\n');
    last.parts = [{ text: text + USER_LANGUAGE_SUFFIX }];
  }

  return copy;
}

// ===== 画面用の整形 開始 =====
// 画面に出す回答だけを整える。保存する履歴は変えない。(デモ・api/demo.js と同じ整形)
// 回答の出だしの「モード名」とその理由、「情報①」のような番号も、ここで消す(どの形の回答でも)。
// 次のどちらの形でもない回答(会話モードなど)は、見出しと項目名には触らない。
//   A. 見出しが3つ以上ある形(●冷徹解剖…、【Step 0：…】…)
//   B. 「・項目名：」だけの行が2つ以上ある形(最後に「まとめ」「結論」の見出しがあるか、
//      項目名らしい言葉(LABEL_HINTS)を含む場合)

// 最初の見出し(または最初の項目名の位置)をこの名前にする。
// 途中の見出しは消し(中身は1つにまとまる)、最後の見出しは final にする。
const HEADINGS_JA = { checkpoint: '●チェックポイント', final: '●まとめ' };
const HEADINGS_EN = { checkpoint: '●Checkpoints', final: '●Summary' };

// 質問に日本語(ひらがな・カタカナ・漢字)が含まれるか。含まれなければ、英語の見出しにする。
const JAPANESE_RE = /[\u3040-\u30ff\u3400-\u9fff]/;

// チェックポイントの部分で、行頭にあれば取り除く【】のタグ(見出しとは扱わない)
const BRACKET_TAGS = ['根', '幹', '枝', '事実', '推論'];

// 項目名の前に付く記号(・ • ･ · ● など)
const BULLET_CHARS = '・･•·●○◦‣∙▪\\-*';
const BULLET_RE = new RegExp(`^\\s*[${BULLET_CHARS}]\\s*`);

// B の形で、最後の見出しとみなす言葉
const FINAL_WORDS = /まとめ|結論|summary|conclusion|bottom line/i;

// B の形で、最後に見出しがない回答は、項目名にこれらの言葉が含まれるときだけ対象にする
// (普通の回答の「・メリット：」などを巻き込まないため)。足りない言葉があれば、ここに足す。
const LABEL_HINTS =
  /急所|利益|置換|すり替え|捏造|射程|事実と推論|現状|弱さ|恐怖|引き受け|形から入る|プライド|承認/;

// 「事例013」のような番号(すべての回答で、その一文を消す)
const CASE_PATTERN = /事例\s*[0-9０-９]+/;

// 「Step 3」「ステップ2」のような番号(チェックポイントの部分だけで、その一文を消す)
const STEP_PATTERN = /(?:STEP|Step|step|ステップ)\s*[0-9０-９]+/;

// 記号 + 項目名(30文字以内、句読点なし) + コロン
const LABEL_PATTERN = new RegExp(
  `^(\\s*[${BULLET_CHARS}]\\s*)\\*{0,2}[^：:。、，,.\\n*]{1,30}\\*{0,2}[：:]\\*{0,2}\\s*`
);

// 上の形で、コロンの後ろに何もない行(内容は次の行にある)
const LABEL_ONLY_PATTERN = new RegExp(
  `^\\s*[${BULLET_CHARS}]\\s*\\*{0,2}[^：:。、，,.\\n*]{1,30}\\*{0,2}[：:]\\*{0,2}\\s*$`
);

// 見出し:
//   「●」で始まる短い1行(30文字以内、コロンや句点なし)
//   または「情報①」「まとめ」のように、それだけで1行になっている短い行
//   または、1行まるごと【】で囲まれた短い行(BRACKET_TAGS のタグを除く)
function isHeadingLine(line) {
  const text = line.trim();

  if (/^●[^：:。\n]{1,30}$/.test(text)) {
    return true;
  }

  // 英語の回答の見出し: 半角のかっこの [Step 0: Initial Intuitive Check] のような行
  if (/^\[\s*Step\s*[0-9０-９]+\s*[:：][^\]\n]{0,60}\]$/i.test(text)) {
    return true;
  }

  // 「情報①」「情報②」のような番号つきの見出し、または「まとめ」「結論」だけの行
  if (/^(情報\s*[①-⑳0-9０-９]+|まとめ|結論)$/.test(text)) {
    return true;
  }

  const bracket = text.match(/^【([^】\n]{1,40})】$/);

  return Boolean(bracket) && !BRACKET_TAGS.includes(bracket[1].trim());
}

// 1行の中から、パターンを含む一文を消す。中身が残らなければ null(行ごと消す)
function dropMatchingSentences(line, pattern) {
  if (!pattern.test(line)) {
    return line;
  }

  const bulletMatch = line.match(BULLET_RE);
  const sentences = line.match(/[^。]*。|[^。]+$/g) || [line];
  let kept = sentences.filter(s => !pattern.test(s)).join('');

  if (!kept.trim()) {
    return null;
  }

  if (bulletMatch && !BULLET_RE.test(kept)) {
    kept = bulletMatch[0] + kept.trimStart();
  }

  return kept;
}

function removeCaseNumbers(text) {
  const result = [];

  for (const line of text.split('\n')) {
    const kept = dropMatchingSentences(line, CASE_PATTERN);

    if (kept !== null) {
      result.push(kept);
    }
  }

  return result.join('\n');
}

// 行頭の「項目名：」や【タグ】を取り除く。中身が残らない行は null(行ごと消す)
function stripLabel(line) {
  if (BRACKET_TAGS.length > 0) {
    const tagPattern = new RegExp(
      `^(\\s*(?:[${BULLET_CHARS}]\\s*)?)【(?:${BRACKET_TAGS.join('|')})】\\s*`
    );
    const tagMatch = line.match(tagPattern);

    if (tagMatch) {
      const rest = line.slice(tagMatch[0].length);
      return rest.trim() ? tagMatch[1] + rest : null;
    }
  }

  const labelMatch = line.match(LABEL_PATTERN);

  if (labelMatch) {
    const rest = line.slice(labelMatch[0].length);
    return rest.trim() ? labelMatch[1] + rest : null;
  }

  return line;
}

// A の形: 見出しが3つ以上ある回答
function tidyHeadedAnswer(lines, headings, names) {
  const first = headings[0];
  const last = headings[headings.length - 1];
  const middle = new Set(headings.slice(1, -1));
  const result = [];
  let promoteIndented = false;

  lines.forEach((line, index) => {
    if (index === first) {
      result.push(names.checkpoint);
      return;
    }

    if (middle.has(index)) {
      return;
    }

    if (index === last) {
      result.push(names.final);
      return;
    }

    if (index > first && index < last) {
      // 見出しのあいだの区切り線(---)は消す
      if (/^\s*[-—_*]{3,}\s*$/.test(line)) {
        return;
      }

      const cleaned = stripLabel(line);

      // 項目名だけの行が消えたら、その下の字下げの行は、箇条書きにそろえる
      if (cleaned === null) {
        promoteIndented = true;
        return;
      }

      const current = dropMatchingSentences(cleaned, STEP_PATTERN);

      if (current === null) {
        return;
      }

      const isIndented =
        /^[\s　]+\S/.test(current) && !BULLET_RE.test(current);

      if (isIndented && (promoteIndented || current !== line)) {
        result.push('・' + current.trim());
        return;
      }

      if (!isIndented) {
        promoteIndented = false;
      }

      result.push(current);
      return;
    }

    result.push(line);
  });

  return result.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// B の形: 「・項目名：」だけの行が2つ以上ある回答。
// 項目名の行を消して、内容の行を箇条書きにする。最初の項目名の位置に、チェックポイントの見出しを入れる。
// 最後に「まとめ」「結論」の見出しがあれば final にし、なければ、項目の部分が終わったあとの文章の前に入れる。
// 該当しなければ null を返す。
function tidyLabelBlocks(lines, names) {
  let finalIndex = -1;

  lines.forEach((line, index) => {
    if (isHeadingLine(line) && FINAL_WORDS.test(line)) {
      finalIndex = index;
    }
  });

  const limit = finalIndex >= 0 ? finalIndex : lines.length;
  const labelIndexes = [];

  lines.forEach((line, index) => {
    if (index < limit && LABEL_ONLY_PATTERN.test(line)) {
      labelIndexes.push(index);
    }
  });

  if (labelIndexes.length < 2) {
    return null;
  }

  // 最後の見出しがない回答は、項目名らしい言葉を含むときだけ対象にする
  if (
    finalIndex < 0 &&
    !labelIndexes.some(index => LABEL_HINTS.test(lines[index]))
  ) {
    return null;
  }

  const first = labelIndexes[0];
  let regionEnd = finalIndex;
  let headingAt = finalIndex;

  if (finalIndex < 0) {
    // 最後の項目名の内容(次の空行まで)が、項目の部分の終わり
    regionEnd = labelIndexes[labelIndexes.length - 1] + 1;

    while (regionEnd < lines.length && lines[regionEnd].trim() !== '') {
      regionEnd += 1;
    }

    headingAt = regionEnd;

    while (headingAt < lines.length && lines[headingAt].trim() === '') {
      headingAt += 1;
    }

    if (headingAt >= lines.length) {
      headingAt = -1;
    }
  }

  const result = [];
  let pendingBullet = false;

  lines.forEach((line, index) => {
    if (index < first) {
      result.push(line);
      return;
    }

    if (index >= regionEnd) {
      if (index === finalIndex) {
        result.push(names.final);
        return;
      }

      if (index === headingAt) {
        result.push(names.final);
      }

      result.push(line);
      return;
    }

    if (LABEL_ONLY_PATTERN.test(line)) {
      if (index === first) {
        result.push(names.checkpoint);
      }

      pendingBullet = true;
      return;
    }

    const cleaned = stripLabel(line);

    if (cleaned === null) {
      pendingBullet = true;
      return;
    }

    const current = dropMatchingSentences(cleaned, STEP_PATTERN);

    if (current === null) {
      return;
    }

    if (!current.trim()) {
      result.push(current);
      return;
    }

    if (BULLET_RE.test(current)) {
      pendingBullet = false;
      result.push(current);
      return;
    }

    if (pendingBullet) {
      pendingBullet = false;
      result.push('・' + current.trim());
      return;
    }

    result.push(current);
  });

  return result.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ----- 回答の出だしの「モード名」と、その理由を消す -----
// モデルは、回答の一番最初に「会話モード」「検証モード」などと書くことがある。
// 書き方は2通り: 「会話モード」だけの行 / 「会話モード：理由…」のように、同じ行に理由が続く形。
// どちらも、回答の最初の行にあるときだけ消す(途中の文には触らない)。
const MODE_NAME =
  '(?:会話|分析|検証・非推論|検証|非推論)モード|' +
  '(?:Conversation|Conversational|Analysis|Analytical|Verification|Non-inferential)\\s+Mode';
const MODE_LINE_RE = new RegExp(
  `^[\\s【\\[(（「『*#]*(?:${MODE_NAME})[\\s】\\])）」』*]*(?:([：:])\\s*(.*))?$`,
  'i'
);

// モード名だけの行のあとに、「理由：…」で始まる段落が続く場合の、その段落の先頭
const MODE_REASON_RE =
  /^[\s・●*\-]*\**(?:このモードを選んだ|モードを選んだ|選んだ|判断した|判断の)?理由\**\s*[：:]/;

function removeLeadingModeLabel(text) {
  const lines = text.split('\n');
  let first = 0;

  while (first < lines.length && lines[first].trim() === '') {
    first += 1;
  }

  if (first >= lines.length) {
    return text;
  }

  const match = lines[first].match(MODE_LINE_RE);

  if (!match) {
    return text;
  }

  // 消す範囲の終わり(この行の次の位置)
  let end = first + 1;

  if (match[1]) {
    // 「会話モード：理由…」の形。理由が次の行へ続く場合もあるので、次の空行までを消す
    while (end < lines.length && lines[end].trim() !== '') {
      end += 1;
    }
  } else {
    // 「会話モード」だけの行。そのあとに「理由：…」で始まる段落があれば、それも消す
    let next = end;

    while (next < lines.length && lines[next].trim() === '') {
      next += 1;
    }

    if (next < lines.length && MODE_REASON_RE.test(lines[next])) {
      end = next;

      while (end < lines.length && lines[end].trim() !== '') {
        end += 1;
      }
    }
  }

  return lines.slice(end).join('\n').replace(/^\s*\n/, '').trimStart();
}

// 「情報① その出来事について」の「情報①」だけを消し、題材の部分は残す。
// 「情報①」だけの行は、ここでは触らない(下の見出しの整形が扱う)。
const INFO_NUMBER_RE =
  /^(\s*(?:[●・]\s*)?(?:#{1,6}\s*)?\*{0,2})\s*情報\s*[①-⑳0-9０-９]+\s*[：:.．、]?\s*/;

function removeInfoNumbers(text) {
  return text
    .split('\n')
    .map(line => {
      const match = line.match(INFO_NUMBER_RE);

      if (!match) {
        return line;
      }

      const rest = line.slice(match[0].length);

      // 番号のあとに、題材などの中身があるときだけ消す(「情報①」だけの行は、そのまま)
      return rest.replace(/\*/g, '').trim() ? match[1] + rest : line;
    })
    .join('\n');
}

// isJapanese: 質問に日本語が含まれるか(含まれなければ、見出しを英語にする)
function tidyAnswer(text, isJapanese) {
  if (typeof text !== 'string' || !text) {
    return text;
  }

  const names = isJapanese ? HEADINGS_JA : HEADINGS_EN;
  const lines = removeInfoNumbers(
    removeLeadingModeLabel(removeCaseNumbers(text))
  ).split('\n');
  const headings = [];

  lines.forEach((line, index) => {
    if (isHeadingLine(line)) {
      headings.push(index);
    }
  });

  if (headings.length >= 3) {
    return tidyHeadedAnswer(lines, headings, names);
  }

  const labelBlocks = tidyLabelBlocks(lines, names);

  return labelBlocks !== null ? labelBlocks : lines.join('\n');
}

// 画面に返す履歴(AIの回答だけ整える。保存されている履歴は変わらない)
// 見出しの言語は、その回答の直前の質問に日本語が含まれるかで決める。
function toDisplayHistory(history) {
  let lastUserText = '';

  return visibleHistory(history).map(item => {
    if (item?.role === 'user') {
      lastUserText = getText(item);
      return item;
    }

    if (item?.role !== 'model') {
      return item;
    }

    const isJapanese = JAPANESE_RE.test(lastUserText);
    const meta = item.appMetadata || {};
    const billedOutputTokens = getBilledOutputTokenCount(meta);
    const displayMetadata = Number.isFinite(billedOutputTokens)
      ? {
          ...meta,
          candidatesTokenCount: Number.isFinite(meta.candidatesTokenCount)
            ? meta.candidatesTokenCount
            : billedOutputTokens,
          thoughtsTokenCount: Number.isFinite(meta.thoughtsTokenCount)
            ? meta.thoughtsTokenCount
            : Math.max(
                0,
                billedOutputTokens - (
                  Number.isFinite(meta.candidatesTokenCount)
                    ? meta.candidatesTokenCount
                    : billedOutputTokens
                )
              ),
          billedOutputTokenCount: billedOutputTokens
        }
      : meta;

    return {
      ...item,
      appMetadata: displayMetadata,
      parts: (item.parts || []).map(part =>
        typeof part.text === 'string'
          ? { ...part, text: tidyAnswer(part.text, isJapanese) }
          : part
      )
    };
  });
}
// ===== 画面用の整形 終了 =====

async function parseResponse(response) {
  const raw = await response.text();

  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    throw new Error(
      `応答を読み取れませんでした: ${raw.slice(0, 300)}`
    );
  }
}

async function authenticate(req, url, key) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');

  if (!token) {
    const error = new Error('ログインが必要です。');
    error.status = 401;
    throw error;
  }

  const response = await fetch(`${url}/auth/v1/user`, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`
    }
  });

  const user = await parseResponse(response);

  if (!response.ok || !user?.id) {
    const error = new Error(
      'ログインの有効期限が切れています。再ログインしてください。'
    );
    error.status = 401;
    throw error;
  }

  return { token, user };
}

async function databaseRequest(url, key, path, token, options = {}) {
  const response = await fetch(`${url}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    }
  });

  const data = await parseResponse(response);

  if (!response.ok) {
    throw new Error(
      data?.message ||
      data?.error_description ||
      data?.hint ||
      'データベースへのアクセスに失敗しました。'
    );
  }

  return data;
}

async function getConversation(id, url, key, token) {
  const rows = await databaseRequest(
    url,
    key,
    `conversations?id=eq.${encodeURIComponent(id)}&select=*`,
    token
  );

  if (!rows?.length) {
    const error = new Error(
      '会話が見つからないか、アクセスできません。'
    );
    error.status = 404;
    throw error;
  }

  return rows[0];
}

async function createConversation(userId, url, key, token) {
  const rows = await databaseRequest(
    url,
    key,
    'conversations?select=*',
    token,
    {
      method: 'POST',
      headers: {
        Prefer: 'return=representation'
      },
      body: JSON.stringify({
        user_id: userId,
        title: '新しい会話',
        history: []
      })
    }
  );

  if (!rows?.length) {
    throw new Error('新しい会話を作成できませんでした。');
  }

  return rows[0];
}

async function updateConversation(
  id,
  url,
  key,
  token,
  history,
  title
) {
  const rows = await databaseRequest(
    url,
    key,
    `conversations?id=eq.${encodeURIComponent(id)}&select=id,title`,
    token,
    {
      method: 'PATCH',
      headers: {
        Prefer: 'return=representation'
      },
      body: JSON.stringify({
        history,
        title,
        updated_at: new Date().toISOString()
      })
    }
  );

  if (!rows?.length) {
    throw new Error('会話履歴を保存できませんでした。');
  }

  return rows[0];
}

async function deleteConversation(id, userId, url, key, token) {
  const rows = await databaseRequest(
    url,
    key,
    `conversations?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}&select=id`,
    token,
    {
      method: 'DELETE',
      headers: {
        Prefer: 'return=representation'
      }
    }
  );

  if (!rows?.length) {
    const error = new Error(
      '会話が見つからないか、削除する権限がありません。'
    );
    error.status = 404;
    throw error;
  }

  return true;
}

async function renameConversation(id, userId, title, url, key, token) {
  const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 80) : '';

  if (!cleanTitle) {
    const error = new Error('タイトルを入力してください。');
    error.status = 400;
    throw error;
  }

  const rows = await databaseRequest(
    url,
    key,
    `conversations?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(userId)}&select=id,title`,
    token,
    {
      method: 'PATCH',
      headers: {
        Prefer: 'return=representation'
      },
      body: JSON.stringify({
        title: cleanTitle,
        updated_at: new Date().toISOString()
      })
    }
  );

  if (!rows?.length) {
    const error = new Error(
      '会話が見つからないか、名前を変更する権限がありません。'
    );
    error.status = 404;
    throw error;
  }

  return rows[0];
}

// ----- Gateway 用の変換 -----
// Gemini 形式の contents(role: user / model、parts: [{text}])を、chat の messages に直す。
function toChatMessages(systemText, contents) {
  const messages = [];

  if (systemText) {
    messages.push({ role: 'system', content: systemText });
  }

  for (const item of contents) {
    messages.push({
      role: item.role === 'model' ? 'assistant' : 'user',
      content: (item.parts || []).map(part => part.text).join('\n')
    });
  }

  return messages;
}

function textFromChatContent(content) {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n');
  }

  return '';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({
      error: 'Method not allowed'
    });
  }

  const body = req.body || {};
  const action = body.action || 'chat';
  const { url, key } = getSupabaseConfig();

  // ブラウザに渡すSupabaseの公開情報とモデル選択肢
  if (action === 'config') {
    if (!url || !key) {
      return res.status(500).json({
        error: 'Supabaseの環境変数が設定されていません。',
        diagnostics: {
          supabaseUrlConfigured: Boolean(url),
          supabaseKeyConfigured: Boolean(key)
        }
      });
    }

    return res.status(200).json({
      supabaseUrl: url,
      supabaseKey: key,
      supabaseUrlConfigured: true,
      supabaseKeyConfigured: true,
      modelOptions: MODEL_OPTIONS,
      defaultModelId: DEFAULT_MODEL_ID,
      defaultThinkingLevel: DEFAULT_THINKING_LEVEL
    });
  }

  if (!url || !key) {
    return res.status(500).json({
      error: 'Supabaseの環境変数が設定されていません。',
      diagnostics: {
        supabaseUrlConfigured: Boolean(url),
        supabaseKeyConfigured: Boolean(key)
      }
    });
  }

  try {
    const { token, user } = await authenticate(req, url, key);

    // 会話一覧
    if (action === 'list') {
      const conversations = await databaseRequest(
        url,
        key,
        'conversations?select=id,title,created_at,updated_at&order=updated_at.desc',
        token
      );

      return res.status(200).json({ conversations });
    }

    // 新しい会話を作成
    if (action === 'new') {
      const conversation = await createConversation(
        user.id,
        url,
        key,
        token
      );

      return res.status(200).json({ conversation });
    }

    // 会話タイトルを変更
    if (action === 'rename') {
      if (!body.conversationId) {
        return res.status(400).json({
          error: '名前を変更する会話IDが指定されていません。'
        });
      }

      const conversation = await renameConversation(
        body.conversationId,
        user.id,
        body.title,
        url,
        key,
        token
      );

      return res.status(200).json({
        success: true,
        conversation
      });
    }

    // 会話を削除
    if (action === 'delete') {
      if (!body.conversationId) {
        return res.status(400).json({
          error: '削除する会話IDが指定されていません。'
        });
      }

      await deleteConversation(
        body.conversationId,
        user.id,
        url,
        key,
        token
      );

      return res.status(200).json({
        success: true,
        message: '会話を削除しました。'
      });
    }

    // 過去の会話を読み込む
    if (action === 'load') {
      if (!body.conversationId) {
        return res.status(400).json({
          error: '会話IDが指定されていません。'
        });
      }

      const conversation = await getConversation(
        body.conversationId,
        url,
        key,
        token
      );

      // 履歴の全文(追加プロトコルを含む)は、ブラウザに返さない
      const { history: storedHistory, ...conversationInfo } = conversation;

      return res.status(200).json({
        conversation: conversationInfo,
        displayHistory: toDisplayHistory(storedHistory),
        conversationMetrics: getConversationMetrics(storedHistory)
      });
    }

    // AIとの会話(Gemini または Gateway 経由のモデル)
    if (action === 'chat') {
      const message = body.message;

      if (!message || typeof message !== 'string') {
        return res.status(400).json({
          error: 'Message is required'
        });
      }

      // ブラウザから届いたモデル名・思考設定を許可リストで検証
      //   optionId : 画面用の名前(保存や表示に使う)
      //   modelId  : 実際に送るモデル名
      //   mode     : プロンプトに足す追加の文章の種類(easy / sharp / gemma / null)
      const { optionId, modelId, thinkingLevel, provider, mode } = getModelSettings(
        body.modelId,
        body.thinkingLevel
      );

      // 使う呼び出し先のキーがあるか
      if (provider === 'gateway') {
        if (!process.env.AI_GATEWAY_API_KEY) {
          return res.status(500).json({
            error: 'AI Gateway API key is not configured.'
          });
        }
      } else if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({
          error: 'Gemini API key is not configured.'
        });
      }

      let conversation;

      if (body.conversationId) {
        conversation = await getConversation(
          body.conversationId,
          url,
          key,
          token
        );
      } else {
        conversation = await createConversation(
          user.id,
          url,
          key,
          token
        );
      }

      // システム指示は、コア + 言語の一文(デモと同じ)。Gemini と Gateway で同じ文を使う。
      const corePrompt = readPrompt(CORE_FILE);
      const systemText = corePrompt + '\n\n' + LANGUAGE_RULE;
      const systemInstruction = { parts: [{ text: systemText }] };

      // 最初の隠しメッセージ(いま選ばれているモデルに合わせた追加プロトコル)
      const initialPrompt = buildInitialPrompt(provider, mode);

      async function askGemini(contents) {
        const apiUrl =
          `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent?key=${process.env.GEMINI_API_KEY}`;

        // アプリ独自の記録情報(appMetadata)はGemini APIへ送らない
        const apiContents = contents.map(item => ({
          role: item.role,
          parts: item.parts
        }));

        const startedAt = performance.now();

        const response = await fetch(apiUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            systemInstruction,
            contents: apiContents,
            generationConfig: {
              thinkingConfig: {
                thinkingLevel: thinkingLevel.toLowerCase()
              }
            }
          })
        });

        const data = await parseResponse(response);
        const elapsedMs = Math.round(performance.now() - startedAt);

        if (!response.ok) {
          throw new Error(
            data?.error?.message || 'Google API Error'
          );
        }

        const candidate = data.candidates?.[0];

        if (!candidate?.content?.parts) {
          throw new Error(
            'Geminiから有効な返答がありませんでした。'
          );
        }

        return {
          content: candidate.content,
          usageMetadata: data.usageMetadata || null,
          modelVersion: data.modelVersion || null,
          elapsedMs
        };
      }

      // Vercel AI Gateway(OpenAI互換)。デモ(api/demo.js)と同じ呼び方。
      // 戻り値は askGemini と同じ形(Gemini形式の content と usageMetadata)にそろえる。
      // そのため、保存される履歴の形は変わらず、途中でモデルを切り替えても読める。
      async function askGateway(contents) {
        // アプリ独自の記録情報(appMetadata)は送らない(toChatMessages が role と parts だけを使う)
        const startedAt = performance.now();
        let data;
        let response;

        try {
          response = await fetch(GATEWAY_URL, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${process.env.AI_GATEWAY_API_KEY}`
            },
            body: JSON.stringify({
              model: modelId,
              messages: toChatMessages(systemText, contents),
              max_tokens: GATEWAY_MAX_TOKENS,
              // 業者の固定: GATEWAY_PROVIDERS_ONLY に書いた業者にだけ送る
              providerOptions: {
                gateway: {
                  only: GATEWAY_PROVIDERS_ONLY
                }
              }
            }),
            signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS)
          });

          data = await parseResponse(response);
        } catch (error) {
          if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
            const timeoutError = new Error(
              `Gemma 4が${Math.round(GATEWAY_TIMEOUT_MS / 1000)}秒以内に返答しませんでした。`
            );
            timeoutError.status = 504;
            throw timeoutError;
          }

          throw error;
        }

        const elapsedMs = Math.round(performance.now() - startedAt);

        if (!response.ok) {
          throw new Error(
            data?.error?.message ||
            `AI Gatewayがエラーを返しました(${response.status})。`
          );
        }

        const text = textFromChatContent(data?.choices?.[0]?.message?.content);

        if (!text) {
          throw new Error('モデルから有効な返答がありませんでした。');
        }

        // OpenAI互換の数え方では、completion_tokens に思考(reasoning)のトークンが含まれることが多い。
        // reasoning_tokens が報告されていれば、出力から引いて、思考として別に数える。
        const usage = data?.usage || {};
        const reasoning = Number.isFinite(usage.completion_tokens_details?.reasoning_tokens)
          ? usage.completion_tokens_details.reasoning_tokens
          : 0;

        const usageMetadata = {
          promptTokenCount: Number.isFinite(usage.prompt_tokens)
            ? usage.prompt_tokens
            : undefined,
          candidatesTokenCount: Number.isFinite(usage.completion_tokens)
            ? Math.max(0, usage.completion_tokens - reasoning)
            : undefined,
          thoughtsTokenCount: reasoning,
          totalTokenCount: Number.isFinite(usage.total_tokens)
            ? usage.total_tokens
            : undefined
        };

        return {
          content: { role: 'model', parts: [{ text }] },
          usageMetadata,
          modelVersion: data?.model || null,
          elapsedMs
        };
      }

      function askModel(contents) {
        return provider === 'gateway'
          ? askGateway(contents)
          : askGemini(contents);
      }

      let history = Array.isArray(conversation.history)
        ? conversation.history
        : [];

      if (history.length === 0) {
        // 新しい会話: 隠しメッセージと固定の返事を入れる(AIは呼ばない)
        history = createSetupPair(initialPrompt);
      } else {
        // 既存の会話: 隠しメッセージを、いま選ばれているモデルの内容に作り直す。
        // これで、会話の途中でイージー・シャープ・Gemma 4 を切り替えても、次の質問から切り替わる。
        history = refreshSetupPair(history, initialPrompt);
      }

      history.push({
        role: 'user',
        parts: [{ text: message }]
      });

      // モデルに送るときだけ、最新の質問の末尾に言語の指示を足す(保存する履歴には入れない)
      const answerResult = await askModel(withLanguageSuffix(history));
      const aiReply = answerResult.content;

      const usage = answerResult.usageMetadata || {};
      const promptTokenCount = Number.isFinite(usage.promptTokenCount)
        ? usage.promptTokenCount
        : null;
      const candidatesTokenCount = Number.isFinite(usage.candidatesTokenCount)
        ? usage.candidatesTokenCount
        : null;
      const totalTokenCount = Number.isFinite(usage.totalTokenCount)
        ? usage.totalTokenCount
        : null;

      // thoughtsTokenCount はAPI応答で省略される場合がある。
      // totalTokenCount があれば差分から補い、なければ0として通常出力分を表示する。
      const thoughtsTokenCount = Number.isFinite(usage.thoughtsTokenCount)
        ? usage.thoughtsTokenCount
        : (
            Number.isFinite(totalTokenCount) &&
            Number.isFinite(promptTokenCount) &&
            Number.isFinite(candidatesTokenCount)
              ? Math.max(0, totalTokenCount - promptTokenCount - candidatesTokenCount)
              : 0
          );

      const billedOutputTokenCount = Number.isFinite(candidatesTokenCount)
        ? candidatesTokenCount + thoughtsTokenCount
        : (
            Number.isFinite(totalTokenCount) && Number.isFinite(promptTokenCount)
              ? Math.max(0, totalTokenCount - promptTokenCount)
              : null
          );

      // 回答ごとの測定値と実際に使ったモデル設定を保存
      // modelId は画面用の名前(イージーとシャープを区別するため)、apiModelId は実際に送ったモデル名
      aiReply.appMetadata = {
        elapsedMs: answerResult.elapsedMs,
        modelId: optionId,
        apiModelId: modelId,
        mode: mode || null,
        provider,
        modelVersion: answerResult.modelVersion,
        thinkingLevel: thinkingLevel || 'DEFAULT',
        promptTokenCount,
        candidatesTokenCount: Number.isFinite(candidatesTokenCount)
          ? candidatesTokenCount
          : billedOutputTokenCount,
        thoughtsTokenCount,
        billedOutputTokenCount,
        totalTokenCount,
        estimatedCostUsd: estimateCostUsd(modelId, {
          promptTokenCount,
          candidatesTokenCount: Number.isFinite(candidatesTokenCount)
            ? candidatesTokenCount
            : billedOutputTokenCount,
          thoughtsTokenCount,
          billedOutputTokenCount
        }),
        pricing: getModelPricing(modelId)
      };

      history.push(aiReply);

      let title = conversation.title;

      if (!title || title === '新しい会話') {
        title = message.replace(/\s+/g, ' ').slice(0, 40);

        if (message.length > 40) {
          title += '…';
        }
      }

      const saved = await updateConversation(
        conversation.id,
        url,
        key,
        token,
        history,
        title
      );

      return res.status(200).json({
        reply:
          tidyAnswer(getText(aiReply), JAPANESE_RE.test(message)) ||
          '返答が得られませんでした。',
        metrics: aiReply.appMetadata,
        conversationId: conversation.id,
        title: saved.title,
        displayHistory: toDisplayHistory(history),
        conversationMetrics: getConversationMetrics(history)
      });
    }

    return res.status(400).json({
      error: 'Unknown action'
    });

  } catch (error) {
    console.error('Chat API Error:', error);

    // プロンプトのファイルが見つからないとき(イージー用のファイルを置き忘れた場合など)
    if (error.code === 'ENOENT') {
      const fileName = String(error.path || '').split('/').pop();

      return res.status(500).json({
        error: `必要なプロンプトのファイルが見つかりません${fileName ? ': ' + fileName : ''}`
      });
    }

    return res.status(error.status || 500).json({
      error: error.message || 'Internal Server Error'
    });
  }
}
