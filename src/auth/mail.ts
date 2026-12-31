/**
 * Sign-up and password emails. SonicWave has no mail account of its own, so SonicStream sends them:
 *   V12_MAIL_URL   SonicStream's /api/ecosystem/mail
 *   V12_MAIL_KEY   shared with SonicStream for this and nothing else (V12_MAIL_SONICWAVE_KEY there)
 * SonicStream only accepts links to SonicWave's own addresses, whoever holds the key.
 */
import { createHmac } from "node:crypto";

const SELF = "sonicwave";
type Env = Record<string, string | undefined>;
export interface Mail { to: string; subject: string; text: string; button: string; url: string }

async function post(body: string, env: Env): Promise<Response | null> {
  const url = env.V12_MAIL_URL, key = env.V12_MAIL_KEY;
  if (!url || !key || key.length < 32) return null;
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", key).update(`${t}.${body}`).digest("hex");
  return fetch(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), body,
    headers: { "content-type": "application/json", "V12-Signature": `t=${t},v1=${v1}`, "X-V12-Service": SELF } });
}

const safe = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Throws when the message was not handed over, so the caller can say so in the log. */
export async function sendMail(m: Mail, env: Env = process.env): Promise<void> {
  const html = `<div style="background:#f4f6fb;padding:32px;font-family:Arial,sans-serif;color:#14213d"><div style="max-width:480px;margin:0 auto;background:#fff;border-radius:16px;padding:32px">
<p style="font-size:22px;font-weight:800;margin:0 0 16px">SonicWave</p><p style="font-size:16px;line-height:1.5">${safe(m.text)}</p>
<p style="margin:28px 0"><a href="${safe(m.url)}" style="background:#4f46e5;color:#fff;padding:14px 24px;border-radius:10px;text-decoration:none;font-weight:700">${safe(m.button)}</a></p>
<p style="font-size:13px;color:#5b6478">If you did not ask for this, you can ignore it.</p></div></div>`;
  const res = await post(JSON.stringify({ to: m.to, subject: m.subject, html, text: `${m.text}\n\n${m.url}\n\nIf you did not ask for this, you can ignore it.` }), env);
  if (!res) throw new Error("mail is not set up (V12_MAIL_URL, V12_MAIL_KEY)");
  if (!res.ok) throw new Error(`mail relay answered ${res.status}`);
}

/** An empty message is refused only after the key has been accepted, so this proves the link without sending anything. */
export async function checkMail(env: Env = process.env): Promise<string> {
  try {
    const res = await post("{}", env);
    if (!res) return "NOT WORKING: V12_MAIL_URL and V12_MAIL_KEY are not both set";
    return res.status === 400 ? "OK" : `NOT WORKING: ${res.status}`;
  } catch { return "NOT WORKING: network error"; }
}
