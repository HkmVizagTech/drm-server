"use client";

// The first screen anyone sees.
//
// It used to sit on #faf7f0 - a cream that appears in no token and nowhere
// else in the product - with grey labels and a flat green button, so the thing
// that introduced DRM looked like it belonged to a different application than
// DRM. It now uses the same surfaces, type and controls as every screen behind
// it.
//
// Two ways in. It opens on WhatsApp sign-in (devotees: a code sent to their WhatsApp); "or sign
// in with e-mail" underneath switches to e-mail and password, and back the same way. One page,
// no separate devotee address.

import { useEffect, useState, FormEvent } from "react";
import { useRouter } from "next/navigation";
import { homeFor, useAuth } from "@/lib/auth-context";
import { Alert, Button, Field, Input, SegmentedControl } from "@/components/ui";
import { BrandMark } from "@/components/brand-mark";
import { DevoteeSignIn } from "@/components/devotee/devotee-sign-in";

export default function LoginPage() {
  const { login, user, ready } = useAuth();
  const router = useRouter();

  // Already signed in - opening the app, or DRM's address with a login still
  // stored: straight on to work instead of asking for the password again.
  useEffect(() => {
    if (ready && user) router.replace(homeFor(user.role));
  }, [ready, user, router]);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [mode, setMode] = useState<"whatsapp" | "staff">("whatsapp");

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await login(email, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign in. Try again.");
    } finally {
      setLoading(false);
    }
  };

  // Checking who is signed in, or on the way in: no form to flash past.
  if (!ready || user) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-page px-4">
        <p className="text-sm text-ink-muted">Opening DRM…</p>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-[100dvh] items-center justify-center bg-page px-5 py-10">
      <div className="relative w-full max-w-sm">
        <div className="mb-8 text-center">
          <span className="mx-auto mb-4 block w-fit">
            <BrandMark className="h-20 w-20 shadow-raised" rounded="rounded-[22px]" />
          </span>
          <h1 className="text-[1.75rem] font-bold tracking-tight text-ink">HKM Vizag</h1>
          <p className="mt-1 text-[0.9375rem] text-ink-muted">Donor manager</p>
        </div>

        {/* Two ways in, as the iPhone shows a choice of two: a switch above the form. */}
        <div className="mb-4 flex justify-center">
          <SegmentedControl
            options={[
              { value: "whatsapp", label: "WhatsApp" },
              { value: "staff", label: "E-mail" },
            ]}
            value={mode}
            onChange={(v) => {
              setError("");
              setMode(v as typeof mode);
            }}
            className="w-full [&>button]:flex-1 [&>button]:justify-center"
          />
        </div>

        {mode === "whatsapp" ? (
          <DevoteeSignIn />
        ) : (
        <form
          onSubmit={handleSubmit}
          className="space-y-4 rounded-[20px] border border-line-soft bg-surface p-5 shadow-card sm:p-6"
        >
          {error && <Alert tone="danger">{error}</Alert>}

          <Field label="E-mail ID" htmlFor="login-email" required>
            <Input
              id="login-email"
              type="email"
              autoComplete="username"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              placeholder="admin@hkmvizag.org"
              invalid={!!error}
            />
          </Field>

          <Field label="Password" htmlFor="login-password" required>
            <Input
              id="login-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              placeholder="••••••••"
              invalid={!!error}
            />
          </Field>

          <Button type="submit" size="lg" block loading={loading} className="mt-1">
            {loading ? "Signing in…" : "Sign in"}
          </Button>
        </form>
        )}

        <p className="mt-6 text-center text-xs text-ink-faint">
          Hare Krishna Movement, Visakhapatnam
        </p>
      </div>
    </div>
  );
}
