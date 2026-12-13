import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import { mapGoogleEvent, type GoogleEventInput, type MappedGoogleEvent } from "../packages/core/src/google-calendar";

const modules = (import.meta as unknown as { glob: (p: string) => Record<string, () => Promise<unknown>> }).glob("./**/*.ts");
const NOW = Date.UTC(2026, 11, 13, 15);
const SECRET = "g".repeat(40);
const CALENDAR = { calendarId: "primary@example.com", name: "Personal", color: "#2F7D4F", primary: true };
const WINDOW = { windowFrom: "2026-12-06", windowTo: "2027-02-11" };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubEnv("GOOGLE_SYNC_SECRET", SECRET);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function mapped(extra: Partial<GoogleEventInput> = {}): MappedGoogleEvent {
  return mapGoogleEvent(
    {
      id: "evt-1",
      status: "confirmed",
      summary: "Dentist",
      description: "Bring the card",
      etag: '"etag-1"',
      updated: "2026-12-13T14:00:00Z",
      htmlLink: "https://calendar.google.com/event?eid=1",
      start: { dateTime: "2026-12-14T15:00:00Z" },
      end: { dateTime: "2026-12-14T15:45:00Z" },
      ...extra,
    },
    "America/Detroit",
  )!;
}

async function setup() {
  const t = convexTest(schema, modules);
  const alice = t.withIdentity({ subject: "user_alice", tokenIdentifier: "https://clerk.beans.followusai.com|user_alice" });
  await alice.mutation(api.planner.init, { timeZone: "America/Detroit" });
  await alice.mutation(api.planner.apply, { ops: [{ kind: "settings", fields: { onboarding: { status: "finished", at: 1 } } }] });
  const as = { secret: SECRET, userId: "user_alice" };
  return { t, alice, as };
}

type Setup = Awaited<ReturnType<typeof setup>>;

async function sync({ t, as }: Setup, events: MappedGoogleEvent[]) {
  await t.mutation(api.googleCalendar.upsertCalendars, { ...as, calendars: [CALENDAR] });
  return await t.mutation(api.googleCalendar.syncCalendar, { ...as, calendar: CALENDAR, events, ...WINDOW });
}

async function tasks(alice: Setup["alice"]) {
  const load = await alice.query(api.planner.load, { from: "2026-01-01" });
  return load.tasks;
}

async function patchTask(alice: Setup["alice"], id: string, fields: Record<string, unknown>) {
  await alice.mutation(api.planner.apply, { ops: [{ kind: "patch", table: "tasks", id, fields }] as never });
}

describe("Google Calendar sync session checks", () => {
  it("refuses calls without the server secret", async () => {
    const { t, as } = await setup();
    await expect(t.mutation(api.googleCalendar.begin, { ...as, secret: "x".repeat(40) })).rejects.toThrow();
    vi.stubEnv("GOOGLE_SYNC_SECRET", "");
    await expect(t.mutation(api.googleCalendar.begin, as)).rejects.toThrow();
  });

  it("enables only the primary calendar by default", async () => {
    const { t, alice, as } = await setup();
    const other = { calendarId: "holidays@example.com", name: "Holidays", color: null, primary: false };
    const result = await t.mutation(api.googleCalendar.upsertCalendars, { ...as, calendars: [CALENDAR, other] });
    expect(result.enabled.map((c) => c.calendarId)).toEqual([CALENDAR.calendarId]);
    const status = await alice.query(api.googleCalendar.status, {});
    expect(status.connected).toBe(true);
    expect(status.calendars.map((c) => [c.name, c.enabled])).toEqual([
      ["Personal", true],
      ["Holidays", false],
    ]);
    await alice.mutation(api.googleCalendar.setCalendarEnabled, { calendarId: other.calendarId, enabled: true });
    const again = await t.mutation(api.googleCalendar.upsertCalendars, { ...as, calendars: [CALENDAR, other] });
    expect(again.enabled).toHaveLength(2);
  });
});

describe("importing events as tasks", () => {
  it("imports an event as a native task and re-importing changes nothing", async () => {
    const s = await setup();
    const first = await sync(s, [mapped()]);
    expect(first.counts).toMatchObject({ imported: 1 });
    const [task] = await tasks(s.alice);
    expect(task).toMatchObject({
      title: "Dentist",
      notes: "<p>Bring the card</p>",
      date: "2026-12-14",
      start: "10:00",
      estimate: 45,
      done: false,
      googleEventId: "evt-1",
    });
    const second = await sync(s, [mapped()]);
    expect(second.counts).toMatchObject({ imported: 0, updated: 0, trashed: 0 });
    expect(second.writeBacks).toEqual([]);
    expect(await tasks(s.alice)).toHaveLength(1);
  });

  it("skips declined events and imports tentative ones", async () => {
    const s = await setup();
    const result = await sync(s, [
      mapped({ id: "evt-no", attendees: [{ self: true, responseStatus: "declined" }] }),
      mapped({ id: "evt-maybe", summary: "Maybe", attendees: [{ self: true, responseStatus: "tentative" }] }),
    ]);
    expect(result.counts).toMatchObject({ imported: 1, skipped: 1 });
    expect((await tasks(s.alice)).map((t) => t.title)).toEqual(["Maybe"]);
  });

  it("applies a Google edit and never overwrites Beans-only fields", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const [task] = await tasks(s.alice);
    await patchTask(s.alice, task!.id, { done: true, actual: 30, priority: "high" });
    const result = await sync(s, [
      mapped({ summary: "Dentist, new office", start: { dateTime: "2026-12-14T16:00:00Z" }, end: { dateTime: "2026-12-14T17:00:00Z" }, etag: '"etag-2"', updated: "2026-12-13T14:30:00Z" }),
    ]);
    expect(result.counts).toMatchObject({ updated: 1 });
    const [after] = await tasks(s.alice);
    expect(after).toMatchObject({ title: "Dentist, new office", start: "11:00", estimate: 60, done: true, actual: 30, priority: "high" });
  });

  it("imports each recurring occurrence as its own task", async () => {
    const s = await setup();
    const occurrence = (day: string) =>
      mapped({
        id: `evt-standup_${day}`,
        recurringEventId: "evt-standup",
        summary: "Standup",
        start: { dateTime: `2026-12-${day}T14:00:00Z` },
        end: { dateTime: `2026-12-${day}T14:15:00Z` },
      });
    const result = await sync(s, [occurrence("14"), occurrence("15")]);
    expect(result.counts.imported).toBe(2);
    expect((await tasks(s.alice)).map((t) => t.date).sort()).toEqual(["2026-12-14", "2026-12-15"]);
  });
});

describe("write-back", () => {
  it("returns a patch for a Beans edit and records it as synced", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const [task] = await tasks(s.alice);
    vi.setSystemTime(NOW + 60_000);
    await patchTask(s.alice, task!.id, { title: "Dentist, bring forms", start: "11:00" });
    const result = await sync(s, [mapped()]);
    expect(result.writeBacks).toHaveLength(1);
    expect(result.writeBacks[0]!.patch).toMatchObject({ summary: "Dentist, bring forms" });
    expect(result.writeBacks[0]!.patch.start).toMatchObject({ dateTime: "2026-12-14T16:00:00.000Z" });

    const wb = result.writeBacks[0]!;
    await s.t.mutation(api.googleCalendar.recordWriteBacks, {
      ...s.as,
      results: [
        {
          calendarId: wb.calendarId,
          eventId: wb.eventId,
          ok: true,
          etag: '"etag-2"',
          googleUpdated: NOW + 120_000,
          error: null,
          snapshot: wb.snapshot,
          allDay: wb.allDay,
          durationMinutes: wb.durationMinutes,
          durationDays: wb.durationDays,
        },
      ],
    });
    // Google now returns the edited event; nothing is dirty any more.
    const settled = await sync(s, [
      mapped({ summary: "Dentist, bring forms", start: { dateTime: "2026-12-14T16:00:00Z" }, end: { dateTime: "2026-12-14T16:45:00Z" }, etag: '"etag-2"' }),
    ]);
    expect(settled.writeBacks).toEqual([]);
    expect(settled.counts).toMatchObject({ updated: 0 });
  });

  it("keeps a failed write-back dirty and retries it next sync", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const [task] = await tasks(s.alice);
    await patchTask(s.alice, task!.id, { title: "Edited in Beans" });
    const first = await sync(s, [mapped()]);
    const wb = first.writeBacks[0]!;
    await s.t.mutation(api.googleCalendar.recordWriteBacks, {
      ...s.as,
      results: [
        {
          calendarId: wb.calendarId,
          eventId: wb.eventId,
          ok: false,
          etag: null,
          googleUpdated: null,
          error: "Google Calendar is busy. Beans will try again.",
          snapshot: wb.snapshot,
          allDay: wb.allDay,
          durationMinutes: wb.durationMinutes,
          durationDays: wb.durationDays,
        },
      ],
    });
    const status = await s.alice.query(api.googleCalendar.status, {});
    expect(status.lastError).toContain("busy");
    const retry = await sync(s, [mapped()]);
    expect(retry.writeBacks).toHaveLength(1);
    expect((await tasks(s.alice))[0]!.title).toBe("Edited in Beans");
  });

  it("lets the newer edit win when both sides changed", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const [task] = await tasks(s.alice);
    // Beans edits at NOW; Google's edit is older, so Beans wins.
    await patchTask(s.alice, task!.id, { title: "Beans title" });
    const beansWins = await sync(s, [mapped({ summary: "Google title", updated: "2026-12-13T14:30:00Z", etag: '"etag-2"' })]);
    expect(beansWins.counts.conflicts).toBe(1);
    expect(beansWins.writeBacks).toHaveLength(1);
    expect((await tasks(s.alice))[0]!.title).toBe("Beans title");

    // Google edits after the Beans edit, so Google wins and nothing writes back.
    const googleWins = await sync(s, [
      mapped({ summary: "Google title", updated: new Date(NOW + 3600_000).toISOString(), etag: '"etag-3"' }),
    ]);
    expect(googleWins.writeBacks).toEqual([]);
    expect((await tasks(s.alice))[0]!.title).toBe("Google title");
  });

  it("detaches a task moved to the Brain Dump instead of writing to Google", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const [task] = await tasks(s.alice);
    await patchTask(s.alice, task!.id, { date: null, start: null });
    const result = await sync(s, [mapped()]);
    expect(result.counts.detached).toBe(1);
    expect(result.writeBacks).toEqual([]);
    const [after] = await tasks(s.alice);
    expect(after).toMatchObject({ date: null, googleEventId: null });
    // The event is still in Google, so the next sync imports it fresh.
    const again = await sync(s, [mapped()]);
    expect(again.counts.imported).toBe(1);
  });
});

describe("trashing, deleting and disconnecting", () => {
  it("keeps a task trashed in Beans trashed, and restoring relinks it", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const [task] = await tasks(s.alice);
    await patchTask(s.alice, task!.id, { deletedAt: NOW });
    const trashed = await sync(s, [mapped()]);
    expect(trashed.counts).toMatchObject({ imported: 0, skipped: 1 });
    expect((await tasks(s.alice))[0]!.deletedAt).toBe(NOW);

    await patchTask(s.alice, task!.id, { deletedAt: null });
    const restored = await sync(s, [mapped()]);
    expect(restored.counts).toMatchObject({ imported: 0, updated: 0 });
    expect(await tasks(s.alice)).toHaveLength(1);
  });

  it("sends a task to Trash when the event is deleted in Google", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const result = await sync(s, []);
    expect(result.missing).toEqual(["evt-1"]);
    const confirmed = await s.t.mutation(api.googleCalendar.confirmMissing, {
      ...s.as,
      calendarId: CALENDAR.calendarId,
      eventIds: result.missing,
    });
    expect(confirmed.counts.trashed).toBe(1);
    const [task] = await tasks(s.alice);
    expect(task!.deletedAt).not.toBeNull();
    expect(task!.googleEventId).toBeNull();
  });

  it("keeps a task the person made their own when the event is deleted in Google", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    const [task] = await tasks(s.alice);
    await patchTask(s.alice, task!.id, { done: true });
    const result = await sync(s, [mapped({ status: "cancelled" })]);
    expect(result.counts).toMatchObject({ detached: 1, trashed: 0 });
    const [after] = await tasks(s.alice);
    expect(after).toMatchObject({ deletedAt: null, done: true, googleEventId: null });
  });

  it("disconnect keeps tasks as native and stops sync until reconnect", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    await s.alice.mutation(api.googleCalendar.disconnect, {});
    const [task] = await tasks(s.alice);
    expect(task).toMatchObject({ title: "Dentist", googleEventId: null, deletedAt: null });
    const status = await s.alice.query(api.googleCalendar.status, {});
    expect(status).toMatchObject({ connected: false, disconnected: true, calendars: [] });
    await expect(s.t.mutation(api.googleCalendar.begin, s.as)).rejects.toThrow();

    await s.alice.mutation(api.googleCalendar.prepareConnect, {});
    const again = await sync(s, [mapped()]);
    expect(again.counts.imported).toBe(1);
  });

  it("does not treat events that aged out of the window as deleted", async () => {
    const s = await setup();
    await sync(s, [mapped()]);
    // A later window that no longer covers the event: no missing check, no trash.
    const later = await s.t.mutation(api.googleCalendar.syncCalendar, {
      ...s.as,
      calendar: CALENDAR,
      events: [],
      windowFrom: "2027-01-01",
      windowTo: "2027-03-01",
    });
    expect(later.missing).toEqual([]);
    expect((await tasks(s.alice))[0]!.deletedAt).toBeNull();
  });
});
