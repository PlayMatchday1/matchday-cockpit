"use client";

// THE CITY-MANAGER NAV LIST — three items, one array, rendered by the SAME rail, app bar and
// screen sheet the rest of the app uses.
//
// This replaced a bespoke horizontal pill row (the deleted CityNav). The pill row was not just a
// different shape — it made the tier look like a different product bolted onto the same login.
// The tier is not a different product; it is the same application with fewer doors, and the
// chrome is the thing that says so.
//
// ICONS COME FROM MATCH_OPS_SECTIONS BY KEY, never copied. Gameday Ops, Reviews and Manager Pay
// are the same three screens an admin has, so they carry the same marks; copying the path data
// would let the two rails drift apart one edit at a time.
//
// ORDER IS DELIBERATE. Manager Pay is first: it is the primary page and the only one carrying a
// write (the manager assignment). Gameday Ops is read-only here and last.
//
// NO GROUP HEADINGS. `group: ""` — three items in one group is not structure, and a heading over
// all of them is the same chrome-pretending-to-be-structure the missing Daily Ops / Back Office
// switch would be.

import { iconFor, type RailItem } from "../match-ops/sections";

/* MATCH MANAGEMENT (Ryan, 2026-12-03). A city manager runs their own city's matches on the desktop,
 * so the rail leads with the Match Ops pages they now open (cityManagerMatchAccess.ts is the
 * server's list; sections.tsx CITY_MANAGER_RAIL_KEYS the Match Ops rail's). Gameday Ops points at
 * the full Match Ops board, which edits; the old read-only /city/gameday still answers by URL. The
 * same list is the rail on /match-ops for a city manager, so moving between the two never changes
 * the menu. Two groups now, so the headings earn their place. */
const MATCHES = "Matches";
const CITY = "Your city";
/* CHATS (2026-12-07). Every city manager holds Chats and Send messages (cityManagerPreset.ts) and the
 * chat routes have always served that grant scoped to their city (crmAuth), and the Match Ops layout
 * lets them open both consoles, but this list never linked to either, so on a phone there was no way
 * to reach them. */
const CHATS = "Chats";
const FIELDS = "Fields";

export const CITY_SECTIONS: RailItem[] = [
  { key: "city-mo-gameday", group: MATCHES, label: "Gameday Ops", href: "/match-ops/gameday",
    desc: "Today's matches: edit, cancel, roster, credits", icon: iconFor("gameday") },
  { key: "city-mo-master", group: MATCHES, label: "Master Schedule", href: "/match-ops/master-schedule",
    desc: "The week's matches: create, copy, edit", icon: iconFor("master") },
  { key: "city-mo-slate-review", group: MATCHES, label: "Last Week by City", href: "/match-ops/last-week-by-city",
    desc: "Your city's week: cancels, reviews, notes and money", icon: iconFor("slate-review") },
  { key: "city-mo-lapsed-spots", group: MATCHES, label: "Lapsed Spots", href: "/match-ops/lapsed-spots",
    desc: "Free future spots held by someone who is no longer a member", icon: iconFor("lapsed-spots") },
  { key: "city-mo-match-promotion", group: MATCHES, label: "Match Promotion", href: "/match-ops/match-promotion",
    desc: "Weekly push plan for your city's matches", icon: iconFor("match-promotion") },
  /* OPS FOR THEIR OWN CITY (Ryan, 2026-12-10): the Match Ops pages a city manager now opens, each
   * scoped to their city on the server. */
  { key: "city-mo-player-lookup", group: MATCHES, label: "Player Lookup", href: "/match-ops/player-lookup",
    desc: "One player in your city: account, membership, matches", icon: iconFor("player-lookup") },
  { key: "city-mo-reviews", group: MATCHES, label: "Match Reviews", href: "/match-ops/reviews",
    desc: "Per-match ratings and manager standings", icon: iconFor("reviews") },
  { key: "city-mo-promos", group: MATCHES, label: "Promo Codes", href: "/match-ops/promos",
    desc: "Discount codes that work in your city, read only", icon: iconFor("promos") },
  { key: "city-mo-fields", group: FIELDS, label: "Fields", href: "/match-ops/fields",
    desc: "Your city's pitches and their details", icon: iconFor("fields") },
  { key: "city-mo-field-ops", group: FIELDS, label: "Field Ops", href: "/match-ops/field-ops",
    desc: "Your fields: contacts, owners, schedules", icon: iconFor("ops") },
  { key: "city-mo-inventory", group: FIELDS, label: "Inventory", href: "/match-ops/inventory",
    desc: "Balls, bibs and manager reports", icon: iconFor("inventory") },
  { key: "city-mo-player-chats", group: CHATS, label: "Player Chats", href: "/match-ops/player-chats",
    desc: "1:1 threads with your city's players", icon: iconFor("player-chats") },
  { key: "city-mo-match-chats", group: CHATS, label: "Match Chats", href: "/match-ops/match-chats",
    desc: "One in-app chat per match in your city", icon: iconFor("match-chats") },
  {
    key: "city-manager-pay",
    group: CITY,
    label: "Manager Pay",
    href: "/city/manager-pay",
    desc: "What each manager is owed this week, and who is assigned",
    icon: iconFor("manager-pay"),
  },
  {
    key: "city-reviews",
    group: CITY,
    label: "Reviews",
    href: "/city/reviews",
    desc: "Per-match ratings and manager standings for your city",
    icon: iconFor("reviews"),
  },
  {
    key: "city-player-profiles",
    group: CITY,
    label: "Player Profiles",
    href: "/city/player-profiles",
    desc: "Match formats, nations and clubs your city's players picked",
    icon: iconFor("player-lookup"),
  },
];
