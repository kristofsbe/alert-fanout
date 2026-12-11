// The parcel editor, rendered in the browser only: the map, its canvas and MapLibre's worker stay
// out of server rendering and hydration (parcel-editor README, "Server rendering").
import type { ParcelEditorProps } from "@kristofsbe/parcel-editor";
import { Suspense, lazy, useEffect, useState } from "react";

const ParcelEditor = lazy(async () => {
  const [m] = await Promise.all([
    import("@kristofsbe/parcel-editor"),
    import("@kristofsbe/parcel-editor/styles.css"),
  ]);
  return { default: m.ParcelEditor };
});

export function ClientParcelEditor(props: ParcelEditorProps & { fallback: string }) {
  const { fallback, ...editorProps } = props;
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const placeholder = <p className="editor-placeholder">{fallback}</p>;
  if (!mounted) return placeholder;
  return (
    <Suspense fallback={placeholder}>
      <ParcelEditor {...editorProps} />
    </Suspense>
  );
}
