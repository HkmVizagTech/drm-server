"use client";

// What a branch admin sees around the devotee screen: the temple's mark, their name, and Sign out. No
// sidebar and none of the admin polling - their account is refused those endpoints.

import Link from "next/link";
import type { ReactNode } from "react";
import { BrandMark } from "@/components/brand-mark";
import { Icon } from "@/components/icons";
import { Toaster } from "@/components/toast";
import { useAuth } from "@/lib/auth-context";

export function BranchShell({ children }: { children: ReactNode }) {
  const { user, logout } = useAuth();
  return (
    <div className="min-h-screen bg-page text-ink">
      <header className="sticky top-0 z-30 border-b border-line-soft bg-white/85 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1400px] items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <BrandMark />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-ink">HKM Vizag</p>
              <p className="truncate text-xs text-ink-muted">{user?.name}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
          {/* A devotee who also runs a branch moves between the two panels. */}
          {user?.role === "devotee" && (
            <Link
              href="/devotee/home"
              className="inline-flex h-9 items-center gap-1.5 rounded-full bg-brand-600 px-3 text-sm font-medium text-white transition-colors hover:bg-brand-700"
            >
              <Icon name="home" size={16} />
              My devotee app
            </Link>
          )}
          <button
            type="button"
            onClick={logout}
            aria-label="Sign out"
            className="inline-flex h-9 items-center gap-1.5 rounded-full bg-neutral-200/70 px-2.5 text-sm font-medium text-ink-soft transition-colors hover:bg-neutral-300/70 sm:px-3.5"
          >
            <Icon name="logout" size={17} />
            <span className="hidden sm:inline">Sign out</span>
          </button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-[1400px] px-4 pb-16 pt-5 sm:px-6 sm:pt-6">{children}</main>
      <Toaster />
    </div>
  );
}
