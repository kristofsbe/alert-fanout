// The resident map, rendered in the browser only (as ClientParcelEditor): MapLibre and its worker
// stay out of server rendering and hydration.
import { Suspense, lazy, useSyncExternalStore } from "react";
import type { ResidentMapProps } from "./ResidentMapView.tsx";

const ResidentMapView = lazy(async () => {
  const [m] = await Promise.all([
    import("./ResidentMapView.tsx"),
    import("@kristofsbe/parcel-editor/styles.css"),
  ]);
  return { default: m.ResidentMapView };
});

const subscribeNever = () => () => {};

export function ResidentMap(props: ResidentMapProps) {
  const mounted = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  const placeholder = <p className="editor-placeholder">Loading map…</p>;
  if (!mounted) return placeholder;
  return (
    <Suspense fallback={placeholder}>
      <ResidentMapView {...props} />
    </Suspense>
  );
}
