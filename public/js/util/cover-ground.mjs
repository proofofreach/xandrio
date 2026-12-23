// A page colour taken from a book cover, a little more vivid than the cover
// itself up to a limit. Both schemes use a strong colour under white text: a
// light page pale enough for black text turns every cover into a pastel. The
// light scheme's page is brighter, and in both a pale cover gives a brighter
// page than a dark one, so two books that share a hue still differ. Pure: the
// caller supplies pixels.
//
// Readability wins. The page darkens until body text has 7:1 and secondary
// text 4.5:1 (the player's text colours on a coloured page, player.css).

const BODY = [255, 255, 255];
const SECONDARY_SHARE = 0.78;
const SCHEMES = {
  dark: { darkest: 0.25, lightest: 0.38, maxChroma: 0.13 },
  light: { darkest: 0.38, lightest: 0.52, maxChroma: 0.155 }
};
const VIVID = 1.5;
const HUE_BINS = 36;
// Below this the cover is effectively grey, and grey is what neutral gives.
const MIN_CHROMA = 0.03;
const MIN_COLOURED_SHARE = 0.04;
// Cream and off-white are the paper of a cover, not its colour.
const PAPER_LIGHTNESS = 0.86;
const PAPER_CHROMA = 0.08;

const toLinear = value => {
  const channel = value / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
};
const fromLinear = value => {
  const channel = Math.max(0, Math.min(1, value));
  return Math.round(255 * (channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055));
};

function toOklab([red, green, blue]) {
  const r = toLinear(red), g = toLinear(green), b = toLinear(blue);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  ];
}

function linearFromOklab([lightness, a, b]) {
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ];
}

// The colour a screen can show with this lightness and hue. Chroma gives way:
// clipping each channel instead turned burnt orange into plain red.
function fromOklab([lightness, a, b]) {
  let linear;
  for (let chroma = 1; chroma >= 0; chroma -= 0.02) {
    linear = linearFromOklab([lightness, a * chroma, b * chroma]);
    if (linear.every(channel => channel >= -0.0005 && channel <= 1.0005)) break;
  }
  return linear.map(fromLinear);
}

const luminance = rgb => {
  const [r, g, b] = rgb.map(toLinear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

export function contrastRatio(first, second) {
  const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

// White tinted with the page, as --text-secondary mixes it in player.css.
export function secondaryOn(rgb) {
  const [lightness, a, b] = toOklab(rgb);
  const page = 1 - SECONDARY_SHARE;
  return fromOklab([SECONDARY_SHARE + lightness * page, a * page, b * page]);
}

// Skin, wood, gilt and old paper put orange and yellow on most covers, and
// yellow turns to olive on a dark page. Warm hues lead only when they clearly
// outweigh the rest; otherwise the cover's other colour tells it apart.
const hueWeight = turn => {
  const degrees = turn * 360;
  if (degrees > 75 && degrees < 125) return 0.5;
  return degrees > 25 && degrees <= 75 ? 0.6 : 1;
};

// The hue covering the most colour on the cover, not the average of all of
// them: averaging a blue and an orange gives a brown that is on neither.
function leadingColour(pixels) {
  const bins = Array.from({ length: HUE_BINS }, () => ({ weight: 0, lightness: 0, a: 0, b: 0 }));
  let counted = 0;
  let coloured = 0;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    counted += 1;
    const [lightness, a, b] = toOklab([pixels[i], pixels[i + 1], pixels[i + 2]]);
    const chroma = Math.hypot(a, b);
    if (chroma < (lightness > PAPER_LIGHTNESS ? PAPER_CHROMA : MIN_CHROMA)) continue;
    coloured += 1;
    const turn = (Math.atan2(b, a) / (2 * Math.PI) + 1) % 1;
    const bin = bins[Math.min(HUE_BINS - 1, Math.floor(turn * HUE_BINS))];
    const weight = chroma * hueWeight(turn);
    bin.weight += weight;
    bin.lightness += lightness * weight;
    bin.a += a * weight;
    bin.b += b * weight;
  }
  if (!counted || coloured / counted < MIN_COLOURED_SHARE) return null;
  // Neighbouring bins count together, so a hue on a boundary is not split.
  let best = null;
  bins.forEach((bin, index) => {
    const group = [bins[(index + HUE_BINS - 1) % HUE_BINS], bin, bins[(index + 1) % HUE_BINS]];
    const sum = key => group.reduce((total, item) => total + item[key], 0);
    const weight = sum('weight');
    if (best && weight <= best.weight) return;
    best = { weight, lightness: sum('lightness') / weight, a: sum('a') / weight, b: sum('b') / weight };
  });
  return best;
}

/**
 * @param {ArrayLike<number>} pixels RGBA bytes of a small copy of the cover
 * @returns {{dark: number[], light: number[]}|null} RGB page colours
 */
export function coverGround(pixels) {
  const colour = leadingColour(pixels);
  if (!colour) return null;
  const chroma = Math.hypot(colour.a, colour.b);
  // Where the cover's colour stands between a dark one and a light one.
  const position = Math.max(0, Math.min(1, (colour.lightness - 0.3) / 0.4));
  const ground = {};
  for (const [name, scheme] of Object.entries(SCHEMES)) {
    const scale = Math.min(scheme.maxChroma, chroma * VIVID) / chroma;
    let lightness = scheme.darkest + (scheme.lightest - scheme.darkest) * position;
    let rgb;
    do {
      rgb = fromOklab([lightness, colour.a * scale, colour.b * scale]);
      lightness -= 0.01;
    } while (lightness > 0.1 &&
      (contrastRatio(rgb, BODY) < 7 || contrastRatio(rgb, secondaryOn(rgb)) < 4.5));
    ground[name] = rgb;
  }
  return ground;
}
