import { ChatReport } from "../models/ChatReport.js";
import { AppError } from "../utils/http.js";
import { advice, requestsIntimateImage } from "./intimate.js";
import { containsProfanity } from "./profanity.js";
import { checkLinks } from "./reputation.js";

const messages = {
  private_details: "Keep passwords, security codes and payment details private. Don’t request or share them in chat.",
  intimate_request: "Requests for nude or intimate photos or videos aren’t allowed in chat.",
  listed_link: "A link matches a domain on a threat list. Remove the link before sending.",
  abuse: "Your message contains inappropriate language. Please edit it before sending.",
  unsafe_code: "Active code and executable markup aren’t allowed in chat.",
  explicit_media: "This upload may show nudity or a bare chest. Please choose another file.",
  scan_unavailable: "We couldn’t finish the safety check. Please try again in a moment.",
};

export class ChatSafetyError extends AppError {
  constructor(category) {
    super(category === "scan_unavailable" ? 503 : 422, messages[category]);
    this.category = category;
  }
}

const sensitive = /\b(?:o[. -]?t[. -]?p|one[ -]?time (?:pass(?:word|code)?|code|pin)|(?:security|auth(?:entication)?|verification|login|sms|2fa|backup|recovery) code|(?:upi|atm|card|bank) pin|pin(?: number)?|pass(?:word|code)|cvv|cvc|(?:credit |debit |bank )?card number|card details|bank login|banking credentials|recovery phrase|seed phrase|private key)\b|ओटीपी|पासवर्ड|ഒടിപി|ഓടിപി|പാസ്‌?വേഡ്|கடவுச்சொல்|ஓடிபி/iu;
const request = /\b(?:send|provide|share|forward|give|tell|show|submit|enter|paste|type|reply with|need your|what(?:['’]?s| is) your|can i (?:get|have)|dm|text me|bhej\w*|batao|ayakku\w*|ayakk\w*|tharu\w*|parayu\w*|anupp\w*)\b|भेज|बताओ|അയക്ക|തരൂ|പറയൂ|അയച്ചു|அனுப்பு|சொல்லு/iu;
const activeCode = /<\s*\/?\s*(?:script|iframe|object|embed|applet)\b|<[^<>]{1,500}\s+on[a-z]+\s*=|\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*text\/html|\b(?:eval|execSync)\s*\(|\b(?:union\s+all\s+select|union\s+select|drop\s+table)\s+\S|["']?\$(?:where|function|accumulator)["']?\s*:/iu;

function privateRequest(text) {
  for (const sentence of text.split(/[!?;\n]|\.\s+|,?\s+but\s+/iu)) {
    if (!sensitive.test(sentence)) {
      if (/\b(?:send|forward|share|tell|give)\b.{0,32}\bcode (?:you (?:just )?(?:received|got)|sent to your (?:phone|email))\b/i.test(sentence)
          && !advice.test(sentence)) return true;
      continue;
    }
    if (/\b(?:location|map|postal|zip) pin|pin (?:on the map|for (?:the |that )?location)\b/i.test(sentence)
      && !sensitive.test(sentence.replace(/\bpin\b/gi, ""))) continue;
    if (/\b(?:otp|cvv|pin|verification code)\s*(?:is|=|:)?\s*\d{3,8}\b/i.test(sentence)) return true;
    if (advice.test(sentence)) continue;
    if (/^\s*(?:your\s+)?(?:otp|password|cvv|upi pin)\s*$/i.test(sentence) && text.includes("?")) return true;
    if (request.test(sentence) || /^(?:your )?(?:otp|password|cvv|upi pin)\s*(?:please|pls|plz)$/i.test(sentence.trim())) return true;
  }
  return false;
}

export function classifyText(raw, links = checkLinks) {
  const text = raw.normalize("NFKC").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");
  if (privateRequest(text)) return "private_details";
  if (requestsIntimateImage(text)) return "intimate_request";
  if (activeCode.test(text)) return "unsafe_code";
  if (containsProfanity(text)) return "abuse";
  return links(text);
}

export async function block(context, category, signal = "text") {
  if (category !== "scan_unavailable") {
    // Never retain private content, the matched word, URLs, files or transcripts.
    try {
      await ChatReport.create({
        sender: context.sender, conversation: context.conversation, source: context.source,
        category, signal: category === "listed_link" && signal === "text" ? "domain" : signal,
      });
    } catch {
      console.error("[moderation] Could not record a blocked chat event.");
    }
  }
  throw new ChatSafetyError(category);
}

export async function moderateText(text, context, signal = "text") {
  if (!text) return;
  const category = classifyText(text);
  if (category) await block(context, category, signal);
}
