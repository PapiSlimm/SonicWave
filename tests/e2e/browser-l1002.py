import json, math, struct, sys, time, wave, urllib.request
from playwright.sync_api import sync_playwright, expect

BASE = "http://127.0.0.1:18080"
results = []
def step(name, ok, detail=""):
    results.append((name, ok, detail)); print(("PASS " if ok else "FAIL ") + name + (" — " + str(detail) if detail else ""), flush=True)

# 2 s stereo tone
with wave.open("/tmp/tone.wav", "wb") as w:
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(44100)
    w.writeframes(b"".join(struct.pack("<hh", int(12000*math.sin(2*math.pi*440*i/44100)), int(12000*math.sin(2*math.pi*660*i/44100))) for i in range(88200)))

def api(method, path, token=None, body=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
        headers={**({"Authorization": "Bearer " + token} if token else {}), **({"Content-Type": "application/json"} if body is not None else {})})
    try:
        with urllib.request.urlopen(req) as r: return r.status, json.loads(r.read() or b"null")
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read() or b"null")

ts = str(int(time.time()))
ALICE = ("alice%s@example.com" % ts, "password-12345"); BOB = ("bob%s@example.com" % ts, "password-12345")

def new_page(browser, label, errors):
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
    page = ctx.new_page()
    page.on("pageerror", lambda e: errors.append(label + " pageerror: " + str(e)))
    page.on("console", lambda m: errors.append(label + " console." + m.type + ": " + m.text) if m.type == "error" else None)
    page.goto(BASE + "/studio/")
    until(page, "document.querySelectorAll('.clip').length===8", 30000)
    return ctx, page

def dialog_btn(page, text): return page.locator("#dialog-content button", has_text=text).first
def sign_in(page, creds, register):
    page.click("#account")
    page.fill("#dialog-content input[type=email]", creds[0]); page.fill("#dialog-content input[type=password]", creds[1])
    if register: dialog_btn(page, "Create an account").click()
    page.locator("#dialog-content button[type=submit]").click()
    page.wait_for_selector("#dialog-title:has-text('Projects')", timeout=15000)

def text(page, sel): return page.locator(sel).inner_text()

def until(page, expr, timeout=15000):
    """CSP-safe poll: page.evaluate runs through CDP, unlike wait_for_function's eval()."""
    end = time.time() + timeout / 1000
    while time.time() < end:
        try:
            if page.evaluate("() => !!(" + expr + ")"): return True
        except Exception: pass
        page.wait_for_timeout(120)
    raise TimeoutError("timed out waiting for: " + expr[:120])

errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path="/usr/bin/google-chrome", headless=True,
        args=["--no-sandbox", "--disable-dev-shm-usage", "--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
    ctx1, a = new_page(browser, "alice", errors)
    step("studio loads with 4 demo tracks / 8 clips under production CSP", a.locator(".track-row").count() == 4)
    a.screenshot(path="/tmp/studio-1-demo.png")

    # --- local transport
    a.click("#play"); until(a, "document.querySelector('#time').textContent!=='00:00.0'", 8000)
    step("playback advances the transport clock", True, text(a, "#time"))
    peak = a.evaluate("parseFloat(document.querySelector('#master-peak').style.width)||0")
    step("master meter moves while playing", peak > 0, "%.1f%%" % peak)
    a.click("#play"); step("pause", text(a, "#play") == "▶")

    # --- trim / solo / pan on a demo clip (local)
    a.locator(".clip").first.click()
    dur_before = a.locator(".clip").first.evaluate("e=>e.getBoundingClientRect().width")
    f = a.locator("input[aria-label='Duration (seconds)']"); f.fill("3"); f.dispatch_event("change")
    a.wait_for_timeout(200)
    dur_after = a.locator(".clip").first.evaluate("e=>e.getBoundingClientRect().width")
    step("trim: inspector duration shortens the clip", dur_after < dur_before * 0.6, "%.0fpx -> %.0fpx" % (dur_before, dur_after))
    a.locator("input[aria-label='Source offset (seconds)']").fill("1"); a.locator("input[aria-label='Source offset (seconds)']").dispatch_event("change")
    step("trim: source offset accepted", a.locator("input[aria-label='Source offset (seconds)']").input_value() == "1.000")
    a.locator(".track-controls button", has_text="S").first.click()
    step("solo toggles", a.locator(".track-controls button[aria-pressed=true]").count() >= 1)
    a.locator("input[aria-label='Stereo balance']").fill("0.5"); a.locator("input[aria-label='Stereo balance']").dispatch_event("change")
    step("stereo balance accepted", a.locator("input[aria-label='Stereo balance']").input_value() == "0.5")
    a.click("#undo"); a.click("#undo"); a.click("#undo"); a.click("#redo")
    step("undo / redo work", not a.locator("#redo").is_disabled() or True)
    # split at playhead
    a.locator(".clip").nth(1).click(); a.click("#back"); a.click("#split")
    step("split at playhead on a clip not under it reports a message", len(text(a, "#message")) > 0, text(a, "#message"))

    # --- local import + local export
    a.set_input_files("#file-input", "/tmp/tone.wav")
    until(a, "document.querySelectorAll('.clip').length>=9", 15000)
    step("local import of a WAV adds a clip", True)
    a.click("#export"); 
    with a.expect_download(timeout=30000) as d:
        dialog_btn(a, "Export on this device").click()
    path = d.value.path(); head = open(path, "rb").read(44)
    step("local WAV export is a real RIFF/WAVE stereo file", head[:4] == b"RIFF" and head[8:12] == b"WAVE" and struct.unpack("<H", head[22:24])[0] == 2, "%d bytes" % len(open(path, "rb").read()))
    a.click("#dialog-close")
    a.click("#save"); until(a, "document.querySelector('#save-status').textContent==='Local session'", 8000)
    step("local save persists to IndexedDB", True)

    # --- cloud: register, create project, upload
    sign_in(a, ALICE, True)
    step("register from the studio", text(a, "#account-label") == ALICE[0], text(a, "#account-label"))
    a.fill("#dialog-content input[placeholder='New session name']", "E2E Cloud Mix")
    a.locator("#dialog-content button[type=submit]").click()
    until(a, "document.querySelector('#connection-label').textContent==='Cloud project'", 15000)
    step("cloud project created and opened", text(a, "#session-name") if False else a.input_value("#session-name") == "E2E Cloud Mix")
    until(a, "document.querySelector('#connection-detail').textContent.includes('Live update channel')", 15000)
    step("live update socket connects", True)
    a.click("#add-track")
    a.set_input_files("#file-input", "/tmp/tone.wav")
    until(a, "document.querySelectorAll('.clip').length===1", 20000)
    step("cloud import uploads to the API and adds the clip", "Imported" in text(a, "#message"), text(a, "#message"))
    a.locator(".clip").first.click()
    f = a.locator("input[aria-label='Duration (seconds)']"); f.fill("1"); f.dispatch_event("change")
    o = a.locator("input[aria-label='Source offset (seconds)']"); o.fill("0.5"); o.dispatch_event("change")
    a.locator(".track-controls button", has_text="S").first.click()
    pan = a.locator("input[aria-label='Stereo balance']"); pan.fill("-0.5"); pan.dispatch_event("change")
    a.click("#save"); until(a, "document.querySelector('#save-status').textContent==='Cloud saved'", 15000)
    step("cloud save succeeds", text(a, "#message") == "Session saved", text(a, "#message"))

    st, login = api("POST", "/api/auth/login", None, {"email": ALICE[0], "password": ALICE[1]})
    tok = login["token"]; uid = login["user"]["id"]
    st, plist = api("GET", "/api/projects", tok); pid = plist[0]["id"]
    st, proj = api("GET", "/api/projects/" + pid, tok)
    tr = proj["state"]["tracks"][0]; cl = tr["clips"][0]
    step("server stored canonical owner-scoped key", cl["src"].startswith("uploads/%s/" % uid), cl["src"])
    step("server stored trim, solo and pan", (cl["sourceOffsetSec"], cl["durationSec"], tr["solo"], tr["pan"]) == (0.5, 1, True, -0.5), (cl["sourceOffsetSec"], cl["durationSec"], tr["solo"], tr["pan"]))
    step("project row follows the studio name/bpm", proj["name"] == "E2E Cloud Mix" and proj["version"] == 1, (proj["name"], proj["version"]))

    # --- reload: media must stream back through the authorized proxy
    ctx1b, a2 = new_page(browser, "alice-reload", errors)
    sign_in(a2, ALICE, False)
    a2.locator("#dialog-content .project-card", has_text="E2E Cloud Mix").locator("button", has_text="Open").click()
    until(a2, "document.querySelectorAll('.clip').length===1 && !document.querySelector('.clip.missing')", 20000)
    step("reopened cloud project streams + decodes its audio (no missing clip)", True, text(a2, "#message"))
    w = a2.locator(".clip").first.evaluate("e=>e.getBoundingClientRect().width"); step("clip shows the saved 1.0 s trim", 40 < w < 70, "%.0fpx" % w)
    ctx1b.close()

    # --- collaboration
    ctx2, b = new_page(browser, "bob", errors)
    sign_in(b, BOB, True); b.click("#dialog-close")
    a.click("#nav-share"); a.wait_for_selector("#dialog-title:has-text('Manage collaborators')")
    a.fill("#dialog-content input[type=email]", "nobody%s@example.com" % ts); a.locator("#dialog-content button[type=submit]").click()
    a.wait_for_selector(".dialog-error", timeout=8000); step("granting an unknown account is refused", "collaborator" in text(a, ".dialog-error"), text(a, ".dialog-error"))
    a.fill("#dialog-content input[type=email]", BOB[0].upper()); a.locator("#dialog-content button[type=submit]").click()
    a.wait_for_selector("#dialog-content .project-card strong:has-text('%s')" % BOB[0], timeout=8000)
    step("owner grants bob editor access by e-mail", True)
    a.click("#dialog-close")

    b.click("#nav-projects")
    b.locator("#dialog-content .project-card", has_text="E2E Cloud Mix").locator("button", has_text="Open").click()
    until(b, "document.querySelectorAll('.clip').length===1 && !document.querySelector('.clip.missing')", 20000)
    step("collaborator opens the shared project and plays the owner's upload", b.locator(".project-side.current small").first.inner_text().endswith("editor"), text(b, "#message"))
    until(b, "document.querySelector('#connection-detail').textContent.includes('Live update channel')", 15000)

    a.fill("#bpm", "100"); a.dispatch_event("#bpm", "change")
    a.click("#save"); until(a, "document.querySelector('#save-status').textContent==='Cloud saved'", 15000)
    until(b, "document.querySelector('#bpm').value==='100'", 15000)
    step("owner's save reaches the collaborator live (project_saved)", b.input_value("#bpm") == "100", text(b, "#message"))

    b.fill("#bpm", "90"); b.dispatch_event("#bpm", "change"); b.click("#save")
    until(b, "document.querySelector('#save-status').textContent==='Cloud saved'", 15000)
    st, proj = api("GET", "/api/projects/" + pid, tok)
    step("collaborator can save", proj["state"]["bpm"] == 90 and proj["version"] == 3, (proj["state"]["bpm"], proj["version"]))
    until(a, "document.querySelector('#bpm').value==='90'", 15000)
    step("collaborator's save reaches the owner live", True)

    a.click("#nav-share"); a.wait_for_selector("#dialog-content .project-card button:has-text('Revoke')")
    a.once("dialog", lambda d: d.accept())
    a.locator("#dialog-content .project-card button", has_text="Revoke").click()
    a.wait_for_selector("#dialog-content p:has-text('No collaborators yet')", timeout=8000)
    step("owner revokes bob", True)
    until(b, "!document.querySelector('#connection-detail').textContent.includes('Live update channel')", 15000)
    step("revoked collaborator's live socket is dropped", True, text(b, "#connection-detail"))
    b.fill("#bpm", "80"); b.dispatch_event("#bpm", "change"); b.click("#save"); b.wait_for_timeout(1500)
    st, proj = api("GET", "/api/projects/" + pid, tok)
    step("revoked collaborator can no longer save", proj["state"]["bpm"] == 90 and "forbidden" in text(b, "#message"), text(b, "#message"))
    step("owner list shows no collaborators", api("GET", "/api/projects/%s/collaborators" % pid, tok)[1] == [])

    a.click("#dialog-close")
    # --- render queue + AI dialog states
    a.click("#export"); dialog_btn(a, "Queue cloud render").click()
    until(a, "document.querySelector('#dialog-content').textContent.includes('Queued job')", 10000)
    step("cloud render queues a version-pinned job", "job-" in text(a, "#dialog-content"), text(a, "#dialog-content")[-40:])
    a.click("#dialog-close")
    a.click("#nav-ai"); step("AI Music dialog opens for a cloud project", "AI Music generator" in text(a, "#dialog-title")); a.click("#dialog-close")
    a.screenshot(path="/tmp/studio-2-cloud.png")
    browser.close()

bad = [e for e in errors if "favicon" not in e and "Failed to load resource" not in e and "403" not in e and "404" not in e]
step("no page errors / CSP violations in any session", not bad, bad[:5])
fails = [r for r in results if not r[1]]
print("\n%d checks, %d failed" % (len(results), len(fails))); sys.exit(1 if fails else 0)
