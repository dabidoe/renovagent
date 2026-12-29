import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRoughInEstimate,
  defaultRoughInDraft,
  inferRoomPreset,
  roughInLinesToStudioItems,
  type RoughInCatalogItem,
} from '../../apps/web/src/features/house-example/rough-in-calc.js';

test('inferRoomPreset selects bathroom 3" stack and kitchen 2" branch defaults', () => {
  assert.equal(inferRoomPreset('Primary Bathroom'), 'bathroom');
  assert.equal(inferRoomPreset('Main Kitchen'), 'kitchen');
  assert.equal(inferRoomPreset('Living Room'), 'general');

  const bath = defaultRoughInDraft('Primary Bathroom', 75);
  assert.equal(bath.drainSizeIn, 3);
  assert.equal(bath.includeToiletFlange, true);
  assert.equal(bath.includeExhaustFan, true);

  const kitchen = defaultRoughInDraft('Main Kitchen', 0);
  assert.equal(kitchen.drainSizeIn, 2);
  assert.equal(kitchen.circuits20A, 2);
  assert.equal(kitchen.includeToiletFlange, false);
});

test('computeRoughInEstimate uses live D1 wire/electrical SKUs when provided and computes drain slope note', () => {
  const catalog: RoughInCatalogItem[] = [
    {
      id: 'w-12',
      category: 'wire',
      seller: 'SupplyHouse',
      sku: 'NM12-2',
      title: 'Southwire 12/2 NM-B Romex Wire',
      packagePrice: 120,
      packageUnit: 'roll',
      quantityPerPackage: 250,
      unitPrice: 0.48,
      priceUnit: 'ft',
      observationDate: '2026-12-28',
      sourceUrl: 'https://example.com/12-2',
    },
    {
      id: 'w-14',
      category: 'wire',
      seller: 'SupplyHouse',
      sku: 'NM14-2',
      title: 'Southwire 14/2 NM-B Romex Wire',
      packagePrice: 80,
      packageUnit: 'roll',
      quantityPerPackage: 250,
      unitPrice: 0.32,
      priceUnit: 'ft',
      observationDate: '2026-12-28',
      sourceUrl: 'https://example.com/14-2',
    },
  ];

  const draft = defaultRoughInDraft('Primary Bathroom', 60);
  draft.stackDistanceFt = 12;
  draft.drainSizeIn = 4;
  const est = computeRoughInEstimate(draft, catalog);

  const wire12Line = est.lines.find((l) => /12\/2/.test(l.name));
  assert.ok(wire12Line);
  assert.equal(wire12Line.pricingSource, 'catalog');
  assert.equal(wire12Line.unitPriceUsd, 0.48);
  assert.equal(wire12Line.sourceUrl, 'https://example.com/12-2');

  assert.ok(est.slopeNote?.includes('4″ drain run (12 ft)'));
  assert.ok(est.totals.totalUsd > 0);

  const studioItems = roughInLinesToStudioItems(est.lines);
  assert.equal(studioItems.length, est.lines.length);
  assert.ok(studioItems.every((i) => i.allowanceSource === 'owner'));
});
