/* ONE ERROR MAPPING FOR ALL THREE MEMBERSHIP ROUTES, so a status code cannot drift between them.
 * Identical in shape to the strikes route's, which is the pattern these follow. */
import { AmbiguousWriteError, WriteFailedError, DeniedFieldError, DeniedEndpointError, ProductionWriteBoltedError, StageHostGuardError, StageConfigError, NotAuthorizedError } from "./matchdayStageApi";
import { isStripeRefusal, STRIPE_REFUSED_END } from "./endMembershipWords";

export function errToResponse(e: unknown): Response {
  if (e instanceof NotAuthorizedError) return Response.json({ error: e.message }, { status: 403 });
  if (e instanceof AmbiguousWriteError) return Response.json({ error: e.message, ambiguous: true }, { status: 502 });
  if (e instanceof ProductionWriteBoltedError) return Response.json({ error: e.message }, { status: 503 });
  if (e instanceof DeniedEndpointError) return Response.json({ error: e.message }, { status: 403 });
  if (e instanceof DeniedFieldError) return Response.json({ error: e.message }, { status: 400 });
  if (e instanceof StageHostGuardError) return Response.json({ error: e.message }, { status: 500 });
  // Stripe would not end it, so MatchDay ended nothing: staff get that in plain words, never the raw answer.
  if (e instanceof WriteFailedError && isStripeRefusal(e.status, e.bodySnippet)) return Response.json({ error: STRIPE_REFUSED_END, stripeRefused: true }, { status: 409 });
  if (e instanceof WriteFailedError) return Response.json({ error: e.message }, { status: e.status >= 400 && e.status < 600 ? e.status : 400 });
  if (e instanceof StageConfigError) return Response.json({ error: e.message }, { status: 500 });
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
}
