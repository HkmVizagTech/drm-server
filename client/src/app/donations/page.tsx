"use client";

import { Fragment, useCallback, useEffect, useRef, useState, FormEvent } from "react";
import { useSessionState } from "@/lib/session-state";
import Link from "next/link";
import { apiClient, isAbort } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { clockTime, currency, dateTime, number, shortDate, titleCase } from "@/lib/format";
import { SourceCell, siteLabel } from "@/components/source";
import { ExportButton } from "@/components/export-button";
import { RaiseReceiptFlow } from "@/components/receipts/raise-receipt";
import { ManualReceiptDialog } from "@/components/receipts/receipt-form";
import {
  Alert,
  Badge,
  Button,
  buttonSecondary,
  EmptyState,
  Field,
  Icon,
  IconButton,
  Input,
  Modal,
  PageHeader,
  Pagination,
  SearchInput,
  SegmentedControl,
  Select,
  SkeletonRows,
  StatTile,
  TableShell,
  Tbody,
  Td,
  Th,
  Thead,
  Toolbar,
} from "@/components/ui";

interface Donation {
  id: string;
  person_id: string;
  amount: number;
  type: string;
  purpose: string;
  payment_mode: string;
  source: string;
  receipt_generated: boolean;
  receipt_number?: string | null;
  external_ref?: string | null;
  created_at: string;
  donor_name?: string;
  donor_phone?: string;
  /** The name this gift was made under, when the site sent one (a family can share one number). */
  given_name?: string | null;
  source_site?: string | null;
  /** The site of the caller's link that brought this donation, when there was one. Shown before source_site. */
  link_site?: string | null;
  source_page?: string | null;
  // Server-computed readable label: the real seva, or the page it came from
  // when the stored purpose is a content-free placeholder like
  // "Donate any other Amount". The raw purpose is still available above.
  display_purpose?: string | null;
  /** Given through the website's /donations pages: hidden normally, found by a search. */
  from_donations_page?: boolean;
  campaign?: string | null;
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  payment_ref?: string | null;
  receipt_issued_at?: string | null;
}

interface SourceOptions {
  sites: { site: string; count: number; total: number }[];
  pages: { site: string; page: string; count: number; total: number }[];
}

interface DonationsResponse {
  donations: Donation[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  filteredAmount: number;
}

// Purposes used by the "record a donation" form. The FILTER dropdown is
// populated from the data instead (see purposeOptions below) - donations synced
// from hkmsite2.0 carry free-text seva names, so a hardcoded list would fail to
// filter most real rows.
const purposes = ["annadan", "temple_maintenance", "festival", "general"];

/**
 * The named date windows the server resolves, in the order the office thinks
 * in. These values are exactly what GET /api/donations and both export routes
 * accept; the arithmetic behind each one lives in resolvePeriod() on the
 * server and is deliberately not repeated here.
 *
 * A FINANCIAL YEAR HERE IS THE INDIAN ONE, 1 April to 31 March. This temple
 * issues 80G receipts, so that is the only year its accountants and its donors
 * ever mean - which is why the calendar year is labelled as the calendar year
 * rather than left as "This year" for someone to mistake for the other one.
 */
const PERIODS = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "this_week", label: "This week" },
  { value: "last_7", label: "Last 7 days" },
  { value: "this_month", label: "This month" },
  { value: "last_month", label: "Last month" },
  { value: "this_quarter", label: "This quarter" },
  { value: "this_fy", label: "This financial year" },
  { value: "last_fy", label: "Last financial year" },
  { value: "this_year", label: "This year" },
  { value: "all", label: "All time" },
];

// The four the office reaches for without thinking: today's takings, the month
// being reconciled, and the two financial years every 80G question is about.
// The rest are one click further away in the dropdown beside them.
const QUICK_PERIODS = PERIODS.filter((p) =>
  ["today", "this_month", "this_fy", "last_fy"].includes(p.value)
);

// Mirrors GROUP_LABELS in server/src/utils/pageGroups.ts - shown when the list
// arrives filtered to a whole bucket from the Donation pages screen.
const GROUP_FILTER_LABELS: Record<string, string> = {
  donations: "Donations page",
  donate: "Seva campaigns",
  other: "Other pages",
  unattributed: "No page",
};

export default function DonationsPage() {
  const { user } = useAuth();
  const [data, setData] = useState<DonationsResponse | null>(null);
  const [purposeOptions, setPurposeOptions] = useState<{ purpose: string; count: number }[]>([]);
  const [sources, setSources] = useState<SourceOptions>({ sites: [], pages: [] });
  const [siteFilter, setSiteFilter] = useSessionState("donations:siteFilter", "");
  const [pageFilter, setPageFilter] = useSessionState("donations:pageFilter", "");
  // A whole bucket rather than one page: "donations" covers /donations and
  // everything nested under it, "donate" the seva campaign pages. Classified
  // server-side so this screen and the dashboard always agree.
  const [groupFilter, setGroupFilter] = useSessionState("donations:groupFilter", "");
  const [expanded, setExpanded] = useState<string | null>(null);

  // Deep links from the dashboard ("show me just /janmashtami") arrive with
  // site/page in the query string, so seed the filters from it on first load.
  //
  // Read from window.location rather than useSearchParams: this page is fully
  // client-rendered, and useSearchParams forces the whole route under a
  // Suspense boundary at build time or prerendering fails.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const qs = new URLSearchParams(window.location.search);
    const s = qs.get("site");
    const pg = qs.get("page");
    const grp = qs.get("group");
    if (s) setSiteFilter(s);
    if (pg) setPageFilter(pg);
    if (grp) setGroupFilter(grp);
    // First load only - re-running would fight the user's own dropdowns.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useSessionState("donations:search", "");
  const [debouncedSearch, setDebouncedSearch] = useSessionState("donations:debouncedSearch", "");
  const [purpose, setPurpose] = useSessionState("donations:purpose", "");
  const [receipt, setReceipt] = useSessionState("donations:receipt", "");
  const [fromDate, setFromDate] = useSessionState("donations:fromDate", "");
  const [toDate, setToDate] = useSessionState("donations:toDate", "");
  // Empty means no preset, which the server reads as an open window - the same
  // list this screen has always opened on.
  const [period, setPeriod] = useSessionState("donations:period", "");
  const [page, setPage] = useSessionState("donations:page", 1);
  const [showModal, setShowModal] = useState(false);
  const [showOffline, setShowOffline] = useState(false);
  // "Raise a receipt" asks how they paid first; the offline form is one answer.
  const [showRaise, setShowRaise] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => setPage(1), [debouncedSearch, purpose, receipt, period, fromDate, toDate, siteFilter, pageFilter, groupFilter]);
  // Changing site invalidates a page or group filter that belongs to the other
  // site. Skipped on the very first run: this effect and the deep-link seeding
  // effect both fire on mount, and without the guard this one would wipe the
  // filter the link had just set - the /pages links would all land on an
  // unfiltered list.
  const firstSiteRun = useRef(true);
  useEffect(() => {
    if (firstSiteRun.current) {
      firstSiteRun.current = false;
      return;
    }
    setPageFilter("");
    setGroupFilter("");
  }, [siteFilter]);

  /**
   * The filters, described once.
   *
   * The list request and the download both read this. A second builder for the
   * export drifts from this one the first time a filter is added to only one of
   * them, and the result is a spreadsheet that does not hold what the person
   * had on screen when they pressed Download - which the temple office then
   * reconciles against.
   */
  const filterParams = useCallback(() => {
    const params = new URLSearchParams({ page: String(page), limit: "25" });
    if (debouncedSearch) params.set("search", debouncedSearch);
    if (purpose) params.set("purpose", purpose);
    if (receipt) params.set("receipt_generated", receipt);
    // The preset rides in the same object as everything else, so the download
    // covers the period on screen rather than whatever the export route would
    // have defaulted to. The two are never both set - see choosePeriod below -
    // but the server would ignore this one if they were.
    if (period) params.set("period", period);
    if (fromDate) params.set("from_date", fromDate);
    if (toDate) params.set("to_date", toDate);
    if (siteFilter) params.set("source_site", siteFilter);
    if (pageFilter) params.set("source_page", pageFilter);
    if (groupFilter) params.set("group", groupFilter);
    return params;
  }, [page, debouncedSearch, purpose, receipt, period, fromDate, toDate, siteFilter, pageFilter, groupFilter]);

  /**
   * Picking a preset clears the custom range, and typing a custom date clears
   * the preset.
   *
   * AN EXPLICIT from_date/to_date BEATS period on the server (resolveDateWindow
   * in routes/donations.ts), so a screen holding both would show "This
   * financial year" selected while the list - and the file downloaded from it -
   * covered the two dates in the boxes instead. The office reconciles those
   * files against a bank statement and sends them to auditors, so a spreadsheet
   * whose period is not the one the person picked is wrong in somebody else's
   * hands. Only one of the two can be on screen at a time.
   */
  const choosePeriod = (next: string) => {
    setPeriod(next);
    // Not when the preset is being cleared: "no preset" while a range is typed
    // is the normal state of this control, and wiping the range there would
    // throw away dates nobody asked to lose.
    if (next) {
      setFromDate("");
      setToDate("");
    }
  };

  const chooseFrom = (value: string) => {
    setFromDate(value);
    if (value) setPeriod("");
  };

  const chooseTo = (value: string) => {
    setToDate(value);
    if (value) setPeriod("");
  };

  /**
   * Load the list, cancelling whatever load was already in flight.
   *
   * WHY THE ABORT MATTERS HERE
   * Typing in the search box fires a request every 300ms, and nothing
   * guarantees the answers come back in the order they were asked. Searching
   * "gi" -> "gir" -> "giri" could settle on the results for "gir" if that
   * query happened to be the slow one, because each .then() wrote into the
   * same state with no idea whether it was still the current question. The
   * screen then showed rows that matched nothing in the box, which reads as
   * data corruption rather than as a race.
   *
   * Aborting is better than the usual `cancelled` flag for this: the flag only
   * stops the write, while this also tears down the connection, so a fast
   * typist stops holding open six queries the server is still running.
   */
  const fetchDonations = useCallback(() => {
    const controller = new AbortController();
    setLoading(true);
    apiClient
      .get<DonationsResponse>(`/api/donations?${filterParams()}`, { signal: controller.signal })
      .then((d) => {
        setData(d);
        setLoadError(null);
      })
      // An empty table is what a failed request used to look like. The screen
      // said "no records" when the truth was "the server refused", or "the
      // server broke" - indistinguishable to anybody without DevTools open,
      // and the reason a permissions bug can sit unnoticed for weeks.
      //
      // A cancelled request is not one of those. It is this component throwing
      // away its own question, so it must not paint an error over the answer
      // to the question that replaced it.
      .catch((e) => {
        if (isAbort(e)) return;
        setLoadError(e instanceof Error ? e.message : "Could not load this list");
      })
      .finally(() => {
        // Equally: the superseded request must not clear the spinner that the
        // request replacing it just turned on, or the screen flashes "no
        // records" between every keystroke.
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [filterParams]);

  useEffect(fetchDonations, [fetchDonations]);

  useEffect(() => {
    apiClient
      .get<{ purpose: string; count: number }[]>("/api/donations/purposes")
      .then(setPurposeOptions)
      .catch(() => setPurposeOptions([]));
    apiClient
      .get<SourceOptions>("/api/donations/sources")
      .then(setSources)
      .catch(() => setSources({ sites: [], pages: [] }));
  }, []);

  const clearFilters = () => {
    setSearch("");
    setPurpose("");
    setReceipt("");
    setPeriod("");
    setFromDate("");
    setToDate("");
    setSiteFilter("");
    setPageFilter("");
    setGroupFilter("");
  };

  const donations = data?.donations ?? [];
  const activeFilters = [
    debouncedSearch,
    purpose,
    receipt,
    period,
    fromDate,
    toDate,
    siteFilter,
    pageFilter,
    groupFilter,
  ].filter(Boolean).length;
  const hasFilters = activeFilters > 0;
  const customRange = Boolean(fromDate || toDate);
  /**
   * What the list on screen covers, in words.
   *
   * A preset is NAMED rather than resolved into two dates. Working out what
   * "this financial year" means is resolvePeriod()'s job on the server, and a
   * second copy of that arithmetic here would eventually disagree with the file
   * people download - and a date range is the one claim about an export that
   * gets forwarded to an auditor without the screen it came from.
   */
  const windowLabel = customRange
    ? `${fromDate ? shortDate(fromDate) : "the first donation"} to ${toDate ? shortDate(toDate) : "today"}`
    : PERIODS.find((p) => p.value === period)?.label ?? "All time";
  // Only offer pages belonging to the selected site - a /janmashtami filter
  // combined with the annadan site returns nothing and looks broken.
  const visiblePages = siteFilter ? sources.pages.filter((p) => p.site === siteFilter) : sources.pages;
  // The two roles /api/donations/export lets through. A caller can read this
  // screen to answer "did my donor's money arrive", so without this check the
  // button would sit in their header and answer 403 every single time.
  const canExport = user?.role === "admin" || user?.role === "accountant";

  return (
    <div>
      <PageHeader
        eyebrow="Donors"
        title="Donations"
        subtitle={data ? `${number(data.total)} donations${hasFilters ? " matching your filters" : ""}` : undefined}
        actions={
          <>
            <Button icon="receipt" onClick={() => setShowRaise(true)}>
              Send Receipt
            </Button>
            {canExport && (
              <ExportButton
                path="/api/donations/export"
                params={filterParams()}
                filename="donations"
                // The period is named on the button itself: this file gets
                // emailed on, and by then nobody can see which dates were
                // selected when it was taken.
                hint={data ? `${number(data.total)} donations · ${windowLabel}` : undefined}
              />
            )}
            {/* Secondary on purpose: this one issues NO receipt. It used to be
                the green button, beside the one that did, and the two were
                told apart by the word "offline". */}
            {/* Not for callers: it writes a donation row with no receipt,
                which the server keeps closed to them. Send Receipt is open. */}
            {user?.role !== "caller" && (
              <Button variant="secondary" icon="plus" onClick={() => setShowModal(true)}>
                Add donation
              </Button>
            )}
          </>
        }
      />

      {loadError && <Alert tone="danger">{loadError}</Alert>}

      {/* The filtered sum is the number staff actually want when they slice by
          purpose or date - without it the page shows rows but never a total. */}
      {data && (
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4">
          {/* The period sits under the money, which is where the eye already
              is - the number and what it covers should never be read apart. */}
          <div className="col-span-2 sm:col-span-1">
          <StatTile
            label={hasFilters ? "Filtered total" : "All-time total"}
            value={currency(data.filteredAmount)}
            sub={`${number(data.total)} donations · ${windowLabel}`}
            accent="brand"
          />
          </div>
          <StatTile
            label="Average donation"
            value={currency(data.total ? data.filteredAmount / data.total : 0)}
          />
          <StatTile label="Showing" value={`Page ${number(data.page)} of ${number(data.totalPages)}`} sub={`${data.limit} per page`} />
        </div>
      )}

      <Toolbar collapseOnPhone onClear={clearFilters} activeCount={activeFilters}>
        <Field label="Search" htmlFor="donations-search" className="w-full flex-1 md:min-w-[15rem]">
          <SearchInput
            id="donations-search"
            value={search}
            onChange={setSearch}
            placeholder="Donor, phone or receipt no…"
          />
        </Field>
        {/* The date comes first and takes the whole row. Every question this
            screen is opened with starts with a period - the day's takings, the
            month being reconciled, the financial year on an 80G query - and
            everything below only narrows it. */}
        <div className="w-full">
          <div className="flex flex-wrap items-end gap-2.5">
            <Field label="Period">
              <div className="flex flex-wrap items-center gap-2">
                {/* A segmented control rather than buttons, because these show
                    which filter is on rather than offering an action. */}
                <div className="hidden lg:block">
                  <SegmentedControl
                    options={QUICK_PERIODS}
                    value={period}
                    onChange={choosePeriod}
                    size="sm"
                  />
                </div>
                <Select
                  value={period}
                  onChange={choosePeriod}
                  className="w-full min-w-[13rem] sm:w-auto"
                  ariaLabel="Date period"
                  options={[
                    // The empty value is both "no preset" and what a typed
                    // range leaves behind, so it says which of the two is in
                    // force - a dropdown reading "All time" over a list
                    // showing one week is the thing this screen must not do.
                    { value: "", label: customRange ? "Custom range" : "No preset" },
                    ...PERIODS,
                  ]}
                />
              </div>
            </Field>
            {/* A bare YYYY-MM-DD is what the server wants and what the date
                input gives, so these two never go near new Date() on the way
                out. */}
            <Field label="From" htmlFor="donations-from" className="w-[calc(50%-0.3rem)] sm:w-40">
              <Input
                id="donations-from"
                type="date"
                value={fromDate}
                onChange={(e) => chooseFrom(e.target.value)}
              />
            </Field>
            <Field label="To" htmlFor="donations-to" className="w-[calc(50%-0.3rem)] sm:w-40">
              <Input
                id="donations-to"
                type="date"
                value={toDate}
                onChange={(e) => chooseTo(e.target.value)}
              />
            </Field>
          </div>
          <p className="mt-1.5 hidden text-xs text-ink-faint md:block">
            A financial year here is the Indian one, 1 April to 31 March — the year an 80G receipt is counted
            in. Picking a preset clears the dates, and typing a date clears the preset: sent both, the server
            uses the dates and ignores the preset, so only one of the two is ever on screen.
          </p>
        </div>

        <Field label="Purpose" className="flex-1 min-w-[9rem]">
          <Select value={purpose} onChange={(v) => setPurpose(v)} ariaLabel="Purpose">
            <option value="">All purposes</option>
            {(purposeOptions.length ? purposeOptions : purposes.map((p) => ({ purpose: p, count: 0 }))).map((p) => (
              <option key={p.purpose} value={p.purpose}>
                {titleCase(p.purpose)}
                {p.count ? ` (${p.count})` : ""}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Receipt" className="flex-1 min-w-[9rem]">
          <Select value={receipt} onChange={(v) => setReceipt(v)} ariaLabel="Receipt status">
            <option value="">Any receipt status</option>
            <option value="true">Receipt issued</option>
            <option value="false">Receipt pending</option>
          </Select>
        </Field>
        <Field label="Site" className="flex-1 min-w-[9rem]">
          <Select value={siteFilter} onChange={(v) => setSiteFilter(v)} ariaLabel="Site">
            <option value="">All sites</option>
            {sources.sites.map((s) => (
              <option key={s.site} value={s.site}>
                {siteLabel(s.site)} ({s.count})
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Page" className="flex-1 min-w-[9rem]">
          <Select value={pageFilter} onChange={(v) => setPageFilter(v)} ariaLabel="Page">
            <option value="">All pages</option>
            {visiblePages.map((p) => (
              <option key={`${p.site}${p.page}`} value={p.page}>
                {p.page} ({p.count})
              </option>
            ))}
          </Select>
        </Field>
        {/* A group filter arrives from a link and has no dropdown of its own,
            so say so plainly - otherwise the list looks mysteriously short. */}
        {groupFilter && (
          <div className="flex w-full flex-wrap items-center gap-2 border-t border-line-soft pt-2.5">
            <span className="text-xs text-ink-muted">Showing only</span>
            <Badge tone="brand">{GROUP_FILTER_LABELS[groupFilter] ?? groupFilter}</Badge>
            <IconButton
              name="x"
              label="Remove group filter"
              size="xs"
              onClick={() => setGroupFilter("")}
            />
            <Link href="/pages" className="text-xs text-brand-700 hover:underline">
              Back to the breakdown
            </Link>
          </div>
        )}
      </Toolbar>

      <TableShell>
        <Thead>
          <Th>Donor</Th>
          <Th align="right">Amount</Th>
          <Th>Purpose</Th>
          <Th>Type</Th>
          <Th>Receipt</Th>
          <Th>Came from</Th>
          <Th align="right">Date</Th>
          <Th align="right"> </Th>
        </Thead>

        {loading && !data ? (
          <SkeletonRows rows={8} cols={8} />
        ) : (
          <Tbody>
            {donations.map((d) => (
              <Fragment key={d.id}>
                <tr
                  className={`cursor-pointer ${expanded === d.id ? "bg-brand-50" : ""}`}
                  onClick={() => setExpanded(expanded === d.id ? null : d.id)}
                >
                  <Td>
                    <Link
                      href={`/people/${d.person_id}`}
                      onClick={(e) => e.stopPropagation()}
                      className="font-medium text-ink hover:text-brand-700"
                    >
                      {d.donor_name || "—"}
                    </Link>
                    {givenAs(d) && <span className="block text-xs text-ink-muted">gave as {givenAs(d)}</span>}
                    {d.from_donations_page && <span className="block"><span className="mt-0.5 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">From /donations page</span></span>}
                    {d.donor_phone && (
                      <span className="block text-xs tabular-nums text-ink-muted">{d.donor_phone}</span>
                    )}
                  </Td>
                  <Td align="right" className="font-semibold tabular-nums text-ink">
                    {currency(d.amount)}
                  </Td>
                  <Td>{titleCase(d.display_purpose || d.purpose)}</Td>
                  <Td>
                    <Badge tone={d.type === "recurring" ? "good" : "neutral"}>{titleCase(d.type)}</Badge>
                  </Td>
                  <Td>
                    {d.receipt_generated ? (
                      <span className="text-xs tabular-nums text-ink-soft">{d.receipt_number || "Issued"}</span>
                    ) : (
                      <Badge tone="warn">Pending</Badge>
                    )}
                  </Td>
                  <Td>
                    <SourceCell site={d.link_site ?? d.source_site} page={d.source_page} campaign={d.campaign} />
                  </Td>
                  <Td align="right" className="whitespace-nowrap text-xs text-ink-muted">
                    {shortDate(d.created_at)}
                    {/* The hour matters here: the office reconciles this list
                        against a bank statement, and two donations from the
                        same donor on the same day are told apart by nothing
                        else. All times are IST. */}
                    <div className="text-ink-faint">{clockTime(d.created_at)}</div>
                  </Td>
                  <Td align="right">
                    <Icon
                      name="chevronRight"
                      size={15}
                      className={`inline-block text-ink-faint transition-transform ${
                        expanded === d.id ? "rotate-90" : ""
                      }`}
                    />
                  </Td>
                </tr>
                {expanded === d.id && (
                  <tr className="row-expand">
                    <td colSpan={8} className="border-y border-line-soft bg-sunken px-4 py-4">
                      <DonationDetail donation={d} onChanged={fetchDonations} />
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </Tbody>
        )}

        {!loading && donations.length === 0 && (
          <tbody>
            <tr>
              <td colSpan={8}>
                <EmptyState
                  icon="rupee"
                  title={hasFilters ? "No matching donations" : "No donations yet"}
                  message={
                    hasFilters
                      ? "Try another date or clear the filters."
                      : "Website donations show here."
                  }
                  action={
                    hasFilters ? (
                      <Button variant="secondary" icon="x" onClick={clearFilters}>
                        Clear filters
                      </Button>
                    ) : undefined
                  }
                />
              </td>
            </tr>
          </tbody>
        )}

        {data && (
          <tfoot>
            <tr>
              <td colSpan={8} className="p-0">
                <Pagination
                  page={data.page}
                  limit={data.limit}
                  total={data.total}
                  totalPages={data.totalPages}
                  onPage={setPage}
                  unit="donations"
                />
              </td>
            </tr>
          </tfoot>
        )}
      </TableShell>

      {showModal && <RecordDonationModal onClose={() => setShowModal(false)} onSaved={fetchDonations} />}
      {showRaise && (
        <RaiseReceiptFlow
          onClose={() => setShowRaise(false)}
          onOther={() => {
            setShowRaise(false);
            setShowOffline(true);
          }}
          onDone={fetchDonations}
        />
      )}
      {showOffline && (
        <ManualReceiptDialog onClose={() => setShowOffline(false)} onSaved={fetchDonations} />
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- detail */

// Named DetailField rather than Field: the shared Field is a labelled form
// control and this is a read-only dt/dd pair, and the filter row above now uses
// the shared one.
function DetailField({ label, value, mono = false }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-2xs font-medium uppercase tracking-wide text-ink-faint">{label}</dt>
      <dd className={`mt-0.5 truncate text-sm text-ink-soft ${mono ? "font-mono text-xs" : ""}`}>
        {value || <span className="text-ink-faint">—</span>}
      </dd>
    </div>
  );
}

// Expanded row: everything about one donation, plus the two actions staff actually
// need on it - download the real receipt PDF, and ask the originating site to
// re-send it on WhatsApp.
function DonationDetail({ donation, onChanged }: { donation: Donation; onChanged: () => void }) {
  const [busy, setBusy] = useState<"resend" | "download" | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "err"; text: string } | null>(null);

  // A donation keyed in here directly has no upstream record, so there is no
  // site receipt to fetch or resend - the buttons are hidden rather than
  // offered and then failing.
  const fromSite = Boolean(donation.external_ref);

  const resend = async () => {
    setBusy("resend");
    setMessage(null);
    try {
      const r = await apiClient.post<{ sentTo?: string; receiptNumber?: string; site?: string }>(
        `/api/donations/${donation.id}/resend-receipt`,
        {}
      );
      setMessage({
        tone: "ok",
        text: `Receipt ${r.receiptNumber ?? ""} re-sent${r.sentTo ? ` to ${r.sentTo}` : ""} via ${siteLabel(r.site)}.`,
      });
      onChanged();
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : "Could not resend the receipt." });
    } finally {
      setBusy(null);
    }
  };

  const download = async () => {
    setBusy("download");
    setMessage(null);
    try {
      const blob = await apiClient.getBlob(`/api/donations/${donation.id}/receipt-file`);
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank");
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (err) {
      setMessage({ tone: "err", text: err instanceof Error ? err.message : "Could not fetch the receipt." });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3 lg:grid-cols-5">
        <DetailField label="Donor" value={donation.donor_name} />
        {givenAs(donation) && <DetailField label="Name used" value={givenAs(donation)} />}
        <DetailField label="Phone" value={donation.donor_phone} />
        <DetailField label="Amount" value={currency(donation.amount)} />
        <DetailField label="Purpose" value={titleCase(donation.display_purpose || donation.purpose)} />
        {donation.display_purpose &&
          donation.display_purpose.toLowerCase() !== (donation.purpose ?? "").toLowerCase() && (
            /* The donor's site recorded something that describes the input box
               rather than the donation, so the label above shows the page instead.
               The original is kept visible - it is what that site still holds. */
            <DetailField label="As recorded on the site" value={donation.purpose} />
          )}
        <DetailField label="Type" value={titleCase(donation.type)} />

        <DetailField
          label="Came from"
          value={
            donation.link_site && donation.link_site !== donation.source_site
              ? `${siteLabel(donation.link_site)} (caller's link; receipt entered on ${siteLabel(donation.source_site)})`
              : siteLabel(donation.link_site ?? donation.source_site)
          }
        />
        <DetailField label="Page" value={donation.source_page} mono />
        <DetailField label="Campaign" value={donation.campaign} />
        <DetailField label="Payment mode" value={titleCase(donation.payment_mode)} />
        <DetailField
          label={
            donation.payment_mode === "cheque"
              ? "Cheque no."
              : donation.payment_mode === "upi" || donation.payment_mode === "bank"
              ? "UTR"
              : "Payment ref"
          }
          value={donation.payment_ref}
          mono
        />

        <DetailField label="Receipt no." value={donation.receipt_number} mono />
        <DetailField label="Receipt issued" value={donation.receipt_issued_at ? dateTime(donation.receipt_issued_at) : null} />
        <DetailField label="Received on" value={dateTime(donation.created_at)} />
        <DetailField label="UTM source" value={donation.utm_source} />
        <DetailField label="UTM campaign" value={donation.utm_campaign} />
      </dl>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        {/* A next/link anchor wearing the button class rather than LinkButton:
            LinkButton is a plain <a>, which would drop out of the client router
            and make opening a donor a full page load. */}
        <Link href={`/people/${donation.person_id}`} className={buttonSecondary}>
          Open donor
        </Link>
        {fromSite && donation.receipt_generated && (
          <>
            <Button
              variant="secondary"
              icon="download"
              onClick={download}
              disabled={busy !== null}
              loading={busy === "download"}
            >
              {busy === "download" ? "Fetching…" : "Download receipt"}
            </Button>
            <Button
              variant="whatsapp"
              icon="message"
              onClick={resend}
              disabled={busy !== null}
              loading={busy === "resend"}
            >
              {busy === "resend" ? "Sending…" : "Resend receipt on WhatsApp"}
            </Button>
          </>
        )}
        {fromSite && !donation.receipt_generated && (
          <span className="text-xs text-ink-muted">
            No receipt issued for this donation yet, so there is nothing to resend.
          </span>
        )}
        {!fromSite && (
          <span className="text-xs text-ink-muted">
            Recorded directly in DRM — receipts are issued by the donation sites, so there is none to resend.
          </span>
        )}
      </div>

      {message && (
        <Alert tone={message.tone === "ok" ? "good" : "danger"}>{message.text}</Alert>
      )}
    </div>
  );
}

function RecordDonationModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: "",
    phone: "",
    amount: "",
    type: "one-time",
    purpose: "general",
    payment_mode: "cash",
    source: "offline",
  });
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      // Find-or-create by phone: the same number always resolves to the same
      // person, so repeat donations stack onto one donor record rather than
      // creating a second "person" with the same phone.
      const lookup = await apiClient.get<{ found: boolean; person?: { id: string } }>(
        `/api/people/lookup?phone=${encodeURIComponent(form.phone)}`
      );
      let personId = lookup.person?.id;
      if (!personId) {
        const person = await apiClient.post<{ id: string }>("/api/people", {
          name: form.name,
          phone: form.phone,
          roles: ["donor"],
        });
        personId = person.id;
      }
      await apiClient.post("/api/donations", {
        person_id: personId,
        amount: Number(form.amount),
        type: form.type,
        purpose: form.purpose,
        payment_mode: form.payment_mode,
        source: form.source,
      });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to record donation");
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      title="Add donation (no receipt)"
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          {/* The footer sits outside the <form> element, so the submit button
              is tied back to it by id - otherwise it belongs to no form and
              pressing it does nothing at all. */}
          <Button type="submit" form="record-donation" loading={loading}>
            {loading ? "Saving…" : "Add to DRM"}
          </Button>
        </>
      }
    >
      <form id="record-donation" onSubmit={handleSubmit} className="space-y-4">
        <p className="text-sm text-ink-muted">No receipt is sent. To send one, use Send Receipt.</p>

        {error && <Alert tone="danger">{error}</Alert>}

        <Field label="Donor name" htmlFor="donation-name" required>
          <Input
            id="donation-name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            required
          />
        </Field>
        <Field label="Phone number" htmlFor="donation-phone" required>
          <Input
            id="donation-phone"
            value={form.phone}
            onChange={(e) => setForm({ ...form, phone: e.target.value })}
            required
          />
        </Field>
        <Field label="Amount (₹)" htmlFor="donation-amount" required>
          <Input
            id="donation-amount"
            type="number"
            step="0.01"
            min="0"
            value={form.amount}
            onChange={(e) => setForm({ ...form, amount: e.target.value })}
            required
          />
        </Field>

        <div className="grid grid-cols-2 gap-3">
          <Field label="Type">
            <Select
              value={form.type}
              onChange={(v) => setForm({ ...form, type: v })}
              ariaLabel="Donation type"
            >
              <option value="one-time">One-time</option>
              <option value="recurring">Recurring</option>
              <option value="in-kind">In-kind</option>
              <option value="event-sponsorship">Event sponsorship</option>
            </Select>
          </Field>
          <Field label="Purpose">
            <Select
              value={form.purpose}
              onChange={(v) => setForm({ ...form, purpose: v })}
              ariaLabel="Purpose"
            >
              {purposes.map((p) => (
                <option key={p} value={p}>
                  {titleCase(p)}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Payment mode">
            <Select
              value={form.payment_mode}
              onChange={(v) => setForm({ ...form, payment_mode: v })}
              ariaLabel="Payment mode"
            >
              <option value="cash">Cash</option>
              <option value="upi">UPI</option>
              <option value="card">Card</option>
              <option value="netbanking">Net banking</option>
              <option value="bank_transfer">Bank transfer</option>
            </Select>
          </Field>
          <Field label="Source">
            <Select
              value={form.source}
              onChange={(v) => setForm({ ...form, source: v })}
              ariaLabel="Source"
            >
              <option value="offline">Offline</option>
              <option value="website">Website</option>
              <option value="event">Event</option>
            </Select>
          </Field>
        </div>
      </form>
    </Modal>
  );
}

/** The name the gift was made under, when it is not the donor's profile name. */
function givenAs(d: { given_name?: string | null; donor_name?: string }): string | null {
  const g = (d.given_name ?? "").trim();
  const key = (n: string) => n.trim().replace(/\s+/g, " ").toLowerCase();
  return g && key(g) !== key(d.donor_name ?? "") ? g : null;
}
