import { afterEach, describe, expect, test } from 'bun:test';
import { isFullscreen } from '../src/utils/fullscreen';

const original = { window: globalThis.window, document: globalThis.document };

function setBrowser(fullscreenElement: object | null, outer: [number, number], inner: [number, number]) {
  (globalThis as any).document = { fullscreenElement };
  (globalThis as any).window = { outerWidth: outer[0], outerHeight: outer[1], innerWidth: inner[0], innerHeight: inner[1] };
}

afterEach(() => Object.assign(globalThis, original));

describe('isFullscreen', () => {
  test('is true in fullscreen, also with browser zoom', () => {
    setBrowser({}, [1920, 1080], [1920, 1080]);
    expect(isFullscreen()).toBe(true);
    // 125% zoom on a Windows laptop at 125% display scaling
    setBrowser({}, [1536, 864], [1229, 691]);
    expect(isFullscreen()).toBe(true);
  });

  test('is false when a toolbar shows even though the browser still reports fullscreen', () => {
    setBrowser({}, [1440, 900], [1440, 813]);
    expect(isFullscreen()).toBe(false);
    setBrowser({}, [1440, 900], [1152, 650]);
    expect(isFullscreen()).toBe(false);
  });

  test('is false when the browser reports no fullscreen', () => {
    setBrowser(null, [1920, 1080], [1920, 1080]);
    expect(isFullscreen()).toBe(false);
  });
});
