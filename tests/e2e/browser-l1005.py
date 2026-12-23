import json, math, struct, sys, time, wave, urllib.request, re
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:18080"
results = []
def step(name, ok, detail=""):
    results.append((name, ok, detail)); print(("PASS " if ok else "FAIL ") + name + (" — " + str(detail) if detail else ""), flush=True)
def until(page, expr, timeout=15000):
    end = time.time() + timeout / 1000
    while time.time() < end:
        try:
            if page.evaluate("() => !!(" + expr + ")"): return True
        except Exception: pass
        page.wait_for_timeout(120)
    raise TimeoutError("timed out waiting for: " + expr[:140])
def txt(page, sel): return page.locator(sel).inner_text()
def api(method, path, token=None, body=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={**({"Authorization": "Bearer " + token} if token else {}), **({"Content-Type": "application/json"} if body is not None else {})})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b"null")

with wave.open("/tmp/tone1s.wav", "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000)
    w.writeframes(b"".join(struct.pack("<hh", int(9000*math.sin(2*math.pi*440*i/48000)), int(9000*math.sin(2*math.pi*440*i/48000))) for i in range(48000)))

ts = str(int(time.time())); USER = ("qual%s@example.com" % ts, "password-12345")
errors = []
def mk(browser, label):
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(label + " pageerror: " + str(e)))
    page.on("console", lambda m: errors.append(label + " console." + m.type + ": " + m.text) if m.type == "error" else None)
    return ctx, page


def fx_setup(a, ceiling="-12"):
    a.locator("#mixer-effects").click()
    a.get_by_label("Enable Three-band parametric EQ", exact=True).check(); a.get_by_label("Mid frequency (Hz)", exact=True).fill("440"); a.get_by_label("Mid gain (dB)", exact=True).fill("6"); a.get_by_label("Mid gain (dB)", exact=True).press("Tab")
    a.get_by_label("Enable Feedback delay", exact=True).check(); a.get_by_label("Delay time (ms)", exact=True).fill("100"); a.get_by_label("Feedback", exact=True).fill("0.4"); a.get_by_label("Delay wet mix", exact=True).fill("0.5"); a.get_by_label("Delay wet mix", exact=True).press("Tab")
    a.get_by_label("Enable Room reverb", exact=True).check(); a.get_by_label("Reverb wet mix", exact=True).fill("0.15"); a.get_by_label("Reverb wet mix", exact=True).press("Tab")
    a.get_by_role("button", name="Apply effects").click(); until(a, "!document.querySelector('#dialog').open")
    a.locator("#mixer-automation").click()
    t = a.get_by_label("Automation time (seconds)", exact=True); v = a.get_by_label("Automation value", exact=True); add = a.get_by_role("button", name="Add / update point", exact=True)
    t.fill("0"); v.fill("-24"); add.click(); t.fill("1"); v.fill("0"); add.click()
    step("automation lane holds two points", a.locator(".automation-point").count() == 2)
    a.get_by_label("Automation lane", exact=True).select_option("delayMix"); t.fill("0"); v.fill(".1"); add.click(); t.fill("1"); v.fill(".6"); add.click()
    a.get_by_role("button", name="Apply automation").click(); until(a, "!document.querySelector('#dialog').open")
    a.get_by_role("button", name="Effects Master", exact=True).click(); a.get_by_label("Ceiling (dBFS)", exact=True).fill(ceiling); a.get_by_label("Ceiling (dBFS)", exact=True).press("Tab")
    a.get_by_role("button", name="Apply effects").click(); until(a, "!document.querySelector('#dialog').open")

def wav_stats(b, bits):
    assert b[:4] == b"RIFF"
    p = 12; data = None
    while p + 8 <= len(b):
        tag = b[p:p+4]; ln = struct.unpack("<I", b[p+4:p+8])[0]
        if tag == b"fmt ": ch, rate = struct.unpack("<HI", b[p+10:p+16]); width = struct.unpack("<H", b[p+22:p+24])[0]
        if tag == b"data": data = (p + 8, min(ln, len(b) - p - 8)); break
        p += 8 + ln + (ln % 2)
    start, size = data; bps = width // 8; frames = size // (bps * ch)
    def smp(i, c):
        o = start + (i * ch + c) * bps
        return int.from_bytes(b[o:o+bps], "little", signed=True) / float(1 << (width - 1))
    peak = 0.0; tail = 0.0; early = 0.0; late = 0.0
    for i in range(0, frames, 7):
        s = abs(smp(i, 0)); peak = max(peak, s)
        if rate * 1.02 < i < rate * 1.4: tail += s
        if i < rate * .2: early += s
        if rate * .8 < i < rate: late += s
    return dict(ch=ch, rate=rate, width=width, secs=frames / rate, peak=peak, tail=tail, early=early, late=late)


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True, args=["--no-sandbox", "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required"])
    ctx, a = mk(browser, "local")
    a.goto(BASE + "/studio/"); until(a, "document.querySelectorAll('.clip').length===8", 30000)
    a.locator("#nav-projects").click(); a.get_by_placeholder("New session name").fill("Quality Mix"); a.get_by_role("button", name="Create session").click()
    until(a, "document.querySelector('#session-name').value==='Quality Mix'")
    a.set_input_files("#file-input", "/tmp/tone1s.wav"); until(a, "document.querySelectorAll('.clip').length===1 && document.querySelector('#save-status').textContent==='Recovery saved'", 20000)
    a.get_by_role("button", name="Effects Master", exact=True).click(); a.get_by_label("Ceiling (dBFS)", exact=True).fill("-12"); a.get_by_label("Ceiling (dBFS)", exact=True).press("Tab")
    a.get_by_role("button", name="Apply effects").click(); until(a, "!document.querySelector('#dialog').open")
    a.locator("#export").click(); a.get_by_role("button", name="Analyze mix").click()
    until(a, "document.querySelector('.quality-results')", 60000)
    tiles = a.locator(".quality-tile strong").all_inner_texts()
    step("browser analysis shows LUFS, sample peak and true peak", len(tiles) == 3 and all(t != "—" for t in tiles), tiles)
    peak = float(tiles[1]); tp = float(tiles[2]); step("peak within master ceiling (-12 dBFS) and true peak >= sample peak - 0.1", peak <= -11.9 and tp >= peak - 0.1, (peak, tp))
    step("analysis states no normalization was applied", "no normalization" in a.locator(".quality-results").inner_text().lower())
    a.locator("#dialog-close").click(); ctx.close()

    ctx, c = mk(browser, "cloud")
    c.goto(BASE + "/studio/"); until(c, "document.querySelectorAll('.clip').length===8", 30000)
    c.click("#account"); c.fill("#dialog-content input[type=email]", USER[0]); c.fill("#dialog-content input[type=password]", USER[1])
    c.locator("#dialog-content button", has_text="Create an account").first.click(); c.locator("#dialog-content button[type=submit]").click()
    c.wait_for_selector("#dialog-title:has-text('Projects')"); c.fill("#dialog-content input[placeholder='New session name']", "Cloud Quality"); c.locator("#dialog-content button[type=submit]").click()
    until(c, "document.querySelector('#connection-label').textContent==='Cloud project'", 15000)
    c.click("#add-track"); c.set_input_files("#file-input", "/tmp/tone1s.wav"); until(c, "document.querySelectorAll('.clip').length===1", 20000)
    c.click("#save"); until(c, "document.querySelector('#save-status').textContent==='Cloud saved'", 15000)
    c.click("#export"); c.locator("#dialog-content button", has_text="Queue cloud render").click()
    until(c, "document.querySelector('#dialog-content').textContent.includes('Cloud WAV ready')", 90000)
    until(c, "document.querySelector('.quality-results')", 10000)
    t = c.locator(".quality-tile strong").all_inner_texts(); box = c.locator(".quality-results").inner_text()
    step("cloud dialog shows encoded-WAV LUFS, sample peak and true peak", len(t) == 3 and all(x != "—" for x in t) and "Encoded cloud WAV" in box, t)
    c.click("#dialog-close"); ctx.close(); browser.close()
bad = [e for e in errors if "favicon" not in e and "Failed to load resource" not in e]
step("no page errors / CSP violations", not bad, bad[:6])
fails = [r for r in results if not r[1]]; print("\n%d checks, %d failed" % (len(results), len(fails))); sys.exit(1 if fails else 0)
