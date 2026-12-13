"use client";

import { AuthenticateWithRedirectCallback } from "@clerk/nextjs";
import { authMode } from "@/data/auth-mode";
import styles from "../auth.module.css";

/**
 * Where Google sends the person back after they connect Google Calendar in
 * Settings. Clerk finishes the connection here, then the planner opens and
 * the first sync runs. Without Clerk sign-in there is nothing to finish.
 */
export default function SsoCallbackPage() {
  if (authMode !== "clerk") {
    return (
      <main className={styles.page}>
        <div className={styles.panel}>
          <p className={styles.lede}>Google Calendar needs Clerk sign-in, which isn&apos;t set up here.</p>
          <a className={styles.link} href="/app">
            Open Beans
          </a>
        </div>
      </main>
    );
  }
  return (
    <main className={styles.page}>
      <div className={styles.panel}>
        <p className={styles.lede}>Connecting Google Calendar…</p>
        <AuthenticateWithRedirectCallback signInFallbackRedirectUrl="/app" signUpFallbackRedirectUrl="/app" />
      </div>
    </main>
  );
}
