/* WHO MAY SEE AND CHANGE WARSAW'S MEMBERS (Ryan, 2027-01-02: "I and Joao can edit Warsaw"). Pure, so the server
 * and the page ask the same question.
 *
 * ONE COLUMN, can_edit_warsaw_members (migration 0300), off by default and read off a row loaded with select("*").
 *   SEE:    anyone who can open Members and is not confined to a city, or the Warsaw account holding the column.
 *   CHANGE: only a holder of the column. Not admins as such, not Ops leads, not EDIT MEMBERSHIPS, which is the US
 *           grant.
 * IT IS NOT EDIT MEMBERSHIPS ON PURPOSE. That grant also works from Player Lookup on any player who has PLAYED in
 * the account's city, so giving it to the Warsaw account would reach a US member who once played in Warsaw.
 * A confined account only ever gets its own city, whatever it holds. Until the migration runs the column is
 * missing and every answer is no. */
import { can, E2E_SERVICE_EMAIL, type CapRow } from "./capabilities";
import { confinedCity, isConfined } from "./cityConfinement";

export const WARSAW = "WAW";
export const WARSAW_MEMBERS_COLUMN = "can_edit_warsaw_members";
export const NO_WARSAW_EDIT = "You can see Warsaw's members but not change them. Only the people Ryan has named can.";

const machine = (row: CapRow, email?: string | null) =>
  row.is_service_account === true || (email ?? (row.email as string | undefined) ?? "").toLowerCase() === E2E_SERVICE_EMAIL;
const insideWarsaw = (row: CapRow) => !isConfined(row) || confinedCity(row) === WARSAW;

export function canEditWarsawMembers(row: CapRow | null | undefined, email?: string | null): boolean {
  return !!row && row[WARSAW_MEMBERS_COLUMN] === true && !machine(row, email) && insideWarsaw(row);
}
export function canSeeWarsawMembers(row: CapRow | null | undefined, email?: string | null): boolean {
  if (!row) return false;
  return isConfined(row) ? canEditWarsawMembers(row, email) : can(row, "membership", email);
}
/** The Warsaw account on this page: Warsaw only, no city buttons. */
export const warsawOnly = (row: CapRow | null | undefined): boolean => !!row && isConfined(row);
