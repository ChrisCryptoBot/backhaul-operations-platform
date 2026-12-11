import Link from "next/link";
import React from "react";
import { Pager } from "@/components/desk/pager";
import { EmptyState } from "@/components/desk/kit/states";
import { NoticeRows, ReadAllButton } from "@/components/desk/notifier";
import { PageHead } from "@/components/desk/ui";
import { NOTICE_KEEP_DAYS } from "@/lib/notify-prefs";
import { requirePage } from "@/server/tl/access";
import { listNotices, noticePerson } from "@/server/tl/notices";

export const metadata = { title: "Notifications · TrueLane" };

/** Everything this person has been told in the days they are kept (Alerts review Phase 3). The bell opens the newest of it; this is the rest. */
export default async function NotificationsPage({ searchParams }: { searchParams?: { page?: string } }) {
  await requirePage("read");
  const person = await noticePerson();
  const now = new Date();
  const list = person ? await listNotices(person, Number.parseInt(searchParams?.page ?? "1", 10) || 1, now) : { lines: [], total: 0, page: 1, pageSize: 100, unread: 0 };
  return (
    <>
      <PageHead title="Notifications" sub={`What you have been told in the last ${NOTICE_KEEP_DAYS} days.`}>
        <Link href="/settings?tab=notifications" className="tl-btn ghost">
          Choose what you are told
        </Link>
        <ReadAllButton />
      </PageHead>
      {list.lines.length === 0 ? (
        <EmptyState icon="bell" title="Nothing yet">What happens on your loads, drivers and messages from now on shows here.</EmptyState>
      ) : (
        <section className="tl-card nt-page">
          <NoticeRows lines={list.lines} now={now.getTime()} />
        </section>
      )}
      <Pager page={list.page} pageSize={list.pageSize} total={list.total} hrefFor={(n) => (n > 1 ? `/notifications?page=${n}` : "/notifications")} />
    </>
  );
}
