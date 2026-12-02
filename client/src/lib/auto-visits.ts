// Automatic visits, from the web page's side: where the temple is for this devotee's branch, and
// telling the Android app (1.1.0 and later) to watch that circle. A no-op in a browser and in an app
// built before it - those keep the Check in / Check out buttons only.

import { useEffect, useState } from "react";
import { apiClient } from "./api";
import { inApp, phone, type VisitTrackingInfo } from "./phone-app";

export interface Geofence {
  enabled: boolean;
  branch: string;
  lat: number | null;
  lng: number | null;
  radius_m: number;
  min_minutes: number;
}

/** Raised when something the app needs is off, so the permissions popup on the home screen opens. */
export const OPEN_PERMISSIONS = "drm:open-permissions";

export function askForPermissions(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OPEN_PERMISSIONS));
}

/** The temple's circle for this devotee's branch, only inside an app that can watch it; else null. */
export function useGeofence(): Geofence | null {
  const [g, setG] = useState<Geofence | null>(null);
  useEffect(() => {
    if (!inApp() || !phone()?.startVisitTracking) return;
    let live = true;
    apiClient
      .get<Geofence>("/api/devotee/visits/geofence")
      .then((r) => live && setG(r))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return g;
}

/** Put the circle on the phone, if location is allowed all the time. Returns the phone's state, or null. */
export async function startTracking(g: Geofence): Promise<VisitTrackingInfo | null> {
  const p = phone();
  if (!p?.startVisitTracking || !p.visitTrackingInfo || !g.enabled || g.lat == null || g.lng == null) return null;
  const now = await p.visitTrackingInfo();
  if (!now.fine || !now.background) return now;
  try {
    return await p.startVisitTracking({ lat: g.lat, lng: g.lng, radius: g.radius_m });
  } catch {
    return now;
  }
}

/** The temple was unpinned (or the devotee changed branch): stop watching. */
export async function stopTracking(): Promise<void> {
  try {
    await phone()?.stopVisitTracking?.();
  } catch {
    // Nothing was being watched.
  }
}
