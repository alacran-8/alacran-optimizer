import { describe, expect, it } from "vitest";
import { lensOffset } from "./glass";
import { screenMiddle } from "./pc-gl";

describe("glass lens", () => {
  it("leaves the middle alone and pulls inwards at every edge", () => {
    expect(lensOffset(200, 100, 400, 200, 20)).toEqual([0, 0]);
    expect(lensOffset(1, 100, 400, 200, 20)[0]).toBeGreaterThan(0.8);
    expect(lensOffset(399, 100, 400, 200, 20)[0]).toBeLessThan(-0.8);
    expect(lensOffset(200, 1, 400, 200, 20)[1]).toBeGreaterThan(0.8);
    expect(lensOffset(200, 199, 400, 200, 20)[1]).toBeLessThan(-0.8);
  });
  it("stays within -1..1, also outside the rounded corner", () => {
    for (const v of lensOffset(0, 0, 400, 200, 20)) expect(Math.abs(v)).toBeLessThanOrEqual(1);
  });
});

describe("pc", () => {
  it("places the score on the screen, above the keyboard or the foot", () => {
    for (const laptop of [true, false]) {
      expect(screenMiddle(laptop)).toBeGreaterThan(0.25);
      expect(screenMiddle(laptop)).toBeLessThan(0.45);
    }
  });
});
