import assert from 'node:assert/strict';

// Every tag touches its own pole, no two tags overlap, and no pole runs through another tag.
export function assertClean(markers, boxes, where) {
  boxes.forEach((b, i) => {
    const mk = markers[i];
    const touches = Math.abs(b.x - (mk.x - 0.5)) < 1e-6 || Math.abs(b.x + b.w - (mk.x + 0.5)) < 1e-6;
    assert.ok(touches, `${where}: tag ${i} is off its pole`);
    assert.ok(Math.abs(b.y + b.h + b.pole - mk.y) < 1e-6, `${where}: pole ${i} does not reach its tag`);
    boxes.forEach((o, k) => {
      if (k === i) return;
      if (k > i) {
        const apart = b.x + b.w <= o.x || o.x + o.w <= b.x || b.y + b.h <= o.y || o.y + o.h <= b.y;
        assert.ok(apart, `${where}: tags ${i} and ${k} overlap`);
      }
      const inX = mk.x >= o.x && mk.x <= o.x + o.w;
      const inY = Math.min(mk.y, o.y + o.h) > Math.max(b.y + b.h, o.y);
      assert.ok(!(inX && inY), `${where}: pole ${i} runs through tag ${k}`);
    });
  });
}

/** Hue in degrees and saturation 0..1 of '#RRGGBB'. */
export function hueSat(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return { h: (h * 60 + 360) % 360, s };
}

/** Every point of every layer path in an art, as [x, y]. */
export function artPoints(art) {
  const pts = [];
  for (const l of art.layers) {
    const nums = l.d.match(/-?\d+(?:\.\d+)?/g) ?? [];
    for (let k = 0; k + 1 < nums.length; k += 2) pts.push([Number(nums[k]), Number(nums[k + 1])]);
  }
  return pts;
}

/** A label's box in the 8 px font: 8 px a character by its alignment, 8 px tall around y. */
export function labelBox(t) {
  const w = t.text.length * 8;
  return { x: t.align === 'left' ? t.x : t.align === 'right' ? t.x - w : t.x - w / 2, y: t.y - 4, w, h: 8 };
}

/** True when two boxes share area; edges that touch, give or take 0.01 px, do not count. */
export const boxesMeet = (a, b) => a.x < b.x + b.w - 0.01 && b.x < a.x + a.w - 0.01 && a.y < b.y + b.h - 0.01 && b.y < a.y + a.h - 0.01;

/**
 * The art keeps to the box: every path point inside, every label `margin` px inside and clear
 * of every other label, layer names unique, paths of absolute M, L and Z only.
 */
export function assertArtInside(art, w, h, where, margin = 2) {
  for (const [x, y] of artPoints(art)) assert.ok(x >= -0.6 && x <= w + 0.6 && y >= -0.6 && y <= h + 0.6, `${where}: point ${x}, ${y}`);
  assert.equal(new Set(art.layers.map(l => l.name)).size, art.layers.length, `${where}: layer names are unique`);
  for (const l of art.layers) assert.match(l.d, /^M[-\d. LZM]+$/, `${where}: ${l.name} path`);
  const boxes = art.texts.map(labelBox);
  art.texts.forEach((t, i) => {
    const b = boxes[i];
    assert.ok(b.x >= margin - 0.01 && b.y >= margin - 0.01 && b.x + b.w <= w - margin + 0.01 && b.y + b.h <= h - margin + 0.01, `${where}: label ${t.name} "${t.text}" leaves the box`);
    for (let k = i + 1; k < boxes.length; k++) assert.ok(!boxesMeet(b, boxes[k]), `${where}: labels ${t.name} and ${art.texts[k].name} overlap`);
  });
}
