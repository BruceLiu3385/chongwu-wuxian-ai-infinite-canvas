"""Read a local CTranslate2 Whisper model and transcribe one local file."""

import argparse
import json
from pathlib import Path

import av
import numpy as np
from faster_whisper import WhisperModel


def read_audio(source: Path) -> np.ndarray:
    resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
    with source.open("rb") as data, av.open(data, options={"protocol_whitelist": "pipe"}) as media:
        chunks = []
        for frame in media.decode(audio=0):
            chunks.extend(item.to_ndarray().reshape(-1) for item in resampler.resample(frame))
        chunks.extend(item.to_ndarray().reshape(-1) for item in resampler.resample(None))
    if not chunks:
        raise ValueError("No audio")
    return np.concatenate(chunks).astype(np.float32) / 32768.0


def transcribe(model_dir: Path, source: Path) -> dict:
    audio = read_audio(source)
    model = WhisperModel(str(model_dir), device="cpu", compute_type="int8", local_files_only=True)
    segments, info = model.transcribe(audio, vad_filter=True)
    timed = []
    for item in segments:
        text = item.text.strip()
        if text:
            timed.append({"start": item.start, "end": item.end, "text": text})
    return {
        "text": " ".join(segment["text"] for segment in timed),
        "language": info.language,
        "duration": info.duration,
        "segments": timed,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--model", type=Path)
    parser.add_argument("--source", type=Path)
    args = parser.parse_args()
    if args.check:
        print(json.dumps({"ready": True}))
        return
    if not args.model or not args.source:
        parser.error("--model and --source are required for transcription")
    print(json.dumps(transcribe(args.model, args.source), ensure_ascii=False, allow_nan=False))


if __name__ == "__main__":
    main()
