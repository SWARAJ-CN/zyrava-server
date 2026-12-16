import { asyncHandler } from "../lib/async.js";
import { toObjectId, welcomeEmails } from "../lib/collections.js";
import { unsubscribeUser } from "../services/welcomeMail.js";

// Email clients may prefetch a link. GET shows a confirmation. Only a signed
// POST can opt this one account out, with no login or account data returned.
export const welcomeUnsubscribe = asyncHandler(async (req, res) => {
  res.set({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  });
  const id = unsubscribeUser(req.params.token);
  if (!id) return res.status(400).type("text").send("This unsubscribe link is invalid.");
  const confirmed = req.method === "POST";
  if (confirmed) {
    await welcomeEmails().updateOne(
      { _id: toObjectId(id), unsubscribedAt: null },
      { $set: { unsubscribedAt: new Date() } },
    );
  }
  res.type("html").send(`<!doctype html><html lang="en"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>ZYRAVA email preferences</title>
    <body style="margin:12vh auto;max-width:29rem;padding:24px;font:16px/1.6 system-ui;color:#221a35">
      <strong style="color:#6841c7">ZYRAVA</strong>
      ${confirmed ? "<h1>You're unsubscribed.</h1><p>We won’t send you any more welcome-back emails.</p>"
        : `<h1>Stop welcome-back emails?</h1><p>This only affects reminders to come back to ZYRAVA.</p>
          <form method="post"><button style="font:inherit;border:0;border-radius:12px;padding:12px 24px;background:#6041bc;color:white">Unsubscribe</button></form>`}
    </body></html>`);
});
