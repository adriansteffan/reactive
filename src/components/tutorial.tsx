import { useState, useRef, useEffect, useCallback, useContext, createContext, ReactNode } from 'react';
import { motion, AnimatePresence, LayoutGroup } from 'motion/react';
import { BaseComponentProps, defineComponent } from '../core/component';
import { hoverArea, useTheme, t } from '../runner/theme';
import { type ResponseKey, responseKey } from '../utils/keys';

interface TutorialSlideContextValue {
  setCanProgress: (canProgress: boolean) => void;
  autoAdvance: (delayMs?: number) => void;
  setSlideData: (data: Record<string, unknown>) => void;
}

const TutorialSlideContext = createContext<TutorialSlideContextValue>({
  setCanProgress: () => {},
  autoAdvance: () => {},
  setSlideData: () => {},
});

/**
 * Hook for interactive slide components.
 * Call with `{ locked: true }` to start with the next button disabled.
 * Then call `unlock()` when the interaction is complete.
 * Call `unlock({ autoAdvanceMs: 1000 })` to auto-advance after a delay.
 */
export const useTutorialSlide = ({ locked = false } = {}) => {
  const ctx = useContext(TutorialSlideContext);
  const initialized = useRef(false);
  if (!initialized.current && locked) {
    initialized.current = true;
    ctx.setCanProgress(false);
  }
  return {
    setData: ctx.setSlideData,
    unlock: ({ autoAdvanceMs }: { autoAdvanceMs?: number } = {}) => {
      ctx.setCanProgress(true);
      if (autoAdvanceMs !== undefined) ctx.autoAdvance(autoAdvanceMs);
    },
  };
};

/** A slide of text aligned left under an optional figure, which is centred */
export const FigureSlide = ({ figure, children }: { figure?: ReactNode; children: ReactNode }) => (
  <div className='flex max-w-[50rem] flex-col items-center gap-14 px-6 text-xl'>
    {figure}
    <div className='flex flex-col gap-8 self-stretch'>{children}</div>
  </div>
);

export interface TutorialProps
  extends BaseComponentProps<{ slides: Record<number, Record<string, unknown>> }> {
  slides: ReactNode[];
  /** Fade duration in milliseconds (default: 300) */
  fadeDurationMs?: number;
  /** The button on the last slide, which ends the screen. */
  buttonText?: string;
  className?: string;
  containerClass?: string;
  /** Key to go forward, a letter in either case (default: 'ArrowRight', set to false to disable) */
  nextKey?: ResponseKey | false;
  /** Key to go back, a letter in either case (default: 'ArrowLeft', set to false to disable) */
  backKey?: ResponseKey | false;
  /** Slide-down + fade-in entrance animation (default: false) */
  animate?: boolean;
}

const TutorialComponent = ({
  next,
  slides,
  fadeDurationMs = 300,
  buttonText = 'Start',
  className = '',
  containerClass,
  animate = false,
  nextKey = 'ArrowRight',
  backKey = 'ArrowLeft',
}: TutorialProps) => {
  const th = t(useTheme());

  const navButton = `px-4 py-3 border-2 font-bold text-lg rounded-xl transition-all duration-100 outline-none focus:outline-none focus:ring-0 ${th.buttonBg} ${th.buttonText} ${th.buttonBorder} ${th.buttonShadow} cursor-pointer hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-none ${hoverArea}`;

  const [page, setPage] = useState(0);
  const [progressMap, setProgressMap] = useState<Record<number, boolean>>({});
  const autoAdvanceTimer = useRef<ReturnType<typeof setTimeout>>();
  const dataMap = useRef<Record<number, Record<string, unknown>>>({});

  const canProgress = progressMap[page] !== false;

  const prevCanProgress = useRef(canProgress);
  const [pulse, setPulse] = useState(false);
  useEffect(() => {
    if (canProgress && !prevCanProgress.current) {
      setPulse(true);
      const timer = setTimeout(() => setPulse(false), 300);
      return () => clearTimeout(timer);
    }
    prevCanProgress.current = canProgress;
  }, [canProgress]);

  const handleSetCanProgress = useCallback(
    (value: boolean) => {
      setProgressMap((prev) => ({ ...prev, [page]: value }));
    },
    [page],
  );

  const handleSetSlideData = useCallback(
    (data: Record<string, unknown>) => {
      dataMap.current[page] = { ...dataMap.current[page], ...data };
    },
    [page],
  );

  const goNext = useCallback(() => {
    if (page === slides.length - 1) next({ slides: dataMap.current });
    else setPage((p) => p + 1);
  }, [page, slides.length, next]);

  const goNextIfCan = useCallback(() => {
    if (!canProgress) return;
    goNext();
  }, [canProgress, goNext]);

  const handleAutoAdvance = useCallback(
    (delayMs = 0) => {
      if (autoAdvanceTimer.current) clearTimeout(autoAdvanceTimer.current);
      autoAdvanceTimer.current = setTimeout(() => goNext(), delayMs);
    },
    [goNext],
  );

  useEffect(() => () => { if (autoAdvanceTimer.current) clearTimeout(autoAdvanceTimer.current); }, []);

  const goBack = useCallback(() => {
    if (page > 0) setPage((p) => p - 1);
  }, [page]);

  useEffect(() => {
    if (nextKey === false && backKey === false) return;
    const onKey = (e: KeyboardEvent) => {
      if (nextKey && responseKey([nextKey], e.key)) { e.preventDefault(); goNextIfCan(); }
      if (backKey && responseKey([backKey], e.key)) { e.preventDefault(); goBack(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nextKey, backKey, goNextIfCan, goBack]);

  return (
    <LayoutGroup>
      <div
        className={`${containerClass ?? th.containerBg} ${th.text} ${animate ? 'animate-slide-down opacity-0' : ''}`}
        style={{
          width: '100vw',
          height: '100vh',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div className={className} style={{ flex: 1, position: 'relative' }}>
          <AnimatePresence mode='popLayout'>
            <motion.div
              key={page}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: fadeDurationMs / 1000 }}
              style={{
                position: 'absolute',
                inset: 0,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <TutorialSlideContext.Provider value={{ setCanProgress: handleSetCanProgress, autoAdvance: handleAutoAdvance, setSlideData: handleSetSlideData }}>
                {slides[page]}
              </TutorialSlideContext.Provider>
            </motion.div>
          </AnimatePresence>
        </div>

        <div
          style={{
            padding: '1.5rem 1.5rem 3rem',
            display: 'grid',
            gridTemplateColumns: '1fr auto 1fr',
            alignItems: 'center',
          }}
        >
          <div style={{ justifySelf: 'end', marginRight: '1rem' }}>
            <button
              onClick={goBack}
              className={navButton}
              tabIndex={-1}
              onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') e.preventDefault(); }}
              style={{ visibility: page > 0 ? 'visible' : 'hidden' }}
            >
              ←
            </button>
          </div>

          <div style={{ display: 'flex', gap: 6 }}>
            {slides.map((_, i) => (
              <div
                key={i}
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  backgroundColor: i === page ? th.dotActive : th.dotInactive,
                  transition: 'background-color 0.2s',
                }}
              />
            ))}
          </div>

          <div style={{ justifySelf: 'start', marginLeft: '1rem' }}>
            <motion.button
              onClick={goNextIfCan}
              tabIndex={-1}
              onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') e.preventDefault(); }}
              animate={{ scale: pulse ? 1.2 : 1 }}
              transition={{ type: 'spring', stiffness: 500, damping: 15 }}
              className={`${navButton} ${canProgress ? '' : 'opacity-50 pointer-events-none'} ${page === slides.length - 1 ? 'px-8' : ''}`}
            >
              {page === slides.length - 1 ? buttonText : '→'}
            </motion.button>
          </div>
        </div>
      </div>
    </LayoutGroup>
  );
};

export const Tutorial = defineComponent({
  name: 'Tutorial',
  component: TutorialComponent,
  csv: null,
  simulate: async ({ props, simulators, participant }) => {
    const slideData: Record<number, Record<string, unknown>> = {};
    let totalDuration = 0;
    for (let i = 0; i < (props.slides?.length ?? 0); i++) {
      const result = await simulators.respondToSlide({ stimulus: { slide: props.slides[i], slideIndex: i }, participant });
      participant = result.participant ?? participant;
      slideData[i] = result.response.data;
      totalDuration += result.response.durationMs;
    }
    return { recorded: { slides: slideData }, participant, durationMs: totalDuration };
  },
  defaultSimulators: {
    respondToSlide: () => ({ response: { data: {}, durationMs: 500 } }),
  },
});
