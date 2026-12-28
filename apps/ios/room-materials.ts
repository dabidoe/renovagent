import { retailInspoCatalog } from '../../fixtures/catalog/retail-inspo-2026-10.js';
import { retailReferenceCatalog } from '../../fixtures/catalog/retail-reference-2026-10.js';
import { sameUnit } from '../../packages/core/src/commerce/plans.js';
import { lineTotalMinor, purchaseUnits } from '../../packages/core/src/commerce/pricing.js';

type FloorType = 'either' | 'vinyl-plank' | 'engineered-hardwood';
type Requirement = { quantity: number | null; basis: string };

const catalogs = [retailReferenceCatalog, retailInspoCatalog];
const products = new Map(
  catalogs.flatMap((catalog) => catalog.products.map((product) => [product.id, product])),
);
const offers = catalogs.flatMap((catalog) => catalog.offers);
const observations = new Map(
  catalogs
    .flatMap((catalog) => catalog.observations)
    .sort((a, b) => a.observedAt.localeCompare(b.observedAt))
    .map((observation) => [observation.offerId, observation]),
);

// These paint records point at specific sale variants. The other catalog
// entries are paint families or use the product name as a placeholder SKU.
const paintVariants = new Set([
  'rr-offer-paint-glidden-premium-flat',
  'rr-offer-paint-behr-ultra-flat',
  'rr-offer-paint-bm-regal-select-matte',
]);
const matchingNames: Record<string, RegExp> = {
  'light-oak': /light oak|pale oak|white oak/i,
  'white-oak': /white oak/i,
  'honey-oak': /honey oak|golden oak/i,
  walnut: /walnut/i,
  'gray-oak': /gr[ae]y[- ](?:washed |wash )?oak/i,
};

function materialsGroup(
  kind: 'paint' | 'floor',
  requirement: Requirement,
  paintTone: string,
  floorStyle: string,
  floorType: FloorType,
) {
  const options = offers.flatMap((offer) => {
    const product = products.get(offer.productId);
    const observation = observations.get(offer.id);
    if (
      !product ||
      !observation ||
      observation.source === 'example-import' ||
      observation.unitPrice.currency !== 'USD' ||
      observation.stock === 'out_of_stock' ||
      !offer.url?.startsWith('https://') ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(offer.sku) ||
      !sameUnit(offer.packUnit, 'sq ft') ||
      offer.packQuantity <= 0
    )
      return [];
    if (kind === 'paint') {
      if (product.category !== 'interior-paint' || !paintVariants.has(offer.id)) return [];
    } else if (
      !['vinyl-plank', 'engineered-hardwood'].includes(product.category) ||
      (floorType !== 'either' && floorType !== product.category) ||
      // The retained observation for this SKU reports a backorder.
      offer.id === 'ri-offer-lvp-coretec-plus-premium-ezra-oak'
    )
      return [];
    const minimum = offer.id === 'ri-offer-lvp-shaw-floorte-pro-paragon' ? 250 : null;
    const packs =
      requirement.quantity !== null && requirement.quantity > 0
        ? purchaseUnits(Math.max(requirement.quantity, minimum ?? 0), offer.packQuantity)
        : null;
    const subtotal =
      packs === null ? null : lineTotalMinor(packs, observation.unitPrice.amountMinor);
    const nameMatches =
      kind === 'floor'
        ? (matchingNames[floorStyle]?.test(product.name) ?? false)
        : paintTone === 'alabaster' && /ultra pure white|pure white base/i.test(product.name);
    return [
      {
        id: offer.id,
        sku: offer.sku,
        name: product.name,
        retailer: offer.retailer,
        storeName: offer.storeName ?? null,
        url: offer.url,
        category: product.category,
        sheen: typeof product.specs.sheen === 'string' ? product.specs.sheen : null,
        packCoverage: offer.packQuantity,
        packs,
        packPriceMinor: observation.unitPrice.amountMinor,
        lineTotalMinor: subtotal,
        observedAt: observation.observedAt.slice(0, 10),
        note: observation.note ?? null,
        minimum,
        nameMatches,
      },
    ];
  });
  options.sort(
    (a, b) =>
      Number(b.nameMatches) - Number(a.nameMatches) ||
      (a.lineTotalMinor ?? a.packPriceMinor) - (b.lineTotalMinor ?? b.packPriceMinor) ||
      a.id.localeCompare(b.id),
  );
  const preferred = options.find((option) => option.nameMatches);
  return {
    kind,
    ...requirement,
    options,
    proposedOfferId: preferred?.id ?? null,
  };
}

export function roomMaterialOptions(
  paint: Requirement,
  floor: Requirement,
  look: { paintTone: string; floorStyle: string; floorType: FloorType },
) {
  const { paintTone, floorStyle, floorType } = look;
  return {
    paint: materialsGroup('paint', paint, paintTone, floorStyle, floorType),
    floor: materialsGroup('floor', floor, paintTone, floorStyle, floorType),
  };
}
