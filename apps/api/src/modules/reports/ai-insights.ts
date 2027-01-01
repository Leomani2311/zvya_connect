import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

export const InsightsSchema = z.object({
  headline: z.string().describe("One sentence summarising the period for the business owner"),
  insights: z.array(z.object({
    title: z.string(),
    finding: z.string().describe("What the numbers show, citing the specific figures"),
    action: z.string().describe("One concrete next step the team can take this week"),
    priority: z.enum(["high", "medium", "low"]),
  })).describe("3 to 5 insights, most important first"),
});
export type Insights = z.infer<typeof InsightsSchema>;

const SYSTEM = `You are a growth analyst for small and growing businesses of any kind in India using a CRM for enquiries, follow-ups and appointments or bookings.
You receive aggregated numbers for one period. Find the 3-5 most useful observations for the business owner and give each one concrete action.
Rules:
- Use only the numbers provided. Quote figures exactly; never invent data or benchmarks.
- When a sample is small (under ~20 leads), say the signal is early instead of drawing strong conclusions.
- Focus on enquiry handling, follow-up speed, appointment show-up, source performance and spend. Never give medical, legal or financial advice.
- "Conversions" are recorded outcomes (leads moved to a won stage), not attribution.
- Plain, friendly English. Currency is Indian rupees (₹).`;

let client: Anthropic | undefined;

/** One structured-output call to Claude Opus 5.5; the response is validated against InsightsSchema. */
export async function generateInsights(data: unknown): Promise<Insights> {
  client ??= new Anthropic({ timeout: 120_000 });
  // Server-side fallbacks: if the model declines, the API re-runs the request on a fallback model in the same call.
  const response = await client.beta.messages.parse({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    output_config: { effort: "medium", format: zodOutputFormat(InsightsSchema) },
    messages: [{ role: "user", content: `Report data (JSON):\n${JSON.stringify(data)}` }],
  });
  if (response.stop_reason === "refusal") throw new Anthropic.APIError(undefined, undefined, "The model declined this request", undefined);
  if (!response.parsed_output) throw new Anthropic.APIError(undefined, undefined, "The model returned an unreadable answer", undefined);
  return response.parsed_output;
}
