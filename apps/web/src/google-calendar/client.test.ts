import { describe, expect, it, vi } from "vitest";
import { getEvent, listCalendars, listEvents, patchEvent, GoogleCalendarError } from "./client";

function fakeFetch(responses: { status?: number; body: unknown }[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift() ?? { body: {} };
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { "Content-Type": "application/json" } });
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, calls };
}

describe("Google Calendar client", () => {
  it("lists readable calendars and leaves out free/busy-only and deleted ones", async () => {
    const { fetchFn, calls } = fakeFetch([
      {
        body: {
          items: [
            { id: "me@example.com", summary: "Personal", backgroundColor: "#2F7D4F", primary: true, accessRole: "owner" },
            { id: "busy@example.com", summary: "Busy only", accessRole: "freeBusyReader" },
            { id: "gone@example.com", summary: "Gone", accessRole: "reader", deleted: true },
            { id: "team@example.com", summary: "Team", summaryOverride: "Work", accessRole: "reader" },
          ],
        },
      },
    ]);
    const calendars = await listCalendars("token", fetchFn);
    expect(calendars).toEqual([
      { calendarId: "me@example.com", name: "Personal", color: "#2F7D4F", primary: true },
      { calendarId: "team@example.com", name: "Work", color: null, primary: false },
    ]);
    expect(calls[0]!.url).toContain("/users/me/calendarList");
    expect((calls[0]!.init?.headers as Record<string, string>).Authorization).toBe("Bearer token");
  });

  it("lists expanded occurrences including cancelled ones, across pages", async () => {
    const { fetchFn, calls } = fakeFetch([
      { body: { items: [{ id: "a" }], nextPageToken: "page-2" } },
      { body: { items: [{ id: "b" }] } },
    ]);
    const events = await listEvents("token", "me@example.com", "2026-12-06T00:00:00Z", "2027-02-12T00:00:00Z", fetchFn);
    expect(events.map((e) => e.id)).toEqual(["a", "b"]);
    const first = new URL(calls[0]!.url);
    expect(first.pathname).toContain(encodeURIComponent("me@example.com"));
    expect(first.searchParams.get("singleEvents")).toBe("true");
    expect(first.searchParams.get("showDeleted")).toBe("true");
    expect(new URL(calls[1]!.url).searchParams.get("pageToken")).toBe("page-2");
  });

  it("patches with sendUpdates=none so attendees aren't emailed", async () => {
    const { fetchFn, calls } = fakeFetch([{ body: { id: "evt-1", etag: '"e2"' } }]);
    const patched = await patchEvent("token", "me@example.com", "evt-1", { summary: "New" }, fetchFn);
    expect(patched.etag).toBe('"e2"');
    expect(calls[0]!.url).toContain("sendUpdates=none");
    expect(calls[0]!.init?.method).toBe("PATCH");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ summary: "New" });
  });

  it("treats a missing event as gone and maps auth and quota errors plainly", async () => {
    const missing = fakeFetch([{ status: 404, body: { error: { code: 404, message: "Not Found" } } }]);
    expect(await getEvent("token", "me@example.com", "evt-x", missing.fetchFn)).toBeNull();

    const revoked = fakeFetch([{ status: 401, body: { error: { code: 401, message: "Invalid Credentials" } } }]);
    await expect(listCalendars("token", revoked.fetchFn)).rejects.toMatchObject({ code: "needs_connect" });

    const scoped = fakeFetch([
      { status: 403, body: { error: { code: 403, errors: [{ reason: "insufficientPermissions" }] } } },
    ]);
    await expect(listCalendars("token", scoped.fetchFn)).rejects.toBeInstanceOf(GoogleCalendarError);

    const quota = fakeFetch([{ status: 403, body: { error: { code: 403, errors: [{ reason: "rateLimitExceeded" }] } } }]);
    await expect(listCalendars("token", quota.fetchFn)).rejects.toMatchObject({ code: "rate_limited" });
  });
});
