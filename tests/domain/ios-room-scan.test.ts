import assert from 'node:assert/strict';
import test from 'node:test';
import {
  roomMaterialsForLook,
  roomScanEstimate,
  roomScanGeometry,
  type RoomEstimateInput,
} from '../../apps/ios/room-scan.js';

function wall(x: number, z: number, dx: number, dz: number, length: number) {
  return {
    identifier: `wall-${x}-${z}`,
    dimensions: [length, 2.44, 0],
    transform: [dx, 0, dz, 0, 0, 1, 0, 0, -dz, 0, dx, 0, x, 0, z, 1],
  };
}

const walls = [
  wall(0, -1.5, 1, 0, 4),
  wall(0, 1.5, 1, 0, 4),
  wall(-2, 0, 0, 1, 3),
  wall(2, 0, 0, 1, 3),
];

test('the native drawing retains the shared boundaries and refuses a floor fill for a broken outline', () => {
  const valid = roomScanGeometry({ walls });
  assert.equal(valid.outline?.length, 4);
  assert.equal(valid.summary.floorAreaM2, 12);
  assert.equal(valid.summary.perimeterM, 14);
  assert.equal(valid.summary.ceilingHeightM, 2.44);
  const incomplete = roomScanGeometry({ walls: walls.slice(0, 3) });
  assert.equal(incomplete.walls.length, 3);
  assert.equal(incomplete.summary.floorAreaM2, null);
  assert.equal(incomplete.outline, null);
});

const quote = (product: string, coverage: string, price: string) => ({
  product,
  coverage,
  price,
  supplier: 'Synthetic supplier',
  observedOn: '2026-11-30',
});
const example: RoomEstimateInput = {
  scan: { floorAreaM2: null, perimeterM: null, ceilingHeightM: null },
  checks: { area: '120', perimeter: '44', height: '8' },
  paint: quote('Paint A', '400', '30'),
  flooring: quote('Floor A', '20', '40'),
  floorAllowance: '10',
};

test('each look prices the same measured room with its own pack sizes and prices', () => {
  const a = roomScanEstimate(example);
  const b = roomScanEstimate({
    ...example,
    paint: quote('Paint B', '350', '35'),
    flooring: quote('Floor B', '24', '48'),
  });
  assert.deepEqual(
    a.lines.map(({ quantity, packs }) => [quantity, packs]),
    [
      [774.4, 2],
      [132, 7],
    ],
  );
  assert.deepEqual(
    b.lines.map(({ packs }) => packs),
    [3, 6],
  );
  assert.equal(a.subtotalMinor, 34_000);
  assert.equal(b.subtotalMinor, 39_300);
  assert.equal(a.lines[0].observedOn, '2026-11-30');
  assert.equal(example.paint.product, 'Paint A');
});

test('missing measurements, missing prices, and quotes from changed finishes are visibly incomplete', () => {
  const unpriced = roomScanEstimate({
    ...example,
    scan: roomScanGeometry({ walls: walls.slice(0, 3) }).summary,
    checks: { area: '', perimeter: '', height: '' },
  });
  assert.equal(unpriced.subtotalMinor, null);
  assert.deepEqual(
    unpriced.lines.map(({ reason }) => reason),
    ['Needs room measurements.', 'Needs room measurements.'],
  );
  const ready = roomScanEstimate({
    ...example,
    floorAllowance: '',
    paint: { ...example.paint, needsReview: true },
    flooring: { ...example.flooring, price: '' },
  });
  assert.equal(ready.subtotalMinor, null);
  assert.equal(ready.lines[0].reason, 'Confirm the price for the changed finish.');
  assert.equal(ready.lines[1].reason, 'Enter the price per pack.');
  assert.equal(ready.lines[1].quantity, 120);
  assert.match(ready.lines[1].basis, /Before cuts and waste/);
});

test('the local buy list returns dated product variants with pack rounding for the selected look', () => {
  const list = roomMaterialsForLook({
    ...example,
    paintTone: 'alabaster',
    floorStyle: 'white-oak',
    floorType: 'engineered-hardwood',
  });
  assert.equal(list.paint.quantity, 774.4);
  const paint = list.paint.options.find((offer) => offer.id === list.paint.proposedOfferId)!;
  assert.equal(paint.sku, '206755817');
  assert.equal(paint.packs, 2);
  assert.equal(paint.lineTotalMinor, 5196);
  assert.equal(paint.observedAt, '2026-10-30');
  assert.equal(paint.url, 'https://www.homedepot.com/p/206755817');
  assert.ok(list.paint.options.every((offer) => offer.sku !== 'N522'));
  assert.equal(list.floor.quantity, 132);
  const floor = list.floor.options.find((offer) => offer.id === list.floor.proposedOfferId)!;
  assert.equal(floor.sku, '336715495');
  assert.equal(floor.packs, 7);
  assert.equal(floor.lineTotalMinor, 63_707);
  assert.ok(list.floor.options.every((offer) => offer.category === 'engineered-hardwood'));
});

test('unmatched colors and missing dimensions require review, and known seller minimums are priced', () => {
  const look = { paintTone: 'sage', floorStyle: 'walnut', floorType: 'vinyl-plank' } as const;
  const catalog = roomMaterialsForLook({ ...example, ...look });
  assert.equal(catalog.paint.proposedOfferId, null);
  assert.equal(catalog.floor.proposedOfferId, null);
  const shaw = catalog.floor.options.find((offer) => offer.sku === '1020V-01005')!;
  assert.equal(shaw.minimum, 250);
  assert.equal(shaw.packs, 14);
  assert.equal(shaw.lineTotalMinor, 153_286);
  assert.ok(catalog.floor.options.every((offer) => offer.sku !== 'VV457-02909'));
  const incomplete = roomMaterialsForLook({
    ...example,
    ...look,
    checks: { area: '', perimeter: '', height: '' },
  });
  assert.equal(incomplete.paint.quantity, null);
  assert.equal(incomplete.floor.quantity, null);
  assert.ok(
    incomplete.floor.options.every(
      (offer) => offer.packs === null && offer.lineTotalMinor === null,
    ),
  );
});
