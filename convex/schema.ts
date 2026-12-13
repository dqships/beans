import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  attachmentFields,
  labelFields,
  listFields,
  seriesFields,
  settingsFields,
  subtaskFields,
  taskFields,
  templateFields,
  timeEntryFields,
} from "./validators";

/**
 * Every table is scoped by `userId` (the Clerk user id, see `stableUserId`) and
 * keyed by `clientId`, the id the client made. `updatedAt` and `deletedAt`
 * are kept for offline sync later.
 */
const owned = { userId: v.string(), clientId: v.string() };

export default defineSchema({
  tasks: defineTable({ ...owned, ...taskFields })
    .index("by_user_client", ["userId", "clientId"])
    .index("by_user_date", ["userId", "date"])
    .index("by_user_deleted", ["userId", "deletedAt"])
    .index("by_user_series_date", ["userId", "seriesId", "seriesDate"])
    .searchIndex("search_title", { searchField: "title", filterFields: ["userId"] }),
  subtasks: defineTable({ ...owned, ...subtaskFields })
    .index("by_user_client", ["userId", "clientId"])
    .index("by_user_task", ["userId", "taskId"]),
  lists: defineTable({ ...owned, ...listFields }).index("by_user_client", ["userId", "clientId"]),
  labels: defineTable({ ...owned, ...labelFields }).index("by_user_client", ["userId", "clientId"]),
  templates: defineTable({ ...owned, ...templateFields }).index("by_user_client", ["userId", "clientId"]),
  recurringSeries: defineTable({ ...owned, ...seriesFields }).index("by_user_client", ["userId", "clientId"]),
  timeEntries: defineTable({ ...owned, ...timeEntryFields })
    .index("by_user_client", ["userId", "clientId"])
    .index("by_user_started", ["userId", "startedAt"]),
  attachments: defineTable({ ...owned, ...attachmentFields })
    .index("by_user_client", ["userId", "clientId"])
    .index("by_user_task", ["userId", "taskId"]),
  userSettings: defineTable({
    userId: v.string(),
    ...settingsFields,
    /** When the user first planned a day, for the `activated` event. Server only: `toSettings` leaves it out. */
    activatedAt: v.optional(v.number()),
    /** The user's local day (`YYYY-MM-DD`) of the last `day_planned` event, so it fires once a day. Server only too. */
    lastDayPlannedOn: v.optional(v.string()),
  })
    .index("by_user", ["userId"])
    .index("by_last_rollover", ["lastRollover"]),
  /** One row per user: their Stripe customer and newest subscription, kept current by the Stripe webhook. */
  billing: defineTable({
    userId: v.string(),
    customerId: v.union(v.string(), v.null()),
    subscriptionId: v.union(v.string(), v.null()),
    status: v.union(v.string(), v.null()),
    priceId: v.union(v.string(), v.null()),
    trialEnd: v.union(v.number(), v.null()),
    periodEnd: v.union(v.number(), v.null()),
    cancelAtPeriodEnd: v.boolean(),
    /** A launch offer on the subscription: its percent off and when it ends. */
    discountPercent: v.optional(v.union(v.number(), v.null())),
    discountEnd: v.optional(v.union(v.number(), v.null())),
    /** Set by the first subscription, so the free trial is given once. */
    trialUsed: v.boolean(),
    /** When the no-card free days end. Set once, so they're given once. */
    passEnd: v.optional(v.union(v.number(), v.null())),
    /** When the first paid invoice arrived, so the `paid` event fires once. */
    paidAt: v.optional(v.number()),
    /** Subscriptions whose end was reported, so `subscription_cancelled` fires once each. */
    cancelledSubscriptions: v.optional(v.array(v.string())),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_customer", ["customerId"]),
  /** AI apps that have used the MCP server for this user. `revokedAt` is set by Disconnect in Settings and cleared by Reconnect. */
  mcpConnections: defineTable({
    userId: v.string(),
    /** The OAuth client id, often the URL of the app's client metadata document. */
    clientId: v.string(),
    name: v.string(),
    firstUsedAt: v.number(),
    lastUsedAt: v.number(),
    revokedAt: v.union(v.number(), v.null()),
  }).index("by_user_client", ["userId", "clientId"]),
  /**
   * One row per user per Google calendar they can see. `enabled` calendars
   * import; the primary starts enabled and the rest wait for a toggle in
   * Settings. Plan: `docs/ideas/google-calendar.md`.
   */
  googleCalendars: defineTable({
    userId: v.string(),
    calendarId: v.string(),
    name: v.string(),
    color: v.union(v.string(), v.null()),
    primary: v.boolean(),
    enabled: v.boolean(),
    lastSyncedAt: v.union(v.number(), v.null()),
    lastError: v.union(v.string(), v.null()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_calendar", ["userId", "calendarId"]),
  /**
   * One row per imported Google event occurrence, linking it to its Beans
   * task. The `synced*` fields are the last values both sides agreed on, so
   * sync can tell which side changed. A tombstone means the person trashed
   * the task in Beans and sync must not bring it back. No Google tokens are
   * stored anywhere in Convex; Clerk holds them.
   */
  googleEventLinks: defineTable({
    userId: v.string(),
    calendarId: v.string(),
    eventId: v.string(),
    recurringEventId: v.union(v.string(), v.null()),
    originalStart: v.union(v.string(), v.null()),
    taskClientId: v.string(),
    etag: v.union(v.string(), v.null()),
    googleUpdated: v.union(v.number(), v.null()),
    syncedHash: v.string(),
    syncedTitle: v.string(),
    syncedNotes: v.string(),
    syncedDate: v.union(v.string(), v.null()),
    syncedStart: v.union(v.string(), v.null()),
    syncedEstimate: v.union(v.number(), v.null()),
    syncedDueDate: v.union(v.string(), v.null()),
    allDay: v.boolean(),
    durationMinutes: v.union(v.number(), v.null()),
    durationDays: v.union(v.number(), v.null()),
    dirty: v.boolean(),
    tombstone: v.boolean(),
    htmlLink: v.union(v.string(), v.null()),
    location: v.union(v.string(), v.null()),
    meetUrl: v.union(v.string(), v.null()),
    organizer: v.union(v.string(), v.null()),
    lastError: v.union(v.string(), v.null()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_user_event", ["userId", "calendarId", "eventId"])
    .index("by_user_task", ["userId", "taskClientId"]),
  /**
   * One row per user who has connected or disconnected Google Calendar.
   * `disconnectedAt` stops the planner syncing on open after Disconnect,
   * even though Google access may still be granted in Clerk.
   */
  googleCalendarState: defineTable({
    userId: v.string(),
    disconnectedAt: v.union(v.number(), v.null()),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),
  /** One row per user: MCP calls this minute and changes today (UTC), for the rate limits. */
  mcpUsage: defineTable({
    userId: v.string(),
    /** Minutes since the epoch. */
    minute: v.number(),
    calls: v.number(),
    day: v.string(),
    changes: v.number(),
  }).index("by_user", ["userId"]),
});
