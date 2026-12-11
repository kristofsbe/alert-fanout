// A second MapLibre map (the editor's own `useMapLibre`): synthetic residents as dots, read from
// GET /residents for the current view, and the alert area on top. Browser only; loaded lazily by
// ResidentMap.tsx.
import { blankStyle, useMapLibre } from "@kristofsbe/parcel-editor";
import { useEffect, useRef, useState } from "react";
import { RESIDENTS_LIMIT_MAX, ResidentsPage } from "../../../../contracts/alerts.ts";
import { api, problemOf } from "../api.ts";
import type { AreaMultiPolygon } from "../area.ts";
import {
  areaBounds,
  areaFeatures,
  bboxParam,
  residentFeatures,
  type FeatureCollection,
} from "../residents.ts";

type MapInstance = NonNullable<ReturnType<typeof useMapLibre>>;
type Source = NonNullable<ReturnType<MapInstance["getSource"]>>;
type DataSource = Source & { setData(data: FeatureCollection<unknown>): unknown };

/**
 * Build-time basemap style URL (VITE_BASEMAP_STYLE). Unset: the editor's offline style, one
 * background colour and no network requests, as in the proofs and CI.
 */
const basemap: string | undefined = import.meta.env["VITE_BASEMAP_STYLE"] || undefined;

export type ResidentMapProps = {
  area: AreaMultiPolygon | undefined;
  center: [number, number];
  zoom: number;
  /** Move the camera to the area whenever it changes. */
  fitArea?: boolean;
  label: string;
};

type Loaded = { count: number; truncated: boolean } | { error: string };

function attachLayers(map: MapInstance): undefined {
  map.addSource("residents", { type: "geojson", data: residentFeatures([]) });
  map.addSource("area", { type: "geojson", data: areaFeatures(undefined) });
  map.addLayer({
    id: "area-fill",
    type: "fill",
    source: "area",
    paint: { "fill-color": "#d9480f", "fill-opacity": 0.12 },
  });
  map.addLayer({
    id: "residents",
    type: "circle",
    source: "residents",
    paint: {
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 1.5, 15, 4],
      "circle-color": "#10284a",
      "circle-opacity": 0.75,
    },
  });
  map.addLayer({
    id: "area-line",
    type: "line",
    source: "area",
    paint: { "line-color": "#d9480f", "line-width": 2 },
  });
  return undefined;
}

export function ResidentMapView({ area, center, zoom, fitArea = false, label }: ResidentMapProps) {
  const container = useRef<HTMLDivElement>(null);
  const map = useMapLibre(
    container,
    { style: basemap ?? blankStyle, center, zoom, attributionControl: { compact: false } },
    attachLayers,
  );
  const [loaded, setLoaded] = useState<Loaded | undefined>();

  // Residents for the current view; again after every pan or zoom (the newest request wins).
  useEffect(() => {
    if (map === null) return undefined;
    let current: AbortController | undefined;
    const load = () => {
      current?.abort();
      const ctrl = new AbortController();
      current = ctrl;
      const b = map.getBounds();
      const bbox = bboxParam({
        west: b.getWest(),
        south: b.getSouth(),
        east: b.getEast(),
        north: b.getNorth(),
      });
      if (bbox === undefined) return;
      void api()
        .residents.$get(
          { query: { bbox, limit: String(RESIDENTS_LIMIT_MAX) } },
          { init: { signal: ctrl.signal } },
        )
        .then(async (res) => {
          if (res.status !== 200) {
            if (!ctrl.signal.aborted) setLoaded({ error: (await problemOf(res)).error });
            return;
          }
          const page = ResidentsPage.parse(await res.json());
          if (ctrl.signal.aborted) return;
          map.getSource<DataSource>("residents")?.setData(residentFeatures(page.items));
          setLoaded({ count: page.items.length, truncated: page.truncated });
        })
        .catch((e: unknown) => {
          if (!ctrl.signal.aborted) setLoaded({ error: String(e) });
        });
    };
    load();
    map.on("moveend", load);
    return () => {
      map.off("moveend", load);
      current?.abort();
    };
  }, [map]);

  useEffect(() => {
    if (map === null) return;
    map.getSource<DataSource>("area")?.setData(areaFeatures(area));
    const bounds = fitArea ? areaBounds(area) : undefined;
    if (bounds !== undefined) map.fitBounds(bounds, { padding: 40, maxZoom: 15, duration: 0 });
  }, [map, area, fitArea]);

  const count = loaded !== undefined && "count" in loaded ? loaded.count : undefined;
  return (
    <section className="resident-map" aria-label={label} data-residents={count ?? ""}>
      <div ref={container} className="resident-map-canvas" />
      <p className="hint">
        {loaded === undefined
          ? "Loading residents…"
          : "error" in loaded
            ? `Could not load residents: ${loaded.error}`
            : loaded.truncated
              ? `Showing the first ${loaded.count} synthetic residents in view. Zoom in to see all.`
              : `${loaded.count} synthetic residents in view.`}
      </p>
    </section>
  );
}
