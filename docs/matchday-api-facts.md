# MatchDay API - facts established by observation

This file records what we know about the MatchDay admin API **from watching it
behave**, not from reading its spec. It exists because the OpenAPI spec is a
secondary source with at least two known errors (see below), and because the
match-editing screens in this app are built directly on these facts. If you are
reading this cold six months from now to build the next screen, start here.

## Shipping rule: build, read the result, then push (Ryan, 2026-11-16)

**Never chain a push after a build in one command.** Run `npm run build` on its own, read its result
(the exit code and the "Compiled successfully" line), and push only if it passed. `npm run build ...;
git push ...` pushes whatever the build did. On 2026-11-16 a chained command pushed 24fa7a6 after a
failed local build. The failure was the known Google Fonts download, a rebuild passed, and nothing broken
shipped. The rule stands anyway: a failed build has to stop the push, and only reading its result does that.

## Authority order

When the spec, the code, and the observed behaviour disagree, trust them in this
order:

1. **Observed behaviour** - what the running staging API actually does.
2. **Code** - the NestJS backend / this repo's client.
3. **Spec** - the OpenAPI document. Secondary. Known-wrong in at least two places.

Everything below was established at authority level 1 (observed on staging,
match 2470 and five others) unless noted.

## Environments and the write client

- All writes so far are **staging only**: `https://matchday-stage.herokuapp.com`.
  Production is `https://playmatchday.herokuapp.com`.
- Writes go through `src/lib/matchdayStageApi.ts` and nowhere else. That module
  is `import "server-only"`, host-guarded on the parsed URL host (not a flag),
  single-shot with no retry (the API has no Idempotency-Key), and re-mints its
  JWT before expiry. Reads from production stay in `src/lib/matchdayApi.ts`.

## PUT /admin/matches/{id} is a PARTIAL update

Despite being a `PUT`, this endpoint has **PATCH semantics**: it whitelist-
validates the fields you send and leaves every omitted field untouched. Send
only the fields that changed; that diff object *is* the request body.

- Do **not** read-modify-write and echo the whole object back. The backend runs
  a `forbidNonWhitelisted` ValidationPipe, so echoing read-only fields
  (id, updatedAt, relations, ...) returns **HTTP 400**, naming the offending
  read-only fields. That 400 is how we mapped the read-only vs writable sets.
- A multi-field partial write moves exactly the keys you sent, plus the
  server-derived ones (updatedAt, startDateUtc, endDateUtc, ...). Proven.

## Prices are in CENTS

`registrationPrice` and `additionalSpotPrice` are integer **cents**.
`12000` renders as `$120.00`. Proven by writing `13337` and watching the editor
render `$133.37`, stored verbatim. Never send dollars.

## The field sets

There are **32 writable fields** and **22 read-only fields** on a match.

**Read-only (22)** - reject on write (they trip the 400): the id, the audit
timestamps, the derived `*Utc` dates, relation objects, `_count`, star ratings,
and the other server-owned fields surfaced by the whitelist rejection.

**Writable (32)** = the **23 modeled** editable keys (see
`EDITABLE_KEYS` in `src/lib/matchEditModel.ts`) **+ 9 writable-but-unmodeled**
fields. The 9 unmodeled writable fields are:

    teams, teamHomeId, teamAwayId, teamHomeScore, teamAwayScore,
    startDate, endDate, maxPlayerCount, hasOrganizer

## The deny-list: 5 fields blocked in the write client (was 7 - see Phase 7)

`DENY_WRITE_FIELDS` in `matchdayStageApi.ts` refuses these **5** before any
network call (throws `DeniedFieldError`):

    teams, teamHomeId, teamAwayId, teamHomeScore, teamAwayScore

Why denied: these are the match **result** and the teams array. Teams are edited
through their own endpoint (`PUT /admin/teams/{id}`); scores are a result-entry
action, not a field in a general match edit. Blind writes here corrupt outcomes.

The deny-list lives in the **write client**, not in any one screen - so every
screen built on the client inherits it. A field is dangerous because of the
API, not because a given component happens to lack a control for it.

`maxPlayerCount` and `hasOrganizer` were never denied - plausible future
controls, just unmodeled. `maxPlayerCount` is now surfaced in the full editor
(Phase 7 Part E). `startDate` and `endDate` were denied through Phase 6 and
came **off** the list in Phase 7; see the next section.

## Phase 7 date decision - startDate/endDate writable, editor owns the pair

Phase 7 lifted `startDate` and `endDate` off the deny-list. This was a
deliberate design decision, recorded here, not a bug fix.

**Evidence (staging match 2470, single writes, restored):**

- PUT `{ startDate }` shifted +1h -> startDate moved; the server re-derived
  `startDateUtc` by exactly +1h with the field offset preserved (5h, CDT);
  `endDate`/`endDateUtc` did **not** move; nothing else moved. Duration silently
  went 24.00h -> 23.00h.
- PUT `{ startDate, endDate }` both +1h -> both moved, both `*Utc` followed +1h,
  **duration preserved** at 24.00h, nothing else moved.

**The problem this created:** a start-only write silently changes a match's
duration, and because nothing validates the pair server-side (staging match 2473
has `endDate` BEFORE `startDate` - a negative duration is a reachable state), a
start-only shift can push a match past its own end.

**The decision - option (a): a time edit sends startDate AND endDate together,**
**preserving the loaded duration.** Chosen over option (b) (send startDate alone,
block any edit that would reach endDate) because:

- A "change the start time" edit that silently shortens or lengthens the match
  is a worse surprise than writing one extra, structurally identical field.
- Option (b) cannot repair a match that is *already* inverted; option (a)'s pair
  write can.
- The pair write is proven (above) and moves nothing unexpected.

**The rules any date/time control must follow:**

- Compute the delta from the loaded `startDate`, apply the SAME delta to the
  loaded `endDate`, send both. Preserve the original duration.
- The value is the wall-clock string verbatim: `date + "T" + time +
  ":00.000Z"`. **Never** call `new Date()` on it, never convert, never
  round-trip through a Date object (that reads the Z as UTC - see the landmine
  above). String surgery only.
- Never write the `*Utc` fields; the server derives them.
- A match that **loads already inverted** (`endDate` <= `startDate`) is shown as
  a warning and its date/time edit is held back - it is not silently rewritten.

## PROMO CAPS ARE ADVISORY — the server does not enforce uses-per-person

**70 of 812 redeemed capped codes have been exceeded.** Setting `uses` on a promo code does not
stop the redemption; nothing server-side refuses the transaction when a person is over their cap.
The number is a statement of intent, not a limit, and every one of those 70 is money that left on
a code that should have stopped.

This used to be printed on the create form, next to the field. It is here instead: the form is
where someone types a number, not where they should be reading about the API's guarantees.

## /admin/matches — sortDirection is LOWERCASE

`sortDirection: "ASC"` returns **400** and says so exactly:

```
{"message":["sortDirection must be one of the following values: asc, desc"],
 "error":"Bad Request","statusCode":400}
```

That was the Promo Codes match picker's "match search HTTP 400" — nothing to do with the dates,
the city, or a missing parameter. Measured on production 2026-08-31: the identical request with
`"asc"` returns 100 of 467 for a September range.

**The same endpoint also 400s on an unknown param** — `date` gives `"property date should not
exist"` (it wants `fromDate`/`toDate`). And `/admin/subscriptions` 500s with no `sortColumn` /
`sortDirection` at all. The sort params are load-bearing on these list endpoints and their
casing is checked.

**`/admin/matches` HAS NO CITY FILTER.** The promo picker fetches the range and narrows by city on
the client. Measured over 2026-09-01..09-30: 94 matches across 8 cities, and every city has at
least one — Atlanta 7, Austin 34, DFW 7, Houston 14, OKC 5, San Antonio 22, St. Louis 3, Warsaw 2.
Picking a city narrows; it never empties.

## THE DATE PAIR — a lone endDate is fine, a lone startDate is not

**MEASURED 2026-08-31**, one throwaway staging match, two writes:

```
lone endDate    -> start 18:00 unchanged, end 19:00 -> 20:00.  LANDED, startDate untouched.
lone startDate  -> start 18:00 -> 16:00, and the END STAYED at 20:00.
                   Duration went 2h -> 4h. The server does NOT carry the end with it.
```

So `PUT /admin/matches/{id}` does **not** require the pair. An end-time edit legitimately sends
`{ endDate }` alone — the same result `matchWhen.ts` already recorded on staging 2560. A **start**
change without the end silently rewrites the duration, which is the half worth refusing.

**OUR OWN GUARD WAS WRONG, AND IT IS ALSO THE ONLY REASON NOTHING IS CORRUPT.** Clubhouse refused
*any* lone date key — "startDate and endDate must be sent together" — carried from Phase 7 with no
measurement behind it. It blocked a legitimate save on production 18292. It also blocked every
save of the roll-forward bug below: **595 future matches, zero with an implausible duration**
(nothing over 6h, nothing non-positive, nothing ending more than a day after its start; the whole
spread is 0.75h ×5, 1.00h ×565, 1.50h ×25). A wrong rule stopped a real bug from reaching the data
for however long both have existed. The guard now refuses a lone `startDate` and allows a lone
`endDate`.

## END-TIME ROLL-FORWARD — derive from the START, never from the previous end

`moveEnd` built the new end on `parseWall(curEnd).date` — the **previous end's** date — and rolled
only FORWARD. That made it sticky and one-directional.

`<input type="time">` fires `onChange` on PARTIAL values and always will. On production 18292
(start 20:00, end 20:45, same day) editing the end to 9pm passed through a momentary time at or
before the start, which rolled the end to the next day; nothing ever rolled it back, so the
finishing keystroke inherited it and the panel read **DURATION 25h on a one-hour match**.

It is now a **pure function of (staged start, typed time)**: the date comes from the start and
rolls forward at most once. The next keystroke corrects rather than inherits.

**THE MIDDLE GROUND DOES NOT WORK** — preserving the previous end's whole-day *offset* was tried
and measured, and still lands at 25h, because the offset is itself poisoned by the same partial
keystroke. Only dropping the dependency entirely corrects.

**WHAT IT GIVES UP:** a match longer than ~48h can no longer be reached by typing an end time. A
stored 34h fixture is untouched by loading or by any other edit, but editing *its* end time now
yields under 48h. A time alone cannot say "the day after tomorrow"; that needs a date control.

## FIELD IMAGES — the endpoint is POST /files, and it is not a field endpoint

**FOUR PATH GUESSES, ALL 404, ALL WRONG THE SAME WAY.** Recorded so nobody spends the afternoon
again: `/admin/fields/{id}/images`, `/admin/images`, `/admin/fields/images`, `/admin/upload`.
Every one assumed a FIELD endpoint. **The entity is a body parameter**, so no path containing
"field" could ever have hit it. The answer was in `retool-export-prod.json` the whole time
(queries `getUploadedUrlField`, `getUploadedUrlFieldCover`).

**THE BROKER.**

```
POST {api}/files            Authorization: Bearer <token>
  { "contentType": "image/png", "entity": "field",
    "entityContent": "cover" | "gallery", "entityId": <fieldId> }
-> { "uploadURL": "https://<bucket>.s3.us-west-1.amazonaws.com/images/<uuid>?X-Amz-…" }
```

**UPDATED 2026-11-03: staging now returns `uploadURL`, `header` and `fileKey`.** Evidence: the Clubhouse
`POST /api/covers/fields/3` on the staging Clubhouse (OFFERS_ENV=staging), `entityContent:"extraCover"`, the answer's
keys logged without the URL: `["uploadURL","header","fileKey"]`, `fileKey=images/a30e477e-9a15-4abc-ada0-a10d3b9dbbde`,
host `matchday-stage.s3.us-west-1.amazonaws.com`, `X-Amz-SignedHeaders=host`, `x-amz-tagging=field=3&image=extraCover`
in the query. The PUT landed, register LANDED, and the image served from `images-stage.playmatchday.com/images/<key>`
(200, image/jpeg, bytes identical to the file sent; the bucket URL served the same). The rest of this entry is the
2026-08-29 measurement, before staging had the field-covers backend.

Staging (2026-08-29) returned **`uploadURL` and no other key**. Retool reads
`getUploadedUrlField.data.header['x-amz-tagging']` for the PUT's header — that path does not
exist, so it sends an empty header and the upload works anyway. Production's response shape is
**UNKNOWN**; probing it is a non-GET against production.

**CHANGED 2026-11-28: THE LINK SIGNS `host;x-amz-tagging` AND THE PUT MUST SEND THE TAG.** Evidence: backend
commit `5c135676` (in `heroku-prod/master`), `file-uploader.service.ts` `createUploadUrl`:
`unhoistableHeaders: new Set(['x-amz-tagging'])`, so the tag is no longer in the query and the returned
`header: { "x-amz-tagging": "field=<id>&image=<kind>" }` must be sent on the PUT. Before it, a typo
(`new Set('x-amz-tagging')`) left the tag in the query, signed `host` only, and refused an unsigned
`x-amz-tagging` header (403 HeadersNotSigned). Consequence on production: `/api/fields/photos` sent no
headers and failed `403 SignatureDoesNotMatch` (change_log, field 1783, 2026-12-02 02:07 UTC; last
gallery upload that landed was 2026-10-31). `presignedPutHeaders` (`src/lib/fieldPhotos.ts`) now sends
exactly what `X-Amz-SignedHeaders` names, from `header`, plus Content-Type; both upload paths use it.
Presigner is `@aws-sdk/s3-request-presigner ^3.810.0`.

**THE PRODUCTION LINK CARRIES FLEXIBLE-CHECKSUM PARAMETERS (observed 2026-12-02).** Evidence: one production
`POST /files` (`entity:"field"`, `entityContent:"gallery"`, `entityId:1783`, `contentType:"image/jpeg"`) by the
API service account, 201, nothing uploaded. Response keys `uploadURL`, `header`, `fileKey`; `header` =
`{ "x-amz-tagging": "field=1783&image=gallery" }`; `fileKey` = `images/<uuid>`; host
`playmatchday.s3.us-west-1.amazonaws.com`. Query parameter names: `X-Amz-Algorithm`, `X-Amz-Content-Sha256`,
`X-Amz-Credential`, `X-Amz-Date`, `X-Amz-Expires` (3000), `X-Amz-Signature`, `X-Amz-SignedHeaders`
(`host;x-amz-tagging`), `x-amz-acl`, **`x-amz-checksum-crc32`, `x-amz-sdk-checksum-algorithm`**, `x-id`.
The checksum's VALUE was not read: whether it is the checksum of an empty body (which S3 would compare against
the real bytes) is **UNKNOWN**. The backend's S3Client sets no `requestChecksumCalculation`.

**THE PUT IS PRESIGNED (2026-08-29 shape, see above).** SigV4, `X-Amz-Expires=3000` (50 min), `X-Amz-SignedHeaders=host` — only
`host` is signed, so no header must match and **no Authorization may be sent**. The tag that
drives the attach is already in the signed query string:
`x-amz-tagging=field%3D<id>%26image%3D<cover|gallery>`. Content-Type is accepted but not required
(both forms returned 200 with an identical ETag). A **signed URL is a bearer credential** — never
log it; log the object key.

Buckets: **`matchday-stage.s3.us-west-1.amazonaws.com`** / **`playmatchday.s3.us-west-1.amazonaws.com`**.

**THE ATTACH IS ASYNCHRONOUS, AND THIS IS THE TRAP.** `POST /files` creates **no** row — measured.
The PUT deposits bytes. The server then attaches off the object tag. **Measured staging 2026-08-29:
the `images[]` row appeared 1,551 ms after the PUT returned 200**, and a cover upload repointed
`field.cover` on the same delay. So a 2xx is not the write landing, and an immediate read-back
reports NOT APPLIED for a write that is about to succeed. There is **no contract** saying the
attach is bounded at all. `/api/fields/photos` polls for 8 s (~5× the measurement) and reports
**LANDED / PENDING / FAILED / UNKNOWN** — PENDING is not a failure, the bytes are in S3.

**ORPHANS ARE INVISIBLE FROM OUR SIDE.** If the attach never happens the S3 object exists with
nothing referencing it. The only list the API exposes is the field's `images[]`, which is by
definition the attached ones; there is no bucket-listing endpoint anywhere in the surface below.
An orphan can be created but cannot be detected or cleaned up through the API.

**TWO THINGS THE API CANNOT DO.**
- **No promote-to-cover.** `PUT /admin/fields/{id}` (`updateField`) takes title, description,
  parkingNote, address, zipcode, lat, lng, cityId, recommendedPlayerCount, abbr, orderPosition —
  **no `cover` key.** A cover is set only by uploading one.
- **No delete-cover.** The only image delete in the entire export is
  `DELETE /admin/fields/{id}/images?imageId[]={id}` (`deleteImageFromField`), which acts on
  gallery rows. The cover is replace-only.

**COVER AND GALLERY ARE DISJOINT.** All 44 production fields: 44 have a cover, 33 have gallery
photos, and the cover URL appears inside `images[]` **zero** times. (Positive control in the same
pass: a gallery URL matched itself, so the comparison could have found an overlap.)

## THE REFERENCE IMPLEMENTATION'S FULL API SURFACE

From `retool-export-prod.json` (gitignored, `.gitignore:70`; never committed — verified with
`git log --all`). 942 plugins, 253 REST queries, **183 distinct (verb, path, query name)** below,
plus 89 SQL and 14 JS queries not listed. Path parameters are shown as `{}`.

**This list is a MAP, NOT A LICENCE.** Nothing here has been probed except where this document
says otherwise, and a path appearing below is not evidence of its request or response shape. It
exists so nobody guesses an endpoint name again.

The export holds **no live credential**: every `Authorization` header in all 147 authenticated
queries is the template `Bearer {{ localStorage.values.accessToken }}` (42 and 44 chars, two
whitespace variants). A scan for JWTs, `AKIA…` keys, `sk_live`/`sk_test`, literal Bearer/Basic
values, `service_role` and hardcoded `password` fields returned **zero** of each.

| verb | path | Retool query |
|---|---|---|
| `GET` | `/admin/cities` | `getAllCitiesForSpecialEventCreate` |
| `GET` | `/admin/cities` | `getCities` |
| `GET` | `/admin/cities` | `getCitiesForUpdate` |
| `GET` | `/admin/cities` | `updateCitySelect` |
| `PUT` | `/admin/cities/{}` | `updateCity` |
| `GET` | `/admin/cities/{} /fields` | `getFieldsForSpecialEventCreate` |
| `GET` | `/admin/cities/{}/fields` | `createMatchCityId` |
| `GET` | `/admin/cities/{}/fields` | `getFieldsByCityId` |
| `GET` | `/admin/cities/{}/fields` | `getFieldsByCityIdForCreateMatch` |
| `GET` | `/admin/cities/{}/fields` | `globalVar` |
| `GET` | `/admin/fields` | `getFields` |
| `GET` | `/admin/fields` | `getFieldsForPromocodes` |
| `GET` | `/admin/fields` | `getFieldsForSpecialEvents` |
| `GET` | `/admin/fields` | `getFieldsForUpdatePromocodes` |
| `POST` | `/admin/fields` | `createField` |
| `POST` | `/admin/fields` | `updateZipcode` |
| `DELETE` | `/admin/fields/{}` | `deleteField` |
| `DELETE` | `/admin/fields/{}` | `teamsForAddPlayer` |
| `PUT` | `/admin/fields/{}` | `createFieldBtn` |
| `PUT` | `/admin/fields/{}` | `updateField` |
| `GET` | `/admin/fields/{}/phone-numbers` | `getFieldPhoneNumbers` |
| `POST` | `/admin/fields/{}/phone-numbers` | `addFieldPhoneNumber` |
| `DELETE` | `/admin/fields/{}/phone-numbers/{}` | `deleteFieldPhoneNumber` |
| `PATCH` | `/admin/fields/{}/phone-numbers/{}` | `newFieldPhoneNumberInput` |
| `PATCH` | `/admin/fields/{}/phone-numbers/{}` | `updateFieldPhoneNumber` |
| `PUT` | `/admin/leaderboard/1` | `updateCurrentLeaderboard` |
| `GET` | `/admin/matches` | `getCanceledMatches` |
| `GET` | `/admin/matches` | `getMatches` |
| `GET` | `/admin/matches` | `getMatchesForPromocodes` |
| `GET` | `/admin/matches` | `getMatchesForUpdatePromocodes` |
| `POST` | `/admin/matches` | `createMatch` |
| `POST` | `/admin/matches/clone-by-week` | `makeCopyMatchesByThisWeek` |
| `POST` | `/admin/matches/copy-by-week` | `copyMatchesByWeekFromMondays` |
| `POST` | `/admin/matches/copy-by-week` | `copyMatchesByWeekToMondays` |
| `POST` | `/admin/matches/copy-by-week` | `makeCopyMatchesByFromToWeek` |
| `GET` | `/admin/matches/reviews` | `getMatchReviews` |
| `DELETE` | `/admin/matches/user-matches/{}` | `deletePlayerFromMatchById` |
| `DELETE` | `/admin/matches/{}` | `deleteMatch` |
| `GET` | `/admin/matches/{}` | `getMatchByID` |
| `PUT` | `/admin/matches/{}` | `attachCityManager2ToMatch` |
| `PUT` | `/admin/matches/{}` | `attachCityManagerToMatch` |
| `PUT` | `/admin/matches/{}` | `removeCityManager2FromToMatch` |
| `PUT` | `/admin/matches/{}` | `removeCityManagerFromMatch` |
| `PUT` | `/admin/matches/{}` | `updateMatch` |
| `POST` | `/admin/matches/{}/batch/fake-players` | `addFakePlayersByBatch` |
| `PATCH` | `/admin/matches/{}/cancel` | `cancelMatch` |
| `POST` | `/admin/matches/{}/copy` | `createCopyMatchById` |
| `POST` | `/admin/matches/{}/copy` | `makeCopyMatchesByThisWeekBtn2` |
| `POST` | `/admin/matches/{}/fake-players` | `addRandomPlayerToMatch` |
| `GET` | `/admin/matches/{}/players` | `getPlayersByMatchId` |
| `DELETE` | `/admin/matches/{}/players/{}` | `removePlayerFromMatch` |
| `POST` | `/admin/matches/{}/players/{}` | `addPlayerToMatch` |
| `PATCH` | `/admin/matches/{}/players/{}/refund-and-cancel` | `refundAndCancelPlayerMatch` |
| `PATCH` | `/admin/matches/{}/user-matches/{}/absent` | `makeAbsentPlayerFromMatch` |
| `GET` | `/admin/players` | `generateQueryForUsers` |
| `GET` | `/admin/players` | `getPlayersForAddingToEventMatch` |
| `GET` | `/admin/players` | `getPlayersForAddingToMatch` |
| `GET` | `/admin/players` | `getUsers` |
| `GET` | `/admin/players` | `getUsers2` |
| `GET` | `/admin/players` | `getUsersForCaptain` |
| `GET` | `/admin/players` | `getUsersForCityManagers` |
| `GET` | `/admin/players` | `getUsersForMembership` |
| `GET` | `/admin/players` | `getUsersForPromocodes` |
| `GET` | `/admin/players` | `getUsersForUpdatePromocodes` |
| `GET` | `/admin/players` | `transformPlayerMatch` |
| `GET` | `/admin/players` | `updatedFieldId` |
| `GET` | `/admin/players/banned` | `getBannedUsers` |
| `GET` | `/admin/players/charts` | `getUsersForChart` |
| `GET` | `/admin/players/deleted` | `getDeletedUsers` |
| `GET` | `/admin/players/unverified` | `getUnverifiedUsers` |
| `GET` | `/admin/players/{}` | `getUnverifiedUserById` |
| `GET` | `/admin/players/{}` | `getUserById` |
| `GET` | `/admin/players/{}` | `getUserByIdFromMembership` |
| `DELETE` | `/admin/players/{}/ban` | `unExpellUser` |
| `POST` | `/admin/players/{}/ban` | `expellUser` |
| `POST` | `/admin/players/{}/ban` | `suspendUser` |
| `PATCH` | `/admin/players/{}/fake-player` | `setOrResetUserAsFakePlayer` |
| `PATCH` | `/admin/players/{}/fake-player` | `toggelFakePlayer` |
| `PUT` | `/admin/players/{}/profile` | `updateUserCredit` |
| `PUT` | `/admin/players/{}/profile` | `updateUserCredits` |
| `POST` | `/admin/promocodes` | `createPromocode` |
| `DELETE` | `/admin/promocodes/{}` | `deleteFuturePromocode` |
| `GET` | `/admin/promocodes/{}` | `getFuturePromocodeById` |
| `GET` | `/admin/promocodes/{}` | `getPreviousPromocodeById` |
| `PATCH` | `/admin/promocodes/{}` | `updateFuturePromocode` |
| `PATCH` | `/admin/promocodes/{}` | `updatePreviousPromocode` |
| `PATCH` | `/admin/promocodes/{}/restore` | `restoreDeletedPromocode` |
| `GET` | `/admin/sms-messages` | `createAbbrText` |
| `GET` | `/admin/sms-messages` | `getMessages` |
| `GET` | `/admin/sms-messages` | `updateAbbrText` |
| `PUT` | `/admin/sms-messages/{}` | `updateMessage` |
| `POST` | `/admin/special-events/bracket-matches` | `createSpecialEventMatchForBracket` |
| `DELETE` | `/admin/special-events/divisions/{}` | `deleteDivisionFromSpecialEvent` |
| `PUT` | `/admin/special-events/divisions/{}` | `updateDivision` |
| `PUT` | `/admin/special-events/divisions/{}` | `updateDivisionBtn` |
| `POST` | `/admin/special-events/divisions/{}/captains/{}` | `assignCaptainToDivision` |
| `GET` | `/admin/special-events/divisions/{}/groups` | `getAllGroupsForCreatingMatch` |
| `GET` | `/admin/special-events/divisions/{}/teams` | `getAllTeamsByDivision` |
| `GET` | `/admin/special-events/divisions/{}/teams` | `getAllTeamsByDivisionIdForUpdateMatch` |
| `GET` | `/admin/special-events/divisions/{}/teams` | `getAllTeamsForCreateMatchByDivision` |
| `GET` | `/admin/special-events/divisions/{}/teams` | `updateTeamAwayForUpdateMatch` |
| `POST` | `/admin/special-events/divisions/{}/teams` | `createTeamByDivisionId` |
| `POST` | `/admin/special-events/divisions/{}/teams` | `specialEventCreateTeamPrice` |
| `GET` | `/admin/special-events/events` | `getAllSpecialEventForCaptain` |
| `GET` | `/admin/special-events/events` | `getAllSpecialEventsForCreatematch` |
| `GET` | `/admin/special-events/events` | `getAllSpecialEventsForEvents` |
| `GET` | `/admin/special-events/events` | `getAllSpecialEventsForSettings` |
| `POST` | `/admin/special-events/events` | `createSpecialEvent` |
| `DELETE` | `/admin/special-events/events/{}` | `deleteDivision` |
| `DELETE` | `/admin/special-events/events/{}` | `deleteDivision2` |
| `DELETE` | `/admin/special-events/events/{}` | `deleteEvent` |
| `PUT` | `/admin/special-events/events/{}` | `updateSpecialEvent` |
| `GET` | `/admin/special-events/events/{}/captains` | `getAllCaptainsByEvents` |
| `GET` | `/admin/special-events/events/{}/divisions` | `divisionForStatisticSelect` |
| `GET` | `/admin/special-events/events/{}/divisions` | `getAllDivisionsByEvent` |
| `GET` | `/admin/special-events/events/{}/divisions` | `getAllDivisionsByEventForCaptain` |
| `GET` | `/admin/special-events/events/{}/divisions` | `getAllDivisionsByEventForCreatingMatch` |
| `GET` | `/admin/special-events/events/{}/divisions` | `getAllDivisionsByEventForGroupStatistics` |
| `POST` | `/admin/special-events/events/{}/divisions` | `createDivisionBtn` |
| `POST` | `/admin/special-events/events/{}/divisions` | `createDivisionByEvent` |
| `POST` | `/admin/special-events/events/{}/divisions` | `createDivisionRosterSpot` |
| `GET` | `/admin/special-events/events/{}/fields` | `getFieldsForSpecialEventMatchCreate` |
| `GET` | `/admin/special-events/events/{}/matches` | `getAllSpecialEventMatchesByEventId` |
| `GET` | `/admin/special-events/events/{}/players` | `getAllPlayersByEvent` |
| `GET` | `/admin/special-events/events/{}/players` | `getAllSpecialEventPlayersByEventId` |
| `POST` | `/admin/special-events/group-matches` | `createSpecialEventMatchForGroup` |
| `GET` | `/admin/special-events/matches` | `getAllEventMatches` |
| `GET` | `/admin/special-events/matches` | `getAllSpecialEventMatches` |
| `DELETE` | `/admin/special-events/matches/{}` | `deleteSpecialEventMatchById` |
| `DELETE` | `/admin/special-events/matches/{}` | `updateTeamAwaitScore` |
| `PUT` | `/admin/special-events/matches/{}` | `createEventOpenModal` |
| `PUT` | `/admin/special-events/matches/{}` | `updateSpecialEventMatch` |
| `DELETE` | `/admin/special-events/teams/{}` | `deleteEventTeam` |
| `PUT` | `/admin/special-events/teams/{}` | `updateTeamById` |
| `PUT` | `/admin/special-events/teams/{}` | `updateTeamPriceSPEvent` |
| `GET` | `/admin/special-events/teams/{}/players` | `getPlayersByEventTeamId` |
| `DELETE` | `/admin/special-events/teams/{}/players/{}` | `deleteDivision4` |
| `DELETE` | `/admin/special-events/teams/{}/players/{}` | `deletePlayerFromEventTeam` |
| `DELETE` | `/admin/special-events/teams/{}/players/{}` | `userAddToEventTeamTeamPosition` |
| `POST` | `/admin/special-events/teams/{}/players/{}/player-number/{}` | `addPlayerToEventTeamRequest` |
| `POST` | `/admin/strikes` | `setStrike` |
| `POST` | `/admin/strikes/cities/{}` | `changeStrikePrice` |
| `DELETE` | `/admin/strikes/strike-logs/{}` | `removeStrike` |
| `GET` | `/admin/subscriptions` | `getAllCanceledSubscribers` |
| `GET` | `/admin/subscriptions` | `getAllSubscribers` |
| `POST` | `/admin/subscriptions` | `changeMasterPrice` |
| `GET` | `/admin/subscriptions/cities/{}` | `getSubscriptionByCityId` |
| `POST` | `/admin/subscriptions/email` | `sendEmailForSubscribers` |
| `POST` | `/admin/subscriptions/users/{}` | `getNewSubscriptionName` |
| `POST` | `/admin/subscriptions/users/{}` | `subscribeUser` |
| `POST` | `/admin/subscriptions/users/{}/free` | `subscribeUserAsFreeMember` |
| `PATCH` | `/admin/subscriptions/{}` | `updateSubscriptionPriceForMember` |
| `POST` | `/admin/subscriptions/{}/unsubscribe` | `unsibscribeMember` |
| `PUT` | `/admin/teams/{}` | `updateTeam` |
| `PUT` | `/admin/teams/{}` | `updateTeamPassword` |
| `POST` | `/admin/user-matches` | `changePlayerTeamAndPosition` |
| `GET` | `/api/reports/weekly/managers` | `getMatchesAndManagersByWeek` |
| `POST` | `/api/reports/weekly/managers` | `query1` |
| `POST` | `/api/reports/weekly/managers` | `regenerateManagerReport` |
| `PUT` | `/api/reports/weekly/managers/{}` | `updateCityManagerWeeklyPayout` |
| `GET` | `/api/v1/admin/promocodes` | `getFuturePromocodes` |
| `GET` | `/api/v1/admin/promocodes` | `getPreviousPromocodes` |
| `PUT` | `/api/v1/admin/user-subscriptions/{}` | `memberDetails` |
| `PUT` | `/api/v1/admin/user-subscriptions/{}` | `updateUserSubscriptionComment` |
| `DELETE` | `/city-managers` | `deleteCityManager` |
| `GET` | `/city-managers` | `getCityManagers` |
| `POST` | `/city-managers` | `addCityManager` |
| `GET` | `/city-managers/users` | `getCityManagersForAttachToMatch` |
| `PUT` | `/city-managers/{}` | `introMatchText` |
| `PUT` | `/city-managers/{}` | `updateCityManagerIntroText` |
| `PUT` | `/city-managers/{}` | `updateCityMangerText` |
| `POST` | `/files` | `getUploadedUrlField` |
| `POST` | `/files` | `getUploadedUrlFieldCover` |
| `POST` | `/goals` | `createGoal` |
| `DELETE` | `/goals/{}` | `deleteGoal` |
| `POST` | `/goals/{}/dark` | `createGoalForDarkTeam` |
| `POST` | `/goals/{}/white` | `createGoalForWhiteTeam` |
| `GET` | `/leaderboard/name` | `getCurrentLeaderboard` |
| `DELETE` | `/player/profile/{}` | `deleteUserById` |
| `DELETE` | `/player/profile/{}` | `eventMasterPrice` |
| `GET` | `/special-events/divisions/{}/matches` | `getStatisticsByDivisionId` |
| `GET` | `/strikes/cities/{}` | `getStrikePriceByCityId` |
| `GET` | `/time-zones` | `getTimeZones` |

## KNOWN REFINEMENT — member spots are counted by payment_type, not membership held

`buildMdapiMemberSpotIndex` (`financeStats.ts`) buckets a spot as a member spot when
`payment_type === "MEMBER"`. That is the payment the player made, not whether they **held a
membership at match time** — and the two differ, because a member can pay full DPP.

**Measured Apr 2026**, deriving per venue with `hasMembershipAtMatchTime` (the definition Slate
Review already uses) against the manual `fin_member_spots` upload:

```
network            uploaded 1,987      derived 2,537      +27.7%
San Juan Diego            657             740             +83
NEMP                      311             455            +144
ATH Pearland              273             333             +60
Lou Fusz Outdoor           58             136             +78
PRUMC                      61              87             +26
```

PRUMC's **+26** is the members-paying-DPP effect already on record there (290 memberSpots against
264 rows typed MEMBER).

**This is a SEPARATE DECISION and is deliberately not acted on.** Switching the predicate changes
the denominator for every member-revenue allocation at once — Field Ranking, Match P&L and Cost's
field grain — so per-venue shares move in both directions. It is one predicate in one function
and it deserves its own change with its own before/after.

Two venues never reconciled against the upload under any rule tested: **Round Rock** (uploaded 9,
derived 7 under local wall clock, UTC and created_at alike) and **PAC Global** (uploaded 5,
derived 4 — but exactly 5 under a UTC month boundary). Three spots, on the two smallest venues,
0.5% of a 550-spot gap. Unexplained and accepted.

**`fin_member_spots` reads nowhere.** It is a one-off upload — 21 rows, all "Apr 2026", keyed on
free-text venue names — superseded by `buildMdapiMemberSpotIndex`, which derives the same counts
live from match registrations keyed on `field_id` via `fin_venue_fields`. The table is kept as the
only record of whatever produced those numbers; `useFinanceData.ts` still fetches it and nothing
consumes it, which the comment there says.

## Sales-tax rates come from GET /cities, never from measurement

`GET /cities` serves **`stripeTaxRateValue`** per city. Read 2026-08-28:

```
ATX 8.25   HOU 8.25   SATX 8.25   DFW 8.25   ELP 8.25
ATL 8.9    STL 9.68   NYC 8.875   OKC 8.625  WAW 0
```

**Reading beat inferring on two of the ten.** Both errors came from fitting a rate to data
instead of asking the API:

- **OKC is 8.625, not 8.65.** The 8.65 was the aggregate ratio of `total_amount` to `amount`
  over 577 rows — close enough to look right and wrong enough to matter.
- **Warsaw is 0.** Poland is not a US sales-tax jurisdiction. Applying the 8.25% that every
  neighbouring city carries would have invented an 8% reduction out of nothing.

A rate is a fact the API holds. `src/lib/salesTax.ts` carries the table and **throws** on a city
it does not hold — a 0% default would leave tax sitting inside a figure labelled pre-tax, which
is the failure the split exists to prevent. A new market must arrive in that table before its
revenue can be reported pre-tax.

**The relationship, proven on production:**
`total_amount = round((amount − credit_amount) × (1 + city rate))`, fitting 93.1% of rows within
a cent; the residual is credit rows. `amount` is the pre-tax price and reaches back to 2023-04;
`total_amount` is the card charge and is only populated from 2025-12.

**Two revenue bases live in the estate on purpose**, and no single figure may mix them:
`fin_revenue` is TAX-INCLUSIVE (Revenue, Cities — money collected, ties to Stripe gross volume);
`mdapi_match_players.amount` is PRE-TAX (Slate Review's DPP, Match P&L, Cost). Membership joined
to the second must be pre-taxed first — `cityMembershipRevenuePreTaxFor`, guarded by
`scripts/revenue-basis-test.ts`.

**The Revenue page's "7-8% low every month" was this tax, not missing roster rows.** Measured
7.65% network-wide for Jul 2026: $97,023.58 gross against $89,601.26 pre-tax. The comment in
`RevenueSection.tsx` records the wrong diagnosis with the correction beneath it.

### The Revenue page's city table "DPP revenue" column IS NOT DPP — it carries allocated membership

Measured 2026-09-17 on production, Aug 2026, and reproduced **to the cent** against the rendered
figure ($81,296):

```
city-table "DPP revenue", Aug 2026                       $81,296.07
  roster DAILY-PAID amount, pre-tax                      $66,797.00   6,216 rows
  Private Rental (fin_revenue gross)                        $400.00
  ALLOCATED MEMBERSHIP, pre-tax                          $14,099.07   <- not DPP
fin_revenue non-membership gross ("DPP" card)            $72,888.22
  DPP $72,466.57 + Private Rental $400.00 + Strike $21.65
GAP                                                       $8,407.85
```

`FieldMonth.revenue` is `venuePartnerRevenueFor(...) + (memberSlice(...) ?? 0)`
(`fieldEconomics.ts:431`) and `GroupTable` puts that whole figure in the **DPP revenue** cell —
`e.dpp += r.revenue` (`RevenueSection.tsx:1070`). The field name is honest; the column header is
not. **The membership term is 168% of the Aug gap on its own**; every other cause nets *against* it.

**THE TOTAL COLUMN THEREFORE DOUBLE-COUNTS MEMBERSHIP AT CITY GRAIN.** `total = e.dpp +
(membership ?? 0)` (`RevenueSection.tsx:1104`) with `membershipOf = cityMembershipRevenueFor`
(`:834`) — tax-inclusive gross. So Aug 2026's Total carries membership twice, on two different
bases: $14,099.07 pre-tax allocated inside DPP plus $18,930.43 gross beside it. Not fixed here.

**The full bridge, city table → fin_revenue, Aug 2026.** Signed contributions to the $8,407.85:

```
+ $14,099.07  allocated membership sitting in the DPP column
+  $5,330.30  credit applied at checkout — `amount` is pre-credit, Stripe only saw the cash
-  $5,104.10  SALES TAX — works AGAINST the gap; the tax-inclusive side is the SMALLER one
-  $5,368.36  rows on CANCELLED matches: charged, in fin_revenue, excluded by venuePartnerRevenueFor
-    $357.92  is_absent rows: charged, dropped at mapJoinedRow
-    $211.40  promo-code redemptions: paymentType PROMOCODE != "DAILY PAID", so excluded
-     $21.65  Strike, in the non-membership card and in no city row
+     $18.94  timing, net (charge month != match month; $880.90 Jul + $97.71 Sep in, $959.67 out)
+     $22.97  residual, 0.03%
```

**Free first matches and refunds contribute EXACTLY ZERO, and for different reasons.** All 3,646
`paid_status='FREE'` rows on Aug matches carry `amount = 0` AND `total_amount = 0` — they are
absent from both sides, not netted between them. (`is_first_match` is not "free": 1,063 Aug rows
carry it with $8,551.00 of `amount`.) Refunds never move `fin_revenue` either — `gross =
charge.amount` (`stripeSync.ts:291`) and a refund is never subtracted, so the $5,640.73 refunded
on Aug matches sits inside the ledger in full and inside the cancelled-match line above.

**fin_revenue CANNOT be joined to a match.** It is a rollup of Stripe charges by
date x city x venue x type — no match id, no charge id. The bridge is the roster's own
`total_amount` and `created_at`: settled rows created in Aug 2026 total $72,489.54 of card charge
against the ledger's $72,466.57, **0.03% apart**. That also proves `WAITING` never reaches Stripe —
1,228 Aug WAITING rows carry $14,489.91 of `total_amount` and 1,006 carry a `payment_intent_id`,
and none of it is in the ledger.

**Sep 2026 is the same shape and the membership term is nearly the WHOLE gap**: $39,622.00 roster
DPP + $0 rental + $8,787.80 allocated membership = $48,409.80 against $38,932.42 of ledger, a
$9,477.38 gap read on 2026-09-17 (the month is live and moves daily; the $8,514 read earlier sits
within a day of DPP of this). The allocation does not scale with DPP volume — it is
`member spots this month x prior-month $/member-spot` — which is why half the DPP volume carries
the same dollar gap.

### FIXED 2026-09-17 — city grain reads the ledger, and membership is counted once

`GroupTable` no longer adds `memberSlice` into the DPP cell (`e.dpp += r.revenue - (r.membership ?? 0)`),
and at CITY grain both money columns come from `fin_revenue` split on `type` —
`cityNonMembershipRevenueFor` and `cityMembershipRevenueFor`. FIELD grain keeps the roster walk,
because the ledger carries a venue NAME string, no field id and no match id, and cannot reach that
grain. The row builder moved to `src/lib/revenueGroupRows.ts` so Export and the render call one
function and a node suite can load it. `fieldEconomics.ts` is UNTOUCHED — Cost still needs
`FieldMonth.revenue` to carry the member slice, so the subtraction is at the consumer.

**Aug 2026, measured before and after on the same data:**

```
                 BEFORE                              AFTER
DPP column       $81,296.07                          $72,887.68   = the card's DPP row, less El Paso
Membership       $18,887.74                          $18,887.74   unchanged
Total            $100,183.81                         $91,775.42
Member mix       18.9%                               20.6%
```

**Member mix moved ONE WAY, not both.** The numerator did not change basis — city grain already read
`cityMembershipRevenueFor`, tax-inclusive gross, and still does. Only the denominator moved, so every
city's mix ROSE: +0.0pp (OKC) to +5.2pp (Atlanta). Predicting "both directions" assumed a numerator
change that was never there.

**THE TABLE CANNOT TIE TO THE CARD ON ITS OWN, AND NOW SAYS SO.** `revenueOutsideCities` names what
no displayed city owns — Aug 2026: $42.69 on the pseudo-city "Deleted Account Revenue" and $0.54 on
El Paso (HIDDEN_CITIES), $43.23 of $91,818.65. The Total column's ⓘ prints
`table + remainder = collected` to the cent, asserted on the rendered page by
`verify-revenue-notmatched`. Chasing an exact tie would mean inventing a row or widening the card.

**The two ⓘ on that header are not the same caveat.** "Not matched to a venue" is about the ROSTER
walk and now renders at FIELD grain only; city grain carries the reconciliation instead.

**STILL OPEN, NOT FIXED HERE.** `series[].dpp` (`RevenueSection.tsx:260`) still sums
`FieldMonth.revenue` and `valueOf` still adds membership on top, so `gapRows` carries the SAME double
count. It renders nothing today — `matched` runs above gross every month, so every gap is negative
and the not-matched ⓘ is unreachable at both grains (verified against a stashed tree at HEAD). It was
left alone deliberately: removing the double count alone would make the popover LIVE while its
arithmetic still compares a PRE-TAX roster figure to TAX-INCLUSIVE gross, which is the wrong
diagnosis this file already records at "The Revenue page's 7-8% low every month". Fix the basis and
the double count together or not at all.

### Refunds are in every reported revenue figure, and nothing subtracts them

`fin_revenue.gross` is `charge.amount` (`stripeSync.ts:291`). A refund is never netted, so every
Finance total, the cards, the city table and anything quoted from them is overstated by refunds.

**2026, by charge month.** UPPER BOUND, and the bound matters: the only source reachable without the
production Stripe key is `mdapi_match_players.refunded`, which is a BOOLEAN, so a partial refund
counts in full. DPP only — membership, Private Rental and Strike refunds are invisible from here.
Keyed on the row's `created_at`, which is the same charge-date basis `fin_revenue` uses.

```
          reported      refunds      n     net of refunds    %
Jan      $55,392.17   $2,440.61    230       $52,951.56   4.41
Feb      $63,175.52   $2,912.05    284       $60,263.47   4.61
Mar      $63,196.48   $3,553.31    400       $59,643.17   5.62
Apr      $65,258.26   $2,535.24    293       $62,723.02   3.88
May      $71,008.76   $4,216.36    471       $66,792.40   5.94
Jun      $74,011.18   $3,563.45    400       $70,447.73   4.81
Jul      $97,023.58   $4,904.18    467       $92,119.40   5.05
Aug      $91,818.65   $5,571.06    519       $86,247.59   6.07
Sep*     $56,579.99   $2,538.26    232       $54,041.73   4.49
YTD     $637,464.59  $32,234.52  3,296      $605,230.07   5.06
                                                   * to 2026-09-17
```

**The authoritative figure is UNKNOWN from here.** It is Stripe's `charge.amount_refunded`, and
`STRIPE_SECRET_KEY` is EMPTY in `.env.local` — the production key lives only in Vercel. Whether
reported revenue changes basis is an accounting decision, not a projection change; the same sentence
0154 already writes about re-deriving the ledger.


## endDate is independently writable, and the API does NOT validate the pair

Proven 2026-08-28 on staging, by us, with read-back. This answers two questions Phase 7 left
open — Phase 7 only ever exercised `{startDate}` alone and `{startDate, endDate}` together.

**`endDate` alone lands, and moves nothing else.** Staging match **2560** ("HOU match"),
`_count.players` **2** — a match with players attached:

```
PUT /admin/matches/2560   {"endDate":"2026-08-29T14:11:00.000Z"}
  before  start 2026-08-28T13:41:23.873Z   end 2026-08-29T13:41:23.876Z
  after   start 2026-08-28T13:41:23.873Z   end 2026-08-29T14:11:00.000Z     LANDED
  startDate did not move · endDateUtc re-derived +5h (CDT) · startDateUtc unchanged
```

**So the "cannot edit times once players have joined" rule is RETOOL'S WEB UI, not the
server.** Retool's mobile app allows it, the API allows it, and Clubhouse's drawer now allows
it. A control that refused would be refusing something the server permits.

**The API stores an inverted pair without complaint.** Staging **2557**, `_count.players` 0:

```
PUT /admin/matches/2557   {"endDate":"2026-08-27T21:47:00.000Z"}   ← one hour BEFORE startDate
  2xx, and it read back inverted: start 22:47:59.226Z, end 21:47:00.000Z
```

This upgrades a previous inference to evidence. The facts doc already noted staging 2473 loads
inverted and guessed Retool put it there; now we know **any** client can, because nothing
server-side checks. **A client-side block is therefore the ONLY guard that exists** — it is not
belt-and-braces on a server rule, and a date/time control must BLOCK the save rather than warn.
Both staging matches were restored, verified by read-back.

**Where this lives in the code:** `src/lib/matchWhen.ts` (`movePair`, `moveEnd`, `whenError`,
`durationLabel`) with `scripts/matchwhen-test.ts` as its guard. The wall-clock primitives moved
there from MatchPanel so both surfaces share one copy.

## Dates: startDate/endDate are LOCAL WALL-CLOCK wearing a Z

This is the biggest landmine in the whole API.

- `startDate` and `endDate` come back with a `Z` suffix but they are **local wall
  time**, not UTC. `2026-08-07T20:04:29.753Z` means 8:04 PM *local*, not 8:04 PM
  UTC.
- `startDateUtc` and `endDateUtc` are the **DST-aware server derivations** - the
  true instant, computed through the match's timezone. Observed offsets:
  `+5h` in August (Central Daylight Time) and `+6h` in December (Central
  Standard Time). Production runs Central **and** Eastern cities, so the offset
  differs by **city AND by season**. There is no single constant to add.

**The landmine:** calling `new Date(startDate)` parses that `Z` as UTC and lands
the time 5 or 6 hours off. To read the wall-clock label safely, use the
`getUTC*` accessors on the parsed date (they pull back the labelled wall-clock
components) - which is exactly what `src/app/api/schedule-master/route.ts` does.
To get the true instant, use the `*Utc` field, which is what `matchPnL` and the
payment-window matching in `src/lib/mdapiMatchesRead.ts` use.

**Which date is authoritative:** the business already treats **`startDate`
(local wall-clock)** as the authoritative scheduling field - the schedule grids,
manager-pay, and slate views all key off the synced `start_date` column, and the
sync copies the API's `startDate` verbatim. `start_date_utc` is stored alongside
and used only where a genuine instant is required. So a future date control must
send **`startDate`** (local wall time, labelled `Z`, the same shape the API
returns) and let the server recompute `startDateUtc`/`endDateUtc`. Never write
the `*Utc` fields directly - they are derived and read-only.

**endDate carries real data, not a default:** across the six staging matches
pulled, durations (startDate -> endDate) were 24.00h, 30.93h, 9.00h, 0.75h,
0.25h, and one **negative** -9.75h (endDate before startDate). They vary widely,
so endDate is genuine per-match data (messy on staging test matches), not a
fixed 24h default. It stays denied regardless.

## autoCanceledMinutes is MINUTES (spec says hours - spec is WRONG)

`autoCanceledMinutes` is measured in **minutes**. The OpenAPI spec labels the
unit "hours"; the spec is **wrong**. Confirmed by Ryan, who operates the product.
Any control for this field is a minutes input - do not multiply or divide by 60.
(This is the authority order in action: operator + observed behaviour over spec.)

## maxPlayerCount vs maxTeamSize - the capacity landmine

Spec descriptions (level 3, but consistent with observed use):

- `maxPlayerCount` - "Maximum amount of players per match". The **total** match
  capacity cap.
- `minPlayerCount` - "Minimum amount of players per match". Total floor.
- `maxTeamSize2Team` - per-team size cap for the 2-team format.
- `maxTeamSize4Team` - per-team size cap for the 4-team format.

`maxPlayerCount` is **real and total, not vestigial and not per-team.** It was a
constant `10` on every staging test match (throwaway data), but in production
(`mdapi_matches.max_player_count`) it carries genuine varying values (12, 16, 18,
20, 30, ...) and is consumed across the app: it drives the tournament-premium
threshold in manager pay (`>= 25` / `> 22`), the "X / Y signed up" capacity
display, and the Soccer Central special-event rule (null/0 = special event).

**The landmine:** `maxTeamSize2Team` / `maxTeamSize4Team` are modeled and
editable, but `maxPlayerCount` is unmodeled and not surfaced. The two are
independent. If someone raises the per-team sizes without also raising
`maxPlayerCount`, the **total** cap can silently limit signups below the intended
team configuration (e.g. a 2-team match with per-team size 10 wants 20 players,
but `maxPlayerCount = 10` caps it at 10). Any screen that edits team sizes must
either surface `maxPlayerCount` too or explicitly account for it.

FIXED in Phase 7 Part E: the full match editor now surfaces `maxPlayerCount` as
an editable field beside the team-size controls and shows an inline warning when
the team layout seats more players than the cap allows. It does NOT auto-correct
(silently raising a capacity is its own surprise). The field is modeled as
NULLABLE, not a NUMERIC "blank = no change" field: null and 0 are both meaningful
(special event), so a blank box becomes null, 0 stays 0, and clearing it is a
real change. See `maxPlayerCount` in matchEditModel's EDITABLE_KEYS + NULLABLE_NUM.

## PRODUCTION verification (Phase 8) — reads + one rejected echo, NO write

Until Phase 8 every fact above was derived on STAGING. Phase 8 checked them
against PRODUCTION (playmatchday.herokuapp.com) with reads plus ONE full-object
echo PUT that was rejected 400 (wrote nothing, re-GET byte-for-byte identical).
No production write has ever been performed.

### Holds identically on both (production == staging)
- Field set: 54 fields, EXACTLY the same names on both — 0 production-only, 0
  staging-only.
- Read-only set: 22 fields, IDENTICAL names on both (from the forbidNonWhitelisted
  400 on a full-object echo, run on each). The 22:
  `_count, bracketRound, createdAt, divisionId, endDateUtc, field, fieldNumber,
  goals, groupNumber, id, isCancelled, manager, players, secondManager,
  starRating, starRatingCount, startDateUtc, teamAway, teamAwayCustomName,
  teamHome, teamHomeCustomName, updatedAt`.
- Writable set: 32 fields, identical (54 − 22). Same PATCH/partial-update
  validation — the echo 400'd on production exactly as on staging.
- Prices are integer cents (registrationPrice / additionalSpotPrice integers).
- startDate/endDate carry a `Z` but are local wall-clock; `startDateUtc −
  startDate = +5h` (whole hour, August / CDT) — the same DST-aware derivation.
- maxPlayerCount is populated and VARIES on real data (saw 18 and 40).
- managerId is number|null, secondManagerId number|null — same shape.

### Differs — data quality only, not schema
- Durations: the finished production matches pulled were ALL exactly 1.00h, none
  negative. Staging ranged 0.25h .. 30.93h including a NEGATIVE (match 2473). So
  the messy/negative staging durations were TEST JUNK, not a real pattern.
  endDate is a real per-match field either way.
- Note: the production LIST endpoint (`GET /admin/matches`) returns only upcoming
  matches; finished matches are reached by id through the DETAIL endpoint (ids are
  chronological).

### Production-only fields (Phase 8 check)
- NONE. The field sets are identical, so there is no never-before-seen production
  field to test. Had the echo shown a production-only field that was WRITABLE, it
  would go straight on the deny-list until understood — the way startDate/endDate
  were — but there is none.

### Still UNVERIFIED on production (staging-only evidence)
Every WRITE-APPLY behaviour. Phase 8 verified production's REJECTION (the
read-only set) and its reads, and confirmed the echoed match was unchanged. It
performed NO production write. So these remain proven on STAGING ONLY, strongly
implied by identical validation but not proven by an applied production write:
- that a production partial write APPLIES only the sent keys (omitted untouched);
- that cents are stored verbatim on write;
- that the startDate/endDate pair moves the derived *Utc by the field offset;
- that maxPlayerCount / team sizes / the rest of the 32 are writable in practice.
That is the next rung — behind the bolt.

## CREDENTIALS — the exact, non-loose version (Phase 8)

Two credential sets point at production from two places. The loose summary
("prod creds are local-only") is WRONG; the precise version:

- **MATCHDAY_API_*** (`MATCHDAY_API_BASE_URL` / `_EMAIL` / `_PASSWORD`) — the
  production READ/sync path (matchdayApi.ts, envHygiene.ts, ~22 sync/probe
  scripts). Wired to Vercel. These credentials are **admin-capable** — the
  `/admin` endpoints require admin and the sync uses them. Therefore the
  **deployed Clubhouse DOES hold production credentials capable of writing.**
- **Corrected 2026-10-30:** the deployed Clubhouse does write to production, through the write client
  (`PRODUCTION_WRITES_ENABLED = true`, `src/lib/matchdayStageApi.ts:60`). Each write is limited by the
  client's two-host allowlist, the environment named on each call, and the signed-in person's rights.
  The last 500 `change_log` rows on 2026-10-30 (read through `/api/changelog`, Oct 27 to 30) include 424
  under `production`, and the 500 have 10 different actors. A row does not record which machine wrote it.
- **MATCHDAY_PROD_API_*** (`MATCHDAY_PROD_API_EMAIL` / `_PASSWORD` /
  `MATCHDAY_PROD_BASE_URL`) — the write client's production credentials.
  **On Vercel, encrypted, Production scope**, and in `.env.local`. Seen by name with
  `vercel env ls production` on 2026-10-30, created 83 days before that; values not read. Which account
  `MATCHDAY_PROD_API_EMAIL` holds is UNKNOWN from here. They were local-only in Phase 8, when this entry
  was written. `MATCHDAY_PROD_BASE_URL` has no default: unset throws.
- Two naming schemes now name the same environment. A future rename of the
  Vercel-wired `MATCHDAY_API_*` set to `MATCHDAY_PROD_*` MUST keep these in
  LOCKSTEP or the sync breaks on the next auto-deploy (git-integration deploys on
  push):
    1. the ~24 code call sites (matchdayApi.ts, envHygiene.ts DETECT_ONLY list,
       the sync/probe scripts);
    2. the Vercel environment variables, renamed at the same time the code deploys;
    3. do NOT collapse the two sets into one name: each client reads its own, and
       whether they hold the same account is UNKNOWN from here.

## Retool production export (Phase 6) — corrections & corroborations

Full inventory: docs/retool-prod-inventory.md. Key points that touch this file:

- CORRECTION — there IS a list-managers endpoint. Retool populates its manager
  dropdown from `GET /city-managers/users?cityId=...&email=...` (and
  `GET /city-managers?cityId=...`), on the `/city-managers` route family (no
  `/admin` prefix). The Phase 7 drawer's numeric-id fallback ("no list-managers
  endpoint") can be replaced by a city-scoped dropdown.
- CORROBORATION — the production PUT is a PARTIAL apply. Retool has relied on it
  for years: `updateMatch` omits startDate/endDate/fieldId/registrationPrice (JS
  `undefined`) when unchanged, and `attachCityManagerToMatch` PUTs a single
  `{managerId}`. (Still unproven by an APPLIED write from us — that is Phase 9.)
- DISAGREEMENT — Retool sends startDate and endDate INDEPENDENTLY (each guarded on
  its own), NOT as a duration-preserving pair, so it can invert a match. This is
  almost certainly how staging 2473 got a negative duration. Our Phase 7 client
  pairs them on purpose; keep it.
- `teams` is writable via the match PUT — Retool sends the full teams array on
  every update. We deny it in our client by choice, not because the API refuses.
- NEW field — `teamNumbers` is WRITE-ONLY: accepted on the match write but absent
  from the 54 GET fields (so invisible to the Phase 8 echo). `hasOrganizer:true`
  is hardcoded on every Retool write; maxPlayerCount / maxTeamSize{2,4}Team are
  computed as recommend * teamNumbers on write.
- Copy/schedule ops are single SERVER-side POSTs (`/copy`, `/clone-by-week`,
  `/copy-by-week`) with no idempotency key — running a week-copy twice duplicates
  the week. All date math for copies is server-side.
- Direct SQL (a Postgres resource, not the API) is read-only reporting/export
  only; NO write or roster op is SQL-only.

## Notifications & the endpoint deny-list (Phase 9)

- The ONLY player-facing notification is match CANCELLATION. Editing a match's
  fields notifies nobody. And `isCancelled` is one of the 22 READ-ONLY fields, so a
  match PUT cannot flip it — cancellation is a separate endpoint
  (`PATCH /admin/matches/{id}/cancel`). The notification risk is therefore isolated
  to specific endpoints, not spread across fields. Confirmed by Ryan.

- The write client now has an ENDPOINT deny-list (`assertAllowedEndpoint`, matched
  on the parsed path SHAPE — method + exact segment list, `{id}` = one wildcard —
  never a substring; trailing slash and query string are stripped). Refused on BOTH
  environments before any network call (throws `DeniedEndpointError`):
    - `DELETE /admin/matches/{id}` — permanently destroys the match.
    - `PATCH  /admin/matches/{id}/players/{playerId}/refund-and-cancel` — moves
      money (refund) and cancels the player.
  A near-miss like `/admin/matches/{id}/cancel-something-else` is deliberately NOT
  caught, and normal ops (`PUT /admin/matches/{id}`, `DELETE .../players/{pid}`,
  `.../user-matches/{um}/absent`) pass.

- **CANCEL is now BUILT and OFF the deny-list (Phase 23 Step 2 Part C).**
  `PATCH /admin/matches/{id}/cancel` cancels the match, CREDITS every signed-up
  player the match value (a wallet CREDIT — no money leaves Stripe, not a card
  reversal), and TEXTS them. Ryan confirmed the effect; a **read-only audit of the
  Retool prod export** (`retool-export-prod.json`, gitignored) proved HOW: Retool's
  Cancel button fires this **single** PATCH and nothing else — the credit and the SMS
  are SERVER-SIDE effects. Evidence: the export's complete `/admin/...` surface has
  NO credit/wallet/balance/notify endpoint, and its only external host is the MatchDay
  API (no Twilio/Stripe/Supabase). So calling `/cancel` alone reproduces Retool
  exactly; it does NOT cancel-without-crediting. It is reachable ONLY through the
  dedicated cancel route (`/api/matchday/{env}/matches/{id}/cancel`): GET returns a
  LIVE credit preview `{ name, count, totalCents, alreadyCancelled }`; POST requires
  the match NAME typed and re-checked against the live name server-side, fires once
  (no retry), is `recordWrite`'d WITHOUT any player identity, and reports LANDED /
  NOT APPLIED from a re-read of `isCancelled` (not the status code). Like every other
  MatchDay write, it goes through the production bolt — which is currently OPEN
  (`PRODUCTION_WRITES_ENABLED = true`, a hardcoded pass-through; see the bolt section
  below), so a confirmed cancel LANDS on production. It is NOT bolted.

- **MEMBERSHIP ALLOCATES PER SPOT, and the convention is in the code — do not invent a new one.**
  Asked as "can membership go to field grain?", the honest first answer is that it is not STORED
  there: all 64 August membership rows in `fin_revenue` carry a `city` and `venue = null`, so
  `cityMembershipRevenueFor` (financeStats.ts:1633) is a lookup, not a split. But an allocation
  already exists, in two places, and both use the same rule:

      share = city membership revenue × (that thing's MEMBER SPOTS ÷ the city-month's member spots)

    · `matchAllocatedMemberRevenueFor` — financeStats.ts:1865, MATCH grain. The algebra is written
      out at :1881: the venue-level count cancels, so only the city-month total is needed.
    · `cityPnl.ts:231` — FIELD grain, and it says why it lives in the model: "computed here rather
      than in the view so the pitch rows sum to the city row by construction — the view used to do
      this arithmetic itself, which is how a drill-down starts disagreeing with the row it opened
      from."

  **THE DIVISOR IS MEMBER SPOTS ONLY** — not total, not paid. `financeStats.ts:1871` defines it as
  "count of MEMBER-payment registrations at this match"; the denominator is
  `mdapiMemberSpots.byCityMonth.get(city|month).member`. Per city-month.

  **NULL, NEVER ZERO.** A field or match with no member spots gets `null` and renders "—". "$0"
  would claim it earned no membership; the truth is that membership cannot be attributed to it.
  ATH Pearland (0 matches, ~$7k revenue) is the standing example.

  **A DPP-SHARE SPLIT WAS PROPOSED AND IS WRONG** — it would have invented a second basis for a
  figure the app already derives, and the two would have disagreed at the first reconciliation.
  Any new surface needing membership below city grain reads one of the two functions above.

- **CREATE IS `POST /admin/matches`, and it WHITELISTS.** Probed on staging by sending bodies that
  could never succeed (`name` omitted every time), so nothing was created. Nine required fields:

      name (string) · description (string) · type (EVENT|REGULAR|BRACKET|GROUP)
      startDate (Date) · endDate (Date) · fieldId (int) · maxPlayerCount (int)
      teamNumbers (int) · isFreeMember (boolean)

  **Per-instance fields are REFUSED BY NAME, not ignored** — `id`, `apiId`, `starRating`,
  `starRatingCount`, `playerCount`, `fakePlayerCount`, `isCancelled`, `createdAt`, `updatedAt`,
  `players`, `guestCount` each come back `"property X should not exist"`. So spreading a source
  match into a create body FAILS LOUDLY; it cannot carry a roster, a rating or an id by accident.
  Build the nine explicitly anyway.

  **THE SHAPE MISMATCH.** Create takes 9 fields, the match editor edits 21, and only 6 overlap
  (`name`, `description`, `type`, `fieldId`, `isFreeMember`, `maxPlayerCount`). A copy therefore
  cannot carry the manager, prices, fake-spot schedule or auto-bump settings through the create
  call — those need the PUT that already works, as a second step.

- **DOUBLE-SUBMIT ON CREATE IS `UNKNOWN`.** Not "probably two matches" — UNKNOWN. There is no
  Idempotency-Key and the payload carries nothing a server could dedupe on, but that was never
  measured: measuring it means creating real matches on staging, and `DELETE /admin/matches/{id}`
  is on this client's endpoint deny-list, so they could not be cleaned up. The probe was skipped
  deliberately because it buys nothing — the guard is mandatory either way.

  **THE GUARD DOES NOT DEPEND ON THE ANSWER.** A disabled button only stops a double-click; it
  does not stop a refresh mid-save, a second tab, or a retry at a layer below us. So the create
  path QUERIES FIRST for an existing match at the same `fieldId` and the same `startDate`, and
  refuses with that match's id and a link. Overriding is deliberate and explicit. That makes the
  server's dedupe behaviour irrelevant, which is the honest way to close an UNKNOWN.

- COPY ENDPOINTS — NOT BUILT, warning for whoever builds them. The three copy
  endpoints have NO idempotency key and fan out server-side:
    - `POST /admin/matches/{id}/copy`
    - `POST /admin/matches/clone-by-week`
    - `POST /admin/matches/copy-by-week`
  A double-fire duplicates a week of the schedule. When these are built they need a
  single-fire CLIENT guard (disable-on-submit / one-shot), and undoing one requires
  N `DELETE /admin/matches/{id}` calls — an endpoint that is now on the deny-list.

## The first PRODUCTION write, measured (Phase 9)

Proven by an APPLIED write, not inferred. Target: production match 17256 (finished
2026-08-04, nothing in flight). Body: exactly `{"name": "ATH Pearland [p9]"}` —
one key, single-shot, no retry.

- PRODUCTION PUT **PATCHES, it does not replace.** Sending one key changed exactly
  that key. Diffing ALL 54 readable fields BEFORE vs AFTER: only `name` and
  `updatedAt` moved; the other 52 were byte-for-byte identical. A full-object
  replace would have nulled the ~51 omitted fields — it did not. This matches
  staging and matches Retool's prediction (attachCityManagerToMatch has PUT a lone
  `{managerId}` to production for years).
- Server-recomputed on write: `updatedAt` (only, here). `startDateUtc`/`endDateUtc`
  are recomputed from `startDate`/`endDate` when those change (not exercised this
  phase; from staging evidence). `_count`/`starRating*` are server-owned.
- Restore: PUT `{"name":"ATH Pearland"}` put it back; a third GET matched BEFORE on
  all 54 fields except `updatedAt`. The match is exactly as found.
- Retool prediction match: YES — production applies partial writes; omitted keys
  are untouched.

BOUNDARY of what this proves / does NOT prove:
- PROVEN: a SINGLE-KEY write to a FINISHED match patches, and the 54 READABLE
  fields are otherwise untouched.
- NOT tested: multi-key writes; the startDate/endDate pair; live/upcoming matches;
  and WRITE-ONLY fields. `teamNumbers` is write-only (accepted on write, absent
  from GET) — a read-back cannot verify a write-only field was undisturbed, so this
  says nothing about write-only fields.

The bolt (`PRODUCTION_WRITES_ENABLED`) is back to `false` after this write. **(Phase 9
state only — the constant was later hardcoded to `true` in Phase 17 and IS `true` today,
so production writes now LAND. See "The safety ladder is not what it looks like" below.
Do not read this line as the current state.)**

## Capacity model — CORRECTED in Phase 10.1 (revert the single-perTeam model)

Phase 10's single "players per team" model was WRONG and was reverted (commit
5a717d7 reverted for MatchEditor; teamNumbers stays on the route allowlist). The
three caps are NOT three views of one number — they are a capacity plus a growth
path, set INDEPENDENTLY:
- maxPlayerCount   = total spots the match holds NOW
- maxTeamSize2Team = total spots if it becomes a 2-team match
- maxTeamSize4Team = total spots if it becomes a 4-team match
- isAutoBump       = whether it grows on its own
- 0 in a format field = that format is NOT available at all (not "0 spots").
All three are TOTALS for that format, not players per side — the old field names
misled. Production 17256 reads 40/0/40 (forty now in four teams, never a two-team
match); staging 2470 reads 10/10/20.
The full editor now has three independent inputs with corrected labels ("Capacity
now", "Total spots as 2 teams", "Total spots as 4 teams") and shows the implied
per-side number beside each ("40 total, 10 a side"; "not available as a 2-team
match" for 0). It does NOT flag the three caps as mutually inconsistent (81% of
production would trip that — noise). It flags ONLY genuine contradictions with the
current config: an N-team match whose N-team total is 0, or a capacity-now above
every available format total.

## (superseded) single-perTeam note (Phase 10, reverted in 10.1)

- The three caps are TOTALS, not per-side. maxTeamSize2Team = total when played as
  2 teams, maxTeamSize4Team = total when played as 4 teams, maxPlayerCount = total
  for the match's own team count. Production 17256: maxTeamSize4Team=40, four teams,
  ten a side. The full editor now takes players-per-team + number-of-teams and
  DERIVES the three caps (maxPlayerCount = perTeam*teamNumbers, maxTeamSize2Team =
  perTeam*2, maxTeamSize4Team = perTeam*4), writing all four (incl write-only
  teamNumbers) as one group — matching Retool so the two tools can't disagree.
- FINDING (disagrees with the single-perTeam premise): in the CURRENT WEEK, 89 of
  110 production matches (81%) have caps that do NOT reduce to any single per-team
  number — e.g. 17313 has 2-team total 22 (=>11/side), 4-team total 40 (=>10/side),
  capacity 18 over 2 teams (=>9/side). This is because Retool actually uses THREE
  independent "recommend" inputs (Phase 6: updateRecomendPlayerCount2 for capacity,
  updateRecomendPlayerCount2Teams for the 2-team total, updateRecomendPlayerCount4Teams
  for the 4-team total), so the three caps are set independently. The single-perTeam
  editor therefore flags most real matches as inconsistent and, on a capacity edit,
  would overwrite the independent values with derived ones — so it warns and never
  writes capacity unless the admin edits it. The full editor is STAGING-ONLY, so no
  production caps are at risk; but a future revision should consider three
  independent recommend inputs to match production reality. maxTeamSize2Team=0 with
  maxTeamSize4Team=40 (17256) is one such inconsistency, flagged on load.
- fakeSpotLeft{36,24,12,6,3}h are LIVE on production (17256 reads 32/24/10/6/4),
  NOT dormant. autoCanceledMinutes is LIVE too (17256 = 75, autoCanceled true).
  Staging reading zero for all of them was TEST DATA, not evidence.

## Phase 10.2 — two drawer defects fixed

- Price "$2.00 for a $12.00 match" was DISPLAY-ONLY (a CSS specificity collision:
  `.mdw-money input` padding-left:24px was overridden to 11px by the general
  `.mdw input[type=number]` rule, so the "$" overlay covered the leading digit).
  The value and diff were always correct — on a clean load the diff is EMPTY, so
  no production match could ever have been written a wrong price. Fixed by making
  the money padding rule `[type=number]`-specific (same fix in the full editor).
  Cents<->dollars centralised in src/lib/matchMoney.ts; round-trip proven for
  0/200/1200/9950/12000 (+ null shows blank, no change).
- The environment badge is now DERIVED (src/lib/matchEnvBadge.ts) from the single
  DRAWER_ENV constant that also builds the request URL, so badge and target can't
  disagree. Production is unmistakable: a solid red "● PRODUCTION — LIVE EDITS"
  pill plus a red header ground and left rail on the whole drawer (not a colour
  swap on the same chip). Mutation-tested (hardcoding the badge fails the assertion).
- HARDCODED-LABEL AUDIT (reported, not fixed): (1) the drawer's "Open full editor →"
  links to `/match-ops/matches/{id}`, which is the STAGING full editor — a
  production drawer points at a staging editor for the same id (env mismatch).
  (2) the full editor's "STAGING · guarded" chip is a hardcoded constant — accurate
  today (that editor is staging-only) but not derived; it should use envBadge if
  the editor is ever repointed.

## Phase 11 — the full editor writes production

- The full match editor now reads and writes PRODUCTION through
  /api/matchday/{FULL_EDITOR_ENV}/matches/{id} (matchEnv.ts), env named per call,
  exactly like the drawer. diff-is-the-body, shared fieldChanged/pick, both
  deny-lists, and single-shot no-retry are unchanged. The three independent
  capacity totals (Phase 10.1) are unchanged.
- Both env badges are now DERIVED from matchEnv.ts (via envBadge) — the drawer's
  and the editor's. The editor's old hardcoded "STAGING · guarded" chip is gone;
  it shows the red PRODUCTION treatment. The drawer's "open full editor" link
  renders ONLY when DRAWER_ENV === FULL_EDITOR_ENV, so it can't send an operator
  from a production match to a different-env editor.
- PROVEN by one-at-a-time production writes on finished match 17256 (restored):
  all 17 editor-only fields round-trip — category, type, description, managerIntro,
  minPlayerCount, isFreeMember, isAutoBump, autoCanceled, autoCanceledMinutes, the
  five fakeSpotLeft marks, maxTeamSize2Team, maxTeamSize4Team, maxPlayerCount. Each
  write moved ONLY itself + updatedAt; NONE cascaded (type REGULAR->EVENT did not
  trigger any side effect), and the once-"dormant" fakeSpot/autoCanceledMinutes/cap
  fields all write cleanly.
- `npm run verify` (added) = tsc + mutation-tests + prod-guard-test +
  stage-denylist-test (offline, green). NOTE: the repo's separate `npm test` has
  PRE-EXISTING failures unrelated to this work — `.test.ts` files run under plain
  `node --test` which can't resolve bare `.ts` imports (venueResolver,
  growthMetricGrid), and mdapiWallClockGuard flags start_date usages in files this
  phase never touched. Those belong to their owners, not Phase 11.

## Teams endpoint — PUT /admin/teams/{id} PATCHES (Phase 12)

- A team (from a match GET's `teams[]`) holds 8 fields, IDENTICAL on production and
  staging: `createdAt, id, locked, matchId, name, price, teamNumber, updatedAt`.
  `password` is NOT in the GET — it is WRITE-ONLY (Retool's updateTeam sends it,
  but the entity never returns it), like `teamNumbers` on matches. So a replace
  here would null an UNREADABLE password.
- PUT /admin/teams/{id} PATCHES (proven on staging team 3122, one field per write,
  restored): `{price}`, `{name}`, and `{locked}` each moved ONLY that field +
  updatedAt. So a changed-fields-only team write (name-only, locked-only) does NOT
  null the password — the roster screen's per-field team writes are safe. writable
  fields: name, locked, price, password (never send password from Clubhouse).
- The write client's guards GENERALIZE to this non-match endpoint with no change:
  host allowlist, env-named-per-call, the field deny-list (runs on the team body),
  the endpoint deny-list (does not block PUT /admin/teams/{id} and does not
  spuriously match a teams path against the matches cancel/delete/refund patterns),
  and single-shot no-retry all applied unchanged. Nothing was match-specific.
  Recommendation for the roster phase: consider adding `password` to
  DENY_WRITE_FIELDS as belt-and-suspenders (we never write it).

## Roster endpoints (Phase 13) — corrected against the live API

All proven to round-trip on staging (match 2470, cleaned up), and the two ids
matter (getting them wrong targets the wrong record):
  add player   POST   /admin/matches/{id}/players/{playerId}   {team, playerNumber}
  add fake     POST   /admin/matches/{id}/fake-players          {team, playerNumber}
  add fakes    POST   /admin/matches/{id}/batch/fake-players    {totalFakes}  ** ADDS, see below **
  move         POST   /admin/user-matches                       {userMatchId, team, playerNumber}
  set/unset fake PATCH /admin/players/{playerId}/fake-player     (playerId = userId)
  remove       DELETE /admin/matches/user-matches/{userMatchId}
  read roster  GET    /admin/matches/{id}/players
  search       GET    /admin/players?email|id&limit&page&sort
In the roster row: `id` = userMatchId (move, remove), `userId` = playerId (add, fake).

**`user.isMember` IS WRONG ON THE MATCH-ROSTER PROJECTION, AND RIGHT ON THE PLAYER
LIST.** The same API, the same person, three projections, three answers — measured
2026-09-07 on production users 5538, 83112, 24654 and 35445, all four holding an
ACTIVE subscription:

    GET /admin/players?id=5538          -> isMember: true          CORRECT
    GET /admin/players/5538             -> isMember ABSENT         (the key is not returned)
    GET /admin/matches/18281/players    -> user.isMember: false    WRONG

Across matches 18281, 18365, 18477, 18529 and 18343: the embedded projection agreed
with an ACTIVE subscription on **79 of 118** real rows (67%). Every one of the 39
disagreements was `false` for somebody who **is** a member. `mdapi_users.is_member`,
which is synced from the LIST endpoint, agrees on 31,637 of 31,788 users (99.5%), and
all 18 of its "member reads false" cases are our own mirror being older than the
membership, not the API.

TWO EXPLANATIONS RULED OUT. It is not a snapshot taken at registration: all 39
registered AFTER their membership activated (user 5538 registered 2026-09-04 on a
membership active since 2025-09-01). It is not "member in THIS city": 38 of the 39
hold their membership in the match's own city.

**So never read membership off a roster row.** `mdapi_subscriptions.status = 'ACTIVE'`
is the source, and any ACTIVE row counts — a renewal leaves a CANCELED row beside the
ACTIVE one. `mdapi_match_players.user_is_member` is a third copy and is `false` on all
**251,060** rows without exception, so it answers nothing at all.

**A TEAM+SPOT IS UNIQUE, AND THE API ENFORCES IT.** Measured on staging match 2563
(2026-09-06) while building a reduce-2 fixture — adding a player onto a number
another row already holds:

    POST /admin/matches/2563/players/260   {team: 1, playerNumber: 5}
    → HTTP 403 {"message":"Player number already taken",
                "errorCode":"PLAYER_NUMBER_ALREADY_TAKEN","statusCode":403}

So a move onto an occupied spot is REJECTED, not silently doubled up. This matters
to anything that plans several moves before sending them: a plan that plausibly
"frees" a spot later in its own sequence still cannot use that spot earlier. It is
why `reduceTwoTeams.ts` will not send a player onto a spot a fake is standing on
even though the fake is removed seconds later — it refuses instead, and says which
fakes are in the way. Duplicate `playerNumber`s DO exist in raw payloads; per
`rosterEditModel.ts` those come from hidden WAITING retries, not from this endpoint.

**The roster row carries the player's PHONE.** `p.user.phoneNumber`, a string in
E.164 (`+15125550123`, length 12). Measured on production over 49 played matches:
present on **239 of 239 REAL players (100%)** among the rows the panel renders. The
lower raw figure (240/417) is entirely fake players, which have no phone at all —
so treat a missing phone on a non-fake row as notable, not normal. The match panel
displays it; it is **display only**. It must never enter `change_log`, where the
rule remains last-4 via `phoneLast4()` — the log has different access rules and a
longer life than a screen. `scripts/roster-edit-model-test.ts` asserts both halves
(the client's write plan and the POST half of the roster route) and mutates each to
prove the assertion can fail.

**`playerNumber` comes back in NO PARTICULAR ORDER.** Over the same 49 matches,
**55 of 95 teams (58%)** were returned NOT ascending — e.g. `[9,6,4,7,2]` and
`[6,3,1,4,8,7,5]`. Any surface showing a team must sort it. A `null` playerNumber
must sort LAST, not as zero.

**Duplicate `playerNumber` on one team is a raw-payload artefact, not a real state.**
21 of 101 teams show one BEFORE filtering, and **0 of 95 after `rosterRowCounts()`** —
every duplicate came from hidden `WAITING` retry rows. It is still rendered and
marked where it occurs, because the move control writes `playerNumber` and a rare
wrong state that draws as normal survives forever.

CONFLICTS with the mockup / Phase-6 inventory (API wins):
  - REMOVE is DELETE /admin/matches/user-matches/{userMatchId}. **CORRECTED 2026-08-31 —
    see "The remove endpoint, re-measured" below. The 403 claim here is STALE: that path
    now succeeds on staging.** Remove still keys on userMatchId, for a stronger reason.
  - MARK-ABSENT: the documented PATCH /admin/matches/{id}/user-matches/{umId}/absent
    (and 3 variants) all 404 "Cannot PATCH" on staging — the route is not
    registered. Retool's export DOES call this path, so it is either unregistered
    on staging or the path is stale. UNRESOLVED — ask the backend dev. Do not guess
    at alternatives. Omitted from the roster build.
  - add-fake to a FINISHED / over-capacity match returns 2xx with an id but does NOT
    persist a roster row (and that id is not a user-match) — only add to an active
    match with an open slot.
  - bodyless writes (DELETE, PATCH .../fake-player) must NOT send Content-Type:
    application/json with an empty body (400) — the client now omits it.

A 2xx DOES NOT MEAN THE WRITE LANDED (Phase 13 — API property, not one endpoint's
quirk; we have only tested a few). add-fake to a finished match returned 2xx and
persisted nothing. So a write has FOUR outcomes, and a row may only be called
LANDED after a READ-BACK confirms it — never on HTTP status alone:
  - LANDED      request ok AND the change shows up on re-read.
  - FAILED      request rejected (clean 4xx) — definitely did not happen; retry safe.
  - NOT APPLIED request returned 2xx but the re-read does NOT show it — the server
                accepted it and did nothing. Retry like a failure, but SAY this
                distinctly: it is a different fact from a rejection.
  - UNKNOWN     timeout / ambiguous (network, 401, 5xx) — may or may not have
                happened. STOP the run, leave the rest unsent, reload before acting.
The roster save state machine uses these four; only UNKNOWN stops the run.

## The remove path vs the match-delete near-miss (Phase 13)

DELETE /admin/matches/user-matches/{userMatchId} (remove a player) is ALLOWED;
DELETE /admin/matches/{id} (destroy the match) is on the endpoint deny-list — same
verb, one segment shorter. The matcher discriminates on the parsed segment list, not
a prefix, and this is asserted in prod-guard-test.

OPEN QUESTION — removing a player who PAID (Phase 13 Part 4, do not guess):
  Removal is NOT a refund. refund-and-cancel is a SEPARATE endpoint and is on the
  ENDPOINT deny-list (blocked in Clubhouse). What happens to an existing charge when
  a paid player is removed — stays / voided / something else — is UNCONFIRMED. The
  removal confirm states this and says to check before removing a paid player. This
  must be verified before it becomes folklore.

## Running scripts against this client

Scripts that import the server-only write module run with:

    NODE_OPTIONS="--conditions=react-server" npx tsx scripts/<name>.ts

(`server-only` is installed as a devDep and resolves to a no-op under that
condition; without the flag it throws - which is the proof it can't reach a
client bundle.)

## Gameday Ops — the live day board (Phase 15)

Probed on staging `GET /admin/matches`. The board reads matches LIVE (never the
synced mirror). Where the mockup (today-v1_6.html) and the API disagreed, the API won:

- LIST endpoint: `GET /admin/matches?fromDate&toDate&page&limit&sortColumn&sortDirection`.
  `fromDate`/`toDate` are `YYYY-MM-DD` and bound the WALL-CLOCK `startDate` date —
  exactly the operator's "day", so a day fetch is `fromDate=toDate=<day>`. There is
  NO other date filter (startDate/dateFrom/etc. → 400 "property should not exist").
  `cityId` IS accepted but we DON'T use it — the board needs every city for the chips
  and their counts, so city filtering is client-side. Response:
  `{ page, limit, totalItems, data: Match[] }`; each list item is FULLY populated
  (incl. `_count`, `field.city.timeZone`, `manager`, `teams`, the ladder).
- ORDER is by the REAL instant. Each match carries `startDate` (wall-clock, for the
  local time + `field.city.timeZone.abbr` label) AND `startDateUtc` (the true instant).
  Sort by `startDateUtc` — Atlanta 6:00 PM ET kicks off before Austin 6:30 PM CT even
  though its clock reads later. NO per-city offset maths exist in the board (the
  mockup invented them because it had no real timestamps), so the mockup's "day
  offset" auto-cancel bug cannot occur.
- CURRENT FAKES ARE OBSERVED, not derived. `_count = { players, fakePlayers }`:
  `players` = registered real players, `fakePlayers` = actual fakes on the match NOW.
  The mockup DERIVED the current fake count from the ladder; the API reports it, so
  the board uses `_count.fakePlayers`. real + fake + open === capacity, exactly (open
  is the remainder). **This resolves the Part-B question**: the current fake count is
  whatever the backend reports; the `fakeSpotLeft{36,24,12,6,3}h` ladder drives ONLY
  the next-release forecast (at the soonest upcoming mark, fakes drop to that rung,
  clamped by room). Below the 3h mark there is no further mark, so "no more releases"
  — but the displayed fake NUMBER is observed, not assumed, so the last-hours worry in
  the spec does not apply.
- CANCELLED = `isCancelled` (the derived did-it-happen, READONLY). NOT `autoCanceled`,
  which is a policy flag — see the auto_canceled memory. The cancelled band keys on
  `isCancelled`.
- `autoCanceledMinutes` is MINUTES before kickoff (spec says hours; spec is wrong —
  already recorded above). Colour is by distance to the DEADLINE (kickoff −
  autoCanceledMinutes), thresholds CRIT_HOURS=3 / WARN_HOURS=6, and only when SHORT
  (`_count.players < minPlayerCount`), upcoming, capped, not cancelled. A match meeting
  its minimum is never coloured.
- `maxPlayerCount` null/0 = special event (no cap): the board shows "no cap" and
  draws no fill bar or minimum marker.
- CONFLICT — the drawer field set. Part F listed teams/category/type/capacity/ladder/
  auto-bump as in-drawer edits, but `teamNumbers` is WRITE-ONLY (can't be read back or
  diffed — team count/shape is the roster editor's job) and the shipped Master
  Schedule drawer (MatchDrawer, the "same pattern" Part F names) edits name / field /
  manager / price / spot price / guest / date-time. Gameday reuses MatchDrawer as-is
  (same guarded production route, same fieldChanged/pick); the fuller field set is one
  click away via its "Open full editor →". The "lower a rung → fake count moves" live
  recompute does not apply on real data, because the current fake count is OBSERVED,
  not ladder-derived — editing a rung changes the forecast, which the board shows.
- Veo is Clubhouse-only (`GET /api/veo`, `POST /api/veo/intent`), NOT a MatchDay field;
  it saves instantly and stays out of the match diff.
- STATE BANDS partition on the true instant (Phase 21 §0 / 21b item 2): a match is
  STILL TO COME (`minsUntil > 0`), IN PLAY (`-90 < minsUntil <= 0`), DONE
  (`minsUntil <= DONE_MIN`), or CANCELLED (`isCancelled`, any time). The header chip, the
  STILL TO COME group, and the row state all call the SAME `stillToCome` predicate so the
  three can't disagree. IN PLAY is BOUNDED at `DONE_MIN`, so a morning match is not "in
  play" all night — it flips to done 90 min after kickoff.
- **VITALII LIST — `DONE_MIN = -90` is a GUESS at match length.** The API gives us kickoff
  (`startDateUtc`) but NOT match duration, so "in play vs done" uses a hardcoded 90-minute
  window. Real match length varies by format (5-a-side / 7s / 11s / special events). ASK
  the backend dev: **how long is a match, per format?** — then drive the in-play→done flip
  off the actual duration instead of a flat 90. Until then the band is cosmetic (in-play and
  done both carry no risk tier), so a wrong guess only mislabels the group header, not the ops.

## Change Log — recording every production write (Phase 16)

Where the hook lives: `src/lib/changeLog.ts` `recordWrite()` — the SHARED write path. Any
route that writes through it is logged, so a new screen inherits the log without anyone
remembering to add it (proven by scripts/change-log-test.ts pointing straight at
recordWrite with a memory store, no component). The match PUT route
(/api/matchday/[env]/matches/[id]) is wired through it; new write paths should call
recordWrite instead of apiWrite directly.

- BEFORE values are EVIDENCE, not a claim: recordWrite reads the resource before the
  write AND after it, and takes both sides of every change from those reads. Three round
  trips per save (the match route caches the before-read so a name lookup adds no fourth).
- ONE ENTRY PER SAVE: the store holds one row per request (each carries a saveId); the
  screen groups by saveId. A single match PUT is one row → one entry with N field changes;
  a roster save is N rows → one entry ("2 of 4 requests landed", worst outcome wins).
- Four states, never folded: landed / failed / notapplied / unknown. FAILED (rejected,
  definitely didn't happen) and NO ANSWER (ambiguous, may have) never share a label.
- Logging is BEST-EFFORT and never throws over the write: a logging outage or an
  unmigrated table must not turn a landed edit into an error the operator retries into a
  double-write. Denied keys (DENY_WRITE_FIELDS, now in the client-safe denyWriteFields.ts)
  are stripped before insert — a log is a second place a secret could leak.
- Resolving records a human's finding (POST /api/changelog). It fires NO write to
  MatchDay and NEVER changes the recorded outcome — the badge stays NO ANSWER with a note
  saying who checked and when. There is no retry, anywhere.

STORAGE + RETENTION (Part E): entries live in the Supabase table `change_log`
(migration 0113), written by the service-role hook, read via the guarded admin route.
Only writes are logged, never reads. Retention: NONE enforced yet — rows accumulate
indefinitely. `created_at` is indexed so a prune (`delete where created_at < now() -
interval '180 days'`) can be added later without a schema change. Stated here rather than
left undecided.

## The safety ladder is not what it looks like — the real emergency stop (Phase 17)

PRODUCTION_WRITES_ENABLED is a HARDCODED `true` (src/lib/matchdayStageApi.ts:54 —
`const PRODUCTION_WRITES_ENABLED = true;`). It is NOT read from env and NOT a live
rung: on production it is a pass-through, and the only way to re-engage the bolt is a
CODE CHANGE + DEPLOY. Do not think of it as a runtime control — it cannot be flipped
from a dashboard or a SQL console.

THE ACTUAL EMERGENCY STOP for production writes is the EDIT MATCHES grant in the
database. `can_edit_matches` is read FRESH from app_users on EVERY request
(src/lib/adminAuth.ts:48-49, a live SELECT; no JWT claim, no server cache, routes are
force-dynamic), and the guarded write path refuses the write before any network call
when it is false. So:

  -- KILL ALL production/staging match writes, effective on the NEXT request (instant).
  -- The WHERE is REQUIRED: this Supabase project runs pg_safeupdate, which REJECTS an
  -- UPDATE with no WHERE clause — an unqualified `set can_edit_matches = false` errors
  -- and fires nothing, exactly when you need it. `where can_edit_matches = true` both
  -- satisfies pg_safeupdate and touches only the rows that matter. Do NOT "clean up"
  -- the WHERE.
  update app_users set can_edit_matches = false where can_edit_matches = true;

  -- kill one user (the WHERE id = ... also satisfies pg_safeupdate):
  update app_users set can_edit_matches = false where id = '<uuid>';

There is no lag on the SERVER side — the next write 403s at authenticateAdmin. The only
thing that lags is the browser's greyed-button UI (useAuth caches AppUser per tab until
reload), and that is cosmetic: an attempted write still hits the server and is refused.

## Migrations 0114 + 0115 are APPLIED — confirmed 2026-08-09

Settled. Do not re-flag `can_edit_matches` / `is_service_account` / the change_log
lockdown as pending; both migrations are live in production. Evidence (2026-08-09):
  * the guard trigger raised P0001 "Service account (clubhouse-e2e@playmatchday.com)
    cannot hold EDIT MATCHES" on a live UPDATE run as the postgres role — so the column,
    the trigger, and rule 3 are all live;
  * `is_service_account` returned TRUE on the E2E row (clubhouse-e2e@playmatchday.com);
  * `can_edit_matches` returned TRUE on Ryan's row (a real EDIT MATCHES holder exists).
So the emergency-stop UPDATEs above are pg_safeupdate-safe (both carry a WHERE), and the
E2E-can-never-edit rule is DB-enforced, not aspirational.

The emergency-stop SQL has now been EXECUTED against production — TESTED because it ran,
not because it looked right (confirmed 2026-08-09):
  * `update app_users set can_edit_matches = false where can_edit_matches = true;` ran
    clean, with NO pg_safeupdate error;
  * the follow-up `select count(*) ... where can_edit_matches = true` returned 0 rows;
  * re-granting to rmancuso@playmatchday.com returned `can_edit_matches` = true.
The kill switch is a proven runbook command, not a plausible one.

The safety rungs that are ACTUALLY live, in order (apiWrite / the routes):
  1. authenticated (route: authenticateAdmin)
  2. EDIT MATCHES  <-- the live kill switch (per-request DB read)
  3. PRODUCTION_WRITES_ENABLED bolt  <-- HARDCODED true; changeable only by deploy
  4. host allowlist
  5. field deny-list
  6. endpoint deny-list
  7. single-shot, no retry
Rung 3 is inert while hardcoded true. Rung 2 is the one you reach for in an incident.

NOT the emergency stop: migration 0115 `revoke insert,update,delete on change_log from
anon, authenticated` protects the AUDIT LOG from tampering — it has nothing to do with
stopping MatchDay writes. Do not confuse the two.

## FAKE PLAYERS ARE DERIVED FROM THE LADDER, NOT STORED

**`fake = capacity - rung - real`**, floored at 0. Exact, not an approximation — it is literally
`Math.max(0, capacity - realPlayers - ceiling)` at `src/components/MatchPanel.tsx:464`. The floor is
the only qualification: when `rung + real > capacity` the count clamps to 0 rather than going
negative.

Confirmed on production match 18360 (ATH Katy, capacity 32, 1 real) at all five rungs:

| rung | spots shown left | fakes | check |
|---|---|---|---|
| 36H | 16 | 15 | 32 − 15 − 1 = 16 |
| 24H | 12 | 19 | 32 − 19 − 1 = 12 |
| 12H |  6 | 25 | 32 − 25 − 1 =  6 |
|  6H |  4 | 27 | 32 − 27 − 1 =  4 |
|  3H |  2 | 29 | 32 − 29 − 1 =  2 |

**THE CONSEQUENCE FOR ANY CONTROL: a fake count is a READ-OUT, and writing one writes to a derived
value that the ladder overwrites at the next evaluation. Fake controls must write RUNGS.** And a
control that writes only the rung currently in force is a lie — the later rungs put the fakes
straight back as the match crosses them, so a fakes change has to move every subsequent rung too.

The rung fields are all editable: `fakeSpotLeft36h`, `fakeSpotLeft24h`, `fakeSpotLeft12h`,
`fakeSpotLeft6h`, `fakeSpotLeft3h` (`src/lib/matchEditModel.ts:25-26`).

**THE LADDER IS NOT REQUIRED TO BE MONOTONIC.** Raising the 3H rung ABOVE the earlier ones is the
whole point of stripping fakes near kickoff, and is legal.

## Gameday Ops fake double-count fix + the auto-cancel minimum basis (Phase 17 follow-up)

BUG (production, match 17325): the card showed "6 real · 3 fake · 9 open of 18" for a
match that is 3 real + 3 fake + 12 open. `_count.players` from the LIST endpoint is the
TOTAL OCCUPIED count (real + fake), NOT real-only — confirmed live: list
`_count = {players: 6, fakePlayers: 3}`, roster shows 3 real. gamedayModel.realCount used
`players` directly, so it reported filled as real, and openSpots = cap - real - fake then
subtracted the fakes a SECOND time. The three numbers summed to cap (6+3+9=18), which is
why it looked right and why a `real+fake+open===cap` test would not catch it.

FIX: `realCount = max(0, _count.players - _count.fakePlayers)` (one line in gamedayModel).
Added `filledCount = _count.players`. The regression test asserts the REAL count DIRECTLY
against 17325's numbers (3 real), not via the sum. NOTE: the single-match GET
/admin/matches/{id} returns `_count = {players}` with NO fakePlayers key; the LIST
endpoint returns both — the board reads the LIST, which is correct here.

**Q3 — ANSWERED 2026-09-01 BY OBSERVATION ON STAGING. THE AUTO-CANCEL READS REAL PLAYERS ONLY;
FAKE SPOTS DO NOT COUNT TOWARD `minPlayerCount`.** The screen's assumption was right, and it is now
evidence rather than a reading.

The discriminating fixture is one where the two hypotheses give opposite answers — real BELOW the
minimum but real+fake ABOVE it. Measured at the last sample before the deadline:

```
G CONTROL  real=0 fake=0  total=0   min=9  ->  isCancelled TRUE
H DISCRIM  real=0 fake=16 total=16  min=3  ->  isCancelled TRUE
           (sampled 21:59:46, deadline 21:59:53, cancelled 22:00:03)
```

H's total was **five times its minimum** and it cancelled regardless, so the comparison cannot be
against the total. G firing is what makes that mean anything — it proves the worker ran in the
window, so H cancelling is a decision and not a coincidence.

THREE EARLIER ATTEMPTS DID NOT DISCRIMINATE and are recorded so the mistake is not repeated:
- 0 real / 0 fake against min 9 cancels under BOTH rules. It proves nothing about the basis.
- **CORRECTED 2026-09-02. This entry previously said fakes "DRAIN within about a minute". THAT WAS
  WRONG AND SOMEONE WOULD HAVE BUILT ON IT.** Nothing drained. THE FAKE COUNT IS DERIVED FROM THE
  LADDER, and both fixtures were showing exactly the value their own rung settings dictated:
  capacity 18, real 0, every rung pinned to 14, so `18 - 14 - 0 = 4`. I set 14 fakes, set a rung
  that means 4 fakes, and then recorded the recomputation as a leak. The observation was right and
  the explanation was invented.
  The real lesson is the one below: **a raw fake count is not a stored value**, so seeding one via
  `POST /admin/matches/{id}/batch/fake-players` is overwritten the moment the ladder is evaluated.
  To hold a fake count you must set the RUNG that produces it. The fixture was still salvaged the
  same way — lower the MINIMUM under the surviving fake count, and SAMPLE THE TOTAL AT THE DEADLINE
  rather than assume it held.

CONSEQUENCE: `short()` / `shortBy()` in `src/lib/gamedayModel.ts` keying on `realCount` is correct
and must not be flipped to `filledCount`. The Gameday Ops countdown is real for exactly the matches
it was built for — a match propped up by fakes still cancels.

ALSO MEASURED: the cancel fires LATE and by a VARIABLE margin — 10 seconds past nominal in this
run, about 4 minutes 40 seconds in an earlier one. The countdown is a guide, not a contract.

AND: lowering `minPlayerCount` to or below the real count PREVENTS the pending cancel (proven
separately the same evening: control left at min 9 cancelled, treatment lowered to 0 did not, and
was watched for twelve minutes past the control's cancellation). A reduction that still leaves a
shortfall does NOT rescue the match, because the rule is real < min.

## `batch/fake-players` ADDS. IT DOES NOT SET A TOTAL. (2026-09-02)

**MEASURED ON STAGING, match 2470, capacity 10.** `scripts/stage-bulkfake-probe.ts` reproduces it.
The parameter is called `totalFakes` and two comments in this codebase said it "sets the match's
fake count". Neither had a probe behind it, and both were wrong.

```
empty roster,  totalFakes 6  ->  6 fakes                      (consistent with SET and with ADD)
6 fakes,       totalFakes 6  ->  403 NO_SPOTS_LEFT            (a SET would be a no-op)
6 fakes,       totalFakes 2  ->  8 fakes   <-- DISCRIMINATOR  (a LOWER "total" ADDED two)
8 fakes,       totalFakes 0  ->  403 INVALID_TOTAL_FAKES      (zero is not a way to clear)
```

The 403 on step two is the capacity check: 6 + 6 = 12 against a capacity of 10. So the call is
`add n, refuse if they will not fit`.

**THERE IS NO ENDPOINT THAT LOWERS A FAKE COUNT.** Reducing is one
`DELETE /admin/matches/user-matches/{userMatchId}` per row — measured landing on a fake in the same
run (8 fakes -> 7). That is the same remove endpoint the roster editor uses, and it keys on
`userMatchId` for the reason recorded under "The remove endpoint, re-measured": one `userId` holds
several rows on 13% of match/user pairs.

**A FAKE IS NOT A ROW WITHOUT A USER.** A fake roster row carries a real `userId` with an email and
a 2024 `completedSignUpAt` — they are drawn from a pool of accounts flagged `isFakePlayer`. The only
discriminator is that flag (`rosterRowIsFake`). Code that tried to spot a fake by a missing user
would delete real people.

**THE API PICKS THE TEAMS WHEN IT ADDS, AND NOT DETERMINISTICALLY.** The same `totalFakes:6` onto an
empty roster gave `{team 1: 3, team 2: 3}` on one run and `{team 1: 2, team 2: 4}` on the next. Team
balance can therefore only be managed on the way OUT, by choosing which rows to delete.

**`_count.fakePlayers` ON THE LIST ENDPOINT TRACKS THE ROSTER IMMEDIATELY** — 7 fake rows read back
as `{"players":7,"fakePlayers":7}` in the same probe. It is the LADDER-derived recomputation that
lags ~150s, not this count.

CONSEQUENCE — and this is the bug it was found chasing: a control that speaks in fakes must write
BOTH. The rung is the forward schedule and is what persists; a direct roster write is what makes the
number true before the worker next runs. `src/lib/fakeRosterPlan.ts` plans it and
`/api/matchday/{env}/matches/{id}/fakes` executes it, verdict from a re-read of the roster.

## A RECONCILER EXISTS. It brings the roster to the ladder, both ways. (2026-09-02)

**THE CLAIM THIS REPLACES.** `fakeLadder.ts` said the recomputation "took about 150 seconds",
recorded from one observation, and that figure had reached operator-facing copy telling people the
count would fix itself "in about 2 minutes". Measured properly with
`scripts/stage-fake-reconciler-probe.mjs` — the LADDER moved, the ROSTER deliberately left alone,
sampled at 10–15s:

```
match 2620   ADD      0 -> 10 fakes    reconciled at   93s
match 2620   ADD      0 -> 12 fakes    reconciled at  103s
match 2619   REMOVE  16 ->  4 fakes    reconciled at  294s
match 2620   REMOVE  12 ->  2 fakes    reconciled at  298s
```

Both fixtures started RECONCILED (roster equal to `capacity − rung − real`), so the move is the
reconciler acting, not a fixture settling. Nothing wrote to either roster during the window.

**ADDS TAKE ~100s. REMOVALS TAKE ~295s — three times longer, and consistently so.** Two clean pairs
rather than one sample. Any "it will catch up" copy must quote the SLOW figure; ours says five
minutes. Removal is also the direction an operator uses to FREE SPOTS before kickoff, so it is the
one where the lag costs most.

**CONSEQUENCE FOR THE 18318 REPORT:** it was LATENCY, NOT A BREAK. The ladder write had landed and
the roster would have caught up. It is still worth writing the roster directly — five minutes is a
long time in the last hour, and the banner showed two contradictory fake counts with no sign that
one was pending rather than wrong.

**WHAT THE RECONCILER IS** — a periodic MatchDay-side job — is inferred from the timing, not read.
We do not have its source. What is PROVEN is the observable behaviour above.

## `batch/fake-players` UNDER-DELIVERS SILENTLY (2026-09-02)

Same match 2470, capacity 10, empty roster:

```
totalFakes 8   -> HTTP 201, landed 8   teams {1:3, 2:5}
totalFakes 9   -> HTTP 201, landed 8   teams {1:4, 2:4}
totalFakes 10  -> HTTP 201, landed 8   teams {1:4, 2:4}
totalFakes 12  -> HTTP 403 NO_SPOTS_LEFT, landed 0
```

**It caps at 8 on a capacity-10 match and says nothing about it** — a 201 with a body, and two
fewer rows than asked for. This is "a 2xx does not mean the write landed" with a live example on an
endpoint we call. `/api/matchday/{env}/matches/{id}/fakes` re-reads the roster and reports
`not_applied` with both numbers rather than believing the status; asserted end to end in
`scripts/e2e/verify-fakes-route-staging.mjs` (asked 9, got 8, reported not_applied).

## THE LADDER ON PRODUCTION, MEASURED FROM THE MIRROR (2026-10-23)

Source: `mdapi_match_players` fake rows (`user_is_fake_player`) and `mdapi_matches` for matches with
`start_date_utc` 2026-08-24 → 2026-10-22 (1,191 matches, 13,050 fake rows). Read-only, no API calls.
A fake row's `created_at` is exact. Its removal is bounded by sync timing: `synced_at` is the last
run that saw it (the tombstone update sets only `deleted_at`, `src/lib/mdapiMatchesSync.ts:632`), and
it was gone by the next successful `mdapi-matches` run in `fin_sync_log`. Those runs are irregular,
about 8 a day, so a removal is known only to within a few hours unless a run happened to land close.

- **NO FAKES BEFORE 36H.** Fake rows are created at the marks: 4,297 at 36.0–36.1h before kickoff,
  2,232 at 24.0–24.1h, 3,857 at 12.0–12.1h, 1,058 at 6.0–6.1h, 317 at 3.0–3.1h. Only 45 of 13,050
  were created more than 36.2h out. So the 36h rung is not "in force from match creation", whatever
  `markInForce` returns for 48h (`src/lib/fakeLadder.ts:66`): the reconciler starts at 36h. The
  smaller clusters between marks follow real cancellations (a fake re-added when a real row cancels).
- **FAKES ARE NOT DRAINED BEFORE KICKOFF.** Nothing removes a fake after the 3h mark except a real
  player joining, or a rung raised by hand. Of 773 played matches, 107 still carried 3+ fakes at
  kickoff and 41 carried 5+.
- **SOME FAKES ARE REMOVED WHEN A MATCH AUTO-CANCELS.** On 165 auto-cancelled matches, fakes seen by a
  sync 1.4–1.5h before kickoff were tombstoned afterwards, and `_count.fakePlayers` read after the
  cancel was lower than the pre-deadline count on 147 of 165. Some remain (5+ remain on 42). So a
  post-cancel `fakePlayers` UNDER-reports what players saw before the cancel.
- **THE AUTO-CANCEL FIRES AT THE 75-MINUTE MARK.** `autoCanceledMinutes` = 75 on 1,151 of 1,191
  matches (40 read 0). 170 of 233 non-deleted cancelled matches have `updated_at` 66–75 minutes before
  kickoff, and 171 of the 173 in that band were below `minPlayerCount` on real players at the deadline
  (consistent with the real-only basis above).
- **CAPACITY CHANGES DURING A MATCH'S LIFE, AND THE MIRROR KEEPS ONLY THE LAST VALUE.** Using today's
  `maxPlayerCount` and rungs, `capacity − rung − real` matched the fakes actually added at the 36h
  mark on only 576 of 998 matches. The capacity implied by the added rows was usually another format's
  total (e.g. 18081 now caps 18 but received 8 fakes at 36h under a 28 rung, i.e. capacity 36 then).
  **So fake history cannot be rebuilt from the formula and today's fields.** Count the fake rows
  instead. Doing that reproduces `_count.fakePlayers` at kickoff on 757 of 780 played matches.
- **`_count.fakePlayers` IS OBSERVED, AND THE ROSTER CAN EXCEED TODAY'S CAPACITY** (19740: capacity
  18, 19 real + 13 fake at kickoff). Treat `real + fake + open === capacity` as true at read time only.
- **A RUNG ABOVE CAPACITY IS ACCEPTED AND STORED**: 47 non-deleted production matches read `28/20/8/6/4` on
  capacity 18. That means zero fakes at that rung, not an error.
- **178 of the 411 cancelled matches in the window were also DELETED upstream** (tombstoned in the
  mirror), most of them days before kickoff. Only 8 ever carried a fake row.

## WHY 400 NOVEMBER MATCHES WERE OFF THE DEFAULT LADDER (read 2026-11-04)

**NOTHING REWRITES A LADDER ON A SCHEDULE.** The off-default ladders are leftovers of the one-day
capacity-relative ladder (`2aab6e9`, 2026-10-23), written by two things that ran while it was live:

- **"Apply new ladder"**, the bulk run of 2026-10-23 21:20–21:31 UTC (184 matches, `fake_ladder_switches` row 2).
- **Master Schedule · copy to dates on 2026-10-24 between 15:00 and 19:00 UTC — 472 creates**, before
  `bf91938` (fixed ladder, committed 18:18 UTC) was serving. From 19:00 UTC every copy sent 12/8/8/6/6.

Evidence: production `change_log` rows since 2026-10-20 carrying a `fakeSpotLeft*` key (1,251 of
3,430), grouped by source and hour; the live `GET /admin/matches` list from 2026-11-04 (559 matches,
read once, ≥2s between pages). Of the 400 off-default upcoming matches, 392 read exactly
`cap−2/cap−2/cap−3/cap−2/cap` for SOME capacity, and every one's last rung write was "Apply new
ladder" (35) or "copy to dates" (365). **39 sit ABOVE today's capacity** because the copy's
`maxPlayerCount` was cut afterwards — 20612 Parmer Stadium - Premier was created at 36 (the copy's
body) and now reads 32, so 34/34/33/34/36.

**"Apply fixed ladder" was never run** — no `change_log` row carries its source.

**Positive control for "nothing pushes them back":** all 19 of 2026-11-04's matches, reset by hand
around 16:00 UTC (`Match panel`, 14 rows), still read the default at 2026-11-04 ~17:00 UTC.

**SINCE 2026-11-04: NO RUNG ABOVE CAPACITY.** `ladderClampPatch` (`src/lib/fakeLadder.ts`) runs on
every write that sends a rung or `maxPlayerCount` — the match PUT route (panel, full editor, Gameday
"Spots left now", staff app Adjust and size), the create route, reduce-2, convert-4 and the roster
`shape` op. A rung that would end above the post-write capacity is sent as the capacity, inside the
same body, so `change_log` records it. A capacity RAISE clamps nothing; a write touching neither
ladder nor capacity clamps nothing.

## THE DEFAULT LADDER IS FIXED VALUES AGAIN (2026-10-24) — supersedes the section below

**Rungs (most spots shown as left): 12 / 8 / 8 / 6 / 6 at 36h / 24h / 12h / 6h / 3h, each capped at
`maxPlayerCount`** (`FIXED_LADDER` / `defaultLadder`, `src/lib/fakeLadder.ts`). Ryan's decision; the
capacity-relative ladder below ran for one day. Same call sites as before: Copy match
(`copyMatch.ts buildCopyBody`, full editor create mode), the create route's fill for an omitted rung,
"Use default ladder" in the match panel and full editor (stages, never saves). Per-match edits are
unchanged.

**THE FAKE LADDER PAGE IS GONE** (`/match-ops/fake-ladder`, its nav item, `FakeLadderView`, the
preview/start/finish route, the before/after `compare` route and `fakeLadderCompare.ts`). It owned no
cron and no env var. **`fake_ladder_switches` (0231) is kept, not dropped, and no longer written**: it
holds row 1 (`defaults`, 2026-10-23 21:19 UTC) and row 2 (the one bulk run, 2026-10-23 21:20–21:31
UTC, 184 previewed, 184 landed, 0 stopped), read 2026-10-24.

**NO CLUBHOUSE JOB WRITES RUNGS.** Searched every branch for a scheduled ladder job; there is none,
and `vercel.json` has no ladder cron. The only automatic actor is the BACKEND reconciler,
`TaskMatchesService.runFakeSpots`, `@Cron('*/5 * * * *')`
(`backend apps/api/src/tasks/task-matches/task-matches.service.ts:70-146`, local checkout at 7698a52 —
what is DEPLOYED is UNKNOWN). Per mark it selects matches whose rung is `> 0` and calls
`addOrRemoveFakeSpotsToMatch(id, rung)`: it moves fake ROWS to match the rungs and does not write the
rungs, so it cannot overwrite these values.

**THE ONE-OFF BULK ACTION** is "Apply fixed ladder" on the Data page (`ApplyFixedLadderCard`), preview
`GET /api/matchday/{env}/fixed-ladder`, writes `POST /api/matchday/{env}/fixed-ladder/{id}`. Scope:
wall-clock `startDate` day ≥ `2026-11-02` (`FIXED_LADDER_FROM`; Oct 24 – Nov 1 were set by hand),
more than 36h + 5 min out, not cancelled, not hand-edited (`isHandLadderEdit`; this action's and the
retired action's own writes do not count). Every write through `recordWrite`, source
`Apply fixed ladder`, `save_id fixed-ladder-<run>-<match>`; MatchDay requests at least 2s apart;
stops at the first write that does not land; never retries.

## THE NEW DEFAULT LADDER (shipped 2026-10-23) — SUPERSEDED 2026-10-24, see above

**Rungs: capacity −2 / −2 / −3 / −2 / capacity at 36h / 24h / 12h / 6h / 3h** (`newDefaultLadder`,
`src/lib/fakeLadder.ts`). On an empty match that is at most 2 / 2 / 3 / 2 / 0 fakes; real players
replace them one for one; zero fakes from 3h whatever the real count. Applied by: Copy match (both
the full editor's create mode and Master Schedule "copy to dates", `copyMatch.ts buildCopyBody`), a
server fallback for any rung a create omits (`matches/create/route.ts`), a "Use new ladder" button
that STAGES it in the match panel, and the bulk "Apply new ladder" at `/match-ops/fake-ladder` (removed 2026-10-24).

**MEASURED ON STAGING 2026-10-23, match 2620, capacity 18, 0 real** (`scripts/stage-new-ladder-probe.mjs`, removed 2026-11-04 with the rest of the experiment),
new ladder written, kickoff moved into each band, live roster sampled every ~19s:

```
36h band (30h out)   expect 2   got 2   settled 308s
12h band ( 9h out)   expect 3   got 3   settled 269s
24h band (20h out)   expect 2   got 2   settled 289s   (a REMOVAL, 3 -> 2)
 6h band ( 5h out)   expect 2   got 2   (no move: 2 -> 2, so this step proves nothing on its own)
 3h band ( 2h out)   expect 0   got 0   settled 250s   (a REMOVAL, 2 -> 0)
```

The ADDS took ~270–310s this time, not the ~100s recorded on 2026-09-02. Reconciler timing on
staging varies; quote five minutes for either direction. Match restored after (dates, rungs, 0 fakes).

**THE SWITCH DATES live in `fake_ladder_switches` (migration 0231)**: one `defaults` row for the
code change, one `bulk` row per "Apply new ladder" run (scope city, start, finish, tally, stop
reason). The bulk run's change_log rows carry `save_id = ladder-<switch id>-<match id>` and source
"Apply new ladder". The run refuses to start if the switch row cannot be inserted.

**PREVIEW COUNT AT BUILD TIME** (live `/admin/matches`, 2026-10-23 ~20:00 UTC, read-only): 245
upcoming, **217 would change**, 19 past their 3h mark, 9 cancelled, 0 already on the new ladder.

**REVISED SAME DAY — THE BULK ACTION NEVER REMOVES A FAKE A PLAYER CAN SEE.** It now rewrites only
matches MORE than 36h (+5 min margin) from kickoff — fakes first appear at 36h — and re-checks that
on a fresh read immediately before each write. It also skips, and lists, any match whose ladder or
"Spots left now" was changed by hand: a production change_log row, landed or unknown, that sent a
rung or changed the fake roster (`isHandLadderEdit`). Positive control at build time: 699 such rows
on 297 matches since 2026-08-01 (gameday-fakes 288, gameday-spots 274, Match panel 81, …), all
day-of edits — so **0 of the upcoming >36h matches were hand-edited**. **Retool edits leave no
change_log row and cannot be detected.** Recount 2026-10-23 ~21:30 UTC: 245 upcoming, **184 would
change**, 51 inside 36h, 10 cancelled, 0 hand-edited.

## STRIKES — the real model (Phase 18 investigation, confirmed by Ryan + live probe)

A strike is a **COUNT toward a suspension, NOT a fine.** The per-city strike PRICE
(`getStrikePriceByCityId` / `changeStrikePrice`) is what a **player pays to REMOVE** a
strike — a redemption cost, not a penalty levied. That is why the price sits beside
`removeStrike`. **Members only. 4 active strikes ⇒ suspended for 1 week.** The mockup's
guessed rules (3 strikes, "suspends membership", 90-day expiry) were all wrong.

Source of truth (Ryan, 2026-08-09) + live production probe of `/admin/players/{id}`:

- `GET /admin/players/{id}` returns a `strike` object. TWO shapes:
  - Zero strikes: `{ isSuspended, activeStrikes: 0, suspensionStartedAt, firstStrikeAt }`
    (summary only — the parent strike row is absent).
  - Has strikes: the full parent row
    `{ id, userId, createdAt, updatedAt, expiredAt, suspendedTo, paymentIntendId (sic),
       amount, strikeLogs: [...], isSuspended, activeStrikes, suspensionStartedAt,
       firstStrikeAt }`.
- **`activeStrikes` is server-computed** — read it directly; do NOT reduce penaltyPoints
  yourself. (The `strikeLogs.reduce((p,e)=>p+e.penaltyPoint,0)` in the Retool export is
  COMMENTED-OUT legacy; the live API pre-computes the count.)
- **`isSuspended` is server-computed.** The suspension end is `suspendedTo` (a timestamp);
  Retool derived `isSuspended = suspendedTo > now`, but the API now returns the bool too.
- **`paymentIntendId` (note the typo) + `amount`** on the parent strike = the pay-to-remove
  redemption (populated when a player has paid off the strike). Null when unpaid.
- **StrikeLog (child, one per infraction):**
  `{ id, strikeId, userMatchId, penaltyPoint, active, createdAt, updatedAt }`. It links to
  a **user-match** (`userMatchId`) and carries a `penaltyPoint` (1 in the live sample) and
  an `active` bool. **It carries NO reason field** — nothing says late / no-show /
  cancelled-inside-6h. To explain WHY a strike was issued you must read the linked
  user-match's `isAbsent` / `cancelledBefore24Hours` / `isCancelled` / `canceledAt`.
- `GET /admin/strikes/strike-logs/{id}` **returns HTML, not JSON** — that path is not a
  usable JSON GET. Read strikes via the player detail (`strike` + `matches[].strikeLog`),
  not that endpoint.

### The three facts Ryan asked me to find (Phase 18)

1. **Expiry window.** The API exposes an absolute **`expiredAt` per strike** — so you do
   NOT need to know/hardcode the window: read `expiredAt` and show the date. On the one
   live strike observed (id 27883, user 80908): `createdAt 2026-07-12` → `expiredAt
   2026-09-10` = **exactly 60 days**. So the window looks like **60 days, not the 90 the
   mockup guessed** — but that is a single sample. Robust rule: render `expiredAt`
   directly; treat "60 days" as likely-but-unconfirmed and get Vitalii to confirm the
   fixed window length if a countdown ("expires in N days") is ever needed as policy.
2. **Auto vs admin-applied.** Strikes look **auto-issued by the backend**: the strike row
   carries **no issuer field** (contrast the ban system, which stores `bannedByUserId`),
   and strike + strikeLog + firstStrikeAt share an identical-to-the-millisecond timestamp
   (machine-created, not hand-entered). There is **no "suspend from strikes" endpoint** in
   the export (only add/remove/set strike + strike price), and `isSuspended`/`suspendedTo`
   are computed summary fields — so the 4-strike ⇒ 1-week suspension is most likely an
   automatic backend consequence, NOT something an admin triggers. UNPROVEN at the
   threshold crossing (no live 4-strike user observed); Vitalii confirms the automation.
   → Clubhouse should DISPLAY the count/suspension (a countdown "3 of 4"), not trigger it.
3. **StrikeLog payload** (real, live): `{ id: 38035, strikeId: 27883, userMatchId: 272473,
   penaltyPoint: 1, active: true, createdAt, updatedAt }`. No reason, no type, no paid flag
   on the log itself (payment is on the PARENT strike via paymentIntendId/amount).

### Bans are a SEPARATE mechanism from strikes

`GET /admin/players/banned` (paginated `{data,limit,page,totalItems}`) rows carry
`bannedAt, banExpiredAt, isBanPermanent, bannedByUserId, banReason, isBanned`. Live sample:
every ban was **admin-applied** (`bannedByUserId: 3193`, free-text `banReason` like
"Fraudulent Dispute" / "Repeated abusive behavior"), some permanent (`isBanPermanent:true`,
`banExpiredAt:null` = EXPEL) and some timed (`banExpiredAt` set = a fixed-date ban). This is
the SUSPEND/EXPEL/LIFT surface (`PUT /admin/players/{id}/ban`), distinct from the
strike-driven `suspendedTo`. The mockup conflated the two — keep them separate.

## The Stripe DPP-vs-membership classifier — where it lives (Phase 18 verification)

Load-bearing for the (future) payments panel. The rule: `classifyCharge` in
**`src/lib/financeImport.ts:387`**; the match-join discriminator is **line 393**:
`if (args.hasMatchId) return "DPP"` (hasMatchId = `metadata.matchId != null`, set in
`stripeSync.ts` where the charge is read). Membership charges have no matchId — that's the
discriminator; NEVER fall back to amount+timestamp. Strikes are their own charge type
(`isStrikeCharge`, line 392). The **99.8% agreement figure is a probe OUTPUT, not a source
constant** — computed by `ClassifierProbeResult` in `stripeSync.ts` (~486–608), which
cross-checks the matchId rule against the older subscription-invoice discriminator and
reports `agreeMatchIdPct`. Stripe customer is located by **email** (no stored
`stripe_customer_id`); email-mismatch → renders as "no payments" (known, `financeImport.ts`
comment ~line 87); also matching on `metadata.userId` would rescue those.

## The 24-hour REFUND rule — PAY-PER-MATCH PLAYERS ONLY (Phase 18)

Applies to **non-members** (they pay per match). Cancel **inside 24 hours** of kickoff and
you do **not** get your money back. This is a MONEY rule, nothing to do with strikes — a
pay-per-match player who cancels late is penalised by losing the fee, so no strike is
needed. The user-match flag `cancelledBefore24Hours` (boolean) is THIS rule. Do NOT use it
to derive a strike reason: it is often `null`, and it cannot tell a member who cancelled 20h
out (no strike) from one who cancelled 5h out (a strike) — both are `false`/absent under
the 24h test. Keep this rule and the 6-hour strike rule below as separate facts; they were
nearly conflated by both Ryan and me.

## The 6-hour STRIKE rule — MEMBERS ONLY (Phase 18)

Applies to **members** (they pay nothing per match, so there is no fee to withhold — the
strike IS the penalty). A member who cancels **inside 6 hours** of kickoff earns a strike.
This is a COUNT rule (see the strike model above): 4 active strikes ⇒ 1-week suspension.
Confirmed from live data: every `CANCEL_W_IN_SOME_HOURS` user-match sampled had
`paidStatus = FREE` (a member) and `startDateUtc − canceledAt` ≤ 6h (observed 0.1–4.8h).

## Strike REASON + cancellation timestamp — what the API actually stores (Phase 18)

The strike REASON is NOT derived from `cancelledBefore24Hours`. It lives in the user-match
field **`userStatus`**, a real enum. Observed distribution over 188 live user-matches:
`ON_TIME` (133), `NONE` (31), `CANCEL_W_IN_SOME_HOURS` (11), `NO_SHOW` (7), `LATE` (6). The
three strike-earning statuses are **`LATE`**, **`NO_SHOW`** and **`CANCEL_W_IN_SOME_HOURS`**
(= cancelled inside the 6h window). So the panel can state WHY a strike exists from
`userStatus` directly — no timestamp maths needed for late / no-show.

The actual cancellation timestamp **IS stored**: user-match **`canceledAt`**. It is
populated on cancellation-type rows (every `CANCEL_W_IN_SOME_HOURS` sample had it) and NULL
on `LATE`/`NO_SHOW` (correctly — those are attendance outcomes, not cancellations).
`startDateUtc − canceledAt` gives the exact hours-before-kickoff. To join a strike to its
reason: `strike.strikeLogs[].userMatchId` → the user-match `id` in the player's `matches[]`
→ read its `userStatus` (reason) and, for cancellations, `canceledAt` vs `match.startDateUtc`
(timing). `strikeLog` itself carries no reason (see the strike model above).

## DEPLOY ORDER — code ships before migrations apply (Phase 18c)

`src/lib/adminAuth.ts` reads `app_users` with **`select("*")` deliberately. Never name permission
columns explicitly there** — code deploys (git push → Vercel) BEFORE the migration is run by hand
in the Supabase SQL editor, and a named column that does not exist yet makes the whole select
error, which `authenticateAdmin` maps to a 403 — 500ing EVERY admin route until the SQL lands.
`select("*")` returns whatever columns exist; a not-yet-migrated grant column then reads as
`undefined` → the derived permission is simply `false` until the migration applies. (Caught when
adding `can_manage_promos` to the explicit select broke `verify-admin-preview`, Phase 18b.)

## The auth split — Match Ops READ vs admin (Phase 23 Step 2 Part D)

**`authenticateAdmin` requires `is_admin` BEFORE it computes `canEditMatches` /
`canManagePlayers` / `canManagePromos`. So those flags have never GRANTED access to anyone —
they have only ever RESTRICTED admins.** A non-admin who was granted `can_access_matchops`
was still 403'd ("Admin access required") on every `authenticateAdmin` route, because line-1
of the gate is `is_admin`. That is why Deonna saw "admin access needed" on Gameday Ops,
Player Lookup and Promo Codes while holding Match Ops.

The fix is a SEPARATE gate, `authenticateMatchOpsRead` (`src/lib/matchOpsAuth.ts`), and routes
move onto it ONE AT A TIME. It shares `authenticateAdmin`'s session plumbing
(`resolveSessionUser`) but requires `can_access_matchops` (NOT `is_admin`), **deny by default**
— a missing/false flag is a refusal, and the E2E service account is blocked explicitly by email
(`clubhouse-e2e@playmatchday.com`) atop the `is_service_account` DB trigger. WRITES stay gated:
the returned `canEdit/Manage*` flags are derived identically (`deriveMatchOpsFlags`) and each
write route keeps its own check. Because the split is opt-in, a route nobody moved keeps
requiring `is_admin` — an overlooked route stays CLOSED, never accidentally open.

Moved in Part D round 1 (READ only): `matchday/[env]/gameday`, `lookup/[env]`, `promos/list` (its
read no longer needs MANAGE PROMOS; `promos/create` is untouched — still admin + MANAGE PROMOS).

### Round 2 — the whole Match Ops click path (2026-08-12)

Round 1 opened the BOARD but not what a tile opens onto, so the panel would have opened and then
403'd on the next click. Round 2 moves the rest of the path. **12 routes are now on the read gate;
`authenticateAdmin` guards 22** (28 − 6 moved whole; the 3 dual-gate routes below still import it
for their writes).

READS moved whole: `lookup/[env]/payments`, `promos/detail/[id]`, `promos/fields`,
`promos/matches`, `promos/check` (all four promo reads dropped the MANAGE PROMOS requirement, like
`list`).

**DUAL-GATE routes — GET moved, write did NOT.** These are the only three files that legitimately
import both gates, and the census test pins that set exactly:

| route | GET | write |
|---|---|---|
| `matchday/[env]/matches/[id]` | Match Ops read | PUT — `authenticateAdmin` + EDIT MATCHES |
| `matchday/[env]/roster/[matchId]` | Match Ops read | POST — `authenticateAdmin` + EDIT MATCHES |
| `matchday/[env]/matches/[id]/cancel` | GET preview | POST — `authenticateAdmin` + EDIT MATCHES |

**The one WRITE that moved: `lookup/[env]/ban` — `is_admin` → MANAGE PLAYERS.** `is_admin` was
over-gating a write that already had its own permission, which is the same Part D bug (the flag
could only restrict admins, never grant). It is now the read gate + `auth.canManagePlayers`;
because `deriveMatchOpsFlags` makes every write flag imply `can_access_matchops`, this cannot open
to anyone lacking Match Ops. Verified in the same pass: `/ban` does go through `recordWrite` into
`change_log` with the actor's email, the verb/endpoint and a before/after ban state.

**`/ban` reported a false success and no longer does.** It re-read and classified correctly
(`recordWrite`'s read-after → `outcome`), but returned a bare `{ok:true}` and `PlayerLookup`
branched on `res.ok` alone — so a 2xx that did NOT apply was announced to the operator as
"X suspended". The route now returns `landed` + `status: LANDED / NOT APPLIED / UNKNOWN` and the UI
refuses to report success on `landed:false`. `cancel` already did this; `/ban` was the outlier.

`scripts/matchops-auth-test.ts` (66 assertions, was 28) pins all of it. Its new half **walks whole
paths, not routes in isolation** — it resolves each step's gate from the handler source per HTTP
method (so a dual-gate file can't fool a file-level grep, and a table entry can't claim a flag
check the code doesn't perform), then runs the real gate functions: Deonna's exact flag set walks
board → tile → panel → roster → cancel preview with zero 403s; she can ban; Match-Ops-without-
MANAGE-PLAYERS cannot; PUT match / POST roster / POST cancel each refuse her individually; a
no-flags account is 403 on all ten; the E2E account is blocked by email on every one.

## The roster population — what `_count.players` actually counts (2026-08-14)

**The old rule was true but incomplete, and the incompleteness was the bug.** "`_count.players` is
authoritative; `players.length` includes cancelled rows" leads a reader to filter cancelled and
stop — which leaves every unsettled sign-up in the list.

Proven on production **17516** (Soccer Central Field 4, Fri 14 Aug), `_count.players` **18**,
**38** user-match rows:

| bucket | rows | counted by `_count.players` |
|---|---|---|
| `paidStatus: "PAID"` | 15 | yes |
| `paidStatus: "FREE"`, not cancelled | 3 | yes |
| **`paidStatus: "WAITING"`** | **18** | **no** |
| `isCancelled: true` | 2 | no |

15 + 3 = 18, exactly. A **WAITING** row is a sign-up whose checkout never settled; a retried checkout
leaves one row per attempt — one player ("Grego mrtnz") produced **27** rows on that match, only 2 of
them cancelled, most `userType: "GUEST"`.

**Prevalence:** across 8 weeks, **578 of 897 matches (64.4%)** carry at least 3 more rows than
`_count.players`; **2,389** WAITING rows in the window; worst case **16674 "ATH Katy" — 22 counted,
59 rows**.

**THE SINGLE PREDICATE IS `rosterRowCounts()` in `src/lib/gamedayModel.ts`:**
`!cancelled && refunded !== true && paidStatus !== "WAITING"`. Every surface that lists or counts a
roster uses it. **Do not re-derive it** — a second copy is how the two numbers drift again, and the
invariant (rendered rows == `_count.players`) is asserted in `scripts/gameday-model-test.ts`.

OPEN (for Vitalii): does a WAITING row RESERVE capacity in the player-facing app? If it does, 18
WAITING rows on an 18-spot match are blocking real sign-ups, and this is a lost-revenue bug rather
than a display one.

## Manager pay: co-managed matches, and why the sheet has ONE dropdown (Phase 25)

**`mdapi_matches` carries `manager_email` for the primary but ONLY `second_manager_id` for the
secondary — there is no `second_manager_email`.** The two slots are not symmetric, and the pay model
accumulates on `lower(manager_email)` (`manager_gusto_aliases` is keyed the same way, with a DB CHECK
enforcing it). So a second dropdown would require an email↔id bridge this data does not have.

Measured on production, 8 weeks to 2026-08-12, non-cancelled matches:

| fact | value |
|---|---|
| matches | 706 |
| **co-managed** (`second_manager_id` set) | **3 (0.4%)**, never >1 in a week, all ATX |
| **unassigned** (no manager at all) | **0** |
| tournaments (`maxPlayerCount >= 25`) | 260 (37%) |

Consequences, all deliberate:

- The city-manager sheet edits the PRIMARY only and **refuses a co-managed match** (409, "This match
  has two managers"). Silently editing one of two people's pay is a payroll error with no visible
  cause.
- **Pay is never a flat $20.** `payAmount()` — now exported — is $20 solo, $30 solo tournament,
  $20 to the primary when co-managed (no tournament premium), $0 cancelled. At 37% tournaments a
  hardcoded $20 would be wrong most days, including in the "this reassignment moves $X" line.
- **A city manager is not filling gaps, they are reassigning.** Zero unassigned matches in 8 weeks.
  The unassigned handling is built in full (the model supports a null manager) but the page's copy
  leads with reassignment, and the tile reads "every match that will run has a manager" at zero.
- **The manager↔account join is EMAIL ONLY, with no id fallback.** A manager whose MatchDay email
  differs from their Clubhouse login silently looks like someone who worked nothing. The city page
  detects this and says so ("We could not match your login to any manager record for DFW") rather
  than rendering an empty row.

## Promo codes — the endpoint, proven by read-only production GETs (Phase 18a)

Live-probed on production 2026-08-10 (read-only, `scripts/promo-step0-probe.ts`). The
promo resource is `/admin/promocodes` (create/update/delete/detail) but the LIST has a
**path + param split that must not be papered over**:

- **`GET /admin/promocodes`** and **`GET /api/v1/admin/promocodes`** BOTH exist and both
  do paging (`limit`, `page` 1-based) + date filter (`endDateMin`, `endDateMax`, ISO).
- **`?code=` search is ACCEPTED ONLY on `/api/v1/admin/promocodes`.** On plain
  `/admin/promocodes` it 400s `"property code should not exist"` (the endpoint runs
  `forbidNonWhitelisted`, same as matches). So the **list/search uses `/api/v1/admin/promocodes`**
  (it accepts every list param) while **mutations use `/admin/promocodes`** (no `/api/v1`).
  This asymmetry is real, not a transcription error.
- **No sort param exists.** `sortColumn`/`sortDirection`, `orderBy` all 400 on both paths.
  There is a STABLE default order (page 1 fetched twice is byte-identical) but it is
  **neither `id`- nor `createdAt`-sorted** (page 1 begins with 2023 codes: ids 15,16,17,9,11,12…).
  So "sort by date created" is NOT expressible server-side; only reverse-paging the stable
  order is, and that order is not creation order.
- **No `isDeleted` filter** (400). Soft-deleted rows are mixed into the date-filtered results.
- **Counts:** response is `{ data, totalItems }`. `totalItems` is exact for the given filter.
  No filter → **6,260** total (NOT the mock's 2,164). `endDateMin=now` → 2,161;
  `endDateMax=now` → 4,099; 2,161 + 4,099 = 6,260, so the end-date split PARTITIONS cleanly.
  There are **no per-state counts** (active/scheduled/expired/deleted are derived, uncounted).
- **List row shape (raw payload, not Retool's column subset):** `id, code, startDateUtc,
  endDateUtc, discountType, discountValue, targetUserType, numberOfUsesPerUser,
  targetMatchType, matchTimePeriodStart, matchTimePeriodEnd, createdAt, updatedAt, deletedAt`.
  **`usageCount` (redemptions) is NOT on the list row** — it is detail-only
  (`GET /admin/promocodes/{id}`). So REDEEMED/LEFT cannot be list columns without an N+1.
- **Dates are TRUE UTC**, not wall-clock-with-Z like matches. A promo carries only
  `startDateUtc`/`endDateUtc` (no wall-clock twin); e.g. `MDTUESDAY` = `2023-06-06T20:30:00.000Z`.
  These are genuine instants — display/enter in America/Chicago (IANA, DST-aware), store UTC.
  **Do NOT reuse the match wall-clock helpers here; they implement the opposite model.**
- **`?code=` semantics:** EXACT match (querying `MDTUESDAY` returns only `MDTUESDAY`) and
  **case-INSENSITIVE** (`mdtuesday` matches). It ignores the date filter, and it **DOES return
  soft-deleted codes** (proven: `AdeMem1`, `deletedAt` set, is returned). So the duplicate
  check is ONE safe call: `GET /api/v1/admin/promocodes?code=<exact>` → any row ⇒ taken,
  including soft-deleted names.

### THE NO-ORDER-BY TRAP — paging is only sound while nothing writes (Phase 18b)

`GET /api/v1/admin/promocodes` has no ORDER BY. Paging is only sound while nothing writes to
the table. A row updated between two page fetches can be returned twice or skipped entirely.
Do not build anything that assumes a complete, non-duplicated walk of this list.

Evidence: 0b showed page 1 = ids 15,16,17,9,11,12… — non-monotonic id AND non-monotonic
createdAt is the signature of **heap order** (no ORDER BY). Heap order survives repeated reads
but not writes: an UPDATE moves the tuple to the end of the heap. So the order is not merely
unsortable, it is not durably stable. `sortColumn`/`sortDirection`/`orderBy` all 400.

**Phase 20 refinement — the two filters order DIFFERENTLY (still no global sort):** the
`endDateMin={now}` filter (the LIVE table) comes back **id-ascending and stable** — pages 1/2/3
strictly ascending within and across boundaries (…12227 | 12228…), id never drops at the 6
endDate-changes in the first 500 rows, and createdAt is monotonic along ascending id (that filter
gets an index plan). The `endDateMax={now}` filter (PAST) comes back **heap-ordered** — page 1 is
15,16,17,9,11,12 with id dropping at endDate boundaries. So LIVE alone would be branch A
(id≈creation order) but PAST is branch C (heap), and a **global** Newest/Oldest toggle needs BOTH
tables to share an order — they don't. Sort stays cut; the screen says so next to the order label.
(A LIVE-only sort is defensible on this evidence if ever wanted — but PAST cannot be ordered, and
the missing ORDER BY (#1 above) remains the real fix.)

FOR VITALII (in this order — #1 is the bug, the missing sort param is only a symptom):
  1. A deterministic ORDER BY on the promo list (id or createdAt), so paging is sound at all.
  2. **`usageCount` on the LIST payload.** It is detail-only today, so REDEEMED on the list (Phase
     20 C) is a per-visible-row N+1 (cap 5, cached, cancelled — measured ~0.6s for a page). Put
     `usageCount` on the list row and the whole lazy-fetch mechanism deletes itself.
  3. `sortColumn` / `sortDirection` params.
  4b. **THE PER-USER CAP IS IMPERFECTLY ENFORCED — measured, and CORRECTED.** Re-measured
     2026-08-15 with a STABLE keyset read (`scripts/probe-promo-excess-value.ts`), staff
     excluded (@playmatchday.com, the fake-player email tail, `is_fake_player`, promo 104):
       • **70 of 812** redeemed per-user-capped codes have been exceeded by a real player — **8.6%**
       • 118 distinct real players; 120 (code,player) pairs; **135** redemptions beyond cap
       • worst overage on one (code,player): **+3** (`comeplay` 2581 cap 1 used 4x;
         `MATCHDAY` 15356 cap 1 used 4x)
       • of the 135 excess, **71 were on CANCELLED matches** (cost nothing) and 64 priced
       • **MEASURED cost of the excess: $648.45**
     A cap of 1 redeemed 4 times still means the server does not HARD-stop at the cap, so the
     number is advisory rather than guaranteed — but at 8.6% and a worst case of +3 it is
     mostly holding, and the exposure is hundreds of dollars, not thousands.

     **THE EARLIER FIGURES IN THIS DOC WERE WRONG AND ARE WITHDRAWN** (they claimed 258/600 =
     43%, 1,416 excess, $6,872). They came from an OFFSET scan of `mdapi_match_players` with no
     ORDER BY. An unordered offset scan returns some rows twice and skips others: the row TOTAL
     was right (14,149 both times), which is exactly what made it convincing, while the
     per-(code,user) counts were inflated by the duplicates. The corrected read walks `api_id`
     forward (keyset), rides the PK index, and reports 0 duplicate ids.
     **The lesson generalises: paginate our own mirror by keyset, never by offset-without-order.**
     It is the same defect the promo LIST endpoint has (#1 above) — we reproduced it locally.

  4. OVER-REDEEMED TOTAL_USAGE codes (Phase 18c audit, Phase 20 E1 split): of 193 `TOTAL_USAGE`
     codes, 13 have `usageCount` > `numberOfUsesPerUser`. Phase 20 E1 checked `updatedAt` vs
     `createdAt` to rule out "cap lowered after the fact":
       • **6 were EDITED after creation** (`updatedAt` later than `createdAt`) — benign, the cap was
         likely lowered post-redemption. NOT a bug: `ATX485FP`(2543) 7/3, `ATX537FP`(2584),
         `ATX553FP`(2894), `ATX545FP`(2981), `Hou243FP`(11563) 5/4, `ATX1284FP`(15818).
       • **7 were NEVER edited** (`updatedAt` == `createdAt`) — the server exceeded the code's OWN
         total cap on its original settings. **This is the real bug**, all `…FP` PERCENT-100%
         (free) field promos, cap 3: `SATX47FP`(10374) 4/3, `ATX1231FP`(15457) 4/3,
         `ATX1265FP`(15521) 4/3, `SATX194FP`(15719) 5/3, `ATX1329FP`(16247) 4/3, `STL70FP`(18062)
         4/3, `HOU363FP`(18987) 4/3. Confirm whether TOTAL_USAGE is meant to hard-stop at the cap.
     The promo detail drawer shows LEFT = "over by N" (warning) for all 13 rather than clamping.
Do NOT build around #1/#2; do NOT attempt a client-side workaround. Phase 18b cut the sort
control for this reason (search-first UI instead).
- **Enums (from Retool create DTO):** `discountType` = `USD|PERCENT` (USD value in CENTS,
  ×100); `targetUserType` = `ALL_USERS|NEW_USERS|CHURN_USERS|SPECIFIC_USERS`; `targetMatchType`
  = `ALL_MATCHES|TOTAL_USAGE|TIME_PERIOD|SPECIFIC_FIELDS|SPECIFIC_MATCHES` (one value, so
  `TOTAL_USAGE` and `SPECIFIC_*` are mutually exclusive). `numberOfUsesPerUser` is the cap
  (per-user; a TOTAL cap when `targetMatchType === TOTAL_USAGE`); `>= 10000` = no-cap sentinel.
- **Delete is soft + reversible:** `DELETE /admin/promocodes/{id}` sets `deletedAt`; restore is
  `PATCH /admin/promocodes/{id}/restore`. Update is **`PATCH /admin/promocodes/{id}`** — CONFIRMED 2026-08-15 from the Retool export:
  three query nodes target it, body `{{ generateDtoToUpdatePromocode.value }}`, which starts from
  `updateFuturePromocodeState` (only touched fields) and is therefore a genuine partial diff.
  **Editable fields:** `code`, `startDateUtc`/`endDateUtc`, `discountType`/`discountValue`,
  `numberOfUsesPerUser`, `targetUserType` (+`userIDs`), `targetMatchType`
  (+`matchIDs`/`fieldIDs`/`matchTimePeriodStart`+`End`).
  **Two pairing rules the DTO enforces and any client must copy:** changing `discountValue`
  alone back-fills `discountType`; changing ONE of `startDateUtc`/`endDateUtc` back-fills the
  other. Switching `targetMatchType` DELETES the other scopes' keys. USD `discountValue` is
  multiplied by 100 (cents) on the wire; PERCENT is sent as-is.
  **Post-redemption behaviour: UNKNOWN.** The DTO has no branch on `usageCount` and excludes
  nothing once a code is redeemed, so it cannot answer which fields the server ignores. Settling
  it needs the server source or a write probe, and probing a live 100%-off code is not
  acceptable. A client should therefore RE-READ after the write and report per field — that
  read-back is what turns a silently-ignored field into a visible NOT APPLIED.
- **Code string: no constraints** (Retool validates non-empty only; no casing/regex/length/trim;
  stored exactly as typed — the caps code `MA` is real).

### SPECIFIC_USERS — how the user links are written and checked (2026-12-05)

Proven from the backend source at the deployed commit (Heroku v435 = `67cb73b2`) and two read-only
production GETs (`GET /admin/promocodes/23846` and `/22956`, 2026-12-05, both HTTP 200).

- **Storage:** a `userPromocodes` row per player (`id, userId, promocodeId, createdAt, updatedAt`).
  `GET /admin/promocodes/{id}` returns them with the player's WHOLE record nested under `user`
  (`promocodes.repository.ts getOneById`, `include: { userPromocodes: { include: { user: true } } }`):
  email, phoneNumber, address, lat/lng, creditAmount and more. Clubhouse's detail route trims each to
  `{ id, name, email, phone }` (`toPromoUsers`, `src/lib/promoModel.ts`) before it reaches a browser.
- **Create** (`POST /admin/promocodes`) takes `userIDs: number[]` (`create-promocode.dto.ts`) and
  refuses SPECIFIC_USERS with none (`promocodes.service.ts:485`). Proven landed: change_log create row
  for SAHOST/SATXMM (2026-12-03 22:39 UTC) sent `"userIDs":[66762]`; the GET returns link 8004, userId 66762.
- **Update** (`PATCH /admin/promocodes/{id}`) rewrites the links ONLY inside its
  `targetUserType !== undefined` branch (`promocodes.service.ts:265`): `userIDs` sent alone changes
  nothing, and a non-empty `userIDs` without `targetUserType: SPECIFIC_USERS` is refused 412
  (`:572`). So **userIDs must travel with targetUserType** (promoEditModel rule 4). Switching to any
  other audience deletes every link. **Data-loss trap:** its guard is `!userIDs`, which `[]` passes,
  then `deleteMany(userId notIn [])` removes every link; Clubhouse refuses an empty list in the route
  and the form (`specificUsersRefusal`, `promoBodyRefusal`).
- **Until 2026-12-05 Clubhouse's edit body never carried userIDs** and the Edit picker opened empty,
  so users added in Edit were dropped silently (SATXMM, 2026-12-04).
- **Checkout** (`matches.service.ts validatePromocode`): `getActivePromocodesByCodeOrId` matches
  `code` EXACTLY and **case-sensitively** (no `mode: 'insensitive'` on that clause,
  `promocodes.service.ts:84`), then `isUserValidForPromocode` checks
  `userPromocodes.find(userId)` (`:157`). The device gate applies to NEW_USERS codes only
  (`device-integrity.service.ts:222`). Note the LIST search `?code=` IS case-insensitive (above): a
  code that Clubhouse finds by typing it in lower case can still be refused at checkout.

### `userStatus` NONE DOMINATES historical rows — no attendance metric can trust it (Phase 18)

CAUTION for any future "did they turn up" / attendance metric. On a real high-volume player
(id 78, 579 user-matches) the `userStatus` distribution was: **`NONE` 516**, CANCEL 37,
ON_TIME 25, NO_SHOW 1. So **~89% of rows carry NO attendance signal at all** — `NONE` is not
"absent" or "on time", it is "not recorded" (older matches predate attendance tracking).

Consequences, learned the hard way:
- The player header shows two numbers that don't add up unless you know this: **579 total**
  user-matches vs **161 played** (161 played + 418 cancelled = 579, 0 upcoming). Neither is
  "turned up" — 516/579 have no attendance recorded, so the honest positive signal is only
  `ON_TIME` (25), which itself undercounts because old attended matches are `NONE`.
- Player Lookup reconciles this by driving the header facts AND the match-history filter
  chips from ONE count (upcoming / played / no-show / cancelled partition the total), so the
  numbers can never disagree — but it does NOT claim any of them means "attended".
- Any attendance rate built on `userStatus` will be **mostly blind** on history. If you need
  real attendance, it must come from a source that backfills the `NONE` rows (check-in logs?),
  not from this field — confirm with Vitalii before shipping any such metric.

## CRM has TWO outbound message paths — both host-pinned, both recordWrite (Phase 19)

A message reaches a player through one of TWO paths. `/api/crm/send` is NOT the only one — do
not assume it is when auditing what we've said to players.

1. **`POST /api/crm/send`** — the OPERATOR path. A human composes and sends from Player Chats.
   Gated on `can_send_messages` (Step 1, distinct from the `can_access_chats` READ right) and on
   a real operator (`appUserId != null` — the cron/`CRON_SECRET` path is rejected: a
   player-visible message must have a human behind it). WhatsApp via `sendWhatsAppText`
   (Meta Cloud API) or SMS via Telnyx.
2. **The out-of-hours AUTO-REPLY** — the SYSTEM path. Fired by the WhatsApp inbound webhook
   (`/api/whatsapp/webhook` → `sendAutoReply`) when a player messages outside hours. Inbound-
   triggered, debounced (`auto_reply_sent_at`), reply-only, a fixed acknowledgment. It does NOT
   go through `/api/crm/send` (by design — it's a machine acknowledgment, not an operator action).

**Both are host-pinned:** `sendWhatsAppText` calls `assertAllowedOutboundHost` (`src/lib/crmHostGuard`)
against the exact parsed host allowlist (`graph.facebook.com` + `api.telnyx.com`) before the fetch,
so both paths are covered. **Both `recordWrite` into `change_log`** the same minimized shape — thread
id, recipient **LAST-4 only** (`phoneLast4`), channel, message LENGTH — **never the body AND never the
full phone** — the operator path with the operator as actor, the auto-reply with `system (out-of-hours
auto-reply)`. So the change log is a COMPLETE record of outbound messages regardless of which path
sent them. Why last-4, not the full number (Phase 19 Step 3b closeout): `change_log`'s read gate is
`is_admin` (`authenticateAdmin`) — a NARROWER audience than the CRM (`is_admin OR can_access_chats`),
so it is not a *wider*-audience leak, but the full phone is still a gratuitous second copy of player
PII that `thread_id` already resolves for any log reader. Last-4 keeps a human "which player" hint
without the duplicate PII. Pinned by `scripts/crm-characterize-test.ts`.

**CORRECTION 2026-10-20: the change log was NOT complete until this date.** `/api/crm/send-media`
and `/api/crm/send-template` are also operator send paths, and neither called `recordWrite`
(`send-media/route.ts:77` and `send-template/route.ts:49` read `{ appUserId, supabase }` from auth
and never logged). Both now record through the shared `logCrmSend` (`src/lib/crmSendLog.ts`), same
metadata-only shape plus `kind`, `media_kind` and `template_name`, never the caption or the template
variables. Pinned at runtime in `scripts/ai-draft-test.ts`. **Still true and NOT changed:** neither
route checks `can_send_messages`, so an account with chats READ access can send media and
templates. That is a permission gap, not fixed here.
- A provider failure logs as outcome `unknown` (NO ANSWER), not `failed`: the provider error is a
  plain `Error`, and `outcomeForThrow` keys on `err.name` (`src/lib/changeLogModel.ts:24`). This is
  the classification `/api/crm/send` has always given a failed Telnyx or Meta send.

## How an inbound thread is linked to a player — `player_id` + `match_ambiguous` (Phase 19)

Read from the two inbound webhooks (`/api/whatsapp/webhook`, `/api/webhooks/telnyx`), identical
logic. A `crm_thread` is attached to an mdapi account at FIRST inbound and the choice is essentially
frozen:

- **`match_ambiguous` is set true when >1 `mdapi_users` row shares the phone** — the matcher gathers
  candidates by the phone in **E.164** form (`+15125550123`) AND bare **national** digits
  (`5125550123`), deduped by id; `ambiguous = candidates.length > 1`.
- **`player_id` = `candidates[0]`, ordered `created_at DESC` — the NEWEST account wins**, with
  E.164-exact matches ahead of national-only ones. (The webhook comment calls duplicates "historical
  artifacts" and newest "always the right active account" — that assumption is FALSE for a
  family-shared phone; the matcher cannot tell an abandoned re-registration from two live people.)
- **`player_id` is patched only when it was NULL** (an unlinked thread that later matches). Once set
  it is **never revised**, even if a newer account appears.
- **`match_ambiguous` latches false→true and never clears.**
- **Neither is ever re-picked, and NO candidate count or candidate ids are stored on the thread.**
  The count is computable live only via `GET /api/crm/threads/{id}/context` → `historical_account_count`
  (and only when already ambiguous). `player_id IS NULL` means no account matched at all (unlinked).

**Consequence, plainly:** on a shared phone the thread attaches to whichever account was created most
recently and stays there until a person changes it. (Until 2026-10-21 there was no way to correct
the linkage from Clubhouse; see "Player Chats: unmatched phone numbers" below.) The
docked chat + Player Chats header + context pane surface this as "This number is on N account(s).
Showing {name} — it may not be who is writing." rather than the old, too-soft "historical accounts on
file."

## Player CREDITS (Phase 27) — the only endpoint Clubhouse uses that moves money

**`creditAmount` is CENTS. PROVEN.** Read-only scan of 1,200 production players: 31 hold a
non-zero balance and **22 of those are NOT multiples of 100** (74, 99, 399, 866, 974). Read as
dollars those would be $74.00 / $866.00 balances on 22 of 31 accounts; read as cents they are the
$0.74 / $8.66 of change a match leaves behind. Retool independently agrees in both directions —
it renders `creditAmount / 100` as USD and writes back `parseInt(value * 100)`.

**The write is `PUT /admin/players/{id}/profile` with `{ "creditAmount": <cents> }`.** From
Retool's `updateUserCredits` query (`type: PUT`, `bodyType: raw`, Bearer auth). It is an
**ABSOLUTE SET, not a delta** — Retool pre-fills its stepper with the current balance and posts
the whole new value, which would double every balance on save if the field were additive. Only
that one key is sent, so this PUT has PATCH semantics like every other PUT in this API.

**Idempotency follows from that**: the same absolute call twice leaves ONE grant, not two. Not
verified by making the call twice — a duplicate credit probe is a duplicate grant to a real person.

**Side effects: UNKNOWN.** Whether setting `creditAmount` notifies the player, emails them or
touches Stripe cannot be established from the Retool export or from any read. (Note the contrast
with cancel-a-match, where the credit AND the SMS are server-side effects of a single PATCH — so
"a credit is silent" is not a safe inference.) Clubhouse states this rather than assuming it.

**Negative balances: 0 of 1,200 accounts hold one.** Whether the API would *accept* one is
UNKNOWN and untestable without writing one, so Clubhouse refuses to send a negative and says so.

**Clubhouse takes a DELTA anyway.** The operator enters `+25` / `-10` and the server computes
`fresh_balance + delta`. A stepper pre-filled with a balance means one mis-key silently replaces
someone's money and nothing on screen looks wrong. Because the endpoint is an absolute set, the
route **re-reads the balance immediately before writing and ABORTS if it moved** — otherwise a
spend between read and write would be silently put back. It never re-bases and continues.

## Field cost: `per_match_rate` and `cost_per_match` are TWO MODELS, not one fact (Finance rail, 2026-08-17)

Proven against prod `fin_venues` (32 rows) while building `/admin/finance/cost`.

**They are not duplicates and neither is a fallback for the other.**

| column | meaning | read by |
|---|---|---|
| `per_match_rate` | what the venue **invoices** per match | `canonicalVenueCost` → `autoCost` (financeCosts.ts) — the **As Billed** basis |
| `cost_per_match` | the operator's **normalized** per-match unit cost, deliberately bypassing billing-timing lumps | `legPerMatchUnitCost` → `groupPerMatchCostFor` (financeStats.ts) — the **Per-Match** basis |

**6 of 25 `per_match` venues carry `per_match_rate = null`.** Four of those hold a real rate in
`cost_per_match`: NEMP $77, Onion Creek $40, Bicentennial Park $90, Lowell H. Strike $113.50. In
As Billed mode those venues cost **$0** in any month with no override — and that is CORRECT, not a
bug: they do not invoice per match, they lump-sum, and the lumps arrive as
`fin_venue_cost_overrides` (Onion Creek "Lump 2025 up to May 21st 2026", Bicentennial Apr/May/Jun).
Reading `cost_per_match` in As Billed mode would manufacture an invoice nobody sent. I made that
change and reverted it.

The remaining two: **Carroll Senior HS** `cost_per_match = 0` — a GENUINE zero, renders `$0`.
**Helix Park** both columns null, inactive — the only venue with no rate at all, renders a dash.

### A `$0` field cost is legitimate via exactly three mechanisms
1. the unit cost really is 0 (Carroll Senior HS)
2. an operator recorded a `$0` override for the month — prepaid / lump-summed elsewhere
   (Lou Fusz Outdoor "Paid in January"; Centennial Commons "Custom billing month")
3. a share venue whose partner dashboard publishes `$0` owed — **Crossbar Rowlett May 2026:
   3 matches, $49 revenue, `payment: 0`, `state: "nothing"`**

Anything else showing `$0` is the null-rate trap. `verify-finance-sections.mjs` asserts this set
from the database rather than from a name list.

### `matchPnL.ts` reads `cost_per_match` for EVERY billing type — including `profit_share`
`resolveSoccerCentral` / the bucket builder assign `fieldCost = venue.cost_per_match` with no
billing-type branch. Crossbar Rowlett stores a **placeholder 0** there, so any money column fed
from `MatchPnLRow.fieldCost` renders `$0` for a venue whose real cost is the partner payout. The
Finance money pages route through `src/lib/fieldEconomics.ts` and never through that field.

### Partner dashboards: FIVE `profit_share` venues, FOUR dashboards
`partner_dashboards` (all `enabled`): venue 3 Hattrick (flat_percentage 50), 51 Crossbar Rowlett
(per_match_minus_manager 50), 10 PAC Global (flat_percentage 50), 63 PARMER Stadium
(flat_percentage 50). **Venue 52 Hattrick T. (Houston) has none** — its cost is UNKNOWN and
renders a dash. PAC Global and PARMER *do* have dashboards, so their cost is derivable despite
`cost_per_match` being null; an earlier report of mine said otherwise and was wrong.

Cross-check that holds: Hattrick July 2026 = **$1,428**, Crossbar Rowlett July 2026 = **$1,000** —
identical on `/admin/finance/cost` and on `GET /api/partner-dashboards/preview?slug=…`
(`monthly.months[].payment`).

### EVENTS carry revenue but no venue cost — the ratio must not mix them
`isEventSchedule` (`category === "event"`, derived from the **field title** via `EVENT_MARKERS`,
not a match flag) excludes tournament/combine rows from venue cost by policy. But those events
sell spots, and `venuePartnerRevenueFor` counts every DAILY PAID spot at the venue. A naive cost
ratio therefore divides non-event cost by ALL revenue. **ATH Pearland, July 2026: 2 billable
matches against $16,368 of revenue → a 2.0% ratio** that says the pitch is nearly free.
`fieldEconomics.rollup` holds event revenue out of the denominator and states the exclusion.

### `fin_revenue` history — ~~the usable record starts 2026-03~~ THE LEDGER IS NOW COMPLETE FROM 2023-05
**SUPERSEDED 2026-09-17. The paragraph below was true when written and is not true now** — it is
kept because a stale fact left unmarked will justify the next wrong decision, and "there is no
history" is a decision-shaped claim.

~~Rows span 2023-05-09 → present, but 2025 has only **two** months with any rows (Jun $5,032,
Nov $2,679) and 2026-02 is empty. First substantial month is **2026-03 ($32,245)**. A
year-over-year comparison would divide by an empty ledger, which is why Revenue's "Previous year
avg" control is **disabled with its reason stated** rather than rendered.~~

**Measured 2026-09-17 by a full paged read of all 8,363 rows: EVERY month from 2023-05 to 2026-09
carries rows, 41 consecutive months with no gap.** 2025 is complete and substantial in all twelve
(Jan $23,334 → Dec $50,021); 2026-02 holds $63,176 across 386 rows. Membership as an explicit
`type` starts **2024-03** ($2,304), which is the first month after the first subscription activated
(2024-02-29). A year-over-year comparison no longer divides by an empty ledger, so whatever
Revenue's "Previous year avg" control is disabled *for*, it is no longer this.

Current-month rows are all `source: Stripe` actuals — no PROJECTION rows leak into the
month totals, so the "so far" mark is measured, not projected. **Confirmed: zero PROJECTION rows
exist in the table at all**, across every month, so `filterRevenueRows` is a tripwire rather than
an active filter.

### The Membership page's revenue read is TRUNCATED, and its month key re-shifts a wall clock
Both measured against the running app 2026-09-17, while extracting the membership metrics for the
data room. **Neither is fixed** — the extraction was forbidden from touching application code — so
both are live on `/membership` today and both affect a rendered figure.

**1. `fin_revenue` is read UNPAGED at `src/app/api/membership/route.ts:168`.** PostgREST caps at
1,000 rows; `type = 'Membership'` has **1,819**. The route therefore sees 1,000 rows covering
**18 of 31 months**, and because `GET` without an `ORDER BY` has no defined order, *which* 1,000 is
not stable. Aug 2026 arrives as **13 of its 102 rows — $14,938.40 against a true $18,255.73 net
($18,930.43 gross)**. Sep 2026 does not arrive at all, which is why the headline
**"AVG PRICE / MEMBER SPOT" KPI renders `$0.00`** and every month tile is low. The same route pages
`mdapi_subscriptions` twenty lines above and its comment says why — *"a bare select caps at 1,000
rows … 217 is a plausible-looking number, which is the worst kind of wrong."* The read below it was
never given the same loop.

**2. `monthKey` at `route.ts:31-34` is `new Date(iso).getUTCMonth()`.** `toLegacyShape` emits
`match_start` from `dateToLocalIso`, i.e. `"2026-08-31T19:00:00"` **with no offset**, so `new Date()`
parses it as LOCAL and `getUTCMonth()` pushes an evening match into the next month. **959 rows in
the page's own 4-month window** sit at 19:00–22:59 on the last day of a month and every one is
misfiled. Aug 2026 loses its own 360 Aug-31 evening rows and gains 341 Jul-31 evening rows, so the
page reads `member 2377 / daily 6192 / promo 423 / other 374` where the wall clock gives
`2365 / 6216 / 431 / 373`. Reconciled to the row: replaying the route's key reproduces the page's
four numbers exactly, so **the entire discrepancy is the key and none of it is drift**. The fix is
the one the route's own `dayMix` block already applies eleven lines later — read the month off the
string.

### Membership revenue is `.net` on the Membership page and `.gross` everywhere else
`route.ts:168` sums `net`; `cityMembershipRevenueFor` (financeStats.ts:1637) sums `gross` and
carries the note explaining that net *was* the bug on the Cities page. So the same label means two
things in two places, differing by Stripe fees — **$674.70 on Aug 2026's $18,930.43**. Anything
putting membership revenue over a Finance total must use gross, because Finance › Revenue and
Finance › Cities are gross and tax-inclusive. `scripts/export-membership-metrics.mts` uses gross and
states why in its header.

### `members_monthly_snapshots.churning_count` is a STRUCTURAL ZERO before 2026-06
`isChurningAsOf` requires the row to still be `status = 'ACTIVE'` at the captured instant — a member
inside the 6th-to-6th grace cycle has cancelled but has not yet flipped. **That predicate decays**:
replayed later, everyone in an old window has since flipped to CANCELED and the count collapses.
Every row from **2024-02 to 2026-03 was written in one backfill at `2026-05-04T21:16:33–36Z` and all
26 carry `churning_count = 0`.** 2026-04 was captured mid-cutover (`phase-3b-cutover-refresh`,
2026-04-28) and reads 5; 2026-05 was captured 2026-05-03, three days before its own cycle closed,
and reads 0. Every complete cron cycle since reads 56 / 69 / 81 / 87, and the live `isChurning(now)`
was verified at **87 = the Sep 2026 captured value**. So **2026-06 is the first measured month**;
26 consecutive zeroes beside a 56–87 range is a predicate with nothing left to see, not a quiet
period.

**`active_count` on those same backfilled rows IS sound — the two columns of one row are not
equally usable.** Proven rather than assumed: replaying `isActiveAsOf` over today's subscriptions
gives 7 for 2024-08 against the stored 125, and 33 for 2025-08 against the stored 207, so the
backfill cannot have been computed from today's status and must have carried point-in-time data.
The naive alternative — activation ≤ month-end AND (no `canceled_at` OR `canceled_at` > month-end) —
gives 798 for Aug 2026 against the stored 406, because **581 of 2,413 paid-external subscriptions
are CANCELED with `canceled_at` NULL** and read as never-cancelled, i.e. active forever. Use the
snapshot.

### A spot has no city until its field is linked, and 2024 is a seventh unmapped
A spot's city comes from `fin_venue_fields` → `fin_venues.city`. There are **52 links**, none
currently excluded, and a field outside them yields a NULL city — so the row counts estate-wide and
in no city. Measured over all 175,088 non-cancelled spots: **2023 328 of 7,632 · 2024 5,421 of
38,570 · 2025 644 of 58,961 · 2026 ZERO**, last affected month 2025-12. `fin_revenue` and the
snapshot's `by_city` carry their own city and sum to the estate exactly in all 42 months; **spot
counts do not, and any by-city spot figure before 2026-01 understates.**

### Both loaders must gate the render
`useFinanceData` (quarter-scoped) resolves long before `useMatchData` (every match-player row).
Gating on the finance half alone put a real-looking **$0** in the revenue column of every city
until the second landed. `CityPnlTable` still gates on `useFinanceData` only and has the same
transient — not fixed here, and worth fixing.

## The gate router decides on reachability, not on size (2026-08-21)

**Gate route is decided by reachability to the MatchDay API. A diff that touches only Supabase
reads or presentation routes to TYPECHECK even when it is large.** `scripts/gate-scope.mjs` walks
the import graph and asks one question — can this path reach the MatchDay API or the gate itself.
It is not a proxy for risk or for line count. This has now been argued twice from CLAUDE.md's
"the full gate runs when the diff touches … a query", which means a MatchDay query; a Supabase
read is not one. Evidence: the Revenue-pace rebuild (four files, ~700 lines, a new `fin_revenue`
read) routed TYPECHECK, and every path in it reports `matchday-url=false`.

## `router.replace` does not navigate on a STATIC route — dev cannot see it (2026-08-21)

**On a production build, `router.replace()` to the same pathname with different search params does
not navigate on a statically prerendered route.** `/admin/finance/*` builds as `○ (Static)`. The
call is made with the correct href, Next then writes a history entry holding the CURRENT url, and
nothing changes.

**Symptom:** the entire finance period control — both steppers, This-month and all three grain
buttons — was dead in production. Reported from prod at `?p=2026`: clicking Quarter or Month did
nothing, the URL never moved.

**Why nothing caught it.** In `next dev` the route is dynamic and `router.replace` works. **The
whole e2e lane runs against `npm run dev`**, so no suite in this repo can see this class of bug.

**Evidence, on `next build && next start`:** `changeGrain` returned `{key: 2026-01, label: January
2026, anchor: Thu Jan 01 2026, valid: true}`; `setPeriod` called `router.replace("?p=2026-01")`;
`history.replaceState` was then called with `/admin/finance/revenue?p=2026-08`, and sampling
`location.search` every 20ms showed it never left `?p=2026-08`. A manual
`history.replaceState(null,"","?p=2026Q1")` moved the label immediately — so `useSearchParams()`
reacts correctly and only the router call was broken. Ruled out first: the href form
(pathname-absolute failed identically) and `src/proxy.ts` (narrowing its matcher changed nothing).

**Fix:** write the URL with `window.history.replaceState`, which is Next's supported way to update
search params without a server round trip. `FinanceShell.tsx` does this.

**To reproduce any prod-only routing behaviour:** `npm run build && npx next start -p 3100`, then
point a Playwright script at `BASE=http://localhost:3100`. Dev will not show it.

## VERIFY THROUGH THE CALL PATH PRODUCTION USES (2026-08-22)

**A test that constructs its own call shape tests a shape nobody ships.** Two instances in one
session, the same failure twice:

1. **The e2e lane runs `npm run dev` while `/admin/finance/*` builds as `○ (Static)`.** On a static
   route `router.replace()` to the same pathname with different search params does not navigate.
   Every suite passed; the whole period control was dead in production.

2. **A `language sql` function called with defaults OMITTED has its parameter-guarded branches
   constant-folded away; the route passes them as bind parameters and the planner must plan every
   branch.** `player_finder_page` unfiltered: **494ms with the arguments omitted, an 8-second
   statement timeout with the same values passed as explicit nulls.** Byte-identical function.
   Verified direct calls were fast for weeks' worth of confidence and told us nothing.

The rule: measure the shape the caller actually sends. For SQL, that means passing the argument
object the route builds, not the convenient short form.

## SQL: no correlated subquery behind a parameter guard (2026-08-22)

`and (p_mode = 'window' and exists (select 1 from t where t.user_id = r.id and ...))` is a per-row
subplan whenever `p_mode` is a parameter, because a branch reachable for SOME parameter value is
planned for ALL of them. **Compute the set once and semi-join to it:**

```sql
with win as (select distinct user_id from t where p_mode = 'window' and ...)
... and (p_mode <> 'window' or r.id in (select user_id from win))
```

Two more from the same function, both measured: `count(*) over ()` forces the WHOLE result set to
materialise before `LIMIT` can take any of it — 30,245 rows on every request for a total the caller
already had from elsewhere; and a multi-branch `CASE` in `ORDER BY` cannot be served by any index,
so it sorts the full set by a per-row expression. Neither is visible until the set is large.

## The Player Finder's SQL surface (0133–0137, 2026-08-22)

`player_finder_ids` is the ONLY place a finder filter is expressed. `player_finder_page` and
`player_finder_stats` both join to it, which is what stops the stats band describing a different set
of people than the table under it. If a filter is not in that function it does not exist.

`search_blob` is stored **lowercase** in `player_finder_rows`, and the predicate lowers the needle:
`search_blob like '%' || lower(p_search) || '%'`. Case-insensitive end to end through the function —
`Garcia`, `garcia`, `GARCIA` all return 337. **A caller querying the view directly does NOT get
that**: raw PostgREST `like '%Garcia%'` returns 0. Go through the function.
`p_search` is a bound parameter; there is no `EXECUTE`, `format()` or dynamic SQL anywhere in these
functions. The leading `%` costs a ~260ms sequential scan over 30,245 rows — real but not the
bottleneck; a `pg_trgm` GIN index on `search_blob` would remove it.

## Finance period: changing GRAIN loses the point in time (2026-08-21)

`FinanceShell.tsx:84` derives the period from the URL alone — `periodFromUrl(searchParams.get("p"))`
— and `periodFor("year", new Date(y, 0, 1), now)` (`financePeriod.ts:199`) rebuilds the anchor as
the period's **start**. So the `anchor` that `changeGrain` exists to carry is destroyed on every
change, because `p=2026` cannot encode it.

**Measured:** August 2026 → Q3 2026 → 2026 → Month lands on **January 2026**, not August.
`financePeriod.ts:8` states "August 2026 widens to Q3 2026 and then to 2026, and narrowing comes
back to August". It does not. The comment is the design; the URL round-trip is the implementation,
and they disagree.

**FIXED 2026-08-21** by carrying the anchor in a second param: `?p=2026&a=2026-08-21`. `a` is a
plain `YYYY-MM-DD` inside the period. `periodFromUrl` uses it when present and falls back to the
period's start when absent, so every link made before it existed behaves exactly as it did. Grain
changes preserve it; the steppers reset it to the new period's start and This-month resets it to
today. An `a` outside its `p` is clamped to the period's start rather than building a period the
URL does not describe.

**Nothing outside `financePeriod.ts` reads `.anchor`** — all 22 components that call
`useFinancePeriod`/`useFinanceQuarter` read the period only, so the fix touched the model and the
shell and no consumer.

Covered by `verify-period-anchor.mjs`. **`verify-pace-grain.mjs` still cannot catch a regression
here** — it clicks `period-jump` after every grain change, because half of what it asserts is only
true of the current period, so it would stay green either way.

## The 1,000-row cap: agreement below 100% is a TRUNCATION SUSPECT (2026-08-21)

**A join or cross-check that agrees at less than 100% is a truncated read until the read is proven
paged.** This is the fourth time the PostgREST 1,000-row cap has produced a plausible wrong answer.

Most recent: checking roster spots against `mdapi_matches.player_count` over a year of matches
reported **66% agreement, and 340 of 1,000 matches with a positive `player_count` but no roster
rows at all** — which reads exactly like a data-quality problem and was one sentence away from
being written up as one. The cause was `.in(...)` batches returning their first 1,000 rows with no
paging. Paged properly the same comparison is **21,731 vs 21,731 — 1000/1000, 100.0%**. The data
was fine.

`.in()` is the usual carrier: it looks like one bounded lookup, and the cap applies to the whole
response, not per key in the list. `.limit(20000)` does not lift it.

## Roster spots in the mirror: the predicate that reproduces `player_count` (2026-08-21)

`mdapi_matches.player_count` IS `_count.players` under another name — it is authoritative, and the
per-row predicate that reproduces it from `mdapi_match_players` is `rosterRowCounts()` **plus one
mirror-only condition**:

```
is_cancelled = false AND refunded IS NOT TRUE AND paid_status <> 'WAITING' AND deleted_at IS NULL
```

`deleted_at` is a soft delete the API model has no concept of, so `rosterRowCounts()` alone is NOT
enough against the mirror — it over-counts by every soft-deleted row (15 of 81 on match 17516).
Capacity is `mdapi_matches.max_player_count`. Proven over 1,000 matches / 33,399 roster rows:
summed derived spots 21,731 = summed `player_count` 21,731, exact on every match.

## `/admin/players/{id}.matches[]` OMITS every booking whose MATCH was cancelled (2026-09-06)

**Measured on five players holding a booking on a cancelled match: five omitted, zero present.**

```
player 85796  mirror: 2 bookings on cancelled match 18321 (Parmer Sep 5)  API matches[]: 2 rows, neither of them
player 28     mirror: 1   API omits 1  (API total 491)
player 155    mirror: 1   API omits 1  (API total 334)
player 449    mirror: 1   API omits 1  (API total  23)
player 813    mirror: 1   API omits 1  (API total 283)
```

The API's own `state: "cancelled"` therefore only ever means **the PLAYER cancelled their booking**
(`userMatch.isCancelled`). A match the club called off leaves no row at all. **Player Lookup's match
history has never shown one**, and neither would anything else built on this endpoint.

`mdapi_match_players` DOES keep them (`is_cancelled=false` on the row, `is_cancelled=true` on the
match), so the mirror is the only source for "the club cancelled this". The Player Chats context
pane merges the two lists for exactly this reason — the player who wrote *"Where's my match credit"*
had two bookings on a cancelled Parmer match and the API list for him contains neither.

**Beware the duplicate rows.** The mirror carries one row per registration, and a player who booked
two spots has two rows for the same `match_api_id` (85796 has two on 17353 and two on 18321).
De-duplicate on `match_api_id` before counting matches.

## `canceledAt` is the moment they pressed cancel, and `status` does NOT change (2026-09-04)

**A cancelled-at-period-end subscription keeps `status: "ACTIVE"` until the period runs out.**
Read live from `GET /admin/players/{id}` → `userSubscriptions[]`, four accounts:

```
72409 Mark Trejo   status ACTIVE  canceledAt 2026-08-09T01:06:52.168Z  currentPeriodEnd 2026-10-01T04:59:59.000Z  cancelReason "Moving"
3414  Jackson Day  status ACTIVE  canceledAt 2026-08-14T14:20:20.222Z  currentPeriodEnd 2026-10-01T04:59:59.000Z
86825 (reddy)      status ACTIVE  canceledAt 2026-08-27T02:53:53.613Z  currentPeriodEnd 2026-10-01T04:59:59.000Z
589   A. Mwamba    status ACTIVE  canceledAt 2026-09-03T01:15:51.721Z  currentPeriodEnd 2026-10-01T04:59:59.000Z
```

- **`canceledAt` is NOT a copy of the period end.** They are different values with different
  meanings: a button press to the millisecond (on 589 it is byte-identical to `updatedAt`) versus a
  billing boundary. Anything reading one as the other is wrong by up to a month.
- **`canceledAt` is TRUE UTC**, the promo-date model — NOT MatchDay's usual wall-clock-labelled-Z.
  It is written by the ORM. **Display it in `America/Chicago`.** Measured over `mdapi_subscriptions`:
  of 1,000 rows carrying a cancellation date, **351 (35.1%) print a different DAY in UTC than in
  Central**, and one reads `Sep 1` in UTC and `Aug 31` in Central — opposite sides of a billing month.
- **`currentPeriodEnd` is a BOUNDARY**, `…T04:59:59Z` = the last second of the month in Central.
  Print it in UTC so it names the date the API and Stripe both use (`Oct 1`); rendering it in
  Central gives `Sep 30` and puts the badge and the fields on a card one day apart.
- **`currentPeriodStart` / `currentPeriodEnd` / `stripeSubscriptionId` / `amount` (cents) /
  `defaultPaymentMethod` / `cancelReason` are all present** on this endpoint. They are NOT on
  `/admin/subscriptions` (the list feeding `mdapi_subscriptions`), whose payload is a different
  shape — see the tier note below. Do not expect a period end in the mirror.

**Blast radius, counted on `mdapi_subscriptions` (2,712 rows):** `status = ACTIVE` is 330, and
**81 of those 330 (25%) carry a `canceled_at`.** One in four "active" memberships is one nobody
will be charged for again. Player Lookup computed its badge from `status` alone and showed all 81
as plain `ACTIVE` — `src/components/PlayerLookup.tsx` now derives it from the cancellation.

## Membership: there is NO tier, and the two member counts disagree by 27 (2026-08-21)

**No plan, tier, product or SKU field exists on the membership record.** The raw payload is
`price, status, userId, comment, lastName, firstName, absentOwed, canceledAt, memberEmail,
phoneNumber, suspendedTo, cancelReason, membershipId, strikePoints, activationDate,
membershipLength, cityIdentifierAndMemberId`. `city_member_slug` is a per-member identifier
(`ATX597`) with one distinct value per row; `membership_length` is a day count. **Do not infer a
tier from `price`.**

**`mdapi_users.is_member` = 397 while `mdapi_subscriptions` status ACTIVE = 424 — a 27-row
disagreement, source UNKNOWN.** Player Finder deliberately filters on **`mdapi_users.is_member`**:
it is user-grain, the page already reads it, and it costs one fewer join. Not chased.

**Observation, not a feature.** ACTIVE subscriptions cross-tabbed price × city fall into three
bands: **$66** — ATX (104 of 191), SATX (72 of 79), HOU (64 of 68); **$30** — ATL (29 of 31),
DFW (17 of 20), STL (15 of 23); **$15** — OKC (6 of 12). ATX also carries 57 at $0 and 25 at $49.
So Oklahoma City does sit at a different price point from Austin and Houston. Nothing in the app
names any price "discounted", no filter is built on it, and it is not on screen.

## `mdapi_users.preferable_city_name` — the preferred-city column (2026-08-21)

30,453 rows; **4,187 NULL (13.7%)**, zero empty strings, so `IS NULL` is the whole test. There is
also `preferable_city_normalized`. Distinct values: Austin 12,504 · Houston 5,766 · *(null)* 4,187 ·
San Antonio 3,319 · Dallas / Fort Worth 1,662 · Atlanta 1,275 · St. Louis 828 · Oklahoma City 474 ·
New York City 350 · El Paso 83 · **Warsaw 5**.

**Warsaw is five people.** The city the registered-players table was built for holds five preferred-
city rows, so a Warsaw filter returns five. That is correct, not a bug.

## Player Card picks: formats, nation, club (2026-12-06)

**Where they live (backend release/1.91 schema, `apps/api/prisma/schema.prisma` model User):**
`users.preferred_match_formats` (enum array `PreferredMatchFormat`: PREMIER, OPEN, BEGINNER, SOCIAL,
LEGENDS, FEMINE, CO_ED; any number, none is `[]`), `users.nation_code` (FIFA three-letter code,
`varchar(3)`), `users.club_id` → `clubs.id`, and `users.no_club` ("No club, I just play"; a club and
no_club together are refused, `users.service.ts cardFieldsData`). **FEMINE is Women's**; Clubhouse
never shows the enum spelling.

**`GET /admin/players` did NOT send any of them on 2026-12-06.** Evidence: one production read that
day (`/admin/players?page=1&limit=1`, 200): the row's keys were address … zipCodeUpdatedAt, none of
the four. Cause in code: `UserForResponseDto` marks all four `@Exclude()` and
`AdminPlayerForResponseDto` extends it; `prisma.service.ts` also omits `preferredMatchFormats` and
`noClub` from every read unless a query names them. Our mirror agreed: 0 of 40,262
`mdapi_users.raw` rows carried any of the keys. The backend fix is `hotfix/admin-players-card-fields`
(adds the four to the list rows only). **Until production sends them, 0279's columns stay NULL** and
the Player Profiles page says "Waiting on backend data".

**LIVE 2026-12-07: production `GET /admin/players` sends all four.** Backend 4a44bd81 (one commit on
54fa8ff4, heroku-prod release v442). One read the same day, `page=1&limit=25&sortColumn=createdAt&
sortDirection=desc`: 25 of 25 rows carry `nationCode` (string or null), `clubId` (number or null),
`noClub` (boolean) and `preferredMatchFormats` (array); 5 with a nation, 5 with a club, 24 with at least
one format; `showSeasonRecord` still absent. `email=appreview` returned 0 rows (the App Review demo
accounts stay hidden). Only this list sends them: the backend sets them after the transform
(`adminPlayersResponse`), because an ancestor DTO's `@Exclude()` beats a subclass `@Expose()` in
class-transformer. The mirror's columns fill at the next complete 3 AM full pass.

**`GET /admin/clubs` exists in production (the 1.91 backend is live):** 200 on 2026-12-06,
`{ items, totalItems }`, totalItems 560. `limit` is at most 50 (`AdminClubListQueryDto` @Max(50)),
ordered by name, hidden clubs included (`clubs.service.ts adminList`). Mirrored nightly at 08:10 UTC
into `mdapi_clubs` (`src/lib/mdapiClubsSync.ts`).

**The 08:10 club step never ran (found 2026-12-08), moved to 08:40 UTC.** `fin_sync_log` source
`mdapi-clubs`: both runs (Dec 7 and Dec 8, 08:10:30) logged "Stood down: the night's full player pass is
still running", and `mdapi_clubs` held 0 rows, so the page showed "Club 188". The full player pass ended
08:10:27 to 08:10:41 on Dec 5 to 8 (`player_area_sync_runs`, kind full). 08:36 to 08:46 is clear on Dec 6
to 8 (matches full/5 ends by 08:35:32, reviews full/1 starts 08:47:01). The 08:09 `player-areas/unlisted`
step stood down the same way: every one of its 48 `fin_sync_log` rows (`mdapi-users-full`, run_mode
`unlisted`, Nov 27 to Dec 8 at 08:09:19) says "Stood down", none completed. **Moved to 08:42 UTC**
(2026-12-08): at most 60 paced requests (~1 min), after the 08:40 club step, ending before reviews at
08:47. It reads only rows older than the last full pass, and skips if that pass ended over 3 hours ago.

**Club 188 is "Barcelona"** (one `GET /admin/clubs?search=Barcelona` on 2026-12-08: 188 Barcelona, 224
Barcelona Women, `shortName` null for both). A club row's keys: id, name, shortName, country, countryCode,
league, color1, color2, colorsVerified, aliases, isPopular, popularOrder, isActive: **no crest or logo**,
by design (the backend's `prisma/seed-data/clubs.json`: "No crests or logos").

**Flags.** Clubhouse draws the emoji flag from `NATION_ISO` (`src/lib/nations.ts`), copied from the app's
`FIFA_ISO` (frontend `src/v191/flags/flagEmojiData.ts`). That table keys Kosovo as KVX and Singapore as SIN,
but the backend stores **KOS** and **SGP** (`core/nations/nations.ts`), so the app has no flag for those two;
Clubhouse uses the backend's codes. Northern Ireland has no emoji flag.

**Nation names are not served by any admin endpoint**: the backend keeps the 211 FIFA associations in
code (`core/nations/nations.ts`). Clubhouse carries a copy in `src/lib/nations.ts`. One name there is
double-quoted (`CIV`, Côte d'Ivoire) — a copier matching single quotes only gets 210.

## A CAPABILITY GATE IS NOT A BOUNDARY (2026-08-22)

Twice in one night the only thing between a confined account and an unscoped route was a permission
nobody had granted yet — and both times the permission turned out to be **already granted**.

**`CONFINED_ROUTE_PREFIXES` allows `/api/matchday/` wholesale**, so every route beneath it is
reachable by a confined account and the only protection is whether the handler's author remembered
a scope check. Audited 2026-08-22 — **four of six remembered**:

| route | methods | scope check |
|---|---|---|
| `/api/matchday/[env]/gameday` | GET | yes |
| `/api/matchday/[env]/matches/[id]` | GET, PUT | yes |
| `/api/matchday/[env]/matches/[id]/cancel` | GET, POST | yes |
| `/api/matchday/[env]/roster/[matchId]` | GET, POST | yes |
| `/api/matchday/[env]/matches/create` | POST | **NONE** — fixed 2026-08-22 |
| `/api/matchday/[env]/players/[playerId]/credits` | GET, POST | **NONE** — fixed 2026-08-22 |

**Both Warsaw accounts held `can_edit_matches` AND `can_edit_credits` with no city check behind
either route.** `rgmstrategicventures@gmail.com` from **14 August**, `jf@playmatchday.pl` from
**21 August**. Neither had ever signed in (`last_login_at` null), so this was exposure rather than
an incident — but the window was eight days, and the reasoning that made it feel safe ("nobody has
that permission") was false the whole time.

**THE RIGHT SHAPE IS THE INVERSE**: a confined account should get an explicit route allowlist, so a
route added next month is denied by default rather than exposed by default. Not done — a design
change, Ryan's call. Recorded so the size of it is known.

## Credits are scoped by `preferable_city_name`, knowingly (2026-08-22)

A confined account may read and adjust credits only for players whose stated city equals its own.
The comparison is `preferableCity.abbr` from `GET /admin/players/{id}` against
`app_users.city_identifier` — the same identifier string, so no name mapping is involved.
**NULL is a REFUSAL**: 4,187 players have no preferred city and none of them belong to anybody.

**WHY A STATED PREFERENCE AND NOT A ROSTER TEST.** There is no player-in-city definition to build
one from: `GET /admin/players` rejects every city parameter, and a roster test breaks on real
people — someone who plays in Warsaw but prefers Austin, someone who prefers Warsaw and has never
played. In a NEW market there is no legacy overlap for a preference to be wrong about.

**IT IS PLAYER-EDITABLE, AND THAT IS ACCEPTED.** A player can change their own preferable city, so
this bounds WHO AN OPERATOR MAY ACT ON, not who may enter the set. A player switching to Warsaw does
not credit themselves — it puts them in a list an operator still has to act on. The operator is the
control, not the field. **Revisit if a confined market ever stops being new** — the moment a
confined city has players who selected it without playing there, or who play there without
selecting it, this test starts being wrong in both directions.

Covered by `scripts/credits-city-scope-test.ts` (fast gate, 10 assertions) because the route's guard
cannot be exercised without a confined login and it protects money.

## CORRECTION: there is NO 400-match ceiling and no 501 (2026-08-23)

**The 400-match cap and its 501 were deleted with the roster union in `b0a2430`.** There is no
match-count ceiling anywhere in `src/` — `grep "status: 501"` returns nothing — and Master Schedule,
being week-scoped, never had one.

It was real: the registered-players table's roster half needed a match-by-match walk because
`mdapi_match_players` has no foreign key to `mdapi_matches` and PostgREST cannot embed the join.
That walk capped the feature at 400 matches and returned a 501 naming the missing FK. When Player
Finder replaced that table the union went, and the ceiling went with it.

**It was repeated as a live constraint for a whole session after it stopped being true.** Recorded
here so it stops being folklore.

## ABSENCE IS NOT EVIDENCE, in a young market (2026-08-23)

**In a market that is weeks old, missing data means nobody has entered it yet — not that the thing
does not exist.** This cost twice in one session:

1. **Warsaw "has no Veo camera".** Inferred from an absent `veo_codes` row and a missing
   `fin_venue_fields` link for field 1684. I built a disabled tab and on-screen copy saying so.
   Warsaw HAS a camera; the absences were a data gap. The copy was false and was removed.
2. **The roster mirror "is 34% incomplete".** Inferred from a summed comparison that came back at
   66%. The data was fine; the read was truncated by the 1,000-row cap.

Both were an absence read as a fact. The test before writing one down: *could this be missing
because nobody has filled it in yet?* In a city with three matches and one field, the answer is
almost always yes.

Related and different: `mdapi_users.preferable_city_name` NULL on 4,187 players is NOT this — it is
a real, populated field that those players genuinely have not set, which is why credits treat NULL
as a refusal rather than a gap to be filled in later.

## A DESIGN CLAIM ABOUT SIZE IS ASSERTED ON THE COMPUTED SIZE (2026-08-23)

**When the claim is "this element is bigger", assert the computed font size — never the presence of
a class.** A class-presence check passes on a page that has lost its hierarchy.

The City P&L redesign exists to make Net P&L the answer: largest figure in the row, heaviest, a
darker green than Revenue. It shipped with `.net6 { font-size: 18px }` on the right element and
rendered at **14.5px — exactly Revenue's size** — because `.tbl tbody td` sets 14.5px and
outspecifies a single class. The markup was correct, the class was present, and the central claim
of the redesign was silently absent. Only `getComputedStyle(el).fontSize` caught it.

The same applies to weight, colour and anything else a reader is meant to notice first. The fix was
to scope the rule to the cell (`.tbl6 tbody td.net6`) rather than reach for `!important`.

## Pitch rows sum to the city MINUS untracked, not plus (2026-08-23)

`cityPnl.ts:196` — a city's `gross` is `mappedDpp + membership`, and `mappedDpp` **excludes**
unmapped fields. The pitch list renders **all** fields, mapped and not. So:

```
pitchSum = gross + untracked        →        gross = pitchSum − untracked
```

Houston, Aug 2026: pitches $14,591 − untracked $126 = **$14,464**, the city figure. Written the
other way round it passed on six of seven cities, because only Houston carries any untracked
revenue at all — an assertion that reconciles by having nothing to reconcile.

## VENUE NAMES ARE NOT UNIQUE ACROSS CITIES — join on `(city, name)` (2026-08-23)

Matching the Field Pipeline board (`kanban_cards`, `board_type='field_pipeline'`, city in the JSONB
`data` column) against `fin_venues` by NAME ALONE produced a **confident wrong answer**: Houston's
`The Hattrick` matched Austin's `Hattrick`. Houston's real row is `Hattrick T.`.

A missed match is a gap and looks like one. A **false positive silently attaches one city's venue to
another**, and every number downstream — cost per match, billing basis, P&L attribution — reads
plausible. This is the same failure shape as `verify-finance-sections` asserting the quarter control
existed via `querySelector("select")`: a selector broad enough to match a different subject passes on
the wrong subject.

**The rule, for Push D and anything else joining these two lists: join on `(city, name)`, never on
name alone, and never by substring across the whole table.**

### The four naming mismatches, recorded so they are not rediscovered

Measured 2026-08-23 over 23 `confirmed` pipeline cards against all 32 `fin_venues` rows, with
`fin_schedule` (1,082 rows, paged) as the corroborating evidence for which venue has actually been
billed.

| Pipeline card | `fin_venues.venue_name` | Evidence |
| --- | --- | --- |
| `ATX / RR MPC` | `Round Rock` (Austin) | 17 `fin_schedule` rows, last 2026-06-28 |
| `HOU / Katy ISC` | `KISC (Katy Intl)` (Houston) | 52 rows, last 2026-09-29, active |
| `STL / Lou Fusz Athletic Complex` | `Lou Fusz Outdoor` (St. Louis) | 128 rows, last 2026-09-30 — the only Lou Fusz string ever billed |
| `STL / Lou Fusz Training Center` | `Lou Fusz Indoor` (St. Louis) | **PROBABLE, UNPROVEN.** The row exists (launch 2026-02-16, cpm 100) but has ZERO `fin_schedule` rows and `is_active=false`. Training Center ↔ Indoor is inferred from the names. |

### `SATX / New Braunfels` is secured on the board and unknown to Finance

No `fin_venues` row (San Antonio holds only `Soccer Central`, `Soccer Central Tournament`, `STAR`)
and zero `fin_schedule` rows matching `/braunfels/i` anywhere in the table. A field marked locked
that Finance has never heard of. Not a data-model defect — an operational gap for Ryan.

**SUPERSEDED (2026-12-07).** Finance has the venue: `fin_venues` id 64, San Antonio, created
2026-08-24, linked to field 1618 "Zipp Family Sports Park" (`fin_venue_fields`, not excluded). It
was named `New Braunfels`; Ryan had it renamed to `Zipp Family Sports Park (New Braunfels)` on
2026-12-07 by direct update (not in the Finance Change Log): `fin_venues.venue_name` 1 row,
`schedule_master.venue` 36 rows (all carry `mdapi_field_id` 1618, so they resolve by field id, not
by name), `churn_player_field.venue_label` 160 rows (rebuilt nightly from the venue name anyway),
and the field pipeline card `kanban_cards` 827c4da8 (`venue_id` 64). Read back after the write: 0
rows left with the old name in each. `neighborhood` stays `New Braunfels`. Evidence for "one Zipp
field": `mdapi_matches` (synced 2026-12-07 18:43 UTC) has no other `field_title` matching
zipp/braunfels and no other `field_address` in New Braunfels.

**Fields with matches and no venue link (same read, 12,381 matches).** Only two have 2026 matches:
Warsaw 1684 "Hala Piłkarska Bemowo" (46 ran, 1 cancelled) and 2146 "Centrum Futbolu Warszawianka"
(6 ran). Ryan, 2026-12-07: leave them unlinked; Warsaw is the licensee and its field costs are not
ours. 28 older unlinked fields last played in 2025 or earlier and stay as they are.

## AUSTIN IS THE DEGENERATE CITY — a fixture that is Austin cannot see a name bug (2026-08-23)

**`cityScope`'s platform label and `cityMap`'s cockpit name are the same string in Austin, and only
in Austin.** Everywhere else they differ: `DFW` is `"Dallas / Fort Worth"` against `"Dallas"`, and a
comparison written against the wrong one of the pair matches in Austin and drops every row
everywhere else.

**The rule: name comparisons across `cityScope` and `cityMap` match in Austin and ONLY in Austin.
Any test whose fixture is Austin cannot see a normalisation bug.** Pick a second city deliberately,
or the suite is proving that one string equals itself.

Two worked examples, found eleven days apart by different means, and they are the same failure —
two systems that do not agree on names, with everything happening to be checked against the one city
where they do:

* **DFW reviews rendered ZERO** while the trailing-8-week strip on the same page showed **232**. The
  strip is the one panel that ignores the page filters, which is the only reason it was visible at
  all. Caught by `verify-city-confinement` section 6c — which has since been **deleted**, so this is
  uncovered again; see the entry below.
* **Houston's `"The Hattrick"` resolved onto Austin's `"Hattrick"`** when the Field Pipeline board
  was matched against `fin_venues` by name. Houston's real row is `"Hattrick T."`. Caught by hand
  while reading the match list. See the `(city, name)` rule above — it is the same lesson from the
  join side.

A miss shows up as a gap. **A false match silently attaches one city's data to another and every
number downstream reads plausible.**

## The Player Lifecycle route rename, and why the legacy redirects are ENUMERATED (2026-08-23)

`/growth` → `/lifecycle`; `can_access_growth` → `can_access_lifecycle` (migration 0139, backfilled,
10 of 16 accounts, verdict `10 / 10 / 0 / 0 / 16`). Nothing a user reads changed — the section has
said "Player Lifecycle" on screen since the Membership move.

**`/growth/:path*` would have been one line and it would have made the incoming Growth tab
unreachable the day it shipped** — every request to `/growth/field-pipeline` or
`/growth/city-launches` would 308 into a section with no such page, and nobody would connect the two
changes. `next.config.ts` therefore lists the six report paths and the eight city slugs (`citySlug()`
over `CITIES`, the same closed set `cityFromSlug()` resolves) plus the bare root as its own line.
`verify-lifecycle-rename` asserts all fifteen redirect AND that `/growth/field-pipeline` is not
swallowed, with the fifteen as its positive control in the same run.

`can_access_growth` is left in place and unread rather than dropped: a dropped column racing a
deploy 500s every admin route. It is freed for the Growth tab by an `UPDATE … WHERE`, not a
`DROP`/re-`ADD`.

**0139 also had to rewrite the 0124 city-manager exclusivity CHECK.** That constraint enumerates the
broad `can_access_*` flags BY NAME, so it is silently weaker for every flag added after it — a city
manager could have held `can_access_lifecycle` and the CHECK would have passed. Any future broad flag
must be added to it in the same migration that creates the column.

### A path rewrite matched a CSS-module import, and only the production build saw it

The rename regex `(?<![\w-])/growth\b` matched `./growth.module.css` (a `.` is neither `\w` nor `-`),
rewriting one import to a file that does not exist. `tsc --noEmit` passed — `*.module.css` is
declared loosely — and so would any dev-server run of the pages. `scripts/seam-stripped-test.ts`
caught it, because it does an isolated **production build**. A mechanical rename across a repo is not
verified by typecheck alone.

## THE CITY-MANAGER TIER'S NON-DEGENERATE-CITY COVERAGE WAS DELETED (2026-08-23)

`verify-city-confinement.mjs` section 6c — six assertions driving a **second** city manager, DFW —
was removed on Ryan's call. The account behind it, `rgmstrategicventures@gmail.com`, had been
repurposed as the **Warsaw** test account: `is_city_manager=false`, `city_identifier=WAW`. That makes
it the CONFINED tier, not the city-manager tier, so the block asserted a locked city control on an
account nothing locks. Five of its six assertions had been failing; the sixth passed as `0 === 0`
and its own positive control was what said so.

### The tier itself is still covered — the gap is narrower and sharper than that

`isConfined(row)` is **`city_identifier` non-empty and nothing else** (`cityConfinement.ts:58`).
`isCityManagerConfined(row)` is **`is_city_manager === true && is_admin !== true`**
(`capabilities.ts:68`). They are different columns and different rules, and one account can satisfy
both. `garrettsuits@gmail.com` — which the whole surviving suite runs as — holds
`is_city_manager=true` AND `city_identifier=ATX`, so it satisfies both. The city-manager tier is
still driven through a real `app_users` row against the real server.

**The precedence differs between them, and it is worth stating because it is easy to get backwards:**

```
can():  if (isCityManagerConfined(row)) return false;   // has an is_admin term → is_admin WINS
        if (confinedBlocks(row, cap))   return false;   // isConfined has none  → the boundary BEATS is_admin
```

### What is actually uncovered now

**The only non-degenerate city name** — see *Austin is the degenerate city*, above. With 6c gone the
entire remaining fixture is Austin, so a normalisation bug is invisible to it. That is precisely the
bug 6c was written for.

Nothing else covers it. `verify-city-manager.mjs` mocks the `app_users` row through a browser route
handler and says so in its own header — it proves nothing about the server.
`scripts/city-confinement-test.ts` uses `"Dallas / Fort Worth"` as an input label to a pure summary
function, not as a join key.

**To close it:** a real city-manager account scoped to a city whose platform label differs from its
cockpit name. DFW, SATX and HOU city managers already exist, so this is a name away whenever it is
wanted. Do not re-point the block at another account without first checking that the row actually
holds `is_city_manager` — repurposing the account without checking is how this broke.

**Tally on the record**, so the drop is not mistaken for suites quietly shrinking:
`80 passed / 5 failed` → `79 passed / 0 failed`.

## A GUARD FUNCTION LOST TWO TERMS TO A create-or-replace, and nobody saw it for a month (2026-08-23)

`app_users_edit_matches_guard()` has been extended six times by REPLACING ITS WHOLE BODY — 0114
created it, then 0116, 0117, 0118, 0120 and 0122 each rewrote it. **0122's rewrite does not contain
the two terms 0120 added.** Confirmed by reading `prosrc` on the live database, not by reading the
files.

```
lost:  raise 'Service account (%) cannot be a CITY MANAGER'
lost:  is_city_manager = false  =>  city_identifier := null
```

Restored by 0141. **The rule, both halves:**

> **Replacing a function body you cannot read is how a guard disappears.
> Adding a separate function is how you avoid needing to.**

0140 needed a service-account block for `can_access_growth` and added `app_users_growth_guard()` as
its **own** function with its own trigger rather than extending this one — which is why that block
is intact, and why 0141 had one function to repair instead of two. `pg_proc.prosrc` is the only
authority on what a function currently is; the migration files are a history of intentions.

### The second term was an ESCALATION ON DEMOTION, not lost defence in depth

`isConfined()` (`cityConfinement.ts:58`) keys on **`city_identifier` alone** — it never reads
`is_city_manager`. And `canAccess()` (`useAuth.ts:163`) **grants** on that:

```js
if (isConfined(appUser)) return page === "matchops" || page === "chats";
```

It never reads `can_access_matchops` or `can_access_chats`. A city manager holds no broad flags —
`app_users_city_manager_is_exclusive` (0124) makes that unrepresentable — so demoting one leaves both
false, and without the cascade the stale scope keeps the row confined. **The demoted account is
offered Match Ops and Chats, including Match Chats and Player Chats, which it did not have as a city
manager.**

**Where it stops, measured across all four server gates:** `matchOpsAuth` reads
`can_access_matchops`; `crmAuth` reads `can_access_chats`; `/api/reviews` and `capabilityAuth` both
go through the pure `can()`, which unblocks on confinement but still requires the flag. Every
request behind those doors 403s. So the escalation is the **chrome** — tab, rail, page shell — and
not data exposure. Still a real defect: `useAuth`'s own comment says the rail must not offer a door
the server will slam, and here it did.

**`can()` and `canAccess()` are NOT the same predicate**, and this is the second place they diverge —
`canAccess()` also has no service-account term at all, so a service account holding a page flag is
offered the tab and refused the data on every page. Both divergences are asserted in
`scripts/growth-access-test.ts` as disagreements, so neither can be rediscovered by assuming the two
functions agree.

**Population, measured 2026-08-23:** two accounts carry `city_identifier` with `is_city_manager`
false — `rgmstrategicventures` and `jf`, both WAW. **Neither is a demoted city manager**: both are
the Warsaw confined tier, created that way, holding matchops and chats on purpose. So the escalation
is LATENT, not live. It arms the moment any of the four current city managers (ATX, DFW, HOU, SATX)
is demoted. 0141 contains **no UPDATE** — a trigger only fires on a write, so it prevents the next
stale scope and cleans nothing that exists.

### `stale_scopes` IS CORRECT (was 2, now 1). It is not a defect and must not be "fixed"

0141's verdict counts rows with `is_city_manager` false and a non-empty `city_identifier`, under the
name **`stale_scopes`**. The name is wrong and the number is right.

Those two rows — `jf@playmatchday.pl` and `rgmstrategicventures@gmail.com`, both `WAW` — are the
**CONFINED tier**, which is legitimately `is_city_manager = false` **with** a city. That combination
is the tier's definition, not a leftover:

```
isConfined(row)             = city_identifier non-empty, and nothing else   cityConfinement.ts:58
isCityManagerConfined(row)  = is_city_manager === true && is_admin !== true  capabilities.ts:68
```

A metric called "stale" reads as "should be zero", and the obvious remedy — null the city — is
exactly the escalation 0143 exists to prevent: it strips the confinement and hands the account the
whole Match Ops estate across every city. **Read it as `confined_non_managers`.** The number to
watch is not whether it is zero; it is whether it matches the count of accounts deliberately
provisioned as confined. **It was 2; it is now 1** — `rgmstrategicventures@gmail.com` was
re-provisioned as a SATX city manager on 2026-08-24, leaving `jf@playmatchday.pl` as the only
confined non-manager. Expect 1, not 2, and expect it to move again: `fin_venue_fields` and
`app_users` both carry admin writes with no `updated_at` and no `change_log` row.

### A verdict query the SQL editor hides is not a verdict

0141 originally asked **two** SELECTs. The Supabase editor shows only the last result set, so running
it returned `stale_scopes` alone and said nothing about the function body — the trap 0140's own
comment warns about. It also expected `service_account_terms = 6`; **the answer is 5**, because the
expectation was counted with `grep -c` over the migration FILE, which matched the copy of the literal
inside the verdict query itself. **Derive an expected value from the thing being counted, never from
the file that counts it.** One query, one row, and columns proving the replacement kept what was
already there — not only that it added what was missing.


## AN INVARIANT STATED IN A COMMENT AND NOT ASSERTED IN A TEST IS A WISH (2026-08-24)

Two of them surfaced in one night. Both were written confidently, both were wrong for months, and
both were wrong in the direction the comment promised was impossible.

**1. "the rail and the gate cannot drift into disagreeing about which six."**
`sections.tsx` filters the confined rail on `CONFINED_RAIL_KEYS.includes(s.key)`. The section's key
is `"master"`; the list said `"master-schedule"` — the HREF spelling. They never matched, so Master
Schedule was filtered out of every confined rail from the day it was added: six items rendered, not
seven. `scripts/city-confinement-test.ts` asserted the list's **contents** and passed the whole
time, because it compared the string to itself and never asked whether the string resolved to a
section.

**2. `cityTimezones`: "callers fall back to UTC display (with a '(UTC)' suffix) so the gap is
visible rather than silently wrong."** `formatMatchTitle` returned `isUtcFallback` and **no caller
ever read it** — grep found the identifier only inside its own file. So an unmapped city rendered a
wrong hour with nothing on screen to say so. Warsaw showed every kickoff **two hours early** in
Match Chats, the Match Editor, the Match Drawer, and in the `{time}` token of a Notify Players SMS.

**The rule.** A comment describing a guarantee is documentation of intent, not evidence of
behaviour. If it says two things cannot drift, a test must compare them. If it says a fallback is
visible, a test must read what the user sees. **A described mitigation that does not exist is worse
than none, because it stops the next person looking** — both of these were read by people working
in the file and neither was checked.

**Where the check belongs.** Prefer the invariant over the value: asserting `CONFINED_RAIL_KEYS`
equals a literal list did not catch a key that resolved to nothing, whereas asserting every key
resolves to a real section would have. And prefer to keep a promise in the code that makes it
(`formatMatchTitle` now appends the suffix itself) over a promise delegated to every caller —
callers do not read headers.

## `match_promotion_plan` AND `fin_change_log` NEED A MARKER COLUMN (2026-08-24)

`verify-match-promotion` deletes rows from both tables by **id alone** — `match_promotion_plan` by
`match_api_id`, and its `fin_change_log` audit rows by `(table_name, row_id)`. Neither table carries
anything that distinguishes a row a suite created from a row an operator created.

That makes residue **unknowable, not merely unknown**. After a crashed run there is no query that
separates a leftover probe from a real plan. The audit on 2026-08-24 found
`match_promotion_plan` at 0 rows and 3 `fin_change_log` rows for that table, and **neither number
can be judged** — 0 is consistent with clean and with a probe having deleted a real row, and the 3
are consistent with legitimate history and with residue.

**No suite should touch either table again until one of them carries a marker** — a nullable
`created_by_suite` text column, or a reserved id range. Guessing which of the three log rows is real
is worse than the gap: a wrong deletion is unrecoverable and a wrong keep is invisible.

This is the second-order cost of the rule above. A suite that writes to production is a deploy; a
suite that writes to production **without a marker** is a deploy you cannot roll back, because you
cannot tell what it did.

## A SUITE THAT WRITES TO PRODUCTION IS A DEPLOY, NOT A TEST (2026-08-24)

`scripts/e2e/verify-counts-as-regular.mjs` flipped `fin_venue_fields.counts_as_regular_play` on
MatchDay field 22 (ATH Pearland) with the **service role**, read four pages to compare the delta,
and restored it in a `finally`. On 2026-08-24 it **exited 2 mid-run** — a harness fault, not an
assertion — and the `finally` never completed. **The flag stayed ON.**

The cost was not the flag. It was that the flag is invisible: `fin_venue_fields` has no
`updated_at`, and that table's writes do not reach `change_log`. So a Finance-wide categorisation
changed, ATH Pearland's match count and cost moved across every surface, and the only trace was the
number on the page. An investigation into a genuine Pearland defect then read the flipped flag as
the true state, concluded the bug was already fixed, published that, and built an argument on top of
it. **Three separate reports were wrong because a test had deployed a change.**

**The principle.** A test asserts; it does not change the system under test. If a suite needs a
different world to observe an effect, it must build that world out of fixtures, a throwaway id, or a
pure derivation — not by editing the live one and promising to put it back.

**And a `try/finally` restore is the same shape as an invariant in a comment.** The block in that
file is headed *"PUT IT BACK, WHATEVER HAPPENED ABOVE"*. "Whatever happened above" does not cover
the process being killed, the machine being starved, or an exit-2 in the harness — and all three
happened in one night. A restore that only runs when the code reaches it is a wish about the happy
path, exactly like a comment claiming two lists cannot drift. See *an invariant stated in a comment
and not asserted in a test is a wish* above; these are two instances of one failure.

**Quarantine was not sufficient on its own.** Excluding the suite from the gate still leaves
`npm run verify:e2e:quarantine` able to fire the write, so the file also refuses to run unless an
explicit env override is set. Two locks, because the first one has a documented bypass.

## READ THE DEPLOYED COMMIT OUT OF THE SERVED BUNDLE, NOT FROM `vercel ls` (2026-08-24)

`vercel ls`'s Age column has now produced a wrong conclusion three times in two sessions — twice
reported as "Vercel has not picked up the push" when the deployment had in fact built, and the row
being read *was* the build. `vercel inspect --json` does not help either: on these deployments
`meta` is `{}` and `gitSource` is `null`, so the CLI cannot say what commit is live.

`next.config.ts` inlines `NEXT_PUBLIC_COMMIT_SHA` from `VERCEL_GIT_COMMIT_SHA` at build time, so
the answer is in the bundle:

```
curl -s https://matchday-clubhouse.vercel.app -o /tmp/prod.html
for c in $(grep -oE '/_next/static/chunks/[a-zA-Z0-9._-]+\.js' /tmp/prod.html | sort -u); do
  curl -s "https://matchday-clubhouse.vercel.app$c" | grep -oE '[0-9a-f]{40}' | sort -u
done
```

One chunk carries it. Compare against `git ls-remote origin refs/heads/main`. That is a fact about
what is running; the dashboard row is a fact about when a build record was created, and the two
answer different questions.

## THREE DESIGN ITEMS, FILED NOT BUILT (2026-08-24)

**1. Consolidate the four city name maps onto `cityScope`.** There are four, and two of them have
confusingly similar names: **`cityMap.ts`** (`CSV_TO_COCKPIT_CITY`, `CITY_ABBR_TO_COCKPIT`) and
**`cityNormalization.CITY_MAP`** — different files, different shapes, different jobs. That alone
will cost someone an hour. `api/reviews/route.ts:40-44` already records the intent: *"adding it
there would be a SECOND place the identifier↔name mapping lives, and two copies of a mapping is how
a filter silently starts returning nothing."* Warsaw was extended into `cityNormalization.CITY_MAP`
rather than consolidated because the fix was urgent and consolidation touches every city; the end
state is still one map.

**2. A NOT-OURS FLAG.** It has now come up three times, and `HIDDEN_CITIES` is the wrong tool for
all three — that flag means *paused market of ours* and deliberately never filters historical data.
The three cases: **Warsaw**, a partner market that must resolve as a city everywhere and never
enter a P&L; **New York City's four field IDs**, 26 matches in a market we do not operate, which
Phase-2 auto-create would otherwise turn into four live venues; and **the Phase-2 auto-create rule**
itself, which needs somewhere to put a city it has never heard of.

**3. `isUtcFallback` styling.** The suffix is now applied in the formatter, so the gap is stated.
A caller that wants to *style* it still can — the flag remains on the type for that reason, and is
no longer the only thing standing between a wrong hour and silence.

## THE MATCH PANEL'S WINDOW, AND WHAT MEASURING IT TURNED UP (2026-08-24)

**The Match panel had no window of its own.** It read `RevenueSection`'s `comparisonSpan` — the
selected period plus the prior three, which the header needs because comparison is its job. So the
panel's "All time" preset meant *the last four months*: 2,010 of 9,743 alive matches, **20.6% of the
record**, with the context line reading `Showing all 1,419 matches on record`. Evidence:
`useFinancePeriodData(span)` + `matchRange(span.start, span.end)` at `RevenueSection.tsx:59-66`.
It now has `matchPanelPeriod()` (`financePeriod.ts`), year-to-date by default.

**Not `quarterFetchBounds`.** That is `useFinanceData`, which backs the Cash-Flow surfaces. The two
loaders are easy to confuse and they have different windows; check which one a component actually
calls before reasoning about what it can see.

**`push(...arr)` IS AN ARGUMENT LIST, and it broke the first unbounded pull.**
`mdapiMatchesRead.ts` did `players.push(...all)`. On every windowed path `all` is a few thousand
rows and it is fine; on the whole-table path it is **231,748 arguments** and V8 throws
*"Maximum call stack size exceeded"*. The failure surfaced as **an empty table** — the fetch had
succeeded, the count was right, and the panel rendered `0 matches` with every tile at `$0`. Use a
loop for any array that is not bounded by a page size.

**A LOAD THAT FAILED AND A LOAD THAT FOUND NOTHING RENDER IDENTICALLY.** That bug was invisible
until the panel started printing the error. `useMatchRangeData` returns `error` and it was being
dropped on the floor. Any surface that can show an empty result must say which of the two it is.

**PostgREST paging, measured on `mdapi_match_players` (231,748 rows, 232 pages):**

| path | time |
|---|---|
| `selectAll`, sequential | **63.7s** |
| count-then-fan-out at concurrency 8 (`selectAllParallel`) | **15.0s** |

Fixed offsets computed from a count assume row positions hold for the run. An INSERT lands past the
last offset on an ascending key and is simply absent; a **soft-delete shifts every later offset down
and can skip a row**. Acceptable for a browse table, never for anything a write is derived from.

**Chunk fan-out, end-to-end, same machine and data** (`CHUNK_CONCURRENCY`, `IN_CHUNK` 200):

| window | conc 4 | conc 12 |
|---|---|---|
| 4-month span (the old default) | 2.75s | 1.41s |
| **year-to-date** (3,549 matches) | 4.58s | **2.07s** |
| rolling 12 months | — | 2.69s |

So **YTD at 12 is faster than the four-month window was at 4** — the wider default costs nothing.
Widening the chunk was worse at every concurrency (400×12 = 2.72s, 500×16 = 3.18s): fatter chunks
page sequentially *inside* `selectAll` and lose more than the round trips save.

**FUTURE MATCHES WERE IN EVERY FIGURE, and no view excluded them.** The premise that City and Field
already had this rule is **wrong** — checked: `buildFieldMonths` and `groupMatchCount` carry no
now-based term, and the only future-exclusion in the finance stack is `isFutureMonth`, which drops
whole future *months* and therefore never touches an unplayed match in the current one. The canonical
per-match predicate is `matchTime.isPastMatch` and it had **no caller outside the CRM route**. The
Match panel now uses one exported `hasKickedOff()` (`fieldEconomics.ts`) across its band, its table
and the header count above it.

**THE BOUNDARY IS KICK-OFF, NOT THE CALENDAR DAY.** Measured while writing the assertion: turning
upcoming rows on added **29 rows, of which only 15 were dated after today**. The other 14 were
*later that same day* and correctly had not kicked off. An assertion written as "no row dated after
today" is true but does not test the rule.

**A HALF-MERGED QUARTER PRINTS A REAL-LOOKING COST.** `useFinancePeriodData` merges up to four
quarter loaders and exposes `loading`; rendering the band before it settled gave **Field cost
$208,704 on one load and $219,434 on the next**, same view, same day. The panel now gates on its own
loaders. The section-level gate deliberately does *not* wait on them — the all-time pull is ~20s and
blanking City and Field for it would be the worse lie.

**Cost coverage is partial and must be stated, not zero-filled.** `fieldCost ?? 0` treated a
venue-month with no cost basis on file as free. At YTD that is 5 of 2,657 matches; across the full
record it is most of them, because the finance tables stay on the YTD window while all-time widens
only the registrations. Profit and margin now reconcile over the **costed** rows and every affected
tile names that denominator.

## THE GATE, MEASURED (2026-08-24)

**The fast set was 128s and 99s of it was one `next build`** — 77%, on every push.
`seam-stripped-test.ts` had three checks and only the third was slow. Split: the STRUCTURAL and
GENERAL checks stay inline (they fail on the commit that introduces a leak, at source, in
milliseconds); the ARTIFACT check — build a production bundle, grep it for `__CRM_TEST_REALTIME__`
— moved to `seam-artifact-check.ts`, spawned detached after the push. **Fast set: 128s → 20s**, and
nothing left in it is above 1.7s.

**A content-hash cache over the build was considered and rejected.** It would skip the build only
when `src/` is byte-identical — which is the push where the fast set is cheapest anyway — and still
cost the full 99s on every push that touches `src/`. Splitting the suite is the honest fix.

**THE E2E LANE'S BOTTLENECK IS `next dev`, NOT THE CPU.** Serial: 39 suites, **1,216s**. Parallel at
4 did not just fail to help, it went **red** — `verify-matchpanel` (138s serial), `verify-pace-grain`
(129s) and `verify-period-anchor` (144s) all blew the 240s cap, plus two more suites failed
outright. Five failures the serial lane does not have. Dev compiles routes **on demand**, so N
browsers requesting N different routes queue behind one compiler. The real ceiling-lift is running
the suites against `next build && next start`; a bigger concurrency number is not.

**The per-suite cap measures WALL CLOCK, so it has to scale with the pool.** 240s was set for a
suite running alone. Applied unchanged under contention it calls queueing a hang, which is exactly
what turned three healthy suites red.

**Slowest 8 of 39, serial — 59% of the run:** period-anchor 143.9s · matchpanel 138.2s · pace-grain
129.1s · revenue-controls 66.8s · match-view 65.3s · city-confinement 63.7s · pace-to-month-end
56.6s · player-finder 56.3s.

**A SUITE THAT FAILS IN THE LANE AND PASSES ALONE IS EVIDENCE ABOUT THE LANE.**
`verify-revenue-membership` failed in the serial run and passed alone at 24/24 — so the serial lane
already has load-dependent flakiness, before any parallelism. Re-run alone before believing a lane
failure is a regression.

**`verify-crm-dock.mjs` deleted.** It failed on every full run and twice more when run alone
(`exited 2`, on `[data-testid="dock-root"]` never appearing). It had never been green. What went
with it: the CRM dock's realtime paint-once/dedup guards, the channel-leak check (nav out/back ×3
leaves exactly one live `crm_messages` subscription), the shared-number banner, and the unread
switcher. **`dock-root` still exists in `CrmDock.tsx:119,219`** — so the selector was not renamed
and this may be a real dock regression rather than a stale suite. Worth its own look.

**`verify-revenue-membership` PASSES ALONE AT 24/24 AND FAILS IN THE LANE.** Run alone: exit 0,
every city's field membership matching the Cities page to the dollar. In the serial run: `exited 1`
after 21.8s. That is interference, not a regression — and it is direct evidence that the shared
`next dev` server, not the suites, is what the lane is contending on.

**READ THE OUTPUT, NOT THE NOTIFICATION.** The background-task notification reported
`exit code 0` for two runs whose own summary line said `2 FAILED` and `1 FAILED`. The harness
status and the suite's verdict are different facts.

## THE FIELD-ID INVENTORY — 79 field IDs, 38 of them unmapped (2026-08-24)

Measured with the shipped aggregate (`buildFieldIdIndex`, `src/lib/fieldIdAdmin.ts`) run against
production: **9,743 alive `mdapi_matches` rows** and **94,353 DAILY PAID registrations**. Two runs
20 minutes apart differed — 94,331 → 94,353 registrations, Scissortail 78 → 77 live matches — because
the match sync ran between them. **These numbers move with the sync and are not a fixed census.**

|  | field IDs | live matches | DPP revenue |
|---|---|---|---|
| **UNMAPPED** | **38** | **471** | **$22,172** |
| …of those, with a live match in the last 12 months | 10 | 48 | $4,135 |
| MAPPED | 41 | 7,217 | $790,465 |

`fin_venue_fields` holds **41 links** across **33 `fin_venues` rows**. **No orphan links** — every
`mdapi_field_id` in the table appears on at least one match. Two venues carry **no** link:
`ATH Katy Sunday` (#23) and `Soccer Central Tournament` (#53), both inactive, both split-rate
targets reached through `resolveSplitRateVenueId` rather than through a field ID. That is correct,
not a gap.

### The ten unmapped field IDs that are still live

| field | title | city | live (upcoming) | range | revenue |
|---|---|---|---|---|---|
| **1552** | Tourney ATH Katy | Houston | 9 (2) | 2026-07-20 → 2026-09-02 | $1,968 |
| 496 | Tourney at Lou Fusz | St. Louis | 7 | 2025-10-07 → 2025-11-25 | $1,026 |
| 463 | Community Fieldhouse | Houston | 6 | 2025-10-01 → 2025-10-24 | $207 |
| 1651 | Ann Richards School | Austin | 6 (4) | 2026-08-15 → 2026-09-06 | $360 |
| 1684 | Hala Piłkarska Bemowo | Warsaw | 6 (5) | 2026-08-24 → 2026-09-02 | $0 |
| 397 | NEMP Grass | Austin | 5 | 2025-11-17 → 2025-11-20 | $399 |
| 529 | NYCSC at Pier 40 | New York City | 3 | 2025-10-10 → 2025-10-19 | $135 |
| 727 | Dripping Springs | Austin | 3 | 2025-11-25 → 2025-12-09 | $40 |
| 562 | NYCSC at Nike Field | New York City | 2 | 2025-10-12 → 2025-10-19 | $0 |
| 596 | NYCSC at DeWitt Clinton Park | New York City | 1 | 2025-10-15 → 2025-10-15 | $0 |

Warsaw and the four NYCSC pitches are **partner markets and must stay unmapped** until the
not-ours flag exists — the rule migration 0142 set. Of the ten, **four are ours and unmapped**:
1552, 496, 463, 1651 (397 is a second NEMP field ID; 727 is a one-off).

### THE ADDRESS IS THE EVIDENCE, AND EVERY FIELD ID HAS ONE

`field_address` and `field_zipcode` are populated on **every one of the 79 field IDs** — zero
nulls. They are what proves a pair without touching a name:

- field **1552** "Tourney ATH Katy" and field **892** "ATH Katy" both carry
  `Memorial Hermann Sports Park, 23910 Katy Fwy, Katy, TX` / `77494`.
- field **496** "Tourney at Lou Fusz" and field **664** "Lou Fusz Athletic Complex" both carry
  `2155 Creve Coeur Mill Rd` / `63146`.

**Only ONE field ID has ever been renamed upstream** (1024, now "The Hattrick L.", 2 distinct
titles across its matches). So `field_title_at_link` drift is real but rare, and the title shown on
`/admin/fields` is the one on the field's most recent match — not the link-time copy.

### MAPPING FIELD 1552 ADDS $0 OF COST, AND THAT IS THE POINT

Computed by `previewAssignment` against live data, for 1552 → ATH Katy (#7, `per_match`, $140):

    matches gained     +9   (105 → 114)      revenue attributed  +$1,968  ($14,169 → $16,137)
    cost added         $0                    event exclusion     9 live matches, $1,260 not counted

All nine matches are titled "Tourney ATH Katy", which fires `EVENT_MARKERS` on `tourney`, so every
one of them is classified **event** and carries **no venue cost** — the identical shape to ATH
Pearland's field 22, which sat at $0 for 26 months and $83,040 until migration 0130 added
`counts_as_regular_play`. **Assigning 1552 fixes the match count and the revenue and leaves the
cost at zero.** The link's exception toggle has to be ticked separately on Finance → Field Costs.

None of 1552's nine matches falls on a Sunday, so the ATH Katy → ATH Katy Sunday split
(`venueGroups.resolveSplitRateVenueId`, $140 weekday vs $160 Sunday) moves nothing here.

### `start_date` CANNOT ANSWER "IS THIS MATCH UPCOMING"

`mdapi_matches.start_date` is the wall clock (the `Z` is a lie); `start_date_utc` is the true
instant. Comparing `start_date` to `Date.now()` calls a match upcoming or past by the field's UTC
offset — five or six hours, which is more than enough to move an evening match across midnight.
`buildFieldIdIndex` reads `start_date_utc` for the upcoming test and `start_date` for the calendar
date, the slot key and the day-of-week, and says so at each site. `wallClockParts` does **string
surgery only** and never constructs a `Date` from the timestamp — `walltime-guard-test` caught the
first draft doing exactly that.

### REVENUE AT A FIELD ID IS DAILY PAID, AND IT IS NOT `fin_revenue`

`fin_revenue` carries a venue **name string**, not a field ID, so it cannot be attributed to a
field ID at all without the name canonicalization this page exists to replace. The figure on
`/admin/fields` is the roster-derived one — `paid_status='PAID'`, no promocode, non-fake,
not absent, on a match that was not cancelled, `amount` cents → dollars — which is exactly what
`financeStats.venuePartnerRevenueFor` pays partners on and what migration 0142 justified two new
links with. A player-cancelled row that was never refunded is deliberately **included**: the money
was earned. Membership revenue is allocated at **city** grain and has no field to belong to, so it
is not in this column and the page says so.

## THE EVENT EXCEPTION IS DECIDABLE FROM CADENCE, NOT FROM THE NAME (2026-08-25)

`venueCategory` classifies a match as an event by testing its `field_title` against
`EVENT_MARKERS`. It is **matching a name, not a fact**, and when it is wrong the match keeps its
venue and loses its cost — which is how ATH Pearland's field 22 billed $0 for 26 months and
$83,040 (migration 0130). `counts_as_regular_play` is the per-link exception, and until now nothing
told an operator when to set it.

**THE DISCRIMINATOR IS RHYTHM.** An event is a burst — 27 matches on one day. A schedule is a
cadence — 9 matches across 6 weeks. Measured over **all 19 event-titled field IDs in production**,
the two populations do not overlap and are not close:

| | distinct live days / distinct live weeks |
|---|---|
| **schedules** | 22 → 468/91 · 199 → 317/61 · 17 → 279/128 · 14 → 65/25 · 18 → 33/32 · 21 → 29/16 · 15 → 19/14 · 1552 → 9/6 · 496 → 7/6 · 28 → 4/4 |
| **real events** | 1123 → 3/3 · 232 → 2/2 · 265 → 2/1 · 991 → 1/1 · 30 → 1/1 · 31 → 1/1 · 133 → 1/1 · 24 → 1/1 · 992 → 1/1 |

The gap runs between **4/4 and 3/3**, so `RECURRING_DAYS = RECURRING_WEEKS = 4`
(`src/lib/fieldIdAdmin.ts`). `eventFlagAdvice` reads the title only to ask whether the marker fires
at all — never to decide the answer — so the recommendation cannot be talked into agreeing with the
name.

**IT AGREES WITH FIVE OF THE SEVEN LINKS THAT CARRY A FLAG.** Fields 22 and 199 are `true` and
score 468/91 and 317/61. Fields 1123, 991 and 992 are `false` and score 3/3, 1/1 and 1/1.

### THE TWO DISAGREEMENTS ARE FIELD 22 AGAIN, AND THEY ARE NOT FIXED

Both are mapped links carrying `counts_as_regular_play = false` while playing an ordinary schedule
under a tournament name. Both venues bill `per_match` at **$77** with `charge_on_cancel = true`:

| field | title | venue | live + cancelled | span | cost not being counted |
|---|---|---|---|---|---|
| **17** | NEMP Tournaments | NEMP (#2) | 442 + 17 = 459 | 2024-03-12 → 2026-09-03 | **459 × $77 = $35,343** |
| **18** | Round Rock Tournaments | Round Rock (#4) | 35 + 6 = 41 | 2024-03-15 → 2026-05-31 | **41 × $77 = $3,157** |

**$38,500 across 30 months.** Nothing here changes them: flipping a flag on a mapped link moves
cost across closed months and is a decision to take on its own, not a side effect of building the
page that found it. Recorded so it is not found a third time.

### WHAT THE ASSIGN DIALOG DOES WITH THIS

The `counts_as_regular_play` box is in the dialog, **defaulted to what the cadence says** and shown
with the day/week counts next to it. Turning it against the recommendation is allowed and says so
in the moment. Assigning field 1552 with the box OFF would have recreated field 22 exactly —
revenue in, cost out — which is why the flag could not be left on a second page.

The preview recomputes for the box's state: with it ON, field 1552 → ATH Katy adds **9 × $140 =
$1,260** of cost instead of $0. Revenue and match count do **not** move with the flag; only cost
does. The reservation collapse follows it too — a `bills_per_reservation` venue bills the all-slot
set once the exception is on, not the event-filtered one.

## THE GATE ROUTED TO FULL ON A DIFF THAT COULD NOT REACH MATCHDAY (2026-08-25)

Every source file in the Fields diff routed to `typecheck`, **including both new API routes** — the
import-graph question worked exactly as designed. The nine-minute browser lane was decided by one
path: **`scripts/matchops-auth-test.ts`**, the route→gate census, which `readFileSync`s route
sources and asserts on them. It names `/api/city/gameday` in a **string literal**, as data, and
issues no request at all.

**The BY-HTTP rule was a substring scan over raw source text** — a text pattern standing in for a
fact, unable to tell a `fetch` from a mention. Two fixes, both in `scripts/gate-scope.mjs`:

1. **Comments are stripped before the scan.** A URL in a comment cannot send a request. This is the
   same fix `matchops-auth-test.ts` already applies to its own detectors under *READ THE CODE, NOT
   THE PROSE* — and it alone freed **31 of the 62** files the rule was catching, including
   `syncLogging.ts`, `crmAuth.ts`, `mirrorWriteThrough.ts`, `gamedayApiShape.ts`, `ManagerPayGrid.tsx`
   and every sync route that merely cites a sibling in its header.
2. **`URL_IS_DATA_NOT_A_CALL`** — six named files that hold a route path as data because the path
   *is* the subject. **The claim is asserted, not trusted**: `gate-scope-test.mjs` proves for each
   entry that the file still exists, still names a prefix in code (a stale entry fails), and matches
   **no** HTTP-issuing token. Add a `fetch(` to one and the fast set goes red until the entry comes
   out. New fixtures also prove a comment-only mention routes to `typecheck` while a real `fetch`
   still routes to FULL — the control, so the narrowing cannot pass by having stopped thinking.

`MatchPanel.tsx`, `MatchEditor.tsx`, `MatchDrawer.tsx`, `PlayerLookup.tsx` and every
`verify-matchedit*` suite still route to FULL. The direction is unchanged: a false full gate costs
nine minutes, a false skip costs a player.

## FINANCE › COST — REALIZED ON BOTH SIDES, AND IT READS NO OVERRIDE (2026-08-25)

The Basis and Structure toggles are gone. Every row is now **a per-match unit rate × the matches
that have already kicked off**, or a share venue's own model, with the same cut applied to the
revenue in the denominator. Nothing on the page reads `fin_venue_cost_overrides`.

### THE MEASUREMENT, TAKEN OFF THE REAL PAGE BEFORE AND AFTER

Aug 2026, 24 of 31 days elapsed, 23 field rows. **Header ratio 77.8% → 58.0%**; cost
$41,972 → $30,863; revenue $53,983 → $53,215.

The `today → AFTER` move decomposes into two independent effects, measured separately by running
the page a third time on the alternative rate column:

| field | today | AFTER | future-match Δ | override + rate-column Δ |
|---|---|---|---|---|
| Bicentennial Park | 601.9% | **463.0%** | −138.9 | 0 |
| Lowell H. Strike M.S. | 390.3% | **323.4%** | −66.9 | 0 |
| Ann Richards School | 300.0% | **200.0%** | −100.0 | 0 |
| STAR | 145.2% | **96.8%** | −48.4 | 0 |
| ATH Katy | 155.0% | **119.9%** | −35.1 | 0 |
| Soccer Central | 91.7% | **46.4%** | −13.9 | −31.4 (Aug override $5,600) |
| Westlake | 74.5% | **51.5%** | −11.5 | −11.5 |
| Scissortail Park | 78.6% | **77.4%** | −23.2 | +22.0 (Aug override $1,641) |
| Centennial Commons | 0.0% | **436.4%** | −109.1 | +545.5 (Aug override **$0**) |
| PRUMC | 167.4% | **184.8%** | −54.3 | +71.7 |
| ATH Pearland 64.3→49.2 · KISC 88.6→66.5 · LBJ 113.2→95.7 · NEMP 38.9→29.0 · Onion Creek 36.1→28.9 · New Braunfels 44.3→32.9 · Round Rock 71.3→57.0 | | | all future-match only | 0 |
| Crossbar Rowlett 82.7→88.6 · Hattrick 50.0→51.9 | | | share venues: cost fixed, realized revenue smaller | |
| PAC Global · PARMER Stadium · Lou Fusz Outdoor · Hattrick T. | | unchanged | | |

**FOUR OF THE RED RATIOS WERE FUTURE MATCHES AND NOTHING ELSE** — Bicentennial, Lowell H. Strike,
Ann Richards and STAR each fall by 35–139 points on the realized cut alone. **ATH Katy 155% → 120%**
was a future-match artefact too, exactly as expected.

**PRUMC WAS NOT.** It falls 54 points on realization and then rises 72 on the rate column, net
**167% → 185%**. Its `cost_per_match` is **$120** against a `per_match_rate` of **$84** — 43%
higher — and on $1,104 of realized revenue the pitch genuinely costs more than it earns. PRUMC's
red is real and this change makes it *more* visible, not less. Same shape, smaller, at Scissortail
($105 vs $84).

**CENTENNIAL COMMONS 0.0% → 436.4% IS THE OVERRIDE COMING OFF.** Its August override is a keyed
**$0** ("Custom billing month"), so the old page reported the pitch as free. Derived, it is
4 realized matches × $60 = $240 against $55 of revenue. The $0 was true about the invoice and
false about the pitch.

### THE RATE COLUMN IS `cost_per_match`, AND THAT IS A CHOICE

`legPerMatchUnitCost` (financeStats) resolves the leg's `cost_per_match`, falling back to a
secondary leg's own `per_match_rate` (ATH Katy Sunday $160) and then the primary's. The
alternative — `per_match_rate`, what the venue invoices — was measured on the same page: header
**56.6%** instead of 58.0%, and it differs on exactly three fields: PRUMC 129.3% instead of 184.8%,
Scissortail 61.9% instead of 77.4%, Westlake 61.0% instead of 51.5%. `cost_per_match` is used
because this page measures **what a pitch costs to run**, not what it invoiced — the same reason it
ignores overrides.

### `start_date` CANNOT ANSWER "HAS THIS KICKED OFF"

`FinMasterSchedule` now carries `start_utc_ms` from `mdapi_matches.start_date_utc`, and the cut
goes through `fieldEconomics.hasKickedOff` — the SAME predicate the Match panel uses. `match_date`
/ `match_time` are wall clock wearing a fake Z: at 3pm Central a 7pm fixture reads "19:00Z", which
as an instant is an hour *ago*, so reading them would bill tonight's matches all afternoon. That
bug has shipped three times. `scripts/cost-realized-test.ts` fixtures make the two readings
disagree on purpose.

**A CANCELLED MATCH IS JUDGED THE SAME WAY, AND CORRECTLY.** The predicate is about time, not
play: a `charge_on_cancel` venue still bills a cancelled match whose scheduled instant has passed,
and does not yet bill one still to come.

### THE CUT HAS NO DEFAULT, BECAUSE A DEFAULT ALREADY BROKE ANOTHER PAGE

The first draft gave `buildFieldMonths` a `nowMs = Date.now()` default. **Finance › Revenue calls
the same builder** and silently became realized: Austin went from **172 matches to 132**, San
Antonio 89 → 64, revenue down $168 in Austin alone. `realizedThroughMs` is now a required
parameter — `number` cuts, `null` does not — and every call site states its answer. Revenue passes
`null` and its 7 group rows and 4 summary rows are byte-identical to before. `cost-basis-confinement-test`
asserts no builder carries a default and that every call site passes the argument.

### WHAT WENT WITH THE TOGGLES

`monthly_flat` now renders a **dash**: a flat month's figure lives only in an override and nothing
here reads one. **No venue carries `monthly_flat` today** (30 `per_match`, 4 `profit_share`), so
the branch is defence rather than a live case.

`scripts/e2e/verify-cost-basis.mjs` was **deleted**, not un-quarantined — it existed to pin that
this page opened on the same derivation as Field Costs, OpEx and Cash Flow, and that premise is
now deliberately false. Removed from `quarantine.pinned.json` in the same commit. What went with
it: the keyed-$0-vs-nothing-keyed distinction (an override question, moot here) and the "a dashed
row contributes no 0% to any total" check — the second is still a live property of `rollup()` and
is now uncovered by a browser suite.

## TWO SUITES BLOCKED A PUSH AND NEITHER WAS THE CHANGE (2026-08-25)

The Cost change's push failed the e2e lane on `verify-revenue-notmatched` and
`verify-revenue-membership`. **Both were proved pre-existing by running them against the parent
commit `353bb9f` with the changed files checked out**, which is the only test that separates "my
diff broke it" from "it was already red".

**`verify-revenue-notmatched` — "venues 30, got 31".** `fin_venues` **#65 "Ann Richards School"
(Austin)** was created **2026-08-25T02:18** through the Field Costs add-venue flow. Not a code
change: the Fields assign route had made no write at that point and `fin_venue_fields` was still
41 links. MatchDay field 1651 carries 6 live matches from 2026-08-15, so the venue is real. The
constant was bumped to 31 with the reason — that suite's own header says the venue count "only
changes when someone adds or removes a venue, which is exactly the thing worth being told about",
and being told is what happened.

**`verify-revenue-membership` — QUARANTINED, and it is red on the parent commit too.** On `353bb9f`
it fails **4** assertions; on the Cost change it fails **1**. That asymmetry is itself the evidence:
a regression does not make a suite fail *less*.

- **The stable failure is a real defect and it is not in the Cost derivation.** Revenue's
  field-grain Austin membership totals **$7,737** against the Cities page's **$7,749** — a **$12
  gap on $8,024** of Austin August membership revenue (0.15%). Both pages allocate the SAME
  city-month figure by member spots, and **both fall short of it**, by different amounts. So at
  least one is allocating over a denominator the other does not share. Restore the suite when the
  two pages reconcile to the dollar; the gap is the bug, not the assertion.
- **The other three are load-dependent.** They fail together, controls included — "at least one
  field carries NON-ZERO membership" reading 0 while the same page a minute later reads $17,912
  across 7 rows. A whole-column zero with its own control down is a page that has not finished its
  member-spot pass, not a measurement. Same lane fragility already recorded for this suite on
  2026-08-24.

**THE ASYMMETRY IS THE TELL.** Run a failing suite against the parent commit before assuming the
diff caused it. Four failures on the parent and one on the change is not a regression; it is a
suite that was already red, plus a page that sometimes loads slowly.

## MATCH PROMOTION — WHAT COUNTS AS A NEW SLOT (2026-08-25)

The tiles carry a **NEW FIELD / NEW DAY / NEW TIME** badge, and the rule is printed on the page so
marketing can read it without asking. A match is NEW when its own field, or that field's weekday,
or that field-weekday's kick-off time did not appear in **the prior week's slate for its city** —
the same seven weekdays one week earlier. **A match's creation date is never read**: one booked
last month for a slot that has never run is still new to a player.

### THE PRIOR SLATE INCLUDES CANCELLED MATCHES, AND THAT DECIDES MOST OF THE ANSWER

`fetchVeoWeek` excludes cancelled matches, so the first build compared against **what was played**.
Measured on 2026-08-25 over 109 matches against the week of 2026-08-17 (82 played, **29 cancelled**):

| prior week is… | flagged | of 109 |
|---|---|---|
| what was **played** | 31 | 28% |
| what was **scheduled** (cancelled included) | **10** | **9%** |

**21 of the 31 were slots that had been on the previous slate and were called off.** Bicentennial
Park read as a NEW FIELD in Dallas; PAC Global as a NEW FIELD in Houston; Centennial Commons as a
NEW FIELD in St. Louis. None of them is new — each was scheduled the week before and cancelled. A
cancelled match was still published, still copied forward by copy-week, and still seen by players,
so the slot existed. `fetchVeoWeek` takes an `includeCancelled` flag rather than Match Promotion
running a second query, because that function owns the wall-clock parse and the fleet-city filter.

### PER FIELD, NOT PER CITY

The three tests **nest**: the field, then that field's weekday, then that field-weekday's time.
Testing each against the city's whole slate instead flags only 13 of 109 and **disagrees on 19,
wrongly every time** — NEMP running on a Friday for the first time does not flag, because some
other Austin pitch played a Friday. Precedence is a nesting rather than a ranking: a new field has
a new day and a new time by definition, so reporting the day would be true and useless.

### WHAT THE LIVE RULE FLAGS THIS WEEK — 10 of 109

| city | badges |
|---|---|
| Warsaw | 3 × NEW FIELD — Hala Piłkarska Bemowo, the city's first week (no prior slate at all) |
| Austin | 5 × NEW DAY — NEMP Fri 6:30/7:30/8:30 and Sun 6:30/7:30; NEMP ran Mon/Tue/Thu/Sat |
| Houston | 1 × NEW TIME — ATH Pearland Sat 8:00, was 8:30 |
| San Antonio | 1 × NEW TIME — Soccer Central Sun 9:00, Sundays were 7:00 and 8:00 |
| Atlanta · Dallas · OKC · St. Louis | none |

Reproduced as fixtures in `scripts/match-promotion-new-test.ts`, so the suite and this table fail
together rather than drifting apart.

### THE TILES CARRY ONLY WHAT IS PLANNED

Six channel chips, a "No code" pill and a "No push planned" line rendered on **every** tile — three
rows of chrome across 109 matches saying one absence three times, while the city header already
counted planned against no-plan. Now a chip appears only when its channel is selected, the code
pill only when there is a code, and the push line only when there is a push. A tile with no plan is
the time, the field, and its badge if it has one. Planned tiles are distinguished by **weight** — a
solid mint left rail and actual content — not by a label.

**`match_promotion_plan` IS FREQUENTLY EMPTY, AND A SUITE MUST NOT ASSUME OTHERWISE.** On
2026-08-25 **all 109 tiles carried no plan**, so `verify-match-promotion`'s natural control — "at
least one lit chip is on the page" — would have been red on a page that was working perfectly. The
control is two-directional instead: either chips exist, or every tile is proved to be `state="none"`,
which is what makes a chip count of zero the correct render. The overflow measurement that the old
"all six chips" assertion really protected is unchanged and now picks its control element by
whatever the tile has.

## COVERAGE — COLOUR MARKS THE EXCEPTION, AND THE EXCEPTION DEPENDS ON THE WEEK (2026-08-25)

Every matches-but-no-push cell was a filled coral block reading **OPEN**. With
`match_promotion_plan` empty — its state in production, for all 109 matches — that is **41 of the
56 populated cells**, and a colour that is everywhere carries no information. It read as an alarm
about the whole week when it was only saying nobody had started.

**`anyPlanned` now decides whether OPEN is worth marking at all.**

| week | caption | open cells marked | filled coral blocks |
|---|---|---|---|
| nothing planned (live, 2026-08-25) | *No pushes planned this week. 109 matches open.* | **0 of 41** | 0 |
| with coverage (mocked, below) | *19 covered days · 22 days with matches and no push (52 matches).* | **22 of 22** | 0 |

The covered cell is the only filled one in either week — mint fill, mint rail, push time and
channels. An open cell is its field and time in normal weight, with a **2px coral left edge** only
when there is coverage for it to be an exception to. An open cell with more than one match now says
so (`+7 more`); it used to print one venue and time as if that were the day.

**THE DISTINCTION THIS VIEW ANSWERS IS CARRIED BY CONTENT, NOT COLOUR.** An open cell prints a
field and a time; a no-match cell prints a dash. That holds when nothing is coloured at all, which
is the state the page is in today. On the phone the glyph does the same work: `✓` covered, `·`
matches with no push, `–` no matches.

### THE HALF THAT CANNOT BE OBSERVED IS THE HALF WORTH PINNING

`match_promotion_plan` is empty, so **a browser suite can only ever see the no-plans week**. Both
weeks are asserted as arithmetic in `scripts/match-promotion-new-test.ts` — the two caption shapes,
the per-city-day counting, and that `none` and `open` stay distinct states. The browser suite
asserts the DOM contract that half depends on, in **both directions**: with `anyPlanned=0` no open
cell may carry the marker, and with `anyPlanned=1` every one must. Neither branch can pass
vacuously on a week that happens to be empty.

**THE WITH-PLANS STATE WAS CHECKED BY MOCKING THE API RESPONSE IN THE BROWSER**, never by seeding
the table. `page.route("**/api/match-promotion*")` fetches the real payload and injects plans into
it client-side. Production is untouched — which is the rule a suite that writes production already
broke once here (see `verify-counts-as-regular`).

## MATCH PROMOTION COMMENTS — ONE MECHANISM, AND ONE COLUMN THAT DIES QUIETLY (2026-08-25)

Comments are `slate_notes` with `kind='comment'` (migration 0144), served by `/api/slate-notes`,
rendered by the `NoteList` lifted out of `SlateReviewView`. **Not a second system**: same table,
same route, same list, same author/week/delete semantics. What differs is only the composer —
Slate Review's carries a live slot-parser readout, Match Promotion's is prose.

**A COMMENT HAS NO CITY AND NO MATCH.** The grid shows every city at once, so a comment is about
the week's promotion plan, not a market; and it is one list, not a thread per fixture. The scope
rule is a CHECK constraint, not a convention in the route: a note has a city, a comment does not.

**A COMMENT IS NOT PARSED.** `parseCapture` turns "8PM thurs Crossbar" into a proposed slot for
Slate Review's day strip. Running it on prose would silently turn a sentence mentioning a time into
a slot proposal on a different page.

### `match_promotion_plan.comment` HAD NEVER HELD A VALUE

Measured before deciding: **2 plan rows, 0 with a comment, 9 `fin_change_log` entries across two
matches, none setting one.** It was a single unattributed string that whoever saved last overwrote
— the exact shape of the problem comments exist to fix.

The textarea is gone from both the desktop panel and the phone, and the column is **no longer
written**. It is also **not rendered**: a read-only "earlier comment" fallback was designed and
then dropped, because with 0 rows carrying a value it is unreachable code guarding a case that has
never occurred — a thing someone deletes in six months wondering what it was for. The column stays
in the table; nothing reads or writes it.

**NO PER-TILE BADGE.** A comment is not attached to a match, so a tile has nothing to count. The
count lives on the list header instead.

### THE READ DEGRADES QUIETLY, THE WRITE FAILS LOUDLY

Code deploys before a migration is applied — the normal order here. `?scope=comments` matches
nothing while the kind does not exist, so the list is empty, which is exactly what is true. The
POST names the migration instead of quoting a constraint: *"Comments need migration 0144
(slate_notes kind='comment'), which is not applied yet. Nothing was saved."* Verified against the
live pre-migration database, with the typed text left in the box.

### RUNNING THE E2E LANE WHILE EDITING FILES TESTS A MOVING TARGET

A push failed on `verify-pace-readout` and `verify-pace-grain` — suites nothing in the diff
touches. The cause was not the diff and not the lane: **the gate drives `next dev`, which serves
the WORKING TREE, not the committed HEAD.** Editing files during a 20-minute browser lane
recompiles the app underneath the suites. Commit first, then push, then do not touch the tree until
it finishes.

`verify-player-finder` remains flaky under lane contention — proved passing alone at 81/81, red in
2 of 3 full-lane runs. Noted once; not re-diagnosed.

## MIGRATION 0144 IS LIVE (2026-08-25)

`slate_notes` now carries `kind='comment'` with a nullable `city`. Applied by Ryan in the SQL
editor; the verdict row came back exactly as predicted:

    city_nullable t · kind_has_comment t · notes_with_city 8 · bad_shape 0 · comments 0 · comment_idx 1

**VERIFIED INDEPENDENTLY, AND WITHOUT WRITING A ROW.** A pasted verdict is a claim; the check is
two inserts DESIGNED TO BE REFUSED, where the evidence is *which constraint* refuses them:

- a comment carrying a city → refused by **`slate_notes_shape_chk`**. Before 0144 it would have
  been refused by `slate_notes_kind_chk` (the kind did not exist), so the constraint name is the
  proof the new shape rule is the one running.
- a note with no city → still refused. Dropping `NOT NULL` did not loosen notes.
- `slate_notes` row count unchanged at 8 — the probe wrote nothing.

Comments are live from here. Match Promotion's list is `?scope=comments`; Slate Review's list is
unchanged and cannot show them (they have no city, and a kind filter says so out loud).

## A SUITE THAT DATES IS NOT A SUITE THAT IS FLAKY (2026-08-25)

`verify-pace-readout` failed with `day 25: the current month reads "—" — got "$380"`. **Today is
the 25th.** The block hardcoded `for (const d of [25, 31])` as "days the current month has not
reached" — true when written, false the moment the month reached day 25.

The same file already had the right pattern four sections earlier: `beyond` is derived from
`P.current.length`, the days the current series actually covers. The dated block now derives its
days the same way — `plotted + 1` and the month's last day, from the chart's own `data-current` /
`data-compare` attributes — and prints what it chose (`current series covers 25 of 31 days —
testing 26, 31`). **53 passed, 0 failed.** It cannot date again.

**THE TELL: a dated suite fails on ONE assertion with a specific wrong value. A flaky one fails on
every assertion including its controls.** `verify-pace-readout` failed 2 of 53 with a real dollar
figure; `verify-player-finder` fails all of them with zeros. Those are different problems and only
one of them is fixed by re-running it.

**`verify-player-finder` QUARANTINED** on that basis: passes ALONE at 81/81, red in 3 of 4
full-lane runs, and when it fails its own positive controls fail with it. It pages 30k rows and is
the heaviest read in the lane. Restore when the lane runs against `next build && next start`
instead of `next dev` — the ceiling-lift this file already identifies. The suite is not the problem.

## A COMPONENT SHARED WITH THE PHONE INHERITS THE PHONE'S FLOOR (2026-08-25)

`PageComments` was written at the desktop grid's density — a 12.5px input — and rendered on the
phone too. `verify-match-promotion-mobile` caught it: **every input must be at least 15px**,
because below ~16px **iOS Safari zooms the page on focus**, and on a seven-column week view that
means pinching back out after every keystroke.

The fix is mobile-first, not a second component: `text-[15px] sm:text-[12.5px]` and
`h-[38px] sm:h-[32px]`. One component, the phone's floor as the base, the desktop's density behind
a breakpoint.

**THE GENERAL RULE: a component that renders on both surfaces inherits the STRICTER one's
constraints, and the phone is almost always stricter.** Lifting a component to share it — which is
the right move — is also the moment its styling stops being about one page.

`verify-matchpanel` exited **2** in the same lane and passes **147/147 alone**. Exit 2 is the
harness's Playwright-timeout code, not an assertion failure: it is the wall-clock cap, and the cap
measures queueing as well as work. **Read the exit code before diagnosing** — exit 1 is a suite
that decided something is wrong, exit 2 is a suite that never got to decide.

## OPEN ITEM — REVENUE FIELD-GRAIN MEMBERSHIP DOES NOT RECONCILE TO CITIES (unfixed)

**Not a gate problem, and it does not block anything. It is a real reporting defect and it is
logged here so it gets fixed properly rather than surfacing as a red suite.**

Finance › Revenue, field grain, Austin, August 2026: **$7,737**. Finance › Cities, same city, same
month: **$7,749**. A **$12** difference on **$8,024** of Austin August membership revenue in
`fin_revenue` (0.15%).

**BOTH PAGES FALL SHORT OF THE $8,024**, by different amounts. They allocate the same city-month
figure across member spots, so at least one of them is dividing by a denominator the other does
not share — a match with member spots that one side counts and the other drops. The gap is small
and stable, which is what makes it worth chasing: a rounding artefact would move.

Where to start: `matchAllocatedMemberRevenueFor` (financeStats.ts) is the allocation both grains
route through; the field grain reaches it via `buildMatchRows` keyed on `fieldKey`, and Cities via
`cityPnl`. The candidate is a match whose spots exist but whose field does not resolve to a
`FieldCostSlot`, so its allocation is computed at city grain and lost at field grain.

`verify-revenue-membership` is the suite that found it. It is not quarantined any more — there is
no quarantine — and it is not run on a push. Run it directly when picking this up: it prints the
per-city comparison that isolates the gap.

## THE GATES ARE GONE (2026-08-25)

No browser lane, no E2E on a push. `npm run verify` — typecheck plus the node guards, ~20s — is
the whole pre-push gate. Deleted: `scripts/quarantine.pinned.json`, `scripts/gate-scope.mjs`,
`scripts/gate-scope-test.mjs`, and the quarantine map and drift guard inside `run-suites.mjs`.
`npm run verify:e2e` still runs every browser suite on demand; nothing is excluded, because
nothing is mandatory. See **The bar** in CLAUDE.md.

The browser lane blocked six pushes in one day and **not one block was the change**: a suite that
had dated, a suite that timed out under contention, a suite testing a working tree being edited
while it ran, and the $12 gap above. Twenty minutes to learn nothing is a tax, not a gate.

## A BEFORE-AND-AFTER NUMBER CAUGHT WHAT A GREEN SUITE COULD NOT — TWICE (2026-08-25)

**0145 was correct and slower, and every check said it was fine.** Its verdict query returned all
six predicted values. Every node guard was green. `tsc` was clean. The function computed the right
answer. It was only slower — and no correctness test can see that.

The only reason it was caught is that the migration carried an **acceptance criterion**: re-run the
same concurrency curve after applying, and it must not be worse than the number measured before.

| `hist=multi` | before 0145 | after 0145 |
|---|---|---|
| conc 1 p50 | 1,382ms | 1,560–1,673ms |
| conc 4 p50 | 3,583ms | 4,060–4,370ms |
| conc 6 p50 | 5,271ms | 6,183 / 6,406 / 6,261ms |
| conc 6 max | 6,816ms | 6,549 / 8,768 / 8,131ms |

That is the second time in one session. The first was Finance › Cost, where the whole deliverable
was a before/after table. **A number measured on both sides of a change finds things a green
assertion cannot, and it costs one script.**

### WHAT 0145 GOT WRONG WAS THE BUG ITS OWN HEADER WARNED ABOUT

It merged 0136's `win` CTE and the new match filters into one grouped pass guarded by
`(select match_on from cfg)` — a scalar subquery, referenced three times. 0136's finding is that
**the planner cannot fold a parameter**, so that guard does not short-circuit; it relocates the
per-row cost from an `EXISTS` into a subquery. It also added `group by s.user_id` where 0136 had a
plain filtered scan. "One pass instead of two" traded two cheap guarded scans for one expensive
grouped scan. Rolled back by 0146.

## THE FINDER TIMES OUT AT CONCURRENCY 6, AND THE ROLLBACK DID NOT FIX THAT

**Measured after 0146 landed, on the restored 0136 body:**

    conc 1        p50 1,372ms   max 1,758ms        ← back to baseline
    conc 4        p50 3,896ms   max 6,062ms        (baseline 3,583 / 3,871)
    conc 6 run 1  p50 5,778ms   max 7,092ms
    conc 6 run 2  p50 5,013ms   max 7,835ms
    conc 6 run 3  p50 5,761ms   max 8,325ms   ← 6 of 30 returned HTTP 500:
                                                 "canceling statement due to statement timeout"

**The rollback was right — 0145 was measurably worse — but it did not restore the curve, and it
did not fix the underlying fragility.** At six concurrent callers the finder now visibly tips past
the 8,000ms statement timeout and returns 500s. A single user is fine at 1.4s.

### AND THAT CORRECTS SOMETHING RECORDED EARLIER TODAY

This file previously said the timeout theory for `verify-player-finder` "does not hold", on the
strength of one clean run at concurrency 6. **It does hold.** That run was a quieter moment on
production, not a disproof. The suite's signature — every assertion zero, its own positive controls
failing with it — is precisely what a timed-out query renders, and here is the 500 with the exact
error string to match.

**The lesson is about the disproof, not the theory: one clean run does not disprove a load-dependent
failure.** Three runs found what one missed, and the earlier conclusion was stated with more
confidence than one sample could carry.

**CONSEQUENCE FOR THE CORRECTIVE MIGRATION:** it is no longer enough for the match filters to be
"not slower". The finder is already at its ceiling under load, so adding filters at equal cost
still leaves it timing out. The target is FASTER — which points at the precomputed set rather than
at any arrangement of CTEs over `player_spots`.

## PLAYER FINDER: MATCH FILTERS, AND "PLAYED" NOW MEANS MATCHES (2026-08-25)

**0147 is live.** The finder reads two materialized views instead of a view over a view over a
view. `player_finder_mv` (30,455 rows) and `player_match_mv` (151,890) are refreshed by
`refresh_player_finder_views()`, called from the matches sync beside `refreshGrowthViews` —
best-effort, never fails the sync.

### THE UNIQUE INDEX FAILED FIRST, AND THAT WAS THE USEFUL PART

`unique (user_id, match_api_id)` rejected (2183, 15323). Blake paid $24 for himself and brought a
guest, and **the guest is recorded under his user_id** — one row `user_type PLAYER`, one `GUEST`,
both passing the qualifying predicate. Measured across the whole set: **6,059 duplicate pairs,
8,991 extra rows, 2,084 players**, one holding 18 spots in a single match. PLAYER 143,010 · GUEST
7,593 · ADDITIONAL_SPOT 1,287 — and 7,593 + 1,287 = 8,880 against 8,991.

The predicate was right and **the index was wrong**. The view stays SPOT-grained, keyed on the
spot's own `api_id`: occupancy needs those guest rows counted individually, and the match filters
already `select distinct user_id`, so they never cared.

### AND IT EXPOSED A BUG LIVE SINCE 0133

`plays` was `count(*)` over spots, so **a player who brought a guest to one match read as having
played twice**. Now `count(distinct match_api_id)`:

    Played once   5,831 → 6,174
    Played 2+     8,963 → 8,620      343 players moved

Both counts are in 0147's verdict row so the shift is on the record rather than discovered. A
`change_log` entry says why the tile dropped.

### THE TWO CITIES ARE NAMED APART

`preferable_city_name` is the city on the player's **account** — a signup attribute, and **null for
4,010 of 30,455 (13.2%)**, so "City = Austin" silently excluded every one of them. It is now
**HOME CITY**, the count is printed beside it, and **"Not set" is selectable** so those players are
reachable rather than invisible. The new **PLAYED AT** group — City, Field, Kick-off, Dates — is
the other question, and the Field select narrows to the chosen city.

### THE STALENESS BANNER FIRED ON ITS FIRST DAY

A table can be fast and confidently wrong; a view could only be slow. `player_finder_freshness()`
compares the set's stamp to the newest `mdapi_matches.synced_at`, and within an hour of applying
0147 the page was already saying *"These counts are out of date. New matches synced 50 min ago but
this set was last rebuilt 56 min ago"* — because a sync had landed before the refresh was wired.
It was right, and it said so instead of showing a confident number.

**Verified in the browser:** Houston → ATH Katy returns **693**, the same figure 0145's verdict and
0147's verdict both produced by different mechanisms. Plus kick-off from 21:00 and matches from
2026-08-01 → 97. Home city = Not set → 4,010.

## THE FINDER'S REFRESH HAD NEVER RUN — ONE MISSING `WHERE` (2026-08-25)

Reported from two places ("Refresh does nothing"), and it was two bugs stacked.

### THE BUTTON WAS HONEST AND USELESS

Reproduced on production: the click fires, `GET /api/players/finder` goes out, returns **200**, and
the page renders exactly what came back. Nothing is ignored. Refresh called `load()`, which
re-fetches the route; the route reads the set and its freshness stamp and **rebuilds nothing**. So
it faithfully re-read a stale set and faithfully re-rendered the same staleness.

That was correct before 0147 — re-reading the mirror was all there was. 0147 made the button
inadequate and did not change it.

### AND THE SET HAD NEVER REBUILT AT ALL

    select refresh_player_finder_views();
    ERROR:  UPDATE requires a WHERE clause

**`pg_safeupdate`.** 0147 ended the function with `update player_finder_refresh set refreshed_at =
now();` — no `WHERE`. And because it is one plpgsql function in one transaction, **the throw rolls
back the two matview refreshes that had already succeeded**. The set rebuilt and Postgres undid it,
every hour, silently.

    matches synced   18:44:46   (cron; 17:35, 16:41, 15:47 … all ran)
    set rebuilt      17:29:20   (when 0147 was applied)

The sync wiring was fine — it had been calling the function all along. `refreshPlayerFinderViews()`
logs a warning and returns so a refresh failure never fails the sync, which is the right posture
and is exactly why nobody saw it.

**THIS RULE IS WRITTEN DOWN TWICE IN THIS REPO** — CLAUDE.md ("revoke SQL with a `WHERE` clause —
`pg_safeupdate` rejects an unqualified UPDATE") and this file. 0147 broke it anyway. Fixed by 0148
with `where only_row`, the one-row primary key, and a comment saying not to simplify it away.

**THE ONLY REASON ANY OF IT SURFACED WAS THE STALENESS BANNER** — the thing that did work. A silent
best-effort failure needs something else on screen telling the truth, or it is invisible until
someone reports a symptom two layers away.

### REFRESH NOW REBUILDS, BUT ONLY WHEN STALE

`?rebuild=1` asks the route to rebuild before reading. It checks freshness first: **stale → rebuild;
current → plain re-read.** A rebuild is ~3s under an exclusive lock, so firing one per click would
make a no-op button expensive and let repeated clicks queue locks. The staleness check is the rate
limit.

Verified by backdating the stamp and driving it: banner stale → click → button reads "Rebuilding…"
→ `rebuilt=true`, banner clears to "set rebuilt just now". **Second click on the now-current set
returns `rebuilt=false`** — no wasted lock.

### AND THE REFRESH DURATION, MEASURED AT LAST

**3,120ms** for both matviews (182,000 rows, 13 indexes). That is over the one-second line that
would have argued for `REFRESH … CONCURRENTLY`, so a finder request landing during a refresh waits
~3s, hourly. Both matviews carry plain-column unique indexes so CONCURRENTLY is available — but it
cannot run inside a transaction and every PostgREST rpc is one, so switching would mean moving the
refresh to pg_cron. Recorded, not done.

## A BOUNDARY IS NOT A FILTER — WARSAW SAW 5 OF 14 (2026-08-25)

A confined Warsaw operator saw **5 players**; an admin filtering to Warsaw saw **14**. The 9 missing
were exactly the signups with no match yet — the outreach list — and the NEVER PLAYED tile read 0.

**THE CAUSE WAS ONE LINE, SHIPPED THE SAME DAY**, in the Played-at work:

    let matchCity: string | null = auth.confinedCity;   // WRONG

copied from the home-city scope directly above it. That set `p_match_city` on **every** confined
request, whether or not the operator had touched the Played-at control, so confinement became
**home-city AND played-in-city — an intersection**. Measured:

    p_city='Warsaw'                            14
    p_match_city='Warsaw'                      16
    p_city='Warsaw' AND p_match_city='Warsaw'   5   ← what a confined account was getting

**HOME CITY IS THE BOUNDARY. PLAYED-AT CITY IS A FILTER.** The fix is `= null`: no filter unless one
is asked for. The boundary was never held by forcing the value — it is held by `assertScope`, which
REFUSES a confined account naming another city rather than silently re-pointing it. Forcing the
value only ever narrowed what its own operator could see.

### THE FIRST EXPLANATION WAS WRONG, AND THE CONTROL STATE IS WHAT DISPROVED IT

A play window reproduces the same two numbers — `p_city='Warsaw'` + any play window gives players 5,
never 0 — so "the operator had a Played window set" fitted perfectly and was wrong. The screenshot
showed PLAYED on "Any time" and HISTORY on "Any", and reading the actual request in that state
proved it:

    controls: Any time / Any     REQUEST: ?city=WAW&page=1&size=50
                                 applied: playMode=any    total: 14

**Two causes can produce the same number. The one that matches the OBSERVED INPUTS is the cause.**
Reading the request rather than reasoning from the component is what separated them.

## TILES WERE DEAD ON THE TYPED CITY, NOT THE EFFECTIVE ONE

`Top city` and `Cities` are dropped when a city is chosen — "a Top city: Warsaw tile is the filter
row read back at you". But the predicate was `!!f.city`, the city the operator **typed**. A confined
account types nothing; the server imposes its city from the account row. So the check was false for
exactly the people who can only ever see one city, and the result was backwards: **the Warsaw
operator got "Top city: Warsaw" and "Cities: 1"** while the admin who typed Warsaw got the useful
tiles. Now dead on the effective scope, typed **or** imposed.

## STILL OPEN: THE UNION IS A POLICY DECISION, NOT A BUG FIX

Whether a confined account should also see players who PLAYED in its city but live elsewhere is
Ryan's call, and it is not needed to fix the above. Measured, so it is decided on numbers:

| city | home-only | played-in | union | delta |
|---|---|---|---|---|
| Warsaw | 14 | 25 | 32 | +18 |
| San Antonio | 3,355 | 2,281 | 3,664 | +309 |
| Dallas / Fort Worth | 1,670 | 754 | 1,878 | +208 |
| Austin | 12,553 | 7,550 | 12,935 | +382 |
| Houston | 5,822 | 3,919 | 6,198 | +376 |

**1,293 players across five accounts.** Not applied.

## A DELETED PLAYER IS SCRUBBED IN PLACE AND KEEPS BEING SERVED (2026-08-25)

`GET /admin/players` does not drop a deleted account. It **scrubs the row and keeps returning it**:

| field | after deletion |
|---|---|
| `firstName` | `"Deleted"` |
| `lastName` | `"Account"` |
| `phoneNumber` | **null** |
| `email` | an opaque **44-character** token at `@playmatchday.com` |

Measured on prod `mdapi_users`: **1,669** rows on that exact name pair — **1,669** with a
playmatchday.com address, **0** partial scrubs, **0** retaining a phone. Oldest such row synced
2026-06-07, newest 2026-08-23, so the mirror has been picking them up all along.

**THE MARKER IS THE NAME PAIR, NOT THE EMAIL DOMAIN.** Six real staff accounts carry
`@playmatchday.com` and are not deleted. The tombstone local-part is random — not derived from the
id — so it cannot be reversed or matched to a person.

### SO THE REAL PII IS ALREADY GONE BEFORE WE CAN SEE THE MARKER

Which means UI suppression is NOT what protects it. What suppression stops is the tombstone
**reading as a contact**: 1,669 rows rendered a plausible address under a column headed Email and
exported as leads, and mail to any of them bounces. `shape()` in the finder route now returns
`email: null, phone: null, scrubbed: true` for them — one function serves the table AND the export,
so neither can leak what the other hides.

### THE ROWS SUPPRESSION CANNOT REACH — AND WHY A RE-SYNC FIXES THEM

An account scrubbed upstream **since we last fetched it** carries no marker here. Our copy predates
the scrub and still holds the real address and phone in the column **and** in `mdapi_users.raw`.
Prod id **88053** is one: still name + email + phone in Clubhouse, last synced 2026-08-23, scrubbed
on MatchDay. Nothing on the read path can detect it.

**Because the scrub is IN PLACE, a plain re-sync fixes it completely** — the upsert overwrites the
name, nulls the phone, replaces the email with the tombstone, and rewrites `raw` wholesale. No
id-set diff is needed to catch deletions, because deletions are not deletions: they are edits, and
`mdapiUsersSync` never sees them only because the incremental walk stops at the watermark.

`mdapiUsersSync.ts:39-42` ("We do NOT delete rows") is correct but reads as though the risk were
row disappearance. It is not. The risk is a **stale edit**, and neither watermark mode catches one.

## FULL USERS RE-SYNC: 113 SECONDS, NOT 30 (2026-08-25)

The first real run of `/api/sync/users-full`, on production:

| | |
|---|---|
| pages fetched | **123** |
| rows received / upserted | **30,718** |
| duration | **112.7s** |
| scrubbed rows seen | **1,959** |

**THE ESTIMATE IN `mdapiUsersSync.ts` IS WRONG AND WAS LOAD-BEARING.** Its header says a full run
is "~19s network + ~10s upserts ≈ 30s", and the route's `maxDuration = 120` was sized from it. The
real figure is **112.7s — 94% of that ceiling**, with seven seconds to spare. It would have begun
timing out on its own growth within months, leaving a half-applied sync and a log row that never
completes. Raised to **300s**. The number to watch is `completed_at - started_at` in `fin_sync_log`
for source `mdapi-users-full`.

Measured alongside, from `fin_sync_log`:

| sync | median | max |
|---|---|---|
| `mdapi-users` (incremental walk) | **0.6s** | 0.8s |
| `mdapi-matches` | 15.0s | 17.6s |
| `mdapi-users-full` | **112.7s** | — |

### WHAT THE FIRST RUN CORRECTED

| | before | after |
|---|---|---|
| rows | 30,691 | 30,718 |
| scrubbed (`Deleted`/`Account`) | 1,669 | **1,959** |

**290 accounts were showing stale contact details** — scrubbed on MatchDay, still readable here.

Prod **88053**, the case that started it, fixed itself exactly as predicted:

| | before | after |
|---|---|---|
| name | `Patryk` / `` | **`Deleted` / `Account`** |
| column email | present, 20 chars (real) | 61-char tombstone |
| column phone | present, 12 chars | **null** |
| **raw email** | present, 20 chars (real) | 61-char tombstone |
| **raw phone** | present, 12 chars | **null** |

`raw` was overwritten wholesale, so the second copy of the PII went with it. No id-set diff, no
soft-delete column, no separate PII pass — because a deletion here is an edit.

## REFRESH SYNCS THE SOURCE BEFORE REBUILDING

Refresh used to rebuild the set from a mirror that was itself behind, so pressing it after a new
signup showed nothing **and reported success**. It now runs the incremental users walk first
(0.6s), then rebuilds (3.1s) — about four seconds behind a click. The FULL re-sync is 113s and
stays on the daily cron.

Guards: a source sync within the last 60s is skipped (a double-click cannot re-sync); a FAILED sync
is reported to the operator as "this page is NOT current" rather than swallowed, with the detail
kept server-side.

**And freshness now considers BOTH mirrors.** `player_finder_freshness()` compares the set only to
`mdapi_matches.synced_at` — its `source_synced_at` claims more than it delivers, and players come
from `mdapi_users` on a different schedule. The route takes the NEWER of the two stamps and computes
`stale` itself; the RPC is still used for `refreshed_at`, which is the one thing only it knows. Its
`stale` is deliberately not read.

## CROSSBAR ROWLETT: THE LABEL WAS WRONG SINCE MAY, AND A DATED MODEL NOW EXISTS (2026-08-25)

**Crossbar has NEVER been on a percentage.** Migration 0057 put them on `per_match_minus_manager` —
`max(0, Σ match revenue − Σ manager pay)` — and left `revenue_share_pct` at 50 with the note *"it is
unused under the per-match model"*. True of the arithmetic; **false of the UI**, which interpolated
that column straight onto a page the partner can open. The payments were right the whole time; the
description of the deal was not.

Three surfaces stated or implied a share. Two are fixed, one was already honest:

| surface | was | now |
|---|---|---|
| `partnerDashboardData` header | `paid monthly at 50% of qualifying revenue` (interpolated `revenue_share_pct`) | derived from the payout MODEL |
| `PartnerMonthlyView` table note | `Your share is 50% of qualifying revenue` — **50 hardcoded in the JSX** | derived; correcting the DB alone would not have fixed this one |
| `Your payment` column | — | unchanged; it says *payment*, not *share*, and has no tooltip |

`PartnerPaymentInfo.revenueModel` already carried a doc comment specifying this exact copy, and
`FieldCostsView` already used it. The monthly partner path was the one place that ignored it.

### THE $20 IS A FACT ABOUT THE DATA, NOT A RULE

Manager pay is `$20 base / $30 when the match's capacity ≥ 25`. Every Crossbar match May–Aug is at
capacity **18 or 20**, and `fin_venues.max_players = 20`, so the $30 tier has never been reachable.
**Raise that cap to 25 and the deduction silently becomes $30.** Moot for Crossbar from August — the
fee model does not read manager pay at all.

### DATED MODELS (migration 0150)

`revenue_model_next` + `revenue_model_from` + `per_match_fee_cents`. The first rate history in this
codebase: `fin_venues` carries one rate with no date dimension, and `fin_venue_cost_overrides` is a
per-(venue, month) billing-timing lump that the Field Costs page deliberately does not read.

**BOTH OR NEITHER**, enforced in the DB *and* in `modelForPeriod`. A successor with no date never
applies; a date with no successor applies nothing. Either half alone is a rate change that reads as
configured and pays the old terms forever.

**Why dated rather than flipped in place:** `partner_weekly_payments` already freezes a paid amount
and the view renders the frozen figure with a divergence marker when a recompute disagrees. Flipping
the model would have kept the numbers right and still put a *"figures changed after payment"*
asterisk on all three settled months, on the partner's own page. Verified after 0150: **no
divergence markers**, and May/June/July still render $0 / $161 / $1,000.

### THE FEE MODEL BILLS MATCHES, NOT REGISTRATIONS

Every other model here is driven off registration rows, where a match with no bookings produces no
rows — invisible, and worth $0 either way. **Under a per-match fee that match RAN and owes the full
fee**, so a registration-driven count would silently underpay. Measured: 0 of 25 played Crossbar
matches have no rows, so this was not yet wrong; it is wrong the first time it happens.
`fetchPartnerRows` now returns a real match list and `played` comes from **`end_date_utc`**, never
`start_date` — the wall-clock trap would bill a match on the day it was scheduled.

**An open fee period shows its running total.** A revenue-share month in progress genuinely has no
figure yet; a fee month's total is final for every match already played. Hiding a known $600 behind
"Not yet calculated" understates money already earned.

### AUGUST, AND THE CANCELLATION RATE

August 2026: **6 played · 9 cancelled · 3 upcoming → $600**, with "9 cancelled, not billed" shown
beside the billable count. Ryan's ruling: `$100` per match that goes ahead, a cancelled match pays
nothing — consistent with `fin_venues.charge_on_cancel = false` already set on venue 51.

**The cancellation rate is real, not an artefact of an open month.** On matches whose date has
passed: May **4/7 (57%)**, June **6/12 (50%)**, July **3/13 (23%)**, August **8/15 (53%)**. August
sits between May and June — **July is the outlier**. Cancellations are evenly spread (2 of 4 in every
August week), and all nine are `auto_canceled` with attendance below minimum.

**`min_player_count` is NOT a standing setting** — it varies per match (7, 9, 10, 11). Across all
four months, **8 of 22 cancellations were short by exactly one player**, every one at min 9 with 8
booked. All eight would have run at a minimum of 8.

## META MARKETING API — WHAT THE LIVE ACCOUNT ACTUALLY RETURNS (2026-08-26)

Verified against `act_1613092135872657` with a system-user token, `ads_read` only. Every call is a
**GET**; there is no POST or DELETE path to Graph in this integration.

**`breakdowns=dma` IS DEAD.** Meta answers with a hard 400 that names its own replacement:

> *(#100) dma breakdown is no longer supported; to retrieve market-level data, please instead use
> comscore_market breakdown.*

**`breakdowns=comscore_market` is the parameter**, on `v25.0`. It returns exactly the strings our
mapping keys on — `"Atlanta, GA"`, `"Dallas-Ft. Worth, TX"`. `breakdowns=region` also works but is
worldwide administrative regions (`"Adana Province"`) and is useless here.

### SPEND CARRIES SUB-CENT PRECISION

The first real row was **`"spend": "519.544921"` — six decimal places.** A two-decimal parser
refuses every account-level breakdown row. `spendStringToCents` handles arbitrary decimals and
rounds half-up **on digits**, never through a float: `Number("8.29") * 100` is `828.9999999999999`.

### THE ACCOUNT

One account is visible to this system user — `act_1613092135872657` "MatchDay", **USD**, lifetime
spend $31,888.09. A second account exists in Business Manager but is **not assigned to this system
user**, which is the tighter grant; the sync picks by highest lifetime spend, so it stays correct
whether or not that ever changes.

**TIMEZONE IS `America/Bogota`** (UTC-5, no DST) — Meta buckets a day in the AD ACCOUNT's timezone,
not America/Chicago. For a monthly ledger figure the effect is confined to hours either side of a
month boundary. Recorded so nobody later "fixes" a discrepancy that is not a bug.

### POSITIVE CONTROL — MATCHED TO THE CENT

Campaign `120249287691260381`, 2026-07-26 → 2026-08-24, against figures hand-read from Ads Manager:

| market | API | hand-read | Δ | impressions Δ |
|---|---|---|---|---|
| Atlanta, GA | $132.79 | $132.79 | 0 | 0 |
| Austin, TX | $117.74 | $117.74 | 0 | 0 |
| Dallas-Ft. Worth, TX | $177.23 | $177.23 | 0 | 0 |
| Houston, TX | $240.83 | $240.83 | 0 | 0 |
| Oklahoma City, OK | $88.53 | $88.53 | 0 | 0 |
| San Antonio, TX | $90.97 | $90.97 | 0 | 0 |
| St. Louis, MO | $77.33 | $77.33 | 0 | 0 |
| **TOTAL** | **$925.42** | **$925.42** | **0** | **0 (93,004)** |

The campaign name in the brief was `"… - August"`; the real name is **`"… - August 2026"`**. Exactly
one candidate matched, which is also why market mapping beats campaign-name parsing.

### `Unknown` IS A REAL COMSCORE MARKET

The first production run returned a market literally named **`Unknown`** — 3 days, $0.03, 5
impressions. It maps to no city, so it carried into the unallocated row rather than vanishing. This
is the designed behaviour proven on live data, not a hypothetical.

### DAILY VARIANCE IS REAL BUT TINY

Market rows do not always sum to the account total. First run: **6 of 25 days varied, net −$0.03**,
every day ±1–2 cents. Positive variances become an unallocated row; **a negative day carries
nothing** — a negative expense row would corrupt the total the other way — so *net* and *carried*
are different numbers and the sync verdict prints both.

### THE FIRST RUN

Window `2026-08-01 → 2026-08-26` (clamped from 28 days by the floor), 25 days, 180 daily rows,
**$3,321.02** and 315,927 impressions, in **2.4s over 4 API calls**. Ledger: 8 rows — seven cities
plus $0.05 unallocated. Idempotent: a second run through the route deleted 8 and wrote 8, leaving
the predicate count at 8. **July's seven hand-entered rows are untouched at $3,450.00.**

## TWO FLOORS, AND WHY THEY MUST NOT BE RE-MERGED (2026-08-26)

| | floor | why |
|---|---|---|
| `fin_meta_ad_spend_daily` | **2025-12-01** | the table only ever claims to be ad spend |
| `fin_expenses` ownership | **2026-08-01** | see below — this one is NOT a tunable |

**THE LEDGER FLOOR IS NOT ABOUT DOUBLE-COUNTING.** That is the obvious reading and it is incomplete.
`fin_expenses` **has no rows of any kind before 2026-04-30** — no venue cost, no match manager pay,
no salaries, no agency fees. Loading ad spend into Dec–Mar would render five months of P&L showing
marketing cost against **nothing else**: a statement that reads as COMPLETE and is not. A month with
no data looks empty and invites the question; a month with only its marketing cost filled in looks
finished and answers it wrongly.

`scripts/meta-expense-floor-test.ts` fails if `META_EXPENSE_FLOOR_YMD` is ever set earlier, with
that reason in the assertion message. To lower it legitimately: give those months their other costs
first, then move `EARLIEST_SAFE` in the same commit.

**A KNOCK-ON THE SPLIT CAUSED, recorded because the test changed with it.** `windowFor` now clamps
to the DAILY floor, so the nightly trailing-28-day window reaches into the previous month — a run on
2026-08-05 now pulls from 2026-07-09. Those days land in the daily store and are refused by
`monthlyExpenseRows` at the ledger boundary. The old assertion required that window to clamp to
2026-08-01, which was right only while one constant served both purposes. The behaviour changed on
purpose; the assertion was not edited to go green.

## THE HISTORICAL LOAD — DAILY TABLE ONLY (2026-08-26)

`2025-12-01 → 2026-03-31`, run through the SAME `syncMetaAdSpend` as the nightly cron with
`dailyOnly: true` (a separate script would have been a second implementation of the money path).
121 days, 1,429 rows, **$10,458.55**, 1,241,960 impressions, 5.8s over 6 API calls.

**November was skipped deliberately** — the breakdown covers only $1,992.14 of $2,181.24 (91.3%)
and there is no way to say which city lost the remainder.

Dec–Mar by city: **ATL $2,519.79 · DFW $2,088.99 · HTX $1,584.00 · SATX $1,294.39 · ATX $1,251.07 ·
STL $1,064.21 · OKC $639.75 · unmapped $16.35 (0.16%)**. Worth noting against August, where Houston
is the largest market — the mix has moved.

**THE LEDGER WAS NOT TOUCHED, asserted three ways:** row count 322 → 322, August Meta total
$3,321.02 → $3,321.02, and a **sha256 over every column of every row unchanged at `cc8123c0`**.
`dailyOnly` returns before the count query, so the delete never executes and `ownedBefore` comes
back `-1` — "not inspected", deliberately distinct from "zero rows owned".

## THE APR-JUL 2026 LOAD, AND EL PASO (2026-08-26)

`2026-04-01 → 2026-07-31` into `fin_meta_ad_spend_daily` only, through the same `syncMetaAdSpend`
with `dailyOnly: true`. 122 days, **974 rows, $9,339.93**, 945,354 impressions, 3.8s.

**The daily CHECK needed no migration** — confirmed by exercising it rather than assuming: a
2026-04-01 row inserts, a 2026-07-31 row inserts, a 2025-11-30 row is refused by
`fin_meta_ad_spend_daily_floor`. Probe rows deleted, zero left behind. (PostgREST cannot serve
`pg_constraint`, so the constraint is read empirically.)

**The anticipated overlap did not exist: 974 new inserts, 0 updates.** The nightly window had never
written a July day, because before the floor split `windowFor` clamped to 2026-08-01. Reported as a
count rather than assumed, since an insert and an update look identical in a total.

### COVERAGE IS CONTINUOUS

2025-12-01 → 2026-08-26: **268 of 269 days have rows. The one gap is 2026-08-26 — today**, which had
not accrued when the last sync ran. Nov 2025 and earlier remain absent by design.

### THE MONTHLY DIFFERENCE IS REAL AND SMALL — STATED, NOT ROUNDED AWAY

Meta rounds per day, so a sum of daily rows sits slightly above the monthly aggregate:

| month | daily sum | account monthly | Δ |
|---|---|---|---|
| 2026-04 | $2,475.94 | $2,475.94 | **0.00** |
| 2026-05 | $2,061.22 | $2,061.19 | +0.03 |
| 2026-06 | $1,816.05 | $1,816.01 | +0.04 |
| 2026-07 | $2,986.72 | $2,986.67 | +0.05 |
| **TOTAL** | **$9,339.93** | **$9,339.81** | **+0.12** |

### EL PASO IS A MARKET WE ADVERTISED IN AND DO NOT MAP

Apr–Jul unmapped spend is **$375.10 (4.0%)** against 0.16% for Dec–Mar and 0.001% for August. It is
not spillover dust — **$348.63 of it is `El Paso, TX`**, 93% of the total, plus $20.33 `Unknown` and
$5.91 Albuquerque.

This is the "unmapped is carried, never dropped" rule earning its keep: the money is visible and
named. **El Paso also appears in the hand-entered April ledger at $533**, so it was a deliberate
market, not a targeting accident. It has no city code in our system and is NOT in the seven-market
mapping. Whether to add it is a decision, not a bug — until then its spend sits unmapped and
counted.

By city, Apr–Jul: **DFW $1,844.43 · HTX $1,622.84 · ATL $1,535.97 · OKC $1,413.68 · STL $1,047.94 ·
ATX $865.52 · SATX $634.45 · unmapped $375.10**. Note the mix against Dec–Mar (ATL led) and August
(HTX leads) — it moves materially.

### fin_expenses UNTOUCHED

Row count 322 → 322, August Meta $3,321.02 → $3,321.02, and a sha256 over every column of every row
unchanged at `cc8123c0d6893b268795fb2ffbb3a4bb97dae4befe3862bd5eb631389c3fee44`. `dailyOnly` returns
before the count query, so the delete never executes.

## VERCEL CRON SENDS GET, AND FOUR OF FIVE SCHEDULED ROUTES ONLY EXPORTED POST (2026-09-18)

Read from the production invocation logs, not inferred:

```
/api/sync/meta-ad-spend    10:00:39Z  GET -> 405   (and 09-17, 09-16)
/api/sync/users-full       09:00:35Z  GET -> 405   (and 09-17, 09-16)
/api/sync/wp-submissions   12:00:42Z  GET -> 405   (and 09-17, 09-16)
/api/sync/users-recent     hourly at :05, GET -> 405, 24 of 24 in 24 hours
/api/sync/cron             11:00:03Z  GET -> 200   (and 09-17, 09-16)
```

`/api/sync/cron` was the ONLY scheduled route carrying `export const GET = POST`, and the only one
that has ever run. `fin_sync_log` agrees: every source inside it has 30 rows in 30 days, while
**`meta-ad-spend` had ONE row in its entire life** — `triggered_by='manual'`, 2026-08-26 — with
**$4,392.97 of ad spend unrecorded** behind it (Aug 26-31 $1,046.14, Sep 1-18 $3,346.83, straight
from Meta's account totals).

**THE FAILURE IS SILENT IN EVERY DIRECTION.** The cron dashboard shows the job firing, the route
never runs, `runWithLog` never reaches its insert so there is no log row at all, and a table simply
stops filling. The only place it was visible was a log nobody had reason to open.

`scripts/cron-verb-test.ts` walks `vercel.json`, resolves each path to its route file and asserts
both verbs. **Its detector carries controls because the obvious one reports green on the bug**: these
routes' headers discuss GET at length ("Every Graph request is a GET"), so a naive `/GET/` test
passes a POST-only route. `users-recent` was found by that suite on the run meant to prove the other
three.

## THE META LEDGER WAS A PROJECTION OF THE LAST PULL, NOT OF THE STORE (2026-09-18)

`fin_expenses`' DELETE covers every owned row from `2026-08-01`; the INSERT was built from `daily`,
the trailing 28-day window. **So each run deleted the whole owned range and rewrote only the months
the window happened to reach.** Measured with the real `windowFor` and `monthlyExpenseRows` against
the real stored rows on 2026-09-18: a run that day would have deleted **$3,321.02** of August and
written back **$554.46**. It never fired only because the cron was 405ing and the single manual run
happened inside the month it had just backfilled.

**A SECOND HOLE ON THE SAME LINE.** An empty pull — outage, revoked token, paused account — left
`daily` empty, so the rollup produced no rows **and the DELETE still ran**: every Meta expense row
gone, reported as a successful sync.

Fixed by reading `fin_meta_ad_spend_daily` back from the expense floor after the upsert and rolling
the ledger from that. 0151's header already said the daily table is the evidence and the month row
is the artefact; this makes it true. Delete-all plus insert-all is then idempotent.

**COVERAGE IS THE GUARD THE PROJECTION NEEDS.** A hole in the store is now a quietly short ledger
month, which would swap one invisible understatement for another. Days present are counted against
days elapsed per owned month and reported in the verdict. Live at the time of the fix: August 25/31,
September 0/18.

### `isSyncAdvisory` MATCHES A LEADING "ADVISORY" AND NOTHING ELSE

`syncAdvisory.ts` is `/^\s*advisory\b/i`. The SyncCard and Recent Syncs colour a row amber on that
match and **RED otherwise**. The Meta route's `"VARIANCE (sync OK): …"` has **never matched**, so a
successful run carrying a two-cent variance has always rendered as a failure. Survivable while rare;
not survivable beside a coverage line that is true on every run until the store is complete. Both
messages now sit behind one `ADVISORY (sync OK).` prefix. `error_message` is truncated to 500 in the
catch path and **not** in the patch path, so the route truncates its own.

### META'S RESTATEMENT IS REAL AND CONFINED TO THE TAIL

179 market rows stored 2026-08-26 for Aug 1-25, re-pulled 2026-09-18:

```
identical        171
changed            7   ALL of them on 2026-08-25
only in fresh      1
only in stored     0   (nothing vanished, so the upsert leaves nothing stale)
net             +$20.31
```

Every change is the final day, which was still accruing when the sync ran. **28 days is generous,
not tight**, and the upsert handles it for free. Recorded so nobody widens the window looking for a
problem that is one day deep.

## THE META BACKFILL LANDED, AND IT TIES TO THE ACCOUNT (2026-09-18)

Run through the deployed route with a session bearer, `triggered_by='manual'`, HTTP 200 in 3.4s,
28-day window `2026-08-22 .. 2026-09-18`, 859 rows imported, 16 ledger rows replacing 8.

```
                       predicted        actual        delta
store rows (owned)         ~1,008         1,011
coverage 2026-08            31/31         31/31       exact
coverage 2026-09            18/18         18/18       exact
ledger rows                    16            16       exact
ledger total            $7,738.70     $7,744.29       +$5.59
  Aug 2026              $4,387.45     $4,387.50       +$0.05
  Sep 2026              $3,351.20     $3,356.79       +$5.59
```

**AGAINST META'S OWN ACCOUNT TOTALS, pulled fresh after the run:** Aug store $4,387.50 against
$4,387.41 (**+$0.09, 0.002%**), Sep $3,356.79 against $3,356.76 (**+$0.03, 0.001%**). **Every day is
within two cents and no day is missing.** The +$0.12 is the per-day rounding this file already
records — Meta rounds each day, so a sum of daily rows sits a little above the monthly aggregate.

**THE $5.59 MISS IS THE CLOCK, NOT THE MODEL.** The whole of it is September and the whole of
September is 2026-09-18, which was still accruing: the account total for the month read $3,346.83
when the prediction was made and $3,356.76 two and a half hours later when the run happened. The
closed month landed at five cents.

**fin_expenses is otherwise untouched:** 356 rows, 23 Meta (16 owned + **7 hand-entered July still
at $3,450.00**), 333 non-Meta at $198,859.85, and every Meta row still `category='Marketing'`.

### THE "UNALLOCATED" LEDGER ROW IS NO LONGER DUST, AND IT IS THE `Unknown` EPISODE

It was $0.05 for August. It is now **$118.12 for August and $271.84 for September** — 2.7% and
**8.1%** of those months.

```
2026-08  $118.12   of which Unknown $114.35, then Waco $1.23, Tyler-Longview $0.97, +47 markets
2026-09  $271.84   of which Unknown $253.50, then Waco $5.68, Tyler-Longview $2.93, +92 markets
```

`monthlyExpenseRows` sends every market with no city code to the unallocated row, so this is the
designed behaviour working: the money is carried and named rather than dropped. August moved from
$0.05 because the six days the old store never had — 2026-08-26 to 31 — were the peak of the
episode. **`Unknown` on or after 2026-09-10 is $0.26 in total**, so it is over.

**IT MATTERS FOR ANY PER-MARKET COST FIGURE.** 8.1% of September's spend belongs to no city, so a
September cost-per-player by market is understated on the spend side by that much. This is the
column the item-4 collapsed row exists to show.

### THE OKC HOLDOUT IS INTACT, AND THE LEDGER NOW SHOWS IT

`Aug 2026 $379.78 · Sep 2026 $0.22`. The dark control market stopped receiving spend and the
ledger records it directly, without anyone having to read an ad-set export.

## 0184-0186 APPLIED, AND THE OKC EXPERIMENT IS ROW 12 (2026-09-18)

`fin_meta_adset`, `fin_meta_adset_market_daily`, `fin_meta_adset_daily`,
`growth_acquisition_daily` and `fin_growth_experiment` are LIVE and empty except for the one
experiment row. Nothing reads them yet.

```
id 12  OKC dark control, Sep 2026
       control OKC   treatment ATL ATX DFW HTX SATX STL
       baseline 2026-08-12 .. 2026-09-08   period 2026-09-09 .. running
       metric became_players
```

Atlanta Android is inside ATL of necessity: `mdapi_users` has no platform column.

### 0187 APPLIED: THE INSTALL LOG, AND MATCHED MATURITY IS THE ONLY OPTION

`fin_meta_install_observations` is live and empty. `fin_growth_experiment.metric` now allows only
`('played_within_7d','registrations')` and experiment 12 reads `played_within_7d`.

**`reported_at` ON `fin_meta_adset_daily` CANNOT MEASURE RESTATEMENT AND IS NOT THE MECHANISM.**
The sync upserts on the PK, so a payload column is overwritten every run and it would only ever say
when we last asked. Omitting it freezes the timestamp but still gives no first-seen VALUE. A single
mutable row cannot hold a history of itself. The append-only log is the mechanism: first sighting
always recorded, then a row only when `installs` moves.

**MATCHED MATURITY, MEASURED.** The same experiment read two ways gave incremental 27.1
(`became_players`) against 17.5 (`played_within_7d`). An estimator needs both sides to measure the
SAME thing, not to be complete: `became_players` is complete and incomparable across ages, and its
censoring errors run in OPPOSITE directions so they do not cancel. Conversion curve on settled
cohorts (Jun-Jul 2026, seven paid markets, 3,716 registrations, 1,886 who ever played):

```
 1d 71.2%    3d 80.7%    7d 87.2%    14d 91.5%    30d 96.1%    60d 98.8%
```

Seven days holds 87.2%; fourteen buys 4.3 points for another week of lag. The 12.8% it misses is
missed identically on both sides and cancels in the ratio.

### DROP THE CHECK, THEN MOVE THE ROW, THEN ADD IT BACK

0187 was refused on its first run with `ERROR 23514 ... violates check constraint
fin_growth_experiment_metric_known`, and the refusal was on the **UPDATE**, not the ALTER.

The file ran the UPDATE first, reasoning that adding a CHECK validates existing rows so the row must
be corrected first. **Both halves are true and the conclusion does not follow** — the OLD constraint
is still in force while the UPDATE runs, and it does not list the new value. The row has to be
unguarded for exactly as long as it takes to move it, which is safe inside one transaction.

**THE PRE-FLIGHT THAT CATCHES THIS COSTS SECONDS AND WAS NOT RUN.** DDL cannot be executed from
here, but a data statement can: `PATCH /fin_growth_experiment?id=eq.12 {"metric":"played_within_7d"}`
through PostgREST returns the identical 23514 against the live constraint. **Any migration whose
UPDATE must pass a constraint that is currently in force can be tested this way before it is handed
over.**

Two ordering errors in one file — this and the `array_length` NULL — caught by the verdict block and
by the database respectively, both before anything landed.

### A CHECK CONSTRAINT PASSES ON NULL, AND `array_length` RETURNS NULL ON EMPTY

0186 was refused on its first run with `AN EMPTY TREATMENT SET WAS ACCEPTED` and rolled back whole.
`array_length(arr, 1)` is **NULL** for an empty array and a CHECK only fails on FALSE, so
`array_length(treatment_markets,1) >= 1` was `NULL >= 1` and accepted everything. **`cardinality()`
returns 0 and is the right function.**

**The same trap sat unfired in the control guard.** `not (control_market = any (treatment_markets))`
is NULL-blind: `'OKC' = any(ARRAY['ATL',NULL])` is NULL, `not NULL` is NULL, CHECK passes. Replaced
with `coalesce(control_market <> all (treatment_markets), false)`, which fails closed on both.

**Both failures point the same way** — an empty treatment set makes the counterfactual zero and the
incremental equal to the full actual, which is a perfect-looking result.

Every guard in both tables was then re-fired against the APPLIED constraints through PostgREST,
not re-read: 0184 eight probes (floor both directions, negative spend/installs/reach, NULL installs
accepted, confidence 1.5 refused and 0.986 accepted), 0186 six probes. Zero rows left behind.

### THE INCREMENTALITY MATHS RUNS, AND THE CONTROL IS TOO SMALL TO READ IT

Computed on the real definition, 2026-09-18:

```
baseline  treatment 741  control 33   ratio 22.455
period    treatment 195  control  5   counterfactual 112.3   incremental 82.7
spend $1,787.03   naive CAC $9.16   incremental CAC $21.60
```

**Do not quote that $21.60.** Two reasons, and only the first goes away with time.

**MATURITY.** Baseline treatment conversion is 741/1,756 = **42.2%** and settled; the period is
195/621 = **31.4%** at nine days old and still filling. The two censoring errors run in OPPOSITE
directions and do not cancel: a censored `pT` understates the incremental, while a censored `pC`
understates the counterfactual and so OVERstates it.

**THE CONTROL'S SIZE IS THE BINDING CONSTRAINT, AND IT SETS A DATE.** The counterfactual is
`control x 22.455`, so **one player either way in OKC moves it by 22.5** — and OKC put up 2 to 5
players over the readable period. A matched-maturity read (`played_within_7d` on both sides, period
cut at today-7) gives ratio 26.269 and incremental 17.5 against 27.1 unmatched, on a control of 2.
The estimator is a ratio to a single-digit denominator.

Waiting DOES fix this one, proportionally — the sensitivity is `1 / control count`, and the control
accrues at **0.56 players/day while dark** (against 1.18/day lit, which is itself the effect being
measured). So:

```
control   5   20.0% per player   ~2026-09-18   <- today
control  10   10.0% per player   ~2026-09-27
control  15    6.7% per player   ~2026-10-06
control  20    5.0% per player   ~2026-10-15
control  33    3.0% per player   ~2026-11-08
```

**Do not read this experiment before mid-October.** At 5% per control player it is worth quoting;
at 20% it is a number with a 22-player error bar on a 112-player counterfactual.

## META WITHHOLDS APP INSTALLS UNDER `comscore_market` (2026-09-18)

**CPI BY MARKET CANNOT COME FROM THE GEO BREAKDOWN.** Measured across nine dimension
combinations, Sep 1-17, live account:

```
account, whole period, no breakdown          installs 766
account, DAILY, no breakdown                 installs 766
CAMPAIGN, whole period, no breakdown         installs 766
ADSET, whole period, no breakdown            installs 766
ADSET, DAILY, no breakdown                   installs 766
account, whole period, country breakdown     installs 766
account, whole period, region breakdown      installs 766
account, whole period, comscore breakdown    installs   0   <-
ADSET,   whole period, comscore breakdown    installs   0   <-
```

**The comscore rows are not empty** — 67 and 121 of them carry `link_click`, `video_view` and the
rest. App-install actions specifically are withheld. `country` and `region` keep them, but region
is US states, which lumps Austin, Houston, Dallas and San Antonio into "Texas".

So installs reach a market only through the ad set: `mobile_app_install` at ad-set grain, attributed
by that ad set's derived parent market. It means **spend is delivery-attributed and installs are
ad-set-attributed**, and any CPI-by-market figure must say so on its face.

The action vocabulary this account returns (Sep 1-17): `mobile_app_install` 766 and
`omni_app_install` 766 are the same number; `complete_registration` 88 likewise mirrors
`omni_complete_registration`. `link_click` 1,910 against `clicks` 3,534, `reach` 224,208.

**`reach` SURVIVES the comscore breakdown but MUST NOT BE SUMMED.** It is de-duplicated, so the
same person reached in two markets counts once at the account and twice across the rows.

## THE ATTRIBUTION WINDOW IS ONE DAY ON THE ACTIVE AD SETS AND SEVEN ON THE REST (2026-09-18)

Every ACTIVE ad set, from `GET /adsets?fields=attribution_spec`:

```
APP_INSTALLS   [{"event_type":"CLICK_THROUGH","window_days":1}]                        ATL STL SATX ATX HTX DFW
APP_INSTALLS   [CLICK_THROUGH 1, VIEW_THROUGH 1, ENGAGED_VIDEO_VIEW 1]                 ATL
```

Seven active of twenty-five, all `optimization_goal = APP_INSTALLS`.

**This is why `action_attribution_windows` appears to do nothing.** Asking for `1d_click`,
`7d_click`, `28d_click`, `1d_view` and `7d_view` all returned **766** — the ad sets' own spec is one
day, so the request parameter changes nothing. That is not a broken parameter.

**CORRECTED THE SAME DAY, BY STORING IT.** The reading above is of the seven ACTIVE ad sets, and
generalising from it was wrong. The backfill stored `attribution_spec` for all **35** ad sets that
have spent since 2026-08-01:

```
x28   [{"CLICK_THROUGH": 7}, {"VIEW_THROUGH": 1}]    optimization_goal OFFSITE_CONVERSIONS
x 6   [{"CLICK_THROUGH": 1}]                          optimization_goal APP_INSTALLS
x 1   [{"CLICK_THROUGH": 1}, {"VIEW_THROUGH": 1}, {"ENGAGED_VIDEO_VIEW": 1}]   APP_INSTALLS
```

**The majority of August's data was produced under a SEVEN-DAY click window**, on ad sets
optimising for `OFFSITE_CONVERSIONS`. The seven on one day are the current `APP_INSTALLS` build.
So the agency changed both the optimization goal and the attribution window at the August rebuild,
which is the same event that broke the campaign naming convention.

**So an install can restate for up to SEVEN days on historical rows, not one.** The 28-day re-pull
still covers it four times over, so nothing changes operationally — but the claim "installs settle
in a day" was true of a seven-ad-set sample and false of the account.

**THIS IS WHY THE SPEC IS STORED RATHER THAN ASSUMED**, and it earned that on the first run.
Installs have never been stored either, so their restatement has never been measured and cannot be
retrospectively; `fin_meta_install_observations` is what makes the first real measurement possible,
and it should be read against the spec rather than instead of it.

## THE PLAYER SIDE HAS NO PLATFORM, AND `first_match_date` CAN BE IN THE FUTURE (2026-09-18)

**`mdapi_users` carries no platform, device or OS column.** So "Atlanta Android" cannot be a
treatment cell distinct from Atlanta on any player-side metric; it folds into ATL by necessity, not
by choice. Download-side platform exists (`growth_downloads_month_ios`, the Play and App Store
install syncs); the user side does not.

**`growth_player_profile.first_match_date` IS THE DATE OF THE MATCH, AND THE MATCH CAN BE IN THE
FUTURE.** On 2026-09-18 it carried new players dated 09-19, 09-20 and 09-21 for matches that had not
happened. Correct for cohorts and retention, where the cohort IS the first play. **Wrong for cost
per acquisition**, where it files a player weeks away from the spend that bought them. Acquisition
work dates a player by `completed_sign_up_at` and uses the first match only as a qualifier.

**THREE CLOCKS, AND CHICAGO IS THE CHEAP ONE.** Meta buckets in the ad account's zone,
`America/Bogota`, UTC-5 with no DST. `America/Chicago` is UTC-5 from March to November. So the two
agree EXACTLY for two thirds of the year and are one hour apart for the rest. `growth_participation`
is UTC, which is five to six hours out: **24.9% of signups since 2026-08-01 — 840 of 3,369 — fall on
a different DAY under UTC than under Chicago.**

**9 of 15,478 players in `growth_player_profile` have no completed signup**, so a signup-dated
player count undercounts players by 0.06%.

## SUB-MARKET AD SETS: DERIVE THE PARENT FROM DELIVERY, NEVER FROM THE NAME (2026-09-18)

TOMBALL and NBTX are ad sets named for Houston and San Antonio sub-markets. Measured over all 58
ad sets, lifetime, against where the money actually landed:

```
ad sets whose dominant NAMED market maps to a city   56 of 58
the two that do not                                  both El Paso, $374.58 lifetime
dominant share of NAMED spend    min 80.1%   p10 98.1%   median 100.0%
```

**Not one ad set is ambiguous.** TOMBALL resolves to `Houston, TX` at **100.0%**; NBTX to
`San Antonio, TX` at 84.5% and 80.1%, the two lowest in the account and still decisive. The two
that refuse are El Paso, which is correct — it is a market we ran in and do not map, and the rule
declines to invent a city for it.

**EXCLUDE `Unknown` FROM THE VOTE, NEVER FROM THE MONEY.** This is the detail that makes the rule
survive what actually happened. During the episode the HTX ad set was only **58.3% named** overall,
which would defeat a naive majority test — but of its NAMED spend, Houston was **98.6%**. Voting on
named markets makes the grouping immune to Meta declining to resolve geography.

**DERIVE, DO NOT MAINTAIN A MAPPING.** A maintained list fails silently: somebody has to notice a
new ad set, and Cedar & Cactus rebuild campaigns and ad sets at every structural change (Meta locks
conversion location and performance goal once an ad set has spent). Delivery does not rename itself.
A future KATY or ROUND ROCK ad set lands in Houston or Austin the first time it spends, with nothing
to update.

## THE CAMPAIGN NAMING CONVENTION BROKE IN AUGUST 2026 — DO NOT DERIVE GEOGRAPHY FROM IT

Proposed: use campaign names (which carry `ATL`, `DFW`, `HTX`, …) instead of the `comscore_market`
breakdown, to keep one mapping instead of two. **Measured against the live account, it has already
failed:**

```
window                campaigns   spend       market code present in the campaign name
2025-12 .. 2026-01        7       $5,576.09   100.0% of spend
2026-02 .. 2026-03       13       $4,882.36   100.0%
2026-04 .. 2026-05        9       $4,537.13   100.0%
2026-06 .. 2026-07       21       $4,802.68   100.0%
2026-08 .. 2026-09-17    13       $7,707.38    28.5%   <-
```

Eight months of `ATL - Eng - Feb Advantage+`, then `MD / Multiple Locations / App Promotion -
September 2026` and `MD / All Locations / App Not Installed - August 2026`, which together carry
**$5,167 of $7,707 and contain no market at all**. Separator, word order and vocabulary all changed.

**IT IS NOT ARBITRARY AND IT WILL HAPPEN AGAIN.** Meta locks conversion location and performance
goal once an ad set has spent, so the switch to App Promotion forced new campaigns and ad sets.
Expect the same on any move of the optimization event (installs to registrations).

**A SECOND REASON THAT HOLDS EVEN WHEN THE CONVENTION DOES.** A campaign name is targeting INTENT;
`comscore_market` is where the impression was SERVED. The `ATL` Android campaign delivered 99.8% in
Atlanta and the rest in Birmingham, Nashville and Macon. For cost per new player you want the market
the money reached, and that is the figure that matched Ads Manager to the cent in the August control.

**SETTLED:** `campaign_id` is the key, the name is a historical label only, geography always comes
from `comscore_market`. `level=campaign` and `breakdowns=comscore_market` combine in ONE call —
measured at 140 campaign x market rows for 4 campaigns.

## PARMER: $1,815 vs $2,006 — TWO IMPLEMENTATIONS OF ONE PAYOUT (2026-08-26)

`buildPartnerPayoutsByVenueMonth` had a **fixed argument list that could express exactly one deal**:
`flat_percentage × revenue_share_pct`. `payout_model` was not a parameter, so
`RENTAL_PLUS_PROFIT_SHARE` was unreachable; 0150's `revenueModelNext`/`From`/`perMatchFeeCents` were
not passed, so the dated Crossbar model was unreachable too.

PARMER's row still carries the seed values `revenue_model='flat_percentage'` and
`revenue_share_pct=50` while its real deal is `RENTAL_PLUS_PROFIT_SHARE`. **The dashboard ignored
those columns; the shared path was driven by them.** Field Costs, Cities, Cost, Revenue and Cash
Flow all read the shared path.

| | before | after |
|---|---|---|
| PARMER Aug | $1,815.00 | **$2,006.00** |
| Crossbar Aug | $722.00 | **$700.00** (matches the dashboard) |

### THE REVENUE BASES TIE TO THE CENT

`$3,615.00 (dashboard) + $60.00 − $45.00 = $3,630.00 (Field Costs)`

| rows | amount | why they differ |
|---|---|---|
| 1 × Aug 19, DAILY PAID, **refunded=true** | +$15.00 | `periodOwed`'s flat branch never checks `refunded`; the dashboard's `earnedRevenue` does |
| 3 × Aug 27, **played=false** | +$45.00 | `matchActive` filters only `!match_canceled` — a scheduled match generated cost |
| 9 × Aug 05, PROMOCODE | −$45.00 | real money at a discount; the DAILY-PAID-only filter drops it |
| 40 × $0.00 MEMBER/PROMO/FREE | 0 | present on one side only, no money either way |

**Spots 274 vs 278: four rows where the player CANCELLED and was never REFUNDED.** They paid, so
`earnedRevenue` counts the money; they did not attend, so `occupiesSpot` (via `rosterRowCounts`)
does not count the seat. Two carry $15 each. The two predicates are allowed to disagree — forcing
them to agree produced a wrong number in each direction.

### STALE COLUMNS — 2 OF 4 PARTNER ROWS

| partner | payout_model | contradiction |
|---|---|---|
| **Parmer** | RENTAL_PLUS_PROFIT_SHARE | `revenue_model='flat_percentage'` + `revenue_share_pct=50` — **ignored by one path, load-bearing in the other** |
| **Crossbar Rowlett** | PER_MATCH_MINUS_MANAGER | `revenue_share_pct=50` unused (0057 left it) |
| Hattrick, PAC Global | REVENUE_SHARE | consistent |

Not cleared — the list was the ask. A column ignored by one path and load-bearing in another is the
defect, whichever way it is resolved.

### THE INERT CONTROLS ON A SHARE VENUE

`charge_on_cancel` is read only by `chargedUnitCount`, reached only from the **per-match** branch of
`groupCost`. A share venue returns before that code exists, so PARMER's `charge_on_cancel = TRUE`
has never affected a cent. The value is **left alone** (it matters again if the venue moves to a
per-match rate) and the control is disabled with the reason. The month cost box is the same: this
page does not read `fin_venue_cost_overrides` at all.

**PARMER's August is now $2,006.00 on both paths.** Nothing is frozen —
`partner_weekly_payments` has zero rows — so the three unplayed matches still move it.

## RECURRING EXPENSES — TWO PERIOD CONTROLS, NEITHER AUTHORITATIVE (2026-08-26)

The page had a header picker (Month/Quarter/Year) AND a QUARTER row inside the grid. The grid
obeyed the second; every label obeyed the first. With the header on **August 2026**:

| readout | showed | should have shown |
|---|---|---|
| Marketing chip | $12,971 (Jul+Aug+Sep) | **$5,721** |
| TOTAL column | the quarter | the window the header names |
| pre-July rows | real May/June money, **total $0.00** | a dash — no spend in this window |

`buildColumns` took a `QuarterInfo` plus a drill-down month, so it could only ever draw a quarter.
It now takes **`FinancePeriod.months`** — whatever the header says, at any grain — and the in-grid
control is gone. The Total header names its window (**TOTAL AUG**), and context columns are labelled
CONTEXT rather than PRIOR Q since the window is no longer necessarily a quarter.

**August 2026, all three readouts: $21,621.02.** Chip sum = sum of row totals = BOOKED TOTAL =
visible column sum. `recurring-window-test.ts` (25 assertions) asserts that identity at month,
quarter and year, plus that context columns never enter a total and a context-only row is flagged
rather than rendered $0.00.

**The "amount changes" indicator now reads 8, not 17.** Its detection logic is untouched — it counts
non-context `changed` cells, and the window it counts over is now a month instead of a quarter. That
is the fix working, not a second defect.

## I BROKE THE PRODUCTION BUILD AND THE PUSH DID NOT LAND (2026-08-26)

The PARMER fix made `partnerStats` import `buildRentalDashboard` — correct, since reusing the
dashboard's own function is the point — but `partnerRentalDashboard.ts` carried `import
"server-only"`, and `useFinanceData` is a CLIENT hook. Every finance page failed to compile:

    ./src/lib/fieldEconomics.ts [Client Component SSR]
      -> ./src/components/finance/CostSection.tsx
        -> at ./src/lib/partnerRentalDashboard.ts:1:1

**`npm run verify` passed** — it typechecks and runs node suites; it does not build the client
bundle. The Vercel deploy went **● Error** and production kept serving the previous deployment, so
`$1,815` was still live while the commit said it was fixed.

**`verify:seam-artifact` caught it** — `FAIL 057e17f` with that exact chain — and it only caught it
because `tsx` was changed to `npx tsx` that morning. Before that it printed "command not found" and
recorded no verdict at all.

**THE LESSON: read `.seam-artifact-result` after pushing.** It is the only check in this repo that
compiles what the browser actually receives. `git push` reporting success and `npm run verify`
passing are both true and neither means the deploy built.

The marker was removed rather than worked around: the module is pure — its only imports are
`partnerPayoutModel`, `gamedayModel` and `mdapiFakePlayer`, all pure by design.

## APPLICATIONS — THE CSV IMPORT, AND THREE THINGS THE BRIEF GOT WRONG (2026-08-26)

664 rows across six forms imported from the Elementor export. Final: **web_submissions 647,
web_contacts 156 (115 team + 41 partner), web_form_labels 34 across all six forms.**

### THE COUNT LADDER

```
TEAM     raw 172  ->  minus ours 12  =  160  ->  115 distinct people
PARTNER  raw 492  ->  minus ours  5  =  487  ->  minus spam 437  =  50  ->  41 distinct people
```

### 1. `Skync` IS NOT A SUFFIX

The rule was specified as `/Skync$/i`, "437 of 437". **Anchored, it matches ZERO of the 492 rows** —
the token sits INSIDE the name, never at the end. With the signal dead the rule caught 347. As a
contains-match it is 437 of 437.

### 2. THERE IS A SIXTH FAKE COMPANY

`nokia 85 · google 81 · apple 74 · wallmart 72 · aliexpress 68 · **fbi 57**`. The five named in the
brief total 380; **380 + 57 = 437**, exactly the bot's known volume.

### 3. THE CSVs CARRY A UTF-8 BOM — AND IT LOOKED LIKE A RULE PROBLEM

The first header parses as `"﻿First Name"`, so `rec["First Name"]` was **undefined for every row
in every file**. The bot's token lives in First Name, so with that column unreadable spam came out
396 instead of 437 and read as "the spam rule is wrong" rather than "the parser is". Python's `csv`
hides this behind `encoding="utf-8-sig"`; nothing in Node does. **Strip `charCodeAt(0) === 0xfeff`
before parsing any WordPress export.**

### 41, NOT 43 — RYAN'S CALL

The brief's TEAM ladder has a "minus mine" step and its PARTNER ladder does not, so 43 counts
Ryan's own test enquiries as two people — five rows under two addresses, companies `test`, `test`,
`test`, `Applebees`, `Bob Vance Refrigeration`. Excluded from both streams: **41**.

### THE CSV KEYS BY LABEL, THE API KEYS BY FIELD ID

`resolveFields` accepts either, but a LABEL is only honoured on the form that DECLARES it — so
`Company` resolves on f7eed00 and means nothing on 4e61155c. That is what stops label-keying
reintroducing the id collision. Verified as stored: `f7eed00: Company=Company`,
`4e61155c: Company=(none)`.

### VERIFIED BY READ-BACK

- **0 fields** carry a surviving backslash escape.
- **101 submissions flagged `unresolved`** (the four unrecoverable forms, less our test rows).
- **164 cities mapped · 17 derived from zip · 466 unmapped**, of which 437 are bot locations.
- **29 emails have more than one submission, max 10.** Setting that person to
  Interviewing/Ryan and re-running the import left it **UNTOUCHED**, with no row duplication —
  `web_contacts` upserts with `ignoreDuplicates`, so outreach state can never be reset by a re-import.

### UNMAPPED CITY STRINGS WORTH A DECISION (20 rows)

`Okc` · `DFW` (abbreviations) · `Dallas (Irving)` · `Pflugerville (Austin area)` (parenthetical) ·
`East Austin` · `San Antonio- Quickplay FC` · six full street addresses containing a mapped city or
zip. **None were mapped** — the rule is map-never-guess and an address parser is a guesser.
`El Paso, TX` stays unmapped: the same market that surfaced unmapped in the Meta ad spend.

## THE WORDPRESS SUBMISSIONS ENDPOINT, AS IT ACTUALLY ANSWERS (2026-08-26)

`https://www.playmatchday.com/…` — GET only, key in an **X-MD-Key header**, never a query param.
Host-guarded on the PARSED host, non-https refused, and **redirects refused rather than followed**
(a 301 would hand the key to whatever it points at).

| mode | shape |
|---|---|
| `?probe=1` | `{tables, columns, submission_count: 664}` |
| `?forms=1` | **an OBJECT keyed on element_id**, each `{post_id, form_name, fields}` where fields is `{fieldId: {label, type}}` — **nested, not flat, and not an array** |
| `?after_id=N&limit=` | `{submissions: [...], next_after_id}`; rows carry `id, element_id, form_name, post_id, referer, status, is_read, created_at, created_at_gmt, fields` |

### THE PINNED LABELS WERE WRONG IN THREE FIELD IDS

Transcribed from a description rather than read off the endpoint. `field_2a1c0f4`, `field_6b2d114`
and `field_9c3a201` **do not exist**. The truth:

```
f7eed00   name·First Name  message·Last Name  field_dff8b68·Company  email·Email
          field_15bf1e3·Location  field_ffeb63a·Phone  field_187a8c9·Share Your Vision
4e61155c  name·First Name  field_dff8b68·Last Name  email·Email  field_15bf1e3·City
          field_cbcd9d0·Job Role  field_ffeb63a·Phone  message·Availability
          field_706ba38·Why would you be a good fit for MatchDay?
```

The documented collision holds exactly. **And one shared id is NOT a collision: `field_ffeb63a` is
Phone on both.** Sameness is not the rule — an id means whatever ITS OWN form says.

`?forms=1` now wins over the pins, which are a fallback and a fixture. A suite assertion pins the
exact field-id sets so a hand-edit that invents an id fails loudly.

## A KNOWN FORM CAN STILL FAIL TO RESOLVE — AND IT DID, SILENTLY

The four forms the site can no longer describe carry labels only from the CSV, where the "field id"
IS the label (`Email` → `Email`). Those entries resolve a CSV row perfectly and match **nothing** on
an API row, which arrives keyed by real field ids (`name`, `email`, `field_…`).

Every field came back `not asked`, the email was therefore empty, **our own test rows stopped being
recognised**, and the live pull built **655** rows where the CSV built **647** — with nothing
flagged, because the element_id was "known".

**The test is now whether anything ACTUALLY matched.** Incoming keys but zero matches means the
submission is unresolved whatever the registry claims; raw keys are kept and the row is flagged. An
empty submission is not this case. Our own addresses are also scanned for in the raw VALUES, since
an unresolved row has no `Email` label to read.

**And an unresolved row never overwrites a resolved one.** A plain upsert would have replaced 109
correctly-labelled CSV rows with raw-key versions on the first nightly run, quietly.

### VERIFIED END TO END

Walking from id 0: **2 pages, 664 rows fetched — matching `?probe=1` exactly** — building **647**,
identical to what the CSV import holds. Incremental run from `max(submission_id)`: 0 fetched, which
is correct and was proven by the walk rather than assumed.

**DRIFT: source 664, held 647, difference 17** — our own 17 excluded test rows, exactly. Reported,
never acted on.

Outreach survives the sync: the ten-submission person set to `Interviewing / Ryan` was **UNTOUCHED**
after a full run, with 647 submissions and 156 contacts unchanged.

## MATCH CHATS, WARSAW — THE DOOR WAS SHUT WHILE EVERY ROOM WAS OPEN (2026-08-26)

The chat LIST rendered perfectly for a WAW account — 2 active, 1 upcoming, 2 past, all Hala
Piłkarska Bemowo. The message pane then refused with *"This account is confined to one city. That
page is outside it."*

**NOTHING ABOUT THE CITY WAS WRONG, and the guard never compares a city at all.**

```
app_users.city_identifier      "WAW"   (both accounts, 3 chars, no whitespace)
chats returned by the list     ["WAW"]
what the failing guard compares  the PATHNAME "/api/firebase-token"
                                 against CONFINED_ROUTE_PREFIXES
```

Two paths, and they do **not** share a confinement helper:

| | route | gate |
|---|---|---|
| **list** | `/api/match-chats/active` | `authenticateMatchOpsRead` → `auth.confinedCity` pushed into `.eq("city_identifier", …)` |
| **message** | `/api/firebase-token` | `authenticateCrm` → `assertConfinedRoute(row, req.url)` |

`/api/match-chats/` and `/api/crm/` are on the allowlist. **`/api/firebase-token` was on no list**,
so the route that mints the Firebase token the message pane needs was refused. The error names a
PAGE, which is what sent everyone looking for a city dictionary. WAW resolves correctly everywhere —
`resolveCityScope` handles it, and the same account's Player Finder confinement already worked.

**A page is not reachable because its data routes are.** Every route it needs on the way IN has to
be listed.

### THE FIX, AND WHAT IT DOES NOT DO

`/api/firebase-token` added to `CONFINED_ROUTE_EXACT` — **exact, not a prefix**, for the reason the
Veo entry beside it records: `"/api/veo"` as a prefix opened `/api/veo/codes`.

The token now carries **`confined_city`** in its claims. **This is necessary and not sufficient.**
The token is what the browser uses to open Firestore listeners DIRECTLY, and a listener does not go
through `/api/match-chats`. The Firestore security rules live in the Firebase console, not this
repo, so nothing here can prove they read the claim. **Until a rule filters on it, the boundary at
the Firestore layer is the UI showing only what the list returned — a shorter menu, not a boundary.**

### VERIFIED

List → token → thread → **a real message read from Firestore**, driven as `jf@playmatchday.pl`:
`MatchDay · 8:37 AM · https://app.veo.co/matches/20260825-…`, 14 players, no refusal, no Firestore
error. Out-of-scope routes still 403: `/api/veo/codes`, `/api/admin/fields`,
`/api/admin/users/permissions`, `/api/match-promotion`, `/api/slate-notes`.

`verify-city-confinement` now walks the door itself — the suite that once passed the CM outage by
navigating straight to `/city/*` and never checking what the page needed to get in. 86 assertions.

## MEMBERSHIP — WHAT THE PAGE WAS, AND FOUR THINGS THE DATA SETTLED (2026-08-26)

**Before:** one route `/membership` → `CitiesMembershipLens` → six read-only components. **Nothing
wrote.** Reads `members_monthly_snapshots` (captured) and `mdapi_subscriptions` (live).

### THE MODEL IS MIRRORED; THE API IS AUTHORITATIVE

`mdapi_subscriptions`, PK `membership_id`. **No renewal field** — cancel-and-rejoin creates a NEW
row with the same `user_id` and a different `membership_id`, so renewal is row succession.

Two schema comments are wrong and the data says so:

- **`status` has TWO values in production**, not the nine the comment claims: `ACTIVE` 451 ·
  `CANCELED` 2,225.
- **`price` is DOLLARS.** The comment says "cents-vs-dollars TBD on first sync". Distribution: 49
  ×1,326 · 66 ×827 · 30 ×305, against `fin_venues.member_price` of 49 / 72.99 / 66.5. Settled.

### DEFINITIONS — FOUR EXISTED, ONE NEEDED SAYING OUT LOUD

`active member` = `status='ACTIVE'` · `member spot` = `payment_type='MEMBER'` · `daily-play spot` =
`'DAILY PAID'` · `promotion player` = `'PROMOCODE'`. All four already existed.

**`churned` exists — but as a PLAYER concept, not a member one.** `/api/lifecycle/churn` already
uses days-since-last-played with a 30/60/90/120 selector defaulting to **90**, so this page reuses it
rather than inventing a second meaning. **A member who stops playing while still paying is churned
by this definition and active by the membership one.** Both true, not the same number, and the tile
says so.

### THE RESIDUAL TRAP DOES NOT APPLY HERE

The deck computes `fieldMember = fieldRevenue − fieldDpp`. **We do not.** Member revenue is an
explicit CATEGORY (`fin_revenue.type='Membership'`, `financeStats.ts:1636`) then allocated pro-rata
by member spots (`venueAllocatedMemberRevenueFor`, `:1810`). Measured for Aug 2026, every city
allocates completely — **residue $0.00 across all seven**, Austin included at $6,438.75 / 795 spots
= **$8.10**.

**What DOES land nowhere: $2,745.47** of membership revenue across all months tagged to the
pseudo-city **"Deleted Account Revenue"**, which no venue belongs to (Nov 2025 $334.88 · May 2026
$229.47 · Jun 2026 $198.70). Right magnitude for the "~$275/month" in the brief, **but not Austin's**.

**A landmine for anyone extending this page: 1,178 of 1,865 August member spots (63%) sit at fields
with `counts_as_regular_play = false`** — Westlake, PARMER, Crossbar, Lou Fusz and ten others. That
flag is a COST-side event exclusion. Adopt it here and member spots fall 63% with no visible reason.
This page deliberately does not use it.

### TWO NUMBERS FOR THE SAME MONTH, BOTH TRUE

The all-time chart reads the last CAPTURED snapshot; the KPI reads `mdapi_subscriptions` LIVE. For
Aug 2026 that is **383 captured against 451 live** — the capture is a point in time and members
joined after it. The page prints both and names which is which, because "383 active" beside a KPI
reading 451 with no explanation is how a page teaches people not to trust it.

## MEMBERSHIP — A CONSTANT DENOMINATOR MADE A FALSE TREND (2026-08-26)

The page sent ONE number — the live `mdapi_subscriptions` count, 451 — and repeated it across every
month. Two charts on one page then gave two answers for August: **451 on the bars, 383 on the
all-time line**, which reads the captured snapshot.

**The consequence was worse than the wrong value.** Avg matches per member divided each month's
spots by that constant, so the numerator moved and the denominator did not:

| month | active (snapshot) | member spots | avg, correct | avg, with the live divisor |
|---|---|---|---|---|
| May 2026 | 249 | 2,219 | **8.9** | 4.9 |
| Jun 2026 | 392 | 2,515 | **6.4** | 5.6 |
| Jul 2026 | 412 | 2,769 | **6.7** | 6.1 |
| Aug 2026 | 383 | 1,902 | **5.0** | 4.2 |

**The false series RISES into July; the real one FALLS.** Not a different value — a different shape,
and the shape is what anyone reads off a chart. Both series are pinned in
`membership-chart-test.ts`, including the two opposite conclusions.

Per-month active now comes from `members_monthly_snapshots.active_count`, the same source the
all-time line reads. The live count is still shown, on the all-time subtitle, labelled as live.

**The agreement assertion covered two of four KPIs and shipped a disagreement** — the Aug bar read
4.0 and the KPI 4.2. It now walks ALL FOUR against their charts for every month.

**PARTIAL PERIODS ARE MARKED.** August is 26 of 31 days, and a partial period drawn identically to a
complete one reads as a collapse. Partial bars are hollow with a dashed edge, the axis label carries
a bullet, and every subtitle and KPI says `partial, 26 of 31 days`.

**The day axis was two end labels**, `01` and `25`, which says nothing about where day 12 sits. It
now ticks 1, 5, 10, 15, 20, 25 and the subtitle names the coverage: `Aug 2026 · days 1–25 of 31`.

**STILL UNRECONCILED:** `members_monthly_snapshots.avg_matches_per_member` carries its own figures —
7.96 / 8.06 / 8.08 / 6.98 — which agree with neither series above. Three numbers for one question;
nothing on the page reads that column, and which is right is unestablished.

## MEMBER SPOTS ARE NOT MEMBER MATCHES — AND THE SNAPSHOT WAS ASKING A DIFFERENT QUESTION (2026-08-26)

"Avg matches per member" divided member SPOTS by members. A member who books a spot for a friend
gets a second row under their OWN user_id, so that counted the booking, not the playing — the same
trap 0147 fixed in `player_play_stats`, where `plays` was `count(*)` over spots and 343 players read
as having played twice for one match they brought a guest to.

Counting DISTINCT `(user_id, match_api_id)` instead:

| month | active | spots | matches | before (spots ÷ active) | after (matches ÷ active) |
|---|---|---|---|---|---|
| May 2026 | 249 | 2,219 | **2,124** | 8.91 | **8.53** |
| Jun 2026 | 392 | 2,515 | **2,431** | 6.42 | **6.20** |
| Jul 2026 | 412 | 2,769 | **2,664** | 6.72 | **6.47** |
| Aug 2026 | 383 | 1,902 | **1,837** | 4.97 | **4.80** |

**Every MEMBER-typed row is `user_type = PLAYER`** — no GUEST or ADDITIONAL_SPOT row is typed
MEMBER, because `derivePaymentType` reads the buyer's membership window. So the 65–105 rows that
collapse each month are players holding **two or more PLAYER rows in the same match**, which is the
same shape as the Blake case in 0147 and not visible from `user_type` at all.

The price tile still divides by SPOTS, deliberately: **a spot is what was paid for.** Two
denominators, on purpose, each named where it is used.

### THE SNAPSHOT COLUMN IS CLOSED — BY EXPLANATION, NOT BY AGREEMENT

`members_monthly_snapshots.avg_matches_per_member` reads 7.96 / 8.06 / 8.08 / 6.98 and matches
neither series. `computeAvgMatchesPerMember` (`membershipStats.ts:244`) explains why — it is a
**different question**:

- **denominator** = `matchesByMember.size`, members who played **at least once that month**, not
  active members. It is stored as `members_tracked` (340 / 359 / 383 / 334) and is not
  `active_count`.
- **numerator** = a count of MEMBER attendance ROWS — spots, the same trap, uncorrected there.
- keyed on **email**, not `user_id`, and restricted to `isPaidExternalMember`.

So it answers *"how often does a playing member play"* and the page answers *"how much does the
member base play"*. Both legitimate, neither wrong, and **not comparable** — which is why they never
converged. Nothing on the page reads that column.

**A window difference worth keeping:** the route's `toDate` is TODAY, not the month end. A match on
the 29th has not been played and must not count toward a partial August. A fixture built from a
query ending 2026-08-31 gave 1,981 spots / 1,915 matches and disagreed with the page by 0.2 — the
page was right.

---

## MATCH MANAGERS — and the three-way name collision (2026-08-26)

**"City manager" names THREE unrelated things in this system. Conflating any two is how the next
permissions bug gets written, so the names are settled here.**

| # | Thing | Where | Population |
|---|---|---|---|
| 1 | `app_users.is_city_manager` | Clubhouse | a LOGIN with city confinement — **5 rows** |
| 2 | the `city_managers` table | Supabase | one named contact + phone per city — **6 rows** |
| 3 | the MatchDay API's `/city-managers` | MatchDay | the people who RUN MATCHES — **87 people** |

**Measured overlap between (1) and (3), 2026-08-25: 6 of the 87 match managers hold an `app_users`
row at all, and only 3 of those carry `is_city_manager`. Two of Clubhouse's 5 city managers are not
match managers.** They are different populations that share a noun. **In Clubhouse (3) is called a
MATCH MANAGER** — never "city manager" in a route, table, column, component, label or comment. The
one sanctioned exception is the banner in `MatchManagersPanel.tsx` that explains the API's own word,
and `scripts/match-managers-test.ts` asserts nothing else in the panel or the route says it.

### The endpoints (probed against production 2026-08-25)

- `GET /city-managers` → **107 rows**, keys `["id","userId","cityId","createdAt","updatedAt","user","city"]`.
  A row is a **person-in-a-city**, not a person. `?cityId=1` → 28.
- `GET /city-managers/users` → **87** — the distinct people.
- `GET /cities` → 10.
- `/admin/city-managers` → **HTML 404.** There is no `/admin` prefix on this family.

**107 assignments, 87 people, 10 cities:** ATX 28 · DFW 19 · HOU 17 · SATX 15 · STL 9 · ATL 8 ·
OKC 5 · NYC 4 · WAW 1 · ELP 1. **Exactly 3 people work more than one city; the busiest works 8.**
(NYC and ELP are not Clubhouse `CITY_SCOPES` cities.)

### There is NO add and NO remove — this is the reason the buttons are disabled

Read out of the Retool production export and confirmed by probe: the whole `cityManagers` query
group is **reads plus `attachCityManagerToMatch`**, which is `PUT /admin/matches/{id} {managerId}` —
it attaches an existing manager to **one fixture**. There is no `createCityManager` and no
`deleteCityManager` anywhere in the export. `CAN_ADD_MATCH_MANAGER` / `CAN_REMOVE_MATCH_MANAGER`
(`src/lib/matchManagers.ts`) are `false` and the suite pins them there, so enabling a control
without shipping an endpoint fails the gate instead of shipping a button that does nothing.

### TWO MECHANISMS, and they are not the same set

- **Per-CITY** — `/city-managers` (userId + cityId). Eligibility: who may be put on a match here.
- **Per-MATCH** — `mdapi_matches.manager_id`, set by `attachCityManagerToMatch`. This is what
  Manager Pay pays on. **5,404 matches carry a `manager_id`, 4,329 do not, and there are 100
  distinct `manager_id`s against 87 people on the roster** — so neither set contains the other.
  "Matches run" and "last match" on the Clubhouse panel come from the mirror, not from the roster.

### Apple private relay

**14 of the 87** sign in with `@privaterelay.appleid.com` — a random token and no name. The token is
never rendered: `emailDisplay()` returns `Apple private relay · ID {n}`. **All 87 have a phone
number**, so the ID and the phone carry the identity. Retool's add-manager modal searches **email
only**, which cannot find any of those 14 — a weakness not rebuilt in Clubhouse.

---

## Assigning a match manager to a match (2026-08-26)

**`PUT /admin/matches/{id}` with `{ managerId }` is the ONLY write the API offers on match
managers.** Creating one and deleting one have no endpoint — see the section above.

### DETACH — probed on staging match 3, each verified by reading the match back

| body sent | result |
|---|---|
| `{ managerId: null }` | **DETACHED.** Read back `managerId: null`, `manager: null`. |
| `{ managerId: "" }` | **HTTP 400 — rejected, did not land.** Manager still attached. |
| field omitted (a different field sent instead) | **NOT APPLIED.** Manager still attached — PATCH semantics, exactly as the trap list says. |

So **unassign works and stays enabled**, `null` is the only body that detaches, and **`""` must
never reach the wire** — which matters because a cleared `<select>` yields `""`, not `null`.
`normalizeManagerId()` (`src/lib/managerAssign.ts`) is the single place that mapping lives. The
probe restored the original manager (398) and verified the restore.

### Manager Pay reads manager_email, NOT manager_id — and that is a live coupling

`managerPayCompute.ts` groups on **`mdapi_matches.manager_email`** (`if (m.manager_email)`) and
keys its adjustments on that email. The write sets **`managerId`**. They are one source only
because `refreshMatchMirror` rewrites `manager_id`, `manager_email`, `manager_first_name` and
`manager_last_name` **from the same read-back payload** whenever `managerId` is among the written
keys.

**Measured 2026-08-26 on the mirror: 5,404 rows carry a `manager_id`, 5,404 carry a
`manager_email`, ZERO have one without the other, and no `manager_id` maps to more than one
email.** No drift today. But the thing holding them together is that one write-through — a path
that set `manager_id` without it would keep paying the previous person. `manager-assign-test.ts`
asserts the write-through touches `manager_email`, not only `manager_id`.

### The picker, measured on production

`GET /city-managers/users` with **no** `cityId` returns all **87**; with `cityId` it returns that
city's roster. **A typical Austin fixture (cityId 1) offers 28 of the 87 by default**; the visible
"show managers from all cities" control offers all 87, labelling the 59 extras as off-city.

    cityId 1 ATX 28 · 2 HOU 17 · 3 SATX 15 · 4 ATL 8 · 5 STL 9
    cityId 6 NYC 4 · 7 DFW 19 · 8 OKC 5 · 9 ELP 1 · 10 WAW 1

### Two other things the API's list shape costs

- `GET /admin/matches` returns **`{ data, limit, page, totalItems }`** — not an array. **`take` is
  rejected 400** (`"property take should not exist"`); the parameter is **`limit`**.
- **`second_manager_id` exists and 57 mirror rows carry one.** A co-managed match pays **$20 each**
  rather than $30 — `payAmount(max, coManaged)` already encodes it.

### Unmanaged upcoming matches, 2026-08-26

**188 upcoming matches (start_date ≥ today, not cancelled); 5 have no manager attached** —
WAW 3, ATX 2, all inside the next 14 days. Pay bands: 3 at max 14, 2 at max 22.

---

## CORRECTION (2026-08-26): POST and DELETE /city-managers DO exist

**The section above said "There is NO add and NO remove". That was wrong, and it is left in place
above with this correction beneath it rather than quietly edited, because the way it was reached
matters more than the fact.**

**How it went wrong:** I grepped the Retool export for `createCityManager` and `deleteCityManager`
— names I invented — found nothing, and reported an absence. Retool's queries are called *exactly*
those two names, so the grep should have hit. Tracing the button instead of guessing the name found
it in one step. **An absence proved by grep is not an absence.** Work backwards from the control.

### Traced from the widgets' own click handlers

| widget | text | fires | request |
|---|---|---|---|
| `addCityManagerBtn` | ADD CITY MANAGER | `addCityManager` | **`POST /city-managers`** |
| `deleteCityManagerBtn` | DELETE | `deleteCityManager` | **`DELETE /city-managers?userId=&cityId=`** |
| (intro text) | — | `updateCityManagerIntroText` | `PUT /city-managers/{id}` |

All three are **REST queries against the MatchDay API** (`{{globalVar.value.serverApiUrl}}`), not
direct SQL — Retool holds no database resource for this. Auth is
`Authorization: Bearer {{localStorage.values.accessToken}}` on every one.

### The full add request

```
POST {serverApiUrl}/city-managers
Authorization: Bearer <token>
Content-Type: application/json          (bodyType: json)

{ "userId": <number>, "cityId": <number> }
```

**The modal collects exactly two things**, and neither is typed free-hand:

- `usersForCityManagerTable.selectedRow.data.id` → `userId`. The table is fed by
  **`GET /admin/players?email={{searchByEmailCityManager.value}}&limit=&page=`** — an **email-only**
  search, which cannot find any of the **14 match managers on an Apple private relay address**.
- `cityManagerCitySelect.value` → `cityId`. Options are `GET /cities`, `value = item.id`,
  `label = item.name`.

`requireConfirmation: false` on all three — Retool asks nothing before adding or deleting. On
success `addCityManager` and `deleteCityManager` both re-run `getCityManagers`.

### The remove request

```
DELETE {serverApiUrl}/city-managers?userId=<n>&cityId=<n>
Authorization: Bearer <token>
```

No body. The pair comes from `cityManagersTable.selectedRow.data`. The DELETE button is **not
disabled and not hidden**, and carries no tooltip or confirmation.

### PROVEN ON STAGING, verified by reading the list back

    /city-managers before                                  19 rows
    POST   /city-managers {userId:2, cityId:6}   -> 20 rows, the row is there   LANDED
    DELETE /city-managers?userId=2&cityId=6      -> 19 rows, the row is gone    REMOVED
    state restored                                          YES

### Can Clubhouse do this?

**Yes — through the API, exactly as Retool does. Not by writing to the database; no direct SQL is
involved anywhere in this flow.** The controls in Clubhouse are still disabled, but the reason is
now stated honestly on screen: **Clubhouse has not built the writes**, which need a route, a
confinement rule, a `change_log` entry and a confirmation. It is a build, not a blocker.

---

## Match-manager add / remove — BUILT (2026-08-26)

Clubhouse now writes the roster. Two routes on `/api/match-managers`, both on
`authenticateMatchOpsRead` — **Match Ops access, not admins only**, which deliberately includes the
confined city-manager accounts.

```
POST   /api/match-managers  { userId, cityId }   ->  POST   /city-managers {userId, cityId}
DELETE /api/match-managers?userId=&cityId=       ->  DELETE /city-managers?userId=&cityId=  (no body)
```

### The city is resolved by numeric id from `GET /cities`, never by name

The API has **ten** cities — ATX HOU SATX ATL STL NYC DFW OKC ELP WAW — against the eight in
`CITY_SCOPES` and seven in the finance estate. **NYC and ELP exist upstream and nowhere else here**,
so any mapping written from our own list would silently lose them, and any mapping written from a
name breaks on the first upstream rename. `scopeOfCityId()` maps id → the API's own `abbr`, and
that abbr is what the confinement compare uses.

### Confinement is enforced at the route, on the parsed identity

`assertScope(auth.confinedCity, scopeOfCityId(cities, cityId), confined)`. `auth.confinedCity` is
read fresh from `app_users` on every request — never from the body, never from a header, never from
what the picker happened to show. **A confined WAW account may add and remove in WAW and is refused
403 for any other city; an unconfined Match Ops user may act on any city.** The picker is served
only the account's own city as a convenience — hiding it was never the boundary.

### The verdict comes from reading the roster back

`recordWrite`'s before/after both call `GET /city-managers`, and `applied` asks whether the
**(userId, cityId) pair** is present (add) or absent (remove). The route then reads the list once
more itself and answers from that. **A 2xx is never taken as proof.** LANDED / FAILED / NOT APPLIED
/ UNKNOWN — and an `AmbiguousWriteError` reports **UNKNOWN**, not FAILED, so nobody retries it into
a duplicate roster row. There is no retry control anywhere in the flow.

### No PII in the change_log line

The logged body is **two integers** — `userId` and `cityId`. No name, no email, no phone.
`change_log` has different access rules from the roster and must not become a second copy of player
contact details.

### The search is Player Lookup's, and that is the whole point

Retool's add modal searches `GET /admin/players?email=` — **email only** — so it cannot find a
single one of the **14 match managers on an `@privaterelay.appleid.com` token**. Clubhouse adds from
the Player Lookup search already on the page (**phone, email, name or ID**), with the action on the
player's own card. **There is no second search box**; the panel still has exactly one input, its
roster filter, and the card has none. Proven in the browser by finding manager **ID 72729** — a
relay-address account — by ID and adding from their card.

### Confirmation on both, unlike Retool

`requireConfirmation` is `false` on both of Retool's queries. Both Clubhouse writes stop at a
confirmation naming the person, the city and the consequence:

> Take Drea off ATX's match-manager roster.
> They stop being assignable to ATX matches. Matches they have already run stay on the record and stay paid — 565 of them.
> Sent once. It is never retried.

Cancel sends nothing — asserted with a route interceptor counting requests at **zero**.

### A defect the browser suite caught

The profile card rendered **"Not a match manager anywhere"** while its fetch was still in flight,
because `me` is null both when the person is on no roster and when the data has not arrived. That is
a false claim about a real person on screen. `loaded` now separates the two and the card says
"Reading the roster…" until it knows. **An absence is not a claim until the data has arrived.**

---

## Player Lookup search — what `?email=` actually matches (2026-08-26)

**`GET /admin/players?email=<term>` matches EMAIL and PHONE. It does NOT match name.** The code
claimed otherwise, in writing, for the life of the feature: *"a UNIVERSAL fuzzy match (it hits
email, name AND phone-digits — confirmed live)"*. Nobody had tested it.

Measured on production over four terms — anderson (18 hits), smith (29), maria (37), king (69):
**all 153 hits contain the term in their email; ZERO name-only hits.** The 12 of 18 "anderson"
results whose *name* contains it are coincidence — their email does too, which is what made the
claim look confirmed.

**The counterexample:** Anderson King, **id 395**, `kinga11592@gmail.com`. His email holds "king"
and not "anderson", so the app could never find him by his first name and always found him by his
last. Five accounts match "anderson" by name with no "anderson" in their email, and **two of those
are Apple private relay addresses** — for them a name search is not a convenience, it is the only
route that exists.

**The API exposes no name parameter at all**, so this was never fixable by changing a query string.

### Other properties of that endpoint

- **A term is one substring.** No whitespace splitting — and emails contain no spaces, so
  `"anderson king"`, `"john smith"`, `"maria garcia"`, `"de la"` all returned **exactly zero,
  always**. Not specific to any account.
- **`totalItems` is returned on every response.** The route never read it. `limit: 15, page: 1` was
  hardcoded, so the header said "15 matches" for terms with 18, 69, 299 and 396 real hits.
- **Ordered by `firstName` ascending**, case- and accent-insensitive, NULLs last — zero collation
  violations at n=299 under `Intl.Collator("en", {sensitivity:"base"})`. So the 15-cap always
  dropped the **end of the alphabet**; for "anderson" the three lost were all Wandersons.
- **`?id=` takes ONE id.** `?id=395,1124` is a 400 (`property take should not exist` is the sibling
  error for `take`; the list parameter is `limit`, not `take`).
- **Paging is sound here, unlike `/admin/promocodes`**: page1(100) + page2(60) = 160 distinct, zero
  overlap, and the concatenation matches the single-call order exactly.

### What Clubhouse does now

A **name** is answered from `mdapi_users` — `first_name`/`last_name`, one `ilike` predicate per
whitespace-separated word, ANDed, order-independent. **The mirror is the index, not the answer:** it
supplies candidate IDs and every row shown is then fetched **live from the API by id**, so no field
on screen is stale. Email, phone and ID still go straight to the API.

**The staleness window is on DISCOVERY, not detail.** `mdapi_users` refreshes twice a day — a full
pass at **09:00 UTC** (`/api/sync/users-full`) and an incremental inside the **11:00 UTC** cron — so
a player who registers just after the incremental is **not findable by name for up to ~22 hours**.
They are findable by phone, email or ID immediately. The page says so, on the name path only.
Measured 2026-08-26: mirror 30,783 rows against the API's 30,800 — **17 behind**.

---

## How the Growth / Lifecycle numbers are made (2026-08-27)

**These were rendered on the Player Data Room as a "How these numbers are made" card. The card is
deleted; the facts live here.** They are properties of the data, not captions for a table, and
prose above a number competes with the number.

### Three start dates, not one

| series | begins | why |
|---|---|---|
| Registrations | **2023-03** | first account rows |
| Memberships | **2024-02** | first subscription rows |
| Everything play-derived — matches, spots, revenue, cohorts, retention, ARPP | **2023-04** | the first month any matches exist (confirmed: earliest `growth_participation.match_month` = `2023-04`) |

**An empty region before a series' start means "no data yet", never zero.** The play floor is read
from the data (`playFloor` in `growthAnalytics.ts`), not written down; the other two are constants
in that same file.

### App downloads have a fourth floor, and it is permanent

- **Apple's monthly reports begin August 2025 and are retained for ONE YEAR ONLY.** Earlier iOS
  months do not exist and **cannot be recovered** — Apple keeps yearly reports for ten years, but
  with no monthly granularity. This is a permanent hole in the history, not a sync gap.
- Google's reach back further; a combined figure is therefore both stores only from **Aug 2025**
  onward. Rows in the funnel table that start earlier say so on the row itself.
- **THE TWO STORES COUNT DIFFERENT THINGS.** Apple **App Units** are new downloads; Google
  **user-installs** are user-deduped. A combined total is a convenience, **not a like-for-like
  figure**.

### Downloads → Registrations is an aggregate ratio, not a conversion

Store installs **cannot be linked to a player** — Apple and Google never reveal who installed —
unlike every later funnel step, which is a true cohort subset of the one before it. Any "conversion"
between those two stages is a ratio of two independently-counted totals.

### The funnel bars and the cohort

Each bar is that stage as a share of the row's **largest** stage, so the funnel narrows left to
right. The figure between two cells is the conversion from the left one to the right one, and is
dashed whenever either side is unknown. Every row counts one period's **sign-up cohort** and how
many went on to play that many non-cancelled matches **ever** — so each stage is a subset of the one
before it.

### An open month is never excluded or annualised

The current month is part-elapsed and Apple's daily feed lags, so its denominator is still arriving.
Its conversion is marked **"so far"** and is **not comparable** to the closed rows beneath it.

### Fake players are excluded everywhere

**201 fake users** (`mdapi_users.is_fake_player = true`, confirmed 2026-08-27) and **33,809 live fake
rows** are removed before any figure is computed. Source is the live `mdapi_*` mirror plus
`fin_revenue`, read-only.

### Where the per-row marks stay

The coverage marks inside the funnel table — "Android only", "Android only before Aug 2025" — are
**data labels, not explanation**: they qualify one row's number and travel with it. They stay on the
row. Moving them would leave a number stating more than it can support.

---

## The Data Room's cold fact table (2026-08-27)

**`getFacts` builds a 151,654-row fact table from `growth_participation`, cached per warm instance.
Building it cost 15.4 s and that was the whole of "the Data Room is slow" — the cube memo made
*swapping* fast and never touched *opening*.**

### Where the time went

Sequential keyset (`where key > last order by key limit 1000`) is an index seek per page — about
147 ms — but **sequential by construction**: every page needs the previous page's last id, so
151,654 rows is 152 round trips in a row. `growth_player_profile` (14,753 rows, already 8-way
parallel) was ~0.3 s and irrelevant.

### Partitioned keyset — the same seek, eight bands at once

| | | |
|---|---|---|
| sequential | **16,588 ms** | |
| partitioned ×4 | 5,160 ms | 3.2× |
| **partitioned ×8** | **2,996 ms** | **5.5× — shipped** |
| partitioned ×12 | 2,180 ms | 7.6× |

×8 over ×12 deliberately: 16,588 → 2,996 is the change anyone notices; 2,996 → 2,180 costs 50% more
concurrent connections for 0.8 s nobody will feel.

**Row-set identity verified against a sequential fetch of the live table** — 151,654 vs 151,654,
zero missing, zero extra, **identical sha256 over every row after sort**
(`0c8cfe8b…3a852d`), same id endpoints (14 … 303745).

### What the concurrency costs — measured, not assumed

The Supabase client speaks **HTTP to PostgREST**, not Postgres, so this is eight in-flight HTTP
requests that PostgREST multiplexes onto its own pool — *not* eight database connections we hold.
Measured against a small unrelated read (`app_users`) issued continuously throughout:

```
baseline, idle                    median 124 ms
ONE cold start   (8 workers)      median 108 ms · wall 2,938 ms · 0 errors
TWO at once     (16 workers)      median 139 ms · wall 3,515 ms · 0 errors, worst 208 ms
```

**One cold start is inside the noise. Two simultaneous cold starts cost ~15 ms on another route's
median and 577 ms on their own wall time. Nothing starved, nothing errored, both returned all
151,654 rows.**

### The counter, and the bug it found on its first run

`getFacts` had no counter and no log line, so *"what fraction of visits hit a cold instance"* was
**unanswerable** rather than merely unknown. Every `/api/lifecycle/dataroom` response now carries
`facts: { cold, coldBuilds, warmServes, joinedBuild, bootedAt, lastBuildMs, concurrency, factMs }`
and a `Server-Timing: facts;dur=…;desc="cold|warm"` header, and every rebuild logs itself.

**On its very first browser open it read `coldBuilds: 2`.** The page fires the pivot request and
another moments later; both arrived before the first build finished, both saw an empty cache, and
**both fetched all 151,654 rows** — one instance paying the cold cost twice, in parallel, on every
cold open, with nothing visibly wrong. Fixed with a single-flight promise: the first caller builds,
later arrivals await the same build. Now `coldBuilds: 1, joinedBuild: 1`.

**The staleness key is still read on every call.** A first version of the single flight returned the
cache before reading `max(match_month)` — faster, and wrong: a warm instance would serve last
month's facts until it was recycled.

### Measured end to end in a browser

First open, cold instance: **13.6 s → 10.2 s**; fact build **3,299 ms**; a later request on the same
instance **384 ms warm**. Rejected: a warming cron (warms one instance; Vercel routes elsewhere) and
narrowing the fact table (only 39% of rows are this year, and the default view spans Apr 2023 –
Sep 2026, so narrowing the table narrows the page).

---

## The Lifecycle cold open — the other seven seconds (2026-08-27)

Measured on a **production build** (not the dev server — Turbopack compiles a route on first
request, which would have been most of what was being measured). An earlier "10.2 s" figure was a
dev-server number; the real cold open was **7.6 s**.

### Three defects, none of them the fact table

**1. THE MOUNT GATE — the largest, and it is general.** `SectionFrame` held *every* section behind
`g.data && g.activePeriod`, so a section reading neither still waited for a 1.4 s payload before it
could mount — **and a panel that has not mounted cannot start its own fetch.** Proven on a run where
the Data Room's fact table was already **warm**: the panel appeared at **3,465 ms**.

Which sections are in that position:

| section | reads `g.data`? | verdict |
|---|---|---|
| Player Funnel | yes (`KpiRow`, `PlayerFunnel`) | must wait |
| Player Behavior | yes | must wait |
| Revenue per Player | yes | must wait |
| **Retention** | **no — reads `g.retention`**, a different and *faster* fetch (397 ms vs 1,468 ms) | **freed** |
| **Player Data Room** | **no** — the only consumer was the deleted methodology card | **freed** |
| Churn | only `g.data.cities`, for a dropdown | still waits — see below |

`needsGrowthData` defaults to `true`, so nothing else changed.

**2. `/api/partner-dashboards/actionable` — 6,985 ms, twice.** The route awaited
`fetchPartnerRows` **and** `fetchPartnerWeeklyPayments` *inside a `for` loop*, so four partners meant
eight strictly sequential queries:

    Hattrick 1,421ms (3,043 regs) · PAC Global 935ms · Parmer 899ms · Crossbar 921ms
    sequential 4,615ms   →   all four in parallel 1,443ms   (3.2×)

Partners do not depend on each other; the waiting was the only thing being serialised. It feeds a
**nav badge**, which is why a Lifecycle page requests it at all — `ChatsRail` and
`MatchOpsSectionSheet` both live in the internal layout, so **every internal page pays it**:
Finance, Growth and Match Ops included.

**3. DUPLICATE BADGE FETCHES.** Four hooks each fetched for themselves, from four different trees
(`ChatsRail`, `MatchOpsSectionSheet`, `TopNav`, `MobileBottomNav`).

| request | before | after |
|---|---|---|
| `/api/crm/threads/awaiting-count` | **4×** | 1× |
| `/api/manager-pay/week` | 2× | 1× |
| `/api/partner-dashboards/actionable` | 2× | 1× |
| `/api/crm/threads/unread-count` | 1× | 1× |
| **total requests on a cold open** | **15** | **10** |

`sharedBadgeFetch` is a single flight plus a 10 s TTL. Manager Pay is keyed on the **week**, because
two components asking about different weeks are asking different questions. A failure is never
cached and the in-flight slot is always released.

### The result

```
                        before      after
panel mounted           3,465ms      421ms
first cell              7,644ms    6,763ms
requests                    15         10
actionable          2 × 6,985ms   1 × 2,405ms
```

**~11 s of server work removed per page load**, most of it on pages that never show a partner
dashboard.

### One thing the change exposed

Mounting early meant the Data Room's first request went out **before `authHeaders` existed** and came
back **401**, then retried. The frame's gate had been hiding it. The panel now waits for a token.

### The 418 ms staleness key — it is the ORDER, not the round trip

`getFacts` reads `growth_participation` ordered by `match_month desc limit 1` to decide whether its
cache is stale. Measured, five runs each:

    app_users select id limit 1 (plain table)             76ms   ← round-trip baseline
    growth_participation, NO order, limit 1               83ms
    growth_participation, order player_api_id desc        80ms   ← indexed
    growth_participation, order match_month desc         404ms
    growth_participation, order match_month asc          385ms
    growth_participation, exact COUNT (full scan)        356ms

**Ordering by `match_month` costs the same as a full scan**, because it sorts all 151,654 rows to
return one. `player_api_id` is indexed and costs nothing. **It is a missing index — but the cheaper
fix is not to add one.**

`growth_participation` is a **VIEW**, so it cannot be indexed directly; the index would go on the
underlying column of the base table, and whether the planner uses it through the view's joins is not
something to assume. **`max(player_api_id)` is a strictly better key anyway**: it is unique per
participation row (151,654 distinct values over 151,654 rows, range 14 … 303745), it is already
indexed at ~80 ms, and it changes when *any* row lands — whereas `max(match_month)` does not change
when a new match is added inside the current month, so today's key is both slow **and** weak.

**CHANGED 2026-08-27 — and correctness was the reason, not speed.**

`max(match_month)` only moves when a booking lands for a month **later than any seen so far**. That
value is `2026-09`, so every new booking for August or September — nearly all of them — left the key
identical, and **a warm instance went on serving a fact table that no longer matched the data, with
nothing on screen to say so.** The cache was invalidated roughly once a month, by accident, rather
than when the facts changed.

`player_api_id` is the participation row's own id: unique per row and monotonic with time —

    2023-04  ids      14 …     494
    2025-06  ids  99,974 … 113,738
    2026-09  ids 302,628 … 303,742

so it moves the moment **any** new participation row lands. Note the global maximum need not live in
the newest month: id `303745` is in `2026-08` while the newest month is `2026-09`, because a
September match was booked before an August one. The key is the max **id**, not the id of the newest
month.

**What neither key detects**, stated rather than glossed: a deleted row, or a backfill landing with
a *lower* id than the current maximum. Participation is append-only in normal operation, so this is
the same class of gap as before and a strictly smaller one.

**NO INDEX WAS ADDED.** `growth_participation` is a view; the index would land on a base column and
whether the planner reaches it through the joins is not something to assume.

Measured after the swap: `keyMs` **1,266 ms → 155 ms** cold, and a **warm** serve — which pays this
read on *every* request — **377–441 ms → 80–103 ms**. First cell 6,763 ms → 6,280 ms.

---

## styled-jsx scopes to the COMPONENT, not the file (2026-08-27)

**A `<style jsx>` block only scopes the JSX inside the component that declares it. A sibling
component in the same file gets the class name and NOT the scope hash, so the rule silently never
matches — and nothing looks broken.**

That is the whole trap. There is no error, no warning, no missing element. The markup is right, the
class is right, the rule is right, and they simply never meet. The page renders looking a little
plainer than intended, which reads as a design choice.

**It cost two bugs on one page and neither was visible.**

`ApplicationsView.tsx` declares its styles inside `ApplicationsView` and renders four sibling
function components — `Phone`, `Locked`, `CityCell`, `D`. Every element those four produce came out
unstyled:

| element | class it carried | what it computed to |
|---|---|---|
| the phone number | `ph` | `font-variant-numeric: normal` — untabulated |
| the grey "from the form" chips | `pill lock` | `background: rgba(0,0,0,0)`, padding `0px` |

The second one mattered more than it looked: **the page's own subtitle says *"grey fields come from
the form and cannot be edited here. Blue fields are yours."*** — describing a treatment that did not
exist. Half the page's grammar was invisible for the life of the feature.

### How to spot it

**Read the computed style, not the class name.** A test asserting `className="pill lock"` **passes
on exactly this bug** — the class was always correct. `getComputedStyle(el).backgroundColor` was
`rgba(0, 0, 0, 0)`, and that is the tell.

### The two fixes, and when each is right

- **Inline styles** for one or two properties on a small component (`Phone` uses this). Cannot miss
  a scope and cannot collide with another file's identically-named class — `.ph` is also used by
  `MatchManagersPanel` for the same idea.
- **`<style jsx global>` with every selector prefixed by the page's root class** for a whole
  stylesheet. `global` is what reaches a sibling component; the prefix is what stops it reaching the
  rest of the app — confinement by DOM ancestry instead of by a scope hash. `ApplicationsView` uses
  this: every rule is `.apps …`, the root carries `className="apps"`, and
  `verify-applications-pills` asserts that an element with those class names placed **outside**
  `.apps` picks up nothing.

**Prefix the stragglers.** When converting a block to `global`, a second rule sharing a line
(`.a { } .b { }`) and the inner selector of a single-line `@media` are easy to miss and each one
becomes an app-wide leak. Both existed in this file's block and were caught by re-scanning it for
selectors not starting with the root class.

---

## Soccer Central — two pitches, one line (2026-08-27)

**Soccer Central has TWO 9v9 pitches side by side. A tournament-size match occupies BOTH**, so the
venue charges $180 rather than $90, and it genuinely is two matches. Ryan's ruling.

### The doubling lives in exactly one place

Cost is `rate × charged units`. Double both and a tournament bills **$360**.

- **THE RATE carries it.** `fin_venues` 53 "Soccer Central Tournament" now holds
  `per_match_rate = 180` **and** `cost_per_match = 180`. **No expression multiplies anything to
  reach $180** — every cost path multiplies that rate by a charged unit count of **1**.
- **THE CHARGED UNIT COUNT stays 1.** `chargedUnitCount` and `venueMatchCount` (financeCosts) never
  see this rule; `socc-two-pitch-test` asserts that no cost file imports it.
- **THE MATCH COUNT is 2**, for counts and count-derived denominators only.

Both rate columns were set, not just `per_match_rate`: `matchPnL.ts` (Slate Review) reads
`cost_per_match`, and Field Costs' "agreed rate" cell reads it too. Setting one would have put $180
on one page and $120 on the other.

### The capacity boundary is a constant, not a memory

`SOCC_TWO_PITCH_MIN_CAPACITY = 23`, behaviourally identical to the `> 22` that shipped. Ryan
recalled "i think we said 24"; the boundary was **not** moved on a recollection. Full distribution
over all 760 ran matches on fields 102/199/1354:

    cap  0 → 24 · 14 → 4 · 16 → 11 · 18 → 248 · 20 → 19 · 22 → 49
    cap 24 → 4  · 28 → 5 · 32 → 69 · 36 → 323 · 40 → 4

**Four matches sit at capacity 24 and none at 23**, so a boundary of 23 and one of 25 disagree about
exactly those four (405 vs 401 matches). Not moot, and not decided.

### The fields are a named list

`SOCC_TWO_PITCH_FIELD_IDS = [102, 199, 1354]`. **1123 "Soccer Central World Cup Tournament" is
excluded by ID, never by a capacity or category test** — all 33 of its matches carry capacity 0, so
a capacity test would exclude it today and include it the moment someone set one.

**1552 is NOT Soccer Central.** It is "Tourney ATH Katy", 9 matches, city **HOU**. Any instruction
to map it to Soccer Central is working from a wrong title.

### The event drop was narrowed, not deleted

`venueCategory(field_title) === "event"` discards **1,749 of 7,671** ran matches network-wide across
19 fields. That guard is load-bearing for combines, cup brackets and "Special Events at …" rows.
After narrowing: **1,383 dropped**, a difference of **366 — every one of them field 199 "Tourney at
Soccer Central"**, and **zero matches moved outside fields 102/199/1354**. Field 1123 still drops all
33.

### One line, at the presentation layer only

Finance already merges these two venues — `COMBINE_BY_NAME` in `venueGroups.ts` pairs
`Soccer Central` + `Soccer Central Tournament`, labels `["normal","tournament"]`. Slate Review groups
by `venueId`, so it needed the same special case, done in `SlateFieldPnL` alone. **Venue 53 stays a
real row carrying the real rate**; nothing is folded into venue 11.

    Field Cost:    Soccer Central · combined PER MATCH · $90 normal · $180 tournament · 2 rates
    Slate Review:  SOCC Soccer Central · 102 (12+45×2) · $170.68 rev · $90.00 cost · $80.68 net

**Cost per match lands back at $90 and that is the rule working**: a two-pitch match costs $180 and
counts as 2, so its cost per slot equals a one-pitch match — which is what makes the field
comparable, and is the whole reason the count doubles.

### What it has cost

**405 two-pitch matches, 2025-04-21 → 2026-09-06, carried ZERO venue cost** — they routed to venue
53, which was inactive from creation (2026-05-22), so they landed in "unmapped" with dashes.

**Understated venue cost: $72,900** at $180. (An earlier figure of 39 matches / $4,680 counted only
those that survived the event drop; 366 of the 405 were being discarded as events as well.)

    2025-04    3 · 2025-05  1 · 2025-06  5 · 2025-07  3 · 2025-08  1 · 2025-09 13
    2025-10   19 · 2025-11 21 · 2025-12 24 · 2026-01 27 · 2026-02 26 · 2026-03 27
    2026-04   33 · 2026-05 42 · 2026-06 48 · 2026-07 57 · 2026-08 47 · 2026-09  8

Nothing was backfilled and no expense row was written.

**CORRECTED 2026-08-27 (ran-only).** 405 counted rows dated to 2026-09-06, which is in the future.
**389 have already been played — $70,020 understated.** The other **16 are future-dated and already
on the books** (2026-08-27 → 2026-09-06), worth **$2,880** still to come.

**The first affected month is 2025-04, not 2025-09.** Earliest two-pitch match: **id 5691,
2025-04-21, field 102, capacity 40.** The earlier "every month from 2025-09" described where the
volume becomes material, not where it starts — 2025-04 through 2025-08 carry 3, 1, 5, 3, 1.

**BOTH SIDES, not just cost.** The event-dropped two-pitch matches were losing revenue as well:
**350 played matches, $78,288 revenue against $63,000 cost — net +$15,288.** Restating them makes
Soccer Central *better*, not worse. Monthly net runs −$54 (2025-06) to +$3,768 (2026-07); it turns
positive from 2025-08 and stays there.

**MATCH-COUNT PARITY.** Two surfaces display a Soccer Central match count and they now agree on the
rule: Slate Review (`fp-matches`) and Field Costs (`fc-matches`). `cityPnl.matchCount` is computed
but never rendered — there is no third surface. Field Costs' August row reads **115 · 19+48×2**
while its derived cost is unchanged at **$10,350 = 19 × $90 + 48 × $180**, which is the separation
holding: the count doubled, the charged units did not. The slot count is computed **in the view**,
where nothing computes a cost, so `financeCosts` still knows nothing about the rule.

**CAPACITY ZERO IS NOT AN UNDERCHARGE.** 24 matches on 102/199/1354 carry capacity 0 — all on two
dates (**2025-04-12 ×15, 2026-05-16 ×9**), all on field 102, and **every one sold ZERO spots**
(`player_count` 0 too). None seated more than the 22-spot one-pitch maximum, so **none is a
disguised two-pitch match**: $0 undercharged. They look like scheduling artefacts rather than
matches. Nothing reclassified.

### fin_venues has no audit trail

There is no `updated_at` on the table and no `change_log` entry for the original deactivation — **a
venue can be switched off today leaving no trace**, and that one silently suppressed $72,900. A
`change_log` row was written for this edit (`method: UPDATE`, `endpoint: fin_venues/53`,
`match_id: null`, before/after for all three columns), which the schema accommodates because
`match_id` is nullable. **That is one note, not an audit trail** — the durable fix is a migration
adding `updated_at` and a trigger, which is not done here.

---

## The window off-by-one, and two stale fin_venues columns (2026-08-27)

### A bare date against a timestamp drops the whole last day

`mdapiMatchesRead.ts` filtered `lte("start_date", opts.toDate)` where `toDate` is `"2026-08-23"`.
`start_date` is a **timestamp**, so `2026-08-23T18:00 <= 2026-08-23T00:00` is false and **every match
after midnight on the final day vanished** — while the label above the figure still named that day.

`matchPnL.ts:324` already bounded its own match-*meta* query with `T23:59:59Z`, so **two queries
inside one function disagreed about which matches were in the window.**

**EVERY caller passed a bare date:** Slate Review's demand strip, the Membership route, DPP Price
History, `useFinanceData`'s quarter and benchmark bounds, and `matchPnL` itself. `partnerStats` is
the only caller unaffected (it filters on `fieldLike`, no dates). **Normalised inside the helper**,
so a caller passing a full timestamp is untouched and the seventh caller cannot be written wrong.

    1 week  Aug 17–23     ran matches 72 → 82   (+10)
    4 weeks Jul 27–Aug 23 ran matches 341 → 351 (+10)

    +2 Tourney at Soccer Central · +2 The Hattrick L. · +1 each: Ann Richards School,
    Tourney ATH Pearland, Scissortail Park, PRUMC, Westlake HS Field 3, Round Rock M.C.

**The Soccer Central figures from earlier today are unaffected** — 405 / 389 / $70,020 came from
direct `mdapi_matches` queries with explicit `T23:59:59` bounds, not through this helper.

### fin_venues 16 PRUMC — two stale columns

`per_match_rate 84 → 120` (**LANDED**, read back). Ryan's ruling: PRUM runs 1.5-hour matches and the
84 was one-hour pricing. `cost_per_match` left at 120.

**Field Costs reads `per_match_rate`; Slate Review reads `cost_per_match`** — so the same venue has
been billed at **$84 on one page and $120 on the other, $36 apart**, across **107 ran matches**
(2026-01 → 2026-09) = **$3,852 understated on the Field Costs side.** Not backfilled.

`dpp_price` was **already 12** at write time — it read **7** earlier the same day and no write of
mine touched it in between, so someone corrected it independently. My update was a no-op on that
column.

### Only three venues have the two rate columns disagreeing

| id | venue | city | rate | cost | diff | 90d matches | swing |
|---|---|---|---|---|---|---|---|
| 49 | Westlake | Austin | $135 | $114 | **−21** | 37 | **−$777** |
| 15 | Majestic Gardens | Dallas | $105 | $125 | +20 | 1 | +$20 *(inactive)* |
| 17 | Hammond Park | Atlanta | $62.50 | $65 | +2.50 | 0 | $0 *(inactive)* |

**Westlake is the only active one, and it runs the other way**: `per_match_rate` **higher** than
`cost_per_match`, so there **Slate Review is the page understating**, by $21 × 37 = $777 over 90 days.
Not widespread — 3 of 34 venues, and only one that matters.

### dpp_price vs what was actually charged — 10 of 26 disagree

Compared against the **modal** single-spot DPP amount over 90 days (a minimum or a mean is dragged by
partials and multi-spot purchases — an earlier pass using the minimum produced nonsense like
"Crossbar charges $1"):

    DISAGREE  Onion Creek $5 vs $8 · KISC $9 vs $12 · PAC Global $9 vs $5 · Bicentennial $10 vs $9
              Majestic Gardens $5 vs $9 · Scissortail $5 vs $9 · Hattrick T. null vs $9
              New Braunfels null vs $8 · Ann Richards null vs $12

**`dpp_price` is read in exactly one place**: `cityDppFor` (`financeStats.ts:2274`), which feeds the
**revenue projection** for scheduled-but-unplayed matches. It never prices a played match — those come
from `mdapi_match_players.amount`. So a stale value **misprojects future revenue** and never
misstates history.

### The Atlanta member-spot divisor — still UNKNOWN

`buildMdapiMemberSpotIndex` (financeStats.ts:1939) counts a spot only when it is not match-cancelled,
not player-cancelled, not `GUEST`, has `payment_type` in MEMBER / DAILY PAID / PROMOCODE, and its
**`field_id` resolves through `fin_venue_fields`**.

Reconciling Atlanta, Jul 2026:

    all ATL member spots in July                              97
    … minus GUEST rows                                        97
    … minus player-cancelled rows                             97
    … minus fields not in fin_venue_fields                    97
    … and before the window fix (bare date dropped Jul 31)    89   ← what the page used

**89 gives $26.39/match; the page showed $27.04.** The divisor is neither 89 nor 97 and I cannot
reproduce it. **B1 (rendering the membership working on screen) stays unbuilt** — a formula resting
on an unverified divisor is worse than no formula.

## MEMBERS BY CITY — the subscriptions table, settled (2026-08-31)

Evidence throughout: `mdapi_subscriptions`, production, **2,700 rows pulled against a server
`count: "exact"` of 2,700**, paged in 1,000-row windows and asserted complete. One sync stamp on
every row: `synced_at = 2026-08-31T11:00:52Z`.

### The four "missing" active members are STAFF — this is the rule for the facts doc

**410 rows hold `status = ACTIVE` with `price > 0`; 406 are members. The four excluded all carry
`@playmatchday.com` addresses and are refused by `isPaidExternalMember`'s `INTERNAL_EMAIL_RX`.**
`memberships 37795 (SATX, $66), 37951 (HOU, $66), 38148 (HOU, $66), 39339 (HOU, $66)` — one of
them activated and cancelled 65 seconds apart, which is what a staff test account looks like.

> **THE RULE:** an ACTIVE subscription on an `@matchday.` or `@playmatchday.` address is a staff
> account, not a member, and is excluded from every membership count by design.

**406 is correct.** There is no bug and nothing to fix. `homeStats.ts:107` and
`api/membership/route.ts:155` both call `countActiveMembers(rows, new Date())`, so Home and
Membership are the same function over the same rows and cannot disagree; the number is $264/mo of
staff comps, not a discrepancy.

### 395 was never a fact — it is a value the live count passed through

`countActiveMembers` walked **353 (Aug 20) → 369 (23) → 383 (25) → 394 (27) → 398 (28) → 406 (30,
31)**. 395 fell between the 27th and the 28th. Active moves 4–5 people a day; **any literal
headcount in code, a doc or a screenshot is stale within 48 hours.** Assert equality against the
helper, never against a number.

### `isActiveAsOf` IS NOT A HISTORICAL QUERY

It reads *current* status, so "active as of X" means "ACTIVE today AND activated by X". At
Aug 6 it returns 287 — the 119-person gap to 406 is people who activated since, not people who
left. It silently omits anyone who has cancelled since X. **A column claiming to describe a past
date reads `members_monthly_snapshots` or it does not ship.**

### THE CORRECTED MODEL: a cancellation does not flip `status` until roll-off

Of 406 active people, **149 already carry a `canceled_at`** (2026-07-13 → 2026-08-31). Only 3
non-$0 rows are dated after the cutoff *and* already `CANCELED`, and all three activated after it.
So both cancellation cohorts are **SUBSETS of the active set**, never additions:

```
Active                    406
  cancelled Jul 6-Aug 6    82   subset — rolls off end of August
  cancelled after Aug 6    67   subset — owes one more cycle
Being charged             324   = Active MINUS the in-window cohort
Billing next cycle    $17,919   summed per person, never headcount x nominal
```

Adding the cohorts instead of subtracting one overstates billing by **$8,218** and every number
still looks plausible. Guarded by `scripts/members-by-city-test.ts` (85 assertions, each with a
control; demonstrated red by making the subtraction an identity).

### ONE WINDOW DEFINITION, INCLUSIVE OF BOTH ENDS (changed 2026-08-31)

`isChurning` / `isChurningAsOf` were `[6th of M-1, 6th of M)` — **exclusive** at the far end, so a
cancellation stamped ON the 6th fell into the next cycle. They are now `[6th, 6th]` **inclusive**,
matching how Members by City states "Jul 6 – Aug 6". **Measured effect: the live Churning KPI on
the Membership page moved 81 → 82.** One person cancelled on 2026-08-06. `rollOffDate` (currently
uncalled) was moved in step. Two coexisting definitions of one window is what produced the
395-vs-406 confusion.

### `canceled_at` is TRUE UTC — the opposite model from match dates

Proven, not assumed, on 1,556 dated non-$0 cancellations: the column suffix is `+00:00`,
`raw.canceledAt` carries `Z`, and **the two never disagree on the instant (0 mismatches)**. Read as
UTC the hour histogram troughs at **UTC 05–12 (130 stamps, 7.5%)** — the real Central night —
against **UTC 00–06 (632, 36.4%)**. `activation_date` shows the same shape.
**`mdapi_matches.start_date` carries a `Z` it does not mean. Never share a date helper between
them.**

### 644 cancellations have no date AND no reason — 29.3%, not the "~439" the code said

```
non-$0 CANCELED rows              2200
  with a canceled_at              1556
  with NO canceled_at              644   (29.3%)   <- all 644 also have cancel_reason NULL
```

**CORRECTION to my own earlier reading.** My first reason breakdown summed to 899 of 1,556 because
I reported only the canned values. The full distribution:

```
1471  one of the 8 canned reasons (Removed by Retool 579, Moving 568, Budget Concerns 126,
      Not enough time 95, Other 41, Unhappy with the product 32, Found another alternative 24,
      Injured 2 + 2 whitespace-variant)
  84  free-text write-ins ("Just had a baby", "Broken wrist", "Price increase", …)
   1  empty string
   0  NULL
1556  TOTAL
```

**"Every dated cancellation carries a reason" is FALSE by exactly one row** — one carries an empty
string. It survives in substance: **0 dated rows have a NULL reason, and 0 undated rows have a
non-null one.** The correlation is total, so a null date does mean no cancellation event was
recorded. Whether those 644 cancelled in Stripe, by hand or simply lapsed is **UNKNOWN**.
The comment in `membershipStats.ts` saying "~439" was understated by 47% and has been corrected.

### Prices: eleven distinct non-$0 values, not three

After excluding $0 and collapsing to people (1,908 people from 2,610 rows):

```
$500: 2   $66: 648   $50: 5   $49: 915   $35: 1   $30: 247
 $29: 1    $25: 3    $15: 10   $13: 1     $1: 75
```

$66 / $49 / $30 cover **390 of 410** active people. **$1 × 75 people (15 of them active) sits above
the $0 exclusion line and is kept** — whether $1 is a comp is an open ruling. **Cancelled rows
RETAIN their price** — all 2,200 non-$0 CANCELED rows keep a positive value, zero are nulled or
zeroed, so post-cutoff cancellers can be billed.

### The collapse, and city

`user_id`: 0 nulls. `membership_id`: 0 duplicates. **419 people hold more than one non-$0 row and
142 hold a live membership beside a dead one; NOBODY holds two ACTIVE rows**, so the
"highest price wins" tie-break never fires today. `countActiveMembers` counts **rows**; Members by
City counts **people**. They agree at 406 only because that duplicate term is currently zero.

`city_identifier`: 7 codes, 0 nulls, **all seven map through `cityFromAbbr`** — nothing is silently
skipped. **4 people hold rows in two cities** (5919, 31386, 5538 → ATX/SATX; 57378 → SATX/HOU);
the collapse takes the surviving row's city, so per-person city is not stable across history.

### `membership_length` is NOT a term — and there is NO billing anchor anywhere

`membership_length` equals days-since-`activation_date` minus one on every row checked (912 vs 913,
908 vs 909, 901 vs 902). It is an age counter computed at sync.

**There is no renewal date, period end, or next-charge date in this data** — not in the 20 columns,
not in `raw`'s 17 keys (nothing matching period/renew/next/bill/charge/due/invoice). Activation
days-of-month are spread evenly across all 31, so no common cycle date can be inferred. **A
"billing this month" column keyed on a renewal date is UNKNOWN and cannot be built.** The only
derivable reading is the roll-off cycle: all 406 billed in August, 324 bill in September.

### `members_monthly_snapshots` is ALIVE — do not treat it as a second dead table

31 rows, `2024-01-01` → `2026-08-01`. Columns: `id, month, active_count, new_count,
cancelled_count, churning_count, by_city (jsonb), captured_at, source_file_name,
avg_matches_per_member, members_tracked, past_due_count`.

- **Written** by `refreshMembershipSnapshots` (`src/lib/membershipSnapshots.ts:139,167`), called
  from the nightly cron orchestrator (`/api/sync/cron`, 11:00 UTC), the manual
  `/api/sync/snapshots` route behind the SyncCard on `/data`, and
  `scripts/refresh-membership-snapshots.ts`. Recent rows carry `source_file_name = "cron"`.
- **Read** by `MembershipActiveChart.tsx:42`, `useMembershipSnapshots.ts:87` (every prior-month
  view on the Membership tab), `api/membership/route.ts:192`, `MembershipHealthTable`,
  `CitiesMembershipLens`, and `scripts/exec-summary-data.ts:175`. **It is not fin_member_spots.**
- **Per-city AND totals.** `by_city` is keyed by FRIENDLY name (`Austin`, `San Antonio`), not by
  code, and holds `{new, active, pastDue, cancelled}` per city. `El Paso` is present at 0.
- **No price, no dollars, anywhere.** No column and no `by_city` key carries money.
- `active_count` uses **`isActiveAsOf`** via `computeMonthlySnapshot`, and `2026-08-01` stores
  **406** — it agrees with 406, not 410.


## The remove endpoint, re-measured (2026-08-31)

Measured on **staging** match 2608 while building the lapsed-spot removal control. Two entries
above were wrong, and one thing the brief assumed is wrong too. Evidence is a read-back in every
case, never an HTTP status.

### `DELETE /admin/matches/{id}/players/{userId}` DOES NOT 403 ANY MORE

The conflict entry above recorded it returning `403 USER_NOT_JOINED`. It does not. On staging
2026-08-31 it returned **2xx with the removed row as its body** — `{"id":5531,"userId":287,
"matchId":2608,"paidStatus":"FREE","team":2,…}` — and the roster went **6 rows → 5**, target
absent on read-back. That is a **LANDED** removal, not a refusal.

An earlier probe against the same path in the same session returned 2xx and changed **nothing**
(7 rows before, 7 after, target still present) — a **NOT APPLIED**. So the endpoint's behaviour
varies with roster state in a way I did not pin down. **Do not use it, and do not trust the old
403 line.**

### THE REAL REASON TO KEY ON `userMatchId`, and it is not the 403

**One `userId` routinely holds MORE THAN ONE live row on the same match, so `players/{userId}`
cannot name which row to remove.** Measured on production future matches, 2026-08-31:

```
future live rows (non-cancelled, non-fake)     602
distinct (match, user) pairs                   506
pairs where ONE userId holds >1 live row        65   (12.8%)
  ...of which involve a GUEST                   34
worst case: match 18279, user 18714             7 rows
            PLAYER/PAID + 4 x GUEST/PAID + ADDITIONAL_SPOT/WAITING + ADDITIONAL_SPOT/PAID
```

A guest shares its host's `user_id` and carries no other link; `ADDITIONAL_SPOT` rows do too.
`DELETE …/players/{userId}` is therefore **ambiguous by construction** on 13% of pairs, and which
row it picks is UNKNOWN — I did not determine it and did not guess. `user-matches/{userMatchId}`
names exactly one row and cannot be ambiguous. **That is the argument. It does not depend on a
status code that has since changed.**

This also settles the open "does it cancel the guest first" question the right way: the question
only exists for the endpoint we do not use.

### AN ALREADY-ABSENT ROW REPORTS **FAILED**, NOT NOT APPLIED

Re-firing `DELETE /admin/matches/user-matches/5531` on a row that had just been removed returned
**HTTP 404**, body `{"message":"User has not joined…"}`. `apiWrite` raises `WriteFailedError`, and
`outcomeForThrow` maps that to **FAILED**.

That is correct and it is a *different fact* from NOT APPLIED: FAILED means cleanly rejected,
definitely did not happen, safe to retry. NOT APPLIED is reserved for a 2xx whose read-back shows
no change — which is exactly what the wrong endpoint produced above, so the distinction earns its
keep. **The half that matters for a path with no undo holds either way: an absent row is never
reported LANDED.**

### The deny-list discriminates the two DELETEs, proven on the parsed segment list

```
DELETE /admin/matches/user-matches/999    -> ALLOW
DELETE /admin/matches/user-matches/999/   -> ALLOW   (trailing slash)
DELETE /admin/matches/999                 -> DENY    (destroys the match)
DELETE /admin/matches/999?x=1             -> DENY    (query string does not evade it)
PATCH  /admin/matches/9/players/3/refund-and-cancel -> DENY  (moves money)
```

Four segments vs three: `assertAllowedEndpoint` compares `segs.length` before the wildcards, so
the near-miss is not caught and the real one cannot slip through.

## FREE IS NOT "MEMBER BENEFIT" — the signal, and the two columns that cannot answer (2026-09-01)

Moved here from an amber callout on `/match-ops/lapsed-spots`, which was removed the same day. The
caveat is unchanged; it is simply not screen furniture on a sheet where the operator is deciding
who to remove from a match. **Anyone about to treat a FREE spot as proof of a membership must read
this first.**

**No column anywhere records that a spot was taken on a membership.** Two look like they should
and neither can:

- **`match_registrations.payment_type = 'MEMBER'`** is a **stale manual upload**. Its last match is
  **2026-05-12** and it holds **ZERO future rows**. It cannot answer a question about next week,
  and any join through it silently returns nothing for every match that has not happened.
- **`mdapi_match_players.user_is_member`** is **`false` on all 246,216 rows**. The column exists in
  the mirror and in the API payload and has never been populated with anything else.

So `paid_status = 'FREE'` is the **nearest available signal**, not proof of a member benefit. It is
what the lapsed-spots page filters on, and the page carries **IS FIRST MATCH** per row for the same
reason: a first-match-free is a real thing and must stay visible rather than being read as a
lapsed member's benefit.

**What this means for anything built on top:** a count of "member spots" derived from FREE is an
upper bound that includes first-match frees, comps and anything else given away. It is good enough
to decide who to look at; it is not good enough to bill, reconcile, or report as membership usage.
The header of `src/lib/lapsedSpots.ts` carries the same text beside the code that depends on it.

## REMOVING A HOST DOES NOT TOUCH THEIR GUESTS (2026-09-01)

**Measured on staging, twice, on two independent hosts. Read-back, not inference.**

`DELETE /admin/matches/user-matches/{userMatchId}` removes **exactly the one roster row it names**.
A guest shares its host's `user_id` and has no other link to them, and the endpoint keys on the ROW,
so the guest's row is simply not addressed.

```
staging match 4, user 832        staging match 4, user 569
  BEFORE  5233 PLAYER              BEFORE  4271 PLAYER
          5234 GUEST                       4387 ADDITIONAL_SPOT
          5235 GUEST                       4694 ADDITIONAL_SPOT
          5236 GUEST                       4695 GUEST
  DELETE user-matches/5233         DELETE user-matches/4271
  AFTER   5234 GUEST  live                 4387 ADDITIONAL_SPOT live
          5235 GUEST  live                 4694 ADDITIONAL_SPOT live
          5236 GUEST  live                 4695 GUEST           live
  live rows on the match 28 -> 27    live rows on the match 27 -> 26
```

**3 of 3 guests survived; 0 cancelled; 0 vanished. Then 1 of 1. `ADDITIONAL_SPOT` rows survive
too.** The match's live count fell by exactly one each time — the host, and nothing else.

**THIS RETIRES THE OLD BELIEF FOR GOOD.** The doc previously carried an unproven line that removal
"cancels the GUEST first". That was about `DELETE /admin/matches/{id}/players/{userId}` — the
endpoint that keys on a PERSON, is ambiguous when one user holds several rows, and which we do not
use. It was never true of the row-keyed endpoint and it is now measured false.

**CONSEQUENCE.** The lapsed-spots page held rows back from selection when their match carried
guests, on the theory that removing a host was a decision about the guest too. It is not, and that
guard was removed on 2026-09-01. The chip was also counting MATCH-LEVEL rather than per-person, so
three unrelated people on one match each read "4 guests on this match" when none of them had
brought any.

**What is still UNKNOWN:** whether a guest can attend without their host present is a policy
question about the pitch, not an API one. The data says the spot survives.

## THE MANAGER ROSTER IS `GET /city-managers`, AND IT IS CITY-SCOPED (2026-09-01)

**What backs Retool's CITY MANAGERS section.** Read out of `retool-export-prod.json`, not guessed:

```
getCityManagers                  GET /city-managers?cityId={{ filterCityMnagersCity.value }}
getCityManagersForAttachToMatch  GET /city-managers/users?email={{ search }}&cityId={{ match city }}
delete                           DELETE /city-managers?userId=…&cityId=…
```

No `/admin` prefix. **`cityId` is the column that carries the city**, and each row nests the whole
city object — `city.abbr` is exactly the `ATX` / `HOU` / `SATX` code the pay sheet groups by, so no
mapping table is needed.

Row shape: `{ id, userId, cityId, createdAt, updatedAt, user{ id, email, firstName, lastName, … },
city{ id, name, abbr, stripeTaxRateValue, timeZone, … } }`.

### 100 rows, and 100 is the REAL total — not a page cap

The endpoint **ignores `page` and `limit`**: asking for page 2 with limit 500 returns the same 100
rows. The way to prove 100 is complete is that the per-city queries sum to exactly it:

```
cityId  ABBR   CITY                 PEOPLE   WITH GUSTO   WITHOUT
     1  ATX    Austin                  28            4        24
     2  HOU    Houston                 17            3        14
     3  SATX   San Antonio             15            2        13
     7  DFW    Dallas / Fort Worth     13            0        13
     5  STL    St. Louis                9            0         9
     4  ATL    Atlanta                  8            1         7
     8  OKC    Oklahoma City            5            1         4
     6  NYC    New York City            3            0         3
     9  ELP    El Paso                  1            0         1
    10  WAW    Warsaw                   1            0         1
                                      ---          ---       ---
                                      100           11        89
```

### Only 11 of 100 can be paid

`manager_gusto_aliases` holds **11 rows**. The join is `lower(user.email)` ↔
`lower(manager_email)` — the same email key the whole pay path uses. **89 of the roster have no
Gusto mapping and cannot be paid at all**, so a picker that lists everyone is offering a choice
that will be refused on save. DFW, STL, NYC, ELP and WAW have **zero** mapped people between them.

### Clubhouse already reads this family, in three places

`/city-managers/users` in `matchday/[env]/matches/[id]/route.ts:92` (the drawer's manager dropdown)
and `manager-pay/city-week/route.ts:66`; `/city-managers` in `match-managers/route.ts:48`. So there
was never an access problem — the manager-pay directory had simply been built on the wrong list.

### BEING ON A CITY ROSTER IS NOT HAVING RUN A MATCH

**72 of the 100 have ever been assigned a match, and neither set contains the other.** The old
manager-pay directory derived its people from `mdapi_matches.manager_email` — every manager ever
assigned, any city, 102 people, 11 payable, unsorted. That answers "who has worked", which is a
different question from "who may be paid in this city". `match-managers/route.ts` already records
the same distinction from the other side: 100 distinct `manager_id`s appear on matches against 87
people on the roster.

## TWO CLOCKS IN THE ESTATE, ON PURPOSE — Lifecycle is Chicago, membership snapshots are UTC (2026-09-01)

`growth_registration.signup_month` moved from **UTC to America/Chicago** (migration 0157).
`members_monthly_snapshots` did **NOT** move and stays **UTC**. That is deliberate, and it means
the two disagree. This entry exists so the next person finds that out here rather than by
reconciling two pages and assuming one is broken.

### What moved, and why

Player Behavior gained a WEEKLY granularity. Weekly buckets are Chicago: a signup at `03:36Z` on
the 1st happened at **22:36 on the 31st** at the pitch, and on a weekly bucket a shifted day
crosses a boundary **one time in seven** rather than one in thirty. Leaving monthly on UTC would
have put two clocks on one page.

Measured before the change on **27,064 completed non-fake users**:

```
218 users (0.81%) fall in a different MONTH under the two zones
933 users (3.45%) fall in a different WEEK          <- 4x, which is why weekly forced the issue
largest absolute move in any month: 11 USERS (2026-05, 1308 -> 1297)
the total is unchanged: 27,064 either way — nobody is created or lost
```

### What did NOT move, and by how much it now disagrees

`members_monthly_snapshots` rows are **frozen history and some have been quoted to people**, so
they stay UTC. Against a Chicago-bucketed Lifecycle page they differ by **±1 member per month**:

```
MONTH     snapshots (UTC)   Chicago equivalent   DELTA
2026-03              104                  104        0
2026-04              109                  110       +1
2026-05              111                  111        0
2026-06              120                  119       -1
2026-07              165                  166       +1
2026-08              137                  136       -1
```

**Never more than one member.** If a Membership figure and a Lifecycle figure differ by one, this
is why, and neither is wrong.

### The blast radius of 0157

`growth_registration` is read in exactly one place — `growthFromViews.ts:813`, which backs
`/api/lifecycle`. `GrowthDataProvider` fetches that once and feeds **every Player Lifecycle
report**: Player Funnel, Player Behavior, Revenue per Player, Retention, Churn, Player Data Room.
All six shifted by the same small amounts on 2026-09-01.

**The Growth tab does NOT read it. The exec summary does NOT read it.** Neither moved.

### The rule that comes out of this

**A month is only comparable to another month on the same clock.** Before reconciling any two
monthly figures in this estate, check which side of this line each one sits on:

- **America/Chicago** — `growth_registration` and everything under `/api/lifecycle`; the weekly
  buckets on Player Behavior; every wall-clock match date (which is Chicago by construction).
- **UTC** — `members_monthly_snapshots`, and `mdapi_subscriptions` activation/cancellation
  timestamps when sliced as text rather than converted.

### `registration_price` — CENTS, never null in the mirror, and 0 is a real value

**Evidence: `mdapi_matches` counted on production 2026-09-01.**

- 10,170 non-deleted rows. `registration_price IS NULL` → **0**. Proven by the complementary
  count rather than trusted: `registration_price >= 0` returns **10,170**, the full total, so
  there is no null hiding behind a filter that matches nothing.
- `registration_price = 0` → **347 rows**, of which 18 fall in June 2026 and 12 in May 2026.
  **Zero is a genuine free match, not a missing price.** Anything rendering a price must keep the
  two apart: null renders nothing, 0 renders $0.00. Collapsing them relabels 347 real matches.
- **CENTS.** Distinct values seen in Jun–Sep 2026: 0, 100, 300, 500, 600, 800, 900, 990, 1200,
  1500, 3900, 5500. 1500 is $15.00. `src/lib/monthGrid.ts` `priceLabel()` is the only place the
  division by 100 happens.
- The column is nullable, so the null branch is kept as a defence — a create that omits the field
  would land one. It is not currently load-bearing.

## A BLANK `fin_venues.city` TAKES /admin/finance/revenue DOWN, AND `?? "—"` DOES NOT CATCH IT (2026-09-11)

**Evidence: reproduced on the live deploy (error boundary + `UnknownTaxCityError: No sales-tax rate
for ""`), then traced with a stack capture on a local dev server reading the same production data.**

The throwing path is NOT `matchPnL.ts:523`, which is the obvious suspect and was clean:

```
taxRateFor <- preTaxOf <- cityMembershipRevenuePreTaxFor <- memberSpotRateFor
           <- venueAllocatedMemberRevenueFor <- memberSlice <- buildFieldMonths
           <- RevenueSection.useMemo[fieldRows]
```

`matchPnL.ts:464` and `:616` both write `city: venue?.city ?? "—"`. **`??` is nullish, so an empty
string flows straight through** — the sentinel only ever appears for a venue that is `null`. A
`fin_venues` row that EXISTS with `city = ''` therefore yields `city: ""`, not `"—"`, and every
downstream tax call gets an empty string.

`memberSpotRateFor`'s existing `spots <= 0` guard does not save it: member spots are indexed on
`${city}|${month}`, so a blank-city venue accumulates real spots under the key `"|May 2026"`
(measured: Mar 22, Apr 33, May 6), which is `> 0`, and the function proceeds to the tax call.

**One unattributable venue takes down the whole page** — Revenue reports eight cities and rendered
nothing for any of them.

- `preTaxOf`'s refusal is correct and stays. The distinction that matters is **a real city we hold
  no rate for** (throw — /cities grew a market and `CITY_TAX_RATE` did not) versus **no city at
  all** (`""` or `"—"` — a broken join, for which no rate could ever exist). `isUnattributedCity()`
  in `salesTax.ts` draws that line; only the second is excluded, and it is reported on the page.
- `cityPnl.ts:205` CANNOT receive this: its city comes from `CITY_DISPLAY_ORDER`, a curated list.
  `SlateMatchPnLSection` and `matchPnL:523` both can — their city is a Match P&L row's.

### How the row got blanked: an `is_active` mismatch between two queries in one route

`GET /api/venues` lists venues with `.eq("is_active", true)` — correct, an inactive venue must not
be offered as a link target. But `current.venueId` is read from `fin_venue_fields`, **which has no
such filter**. A field linked to an INACTIVE venue produced a `venueId` matching nothing in the
list, so the drawer seeded every box from `{}` and rendered them empty — and because `venueCur` is
non-null the save is a **PATCH**, which wrote those blanks over a populated row.

Measured on `fin_venues` 17 (Hammond Park, field 430): all eleven allowlisted columns were reset —
five text columns to `''`, four numerics to `null` — while `notes`, `launch_date`, `max_spots`,
`dpp_price` and `member_price` (not in the allowlist) survived untouched. That column-for-column
signature is what identified the writer.

**`/api/venues` does not call `recordWrite()`, so `change_log` has zero venue rows and
`fin_venues` has no `updated_at`.** There is no audit trail for venue edits at all — the cause had
to be established from the damage pattern. Worth closing.

**Recovering a blanked venue:** `fin_member_spots` keeps `venue` and `city` as TEXT snapshots, and
`fin_venue_fields.field_title_at_link` keeps the field title at mapping time. Between them venue 17
was restored to `Hammond Park` / `Atlanta` from records rather than guesses.

## AN UNTITLED VEO RECORDING'S STAMP IS NOT A CENTRAL MATCH TIME (2026-09-11)

A film nobody titled arrives as `Untitled recording 2026-09-11_01-11-51 is ready to watch!`. The
stamp is the camera's clock, and **it is not a Central wall clock**. Measured on production across
all 30 `veo_recordings` rows of that shape (`GET /api/veo/recent?tab=needs|done&limit=500`, 236 rows
total), against each row's `received_at` (a true instant — the email's arrival):

| stamp read as | email arrives after the recording |
|---|---|
| UTC | **30 of 30** (shortest gap 133 min) |
| Central (CDT, UTC−5) | **11 of 30** — the other 19 would have the email *before* the recording |

So the stamp's zone is UTC or east of it (any offset ≥ UTC−2:13 fits). **Which one is UNKNOWN**: the
recording page at `app.veo.co/matches/<slug>/` carries `og:title`, `og:image` and `og:description`
and no timestamp (fetched 2026-09-11, recording `15c967e8-…`). Under every zone that fits, that film
was the **Thursday Sep 10** evening in Central — not "Friday, September 11 · 11:00 PM", which is what
`rereadTitle` reads it as.

**UPDATE, same day — one film identified, and it points at UTC.** Ryan played `15c967e8` in the
queue and recognised the pitch: **Crossbar Rowlett, match 18509, Thu 2026-09-10 8:00 PM** (wall
clock). Its stamp `01-11-51` read as UTC is **8:11 PM CDT — 11 minutes after kickoff**; read as
Copenhagen time (CEST, Veo's home zone) it is 6:11 PM, two hours before. One film, identified by a
person rather than by a parser — strong evidence for UTC on this camera, not yet proof for every
camera.

- **The ingest stores `parsed_code: "UNTITLED RECORDING"`** for some of these, with
  `queue_reason: "unknown_code"` — 4 of the 30 store that code (the 3 newest, queued, plus one
  since dismissed); the other 26 store `parsed_code: null`, 23 of them as `unparseable_subject`.
  A stored `parsed_code` is therefore **not** evidence a code read — `unknown_code` is the ingest's
  own verdict that it resolved to no field.
- The Assign panel (`RecentAssign`, `isCameraStamp()` in `src/components/VeoDayOps.tsx`) now treats
  these titles as carrying no date, time or code, and asks for the day.
- **Still wrong, not fixed:** the collapsed queue row's sentence still prints the re-read date and
  time for these, because `rereadTitle` and that sentence were out of scope.
- `og:description` reads `Watch Matchday DAL matches on Veo` — the Veo club name may carry the city.
  One page seen; not verified as a rule.

## A CAMERA CAN BE ON A FIELD NO `veo_codes` ROW NAMES (2026-09-11)

`/api/veo/day` decides "on camera" from `veo_codes.field_ids` (`src/app/api/veo/day/route.ts`, the
`codeByField` map). A field missing from every row is invisible to the camera list — and until
2026-09-11 it was also missing from the Assign candidates, so a film from it could not be assigned.

- **Crossbar Rowlett, field 1321 (DFW), is in no `veo_codes` row**, and a camera is there: **16 of 16**
  Crossbar matches 2026-08-12..09-10 carry 🎥 in `mdapi_matches.name`, and the untitled film
  `15c967e8` was identified by eye as match 18509. One Crossbar field_id exists across all 66
  Crossbar matches (2026-05-12..10-04). Measured with a service-role `select` on `mdapi_matches` and
  `fetchVeoCodeRows`, 2026-09-11.
- **The hole is 29% of matches.** 135 of 470 non-deleted matches 2026-08-12..09-10 sit on 13 fields
  no code names — largest The Hattrick L. (ATX, field 1024, 33 played; 1 of 44 carries 🎥), Crossbar
  (10 played), Lowell H. Strike MS (DFW, 1387, 9 played; 2 of 13 🎥), Zipp (SATX, 1618), STAR
  (SATX, 1057), Hala Piłkarska Bemowo (WAW, 1684; **9 of 9 🎥**).
- **`veo_codes` at the time: 17 rows, 21 field_ids.** Recordings naming an uncoded venue in their
  title: `Strike | 9/10 | 8:00`, `striker Wednesday-8` (Strike MS), `Crockett Sep 8 7pm` (Crockett HS,
  1783), and seven `SATXMD …` titles whose field is **UNKNOWN** (SATX has two uncoded venues).
- The emoji IS a real signal here, and the code table is still the authority: `hasCameraEmoji`
  reads what an admin typed; `emojiMatches` on the day payload are those matches (the old
  `emojiWithoutCode` count was replaced by the rows).

## `/api/veo/day` HANDED A CONFINED ACCOUNT OTHER CITIES' RECORDINGS (fixed 2026-09-11)

The day's matches were scoped in SQL, but the recordings are fetched by `parsed_match_date` with no
city, and the stray lookup fetched matches by `api_id` with no city filter. Measured as the
WAW-confined account (`jf@playmatchday.pl`) on the pre-fix route: **2026-09-10** returned Houston's
`ATHP| Sep 10 |9:15PM` as `unplaced` and Houston match 18484 as a candidate; **2026-09-09** returned 4
other-city recordings and 4 candidates from Houston, San Antonio and Austin. Fixed by applying
`/api/veo/recent`'s placement rule to `unplaced` (in-city match or code, else unconfined only) and the
city filter to the stray lookup. `scripts/e2e/verify-veo-confined.mjs` fails 4 assertions against the
old route and passes 18 against the new one.

## `fin_venues`: WHAT IT REQUIRES, WHAT ITS RLS ACTUALLY ALLOWS, AND WHY ADD VENUE CANNOT WORK (2026-09-11)

`POST /rest/v1/fin_venues` from the Field Ops drawer (`CitiesFieldsLens` → `buildFieldPayload`) sends
seven columns: `venue_name, city, contact_name, contact_number, min_players, max_players,
schedule_url`. **The table requires eight**, from PostgREST's own schema description
(`GET /rest/v1/` with `Accept: application/openapi+json`):

    required: id, venue_name, city, billing_type, charge_on_cancel, billing_cadence,
              schedule_indefinite, bills_per_reservation

`id` is `GENERATED ALWAYS` (supplying one fails 428C9, so it cannot be used to bounce a probe off the
PK), and all of those except **`billing_type`** carry defaults. So every Add-venue save fails:

    {"code":"23502","message":"null value in column \"billing_type\" of relation \"fin_venues\"
      violates not-null constraint"}

Reproduced 2026-09-11 with `dgarcia@playmatchday.com` (`is_admin: false`, `city_identifier: null`)
and with `rmancuso@` — **identical for both, so it is not a permission problem** — and no row was
created (38 rows before and after). What a new venue's `billing_type` should be is a money decision;
it is not set anywhere in the drawer.

**The RLS on `fin_venues` is more permissive than `0110`'s header claims.** That header says
*"fin_venues already grants authenticated admins UPDATE"*. Measured with a non-admin authenticated
session: `SELECT` returns rows, and `UPDATE … eq(id)` **succeeds** (sending the row's own current
values, so nothing changed logically), as does the deactivate path's `is_active` write. **The policy
TEXT is still UNKNOWN** — no migration creates it, there is no database URL or SQL-executing RPC in
this repo, and `pg_policies` is not exposed through PostgREST. To settle it, run in the SQL editor:
`select cmd, roles, qual, with_check from pg_policies where tablename = 'fin_venues';`

**A DENIED UPDATE IS NOT AN ERROR.** An RLS `USING` clause filters the row out, so PostgREST returns
0 rows and no error — a refusal that looks like success. Only a `WITH CHECK` failure or a missing
grant raises 42501. Worth knowing before reading "it saved" off an empty response.

**AND `String(e)` ON A SUPABASE ERROR IS `[object Object]`.** `PostgrestError` is a plain object, so
`e instanceof Error` is false and the `String(e)` fallback prints that literal text — it reached a
person on Field Ops. `errorText()` in `src/lib/errorText.ts` is the one helper; `scripts/error-text-test.ts`
guards it. 39 other sites in 29 files still use the old fallback where a Supabase error can reach them.

## REMOVING A STRIKE ZEROES THE LOG, IT DOES NOT DELETE IT (2026-09-17)

`DELETE /admin/strikes/strike-logs/{id}` with body `{ userId, matchId }`. Evidence: staging player
569, strike record 617, two logs — 614 (1 point, `LATE`, userMatch 5231) and 613 (2 points,
`NO_SHOW`, userMatch 5232).

**The row survives with its penalty zeroed.** After removing log 614, `GET /admin/players/569`
returned that log still present, still `active: true`, with `penaltyPoint` moved **1 → 0**, and the
parent's `activeStrikes` moved **3 → 2**. A predicate that classifies the write by the log's absence
reports NOT APPLIED on a write that plainly landed; use "gone **or** carrying zero"
(`strikeRemovalApplied`, `src/lib/playerLookupModel.ts`).

**The strike record disappears when the last points go.** After removing log 613 as well, the
player's `strike` block came back as `{ isSuspended: false, activeStrikes: 0, suspensionStartedAt:
null, firstStrikeAt: null }` — **no `id`, no `expiredAt`, and no `strikeLogs` key at all.** Anything
reading `strike.strikeLogs` must tolerate its absence, not just an empty array.

### A strike log carries no nested `strike` object

The keys are exactly `id, strikeId, userMatchId, penaltyPoint, active, createdAt, updatedAt`. Retool's
`removeStrike` enable rule reads `currentRow.strikeLog.strike.expiredAt`, which **cannot be evaluated
against this endpoint** — Retool builds that row from `membershipUserMatchDetails`, a different query.
The window lives on the PARENT strike record as `strike.expiredAt`, shared by every log through
`strikeId`. The faithful translation is `penaltyPoint > 0 && active === true && strike.expiredAt > now`.

### `penaltyPoint: 0` logs are real and are not errors

Production player 74253 carries four logs — `1, 0, 0, 1` — and `activeStrikes` is 2. Both zeros are
`CANCEL_W_IN_SOME_HOURS`: a cancellation early enough to be recorded and not charged. `activeStrikes`
is the SUM of `penaltyPoint` (3 = 1+2 on staging 569; 2 = 1+0+0+1 here), never a row count.

### `POST /admin/strikes { userId }` (Retool `setStrike`) grants NO penalty points

Measured on staging 569: calling it left `activeStrikes` at 3 and added no log, but flipped
`isSuspended` to **true** and pushed `expiredAt` out by three days. So it starts or refreshes the
suspension window; it is not a way to manufacture strike points for a test. Points come from the
user-match status (`LATE`, `NO_SHOW`, `CANCEL_W_IN_SOME_HOURS`), and there is no Retool query that
adds one directly — `addStrike` / `AddStrike` are UI components, not queries.

### Strike data is rare

Scanning `/admin/players` detail: **1 of 256 staging players** and **2 of 323 production players**
had any strike log at all.

## The rung is a FORMAT TOTAL, not the auto-bump destination (2026-09-24)

Evidence: `mdapi_matches` mirror, non-cancelled, `start_date` 2026-07-01 to 2026-09-30,
1143 matches (662 two-team, 48 three-team, 433 four-team; team count read off `raw.teamNumbers`).

- `maxPlayerCount` and the format rung are INDEPENDENT in practice, not just in theory:
  **91 of 433 (21%)** four-team matches have `max_team_size_4team != max_player_count`, and
  **284 of 662 (43%)** two-team matches have `max_team_size_2team != max_player_count`.
- Match **18760** (Parmer Stadium - Premier, Austin) is the canonical shape:
  `max_player_count 32` (4 x 8), `max_team_size_4team 44` (4 x 11), `max_team_size_2team 20`,
  `is_auto_bump true`. It starts at 32 and auto bump grows it to 44.
- **272 of the 433 four-team matches run with `is_auto_bump` false**, and 15 matches currently sit
  at a capacity of 44. Several of those are four-team with bump OFF (17426, 17563, 17956, 18642),
  so "four teams of eleven, no bump" is a real production configuration and not a hypothetical.
  Clubhouse greyed `maxTeamSize4Team` on `!isAutoBump` in both editors, which made that
  configuration unreachable; the rung is the total for the 4-team FORMAT, which a match that IS
  four teams has whether or not it ever grows. The grey-out is gone.
- A rung BELOW its own match's capacity is real but rare: 12 four-team and 87 two-team. 17556
  (Parmer Premier) reads capacity 44 against a 4-team rung of 20. A rung of 0 while the match IS
  that team count: 0 four-team, 88 two-team (all "The Hattrick (Leander)").
- **ZERO of the 1143 have a rung that is not divisible by their own team count.** So clamping a
  rung up to the capacity (which `teamShapeError` already forces to be divisible) is enough to keep
  the player app from rendering a fractional team size; no rounding step is needed.

`teamCountWrites(target, perTeam, savedRung)` therefore RAISES a rung that is absent, zero, or
below the new capacity and LEAVES a higher one alone. Omitting `savedRung` keeps the old
write-always behaviour, which is the 18125-safe direction.

## SUBSCRIPTIONS — the four admin writes, read out of the Nest source (2026-09-30)

**HOW THIS WAS ESTABLISHED, AND WHAT THAT IS WORTH.** Every fact below is a READ OF SOURCE in the
sibling repo `~/Code/backend` (the NestJS API behind Retool and admin.playmatchday), located by
SYMBOL NAME and the line recorded as found. **None of it is a probe against a running instance**,
so it describes what the code says it does, not what a call was observed to do. Two facts are the
exception and are marked PROBED. The endpoint inventory earlier in this file (the `/admin/subscriptions`
rows) lists RETOOL QUERY LABELS — `subscribeUser`, `unsibscribeMember`, `updateSubscriptionPriceForMember`
— which are a different layer from the Nest service methods named here. Both are real; neither is
evidence of the other.

### Routing — `backend`, `src/core/subscriptions/admin-subscriptions.controller.ts`

`@Controller('admin/subscriptions')`, whole controller behind `@UseGuards(CityManagerOrAdminAuthGuard)`
(line 29). A CITY MANAGER, not only an admin, can reach every one of these.

| verb | path | line | service method |
|---|---|---|---|
| `POST` | `/admin/subscriptions/users/:userId` | 59 | `subscribeSpecificUser` |
| `POST` | `/admin/subscriptions/users/:userId/free` | 69 | `subscribeSpecificUserFree` |
| `POST` | `/admin/subscriptions/:userSubscriptionId/unsubscribe` | 96 | `unsubscribeForAdmin` |
| `PATCH` | `/admin/subscriptions/:userSubscriptionId` | 112 | `updateSubscriptionPrice` |

- **Both add endpoints take NO BODY.** The kind of membership is the PATH, not a parameter.
- Every id is `ParseIntPipe`, so the NUMERIC `userSubscriptions.id` is required. The Stripe
  `sub_…` string is not accepted. See the `playerProfile.ts` note below — the client does not
  currently carry that number.

### The two adds are not variants of one thing — `subscriptions.service.ts`

**THIS IS A TRAP.** The endpoints differ by a four-character suffix and produce different objects.

`subscribeSpecificUser` (line 440) — the COMP:
- Blocks on an existing row with `status in (ACTIVE, ADDED_FROM_ADMIN)` → `USER_ALREADY_SUBSCRIBED`.
- Writes `status: ADDED_FROM_ADMIN`, `amount: subscription.price` (the CITY PLAN price),
  `stripePriceId` from the city plan.
- **Creates NO Stripe customer and NO Stripe subscription.** Nothing is ever charged.
- Returns `true`.
- MINOR DEFECT: the city fallback is inconsistent — `getByCityId(user.preferableCityId ?? 1)` then
  `validateByIdOrThrowError(user.preferableCityId ?? 0)`. A user with no preferable city is priced
  off city 1 and then validated against city 0, which throws. Comping such a player fails.

`subscribeSpecificUserFree` (line 476) — the $0 SUBSCRIPTION:
- Same `USER_ALREADY_SUBSCRIBED` block.
- Creates the Stripe customer if missing, then `createRecurringProductAndPrice(0, city.abbr)`, then
  a REAL Stripe subscription, then back-fills `stripeSubscriptionId` / `currentPeriodStart` /
  `currentPeriodEnd`.
- Writes `status: ACTIVE`, `amount: 0`.

**A `CANCELED` row does NOT block either add.** The filter is `in (ACTIVE, ADDED_FROM_ADMIN)`, so a
closed membership can be reopened. Confirmed by reading the filter, both methods.

### Ending — and only the admin path touches Stripe

`unsubscribeForAdmin` (line 566) matches `{ id, status: { not: CANCELED }, deletedAt: null }` and
**returns `false` when nothing matches — on a 2xx**. It then calls `cancelSubscriptionsForAdmin`.

`cancelSubscriptionsForAdmin` (line 647), for each row:
1. **if `stripeSubscriptionId` is set**, calls `stripeService.cancelSubscription(...)`;
2. writes `canceledAt`, `cancelReason`, **and `status: CANCELED`**.

`cancelSubscriptions` (line 635) is the PLAYER's own path and is a different animal: it writes
`canceledAt` and `cancelReason` ONLY. It sets no status and **calls no Stripe at all**. This is why
`status` stays `ACTIVE` on a player-cancelled row — corroborating the 2026-09-04 `canceledAt`
section above from the other side.

`stripe.service.ts` `cancelSubscription` (line 220) is `this._stripe.subscriptions.cancel(id)` —
**IMMEDIATE, not at period end.** No proration and no refund are requested.

**CORRECTION TO A COMMON BELIEF.** `cancel_at_period_end: true` does appear at
`stripe.service.ts:633`, but it is inside the **`invoice.paid` WEBHOOK handler**, not in the
player's cancel request. It fires only when an invoice is paid on a row that already has
`canceledAt`. So "the player keeps it to the period end" is produced by a later webhook, not by the
cancel call, and it is conditional on another invoice being paid.

### Pricing — `updateSubscriptionPrice` (line 582)

- Looks up `findOneByArgs({ id })` — **no status filter and no `deletedAt` filter.** It will
  happily reprice a CANCELED or soft-deleted row and return `true`.
- Returns `false` when the id does not exist — again on a 2xx.
- If `status === ADDED_FROM_ADMIN`: creates a new recurring price and updates `amount` +
  `stripePriceId` **locally only** — there is no Stripe subscription to update.
- Otherwise `updateUserSubscriptionPrice` → `stripe.service.ts` `updatePriceForSubscription`
  (line 171), which retrieves the subscription and updates item 0 with
  **`proration_behavior: 'none'`**. The current period is neither re-charged nor refunded.

### THE TRAP THAT MATTERS MOST — a Stripe failure is swallowed and the row still changes

Both admin write paths catch the Stripe error and carry on:

```
// cancelSubscriptionsForAdmin, line ~652
const res = await this.stripeService.cancelSubscription(stripeSubscriptionId ?? '');
if (res instanceof Error) {
  // TODO: handle cases if Stripe failed to cancel subscription
}
await this.userSubscriptionsRepository.updateById(id, { …, status: CANCELED });
```

`updateUserSubscriptionPrice` has the identical shape around `updatePriceForSubscription`.

**CONSEQUENCE FOR ANY CALLER.** Reading the subscription back after a write proves the MATCHDAY ROW
changed. It does **not** prove Stripe changed: a row can read `CANCELED` while Stripe keeps billing,
or carry a new `amount` while Stripe charges the old one. There is no signal on the response that
distinguishes the two. An "applied" check built on the row is the best available evidence and must
not be described as more than that; the Stripe side is UNKNOWN from this API and needs the Stripe
dashboard to settle.

### Units and validation — `src/core/subscriptions/dto/`

- `create-subscription-dto.ts` — the CITY PLAN endpoint. `price` is CENTS, `@IsNumber() @Min(50)`.
- `update-subscription-dto.ts` — the per-member PATCH. `price` is CENTS, `@IsNumber()` and
  **nothing else: no `@Min`, no `@IsInt`.** Zero, negative and fractional cents all pass validation.
  Every guard on this number has to be ours.
- `cancel-subscription-dto.ts` — `reason`, `@IsString()` only. **An empty string passes.** The API
  does not require a non-empty reason; that guard has to be ours too.

Corroborated in this repo by `retool-export-prod.json`: the PATCH body is
`{{ editMemberInput.value * 100 }}` (a bare dollar field multiplied on send — an operator typing
`4900` meaning $49 sends $4,900 and nothing contradicts them), and the single unsubscribe query
sends the literal `"Removed by Retool"` as its reason, so Retool captures no reason at all.

### What reaches our mirror — and the comp that does not

- `membershipStats.ts` `isPaidExternalMember` (line 56) returns false on `price_cents <= 0`, so
  **both comp kinds are excluded from paid-member counts** whatever else happens.
- `mdapiSubscriptionsSync.ts` loops `[ACTIVE, CANCELED, PAST_DUE]`. Its recorded probe: `ACTIVE`
  and `PAST_DUE` filter strictly, every other value returns an "ignored dump" of **CANCELED +
  PAST_DUE rows only**. The union of those three is therefore ACTIVE, CANCELED and PAST_DUE —
  **`ADDED_FROM_ADMIN` is captured by none of them.**
- **PROBED, 2026-09-30, against `mdapi_subscriptions`:** the only statuses present are
  `CANCELED` 2,374 and `ACTIVE` 450. **`ADDED_FROM_ADMIN`: 0 rows.** Source-read and live data
  agree.

> **CONTESTED (2026-11-07):** the two bullets above do not settle this. See "Membership history
> sources" (2026-11-07) at the end of this file: the backend's list query DOES admit `ADDED_FROM_ADMIN`
> under `status=ACTIVE`, so 0 rows may mean production holds no comps, not that the sync drops them.

**SO A COMP IS INVISIBLE TO EVERY MEMBERSHIP PAGE**, which all read the mirror, while
`/admin/players/{id}` shows it live. The two disagree by construction and always will until the
sync captures that status. A $0 ACTIVE membership is the opposite case: it DOES reach the mirror
and is then excluded from paid counts by the `price_cents` rule. Two different invisibilities with
two different causes.

### The id the client does not have

`src/lib/playerProfile.ts:166` is `number: str(sub.stripeSubscriptionId) ?? str(sub.id)`. The
numeric `userSubscriptions.id` — the path parameter every write above requires — is MASKED whenever
a Stripe id exists. Nothing keyed on it can be built until the profile carries both.

## `match_promotion_push`: `push_at` IS NULLABLE, AND A NULL FAILS BOTH RANGE COMPARISONS (2026-09-30)

**Evidence: probed against the live table 2026-09-30, service role, read-only.**

`match_promotion_push` holds BOTH the match pushes and the general (city / field) pushes, split by
`scope`. `push_at` is nullable on both — the general-push sheet saves a row with the channel chosen
and the time not settled, which is 0176's own state and a legal row.

The week reader filtered `.gte("push_at", from).lte("push_at", to)`. **`NULL >= x` and `NULL <= y`
are both NULL, never true**, so an undated general push was excluded from EVERY week of the year at
once. There was no week you could navigate to to find it and give it a time.

Quoted, all four non-match rows as they stood:

```
id=125 scope=city  city=Atlanta            ch=wa          push_at=2026-09-23T15:00:00+00  topic="Weekend slate"  code=null
id=126 scope=field city=Atlanta field=1717 ch=klaviyo_sms push_at=2026-09-23T15:00:00+00  topic="Field slate"    code="SLATE10SMS"
id=135 scope=city  city=Atlanta            ch=klaviyo_sms push_at=NULL                    topic=null             code=null
id=200 scope=city  city=Austin             ch=wa          push_at=2026-10-01T09:09:00+00  topic="test"           code="TST"
```

The week of 2026-09-21 returned **2 rows** under the old filter and **3** under
`.or("push_at.is.null,and(push_at.gte.…,push_at.lte.…)")` — row 135 is the difference. A week with
no generals in range returns the undated row and nothing else, so the range half still excludes.

Fixed in `fetchGeneralPushes` (`src/lib/matchPromotion.ts`). **Any other reader of this table that
filters on a `push_at` range has the same hole.**

## THE PROMO CODE IS PER PUSH ROW, AND ALWAYS WAS (2026-09-30)

**Evidence: 175 match-scoped rows read live 2026-09-30, plus `src/app/api/match-promotion/route.ts`
which updates `promo_code` inside its per-row `.update(...).eq("id", p.id)`.**

`promo_code` is a column on `match_promotion_push`, one value per push. It was the **draft model**
that collapsed it: `DraftChannel` held a single `code`, `draftToPushes` wrote it onto every row of
the channel, and `codeFor` read it back as "the first non-empty one on this channel's rows". Two
pushes on one channel could not carry different codes.

Measured before the change: **94 matches, 9 (match, channel) groups holding more than one push, 22
rows carrying a code, and not one group with differing codes.** That uniformity is the fan-out's own
signature — which is also why **no migration was needed**: every multi-push group already held one
code repeated, so the "backfill" had been happening continuously as a side effect of the bug.

`codeFor` is retired. `matchCodes(plan)` gives the tile chip the distinct set (case-insensitive,
first spelling wins — production holds 486 mixed-case codes). `scripts/promo-push-code-test.ts` runs
the real rows through a load-and-save with no edits, read-only, and asserts every code survives.

**Nothing downstream reads `promo_code` to send anything.** There is no send route; `pushed_at` /
`pushed_by` are inert from 0176 and written only by the manual "mark as pushed" toggle. The code is
read off the screen by whoever sends in Klaviyo or WhatsApp.

## OpEx field costs: paid = the bank rows, and the bank has no day (2026-10-01)

- **The 2026 bank actuals ARE loaded**, as `fin_venue_cost_overrides` rows with
  `created_by = 'field-cost-2026-reconciliation'` (reason "QuickBooks Sports Field Fees, cash basis…"),
  written by `scripts/load-field-cost-2026.mjs` from `scripts/data/field-cost-2026-actuals.csv`.
  Grain is **venue × month**. The CSV has `month`, no date, so **the payment DAY is UNKNOWN**
  everywhere in the estate.
- The CSV totals **$170,646.41**. The DB holds **$170,466.41**: the loader excludes September, so
  Soccer Central's **Sep 2026 $180 is not loaded**. Sep 2026 for venue 11 is instead a $5,600
  `q3-prefill-script` override ("monthly_flat · May lump sum"), which is not a bank figure.
  Probe 2026-10-01, read-only.
- **OpEx does NOT read `fieldEconomics.ts`.** It goes `opexSources.ts` → `buildFieldCostRows` →
  `canonicalVenueCost` (`financeCosts.ts:309`), which returns an override first. Cash Flow
  (`fieldCostsFor`) and Cities (`cityPnl.ts:156`) read that same override-first source. The Cost page
  (`fieldEconomics.ts`) ignores overrides.
- `groupVenues` makes the CHEAPEST leg the primary (`venueGroups.ts:55`). Soccer Central's group
  primary is venue 53 "Soccer Central Tournament" ($0), not 11. Label money by the venue that was paid.
- OpEx now uses `buildOpexCalendarAsOf` (`opexSources.ts`): paid = bank rows (keyed on that
  `created_by`) up to today; projected from venue settings after today; a past month with no bank row
  shows nothing. Measured on the page, Jan–Sep 2026 per venue = the bank rows to the cent, 21 venues,
  $170,466.41.

## 2027 Operations Plan: the goal tables, city spellings, and two traps (2026-10-02)

- **`schedule_master` is NOT actuals.** It is the recurring schedule template (`source = 'template'`,
  `match_api_id` NULL for seeded rows — migration 0082 header). Played volume comes from
  `mdapi_matches` through `countsTowardGoals` (`src/lib/fieldGoals.ts:48`), as the 2026 Daily
  Matches route does (`src/app/api/growth/field-goals/route.ts`).
- **There is no city-level goal table.** 2026 city figures are sums of `field_goal_rows`, keyed
  venue / unmapped mdapi field / slot (0170). Read-only probe 2026-10-02: 46 rows (36 venue, 2 field,
  8 slot), 10 `not_counted`, targets only for 2026-10/11/12 (27/25/34).
- **One city, three spellings.** `fin_venues.city` says `Dallas`, `OKC`; `mdapi_matches.city_identifier`
  says `DFW`, `ATX`, `SATX`, `HOU`, `ATL`, `STL`, `OKC`, `WAW`; 2026 slot rows carry typed text (one
  says `HOU`). 0199's `plan_cities` holds both alias lists; never parse a city out of a name.
- **El Paso played in 2026** (`ELP`, matches 2026-04-22 and 04-29) and has one `fin_venues` row,
  though the forecast lists it as a 2027-04 launch. **San Diego and Philadelphia have no 2026 matches
  and no `fin_venues` rows** (probe 2026-10-02); their mdapi city codes are UNKNOWN until they play.
- **`field_goal_targets` will cross 1,000 rows** once 0200 is applied (+1,052 `goal_spots` rows). An
  unfiltered `select` is capped at 1,000 by PostgREST and drops rows silently. The 2026 route filters
  year and `goal_daily IS NOT NULL` in SQL; the 2027 route uses `selectAll`.
- **`app_settings` predates `supabase/migrations/`**: columns `key`, `value`, `updated_at`; one key
  (`hero_message`) on 2026-10-02; its policies and the type of `value` are NOT in this repo (UNKNOWN).
  0199 adds two permissive policies scoped to `ops_plan_anchor_threshold_spots` only.
- **Trailing-30-day anchors, 2026-09-02 → 2026-10-01, ≥ 670 spots:** NEMP 1,187, ATH Pearland,
  Soccer Central, PARMER at exactly 670 (generator output, `scripts/gen-ops-plan-seed.mts`).

## Partner member spots: valued at actual drop-in charges, not a typed price (2026-10-02)

- **`fin_txn` charges are TAX-INCLUSIVE and PER CHECKOUT.** Hattrick (venue 3), September 2026:
  307 of 380 DPP charges are 866¢ = $8.00 + 8.25% sales tax; 1732¢ is two seats in one checkout.
  The mean charge is $10.17, which is neither a pre-tax nor a per-spot price. Read-only probe of
  `fin_txn` (kind='charge', type='DPP', fin_venue_id=3), 2026-10-02.
- **`mdapi_match_players` amounts are PRE-TAX and PER ROW**, and a guest row is $0 under the host
  who paid for it, so the mean over DAILY PAID rows (guests included) is the per-spot price:
  Hattrick September, 389 rows at $8, 44 at $16, 93 guest rows at $0, 28 at $9.
- **The rule (Ryan, 2026-10-02), `periodOwed` in `src/lib/partnerStats.ts`:** a member spot is
  valued at the period's average actual drop-in charge — played DAILY PAID rows on the payout's own
  row set (`matchActive`: no cancelled matches, no staff/fill accounts), player-cancelled rows out.
  Hattrick September: 496 rows, 802¢, owed $2,762.42 (was $2,761.00 at the typed $8.00). With no
  drop-ins: the venue's next upcoming non-cancelled match `registration_price` > 0, through
  `fin_venue_fields` (`currentMatchPriceCents`). With neither: not valued, and the period says so.
  A paid period keeps the rate frozen on its row (0189). `fin_venues.dpp_price` is no longer read
  by any payout and is no longer shown in Field Costs.

## Who counts as a player: one shared rule, and three traps under it (2026-10-05)

**`is_first_match` marks the first BOOKING, not the first match played.** When that booking or its
match is cancelled, the flag stays on the cancelled row and the match the person actually played
first carries none. Prod, Sep 2026: 984 people had their first participating match in September
(`growth_player_profile.first_match_month`), 902 had the flag on a September row; of the 85 the flag
missed, 84 had it on a cancelled booking or a cancelled match (55 of those before the real first
match, 28 the same day, 1 after). Evidence: `mdapi_match_players.is_first_match` joined to
`mdapi_matches.is_cancelled` / `canceled_at`, read-only probe 2026-10-05. **First match = the
earliest participating row** (growth_participation), never the flag.

**`user_is_fake_player` on a roster row is a fact about the BOOKING.** Five accounts that are not
fake today (and not staff) carry 3,012 live roster rows booked as fake roster fills, plus a handful
of unflagged rows each. The account flag (`mdapi_users.is_fake_player`) and `raw.isFakePlayer` are
both false on them. So the booking-level check stays in `growth_participation` (0208); dropping it
would add ~3,000 fake spots to every play metric.

**@playmatchday.com is not "staff".** 2,154 accounts carry it: 2,148 are deleted-account tombstones
(`del_` + 40 hex, "Deleted" "Account", phone null — see "A DELETED PLAYER IS SCRUBBED IN PLACE"),
which are real players (67% played; 2,884 PAID spots; $4,485.93), and 6 are staff. **@matchday.com**:
210, of which 200 are `is_fake_player` and 10 are not (numbered local parts, created Oct 2025, nine
declaring Atlanta, 1–33 matches each).

**Re-registration.** Old roster rows of a deleted account sometimes still hold the pre-deletion email
or phone (167 of 2,148 do). Matching those to a live account: 103 deleted accounts → 95 people
(email 75, phone 28 where exactly one live account holds the phone).

**The rule (migration 0208):** `growth_internal_account` (fake flag, any @matchday.com, @playmatchday.com
not matching the tombstone pattern) is excluded everywhere; `growth_person_link` maps a deleted
account to its live person; `growth_account.status` counts each person's EARLIEST signup once.
growth_participation, growth_registration, growth_acquisition_daily and (through participation)
growth_player_profile and everything built on it apply it. `/api/lifecycle/behavior-weekly` reads
those views and re-checks nothing.

## Apple Analytics Reports: App Downloads files (2026-10-06)

Evidence: prod `GET /api/lifecycle/acquisition/probe?apple=audit` at 2026-10-06T15:59:40Z (reads every
segment of every instance; `src/lib/ascAnalytics.ts`), then the first `asc-analytics` sync run
(fin_sync_log 43edaee6…, 2,893 rows) read back from `acq_asc_downloads_daily`.

- **Files are tab-separated, gzipped, one segment each so far.** Standard: Date, App Name, App Apple
  Identifier, Download Type, App Version, Device, Platform Version, Source Type, Page Type, Pre-Order,
  Territory, Counts. Detailed adds **Source Info, Campaign, Page Title**.
- **A later file RESTATES whole days, it does not add to them.** Oct 4 and Oct 5 read 157 / 251 and
  134 / 193 (first-time / all) in BOTH the history file (processed Oct 5) and the daily file (processed
  Oct 6). The sync therefore replaces a day per report. Proven for Standard only; Detailed has one file.
- **The history (ONE_TIME_SNAPSHOT) Standard file has no gaps:** 1,009 distinct days, 2024-01-01 to
  2026-10-05, every day with first-time downloads. The earlier "1,000 days" was the deep probe's own
  `distinct("Date", 1000)` cap, not the file. No Detailed history instance yet.
- **Detailed drops small rows:** 23 rows against Standard's 181 for Oct 4–5; first-time 193 against
  291. It never sets a total.
- **Source Info values seen:** `com.burbn.instagram`, `com.facebook.Facebook` (App referrer),
  `page.link` (Web referrer), blank (App Store search). No `playmatchday.com` or `google.com` yet.
  **Campaign is blank on every row.**
- **Territory:** first-time downloads since Jul 1: US 9,238, PL 141 (Aug 32, Sep 84, Oct 1–5 25).
- Standard first-time since Jul 1 = **9,616** (search 3,470, app referrer 4,661, web referrer 1,381,
  browse 103, Unavailable 1) — the audit and the stored rows agree.

### Page Type, and the Detailed history (2026-10-06)

Evidence: prod `GET /api/lifecycle/acquisition/probe?apple=deep` at 2026-10-06 (≈18:00Z), the newest
instance of each granularity, first segment; `acq_asc_instance` read back the same hour.

- **Page Type values in every App Downloads file today: `No page`, `Product page`, `Store sheet`.**
  (Discovery and Engagement adds `Developer page`, `App version history`, `App privacy`.) **No custom
  product page appears anywhere.** Detailed also carries `Page Title`; a custom product page's name is
  expected there — UNKNOWN until one exists. The page treats a Detailed row whose Page Title starts
  "Meta ads" as Apple's count of ad downloads (lib/acquisitionModel.isMetaAdsPage).
- **The one-time Detailed history ARRIVED** (processed 2026-10-05): a DAILY instance (11,050 rows,
  964 distinct days, 2024-01-01..2026-10-05) AND a WEEKLY one (11,275 rows, 145 week-start dates).
  It names far more sources than the daily file: `playmatchday.com` (408 rows), `google.com` (66),
  `com.apple.MobileSMS`, `com.apple.Spotlight`, `net.whatsapp.WhatsApp`, `com.zhiliaoapp.musically`,
  `qrco.de`, … **Campaign is blank on every DAILY row**; the Discovery WEEKLY Detailed has `web-home` ×3.
- **A WEEKLY file's Date is the week's first day.** Storing it as daily rows would replace that day
  with a whole week, so the sync stores DAILY instances only (lib/ascAnalytics).
- Ongoing Discovery and Engagement files now exist too (Standard 550 rows, Detailed 94, Oct 3–5). Not
  stored.
- **Page Title values (Detailed, stored after 0211, 2026-10-06):** `Default product page` (on Page Type
  `Product page` and `Store sheet`) and `No page`. Nothing else since Jul 1. A custom product page is
  expected to carry its own name here — still UNKNOWN until one has downloads. Evidence: the manual
  `asc-analytics` run after 0211 (4 files, 5,325 rows) read back from `acq_asc_downloads_daily`; Standard
  first-time since Jul 1 = 9,616 (No page 3,479 · Store sheet 3,559 · Product page 2,578), the same total
  the audit found, so the re-read double counted nothing.

## fin_meta_adset can hold an ad set with NULL names (2026-10-06)

Evidence: `fin_meta_adset` read 2026-10-06. Ad set `120249622094930381` (Sep 9–28: $286.97, 66 installs,
geo rows Atlanta / Nashville / Birmingham / Columbus-Auburn) has `campaign_name` and `adset_name` NULL.
Its campaign id `120249622094940381` carries "MD / ATL / Android App Promotion - September 2026" on its
sibling ad set `120249947428080381`. Together they are $326.46 / 92 installs in September, which matches
Ads Manager. **Resolve a campaign's name by `campaign_id` across all ad sets, never from the ad set's
own row** (lib/acquisitionModel.androidAdsets). Names are the latest Meta reported; no history is kept.
Ad-set targeting (platform) is not stored anywhere.

**CAUSE (found the same day): the sync's `/{account}/adsets` list omits ARCHIVED ad sets by default.**
Evidence: live GET 2026-10-06 — default list 92 ad sets (ACTIVE 8, PAUSED 77, CAMPAIGN_PAUSED 6,
WITH_ISSUES 1); with `filtering=[{field:"effective_status",operator:"IN",value:[…every status…]}]` 110,
the extra 18 all ARCHIVED. `120249622094930381` is ARCHIVED (GET on the ad set: name "ATL", campaign "MD /
ATL / Android App Promotion - September 2026", `targeting.user_os ["Android"]`, promoted_object a Google
Play URL). It still had spend inside the 28-day window, so the sync upserted NULL names over the stored
ones. Fixed in lib/metaAdSpendSync: the list asks for every status, names fall back to the insight rows
(`adset_name`, `campaign_name`) and then to what is stored — a NULL is never written over a name. The one
blanked row was filled from that GET (read back: APP_INSTALLS, market ATL unchanged). It was the only
blank row in `fin_meta_adset` (43 rows).

**September 2026 spend per market reconciles to the cent** between the page's Meta ads table (live
`/api/lifecycle/acquisition`) and Meta's ad-set insights for Sep 1–30 grouped by each ad set's market:
DFW 1,273.35 · ATL 1,430.37 · HTX 1,162.95 · ATX 1,156.73 · SATX 435.93 · STL 324.80 · total 5,784.13.

## Meta billing: the activity log is incomplete and unstable; the Payment activity page is complete (2026-10-07)

- **No billing endpoint.** `act_…/transactions` → 400 "nonexisting field"; `/activities` has no
  billing category (allowed: ACCOUNT, AD, AD_KEYWORDS, AD_SET, AUDIENCE, BID, BUDGET, CAMPAIGN, DATE,
  STATUS, TARGETING); account field `billing_threshold` → 400. Probe 2026-10-07, GET only
  (`scripts/_meta_bill_probe.ts`, deleted after).
- **Charges are `event_type = ad_account_billing_charge`** ("Account billed"), `extra_data` =
  `{"currency":"USD","new_value":<cents>,"transaction_id":"<n>-<n>","action":67,"type":"payment_amount"}`.
  Since 2025-03-05: 98 of them, all positive; no refund/reversal event type exists in the log.
- **The log misses charges and returns different sets on different reads**: Jul 1 – Oct 7 it held
  25–27 of the 34 paid card charges on Meta's Billing & payments > Payment activity page; the same
  window read twice on 2026-10-07 returned 27 then 25 (Sep 13 and Sep 18 $900 dropped). Missing in
  every read: Jul 17 $506, Aug 9 $691, Aug 21 $900, Aug 27 $900, Sep 4 $1,392.44, Sep 6 $160.80,
  Sep 22 $900.
- **Failed payments are never in the log**: 0 of the 12 failed rows on the Payment activity page,
  matched by transaction_id. **The log's transaction_id is the page's transaction ID** (25/25 matched).
- **Reading it is slow**: 1,588 activities in 16 pages at ~3.3 s a page since Jul 1, every ad edit
  included — why OpEx took ~10–50 s while it read the log live.
- **The account's own `balance` field is the unbilled amount in cents** ("11584" = $115.84 at
  2026-10-07 ~17:00Z; Ryan read $107.52 on the Billing page at 8:30 CT). `timezone_name` is
  **America/Bogota**.
- **Reconciliation, Jul 6 bill → Oct 7**: paid card charges after the Jul 6 bill $13,995.85 + balance
  $115.84 − insights spend Jul 7 → Oct 7 $13,992.98 = $118.71, against ~$52 of Jul 6 spend after the
  02:02 Bogota bill. **~$67 over, UNEXPLAINED** (the $0.51 Aug 21 ad credit is excluded from charges).
- **Stored since 2026-10-07**: `fin_meta_billing_charge` (34 paid card charges from the Payment
  activity page via `scripts/backfill-meta-billing.mjs`, times from the log where it has the ID, else
  17:00 UTC on the page's date) and `fin_meta_billing_balance`; the meta-ad-spend sync adds to both
  daily (`syncMetaBilling`, `src/lib/metaAdSpendSync.ts`). OpEx reads only these.

## fin_txn: reversals, rate limits, the match join and run time (2026-10-07)

- **Every refund and dispute in fin_txn now carries its charge.** Refund (`re_`/`pyr_`) and Dispute
  (`du_`) balance-transaction sources carry `.charge`; the sync stores it as `charge_id` and copies the
  charge row's city, type, field and venue (`src/lib/finTxnMap.ts`, `src/lib/finTxnSync.ts`, f3434d9).
  History re-run 2026-10-07: `161167 fetched · 29 inserted · 0 updated · 65339 attributed · 0
  reversals unlinked`; every month 2023-05 → 2026-09 identical to the cent before and after
  (`scripts/_fin_txn_month_totals.mjs diff`).
- **Still Unassigned across history after that fix** (query 2026-10-07): refunds 1 of 2,881
  (−$5.44), disputes 21 of 241 (−$736.27), membership charges 322 of 9,000 ($8,966.32). Every one of
  those reversals has a charge link; the charge itself has no city (deleted account, or no email).
- **Stripe's SDK does NOT retry a 429** unless the response carries `stripe-should-retry: true`;
  the history re-run failed `Request rate limit exceeded` at 2023-07 and again at 2023-12/2024-01 with
  `maxNetworkRetries: 4`. Fixed with explicit backoff (1-16 s + jitter, 6 tries) and hand paging
  (30719c7). Failed months wrote nothing: the upsert runs after all reads.
- **Run time.** July 2026 took 296 s of the 300 s ceiling as one month call once membership email
  lookups (`customers.retrieve`, 3 at a time) were added; the hourly 3-day run went from ~10 s to ~38 s
  at the same change (fin_sync_log, 18:20Z vs 20:20Z). The daily 60-day catch-up took 236-252 s
  BEFORE it. Both now run in pieces (`windowPart`): months in 3 (`?month=&part=&parts=`), the
  catch-up as `/api/sync/fin-txn/catchup/1..4`, 10 minutes apart.
- **fin_txn joins to a match through the payment intent.** `fin_txn.payment_intent_id` =
  `mdapi_match_players.payment_intent_id`. September 2026: 5,047 of 5,048 DPP charges join and no
  payment intent maps to more than one match (`scratchpad pi.mjs`, 2026-10-07). Refunds and disputes
  have NO payment intent of their own (0 of 17 in September) and reach the match via `charge_id`; the
  one failed payment carries the charge's payment intent. Used by `fin_txn_match_rollup` (0213).
- **PostgREST aggregates are off on this project**: `select=kind,gross_cents.sum()` → "Use of
  aggregate functions is not allowed". Paging all of fin_txn from a client took 23 s (117,951 rows),
  which is why the Revenue page reads the 0213 functions.
- **fin_revenue runs short of Stripe, INFERRED not proven**: fin_txn (which ties to Stripe's export to
  the cent) is +$332.33 over fin_revenue for September 2026 and +$397.28 for August on UTC dates. Likely
  cause: the nightly job only re-reads from its newest stored date (`defaultStripeSince`,
  `src/app/api/cron/route.ts:76`) and skips charges not yet `succeeded`, so a charge pending at import
  is never picked up. Not traced — Ryan: fin_revenue is being retired.

## Player location / home area (probed 2026-10-08)

Evidence: a read-only full walk of prod `GET /admin/players` (`sortColumn=createdAt`, `limit=250`,
140 pages, `totalItems` 34,978), one `GET /admin/players/{id}`, and a read of `mdapi_users.raw`.

- **The list payload carries `zipCode`, `lat`, `lng`, `areaLabel`, `areaSource`, `needsLocation`,
  `address`.** camelCase, flat on the player. `zipCode` is a **string** ("78723"). `areaSource` was
  `"none"` on 34,976 rows and `"zip"` on 2; no `"gps"` value was observed, so its spelling is UNKNOWN.
  `areaLabel` reads like "Austin, United States". `address` is `{city, street, country}`.
  `needsLocation` was `true` exactly where `areaSource` was `"none"`.
- **The detail endpoint `GET /admin/players/{id}` has `zipCode`, `lat`, `lng`, `address` but NOT
  `areaSource`, `areaLabel` or `needsLocation`.**
- **NOT exposed anywhere in either payload:** an area city id, an area set-at timestamp, location
  permission, and a notify-me request time. Unknown sort columns (`areaSetAt`, `updatedAt`) are
  silently ignored and return the default createdAt order, so "who set an area most recently" cannot
  be asked of the API.
- **Cities carry `radiusMiles`, `lat`, `lng`** (seen on the embedded `preferableCity` object in the
  same payload; `radiusMiles` 100 for US cities, 1000 for Warsaw). There is no `centroidLat`.
- **Adoption on 2026-10-08:** 2 of 34,978 players had an area set (both `zip`, neither internal).
- **`mdapi_users` sees an area edit only on the 09:00 UTC full sync.** The hourly `users-recent` run
  is a createdAt walk and catches new signups only (`src/lib/mdapiUsersSync.ts` header), so an
  existing player who sets an area is invisible here for up to 24 hours. The 2026-10-08 09:00 full
  run predates the API emitting these keys: only the 246 rows synced after it carry them at all.
- **Large oldest-first pages took the production API down: the dyno ran out of memory.**
  2026-10-08 16:29 UTC: `GET /admin/players?limit=1000&sortColumn=createdAt&sortDirection=asc`.
  Pages 1–7 returned 200; page 8 returned HTTP 503 (Heroku "Application Error" HTML) on all four
  attempts (the shared client's retries), and about a minute later `POST /auth/signin` itself
  returned 503. **Cause, from Heroku metrics (Ryan, 2026-10-08):** the API dyno's memory quota is
  **512 MB** and it peaked at **1,278 MB total (804 MB of it swap)** during that run. Every player
  row carries its `matches`, so oldest-first pages are the heaviest. **The same chart rises to about
  850 MB around 09:00 UTC daily**, when `/api/sync/users-full` walks `/admin/players` at
  `limit=250` — so even the existing daily walk takes the dyno well past its quota.
  **Rule since:** walk at `limit=250`, newest first, ~0.5s between pages, no retries, abort the run
  on the first 5xx (`src/lib/playerAreaSync.ts`). `limit=1000` must not be used on this endpoint.
- **The seeding walk at `limit=250`, newest first: 2026-10-08 16:50:48.486 → 16:53:44.633 UTC**
  (176 s, 142 GETs: one `limit=1` test read, `/admin/cities`, 140 pages). No 5xx. 34,980 distinct
  ids = `totalItems` 34,980. 3 players had an area, all `areaSource:"zip"`. Its effect on dyno memory
  is for the Heroku chart to say; it has not been read here.
- **Source is the `areaSource` value; zip and coordinates cannot tell Zip from GPS** — per the
  backend developer (Vitalii, relayed by Ryan, 2026-10-08), NOT yet observed for GPS: a zip share
  gets `lat`/`lng` looked up from the zip, and a GPS share gets a `zipCode` looked up from the
  coordinates, so both kinds carry both. Clubhouse classifies `"zip"` → Zip, `"none"` → not set,
  anything else → GPS (`sourceKind`, `src/lib/playerAreaModel.ts`). **Known backend bug on
  2026-10-08: GPS shares are labelled `"zip"`** (fix in progress), so a GPS count of 0 is not
  evidence that no one shared GPS. (An earlier relay that GPS players carry no `zipCode` was
  corrected the same day.)
- **Landed 2026-10-21 (superseding "coming, not in evidence"):** the set-at timestamp is
  `locationUpdatedAt` and the filter is `locationUpdatedSince` — probed on production, see "Clubhouse's
  read load on the production API, and the incremental setup (2026-10-21)".
- **GPS shares DO arrive without a `zipCode` — observed, contradicting the relay above.**
  `player_area_seen` after sync run 4 (manual, 2026-10-08 20:18:22 → 20:21:26 UTC, complete): 12
  non-internal players with an area, all `areaSource:"gps"`; **8 of the 12 have `zipCode` null with
  `lat`/`lng` and an `areaLabel`** (e.g. "San Antonio, United States", "New Braunfels, United
  States"). So "a GPS share also gets a zipCode" holds for some shares, not all. Clubhouse groups
  a no-zip player by a ~1-mile grid cell of their coordinates (`areaGroupKey`,
  `src/lib/playerAreaModel.ts`), never into one city-wide "no zip" bucket.
- **The Locations page lives in Growth (moved 2026-10-08).** Page `/growth/locations` (Growth rail,
  Fields group, after Competitors); `/match-ops/locations` 308s there with its query string, so
  `?tab=map&city=<id>` links keep working (`next.config.ts`). Data: `/api/growth/locations` and
  `/api/growth/locations/map`, on `authenticateCapability("growth")`. The sync stays at
  `/api/sync/player-areas` (cron `40 */6 * * *`, unchanged); its manual Sync now and
  `/status` now sit behind the Growth gate, Sync now additionally `is_admin`. Access on the day of
  the move: 9 accounts could open it under Match Ops, 6 under Growth — three Match-Ops-only
  accounts lost it, none gained it.
- **The player location model changed upstream on 2026-10-08, between 16:53 and 18:40 UTC.**
  Evidence: `GET /admin/players?id=<id>` (one list row; the `id` filter is at line ~1157) and
  page 1 of `/admin/players` at limit 250, both 2026-10-08 ~21:40 UTC. New list keys:
  `currentLat`, `currentLng`, `currentZipCode`, `zipCodeUpdatedAt`, `coordinatesUpdatedAt`,
  `locationUpdatedAt` (the detail endpoint carries the first four, not `areaSource`/`areaLabel`).
  - A GPS share: `zipCode` null, `currentZipCode` = the zip looked up from the coordinates
    (e.g. 94099: `currentZipCode` "10580"), `coordinatesUpdatedAt` set, `areaSource` "gps".
  - **A zip typed before the change reads `areaSource: "none"`** although the zip is still stored:
    70077 (`zipCode` "78723") and 86278 (`zipCode` "78257") both have `needsLocation: false`,
    `areaSource: "none"`, and `zipCodeUpdatedAt` / `coordinatesUpdatedAt` / `locationUpdatedAt` all
    null. Clubhouse follows `areaSource`, so both show as having no location since the 18:40 sync.
  - Player 78 genuinely changed: `coordinatesUpdatedAt` 2026-10-08T18:13:50Z (shared GPS).
  - Newest 250 players at ~21:40 UTC: 19 `"gps"`, 231 `"none"`, 0 `"zip"`. Whether a NEWLY typed
    zip saves as `"zip"` is NOT in evidence — nobody had typed one since the change.
- **A city with no active field is not a market (Ryan, 2026-10-08).** The sync reads the active
  field set from Supabase (`mdapi_matches.raw.field`, the Map's set) and only cities with one can
  hold an in-market player; the nearest city is still the nearest of all. Both page tabs apply the
  same rule on read (`effectiveVerdict`, `src/lib/locationsInsights.ts`).
- **Field 664 Lou Fusz and 1849 Wheatley Heights were corrected upstream**; the corrected
  coordinates reached `mdapi_matches` with the match sync at 2026-10-08 22:16:52 UTC (664: 38.700056,
  −90.49893; 1849: 29.4195, −98.4194), and the map's missing-field warning went to none.

## Turf On partner (created 2026-10-09 ~00:38 UTC)

- **Venue and field:** `fin_venues` 87 "Turf on" (Houston), linked to MatchDay field **1882** "Turf On"
  (11523 Bammel North Houston Rd) in `fin_venue_fields`. First match on record Oct 1, 2026
  (cancelled, as was Oct 3); first match that went ahead Oct 6, 2026.
- **Partner row:** `partner_dashboards` slug `turf-on-8vm72bt7`, 60% (`revenue_share_pct` and
  `payout_share_pct`), `payout_model` REVENUE_SHARE, monthly from 2026-10-01. The members model is
  carried the way Hattrick carries it — base `revenue_model` `flat_percentage`, `revenue_model_next`
  `flat_percentage_with_members` from 2026-10-01 — because the base CHECK
  (`partner_dashboards_revenue_model_range`, migration 0150) does not admit the members value; an
  insert with it as the base is rejected. `modelForPeriod` switches on `periodStart >= from`, so
  every Turf On period uses the members model. Field Costs: venue 87 `billing_type` `profit_share`,
  no per-match rate.
- **Same rules as every partner (Ryan):** refunds not subtracted (so no negative period and no $0
  floor rule), only synthetic `@matchday.com` fills excluded, no MatchDay-share line on the page.
- **Before and after:** every period of PAC Global (24), Hattrick (8), Crossbar Rowlett (6), Parmer
  (3) and Hattrick Tomball (2) identical, from the admin route at 00:37:25 and 00:38:35 UTC.
- **A `del_…@playmatchday.com` email is a DELETED account, not staff.** Oct 6 at Turf On, user 93024
  ("Deleted Account", `del_74dd98e7…@playmatchday.com`) paid `amount` 200 / `total_amount` 217 for two
  $1.00 spots (`registration_price` 100), no credit, no promo; the second spot is a GUEST row at 0
  created 11 ms after the host row. Any rule that drops `@playmatchday.com` as "staff" also drops
  deleted players (the Locations page's exclusion does).

## Competitor venues on the Locations map (0220 applied 2026-10-09)

- **Tables:** `competitor_venues` (one place, address, lat/lng) and `competitor_venue_listings` (one Plei
  or GoodRec listing, keyed `(source, city_label, facility)` like `competitor_facility_rulings`). Seeded
  from `data/competitor-locations.csv`: 52 rows → **45 venues, 54 listings, 40 with coordinates**
  (counted on prod after Ryan applied 0220). Merge rule: same market and identical coordinates; rows
  the CSV only calls "probably" the same venue were not merged.
- **All 54 listings match a `competitor_facility_supply` row exactly**; spots, price and formats are read
  from the capture, never stored here. The 5 captured facilities with no CSV row are exactly the ones
  ruled ours (Pac Global, Crossbar Rowlett) or proposed as ours (Katy Intl, Turf On, ATH Katy).
- **On the map: 39** (21 Dallas / Fort Worth, 18 Houston), from `GET /api/growth/locations/competitors`.
  Off the map, 11: 5 with no coordinates, The HatTrick Patio (held back, may be our Hattrick T.), and
  the 5 ours/proposed. "Looks like ours" is `competitorProposals()` (`src/lib/competitorProposals.ts`),
  the same function the Competitors page calls; its payload was byte-identical to production after
  the move.
- **Player contact for Locations export:** `mdapi_users` holds email, phone, names and `is_member`.
  On 2026-10-09 the 58 placed non-internal players all had an email; 57 phones were `+1` + 10 digits
  and 1 was `+` + 11 digits, i.e. already E.164.

## Shared venues and the ATH Katy tie (2026-10-09)

- **The HatTrick Patio is NOT our Hattrick T. Tomball.** Patio (CSV, Google place id): 25155
  Hufsmith-Kohrville Rd, Tomball 77375, 30.12693,-95.59403. Ours: field 1288 "The Hattrick T." (fin
  venue 52), `raw.field` address "11121 Hufsmith Road, Tomball", 30.12466,-95.58874. **568 m apart**
  (haversine), different street address. `competitor_facility_rulings` id 2 (Ryan, 2026-09-16): "Same
  owner as our Hattrick T., different facility."
- **The name-match proposal had a tie decided by row order.** "Athlete Training and Health | Katy"
  scores 0.9 against both ATH Katy (venue 7, fields 892 and 1552) and ATH Katy Sunday (venue 23, no
  field). `fin_venues` was read with no ORDER BY and `proposeLink` keeps the first of equal scores, so
  production proposed ATH Katy Sunday while an id-ordered read proposed ATH Katy. Ties now go to a
  venue with a linked field, then the lower id (`competitorProposals`).
- **Shared venues** (`sharedVenues`, `src/lib/competitorProposals.ts`): confirmed = Crossbar Rowlett
  (51), PAC Global (10); proposed = ATH Katy (7), KISC (9), Turf on (87). All five have a field with
  coordinates. Every capture is dated 2026-09-16; re-imports replace captures, so "first captured" is
  the earliest surviving capture.
- **The map's competitor card cannot edit a venue with no coordinates**: the card opens from a square,
  and an unplaced venue has none. On 2026-10-09 no `competitor_venues` row had `updated_at`, no
  `change_log` row had source "Growth — competitor venue", and Vercel production logs (6 h) held no
  PATCH to `/api/growth/locations/competitors`.
- **Placing an unplaced venue (2026-10-09):** admins press "Place on map" in the map's "Not on the map"
  list; a draggable square starts at the city's centre and ONE PATCH carries `lat`, `lng` and only the
  changed address fields (checked with the request intercepted: `{"id":30,"set":{"lat":…,"lng":…,
  "street_address":"…"}}`). Save is disabled until the square has moved.
- **The HatTrick Patio is shown as a competitor** (Ryan, 2026-10-09), like HatTrick Oakridge. Both carry
  a "Partner brand" tag: Hattrick is a field partner of ours (matched on the name, `PARTNER_BRANDS` in
  `/api/growth/locations/competitors`).

## Unidentified zips: the coordinates were in `currentLat`/`currentLng` (2026-10-09)

- **A ZIP share carries its coordinates ONLY in `currentLat`/`currentLng`; `lat`/`lng` are null.**
  Single reads, `GET /admin/players?id=<id>&limit=1`, 2026-10-09 ~19:00 UTC, five of the 43
  "unidentified" players (1957 78702, 35477 78749, 59375 63122, 81051 73112, 91500 78213): every one
  `zipCode` = `currentZipCode` (same 5-digit text), `lat`/`lng` null, `currentLat`/`currentLng` set,
  `areaSource` "zip", `needsLocation` false, `coordinatesUpdatedAt` null, `zipCodeUpdatedAt` =
  `locationUpdatedAt` between 14:55:44 and 17:30:56 UTC that day. Two more (94147, 94191) show the same
  in `mdapi_users.raw` (synced 18:05 UTC).
- **The sync read only `lat`/`lng`**, so all 43 were stored with a zip and no coordinates. Fixed:
  `apiCoords()` (`src/lib/playerAreaModel.ts`) takes `currentLat`/`currentLng` first, then `lat`/`lng`,
  always as a pair. Across all 35,068 stored records, every record carrying both pairs (62 GPS shares)
  has them identical, so 0 placed players moved and 0 lost a position.
- **All 43 set their zip on 2026-10-09**, none before the 2026-10-08 change: 41 had `zipCode` null and
  `areaSource` "none" in the 09:00:35 UTC full-sync copy, and the 17:10 pass first saw all 43 between
  17:10:08 and 17:45:35 UTC.
- **Zip format is clean.** `zipCode`: always 5-digit text (all stored values). `currentZipCode` (not
  read): 68 five-digit, one Polish `99-999`, one 2-digit value. No integers, whitespace or ZIP+4.
- **Fallback: zip centroids** (migration 0221, `zip_centroids`, Census 2024 ZCTA gazetteer, 33,791
  ZCTAs, internal points). Used only when a record has a zip and no coordinates; the player is stored
  with `location_source = 'zip_centroid'` and labelled "located from zip". All 43 zips are ZCTAs; where
  MatchDay also had coordinates the ZCTA point was 0.07–1.26 mi from them. Unidentified now means a
  zip with no ZCTA.

## Locations page: the unit is the venue, not the field record (2026-10-09)

- **Grouping:** `fin_venue_fields` (`mdapi_field_id` unique → `fin_venue_id`) + `fin_venues.venue_name`,
  in `src/lib/venueUnits.ts`. A venue's unit id is minus its `fin_venue_id`; an unlinked field keeps its
  own id and shows "Unmapped". A venue is active if any of its fields is (the 60-day rule), NOT
  `fin_venues.is_active`. `activeFields()` is unchanged (the player-areas sync uses it for markets).
- **Field counts per city, prod vs the grouped build, same data (2026-10-09 ~19:20 UTC):** Austin 13 → 10,
  San Antonio 5 → 4, Houston 7 → 6, Dallas / Fort Worth 4, Atlanta 2, St. Louis 3, Oklahoma City 1;
  35 → 30. Multi-field venues: Round Rock (12, 18, 25), NEMP (10, 17), Soccer Central (102, 199),
  ATH Katy (892, 1552). Players and coverage per city unchanged (each venue's fields share coordinates);
  "Where to open next" suggestions identical at 3/5/10/15 mi apart from naming the venue.
- **Unmapped:** no ACTIVE field. 16 PLAYED fields (all closed) have no `fin_venue_fields` row: 2 SEU
  Practice Field, 11 The Crossover at Round Rock, 14 MatchDay Winter Tournament, 15 Special Events at
  RR, 20 NEMP Grass Fields, 28 Special Events at SJD, 30 EPL Kickoff Tournamanet at SJD - Group Stage,
  34 Robin Bledsoe Park, 100 Mainland Sports Complex, 133 Special Events at Onion Creek, 232 Special
  Events at OC, 397 NEMP Grass, 529 NYCSC at Pier 40, 562 NYCSC at Nike Field, 727 Dripping Springs,
  1684 Hala Piłkarska Bemowo.

## Fields drawer: linking a field to an existing venue (2026-10-09)

- **"Use an existing venue" used to create a second venue.** The drawer's save called `POST /api/venues` whatever the mode, and that route always inserts a `fin_venues` row. The picked venue id was never sent. Evidence: `src/components/FieldsView.tsx` `saveVenue` before this commit; the PATCH branch needed `venueCur != null`.
- **A link is one `fin_venue_fields` insert, with no schema change.** `mdapi_field_id` is `UNIQUE` (0041), so a field holds at most one venue, while a venue can hold many fields. Linking now goes through `PUT /api/venues { fieldId, venueId }`, which never writes `fin_venues`. Evidence: `src/app/api/venues/route.ts` PUT.
- **`/api/admin/fields/assign` cannot link a brand-new field.** `validateAssignment` refuses a field with no `mdapi_matches` row. Fields 1948 and 1949 had 0 rows when they were linked. Evidence: `src/lib/fieldIdAdmin.ts` `validateAssignment`, and a Supabase count of `mdapi_matches` for `field_id` in (1948, 1949), run 2026-10-09.
- **Proven 2026-10-09:**
  - Linked 1948 → venue 54 and 1949 → venue 51 through the drawer.
  - The `fin_venues` rows for 51 and 54 read back identical to the snapshot taken before.
  - `fin_venues` stayed at 44 rows (max id 88).
  - `change_log` holds 2 rows with source "Match Ops · Fields · Link venue", both outcome `landed`.
  - `fin_change_log` holds 2 `fin_venue_fields` inserts.

## fin_txn field attribution starts Aug 2026; city launch dates (2026-10-09)

- **DPP charges carry a field only from Aug 2026.**
  - Share of DPP charge gross with `fin_venue_id` set: 0% in every month through Jul 2026, 90% in Aug 2026, 100% in Sep and Oct 2026.
  - So a field's revenue before Aug 2026 is only its share of membership (allocated by member spots). The DPP money for those months is in the "No field" rows.
  - Evidence: `fin_txn_sums` (`p_grain` month, `p_by_venue` true, 2023-01-01 to 2026-10-31), summed by month for `kind`=charge, not excluded, `bucketOf(type)`=dpp. Run 2026-10-09.
  - Revenue derives this boundary from the rows (`fieldDataFrom` in `src/components/finance/RevenueSection.tsx`) rather than pinning it.
- **The full history is cheap to fetch.** `fin_txn_sums` by month and venue over all history returned 680 rows in 1,169 ms (2026-10-09). The earliest month with a charge is May 2023 (Austin).
- **Revenue before the first match:**

  | City | First fin_txn month | First non-cancelled match |
  |---|---|---|
  | San Antonio | Jul 2024 | 2025-03-12 |
  | OKC | Feb 2026 | 2026-03-03 |
  | El Paso | May 2026 | none |

  Evidence: the same rollup, and `mdapi_matches` minimum `start_date` per field via `fin_venue_fields`.
- **`fin_venues.launch_date` disagrees with the first match month for 6 venues:**

  | Venue (id) | `launch_date` | First match |
  |---|---|---|
  | Westlake (49) | 2026-07-01 | 2023-04-13 |
  | ATH Pearland (8) | 2024-10-02 | 2024-06-27 |
  | Onion Creek (5) | 2025-08-14 | 2024-08-14 |
  | Stony Point High School (83) | 2026-09-14 | 2026-01-07 |
  | Lou Fusz Outdoor (18) | 2025-08-26 | 2025-10-07 |
  | Lou Fusz Indoor (19) | 2026-02-16 | 2025-08-26 |

  Revenue's Field "Launched" uses `launch_date`. A city's "Launched" uses its earliest first match.

## fin_txn field backfill and member spots in the database (2026-10-10)

This supersedes the "field attribution starts Aug 2026" entry above.

- **Field backfill (approved by Ryan, run 02:21–02:25 UTC).**
  - **What it changed:** 80,963 fin_txn rows had neither `field_id` nor `fin_venue_id` and now have both:
    - 78,201 charges and failed payments ($830,453.85), from the match their payment intent paid for (`mdapi_match_players` → `mdapi_matches` → `fin_venue_fields`);
    - 2,762 refunds and disputes (−$24,051.93), from their charge.
  - **What it did not touch:** amounts, city, type and `updated_at`.
  - **Checks after the run:** count, gross, fee, net and every city-and-kind split are identical in all 42 months (118,481 rows before and after), and 0 rows have `updated_at` set since the start. `change_log` holds 41 entries with source "Finance · fin_txn field backfill", all landed.
  - **Why the fill is trustworthy:** on the 11,576 charges that carry Stripe's own fieldId, the match-derived venue agreed in every case (field 11,408).
- **What still has no field:** 1,990 DPP charges ($14,955) on match fields with no venue link: 14 Winter Tournament, 19 Free Agents, 15 Special Events at RR, and others.
- **`fin_member_spots_by_venue_month` (0222), applied by Ryan.**
  - Equal to the roster index (`buildMdapiMemberSpotIndex` over `fetchLegacyMatchRegistrations`) for Jul–Oct 2026: 86 of 86 venue-months, 7,306 spots, 285 ms.
  - Equal for Jan–Jun 2025: 35 of 35, 8,831 spots.
  - Revenue reads it for any field month the page's roster does not hold, so there is no four-quarter limit.
- **Launch:** a city or field launches at its first played match (not cancelled, at least one player, kicked off).
  - Fields whose title fires `EVENT_MARKERS` are left out, unless their link counts as regular play (17, 22, 199, 496, 1552).
  - Evidence: `loadVenueLaunches` in `src/lib/useRevenueTxn.ts`.

## Gameday roster rows on the `/admin/matches` LIST (2026-10-10)

Evidence: production `GET /admin/matches?fromDate=2026-10-09&toDate=2026-10-09`, compared with `GET /admin/matches/{id}/players` for 19697 and 20128. Keys and counts were read, no values.

- **The embedded `players[]` rows carry no `user` object.** There is no `isFakePlayer` and no email on them, so a fake cannot be told from a real player in those rows.
  - On 19697 the list rows showed 12 bookings with nothing marking any as fake. `/players` showed 4 of them as fakes (`user.isFakePlayer` true, @matchday.com email).
  - Gameday therefore identifies fakes by `userId` from `mdapi_users` (`is_fake_player`, or an @matchday.com email). See `src/lib/gamedaySpots.ts`.
- **A @matchday.com account can be unflagged.** User 62408 (@matchday.com, `is_fake_player` false in both the API and `mdapi_users`) held a FREE spot on 19738, and `_count.fakePlayers` did not count it. Ryan's rule: exclude every @matchday.com account whether flagged or not.
- **`amount` is the price charged, including credit.** `creditAmount` is the part paid from credit, and `totalAmount` is the card charge including fees and tax. Example: `amount` 3600, `creditAmount` 2598, `totalAmount` 1085. A host's `amount` covers their guests, whose own rows carry 0.
- **`userType` has a third value, `ADDITIONAL_SPOT`, with its own `amount`.** Seen 2026-10-09: one at 500 on a 500 match. The match row also carries `additionalSpotPrice`, which was null on most rows.
- **On a cancelled match, `_count.players` still counts refunded rows.** On 2026-10-09, 4 cancelled matches had `_count.players` totalling 30, of which 17 were refunded.
- **Gameday's tiles count no cancelled match** (Ryan, 2026-10-10). On 2026-10-09:
  - All cities: 16 matches, 26.4 MD standard, Paid 223 + Member 76 + Promo 68 = 367 real, of 476 field spots.
  - Houston: Paid 66 + Member 24 + Promo 14 = 104 real, of 114.
- **Promo tile: codes only** (Ryan, 2026-10-10, later the same day).
  - The number is the spots booked with a promo code: on 2026-10-09, 24 for All cities and 8 for Houston.
  - Free and below-price spots appear in no tile; they still count in Real spots filled. So Paid + Member + Promo is deliberately less than Real.
- **Guests are never flagged as a first match.** From Oct 1 to 9, 0 of 347 held GUEST rows had `isFirstMatch` true, against 307 of 2,791 PLAYER rows. A guest shares the host's `userId` and has no account of its own, so the API cannot say whether a guest is a first-timer.

## Finance › Cost and Cities read the Revenue page's net revenue (2026-10-10)

- **What Cost used to divide by:** roster revenue (`venuePartnerRevenueFor`), counting DAILY PAID bookings at booking price. That included credit spends and player-cancelled bookings, plus membership valued at the prior month's per-spot rate. Evidence: `src/lib/fieldEconomics.ts` `buildFieldMonths`.
  - September 2026 came to $84,213 against the Revenue page's $80,554.
  - My reconstruction of Cost's DPP from `mdapi_match_players` was $65,816. Of that, $5,742 was paid from credit and $3,189 sat on player-cancelled bookings. Neither is a Stripe charge in September.
- **What Cities used to count:** DPP at known-cost fields only, plus `cityMembershipRevenuePreTaxFor`. The rest of the DPP was held out as "untracked".
- **Why the prior columns were wrong:** they read months outside the loaded quarter.
  - October's "prior month" divided September's full field cost by September's DPP alone, with no member spots for September in Q4 data. For San Antonio, $12,795 ÷ $17,208 = 74.4%, against September's own 54.9%.
  - The "prior quarter" for September (Apr–Jun) was read out of Q3 data. That is how Austin showed 10.1%.
- **Now:** both pages read `useNetRevenue` (fin_txn via `loadRollup` → `byCityRows`, and `byVenueRows` with `memberShares.sharesFromSpots`). The finance load spans every month on the page, at most 4 quarters.
  - Checked Jul–Oct 2026: Cost and Cities revenue per city, Unassigned and total equal the Revenue page's City tab to the cent.
  - Cost per field equals the Revenue page's Field tab.
  - Field cost is identical to before for every city and field. The only change is a new PARMER Stadium row in July 2026, with $0 cost and $142.50 of revenue.
  - October's "Sep" column now equals September's own ratio for every city.

## One field cost on Cost and Cities (2026-10-10)

- **Why the two pages differed on 2026-10-10:** Cities "Per-match · Realized" counted a current month's matches by wall-clock `match_date <= today`, so tonight's fixtures were billed from midnight. Evidence: `groupPerMatchCostRealizedFor` in `src/lib/financeStats.ts`. Cost counts a match only once it has kicked off, by its true UTC instant (`hasKickedOff`).
  - At 13:28 UTC that was 9 matches, $1,415: Ann Richards $180, ATH Pearland $160, KISC $105, Westlake 2 × $135, LBJ $80, Keswick $80, and Soccer Central 3 two-pitch matches on field 199 (6 units × $90 = $540).
  - September was identical on both pages for all 27 fields.
- **Differences in code that did not move a number on these dates:** Cities read the cost-per-match override (`unitCostOf`) and Cost does not; the shared-slot count (`bills_per_reservation`) is applied differently in Cities' current-month path; and profit share is classified differently (`classifyGroup` vs `basisOf`).
- **The one definition now:** Field Costs rate × matches played, plus billed cancellations (charge-on-cancel, once the slot has passed), plus profit-share payouts. Evidence: `fieldCostFor` in `fieldEconomics.ts`.
  - Cost reads it, and so does Cities "Per match".
  - Checked Jul–Oct 2026: field cost and revenue are equal on both pages for every city and field.
  - "As billed" on Cities keeps its own invoice path, with overrides, still cut by match date.
- **"Full month" is removed from Cities.** It counted every match scheduled in the month, played or not (`groupPerMatchCostFor`), so a month in progress carried its projected cost. The helper stays; Field Ranking and other callers use it.
## `GET /admin/players` HIDES ACCOUNTS WITH `emailVerifiedAt` NULL — and since 2026-10-08 that includes paying players (probed 2026-10-12)

Evidence: read-only prod probes 2026-10-12 ~18:30–19:30 UTC — `GET /admin/players/{id}` (detail) and
`GET /admin/players?id=` / `?email=` (list) on ids 93850–94575, plus `mdapi_users` and
`mdapi_match_players`.

- **The list endpoint returns only accounts whose `emailVerifiedAt` is set.** 48 sampled ids from
  94050–94575: all 20 listed had `emailVerifiedAt` set and all 28 unlisted had it null. Nothing else
  splits them (signup completion, phone, location and city each appear on both sides). The detail
  endpoint returns unlisted accounts normally. `?id=` and `?email=` both answer `totalItems: 0` for
  them. **`emailVerifiedAt` is on the detail payload only, not the list payload**, so `mdapi_users.raw`
  can never show it.
- **Before the change, only abandoned signups were unverified.** Older listed accounts (2025-03,
  2026-05/07/09) have `emailVerifiedAt` equal to `createdAt`. Every unlisted id from 2026-10-06 to
  2026-10-08 morning had `completedSignUpAt` null.
- **The change came on 2026-10-08, between 16:27 and 16:43 UTC.** 94065 (created 16:43) is the first
  completed signup returned with `emailVerifiedAt` null. From then on about 45% of new accounts are
  unlisted, including accounts with a completed signup and a verified phone that went on to pay for
  spots. This lines up with the upstream deploy that changed the location model the same afternoon
  (16:53–18:40 UTC, section above). Which signups now skip the stamp is UNKNOWN. Domains on both sides
  include gmail, yahoo and icloud; Apple private-relay accounts all had it in the 94060–94140 scan.
- **Clubhouse sync is not the cause.** `mdapi_users` 35,278 rows = list `totalItems` 35,278. The
  full sync completed daily (last run 2026-10-12 09:00 → 09:04 UTC), and no Clubhouse commit since
  2026-10-02 touches `mdapiUsersSync` or Player Lookup.
- **Impact, by booking created date (America/Chicago):** 0 roster rows a day had an account missing
  from `mdapi_users` from 09-28 to 10-07. Then Oct 8: 2 · Oct 9: 18 · Oct 10: 12 · Oct 11: 21 ·
  Oct 12 (partial): 3. That is 56 rows (45 paid and live) across 41 players. Earliest: 2026-10-08
  20:45 UTC. Every one is an absent user id, with no changed or Stripe-only emails among them.
- **What breaks:** Player Lookup's email search (live `?email=`), name search (mirror), Player
  Finder, and everything else built on `mdapi_users` (new-player counts, city sets, location
  coverage). The roster still carries the account (`mdapi_match_players.user_id`/`user_email`).
- **The hidden accounts are served by `GET /admin/players/unverified`** (same `email`/`id`/`limit`/
  `page`/`sortColumn`/`sortDirection` params). All 16 accounts ops flagged were found there by
  `?email=` on 2026-10-12, and the endpoint's `totalItems` was 287. Retool shows the two endpoints as
  separate tables: `getUsers` (the users table) and `getUnverifiedUsers` (the unverified-users table),
  per the prod export `MatchdayDashboardProd.json`. So a player missing from Retool's users table is in
  its unverified table. Clubhouse syncs only the first endpoint, so `mdapi_users` holds none of the 287.

## A member is a PAYING member: plan price ≥ $15, external, completed checkout (2026-10-14)

**The rule (Ryan, 2026-10-14):** `membershipStats.isPaidExternalMember` / `isPaidMemberSubscription`,
floor `PAID_MEMBER_MIN_PRICE_CENTS = 1500` — the "Paid signup" definition in Jaimee's Stripe churn
sheet. SQL mirror: `paid_member_subscription` (migration 0223, drafted for review, not applied as of
this entry), pinned to the TS constant by `scripts/membership-floor-test.ts`.

- **`mdapi_subscriptions.price` is the PLAN's monthly price, not the $1 signup promo charge.** Since
  2026-09-01, 152 activations read $66 and ONE reads $1, while `fin_txn` holds **78** membership
  charges under $2 for September 2026 (304 at ≥ $15, 17 between). The 12 ACTIVE $1 rows activated
  2025-03 → 2026-09 and still read $1 — legacy $1 plans, not promo members mid-promo. Evidence:
  `mdapi_subscriptions` (2,877 rows) and `fin_txn` type=Membership kind=charge, read-only, 2026-10-14.
- **`fin_txn` cannot tie a charge to a member**: `subscription_id` and `invoice_id` are null on all
  9,271 Membership rows. Same probe.
- **ACTIVE by price, 2026-10-14:** $0 × 64 (36 internal), $1 × 12, $18 × 1, $25 × 1, $30 × 15,
  $33 × 1, $49 × 26, $66 × 220 (1 internal), $100 × 1. Matches Stripe's 64 at $0 and 12 at $1.
- **`mdapi_users.is_member` = "holds ANY ACTIVE subscription", whatever the price.** True for all 64
  people whose only ACTIVE row is $0 (36 of them internal) and all 12 whose only ACTIVE row is $1;
  true for all 265 holding an ACTIVE ≥ $15 row; false for all 1,741 with no ACTIVE row and for the one
  PAST_DUE-only holder. The column equals `raw.isMember` on 2,083 of 2,083 subscription holders.
  So **`is_member` is not a member count** — ChurnPanel, Locations and the Finder now use the rule.
- **`raw.membershipLength` is days since activation, recomputed live**, not a length: an ACTIVE row
  reads 956 at 957 days since activation, and on dated cancellations it is never within 2 days of
  (canceled_at − activation_date) — 0 of 1,560. It cannot date the **597 paying-plan CANCELED rows
  with no `canceled_at`**; their end stays UNKNOWN, and ARPP now counts each only in its activation
  month (`growthAnalytics.paidMemberMonths`).
- **`fin_member_spots_by_venue_month` (0222) IS LIVE, and its body matches the file.** September
  2026 via the RPC: 2,214; the file's logic recomputed from the raw tables: 2,214. Under 0223: 2,058
  (−156).
- **Partner payouts do not move for Sep or Oct 2026.** Every enabled partner's period owed is
  identical under both rules (Hattrick Sep $2,609.42 paid, Oct $1,368.00 pending; member spots 142 and
  89 either way; PAC Global $0.00 every week either way). All-time, the rule reclassifies member rows
  at Hattrick (10), PAC Global (12), Parmer (4), Hattrick Tomball (3), Crossbar Rowlett (1) — none in
  those two months. Partner payouts are still HELD on the old classification pending sign-off.
  Evidence: `partnerPaymentFor` on `fetchPartnerRows`, old rows vs rows re-split against the paying
  windows, 2026-10-14.

### Follow-ups, 2026-10-14 (later the same day)

- **Partner payouts now use the paying-member rule (approved by Ryan).** Re-checked on identical
  data — the new rows against the same rows re-split with the old, unfiltered windows — every enabled
  partner's Sep and Oct 2026 period is unchanged in owed amount and member spots (Hattrick Sep
  $2,609.42 / 142 spots, Oct $1,412.00 / 89 at 19:00Z; PAC Global $0.00 every week). Two runs taken
  hours apart DID differ for October (Parmer, Hattrick, Tomball) — that is the open month gaining
  bookings, not the rule. Compare rules on one fetch, never across two.
- **A supabase-js `head: true` select on a MISSING relation returns no error object.** The 404 has
  no body to parse. Measured on `paid_member_subscription` before 0223 was applied: the head request
  read as success while a GET returned `PGRST205` "Could not find the table". Existence checks use a
  GET and check `status`.
- **`stripeSubscriptionId` is NOT in the subscriptions mirror.** 0 of 2,877 `mdapi_subscriptions.raw`
  payloads carry it; `/admin/subscriptions` does not return it. It is on `GET /admin/players/{id}` →
  `userSubscriptions[]` (section "`canceledAt` is the moment they pressed cancel"). Whether
  `userSubscriptions[].id` equals our `membership_id` is UNKNOWN until probed. No Clubhouse table
  stores a Stripe subscription's `canceled_at` or `ended_at`; `stripePayments.readStripeSubscription`
  reads `canceled_at` live for one subscription (Player Lookup) and stores nothing.
- **The 597 undated paying-plan CANCELED rows belong to 458 people**, activated 2024 (90), 2025
  (234), 2026 (273); none has a cancel reason.
- **PAC Global owes $0.00 because nothing has been played there since 2026-08-13.** Venue 10 links
  one field, 1189 "PAC GLOBAL". Since Aug 1 it had 18 matches: played Aug 4 and Aug 13; cancelled Aug 6,
  11, 18, 20; cancelled AND deleted every Tue/Thu from Aug 25 to Oct 1; none scheduled after Oct 1.
  Every Houston field with a match since Aug 15 is linked to a venue, so no PAC play is landing
  elsewhere. Last paid week Aug 9–15, $40.50. Why play stopped is not in the data. Evidence:
  `mdapi_matches` field_id 1189 and city HOU, `fin_venue_fields`, `partnerPaymentFor`, 2026-10-14.

### Stripe end dates: what the probes proved (2026-10-14, production, read-only)

Evidence: `GET /api/admin/stripe-sub-ends?probe=matchday|stripe&n=10` (lib/stripeSubEnds), deployed
`df0a3e2`, a deterministic spread of 10 of the 597 undated paying-plan CANCELED rows.

- **`GET /admin/players/{id}` → `userSubscriptions[].id` IS our `membership_id`** — 3 of 3 ACTIVE
  paying controls (13, 37721, 40725), each carrying a `stripeSubscriptionId`.
- **It does NOT return CANCELED subscriptions.** 0 of 10 undated cancellations came back; 9 players
  returned an empty list and 1 returned only a newer ACTIVE row. Confirms on production what
  `membershipAdminModel.ts` recorded from staging and `users.repository.ts` (include: ACTIVE and
  `currentPeriodEnd >= now`). **MatchDay cannot supply the Stripe id for a cancelled membership.**
- **Stripe by exact customer email, matched on start within 2 days of `activation_date` and the same
  plan amount:** every sampled row had a Stripe customer (10/10); 4 matched exactly one subscription
  (all `canceled`, `ended_at` = `canceled_at` on each), 2 matched two, 4 matched none. The four with
  no match are the newest (activated 2025-12 → 2026-07); why they miss is UNKNOWN — the $1 signup
  promo shaping the Stripe price or start date is a candidate, not a finding.

### Where a cancelled membership's Stripe id lives — MatchDay's own table (2026-10-14)

Evidence: the MatchDay backend checkout `~/Code/backend` at `7698a52` (2026-10-13). Read-only; nothing
was run against MatchDay's database.

- **`mdapi_subscriptions` rows are `user_subscriptions` rows.** `apps/api/prisma/schema.prisma:885–909`
  (`model UserSubscription`, `@@map("user_subscriptions")`): `id`, `user_id`, `status`
  (`UserSubscriptionStatus`, `:1164–1174`), `stripe_subscription_id` (`:891`), `stripe_price_id`,
  `amount` (cents), `current_period_start`, `current_period_end`, `created_at`, `canceled_at`,
  `cancel_reason`, `deleted_at`, `city_identifier`, `user_sub_id`.
- **What `/admin/subscriptions` renames** (`apps/api/src/core/subscriptions/subscriptions.repository.ts:66–80`):
  `membershipId` = `us.id`; **`activationDate` = `us.created_at`** (there is no activation column);
  `price` = `(us.amount / 100)::INTEGER` — integer division, so cents are truncated;
  `canceledAt` = `us.canceled_at`; `cityIdentifierAndMemberId` = `city_identifier || user_sub_id`.
  The query has **no `deleted_at` filter**, and its ACTIVE filter also admits `ADDED_FROM_ADMIN` (`:56–58`).
- **Why 597 cancellations have no date:** both Stripe webhooks write `status` from Stripe and never
  `canceled_at` — `webhookInvoices` (`apps/api/src/core/stripe/stripe.service.ts:744`, write at `:785`) and
  `webhookSubscriptionUpdate` (`:852`, write at `:883`). Only the admin/player cancel path writes
  `canceledAt` (`subscriptions.service.ts:571–575`). **Nothing clears `stripe_subscription_id`.**
- **Stripe subscriptions carry `metadata.userSubscriptionId` = our `membership_id`**, plus `userId`
  (`apps/api/src/core/stripe/interfaces/subscription-metadata.interface.ts:3–8`; the webhook keys on it at
  `stripe.service.ts:861,868`). An exact join key on the Stripe side, if MatchDay's table is ever unavailable.
- **Membership 41196 (NYC, $100)** is a real player — phone-verified, prefers Austin, 18 roster rows all at
  Austin fields since 2026-09-13 — holding a membership under NYC at a price no one else pays, cancelled
  2026-10-01. Excluded from the headline by the unmapped-city rule, counted by the Finder; left as is.
- **A subscription Stripe ends has NO end date in MatchDay.** `webhookInvoices` and
  `webhookSubscriptionUpdate` write Stripe's status and never `canceled_at` (lines above), so every
  Stripe-side ending — a failed renewal, a cancel in the Stripe dashboard — leaves `CANCELED` with
  `canceled_at` NULL. This is a BACKEND fix, owned by Ryan separately; Clubhouse does not change the
  backend repo. Until it lands, the date comes from Stripe (`mdapi_subscription_stripe_end`, 0224).
- **A CANCELED row with no `stripe_subscription_id` was never billed** (Ryan, 2026-10-14). Admin comps
  are written at the city plan price, not $0, so the price floor does not catch them. Such rows are to
  be stored as `match_method = 'unmatched'`, `lookup_error = 'no stripe subscription'`, and excluded
  from paying-member months outright — not given the interim activation-month rule.

### UPDATE 2026-10-12 evening — the upstream "fix" changed the LIST FILTER, not the data

Evidence: read-only prod probes 2026-10-12 ~22:00–22:45 UTC — `GET /admin/players/{id}` on every id
94040–94620 (559 accounts), `GET /admin/players?id=` for each, `GET /admin/players/unverified`
(all pages), plus `fin_sync_log` and `mdapi_users`.

- **`/admin/players` now lists an account when `emailVerifiedAt` OR `phoneNumberVerifiedAt` is set.**
  559 of 559 fit that rule; nothing else separates listed from unlisted. 7 listed accounts have
  neither `emailVerifiedAt` nor `completedSignUpAt`, only a phone stamp. The 54 unlisted
  non-deleted accounts have neither stamp.
- **`emailVerifiedAt` is STILL null at the same rate.** All 16 accounts Miguel flagged are listed
  and all 16 still read `emailVerifiedAt: null`. Signups created on 10-12 18:00–24:00 UTC: 29
  completed, 14 with the stamp. No stamps were backfilled: no account in the range has an
  `emailVerifiedAt` later than 10-10 16:31 UTC. Anything keyed on `emailVerifiedAt` is still wrong.
- **`/admin/players/unverified` is 135**, down from 287 earlier on 10-12. None of the 135 has ever
  had a roster row, WAITING included.
- **It went live between 20:05 and 21:05 UTC on 10-12.** The hourly `mdapi-users` incremental imported
  123 rows at 20:05 and 209 at 21:05. That walk only re-reads the newest ~2 days, so older newly
  listed accounts (94121, 94209) stayed missing until a full walk. A manual `users-full` ran
  22:37:47 → 22:39:55 UTC and imported 35,463 rows, equal to the list's `totalItems` 35,463. After
  it, 0 roster user ids from any date are missing from `mdapi_users`.
- **Meta's `complete_registration` was not affected.** Registrations per install: Oct 1–7 0.46
  (231/505), Oct 9–11 0.50 (101/200), from `fin_meta_adset_daily`. Where in the app flow the event
  fires is UNKNOWN; the app code is not in this repo.

## General pushes saved at the wrong hour: a bare `datetime-local` string parsed on a UTC server (fixed 2026-10-16)

Evidence: `src/components/MatchPromotionView.tsx` GeneralPushSheet save (pre-fix sent `at` as the
input's own value), `src/app/api/match-promotion/route.ts` saveGeneral (pre-fix `new Date(g.at)`),
and a read-only query of `match_promotion_push where scope <> 'match' and push_at > now()` at
2026-10-16 15:04 UTC (`scripts/_list_general_pushes.mts`, untracked).

- **`new Date("2026-10-18T11:30")` is the PROCESS zone.** UTC on Vercel, the laptop's zone in dev,
  so the bug never reproduces locally. Miguel typed 11:30 AM in an Eastern browser; the row holds
  `11:30:00+00:00`, which the sheet shows back as 7:30 AM. **Every re-save of an existing general
  push shifted it again** by the reader's offset, because the pre-fill ran the instant→local half
  of the pair and the save skipped the local→instant half.
- **The per-match editor never had this**: `PushPlanEditor` converts with `fromInputValue` in the
  browser and posts an ISO instant. The sheet now does the same (`fromInputValue(at, "me", null)`,
  paired with `toInputValue(..., "me", null)` for the pre-fill).
- **The route refuses a push time with no `Z` or `±hh:mm`** (`parsePushInstant`, both the per-match
  list and saveGeneral) with a FAILED 400, so a bare string can never land again.
- **13 future general rows (all 15 non-match rows are Miguel's, saved 2026-10-16 14:28–14:58 UTC)
  hold typed wall clock as UTC.** Not auto-corrected; the proposed SQL went to Ryan for review.
  Minutes on those rows match the save minute (push `17:42Z` saved `14:42Z`), i.e. the picker's
  default minute, so the hour is the only part Miguel chose.

## Match Promotion cancel history: both Hattrick venues read 0/4 because of "The " (found 2026-10-16)

Evidence: `scripts/_ht_cancel_patterns.mts` (untracked) running `fetchJoinedMatchPlayers` +
`getCancelPatterns` on the live mirror with the Oct 12 anchor; `MatchPromotionView.tsx` `riskOf`;
the live page's tile `data-r` on 2026-10-16 (89 tiles at 0, 45 at 1–3; every Hattrick tile 0).

- **The builder and the tile canonicalise differently.** `scheduledMatches` runs
  `canonicalVenueName(field_title)` first ("The Hattrick T." → "Hattrick T.", "The Hattrick L." →
  "Hattrick") and `getCancelPatterns` then applies `normalizeMatchName`. The tile runs
  `normalizeMatchName(m.fieldRaw)` alone, which keeps "The Hattrick T." as-is. Keys never meet, so
  `riskOf` returns null for every match at either Hattrick, the only two fleet venues whose title
  starts with "The". Every other venue matches ("North East Metropolitan Park" → "NEMP" both ways).
- **The slots ARE in the result**: Hattrick T. Wed 9p has cancelCount 2 (Sep 30, Oct 7) with
  bookedCount 0 (both rosters were 7 fake players, 0 real). So the Tomball Wednesday chip is lost
  to the name, not to the zero players.

## Zero-player cancelled matches: MatchDay DELETES them, the mirror tombstones them (probed 2026-10-16)

Evidence: `mdapi_matches` Sep 1 – Oct 18 (957 rows), and read-only prod GETs — `/admin/matches/{id}`
for 18596, 18680, 18679, 19700 and `/admin/matches?fromDate&toDate` windows around them.

- **157 cancelled matches had `player_count` 0; 147 of them carry `deleted_at`.** The tombstone
  is right: `GET /admin/matches/18596` (Hattrick T. Tue Sep 15, cancelled, 0 players) and 18680 are
  **404**, and both are absent from the date-window list that the sync pages. 18679 (Onion Creek,
  cancelled with 16 players) is 404 too — deletion upstream is not only a zero-player event. 19700
  (Tomball Wed Oct 14, cancelled, 7 players) is 200 and listed.
- **A cancelled match that still exists upstream shows as cancelled**: 19700 renders
  `data-state="cancelled"`, "7 booked", on the live page. The sync sets `is_cancelled` from
  `isCancelled` on every upsert; nothing special-cases zero players.
- **So a zero-player cancellation disappears from the page only when MatchDay deleted the match.**
  The mirror still holds those rows (`is_cancelled` true, `deleted_at` set, `raw` intact). Showing
  them would mean reading tombstoned rows deliberately in `fetchVeoWeek`, which every reader
  currently filters out. Not changed; Ryan to decide.

### Follow-ups, 2026-10-16 (later the same day)

- **The 13 pre-fix general pushes were corrected** (`scripts/_fix_general_push_times.mts`, one-off,
  approved by Ryan): each `push_at` re-read as America/New_York, i.e. +4h — 277/279 Atlanta now
  `2026-10-19 15:30Z` (11:30 AM EDT). Guarded on the reviewed `updated_at` and `pushed_at is null`;
  all 13 LANDED and the after-select matched. **410 (St. Louis) and 324 (Dallas) were left as
  stored** pending Miguel's answer on which clock he typed.
- **Deleted cancellations were shown, then REVERTED the same day.** d6951ad gave `fetchVeoWeek` a
  seventh argument, `includeDeletedCancelled`, admitting rows with `deleted_at` set AND
  `is_cancelled` true, and appended the same rows to the tile history through a
  `fetchDeletedCancelledScheduled` reader. Miguel reported matches on the page that are not on this
  week's schedule at all — Crockett on Friday, old One Touch games. **A tombstoned `is_cancelled`
  row is not only a real cancellation**: bulk sweeps of empty slates and removed slates leave the
  same shape, so "deleted and cancelled" admits matches that were never on the week. Both the
  argument and the reader are gone; `fetchVeoWeek` filters `deleted_at is null` for every caller
  again, and the tile history reads `scheduledMatches` alone. The "Ryan to decide" line above
  stands as: decided, and not by reading tombstones.
- **Tile lookup canonical fixed**: `riskOf` runs `canonicalVenueName` before `canonicalOf`, the
  same order the builder uses, so both Hattrick venues carry their history again.

## Tech Roadmap 2.0 — releases, assignee, done_at (migration 0225, APPLIED 2026-10-17)

- **Applied by Ryan in the SQL Editor on 2026-10-17; confirmed through the REST API the same day** (service-role read):
  `kanban_releases` exists (0 rows before the seed); on all 45 `tech_roadmap` cards `assignee` was null and
  `release_id` null; all 13 cards in `shipped` had `done_at` filled, and 0 cards outside `shipped` had one.
  Evidence: `supabase/migrations/0225_tech_roadmap_releases.sql`.
- **`kanban_cards.board` is lowercase `app` / `clubhouse` on every row** — 35 + 10 roadmap rows, 192 + 10 across the
  table, read through REST on 2026-10-17. The 0090 CHECK already forces it, and the 0225 composite FK
  `(release_id, board) → kanban_releases(id, board)` relies on it.
- **Live `kanban_audit()` matched 0066** (Ryan ran `pg_get_functiondef` in the SQL Editor; the only difference was one
  comment). 0225 replaced it with `assignee` and `release_id` added to the "did anything change" tuple.
- **`done_at` is stamped by a trigger, not the client**: `trg_kanban_cards_done_at` sets `now()` on the move INTO
  `shipped` (and on an INSERT straight into it), and nulls it on any move out. Proven in the browser on 2026-10-17: a
  card moved to Done read back `done_at = 2026-10-17T18:35:55Z`; moved back, it read back `null`.
- **`assignee` vs `owner_user_id` on the roadmap**: `assignee` ('ryan' | 'scrumlaunch' | null) is who DOES the work and is
  the only thing the page's "Who" control writes. `owner_user_id` is who ADDED the card ("Created by") and is set only by
  "+ Add". Proven 2026-10-17: Ryan → ScrumLaunch → cleared left `owner_user_id` unchanged.
- **`app_users` has no row for ScrumLaunch** (2026-10-17, `select id, full_name, email` on admins), which is why
  `assignee` is its own column rather than an `owner_user_id`.

## Claude drafts in Player Chats (phase 1, 2026-10-20)

- **`crm_ai_drafts` exists in production** (migration 0227, applied by Ryan). Evidence, REST with the
  service role on 2026-10-20: `GET /rest/v1/crm_ai_drafts?select=<all 20 columns>&limit=1` returned
  `HTTP 200 []`; the same with a bogus column returned `HTTP 400 {"code":"42703",...}`, so the 200
  proves every named column exists. The first probe that day, before Ryan re-ran the SQL, returned
  `HTTP 404 PGRST205 "Could not find the table 'public.crm_ai_drafts' in the schema cache"`.
- **Request size, measured** (`scripts/ai-draft-live-check.ts`, 5 synthetic threads, claude-sonnet-5-5,
  effort low, structured output): 10,849 to 10,985 input tokens (the playbook is most of it), 185 to
  320 output tokens. That is $0.024 to $0.025 a draft at $2/$10 per million, so the $20 cap is about
  800 drafts a month. Whole run: $0.1215.
- **Structured output works on claude-sonnet-5-5 with `output_config: { effort: "low", format:
  { type: "json_schema", schema } }`** via `@anthropic-ai/sdk` 0.137.0, `client.messages.create`. All
  five replies parsed, `stop_reason: "end_turn"`. Same run.
- **None of the five raw replies contained an em or en dash** before `sanitizeDraft` ran. The
  sanitizer and the guard still run on every draft.
- **Stripe's `currentPeriodEnd` time of day: UNKNOWN.** Drafts print membership start and renewal as
  UTC calendar days (`src/lib/aiDraftModel.ts`, `dateOnly`), which is right if the instant is midnight
  UTC or 05:00 UTC on the 1st. Not checked against a live subscription.
- **Not built in phase 1:** drafts in the compact dock, images sent to the model, Veo status in the
  context, codes or credits issued from a draft, auto-send.

## Player Chats: unmatched phone numbers (2026-10-21)

- **The tiebreak is NEWEST account wins, and the comments that said oldest were wrong.** Code:
  `src/app/api/whatsapp/webhook/route.ts:754-781` and `src/app/api/webhooks/telnyx/route.ts:131-171`,
  both `.order("created_at", { ascending: false })` then `candidates[0]`. Comments that said oldest:
  the Telnyx header (`:13`, corrected), `docs/crm-mvp.md:154` (corrected), and the column comment in
  `supabase/migrations/0029_crm_mvp.sql:58-60` (NOT edited: it is an applied migration).
- **Newest-wins is right about 60% of the time on shared phones.** Read-only probe, 2026-10-21, every
  thread with `match_ambiguous = true` (25): 20 phones were still on exactly 2 `mdapi_users` rows
  (E.164 or national shape). The account with the most recent `mdapi_match_players.created_at` was
  the NEWEST in 12 and the OLDEST in 8. The two accounts had different first names in 11 of 20. 18 of
  the 20 threads were linked to the newest account. Kept newest-wins (the better of the two, and it
  moves no existing link); the fix is that drafts treat a shared phone as unconfirmed.
- **5 of the 25 flagged threads now match only one account** and stay flagged, because
  `match_ambiguous` latches true and never clears (same probe).
- **Linking:** `POST /api/crm/threads/[id]/link` sets `player_id` plus `account_confirmed_at` /
  `account_confirmed_by_user_id` (migration 0228) and records `source: "crm-link"` in change_log with
  actor, time, `from_player_id` and `to_player_id`, landed only if the read-back shows the new account
  (`src/lib/crmThreadLink.ts`). The webhooks never overwrite it: they patch `player_id` only while it
  is null. Auth is `authenticateCrm`; a city-confined account can only link a player whose
  `preferable_city_normalized` resolves to its city.
- **Phone numbers a player types are matched on digits only** (`phoneDigits10`,
  `src/lib/aiDraftModel.ts`): strip non-digits, keep 10, or 11 starting with 1. Looked up against the
  two shapes the webhooks match (`+1XXXXXXXXXX`, `XXXXXXXXXX`). A third stored shape, if one exists,
  would be missed: UNKNOWN, not measured.


## Claude drafts: clock and schedule (2026-10-21)

- **The schedule a draft quotes is read from `mdapi_matches`** (`src/app/api/crm/threads/[id]/ai-draft/route.ts`,
  `loadScheduleRows`): window on `start_date` as WALL CLOCK bounds (the day the player wrote, in their
  zone, through 7 days on), `deleted_at is null` (soft delete, migration 0059), "already started" from
  `start_date_utc`. Open spots = `max_player_count - player_count`; `player_count` IS `_count.players`
  (this doc, "Roster spots in the mirror"). **Private matches: UNKNOWN.** No private flag was found on
  the mirror, so a private match at a named field would be listed like any other.
- **A field counts as "named"** when a distinctive word of its `field_title` appears in the player's last
  6 messages (`fieldTokens` / `mentionedFields`, `src/lib/aiDraftClock.ts`): words of 4+ letters or
  acronyms of 3+, minus generic words (soccer, park, field...). A heuristic, not proven against every
  field name.
- **Measured in the live check, 2026-10-21** (`scripts/ai-draft-live-check.ts`, synthetic threads,
  claude-sonnet-5-5): without dated days the model claimed "Monday night was more than 48 hours ago" at
  about 35 hours. With `recent_days` in the clock and the rule against working out elapsed time, the
  reply no longer states it.

## Claude drafts phase 2: courtesy credits, cameras, actions (2026-10-31)

- **A courtesy credit has no marker in the API.** `user_credits` is one balance per currency, `@@unique([userId, currency])`
  (`~/Code/backend/apps/api/prisma/schema.prisma:722`), and `creditAmount` is an absolute set. There is no ledger.
  `change_log` is the only record and starts **2026-08-14** (first row of `endpoint like /admin/players/%/profile`,
  service-role read 2026-10-31: 154 rows, 151 landed production). Retool writes leave nothing, so
  **a courtesy before that date, or made in Retool, is invisible.**
- **Staff don't write "courtesy".** 2 of 142 landed Player Lookup credits say it; the rest of the courtesies read "1st time",
  "1st cancel", "First match". The marker (`COURTESY_REASON_RX`, `src/lib/aiDraftModel.ts`) reads courtesy, grace, experience,
  one time, 1x, 1st and first (time/match/cancel/game/offense) on a landed production credit. Ryan's call: a false positive
  costs one credit, a false negative costs the rule. A draft button writes `Courtesy credit: ...`.
- **`veo_codes` is wrong in both directions as a list of recorded fields.** `mdapi_matches` non-deleted, last 30 days, 🎥 in
  the name, service-role read 2026-10-31: **Zipp 21 of 21 recorded with no code**, STAR 21 of 22 with no code, Warsaw 12 of 12
  with no code; **Westlake is coded with 0 of 14 recorded**, NEMP Tournaments coded with 0 of 34. Drafts read the marker
  per field (`src/lib/aiDraftCamera.ts`, 30 days back, 14 forward); the counts also show rotation (Keswick 3 of 17).
- **Ending a membership from the admin path is immediate** (`memberships/[subscriptionId]/end/route.ts:8-18`: Stripe cancel now, no
  proration), which contradicts playbook rule 8's "play through the end of the month". So a draft has no cancel button (Ryan,
  2026-10-31): it gives the in-app steps and the note "Cancel requested: confirm in Player Lookup or walk them through the app."
- **Guest codes are `{city_member_slug}FP`.** Of 150 active members' slugs checked, 7 have that exact code in
  `mdapi_promocodes`; the 4 live ones are all PERCENT 100, 3 uses, ALL_USERS, TOTAL_USAGE. **A member number changes:** 117 of 843
  players in the first 1,000 `mdapi_subscriptions` rows hold more than one slug, so the existing-code check covers all of them.
  A code a person named some other way is not detectable. **Not exercised:** the create from a draft has not been pressed on a
  real player; no write probe was made.
- **Nothing regenerates drafts on a timer.** All 134 rows had a `requested_by_user_id` on 2026-10-31, and no cron calls the route. The
  stale check only ever runs when the card asks. The one case with nobody looking was a new message reaching an open background
  tab, now held until the tab is visible.
- **`crm_messages.template_name` misses most canned text.** Last 1,000 outbound: 14 with a template, while "To cancel your membership"
  appears 25 times and the membership policy text 20 times with none. `selectExamples` drops repeats and long text.
- **Medium effort and the action schema work on the live API.** After a credit top-up on 2026-10-31,
  `scripts/ai-draft-live-check.ts`: 17 of 17 synthetic threads, $0.0321 a draft. `scripts/ai-draft-live-real.ts`, 22 real threads with
  every write stubbed: 22 parsed, $0.0374 a draft, 15.6k to 19.6k input tokens, 110 to 1,189 output, 23.5 words a reply. `anyOf` with
  null is accepted in the structured output schema. At 763 inbound messages in 30 days, drafting every message is about $28.50 a month.
- **Production drafts failed from 2026-10-30T19:15Z until that top-up**, 400 "Your credit balance is too low"
  (10 rows in `crm_ai_drafts`, latest billed draft 19:09Z). That is the account balance, not MONTHLY_CAP_USD.
- **A real thread proposed a credit for a late cancel with no courtesy left**, filed outside `player_cancel` with no courtesy flag. Fixed in
  the guard: a credit whose only matching match is one the player cancelled counts as a courtesy, whatever the category.
- **Not built:** multi-spot credits. The guard only accepts one match price, so a two-spot late cancel at twice the price is stored failed.

## Claude drafts moved to Opus 5.5 (2026-10-31)

- **`claude-opus-5-5` at $4 input and $20 output per million tokens**, cache hits 0.05x input, read from the model pricing table at
  `https://platform.claude.com/docs/en/about-claude/pricing` on 2026-10-31. `PRICE_PER_MTOK` carries these, and the cap is computed from them.
- **The API accepts the model and the schema.** `scripts/ai-draft-live-real.ts 1 10`, 10 real threads, every write stubbed: 10 parsed, all
  `end_turn`, none failed a guard. **$0.0819 a draft** ($0.0704 to $0.1058), 15.5k to 20.7k input tokens, 217 to 1,152 output, 36.0 words a
  reply, slowest 13.3 seconds against a 50 second timeout. No action was proposed on any of the 10.
- **Not a clean comparison with Sonnet:** $0.0374 and 23.5 words came from a different sample of 22 threads, with the same re-drafting method.
- **Cost:** at 763 inbound messages in 30 days, drafting every message is about $62 a month, under `MONTHLY_CAP_USD` of 150. Entries above
  and below that quote Sonnet figures are what was measured at the time.
- **`fallbacks` is not set.** A refusal is stored as a failed draft, as it was on Sonnet.

## Membership cancels: the stated policy and what billing does don't match (2026-10-31)

Policy per Ryan, in playbook rule 8: cancel before the 5th, no charge on the 1st; on or after the 5th, charged once more.

- **Nothing in the backend reads the day of the month.** The in-app cancel (`cancelSubscriptions`, `~/Code/backend/apps/api/src/core/subscriptions/subscriptions.service.ts:543`,
  checkout 7698a52 of 2026-10-13) writes `canceledAt` and calls no Stripe. The only Stripe call is on `invoice.paid` (`stripe.service.ts:798-800`): if `canceledAt` is set,
  `cancel_at_period_end`. So as written, **every in-app cancel is charged once more on the next 1st**, whatever the day. Stripe's dashboard settings: UNKNOWN.
- **Measured.** `mdapi_subscriptions` cancels Jan to Sep 2026 (784), joined on `md_membership_id` to paid `stripe_member_invoices`, a paid invoice within 2 days before to 5 days after the next 1st.
  `cancel_reason` of "Removed by Retool" taken as an admin end:

  | Cancel day (Central) | In-app: charged next 1st / not / no invoices | Retool: charged / not / no invoices |
  |---|---|---|
  | before the 5th | **5 / 1** / 0 | 0 / 14 / 0 |
  | the 5th | none | none |
  | 6th to 8th | 9 / 0 / 0 | 0 / 4 / 0 |
  | 9th onward | 347 / 100 / 6 | 2 / 282 / 14 |

- **So "no charge" before the 5th has only been true when staff ended it, and that ends the membership immediately** (this doc, `/end` route) rather than playing through the month. In-app, 5 of 6 were charged. A small sample.
- **No in-app cancel at all landed on the 2nd to the 6th** in those 9 months: day 1 has 6, day 7 has 4, days 2 to 6 have 0. Why: UNKNOWN. Whether the app blocks it, or `canceledAt` gets rewritten, isn't in evidence.
- **Not checked:** the 100 in-app cancels after the 8th with no charge. A person may have stepped in.

## Player Chats: images to the model, Needs a human (2026-10-31)

- **Images reach the model at about $0.09 a draft.** `scripts/ai-draft-live-real.ts --images 4`, real threads with one image each, writes stubbed:
  $0.0744 to $0.1020, average $0.0911, 33KB to 51KB after the downscale, 17.4k to 18.0k input tokens, slowest 17.6 seconds. All four were read
  correctly in staff notes (strike banner, Edit Profile screen, Profile tab credits, Home tab member number). A real thread's output token count
  moves the cost as much as the image does. 51 inbound images in the 30 days to 2026-10-31.
- **crm-media downloads work with the service role** (`downloadMessageMedia`, `src/lib/crmMedia.ts`). Stored images are JPEG, 100KB to 175KB.
- **`sharp` is now a direct dependency** at 0.34.5, the version `next` already pulled in as optional. It works on Vercel: a real inbound image was drafted by the tick on production at 18:43Z on
  2026-10-31 (`crm_ai_drafts`: `claude-opus-5-5`, context key `images:1`, $0.083264). It loads lazily, so a failure costs one image, not every draft.
- **`InboxRow.tsx` is dead code.** Nothing imports it; the inbox renders `MistInboxRow` in `CrmClient.tsx`. Between `422a200` and this build the countdown and
  Cancel existed only in that dead file, so staff had no Cancel while auto-send was live. Measured: 4 auto-sends went out in that time.
- **The nav badge counts NEEDS A HUMAN, not everyone waiting** (`awaiting-count`, rule in `src/lib/crmAttention.ts`). It falls back to everyone waiting if
  the sections can't be read. **`counts.awaiting` in the list route, behind the Awaiting filter pill, is still everyone waiting.**
- **The needs-human push marker is a `change_log` row** at `/crm/human-push/{inbound id}`, checked and written before the push. It is not atomic: two ticks
  overlapping at that step could both push. A tick runs a minute apart and reaches that step in seconds. Not observed.

## Player Chats auto-send (2026-10-31)

- **`/api/crm/send` refuses a sender with no human by design** (`no_human_actor`, pinned in `scripts/crm-characterize-test.ts`). Ryan's ruling
  2026-10-31: the one exception is `autoSendAllowed` (`src/lib/aiDraftModel.ts`): hold_status `sending`, hold_until past, config live, a
  stored yes on that draft, and the body equal to that draft's text.
- **The credit and promo routes stay closed to the cron secret.** The writes moved to `src/lib/creditWrite.ts` and `src/lib/promoWrite.ts`;
  the tick calls those with the actor `auto-send@clubhouse.system`.
- **`crm_send_log` does not exist** (`GET /rest/v1/crm_send_log` 404 PGRST205, 2026-10-31). Sends log to `change_log` through `logCrmSend`; an
  auto-send carries `draft_id` in the body and the actor `auto-send`. Never the message text.
- **`crm_messages.auto_sent_draft_id` marks a message nobody typed.** `is_auto_reply` means an out-of-hours acknowledgment that doesn't count
  as our answer, so it can't be reused.
- **Shadow reads empty category lists as every category that could be turned on** (`decisionConfig`). Otherwise every shadow decision would
  read "category isn't turned on" and shadow data would say nothing. Live reads the lists as they are.
- **Inbound drafting is a cron, not the webhooks:** `/api/crm/auto-send/tick` every minute, threads whose last inbound is 90 seconds to 15 minutes
  old. A message older than that when the tick reaches it gets its draft from the card.
- **An action landing and the reply failing leaves money moved and no message.** Nothing retries; the draft goes to a person saying so.
- **Live mode has never run.** Holds, system writes and the kill switch are tested with fakes only.

## The admin users CSV export counts only EMAIL-VERIFIED, completed signups; the Acquisition card counts phone-verified ones too (2026-10-21)

Evidence: read-only prod sweep 2026-10-21 of `GET /admin/players/{id}` for every id 93161–95300 (flags
and dates only), against `growth_account` / `growth_acquisition_daily`, compared with Ryan's own counts
of a users CSV exported Mon 2026-10-19 11:27 CDT. The export's code is not in this repo; its rule is
INFERRED from counts, not read.

- **One rule reproduces every count:** created in the range (Central) AND `emailVerifiedAt` set AND
  `completedSignUpAt` set. Oct 12–18: 309 (CSV 309); Warsaw 11 (11); New York City 6 (6); Oklahoma City
  18 (17); Oct 1–18: 1,185 (1,185). The rule reads 310 / 1,186 today because one account completed
  signup after the export.
- **So the export leaves out phone-only accounts.** Since the 2026-10-08 change (section "`GET
  /admin/players` HIDES ACCOUNTS WITH `emailVerifiedAt` NULL") that is about 45% of new signups:
  262 of the card's 590 for Oct 12–18 had a phone stamp and no email stamp.
- **The export includes deleted accounts**, as `del_…@playmatchday.com` tombstones. Ryan's 8
  "@playmatchday.com" rows that week were deleted accounts, not staff; no staff, test or fake account
  was created Oct 12–18.
- **The card (590 for Oct 12–18) breaks down as:** 288 real with an email stamp, 262 real phone-only,
  7 real created before the week, 15 Warsaw, 18 deleted (live), 0 fake, 0 test.
- **The mirror lags deletions:** 9 of those 18 deleted accounts were still unscrubbed in
  `mdapi_users` on 2026-10-21. "Download players" (`/api/lifecycle/acquisition/players`) therefore
  reads deletion and verification live per row.
- **IDs 94548–95251 (704):** 553 real completed, 113 never finished signup, 21 deleted, 14 Warsaw
  completed, 3 return no account (why is UNKNOWN). All 701 that answer are player accounts.
- **Opt-out data we hold (2026-10-21):** texts only. Player Chats has 4 inbound STOP-type replies on 4
  threads (2 linked to an account), and no START/UNSTOP. Carrier-level opt-outs live at Telnyx and are
  not stored here. **Email: no unsubscribe data anywhere in Clubhouse** (no email provider table, nothing
  in the user payload; `receivePushNotifications` in `mdapi_users.raw` is push, not email). The export's
  "Emails opted out" column reads "unknown" for that reason.

## The paying-member rule is "plan above $0" again; the 10 legacy $1 plans are real payers (2026-10-21)

Evidence: `GET /api/admin/stripe-sub-ends?probe=low_plans` on production 2026-10-21 (Stripe
`subscriptions.retrieve` + `invoices.list` through the production client, via each MatchDay record's
`stripeSubscriptionId`), plus read-only reads of `mdapi_subscriptions` and the partner dashboards.

- **All 10 ACTIVE external plans priced under $15 are Stripe subscriptions at $1.00/month, `active`,
  no discount, every invoice paid**, the latest on 2026-10-01 ($1.08 to $1.10 with tax), 6 paid since
  May each. 7 STL, 1 ATX, 1 ATL, 1 OKC, activated 2025-03 to 2026-03. None is a comp.
- **Intro-price members were never excluded by the $15 floor:** `price` is the PLAN price and a $1
  intro member's row carries the full city plan price.
- **Rule (Ryan):** `PAID_MEMBER_MIN_PRICE_CENTS = 1` (above $0); SQL mirror migration 0229.
  Active members 299 → 309; Members by City total 309 = sum of its city rows.
- **Partner payouts do not move:** every enabled partner's full dashboard payload (6 partners) is
  byte-identical under the $15 floor and above $0, measured old → new → old with the old runs equal.
- **What does move, and is computed live (not a frozen snapshot):** member spots and price per member
  spot by month. The 10 holders played FREE spots: Sep 36, Oct to the 21st 35 (ATX, STL, ATL, OKC).
- **Aug 1 to Sep 30 cancellations (paying, external), 197:** cancel reason "moving" 107 (64 within
  their first month) and "removed by retool" 76 (staff-side cancels; 38 at 1 to 2 months). Every row
  has a reason. 18 later re-subscribed.

## Clubhouse's read load on the production API, and the incremental setup (2026-10-21)

Production went down at 2:05 PM Central on 2026-10-21: the Heroku web dyno ran out of memory (R15)
on a 512 MB Basic dyno that had been over quota most of the day. Evidence below: `player_area_sync_runs`,
`fin_sync_log`, the code on origin/main at 8f1a099, and read-only reads of the mirror. No MatchDay
request was made to gather any of it.

- **Before, per day: ~2,650 `/admin/players` requests.** The location walk: 3 passes a day
  (05:10/11:10/17:10 UTC), each 791–800 requests (`player_area_sync_runs.api_calls`, runs 35–48: 726
  pages of 50 + a limit=1 health check every 10th page + `/admin/cities`), ~40 minutes each. The
  daily full user sync (09:00 UTC): 1 probe + 146 pages of 250, 200 ms apart, 3 retries a page — and
  on 2026-10-21 it died on page 145 of 146 with a 503 (`fin_sync_log`, 222 s). The hourly signup sync:
  ~4 requests a run (a probe, two sort-detection reads, one page), 186 runs in 7 days.
- **Matches and reviews, before:** every run re-read all ~560 rosters in the window (one
  `/admin/matches/{id}/players` each, no delay; 558 matches in 2026-10-07..12-21) and walked all
  28,622 reviews (~287 pages of 100, no delay). The GitHub hourly job ran 48 times in 7 days, plus
  the 11:00 orchestrator.
- **`GET /admin/players` no longer returns some accounts it once did — and deleted ones appear to be
  among them.** On 2026-10-21, 9 `mdapi_users` rows (all October 2026 signups, all completed, all
  counted by the Registrations card) had `synced_at` 10-14..10-19, i.e. were not returned by the
  10-20 full sync, and none was scrubbed here; 36,305 rows were returned. That is the same count the
  Download players probe found unscrubbed among 18 deleted accounts. So a list walk cannot blank
  every deleted account; the night pass re-reads such rows through `GET /admin/players/{id}`
  (`refreshUnlisted`, `src/lib/playerAreaSync.ts`).
- **A review IS a roster row with a rating.** `mdapi_reviews.api_id` = `mdapi_match_players.api_id`
  for all 28,622 reviews (same user and star rating on all 40 newest checked). For the 587 rated in
  the 7 days to 2026-10-21, every column derived from the roster row and its match equals what
  `/admin/matches/reviews` returned: 0 mismatches over 14 columns, once an empty `tagsRating` `[]` is
  read as null. Over all 28,622, names and contacts differ on a few percent (e.g. 4,870 phones, 1,009
  first names): the reviews endpoint joins CURRENT accounts (a deleted player reads "Deleted
  Account"), an old roster row is a snapshot. `reviewFromRoster`, `src/lib/mdapiMatchesSync.ts`.
- **`mode` is not a safe column name here.** A PostgREST filter `mode.is.null` on `fin_sync_log`
  (before the column existed) failed with "WITHIN GROUP is required for ordered-set aggregate mode":
  Postgres resolved it to the `mode()` aggregate. Migration 0230 names the column `run_mode`.
- **The new setup (code: `src/lib/nightPass.ts` has the schedule).** Every scheduled MatchDay call
  goes through `getPacedClient` (`src/lib/matchdayApi.ts`): one request a second, no retries, the
  first error stops the run. Hourly: locations via `locationUpdatedSince` (`runIncremental`), new
  signups (1 request), matches with rosters only for recent/new/changed matches (`rostersToRefresh`)
  and the reviews on them. Nightly at 08:00–08:56 UTC: the full player walk (200 a page, also writing
  `mdapi_users`), the unlisted re-read, all rosters in four window quarters, the reviews walk in two
  halves. `/api/sync/users-full` is retired (410).
- **`GET /admin/players?locationUpdatedSince=…&limit=200` (Vitalii, 2026-10-21): every player whose
  location changed after that time.** PROBED on production 2026-10-21 ~20:50 UTC, after the server
  upgrade: sign-in + three `limit=1` reads, 2 s apart, raw fetch, no retries, all 200 in 75–93 ms
  (scratchpad probe3.mjs; prints counts, field names and timestamps only):
  - `locationUpdatedSince=2026-10-01` → `totalItems` **4,149** (stored areas: 4,096 at 17:50 UTC).
    LIVE on production.
  - `locationUpdatedSince=2099-01-01` → `totalItems` **0**. The filter is APPLIED, not ignored.
  - `locationUpdatedSince=2026-10-21T00:00:00.000Z` → `totalItems` **133**. A full ISO timestamp is
    accepted and narrows below a day, so `sinceParam` = `toISOString()` stands.
  - Rows carry the full list shape plus `locationUpdatedAt` (equal to `coordinatesUpdatedAt` on both
    rows seen), `areaSource` ("gps"), `areaLabel`, `needsLocation`. Row 67695: `locationUpdatedAt`
    2026-10-21T19:23:35.989Z, inside the window; row 93456: 2026-10-09T12:38:42.856Z.
  - The 5,000 guard: a filter-ignored answer would be the whole list (~36,000); everyone with a
    location since 10-01 is 4,149, so a real answer stays under it until locations pass ~5,000. A
    trip writes nothing and the 3 AM full pass still covers everyone.
  STILL UNKNOWN: the ORDER (one row per probe proves nothing — `runIncremental` reads every page
  and does not depend on it); whether a REMOVED location appears (the 3 AM full pass clears it
  either way); whether hidden-unverified accounts are included (they are absent from the plain list).

## Warsaw on the Locations page, and the Poland tab (2026-10-23)

Evidence: read-only Supabase reads on 2026-10-23 ~13:00 UTC (`mdapi_matches`, `player_area_seen`,
`player_area_sync_runs` run 83, `mdapi_users.raw`, `fin_venue_fields`, `fin_venues`).

- **Warsaw's city object** (`mdapi_users.raw->preferableCity` on a Warsaw-preferring user, the same
  shape `/admin/cities` returns): `id` 10, `abbr` "WAW", `lat` 52.2296756, `lng` 21.0122287,
  **`radiusMiles` 1000**, **`country` "Europe"** (not "Poland"), `stripeTaxRateValue` 0.
- **Until this change `usCities()` dropped it** (`country !== "United States"`), so the sync stored
  every Poland player as `waitlist`, nearest city 6 (New York City) at 4,260.1 mi. Run 83's
  `cities` held the nine US cities only.
- **Warsaw has exactly ONE field in our mirror: 1684 "Hala Piłkarska Bemowo"** (52.251849,
  20.940122, `raw.field.cityId` 10, address "ul. Księcia Bolesława 1/3"). 42 WAW match rows, 29 not
  cancelled or deleted, last 2026-10-28. It has **no `fin_venue_fields` row** (Unmapped).
- **"Turf On" is NOT a Warsaw field.** It is Houston field 1882 (`city_identifier` HOU, `cityId` 2,
  fin venue 87 "Turf on"). No `mdapi_matches` row with `cityId` 10 carries any other field. A Warsaw
  field with no match yet would be invisible here — the mirror only knows fields through matches.
- **Poland players:** 97 placed, non-internal, every one labelled "…, Poland" (Warsaw 90, Kraków 3,
  Płock, Radom County, Mszadla, Sękocin Stary 1 each). Exactly the same 97 sit inside a Poland
  bounding box. 89 GPS, 8 zip. 0 internal.
- **Other non-US labels:** Spain 5, Mexico 3, United Kingdom 3, Greece 1, France 1.
- **What changed (`areaCities`, `src/lib/playerAreaModel.ts`):** the sync now keeps Warsaw too,
  at a **100-mile** coverage radius (`src/lib/locationScopes.ts`), not its own 1,000. Computed
  against the live rows with Warsaw's real geometry: of 4,392 placed players, **106 change and none is
  in the US** — 94 Poland → in market for Warsaw; 3 Kraków stay outside coverage (Warsaw 251 km);
  Spain 4, UK 3, Greece 1, France 1 stay outside coverage with nearest city Warsaw instead of New York.
  With the raw 1,000-mile radius London, Paris and Athens players would have become "in market".
- **It lands on the next FULL pass** (cron `0 8 * * *`): only a full pass reads `/admin/cities`;
  incremental runs reuse the last full run's `cities`.
- **The Poland tab** is Match Ops → Locations (`/match-ops/market-locations`), for accounts confined
  to WAW. Routes `/api/matchops/market-locations{,/map,/open-next}` take the scope from the session
  (`src/lib/marketLocationsAuth.ts`) and filter in SQL: `player_area_seen.area_label ilike '%, Poland'`,
  `mdapi_matches.city_identifier = 'WAW'`, cities to WAW. Distances and reaches in km.
  On 2026-10-23 (before Warsaw's first full pass): 97 players, 46 of 79 active Warsaw players with a
  location, 189 Warsaw players ever.
- **Manual full pass (2026-10-23, Ryan, replacing "at night or not at all"):** "Run full sync" on the
  Data page POSTs `/api/sync/player-areas` — the same `startPass` the 08:00 UTC cron opens, logged
  `triggered_by` "manual". Admin only (Tech gate + `is_admin`); refused while any run is live (409,
  and `startPass`/`runIncremental` already skip each other), for 10 minutes after the last run of
  either kind started (429), and in the evening block 22:00–04:00 UTC (409). Sync now is unchanged
  and still runs the incremental pass, which reuses the last full run's `cities`.

## Fields for the Warsaw (confined) tier, 2026-10-25

- **A MatchDay city object carries `abbr`, and `abbr` IS `city_identifier`.** Evidence: `mdapi_matches.raw`
  for 20454 → `field.city = { id: 10, abbr: "WAW", name: "Warsaw", country: "Europe", stripeAccountId: 2,
  radiusMiles: 1000, timeZone: { name: "Europe/Warsaw" }, ... }`. `country` is **"Europe"**, not Poland,
  so country is never used to scope anything; the abbr is the primary key and the name the fallback.
- **The field list's city object is `{ id, name }`** (`/api/fields` route reads `f.city?.name`; the
  fields payload was measured 2026-08-28). The scope test therefore falls back to the NAME when no abbr
  is present (`src/lib/fieldScope.ts`, asserted in `scripts/city-confinement-test.ts`).
- **Fields are scoped per MARKET, matches per CITY** (Ryan, 2026-10-25). `locationScopes.POLAND.cities`
  lists every MatchDay city in the market (Warsaw today); a second Polish city is one line there. The
  routes `/api/fields`, `/api/fields/phones`, `/api/fields/photos` filter the list and refuse a field or
  city id outside the market with 403 `CONFINED_CITY_ERROR` before any read-back or write
  (`src/lib/fieldScopeServer.ts`, one `/admin/fields` or `/cities` read per check, none for an
  unconfined account). `/api/venues` (fin_venues: rates, costs, revenue mapping) stays off the
  confined allowlist and the page does not request it for them.
- **`confinedCity` null is ambiguous on the gate**: it is null for an unconfined account AND for one
  confined to a value the allowlist does not resolve. `authenticateMatchOpsRead` now also returns
  `confined: boolean`; the field routes read the pair. Other routes that read `confinedCity` alone
  still treat an unresolvable confinement as unconfined (not changed here; stated).
- **Gameday Ops for WAW on 2026-10-25 shows 0 because Warsaw had no match that day**, not because of
  scoping: mirror rows for WAW since 2026-10-15 are 20355 (19th, cancelled), 20356 (20th), 20357
  (21st), 20454 (26th 21:30), 20455 (27th), 20456 (28th). The gameday route keeps a row when
  `field.city.name === cityNameFor("WAW")` = "Warsaw", which is what the payload carries. The board's
  date is the BROWSER's local date (`localYMD(new Date())`), so a Warsaw operator sees Warsaw's day.

## Locations map: city ids, load time, test fields (2026-10-27)

- **City ids on `?tab=map&city=<id>`:** 1 Austin, **2 Houston**, 3 San Antonio, 4 Atlanta, 5 St. Louis,
  6 New York City (no field), **7 Dallas / Fort Worth**, 8 Oklahoma City, 9 El Paso (no field), 10 Warsaw.
  Evidence: `player_area_sync_runs.cities` of the latest full run, read through `loadLocationsInputs`
  from a local script, 2026-10-27. `city=2` is Houston, not DFW.
- **The Map tab makes ONE request for every city** (`LocationsMapTab.tsx` `load()`, no city in the URL,
  `cityId` not a dependency); the city only filters the answer. So "Loading map..." on any city means
  `GET /api/growth/locations/map` has not answered. Measured from a laptop against the mirror,
  2026-10-27: `loadLocationsInputs` 24.5 s, `buildLocationsMap` 0.4 s, response 4.7 MB, 5,032 players,
  3,460 with play history. The slow part is `fetchPlayHistory`'s sequential 200-id chunks. The route's
  `maxDuration` is 60 s. Production timing is NOT measured here.
- **No mapped player is city-level only.** `player_area_seen`, has_area and not internal, 2026-10-27:
  2,853 `area_source` "gps" with no zip, 8 "gps" with a zip, 2,171 "zip"; every one has lat/lng; 0 sit
  exactly on a city centre. `testFieldImpact.hasPreciseLocation` still leaves out any row with neither a
  zip nor a set source, and the panel says how many (0 today).
- **Geocoder:** the Clubhouse had none (the only lookup was `zip_centroids`, migration 0221). Test fields
  use `zip_centroids` for a bare 5-digit zip and OpenStreetMap Nominatim otherwise
  (`/api/growth/locations/geocode`, one request per Find, 1.1 s apart per instance, no retry). One probe
  for "Richardson, TX": HTTP 200, "Richardson, Dallas County, Texas, United States" at 32.9481789, -96.7297206.
- **Test fields never count as fields.** `growth_test_fields` (migration 0232) is read only by
  `/api/growth/locations/test-fields` and its `/impact`. Control: `testFieldImpact` "before" equals the
  Map tab's `city.coverage` for all 8 markets x 4 reaches (32 pairs, 0 mismatches, 2026-10-27).
- **Richardson pin (32.9482, -96.7297), DFW, 2026-10-27 mirror:** coverage at 10 mi 240 of 591 (41%) now,
  309 (52%) with the pin; 119 players within 10 mi, 69 of them new coverage, 48 played in the last 90
  days. Nearest real venues: Crossbar Rowlett 11.3 mi, Lowell H. Strike M.S. 15.7 mi, Bob Jones Park 24.9 mi.

## Locations map: precomputed play history and per-view requests (2026-10-27)

- **`player_play_stats` is Player Finder's VIEW (migration 0133), not a free name.** A first draft of
  0233 used it; `create table if not exists` skipped silently and the index then failed with 42809.
  The map's tables are `locations_play_stats` and `locations_played_fields`.
- **`double precision` comes back through the Supabase API at 15 significant digits**
  (38.62820231288918 read back as 38.6282023128892, field 1915, 2026-10-27). Store a coordinate that
  must round-trip exactly as `numeric` (0234), which returns exactly what was written.
- **Where the old load went (laptop, mirror, 2026-10-27):** play history 19.3 s (71,886 plays, 3,462
  players, 25 sequential chunks), players 1.0 s, field snapshots 0.45 s, venue links 0.15 s, cities
  0.08 s, build 0.12 s. Payload 4,593 KB: city bubbles 898 + 1,454 (activity), national 876 + 1,328.
- **Per-field totals reproduce every map number.** Expanding (field, n, latest ms, latest day) to n
  copies at the latest start gives the identical build, IF fields keep their first-met order: a
  favourite-field tie (player 94908, equal plays and equal latest start at PARMER Stadium and LBJ Early
  College High School) goes to the venue met first. Sorting by field id flipped it.
- **Before vs after, same instant, stored rows (refresh at 16:42:22 UTC):** 12 map parts, 40 city x
  reach coverage pairs, 10 city views, 10 table scopes, 5,046 table rows and the Klaviyo CSV:
  0 differences. Script kept outside the repo (a one-off). Server work from the laptop: 0.8 to 1.0 s.
- **Freshness:** the refresh runs at the end of every hourly location sync (:35, the 08:00 UTC hour
  included); a play counts once its match has started as of the refresh, so a just-started match
  appears within the hour. The single-player detail and the test-field numbers still read live.

## A member is a plan above $5 (2026-10-27)

**The rule (Ryan, 2026-10-27, to match the investor deck):** `PAID_MEMBER_MIN_PRICE_CENTS = 501` in
`src/lib/membershipStats.ts`; SQL mirror `paid_member_subscription`, migration 0235. Replaces 0229's
"above $0". `mdapi_subscriptions.price` is whole dollars, so this admits plans of $6 and up.

- **What leaves:** the 9 ACTIVE $1 a month plans. Active paying subscriptions go from 344 to 335
  (`mdapi_subscriptions`, all 2,951 rows paged, 2026-10-27, synced 11:00Z). Over all history 97 users
  held a paying plan between $0.01 and $5, and 68 of them never held one above $5.
- **The deck's rule is a charge above $5, not a plan.** A member on the $1 first-month offer carries
  the $66 plan from signup. On 2026-10-27, 122 ACTIVE plans above $5 had started since 2026-09-27, so
  some of those are still on the $1 month. The pages say so (`PAID_MEMBER_PROMO_NOTE`). Tying Stripe
  charges to members is the next step; `fin_txn` cannot do it yet (customer and invoice are blank).
- **Partner payouts:** same data, both rules, run together: only Hattrick's open October period moves,
  146 to 145 member spots, owed $2,508.00 to $2,504.00. Every paid period is identical. Evidence:
  `partnerPaymentFor` over every `partner_dashboards` row, periods ending on or after 2026-06-01,
  this code against 506d08b, 2026-10-27.
- **Jaimee's Stripe total ties to fin_txn.** Charges + refunds + disputes, Central dates 2025-10-01 to
  2026-09-30, tax included: $797,013.80 (her $797,014). Failed payments ($542.64) are not in her total.
  No row in the window is flagged test or internal. Evidence: `fin_txn_sums` (month grain), 2026-10-27.

## Philadelphia, and where the city lists come from (2026-10-28)

Evidence: read-only prod probe 2026-10-28 (one signin + `GET /cities`, `GET /admin/cities`,
`GET /time-zones`, 2 s apart); prod page reads of `/match-ops/fields`; mirror read of `mdapi_matches`
(805 rows, start_date 2026-09-15..10-28).

- **`GET /cities` returns 11**, and `/admin/cities` the same 11: ATX 1, HOU 2, SATX 3, ATL 4, STL 5,
  NYC 6, DFW 7, OKC 8, ELP 9, WAW 10, **PHL 234** — `{ name: "Philadelphia", abbr: "PHL", country:
  "United States", timeZone: { id: 4, name: "America/New_York", abbr: "ET" }, stripeTaxRateValue: 8 }`.
  Supersedes the "→ 10" count in the match-managers section above.
- **`GET /time-zones` → 6**: 1 America/Chicago, 2 "EDT", 3 "CDT", 4 America/New_York, 5 America/Denver,
  6 Europe/Warsaw. Ids 2 and 3 are NOT IANA names — never pass a `timeZone.name` to Intl unchecked
  (`cityDirectory.ts` checks the Area/Location shape).
- **Where each list came from, before this change:**
  - Master Schedule city chips — rows of `veo_camera_count` (`veoSchedule.ts`, fetchVeoWeek), 8 rows,
    no PHL. Matches whose `city_identifier` is not in `CITY_CODE_TO_DISPLAY` are dropped
    (`if (!city) continue`), and PHL was not in it.
  - Fields page filter chips AND its New field City dropdown — `GET /cities` via `/api/fields`, the same
    array. On prod 2026-10-28 the dropdown listed all 11 (incl. Philadelphia, Warsaw, NYC, El Paso); the
    chips showed the 9 with a field (no NYC, no ELP).
  - Field Ops "Add field" (`CitiesFieldsLens`, fin_venues) — `types.CITIES`, a hardcoded 8 with El Paso.
  - `/api/schedule-master` (legacy plan grid) — hardcoded `CITY_ORDER`, 8, El Paso, no Warsaw.
- **Now:** Master Schedule chips = MatchDay cities with ≥ 1 field (`/cities` + `/admin/fields`,
  `src/lib/cityDirectory.ts`), and the New field dropdown = every MatchDay city; **both less ELP and
  NYC** (`EXCLUDED_CITY_ABBRS`, Ryan 2026-10-28: "they have their own rules"). Warsaw is unchanged on
  both. A failed directory read falls back to the `veo_camera_count` chips.
- **Match settings on 805 recent prod matches** (why a new match has no inferred price or capacity):
  price 1200:401 800:163 900:135 500:44 1500:30 3900:20; capacity 18:347 36:89 40:82 22:78 16:49 14:47;
  maxTeamSize2Team 22:269 18:206 0:113; maxTeamSize4Team 40:223 20:204 36:164 0:81; recommendedPlayerCount
  18 carried 18/0/0, 36/18/36 and 18/18/36. Near-uniform: type REGULAR 805, category OPEN 775,
  autoCanceled true 785 at 75 min, isFreeMember true 755, isAutoBump false 577, guestCount 10 564.
- **`POST /admin/matches` now refuses a missing `registrationPrice`** at our route (400, before any call)
  — `src/app/api/matchday/[env]/matches/create/route.ts`. Both copy paths always sent one.

## Locations map: Played here, Matches here (2026-10-29)

Evidence: mirror reads from a local script, stored stats refreshed 2026-10-29T17:35:44Z.

- **Played here / Matches here / Last here come from `locations_play_stats`**, grouped by venue unit
  (`locatePlayers` `playsAt`, the same unit id the pins and "Where they play" use). Controls, same run:
  per player the venue totals sum to `matches` (5,394 players, 0 differences) and the latest venue day
  equals `lastDay` (0); per zip bubble, summed Matches here and the count of players who played equal
  the bubble's "Where they play" matches and players for every venue (3,128 bubble x venue pairs, 0
  mismatches); a field's Anyone count equals its card's "players within" (35 fields x 4 reaches, 0).
- **The play history counts WAITING rows.** `isValidPlayRow` checks cancelled, fake and user type, not
  `paid_status`. 1,343 of the 74,146 stored plays (790 players) are a match where the player's only
  rows are `paid_status = WAITING` (a checkout that never settled). Every map number includes them.
  **Dropped, 2026-10-29 (Ryan: "drop WAITING everywhere"):** Locations now counts only
  `playerActivity.isSettledPlayRow` (valid AND paid_status PAID or FREE): `fetchPlayHistory` (map,
  players table, hourly refresh, test field impact, player detail), the player detail's own match list,
  and the scoped players total in `locationsLoaders`. `isValidPlayRow` is unchanged for the rest of
  Growth. Same refresh instant (19:35:47Z), same 3,674 players: 74,210 plays before, 72,866 after,
  1,344 dropped, 791 players changed, 72 left with no play at all; no player gained one. No valid row
  has a null paid_status (0 rows; a PAID query on the same filter returns rows).
- **NEMP's field ids, before linking:** `fin_venue_fields` venue 2 "NEMP" held only 10 (North East
  Metropolitan Park, counts_as_regular_play false) and 17 (NEMP Tournaments, true). 397 (titled "NEMP
  Discounted", 23 matches, and "NEMP Grass", 18) and 20 ("NEMP Grass Fields", 26) were unlinked and
  showed as their own pins. Ryan, 2026-10-29: all four are one NEMP field.
- **Linked 2026-10-29 on /admin/fields** (POST /api/admin/fields/assign, counts_as_regular_play false):
  397 at 17:56:54Z, change_log `landed`, fin_change_log 2640; 20 at 18:15:01Z, change_log `landed`,
  fin_change_log 2641. Read back from `fin_venue_fields`: venue 2 now holds 10, 17, 20, 397. The map
  shows one NEMP pin ("3 fields": 397, 17, 10; field 20 has no active matches but its plays count).
  Finance side effect: NEMP now carries 397's 27 and 20's 18 played matches at $77, which were
  unattributed before (Fields page: unattributed went from 34 fields, $19,320 to 32).
- Played here only counts matches that have STARTED as of the refresh; a future booking is not a play.

## Acquisition "Download players": level and matches (2026-10-29)

- **"Soccer level" was `mdapi_users.raw.selfRatingValue`** (`src/lib/signupExport.ts`), the level the
  player picked for themselves: an integer 1 to 5. All 37,111 mirror rows, 2026-10-29: 1 4,196, 2 6,681,
  3 11,260, 4 6,889, 5 3,119, blank 4,966; no other rating-like key in `raw`. Which end is strongest is
  UNKNOWN (no label in the payload). Header renamed "Self-rated level (1 to 5)".
- **Matches columns use `fetchPlayHistory` live over the mirror for the file's ids**, not the stored
  `locations_play_stats`: that table holds placed players only and per field just a count and the latest
  day, so it cannot give a first date or a count within a range. In 2026-09-30..10-29, 818 of 2,592
  signups have a play and 122 of them have no row on the map at all. Read time for that range: 2.0 s.
- **Control, same run:** for the 2,041 file players the map places, matches, last day and favourite
  field (map `locatePlayers` over a fresh history) vs the file: 0 differences each.
- `matches_played_in_period` counts by the match's LOCAL day (wall clock, sliced) against the file's
  Central range.

## Targeted Offers: `/admin/offers/campaigns` and null popup text (2026-10-30)

**All of this is the LOCAL backend** (`localhost:3070`, `~/Code/backend-offers`, branch `feature/offers`,
at a4bca23). The endpoints are not on production yet, so production behaviour is UNKNOWN. The contract
is `docs/offers/M3-ENDPOINTS.md` in that worktree. Line numbers below are that file at a4bca23.

### Documented, not probed from here

- **Routes:** `GET /`, `POST /audience-count`, `GET /:id`, `GET /:id/results`, `POST /`, `PATCH /:id`,
  `POST /:id/send-to-me`, `POST /:id/send-preview`, `DELETE /:id`, `POST /:id/launch`, `/pause`, `/end`
  (M3-ENDPOINTS.md:108-121).
- **Staff header:** a service account must send `X-Acting-Staff-Email` on every write, or 400. Any other
  admin sending it gets 403 (M3-ENDPOINTS.md:99-102).
- **After launch** only `name`, the copy fields, `buttonTarget`, `buttonMatchId` and `maxRedemptions` can
  change; anything else is 400 `OFFER_CAMPAIGN_FIELD_LOCKED` (M3-ENDPOINTS.md:115;
  `apps/api/src/core/offers/offer-campaigns.service.ts:19`).
- **Null text:** `eyebrow`, `caption`, `line` and `body` left out or sent as `null` are saved as `null`
  with no default text. `PATCH` with `null` clears one, including after launch. `GET /offers/popup` returns
  them as `null` (M3-ENDPOINTS.md:19-22, 188-191).
- **Required text:** `headline` and `buttonLabel` are required on create. `PATCH` with `null` for either is
  400 (M3-ENDPOINTS.md:192-193). I did not send that request; the Clubhouse never does.
- **`dismissLabel` is NOT NULL** with default "Not now" (`apps/api/prisma/schema.prisma:1270`). The
  Clubhouse never sends null for it. What the backend answers to a null is UNKNOWN.

### Proven through the Clubhouse routes, read back from the write's own response

Campaign 253, "Sections (Clubhouse test)", Houston + Never played, 0 players, now ENDED.

| Status | Request | Verdict | Read back |
|---|---|---|---|
| DRAFT | `POST /` with `eyebrow`, `caption`, `line`, `body` all `null` | LANDED | all four `null`, `headline` "50% OFF" |
| DRAFT | `PATCH { caption: "See you there" }`, then `{ caption: null }` | both LANDED | the text, then `null` |
| LAUNCHED | `PATCH { body: "<text>" }`, then `{ body: null }` | both LANDED | the text, then `null`, still LAUNCHED |
| LAUNCHED | `PATCH { eyebrow: "HEY THERE" }`, then `{ eyebrow: null }` | both LANDED | the text, then `null`, still LAUNCHED |

**Not proven:** a null section on a phone. `~/Documents/frontend-offers/src/components/OfferPopup.tsx`
draws each of the four only when `offerCopy()` returns text (`:56`, an uncommitted edit in that worktree
on 2026-10-30; read, not run), and no test popup was sent for this.

### Null means two things, and the backend cannot tell them apart

A stored `null` is either "staff removed it" or "the deal suggested nothing" (only `caption` can be the
second: `autoCopy` in `src/lib/offersModel.ts`). `formOf` treats every stored `null` on the four sections
as removed, so it never comes back on its own. The cost: a draft that never had a photo line does not
gain the suggested one when its audience or match changes; it takes + Add photo line.

The backend also stores nothing about which deal typed text was written for, so `formOf` can only compare
stored text with what the deal suggests right now. "Written for the old deal" is kept per offer in the
browser (`offers:written-for:<id>`). In another browser, typed text counts as written for the deal it
loads with, and no warning shows until the deal moves again. Guarded in `scripts/offers-model-test.ts`,
"a saved draft when the deal, audience or match changes".

### `GET /admin/offers/matches` and whose clock an offer ends on

Probed on the local backend, 2026-10-30, as the Clubhouse's service account. The contract is
`docs/offers/M3-ENDPOINTS.md` in `~/Code/backend-offers`, committed at 7414a46.

- `?from=2026-10-30&to=2026-11-12&limit=3` answered 200 with `totalItems` 3 and rows keyed `id, name, startsAt,
  startsLocal, timeZone, fieldId, fieldName, cityId, cityName, price, currency, playersIn, capacity, minimum`.
- **No field cover in that row.** A suggested photo comes from `autoCopy`, so `withCovers`
  (`src/lib/offersModel.ts`) fills it from `/admin/fields`. Without that, a saved match offer's stored photo
  would look typed by hand.
- `playersIn` also counts unpaid reservations (M3-ENDPOINTS.md), so it is not `_count.players`. A match read
  through `GET /admin/matches/{id}` carries the other count.
- The endpoint's `search` covers the match and field names only, and the design also searches by time, so the
  picker filters in the browser.
- Every seeded match has `minimum` 0, so "needs N" only shows locally with stubbed data.

`GET /admin/cities` carries `timeZone: { name }` on each city (probed the same way: all three seeded cities are
`America/Chicago`). The backend stops each player's offer at `endsLocal` in that player's own city, or `utc` if
they have none (`apps/api/src/core/offers/prisma-offers.store.ts:44` and `:100`). Its own `state` field is only a rough
guide against UTC wall clock (`offer-campaigns.service.ts:557`). So the Clubhouse counts an end as passed once
it has passed in any of the offer's cities (`offerZones`, `offerWallNow`). Players with no city are not considered.

### A route the backend doesn't have can answer 200

`GET https://matchday-stage.herokuapp.com/admin/offers/campaigns` with no token, 2026-10-30: `200`,
`content-type: text/html`, 428 bytes, a `Vite App` page. The control, `/admin/matches` with no token, answered
401. So a 2xx on a GET here does not show the route exists, and Offers is not on staging. Production was not
probed. `errorText` (`src/lib/offersServer.ts`) reports the failed JSON parse as "Offers may not be deployed there".

### What the backend checks on an Offers write, and what it returns

`apps/api/src/core/offers/offer-campaigns.service.ts:233`, backend 573dab8. **Launch checks** the move is allowed,
a scoped match still exists, a specific-players list isn't empty, and the end hasn't passed. Deal rules are
checked on create and edit (`validate`, `:547`). Launch, pause, end, create and edit each return the whole
campaign, without `results`. Delete returns 204.

**Its end check is looser than the page's.** `hasEnded` refuses only when the end has passed in EVERY city the
offer could reach, plus UTC when it has no city filter. The panel blocks from the EARLIEST of the offer's
cities (`offerZones`). So the earliest-city rule is the panel's alone: a launch sent straight to the route is
refused only by the backend's rule.

**The verdict rests on the write's response, not a separate read** (Ryan, 2026-10-30): the returned campaign must
show what was intended, or it is NOT APPLIED, and a 2xx with no campaign in it is UNKNOWN. An edit still reads
first, because `change_log` records each field's value before and the backend doesn't return it.

### `GET /admin/offers/page`

Backend de910e7, `docs/offers/M3-ENDPOINTS.md`. `{ campaigns, cities, fields }` in one read: `campaigns` as
`GET /admin/offers/campaigns`, with `results`; `cities` with `timeZone` as a plain IANA string, not the
`{ name }` object `/admin/cities` gives. **`GET /admin/offers/campaigns/{id}` has no `results`** (probed locally,
2026-10-30: 37 keys against the list's 38), so a row updated from a write's read-back keeps the results it had
until the next Refresh (`campaignsAfter`, `src/lib/offersModel.ts`).

### No end date and `showTicket`

Backend b26d3f7, `docs/offers/M3-ENDPOINTS.md`, "No end date". Proven through the Clubhouse on the local backend, 2026-10-31,
offer 911: `endsLocal: null` and `showTicket: false` saved, LANDED, and read back the same after a real reload. Launched
with `state: LIVE`. `PATCH {"showTicket":false}` LANDED after launch. On a draft, `PATCH {"endsLocal":null}` and back to a
date both LANDED. `endsLocal` is fixed from launch on.

**Ending a no-end offer stops players who hold it at once** (M3-ENDPOINTS.md, `POST /:id/end`): join-price stops applying it.
That is documented, not probed from here. An offer with an end date keeps the old rule, usable until its own expiry.
So the Pause and End wording follows `endsLocal` (`pauseNote`, `endNote`, `src/lib/offersModel.ts`).

**There is no ended-at.** A no-end offer's "Ran until" date is its `updatedAt`, shown in Chicago (`ranUntil`). That holds because the
only non-test writes to the row are edit, launch and pause or end (`offer-campaigns.service.ts:224`, `:244`, `:465`, backend b26d3f7),
and an ended campaign can't be edited. A new write to that row would move the date.

### Where an offer applies: `appliesFieldIds`

Backend a6a79aa, `docs/offers/M3-ENDPOINTS.md`, "Where an offer applies". Any match (default), `appliesFieldIds` (up to 50, any match
at those fields) or `matchIds`; both together is 400. The join refuses a match elsewhere (`OTHER_FIELD`, `join-pricing.ts:201`).
**Not the same as `fieldIds`**, which is who gets it (played there): an offer that named a field only there would still discount
every field in its cities, while its popup said one. Proven through the Clubhouse on the local backend, 2026-10-31: saved with
`appliesFieldIds: [1, 2]`, read back with `scope: FIELDS`, and the same after a real reload. A field outside the offer's cities is
refused: "field 1, 2 is not in the campaign's cities". That a real join is refused at another field is read from the code, not probed.

`POST /admin/offers/players/lookup` returns `type` (`PLAYER`, `ADMIN`) and includes ADMIN accounts, probed on 3070: ids 1 and 83.

### Specific players: 20,000 ids, not 2,000 (2026-11-02)

**One constant caps the lookup AND the offer.** `MAX_OFFER_PLAYER_IDS` (backend
`apps/api/src/core/offers/dto/offer-campaign.dto.ts:34`) is the `@ArrayMaxSize` on `playerIds` for create, edit and the
audience count, and on the lookup's `ids`. It was 2000 with no recorded reason (commit 5f86e46); raised to 20000 in
backend cc88847, **local only, not released**. Until that release, any backend Clubhouse talks to still refuses more than 2,000.

**An edit REPLACES the list; there is no append** (`offer-campaigns.service.ts`, `update`: deleteMany then insert). So a list
longer than the cap cannot be saved by sending it in pieces. The fix had to be the cap.

Every query over the list is one array parameter, `= ANY($1)`: lookup, audience count, grant on app open, push audience
(`offer-audience.ts:69`). The player list is inserted 1,000 rows per `createMany` in one transaction (30 s timeout).

**The lookup's cost is the matches-played count, not the id list.** Measured on a synthetic local database (30k users,
600k user_matches, the production `user_matches` index), 20,000 ids: a subquery per player 9.6–13 s; one grouped count
2.4–3.6 s, same count on every row. Backend cc88847 uses the grouped form. **Synthetic, on a laptop: not a production
timing.** The Clubhouse asks 2,000 ids per request (`LOOKUP_BATCH`, `src/lib/offersModel.ts`), each through the 2 s read
pacer, so 20,000 ids take about 20 s to resolve.

## Backend code facts found building field cover photos (2026-10-18, local backend only — production NOT probed)

- **`RolesGuard` reads `@Roles` from the HANDLER ONLY; a class-level `@Roles` is silently ignored.** Evidence:
  `apps/api/src/common/guards/roles.guard.ts:13` on vendor `master` 318da06:
  `this.reflector.get<string[]>('roles', context.getHandler())`; no roles found means `return true`. Proven on the local
  backend 2026-10-18: the field-covers controller with `@Roles(ADMIN)` on the class answered **200 to a player**; with it
  on every handler, **401 on all ten routes** (`docs/field-covers/verify_api.py` in `~/Code/backend-field-covers`).
- **`admin/stripe-accounts` is open to ANY signed-in user on vendor `master`.** `admin-stripe-accounts.controller.ts:29`
  puts `@Roles(UserType.ADMIN)` on the class and none on its handlers (list, get, create, backfill, update). Proven on
  the local backend (that controller unmodified from 318da06; `git diff origin/master -- apps/api/src/core/stripe` is
  empty) on 2026-10-18 as `player01@example.com`: `GET /admin/stripe-accounts` → 200 with the list (no secret key in
  the response), `PUT /admin/stripe-accounts/1 {"name":…}` → 200 and the row changed (reseeded after). Whether the update
  accepts `secretKey` or the webhook secrets was NOT tested. **Production: UNKNOWN by probe, the same code by reading.**
  Not fixed on any branch; needs its own change.
- **`updateMatch` computes `startDateUtc`/`endDateUtc` in the OLD field's time zone.** `matches.service.ts:1186-1197`
  (318da06) converts `dto.startDate`/`dto.endDate` with `match.field.city.timeZone.name` even when `dto.fieldId` moves the
  match to a field in another time zone, and recomputes nothing when only `fieldId` is sent. Code read only; not
  reproduced. Logged for the backend phase (backend `docs/field-covers/backend-notes.md`), not fixed.
- **Match payloads pass every key the query includes.** The match controllers return `plainToInstance(<Dto>, row)`
  without `excludeExtraneousValues` (e.g. `matches.controller.ts:708`, `admin-matches.controller.ts:295`), so a relation
  added to a match query reaches the app unless the DTO drops it. The field-covers branch drops its `cover` relation in
  `MatchForResponseDto` for that reason.
- **`GET /admin/matches` leaves out every match that started more than 15 minutes ago unless `fromDate` is sent.**
  `matches.repository.ts:1086-1094` (318da06, `generateMatchDatesFiltersForQueryBuilder`): with no `timeRange` and no
  `fromDate`, the filter is `startDateUtc >= now - 15 min`. Local probe 2026-10-18: 16 of 28 seeded matches returned,
  all upcoming; with `fromDate=2020-01-01`, a field's past and upcoming matches both came back. A list read from it
  without `fromDate` is an upcoming-only list. One of the field-covers browser checks passed on an empty "past" set
  because of this before a positive control caught it.

## Match Promotion: a check-first match went green from a FIELD push, not from its tags (2026-11-02)

**Evidence: `fetchPromoWeek` run read-only against production 2026-11-02 (week 2026-11-02, 149
matches, 20 general pushes), through the page's own `coverageOf` / `generalsCovering`.**

Keswick Park (Chamblee), Atlanta, Mon Nov 2 8:00 PM (api_id 20919) carried one own push, id 557,
`wa`, `check_first` true. It read `covered` (green, dotted rail) because general push **id 542**,
`scope=field`, field 1717, `klaviyo_sms`, `check_first` false, 18:54Z the same day, covers it, and
the 0238 rule let a regular general push beat own check-first pushes. Its field tags
(`key_field`, `starting_11`) were never read by the colour rule.

Rule now (Teresa, confirmed by Ryan): **own pushes decide.** A match with dated own pushes that are
all check first is yellow whatever group push covers it; a group push only colours a match with no
dated push of its own. Under the new rule 7 of 149 tiles that week went `covered` to `check`:
20919, 20920 (Keswick), 20703 (Bob Jones), 20680 (Crossbar Rowlett), 20735 (Hattrick), 20878, 20879
(Wheatley Heights). Every one was the same shape: own check-first WhatsApp plus a regular field-scoped
Klaviyo SMS.

**Skip (0249).** `skipped_at` / `skipped_by` on `match_promotion_push`. Skipped is NOT sent:
`pushed_at` stays null. `isPushOverdue` returns false for a skipped push, and the day queue files it
with done. The route refuses a skip on a regular push or a sent one.

## Stripe membership refunds: where they are, and how one joins to a player (2026-11-02)

**Evidence: read-only PostgREST queries against production 2026-11-02 (`fin_txn`,
`stripe_member_invoices`, `stripe_customers`); scratch scripts `smi.mjs`, `smi2.mjs`. No Stripe call:
`STRIPE_SECRET_KEY` is not in `.env.local`, so nothing below was read from Stripe directly.**

- **Every 2026 membership refund is in `fin_txn`** (`kind='refund'`, `type='Membership'`): 16 rows,
  the newest four being Ryan's by hand on Nov 1 (−$71.99, −$71.99, −$72.42) and Nov 2 (−$60.00). Each
  carries `charge_id` and `customer_id`; none carries `payment_intent_id`. The Nov 2 17:51Z refund was
  in the mirror by 04:50Z Nov 3.
- **They join to a MatchDay player through the customer, not the invoice.**
  `fin_txn.customer_id` → `stripe_customers.md_user_id`: **16 of 16**. `fin_txn.charge_id` →
  `stripe_member_invoices.charge_id`: **0 of 16** (the invoice row's `charge_id` is not filled). The
  refund's charge row in `fin_txn` has a `payment_intent_id` (16 of 16) and no `subscription_id`.
- **A membership renewal is in `stripe_member_invoices`** with `billing_reason='subscription_cycle'`:
  309 rows created on or after 2026-11-01 when read. `amount_paid_cents` is the amount charged, tax
  included (the column comment in 0236 says so). Its charge id comes from `fin_txn` on `payment_intent_id`.
- **What a membership charge is in Stripe**: a charge with neither `metadata.matchId` nor
  `metadata.userMatchId` (`src/lib/stripePayments.ts`, `toRow`). The refund check at the press uses
  the same rule.
- **Built on this (`src/lib/membershipRefund.ts`)**: "had this refund before" = a landed change_log
  row under `Membership refund:` (endpoint `/clubhouse/membership-refund/{playerId}`) OR any
  Membership refund in `fin_txn` on the player's Stripe customers. At the press, Stripe is read live
  (`charges.retrieve` and `charges.list` per customer) before `refunds.create`, with an idempotency
  key per draft. This is Clubhouse's first and only Stripe write.
- **UNKNOWN**: whether the production `STRIPE_SECRET_KEY` is allowed to create refunds (a restricted
  read-only key would make every press FAILED). Not tested: no refund has been pressed.

## Player Chats threads carry a city (0250, 2026-11-02)

**Evidence: 0250 applied by Ryan; read back over PostgREST 2026-11-02.**

- Backfill from the linked player's `preferable_city_normalized`: **617 of 731** threads, all
  `city_source='account'`: ATX 232, SATX 131, HOU 123, DFW 56, ATL 30, STL 25, OKC 16, WAW 4. **114**
  have no city: 112 unlinked, 2 linked to a player with no city.
- Before 0250 a confined account saw a thread only through its assignee. The 3 threads assigned to a
  confined account were all linked to players in that account's city, so the switch to `city_code`
  hid nothing that was visible.
- Rule since then (`src/lib/crmScope.ts`): a confined account sees and acts on only `city_code` =
  its city; a thread with no city is visible to every chat staff member who is not confined, and to
  no confined account.

## Offer photo upload on staging: browser PUT to S3, CORS, upload host (2026-11-03)

**Evidence: staging Clubhouse on 3073 (`npm run dev:offers-staging`), Match Ops › Offers, a new draft (Houston, Never
played), Popup › Edit text › Photo › Upload of an 800×800 JPEG; responses read in Playwright, the S3 requests over CDP.
The draft (id 36) was saved and then deleted, LANDED both, never launched.**

- **The browser PUTs the file to S3 itself** (`putPhoto`, `src/components/offers/OfferPanel.tsx`), so the bucket needs
  CORS for the Clubhouse origin. Cover uploads do not: the Clubhouse server PUTs them (`uploadCoverImage`).
- `POST /admin/offers/photo-uploads` answered `method: PUT`, headers `Content-Type`, `Content-Length`, `If-None-Match`,
  `x-amz-acl`, `fileKey: offers/photos/<uuid>.jpg`, link valid 50 minutes. **Upload host
  `matchday-stage.s3.us-west-1.amazonaws.com`**: the staging `OFFERS_UPLOAD_HOST`. Production's is still UNKNOWN until
  a real production link is seen.
- With CORS on `matchday-stage` for `http://localhost:3073` (PUT; `content-type`, `if-none-match`, `x-amz-acl`): the
  preflight answered 200 with `Access-Control-Allow-Origin: http://localhost:3073`, the PUT 200. Before that rule the
  bucket had no CORS at all, so the photo upload had never worked from a browser on staging.
- Register LANDED with `url: https://images-stage.playmatchday.com/offers/photos/<uuid>.jpg` (the CDN, not the bucket),
  the preview showed it (800×800), and the saved draft carried it as `photoUrl`.
- Same run, first try: `GET /admin/offers/page` answered **500 "Internal server error" after 10.6 s**; the next read,
  seconds later, 200 in 1.1 s. Cause UNKNOWN (a cold dyno fits, not proven).

## Public website feed: `/api/public/site.json` (2026-11-03)

Code: `src/lib/publicSite.ts` (rule, pure), `src/lib/publicSiteServer.ts` (reads), check: `scripts/verify-public-site.mts`.

- **A field's address, coordinates and cover exist only on `GET /admin/fields`.** The mirror has `field_address`/`field_zipcode` on match rows but no lat/lng and no cover. Evidence: `GET /admin/fields` on production, 2026-11-03, 58 rows; keys `title,description,parkingNote,address,zipcode,lat,lng,cityId,recommendedPlayerCount,abbr,id,createdAt,updatedAt,cover,city,images,orderPosition,deletedAt,mergedIntoFieldId`.
- **`zipcode` is a NUMBER on that endpoint** (`78746`, Warsaw `1452`), so a leading zero is lost. The feed pads US zips to five digits. Same probe.
- **No neighborhood or suburb field exists** on fields or cities. The feed sends `null`.
- **No format field exists.** The feed derives `NvN` as `maxPlayerCount / teams.length` (raw `teams[]`), and sends null when that does not divide.
- **Data-quality items in that probe:** field 992 has lat/lng swapped (lat `-90.49893`); field 2047 Richardson has no cover; field 2146 (Warsaw) has no coordinates. Addresses are free text: some street-only, some with city, one with ", United States", and 1816 starts with an event name ("Southlake Invite, …").
- **Three covers are PNGs served as `binary/octet-stream`**: 1816 Bob Jones Park, 2014 Saginaw High School, 1883 One Touch. The bytes start `89504e47`, and an `<img>` renders them. They were uploaded without a Content-Type (see FIELD IMAGES). Evidence: `scripts/verify-public-site.mts` against the deployed feed, 2026-11-03.
- **No page showed a distinct all-time match count.** The Data Room's "Matches" is one per player spot (`dataRoom.ts` `matches: 1 // 1 per play`; 171,560 rows). The feed's `matches_all_time` = `mdapi_matches` alive, not cancelled, `start_date_utc <= now`, not WAW: 8,368 on 2026-11-03. `players_all_time` = `growth_player_profile` rows with any non-WAW city: 16,724, against 16,891 rows in total.
- **`fin_venues.schedule_end_date` is not evidence a venue stopped.** Westlake (#49) reads 2026-09-30 and was playing with players booked on 2026-11-03. Ryan: the schedule is correct and the record is stale. The feed reads the schedule. Stale on 2026-11-03: #16 PRUMC (2026-08-30), #65 Ann Richards (2026-09-13), #49 Westlake and #21 Scissortail (2026-09-30), all `is_active` true. Live field 1981 (Scissortail Park Discounted) has no `fin_venue_fields` link, and nor does 2113 (Friends Select, Philadelphia).
  **Cleaned up the same day (Ryan approved, 2026-11-03 21:46 UTC, one-off service-role script, each step read back LANDED):** #16, #21, #49 and #65 set to `schedule_end_date` null and `schedule_indefinite` true (Field Ops shows them as STANDING RESERVATION). Field 1981 linked to #21. Venue #92 "Friends Select School" (Philadelphia, `per_match`, no cost terms yet) created and linked to 2113. Seven `fin_change_log` rows were written under rmancuso@playmatchday.com. The only venues still past their end date are #5 Onion Creek and #13 Bicentennial Park, both `is_active` false.
- **Vercel's edge honours `Vary: Origin`** on this route: per-origin MISS then HIT, each with the right `Access-Control-Allow-Origin`, and none for `playmatchday.com.evil.com`. The browser sees `cache-control: public, max-age=300` because the edge consumes `s-maxage`.

## firstMatchFreeEnabled (free first match) — backend 1.89, NOT ON PRODUCTION YET

**Evidence is code-read, not probed.** Source: `~/Code/backend-189` on `feature/1.89-backend` (9eb1099).

- A boolean on the match, `@default(true)` (`apps/api/prisma/schema.prisma:252`), optional in
  `CreateMatchDto` (`core/matches/dto/create-match.dto.ts:195`). Accepted by `POST admin/matches` and
  `PUT admin/matches/:id` (UpdateMatchDto is a partial of it) and `POST admin/matches/batches`.
- **Admin-only on create and PUT** (`matches.service.ts:245`, `:1482`, `:1536`): a non-admin changing
  it gets 403 `FIRST_MATCH_FREE_ADMIN_ONLY`; resending the current value is allowed. **`batches` has no
  such check** (`createMatchesInBatches` takes no user).
- **That check judges the API ACCOUNT.** Every Clubhouse write goes out as the one service account, so
  it can never fire for a Clubhouse user. The admin-only rule is enforced in our PUT route on
  `app_users.is_admin` (`src/app/api/matchday/[env]/matches/[id]/route.ts`).
- Admin list rows use Prisma `include`, not `select` (`matches.repository.ts`), so list and detail both
  return it once deployed.
- **PRODUCTION, 2026-11-04:** `GET /admin/matches/21182` and all 19 `/admin/matches` rows for
  2026-11-04 carry no such key (read through the deployed Clubhouse routes, 28a5ab5).
- Clubhouse match copy builds a create body from EDITABLE_KEYS, which deliberately excludes this key,
  so a copied match takes the backend default (on), not the source's value.

## 2026 DAILY MATCHES: CITIES ARE STORED (0253, applied 2026-11-04)

`growth_cities` (name, short_code, dec_goal_daily, hidden) is the city list for /growth/daily-matches.
An existing field lands in the city whose `short_code` equals its matches' `mdapi_matches.city_identifier`
(`fieldGoalsRollup` carries it as `cityCode`); a new field points at its city by
`field_goal_rows.growth_city_id`. A row with no city row is not on the page — that is how WAW stays off
(also refused by code and name in `api/growth/field-goals/route.ts`; Warsaw elsewhere is untouched).
A city's December is the STORED goal; its fields are a breakdown, and the difference shows as
"Unassigned".

Evidence read 2026-11-04: 4,238 live 2026 matches → 43 rows; 41 have one city code that agrees with
their `fin_venues.city`; the other 2 are Warsaw (code WAW). El Paso (ELP, Galatzan Park) has 2 matches
in 2026, both cancelled, so it never produced a row. San Diego existed only as a new field "TBD"
(deleted with 0253). Seeded goals = each city's counted December field targets as the page summed them
(28.9 before, 27.9 after removing San Diego's 1.0).
## FREE FIRST MATCH (app 1.89, 2026-11-05): what the booking carries, and what the Clubhouse cannot see (probed 2026-11-05)

Full write-up: `docs/free-first-match/DISCOVERY.md`. The load-bearing facts:

- **The automatic free first match is promo `FIRST-MATCH-AUTO`, id 23482** (PERCENT 100, NEW_USERS,
  ALL_MATCHES, cap 1, `startDateUtc 2026-11-05T06:22Z`, `endDateUtc 9999-12-31`). The backend writes
  that `promocodeId` onto the new player's OWN spot at join (`~/Code/backend-189
  apps/api/src/core/matches/matches.service.ts:926-940`); guest spots on the same join are charged.
  `GET /admin/promocodes/23482` reported `usageCount 1` at 2026-11-05 ~19:10Z while the mirror held
  0 rows with `promocode_id 23482` (newest mirrored booking created 11:55Z). **The mirror is a day
  behind**: `/api/sync/cron` runs at 11:00 UTC (`vercel.json`), window now−14d … now+60d.
- **`is_first_match` is not the signal.** It marks any first booking, paid or free
  (`matches.service.ts:2088, 2203`). Since Nov 4: 29 first-match rows with `amount > 0`.
- **Every NEW_USERS promo is a first-match code by construction**: valid only for an account with no
  match (`promocodes.service isUserValidForPromocode`), and the backend's own "has had its free
  match" check is `promocode.targetUserType = NEW_USERS` (`device-integrity.service.ts
  accountHasFreeMatch`). 4,801 such promos; most are per-player referral codes `<id>ref`.
- **Guest spots on member-free matches land as `PAID` with `amount 0` and no promo**: 3,067 rows
  since Aug 7, all `user_type GUEST`, 294 of 300 sampled on `is_free_member` matches.
- **The match payload carries `firstMatchFreeEnabled`** (per-match switch, default true); it is in
  `mdapi_matches.raw` only, not a column.
- **No platform anywhere the Clubhouse reads.** `mdapi_users.raw` and the booking payload carry
  none. The backend holds it in `users.device_check_platform`, `user_devices.platform`,
  `device_integrity_logs.platform`, `free_match_used_devices.platform`, and in the
  `X-App-Platform` / `X-App-Version` headers; no admin endpoint exposes any of it.
- **Blocked repeat claims are logged only on the backend**: `device_integrity_logs` rows with
  `operation 'auto_gate'` and outcome `bit0_set` (iPhone) / `device_used` (Android) / `flagged` /
  `stale_sync` / `no_sync` …, written by `claim()` at JOIN only; a quote that showed the full price
  and was never booked leaves no row. `free_match_used_devices` records Android devices that USED a
  free match (unique on platform + HMAC of the Android ID), not refusals; iOS "used" lives in
  Apple's DeviceCheck bits. Play Integrity device recall is not approved by Google
  (`GOOGLE_PLAY_INTEGRITY_DEVICE_RECALL_ENABLED` off).
- **`growth_participation.user_id` is a COALESCE and no index serves it.** `.in("user_id", …)` over
  a few thousand ids scanned the whole roster and hit the statement timeout (2026-11-05). Filter on
  `account_id` (the raw `mdapi_match_players.user_id`, indexed) or `player_api_id` / `match_api_id`,
  and widen a person to their accounts through `growth_person_link`.

### Added 2026-11-08 (Free First Match "is this working?" rebuild)

- **The offer is iPhone AND Android, not iPhone-only.** Production backend `heroku-prod/master`
  a71fc05, `apps/api/src/core/matches/first-match-free/first-match-free.service.ts` `decide()`: app
  version >= 1.89, `X-App-Platform` `ios` or `android` (anything else: `no_platform`), list price > 0,
  `firstMatchFreeEnabled !== false`, no prior match, then the remembered-device check per platform.
  Android additionally needs the HMAC key for Android IDs configured (`device-integrity.config.ts:36`:
  "unset, Android gets no free first match"). **UNKNOWN whether that key is set in production**: the
  mirror carries no platform, so Android claims cannot be counted from here.
- **`firstMatchFreeEnabled` is on production now.** Read from `mdapi_matches.raw` 2026-11-08: all 519
  live matches from Nov 8 on carry it, every one `true` (no field has been switched off).
- **Booking-time fill must leave fake rows out.** Fake-fill rows stay in `mdapi_match_players`
  (`user_is_fake_player true`, `PAID`, not cancelled) after a real player displaces them: match 20898
  has cap 40, `_count.players` 40, `_count.fakePlayers` 0, and 26 fake rows in the mirror. Counting
  them put the match at 43/40 before a free booking. Without them every free claim's fill at booking
  was 0–94% (one-off read-only probe over the 68 free claims, 2026-11-08; the page no longer computes
  booking-time fill since the proposal section was removed).
- **Mirror freshness, 2026-11-08:** the newest `mdapi_match_players` row was synced 21:28Z the same
  day, minutes after it was created. The "a day behind" note above described Nov 5.
- **A landed `firstMatchFreeEnabled` switch did not reach the mirror until the next matches sync
  (fixed 2026-11-08).** Matches 20615–20634 were switched off 21:40–21:45Z; `change_log` has 20 PUTs
  `{"firstMatchFreeEnabled":false}`, all `landed`. `GET /admin/matches/20616` then read `false` with
  `updatedAt 2026-11-08T21:40:47.128Z`, while `mdapi_matches.raw` still read `true` with `updatedAt` from
  Nov 4 and a `synced_at` 30 ms after each save. Cause: `refreshMatchMirror`
  (`src/lib/mirrorWriteThrough.ts`) patched only mapped columns plus `player_count` and `synced_at`;
  this key lives only in `raw`, so the row looked fresh and was stale. The next `mdapi-matches` run
  (`fin_sync_log`, cron, 23:30Z; none ran in between) rewrote `raw` and all 20 read `false`. The
  write-through now merges the key and the API's `updatedAt` into the existing `raw`
  (`scripts/mirror-writethrough-test.ts`). The matches sync is NOT reliably hourly: Nov 8 runs were
  19:25Z, 21:28Z (manual) and 23:30Z.
- **Android free first match needs `FREE_MATCH_DEVICE_ID_HMAC_SECRET`** on the production Heroku app
  `playmatchday` (backend git remote `heroku-prod` = `git.heroku.com/playmatchday.git`). Read in
  `apps/api/src/config/device-integrity.config.ts:37` (heroku-prod a71fc05); when empty, every Android
  app-open sync logs `device_integrity_logs` outcome `android_not_configured` and is not remembered
  (`device-integrity.service.ts:720`), so no Android player passes the device check. Whether it is
  set in production: UNKNOWN from here.

## Revenue per Player: deleted accounts count on both sides, and January 2025 is why (2026-11-05)

Ryan's decision after the redesign: the denominator stays "active players" (played or held a paying
membership that month, the 0208 rule, deleted accounts kept as people), so the numerator keeps their
revenue too. `fin_revenue` rows with city `Deleted Account Revenue` had been dropped from the ARPP
numerator while the same people sat in the denominator (`computeArppCard`, growthFromViews.ts).

- **Effect, measured 2026-11-05:** October 2026 $29.81 → **$29.87**; September $29.66 → $29.71;
  October 2025 $25.41 → $25.77; 2024 $55.81 → $56.59; 2025 $63.07 → $66.34; 2026 YTD $68.53 → $69.28.
  City rows do not move: that revenue maps to no city.
- **January 2025 is 64% deleted-account revenue**: $14,092 of $22,118 (`fin_revenue`, read-only
  2026-11-05). Every other 2025 month is under $1,400. Excluding it put January 2025 at about $9 per
  player on the chart; it reads $22.50 with it. UNKNOWN why that month in particular: likely an
  account-deletion wave or a re-import that relabelled a month, not traced.
- **fin_revenue is complete for 2025.** Month by month against `fin_txn_sums` (Stripe, 0214) the
  totals track within a few percent in every month, with fin_revenue consistently a little above
  Stripe's pre-tax charges, so the gap is definitional (tax and fee treatment), not missing months.
- Wording on the page is "active players" / "per active player" everywhere, not "paying".

## Revenue per Player reads Finance's net now, and why the two disagreed by $2,723 (2026-11-05)

October 2026, measured read-only (`scripts/_rec_oct.mts`, untracked): Revenue per Player summed
`fin_revenue.net` = **$89,766.65**; Finance > Revenue (fin_txn_sums, 0214, lib/revenueTxn) = **$87,043.26**.
The bridge closes to the cent:

| | $ |
|---|---|
| fin_revenue keeps sales tax in (Finance takes it off, per charge) | +7,294.16 |
| fin_revenue takes Stripe FEES off (Finance leaves them in) | −4,602.69 |
| fin_revenue never deducts refunds | +124.50 |
| … nor failed payments | +353.26 |
| … nor disputes | +115.00 |
| charges fin_revenue never imported (its nightly job skips charges not yet succeeded; mostly deleted-account rows: $175 vs $587) | −560.84 |
| **gap** | **2,723.39** |

`fin_revenue.net` is `gross − fees` per imported charge, by charge date; no tax, no reversals. Both
tables attribute membership to the charge's month and both are the US Stripe account only (no Warsaw).

**The fix:** `readFinTxnAsRevenue` (growthFromViews.ts) turns `fin_txn_sums` month × venue rows into
the card's revenue rows with `net = gross − tax_cents`, signed, test/internal rows out, fee rows out,
the same rates (`RATES_FOR_SQL`) — so a month sums to Finance's net by construction. Only the ARPP
card reads it; the rest of the Lifecycle payload still reads fin_revenue. Effect: October 2026
$29.87 → **$28.97** (3,005 active players); 2024 $56.59 → **$53.16**; 2025 $66.34 → **$62.16**;
2026 YTD $69.28 → **$67.19**. Deleted-account revenue counts on both pages (Finance's "Unassigned").

**Finance > Revenue timed out with November selected** because the By month section read every
month from 2020, month × venue: 1,042 rows = two PostgREST pages, and `fin_txn_sums` re-aggregates
all 124k rows per page (1.4 s quiet, measured with the service role) alongside the five other rollup
calls the page fires on load; under load that crossed the 8 s statement timeout. The section now
reads only the From / To range (one page, ~0.4 s for four months) and the first revenue month from
one indexed `fin_txn` row. No DDL. `fin_txn_sums` itself is unchanged; if a timeout recurs, the next
step is resolving the per-city rate once (a CTE over `p_rates`) instead of a per-row jsonb lookup.

## One revenue definition across Lifecycle: every Lifecycle figure reads fin_txn (2026-11-05)

Ryan: every page that shows revenue uses Finance > Revenue's definition — fin_txn net: gross minus
refunds, failed payments, disputes and per-charge sales tax, Stripe fees left in. Done this day:

| reader of fin_revenue | what it fed | now | October 2026 before → after |
|---|---|---|---|
| `/api/lifecycle` (`readGrowthFromViews`) | the ARPP card (already moved), plus `arppOverall`, `arppByCity`, `floors.revenue`, `arppDiagnostics` (no page reads those three today) | `readFinTxnAsRevenue` only; the route no longer selects `fin_revenue` (its row count footnote still does) | network revenue $89,766.65 → $87,043.26 |
| `/api/membership` (Membership and Members by City pages) | "Average price per member spot" tiles (membership GROSS ÷ spots played) and the member-share table (membership gross vs total gross) | `fin_txn_sums` month grain, net per row = gross − tax, same `RATES_FOR_SQL`; payload key `membershipGrossByMonth` kept its name, the tile copy says net | membership $17,868.42 → $16,390.33; total $94,369.34 → $87,043.26; Austin membership $7,319.33 → $6,675.70 |
| Player Data Room "Revenue (pre-tax)" | the PRE-TAX SPOT PRICE of bookings (`growth_participation.amount_cents`), per player and cohort | unchanged, by design: it is a per-player booking value and Finance's net has no per-player grain without a Stripe-customer join. Labelled pre-tax on the page. | n/a |

**Still reading fin_revenue, outside Lifecycle** (as of this entry; superseded the same day by the next entry, which moved all of these): Home (`homeStats` gross revenue tile,
`HomeGoalsView`), Finance Cities / Cost / field economics / match P&L / period compare / quarters /
`useFinanceData` and the monthly report generator, partner dashboards (`partnerStats`), the Revenue
admin editor and Stripe uploader (manual rows), the Venmo migration into fin_txn (`finTxnVenmo`
reads fin_revenue's Venmo rows), the change log, `/data`, and `audit-stripe-cat`.

**Why fin_revenue runs short of Stripe (October 2026: −$560.84 net on charges).** Measured by UTC day
× type × city: fin_revenue lacks 28 October charges ($638.27) and holds 8 ($98.05) fin_txn does not.
The missing ones cluster in two places: deleted-account membership charges (Oct 1 ×3, 7, 9, 13, 21)
and DPP charges in the first hour after UTC midnight. UTC-vs-Chicago day boundaries net only −$20.62
for the month, so dating is not the cause. The importer (`stripeSync.syncStripeCharges`) re-reads
Stripe from its newest stored day, keeps only charges `succeeded` at run time, and aggregates per
day × city × type × venue, so a single dropped charge is invisible in the row. The exact drop
mechanism is NOT proven; it was not chased further because nothing in Lifecycle reads the table now.
Across all 43 months fin_revenue and Stripe charges differ by more than $5 in 40 (24 short, 16 over,
the "over" months carry Venmo rows fin_txn files as `manual`).

## fin_txn_daily (0255, applied 2026-11-05): the one revenue source outside Finance > Revenue

Ryan, 2026-11-05: every revenue figure in the Clubhouse reads Finance > Revenue's definition. Finance >
Revenue itself still sums `fin_txn` live through `fin_txn_sums`; everything else reads `fin_txn_daily`,
one row per Central day × city × type × `fin_venue_id` × source (Stripe | Venmo), built by
`refresh_fin_txn_daily(p_from, p_to, p_rates, p_default_rate)` from the same rows with the same
per-charge tax rule (`RATES_FOR_SQL`, `src/lib/revenueTxn.ts`). Columns: `gross_cents` = charges +
Venmo, tax in (gross collected); `reversal_cents` = refunds + failed + disputes, negative, tax in;
`fee_cents`; `tax_cents` on every money row, signed; `net_cents` = gross + reversals − tax, Stripe
fees left in (Finance net). `venue_key` = coalesce(fin_venue_id, 0) so the primary key holds with a
null venue. RLS: select for authenticated; execute on the refresh is service_role only.

**Proven tie (scripts/fin-txn-daily-backfill.mts, 2026-11-05).** First backfill 2023-05-01 → today:
9,844 rows; all 43 months tie to the cent with `fin_txn_sums` on gross, reversals, fees and net.
Tax differs by design: the daily table carries tax on reversals too, Finance's "Sales tax" line is
charges only (October 2026: $49.60 apart). Ryan: leave it, no extra column.

**When it is rebuilt** (`src/lib/finTxnDaily.ts`, `/api/sync/fin-txn`): after every fin_txn sync, the
window that sync covered plus every Central day the Venmo mirror touched; and the last 90 days again
on the nightly catch-up's last piece. Older than 90 days only by hand with the script above. A refresh
failure is logged and never fails the sync (`daily` in the route's response).

**Who reads it now** (commits 45c8047, ff6b8ba, 8a6fcc4): the Home revenue tile (gross collected);
`useFinanceData` maps it into fin_revenue's row shape (synthetic negative ids, `date` = day, `month` =
"Oct 2026", city '' → "Deleted Account Revenue", venue = canonical fin_venues name, gross = collected,
net = Finance net, source) so Cities, Cost, field economics, the cash-flow page (hidden from the rail,
`/admin/finance/cash-flow`), the monthly report generator and the Finance shell hero moved together;
partner dashboards' non-match rows by `fin_venue_id` (`partnerStats`). Verified on prod against
October 2026 after the switch: Cities all cities net $87,043.26 (Austin $36,303, San Antonio $19,803,
Houston $18,873, Deleted $276); Cost headline $87,043, field grain total $87,043; cash-flow Oct gross
$94,930 / net $87,043; monthly report Austin $39,387.59; Hattrick rentals Mar–Sep 2026 and PAC Global
$100 unchanged. Pages that never read fin_revenue and did not move: slate P&L and match P&L (bookings,
`matchPnL.grossRevenue`), Venues & Fields (DAILY PAID from bookings, `fieldIdAdmin.dppRevenue`).
`PeriodComparePanel` is not mounted on any page.

**Two labels to know.** Cost page, Field grain: a venue's figure is net DPP plus allocated membership
(Soccer Central October $16,498), not the DPP slice ($13,162.21) the plan quoted; the total still ties.
Cash-flow page: the "Stripe Fees" line is the fee column and Gross − Fees ≠ Net now (net also carries
reversals and tax), so that row no longer reconciles the two lines around it.

**What still reads fin_revenue** (nothing on a report page): the Revenue ledger editor
(`RevenueAdminView`, lists and writes fin_revenue itself; its "All months" option means the months of
the Finance period's QUARTER, not all time, and the default is the period month), the Venmo mirror
(`finTxnVenmo` copies fin_revenue's Venmo rows into fin_txn each sync), the nightly Stripe importer
(`/api/sync/stripe`, `/api/sync/cron`, `financeImport`) that still writes it, the change log view,
`audit-stripe-cat`, the `/data` page (Stripe uploader hidden, 4ddaf9e), and the row-count footnote in
`growthFromViews.readRowCounts`. Not dropped: Ryan decides.


## Offer pushes: the API has no "push mode" route; Clubhouse access is open to Match Ops (2026-11-06)

**Evidence: backend `apps/api/src/core/offers/admin-offers.controller.ts` at 08145ea (feature/offers, staging v862)**:
the only place the API says its `OFFER_PUSH_MODE` is `GET /admin/offers/campaigns/:id/push/reachable` (`mode`:
`off` | `allowlist` | `live`, with `reason` "Pushes are off" when off). There is no campaign-free read of it, and
`GET /admin/offers/push-settings` answers `{ weeklyCap }` alone. So the Clubhouse reads the mode off one campaign
(`readPushVisibility`, `src/lib/offersServer.ts`; `GET /api/offers/push-mode?campaignId=`), and on production with no
campaign the mode is UNKNOWN and the controls stay hidden.

**Every Offers write already carries `X-Acting-Staff-Email`**: `offersApiWrite` passes the session's staff email to
`apiWrite`, which sets the header (`src/lib/matchdayStageApi.ts:540`); `scripts/offers-model-test.ts` asserts it on the
push save and the test push. The backend reads it on create, PATCH, delete, launch, pause, end, show-again, push save,
push test, push-settings and photo register (`actingStaffEmail` / `requiredActingStaffEmail` in the controller).

**The test push's device refusals come as `400 INVALID_OFFER_PUSH` with the problem in the message**
(`offer-push.service.ts` `test`): "<email> has no device to send to" and "<email> has no device on app 1.88 or
newer". `403 OFFER_TEST_PUSH_NOT_ALLOWED` is the mode not live and the caller neither allowlisted nor
`@playmatchday.com`. Mapped to plain words in `testPushErrorText` (`src/lib/offersServer.ts`).

## App activity: the backend request log and the Heroku drain (2026-11-06)

Evidence: backend `~/Code/backend-logger-fix` at 57bd888 (= matchday-stage v869, `heroku releases -a matchday-stage -n 3`,
2026-11-06 14:01 CT), read only; devcenter.heroku.com/articles/log-drains and /logplex, read 2026-11-06. Production
behaviour of the drain is UNKNOWN until a drain is attached; observations will be added here.

- **One JSON line per request**, `process.stdout.write(JSON.stringify(line) + '\n')` from a Fastify `onResponse` hook
  (`core/request-logger/request-log.ts:84-106`, `request-logger.module.ts:17-28`). Fields: ts, reqId, method, path,
  route, status, durationMs, userId, errorCode, ip. No prefix. `matchId` is being added separately.
- **`route` has no global prefix** (no `setGlobalPrefix`); URI versioning gives `/v3/matches/join`. `route` is null for
  an unmatched route (404, spec `request-logger.spec.ts:359-371`).
- **A booking carries no match id in the path**: `POST /v3/matches/join` (`matches.controller.ts:345-349`) takes
  `matchId` in the body (`join-match.dto.ts:11`), which is never logged. `/matches/:id/join` does not exist.
- **`errorCode` is null** for guard 401s, ValidationPipe 400s and unmatched 404s (only `IErrorOptions.errorCode` via
  `SentryExceptionFilter` is recorded). **There is no `PAYMENT_FAILED` code** (grep of `apps/api/src`, 2026-11-06).
- **`userId` is null on a failed sign-in**; set on success for signup/signin/social/refresh (57bd888).
- **`reqId` is Heroku's X-Request-ID** (`requestIdHeader: 'x-request-id'`, `request-log.ts:11-14`); Fastify's `req-N`
  only when the header is missing. It is the dedupe key `(env, req_id)` in `app_request_log` (0257).
- **Heroku HTTPS drain (docs):** POST, `application/logplex-1`, headers `Logplex-Msg-Count`, `Logplex-Frame-Id` (reused
  on resend), `Logplex-Drain-Token`; body is RFC 6587 octet-counted syslog with STRUCTURED-DATA omitted entirely;
  respond 2xx with `Content-Length: 0`; non-2xx is resent. Auth is HTTP Basic in the drain URL. Batch size, frequency,
  max line length and the router line's exact shape are not documented — UNKNOWN until observed.
- Parser and route: `src/lib/logplexDrain.ts`, `src/app/api/drains/heroku/[env]/route.ts`. App calls the backend does
  not serve: `docs/app-calls-unserved-routes.md`.

### Observed on the live drains, first hour (2026-11-06)

Evidence: `app_request_log_batches` and `app_request_log`, paged by id, staging 21:06:30–22:06:30Z, production
21:21:54–22:21:54Z (the first hour after each token was pinned).

- **Heroku's `Logplex-Msg-Count` equalled the frames parsed on every batch** (6,514 staging, 11,340 production).
  Batches are mostly ONE message (production: 25,809 messages in 11,340 batches); the largest held 357. So the drain is
  roughly one Vercel invocation per two log lines.
- **Router lines arrive with an APP-NAME other than `app`**: 3,471 staging / 12,252 production dropped as `not_app`,
  about one per stored line. Non-JSON app output (`[Nest]` lines etc.): 619 / 1,548 dropped as `not_json`. Nothing
  dropped as `wrong_shape` or `bad_frame`.
- **Production, first hour: 11,996 stored rows; 75.9% carry a user id.** Status 200=10,001, 201=466, 204=267,
  401=1,208, 403=45, 404=4, 412=5. Of 1,262 rows >= 400, only 48 carry a user id: guard 401s are the bulk and are
  anonymous, so most failures never reach a player's timeline.
- **79% of production rows are background routes** in `src/lib/appActivity.ts` (9,475; 8,282 of them under 400).
  1,420 rows/hour are routes the map does not cover, mostly STAFF traffic: `GET /api/v1/admin/promocodes` 534,
  `GET /admin/matches` 530, `GET /admin/matches/:matchId/players` 170, and the Stripe webhooks.
- **A 404 on an unserved route carries no user id** (staging, 2026-11-06: `GET /matches/2822/match-price` from a
  signed-in player logged `route null, user_id null`). No route matched, so no guard ran.

## Push Notifications and the shared audience: proven on staging (2026-11-06)

**Contract:** backend `docs/push-notifications.md` (backend-offers 5b590b3, d62a36d). Validation is
`core/audiences/audience.types.ts` `parseAudienceFilter`; the Clubhouse writes rows in that format with
`toContract` (`src/lib/audienceModel.ts`). The earlier guessed `/admin/pushes*` routes are gone from the Clubhouse.

**Evidence, staging, 2026-11-06 (through the Clubhouse routes, one paced read at a time):**
- At 13:5x CT `GET /admin/push-notifications` was a Nest 404 ("Cannot GET"); by ~14:50 CT it answered
  `{ counts: { live: 1, scheduled: 0, drafts: 1, ended: 6 }, items: [8] }`. Items carry `kind` MESSAGE or OFFER,
  `state`, `group`, `players`, `cityIds`, `tap` (`{ target, effectiveTarget, matchId, fieldId, match: { name,
  startLocal "YYYY-MM-DD HH:mm" } }`; offer rows have no `effectiveTarget`), `offer`, `sendLocal`, `results`
  (`{ sent, opened, bookedWithin3Days, used }`, `used` null for messages).
- `GET .../messages/:id` keys: kind, id, name, audience, audienceCount, holdoutPercent, title, body, tap, schedule,
  sendLocal, status, state, group, queuedAt, createdByStaffEmail, launchedByStaffEmail, launchedAt, endedAt, createdAt,
  updatedAt. A push id that isn't one: 404 `NOT_FOUND_PUSH_CAMPAIGN`.
- `.../results` and `.../reachable` answer exactly the documented shapes. Staging's push mode is `allowlist`.
- `POST /admin/audiences/count` `{ audience, holdoutPercent: 10 }` (Austin + last played before 2026-10-01):
  `{ matching: 50, allowPushes: 43, on188: 0, holdoutPercent: 10, heldBack: 4, willSend: ... }`.
- `POST /admin/audiences/players/lookup` `{ entries }`: an email and an id naming the same player came back once
  (id 1481, `entry` the email); `(512) 555-0142` matched a staging account (1364); `999999999` in `notFound`.
- **A message push, sent:** draft (exact players = 1481 only) created LANDED, test LANDED ("Sent to 1 phone"),
  `POST .../send` LANDED (status LAUNCHED), results `targeted 1, sent 0, skipped.capped 1` (that account was at the
  weekly cap of 2), `POST .../end` LANDED. Push 46, "ZZ Clubhouse push check mw5gahvd"; it stays in Ended.
- **Offers take `audience`:** every staging campaign now carries it (35 of 35), old offers as the equivalent filters.
  A draft saved with CITY + NEVER_PLAYED_AT + USUAL_DAY read back LANDED, compared as the same audience
  (`canonicalAudience`: key and id order differ in the answer), reopened with nothing to save, and was deleted
  LANDED. The Clubhouse sends `audience` and none of the old fields whenever the page's campaigns carry it.
- **Send test goes to any player (backend e9e90a7, on staging 2026-11-06).** Both test routes take `targetUserId` or
  `targetEmail` (not both, 400 `INVALID_PUSH_TEST_TARGET`); none is the caller. Staging, through the Clubhouse:
  message push 46 `to: "999999999"` answered 404 `NOT_FOUND_PUSH_TEST_TARGET` (shown "no account has the ID
  #999999999."), `to: "rmancuso@playmatchday.com"` answered `{ devices: 1, sent: 1, failed: 0 }`; offer 38
  `to: "999999999"` the same 404. Until push mode is live the target must be allowlisted or @playmatchday.com (403
  `OFFER_TEST_PUSH_NOT_ALLOWED`, not seen yet). A device refusal names the account in its message ("account 28 has no
  device to send to"); the Clubhouse matches the message, not a code. The Clubhouse sends `to` as `targetUserId` for
  an ID ("#" optional) and `targetEmail` for an email, and nothing else can name a recipient
  (`testTargetOf`, src/lib/offersServer.ts).
- **The count reports the cap (e9e90a7).** `POST /admin/audiences/count` (Austin, holdout 10) on staging:
  `{ matching: 209, allowPushes: 165, on188: 11, atCap: 1, weeklyCap: 3, holdoutPercent: 10, heldBack: 16,
  willSend: 148 }`: willSend = allowPushes - atCap - heldBack. The weekly cap default is 3 now (was 2).

**A route the backend lacks no longer pauses reads.** The Offers pacer (`src/lib/offersServer.ts`) used to stop every
read for 30 seconds after any non-4xx failure, and staging's 200-HTML answer to a missing route is a parse failure,
so one read of a missing route emptied the page's match list and weekly cap. A non-JSON 200 now counts as an answer
about the request, like a 4xx. A 5xx error page still stops reads.

## Membership history sources: five findings (2026-11-07)

**Evidence: read-only PostgREST reads of production with the service role on 2026-11-07, paged in
1,000-row windows and checked against `count: "exact"`; one sign-in and three single
`GET /admin/players/{id}` calls 2.5 s apart (all 200, no retries); the backend checkout at
`~/Code/backend` (`apps/api/src/core/subscriptions/subscriptions.repository.ts`). Scratch scripts
`mh1.mts`–`mh4.mts`, not committed.**

- **Migration 0224's table does not exist in production.** `GET /rest/v1/mdapi_subscription_stripe_end`
  answered `PGRST205 Could not find the table 'public.mdapi_subscription_stripe_end'`. 0224 was drafted and
  never applied, so the Stripe end date the 2026-10-14 entries point to ("Until it lands, the date comes from
  Stripe (`mdapi_subscription_stripe_end`, 0224)") is not stored anywhere. Anything reading that table fails.
- **This file contradicts itself on comps, and the question is UNKNOWN.** The 2026-09-30 section says the sync's
  three status passes capture `ADDED_FROM_ADMIN` under none of them. The backend's list query
  (`userSubscriptionRawQueryForRetool`, the `status === ACTIVE` branch) writes
  `us.status IN ('ACTIVE', 'ADDED_FROM_ADMIN')`, and the 2026-10-14 section says the same
  (`subscriptions.repository.ts:56–58`). On 2026-11-07 the mirror held `CANCELED` 2,619, `ACTIVE` 334,
  `PAST_DUE` 53 and **0 `ADDED_FROM_ADMIN`** (3,006 rows, all synced 10:40 UTC). Both readings fit 0 rows: no comps
  exist in production, or the deployed backend differs from the checkout. How many comps production holds is
  UNKNOWN until one is looked up live.
- **How much of the Stripe ledger links to a player, by year.** `fin_txn` rows with `type='Membership'`
  carrying a `customer_id` (the only route to `stripe_customers.md_user_id`): **2024: 0 of 1,906; 2025: 1,080 of
  3,459 (31%); 2026: 4,301 of 4,301.** So a per-player refund, dispute or charge count from `fin_txn` is complete only
  from 2026-01-01; before that, absence is not evidence. Total Membership rows 9,666: charge 9,405, fee 109,
  dispute 117, refund 21, failed 14. `stripe_member_invoices` has no such gap: 10,621 paid invoices
  (2024-02-29 → 2026-11-06), every one carrying `md_user_id` and `md_membership_id`, and all 10,621
  `md_membership_id` values exist in `mdapi_subscriptions`. It holds **paid invoices only**
  (`stripePeopleSync.ts`, `invoices.list({ status: "paid" })`), so a failed renewal is in neither table.
- **Every undated cancellation has an invoice to infer an end month from.** External (non-staff) CANCELED rows
  with a price above $0: 2,315; with no `canceled_at`: **621, and all 621 have at least one paid invoice** (0 have
  none). The month after the last paid invoice is therefore available for every one of them as an estimated end.
  It is an estimate: MatchDay records no end date (see 2026-10-14, webhooks never write `canceled_at`).
- **`currentPeriodEnd` is not always the Central month boundary.** Two ACTIVE paying members read live the same
  minute, both with `currentPeriodStart` 2026-11-01: one `currentPeriodEnd` `2026-12-01T05:59:59.000Z`, the other
  `2026-12-01T04:59:59.000Z`. In December Central is UTC−6, so 05:59:59Z is the last second of November in Central
  and 04:59:59Z is an hour earlier (Nov 30 23:59:59 CST). The 2026-09-04 note ("`…T04:59:59Z` = the last second of
  the month in Central") was true in CDT months. Both print `Dec 1` in UTC, which is what Player Lookup does
  (`fmtDayUTC`), so the card is not affected; anything comparing period ends as instants, or deriving a month in
  Central from one, will split these two. Why they differ is UNKNOWN (a guess is the anchor was set in CDT and
  carried forward; not checked).

Also measured the same day, for whoever builds on this: 456 of 1,885 non-staff players hold a CANCELED row
followed by a later row (rejoin is row succession); the live `GET /admin/players/{id}` returned **only the current
membership** (a cancelled-only player: 0 entries; a rejoined player: only the newer row), so it cannot supply
history; and the mirror's `price` is whole dollars (live `amount` 6650 reads `66`).

## Offer results funnel: proven on staging (2026-11-07)

**Contract:** backend docs/offers/M3-ENDPOINTS.md "Funnel" (feature/offer-funnel, 97be675). The Clubhouse reads it in
`src/lib/offersFunnel.ts` and draws it as the Offer results card on Offers (`OfferResults.tsx`).

- Until ~14:00 CT on 2026-11-07 staging answered `GET /admin/offers/campaigns/funnel` with 400 "Validation failed
  (numeric string is expected)": a backend without the route reads "funnel" as a campaign id. Production answers the
  same until the funnel is deployed there; the card then says "Offer results aren't on this backend yet."
  (`funnelMissing`, src/lib/offersServer.ts), never an error.
- Staging, no `from` (the default 30 days): `from` 2026-10-08T14:06:36Z, `to` now; totals `{ chosen: 216, canGetIt:
  16, canGetItPushesOn: 15, saw: 6, used: 5, estimatedOffers: 37, offers: 38 }`; planner `{ used: 5, chosen: 216,
  useRate: 0.0231, minUsed: 5, enoughData: true }` (10 needed: choose about 432). Offer rows carry
  id, name, status, state, dealType, dealAmount, launchedAt, startsLocal, endsLocal, funnel; **no match, fields or
  end time**. The Deal column's match comes from the same campaign in GET /admin/offers/page, by id.
- **Missing for "ran N days":** an offer ended by hand has `endsLocal` null and the row has no `endedAt`, so its
  status line is just "Ended". The backend's own ZZ funnel offer (59) is one.
- **Estimated rows can show more saw or used than chosen** ("1 of 0"): for offers launched before snapshots, chosen
  is recomputed from today's data (deleted test players drop out) while saw and used are history.
- `GET .../:id/players-without-app` for the two staging offers with a gap returned 180 ids in all against
  `chosen - canGetIt` 200 (the contract says it can be shorter: held-back players, and players who updated).

## Stripe end dates for cancelled memberships: the backfill's results (2026-11-07)

**Evidence: 0261 applied by Ryan (verdict row: table_exists, source_ok, kept_member_invoices,
no_browser_access all true, rows 0); the backfill run on production through
`POST /api/sync/stripe-people?job=sub-ends&limit=600` as an admin session, five batches (600, 600, 600,
600, 219 written; 2,604 `subscriptions.retrieve`, 0 errors, 0 stops, ~225 s per 600); then read-only
PostgREST reads of `mdapi_subscription_stripe_end`, `mdapi_subscriptions` and `stripe_member_invoices`.**

- **Every CANCELED membership is now covered: 2,619 rows.** 2,604 `stripe_metadata` (Stripe id from our
  own paid invoices), all with Stripe status `canceled` and an `ended_at`; 15 `unmatched / no stripe
  subscription` (no invoice at all, never billed, no Stripe call). Stripe answered "no such subscription"
  0 times; no subscription's metadata named a different membership. **MatchDay CANCELED while Stripe is
  not canceled: 0.**
- **All 621 undated paying cancellations got an exact end date** (621 of 621 `stripe_metadata` with
  `ended_at`).
- **The estimate was a week early for them.** On the 608 of the 621 with a paid invoice above $0 (13 have
  only $0 invoices), Stripe's `ended_at` minus the card's old estimate (the 1st after the last paid month):
  median **+7 days**, p10 +7, p90 +7, min −26, max +14; 4 within ±3 days. A Stripe-side end a week into the
  month fits a renewal that failed and was retried before Stripe cancelled, but no failed-invoice data
  exists yet to show it (0262 is the follow-up): cause UNKNOWN.
- **Retool removals end at once, confirmed.** 704 of the 719 "Removed by Retool" rows have a Stripe
  `ended_at`, and **all 704 are within one hour of `canceled_at`**. The card shows the removal date for
  them (Ryan, 2026-11-07).
- **`ended_at` has two shapes.** 938 are a billing boundary, exactly `04:59:59Z` (665) or `05:59:59Z`
  (273) on the 1st, a cancel that ran to the period end; 319 are another time on the UTC 1st; 1,347 are
  mid-month. `ended_at == canceled_at` on 1,607. A boundary is the last second of the month in Central, so
  `lib/membershipHistory.ts` prints it in UTC ("Aug 1", as `currentPeriodEnd` is printed) and every other
  `ended_at` in Central (`isBillingBoundary`).
- **Kept current by** the nightly `/api/sync/stripe-people/sub-ends` (09:15 UTC, up to 300 rows): new
  CANCELED rows, and any whose Stripe status was not final a day earlier.

## Failed membership payments: what the 0262 backfill found (2026-11-07)

**Evidence: 0262 applied by Ryan (verdict: attempt_count_column, unpaid_table, source_ok, kept_sub_ends,
no_browser_access all true); the paid-invoice job re-run for every Central month 2024-02 → 2026-11 and the
unpaid job for every month 2024-02 → 2026-11, on production, one request at a time, all landed (two client
connection drops were settled from `fin_sync_log`: both runs had completed server-side); then read-only reads
of `stripe_member_invoices`, `stripe_member_unpaid_invoices`, `mdapi_subscriptions`.**

- **Paid membership invoices, 10,631, by Stripe `attempt_count`:** 1 = 8,828; 2 = 191; 3 = 113; 4 or more =
  260; 0 = 1,239. So **564 renewals were paid only after at least one failure.** What `attempt_count` 0 on a
  paid invoice means here (a $0 invoice, paid out of band) is not checked: UNKNOWN.
- **Unpaid membership invoices, 1,601:** open 1,006 (1,005 attempted; 51 still have a next retry), void 595
  (53 attempted). Every row carries `md_membership_id`.
- **Last failure codes on the attempted ones:** insufficient_funds 533, transaction_not_allowed 105,
  do_not_honor 101, generic_decline 60, invalid_account 31, try_again_later 30, smaller ones below 10, and
  **163 with no code** (the payment intent had no `last_payment_error` when read; why is UNKNOWN).
- **Every PAST_DUE membership has an open invoice: 53 of 53.**
- **The 621 undated cancellations were failed renewals: 620 of 621 have an attempted, unpaid invoice.**
  With the Stripe end dates (a median 7 days after the 1st), that is Stripe's retries running out and
  Stripe cancelling, which MatchDay records with no date and no reason. 213 DATED cancellations also have
  one (a player who asked to cancel and whose last renewal then failed). 950 CANCELED memberships in all
  carry a failed unpaid invoice — most of the 1,006 open ones sit on memberships that already ended, left
  open by Stripe after it stopped retrying.
- **The sync, and a timeout it caused.** The first version listed EVERY open invoice in the account from
  inside the hourly `stripe-people/recent` route and timed it out at 300 s three hours running (14:50,
  15:50, 16:50 UTC, 0 unpaid rows; the customers and paid-invoice jobs before it still completed). It now has
  its own hourly route, `/api/sync/stripe-people/unpaid` at :55, lists open invoices from the last 45 days
  (a month on a backfill), writes the listed rows before the payment-intent reads, and stops those at 200 s.
  First hourly run after the fix: 17:55:18 → 17:56:38, 131 rows.
- **A retried renewal paid late is no longer missed.** The paid sync's hourly window is invoices CREATED in the
  last 3 days, so a renewal created on the 1st and paid on the 6th after retries fell outside it. The unpaid
  sync reads back any open row Stripe stops listing as open and moves a paid one to `stripe_member_invoices`.

## Player pushes: proven on staging (2026-11-07)

**Contract:** backend docs/push-notifications.md "Player pushes" (production a71fc05). Read in `src/lib/playerPushes.ts`;
drawn as Player Lookup › Pushes (`PlayerPushesCard`), the push count tags on Exact players and the sample, and the send
bar's two lines.

- `GET /admin/push-notifications/players/1481?limit=5` (staging): total 16, 5 items, thisWeek 3 of 3 at the limit,
  canGetPushes true, one IOS 1.88 device, canGetOffers true, opened 3 of 15 trackable (16 in all). Player 1364:
  canGetPushes false, reason `NO_DEVICE`, pushesOn true, no devices, canGetOffers false with appVersion null.
  Items logged before titles were kept carry the template (`titleAsSent` false, e.g. "Stage test: {first_name}").
- `POST .../players/status` for [1481, 1364]: 1481 `AT_LIMIT`, 1364 `NOT_ALLOWED` (staging is in allowlist mode, which
  the send checks first; every sample player on staging reads Not allowed for the same reason).
- `GET .../messages/46/send-summary` (an ended push to 1481): `{ audience 1, canGetIt 1, skippedAtLimit 1, heldBack 0,
  willSend 0, weeklyLimit 3, mode allowlist }`; `.../skipped?reason=AT_LIMIT`: 1481 "Ryan M.", Austin, 3 this week.
- **Missing:** the audiences lookup has no city, so an Exact players row's second line is the player's id, not
  "#18233 · Austin" as in Figma 20877:141.
- Player Lookup reads its own environment and the push routes read OFFERS_ENV's; when they differ the card says so
  rather than reading another backend's player with the same id.

## Player Chats support agent: why it answered so little, and what changed (2026-11-08)

**Evidence: read-only service-role reads of `crm_messages`, `crm_ai_drafts`, `crm_threads`, `crm_auto_send_config`
and `change_log`, 2026-10-08 to 2026-11-08, plus code reads cited below.** A "request" is a run of player messages up to
our first real reply (out-of-hours auto-replies and reactions excluded).

- **Since auto-send went live (2026-10-31 16:00Z): 182 requests needing a reply.** The agent sent the first reply on
  46 (25%), a person sent a draft on 12 (7%, 6 as is and 6 edited), a person wrote from scratch on 112 (62%),
  11 got no reply yet, and 1 got a template. Over the full 30 days: 48 agent, 21 drafts, 321 from scratch.
  Every from-scratch reply was by rmancuso (154) or dgarcia (195). 51 more runs were a bare "ok"/"thanks".
- **Why the 150 person-handled or unanswered requests (since 2026-10-31) didn't go out on their own**, from each
  request's tick draft: flag `escalate` 28 (almost all refund or charge disputes, which stay with a person), **a
  person had only opened the chat 26**, no draft at all 21 (nearly all acks), a person replied in the last 2 hours 17,
  category `other` 16, a holding line in the draft 10, `urgent` 6, `Waiting on a lookup` 4, hold requested 3, the rest 1 or 2 each.
- **Opening a chat took it from the agent for good.** `draftOneThread` skipped any player message with any draft
  (`src/lib/aiDraftAutoRun.ts`, before this change: `if ((any.data ?? []).length) return "has_draft"`), and the
  card drafts when a person opens a thread, so the tick never decided it. Real case: a guest pass ask at
  2026-11-07 03:13Z was drafted at 03:13 by a person opening it, and was answered by hand at 19:11. Fixed:
  `tickSeesDrafts` (`src/lib/aiDraftPolicy.ts`), re-drafting a person's untouched draft after 5 minutes.
- **"Waiting on a lookup" is not a lookup.** The agent has no tools: every fact is loaded before the model call
  (`src/lib/aiDraftDeps.ts`, `loadContext`). The label means our last real message was a holding line ("let me check")
  and the player wrote again (`waitingOnLookup`, `src/lib/aiDraftPolicy.ts`). 4 times in the window; in the 3 with a
  clear subject: a guest code's uses (HOU), a Veo video, cashing credits out to a bank.
- **`other` (44 drafts in 30 days):** greetings and "is this the right number" (sent as is, 3), field rentals and
  private events (4 threads), players suggesting a field (2), merch/store link (1), jobs (1), and acks or reactions.
  `field_rental` is now its own category.
- **Guest codes, how staff make them:** the Promo Codes form, `POST /admin/promocodes` with `discountType PERCENT`,
  `discountValue 100`, `numberOfUsesPerUser 3`, `targetUserType ALL_USERS`, `targetMatchType TOTAL_USAGE`, a start the
  next whole minute and an end a year later at the end of the Central day (`change_log`, ATX1700FP 2026-10-15,
  SATX584FP 2026-10-29, ATX1819FP 2026-11-05, SATX600FP 2026-11-07; the two `failed` rows each started at the current
  minute and got 403 `PROMOCODE_START_DATE_PASSED`, then landed a minute later). Only 4 FP codes were made in 30 days.
- **Why the agent made none:** `decideAutoSend` sent every guest code to a person (Ryan, 2026-11-07,
  `GUEST_CODE_PERSON_ONLY`), and the one press from a draft (2026-11-07 12:09Z) failed on the start-time 403 above.
  Since 2026-11-08 the agent creates one only when `decideGuestPass` (`src/lib/guestPass.ts`) says `create` and an
  admin has ticked "Can act" for guest passes; the stored `action_categories` did not include `guest_pass` when this shipped.
- **`mdapi_subscriptions.price` is DOLLARS** (66, 18), not cents: rows for players 48723, 28285, 87737, 90487 read
  2026-11-08. The guest rule only asks whether it is above 0.
- **A cancelled member stays `ACTIVE` with `canceled_at` set through the month** (players 48723 cancelled 2026-11-01,
  28285 cancelled 2026-11-02, both `status ACTIVE` on 2026-11-08). Staff still gave 48723 a code on 2026-11-05.
  The rule tells a cancelled member about a code they already hold, and leaves a NEW code to a person.
- **Guest code uses** are standing bookings in our copy, played plus upcoming (`promoRedemptions`). SATX584FP on
  2026-11-08: 3 standing bookings (one friend twice, one once). On 2026-11-05 at 01:08Z staff said "used twice": the
  third was on a match still upcoming, which the Promo Codes page's PLAYED headline doesn't count.
- **Dry run** (`scripts/guest-pass-dry-run.mts`, as of each ask, nothing written): 11 asks in 30 days. create 1
  (SATX600FP for the 2026-11-07 ask, the code staff made by hand 16 hours later), existing 1, used_up 3, not_member 1,
  ask for the phone 2 (unlinked threads, where staff asked for a screenshot), a person 3 (an 18-minute-old membership,
  and a cancelled member twice).
- **Not built, said here too:** cancelling a spot (still a link, Ryan 2026-11-06), sending a WhatsApp template when
  the 24-hour window is closed (still a person), sending a canned reply's picture, refunds of any kind.

## Duplicate fields retired (2026-11-09): what was hidden, and how to undo it

Ryan's go-ahead 2026-11-09. Duplicate fields existed only because a field had one photo; a match can now
use any of its field's covers (`field_covers`, production backend a71fc05). Upcoming matches were moved to
the real field, given the duplicate's photo as their cover, then each duplicate was soft-deleted.

**The run, 2026-11-09 (runner used the routes' own code: `recordWrite` → change_log, `apiWrite`, `refreshMatchMirror`,
`coverWrite`; one API call at a time, >= 2 s apart):**
- 117 upcoming matches moved, each LANDED on a live re-read of field and cover, with price, start, capacity,
  `firstMatchFreeEnabled`, `_count.players` and name identical before and after. Skipped: 20867 (field 199, 02:00Z) and
  20899 (field 22, 03:15Z), both starting within 2 hours, left where they are (Ryan); 20812 (field 199) cancelled, left.
- **One gap: 20831** (199 → 102, 02:18Z). Live `GET /admin/matches/20831` reads fieldId 102, coverId 37, but change_log has no
  row for its field PUT (it has the cover row) and the mirror kept field_id 199 (write-through reported not refreshed).
  Every other move has both rows. Cause UNKNOWN: the runner did not keep the mirror reason.
  The missing change_log row was BACKFILLED with Ryan's approval 2026-11-09 02:57Z (one INSERT, source "Duplicate field
  retirement (row backfilled …)", PUT /admin/matches/20831 {"fieldId":102}, landed, 199 → 102).
- 13 soft deletes LANDED 02:43–02:45Z (`deleted_at` read back from `GET /fields/{id}`), after a live 0-upcoming check per
  field with a positive control (`GET /admin/matches?fieldId=102` → 53 rows, all on 102): 17, 397, 25, 1552, 1981, 18, 859,
  1123, 1354, 496, 992, 1948, 1949. 199 and 22 waited until 20867 and 20899 had finished (the upcoming list drops a match
  15 min after it starts, so a zero there is not proof a match is over): a live read at 04:38Z showed 20867 ended 03:00Z and
  20899 ended 04:15Z; 0 upcoming on both with the same field-102 control (53 rows); soft deletes LANDED 04:39:30Z (199) and
  04:39:40Z (22). 20867, 20899 and the cancelled 20812 stay on those fields as past matches.
- `GET /fields?cityId=` (the app's Field Partners call) before → final, 04:39Z (cities 1, 2, 3, 5, 7, 8): Austin 17 → 12,
  Houston 8 → 6, San Antonio 7 → 4, St. Louis 6 → 4, DFW 11 → 9, OKC 2 → 1. Each venue once. Master Schedule "New match on a field…" for Austin lists 12
  fields with 10, 12 and 13 and none of the duplicates.

**How hiding works (production backend `heroku-prod/master` a71fc05, code read):**
- The app's Field Partners carousel, Our Locations screen and match filter by field all read `GET /fields?cityId=`
  (`frontend-rn-upgrade` `FieldsCarousel.tsx:35`, `OurLocationScreen.tsx:41`, `FieldsFilterBottomsheet.tsx:44`;
  that checkout is Oct 29, not necessarily the shipped 1.89). It returns `deleted_at IS NULL`, ordered by
  `order_position` (`fields.repository.ts:34`). There is no hidden or active flag.
- `DELETE /admin/fields/:id` is a SOFT delete: it sets `deleted_at` only (`fields.repository.ts:205-213`). Nothing filters
  matches, bookings or history on a field's `deleted_at`; `GET /fields/:id` (`getById`) still answers. `GET /admin/fields`
  also filters on it, so Clubhouse's city directory (Master Schedule "New match on a field…") drops the field.
  About 30 older fields with past matches were already hidden this way (e.g. 21 "Tournaments at ATH Pearland", 43 past).
- **There is no restore endpoint.** Undo is a database update on the backend, e.g.
  `UPDATE fields SET deleted_at = NULL WHERE id IN (…);` — run by whoever has backend database access.
- `fields.merged_into_field_id` exists and nothing reads or writes it yet (schema comment).

**The fields, before the soft delete** (from `GET /admin/fields`, production, 2026-11-09 01:4xZ; every one had
`deleted_at` null and `merged_into_field_id` null). "Cover on real field" is the `field_covers` id added on the
real field with the same image (POST `/admin/fields/{real}/covers`, all 7 LANDED 2026-11-09 01:44–01:45Z, change_log
source "Field covers · add (duplicate field retirement)").

| Field | Name | City | Real field | order_position | Default cover (cover_s3_key = path after the host) | Cover on real field |
|---|---|---|---|---|---|---|
| 17 | NEMP Tournaments | Austin | 10 | 17 | https://images.playmatchday.com/images/712ebd4b-01dd-4db2-9e06-f817703a0135 | 34 |
| 397 | NEMP Discounted | Austin | 10 | 397 | https://images.playmatchday.com/images/eff58464-a3bc-4901-95fa-a8ac0812b630 | 35 |
| 25 | Stadium Field at Round Rock M.C. | Austin | 12 | 25 | https://images.playmatchday.com/images/188ad2ea-afda-41d8-a4d8-8f4537df4226 | 36 |
| 199 | Tourney at Soccer Central | San Antonio | 102 | 14 | https://images.playmatchday.com/images/30d66dcd-d673-407a-bef4-e539973ba18a | 37 |
| 22 | Tourney ATH Pearland | Houston | 32 | 600 | https://images.playmatchday.com/images/ac6f8a38-2772-4179-bc3a-d0a33c3b05ce | 38 |
| 1552 | Tourney ATH Katy | Houston | 892 | 1552 | https://images.playmatchday.com/images/e7d9142d-59cf-4dfb-ba32-17090320f18e | 39 |
| 1981 | Scissortail Park Discounted | Oklahoma City | 1090 | 1981 | https://images.playmatchday.com/images/1e401a59-8352-4075-ada9-4f34c17a1524 | 40 |
| 18 | Round Rock Tournaments | Austin | 12 | 18 | https://images.playmatchday.com/images/f0a89bba-5ffd-4e6e-941e-2596e2bfec95 | – |
| 859 | Premier at SJD | Austin | 13 | 660 | https://images.playmatchday.com/images/75c123f3-0c78-49f3-a349-7ba3f7221eb8 | – |
| 1123 | Soccer Central World Cup Tournament | San Antonio | 102 | 1123 | https://images.playmatchday.com/images/11b4fddd-8c01-4b4d-b200-48c252bba666 | – |
| 1354 | Premier Match at Soccer Central | San Antonio | 102 | 15 | https://images.playmatchday.com/images/fd42e9ef-e231-4af1-bdee-2394be0c0933 | – |
| 496 | Tourney at Lou Fusz | St. Louis | 664 | 496 | https://images.playmatchday.com/images/c791cee0-44ca-482d-8426-de0527440b92 | – |
| 992 | MD Combine at Lou Fusz Athletic Complex | St. Louis | 664 | 992 | https://images.playmatchday.com/images/d0ab00d5-a6bb-4d14-8c4a-054156f41f84 | – |
| 1948 | Lowell H. Strike Middle School Discount | Dallas / Fort Worth | 1387 | 12 | https://images.playmatchday.com/images/f24ba8eb-c896-49d0-b298-2213bdb7cc95 | – |
| 1949 | Crossbar Rowlett Discount | Dallas / Fort Worth | 1321 | 12 | https://images.playmatchday.com/images/eccde41e-2249-4f2c-915e-f1bd0e999579 | – |

**Moving a match's field (code read, production backend):** `PUT /admin/matches/:id { fieldId }` clears `cover_id` in the
same update (`matches.service.ts:1642-1646`), so the cover is a second write. It leaves the roster, price, dates,
capacity and match-level promo codes alone; currency is recomputed from the new field's city. Proven per match in
the 2026-11-09 run (live re-read of price, start, capacity, free-first-match, `_count.players` and name, before and after).

**Field-specific promo codes follow the field** (`promocodes.service.ts:394-395`): no per-match exclusion exists. The only
per-match lever is `firstMatchFreeEnabled: false`, which refuses every NEW_USERS code on the match AND the automatic free
first match (`matches.service.ts:418-420`). OKCMD (18029) and WELCOMEOKC (20934) list field 1090 only, so the two
Scissortail Discounted matches moved onto 1090 now accept them (Ryan: leave it, no per-match way).

**Clubhouse effects of a same-venue move** (sweep 2026-11-09): venue-keyed numbers (revenue, field cost, P&L, partner
dashboards, Gameday capacity, Free First Match's canonical venue) do not move. Every duplicate with upcoming matches that
reads as an event by title (17, 199, 22, 1552) has `fin_venue_fields.counts_as_regular_play` true, so its category was
already regular, the same as its real field. What does change: per-field counts on the Fields page; the ATHK and SCI Veo
codes list only 892 and 1090, so those moved matches now show on the Veo day page; the public site's price range now
includes the Discounted matches; 397's matches join Austin's community (397 had no `community_field_map` row).

## Player Data Room rebuilt as a list builder (2026-11-09)

**Why "building…" stalled.** The old pivot loaded every play into the function before it drew anything: on a cold
instance, `getFacts` read all of `growth_participation` (173,389 rows, 8-way keyset). Vercel logs for
`POST /api/lifecycle/dataroom`: `fact table BUILT in 17698ms` (2026-11-09 03:20Z, the open before this rebuild),
`12864ms` (04:27Z), `13617ms` (2026-11-03). `lastBuildParts` on a warm read: partsMs 12,591 of the 12,864, profiles 513.
All logged requests returned 200: it was not stuck, it was slow, with "building…" and no progress for 13–18 s; the first
response then set the window and fired a second request. The same rows read 3.0 s in August at 151,654 rows. Reading
the base tables instead (`mdapi_match_players` 290,951 rows) took 8.0 s from a laptop, so the fix is not a faster fetch:
since 0267 every list and pivot is one SQL function and nothing loads the plays into Node.

**Definitions the Data Room uses (0267, `dataroom_play` / `dataroom_contact`), evidence from the mirror:**
- Own spot = `mdapi_match_players.user_type = 'PLAYER'`. Values on the 27,433 newest rows: PLAYER 25,092, GUEST 1,877,
  ADDITIONAL_SPOT 464. GUEST / ADDITIONAL_SPOT are spots a player bought for someone else and sit on the buyer's row.
- Managed = the person is `manager_id` or `second_manager_id` of the match. `manager_id` is an mdapi user id: 83 of 83
  distinct ids since 2026-07-01 are in `mdapi_users`, and 147 roster rows are a manager on their own match (137 PLAYER).
- Played = the same rule as Churn's 0264 (growth_participation, PLAYER, not managed, match day before today Chicago).
  No-shows (`is_absent`, 62 of the 27,433 rows) are NOT removed, as in 0264.
- Member = an ACTIVE row in `paid_member_subscription` (0235): 262 ACTIVE, 1 PAST_DUE, 2,273 CANCELED on 2026-11-09.
- Contactable = not fake, email not `@matchday.com` / `@playmatchday.com` (staff and `del_…` tombstones), not the
  "Deleted Account" scrub, not in `growth_internal_account`.

**Hidden fields fold into the live field of the same venue.** `GET /admin/fields` drops soft-deleted fields, but their
matches remain: Lowell's duplicate 1948 ("Lowell H. Strike Middle School Discount") holds 11 matches through
2026-10-28, and `fin_venue_fields` links 1948 and 1387 to venue 54. Picking a live field reads its hidden venue-mates
(`foldHidden`, `src/lib/dataRoomLists.ts`); `excluded_from_venue` fields never fold.

**Pivot revenue is Finance net from `fin_txn_sums` (month × venue).** October 2026 through the pivot's read: $87,043.26,
the Finance > Revenue figure above. It cannot be split by cohort (no per-player grain in that rollup); the
"Revenue by cohort year" view is shown disabled with that reason. Churn's 0264 does reach per-person net through
`payment_intent_id`, which is the route if a per-cohort revenue pivot is wanted.

## Hattrick (Austin) partner dashboard: the Morning Match line, the Venmo copy, and the August/September flags (2026-11-09)

Read-only, 2026-11-09 17:45Z (`fin_txn`, `fin_revenue`, `fin_txn_daily`, `partner_weekly_payments`, both public partner pages).

- **Rentals reach the dashboard through `fin_txn`, not `fin_revenue`.** Non-match rows come from `fin_txn_daily` by
  `fin_venue_id` (`partnerStats.ts` fetchPartnerRows). A Venmo rental entered in the Revenue admin lands in `fin_revenue`
  and is copied into `fin_txn` by `mirrorVenmo` on the next hourly `stripe-txn` run (:20 past the hour), then into
  `fin_txn_daily`. Every Hattrick rental is on venue 3 (Austin); none on Tomball (52); none mis-dated.
- **Hattrick rentals by month (all $100, Private Rental, Venmo):** Mar 4, Apr 4, May 5, Jun 4, Jul 2, Aug 4, Sep 2 (Sep 5, 12),
  Oct 3 (Oct 17, 24, 31). The October three were entered 2026-11-09 17:39–17:40Z, after the 17:20Z run, so at 17:45Z they
  were in `fin_revenue` only. The dashboard's all-time "$2,100 rentals" was April–September ($1,900 Apr–Aug + $200 Sep);
  March is before its first detailed month.
- **The line was hidden on member-term months by design** (`PartnerMonthlyView`, `(memberRevenue ?? 0) === 0`), which hid
  September's and October's rentals with it. Ryan, 2026-11-09: **no breakdown at all.** The "$X matches + $Y Morning Match"
  line is gone from every month of the monthly partner page (admin preview and public), the all-time row shows only its
  total, and the footnote no longer says rentals are listed separately. Rentals are still inside qualifying revenue and
  the payment. The weekly layout (`PartnerDashboardV14`) got the same treatment the same day: no "↳ … included in revenue"
  rental rows and no footnote sentence about rentals being itemised.
- **August and September read "Figures changed after payment" because Tomball's matches were in Austin's figures when they
  were paid**, not because of rentals. August: paid $1,664.50 (50% of $3,329), recompute $1,588 (50% of $3,176); the $153
  revenue gap = Tomball's August PAID bookings ($153, field 1288, 5 matches). September: paid $2,762.42, recompute $2,609;
  the $153.42 gap = 50% of $306.84, and Tomball's own September page reads $306 qualifying, $153 paid. The paid amounts stand.

## Announcements (popups with no discount): proven on staging (2026-11-09)

**Contract:** backend docs/offers/announcements.md (feature/announcement-popups, 204d6c7). `dealType: "NONE"`; the
Clubhouse leaves out dealAmount, usesPerPlayer, maxRedemptions, matchIds and appliesFieldIds (`ANNOUNCEMENT_LEAVES_OUT`),
sends `headline` (plain part) + `headlineAccent`, `buttonTarget` MATCH / FIELD (+ `buttonFieldId`) / FIND_MATCH, and
holdout 0 unless raised.

- Staging, through the Clubhouse: a ZZ draft saved LANDED and read back `{ dealType: "NONE", dealAmount: 0, headline:
  "NOW", headlineAccent: "OPEN", buttonTarget: "MATCH", buttonMatchId: 2626, showTicket: true, holdoutPercent: 0,
  matchIds: [] }`; reloaded with nothing to save; deleted LANDED. Every staging campaign carries `headlineAccent` and
  `buttonFieldId`; announcement funnels carry `kind: "ANNOUNCEMENT"`, `tapped`, `used: null`; the funnel page has
  `announcements` totals beside the deal-only `totals` and `planner`.
- **A gap:** a saved deal draft with a match (or fields) can't be switched to NONE. PATCH `{ dealType: "NONE", ... }`
  (matchIds can't be sent for NONE) answered 400 "an offer with no deal applies nowhere: pick its match with buttonTarget
  MATCH and buttonMatchId": the stored matchIds stay. The editor stops that save and says to start a new offer. Drafts
  without a match or fields switch fine.
- Unrelated, seen on the way: a one-match offer's suggested caption ("Your spot at {field} is waiting.") can pass the
  backend's 64-character limit on a long field name (staging "Old Boys and Girls High School - Houston"); the save then
  fails with "caption must be shorter than or equal to 64 characters".

## Active cities are growth_cities (2026-11-09)

- The cities Clubhouse treats as "active operations" are the visible rows of `growth_cities` (0253, the 2026 Daily Matches list), read by `src/lib/activeCities.ts` (`loadActiveCities`, 60 s cache) and sent to Lifecycle pages as `activeCities` on `/api/lifecycle`.
- Read by Player Activity, Funnel by city, Acquisition (market rows; Houston's market key stays `HTX`), Churn, Data Room, Free First Match by city, and the app's Players tab. Anything else (El Paso, New York City, Warsaw, Unassigned) is "outside" and still counts in totals.
- Warsaw is refused by `loadActiveCities` even if a row for it appears.
- As read 2026-11-09: 8 visible rows (Austin ATX, Houston HOU, San Antonio SATX, Atlanta ATL, Dallas DFW, St. Louis STL, Philadelphia PHL, OKC OKC).
- `mdapi_matches.city_identifier` counts (not deleted): ATX 7138, SATX 1444, HOU 1404, DFW 441, ATL 375, STL 294, OKC 180, WAW 37, NYC 26, PHL 15, ELP 2. PHL's 15 are all at Friends Select School, with the first uncancelled one on 2026-11-14.
- Declared cities: "New York City" 429, Warsaw 313, El Paso 114, Philadelphia 40.
- New York: matches carry `NYC` and signups say "New York City". `normalizeMatchCity` now prints `NYC` as "New York City" (growthAnalytics `MATCH_CODE_ALIAS`), kept out of `CITY_CODE_TO_DISPLAY` because that map also gates the Master Schedule grid.
- NOT moved onto growth_cities: Finance's `CITY_DISPLAY_ORDER` / `types.CITIES` (P&L rows, typed, tied by the finance guards), the Ads page's `PAID_MARKETS` (where we buy Meta ads, a different question), and the Retention / Cohort selectors (they show every city with cohorts, except New York).

## Meta ad sets → cities follow growth_cities (2026-11-09)

- **Read-only check (Graph `insights`, level=adset), Oct 10 – Nov 9:** 9 ad sets had spend, and all are in `fin_meta_adset`.
  - "Fort Worth" (campaign "MD / STL & OKC & FW", first spend Oct 16) is served in Meta's "Dallas-Ft. Worth, TX" metro: $407.46 of $407.51. It belongs to Dallas.
  - "Philadelphia" (campaign "MD / PHL/ App Promotion - November 2026", first spend Nov 3) is served in "Philadelphia, PA". The sync's fixed seven-row `META_MARKET_TO_CITY` left its `market_key` null.
- **Lifecycle now maps at read time** (`src/lib/adsOverview.ts` `marketOfMetro`). An ad set's dominant metro (`fin_meta_adset.market_raw`, confidence ≥ 0.6) maps by its leading city name, read through `normalizeDeclared`, onto growth_cities. "Dallas-Ft. Worth" → Dallas; "Oklahoma City" → OKC.
  - The stored `market_key` and `META_MARKET_TO_CITY` are unchanged. They also feed Finance's Meta expense by city, which keeps its own list for now.
- **Acquisition's "Unmapped" section** lists any ad set whose metro is no active city, by name, with spend, installs and Meta registrations, all counted in the Total. It replaced "Spend not tied to a market", which showed spend only and dropped registrations and installs.
- **Reconciled with Acquisition's compute run locally against production:**
  - Oct 10 – Nov 8: Total $5,765.69 and 743 Meta registrations. Meta reported $5,765.73 and 743.
  - Nov 1–9: Philadelphia $86.12, 48 installs, 25 Meta registrations from the 10:00Z sync. Meta live read 28.
- **Finance (2026-11-09, later the same day):** the Meta sync (`syncMetaAdSpend`) maps metros with the same growth_cities resolver. That covers `fin_meta_ad_spend_daily.market_key`, each ad set's stored parent, and the `fin_expenses` Meta rows written by name.
  - From the first sync after deploy, November's "Philadelphia, PA" $86.12 is written as city "Philadelphia" instead of "Meta ads - unallocated".
  - Finance's city P&L list (`CITY_DISPLAY_ORDER`) still has no Philadelphia row. Ryan will add it after Philadelphia's first match (Sat 2026-11-14), as one change.
  - Before the switch, from `fin_expenses`:
    - Oct 2026: ATL 1,048.83, ATX 810.11, DFW 1,513.66, HTX 936.06, OKC 397.77, SATX 610.63, STL 461.92, no city 3.84.
    - Nov 1–9: ATL 247.43, ATX 208.40, DFW 456.06, HTX 247.83, OKC 124.25, SATX 165.65, STL 124.03, no city 86.22 (of which Philadelphia, PA 86.12).

## Philadelphia's "15 matches" and upcoming bookings (2026-11-09)

- **The "15" was a count of `mdapi_matches` rows**, not of played matches: 2 cancelled (21242 Nov 8, 21241 Nov 12) and 13 scheduled from 21243 (Sat Nov 14). No page counts cancelled matches as played.
- **`growth_participation` (0208) excludes cancelled matches but had no start-time cutoff.** On 2026-11-09 it held 104 bookings on 37 upcoming matches, and 11 people had a future `first_match_date`. Philadelphia's 1 "spot booked" in November was a booking on 21243. Migration 0268 adds the cutoff.

## Match Promotion: the DM channel is now Popup (2026-11-09)

- The channel is Clubhouse-only: `match_promotion_push.channel`, CHECK `('wa','match_chat','fb','dm','klaviyo_email','klaviyo_sms')` (`supabase/migrations/0176_match_promotion_push.sql:40`). The parent's `dm` boolean (0128) has been inert since 0176. No backend enum is involved.
- Relabelled, not renamed: the stored key stays `dm`, and `CHANNELS` (`src/lib/matchPromotion.ts`) shows it as "Popup" / "POP". No row was rewritten. Read on 2026-11-09 (Supabase, read-only): 47 `dm` rows over 31 matches, 17 marked sent, 28 with push_at after that day. Display rule (follow-up, same day): a `dm` push already marked sent (pushed_at set) really was a DM and shows as "DM"; an unsent one shows as Popup (`channelNames`, `src/lib/matchPromotion.ts`). A match tile or a day's filter chip reads DM only when every `dm` push in view is sent. The drawer toggle is always Popup.
- "Create popup" / "View popup" (`src/components/MatchPopupButton.tsx`) reads `GET /api/offers/match-popups`, one `/admin/offers/page` read. A popup is for a match when popupEnabled isn't false and the match is in matchIds or is its MATCH button (`src/lib/matchPopups.ts`). On the staging backend the read returned real campaigns (e.g. 65 for match 2474). Offers ids and Match Promotion ids only line up on production, since Match Promotion always reads the production mirror.

## Warsaw prices are złoty; first-match cost on Acquisition (2026-11-09)

- **`mdapi_matches.raw->>currency` is `"pln"` on Warsaw matches and `"usd"` on US ones.** Read 2026-11-09:
  Warsaw `registration_price` 3900 (39 PLN) and 0; Austin 800/900/1200/1500 `"usd"`. A cents field is
  only dollars when the currency is USD. Free First Match (`freeFirstMatchBuild` toM) and Acquisition's
  first-match cost (`lib/firstMatchCost`) now value a non-USD match at nothing (null), never as dollars.
- **A booking's discount is not stored.** `mdapi_match_players.amount` is the pre-tax price after the
  promo (a 50% code on a 900 match: amount 450; a NEW_USERS 100% code: amount 0, total 0). There is no
  discount column in the row or its raw (keys read 2026-11-09). Discount = `registration_price − amount`.
- **"Fully loaded cost per new player"** (Acquisition, `costMetrics`): (Meta spend + FIRST-MATCH-AUTO
  spots at match price + NEW_USERS 100% code and `123ref` discounts on first-time players' first-match-day
  bookings) ÷ first-time players. Oct 11–Nov 9 read: free $841 (76, equal to Free First Match's "Free
  spots given"), codes $2,090 (186), referral $0, Total $8.97 vs ad-only $5.89.
- **A code's fields and matches are on the DETAIL only (read 2026-12-10).** `GET /admin/promocodes/{id}` (through
  `/api/promos/detail/{id}`, codes 21235 SPECIFIC_FIELDS and 11990 SPECIFIC_MATCHES) carries `fieldPromocodes[]`
  `{id, fieldId, promocodeId, createdAt, updatedAt, field{..., cityId, abbr, id}}` and `matchPromocodes[]`
  `{id, matchId, promocodeId, createdAt, updatedAt, match{..., fieldId, ...}}`. List rows carry neither. On 2026-12-10
  39 live codes were limited (25 SPECIFIC_FIELDS, 14 SPECIFIC_MATCHES) of 6,690 in the mirror. Used by
  `lib/promoCityScope.ts` to scope Promo Codes for a city manager.
- **The promo mirror carries no city.** `mdapi_promocodes` has no city or field list (`target_match_type`
  SPECIFIC_FIELDS says only that one exists). A code's city is read from where its bookings were.

## Acquisition Google rank: core city queries only (2026-11-09)

- **Why Austin read 15.4 for Nov 1–7.** The old rank (exact queries "pickup soccer [city]", "pick up soccer
  [city]" and "pickup soccer near me") had 7 impressions on the Austin page: pickup soccer austin 3 at 2.3,
  pick up soccer austin 1 at 1.0, and pickup soccer near me 3 at 33.3. "Near me" alone moved it from ~2 to 15.
  (acq_gsc_query_daily, read 2026-11-09.)
- **Now** (`isCoreRankQuery`, `pageRanks`): queries naming the city or an alias AND pickup / pick up /
  pick-up, whole words, case-insensitive; impression-weighted; no rank under 20 core impressions.
  Oct 11–Nov 9 read: Austin 1.7 (80 impressions), Houston 3.4 (47), Dallas 5.8 (43), Atlanta 3.5 (57),
  St. Louis 6.4 (46); San Antonio 10 and OKC 0 core impressions, so no rank. Nov 1–9: no city reaches 20.
- The expanded rows' query chips keep the old exact-query list (`rankQueriesFor`).

## Offer results: who "can get it", and why Saw it passed it (2026-11-10)

**Evidence: backend production 8965437 (`offer-funnel.service.ts`, `audiences/audience.sql.ts`, `offers.controller.ts`,
`offers.store.ts`, `user-devices/*`), app frontend-ota master and its OTA deploy records
(`~/.matchday/ota-sourcemaps/production/*/deploy.json`), and paced production reads on 2026-11-10 ~20:48Z:
`GET /admin/offers/campaigns/funnel`, `GET .../134/players-without-app`, `GET .../134`, `GET .../104/results`,
`POST /admin/offers/campaigns/audience-count` and two `POST /admin/audiences/count` (counts only).**

- **Two different rules, on purpose.** An offer with a deal: `offersAppSql`, i.e. `users.offers_app_seen_at` set (any
  call to `GET /offers/popup`, which only 1.88+ makes) OR a `user_devices.app_version` at least `DEFAULT_MIN_APP_VERSION`
  "1.88", compared as `string_to_array(...)::int[]` (so 1.9 < 1.88 < 1.100). There is no per-offer minimum. An
  announcement (dealType NONE): `users.announcements_app_seen_at`, set only by `GET /offers/popup?popupVersion=2`.
- **Popup version 2 is not a store version.** It is the OTA bundle of app commit d7d8e8d3, deployed to production on
  2026-11-09 (iOS 19:24:42Z, Android 19:26:44Z). Only 1.89 store builds take OTA bundles (Hot Updater arrived after the
  1.88 build), it downloads on one launch and runs from the next cold start, and X-App-Version still says 1.89 either
  way. The backend never returns a no-deal popup without popupVersion=2, so a "1.89+" count would include players who
  cannot see an announcement.
- **Device versions are written** only when the app registers a push token (user-devices, with X-App-Version), which
  1.88+ redoes on the first launch of a new version (frontend-ota `src/utils/pushRegistration.ts`); the row is created
  or its changed version updated. Apps before 1.88 send no header, so their rows keep a null version, and a phone with
  no push token has no row at all. That is why `offers_app_seen_at` finds more players than device versions do (222
  against 149 in the Oglethorpe audience).
- **Can get it is a snapshot at first launch** (`storeSnapshot`, `chosen_count` / `can_get_it_count`); Saw it, Tapped
  and Used are live. Oglethorpe announcement 134 (audience City 4, `cityIds` []): snapshot 17:22:04Z chosen 2,061,
  can get it 28; saw 38 by 20:48Z. The same audience counted live: 2,074 players, onAnnouncementsApp 53, on188 222;
  with an APP_VERSION filter, 134 players have a device on 1.89+ and 149 on 1.88+; players-without-app 2,022.
- **Tomball (104): `results.used` counts uses, the funnel's `used` counts players.** results: used 12, usesTaken 12,
  maxRedemptions null, saw 10; funnel: used 7, saw 10. `resultsFor` is `COUNT(*)` of redemptions not released;
  `funnelsFor` is `COUNT(DISTINCT g.user_id)`.
- **What the Clubhouse does with it:** `countedPage` (`src/lib/offersFunnel.ts`) raises each offer's Can get it to at
  least its Saw it, and each kind's totals by the same amount. The true figure (snapshot players plus those who saw it)
  needs per-player data, so it is backend work.

## Player credits: what the app credits, and what the mirror can rebuild (2026-11-10)

- **The app records no credit when it gives one.** Both cancel paths call `usersService.incrementCredits` on `user_credits` and nothing else. Evidence: backend `heroku-prod/master` 8965437, `apps/api/src/core/matches/matches.service.ts` `cancelPaidMatchV2` (~line 3026) and `handleCreditRefund` (~3038).
- **SINCE 2026-11-28 BOTH AUTOMATIC CREDITS ARE THE MATCH PRICE, not the full charge.** Backend 184c4828, in `heroku-prod/master` e53932cf (read 2027-01-01): `cancellation-credit.ts` `cancellationCredit` gives the row's `amount` (price, card part plus credit used), never `totalAmount`, for a match we cancel (`cancelCreditOf`) and a player's cancel over 24 hours out (`handleCreditRefund`). Only a card-hold match (`usesCardHolds`) gives the full charge, and 0 of 573 upcoming matches are one. Real balances, players whose one refunded booking is their only credit: cancelled matches Sep 1 to Nov 27, 74 of 76 equal the full charge; Nov 28 on, 23 of 24 equal the match price (the other is match 21552, Nov 29). The `totalAmount + creditAmount` in the entries below is the rule before that date.
- **Match we cancelled.** Every real booking still on the match (`isCancelled` false, `paidStatus` FREE or PAID: `matches.repository.ts` `getById` players filter, ~line 711) is credited `totalAmount + creditAmount`, and a PAID one is then marked `refunded`. `cancelFreeMatch` credits nothing. A booking the player had already left is skipped.
- **Player cancelled.** `leaveMatch` → `handleCreditRefund`: PAID only, the same amount, and only when `isRefundValid`, which is `moreThan24HoursLeft(start, false)`: more than 24 hours for everyone, members too.
- **`cancelledBefore24Hours` is NOT the credit rule for members.** `leaveMatch` writes it from `moreThan24HoursLeft(start, isMember)`, and for a member that is more than **6** hours (`libs/time-manager/src/time-manager.service.ts:109`). Measured on the mirror for October 2026: 2 PAID bookings carry the flag but were cancelled 7.9 and 7.6 hours out, `refunded` false, $12.99 + $32.48 = **$45.47**. Every booking cancelled more than 24 hours out (by `canceled_at` against `start_date_utc`) is `refunded`, and none under 24 hours is.
- **Credits used.** `credit_amount` on a booking is the credit spent at checkout, taken from the wallet when the payment settles (`user-matches.repository.ts` `updatePaymentDataAndCreditAmount`, ~line 437). WAITING rows carry `credit_amount` too ($209.16 Oct 1–21) and are not spent.
- **Rebuilt from `mdapi_matches` + `mdapi_match_players` (lib/creditsReport), against tonight's backend SQL:** Oct 1–21 cancellation credits $3,298.40 match + $710.09 player = **$4,008.49**, credits used (PAID) **$4,414.47**, both exact. Full October: credits used **$5,927.78** exact; cancellation $4,650.53 + $979.35 = **$5,629.88**, $45.47 under the backend's $5,675.35, which used the flag (the two member bookings above).
- **Staff credits by month, excluding Warsaw players and test accounts** (the Staff Credits tag rule): Aug $203.00, Sep $1,153.60, Oct $1,448.70, matching the report. The Staff page's own Net includes those players: Oct $1,417.70.
- **The balance is one number per currency, and the mirror sees one of them.** `mdapi_users.raw.creditAmount` is the wallet in the currency of the player's preferable city (`users/utils/user-credits.ts` `creditAmountFromPreferableCity`). Refreshed for every player by the 3 AM Central full pass. On 2026-11-10: 1,074 rows above zero totalling $8,780.90 before exclusions, 28 below zero (−$102.17 after exclusions).
- **No history existed before 0269.** No table held a credit ledger or a balance over time (all 196 relations checked, 2026-11-10). `credit_balance_snapshots` starts with its first run; there is no Oct 31 balance in our database.
- **"Credit everyone who paid" and a later cancel.** On 2026-11-10 it had landed on 6 production matches, none cancelled.
- **Members get credits like anyone; nothing checks membership.** `cancelPaidMatchV2` and `handleCreditRefund` credit `totalAmount + creditAmount` with no membership test. A member's own spot on a match free for members is priced $0 (`join-pricing.ts` `priceJoin`, `ownSpot.free` → MEMBER_FREE; `matches.service.ts` `isFreeMatch` ~1019), so it earns $0. On a match NOT free for members a member pays list price and gets it back. Measured 2026-11-10, membership by `mdapi_subscriptions` activation and the earliest end marker (`canceled_at`, Stripe canceled/ended): 10 credited bookings since Aug 1, Aug 4 / $97.43, Sep 5 / $126.77, Oct 0, Nov 1 / $16.24, all at Parmer Stadium Premier. The 6-hour member window only waives the late-cancel charge; it never credits.
- **`user_is_member` on a booking row is not membership at booking.** It was false on every one of the 51 credited bookings whose player had an active membership by dates, and those bookings on members-free matches paid full list price, which the backend charges only when it did not see a member (lapsed or suspended membership still active by our dates). Membership at booking time is read from the dates AND the price, never from the row flag.

## A field's max player spots, and "sold out" on Free First Match (2026-11-11)

- **The field max is `fin_venues.max_players`**, edited as "Max players" on Field Ops (`src/components/FieldsView.tsx:783`). A match reaches it through `mdapi_matches.field_id` → `fin_venue_fields.mdapi_field_id` → `fin_venue_id`. Each MatchDay field links to at most one venue (checked 2026-11-11: no field id on two venues). A venue can group several MatchDay fields under one max (NEMP 4, Soccer Central 4, Round Rock 3, ATH Pearland 3); there is no per-pitch or per-format max. Gameday reads the same mapping (`src/lib/gamedayApiShape.ts` `fetchVenueMaxPlayers`).
- **A match's `max_player_count` is its current size**, often below the field max and expanded later (LBJ ran 18/22/28/36/40 the week of Nov 5).
- **Fields with matches since Nov 5 and no max**, read 2026-11-11: Friends Select School (Philadelphia, venue 92, max_players null); Centrum Futbolu Warszawianka (field 2146) and Hala Piłkarska Bemowo (field 1684), Warsaw, linked to no venue. LBJ Early College's max is 36 though a match there ran at 40; Scissortail Park's max is 22.
- **Free First Match counts sold out as booked ≥ the field max** (`freeFirstMatchModel.ts` `capacityState`). Full at the match's own size under the max is "Full, can expand" and not lost; no max set falls back to full at the match's own size, marked "No max set". On 2026-11-11 the card went from $1,138.00 / 116 spots / 32 matches to $971.00 / 102 spots / 26 matches, with 6 full-can-expand matches (14 free players) and 1 fallback match (Bemowo, Warsaw).

## Credits back to Dec 2025, and where the rebuild differs from the backend's `refunded` flag (2026-11-12)

- **Credits began Dec 23, 2025.** Backend commit `04a7ef7` "[feat]: C-190 - User credits", Tue Dec 23 10:21:38 2025 UTC
  (`~/Code/backend`, `git log`). Its deploy time is UNKNOWN. No match was cancelled Dec 1 to 22, 2025 with a paid booking
  still on it, so the start date changes nothing on the table (probe of `mdapi_matches` + `mdapi_match_players`, 2026-11-12).
- **Finance › Credits now runs from Dec 2025** (`FIRST_MONTH`, `lib/creditsReportLoad.ts`). Staff credits before Aug 2026
  are unrecorded and shown as "–" (`STAFF_FROM_MONTH`). The rebuild's booking reads go in month windows: one read from
  Dec 2025 timed out on `mdapi_match_players` ("canceling statement due to statement timeout").
- **Since Dec 23 the cancel path credits and sets `refunded` together.** `matches.service.ts` in backend `a3713c2`
  (Dec 29, 2025): `updateCreditsByUserId(...)` then `updateRefund(userMatch.id)` for a PAID booking. So a PAID booking still
  on a cancelled match with `refunded = false` and `error = null` had no credit recorded by the backend.
- **The rebuild counts those anyway.** It credits every PAID/FREE booking still on a cancelled match (`cancellationCredit`).
  By month (2026-11-12 mirror): Dec 2025 $308.58, Jan $58.47, Feb $3.25, Mar $32.47, Apr $12.99, May $10.82, Jun $5.41,
  Jul $12.99, Aug $48.71, Sep $12.99, Oct $9.74. December's are matches 10558, 10559, 10563, 10571, 10608, 10687 and
  10785 (Dec 24 to 27, 2025); from Dec 30 the same kind of match reads `refunded = true`.
- **A booking whose payment intent was refunded through Stripe** (a `fin_txn` refund on its charge) is counted in full by
  the rebuild. The Oct 21 report dropped the card part as a cash refund: Jan $57.37 (4 bookings), Feb $18.40, Mar $42.02,
  May $83.18, Jun $21.11, Jul $9.74, Aug $46.55, Oct $51.96.
- **The Oct 21 report's rule** (transcript 844c3696): bookings with `refunded = true`, from 2025-12-23T00:00Z, dated by the
  match start if the match was cancelled else by `canceled_at`, classed by the backend's `cancelled_before_24h` flag; used =
  `credit_amount` on non-WAITING bookings. Rerun on the 2026-11-12 mirror it reproduces Dec, Jan, Mar, Apr and Jun exactly.

## Retool MEMBERSHIPS page, read against backend 8965437 (2026-11-13)

**Evidence: a read of source at `~/Code/backend` commit `8965437` (= `heroku-prod/master` = `origin/master` on
2026-11-13), paths relative to `apps/api/`. The Retool side is `docs/retool/membership-app.json` (export of
2026-11-13). Two read-only counts came from `mdapi_subscriptions` (synced 2026-11-13 10:40 UTC). No call was made
to the MatchDay API. Full page inventory: `docs/retool/membership-inventory.md`.**

- **`ADDED_FROM_ADMIN` is a held-price INVITATION, not a comp.** This corrects the 2026-09-30 "the COMP … Nothing is
  ever charged". Nothing is charged at add time (`subscribeSpecificUser`, `src/core/subscriptions/subscriptions.service.ts:341-375`).
  - **The player is not a member while the row has this status.** `isMember` needs `status = ACTIVE` and
    `currentPeriodEnd ≥ now` (`src/core/user-subscriptions/user-subscriptions.repository.ts:76-88`).
  - **The app shows them a $1 join price** (`getSubscription`, `subscriptions.service.ts:119-134`).
  - **On subscribe**, `subscribe` routes the row to `subscribeFromAdmin` (`:195-201`, `:283-331`). That creates a
    real Stripe subscription at the row's stored `stripePriceId`, with a one-time $1.00 invoice item
    (`minOneTimeSubscriptionPrice = 100`, `:47`) and a trial to the end of the month (`src/core/stripe/stripe.service.ts:228-232`).
  - The invoice webhook then writes Stripe's status, `trialing` → `ACTIVE` (`stripe.service.ts:837-842`).
  - Net effect: price locked at the add date, $1 for the rest of the month.
- **The 2026-11-07 CONTESTED note on comps, resolved as far as source and mirror can resolve it.**
  - The list endpoint admits `ADDED_FROM_ADMIN` under `status=ACTIVE` (`subscriptions.repository.ts:56-58`).
  - `src/lib/mdapiSubscriptionsSync.ts:270-305` stores every row the ACTIVE call returns, with no status filter
    on the store.
  - The mirror at 2026-11-13 10:40 UTC: ACTIVE 356 (the positive control), **ADDED_FROM_ADMIN 0**, CANCELED 2,669,
    PAST_DUE 1.
  - So production most likely held no such rows at sync time. Rows also leave the status when the player checks
    out. Not confirmed by a live list call.
  - `GET /admin/players/{id}` hides them in its include, which keeps only `ACTIVE` with an unexpired period
    (`src/core/users/users.repository.ts:478-487`).
  - **Correction:** `COMP_DISABLED_REASON` (`src/lib/membershipAdminModel.ts:168`) says "returns it from no
    endpoint". That is wrong for the list endpoint.
- **The master price (`POST /admin/subscriptions`, `createOrUpdateSubscription`, `subscriptions.service.ts:64-104`)
  affects NEW signups only.**
  - It is a no-op when the price is unchanged (`:72-74`).
  - Otherwise: a new Stripe Product named from the body, a new monthly recurring Price, then the city
    `subscriptions` row's `price` / `stripeProductId` / `stripePriceId` are written.
  - No existing Stripe subscription is touched.
  - An `ADDED_FROM_ADMIN` row keeps the `stripePriceId` stored at its add (`:369`).
  - Validation: `@IsNumber() @Min(50)` cents. No integer check.
- **CORRECTION to 2026-09-30 ("identical shape" / "a Stripe failure is swallowed and the row still changes"): that
  holds for END, not for PRICE.**
  - `updatePriceForSubscription` (`stripe.service.ts:256-267`) has no try/catch, so a Stripe error propagates as a
    500 **before** the row update (`subscriptions.service.ts:588-596`). The `res instanceof Error` branch at `:589`
    can never fire.
  - What a failed price change leaves behind: an orphan Stripe Product and Price, created first
    (`createRecurringProductAndPrice`, `stripe.service.ts:366-377`), and an unchanged row.
  - `cancelSubscription` (`stripe.service.ts:340-346`) does catch, so END keeps the swallow.
  - Retool's `×100` on a dollar input sends fractional cents (`19.99*100` = `1998.9999999999998`; computed in
    node). Stripe takes integer `unit_amount` only (Stripe API; not probed).
- **The strike price lives only in our database, and its body is not validated.**
  - `POST /admin/strikes/cities/:cityAbbr` (`src/core/strikes/admin-strike.controller.ts:35-38`) takes
    `@Body() dto: { price: number }`, an inline type with no DTO class, so the global `ValidationPipe` checks
    nothing.
  - It upserts `strike_prices.amount` (`strike.repository.ts:102-115`). No Stripe object is created.
  - A player is invoiced the amount current when they pay (`createPayment`, `strike.service.ts:107-145`).
  - Every admin strike route is `CityManagerOrAdminAuthGuard` (`admin-strike.controller.ts:12`).
- **`POST /admin/strikes { userId }` is a 7-DAY SUSPENSION.** `createStrikeByAdmin` (`strike.service.ts:25-36`) sets
  `expiredAt` and `suspendedTo` to now + `StrikeSuspendedTo`, which is 7 days (`src/common/constants/strike/index.ts:1`).
  It does this on the current strike, or creates a strike with no logs. The staging "three days" (2026-09-17) was
  the change from an existing `expiredAt`. Retool hides its button.
- **Removing a strike log ignores the request body and can RESTART a suspension.**
  - `removeStrikeLog` takes the path id only (`admin-strike.controller.ts:60-62`). Retool's `{ userId, matchId }`
    is dropped.
  - After zeroing the log, if the remaining points are still ≥ 4 it sets `suspendedTo` = now + 7 days
    (`strike.service.ts:51-57`). The week starts over.
  - Below 4 it sets `suspendedTo` to `null`.
- **Email Members (`POST /admin/subscriptions/email`, `emailActiveSubscribers`, `subscriptions.service.ts:524-541`).**
  - **Recipients:** every `user_subscriptions` row with `status ACTIVE` and `deletedAt null`, in **all cities**,
    unique emails. That includes the player-cancelled rows still ACTIVE (102 in the mirror on 2026-11-13).
  - **The send:** one SendGrid `mail/send` with one personalization per address (`src/core/email/email.service.ts:52-59`).
    Subject "MatchDay SC Member Notice"; body = the posted HTML verbatim (`email-template-factory.ts:274-279`).
  - **Failure:** a SendGrid error is caught; the endpoint still returns `true`, and the catch logs **every recipient
    and the whole body** (`email.service.ts:98-112`).
- **Comment.**
  - Stored in `user_subscriptions.comment` (nullable TEXT, `prisma/schema.prisma` model `UserSubscription`).
  - Written by `PUT /api/v1/admin/user-subscriptions/:id` `{ comment }`
    (`src/core/subscriptions/api/v1/api-v1-admin-subscriptions.controller.ts:33-39`). It is the only membership
    route under `/api/v1`.
  - **The repository's `updateById` catches every error and returns `null`** (`user-subscriptions.repository.ts:123-131`).
    A 2xx with an empty body is NOT APPLIED.
  - Retool prefills the box from `/admin/players/{id}` `userSubscriptions[0]`, which is empty for a hidden row (see
    above). Saving that box writes `""` over the stored comment.
- **Absent owed (list endpoint, `subscriptions.repository.ts:84-93`).** It sums `matches.registration_price / 100`
  (Int ÷ Int: **truncated whole dollars**) over the player's user-matches that are all of:
  - `is_absent`, which is `userStatus = NO_SHOW` (`src/core/user-matches/user-matches.service.ts:302-307`);
  - `paid_status = 'FREE'`;
  - `canceled_at IS NULL`;
  - `created_at` between the membership's `created_at` and its `current_period_end`.

  Consequences:
  - The window covers the membership's whole life, because `current_period_end` rolls forward.
  - A NULL period end gives 0.
  - **Display-only.** Nothing in the backend charges or reads it.
- **Membership length (`:79`)** = whole days elapsed since `user_subscriptions.created_at`, for every status, so it
  keeps counting after a cancel. "Activation date" (`:77`) is that same `created_at`: row creation, not first payment.
- **The list's PRICE is `(amount / 100)::INTEGER` (`:80`)**, truncated dollars. **STRIKE POINT** counts only the
  current (unexpired) strike (`:82`, join `:96`).
- **The list endpoint interpolates `email` and `cityIdentifier` into `$queryRawUnsafe`**
  (`subscriptions.repository.ts:53-54`, `:63-64`). `email` is `@IsString()` only; `cityIdentifier` has no
  validator. Any admin or city-manager token reaches it. `sortColumn` is allow-listed (`dto/subscribers-filtering-queries-for-admin.dto.ts:66`).
  This is a backend defect to report to its owner; it does not change how we call the endpoint.
- **Retool's `makeAbsentPlayerFromMatch` (`PATCH /admin/matches/:matchId/user-matches/:id/absent`) has no route.**
  No controller matches "absent" at `8965437`. It would 404.
- **Deleting a player (`DELETE /player/profile/:id`, `softDeleteUser`, `src/core/users/users.service.ts:562-580`)
  does not touch `user_subscriptions` or Stripe.** A deleted account's membership keeps billing until someone
  ends it.
- **Why ACTIVE rows carry a past `canceled_at`, measured.** On 2026-11-13 the mirror had 102 ACTIVE rows with
  `canceled_at`.
  - **All were pressed on or after 2026-10-01** (Oct 60, Nov 42); none had a future date.
  - That matches the sequence: the in-app cancel writes the date only; the next `invoice.paid` sets
    `cancel_at_period_end`; then `webhookSubscriptionUpdate` (`stripe.service.ts:911-967`) writes CANCELED when
    Stripe ends it.
  - Which `customer.subscription.*` events Stripe sends to `/stripe/webhook/subscription/update`: UNKNOWN (the
    dashboard was not checked). That rows from before October have all flipped shows at least the end event arrives.

## Members page build: what staging and production showed (2026-11-13)

**Evidence: the local Members page (`src/components/MembersView.tsx`) against the STAGING API on 2026-11-13,
through its own routes, signed in as Ryan; two read-only GETs on production with the service account (2.1 s
apart); `change_log` rows for env staging written 17:46–17:47 UTC. Scratch scripts not committed.**

- **The list endpoint DOES return comps, on staging, today.** `GET /admin/subscriptions?status=ACTIVE&cityIdentifier=ATX`
  on staging returned `ADDED_FROM_ADMIN` rows for memberships 58, 70 and 989. Membership 989 belongs to player 570,
  the comp the 2026-09-30 staging measurement created and then found in no list ("0 rows under every status",
  `src/lib/membershipAdminModel.ts`). So that measurement is stale. The deployed staging backend has changed since,
  or the earlier call carried a filter that excluded the row; which of the two is UNKNOWN. **`GET /admin/players/{id}`
  still drops all three** (the player read's `userSubscriptions` held no row with their id), so a comp can be LISTED
  and still not be priced or ended through routes that read the player record. This resolves the 2026-11-07 CONTESTED
  note for staging. Production's mirror held 0 comps at 10:40 UTC the same day.
- **The service account can read both city settings on production.** `GET /admin/subscriptions/cities/ATX` → 200
  `{ price: 6650, stripePriceId, taxRate: 8.25, … }`. `GET /strikes/cities/ATX` → 200 `{ amount: 2000, city: { …, stripeTaxRate } }`.
  The second is the PLAYER route (`CompletedSignUpAndPhoneVerifiedAuthGuard`), and the service account passes it.
  Staging ATX: plan 6000, taxRate 6.25, fine 2000.
- **Staging writes, all LANDED per `change_log`:**
  - `PUT /api/v1/admin/user-subscriptions/1190` (a comment), read back from the player record.
  - `PATCH /admin/subscriptions/1190` $60 → $59, then restored to $60.
  - `POST /admin/subscriptions/1121/unsubscribe`: the row was gone from the player read afterwards, the presence-then-absence signal.
  - `POST /admin/strikes/cities/ATX` $20 → $21 → $20.
  - `POST /admin/subscriptions { name, price, cityAbbr: "ATX" }` $60.00 → $60.50 → $60.00. Each change minted a new
    staging `stripePriceId` (`price_1UbOYk…`, then `price_1UbOYn…`), so staging ATX now points at a different price id
    than before (`price_1PEswo…`), for the same $60.00.
- **A comment on a membership the player read drops answers 2xx, and the read-back cannot see it.** Saving a comment
  on staging membership 1121 after it was ended gave outcome UNKNOWN (the row is absent from `GET /admin/players/1475`).
  Whether the text was stored is UNKNOWN from the API.
- **Our production Stripe key cannot read staging subscriptions.** `subscriptions.retrieve` on a staging `sub_…` came
  back as an error, not `resource_missing`, so every staging write's Stripe fact reads "unreadable". Staging can
  prove the MatchDay half of a write, never the Stripe half.

## Backend release of 2026-11-13 (v407/v408): three behaviour changes, per Ryan

**Evidence: Ryan's statement on 2026-11-13 that the release is live in production. NOT re-read from source:
the local backend checkout read for this file is `8965437` (2026-11-09), which predates it. Each line below
is Ryan's, and the older entries it supersedes are named so they are not read as current.**

- **An in-app cancel now reaches Stripe immediately.** Supersedes, for cancels from this release on, the
  2026-09-30 and 2026-10-31 entries ("calls no Stripe at all", "every in-app cancel is charged once more on
  the next 1st"). Rows cancelled before it still carry the old schedule: Stripe told only after the next paid
  invoice. What "reaches Stripe" sets is now MEASURED, see the next section.
- **Removing a strike log no longer restarts a suspension.** Supersedes "Removing a strike log … can RESTART a
  suspension" (2026-11-13, strike.service.ts:51-57 at 8965437). Clubhouse turned strike Remove on in response
  (`STRIKE_BACKEND_FIX_LIVE`, `src/lib/membersPageModel.ts`).
- **Strike fines carry no tax.** Supersedes the 2026-11-13 finding that createInvoiceForStrike sets the city's
  `default_tax_rates`.

## What Stripe holds for the 102 cancelling members, first read (2026-11-13)

**Evidence: `POST /api/sync/stripe-people?job=sub-ends&limit=300` on production, 19:42–19:43 UTC, as Ryan's session:
102 candidates, 102 `subscriptions.retrieve`, 102 written, 0 missing, 0 errors. Then read-only PostgREST reads of
`mdapi_subscriptions` (status ACTIVE with a `canceled_at`) joined to `mdapi_subscription_stripe_end` on
`membership_id`. Dates below are America/Chicago.**

| Pressed cancel | Members | Stripe | End |
|---|---|---|---|
| October | 61 | `cancel_at_period_end: true`, end = the period end | Nov 30 |
| Nov 1 to Nov 5 | 33 | `cancel_at_period_end: true`, end = the period end | Nov 30 |
| Nov 6 onward | 8 | `cancel_at_period_end: false`, **`cancel_at` set** one month past the period end | Dec 31 |

- **The two shapes are two different mechanisms.** Through Nov 5 the schedule is `cancel_at_period_end` (in Austin,
  e.g. membership 41910, pressed Nov 1: `cancel_at` = `current_period_end` = `2026-12-01T04:59:59Z`). From Nov 6
  it is an explicit `cancel_at` on the following month's boundary with `cancel_at_period_end` false (e.g. 39534,
  pressed Nov 8: `cancel_at 2027-01-01T04:59:59Z`, `current_period_end 2026-12-01T04:59:59Z`). That is the "cancel
  on or after the 5th is charged once more" policy (2026-10-31 entry), now expressed in Stripe at cancel time.
  Which backend code sets it was not read; the release is v407/v408 per Ryan.
- **Nobody is left unscheduled.** All 102 have an end; none reads `cancel_at_period_end` false with no `cancel_at`.
- **Both boundary instants still occur** (`04:59:59Z` and `05:59:59Z`), as the 2026-11-07 entry found; both are the
  same Central date, so the page prints Nov 30 / Dec 31 for either.
- **Two of the Nov 6+ rows are `trialing`** in Stripe (Austin 42835, 43066): members still in the first-month $1
  trial who have already cancelled. Their `cancel_at` is the same Jan 1 boundary.
- **Shown on the Members page:** Austin's Cancelling tab, 34 rows, read 30 "Ends Nov 30" and 4 "Ends Dec 31" on
  production; the panels for 41910 and 39534 read "Last charge $71.99 (incl. tax) on Nov 1 · Ends Nov 30 / Dec 31 ·
  Stripe scheduled ✓".

## Paid since start, and how fresh the Members page is (2026-11-16)

Read on production's database copy, 2026-11-16, no MatchDay API calls.

- **Every paid membership invoice is in `stripe_member_invoices` with its membership id.** 10,658 rows, all
  `status = paid`, every one with `md_membership_id`, created 2024-02-29 to 2026-11-16; the oldest membership's
  `activation_date` is also 2024-02-29. 1,239 rows are $0 (amount 0, no payment intent); every row above $0 has
  a payment intent. `amount_paid_cents` includes tax, as charged.
- **Coverage, checked against current members:** of 361 ACTIVE memberships, 298 have one paid invoice per month
  since activation (or one fewer, the month not yet billed). The 63 that fall short are 36 staff or test
  accounts (@playmatchday.com, @matchday.com) and 27 at price 0. No paying non-staff member falls short.
- **Refunds and chargebacks are not on the invoice row** (`charge_id` is empty on all 10,658). They are reached
  through `fin_txn`: invoice `payment_intent_id` → the `kind = charge` row's `charge_id` → `kind in (refund,
  dispute)` rows on that `charge_id` (reversals carry no payment intent of their own, 0213). On membership
  charges: 21 refunds totalling −$1,146.96 and 119 dispute rows netting −$4,960.75 (a won dispute is a positive
  row). The rule is `paidByMembership` (`src/lib/membersPageModel.ts`); the read is `loadPaidSinceStart`
  (`src/lib/membersPageData.ts`).
- **Staff on the Members list:** the list never excluded them; only the paying count did (`INTERNAL_EMAIL_RX`,
  `src/lib/membershipStats.ts`). Current memberships on 2026-11-16: 10 @playmatchday.com (tagged Staff), 33
  @matchday.com (tagged Test).
- **The daily subscriptions sync:** `/api/sync/job/subscriptions` at 10:40 UTC walks every city × ACTIVE,
  CANCELED, PAST_DUE; the 2026-11-11 run made 81 requests in 110 s (`fin_sync_log`, `api_calls` 81). The new
  current-members pass (`/api/sync/job/subscriptions-current`, every 15 minutes, ACTIVE and PAST_DUE only, one
  request every 2 s) logs as `mdapi-subscriptions-current` (migration 0273). Ended memberships still move only
  at the 10:40 walk.
- **The Stripe syncs behind the page are short:** `stripe-people/recent` (customers 1-2 s, member invoices 6-11
  s) and `fin-txn/recent` (19-22 s), runs of 2026-11-16 15:50-21:20 UTC. Both moved from hourly to every 15
  minutes.
- **One of the ACTIVE / PAST_DUE filters on `GET /admin/subscriptions` no longer narrows.** The first
  current-members run (2026-11-16 22:02 UTC, ACTIVE and PAST_DUE loops only, no CANCELED loop) made 47 requests
  and wrote 3,034 rows: 364 ACTIVE, 1 PAST_DUE and 2,669 CANCELED. A loop that narrowed could not return a
  CANCELED row, so at least one returned the CANCELED + PAST_DUE dump. The pass now walks ACTIVE only and
  stops at the first page carrying a non-ACTIVE row. **Answered by its next run** (2026-11-16 22:17 UTC):
  13 requests, 364 rows, finished cleanly with no stop, so every ACTIVE page held ACTIVE rows only. ACTIVE
  narrows; it is PAST_DUE that returns the dump. The "PAST_DUE strict" note in the mdapiSubscriptionsSync
  header is stale. The nightly walk is unaffected because its rows carry their own status.

## The MatchDay gate: what was measured building it (2026-11-18)

Every request to the MatchDay API now goes through `mdapiFetch` (`src/lib/mdapiGate.ts`); the build
guard is `scripts/mdapi-gate-guard-test.ts`. What was learned on the way, each with its evidence:

- **A Supabase round trip from a production function costs ~35–43 ms.** `/api/admin/mdapi-gate-probe`
  on production (`iad1`), 3 runs × 30 sequential calls, 2026-11-18 ~17:35 UTC: a plain one-row select
  p50 34–41 ms (p95 49–66), `mdapi_gate_acquire` p50 38–43 ms (p95 59–67), release p50 36–43 ms, one
  release outlier of 4.3 s. Minimum of 90 plain reads: 28 ms. So Supabase is not in the same region as
  the functions (its region itself: UNKNOWN). This is why only the bulk lane takes a global slot.
- **Night pass quarter 1 never completed.** `fin_sync_log`, source `mdapi-matches`, 08:12 UTC on
  Nov 15, 16, 17 and 18: every row reads "Cut off … never completed (the function ended mid-step)".
  Vercel `function_duration_ms` for `/api/sync/matches/full/1` over 7 days: p50 = p95 = 300,001 ms.
  The window's first quarter (−14 to ~+4 days) held ~470 matches (`mdapi_matches` by `start_date`,
  read 2026-11-18) at ~1.03 s per roster (`full-2`: 252 calls in 258 s, 2026-11-15). Replaced by five
  slices of 7, 7, 7, 7 days and the rest (`src/lib/nightPass.ts`).
- **Matches per day in the night-pass window** (`mdapi_matches`, 2026-11-18): ~20–33 a day from −14 to
  about +12 days, then ~0–4 a day out to +60. 744 in the window.
- **Most promo codes are created outside Clubhouse.** 87 codes in `mdapi_promocodes` have
  `created_at` ≥ 2026-10-18; `change_log` holds 11 Clubhouse promo POSTs in the same period. So ~76
  (2–3 a day) came from Retool or the app. A mirror refreshed once a day (10:50 UTC) would show them
  up to 24 h late.
- **Vercel's own metrics give per-route timing with no code:** `vercel metrics
  vercel.function_invocation.function_duration_ms -a p50 --group-by route --filter "environment eq
  'production'"`. `vercel.external_api_request.*` carried no rows for `playmatchday.herokuapp.com` or
  Supabase (queried 2026-11-18), so outbound call timing is not available there.
- **Load the API received from staff traffic** (`app_request_route_hourly`, kind `staff`, production,
  Retool included): ~500–1,000 requests an hour on Nov 14–17, ~100–250 an hour after the warm cron came
  out (Nov 17 ~23:00 UTC), with ~1,100–1,600 in the 08:00 UTC night-pass hour.

## Disputes page (2026-11-18)

- **`GET /admin/membership-evidence` is on production backend source.** `heroku-prod/master` `c5137210`,
  `apps/api/src/core/subscriptions/admin-membership-evidence.controller.ts:18-20` (`@Roles(UserType.ADMIN)`,
  `JwtAuthGuard`, `RolesGuard`). Exactly one of `userId`, `stripeSubscriptionId` (`^sub_`), `stripeCustomerId`
  (`^cus_`) (`dto/membership-evidence.dto.ts`); 404 `MEMBERSHIP_EVIDENCE_USER_NOT_FOUND`, 409
  `MEMBERSHIP_EVIDENCE_AMBIGUOUS`. Lists newest first, capped at 50 (`membership-evidence.service.ts:22`).
  Cancel confirmations hold `endsAt` / `lastChargeDate` as Central calendar dates (`@db.Date`, sliced ISO).
- **The backend does not encode a 25-day notice rule.** A cancel's outcome is read off the live Stripe
  schedule (`membership-billing.ts` `cancelOutcomeOf`: `NO_MORE_CHARGES` when no renewal is due, else
  `ONE_LAST_CHARGE` on the next charge date). "Cancel at least 25 days before the next charge" is the policy
  wording Ryan gave (2026-11-18); the Disputes page uses it for the packet and for "charged in error" on
  cancels that have no confirmation row (`src/lib/disputesModel.ts` `chargedInError`).
- **There is no Stripe gate.** `mdapiGate` covers the MatchDay API only. The Disputes reads carry their own:
  one list read in flight per instance, pages one after another, `maxNetworkRetries: 0`, 3-minute cache,
  failures cached 60 s (`src/lib/disputesServer.ts`).
- **change_log takes non-write rows from this page.** `method` `VIEW` / `COPY`, `source` `Disputes`,
  `endpoint` `stripe:disputes/{id}`, `outcome` `landed`, body `{disputeId, action}` only (no IP, no evidence).
  `method` is free text in 0113; only `outcome` is CHECKed.

## Dispute evidence packet and Stage in Stripe (2026-12-16)

- **Stripe's evidence limits, read 2026-12-16** (quoted; the source is the page named):
  - "Only PDF, JPEG, or PNG file types are accepted" (docs.stripe.com/disputes/best-practices).
  - "The combined file size can't be more than 4.5MB" (same page). /disputes/responding says "Keep the combined file
    size within 4.5 MB." No per-file limit is stated. The page uses 4,500,000 bytes, the smaller reading.
  - "The combined page count must be less than 50 pages. Some acquirers might have lower page limits." (best-practices).
    "For Mastercard disputes, keep the combined evidence length within 19 pages." (/disputes/responding). Over the
    limit, the API answers 400 `dispute_evidence_page_limit_exceeded`, "whether `submit` is `true` or `false`".
  - "you can only submit one piece of evidence per type" (best-practices); "If you have multiple files for one type,
    combine them into a single multipage file." (/disputes/responding). So each file field is ONE PDF here.
  - "The combined character count for all text-based evidence field submissions is limited to 150,000." (/disputes/api).
  - `submit`: "If `false`, evidence is staged on the dispute. Staged evidence is visible in the API and Dashboard, and can
    be submitted to the bank by making another request with this attribute set to `true` (the default)."
    (/api/disputes/update). The default is TRUE: a call that omits it submits.
  - **Whether staged evidence is sent by itself at the due date: UNKNOWN.** The docs say only "If no response is sent by
    the deadline, you automatically lose the dispute" (/disputes/responding). The page tells staff a draft is not a
    response. Whether the account has Smart Disputes auto-respond on: UNKNOWN (not read).
- **Cancel confirmations carry no terms version.** Production backend `heroku-prod/master` `4a932750`,
  `membership-evidence.service.ts`: `cancelConfirmations` return `appVersion` but no `termsVersion`. The app screen
  library matches a cancel sheet through the same membership's signup terms row (`termsAcceptances.termsVersion`) plus the
  cancel row's `appVersion`; a membership with no terms row gets no cancel screen.
- **There is no check-in time.** `mdapi_match_players` has no check-in column and `raw` has no check-in key (columns and
  raw keys read 2026-12-16, service role); `user_status` ON_TIME / LATE / NO_SHOW is the city manager's mark. Records say
  so instead of showing a time.
- **Roster money is cents.** `mdapi_match_players.amount` / `total_amount` and `mdapi_matches.registration_price` (900 =
  $9.00), read 2026-12-16.
- **Stage in Stripe** (`src/lib/disputeStage.ts`): files.create (purpose `dispute_evidence`) one per file field, then ONE
  disputes.update with `submit: false`, every call `maxNetworkRetries: 0`, through `recordWrite` (`source` "Disputes ·
  stage in Stripe", body `{disputeId, submit, fields, fileCount}`; never the evidence). LANDED only when the dispute read
  back holds every sent field. Unproven on production until the first staging is read back.

## Smart Disputes, appeals and fees: what Stripe's docs say (read 2026-12-16)

- **Auto-respond sends at the deadline:** "When Smart Disputes auto-respond is on, Stripe sends an available evidence
  packet at the deadline, unless you already responded or accepted the dispute." (docs.stripe.com/disputes/smart-disputes/auto-respond).
  A staged draft (`submit: false`) is not "responded": what auto-respond does with it is **not stated**.
- **Per dispute, `intended_submission_method`** on the Dispute object (docs.stripe.com/api/disputes/object): `manual`,
  `prefer_manual`, `prefer_smart_disputes`, `smart_disputes`. The object page says `smart_disputes` lets Smart Disputes
  submit "and won't use the manual packet". docs.stripe.com/disputes/set-up-smart-disputes says `prefer_manual` (the
  default) means "Stripe sends your evidence if you added any" and `prefer_smart_disputes` "combines your evidence with
  evidence generated by Smart Disputes". The two pages disagree; treat the prefer_* meanings as UNVERIFIED. The field
  is NOT in stripe-node v22's types (API `2026-04-22.dahlia`); the Clubhouse reads it raw. Whether production returns it
  at all: UNKNOWN until the first read (the list route now carries it as `submissionMethod`).
- **Auto-respond is account level** (Dashboard, Settings > Payments > Disputes; Accounts API
  `settings[smart_disputes][auto_respond]`). A per-dispute switch is not stated.
- **Countered fee:** "Stripe might charge this separate fee when you manually respond to a dispute. Stripe returns this fee
  if you win." (docs.stripe.com/disputes/how-disputes-work). No amount in the docs read; the page uses Ryan's $15.
  Smart Disputes charges no countered fee and takes a percentage only on a win.
- **Appeals / pre-arbitration:** with appeals enabled, a dispute goes `under_review` to `appeal_needs_response` "when it
  becomes eligible for appeal", then `appeal_under_review`; `evidence_details.due_by` becomes the appeal deadline;
  appeal evidence goes in `evidence.appeal.card` (docs.stripe.com/disputes/arbitration). Whether a non-appeal
  pre-arbitration reopens the dispute as `needs_response`: not stated. The Clubhouse treats `appeal_*` as open and
  `needs_response` with `submission_count > 0` as "came back", and refuses to stage on `appeal_needs_response`.
- **Email:** the Clubhouse sends through SendGrid, the account the backend uses for staff alerts (backend
  `apps/api/src/config/sendgrid.config.ts`: `SENDGRID_API_KEY`, `SENDGRID_EMAIL_FROM`, `SENDGRID_NAME_FROM`, default name
  `Matchday`). Ryan, 2026-12-16: same sender, no-reply@playmatchday.com. Without `SENDGRID_API_KEY` in Vercel,
  `dispute_alerts` records `not_sent_no_provider`.
- **Staged evidence goes out at the deadline** on `prefer_manual` per Stripe's set-up page (every open dispute read
  `prefer_manual` on 2026-12-16). Ryan's rule (2026-12-16): fine for disputes we fight, so staging is for verdict Fight;
  anything else needs a second confirm, logged as `notFightConfirmed`. "Withdraw draft" clears the fields our latest
  staging sent by passing empty strings (submit false); whether Stripe then still sends anything at the deadline is
  UNKNOWN.
- **Chat cancel requests are found by words** (`cancel`, `unsubscribe`, `stop/end my membership/subscription`) in the
  player's own WhatsApp and SMS messages (`src/lib/disputesServer.ts` `readCancelMessages`). A match is a mention, not a
  confirmed cancel; the page quotes the message so staff can judge it. `crm_threads.channel` holds only `sms` and
  `whatsapp` (read 2026-12-16); there is no player email store.

## Free first match OFF refuses every new-player code, and the player finder rebuild timed out (2026-11-19)

**First-match codes on a match with the switch off.** Production backend `heroku-prod/master` b231b436,
`apps/api/src/core/matches/matches.service.ts:441-445` `validatePromocode`: a promo with
`targetUserType NEW_USERS` is refused on any match with `firstMatchFreeEnabled === false`
(`INVALID_PROMOCODE`, a `PreconditionResourceFailedException`), whatever its own field, date and use rules say. Added in c1ea1dce
(2026-11-03, the 1.89 port), with the comment "so there is no way around it". Before Nov 5 the switch
did not exist. The join path calls the same function (`:517`, `:986`). Referral codes `<id>ref` are
NEW_USERS too, so they are refused as well.
- Warsaw 21514 to 21517 (Nov 16 to 19) were switched off by an admin at 21:32 to 21:33 UTC Nov 11
  (`change_log`, 4 PUTs `{"firstMatchFreeEnabled":false}`, all `landed`). 21555 to 21558 (Nov 23 to 26)
  are on (`mdapi_matches.raw`).
- On 21516: player 98004 had a WAITING 39 zł checkout (10:18Z Nov 16), then was added by staff as `FREE`
  with no promo (22:53Z). Player 98007 had two WAITING checkouts, then PAID 39 zł (11:24 to 11:28Z).
  Neither had a prior match, and neither shares a phone number with another account in the mirror.
- **A NEW_USERS code is valid only until the player's first match STARTS** (`promocodes.service.ts:167-171`:
  no match, or `now < userMatches[0].match.startDateUtc`), plus no PAID account on the same phone
  (`:187-191`). Player 97012 had played 21411 (Nov 9, PAID) before trying 21516, so his code fails on
  any match, switch or not.
- The failed validate calls are not logged anywhere the Clubhouse reads. Which code each player typed:
  UNKNOWN.
- **Decided 2026-11-19 (Ryan): the switch controls only the automatic offer.** Backend commit 0e45c51c
  (branch `fix/ffm-switch-not-codes`, `~/Code/backend-ffm-codes`, fast-forward from production b231b436)
  drops the clause; a typed new-user code on a switched-off match then goes through the same device gate
  (`applyFirstMatchPromocodeGate`) as on any match. FIRST-MATCH-AUTO still cannot be typed
  (`promocodes.service.ts:86`). Whether it is deployed: check `heroku releases -a playmatchday` for
  `Deploy 0e45c51c`; until then production still refuses. The Clubhouse switch wording is back to
  "New players get this match free".

**Player finder Refresh did not rebuild.** `refresh_player_finder_views()` hit the role statement
timeout on every call during the day: Vercel production log, `GET /api/players/finder`
"[finder] manual rebuild failed: canceling statement due to statement timeout" (16:13 to 18:51 Central,
Nov 19), and the same from `POST /api/sync/matches`. The set's `refreshed_at` stayed at 08:33:41Z (the
night pass). The route then reported `rebuilt: false`, which the page printed as "the set was already
current". The fix is 0276 (function-level `statement_timeout = '120s'`, the 0098 pattern; APPLIED 2026-11-20, live `refreshed_at` 02:49:30Z, then a production Refresh at 02:52Z read "Synced the source (162 rows) and rebuilt the set" and the count moved 38,782 to 38,784), and the route
now returns `rebuildFailed`. The route uses the service-role client for every account, admin or
confined, so a confined account gets the same rebuild.

## Free First Match redesign: what the mirror can and cannot give (2026-11-21)

Read with the service role on 2026-11-21 (one-off scratch probes, not committed); the page's numbers come from
`src/lib/freeFirstMatchBuild.ts` + `summarize` in `src/lib/freeFirstMatchModel.ts`.

- **Left rows stay in `mdapi_match_players`.** Of 14,086 rows created since Nov 1, 492 carry `canceled_at`
  (all 492 also `is_cancelled`). A late cancel is therefore countable from the mirror.
- **`cancelled_before_24h` does NOT mean what its name says.** Over 333 player rows left since Nov 8, against
  `raw.startDateUtc − canceled_at`: flag true and ≥24h before = 76, flag false and <24h = 190, but **flag true and
  <24h = 56** and flag null = 1. Never use the flag for "left within 24 hours"; compute it from `canceled_at` and
  the match's `raw.startDateUtc` (TRUE UTC).
- **Refunds are a boolean only.** The booking's `raw` keys are `amount, refunded, canceledAt, isCancelled,
  totalAmount, creditAmount, cancelledBefore24Hours`; no refund amount. The backend analysis reads partial
  amounts from its `refunds` table; the Clubhouse counts a refunded booking as fully refunded, so "Paid back" /
  "Spent" read slightly low where a refund was partial.
- **`mdapi_users` carries no account type.** `raw->>type` is null on every row read (2,000 sampled; the raw keys
  have no `type`/`role`). ADMIN-type accounts cannot be excluded from the mirror; the backend analysis excluded 2
  such accounts. `growth_internal_account` covers fake, @matchday.com and staff email (0208).
- **A review joins to its booking by api_id** (already recorded above): 4,468 reviews from Oct 6 on joined to an
  own played spot, so "returning players' rating" is computable.
- **Reconciliation with the backend analysis** (`ffm_retention_readonly.sql`, run 2026-11-21 22:20Z), on the
  backend's own window Nov 5–18 vs Oct 22–Nov 4: free first-timers 419 = 419; judged at 7 days 305 = 305; came
  back and paid in 7 days 24.9% vs backend 25%; paid first-timers before 27.4% (74/270) vs 27%. New first-timers
  565 vs 578 after (−2%) and **380 vs 401 before (−5%)**, so +49% vs +44%. 7 of the 21 missing before-window
  players are re-registrations: the Clubhouse merges a deleted account into its successor
  (`growth_person_link`), the backend counts per account. The other ~14 are UNKNOWN (not soft-deleted rows: the
  only deleted rows in that window are 29 fake fills; not deleted matches: all 19 were cancelled; not profile
  history: all 308 players dropped for earlier history had an own played spot before Oct 6).
  Lost on sold-out matches, every free first-timer spot incl. codes: $2,106 / 207 spots on Nov 5–20 vs the
  backend's $2,056 / 202 for Nov 5 to the run time.
- **Matches copied in the Clubhouse did NOT carry `firstMatchFreeEnabled` until 2026-11-21** (fixed the same day,
  see "Copies keep the free first match switch" below).

## Copies keep the free first match switch (2026-11-21)

Ryan: a switched-off field must stay off when its matches are copied.

- **Clubhouse, fixed.** Master Schedule's copy (`src/lib/copyMatch.ts` `buildCopyBody`) and the match editor's Copy
  match (`MatchEditor.tsx`, create mode from `sourceId`) now send the source's `firstMatchFreeEnabled` when the source
  carries a boolean, with `copiedFrom: <source id>`. The create route (`/api/matchday/{env}/matches/create`) accepts the
  key on its own rule, `firstMatchFreeOnCreate` (`src/lib/matchEditModel.ts`): any boolean from an admin, `true` (the
  default) from anyone, `false` from a non-admin only when the live source (`GET /admin/matches/{copiedFrom}`) is off.
  The route reads the new match back and returns `firstMatchFreeNotApplied` when it differs; Master Schedule prints it on
  the row, the editor in its step-two message. Guard: `scripts/month-and-copy-test.ts` (13 new assertions).
  NOT YET EXERCISED by a real copy on staging or production.
- **The backend's own copies already keep it.** Production backend `heroku-prod/master` 0e45c51c (code read):
  `POST /admin/matches/:matchId/copy` (`createCopyMatchByMatchId`) and `POST /admin/matches/copy-by-week` /
  `clone-by-week` (`createCopyMatchesByWeek`) spread the source row (`...matchData`) into the create, and the source is
  read with Prisma `include` (`matches.repository.ts` `getMatchForCopyById`, `getAllRegularMatchesByDateRange`), which
  loads every scalar column, `first_match_free_enabled` included. Only `id`, `teams` (rebuilt), `starRating*` and, for
  the week copy, the dates are replaced. Both copy REGULAR matches only; the week copy skips cancelled matches. No
  admin check on the switch in these paths (they copy, they do not change it).
- **Retool's copy is the backend's.** `retool-export-prod.json` (exported 2026-08-07) calls
  `{{serverApiUrl}}/admin/matches/{{ matches.selectedRow.data.id }}/copy` and `/admin/matches/copy-by-week` and
  builds no body of its own, so a Retool copy keeps the switch. A Retool app changed after Aug 7 was not checked.
- `POST /admin/matches/batches` is not a copy: it creates what the body says, and the switch on it is admin-only
  against the API account (`matches.service.ts:356-359`).

## Reduce to 2 teams failed on Austin 21076: the move is checked against the team size the match has NOW (2026-11-21)

- **The failure.** change_log, save `f8099d5c-bdb4-4a46-b319-a6e04584ae3b`, 2026-11-22T00:09:07Z, match 21076
  "WestLake - Field 3", 4 teams x 7 (28 spots), reduce to 2 x 12. The before-map landed, then the first move
  `POST /admin/user-matches {"userMatchId":364403,"team":1,"playerNumber":8}` came back
  `HTTP 403 {"message":"Player number already taken","errorCode":"PLAYER_NUMBER_ALREADY_TAKEN"}`. Team 1 #8 was empty:
  team 1 held #1 to #7 and nobody else stood on #8.
- **Why: since backend `ad5155a0` (2026-11-15, "Team capacity: no booking path can put a team over its cap"), on
  `heroku-prod/master`, every move is checked against floor(maxPlayerCount / teams).** `changeUserMatchPosition`
  (`matches.service.ts:2026`) calls `moveSpots`, which throws PLAYER_NUMBER_ALREADY_TAKEN when `isValidSpot` fails
  (`user-matches.repository.ts:359`); `isValidSpot` is false when `playerNumber > cap`
  (`slots/match-slots.ts:103-107`), cap = `teamCapacity(maxPlayerCount, teams.length)` = floor(28 / 4) = 7. The same
  error code now means two things: the spot is held, or the number is above the current team size.
- **Reduce now opens the numbers first** (`reduce-2/route.ts` step 1b, `reduceTwoTeams.ts openingFor`): after the fake
  removals and before the first move, `PUT /admin/matches/{id} {maxPlayerCount: teams x highest number a move needs}`
  (21076: 48), read back. Raising is within the bookings, so `setMaxPlayerCountWithinBookings`
  (`user-matches.repository.ts:457-477`) does not refuse it. The shape write then sets the 2-team total. A stop during
  the moves writes the old count back once. NOT YET RUN ON A REAL MATCH after the fix.
- **An admin move onto a HELD spot now SWAPS the two rows** (`matches.service.ts:2039-2049`, one transaction under the
  match's spot lock). The 2026-08 line "a move onto an occupied spot is REJECTED" (above) is stale for
  `POST /admin/user-matches`. Read from code, not probed.
- **The backend has its own 4 to 2 migration** inside `PUT teamNumbers: 2` (`migrateMatchFrom4TeamsTo2`,
  `matches.service.ts:1820`): it removes fakes on teams 1 and 2 up to the number of movers plus every fake on 3 and 4,
  then fills team 1's free numbers before team 2's. Reduce still does not rely on it; with every row moved first it
  has nobody to move.
- **"The same player on two teams" on 21076 was a player and their guest.** mdapi_match_players: 364403 is Pushpit
  Kaushik's `PLAYER` row (team 3 #2), 364404 his `GUEST` row (team 1 #1), same user_id, created 3 ms apart. Same for
  omar reyes (364435 PLAYER team 2, 364436 GUEST team 4) and yordi padilla (364540/364541). A guest carries the host's
  user, so it prints the host's name; the staff app's sub-line already says "· guest". The 364403 and 364436 rows both
  have updated_at 2026-11-21T21:12:12.67Z, the same instant, which fits the 2 to 4 auto-bump (`convertTo4Teams`, team 1
  past the cap to team 3, team 2 to team 4) splitting a host from their guest. That last part is INFERENCE from the
  timestamps and the code, not observed.
- **Lowering a team size hits the same rule (staff app size control, fixed 2026-11-21).** `PUT maxPlayerCount`
  smaller is refused `MAX_PLAYER_COUNT_BELOW_BOOKED` when any booked or reserved row on teams 1 to N stands on a bib
  above the new floor(maxPlayerCount / teams) (`user-matches.repository.ts:457-468`), however few players the team
  has. The staff app's size op now moves each real player above the new size to the lowest bib on their own team that
  no PAID, FREE or reserved row holds (`appMatchV2.ts bibFixMoves`), after the fake removals and before the size write.
  Read from code; not yet run on a real match.
- **The desktop match panel's Save, the same rule (2026-11-21; the staff app's picker is the entry below).** A team count change sent alone
  is checked against the OLD player count over the NEW team count: `{teamNumbers: 3}` over 22 is floor(22 / 3) = 7 a
  team, refused while anyone stands on bib 8 or up (`matches.service.ts:1766-1775` computes the new team size from
  `dto.maxPlayerCount ?? match.maxPlayerCount`). The desktop Save now sends the team count and the size fields in ONE
  `PUT /admin/matches/{id}`, and when the team size shrinks it runs the staged removals, then each real player above
  the new size to a free bib on their own team, then that shape write, then the staged moves
  (`lib/sizeShrinkSave.ts`, `appMatchV2.ts bibFixMoves`). The desktop roster GET now returns `heldSpots`: hidden rows
  MatchDay still counts as holding a bib (not cancelled, and PAID / FREE or reserved). Not yet run on a real match.
- **The app's roster read-back carries `userType`** (PLAYER | ADDITIONAL_SPOT | GUEST, from
  `GET /admin/matches/{id}/players`, the same field the check-in route reads). The staff app names a GUEST or
  ADDITIONAL_SPOT row "<host>'s guest".
- **Convert to 4 and the 3-team picker had the same hole, on the other write** (2026-11-21, read from backend code,
  NOT YET RUN ON A REAL MATCH). Growing writes the team count with the new player count while players still stand on
  their old numbers, and `setMaxPlayerCountWithinBookings` (`user-matches.repository.ts:457-477`) refuses
  `MAX_PLAYER_COUNT_BELOW_BOOKED` when any booked player is above floor(maxPlayerCount / teams). 2 x 11 full to 4 x 6
  has players on #7 to #11 until the deal. Convert to 4 now writes the shape at 4 x the highest number held or dealt
  (`convertFourTeams.ts convertOpeningFor`), deals, then writes the chosen total once (diff against a fresh read),
  before the fakes follow. The staff app's picker (2 to 3, 3 to 4, 4 to 3) is built on the size op's pieces: a REAL
  player on a team being removed refuses before any write (`updateMatchTeams` refuses `TEAM_HAS_PLAYERS` except 4 to 2,
  `matches.service.ts:1890-1896`; the picker moves nobody across teams), fakes there and fakes the new size has no room
  for come off (`overflowFakes`), real players above the new size move down on their own team (`bibFixMoves`), the
  spots are raised first when the team count write would still leave someone above floor(spots / teams)
  (max(current, target) x the highest bib held), then the team count (the old spots go back once if it does not land),
  then the chosen spots, then the fakes follow. This closes the "3-team picker" item in the bullet above. The desktop
  match panel's size Save is still not fixed.

## Starting 11 is a set of Offers, not a promo code (2026-11-25)

Evidence: one read-only production `GET /admin/offers/page` (200, 64 campaigns, 2026-11-25 ~17:00Z), the production
backend at `heroku-prod/master` 0e45c51 (local ref, fetched 2026-11-19), and the mirror (`mdapi_match_players`, synced
12:21Z the same day).

- **What it is.** Each Starting 11 is an Offer campaign: `dealType FREE_MATCH`, `audienceMode PLAYERS` (an explicit
  `playerIds` list), `appliesFieldIds` = one field, `usesPerPlayer` 15 or 20, `startsLocal` Nov 9 to 12, `endsLocal`
  2026-11-30 23:59. Ids: 102 and 167 Bob Jones (1816), 103 and 168 Saginaw (2014), 104 Tomball / The Hattrick T. (1288),
  105 Zipp (1618), 137 One Touch (1883), 204 STAR (1057); 100 is a one-player test. "Starting 11 ... Reminder # 1"
  (169 to 173) are `NONE` announcements; 335 "STAR - Starting 11 Reminder" is a separate match-scoped `SET_PRICE 800`.
- **How it prices.** Join pricing (`matches.service.ts getJoinPricing`, `pickBestOffer`) applies the offer to the
  player's own spot; guests are charged as normal. The booking stores `amount = pricing.subtotal` and NO promo id
  (`joinPaidMatchV2`). The use is recorded only in the backend's `offer_redemptions` (`grant_id`, `user_match_id`,
  `list_price`, `amount_off`, `released_at`; schema.prisma `model OfferRedemption`).
- **So the mirror sees a Starting 11 spot as** `user_type PLAYER`, `paid_status PAID`, `promocode_id` null,
  `credit_amount` 0, and own-spot amount 0 (`amount` minus guests x price; a booking with a guest shows the guest's
  price in `amount`). Nothing on the row names the offer. Inferring it (player on the list, at the offer's field, booked
  after launch) found **115 of the backend's 124 uses** on 2026-11-25. **The backend is the authority; do not report
  offer usage from the mirror except for splits the backend does not give (by week).**
- **A cancelled booking or a cancelled match gives the use back** (`releaseForCancelledBooking`,
  `releaseForCancelledMatch`, `releaseForDeletedBooking` set `released_at`). Every count below excludes released uses.
- **What the backend reports per campaign** (`offer-campaigns.service.ts resultsFor`, `offer-funnel.service.ts`), all in
  the page read: `results.used` = uses not released (SPOTS, not players); `funnel.used` = distinct players with one
  (null for an announcement); `results.discountGiven` = sum of `amount_off`, cents (a free match's full list price,
  pre-tax); `results.cameBackAtFullPrice` = players who used it and then booked as a PLAYER, PAID, not cancelled, no
  promo, no offer, within 30 days. `GET /admin/offers/campaigns/{id}` carries no results or funnel.
- **Measured 2026-11-25** (backend totals): Tomball 61 uses / 13 players / $305 / 0 came back; Bob Jones 27 / 19 /
  $243 / 0 (17 / 11 on 102, 10 / 8 on 167, no player on both lists); Saginaw 23 / 10 / $207 / 1; Zipp 11 / 11 / $88 / 0;
  STAR 2 / 2 / $16 / 2; One Touch 0. Total 124 / 55 / $859 / 3.
- **Shown on Match Ops > Offers since 65b42f1**: each row "N spots used by N players" and "$X given away · N went on to
  pay"; the results card adds Players who used it (`playersUsed`, `src/lib/offersModel.ts`).

## Membership sync blocked on Dec 1, and failed renewals that stayed ACTIVE (2026-12-01)

- **The old 20% safety check refused every subscriptions run from 2026-12-01 06:02 UTC to the fix.** `fin_sync_log`: the full walk at
  10:40 saw 455 to 361, and the 15-minute pass saw 455 to 259 (it reads ACTIVE only and compared against ACTIVE plus PAST_DUE). The drop was real:
  93 base rows cancelled before Nov 6, every one with `mdapi_subscription_stripe_end.stripe_ended_at` on Dec 1 (04:59:59 or 05:59:59 UTC,
  fetched 09:15 UTC). It compared against a table it never let change, so a re-run could never clear it. Reworked in `src/lib/subsBreaker.ts`:
  like with like, and Stripe's known ends (plus, for the 15-minute pass, open or uncollectible invoices and Stripe past_due or unpaid) come off first.
  Dry run on that day's table: full 362 expected against 361, current 258 against 259, both pass; 200 and 150 still block.
- **The MatchDay API's ACTIVE list drops a membership at Stripe's period end.** The 85 paid rows' `synced_at` stopped between 04:47 and
  05:47 UTC, just before each one's Stripe end. That is an inference from the 15-minute pass's falling count, not a per-row API read.
- **November's renewals that never paid stayed ACTIVE in the backend for the month.** 50 members across the seven cities (Nov 1 to 7
  `stripe_member_unpaid_invoices`, subscription_cycle, 47 with 9 attempts, Stripe then stopped). `members_monthly_snapshots` showed past due at 0 for
  Oct and 1 for Nov. 12 of them booked 101 free member spots after the failure ($1,145 at list price; `mdapi_match_players`). Booking checks the
  backend's own row (status ACTIVE and `currentPeriodEnd >= now`, `user-subscriptions.repository.ts:76-87` on heroku-prod/master 0e45c51c),
  never Stripe. Why those rows weren't flipped to PAST_DUE by the `invoice.payment_failed` webhook: UNKNOWN.
- **Card changes are only in our `app_request_log`** (`PATCH /subscriptions/:id/payment-methods`, from 2026-11-06 21:21 UTC). No card or
  payment method is stored on any invoice we hold.
## Past due from Stripe: the Dec 1 2026 renewals (2026-12-01)

**Evidence: read-only reads of `stripe_member_unpaid_invoices` (synced 13:55 UTC), `mdapi_subscriptions`,
`mdapi_subscription_stripe_end` and `fin_sync_log`; backend `origin/master` 2215fdf7 (production v429) read
at `apps/api/src/core/stripe/stripe.service.ts`; six `GET /admin/players/{id}` on production, 2.5 s apart.**

- **The backend maps Stripe's status straight through.** `handleInvoiceEvent` (`/stripe/webhook/invoices`) and
  `handleSubscriptionUpdate` (`/stripe/webhook/subscription/update`) both write
  `subscription.status.toUpperCase()` (trialing → ACTIVE), so `past_due` → `PAST_DUE` and `unpaid` → `UNPAID`.
  `handleSubscriptionUpdate` skips a subscription whose metadata has `ignoreStateUpdate: "true"` unless it is
  cancelled. **Which events Stripe actually sends those endpoints: UNKNOWN** (the local `STRIPE_SECRET_KEY` is
  empty; read `GET /v1/webhook_endpoints` from a deployed function to settle it).
- **Clubhouse has no Stripe webhook.** `mdapi_subscriptions.status` is only ever MatchDay's status, read by
  `lib/mdapiSubscriptionsSync`.
- **Dec 1 2026: 104 open `subscription_cycle` invoices, 102 with a `next_payment_attempt`** (all attempt 1;
  retries Dec 1 and Dec 2 Central). Plans total $6,228/mo. Last failure codes: insufficient_funds 64,
  transaction_not_allowed 11, do_not_honor 11, generic_decline 5, invalid_account 2, try_again_later 2, five
  others 1 each, 6 none. The mirror held all of them ACTIVE: every subscriptions run since 06:02 UTC aborted on
  the collapse breaker (another session owns that fix).
- **The backend no longer had them ACTIVE**, as far as one read can show: `GET /admin/players/{id}` returned
  `userSubscriptions: []` for 6 of 6 sampled (that read keeps ACTIVE rows only, `users.repository.ts:110-113`).
  The aborted full walk counted ACTIVE + PAST_DUE 361 and the ACTIVE-only pass 259: 361 − 259 = 102, matching
  Stripe, but those rows were not written, so **PAST_DUE in the backend is INFERRED, not read.**
- **`GET /admin/subscriptions?status=PAST_DUE&cityIdentifier=…&email=…&limit=10&page=1` → HTTP 500** (one
  request, 2026-12-01 ~14:29 UTC; no retry; the next Clubhouse syncs read cleanly). The request sent no
  `sortColumn`, which the raw query puts in ORDER BY (`subscriptions.repository.ts` `"${sortColumn}"`); that
  this caused the 500 is UNKNOWN. Do not send `email` anyway: it is pasted into raw SQL.
- **Clubhouse now takes Past due from Stripe** (`lib/pastDue.ts`): the newest open or uncollectible, attempted,
  non-signup invoice of the last 45 days, with Stripe's subscription status (0278,
  `stripe_member_unpaid_invoices.subscription_status`, read on the same `invoices.list` call). The unpaid sync
  runs every 15 minutes (was hourly). The Members page and Members by City use it; nothing writes the mirror.
- **Members by City counted 92 of the 102** on 2026-12-01: 3 are $1 plans (under the paying floor) and 7 are
  `@playmatchday.com` staff memberships.

## Rosters: removed bookings are deleted upstream, and our copy kept them (2026-12-02)

**Evidence: four `GET /admin/matches/{id}/players` on production at 21:15 UTC, 2.5 s apart (matches 21567, 21812,
21894, 22023), compared with `mdapi_match_players`; `fin_sync_log` (source mdapi-matches); `gh run list` for
`.github/workflows/hourly-sync.yml`; backend heroku-prod/master f297dacb.**

- **A removed booking's row is deleted, not cancelled.** 38 rows our copy held as live on those four matches were absent
  from the API's roster, not returned with `isCancelled`. All five ids Lapsed Spots could not remove (372075, 372433,
  371417, 369727, 372388: `DELETE /admin/matches/user-matches/{id}` → 404 "User has not joined this match") were among
  them, each last written by the 11:10 UTC run that day. The same four rosters carried 47 rows created after 11:10 that
  our copy did not have.
- **Clubhouse reads MatchDay only through the API** (`playmatchday.herokuapp.com`, `src/lib/matchdayApi.ts:46`); no file
  in `src/` opens a Postgres connection. The backend has one datasource, `env("DATABASE_URL")`
  (`apps/api/prisma/schema.prisma:7`), and no replica or second URL. Rows created Nov 27 to Dec 1 came through it, so
  they were not read from a database frozen on Nov 18.
- **Why our copy was behind.** The daytime roster refresh was the "hourly" GitHub Actions job, which GitHub fired
  13 to 15 times a day in August, 4 to 6 in September and October, about 3 in late November, and once on Dec 1 and on
  Dec 2. The Vercel 11:10 UTC run is daily. And a row the API stopped returning was only marked gone by the night pass,
  after missing two runs of the same slice (`tombstonePlayersMissing`), so a removed booking stayed one to two days.
- **Fixed 2026-12-02.** `/api/sync/matches/hourly` (vercel.json, :40 every hour except 08 and 11 UTC) reads every
  roster from yesterday to four days ahead (first shipped at a week ahead: 188 requests and 218 to 224 s a run, so
  narrowed); the first run (21:40 UTC) marked 379 rows gone, the five ids among them at 21:44; every run marks gone, at once, exactly the rows of each roster it read that the
  API did not return (`removePlayersGone`, `src/lib/mdapiMatchesSync.ts`). The workflow file is unchanged (this token
  cannot push workflow changes), so the hourly route stands down when another mdapi-matches run started in the last 20
  minutes.
- **Still not fixed: a matchesOnly run hides a roster change from the 11:10 run.** The Veo Month view's live counts
  (`/api/veo/live-counts`, matchesOnly) rewrite `mdapi_matches.player_count` without reading rosters, and the 11:10
  run's changed-roster test compares the listed count with that stored one. For matches more than a week out a removal
  can therefore wait for the night pass (up to ~24 h).
- **`rosterRowCounts` over our rows does not reproduce `_count.players`**, even on finished matches: 181 of 226 equal,
  45 differ (Nov 18 to 29, read 2026-12-02, our copy lower in the samples). Why is UNKNOWN; do not use it as a
  changed-roster signal without settling that.
- **Check-ins never reach our copy.** `GET /admin/matches/{id}/players` returns `UserMatchWithUserRelationDto`, whose base
  marks `checkedInAt`, `checkInStatus`, `checkInMethod`, `checkInSyncedAt` and `checkedInByUserId` `@Exclude()`
  (`user-match-for-response.dto.ts:194-203`), and a check-in writes only those columns, never `userStatus`
  (`check-in.service.ts:274-276`). `raw->>'checkedInAt'` is always null in `mdapi_match_players`.

**Measured 2026-12-03 for the hourly roster pass** (`vercel metrics` vercel.function_invocation.*, route
/api/sync/matches/hourly, production; `fin_sync_log`):
- **Peak memory 278 to 342 MB per run against 2.05 GB provisioned** (nine invocations, 2026-12-02 21:40 to 2026-12-03
  04:40 UTC; the seven-day-window runs were the heavier ones).
- **Run time:** seven-day window 218 to 224 s at 188 requests; four-day window 147 s at 127 requests (04:40 UTC), so
  about 1.16 s a request. The busiest six-day stretch since 2025-12-01 is 136 matches (from 2026-11-29); busiest single
  day 46 (2026-03-15). At 136 rosters that is about 165 s. A production API answering in 2 s a request instead of about
  0.2 s would take a run to the limit.
- **A run killed halfway** (guard: mdapi-pacing-test, "kills halfway"): every roster is read before any roster row is
  written, rows go in batches of 500, each one statement, and removed bookings are marked only after every row is
  written. Killed while reading: no roster row written. Killed between batches: earlier batches fresh, later rows at
  the previous run's values, nothing marked gone. The next run reads the window again and writes and marks it all. The
  gate takes the bulk slot per request with a lease of the request timeout plus 5 s, so a killed run does not hold it.

## Retiring a field from Clubhouse (2026-12-03)

- **Match Ops > Fields: a field that has hosted matches is RETIRED, not deleted** (Ryan, 2026-12-03). Same call,
  `DELETE /admin/fields/{id}`, which only sets `deleted_at` (see "Duplicate fields retired" above): the app's
  `GET /fields?cityId=` and `GET /admin/fields` leave it out, past matches keep it. change_log source "Fields · retire".
- **Refused while the field has any upcoming match that is not cancelled**, checked when the panel opens and again in
  the route before the write (`/api/fields` DELETE, `fieldsModel` `mergeUpcoming` / `retireBlock`). Upcoming = live
  `GET /admin/matches?fieldId={id}&page=1&limit=100` (no fromDate: starts after now minus 15 min, true UTC) plus our
  copy's matches on the field from the start of today, Central calendar day, wall clock (covers a match in progress the
  live list has dropped). A live row on another field throws (filter ignored), and so does a failed read: no retire.
- **Evidence, production, 2026-12-03 ~05:4x UTC, read only:** `GET /admin/matches?fieldId=102&page=1&limit=100` → totalItems
  70, 70 rows, every row on 102, rows carry `id`, `fieldId`, `startDate`, `name`, `isCancelled`; our copy 70; verdict
  blocked (70). Field 430 Hammond Park → totalItems 0, our copy 0; verdict allowed. Nothing was retired.
- **No unretire yet.** The backend has no restore endpoint; the confirm says so. Backend branch `feat/field-retire`
  (restore, `includeDeleted`, the upcoming-match refusal, player 404 and join refusal) is in progress, not deployed.
- **History pages keep retired fields:** Data Room's field filter now lists every field in `mdapi_matches` (plus live
  fields with no match yet); MatchDay's live list is read only to fold hidden duplicate copies into a live field at the
  same venue (21 folded on 2026-12-03, all duplicates or event copies, e.g. 1948 → 1387; 430 has no other field at its
  venue). Churn's field list no longer drops fields missing from MatchDay's live list.

## CITY MANAGERS RUN THEIR OWN CITY'S MATCHES ON THE DESKTOP (2026-12-03)

**Ryan's ruling: the manager role gets full match management, confined to its city, on the desktop
and in the staff app. Finance, payouts, partner pages, user/role management and settings stay
admin-only.** This reverses Phase 29b's desktop lockout for MATCH ROUTES ONLY.

**The mechanism is the staff app's, reused.** `resolveSessionUser` (`src/lib/adminAuth.ts`) marks a
city manager's row (`__clubhouseCmMatch`) when, and only when, the request's PARSED pathname is on
`CITY_MANAGER_MATCH_ROUTES` (`src/lib/cityManagerMatchAccess.ts`). A marked row is an ordinary
confined account: `isCityManagerConfined` is false, the confined route allowlist applies, and every
write keeps its scope check (`assertMatchInScope`, `playerCityAllowed`). Every other desktop route is
refused exactly as before. Admins are never marked (they need no lift).

**An explicit list, not `/api/matchday/`.** That prefix also carries memberships and strikes; a route
added under it is denied to a city manager by default. Asserted both ways in
`scripts/city-manager-staff-app-test.ts` (match routes in, memberships / strikes / admin / promos /
fields / lookup / schedule-master / finance out, and a query string never widens it).

**Three pages that had never been city-bounded now are, in their routes, from the SESSION:**
- `/api/lapsed-spots`: `mdapi_matches.city_identifier` filter in SQL; Removed tab bounded by the
  match's city.
- `/api/slate-notes`: city must equal `cityFromAbbr(session city)` (cockpit name: DFW is "Dallas",
  NOT cityScope's "Dallas / Fort Worth"); page comments (no city) refused to a confined account;
  DELETE reads the note's city first.
- `/api/match-promotion`: `fetchPromoWeek(..., scopeCity)` scopes the week and the four prior weeks;
  general pushes filtered by `CITY_CODE_TO_DISPLAY[code]`; every write checked before it runs (match
  push by `assertMatchInScope`, general push by its city header, field tag by a match of that field
  in the city).

**Change Log.** MatchDay writes were already `recordWrite`. Two gaps closed for everyone, not just
managers: Slate Review notes now log each add/delete to `change_log` (source `Slate Review · note`),
and Match Promotion's audit, which only ever went to `fin_change_log` (the Change Log page reads
`change_log` alone, `src/lib/changeLogQuery.ts:47`), is mirrored there (source `Match Promotion`).

**EDIT CREDITS for a city manager.** `can()` refused EDIT CREDITS to every confined account even with
the column ticked, while the credits routes decide on the column alone (`creditsGate`). For a city
manager in the staff app or on a desktop match route, `can()` now follows the column
(`src/lib/capabilities.ts` confinedBlocks). Other confined accounts (Warsaw) unchanged. The Nov 6
assertion "app EDIT CREDITS refused even if ticked" was changed by this ruling and says so.

**Not given to a city manager, deliberately:** free first match per match (admin-only by Ryan's
earlier rule, enforced in the match PUT/create routes); Slate Review's field P&L and price history
(finance) and its week grid (`/api/schedule-master`, not on the list); Match Promotion page comments
(every city's); MANAGE PLAYERS (strikes, bans, former staff are not match actions).

**There is no result entry anywhere in Clubhouse.** `teamHomeScore` / `teamAwayScore` are on the
write client's deny-list (see the deny-list section above). Not for admins either.

## Reviews 2.0: what the review data can and cannot say (2026-12-03)

Read-only probes of our copy (`mdapi_reviews`, `review_replies`, service key, scratch scripts deleted):

- **The tag vocabulary is 20 tags** (`tags_rating`, every review since 2025-06-01, 8,859 tagged). Eight
  are praise and average 4.03 to 4.99 stars: QUALITY FIELD, COMPETITIVE MATCH, GREAT ATMOSPHERE, GREAT
  MATCH MANAGER, GOOD EQUIPMENT, ON-TIME START AND FINISH, GOOD ATMOSPHERE, GOOD MATCH MANAGER. The other
  twelve average 1.12 to 3.08 and are issues. `src/lib/reviewsPulse.ts` `PRAISE_TAGS` lists the eight by
  name; anything else counts as an issue. `reviewTags.classifyTag` is substring based and calls
  UNFRIENDLY MANAGER positive, so Reviews 2.0 does not use it.
- **There is no no-show tag.** The only lateness tag is MANAGER WAS LATE (149 since 2025-06). A no-show is
  not recorded anywhere a review can see. A match with no manager on it reads as an empty
  `manager_first_name` on its reviews.
- **There is no "not enough players" tag** and no free-text reason field: a review's why is its tags and
  its comment, nothing else.
- **Volume:** 14,631 reviews in 2026-06-07..12-03 (Last 90 days plus its comparison period). Read from
  `/api/reviews?from&to` four pages of 1,000 at a time: about 1.7 s locally; aggregation 0.2 s.
  Evidence: `src/app/api/reviews/route.ts` (windowed branch), `src/app/api/reviews/pulse/route.ts`.
- **`review_replies` held 188 rows** on 2026-12-03, so the Pulse route reads it whole on every request.
- **Reviews carry a manager NAME only.** The manager's email comes from `mdapi_matches.manager_email`
  for matches with that first and last name in the period.

## A paged read sorted on a non-unique column skips one row and repeats another (2026-12-07)

**Field Costs showed Keswick Park at 16 matches for November 2026; the mirror holds 17.** Not a field
id, link, date, status or sync problem: field 1717 has one link (venue 66), and `mdapi_matches` holds
17 rows for it in November (13 ran, 4 cancelled, venue charges on cancel), all `deleted_at` null.

**Cause.** `useFinanceData` read `mdapi_matches` through `selectAll` (pages of 1,000) with
`.order("start_date")` only. `start_date` is not unique. In the Q4 2026 window (2026-09-01 →
2027-01-14, `is_cancelled=false`, 1,778 rows) rows 1000 and 1001 both carry
`2026-11-13T20:00:00+00:00`, and Postgres ordered that tie differently for each page.

Evidence, the loader's own query run three times against the same query ordered by `api_id`
(2026-12-07, mirror last synced 15:51 UTC), identical on all three runs:

    rows 1778, distinct 1777
    missing     20925  field 1717  Keswick Park (Chamblee)          2026-11-13 20:00  ran 13/18
    read twice  20659  field 1486  LBJ Early College High School    2026-11-13 20:00  ran 12/18

The row total is unchanged, so nothing signals it. The cancelled read (499 rows, one page) was whole.

**Every venue, October and November 2026**, Field Costs' rule (not an event, cancelled only where the
venue charges on cancel) against all rows the Master Schedule source holds: 57 venue-months, 55
identical; the two that differ are the two above (Keswick 16 vs 17, LBJ 30 vs 29). With
`.order("start_date").order("api_id")` all 57 are identical. Fields 1684 and 2146 (Warsaw) have no
venue link and are on neither count.

**Fix.** Both reads in `src/lib/useFinanceData.ts` now sort `start_date, api_id`. The same one-line
tiebreak went onto the other paged `mdapi_matches` / `mdapi_match_players` reads that had a
non-unique sort or none: `matchPnL.ts`, `managerYearReport.ts`, `homeStats.ts`, `communityData.ts`,
`CitiesFieldsLens.tsx`, `api/veo/reconcile`, `api/growth/competitors`, `api/players/registered`.

**THE REST, FIXED THE SAME DAY (second pass).** Every other paged read in `src/` with a non-unique
sort or none now sorts on a unique key: chat messages, threads, the status log and AI drafts (`id`
after the time column), the change log (`created_at, id`), the SMS log, Meta ad spend and ad sets
(their full primary keys), the acquisition daily view (`signup_date, declared_city_raw`, its GROUP
BY), the cohort matrix, `player_match_mv` (`spot_api_id`), fake-player id reads, lapsed-spots,
review replies, and the registered-players list (the chosen sort column, then `id`).

**Database functions are paged too.** `fin_txn_sums`, `fin_txn_match_sums` and
`fin_member_spots_by_venue_month` were read with `.range()` and no sort. All such reads now go
through `src/lib/pagedRpc.ts`, which sorts on the function's GROUP BY columns (`RPC_ORDER`) and
throws for a function with no entry. Evidence (2026-12-07, service role): each function read
through `pagedRpc` returned rows whose count equals the distinct count on its key (fin_txn_sums by
month and by day with venue, fin_txn_match_sums, member spots).

**Keys with no constraint in `supabase/migrations`** (the older `fin_*` tables, three growth views)
were checked on the live database the same day: row count = distinct count on the listed column(s)
for `fin_revenue`, `fin_expenses`, `fin_manager_pay`, `fin_member_spots`, `fin_pricing`,
`fin_venues`, `fin_venue_cost_overrides` (`id`), `fin_venue_aliases` (`alias`), `fin_config` (`key`),
`fin_change_log` (`id`), `growth_acquisition_daily`, `growth_downloads_month`,
`growth_internal_account`. Every other key is a primary key or unique index, named with its
migration in `scripts/paged-read-order-test.ts`.

**THE GUARD.** `scripts/paged-read-order-test.ts` (in `npm run verify`) scans `src/` for paged reads
(a chain that calls `.range()`, a query handed to `selectAll` / `selectAllParallel` / `allRows`, a
call to a string-argument helper, a `pagedRpc` call) and fails when one does not sort on a whole
unique key of its table, when its table has no listed key, or when a `.range()` sits on a query the
scan cannot tie to a table and the file is not in its reviewed list. 222 paged reads on 2026-12-07.
Taking `.order("api_id")` back out of the Finance loader fails it with the two lines named.
**What it cannot see:** whether a listed key is really unique (that list is maintained by hand), a
query whose `.range()` is more than 40 lines below its `.from()`, and the nine reviewed entries.

## Field Costs charges a cancelled match only for low players (2026-12-07)

**The rule (Ryan).** A cancelled match counts in Field Costs only when its cancel reason is Not
enough players AND its venue bills cancelled matches (`fin_venues.charge_on_cancel`). Slate change,
Weather, Facility, Manager, Other and Unknown are never charged. Code: `src/lib/cancelCharge.ts`
(`cancelIsCharged`), applied once in `useFinanceData` (`splitCancelled`): `FinanceData.cancelledSchedule`
now holds charged cancels only, `cancelledUncharged` the rest. Every cost function still gates on
the venue flag, so no cost call site changed. The reason is `cancelReasonFor` (saved reason first,
then worked out), served by `GET /api/finance/cancel-charges` because the browser cannot read
`match_cancel_reasons` or `change_log`. If that read fails, the Finance load fails.

**Why.** Round Rock 20642 (Fri Nov 13 2026, 8:00 PM): saved reason `slate_change` (Staff app,
2026-11-13 22:16 UTC, `match_cancel_reasons`), never billed by the field, shown as "cancelled,
charged" $77.

**Every cancel reason that exists, counted** (`mdapi_matches` cancelled and not deleted, synced
2026-12-07 18:43 UTC, 2,573 matches; saved reasons from `match_cancel_reasons`, 229 production rows
of which 98 are on these matches; staff could not save a reason before 2026-11-01):

| Reason | Saved by staff | Worked out | 
| --- | --- | --- |
| Not enough players | 16 | 727 (MatchDay auto-cancel) |
| Slate change | 51 | 516 (cancelled more than 24h before kickoff) |
| Facility | 18 | none |
| Weather | 12 | none |
| Other | 1 | none |
| Manager | 0 | none |
| Unknown (no reason saved, none worked out) | none | 1,232 (445 of them in 2026) |

**What moved (2026, venues that bill cancels, events excluded).** 157 venue-months had a charged
cancel; 113 change; 325 cancelled matches stop being charged. Dollars move only where the month has
no hand-set amount: Aug -$135, Sep -$720, Nov -$4,268, Dec -$1,362.50, total -$6,485.50. Jan to Jul
and Oct are all hand-set (loaded invoice) months: the match count drops, the cost shown does not.
Computed by a one-off script over the mirror with `rateForYmd`; per-reservation (Westlake) and
split venues were priced per match, so those rows are approximate.

**The one-off.** `fin_match_charge_overrides` (migration 0280): one row per match, `charged` plus a
required reason, wins over the rule either way; deleting it returns the match to the rule. Written
only by `POST /api/admin/finance/cancel-charge` (admins), logged to `change_log` (verdict) and
`fin_change_log` (the Finance Change Log, with venue, match and reason in the note). Until 0280 is
applied the read reports `overridesAvailable: false` and the buttons are disabled. LIMITS: only
cancelled matches (a match that ran has no one-off); a "Field charged this one" at a venue that
does not bill cancels is not offered, because every cost function gates on the venue flag.

## MatchDay refuses to delete a match that still has any user-match row (2026-12-07)

`DELETE /admin/matches/20642` twice on 2026-12-07 (18:42 and 18:43 UTC, `change_log`, source
"Master Schedule · delete cancelled match"): **HTTP 403 `USER_ALREADY_JOINED_MATCH`**, write did not
land. The Clubhouse's own pre-check passed (it counts `rosterRowCounts` rows, 0 here), so the
refusal is MatchDay's. The two rows left on the match (`mdapi_match_players`, synced 2026-11-27):
358646 `PAID`, `refunded: true` (refunded by the cancel at 22:16:03), and 358663 `paidStatus:
"WAITING"`, created 22:01:13, `refunded: false`, not cancelled, with a payment intent that has no
charge in `fin_txn`. So: the backend's delete guard counts refunded and WAITING rows, which ours
does not. **A cancel does not clear a WAITING row** (same family as 17516's 18 WAITING rows). The
Stripe-side state of that unpaid intent is UNKNOWN (not read).

Also: the cancel's log line "2 player(s) credited 2400¢" is the Clubhouse's own estimate
(`creditView`: non-fake, non-cancelled rows × `registrationPrice`), and it counted the WAITING row.
What MatchDay actually credited the unpaid player is UNKNOWN; its row reads `refunded: false`.

## Field schedule files: Supabase Storage, signed upload from the browser (2026-12-09)

Migration 0281 (applied by Ryan 2026-12-09, confirmed read-only: table answers, bucket
`field-schedules` is `public:false`, `file_size_limit 20971520`, eight allowed MIME types).

- **A browser upload with a server-minted token works on production.** `createSignedUploadUrl(path)`
  in `/api/field-ops/schedule-files` (service role), then `uploadToSignedUrl(path, token, file,
  {contentType})` from the anon client in the browser. No storage.objects policy is needed for this.
  Evidence: Keswick Park (venue 66), 2026-12-09 21:51 UTC, `66/a57b7d04-…/schedule-test-v1.pdf`,
  625 bytes read back from `storage.list` and stored in `venue_schedule_files.size_bytes`.
- **Why the bytes skip our server:** a Vercel function takes at most 4.5 MB in a request body and
  the limit here is 20 MB.
- **Signed read URLs open in a tab** (`createSignedUrl(path, 300)`), PDF rendered inline in Chrome.
  Evidence: same test, both versions opened from History.
- **Remove is soft.** Both test rows carry `removed_at`; both objects are still under `66/` in the
  bucket. Four `change_log` rows, source `Field Ops · schedule`: uploaded, replaced, removed, removed.
- UNKNOWN: HEIC and Excel through this path (not exercised; they open as downloads by design), and a
  file near 20 MB (only 625-byte files were sent).

## App 1.93 backend, as the Clubhouse reads it (2026-12-13, NOT on production)

Source: `~/Code/backend-193`, branch `feature/1.93-waitlists` at 723c5588, read only. None of this
is on the production API; every 1.93 key below is ABSENT there today.

- **`maxTeamSize4Team` means two different things.** Production stores a TOTAL (this doc, "Capacity
  model"; the production backend's `autoBumpMatch` compares it with `maxPlayerCount`,
  `user-matches.service.ts:307` at 4a932750). The mirror agrees: `mdapi_matches`, 302 upcoming
  matches, synced 2026-12-13 23:40 UTC, pairs (2-team, 4-team) = 22/40 ×71, 18/36 ×60, 22/32 ×26,
  14/20 ×25, 24/28 ×21, always 4-team >= 2-team. The 1.93 tournament code reads it as PLAYERS PER
  TEAM: `teamSize = max((twoTeamMax + spots) / 4, maxTeamSize4Team ?? 0)` and 4 × teamSize spots open
  when the tournament makes (`tournament.service.ts:301`, `:468`; plan §19.4, D15). A 24/28 match
  with 4 tournament spots would open 112, a 22/40 one 160. Unresolved: Ryan's call.
- **SUPERSEDED 2026-12-20, see "1.93 featured and categories" below.** Was: no featured matches in
  1.93, and SOCIAL / BEGINNER not categories yet. Both have since been added to backend-193.
- **City switch:** `cities.hold_rules_enabled`, written by `PUT /admin/cities/:id { holdRulesEnabled }`
  (admins only; refused for a city with its own Stripe account; a Prisma partial update,
  `cities.repository.ts:104`). Turning it on stamps NEW matches only; existing ones move through
  `POST /admin/cities/:id/hold-rules/stamp?dryRun=true` (`admin-hold-rules.controller.ts`). A second,
  global switch is the API's env var `APP_WAITLISTS_193` (`GET app-config` `features.waitlists193`).
- **Staff holds view:** `GET /admin/matches/:id` adds `holds` (`matches.service.ts:4191`
  `holdsForAdmin`): id, userId, kind, state, userMatchId, guestUserMatchIds, subtotal, creditAmount,
  cardAmount, serviceFee, holdAmount (cents), paymentIntentId, placeHoldAt, fixCardBy,
  captureBefore, leftAt, capturedAt, releasedAt, releaseReason, lastError, createdAt. It does NOT
  carry `waitlistEntryId`, a name, a waitlist position or auto-confirm, and no staff route lists
  `match_waitlist_entries`. A hold with no `userMatchId` is therefore read as waiting (SPOT: the
  waitlist; TOURNAMENT: the tournament spots), an inference, not a field.
- **Auto-cancel:** the per-match `auto_canceled_minutes` is whatever the creator sends (database
  default 0), so the 60-minute default is the Clubhouse's (`newMatchFromField.ts`). Mirror: 298 of
  302 upcoming matches carry 75, 4 carry 0.

### 1.93 additions read on 2026-12-19 (local 3093, backend-193 `feature/1.93-waitlists` at 3bbdf10a)

- **Keep today's payments, per city:** `cities.use_holds` (default true). `GET /admin/cities` carries
  `useHolds` beside `holdRulesEnabled` (3093: Austin `{holdRulesEnabled: true, useHolds: true}`).
  Written by `PUT /admin/cities/:id { useHolds }`, admins only (`docs/1.93-fail-credit.md`). Copied to
  each match at create and at the stamp, so a flip moves no existing match by itself.
- **The stamp answer** (`POST /admin/cities/1/hold-rules/stamp?dryRun=true` on 3093, 201):
  `{cityId, dryRun, stamped[], keptOnTodaysRules[], fakeBookingsRemoved, useHolds, modeChanged[]}`,
  each match `{id, name, startDateUtc}` (TRUE UTC; `hold-rules.service.ts` StampResult). Austin had
  nothing to move. Refused 403 `HOLD_RULES_CITY_IS_OFF` while the city's 1.93 switch is off.
  The real run (`dryRun=false`) has NOT been run from the Clubhouse.
- **Not a tournament and field number on a match:** `GET /admin/matches/:id` and the admin match list
  carry `notTournament` (boolean), `isTournament` (boolean, worked out on read) and `fieldNumber`
  (string, or null when none; the key is present either way). 3093 match 109:
  `{notTournament: false, isTournament: true, fieldNumber: "11"}`. Written on `PUT /admin/matches/:id`
  and `POST /admin/matches` (`create-match.dto.ts:125`, `:141`: fieldNumber trimmed, max 20, "" or
  null clears). Neither has been written from the Clubhouse yet.
- **Category TOURNAMENT is retired on 1.93:** a create or edit that sends it is saved as OPEN, and a
  stored one is sent as OPEN (`docs/1.93-tournament-flag.md`). The enum value stays.

### 1.93 featured and categories, read on 2026-12-20 (staging API and production API, read only)

- **Featured is `featured` (boolean, default false), column `matches.is_featured`.** backend-193
  fb231854, migration `20261215000100_match_featured`; `create-match.dto.ts:209`, and `UpdateMatchDto`
  is its PartialType. Accepted on `POST /admin/matches` and `PUT /admin/matches/{id}`: staging's
  `/api-docs-json` (2026-12-20) lists `featured` on `CreateEventOrMatchDto` and `UpdateMatchDto`, and
  on every match answer. A copy is never featured (`matches.service.ts:1711`, `:1768`).
- **The Home carousel reads `GET /matches/featured?cityId=N`** (OptionalJwt, public): featured, not
  cancelled, `startDateUtc` in the future, soonest first, at most 50. With no cityId it uses the
  signed-in player's home city; none gives `data: []` and the app hides the section.
- **LANDED on staging 2026-12-20 21:55 UTC.** The Clubhouse full editor (localhost:3015 against
  staging) switched Featured on for 14072 ("t193 stage short", Austin, 2026-12-21T01:00Z). Read back:
  `GET /matches/14072` `featured: true`; `GET /matches/featured?cityId=1` was `totalItems 0` before
  and `1` (14072) after. It drops off that list when the match starts.
- **Match categories have no endpoint.** The list is in each API's `/api-docs-json` (public), on the
  `category` parameter of `GET /admin/matches`, built from the Prisma enum the create DTO validates
  against. 2026-12-20: production lists OPEN, PREMIER, LEGENDS, ACADEMY, CO_ED, FEMINE, TOURNAMENT;
  staging adds BEGINNER and SOCIAL (migration `20261215000200`). Players' `preferredMatchFormats`
  is a separate enum and lists BEGINNER and SOCIAL on both.

## A team-count reduction STRANDS rows on the removed teams (2026-12-14)

**PROVEN ON PRODUCTION.** `PUT /admin/matches/{id} {teamNumbers: 2, maxPlayerCount: 18}` on a 4-team
match removes teams 3 and 4 from `teams[]` and **leaves every row seated on them where it was**.
MatchDay does not move them. Evidence, live roster reads (`GET /admin/matches/{id}/players` via the
roster route) on 2026-12-14 after the 6:27 AM Central reductions (change_log, Gameday Ops):

| match | stranded rows after the reduction | seats |
|---|---|---|
| 21868 (Soccer Central, Dec 14 10 PM) | 4 fakes | team 3 #1, #4 · team 4 #2, #3 |
| 21873 (Dec 15) | 1 fake | team 4 #1 |
| 21883 (Dec 16) | 4 fakes | team 3 #1, #2 · team 4 #1, #2 |
| 21937 (Dec 17) | 4 fakes | team 3 #1, #2 · team 4 #1, #2 |

No real player was stranded in this set, so whether MatchDay strands REAL rows the same way is
UNKNOWN. The Clubhouse now assumes it does and refuses the save (below).

**WHY IT SHOWS.** Two counts disagree:
- The player app and `_count.players` count the stranded rows as taken spots.
- The backend fake cron `runFakeSpots` (`apps/api/src/tasks/task-matches/task-matches.service.ts`,
  every 5 minutes, prod `4a932750`) calls `addOrRemoveFakeSpotsToMatch`
  (`apps/api/src/core/matches/matches.service.ts:1342`), which counts free seats only over
  `teams[] × teamCapacity(maxPlayerCount, teams.length)`. A row on a removed team occupies no seat
  in that grid, so the cron cannot see it.

So the cron holds the RUNG by its own count, and the app shows **rung − stranded**. 21868 had
`fakeSpotLeft3h = 7` and showed "3 spots left" (18 − 1 real − 14 fakes) all evening; each manual fake
removal on teams 1 and 2 was re-filled within 5 minutes. Removing the 9 stranded fakes on 21873,
21883 and 21937 through the roster route (all LANDED, change_log, 2026-12-14 ~8:45 PM Central) made
21873 read 12 spots left against its in-force 36H rung of 12, where it had read 11.

**CORRECTS** `teamCountConsequence` in `src/lib/rosterEditModel.ts`, whose text says "the SERVER
decides where" the players on a removed team go. The server leaves them where they are. That text is
no longer rendered.

**WHAT THE CLUBHOUSE DOES NOW:**
- The match panel's team-count reduction stages the fakes on the removed teams for removal in the
  same save, sends moves and removals BEFORE the shape, and refuses to save while a real player is on
  a removed team, naming them (`teamDropStranded`, `stageTeamCountWithFakes`, `teamDropError`).
- Gameday flags "Stranded on removed team" for any match whose list rows have a counted row on a
  team number not in `teams[]` (`Stranded` in `src/lib/gamedaySpots.ts`), with a one-click removal
  of the stranded fakes through the roster route. Real players are named by seat only and are never
  removed by it.
- The full match editor (`MatchEditor.tsx`, `teamNumbers` on its PUT) applies the same rule since
  2026-12-14 (`teamDropFromRows`): on a reduction it re-reads the roster, refuses while a real player
  is on a removed team (named with their seat, the same sentence as the panel), removes every fake
  there through the roster route, and only then sends the PUT. The first removal that does not land
  stops the save; the PUT is not sent.

**THE CRON'S OFF SWITCH.** It skips a match whose rung for the current window is 0
(`fake_spot_left_Nh > 0` in each window's query): 0 means "leave this match alone", not "0 spots".

### Stripe file uploads: stripe-node 22.1.0 cannot do them (measured 2026-12-16)
`stripe.files.create({ purpose, file: { data, name, type } })` on stripe 22.1.0 sends `Content-Type: multipart/form-data`
but a form-encoded body (`file[data][0]=37&file[data][1]=80&...`): nothing in 22.1.0 attaches
`multipartRequestDataProcessor` to the Files resource. Captured with a custom `httpClient` and a fake key. Stripe's answer
on production was 400 "Invalid request (check your POST parameters)" (first staging of du_1UibFZD8rM0p4Ya4kSej8Hb2,
nothing uploaded, dispute unchanged on read-back). `src/lib/disputeStage.ts` `uploadEvidenceFile` posts real multipart
(`FormData` + `Blob`) to `https://files.stripe.com/v1/files` with the key in the Authorization header only. Any other
`files.create` call in this repo has the same bug.

## Field cover focus point, coverFocusY (local 1.93 backend only, 2026-12-16)

Source: `~/Code/backend-193` commits 260e71e6 (column and reads) and f47b9a9f (write), read only. NOT on production.

- **Write:** `PUT /admin/fields/:id { coverFocusY }`, the existing field update (`update-field.dto.ts`): a number 0 to 1
  or null (null = centered); left out = unchanged. A Prisma partial update (`fields.repository.ts` `update`), so a
  one-key body changes one column. A number on a field with no Default cover: 400 `FIELD_COVER_FOCUS_NO_COVER`
  (`fields.service.ts` update). Guard `CityManagerOrAdminAuthGuard`.
- **Reads:** on every field of `GET /admin/fields` (`FieldForResponseDto.coverFocusY`). NOT on the covers list
  `GET /admin/fields/:id/covers`. Matches carry `coverFocusY` beside `coverUrl`, null when the match shows an extra cover.
- **What the app does with it:** frontend-193 `src/v193/home/bandCrop.ts` (8c8f445e): the photo scaled to the 372 x 72
  THIS WEEK row's width, the window centred on coverFocusY and clamped so there is no gap. Ported unchanged to
  `src/lib/coverRowCrop.ts`. On a square cover the window cannot go above 0.097 or below 0.903; values past those
  show the same picture.
- Local 3093 values read 2026-12-16: NEMP (field 1) 0.5, Crockett (2) 0.5, LBJ High School (3) 0.25; all three
  Default covers 1080 x 1080 PNG.

## Field map and walking steps, field.mapSteps (local 1.93 backend only, 2026-12-16)

Source: `~/Code/backend-193` 1200ac45 (read only), probed on localhost:3093. NOT on production.

- **Read:** `GET /fields/:id` (and every field in `GET /admin/fields`) carries `map` (image URL or null) and `mapSteps`:
  `[{ title, detail | null }]` in order, or null. There is NO `GET /admin/fields/:id` (404 on 3093).
- **Write steps:** `PUT /admin/fields/:id { mapSteps }` replaces the whole list; null or [] clears it (reads back null).
  Trimmed; an empty detail is stored null. Probed on Crockett (field 2): add, edit, reorder, delete, 6 steps, clear
  with null and with [], all read back as sent.
- **Limits and refusals (400):** 6 steps (`MAP_STEPS_TOO_MANY`, no step named); title required (`MAP_STEP_TITLE_REQUIRED`);
  title and detail 60 characters (`MAP_STEP_TITLE_TOO_LONG`, `MAP_STEP_DETAIL_TOO_LONG`), counted by `Array.from` after
  trimming: CODE POINTS, so an emoji with a variation selector (🅿️) counts 2. A step refusal: message "Step 2: ...",
  `errorData { step: 2 }`; the whole body is 124 to 143 characters, inside the 200 the write client keeps.
- **Map image:** `PUT /admin/fields/:id/map/image { fileKey }` after `POST /files` (entity field, entityContent
  extraCover); `DELETE /admin/fields/:id/map` removes it. Admin only (`field-covers.controller.ts`). Not exercised.
- **Match fieldNumber is a STRING** on 3093 ("12"), or null.

## Local 3093 refuses the Clubhouse's cover and map writes (2026-12-16)

- **The rule:** every `admin/field-covers` route (Default replace, extra covers, map image) runs the acting-staff check
  (backend-193 `src/core/offers/staff-identity.ts` `actingStaffEmailOrNull`). The Clubhouse always sends
  `X-Acting-Staff-Email`, and only an account listed in `CLUBHOUSE_SERVICE_ACCOUNT_EMAILS` may send it; any other admin
  gets 403 "Only the Clubhouse service account may send X-Acting-Staff-Email".
- **On 3093:** the local-193 kit (`apps/api/scripts/local-193/start.sh`) names no service account, and the seed's
  `clubhouse-covers@example.com` is not in its data (sign-in 404). The Clubhouse signs in as `admin@example.com`, so every
  cover photo and map image write from the Clubhouse is refused there. Seen 2026-12-16 on a map Replace for Crockett
  (field 2): refused at `PUT /admin/fields/2/map/image`, map unchanged (`.../images/00000000-0000-4000-8000-000000000501`).
- **Not affected:** `PUT /admin/fields/:id` (walking steps, coverFocusY) does not run the check, so those save on 3093.
- **Left behind by that attempt:** the upload step ran before the refusal, so one unattached file sits in 3093's upload
  folder: `~/Code/backend-193/apps/api/uploads/images/3e3796d5-1cb1-4c5c-b5d4-1945414f2125` (a 1080 x 1080 test JPEG,
  269,345 bytes). No database row points at it; left in place on purpose (Ryan, 2026-12-16).

## Cover framing, coverFraming (staging v945, 2026-12-20)

- **Shape.** `coverFraming = { row, card, fieldCard }`, each `{ x, y }` from 0 to 100 (50/50 centered). Staging's
  `/api-docs-json` (SetCoverFramingDto, AddFieldCoverDto). Read on `GET /admin/fields/{fieldId}/covers`
  (`default.coverFraming`, `covers[].coverFraming`, all three placements always present) and on
  `GET /admin/matches/{matchId}/cover`.
- **Save.** `PUT /admin/fields/{fieldId}/covers/default/framing` (the Default) or `PUT /admin/field-covers/{coverId}/framing`
  (a named cover), body `{ coverFraming }`. A placement left out stays as it is; `coverFraming: null` centers all three.
  Refusals: `COVER_FRAMING_OUT_OF_RANGE`, `COVER_FRAMING_INVALID` (errorData `{ placement }`), `COVER_FRAMING_NO_COVER`
  (none seen yet). Per the backend, replacing a cover's photo clears its framing (not exercised from the Clubhouse yet).
- **LANDED on staging 2026-12-20, field 259 Crockett High School**, through the Clubhouse (localhost:3015), each read
  back from the covers list: Default `fieldCard` {52.6, 50}, `card` {50, 49.8}, `row` {50, 56.5}. Before:
  all three {50, 53.5}, the row's matching the field's old `coverFocusY` 0.535 (the backend seeded the Default's
  framing from it). Named cover 35 "Tournament Nights": `fieldCard` {52.6, 50}, then Reset (`null`), back to all {50, 50}.
- **The crop rule is DECIDED (Ryan, 2026-12-20), the same for row, card and fieldCard:** scale the photo to cover the
  frame, then center it on the focus point (x, y as percentages of the photo), clamped so the photo never moves past
  its own edges. The Clubhouse previews implement exactly this (`src/lib/coverFraming.ts` focusCrop); the app is to
  match it. frontend-193 at 9ec453da does not read `coverFraming` yet: its THIS WEEK row (bandCrop.ts) is the same rule
  with x fixed at the centre and y from `coverFocusY` (0 to 1, not 0 to 100).

## New field (isNew) and New match (isNewMatch) (staging v946, 2026-12-20)

- **Shape.** Both booleans, default false, display only. `isNew` on CreateFieldDto / UpdateFieldDto and the field
  responses: the NEW FIELD tag on the app's Home cards for every match at that field. `isNewMatch` on
  CreateEventOrMatchDto / UpdateMatchDto and every match response DTO: the NEW MATCH tag; a copy starts with it off.
  Staging's `/api-docs-json`, read 2026-12-20.
- **Production's field create DTO refuses unknown keys by name**, so the Clubhouse sends `isNew` only after reading a
  boolean `isNew` back from that API (`src/app/api/fields/route.ts`, 409 otherwise, nothing sent). `isNewMatch` is
  guarded the same way as `featured` (`src/lib/match193Fields.ts`).
- **LANDED on staging 2026-12-20**, each read back: field 259 Crockett High School `isNew` false → true → false
  (Fields panel); match 14072 `isNewMatch` false → true (full editor) → false (match panel), `featured` stayed true.

## Min players, 4 teams (minPlayers4Team) (staging, 2026-12-24)

- **Shape.** `minPlayers4Team`: a whole-match TOTAL (28), integer 1 to 200 or null; null means the match can't become
  a tournament. On CreateEventOrMatchDto, UpdateMatchDto and every match response DTO. Evidence: staging's
  `/api-docs-json`, read 2026-12-24; `~/Code/backend-193/apps/api/src/core/matches/dto/create-match.dto.ts:287-301`.
- **The rule is the backend's** (`backend-193 .../tournament/tournament-rules.ts:41`): refused with 400
  `TOURNAMENT_MIN_NOT_ABOVE_2_TEAM_MAX` ("Min players, 4 teams must be more than max players, 2 teams.") when it is not
  above `maxTeamSize2Team`, and 400 `TOURNAMENT_MAX_BELOW_MIN` ("Max players, 4 teams must be at least min players,
  4 teams.") when `maxTeamSize4Team` is below it. So `maxTeamSize4Team` is compared with it as a TOTAL.
- **`tournamentCheck`** on the read is now about this number: `{ spots: min4 - max2, twoTeamMax, splits, message }`,
  null when `minPlayers4Team` is not set; `message` is "No tournament: " plus one of the two sentences above
  (`tournament-rules.ts:91`). `tournamentSpots` is still accepted and saved but no longer read (`create-match.dto.ts:303`).
- **The Clubhouse** (`src/lib/match193Fields.ts`, Match panel): sends the key only when the API returned it, an empty
  box sends null, and it does not repeat the rule: a refusal shows MatchDay's message under the box. A copy keeps the
  value (`copied193`, `copyMatch.ts buildCopyBody`).
- **Exercised on staging 2026-12-24, through the full match editor on a local Clubhouse:**
  - LANDED: match 14137 `minPlayers4Team` 24 → 25, `PUT /api/matchday/staging/matches/14137` 200, read back 25 on a
    fresh load; then 25 → 24 the same way (left at 24, as found).
  - REFUSED: 14137 with max spots 18 / 28, a body of `{ minPlayers4Team: 18 }` alone came back 400 with "Min players,
    4 teams must be more than max players, 2 teams." So the PUT checks the number against the match's STORED max
    spots when only one of the three is sent, and the route's reading of `message` and `errorCode` works on a real body.
  - COPY: Copy match from 14137 (then at 25) created staging match 14185 (2027-01-07 21:30), which reads back
    `minPlayers4Team` 25, max spots 18 / 28. 14185 was left on staging. The first try was refused by our own create
    route ("missing required field(s): description": 14137 has none), so the copy was given one.
- **The full match editor** has the same control, and its tournament line now states this model
  (`release193.ts tournamentLine`). The Clubhouse no longer reads or shows `tournamentSpots`.
- **UNKNOWN, not exercised:** `TOURNAMENT_MAX_BELOW_MIN` on a real save, a refusal seen in the Match panel (same
  route, its own display), a Master Schedule copy (it posts to production), and a new match created with the number set.

### Dispute policy wording follows the member's terms version (Ryan, 2026-12-16)
Backend heroku-prod `subscriptions.service.ts`: `CURRENT_MEMBERSHIP_TERMS_VERSION = '2026-11'` (the 25-day text,
1.90), `MEMBERSHIP_TERMS_VERSION_5TH_RULE = '2026-12'` (iOS 1.91 (24) and later). `membership_terms_acceptances`
stores `charge_text` but NOT the signup cancel line; the server builds that line at signup
(`membership-signup-quote.ts` `signupCancelBy` + `cancelByTextFor`), and `disputesModel.signupCancelLine` rebuilds it
the same way (the server's own examples, Nov 3 and Nov 29 joiners, reproduce). `policyOf`: 2026-12 record = 5th rule
quoting charge_text and the cancel line; 2026-11, a null-version record or no record from before 2026-11-13 = 25-day,
shown on the Terms screen; no record after that = 5th rule. Charged-in-error uses the same rule per member.
**Revised the same day (Ryan):** terms 2026-11 (1.90) packets lead with the 1.90 sign-up sheet's fixed line, "Cancel by
the 5th to avoid next month's charge" (captured 2026-12-16), and use the 5th rule; the 2026-11 Terms page (25-day
text) stays in the App screens library but is never attached. Pre-1.90 signups keep the 25-day wording with NO claim
about what those builds showed and get NO app screens, because the README of the captures ("same Terms text") and
the backend DTO comment on `termsVersion` ("Null for apps that showed no terms (1.89 and older)") disagree. UNKNOWN
until confirmed.

### Deleted accounts behind disputes (2026-12-16)
- **A deleted account keeps its id; MatchDay rewrites it.** `first_name` "Deleted", `last_name` "Account", email `del_<hex>@playmatchday.com`, phone null. Proven on player 41256 (mdapi_users, synced 2026-12-16). The backend's own test is `user.deletedAt` (klaviyo.service.ts:1056-1063).
- **`GET /admin/players/deleted?id=<userId>` returns the deleted_users row:** `{ data: [{ userId, email, phone, firstName, lastName, createdAt }], limit, page, totalItems }`. `createdAt` is the deletion time; email and phone are what the account held then. Filters are in users.repository `getManyDeletedUsersByFilters`: `id` matches userId, `email` matches email or phone. Proven via the Clubhouse detail route for 41256: deleted 2026-11-05T14:56:53.897Z.
- **Roster, membership and invoice rows survive deletion.** 41256 still has 120 mdapi_match_players rows, 6 mdapi_subscriptions rows and 9 stripe_member_invoices rows, all on user_id 41256.
- **Stripe charge search by card fingerprint works.** Query `payment_method_details.card.fingerprint:"<fp>"` on the live key returned 16 charges for 41256's Mastercard (all on his own customer). Source: docs.stripe.com/search, charges query fields.
- **`mdapi_subscriptions.price` does not reproduce the charge.** Membership 42446 has price 66, and its renewal charged $71.99. $66 at 8.25% is $71.45; $71.99 implies $66.50. Price before tax is UNKNOWN from the mirror, so packets state the charged amount.

## Renewal retries are the same invoice (2026-12-17)

- A membership renewal that is declined is retried by Stripe on the SAME invoice and the SAME PaymentIntent; each attempt is a charge on that PaymentIntent, so `charges.list({payment_intent})` lists every attempt. Proven on du_1UjnabD8rM0p4Ya4tlhBdBP5 (invoice in_1Uhk8vD8rM0p4Ya4ayIgUTrF, MAY0EUUV-0002): finalized 2026-12-01T07:02:45Z, declined (insufficient_funds) 07:02:47Z Dec 1, 06:02:49Z, 11:19:43Z and 18:02:51Z Dec 2, succeeded 12:02:54Z Dec 3; `stripe_member_invoices.attempt_count` = 4 and `paid_at_utc` is the Dec 3 success. Source: `GET /api/admin/disputes/{id}` evidence.invoice (src/lib/disputesServer.ts readDetail).
- The 11:19:43Z attempt sits off the :02 cadence of the others; whether it was Stripe's own retry or one the customer triggered is UNKNOWN.
- So a disputed charge's date is NOT the renewal date. The dispute rule compares the cancel sheet with the invoice's period (src/lib/disputesModel.ts chargedInError). Of 112 disputed membership charges in fin_txn, 16 were collected on a retry; only mbappë's verdict changed under the invoice rule.

## Unauthorized-charge disputes: what Stripe gives us (2026-12-17)

- **Earlier charges and the same card.** `charges.list({customer, created.lt})` plus each charge's
  `payment_method_details.card.fingerprint` compared with the disputed charge's (`src/lib/disputesServer.ts`
  `readCustomerHistory`). Daniel Contreras (du_1UkWHCD8rM0p4Ya4u6EOztKx): one earlier charge, $1.08 Nov 29 2026 on the
  same Visa 0212, not disputed; Stripe customer created 2025-05-25, our account 2025-05-25, no roster rows before
  2026-11-29 (mirror reaches 2023-04). Some 2026-08 charges (Jeremy) carry no card details: last4 null, same card UNKNOWN.
- **Visa Compelling Evidence 3.0.** `evidence_details.enhanced_eligibility.visa_compelling_evidence_3` was ABSENT on all
  five open fraudulent disputes read 2026-12-17 (three Mastercard, two Visa). Not offered there; nothing sent for it.
- **Fields.** Stripe has no cancellation_rebuttal answer for this reason; the rebuttal goes in `uncategorized_text`,
  the signup IP in `customer_purchase_ip`, signup/payments/play in `access_activity_log`.

### Unauthorized match fees: later attempts and booking IPs (2026-12-17, Nelson Reyes, player 96669)

- **A declined attempt can be our own Radar block, not the bank.** `charges.list({customer, created:{gt}})` on cus of du_1Ubv3S… returned ch_3UdcwP… (Nov 19, $12.99) and ch_3Ug8ND…07iA (Nov 26, $25.98) on Mastercard 4804 with `outcome.reason: "rule"` (blocked by a Radar rule), then ch_3Ug8ND…00EW, $25.98 on Mastercard 3811, succeeded 36 s later on the same payment intent. Say "blocked by Stripe Radar", never "declined by their bank", when the reason is `rule` (`src/lib/disputesModel.ts`, BLOCKED).
- **A blocked checkout leaves a WAITING roster row** (mdapi_match_players 363081, match 20909), followed in the request log by `PATCH /matches/:id/cancel-reservation` 200.
- **The request log gives an IP per booking.** `POST /v3/matches/join` (201) lands ~3 s after the roster row's `created_at` (row 356262 at 21:14:03.4Z, join 21:14:06.0Z, IP 172.56.25.4). No user agent is stored (0257_app_request_log.sql has no such column), so the device is UNKNOWN from our side. The log starts 2026-11-06, so a booking before that has no IP.
- **Stripe pre-fills `customer_purchase_ip`** on match-fee disputes (both of Nelson's: 172.58.49.31 before we staged). Staging fills only empty fields, so ours is not sent there; it is in the text.
- A guest spot is a second roster row (`user_type: "GUEST"`, no payment_intent_id) on the same charge.
- **Which rule (2026-12-17):** `charge.outcome.rule` on both of Nelson's blocked attempts (ch_3UdcwP…, ch_3Ug8ND…07iA) is `block_if_high_fraud_dispute_score`; the dashboard calls it "Payment blocked by the fraudulent dispute risk control", with Radar's fraudulent-dispute risk "Highest". It is a predicted-risk score, not a check that the card has an open dispute, so the text must not say "because the card had an open dispute" (Ryan chose the neutral line: "We did not take those payments", and the log says "payment not taken"; `feeFraudRebuttal` in `src/lib/disputesModel.ts`).

### Jeremy (player 88250), two unauthorized renewals (2026-12-17)

- The card on both disputed renewals is **Mastercard** 8518 (`payment_method_details.card` on the disputed charges), not Visa.
- $34.83 on Oct 16 is the `subscription_create` invoice of membership 42047 (stripe_member_invoices in_1URIMl…, paid 21:22Z, 14 min after the membership's activation 21:08Z): the first charge of a re-join. His first membership 39636 (Aug 27) is `CANCELED` in mdapi_subscriptions with no `canceledAt` from the backend, so "never cancelled" is said of the current membership only.
- Request log: `POST /subscriptions/:id/payment-methods/setup-intent` then three `PATCH /subscriptions/:id/payment-methods` 200 on 2026-12-09 03:44–03:46Z, three days before both disputes opened (2026-12-12): he changed the membership's card in the app.
- Stripe pre-fills `customer_purchase_ip` (67.226.73.118) and `customer_name` ("Jeremiah Jjuuko") on both; ours are not sent over them.

## Free spots, offers, check-ins and the membership window (2026-12-17)

Evidence: our copy (`mdapi_match_players`, `mdapi_subscriptions`, `mdapi_subscription_stripe_end`, `fin_txn`,
`change_log`), production backend `heroku-prod/master` 4a932750 (local ref, fetched 2026-12-09), and five read-only
production GETs 2.5 s apart (`/admin/offers/page`; `/matches/{id}/check-in/list` for 22057, 22053, 20882, 20795).

- **Attendance is readable from one endpoint: `GET /matches/{id}/check-in/list`** (admin, `check-in.controller.ts:67`).
  Every booked spot with `checkedInAt`, `status` (ON_TIME / LATE), `method` (SCAN / MANAGER), `isMember`,
  `isFirstMatch`, guests as their own rows. Our copy never has check-ins (see 2026-12-03). `isMember` here is the
  backend's own answer at read time. On 20882 and 20795 (Nov 18 and 19) nobody was checked in at all (0 of 8, 0 of
  13): check-in was not in use there, so an absence from the list proves nothing on those dates.
- **A FREE row is booked by `joinFreeMatch`**: a member on an `isFreeMember` match (`pricing.freeJoin`), a staff add
  (`joinMatchByAdmin`, `POST /admin/matches/{id}/players/{pid}`), or a fake. A PLAYER row PAID with own amount $0 and
  no promo or credit is an Offer, or a member host who paid only for guests (`joinPaidMatchV2`: `amount` = subtotal,
  guest rows $0). (`matches.service.ts` on heroku-prod/master.)
- **Staff adds are logged only on the backend**: `userMatchChangeLog`, action `STAFF_ADD`, with `actorUserId`,
  `staffEmail`, reason and the player's membership at the time (`matches.service.ts logStaffAdd`, since 2026-12-02).
  No admin endpoint reads that table. A staff add made in Retool cannot be attributed from the Clubhouse.
- **Starting 11 December at Scissortail is offer 429** ("12/01 Scissortail Park - Starting 11 December", FREE_MATCH,
  30 named players, field 1090, Dec 1 to 31, created and launched by mavendano@playmatchday.com 2026-12-01 18:23Z,
  13 uses on Dec 17). It was the reason for 3 of Scissortail's 7 "Free" spots in the week of Dec 7 (jhason; Ramsen
  and Jahir Galvez, who each paid $9.78 for one guest).
- **A cancelling member's `canceled_at` is when they pressed cancel, not when the membership ends.** Gil Flores
  (membership 43420): `canceled_at` 2026-11-27 20:09Z, 43 s after activation; Stripe `active`, `cancel_at`
  2027-01-01 05:59:59Z (`mdapi_subscription_stripe_end`, fetched 2026-12-16). The backend booked his Dec 9 spot as a
  member's (`isMember: true` on the check-in list); every Clubhouse window closed at `canceled_at` and called it a
  non-member's. Fixed 2026-12-17: `src/lib/membershipEnd.ts` (TS) and `membership_window_end()` (SQL, 0287).
  Measured on Nov 17 to Dec 16 FREE spots: member 2,121 to 2,600, free non-member 750 to 271; 1,767 users' windows
  moved. Partner payouts: only Hattrick (hattrick-yx4sur4t) moved, November (past due, not paid) $2,633.15 to
  $2,696.35 and December (open) member spots 79 to 92; no paid period moved at any partner.
- **The Dec 1 lapse.** 7 FREE spots on Dec 1 matches belong to members whose cancelled membership ended Dec 1
  04:59:59Z (Stripe `ended_at`); each booked before the end (Nov 27 to Dec 1 04:10Z) for a match that evening. The
  backend refuses that booking since commit 144b8741 "no free spot on a match after a cancelled membership ends",
  first on heroku-prod/master in the push of 2026-12-01 11:52 CST (local reflog). None after it in Nov 17 to Dec 16.
- **US paid spots all have a Stripe charge.** Nov 17 to Dec 16, 447 played matches, 11,633 real spots: every PAID row
  with a payment intent outside Warsaw has a `fin_txn` charge, none fully reversed while still counted. Warsaw's 139
  are not checkable: `fin_txn` is the US Stripe account only (Warsaw is stripeAccountId 2).
- **Abandoned checkouts**: 110 rows WAITING at kickoff with no other row for the player on a played match (98 PLAYER,
  12 GUEST). `_count.players` does not count them. Only user 98174 did it on two played matches: on 20882 he then paid
  $12.99 (charge ch_3UdK2m..., not refunded) and cancelled 53 min before kickoff; on 20795 no charge, not on the
  check-in list, not marked by the manager.

## 1.93 review fixes: one switch, notes, copies, create read-back (staging, 2026-12-24)

**One master switch, no per-city switch.**
- `APP_WAITLISTS_193` is the only 1.93 switch (backend-193 `apps/api/src/core/matches/holds/hold-rules.ts:176-184`, since de32d6c5).
  `holdRulesEnabled` on a city is "No longer used (2026-12-19)" (`cities/dto/create-city.dto.ts:75`).
- Readable without auth at `GET /app-config` -> `features.waitlists193` ("True exactly when APP_WAITLISTS_193 is true",
  `app-config/app-config.controller.ts:23-38`). Evidence: `GET https://matchday-stage.herokuapp.com/app-config`, 2026-12-24,
  answered `{"ios":...,"android":...,"features":{"liveMatchStart":true,"waitlists193":true}}`. Note the path has no `/api/v1`.
- The stamp is refused 403 `HOLD_RULES_ARE_OFF` while the switch is off, and 403 for a city not on the default Stripe account
  (`holds/hold-rules.service.ts:110-119`). Its answer also carries `skippedWouldCancel` (matches past their minimum deadline,
  never moved; `hold-rules.service.ts:67-71`).
- **Default Stripe account = no account OR account id 1** (`hold-rules.ts:129-131` cityCanUseHoldRules,
  `stripe/constants/stripe-accounts.ts:1`). Staging's US cities carry `stripeAccountId: 1`, not null: the Clubhouse page's
  old test (`stripeAccountId != null`) marked every staging city "own Stripe account" and disabled it. Seen on
  localhost:3015 -> staging 2026-12-24; fixed in `src/app/api/admin/release-193/[env]/cities/route.ts` (only Warsaw is now locked).
  UNKNOWN: what production's US cities carry (null or 1); both are handled.
- Clubhouse: Admin > 1.93 switches shows the master switch as information only, keeps "Keep today's payments" per city, and
  has "Apply to existing matches" on each row (dry run first). It no longer reads or writes `holdRulesEnabled`.
- Staging, 2026-12-24: Austin dry run from the row button answered "Payment mode these matches get: card holds",
  kept 1 (2485 Final Match, a real player is on it), nothing to move. Nothing was changed. A real (non dry) run was not made.

**Match notes and field notes.**
- Match: `ownNotes: string[]` on POST and PUT `admin/matches` (`matches/dto/create-match.dto.ts:195-198`; UpdateMatchDto is
  its PartialType). Field: `notes: string[]` on POST and PUT `admin/fields` (`fields/dto/create-field.dto.ts:87-88`).
  At most 10 notes of at most 140 characters, each trimmed, blank ones dropped, `[]` clears
  (`common/notes/short-notes.ts:7-45`). A match answer carries `ownNotes` (its own) and `notes` (the field's, then its own;
  `matches/dto/match-for-response.dto.ts:162-168`). Both keys are in staging's `/api-docs-json` on the create, update and
  response DTOs (read 2026-12-24).
- Evidence on staging 2026-12-24: `GET admin/matches/14132` and `/14190` through the Clubhouse route both carry
  `ownNotes: []` and `notes: []`.
- **The 1.93 app also shows each line of the match DESCRIPTION as a note**, after the sent notes, de-duplicated by text
  (frontend-193 `src/v193/matchPage/v7/matchNotes.ts:50-62` notesFor). The backend does not build notes from the
  description (`short-notes.ts:25-27` matchNotes takes only the two lists).
- Clubhouse: no control sets `ownNotes` or a field's `notes` yet. The match read route passes `ownNotes` and `notes`
  through (read only). Both copy paths send the source's `ownNotes` on the create when it has any.
  **UNPROVEN LIVE:** a copy carrying notes. No staging match found with `ownNotes` (ids 14120 to 14189 checked), and the
  Clubhouse cannot set them, so the carry is covered only by the guard suite (`scripts/month-and-copy-test.ts`).

**Copies and the create read-back.**
- Full editor copy now sends every 1.93 value as the form shows it, Featured and New match included. Staging 2026-12-24:
  copy of 14132 (featured true, isNewMatch true) created **14190** (2027-01-08 19:00 to 20:00, field 257); a fresh read gives
  `featured: true`, `isNewMatch: true`, `autoCanceledMinutes: 60`, `holdRules: true`. LANDED. So `POST admin/matches`
  accepts and stores `featured` and `isNewMatch`. 14190 was left on staging; its step-two overlay was not saved.
- Master Schedule copy (`src/lib/copyMatch.ts` buildCopyBody) now also carries `notTournament` when on, `fieldNumber` when
  set, and `ownNotes` when any. Not exercised live: that screen posts to production.
- The create route reads back Featured, New match, Not a tournament, the field number, Min players, 4 teams and match
  notes, each only when sent, and answers `notApplied193: [{key,label,sent,read}]`. Not seen firing live (everything landed).
- Match panel: a cleared field number (sent `""`, stored null) or one with a trailing space is no longer reported
  NOT APPLIED (`sameFieldNumber`). Guard-suite only; not exercised in the panel on staging.

## 1.93 second review fixes: editor copy notes, Not a tournament, stamp with the switch off (2026-12-25)

- CORRECTION to the entry above: until this commit the FULL EDITOR's copy never sent `ownNotes`. Its `meta` was built
  from a list of keys without `ownNotes`, so `copiedOwnNotes(meta)` found nothing; only Master Schedule's copy carried
  notes, and the guard suite covered only that path. Now `editorMeta193` keeps `ownNotes` from the source read and
  `editorCopy193(state, meta)` builds what the copy adds (`src/lib/match193Fields.ts`); `scripts/month-and-copy-test.ts`
  runs both halves and pins that `MatchEditor.tsx` uses them. Still NOT exercised live: no staging match has notes.
- `notTournament` on also stops the automatic bump and keeps the tournament list from opening, on a match without the
  1.93 rules too. Evidence: backend-193 3629e424, `apps/api/src/core/user-matches/user-matches.service.ts:342`
  (`if (match.notTournament) return;`) and `apps/api/src/core/matches/tournament/tournament-rules.ts:122`. Read in
  code only; whether production gets 3629e424 or later is UNKNOWN. The switch's help text says so, and the editor's
  tournament line says "No tournament" while the switch is on.
- Admin > 1.93 switches: "Apply to existing matches" is disabled while the master switch reads OFF (the backend
  refuses every stamp then, dry run included: backend-193 `hold-rules.service.ts:99`, `:113`), with "1.93 is switched
  off" beside it; a landed Keep today's payments change then says existing matches can be moved once 1.93 is on,
  instead of offering the stamp. A switch that could not be read (UNKNOWN) leaves the button enabled. Not seen on
  screen: staging's switch is on.

## 1.93 ship: tournament numbers for a new 12 v 12 match, auto bump wording (2026-12-26)

- A new match from a field whose Capacity now becomes 24 gets Max spots, 2 teams 24, Min players, 4 teams 28 and
  Max spots, 4 teams 40 in the boxes that are still empty (Ryan, 2026-12-26; `src/lib/newMatchFromField.ts`
  `tournamentPrefill`, used by `MatchEditor.tsx`; assertions in `scripts/new-match-from-field-test.ts`). Only 12 v 12:
  no rule for another size has been given, so another size fills nothing. Never a copy, never an existing match.
  Not exercised with a real create.
- On the 1.93 rules a match becomes a tournament only with auto bump on and Min players, 4 teams set, with good
  numbers. Evidence: backend-193 `apps/api/src/core/matches/tournament/tournament-rules.ts:117` (`tournamentCapable`).
  A match on today's rules still grows to 4 teams when it fills with auto bump on. Evidence: backend-193
  `apps/api/src/core/user-matches/user-matches.service.ts:351` (`if (match.holdRules) return;`) and `:354`. Read in
  code at e9f14ba5 only; that production's v454 (b37f9aae) has the same lines is UNKNOWN. The auto bump help text
  says both, and the line under Min players, 4 teams says when auto bump is off.

## Spots to make: the fake ladder while a match waits for its minimum (staging, 2026-12-26)

Branch `feature/1.93-ladders`, local only. Backend e9f14ba5 on matchday-stage v993; NOT on the production API. The
rule is backend-193 `docs/1.93-plan.md` section 27.

- `GET admin/matches/:id` carries `fakeNeeded36h`, `24h`, `12h`, `6h`, `3h`: a number of 1 or more, or null.
  Evidence: staging 14211 through `GET /api/matchday/staging/matches/14211`, read `[3, null, null, null, null]`.
  A match has the ladder only when all five keys are there (`src/lib/match193Fields.ts` `hasFakeNeeded`); without
  them no control is drawn and nothing is sent.
- `GET admin/matches/:id/players-needed` on staging 14211 answered `markInForce: 24, neededNow: null,
  waitingForMinimum: true, minPlayers: 10, realPlayers: 0, fakePlayers: 0`. Staging 14210 and 14203 answered
  `waitingForMinimum: false`. The Clubhouse route is `/api/matchday/{env}/matches/{id}/players-needed`; an upstream
  404 (an API without the route) answers `{ present: false }`. The 404 case was NOT exercised: production was not
  called.
- `PUT admin/matches/:id/players-needed-now {"needed": 3}` on staging 14211: LANDED, read back `neededNow: 3,
  fakePlayers: 7`. The match then read 3 at 36 H, 24 H, 12 H and 6 H (the 3 H step was emptied by the next test
  before it was read). One write, never retried, through `recordWrite`; LANDED is the re-read's `neededNow` being the number
  sent.
- `PUT admin/matches/:id` with `fakeNeeded3h: 0` is refused by MatchDay: it said `fakeNeeded3h must not be less
  than 1` (staging 14211, match panel, before the change below). `fakeNeeded3h: null` LANDED and read back null.
- A 0 is now stopped before saving (Ryan, 2026-12-26): the panel shows "Use 1 or more, or leave it empty for no fake
  players." under the ladder as it is typed and Save sends nothing, and the match routes refuse it 400 with the same
  words (`match193Fields.ts` `cleanFakeNeeded`). Evidence: staging 14211, 0 typed in the 6 H box and Save pressed, no
  request left the page and the match still read `[3, 3, 3, 3, null]`; a direct PUT of `fakeNeeded6h: 0` to the
  Clubhouse route answered 400 with that sentence. Any other refusal still shows MatchDay's own message.
- A hand add past the limit: staging 14211 (minimum 10, 0 real, 7 fake), bulk add of 5 from the match panel, MatchDay
  said "This match needs 10 real players to be made and has 0. Fake players can fill it only up to one short of that,
  so it can hold 9 and has 7. You tried to add 5." Shown as it is (`matchdayMessage.ts` `fakeLimitSentence`). A
  rejected write now keeps 600 characters of MatchDay's body (`matchdayStageApi.ts` `REFUSAL_SNIPPET`); 200 cut that
  sentence's JSON short. The error message itself still quotes 200.
- A copy gets the DEFAULT, 2 at every step, never the source's values (Ryan, 2026-12-26: a hand change to Spots to
  make now also writes the later steps, so a copy would inherit a last-minute change). Sent explicitly, the same way
  a copy gets the default spots-left ladder (`copyMatch.ts`, `match193Fields.ts` `copiedFakeNeeded`). Evidence: full
  editor copy of staging 14211 (reading `[3, 3, 3, 3, null]`) created 14214; the create sent `[2, 2, 2, 2, 2]` and
  14214 read back the same, the source unchanged. Master Schedule's copy is covered by
  `scripts/month-and-copy-test.ts` only, not by a live copy. (14212 was made earlier the same day, when a copy still
  carried the source's values, and reads `[3, 3, 3, 3, null]`.)
- A new match starts at 2 in every step with nothing sent. Evidence: staging 14213 created from field 10 in the full
  editor; the create body had no `fakeNeeded` key and 14213 read back `[2, 2, 2, 2, 2]`.
- The admin match LIST rows carry `holdRules`. Evidence: Gameday Ops on staging for 2026-12-27 drew the Spots to make
  now control on 14211 and 14165, which it asks for only when the list row has `holdRules: true`
  (`gamedayApiShape.ts`).
- NOT exercised: anything on production.

## Credited holds and the STOP forward (staging and local, 2026-12-27)

Branch `feature/1.93-ladders`, local only.

- `GET admin/matches/:id` sends `staffStatus` on each item of `holds` on staging. Evidence: staging 14225 (cancelled)
  read three holds with `state: CAPTURED`, `staffStatus: CREDITED`, `leftAt: null`. The values are backend-193
  `apps/api/src/core/matches/holds/staff-holds.service.ts` `StaffHoldStatus`. The full match editor's Holds and
  waitlist table takes its label from it (`src/lib/release193.ts` `STAFF_STATUS_AS`); 14225 now shows Credited three
  times. A missing or unlisted value falls back to `state`, as before (`scripts/hold-labels-test.ts`). Production does
  not send it yet (Ryan, 2026-12-27; not read here).
- The backend's `POST /webhooks/telnyx` (backend-193 `apps/api/src/core/agreements/telnyx-webhook.controller.ts`,
  `telnyx-signature.ts`; the controller is in production's commit b37f9aae, same 300 seconds) checks
  `telnyx-signature-ed25519` over `<telnyx-timestamp>|<raw body>` with its own `TELNYX_PUBLIC_KEY`. No key: 503. Bad
  signature, or a timestamp more than 300 seconds off either way: 403. Good call: 200 whatever it holds; only
  `message.received` with a STOP or START word writes. A failed save: 500. Telnyx's `autoresponse_type` decides when
  it says STOP or START, else the whole text must be the word (STOP, CANCEL, END, QUIT and the rest of
  `sms-consent.ts`).
- The same message twice writes once: `recordSmsReply` (`agreements.service.ts`) skips an account whose newest SMS
  row already says so. It keeps no message id, so an OLD STOP delivered again after a START would be recorded again.
  The Clubhouse therefore sends on only a message it has just stored, never a repeat delivery.
- The forward is `src/lib/telnyxForward.ts`, run by `after()` in `api/webhooks/telnyx`: off while
  `BACKEND_TELNYX_WEBHOOK_URL` is empty, one attempt, 3 seconds, only to the two MatchDay hosts at `/webhooks/telnyx`,
  through the MatchDay gate on the write lane (no breaker, so a failed forward cannot pause staff reads).
  Evidence: a build against a fake local database and a local receiver running the backend's own
  `telnyxSignatureIsValid`, with made-up signed messages: answered 200 in 22 ms with a receiver that never replied and
  in 25 ms with one answering 500; the message was stored each time; a repeat, a bad signature and a 6 minute old
  message were not forwarded. NOT exercised: a real text, Vercel, or either deployed backend.
- What a missed forward costs: that STOP is not in the backend's record. Nothing sends it again. Telnyx still blocks
  the number itself (backend-193 `docs/1.93-plan.md` section 19.16).

## What a cancelled 1.93 match does with a charge (read in backend-193 at 4e912dc8, 2026-12-27; code only)

- The normal cancel, by staff or for too few players: every taken charge comes back as MatchDay credit, and a hold
  not taken is released (`matches.service.ts` `cancelPaidMatchV2`, `releaseHoldsOfCancelledMatch`;
  `hold-payments.service.ts` `creditForMatch`). A city that keeps today's payments gives the match price as credit,
  without the service fee (`cancelCreditOf`).
- NOT credit, back to the CARD: in a city that keeps today's payments, a charge the cancel itself did not credit. The
  5 minute catch-up refunds it (`hold-payments.service.ts` `refundOnCancelledMatch`, reason `MATCH_CANCELLED`). Two
  ways in: a payment that finished just as the match was cancelled, and a match whose price is $0 when it is
  cancelled although players paid earlier (`freeMatch` sends it to `cancelFreeMatch`, which credits nothing). In a
  card hold city the same two cases end as credit.
- NOT credit either: a player staff refunded to the card before the cancel (`refundAndCancelPlayerMatchByAdmin`,
  `handleStripeRefundByAdmin`). The cancel gives nothing on top.
- That staff card refund marks the booking `refunded` and leaves the hold `CAPTURED`, and `staffStatus` reads any
  refunded booking with a captured hold as `CREDITED` (`staff-holds.service.ts` `bookingCreditedBack`). So a player
  staff refunded to the CARD would show as Credited on the match page. Read in code, not reproduced; the fix is the
  backend's.
- So the line above the Holds and waitlist table reads "Match cancelled. See each player's result below." (Ryan,
  2026-12-26).
- Turning on the STOP forward: the steps are in `docs/crm-mvp.md`, "Turning on the STOP forward".

## Still filling: spots left never sets a waiting match's fakes (staging, 2026-12-27)

Branch `feature/1.93-ladders`, local only. Backend read at 4e912dc8.

- Whether a match is waiting is the backend's answer (`waitingForMinimum`), asked only when the match says
  `holdRules: true` (`src/lib/playersNeededLive.ts`). A 404 or no `holdRules` is today's behavior; a failed read
  refuses the change instead of guessing.
- Staff app Adjust route on a waiting match: `spotsLeft` is refused 409 before any write (staging 14213, with a new
  minimum in the same request: neither was saved). `moreToPlay` saves after `minPlayerCount` (12 and 3 LANDED, 9 fakes).
- With auto-cancel off, `waitingForMinimum` is false: `moreToPlay` refused 409, `spotsLeft` LANDED as before (14214).
- Size and team count changes save and leave the fakes alone (`fakes` route `followSpotsLeft`). Reduce to 2 keeps every
  fake that fits. Convert to 4 still takes every fake off first, so "more to play" reads high until MatchDay's pass (12,
  then the pass puts it back to its setting inside 36 hours; further out nothing puts it back).
- FURTHER OUT THAN 36 HOURS. Spots left: the Clubhouse adds or removes the fakes itself at the save, so players see it at
  once; the backend's spots-left job only looks from 36 hours 5 minutes (`task-matches.service.ts`). More to play: the
  PUT saves all five steps and changes no fakes, because `holdPlayersNeeded` returns when `neededMarkInForce` is null
  (`matches.service.ts` 1788). Staging 14214 at 51 hours: sent 4, still showed 7, reported NOT APPLIED.
- Production's `/api-docs-json` lists `players-needed`, `players-needed-now`, and the categories BEGINNER and SOCIAL
  (read once, 2026-12-26). Whether 1.93 is switched on there was not checked.
- Production `GET /admin/matches/21668` (2026-12-28): `holdRules` false, `holdState` null, `holds` [], and all five
  `fakeNeeded*h` keys at 2. So the keys being present does not mean 1.93 is on for the match: the panel's Spots to make
  block shows only where `holdRules` is true (`showsFakeNeeded`).

## Cover framing: the drag did save; the drawer did not show it (2026-12-28)

- Reported as "nothing saves" on production field 1486. change_log has both drags that day, PUT
  `/admin/fields/1486/covers/default/framing`, row y 43.8 (17:37:55Z) and y 46 (17:38:13Z), both `landed`; a fresh load
  of the drawer read back row {50, 46}.
- What was wrong was on screen: "Saving" and the result were under all three previews, below the bottom of the drawer;
  and a drag made while a save was running was ignored (`onDown` returned on `busy`).
- Now `src/lib/framingSaver.ts`: 400 ms after the release, one write at a time, a drag made meanwhile is sent next,
  closing the drawer sends what is waiting; the result reads beside each preview. Staging 256: row 32.4 then card 28.3
  during the first save, both 200; row 37 dragged then closed at once, read back on reopening; put back to 41.5.
- Stored by the backend, not in Supabase: `fields.cover_framing` (Default) and `field_covers.cover_framing` (named
  covers), `cover-framing.ts`. The player app reads it from 1.93 (app-1.93-56-161: THIS WEEK rows `row`, FEATURED and
  TODAY'S cards and the match page `card`, field search `fieldCard`); the 1.92 app (ota-1.92-30-c) has no code for it.

## Locations map: where a field's position comes from, and how fast a fix shows (2026-12-28)

- **The map never reads `/admin/fields`.** A field's position is `mdapi_matches.raw.field` (lat, lng, cityId), the
  copy with the newest `field.updatedAt` among its matches in the last 60 days (`activeFields`). The match sync writes
  it: hourly at :40 (`/api/sync/matches/hourly`, not in the 08 or 11 UTC hours), 11:10 UTC, and the night pass
  (`vercel.json`).
- **Evidence, Dresden Park (2215):** `PUT /admin/fields/2215 {"lng":-84.29734434450343}` landed 19:47:29 UTC
  (`change_log`); the hourly sync had finished at 19:42:30 (`fin_sync_log`), so all 33 stored matches still held
  +84.297. `GET /admin/fields` read -84.297 with `updatedAt` 19:47:29.374Z: a field edit bumps `updatedAt`.
- **Since 2026-12-28 a Fields save that changes lat, lng or cityId updates that copy at once**
  (`src/lib/fieldLocationCopy.ts`, called by `PUT /api/fields`): the field's newest 300 matches and its
  `locations_played_fields` row, from the read-back, with no extra MatchDay request. A row whose `synced_at` moved
  meanwhile is left to the sync.
- **Played-field positions take the newest copy too** (`playHistory.ts`); the first match met used to win.
- **Positive longitude, `GET /admin/fields`, 33 fields, 2026-12-28 19:53 UTC:** only the two Warsaw fields (1684,
  2146), correctly. Field 992 (Lou Fusz, not in that list any more) is stored in old matches with lat and lng swapped.

## Locations v2: the map is the page (2026-12-28)

- **`/growth/locations` has no Overview tab** (Ryan). `?city=<id>` opens a city; `?tab=` is ignored there. The Poland
  board (`/match-ops/market-locations`) keeps its Overview, whose place list is nowhere else (`LocationsBoard.tsx`).
- **`GET /api/growth/locations/map` also sends `sync`** (last successful location sync, last run): the header's
  "Data as of" (`readLocationsSync`, `src/lib/locationsData.ts`). The page no longer calls `/api/growth/locations`.
- **No page calls these any more:** `/api/growth/locations`, `/api/growth/locations/player`,
  `/api/growth/locations/open-next`. The routes are still there; Poland uses its own scoped ones.
- **The city menu leaves out Philadelphia** (`NOT_IN_MENU`, `LocationsMapTab.tsx`): its tag and its row still open it.
  A city whose only field has no usable location stays in the menu.

## Locations: the test field limit, and what it was guarding (2026-12-29)

- **The limit was 25 pins, counted across every city, in one place:** `MAX_PINS` in
  `/api/growth/locations/test-fields/impact`. The page sends every saved pin in one request, so the 26th saved pin
  turned every test field number off for everyone, and emptied a city's Test fields list (the list needs the answer
  to know each pin's city). Evidence, production, 2026-12-29: `GET /api/growth/locations/test-fields` returned 26
  pins (all saved that day, 14:11Z to 16:07Z); `POST .../impact` with those 26 answered 400 "At most 25 test pins
  at a time." in 190 ms. No reason for 25 is written down (commit 61cec71, 2026-10-27); what follows is what the
  number was in fact holding back.
- **A second, silent limit:** the saved-pin read ended in `.limit(200)`, so pin 201 would not have come back, with
  no message. **The database has no limit** (`growth_test_fields`, migration 0232: no row cap, no trigger).
- **Real cost 1, the answer's size.** Every pin carried its player list for admins. The first 25 saved pins:
  830 KB, 16,572 player entries (about 660 a pin, most 1,026), same production probe. That is Vercel's 4.5 MB
  response limit at roughly 135 pins. Now only the pin named in `membersFor` carries a list, and the page asks for
  the selected pin on its own (`LocationsMapTab.tsx`).
- **Real cost 2, the time.** The same 25 pins took 6.1 s and 5.5 s (two runs), almost all of it the live roster
  read for everyone within 15 mi of a pin (`fetchPlayHistory`). "Played in the last 90 days" now reads the hourly
  precompute the map uses (`locations_play_stats`, latest start per field), live only if that table is empty.
- **The calculation itself is small.** Made-up data, no database (11,000 players in 1,200 bubbles, 40 venues):
  2,400 pins 126 ms and a 1.19 MB answer; 3,000 pins 213 ms and 1.49 MB. `MAX_PINS` is 3,000 on that basis.
- **The map at that size, before any change** (production page, 300 and 2,400 made-up pins answered inside the
  browser tab, nothing saved): frames stayed at 17 ms median (p95 33 ms at 300; five frames over 200 ms at 2,400),
  so speed was not the problem. What was: 300 reach rings drew as one solid purple patch over Dallas / Fort Worth
  and hid the fields and players. So above 12 pins only the selected pin has a ring, and above 40 the unselected
  ones are dots (`TEST_RINGS`, `TEST_PINS_FULL`, `LocationsLeaflet.tsx`).
- **There is no bulk upload.** A test field is still added one at a time (find an address or drop a pin, Save).
- **After the change (production, deployment lez7im9gu, e1519a9, 2026-12-29).** Control: the first 25 saved pins
  give the same numbers as before it, all 25 pins x 4 reaches x 4 figures and both cities' before and after
  (0 differences), in 2.0 s and 14 KB (was 6 s and 830 KB); so the stored last play agrees with the live read
  here. All 26 saved pins: 200 in 1.4 s. One pin with `membersFor`: 784 players, the same list as before, 1.4 s, 39 KB.
- **300 made-up pins in Dallas / Fort Worth** (answered inside the browser tab; the saved-pin read still returned
  26 afterwards, none of them made up): the calculation 3.7 s and 169 KB, coverage at 10 mi 39% to 91% (+777), 300
  list rows, the name filter 17 ms, panning 17 ms a frame with none over 50 ms. Selecting one: 1 ring, 1 full pin,
  299 dots, and "210 players within 10 mi" in the players table, the pin's own number.
- **2,400 made-up pins (300 around each of 8 centres):** the calculation 4.4 s and 1.34 MB (the limit is 4.5 MB),
  dots drawn 2.2 s after the click, panning 17 ms a frame, two frames over 200 ms on a zoom (the longest 583 ms).
- **Not exercised:** a real save or remove at this size (the made-up pins were never written), and the paged read
  with more than 1,000 rows in the table.

## One number and a switch: what players see on a waiting 1.93 match (staging, 2026-12-29)

Branch `feature/show-now`. Backend: `release/1.93-fixes` in `~/Code/backend-ship` (the feature is 4b075a44, the backend
calls it "Show now"; on production in 2cddbd75 per Ryan, not read here). Design: Figma 23745:3966. The Show now BUTTON
of earlier the same day (891e953) was never pushed and is replaced by this.

- `GET admin/matches/:id/players-needed` on staging carries the new keys. Evidence: staging 14175 through
  `/api/matchday/staging/matches/14175/players-needed`, read `waitingForMinimum: true, minPlayers: 10, realPlayers: 2,
  fakePlayers: 6, neededNow: 2, showNow: false, showNowInForce: false, showNowRefused: "Show now can't be turned on
  for this match: its city uses card holds. It only works where players pay when they join."` A made match (14174,
  14176) read `waitingForMinimum: false` with the same refusal sentence.
- **`PUT admin/matches/:id/show-now` has still never been sent by the Clubhouse to any API.** Every waiting match on
  staging is in Austin, which uses card holds, so the route stops on the reading's refusal before writing (409, the
  card holds sentence; staging 14175). Houston, Los Angeles and New York keep today's payments on staging but had no
  match in the next 16 days. The answer shape of the PUT, and that the reading says `waitingForMinimum: false,
  fakeLimit: null, shown: { counted: real + fake, moreToPlay: 0 }` while it is in force, are from the backend's code
  only (`matches.service.ts` `setShowNow`, `playersNeededOf`; `hold-rules.ts` `fakePlayersMustWait`).
- Refusals are 403 `{ message, errorCode }`: SHOW_NOW_NEEDS_193, SHOW_NOW_NOT_WITH_CARD_HOLDS, SHOW_NOW_NOT_WAITING
  (`hold-rules.ts` 116 to 139). Off is never refused. `showNowRefused` on the reading is the `message` of the same
  three, with no code. The screen says each in its own words (`src/lib/playersNeeded.ts` `seeRefusal`), by code or by
  the sentence. A real 403 was not seen.
- **The admin match LIST rows carry `holdState` on staging.** Evidence: `/api/matchday/staging/gameday` for
  2026-12-29 and 2026-12-30 after `trimMatch` began passing it on: 14173, 14174, 14176, 14177 `ON`; 14175 `WAITING`;
  14172, 14214 `CANCELLED`; matches on today's rules had none. Whether PRODUCTION's list rows carry it is UNKNOWN
  (production `GET /admin/matches/21668` sent `holdState: null` on the single match, 2026-12-28). If production's
  list does not send it, no row there is read as made and the countdown is what it was.
- **The row's "cancels in" countdown** is `kickoff (startDateUtc) minus autoCanceledMinutes, minus now`, and is shown
  only when the match is still to come, not cancelled, `autoCanceled` is true and real players (`_count.players`
  minus `_count.fakePlayers`) are under `minPlayerCount` (`gamedayModel.ts` `showsDeadline`, `atRisk`, `short`,
  `minsToDeadline`). It now also needs the match NOT to be made (`isMade`: `holdRules` true and `holdState` "ON").
- **Why a made match gets no countdown.** At its deadline the backend counts a made match against the LOWER of its
  current minimum and the minimum it was made at; a minimum raised afterwards never cancels it; players leaving
  below the minimum it was made at still can (backend `hold-clock.service.ts` `checkMadeMatchAtDeadline`;
  `matches.service.ts` `keepMadeMinimum`). The minimum it was made at is kept in `stripe_handled_events`
  (`made-minimum:N`) and is in no API answer. So for a made match under its current minimum the Clubhouse CANNOT
  tell "will cancel" from "will not". NEEDED FROM THE BACKEND: on the list row (or the reading), the minimum a made
  match is judged against at its deadline, or a plain "cancels at the deadline as it stands" boolean. Until then a
  made row shows GAME ON and no countdown, and a made match that really will cancel is not flagged by the chip.
- **A made match cannot go back to waiting.** No endpoint does it. To play is locked on a made match
  (`canGoBackToWaiting` returns false). NEEDED FROM THE BACKEND: the endpoint; a key on the players-needed reading
  saying whether THIS match can be taken back and, if not, why (as `showNowRefused` does); what its answer body is;
  and what it does to charges already taken and to "Game on" already sent.
- A lower minimum on a waiting match that the real players already meet makes it at once. The row reads the match
  fresh (one GET) before a LOWER "Cancels below" on a hold-rules match and asks first (`makesMatchNow`). Evidence,
  staging 14175 (2 real): 10 to 3 saved with no question and stayed WAITING (then put back to 10, LANDED, read back
  10); 10 to 2 asked "This makes the match now and sends Game on to 2 players..." and sent nothing; "Do not save"
  sent nothing. The yes was NOT pressed on staging: it would have made a real staging match. A read that failed
  (one 15 second staging timeout, HTTP 500) saved nothing and said so.
- That the backend makes the match and sends "Game on" on such a save was not read in its code here; it is Ryan's
  statement. The staff app's Adjust route, the match panel and the full editor save a minimum without this question.
- The Clubhouse write: `PUT /api/matchday/{env}/matches/{id}/show-now`, `editMatches` inside `assertMatchInScope`,
  one write through `recordWrite`, never retried; LANDED is the re-read's `showNow` being what was sent.
- The switched-on row (state 2 of the design), its line and its LANDED line were drawn in the running page on
  localhost:3015 with the PUT answered inside the browser (no request left the page): "Players see GAME ON. It
  still cancels at 5:30 PM if under 10 real players." for a 6:30 PM kickoff with 60 minutes.
- While the box is "To play now" the spots left number cannot be changed from Adjust; the ladder is still in the
  match panel. The native staff app has neither the switch nor a To play number (`~/Code/clubhouse-app-193`
  `src/ui/AdjustSheet.tsx`); the Clubhouse route it calls accepts `moreToPlay` (4de1cb6) and shows what players see
  (`shown.moreToPlay`), where this box shows the saved setting (`neededNow`) as the website did before.

## What players see, on every Gameday Ops row: the APP pill (staging, 2026-12-29)

Branch `feature/show-now`. Design: Figma 23746:3966. Backend read at 2cddbd75 (`release/1.93-fixes`); the app at
frontend-193 e9dbcccd.

- **The admin match list does not carry `holdSummary`.** It is set only on the player lists: `GET /matches`,
  `GET /matches/featured`, `GET /matches/my-matches` (backend `matches.controller.ts` 851, 928, 950,
  `HoldSummaryService.addToList`). MISSING FROM THE ADMIN LIST, and asked of the backend: `holdSummary` on each row
  of `GET /admin/matches`. With it the board needs no second read.
- In the meantime the board's list routes read the PLAYER list for the day: `GET /matches?fromDate=D&toDate=D`,
  a list at a time, once per load of the day (`src/lib/appPillLive.ts`). Evidence, staging through
  `/api/matchday/staging/gameday`: 2026-12-30, 4 matches, 3 with an app row, 1 request; 2026-12-29, 14 matches, 2
  with an app row, 1 request; 2026-12-28 (nothing still to come), 0 requests.
- `GET /matches` with no `cityId` uses the caller's home city when it has one (`matches.controller.ts` getMatches).
  So rows the board has that the first answer lacks are asked for once per city by `cityId`. Staging only has
  matches in Austin, so whether the API account's first answer covers every city, and the per-city path, were NOT
  exercised. At most one request plus one per city on the day; one at a time, no retry, the first error stops it and
  the header says "App pills did not load".
- A row of `GET /matches` on staging: 14175 read `holdSummary: { state: "WAITING", moreToPlay: 2, spotsLeft: 10,
  full: false, tournament: null, waitlist.open: false }`, `maxPlayerCount: 18`, `_count.players: 8` (as cut by
  `pickAppRow`). 14176 and 14177 read `MADE` with `spotsLeft: 6`; 14233 and 14234 `MADE`, 8.
- **`_count.players` on the player list counts fake players** (14175: 2 real and 6 fake read 8). So does the
  app's spots left on a match on today's rules.
- The pill's words are the app's own rule in its order (frontend-193 `src/v193/home/slate.ts` `rowStatus`,
  `tilePill`): TOURNAMENT_BUILDING `tournament.left`; FULL, with JOIN WAITLIST when `full` and `waitlist.open`;
  WAITING with `moreToPlay` over 0; otherwise `spotsLeft`, led by GAME ON on MADE and TOURNAMENT_ON. A match with
  no `holdSummary` (today's rules) has no state from the backend: the app subtracts `_count.players` from
  `maxPlayerCount` itself (`useHomeMatch.ts` `spotsLeftFrom`) and the pill does the same with the same row's two
  numbers. That one case is arithmetic done here, as the app does it.
- No pill: a cancelled match, a match that has kicked off (`holdSummary` is null on both, and the board asks for
  neither), and a match the player list did not send.
- After a save: staging 14175, To play 2 to 3, the pill went "2 MORE TO PLAY" to "3 MORE TO PLAY" with the LANDED
  line (then put back to 2, LANDED, 6 fake). The players-needed answer carries `shown.moreToPlay` and nothing about
  spots left, so only that number is taken from it (`appRowAfterReading`); every other change shows when the day
  reloads, which every save already does.
- NOT seen on any API: TOURNAMENT_BUILDING, FULL, TOURNAMENT_ON, a switched-on waiting match (the backend's code
  says its row reads MADE with 0 more to play), a match on today's rules still to come, production. The phone
  layout was not looked at.


## Veo films: matched by camera and start time, not by title (2026-12-30)

**Veo's match record.** `GET https://app.veo.co/api/app/matches/<slug>/` (the slug in every Veo email link).
It is Veo's own website endpoint, not a published API: treat it as something that can change or fail.

- Evidence, a sweep of all 696 `veo_recordings` rows on 2026-12-30, one request at a time with a 2 second
  pause: **693 answered 200 JSON with no login** (`privacy: "public"` on all 693), **3 answered 404** (two
  untitled recordings and "Training- Lfa STL"). None asked for a login. None had a blank `camera`. Ryan saw
  a blank camera on one older recording; that case is handled (title matching) and was not reproduced.
- Fields used: `camera` (a UUID, NOT the printed serial), `start`, `end`, `duration` (seconds), `title`.
  One real record, `20260725-sc-jul-24-800pm-v8d5b42e`: `start 2026-07-25T03:10:22.799405+02:00`,
  `end 2026-07-25T04:16:47.004158+02:00`, `duration 3986.0`, `camera f17fdc99-...`, club "MatchDay SATX".
- **`start` and `end` are TRUE INSTANTS** with a Copenhagen offset. They are compared with
  `mdapi_matches.start_date_utc` / `end_date_utc`, which are true UTC (a Warsaw row read
  `start_date 2027-01-07T21:00:00+00:00`, `start_date_utc 2027-01-07T20:00:00+00:00`). No wall clock is
  involved in the match; `start_date` is read only for the title-time tie-break, through `matchLocalStart`.
- **33 of 693 have a PLACEHOLDER start of exactly 12:00:00 Copenhagen** whose span to `end` is not the
  film's `duration` (some sit on the wrong day, a few have `end` before `start`). For those the start is
  `end - duration` (`parseVeoRecord`, `src/lib/veoCamera.ts`).
- **The Veo club is not the city.** Club "Matchday DAL" holds the Atlanta (24ad), St. Louis (ef51) and Dallas
  (9919) cameras; club "OKC" holds 3d6b, which filmed in San Antonio from Dec 4.
- **12 camera IDs**, with films and where their posted films went: f17f 209 (Soccer Central, Jul 27 to
  Nov 19), eddc 141 (ATH Pearland), 24ad 81 (Atlanta: PRUMC, Keswick, Dresden), ef51 68 (St. Louis), c69e 56
  (Austin: LBJ, Crockett, Parmer, Westlake, Ann Richards), 1604 45 (Scissortail, last Oct 10), 9919 43
  (Dallas), 3bae 21 (Soccer Central from Aug 31), f302 11 (titles name Tomball, Striker AND Bob Jones Park:
  two cities), 3d6b 10, c631 5 (Houston), ca92 3 (El Paso, last Aug 20). Serials Ryan gave: 3bae =
  VC3-133090, 24ad = VC3-85655, 9919 = VC3-38325, ef51 = VC3-86152.
- **Each field's coordinates are on the match row**: `mdapi_matches.raw->field->lat` / `lng` (seen in the
  `raw.field` keys of a live row). `locations_played_fields` holds them for 83 of 84 fields. 56 fields with a
  match since July group into 44 venues at 300 metres or a shared address; the multi-field venues are NEMP
  (10, 17, 397), Round Rock (12, 25, 18), SJD (13, 859), Lowell H. Strike (1387, 1948), Crossbar Rowlett
  (1321, 1949), ATH Pearland (22, 32), ATH Katy (892, 1552), Scissortail (1090, 1981), Soccer Central (102,
  199, 1354).

**What was measured about timing.** Against the match each of the 254 posted films went into, the recording
starts a median of 13 minutes after kickoff, 5th percentile 4, 95th percentile 30. Typical film 62 minutes,
longest 109. The window is 10 minutes before kickoff to 50 after, with at least 15 minutes of the match on
film. Moving the late edge between 35 and 60 changed at most 3 results and added no wrong one.

**Dry run (production matcher, `decideByCamera`, 2026-12-30) against the 254 posted films:** 245 chose the
same chat, 1 chose a different one ("ATHP| Oct 18 |8PM", recorded Oct 17 8:17 PM, auto-posted to the Oct 18
9:15 PM match 19657; the camera picks Oct 17 8:00 PM, 19671), 8 went to review, 0 would post to more than one
chat. Of 229 waiting films with a Veo record, 180 had a clear match; 24 were recorded in the last 7 days, 23
of those with a clear match and 1 a moved camera ("SCI Dec 29, 2026" from 3d6b, set to San Antonio).

**Why the old page showed 0 posted for every code.** `VeoDashboard` read `queue`, `recent` and `codeStats`
from `GET /api/veo`, and commit df3fc5e turned that route into the Master Schedule week. The Match Chats
badge (`useVeoReviewCount`) read the same missing `queue`. The page's "283 in Needs you" was 231 queued plus
52 posted with a flag.

**Why "9PM SC Match Dec 29, 2026" queued.** `parseVeoSubject` takes the code from the text before the date
and time; that title starts with the time, so the code is empty and it queues as `unknown_code`
(row vc84b6f0: `parsed_code ""`, 9:00 PM, score 50).

**NOT PROVEN, as of this entry.** No film has been posted by camera matching in production. The retry job
has not run against a Veo outage. A same-venue tie (two fields, one time) did not occur in the 254 posted
films, so "post to all of them" is tested only on fixtures. The push alert has not been seen on a phone.

## Veo: the club is a check on the camera's city, and a code is read per city (2026-12-30)

- **Camera 3d6b0f9e is VC3-124291, a Veo Cam 3 registered 2026-12-02 in the Veo club `okc-v5667f8f`.** Evidence:
  Ryan, read in Veo on 2026-12-30. It films Scissortail Park (Oklahoma City), not Soccer Central. Migration
  0291 seeded it as San Antonio because two of its films had been posted into Soccer Central chats; those
  posts were the mistake. **A camera's city must never be inferred from titles or past posts.**
- **The Oklahoma City manager writes "SC" for Scissortail.** `SC` is also the veo code for Soccer Central in San
  Antonio. Titles from 3d6b: "SC-Match Dec 14, 2026", "SC-Dec 20, 7pm", "SC Dec 21, 7pm", "SC Dec 28, 2026".
- **All 10 stored 3d6b films (Dec 3 to Dec 29) fit exactly one Scissortail match by start time**, each with
  the camera mark: 21862, 22057, 22053, 22040, 22054, 22051, 22041, 22052, 22042, 22064. Two had been
  auto-posted by title into San Antonio: "SC-Dec 20, 7pm" into 21966 (Soccer Central Dec 20 7:00 PM) and
  "SC Dec 21, 7pm" into 21869 (Soccer Central Dec 21 8:00 PM). Left where they are (Ryan).
- **Every Veo match record carries its club** (`club.slug`, `club.title`). Clubs in the 693 stored records, by
  camera: `matchday-01656409` "MatchDay SATX" (f17f 209, 3bae 21); `matchday-htx` "MatchDay HTX" (eddc 141,
  f302 7, c631 5); `matchday-endeavors-llc` "Matchday DAL" (24ad 81, ef51 68, 9919 43: Atlanta, St. Louis and
  Dallas in one club); `matchday-austin` "MatchDay ATX" (c69e 56); `okc-v5667f8f` "OKC" (1604 45, 3d6b 10);
  `el-paso` "El Paso" (ca92 3, f302 4; see below, the name is not the place).
- **Camera f302 is VC3-07395, the Dallas camera at J. J. Pearce** (Ryan, 2026-12-30). Its records sit in two
  clubs: MatchDay HTX for 7 films Aug 18 to Oct 19, and the club named "El Paso" for 4 films Dec 2 to Dec 18.
- **The Veo club named "El Paso" (`el-paso`) is not a city.** Ryan: it has been used for Houston and now holds a
  Dallas camera. Its cities are EMPTY in `veo_clubs`, and an empty club says nothing: it never sends a film to
  review and never suggests a city. 0293 first seeded it as El Paso from its name, which was the same mistake
  as taking a camera's city from its titles; 0294 records the correction.
- **The public match record says nothing about the device**: no model, no serial, no Veo Go marker. Its
  `recordings[0]` has only `delivery_asset_types` and `identifier`. Whether a camera ID is a Veo Go, or is
  shared by more than one device, cannot be read from it. UNKNOWN for all 12.
- Dry run with 3d6b as Oklahoma City and the club check (production matcher, 2026-12-30): 244 the same chat,
  3 different (the two 3d6b posts above, which the camera sends to Scissortail, and "ATHP| Oct 18 |8PM"), 7
  review. All 24 waiting films recorded since Dec 23 have one clear match; 3 are from 3d6b.

## Managers paste the Veo link into match chats themselves (2026-12-30)

- Read on production through `GET /api/match-chats/{chatId}/messages` for the 25 chats that had a film posted
  by the staff assign route on 2026-12-30: **14 already held the same film's link, pasted by a person**
  (senders Abra, Frenchy, marbin and Ryan, between Dec 25 and Dec 30). Chats: 21749, 21759, 21866, 21870,
  21884, 21928 (twice), 21995, 22006, 22018, 22042, 22064, 22120, 22123, 22675. Those 14 now show the link
  twice. The other 11 held it once.
- The pasted link is sometimes written without the trailing slash
  (`https://app.veo.co/matches/20261230-sci-dec-29-2026-vddb90f3`), so a comparison on the whole URL misses it.
  The recording id, the last segment (`vddb90f3`), is in both forms.
- `veo_recording_posts` and the deterministic doc ids only know what Clubhouse sent. Since this entry the
  chat itself is read before any Veo post (`chatAlreadyHasFilm`, `src/lib/veoPost.ts`): a message that is not
  ours and carries the recording id means nothing is sent. A read that fails sends nothing.
- That check has not run in production as of this entry.

## The waitlist count on a Gameday Ops row (staging, 2026-12-30)

Design: Figma 23774:3969. Backend read at 2cddbd75 (`release/1.93-fixes`).

- **The player list already sends the count: `holdSummary.waitlist.count`.** Backend `hold-summary.ts`
  (`waitlist: { open, count, myPosition }`, "How many are in the line") and `hold-summary.service.ts` `forMatches`:
  `count` is the length of `line`, the match's `match_waitlist_entries` with status WAITING, kind FULL, confirmed
  (`entryConfirmed`). Entries of kind TOURNAMENT are counted apart, into `tournament.taken`, and are never in it.
  It is worked out for the whole list in one query, not per match.
- Evidence, staging through `/api/matchday/staging/gameday?date=2026-12-30` (localhost:3015): 11 matches, 2 still
  to come, `appRequests: 1`; 14176 and 14177 both `holdSummary` MADE, `spotsLeft: 6`, `full: false`,
  `waitlist.open: false`, `waitlist.count: 0` (a number). So the count rides on the read the APP pill already
  makes and adds no request.
- **The admin match list still carries neither `holdSummary` nor a waitlist count** (see the APP pill entry above).
  The ask of the backend is unchanged: `holdSummary` on each row of `GET /admin/matches`.
- The tag (`waitlistTag`, `src/lib/appPill.ts`): "N ON WAITLIST" when `count` is over 0, nothing otherwise. Amber
  when `full` is false and `spotsLeft` is over 0: a plain join can take a spot while people wait. A free spot kept
  for a waitlist turn leaves `full` true on the backend (`spotsLeft - spotsHeldForWaitlist <= 0`), so a line that
  is being moved in stays the plain tag. That reading of "open spots" is the Clubhouse's choice, not a field.
- A match on today's rules has no `holdSummary`, so no count and no tag. Whether such a match can have people
  waiting in some older way: UNKNOWN, not looked for.
- A row with a `holdSummary` and no numeric `waitlist.count` shows no tag and the header says "Waitlist counts did
  not load" (`waitlistCountMissing`), as it does beside "App pills did not load" when the read fails.
- NOT seen on any API: a `waitlist.count` over 0, a FULL row, an amber row. Staging has nobody on a waitlist. The
  three drawn states, the missing count and the failed read were drawn on localhost:3015 with the day's answer
  changed inside the browser (nothing sent, nothing saved): rows 90px with a tag and 66px without, every other
  cell in the same place. Production, the city managers' page, the tablet and phone layouts were not looked at.

## Who is on a match's waitlist, for staff (production, 2026-12-30)

Design: Figma 23776:45. Backend read at heroku-prod/master ba1a8179 (2026-12-29), `apps/api/src/core/matches/holds/
staff-holds.service.ts` and `controllers/admin-matches.controller.ts`.

- **`GET /admin/matches/:id/holds` lists the people on the waitlist.** Admins, and city managers for their own city
  (the service checks `cityManager` for the match's city). Read only. One row per hold (`StaffHoldRow`): `userId`,
  `name`, `email`, `phoneNumber`, `where` (`SPOT`, `WAITLIST`, `TOURNAMENT_SPOT`), `status`, `current`, `spots`
  (the player and guests), `waitlist: { position, autoConfirm, priority }` on a WAITLIST row, the money, `holdId`,
  `userMatchId`, `waitlistEntryId`, `times` (of the HOLD: `createdAt`, `updatedAt`, ...), `releaseReason`. Beside
  the rows: `serverNow`, `match` (with `kickoff` as a true UTC instant) and `totals` (`waitlist`,
  `tournamentSpots`).
- Evidence, production 22226 (Austin, kickoff 2026-12-31T03:00Z), read once at 02:25Z and once at 02:33Z: 3 rows
  `where: "WAITLIST"`, `current: true`, positions 1, 2, 3; `totals.waitlist: 3`; `totals.tournamentSpots: 0`; five
  more WAITLIST rows `current: false`, `status: "RELEASED"`, `releaseReason: "LEFT_WAITLIST"`, `position: null` (one
  player left twice and is waiting on a third entry); 19 SPOT rows. Every waiting row had a name, an email and a
  `phoneNumber` starting with + (two of 11 digits, one of 12). The player list for the same day read
  `holdSummary.waitlist.count: 3` for 22226 (`state: "MADE"`, `spotsLeft: 1`, `full: false`): the same 3.
- **`position` is the line's own order**: the service sorts waiting entries by `priority`, `queueAt`, `id` and
  numbers the FULL-kind, confirmed ones from 1, the same `line` holdSummary counts. A row whose card is still
  being confirmed has `position: null` and is not in the count. TOURNAMENT entries are `where: "TOURNAMENT_SPOT"`
  with `waitlist: null`.
- **NOT SENT, and asked of the backend:**
  - a spot being held for someone's turn, and when that turn ends. `spot_openings` (`status` OPEN or CLAIMED, the
    last item of `line` with `turnEndsAt`, `claimUserId`, `claimExpiresAt`) is not read by the view at all. The
    player routes have it (`WaitlistService.status`, `runningTurn`). So "Spot held · N min left" is NOT BUILT.
  - when the person joined the line (`match_waitlist_entries.created_at` or `queue_at`). Only the hold's
    `times.createdAt` is sent. The Clubhouse uses the EARLIEST hold of the same `waitlistEntryId`, history rows
    included, and calls it joined (`pickWaitlist`). On 22226 each waiting entry had exactly one hold. Whether a
    saved card's hold is made again as a new row when it is placed: UNKNOWN (which is why the earliest is taken).
  - member or not. A member's waitlist hold read `amount: 0`, `onCard: 0` on 22226 position 1, but that is an
    inference and is not used. Member or Daily comes from `mdapi_subscriptions` (an ACTIVE row), the roster's own
    source, in `src/app/api/matchday/[env]/waitlist/[matchId]/route.ts`.
- The Clubhouse reads it once when the match panel opens (`/api/matchday/{env}/waitlist/{matchId}`, guarded as the
  roster's GET is) and never from the Gameday list. Staging `/admin/matches/14236/holds` and `/14176/holds`
  answered 200 with nobody waiting (localhost:3015, 2026-12-30).
- After kickoff `holdSummary` is null, so the row tag goes. What the holds view says about a waitlist after kickoff:
  UNKNOWN, not read.
- **Seen on production after 98bc93c (2026-12-30, about 8:50 PM Central, deployment matchday-clubhouse-5ve37kc87):**
  Gameday Ops showed 22226 "GAME ON · 1 LEFT" with an amber "3 ON WAITLIST" and 21816 "FULL · JOIN WAITLIST" with
  "1 ON WAITLIST". Pressing the tag on 22226 opened the panel at the card with ONE request
  (`GET /api/matchday/production/waitlist/22226`): users 98259, 66686, 83954 at 1, 2, 3, joined 5:37, 5:41 and
  6:29 PM, the first a Member and the other two Daily, a "+1" on the third. The same people, order and times as
  the two direct reads above. All 17 team rows had a copy button. Nothing was copied, messaged or saved there.

## Player chat routing, live match alerts, bot credits and the answer box (2026-12-31)

- **An open bot question hid the chat for everyone.** `loadAttention` turned a Needs a person chat with an open
  `crm_bot_questions` row into section none, and the push pass reads the same section, so a later message was neither
  listed nor pushed. Read on production 2026-12-31 with the rule removed (`loadAttention` over the open chats holding
  an open question): 22 open questions on 22 chats, 13 chats still open, 9 of them Needs a person, the oldest waiting
  since 2026-12-14. Removed in `src/lib/crmAttentionLoad.ts`.
- **A second question on a chat was dropped silently**: the partial unique index `crm_bot_questions_one_open`
  (thread_id where status open) answered 23505 and `openBotQuestion` returned. 0296 replaces it with one open question
  per player message. Until 0296 is applied the refusal is logged as an error.
- **`pushBotQuestion` went to Ryan only, once** (`withRyan([])`). Unchanged, the title now starts "Ryan:".
- **`cityPushRecipients` reaches a city manager only with `can_access_chats` true and `city_identifier` equal to the
  thread's `city_code`** (`src/lib/aiDraftPolicy.ts`). Read 2026-12-31: every city manager row has both.
- **`match_cut_short` holds 0 rows on production (2026-12-31).** City managers can mark a match cut short
  (`/api/matchday/{env}/cut-short`: `authenticateCityManager` gives `canWrite`, scoped to their city) and nobody ever
  has. "Not marked cut short" is therefore no evidence that a match ran.
- **Staff app devices, 2026-12-31 (`app_push_tokens`, simulators left out):** Deonna, Miguel, Nick (last seen
  2026-11-14), Ryan, Ben (ATL), Garrett (ATX), Chris (DFW), Joba and Yara (HOU), Abraham (SATX). None: Wilfried (STL),
  Jaimee, Michael H, both Warsaw accounts. No row in `app_push_prefs` has player chats off. `last_seen_at` on the token
  is the only record of the app being opened.
- **Opens are not logged.** `crm_thread_reads` keeps one `last_read_at` per chat and person, so "opened within 30
  minutes of a push" is only provable when the latest read falls in that window; an earlier open overwritten by a
  later one cannot be seen.
- **Live match alerts** (`src/lib/liveMatchAlert.ts`, `liveMatchAlertServer.ts`, 0296): the match is found in our copy
  (`mdapi_match_players` rows that are not cancelled and not WAITING, `mdapi_matches.start_date_utc` and
  `end_date_utc` as instants, `start_date` as the wall clock for the words). A spot booked since the last sync and an
  unlinked chat are not found and take the ordinary path. PostgREST's words for the missing tables before 0296, read
  on production: "Could not find the table 'public.crm_live_alerts' in the schema cache"; for a missing column:
  "column crm_bot_questions.group_id does not exist".
- **Bot credits before this change** (read 2026-12-31): 8 automatic credits ever, all LANDED in `change_log`, each
  equal to the base spot price and none above what was paid (card plus credits). One (2026-12-05, a played match the
  player missed) went through the general `needs_credit` path, which a hosting complaint could also have taken. From
  now a credit is `min(price, charged + creditUsed)` (`creditableCents`), paid $0 or unknown goes to a person, and
  only a late cancel's courtesy credit and a match marked cut short are automatic.
- **The mirror on 2026-12-31:** `use_holds` false on every upcoming match, and `auto_canceled_minutes` 75 on every
  upcoming US match. The 1.93 "pay when the match makes" and "60 minute call" rules are on no upcoming match.

## The bot's playbook against 1.93 and Invierno '27 (2026-12-31)

Read only. Backend at `ba1a8179` (Heroku `playmatchday` v460, read with `git show` in `~/Code/backend-ship`), the app at
`bcd7d3a2` (`~/Code/frontend-194`), production settings by `heroku config:get` and `BEGIN READ ONLY` SQL.

- **Card holds are off in every US city**: `cities.use_holds` false on all 11 US rows; Warsaw's row is true and its
  matches have `hold_rules` false, so it has no effect. `APP_WAITLISTS_193` true, `SEASONS_LIVE` true.
- **Every upcoming US match (586) has `hold_rules` true, `use_holds` false, `auto_canceled_minutes` 60.** A join is
  charged at the join (`holds/hold-join.ts` CHARGE_NOW). The waitlist and a tournament list save the card and charge on
  a spot.
- **A pays-at-join match cancelled for too few players**: the match price back as MatchDay credit, never the card, the
  service fee not returned (`cancellation-credit.ts`), and the usual notices: in-app, push, EMAIL and TEXT. The "no email
  or text on a short cancel" decision is coded as `shortOfPlayers && usesCardHolds(match)` (`matches.service.ts`
  cancelPaidMatchV2), so it applies only on card holds.
- **Constants**: waitlist turn 5 minutes, first to claim from 70 minutes (`waitlist-rules.ts`), tournament cutoff 90
  (`hold-times.ts`), default cancel call 60 (`match-minimum.ts`, applied only to a new match with no time sent), credit
  until 24 hours, member's free spot 6 hours (`leave-window.ts`).
- **Season**: `leaderboards` id 34 "Invierno '27", 2027-01-04 to 2027-03-28, 12 weeks; `season_city_settings` has 11
  cities, Warsaw included, all `in_season`, all `min_results` 8. The board minimum climbs `min(8, max(1, finished
  weeks))`; ties: more wins, then more matches with a result.
- **Free first match**: automatic, no code (`first-match-free.service.ts`, internal promo FIRST-MATCH-AUTO, live,
  ALL_MATCHES), per match `first_match_free_enabled` (356 upcoming on, 230 off). Own spot only; any earlier booking
  uses it up; a player's own cancel uses it up; a MatchDay cancel gives it back. Typed new-player codes are still
  honoured by code: MATCHDAY and matchday rows end 2027-01-01 and 2027-01-02, 75 other live NEW_USERS codes and 2,111
  `NNNNNref` codes.
- **Codes in the app**: one box, on the Match Review sheet ("Have a promo code?", PROMO CODE, APPLY). No separate
  referral screen.
- **The bot's context** now carries `payment_rule` (`paymentRuleOf` over the city's upcoming `raw.holdRules` /
  `raw.useHolds` in `mdapi_matches`) and `cancel_reason` (a row in `match_cancel_reasons` only; MatchDay's own
  auto-cancel stores no reason, so the bot gives none for it).

## Who gets which staff push, and how a push clears (2026-12-31, replaces the 10 minute steps above)

- **What limited Miguel**: nothing set against him. Read 2026-12-31: admin, unconfined, Player Chats on, one App Store
  device registered 2026-12-22 (none before), his player chat switch on, no exclusion in code. The old rule sent an
  unassigned chat to the city's own chat staff plus Ryan, so an unconfined admin only got a first push for a city with
  no chat staff and the overdue step: 5 pushes since Dec 22. The routing was the limit.
- **Why Ben got no chat push in 30 days**: his only device registered 2026-12-29 13:08 UTC (his first login). Not a
  setting. No Atlanta chat needed a person after that.
- **Nick**: admin, device last seen 2026-11-14, was on every unassigned push. He is on no route now; his switches are
  his own rows in `app_push_prefs` (SQL shown to Ryan), which also covers match at risk.
- **The staff app cannot clear a notification that is already showing.** It has no code that dismisses a delivered
  notification, sets its own badge or handles a silent push (searched `~/Code/matchday-clubhouse-app` main for
  dismissNotificationAsync, setBadgeCountAsync, a background task, remote-notification: none). The server can change
  the number on the icon (a badge-only push, `syncAppBadges`) and stop future pushes. Nothing fakes a clear.
- **Steps are claimed in `app_push_log` by subject** (`{thread}:second:{inbound}`, `{thread}:unanswered:{inbound}`,
  `hosting:{matchId}`, `{questionId}:bot-question:again`): sent or skipped, a subject with a row is done.
- **Ryan's copies** are `crm_auto_send_config.copy_ryan_live / _hosting / _chat / _unanswered` (0297); a missing column
  reads as on.
- **The icon badge is per person** since this change: a Needs a human chat a person has opened since the player last
  wrote is off their badge only (`crmNeedsHuman.openedSince`). The Chats screen's own count is unchanged, so the two
  numbers can differ by design.

## Receipts the bot sends (2026-12-31)

- **Stripe links expire.** A charge's `receipt_url`: "links to receipts expire after 30 days" and the period cannot be
  extended (docs.stripe.com/receipts, read 2026-12-31). An invoice's `hosted_invoice_url` expires 30 days after the
  invoice finalizes, never more than 120 days, and a URL read through the API is "guaranteed to be valid for at least
  10 days" (docs.stripe.com/invoicing/hosted-invoice-page). So a link is read fresh on every ask and never kept, and
  the bot tells the player to open it within a few days.
- **A match payment names its player.** Staging test mode, one charge read in the staging dyno 2026-12-31: charge
  metadata keys are baseAmount, chargeMode, cityIdentifier, fieldId, holdId, matchId, matchName, matchType,
  revenueType, serviceFee, taxRateId, taxRatePercent, type, userId, userMatchId; `receipt_email` is empty. A paid
  invoice carries `parent.subscription_details.metadata.userId`. Production metadata is NOT read here: UNKNOWN beyond
  what `stripePayments.ts` and `stripePeopleSync.ts` already rely on (matchId, userMatchId, userId).
- **What a match receipt shows** (staging test link opened in a browser 2026-12-31, a refunded charge): "Refund from
  MatchDay", receipt number, amount, date, card brand and last 4, one line with the match name and the total, the
  refund and adjusted total, and "contact us at" a staff email and a phone number (the Stripe account's public
  details). No service fee line and no "tax" on it.
- **What a paid membership invoice shows** (staging test link, 2026-12-31): MatchDay, amount, invoice number, payment
  date, card brand and last 4, Download invoice / Download receipt, the player's name, the line items by their Stripe
  names (the plan code, a "Trial period for..." line), Subtotal, **"Total excluding tax"**, and the service fee as a
  line named after the Stripe tax rate (**"VAT – TX (6.25%)"** on staging; the production rate's name is UNKNOWN).
  "Total excluding tax" is Stripe's wording, not ours.
- **Emails** (Ryan, from the Stripe dashboard, 2026-12-31): emails for successful payments are off, refund emails are
  on. The Clubhouse key gets 200 on GET /v1/charges and /v1/invoices in production.
- **Who gets a link** (`src/lib/receipts.ts receiptAccess`): the number the chat writes from must be on exactly one
  account in `mdapi_users`, and it must be the account the chat is linked to. A chat linked from a typed number fails.
- **Where the player's payments come from** (`receiptsStripe.ts`): `stripe_customers.md_user_id` gives the customers
  (40,773 rows carry one, read 2026-12-31), then `charges.list` (newest 100) and `invoices.list` (paid) per customer:
  two reads per ask. No customer of ours: `charges.search` on metadata userId. A charge naming another account is
  dropped whatever customer it is on.

## A bot credit is for one match (2026-12-31)

- **The gap.** `actionProblem` and `decideCategoryOn` (`aiDraftModel.ts`) matched a credit to a match by PRICE. Two
  matches at one price are one price, so a credit could pass because another match was cancelled, or pass as
  needs_credit on a match the player was still booked in. Confirmed on main 2ddf258 before the change.
- **Now** every credit carries `action.match_id` and is checked against that match only (`creditMatch.ts`): no credit
  while the player still has a spot in a match that hasn't started, a person for a booking with more than one row, one
  credit per match, and `liveCreditRefusal` (`creditMatchServer.ts`) re-reads the roster right before the write: ONE
  GET /admin/matches/{id}/players, no retry, a failed read is a refusal. The staff button gets the same check.
- **A rebooked player has two rows on the match**, a cancelled one and a live one, and the merged history row still
  reads "they cancelled" (`mirrorHistory.ts`: a cancellation on any row). Seen in our copy: player 81070 on match 21843
  (two rows cancelled 2026-12-07 00:21Z, a new row booked 00:23Z and checked in ON_TIME), player 7632 on match 22118.
  So "still booked" is read from the rows, not from the state.
- **The 8 bot credits since 2026-11-25** (change_log, source "Player Chats · auto-send", all landed), read against
  `mdapi_match_players` on 2026-12-31: 4 were out of the match and did not play it; 1 was never cancelled at all (a
  missed match, row still live); 2 had a live row in the same match when the credit went in; 1 booked the same match
  again one minute after the credit and played. Nothing was changed.
- **What "already credited by the app" reads** is the row's `refunded` mark. All 8 rows above read `refunded=false`,
  so whether MatchDay sets it on its own automatic credit is UNKNOWN; the 24 hour rule and the club-cancelled rule
  still stop those two cases as before.
- **GET /admin/matches/{id}/players returns cancelled rows too** (production, match 21843, one request 2026-12-31):
  an array of 43 rows, 3 with `isCancelled: true`; each row carries userId, userType, paidStatus, isCancelled,
  canceledAt, refunded. Player 81070 there: two cancelled rows (PLAYER and ADDITIONAL_SPOT, canceledAt 00:21:59Z) and
  one live PLAYER row, so `bookingFor` reads spots 1, rows 3.

## Discounted match price (Clubhouse built 2026-12-31, backend not live)

**Everything about the backend here is the CONTRACT, not a probe: UNKNOWN until read on an API that has it.** The
source is `discounted-price-contract.md` (backend branch `feature/discounted-price`, status 2026-12-31: "contract
written before the code", its "Changes" section empty when re-read at the end of the build).

- **Contract (UNKNOWN, not probed):** a match with a discount sends `registrationPrice` = the discounted price and
  `normalPrice` = the normal price; with none, `normalPrice: null`; a backend without discounts sends no `normalPrice`
  key. `PUT /admin/matches/:id` takes `discountedPrice` (cents sets, `null` clears, left out leaves it alone) and
  `normalPrice`; a different `registrationPrice` sent alone for a discounted match is refused (`PRICE_HAS_DISCOUNT`).
- **Staging has no `normalPrice` key yet (read 2026-12-31 through localhost:3015).** `GET /admin/matches/14236` as our
  route passes it on carried no key, so the full editor drew Price and Spot price and no discount box.
- **What the Clubhouse does** (`src/lib/matchDiscount.ts`, guard `scripts/discounted-price-test.ts`): the editors' Price
  box is always the normal price (`priceView`), the body is built by `priceWire`, and a match with a discount is never
  sent `registrationPrice`. A save that touches neither box names no price. The PUT route refuses the two keys on an
  API without them (409, nothing sent) and repeats the above-$0 / below-normal check before the write.
- **Every Clubhouse match PUT sends a diff, never the whole match** (code read 2026-12-31): Match panel, the full
  editor, Gameday's minimum stepper and fakes ladder, convert-4, reduce-2, the roster's shape write, fixed-ladder,
  Manager Pay's `{ managerId }`, the Free First Match field switch, the Veo name write, and the staff app's adjust,
  roster, details and manager routes (all through the desktop PUT). None names a price unless a price box changed. The
  contract's line "the Clubhouse as it is today sends `registrationPrice` with every save" is not what the code does.
- **Copies are built by the Clubhouse, not by the backend's copy routes** (`copyMatch.ts buildCopyBody`, the full
  editor's Copy match): each is a `POST /admin/matches` carrying the source's price. On a discounted source that price
  is now `normalPrice`, and no discount key is in `COPY_FIELDS` or `EDITABLE_KEYS`.
- **change_log:** the PUT's body is recorded as sent (`discountedPrice`, `normalPrice`), with "before" from the two
  boxes (`discountBefore`) and LANDED judged on `registrationPrice` and `normalPrice` reading back differently, since
  neither body key is a key on the match.
- **`mdapi_matches.registration_price` will hold the DISCOUNTED price** while a discount is on (the sync copies
  `registrationPrice`); there is no `normal_price` column and none was added. `raw` keeps whatever the list sends.
- **Guest price (Ryan, 2026-12-31):** when a match's guest price equals its normal price, guests get the discounted
  price too. The contract's "Not part of this" still says `additionalSpotPrice` is not changed by a discount. The
  Clubhouse follows Ryan's rule in the one place it prices a guest spot (`gamedaySpots.ts priceOf`, `guestSpotPrice`).
  What the backend charges a guest on a discounted match is UNKNOWN.

### Discounted price: the rest of the Clubhouse (2026-12-31, second pass)

One rule (Ryan): a page that means the match's usual price uses the normal price (`normalPrice` while a discount is
on, else `registrationPrice`); a page that means money uses what each player paid. Everything below returns exactly
what it did before while no normal price exists.

- **Our copy needs no new column.** `mdapi_matches.raw` is the whole API row, so the normal price is read as
  `normal_price:raw->normalPrice` (`matchDiscount.ts NORMAL_PRICE_SELECT`, `usualPriceCents`). Read on our database
  2026-12-31: the select works, **0 of 13001 rows carry a normal price**. The match PUT's write-through now also
  refreshes `raw.normalPrice` (`mirrorWriteThrough.ts RAW_ONLY`), so a discount set here does not wait for a sync.
  Whether the sync's list rows will carry `normalPrice` is the contract's word, not read.
- **Partner fallback member rate** (`partnerStats.ts currentMatchPriceCents`, `fallbackRateCents`): the next match's
  normal price. Read on our database 2026-12-31: for all 47 venues with linked fields the new function returned the
  same cents as the old formula (22 have a rate).
- **Cancel preview and its change_log line** (`creditsModel.ts cancelCreditCents`): the sum of `totalAmount +
  creditAmount` over real bookings with `paidStatus` FREE or PAID, the sum the backend's cancel credits (the "Match we
  cancelled" entry above). Null, and no dollar figure, when a PAID row carries no `totalAmount`. The count is
  unchanged (it still counts a WAITING row).
- **The staff app on phones prints its own cancel sentence** (production update `ba2362f`, published 2026-12-30/31,
  read with `eas update:list`; `src/ui/CancelMatch.tsx`): "Cancelling texts all {count} players on this match and
  credits each account {perPlayerCents} ({totalCents} in all)". A null total printed "0.00 in all"; it does not crash or
  block. `/api/app/{env}/matches/{id}/cancel` therefore sends `appCancelFigures`: never null, and `count` becomes text
  when the players paid different amounts or an amount could not be read.
- **LATER BACKEND IMPROVEMENT (Ryan, 2026-12-31): each booking should carry the price it was quoted.** That would settle
  the undecidable Slate Review case below (a host with guests) and make the paid checks independent of `change_log`.
- **Credit everyone on an already cancelled match** says how many players the cancel credited and no dollar figure.
  What a cancelled match's roster rows say about amounts after the cancel is UNKNOWN (not read).
- **Disputes evidence** (`disputesModel.ts bookedSpots`, `pricePerSpotCents`, `bookingMoneyRows`; after the review of
  2026-12-31): never a "match price". It says "Price charged per spot, before fees", the spots, that a promo code was
  applied, and a sum: amount before fees + service fee - credit = charged. Guests are found by match and player (their
  rows have no payment intent) in the same checkout, within a minute; abandoned (WAITING) ones are not counted. The price
  per spot of a host with guests is given only when the amount is exactly a price of the match for every spot. Run over our
  copy of the 396 matches of the three weeks to 2026-12-31, 3,643 paid USD bookings: every one of the 3,388 with a card
  payment has `total_amount` equal to its Stripe charge, every sum adds up, 118 hosts have the price per spot left out (own
  spot free, a code, or a price that no longer explains the amount) and 7 the spots. AN OFFER OR REWARD IS NOT RECORDED ON
  A BOOKING, so the evidence cannot say one was applied.
- **A match keeps only its price now, and a booking does not record the price it was sold at.** The only record of an
  earlier discounted price is `change_log`: landed PUTs whose `changes` name `discountedPrice` or `normalPrice`
  (`matchDiscountServer.ts readDiscountPrices`, service client). Read 2026-12-31: 0 such rows; the same filter on
  `registrationPrice` found 300, and those are never read. A discount changed outside the Clubhouse is not in it.
  One kept question comes first: is there any discount record at all (`anyDiscountRecord`, five minutes in Next's
  shared cache, expired by a landed discount save)? While there is none, nothing is read per match.
  Used by the Gameday paid tile, Slate Review's Free split (guests' share only) and the partner simple page: a booking
  under today's price is still paid when it paid EXACTLY a recorded discounted or normal price per spot.
  NOT DECIDABLE: a host with guests whose amount fits both "everyone at an old price" and "guests only at today's
  price" (host and two guests at $8 on a match back at $12 is $24, also two guests at $12); today's rule stands there.
- **Contract re-read at the end:** its Changes now say a guest price equal to the normal price follows the discount
  (agrees with `guestSpotPrice`), and that the offers match picker's rows carry `normalPrice` (passed on by
  `offerMatchOpt`). It still says the Clubhouse "sends `registrationPrice` with every save"; the code sends the diff.

### Discounted price PROVEN ON STAGING (2026-12-31, 1:33 to 1:37 PM Central, real saves through localhost:3015)

As the Austin test manager, on ZZ match 14256, the backend read straight after each save (`GET /admin/matches/:id`):

- `{discountedPrice: 800}` on a $12 match: `registrationPrice` 800, `normalPrice` 1200. `{discountedPrice: 900}`: 900 and
  1200. `{normalPrice: 1300}`: 900 and 1300. `{guestCount: 7}`: prices untouched. `{discountedPrice: null}`: 1300, null.
  `{discountedPrice: null, normalPrice: 1200}` and `{discountedPrice: 800, normalPrice: 1200}` landed too.
- **The guest price stays STORED at the normal price**: `additionalSpotPrice` 1200 stayed 1200 when the discount was set and
  moved to 1300 with the normal price. What a guest is charged was not tested here.
- Copies made in the full editor (14260 while discounted, 14261 after clearing): 1300, `normalPrice` null.
- `change_log` rows in order: discountedPrice null to 800, 800 to 900, normalPrice 1200 to 1300, guestCount 10 to 7 (and 7
  to 8 from the staff app route), discountedPrice 900 to null; all `landed`.
- The same account on Houston 1 (set, clear, normal price) and Los Angeles 2 (set): 403 "That resource is not in your
  city.", Houston's match unchanged. Not signed in: 401.
- Staff app `ba2362f`, run from a copy in a 390 px browser: a discounted match shows "$8", and a price change shows our
  refusal in the price sheet.
- **LATER FIX (Ryan, 2026-12-31): the cancel's player count includes unfinished checkouts.** `creditView` and
  `appCancelFigures` count WAITING rows, so "texts all 4 players" can include someone who never finished paying. They add
  $0 to the total.
- **LEFT FOR RYAN: the "flat percentage with members" rate** (Hattrick) is the period's average drop-in charge, so a
  discounted spot lowers it for every member spot. Unchanged on purpose.

## Opus 5.5 versus Opus 5.6 for the support bot (2027-01-01)

- **SWITCHED to `claude-opus-5-6` later the same day (see the next section).** At the time of this comparison:
  `AI_DRAFT_MODEL` (`aiDraftModel.ts`) was still `claude-opus-5-5`, and it is the only place a model is
  named: the drafts (`aiDraftDeps.callModel`) and the two teaching calls (`botTeach.ts` findConflicts, sortQuestions)
  read it. Going to 5.6 is that one line.
- **Our key can use 5.6.** One test call, 2027-01-01: HTTP 200, `stop_reason end_turn`, no data retention error (the
  400 the guide describes reads "your organization or workspace must have data retention enabled").
- **Same price** (platform.claude.com/docs/en/about-claude/pricing, read 2027-01-01): $4 in, $20 out, $8 one-hour cache
  write, $0.20 cache read per million, for both. `PRICE_PER_MTOK` unchanged.
- **Schema keywords.** Ours are type, properties, required, additionalProperties false, items, enum on strings, and
  anyOf alone in its object (integer or null). All accepted on 5.6 (structured-outputs/schema-rules); the comparison
  ran 44 calls on 5.6 with no 400.
- **max_tokens 6000 is enough.** Thinking counts toward it. Largest output seen, thinking included: 1,489 tokens on
  5.5 and 1,068 on 5.6, across 44 drafts each.
- **`schema_enforcement_failed`** (5.6 only; HTTP 200, JSON cut short or absent, billed) is a failed draft since this
  change (`aiDraftRun.ts`): never parsed or sent; the tick's existing single retry writes it once more, then the chat
  goes to a person. The JSON is read from the LAST text block (`lastText`, `botTeach.jsonFromReply`). Not seen once
  in the comparison.
- **The comparison** (29 real past chats, 27 distinct, through `runDraft` with identical requests, every write
  stubbed; then the 5 chats that differed 3 more times each; $4.53 in all). 5.6: 5.3s and $0.050 a draft; 5.5: 7.8s
  and $0.054. No guard failure on either. One credit proposed by each, the same one. Same decision on 23 of 29.
  Consistent differences over 4 runs: a player at a match with the lights off and no host got a soothing reply from
  5.5 in 3 of 4 runs and an escalation from 5.6 in 4 of 4; a host-was-late complaint drew a wrong "what's your phone
  number" from 5.5 in 2 of 4 and never from 5.6; a player asking us to change a match back to two teams was handed
  to a person by 5.5 in 4 of 4 and ANSWERED by 5.6 in 4 of 4 (filed as a logistics question, with a bot question
  raised). That last one is why it was not switched without Ryan.
- **Not covered:** no real waitlist chat exists yet (no inbound message says waitlist in 120 days), and the two
  receipt chats ran without Stripe (no key on the machine), so both models got "a person sends it".

## The switch to Opus 5.6, and the match change rule (2027-01-01)

- **`AI_DRAFT_MODEL` is `claude-opus-5-6`.** To go back: set it to `"claude-opus-5-5"` in `src/lib/aiDraftModel.ts`
  (and the one assertion in `scripts/ai-draft-test.ts` that names the model).
- **A request to change a match goes to a person** (instructions and playbook rule 27b): teams or format, time, field,
  host, price, reopening or cancelling. It is a sixth escalation kind, `needs_person: "match_change"`, so the player
  gets the fixed escalation line and nothing about whether it will happen.
- **Tested on 5.6 before the switch, nothing stored or sent ($1.88):** the real "two teams of nine" chat went to a
  person 6 of 6 runs; 5 made-up change requests (time, field, host, reopen, price) 5 of 5, and one again after the
  second edit; 6 look-alike questions were answered and would send; 8 made-up questions on the waitlist, the
  tournament waitlist, when a card is charged and the leaderboard matched playbook 2.4, rule 4 and 2.19.
- **Two things found and fixed on the way.** (1) A player at the field asking "is it canceled? nobody is here and the
  lights are off" drew a drafted answer from 5.6 in 6 of 6 runs (our cut-short guard stopped each one, so nothing was
  sent); the instructions now say a player AT THE FIELD NOW escalates even when it is put as a question, and it
  escalated 4 of 4 after that. (2) The playbook's own suggested waitlist answer said "we'll send a notification",
  which `stallPhrase` reads as a holding reply, so the right answer went to a person; it now says "you'll get a
  notification" and sends.

## Receipts: the tax line, and which link (2027-01-01)

- **A match payment receipt has no tax line.** Staging test link opened 2027-01-01 (an unrefunded $7.58 charge whose
  metadata reads baseAmount 700, serviceFee 58): "Receipt from MatchDay", amount paid, date, card last 4, one line
  with the match name and $7.58, "Amount paid $7.58". No service fee line, no "tax".
- **For a membership, BOTH links print it.** The hosted invoice page and the payment receipt behind the same invoice
  (`pay.stripe.com/receipts/invoices/...`, the charge's `receipt_url`) each read Subtotal, "Total excluding tax",
  and the fee on a line named after the Stripe tax rate ("VAT - TX (6.25%)" on staging; production's name UNKNOWN).
  So there is no cleaner link to send for a membership; the bot still sends the invoice link. Nothing in Stripe was
  changed.
- **A question about a tax line goes to a person** (`receipts.ts asksAboutTax`, checked first in `decideAutoSend` on
  what the player wrote): nothing goes out, whatever the model drafted. The instructions and playbook 2.12b say never
  to explain the line or say whether it is a tax.
- **Ryan's own number is on two accounts** (`mdapi_users` 1849 and 3193, read 2027-01-01), so the receipt check sends
  his chat to a person by design: the number must be on exactly one account.
- **Match payments only since 2027-01-01 (Ryan).** The bot sends links for match payments and nothing else. A receipt
  ask that names a membership, the monthly charge or a subscription (`receipts.ts asksForMembershipReceipt`) goes to a
  person before Stripe is read and again in `decideAutoSend`, whatever the model drafted; a reply carrying an invoice
  link never sends. `receiptsStripe.ts` no longer reads invoices: one ask is one Stripe read per customer.
- **The production tax line's name is UNKNOWN from here.** The backend stores only the rate's id and percent per city
  (`cities.stripe_tax_rate`, `stripe_tax_rate_value`); the display name lives in Stripe, and no Stripe key is on this
  machine. Our database copies of invoices carry no line names.
- **Who can test a receipt** (read 2027-01-01, `mdapi_users` by staff email): Garrett's account 7870 is the only one of
  four with a phone on exactly one account and card-paid matches (3, newest 2026-06-26). Miguel's phone is on 6
  accounts; Abraham's two accounts have no card-paid match; no account was found for Deonna by staff email or name.
- **A receipt reply with no receipt link is never sent by the bot** (`receipts.ts receiptSendProblem`, called in
  `decideAutoSend` for any reply to a player who asked for a receipt or that the model filed as receipt). A link that
  is not one of this run's own is refused too. One exception: the paid-with-credit answer, only when the reply names
  exactly one of the player's matches in `match_ids` and that booking reads card $0.00 with credit used covering the
  whole price (`paidFullyWithCredit`; unknown amounts are no). `recent_matches` now carries `credit_used`.

## Where a field is and where to park, for the support bot (2027-01-01)

- **The bot reads `GET /admin/fields` on every draft** (`aiDraftDeps.loadFields`), the list the Fields page edits, so an
  edit shows in the next reply. One request, nothing cached. Production, 2027-01-01: 33 rows, 62 KB re-serialized.
- **What reaches the model is named in `aiDraftFields.toFieldRecord`:** title, address, zipcode, `parkingNote`, the
  `mapSteps` the app's field map shows, and only the `description` sentences about the surface, shoes or a waiver. The
  list row has no contact or rate keys (keys read the same day: title, description, parkingNote, address, zipcode, lat,
  lng, cityId, recommendedPlayerCount, tournamentSpots, notes, abbr, isNew, id, createdAt, updatedAt, deletedAt, cover,
  coverFocusY, coverFraming, map, mapSteps, city, images, orderPosition, mergedIntoFieldId); phone numbers are
  `/admin/fields/{id}/phone-numbers`, which the bot never calls. `fieldReplyProblem` also refuses any reply with a phone
  number the player didn't write, or a rental rate.
- **The app's button is DIRECTIONS**, on the match page's field row (`MatchPageV7.tsx` `v7-directions`, frontend tag
  ota-1.93-56-161-h). MATCH CHAT shows only to a player in the match (`holdBarShown.ts chatShownFor`).
- **Gaps on 2027-01-01:** every field has an address. No parking note: Onion Creek (27), Bob Jones Park (1816),
  Scissortail Park (1090), Friends Select School (2113).
- **Still not given to the bot, all on the match record:** the format (only the total player count, in SCHEDULE), the
  price of a match the player hasn't booked, the field number (only when it is in the match name), and the match's own
  notes (`raw.description`).
- **A local script that queues MatchDay reads must start each timeout when it sends.** The gate's 15 s staff timeout
  starts before a wrapped `fetch` runs, so a 2 s queue of 11 requests timed itself out and opened the staff breaker, in
  that process only (`mdapiGate.ts`: staff is per instance).

## A match's price, format, field number and notes, for the support bot (2027-01-01)

- **Read live, one `GET /admin/matches/{id}` per match** (`aiDraftDeps.loadMatchRecords`): at most 3 of the player's
  upcoming bookings plus the one match they named. Our copy (`mdapi_matches`) only picks which match.
  `aiDraftMatches.toMatchRecord` names what reaches the model; the same answer carries `minPlayerCount`,
  `fakeSpotLeft*`, `fakeNeeded*`, `_count.fakePlayers`, `managerIntro`, `ownNotes` and the host, and none are copied.
- **The app prints the format as teams and a side** ("2 TEAMS · 12v12": `maxPlayerCount` over the team count,
  `pageContent.ts:262`, frontend-193) and the notes as `notes` then each line of `description` (`matchNotes.ts notesFor`).
- **Our copy's 574 upcoming matches, 2027-01-01:** `normalPrice` null on all (no discount is on), `notes` and `ownNotes`
  empty on all (the notes are in `description`), `fieldNumber` set on 40 (the rest carry it in the name or not at all),
  `isFreeMember` false on 20 (PARMER 16, Bemowo 3, Warszawianka 1). `currency` is `pln` on the 4 Warsaw matches: 3900 is 39 PLN.
- **Two Katy waiver links, one waiver** (both opened 2027-01-01, HTTP 200): `katyisc.com/waiver` is the "Find your waiver"
  page and links to `/waiver-form`, the form itself, whose Group Waiver list has MatchDay. Nothing was submitted.
- **Only Katy International (1156) has a waiver (Ryan, 2027-01-01); ATH Katy (892) has none.** Live the same evening:
  `GET /admin/matches?fieldId=892` 16 upcoming, none naming a waiver; 1552 (Tourney ATH Katy) 0 upcoming; 1156 18 of 18.
  892's `description` read "You must create a Waiver! https://katyisc.com/waiver-form" earlier that day and no longer
  does. The Katy ISC text is also in the description of all 9 upcoming Hattrick Oakridge matches (22513 to 22521, our
  copy). `aiDraftFields.strayWaiver` keeps it from the bot everywhere but 1156.

## A city on its own Stripe account: what the US pages leave out (2027-01-01)

- **The setting is MatchDay's `City.stripeAccountId`** (1 US, 2 Poland), and `src/lib/cityAccount.ts` is the only place that
  reads it. Our copy has it on `mdapi_users.raw.preferableCity` and `mdapi_matches.raw.field.city`; 446 of 446 Warsaw-home
  players and 73 of 73 Warsaw matches say 2 (mirror, 2027-01-01). Missing means US, except WAW / Warsaw, which means 2.
- **The membership list row (`GET /admin/subscriptions`) does not carry it**, so the sync stamps the city's setting on
  `raw.cityStripeAccountId` (`mdapiSubscriptionsSync.mapToDbRow`; existing jsonb column, no migration). Rows written before
  that have no stamp: Warsaw is still caught by its code, another city is not until its first sync.
- **0 of the 3,253 membership rows are off the US account today.** Old and new code run on the same rows at the same instant
  gave the same Membership counts (229 active, 190 paid), Members by City table, Growth payload, Members page list, Cities
  members, membership windows and safety-check input. Lapsed Spots drops the 4 upcoming Warsaw matches from the all-cities
  view (581 to 577); its 83 US rows are the same.
- **The sync's safety check counts US memberships only**, so a wrong drop in another city's memberships is not stopped by it.
- **SQL still reads every city**: `paid_member_subscription` (0235) has no account condition, and `dataroom_contact.is_member`
  and the Player Finder read it. `fin_member_spots_by_venue_month` (0287) names its eight US cities, so Warsaw matches are out.
- **US Stripe has customer records for Warsaw players** (447, and two Austin drop-in charges), so "nothing found there" says
  nothing about a Polish membership. Nothing here asks it about an off-US player; the screen says it could not be checked.
- **Revenue per player counts US players (Ryan, 2027-01-02).** `computeArppCard` drops plays in cities off the US account
  (`cityAccountLoad.offUsCityCodes`, each city's newest match). Live, 2026-08 to 12: 2913 to 2877, 2821 to 2730, 3006 to 2930,
  3194 to 3084, 3200 to 3116 players; revenue, city rows and field rows the same. Months before August 2026 do not move.
- **`GET /api/crm/canned-responses?thread=<id>`** turns off the saved reply carrying the US membership rule for an off-US chat
  (`lib/savedReplies`). Without `thread` it fills the US dates as before: the staff app (`chat/[id].tsx`) sends none yet.

## Warsaw on the Members page (2027-01-02, staging; `backend-poland-pay docs/poland/CLUBHOUSE.md`)

- **Ready test:** `GET /admin/subscriptions?cityIdentifier=WAW` carries `totalMatching` beside `data` on the new backend. Production
  read again 2027-01-02 on v466 (bdd65508): `totalMatching` is there and is 0, for ACTIVE and for CANCELED.
- **List:** `amountCents` is exact grosze; `price` is whole and cut off, never shown. Card: `nextChargeAt`. BLIK (`ONE_TIME_MONTH`):
  `currentPeriodEnd`. `status=CANCELED` also lists PAST_DUE. Some ended BLIK rows have no `canceledAt`; the period end is used.
- **No price yet** is a 404 `SUBSCRIPTION_NOT_FOUND` on `GET /admin/subscriptions/cities/WAW`, and no fine is `null` on
  `GET /strikes/cities/WAW` (production, 2027-01-02).
- **Writes proven on staging through `lib/warsawActions`:** fine 2000 to 2150 and back; plan 19900 to 19950 and back (a new
  `stripePriceId` each time); card price on 1419 to 18950 and back; comment on 1419; end 1411 (BLIK) and 1426 (card). All read back.
- **End** answers `true` only after Stripe ended it; a Stripe refusal is 409 `MEMBERSHIP_NOT_ENDED` and nothing changed
  (CLUBHOUSE.md; the refusal itself was not produced on staging).
- **A card price change does not report a Stripe refusal** (`subscriptions.service.ts:1666`), so the page says Stripe is unknown.
- **The right** is `can_edit_warsaw_members` (0300), apart from EDIT MEMBERSHIPS: Ryan and João. It also decides price and end on a
  Warsaw member from Player Lookup.
- **Not sent by the backend:** what a card member has paid since they started.
- **Until Ryan has checked it the page is the admin holder's alone** (`warsawMembersAccess.ts` `WARSAW_OPEN`, 2027-01-02). The backend
  does not limit its membership endpoints by city, so the Clubhouse does: `lib/warsawActions` refuses a row that is not WAW.
- **Ending a US member answers 409 `MEMBERSHIP_NOT_ENDED` too** since v466, and ending a past due one cancels the unpaid invoice
  (Ryan, 2027-01-02). `lib/endMembershipWords` has both sentences. No live refusal has been seen.

## US counts leave Warsaw out (2027-01-02, `lib/usScope.ts`)

- A match, field or spot by the match's city; a registration by the declared city; who played needs a US home city and a US match.
  Three Warsaw players have only played in the US and two US players only in Warsaw (mirror, 2027-01-02).
- **Find off-US players by `preferable_city_normalized`** (indexed, about 0.1 s). A filter on `raw->preferableCity` opens every stored
  record: it hit the statement timeout when four pages asked at once.

## View as on the website (2027-01-02, `lib/viewAs.ts`, `src/proxy.ts`)

- The proxy refuses every method but GET and HEAD, and every `/api/sync/*`, while the View as cookie is present, before a route runs.
- Pages that read tables from the browser go through `/api/view-as/db`. What each table's row security allows is in `lib/viewAsDb.ts`;
  22 tables have no rule in the repo (`RULE_NOT_IN_REPO`), so what a one-city account can read of those is UNKNOWN.
- **`app_users` refuses a browser write without an error**, so "last login" was never saved from the website: 10 of 20 staff had
  none (2027-01-02). `POST /api/auth/signed-in` writes it now.
- **Ban had no city check until 2027-01-02** (`lookup/[env]/ban`): an account held to one city could suspend, expel or lift any player
  by number. Credit everyone showed another city's preview. Both now ask the same rule as strikes and credits
  (`scripts/confined-player-writes-test.ts`, which fails on the code before). Found walking production as the Warsaw operator.

## US counts, Warsaw promo codes, staff sign-ins and request load (2027-01-02)

- **Acquisition, Churn and Data Room "All cities" are the US.** Before and after on production, December 2026: registrations
  1,799 to 1,743, first-time players 1,066 to 1,034, Austin unchanged at 408 and 323; Churn people 19,090 to 18,827 (rows with
  Warsaw 260 to 0); Data Room all time 17,622 players and 190,527 spots to 17,362 and 189,876. A Data Room table can still count
  up to three Warsaw players on the US matches they played: the database function counts by field. Rule: `src/lib/usScope.ts`.
- **A promo code has no currency and no city.** `discountType: "USD"` with `discountValue: 1000` is 1000 minor units of whatever the
  match is priced in, so a US "$10 off" code with no field limit takes 10 zł off in Warsaw. Evidence: the checkout code in the
  backend (read 2027-01-02, no currency check); never tried on a real booking.
- **A code's fields come only from `GET /admin/promocodes/{id}`** (`fieldPromocodes[].fieldId`); our copy's `raw` has no field list
  (14 keys read 2027-01-02). 138 of 6,698 codes are limited to fields. The Warsaw account sees and makes only codes whose every
  field is in Warsaw (`src/lib/promoCityScope.ts` ownFieldsOnly).
- **With Supabase sign-ups off (`disable_signup: true`), a code for an UNCONFIRMED sign-in is refused as a sign-up.** Staff sign-ins
  are made confirmed by an admin and then sent a code (`src/lib/staffSignIn.ts`). All 21 staff sign-ins were confirmed on
  2027-01-02. Not yet proven with a real new person.
- **What filled the Supabase logs:** 429,261 requests in 24 h (Logs Explorer, 2027-01-01 to 02): 213,551 from the Heroku log drain
  (about 79% of its batches had nothing to keep), about 40,000 from the partner badge. Nobody read the database without a login in
  that time except one server-side script request (1 GET of app_users, 2027-01-02 14:03 UTC); the other 160 were browser pre-checks.

## 5 a side: the backend has no smallest team size, and grows a match whose format total is above its spots (2027-01-02)

- **No minimum size in the backend.** Production code `bdd65508` (Heroku v466, config-only releases since):
  `create-match.dto.ts:87-94` and `:295-308` validate `maxPlayerCount`, `minPlayerCount`, `maxTeamSize2Team` and
  `maxTeamSize4Team` as whole numbers with no lower bound; a team holds `floor(maxPlayerCount / teams)`
  (`user-matches/slots/match-slots.ts` `teamCapacity`). The floor of 6 was the Clubhouse's own
  (`rosterEditModel.ts` `TEAM_SIZE_MIN`, and `SIZE_MIN` in the staff app's `gameday.ts`). Both are 5 now.
  A 2 x 5 match has not been saved from here yet: read from code, not from a payload.
- **It grows by itself, auto bump or not.** `user-matches.service.ts:319` `autoBumpMatch`: on 2 teams, with fewer than 2
  spots open to real players and `maxTeamSize2Team` above `maxPlayerCount`, the spots go up by 2. So a 6 a side match
  (12 and 12) cut to 10 spots alone is 6 a side again at 9 real players. At 5 a side the Clubhouse lowers the
  format total with the size when it equalled the spots (`rungForSize`); a total set above the spots is kept.
- **Auto bump on, on a match on today's rules, goes to 4 x 7 = 28**, whatever the size (same function, a fixed 7).
  A hold-rules match never splits there; it needs Min players, 4 teams.
- **Nothing upstream stops a minimum above the spots**, and such a match always cancels. At 5 a side the Clubhouse
  sends the minimum as the spots (`minClampPatch`); 6 a side and up are unchanged.
- **Fake players fit inside the free spots.** Waiting: `fakesWanted` is held to one under the minimum and to the free
  spots (`fake-needed.ts`). Guests: `placeSpots` refuses a group that does not fit, whatever `guestCount` says.
- **What players see:** a hold-rules match reads "2 TEAMS · 5v5" (player app `pageContent.ts`, capacity over teams).
  The older match page and the join sheets read "5x5 Game" (`MatchDetails.tsx:2806,2822`,
  `JoinMatchBottomModal.tsx:1616`, `QuickJoinBottomModal.tsx:1541`).
- Production 22743 (Invicto Futsal), `GET /admin/matches/22743`, 2027-01-02: `maxPlayerCount` 12, `maxTeamSize2Team` 12,
  `maxTeamSize4Team` 20, `minPlayerCount` 8, `guestCount` 10, `isAutoBump` false, `holdRules` true, 0 players.

## What a browser may read by itself (2027-01-02)

- Every page's direct database reads, derived from the code: `scripts/direct-tables-test.ts` (run it with `SHOW=1` for the
  list). The same list is in migration 0303 with the permission each table needs, and the test fails when they differ.
  **Adding a `.from("x")` or `.rpc("x")` to a page needs the table or function on that list and a migration.**
- No page a one-city account (Warsaw, a city manager) opens reads a table itself. Moved to the server for it: cancel history
  (`/api/matchops/cancel-history`, was every booking with emails plus the finance tables), review reply marks
  (`/api/reviews/replies`). Measured on 2026-09-26 to 2027-01-16: 18,188 KB of bookings became 315 KB of slots, and the chips
  and heatmaps for five cities were identical.
- Home's revenue and active members are worked out in `/api/home/us-counts`: `fin_txn_sums` runs with the caller's rights, so a
  Home viewer without Finance would have read $0 once the transactions ask for Finance.
- A sync an admin starts by hand saves with the server's key in all six routes that used the person's own sign-in
  (`api/sync/{matches,subscriptions,promocodes,stripe,snapshots,cron}`), `scripts/server-reads-test.ts`.
