import Link from "next/link";

import { SessionBar } from "./session-bar";

export function AppHeader({ current }: { current: "board" | "riders" }) {
  const link = (href: string, label: string, active: boolean) => (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={
        active
          ? "font-medium text-slate-900 underline underline-offset-4"
          : "text-slate-600 hover:text-slate-900"
      }
    >
      {label}
    </Link>
  );

  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold">Boda Dispatch</h1>
        <nav className="mt-1 flex gap-4 text-sm" aria-label="Main">
          {link("/", "Board", current === "board")}
          {link("/riders", "Riders", current === "riders")}
        </nav>
      </div>
      <SessionBar />
    </header>
  );
}
