import React, { useState, useRef, useEffect, forwardRef, useImperativeHandle } from 'react';
import { MicrophoneIcon, PauseIcon, StopIcon, TrashIcon } from './icons';
import { hoverArea, useTheme, t } from '../runner/theme';
import { useAudioDeviceId } from '../runner/contexts';
import { useMicrophoneStream } from '../runner/recording';

// An analyser of the stream's sound, with room for its samples, and a function that stops it
function analyse(stream: MediaStream) {
  const AudioContextClass = window.AudioContext ?? (window as any).webkitAudioContext;
  const audioContext = new AudioContextClass();
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 2048;
  const source = audioContext.createMediaStreamSource(stream);
  source.connect(analyser);
  const close = () => {
    source.disconnect();
    audioContext.close();
  };
  return { analyser, samples: new Uint8Array(analyser.fftSize), close };
}

// The loudness of the samples, which are centered at 128
function rms(samples: Uint8Array): number {
  let sumOfSquares = 0;
  for (const sample of samples) {
    const normalized = (sample - 128) / 128;
    sumOfSquares += normalized * normalized;
  }
  return Math.sqrt(sumOfSquares / samples.length);
}

const AudioVisualizer: React.FC<{ stream: MediaStream; isDark: boolean }> = ({ stream, isDark }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const animationRef = useRef<number | null>(null);

  useEffect(() => {
    if (!stream || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return;
    const { analyser, samples, close } = analyse(stream);

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;

    const bgColor = isDark ? '#374151' : '#ffffff';
    const activeColor = isDark ? '#ffffff' : '#000000';
    const dimColor = isDark ? '#4B5563' : '#E5E7EB';
    const width = rect.width;
    const height = rect.height;
    const segmentCount = 24;
    const segmentWidth = width / segmentCount;
    const gap = 2;
    let smoothedLevel = 0;

    const draw = () => {
      animationRef.current = requestAnimationFrame(draw);
      analyser.getByteTimeDomainData(samples);
      const volumeLevel = Math.min(1, rms(samples) * 5);
      smoothedLevel += (volumeLevel - smoothedLevel) * 0.3;

      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, width, height);

      const activeSegments = Math.round(smoothedLevel * segmentCount);
      for (let i = 0; i < segmentCount; i++) {
        ctx.fillStyle = i < activeSegments ? activeColor : dimColor;
        ctx.fillRect(i * segmentWidth + gap / 2, gap, segmentWidth - gap, height - gap * 2);
      }
    };

    draw();

    return () => {
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
      close();
    };
  }, [stream, isDark]);

  return (
    <canvas
      ref={canvasRef}
      width={300}
      height={60}
      className={`mx-auto border-2 border-black ${isDark ? 'bg-gray-700' : 'bg-white'}`}
    />
  );
};

export interface RecorderHandle {
  stop: () => void;
}

interface RecorderProps {
  handleSaveVoiceData: (data: object) => void;
  handleDiscardVoiceData: () => void;
  deviceId?: string;
  showPause?: boolean;
  showStop?: boolean;
  showVisualizer?: boolean;
  /** Show a discard button while recording to delete and start over. */
  showDiscard?: boolean;
  /** Label for the post-recording discard button. */
  discardButtonText?: string;
  /** If set, show a "speak up" banner after this many milliseconds of continuous silence. Disabled when undefined. */
  silenceWarningMs?: number;
  /** Text shown in the silence banner. */
  silenceWarningContent?: React.ReactNode;
  onRecordingStart?: () => void;
  onPause?: (duration: number) => void;
  onResume?: () => void;
}

export const Recorder = forwardRef<RecorderHandle, RecorderProps>(({
  handleSaveVoiceData,
  handleDiscardVoiceData,
  deviceId,
  showPause = true,
  showStop = true,
  showVisualizer = true,
  showDiscard = true,
  discardButtonText = 'New recording',
  silenceWarningMs,
  silenceWarningContent = "We can't hear you — please speak up",
  onRecordingStart,
  onPause,
  onResume,
}, ref) => {
  const theme = useTheme();
  const th = t(theme);
  const isDark = theme.startsWith('dark');
  const contextDeviceId = useAudioDeviceId();
  // The experiment's open microphone, which a second stream could silence on iOS
  const microphoneStream = useMicrophoneStream();

  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [isPaused, setIsPaused] = useState<boolean>(false);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioStream, setAudioStream] = useState<MediaStream | null>(null);
  const [showSilenceBanner, setShowSilenceBanner] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<BlobPart[]>([]);

  // Duration tracking (ms, excludes paused time)
  const durationRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearTimer = () => { if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; } };
  const startTimer = () => { durationRef.current = 0; timerRef.current = setInterval(() => { durationRef.current += 100; }, 100); };
  const resumeTimer = () => { timerRef.current = setInterval(() => { durationRef.current += 100; }, 100); };

  const stopRecording = () => {
    const recorder = mediaRecorderRef.current;
    if (recorder && (recorder.state === 'recording' || recorder.state === 'paused')) {
      recorder.stop();
      if (recorder.stream !== microphoneStream) {
        recorder.stream.getTracks().forEach((track) => {
          track.stop();
        });
      }
      setIsRecording(false);
      setIsPaused(false);
      clearTimer();
    }
  };

  useImperativeHandle(ref, () => ({ stop: stopRecording }));

  // Silence detection: analyze the mic stream every 100ms; trigger banner when
  // RMS stays below threshold for silenceWarningMs continuously.
  useEffect(() => {
    if (!audioStream || !silenceWarningMs || isPaused) {
      setShowSilenceBanner(false);
      return;
    }
    const { analyser, samples, close } = analyse(audioStream);

    let silenceMs = 0;
    const tick = setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      if (rms(samples) < 0.02) {
        silenceMs += 100;
        if (silenceMs >= silenceWarningMs) setShowSilenceBanner(true);
      } else {
        silenceMs = 0;
        setShowSilenceBanner(false);
      }
    }, 100);

    return () => {
      clearInterval(tick);
      close();
      setShowSilenceBanner(false);
    };
  }, [audioStream, silenceWarningMs, isPaused]);

  const startRecording = async () => {
    try {
      const resolvedDeviceId = deviceId ?? contextDeviceId;
      const constraints: MediaStreamConstraints = {
        audio: resolvedDeviceId
          ? { deviceId: { exact: resolvedDeviceId } }
          : true,
      };

      const stream = microphoneStream ?? (await navigator.mediaDevices.getUserMedia(constraints));

      setAudioStream(stream);
      mediaRecorderRef.current = new MediaRecorder(stream);

      chunksRef.current = [];

      mediaRecorderRef.current.ondataavailable = (e: BlobEvent) => {
        if (e.data.size > 0) {
          chunksRef.current.push(e.data);
        }
      };

      mediaRecorderRef.current.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: 'audio/webm' });
        const url = URL.createObjectURL(blob);
        setAudioUrl(url);
        setAudioStream(null);
        saveRecording(blob, url);
      };

      mediaRecorderRef.current.start();

      setIsRecording(true);
      setIsPaused(false);
      startTimer();
      onRecordingStart?.();
    } catch (err) {
      console.error('Error accessing microphone:', err);
    }
  };

  const pauseRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      mediaRecorderRef.current.pause();
      setIsPaused(true);
      clearTimer();
      onPause?.(durationRef.current);
    }
  };

  const resumeRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'paused') {
      mediaRecorderRef.current.resume();
      setIsPaused(false);
      resumeTimer();
      onResume?.();
    }
  };

  const saveRecording = async (blob: Blob, url: string) => {
    const base64Data = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const base64 = reader.result?.toString().split(',')[1] || '';
        resolve(base64);
      };
      reader.readAsDataURL(blob);
    });

    handleSaveVoiceData({
      blob: blob,
      // dont change this type, since the upload function depends on it while looking for audio
      type: 'audiorecording',
      url: url,
      data64: base64Data,
      timestamp: new Date().toISOString(),
      recordingDurationMs: durationRef.current,
    });
  };

  const discardWhileRecording = () => {
    const recorder = mediaRecorderRef.current;
    if (recorder && (recorder.state === 'recording' || recorder.state === 'paused')) {
      // Prevent onstop from saving, clear chunks first
      chunksRef.current = [];
      recorder.onstop = null;
      recorder.stop();
      if (recorder.stream !== microphoneStream) {
        recorder.stream.getTracks().forEach((track) => {
          track.stop();
        });
      }
    }
    setIsRecording(false);
    setIsPaused(false);
    setAudioStream(null);
    clearTimer();
    handleDiscardVoiceData();
  };

  const discardRecording = () => {
    if (audioUrl) {
      URL.revokeObjectURL(audioUrl);
    }
    setAudioUrl(null);
    setIsPaused(false);
    handleDiscardVoiceData();
  };

  const btnBase = `flex items-center justify-center p-4 rounded-full border-2 ${th.buttonBorder} ${th.buttonShadow} hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none ${hoverArea} cursor-pointer transition-colors duration-200`;

  return (
    <div className='flex flex-col items-center space-y-4 p-4 px-8'>
      {showSilenceBanner && (
        <div className='fixed top-0 left-0 right-0 z-40 bg-yellow-300 text-black text-center py-3 px-4 border-b-2 border-black font-semibold shadow-[0px_2px_0px_rgba(0,0,0,1)]'>
          {silenceWarningContent}
        </div>
      )}
      {/* Start button */}
      {!audioUrl && !isRecording && (
        <button
          onClick={startRecording}
          className={`${btnBase} ${th.buttonBg}`}
          aria-label='Start recording'
        >
          <MicrophoneIcon className={`w-6 h-6 ${th.buttonText}`} />
        </button>
      )}

      {/* Recording controls */}
      {!audioUrl && isRecording && (
        <div className='flex items-center space-x-4'>
          {showPause && (
            <button
              onClick={isPaused ? resumeRecording : pauseRecording}
              className={`${btnBase} ${th.buttonBg}`}
              aria-label={isPaused ? 'Resume recording' : 'Pause recording'}
            >
              {isPaused ? (
                <MicrophoneIcon className={`w-6 h-6 ${th.buttonText}`} />
              ) : (
                <PauseIcon className={`w-6 h-6 ${th.buttonText}`} />
              )}
            </button>
          )}
          {showStop && (
            <button
              onClick={stopRecording}
              className={`${btnBase} bg-red-500 text-white`}
              aria-label='Stop recording'
            >
              <StopIcon className='w-6 h-6' />
            </button>
          )}
          {showDiscard && isPaused && (
            <button
              onClick={discardWhileRecording}
              className={`${btnBase} ${th.buttonBg}`}
              aria-label='Discard recording'
            >
              <TrashIcon className={`w-6 h-6 ${th.buttonText}`} />
            </button>
          )}
        </div>
      )}

      {/* Audio visualizer */}
      {showVisualizer && isRecording && !isPaused && audioStream && (
        <div className='w-full max-w-md mx-auto'>
          <AudioVisualizer stream={audioStream} isDark={isDark} />
        </div>
      )}

      {/* Recording status */}
      {isRecording && (
        <div className='flex items-center space-x-2'>
          <div className={`w-3 h-3 rounded-full ${isPaused ? 'bg-yellow-500' : 'bg-red-500 animate-pulse'}`}></div>
          <span className={`text-sm ${th.text}`}>{isPaused ? 'Paused' : 'Recording...'}</span>
        </div>
      )}

      {/* Audio player and discard */}
      {audioUrl && !isRecording && (
        <div className='flex flex-col items-center space-y-4 w-full max-w-md'>
          <audio controls preload='none' className='w-full' playsInline>
            <source src={audioUrl} type='audio/mp4' />
            <source src={audioUrl} type='audio/webm' />
            Your browser does not support the audio element.
          </audio>

          <div className='flex space-x-4'>
            <button
              onClick={discardRecording}
              className={`border-2 ${th.buttonBorder} ${th.buttonShadow} hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none ${hoverArea} cursor-pointer flex items-center space-x-2 px-4 py-2 ${th.text} rounded-xl transition-colors duration-200`}
            >
              <TrashIcon className='w-4 h-4' />
              <span>{discardButtonText}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});

