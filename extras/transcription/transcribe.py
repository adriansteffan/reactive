#!/usr/bin/env python3
import csv
import os
import sys
import argparse
import json
import tempfile
import wave

# The English speech model that WhisperX aligns words with, in ONNX, which onnxruntime runs
ALIGNER = "Xenova/wav2vec2-base-960h"
# How far around Whisper's times for a segment its words are looked for, in seconds
ALIGNMENT_MARGIN = 1.0


def find_participant_dirs(data_dir):
    """Return the directories under data_dir, at any depth, that contain audio files."""
    return sorted(
        root for root, _, files in os.walk(data_dir) if any(f.endswith((".webm", ".wav")) for f in files)
    )


def find_audio_files(participant_dir):
    return sorted(
        os.path.join(participant_dir, f)
        for f in os.listdir(participant_dir)
        if f.endswith(".webm")
    )


def read_recordings(participant_dir):
    """The microphone's recordings that recordings.<session>.csv lists: their names, trial numbers and files."""
    listings = sorted(f for f in os.listdir(participant_dir) if f.startswith("recordings.") and f.endswith(".csv"))
    recordings = {}
    if listings:
        with open(os.path.join(participant_dir, listings[-1]), newline="") as f:
            for row in csv.DictReader(f):
                recordings.setdefault((row["recording"], int(row["trialNumber"])), []).append(row)
    return [(name, trial, sorted(parts, key=lambda part: int(part["part"]))) for (name, trial), parts in recordings.items()]


def join_parts(participant_dir, parts, path):
    """Writes a recording's files to one WAV file at `path`, each at its time, with silence where the
    microphone failed or a file is missing. Returns the time of its start on the trials' clock."""
    start_ms = float(parts[0]["startMs"])
    files = []
    for part in parts:
        file = os.path.join(participant_dir, part["file"])
        if not os.path.exists(file):
            print(f"  missing, left silent: {part['file']}")
            continue
        with wave.open(file) as audio:
            rate = audio.getframerate()
            files.append((float(part["startMs"]), audio.readframes(audio.getnframes())))
    joined = bytearray(round((float(parts[-1]["endMs"]) - start_ms) * rate / 1000) * 2)
    for ms, frames in files:
        offset = round((ms - start_ms) * rate / 1000) * 2
        joined[offset:offset + len(frames)] = frames
    with wave.open(path, "wb") as audio:
        audio.setnchannels(1)
        audio.setsampwidth(2)
        audio.setframerate(rate)
        audio.writeframes(bytes(joined))
    return start_ms


def transcribe(path, model):
    """The text of a file, and its segments: their start and end, and their words with theirs, in seconds."""
    print(f"  transcribing: {os.path.basename(path)}")
    # Whisper can make up text in long silences, which think-aloud has many of, so they are cut out first,
    # and the times count them again
    segments, _ = model.transcribe(path, language="en", word_timestamps=True, vad_filter=True)
    segments = list(segments)
    text = " ".join(segment.text.strip() for segment in segments)
    return text, [(s.start, s.end, [(w.word.strip(), w.start, w.end) for w in s.words]) for s in segments]


def load_aligner():
    """The aligner's model, and the ids of the letters it knows."""
    import onnxruntime
    from huggingface_hub import hf_hub_download

    session = onnxruntime.InferenceSession(hf_hub_download(ALIGNER, "onnx/model.onnx"))
    with open(hf_hub_download(ALIGNER, "vocab.json")) as f:
        return session, json.load(f)


def best_path(log_probs, tokens):
    """The state each frame is in on the likeliest path through the frames' log probabilities that
    says `tokens` in order, as CTC reads it: token k is state 2k + 1, with blanks (id 0) in the states
    between. The path can start and end at any frame, since the frames around it hold silence or the
    speech of other segments, which are -1. None when the frames are too few for the tokens."""
    import numpy as np

    states = np.zeros(2 * len(tokens) + 1, int)
    states[1::2] = tokens
    emissions = log_probs[:, states]
    # A token can follow the one before it without a blank between, unless they are the same
    skips = np.zeros(len(states), bool)
    skips[2:] = (states[2:] != 0) & (states[2:] != states[:-2])
    starts = np.where(np.arange(len(states)) < 2, 0.0, -np.inf)
    score = np.full(len(states), -np.inf)
    # How each state's best way into it came: 0 by staying, 1 or 2 by moving on, 3 by starting here
    moves = np.zeros((len(log_probs), len(states)), np.int8)
    end, best = None, -np.inf
    for t in range(len(log_probs)):
        options = np.stack([
            score,
            np.concatenate(([-np.inf], score[:-1])),
            np.where(skips, np.concatenate(([-np.inf, -np.inf], score[:-2])), -np.inf),
            starts,
        ])
        moves[t] = options.argmax(0)
        score = options.max(0) + emissions[t]
        # It ends on the last token, or on the blank after it
        for state in (len(states) - 2, len(states) - 1):
            if score[state] > best:
                end, best = (t, state), score[state]
    if end is None:
        return None
    path = np.full(len(log_probs), -1)
    t, state = end
    while True:
        path[t] = state
        move = int(moves[t, state])
        if move == 3:
            return path
        state -= move
        t -= 1


def align(path, segments, aligner):
    """The words of the segments, at the times where their letters fit the audio best. Each segment
    is aligned on its own, within ALIGNMENT_MARGIN of Whisper's times for it. A word without letters
    the aligner knows, such as a number, keeps Whisper's times, as does a segment too short for its words."""
    import numpy as np
    from faster_whisper import decode_audio

    session, letters = aligner
    rate = 16000
    audio = decode_audio(path, sampling_rate=rate)
    words = []
    for start, end, segment_words in segments:
        # The letters of the words, with a word boundary between them, and where each word's letters are
        tokens, spans = [], []
        for word, _, _ in segment_words:
            ids = [letters[c] for c in word.upper() if c in letters and c != "|"]
            if ids and tokens:
                tokens.append(letters["|"])
            spans.append((len(tokens), len(tokens) + len(ids) - 1) if ids else None)
            tokens += ids
        offset = max(0.0, start - ALIGNMENT_MARGIN)
        chunk = audio[int(offset * rate):int((end + ALIGNMENT_MARGIN) * rate)]
        best = None
        if tokens and len(chunk) >= rate // 10:
            values = ((chunk - chunk.mean()) / np.sqrt(chunk.var() + 1e-7)).astype(np.float32)
            logits = session.run(None, {"input_values": values[None, :]})[0][0]
            top = logits.max(axis=1, keepdims=True)
            log_probs = logits - top - np.log(np.exp(logits - top).sum(axis=1, keepdims=True))
            best = best_path(log_probs, tokens)
            frame = len(chunk) / rate / len(log_probs)
        for (word, word_start, word_end), span in zip(segment_words, spans):
            if best is None or span is None:
                words.append((word, word_start, word_end))
                continue
            first = np.flatnonzero(best == 2 * span[0] + 1)[0]
            last = np.flatnonzero(best == 2 * span[1] + 1)[-1]
            words.append((word, offset + first * frame, offset + (last + 1) * frame))
    return words


def write_csv(participant_dir, kind, header, rows):
    session_id = os.path.basename(participant_dir)
    csv_path = os.path.join(participant_dir, f"{kind}.{session_id}.csv")
    with open(csv_path, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(header)
        writer.writerows(rows)
    print(f"  wrote: {csv_path}")


def main():
    parser = argparse.ArgumentParser(
        description="Transcribe audio recordings from experiment data."
    )
    parser.add_argument(
        "--data-dir",
        default=os.environ.get("DATA_DIR", "/data"),
        help="Path to data directory (default: /data or $DATA_DIR)",
    )
    parser.add_argument(
        "--model",
        default="large-v3-turbo",
        help="The Whisper model (default: large-v3-turbo)",
    )
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Re-transcribe even if transcriptions.csv already exists",
    )
    args = parser.parse_args()

    if not os.path.isdir(args.data_dir):
        print(f"Error: data directory not found: {args.data_dir}", file=sys.stderr)
        sys.exit(1)

    participant_dirs = find_participant_dirs(args.data_dir)
    if not participant_dirs:
        print("No participant directories with audio files found.")
        sys.exit(0)

    import ctranslate2
    from faster_whisper import WhisperModel

    # On an NVIDIA GPU, which the GPU container has, and on the CPU otherwise
    device, compute_type = ("cuda", "float16") if ctranslate2.get_cuda_device_count() > 0 else ("cpu", "int8")
    print(f"Loading faster-whisper model: {args.model} ({compute_type}, {device})")
    model = WhisperModel(args.model, device=device, compute_type=compute_type)
    print(f"Loading the aligner: {ALIGNER}")
    aligner = load_aligner()
    print(f"Processing {len(participant_dirs)} participant(s)\n")

    for pdir in participant_dirs:
        participant_id = os.path.basename(pdir)

        has_transcription = any(
            f.startswith("transcriptions.") and f.endswith(".csv")
            for f in os.listdir(pdir)
        )
        if has_transcription and not args.overwrite:
            print(f"[{participant_id}] skip (transcription exists)")
            continue

        audio_files = find_audio_files(pdir)
        recordings = read_recordings(pdir)
        if not audio_files and not recordings:
            print(f"[{participant_id}] no audio files")
            continue

        print(f"[{participant_id}] {len(audio_files)} file(s), {len(recordings)} recording(s)")
        with tempfile.TemporaryDirectory() as joined_dir:
            # Each recording is transcribed in one piece, so no word is cut where one file ends
            joined = []
            for name, trial, parts in recordings:
                path = os.path.join(joined_dir, f"audio_{name}_{trial}.wav")
                joined.append((name, trial, join_parts(pdir, parts, path), path))
            results = [transcribe(path, model) for path in audio_files + [path for *_, path in joined]]
            # The recordings' words, at the times where they are spoken, on the trials' clock
            words = [
                (name, trial, word, round(start_ms + start * 1000), round(start_ms + end * 1000))
                for (name, trial, start_ms, path), (_, segments) in zip(joined, results[len(audio_files):])
                for word, start, end in align(path, segments, aligner)
            ]

        names = [os.path.basename(path) for path in audio_files] + [f"audio_{name}_{trial}" for name, trial, *_ in joined]
        write_csv(pdir, "transcriptions", ["filename", "text"], [(name, text) for name, (text, _) in zip(names, results)])
        if words:
            write_csv(pdir, "words", ["recording", "trialNumber", "word", "startMs", "endMs"], words)

    print("\nDone.")


if __name__ == "__main__":
    main()
