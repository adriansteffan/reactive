import { type ReactNode, useState, useEffect } from 'react';
import { Article } from './article';
import { Recorder } from './recorder';
import { noopSimulate } from '../core/simulation';
import { defineComponent } from '../core/component';
import { BaseComponentProps } from '../core/component';
import { useTheme, t } from '../runner/theme';
import { useMicrophoneOff, useOpenMicrophone } from '../runner/recording';

interface MicrophoneDevice {
  deviceId: string;
  label: string;
}

function MicrophoneSelect({
  onMicrophoneSelect,
  disabled = false,
  placeholder,
}: {
  onMicrophoneSelect: (deviceId: string) => void;
  disabled?: boolean;
  placeholder: string;
}) {
  const th = t(useTheme());
  const [microphones, setMicrophones] = useState<MicrophoneDevice[]>([]);
  const [selectedMic, setSelectedMic] = useState<string>('');
  const [isOpen, setIsOpen] = useState(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: asks for microphone access and picks a default device only once
  useEffect(() => {
    navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        stream.getTracks().forEach((track) => {
          track.stop();
        });
        navigator.mediaDevices.enumerateDevices().then((devices) => {
          const mics = devices
            .filter((device) => device.kind === 'audioinput')
            .map((device) => ({
              deviceId: device.deviceId,
              label: device.label || `Microphone ${device.deviceId.slice(0, 5)}`,
            }));
          setMicrophones(mics);

          if (mics.length > 0) {
            setSelectedMic(mics[0].deviceId);
            onMicrophoneSelect(mics[0].deviceId);
          }
        });
      })
      .catch((err) => {
        console.error('Error accessing microphone:', err);
      });
  }, []);

  const handleSelect = (deviceId: string) => {
    setSelectedMic(deviceId);
    onMicrophoneSelect(deviceId);
    setIsOpen(false);
  };

  const selectedLabel =
    microphones.find((mic) => mic.deviceId === selectedMic)?.label || placeholder;

  return (
    <div className='relative w-64 mx-auto mt-8 mb-8'>
      <button
        onClick={() => !disabled && setIsOpen(!isOpen)}
        className={`w-full px-4 py-2 border-2 transition-all text-left font-bold ${th.buttonBg} ${th.buttonBorder} ${th.buttonShadow} ${th.buttonText} ${disabled ? 'opacity-50 cursor-default' : 'cursor-pointer hover:shadow-[1px_1px_0px_0px_rgba(0,0,0,1)] active:shadow-none active:translate-x-1 active:translate-y-1'} ${isOpen ? 'shadow-none translate-x-1 translate-y-1' : ''}`}
      >
        <div className='flex items-center justify-between'>
          <span className='truncate'>{selectedLabel}</span>
          <span className={`transition-transform ${isOpen ? 'rotate-180' : ''}`}>▼</span>
        </div>
      </button>

      {isOpen && (
        <div className='absolute w-full mt-2 z-50'>
          <ul className={`${th.buttonBg} border-2 ${th.buttonBorder} ${th.buttonShadow} max-h-60 overflow-auto`}>
            {microphones.map((mic) => (
              <li
                key={mic.deviceId}
                onClick={() => handleSelect(mic.deviceId)}
                className={`px-4 py-2 cursor-pointer hover:bg-black hover:text-white transition-colors ${selectedMic === mic.deviceId ? 'bg-black text-white' : th.buttonText} border-b-2 ${th.buttonBorder} last:border-b-0`}
              >
                {mic.label}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const MicrophoneCheck = ({
  next,
  updateStore,
  animate = false,
  discardButtonText,
  content = (
    <>
      <h1 className='text-3xl mb-6 font-semibold'>Let's test your microphone!</h1>
      <p>
        In this experiment, you will need to answer some questions verbally. To make sure that we
        don't lose your input, please select your preferred microphone using the menu below...
      </p>
    </>
  ),
  recordingContent = (
    <p>
      ... and use the recording button below to make a test recording of your voice. After
      stopping the recording, you can use the play button to play back the audio.
    </p>
  ),
  playbackContent = (
    <p>
      Can you hear yourself? Great! You can continue on to the next step. <br /> If you can't hear
      your voice, try one of the other options from the list or check any physical mute switches on
      your microphone. Be sure to also check that your computer audio is turned on so you can
      actually listen back to your test recording!
    </p>
  ),
  buttonText = 'Next',
  openingButtonText = 'Initialising microphone...',
  placeholder = 'Select Microphone',
  errorContent = <p>The microphone could not be opened. Please check it and try again.</p>,
}: BaseComponentProps & {
  animate?: boolean;
  /** The button that throws a test recording away. */
  discardButtonText?: string;
  /** Shown above the microphone menu. */
  content?: ReactNode;
  /** Shown above the recording button. */
  recordingContent?: ReactNode;
  /** Shown once a test recording exists, above the button. */
  playbackContent?: ReactNode;
  buttonText?: string;
  /** The button's text while it opens the microphone. */
  openingButtonText?: string;
  /** Shown in the microphone menu until a microphone is selected. */
  placeholder?: string;
  /** Shown when the button could not open the microphone for the experiment's recordings. */
  errorContent?: ReactNode;
}) => {
  const th = t(useTheme());
  const [recordingExists, setRecordingExists] = useState(false);
  const [isRecording, setIsRecording] = useState(false);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | undefined>(undefined);
  const openMicrophone = useOpenMicrophone();
  const [opening, setOpening] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);

  // With the record setting off, there is no microphone to check, so the trial ends at once
  const microphoneOff = useMicrophoneOff();
  useEffect(() => {
    if (microphoneOff) next({});
  }, [microphoneOff, next]);

  // The button opens the microphone for the rest of the experiment, which browsers only allow in a click
  const handleNext = async () => {
    setOpening(true);
    setOpenFailed(false);
    try {
      await openMicrophone(selectedDeviceId);
      next({});
    } catch (error) {
      console.error('Opening the microphone failed:', error);
      setOpenFailed(true);
      setOpening(false);
    }
  };

  const handleMicSelect = (id: string) => {
    setSelectedDeviceId(id);
    updateStore({ __audioInputId: id });
  };

  if (microphoneOff) return null;

  return (
    <div className={`min-h-screen ${th.containerBg}`}>
      <div className={`max-w-prose mx-auto mt-20 mb-20 px-4 ${animate ? 'animate-fade-in opacity-0' : ''}`}>
        <Article>{content}</Article>
        <MicrophoneSelect onMicrophoneSelect={handleMicSelect} disabled={isRecording} placeholder={placeholder} />

        <Article>{recordingContent}</Article>

        <div className='mt-4 mb-12'>
          <Recorder
            onRecordingStart={() => setIsRecording(true)}
            handleSaveVoiceData={() => { setRecordingExists(true); setIsRecording(false); }}
            handleDiscardVoiceData={() => { setRecordingExists(false); setIsRecording(false); }}
            deviceId={selectedDeviceId}
            showPause={false}
            showDiscard={false}
            discardButtonText={discardButtonText}
          />
        </div>

        {recordingExists && (
          <div className='animate-fade-in opacity-0'>
            <Article>{playbackContent}</Article>

            {openFailed && <Article>{errorContent}</Article>}

            <div className='mt-16 flex justify-center'>
              <button onClick={handleNext} disabled={opening} className={th.button}>
                {opening ? openingButtonText : buttonText}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default defineComponent({
  name: 'MicrophoneCheck',
  component: MicrophoneCheck,
  csv: null,
  simulate: noopSimulate,
});
