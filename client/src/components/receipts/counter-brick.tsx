"use client";

// THE LIVE BRICK COUNTER.
//
// At an event the brick is printed on the spot and the donor walks away with it; the receipt is raised in
// DRM afterwards. Without this, that donation then showed up in "Bricks to print" and somebody had to search
// the donor and upload the brick's picture again. Here, straight after the receipt, the person at the counter
// takes a photo of the brick they just printed (or picks one), says whether it was already shared with the
// donor, and saves. The brick never enters the print queue.
//
// Skip it, and nothing changes: the brick waits in "Bricks to print" as an online donation does.

import { useRef, useState } from "react";
import { apiClient } from "@/lib/api";
import { readBase64, shrink } from "@/lib/brick-picture";
import { Alert, Button, Checkbox, Icon } from "@/components/ui";

/** What the server needs to find this donation. A receipt raised in DRM knows its id; a QR one, the site's. */
export interface CounterTarget {
  donationId?: string | null;
  externalRef?: string | null;
  site?: string;
  phone?: string;
}

/** The wall's own rule: a brick, square foot or Mandir nirmana seva of Rs 1,500 or more. */
export const WALL_MIN = 1500;
export const isWallSeva = (seva: string, amount: number) =>
  amount >= WALL_MIN && /brick|square|sq\.? ?f|sqft|mandir|mandhir/i.test(seva);

const MAX_BYTES = 5 * 1024 * 1024;

export function CounterBrick({ target }: { target: CounterTarget }) {
  const gallery = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [shared, setShared] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<null | { finished: boolean }>(null);

  async function pick(picked: File | undefined) {
    if (gallery.current) gallery.current.value = "";
    if (camera.current) camera.current.value = "";
    if (!picked) return;
    setError(null);
    if (!/^image\//.test(picked.type)) return setError("Choose a picture.");
    const small = await shrink(picked);
    if (!/^image\/(jpeg|png|webp)$/.test(small.type)) return setError("Use a JPG, PNG or WebP picture.");
    if (small.size > MAX_BYTES) return setError("That picture is over 5 MB. Use a smaller one.");
    setFile(small);
    setPreview((old) => {
      if (old) URL.revokeObjectURL(old);
      return URL.createObjectURL(small);
    });
  }

  async function save() {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const r = await apiClient.post<{ finished: boolean }>("/api/seva-wall/counter", {
        donation_id: target.donationId || undefined,
        external_ref: target.externalRef || undefined,
        site: target.site,
        phone: target.phone,
        mime: file.type,
        base64: await readBase64(file),
        shared,
      });
      setSaved({ finished: r.finished });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the brick. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (saved) {
    return (
      <Alert tone="good" className="mt-4 text-left">
        {saved.finished
          ? "Brick saved - it will not come to Bricks to print, and it is marked as sent to the donor."
          : "Brick saved - it will not come to Bricks to print. A caller will send the picture to the donor."}
      </Alert>
    );
  }

  return (
    <div className="mt-4 rounded-card border border-line-soft bg-sunken/60 p-3 text-left">
      <p className="text-sm font-semibold text-ink">Printed at the counter?</p>
      <p className="mt-0.5 text-xs text-ink-muted">Add a photo of the brick so it does not come back to Bricks to print.</p>

      <input ref={gallery} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />
      <input ref={camera} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => void pick(e.target.files?.[0])} />

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {preview && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt="The brick" className="h-16 w-16 flex-none rounded-control border border-line-soft object-cover" />
        )}
        <Button size="sm" variant={file ? "secondary" : "primary"} onClick={() => camera.current?.click()}>
          <Icon name="camera" size={15} className="mr-1.5" />
          {file ? "Take again" : "Take a photo"}
        </Button>
        <Button size="sm" variant="secondary" onClick={() => gallery.current?.click()}>
          <Icon name="image" size={15} className="mr-1.5" />
          From gallery
        </Button>
      </div>

      {file && (
        <div className="mt-3 flex flex-col items-start gap-3">
          <Checkbox checked={shared} onChange={setShared} label="Already shared with the donor on WhatsApp" />
          <Button size="sm" loading={busy} onClick={() => void save()}>
            Save brick
          </Button>
        </div>
      )}
      {error && (
        <Alert tone="danger" className="mt-3">
          {error}
        </Alert>
      )}
    </div>
  );
}
