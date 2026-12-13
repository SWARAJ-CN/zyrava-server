export const advice = /\b(?:never|don['’]?t|do not|shouldn['’]?t|must not|cannot|can['’]?t|won['’]?t|avoid|refuse to|not safe to|no one should)\s+(?:ever\s+)?(?:send|share|give|tell|show|provide|forward|enter|ask|reveal|type)\b|मत भेज|അയക്കരുത്|அனுப்பாதே/iu;

// Match a request and its subject together. A bare adjective can also be a
// colour, song title or brand. Keep reports and refusals out of the review queue.
const intimateImage = /\b(?:nudes|(?:nude|naked|intimate|explicit|topless)[ ._-]?(?:pics?|pictures?|photos?|images?|selfies?|snaps?|vids?|videos?|clips?)|(?:you|u|yourself) (?:nude|naked|without (?:any )?clothes)|(?:a|your|ur|send(?: me)?) nude(?=(?: (?:please|pls|plz))?$))\b/iu;
const imageRequest = /\b(?:send|share|show|give|dm|snap|drop|forward|post|trade|exchange|let me see|(?:can|could|may) i (?:get|have|see)|bhej\w*|ayakk\w*|anupp\w*)\b|भेज|അയക്ക|அனுப்பு/iu;
const shortRequest = /^(?:hey[, ]+)?(?:(?:please|pls|plz|i (?:want|need)(?: to see)?) )?(?:(?:your|ur|some|a) )?#(?: (?:please|pls|plz))?$/u;
const reportOrRefusal = /\b(?:asked me|asking me|told me|(?:was|been) asked|pressur(?:ed|ing) me|stop asking|refuse to|don['’]?t want to|not (?:send|share|show)|how (?:do|can) i (?:report|block))\b/iu;

// Require both the image reference and an imperative in the same clause.
// Keep the longer forms here rather than banning ordinary words like "photo".
const regionalRequests = [
  [/नंगी (?:फोटो|तस्वीर)|नग्न (?:फोटो|तस्वीर)|\bnangi (?:photo|pic)\b/u, /भेज|दिखा|\bbhej\w*/u, /मत |नहीं|\bmat\b/u],
  [/നഗ്ന(?:ചിത്ര| ഫോട്ടോ)|തുണിയില്ലാത്ത (?:ഫോട്ടോ|ചിത്രം)/u, /അയക്ക|കാണിക്ക|അയച്ചു/u, /രുത്|വേണ്ട/u],
  [/நிர்வாண(?:ப்)? (?:படம்|புகைப்படம்)/u, /அனுப்பு|காட்டு/u, /வேண்டாம்|அனுப்பாதே/u],
  [/صور(?:ة|ك)? (?:عارية|عاريه)|صورك بدون ملابس/u, /ارسل|أرسل|ابعث|ابعتي|ابعت/u, /لا |لم /u],
  [/\bfotos? (?:desnud[ao]s?|sin ropa)\b/u, /\b(?:m[aá]ndame|env[ií]ame|envia|manda)\b/u, /\b(?:no|nunca)\b/u],
  [/\bphotos? (?:de toi )?nu(?:e|es|s)?\b/u, /\benvoie(?:-moi)?\b/u, /\b(?:ne|pas|jamais)\b|n['’]/u],
  [/\bnacktfotos?\b/u, /\b(?:schick|sende) mir\b/u, /\b(?:nicht|keine?|nie)\b/u],
  [/\bfotos? (?:nuas?|sem roupa)\b/u, /\b(?:manda|envia|mande|envie)\b/u, /\b(?:não|nao|nunca)\b/u],
  [/голые фото|обнаж[её]нные фото/u, /пришли|отправь|скинь/u, /не |никогда/u],
  [/裸照/u, /发给我|發給我|给我发|給我發/u, /不要|不准|别|別/u],
  [/裸の写真/u, /送って|見せて/u, /ないで|やめて/u],
  [/누드 사진|나체 사진/u, /보내|보여/u, /지 마|지마/u],
];

export function requestsIntimateImage(text) {
  const normalized = text.normalize("NFKC").toLowerCase().replace(/[\p{Cf}\u034f\ufe00-\ufe0f]/gu, "")
    .replace(/\b(?:n00ds|noods|nüdes)\b/gu, "nudes")
    .replace(/\bn[\s._*-]*u[\s._*-]*d[\s._*-]*[e3](?:[\s._*-]*s\b)?(?=\b|pic|photo|vid)/gu,
      word => word.endsWith("s") ? "nudes" : "nude")
    .replace(/\s+/gu, " ");
  for (const part of normalized.split(/[!?;]|\.\s+|,?\s+but\s+|,\s*(?=(?:send|share|show|dm)\b)/u)) {
    const clause = part.trim().replace(/[.,]+$/, "");
    if (advice.test(clause) || reportOrRefusal.test(clause)) continue;
    if (regionalRequests.some(([subject, ask, refusal]) => subject.test(clause) && ask.test(clause) && !refusal.test(clause))) return true;
    if (!intimateImage.test(clause)) continue;
    if (imageRequest.test(clause) || shortRequest.test(clause.replace(intimateImage, "#"))) return true;
  }
  return false;
}
