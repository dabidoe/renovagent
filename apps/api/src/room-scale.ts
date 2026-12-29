import type { DetectedSwapSurface, SwapSurfaceScan } from './jev.js';

export type SwapSlot = 'floor' | 'tile' | 'countertop' | 'fixture' | 'lighting' | 'door-window';

export type ScaleAnchor = {
  kind: 'door' | 'countertop' | 'fixture' | 'ceiling-assumption';
  label: string;
  referenceInches: number;
  confidence: 'medium' | 'low';
};

export type RoomScaleEstimate = {
  approxWidthFt: number;
  approxLengthFt: number;
  approxFloorSqFt: number;
  approxPerimeterFt: number;
  anchor: ScaleAnchor;
  disclaimer: string;
  quantities: {
    floorSqFt: number;
    tileSqFt: number;
    countertopSqFt: number;
    lightingCount: number;
    fixtureCount: number;
    doorWindowCount: number;
  };
};

export type CatalogSwapCandidate = {
  id: string;
  variantId?: string | null;
  slot: SwapSlot;
  category: string;
  seller: string;
  sku: string;
  title: string;
  packagePrice: number;
  packageUnit: string;
  quantityPerPackage: number;
  unitPrice: number;
  priceUnit: string;
  observationDate: string;
  evidenceStatus: string;
  availability: string;
  sourceUrl: string | null;
  imageUrl?: string | null;
  specs?: Record<string, unknown>;
};

export type QuoteLineItem = {
  slot: SwapSlot;
  slotLabel: string;
  quantity: number;
  quantityUnit: 'sqft' | 'each';
  wasteFactor: number;
  packs: number;
  packageUnit: string;
  materialTotal: number;
  laborLow: number;
  laborHigh: number;
  laborBasis: string;
  candidate: CatalogSwapCandidate;
  fitScore: number;
};

// Rough US residential install-labor allowance bands (unverified planning ranges,
// never contractor quotes). Users can override labor rates in the Room Estimator.
const LABOR_RATES: Record<
  SwapSlot,
  { low: number; high: number; unit: 'sqft' | 'each'; label: string }
> = {
  floor: { low: 2.5, high: 4.5, unit: 'sqft', label: '$2.50–$4.50/sq ft install allowance' },
  tile: { low: 8, high: 14, unit: 'sqft', label: '$8–$14/sq ft tile setting allowance' },
  countertop: {
    low: 35,
    high: 65,
    unit: 'sqft',
    label: '$35–$65/sq ft fabrication & install allowance',
  },
  fixture: { low: 180, high: 350, unit: 'each', label: '$180–$350/fixture plumbing allowance' },
  lighting: { low: 125, high: 225, unit: 'each', label: '$125–$225/light electrical allowance' },
  'door-window': {
    low: 200,
    high: 375,
    unit: 'each',
    label: '$200–$375/unit carpentry install allowance',
  },
};

export const SLOT_LABELS: Record<SwapSlot, string> = {
  floor: 'Flooring',
  tile: 'Tile',
  countertop: 'Countertops',
  fixture: 'Fixtures',
  lighting: 'Lighting',
  'door-window': 'Doors & windows',
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const roundHalf = (value: number) => Math.round(value * 2) / 2;
const roundMoney = (value: number) => Math.round(value * 100) / 100;

function boxSpan(surface: DetectedSwapSurface | undefined) {
  if (!surface?.box) return null;
  const w = Math.max(0.01, surface.box.right - surface.box.left);
  const h = Math.max(0.01, surface.box.bottom - surface.box.top);
  return { w, h, top: surface.box.top, bottom: surface.box.bottom };
}

/**
 * Estimate rough room dimensions & surface quantities from Jev's detected
 * bounding boxes using known residential architectural reference sizes
 * (standard 78–80" interior door, 36" kitchen countertop height, or 96" ceiling
 * fallback). Always tagged as an unverified photo-scale estimate.
 */
export function estimateRoomScaleFromSurfaces(
  scan: SwapSurfaceScan,
  imageDims: { width: number; height: number },
  override?: { widthFt?: number; lengthFt?: number },
): RoomScaleEstimate {
  const byKey = new Map<DetectedSwapSurface['key'], DetectedSwapSurface>(
    scan.surfaces.map((s) => [s.key, s]),
  );
  const aspect =
    imageDims.width > 0 && imageDims.height > 0 ? imageDims.width / imageDims.height : 4 / 3;

  const door = boxSpan(byKey.get('door-window'));
  const counter = boxSpan(byKey.get('countertop'));
  const floor = boxSpan(byKey.get('floor'));
  const wall = boxSpan(byKey.get('wall'));
  const tile = boxSpan(byKey.get('tile'));
  const fixture = boxSpan(byKey.get('fixture'));

  // 1. Pick the strongest physical scale anchor visible in frame.
  let ftPerFrameHeight = 9.5;
  let anchor: ScaleAnchor = {
    kind: 'ceiling-assumption',
    label: 'Assumed 8 ft ceiling (no door or counter anchor visible)',
    referenceInches: 96,
    confidence: 'low',
  };

  // A door typically spans vertically down near the floor (bottom >= 0.62) and is taller than wide.
  const doorLooksLikeDoor =
    door && door.h >= 0.28 && door.bottom >= 0.62 && door.h / (door.w * aspect) >= 1.25;
  if (doorLooksLikeDoor && door) {
    // Standard US interior door is 78–80" (6.5–6.67 ft); use 78" midpoint.
    const doorFt = 78 / 12;
    ftPerFrameHeight = clamp(doorFt / door.h, 7.5, 18);
    anchor = {
      kind: 'door',
      label: 'Scaled from visible door (~78–80″ standard height)',
      referenceInches: 78,
      confidence: 'medium',
    };
  } else if (counter && counter.h >= 0.06 && (scan.room.kind === 'kitchen' || scan.room.kind === 'bathroom')) {
    // Standard kitchen counter is 36" off the floor; bathroom vanity is ~33".
    const refIn = scan.room.kind === 'bathroom' ? 33 : 36;
    const floorEdge = floor ? floor.bottom : 0.96;
    const counterElevationFrac = clamp(floorEdge - counter.top, 0.22, 0.65);
    ftPerFrameHeight = clamp(refIn / 12 / counterElevationFrac, 7.0, 16);
    anchor = {
      kind: 'countertop',
      label:
        scan.room.kind === 'bathroom'
          ? 'Scaled from vanity height (~33″ standard)'
          : 'Scaled from kitchen counter height (~36″ standard)',
      referenceInches: refIn,
      confidence: 'medium',
    };
  } else if (fixture && scan.room.kind === 'bathroom' && fixture.h >= 0.16) {
    // Bathroom vanity/toilet/tub cluster typically ~30–34" vertical span.
    ftPerFrameHeight = clamp(32 / 12 / clamp(fixture.h, 0.2, 0.55), 7.0, 14);
    anchor = {
      kind: 'fixture',
      label: 'Scaled from bathroom fixture (~32″ reference)',
      referenceInches: 32,
      confidence: 'low',
    };
  } else if (wall && wall.h >= 0.35) {
    ftPerFrameHeight = clamp(8.0 / clamp(wall.h, 0.45, 0.9), 8.0, 16);
  }

  const frameWidthFt = ftPerFrameHeight * aspect;
  const roomKind = scan.room.kind;

  // 2. Estimate room width & length from floor/wall horizontal span + typical room proportions.
  const defaultDims: Record<string, [number, number]> = {
    bathroom: [7, 9],
    kitchen: [11, 13],
    living: [14, 17],
    bedroom: [12, 13],
    other: [11, 12],
  };
  const [fallbackW] = defaultDims[roomKind] ?? [11, 12];

  const horizontalSpan = floor?.w ?? wall?.w ?? 0.85;
  const rawWidth = horizontalSpan * frameWidthFt * 0.92;
  const widthBounds: [number, number] =
    roomKind === 'bathroom' ? [5, 13] : roomKind === 'kitchen' ? [8, 20] : [9, 24];
  const lengthRatio =
    roomKind === 'bathroom' ? 1.15 : roomKind === 'kitchen' ? 1.15 : roomKind === 'living' ? 1.25 : 1.1;
  const floorDepthBoost = floor ? clamp(floor.h / 0.28, 0.85, 1.35) : 1;

  const approxWidthFt =
    override?.widthFt && override.widthFt > 0
      ? roundHalf(clamp(override.widthFt, 3, 60))
      : roundHalf(clamp(Number.isFinite(rawWidth) ? rawWidth : fallbackW, widthBounds[0], widthBounds[1]));
  const approxLengthFt =
    override?.lengthFt && override.lengthFt > 0
      ? roundHalf(clamp(override.lengthFt, 3, 60))
      : roundHalf(
          clamp(
            approxWidthFt * lengthRatio * floorDepthBoost,
            roomKind === 'bathroom' ? 5 : 8,
            roomKind === 'bathroom' ? 15 : 26,
          ),
        );

  const approxFloorSqFt = Math.round(approxWidthFt * approxLengthFt);
  const approxPerimeterFt = Math.round(2 * (approxWidthFt + approxLengthFt));

  // 3. Derive per-surface rough takeoff quantities.
  const counterLinearFt = counter
    ? clamp(counter.w * frameWidthFt * 1.15, roomKind === 'bathroom' ? 2.5 : 8, 28)
    : roomKind === 'bathroom'
      ? 4
      : 14;
  const countertopSqFt = Math.round(
    clamp(counterLinearFt * (roomKind === 'bathroom' ? 1.85 : 2.125), 6, 75),
  );

  const tileSqFt =
    roomKind === 'bathroom'
      ? Math.round(clamp(tile ? Math.max(approxFloorSqFt, 75) : 80, 40, 180))
      : Math.round(clamp(counterLinearFt * 1.5, 18, 65)); // 18" kitchen backsplash

  const lightingCount = Math.max(2, Math.min(12, Math.round(approxFloorSqFt / 36)));
  const fixtureCount = roomKind === 'bathroom' ? (approxWidthFt >= 9 ? 2 : 1) : 1;
  const doorWindowCount = 1;

  const usingOverride = !!(override?.widthFt && override?.lengthFt);
  const disclaimer = usingOverride
    ? `Sized from entered ${approxWidthFt} × ${approxLengthFt} ft dimensions. Confirm surface takeoffs before ordering.`
    : `Rough photo-scale estimate (${anchor.label}). Confirm exact dimensions with a tape measure before ordering.`;

  return {
    approxWidthFt,
    approxLengthFt,
    approxFloorSqFt,
    approxPerimeterFt,
    anchor: usingOverride
      ? {
          kind: 'door',
          label: `Entered room dimensions (${approxWidthFt} × ${approxLengthFt} ft)`,
          referenceInches: Math.round(approxWidthFt * 12),
          confidence: 'medium',
        }
      : anchor,
    disclaimer,
    quantities: {
      floorSqFt: approxFloorSqFt,
      tileSqFt,
      countertopSqFt,
      lightingCount,
      fixtureCount,
      doorWindowCount,
    },
  };
}

const SLOT_KEYWORDS: Record<SwapSlot, RegExp> = {
  floor: /\b(floor|floors|flooring|lvp|vinyl|plank|planks|oak|wood|hardwood|laminate|carpet)\b/i,
  tile: /\b(tile|tiles|backsplash|porcelain|marble|subway|shower wall|ceramic|slate|grout)\b/i,
  countertop: /\b(counter|counters|countertop|countertops|quartz|granite|slab|slabs|island|vanity top|stone)\b/i,
  fixture: /\b(faucet|faucets|sink|sinks|vanity|shower|tub|toilet|fixture|fixtures|hardware|chrome|brass|matte black|cabinet|cabinets|cabinetry)\b/i,
  lighting: /\b(light|lights|lighting|recessed|wafer|wafers|can light|pendant|pendants|chandelier|sconce|sconces|led)\b/i,
  'door-window': /\b(door|doors|window|windows|shaker door|entry|trim)\b/i,
};

const FULL_REDO_RE = /\b(full|whole|entire|new kitchen|new bath|redo|remodel|renovate|refresh|how much|estimate|quote)\b/i;

/**
 * Determine which swappable material slots to price from the user's prompt and
 * the surfaces actually detected in the photo.
 */
export function resolveTargetSlots(
  prompt: string,
  scan: SwapSurfaceScan,
  explicitSlots?: SwapSlot[],
): SwapSlot[] {
  if (explicitSlots?.length) return [...new Set(explicitSlots)];
  const mentioned = (Object.keys(SLOT_KEYWORDS) as SwapSlot[]).filter((slot) =>
    SLOT_KEYWORDS[slot].test(prompt),
  );
  if (mentioned.length) return mentioned;

  // For open-ended prompts ("how much for a new kitchen?"), target the
  // high-impact surfaces Jev actually saw in the photo.
  const detected = new Set<SwapSlot>(
    scan.surfaces
      .map((s) => s.key)
      .filter((k): k is SwapSlot => k !== 'wall'),
  );
  const priorityByRoom: Record<string, SwapSlot[]> = {
    kitchen: ['countertop', 'floor', 'tile', 'lighting', 'fixture'],
    bathroom: ['tile', 'floor', 'fixture', 'countertop', 'lighting'],
    living: ['floor', 'lighting', 'door-window'],
    bedroom: ['floor', 'lighting', 'door-window'],
    other: ['floor', 'countertop', 'tile', 'lighting'],
  };
  const order = priorityByRoom[scan.room.kind] ?? priorityByRoom.other;
  const picked = order.filter((s) => detected.has(s)).slice(0, FULL_REDO_RE.test(prompt) ? 4 : 2);
  return picked.length ? picked : [order[0]!];
}

const STYLE_TOKENS_RE = /[a-z0-9]{3,}/g;
const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'new',
  'how',
  'much',
  'this',
  'room',
  'kitchen',
  'bathroom',
  'bath',
  'living',
  'redo',
  'remodel',
  'replace',
  'swap',
  'update',
  'make',
  'want',
  'need',
  'look',
  'like',
  'would',
  'cost',
  'price',
  'estimate',
]);

/**
 * Deterministic fallback scorer for catalog SKUs against a user prompt:
 * prefers keyword/finish matches, photographed SKUs, and reasonable pricing.
 */
export function scoreCatalogCandidate(candidate: CatalogSwapCandidate, prompt: string): number {
  const words = [...new Set((prompt.toLowerCase().match(STYLE_TOKENS_RE) ?? []).filter((w) => !STOP_WORDS.has(w)))];
  const hay = `${candidate.title} ${candidate.category} ${candidate.seller} ${JSON.stringify(candidate.specs ?? {})}`.toLowerCase();
  let hits = 0;
  for (const w of words) {
    if (hay.includes(w)) hits += 1;
  }
  const matchScore = words.length ? hits / words.length : 0;
  const photoBonus = candidate.imageUrl ? 0.18 : 0;
  const recheckPenalty = candidate.evidenceStatus === 'recheck' ? -0.08 : 0;
  return Number(clamp(0.4 + matchScore * 0.5 + photoBonus + recheckPenalty, 0, 1).toFixed(3));
}

export function buildQuoteLineItem(
  slot: SwapSlot,
  candidate: CatalogSwapCandidate,
  scale: RoomScaleEstimate,
  fitScore: number,
): QuoteLineItem {
  const labor = LABOR_RATES[slot];
  const isArea = candidate.priceUnit === 'sqft' && (slot === 'floor' || slot === 'tile' || slot === 'countertop');
  const rawQty =
    slot === 'floor'
      ? scale.quantities.floorSqFt
      : slot === 'tile'
        ? scale.quantities.tileSqFt
        : slot === 'countertop'
          ? scale.quantities.countertopSqFt
          : slot === 'lighting'
            ? scale.quantities.lightingCount
            : slot === 'fixture'
              ? scale.quantities.fixtureCount
              : scale.quantities.doorWindowCount;

  const wasteFactor = isArea ? 1.1 : 1.0;
  const needed = rawQty * wasteFactor;
  const qtyPerPack = candidate.quantityPerPackage > 0 ? candidate.quantityPerPackage : 1;
  const packs = Math.max(1, Math.ceil(needed / qtyPerPack));
  const materialTotal = roundMoney(packs * candidate.packagePrice);

  const laborQty = labor.unit === 'sqft' ? rawQty : Math.max(1, rawQty);
  const laborLow = Math.round(laborQty * labor.low);
  const laborHigh = Math.round(laborQty * labor.high);

  return {
    slot,
    slotLabel: SLOT_LABELS[slot],
    quantity: rawQty,
    quantityUnit: isArea ? 'sqft' : 'each',
    wasteFactor,
    packs,
    packageUnit: candidate.packageUnit || 'each',
    materialTotal,
    laborLow,
    laborHigh,
    laborBasis: labor.label,
    candidate,
    fitScore,
  };
}

export function summarizeRoomQuote(lines: QuoteLineItem[], scale: RoomScaleEstimate) {
  const materialsTotal = roundMoney(lines.reduce((sum, l) => sum + l.materialTotal, 0));
  const laborLow = Math.round(lines.reduce((sum, l) => sum + l.laborLow, 0));
  const laborHigh = Math.round(lines.reduce((sum, l) => sum + l.laborHigh, 0));
  return {
    scale,
    lines,
    totals: {
      materialsTotal,
      laborLow,
      laborHigh,
      grandTotalLow: roundMoney(materialsTotal + laborLow),
      grandTotalHigh: roundMoney(materialsTotal + laborHigh),
    },
  };
}
