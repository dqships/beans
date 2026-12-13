"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useUser } from "@clerk/nextjs";
import { useMutation, useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import { GOOGLE_CALENDAR_SCOPES } from "@beans/core";
import { authMode } from "./auth-mode";
import { DataStoreContext } from "./store";

/**
 * Google Calendar in the planner: connection state from Convex, the Clerk
 * connect flow, and the sync triggers. Sync itself runs on the server
 * (`POST /api/google-calendar/sync`); this only decides when to ask.
 * Plan: `docs/ideas/google-calendar.md`.
 */

export interface GoogleCalendarInfo {
  calendarId: string;
  name: string;
  color: string | null;
  primary: boolean;
  enabled: boolean;
  lastSyncedAt: number | null;
  lastError: string | null;
}

export interface GoogleCalendarStatus {
  connected: boolean;
  disconnected: boolean;
  calendars: GoogleCalendarInfo[];
  lastSyncedAt: number | null;
  lastError: string | null;
}

export interface GoogleCalendar {
  /** Clerk sign-in is in use, so connecting is possible. False on sample data and test sign-in. */
  available: boolean;
  /** Convex status. `undefined` while loading, `null` on sample data. */
  status: GoogleCalendarStatus | undefined | null;
  /** The person has granted the calendar scopes in Clerk. */
  scopesGranted: boolean;
  syncing: boolean;
  /** The last sync or connect message worth showing in Settings. */
  message: string | null;
  syncNow(): Promise<void>;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  setCalendarEnabled(calendarId: string, enabled: boolean): Promise<void>;
}

const unavailable: GoogleCalendar = {
  available: false,
  status: null,
  scopesGranted: false,
  syncing: false,
  message: null,
  syncNow: async () => {},
  connect: async () => {},
  disconnect: async () => {},
  setCalendarEnabled: async () => {},
};

const GoogleCalendarContext = createContext<GoogleCalendar>(unavailable);

export function useGoogleCalendar(): GoogleCalendar {
  return useContext(GoogleCalendarContext);
}

/** Dispatched by the data hooks when an imported task is edited. */
export const GOOGLE_EDIT_EVENT = "beans:google-calendar-edit";

const FOCUS_THROTTLE_MS = 2 * 60_000;
const INTERVAL_MS = 10 * 60_000;
const EDIT_DEBOUNCE_MS = 2_500;

export function GoogleCalendarProvider({ children }: { children: ReactNode }) {
  const backend = useContext(DataStoreContext)?.backend;
  if (backend !== "convex") return <GoogleCalendarContext.Provider value={unavailable}>{children}</GoogleCalendarContext.Provider>;
  if (authMode !== "clerk") return <TestGoogleCalendar>{children}</TestGoogleCalendar>;
  return <ClerkGoogleCalendar>{children}</ClerkGoogleCalendar>;
}

/** Local test sign-in has Convex but no Clerk, so there is no Google account to connect. */
function TestGoogleCalendar({ children }: { children: ReactNode }) {
  const status = useQuery(api.googleCalendar.status);
  const value = useMemo<GoogleCalendar>(() => ({ ...unavailable, status }), [status]);
  return <GoogleCalendarContext.Provider value={value}>{children}</GoogleCalendarContext.Provider>;
}

function ClerkGoogleCalendar({ children }: { children: ReactNode }) {
  const { user, isLoaded } = useUser();
  const status = useQuery(api.googleCalendar.status);
  const prepareConnect = useMutation(api.googleCalendar.prepareConnect);
  const disconnectMutation = useMutation(api.googleCalendar.disconnect);
  const setEnabledMutation = useMutation(api.googleCalendar.setCalendarEnabled);
  const [syncing, setSyncing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const inFlight = useRef(false);
  const lastAttempt = useRef(0);

  const googleAccount = user?.externalAccounts.find((account) => account.provider === "google");
  const approved = new Set((googleAccount?.approvedScopes ?? "").split(/\s+/).filter(Boolean));
  const scopesGranted = GOOGLE_CALENDAR_SCOPES.every((scope) => approved.has(scope));
  const shouldSync = isLoaded && scopesGranted && status !== undefined && !status.disconnected;

  const syncNow = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    lastAttempt.current = Date.now();
    setSyncing(true);
    try {
      const res = await fetch("/api/google-calendar/sync", { method: "POST" });
      const body = (await res.json().catch(() => null)) as { status?: string; message?: string } | null;
      if (body?.status === "ok") setMessage(null);
      else if (body?.message) setMessage(body.message);
    } catch {
      setMessage("Google Calendar sync didn't finish. Beans will try again.");
    } finally {
      inFlight.current = false;
      setSyncing(false);
    }
  }, []);

  // Sync when the planner opens with Google connected, when the tab regains
  // focus, every 10 minutes while open, and shortly after an imported task
  // is edited. No background sync while Beans is closed.
  const opened = useRef(false);
  useEffect(() => {
    if (!shouldSync) return;
    if (!opened.current) {
      opened.current = true;
      void syncNow();
    }
    const onFocus = () => {
      if (document.visibilityState === "visible" && Date.now() - lastAttempt.current >= FOCUS_THROTTLE_MS) void syncNow();
    };
    let editTimer: ReturnType<typeof setTimeout> | undefined;
    const onEdit = () => {
      clearTimeout(editTimer);
      editTimer = setTimeout(() => void syncNow(), EDIT_DEBOUNCE_MS);
    };
    const interval = setInterval(() => void syncNow(), INTERVAL_MS);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener(GOOGLE_EDIT_EVENT, onEdit);
    return () => {
      clearTimeout(editTimer);
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener(GOOGLE_EDIT_EVENT, onEdit);
    };
  }, [shouldSync, syncNow]);

  const connect = useCallback(async () => {
    setMessage(null);
    try {
      // Clear any earlier Disconnect first, so coming back from Google syncs.
      await prepareConnect({});
      if (scopesGranted) {
        await syncNow();
        return;
      }
      if (!user) throw new Error("Sign in first, then connect Google Calendar.");
      const redirectUrl = `${window.location.origin}/sso-callback`;
      const additionalScopes = [...GOOGLE_CALENDAR_SCOPES];
      const account = googleAccount
        ? await googleAccount.reauthorize({ additionalScopes, redirectUrl })
        : await user.createExternalAccount({ strategy: "oauth_google", additionalScopes, redirectUrl });
      const url = account.verification?.externalVerificationRedirectURL;
      if (!url) throw new Error("Google sign-in didn't start. Try again in a minute.");
      window.location.href = url.href;
    } catch (e) {
      console.error(e);
      setMessage(e instanceof Error ? e.message : "Connecting Google Calendar didn't work. Try again in a minute.");
    }
  }, [googleAccount, prepareConnect, scopesGranted, syncNow, user]);

  const disconnect = useCallback(async () => {
    await disconnectMutation({});
    opened.current = false;
    setMessage("Disconnected. Your imported tasks stay in Beans as normal tasks.");
  }, [disconnectMutation]);

  const setCalendarEnabled = useCallback(
    async (calendarId: string, enabled: boolean) => {
      await setEnabledMutation({ calendarId, enabled });
      if (enabled) await syncNow();
    },
    [setEnabledMutation, syncNow],
  );

  const value = useMemo<GoogleCalendar>(
    () => ({
      available: true,
      status,
      scopesGranted,
      syncing,
      message,
      syncNow,
      connect,
      disconnect,
      setCalendarEnabled,
    }),
    [status, scopesGranted, syncing, message, syncNow, connect, disconnect, setCalendarEnabled],
  );
  return <GoogleCalendarContext.Provider value={value}>{children}</GoogleCalendarContext.Provider>;
}

export interface GoogleTaskOrigin {
  calendarName: string;
  htmlLink: string | null;
  location: string | null;
  meetUrl: string | null;
  organizer: string | null;
  allDay: boolean;
}

/** Origin details for an imported task. Convex backend only; call from a component that only renders there. */
export function useGoogleTaskOrigin(taskClientId: string): GoogleTaskOrigin | null | undefined {
  return useQuery(api.googleCalendar.taskOrigin, { taskClientId });
}
