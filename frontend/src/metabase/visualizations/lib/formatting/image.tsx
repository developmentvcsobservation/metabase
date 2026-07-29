import { ROW_HEIGHT_IMAGE } from "metabase/data-grid/constants";
import type { ColumnSettings } from "metabase-types/api";

import { getUrlProtocol } from "./url";

// Matches the body cell's vertical padding (9px top + 9px bottom, see
// BodyCell.module.css), so the image fits without being clipped by the
// row's overflow: hidden and there's visible spacing between rows.
const IMAGE_CELL_VERTICAL_PADDING = 18;
const IMAGE_HEIGHT = ROW_HEIGHT_IMAGE - IMAGE_CELL_VERTICAL_PADDING;

export function formatImage(
  value: string,
  { jsx, rich, view_as = "auto" }: ColumnSettings = {},
) {
  const url = String(value);
  const protocol = getUrlProtocol(url);
  const acceptedProtocol = protocol === "http:" || protocol === "https:";
  if (
    jsx &&
    rich &&
    view_as === "image" &&
    (acceptedProtocol || url.startsWith("data:image/"))
  ) {
    return <img src={url} style={{ height: IMAGE_HEIGHT }} />;
  } else {
    return url;
  }
}
