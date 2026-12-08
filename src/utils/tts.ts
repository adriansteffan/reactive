// Runs a program without blocking, so that participants simulated at the same time do not wait for
// each other. Its arguments go to it as they are, without a shell, so any text is safe in them.
function run(file: string, args: string[]): Promise<string> {
  const { execFile } = process.getBuiltinModule('child_process');
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8' }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

// Gives `work` a temporary directory, which is removed afterwards
async function inTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const fs = process.getBuiltinModule('fs');
  const path = process.getBuiltinModule('path');
  const os = process.getBuiltinModule('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reactive-tts-'));
  try {
    return await work(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The voices macOS has installed, which take most of a second to list, so they are listed once
let macVoices: Promise<string> | undefined;

/**
 * Speaks text into a WAV file with the platform's TTS: `say` on macOS, with the Ava voice if it is
 * installed, `espeak-ng` or `espeak` on Linux, and System.Speech on Windows.
 */
async function speak(text: string, wavPath: string) {
  if (process.platform === 'darwin') {
    macVoices ??= run('say', ['-v', '?']).catch(() => '');
    const voice = (await macVoices).includes('Ava') ? ['-v', 'Ava (Premium)'] : [];
    await run('say', [...voice, '-o', wavPath, '--data-format=LEI16@22050', text]);
  } else if (process.platform === 'win32') {
    // Single-quoted strings in PowerShell take everything literally, but a doubled quote
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
    await run('powershell', [
      '-Command',
      `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile(${quote(wavPath)}); $s.Speak(${quote(text)}); $s.Dispose()`,
    ]);
  } else {
    await run('espeak-ng', ['-w', wavPath, text]).catch(() => run('espeak', ['-w', wavPath, text]));
  }
}

/**
 * Generates a WebM audio file from text using the platform's native TTS.
 * Requires `ffmpeg` to be installed for WAV->WebM conversion.
 *
 * Returns base64-encoded WebM audio, or null if TTS/ffmpeg is unavailable.
 */
export async function textToWebmBase64(text: string): Promise<string | null> {
  try {
    return await inTempDir(async (dir) => {
      const fs = process.getBuiltinModule('fs');
      const path = process.getBuiltinModule('path');
      const wavPath = path.join(dir, 'tts.wav');
      const webmPath = path.join(dir, 'tts.webm');
      await speak(text, wavPath);
      await run('ffmpeg', ['-i', wavPath, '-c:a', 'libopus', '-b:a', '24k', webmPath, '-y']);
      return fs.readFileSync(webmPath).toString('base64');
    });
  } catch {
    return null;
  }
}

/** Speaks text with the platform's TTS, as 16-bit mono samples at `sampleRate`. Requires `ffmpeg`. */
export async function textToSamples(text: string, sampleRate: number): Promise<Int16Array> {
  try {
    return await inTempDir(async (dir) => {
      const fs = process.getBuiltinModule('fs');
      const path = process.getBuiltinModule('path');
      const wavPath = path.join(dir, 'tts.wav');
      const rawPath = path.join(dir, 'tts.raw');
      await speak(text, wavPath);
      await run('ffmpeg', ['-v', 'error', '-i', wavPath, '-ar', String(sampleRate), '-ac', '1', '-f', 's16le', rawPath, '-y']);
      // Copied into a buffer of its own, which an Int16Array needs to start at an even byte
      return new Int16Array(Uint8Array.from(fs.readFileSync(rawPath)).buffer);
    });
  } catch (error) {
    throw new Error('Speaking a simulated recording failed. Ensure say/espeak and ffmpeg are installed.', { cause: error });
  }
}

/**
 * Returns the duration of a base64-encoded audio file in milliseconds using ffprobe.
 * Returns null if ffprobe is unavailable or the audio can't be probed.
 */
export async function probeAudioDurationMs(base64Audio: string): Promise<number | null> {
  try {
    return await inTempDir(async (dir) => {
      const fs = process.getBuiltinModule('fs');
      const path = process.getBuiltinModule('path');
      const tmp = path.join(dir, 'audio.webm');
      fs.writeFileSync(tmp, Buffer.from(base64Audio, 'base64'));
      const out = (await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tmp])).trim();
      return Math.round(Number.parseFloat(out) * 1000);
    });
  } catch {
    return null;
  }
}
