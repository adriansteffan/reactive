import { describe, expect, test } from 'bun:test';
import MicrophoneCheck from '../src/components/microphonecheck';
import { type BaseComponentProps, defineComponent } from '../src/core/component';
import { createRunState, defineExperiment, previewTimeline, respond, startRun, trialAt } from '../src/core/experiment';
import { buildUploadFiles, holdRecording, releaseRecording } from '../src/core/files';
import {
  checkRecordings,
  createRecorder,
  createResampler,
  type RecordedFile,
  type RecordingConfig,
  type RecordingRow,
  simulatedRecordingRows,
  type SpeechSimulator,
  wavHeader,
  withSimulatedAudio,
} from '../src/core/recordings';
import type { ExperimentData } from '../src/core/rows';
import { simulateParticipant } from '../src/core/simulation';
import {
  compileExperimentTimeline,
  describeTimeline,
  excludeEntries,
  ifGoto,
  marker,
  recordingBlock,
  type Timeline,
  updateStore,
  whileBlock,
} from '../src/core/timeline';

const RATE = 16000;
const BATCH = 1024;
// The page's time of the audio clock's frame 0
const OFFSET_MS = 1000;

// Frame `f` of the input holds f % 1000, which comes out of the recorder unchanged at equal rates
const frameValue = (frame: number) => frame % 1000;
const msOf = (frame: number) => (frame * 1000) / RATE + OFFSET_MS;

function setup(partMs?: number) {
  const files: RecordedFile[] = [];
  const recorder = createRecorder({ inputRate: RATE, sampleRate: RATE, partMs, onFile: (file) => files.push(file) });
  let next = 0;
  // Sends the next `count` batches, each arriving `delay(i)` ms after its last frame
  const feed = (count: number, delay: (i: number) => number = () => 0) => {
    for (let i = 0; i < count; i++) {
      const frames = Float32Array.from({ length: BATCH }, (_, j) => frameValue(next + j) / 32767);
      next += BATCH;
      recorder.receive(frames, msOf(next) + delay(i));
    }
  };
  const samplesOf = (file: RecordedFile) => Array.from(Int16Array.from(file.chunks.flatMap((chunk) => [...chunk])));
  return { recorder, files, feed, samplesOf };
}

describe('wavHeader', () => {
  test('describes 16-bit mono samples at the rate', () => {
    const view = new DataView(wavHeader(1000, 16000).buffer);
    const text = (offset: number) => String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
    expect([text(0), text(8), text(12), text(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data']);
    expect(view.getUint32(4, true)).toBe(36 + 2000);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(2000);
  });
});

describe('createResampler', () => {
  const sine = (hz: number, rate: number, length: number) =>
    Float32Array.from({ length }, (_, i) => Math.sin((2 * Math.PI * hz * i) / rate));
  const rms = (samples: Float32Array) => Math.sqrt(samples.reduce((sum, s) => sum + s * s, 0) / samples.length);

  test('passes samples through at equal rates', () => {
    const input = sine(440, 16000, 4000);
    const output = createResampler(16000, 16000)(input);
    expect(output.length).toBeGreaterThan(3900);
    expect(output.every((sample, i) => Math.abs(sample - input[i]) < 1e-9)).toBe(true);
  });

  test('gives the same samples in batches as all at once', () => {
    const input = sine(1000, 48000, 9600);
    const whole = createResampler(48000, 16000)(input);
    const resample = createResampler(48000, 16000);
    const batched = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((i) => Array.from(resample(input.subarray(i * 960, (i + 1) * 960))));
    expect(batched).toEqual(Array.from(whole));
  });

  test('keeps the sounds below the new Nyquist frequency and removes those above it', () => {
    const kept = createResampler(48000, 16000)(sine(1000, 48000, 48000)).subarray(100, 15000);
    const removed = createResampler(48000, 16000)(sine(10000, 48000, 48000)).subarray(100, 15000);
    expect(rms(kept)).toBeCloseTo(Math.SQRT1_2, 2);
    expect(rms(removed)).toBeLessThan(0.01);
    // A 1 kHz sine at 16 kHz repeats every 16 samples
    expect(kept[16]).toBeCloseTo(kept[0], 2);
  });

  test('resamples between rates that are no multiples of each other', () => {
    const output = createResampler(44100, 48000)(sine(1000, 44100, 44100)).subarray(100, 40000);
    expect(rms(output)).toBeCloseTo(Math.SQRT1_2, 2);
    expect(output[48]).toBeCloseTo(output[0], 2);
  });
});

describe('createRecorder', () => {
  test('a recording starts and stops at the samples of its times', () => {
    const { recorder, files, feed, samplesOf } = setup();
    feed(16);
    recorder.start('talk', 3, msOf(20008));
    feed(10);
    recorder.stop('talk', 3, msOf(28008));
    feed(2);
    expect(files.map((file) => file.row)).toEqual([
      { recording: 'talk', trialNumber: 3, part: 1, file: 'audio_talk_3_part1.wav', startMs: 2251, endMs: 2751 },
    ]);
    const samples = samplesOf(files[0]);
    expect(samples.length).toBe(8000);
    expect(samples[0]).toBe(frameValue(20008));
    expect(samples.at(-1)).toBe(frameValue(28007));
    expect(recorder.idle()).toBe(true);
  });

  test('the fastest batches set the clock, so late and early ones do not shift the recording', () => {
    const { recorder, files, feed, samplesOf } = setup();
    // Most batches arrive up to 40 ms late, every seventh one at once, and one 5 ms early
    const late = (i: number) => (i % 7 === 0 ? 0 : i === 10 ? -5 : 5 + ((i * 13) % 35));
    feed(16, late);
    recorder.start('talk', 1, msOf(20008));
    feed(10, late);
    recorder.stop('talk', 1, msOf(28008));
    feed(2, late);
    expect(samplesOf(files[0])[0]).toBe(frameValue(20008));
    expect(files[0].sampleCount).toBe(8000);
  });

  test('the clock follows the audio clock drifting from the page, a quarter of a millisecond behind at 100 ppm', () => {
    const { recorder, files, feed, samplesOf } = setup();
    // The audio clock runs 100 ppm slow: each batch arrives 0.0064 ms later than the one before
    let drift = 0;
    const drifting = () => (drift += 0.0064);
    feed(200, drifting);
    // Frame 210000 is now recorded at msOf(210000) plus the drift so far
    const at = (frame: number) => msOf(frame) + ((frame / BATCH) * 0.0064);
    recorder.start('talk', 1, at(210000));
    feed(10, drifting);
    recorder.stop('talk', 1, at(215000));
    feed(5, drifting);
    expect(Math.abs(samplesOf(files[0])[0] - frameValue(210000))).toBeLessThanOrEqual(5);
  });

  test('a start can reach back up to a second', () => {
    const { recorder, files, feed, samplesOf } = setup();
    feed(30);
    recorder.start('talk', 1, msOf(20000));
    recorder.stop('talk', 1, msOf(29000));
    feed(1);
    expect(samplesOf(files[0])[0]).toBe(frameValue(20000));
    expect(files[0].sampleCount).toBe(9000);
  });

  test('partMs splits a recording into files that follow each other without a gap', () => {
    const { recorder, files, feed, samplesOf } = setup(500);
    feed(16);
    recorder.start('talk', 2, msOf(20000));
    feed(20);
    recorder.stop('talk', 2, msOf(39200));
    feed(3);
    expect(files.map((file) => [file.row.part, file.sampleCount, file.row.startMs, file.row.endMs])).toEqual([
      [1, 8000, 2250, 2750],
      [2, 8000, 2750, 3250],
      [3, 3200, 3250, 3450],
    ]);
    const joined = files.flatMap(samplesOf);
    expect(joined.every((value, i) => value === frameValue(20000 + i))).toBe(true);
  });

  test('a recording that stops where a part ends sends no empty file', () => {
    const { recorder, files, feed } = setup(500);
    feed(16);
    recorder.start('talk', 1, msOf(20000));
    feed(20);
    recorder.stop('talk', 1, msOf(36000));
    feed(2);
    expect(files.map((file) => file.sampleCount)).toEqual([8000, 8000]);
  });

  test('a failed microphone ends the file, and a new one starts once it works and the clock holds again', () => {
    const { recorder, files, feed } = setup();
    feed(16);
    recorder.start('talk', 1, msOf(20000));
    feed(4);
    recorder.pause();
    expect(recorder.recording()).toBe(false);
    feed(5);
    recorder.resume();
    feed(5);
    expect(files).toHaveLength(1);
    feed(20);
    expect(recorder.recording()).toBe(true);
    recorder.stop('talk', 1, msOf(60000));
    feed(10);
    expect(files.map((file) => file.row.part)).toEqual([1, 2]);
    expect(files[1].row.startMs).toBeGreaterThan(files[0].row.endMs);
    expect(files[1].row.endMs).toBe(msOf(60000));
  });

  test('overlapping recordings each get the samples of their own times', () => {
    const { recorder, files, feed, samplesOf } = setup();
    feed(16);
    recorder.start('block', 1, msOf(20000));
    recorder.start('round', 2, msOf(22000));
    feed(10);
    recorder.stop('round', 2, msOf(25000));
    recorder.stop('block', 1, msOf(28000));
    feed(2);
    const byName = Object.fromEntries(files.map((file) => [file.row.recording, samplesOf(file)]));
    expect(byName.round).toEqual(byName.block.slice(2000, 5000));
  });

  test('starting a running recording changes nothing, and starting it again after it stopped records its next file', () => {
    const { recorder, files, feed } = setup();
    feed(16);
    recorder.start('talk', 1, msOf(20000), 'component');
    recorder.start('talk', 1, msOf(21000), 'component');
    recorder.stop('talk', 1, msOf(24000));
    feed(10);
    recorder.start('talk', 1, msOf(28000), 'component');
    recorder.stop('talk', 1, msOf(30000));
    feed(4);
    expect(files.map((file) => [file.row.part, file.sampleCount])).toEqual([
      [1, 4000],
      [2, 2000],
    ]);
  });

  test("rejects a component's recording named like one of the timeline in its trial, and names that hold a path", () => {
    const { recorder, feed } = setup();
    feed(16);
    recorder.start('talk', 1, msOf(20000));
    expect(() => recorder.start('talk', 1, msOf(21000), 'component')).toThrow("both named 'talk'");
    expect(() => recorder.start('a/b', 1, msOf(21000))).toThrow("cannot be named 'a/b'");
    expect(() => recorder.start('talk', 2, msOf(21000), 'component')).not.toThrow();
  });

  test('flush sends what has arrived, and stopAll lets every recording end', () => {
    const { recorder, files, feed } = setup();
    feed(16);
    recorder.start('a', 1, msOf(17000));
    recorder.start('b', 1, msOf(17000));
    feed(2);
    recorder.stopAll(msOf(20000));
    expect(recorder.idle()).toBe(false);
    recorder.flush();
    expect(recorder.idle()).toBe(true);
    expect(files.map((file) => file.row.recording)).toEqual(['a', 'b']);
    expect(recorder.rows).toHaveLength(2);
  });
});

// The samples of a simulated file
const samplesOfRow = (row: RecordingRow) => {
  const bytes = Uint8Array.from(atob(row.data64 ?? ''), (char) => char.charCodeAt(0));
  return Array.from(new Int16Array(bytes.buffer.slice(44)));
};

describe('withSimulatedAudio', () => {
  test('places each utterance at its time in silence, mixes overlaps, and cuts it where a file ends', () => {
    // At 1000 samples a second, a sample lasts a millisecond
    const rows = simulatedRecordingRows({ name: 'talk', trialNumber: 1 }, 1000, 1010, 6);
    const audio = withSimulatedAudio(rows, 1000, [
      { startMs: 998, samples: Int16Array.from([9, 9, 1, 1]) },
      { startMs: 1003, samples: Int16Array.from([1, 1, 1, 1, 1]) },
      { startMs: 1004, samples: Int16Array.from([2, 2]) },
      { startMs: 1009, samples: Int16Array.from([5, 5, 5]) },
    ]);
    expect(audio.map(samplesOfRow)).toEqual([
      [1, 1, 0, 1, 3, 3],
      [1, 1, 0, 5],
    ]);
    expect(audio[0].data64?.startsWith(btoa('RIFF').slice(0, 4))).toBe(true);
  });
});

describe('simulatedRecordingRows', () => {
  const recording = { name: 'talk', trialNumber: 4 };

  test('one row for a recording without partMs', () => {
    expect(simulatedRecordingRows(recording, 1000, 5000)).toEqual([
      { recording: 'talk', trialNumber: 4, part: 1, file: 'audio_talk_4_part1.wav', startMs: 1000, endMs: 5000 },
    ]);
  });

  test('parts of partMs, the last one shorter, and none empty', () => {
    expect(simulatedRecordingRows(recording, 1000, 2500, 500).map((row) => [row.part, row.startMs, row.endMs])).toEqual([
      [1, 1000, 1500],
      [2, 1500, 2000],
      [3, 2000, 2500],
    ]);
    expect(simulatedRecordingRows(recording, 1000, 2200, 600)).toHaveLength(2);
  });
});

// A trial of a second, which can say what its component recorded with useRecording
const Step = defineComponent({
  name: 'Step',
  component: (_props: BaseComponentProps & { pieces?: { name: string; startMs: number; endMs: number }[] }) => null,
  csv: null,
  simulate: ({ props, startMs }) => ({
    recorded: {},
    durationMs: 1000,
    recordings: props.pieces?.map((piece) => ({ ...piece, startMs: startMs + piece.startMs, endMs: startMs + piece.endMs })),
  }),
});
const step = (name: string) => Step.trial(name, {});
const microphoneCheck = MicrophoneCheck.trial();

const emptyData = (): ExperimentData => ({ session: { userAgent: '', params: {}, buildSeed: 0, namedTrials: [] }, trials: [] });

// The timeline's recordings during each trial of a run, as name@trialNumber
function recordingsPerTrial(timeline: Timeline): string[][] {
  const compiled = compileExperimentTimeline(timeline);
  let state = createRunState(compiled, emptyData(), {});
  const seen: string[][] = [];
  while (trialAt(compiled, state.pointer)) {
    seen.push(state.recordings.map((recording) => `${recording.name}@${recording.trialNumber}`));
    state = respond(compiled, state, { recorded: {}, startMs: 0, endMs: 0 });
  }
  return seen;
}

describe('timeline recordings', () => {
  test('a recordingBlock records while the run is inside it', () => {
    expect(recordingsPerTrial([microphoneCheck, recordingBlock('talk', [step('a'), step('b')]), step('c')])).toEqual([
      [],
      ['talk@2'],
      ['talk@2'],
      [],
    ]);
  });

  test('each pass through a recordingBlock in a loop is a recording of its own', () => {
    const count = updateStore(({ store }) => ({ count: (store.count ?? 0) + 1 }));
    const loop = whileBlock(({ store }) => (store.count ?? 0) < 2, [recordingBlock('round', [step('a'), count])]);
    expect(recordingsPerTrial([microphoneCheck, loop])).toEqual([[], ['round@2'], ['round@3']]);
  });

  test('a jump back inside a recordingBlock goes on with its recording', () => {
    let jumps = 0;
    const block = recordingBlock('talk', [marker('top'), step('a'), ifGoto(() => jumps++ < 1, 'top')]);
    expect(recordingsPerTrial([microphoneCheck, block, step('b')])).toEqual([[], ['talk@2'], ['talk@2'], []]);
  });

  test('.record() records its own trial, named after it', () => {
    expect(recordingsPerTrial([microphoneCheck, step('a').record(), step('b')])).toEqual([[], ['a@2'], []]);
  });

  test('the settings screen lists a recordingBlock with its name and items, and leaves out the unchecked ones', () => {
    const timeline = [microphoneCheck, recordingBlock('talk', [step('a'), step('b')])];
    expect(describeTimeline(timeline)[1]).toMatchObject({ type: 'recordingBlock', name: 'talk', children: [{ name: 'a' }, { name: 'b' }] });
    expect(recordingsPerTrial(excludeEntries(timeline, new Set(['a'])))).toEqual([[], ['talk@2']]);
  });

  test('a recording needs a MicrophoneCheck before it, a name that is a file name, and a sensible config', () => {
    const problems = (timeline: Timeline, config?: RecordingConfig) => checkRecordings(compileExperimentTimeline(timeline), config);
    const needsCheck = 'A recording needs a MicrophoneCheck before it in the timeline, which opens the microphone.';
    expect(problems([microphoneCheck, step('a').record(), recordingBlock('talk', [step('b')])])).toEqual([]);
    expect(problems([step('a').record(), microphoneCheck])).toEqual([needsCheck]);
    expect(problems([recordingBlock('talk', [microphoneCheck, step('b')])])).toEqual([needsCheck]);
    expect(problems([microphoneCheck, recordingBlock('a/b', [step('a')])])).toEqual([
      "A recording cannot be named 'a/b', since its file name would hold a path.",
    ]);
    expect(problems([microphoneCheck, recordingBlock('story', [step('story').record()]), recordingBlock('story', [step('b')])])).toEqual([
      "Two recordings named 'story' run at once, one inside the other, so their files would have the same names.",
    ]);
    expect(problems([microphoneCheck], { sampleRate: 44100.5, partMs: 0 })).toHaveLength(2);
    expect(() => startRun(defineExperiment({ timeline: [step('a').record()] }), { url: {} })).toThrow(needsCheck);
  });

  test('a simulated run lists the recordings with the times of its trials, in parts of partMs, and a piece started again goes on with its next part', async () => {
    const experiment = defineExperiment({
      timeline: [
        microphoneCheck,
        recordingBlock('talk', [
          step('a'),
          Step.trial('b', {
            pieces: [
              { name: 'round', startMs: 200, endMs: 400 },
              { name: 'round', startMs: 500, endMs: 700 },
            ],
          }),
        ]),
        step('c').record(),
      ],
      config: { recording: { partMs: 1500 } },
    });
    const data = await simulateParticipant(experiment, {});
    expect(data.recordings?.map((row) => [row.recording, row.trialNumber, row.part, row.startMs, row.endMs])).toEqual([
      ['round', 3, 1, 1200, 1400],
      ['round', 3, 2, 1500, 1700],
      ['talk', 2, 1, 0, 1500],
      ['talk', 2, 2, 1500, 2000],
      ['c', 4, 1, 2000, 3000],
    ]);
  });

  test('Upload writes the recordings CSV, and sends the files the server has not confirmed', () => {
    holdRecording('audio_talk_2_part1.wav', 'AAAA');
    holdRecording('audio_talk_2_part2.wav', 'BBBB');
    releaseRecording('audio_talk_2_part2.wav');
    const recordings = simulatedRecordingRows({ name: 'talk', trialNumber: 2 }, 1000, 2500);
    const files = buildUploadFiles({ sessionId: 's', data: { ...emptyData(), recordings }, store: {}, components: new Map(), uploadRaw: false });
    releaseRecording('audio_talk_2_part1.wav');
    expect(files.filter((file) => file.filename.startsWith('audio_')).map((file) => [file.filename, file.content, file.encoding])).toEqual([
      ['audio_talk_2_part1.wav', 'AAAA', 'base64'],
    ]);
    expect(files.find((file) => file.filename.startsWith('recordings.s.'))?.content.split('\n')).toEqual([
      'recording,trialNumber,part,file,startMs,endMs',
      'talk,2,1,audio_talk_2_part1.wav,1000,2500',
    ]);
  });

  test('a recording with a speech simulator gets its audio, from what the simulator says about the trials it covered', async () => {
    const asked: { trials: string[]; startMs: number; endMs: number; age: unknown }[] = [];
    const silent: SpeechSimulator = ({ trials, startMs, endMs, participant }) => {
      asked.push({ trials: trials.map((trial) => trial.name), startMs, endMs, age: participant.age });
      return [];
    };
    const experiment = defineExperiment({
      timeline: [
        microphoneCheck,
        recordingBlock('talk', [step('a'), step('b')], { simulate: silent }),
        step('c').record({ simulate: silent }),
        step('d').record(),
      ],
      config: { recording: { partMs: 1500, sampleRate: 8000 } },
    });
    const data = await simulateParticipant(experiment, { age: 30 });
    expect(asked).toEqual([
      { trials: ['a', 'b'], startMs: 0, endMs: 2000, age: 30 },
      { trials: ['c'], startMs: 2000, endMs: 3000, age: 30 },
    ]);
    expect(data.recordings?.map((row) => [row.file, row.data64 && samplesOfRow(row).length])).toEqual([
      ['audio_talk_2_part1.wav', 12000],
      ['audio_talk_2_part2.wav', 4000],
      ['audio_c_4_part1.wav', 8000],
      ['audio_d_5_part1.wav', undefined],
    ]);
  });

  test('the trials after a recording see its rows, and Upload saves its audio as files', async () => {
    const seen: number[] = [];
    const Peek = defineComponent({
      name: 'Peek',
      component: (_props: BaseComponentProps) => null,
      csv: null,
      simulate: ({ data }) => {
        seen.push(data.recordings?.length ?? 0);
        return { recorded: {} };
      },
    });
    const experiment = defineExperiment({
      timeline: [microphoneCheck, Peek.trial(), step('a').record({ simulate: () => [] }), Peek.trial()],
    });
    const data = await simulateParticipant(experiment, {});
    expect(seen).toEqual([0, 1]);
    const files = buildUploadFiles({ sessionId: 's', data, store: {}, components: new Map(), uploadRaw: true });
    expect(files.find((file) => file.filename === 'audio_a_3_part1.wav')?.encoding).toBe('base64');
    expect(files.find((file) => file.filename === 's.raw.json')?.content).not.toContain('data64');
    expect(files.find((file) => file.filename.startsWith('recordings.s.'))?.content).not.toContain('data64');
  });

  test('an experiment that uses the microphone gets the general setting record, which, turned off, needs no MicrophoneCheck and records nothing', async () => {
    const general = (timeline: Timeline) => Object.keys(previewTimeline(defineExperiment({ timeline }), {}, {}).settings.General);
    expect(general([microphoneCheck, step('a').record()])).toEqual(['dev', 'record']);
    expect(general([step('a')])).toEqual(['dev']);

    const withoutCheck = defineExperiment({ timeline: [recordingBlock('talk', [step('a')], { simulate: () => [] })] });
    expect(() => startRun(withoutCheck, { url: {} })).toThrow('needs a MicrophoneCheck');
    expect(startRun(withoutCheck, { url: { record: 'false' } }).params.record).toBe(false);
    const data = await simulateParticipant(withoutCheck, { params: { record: false } });
    expect(data.recordings).toBeUndefined();
  });

  test("no CSV file can be named 'recordings', which lists the recordings' files", () => {
    expect(() => defineComponent({ name: 'Recordings', component: () => null })).toThrow("cannot write a CSV file named 'recordings'");
    expect(() => compileExperimentTimeline([step('a').csv('recordings')])).toThrow("cannot name a file 'recordings'");
  });
});
