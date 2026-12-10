import { describe, expect, it } from "vitest";
import { CATALOG_COMPLETE, CONTROLS, controlsFor } from "../../src/catalog";

describe("catalog v0", () => {
  it("has the five GitHub controls with unique ids and the fields every control needs", () => {
    expect(CONTROLS.map((c) => c.id)).toEqual([
      "access.github_2fa_required",
      "change.branch_protection",
      "ops.vuln_scanning",
      "ops.vuln_remediation",
      "change.reviewed_merges",
    ]);
    expect(new Set(CONTROLS.map((c) => c.id)).size).toBe(CONTROLS.length);
    for (const c of CONTROLS) {
      expect(c.id, c.id).toMatch(/^[a-z]+\.[a-z0-9_]+$/);
      expect(c.id.startsWith(`${c.area === "operations" ? "ops" : c.area}.`), c.id).toBe(true);
      expect(c.criteria.length, c.id).toBeGreaterThan(0);
      for (const k of c.criteria) expect(k, c.id).toMatch(/^CC[1-9]\.\d$/);
      expect(c.owner, c.id).toMatch(/^(agent|person:[a-z_]+)$/);
      expect(c.blocks.length, c.id).toBeGreaterThan(0);
      expect(c.collect.length, c.id).toBeGreaterThan(0);
      expect(c.fix.length, c.id).toBeGreaterThan(40);
      // Population controls only make sense over an observation window.
      if (c.population) expect(c.blocks, c.id).toEqual(["type2"]);
      // Collection is read-only: no writes in the calls a collector makes.
      for (const call of c.collect) expect(call, c.id).toMatch(/^GET /);
    }
  });

  it("type1 needs the point-in-time controls; type2 adds the populations", () => {
    expect(controlsFor("type1").map((c) => c.id)).toEqual(["access.github_2fa_required", "change.branch_protection", "ops.vuln_scanning"]);
    expect(controlsFor("type2")).toHaveLength(5);
  });

  it("is not complete, so readiness can't say ready", () => {
    expect(CATALOG_COMPLETE).toBe(false);
  });
});
