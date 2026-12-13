import { addDays, diffDays, timeToMinutes } from "./dates";
import type { DateKey, Task, TimeKey } from "./model";
import { notesToText, textToNotes } from "./notes";

/**
 * Google Calendar import: pure mapping between Google events and Beans tasks.
 * The plan is `docs/ideas/google-calendar.md`. An imported event becomes a
 * real task; these functions only translate fields, they never touch storage
 * or the network.
 */

/** Scopes asked for at connect time, never at sign-up. */
export const GOOGLE_CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
] as const;

/** Import window, in days relative to today in the person's time zone. */
export const GOOGLE_WINDOW_BEFORE_DAYS = 7;
export const GOOGLE_WINDOW_AFTER_DAYS = 60;

export function googleWindow(today: DateKey): { from: DateKey; to: DateKey } {
  return { from: addDays(today, -GOOGLE_WINDOW_BEFORE_DAYS), to: addDays(today, GOOGLE_WINDOW_AFTER_DAYS) };
}

/** The slice of a Google Calendar API event Beans reads. */
export interface GoogleEventInput {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  etag?: string;
  updated?: string;
  recurringEventId?: string;
  originalStartTime?: { date?: string; dateTime?: string };
  start?: { date?: string; dateTime?: string; timeZone?: string };
  end?: { date?: string; dateTime?: string; timeZone?: string };
  organizer?: { displayName?: string; email?: string; self?: boolean };
  attendees?: { self?: boolean; responseStatus?: string }[];
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
}

/** The task fields Google owns. Both sides may edit them; sync reconciles. */
export interface SyncedTaskFields {
  title: string;
  notes: string;
  date: DateKey | null;
  start: TimeKey | null;
  estimate: number | null;
  /** Only meaningful for multi-day all-day events: the last day. */
  dueDate: DateKey | null;
}

export interface MappedGoogleEvent {
  eventId: string;
  recurringEventId: string | null;
  originalStart: string | null;
  etag: string | null;
  /** Google's `updated` as epoch milliseconds, for conflict ordering. */
  googleUpdated: number | null;
  htmlLink: string | null;
  /** The event is cancelled in Google (deleted, or a deleted occurrence). */
  cancelled: boolean;
  /** The person declined the invitation. Declined events are skipped. */
  declined: boolean;
  allDay: boolean;
  /** Timed events: length in minutes, even when the estimate is empty. */
  durationMinutes: number | null;
  /** All-day events: length in days (Google's end date is exclusive). */
  durationDays: number | null;
  fields: SyncedTaskFields;
  location: string | null;
  meetUrl: string | null;
  organizer: string | null;
}

interface ZonedParts {
  date: DateKey;
  time: TimeKey;
}

/** The wall-clock date and time of an instant in an IANA time zone. */
export function zonedParts(instantMs: number, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instantMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  // Some zones report midnight as hour 24 with h23 in older engines.
  const hour = get("hour") === "24" ? "00" : get("hour");
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${hour}:${get("minute")}` };
}

/** The instant of a wall-clock date and time in an IANA time zone. */
export function zonedInstant(date: DateKey, time: TimeKey, timeZone: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const minutes = timeToMinutes(time);
  const guess = Date.UTC(y, m - 1, d, Math.floor(minutes / 60), minutes % 60);
  // The zone's offset at the guess, then once more at the corrected instant,
  // which settles daylight-saving edges.
  let instant = guess;
  for (let i = 0; i < 2; i++) {
    const seen = zonedParts(instant, timeZone);
    const [sy, sm, sd] = seen.date.split("-").map(Number) as [number, number, number];
    const seenAsUtc = Date.UTC(sy, sm - 1, sd, Math.floor(timeToMinutes(seen.time) / 60), timeToMinutes(seen.time) % 60);
    instant = guess - (seenAsUtc - instant);
  }
  return instant;
}

/** Start of a day in a zone, as the RFC 3339 string Google's API takes. */
export function zonedDayStartIso(date: DateKey, timeZone: string): string {
  return new Date(zonedInstant(date, "00:00", timeZone)).toISOString();
}

/** Google descriptions may carry HTML. Beans notes are editor HTML made from plain text. */
export function googleDescriptionToNotes(description: string | undefined): string {
  if (!description) return "";
  const text = description
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|li|h[1-6]|blockquote|pre|div)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return textToNotes(text);
}

function meetUrl(event: GoogleEventInput): string | null {
  if (event.hangoutLink) return event.hangoutLink;
  const video = event.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video" && e.uri);
  return video?.uri ?? null;
}

/**
 * One Google event as Beans task fields, in the person's time zone. Returns
 * `null` for an event with no usable start, which sync skips.
 */
export function mapGoogleEvent(event: GoogleEventInput, timeZone: string): MappedGoogleEvent | null {
  if (!event.id || !event.start) return null;
  const cancelled = event.status === "cancelled";
  const declined = (event.attendees ?? []).some((a) => a.self && a.responseStatus === "declined");
  const base = {
    eventId: event.id,
    recurringEventId: event.recurringEventId ?? null,
    originalStart: event.originalStartTime?.dateTime ?? event.originalStartTime?.date ?? null,
    etag: event.etag ?? null,
    googleUpdated: event.updated ? Date.parse(event.updated) || null : null,
    htmlLink: event.htmlLink ?? null,
    cancelled,
    declined,
    location: event.location?.trim() ? event.location.trim() : null,
    meetUrl: meetUrl(event),
    organizer:
      event.organizer && !event.organizer.self
        ? (event.organizer.displayName?.trim() || event.organizer.email?.trim() || null)
        : null,
  };
  const title = event.summary?.trim() ? event.summary.trim() : "(No title)";
  const notes = googleDescriptionToNotes(event.description);

  if (event.start.date) {
    // All-day. Google's end date is exclusive; a missing end means one day.
    const date = event.start.date;
    const endDate = event.end?.date && event.end.date > date ? event.end.date : addDays(date, 1);
    const durationDays = Math.max(1, diffDays(endDate, date));
    return {
      ...base,
      allDay: true,
      durationMinutes: null,
      durationDays,
      fields: {
        title,
        notes,
        date,
        start: null,
        estimate: null,
        dueDate: durationDays > 1 ? addDays(endDate, -1) : null,
      },
    };
  }

  if (!event.start.dateTime) return null;
  const startMs = Date.parse(event.start.dateTime);
  if (Number.isNaN(startMs)) return null;
  const endMs = event.end?.dateTime ? Date.parse(event.end.dateTime) : NaN;
  const durationMinutes = Number.isNaN(endMs) ? 60 : Math.max(0, Math.round((endMs - startMs) / 60_000));
  const { date, time } = zonedParts(startMs, timeZone);
  return {
    ...base,
    allDay: false,
    durationMinutes,
    durationDays: null,
    fields: {
      title,
      notes,
      date,
      start: time,
      // A zero-length event keeps an empty estimate; its length is on the link.
      estimate: durationMinutes > 0 ? durationMinutes : null,
      dueDate: null,
    },
  };
}

/** The Google-owned fields of a Beans task, for change detection. */
export function syncedFieldsOfTask(task: Pick<Task, "title" | "notes" | "date" | "start" | "estimate" | "dueDate">): SyncedTaskFields {
  return {
    title: task.title,
    notes: task.notes,
    date: task.date,
    start: task.start,
    estimate: task.estimate,
    dueDate: task.dueDate,
  };
}

/**
 * A stable fingerprint of the Google-owned fields. `dueDate` is left out: it
 * is Beans-only except for multi-day all-day events, so editing it alone
 * never counts as a change to write back.
 */
export function syncedHash(fields: SyncedTaskFields): string {
  const text = JSON.stringify([fields.title, fields.notes, fields.date, fields.start, fields.estimate]);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export interface GooglePatchMeta {
  allDay: boolean;
  durationMinutes: number | null;
  durationDays: number | null;
}

export type GooglePatchResult =
  | { kind: "none" }
  /** The task no longer has a day, so Google can't represent it. The link drops and the task stays native. */
  | { kind: "detach" }
  | { kind: "patch"; patch: Record<string, unknown>; allDay: boolean; durationMinutes: number | null; durationDays: number | null };

/**
 * The `events.patch` body that writes a Beans edit back to Google, or why
 * there is nothing to write. Only changed fields are sent, so an untouched
 * title or description is never rewritten. Times are sent in the person's
 * zone. A task given a start time becomes a timed event; a timed task whose
 * start was cleared becomes all-day.
 */
export function googlePatchForTask(
  fields: SyncedTaskFields,
  lastSynced: SyncedTaskFields,
  meta: GooglePatchMeta,
  timeZone: string,
): GooglePatchResult {
  if (syncedHash(fields) === syncedHash(lastSynced)) return { kind: "none" };
  if (!fields.date) return { kind: "detach" };
  const patch: Record<string, unknown> = {};
  if (fields.title !== lastSynced.title) patch.summary = fields.title;
  if (fields.notes !== lastSynced.notes) patch.description = notesToText(fields.notes);
  const whenChanged = fields.date !== lastSynced.date || fields.start !== lastSynced.start || fields.estimate !== lastSynced.estimate;
  let allDay = meta.allDay;
  let durationMinutes = meta.durationMinutes;
  let durationDays = meta.durationDays;
  if (whenChanged) {
    if (fields.start) {
      const minutes = fields.estimate && fields.estimate > 0 ? fields.estimate : (meta.durationMinutes ?? 60);
      const startMs = zonedInstant(fields.date, fields.start, timeZone);
      patch.start = { dateTime: new Date(startMs).toISOString(), timeZone };
      patch.end = { dateTime: new Date(startMs + minutes * 60_000).toISOString(), timeZone };
      allDay = false;
      durationMinutes = minutes;
      durationDays = null;
    } else {
      const days =
        fields.dueDate && fields.dueDate >= fields.date
          ? diffDays(fields.dueDate, fields.date) + 1
          : meta.allDay && meta.durationDays
            ? meta.durationDays
            : 1;
      patch.start = { date: fields.date };
      patch.end = { date: addDays(fields.date, days) };
      allDay = true;
      durationMinutes = null;
      durationDays = days;
    }
  }
  if (!Object.keys(patch).length) return { kind: "none" };
  return { kind: "patch", patch, allDay, durationMinutes, durationDays };
}

