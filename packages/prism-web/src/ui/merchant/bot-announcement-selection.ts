import { announcementCatalog, type AnnouncementGroup } from "@prism/core";

/**
 * A group's event settings with everything in the catalog switched on or off. Switching keeps the sources already chosen; an
 * outcome switched on for the first time takes the ones its sibling outcomes have, as ticking it by hand does.
 */
export function switchAllEvents(events: AnnouncementGroup["events"], on: boolean): AnnouncementGroup["events"] {
  if (!on) return Object.fromEntries(Object.entries(events).map(([key, setting]) => [key, { ...setting, on: false }]));
  const chosen = new Map<string, readonly string[]>();
  for (const entry of announcementCatalog) {
    const item = entry.action ?? entry.key;
    const sources = events[entry.key]?.sources;
    if (sources?.length && !chosen.has(item)) chosen.set(item, sources);
  }
  return {
    ...events,
    ...Object.fromEntries(announcementCatalog.map((entry) =>
      [entry.key, { on: true, sources: events[entry.key]?.sources ?? chosen.get(entry.action ?? entry.key) ?? [] }])),
  };
}
