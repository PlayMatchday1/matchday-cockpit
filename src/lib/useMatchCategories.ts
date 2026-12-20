"use client";
/* The category picker's options for one environment, read from the server
 * (GET /api/matchday/{env}/categories; why, in src/lib/matchCategories.ts). Until the answer arrives,
 * or if it fails, the six every API version accepts. `labels` lets a picker keep its own wording for
 * a value (the full editor's longer Open and Premier labels). */
import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { FALLBACK_CATEGORIES, categoryOptions } from "@/lib/matchCategories";

const cache = new Map<string, string[]>();

export function useMatchCategories(env: string, labels: Record<string, string> = {}): [string, string][] {
  const [values, setValues] = useState<readonly string[]>(() => cache.get(env) ?? FALLBACK_CATEGORIES);
  useEffect(() => {
    let live = true;
    const known = cache.get(env);
    if (known) { setValues(known); return; }
    (async () => {
      const { data } = await supabase.auth.getSession();
      const t = data.session?.access_token;
      if (!t) return;
      const res = await fetch(`/api/matchday/${env}/categories`, { headers: { Authorization: `Bearer ${t}` }, cache: "no-store" });
      const j = (await res.json().catch(() => ({}))) as { categories?: unknown };
      const list = Array.isArray(j.categories) ? j.categories.filter((v): v is string => typeof v === "string") : [];
      if (res.ok && list.length) { cache.set(env, list); if (live) setValues(list); }
    })().catch(() => {});
    return () => { live = false; };
  }, [env]);
  return categoryOptions(values).map(([v, l]) => [v, labels[v] ?? l]);
}
