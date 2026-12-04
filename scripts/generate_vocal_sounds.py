"""Pre-render Inflect Mini v3 vocal sounds (gasp, sigh, laugh, mm…) into extension/sounds/.

The extension plays these clips wherever a spoken reply contains a tag such as [gasp], with any voice
engine, so Inflect itself never has to run on the user's device.

Run with a Python 3.12 environment that has Inflect's core and events requirements installed:
    python scripts/generate_vocal_sounds.py --inflect-dir Inflect-Mini-v3 --voices hope
"""

import argparse
import importlib.util
import json
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
# Extension tag -> Inflect event tag. Inflect also accepts [clear_throat] as an alias.
EVENT_TAGS = {
    "laugh": "laugh", "sigh": "sigh", "gasp": "gasp", "cough": "cough", "yawn": "yawn",
    "inhale": "inhale", "exhale": "exhale", "clear_throat": "throat_clear",
}
# Inflect has no event for these; they are rendered as ordinary speech.
SPOKEN_TAGS = {"mm": "Mm-hmm.", "hmm": "Hmm.", "mmm": "Mmm."}
VOICES = ("cassidy", "hope", "sophia", "james", "jasper", "mark")


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def trim(audio, rate, threshold=0.02, pad_ms=30, fade_ms=8):
    import numpy as np

    loud = np.flatnonzero(np.abs(audio) > threshold * max(float(np.abs(audio).max()), 1e-6))
    if loud.size == 0:
        return audio
    pad = rate * pad_ms // 1000
    clip = audio[max(loud[0] - pad, 0): loud[-1] + pad].copy()
    fade = min(rate * fade_ms // 1000, len(clip) // 2)
    if fade:
        ramp = np.linspace(0.0, 1.0, fade, dtype=clip.dtype)
        clip[:fade] *= ramp
        clip[-fade:] *= ramp[::-1]
    return clip


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--inflect-dir", type=Path, default=REPO / "Inflect-Mini-v3")
    parser.add_argument("--voices", nargs="+", default=["hope"], choices=VOICES)
    parser.add_argument("--variants", type=int, default=3, help="different takes to keep per sound")
    parser.add_argument("--output", type=Path, default=REPO / "extension" / "sounds")
    args = parser.parse_args()

    import numpy as np
    import soundfile as sf

    package = args.inflect_dir.resolve(strict=True)
    sys.path.insert(0, str(package))
    load_module(package / "verify_release.py", "verify_release").verify(package)
    events = load_module(package / "extras" / "events" / "command.py", "inflect_events")
    adapter = events.load(package, events_root=package / "extras" / "events", profile="base")

    args.output.mkdir(parents=True, exist_ok=True)
    index_path = args.output / "sounds.json"
    index = json.loads(index_path.read_text()) if index_path.is_file() else {"voices": {}}
    index["source"] = "Inflect Mini v3 (Apache-2.0), rendered by scripts/generate_vocal_sounds.py"
    index["tags"] = sorted([*EVENT_TAGS, *SPOKEN_TAGS])

    for voice in args.voices:
        folder = args.output / voice
        folder.mkdir(exist_ok=True)
        for old in folder.glob("*.wav"):
            old.unlink()
        files = {}
        for tag in [*EVENT_TAGS, *SPOKEN_TAGS]:
            seen, clips = set(), []
            for seed in range(args.variants * 4):
                if len(clips) == args.variants:
                    break
                if tag in EVENT_TAGS:
                    result = adapter.synthesize(f"[{EVENT_TAGS[tag]}]", voice=voice, seed=seed, events=True)
                    take = result["metadata"]["events"]["profiles"][0]["id"]
                else:
                    result = adapter.synthesize(SPOKEN_TAGS[tag], voice=voice, seed=seed)
                    take = seed
                if take in seen:
                    continue  # the seed picked a take we already have
                seen.add(take)
                audio = trim(result["audio"].detach().cpu().numpy().astype(np.float32), result["sample_rate"])
                name = f"{tag}-{len(clips) + 1}.wav"
                sf.write(folder / name, audio, result["sample_rate"], subtype="PCM_16")
                clips.append(name)
            files[tag] = clips
            print(f"{voice} {tag}: {len(clips)} clip(s)", flush=True)
        index["voices"][voice] = files

    index_path.write_text(json.dumps(index, indent=2) + "\n")
    print(f"Wrote {index_path}")


if __name__ == "__main__":
    main()
