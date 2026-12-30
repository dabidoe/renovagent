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
};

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

  return tiers.map((tier) => {
    const lines: QuoteLineItem[] = [];
    for (const slot of targetSlots) {
      const rawPool = (poolsBySlot[slot] ?? []).filter(
        (c) => c.unitPrice > 0 && c.packagePrice > 0,
      );
      if (!rawPool.length) continue;
      // Sort ascending by unitPrice; prefer photographed options within similar price bands.
      const sorted = [...rawPool].sort((a, b) => a.unitPrice - b.unitPrice);
      let picked: CatalogSwapCandidate;
      if (sorted.length === 1) {
        picked = sorted[0]!;
      } else if (tier === 'good') {
        // Lowest-cost option (prefer photographed among bottom 3 if available)
        const bottom = sorted.slice(0, Math.min(3, sorted.length));
        picked = bottom.find((c) => c.imageUrl) ?? bottom[0]!;
      } else if (tier === 'best') {
        // Highest-tier option (prefer photographed among top 3 if available)
        const top = sorted.slice(Math.max(0, sorted.length - 3)).reverse();
        picked = top.find((c) => c.imageUrl) ?? top[0]!;
      } else {
        // Mid-range option around median — check exact median first so tiers stay distinct.
        const midIdx = Math.floor(sorted.length / 2);
        const candidates = [sorted[midIdx], sorted[midIdx + 1], sorted[midIdx - 1]].filter(
          (c): c is CatalogSwapCandidate => Boolean(c),
        );
        picked = candidates.find((c) => c.imageUrl) ?? sorted[midIdx]!;
      }
      lines.push(buildQuoteLineItem(slot, picked, scale, tier === 'better' ? 0.85 : 0.8));
    }

    const summary = summarizeRoomQuote(lines, scale);
    const primaryWithPhoto = lines.find((l) => l.candidate.imageUrl)?.candidate ?? null;
    const combinedBrief = lines.length
      ? `Apply this ${TIER_META[tier].label} material package to this ${roomKind}: ${lines
          .slice(0, 2)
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
      primarySwatchUrl: primaryWithPhoto?.imageUrl ?? null,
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

export type BidAuditReport = {
  totalQuotedUsd: number;
  benchmarkLowUsd: number;
  benchmarkHighUsd: number;
  overallStatus: 'looks-fair' | 'review-markups' | 'incomplete-scope';
  lines: AuditedBidLine[];
  missingScopeFlags: string[];
  negotiationQuestions: string[];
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

  const highLines = lines.filter((l) => l.verdict === 'high');
  const lowLines = lines.filter((l) => l.verdict === 'low');

  const negotiationQuestions: string[] = [];
  if (highLines.length) {
    const top = highLines[0]!;
    negotiationQuestions.push(
      `Can you break out material vs. labor on "${top.description}" ($${top.quotedUsd.toLocaleString()}) and share the exact SKU or brand allowance?`,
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
    negotiationQuestions: negotiationQuestions.slice(0, 4),
    disclaimer:
      'Indicative comparison using dated consumer material listings and rough US install ranges — not a binding appraisal. Always compare 2–3 licensed local bids.',
  };
}
