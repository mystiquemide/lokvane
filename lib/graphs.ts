// Runs saved OpenServ Graph Sharding graphs through the Responses API.
import { HttpError } from "@/lib/guard";

const URL = "https://inference-api.openserv.ai/v1/responses";

export type GraphRun<T> = {
  output: T;
  runId: string | null;
  ms: number;
  tokens: { input: number; output: number } | null;
};

/** The graph id for a flag, or null when the graph path is switched off. */
export function graphId(name: "FIX" | "LEARN" | "REVISE"): string | null {
  const id = process.env[`LOKVANE_${name}_GRAPH_ID`]?.trim();
  return id && id.startsWith("gr_") ? id : null;
}

export async function runGraph<T>(id: string, input: unknown): Promise<GraphRun<T>> {
  const key = process.env.SERV_API_KEY;
  if (!key) throw new Error("SERV_API_KEY is not configured");
  const t0 = Date.now();
  const res = await fetch(URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: id, instructions: JSON.stringify(input) }),
    signal: AbortSignal.timeout(50_000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new HttpError(res.status === 402 ? 503 : 502, `Graph run failed (${res.status})`);
  let output: T;
  try {
    output = JSON.parse(body?.output_text ?? "");
  } catch {
    throw new Error("Graph returned invalid JSON");
  }
  const u = body?.usage;
  return {
    output,
    runId: res.headers.get("x-openserv-request-id"),
    ms: Date.now() - t0,
    tokens: u ? { input: Number(u.input_tokens ?? 0), output: Number(u.output_tokens ?? 0) } : null,
  };
}
