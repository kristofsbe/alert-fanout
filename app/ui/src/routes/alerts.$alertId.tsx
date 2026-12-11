// draft: needs Gemini pass
// Alert page: live per-channel counters from the SSE stream, and who could not be reached.
import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AlertProgress,
  UnreachablePage,
  type ProgressCounts,
} from "../../../../contracts/alerts.ts";
import { api, problemOf } from "../api.ts";
import { CHANNEL_LABEL, COUNTERS } from "../labels.ts";
import { announcement, attemptsDone, finished, percent, statusText } from "../progress.ts";

export const Route = createFileRoute("/alerts/$alertId")({
  head: () => ({ meta: [{ title: "Alert progress · Alert fan-out" }] }),
  component: AlertPage,
});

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
        if (!closed) setStreamError(`The API could not be reached: ${String(e)}`);
      });
    const es = new EventSource(
      client.alerts[":id"].progress.stream.$url({ param: { id: alertId } }),
    );
    es.addEventListener("progress", (e) => {
      const parsed = AlertProgress.safeParse(JSON.parse((e as MessageEvent<string>).data));
      if (parsed.success) setProgress(parsed.data);
    });
    es.addEventListener("open", () => setStreamError(undefined));
    return () => {
      closed = true;
      es.close();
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
        Alert <code>{alertId}</code>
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
      {/* Reload the list whenever the number of failed or unknown deliveries changes. */}
      <Unreachable
        alertId={alertId}
        refreshKey={progress ? progress.totals.failed + progress.totals.unknown : 0}
      />
    </div>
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
      <h2 id={captionId}>Deliveries per channel</h2>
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
            Attempt states, then outcomes reported by the providers' delivery receipts. Unknown: the
            provider may have accepted the message; only a receipt resolves it.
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

function Unreachable({ alertId, refreshKey }: { alertId: string; refreshKey: number }) {
  const headingId = useId();
  /** `after` cursor of every page up to the current one. */
  const [cursors, setCursors] = useState<number[]>([0]);
  const [page, setPage] = useState<UnreachablePage | undefined>();
  /** The `after` cursor the shown page was loaded for. */
  const [loadedFor, setLoadedFor] = useState<number | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const after = cursors.at(-1) ?? 0;

  const load = useCallback(
    async (from: number) => {
      setLoading(true);
      try {
        const res = await api().alerts[":id"].unreachable.$get({
          param: { id: alertId },
          query: { after: String(from), limit: String(PAGE_SIZE) },
        });
        if (res.status !== 200) {
          setError((await problemOf(res)).error);
          return;
        }
        setPage(UnreachablePage.parse(await res.json()));
        setLoadedFor(from);
        setError(undefined);
      } catch (e) {
        setError(`The API could not be reached: ${String(e)}`);
      } finally {
        setLoading(false);
      }
    },
    [alertId],
  );

  useEffect(() => {
    void load(after);
  }, [load, after, refreshKey]);

  const refresh = () => {
    if (cursors.length === 1) void load(0);
    else setCursors([0]);
  };
  const nextAfter = page?.nextAfter ?? null;
  return (
    <section
      className="unreachable-list"
      aria-labelledby={headingId}
      aria-busy={loading}
      data-cursor={after}
      data-loaded-for={loadedFor}
    >
      <h2 id={headingId}>Could not be reached</h2>
      <p className="hint">
        Deliveries whose last attempt failed or stayed unknown, {PAGE_SIZE} per page.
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
        <p className="empty">Nobody so far.</p>
      ) : (
        <div className="table-wrap">
          <table className="unreachable">
            <thead>
              <tr>
                <th scope="col">Delivery</th>
                <th scope="col">Resident</th>
                <th scope="col">Address</th>
                <th scope="col">Channel</th>
                <th scope="col">Attempt</th>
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
                  <td data-field="outcomeState">{i.outcomeState ?? "none"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
