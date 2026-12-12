// Email notifications through Resend (https://resend.com). A notification
// only says that something is waiting in the client portal and links to it:
// never tax details, never message text. Needs the RESEND_API_KEY Worker
// secret plus EMAIL_FROM and PORTAL_URL (wrangler.toml [vars]); with any of
// them missing, notifications are skipped and logged.

export const NOTIFY_SUBJECT = "You have a new message from Garo";
// At most one email per case in this window, so a burst of messages sends one.
const NOTIFY_EVERY_MINUTES = 30;

function emailBody(link) {
  const text = `You have a new message from Garo.\n\nRead it in your client portal:\n${link}\n\n818 Accounting Serve\n`;
  const html = `<p>You have a new message from Garo.</p><p><a href="${link}">Open your client portal</a></p><p>818 Accounting Serve</p>`;
  return { text, html };
}

// Claims the case's notification slot (so two requests cannot both send) and
// returns a promise that sends the email, or null when nothing should be
// sent. The caller hands the promise to ctx.waitUntil, so the database is not
// needed after this returns.
export async function claimMessageNotification(db, env, caseDoc) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM || !env.PORTAL_URL) {
    console.log("Email notifications are not set up (RESEND_API_KEY, EMAIL_FROM, PORTAL_URL)");
    return null;
  }
  const user = await db.collection("users").findOne({ _id: caseDoc.userId }, { projection: { email: 1, isTest: 1, blocked: 1, deletedAt: 1 } });
  // Test accounts, blocked and archived clients get no email.
  if (!user || !user.email || user.isTest || user.blocked || user.deletedAt) return null;
  const since = new Date(Date.now() - NOTIFY_EVERY_MINUTES * 60000);
  const claimed = await db.collection("cases").findOneAndUpdate(
    { _id: caseDoc._id, $or: [{ lastNotifiedAt: { $exists: false } }, { lastNotifiedAt: { $lt: since } }] },
    { $set: { lastNotifiedAt: new Date() } },
  );
  if (!claimed) return null;
  return sendEmail(env, user.email, NOTIFY_SUBJECT, emailBody(env.PORTAL_URL));
}

export async function sendEmail(env, to, subject, { text, html }) {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text, html }),
    });
    if (!res.ok) console.error("Resend refused the email", res.status);
    return res.ok;
  } catch (e) {
    console.error("Could not reach Resend", e?.name);
    return false;
  }
}
