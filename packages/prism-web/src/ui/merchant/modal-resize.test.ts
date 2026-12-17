import { describe, expect, it } from "vitest";
import { clampModalSize, computeCenteredResize } from "./modal-resize";

const bounds = { minWidth: 440, minHeight: 320, maxWidth: 1400, maxHeight: 900 };

describe("modal-resize", () => {
  it("scales centered modal dimensions symmetrically across all 8 directions", () => {
    const start = { width: 800, height: 600 };
    expect(computeCenteredResize(start, 25, 0, "e", bounds)).toEqual({ width: 850, height: 600 });
    expect(computeCenteredResize(start, -25, 0, "w", bounds)).toEqual({ width: 850, height: 600 });
    expect(computeCenteredResize(start, 0, 30, "s", bounds)).toEqual({ width: 800, height: 660 });
    expect(computeCenteredResize(start, 0, -30, "n", bounds)).toEqual({ width: 800, height: 660 });
    expect(computeCenteredResize(start, 40, 20, "se", bounds)).toEqual({ width: 880, height: 640 });
    expect(computeCenteredResize(start, -40, -20, "nw", bounds)).toEqual({ width: 880, height: 640 });
    expect(computeCenteredResize(start, 40, -20, "ne", bounds)).toEqual({ width: 880, height: 640 });
    expect(computeCenteredResize(start, -40, 20, "sw", bounds)).toEqual({ width: 880, height: 640 });
  });

  it("clamps oversized and undersized targets to bounds", () => {
    const start = { width: 800, height: 600 };
    expect(computeCenteredResize(start, 500, 500, "se", bounds)).toEqual({ width: 1400, height: 900 });
    expect(computeCenteredResize(start, -500, -500, "se", bounds)).toEqual({ width: 440, height: 320 });
  });

  it("caps min bounds safely when viewport shrinks below minWidth/minHeight", () => {
    expect(
      clampModalSize(
        { width: 800, height: 600 },
        { minWidth: 440, minHeight: 320, maxWidth: 360, maxHeight: 280 },
      ),
    ).toEqual({ width: 360, height: 280 });
  });
});
