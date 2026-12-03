import { useEffect, useReducer } from 'react';
import type { BaseComponentProps } from '../core/component';
import { defineComponent } from '../core/component';
import { t, useTheme } from '../runner/theme';
import { now } from '../utils/time';
import { Article } from './article';

/** How long the participant waited for the images, and those that failed to load. A trial that does not block records nothing. */
export type PreloadResult = { waitedMs?: number; failedImages?: string[] };

// Every image a Preload has started, by address. The elements are kept for the whole session, so the
// browser keeps their images, and an <img> with the same address shows its image without asking the server.
const started = new Map<string, Promise<boolean>>();
const elements: HTMLImageElement[] = [];
// The images that have loaded, or failed to
const settled = new Set<string>();

function load(src: string) {
  let loaded = started.get(src);
  if (!loaded) {
    const image = new Image();
    image.src = src;
    elements.push(image);
    loaded = image
      .decode()
      .then(
        () => true,
        () => false,
      )
      .finally(() => settled.add(src));
    started.set(src, loaded);
  }
  return loaded;
}

function Preload({
  images,
  blocking = true,
  next,
}: {
  /** Their addresses, such as '/assets/cauldron.png' for public/assets/cauldron.png */
  images: string[];
  /** Whether the trial waits for the images; one that does not starts loading them and ends at once. */
  blocking?: boolean;
} & BaseComponentProps<PreloadResult>) {
  const th = t(useTheme());
  const [, countLoaded] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    const loads = images.map(load);
    if (!blocking) {
      next({});
      return;
    }
    const start = now();
    for (const loaded of loads) loaded.then(countLoaded);
    Promise.all(loads).then((results) =>
      next({ waitedMs: now() - start, failedImages: images.filter((_, i) => !results[i]) }),
    );
  }, [images, blocking, next]);

  const ready = images.filter((src) => settled.has(src)).length;
  if (!blocking || ready === images.length) return null;
  return (
    <div className={`min-h-screen ${th.containerBg}`}>
      <div className='max-w-prose mx-auto mt-20 mb-20 px-4'>
        <Article>
          <p>
            Loading… {ready} of {images.length}
          </p>
        </Article>
      </div>
    </div>
  );
}

export default defineComponent({
  name: 'Preload',
  component: Preload,
  session: true,
  simulate: ({ props }) => ({ recorded: props.blocking === false ? {} : { waitedMs: 0, failedImages: [] } }),
});
