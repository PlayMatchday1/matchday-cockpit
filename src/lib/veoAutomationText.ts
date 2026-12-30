// Wording for the Veo films tab. Pure, so the guard can assert it. No em dashes in any of it.

import { CITY_CODE_TO_DISPLAY } from "./scheduleReconcile";

export type FilmStatus = "posted" | "posted_both" | "pick" | "done";

/** The printed serial when staff have typed it in, else the first 8 characters of Veo's camera ID. */
export function cameraLabel(serial: string | null | undefined, cameraId: string): string {
  const s = (serial ?? "").trim();
  return s || `Camera ${cameraId.slice(0, 8)}`;
}

export function cityName(code: string): string {
  const n = CITY_CODE_TO_DISPLAY[code] ?? code;
  return n === "OKC" ? "Oklahoma City" : n;
}

/** "Dec 29, 9:12 PM" (withDate) or "9:12 PM", in the given IANA zone. A true instant in, a wall clock out. */
export function clockIn(ms: number, timeZone: string, withDate: boolean): string {
  return new Intl.DateTimeFormat("en-US", withDate
    ? { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }
    : { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(ms));
}

export function filmStatus(status: string, chats: number): FilmStatus {
  if (status === "posted") return chats > 1 ? "posted_both" : "posted";
  if (status === "dismissed") return "done";
  return "pick";
}

export const FILM_STATUS_LABEL: Record<FilmStatus, string> = { posted: "Posted", posted_both: "Posted to both", pick: "Pick match", done: "Done" };

/** A serial as staff type it: "vc3 133090" and "VC3-133090" are the same. Null when it is not one. */
export function normalizeSerial(input: string): string | null {
  const s = input.trim().toUpperCase().replace(/\s+/g, "-");
  if (!s) return null;
  return /^[A-Z0-9]{2,5}-[0-9]{3,8}$/.test(s) ? s : null;
}
