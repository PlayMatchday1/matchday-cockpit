import "server-only";
// THE STRIPE HALF OF RECEIPTS (src/lib/receipts.ts has the rules). READ ONLY: charges.list, charges.search and
// invoices.list, nothing else, with the key the Payments panel already uses. The key is never returned, never
// logged, never put in an error. A link is read here, handed to the caller, and kept nowhere.
//
// HOW MANY CALLS. One ask is two Stripe reads per Stripe customer the player has (almost always one customer):
// the newest 100 charges and the newest paid invoices. A player with hundreds of bookings costs the same two
// reads, because only the newest are offered. Nothing is read until a player actually asks for a receipt and
// the phone check has passed, and nothing is retried: a failed read sends the chat to a person.
import type { SupabaseClient } from "@supabase/supabase-js";
import type Stripe from "stripe";
import { getStripe } from "@/lib/stripePayments";
import {
  buildReceiptItems, matchReceiptCharges, membershipReceiptInvoices, RECEIPT_MEMBERSHIP_CAP,
  type ChargeIn, type InvoiceIn, type MatchLabel, type ReceiptItem,
} from "@/lib/receipts";

const MAX_CUSTOMERS = 3;
const custId = (c: string | { id: string } | null | undefined) => (typeof c === "string" ? c : c?.id ?? null);

const toChargeIn = (c: Stripe.Charge): ChargeIn => ({
  id: c.id, created: c.created, amount: c.amount, amount_refunded: c.amount_refunded ?? 0, status: c.status, paid: c.paid === true,
  receipt_url: c.receipt_url ?? null, customer: custId(c.customer as string | { id: string } | null),
  metadata: (c.metadata ?? {}) as Record<string, string>,
});
const toInvoiceIn = (i: Stripe.Invoice): InvoiceIn => ({
  id: String(i.id), created: i.created, amount_paid: i.amount_paid ?? 0, status: i.status ?? null,
  customer: custId(i.customer as string | { id: string } | null),
  hosted_invoice_url: i.hosted_invoice_url ?? null,
  userId: i.parent?.subscription_details?.metadata?.userId ?? null,
  paidAt: i.status_transitions?.paid_at ?? null,
});

/** This player's receipt list, read from Stripe now. Throws when Stripe or our copy can't be read. */
export async function loadReceiptItems(sb: SupabaseClient, playerId: number): Promise<ReceiptItem[]> {
  // The Stripe customers MatchDay marked with this account (customer metadata.userId, synced into stripe_customers).
  const cu = await sb.from("stripe_customers").select("customer_id").eq("md_user_id", playerId).order("created_at_utc", { ascending: false }).limit(MAX_CUSTOMERS);
  if (cu.error) throw new Error(cu.error.message);
  const customers = (cu.data ?? []).map((r) => String(r.customer_id));
  const own = new Set(customers);
  const stripe = getStripe();

  const charges: ChargeIn[] = [];
  const invoices: InvoiceIn[] = [];
  for (const customer of customers) {
    const [ch, inv] = await Promise.all([
      stripe.charges.list({ customer, limit: 100 }),
      stripe.invoices.list({ customer, status: "paid", limit: RECEIPT_MEMBERSHIP_CAP * 2 }),
    ]);
    charges.push(...ch.data.map(toChargeIn));
    invoices.push(...inv.data.map(toInvoiceIn));
  }
  // NO CUSTOMER OF THEIR OWN IN OUR COPY: the payments still name the player (metadata.userId), so search on that.
  // matchReceiptCharges keeps only charges that name this account, so a search hit can't be someone else's.
  if (customers.length === 0) {
    const found = await stripe.charges.search({ query: `metadata['userId']:'${playerId}'`, limit: 100 });
    charges.push(...found.data.map(toChargeIn));
  }

  const mine = matchReceiptCharges(charges, playerId, own);
  const ids = [...new Set(mine.map((c) => Number(c.metadata?.matchId)).filter((n) => Number.isInteger(n) && n > 0))];
  const labels = new Map<number, MatchLabel>();
  if (ids.length) {
    const m = await sb.from("mdapi_matches").select("api_id, name, start_date").in("api_id", ids);
    // A label that can't be read is not a reason to withhold a receipt: the row says "Match" and the date paid.
    for (const r of m.data ?? []) labels.set(Number(r.api_id), { name: (r.name as string | null) ?? null, startDate: (r.start_date as string | null) ?? null });
  }
  return buildReceiptItems(mine, membershipReceiptInvoices(invoices, playerId, own), labels);
}
