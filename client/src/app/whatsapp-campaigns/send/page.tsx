"use client";

// Bulk send: one approved WhatsApp template to a list of numbers, from DRM.
//
// The office picks the template, uploads the list (.xlsx or .csv), says which column is the mobile number and what
// goes in each {{n}}, attaches the template's picture, tries it on their own phones, and sends. Every message is
// kept as a campaign message, so the send shows on WhatsApp campaigns with its ticks, failures and Yes / No answers.

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { apiClient } from "@/lib/api";
import { dateTime, istToday, number } from "@/lib/format";
import { Alert, Badge, Button, Card, Field, Input, Modal, PageHeader, Select, Textarea } from "@/components/ui";
import { toast } from "@/components/toast";
import { downloadCsv } from "@/components/whatsapp/campaigns";
import { downloadSample } from "@/lib/spreadsheet";

interface Template { name: string; language: string; body: string; paramCount: number; header: "IMAGE" | "VIDEO" | "DOCUMENT" | null }
interface Sheet { name: string; headers: string[]; rows: string[][] }
interface Send {
  id: string; campaign_id: string; name: string; template_name: string; language: string; template_body: string | null;
  header_kind: string | null; status: "ready" | "scheduled" | "sending" | "paused" | "done" | "cancelled"; scheduled_at: string | null; ends_at?: string | null; note: string | null;
  created_at: string; created_by_name: string | null; started_at: string | null; finished_at: string | null;
  total: number; pending: number; sent: number; failed: number; errors?: { error: string; n: number }[];
}
interface Created { id: string; total: number; left_out: { invalid: number; duplicate: number; opted_out: number; do_not_call: number } }
type Var = { mode: "text"; text: string } | { mode: "col"; col: number };

const STATUS: Record<Send["status"], { label: string; tone: "neutral" | "good" | "warn" | "info" | "danger" | "brand" }> = {
  ready: { label: "Ready, not sent", tone: "info" },
  scheduled: { label: "Scheduled", tone: "info" },
  sending: { label: "Sending", tone: "brand" },
  paused: { label: "Paused", tone: "warn" },
  done: { label: "Finished", tone: "good" },
  cancelled: { label: "Stopped", tone: "neutral" },
};

const readBase64 = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(new Error("Could not read the file."));
    r.readAsDataURL(f);
  });

const fill = (body: string, params: string[]) => body.replace(/\{\{(\d+)\}\}/g, (m, n) => params[Number(n) - 1] || m);
const guess = (headers: string[], re: RegExp) => headers.findIndex((h) => re.test(h));

function Progress({ s }: { s: Send }) {
  const done = s.sent + s.failed;
  const pct = s.total ? Math.round((done / s.total) * 100) : 0;
  // Speed since the send started (a pause in between makes it read a little low); only once there is something to go on.
  const mins = s.status === "sending" && s.started_at ? (Date.now() - new Date(s.started_at).getTime()) / 60000 : 0;
  const perMin = mins >= 1 && done >= 20 ? Math.round(done / mins) : 0;
  const leftMin = perMin && s.pending ? Math.ceil(s.pending / perMin) : 0;
  const pace = perMin ? { perMin, left: leftMin >= 60 ? `${Math.floor(leftMin / 60)} h ${leftMin % 60} min` : `${leftMin} min` } : null;
  return (
    <div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-surface-sunken">
        <div className="h-full bg-brand transition-all" style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-1 text-xs text-ink-muted">
        {number(s.sent)} sent · {number(s.failed)} failed · {number(s.pending)} to go · of {number(s.total)}
        {pace && ` · about ${number(pace.perMin)} a minute, ${pace.left} left`}
      </p>
    </div>
  );
}

function SendRow({ s, onChange }: { s: Send; onChange: () => void }) {
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [detail, setDetail] = useState<Send | null>(null);
  // Tomorrow 6:00 am, India time, is the usual choice.
  const [when, setWhen] = useState(() => {
    const d = new Date(`${istToday()}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    return `${d.toISOString().slice(0, 10)}T06:00`;
  });
  const [endAt, setEndAt] = useState("");
  const saveEnd = async (clear = false) => {
    setBusy("end");
    try {
      await apiClient.post(`/api/wa-bulk/${s.id}/end-time`, { at: clear ? null : `${endAt}:00+05:30` });
      toast.success(clear ? "End time removed" : "End time saved", clear ? "" : "Nothing will go out after that time.");
      if (clear) setEndAt("");
      onChange();
    } catch (e) {
      toast.error("Could not save the end time", e instanceof Error ? e.message : "");
    } finally {
      setBusy("");
    }
  };
  const schedule = async () => {
    setBusy("schedule");
    try {
      await apiClient.post(`/api/wa-bulk/${s.id}/schedule`, { at: `${when}:00+05:30` });
      toast.success("Scheduled", "It will go out by itself at that time. You do not need to be here.");
      onChange();
    } catch (e) {
      toast.error("Could not schedule", e instanceof Error ? e.message : "");
    } finally {
      setBusy("");
    }
  };
  const act = async (what: "start" | "pause" | "cancel" | "unschedule") => {
    setBusy(what);
    try {
      await apiClient.post(`/api/wa-bulk/${s.id}/${what}`, {});
      if (what === "start") toast.success("Sending", `${number(s.pending || s.total)} messages are going out. You can leave this page.`);
      onChange();
    } catch (e) {
      toast.error("Could not do that", e instanceof Error ? e.message : "");
    } finally {
      setBusy("");
      setConfirm(false);
    }
  };
  const test = async () => {
    setTesting(true);
    try {
      const r = await apiClient.post<{ results: { phone: string; ok: boolean; error?: string }[] }>(`/api/wa-bulk/${s.id}/test`, { phones: testTo });
      const bad = r.results.filter((x) => !x.ok);
      if (bad.length) toast.error("Test not sent to every number", bad.map((x) => `${x.phone}: ${x.error}`).join("\n"));
      else toast.success("Test sent", `Check ${r.results.map((x) => x.phone).join(", ")} - it should arrive in a few seconds.`);
    } catch (e) {
      toast.error("Test not sent", e instanceof Error ? e.message : "");
    } finally {
      setTesting(false);
    }
  };
  useEffect(() => {
    if (s.failed) apiClient.get<Send>(`/api/wa-bulk/${s.id}`).then(setDetail).catch(() => undefined);
  }, [s.id, s.failed]);
  const st = STATUS[s.status];
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-semibold text-ink">{s.name}</p>
            <Badge tone={st.tone} dot>{st.label}</Badge>
          </div>
          <p className="mt-0.5 text-xs text-ink-muted">
            {s.template_name} · made {dateTime(s.created_at)}{s.created_by_name ? ` by ${s.created_by_name}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(s.sent > 0 || s.status === "done") && (
            <Link href={`/whatsapp-campaigns/${s.campaign_id}`} className="text-sm font-medium text-brand hover:underline">
              Ticks and Yes / No answers
            </Link>
          )}
          {s.status === "sending" && <Button size="sm" variant="secondary" loading={busy === "pause"} onClick={() => act("pause")}>Pause</Button>}
          {s.status === "paused" && <Button size="sm" loading={busy === "start"} onClick={() => act("start")}>Resume</Button>}
          {s.status === "scheduled" && <Button size="sm" variant="secondary" loading={busy === "unschedule"} onClick={() => act("unschedule")}>Change time</Button>}
          {["ready", "scheduled", "sending", "paused"].includes(s.status) && (
            <Button size="sm" variant="ghost" loading={busy === "cancel"} onClick={() => act("cancel")}>Stop for good</Button>
          )}
        </div>
      </div>
      {s.note && <Alert tone="warn" className="mt-3">{s.note}</Alert>}
      {s.status === "ready" ? (
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <div className="rounded-lg border border-line-soft p-3">
            <p className="text-sm font-medium text-ink">1. Try it on your own phone first</p>
            <div className="mt-2 flex gap-2">
              <Input value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="Mobile numbers, comma between" />
              <Button variant="secondary" loading={testing} disabled={!testTo.trim()} onClick={test}>Send test</Button>
            </div>
            <p className="mt-1 text-xs text-ink-muted">Uses the first person&apos;s details from the list. Up to 5 numbers.</p>
          </div>
          <div className="rounded-lg border border-line-soft p-3 md:col-span-2">
            <p className="text-sm font-medium text-ink">2. Send it by itself at a time you choose</p>
            <p className="mt-1 text-xs text-ink-muted">India time. The list, template and picture are kept now; it goes out at that time without anyone pressing anything.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="max-w-60" />
              <Button loading={busy === "schedule"} disabled={!when} onClick={schedule}>Schedule for {number(s.total)} people</Button>
            </div>
          </div>
          <div className="rounded-lg border border-line-soft p-3 md:col-span-2">
            <p className="text-sm font-medium text-ink">Stop sending after (optional)</p>
            <p className="mt-1 text-xs text-ink-muted">India time. Use this for an invitation or reminder: once the event starts, no one is sent it, even if the list is not finished.</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Input type="datetime-local" value={endAt} onChange={(e) => setEndAt(e.target.value)} className="max-w-60" />
              <Button variant="secondary" loading={busy === "end"} disabled={!endAt} onClick={() => saveEnd()}>Save end time</Button>
              {s.ends_at && <Button variant="ghost" onClick={() => saveEnd(true)}>Remove</Button>}
            </div>
            {s.ends_at && <p className="mt-1 text-xs text-ink">Nothing goes out after <b>{dateTime(s.ends_at)}</b>.</p>}
          </div>
          <div className="rounded-lg border border-line-soft p-3 md:col-span-2">
            <p className="text-sm font-medium text-ink">Or send to everyone now</p>
            <p className="mt-1 text-xs text-ink-muted">{number(s.total)} people. It keeps going if you close this page.</p>
            <Button className="mt-2" onClick={() => setConfirm(true)}>Send to {number(s.total)} people</Button>
          </div>
        </div>
      ) : s.status === "scheduled" ? (
        <Alert tone="info" className="mt-3">
          Goes out by itself on <b>{s.scheduled_at ? dateTime(s.scheduled_at) : ""}</b> to {number(s.total)} people. Nobody needs to be here. If the server is down for more than
          2 hours past that time, it is held instead of sent late.
        </Alert>
      ) : (
        <div className="mt-3">
          {s.ends_at && ["sending", "paused"].includes(s.status) && <p className="mb-2 text-xs text-ink-muted">Stops by itself at {dateTime(s.ends_at)}; anyone not reached by then is not sent to.</p>}
          <Progress s={s} />
        </div>
      )}
      {detail?.errors && detail.errors.length > 0 && (
        <div className="mt-3 text-xs text-ink-muted">
          <p className="font-medium text-ink">Why messages failed</p>
          <ul className="mt-1 space-y-0.5">
            {detail.errors.map((e) => <li key={e.error}>{number(e.n)} · {e.error}</li>)}
          </ul>
          <button
            className="mt-1 font-medium text-brand hover:underline"
            onClick={() => downloadCsv(`/api/wa-bulk/${s.id}/failed.csv`, `${s.name} - failed ${istToday()}.csv`).catch(() => toast.error("Download failed"))}
          >
            Download the failed numbers
          </button>
        </div>
      )}
      {confirm && (
        <Modal
          title={`Send to ${number(s.total)} people?`}
          onClose={() => setConfirm(false)}
          footer={
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setConfirm(false)}>Not yet</Button>
              <Button loading={busy === "start"} onClick={() => act("start")}>Yes, send now</Button>
            </div>
          }
        >
          <p className="text-sm text-ink">
            <b>{s.template_name}</b> goes to {number(s.total)} WhatsApp numbers. A message that has gone cannot be taken back.
          </p>
          {s.template_body && <p className="mt-3 whitespace-pre-wrap rounded-lg bg-surface-sunken p-3 text-sm text-ink">{s.template_body}</p>}
        </Modal>
      )}
    </Card>
  );
}

export default function BulkSendPage() {
  const [sends, setSends] = useState<Send[] | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [error, setError] = useState("");

  const [name, setName] = useState("");
  const [tplKey, setTplKey] = useState("");
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [fileName, setFileName] = useState("");
  const [sheetIx, setSheetIx] = useState(0);
  const [phoneCol, setPhoneCol] = useState(-1);
  const [altCol, setAltCol] = useState(-1);
  const [nameCol, setNameCol] = useState(-1);
  const [pasted, setPasted] = useState("");
  const [vars, setVars] = useState<Var[]>([]);
  const [pic, setPic] = useState<File | null>(null);
  const [picUrl, setPicUrl] = useState("");
  const [busy, setBusy] = useState("");
  const [created, setCreated] = useState<Created | null>(null);

  const load = useCallback(() => {
    apiClient.get<{ sends: Send[] }>("/api/wa-bulk").then((r) => setSends(r.sends)).catch((e) => setError(e instanceof Error ? e.message : "Could not load."));
  }, []);
  const loadTemplates = useCallback((refresh = false) => {
    apiClient.get<{ templates: Template[] }>(`/api/wa-chat/templates${refresh ? "?refresh=1" : ""}`).then((r) => setTemplates(r.templates)).catch(() => setTemplates([]));
  }, []);
  useEffect(() => { load(); loadTemplates(); }, [load, loadTemplates]);
  // While anything is going out, keep the numbers moving.
  useEffect(() => {
    if (!sends?.some((s) => s.status === "sending" || s.status === "scheduled")) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [sends, load]);

  const tpl = templates.find((t) => `${t.name}|${t.language}` === tplKey) ?? null;
  const chooseTemplate = (key: string) => {
    setTplKey(key);
    const t = templates.find((x) => `${x.name}|${x.language}` === key);
    setVars(Array.from({ length: t?.paramCount ?? 0 }, () => ({ mode: "text", text: "" }) as Var));
  };
  const choosePic = (f: File | null) => {
    if (picUrl) URL.revokeObjectURL(picUrl);
    setPic(f);
    setPicUrl(f ? URL.createObjectURL(f) : "");
  };

  const sheet = sheets?.[sheetIx] ?? null;
  const recipients = useMemo(() => {
    const out: { phone: string; name: string | null; params: string[] }[] = [];
    const param = (row: string[] | null) => vars.map((v) => (v.mode === "text" ? v.text : row ? String(row[v.col] ?? "") : ""));
    if (sheet && phoneCol >= 0) {
      for (const row of sheet.rows) {
        const main = String(row[phoneCol] ?? "").replace(/\D/g, "");
        const alt = altCol >= 0 ? String(row[altCol] ?? "").replace(/\D/g, "") : "";
        const phone = main.length >= 10 ? main : alt;
        if (!phone) continue;
        out.push({ phone, name: nameCol >= 0 ? String(row[nameCol] ?? "").trim() || null : null, params: param(row) });
      }
    }
    for (const n of pasted.split(/[\s,;]+/)) if (n.replace(/\D/g, "").length >= 10) out.push({ phone: n, name: null, params: param(null) });
    return out;
  }, [sheet, phoneCol, altCol, nameCol, pasted, vars]);

  const pickFile = async (f: File | undefined) => {
    if (!f) return;
    setBusy("parse");
    setError("");
    try {
      const r = await apiClient.post<{ sheets: Sheet[] }>("/api/wa-bulk/parse", { base64: await readBase64(f), filename: f.name });
      setSheets(r.sheets);
      setFileName(f.name);
      setSheetIx(0);
      const h = r.sheets[0].headers;
      setPhoneCol(guess(h, /^(mobile|phone|whatsapp|contact)(\s*(no|number|num))?\.?$/i) >= 0 ? guess(h, /^(mobile|phone|whatsapp|contact)(\s*(no|number|num))?\.?$/i) : guess(h, /mobile|phone/i));
      setAltCol(guess(h, /alt(ernate)?/i));
      setNameCol(guess(h, /^(donor\s*)?name$/i));
      // A file made from the sample: "Variable 1" fills {{1}}, and so on.
      setVars((vs) => vs.map((v, i) => {
        const c = h.findIndex((x) => new RegExp(`^variable\\s*${i + 1}\\b`, "i").test(String(x).trim()));
        return c >= 0 ? ({ mode: "col", col: c } as Var) : v;
      }));
      if (!name) setName(f.name.replace(/\.[^.]+$/, ""));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read that file.");
    } finally {
      setBusy("");
    }
  };

  const ready = !!tpl && !!name.trim() && recipients.length > 0 && (!tpl.header || !!pic) && vars.every((v) => (v.mode === "text" ? v.text.trim() : v.col >= 0));
  const create = async () => {
    if (!tpl) return;
    setBusy("create");
    setError("");
    try {
      const r = await apiClient.post<Created>("/api/wa-bulk", {
        name: name.trim(), template: tpl.name, language: tpl.language, recipients,
        file: pic ? { base64: await readBase64(pic), mime: pic.type || "image/jpeg", filename: pic.name } : null,
      });
      setCreated(r);
      setSheets(null); setPasted(""); choosePic(null); setTplKey(""); setVars([]); setName(""); setFileName("");
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not make the send.");
    } finally {
      setBusy("");
    }
  };

  // The sample file: the columns the chosen template needs, with two example rows to copy.
  const downloadTemplateSample = () => {
    const n = tpl?.paramCount ?? 0;
    const head = ["Mobile", "Name", ...Array.from({ length: n }, (_, i) => `Variable ${i + 1}`)];
    const row = (num: string, who: string) => [num, who, ...Array.from({ length: n }, (_, i) => `Value for {{${i + 1}}}`)];
    downloadSample(`bulk-send-sample${tpl ? ` - ${tpl.name}` : ""}.csv`, [head, row("98XXXXXXXX", "Example name 1"), row("98XXXXXXXX", "Example name 2")]);
  };
  const colOptions = (sheet?.headers ?? []).map((h, i) => ({ value: String(i), label: h || `Column ${i + 1}` }));
  const sample = recipients[0];

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="WhatsApp"
        title="Bulk send"
        subtitle="Send an approved WhatsApp template to a list. Each send then shows on WhatsApp campaigns with delivered, read, failed and the Yes / No answers."
        actions={<Link href="/whatsapp-campaigns" className="text-sm font-medium text-brand hover:underline">All campaigns</Link>}
      />
      {error && <Alert tone="danger" onDismiss={() => setError("")}>{error}</Alert>}

      {created && (
        <Alert tone="good" onDismiss={() => setCreated(null)} title={`Ready: ${number(created.total)} people`}>
          Nothing is sent yet - try it on your phone, then press Send below.
          {(() => {
            const l = created.left_out;
            const parts = [
              l.duplicate && `${number(l.duplicate)} repeated numbers`,
              l.invalid && `${number(l.invalid)} without a usable number or details`,
              l.opted_out && `${number(l.opted_out)} who asked for no WhatsApp messages`,
              l.do_not_call && `${number(l.do_not_call)} marked do-not-call`,
            ].filter(Boolean);
            return parts.length ? ` Left out: ${parts.join(", ")}.` : "";
          })()}
        </Alert>
      )}

      {sends && sends.length > 0 && (
        <div className="space-y-3">
          {sends.map((s) => <SendRow key={s.id} s={s} onChange={load} />)}
        </div>
      )}

      <Card>
        <h2 className="text-lg font-semibold text-ink">New send</h2>
        <div className="mt-4 grid gap-4 md:grid-cols-2">
          <Field label="Template" hint="Only templates WhatsApp has approved. Made one just now? Press Refresh.">
            <div className="flex gap-2">
              <Select
                value={tplKey}
                onChange={chooseTemplate}
                placeholder="Choose a template"
                options={templates.map((t) => ({ value: `${t.name}|${t.language}`, label: t.name, hint: `${t.language}${t.header ? ` · ${t.header.toLowerCase()} at the top` : ""}${t.paramCount ? ` · ${t.paramCount} blank${t.paramCount > 1 ? "s" : ""}` : ""}` }))}
              />
              <Button variant="secondary" onClick={() => loadTemplates(true)}>Refresh</Button>
            </div>
          </Field>
          <Field label="Name of this send" hint="Shown on WhatsApp campaigns.">
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Laksha Deepotsavam - VSKP donors" />
          </Field>
        </div>

        <div className="mt-5 grid gap-4 md:grid-cols-2">
          <Field label="The list (.xlsx or .csv)" hint={fileName ? `${fileName}: ${number(sheet?.rows.length ?? 0)} rows` : "One row per person. Columns: Mobile, Name, then Variable 1, Variable 2... for the template's {{1}}, {{2}}."}>
            <Input type="file" accept=".xlsx,.xls,.csv" onChange={(e) => pickFile(e.target.files?.[0])} disabled={busy === "parse"} />
            <button type="button" onClick={downloadTemplateSample} className="mt-1.5 text-sm font-medium text-brand hover:underline">
              Download the sample file{tpl ? ` for ${tpl.name}` : ""}
            </button>
          </Field>
          <Field label="Or paste numbers" hint="Any spacing or commas.">
            <Textarea rows={2} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="9876543210, 9123456789" />
          </Field>
        </div>
        {sheets && (
          <div className="mt-4 grid gap-4 md:grid-cols-4">
            {sheets.length > 1 && (
              <Field label="Sheet">
                <Select value={String(sheetIx)} onChange={(v) => setSheetIx(Number(v))} options={sheets.map((s, i) => ({ value: String(i), label: `${s.name} (${number(s.rows.length)})` }))} />
              </Field>
            )}
            <Field label="Mobile number column" required>
              <Select value={phoneCol >= 0 ? String(phoneCol) : ""} onChange={(v) => setPhoneCol(Number(v))} options={colOptions} placeholder="Choose" />
            </Field>
            <Field label="If that is empty, use" hint="Optional">
              <Select value={altCol >= 0 ? String(altCol) : "-1"} onChange={(v) => setAltCol(Number(v))} options={[{ value: "-1", label: "Nothing" }, ...colOptions]} />
            </Field>
            <Field label="Name column" hint="Optional - names the chat in DRM">
              <Select value={nameCol >= 0 ? String(nameCol) : "-1"} onChange={(v) => setNameCol(Number(v))} options={[{ value: "-1", label: "None" }, ...colOptions]} />
            </Field>
          </div>
        )}

        {tpl && vars.length > 0 && (
          <div className="mt-5">
            <p className="text-sm font-medium text-ink">Fill the blanks</p>
            <div className="mt-2 grid gap-3 md:grid-cols-2">
              {vars.map((v, i) => (
                <Field key={i} label={`{{${i + 1}}}`}>
                  <div className="flex gap-2">
                    <Select
                      value={v.mode === "text" ? "text" : String(v.col)}
                      onChange={(x) => setVars((all) => all.map((o, j) => (j !== i ? o : x === "text" ? { mode: "text", text: "" } : { mode: "col", col: Number(x) })))}
                      options={[{ value: "text", label: "Same for everyone" }, ...colOptions.map((c) => ({ ...c, label: `From column: ${c.label}` }))]}
                    />
                    {v.mode === "text" && (
                      <Input value={v.text} onChange={(e) => setVars((all) => all.map((o, j) => (j === i ? { mode: "text", text: e.target.value } : o)))} placeholder="e.g. 5th" />
                    )}
                  </div>
                </Field>
              ))}
            </div>
          </div>
        )}

        {tpl?.header && (
          <div className="mt-5">
            <Field label={`The ${tpl.header.toLowerCase()} at the top`} required hint="Every message carries it.">
              <Input type="file" accept={tpl.header === "IMAGE" ? "image/jpeg,image/png" : tpl.header === "VIDEO" ? "video/mp4" : ".pdf"} onChange={(e) => choosePic(e.target.files?.[0] ?? null)} />
            </Field>
          </div>
        )}

        {tpl && (
          <div className="mt-5">
            <p className="text-sm font-medium text-ink">What {sample?.name || "the first person"} will get</p>
            <div className="mt-2 max-w-sm rounded-xl bg-[#e7f7dc] p-2 text-sm text-ink shadow-sm">
              {picUrl && tpl.header === "IMAGE" && (
                // eslint-disable-next-line @next/next/no-img-element -- a local preview of the file being attached
                <img src={picUrl} alt="" className="mb-2 w-full rounded-lg" />
              )}
              <p className="whitespace-pre-wrap px-1">{fill(tpl.body, sample?.params ?? vars.map((v) => (v.mode === "text" ? v.text : "")))}</p>
            </div>
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center gap-3 border-t border-line-soft pt-4">
          <Button disabled={!ready} loading={busy === "create"} onClick={create}>
            Check the list{recipients.length ? ` (${number(recipients.length)} rows)` : ""}
          </Button>
          <p className="text-xs text-ink-muted">
            Nothing is sent yet. DRM removes repeated numbers and anyone who asked for no WhatsApp messages or is marked do-not-call, then lets you test it.
          </p>
        </div>
      </Card>
    </div>
  );
}
