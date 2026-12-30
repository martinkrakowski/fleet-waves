#!/bin/sh
# Tests for bin/ocm-run. Nothing here can reach a real host or a real opencode:
#   - a fake opencode server (python3, loopback only) listens on a random port pair;
#   - a fake `opencode` and a fake `ssh` (records every call, never forwards) are first on PATH;
#   - OCM_HOST is an ssh alias that does not exist, so a tunnel attempt fails at once and is recorded.
# The FIRST checks prove those three guards and stop the file if one is missing.
# Run it as `sh`, `dash` or `zsh tests/ocm-run.test.sh`. The script under test runs under OCM_TEST_SH
# (default sh; dash passes too; the script is not meant to be run with zsh).
#
# The slowest checks run as files of their own, so that they can run beside the others: OCM_TEST_PART
# names the part this run covers. Without it this file covers `main`; tests/ocm-run-refusals.test.sh and
# tests/ocm-run-no-route.test.sh run the other two, and `OCM_TEST_PART=all sh tests/ocm-run.test.sh` runs
# everything. A check outside `if in_part ...` runs in every part.
set -u
[ -n "${ZSH_VERSION:-}" ] && emulate sh # an unmatched glob must stay a word, as in sh
PART=${OCM_TEST_PART:-main}
case $PART in main | refusals | no-route | all) ;; *) echo "OCM_TEST_PART: no such part"; exit 1 ;; esac
in_part() { [ "$PART" = "$1" ] || [ "$PART" = all ]; }
here=$(cd "$(dirname "$0")/.." && pwd)
SCRIPT=${OCM_TEST_SCRIPT:-$here/bin/ocm-run}
RUNSH=${OCM_TEST_SH:-sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/ocm-run-test.XXXXXX") || exit 1
mkdir -p "$T/bin" "$T/sessions" "$T/usage" "$T/tmp" "$T/hooks"
# Detached logs land in TMPDIR under a session id every run of this file uses: keep them apart.
TMPDIR=$T/tmp; export TMPDIR
: > "$T/aborts"; : > "$T/args.log"
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() { printf 'FAIL %s\n' "$1"; fails=$((fails + 1)); }
# wait_for <command>: until it succeeds, at most 120 s. Nothing here depends on how fast the host is:
# a test waits for the state it needs, and the limit only ends a run in which it never comes. That is
# a failure of its own. The fakes write a wait of theirs that ran out to "$T/late", checked at the end.
wait_for() { w=0; until eval "$1"; do [ "$w" -lt 1200 ] || { bad "waited 120 s in vain for: $1"; return 1; }; w=$((w + 1)); sleep 0.1; done; }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }
finish() {
  [ -n "${SRV:-}" ] && kill "$SRV" 2>/dev/null
  [ -n "${PORTS:-}" ] && kill "$PORTS" 2>/dev/null
  # Only a pid that still belongs to this test run: a recorded pid may have ended and been reused.
  for p in $(cat "$T/pids" "$T/fakepids" 2>/dev/null); do
    kill -0 "$p" 2>/dev/null || continue
    case "$(ps -o args= -p "$p" 2>/dev/null)" in
      *"$T"* | *ocm-run.test*) kill -9 "$p" 2>/dev/null ;;
    esac
  done
  rm -rf "$T"
}
trap finish EXIT

# Two free port pairs: remote R (nothing listens there) and local R+1 (the fake server); nothing
# listens on Q or Q+1 until a test starts a server there. They lie below the range the system takes
# outgoing ports from: a closed outgoing connection blocks its port for a minute, and a probe that
# connects does not see that. The helper stays and keeps the ports (Linux: bound, not listening, with
# SO_REUSEADDR set afterwards, so the servers below can use them and another run cannot pick them).
cat > "$T/ports.py" <<'PY'
import os, random, socket, sys, time
T = sys.argv[1]
top = 32767
try: top = min(top, int(open("/proc/sys/net/ipv4/ip_local_port_range").read().split()[0]) - 1)
except OSError: pass
low = 20000 if top > 21000 else 10000
def take(port):
    s = socket.socket(); s.bind(("127.0.0.1", port)); return s
kept, found = [], []
for _ in range(2000):
    if len(found) == 2: break
    c = random.randrange(low, top)
    pair = []
    try:
        for port in (c, c + 1): pair.append(take(port))
    except OSError:
        for s in pair: s.close()
        continue
    kept += pair; found.append(str(c))
if len(found) < 2: sys.exit("no free port pairs")
for s in kept:
    if sys.platform.startswith("linux"): s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    else: s.close()
open(os.path.join(T, "ports.new"), "w").write(" ".join(found) + "\n")
os.rename(os.path.join(T, "ports.new"), os.path.join(T, "ports"))
while os.path.isdir(T): time.sleep(1)
PY
python3 "$T/ports.py" "$T" > /dev/null &
PORTS=$!
wait_for '[ -s "$T/ports" ] || ! kill -0 "$PORTS" 2>/dev/null'
[ -s "$T/ports" ] || { echo "no free port pairs"; exit 1; }
read -r R Q < "$T/ports"
P=$((R + 1))

cat > "$T/server.py" <<'PY'
import base64, http.server, json, os, sys, time, urllib.parse
T, port = sys.argv[1], int(sys.argv[2])
# A session file as (kind, directory); None when it is gone. The fake client writes and removes these
# files while requests are answered, so a file that is only half written is read again, for at most 30 s.
def late(what): open(os.path.join(T, "late"), "a").write(what + "\n")
def session(name):
    end = time.monotonic() + 30
    while True:
        try: lines = open(os.path.join(T, "sessions", name)).read().split("\n")
        except FileNotFoundError: return None
        if len(lines) > 2: return lines[:2]
        if time.monotonic() > end: late("the server read a half-written session file for 30 s: " + name); return None
        time.sleep(0.01)
def sessions():
    found = ((n, session(n)) for n in sorted(os.listdir(os.path.join(T, "sessions"))))
    return [(n, s[0], s[1]) for n, s in found if s]
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, body, ctype="application/json"):
        b = body.encode(); self.send_response(code); self.send_header("Content-Type", ctype); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def auth_ok(self):
        req = os.path.join(T, "auth-required")
        if not os.path.exists(req): return True
        want = "Basic " + base64.b64encode(open(req).read().strip().encode()).decode()
        return self.headers.get("Authorization", "") == want
    def do_GET(self):
        u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query)
        open(os.path.join(T, "http.log"), "a").write("GET " + u.path + "\n")
        if u.path == "/__who": return self.send(200, "fake-opencode-server", "text/plain")
        if not self.auth_ok(): return self.send(401, '{"error":"unauthorized"}')
        if os.path.exists(os.path.join(T, "html-shell")):
            return self.send(200, "<!doctype html><html><body>v2 web ui</body></html>", "text/html; charset=utf-8")
        if u.path == "/api/info":
            if os.path.exists(os.path.join(T, "v2")):
                if os.path.exists(os.path.join(T, "v2-bad-info")):
                    return self.send(200, "[]", "application/json")
                return self.send(200, '{"version":"2.0.28"}', "application/json")
            return self.send(404, "", "text/plain")
        if u.path == "/api/session/active" and os.path.exists(os.path.join(T, "v2")):
            if os.path.exists(os.path.join(T, "broken")): return self.send(500, "boom", "text/plain")
            # "$T/active-seq": how many reads still answer normally before ONE 500, then
            # normal again — a single unreadable read at an exact position in the poll.
            sq = os.path.join(T, "active-seq")
            if os.path.exists(sq):
                try: n = int(open(sq).read().strip())
                except Exception: n = 0
                if n > 0:
                    open(sq, "w").write(str(n - 1))
                else:
                    os.remove(sq); return self.send(500, "boom", "text/plain")
            # SEATHLTH-1 switches. "wait-event": a read waits (at most 2 s) until the fake client has
            # written its provider error line ("event-written"), so the launcher sees the line at its
            # first look. "hide-n": that many reads, after the line, answer an empty list. "broken-after-
            # interrupt": once an interrupt was posted, every read is a 500.
            if os.path.exists(os.path.join(T, "wait-event")):
                for _ in range(40):
                    if os.path.exists(os.path.join(T, "event-written")): break
                    time.sleep(0.05)
            hn = os.path.join(T, "hide-n")
            if os.path.exists(hn) and os.path.exists(os.path.join(T, "event-written")):
                try: n = int(open(hn).read().strip())
                except Exception: n = 0
                if n > 0:
                    open(hn, "w").write(str(n - 1)); return self.send(200, '{"data":{}}')
            if os.path.exists(os.path.join(T, "broken-after-interrupt")) and os.path.getsize(os.path.join(T, "interrupts")) > 0:
                return self.send(500, "boom", "text/plain")
            # "second-read-busy" / "second-read-broken": counted from the first interrupt, the second
            # read lists every created session as running / answers 500.
            if os.path.getsize(os.path.join(T, "interrupts")) > 0 and (os.path.exists(os.path.join(T, "second-read-busy")) or os.path.exists(os.path.join(T, "second-read-broken"))):
                cf = os.path.join(T, "post-reads")
                n = (int(open(cf).read().strip()) if os.path.exists(cf) else 0) + 1
                open(cf, "w").write(str(n))
                if n == 2 and os.path.exists(os.path.join(T, "second-read-broken")): return self.send(500, "boom", "text/plain")
                if n >= 2 and os.path.exists(os.path.join(T, "second-read-busy")):
                    for name in os.listdir(os.path.join(T, "sessions")):
                        fp = os.path.join(T, "sessions", name); where = open(fp).read().split("\n")[1]
                        open(fp, "w").write("busy\n" + where + "\n")
            if os.path.exists(os.path.join(T, "broken-once")):
                os.remove(os.path.join(T, "broken-once")); return self.send(500, "boom", "text/plain")
            if os.path.exists(os.path.join(T, "broken-json")): return self.send(400, '{"error": "bad request"}')
            if os.path.exists(os.path.join(T, "v2-unknown-shape")): return self.send(200, '{"unexpected":123}')
            out = []
            for n, kind, where in sessions():
                # A created-but-not-yet-started session (POST, kind "created") is not
                # listed: only a session whose client has started ("busy") counts, and an
                # idle one never does. This is the readiness gap that proves D5's poll.
                if kind in ("idle", "created"): continue
                out.append('"%s":{"type":"%s"}' % (n, kind))
            return self.send(200, '{"data":{' + ",".join(out) + '}}')
        if u.path.startswith("/api/session/ses_") and u.path.endswith("/message") and os.path.exists(os.path.join(T, "v2")):
            # --usage --all-messages: "$T/usage/<id>.paged" holds the whole list, oldest first, served with
            # opencode 2.x's paging rules (read from a 2.0.28 server): limit 1 to 200, default 50; newest
            # first by default; a cursor with an order is a 400; the cursor does not carry the type;
            # next is set on every page with messages, and only an empty page has none.
            # "$T/usage/page-<n>": what the n-th page read does instead (fail, html, slow, hold, no-cursor, split, chunked, dropped);
            # "$T/usage/endless": every cursor answers the first page again.
            pf = os.path.join(T, "usage", u.path.split("/")[-2] + ".paged")
            if os.path.exists(pf):
                q = {k: v[0] for k, v in q.items()}
                nf = os.path.join(T, "usage", "page-reads")
                n = (int(open(nf).read()) if os.path.exists(nf) else 0) + 1
                open(nf, "w").write(str(n))
                sw = os.path.join(T, "usage", "page-%d" % n)
                do = open(sw).read().strip() if os.path.exists(sw) else ""
                rows = json.load(open(pf))
                if do == "fail": return self.send(500, "boom", "text/plain")
                if do == "html": return self.send(200, "<html></html>", "text/html")
                if do == "slow": time.sleep(4)
                if do == "hold":  # no answer until "$T/usage/page-release" exists
                    end = time.monotonic() + 60
                    while os.path.exists(sw) and not os.path.exists(os.path.join(T, "usage", "page-release")):
                        if time.monotonic() > end: late("the server held a page for 60 s and nobody released it"); break
                        time.sleep(0.05)
                if do in ("chunked", "dropped"):  # no declared length: 200 MB ("chunks-sent" counts the MB taken), or 1 MB and a lost connection
                    self.protocol_version = "HTTP/1.1"; self.close_connection = True
                    self.send_response(200); self.send_header("Content-Type", "application/json"); self.send_header("Transfer-Encoding", "chunked"); self.end_headers()
                    if do == "dropped": self.wfile.write(b"f4240\r\n" + b"x" * 1000000 + b"\r\n"); return None
                    sent = 0
                    try:
                        for sent in range(200): self.wfile.write(b"f4240\r\n" + b"x" * 1000000 + b"\r\n")
                        self.wfile.write(b"0\r\n\r\n")
                    except OSError: pass
                    open(os.path.join(T, "usage", "chunks-sent"), "w").write(str(sent)); return None
                lim = int(q.get("limit", "50"))
                if not 1 <= lim <= 200 or ("cursor" in q and "order" in q): return self.send(400, '{"_tag":"InvalidRequestError"}')
                if q.get("order", "desc") == "desc": rows.reverse()
                if "cursor" in q and not os.path.exists(os.path.join(T, "usage", "endless")):
                    rows = rows[[m["id"] for m in rows].index(q["cursor"][4:]) + 1:]
                rows = [m for m in rows if q.get("type", m["type"]) == m["type"]][:lim]
                cur = {"previous": "cur_" + rows[0]["id"], "next": "cur_" + rows[-1]["id"]} if rows else {"previous": None, "next": None}
                body = {"data": rows} if do == "no-cursor" else {"data": rows, "cursor": cur}
                text = json.dumps(body, separators=(",", ":"))
                if do == "split": text = text.replace(',"cursor":{"previous"', ',\r\n"cursor":{"previous"')
                try: return self.send(200, text)
                except OSError: return None  # the client stopped at its size or time bound
            # --usage: "$T/usage/<id>.messages" is the message list; none means 404.
            mf = os.path.join(T, "usage", u.path.split("/")[-2] + ".messages")
            if not os.path.exists(mf): return self.send(404, '{"error":"not found"}')
            return self.send(200, open(mf).read())
        if u.path.startswith("/api/session/ses_") and os.path.exists(os.path.join(T, "v2")):
            sid = u.path.split("/")[-1]
            if os.path.exists(os.path.join(T, "usage-broken")): return self.send(500, "boom", "text/plain")
            # --usage: "$T/usage/<id>" is the whole session body when present.
            uf = os.path.join(T, "usage", sid)
            if os.path.exists(uf): return self.send(200, open(uf).read())
            known = session(sid)
            if not known: return self.send(404, '{"error":"not found"}')
            where = known[1]
            return self.send(200, '{"data":{"id":"%s","location":{"directory":"%s"}}}' % (sid, where))
        if u.path == "/doc": return self.send(200, "{}")
        if u.path == "/session/status":
            if os.path.exists(os.path.join(T, "broken")): return self.send(500, "boom", "text/plain")
            if os.path.exists(os.path.join(T, "broken-json")): return self.send(400, '{"error": "bad request"}')
            # "$T/seq": one line per coming status request, used up from the top. "empty": answer {} whatever
            # runs; "500": an HTTP error; any other line: the true answer. No line left: the true answer.
            # NOT seen from a real opencode server (2026-10-11: 2 lanes polled for minutes never read
            # empty); it stands for any single answer that is well-formed and wrong.
            seq = os.path.join(T, "seq")
            if os.path.exists(seq):
                lines = open(seq).read().split("\n"); first = lines[0]
                open(seq, "w").write("\n".join(lines[1:]))
                if first == "empty": return self.send(200, "{}")
                if first == "500": return self.send(500, "boom", "text/plain")
            d = q.get("directory", [""])[0]; out = []
            for n, kind, where in sessions():
                if where != d: continue
                if kind == "retry": out.append('"%s": {"attempt": 2, "message": "rate limited", "action": {"x": 1}, "next": 5, "type": "retry"}' % n)
                else: out.append('"%s": {"type": "%s"}' % (n, kind))
            return self.send(200, "{" + ", ".join(out) + "}")
        self.send(404, "", "text/plain")
    def do_POST(self):
        u = urllib.parse.urlparse(self.path); parts = u.path.strip("/").split("/")
        open(os.path.join(T, "http.log"), "a").write("POST " + u.path + "\n")
        if not self.auth_ok(): return self.send(401, '{"error":"unauthorized"}')
        if len(parts) == 2 and parts[0] == "api" and parts[1] == "session":
            if os.path.exists(os.path.join(T, "v2-session-fail")):
                return self.send(500, '{"error":"session create failed"}')
            # "slow-create": no answer until "$T/create-go" exists.
            if os.path.exists(os.path.join(T, "slow-create")):
                end = time.monotonic() + 60
                while os.path.exists(os.path.join(T, "slow-create")) and not os.path.exists(os.path.join(T, "create-go")):
                    if time.monotonic() > end: late("the server held a create for 60 s and nobody released it"); break
                    time.sleep(0.05)
            length = int(self.headers.get("Content-Length", 0))
            data = self.rfile.read(length).decode()
            try:
                loc = json.loads(data)["location"]["directory"]
            except Exception:
                return self.send(400, '{"error":"bad session body"}')
            n = 1
            while os.path.exists(os.path.join(T, "sessions", "ses_http%d" % n)):
                n += 1
            sid = "ses_http%d" % n
            # The session is only *created* here; it is not listed in /api/session/active
            # until the fake client has started and flipped it to "busy" below. That is the
            # readiness gap D5's poll is built on (the server lists an id only after the
            # client posts its prompt).
            open(os.path.join(T, "sessions", sid), "w").write("created\n" + loc + "\n")
            return self.send(200, '{"data":{"id":"%s","location":{"directory":"%s"}}}' % (sid, loc))
        if len(parts) == 4 and parts[0] == "api" and parts[1] == "session" and parts[3] == "interrupt":
            open(os.path.join(T, "interrupts"), "a").write(parts[2] + "\n")
            # "interrupt-mode": revive = answer 200 but the session starts anyway; fail-busy = answer
            # 500 and the session is running; fail = answer 500 and nothing changes; default: stopped.
            mf = os.path.join(T, "interrupt-mode")
            mode = open(mf).read().strip() if os.path.exists(mf) else ""
            sf = os.path.join(T, "sessions", parts[2])
            if mode in ("revive", "fail-busy") and os.path.exists(sf):
                where = open(sf).read().split("\n")[1]
                open(sf, "w").write("busy\n" + where + "\n")
            if mode in ("fail", "fail-busy"): return self.send(500, "boom", "text/plain")
            if mode == "revive": return self.send(200, '{"interrupted":true}')
            try: os.remove(sf)
            except OSError: pass
            return self.send(200, '{"interrupted":true}')
        if len(parts) == 3 and parts[0] == "session" and parts[2] == "abort":
            open(os.path.join(T, "aborts"), "a").write(parts[1] + " " + urllib.parse.parse_qs(u.query).get("directory", [""])[0] + "\n")
            try: os.remove(os.path.join(T, "sessions", parts[1]))
            except OSError: pass
            return self.send(200, "true")
        self.send(404, "", "text/plain")
http.server.ThreadingHTTPServer(("127.0.0.1", port), H).serve_forever()
PY
python3 "$T/server.py" "$T" "$P" &
SRV=$!
wait_for 'nc -z 127.0.0.1 "$P" 2>/dev/null' || { echo "fake server did not start"; exit 1; }

# The fake client. Like the real one it only WATCHES: killed, it leaves its session running.
cat > "$T/bin/opencode" <<'OC'
#!/bin/sh
[ "$1" = run ] || exit 9
# gate <command>: until it succeeds or the test is over, at most 3 minutes
gate() { i=0; while [ -d "$T" ] && ! eval "$1"; do [ "$i" -lt 1800 ] || { echo "the client waited 3 minutes for: $1" >> "$T/late"; return 1; }; sleep 0.1; i=$((i + 1)); done; }
echo "$$" >> "$T/fakepids"
n=$(( $(cat "$T/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$T/count"
printf '%s\n' "$*" >> "$T/args.log"
if [ -e "$T/locked-once" ]; then rm -f "$T/locked-once"; echo "Error: database is locked" >&2; exit 1; fi
# locked-hang: the client reports the lock and then hangs; only a TERM can stop it.
if [ -e "$T/locked-hang" ]; then
  rm -f "$T/locked-hang"
  echo "Error: database is locked" >&2
  trap 'exit 143' TERM
  gate false; exit 1
fi
# FAKE_START_TICKS: the client's start-up, during which the server knows no session yet
i=0; while [ "$i" -lt "${FAKE_START_TICKS:-0}" ]; do sleep 0.1; i=$((i + 1)); done
# FAKE_START_GATE: the start-up lasts until the test makes "$T/start-gate" (at most 3 minutes)
[ -z "${FAKE_START_GATE:-}" ] || gate '[ -e "$T/start-gate" ]'
d=''; sid=''; prev=''
for a in "$@"; do
  case "$a" in
    --dir=*) d=${a#--dir=} ;;
    -s) ;;
  esac
  [ "$prev" = --dir ] && d=$a
  [ "$prev" = -s ] && sid=$a
  prev=$a
done
id="ses_fake$n"
if [ -n "$sid" ]; then
  id=$sid
  d=$(sed -n '2p' "$T/sessions/$id" 2>/dev/null)
fi
[ -n "$d" ] || d="$(pwd)"
echo "$d" > "$T/client-dir"
# FAKE_ERROR: the client reports a provider error as one stdout line (the launcher's detached log),
# before the session lists, and then waits to be stopped. FAKE_ERROR_SID names another session in the
# line; FAKE_ERROR_BUSY=1 also makes the session run on the server (hidden or not from the poll).
if [ -n "${FAKE_ERROR:-}" ] && [ "$FAKE_ERROR" != none ]; then
  esid=${FAKE_ERROR_SID:-$id}
  case "$FAKE_ERROR" in
    billing402) body='"status":402,"message":"Payment required"' ;;
    billing400) body='"status":400,"message":"Your credit balance is too low to access the API"' ;;
    billing400-plain) body='"status":400,"message":"bad request"' ;;
    auth401) body='"status":401,"message":"Unauthorized"' ;;
    auth403) body='"status":403,"message":"Forbidden"' ;;
    rate429) body='"status":429,"message":"Too many requests"' ;;
    other500) body='"status":500,"message":"server error"' ;;
    *) body='"status":402,"message":"x"' ;;
  esac
  if [ "$FAKE_ERROR" = leading-text ]; then
    printf 'note: {"type":"error","sessionID":"%s","error":{"data":{"status":402}}}\n' "$esid"
  else
    printf '{"type":"error","timestamp":1,"sessionID":"%s","error":{"name":"APIError","data":{%s}}}\n' "$esid" "$body"
  fi
  [ -z "${FAKE_ERROR_BUSY:-}" ] || printf 'busy\n%s\n' "$d" > "$T/sessions/$id"
  : > "$T/event-written"
  trap 'exit 143' TERM
  gate false; exit 1
fi
# FAKE_NO_ROUTE: the client writes one "no route" error line, before the session lists, and ends. The value
# names what differs from that: how the log looks, or that the client stays alive.
if [ -n "${FAKE_NO_ROUTE:-}" ]; then
  esid=${FAKE_ERROR_SID:-$id}; etype=provider.no-route
  # What the real client writes on stderr, into the same log, when its version is not the server's.
  warning='Warning: Server at http://127.0.0.1:4166 has version 2.0.28; this client is 2.2.6. Continuing anyway.'
  case "$FAKE_NO_ROUTE" in
    warned | warned-later-line) echo "$warning" >&2 ;;
    two-warnings) echo "$warning" >&2; echo "$warning" >&2 ;;
    longer-warning) echo "$warning More text." >&2 ;;
    prefixed-warning) echo "Note: $warning" >&2 ;;
    other-host-warning) echo "$warning" | sed 's/127\.0\.0\.1/example.com/' >&2 ;;
    early-line) echo "one unknown line" >&2 ;;
    other-code) etype=provider.unknown ;;
    after-work) printf '{"type":"step_start","timestamp":1,"sessionID":"%s"}\n' "$esid" ;;
  esac
  case "$FAKE_NO_ROUTE" in
    no-output) ;;
    only-warning) echo "$warning" >&2 ;;
    cut-line) printf '{"type":"error","timestamp":1,"sessionID":"%s","error":{"type":"%s","message":"Model unava' "$esid" "$etype" ;;
    no-newline) printf '{"type":"error","timestamp":1,"sessionID":"%s","error":{"type":"%s","message":"Model unavailable: example/model"}}' "$esid" "$etype" ;;
    in-message) printf '{"type":"error","timestamp":1,"sessionID":"%s","error":{"type":"other","message":"\\"error\\":{\\"type\\":\\"provider.no-route\\""}}\n' "$esid" ;;
    long-line) printf '{"type":"error","timestamp":1,"sessionID":"%s","error":{"type":"%s","message":"%s"}}\n' "$esid" "$etype" "$(head -c 70000 /dev/zero | tr '\0' x)" ;;
    *) printf '{"type":"error","timestamp":1,"sessionID":"%s","error":{"type":"%s","message":"Model unavailable: example/model"}}\n' "$esid" "$etype" ;;
  esac
  case "$FAKE_NO_ROUTE" in
    later-line | warned-later-line) echo "one more line" ;;
    late-warning) echo "$warning" >&2 ;;
  esac
  [ -z "${FAKE_ERROR_BUSY:-}" ] || printf 'busy\n%s\n' "$d" > "$T/sessions/ses_other"
  : > "$T/event-written"
  [ "$FAKE_NO_ROUTE" != alive ] || { trap 'exit 143' TERM; gate false; }
  exit 1
fi
# The readiness handshake: the server created this session as "created" (POST); the
# client's start is exactly the moment it flips the session to "busy", which makes it
# visible in /api/session/active. FAKE_START_TICKS delays this flip.
printf 'busy\n%s\n' "$d" > "$T/sessions/$id"
if [ -n "${FAKE_DEAF:-}" ]; then trap ': > "$T/term-seen"' TERM; else trap 'exit 143' TERM; fi
printf '{"type":"step_start","sessionID":"%s"}\n\tline with a tab and  two spaces\n' "$id" | tee "$T/expected"
echo "a line on stderr" >&2
i=0; while [ "$i" -lt "${FAKE_TICKS:-0}" ]; do sleep 0.1; i=$((i + 1)); done
# FAKE_END_GATE: the session runs until the test makes "$T/end-gate" or stops the client (at most 3 minutes)
[ -z "${FAKE_END_GATE:-}" ] || gate '[ -e "$T/end-gate" ]'
: > "$T/ended-$id"
rm -f "$T/sessions/$id"
exit "${FAKE_RC:-0}"
OC
chmod +x "$T/bin/opencode"

# A fake ssh that records every call and never forwards: the tunnel branch, if it ever ran,
# would fail at once, and $T/ssh.log proves --check (and everything else) never even tried.
cat > "$T/bin/ssh" <<'SSH'
#!/bin/sh
echo "$*" >> "$T/ssh.log"
exit 255
SSH
chmod +x "$T/bin/ssh"
: > "$T/ssh.log"

# Fake lsof and ps, driven by files so tests pick who "holds" the dial port:
# - "$T/lsof-pid": the pid(s) (or raw -Fpn p/n lines) lsof prints when given -iTCP:<port> -sTCP:LISTEN -Fpn (else nothing, exit 1);
# - "$T/ps-cmd" (or "$T/ps-cmd-<pid>"): the command line `ps` prints when given -ww and -p <pid> (else nothing, exit 1).
cat > "$T/bin/lsof" <<'LSOF'
#!/bin/sh
[ -e "$T/lsof-pid" ] || exit 1
want=${LSOF_PORT:-}
if [ -z "$want" ] && [ -n "${OCM_REMOTE_PORT:-}" ]; then
  if [ -n "${OCM_HOST:-}" ]; then
    want=$((OCM_REMOTE_PORT + 1))
  else
    want=$OCM_REMOTE_PORT
  fi
fi
has_i=0
has_s=0
has_f=0
for a in "$@"; do
  [ "$a" = "-iTCP:$want" ] && has_i=1
  [ "$a" = "-sTCP:LISTEN" ] && has_s=1
  [ "$a" = "-Fpn" ] && has_f=1
done
if [ "$has_i" = 1 ] && [ "$has_s" = 1 ] && [ "$has_f" = 1 ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      p* | n* | f*)
        printf '%s\n' "$line"
        ;;
      ?*)
        printf 'p%s\nn127.0.0.1:%s\n' "$line" "$want"
        ;;
    esac
  done < "$T/lsof-pid"
  exit 0
fi
exit 1
LSOF
chmod +x "$T/bin/lsof"
cat > "$T/bin/ps" <<'PS'
#!/bin/sh
has_ww=0
has_comm=0
pid=''
prev=''
for a in "$@"; do
  [ "$a" = "-ww" ] && has_ww=1
  [ "$a" = "comm=" ] && has_comm=1
  [ "$prev" = "-p" ] && pid=$a
  prev=$a
done
# -o comm=: the executable's name. "$T/ps-comm" overrides it; otherwise it is the basename of the
# first word of the faked command line (so an argv that only claims to be ssh can be told apart).
if [ "$has_comm" = 1 ] && [ -n "$pid" ] && { [ -e "$T/ps-cmd-$pid" ] || [ -e "$T/ps-cmd" ]; }; then
  if [ -e "$T/ps-comm" ]; then cat "$T/ps-comm"; exit 0; fi
  f="$T/ps-cmd-$pid"; [ -e "$f" ] || f="$T/ps-cmd"
  w=$(sed -n '1s/ .*//p' "$f"); echo "${w##*/}"; exit 0
fi
if [ "$has_ww" = 1 ] && [ -n "$pid" ]; then
  if [ -e "$T/ps-cmd-$pid" ]; then
    cat "$T/ps-cmd-$pid"
    exit 0
  fi
  if [ -e "$T/ps-cmd" ] && [ -e "$T/lsof-pid" ]; then
    lpid=$(sed -n 's/^p//p; /^[0-9][0-9]*$/p' "$T/lsof-pid")
    if [ "$pid" = "$lpid" ]; then
      cat "$T/ps-cmd"
      exit 0
    fi
  fi
fi
exit 1
PS
chmod +x "$T/bin/ps"

# `date +%s` answers from "$T/clock" when a test wrote one (a line per call, the last line stays), so
# a limit in seconds is reached when the test says so. Without that file it is the real date.
cat > "$T/bin/date" <<DATE
#!/bin/sh
if [ "\$*" = +%s ] && [ -s "\$T/clock" ]; then
  sed -n 1p "\$T/clock"
  if [ "\$(wc -l < "\$T/clock")" -gt 1 ]; then sed 1d "\$T/clock" > "\$T/clock.new"; mv "\$T/clock.new" "\$T/clock"; fi
  exit 0
fi
exec "$(command -v date)" "\$@"
DATE
# A test that needs something to happen during one of the launcher's pauses puts "$T/hooks" first on
# PATH and writes "$T/on-sleep-<seconds>": that pause then runs the file instead of sleeping. In the
# file, `until_ok <command>` waits until the command succeeds, at most 120 s.
cat > "$T/hooks/sleep" <<HOOK
#!/bin/sh
until_ok() { w=0; until eval "\$1"; do [ "\$w" -lt 1200 ] || { echo "a pause waited 120 s for: \$1" >> "\$T/late"; return 1; }; w=\$((w + 1)); sleep 0.1; done; }
if [ -e "\$T/on-sleep-\$1" ]; then . "\$T/on-sleep-\$1"; exit 0; fi
exec "$(command -v sleep)" "\$@"
HOOK
chmod +x "$T/bin/date" "$T/hooks/sleep"

# run [VAR=value ...] -- <arguments of ocm-run>: the script under test, in the fake world
run() (
  OPENCODE_AUTH_FILE="$T/no-auth-file"
  OPENCODE_SERVER_PASSWORD=""
  OPENCODE_PASSWORD=""
  export OPENCODE_AUTH_FILE OPENCODE_SERVER_PASSWORD OPENCODE_PASSWORD
  export T PATH="$T/bin:$PATH" OCM_REMOTE_PORT="$R" OCM_HOST=ocm-test-host-that-does-not-exist OCM_RETRY_SLEEP=0 OCM_PROC_ROOT="$T/proc"
  while [ "$1" != "--" ]; do
    case "$1" in
      OCM_HOST=) unset OCM_HOST ;;
      OCM_REMOTE_PORT=) unset OCM_REMOTE_PORT ;;
      *) export "$1" ;;
    esac
    shift
  done
  shift
  exec "$RUNSH" "$SCRIPT" "$@"
)
D=/srv/wt/one; D2=/srv/wt/two
# runbg: the same in the background. A backgrounded function is wrapped in shells of its own, so
# the script writes its real process id to $T/runpid; signals go there, `wait $!` gets its status.
runbg() {
  (
    OPENCODE_AUTH_FILE="$T/no-auth-file"
    OPENCODE_SERVER_PASSWORD=""
    OPENCODE_PASSWORD=""
    export OPENCODE_AUTH_FILE OPENCODE_SERVER_PASSWORD OPENCODE_PASSWORD
    export T PATH="$T/bin:$PATH" OCM_REMOTE_PORT="$R" OCM_HOST=ocm-test-host-that-does-not-exist OCM_RETRY_SLEEP=0 OCM_PROC_ROOT="$T/proc"
    while [ "$1" != "--" ]; do
      case "$1" in
        OCM_HOST=) unset OCM_HOST ;;
        OCM_REMOTE_PORT=) unset OCM_REMOTE_PORT ;;
        *) export "$1" ;;
      esac
      shift
    done
    shift
    exec sh -c 'echo "$$" > "$T/runpid"; exec "$@"' sh "$RUNSH" "$SCRIPT" "$@"
  ) &
}
busy() { printf '%s\n%s\n' "${3:-busy}" "$2" > "$T/sessions/$1"; }
# A fake client outlives its test when only the session was aborted (--abort stops the
# session, not the watching client): left running, it deletes its session file when it ends,
# which can be the next test's id. Every test therefore starts with no fake client alive.
# "$T/fakepids" only grows and nearly every pid in it has ended. "kill -0" is a shell builtin that
# rules those out at no cost; one ps per ended pid makes the run take past 30 minutes on a host
# with thousands of processes.
fake_alive() {
  kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o args= -p "$1" 2>/dev/null)" in
    *"$T/bin/opencode"*) return 0 ;;
  esac
  return 1
}
kill_fake_clients() {
  for p in $(cat "$T/fakepids" 2>/dev/null); do
    fake_alive "$p" && kill "$p" 2>/dev/null
  done
  for p in $(cat "$T/fakepids" 2>/dev/null); do
    j=0
    while [ "$j" -lt 100 ] && fake_alive "$p"; do sleep 0.1; j=$((j + 1)); done
    fake_alive "$p" && kill -9 "$p" 2>/dev/null
  done
}
clear_all() { kill_fake_clients; rm -rf "$T/proc"; rm -f "$T/sessions"/* "$T/usage"/* "$T/usage-broken" "$T/broken" "$T/broken-once" "$T/active-seq" "$T/broken-json" "$T/locked-once" "$T/seq" "$T/html-shell" "$T/v2-bad-info" "$T/v2-unknown-shape" "$T/v2-session-fail" "$T/auth-required" "$T/lsof-pid" "$T/ps-cmd" "$T/ps-cmd"-* "$T/client-dir" "$T/racepid" "$T/slow-create" "$T/create-go" "$T/start-gate" "$T/end-gate" "$T/clock" "$T/on-sleep"-* "$T/swapped" "$T/locked-hang" "$T/wait-event" "$T/event-written" "$T/hide-n" "$T/interrupt-mode" "$T/broken-after-interrupt" "$T/second-read-busy" "$T/second-read-broken" "$T/post-reads" "$T/forged.log" "$T/tmp"/*; : > "$T/aborts"; : > "$T/interrupts"; : > "$T/args.log"; : > "$T/http.log"; : > "$T/ssh.log"; : > "$T/curl.args.log"; : > "$T/curl.stdin"; }
# For the two parts about a refused start, 8b and 8c.
refuse_setup() { clear_all; mkdir -p "$T/tmp"; : > "$T/wait-event"; }
refuse_run() { # env... -- args : runs --detach, output in $T/out and $T/err
  run "$@" > "$T/out" 2> "$T/err"; rc=$?
}
only_line() { [ "$(wc -l < "$T/out" | tr -d ' ')" = 1 ] && [ "$(cat "$T/out")" = "$1" ]; }

# --- 0. the guards
check "guard: the server on the test port is the fake" '[ "$(curl -s -m 3 http://127.0.0.1:$P/__who)" = fake-opencode-server ]'
check "guard: opencode on the test PATH is the fake" '[ "$(PATH="$T/bin:$PATH" command -v opencode)" = "$T/bin/opencode" ]'
check "guard: nothing listens on the remote port, and the ssh alias does not resolve" '! nc -z 127.0.0.1 $R 2>/dev/null && ! ssh -G ocm-test-host-that-does-not-exist 2>/dev/null | grep -q "^hostname m$"'
[ "$fails" = 0 ] || { echo "a guard is missing: stopping before any other check"; exit 1; }

if in_part main; then
# --- 1. unchanged behaviour
out=$(run -- --check 2>&1); rc=$?
check "--check: ok and exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "ocm-run: ok"'
out=$(run -- --help 2>&1); rc=$?
check "--help: ok and exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "^Usage: ocm-run"'
clear_all
run FAKE_RC=7 -- --dir "$D" --agent lane -m some/model --format json "a prompt  with  spaces" > "$T/out" 2> "$T/err"; rc=$?
check "a run: the run's own exit status comes back" '[ "$rc" = 7 ]'
check "a run: arguments reach opencode unchanged, after --attach" 'grep -q "^run --attach http://127.0.0.1:$P --dir $D --agent lane -m some/model --format json a prompt  with  spaces$" "$T/args.log"'
check "a run: stdout is passed through byte for byte" '[ -s "$T/out" ] && cmp -s "$T/out" "$T/expected"'
check "a run: stderr is replayed" 'grep -q "a line on stderr" "$T/err"'
out=$(run -- --dir "$D" --attach http://x "p" 2>&1); rc=$?
check "--attach is refused (2)" '[ "$rc" = 2 ]'
clear_all; : > "$T/locked-once"; echo 1000 > "$T/clock" # "early": within 10 s of the start
run -- --dir "$D" "p" > /dev/null 2> "$T/err"; rc=$?
check "an early 'database is locked' is retried once" '[ "$rc" = 0 ] && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 2 ] && grep -q "retrying once" "$T/err"'

# --- 1b. the dial port: an ssh host is dialled at remote + 1, a local host at the remote port itself
clear_all
out=$(run -- --check 2>&1); rc=$?
check "OCM_HOST set: the dial port is remote + 1 (the ok line names 127.0.0.1:<remote + 1>)" '[ "$rc" = 0 ] && echo "$out" | grep -q "http://127.0.0.1:$P via "'
check "OCM_HOST set: --check ran no ssh while the dial port was listening" '[ ! -s "$T/ssh.log" ]'
out=$(run OCM_HOST=custom-host -- --check 2>&1); rc=$?
check "OCM_HOST: uses environment override when set" '[ "$rc" = 0 ] && echo "$out" | grep -q " via custom-host, remote port "'
out=$(run OCM_HOST= -- --check 2>&1); rc=$?
check "OCM_HOST empty and nothing on the remote port: --check reports it, exit 1, no ssh" '[ "$rc" = 1 ] && echo "$out" | grep -q "nothing is listening on the dial port 127.0.0.1:$R" && [ ! -s "$T/ssh.log" ]'

clear_all
out=$(run -- --dir "$D" --agent lane --check 2>&1); rc=$?
check "--check is accepted in the middle of the flags (before the prompt): exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "ocm-run: ok"'
out=$(run -- --agent lane -m some/model --check 2>&1); rc=$?
check "--check after -m <model> is still check mode: exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "ocm-run: ok"'
out=$(run -- --check --status --dir "$D" 2>&1); rc=$?
check "--check combined with another mode is still refused (2)" '[ "$rc" = 2 ]'

out=$(run OCM_REMOTE_PORT= -- --check 2>&1); rc=$?
check "no OCM_REMOTE_PORT (unset) is a usage error (2): the 4096 default is gone" '[ "$rc" = 2 ] && echo "$out" | grep -q "OCM_REMOTE_PORT"'
out=$(run OCM_REMOTE_PORT= -- --dir "$D" "p" 2>&1); rc=$?
check "no OCM_REMOTE_PORT: a real dispatch is refused too (2)" '[ "$rc" = 2 ] && [ ! -s "$T/args.log" ]'
out=$(run OCM_REMOTE_PORT=40x96 -- --check 2>&1); rc=$?
check "a non-numeric OCM_REMOTE_PORT is refused (2)" '[ "$rc" = 2 ]'
out=$(run OCM_REMOTE_PORT=70000 -- --check 2>&1); rc=$?
check "an OCM_REMOTE_PORT above 65535 is refused (2)" '[ "$rc" = 2 ]'
out=$(run OCM_REMOTE_PORT=65535 -- --check 2>&1); rc=$?
check "65535 with OCM_HOST set is refused (2): no room for the forward" '[ "$rc" = 2 ] && echo "$out" | grep -q "no room for the forward"'

clear_all
out=$(run OCM_HOST=-oProxyCommand=evil -- --check 2>&1); rc=$?
check "OCM_HOST starting with '-' is refused (2), never passed to ssh" '[ "$rc" = 2 ] && echo "$out" | grep -q "OCM_HOST" && [ ! -s "$T/ssh.log" ]'
out=$(run OCM_HOST=-W -- --check 2>&1); rc=$?
check "OCM_HOST='-' alone is refused too (2)" '[ "$rc" = 2 ]'

# Nothing listens on Q or Q + 1.
clear_all
out=$(run OCM_REMOTE_PORT=$Q -- --check 2>&1); rc=$?
check "--check with nothing on the dial port is exit 1, never a forward" '[ "$rc" = 1 ] && echo "$out" | grep -q "nothing is listening on the dial port" && [ ! -s "$T/ssh.log" ]'
out=$(run OCM_REMOTE_PORT=$Q -- --dir "$D" "p" 2>&1); rc=$?
check "a real dispatch with nothing on the dial port opens the forward (and fails: the ssh is fake)" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not open the tunnel"'
check "the forward rule is unchanged: local Q + 1 forwards to the remote Q" 'grep -q -- "-L 127.0.0.1:$((Q + 1)):127.0.0.1:$Q ocm-test-host-that-does-not-exist" "$T/ssh.log"'

# Tunnel race (minor 13): a failed ssh -L whose forward landed anyway (a simultaneous
# dispatch won) must not fail the dispatch: the script re-checks nc -z once.
clear_all
# The fake ssh fails only once the other forward is really listening: the script's one nc -z re-check
# must see it, however slowly python3 starts. "$T/lsof-pid.static", when present, is who holds the port.
cat > "$T/bin/ssh" <<SSH
#!/bin/sh
echo "\$*" >> "\$T/ssh.log"
python3 "\$T/server.py" "\$T" "$((Q + 1))" > /dev/null 2>&1 &
echo \$! > "\$T/racepid"
echo \$! >> "\$T/pids"
if [ -e "\$T/lsof-pid.static" ]; then cp "\$T/lsof-pid.static" "\$T/lsof-pid"; else echo \$! > "\$T/lsof-pid"; fi
i=0
until nc -z 127.0.0.1 "$((Q + 1))" 2>/dev/null; do
  [ "\$i" -lt 600 ] || { echo "the other forward did not listen within 60 s" >> "\$T/late"; break; }
  sleep 0.1; i=\$((i + 1))
done
exit 255
SSH
chmod +x "$T/bin/ssh"
# The next case starts with the port free again, or it would never reach the fake ssh.
race_over() {
  [ -s "$T/racepid" ] && kill "$(cat "$T/racepid")" 2>/dev/null
  wait_for '! nc -z 127.0.0.1 "$((Q + 1))" 2>/dev/null'
}
# The port's holder must be an ssh forward of this port to OCM_HOST (Grok review of L3).
printf 'ssh -f -N -o ExitOnForwardFailure=yes -o BatchMode=yes -L 127.0.0.1:%s:127.0.0.1:%s ocm-test-host-that-does-not-exist\n' "$((Q + 1))" "$Q" > "$T/ps-cmd"
out=$(run OCM_REMOTE_PORT=$Q -- --dir "$D" "p" 2>&1); rc=$?
check "tunnel race: after a failed ssh -L, a port held by our ssh forward still dispatches (0)" '[ "$rc" = 0 ] && grep -qF "run --attach http://127.0.0.1:$((Q + 1))" "$T/args.log" && ! echo "$out" | grep -q "could not open the tunnel"'
race_over
# Any other holder is refused: the session POST and the credentials must not go to it.
clear_all
printf 'python3 server.py\n' > "$T/ps-cmd"
out=$(run OCM_REMOTE_PORT=$Q -- --dir "$D" "p" 2>&1); rc=$?
check "tunnel race: a port held by another process is refused (1), nothing dispatched" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not open the tunnel" && ! grep -qF "run --attach" "$T/args.log" 2>/dev/null'
race_over
clear_all
printf 'ssh -f -N -L 127.0.0.1:%s:127.0.0.1:%s some-other-host\n' "$((Q + 1))" "$Q" > "$T/ps-cmd"
out=$(run OCM_REMOTE_PORT=$Q -- --dir "$D" "p" 2>&1); rc=$?
check "tunnel race: an ssh forward to a different host is refused (1)" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not open the tunnel"'
race_over
rm -f "$T/ps-cmd" "$T/lsof-pid"
rm -f "$T/ps-comm"
# Grok re-review of L3: the holder must be an ssh executable listening on exactly 127.0.0.1:<port>,
# forwarding to 127.0.0.1:<remote>.
clear_all
printf 'p4242\nn[::1]:%s\n' "$((Q + 1))" > "$T/lsof-pid.static"
printf 'ssh -f -N -L 127.0.0.1:%s:127.0.0.1:%s ocm-test-host-that-does-not-exist\n' "$((Q + 1))" "$Q" > "$T/ps-cmd-4242"
out=$(run OCM_REMOTE_PORT=$Q -- --dir "$D" "p" 2>&1); rc=$?
check "tunnel race: an ssh forward listening on [::1], not 127.0.0.1, does not vouch (1)" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not open the tunnel"'
race_over
clear_all; rm -f "$T/ps-cmd-4242" "$T/lsof-pid.static"
printf 'ssh -f -N -L 127.0.0.1:%s:127.0.0.1:%s ocm-test-host-that-does-not-exist\n' "$((Q + 1))" "$Q" > "$T/ps-cmd"
echo python3 > "$T/ps-comm"
out=$(run OCM_REMOTE_PORT=$Q -- --dir "$D" "p" 2>&1); rc=$?
check "tunnel race: a non-ssh executable whose argv claims ssh is refused (1)" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not open the tunnel"'
race_over
clear_all; rm -f "$T/ps-comm"
printf 'ssh -f -N -L 127.0.0.1:%s:10.0.0.9:22 ocm-test-host-that-does-not-exist\n' "$((Q + 1))" > "$T/ps-cmd"
out=$(run OCM_REMOTE_PORT=$Q -- --dir "$D" "p" 2>&1); rc=$?
check "tunnel race: an ssh forward to a different target is refused (1)" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not open the tunnel"'
race_over
rm -f "$T/ps-cmd" "$T/lsof-pid"
cat > "$T/bin/ssh" <<'SSH'
#!/bin/sh
echo "$*" >> "$T/ssh.log"
exit 255
SSH
chmod +x "$T/bin/ssh"
clear_all

# The local host needs its listener on the remote port itself: a second fake server on $R.
clear_all
python3 "$T/server.py" "$T" "$R" &
SRV2=$!
echo "$SRV2" >> "$T/pids"
wait_for 'nc -z 127.0.0.1 "$R" 2>/dev/null' || { echo "the second fake server did not start"; exit 1; }
out=$(run OCM_HOST= -- --check 2>&1); rc=$?
check "OCM_HOST empty: --check dials the remote port directly (ok, no via, no ssh)" '[ "$rc" = 0 ] && echo "$out" | grep -q "http://127.0.0.1:$R," && ! echo "$out" | grep -q " via " && [ ! -s "$T/ssh.log" ]'
run OCM_HOST= -- --dir "$D" --agent lane "hello local" > /dev/null 2>&1; rc=$?
check "OCM_HOST empty: a run dispatches to 127.0.0.1:<remote> directly" '[ "$rc" = 0 ] && grep -q "^run --attach http://127.0.0.1:$R --dir $D --agent lane hello local$" "$T/args.log"'
check "OCM_HOST empty: a run never touches ssh" '[ ! -s "$T/ssh.log" ]'
out=$(run OCM_HOST= OCM_REMOTE_PORT=65535 -- --check 2>&1); rc=$?
check "65535 with OCM_HOST empty is a legal dial port (exit 1 only because nothing listens there)" '[ "$rc" = 1 ] && echo "$out" | grep -q "127.0.0.1:65535" && [ ! -s "$T/ssh.log" ]'
kill "$SRV2" 2>/dev/null; wait "$SRV2" 2>/dev/null

# --- 1c. --check names who holds the dial port; a forward to another host fails
clear_all
out=$(run -- --check 2>&1); rc=$?
check "holder (a): port held, no lsof answer: exit 0 and 'holder is unknown'" '[ "$rc" = 0 ] && echo "$out" | grep -q "holder is unknown (lsof found no owner it may read)"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -f -N -o ExitOnForwardFailure=yes -o BatchMode=yes -L 127.0.0.1:$P:127.0.0.1:$R ocm-test-host-that-does-not-exist" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (b): an ssh forward to OCM_HOST is fine: exit 0 and names the pid" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -f -N -o ExitOnForwardFailure=yes -o BatchMode=yes -L 127.0.0.1:$P:127.0.0.1:$R m" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (c): a forward to another host fails (1) before any probe" '[ "$rc" = 1 ] && echo "$out" | grep -q "goes to '\''m'\'', not OCM_HOST=" && [ ! -s "$T/http.log" ]'
clear_all
echo 4242 > "$T/lsof-pid"
echo "/usr/bin/ssh -N -L $P:127.0.0.1:$R m" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (d): /usr/bin/ssh with no bind address in -L to another host fails (1)" '[ "$rc" = 1 ] && echo "$out" | grep -q "goes to '\''m'\''"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -N -L $P:127.0.0.1:$R someone@ocm-test-host-that-does-not-exist" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (e): user@ prefix on destination is stripped: exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -L $P:127.0.0.1:$R m sleep 600" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (f): remote command after destination does not mask destination: exit 1" '[ "$rc" = 1 ] && echo "$out" | grep -q "goes to '\''m'\''"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -J jump.example -p 2222 -L $P:127.0.0.1:$R ocm-test-host-that-does-not-exist" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (g): ssh options with arguments (-J, -p) before destination: exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "python3 server.py" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (h): a non-ssh holder does not fail: exit 0 and 'held by'" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242"'
clear_all
printf '4242\n4243\n' > "$T/lsof-pid"
echo "ssh -f -N -o ExitOnForwardFailure=yes -o BatchMode=yes -L 127.0.0.1:$P:127.0.0.1:$R ocm-test-host-that-does-not-exist" > "$T/ps-cmd-4242"
echo "ssh -f -N -o ExitOnForwardFailure=yes -o BatchMode=yes -L 127.0.0.1:$P:127.0.0.1:$R m" > "$T/ps-cmd-4243"
out=$(run -- --check 2>&1); rc=$?
check "holder (i): two pids, one good forward and one to 'm': prints both and exits 1" '[ "$rc" = 1 ] && echo "$out" | grep -q "held by pid 4242" && echo "$out" | grep -q "held by pid 4243" && echo "$out" | grep -q "goes to '\''m'\''"'
clear_all
python3 "$T/server.py" "$T" "$R" &
SRV3=$!
echo "$SRV3" >> "$T/pids"
wait_for 'nc -z 127.0.0.1 "$R" 2>/dev/null' || { echo "the local server did not start"; exit 1; }
echo 4242 > "$T/lsof-pid"
echo "ssh -f -N -L 127.0.0.1:$R:127.0.0.1:$R m" > "$T/ps-cmd"
out=$(run OCM_HOST= -- --check 2>&1); rc=$?
check "holder (j): local mode (OCM_HOST unset) skips the host comparison: exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242" && ! echo "$out" | grep -q "goes to"'
kill "$SRV3" 2>/dev/null; wait "$SRV3" 2>/dev/null
clear_all
printf 'p4241\nn10.0.0.5:%s\np4242\nn127.0.0.1:%s\n' "$P" "$P" > "$T/lsof-pid"
echo "ssh -f -N -L 10.0.0.5:$P:127.0.0.1:$R m" > "$T/ps-cmd-4241"
echo "ssh -f -N -L 127.0.0.1:$P:127.0.0.1:$R ocm-test-host-that-does-not-exist" > "$T/ps-cmd-4242"
out=$(run -- --check 2>&1); rc=$?
check "holder (k): listener on 10.0.0.5:$P to 'm' is ignored while 127.0.0.1:$P to OCM_HOST passes: exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242" && ! echo "$out" | grep -q "pid 4241"'
clear_all
echo 4242 > "$T/lsof-pid"
mkdir -p "$T/proc/4242"
printf '%s\0' ssh -o 'ProxyCommand=ssh -W %h:%p jump' -L "$P:127.0.0.1:$R" ocm-test-host-that-does-not-exist > "$T/proc/4242/cmdline"
out=$(run -- --check 2>&1); rc=$?
check "holder (l): Linux /proc/<pid>/cmdline with ProxyCommand spaces parses exact args: exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242" && ! echo "$out" | grep -q "could not parse"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -o ProxyCommand=ssh -W %h:%p jump -L $P:127.0.0.1:$R ocm-test-host-that-does-not-exist" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (m): ps fallback with ProxyCommand warns could not parse reliably and exits 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "could not parse pid 4242'\''s ssh arguments reliably ('\''jump'\'' vs OCM_HOST='\''ocm-test-host-that-does-not-exist'\''); check it by hand"'
clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -N -L $P:127.0.0.1:$R m" > "$T/ps-cmd"
out=$(run -- --check 2>&1); rc=$?
check "holder (n): ps fallback with plain mismatch to 'm' still fails (1)" '[ "$rc" = 1 ] && echo "$out" | grep -q "goes to '\''m'\'', not OCM_HOST="'
# Grok review of L3: a line break in a credential would add curl --config directives.
clear_all
out=$(run OPENCODE_SERVER_PASSWORD="$(printf 'pw\noutput="/tmp/x"')" -- --dir "$D" "p" 2>&1); rc=$?
check "a password containing a line break is refused (2) before any request, value never printed" '[ "$rc" = 2 ] && echo "$out" | grep -q "contains a line break" && ! echo "$out" | grep -q "/tmp/x" && [ ! -s "$T/http.log" ]'

clear_all
echo 4242 > "$T/lsof-pid"
echo "ssh -N -L $P:127.0.0.1:$R ocm-test-host-that-does-not-exist" > "$T/ps-cmd"
out=$(run OCM_HOST=ssh://ocm-test-host-that-does-not-exist:2222 -- --check 2>&1); rc=$?
check "holder (o): OCM_HOST=ssh://...:port is normalised like destination: exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "held by pid 4242"'

# --- 2. our own flags never reach opencode
clear_all
run -- --detach --dir="$D" --agent lane "p" > /dev/null 2>&1
check "--detach is taken out; --dir=<path> is passed on" 'grep -q "^run --attach http://127.0.0.1:$P --dir=$D --agent lane p$" "$T/args.log"'

# --- 3. --status
clear_all
out=$(run -- --status --dir "$D" 2>&1); rc=$?
check "--status: nothing running is exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "nothing is running"'
busy ses_A "$D"; busy ses_B "$D2"; busy ses_I "$D" idle
out=$(run -- --status --dir "$D" 2>&1); rc=$?
check "--status: a running session is exit 3 and named; another directory's and an idle one are not" '[ "$rc" = 3 ] && echo "$out" | grep -q "^ses_A$" && ! echo "$out" | grep -q "ses_B\|ses_I"'
check "--status starts no run" '[ ! -s "$T/args.log" ]'
out=$(run -- --status 2>&1); rc=$?
check "--status without --dir is a usage error (2)" '[ "$rc" = 2 ]'
: > "$T/broken"
out=$(run -- --status --dir "$D" 2>&1); rc=$?
check "--status: an unreadable answer is exit 1, never 'nothing running'" '[ "$rc" = 1 ] && ! echo "$out" | grep -q "nothing is running"'

# --- 4. the refusal
clear_all; busy ses_A "$D"
out=$(run -- --dir "$D" --agent lane "p" 2>&1); rc=$?
check "a dispatch into a directory with a running session is refused (75)" '[ "$rc" = 75 ] && echo "$out" | grep -q "ses_A"'
check "... and opencode was never started" '[ ! -s "$T/args.log" ]'
run -- --dir "$D2" --agent lane "p" > /dev/null 2>&1; rc=$?
check "another directory is not affected" '[ "$rc" = 0 ] && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 1 ]'
run OCM_ALLOW_BUSY=1 -- --dir "$D" --agent lane "p" > /dev/null 2>&1; rc=$?
check "OCM_ALLOW_BUSY=1 lets it through" '[ "$rc" = 0 ] && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 2 ]'
clear_all; busy ses_I "$D" idle
run -- --dir "$D" "p" > /dev/null 2>&1; rc=$?
check "an idle session does not block a dispatch" '[ "$rc" = 0 ]'
clear_all; : > "$T/broken"
out=$(run -- --dir "$D" "p" 2>&1); rc=$?
check "an unreadable status stops the dispatch (1): never blind" '[ "$rc" = 1 ] && [ ! -s "$T/args.log" ]'

clear_all; : > "$T/broken-json"
out=$(run -- --dir "$D" "p" 2>&1); rc=$?
check "an HTTP error whose body is a JSON object stops the dispatch too (1)" '[ "$rc" = 1 ] && [ ! -s "$T/args.log" ]'
out=$(run -- --status --dir "$D" 2>&1); rc=$?
check "... and --status does not call it 'nothing running'" '[ "$rc" = 1 ] && ! echo "$out" | grep -q "nothing is running"'
clear_all; busy ses_R "$D" retry
out=$(run -- --dir "$D" "p" 2>&1); rc=$?
check "a session in a state other than idle (retry, with other keys before its type) blocks a dispatch" '[ "$rc" = 75 ] && echo "$out" | grep -q "ses_R" && [ ! -s "$T/args.log" ]'
clear_all; busy ses_U "$D" Something-New
out=$(run -- --status --dir "$D" 2>&1); rc=$?
check "an unknown state counts as running" '[ "$rc" = 3 ] && echo "$out" | grep -q "^ses_U$"'
clear_all
out=$(run -- --agent lane "p" 2>&1); rc=$?
check "a run without --dir is refused (2) and nothing starts" '[ "$rc" = 2 ] && [ ! -s "$T/args.log" ]'
out=$(run -- --dir= --agent lane "p" 2>&1); rc=$?
check "an empty --dir= is refused too" '[ "$rc" = 2 ] && [ ! -s "$T/args.log" ]'

# --- 5. told to stop
started() { c1=$1; wait_for '[ "$(cat "$T/count")" != "$c1" ] && [ -e "$T/sessions/ses_fake$(cat "$T/count")" ]'; }
clear_all; c0=$(cat "$T/count")
runbg FAKE_END_GATE=1 -- --dir "$D" "p" > /dev/null 2> "$T/err"; bg=$!
started "$c0"; id="ses_fake$(cat "$T/count")"; pid=$(cat "$T/runpid"); echo "$pid" >> "$T/pids"
kill -TERM "$pid"; wait "$bg"; rc=$?
check "TERM: exit 143 and the session it started is aborted on the server" '[ "$rc" = 143 ] && grep -q "^$id $D$" "$T/aborts" && [ ! -e "$T/sessions/$id" ]'
check "TERM: it says what it aborted" 'grep -q "asked the server to abort $id" "$T/err"'
clear_all; c0=$(cat "$T/count")
runbg FAKE_END_GATE=1 -- --dir "$D" "p" > /dev/null 2>&1; bg=$!
started "$c0"; id="ses_fake$(cat "$T/count")"; pid=$(cat "$T/runpid"); echo "$pid" >> "$T/pids"
kill -HUP "$pid"; wait "$bg"; rc=$?
check "HUP (a closed terminal or ssh): exit 129 and the session is aborted" '[ "$rc" = 129 ] && grep -q "^$id " "$T/aborts"'
# A shell starts its background commands with INT ignored, and an ignored signal cannot be trapped:
# this stand-in for the shell sets INT back to its default first, as a terminal has it. PIPE too:
# python ignores it from its start, and some CI runners do.
cat > "$T/bin/int-sh" <<'PY'
#!/usr/bin/env python3
import os, signal, sys
signal.signal(signal.SIGINT, signal.SIG_DFL)
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
os.execvp(os.environ["INT_SH"], [os.environ["INT_SH"]] + sys.argv[1:])
PY
chmod +x "$T/bin/int-sh"
clear_all; c0=$(cat "$T/count")
runbg FAKE_END_GATE=1 INT_SH="$RUNSH" RUNSH="$T/bin/int-sh" -- --dir "$D" "p" > /dev/null 2>&1; bg=$!
started "$c0"; id="ses_fake$(cat "$T/count")"; pid=$(cat "$T/runpid"); echo "$pid" >> "$T/pids"
kill -INT "$pid"; wait "$bg"; rc=$?
check "INT (Ctrl-C): exit 130 and the session is aborted" '[ "$rc" = 130 ] && grep -q "^$id " "$T/aborts" && [ ! -e "$T/sessions/$id" ]'
clear_all; busy ses_OLD "$D"; c0=$(cat "$T/count")
runbg FAKE_END_GATE=1 OCM_ALLOW_BUSY=1 -- --dir "$D" "p" > /dev/null 2>&1; bg=$!
started "$c0"; id="ses_fake$(cat "$T/count")"; pid=$(cat "$T/runpid"); echo "$pid" >> "$T/pids"
kill -TERM "$pid"; wait "$bg"
check "a session that ran before this dispatch is not aborted with it" 'grep -q "^$id " "$T/aborts" && ! grep -q "ses_OLD" "$T/aborts" && [ -e "$T/sessions/ses_OLD" ]'

# The stop's 10 s pause is where the test looks: the client has had the TERM by then and still runs.
clear_all; rm -f "$T/term-seen" "$T/outlived"; c0=$(cat "$T/count")
printf '%s\n' "until_ok '[ -e \"\$T/term-seen\" ]'" 'kill -0 "$(tail -n 1 "$T/fakepids")" && : > "$T/outlived"' > "$T/on-sleep-10"
runbg PATH="$T/hooks:$T/bin:$PATH" FAKE_END_GATE=1 FAKE_DEAF=1 -- --dir "$D" "p" > /dev/null 2>&1; bg=$!
started "$c0"; id="ses_fake$(cat "$T/count")"; pid=$(cat "$T/runpid"); echo "$pid" >> "$T/pids"
kill -TERM "$pid"; wait "$bg"; rc=$?
check "a client that ignores TERM does not hang the stop: it runs on through a pause of 10 s, then it is killed, exit 143" '[ "$rc" = 143 ] && [ -e "$T/outlived" ] && ! kill -0 "$(tail -n 1 "$T/fakepids")" 2>/dev/null && [ ! -e "$T/ended-$id" ]'

# --- 6. --wait and --abort
clear_all; busy ses_A "$D"
( sleep 2; rm -f "$T/sessions/ses_A" ) & echo "$!" >> "$T/pids"
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait returns 0 once nothing runs there" '[ "$rc" = 0 ] && echo "$out" | grep -q "nothing is running"'
clear_all; busy ses_A "$D"
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 OCM_WAIT_MAX=2 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait gives up with 75 and names what still runs" '[ "$rc" = 75 ] && echo "$out" | grep -q "ses_A"'
# What the waves orchestrator met three times on 2026-10-11: the wait gave up after OCM_WAIT_MAX with 75,
# the caller's `; echo` made the command's status 0, and `tail` showed nothing of the message.
check "... and its LAST line says it gave up, with the exit status in words, never 'nothing is running'" 'echo "$out" | tail -1 | grep -q "GAVE UP.*exit 75" && ! echo "$out" | grep -q "nothing is running"'

# One idle answer is not the end. The first read is {} while ses_A runs; the next reads are true.
clear_all; busy ses_A "$D"; echo empty > "$T/seq"
( sleep 3; rm -f "$T/sessions/ses_A" ) & echo "$!" >> "$T/pids"
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait: ONE idle answer while a session runs does not end the wait" '[ "$rc" = 0 ] && [ ! -e "$T/sessions/ses_A" ]'
# ... and in the middle of a wait: true, true, {} , true ...
clear_all; busy ses_A "$D"; printf 'true\nempty\n' > "$T/seq"
( sleep 4; rm -f "$T/sessions/ses_A" ) & echo "$!" >> "$T/pids"
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait: nor does one in the middle of a wait" '[ "$rc" = 0 ] && [ ! -e "$T/sessions/ses_A" ]'
# The idle answer must be confirmed by a READ: {} and then an unreadable status is exit 1, not 0.
clear_all; printf 'empty\n500\n' > "$T/seq"
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait: an idle answer followed by an unreadable one is exit 1, never 'nothing is running'" '[ "$rc" = 1 ] && ! echo "$out" | grep -q "nothing is running"'
clear_all; busy ses_A "$D"; printf 'true\n500\n' > "$T/seq"
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait: a status that becomes unreadable during the wait is exit 1" '[ "$rc" = 1 ] && ! echo "$out" | grep -q "nothing is running"'
# A wait that keeps reading {} and busy in turn still ends at OCM_WAIT_MAX.
clear_all; busy ses_A "$D"; printf 'empty\ntrue\nempty\ntrue\nempty\ntrue\nempty\ntrue\n' > "$T/seq"
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 OCM_WAIT_MAX=3 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait: answers that flap between idle and running end at OCM_WAIT_MAX with 75" '[ "$rc" = 75 ] && echo "$out" | grep -q "after 3 s"'
# The gap that does exist: a dispatch has been started and its client has not yet made its session.
clear_all; c0=$(cat "$T/count")
runbg FAKE_START_GATE=1 FAKE_END_GATE=1 -- --detach --dir "$D" "p" > /dev/null 2>&1; bg=$!
# The client has started (its count moved) and makes no session before the wait's first pause, which
# comes after a first read that saw nothing. The second pause, after a read that saw the session, ends it.
wait_for '[ "$(cat "$T/count")" != "$c0" ]'
cat > "$T/on-sleep-8" <<'PAUSE'
: > "$T/start-gate"
until_ok '[ -e "$T/end-gate" ] || [ -n "$(ls "$T/sessions")" ]'
PAUSE
cat > "$T/on-sleep-1" <<'PAUSE'
: > "$T/end-gate"
until_ok '[ -z "$(ls "$T/sessions")" ]'
PAUSE
out=$(run PATH="$T/hooks:$T/bin:$PATH" OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=8 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait started just after a dispatch, before its session exists, waits for that session to end" '[ "$rc" = 0 ] && [ "$(cat "$T/count")" != "$c0" ] && [ -e "$T/ended-ses_fake$(cat "$T/count")" ]'
# waited >= 9 only when the first read saw nothing (8 s confirm pause) and a later one saw the session
w=$(echo "$out" | sed -n 's/.*waited \([0-9]*\) s.*/\1/p')
check "... and its first read really was the empty one (it waited through a confirm pause and an interval)" '[ "${w:-0}" -ge 9 ]'
wait "$bg"
: > "$T/args.log"
out=$(run OCM_WAIT_CONFIRM=x -- --wait --dir "$D" 2>&1); rc=$?
check "--wait: a setting that is not a number is a usage error (2)" '[ "$rc" = 2 ]'
busy ses_A "$D"
for bad in OCM_WAIT_INTERVAL=0 OCM_WAIT_CONFIRM=0 OCM_WAIT_INTERVAL=08 OCM_WAIT_MAX=18446744073709551615; do
  out=$(run "$bad" OCM_WAIT_MAX_UNUSED=1 -- --wait --dir "$D" 2>&1); rc=$?
  check "--wait: $bad is refused (2): a pause of 0 or a number a shell misreads would never end" '[ "$rc" = 2 ]'
done
out=$(run OCM_WAIT_MAX=0 -- --wait --dir "$D" 2>&1); rc=$?
check "--wait: OCM_WAIT_MAX=0 is one look: 75 at once while a session runs" '[ "$rc" = 75 ]'
clear_all; busy ses_A "$D"
out=$(run -- --abort --dir "$D" 2>&1); rc=$?
check "--abort stops what runs there and returns 0" '[ "$rc" = 0 ] && grep -q "^ses_A $D$" "$T/aborts" && [ ! -e "$T/sessions/ses_A" ]'
out=$(run -- --abort --dir "$D" 2>&1); rc=$?
check "--abort with nothing running is 0 and aborts nothing more" '[ "$rc" = 0 ] && [ "$(wc -l < "$T/aborts" | tr -d " ")" = 1 ]'
check "none of --status, --wait, --abort ever started a run" '[ ! -s "$T/args.log" ]'

# --- 7. v2 HTTP API, basic auth, HTML 200 rejection, and flag rewriting
clear_all; : > "$T/html-shell"
out=$(run -- --check 2>&1); rc=$?
check "HTML 200 on /api/info and /session/status fails --check (1)" '[ "$rc" = 1 ]'
out=$(run -- --status --dir "$D" 2>&1); rc=$?
check "HTML 200 on status fails --status (1), never 'nothing is running'" '[ "$rc" = 1 ] && ! echo "$out" | grep -q "nothing is running"'

: > "$T/v2"
clear_all; : > "$T/v2-bad-info"
out=$(run -- --check 2>&1); rc=$?
check "v2: /api/info returning non-object JSON fails --check (1)" '[ "$rc" = 1 ]'

clear_all; printf 'opencode:secret123\n' > "$T/auth-required"
out=$(run -- --check 2>&1); rc=$?
check "v2: missing basic auth fails --check (1)" '[ "$rc" = 1 ]'
out=$(run OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD=wrong -- --check 2>&1); rc=$?
check "v2: wrong basic auth fails --check (1)" '[ "$rc" = 1 ]'
out=$(run OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD=secret123 -- --check 2>&1); rc=$?
check "v2: matching basic auth passes --check (0) and sends no v1 /session/status call" '[ "$rc" = 0 ] && ! grep -q "/session/status" "$T/http.log"'

clear_all; printf 'opencode:secret123\n' > "$T/auth-required"
out=$(run OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD=secret123 -- --status --dir "$D" 2>&1); rc=$?
check "v2 --status: empty /api/session/active is exit 0" '[ "$rc" = 0 ] && echo "$out" | grep -q "nothing is running"'
busy ses_V2A "$D"; busy ses_V2B "$D2"
out=$(run OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD=secret123 -- --status --dir "$D" 2>&1); rc=$?
check "v2 --status: keeps only the session whose location.directory equals --dir (exit 3)" '[ "$rc" = 3 ] && echo "$out" | grep -q "^ses_V2A$" && ! echo "$out" | grep -q "ses_V2B"'
: > "$T/v2-unknown-shape"
out=$(run OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD=secret123 -- --status --dir "$D" 2>&1); rc=$?
check "v2 --status: unknown JSON shape stays exit 1" '[ "$rc" = 1 ] && ! echo "$out" | grep -q "nothing is running"'

clear_all; busy ses_V2A "$D"
out=$(run -- --abort --dir "$D" 2>&1); rc=$?
check "v2 --abort: calls POST /api/session/<id>/interrupt and never /session/<id>/abort" '[ "$rc" = 0 ] && grep -q "^ses_V2A$" "$T/interrupts" && [ ! -s "$T/aborts" ] && [ ! -e "$T/sessions/ses_V2A" ]'

clear_all
run -- --dir "$D" --agent lane-glm --variant low -m provider/model --format json "hello v2" > /dev/null 2>&1; rc=$?
check "v2 run: rewrites --server, drops --dir, and folds --variant low into -m provider/model#low, carrying -s <id>" '[ "$rc" = 0 ] && grep -q "^run --server http://127.0.0.1:$P -s ses_http1 --agent lane-glm -m provider/model#low --format json hello v2$" "$T/args.log"'
out=$(run -- --dir "$D" --agent lane-glm --variant low -m provider/model#high "hello" 2>&1); rc=$?
check "v2 run: combining --variant and an already hashed -m is refused (2)" '[ "$rc" = 2 ] && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 1 ]'
out=$(run -- --dir "$D" --server http://x "hello" 2>&1); rc=$?
check "v2 run: passing --server directly is refused (2)" '[ "$rc" = 2 ]'

# NVIDIA rewrite tests
clear_all
run -- --dir "$D" --agent lane-glm --variant low -m nvidia/z-ai/glm-5.3 --format json "hello nvidia" > /dev/null 2>&1; rc=$?
check "v2 run: rewrites nvidia/* with --variant low to variant none (#none), carrying -s <id>" '[ "$rc" = 0 ] && grep -q "^run --server http://127.0.0.1:$P -s ses_http1 --agent lane-glm -m nvidia/z-ai/glm-5.3#none --format json hello nvidia$" "$T/args.log"'
clear_all
run -- --dir "$D" --variant=low --model=nvidia/z-ai/glm-5.3 --format json "hello nvidia flag" > /dev/null 2>&1; rc=$?
check "v2 run: rewrites nvidia/* with --variant=low and --model=... to #none, carrying -s <id>" '[ "$rc" = 0 ] && grep -q "^run --server http://127.0.0.1:$P -s ses_http1 -m nvidia/z-ai/glm-5.3#none --format json hello nvidia flag$" "$T/args.log"'
clear_all
run -- --dir "$D" --agent lane-glm --variant high -m nvidia/z-ai/glm-5.3 --format json "hello nvidia high" > /dev/null 2>&1; rc=$?
check "v2 run: leaves nvidia/* with --variant high as #high, carrying -s <id>" '[ "$rc" = 0 ] && grep -q "^run --server http://127.0.0.1:$P -s ses_http1 --agent lane-glm -m nvidia/z-ai/glm-5.3#high --format json hello nvidia high$" "$T/args.log"'

# --- 7c. M3: a failed POST /api/session is exit 1; a v2 non-local dispatch
# --- carries -s <id>, and the client takes its directory from the session, not OCM_DIR.
clear_all; : > "$T/v2"; : > "$T/v2-session-fail"
out=$(run -- --dir "$D" --agent lane "p" 2>&1); rc=$?
check "M3: a failed POST /api/session exits 1" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not create a session"'
check "M3: ... and opencode is never started" '[ ! -s "$T/args.log" ]'
clear_all; : > "$T/v2"
run OCM_DIR=/bogus -- --dir "$D" --agent lane "p" > /dev/null 2>&1; rc=$?
check "M3: a v2 non-local dispatch creates a session on the server and carries -s <id>" '[ "$rc" = 0 ] && grep -q -- "-s ses_http1" "$T/args.log"'
check "M3: the client takes its directory from the session, not OCM_DIR" '[ "$(cat "$T/client-dir")" = "$D" ]'

# --- M6: the password reaches curl through --config - on stdin, never argv.
REAL_CURL=$(command -v curl)
cat > "$T/bin/curl" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "\$T/curl.args.log"
case " \$* " in
  *" --config - "*)
    tee "\$T/curl.stdin" | "$REAL_CURL" "\$@"
    ;;
  *)
    "$REAL_CURL" "\$@" < /dev/null
    ;;
esac
EOF
chmod +x "$T/bin/curl"
clear_all; printf 'opencode:secret123\n' > "$T/auth-required"; : > "$T/curl.args.log"; : > "$T/curl.stdin"
out=$(run OPENCODE_SERVER_USERNAME=opencode OPENCODE_SERVER_PASSWORD=secret123 -- --check 2>&1); rc=$?
check "M6: auth still works through --config - (check exits 0)" '[ "$rc" = 0 ] && echo "$out" | grep -q "ocm-run: ok"'
check "M6: curl is called with --config -" 'grep -q -- "--config -" "$T/curl.args.log"'
check "M6: the password never appears in any curl argv" '! grep -q "secret123" "$T/curl.args.log"'
check "M6: the config on curl's stdin carries user = \"opencode:secret123\"" 'grep -q "user = \"opencode:secret123\"" "$T/curl.stdin"'
rm -f "$T/bin/curl"
clear_all

# --- 8. D5 (L5a): --detach on a v2 server returns with the session id.
# The fake server lists a session in /api/session/active only after the fake client has
# started (POST creates a "created" session; the client flips it to "busy"), so these
# tests prove the readiness poll.

# (b): with a client that is still starting, --detach does not print before the id is listed.
clear_all
runbg FAKE_START_GATE=1 FAKE_END_GATE=1 -- --detach --dir "$D" "p" > "$T/out" 2>&1; bg=$!
# One status read comes before the dispatch; once a third has begun, the poll has used an answer.
polled() { wait_for '[ "$(grep -c "^GET /api/session/active$" "$T/http.log")" -ge 3 ]'; }
polled
check "D5(b): the id exists on the server but is not yet listed (still 'created')" '[ "$(head -n 1 "$T/sessions/ses_http1" 2>/dev/null)" = created ]'
check "D5(b): no 'session started' before the id is listed" '! grep -q "session started" "$T/out"'
: > "$T/start-gate"
wait_for 'grep -q "session started" "$T/out"' || kill "$(cat "$T/runpid")" 2>/dev/null
wait "$bg"; rc=$?
check "D5(b): once the id is listed it prints the line and exits 0" '[ "$rc" = 0 ] && grep -q "^session started: ses_http1 (detached)$" "$T/out"'

# (a)+(g): --detach returns within the start budget, prints "session started: ses_…
# (detached)", exits 0, and the session keeps running: --status lists it, --abort stops
# it, --wait returns 0 after. (g) — "--detach: stopped, it aborts nothing and the
# session runs on" — now sits beside the two TERM trap checks that follow.
clear_all
run FAKE_END_GATE=1 -- --detach --dir "$D" --agent lane "p" > "$T/out" 2> "$T/err"; rc=$?
check "D5(a/g): --detach returns by itself (exit 0) and prints the session line" '[ "$rc" = 0 ] && grep -q "^session started: ses_http1 (detached)$" "$T/out"'
check "D5(g): the session is still running after it returned" '[ -e "$T/sessions/ses_http1" ]'
out=$(run -- --status --dir "$D" 2>&1); rc=$?
check "D5(a): --status exit 3 lists the detached session" '[ "$rc" = 3 ] && echo "$out" | grep -q "^ses_http1$"'
out=$(run -- --abort --dir "$D" 2>&1); rc=$?
check "D5(a): --abort stops it (interrupt recorded, session gone)" '[ "$rc" = 0 ] && grep -q "^ses_http1$" "$T/interrupts" && [ ! -e "$T/sessions/ses_http1" ]'
out=$(run OCM_WAIT_INTERVAL=1 OCM_WAIT_CONFIRM=1 -- --wait --dir "$D" 2>&1); rc=$?
check "D5(a): --wait returns 0 after the abort" '[ "$rc" = 0 ]'

# The detach trap branch: a TERM between the create and the launch aborts the created id
# and launches nothing. The slow create keeps the run inside the POST while the signal
# lands; ocm_stop takes the id from the create answer (ocm_sresp) and aborts it.
clear_all; : > "$T/slow-create"
runbg -- --detach --dir "$D" "p" > /dev/null 2> "$T/err"; bg=$!
wait_for 'grep -q "^POST /api/session$" "$T/http.log"'
kill -TERM "$(cat "$T/runpid")"; : > "$T/create-go"
wait "$bg"; rc=$?
check "D5: a TERM between create and launch exits 143" '[ "$rc" = 143 ]'
check "D5: a TERM between create and launch aborts the created id" 'grep -q "^ses_http1$" "$T/interrupts"'
check "D5: a TERM between create and launch leaves no session" '[ ! -e "$T/sessions/ses_http1" ]'
check "D5: a TERM between create and launch launches no client" '[ ! -s "$T/args.log" ]'
rm -f "$T/slow-create"

# A TERM after the launch leaves the session running: the handoff already happened.
clear_all
runbg FAKE_START_GATE=1 -- --detach --dir "$D" "p" > /dev/null 2> "$T/err"; bg=$!
wait_for '[ -s "$T/args.log" ]' && polled
kill -TERM "$(cat "$T/runpid")"
wait "$bg"; rc=$?
check "D5: a TERM after the launch exits 143" '[ "$rc" = 143 ]'
check "D5: a TERM after the launch aborts nothing" '[ ! -s "$T/interrupts" ]'
check "D5: a TERM after the launch leaves the session running" '[ -e "$T/sessions/ses_http1" ]'
check "D5: a TERM after the launch says the session runs on" 'grep -q "runs on" "$T/err"'
cpid=$(LC_ALL=C tail -n 1 "$T/fakepids")
run -- --abort --dir "$D" > /dev/null 2>&1
# The abort removes the session but does not stop the detached client (it is still in its
# start-up); stop it too so its later flip and exit cannot leak into the following tests.
kill "$cpid" 2>/dev/null
wait_for '! kill -0 "$cpid" 2>/dev/null'

# (c): a failed create exits 1 and starts nothing; a budget overrun exits 1 and aborts
# the created id, leaving no session behind.
clear_all; : > "$T/v2-session-fail"
out=$(run -- --detach --dir "$D" --agent lane "p" 2>&1); rc=$?
check "D5(c): a failed session create exits 1 and starts nothing" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not create a session" && [ ! -s "$T/args.log" ]'
clear_all
p0=$(wc -l < "$T/fakepids")
# The clock stands still until the client has started; then the 2 s are over.
echo 1000 > "$T/clock"
runbg FAKE_START_GATE=1 OCM_START_MAX=2 -- --detach --dir "$D" "p" > "$T/out" 2>&1; bg=$!
wait_for '[ -s "$T/args.log" ]'
echo 1002 > "$T/clock.next"; mv "$T/clock.next" "$T/clock"
wait "$bg"; rc=$?; out=$(cat "$T/out")
check "D5(c): a budget overrun exits 1" '[ "$rc" = 1 ] && echo "$out" | grep -q "did not appear within 2 s"'
check "D5(c): the created id was aborted" 'grep -q "^ses_http1$" "$T/interrupts"'
check "D5(c): no session is left behind" '[ ! -e "$T/sessions/ses_http1" ]'
left=''
for p in $(LC_ALL=C tail -n +"$((p0 + 1))" "$T/fakepids"); do kill -0 "$p" 2>/dev/null && left="$left $p"; done
check "D5(c): a client was launched (the pid list grew)" '[ -n "$(LC_ALL=C tail -n +"$((p0 + 1))" "$T/fakepids")" ]'
check "D5(c): the detached client was killed on the overrun" '[ -z "$left" ]'

# One unreadable status read during the poll is "not yet"; the poll goes on to success.
# active-seq=1: the pre-dispatch busy read passes, the first poll read fails, the next ones
# answer (the client flips its session to busy 0.3 s in, the poll sleeps 1 s between looks).
clear_all; printf '1\n' > "$T/active-seq"
out=$(run FAKE_START_TICKS=3 FAKE_END_GATE=1 -- --detach --dir "$D" "p" > "$T/out" 2>&1); rc=$?
check "D5: one unreadable status read during the poll is 'not yet'; the poll goes on" '[ "$rc" = 0 ] && grep -q "^session started: ses_http1 (detached)$" "$T/out"'

# -c/--continue is not a session id: --detach refuses it before anything is created.
clear_all
out=$(run -- --detach --dir "$D" -c "p" 2>&1); rc=$?
check "D5: --detach -c is refused with exit 2 and creates nothing" '[ "$rc" = 2 ] && echo "$out" | grep -q -- "--detach needs a session id" && ! grep -q "^POST /api/session$" "$T/http.log" && [ ! -s "$T/args.log" ]'

# A caller -s id that ocm-run would use in a path is refused before anything happens.
clear_all
out=$(run -- --detach --dir "$D" -s '../x' "p" 2>&1); rc=$?
check "D5: a session id ocm-run refuses is a usage error (2)" '[ "$rc" = 2 ] && echo "$out" | grep -q "refusing session id"'
check "D5: the refused id made no POST and launched nothing" '! grep -q "^POST /api/session$" "$T/http.log" && [ ! -s "$T/args.log" ]'

# OCM_RETRY_SLEEP is validated and counted inside the start budget (fix 6).
clear_all
out=$(run OCM_RETRY_SLEEP=x -- --detach --dir "$D" "p" 2>&1); rc=$?
check "D5: OCM_RETRY_SLEEP that is not a whole number is a usage error (2)" '[ "$rc" = 2 ] && ! grep -q "^POST /api/session$" "$T/http.log"'
clear_all; : > "$T/locked-once"
# The clock stands still for 60 looks, far more than the client needs to report the lock.
i=0; while [ "$i" -lt 60 ]; do echo 1000; i=$((i + 1)); done > "$T/clock"; echo 9000 >> "$T/clock"
out=$(run OCM_RETRY_SLEEP=5 OCM_START_MAX=3 -- --detach --dir "$D" "p" 2>&1); rc=$?
check "D5: a retry that would not fit in the budget is skipped (no relaunch); the id is aborted" '[ "$rc" = 1 ] && echo "$out" | grep -q "did not appear within 3 s" && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 1 ] && grep -q "^ses_http1$" "$T/interrupts"'

# (d): the detached client's stderr is in the log (a non-local dispatch logs under
# TMPDIR in an unpredictable mktemp name; the local-directory branch logs in <dir>/.lane,
# checked with D5(f)).
clear_all; rm -f "${TMPDIR:-/tmp}"/ocm-run.ses_http1.*
run FAKE_END_GATE=1 -- --detach --dir "$D" "p" > /dev/null 2>&1; rc=$?
tmplog=$(LC_ALL=C ls "${TMPDIR:-/tmp}"/ocm-run.ses_http1.* 2>/dev/null | head -n 1)
# The fake client lists the session just before it writes the line: wait for the line.
[ -z "$tmplog" ] || wait_for 'grep -q "a line on stderr" "$tmplog"'
check "D5(d): the detached stderr lands in the tmp log" '[ "$rc" = 0 ] && [ -n "$tmplog" ] && grep -q "a line on stderr" "$tmplog"'
rm -f "${TMPDIR:-/tmp}"/ocm-run.ses_http1.*

# (e): "database is locked" on the first launch relaunches once, then succeeds. The first
# client hangs (locked-hang), so only ocm_detach_kill_client can stop it. The retry reuses
# the SAME session id: one session created, the first id printed, nothing aborted. The
# second client lives (FAKE_END_GATE) so the poll sees its session before it ends.
clear_all; : > "$T/locked-hang"
p1=$(wc -l < "$T/fakepids" 2>/dev/null || echo 0)
out=$(run FAKE_END_GATE=1 -- --detach --dir "$D" --agent lane "p" > "$T/out" 2> "$T/err"); rc=$?
check "D5(e): database locked relaunches once, then success" '[ "$rc" = 0 ] && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 2 ] && grep -q "retrying once" "$T/err" && grep -q "^session started: ses_http1 (detached)$" "$T/out"'
check "D5(e): the retry reused the first id: only one session was created" '[ "$(grep -c "^POST /api/session$" "$T/http.log")" = 1 ]'
check "D5(e): the first id was not aborted by the retry" '[ ! -s "$T/interrupts" ]'
fp1=$(LC_ALL=C sed -n "$((p1 + 1))p" "$T/fakepids")
check "D5(e): the first client is not left running by the retry" '[ -n "$fp1" ] && ! kill -0 "$fp1" 2>/dev/null'

# A failure after the create (here: <dir>/.lane cannot be created) aborts the created id
# and leaves no session behind.
clear_all; L2="$T/localfail"; mkdir -p "$L2"; : > "$L2/.lane"
out=$(run -- --detach --dir "$L2" "p" 2>&1); rc=$?
check "D5: a failed .lane creation exits 1" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not create"'
check "D5: the created id was aborted after the .lane failure" 'grep -q "^ses_http1$" "$T/interrupts"'
check "D5: no session is left behind after the .lane failure" '[ ! -e "$T/sessions/ses_http1" ]'

# (f): the local-directory branch (a real local dir) creates the session the same way
# (POST), passes -s, prints an id too, and logs the detached client's stderr in
# <dir>/.lane/ocm-run.<id>.log.
clear_all; L="$T/localwt"; mkdir -p "$L"
run FAKE_END_GATE=1 -- --detach --dir "$L" "p" > "$T/out" 2>&1; rc=$?
check "D5(f): the local-directory branch prints an id too" '[ "$rc" = 0 ] && grep -q "^session started: ses_http1 (detached)$" "$T/out"'
check "D5(f): the client takes the local directory from the session" '[ "$(cat "$T/client-dir")" = "$L" ]'
wait_for 'grep -q "a line on stderr" "$L/.lane/ocm-run.ses_http1.log"'
check "D5(d): the detached stderr is in <dir>/.lane/ocm-run.<id>.log" 'grep -q "a line on stderr" "$L/.lane/ocm-run.ses_http1.log"'

# A resumed session (-s <id> given by the caller) is the id polled and printed: the
# script does not create a new session and returns the resumed one.
clear_all
printf 'created\n%s\n' "$D" > "$T/sessions/ses_http9"
out=$(run FAKE_END_GATE=1 -- --detach --dir "$D" -s ses_http9 "p" > "$T/out" 2>&1); rc=$?
check "D5(f): a resumed session (-s) is the one polled and printed" '[ "$rc" = 0 ] && grep -q "^session started: ses_http9 (detached)$" "$T/out"'
check "D5(f): the resumed session created no new session (no POST /api/session)" '! grep -q "^POST /api/session$" "$T/http.log"'

# The caller's own -s session is never interrupted: a budget overrun (or a .lane failure)
# after the create must not abort an id the caller passed itself.
clear_all
printf 'created\n%s\n' "$D" > "$T/sessions/ses_http9"
out=$(run FAKE_START_GATE=1 OCM_START_MAX=2 -- --detach --dir "$D" -s ses_http9 "p" 2>&1); rc=$?
check "D5: a budget overrun with the caller's own -s id exits 1" '[ "$rc" = 1 ]'
check "D5: the caller's own -s id is never interrupted" '! grep -q ses_http9 "$T/interrupts"'
check "D5: the caller's own -s session still exists" '[ -e "$T/sessions/ses_http9" ]'
clear_all; L2="$T/localfail"; mkdir -p "$L2"; rm -rf "$L2/.lane"; : > "$L2/.lane"
printf 'created\n%s\n' "$L2" > "$T/sessions/ses_http9"
out=$(run -- --detach --dir "$L2" -s ses_http9 "p" 2>&1); rc=$?
check "D5: a .lane failure with the caller's own -s id exits 1" '[ "$rc" = 1 ] && echo "$out" | grep -q "could not create"'
check "D5: the caller's own -s id is not interrupted by the .lane failure" '! grep -q ses_http9 "$T/interrupts"'
check "D5: the caller's own -s session still exists after the .lane failure" '[ -e "$T/sessions/ses_http9" ]'

# An already-active caller id is refused even with OCM_ALLOW_BUSY=1: it would satisfy the
# first readiness poll before the new client started (CodeRabbit).
clear_all; busy ses_http9 "$D"
out=$(run OCM_ALLOW_BUSY=1 -- --detach --dir "$D" -s ses_http9 "p" 2>&1); rc=$?
check "D5: an active caller -s id is refused with exit 75 under OCM_ALLOW_BUSY=1" '[ "$rc" = 75 ] && echo "$out" | grep -q "already running; --detach needs an idle session"'
check "D5: the refused active id launched no client and was not interrupted" '[ ! -s "$T/args.log" ] && ! grep -q ses_http9 "$T/interrupts" && [ -e "$T/sessions/ses_http9" ]'

# The detached log in a local worktree is opened only as a plain file in a real .lane folder.
linked() { clear_all; L3="$T/linkwt"; rm -rf "$L3" "$T/elsewhere" "$T/keep"; mkdir -p "$L3" "$T/elsewhere"; printf 'keep me\n' > "$T/keep"; }
refused() { [ "$rc" = 1 ] && grep -q "$1; not writing the detached log" "$T/out" && [ ! -s "$T/args.log" ] && grep -q "^ses_http1$" "$T/interrupts"; }

linked; ln -s "$T/elsewhere" "$L3/.lane"
run -- --detach --dir "$L3" "p" > "$T/out" 2>&1; rc=$?
check "a linked .lane folder is refused" 'refused "is not a real folder" && [ -z "$(ls -A "$T/elsewhere")" ]'
linked; ln -s "$T/elsewhere" "$L3/.lane"; printf 'created\n%s\n' "$L3" > "$T/sessions/ses_http9"
run -- --detach --dir "$L3" -s ses_http9 "p" > "$T/out" 2>&1; rc=$?
check "a linked .lane folder never aborts the caller's own id" '[ "$rc" = 1 ] && [ ! -s "$T/args.log" ] && [ ! -s "$T/interrupts" ]'

linked; mkdir "$L3/.lane"; ln -s "$T/keep" "$L3/.lane/ocm-run.ses_http1.log"
run -- --detach --dir "$L3" "p" > "$T/out" 2>&1; rc=$?
check "a linked log is refused and its target is unchanged" 'refused "is not a plain file" && [ "$(cat "$T/keep")" = "keep me" ]'
linked; mkdir "$L3/.lane"; ln -s "$T/keep" "$L3/.lane/ocm-run.ses_http9.log"; printf 'created\n%s\n' "$L3" > "$T/sessions/ses_http9"
run -- --detach --dir "$L3" -s ses_http9 "p" > "$T/out" 2>&1; rc=$?
check "a linked log of a resumed session is refused and its id is not aborted" '[ "$rc" = 1 ] && [ ! -s "$T/args.log" ] && [ ! -s "$T/interrupts" ] && [ "$(cat "$T/keep")" = "keep me" ]'
linked; mkdir "$L3/.lane"; ln -s "$T/elsewhere/absent" "$L3/.lane/ocm-run.ses_http1.log"
run -- --detach --dir "$L3" "p" > "$T/out" 2>&1; rc=$?
check "a log that is a link to nothing is refused" 'refused "is not a plain file" && [ ! -e "$T/elsewhere/absent" ]'
linked; mkdir -p "$L3/.lane/ocm-run.ses_http1.log"
run -- --detach --dir "$L3" "p" > "$T/out" 2>&1; rc=$?
check "a folder with the log name is refused" 'refused "is not a plain file"'

linked; mkdir "$L3/.lane"; ln "$T/keep" "$L3/.lane/ocm-run.ses_http1.log"
run -- --detach --dir "$L3" "p" > "$T/out" 2>&1; rc=$?
check "a log with a second name is refused and the other name keeps its content" 'refused "has another name" && [ "$(cat "$T/keep")" = "keep me" ]'
linked; mkdir "$L3/.lane" "$T/nofind.d" 2>/dev/null; : > "$L3/.lane/ocm-run.ses_http1.log"
printf '#!/bin/sh\nexit 1\n' > "$T/nofind.d/find"; chmod +x "$T/nofind.d/find"
run PATH="$T/nofind.d:$T/bin:$PATH" -- --detach --dir "$L3" "p" > "$T/out" 2>&1; rc=$?
check "a log whose link count cannot be read is refused" 'refused "could not read the link count of .*"'

linked; mkdir "$L3/.lane"; printf 'old content\n' > "$L3/.lane/ocm-run.ses_http1.log"
run FAKE_END_GATE=1 -- --detach --dir "$L3" "p" > "$T/out" 2>&1; rc=$?
# The fake client lists the session just before it writes the line: wait for the line.
wait_for 'grep -q "a line on stderr" "$L3/.lane/ocm-run.ses_http1.log"'
check "a plain log of an earlier run is written again" '[ "$rc" = 0 ] && grep -q "a line on stderr" "$L3/.lane/ocm-run.ses_http1.log" && ! grep -q "old content" "$L3/.lane/ocm-run.ses_http1.log"'

# The retry launches a second time, so the log is checked again then. The pause before it lasts until
# the test has put the other file in place.
swap_log() { # <ln option or nothing>
  wait_for 'grep -q "retrying once" "$T/out" 2>/dev/null'
  rm -f "$L3/.lane/ocm-run.ses_http1.log"; ln ${1:-} "$T/keep" "$L3/.lane/ocm-run.ses_http1.log"
  : > "$T/swapped"
}
retry_run() {
  : > "$T/locked-once"; printf '%s\n' "until_ok '[ ! -d \"\$T\" ] || [ -e \"\$T/swapped\" ]'" > "$T/on-sleep-4"
  runbg PATH="$T/hooks:$T/bin:$PATH" OCM_RETRY_SLEEP=4 -- --detach --dir "$L3" "p" > "$T/out" 2>&1; bg=$!
}
linked; retry_run
swap_log -s
wait "$bg"; rc=$?
check "a log turned into a link before the retry is refused" '[ "$rc" = 1 ] && grep -q "is not a plain file" "$T/out" && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 1 ] && grep -q "^ses_http1$" "$T/interrupts" && [ "$(cat "$T/keep")" = "keep me" ]'

linked; retry_run
swap_log
wait "$bg"; rc=$?
check "a log given a second name before the retry is refused and keeps its content" '[ "$rc" = 1 ] && grep -q "has another name" "$T/out" && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 1 ] && grep -q "^ses_http1$" "$T/interrupts" && [ "$(cat "$T/keep")" = "keep me" ]'

clear_all
run OCM_RETRY_SLEEP=x -- --dir "$D" "p" > "$T/out" 2>&1; rc=$?
check "OCM_RETRY_SLEEP is checked without --detach too" '[ "$rc" = 2 ] && grep -q "OCM_RETRY_SLEEP must be a whole number" "$T/out" && ! grep -q "^POST /api/session$" "$T/http.log" && [ ! -s "$T/args.log" ]'
fi

if in_part refusals; then
touch "$T/v2"
# --- 8b. SEATHLTH-1: a structured provider error of THIS session, before it lists, ends --detach at once.
# The fake client writes the error line to the detached log (its stdout) and waits; "wait-event" makes the
# poll's first read come after that line. Rules: exit 76 and the single line "start-refused: <code>" only
# when the last status read succeeds and does not list the session; a listed session is "started" (exit 0);
# an unreadable status is exit 1 with no such line; the caller's own -s id is never aborted.

refuse_setup
refuse_run FAKE_ERROR=billing402 -- --detach --dir "$D" "p"
check "a billing error event before the session lists exits 76 with the single stdout line start-refused: provider-billing" '[ "$rc" = 76 ] && only_line "start-refused: provider-billing"'
check "the refusal never prints the provider message, cleans up (the created id is aborted) and leaves no session" '! grep -qi "payment" "$T/out" "$T/err" && grep -q "^ses_http1$" "$T/interrupts" && [ ! -e "$T/sessions/ses_http1" ]'
refuse_setup
refuse_run FAKE_ERROR=billing400 -- --detach --dir "$D" "p"
check "a billing phrase with status 400 is provider-billing" '[ "$rc" = 76 ] && only_line "start-refused: provider-billing" && ! grep -qi "credit" "$T/out"'
refuse_setup
refuse_run FAKE_ERROR=auth401 -- --detach --dir "$D" "p"
check "an auth error event exits 76 with start-refused: provider-auth" '[ "$rc" = 76 ] && only_line "start-refused: provider-auth"'
refuse_setup
refuse_run FAKE_ERROR=auth403 -- --detach --dir "$D" "p"
check "a 403 error event is provider-auth too" '[ "$rc" = 76 ] && only_line "start-refused: provider-auth"'
refuse_setup
refuse_run FAKE_ERROR=rate429 -- --detach --dir "$D" "p"
check "a rate-limit event exits 76 with start-refused: rate-limit" '[ "$rc" = 76 ] && only_line "start-refused: rate-limit"'

# Another session's error line, an id that only begins like ours, and a status/phrase that is not a known
# refusal: nothing ends the wait early; the budget decides, exactly as before (exit 1, nothing printed).
refuse_setup
refuse_run FAKE_ERROR=billing402 FAKE_ERROR_SID=ses_other OCM_START_MAX=3 -- --detach --dir "$D" "p"
check "an error line of another session id never counts" '[ "$rc" = 1 ] && ! grep -q "start-refused" "$T/out" "$T/err" && grep -q "did not appear within 3 s" "$T/err"'
refuse_setup
refuse_run FAKE_ERROR=billing402 FAKE_ERROR_SID=ses_http10 OCM_START_MAX=3 -- --detach --dir "$D" "p"
check "an error line of an id that only begins like this one never counts" '[ "$rc" = 1 ] && ! grep -q "start-refused" "$T/out" "$T/err"'
for kind in billing400-plain other500; do
  refuse_setup
  refuse_run FAKE_ERROR=$kind OCM_START_MAX=3 -- --detach --dir "$D" "p"
  check "a $kind event matches no fixed code: the existing budget decides (exit 1, no start-refused)" '[ "$rc" = 1 ] && ! grep -q "start-refused" "$T/out" "$T/err" && grep -q "did not appear within 3 s" "$T/err"'
done

# Forged or unrelated text never counts: a matching line in other files, and a matching event that does
# not begin the line.
refuse_setup
printf '{"type":"error","sessionID":"ses_http1","error":{"data":{"status":402}}}\n' > "$T/forged.log"
printf '{"type":"error","sessionID":"ses_http1","error":{"data":{"status":402}}}\n' > "$T/tmp/ocm-run.ses_http1.forged"
refuse_run FAKE_ERROR=leading-text OCM_START_MAX=3 -- --detach --dir "$D" "p"
check "a forged line in an unrelated file or in stderr never counts" '[ "$rc" = 1 ] && ! grep -q "start-refused" "$T/out" "$T/err" && grep -q "did not appear within 3 s" "$T/err"'

# Unchanged: no error event, the session lists as before.
refuse_setup
run FAKE_END_GATE=1 -- --detach --dir "$D" "p" > "$T/out" 2> "$T/err"; rc=$?
check "no error event keeps the existing poll and budget unchanged" '[ "$rc" = 0 ] && only_line "session started: ses_http1 (detached)" && [ ! -s "$T/interrupts" ]'

# The worst fault would be a session that HAS started and is reported refused (two lanes in one
# worktree): every way the last read can disagree with the log.
for mode in fail-busy revive fail; do
  refuse_setup; printf '1' > "$T/hide-n"; printf '%s' "$mode" > "$T/interrupt-mode"
  refuse_run FAKE_ERROR=billing402 FAKE_ERROR_BUSY=1 -- --detach --dir "$D" "p"
  check "a session still listed after the cleanup is reported started, never refused (abort mode: $mode)" '[ "$rc" = 0 ] && only_line "session started: ses_http1 (detached)" && ! grep -q "start-refused" "$T/out" "$T/err"'
done
refuse_setup; : > "$T/second-read-busy"; printf 'fail' > "$T/interrupt-mode"
refuse_run FAKE_ERROR=billing402 -- --detach --dir "$D" "p"
check "a session that appears only in the second status read is reported started, never refused" '[ "$rc" = 0 ] && only_line "session started: ses_http1 (detached)" && ! grep -q "start-refused" "$T/out" "$T/err"'
refuse_setup; : > "$T/second-read-broken"; printf 'fail' > "$T/interrupt-mode"
refuse_run FAKE_ERROR=billing402 -- --detach --dir "$D" "p"
check "an unreadable second status read is exit 1 with no start-refused line" '[ "$rc" = 1 ] && [ ! -s "$T/out" ] && ! grep -q "start-refused" "$T/err" && grep -q "could not read the session status" "$T/err"'
refuse_setup; : > "$T/broken-after-interrupt"
refuse_run FAKE_ERROR=billing402 -- --detach --dir "$D" "p"
check "an unreadable status after the cleanup is exit 1 with no start-refused line" '[ "$rc" = 1 ] && [ ! -s "$T/out" ] && ! grep -q "start-refused" "$T/err" && grep -q "could not read the session status" "$T/err"'
# The caller's own -s id: never aborted; refused only when it does not list, started when it does.
refuse_setup; printf 'idle\n%s\n' "$D" > "$T/sessions/ses_http9"
refuse_run FAKE_ERROR=billing402 OCM_START_MAX=3 -- --detach --dir "$D" -s ses_http9 "p"
check "an own -s id with a billing error never gives 76 or start-refused: exit 1 as before, and it is never aborted" '[ "$rc" = 1 ] && [ ! -s "$T/out" ] && ! grep -q "start-refused" "$T/err" && [ ! -s "$T/interrupts" ] && [ -e "$T/sessions/ses_http9" ]'
refuse_setup; printf 'idle\n%s\n' "$D" > "$T/sessions/ses_http9"; printf '1' > "$T/hide-n"
refuse_run FAKE_ERROR=billing402 FAKE_ERROR_BUSY=1 -- --detach --dir "$D" -s ses_http9 "p"
check "an own -s id that lists after the error is reported started, never refused, and is never aborted" '[ "$rc" = 0 ] && only_line "session started: ses_http9 (detached)" && [ ! -s "$T/interrupts" ]'
fi

if in_part no-route; then
touch "$T/v2"
# --- 8c. A client that has ENDED, whose whole log is one complete "no route" error line of this session, with
# at most the client's own version warning before it, did no work: exit 76 with "start-refused: model-missing". Everything else keeps the budget's answer (exit 1).
no_refusal() { [ "$rc" = 1 ] && [ ! -s "$T/out" ] && ! grep -q "start-refused" "$T/err"; }
refuse_setup
refuse_run FAKE_NO_ROUTE=plain -- --detach --dir "$D" "p"
check "an ended client with one no-route error line exits 76 with start-refused: model-missing" '[ "$rc" = 76 ] && only_line "start-refused: model-missing"'
check "that refusal names neither the message nor the model, and the created session is aborted" '! grep -qi -e "unavailable" -e "example/model" "$T/out" "$T/err" && grep -q "^ses_http1$" "$T/interrupts"'
refuse_setup
refuse_run FAKE_NO_ROUTE=warned -- --detach --dir "$D" "p"
check "the client's version warning before the no-route error line is still start-refused: model-missing" '[ "$rc" = 76 ] && only_line "start-refused: model-missing"'
for kind in late-warning two-warnings only-warning longer-warning prefixed-warning other-host-warning early-line warned-later-line alive no-output cut-line no-newline other-code in-message after-work later-line long-line; do
  refuse_setup
  refuse_run FAKE_NO_ROUTE=$kind OCM_START_MAX=3 -- --detach --dir "$D" "p"
  check "no-route, case $kind: not a refusal, the budget decides" 'no_refusal && grep -q "did not appear within 3 s" "$T/err"'
done
refuse_setup
refuse_run FAKE_NO_ROUTE=plain FAKE_ERROR_SID=ses_http10 OCM_START_MAX=3 -- --detach --dir "$D" "p"
check "a no-route line of another session is not a refusal" 'no_refusal && grep -q "did not appear within 3 s" "$T/err"'
refuse_setup; : > "$T/locked-once"
refuse_run FAKE_NO_ROUTE=plain OCM_START_MAX=8 -- --detach --dir "$D" "p"
check "a no-route line after a relaunch is not a refusal: the first client's log is gone" 'no_refusal && [ "$(wc -l < "$T/args.log" | tr -d " ")" = 2 ]'
refuse_setup
refuse_run FAKE_NO_ROUTE=plain FAKE_ERROR_BUSY=1 -- --detach --dir "$D" "p"
check "no-route while another session runs in the directory is not a refusal" 'no_refusal && grep -q "a session runs in" "$T/err"'
refuse_setup; : > "$T/second-read-busy"; printf 'fail' > "$T/interrupt-mode"
refuse_run FAKE_NO_ROUTE=plain -- --detach --dir "$D" "p"
check "no-route, a session listed only in the second status read is never refused" '[ "$rc" = 0 ] && ! grep -q "start-refused" "$T/out" "$T/err"'
for broken in second-read-broken broken-after-interrupt; do
  refuse_setup; : > "$T/$broken"
  refuse_run FAKE_NO_ROUTE=plain -- --detach --dir "$D" "p"
  check "no-route with an unreadable status ($broken) is not a refusal" 'no_refusal && grep -q "could not read the session status" "$T/err"'
done
refuse_setup; printf 'idle\n%s\n' "$D" > "$T/sessions/ses_http9"
refuse_run FAKE_NO_ROUTE=plain OCM_START_MAX=3 -- --detach --dir "$D" -s ses_http9 "p"
check "no-route on a caller's own -s id is not a refusal, and the id is not aborted" 'no_refusal && [ ! -s "$T/interrupts" ]'

# The pin names this launcher.
sum=$( (command -v sha256sum >/dev/null 2>&1 && sha256sum "$here/bin/ocm-run" || shasum -a 256 "$here/bin/ocm-run") | cut -c1-64 )
read -r want pinjunk < "$here/scripts/ocm-run-hash.txt"
check "the pin file matches the changed launcher" '[ -n "$want" ] && [ "$sum" = "$want" ]'
clear_all
fi

if in_part main; then
# --- 9. KF-15: --usage <id> prints the session body and its message list, one JSON line each
clear_all; touch "$T/v2"; : > "$T/http.log"
printf '{"data":{"id":"ses_U1","cost":0.0079,\n  "tokens":{"input":25563,"output":3775,"reasoning":4494,"cache":{"read":246651,"write":0}},\n  "time":{"created":1793313007225,"updated":1793313077884},"agent":"lane","model":{"id":"minimax/minimax-m3.1-flash","providerID":"openrouter"}}}\n' > "$T/usage/ses_U1"
printf '{"data":[{"id":"m1","type":"user"},\n{"id":"m2","type":"assistant"},{"id":"m3","type":"assistant"}]}\n' > "$T/usage/ses_U1.messages"
out=$(run -- --usage ses_U1 2>"$T/err"); rc=$?
check "--usage: exit 0; line 1 is the session body on one line, line 2 the message list" '[ "$rc" = 0 ] && [ "$(printf "%s\n" "$out" | wc -l | tr -d " ")" = 2 ] && [ "$(printf "%s\n" "$out" | sed -n 1p)" = "$(tr -d "\n" < "$T/usage/ses_U1")" ] && [ "$(printf "%s\n" "$out" | sed -n 2p)" = "$(tr -d "\n" < "$T/usage/ses_U1.messages")" ]'
check "--usage: starts no run and needs no --dir" '[ ! -s "$T/args.log" ] && [ ! -s "$T/err" ]'
check "--usage: reads exactly the two session routes" '[ "$(grep -c "^GET /api/session/" "$T/http.log")" = 2 ] && grep -q "^GET /api/session/ses_U1$" "$T/http.log" && grep -q "^GET /api/session/ses_U1/message$" "$T/http.log"'
rm -f "$T/usage/ses_U1.messages"
out=$(run -- --usage=ses_U1 2>"$T/err"); rc=$?
check "--usage=<id>: an unreadable message list leaves one line, still exit 0" '[ "$rc" = 0 ] && [ "$(printf "%s\n" "$out" | wc -l | tr -d " ")" = 1 ] && [ "$(printf "%s\n" "$out" | sed -n 1p)" = "$(tr -d "\n" < "$T/usage/ses_U1")" ]'
out=$(run -- --usage ses_NOPE 2>"$T/err"); rc=$?
check "--usage: an unknown session is exit 1 and named" '[ "$rc" = 1 ] && grep -q "no session ses_NOPE" "$T/err" && [ -z "$out" ]'
: > "$T/http.log"
out=$(run -- --usage "ses_U1/../x" 2>"$T/err"); rc=$?
check "--usage: an id with a path character is a usage error (2) before any request" '[ "$rc" = 2 ] && [ ! -s "$T/http.log" ]'
out=$(run -- --usage "x; id" 2>"$T/err"); rc=$?
check "--usage: an id without the ses_ prefix is a usage error (2) before any request" '[ "$rc" = 2 ] && [ ! -s "$T/http.log" ]'
out=$(run -- --usage 2>"$T/err"); rc=$?
check "--usage without an id is a usage error (2)" '[ "$rc" = 2 ]'
out=$(run -- --usage ses_U1 --status --dir "$D" 2>"$T/err"); rc=$?
check "--usage with another mode is a usage error (2)" '[ "$rc" = 2 ] && [ ! -s "$T/http.log" ]'
# --all-messages: every page of assistant messages, newest first, closed by an empty page.
paged() { # $1: assistant messages; a prompt first and an idle last, and a cursor-shaped tool input
  rm -f "$T/usage"/page-* "$T/usage/endless"; : > "$T/http.log"
  # The 6 s for all pages must not end a walk on a slow host: the end is set from a later time than
  # any look at the clock after it. The test of the 6 s sets a clock of its own.
  printf '100060\n100000\n' > "$T/clock"
  python3 -c '
import json, sys
n = int(sys.argv[1])
rows = [{"id": "u0", "type": "user"}]
rows += [{"id": "a%d" % i, "type": "assistant", "finish": "tool-calls", "content": [{"input": {"cursor": {"next": "WRONG"}}}]} for i in range(1, n + 1)]
if n: rows[-1]["finish"] = "stop"
json.dump(rows + [{"id": "i0", "type": "idle"}], sys.stdout)' "$1" > "$T/usage/ses_U1.paged"
}
tally() { printf '%s\n' "$out" | sed 1d | python3 -c '
import json, sys
pages = [json.loads(l)["data"] for l in sys.stdin if l.strip()]
ids = [m["id"] for p in pages for m in p]
print(len(pages), len(ids), len(set(ids)), "end" if pages and not pages[-1] else "open", pages[0][0]["finish"] if pages and pages[0] else "-")'; }
paged 388; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: 388 steps are all printed once, newest first, and closed by an empty page" '[ "$rc" = 0 ] && [ "$(tally)" = "3 388 388 end stop" ] && [ ! -s "$T/err" ] && [ "$(printf "%s\n" "$out" | sed -n 1p)" = "$(tr -d "\n" < "$T/usage/ses_U1")" ]'
mkdir "$T/usage-tmp"; out=$(run TMPDIR="$T/usage-tmp" -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: no temp file is left behind" '[ "$rc" = 0 ] && [ -z "$(ls -A "$T/usage-tmp")" ]'
paged 200; out=$(run -- --all-messages --usage ses_U1 2>"$T/err"); rc=$?
check "--all-messages: exactly one full page still ends with the empty page" '[ "$rc" = 0 ] && [ "$(tally)" = "2 200 200 end stop" ]'
paged 0; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: no assistant message is one empty page" '[ "$rc" = 0 ] && [ "$(tally)" = "1 0 0 end -" ]'
paged 388; echo fail > "$T/usage/page-2"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a page that fails leaves the list open and says so, still exit 0" '[ "$rc" = 0 ] && [ "$(tally)" = "1 200 200 open stop" ] && grep -q "could not read page 2 (HTTP 500)" "$T/err"'
paged 388; echo html > "$T/usage/page-2"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a 200 that is not JSON is not printed, and the list stays open" '[ "$rc" = 0 ] && [ "$(tally)" = "1 200 200 open stop" ] && grep -q "could not read page 2" "$T/err"'
paged 388; echo split > "$T/usage/page-1"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a page sent over several lines is printed as one, and its cursor is still found" '[ "$rc" = 0 ] && [ "$(tally)" = "3 388 388 end stop" ] && [ "$(printf "%s\n" "$out" | wc -l | tr -d " ")" = 4 ]'
paged 388; echo no-cursor > "$T/usage/page-1"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a page with no cursor of its own leaves the list open; message content is never taken for the cursor" '[ "$rc" = 0 ] && [ "$(tally)" = "1 200 200 open stop" ] && grep -q "no next cursor" "$T/err" && [ "$(cat "$T/usage/page-reads")" = 1 ]'
paged 3; touch "$T/usage/endless"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a list that never ends stops after 12 pages, open" '[ "$rc" = 0 ] && [ "$(cat "$T/usage/page-reads")" = 12 ] && [ "$(tally)" = "12 36 3 open stop" ] && grep -q "stopped at its limit" "$T/err"'
# On the clock page 1 takes 4 s; page 2 needs 4 s, within a limit of its own but not in the 2 s left.
paged 388; printf '1000\n1000\n1004\n' > "$T/clock"; echo slow > "$T/usage/page-2"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: two pages of 4 s each: the second is cut at 6 s in all, open" '[ "$rc" = 0 ] && [ "$(tally)" = "1 200 200 open stop" ] && grep -q "could not read page 2" "$T/err"'
paged 0; python3 -c 'import json; print(json.dumps([{"id":"a1","type":"assistant","text":"x"*34000000}]))' > "$T/usage/ses_U1.paged"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a page over 32 MiB is not printed" '[ "$rc" = 0 ] && [ "$(printf "%s\n" "$out" | wc -l | tr -d " ")" = 1 ] && grep -q "could not read page 1" "$T/err"'
paged 0; python3 -c 'import json; print(json.dumps([{"id":"a1","type":"assistant","text":"x"*(33554432-len(json.dumps({"data":[{"id":"a1","type":"assistant","text":""}],"cursor":{"previous":"cur_a1","next":"cur_a1"}},separators=(",",":")))+1)}]))' > "$T/usage/ses_U1.paged"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a page one byte over 32 MiB is not printed, not even cut short" '[ "$rc" = 0 ] && [ "$(printf "%s\n" "$out" | wc -l | tr -d " ")" = 1 ] && grep -q "could not read page 1" "$T/err"'
paged 0; python3 -c 'import json; print(json.dumps([{"id":"a%d"%i,"type":"assistant","finish":"stop","text":"x"*100000} for i in range(400)]))' > "$T/usage/ses_U1.paged"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: the 32 MiB are for all pages together: 20 MB is printed, the next 20 MB is not" '[ "$rc" = 0 ] && [ "$(tally)" = "1 200 200 open stop" ] && grep -q "could not read page 2" "$T/err"'
paged 388; echo chunked > "$T/usage/page-2"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
wait_for '[ -s "$T/usage/chunks-sent" ]'
check "--all-messages: a chunked page of undeclared length is stopped while it downloads, and the list stays open" '[ "$rc" = 0 ] && [ "$(tally)" = "1 200 200 open stop" ] && grep -q "could not read page 2" "$T/err" && [ "$(cat "$T/usage/chunks-sent")" -lt 100 ]'
paged 388; echo dropped > "$T/usage/page-2"; out=$(run -- --usage ses_U1 --all-messages 2>"$T/err"); rc=$?
check "--all-messages: a page whose connection is lost half way is not printed, and the list stays open" '[ "$rc" = 0 ] && [ "$(printf "%s\n" "$out" | wc -l | tr -d " ")" = 2 ] && grep -q "could not read page 2" "$T/err"'
# Stopped while page 2 is under way: page 1 is in the temp file at that moment ("held" proves it).
for s in HUP:129 INT:130 PIPE:141 TERM:143; do
  paged 388; echo hold > "$T/usage/page-2"; rm -f "$T/runpid" "$T/usage-tmp"/*
  runbg TMPDIR="$T/usage-tmp" INT_SH="$RUNSH" RUNSH="$T/bin/int-sh" -- --usage ses_U1 --all-messages > "$T/out" 2> "$T/err"; bg=$!
  wait_for '[ "$(cat "$T/usage/page-reads" 2>/dev/null)" = 2 ]'
  pid=$(cat "$T/runpid"); echo "$pid" >> "$T/pids"; held=$(ls -A "$T/usage-tmp")
  kill -s "${s%:*}" "$pid"; touch "$T/usage/page-release"; wait "$bg" 2>/dev/null; rc=$?
  check "--all-messages stopped by ${s%:*}: no temp file is left behind, and the status is still ${s#*:}" '[ "$rc" = "${s#*:}" ] && [ -n "$held" ] && [ -z "$(ls -A "$T/usage-tmp")" ]'
done
rm -f "$T/usage"/*.paged "$T/usage"/page-* "$T/usage/endless" "$T/clock"; : > "$T/http.log"
out=$(run -- --all-messages --dir "$D" 2>"$T/err"); rc=$?
check "--all-messages without --usage is a usage error (2) before any request" '[ "$rc" = 2 ] && [ ! -s "$T/http.log" ]'
touch "$T/usage-broken"
out=$(run -- --usage ses_U1 2>"$T/err"); rc=$?
check "--usage: a server error on the session read is exit 3, nothing printed" '[ "$rc" = 3 ] && [ -z "$out" ] && grep -q "could not read session ses_U1" "$T/err"'
rm -f "$T/usage-broken"
out=$(run TMPDIR="$T/no-such-dir" -- --usage ses_U1 2>"$T/err"); rc=$?
check "--usage: a temp file that cannot be made is exit 3 (1 stays 'no such session')" '[ "$rc" = 3 ] && [ -z "$out" ] && grep -q "could not create a temp file" "$T/err"'
touch "$T/auth-required"; printf 'opencode:pw-usage\n' > "$T/auth-required"; printf 'OPENCODE_SERVER_PASSWORD=pw-usage\n' > "$T/auth.env"
out=$(run OPENCODE_AUTH_FILE="$T/auth.env" -- --usage ses_U1 2>"$T/err"); rc=$?
check "--usage: the auth file's password reaches the server (basic auth), exit 0" '[ "$rc" = 0 ] && [ "$(printf "%s\n" "$out" | wc -l | tr -d " ")" = 1 ]'
rm -f "$T/auth-required" "$T/auth.env"
clear_all; rm -f "$T/v2"
out=$(run -- --usage ses_U1 2>"$T/err"); rc=$?
check "--usage on a v1 server is exit 3 and says so" '[ "$rc" = 3 ] && grep -q "needs a v2 server" "$T/err"'

# --- the value of an option is a value, never another option
live() { clear_all; touch "$T/v2"; printf 'busy\n%s\n' "$D" > "$T/sessions/ses_live"; }
untouched() { [ ! -s "$T/http.log" ] && [ ! -s "$T/aborts" ] && [ ! -s "$T/interrupts" ] && [ ! -s "$T/args.log" ] && [ -f "$T/sessions/ses_live" ]; }
for opt in --dir --agent -m --model --variant --format -s --session -f --file --title --log-level --completions --command --port -p --password -u --username; do
  live
  out=$(run -- --dir "$D" "$opt" --abort "p" 2>&1); rc=$?
  check "a value starting with - after $opt is a usage error (2), with no request and no abort" '[ "$rc" = 2 ] && echo "$out" | grep -qxF -- "ocm-run: $opt needs a value; one starting with - is not accepted" && untouched'
done
for val in --continue -c --status --detach --help -h; do
  live
  out=$(run -- --dir "$D" -m p/m --variant "$val" "p" 2>&1); rc=$?
  check "--variant $val is a usage error (2), not read as $val" '[ "$rc" = 2 ] && echo "$out" | grep -qF -- "--variant needs a value" && ! echo "$out" | grep -q "^Usage:" && untouched'
done
live
out=$(run -- --dir "$D" --usage --abort 2>&1); rc=$?
check "--usage --abort is a usage error (2) with no abort" '[ "$rc" = 2 ] && untouched'
live
out=$(run -- --dir "$D" --agent lane --help 2>&1); rc=$?
check "--help after a complete option is still help" '[ "$rc" = 0 ] && echo "$out" | grep -q "^Usage:"'
live
out=$(run -- --abort --dir "$D" 2>&1); rc=$?
check "--abort on its own still stops the running session" '[ "$rc" = 0 ] && [ ! -f "$T/sessions/ses_live" ]'
fi

check "no fake server, client or pause waited in vain" '[ ! -s "$T/late" ] || { cat "$T/late"; false; }'

printf '%s failed\n' "$fails"
[ "$fails" = 0 ]
