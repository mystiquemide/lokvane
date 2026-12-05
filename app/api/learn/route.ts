import { NextResponse } from "next/server";
import { getEval, critiques } from "@/lib/reppo";
import { servJSON, RULES_SCHEMA } from "@/lib/serv";
import { getPlaybook, savePlaybook, getRounds, saveRounds, type Rule } from "@/lib/store";
import { market } from "@/lib/markets";
import { graphId, runGraph } from "@/lib/graphs";
import { rateLimit, dailyBudget, errorResponse, serialized, HttpError } from "@/lib/guard";

export const maxDuration = 60;

const MAX_RULES = 12;

export async function POST(req: Request) {
  try {
    rateLimit(req, "learn", 6, 60 * 60_000);
    const { marketKey, listingTitle, baselineEvalId, fixEvalId, rulesUsed } = await req.json();
    const m = market(marketKey);
    if (typeof baselineEvalId !== "string" || typeof fixEvalId !== "string" || baselineEvalId === fixEvalId) {
      throw new HttpError(400, "baselineEvalId and fixEvalId must be two different Reppo eval ids");
    }
    const [base, fix] = await Promise.all([getEval(baselineEvalId), getEval(fixEvalId)]);
    if (base.status !== "COMPLETED" || fix.status !== "COMPLETED") {
      throw new HttpError(409, "Both Reppo evaluations must be COMPLETED");
    }
    if ((await getRounds(marketKey)).some((r) => r.fixEvalId === fix.id || r.baselineEvalId === base.id)) {
      throw new HttpError(409, "This round was already learned from");
    }
    dailyBudget("learn");
    const rules = await getPlaybook(marketKey);
    const notes = [
      ...critiques(base).map((c) => `[on machine translation, eval ${base.id}] ${c}`),
      ...critiques(fix).map((c) => `[on Lokvane fix, eval ${fix.id}] ${c}`),
    ];
    let out: { rules: { text: string; sourceEvalId: string }[] } | null = null;
    let path: Record<string, unknown> = { kind: "single-call" };
    const gid = graphId("LEARN");
    if (gid) {
      try {
        const g = await runGraph<{ rules: { text: string; sourceEvalId: string }[] }>(gid, {
          market: m.name,
          existingRules: rules.map((r) => ({ text: r.text, sourceEvalId: r.sourceEvalId })),
          critiques: [
            ...critiques(base).map((text) => ({ evalId: base.id, text })),
            ...critiques(fix).map((text) => ({ evalId: fix.id, text })),
          ],
          allowedEvalIds: [base.id, fix.id],
        });
        out = g.output;
        path = { kind: "graph", graphId: gid, runId: g.runId, ms: g.ms, tokens: g.tokens };
      } catch {
        // fall through to the single-call path
      }
    }
    if (!out) {
      const system = `You maintain a localization playbook for Etsy listings sold in ${m.name}. From independent evaluator feedback, extract at most 3 NEW, concrete, reusable rules that would improve future ${m.language} listings. Skip anything already covered by an existing rule, anything generic ("be accurate"), and anything specific to one product only. If nothing new and useful, return an empty list.
  Each rule must cite the eval id it came from.
  Each rule: "text" is one imperative sentence, "sourceEvalId" is the exact eval id the feedback came from.`;
      const user = `Existing rules:\n${rules.map((r) => `- ${r.text}`).join("\n") || "(none)"}\n\nEvaluator feedback:\n${notes.join("\n")}`;
      out = await servJSON<{ rules: { text: string; sourceEvalId: string }[] }>("playbook_rules", RULES_SCHEMA, system, user);
    }
    const valid = new Set([base.id, fix.id]);
    const added: Rule[] = (out?.rules ?? [])
      .filter((r) => r.text && valid.has(r.sourceEvalId))
      .slice(0, 3)
      .map((r) => ({ id: crypto.randomUUID().slice(0, 8), text: r.text.trim(), sourceEvalId: r.sourceEvalId, createdAt: new Date().toISOString() }));
    return NextResponse.json(await serialized(async () => {
    const current = await getPlaybook(marketKey);
    const next = [...current, ...added].slice(-MAX_RULES);
    await savePlaybook(marketKey, next);
    const rounds = await getRounds(marketKey);
    if (rounds.some((r) => r.fixEvalId === fix.id)) throw new HttpError(409, "This round was already learned from");
    rounds.push({
      round: rounds.length + 1,
      listingTitle: String(listingTitle ?? "").slice(0, 120),
      baselineEvalId: base.id,
      fixEvalId: fix.id,
      baselineScore: base.result?.score ?? null,
      fixScore: fix.result?.score ?? null,
      rulesUsed: Number(rulesUsed ?? 0),
      rulesAdded: added.map((r) => r.text),
      at: new Date().toISOString(),
    });
    await saveRounds(marketKey, rounds);
    return { added, playbook: next, rounds, path };
    }));
  } catch (err) {
    return errorResponse(err);
  }
}
