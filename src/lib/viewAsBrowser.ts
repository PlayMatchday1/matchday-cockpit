/* VIEW AS, THE BROWSER'S HALF (Ryan, 2027-01-02). The server decides everything (viewAs.ts, proxy.ts); this keeps one
 * person's data out of the other's pages.
 *   - Who a page is for is fixed when it loads. If another tab starts or stops a View as, this page's next request, or
 *     the next time it is looked at, reloads it instead.
 *   - While viewing, nothing is taken from the browser's cache, and what pages remember in the browser is kept apart
 *     and thrown away at the end.
 *   - Reads a page makes straight from the database go through /api/view-as/db, and live updates are off.
 * Loaded by lib/supabase.ts, so it is in place before any page reads or asks for anything. */
export type Viewing = { label: string; until: number; started: number };
const MARK = "clubhouse_viewing", KEPT = "va:", ROUTE = "/api/view-as";
const inBrowser = typeof window !== "undefined" && typeof document !== "undefined";

export function parseMark(cookie: string): Viewing | null {
  const raw = cookie.split(/;\s*/).find((c) => c.startsWith(`${MARK}=`))?.slice(MARK.length + 1);
  if (!raw) return null;
  try {
    const v = JSON.parse(decodeURIComponent(raw)) as Partial<Viewing>;
    return typeof v.label === "string" && typeof v.until === "number" && typeof v.started === "number" ? (v as Viewing) : null;
  } catch { return null; }
}
const now = () => (inBrowser ? parseMark(document.cookie) : null);
const atLoad = now();
/** Who this page was loaded as: null is yourself. */
export const viewingAs = (): Viewing | null => atLoad;
/** PURE: is the page out of step with the browser's View as? */
export const outOfStep = (a: Viewing | null, b: Viewing | null) => (a?.started ?? null) !== (b?.started ?? null);

let leaving = false;
function reloadOnce() { if (!leaving) { leaving = true; window.location.reload(); } }
const never = () => new Promise<never>(() => {});
const realFetch: typeof fetch | null = inBrowser ? window.fetch.bind(window) : null;

/** Before any request: the page it belongs to must still be current, and a finished View as ends itself. */
async function ready(): Promise<void> {
  if (!inBrowser) return;
  if (leaving || outOfStep(atLoad, now())) { reloadOnce(); return never(); }
  if (atLoad && Date.now() >= atLoad.until) { void stopViewing("expired").catch(() => {}); return never(); }
}

/** End it: logged on the server, then this tab and every other loads again as you. Throws if the server would not. */
export async function stopViewing(reason: "exit" | "expired" | "signout", go?: string): Promise<void> {
  if (!realFetch || !atLoad) return;
  const end = async () => {
    if (outOfStep(atLoad, now())) return; // another tab has ended it, and it is logged once
    const r = await realFetch(ROUTE, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }), cache: "no-store" });
    if (!r.ok) throw new Error(((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}`);
  };
  if (navigator.locks) await navigator.locks.request("clubhouse-view-as-stop", end); else await end();
  forget();
  leaving = true;
  if (go) window.location.replace(go); else window.location.reload();
}

/** Start: the server logs it and sets the cookies; the whole page then loads as that person. */
export async function startViewing(targetId: string, bearer: string): Promise<{ appUser: unknown }> {
  if (!realFetch) throw new Error("No browser");
  const r = await realFetch(ROUTE, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` }, body: JSON.stringify({ targetId }), cache: "no-store" });
  const j = (await r.json().catch(() => ({}))) as { error?: string; appUser?: unknown };
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  forget();
  leaving = true;
  return { appUser: j.appUser };
}

/** What pages remembered while viewing. Also run on your own pages, for one that ended with the browser closed. */
function forget() {
  for (const s of [window.localStorage, window.sessionStorage]) {
    try {
      const mine: string[] = [];
      for (let i = 0; i < s.length; i++) { const k = s.key(i); if (k?.startsWith(KEPT)) mine.push(k); }
      for (const k of mine) Storage.prototype.removeItem.call(s, k);
    } catch { /* storage blocked */ }
  }
}

if (inBrowser && realFetch) {
  if (atLoad) {
    document.documentElement.dataset.viewing = "1"; // globals.css makes room for the bar
    // Everything but the sign-in itself (sb-…) is remembered under its own name while viewing.
    const P = Storage.prototype, get = P.getItem, set = P.setItem, del = P.removeItem;
    const name = (k: string) => (/^sb-|^supabase\.|^va:/.test(String(k)) ? k : KEPT + k);
    P.getItem = function (k: string) { return get.call(this, name(k)); };
    P.setItem = function (k: string, v: string) { set.call(this, name(k), v); };
    P.removeItem = function (k: string) { del.call(this, name(k)); };
    window.setTimeout(() => void stopViewing("expired").catch(() => {}), Math.max(0, atLoad.until - Date.now()));
  } else { try { forget(); } catch { /* storage blocked */ } }
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (u.origin !== window.location.origin || !u.pathname.startsWith("/api/")) return realFetch(input, init);
    await ready();
    return realFetch(input, atLoad ? { ...init, cache: "no-store" } : init);
  };
  const look = () => { if (document.visibilityState === "visible") void ready(); };
  document.addEventListener("visibilitychange", look);
  window.addEventListener("focus", look);
  window.addEventListener("pageshow", look); // the back button can bring back a page from before
}

/** The fetch the browser's database client uses. Yourself: as it always was. */
export async function dbFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (!inBrowser || !realFetch) return fetch(input, init);
  const url = input instanceof Request ? input.url : String(input), u = new URL(url), method = (init?.method ?? "GET").toUpperCase();
  const auth = u.pathname.startsWith("/auth/v1/");
  if (!auth) await ready();
  if (!atLoad || (auth && method !== "PUT")) return realFetch(input, init); // signing in, staying signed in, signing out
  const said = (message: string) => new Response(JSON.stringify({ message, code: "VIEW_AS", details: null, hint: null }), { status: 403, headers: { "content-type": "application/json" } });
  if (!u.pathname.startsWith("/rest/v1/")) return said("View as is read-only. Exit View as to make changes.");
  return window.fetch(`${ROUTE}/db?p=${encodeURIComponent(u.pathname.slice("/rest/v1/".length) + u.search)}`, { method, headers: init?.headers, signal: init?.signal });
}
