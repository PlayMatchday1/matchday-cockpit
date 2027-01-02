// RECEIPTS THE BOT SENDS ON ITS OWN (Ryan, 2026-12-31). Pure: no database, no Stripe, no clock.
//
// A player asks for a receipt. The bot sends the Stripe receipt link for a match payment, or the Stripe
// invoice link for a membership charge, and only to the phone that is on the player's own account.
//
// WHO GETS ONE. The number the player WRITES FROM must be on exactly one MatchDay account, and that
// account must be the one the chat is linked to. A phone number or an email typed in the chat proves
// nothing here: a chat linked from a typed number (the ordinary account flow allows that) fails this
// check, because the number it writes from is not the account's. Anything else sends nothing and goes
// to a person.
//
// THE MODEL NEVER SEES A LINK. It is given a list of payments, each with a short ref (R1, R2...), and
// writes the placeholder {receipt:R1} where the link belongs. The server fills it in after every check
// has passed, so a link can only ever be one that was read for this player, in this run. A link is read
// fresh from Stripe each time a player asks and is kept nowhere of its own: it exists in the reply.
//
// LINKS EXPIRE. Stripe: "links to receipts expire after 30 days" (docs.stripe.com/receipts), and an
// invoice link expires 30 days after the invoice finalizes, and is good for at least 10 days from when
// it is read through the API (docs.stripe.com/invoicing/hosted-invoice-page). A membership invoice is
// usually older than 30 days, so the promise the bot can make for both is the short one.

/** What a player writes when they want a receipt, in English or Spanish. */
export const RECEIPT_WORDS_RX = /\breceipts?\b|\binvoices?\b|\bproof of (?:payment|purchase)\b|\brecibos?\b|\bfacturas?\b|\bcomprobantes?\b/i;
export const asksForReceipt = (text: string) => RECEIPT_WORDS_RX.test(text);

export const RECEIPT_CATEGORY = "receipt";
/** Leads every "a person sends this one" reason, so the handoff can tell it apart: nothing goes out. */
export const RECEIPT_PERSON_LEAD = "Receipt:";
export const RECEIPT_NOT_OWN_PHONE = `${RECEIPT_PERSON_LEAD} the number this chat writes from isn't the phone on the linked account. A person sends it.`;
export const RECEIPT_NO_ACCOUNT = `${RECEIPT_PERSON_LEAD} no account is linked to this chat. A person sends it.`;
export const RECEIPT_MANY_ACCOUNTS = `${RECEIPT_PERSON_LEAD} this number is on more than one account. A person sends it.`;
export const RECEIPT_OTHER_ACCOUNT = `${RECEIPT_PERSON_LEAD} this player's city is on a different Stripe account from the US one, so it could not be checked from here. A person sends it.`;
export const RECEIPT_UNREADABLE = `${RECEIPT_PERSON_LEAD} Stripe couldn't be read. A person sends it.`;
export const RECEIPT_NOT_RUN = `${RECEIPT_PERSON_LEAD} the receipt check didn't run. A person sends it.`;

/* A QUESTION ABOUT A TAX LINE GOES TO A PERSON (Ryan, 2027-01-01). Stripe's membership receipt and invoice both print
 * "Total excluding tax" and the service fee on a line named after the Stripe tax rate (seen on staging test links:
 * the hosted invoice page AND the payment receipt behind it). We call that charge a service fee. The bot never
 * explains the line and never says whether it is or isn't a tax: nothing goes out, a person answers. */
const TAX_ASK_RX = /\btax(?:es|ed)?\b|\bexcluding tax\b|\bvat\b|\bimpuestos?\b|\biva\b/i;
export const asksAboutTax = (text: string) => TAX_ASK_RX.test(text);
export const TAX_QUESTION_REASON = `${RECEIPT_PERSON_LEAD} the player asks about a tax line. A person answers; the bot never explains it.`;

/* MEMBERSHIP RECEIPTS STAY WITH A PERSON (Ryan, 2027-01-01). Stripe's membership receipt and invoice both print
 * "Total excluding tax", so the bot sends links for MATCH PAYMENTS ONLY. A player who asks for a receipt and
 * names their membership (or the monthly charge, the subscription) gets nothing from the bot, whatever it drafted:
 * a person answers, and the bot never promises one. No membership invoice is read from Stripe at all. */
const MEMBERSHIP_WORDS_RX = /\bmemberships?\b|\bmonthly\b|\bsubscriptions?\b|\bmembres[ií]as?\b|\bmensual(?:idad)?\b|\bsuscripci[oó]n\b/i;
export const asksForMembershipReceipt = (text: string) => asksForReceipt(text) && MEMBERSHIP_WORDS_RX.test(text);
export const MEMBERSHIP_RECEIPT_REASON = `${RECEIPT_PERSON_LEAD} a membership receipt is sent by a person. The bot sends links for match payments only.`;

/** How many of each kind the model is offered: the newest. An older one goes to a person. */
export const RECEIPT_MATCH_CAP = 8;
export const RECEIPT_MEMBERSHIP_CAP = 6;
/** Links in one reply. A player asking for "all my receipts" gets a person. */
export const RECEIPT_LINKS_PER_REPLY = 3;
export const RECEIPT_OPEN_SOON = "The link expires, so open it and save it in the next few days.";

export type ReceiptItem = {
  ref: string;
  kind: "match" | "membership";
  /** The match's name, or "Membership". */
  what: string;
  /** For a match: its kickoff, wall clock at the field. Null when our copy doesn't hold the match. */
  kickoff: string | null;
  /** When the card was charged, ISO. */
  paidAt: string;
  amountCents: number;
  refundedCents: number;
  /** The Stripe receipt or invoice link. NEVER sent to the model, never logged. */
  url: string;
};

export type ReceiptAnswer =
  | { kind: "person"; reason: string }
  | { kind: "ready"; items: ReceiptItem[] };

export type ReceiptAccessIn = {
  /** crm_threads.player_id. */
  linkedPlayerId: number | null;
  /** Every account whose phone is the number this chat writes from. Null = it couldn't be read. */
  accountsOnThreadPhone: readonly { id: number }[] | null;
};

/** May this chat be sent a receipt on its own? Only the writing phone decides: nothing typed counts. */
export function receiptAccess(a: ReceiptAccessIn): { ok: true; playerId: number } | { ok: false; reason: string } {
  if (a.linkedPlayerId == null) return { ok: false, reason: RECEIPT_NO_ACCOUNT };
  if (a.accountsOnThreadPhone == null) return { ok: false, reason: RECEIPT_NOT_RUN };
  const ids = [...new Set(a.accountsOnThreadPhone.map((x) => Number(x.id)))];
  if (ids.length > 1) return { ok: false, reason: RECEIPT_MANY_ACCOUNTS };
  if (ids.length === 0 || ids[0] !== Number(a.linkedPlayerId)) return { ok: false, reason: RECEIPT_NOT_OWN_PHONE };
  return { ok: true, playerId: Number(a.linkedPlayerId) };
}

/* ── FROM STRIPE'S ROWS TO THE LIST ─────────────────────────────────────────────────────────────── */

export type ChargeIn = {
  id: string; created: number; amount: number; amount_refunded: number; status: string; paid: boolean;
  receipt_url: string | null; customer: string | null;
  metadata: Record<string, string | undefined> | null;
};
export type InvoiceIn = {
  id: string; created: number; amount_paid: number; status: string | null; customer: string | null;
  hosted_invoice_url: string | null;
  /** The subscription's metadata.userId as the invoice carries it, when it does. */
  userId: string | null;
  paidAt: number | null;
};

const idOf = (v: unknown): number | null => { const n = Number(String(v ?? "").trim()); return Number.isInteger(n) && n > 0 ? n : null; };
const STRIPE_LINK_RX = /^https:\/\/[a-z0-9.-]+\.stripe\.com\//i;
export const isStripeLink = (u: string | null | undefined): u is string => typeof u === "string" && STRIPE_LINK_RX.test(u);

/**
 * THE PLAYER'S OWN MATCH PAYMENTS, newest first. A charge is kept only when it is a paid match payment
 * (metadata.matchId or userMatchId) that names THIS player: metadata.userId equal to the account, or, when
 * the charge carries no userId, a Stripe customer that MatchDay marked with this account. A charge naming
 * anyone else is dropped, whatever customer it sits on.
 */
export function matchReceiptCharges(charges: readonly ChargeIn[], playerId: number, ownCustomers: ReadonlySet<string>): ChargeIn[] {
  return charges
    .filter((c) => c.status === "succeeded" && c.paid === true && isStripeLink(c.receipt_url))
    .filter((c) => { const m = c.metadata ?? {}; return idOf(m.matchId) != null || idOf(m.userMatchId) != null; })
    .filter((c) => {
      const named = idOf(c.metadata?.userId);
      if (named != null) return named === playerId;
      return c.customer != null && ownCustomers.has(c.customer);
    })
    .sort((a, b) => b.created - a.created);
}

/** The player's own paid membership invoices, newest first. One naming another account is dropped. */
export function membershipReceiptInvoices(invoices: readonly InvoiceIn[], playerId: number, ownCustomers: ReadonlySet<string>): InvoiceIn[] {
  return invoices
    .filter((i) => i.status === "paid" && i.amount_paid > 0 && isStripeLink(i.hosted_invoice_url))
    .filter((i) => {
      const named = idOf(i.userId);
      if (named != null) return named === playerId;
      return i.customer != null && ownCustomers.has(i.customer);
    })
    .sort((a, b) => b.created - a.created);
}

export type MatchLabel = { name: string | null; startDate: string | null };

/** The list the model picks from: the newest of each kind, match payments first, refs R1.. in that order. */
export function buildReceiptItems(charges: readonly ChargeIn[], invoices: readonly InvoiceIn[], matches: ReadonlyMap<number, MatchLabel>): ReceiptItem[] {
  const out: ReceiptItem[] = [];
  for (const c of charges.slice(0, RECEIPT_MATCH_CAP)) {
    const label = matches.get(idOf(c.metadata?.matchId) ?? -1);
    out.push({
      ref: "", kind: "match", what: label?.name?.trim() || "Match", kickoff: label?.startDate ?? null,
      paidAt: new Date(c.created * 1000).toISOString(), amountCents: c.amount, refundedCents: c.amount_refunded ?? 0, url: c.receipt_url!,
    });
  }
  for (const i of invoices.slice(0, RECEIPT_MEMBERSHIP_CAP)) {
    out.push({
      ref: "", kind: "membership", what: "Membership", kickoff: null,
      paidAt: new Date((i.paidAt ?? i.created) * 1000).toISOString(), amountCents: i.amount_paid, refundedCents: 0, url: i.hosted_invoice_url!,
    });
  }
  return out.map((x, n) => ({ ...x, ref: `R${n + 1}` }));
}

/* ── WHAT THE MODEL READS ───────────────────────────────────────────────────────────────────────── */

const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const dayOf = (iso: string, timeZone: string) =>
  new Date(iso).toLocaleDateString("en-US", { timeZone, month: "short", day: "numeric", year: "numeric" });
// A kickoff is WALL CLOCK at the field despite its Z: print it as it reads, in UTC.
const wallOf = (s: string | null) =>
  s && Number.isFinite(Date.parse(s))
    ? new Date(s).toLocaleString("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : null;

/** PLAYER CONTEXT's receipts block. No link in it, ever: the test reads this for "stripe.com". */
export function receiptsForModel(a: ReceiptAnswer | null | undefined) {
  if (!a) return null;
  if (a.kind === "person") {
    return { say: "A receipt for this chat is sent by a person. Send no reply: next_step escalate, category receipt. Do not ask for a phone number or an email.", payments: [] as never[] };
  }
  return {
    say:
      "These are this player's card payments FOR MATCHES, newest first. Membership charges are not here: a receipt or invoice for a membership is sent by a person, so if that is what they want, next_step escalate, reply \"\", and never promise one. To send one, write the placeholder {receipt:REF} in the reply where the link goes (for example {receipt:R1}); the server puts the link in. " +
      "A match the player names: that match's payment. Nothing named: the newest match payment. " +
      `At most ${RECEIPT_LINKS_PER_REPLY} links. Say what each link is (the match and date) and the amount on it. Tell them: "${RECEIPT_OPEN_SOON}" ` +
      "If the payment they want is not in this list, do not guess: when recent_matches shows that spot with paid $0.00 and credit_used covering the whole match_price, it was paid with credit: say there is no card receipt for it because it was paid with MatchDay credit, and put that match's match_id (from recent_matches) in match_ids, alone; otherwise next_step escalate and reply \"\". A receipt reply with no link in it is not sent, except that credit answer. " +
      "A payment partly covered by credit: the receipt shows only the amount charged to the card, so say that amount. A refunded amount is shown on the same receipt.",
    payments: a.items.map((i) => ({
      ref: i.ref, kind: i.kind, what: i.what,
      ...(i.kind === "match" ? { kickoff_local: wallOf(i.kickoff) } : { month: new Date(i.paidAt).toLocaleDateString("en-US", { timeZone: "America/Chicago", month: "long", year: "numeric" }) }),
      charged_on: dayOf(i.paidAt, "America/Chicago"),
      card_amount: usd(i.amountCents),
      refunded: i.refundedCents > 0 ? usd(i.refundedCents) : null,
    })),
  };
}

/* ── THE CHECKS ON WHAT THE MODEL WROTE ─────────────────────────────────────────────────────────── */

const TOKEN_RX = /\{receipt:([A-Za-z0-9]+)\}/g;
export const receiptRefsIn = (reply: string) => [...reply.matchAll(TOKEN_RX)].map((m) => m[1]);
const ANY_STRIPE_URL_RX = /stripe\.com/i;
const TAX_RX = /\btax(?:es|ed)?\b|\bimpuestos?\b|\biva\b/i;
// "We emailed your receipt", "check your inbox": never true (emails for successful payments are off). Refund
// emails do exist, so the bot does not say we never email anything either.
const EMAILED_RX = /\be-?mailed\b|\bsent (?:it |that |this |the (?:receipt|invoice) )?to your e-?mail\b|\b(?:check|in) your (?:e-?mail|inbox)\b|\benviamos? (?:por|a tu) correo\b/i;
const NEVER_EMAIL_RX = /\b(?:never|don'?t|do not|doesn'?t|does not)\b[^.!?]{0,20}\b(?:e-?mail (?:you |players )?anything|send (?:out )?(?:any )?e-?mails?)\b/i;

/** Why a reply can't be shown, or null. Run on the model's text, BEFORE the links are filled in. */
export function receiptReplyProblem(a: ReceiptAnswer | null | undefined, reply: string): string | null {
  if (ANY_STRIPE_URL_RX.test(reply)) return "Draft wrote a Stripe link itself. Only the server puts a receipt link in.";
  const refs = receiptRefsIn(reply);
  if (/\{receipt\b/i.test(reply.replace(TOKEN_RX, ""))) return "Draft wrote a receipt placeholder in the wrong shape.";
  if (!a) return refs.length ? "Draft used a receipt placeholder with no receipt check behind it." : null;
  if (a.kind === "person") return refs.length ? "Draft used a receipt placeholder in a chat that can't be sent one." : null;
  const known = new Set(a.items.map((i) => i.ref));
  const stray = refs.find((r) => !known.has(r));
  if (stray) return `Draft used a receipt placeholder (${stray}) that isn't one of this player's payments.`;
  if (new Set(refs).size > RECEIPT_LINKS_PER_REPLY) return `Draft sent more than ${RECEIPT_LINKS_PER_REPLY} receipt links.`;
  if (TAX_RX.test(reply)) return "Draft said \"tax\". The word is \"service fee\".";
  if (EMAILED_RX.test(reply)) return "Draft said a receipt was emailed. Receipts are not emailed.";
  if (NEVER_EMAIL_RX.test(reply)) return "Draft said we never email anything. Refund emails exist.";
  return null;
}

/** The reply with each placeholder replaced by its link. Throws if one has no link: the caller fails the draft. */
export function fillReceiptLinks(reply: string, a: ReceiptAnswer | null | undefined): string {
  if (!a || a.kind !== "ready") {
    if (receiptRefsIn(reply).length) throw new Error("receipt placeholder with nothing to fill it");
    return reply;
  }
  const byRef = new Map(a.items.map((i) => [i.ref, i.url]));
  const filled = reply.replace(TOKEN_RX, (_, ref: string) => {
    const url = byRef.get(ref);
    if (!isStripeLink(url)) throw new Error(`receipt placeholder ${ref} has no link`);
    return url;
  });
  if (/\{receipt\b/i.test(filled)) throw new Error("a receipt placeholder was left in the reply");
  return filled;
}

/** A link from this run's list, for the decision: does the reply carry one, and only ones from the list? */
export function receiptLinksIn(reply: string): string[] {
  // A link is followed by a full stop or a comma as often as not: that is the sentence's, not the link's.
  return (reply.match(/https:\/\/[a-z0-9.-]+\.stripe\.com\/\S+/gi) ?? []).map((u) => u.replace(/[.,;:!?)\]]+$/, ""));
}

/* A RECEIPT REPLY WITH NO RECEIPT LINK IS NEVER SENT BY THE BOT (Ryan, 2027-01-01). "I can't find that payment" is a
 * person's to say. ONE EXCEPTION: "that spot was paid with MatchDay credit, so there is no card receipt", and only
 * when the CODE confirms it from our booking data: the reply names exactly one of the player's matches (match_ids),
 * and that booking shows $0.00 on the card and credit used covering the whole match price. Anything it can't
 * confirm (no match named, two named, an unknown amount, credit that covers only part) goes to a person. */
export const RECEIPT_NO_LINK = `${RECEIPT_PERSON_LEAD} the reply has no receipt link in it. A person answers.`;
export const RECEIPT_FOREIGN_LINK = `${RECEIPT_PERSON_LEAD} the reply carries a link that isn't one of this player's payments. A person answers.`;
export type CreditPaidMatch = { match_id: number | null; match_price: string | null; paid: string | null; credit_used: string | null };
const centsOfUsd = (t: string | null | undefined) => { const m = t?.match(/^\$(\d+)\.(\d{2})$/); return m ? Number(m[1]) * 100 + Number(m[2]) : null; };
/** Was this booking paid fully with credit, as far as our booking data shows? Unknown is no. */
export function paidFullyWithCredit(m: CreditPaidMatch): boolean {
  const price = centsOfUsd(m.match_price), card = centsOfUsd(m.paid), credit = centsOfUsd(m.credit_used);
  return price != null && price > 0 && card === 0 && credit != null && credit >= price;
}
/** Why a receipt reply can't go out on its own, or null. `links` are the ones in the reply; `own` this run's list. */
export function receiptSendProblem(a: { reply: string; receipts: ReceiptAnswer | null | undefined; matchIds: readonly number[] | undefined; matches: readonly CreditPaidMatch[] }): string | null {
  const own = new Set(a.receipts?.kind === "ready" ? a.receipts.items.map((i) => i.url) : []);
  const links = receiptLinksIn(a.reply);
  if (links.some((u) => !own.has(u))) return RECEIPT_FOREIGN_LINK;
  if (links.length > 0) return null;
  // No link: only the paid-with-credit answer, and only when the booking data confirms it.
  const named = [...new Set(a.matchIds ?? [])].map((id) => a.matches.filter((m) => m.match_id === id)).filter((hits) => hits.length > 0);
  if (!/\bcr[eé]dito?s?\b/i.test(a.reply) || named.length !== 1 || named[0].length !== 1) return RECEIPT_NO_LINK;
  return paidFullyWithCredit(named[0][0]) ? null : RECEIPT_NO_LINK;
}

/** The staff note for a draft that carries a receipt: which payments, never the links. */
export function receiptNote(a: ReceiptAnswer | null | undefined, refs: readonly string[]): string | null {
  if (!a || a.kind !== "ready" || refs.length === 0) return null;
  const byRef = new Map(a.items.map((i) => [i.ref, i]));
  const parts = [...new Set(refs)].map((r) => byRef.get(r)).filter((i): i is ReceiptItem => !!i)
    .map((i) => `${i.kind === "match" ? i.what : "membership"} ${dayOf(i.paidAt, "America/Chicago")} ${usd(i.amountCents)}`);
  return parts.length ? `Receipt link read from Stripe just now: ${parts.join("; ")}` : null;
}
