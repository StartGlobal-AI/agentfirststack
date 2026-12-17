import { notFound, parse } from "@afs/shared";
import { z } from "zod";
import { CATALOG_COMPLETE, CATALOG_VERSION, CONTROLS, controlById, NOT_CHECKED_YET, REPORTS } from "../catalog";
import type { Ctx } from "./context";

export const listControlsInput = {
  report: z.enum(REPORTS).optional().describe("Only the controls this report needs (type1 or type2)."),
};

/** GET /v1/controls: the catalog (versioned code, the same for every project). */
export function listControls(_ctx: Ctx, raw: unknown) {
  const q = parse(z.object(listControlsInput).strict(), raw ?? {});
  const controls = q.report ? CONTROLS.filter((c) => c.blocks.includes(q.report!)) : CONTROLS;
  return {
    catalog: { version: CATALOG_VERSION, complete: CATALOG_COMPLETE, not_checked_yet: CATALOG_COMPLETE ? [] : NOT_CHECKED_YET },
    controls,
  };
}

/** GET /v1/controls/:id */
export function getControl(ctx: Ctx, id: string) {
  const c = controlById(id);
  if (!c) throw notFound("Control", `GET ${ctx.baseUrl}/v1/controls lists the ${CONTROLS.length} controls of catalog ${CATALOG_VERSION}.`);
  return { catalog: { version: CATALOG_VERSION }, control: c };
}
