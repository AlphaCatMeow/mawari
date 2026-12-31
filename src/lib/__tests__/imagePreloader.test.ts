import { describe, expect, it, vi } from 'vitest';
import { preloadImageFrames } from '../imagePreloader';

function makeImage(options: { error?: boolean; decodeError?: boolean } = {}) {
  const img: any = {
    onload: null,
    onerror: null,
    decode: vi.fn(async () => {
      if (options.decodeError) throw new Error('decode warning');
    }),
  };
  Object.defineProperty(img, 'src', {
    configurable: true,
    get() {
      return this._src;
    },
    set(value: string) {
      this._src = value;
      queueMicrotask(() => {
        if (options.error) img.onerror?.(new Event('error'));
        else img.onload?.(new Event('load'));
      });
    },
  });
  return img as HTMLImageElement;
}

describe('preloadImageFrames', () => {
  it('downloads and decodes every frame before resolving usable image instances', async () => {
    const created: any[] = [];
    const images = await preloadImageFrames(['frame-0', 'frame-1', 'frame-2'], () => {
      const img = makeImage();
      created.push(img);
      return img;
    });

    expect(created.map((img) => img._src)).toEqual(['frame-0', 'frame-1', 'frame-2']);
    expect(created.every((img) => img.decode.mock.calls.length === 1)).toBe(true);
    expect(images).toEqual(created);
  });

  it('keeps failed frames null without rejecting the remaining preview', async () => {
    const images = await preloadImageFrames(['good-0', 'bad-1', 'good-2'], () =>
      makeImage({ error: false })
    );
    expect(images.every(Boolean)).toBe(true);

    let index = 0;
    const withFailure = await preloadImageFrames(['good-0', 'bad-1'], () =>
      makeImage({ error: index++ === 1 })
    );
    expect(withFailure[0]).not.toBeNull();
    expect(withFailure[1]).toBeNull();
  });

  it('treats decode warnings as non-fatal after a successful image load', async () => {
    const images = await preloadImageFrames(['frame-0'], () =>
      makeImage({ decodeError: true })
    );
    expect(images[0]).not.toBeNull();
  });
});
