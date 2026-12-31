// Finds QR codes with ZXing. The caller must have pointed ZXing at its WebAssembly file first.
import { readBarcodes } from "zxing-wasm/reader";

/** QR codes in a greyscale image: [{ text, position }]. */
export async function readQR(grey, width, height) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < grey.length; i++) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = grey[i], (data[i * 4 + 3] = 255);
  const found = await readBarcodes({ data, width, height }, { formats: ["QRCode"], tryHarder: true, maxNumberOfSymbols: 8 });
  return found.filter((r) => r.isValid);
}
