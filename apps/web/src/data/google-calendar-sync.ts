import "server-only";
import { clerkClient } from "@clerk/nextjs/server";
import { ConvexHttpClient } from "convex/browser";
import type { FunctionReference } from "convex/server";
import { api } from "@convex/_generated/api";
import {
  addDays,
  googleWindow,
  mapGoogleEvent,
  todayIn,
  zonedDayStartIso,
  GOOGLE_CALENDAR_SCOPES,
  type MappedGoogleEvent,
} from "@beans/core";
import { getEvent, listCalendars, listEvents, patchEvent, GoogleCalendarError, type GoogleCalendarListItem } from "@/google-calendar/client";

/**
 * One Google Calendar sync for one person, run by
 * `POST /api/google-calendar/sync`. Clerk holds the Google token; this reads
 * Google, maps events to Beans fields, and lets Convex reconcile them with
 * tasks (`convex/googleCalendar.ts`). Write-backs and missing-event checks
 * happen here because they need the token. Plan: `docs/ideas/google-calendar.md`.
 */

export type SyncStatus = "ok" | "needs_connect" | "not_configured" | "disconnected" | "no_access" | "no_planner" | "rate_limited" | "google_error";

export interface SyncSummary {
  status: SyncStatus;
  message?: string;
  imported: number;
  updated: number;
  trashed: number;
  detached: number;
  writeBacks: number;
  errors: string[];
}

const empty = (status: SyncStatus, message?: string): SyncSummary => ({
  status,
  message,
  imported: 0,
  updated: 0,
  trashed: 0,
  detached: 0,
  writeBacks: 0,
  errors: [],
});

let convex: ConvexHttpClient | null = null;

async function callConvex<T>(fn: FunctionReference<"mutation", "public">, args: Record<string, unknown>): Promise<T> {
  const url = process.env.NEXT_PUBLIC_CONVEX_URL;
  if (!url) throw new Error("NEXT_PUBLIC_CONVEX_URL is not set");
  convex ??= new ConvexHttpClient(url);
  return (await convex.mutation(fn, args as never)) as T;
}

interface Counts {
  imported: number;
  updated: number;
  trashed: number;
  detached: number;
  skipped: number;
  conflicts: number;
}

interface WriteBack {
  calendarId: string;
  eventId: string;
  taskClientId: string;
  patch: Record<string, unknown>;
  snapshot: MappedGoogleEvent["fields"];
  allDay: boolean;
  durationMinutes: number | null;
  durationDays: number | null;
}

function addCounts(summary: SyncSummary, counts: Counts) {
  summary.imported += counts.imported;
  summary.updated += counts.updated;
  summary.trashed += counts.trashed;
  summary.detached += counts.detached;
}

/** The Convex error code and message, when the error carries them. */
function convexFailure(e: unknown): { code: string; message: string } | null {
  const data = (e as { data?: { code?: string; message?: string } })?.data;
  return data?.code ? { code: data.code, message: data.message ?? "Sync didn't run." } : null;
}

async function recordError(secret: string, userId: string, message: string, calendarId?: string) {
  try {
    await callConvex(api.googleCalendar.recordSyncError, { secret, userId, message, ...(calendarId ? { calendarId } : {}) });
  } catch {
    // Recording the error must never mask the error itself.
  }
}

export async function syncGoogleCalendar(userId: string): Promise<SyncSummary> {
  const secret = process.env.GOOGLE_SYNC_SECRET;
  if (!secret || secret.length < 32) {
    return empty("not_configured", "Google Calendar sync isn't set up on the server yet.");
  }

  let timeZone: string;
  try {
    const begun = await callConvex<{ timeZone: string }>(api.googleCalendar.begin, { secret, userId });
    timeZone = begun.timeZone;
  } catch (e) {
    const failure = convexFailure(e);
    if (failure && ["disconnected", "no_access", "no_planner", "not_configured"].includes(failure.code)) {
      return empty(failure.code as SyncStatus, failure.message);
    }
    throw e;
  }

  const summary = empty("ok");
  try {
    const client = await clerkClient();
    // Installed @clerk/backend types: the provider is "google" now; the old
    // "oauth_google" spelling is deprecated.
    const tokens = await client.users.getUserOauthAccessToken(userId, "google");
    const needed = GOOGLE_CALENDAR_SCOPES[0];
    const token =
      tokens.data.find((t) => !t.scopes || t.scopes.includes(needed))?.token ?? tokens.data[0]?.token;
    const granted = tokens.data.some((t) => !t.scopes || t.scopes.includes(needed));
    if (!token || !granted) {
      const message = "Connect Google Calendar in Settings, under Connected apps, to import your events.";
      await recordError(secret, userId, message);
      return { ...summary, status: "needs_connect", message };
    }

    const calendars = await listCalendars(token);
    const { enabled } = await callConvex<{ enabled: GoogleCalendarListItem[] }>(api.googleCalendar.upsertCalendars, {
      secret,
      userId,
      calendars,
    });

    const window = googleWindow(todayIn(timeZone));
    const timeMin = zonedDayStartIso(window.from, timeZone);
    const timeMax = zonedDayStartIso(addDays(window.to, 1), timeZone);
    const writeBacks: WriteBack[] = [];

    for (const calendar of enabled) {
      const raw = await listEvents(token, calendar.calendarId, timeMin, timeMax);
      const events = raw
        .map((event) => mapGoogleEvent(event, timeZone))
        .filter((event): event is MappedGoogleEvent => event !== null);
      const result = await callConvex<{ counts: Counts; writeBacks: WriteBack[]; missing: string[] }>(
        api.googleCalendar.syncCalendar,
        { secret, userId, calendar, events, windowFrom: window.from, windowTo: window.to },
      );
      addCounts(summary, result.counts);
      writeBacks.push(...result.writeBacks);

      // An event absent from the window may be deleted or may only have
      // moved out of it. Check each one before anything is trashed.
      const confirmedGone: string[] = [];
      for (const eventId of result.missing) {
        const rawEvent = await getEvent(token, calendar.calendarId, eventId);
        const mapped = rawEvent ? mapGoogleEvent(rawEvent, timeZone) : null;
        if (!mapped || mapped.cancelled || mapped.declined) {
          confirmedGone.push(eventId);
          continue;
        }
        const applied = await callConvex<{ counts: Counts; writeBacks: WriteBack[] }>(api.googleCalendar.applyEvent, {
          secret,
          userId,
          calendar,
          event: mapped,
        });
        addCounts(summary, applied.counts);
        writeBacks.push(...applied.writeBacks);
      }
      if (confirmedGone.length) {
        const confirmed = await callConvex<{ counts: Counts }>(api.googleCalendar.confirmMissing, {
          secret,
          userId,
          calendarId: calendar.calendarId,
          eventIds: confirmedGone,
        });
        addCounts(summary, confirmed.counts);
      }
    }

    if (writeBacks.length) {
      const results = [];
      let reconnect: GoogleCalendarError | null = null;
      for (const writeBack of writeBacks) {
        try {
          const patched = await patchEvent(token, writeBack.calendarId, writeBack.eventId, writeBack.patch);
          results.push({
            calendarId: writeBack.calendarId,
            eventId: writeBack.eventId,
            ok: true,
            etag: patched.etag ?? null,
            googleUpdated: patched.updated ? Date.parse(patched.updated) || null : null,
            error: null,
            snapshot: writeBack.snapshot,
            allDay: writeBack.allDay,
            durationMinutes: writeBack.durationMinutes,
            durationDays: writeBack.durationDays,
          });
          summary.writeBacks++;
        } catch (e) {
          const message = e instanceof GoogleCalendarError ? e.message : "A change couldn't be saved to Google Calendar. Beans will try again.";
          summary.errors.push(message);
          results.push({
            calendarId: writeBack.calendarId,
            eventId: writeBack.eventId,
            ok: false,
            etag: null,
            googleUpdated: null,
            error: message,
            snapshot: writeBack.snapshot,
            allDay: writeBack.allDay,
            durationMinutes: writeBack.durationMinutes,
            durationDays: writeBack.durationDays,
          });
          // Access was revoked mid-sync: stop patching, but still record the
          // results so far, then surface needs-connect below.
          if (e instanceof GoogleCalendarError && e.code === "needs_connect") {
            reconnect = e;
            break;
          }
        }
      }
      await callConvex(api.googleCalendar.recordWriteBacks, { secret, userId, results });
      if (reconnect) throw reconnect;
    }

    return summary;
  } catch (e) {
    if (e instanceof GoogleCalendarError) {
      await recordError(secret, userId, e.message);
      return {
        ...summary,
        status: e.code === "needs_connect" ? "needs_connect" : e.code === "rate_limited" ? "rate_limited" : "google_error",
        message: e.message,
      };
    }
    const failure = convexFailure(e);
    if (failure) return { ...summary, status: "google_error", message: failure.message };
    console.error("Google Calendar sync failed", e);
    const message = "Google Calendar sync didn't finish. Beans will try again.";
    await recordError(secret, userId, message);
    return { ...summary, status: "google_error", message };
  }
}
