import { roomMaterialOptions } from './room-materials.js';
import { FLOOR_STYLES } from '../../packages/core/src/commerce/floor-styles.js';
import { lineTotalMinor, purchaseUnits } from '../../packages/core/src/commerce/pricing.js';
import { livingRoomRequirements } from '../../packages/core/src/scope/living-room-refresh.js';
import { floorArea, round, type RecipeValues } from '../../packages/core/src/scope/recipe-kit.js';
import { roomModelFromPlan } from '../../packages/core/src/geometry/room-model.js';
import { floorOutline, summarizeFloorPlan } from '../../packages/core/src/scope/floor-plan.js';

export function roomScanGeometry(raw: unknown) {
  const model = roomModelFromPlan(raw);
  const summary = summarizeFloorPlan(raw);
  return {
    walls: model.walls,
    floorStyles: FLOOR_STYLES,
    outline: summary.floorAreaM2 === null ? null : floorOutline(model),
    summary,
  };
}

(
  globalThis as typeof globalThis & { roomScanGeometry: (json: string) => string }
).roomScanGeometry = (json: string) => {
  try {
    return JSON.stringify(roomScanGeometry(JSON.parse(json)));
  } catch (error) {
    return JSON.stringify({
      error: error instanceof Error ? error.message : 'This scan could not be read.',
    });
  }
};

type ScanSummary = Pick<
  ReturnType<typeof summarizeFloorPlan>,
  'floorAreaM2' | 'perimeterM' | 'ceilingHeightM'
>;

type EstimateMeasure = 'area' | 'perimeter' | 'height';

export type RoomEstimateInput = {
  scan: ScanSummary;
  checks: Record<EstimateMeasure, string>;
  paint: PriceInput;
  flooring: PriceInput;
  floorAllowance: string;
};

type PriceInput = {
  product: string;
  coverage: string;
  price: string;
  supplier: string;
  observedOn: string;
  needsReview?: boolean;
};

const METRES_PER_FOOT = 0.3048;
const FEET_PER_METRE = 1 / METRES_PER_FOOT;

function numberEntry(raw: string) {
  const text = raw.trim().replace(',', '.');
  return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : null;
}

function reviewed(raw: string, scanned: number | null, scale: number, label: string) {
  if (!raw.trim())
    return scanned == null || !Number.isFinite(scanned) ? undefined : scanned * scale;
  const amount = numberEntry(raw);
  if (amount === null || !Number.isFinite(amount) || amount <= 0 || amount > 100_000)
    throw new Error(`Enter a positive value for ${label}, or clear it to use the scan.`);
  return amount;
}

function priceLine(
  kind: 'paint' | 'floor',
  quantity: number | null,
  basis: string,
  input: PriceInput,
) {
  const coverage = numberEntry(input.coverage);
  const units =
    quantity !== null && coverage !== null && coverage > 0 && Number.isFinite(coverage)
      ? purchaseUnits(quantity, coverage)
      : null;
  const price = /^\d+(?:[.,]\d{1,2})?$/.test(input.price.trim()) ? numberEntry(input.price) : null;
  const usablePrice = price !== null && price <= 100_000;
  const date = input.observedOn;
  const observed = /^\d{4}-\d\d-\d\d/.test(date) ? date.slice(0, 10) : null;
  const reason =
    quantity === null
      ? 'Needs room measurements.'
      : units === null || !Number.isSafeInteger(units)
        ? 'Enter the stated coverage per pack.'
        : input.needsReview
          ? 'Confirm the price for the changed finish.'
          : !usablePrice
            ? 'Enter the price per pack.'
            : !input.product.trim() || !input.supplier.trim() || !observed
              ? 'Enter the product, supplier, and price date.'
              : null;
  const unitPriceMinor = usablePrice ? Math.round(price * 100) : null;
  const total = reason === null ? lineTotalMinor(units!, unitPriceMinor!) : null;
  return {
    kind,
    quantity,
    basis,
    coverage,
    product: input.product.trim(),
    supplier: input.supplier.trim(),
    observedOn: observed,
    packs: units,
    unitPriceMinor,
    lineTotalMinor: total !== null && Number.isSafeInteger(total) ? total : null,
    reason:
      total !== null && !Number.isSafeInteger(total) ? 'The total is too large to price.' : reason,
  };
}

type RoomFinishMeasurements = Pick<RoomEstimateInput, 'scan' | 'checks' | 'floorAllowance'>;

function finishRequirements(input: RoomFinishMeasurements) {
  const values: RecipeValues = {
    floorAreaSqFt: reviewed(
      input.checks.area,
      input.scan.floorAreaM2,
      FEET_PER_METRE ** 2,
      'floor area',
    ),
    floorPerimeterFt: reviewed(
      input.checks.perimeter,
      input.scan.perimeterM,
      FEET_PER_METRE,
      'perimeter',
    ),
    ceilingHeightFt: reviewed(
      input.checks.height,
      input.scan.ceilingHeightM,
      FEET_PER_METRE,
      'ceiling height',
    ),
  };
  const paint = livingRoomRequirements('wall-paint', values).find(
    (requirement) => requirement.id === 'wall-paint:paint',
  )!;
  const floor = floorArea(values);
  const allowance = input.floorAllowance.trim() ? numberEntry(input.floorAllowance) : null;
  if (input.floorAllowance.trim() && (allowance === null || allowance > 100))
    throw new Error('Enter a flooring allowance from 0–100%, or leave it blank.');
  const floorQuantity =
    floor.quantity === null ? null : round(floor.quantity * (1 + (allowance ?? 0) / 100));
  const floorBasis =
    allowance === null
      ? `${floor.quantityBasis} Before cuts and waste.`
      : `${floor.quantityBasis} Adds the entered ${allowance}% flooring allowance.`;
  return {
    paint: { quantity: paint.quantity, basis: paint.quantityBasis },
    floor: { quantity: floorQuantity, basis: floorBasis },
    allowance,
  };
}

export function roomScanEstimate(input: RoomEstimateInput) {
  const { paint, floor, allowance } = finishRequirements(input);
  const lines = [
    priceLine('paint', paint.quantity, paint.basis, input.paint),
    priceLine('floor', floor.quantity, floor.basis, input.flooring),
  ];
  const priced = lines.flatMap((line) =>
    line.lineTotalMinor === null ? [] : [line.lineTotalMinor],
  );
  return {
    lines,
    subtotalMinor: priced.length === 0 ? null : priced.reduce((sum, value) => sum + value, 0),
    allowance,
  };
}

(
  globalThis as typeof globalThis & { roomScanEstimate: (json: string) => string }
).roomScanEstimate = (json) => {
  try {
    return JSON.stringify(roomScanEstimate(JSON.parse(json)));
  } catch (error) {
    return JSON.stringify({
      error: error instanceof Error ? error.message : 'This estimate could not be calculated.',
    });
  }
};

export function roomMaterialsForLook(
  input: RoomFinishMeasurements & Parameters<typeof roomMaterialOptions>[2],
) {
  const { paint, floor } = finishRequirements(input);
  return roomMaterialOptions(paint, floor, input);
}

(
  globalThis as typeof globalThis & { roomMaterialsForLook: (json: string) => string }
).roomMaterialsForLook = (json: string) => {
  try {
    return JSON.stringify(roomMaterialsForLook(JSON.parse(json)));
  } catch (error) {
    return JSON.stringify({
      error: error instanceof Error ? error.message : 'The local catalog could not be opened.',
    });
  }
};
