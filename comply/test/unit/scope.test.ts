import { describe, expect, it } from "vitest";
import { mergeScope, openQuestions, QUESTIONS, readScope, scopeInputSchema } from "../../src/service/scope";

describe("scope", () => {
  it("replaces the sections sent, clears null ones and keeps the rest", () => {
    const current = { github: { org: "acme", repos: ["acme/api"] }, contractors_in_scope: false };
    const r = mergeScope(current, { github: { repos: ["acme/api", "acme/infra"], org: "acme" }, contractors_in_scope: null });
    expect(r.changed).toEqual(["github", "contractors_in_scope"]);
    expect(r.scope).toEqual({ github: { org: "acme", repos: ["acme/api", "acme/infra"] } });
    // The same content in another key order is no change.
    expect(mergeScope(r.scope, { github: { repos: ["acme/api", "acme/infra"], org: "acme" } }).changed).toEqual([]);
  });

  it("validates sections: repos in the org, AWS ids and regions, no unknown fields", () => {
    expect(scopeInputSchema.safeParse({ github: { org: "acme", repos: ["other/api"] } }).success).toBe(false);
    expect(
      scopeInputSchema.safeParse({ aws: { accounts: [{ id: "123", environment: "production" }], regions: ["eu-west-1"] } }).success,
    ).toBe(false);
    expect(
      scopeInputSchema.safeParse({ aws: { accounts: [{ id: "123456789012", environment: "production" }], regions: ["mars-1"] } }).success,
    ).toBe(false);
    expect(scopeInputSchema.safeParse({ people: { approver: "dana@acme.com" } }).success).toBe(false);
    expect(scopeInputSchema.parse({ company: { domains: ["ACME.com"] } }).company?.domains).toEqual(["acme.com"]);
  });

  it("lists the questions the scope doesn't answer", () => {
    expect(openQuestions({})).toEqual(QUESTIONS);
    const open = openQuestions({
      github: { org: "acme", repos: ["acme/api"] },
      company: { domains: ["acme.com"] },
      contractors_in_scope: false,
    });
    expect(open.map((q) => q.field)).toEqual(["company.legal_name", "company.product", "aws", "data_stores", "google_workspace"]);
  });

  it("reads an unreadable stored value as empty", () => {
    expect(readScope("not json")).toEqual({});
    expect(readScope(null)).toEqual({});
  });
});
