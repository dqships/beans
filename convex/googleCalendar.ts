import { ConvexError, v } from "convex/values";
import { mutation, query, type MutationCtx } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import {
  googlePatchForTask,
  syncedFieldsOfTask,
  syncedHash,
  type MappedGoogleEvent,
  type SyncedTaskFields,
} from "../packages/core/src/google-calendar";
import { newId } from "../packages/core/src/ids";
import { baseTask } from "../packages/core/src/tasks";
import { requireAccess } from "./billing";
import { findByClientId, getSettings, requireUser, toRecord, toSettings } from "./lib";

/**
 * Google Calendar import, Convex side. Plan: `docs/ideas/google-calendar.md`.
 *
 * The web app's sync route checks the person's Clerk session, gets their
 * Google token from Clerk, reads Google Calendar, maps events with the pure
 * functions in `packages/core/src/google-calendar.ts`, and calls these
 * functions with the person's Clerk user id and the server-only
 * GOOGLE_SYNC_SECRET, the same shape as `convex/mcp.ts`. Imported events
 * become ordinary rows in `tasks`, so open Beans windows update live and the
 * tasks behave like native ones. No Google tokens are stored here.
 *
 * Field ownership: title, notes, date, start and estimate are Google-owned
 * and sync both ways. Done, label, priority, subtasks, actual time, list and
 * order are Beans-only and sync never touches them.
 */

type Code = "not_configured" | "forbidden" | "no_planner" | "no_access" | "disconnected" | "invalid";

function fail(code: Code, message: string): never {
  throw new ConvexError({ code, message });
}

function sameSecret(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function checkSecret(secret: string) {
  const expected = process.env.GOOGLE_SYNC_SECRET;
  if (!expected || expected.length < 32) fail("not_configured", "Google Calendar sync isn't set up on the server yet.");
  if (!sameSecret(secret, expected)) fail("forbidden", "This request didn't come from the Beans web app.");
}

const nullableString = v.union(v.string(), v.null());
const nullableNumber = v.union(v.number(), v.null());

const calendarInput = v.object({
  calendarId: v.string(),
  name: v.string(),
  color: nullableString,
  primary: v.boolean(),
});

const syncedFields = v.object({
  title: v.string(),
  notes: v.string(),
  date: nullableString,
  start: nullableString,
  estimate: nullableNumber,
  dueDate: nullableString,
});

const mappedEvent = v.object({
  eventId: v.string(),
  recurringEventId: nullableString,
  originalStart: nullableString,
  etag: nullableString,
  googleUpdated: nullableNumber,
  htmlLink: nullableString,
  cancelled: v.boolean(),
  declined: v.boolean(),
  allDay: v.boolean(),
  durationMinutes: nullableNumber,
  durationDays: nullableNumber,
  fields: syncedFields,
  location: nullableString,
  meetUrl: nullableString,
  organizer: nullableString,
});

type CalendarInput = { calendarId: string; name: string; color: string | null; primary: boolean };
type Link = Doc<"googleEventLinks">;
type TaskDoc = Doc<"tasks">;

interface Counts {
  imported: number;
  updated: number;
  trashed: number;
  detached: number;
  skipped: number;
  conflicts: number;
}

const emptyCounts = (): Counts => ({ imported: 0, updated: 0, trashed: 0, detached: 0, skipped: 0, conflicts: 0 });

export interface WriteBack {
  calendarId: string;
  eventId: string;
  taskClientId: string;
  patch: Record<string, unknown>;
  snapshot: SyncedTaskFields;
  allDay: boolean;
  durationMinutes: number | null;
  durationDays: number | null;
}

async function stateRow(ctx: MutationCtx, userId: string) {
  return await ctx.db.query("googleCalendarState").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
}

async function calendarRow(ctx: MutationCtx, userId: string, calendarId: string) {
  return await ctx.db
    .query("googleCalendars")
    .withIndex("by_user_calendar", (q) => q.eq("userId", userId).eq("calendarId", calendarId))
    .unique();
}

async function linkRows(ctx: MutationCtx, userId: string, calendarId?: string): Promise<Link[]> {
  const rows = await ctx.db.query("googleEventLinks").withIndex("by_user", (q) => q.eq("userId", userId)).collect();
  return calendarId ? rows.filter((r) => r.calendarId === calendarId) : rows;
}

async function taskDoc(ctx: MutationCtx, userId: string, clientId: string): Promise<TaskDoc | null> {
  return (await findByClientId(ctx, "tasks", userId, clientId)) as TaskDoc | null;
}

/** Checks the secret, the planner, the access gate and the disconnect flag. Returns settings. */
async function beginSync(ctx: MutationCtx, secret: string, userId: string) {
  checkSecret(secret);
  const settingsDoc = await getSettings(ctx, userId);
  if (!settingsDoc) fail("no_planner", "This Beans account has no planner yet. Open Beans once to set it up, then try again.");
  try {
    await requireAccess(ctx, userId);
  } catch {
    fail("no_access", "Your Beans trial or subscription has ended, so Google Calendar sync is paused. Your tasks are kept.");
  }
  const state = await stateRow(ctx, userId);
  if (state?.disconnectedAt) fail("disconnected", "Google Calendar was disconnected in Beans. Connect it again in Settings, under Connected apps.");
  return toSettings(settingsDoc);
}

function snapshotOf(link: Link): SyncedTaskFields {
  return {
    title: link.syncedTitle,
    notes: link.syncedNotes,
    date: link.syncedDate,
    start: link.syncedStart,
    estimate: link.syncedEstimate,
    dueDate: link.syncedDueDate,
  };
}

function snapshotFields(fields: SyncedTaskFields) {
  return {
    syncedHash: syncedHash(fields),
    syncedTitle: fields.title,
    syncedNotes: fields.notes,
    syncedDate: fields.date,
    syncedStart: fields.start,
    syncedEstimate: fields.estimate,
    syncedDueDate: fields.dueDate,
  };
}

function metaFields(mapped: MappedGoogleEvent) {
  return {
    recurringEventId: mapped.recurringEventId,
    originalStart: mapped.originalStart,
    etag: mapped.etag,
    googleUpdated: mapped.googleUpdated,
    htmlLink: mapped.htmlLink,
    location: mapped.location,
    meetUrl: mapped.meetUrl,
    organizer: mapped.organizer,
  };
}

/** Patches a link only when something actually changed, so quiet syncs write nothing. */
async function patchLink(ctx: MutationCtx, link: Link, fields: Partial<Link>, now: number): Promise<Link> {
  const changed = Object.entries(fields).some(([key, value]) => link[key as keyof Link] !== value);
  if (!changed) return link;
  await ctx.db.patch(link._id, { ...fields, updatedAt: now });
  return { ...link, ...fields, updatedAt: now };
}

/** Drops the link and makes the task native. The task itself is kept. */
async function detach(ctx: MutationCtx, task: TaskDoc | null, link: Link, now: number, counts: Counts) {
  if (task && task.googleEventId) await ctx.db.patch(task._id, { googleEventId: null, updatedAt: now });
  await ctx.db.delete(link._id);
  counts.detached++;
}

/**
 * The event is gone from Google (deleted, or the person declined it). The
 * task goes to Trash, unless the person made it their own in Beans or has an
 * unsynced Beans edit, in which case it stays as a native task.
 */
async function eventGone(
  ctx: MutationCtx,
  task: TaskDoc | null,
  link: Link,
  hasSubtasks: boolean,
  now: number,
  counts: Counts,
) {
  if (!task) {
    // Purged from Trash in Beans. Nothing to keep or resurrect.
    await ctx.db.delete(link._id);
    counts.skipped++;
    return;
  }
  if (task.deletedAt !== null) {
    // Already in Trash. Restoring it later makes a native task for today.
    await detach(ctx, task, link, now, counts);
    return;
  }
  const beansChanged = syncedHash(syncedFieldsOfTask(toRecord(task))) !== link.syncedHash;
  const madeOwn = task.done || task.labelId !== null || task.actual > 0 || hasSubtasks;
  if (beansChanged || madeOwn) {
    await detach(ctx, task, link, now, counts);
    return;
  }
  await ctx.db.patch(task._id, { deletedAt: now, googleEventId: null, updatedAt: now });
  await ctx.db.delete(link._id);
  counts.trashed++;
}

interface SyncCache {
  linksByEvent: Map<string, Link>;
  subtaskTaskIds: Set<string>;
  dayOrders: Map<string, number>;
}

async function makeCache(ctx: MutationCtx, userId: string, calendarId: string): Promise<SyncCache> {
  const links = await linkRows(ctx, userId, calendarId);
  const subtasks = await ctx.db.query("subtasks").withIndex("by_user_task", (q) => q.eq("userId", userId)).collect();
  return {
    linksByEvent: new Map(links.map((l) => [l.eventId, l])),
    subtaskTaskIds: new Set(subtasks.filter((s) => s.deletedAt === null).map((s) => s.taskId)),
    dayOrders: new Map(),
  };
}

async function nextOrder(ctx: MutationCtx, userId: string, date: string, cache: SyncCache): Promise<number> {
  let next = cache.dayOrders.get(date);
  if (next === undefined) {
    const day = await ctx.db
      .query("tasks")
      .withIndex("by_user_date", (q) => q.eq("userId", userId).eq("date", date))
      .collect();
    next = day.reduce((max, t) => Math.max(max, t.order), 0) + 1;
  }
  cache.dayOrders.set(date, next + 1);
  return next;
}

/** Applies Google's fields to a task, leaving every Beans-only field alone. */
async function applyGoogleFields(ctx: MutationCtx, task: TaskDoc, link: Link, mapped: MappedGoogleEvent, now: number) {
  const rangeChanged = mapped.allDay !== link.allDay || mapped.fields.date !== link.syncedDate || mapped.durationDays !== link.durationDays;
  await ctx.db.patch(task._id, {
    title: mapped.fields.title,
    notes: mapped.fields.notes,
    date: mapped.fields.date,
    start: mapped.fields.start,
    estimate: mapped.fields.estimate,
    listId: null,
    googleEventId: mapped.eventId,
    ...(rangeChanged ? { dueDate: mapped.fields.dueDate } : {}),
    updatedAt: now,
  });
}

/**
 * Reconciles one mapped event with its link and task. Returns a write-back
 * for the route to patch into Google when the Beans side won.
 */
async function processEvent(
  ctx: MutationCtx,
  userId: string,
  calendarId: string,
  mapped: MappedGoogleEvent,
  timeZone: string,
  cache: SyncCache,
  counts: Counts,
  now: number,
): Promise<WriteBack | null> {
  const link = cache.linksByEvent.get(mapped.eventId);

  if (mapped.cancelled || mapped.declined) {
    if (!link) {
      counts.skipped++;
      return null;
    }
    const task = await taskDoc(ctx, userId, link.taskClientId);
    await eventGone(ctx, task, link, cache.subtaskTaskIds.has(link.taskClientId), now, counts);
    cache.linksByEvent.delete(mapped.eventId);
    return null;
  }

  if (!link) {
    const id = newId(now);
    const order = await nextOrder(ctx, userId, mapped.fields.date!, cache);
    const task = {
      ...baseTask(id, now),
      title: mapped.fields.title,
      notes: mapped.fields.notes,
      date: mapped.fields.date,
      start: mapped.fields.start,
      estimate: mapped.fields.estimate,
      dueDate: mapped.fields.dueDate,
      order,
      googleEventId: mapped.eventId,
    };
    const { id: _id, ...fields } = task;
    void _id;
    await ctx.db.insert("tasks", { ...fields, userId, clientId: id });
    await ctx.db.insert("googleEventLinks", {
      userId,
      calendarId,
      eventId: mapped.eventId,
      taskClientId: id,
      ...metaFields(mapped),
      ...snapshotFields(mapped.fields),
      allDay: mapped.allDay,
      durationMinutes: mapped.durationMinutes,
      durationDays: mapped.durationDays,
      dirty: false,
      tombstone: false,
      lastError: null,
      updatedAt: now,
    });
    counts.imported++;
    return null;
  }

  const task = await taskDoc(ctx, userId, link.taskClientId);
  if (!task) {
    // Purged for good in Beans. Keep the tombstone so sync never resurrects it.
    await patchLink(ctx, link, { tombstone: true, ...metaFields(mapped) }, now);
    counts.skipped++;
    return null;
  }
  if (task.deletedAt !== null) {
    // Trashed in Beans. Google is untouched and the task stays in Trash.
    await patchLink(ctx, link, { tombstone: true, ...metaFields(mapped) }, now);
    counts.skipped++;
    return null;
  }

  let current = link;
  if (current.tombstone) current = await patchLink(ctx, current, { tombstone: false }, now);

  const beansFields = syncedFieldsOfTask(toRecord(task));
  const beansChanged = syncedHash(beansFields) !== current.syncedHash;
  const googleChanged = syncedHash(mapped.fields) !== current.syncedHash;

  if (!beansChanged && !googleChanged) {
    await patchLink(ctx, current, { ...metaFields(mapped), dirty: false }, now);
    return null;
  }

  if (googleChanged && beansChanged) counts.conflicts++;
  const beansWins = beansChanged && (!googleChanged || task.updatedAt >= (mapped.googleUpdated ?? 0));

  if (!beansWins) {
    await applyGoogleFields(ctx, task, current, mapped, now);
    await patchLink(
      ctx,
      current,
      {
        ...metaFields(mapped),
        ...snapshotFields(mapped.fields),
        allDay: mapped.allDay,
        durationMinutes: mapped.durationMinutes,
        durationDays: mapped.durationDays,
        dirty: false,
        lastError: null,
      },
      now,
    );
    counts.updated++;
    return null;
  }

  // The Beans edit goes back to Google. Until the route records the patch,
  // the link stays dirty and Google's older values never overwrite the edit.
  const result = googlePatchForTask(beansFields, snapshotOf(current), current, timeZone);
  if (result.kind === "detach") {
    await detach(ctx, task, current, now, counts);
    cache.linksByEvent.delete(mapped.eventId);
    return null;
  }
  if (result.kind === "none") {
    await patchLink(ctx, current, { ...metaFields(mapped), dirty: false }, now);
    return null;
  }
  await patchLink(ctx, current, { dirty: true }, now);
  return {
    calendarId,
    eventId: mapped.eventId,
    taskClientId: task.clientId,
    patch: result.patch,
    snapshot: beansFields,
    allDay: result.allDay,
    durationMinutes: result.durationMinutes,
    durationDays: result.durationDays,
  };
}

async function upsertCalendarRow(ctx: MutationCtx, userId: string, calendar: CalendarInput, now: number): Promise<Doc<"googleCalendars">> {
  const existing = await calendarRow(ctx, userId, calendar.calendarId);
  if (existing) {
    await ctx.db.patch(existing._id, { name: calendar.name, color: calendar.color, primary: calendar.primary, updatedAt: now });
    return { ...existing, name: calendar.name, color: calendar.color, primary: calendar.primary };
  }
  const row = {
    userId,
    calendarId: calendar.calendarId,
    name: calendar.name,
    color: calendar.color,
    primary: calendar.primary,
    // The primary calendar imports by default; the rest wait for a toggle.
    enabled: calendar.primary,
    lastSyncedAt: null,
    lastError: null,
    updatedAt: now,
  };
  const _id = await ctx.db.insert("googleCalendars", row);
  return { _id, _creationTime: now, ...row };
}

// ---------- Called by the sync route, with the server secret ----------

/** First call of a sync: checks access and says which zone to map events in. */
export const begin = mutation({
  args: { secret: v.string(), userId: v.string() },
  handler: async (ctx, { secret, userId }) => {
    const settings = await beginSync(ctx, secret, userId);
    return { timeZone: settings.timeZone };
  },
});

/** Records the calendars Google lists and returns the enabled ones to sync. */
export const upsertCalendars = mutation({
  args: { secret: v.string(), userId: v.string(), calendars: v.array(calendarInput) },
  handler: async (ctx, { secret, userId, calendars }) => {
    await beginSync(ctx, secret, userId);
    if (calendars.length > 200) fail("invalid", "Too many calendars at once.");
    const now = Date.now();
    const seen = new Set<string>();
    const enabled: CalendarInput[] = [];
    for (const calendar of calendars) {
      seen.add(calendar.calendarId);
      const row = await upsertCalendarRow(ctx, userId, calendar, now);
      if (row.enabled) enabled.push(calendar);
    }
    // A calendar Google no longer lists stops syncing. Its tasks stay.
    const rows = await ctx.db.query("googleCalendars").withIndex("by_user", (q) => q.eq("userId", userId)).collect();
    for (const row of rows) {
      if (!seen.has(row.calendarId) && (row.enabled || !row.lastError)) {
        await ctx.db.patch(row._id, { enabled: false, lastError: "This calendar is no longer available in Google.", updatedAt: now });
      }
    }
    return { enabled };
  },
});

/**
 * Reconciles one calendar's events in the import window. Returns write-backs
 * to patch into Google and `missing` event ids the route must check one by
 * one, because an event absent from the window may have been deleted or may
 * only have moved out of the window.
 */
export const syncCalendar = mutation({
  args: {
    secret: v.string(),
    userId: v.string(),
    calendar: calendarInput,
    events: v.array(mappedEvent),
    windowFrom: v.string(),
    windowTo: v.string(),
  },
  handler: async (ctx, { secret, userId, calendar, events, windowFrom, windowTo }) => {
    const settings = await beginSync(ctx, secret, userId);
    if (events.length > 5000) fail("invalid", "Too many events at once. This calendar is too busy to import in one sync.");
    const now = Date.now();
    const row = await upsertCalendarRow(ctx, userId, calendar, now);
    const counts = emptyCounts();
    if (!row.enabled) return { counts, writeBacks: [] as WriteBack[], missing: [] as string[], skippedCalendar: true };

    const cache = await makeCache(ctx, userId, calendar.calendarId);
    const writeBacks: WriteBack[] = [];
    const seen = new Set<string>();
    for (const mapped of events as MappedGoogleEvent[]) {
      seen.add(mapped.eventId);
      const writeBack = await processEvent(ctx, userId, calendar.calendarId, mapped, settings.timeZone, cache, counts, now);
      if (writeBack) writeBacks.push(writeBack);
    }

    const missing: string[] = [];
    for (const link of cache.linksByEvent.values()) {
      if (seen.has(link.eventId)) continue;
      const inWindow = link.syncedDate !== null && link.syncedDate >= windowFrom && link.syncedDate <= windowTo;
      let beansChanged = false;
      if (!inWindow) {
        // Outside the window, only an unsynced Beans edit is worth a check.
        const task = await taskDoc(ctx, userId, link.taskClientId);
        beansChanged =
          !!task && task.deletedAt === null && syncedHash(syncedFieldsOfTask(toRecord(task))) !== link.syncedHash;
      }
      if (inWindow || beansChanged) missing.push(link.eventId);
    }
    missing.sort();
    await ctx.db.patch(row._id, { lastSyncedAt: now, lastError: null, updatedAt: now });
    return { counts, writeBacks, missing: missing.slice(0, 100), skippedCalendar: false };
  },
});

/** Reconciles one event the route fetched by id, with no missing-event pass. */
export const applyEvent = mutation({
  args: { secret: v.string(), userId: v.string(), calendar: calendarInput, event: mappedEvent },
  handler: async (ctx, { secret, userId, calendar, event }) => {
    const settings = await beginSync(ctx, secret, userId);
    const now = Date.now();
    const counts = emptyCounts();
    const cache = await makeCache(ctx, userId, calendar.calendarId);
    const writeBack = await processEvent(ctx, userId, calendar.calendarId, event as MappedGoogleEvent, settings.timeZone, cache, counts, now);
    return { counts, writeBacks: writeBack ? [writeBack] : [] };
  },
});

/** The route confirmed these events are deleted or declined in Google. */
export const confirmMissing = mutation({
  args: { secret: v.string(), userId: v.string(), calendarId: v.string(), eventIds: v.array(v.string()) },
  handler: async (ctx, { secret, userId, calendarId, eventIds }) => {
    await beginSync(ctx, secret, userId);
    const now = Date.now();
    const counts = emptyCounts();
    const cache = await makeCache(ctx, userId, calendarId);
    for (const eventId of eventIds) {
      const link = cache.linksByEvent.get(eventId);
      if (!link) continue;
      const task = await taskDoc(ctx, userId, link.taskClientId);
      await eventGone(ctx, task, link, cache.subtaskTaskIds.has(link.taskClientId), now, counts);
    }
    return { counts };
  },
});

/** Records how each write-back patch went. Failures stay dirty and retry next sync. */
export const recordWriteBacks = mutation({
  args: {
    secret: v.string(),
    userId: v.string(),
    results: v.array(
      v.object({
        calendarId: v.string(),
        eventId: v.string(),
        ok: v.boolean(),
        etag: nullableString,
        googleUpdated: nullableNumber,
        error: nullableString,
        snapshot: syncedFields,
        allDay: v.boolean(),
        durationMinutes: nullableNumber,
        durationDays: nullableNumber,
      }),
    ),
  },
  handler: async (ctx, { secret, userId, results }) => {
    await beginSync(ctx, secret, userId);
    const now = Date.now();
    for (const result of results) {
      const link = await ctx.db
        .query("googleEventLinks")
        .withIndex("by_user_event", (q) => q.eq("userId", userId).eq("calendarId", result.calendarId).eq("eventId", result.eventId))
        .unique();
      if (!link) continue;
      if (!result.ok) {
        await patchLink(ctx, link, { dirty: true, lastError: result.error ?? "Google Calendar didn't accept the change." }, now);
        const row = await calendarRow(ctx, userId, result.calendarId);
        if (row) await ctx.db.patch(row._id, { lastError: result.error ?? "A change couldn't be saved to Google Calendar.", updatedAt: now });
        continue;
      }
      const task = await taskDoc(ctx, userId, link.taskClientId);
      const stillDirty =
        !!task && task.deletedAt === null && syncedHash(syncedFieldsOfTask(toRecord(task))) !== syncedHash(result.snapshot);
      await patchLink(
        ctx,
        link,
        {
          ...snapshotFields(result.snapshot),
          etag: result.etag ?? link.etag,
          googleUpdated: result.googleUpdated ?? link.googleUpdated,
          allDay: result.allDay,
          durationMinutes: result.durationMinutes,
          durationDays: result.durationDays,
          dirty: stillDirty,
          lastError: null,
        },
        now,
      );
    }
    return { recorded: results.length };
  },
});

/** Records a sync failure where Settings can show it, instead of failing silently. */
export const recordSyncError = mutation({
  args: { secret: v.string(), userId: v.string(), message: v.string(), calendarId: v.optional(v.string()) },
  handler: async (ctx, { secret, userId, message, calendarId }) => {
    checkSecret(secret);
    const now = Date.now();
    const rows = calendarId
      ? [await calendarRow(ctx, userId, calendarId)].filter((r): r is Doc<"googleCalendars"> => r !== null)
      : await ctx.db.query("googleCalendars").withIndex("by_user", (q) => q.eq("userId", userId)).collect();
    for (const row of rows) await ctx.db.patch(row._id, { lastError: message.slice(0, 300), updatedAt: now });
    return { recorded: rows.length };
  },
});

// ---------- Called by the signed-in planner ----------

/** What Settings shows: connection state, calendars, last sync and last error. */
export const status = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUser(ctx);
    const [calendars, state] = await Promise.all([
      ctx.db.query("googleCalendars").withIndex("by_user", (q) => q.eq("userId", userId)).collect(),
      ctx.db.query("googleCalendarState").withIndex("by_user", (q) => q.eq("userId", userId)).unique(),
    ]);
    const sorted = calendars
      .map((c) => ({
        calendarId: c.calendarId,
        name: c.name,
        color: c.color,
        primary: c.primary,
        enabled: c.enabled,
        lastSyncedAt: c.lastSyncedAt,
        lastError: c.lastError,
      }))
      .sort((a, b) => Number(b.primary) - Number(a.primary) || a.name.localeCompare(b.name));
    return {
      connected: sorted.length > 0 && !state?.disconnectedAt,
      disconnected: Boolean(state?.disconnectedAt),
      calendars: sorted,
      lastSyncedAt: sorted.reduce<number | null>((max, c) => (c.lastSyncedAt && (!max || c.lastSyncedAt > max) ? c.lastSyncedAt : max), null),
      lastError: sorted.find((c) => c.lastError)?.lastError ?? null,
    };
  },
});

/** Where an imported task came from, for task details. */
export const taskOrigin = query({
  args: { taskClientId: v.string() },
  handler: async (ctx, { taskClientId }) => {
    const userId = await requireUser(ctx);
    const link = await ctx.db
      .query("googleEventLinks")
      .withIndex("by_user_task", (q) => q.eq("userId", userId).eq("taskClientId", taskClientId))
      .unique();
    if (!link) return null;
    const calendar = await ctx.db
      .query("googleCalendars")
      .withIndex("by_user_calendar", (q) => q.eq("userId", userId).eq("calendarId", link.calendarId))
      .unique();
    return {
      calendarName: calendar?.name ?? "Google Calendar",
      htmlLink: link.htmlLink,
      location: link.location,
      meetUrl: link.meetUrl,
      organizer: link.organizer,
      allDay: link.allDay,
    };
  },
});

/** Turns one calendar's import on or off. Turning it off keeps its tasks. */
export const setCalendarEnabled = mutation({
  args: { calendarId: v.string(), enabled: v.boolean() },
  handler: async (ctx, { calendarId, enabled }) => {
    const userId = await requireUser(ctx);
    const row = await calendarRow(ctx, userId, calendarId);
    if (!row) throw new Error("That calendar isn't connected.");
    await ctx.db.patch(row._id, { enabled, updatedAt: Date.now() });
    return { calendarId, enabled };
  },
});

/** Clears the disconnected flag before the connect flow, so returning from Google syncs. */
export const prepareConnect = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUser(ctx);
    const now = Date.now();
    const state = await stateRow(ctx, userId);
    if (state) await ctx.db.patch(state._id, { disconnectedAt: null, updatedAt: now });
    else await ctx.db.insert("googleCalendarState", { userId, disconnectedAt: null, updatedAt: now });
    return { ready: true };
  },
});

/**
 * Disconnects Google Calendar: sync stops, link and calendar rows go, and
 * imported tasks stay as normal native tasks. Google access itself is the
 * person's to revoke in their Google account; Beans never removes their
 * Google sign-in.
 */
export const disconnect = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUser(ctx);
    const now = Date.now();
    const links = await linkRows(ctx, userId);
    for (const link of links) {
      const task = await taskDoc(ctx, userId, link.taskClientId);
      if (task?.googleEventId) await ctx.db.patch(task._id, { googleEventId: null, updatedAt: now });
      await ctx.db.delete(link._id);
    }
    const calendars = await ctx.db.query("googleCalendars").withIndex("by_user", (q) => q.eq("userId", userId)).collect();
    for (const row of calendars) await ctx.db.delete(row._id);
    const state = await stateRow(ctx, userId);
    if (state) await ctx.db.patch(state._id, { disconnectedAt: now, updatedAt: now });
    else await ctx.db.insert("googleCalendarState", { userId, disconnectedAt: now, updatedAt: now });
    return { disconnected: true, tasksKept: links.length };
  },
});
