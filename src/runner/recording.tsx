import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { post } from '../core/backend';
import { holdRecording, releaseRecording } from '../core/files';
import { getNative } from '../core/platform';
import {
  createRecorder,
  type RecordedFile,
  type RecordingConfig,
  type RecordingOwner,
  type RecordingRow,
  sameRecording,
  type TimelineRecording,
  wavHeader,
} from '../core/recordings';
import { now } from '../utils/time';
import { guardButtonClass } from './fullscreenguard';

// Runs on the audio thread: sends the microphone's samples to the page in batches
const CAPTURE = `
registerProcessor('reactive-capture', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.batch = new Float32Array(1024);
    this.filled = 0;
  }
  process(inputs) {
    const samples = inputs[0][0];
    if (samples) this.batch.set(samples, this.filled);
    this.filled += 128;
    if (this.filled === this.batch.length) {
      this.port.postMessage(this.batch, [this.batch.buffer]);
      this.batch = new Float32Array(1024);
      this.filled = 0;
    }
    return true;
  }
});
`;

const NEEDS_MICROPHONE = 'A recording needs a MicrophoneCheck before it in the timeline, which opens the microphone.';

interface MicrophoneStatus {
  recording: boolean;
  failed: boolean;
}

/** The microphone the experiment's recordings use, which MicrophoneCheck opens and Upload closes. */
export interface Microphone {
  /** The microphone's stream, which recorders share instead of opening their own, and must not stop. */
  stream(): MediaStream;
  start(name: string, trialNumber: number, atMs: number, owner?: RecordingOwner): void;
  stop(name: string, trialNumber: number, atMs: number): void;
  /** Ends every recording, closes the microphone once their last files are out, and gives the rows of all files. */
  finish(): Promise<RecordingRow[]>;
  /** Tries to get a failed microphone back, which a click lets the browser do. */
  recover(): Promise<void>;
  subscribe(listener: () => void): () => void;
  status(): MicrophoneStatus;
}

const toBase64 = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

// Whether `condition` holds within `timeoutMs`, checking it every 50 ms
async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  for (let waited = 0; !condition(); waited += 50) {
    if (waited >= timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

// The chosen microphone, or any one if it is gone
async function openStream(deviceId: string | undefined): Promise<MediaStream> {
  if (deviceId) {
    const chosen = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } } }).catch(() => null);
    if (chosen) return chosen;
  }
  return navigator.mediaDevices.getUserMedia({ audio: true });
}

/**
 * Opens the microphone and records it from then on, keeping only what recordings ask for. It has
 * to be called inside a click, since browsers only start audio after one. Each file goes to the
 * server as soon as it ends, and stays for Upload until the server has it.
 */
export async function openMicrophone(
  deviceId: string | undefined,
  config: RecordingConfig,
  uploadId: string | undefined,
): Promise<Microphone> {
  const context = new AudioContext();
  let opened: MediaStream | undefined;
  try {
    opened = await openStream(deviceId);
    const url = URL.createObjectURL(new Blob([CAPTURE], { type: 'application/javascript' }));
    await context.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
  } catch (error) {
    for (const track of opened?.getTracks() ?? []) track.stop();
    await context.close();
    throw error;
  }
  let stream = opened;
  const capture = new AudioWorkletNode(context, 'reactive-capture', { channelCount: 1, channelCountMode: 'explicit' });
  // Browsers may skip audio nodes that lead nowhere, so this one leads to the speakers, with silence
  capture.connect(context.destination);
  let source = context.createMediaStreamSource(stream);
  source.connect(capture);

  const sampleRate = config.sampleRate ?? 16000;
  const sending = new Set<Promise<void>>();
  const send = (file: RecordedFile) => {
    const { file: filename } = file.row;
    // Int16Array's bytes are little-endian on every platform browsers run on, as WAV needs
    const sent = toBase64(new Blob([wavHeader(file.sampleCount, sampleRate), ...file.chunks])).then(async (content) => {
      holdRecording(filename, content);
      if (getNative() || !uploadId) return;
      const response = await post('/data', {
        sessionId: uploadId,
        files: [{ filename, content, encoding: 'base64' }],
      }).catch(() => undefined);
      if (response?.ok) releaseRecording(filename);
    });
    sending.add(sent);
    sent.finally(() => sending.delete(sent));
  };
  const recorder = createRecorder({ inputRate: context.sampleRate, sampleRate, partMs: config.partMs, onFile: send });

  let status: MicrophoneStatus = { recording: false, failed: false };
  let failed = false;
  let closed = false;
  const listeners = new Set<() => void>();
  const update = () => {
    const recording = recorder.recording();
    if (recording === status.recording && failed === status.failed) return;
    status = { recording, failed };
    for (const listener of listeners) listener();
  };

  // A failed microphone ends the files at once. Without a guard, every click or key press tries to
  // get it back; with one, its button does
  const recover = async () => {
    if (context.state !== 'running') await context.resume().catch(() => {});
    if (stream.getAudioTracks().some((track) => track.readyState === 'ended')) {
      const reopened = await openStream(deviceId).catch(() => null);
      if (reopened) {
        source.disconnect();
        stream = reopened;
        source = context.createMediaStreamSource(stream);
        source.connect(capture);
        listen();
      }
    }
    watch();
  };
  const watch = () => {
    const working = context.state === 'running' && stream.getAudioTracks().every((track) => track.readyState === 'live' && !track.muted);
    if (closed || failed === !working) return;
    failed = !working;
    if (working) {
      recorder.resume();
      window.removeEventListener('pointerdown', recover);
      window.removeEventListener('keydown', recover);
    } else {
      recorder.pause();
      recover();
      if (!config.keepMicrophone) {
        window.addEventListener('pointerdown', recover);
        window.addEventListener('keydown', recover);
      }
    }
    update();
  };
  const listen = () => {
    for (const track of stream.getAudioTracks()) track.onended = track.onmute = track.onunmute = watch;
  };
  listen();
  context.onstatechange = watch;
  capture.port.onmessage = ({ data }) => {
    recorder.receive(data, performance.now());
    update();
  };

  if (!(await waitFor(recorder.settled, 5000))) {
    for (const track of stream.getTracks()) track.stop();
    await context.close();
    throw new Error('The microphone sent no sound.');
  }

  return {
    stream: () => stream,
    start: (name, trialNumber, atMs, owner) => {
      recorder.start(name, trialNumber, atMs, owner);
      update();
    },
    stop: (name, trialNumber, atMs) => {
      recorder.stop(name, trialNumber, atMs);
      update();
    },
    async finish() {
      if (!closed) {
        recorder.stopAll(now());
        // The samples up to now arrive within a few batches, unless the microphone has failed
        await waitFor(recorder.idle, 1000);
        recorder.flush();
        closed = true;
        failed = false;
        window.removeEventListener('pointerdown', recover);
        window.removeEventListener('keydown', recover);
        for (const track of stream.getTracks()) track.stop();
        await context.close();
        update();
      }
      await Promise.all(sending);
      return recorder.rows;
    },
    recover,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    status: () => status,
  };
}

interface RecordingContextValue {
  /** Whether the `record` setting is off, which leaves the microphone closed. */
  off: boolean;
  microphone: Microphone | null;
  open: (deviceId: string | undefined) => Promise<void>;
  startPiece: (name: string, trialNumber: number) => { stop: () => void };
  /** The trial on screen, whose component's pieces end with it. */
  trialNumber: number;
}

const RecordingContext = createContext<RecordingContextValue>({
  off: false,
  microphone: null,
  open: async () => {},
  startPiece: () => {
    throw new Error(NEEDS_MICROPHONE);
  },
  trialNumber: 0,
});

/** Opens the microphone for the experiment's recordings, which has to happen inside a click. */
export const useOpenMicrophone = () => useContext(RecordingContext).open;

/** Whether the `record` setting is off, so that nothing opens the microphone. */
export const useMicrophoneOff = () => useContext(RecordingContext).off;

/** The open microphone's stream, which a recorder uses instead of opening a second one, and must not stop. */
export const useMicrophoneStream = () => useContext(RecordingContext).microphone?.stream();

/** Ends the recordings and closes the microphone, and gives the rows of their files. */
export function useFinishRecordings(): () => Promise<RecordingRow[]> {
  const { microphone } = useContext(RecordingContext);
  return useCallback(async () => (microphone ? microphone.finish() : []), [microphone]);
}

/**
 * Records the microphone within a trial: `start(name)` records from now on, until the `stop` of
 * what it returns, or until the trial ends. Starting a recording that runs changes nothing, and
 * starting one again after it stopped records its next file.
 */
export function useRecording(): { start: (name: string) => { stop: () => void } } {
  const { startPiece, trialNumber } = useContext(RecordingContext);
  return useMemo(() => ({ start: (name: string) => startPiece(name, trialNumber) }), [startPiece, trialNumber]);
}

const noConfig: RecordingConfig = {};
const notRecording: MicrophoneStatus = { recording: false, failed: false };
const subscribeToNothing = () => () => {};

/**
 * Runs the experiment's recordings: those of the timeline, which start and stop when the trial on
 * screen does, and those that the trials' components start with useRecording. It shows the
 * recording dot and the microphone guard, if the config asks for them. `off`, from the `record`
 * setting, leaves the microphone closed and records nothing.
 */
export function RecordingProvider({
  off = false,
  config = noConfig,
  uploadId,
  trialNumber,
  trialStart,
  recordings,
  children,
}: {
  off?: boolean;
  config?: RecordingConfig;
  uploadId?: string;
  /** The trial on screen. */
  trialNumber: number;
  /** When the trial on screen started, or the next one, once the trial on screen has ended. */
  trialStart: { readonly current: { trialNumber: number; ms: number } };
  /** The timeline's recordings that run during the trial on screen. */
  recordings: TimelineRecording[];
  children: ReactNode;
}) {
  const [microphone, setMicrophone] = useState<Microphone | null>(null);
  const microphoneRef = useRef<Microphone | null>(null);
  const open = useCallback(
    async (deviceId: string | undefined) => {
      if (off || microphoneRef.current) return;
      microphoneRef.current = await openMicrophone(deviceId, config, uploadId);
      setMicrophone(microphoneRef.current);
    },
    [off, config, uploadId],
  );

  // The recordings that the components started, which end with their trials
  const pieces = useRef<{ name: string; trialNumber: number }[]>([]);
  // The timeline's recordings that the microphone runs, which follow `recordings` when a trial starts
  const running = useRef<TimelineRecording[]>([]);
  useEffect(() => {
    if (off) return;
    const atMs = trialStart.current.ms;
    for (const piece of pieces.current) {
      if (piece.trialNumber < trialNumber) microphoneRef.current?.stop(piece.name, piece.trialNumber, atMs);
    }
    pieces.current = pieces.current.filter((piece) => piece.trialNumber >= trialNumber);
    for (const recording of running.current) {
      if (!recordings.some((next) => sameRecording(next, recording))) {
        microphoneRef.current?.stop(recording.name, recording.trialNumber, atMs);
      }
    }
    for (const recording of recordings) {
      if (running.current.some((kept) => sameRecording(kept, recording))) continue;
      if (!microphoneRef.current) throw new Error(NEEDS_MICROPHONE);
      microphoneRef.current.start(recording.name, recording.trialNumber, atMs);
    }
    running.current = recordings;
  }, [off, recordings, trialNumber, trialStart]);

  const startPiece = useCallback(
    (name: string, trial: number) => {
      if (off) return { stop: () => {} };
      const current = microphoneRef.current;
      if (!current) throw new Error(NEEDS_MICROPHONE);
      // A timer that the trial's component left running can call after the trial has ended
      const ended = () => trialStart.current.trialNumber > trial;
      if (ended()) return { stop: () => {} };
      current.start(name, trial, now(), 'component');
      const piece = { name, trialNumber: trial };
      pieces.current.push(piece);
      return {
        stop: () => {
          if (ended() || !pieces.current.includes(piece)) return;
          pieces.current = pieces.current.filter((other) => other !== piece);
          current.stop(name, trial, now());
        },
      };
    },
    [off, trialStart],
  );

  const status = useSyncExternalStore(
    microphone ? microphone.subscribe : subscribeToNothing,
    microphone ? microphone.status : () => notRecording,
  );
  const value = useMemo(
    () => ({ off, microphone, open, startPiece, trialNumber }),
    [off, microphone, open, startPiece, trialNumber],
  );
  const guard: { content?: ReactNode; buttonText?: string } | undefined =
    config.keepMicrophone === true ? {} : config.keepMicrophone || undefined;

  return (
    <RecordingContext.Provider value={value}>
      {children}
      {config.showIndicator && status.recording && (
        <div aria-hidden className='fixed top-3 right-3 z-50 h-3 w-3 rounded-full bg-red-600 pointer-events-none' />
      )}
      {guard && status.failed && microphone && (
        <div className='fixed inset-0 z-50 bg-white flex flex-col items-center justify-center gap-6 p-8 text-center'>
          {guard.content ?? (
            <>
              <h1 className='font-besley text-3xl font-bold'>Your microphone stopped working</h1>
              <p>Please check that it is connected and allowed, then click the button below to continue.</p>
            </>
          )}
          <button type='button' onClick={microphone.recover} className={guardButtonClass}>
            {guard.buttonText ?? 'Continue'}
          </button>
        </div>
      )}
    </RecordingContext.Provider>
  );
}
