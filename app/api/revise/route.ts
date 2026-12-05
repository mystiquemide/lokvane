import { NextResponse } from "next/server";
import { getEval, critiques } from "@/lib/reppo";
import { getPlaybook } from "@/lib/store";
import { market } from "@/lib/markets";
import { graphId, runGraph } from "@/lib/graphs";
import { text, rateLimit, dailyBudget, errorResponse, HttpError } from "@/lib/guard";

export const maxDuration = 60;

type Status = { id: string; status: "addressed" | "partly_addressed" | "not_addressed"; note: string };
type ReviseResult = {
  revised: { title: string; description: string; tags: string[] };
  statuses: Status[];
  checks: { ok: boolean; numbersPreserved: boolean; titleLength: number; tagCount: number };
};

export async function POST(req: Request) {
  try {
    rateLimit(req, "revise", 5, 60 * 60_000);
    const body = await req.json();
    const original = text(body.original, "original");
    const m = market(body.marketKey);
    const cur = body.current;
    if (!cur || typeof cur.title !== "string" || typeof cur.description !== "string" || !Array.isArray(cur.tags)) {
      throw new HttpError(400, "current must have a title, description and tags");
    }
    if (typeof body.fixEvalId !== "string") throw new HttpError(400, "fixEvalId is required");
    const gid = graphId("REVISE");
    if (!gid) throw new HttpError(503, "Revise is not enabled");

    // Critiques come from Reppo itself, never from the client.
    const ev = await getEval(body.fixEvalId);
    if (ev.status !== "COMPLETED") throw new HttpError(409, "The Reppo evaluation must be COMPLETED");
    const list = critiques(ev).map((t, i) => ({ id: `c${i + 1}`, text: t }));
    if (!list.length) throw new HttpError(409, "Reppo returned no critiques to address");

    dailyBudget("fix");
    const rules = await getPlaybook(body.marketKey);
    const g = await runGraph<ReviseResult>(gid, {
      original,
      current: { title: cur.title, description: cur.description, tags: cur.tags.map(String) },
      critiques: list,
      playbook: rules.map((r) => r.text),
    });
    if (!g.output.checks?.ok) throw new HttpError(502, "The revision failed its checks. Your current listing is unchanged.");
    return NextResponse.json({
      ...g.output,
      critiques: list,
      market: m.name,
      path: { kind: "graph", graphId: gid, runId: g.runId, ms: g.ms, tokens: g.tokens },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
