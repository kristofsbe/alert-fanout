// New alert: draw the area as parcels, write the message, pick channels, send.
import type { ParcelEditorValue } from "@kristofsbe/parcel-editor";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useId, useMemo, useState, type FormEvent } from "react";
import {
  CreateAlertAccepted,
  type Channel,
  type ProblemBody,
} from "../../../../contracts/alerts.ts";
import { api, problemOf } from "../api.ts";
import { unionArea, type AreaMultiPolygon } from "../area.ts";
import { ClientParcelEditor } from "../components/ClientParcelEditor.tsx";
import { ResidentMap } from "../components/ResidentMap.tsx";
import { CHANNELS, CHANNEL_LABEL } from "../labels.ts";

export const Route = createFileRoute("/")({
  head: () => ({ meta: [{ title: "New alert · Alert fan-out" }] }),
  component: NewAlert,
});

/** Centre of the synthetic town (adapters/db/seed.ts DEFAULT_BBOX). */
const TOWN_CENTER: [number, number] = [4.475, 51.03];
const EMPTY: ParcelEditorValue = { type: "FeatureCollection", features: [] };

type AreaState = { ok: true; area: AreaMultiPolygon | undefined } | { ok: false; error: string };

/** Which field an API issue path belongs to. */
function fieldOf(path: string): "title" | "body" | "channels" | "area" | "form" {
  if (path === "message.title") return "title";
  if (path === "message.body") return "body";
  if (path.startsWith("channels")) return "channels";
  if (path.startsWith("area")) return "area";
  return "form";
}

function NewAlert() {
  const navigate = useNavigate();
  const ids = { title: useId(), body: useId(), channels: useId(), area: useId(), errors: useId() };
  const [parcels, setParcels] = useState<ParcelEditorValue>(EMPTY);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [channels, setChannels] = useState<Channel[]>([...CHANNELS]);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<ProblemBody | undefined>();

  const area = useMemo<AreaState>(() => {
    try {
      return { ok: true, area: unionArea(parcels) };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }, [parcels]);

  const issues = (field: ReturnType<typeof fieldOf>) =>
    (problem?.issues ?? []).filter((i) => fieldOf(i.path) === field).map((i) => i.message);
  const errorFor = (field: "title" | "body" | "channels" | "area") => {
    const list = issues(field);
    return list.length > 0 ? list.join("; ") : undefined;
  };

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!area.ok || area.area === undefined) {
      setProblem({
        error: "Select an affected area before sending.",
        issues: [
          { path: "area", message: area.ok ? "Draw at least one parcel on the map." : area.error },
        ],
      });
      return;
    }
    setSending(true);
    setProblem(undefined);
    try {
      const res = await api().alerts.$post({
        json: { area: area.area, message: { title, body }, channels },
      });
      if (res.status === 202) {
        const accepted = CreateAlertAccepted.parse(await res.json());
        await navigate({ to: "/alerts/$alertId", params: { alertId: accepted.alertId } });
        return;
      }
      setProblem(await problemOf(res));
    } catch (err) {
      setProblem({ error: `Could not reach the API: ${String(err)}` });
    } finally {
      setSending(false);
    }
  }

  const parcelCount = parcels.features.length;
  const polygonCount = area.ok ? (area.area?.coordinates.length ?? 0) : 0;
  const describe = (id: string, error: string | undefined) =>
    error === undefined ? undefined : `${id}-error`;

  return (
    <div className="new-alert">
      <h1>New alert</h1>

      {problem && (
        <div className="problem" role="alert" id={ids.errors}>
          <p>{problem.error}</p>
          {(problem.issues?.length ?? 0) > 0 && (
            <ul>
              {problem.issues?.map((i) => (
                <li key={`${i.path}:${i.message}`}>
                  {i.path === "" ? i.message : `${i.path}: ${i.message}`}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <section aria-labelledby={ids.area}>
        <h2 id={ids.area}>Affected area</h2>
        <p className="hint">
          Draw the affected area on the map. Residents on the boundary are included. Each resident
          is contacted only through the channels they selected.
        </p>
        <ClientParcelEditor
          value={parcels}
          onChange={setParcels}
          center={TOWN_CENTER}
          zoom={12.5}
          label="Parcel editor for the affected area"
          fallback="Loading map editor…"
        />
        <p className="area-summary" aria-live="polite">
          {parcelCount === 0
            ? "No parcels drawn yet."
            : `${parcelCount} ${parcelCount === 1 ? "parcel" : "parcels"}, ${polygonCount} ${
                polygonCount === 1 ? "area" : "separate areas"
              } after joining.`}
        </p>
        {errorFor("area") && (
          <p className="field-error" id={`${ids.area}-error`}>
            {errorFor("area")}
          </p>
        )}
        <ResidentMap
          area={area.ok ? area.area : undefined}
          center={TOWN_CENTER}
          zoom={12.5}
          label="Map of synthetic residents and the affected area"
        />
      </section>

      {/* The editor stays outside the form: Enter in its coordinate fields must not send. */}
      <form onSubmit={(e) => void onSubmit(e)} noValidate>
        <section aria-labelledby={`${ids.title}-h`}>
          <h2 id={`${ids.title}-h`}>Message</h2>
          <div className="field">
            <label htmlFor={ids.title}>Title</label>
            <input
              id={ids.title}
              name="title"
              value={title}
              maxLength={120}
              onChange={(e) => setTitle(e.target.value)}
              aria-invalid={errorFor("title") !== undefined}
              aria-describedby={describe(ids.title, errorFor("title"))}
            />
            {errorFor("title") && (
              <p className="field-error" id={`${ids.title}-error`}>
                {errorFor("title")}
              </p>
            )}
          </div>
          <div className="field">
            <label htmlFor={ids.body}>Message</label>
            <textarea
              id={ids.body}
              name="body"
              rows={4}
              value={body}
              maxLength={1000}
              onChange={(e) => setBody(e.target.value)}
              aria-invalid={errorFor("body") !== undefined}
              aria-describedby={describe(ids.body, errorFor("body"))}
            />
            {errorFor("body") && (
              <p className="field-error" id={`${ids.body}-error`}>
                {errorFor("body")}
              </p>
            )}
          </div>
        </section>

        <fieldset
          className="channels"
          aria-invalid={errorFor("channels") !== undefined}
          aria-describedby={describe(ids.channels, errorFor("channels"))}
        >
          <legend>Channels</legend>
          {CHANNELS.map((ch) => (
            <label key={ch} className="check">
              <input
                type="checkbox"
                name="channels"
                value={ch}
                checked={channels.includes(ch)}
                onChange={(e) =>
                  setChannels((cs) =>
                    e.target.checked
                      ? CHANNELS.filter((c) => c === ch || cs.includes(c))
                      : cs.filter((c) => c !== ch),
                  )
                }
              />
              {CHANNEL_LABEL[ch]}
            </label>
          ))}
          {errorFor("channels") && (
            <p className="field-error" id={`${ids.channels}-error`}>
              {errorFor("channels")}
            </p>
          )}
        </fieldset>

        <button type="submit" className="primary" disabled={sending} aria-busy={sending}>
          {sending ? "Sending…" : "Send alert"}
        </button>
      </form>
    </div>
  );
}
