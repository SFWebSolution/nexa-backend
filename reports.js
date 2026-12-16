/* User reports -> email.

   Reports used to be written to a Firestore `reports` collection that nothing
   ever read, so every report a user sent went nowhere. This module renders and
   sends the email, and is kept separate from server.js so the formatting can be
   unit-tested without booting Express or Firebase.

   Two things the caller must provide:
     RESEND_API_KEY  - Resend API key (the backend already uses Resend)
     REPORT_TO       - destination address (defaults to neuro_stack@outlook.com)

   `from` is deliberately configurable: Resend's shared `onboarding@resend.dev`
   sender can only deliver to the Resend account owner's own address. Sending to
   an arbitrary inbox needs a verified domain, so set REPORT_FROM once a domain
   is verified. Until then the default keeps working for the owner's address. */

const REPORT_TO_DEFAULT = "neuro_stack@outlook.com";
const REPORT_FROM_DEFAULT = "Nexa Reports <onboarding@resend.dev>";

const CATEGORY_LABELS = {
  bug: "Bug",
  safety: "Safety & abuse",
  idea: "Idea",
  other: "Other"
};

/* Everything here arrives from the client, so treat it as untrusted. The email
   is HTML, which makes an unescaped field a stored-XSS-in-email vector and a way
   to inject headers/links. Escape first, then build. */
function esc(v) {
  return String(v == null ? "" : v)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/* Only http(s) URLs become links. A `javascript:` or `data:` URL pasted into a
   report must never end up as a clickable anchor in the inbox. */
function safeLink(url) {
  const s = String(url || "").trim();
  if (!s) return "";
  return /^https?:\/\//i.test(s) ? s : "";
}

function clip(v, max) {
  const s = String(v == null ? "" : v);
  return s.length > max ? s.slice(0, max) : s;
}

/* Validate + normalise the request body. Returns {ok, value|error}. Keeping this
   pure means the route handler stays thin and the rules are testable. */
function normalizeReport(body) {
  body = body || {};
  const text = clip(String(body.text || "").trim(), 2000);
  if (!text) return { ok: false, error: "Please describe the problem" };
  if (String(body.text || "").trim().length > 2000) {
    return { ok: false, error: "Report is too long (2000 max)" };
  }

  const category = CATEGORY_LABELS[body.category] ? body.category : "other";
  const ctx = body.context && typeof body.context === "object" ? body.context : {};

  return {
    ok: true,
    value: {
      category,
      categoryLabel: CATEGORY_LABELS[category],
      text,
      name: clip(body.name, 80),
      mediaUrl: safeLink(body.mediaUrl),
      app: clip(ctx.app, 24),
      platform: clip(ctx.platform, 24),
      tab: clip(ctx.tab, 32),
      ua: clip(ctx.ua, 200)
    }
  };
}

function row(label, value) {
  if (!value) return "";
  return `<tr><td style="padding:6px 12px 6px 0;color:#6b7280;white-space:nowrap;vertical-align:top">${esc(label)}</td>` +
         `<td style="padding:6px 0;color:#111827">${esc(value)}</td></tr>`;
}

/* Build the email. Plain, readable, and every value escaped. */
function buildReportEmail(report, meta) {
  meta = meta || {};
  const subject = `[Nexa ${report.categoryLabel}] report from ${report.name || report.uid || "a user"}`;

  const shot = report.mediaUrl
    ? `<p style="margin:16px 0 6px;font-weight:600;color:#111827">Screenshot</p>
       <p style="margin:0"><a href="${esc(report.mediaUrl)}" style="color:#166fe5">${esc(report.mediaUrl)}</a></p>
       <p style="margin:10px 0 0"><img src="${esc(report.mediaUrl)}" alt="screenshot"
          style="max-width:100%;border:1px solid #e5e7eb;border-radius:8px"></p>`
    : "";

  const html = `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f3f4f6;
    font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif">
  <div style="max-width:640px;margin:0 auto;background:#fff;border-radius:12px;overflow:hidden;
       border:1px solid #e5e7eb">
    <div style="background:#166fe5;color:#fff;padding:16px 20px;font-weight:700;font-size:16px">
      Nexa · ${esc(report.categoryLabel)} report
    </div>
    <div style="padding:20px">
      <p style="margin:0 0 14px;white-space:pre-wrap;color:#111827;font-size:15px;line-height:1.5">${esc(report.text)}</p>
      ${shot}
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:20px 0">
      <table style="border-collapse:collapse;font-size:13px">
        ${row("Category", report.categoryLabel)}
        ${row("From", report.name)}
        ${row("User ID", report.uid)}
        ${row("App version", report.app)}
        ${row("Platform", report.platform)}
        ${row("Screen", report.tab)}
        ${row("Received", meta.receivedAt)}
        ${row("Browser", report.ua)}
      </table>
    </div>
    <div style="padding:12px 20px;background:#f9fafb;color:#9ca3af;font-size:11px;
         border-top:1px solid #e5e7eb">
      Automated report from the Nexa app. Reply directly to reach the reporter if they left contact details.
    </div>
  </div></body></html>`;

  // Plain-text alternative: some clients prefer it, and it keeps the mail out of
  // spam filters that penalise HTML-only messages.
  const textLines = [
    `Nexa · ${report.categoryLabel} report`,
    "",
    report.text,
    "",
    report.mediaUrl ? `Screenshot: ${report.mediaUrl}` : "",
    "---",
    `Category: ${report.categoryLabel}`,
    report.name ? `From: ${report.name}` : "",
    report.uid ? `User ID: ${report.uid}` : "",
    report.app ? `App version: ${report.app}` : "",
    report.platform ? `Platform: ${report.platform}` : "",
    report.tab ? `Screen: ${report.tab}` : "",
    meta.receivedAt ? `Received: ${meta.receivedAt}` : "",
    report.ua ? `Browser: ${report.ua}` : ""
  ].filter(Boolean).join("\n");

  return { subject, html, text: textLines };
}

function recipient() {
  return process.env.REPORT_TO || REPORT_TO_DEFAULT;
}

function sender() {
  return process.env.REPORT_FROM || REPORT_FROM_DEFAULT;
}

module.exports = {
  REPORT_TO_DEFAULT,
  REPORT_FROM_DEFAULT,
  CATEGORY_LABELS,
  esc,
  safeLink,
  normalizeReport,
  buildReportEmail,
  recipient,
  sender
};
