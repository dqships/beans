import type { PageConfig } from "next";
import { ProductShot } from "@/marketing/art";
import { googleCalendarBody } from "@/marketing/google-calendar";
import styles from "@/marketing/google-calendar.module.css";
import { MarkdownBody } from "@/marketing/markdown-body";
import { publicPages } from "@/marketing/pages";
import { ProsePage } from "@/marketing/prose";

export const config: PageConfig = { unstable_runtimeJS: false };

export default function GoogleCalendar() {
  return (
    <ProsePage page={publicPages.googleCalendar} title="Your Google Calendar events, as Beans tasks">
      <ProductShot
        name="timebox"
        width={560}
        height={700}
        shown={544}
        alt="The Beans Timebox, with tasks placed on a beanstalk of hours"
        className={styles.shot}
      />
      <MarkdownBody source={googleCalendarBody} />
    </ProsePage>
  );
}
