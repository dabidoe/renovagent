import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildQuoteLineItem,
  estimateRoomScaleFromSurfaces,
  resolveTargetSlots,
  scoreCatalogCandidate,
  summarizeRoomQuote,
  type CatalogSwapCandidate,
} from '../../apps/api/src/room-scale.js';
import type { SwapSurfaceScan } from '../../apps/api/src/jev.js';

const KITCHEN_SCAN: SwapSurfaceScan = {
  model: 'jev-1.14.0',
  inputTokens: 1200,
  room: { kind: 'kitchen', confidence: 0.99 },
  floor: { kind: 'wood', confidence: 0.95 },
  surfaces: [
    { key: 'floor', label: 'Floor', probability: 0.96, box: { top: 0.72, bottom: 0.99, left: 0.05, right: 0.95 } },
    { key: 'countertop', label: 'Countertop', probability: 0.99, box: { top: 0.48, bottom: 0.58, left: 0.04, right: 0.96 } },
    { key: 'tile', label: 'Tile', probability: 0.95, box: { top: 0.32, bottom: 0.48, left: 0.05, right: 0.9 } },
    { key: 'lighting', label: 'Lighting', probability: 0.85, box: { top: 0.02, bottom: 0.1, left: 0.4, right: 0.5 } },
  ],
};

const DOOR_LIVING_SCAN: SwapSurfaceScan = {
  model: 'jev-1.14.0',
  inputTokens: 1100,
  room: { kind: 'living', confidence: 0.99 },
  floor: { kind: 'carpet', confidence: 0.92 },
  surfaces: [
    { key: 'wall', label: 'Walls', probability: 0.98, box: { top: 0.05, bottom: 0.75, left: 0.02, right: 0.98 } },
    { key: 'floor', label: 'Floor', probability: 0.97, box: { top: 0.68, bottom: 0.99, left: 0.02, right: 0.98 } },
    { key: 'door-window', label: 'Door / window', probability: 0.95, box: { top: 0.18, bottom: 0.76, left: 0.72, right: 0.9 } },
  ],
};

test('estimateRoomScaleFromSurfaces anchors on a visible ~78-80" door when present', () => {
  const est = estimateRoomScaleFromSurfaces(DOOR_LIVING_SCAN, { width: 1600, height: 1000 });
  assert.equal(est.anchor.kind, 'door');
  assert.equal(est.anchor.referenceInches, 78);
  assert.equal(est.anchor.confidence, 'medium');
  assert.ok(est.approxWidthFt >= 9 && est.approxWidthFt <= 24);
  assert.ok(est.approxFloorSqFt >= 80 && est.approxFloorSqFt <= 600);
  assert.match(est.disclaimer, /tape measure/i);
});

test('estimateRoomScaleFromSurfaces anchors on kitchen countertop height when no door is visible', () => {
  const est = estimateRoomScaleFromSurfaces(KITCHEN_SCAN, { width: 1448, height: 1086 });
  assert.equal(est.anchor.kind, 'countertop');
  assert.equal(est.anchor.referenceInches, 36);
  assert.ok(est.quantities.countertopSqFt >= 15 && est.quantities.countertopSqFt <= 75);
  assert.ok(est.quantities.tileSqFt >= 18);
  assert.ok(est.quantities.lightingCount >= 2);
});

test('resolveTargetSlots extracts mentioned slots or defaults to detected surfaces for full redo prompts', () => {
  assert.deepEqual(
    resolveTargetSlots('How much for dark matte countertops and warm oak floors?', KITCHEN_SCAN),
    ['floor', 'countertop'],
  );
  assert.deepEqual(
    resolveTargetSlots('How much for a new kitchen?', KITCHEN_SCAN),
    ['countertop', 'floor', 'tile', 'lighting'],
  );
});

test('buildQuoteLineItem and summarizeRoomQuote compute pack counts, 10% waste, and labor ranges', () => {
  const est = estimateRoomScaleFromSurfaces(KITCHEN_SCAN, { width: 1448, height: 1086 }, { widthFt: 10, lengthFt: 12 });
  assert.equal(est.approxFloorSqFt, 120);

  const lvp: CatalogSwapCandidate = {
    id: 'obs-1',
    slot: 'floor',
    category: 'waterproof-lvp',
    seller: 'Parkay',
    sku: 'XPR-BASEL',
    title: 'Parkay Basel Oak LVP',
    packagePrice: 49.06,
    packageUnit: 'box',
    quantityPerPackage: 23.7,
    unitPrice: 2.07,
    priceUnit: 'sqft',
    observationDate: '2026-12-28',
    evidenceStatus: 'verified',
    availability: 'in-stock',
    sourceUrl: 'https://example.com/lvp',
    imageUrl: 'https://example.com/lvp.jpg',
  };

  const score = scoreCatalogCandidate(lvp, 'warm oak lvp floor');
  assert.ok(score > 0.7);

  const line = buildQuoteLineItem('floor', lvp, est, score);
  // 120 * 1.1 = 132 sq ft -> ceil(132 / 23.7) = 6 boxes
  assert.equal(line.packs, 6);
  assert.equal(line.materialTotal, Number((6 * 49.06).toFixed(2)));
  assert.equal(line.laborLow, 300);
  assert.equal(line.laborHigh, 540);

  const summary = summarizeRoomQuote([line], est);
  assert.equal(summary.totals.materialsTotal, line.materialTotal);
  assert.equal(summary.totals.grandTotalLow, Number((line.materialTotal + 300).toFixed(2)));
  assert.equal(summary.totals.grandTotalHigh, Number((line.materialTotal + 540).toFixed(2)));
});
