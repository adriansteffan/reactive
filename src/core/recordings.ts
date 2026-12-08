import type { ReactNode } from 'react';
import { textToSamples } from '../utils/tts';
import type { ParticipantState, SimulateResult } from './component';
import { freezeInDevelopment } from './development';
import type { RunState } from './experiment';
import type { ParamSpec } from './params';
import type { TrialData } from './rows';
import type { CompiledTimeline, TrialContent } from './timeline';

/** How the experiment records the microphone, which MicrophoneCheck opens. */
export interface RecordingConfig {
  /** Samples per second in the files. 16000 by default, which speech recognition uses. */
  sampleRate?: number;
  /** Sends a recording in files of at most this length while it runs, instead of in one file once it ends. */
  partMs?: number;
  /**
   * Covers the trial when the microphone fails, until the participant clicks to get it back:
   * `true` for a screen with default text, or the screen's `content` and `buttonText`.
   */
  keepMicrophone?: boolean | { content?: ReactNode; buttonText?: string };
  /** Shows a small red dot in the top-right corner while a recording runs. */
  showIndicator?: boolean;
}

/** What a simulated participant says, and when they start to say it, on the clock of the rows. */
export interface Speech {
  startMs: number;
  text: string;
}

/**
 * What a simulated participant says during a recording, which the simulation asks once the
 * recording has ended, and speaks into its files with the platform's TTS.
 */
export type SpeechSimulator = (recording: {
  participant: ParticipantState;
  /** The rows of the trials that ran during the recording. */
  trials: TrialData[];
  startMs: number;
  endMs: number;
}) => Speech[] | Promise<Speech[]>;

/** How a recordingBlock or a trial with `.record()` records. */
export interface RecordingOptions {
  /** What a simulated participant says during the recording. Without it, a simulated recording has rows but no audio. */
  simulate?: SpeechSimulator;
}

/** One file of a recording, as the recordings CSV lists it. */
export interface RecordingRow {
  /** The name of its recordingBlock, of its trial with `.record()`, or given to useRecording's `start`. */
  recording: string;
  /** The trial during which the recording started. */
  trialNumber: number;
  /** Which of the recording's files it is, from 1. The next one starts after `partMs`, once a failed microphone works again, or when a component starts the recording again. */
  part: number;
  file: string;
  /** When its first sample was recorded and when its last one ended, on the clock of the trials' rows. */
  startMs: number;
  endMs: number;
  /** In a simulation, the file's audio as base64, until Upload saves it as the file. */
  data64?: string;
}

/** A recording the timeline runs: a pass through a recordingBlock, or a trial with `.record()`. */
export interface TimelineRecording {
  name: string;
  /** The trial during which it started. */
  trialNumber: number;
  /** The recordingBlock's span in the bytecode. */
  span?: number;
  simulate?: SpeechSimulator;
}

export const sameRecording = (a: TimelineRecording, b: TimelineRecording) =>
  a.name === b.name && a.trialNumber === b.trialNumber;

/** The setting that turns recording off, for experiments that use the microphone. */
export const recordingParams: Record<string, ParamSpec> = {
  record: { default: true, description: 'Record from the microphone' },
};

/** Whether the timeline uses the microphone: a MicrophoneCheck, a recordingBlock, or a trial with `.record()`. */
export function usesMicrophone(compiled: CompiledTimeline): boolean {
  const { instructions, recordings } = compiled.bytecode;
  return (
    recordings.length > 0 ||
    instructions.some(
      (instruction) =>
        instruction.type === 'ExecuteContent' &&
        (instruction.content.record || instruction.content.type === 'MicrophoneCheck'),
    )
  );
}

// The server saves a file under its name, which therefore cannot hold a path
export const isFileName = (name: string) => !/[/\\]/.test(name);

/**
 * What keeps the timeline's recordings from working: a MicrophoneCheck that does not come first, a
 * name that is no file name, two of the same name that run at once, or a config that makes no sense.
 * With `record` off, nothing records, so no MicrophoneCheck is needed.
 */
export function checkRecordings(compiled: CompiledTimeline, config: RecordingConfig = {}, record = true): string[] {
  const { instructions, recordings } = compiled.bytecode;
  // Each recording with the instructions it runs over
  const recorded = [
    ...recordings.map((span) => ({ name: span.name, index: span.start, end: span.end })),
    ...instructions.flatMap((instruction, index) =>
      instruction.type === 'ExecuteContent' && instruction.content.record
        ? [{ name: instruction.content.name ?? instruction.content.type, index, end: index + 1 }]
        : [],
    ),
  ];
  const check = instructions.findIndex(
    (instruction) => instruction.type === 'ExecuteContent' && instruction.content.type === 'MicrophoneCheck',
  );
  const problems: string[] = [];
  if (record && recorded.some(({ index }) => check === -1 || index < check)) {
    problems.push('A recording needs a MicrophoneCheck before it in the timeline, which opens the microphone.');
  }
  for (const [i, { name, index, end }] of recorded.entries()) {
    if (!isFileName(name)) problems.push(`A recording cannot be named '${name}', since its file name would hold a path.`);
    if (recorded.slice(i + 1).some((other) => other.name === name && other.index < end && index < other.end)) {
      problems.push(`Two recordings named '${name}' run at once, one inside the other, so their files would have the same names.`);
    }
  }
  const { sampleRate, partMs } = config;
  if (sampleRate !== undefined && !(Number.isInteger(sampleRate) && sampleRate > 0)) {
    problems.push(`config.recording.sampleRate must be a whole number of samples per second, but it is ${sampleRate}.`);
  }
  if (partMs !== undefined && !(partMs > 0)) {
    problems.push(`config.recording.partMs must be a positive number of milliseconds, but it is ${partMs}.`);
  }
  return problems;
}

/**
 * The timeline's recordings that run during `trial`, at `pointer`: those of the recordingBlocks it
 * is in, which go on unless the way there `entered` the block again, and its own with `.record()`.
 */
export function runningRecordings(
  compiled: CompiledTimeline,
  trial: TrialContent,
  at: { pointer: number; entered: number[]; trialNumber: number },
  previous: TimelineRecording[],
): TimelineRecording[] {
  const { pointer, entered, trialNumber } = at;
  return [
    ...compiled.bytecode.recordings.flatMap((span, index): TimelineRecording[] => {
      if (pointer <= span.start || pointer >= span.end) return [];
      const running = previous.find((recording) => recording.span === index && recording.name === span.name);
      return running && !entered.includes(index)
        ? [running]
        : [{ name: span.name, trialNumber, span: index, simulate: span.simulate }];
    }),
    ...(trial.record ? [{ name: trial.name ?? trial.type, trialNumber, simulate: trial.record.simulate }] : []),
  ];
}

export function recordingFile(name: string, trialNumber: number, part: number): string {
  return `audio_${name}_${trialNumber}_part${part}.wav`;
}

/**
 * The rows of a simulated recording, which has no audio, split into parts as a real one would be.
 * A recording that ran before goes on from the part after `lastPart`.
 */
export function simulatedRecordingRows(
  recording: TimelineRecording,
  startMs: number,
  endMs: number,
  partMs = Number.POSITIVE_INFINITY,
  lastPart = 0,
): RecordingRow[] {
  const { name, trialNumber } = recording;
  const rows: RecordingRow[] = [];
  let from = startMs;
  do {
    const part = lastPart + rows.length + 1;
    const until = Math.min(from + partMs, endMs);
    rows.push({ recording: name, trialNumber, part, file: recordingFile(name, trialNumber, part), startMs: from, endMs: until });
    from = until;
  } while (from < endMs);
  return rows;
}

/**
 * The rows with the audio of their files: silence, with each utterance's samples from its time on,
 * mixed where they overlap, and cut where a file ends.
 */
export function withSimulatedAudio(
  rows: RecordingRow[],
  sampleRate: number,
  utterances: { startMs: number; samples: Int16Array }[],
): RecordingRow[] {
  return rows.map((row) => {
    const samples = new Int16Array(Math.round(((row.endMs - row.startMs) * sampleRate) / 1000));
    for (const utterance of utterances) {
      const offset = Math.round(((utterance.startMs - row.startMs) * sampleRate) / 1000);
      for (let i = Math.max(0, -offset); i < utterance.samples.length && offset + i < samples.length; i++) {
        samples[offset + i] = Math.max(-32768, Math.min(32767, samples[offset + i] + utterance.samples[i]));
      }
    }
    const wav = new Uint8Array(44 + samples.length * 2);
    wav.set(wavHeader(samples.length, sampleRate));
    wav.set(new Uint8Array(samples.buffer), 44);
    let binary = '';
    for (let i = 0; i < wav.length; i += 0x8000) binary += String.fromCharCode(...wav.subarray(i, i + 0x8000));
    return { ...row, data64: btoa(binary) };
  });
}

/**
 * The recordings of a simulated run, which has no microphone: the rows of their files, at the
 * times of the trials, and the audio of what the participant says in those with `simulate` or
 * `speech`, unless `record` is off. A run that records has a MicrophoneCheck first, so none runs
 * before the first trial.
 */
export function simulateRecordings(config: RecordingConfig = {}, record = true) {
  const { partMs, sampleRate = 16000 } = config;
  const rows: RecordingRow[] = [];
  // The timeline's recordings that run, and when each started
  let running: { recording: TimelineRecording; startMs: number }[] = [];

  // The rows of a recording that has ended, with the audio of its files once what it says is known
  async function rowsOf(recording: TimelineRecording, startMs: number, endMs: number, speech?: Speech[], lastPart = 0) {
    const files = simulatedRecordingRows(recording, startMs, endMs, partMs, lastPart);
    if (!speech) return files;
    // One after another, since the participants simulated at the same time already keep the TTS busy
    const utterances: { startMs: number; samples: Int16Array }[] = [];
    for (const { startMs, text } of speech) utterances.push({ startMs, samples: await textToSamples(text, sampleRate) });
    return withSimulatedAudio(files, sampleRate, utterances);
  }

  return {
    /**
     * Ends the recordings that end with the trial that `state` has just recorded: the pieces its
     * component started, and the timeline's that no longer run. Gives the state with their rows in
     * its data, so that the trials after, such as Upload's, see them.
     */
    async afterTrial(
      state: RunState,
      trial: { pieces: SimulateResult['recordings']; participant: ParticipantState; atMs: number },
    ): Promise<RunState> {
      if (!record) return state;
      const trialNumber = state.data.trials.length;
      for (const piece of trial.pieces ?? []) {
        const lastPart = rows.filter((row) => row.recording === piece.name && row.trialNumber === trialNumber).length;
        rows.push(...(await rowsOf({ name: piece.name, trialNumber }, piece.startMs, piece.endMs, piece.speech, lastPart)));
      }
      for (const { recording, startMs } of running) {
        if (state.recordings.some((next) => sameRecording(next, recording))) continue;
        const trials = state.data.trials.slice(recording.trialNumber - 1);
        const speech = await recording.simulate?.({ participant: trial.participant, trials, startMs, endMs: trial.atMs });
        rows.push(...(await rowsOf(recording, startMs, trial.atMs, speech)));
      }
      running = state.recordings.map(
        (recording) => running.find((kept) => sameRecording(kept.recording, recording)) ?? { recording, startMs: trial.atMs },
      );
      return rows.length > 0 ? { ...state, data: freezeInDevelopment({ ...state.data, recordings: [...rows] }) } : state;
    },
  };
}

/** The 44 bytes that make 16-bit mono samples a WAV file. */
export function wavHeader(sampleCount: number, sampleRate: number): Uint8Array<ArrayBuffer> {
  const view = new DataView(new ArrayBuffer(44));
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + sampleCount * 2, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, sampleCount * 2, true);
  return new Uint8Array(view.buffer);
}

// The weights of the input frames from `half` before to `half` after the frame an output sample
// follows by `fraction`: a sinc that cuts off at `cutoff` times the input's Nyquist frequency, in a
// Blackman window, summing to 1
function kernel(fraction: number, half: number, cutoff: number): Float32Array {
  const weights = new Float32Array(2 * half + 1);
  let total = 0;
  for (let j = 0; j < weights.length; j++) {
    const distance = j - half - fraction;
    const u = distance / half;
    const window = Math.abs(u) >= 1 ? 0 : 0.42 + 0.5 * Math.cos(Math.PI * u) + 0.08 * Math.cos(2 * Math.PI * u);
    const x = Math.PI * distance * cutoff;
    weights[j] = window * (x === 0 ? 1 : Math.sin(x) / x);
    total += weights[j];
  }
  return weights.map((weight) => weight / total);
}

/**
 * Resamples a stream from `from` to `to` samples per second, a batch at a time. Output sample `n`
 * lies at input frame `n * from / to`, so the batches add up to the stream resampled at once, and
 * equal rates pass the samples through. Going down, the filter cuts off a little below the new
 * Nyquist frequency, so that little above it folds back.
 */
export function createResampler(from: number, to: number): (frames: Float32Array) => Float32Array {
  const cutoff = to < from ? (0.95 * to) / from : 1;
  const half = Math.ceil(16 / cutoff);
  // The weights repeat with the fraction of a frame an output sample falls after its input frame
  const kernels = new Map<number, Float32Array>();
  // The input from frame `first` on; the stream starts after `half` frames of silence
  let input = new Float32Array(half);
  let first = -half;
  let next = 0;
  // The input frame output sample `n` lies at or after, in whole numbers, which stay exact
  const frameOf = (n: number) => (n * from - ((n * from) % to)) / to;
  return (frames) => {
    const joined = new Float32Array(input.length + frames.length);
    joined.set(input);
    joined.set(frames, input.length);
    input = joined;
    const out: number[] = [];
    for (; frameOf(next) + half < first + input.length; next++) {
      const remainder = (next * from) % to;
      let weights = kernels.get(remainder);
      if (!weights) {
        weights = kernel(remainder / to, half, cutoff);
        kernels.set(remainder, weights);
      }
      const start = frameOf(next) - half - first;
      let sum = 0;
      for (let j = 0; j < weights.length; j++) sum += weights[j] * input[start + j];
      out.push(sum);
    }
    const needed = frameOf(next) - half;
    input = input.slice(needed - first);
    first = needed;
    return Float32Array.from(out);
  };
}

// The clock takes the fastest batch of each half second of the last five seconds, of which it
// needs three to hold
const BUCKET_MS = 500;
const BUCKETS = 10;
const SETTLE_BUCKETS = 3;
// How far back a recording can start
const HISTORY_MS = 1000;

/** A file of a recording: its row, and its samples in chunks. */
export interface RecordedFile {
  row: RecordingRow;
  chunks: Int16Array<ArrayBuffer>[];
  sampleCount: number;
}

/** Who started a recording: the timeline, or the component of its trial with useRecording. */
export type RecordingOwner = 'timeline' | 'component';

interface Recording {
  name: string;
  trialNumber: number;
  owner: RecordingOwner;
  part: number;
  /** Whether it waits for the clock to hold, as after the microphone failed, to start its next file then. */
  waiting: boolean;
  /** The sample the current file starts at, and when it was recorded. */
  from: number;
  startMs: number;
  /** The sample it stops at, once stopped. */
  until?: number;
  chunks: Int16Array<ArrayBuffer>[];
  length: number;
}

// Splits chunks of samples after their first `count` samples
function splitChunks(chunks: Int16Array<ArrayBuffer>[], count: number): [Int16Array<ArrayBuffer>[], Int16Array<ArrayBuffer>[]] {
  const head: Int16Array<ArrayBuffer>[] = [];
  const tail: Int16Array<ArrayBuffer>[] = [];
  let left = count;
  for (const chunk of chunks) {
    if (left >= chunk.length) head.push(chunk);
    else if (left <= 0) tail.push(chunk);
    else {
      head.push(chunk.subarray(0, left));
      tail.push(chunk.subarray(left));
    }
    left -= chunk.length;
  }
  return [head, tail];
}

/**
 * Cuts recordings out of the microphone's samples, which arrive in batches at `inputRate`, each
 * with the page's time it arrived. Counting the samples gives the audio's own clock, from its
 * first sample. A batch arrives late when the page is busy, and the audio thread sometimes runs
 * ahead after a hiccup, so that clock maps to the page's by the median of the smallest delay of
 * each half second, which moves with the clocks drifting apart. Recordings start and stop at times
 * on the page's clock, and come out at `sampleRate`, in files of at most `partMs`.
 */
export function createRecorder({
  inputRate,
  sampleRate,
  partMs,
  onFile,
}: {
  inputRate: number;
  sampleRate: number;
  partMs?: number;
  onFile: (file: RecordedFile) => void;
}) {
  const resample = createResampler(inputRate, sampleRate);
  const partSamples = partMs === undefined ? Number.POSITIVE_INFINITY : Math.round((partMs * sampleRate) / 1000);
  // The page's time of the first sample, from the smallest delay in each half second
  let offsetMs = Number.POSITIVE_INFINITY;
  let received = 0;
  let buckets: { start: number; delay: number }[] = [];
  let paused = false;
  // The last second of samples, by batch, and the number of the next sample
  let history: { start: number; samples: Int16Array<ArrayBuffer> }[] = [];
  let produced = 0;
  const recordings = new Map<string, Recording>();
  // The number of the last file of each recording, which goes on when it starts again
  const lastParts = new Map<string, number>();
  const rows: RecordingRow[] = [];

  const keyOf = (name: string, trialNumber: number) => `${trialNumber}:${name}`;
  const msAt = (sample: number) => (sample * 1000) / sampleRate + offsetMs;
  const sampleAt = (ms: number) => Math.round(((ms - offsetMs) * sampleRate) / 1000);
  const settled = () => buckets.length >= SETTLE_BUCKETS;
  // The samples a recording has for its current file, up to where it stops
  const collected = (recording: Recording) =>
    Math.min(recording.length, (recording.until ?? Number.POSITIVE_INFINITY) - recording.from);

  // Sends the current file's first `count` samples, and starts the next file after them
  function send(recording: Recording, count: number) {
    if (count <= 0) return;
    const endMs = msAt(recording.from + count);
    const { name, trialNumber, part } = recording;
    lastParts.set(keyOf(name, trialNumber), part);
    const file = recordingFile(name, trialNumber, part);
    const row = { recording: name, trialNumber, part, file, startMs: Math.round(recording.startMs), endMs: Math.round(endMs) };
    rows.push(row);
    const [chunks, rest] = splitChunks(recording.chunks, count);
    onFile({ row, chunks, sampleCount: count });
    recording.part++;
    recording.from += count;
    recording.startMs = endMs;
    recording.chunks = rest;
    recording.length -= count;
  }

  function append(recording: Recording, samples: Int16Array<ArrayBuffer>, start: number) {
    const stopsAt = recording.until ?? Number.POSITIVE_INFINITY;
    const begin = Math.max(start, recording.from + recording.length);
    const end = Math.min(start + samples.length, stopsAt);
    if (end > begin) {
      recording.chunks.push(samples.slice(begin - start, end - start));
      recording.length += end - begin;
    }
    // A full part goes out at once, unless the recording stops where it ends
    while (recording.length >= partSamples && recording.from + partSamples < stopsAt) send(recording, partSamples);
    if (recording.from + recording.length >= stopsAt) {
      send(recording, stopsAt - recording.from);
      recordings.delete(keyOf(recording.name, recording.trialNumber));
    }
  }

  function begin(recording: Recording, from: number) {
    recording.waiting = false;
    recording.from = from;
    recording.startMs = msAt(from);
    for (const batch of history) append(recording, batch.samples, batch.start);
  }

  function stop(name: string, trialNumber: number, atMs: number) {
    const key = keyOf(name, trialNumber);
    const recording = recordings.get(key);
    if (!recording || recording.until !== undefined) return;
    if (recording.waiting) {
      recordings.delete(key);
      return;
    }
    recording.until = Math.max(recording.from, sampleAt(atMs));
    append(recording, new Int16Array(0), produced);
  }

  return {
    rows,

    receive(frames: Float32Array, arrivalMs: number) {
      received += frames.length;
      const delay = arrivalMs - (received * 1000) / inputRate;
      const bucket = Math.floor(arrivalMs / BUCKET_MS);
      const last = buckets.at(-1);
      if (last?.start === bucket) last.delay = Math.min(last.delay, delay);
      else buckets = [...buckets.slice(1 - BUCKETS), { start: bucket, delay }];
      const delays = buckets.map(({ delay }) => delay).sort((a, b) => a - b);
      offsetMs = delays[Math.floor((delays.length - 1) / 2)];
      const samples = Int16Array.from(resample(frames), (s) => Math.round(Math.max(-1, Math.min(1, s)) * 32767));
      const start = produced;
      produced += samples.length;
      history.push({ start, samples });
      history = history.filter((batch) => batch.start + batch.samples.length > produced - (HISTORY_MS * sampleRate) / 1000);
      for (const recording of recordings.values()) {
        if (!recording.waiting) append(recording, samples, start);
        else if (!paused && settled()) begin(recording, start);
      }
    },

    /** Whether the clock has had the audio it needs to hold. */
    settled,

    /** Starts a recording, unless it runs already. One that ran before goes on with its next file. */
    start(name: string, trialNumber: number, atMs: number, owner: RecordingOwner = 'timeline') {
      if (!isFileName(name)) throw new Error(`A recording cannot be named '${name}', since its file name would hold a path.`);
      const key = keyOf(name, trialNumber);
      const running = recordings.get(key);
      if (running?.owner === owner) return;
      if (running) {
        throw new Error(
          `A recording of trial ${trialNumber}'s component and one of the timeline are both named '${name}', so their files would have the same names. Give the component's recording another name.`,
        );
      }
      const part = (lastParts.get(key) ?? 0) + 1;
      const recording: Recording = { name, trialNumber, owner, part, waiting: true, from: 0, startMs: 0, chunks: [], length: 0 };
      recordings.set(key, recording);
      if (!paused && settled()) begin(recording, Math.max(sampleAt(atMs), history[0]?.start ?? produced));
    },

    stop,

    stopAll(atMs: number) {
      for (const recording of [...recordings.values()]) stop(recording.name, recording.trialNumber, atMs);
    },

    /** Ends the running files with the samples that have arrived, while the microphone does not work. */
    pause() {
      paused = true;
      for (const [key, recording] of recordings) {
        if (recording.waiting) continue;
        send(recording, collected(recording));
        if (recording.until !== undefined) recordings.delete(key);
        else recording.waiting = true;
      }
    },

    /** Starts new files once the microphone works again, after the clock, which may have jumped, holds again. */
    resume() {
      paused = false;
      buckets = [];
    },

    /** Ends every file with the samples that have arrived. */
    flush() {
      for (const recording of recordings.values()) if (!recording.waiting) send(recording, collected(recording));
      recordings.clear();
    },

    /** Whether a recording is collecting samples. */
    recording: () => [...recordings.values()].some((recording) => !recording.waiting),

    /** Whether every recording has sent its last file. */
    idle: () => recordings.size === 0,
  };
}

export type Recorder = ReturnType<typeof createRecorder>;
