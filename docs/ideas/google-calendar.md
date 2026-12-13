# Beans + Google Calendar

Status: built 2026-12-13 on branch `muse/google-calendar-plan` (PR #40), awaiting DQ's merge and the Google dashboard steps below. Not deployed, and not yet tested against a real Google account.

## The idea, in DQ's words

> My main goal is to be able to import tasks from Google Calendar and use them
> the same way we use tasks and things created directly inside of Beans. It
> would be nice if it also would sync back to Google Calendar but as a side
> effect rather than a focus.

So this is not a read-only overlay. A Google Calendar event becomes a real
Beans task: it can be ticked off, dragged between days, timeboxed, labelled,
given subtasks, timed, searched, and counted in analytics, exactly like a task
typed into Beans. Edits to an imported task also flow back to Google where
that is safe, but import is the product and write-back is the side effect.

Native Beans tasks are **not** pushed to Google in v1. Only tasks that came
from Google stay linked to Google.

## Decisions and defaults

DQ's decision (2026-12-13): import-first, usable as native tasks, write-back
as a side effect. The rest are proposed defaults, marked so DQ can change any
of them before the build:

1. **Which calendars:** the person's primary calendar by default. Settings
   lists their other calendars with toggles, so shared, holiday and birthday
   calendars stay out until asked for.
2. **Import window:** 7 days back to 60 days ahead, rolling. Older events are
   history, and events further out arrive as the window moves. Re-importing is
   idempotent, so the window can change later without duplicates.
3. **Recurring events:** each occurrence in the window imports as its own
   task (`singleEvents=true`). Editing one in Beans writes back to that one
   occurrence only, never the series. Beans' own repeat feature is not used
   for imported tasks, so nothing recurs twice.
4. **Completing is Beans-only.** Ticking an imported task done never deletes
   or changes the Google event. Meetings you attended and tasks you finished
   are Beans' record.
5. **Trashing in Beans is Beans-only.** The task goes to Trash and a tombstone
   link stops the next sync resurrecting it. Google is untouched. Restoring
   from Trash clears the tombstone.
6. **Deleting in Google:** the imported task goes to Beans Trash, unless the
   person has made it their own in Beans (done, subtasks, tracked time,
   label), in which case it stays as a normal task and the link is dropped.
   Trash is recoverable for 30 days either way.
7. **Declined events are skipped.** Tentative events import. Events the
   person declined after import follow rule 6.
8. **No rollover for imported tasks.** Daily rollover would drag yesterday's
   unfinished meeting onto today, and write-back would then move the Google
   event. Imported tasks stay on their day. This is the one place they behave
   differently from native tasks, and it is deliberate.
9. **Who gets it:** same gate as the rest of the planner (subscription,
   trial, no-card pass), checked the same way as `requireAccess`.

## How an event becomes a task

| Google event | Beans task |
|---|---|
| `summary` | `title` (`(No title)` when empty) |
| `description` | `notes`, as editor HTML via `textToNotes`. Location, Meet link and organizer are kept on the link row and shown in task details instead (see As built) |
| Timed start | `date` + `start` in the person's time zone |
| Duration | `estimate` in minutes, so the Timebox block is the event's length |
| All-day, one day | `date`, no `start`, no estimate |
| All-day, several days | `date` is the first day, `dueDate` the last day, range noted in `notes` |
| Timed, past midnight | `start` on the first day, estimate runs past midnight (the existing warning covers this) |
| `htmlLink` | kept on the link row, shown as "Open in Google Calendar" in task details |

Beans-only fields start empty and are never overwritten by sync: `done`,
`labelId`, `priority`, subtasks, `actual`, `listId`, `order`, `dueDate`
(except the multi-day case above).

## Field ownership and conflicts

Two writers, so each field has one owner:

- **Google-owned, synced both ways:** title, notes, date, start, estimate.
  A change on either side flows to the other.
- **Beans-only:** everything in the list above. Sync never touches them.

Each link row stores the last synced values (a hash plus Google's `etag` and
`updated`). On each sync:

- Google changed, Beans did not: apply Google's values to the task.
- Beans changed, Google did not: patch the Google event, then record the new
  synced state. A failed patch marks the link dirty and retries next sync;
  Google's older values never overwrite a dirty Beans edit.
- Both changed since the last sync: the newer edit wins, by timestamp, and
  the losing side is overwritten. No conflict UI in v1; the window where both
  sides change the same field between syncs is small, and Trash plus Google's
  own history cover mistakes.

Write-back uses `events.patch` on the occurrence, with `sendUpdates=none` in
v1, so editing a meeting in Beans does not email every attendee. Revisit if
people ask.

## Architecture

Fits the patterns already in the repo; no new services.

- **Connect:** Settings > Connected apps gains a Google Calendar row. If the
  person already has a Google external account in Clerk, `reauthorize` asks
  for the extra scopes. If they signed up with an email code, `createExternalAccount`
  connects Google first, with the same scopes. Scopes requested only at
  connect time, never at sign-up:
  - `https://www.googleapis.com/auth/calendar.events` (read and edit events;
    covers import and write-back)
  - `https://www.googleapis.com/auth/calendar.calendarlist.readonly` (list
    calendars for the picker)
  - Not the full `calendar` scope: Beans never shares or deletes calendars.
- **Tokens:** Clerk holds them. The web app's server route calls
  `getUserOauthAccessToken(userId, "google")` (the installed Clerk backend's current spelling; `"oauth_google"` is deprecated there) per sync. No Google
  tokens are stored in Convex, and no refresh-token handling is ours.
- **Sync route:** `POST /api/google-calendar/sync` in the web app. It checks
  the Clerk session, fetches the Google token, reads the chosen calendars'
  events in the window, patches any dirty write-backs, then calls Convex
  functions in `convex/googleCalendar.ts` with the user id and a server
  secret, the same shape as `convex/mcp.ts`. Open Beans windows update live
  because imported tasks land through the same tables and ops as everything
  else.
- **When sync runs:** when the planner opens, when the tab regains focus
  (throttled), every 10 minutes while open, on "Sync now" in Settings, and
  shortly after an imported task is edited. No background sync while Beans
  is closed in v1; opening Beans is what makes it current. A Convex cron
  would need the Clerk secret in Convex too, which widens where that secret
  lives for a side-effect feature. Revisit if stale-on-open feels bad.
- **Polling, not sync tokens:** each sync lists the window and diffs by event
  id and `etag`. Google's incremental `syncToken` cannot be combined with
  `timeMin`/`timeMax`, and the window is the point. The Calendar API quota is
  generous enough for window polls at this cadence. Deletions are detected by
  an event leaving the window's result set, then handled by rule 6.
- **Data:** two new Convex tables.
  - `googleCalendars`: one row per person per calendar: calendar id, name,
    color, primary flag, enabled flag, last synced at, last error.
  - `googleEventLinks`: one row per imported occurrence: user id, calendar
    id, event id, recurring event id and original start when present, task
    client id, `etag`, Google `updated`, last synced hash, dirty flag,
    tombstone flag, `htmlLink`.
  - Tasks gain an optional `googleEventId` marker (absent on old rows, so no
    migration). Core uses it for exactly two things: skip rollover, and show
    the Google origin in task details. Nothing else about the task changes.
- **Disconnect:** stops sync and drops the link and calendar rows. Imported
  tasks stay as normal tasks. Revoking Google's side is the person's choice
  in their Google account; Beans also offers "disconnect" wording that says
  what stays.

## Google and Clerk setup (DQ, dashboard steps)

The Google Cloud project already exists (`beans-513522`, from Google sign-in).
Still needed before anyone outside test users can connect:

1. Enable the Google Calendar API in that project.
2. Add the two calendar scopes to the OAuth consent screen's data access.
3. Add DQ as a test user so the build can be tested end to end immediately.
4. Privacy policy: add a Google Calendar section (what is read, what is
   written back, that tokens stay with Clerk, Limited Use wording). The
   policy already covers Google sign-in in `apps/web/src/marketing/legal.ts`.
5. Submit for Google OAuth verification. Calendar scopes are sensitive, so
   verification is required for the public, but there is no security
   assessment. This is the long pole: start it while the build happens.
   Until it passes, only test users can connect.

Clerk needs no dashboard change beyond what connect-time scopes require:
custom Google credentials are already in use in production, which is what
makes extra scopes and token retrieval possible.

## Build order

1. Core: `googleEventId` on the task model and validators, rollover skip,
   event-to-task mapping as pure functions in `packages/core` with unit
   tests (timed, all-day, multi-day, recurring occurrence, declined,
   time zones, past midnight).
2. Convex: the two tables, secret-checked functions to apply an import batch,
   record write-back results, and manage calendar choices and disconnect.
   Tests with convex-test, as `convex/mcp.test.ts` does.
3. Web server: the sync route, Google API client (list calendars, list
   events, patch event), diff and conflict logic, error states (revoked
   access, quota, Google down) that surface in Settings instead of failing
   silently.
4. Web UI: connect row and calendar picker in Settings > Connected apps,
   "Sync now" and last-synced state, Google origin and link in task details,
   sync triggers on open, focus and edit. Read `DESIGN.md` first, per
   `AGENTS.md`.
5. Privacy policy section, `TASKS.md` and `RESEARCH.md` updates (calendar
   accounts move out of Later), help copy where the MCP connect page sets
   the pattern.
6. End-to-end test with DQ as a Google test user: connect, import, edit in
   Beans, see Google change; edit in Google, reopen Beans, see the task
   change; complete, trash, delete on each side.

## Open questions

- Import window and calendar defaults above are guesses. A heavier calendar
  user may want 90 days ahead; the cost is more tasks in the planner.
- Should a past imported event auto-complete once it ends, so the day reads
  as done? Default no: Beans does not tick things off for you.
- Write-back of notes: description round-trips through Beans' rich-text
  notes, so heavy formatting in Google may flatten. Acceptable in v1, worth
  watching.

## As built (2026-12-13)

Built to the plan above, with these deviations, each deliberate:

- **Location, Meet link and organizer live on the link row**, shown in task
  details next to "Open in Google Calendar", instead of being appended to
  `notes`. Appending them would corrupt the description round-trip: the next
  write-back would send the appended lines into Google's description, and
  each re-import would append them again. Notes hold the Google description
  only.
- **A third table, `googleCalendarState`**, remembers Disconnect. Without it,
  planner auto-sync would reconnect on the next open just because Clerk
  still holds the Google scopes. Disconnect also does not remove the Google
  external account in Clerk, because for Google sign-in users that account
  is how they sign in. Revoking access stays the person's choice in their
  Google account, and Settings and the privacy policy say so.
- **Missing events are verified by id** (`events.get`) before the
  delete/decline rule runs. Absence from the window list alone is not proof
  of deletion: the event may have moved out of the window. A linked event
  with unsynced Beans edits is checked by id even outside the window, so
  write-back is not lost when it ages out.
- **Moving an imported task to a list or the Brain Dump** (clearing its
  date) unlinks it and makes it a normal task, because Google has no
  undated event to write back to. The Google event itself is untouched, so
  if it is still in the window the next sync imports it fresh. Task details
  say this where the origin shows.
- **All-day and timed convert on write-back.** Giving an all-day imported
  task a start time makes the Google event timed; clearing a timed task's
  start makes it all-day. Clearing the estimate on a timed task keeps the
  event's stored length (60 minutes if none) when the time itself changes.
- **The sync secret is its own**: `GOOGLE_SYNC_SECRET`, separate from
  `MCP_SERVER_SECRET`, set to the same value in Vercel and on the Convex
  deployment. Setup steps and the paste-ready scope justifications for
  Google verification are in `docs/DEPLOY.md`, section 6.
- **Sync triggers as planned**: planner open, tab focus (throttled to 2
  minutes), every 10 minutes while open, Sync now, and about 2.5 seconds
  after an imported task is edited in the planner. Edits made through the
  MCP tools do not trigger an immediate sync; they write back on the next
  open, focus, interval or manual sync.
- **Caps**: 5,000 events per calendar per sync, 100 missing-event checks
  per calendar per sync, 200 calendars. A calendar that disappears from
  Google's list is disabled and its tasks stay; its links are not
  deletion-reconciled.
- **Conflict timestamps** compare the task's `updatedAt` with Google's
  `updated`. A Beans-only edit (label, done) also bumps `updatedAt`, so a
  same-window conflict is slightly biased toward Beans. Dirty Beans edits
  are still never overwritten by older Google values, and a failed
  write-back stays dirty and retries next sync.

Verified by tests: core mapping and patch rules, Convex reconciliation
(import, idempotent re-import, conflicts, tombstone/restore, Google
deletion, disconnect), and the Google API client's request shapes and error
mapping against a fake fetch. Not verified: anything against a real Google
or Clerk account. That needs DQ's dashboard steps above (enable the
Calendar API, add the scopes, add himself as a test user, set
`GOOGLE_SYNC_SECRET` in Vercel and Convex), then connect and check import,
edit, write-back, delete and disconnect end to end.
