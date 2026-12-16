import { createHmac } from "node:crypto";
import nodemailer from "nodemailer";
import { emailField } from "../validators/auth.js";
import { AppError } from "../utils/http.js";

export function validAddress(value) {
  const parsed = emailField.safeParse(value);
  return parsed.success ? parsed.data : null;
}

const relayUrl = "https://zyrava-admin.vercel.app/api/welcome-email";
const setupIssues = new Set([
  "admin_setup", "api_url", "relay_key_short", "relay_key_missing",
  "direct_user", "direct_host", "direct_password", "direct_port",
]);
const knownIssues = new Set([
  "relay_config", "relay_auth", "relay_missing", "smtp_config", "smtp_connect", "smtp_tls",
  "smtp_auth", "smtp_recipient", "smtp_rejected", "smtp_busy", "render_smtp", "unconfirmed",
]);

export class MailDeliveryError extends AppError {
  constructor(issue) {
    const setup = setupIssues.has(issue);
    super(setup ? 503 : 502, setup ? "Email setup is incomplete." : "The email service did not confirm the send.");
    this.issue = setup || knownIssues.has(issue) ? issue : "unconfirmed";
  }
}

export function deliveryFailure(error) {
  if (error instanceof MailDeliveryError) return error;
  let issue = "unconfirmed";
  if (error?.code === "EAUTH") issue = "smtp_auth";
  else if (error?.code === "ETLS") issue = "smtp_tls";
  else if (error?.responseCode >= 400 && error.responseCode < 500) issue = "smtp_busy";
  else if (error?.command === "RCPT TO" || error?.rejected?.length) issue = "smtp_recipient";
  else if (error?.responseCode >= 500) issue = "smtp_rejected";
  else if (error?.command === "CONN" || ["EDNS", "ECONNECTION"].includes(error?.code)) {
    issue = process.env.RENDER === "true" && [25, 465, 587].includes(Number(process.env.SMTP_PORT || 587))
      ? "render_smtp" : "smtp_connect";
  }
  return new MailDeliveryError(issue);
}

// Render Free cannot reach SMTP. An opted-in deployment hands the fixed message
// to our admin function over HTTPS. Never retry over a second transport.
function relayMailer(secret, purpose) {
  const reset = purpose === "password-reset";
  const domain = reset ? "zyrava-password-reset-v1\n" : "zyrava-welcome-v1\n";
  return async ({ mail, to, deliveryId, verifyOnly }) => {
    const body = JSON.stringify(verifyOnly ? { issuedAt: Date.now(), deliveryId, verifyOnly: true } : {
      issuedAt: Date.now(), deliveryId, to, subject: mail.subject, text: mail.text, html: mail.html,
      ...(reset ? { purpose } : { unsubscribe: mail.headers["List-Unsubscribe"] }),
    });
    const signature = createHmac("sha256", secret).update(domain).update(body).digest("hex");
    const response = await fetch(relayUrl, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(55_000),
      headers: {
        "Content-Type": "application/json", "X-Zyrava-Signature": signature,
        ...(reset && { "X-Zyrava-Purpose": purpose }),
      },
      body,
    });
    if ([301, 302, 303, 307, 308, 404, 405].includes(response.status)) {
      throw new MailDeliveryError("relay_missing");
    }
    const result = await response.json().catch(() => null);
    const confirmed = verifyOnly ? result?.verified : result?.accepted;
    if (!response.ok || confirmed !== true || result.deliveryId !== deliveryId) {
      throw new MailDeliveryError(result?.issue ?? (
        [401, 403].includes(response.status) ? "relay_auth" : "unconfirmed"
      ));
    }
    if (reset) return { sender: validAddress(result.sender) };
  };
}

// Both templates use the same verified envelope and credentials. The caller
// builds the entire message on the server, never from browser-supplied copy.
export function mailTransport(settings, purpose) {
  const secret = settings.ADMIN_WELCOME_RELAY_SECRET?.trim();
  if (secret) {
    if (secret.length < 32) return { issue: "relay_key_short" };
    return { deliver: relayMailer(secret, purpose) };
  }
  const sender = validAddress(settings.SMTP_USER);
  const port = Number(String(settings.SMTP_PORT ?? "").trim() || 587);
  const host = settings.SMTP_HOST?.trim().toLowerCase();
  const user = settings.SMTP_USER?.trim();
  const gmail = host === "smtp.gmail.com" || host === "smtp.googlemail.com";
  const pass = gmail ? settings.SMTP_PASSWORD?.replace(/\s/g, "") : settings.SMTP_PASSWORD;
  const issue = !sender ? "direct_user" : !host ? "direct_host" : !pass ? "direct_password"
    : !Number.isInteger(port) || port < 1 || port > 65535 ? "direct_port" : null;
  if (issue) return { issue: settings.RENDER === "true" ? "relay_key_missing" : issue };
  const from = `ZYRAVA <${sender}>`;
  const options = {
    host, port, auth: { user, pass }, secure: port === 465, requireTLS: port !== 465,
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true,
  };
  let transport;
  const deliver = async ({ mail, to, deliveryId, verifyOnly }) => {
    transport ??= nodemailer.createTransport(options);
    if (verifyOnly) return transport.verify();
    const result = await transport.sendMail({
      from, to, messageId: `<${deliveryId}@${sender.split("@")[1]}>`, ...mail,
    });
    if (!result.accepted?.length) throw Object.assign(new Error("Email was not accepted."), { command: "RCPT TO" });
    if (purpose === "password-reset") return { sender };
  };
  return { deliver };
}
