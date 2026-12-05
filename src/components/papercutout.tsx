import { useEffect, useId, useState } from 'react';

const paper = { color: '#f4f1ea', border: 12, roughness: 18, jaggedness: 0.04, ignoredSpeckRadius: 1 };
const softShadow = { opacity: 0.55, blur: 6, x: 5, y: 9 };
const hardShadow = { x: 4, y: 4 };
const outlineWidth = 2;
const wobbleRange = { maxTiltDegrees: 3, minHoldMs: 2000, maxHoldMs: 5000 };

/** An image on a piece of paper torn out around it, with a shadow. Each image gets its own tear, the same at every visit. */
export function PaperCutout({
  src,
  alt,
  className,
  variant = 'outlined',
  wobble = false,
}: {
  src: string;
  alt: string;
  className?: string;
  /** 'soft': a blurred shadow; 'hard': a solid black one; 'outlined': also a black outline around the paper */
  variant?: 'soft' | 'hard' | 'outlined';
  wobble?: boolean;
}) {
  const filterId = useId();
  // simple string hash to generate seed
  const seed = [...src].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 9973, 7);
  const [angle, setAngle] = useState(0);

  useEffect(() => {
    if (!wobble || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let timer: ReturnType<typeof setTimeout>;
    const snap = () => {
      setAngle((Math.random() * 2 - 1) * wobbleRange.maxTiltDegrees);
      timer = setTimeout(snap, wobbleRange.minHoldMs + Math.random() * (wobbleRange.maxHoldMs - wobbleRange.minHoldMs));
    };
    snap();
    return () => clearTimeout(timer);
  }, [wobble]);

  return (
    <>
      <svg aria-hidden='true' style={{ position: 'absolute', width: 0, height: 0 }}>
        <filter id={filterId} x='-40%' y='-40%' width='180%' height='180%' colorInterpolationFilters='sRGB'>
          <feGaussianBlur in='SourceAlpha' stdDeviation={paper.ignoredSpeckRadius} />
          <feComponentTransfer>
            <feFuncA type='discrete' tableValues='0 1' />
          </feComponentTransfer>
          <feMorphology operator='dilate' radius={paper.border} result='grown' />
          <feTurbulence
            type='fractalNoise'
            baseFrequency={paper.jaggedness}
            numOctaves={3}
            seed={seed}
            result='noise'
          />
          <feDisplacementMap
            in='grown'
            in2='noise'
            scale={paper.roughness}
            xChannelSelector='R'
            yChannelSelector='G'
            result='torn'
          />
          <feFlood floodColor={paper.color} />
          <feComposite in2='torn' operator='in' result='paper' />

          {variant === 'soft' && (
            <>
              <feGaussianBlur in='torn' stdDeviation={softShadow.blur} />
              <feOffset dx={softShadow.x} dy={softShadow.y} />
              <feComponentTransfer result='shadow'>
                <feFuncA type='linear' slope={softShadow.opacity} />
              </feComponentTransfer>
            </>
          )}
          {variant === 'hard' && <feOffset in='torn' dx={hardShadow.x} dy={hardShadow.y} result='shadow' />}
          {variant === 'outlined' && (
            <>
              <feMorphology in='torn' operator='dilate' radius={outlineWidth} result='outline' />
              <feOffset in='outline' dx={hardShadow.x} dy={hardShadow.y} result='shadow' />
            </>
          )}

          <feMerge>
            <feMergeNode in='shadow' />
            {variant === 'outlined' && <feMergeNode in='outline' />}
            <feMergeNode in='paper' />
            <feMergeNode in='SourceGraphic' />
          </feMerge>
        </filter>
      </svg>
      <img
        src={src}
        alt={alt}
        className={className}
        style={{
          display: 'block',
          filter: `url(#${filterId})`,
          transform: `rotate(${angle}deg)`,
          willChange: wobble ? 'transform' : undefined,
        }}
      />
    </>
  );
}
