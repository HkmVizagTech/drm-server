"use client";

// Inside the Android app: when something DRM needs is switched off on the phone, a popup says which
// permission to turn on and does it in one tap - instead of a red error later, when something fails.
//
// Each row says what it is for and shows "On" or a Turn on button. If Android will no longer show its
// own question (the person said no twice), the button opens this app's settings page and says which
// setting to choose. The popup opens by itself once per visit to the app, can be put off with
// Later, and opens again whenever a screen asks for it (askForPermissions), for example when
// Check in cannot get the location.

import { useCallback, useEffect, useRef, useState } from "react";
import { OPEN_PERMISSIONS, startTracking, stopTracking, useGeofence } from "@/lib/auto-visits";
import { inApp, phone, type PhoneInfo, type VisitTrackingInfo } from "@/lib/phone-app";
import { Badge, Button, Modal } from "@/components/ui";
import { Icon, type IconName } from "@/components/icons";

const SEEN_KEY = "drm-permission-popup-seen";

interface Item {
  key: string;
  icon: IconName;
  title: string;
  why: string;
  /** What to choose on the phone's settings page, when Android no longer asks by itself. */
  how: string;
  ok: boolean;
  turnOn: () => Promise<void>;
}

export function PermissionPrompt() {
  const geofence = useGeofence();
  const [info, setInfo] = useState<PhoneInfo | null>(null);
  const [track, setTrack] = useState<VisitTrackingInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const autoOpened = useRef(false);

  const refresh = useCallback(async () => {
    const p = phone();
    if (!p) return;
    try {
      setInfo(await p.getInfo());
      setTrack(p.visitTrackingInfo ? await p.visitTrackingInfo() : null);
    } catch {
      // The phone could not say: show nothing rather than a wrong list.
    }
  }, []);

  useEffect(() => {
    if (inApp()) void refresh();
  }, [refresh]);

  // Back from the phone's settings page, or from Android's own question: look again.
  useEffect(() => {
    if (!inApp()) return;
    const again = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    return () => {
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("focus", again);
    };
  }, [refresh]);

  // A screen asked for the popup (Check in could not get the location).
  useEffect(() => {
    const show = () => {
      void refresh();
      setOpen(true);
    };
    window.addEventListener(OPEN_PERMISSIONS, show);
    return () => window.removeEventListener(OPEN_PERMISSIONS, show);
  }, [refresh]);

  // The temple is pinned and location is allowed all the time: start watching it. Unpinned: stop.
  useEffect(() => {
    if (!geofence || !inApp()) return;
    if (geofence.enabled) void startTracking(geofence).then((t) => t && setTrack(t));
    else void stopTracking();
  }, [geofence]);

  const p = phone();
  const perms = info?.permissions ?? {};
  const items: Item[] = [];

  if (geofence?.enabled && track && p?.requestLocationAccess) {
    items.push({
      key: "location",
      icon: "mapPin",
      title: "Location, all the time",
      why: "So DRM can start your visit when you leave the temple and end it when you come back, even when the app is closed. It does not run the GPS all day.",
      how: "Open Permissions, then Location, and choose “Allow all the time”.",
      ok: track.fine && track.background,
      turnOn: async () => {
        const after = await p.requestLocationAccess!();
        setTrack(after);
        if (after.fine && after.background) {
          if (geofence) void startTracking(geofence).then((t) => t && setTrack(t));
          return;
        }
        setHint("Open Permissions, then Location, and choose “Allow all the time”.");
        await p.openAppSettings();
      },
    });
  }
  if (info) {
    items.push({
      key: "calls",
      icon: "phone",
      title: "Calls",
      why: "So calls you make from DRM are saved against the right person.",
      how: "Open Permissions, then Phone, and allow it.",
      ok: !!(perms.call && perms.call_log && perms.phone_state),
      turnOn: async () => {
        const after = await p!.requestPermissions();
        setInfo(after);
        if (!(after.permissions?.call && after.permissions?.call_log && after.permissions?.phone_state)) {
          setHint("Open Permissions, then Phone, and allow it.");
          await p!.openAppSettings();
        }
      },
    });
    items.push({
      key: "recordings",
      icon: "mic",
      title: "Call recordings",
      why: "So the recording of each call is saved with it.",
      how: "Open Permissions, then Music and audio, and allow it.",
      ok: !!(perms.audio || perms.all_files),
      turnOn: async () => {
        const after = await p!.requestPermissions();
        setInfo(after);
        if (!(after.permissions?.audio || after.permissions?.all_files)) {
          setHint("Allow DRM to read audio files. If asked for “all files”, turn it on.");
          await p!.openAllFilesSettings();
        }
      },
    });
    if (perms.notify === false) {
      items.push({
        key: "notify",
        icon: "bell",
        title: "Notifications",
        why: "So reminders and the “who is calling” message can reach you.",
        how: "Open Notifications and switch them on.",
        ok: false,
        turnOn: async () => {
          const after = await p!.requestPermissions();
          setInfo(after);
          if (after.permissions?.notify === false) {
            setHint("Open Notifications and switch them on for DRM.");
            await p!.openAppSettings();
          }
        },
      });
    }
  }

  const todo = items.filter((i) => !i.ok);

  // Once per visit to the app, if anything is off.
  useEffect(() => {
    if (autoOpened.current || todo.length === 0) return;
    let seen = false;
    try {
      seen = sessionStorage.getItem(SEEN_KEY) === "1";
    } catch {
      // Private mode: it just asks again next time.
    }
    autoOpened.current = true;
    if (seen) return;
    setOpen(true);
    try {
      sessionStorage.setItem(SEEN_KEY, "1");
    } catch {
      // Nothing more to do.
    }
  }, [todo.length]);

  if (!inApp() || !open || items.length === 0) return null;

  async function run(it: Item) {
    setHint(null);
    setBusy(it.key);
    try {
      await it.turnOn();
    } catch {
      setHint(it.how);
      try {
        await phone()?.openAppSettings();
      } catch {
        // The settings page would not open; the hint above says what to do.
      }
    } finally {
      setBusy(null);
      void refresh();
    }
  }

  return (
    <Modal
      title={todo.length ? "Turn these on" : "All set"}
      onClose={() => setOpen(false)}
      footer={
        <Button onClick={() => setOpen(false)} variant={todo.length ? "secondary" : "primary"}>
          {todo.length ? "Later" : "Done"}
        </Button>
      }
    >
      <div className="space-y-3">
        <p className="text-[0.875rem] text-ink-soft">
          {todo.length
            ? "DRM needs a few things allowed on this phone. Tap Turn on and choose Allow."
            : "Everything DRM needs is on. Thank you!"}
        </p>
        <ul className="space-y-2.5">
          {items.map((it) => (
            <li key={it.key} className={`flex items-start gap-3 rounded-card border p-3 ${it.ok ? "border-line-soft bg-sunken/50" : "border-brand-200 bg-brand-50/60"}`}>
              <span className={`grid h-10 w-10 flex-none place-items-center rounded-full ${it.ok ? "bg-neutral-100 text-ink-muted" : "bg-brand-600 text-white"}`}>
                <Icon name={it.ok ? "check" : it.icon} size={20} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[0.9375rem] font-semibold text-ink">{it.title}</span>
                <span className="block text-[0.8125rem] leading-snug text-ink-muted">{it.why}</span>
                {!it.ok && (
                  <Button className="mt-2.5" loading={busy === it.key} onClick={() => void run(it)}>
                    Turn on
                  </Button>
                )}
              </span>
              {it.ok && <Badge tone="good">On</Badge>}
            </li>
          ))}
        </ul>
        {hint && (
          <p className="rounded-control bg-warn-wash px-3 py-2 text-[0.8125rem] text-amber-900" role="status">
            Your phone&rsquo;s settings page has opened. {hint}
          </p>
        )}
      </div>
    </Modal>
  );
}
