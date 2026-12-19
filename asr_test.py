import os
import sys
import time
import wave

import numpy as np
from faster_whisper import WhisperModel


def read_wav_16k(path):
    with wave.open(path, "rb") as w:
        assert w.getsampwidth() == 2, "only PCM16 wav"
        ch, sr, n = w.getnchannels(), w.getframerate(), w.getnframes()
        pcm = np.frombuffer(w.readframes(n), dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        pcm = pcm.reshape(-1, ch).mean(axis=1)
    if sr != 16000:
        raise ValueError("need 16k wav, got %d" % sr)
    return pcm


def main():
    wav = sys.argv[1] if len(sys.argv) > 1 else "data/_test_zh.wav"
    t0 = time.time()
    model = WhisperModel("data/asr_models/small", device="cpu", compute_type="int8", cpu_threads=8)
    print("loaded %.2fs" % (time.time() - t0), flush=True)
    audio = read_wav_16k(wav)
    t0 = time.time()
    segs, info = model.transcribe(audio, language="zh", beam_size=2)
    text = "".join(s.text for s in segs).strip()
    print("audio %.1fs took %.2fs" % (len(audio) / 16000, time.time() - t0), flush=True)
    print("TEXT:", text, flush=True)


if __name__ == "__main__":
    main()
    sys.stdout.flush()
    os._exit(0)
