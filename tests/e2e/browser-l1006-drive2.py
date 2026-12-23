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

with wave.open("/tmp/tone.wav", "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(44100)
    w.writeframes(b"".join(struct.pack("<hh", int(12000*math.sin(2*math.pi*440*i/44100)), int(12000*math.sin(2*math.pi*660*i/44100))) for i in range(88200)))

ts = str(int(time.time())); USER = ("midi%s@example.com" % ts, "password-12345")
errors = []
def mk(browser, label):
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(label + " pageerror: " + str(e)))
    page.on("console", lambda m: errors.append(label + " console." + m.type + ": " + m.text) if m.type == "error" else None)
    return ctx, page

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True,
        args=["--no-sandbox", "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])

    # ---------- A. legacy IndexedDB v1 -> v2 upgrade
    ctxL, L = mk(browser, "legacy")
    L.goto(BASE + "/legacy")
    L.evaluate("""async () => {
      const n=12000, buf=new ArrayBuffer(44+n*2), v=new DataView(buf); const s=(p,t)=>{for(let i=0;i<t.length;i++)v.setUint8(p+i,t.charCodeAt(i));};
      s(0,'RIFF');v.setUint32(4,36+n*2,true);s(8,'WAVE');s(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,48000,true);v.setUint32(28,96000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);s(36,'data');v.setUint32(40,n*2,true);
      for(let i=0;i<n;i++)v.setInt16(44+i*2,Math.round(Math.sin(i*2*Math.PI*330/48000)*3000),true);
      const conn=await new Promise((res,rej)=>{const r=indexedDB.open('sonicwave-studio-l1002',1);r.onupgradeneeded=()=>{r.result.createObjectStore('assets');r.result.createObjectStore('projects');};r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});
      await new Promise((res,rej)=>{const tx=conn.transaction(['projects','assets'],'readwrite');tx.objectStore('assets').put(new Blob([buf],{type:'audio/wav'}),'local:legacy');
        tx.objectStore('projects').put({id:'legacy-project',name:'L100.2 previous session',updatedAt:1,state:{name:'L100.2 previous session',bpm:120,masterGainDb:-3,sampleRate:48000,tracks:[{id:'lt',name:'Legacy',gainDb:0,pan:0,muted:false,solo:false,clips:[{id:'lc',name:'Legacy sound',src:'local:legacy',startTime:0,sourceOffsetSec:0,durationSec:.25}]}]}},'legacy-project');
        tx.oncomplete=res;tx.onerror=()=>rej(tx.error);});
      conn.close(); localStorage.setItem('sw-last-local-project','legacy-project'); }""")
    L.goto(BASE + "/studio/")
    until(L, "document.querySelector('#session-name').value==='L100.2 previous session' && document.querySelectorAll('.clip').length===1", 20000)
    step("v1 IndexedDB project survives the v2 upgrade with its audio", L.locator(".clip.missing").count() == 0)
    L.click("#play"); until(L, "parseFloat(document.querySelector('#master-peak').style.width)>0", 8000)
    ver = L.evaluate("async()=>{const d=await new Promise(r=>{const q=indexedDB.open('sonicwave-studio-l1002');q.onsuccess=()=>r(q.result);});const v=d.version;d.close();return v;}")
    step("legacy audio plays after upgrade; DB is version 2", ver == 2, ver); ctxL.close()

    # ---------- B. local MIDI, recovery, backup, record
    ctx, a = mk(browser, "local")
    a.goto(BASE + "/studio/"); until(a, "document.querySelectorAll('.clip').length===8", 30000)
    a.click("#nav-projects"); a.get_by_placeholder("New session name").fill("Recovery session"); a.get_by_role("button", name="Create session").click()
    until(a, "document.querySelector('#session-name').value==='Recovery session'")
    a.click("#add-midi")
    a.get_by_label("Instrument", exact=True).select_option("pluck"); a.get_by_role("button", name="Fill example").click()
    a.get_by_role("button", name="C4 step 2", exact=True).click()
    d4 = a.get_by_role("button", name="D4 step 2", exact=True); d4.click()
    step("piano roll: instrument, example fill, note toggle", d4.get_attribute("aria-pressed") == "true")
    a.screenshot(path="/tmp/studio-3-pianoroll.png")
    a.get_by_role("button", name="Add MIDI clip").click()
    until(a, "document.querySelectorAll('.clip').length===1"); until(a, "document.querySelector('#save-status').textContent==='Recovery saved'", 10000)
    step("MIDI clip lands on the timeline; draft journal written", True)
    a.click("#play"); until(a, "parseFloat(document.querySelector('#master-peak').style.width)>0", 8000); a.click("#stop")
    step("MIDI plays audibly (master meter)", True)
    a.reload(); until(a, "document.querySelectorAll('.clip').length===1 && document.querySelector('#save-status').textContent==='Recovery saved'", 20000)
    step("unsaved session recovered after reload", a.input_value("#session-name") == "Recovery session")
    a.get_by_role("button", name="Edit MIDI pattern").click()
    step("recovered MIDI pattern is still editable (instrument + note)", a.get_by_label("Instrument", exact=True).input_value() == "pluck" and a.get_by_role("button", name="D4 step 2", exact=True).get_attribute("aria-pressed") == "true")
    a.click("#dialog-close")
    a.set_input_files("#file-input", "/tmp/tone.wav"); until(a, "document.querySelectorAll('.clip').length===2", 15000)
    a.click("#save"); until(a, "document.querySelector('#save-status').textContent==='Local session'", 8000)
    a.click("#nav-projects")
    with a.expect_download() as d: a.get_by_role("button", name="Download portable backup").click()
    raw = open(d.value.path(), "rb").read(); j = json.loads(raw)
    step("portable backup contains audio + MIDI", j["format"] == "sonicwave-project" and len(j["assets"]) == 1 and j["state"]["tracks"][0]["clips"][0]["midi"]["instrument"] == "pluck", "%d bytes" % len(raw))
    open("/tmp/r.swproject", "wb").write(raw); a.set_input_files("#backup-input", "/tmp/r.swproject")
    until(a, "document.querySelector('#session-name').value==='Recovery session (restored)'", 15000)
    step("backup restores as a new local project with both clips", a.locator(".clip").count() == 2)
    # tampered backup is refused
    j2 = json.loads(raw); j2["assets"][0]["sha256"] = "0" * 64; open("/tmp/t.swproject", "w").write(json.dumps(j2))
    a.click("#nav-projects"); a.set_input_files("#backup-input", "/tmp/t.swproject"); a.wait_for_timeout(1500)
    step("tampered backup is rejected", a.input_value("#session-name") == "Recovery session (restored)" and a.locator("#message.error").count() == 1, txt(a, "#message"))
    if a.locator("#dialog").evaluate("e=>e.open"): a.click("#dialog-close")
    a.click("#export")
    with a.expect_download() as d: a.get_by_role("button", name="Export on this device").click()
    wavb = open(d.value.path(), "rb").read(); step("export after restore is a non-silent stereo WAV", wavb[:4] == b"RIFF" and any(wavb[44:]) )
    a.click("#dialog-close")
    a.click("#nav-setup"); a.get_by_text("Play arrangement while recording (overdub)").wait_for()
    a.get_by_label("Recording compensation (ms)").fill("20"); a.get_by_label("Recording compensation (ms)").press("Tab"); a.get_by_role("button", name="Done").click()
    a.get_by_role("button", name="Record microphone", exact=True).click(); a.get_by_role("button", name="Stop microphone recording", exact=True).wait_for()
    a.wait_for_timeout(700); a.get_by_role("button", name="Stop microphone recording", exact=True).click()
    until(a, "document.querySelectorAll('.clip').length===3", 15000)
    step("fake-input microphone overdub becomes a clip", True); ctx.close()

    # ---------- C. cloud: MIDI + audio saved, validated, reopened, rendered by the real worker
    ctx, c = mk(browser, "cloud")
    c.goto(BASE + "/studio/"); until(c, "document.querySelectorAll('.clip').length===8", 30000)
    c.click("#account"); c.fill("#dialog-content input[type=email]", USER[0]); c.fill("#dialog-content input[type=password]", USER[1])
    c.locator("#dialog-content button", has_text="Create an account").first.click(); c.locator("#dialog-content button[type=submit]").click()
    c.wait_for_selector("#dialog-title:has-text('Projects')"); c.fill("#dialog-content input[placeholder='New session name']", "Cloud MIDI Mix"); c.locator("#dialog-content button[type=submit]").click()
    until(c, "document.querySelector('#connection-label').textContent==='Cloud project'", 15000)
    c.click("#add-track"); c.set_input_files("#file-input", "/tmp/tone.wav"); until(c, "document.querySelectorAll('.clip').length===1", 20000)
    c.click("#add-midi"); c.get_by_role("button", name="Fill example").click(); c.get_by_role("button", name="Add MIDI clip").click()
    until(c, "document.querySelectorAll('.clip').length===2", 10000)
    c.click("#save"); until(c, "document.querySelector('#save-status').textContent==='Cloud saved'", 15000)
    step("cloud save accepts audio + embedded MIDI", txt(c, "#message") == "Session saved", txt(c, "#message"))
    tok = api("POST", "/api/auth/login", None, {"email": USER[0], "password": USER[1]})[1]["token"]
    pid = api("GET", "/api/projects", tok)[1][0]["id"]; st, proj = api("GET", "/api/projects/" + pid, tok)
    clips = [cl for t in proj["state"]["tracks"] for cl in t["clips"]]; mclip = next(cl for cl in clips if "midi" in cl)
    step("server stored the pattern and its midi: source id", re.match(r"^midi:[0-9a-f-]{36}$", mclip["src"]) and mclip["midi"]["notes"], mclip["midi"]["instrument"])
    # forge: a clip whose pattern is out of budget / mismatched must be refused by the API
    forged = json.loads(json.dumps(proj["state"])); forged["tracks"][0]["clips"].append({"id": "evil", "src": "uploads/someone-else/x.wav", "startTime": 0})
    st, r = api("PATCH", "/api/projects/" + pid, tok, {"expectedVersion": proj["version"], "op": {"type": "STUDIO_SAVE", "nextState": forged}})
    step("API refuses a forged foreign-media clip", st == 403, (st, r))
    forged2 = json.loads(json.dumps(proj["state"])); forged2["tracks"][0]["clips"].append({"id": "m2", "src": "audio-key", "midi": mclip["midi"], "startTime": 0, "durationSec": 1})
    st, r = api("PATCH", "/api/projects/" + pid, tok, {"expectedVersion": proj["version"], "op": {"nextState": forged2}})
    step("API refuses a MIDI pattern on a non-midi source", st == 400, (st, r))

    c.reload(); c.goto(BASE + "/studio/"); until(c, "document.querySelectorAll('.clip').length>=8", 30000)
    c.click("#account"); c.fill("#dialog-content input[type=email]", USER[0]); c.fill("#dialog-content input[type=password]", USER[1]); c.locator("#dialog-content button[type=submit]").click()
    c.wait_for_selector("#dialog-title:has-text('Projects')")
    c.locator("#dialog-content .project-card", has_text="Cloud MIDI Mix").locator("button", has_text="Open").click()
    until(c, "document.querySelectorAll('.clip').length===2 && !document.querySelector('.clip.missing')", 20000)
    step("reopened cloud project: audio streamed and MIDI synthesised, nothing missing", True)
    c.click("#export"); c.locator("#dialog-content button", has_text="Queue cloud render").click()
    until(c, "document.querySelector('#dialog-content').textContent.includes('Cloud WAV ready')", 60000)
    href = c.locator("#dialog-content a", has_text="Download rendered WAV").get_attribute("href")
    wavb = urllib.request.urlopen(href).read()
    step("cloud render (real worker + ffmpeg: audio + MIDI) returns a WAV", wavb[:4] == b"RIFF" and wavb[8:12] == b"WAVE" and len(wavb) > 100000, "%d bytes" % len(wavb))
    ch, rate = struct.unpack("<HI", wavb[22:24] + wavb[24:28]); step("render is 24-bit stereo", ch == 2 and struct.unpack("<H", wavb[34:36])[0] == 24, (ch, rate))
    c.locator("#dialog-content button", has_text="Recent cloud renders").click()
    until(c, "document.querySelector('.render-history .project-card')", 15000)
    step("Recent cloud renders lists the completed render from its durable receipt", c.locator(".render-history .project-card").count() >= 1, txt(c, ".render-history .project-card")[:60])
    c.locator(".render-history button", has_text="Get WAV link").first.click()
    until(c, "document.querySelector('.render-history a.button')", 15000)
    href2 = c.locator(".render-history a.button").first.get_attribute("href")
    w2 = urllib.request.urlopen(href2).read()
    step("history entry re-issues a downloadable WAV link", w2[:4] == b"RIFF" and len(w2) > 100000, "%d bytes" % len(w2))
    c.click("#dialog-close"); ctx.close(); browser.close()

bad = [e for e in errors if "favicon" not in e and "Failed to load resource" not in e]
step("no page errors / CSP violations", not bad, bad[:6])
fails = [r for r in results if not r[1]]; print("\n%d checks, %d failed" % (len(results), len(fails))); sys.exit(1 if fails else 0)
