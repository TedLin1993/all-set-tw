import { isConnectorId, type ConnectorId } from "@taiwan-fin-hub/shared";
import type { View } from "./types";

const views = new Set<View>([
  "overview",
  "assets",
  "activity",
  "settings",
  "about",
  "data-sources",
  "sync-notifications",
  "exchange-rates",
  "classification-rules",
  "ai-assistant",
  "more",
]);

export interface RouteTarget {
  view: View;
  connectorId: ConnectorId | null;
}

export function parseRouteHash(hash: string): RouteTarget | null {
  const path = hash.replace(/^#\/?/, "").replace(/\/+$/, "");
  if (!path) return null;
  const [segment, subsegment, ...rest] = path.split("/");
  if (rest.length > 0) return null;
  if (segment === "data-sources" && subsegment) {
    return isConnectorId(subsegment)
      ? { view: "data-sources", connectorId: subsegment }
      : { view: "data-sources", connectorId: null };
  }
  if (subsegment) return null;
  return views.has(segment as View)
    ? { view: segment as View, connectorId: null }
    : null;
}

export function routeHash(view: View, connectorId?: ConnectorId | null) {
  if (view === "data-sources" && connectorId) {
    return `#/data-sources/${connectorId}`;
  }
  return `#/${view}`;
}
