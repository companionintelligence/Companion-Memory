/** Supply the layout dimensions that jsdom cannot calculate for Recharts. */
export function mockChartLayout(width: number, height: number): () => void {
  const prototype = HTMLElement.prototype;
  const names = ['getBoundingClientRect', 'clientWidth', 'clientHeight'] as const;
  const originals = names.map((name) => Object.getOwnPropertyDescriptor(prototype, name));

  Object.defineProperties(prototype, {
    getBoundingClientRect: {
      configurable: true,
      value: () => ({
        width,
        height,
        top: 0,
        left: 0,
        bottom: height,
        right: width,
        x: 0,
        y: 0,
        toJSON() {},
      }),
    },
    clientWidth: { configurable: true, get: () => width },
    clientHeight: { configurable: true, get: () => height },
  });

  return () => {
    names.forEach((name, index) => {
      const original = originals[index];
      if (original) {
        Object.defineProperty(prototype, name, original);
      } else {
        Reflect.deleteProperty(prototype, name);
      }
    });
  };
}
