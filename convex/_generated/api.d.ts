/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as analytics from "../analytics.js";
import type * as billing from "../billing.js";
import type * as crons from "../crons.js";
import type * as googleCalendar from "../googleCalendar.js";
import type * as http from "../http.js";
import type * as lib from "../lib.js";
import type * as maintenance from "../maintenance.js";
import type * as mcp from "../mcp.js";
import type * as migrations from "../migrations.js";
import type * as planner from "../planner.js";
import type * as stripe from "../stripe.js";
import type * as validators from "../validators.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  analytics: typeof analytics;
  billing: typeof billing;
  crons: typeof crons;
  googleCalendar: typeof googleCalendar;
  http: typeof http;
  lib: typeof lib;
  maintenance: typeof maintenance;
  mcp: typeof mcp;
  migrations: typeof migrations;
  planner: typeof planner;
  stripe: typeof stripe;
  validators: typeof validators;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
