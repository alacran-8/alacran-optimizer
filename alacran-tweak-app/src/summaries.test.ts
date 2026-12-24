import { describe, expect, it } from "vitest";
import { SUMMARY_IDS } from "./summaries";

const files = import.meta.glob<{ tweaks: { id: string }[] }>("../catalog/*.json", { eager: true, import: "default" });

describe("summaries", () => {
  it("every_catalog_setting_has_one_and_no_extra", () => {
    const ids = Object.values(files).flatMap((f) => f.tweaks.map((x) => x.id));
    expect(ids.length).toBeGreaterThan(0);
    expect([...SUMMARY_IDS].sort()).toEqual(ids.sort());
  });
});
