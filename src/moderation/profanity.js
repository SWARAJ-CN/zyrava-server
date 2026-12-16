import { termsByLanguage } from "./profanity-terms.js";

// Only use these strings for comparison. Keep Indic vowel signs and viramas.
function normalize(text) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/[\p{Cf}\u034f\u0640\u064b-\u065f\u0670\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/gu, "")
    .replace(/[يى]/gu, "ی").replace(/ك/gu, "ک");
}

const words = new Set();
const phrases = new Set();
const phraseStarts = new Set();
const prefixes = new Set();
const embedded = new Set(["മൈരേ", "തായോളി", "मादरचोद", "बहनचोद", "புண்டை"]);
const runs = /(\p{L})\1+/gu;
const collapse = value => value.replace(runs, "$1");
const repeatedWords = new Set();
let maxParts = 1;
let maxLength = 0;

// Build once per process / browser module. Limit lookahead to dictionary
// prefixes instead of joining an entire message or constructing a giant regex.
for (const [language, list] of Object.entries(termsByLanguage)) {
  for (const term of normalize(list).trim().split(/\s+/u)) {
    if (term.includes("-")) {
      phrases.add(collapse(term));
      phraseStarts.add(collapse(term.split("-")[0]));
      // A single unbroken threat has no token boundaries to match.
      if (term.length >= 9) words.add(term.replaceAll("-", ""));
      maxParts = Math.max(maxParts, term.split("-").length);
      continue;
    }
    words.add(term);
    maxLength = Math.max(maxLength, term.length);
    const single = collapse(term);
    if (single.length >= 4) repeatedWords.add(single);
    for (let i = 1; i < single.length; i++) prefixes.add(single.slice(0, i));
    if (["zh", "ja", "ko", "th"].includes(language) && /[^\x00-\x7F]/u.test(term)
        && (term.length >= 3 || ["傻逼", "傻屄", "混蛋", "씨발", "씨팔"].includes(term))) {
      embedded.add(term);
    }
  }
}

const substitutions = {
  "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b",
  "@": "a", "$": "s", "!": "i", "|": "i",
  // Visually similar Cyrillic and Greek characters in otherwise Latin text.
  "а": "a", "е": "e", "і": "i", "о": "o", "р": "p", "с": "c", "ѕ": "s",
  "х": "x", "у": "y", "к": "k", "υ": "u", "ο": "o", "ι": "i", "α": "a",
};

function isWord(token) {
  if (words.has(token)) return true;
  if (!/(\p{L})\1/u.test(token)) return false;
  const single = collapse(token);
  return words.has(single) || repeatedWords.has(single);
}

function exception(tokens, i) {
  const prev = tokens[i - 1]?.[0];
  const next = tokens[i + 1]?.[0];
  switch (tokens[i][0]) {
    case "myr": return [prev, next].some(part => /^\d+$/u.test(part));
    case "myra": return ["and", "hi", "hello", "dear", "with"].includes(prev)
      || ["is", "was", "has", "s", "and"].includes(next);
    case "poor": return ["sound", "signal", "audio", "connection", "network", "quality", "internet"].includes(next);
    case "maire": return ["le", "la", "un", "une", "du"].includes(prev);
    case "retard": return ["en", "de", "du"].includes(prev);
    case "laude": return prev === "cum";
    case "kill": return ["not", "dont", "t", "never"].includes(prev);
    case "kys": return ["et", "dit", "mig", "mange"].includes(prev) || tokens[i + 1]?.[0] === "mig";
    default: return false;
  }
}

// Reassembling arbitrary short words would flag "put a song on" as "puta".
const splitWords = new Set(["fuck", "fuk", "shit", "cunt", "bitch", "myre", "myru", "punda"]);
function scan(text) {
  const tokens = Array.from(text.matchAll(/[\p{L}\p{M}\p{N}]+/gu));
  const parts = tokens.map(token => collapse(token[0]));
  for (let i = 0; i < tokens.length; i++) {
    const first = tokens[i][0];
    const start = tokens[i].index;
    const range = j => ({ start, end: tokens[j].index + tokens[j][0].length });
    if (!exception(tokens, i)) {
      if (isWord(first)) return range(i);
      // Code-switching often joins Latin slang directly to a local script.
      if (/[a-z]/u.test(first) && /[\p{Script=Malayalam}\p{Script=Tamil}\p{Script=Devanagari}\p{Script=Kannada}\p{Script=Telugu}\p{Script=Bengali}\p{Script=Han}\p{Script=Arabic}]/u.test(first)) {
        for (const part of first.matchAll(/[a-z]{4,}/gu)) {
          if (isWord(part[0])) return { start: start + part.index, end: start + part.index + part[0].length };
        }
      }
      if (phraseStarts.has(parts[i])) {
        let phrase = parts[i];
        for (let j = i + 1; j < Math.min(tokens.length, i + maxParts); j++) {
          phrase += "-" + parts[j];
          if (phrases.has(phrase)) return range(j);
        }
      }
    }
    let joined = parts[i];
    let singles = first.length === 1;
    let spaced = false;
    let lastMatch = null;
    for (let j = i + 1; j < Math.min(tokens.length, i + maxLength + 4) && joined.length < maxLength && prefixes.has(joined); j++) {
      const prior = tokens[j - 1];
      spaced ||= /\s/u.test(text.slice(prior.index + prior[0].length, tokens[j].index));
      singles &&= tokens[j][0].length === 1;
      const next = parts[j];
      joined += joined.endsWith(next[0]) ? next.slice(1) : next;
      if ((!spaced || singles || joined.length >= 6 || splitWords.has(joined)) && (words.has(joined) || repeatedWords.has(joined))) lastMatch = range(j);
    }
    if (lastMatch) return lastMatch;
  }
  // Continuous scripts only use selected distinctive expressions.
  if (/[^\x00-\x7F]/u.test(text)) {
    for (const term of embedded) {
      const start = text.indexOf(term);
      if (start >= 0) return { start, end: start + term.length };
    }
  }
  return null;
}

function findMatch(text) {
  const match = scan(text);
  if (match) return match;
  const masked = /(?<![\p{L}\p{M}\p{N}])(?:f[*@#_]+c?k(?:ing|er|ers|ed|s)?|sh[*@#_]+t|b[*@#_]+t?ch(?:es)?|c[*@#_]+nt)(?![\p{L}\p{M}\p{N}])/u.exec(text);
  if (masked) return { start: masked.index, end: masked.index + masked[0].length };

  if (!/[^a-z\s]/u.test(text)) return null;
  const folded = text
    .replace(/\p{Script=Latin}\p{M}*/gu, s => s.normalize("NFD").replace(/\p{M}/gu, ""))
    .replace(/[a-z0134578@$!|аеіорсѕхукυοια]+/gu, token => {
      if (!/[a-z]/u.test(token) && token.length > 1) return token;
      return token.replace(/[0134578@$|аеіорсѕхукυοια]|(?<=[a-z])!(?=[a-z])/gu, ch => substitutions[ch]);
    });
  if (folded === text) return null;
  const result = scan(folded);
  return result && folded.length !== text.length ? { start: 0, end: 0 } : result;
}

// Textarea selection offsets are UTF-16 indices. With a length-changing
// normalization only signal the issue, never highlight unrelated characters.
export function findProfanity(raw) {
  const text = normalize(raw);
  const match = findMatch(text);
  if (!match) return null;
  return raw.length === text.length ? match : { start: 0, end: 0 };
}

export function containsProfanity(raw) {
  return !!findProfanity(raw);
}
