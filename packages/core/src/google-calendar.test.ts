import { describe, expect, it } from "vitest";
import {
  googlePatchForTask,
  googleWindow,
  mapGoogleEvent,
  syncedHash,
  zonedDayStartIso,
  zonedInstant,
  zonedParts,
  type GoogleEventInput,
  type SyncedTaskFields,
} from "./google-calendar";
import { applyOps } from "./ops";
import { rolloverOps, wrapUpSplit } from "./rollover";
import { sampleState } from "./sample";
import { baseTask, duplicateTask, restoreTask } from "./tasks";
import { makeRepeating } from "./repeat";

const TZ = "America/Detroit";

function event(extra: Partial<GoogleEventInput> = {}): GoogleEventInput {
  return {
    id: "evt-1",
    status: "confirmed",
    summary: "Dentist",
    start: { dateTime: "2026-12-14T15:00:00Z" },
    end: { dateTime: "2026-12-14T15:45:00Z" },
    ...extra,
  };
}

describe("mapGoogleEvent", () => {
  it("maps a timed event to date, start and estimate in the person's zone", () => {
    const mapped = mapGoogleEvent(event({ description: "Bring the card", location: "Main St" }), TZ)!;
    // 15:00 UTC is 10:00 in Detroit in December.
    expect(mapped.fields).toEqual({
      title: "Dentist",
      notes: "<p>Bring the card</p>",
      date: "2026-12-14",
      start: "10:00",
      estimate: 45,
      dueDate: null,
    });
    expect(mapped.allDay).toBe(false);
    expect(mapped.durationMinutes).toBe(45);
    expect(mapped.location).toBe("Main St");
  });

  it("keeps the day straight when the zone is ahead of UTC", () => {
    const mapped = mapGoogleEvent(event({ start: { dateTime: "2026-12-14T15:00:00Z" }, end: { dateTime: "2026-12-14T16:00:00Z" } }), "Pacific/Auckland")!;
    expect(mapped.fields.date).toBe("2026-12-15");
    expect(mapped.fields.start).toBe("04:00");
  });

  it("maps a single all-day event with no start or estimate", () => {
    const mapped = mapGoogleEvent(event({ start: { date: "2026-12-25" }, end: { date: "2026-12-26" } }), TZ)!;
    expect(mapped.allDay).toBe(true);
    expect(mapped.durationDays).toBe(1);
    expect(mapped.fields).toMatchObject({ date: "2026-12-25", start: null, estimate: null, dueDate: null });
  });

  it("maps a multi-day all-day event with the last day as the due date", () => {
    const mapped = mapGoogleEvent(event({ start: { date: "2026-12-24" }, end: { date: "2026-12-27" } }), TZ)!;
    expect(mapped.durationDays).toBe(3);
    expect(mapped.fields).toMatchObject({ date: "2026-12-24", start: null, dueDate: "2026-12-26" });
  });

  it("keeps a timed event that runs past midnight on its first day", () => {
    const mapped = mapGoogleEvent(
      event({ start: { dateTime: "2026-12-15T04:30:00Z" }, end: { dateTime: "2026-12-15T06:00:00Z" } }),
      TZ,
    )!;
    // 23:30 to 01:00 Detroit time.
    expect(mapped.fields).toMatchObject({ date: "2026-12-14", start: "23:30", estimate: 90 });
  });

  it("marks recurring occurrences, declined and cancelled events", () => {
    const occurrence = mapGoogleEvent(
      event({ id: "evt-1_20261214", recurringEventId: "evt-1", originalStartTime: { dateTime: "2026-12-14T15:00:00Z" } }),
      TZ,
    )!;
    expect(occurrence.recurringEventId).toBe("evt-1");
    expect(occurrence.originalStart).toBe("2026-12-14T15:00:00Z");

    const declined = mapGoogleEvent(event({ attendees: [{ self: true, responseStatus: "declined" }] }), TZ)!;
    expect(declined.declined).toBe(true);
    const tentative = mapGoogleEvent(event({ attendees: [{ self: true, responseStatus: "tentative" }] }), TZ)!;
    expect(tentative.declined).toBe(false);
    expect(mapGoogleEvent(event({ status: "cancelled" }), TZ)!.cancelled).toBe(true);
  });

  it("names untitled events and flattens HTML descriptions", () => {
    const mapped = mapGoogleEvent(event({ summary: "  ", description: "<p>First</p><p>Second &amp; third</p>" }), TZ)!;
    expect(mapped.fields.title).toBe("(No title)");
    expect(mapped.fields.notes).toBe("<p>First</p><p>Second &amp; third</p>");
  });

  it("skips events with no usable start", () => {
    expect(mapGoogleEvent({ id: "x" }, TZ)).toBeNull();
    expect(mapGoogleEvent(event({ start: { dateTime: "not a date" } }), TZ)).toBeNull();
  });

  it("reads the Meet link and organizer, leaving out the person themselves", () => {
    const mapped = mapGoogleEvent(
      event({ hangoutLink: "https://meet.google.com/abc", organizer: { displayName: "Sam", self: false } }),
      TZ,
    )!;
    expect(mapped.meetUrl).toBe("https://meet.google.com/abc");
    expect(mapped.organizer).toBe("Sam");
    expect(mapGoogleEvent(event({ organizer: { email: "me@example.com", self: true } }), TZ)!.organizer).toBeNull();
  });
});

describe("zoned time conversion", () => {
  it("round-trips wall time through an instant, across daylight saving", () => {
    // Summer in Detroit is UTC-4, winter UTC-5.
    expect(zonedInstant("2026-07-01", "10:00", TZ)).toBe(Date.UTC(2026, 6, 1, 14, 0));
    expect(zonedInstant("2026-12-14", "10:00", TZ)).toBe(Date.UTC(2026, 11, 14, 15, 0));
    expect(zonedParts(Date.UTC(2026, 11, 14, 15, 0), TZ)).toEqual({ date: "2026-12-14", time: "10:00" });
    expect(zonedDayStartIso("2026-12-14", TZ)).toBe("2026-12-14T05:00:00.000Z");
  });

  it("builds the rolling import window", () => {
    expect(googleWindow("2026-12-13")).toEqual({ from: "2026-12-06", to: "2027-02-11" });
  });
});

describe("googlePatchForTask", () => {
  const synced: SyncedTaskFields = { title: "Dentist", notes: "<p>Bring the card</p>", date: "2026-12-14", start: "10:00", estimate: 45, dueDate: null };
  const meta = { allDay: false, durationMinutes: 45, durationDays: null };

  it("sends nothing when nothing Google-owned changed, due date included", () => {
    expect(googlePatchForTask({ ...synced, dueDate: "2026-12-20" }, synced, meta, TZ)).toEqual({ kind: "none" });
    expect(syncedHash({ ...synced, dueDate: "2026-12-20" })).toBe(syncedHash(synced));
  });

  it("patches only the fields that changed", () => {
    const result = googlePatchForTask({ ...synced, title: "Dentist, moved" }, synced, meta, TZ);
    expect(result).toMatchObject({ kind: "patch", patch: { summary: "Dentist, moved" } });
  });

  it("writes a moved timebox back as start and end in the person's zone", () => {
    const result = googlePatchForTask({ ...synced, date: "2026-12-15", start: "11:30", estimate: 60 }, synced, meta, TZ);
    expect(result).toMatchObject({
      kind: "patch",
      patch: {
        start: { dateTime: "2026-12-15T16:30:00.000Z", timeZone: TZ },
        end: { dateTime: "2026-12-15T17:30:00.000Z", timeZone: TZ },
      },
      allDay: false,
      durationMinutes: 60,
    });
  });

  it("turns an all-day task given a time into a timed event, and back", () => {
    const allDay: SyncedTaskFields = { title: "Holiday", notes: "", date: "2026-12-25", start: null, estimate: null, dueDate: null };
    const timed = googlePatchForTask({ ...allDay, start: "09:00", estimate: 30 }, allDay, { allDay: true, durationMinutes: null, durationDays: 1 }, TZ);
    expect(timed).toMatchObject({ kind: "patch", allDay: false, durationMinutes: 30 });

    const back = googlePatchForTask({ ...synced, start: null }, synced, meta, TZ);
    expect(back).toMatchObject({
      kind: "patch",
      patch: { start: { date: "2026-12-14" }, end: { date: "2026-12-15" } },
      allDay: true,
      durationDays: 1,
    });
  });

  it("detaches a task that lost its day instead of writing to Google", () => {
    expect(googlePatchForTask({ ...synced, date: null, start: null }, synced, meta, TZ)).toEqual({ kind: "detach" });
  });
});

describe("imported tasks in core rules", () => {
  const NOW = Date.UTC(2026, 11, 13, 12);

  it("never rolls an imported task, and wrap-up leaves it staying", () => {
    let s = sampleState("2026-12-13", "UTC", NOW);
    s = applyOps(
      s,
      [{ kind: "put", table: "tasks", record: { ...baseTask("imported", NOW), title: "Meeting", date: "2026-12-12", googleEventId: "evt-1" } }],
      NOW,
    );
    const next = applyOps(s, rolloverOps(s, "2026-12-13"), NOW);
    expect(next.tasks["imported"]!.date).toBe("2026-12-12");
    expect(wrapUpSplit(s, "2026-12-12").staying.map((t) => t.id)).toContain("imported");
  });

  it("restores an imported task to its own day, and a copy is native", () => {
    let s = sampleState("2026-12-13", "UTC", NOW);
    s = applyOps(
      s,
      [
        {
          kind: "put",
          table: "tasks",
          record: { ...baseTask("imported", NOW), title: "Meeting", date: "2026-12-20", start: "10:00", googleEventId: "evt-1", deletedAt: NOW },
        },
      ],
      NOW,
    );
    const restored = applyOps(s, restoreTask(s, "imported", "2026-12-13"), NOW);
    expect(restored.tasks["imported"]).toMatchObject({ deletedAt: null, date: "2026-12-20", start: "10:00" });

    const { id, ops } = duplicateTask(restored, "imported", NOW);
    const copied = applyOps(restored, ops, NOW);
    expect(copied.tasks[id]!.googleEventId).toBeNull();
  });

  it("does not make an imported task repeat in Beans", () => {
    let s = sampleState("2026-12-13", "UTC", NOW);
    s = applyOps(
      s,
      [{ kind: "put", table: "tasks", record: { ...baseTask("imported", NOW), title: "Standup", date: "2026-12-14", googleEventId: "evt-1" } }],
      NOW,
    );
    expect(makeRepeating(s, "imported", "FREQ=DAILY", "2026-12-13", null, NOW)).toEqual([]);
  });
});
