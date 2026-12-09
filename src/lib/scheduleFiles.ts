// FIELD SCHEDULE FILES (Ryan, 2026-12-09). A field's schedule can be an attached file in the
// private `field-schedules` bucket instead of a Drive link (migration 0281, venue_schedule_files).
//
// PURE: no imports, so the browser, the route and a bare node check can all load it. The browser
// checks a file here before asking to upload it; the route checks the same things again, and the
// bucket's own file_size_limit and allowed_mime_types check them a third time.
//
// THE CONTENT TYPE COMES FROM THE EXTENSION, never from the browser. Chrome reports a .heic as ""
// and Windows reports a .csv as application/vnd.ms-excel, so File.type is not a contract. One
// extension, one content type, and the upload is sent with that type.

export const SCHEDULE_BUCKET = "field-schedules";
export const SCHEDULE_MAX_BYTES = 20 * 1024 * 1024;
/** How long an "Open schedule" link lasts. Minted per click, never stored. */
export const SCHEDULE_OPEN_TTL_S = 300;

const BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  heic: "image/heic",
  heif: "image/heif",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  csv: "text/csv",
};
/** What a browser can show in a tab. Everything else opens as a download under its own name. */
const INLINE = new Set(["application/pdf", "image/jpeg", "image/png"]);

/** The file input's accept attribute. */
export const SCHEDULE_ACCEPT = Object.keys(BY_EXT).map((e) => `.${e}`).join(",");

export function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name.trim());
  return m ? m[1].toLowerCase() : "";
}

export function contentTypeFor(name: string): string | null {
  return BY_EXT[extOf(name)] ?? null;
}

export function opensInline(contentType: string): boolean {
  return INLINE.has(contentType);
}

export type FileCheck = { ok: true; contentType: string } | { ok: false; error: string };

/** The one check, used by the card before upload and by the route before signing. */
export function checkScheduleFile(name: string, sizeBytes: number): FileCheck {
  const contentType = contentTypeFor(name);
  if (!contentType) return { ok: false, error: "That file type is not accepted. Use a PDF, an image (JPG, PNG, HEIC) or a spreadsheet (Excel, CSV)." };
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return { ok: false, error: "That file is empty." };
  if (sizeBytes > SCHEDULE_MAX_BYTES) return { ok: false, error: `That file is ${(sizeBytes / 1048576).toFixed(1)} MB. The limit is 20 MB.` };
  return { ok: true, contentType };
}

/** The name people see: the uploaded name, path parts stripped, at most 200 characters. */
export function displayName(name: string): string {
  return name.replace(/.*[\\/]/, "").trim().slice(0, 200);
}

/** A safe object-key segment: anything outside [A-Za-z0-9._-] becomes "_". */
export function keyName(name: string): string {
  const ext = extOf(name);
  const base = displayName(name).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  const safe = base.slice(0, 120);
  return safe && !safe.startsWith(".") && extOf(safe) === ext ? safe : `schedule.${ext || "bin"}`;
}

/** '{venueId}/{uuid}/{keyName}'. */
export function schedulePath(venueId: number, uuid: string, name: string): string {
  return `${venueId}/${uuid}/${keyName(name)}`;
}

const PATH_RE = /^(\d+)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([A-Za-z0-9._-]{1,120})$/;

/** Is this a path this module would have built for this venue? */
export function parseSchedulePath(path: string, venueId: number): { dir: string; key: string } | null {
  const m = PATH_RE.exec(path);
  if (!m || Number(m[1]) !== venueId) return null;
  return { dir: `${m[1]}/${m[2]}`, key: m[3] };
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Dec 9, 2026" in America/Chicago. */
export function uploadedOn(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", year: "numeric", month: "numeric", day: "numeric" })
    .formatToParts(new Date(iso));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return `${MON[get("month") - 1]} ${get("day")}, ${get("year")}`;
}

export function sizeLabel(bytes: number): string {
  return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export type ScheduleFile = {
  id: string; venueId: number; fileName: string; contentType: string; sizeBytes: number;
  uploadedAt: string; uploadedBy: string;
};
