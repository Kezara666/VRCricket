"""Serve this folder over HTTPS so a Quest on the same Wi-Fi can use WebXR,
and record gameplay telemetry the game sends back.

Run:  python serve_https.py
Then open https://<this PC's IP>:8443 in the Quest Browser and accept the certificate warning.

Endpoints:
  POST /log      game telemetry (JSON array of events) -> logs/play-YYYYMMDD.jsonl
  GET  /version  modification times of the game files (the page uses it to offer a reload)
  POST /tts      {"text": ...} -> WAV commentary from Gemini TTS (key in .env), cached in tts_cache/
Printed lines starting with BATCH / ANOMALY / ERROR are meant to be watched live.
"""
import base64
import hashlib
import http.server
import json
import struct
import urllib.error
import urllib.request
import os
import socket
import ssl
import threading
import time

PLAIN = os.environ.get("PLAIN") == "1"  # plain HTTP on 8090, for desktop testing only
PORT = 8090 if PLAIN else 8443
HERE = os.path.dirname(os.path.abspath(__file__))
os.chdir(HERE)
LOG_DIR = os.path.join(HERE, "logs")
os.makedirs(LOG_DIR, exist_ok=True)
WATCHED = ["engine.js", "index.html"]  # changes here need a page refresh
HOT = "game.js"  # hot-swapped live by engine.js
BATCH_EVERY = 6

# Never serve secrets, logs or certificates to the network.
BLOCKED = (".env", ".git", "certs", "logs", "tts_cache", "serve_https.py", "work")


def load_env():
    env = {}
    try:
        with open(os.path.join(HERE, ".env"), encoding="utf-8") as f:
            for line in f:
                if "=" in line and not line.lstrip().startswith("#"):
                    k, v = line.split("=", 1)
                    env[k.strip()] = v.strip()
    except OSError:
        pass
    return env


GEMINI_KEY = os.environ.get("GEMINI_API_KEY") or load_env().get("GEMINI_API_KEY")
TTS_MODELS = ["gemini-3.8-flash-tts", "gemini-3.1-flash-tts-preview", "gemini-2.5-flash-preview-tts"]
TTS_VOICE = "Fenrir"
TTS_DIR = os.path.join(HERE, "tts_cache")
os.makedirs(TTS_DIR, exist_ok=True)
tts_locks = {}
tts_state = {"cooldown_until": 0}
tts_lock = threading.Lock()


def pcm_to_wav(pcm, rate=24000):
    return b"RIFF" + struct.pack("<I", 36 + len(pcm)) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16) + b"data" + struct.pack("<I", len(pcm)) + pcm


def tts(text):
    """Return WAV bytes for text, from the cache or Gemini. None if unavailable."""
    key = hashlib.sha1(f"{TTS_VOICE}|{text}".encode()).hexdigest()
    path = os.path.join(TTS_DIR, key + ".wav")
    with tts_lock:
        lk = tts_locks.setdefault(key, threading.Lock())
    with lk:  # one request per line; others wait for it and then read the cache
        if os.path.exists(path):
            with open(path, "rb") as f:
                return f.read()
        if not GEMINI_KEY or time.time() < tts_state["cooldown_until"]:
            return None
        limited = 0
        body = json.dumps({"contents": [{"parts": [{"text": text}]}], "generationConfig": {
            "responseModalities": ["AUDIO"], "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": TTS_VOICE}}}}}).encode()
        for model in TTS_MODELS:
            req = urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                                         data=body, headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY})
            try:
                r = json.load(urllib.request.urlopen(req, timeout=30))
                part = r["candidates"][0]["content"]["parts"][0]["inlineData"]
                audio = base64.b64decode(part["data"])
                if not audio.startswith(b"RIFF"):
                    rate = 24000
                    if "rate=" in part.get("mimeType", ""):
                        rate = int(part["mimeType"].split("rate=")[1].split(";")[0])
                    audio = pcm_to_wav(audio, rate)
                with open(path, "wb") as f:
                    f.write(audio)
                return audio
            except (urllib.error.URLError, KeyError, IndexError, ValueError, TimeoutError) as err:
                if getattr(err, "code", None) == 429:
                    limited += 1
                else:
                    print(f"TTS {model} failed: {getattr(err, 'code', '')} {str(err)[:120]}", flush=True)
        if limited == len(TTS_MODELS):
            # Out of quota on every model: stop asking for a while; cached lines still play.
            tts_state["cooldown_until"] = time.time() + 600
            print("TTS quota used up on all models; pausing new lines for 10 minutes", flush=True)
        return None

lock = threading.Lock()
recent = []  # ball summaries since the last BATCH line


def log_path():
    return os.path.join(LOG_DIR, time.strftime("test-%Y%m%d.jsonl" if PLAIN else "play-%Y%m%d.jsonl"))


def summarize_ball(e):
    d = e.get("del", {})
    c = e.get("contact") or {}
    o = e.get("outcome", {})
    return {
        "type": d.get("type"), "kmh": d.get("kmh"), "result": o.get("text"), "runs": o.get("runs"),
        "near": e.get("nearMiss"), "peak": e.get("peakBatSpeed"), "zone": c.get("zone"),
        "bat": c.get("batSpeed"), "exit": c.get("exitKmh"), "timing": e.get("timing"),
    }


def report(events):
    for e in events:
        t = e.get("type")
        if t == "error":
            print(f"ERROR {e.get('msg')} @ {e.get('src')}:{e.get('line')}", flush=True)
        elif t == "ball":
            s = summarize_ball(e)
            for a in e.get("anomalies", []):
                print(f"ANOMALY {a} | {json.dumps(s)}", flush=True)
            recent.append(s)
            if len(recent) >= BATCH_EVERY:
                hits = sum(1 for r in recent if r["zone"])
                mids = sum(1 for r in recent if r["zone"] == "middle")
                runs = sum(r["runs"] or 0 for r in recent)
                timings = ",".join(str(r["timing"]) for r in recent)
                peaks = ",".join(str(r["peak"]) for r in recent)
                print(f"BATCH {len(recent)} balls: {hits} hit ({mids} middled), {runs} runs | timing {timings} | peak bat m/s {peaks}", flush=True)
                recent.clear()
        elif t == "perf" and e.get("xr") and e.get("fps", 99) < 65:
            print(f"ANOMALY low fps {e.get('fps')} (worst frame {e.get('maxDtMs')} ms)", flush=True)
        elif t in ("start", "xr-start", "xr-end", "hot-swap"):
            print(f"EVENT {t}", flush=True)


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        first = self.path.lstrip("/").split("/")[0].split("?")[0]
        if first.startswith(".") or first in BLOCKED:
            self.send_error(404)
            return
        if self.path.startswith("/version"):
            v = sum(os.path.getmtime(os.path.join(HERE, f)) for f in WATCHED if os.path.exists(os.path.join(HERE, f)))
            g = os.path.getmtime(os.path.join(HERE, HOT)) if os.path.exists(os.path.join(HERE, HOT)) else 0
            body = json.dumps({"v": round(v, 3), "game": round(g, 3)}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        if self.path == "/tts":
            try:
                text = str(json.loads(self.rfile.read(n) or b"{}").get("text", ""))[:400].strip()
            except ValueError:
                text = ""
            audio = tts(text) if text else None
            if not audio:
                self.send_error(503)
                return
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
            return
        if self.path != "/log":
            self.send_error(404)
            return
        try:
            events = json.loads(self.rfile.read(n) or b"[]")
            if isinstance(events, dict):
                events = [events]
        except ValueError:
            self.send_error(400)
            return
        with lock:
            with open(log_path(), "a", encoding="utf-8") as f:
                for e in events:
                    f.write(json.dumps(e) + "\n")
            report(events)
        self.send_response(204)
        self.end_headers()

    def log_message(self, fmt, *args):
        pass  # keep stdout for the watched lines only


ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(os.path.join(HERE, "certs", "cert.pem"), os.path.join(HERE, "certs", "key.pem"))
server = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
if not PLAIN:
    server.socket = ctx.wrap_socket(server.socket, server_side=True)

try:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.connect(("10.255.255.255", 1))
    ip = s.getsockname()[0]
    s.close()
except OSError:
    ip = "localhost"
print(f"Commentary voice: {'Gemini TTS' if GEMINI_KEY else 'off (no GEMINI_API_KEY)'}", flush=True)
print(f"Serving on {'http' if PLAIN else 'https'}://{ip}:{PORT}  (Ctrl+C to stop)", flush=True)
server.serve_forever()
