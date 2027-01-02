// What a request says about the length of its answer, for the estimators of task "answer_tokens". Plain ES module with no imports: training
// (through ml/length/export.mjs), the gateway and the tests all call this file, so training and serving cannot drift apart.
//
//   promptFeatures('p1', {prompt, inputTokens, maxTokens}) -> number[]
//
// Only what is known when the request arrives. The cost is bounded: of a long prompt only the beginning and the end are read, where the
// request itself stands; the document in between counts only through its size. Nothing here returns or keeps any text.
const HEAD = 500, TAIL = 400, WHOLE = 1200;
export const HASHED = 64;

// The part in which the request is expected, in lower case.
export const askOf = prompt => (prompt.length <= WHOLE ? prompt : prompt.slice(0, HEAD) + '\n' + prompt.slice(-TAIL)).toLowerCase();

const has = re => (a) => re.test(a) ? 1 : 0;
// Words of a request in English, with the most common ones in Spanish, French and German.
const SIGNS = {
  only: has(/\b(only|just the|nothing else|no explanation|no commentary|nothing but|solo|sólo|solamente|seulement|uniquement|nur)\b/),
  one: has(/\b(one|single|a) (short )?(word|number|sentence|line|phrase|headline|title|label|tag|name|category)\b|\bin a word\b|\byes or no\b|una (sola )?(frase|palabra)|une (seule )?phrase|un mot|einem satz|ein wort/),
  brief: has(/\b(brief|briefly|short|quick|quickly|concise|in a few words|tl;?dr|breve|brève|bref|kurz)\b/),
  label: has(/\b(classify|label|tag|category|categori[sz]e|sentiment|which of|exactly one of|triage|rate|score)\b/),
  fact: has(/\b(who|when|where|how (many|much|old|long|far|big)|what(?:'s| is| was)? the (name|date|number|price|total|amount|capital|address|deadline)|which|what (date|day|time|year|number)|cuánt\w*|cuándo|combien|quand|wann|wie viel\w*|wer)\b/),
  json: has(/\bjson\b|\byaml\b|\bcsv\b|\bkeys?:/),
  list: has(/\b(list|bullets?|bullet points|items|ideas|names|suggest|suggestions|brainstorm|options|examples|steps|lista|liste|ideen|idées)\b/),
  explain: has(/\b(explain|how (do|does|can|would|to)|why|what (is|are|does)|describe|tell me about|understand|explica|explique|expliquer|erklär\w*|warum|pourquoi|por qué)\b/),
  write: has(/\b(write|essay|story|article|blog|letter|speech|report|guide|plan|proposal|draft|poem|script|program|tutorial|faq|itinerary|recipe|escribe|écris|rédige|schreib\w*)\b/),
  change: has(/\b(rewrite|rephrase|reword|translate|correct|proofread|edit|make (this|it)|convert|turn (this|the)|improve|fix|traduc\w*|traduis\w*|übersetz\w*)\b/),
  whole: has(/\b(whole|entire|full|complete|all of|every|everything|each|nothing is lost|line by line)\b/),
  deep: has(/\b(thorough\w*|detail\w*|in depth|comprehensive|extensive\w*|step by step|ausführlich|détaill\w*|en détail|en detalle|detallad\w*|pros and cons|compare|for and against)\b/),
  gist: has(/\b(summari[sz]e|summary|gist|main points|key points|takeaways?|in short|what do i need to know|resum\w*|résum\w*|zusammenfass\w*|points principaux)\b/),
  code: has(/```|\bfunction\b|\bdef \w+\(|=>|\bconst \w+ =|\bclass \w+|\b(python|javascript|typescript|java|sql|html|css|bash|regex|rust|golang|c\+\+)\b/),
  chat: has(/\b(pretend|you are|you're|act as|roleplay|let's|imagine)\b/),
};
// A wished length in words. "a 150 word note", "about 200 words", "in 3 sentences", "two paragraphs".
const COUNT = {one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, a: 1, an: 1};
const UNIT = [[/word|wort|worte|wörter|palabra|mot/, 1], [/sentence|satz|sätze|frase|phrase/, 18], [/line|zeile/, 12], [/bullet|point|item|idea|name|tip|step|question|example|reason/, 15], [/paragraph|absatz|absätze/, 80], [/page|seite/, 400]];
export function wishedWords(ask) {
  let most = 0;
  for (const m of ask.matchAll(/\b(\d{1,4}|one|two|three|four|five|six|seven|eight|nine|ten)[\s-]+(?:\w+[\s-]+)?(words?|w[oö]rte?r?|palabras?|mots?|sentences?|s[aä]tze?n?|frases?|phrases?|lines?|zeilen?|bullets?|points?|items?|ideas?|names?|tips?|steps?|questions?|examples?|reasons?|paragraphs?|abs[aä]tze?|pages?|seiten?)\b/g)) {
    const n = COUNT[m[1]] ?? Number(m[1]), unit = UNIT.find(([re]) => re.test(m[2]));
    if (unit && n > 0 && n <= 5000) most = Math.max(most, Math.min(5000, n * unit[1]));
  }
  return most;
}
const logSize = n => Math.log(Math.max(1, n));

const P1 = ['log_input', 'log_limit', ...Object.keys(SIGNS), 'questions', 'wished', 'log_wished', 'log_ask', 'long_prompt', 'change_x_input', 'whole_x_input', 'gist_x_input'];
export const PROMPT_FEATURES = {
  p1: {names: P1, groups: {length: [0], limit: [1], words: P1.map((_, i) => i).slice(2)}},
  h1: {names: ['log_input', 'log_limit', ...Array.from({length: HASHED}, (_, i) => 'word_' + i)], groups: {length: [0], limit: [1], words: Array.from({length: HASHED}, (_, i) => i + 2)}},
};

// FNV-1a, 32 bit.
const hash = s => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0; return h; };

export function promptFeatures(version, {prompt, inputTokens, maxTokens = null}) {
  if (typeof prompt !== 'string' || !prompt) throw new Error('there is no prompt to read');
  if (!Number.isFinite(inputTokens) || inputTokens < 1) throw new Error('inputTokens must be a positive number');
  const ask = askOf(prompt), input = logSize(inputTokens), limit = logSize(Math.min(4096, maxTokens ?? 1024));
  if (version === 'p1') {
    const s = Object.values(SIGNS).map(f => f(ask)), sign = Object.fromEntries(Object.keys(SIGNS).map((k, i) => [k, s[i]])), wish = wishedWords(ask);
    return [input, limit, ...s, Math.log1p(Math.min(20, ask.split('?').length - 1)), wish ? 1 : 0, wish ? Math.log(wish) : 0, Math.log1p(ask.length), prompt.length > WHOLE ? 1 : 0,
      sign.change * input, sign.whole * input, sign.gist * input];
  }
  if (version === 'h1') {
    const v = Array(HASHED).fill(0); for (const w of new Set(ask.match(/[\p{L}\d']+/gu) ?? [])) v[hash(w) % HASHED] += hash('sign ' + w) & 1 ? 1 : -1;
    return [input, limit, ...v];
  }
  throw new Error('Unknown feature version ' + version);
}
