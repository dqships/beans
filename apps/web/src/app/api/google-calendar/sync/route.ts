import { auth } from "@clerk/nextjs/server";
import { syncGoogleCalendar, type SyncStatus } from "@/data/google-calendar-sync";

/**
 * Runs one Google Calendar sync for the signed-in person. The planner calls
 * this when it opens, regains focus, every 10 minutes while open, after an
 * imported task is edited, and from Sync now in Settings. There is no
 * background sync while Beans is closed. Plan: `docs/ideas/google-calendar.md`.
 *
 * `/api` already runs through Clerk in `proxy.ts`. Sample-data and local
 * test sign-in have no Clerk keys, so the route answers not-configured and
 * the planner simply doesn't call it there.
 */

const HTTP_STATUS: Record<SyncStatus, number> = {
  ok: 200,
  disconnected: 200,
  no_access: 200,
  no_planner: 200,
  needs_connect: 409,
  rate_limited: 429,
  not_configured: 501,
  google_error: 502,
};

export async function POST() {
  if (!process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY || !process.env.CLERK_SECRET_KEY) {
    return Response.json(
      { status: "not_configured", message: "Google Calendar needs Clerk sign-in, which isn't set up here." },
      { status: 501 },
    );
  }
  const { userId } = await auth();
  if (!userId) return Response.json({ status: "needs_connect", message: "Sign in to sync Google Calendar." }, { status: 401 });
  const summary = await syncGoogleCalendar(userId);
  return Response.json(summary, { status: HTTP_STATUS[summary.status] });
}
