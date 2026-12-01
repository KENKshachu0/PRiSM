import { describe, expect, test } from "bun:test";
import { announcementCatalog } from "@prism/core";
import { switchAllEvents } from "./bot-announcement-selection";

const attempt = announcementCatalog.filter((entry) => entry.action && entry.action === announcementCatalog.find((one) => one.action)!.action);

describe("switchAllEvents", () => {
  test("switches on everything in the catalog, keeping the sources already chosen", () => {
    const [first, second] = attempt;
    const events = switchAllEvents({ [first!.key]: { on: false, sources: ["page"] } }, true);
    expect(Object.keys(events).sort()).toEqual(announcementCatalog.map((entry) => entry.key).sort());
    expect(Object.values(events).every((setting) => setting.on)).toBe(true);
    expect(events[first!.key]!.sources).toEqual(["page"]);
    expect(events[second!.key]!.sources).toEqual(["page"]);
    const other = announcementCatalog.find((entry) => entry.action !== first!.action)!;
    expect(events[other.key]!.sources).toEqual([]);
  });

  test("switches everything off without dropping sources", () => {
    const on = switchAllEvents({ [attempt[0]!.key]: { on: true, sources: ["merchant"] } }, true);
    const off = switchAllEvents(on, false);
    expect(Object.values(off).some((setting) => setting.on)).toBe(false);
    expect(off[attempt[0]!.key]!.sources).toEqual(["merchant"]);
  });
});
