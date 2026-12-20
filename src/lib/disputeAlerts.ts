import "server-only";
// Disputes: the "3 days left and not staged" email (Ryan, 2026-12-16). Once per dispute per deadline: the row in
// dispute_alerts (migration 0285) is written BEFORE the send, so a crash or a second run can never send twice; a
// dispute that comes back with a new deadline gets a new row.
//
// "Not staged" = the latest landed Stripe write for the dispute is not a staging (src/lib/disputeStaged.ts).
// Recipients: DISPUTE_ALERT_TO (comma separated) if set, else the app_users rows for Ryan Mancuso and Michael
// Hollman (Ryan confirmed Mike = Michael Hollman, 2026-12-16).
// Sender: SendGrid, the same account and sender the backend uses for staff alerts (Ryan, 2026-12-16), with the
// backend's env names: SENDGRID_API_KEY, SENDGRID_EMAIL_FROM (default no-reply@playmatchday.com), SENDGRID_NAME_FROM
// (default Matchday, as apps/api/src/config/sendgrid.config.ts). Without the key the alert is recorded as
// not_sent_no_provider. SendGrid answers 202 when it accepts a message. No retries. The email carries the amount,
// reason, due date and a link: never a player's name.
import { makeServerClient } from "@/lib/supabaseServer";
import { listDisputes } from "@/lib/disputesServer";
import { stagedState } from "@/lib/disputeStaged";
import { isUrgent, daysUntil, centralDateTime, money, reasonLabel } from "@/lib/disputesModel";

const SITE = process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : "https://matchday-clubhouse.vercel.app";

export type AlertRun = { checked: number; urgentNotStaged: number; sent: number; notSent: number; failed: number; skippedAlready: number; error?: string };

async function recipients(): Promise<string[]> {
  const env = (process.env.DISPUTE_ALERT_TO ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (env.length) return env;
  const { data } = await makeServerClient().from("app_users").select("email, full_name").in("full_name", ["Ryan Mancuso", "Michael Hollman"]);
  return (data ?? []).map((r) => String(r.email)).filter(Boolean);
}

export async function runDisputeAlerts(): Promise<AlertRun> {
  const sb = makeServerClient();
  const { rows } = await listDisputes({ fresh: true });
  const urgent = rows.filter((r) => isUrgent(r) && r.dueBy && new Date(r.dueBy).getTime() > Date.now());
  const run: AlertRun = { checked: rows.length, urgentNotStaged: 0, sent: 0, notSent: 0, failed: 0, skippedAlready: 0 };
  if (!urgent.length) return run;
  let staged: Map<string, unknown>;
  try { staged = await stagedState(urgent.map((r) => r.id)); } catch (e) { return { ...run, error: e instanceof Error ? e.message : "change_log read failed" }; }
  const todo = urgent.filter((r) => !staged.has(r.id));
  run.urgentNotStaged = todo.length;
  const to = await recipients();
  const key = process.env.SENDGRID_API_KEY?.trim();
  const from = process.env.SENDGRID_EMAIL_FROM?.trim() || "no-reply@playmatchday.com";
  const fromName = process.env.SENDGRID_NAME_FROM?.trim() || "Matchday";
  for (const r of todo) {
    // Claim the slot first: the primary key makes this once only.
    const { error: ie } = await sb.from("dispute_alerts").insert({ dispute_id: r.id, kind: "due_3_days", due_by: r.dueBy, outcome: "failed", recipients: 0, detail: "sending" });
    if (ie) {
      if (/duplicate key|23505/.test(ie.message)) { run.skippedAlready++; continue; }
      return { ...run, error: /dispute_alerts/.test(ie.message) ? "dispute_alerts is missing: apply migration 0285." : ie.message };
    }
    if (!key || !to.length) {
      run.notSent++;
      await sb.from("dispute_alerts").update({ outcome: "not_sent_no_provider", detail: !to.length ? "no recipients" : "SENDGRID_API_KEY is not set" }).eq("dispute_id", r.id).eq("kind", "due_3_days").eq("due_by", r.dueBy);
      continue;
    }
    const days = daysUntil(r.dueBy!);
    const subject = `Dispute due ${days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`}: ${money(r.amountCents)}, not staged`;
    const text = [
      `A ${money(r.amountCents)} dispute (${reasonLabel(r.reason).toLowerCase()}) is due ${centralDateTime(r.dueBy!)} and has not been staged in Stripe.`,
      `${r.member?.city ? `City: ${r.member.city}. ` : ""}Open it: ${SITE}/match-ops/disputes?d=${r.id}`,
      "Sent once by the Clubhouse at 3 days left.",
    ].join("\n\n");
    try {
      const res = await fetch("https://api.sendgrid.com/v3/mail/send", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ personalizations: [{ to: to.map((email) => ({ email })) }], from: { email: from, name: fromName }, subject, content: [{ type: "text/plain", value: text }] }) });
      const ok = res.status === 202 || res.ok;
      ok ? run.sent++ : run.failed++;
      await sb.from("dispute_alerts").update({ outcome: ok ? "sent" : "failed", recipients: ok ? to.length : 0, detail: ok ? null : `HTTP ${res.status}` }).eq("dispute_id", r.id).eq("kind", "due_3_days").eq("due_by", r.dueBy);
    } catch (e) {
      run.failed++;
      await sb.from("dispute_alerts").update({ outcome: "failed", detail: e instanceof Error ? e.message.slice(0, 200) : "send failed" }).eq("dispute_id", r.id).eq("kind", "due_3_days").eq("due_by", r.dueBy);
    }
  }
  return run;
}

/** The page's line about the alert: is email on, and what was recorded for this dispute. */
export async function alertState(disputeId: string): Promise<{ provider: boolean; rows: { dueBy: string; outcome: string; at: string }[] }> {
  const { data } = await makeServerClient().from("dispute_alerts").select("due_by, outcome, created_at").eq("dispute_id", disputeId).order("created_at", { ascending: false }).limit(5);
  return { provider: !!process.env.SENDGRID_API_KEY, rows: (data ?? []).map((r) => ({ dueBy: r.due_by as string, outcome: r.outcome as string, at: r.created_at as string })) };
}
