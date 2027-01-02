import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { imageSize } from 'image-size';
import { DomainError } from '@renovagent/contracts';
import {
  auditContractorBid,
  buildThreeTierPackages,
  computeTrimmedCatalogRange,
  isConsumerFinishCandidate,
} from '../../apps/api/src/quote-engine.js';
import {
  estimateRoomScaleFromSurfaces,
  type CatalogSwapCandidate,
  type SwapSlot,
} from '../../apps/api/src/room-scale.js';
import { studioRoutes, type StudioProviders } from '../../apps/api/src/studio.js';
import { sha256Of, type DesignImageStore } from '../../apps/api/src/design-images.js';
import type { SwapSurfaceScan } from '../../apps/api/src/jev.js';

const SAMPLE_PHOTO = new Uint8Array(
  readFileSync(new URL('../../public/examples/hutchinson/photo-04.jpg', import.meta.url)),
);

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

const mk = (
  id: string,
  slot: SwapSlot,
  unitPrice: number,
  img?: string,
  title?: string,
): CatalogSwapCandidate => ({
  id,
  slot,
  category: slot === 'floor' ? 'flooring' : slot === 'countertop' ? 'slabs' : slot,
  seller: 'Floors Center',
  sku: id.toUpperCase(),
  title: title ?? `${slot} option ${id}`,
  packagePrice: unitPrice * 20,
  packageUnit: 'box',
  quantityPerPackage: 20,
  unitPrice,
  priceUnit: slot === 'lighting' || slot === 'fixture' ? 'each' : 'sqft',
  observationDate: '2026-12-28',
  evidenceStatus: 'verified',
  availability: 'in-stock',
  sourceUrl: 'https://example.com/' + id,
  imageUrl: img ?? null,
});

function createMemoryImageStore(): DesignImageStore {
  const store = new Map<
    string,
    { record: { sha256: string; width: number; height: number; mediaType: string }; bytes: Uint8Array }
  >();
  return {
    async put(ownerId: string, img: { bytes: Uint8Array; width: number; height: number; mediaType: string }) {
      const sha256 = sha256Of(img.bytes);
      const record = { sha256, width: img.width, height: img.height, mediaType: img.mediaType };
      store.set(`${ownerId}:${sha256}`, { record, bytes: img.bytes });
      return {
        sha256,
        width: img.width,
        height: img.height,
        mediaType: img.mediaType,
        bytes: img.bytes.byteLength,
      };
    },
    async get(ownerId: string, sha256: string) {
      const hit = store.get(`${ownerId}:${sha256}`);
      if (!hit) return null;
      return {
        record: {
          sha256: hit.record.sha256,
          width: hit.record.width,
          height: hit.record.height,
          mediaType: hit.record.mediaType,
          bytes: hit.bytes.byteLength,
        },
        bytes: hit.bytes,
      };
    },
  } as unknown as DesignImageStore;
}

test('buildThreeTierPackages produces distinct ascending Good / Better / Best packages with multi-swatch URLs', () => {
  const scale = estimateRoomScaleFromSurfaces(
    SCAN,
    { width: 1448, height: 1086 },
    { widthFt: 10, lengthFt: 12 },
  );
  const pools: Record<SwapSlot, CatalogSwapCandidate[]> = {
    floor: [
      mk('u0', 'floor', 0.45, undefined, 'Foam Floor Underlayment Roll'),
      mk('f1', 'floor', 1.99, 'https://img.example/f1.jpg'),
      mk('f2', 'floor', 3.49, 'https://img.example/f2.jpg'),
      mk('f3', 'floor', 6.5, 'https://img.example/f3.jpg'),
    ],
    countertop: [
      mk('c1', 'countertop', 4.5, 'https://img.example/c1.jpg'),
      mk('c2', 'countertop', 7.5, 'https://img.example/c2.jpg'),
      mk('c3', 'countertop', 14.0, 'https://img.example/c3.jpg'),
    ],
    tile: [],
    fixture: [],
    lighting: [],
    'door-window': [],
  };

  assert.equal(isConsumerFinishCandidate(pools.floor[0]!), false);
  const pkgs = buildThreeTierPackages(['floor', 'countertop'], pools, scale, 'kitchen');
  assert.equal(pkgs.length, 3);
  assert.equal(pkgs[0]!.tier, 'good');
  assert.equal(pkgs[1]!.tier, 'better');
  assert.equal(pkgs[2]!.tier, 'best');

  // Distinct floor SKUs across all 3 tiers and underlayment excluded
  const floorIds = pkgs.map((p) => p.lines.find((l) => l.slot === 'floor')?.candidate.id);
  assert.deepEqual(new Set(floorIds).size, 3);
  assert.ok(!floorIds.includes('u0'));

  assert.ok(pkgs[0]!.totals.materialsTotal < pkgs[1]!.totals.materialsTotal);
  assert.ok(pkgs[1]!.totals.materialsTotal < pkgs[2]!.totals.materialsTotal);
  assert.equal(pkgs[0]!.swatchUrls.length, 2);
  assert.ok(pkgs[0]!.primarySwatchUrl?.startsWith('https://'));
});

test('computeTrimmedCatalogRange trims extreme outliers and ignores rough-in items', () => {
  const candidates: CatalogSwapCandidate[] = [
    mk('r0', 'floor', 0.25, undefined, 'Subfloor Underlayment'),
    mk('p1', 'floor', 0.5), // low outlier
    mk('p2', 'floor', 2.2),
    mk('p3', 'floor', 2.8),
    mk('p4', 'floor', 3.4),
    mk('p5', 'floor', 4.1),
    mk('p6', 'floor', 4.8),
    mk('p7', 'floor', 5.2),
    mk('p8', 'floor', 5.9),
    mk('p9', 'floor', 6.4),
    mk('p10', 'floor', 99.0), // high outlier
  ];
  const range = computeTrimmedCatalogRange(candidates);
  assert.ok(range);
  assert.equal(range.sampleCount, 10);
  assert.equal(range.minUnitUsd, 2.2);
  assert.equal(range.maxUnitUsd, 6.4);
});

test('auditContractorBid flags markups, missing scope, and computes Studio plan variance', () => {
  const report = auditContractorBid(
    [
      { description: 'LVP flooring install', category: 'floor', quotedUsd: 4200, quantity: 120, unit: 'sqft' },
      { description: 'Quartz countertop', category: 'countertop', quotedUsd: 2600, quantity: 30, unit: 'sqft' },
      { description: 'Bathroom shower tile', category: 'tile', quotedUsd: 450, quantity: 80, unit: 'sqft' },
    ],
    {
      floorSqFt: 120,
      roomKind: 'bathroom',
      catalogRanges: {
        floor: { minUnitUsd: 1.99, maxUnitUsd: 4.5, unit: 'sqft' },
        countertop: { minUnitUsd: 5.5, maxUnitUsd: 12.0, unit: 'sqft' },
        tile: { minUnitUsd: 3.0, maxUnitUsd: 8.0, unit: 'sqft' },
      },
      studioBudget: {
        materialsUsd: 1800,
        laborLowUsd: 900,
        laborHighUsd: 1600,
        activeTierLabel: 'Better · Balanced',
        itemCount: 2,
      },
    },
  );

  assert.equal(report.overallStatus, 'review-markups');
  assert.equal(report.lines[0]!.verdict, 'high');
  assert.equal(report.lines[1]!.verdict, 'fair');
  assert.equal(report.lines[2]!.verdict, 'low');
  assert.ok(report.missingScopeFlags.some((f) => /permit/i.test(f)));
  assert.ok(report.missingScopeFlags.some((f) => /demo|haul/i.test(f)));
  assert.ok(report.missingScopeFlags.some((f) => /waterproof/i.test(f)));
  assert.ok(report.studioComparison);
  assert.equal(report.studioComparison.studioMaterialsUsd, 1800);
  assert.equal(report.studioComparison.studioTotalHighUsd, 3400);
  assert.equal(report.studioComparison.varianceVsHighUsd, 3850);
  assert.ok(report.negotiationQuestions.some((q) => /Better · Balanced/.test(q)));
});

test('/studio/tier-showdown caches previews, surfaces preview errors, and handles catalog outage', async () => {
  const images = createMemoryImageStore();
  const dims = imageSize(SAMPLE_PHOTO);
  const stored = await images.put('owner-1', {
    bytes: SAMPLE_PHOTO,
    width: dims.width!,
    height: dims.height!,
    mediaType: 'image/jpeg',
  });
  let repaintCalls = 0;

  const providers: StudioProviders = {
    surfaces: async () => SCAN,
    repaint: async () => {
      repaintCalls += 1;
      if (repaintCalls === 3) throw new Error('429 rate limit reached');
      return { bytes: SAMPLE_PHOTO, model: 'muse-image-2.0' };
    },
    read: async () => ({ result: { lines: [] }, runId: 'r1', model: 'muse-ember-1.1' }),
    segment: async () => ({ text: '', model: 'sam-3.1', runId: 'r1' }),
  };

  const pools: Record<SwapSlot, CatalogSwapCandidate[]> = {
    floor: [mk('f1', 'floor', 2.0), mk('f2', 'floor', 3.5), mk('f3', 'floor', 6.0)],
    countertop: [mk('c1', 'countertop', 5.0), mk('c2', 'countertop', 8.0), mk('c3', 'countertop', 14.0)],
    tile: [],
    fixture: [],
    lighting: [],
    'door-window': [],
  };

  const route = studioRoutes({
    images,
    providers,
    spend: () => {},
    fetchMaterials: async (slot) => pools[slot] ?? [],
  });

  const first = (await route('/studio/tier-showdown', 'owner-1', {
    sha256: stored.sha256,
    prompt: 'Refresh kitchen floor and countertop',
    renderPreviews: true,
  })) as { tiers: { preview: { cached: boolean } | null; previewError: string | null }[] };

  assert.equal(first.tiers.length, 3);
  assert.equal(first.tiers.filter((t) => t.preview !== null).length, 2);
  const failedTier = first.tiers.find((t) => t.preview === null);
  assert.ok(failedTier?.previewError && /limit/i.test(failedTier.previewError));

  // Second call hits cache for the 2 succeeded tiers and retries only the failed 3rd tier
  const second = (await route('/studio/tier-showdown', 'owner-1', {
    sha256: stored.sha256,
    prompt: 'Refresh kitchen floor and countertop',
    renderPreviews: true,
  })) as { tiers: { preview: { cached: boolean } | null }[] };
  assert.equal(second.tiers.filter((t) => t.preview?.cached).length, 2);
  assert.equal(second.tiers.filter((t) => t.preview !== null).length, 3);

  // Catalog outage throws STORAGE instead of returning empty $0 cards
  const outageRoute = studioRoutes({
    images,
    providers,
    spend: () => {},
    fetchMaterials: async () => {
      throw new Error('ECONNREFUSED');
    },
  });
  await assert.rejects(
    () =>
      outageRoute('/studio/tier-showdown', 'owner-1', {
        sha256: stored.sha256,
        prompt: 'Refresh kitchen floor',
        renderPreviews: false,
      }),
    (err: unknown) => err instanceof DomainError && err.code === 'STORAGE',
  );

  // Validation error maps to VALIDATION (kebab-case route fix)
  await assert.rejects(
    () =>
      route('/studio/tier-showdown', 'owner-1', {
        sha256: 'not-a-sha',
        prompt: 'x',
      }),
    (err: unknown) => err instanceof DomainError && err.code === 'VALIDATION',
  );
});

test('/studio/audit-quote fetches only referenced slots, passes studioBudget, and validates input', async () => {
  const images = createMemoryImageStore();
  const fetchedSlots: SwapSlot[] = [];

  const providers: StudioProviders = {
    read: async () => ({
      result: {
        lines: [
          { description: 'LVP flooring install', category: 'floor', quotedUsd: 3900, quantity: 120, unit: 'sqft' },
          { description: 'Demo & haul away', category: 'demo', quotedUsd: 800, quantity: null, unit: null },
        ],
      },
      runId: 'r1',
      model: 'muse-ember-1.1',
    }),
    repaint: async () => ({ bytes: SAMPLE_PHOTO, model: 'muse-image-2.0' }),
    segment: async () => ({ text: '', model: 'sam-3.1', runId: 'r1' }),
  };

  const route = studioRoutes({
    images,
    providers,
    spend: () => {},
    fetchMaterials: async (slot) => {
      fetchedSlots.push(slot);
      return [
        mk('f1', slot, 2.0),
        mk('f2', slot, 3.0),
        mk('f3', slot, 4.0),
        mk('f4', slot, 5.0),
        mk('f5', slot, 6.0),
      ];
    },
  });

  const report = (await route('/studio/audit-quote', 'owner-1', {
    bidText: 'LVP flooring install: $3900\nDemo: $800',
    roomKind: 'kitchen',
    floorSqFt: 120,
    studioBudget: {
      materialsUsd: 1200,
      laborLowUsd: 600,
      laborHighUsd: 1000,
      activeTierLabel: 'Good · Value',
    },
  })) as {
    totalQuotedUsd: number;
    studioComparison: { studioMaterialsUsd: number; activeTierLabel: string | null } | null;
  };

  assert.deepEqual(fetchedSlots, ['floor']);
  assert.equal(report.totalQuotedUsd, 4700);
  assert.equal(report.studioComparison?.studioMaterialsUsd, 1200);
  assert.equal(report.studioComparison?.activeTierLabel, 'Good · Value');

  // Invalid payload maps to VALIDATION
  await assert.rejects(
    () =>
      route('/studio/audit-quote', 'owner-1', {
        bidText: 'Flooring $1000',
        floorSqFt: -50,
      }),
    (err: unknown) => err instanceof DomainError && err.code === 'VALIDATION',
  );
});
