// SVG -> PNG with resvg (WebAssembly), using the fonts bundled in fonts/ (SIL Open Font License).
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import wasm from '@resvg/resvg-wasm/index_bg.wasm';
import regular from '../fonts/dm-sans-400.ttf';
import semibold from '../fonts/dm-sans-600.ttf';

let ready;
export async function renderPng(svg) {
  ready ??= initWasm(wasm);
  await ready;
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: 1600 }, font: { fontBuffers: [new Uint8Array(regular), new Uint8Array(semibold)], loadSystemFonts: false, defaultFontFamily: 'DM Sans 9pt' } });
  return resvg.render().asPng();
}
