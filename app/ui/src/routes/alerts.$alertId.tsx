// Alert page: live per-channel counters from the SSE stream, and who could not be reached.
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useId, useRef, useState } from "react";
import {
  AlertDetail,
  AlertProgress,
  UnreachablePage,
  type ProgressCounts,
} from "../../../../contracts/alerts.ts";
import { api, problemOf } from "../api.ts";
import type { AreaMultiPolygon } from "../area.ts";
import { ResidentMap } from "../components/ResidentMap.tsx";
import { CHANNEL_LABEL, COUNTERS } from "../labels.ts";
import { announcement, attemptsDone, finished, percent, statusText } from "../progress.ts";

export const Route = createFileRoute("/alerts/$alertId")({
  head: () => ({ meta: [{ title: "Alert progress · Alert fan-out" }] }),
  component: AlertPage,
});

/** Centre of the synthetic town (adapters/db/seed.ts DEFAULT_BBOX), until the area is loaded. */
const TOWN_CENTER: [number, number] = [4.475, 51.03];

/** Minimum time between two live-region updates while counters move. */
const ANNOUNCE_EVERY_MS = 5_000;
const PAGE_SIZE = 25;

function AlertPage() {
  const { alertId } = Route.useParams();
  const [progress, setProgress] = useState<AlertProgress | undefined>();
  const [streamError, setStreamError] = useState<string | undefined>();
  const [live, setLive] = useState("");
  const lastAnnounce = useRef(0);
  const finalAnnounced = useRef(false);

  useEffect(() => {
    let closed = false;
    const client = api();
    // A 404 closes an EventSource without saying why: ask the JSON endpoint first.
    void client.alerts[":id"].progress
      .$get({ param: { id: alertId } })
      .then(async (res) => {
        if (!closed && res.status !== 200) setStreamError((await problemOf(res)).error);
      })
      .catch((e: unknown) => {
        if (!closed) setStreamError(`Could not reach the API: ${String(e)}`);
      });
    const es = new EventSource(
      client.alerts[":id"].progress.stream.$url({ param: { id: alertId } }),
    );
    es.addEventListener("progress", (e) => {
      const parsed = AlertProgress.safeParse(JSON.parse((e as MessageEvent<string>).data));
      if (parsed.success) setProgress(parsed.data);
    });
    es.addEventListener("open", () => setStreamError(undefined));
    es.addEventListener("error", () => {
      if (closed) return;
      setStreamError(
        (existing) =>
          existing ??
          (es.readyState === EventSource.CONNECTING
            ? "Live updates paused. Reconnecting…"
            : "Live updates stopped. Reload the page to reconnect."),
      );
    });
    return () => {
      closed = true;
      es.close();
    };
  }, [alertId]);

  const [area, setArea] = useState<AreaMultiPolygon | undefined>();
  useEffect(() => {
    let closed = false;
    void api()
      .alerts[":id"].$get({ param: { id: alertId } })
      .then(async (res) => {
        if (res.status !== 200) return;
        const parsed = AlertDetail.safeParse(await res.json());
        if (!closed && parsed.success) setArea(parsed.data.area);
      })
      .catch(() => {
        // The progress request above reports an unreachable API.
      });
    return () => {
      closed = true;
    };
  }, [alertId]);

  useEffect(() => {
    if (progress === undefined) return;
    const done = attemptsDone(progress);
    const now = Date.now();
    if (
      (done && !finalAnnounced.current) ||
      (!done && now - lastAnnounce.current >= ANNOUNCE_EVERY_MS)
    ) {
      lastAnnounce.current = now;
      finalAnnounced.current = done;
      setLive(announcement(progress));
    }
  }, [progress]);

  const done = progress !== undefined && attemptsDone(progress);
  return (
    <div className="alert-page">
      <h1>Alert progress</h1>
      <p className="alert-id">
        Alert ID: <code>{alertId}</code>
      </p>
      {streamError && (
        <p className="problem" role="alert">
          {streamError}
        </p>
      )}
      <p className="status" data-status={done ? "attempts-done" : "running"}>
        {statusText(progress)}
      </p>
      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {live}
      </div>
      {progress && <Counters progress={progress} />}
      <AreaMap area={area} />
      {/* Reload the list whenever the number of failed or unknown deliveries changes. */}
      <Unreachable
        alertId={alertId}
        refreshKey={
          progress
            ? `${progress.totals.failed}:${progress.totals.unknown}:${progress.totals.outcomeFailed}`
            : ""
        }
      />
    </div>
  );
}

function AreaMap({ area }: { area: AreaMultiPolygon | undefined }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId}>Affected area</h2>
      <ResidentMap
        area={area}
        center={TOWN_CENTER}
        zoom={12.5}
        fitArea
        label="Map of synthetic residents and the affected area"
      />
    </section>
  );
}

function Counters({ progress }: { progress: AlertProgress }) {
  const captionId = useId();
  const rows: { id: string; label: string; counts: ProgressCounts }[] = [
    ...progress.channels.map((c) => ({
      id: c.channel,
      label: CHANNEL_LABEL[c.channel],
      counts: c,
    })),
    { id: "total", label: "All channels", counts: progress.totals },
  ];
  return (
    <section aria-labelledby={captionId}>
      <h2 id={captionId}>Delivery progress by channel</h2>
      <ul className="bars">
        {rows.map((r) => {
          const labelId = `${captionId}-${r.id}`;
          const n = finished(r.counts);
          return (
            <li key={r.id}>
              <span id={labelId}>
                {r.label}: {n} of {r.counts.total} attempts finished ({percent(n, r.counts.total)}%)
              </span>
              <progress
                aria-labelledby={labelId}
                max={Math.max(r.counts.total, 1)}
                value={r.counts.total === 0 ? 0 : n}
                data-channel={r.id}
              />
            </li>
          );
        })}
      </ul>
      <div className="table-wrap">
        <table className="counters">
          <caption>
            Attempt states (left) and provider receipt outcomes (right). &ldquo;Unknown&rdquo; means
            the provider may have accepted the message without confirming it; only a delivery
            receipt resolves it.
          </caption>
          <thead>
            <tr>
              <th scope="col">Channel</th>
              {COUNTERS.map((c) => (
                <th scope="col" key={c.key}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} data-channel={r.id}>
                <th scope="row">{r.label}</th>
                {COUNTERS.map((c) => (
                  <td key={c.key} data-counter={c.key}>
                    {r.counts[c.key]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** `refreshKey` changes whenever failed, unknown or failed-receipt counts change. */
function Unreachable({ alertId, refreshKey }: { alertId: string; refreshKey: string }) {
  const headingId = useId();
  /** `after` cursor of every page up to the current one. */
  const [cursors, setCursors] = useState<number[]>([0]);
  /** Bumped by Refresh. */
  const [nonce, setNonce] = useState(0);
  /** The last answer, with the cursor and refresh token it was loaded for. */
  const [result, setResult] = useState<
    { for: number; token: string; page: UnreachablePage | undefined; error?: string } | undefined
  >();
  const after = cursors.at(-1) ?? 0;
  const token = `${refreshKey}:${nonce}`;
  const loading = result === undefined || result.for !== after || result.token !== token;
  const page = result?.page;
  const error = result?.error;

  useEffect(() => {
    let current = true;
    const done = (r: { page: UnreachablePage } | { error: string }) => {
      if (!current) return;
      setResult((prev) =>
        "page" in r
          ? { for: after, token, page: r.page }
          : { for: after, token, page: prev?.page, error: r.error },
      );
    };
    api()
      .alerts[":id"].unreachable.$get({
        param: { id: alertId },
        query: { after: String(after), limit: String(PAGE_SIZE) },
      })
      .then(async (res) => {
        if (res.status === 200) done({ page: UnreachablePage.parse(await res.json()) });
        else done({ error: (await problemOf(res)).error });
      })
      .catch((e: unknown) => done({ error: `Could not reach the API: ${String(e)}` }));
    return () => {
      current = false;
    };
  }, [alertId, after, token]);

  const refresh = () => {
    setCursors([0]);
    setNonce((n) => n + 1);
  };
  const nextAfter = page?.nextAfter ?? null;
  return (
    <section
      className="unreachable-list"
      aria-labelledby={headingId}
      aria-busy={loading}
      data-cursor={after}
      data-loaded-for={result?.for}
    >
      <h2 id={headingId}>Unreachable deliveries</h2>
      <p className="hint">
        Deliveries that failed, remain unknown after the final attempt, or got a failed receipt from
        the provider ({PAGE_SIZE} per page).
      </p>
      {error && (
        <p className="problem" role="alert">
          {error}
        </p>
      )}
      <div className="pager">
        <button type="button" onClick={refresh}>
          Refresh
        </button>
        <button
          type="button"
          onClick={() => setCursors((c) => c.slice(0, -1))}
          disabled={cursors.length === 1 || loading}
        >
          Previous page
        </button>
        <span className="page-no" aria-live="polite">
          Page {cursors.length}
        </span>
        <button
          type="button"
          onClick={() => nextAfter !== null && setCursors((c) => [...c, nextAfter])}
          disabled={nextAfter === null || loading}
        >
          Next page
        </button>
      </div>
      {page && page.items.length === 0 && cursors.length === 1 ? (
        <p className="empty">No unreachable deliveries so far.</p>
      ) : (
        <div className="table-wrap">
          <table className="unreachable">
            <thead>
              <tr>
                <th scope="col">Delivery ID</th>
                <th scope="col">Resident ID</th>
                <th scope="col">Address</th>
                <th scope="col">Channel</th>
                <th scope="col">Status</th>
                <th scope="col">Attempts</th>
                <th scope="col">Receipt</th>
              </tr>
            </thead>
            <tbody>
              {page?.items.map((i) => (
                <tr key={i.deliveryId} data-delivery-id={i.deliveryId}>
                  <td>{i.deliveryId}</td>
                  <td data-field="residentId">{i.residentId}</td>
                  <td>{i.address}</td>
                  <td data-field="channel">{i.channel}</td>
                  <td data-field="attemptState">{i.attemptState}</td>
                  <td>{i.attemptNo}</td>
                  <td data-field="outcomeState" data-value={i.outcomeState ?? undefined}>
                    {i.outcomeState ?? "none"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
