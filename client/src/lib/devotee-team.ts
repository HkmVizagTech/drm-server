// Branches and visits: the shapes the API returns and the small helpers the check-in card and the
// branch screens share. Mirrors server/src/routes/devoteeVisits.ts and devoteeTeam.ts.

export interface Branch {
  code: string;
  name: string;
  /** Whether the branch's devotees may add brick records / raise receipts. */
  allow_bricks?: boolean;
  allow_receipts?: boolean;
  /** The temple's pin and radius: the Android app watches this circle for automatic check-in / check-out. */
  temple_lat?: number | null;
  temple_lng?: number | null;
  temple_radius_m?: number;
}

export interface Visit {
  id: string;
  branch: string;
  checked_in_at: string;
  in_lat: number | null;
  in_lng: number | null;
  in_accuracy: number | null;
  checked_out_at: string | null;
  out_lat: number | null;
  out_lng: number | null;
  out_accuracy: number | null;
  people_met: number;
  donations_amount: number;
  progress: string | null;
  /** Made by the app when the phone left and came back to the temple, not by tapping Check in. */
  auto?: boolean;
  /** An automatic visit that never came back: closed at the end of its day. */
  no_return?: boolean;
}

export interface TeamVisit extends Visit {
  devotee_id: string;
  devotee_name: string;
  phone: string;
}

export interface DevoteeDay {
  id: string;
  name: string;
  phone: string;
  branch: string;
  active: boolean;
  visits: number;
  seconds: number;
  people_met: number;
  donations: number;
  leads_added: number;
  receipts: number;
  receipt_amount: number;
  last_in: string | null;
  open_since: string | null;
  in_lat: number | null;
  in_lng: number | null;
}

export interface Overview {
  from: string;
  to: string;
  branch: string | null;
  totals: {
    devotees: number;
    active_devotees: number;
    checked_in_now: number;
    visits: number;
    seconds: number;
    people_met: number;
    donations: number;
    leads_added: number;
    receipt_amount: number;
  };
  devotees: DevoteeDay[];
}

export interface TeamDevotee {
  id: string;
  name: string;
  phone: string;
  code: string | null;
  email: string | null;
  branch: string;
  active: boolean;
  has_signed_in: boolean;
  /** The branch this devotee is admin of, if the admin made them one. */
  manages_branch?: string | null;
  leads: number;
  checked_in: boolean;
}

/** A devotee the admin made admin of a branch: signs in with their WhatsApp number. */
export interface DevoteeAdmin {
  id: string;
  name: string;
  phone: string;
  branch: string;
  manages_branch: string;
  active: boolean;
}

export interface BranchAdmin {
  id: string;
  name: string;
  email: string;
  branch: string;
  active: boolean;
}

/** "2h 05m", "48m", "under a minute". */
export function duration(seconds: number): string {
  const m = Math.floor(Math.max(0, seconds) / 60);
  if (m < 1) return seconds > 0 ? "under a minute" : "0m";
  const h = Math.floor(m / 60);
  return h ? `${h}h ${String(m % 60).padStart(2, "0")}m` : `${m}m`;
}

/** How long a visit lasted, or has lasted so far. */
export function visitSeconds(v: { checked_in_at: string; checked_out_at: string | null }, now = Date.now()): number {
  const end = v.checked_out_at ? new Date(v.checked_out_at).getTime() : now;
  return Math.max(0, Math.round((end - new Date(v.checked_in_at).getTime()) / 1000));
}

export const mapLink = (lat: number | null, lng: number | null): string | null =>
  lat == null || lng == null ? null : `https://www.google.com/maps?q=${lat},${lng}`;

export interface Here {
  lat: number;
  lng: number;
  accuracy: number;
}

/** Where the phone is now, or a plain sentence saying why it could not be found. */
export function whereAmI(): Promise<Here> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      return reject(new Error("This phone or browser cannot share its location."));
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      (e) =>
        reject(
          new Error(
            e.code === e.PERMISSION_DENIED
              ? "Location is blocked. Allow location for this site in your browser settings, then try again."
              : e.code === e.TIMEOUT
              ? "Finding your location took too long. Step outside or turn on GPS, then try again."
              : "We could not find your location. Turn on GPS and try again."
          )
        ),
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  });
}
