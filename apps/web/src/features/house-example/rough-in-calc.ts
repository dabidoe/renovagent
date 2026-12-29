import type { StudioItem } from '@renovagent/contracts';

export type RoughInCatalogItem = {
  id: string;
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
  sourceUrl: string | null;
};

export type RoughInRoomPreset = 'bathroom' | 'kitchen' | 'general';

export type RoughInDraft = {
  // Plumbing
  includePlumbing: boolean;
  stackDistanceFt: number;
  drainSizeIn: 2 | 3 | 4;
  fixtureStops: number;
  includeToiletFlange: boolean;
  // Electrical
  includeElectrical: boolean;
  panelDistanceFt: number;
  circuits20A: number;
  circuits15A: number;
  gfciCount: number;
  boxCount: number;
  includeExhaustFan: boolean;
  // Framing & substrate
  includeFraming: boolean;
  backerSheets: number;
  newWallLf: number;
  // Demo, disposal & permits
  includeDemoPermit: boolean;
  demoDisposalUsd: number;
  permitFeeUsd: number;
};

export type RoughInLine = {
  trade: 'plumbing' | 'electrical' | 'framing' | 'demo-permit';
  name: string;
  quantity: number;
  unitLabel: string;
  unitPriceUsd: number;
  totalUsd: number;
  pricingSource: 'catalog' | 'rough-allowance';
  sourceNote: string;
  sourceUrl?: string;
};

export function inferRoomPreset(roomTitle: string): RoughInRoomPreset {
  if (/bath|powder|shower|toilet/i.test(roomTitle)) return 'bathroom';
  if (/kitchen|pantry|galley/i.test(roomTitle)) return 'kitchen';
  return 'general';
}

export function defaultRoughInDraft(
  roomTitle: string,
  tileWallSqFt = 0,
): RoughInDraft {
  const preset = inferRoomPreset(roomTitle);
  const defaultBacker = tileWallSqFt > 0 ? Math.max(2, Math.ceil((tileWallSqFt * 1.1) / 15)) : preset === 'bathroom' ? 6 : 0;
  if (preset === 'bathroom') {
    return {
      includePlumbing: true,
      stackDistanceFt: 10,
      drainSizeIn: 3,
      fixtureStops: 3, // toilet + hot/cold vanity
      includeToiletFlange: true,
      includeElectrical: true,
      panelDistanceFt: 35,
      circuits20A: 1,
      circuits15A: 1,
      gfciCount: 1,
      boxCount: 4,
      includeExhaustFan: true,
      includeFraming: defaultBacker > 0,
      backerSheets: defaultBacker,
      newWallLf: 0,
      includeDemoPermit: true,
      demoDisposalUsd: 450,
      permitFeeUsd: 250,
    };
  }
  if (preset === 'kitchen') {
    return {
      includePlumbing: true,
      stackDistanceFt: 8,
      drainSizeIn: 2,
      fixtureStops: 3, // hot/cold sink + dishwasher
      includeToiletFlange: false,
      includeElectrical: true,
      panelDistanceFt: 40,
      circuits20A: 2,
      circuits15A: 1,
      gfciCount: 2,
      boxCount: 6,
      includeExhaustFan: false,
      includeFraming: false,
      backerSheets: 0,
      newWallLf: 0,
      includeDemoPermit: true,
      demoDisposalUsd: 650,
      permitFeeUsd: 350,
    };
  }
  return {
    includePlumbing: false,
    stackDistanceFt: 0,
    drainSizeIn: 2,
    fixtureStops: 0,
    includeToiletFlange: false,
    includeElectrical: true,
    panelDistanceFt: 35,
    circuits20A: 0,
    circuits15A: 1,
    gfciCount: 0,
    boxCount: 4,
    includeExhaustFan: false,
    includeFraming: false,
    backerSheets: 0,
    newWallLf: 0,
    includeDemoPermit: false,
    demoDisposalUsd: 300,
    permitFeeUsd: 0,
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function pickCatalogMatch(
  catalog: RoughInCatalogItem[],
  predicate: (item: RoughInCatalogItem) => boolean,
): RoughInCatalogItem | null {
  const hits = catalog.filter((c) => c.unitPrice > 0 && c.packagePrice > 0 && predicate(c));
  if (!hits.length) return null;
  hits.sort((a, b) => a.unitPrice - b.unitPrice);
  return hits[0]!;
}

/**
 * Compute rough-in and trade cost lines from user-editable distances and counts,
 * matching live D1 rough-in SKUs (wire, electrical, framing) wherever available
 * and tagging unverified allowances transparently.
 */
export function computeRoughInEstimate(
  draft: RoughInDraft,
  catalog: RoughInCatalogItem[] = [],
): {
  lines: RoughInLine[];
  totals: {
    plumbingUsd: number;
    electricalUsd: number;
    framingUsd: number;
    demoPermitUsd: number;
    totalUsd: number;
  };
  slopeNote: string | null;
} {
  const lines: RoughInLine[] = [];

  // 1. Plumbing rough-in
  if (draft.includePlumbing) {
    const runFt = Math.max(0, draft.stackDistanceFt);
    if (runFt > 0) {
      const drainFt = Math.ceil((runFt * 1.15) / 10) * 10;
      const drainUnitUsd = draft.drainSizeIn === 4 ? 3.8 : draft.drainSizeIn === 3 ? 2.6 : 1.75;
      lines.push({
        trade: 'plumbing',
        name: `${draft.drainSizeIn}″ PVC DWV drain/vent pipe (${drainFt} ft run to stack)`,
        quantity: drainFt,
        unitLabel: 'ft',
        unitPriceUsd: drainUnitUsd,
        totalUsd: round2(drainFt * drainUnitUsd),
        pricingSource: 'rough-allowance',
        sourceNote: 'Rough planning allowance (incl. 15% fittings/waste)',
      });
      const pexFt = Math.ceil((runFt * 2 * 1.15) / 10) * 10;
      lines.push({
        trade: 'plumbing',
        name: `1/2″ PEX hot & cold supply lines (${pexFt} ft total)`,
        quantity: pexFt,
        unitLabel: 'ft',
        unitPriceUsd: 0.75,
        totalUsd: round2(pexFt * 0.75),
        pricingSource: 'rough-allowance',
        sourceNote: 'Rough planning allowance (hot + cold + 15% waste)',
      });
      lines.push({
        trade: 'plumbing',
        name: `DWV elbows, wyes, couplings, primer & cement kit`,
        quantity: 1,
        unitLabel: 'kit',
        unitPriceUsd: draft.drainSizeIn >= 3 ? 65 : 42,
        totalUsd: draft.drainSizeIn >= 3 ? 65 : 42,
        pricingSource: 'rough-allowance',
        sourceNote: 'Rough fittings allowance',
      });
    }
    if (draft.fixtureStops > 0) {
      lines.push({
        trade: 'plumbing',
        name: `Quarter-turn shut-off valves & braided supply lines`,
        quantity: draft.fixtureStops,
        unitLabel: 'each',
        unitPriceUsd: 24,
        totalUsd: round2(draft.fixtureStops * 24),
        pricingSource: 'rough-allowance',
        sourceNote: 'Rough allowance ($24/valve + line)',
      });
    }
    if (draft.includeToiletFlange) {
      lines.push({
        trade: 'plumbing',
        name: `Closet flange, wax ring & bolt kit`,
        quantity: 1,
        unitLabel: 'kit',
        unitPriceUsd: 28,
        totalUsd: 28,
        pricingSource: 'rough-allowance',
        sourceNote: 'Rough allowance',
      });
    }
  }

  // 2. Electrical rough-in (matches live D1 wire & electrical SKUs when available)
  if (draft.includeElectrical) {
    const runFt = Math.max(0, draft.panelDistanceFt);
    const wire12 = pickCatalogMatch(
      catalog,
      (c) => c.category === 'wire' && /\b12\/2\b/i.test(c.title) && c.priceUnit === 'ft',
    );
    const wire14 = pickCatalogMatch(
      catalog,
      (c) => c.category === 'wire' && /\b14\/2\b/i.test(c.title) && c.priceUnit === 'ft',
    );
    const gfciSku = pickCatalogMatch(
      catalog,
      (c) => c.category === 'electrical' && /gfci|receptacle|outlet/i.test(c.title),
    );

    if (draft.circuits20A > 0 && runFt > 0) {
      const ft = Math.ceil(runFt * draft.circuits20A * 1.15);
      const unitUsd = wire12 ? wire12.unitPrice : 0.78;
      lines.push({
        trade: 'electrical',
        name: wire12
          ? `${wire12.title} (${draft.circuits20A} × 20A circuit)`
          : `12/2 NM-B Romex wire (${draft.circuits20A} × 20A circuit)`,
        quantity: ft,
        unitLabel: 'ft',
        unitPriceUsd: unitUsd,
        totalUsd: round2(ft * unitUsd),
        pricingSource: wire12 ? 'catalog' : 'rough-allowance',
        sourceNote: wire12
          ? `${wire12.seller} · $${wire12.unitPrice.toFixed(2)}/ft (${wire12.observationDate})`
          : 'Rough allowance (+15% slack)',
        ...(wire12?.sourceUrl ? { sourceUrl: wire12.sourceUrl } : {}),
      });
    }
    if (draft.circuits15A > 0 && runFt > 0) {
      const ft = Math.ceil(runFt * draft.circuits15A * 1.15);
      const unitUsd = wire14 ? wire14.unitPrice : 0.54;
      lines.push({
        trade: 'electrical',
        name: wire14
          ? `${wire14.title} (${draft.circuits15A} × 15A lighting circuit)`
          : `14/2 NM-B Romex wire (${draft.circuits15A} × 15A lighting circuit)`,
        quantity: ft,
        unitLabel: 'ft',
        unitPriceUsd: unitUsd,
        totalUsd: round2(ft * unitUsd),
        pricingSource: wire14 ? 'catalog' : 'rough-allowance',
        sourceNote: wire14
          ? `${wire14.seller} · $${wire14.unitPrice.toFixed(2)}/ft (${wire14.observationDate})`
          : 'Rough allowance (+15% slack)',
        ...(wire14?.sourceUrl ? { sourceUrl: wire14.sourceUrl } : {}),
      });
    }
    if (draft.gfciCount > 0) {
      const unitUsd = gfciSku ? gfciSku.unitPrice : 22;
      lines.push({
        trade: 'electrical',
        name: gfciSku ? gfciSku.title : `20A Tamper-Resistant GFCI outlet`,
        quantity: draft.gfciCount,
        unitLabel: 'each',
        unitPriceUsd: unitUsd,
        totalUsd: round2(draft.gfciCount * unitUsd),
        pricingSource: gfciSku ? 'catalog' : 'rough-allowance',
        sourceNote: gfciSku
          ? `${gfciSku.seller} (${gfciSku.observationDate})`
          : 'Rough allowance',
        ...(gfciSku?.sourceUrl ? { sourceUrl: gfciSku.sourceUrl } : {}),
      });
    }
    if (draft.boxCount > 0) {
      lines.push({
        trade: 'electrical',
        name: `Electrical outlet/switch boxes, staples & connectors`,
        quantity: draft.boxCount,
        unitLabel: 'each',
        unitPriceUsd: 5.5,
        totalUsd: round2(draft.boxCount * 5.5),
        pricingSource: 'rough-allowance',
        sourceNote: 'Rough allowance',
      });
    }
    if (draft.includeExhaustFan) {
      lines.push({
        trade: 'electrical',
        name: `Quiet bath exhaust fan (80–110 CFM) + 4″ insulated duct kit`,
        quantity: 1,
        unitLabel: 'kit',
        unitPriceUsd: 165,
        totalUsd: 165,
        pricingSource: 'rough-allowance',
        sourceNote: 'Rough allowance',
      });
    }
  }

  // 3. Framing & substrate (matches live D1 framing SKUs when available)
  if (draft.includeFraming) {
    const sheetSku = pickCatalogMatch(
      catalog,
      (c) =>
        c.category === 'framing' &&
        c.priceUnit === 'sheet' &&
        /drywall|gypsum|cement|backer|mold|moisture/i.test(c.title),
    );
    const studSku = pickCatalogMatch(
      catalog,
      (c) => c.category === 'framing' && /2x4|2 x 4|stud/i.test(c.title),
    );
    if (draft.backerSheets > 0) {
      const unitUsd = sheetSku ? sheetSku.unitPrice : 18.5;
      lines.push({
        trade: 'framing',
        name: sheetSku ? sheetSku.title : `Moisture-resistant drywall / cement backer sheet`,
        quantity: draft.backerSheets,
        unitLabel: 'sheet',
        unitPriceUsd: unitUsd,
        totalUsd: round2(draft.backerSheets * unitUsd),
        pricingSource: sheetSku ? 'catalog' : 'rough-allowance',
        sourceNote: sheetSku
          ? `${sheetSku.seller} (${sheetSku.observationDate})`
          : 'Rough allowance',
        ...(sheetSku?.sourceUrl ? { sourceUrl: sheetSku.sourceUrl } : {}),
      });
    }
    if (draft.newWallLf > 0) {
      const studs = Math.max(4, Math.ceil(draft.newWallLf * 1.15));
      const unitUsd = studSku ? studSku.unitPrice : 4.5;
      lines.push({
        trade: 'framing',
        name: studSku ? studSku.title : `2×4×8′ framing studs & plates (${draft.newWallLf} lf wall)`,
        quantity: studs,
        unitLabel: 'each',
        unitPriceUsd: unitUsd,
        totalUsd: round2(studs * unitUsd),
        pricingSource: studSku ? 'catalog' : 'rough-allowance',
        sourceNote: studSku
          ? `${studSku.seller} (${studSku.observationDate})`
          : 'Rough allowance',
        ...(studSku?.sourceUrl ? { sourceUrl: studSku.sourceUrl } : {}),
      });
    }
  }

  // 4. Demo, disposal & permits
  if (draft.includeDemoPermit) {
    if (draft.demoDisposalUsd > 0) {
      lines.push({
        trade: 'demo-permit',
        name: `Demolition, debris haul-away & disposal`,
        quantity: 1,
        unitLabel: 'allowance',
        unitPriceUsd: draft.demoDisposalUsd,
        totalUsd: round2(draft.demoDisposalUsd),
        pricingSource: 'rough-allowance',
        sourceNote: 'User-editable allowance',
      });
    }
    if (draft.permitFeeUsd > 0) {
      lines.push({
        trade: 'demo-permit',
        name: `Building / plumbing / electrical permit fees`,
        quantity: 1,
        unitLabel: 'allowance',
        unitPriceUsd: draft.permitFeeUsd,
        totalUsd: round2(draft.permitFeeUsd),
        pricingSource: 'rough-allowance',
        sourceNote: 'Varies by municipality — verify locally',
      });
    }
  }

  const sumTrade = (trade: RoughInLine['trade']) =>
    round2(lines.filter((l) => l.trade === trade).reduce((s, l) => s + l.totalUsd, 0));

  const plumbingUsd = sumTrade('plumbing');
  const electricalUsd = sumTrade('electrical');
  const framingUsd = sumTrade('framing');
  const demoPermitUsd = sumTrade('demo-permit');

  const slopeNote =
    draft.includePlumbing && draft.stackDistanceFt > 0
      ? draft.drainSizeIn >= 3
        ? `${draft.drainSizeIn}″ drain run (${draft.stackDistanceFt} ft): typical slope 1/8″–1/4″ per ft (${round2(draft.stackDistanceFt * 0.125)}″–${round2(draft.stackDistanceFt * 0.25)}″ total drop) — verify with local code & licensed plumber.`
        : `2″ drain run (${draft.stackDistanceFt} ft): typical slope 1/4″ per ft (${round2(draft.stackDistanceFt * 0.25)}″ total drop) — verify with local code & licensed plumber.`
      : null;

  return {
    lines,
    totals: {
      plumbingUsd,
      electricalUsd,
      framingUsd,
      demoPermitUsd,
      totalUsd: round2(plumbingUsd + electricalUsd + framingUsd + demoPermitUsd),
    },
    slopeNote,
  };
}

export function roughInLinesToStudioItems(lines: RoughInLine[]): StudioItem[] {
  return lines.map((line) => ({
    id: crypto.randomUUID(),
    name: `${line.name} [${line.trade}]`.slice(0, 200),
    category: line.trade === 'electrical' ? 'lighting' : 'other',
    action: 'add',
    quantity: line.quantity,
    unitAllowanceMinor: Math.round(line.unitPriceUsd * 100),
    allowanceSource: 'owner',
    ...(line.sourceUrl ? { url: line.sourceUrl } : {}),
  }));
}
