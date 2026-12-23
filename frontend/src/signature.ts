/**
 * A photo or scan of a signature, turned into ink on nothing.
 *
 * Done in the browser so what is stored is only what gets stamped: the paper
 * goes transparent (or it would cover the form's printed line), the empty
 * margin is cut off, and the picture is shrunk to what a signature box needs.
 */

const LONG_EDGE = 800;
/** Darker than the paper by this much starts to count as ink; by FULL, is. */
const START = 25;
const FULL = 85;

/** Clears the paper in place and returns where the ink is, or null if none. */
export function inkOnly(
  px: Uint8ClampedArray,
  width: number,
  height: number,
): { x: number; y: number; w: number; h: number } | null {
  const light = new Uint8ClampedArray(width * height);
  const seen = new Uint32Array(256);
  for (let i = 0; i < light.length; i++) {
    const a = px[i * 4 + 3] / 255;
    const l = 0.299 * px[i * 4] + 0.587 * px[i * 4 + 1] + 0.114 * px[i * 4 + 2];
    light[i] = l * a + 255 * (1 - a); // over white, so a cut-out PNG works too
    seen[light[i]]++;
  }
  // Paper is most of any picture of a signature, so its shade is the median.
  let paper = 0;
  for (let count = 0; paper < 255; paper++) {
    count += seen[paper];
    if (count * 2 >= light.length) break;
  }
  let [x1, y1, x2, y2] = [width, height, -1, -1];
  for (let i = 0; i < light.length; i++) {
    const ink = Math.min(1, Math.max(0, (paper - light[i] - START) / (FULL - START)));
    px[i * 4 + 3] = Math.round(ink * 255);
    if (ink < 0.3) continue;
    const x = i % width;
    const y = (i - x) / width;
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x);
    y2 = Math.max(y2, y);
  }
  return x2 < 0 ? null : { x: x1, y: y1, w: x2 - x1 + 1, h: y2 - y1 + 1 };
}

/** The file as a base64 PNG with no data: prefix. Throws a message to show. */
export async function readSignature(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("That picture could not be opened. Use a PNG or JPG."));
      image.src = url;
    });
    const scale = Math.min(1, LONG_EDGE / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const c = canvas.getContext("2d")!;
    c.drawImage(image, 0, 0, canvas.width, canvas.height);
    const pixels = c.getImageData(0, 0, canvas.width, canvas.height);
    const ink = inkOnly(pixels.data, canvas.width, canvas.height);
    if (!ink) throw new Error("No signature found in that picture. Use dark ink on white paper.");
    canvas.width = ink.w;
    canvas.height = ink.h;
    c.putImageData(pixels, -ink.x, -ink.y);
    return canvas.toDataURL("image/png").split(",")[1];
  } finally {
    URL.revokeObjectURL(url);
  }
}
