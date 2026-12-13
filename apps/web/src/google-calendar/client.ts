import type { GoogleEventInput } from "@beans/core";

/**
 * A small Google Calendar API client over fetch, for the sync route only.
 * No SDK: the repo pins exact versions and this surface is four calls.
 * Plan: `docs/ideas/google-calendar.md`.
 */

const API = "https://www.googleapis.com/calendar/v3";

export type GoogleErrorCode = "needs_connect" | "not_found" | "rate_limited" | "google_error";

export class GoogleCalendarError extends Error {
  constructor(
    readonly code: GoogleErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GoogleCalendarError";
  }
}

export interface GoogleCalendarListItem {
  calendarId: string;
  name: string;
  color: string | null;
  primary: boolean;
}

type FetchFn = typeof fetch;

interface GoogleErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    errors?: { reason?: string; message?: string }[];
  };
}

function toError(status: number, body: GoogleErrorBody): GoogleCalendarError {
  const reasons = (body.error?.errors ?? []).map((e) => e.reason ?? "");
  const detail = `${body.error?.status ?? ""} ${reasons.join(" ")} ${body.error?.message ?? ""}`;
  if (status === 401 || /insufficient|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(detail)) {
    return new GoogleCalendarError(
      "needs_connect",
      "Google Calendar access has expired or was revoked. Connect Google Calendar again in Settings, under Connected apps.",
      status,
    );
  }
  if (status === 404) return new GoogleCalendarError("not_found", "That calendar or event is no longer in Google.", status);
  if (status === 429 || reasons.some((r) => /rateLimit|quota/i.test(r))) {
    return new GoogleCalendarError("rate_limited", "Google Calendar is busy. Beans will try syncing again in a few minutes.", status);
  }
  return new GoogleCalendarError("google_error", "Google Calendar didn't answer as expected. Beans will try syncing again.", status);
}

async function call<T>(token: string, path: string, init: RequestInit = {}, fetchFn: FetchFn = fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(`${API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new GoogleCalendarError("google_error", "Google Calendar couldn't be reached. Beans will try syncing again.");
  }
  const body = (await res.json().catch(() => ({}))) as T & GoogleErrorBody;
  if (!res.ok) throw toError(res.status, body);
  return body;
}

interface CalendarListResponse {
  items?: {
    id: string;
    summary?: string;
    summaryOverride?: string;
    backgroundColor?: string;
    primary?: boolean;
    accessRole?: string;
    deleted?: boolean;
  }[];
}

/** Calendars the person can read events from. Free/busy-only calendars are left out. */
export async function listCalendars(token: string, fetchFn: FetchFn = fetch): Promise<GoogleCalendarListItem[]> {
  const data = await call<CalendarListResponse>(token, "/users/me/calendarList?maxResults=250&showHidden=false", {}, fetchFn);
  return (data.items ?? [])
    .filter((c) => !c.deleted && c.accessRole !== "freeBusyReader")
    .map((c) => ({
      calendarId: c.id,
      name: c.summaryOverride?.trim() || c.summary?.trim() || c.id,
      color: c.backgroundColor ?? null,
      primary: Boolean(c.primary),
    }));
}

interface EventsResponse {
  items?: GoogleEventInput[];
  nextPageToken?: string;
}

/**
 * Events overlapping the window, recurring events expanded to occurrences and
 * cancelled ones included, so deletions are seen rather than guessed.
 */
export async function listEvents(
  token: string,
  calendarId: string,
  timeMin: string,
  timeMax: string,
  fetchFn: FetchFn = fetch,
): Promise<GoogleEventInput[]> {
  const events: GoogleEventInput[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({
      singleEvents: "true",
      showDeleted: "true",
      orderBy: "startTime",
      timeMin,
      timeMax,
      maxResults: "2500",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const data = await call<EventsResponse>(
      token,
      `/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`,
      {},
      fetchFn,
    );
    events.push(...(data.items ?? []));
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return events;
}

/** One event by id, or `null` when Google says it is gone. */
export async function getEvent(
  token: string,
  calendarId: string,
  eventId: string,
  fetchFn: FetchFn = fetch,
): Promise<GoogleEventInput | null> {
  try {
    return await call<GoogleEventInput>(
      token,
      `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`,
      {},
      fetchFn,
    );
  } catch (e) {
    if (e instanceof GoogleCalendarError && e.code === "not_found") return null;
    throw e;
  }
}

/**
 * Writes a Beans edit back to one event or occurrence. `sendUpdates=none`:
 * editing a meeting in Beans does not email every attendee.
 */
export async function patchEvent(
  token: string,
  calendarId: string,
  eventId: string,
  patch: Record<string, unknown>,
  fetchFn: FetchFn = fetch,
): Promise<GoogleEventInput> {
  return await call<GoogleEventInput>(
    token,
    `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=none`,
    { method: "PATCH", body: JSON.stringify(patch) },
    fetchFn,
  );
}
