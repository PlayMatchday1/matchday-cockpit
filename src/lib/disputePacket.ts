import "server-only";
// Disputes page: the packet (Ryan, 2026-12-16). Assembles, for ONE dispute, everything that goes to Stripe:
//   - the text fields (disputesModel.evidenceFields),
//   - the generated record pages (disputeRecords),
//   - the app screens from the library that match this dispute's terms version exactly,
//   - the files staff dropped or pasted onto the dispute,
// and turns each Stripe FILE field into ONE PDF (Stripe takes one file per field), compressed until the whole
// packet fits Stripe's 4.5 MB. Pure assembly: no Stripe write here. The stage route does that.
//
// The tables dispute_app_screens / dispute_uploads come with migration 0284. Until it is applied the packet
// still builds (records and text) and the page says uploads and the screen library are off.

import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import sharp from "sharp";
import { makeServerClient } from "@/lib/supabaseServer";
import { disputeDetail, type DisputeDetail } from "@/lib/disputesServer";
import { readExtras, buildDocs, renderDoc, RECORD_FIELD, type RecordKind } from "@/lib/disputeRecords";
import { evidenceFields, centralDate, money, reasonLabel, alreadyRefunded, TERMS_RECORDED_FROM } from "@/lib/disputesModel";
import {
  FILE_FIELD_KEYS, TEXT_FIELDS, fileFieldLabel, isFileField, screenFor, screenCaption, cancelScreenFor, termsScreensFor, termsScreenCaption, totalsOf, planHash, winAnsi,
  type AppScreen, type FileField, type PacketItem, type FieldFile, type PacketTotals, type ScreenKind,
} from "@/lib/disputePacketModel";

export const EVIDENCE_BUCKET = "dispute-evidence";
const missing = (msg: string | undefined) => !!msg && /(dispute_app_screens|dispute_uploads)/i.test(msg) && /(does not exist|schema cache|could not find)/i.test(msg);

export type UploadRow = {
  id: string; disputeId: string; field: FileField; caption: string | null; position: number;
  fileName: string; contentType: string; sizeBytes: number; uploadedAt: string; uploadedBy: string; storagePath: string;
};

export async function readScreens(): Promise<{ enabled: boolean; screens: (AppScreen & { storagePath: string })[] }> {
  const sb = makeServerClient();
  const { data, error } = await sb.from("dispute_app_screens")
    .select("id, kind, terms_version, app_min, app_max, storage_path, file_name, content_type, size_bytes, uploaded_by, uploaded_at")
    .is("removed_at", null).order("uploaded_at", { ascending: false }).limit(500);
  if (error) { if (missing(error.message)) return { enabled: false, screens: [] }; throw new Error(`Could not read the app screens: ${error.message}`); }
  const names = await staffNames((data ?? []).map((r) => r.uploaded_by as string));
  return { enabled: true, screens: (data ?? []).map((r) => ({
    id: r.id as string, kind: r.kind as ScreenKind, termsVersion: r.terms_version as string, appMin: (r.app_min as string | null) ?? null,
    appMax: (r.app_max as string | null) ?? null, fileName: r.file_name as string, contentType: r.content_type as string,
    sizeBytes: Number(r.size_bytes), uploadedAt: r.uploaded_at as string, uploadedBy: names.get(r.uploaded_by as string) ?? "Unknown",
    storagePath: r.storage_path as string,
  })) };
}

export async function readUploads(disputeId: string): Promise<{ enabled: boolean; uploads: UploadRow[] }> {
  const sb = makeServerClient();
  const { data, error } = await sb.from("dispute_uploads")
    .select("id, dispute_id, evidence_field, caption, position, storage_path, file_name, content_type, size_bytes, uploaded_by, uploaded_at")
    .eq("dispute_id", disputeId).is("removed_at", null).order("position").order("uploaded_at").limit(100);
  if (error) { if (missing(error.message)) return { enabled: false, uploads: [] }; throw new Error(`Could not read the uploaded files: ${error.message}`); }
  const names = await staffNames((data ?? []).map((r) => r.uploaded_by as string));
  return { enabled: true, uploads: (data ?? []).map((r) => ({
    id: r.id as string, disputeId: r.dispute_id as string, field: r.evidence_field as FileField, caption: (r.caption as string | null) ?? null,
    position: Number(r.position), fileName: r.file_name as string, contentType: r.content_type as string, sizeBytes: Number(r.size_bytes),
    uploadedAt: r.uploaded_at as string, uploadedBy: names.get(r.uploaded_by as string) ?? "Unknown", storagePath: r.storage_path as string,
  })) };
}

export async function staffNames(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const u = [...new Set(ids.filter(Boolean))];
  if (!u.length) return out;
  const { data } = await makeServerClient().from("app_users").select("id, full_name, email").in("id", u);
  for (const r of (data ?? []) as { id: string; full_name: string | null; email: string }[]) out.set(r.id, r.full_name || r.email);
  return out;
}

async function download(path: string): Promise<Buffer> {
  const { data, error } = await makeServerClient().storage.from(EVIDENCE_BUCKET).download(path);
  if (error || !data) throw new Error(`Could not read a stored file: ${error?.message ?? "no data"}`);
  return Buffer.from(await data.arrayBuffer());
}

// ── Building ──────────────────────────────────────────────────────────────────────────────────
type Source =
  | { key: string; source: "record"; field: FileField; title: string; pngs: Buffer[]; defaultOn: boolean; excludedWhy?: string }
  | { key: string; source: "screen" | "upload"; field: FileField; title: string; caption: string | null; contentType: string; bytes: Buffer };

export type ScreenNote = { kind: ScreenKind; found: boolean; text: string };
export type Packet = {
  detail: DisputeDetail;
  items: PacketItem[];
  itemErrors: Record<string, string>;
  files: (FieldFile & { pdf: Uint8Array })[];
  text: Record<string, string>;
  totals: PacketTotals;
  screenNotes: ScreenNote[];
  uploadsEnabled: boolean;
  screensEnabled: boolean;
  uploads: UploadRow[];
  hash: string;
  level: number; // which compression step was needed (0 = none beyond the default)
};

const renderCache = new Map<string, { at: number; pngs: Buffer[] }>();
const RENDER_MS = 3 * 60_000;

/** Builds the packet for one dispute. `toggles` turns generated records on or off (key → included). */
export async function buildPacket(disputeId: string, toggles: Record<string, boolean> = {}): Promise<Packet | null> {
  const detail = await disputeDetail(disputeId);
  if (!detail) return null;
  const { row, evidence: ev, matchFee: mf } = detail;
  const sources: Source[] = [];
  // What each item CONTAINS, for the plan hash: a record's content, an upload's or screen's id and size.
  const contentOf = new Map<string, string>();
  const screenNotes: ScreenNote[] = [];
  const readErrors: Record<string, string> = {};
  const fetchOr = async (key: string, path: string): Promise<Buffer | null> => {
    try { return await download(path); } catch (e) { readErrors[key] = `${e instanceof Error ? e.message : "Could not read the file"}. It is left out.`; return null; }
  };

  // Generated records.
  if (row.member && (ev || mf)) {
    const extras = await readExtras(row, ev, mf, ev?.invoiceId ?? null);
    const docs = buildDocs(row, ev, mf, extras);
    const day = new Date().toISOString().slice(0, 10);
    for (const doc of docs) {
      const docHash = planHash(doc);
      contentOf.set(`record:${doc.kind}`, docHash);
      const ck = `${disputeId}:${day}:${docHash}`;
      let hit = renderCache.get(ck);
      if (!hit || Date.now() - hit.at > RENDER_MS) { hit = { at: Date.now(), pngs: await renderDoc(doc) }; renderCache.set(ck, hit); }
      const zeroUsage = doc.kind === "usage" && (ev?.periodMatches ?? []).filter((x) => x.checkedIn).length === 0;
      sources.push({ key: `record:${doc.kind}`, source: "record", field: RECORD_FIELD[doc.kind as RecordKind], title: doc.title, pngs: hit.pngs,
        defaultOn: !zeroUsage, excludedWhy: zeroUsage ? "Off to start with: it shows no matches played in the charged period, which does not help. Include it if you want the bank to see it." : undefined });
    }
  }

  // App screens (Ryan, 2026-12-16). A pre-1.90 signup (no terms version recorded: a terms row without one, or no
  // row from before rows began) gets NO app screens until what those builds showed is confirmed. Terms 2026-11 gets
  // its sign-up sheet but never the 2026-11 Terms page (25-day text). Terms pages attach for versions after 2026-11.
  const lib = await readScreens().catch(() => ({ enabled: false, screens: [] as (AppScreen & { storagePath: string })[] }));
  const tv = ev?.terms?.termsVersion ?? null;
  const pre190 = !!ev && row.isMembershipCharge && !tv && (!!ev.terms || !ev.membership?.joinedAt || ev.membership.joinedAt < TERMS_RECORDED_FROM);
  if (pre190) screenNotes.push({ kind: "terms", found: false, text: "Signed up before 1.90: no app screens are attached until what those builds showed is confirmed." });
  if (ev?.terms && !pre190) {
    const m = screenFor(lib.screens, "signup", ev.terms.termsVersion, ev.terms.appVersion);
    if (m.screen) {
      const s = lib.screens.find((x) => x.id === m.screen!.id)!;
      screenNotes.push({ kind: "signup", found: true, text: `Signup screen for terms version ${s.termsVersion} is on file.` });
      const bytes = await fetchOr(`screen:${s.id}`, s.storagePath);
      if (bytes) sources.push({ key: `screen:${s.id}`, source: "screen", field: "customer_signature", title: "Signup charge sheet (app screen)",
        caption: screenCaption("signup", ev.terms.appVersion, s), contentType: s.contentType, bytes });
    } else screenNotes.push({ kind: "signup", found: false, text: lib.enabled ? m.why : "The app screen library is not set up yet (migration 0284)." });
  }
  if (ev && row.isMembershipCharge && !pre190) {
    const version = tv && tv !== "2026-11" ? tv : null;
    const pages = version ? termsScreensFor(lib.screens, version, ev.terms?.appVersion ?? null, false) : [];
    for (const s0 of pages) {
      const s = lib.screens.find((x) => x.id === s0.id)!;
      const bytes = await fetchOr(`screen:${s.id}`, s.storagePath);
      if (bytes) sources.push({ key: `screen:${s.id}`, source: "screen", field: "cancellation_policy", title: "Membership Terms (app screen)",
        caption: termsScreenCaption(s, ev.terms?.appVersion ?? null, false), contentType: s.contentType, bytes });
    }
    screenNotes.push(pages.length
      ? { kind: "terms", found: true, text: `Membership Terms pages for terms version ${version} are on file.` }
      : { kind: "terms", found: false, text: !lib.enabled ? "The app screen library is not set up yet (migration 0284)."
        : version ? `No Membership Terms pages are on file for terms version ${version}. Add them under App screens.`
        : tv === "2026-11" ? "Terms 2026-11: the Terms page (25-day text) is not attached; the sign-up sheet line leads the policy."
        : "No terms version for this membership, so no Membership Terms page can be matched." });
  }
  if (ev?.cancel && !pre190) {
    const m = cancelScreenFor(lib.screens, ev.cancel.appVersion, ev.terms?.termsVersion ?? null);
    if (m.screen) {
      const s = lib.screens.find((x) => x.id === m.screen!.id)!;
      screenNotes.push({ kind: "cancel", found: true, text: `Cancel screen for terms version ${s.termsVersion} is on file.` });
      const bytes = await fetchOr(`screen:${s.id}`, s.storagePath);
      if (bytes) sources.push({ key: `screen:${s.id}`, source: "screen", field: "cancellation_policy", title: "Cancel sheet (app screen)",
        caption: screenCaption("cancel", ev.cancel.appVersion, s), contentType: s.contentType, bytes });
    } else screenNotes.push({ kind: "cancel", found: false, text: lib.enabled ? m.why : "The app screen library is not set up yet (migration 0284)." });
  }

  // Staff uploads.
  const up = await readUploads(disputeId).catch(() => ({ enabled: false, uploads: [] as UploadRow[] }));
  for (const u of up.uploads) {
    const bytes = await fetchOr(`upload:${u.id}`, u.storagePath);
    // An unreadable upload still shows in the list (with its error) so staff can remove or re-add it.
    sources.push({ key: `upload:${u.id}`, source: "upload", field: u.field, title: u.fileName, caption: u.caption, contentType: u.contentType, bytes: bytes ?? Buffer.alloc(0) });
  }

  // Order: Stripe field order; inside a field screens, then records, then uploads (by position). The timeline
  // goes FIRST: the front of the first file field. A refunded charge's payment history goes first after it.
  const refunded = alreadyRefunded(row, ev?.refunds ?? mf?.refunds, ev?.credits ?? mf?.credits);
  const tl = sources.find((x) => x.key === "record:timeline");
  const pay = sources.find((x) => x.key === "record:payments");
  const rest = sources.filter((x) => x !== tl && !(refunded && x === pay));
  const firstField = [...rest, ...(refunded && pay ? [pay] : [])].map((x) => x.field).sort((a, b) => FILE_FIELD_KEYS.indexOf(a) - FILE_FIELD_KEYS.indexOf(b))[0] ?? "uncategorized_file";
  if (tl) tl.field = firstField;
  if (refunded && pay) pay.field = firstField;
  const rank = (s: Source) => (s === tl ? -2 : refunded && s === pay ? -1 : s.source === "screen" ? 0 : s.source === "record" ? 1 : 2);
  sources.sort((a, b) => FILE_FIELD_KEYS.indexOf(a.field) - FILE_FIELD_KEYS.indexOf(b.field) || rank(a) - rank(b));
  const included = (s: Source) => (s.source === "record" ? (toggles[s.key] ?? s.defaultOn) : true);

  const text = evidenceFields(row, ev, mf);
  // Compression ladder: stop at the first step that fits.
  const LEVELS = [{ q: 80, s: 1 }, { q: 65, s: 0.85 }, { q: 50, s: 0.7 }, { q: 40, s: 0.55 }];
  let built: { files: (FieldFile & { pdf: Uint8Array })[]; items: PacketItem[]; errors: Record<string, string> } | null = null;
  let level = 0;
  for (; level < LEVELS.length; level++) {
    built = await buildFiles(sources, included, LEVELS[level]);
    const t = totalsOf(built.files, text, row.cardBrand);
    if (t.bytes <= t.maxBytes) break;
  }
  if (level === LEVELS.length) level = LEVELS.length - 1;
  const totals = totalsOf(built!.files, text, row.cardBrand);
  // The hash is over what the packet CONTAINS, never the built bytes: the PDF and image encoders do not give the
  // same byte count twice (77,225 then 77,224 for one receipt, 2026-12-16), which made every staging a 409.
  const content = sources.filter(included).map((x) => [x.key, x.field, contentOf.get(x.key) ?? (x.source === "record" ? "" : `${x.bytes.length}:${x.caption ?? ""}`)]);
  const hash = planHash({ text, files: built!.files.map((f) => [f.field, f.items, f.pages]), content, level });
  return {
    detail, items: built!.items, itemErrors: { ...built!.errors, ...readErrors }, files: built!.files, text, totals, screenNotes,
    uploadsEnabled: up.enabled, screensEnabled: lib.enabled, uploads: up.uploads, hash, level,
  };
}

const LETTER = { w: 612, h: 792 };
const MARGIN = 40;

export async function buildFiles(sources: Source[], included: (s: Source) => boolean, lv: { q: number; s: number }) {
  const files: (FieldFile & { pdf: Uint8Array })[] = [];
  const items: PacketItem[] = [];
  const errors: Record<string, string> = {};
  for (const field of FILE_FIELD_KEYS) {
    const mine = sources.filter((s) => s.field === field);
    if (!mine.length) continue;
    const doc = await PDFDocument.create({ updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const keys: string[] = [];
    for (const s of mine) {
      const on = included(s);
      const before = doc.getPageCount();
      let bytes = 0;
      if (on) {
        try {
          if (s.source === "record") {
            for (const png of s.pngs) {
              const img = await doc.embedPng(png);
              const p = doc.addPage([LETTER.w, LETTER.h]);
              p.drawImage(img, { x: 0, y: 0, width: LETTER.w, height: LETTER.h });
              bytes += png.length;
            }
          } else if (s.contentType === "application/pdf") {
            const src = await PDFDocument.load(s.bytes);
            if (s.caption) captionPage(doc, font, s.caption);
            const pages = await doc.copyPages(src, src.getPageIndices());
            pages.forEach((p) => doc.addPage(p));
            bytes = s.bytes.length;
          } else {
            const jpg = await sharp(s.bytes).rotate().flatten({ background: "#ffffff" })
              .resize({ width: Math.round(1100 * lv.s), height: Math.round(1500 * lv.s), fit: "inside", withoutEnlargement: true })
              .jpeg({ quality: lv.q, mozjpeg: true }).toBuffer();
            const img = await doc.embedJpg(jpg);
            const p = doc.addPage([LETTER.w, LETTER.h]);
            let top = LETTER.h - MARGIN;
            if (s.caption) top = drawWrapped(p, font, s.caption, MARGIN, top, LETTER.w - MARGIN * 2, 12) - 10;
            const boxW = LETTER.w - MARGIN * 2, boxH = top - MARGIN;
            const k = Math.min(boxW / img.width, boxH / img.height);
            p.drawImage(img, { x: (LETTER.w - img.width * k) / 2, y: top - img.height * k, width: img.width * k, height: img.height * k });
            bytes = jpg.length;
          }
          keys.push(s.key);
        } catch (e) {
          errors[s.key] = s.source !== "record" && s.contentType === "application/pdf"
            ? "This PDF could not be read (it may be password protected or damaged). It is left out."
            : `This file could not be used: ${e instanceof Error ? e.message.slice(0, 120) : "unreadable"}. It is left out.`;
          while (doc.getPageCount() > before) doc.removePage(doc.getPageCount() - 1);
        }
      }
      items.push({ key: s.key, source: s.source, field: s.field, title: s.title, caption: s.source === "record" ? null : s.caption,
        included: on && !errors[s.key], excludedWhy: s.source === "record" && !on ? s.excludedWhy : undefined,
        pages: doc.getPageCount() - before, bytes });
    }
    if (!keys.length) continue;
    const pdf = await doc.save({ useObjectStreams: true });
    files.push({ field, items: keys, pages: doc.getPageCount(), bytes: pdf.length, pdf });
  }
  return { files, items, errors };
}

function captionPage(doc: PDFDocument, font: PDFFont, caption: string) {
  const p = doc.addPage([LETTER.w, LETTER.h]);
  drawWrapped(p, font, caption, MARGIN, LETTER.h - MARGIN, LETTER.w - MARGIN * 2, 12);
}

/** Wraps WinAnsi text to a width; a word longer than the line (a user agent) is cut by characters. */
function wrapLines(font: PDFFont, text: string, width: number, size: number): string[] {
  const out: string[] = [];
  for (const para of winAnsi(text).split("\n")) {
    let line = "";
    for (const word of para.split(/\s+/)) {
      const tryLine = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(tryLine, size) <= width) { line = tryLine; continue; }
      if (line) out.push(line);
      let w = word;
      while (font.widthOfTextAtSize(w, size) > width) {
        let n = w.length;
        while (n > 1 && font.widthOfTextAtSize(w.slice(0, n), size) > width) n--;
        out.push(w.slice(0, n)); w = w.slice(n);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

/** Draws wrapped text; returns the y below the last line. */
function drawWrapped(p: PDFPage, font: PDFFont, text: string, x: number, y: number, width: number, size: number, color = rgb(0.06, 0.16, 0.13)): number {
  for (const line of wrapLines(font, text, width, size)) { p.drawText(line, { x, y: y - size, size, font, color }); y -= size * 1.35; }
  return y;
}

/**
 * "Download packet (PDF)": a cover, every text field under its Stripe name, then every file field's pages, in
 * Stripe field order. For someone who wants to submit by hand.
 */
export async function packetPdf(pk: Packet): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const r = pk.detail.row;
  let p = doc.addPage([LETTER.w, LETTER.h]);
  let y = LETTER.h - MARGIN;
  const need = (h: number) => { if (y - h < MARGIN) { p = doc.addPage([LETTER.w, LETTER.h]); y = LETTER.h - MARGIN; } };
  p.drawText("Dispute evidence packet", { x: MARGIN, y: y - 20, size: 20, font: bold }); y -= 34;
  y = drawWrapped(p, font, [
    `Stripe dispute ${r.id}`,
    `${pk.detail.evidence?.customerName ?? pk.detail.matchFee?.customerName ?? r.member?.name ?? "Player"}${r.member ? ` (MatchDay player ${r.member.userId})` : ""}`,
    `${money(r.amountCents)}${r.chargedAt ? ` charged ${centralDate(r.chargedAt)}` : ""} · reason: ${reasonLabel(r.reason).toLowerCase()}`,
    `MatchDay record, generated ${centralDate(new Date().toISOString())} from production data.`,
  ].join("\n"), MARGIN, y, LETTER.w - MARGIN * 2, 12) - 8;
  y = drawWrapped(p, font, `Files, in this order: ${pk.files.map((f) => `${fileFieldLabel(f.field)} (${f.field}, ${f.pages} ${f.pages === 1 ? "page" : "pages"})`).join("; ") || "none"}.`, MARGIN, y, LETTER.w - MARGIN * 2, 12) - 16;
  for (const f of TEXT_FIELDS) {
    const t = pk.text[f.key];
    if (!t) continue;
    need(60);
    p.drawText(winAnsi(`${f.label} (${f.key})`), { x: MARGIN, y: y - 13, size: 13, font: bold }); y -= 22;
    for (const line of wrapLines(font, t, LETTER.w - MARGIN * 2, 12)) {
      need(17);
      p.drawText(line, { x: MARGIN, y: y - 12, size: 12, font, color: rgb(0.06, 0.16, 0.13) }); y -= 16.2;
    }
    y -= 12;
  }
  for (const f of pk.files) {
    const src = await PDFDocument.load(f.pdf);
    const pages = await doc.copyPages(src, src.getPageIndices());
    pages.forEach((pg) => doc.addPage(pg));
  }
  return doc.save({ useObjectStreams: true });
}

/** One generated record's pages, for the page's preview. Shares the render cache with buildPacket. */
export async function recordPages(disputeId: string, kind: RecordKind): Promise<Buffer[] | null> {
  const detail = await disputeDetail(disputeId);
  if (!detail || !detail.row.member) return null;
  const { row, evidence: ev, matchFee: mf } = detail;
  if (!ev && !mf) return null;
  const extras = await readExtras(row, ev, mf, ev?.invoiceId ?? null);
  const doc = buildDocs(row, ev, mf, extras).find((d) => d.kind === kind);
  if (!doc) return null;
  const ck = `${disputeId}:${new Date().toISOString().slice(0, 10)}:${planHash(doc)}`;
  let hit = renderCache.get(ck);
  if (!hit || Date.now() - hit.at > RENDER_MS) { hit = { at: Date.now(), pngs: await renderDoc(doc) }; renderCache.set(ck, hit); }
  return hit.pngs;
}

export { isFileField };
