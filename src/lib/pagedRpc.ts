// PAGED READS OF A DATABASE FUNCTION, SORTED ON THE FUNCTION'S UNIQUE KEY.
//
// PostgREST caps a response at 1,000 rows, a function's result included, so a larger result is read
// in pages. Without a sort that is unique per row the database may order the rows differently for
// each page: one row is read twice and another never, with the total unchanged (the Field Costs
// miss of 2026-12-07, docs/matchday-api-facts.md). A function's rows have no id, so the sort is the
// full set of columns it groups by.
//
// EVERY PAGED FUNCTION READ GOES THROUGH HERE. A function with no entry in RPC_ORDER throws rather
// than being read unsorted; scripts/paged-read-order-test.ts checks every pagedRpc call names one.

const PAGE = 1000;

/** Each function's result columns that are unique per row (its GROUP BY), with the migration. */
export const RPC_ORDER: Record<string, string[]> = {
  fin_txn_sums: ["period", "kind", "source", "type", "city", "fin_venue_id", "excluded"],   // 0214: group by 1..7
  fin_txn_match_sums: ["match_api_id", "kind", "type", "city", "excluded"],                 // 0214: group by 1..5
  fin_member_spots_by_venue_month: ["fin_venue_id", "city", "month"],                       // 0222: group by 1, 2, 3
};

type Ranged = PromiseLike<{ data: unknown; error: { message: string } | null }>;
type Orderable = { order: (col: string) => Orderable; range: (a: number, b: number) => Ranged };
type RpcClient = { rpc: (fn: string, args?: Record<string, unknown>) => unknown };

export async function pagedRpc<T>(client: RpcClient, fn: string, args: Record<string, unknown>): Promise<T[]> {
  const keys = RPC_ORDER[fn];
  if (!keys) throw new Error(`${fn}: no unique sort listed in RPC_ORDER, so it cannot be read in pages`);
  const acc: T[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = client.rpc(fn, args) as Orderable;
    for (const k of keys) q = q.order(k);
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw new Error(`${fn}: ${error.message}`);
    const rows = (data ?? []) as T[];
    acc.push(...rows);
    if (rows.length < PAGE) break;
  }
  return acc;
}
