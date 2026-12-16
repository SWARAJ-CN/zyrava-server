import { createHmac, timingSafeEqual } from "node:crypto";
import nodemailer from "nodemailer";
import { emailField } from "../../validators/auth.js";
import { adminEnv } from "../env.js";

const site = "https://zyrava.vercel.app";
const replyTo = "zyrava00@gmail.com";
const subject = "We miss you at ZYRAVA! ❤️";
const greeting = "Hey there!";
const intro = "It's been a while since we've seen you on ZYRAVA! ❤️";
const invitation = "We noticed you've been away for some time, and we'd love to have you back.";
const features = "Your music experience is waiting for you! Get back to listening, discover your favourite tracks, explore the mixer, and enjoy music without interruptions.";
const slogan = "🎵 Your music. Your vibe. Your ZYRAVA.";
const question = "Ready to come back?";
const feedback = "We'd also love to hear your feedback. If something made you leave or you experienced any issues, please let us know. Your feedback helps us make ZYRAVA better.";
const signoff = "Hope to see you again soon!";
const signature = "Team ZYRAVA";
const footer = "Music is better when you're here. ❤️";

export const welcomePreview = {
  subject,
  replyTo,
  text: [greeting, intro, invitation, features, slogan, question, "👉 " + site, feedback, signoff,
    signature + "\n" + footer].join("\n\n"),
};

export function validAddress(value) {
  const parsed = emailField.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function unsubscribeToken(id) {
  const mac = createHmac("sha256", adminEnv.jwtSecret).update("zyrava:welcome-back:" + id).digest("base64url");
  return id + "." + mac;
}

export function unsubscribeUser(token) {
  if (!adminEnv.jwtSecret || !/^[a-f0-9]{24}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const id = token.slice(0, 24);
  return timingSafeEqual(Buffer.from(token), Buffer.from(unsubscribeToken(id))) ? id : null;
}

// No names, HTML, links or subject lines are taken from an admin's request.
function message(id, origin) {
  const unsubscribe = `${origin}/api/admin/welcome-back/unsubscribe/${unsubscribeToken(id)}`;
  const html = `<!doctype html><html lang="en"><body style="margin:0;background:#f5f5fa;color:#211f30">
    <div style="max-width:540px;margin:auto;padding:30px 22px;font:16px/1.6 Arial,sans-serif">
      <div style="font-size:21px;font-weight:bold;color:#6544ba;letter-spacing:2px">ZYRAVA</div>
      <h1 style="font-size:25px;line-height:1.3">${greeting}</h1>
      <p>${intro}</p><p>${invitation}</p><p>${features}</p>
      <p style="color:#6544ba"><strong>${slogan}</strong></p>
      <p>${question}</p>
      <p><a href="${site}" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#6041bc;color:#fff;text-decoration:none;font-weight:bold">👉 ${site}</a></p>
      <p>${feedback}</p><p>${signoff}</p>
      <p><strong>${signature}</strong><br><em>${footer}</em></p>
      <p style="border-top:1px solid #d8d6e2;padding-top:16px;font-size:13px;color:#5a566d">Reply to this email to share feedback.<br>
        <a style="color:#5a566d" href="${unsubscribe}">Unsubscribe from welcome-back emails</a></p>
    </div></body></html>`;
  return {
    subject, html,
    text: welcomePreview.text + "\n\nReply to this email to share feedback.\nUnsubscribe from welcome-back emails\n" + unsubscribe,
    headers: { "List-Unsubscribe": "<" + unsubscribe + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

// Use the existing SMTP account for both manual and scheduled delivery.
export function createWelcomeMailer(settings = process.env) {
  const sender = validAddress(settings.SMTP_USER);
  if (!sender || !adminEnv.jwtSecret || !URL.canParse(adminEnv.apiUrl)) return null;
  const { protocol, hostname, origin } = new URL(adminEnv.apiUrl);
  if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname))) return null;
  const from = `ZYRAVA <${sender}>`;
  const port = Number(settings.SMTP_PORT || 587);
  const host = settings.SMTP_HOST?.trim();
  const user = settings.SMTP_USER?.trim();
  const pass = settings.SMTP_PASSWORD;
  if (!host || !user || !pass || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const options = {
    host, port, auth: { user, pass }, secure: port === 465, requireTLS: port !== 465,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true,
  };
  let transport;
  return async ({ id, to, deliveryId }) => {
    transport ??= nodemailer.createTransport(options);
    const result = await transport.sendMail({
      from, to, replyTo, messageId: `<${deliveryId}@${sender.split("@")[1]}>`, ...message(id, origin),
    });
    if (!result.accepted?.length) throw new Error("Email was not accepted.");
  };
}
