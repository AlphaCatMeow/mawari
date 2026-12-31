/**
 * Download and decode every frame before enabling high-frequency image scrubbing.
 * Failed frames stay null so one bad URL does not reject the whole preview.
 */
export async function preloadImageFrames(
  sources: string[],
  createImage: () => HTMLImageElement = () => new Image()
): Promise<Array<HTMLImageElement | null>> {
  return Promise.all(
    sources.map(
      (src, index) =>
        new Promise<HTMLImageElement | null>((resolve) => {
          if (!src) {
            resolve(null);
            return;
          }

          const img = createImage();
          let settled = false;
          const finish = (loaded: boolean) => {
            if (settled) return;
            settled = true;
            img.onload = null;
            img.onerror = null;
            resolve(loaded ? img : null);
          };

          img.onload = () => {
            void (async () => {
              try {
                await img.decode?.();
              } catch {
                // onload already means the image is usable; decode warnings are non-fatal.
              }
              finish(true);
            })();
          };
          img.onerror = () => finish(false);
          img.crossOrigin = 'anonymous';
          img.decoding = 'async';
          if (index === 0) {
            (img as HTMLImageElement & { fetchPriority?: string }).fetchPriority = 'high';
          }
          try {
            img.src = src;
          } catch {
            finish(false);
          }
        })
    )
  );
}
