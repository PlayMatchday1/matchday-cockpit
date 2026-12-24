// Disputes page, the packet: the pure part (Ryan, 2026-12-16). No I/O (only the pure disputesModel), so the browser, the
// routes and a bare node check all load it.
//
// STRIPE'S LIMITS (read 2026-12-16; quoted in docs/matchday-api-facts.md "Dispute evidence packet"):
//   - "Only PDF, JPEG, or PNG file types are accepted"            docs.stripe.com/disputes/best-practices
//   - "The combined file size can't be more than 4.5MB"           same page; /disputes/responding agrees
//   - "The combined page count must be less than 50 pages"        same page (so 49 at most)
//   - "For Mastercard disputes, keep the combined evidence length within 19 pages"   /disputes/responding
//   - "you can only submit one piece of evidence per type"        so each file field holds ONE file, and
//     several files for one field are combined into one multipage PDF here
//   - "The combined character count for all text-based evidence field submissions is limited to 150,000"
//   - submit: "If false, evidence is staged on the dispute ... (the default [is true])"   /api/disputes/update
// The docs do NOT say whether staged evidence is sent by itself at the due date; the page says it is not a
// response until someone clicks Submit in Stripe.

/** The Stripe file fields staff can pick, in the order the packet uses. Plain names first. */
import { TERMS_RECORDED_FROM, type DisputeEvidence } from "@/lib/disputesModel";
export const FILE_FIELDS = [
  { key: "customer_signature", label: "Agreement at signup", hint: "What they agreed to when they joined or booked" },
  { key: "cancellation_policy", label: "Cancel screen and policy", hint: "What the app showed when they cancelled" },
  { key: "service_documentation", label: "Proof they used it", hint: "Bookings, check-ins, the roster" },
  { key: "receipt", label: "Receipt or payment history", hint: "Charges and refunds" },
  { key: "customer_communication", label: "Messages with the player", hint: "Chats, texts, emails" },
  { key: "refund_policy", label: "Refund policy", hint: "Our refund or credit rules" },
  { key: "uncategorized_file", label: "Other", hint: "Anything else" },
] as const;
export type FileField = (typeof FILE_FIELDS)[number]["key"];
export const FILE_FIELD_KEYS = FILE_FIELDS.map((f) => f.key) as readonly FileField[];
export const isFileField = (k: string): k is FileField => (FILE_FIELD_KEYS as readonly string[]).includes(k);
export const fileFieldLabel = (k: string) => FILE_FIELDS.find((f) => f.key === k)?.label ?? k;

/** The Stripe text fields this page fills, in packet order. */
export const TEXT_FIELDS = [
  { key: "product_description", label: "Product description" },
  { key: "customer_name", label: "Customer name" },
  { key: "customer_email_address", label: "Customer email" },
  { key: "customer_purchase_ip", label: "Purchase IP address" },
  { key: "cancellation_policy_disclosure", label: "How the cancellation policy was shown" },
  { key: "cancellation_rebuttal", label: "Why the cancellation does not apply" },
  { key: "refund_refusal_explanation", label: "Refund explanation" },
  { key: "service_date", label: "Service date" },
  { key: "access_activity_log", label: "Activity log" },
  { key: "uncategorized_text", label: "Other information" },
] as const;
export type TextField = (typeof TEXT_FIELDS)[number]["key"];
const OTHER_TEXT: Record<string, string> = { billing_address: "Billing address", duplicate_charge_explanation: "Duplicate charge explanation", refund_policy_disclosure: "Refund policy disclosure" };
export const textFieldLabel = (k: string) => TEXT_FIELDS.find((f) => f.key === k)?.label ?? OTHER_TEXT[k] ?? k.replace(/_/g, " ");

export const STRIPE_LIMITS = {
  /** 4.5 MB, read as 4,500,000 bytes: the smaller reading of "4.5MB", so we never sit between the two. */
  maxBytes: 4_500_000,
  /** "less than 50 pages" */
  maxPages: 49,
  maxPagesMastercard: 19,
  maxTextChars: 150_000,
  types: ["application/pdf", "image/jpeg", "image/png"] as const,
};

export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
const BY_EXT: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };
export const UPLOAD_ACCEPT = ".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg";
export const extOf = (name: string) => (/\.([A-Za-z0-9]+)$/.exec(name.trim())?.[1] ?? "").toLowerCase();
/** The content type comes from the extension, else from a pasted image's own type. Never anything else. */
export function uploadTypeOf(name: string, browserType = ""): string | null {
  return BY_EXT[extOf(name)] ?? (["image/png", "image/jpeg"].includes(browserType) ? browserType : null);
}
export function checkUpload(name: string, sizeBytes: number, browserType = ""): { ok: true; contentType: string } | { ok: false; error: string } {
  const contentType = uploadTypeOf(name, browserType);
  if (!contentType) return { ok: false, error: `${name || "That file"} is not a PDF, PNG or JPEG. Stripe takes only those.` };
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return { ok: false, error: `${name} is empty.` };
  if (sizeBytes > UPLOAD_MAX_BYTES) return { ok: false, error: `${name} is ${(sizeBytes / 1048576).toFixed(1)} MB. The upload limit is 20 MB.` };
  return { ok: true, contentType };
}
export function keyName(name: string, contentType: string): string {
  const ext = contentType === "application/pdf" ? "pdf" : contentType === "image/png" ? "png" : "jpg";
  const base = name.replace(/.*[\\/]/, "").replace(/\.[A-Za-z0-9]+$/, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[_.]+|_+$/g, "").slice(0, 100);
  return `${base || "file"}.${ext}`;
}
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const uploadPath = (disputeId: string, uuid: string, name: string, ct: string) => `uploads/${disputeId}/${uuid}/${keyName(name, ct)}`;
export const screenPath = (kind: string, uuid: string, name: string, ct: string) => `screens/${kind}/${uuid}/${keyName(name, ct)}`;
export function isUploadPathFor(path: string, disputeId: string): boolean {
  return new RegExp(`^uploads/${disputeId.replace(/[^A-Za-z0-9_]/g, "")}/${UUID}/[A-Za-z0-9._-]{1,110}$`).test(path);
}
export function isScreenPathFor(path: string, kind: string): boolean {
  return new RegExp(`^screens/(signup|cancel|terms)/${UUID}/[A-Za-z0-9._-]{1,110}$`).test(path) && path.startsWith(`screens/${kind}/`);
}

// ── App screen library ─────────────────────────────────────────────────────────────────────────
export type ScreenKind = "signup" | "cancel" | "terms";
export type AppScreen = {
  id: string; kind: ScreenKind; termsVersion: string; appMin: string | null; appMax: string | null;
  fileName: string; contentType: string; sizeBytes: number; uploadedAt: string; uploadedBy: string;
};
export const APP_VERSION_RE = /^[0-9]+(\.[0-9]+){0,3}$/;

/** -1, 0, 1 over dotted numbers; "1.9" < "1.10"; missing parts are 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * The library screen for one record, or why there is none. EXACT terms_version only: a screen for a
 * different version is never used. A range bound that is set must hold, and an app version we do not
 * know cannot satisfy a set bound. Among several matches the newest upload wins.
 */
export function screenFor(screens: AppScreen[], kind: ScreenKind, termsVersion: string | null, appVersion: string | null):
  { screen: AppScreen } | { screen: null; why: string } {
  if (!termsVersion) return { screen: null, why: kind === "signup" ? "The signup record has no terms version, so no app screen can be matched to it." : "There is no signup terms version for this membership, so no cancel screen can be matched." };
  const sameVersion = screens.filter((s) => s.kind === kind && s.termsVersion === termsVersion);
  const inRange = sameVersion.filter((s) => inAppRange(s, appVersion)).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  if (inRange[0]) return { screen: inRange[0] };
  const what = kind === "signup" ? "signup charge sheet" : kind === "terms" ? "Membership Terms" : "cancel sheet";
  if (!sameVersion.length) return { screen: null, why: `No ${what} screen is on file for terms version ${termsVersion}. Add it under App screens.` };
  return { screen: null, why: `A ${what} screen is on file for terms version ${termsVersion}, but not for app ${appVersion ?? "(unknown version)"}. Add it under App screens.` };
}

/** A set bound must hold; an unknown app version cannot satisfy one. A max with fewer parts covers its patches:
 *  max "1.90" takes 1.90.3 too. */
export function inAppRange(s: { appMin: string | null; appMax: string | null }, appVersion: string | null): boolean {
  if (!s.appMin && !s.appMax) return true;
  if (!appVersion || !APP_VERSION_RE.test(appVersion)) return false;
  const underMax = !s.appMax || compareVersions(appVersion, s.appMax) <= 0 || appVersion.startsWith(`${s.appMax}.`);
  return (!s.appMin || compareVersions(appVersion, s.appMin) >= 0) && underMax;
}

/**
 * The cancel sheet the member saw: by the app version on their cancel record (the sheet depends on the app they
 * cancelled in, not the one they joined on). Newest upload wins. With no app version, the signup terms version.
 */
export function cancelScreenFor(screens: AppScreen[], cancelAppVersion: string | null, termsVersion: string | null):
  { screen: AppScreen } | { screen: null; why: string } {
  const ranged = screens.filter((s) => s.kind === "cancel" && (s.appMin || s.appMax) && inAppRange(s, cancelAppVersion))
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  if (ranged[0]) return { screen: ranged[0] };
  return screenFor(screens, "cancel", termsVersion, cancelAppVersion);
}

/**
 * The Membership Terms pages for this member, in page order (by file name), newest upload per file name.
 * pre190: signed up on a build before 1.90, which recorded no terms version but showed the same Terms text as
 * 2026-11, so the 2026-11 pages are used whatever their app range says.
 */
export function termsScreensFor(screens: AppScreen[], termsVersion: string, appVersion: string | null, pre190: boolean): AppScreen[] {
  const pick = screens.filter((s) => s.kind === "terms" && s.termsVersion === termsVersion && (pre190 || inAppRange(s, appVersion)))
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  const seen = new Set<string>();
  return pick.filter((s) => (seen.has(s.fileName) ? false : (seen.add(s.fileName), true))).sort((a, b) => a.fileName.localeCompare(b.fileName));
}

const SAMPLE = "Captured from the same app version on a test account: amounts and dates on this screen are sample data.";
export function termsScreenCaption(s: AppScreen, appVersion: string | null, pre190: boolean): string {
  return pre190
    ? `Membership Terms page as shown in the MatchDay app (terms version ${s.termsVersion}, ${rangeLabel(s)}). This member signed up on an earlier build, before 1.90, which showed the same Terms text but did not record a terms version.`
    : `Membership Terms page shown in the MatchDay app ${appVersion ? `v${appVersion}` : `(${rangeLabel(s)})`}, terms version ${s.termsVersion}, linked from the signup sheet.`;
}

export const rangeLabel = (s: { appMin: string | null; appMax: string | null }) =>
  s.appMin && s.appMax ? `app ${s.appMin} to ${s.appMax}` : s.appMin ? `app ${s.appMin} and later` : s.appMax ? `app ${s.appMax} and earlier` : "any app version";

export function screenCaption(kind: ScreenKind, appVersion: string | null, s: AppScreen): string {
  const v = appVersion ? `v${appVersion}` : `(${rangeLabel(s)})`;
  return kind === "signup"
    ? `Screen shown in the MatchDay app ${v} at signup. ${SAMPLE} The player's exact charge text is in the record below.`
    : `Screen shown in the MatchDay app ${v} at cancel. ${SAMPLE} What the player confirmed is in the record below.`;
}

// ── Packet items, totals, lock, diff ──────────────────────────────────────────────────────────
export type ItemSource = "record" | "screen" | "upload";
/** One thing that goes into a file field. Order inside a field is the order of this list. */
export type PacketItem = {
  key: string;            // record:<kind> | screen:<id> | upload:<id>
  source: ItemSource;
  field: FileField;
  title: string;
  caption: string | null;
  included: boolean;
  excludedWhy?: string;   // why a record starts excluded (staff can include it)
  pages: number;          // after compression / conversion
  bytes: number;          // after compression (images); PDFs as stored
};
export type FieldFile = { field: FileField; items: string[]; pages: number; bytes: number };
export type PacketTotals = { bytes: number; pages: number; textChars: number; maxBytes: number; maxPages: number; mastercard: boolean; over: string[] };

export function totalsOf(files: FieldFile[], text: Record<string, string>, brand: string | null): PacketTotals {
  const bytes = files.reduce((s, f) => s + f.bytes, 0);
  const pages = files.reduce((s, f) => s + f.pages, 0);
  const textChars = Object.values(text).reduce((s, t) => s + t.length, 0);
  const mastercard = (brand ?? "").toLowerCase() === "mastercard";
  const maxPages = mastercard ? STRIPE_LIMITS.maxPagesMastercard : STRIPE_LIMITS.maxPages;
  const over: string[] = [];
  if (bytes > STRIPE_LIMITS.maxBytes) over.push(`The files come to ${mb(bytes)}; Stripe takes at most ${mb(STRIPE_LIMITS.maxBytes)}. Remove a file or a large PDF.`);
  if (pages > maxPages) over.push(`The files come to ${pages} pages; Stripe takes at most ${maxPages}${mastercard ? " for a Mastercard dispute" : ""}. Remove some pages.`);
  if (textChars > STRIPE_LIMITS.maxTextChars) over.push(`The text fields come to ${textChars.toLocaleString("en-US")} characters; Stripe takes at most 150,000.`);
  return { bytes, pages, textChars, maxBytes: STRIPE_LIMITS.maxBytes, maxPages, mastercard, over };
}
export const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(bytes >= 1_000_000 ? 1 : 2)} MB`;

/**
 * May this dispute's packet still be staged? View only once submitted (Stripe no longer asks for a
 * response: under review, or closed) or once its due date has passed.
 */
export function lockOf(d: { status: string; dueBy: string | null; pastDue: boolean; submissionCount: number; submissionMethod?: string | null }, now = new Date()):
  { locked: false } | { locked: true; why: string } {
  if (d.status === "appeal_needs_response") return { locked: true, why: "The bank came back after our response and Stripe offers an appeal. Appeal evidence uses a different form: respond in Stripe." };
  if (d.submissionMethod === "smart_disputes") return { locked: true, why: "Stripe is set to let Smart Disputes respond to this dispute, and its docs say that setting does not use a manual packet, so a draft staged here would not be sent. Change the response method in Stripe first." };
  const open = d.status === "needs_response" || d.status === "warning_needs_response";
  if (!open) return { locked: true, why: d.submissionCount > 0 || d.status.includes("under_review") ? "Submitted to the bank. View only." : "Closed. View only." };
  if (d.pastDue || (d.dueBy && new Date(d.dueBy).getTime() <= now.getTime())) return { locked: true, why: "The due date has passed. View only." };
  return { locked: false };
}

const FILL_ONLY_IF_EMPTY = new Set(["customer_name", "customer_email_address", "customer_purchase_ip"]);

/** What Stripe's response setting means for a staged draft, in plain words (docs.stripe.com/disputes/set-up-smart-disputes,
 *  /api/disputes/object; the two pages disagree on the prefer_* settings, so this says what both allow). */
export function submissionNote(method: string | null | undefined): { tone: "warn" | "info"; text: string } | null {
  if (!method || method === "manual") return null;
  if (method === "smart_disputes") return { tone: "warn", text: "Smart Disputes is set to respond. Stripe sends its own packet at the deadline and does not use ours." };
  if (method === "prefer_smart_disputes") return { tone: "warn", text: "Set to prefer Smart Disputes. Stripe's docs disagree on whether it combines our draft with its own packet or uses only its own. Either way, it may send at the deadline without anyone clicking Submit." };
  if (method === "prefer_manual") return { tone: "warn", text: "Set to prefer a manual response (Stripe's default). Stripe's docs say it sends our evidence if we added any, so a staged draft may be sent at the deadline even if nobody clicks Submit." };
  return { tone: "info", text: `Stripe response setting: ${method.replace(/_/g, " ")}.` };
}

/** What Stripe holds now, per evidence field: a text value, or a file id. */
export type StripeEvidenceNow = Record<string, string | null>;
export type DiffRow = { field: string; label: string; kind: "text" | "file"; action: "add" | "replace" | "same" | "remove"; nowChars?: number; newChars?: number; nowFile?: string | null; newPages?: number };

/**
 * The summary shown before staging, and the exact set of fields that will be sent. A text field equal to
 * what Stripe holds is NOT sent (the diff is the request body). A field Stripe holds that the packet does
 * not fill is left alone and is not listed as a change: clearing is never a change. Every file field the
 * packet fills is sent, because a new upload has a new file id.
 */
export function diffEvidence(now: StripeEvidenceNow, text: Record<string, string>, files: FieldFile[], ours: string[] = []): { rows: DiffRow[]; kept: string[] } {
  const rows: DiffRow[] = [];
  for (const f of TEXT_FIELDS) {
    const next = text[f.key];
    if (!next) continue;
    const cur = now[f.key] ?? null;
    // Stripe pre-fills these from the charge (the cardholder's name, the receipt email, the purchase IP). Its
    // value is the better evidence, so ours fills the field only when Stripe holds nothing.
    if (FILL_ONLY_IF_EMPTY.has(f.key) && cur) continue;
    rows.push({ field: f.key, label: f.label, kind: "text", action: cur === null || cur === "" ? "add" : cur === next ? "same" : "replace", nowChars: cur?.length ?? 0, newChars: next.length });
  }
  for (const f of files) {
    const cur = now[f.field] ?? null;
    rows.push({ field: f.field, label: fileFieldLabel(f.field), kind: "file", action: cur ? "replace" : "add", nowFile: cur, newPages: f.pages });
  }
  // A file field OUR latest staging filled that this plan leaves out (a record toggled off): cleared, so the draft
  // matches the plan (Ryan, 2026-12-17). Fields Stripe filled itself are never cleared here.
  for (const f of ours) {
    if (!isFileField(f) || files.some((x) => x.field === f) || !now[f]) continue;
    rows.push({ field: f, label: fileFieldLabel(f), kind: "file", action: "remove", nowFile: now[f] });
  }
  const filled = new Set(rows.map((r) => r.field));
  const kept = Object.entries(now).filter(([k, v]) => v && !filled.has(k)).map(([k]) => k);
  return { rows, kept };
}

/** A stable short hash of the plan, so "Stage" runs only what the summary showed. FNV-1a, hex. */
export function planHash(parts: unknown): string {
  const s = JSON.stringify(parts);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

/** pdf-lib's standard fonts are WinAnsi: anything outside Latin-1 is replaced, never dropped silently. */
export function winAnsi(s: string): string {
  return s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/…/g, "...")
    .replace(/\r/g, "").replace(/[^\n\x20-\x7e\xa0-\xff]/g, "?");
}

/** "Dec 19, 5:59 PM": a Stripe deadline (true UTC) in Central time, for the staged line. */
export function deadlineLabel(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
}


// ── Which app screens a dispute gets (Ryan, 2026-12-16). One function for the packet and the page checklist. ──
export type ScreenNoteRow = { kind: ScreenKind; found: boolean; text: string };
export type ScreenPick = { screen: AppScreen; field: "customer_signature" | "cancellation_policy"; title: string; caption: string };
/**
 * - A pre-1.90 signup (no terms version recorded: a terms row without one, or no row from before rows began) gets
 *   NO app screens until what those builds showed is confirmed.
 * - The signup sheet: by the signup terms version and app version.
 * - Membership Terms pages: only for terms versions after 2026-11; the 2026-11 page (25-day text) is never attached.
 * - The cancel sheet: by the app version on the cancel record.
 */
export function screenPlan(ev: DisputeEvidence | null, isMembershipCharge: boolean, screens: AppScreen[], enabled: boolean): { notes: ScreenNoteRow[]; picks: ScreenPick[] } {
  const notes: ScreenNoteRow[] = [], picks: ScreenPick[] = [];
  if (!ev || !isMembershipCharge) return { notes, picks };
  const off = "The app screen library is not set up yet (migration 0284).";
  const tv = ev.terms?.termsVersion ?? null;
  const pre190 = !tv && (!!ev.terms || !ev.membership?.joinedAt || ev.membership.joinedAt < TERMS_RECORDED_FROM);
  if (pre190) {
    notes.push({ kind: "terms", found: false, text: "Signed up before 1.90: no app screens are attached until what those builds showed is confirmed." });
    return { notes, picks };
  }
  if (ev.terms) {
    const m = screenFor(screens, "signup", ev.terms.termsVersion, ev.terms.appVersion);
    if (m.screen) {
      notes.push({ kind: "signup", found: true, text: `Signup screen for terms version ${m.screen.termsVersion} is on file.` });
      picks.push({ screen: m.screen, field: "customer_signature", title: "Signup charge sheet (app screen)", caption: screenCaption("signup", ev.terms.appVersion, m.screen) });
    } else notes.push({ kind: "signup", found: false, text: enabled ? m.why : off });
  }
  const version = tv && tv !== "2026-11" ? tv : null;
  const pages = version ? termsScreensFor(screens, version, ev.terms?.appVersion ?? null, false) : [];
  for (const s of pages) picks.push({ screen: s, field: "cancellation_policy", title: "Membership Terms (app screen)", caption: termsScreenCaption(s, ev.terms?.appVersion ?? null, false) });
  notes.push(pages.length
    ? { kind: "terms", found: true, text: `Membership Terms pages for terms version ${version} are on file.` }
    : { kind: "terms", found: false, text: !enabled ? off
      : version ? `No Membership Terms pages are on file for terms version ${version}. Add them under App screens.`
      : tv === "2026-11" ? "Terms 2026-11: the Terms page (25-day text) is not attached; the sign-up sheet line leads the policy."
      : "No terms version for this membership, so no Membership Terms page can be matched." });
  if (ev.cancel) {
    const m = cancelScreenFor(screens, ev.cancel.appVersion, tv);
    if (m.screen) {
      notes.push({ kind: "cancel", found: true, text: `Cancel screen for terms version ${m.screen.termsVersion} is on file.` });
      picks.push({ screen: m.screen, field: "cancellation_policy", title: "Cancel sheet (app screen)", caption: screenCaption("cancel", ev.cancel.appVersion, m.screen) });
    } else notes.push({ kind: "cancel", found: false, text: enabled ? m.why : off });
  }
  return { notes, picks };
}
