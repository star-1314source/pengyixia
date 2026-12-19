"""工牌语音 → 文字 → 念头池 的电脑端听写服务（不经过 Vokie）。

启动： .venv\\Scripts\\python.exe asr_service.py   （默认 0.0.0.0:8793）
接口：
  GET  /health               -> {"ok": true, ...}
  POST /api/voice[?dry=1]     请求体 = PCM16 单声道 16k 的 WAV 字节
                              -> 转写成中文；非 dry 时自动 POST 到 8792 /api/idea
"""
import argparse
import io
import json
import threading
import time
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np
from faster_whisper import WhisperModel

ROOT = r"C:\Users\ASUS\Desktop\碰一下"
MODEL_DIR = ROOT + r"\data\asr_models\small"
POOL_API = "http://127.0.0.1:8792/api/idea"
MAX_SECONDS = 20
_lock = threading.Lock()
_model = None
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
_SESS = {}            # sid -> {"pcm": bytearray, "at": time}
_SESS_LOCK = threading.Lock()
_SESS_SEQ = [0]
MAX_SESS_BYTES = 16000 * 2 * MAX_SECONDS


def pcm_to_wav(pcm: bytes, sr: int = 16000) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(pcm)
    return buf.getvalue()


def _prune_sessions():
    now = time.time()
    with _SESS_LOCK:
        for sid in [k for k, v in _SESS.items() if now - v["at"] > 90]:
            _SESS.pop(sid, None)


def _send_idea(text: str) -> dict:
    req = urllib.request.Request(
        POOL_API, data=json.dumps({"text": text}, ensure_ascii=False).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST")
    with _opener.open(req, timeout=8) as r:
        return json.loads(r.read().decode("utf-8"))


def wav_to_float(data: bytes) -> np.ndarray:
    with wave.open(io.BytesIO(data), "rb") as w:
        if w.getsampwidth() != 2:
            raise ValueError("只收 16bit PCM")
        ch, sr, n = w.getnchannels(), w.getframerate(), w.getnframes()
        if sr != 16000:
            raise ValueError("采样率要 16000，收到 %d" % sr)
        pcm = np.frombuffer(w.readframes(n), dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        pcm = pcm.reshape(-1, ch).mean(axis=1)
    return pcm[: 16000 * MAX_SECONDS]


def transcribe(wav_bytes: bytes) -> dict:
    audio = wav_to_float(wav_bytes)
    dur = len(audio) / 16000.0
    # 音量太小/几乎静音就早退
    peak = float(np.max(np.abs(audio))) if len(audio) else 0.0
    rms = float(np.sqrt(np.mean(audio * audio))) if len(audio) else 0.0
    if dur < 0.35 or rms < 0.004:
        return {"text": "", "duration": dur, "rms": rms, "reason": "too_short_or_quiet"}
    with _lock:
        segs, info = _model.transcribe(
            audio, language="zh", beam_size=2, condition_on_previous_text=False,
            no_speech_threshold=0.6,
        )
        text = "".join(s.text for s in segs).strip()
    return {"text": text, "duration": dur, "rms": rms}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if urlparse(self.path).path == "/health":
            return self._json(200, {"ok": True, "model": "whisper-small", "port": 8793})
        return self._json(404, {"error": "not found"})

    def do_POST(self):
        u = urlparse(self.path)
        qs = parse_qs(u.query)
        # ---- 分片录音（工牌长按 OK 时边录边传） ----
        if u.path == "/api/voice/begin":
            _prune_sessions()
            with _SESS_LOCK:
                _SESS_SEQ[0] += 1
                sid = "v%06d" % (_SESS_SEQ[0] % 1000000)
                _SESS[sid] = {"pcm": bytearray(), "at": time.time()}
            return self._json(200, {"ok": True, "sid": sid, "sr": 16000})
        if u.path in ("/api/voice/chunk", "/api/voice/end"):
            sid = (qs.get("sid") or [""])[0]
            with _SESS_LOCK:
                sess = _SESS.get(sid)
            if sess is None:
                return self._json(404, {"error": "no such sid"})
            n = int(self.headers.get("Content-Length", "0") or 0)
            if n < 0 or n > 65536:
                return self._json(400, {"error": "bad chunk size"})
            if n:
                data = self.rfile.read(n)
                with _SESS_LOCK:
                    if len(sess["pcm"]) < MAX_SESS_BYTES:
                        sess["pcm"].extend(data[: MAX_SESS_BYTES - len(sess["pcm"])])
                    sess["at"] = time.time()
            if u.path == "/api/voice/chunk":
                return self._json(200, {"ok": True, "len": len(sess["pcm"])})
            with _SESS_LOCK:
                _SESS.pop(sid, None)
                pcm = bytes(sess["pcm"])
            if len(pcm) < 16000:  # 少于 0.5 秒当没听清
                return self._json(200, {"ok": False, "text": "", "reason": "too_short"})
            try:
                t0 = time.time()
                res = transcribe(pcm_to_wav(pcm))
                text = res.get("text", "")
                out = {"ok": bool(text), "text": text, "took": round(time.time() - t0, 2),
                       "duration": round(len(pcm) / 32000.0, 2)}
                if not text:
                    out["reason"] = res.get("reason", "empty")
                    return self._json(200, out)
                if "dry" not in qs:
                    out["idea"] = _send_idea(text)
                return self._json(200, out)
            except Exception as e:  # noqa: BLE001
                return self._json(500, {"error": "voice failed: " + str(e)[:160]})
        if u.path != "/api/voice":
            return self._json(404, {"error": "not found"})
        try:
            n = int(self.headers.get("Content-Length", "0") or 0)
        except ValueError:
            n = 0
        if n <= 44 or n > 4 * 1024 * 1024:
            return self._json(400, {"error": "音频长度不对 (Content-Length=%d)" % n})
        raw = self.rfile.read(n)
        try:
            t0 = time.time()
            res = transcribe(raw)
            text = res.get("text", "")
            out = {"ok": bool(text), "text": text, "took": round(time.time() - t0, 2),
                   "duration": round(res.get("duration", 0), 2)}
            if not text:
                out["reason"] = res.get("reason", "empty")
                return self._json(200, out)
            qs = parse_qs(u.query)
            if "dry" in qs:
                return self._json(200, out)
            # 丢进念头池
            req = urllib.request.Request(
                POOL_API, data=json.dumps({"text": text}, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"}, method="POST")
            with _opener.open(req, timeout=8) as r:
                idea = json.loads(r.read().decode("utf-8"))
            out["idea"] = idea
            return self._json(200, out)
        except ValueError as e:
            return self._json(400, {"error": str(e)[:160]})
        except Exception as e:  # noqa: BLE001
            return self._json(500, {"error": "voice failed: " + str(e)[:200]})


def main():
    global _model
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8793)
    a = ap.parse_args()
    t0 = time.time()
    _model = WhisperModel(MODEL_DIR, device="cpu", compute_type="int8", cpu_threads=8)
    print("whisper loaded in %.1fs, listening on http://%s:%d" % (time.time() - t0, a.host, a.port), flush=True)
    srv = ThreadingHTTPServer((a.host, a.port), Handler)
    srv.daemon_threads = True
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
