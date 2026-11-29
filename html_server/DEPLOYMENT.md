# Clinic Web Server — Deployment & Operations Runbook

Practical reference for running `html_server/` on the DietPi (Raspberry Pi),
including every command used to set it up and the exact fixes applied when
things broke. See [`CLAUDE.md`](../CLAUDE.md) in the repo root for the
*code-level* "why" behind each module — this file is the operational
"how do I run/fix this" counterpart.

---

## 1. One-time setup on a fresh Pi

```bash
git clone https://github.com/davidwende/clinic.git ~/clinic
```

(or, if already cloned: `cd ~/clinic && git pull origin master`)

```bash
cd ~/clinic && python3 -m venv html_server/venv
```

```bash
html_server/venv/bin/pip install -r html_server/requirements.txt
```

**Copy `api.txt` (Soniox API key) to the repo root manually** —
`.gitignore`d on purpose, so it never travels via git. Every fresh clone
(or new machine) needs this file placed by hand at `~/clinic/api.txt`:

```bash
ls -la ~/clinic/api.txt
```

It must be **readable by the `dietpi` user** (the systemd service's
`User=`) — if copied with `sudo cp`, fix ownership:

```bash
sudo chown dietpi:dietpi ~/clinic/api.txt
```

Missing or unreadable `api.txt` crashes the whole app on startup (`app/config.py`
reads it at import time) — see §8.1.

Confirm the database is reachable (production points at mysql via
`Config/config.toml`):

```bash
mysql -h 100.88.127.39 -u david -posnat123 clinic -e "select 1"
```

Create login account(s) for the web app (separate from desktop-app users in
`Config/config.toml`):

```bash
html_server/venv/bin/python html_server/manage_users.py <username> --role admin
```

Generate a session-cookie secret key (used once, below, in the systemd unit):

```bash
python3 -c "import secrets; print(secrets.token_hex(32))"
```

---

## 2. Running it permanently (systemd)

Unit file at `/etc/systemd/system/clinic-web.service`:

```ini
[Unit]
Description=Clinic web server
After=network-online.target mysql.service
Wants=network-online.target

[Service]
Type=simple
User=dietpi
WorkingDirectory=/home/dietpi/clinic
Environment=PYTHONPATH=html_server
Environment=CLINIC_WEB_SECRET_KEY=<the generated secret key>
ExecStart=/home/dietpi/clinic/html_server/venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8000
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now clinic-web
```

### Everyday commands

Restart after a deploy (takes ~30s+ if the service is crash-looping —
check logs if it's unusually slow):

```bash
sudo systemctl restart clinic-web
```

Check it's actually up:

```bash
sudo systemctl status clinic-web
```

Read the real error on any failure (the Python traceback lives here, not
in `systemctl status`):

```bash
sudo journalctl -u clinic-web -n 50 --no-pager
```

---

## 3. HTTPS via Tailscale Serve

**The app is only reachable securely at `https://dietpi4.tail2ccf21.ts.net`
(no port) — not `http://100.88.127.39:8000`.** Browser microphone access
(`getUserMedia`, used by speech-to-text) flatly does not work over plain
HTTP on a non-localhost origin, and the browser will show "Not Secure" /
SSL errors if you try the wrong URL. Specifically:
- `https://100.88.127.39:8000` → fails ("SSL received a record that
  exceeded the maximum permissible length") — that's a TLS handshake
  against a plain-HTTP port, always fails.
- `https://dietpi4.tail2ccf21.ts.net:8000` → same failure — `:8000` is the
  *internal* plain-HTTP port Tailscale Serve proxies *to*; the public HTTPS
  endpoint is on the standard port 443, implied by leaving the port off.
- `https://dietpi4.tail2ccf21.ts.net` (no port) → correct.

One-time tailnet-wide setting (not run from the Pi — in the browser):
1. Tailscale admin console → **DNS** tab: https://login.tailscale.com/admin/dns
   (or **Settings** tab if not there — Tailscale has moved this around)
2. Enable **HTTPS Certificates**.

Then, on the Pi:

```bash
sudo tailscale serve --bg 8000
```

```bash
tailscale serve status
```

Expected output:

```
https://dietpi4.tail2ccf21.ts.net (tailnet only)
|-- / proxy http://127.0.0.1:8000
```

If `tailscale serve --bg 8000` says `Serve is not enabled on your tailnet`,
the HTTPS Certificates step above hasn't been done yet.

Once `https_only` is desired on the session cookie too (recommended, now
that HTTPS actually works): set `https_only=True` on the `SessionMiddleware`
in `html_server/app/main.py` — do this *after* confirming Tailscale Serve
works, not before, or login breaks over the interim plain-HTTP URL.

---

## 4. Deploying a code update

Order matters — pulling after restarting serves stale code with no warning:

```bash
cd ~/clinic && git pull origin master
```

```bash
sudo systemctl restart clinic-web
```

**Hard-refresh the browser** (Ctrl+Shift+R) — `RevalidateStaticFiles` in
`app/main.py` forces revalidation, but a stale service worker or aggressive
browser cache can still serve old JS otherwise.

To verify the *server* actually has new code before even opening a browser
(bypasses browser cache entirely, since `curl` talks to the server
directly) — pick any distinctive string from the file you just changed:

```bash
curl -s https://dietpi4.tail2ccf21.ts.net/static/js/speech_to_text.js | grep -c "some-string-only-in-the-new-version"
```

`1` = server has it, browser-side issue if nothing shows; `0` = the pull/
restart didn't actually pick up the new commit (check `git log -1 --oneline`
in `~/clinic` on the Pi, and that restart happened *after* the pull, not
before).

---

## 5. Managing login accounts

```bash
html_server/venv/bin/python html_server/manage_users.py <username> --role admin   # create, or reset password + role
html_server/venv/bin/python html_server/manage_users.py <username> --set-role user # change role only, password untouched
html_server/venv/bin/python html_server/manage_users.py <username> --delete        # remove the account
```

Accounts live in `html_server/data/users.json` (gitignored, bcrypt-hashed,
not the same accounts as the desktop app's `Config/config.toml`).

---

## 6. Speech-to-text (Soniox) — what it needs and how it actually works

### Requirements
- `api.txt` at the repo root (see §1) — the permanent Soniox key. Never
  committed, never sent to the browser. `app/config.py` reads it into
  `SONIOX_API_KEY` at startup.
- **HTTPS** (see §3) — `getUserMedia` requires a secure origin.
- Outbound internet from the Pi (`https://api.soniox.com`, to mint
  temporary keys) and from the client browser (`wss://stt-rt.soniox.com`,
  to stream audio).

### How it works (for future debugging)
1. Browser asks `POST /api/speech/token` (`app/speech/routes.py`) → server
   mints a short-lived, single-purpose Soniox temp key using the permanent
   one, returns only the temp key.
2. Browser opens `wss://stt-rt.soniox.com/transcribe-websocket`, authenticating
   via the WS *subprotocols list* (`["soniox-api-key", tempKey]`) — browser
   JS can't set custom WS headers, so this is Soniox's documented
   browser-safe auth method.
3. Sends one JSON config message — critically including
   `enable_endpoint_detection: true`. **Without this, tokens never finalize
   at all**, confirmed by live testing: `final_audio_proc_ms` stayed `0` for
   an entire recording regardless of anything else. This was the actual
   root cause of "no text appears" after everything else was already working.
4. Streams raw PCM16 mono audio as binary WS frames (captured via
   `ScriptProcessorNode`, not `MediaRecorder` — avoids webm/opus
   cross-browser/Safari quirks).
5. On stop, sends `{"type": "finalize"}` — Soniox's actual documented
   manual-finalize message, forcing any still-pending words to finalize
   before closing. (An earlier attempt sent an empty binary frame instead,
   guessing at a generic "end of audio" convention — confirmed live that
   it did nothing.)
6. Incoming messages carry a `tokens` array; only tokens with `is_final:
   true` **and** `end_ms > t.start_ms` get appended to the field. The
   `end_ms > start_ms` check filters out Soniox's own control/marker tokens
   (observed live: `<end>`, `<fin>`, both reported as `is_final: true` with
   `start_ms === end_ms === 0`) — without it, those literal strings would
   get typed into the field. Confirmed tokens are *not* cumulative across
   messages, so this per-message append doesn't double up already-finalized
   words.

Wired up on exactly three fields: Description of Pain (Current Complaint
tab), Tests, Recommendations — not Examination.

### Debugging checklist if it breaks again
1. `curl ... | grep -c <marker-string>` (§4) — confirm the server has the
   code you think it has, before anything else.
2. Browser DevTools console, opened **before** clicking the mic button, on
   the **same tab**. Every step logs a `[speech] ...` line (script load,
   button creation, click, mic permission, temp key, audioCtx state, ws
   open/message/close, frames sent) — the first missing line tells you
   exactly where it stopped working.
3. Confirm the URL is the HTTPS `.ts.net` one (§3), not the bare IP:port.
4. If tokens arrive but nothing ever finalizes: check `enable_endpoint_detection`
   is still in the config message, and that `stop()` still sends
   `{"type": "finalize"}`.

---

## 7. Known gotchas (things that already bit us once)

- **`api.txt` missing/unreadable on the Pi → total outage.** `app/config.py`
  reads it at import time; a missing file or wrong permissions crashes the
  app immediately on every start, which combined with `Restart=on-failure`
  looks like a slow/hanging `systemctl restart`. Check `journalctl` first
  (§2), always.
- **`html_server/requirements.txt` used to assume you'd reuse `../venv`**
  for `pony`/`tomli`/`pyisemail`/a mysql driver — now lists them explicitly,
  but if you ever see `ModuleNotFoundError: No module named 'pony'` on a
  *fresh* venv, that's this: `html_server/venv/bin/pip install pony tomli pyisemail pymysql`.
- **Pony ORM + Python 3.13**: had a real incompatibility
  (`AttributeError: '_pickle.Pickler' object attribute 'persistent_id' is
  read-only`) fixed in Pony **0.7.20** (Aug 2026). If a fresh Pi image ships
  a newer Python and pony breaks, check `pip show pony` and upgrade.
- **Pulling code and restarting out of order** serves stale JS/Python with
  no warning — always pull *then* restart, and hard-refresh the browser
  (§4).
- **`https://<ip>:8000` and `https://<tailnet-hostname>:8000` both fail** —
  only the bare `https://dietpi4.tail2ccf21.ts.net` (no port) is correct
  (§3).

---

## 8. Quick reference

| What | Value |
|---|---|
| Repo on Pi | `~/clinic` (i.e. `/home/dietpi/clinic`) |
| Service name | `clinic-web` |
| Internal port | `8000` (plain HTTP, localhost-equivalent trust) |
| Public HTTPS URL | `https://dietpi4.tail2ccf21.ts.net` |
| Tailscale IP (plain HTTP, insecure) | `http://100.88.127.39:8000` |
| Service user | `dietpi` |
| Python venv | `html_server/venv` |
| Soniox key file | `~/clinic/api.txt` (gitignored, copy manually) |
| Web login accounts | `html_server/data/users.json` (gitignored) |
| systemd unit | `/etc/systemd/system/clinic-web.service` |
