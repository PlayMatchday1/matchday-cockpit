/* THE BOT AND A MEMBERSHIP ON ANOTHER STRIPE ACCOUNT (Ryan, 2027-01-01).
 *
 * The bot's membership rules are the US ones: billed on the 1st, cancel by the 5th, play to the end of the
 * month. A city on its own Stripe account (lib/cityAccount) bills each member on their own date and sells
 * months one at a time, so for a player there the bot gives no date and no rule about membership billing or
 * cancelling. It hands the chat to a person, through the escalation that already exists (membership_change).
 *
 * TWO LAYERS. The context the model reads carries no US rule, date or dollar for them. And whatever the model
 * wrote, offUsHandoff() replaces it in code before it is stored, shown to staff or considered for sending.
 * Pure. */
import type { DraftOutput } from "@/lib/aiDraftModel";

export const OFF_US_MEMBERSHIP_NOTE = "This player's city is on a different Stripe account from the US one. The US membership dates and rules don't apply, and its billing could not be checked from here. A person answers.";
/** What the model reads in place of the US rule. */
export const OFF_US_FOR_MODEL = "This player's city does not use the US membership rules. State no membership billing date, cancel date, price or rule. Any question about membership billing or canceling: next_step escalate, needs_person membership_change.";

// English, Spanish and Polish. Deliberately wide: a wrong hit costs a person one chat, a miss gives a US date.
const MEMBER_RX = /\bmember(?:s|ship|ships)?\b|\bsubscri\w*|\bmembres[ií]a\w*|\bsuscripci\w*|cz[łl]onkost\w*|cz[łl]onk\w*|\babonament\w*|\bkarnet\w*|\bsubskrypcj\w*|\bmonthly (?:plan|pass)\b|\bBLIK\b/iu;
const BILLING_RX = /cancel|\bend(?:s|ed|ing)?\b|\bstop|\bquit|\bpause|\bfreeze|\bhold\b|charg|\bbill|\bpay|\bpaid|\brefund|\brenew|\bprice|\bcost|\bfee\b|\bexpir|\b(?:5th|1st|fifth|first) of\b|\bnext month\b|\bcobr|\bpag|\breembols|\brenov|\bbaja\b|anul|zrezygn|rezygn|wypowied|odnow|p[łl]a[ctć]|p[łl]atno|op[łl]at|pobra|zwrot|zako[ńn]cz|wygas|cen[aęy]\b|ile kosztuje/iu;

/** Is this about membership billing or cancelling? */
export const aboutMembershipBilling = (text: string): boolean => MEMBER_RX.test(text) && BILLING_RX.test(text);

/** The draft as it may be kept for a player on another account: unchanged, or emptied and handed to a person. */
export function offUsHandoff<T extends DraftOutput>(out: T, playerText: string): { output: T; handed: boolean } {
  const replies = [out.reply, out.reply_without_action ?? ""];
  const hit = out.category === "membership_billing" || out.needs_person === "membership_change"
    || aboutMembershipBilling(playerText) || replies.some(aboutMembershipBilling);
  if (!hit) return { output: out, handed: false };
  return {
    handed: true,
    output: {
      ...out, category: "membership_billing", reply: "", reply_without_action: "", action: null, bot_question: null,
      offers_courtesy_credit: false, match_ids: [], next_step: "escalate", needs_person: "membership_change",
      staff_notes: [OFF_US_MEMBERSHIP_NOTE],
    },
  };
}
