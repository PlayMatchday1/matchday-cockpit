import "server-only";
// Disputes: the "3 days left and not staged" email (Ryan, 2026-12-16). Once per dispute per deadline: the row in
// dispute_alerts (migration 0285) is written BEFORE the send, so a crash or a second run can never send twice; a
// dispute that comes back with a new deadline gets a new row.
//
// "Not staged" = no LANDED "Disputes · stage in Stripe" row for the dispute in change_log.
// Recipients: DISPUTE_ALERT_TO (comma separated) if set, else the app_users rows for Ryan Mancuso and Michael
// Hollman (the admin Mike; Michael Brashear is not an admin).
// Sender: Resend's HTTP API when RESEND_API_KEY and DISPUTE_ALERT_FROM are set. The Clubhouse had no email
// provider on 2026-12-16; without one the alert is recorded as not_sent_no_provider and the page still shows the
// dispute in red. No retries. The email carries the amount, reason, due date and a link: never a player's name.
import { makeServerClient } from "@/lib/supabaseServer";
import { listDisputes } from "@/lib/disputesServer";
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
  const { data: staged, error: se } = await sb.from("change_log").select("endpoint").eq("source", "Disputes · stage in Stripe").eq("outcome", "landed")
    .in("endpoint", urgent.map((r) => `stripe:disputes/${r.id}`));
  if (se) return { ...run, error: `change_log read failed: ${se.message}` };
  const stagedIds = new Set((staged ?? []).map((r) => String(r.endpoint).replace("stripe:disputes/", "")));
  const todo = urgent.filter((r) => !stagedIds.has(r.id));
  run.urgentNotStaged = todo.length;
  const to = await recipients();
  const key = process.env.RESEND_API_KEY?.trim();
  const from = process.env.DISPUTE_ALERT_FROM?.trim();
  for (const r of todo) {
    // Claim the slot first: the primary key makes this once only.
    const { error: ie } = await sb.from("dispute_alerts").insert({ dispute_id: r.id, kind: "due_3_days", due_by: r.dueBy, outcome: "failed", recipients: 0, detail: "sending" });
    if (ie) {
      if (/duplicate key|23505/.test(ie.message)) { run.skippedAlready++; continue; }
      return { ...run, error: /dispute_alerts/.test(ie.message) ? "dispute_alerts is missing: apply migration 0285." : ie.message };
    }
    if (!key || !from || !to.length) {
      run.notSent++;
      await sb.from("dispute_alerts").update({ outcome: "not_sent_no_provider", detail: !to.length ? "no recipients" : "no email provider configured (RESEND_API_KEY / DISPUTE_ALERT_FROM)" }).eq("dispute_id", r.id).eq("kind", "due_3_days").eq("due_by", r.dueBy);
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
      const res = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ from, to, subject, text }) });
      const ok = res.ok;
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
  return { provider: !!(process.env.RESEND_API_KEY && process.env.DISPUTE_ALERT_FROM), rows: (data ?? []).map((r) => ({ dueBy: r.due_by as string, outcome: r.outcome as string, at: r.created_at as string })) };
}
