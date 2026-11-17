"use client";

import Link from "next/link";
import { IconLogin, IconUserCircle } from "@tabler/icons-react";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useSessionUser } from "@/components/useSessionUser";

// Deliberately separate from BrowseToolbar's "My collection" button — that
// one only appears on the browse page and is easy to miss unless you
// already know to look for it. This is site-wide, so "how do I sign in"
// has an obvious answer from any page, not just after stumbling into a
// collection prompt.
//
// A client component on purpose: checking the session on the server made
// every page render per-request (and hit the database) — see useSessionUser.
export function SiteHeader() {
  const { ready, user } = useSessionUser();

  return (
    <header className="border-b px-4 py-3" style={{ borderColor: "var(--border)" }}>
      <div className="mx-auto flex w-full max-w-5xl items-center justify-between gap-3">
        <Link href="/" className="text-sm font-semibold">
          ToraShelf
        </Link>

        {/* Sized to fit one row on a phone: the sign-in slot fills in after the
            page loads, and if the row wrapped the whole page would jump down. */}
        <div className="flex items-center gap-3 sm:gap-4">
          <Link href="/recent" className="text-sm" style={{ color: "var(--text-secondary)" }}>
            <span className="sm:hidden">Recent</span>
            <span className="hidden sm:inline">Recently added</span>
          </Link>

          <Link href="/leaderboard" className="text-sm" style={{ color: "var(--text-secondary)" }}>
            Leaderboard
          </Link>

          <ThemeToggle />

          {!ready ? (
            <span className="inline-block h-[30px] w-[30px] sm:w-[84px]" aria-hidden="true" />
          ) : user ? (
            <Link
              href="/collection"
              aria-label="Your collection"
              className="inline-flex h-[30px] min-w-[30px] items-center justify-center gap-1.5 text-sm"
              style={{ color: "var(--text-secondary)" }}
            >
              <IconUserCircle size={18} />
              <span className="hidden max-w-[12rem] truncate sm:inline">{user.name || user.email}</span>
            </Link>
          ) : (
            <Link
              href="/signin"
              aria-label="Sign in"
              className="inline-flex h-[30px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[var(--radius)] px-2.5 text-sm font-medium sm:px-3"
              style={{ background: "var(--foreground)", color: "var(--background)" }}
            >
              <IconLogin size={15} />
              <span className="hidden min-[400px]:inline">Sign In</span>
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}
