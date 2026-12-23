"""Local Kokoro ONNX speech worker using the broadcast app's line protocol."""

from __future__ import annotations

import base64
import json
import sys
import wave
from array import array
from pathlib import Path


def send(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), flush=True)


def decode(value: str) -> str:
    return base64.b64decode(value or "").decode("utf-8")


def main() -> int:
    if len(sys.argv) != 3:
        send({"event": "fatal", "error": "Kokoro worker needs model and voice file paths."})
        return 2

    model_path, voices_path = map(Path, sys.argv[1:3])
    if not model_path.is_file() or not voices_path.is_file():
        send({
            "event": "fatal",
            "error": "Kokoro is not set up. Run workers\\setup-kokoro.ps1 first.",
        })
        return 2

    try:
        from kokoro_onnx import Kokoro
        import winsound

        kokoro = Kokoro(str(model_path), str(voices_path))
    except Exception as exc:
        send({"event": "fatal", "error": f"Could not load local Kokoro: {exc}"})
        return 1

    voices = [
        {"name": name, "culture": "en-US", "gender": ""}
        for name in (
            "af_sarah", "af_bella", "af_nova", "af_sky", "af_aoede",
            "am_michael", "am_adam", "am_fenrir", "bf_emma", "bm_george",
        )
    ]
    send({"event": "ready", "voices": voices, "default": "af_sarah"})

    for line in sys.stdin:
        line = line.rstrip("\r\n")
        if line == "quit":
            break
        if not line:
            continue

        request_id = ""
        try:
            fields = line.split("\t")
            if len(fields) < 5:
                raise ValueError("Malformed speech request")
            request_id = fields[0]
            voice = decode(fields[1]) or "af_sarah"
            text = decode(fields[2])
            rate = max(-10, min(10, int(fields[3])))
            volume = max(0, min(100, int(fields[4])))
            speed = max(0.5, min(1.5, 1.0 + rate * 0.05))
            samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang="en-us")

            pcm = array("h")
            for sample in samples:
                pcm.append(max(-32768, min(32767, round(float(sample) * volume / 100 * 32767))))
            temp_path = model_path.parent / "speech-current.wav"
            with wave.open(str(temp_path), "wb") as wav:
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(sample_rate)
                wav.writeframes(pcm.tobytes())
            winsound.PlaySound(str(temp_path), winsound.SND_FILENAME)
            send({"id": request_id, "ok": True})
        except Exception as exc:
            send({"id": request_id, "ok": False, "error": str(exc)})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
