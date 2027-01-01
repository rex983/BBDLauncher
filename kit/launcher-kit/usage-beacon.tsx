"use client";

import { useEffect, useRef, useState } from "react";

// Render <UsageBeacon /> once in the signed-in layout. It does two things with
// one request, /api/launcher-usage (see usage.ts):
//
// - Active minutes: while the tab is visible and the person did something in
//   the last 5 minutes, it pings once a minute. No page views, no clicks, no
//   content: just "was active this minute".
// - The lock: a 401 means the session ended (clocked out, signed out). Pages
//   that work entirely in the browser would otherwise stay usable, so this
//   covers the page. Nothing underneath is lost: once they've clocked in from
//   the button's new tab, the cover lifts and they carry on.

const MINUTE = 60_000;
const IDLE_AFTER = 5 * MINUTE;
const LOCKED_RETRY = 5_000;

export function UsageBeacon() {
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    let lastActive = Date.now();
    let lastMove = 0;
    const active = () => {
      lastActive = Date.now();
    };
    const move = () => {
      const now = Date.now();
      if (now - lastMove > 5_000) lastMove = lastActive = now;
    };
    const ping = async () => {
      if (document.visibilityState !== "visible") return;
      if (!locked && Date.now() - lastActive > IDLE_AFTER) return;
      try {
        // Apps whose proxy sends signed-out requests to /login answer with a
        // redirect; "manual" keeps it from being followed to the launcher.
        const res = await fetch("/api/launcher-usage", { method: "POST", keepalive: true, redirect: "manual" });
        const ended = res.status === 401 || res.type === "opaqueredirect";
        // Shown inside another site: signing in from a new tab can't reach this
        // frame, so reload and let the app's own sign-in take over.
        if (ended && window.parent !== window) window.location.reload();
        else if (ended) setLocked(true);
        else if (res.ok) setLocked(false);
      } catch {
        // Offline or a blip: leave things as they are.
      }
    };

    const events = ["pointerdown", "keydown", "wheel", "scroll", "focus"] as const;
    for (const e of events) window.addEventListener(e, active, { passive: true, capture: true });
    window.addEventListener("pointermove", move, { passive: true });
    if (locked) document.addEventListener("visibilitychange", ping);
    const first = window.setTimeout(ping, 5_000);
    const timer = window.setInterval(ping, locked ? LOCKED_RETRY : MINUTE);

    return () => {
      for (const e of events) window.removeEventListener(e, active, { capture: true });
      window.removeEventListener("pointermove", move);
      document.removeEventListener("visibilitychange", ping);
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [locked]);

  return locked ? <SessionEnded /> : null;
}

// A modal <dialog>: the browser itself keeps clicks and the keyboard out of
// the page underneath, and it sits above the app's own dialogs.
function SessionEnded() {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const signIn = () => {
    const here = window.location.pathname + window.location.search;
    window.open(`/login?callbackUrl=${encodeURIComponent(here)}`, "_blank", "noopener");
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby="launcher-session-ended"
      onCancel={(e) => e.preventDefault()}
      // Chrome closes on a second Escape whatever onCancel says.
      onClose={() => ref.current?.showModal()}
      className="m-auto w-full max-w-sm rounded-xl border border-border bg-card p-8 text-center text-card-foreground shadow-lg backdrop:bg-background/90 backdrop:backdrop-blur-md"
    >
      <h2 id="launcher-session-ended" className="text-xl font-semibold">
        You&rsquo;re clocked out
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        Or your sign-in has ended. Clock in on the launcher, then come back to this tab: the page is still here as you
        left it.
      </p>
      <button
        type="button"
        onClick={signIn}
        className="mt-6 w-full rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        Go to the launcher
      </button>
    </dialog>
  );
}
