import { assert, assertEquals } from '@std/assert';

const css = new URL('../web/src/ui/tokens.css', import.meta.url);
const foregroundsByBackground = {
  '--bg-surface': [
    '--fg-primary',
    '--fg-secondary',
    '--fg-connected',
    '--fg-warning',
    '--fg-selected',
    '--fg-applied',
    '--bg-action',
    '--bg-danger',
  ],
  '--bg-rail': [
    '--fg-primary',
    '--fg-secondary',
    '--fg-connected',
    '--fg-warning',
    '--fg-applied',
    '--fg-selected',
    '--bg-danger',
  ],
  '--bg-selected': [
    '--fg-primary',
    '--fg-secondary',
    '--fg-connected',
    '--fg-warning',
    '--fg-selected',
  ],
  '--bg-action': ['--fg-action'],
  '--bg-night': ['--fg-night', '--fg-live'],
  '--bg-warning': [
    '--fg-primary',
    '--fg-secondary',
    '--fg-warning',
    '--fg-selected',
    '--bg-action',
  ],
  '--bg-warning-pill': ['--fg-warning'],
  '--bg-danger': ['--fg-danger'],
};

function luminance(color: string): number {
  const channels = color.match(/[\da-f]{2}/gi)!.map(function channel(hex) {
    const srgb = Number.parseInt(hex, 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

Deno.test('each Admin UI text token pairing meets WCAG AA contrast', async () => {
  const source = await Deno.readTextFile(css);
  const tokens = new Map(
    [...source.matchAll(/(--(?:fg|bg)-[\w-]+):\s*(#[\da-f]{6})\s*;/gi)]
      .map(([, name, color]) => [name, color]),
  );
  const used = new Set<string>();
  for (
    const [background, foregrounds] of Object.entries(foregroundsByBackground)
  ) {
    const bg = tokens.get(background);
    assert(bg, `Missing ${background}`);
    used.add(background);
    for (const foreground of foregrounds) {
      const fg = tokens.get(foreground);
      assert(fg, `Missing ${foreground}`);
      used.add(foreground);
      const a = luminance(bg), b = luminance(fg);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert(
        ratio >= 4.5,
        `${foreground} on ${background}: ${ratio.toFixed(2)}:1`,
      );
    }
  }
  const declared = [...source.matchAll(/(--(?:fg|bg)-[\w-]+)\s*:/g)].map((
    [, key],
  ) => key);
  assertEquals(declared.sort(), [...used].sort());
});
