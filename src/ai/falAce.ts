/**
 * ACE-Step 1.5 through fal.ai's queue. The key stays on the server.
 *
 * Every URL we follow comes from the provider's own replies, so each is checked: queue calls
 * must go to queue.fal.run and audio must come from a fal host, both over HTTPS and without
 * following redirects. Sizes and total time are bounded.
 */
import { readProviderJson } from "./musicGen.js";

export const FAL_ACE_URL = "https://queue.fal.run/fal-ai/ace-step-1.5";
const MAX_JSON = 1024 * 1024;
const MAX_AUDIO = 100 * 1024 * 1024;

export interface AceRequest { prompt: string; lyrics: string; seconds: number; highQuality: boolean }

function trusted(raw: unknown, ok: (host: string) => boolean): string {
  const u = new URL(String(raw));
  if (u.protocol !== "https:" || u.port || u.username || !ok(u.hostname)) throw new Error("Unexpected provider address");
  return u.href;
}
const queueUrl = (raw: unknown) => trusted(raw, (h) => h === "queue.fal.run");
const audioUrl = (raw: unknown) => trusted(raw, (h) => /(^|\.)fal\.(media|ai|run)$/.test(h));

async function readBytes(resp: Response, max: number): Promise<Buffer> {
  if (Number(resp.headers.get("content-length") || 0) > max) { await resp.body?.cancel().catch(() => {}); throw new Error("Provider audio too large"); }
  if (!resp.body) throw new Error("Provider audio missing");
  const chunks: Uint8Array[] = []; let total = 0;
  for await (const c of resp.body as any as AsyncIterable<Uint8Array>) { total += c.length; if (total > max) throw new Error("Provider audio too large"); chunks.push(c); }
  return Buffer.concat(chunks, total);
}

export async function generateAce(key: string, r: AceRequest, opts: { fetch?: typeof fetch; signal: AbortSignal; pollMs?: number }): Promise<Buffer> {
  const f = opts.fetch ?? fetch, headers = { Authorization: `Key ${key}`, "Content-Type": "application/json" };
  const json = async (url: string, init: RequestInit = {}): Promise<any> => {
    const resp = await f(url, { ...init, headers, redirect: "error", signal: opts.signal });
    if (!resp.ok) { await resp.body?.cancel().catch(() => {}); throw new Error(`Provider returned ${resp.status}`); }
    return readProviderJson(resp as any, MAX_JSON);
  };
  const job = await json(FAL_ACE_URL, { method: "POST", body: JSON.stringify({
    prompt: r.prompt, lyrics: r.lyrics || "[Instrumental]", duration: r.seconds, thinking: r.highQuality, num_outputs: 1, enable_safety_checker: true,
  }) });
  const statusUrl = queueUrl(job.status_url), responseUrl = queueUrl(job.response_url);
  try {
    for (;;) {
      const s = await json(statusUrl);
      if (s.status === "COMPLETED") { if (s.error) throw new Error("Provider could not generate this song"); break; }
      if (s.status !== "IN_QUEUE" && s.status !== "IN_PROGRESS") throw new Error("Provider returned an unknown status");
      await new Promise<void>((resolve, reject) => {
        const stop = () => { clearTimeout(t); reject(opts.signal.reason); };
        const t = setTimeout(() => { opts.signal.removeEventListener("abort", stop); resolve(); }, opts.pollMs ?? 2000);
        if (opts.signal.aborted) stop(); else opts.signal.addEventListener("abort", stop, { once: true });
      });
    }
  } catch (e) {
    // Timed out or lost: ask the provider to drop the job so we are not billed for audio nobody receives.
    if (job.cancel_url) { try { await f(queueUrl(job.cancel_url), { method: "PUT", headers, redirect: "error", signal: AbortSignal.timeout(5000) }); } catch { /* best effort */ } }
    throw e;
  }
  const out = await json(responseUrl);
  const audio = await f(audioUrl(out?.audio?.url), { redirect: "error", signal: opts.signal });
  if (!audio.ok) { await audio.body?.cancel().catch(() => {}); throw new Error(`Provider audio returned ${audio.status}`); }
  return readBytes(audio, MAX_AUDIO);
}
