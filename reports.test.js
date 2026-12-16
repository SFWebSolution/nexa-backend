/* Report -> email: validation, escaping and payload shape.
   Run: node reports.test.js */
const assert = require("assert");
const r = require("./reports");

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log("  \u2713 " + name); pass++; }
  catch (e) { console.log("  \u2717 " + name + "\n      " + e.message); fail++; }
}

console.log("\n\u2500\u2500 normalizeReport: validation \u2500\u2500");

t("rejects an empty report", () => {
  assert.strictEqual(r.normalizeReport({ text: "   " }).ok, false);
  assert.strictEqual(r.normalizeReport({}).ok, false);
  assert.strictEqual(r.normalizeReport(null).ok, false);
});

t("rejects a report over 2000 chars", () => {
  const out = r.normalizeReport({ text: "x".repeat(2001) });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /too long/i);
});

t("accepts exactly 2000 chars", () => {
  assert.strictEqual(r.normalizeReport({ text: "x".repeat(2000) }).ok, true);
});

t("trims surrounding whitespace", () => {
  assert.strictEqual(r.normalizeReport({ text: "  hi  " }).value.text, "hi");
});

t("unknown category falls back to 'other'", () => {
  assert.strictEqual(r.normalizeReport({ text: "x", category: "nonsense" }).value.category, "other");
  assert.strictEqual(r.normalizeReport({ text: "x" }).value.category, "other");
});

t("known categories keep their label", () => {
  ["bug", "safety", "idea", "other"].forEach((c) => {
    assert.strictEqual(r.normalizeReport({ text: "x", category: c }).value.category, c);
  });
  assert.strictEqual(r.normalizeReport({ text: "x", category: "safety" }).value.categoryLabel,
    "Safety & abuse");
});

t("tolerates a missing/garbage context object", () => {
  const a = r.normalizeReport({ text: "x", context: "not-an-object" });
  assert.strictEqual(a.ok, true);
  assert.strictEqual(a.value.app, "");
  const b = r.normalizeReport({ text: "x", context: null });
  assert.strictEqual(b.ok, true);
});

console.log("\n\u2500\u2500 safeLink: no javascript:/data: links \u2500\u2500");

t("keeps http and https", () => {
  assert.strictEqual(r.safeLink("https://res.cloudinary.com/a.png"), "https://res.cloudinary.com/a.png");
  assert.strictEqual(r.safeLink("http://x.test/a"), "http://x.test/a");
});

t("drops javascript:, data: and protocol-relative", () => {
  assert.strictEqual(r.safeLink("javascript:alert(1)"), "");
  assert.strictEqual(r.safeLink("JavaScript:alert(1)"), "");
  assert.strictEqual(r.safeLink("data:text/html,<script>"), "");
  assert.strictEqual(r.safeLink("//evil.test/x"), "");
  assert.strictEqual(r.safeLink(""), "");
  assert.strictEqual(r.safeLink(null), "");
});

t("a dropped mediaUrl never becomes an anchor", () => {
  const out = r.normalizeReport({ text: "x", mediaUrl: "javascript:alert(1)" });
  assert.strictEqual(out.value.mediaUrl, "");
  const mail = r.buildReportEmail(Object.assign({ uid: "u" }, out.value), {});
  assert.ok(!mail.html.includes("javascript:"), "email must not contain a javascript: URL");
});

console.log("\n\u2500\u2500 buildReportEmail: escaping \u2500\u2500");

t("escapes HTML in the report body", () => {
  const out = r.normalizeReport({ text: '<img src=x onerror="alert(1)">' });
  const mail = r.buildReportEmail(Object.assign({ uid: "u" }, out.value), {});
  assert.ok(!mail.html.includes("<img src=x"), "raw tag must not survive");
  assert.ok(mail.html.includes("&lt;img src=x"), "tag must be escaped");
});

t("escapes HTML in the display name and UA", () => {
  const out = r.normalizeReport({
    text: "hi", name: "<script>x</script>", context: { ua: "<b>bold</b>" }
  });
  const mail = r.buildReportEmail(Object.assign({ uid: "u" }, out.value), {});
  assert.ok(!mail.html.includes("<script>x</script>"));
  assert.ok(!mail.html.includes("<b>bold</b>"));
});

t("subject names the category and sender", () => {
  const out = r.normalizeReport({ text: "x", category: "bug", name: "Chidi" });
  const mail = r.buildReportEmail(Object.assign({ uid: "u" }, out.value), {});
  assert.match(mail.subject, /Nexa Bug/);
  assert.match(mail.subject, /Chidi/);
});

t("falls back to the uid when there is no name", () => {
  const out = r.normalizeReport({ text: "x" });
  const mail = r.buildReportEmail(Object.assign({ uid: "abc123" }, out.value), {});
  assert.match(mail.subject, /abc123/);
});

t("includes a plain-text alternative", () => {
  const out = r.normalizeReport({ text: "the bug", category: "bug" });
  const mail = r.buildReportEmail(Object.assign({ uid: "u" }, out.value), {});
  assert.ok(mail.text.includes("the bug"));
  assert.ok(!/<[a-z]/i.test(mail.text), "text part must not contain tags");
});

t("shows the screenshot when one was uploaded", () => {
  const out = r.normalizeReport({ text: "x", mediaUrl: "https://res.cloudinary.com/x.png" });
  const mail = r.buildReportEmail(Object.assign({ uid: "u" }, out.value), {});
  assert.ok(mail.html.includes("https://res.cloudinary.com/x.png"));
  assert.ok(mail.text.includes("Screenshot:"));
});

t("omits the screenshot block when there is none", () => {
  const out = r.normalizeReport({ text: "x" });
  const mail = r.buildReportEmail(Object.assign({ uid: "u" }, out.value), {});
  assert.ok(!mail.html.includes("Screenshot"));
});

console.log("\n\u2500\u2500 destination \u2500\u2500");

t("defaults to neuro_stack@outlook.com", () => {
  const saved = process.env.REPORT_TO;
  delete process.env.REPORT_TO;
  assert.strictEqual(r.recipient(), "neuro_stack@outlook.com");
  if (saved !== undefined) process.env.REPORT_TO = saved;
});

t("REPORT_TO overrides the default", () => {
  const saved = process.env.REPORT_TO;
  process.env.REPORT_TO = "someone@else.test";
  assert.strictEqual(r.recipient(), "someone@else.test");
  if (saved === undefined) delete process.env.REPORT_TO; else process.env.REPORT_TO = saved;
});

t("REPORT_FROM overrides the sender (for a verified domain)", () => {
  const saved = process.env.REPORT_FROM;
  process.env.REPORT_FROM = "Nexa <reports@nexa.app>";
  assert.strictEqual(r.sender(), "Nexa <reports@nexa.app>");
  if (saved === undefined) delete process.env.REPORT_FROM; else process.env.REPORT_FROM = saved;
});

console.log("\n\u2500\u2500 server wiring \u2500\u2500");

t("server.js exposes POST /api/send-report behind auth", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "server.js"), "utf8");
  assert.ok(/app\.post\("\/api\/send-report",\s*requireUser/.test(src),
    "route must be registered and auth-gated");
  assert.ok(/RESEND_API_KEY/.test(src), "must reference the Resend key");
  // The key expression itself contains parens, so match the ":report" bucket
  // suffix rather than trying to span the argument list.
  assert.ok(/take\(.*:report"\s*,\s*5\)/.test(src), "must be rate-limited per account");
});

t("a missing RESEND_API_KEY is reported, not swallowed", () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "server.js"), "utf8");
  assert.ok(/RESEND_API_KEY is not set/.test(src), "must log the missing key");
  assert.ok(/503/.test(src), "must return a failure status, not success");
});

console.log("\n" + (fail === 0 ? "\u2713 PASSED" : "\u2717 FAILED") +
  " \u2014 " + pass + " passed, " + fail + " failed");
process.exit(fail === 0 ? 0 : 1);
