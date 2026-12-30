import test from 'node:test';
import assert from 'node:assert/strict';
import {
  auditContractorBid,
  buildThreeTierPackages,
} from '../../apps/api/src/quote-engine.js';
import {
  estimateRoomScaleFromSurfaces,
  type CatalogSwapCandidate,
} from '../../apps/api/src/room-scale.js';
import type { SwapSurfaceScan } from '../../apps/api/src/jev.js';

const SCAN: SwapSurfaceScan = {
  model: 'jev-1.14.0',
  inputTokens: 1000,
  room: { kind: 'kitchen', confidence: 0.99 },
  floor: { kind: 'wood', confidence: 0.95 },
  surfaces: [
    { key: 'floor', label: 'Floor', probability: 0.98, box: { top: 0.7, bottom: 0.99, left: 0.05, right: 0.95 } },
    { key: 'countertop', label: 'Countertop', probability: 0.99, box: { top: 0.45, bottom: 0.58, left: 0.05, right: 0.95 } },
  ],
};

const mk = (id: string, slot: 'floor' | 'countertop', unitPrice: number, img?: string): CatalogSwapCandidate => ({
  id,
  slot,
  category: slot === 'floor' ? 'flooring' : 'slabs',
  seller: 'Floors Center',
  sku: id.toUpperCase(),
  title: `${slot} option ${id}`,
  packagePrice: unitPrice * 20,
  packageUnit: 'box',
  quantityPerPackage: 20,
  unitPrice,
  priceUnit: 'sqft',
  observationDate: '2026-12-28',
  evidenceStatus: 'verified',
  availability: 'in-stock',
  sourceUrl: 'https://example.com/' + id,
  imageUrl: img ?? null,
});

test('buildThreeTierPackages produces ascending Good / Better / Best packages from real SKUs', () => {
  const scale = estimateRoomScaleFromSurfaces(SCAN, { width: 1448, height: 1086 }, { widthFt: 10, lengthFt: 12 });
  const pools = {
    floor: [mk('f1', 'floor', 1.99, 'https://img/f1.jpg'), mk('f2', 'floor', 3.49, 'https://img/f2.jpg'), mk('f3', 'floor', 6.5, 'https://img/f3.jpg')],
    countertop: [mk('c1', 'countertop', 4.5, 'https://img/c1.jpg'), mk('c2', 'countertop', 7.5, 'https://img/c2.jpg'), mk('c3', 'countertop', 14.0, 'https://img/c3.jpg')],
    tile: [],
    fixture: [],
    lighting: [],
    'door-window': [],
  };

  const pkgs = buildThreeTierPackages(['floor', 'countertop'], pools, scale, 'kitchen');
  assert.equal(pkgs.length, 3);
  assert.equal(pkgs[0]!.tier, 'good');
  assert.equal(pkgs[1]!.tier, 'better');
  assert.equal(pkgs[2]!.tier, 'best');
  assert.ok(pkgs[0]!.totals.materialsTotal < pkgs[1]!.totals.materialsTotal);
  assert.ok(pkgs[1]!.totals.materialsTotal < pkgs[2]!.totals.materialsTotal);
  assert.ok(pkgs[0]!.primarySwatchUrl?.startsWith('https://'));
});

test('auditContractorBid flags overpriced lines, missing scope, and generates negotiation questions', () => {
  const report = auditContractorBid(
    [
      { description: 'LVP flooring install', category: 'floor', quotedUsd: 4200, quantity: 120, unit: 'sqft' },
      { description: 'Quartz countertop', category: 'countertop', quotedUsd: 2600, quantity: 30, unit: 'sqft' },
    ],
    {
      floorSqFt: 120,
      roomKind: 'kitchen',
      catalogRanges: {
        floor: { minUnitUsd: 1.99, maxUnitUsd: 4.5, unit: 'sqft' },
        countertop: { minUnitUsd: 5.5, maxUnitUsd: 12.0, unit: 'sqft' },
      },
    },
  );

  assert.equal(report.overallStatus, 'review-markups');
  assert.equal(report.lines[0]!.verdict, 'high');
  assert.equal(report.lines[1]!.verdict, 'fair');
  assert.ok(report.missingScopeFlags.some((f) => /permit/i.test(f)));
  assert.ok(report.missingScopeFlags.some((f) => /demo|haul/i.test(f)));
  assert.ok(report.negotiationQuestions.length >= 2);
});
