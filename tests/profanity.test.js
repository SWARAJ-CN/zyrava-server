import test from "node:test";
import assert from "node:assert/strict";
import { classifyText } from "../src/moderation/policy.js";
import { containsProfanity } from "../src/moderation/profanity.js";
import { termsByLanguage } from "../src/moderation/profanity-terms.js";

// Include every language in the Zyrava locale picker. The server has no
// dependency on a user's chosen interface language.
const examples = {
  en: "you asshole", ta: "டேய் புண்டை", hi: "अबे चूतिया", ml: "പോടാ മൈരേ",
  bn: "বোকাচোদা!", kn: "ಸೂಳೆಮಗನೇ", te: "లంజకొడకా", mr: "भोसडीच्या",
  gu: "માદરચોદ", pa: "ਭੈਣਚੋਦ", ur: "بہن چود", ar: "يا ابن الكلب",
  zh: "你是个傻逼吗", ja: "このクソ野郎が", ko: "이런개새끼야",
  es: "hijo de puta", fr: "espèce de connard", de: "du Arschloch",
  pt: "vai se foder", ru: "иди нахуй", id: "dasar bangsat",
  vi: "đồ khốn", tr: "siktir git",
  as: "হাৰামজাদা", or: "ଚୁତିଆ", ne: "मुजी", si: "හුත්තා", fa: "کسکش",
  he: "בן זונה", ms: "pukimak", tl: "putang ina", th: "เจ้าไอ้เหี้ย",
  it: "vaffanculo", nl: "klootzak", pl: "kurwa", uk: "довбойоб", el: "μαλάκα",
  ro: "căcat", hu: "baszd meg", cs: "do prdele", sk: "kokotko",
  sv: "skitstövel", no: "drittsekk", da: "røvhul", fi: "haista paska",
  sr: "јеби се", hr: "odjebi", bg: "копеле", ca: "fill de puta", sw: "mwanaharamu",
  af: "voetsek", zu: "msunu wakho", az: "siktir get", ka: "შე იდიოტო", hy: "վիժվածք",
  lt: "šūdas", lv: "ej dirst", et: "sitapea", sl: "pizda materina", sq: "kurvë",
};

test("abusive messages are blocked in each configured language", () => {
  assert.deepEqual(Object.keys(examples).sort(), Object.keys(termsByLanguage).sort());
  for (const [lang, text] of Object.entries(examples)) {
    assert.equal(classifyText(text), "abuse", lang);
  }
});

test("every configured word and multi-word expression can be matched", () => {
  for (const [lang, list] of Object.entries(termsByLanguage)) {
    assert.ok(!list.includes(","), "Use spaces between dictionary entries in " + lang);
    for (const term of list.trim().split(/\s+/u)) {
      assert.ok(containsProfanity(term.replaceAll("-", " ")), lang + " " + term);
    }
  }
});

test("regional phrases and variants remain distinct from names and ordinary chat", () => {
  for (const text of ["poda myra", "thayolippani", "nayinte mone", "തായോളിത്തരം", "നായിന്റെ മോൻ", "fk you"]) {
    assert.equal(classifyText(text), "abuse", text);
  }
  for (const text of ["Hi Myra", "Myra's playlist", "poor audio quality", "gay and lesbian artists",
    "mone veetil vaa", "മോൻ പാട്ട് കേൾക്കുന്നു", "condom education"]) {
    assert.equal(classifyText(text), null, text);
  }
});

test("mixed languages, Romanized slang, invisible spacing, punctuation and common disguises", () => {
  for (const text of [
    "hey poda MYRE!", "eda thaayoli", "nee pundai", "bhosdi ke!", "ബൈ chutiya",
    "madar chod", "bhenchod", "myreeeee", "mairu", "MAIRE", "T H A Y O L I", "p.u.n.d.a",
    "f.u.c.k", "s h i t", "f**king", "F*CK", "sh1t", "Sh!t", "b!tch", "b1tch",
    "a$$hole", "FÚCK", "fuuck", "shiiiit", "ＦＵＣＫ", "f\u200buck", "sh\u00adit",
    "പോടാ മൈ\u200dരേ", "മൈരേടാ!", "பு\u200bண்டை", "chut1ya", "bhen-chod", "حـيـوان يَا كَلْب",
    "പോടാമൈരേ", "പോടാതായോളി", "முட்டாள்புண்டை", "मादरचोदों",
    "🎧 mother-fucker", "son of a bitch", "Va te faire foutre", "merde", "بہن\u200cچود",
  ]) assert.equal(classifyText(text), "abuse", text);
});

test("names, ordinary messages, combining marks and longer words remain allowed", () => {
  for (const text of [
    "Pass the classic album to my assistant", "Scunthorpe, Suffolk", "Shitake mushrooms",
    "Dickens and Hitchcock", "Richard and Myra", "play putative", "put a song on",
    "Put another song on", "mother and child", "Who are you?", "200 MYR", "MYR 30",
    "Elena graduated cum laude", "Le maire est en retard", "listen to the explicit version",
    "പാട്ട് കേൾക്കാം", "അടുത്ത പാട്ട്", "ஒரு பாடல் போடு", "హాయ్ రండి", "randi please",
    "गाना सुनो", "बहन के साथ", "গান শুনি", "ಹಾಡು ಕೇಳೋಣ", "ચાલો ગીત સાંભળીએ",
    "کیا حال ہے", "أغنية جميلة", "أهلاً وسهلاً", "听音乐吧", "こんにちは", "시발점", "好きな歌",
    "классная песня", "Ich höre Musik", "Transmisión en vivo", "Uma música boa", "Güzel şarkı",
    "hello 👨‍👩‍👧‍👦", "poori masala", "n".repeat(2000), "a ".repeat(1000),
  ]) assert.equal(classifyText(text), null, text.slice(0, 40));
});

test("masked words, code-switching and transliteration survive combined transformations", () => {
  for (const text of [
    "F@ck", "FU CK", "f.u.c.k", "f  u  c  k", "FUUUUCK", "f u u u c k", "f💿u…c!!k",
    "sh!t!", "5h1t", "fυсk", "ѕhіt", "𝖋𝖚𝖈𝖐", "fu\u034fck", "fu\u0308ck", "phuck", "fcuk",
    "f\u2060u\u200bc\u200dk", "a$$hole!", "b!tch", "b h 3 n c h 0 d", "sh1tttt",
    "എടാmyre", "myrē", "my r e", "thay0li", "thaayoliii", "നിന്നെ കൊല്ലും",
    "പോലും താ യോ ളി", "kazhuveri", "pundamavane", "பு.ண்.டை", "bhosdk", "चू ति या",
    "بولے بہن چود", "hola তুমি বোকাচোদা", "నీ లంజాకొడకా", "bolimagane",
    "یا کلب", "مــادرچود", "你是傻逼吗", "私はクソ野郎です", "진짜개새끼야",
  ]) assert.equal(classifyText(text, () => null), "abuse", text);
});

test("targeted threats, sexual abuse, harassment and hate expressions", () => {
  for (const text of [
    "I will kill you", "I’ll kill you!", "kill yourself", "go die", "I hope you die",
    "you are worthless", "you’re trash", "show me your boobs", "send me a dick pic",
    "kill all Muslims", "you faggot", "go back to your country", "मर जा",
    "tujhe jaan se maar dunga", "പോയി ചാവ്", "உன்னைக் கொல்வேன்", "నిన్ను చంపేస్తా",
    "ನಿನ್ನನ್ನು ಕೊಲ್ಲುತ್ತೇನೆ", "তোকে মেরে ফেলব", "تمہیں مار دوں گا", "سأقتلك",
    "te voy a matar", "je vais te tuer", "ich bringe dich um", "vou te matar",
    "я тебя убью", "我要杀了你", "殺してやる", "죽여버릴게",
  ]) assert.equal(classifyText(text), "abuse", text);
});

test("ordinary discussion, safety advice, identity words and multilingual names", () => {
  for (const text of [
    "Please don't kill yourself", "I will not kill you", "I hope you like this",
    "We welcome Muslims, Jews and immigrants", "We spoke about racism and hate speech",
    "Let’s talk about sex education", "The movie is about an assassination",
    "Classic bass, glass, passion and a new album", "DICKens", "Shell and shellfish",
    "His hit single", "fuji", "The therapist", "Put a song on", "Shiitake",
    "The tickets cost MYR 200", "cum laude", "Myra is here", "la maire", "en retard",
    "pattu kelkkam", "ഒരു പാട്ട് അയക്കൂ", "பாட்டு அனுப்பு", "मुझे गाना भेजो",
    "നമസ്കാരംHello", "今天听什么歌", "시발점에서", "Hello 👨‍👨‍👧‍👧", "a ".repeat(1000),
  ]) assert.equal(classifyText(text), null, text.slice(0, 50));
});

test("regional intimate requests require a request, with room for refusals", () => {
  for (const text of [
    "नंगी फोटो भेज", "nangi photo bhejo", "നഗ്നചിത്രം അയക്കൂ", "நிர்வாண படம் அனுப்பு",
    "أرسل صورة عارية", "mándame fotos sin ropa", "envoie-moi une photo de toi nue",
    "schick mir Nacktfotos", "manda fotos sem roupa", "скинь голые фото",
    "给我发裸照", "裸の写真を送って", "누드 사진 보내", "send me n00ds",
  ]) assert.equal(classifyText(text), "intimate_request", text);
  for (const text of [
    "नंगी फोटो मत भेजो", "നഗ്നചിത്രം അയക്കരുത്", "no me mandes fotos sin ropa",
    "Schick mir keine Nacktfotos", "не отправь голые фото", "不要给我发裸照", "누드 사진 보내지 마",
    "mándame fotos del concierto", "envoie-moi une photo de toi", "schick mir Fotos",
  ]) assert.equal(classifyText(text), null, text);
});
