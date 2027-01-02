"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { firstAllowedPath, type AppUser } from "@/lib/useAuth";
import { supabase } from "@/lib/supabase";
import { stopViewing, viewingAs } from "@/lib/viewAsBrowser";

export default function AuthCallbackPage() {
  return (
    <Suspense fallback={null}>
      <CallbackContent />
    </Suspense>
  );
}

function CallbackContent() {
  const router = useRouter();
  const sp = useSearchParams();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    let handled = false;

    async function processUser(email: string | undefined) {
      if (handled || !mounted || !email) return;
      // A View as left behind by an earlier sign-in ends before anyone new comes in; this page then loads again.
      if (viewingAs()) { handled = true; await stopViewing("signout").catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))); return; }
      handled = true;

      const { data, error: lookupErr } = await supabase
        .from("app_users")
        .select("*")
        .eq("email", email.toLowerCase())
        .maybeSingle();

      if (lookupErr) {
        setError(lookupErr.message);
        setTimeout(() => mounted && router.replace("/login"), 2000);
        return;
      }

      const appUser = data as AppUser | null;
      if (!appUser) {
        await supabase.auth.signOut();
        if (mounted) router.replace("/login?error=not_authorized");
        return;
      }

      // "Last login", written by the server. Nothing waits for it.
      void supabase.auth.getSession().then(({ data: d }) => fetch("/api/auth/signed-in", { method: "POST", keepalive: true, headers: { Authorization: `Bearer ${d.session?.access_token ?? ""}` } }))
        .then((r) => { if (!r.ok) console.error("last login was not saved:", r.status); }, () => {});

      const next = sp.get("next");
      router.replace(next ?? firstAllowedPath(appUser));
    }

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === "SIGNED_IN" && session?.user) {
        processUser(session.user.email);
      }
    });

    supabase.auth.getSession().then(({ data }) => {
      if (data.session?.user) {
        processUser(data.session.user.email);
      }
    });

    const timeout = setTimeout(() => {
      if (!handled && mounted) {
        setError(
          "Couldn't establish a session. The link may have expired or been used already.",
        );
        setTimeout(() => mounted && router.replace("/login"), 2500);
      }
    }, 6000);

    return () => {
      mounted = false;
      subscription.unsubscribe();
      clearTimeout(timeout);
    };
  }, [router, sp]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-cream px-6">
      <div className="text-center">
        <div className="text-base font-bold text-deep-green">
          {error ? "Sign-in failed" : "Signing you in…"}
        </div>
        {error && <div className="mt-2 text-sm text-coral">{error}</div>}
      </div>
    </div>
  );
}
