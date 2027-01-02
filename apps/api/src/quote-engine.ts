import {
  buildQuoteLineItem,
  summarizeRoomQuote,
  type CatalogSwapCandidate,
  type QuoteLineItem,
  type RoomScaleEstimate,
  type SwapSlot,
} from './room-scale.js';

export type TierId = 'good' | 'better' | 'best';

export type TierPackage = {
  tier: TierId;
  label: string;
  tagline: string;
  lines: QuoteLineItem[];
  totals: {
    materialsTotal: number;
    laborLow: number;
    laborHigh: number;
    grandTotalLow: number;
    grandTotalHigh: number;
  };
  combinedBrief: string;
  primarySwatchUrl: string | null;
  swatchUrls: string[];
};

const CONCEALED_ROUGH_IN_RE =
  /\brough-?in\b|\bvalve body\b|\bunderlayment\b|\bthinset\b|\bbacker\b/i;

export function isConsumerFinishCandidate(candidate: CatalogSwapCandidate): boolean {
  return (
    Number.isFinite(candidate.unitPrice) &&
    candidate.unitPrice > 0 &&
    Number.isFinite(candidate.packagePrice) &&
    candidate.packagePrice > 0 &&
    !CONCEALED_ROUGH_IN_RE.test(
      `${candidate.title} ${String(candidate.specs?.product_type ?? '')}`,
    )
  );
}

/**
 * Compute an outlier-resistant unit-price range (p10–p90 when >= 5 valid
 * listings exist) from live consumer catalog candidates.
 */
export function computeTrimmedCatalogRange(
  candidates: CatalogSwapCandidate[],
): { minUnitUsd: number; maxUnitUsd: number; unit: string; sampleCount: number } | null {
  const valid = candidates.filter(isConsumerFinishCandidate);
  if (!valid.length) return null;
  const sorted = valid.map((c) => c.unitPrice).sort((a, b) => a - b);
  let lowIdx = 0;
  let highIdx = sorted.length - 1;
  if (sorted.length >= 5) {
    lowIdx = Math.floor(sorted.length * 0.1);
    highIdx = Math.max(lowIdx, Math.ceil(sorted.length * 0.9) - 1);
  }
  return {
    minUnitUsd: sorted[lowIdx]!,
    maxUnitUsd: sorted[highIdx]!,
    unit: valid[0]!.priceUnit || 'each',
    sampleCount: sorted.length,
  };
}

const TIER_META: Record<TierId, { label: string; tagline: string }> = {
  good: {
    label: 'Good · Value',
    tagline: 'Lowest-cost durable consumer SKUs',
  },
  better: {
    label: 'Better · Balanced',
    tagline: 'Mid-range photographed finishes with strong durability',
  },
  best: {
    label: 'Best · Architectural',
    tagline: 'Large-format slabs and upgraded designer finishes',
  },
};

/**
 * Partition real catalog candidates per slot into 3 distinct price tiers
 * (Good / Better / Best) without inventing any prices or fake SKUs.
 */
export function buildThreeTierPackages(
  targetSlots: SwapSlot[],
  poolsBySlot: Record<SwapSlot, CatalogSwapCandidate[]>,
  scale: RoomScaleEstimate,
  roomKind: string,
): TierPackage[] {
  const tiers: TierId[] = ['good', 'better', 'best'];

  // Pre-select distinct SKUs per slot across Good / Better / Best whenever
  // the pool has enough candidates so tiers never collapse onto the same SKU.
  const pickedBySlot = new Map<SwapSlot, Record<TierId, CatalogSwapCandidate>>();
  for (const slot of targetSlots) {
    const rawPool = (poolsBySlot[slot] ?? []).filter(isConsumerFinishCandidate);
    if (!rawPool.length) continue;
    const sorted = [...rawPool].sort((a, b) => a.unitPrice - b.unitPrice);
    const pickPreferred = (candidates: CatalogSwapCandidate[], exclude: Set<string>) => {
      const fresh = candidates.filter((c) => !exclude.has(c.id));
      const pool = fresh.length ? fresh : candidates;
      return pool.find((c) => c.imageUrl) ?? pool[0]!;
    };

    if (sorted.length === 1) {
      const only = sorted[0]!;
      pickedBySlot.set(slot, { good: only, better: only, best: only });
    } else if (sorted.length === 2) {
      const low = sorted[0]!;
      const high = sorted[1]!;
      pickedBySlot.set(slot, { good: low, better: high, best: high });
    } else {
      const used = new Set<string>();
      const good = pickPreferred(sorted.slice(0, Math.min(3, sorted.length)), used);
      used.add(good.id);
      const best = pickPreferred(
        sorted.slice(Math.max(0, sorted.length - 3)).reverse(),
        used,
      );
      used.add(best.id);
      const midIdx = Math.floor(sorted.length / 2);
      const midWindow = [
        sorted[midIdx],
        sorted[midIdx + 1],
        sorted[midIdx - 1],
        ...sorted,
      ].filter((c): c is CatalogSwapCandidate => Boolean(c));
      const better = pickPreferred(midWindow, used);
      pickedBySlot.set(slot, { good, better, best });
    }
  }

  return tiers.map((tier) => {
    const lines: QuoteLineItem[] = [];
    for (const slot of targetSlots) {
      const picked = pickedBySlot.get(slot)?.[tier];
      if (!picked) continue;
      lines.push(buildQuoteLineItem(slot, picked, scale, tier === 'better' ? 0.85 : 0.8));
    }

    const summary = summarizeRoomQuote(lines, scale);
    const swatchUrls = [
      ...new Set(
        lines
          .map((l) => l.candidate.imageUrl)
          .filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u)),
      ),
    ].slice(0, 2);
    const combinedBrief = lines.length
      ? `Apply this ${TIER_META[tier].label} material package to this ${roomKind}: ${lines
          .slice(0, 3)
          .map((l) => `${l.slotLabel} -> ${l.candidate.title}`)
          .join('; ')}. Keep existing room layout, windows, architecture, and camera angle unchanged.`.slice(
          0,
          500,
        )
      : `Refresh this ${roomKind} in a ${TIER_META[tier].label} finish package.`;

    return {
      tier,
      label: TIER_META[tier].label,
      tagline: TIER_META[tier].tagline,
      lines,
      totals: summary.totals,
      combinedBrief,
      primarySwatchUrl: swatchUrls[0] ?? null,
      swatchUrls,
    };
  });
}

export type ParsedBidLine = {
  description: string;
  category:
    | 'floor'
    | 'tile'
    | 'countertop'
    | 'fixture'
    | 'lighting'
    | 'door-window'
    | 'plumbing'
    | 'electrical'
    | 'demo'
    | 'labor'
    | 'permit'
    | 'other';
  quotedUsd: number;
  quantity: number | null;
  unit: string | null;
};

export type AuditedBidLine = ParsedBidLine & {
  verdict: 'fair' | 'high' | 'low' | 'unverified';
  benchmarkLowUsd: number | null;
  benchmarkHighUsd: number | null;
  note: string;
};

export type StudioBudgetContext = {
  materialsUsd: number;
  laborLowUsd?: number;
  laborHighUsd?: number;
  activeTierLabel?: string | null;
  itemCount?: number;
};

export type StudioComparisonSummary = {
  studioMaterialsUsd: number;
  studioTotalLowUsd: number;
  studioTotalHighUsd: number;
  varianceVsLowUsd: number;
  varianceVsHighUsd: number;
  activeTierLabel: string | null;
  summary: string;
};

export type BidAuditReport = {
  totalQuotedUsd: number;
  benchmarkLowUsd: number;
  benchmarkHighUsd: number;
  overallStatus: 'looks-fair' | 'review-markups' | 'incomplete-scope';
  lines: AuditedBidLine[];
  missingScopeFlags: string[];
  negotiationQuestions: string[];
  studioComparison: StudioComparisonSummary | null;
  disclaimer: string;
};

const ROUND2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Audit parsed contractor quote lines against live retail catalog ranges and
 * room area benchmarks. Produces transparent, evidence-backed verdicts and
 * ready-to-send contractor clarification questions.
 */
export function auditContractorBid(
  parsedLines: ParsedBidLine[],
  roomContext: {
    floorSqFt: number;
    roomKind: string;
    catalogRanges: Partial<Record<SwapSlot, { minUnitUsd: number; maxUnitUsd: number; unit: string }>>;
    studioBudget?: StudioBudgetContext;
  },
): BidAuditReport {
  const area = Math.max(30, roomContext.floorSqFt || 100);
  const lines: AuditedBidLine[] = parsedLines.map((line) => {
    const qty = line.quantity && line.quantity > 0 ? line.quantity : null;
    let low: number | null = null;
    let high: number | null = null;
    let note = 'No live catalog benchmark for this custom scope; verify with 2–3 local bids.';

    const catRange =
      line.category === 'floor' ||
      line.category === 'tile' ||
      line.category === 'countertop' ||
      line.category === 'fixture' ||
      line.category === 'lighting' ||
      line.category === 'door-window'
        ? roomContext.catalogRanges[line.category]
        : undefined;

    if (catRange && (line.category === 'floor' || line.category === 'tile' || line.category === 'countertop')) {
      const targetSqFt =
        qty && (!line.unit || /sf|sq/i.test(line.unit))
          ? qty
          : line.category === 'countertop'
            ? Math.round(area * 0.28)
            : area;
      const wasteSqFt = targetSqFt * 1.1;
      // Material + typical install band combined (since contractor lines often bundle both)
      const laborLow = line.category === 'floor' ? 2.5 : line.category === 'tile' ? 8 : 35;
      const laborHigh = line.category === 'floor' ? 5 : line.category === 'tile' ? 16 : 70;
      low = Math.round(wasteSqFt * catRange.minUnitUsd + targetSqFt * laborLow);
      high = Math.round(wasteSqFt * catRange.maxUnitUsd + targetSqFt * laborHigh);
      note = `Live catalog materials ($${catRange.minUnitUsd.toFixed(2)}–$${catRange.maxUnitUsd.toFixed(2)}/sf) + rough install allowance for ~${targetSqFt} sq ft.`;
    } else if (catRange && (line.category === 'fixture' || line.category === 'lighting' || line.category === 'door-window')) {
      const count = qty ?? (line.category === 'lighting' ? 4 : 1);
      const laborLow = line.category === 'lighting' ? 125 : 180;
      const laborHigh = line.category === 'lighting' ? 250 : 400;
      low = Math.round(count * (catRange.minUnitUsd + laborLow));
      high = Math.round(count * (catRange.maxUnitUsd + laborHigh));
      note = `Live catalog unit price ($${catRange.minUnitUsd.toFixed(0)}–$${catRange.maxUnitUsd.toFixed(0)}/ea) + install allowance × ${count}.`;
    } else if (line.category === 'demo') {
      low = Math.round(Math.max(350, area * 3));
      high = Math.round(Math.max(1200, area * 12));
      note = 'Typical residential interior tear-out & haul-away planning range.';
    } else if (line.category === 'plumbing') {
      low = 650;
      high = 3200;
      note = 'Typical fixture rough-in / trim-out planning band (varies heavily if moving drain stacks).';
    } else if (line.category === 'electrical') {
      low = 450;
      high = 2400;
      note = 'Typical room circuit / GFCI / lighting rough-in planning band.';
    } else if (line.category === 'permit') {
      low = 150;
      high = 950;
      note = 'Typical municipal residential remodel permit range — verify with local building dept.';
    }

    let verdict: AuditedBidLine['verdict'] = 'unverified';
    if (low !== null && high !== null) {
      if (line.quotedUsd > high * 1.25) {
        verdict = 'high';
        note = `Above rough market band ($${low.toLocaleString()}–$${high.toLocaleString()}). ${note}`;
      } else if (line.quotedUsd < low * 0.65) {
        verdict = 'low';
        note = `Unusually low vs. market band ($${low.toLocaleString()}–$${high.toLocaleString()}) — confirm materials & prep aren't excluded.`;
      } else {
        verdict = 'fair';
      }
    }

    return {
      ...line,
      verdict,
      benchmarkLowUsd: low,
      benchmarkHighUsd: high,
      note,
    };
  });

  const allText = parsedLines.map((l) => `${l.category} ${l.description}`).join(' ').toLowerCase();
  const missingScopeFlags: string[] = [];
  if (!/permit|inspection/.test(allText)) {
    missingScopeFlags.push('No permit or inspection fee listed — confirm who pulls permits and whether fees are extra.');
  }
  if (!/demo|disposal|dumpster|haul|trash|debris/.test(allText)) {
    missingScopeFlags.push('No demolition or debris haul-away listed — confirm disposal is included to avoid surprise charges.');
  }
  if (
    /bath|shower|tile/.test(`${roomContext.roomKind} ${allText}`) &&
    !/waterproof|kerdi|redgard|membrane|backer/.test(allText)
  ) {
    missingScopeFlags.push('Tile/wet-area work listed without specifying waterproofing membrane or cement backer board.');
  }
  if (!/warranty|guarantee/.test(allText)) {
    missingScopeFlags.push('Ask for written workmanship warranty length and exact payment milestone schedule (avoid >20% up front).');
  }

  const totalQuotedUsd = ROUND2(lines.reduce((s, l) => s + l.quotedUsd, 0));
  const benchmarkLowUsd = Math.round(
    lines.reduce((s, l) => s + (l.benchmarkLowUsd ?? l.quotedUsd * 0.85), 0),
  );
  const benchmarkHighUsd = Math.round(
    lines.reduce((s, l) => s + (l.benchmarkHighUsd ?? l.quotedUsd * 1.15), 0),
  );

  let studioComparison: StudioComparisonSummary | null = null;
  const sb = roomContext.studioBudget;
  if (sb && Number.isFinite(sb.materialsUsd) && sb.materialsUsd > 0) {
    const studioMaterialsUsd = Math.round(sb.materialsUsd);
    const laborLow = Math.max(0, Math.round(sb.laborLowUsd ?? studioMaterialsUsd * 0.45));
    const laborHigh = Math.max(laborLow, Math.round(sb.laborHighUsd ?? studioMaterialsUsd * 0.9));
    const studioTotalLowUsd = studioMaterialsUsd + laborLow;
    const studioTotalHighUsd = studioMaterialsUsd + laborHigh;
    const varianceVsLowUsd = Math.round(totalQuotedUsd - studioTotalLowUsd);
    const varianceVsHighUsd = Math.round(totalQuotedUsd - studioTotalHighUsd);
    const tierNote = sb.activeTierLabel ? ` (${sb.activeTierLabel})` : '';
    const summary =
      varianceVsHighUsd > 0
        ? `Contractor bid is $${varianceVsHighUsd.toLocaleString()} above your Studio plan${tierNote} + rough install band.`
        : varianceVsLowUsd < 0
          ? `Contractor bid is $${Math.abs(varianceVsLowUsd).toLocaleString()} below your Studio plan${tierNote} + rough install band — double-check material allowances.`
          : `Contractor bid falls within your Studio plan${tierNote} + rough install band.`;
    studioComparison = {
      studioMaterialsUsd,
      studioTotalLowUsd,
      studioTotalHighUsd,
      varianceVsLowUsd,
      varianceVsHighUsd,
      activeTierLabel: sb.activeTierLabel ?? null,
      summary,
    };
  }

  const highLines = lines.filter((l) => l.verdict === 'high');
  const lowLines = lines.filter((l) => l.verdict === 'low');

  const negotiationQuestions: string[] = [];
  if (highLines.length) {
    const top = highLines[0]!;
    negotiationQuestions.push(
      `Can you break out material vs. labor on "${top.description}" ($${top.quotedUsd.toLocaleString()}) and share the exact SKU or brand allowance?`,
    );
  }
  if (studioComparison && studioComparison.varianceVsHighUsd > studioComparison.studioTotalHighUsd * 0.2) {
    negotiationQuestions.push(
      `Our target finish package${studioComparison.activeTierLabel ? ` (${studioComparison.activeTierLabel})` : ''} is ~$${studioComparison.studioMaterialsUsd.toLocaleString()} in dated retail materials — can we supply selected finishes directly or align allowances to those SKUs?`,
    );
  }
  if (lowLines.length) {
    const lowItem = lowLines[0]!;
    negotiationQuestions.push(
      `For "${lowItem.description}" ($${lowItem.quotedUsd.toLocaleString()}), does that include both materials and installation, or are materials owner-supplied?`,
    );
  }
  if (missingScopeFlags.length) {
    negotiationQuestions.push(
      `Are demolition/debris haul-away, waterproofing prep, and municipal permits included in the $${totalQuotedUsd.toLocaleString()} total, or billed separately?`,
    );
  }
  negotiationQuestions.push(
    `Can we tie progress payments to completed inspection & installation milestones (e.g., 10% deposit, 30% rough-in, 35% finishes, 25% final walkthrough)?`,
  );

  const overallStatus: BidAuditReport['overallStatus'] =
    highLines.length > 0
      ? 'review-markups'
      : missingScopeFlags.length >= 3
        ? 'incomplete-scope'
        : 'looks-fair';

  return {
    totalQuotedUsd,
    benchmarkLowUsd,
    benchmarkHighUsd,
    overallStatus,
    lines,
    missingScopeFlags,
    negotiationQuestions: negotiationQuestions.slice(0, 5),
    studioComparison,
    disclaimer:
      'Indicative comparison using dated consumer material listings and rough US install ranges — not a binding appraisal. Always compare 2–3 licensed local bids.',
  };
}
