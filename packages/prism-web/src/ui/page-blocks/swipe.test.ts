import { describe, expect, test } from "bun:test";
import { SWIPE_OPEN, swipeCommitAt, swipeOffset, swipeSettle } from "./swipe";

const WIDTH = 360;

describe("a swiped row", () => {
  test("follows the finger, then resists, then catches up when letting go would run the action", () => {
    expect(swipeOffset(40, WIDTH)).toEqual({ shown: 40, armed: false });
    expect(swipeOffset(SWIPE_OPEN + 60, WIDTH)).toEqual({ shown: SWIPE_OPEN + 30, armed: false });
    const commit = swipeCommitAt(WIDTH);
    expect(swipeOffset(commit, WIDTH)).toEqual({ shown: commit, armed: true });
    expect(swipeOffset(WIDTH * 2, WIDTH).shown).toBe(WIDTH);
  });

  test("barely gives the other way", () => {
    expect(swipeOffset(-20, WIDTH).shown).toBe(-4);
    expect(swipeOffset(-500, WIDTH).shown).toBe(-14);
  });

  test("settles open or closed, and runs only when pulled far enough", () => {
    expect(swipeSettle(30, 0, WIDTH)).toBe("closed");
    expect(swipeSettle(60, 0, WIDTH)).toBe("open");
    expect(swipeSettle(30, 1, WIDTH)).toBe("open");
    expect(swipeSettle(80, -1, WIDTH)).toBe("closed");
    expect(swipeSettle(150, 3, WIDTH)).toBe("open");
    expect(swipeSettle(swipeCommitAt(WIDTH), 0, WIDTH)).toBe("run");
  });
});
