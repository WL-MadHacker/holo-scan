# Holo-Scan 2.1

Holo-Scan turns a table into an animated instrument. A timestamp, a host name, and a CPU reading become a ridge for each server. Give it latitude, longitude, and a price, and the same TypeScript engine builds a contour map. I built Holo-Scan to explore how much of the visual design a table's columns can tell us. [Brenden Dearie · project case study](https://card.waylucid.com/work/holo-scan/)

## Try the demo

[Open the interactive demo](https://wl-madhacker.github.io/holo-scan/dist/holo-scan-demo.html) in your browser. To use it offline, [download the standalone HTML](https://github.com/WL-MadHacker/holo-scan/releases/download/v2.1.0/holo-scan-demo.html) or open [dist/holo-scan-demo.html](dist/holo-scan-demo.html) from a local checkout. The file includes the renderer and all three synthetic datasets.

Select **Telemetry** to see CPU load across 16 hosts over 48 hours. Switch to **Listings** to see how geographic coordinates change the recommended view. Drop in a CSV or TSV to try your own data. The demo processes files on your device.

## Run the project

Use Node.js 22.13 or later. This release was tested with Node.js 22.14. The browser demo, build, and test suite use no runtime packages. The development dependencies provide TypeScript checking and linting.

```sh
npm ci
npm test
npm run check
npm run build
```

The build produces the standalone HTML demo, a browser script, and an ES module in `dist/`. It also exercises all 13 presets and converts the views from each sample table to SVG.

## Read the implementation

- [Table mapper](src/auto.ts) parses cells, profiles columns, picks a measure, and ranks candidate views. Its result includes the column profiles and the reasons behind the mapping.
- [Rendering entry points](src/scan.ts) share geometry across terrain, contour, bar, radar, and volume views. [The canvas renderer](src/scan-canvas.ts) animates the output. `scanToSVG` exports a static drawing.
- [Mapper tests](test/auto.test.mjs) check the output of the same tables you can open in the demo. For telemetry, the tests check that CPU is the chosen measure and that the resulting grid has 16 host rows and 48 hourly bins.
- [Sample generator](tools/make-samples.mjs) reproduces the listings, sales, and server datasets from fixed seeds.
