import { useEffect, useMemo, useState } from 'react';
import type { StudioItem } from '@renovagent/contracts';
import { money } from './paint-floor.js';
import {
  computeRoughInEstimate,
  defaultRoughInDraft,
  roughInLinesToStudioItems,
  type RoughInCatalogItem,
  type RoughInDraft,
} from './rough-in-calc.js';
import './room-estimator.css';

export type EstimatorLine = {
  group: string;
  name: string;
  quantity: string;
  unitPriceMinor: number | null;
  totalMinor: number | null;
  url?: string;
};

type PaintSheen = 'Flat' | 'Eggshell' | 'Satin' | 'Semi-gloss';
type PaintGrade = 'builder' | 'standard' | 'premium';

const PAINT_GRADES: Record<PaintGrade, { label: string; usdPerGal: number; note: string }> = {
  builder: { label: 'Builder (~$34/gal)', usdPerGal: 34, note: 'Economy interior latex' },
  standard: { label: 'Standard (~$52/gal)', usdPerGal: 52, note: 'Mid-grade washable acrylic' },
  premium: {
    label: 'Premium / Bath (~$74/gal)',
    usdPerGal: 74,
    note: 'High-hide / moisture-resistant bath & kitchen',
  },
};

type EstimatorDraft = {
  doors: number;
  windows: number;
  countertopLf: number;
  tileWallSqFt: number;
  paintSheen: PaintSheen;
  paintGrade: PaintGrade;
  includePrimer: boolean;
  includeCeilingPaint: boolean;
  laborMode: 'flat' | 'sqft';
  laborValue: string;
  taxPct: number;
  deliveryUsd: string;
  contingencyPct: number;
};

const DEFAULT_DRAFT: EstimatorDraft = {
  doors: 1,
  windows: 2,
  countertopLf: 0,
  tileWallSqFt: 0,
  paintSheen: 'Eggshell',
  paintGrade: 'standard',
  includePrimer: false,
  includeCeilingPaint: false,
  laborMode: 'sqft',
  laborValue: '',
  taxPct: 0,
  deliveryUsd: '',
  contingencyPct: 10,
};

const TAX_PRESETS = [
  { label: '0%', value: 0 },
  { label: 'PA 6%', value: 6 },
  { label: 'NJ 6.625%', value: 6.625 },
  { label: 'NYC 8.875%', value: 8.875 },
];

const CONTINGENCY_PRESETS = [0, 10, 15];

function parseMoneyInput(raw: string): number {
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function csvCell(value: string | number | null | undefined) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function RoomEstimator({
  storageScope,
  roomTitle,
  projectAddress,
  size,
  ceilingFt,
  finishesMinor,
  demoFloorReplaced = false,
  finishLines = [],
  items,
  onAddItems,
}: {
  storageScope: string;
  roomTitle: string;
  projectAddress: string;
  size?: { xFt: number; yFt: number };
  ceilingFt: number | null;
  finishesMinor: number;
  demoFloorReplaced?: boolean;
  finishLines?: EstimatorLine[];
  items: StudioItem[];
  onAddItems?: (added: StudioItem[]) => void;
}) {
  const storageKey = `renovagent.estimator.${storageScope}.v1`;
  const roughKey = `renovagent.estimator.rough.${storageScope}.v1`;
  const [draft, setDraft] = useState<EstimatorDraft>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(storageKey) || 'null');
      return parsed && typeof parsed === 'object' ? { ...DEFAULT_DRAFT, ...parsed } : DEFAULT_DRAFT;
    } catch {
      return DEFAULT_DRAFT;
    }
  });
  const [roughOpen, setRoughOpen] = useState(false);
  const [paintSpecOpen, setPaintSpecOpen] = useState(false);
  const [paintAdded, setPaintAdded] = useState(false);
  const [roughTab, setRoughTab] = useState<'plumbing' | 'electrical' | 'framing' | 'demo-permit'>(
    'plumbing',
  );
  const [roughDraft, setRoughDraft] = useState<RoughInDraft>(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem(roughKey) || 'null');
      const base = defaultRoughInDraft(roomTitle, 0);
      return parsed && typeof parsed === 'object' ? { ...base, ...parsed } : base;
    } catch {
      return defaultRoughInDraft(roomTitle, 0);
    }
  });
  const [roughCatalog, setRoughCatalog] = useState<RoughInCatalogItem[]>([]);
  const [roughAdded, setRoughAdded] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(roughKey, JSON.stringify(roughDraft));
    } catch {
      // Estimator still works without browser storage.
    }
  }, [roughKey, roughDraft]);

  useEffect(() => {
    if (!roughOpen || roughCatalog.length) return;
    let live = true;
    fetch('/api/materials/swaps?slot=rough-in&limit=60')
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { swaps?: RoughInCatalogItem[] } | null) => {
        if (live && Array.isArray(d?.swaps)) setRoughCatalog(d.swaps);
      })
      .catch(() => {
        // Allowances remain active when offline.
      });
    return () => {
      live = false;
    };
  }, [roughOpen, roughCatalog.length]);

  const roughEstimate = useMemo(
    () => computeRoughInEstimate(roughDraft, roughCatalog),
    [roughDraft, roughCatalog],
  );

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(draft));
    } catch {
      // Estimator still works without browser storage.
    }
  }, [storageKey, draft]);

  const floorSqFt = size ? size.xFt * size.yFt : null;
  const perimeterFt = size ? 2 * (size.xFt + size.yFt) : null;
  const heightFt = ceilingFt ?? 8;
  const grossWallSqFt = perimeterFt ? perimeterFt * heightFt : null;
  const openingDeduction = draft.doors * 21 + draft.windows * 15;
  const netWallSqFt = grossWallSqFt ? Math.max(0, grossWallSqFt - openingDeduction) : null;
  const netPaintGallons = netWallSqFt ? Math.max(1, Math.ceil((netWallSqFt * 2) / 350)) : null;
  const primerGallons = netWallSqFt ? Math.max(1, Math.ceil(netWallSqFt / 350)) : null;
  const ceilingGallons = floorSqFt ? Math.max(1, Math.ceil((floorSqFt * 2) / 350)) : null;
  const paintGradeSpec = PAINT_GRADES[draft.paintGrade] ?? PAINT_GRADES.standard;
  const paintSpecTotalUsd =
    (netPaintGallons ? netPaintGallons * paintGradeSpec.usdPerGal : 0) +
    (draft.includePrimer && primerGallons ? primerGallons * 32 : 0) +
    (draft.includeCeilingPaint && ceilingGallons ? ceilingGallons * 36 : 0);
  const countertopSqFt = draft.countertopLf > 0 ? +(draft.countertopLf * 2.125).toFixed(1) : 0;
  const tileWallWithWaste = draft.tileWallSqFt > 0 ? Math.ceil(draft.tileWallSqFt * 1.1) : 0;

  const itemsMinor = items.reduce((sum, item) => {
    if (item.action === 'keep' || item.quantity === null || item.unitAllowanceMinor === null) {
      return sum;
    }
    return sum + item.quantity * item.unitAllowanceMinor;
  }, 0);
  const materialsMinor = finishesMinor + itemsMinor;

  const laborNum = parseMoneyInput(draft.laborValue);
  const laborMinor =
    draft.laborMode === 'sqft'
      ? floorSqFt
        ? Math.round(laborNum * floorSqFt * 100)
        : 0
      : Math.round(laborNum * 100);
  const deliveryMinor = Math.round(parseMoneyInput(draft.deliveryUsd) * 100);
  const taxMinor = Math.round(materialsMinor * (draft.taxPct / 100));
  const preContingencyMinor = materialsMinor + laborMinor + deliveryMinor + taxMinor;
  const contingencyMinor = Math.round(
    (materialsMinor + laborMinor + deliveryMinor) * (draft.contingencyPct / 100),
  );
  const grandTotalMinor = preContingencyMinor + contingencyMinor;

  const allLines: EstimatorLine[] = [
    ...finishLines,
    ...items
      .filter((i) => i.action !== 'keep')
      .map((i) => ({
        group: 'Room list & swaps',
        name: i.name,
        quantity: i.quantity === null ? 'TBD' : String(i.quantity),
        unitPriceMinor: i.unitAllowanceMinor,
        totalMinor:
          i.quantity !== null && i.unitAllowanceMinor !== null
            ? i.quantity * i.unitAllowanceMinor
            : null,
        url: i.url,
      })),
  ];

  const exportCsv = () => {
    const rows: (string | number)[][] = [
      ['Renovagent Room Estimate', `${projectAddress} — ${roomTitle}`],
      [
        'Dimensions',
        size ? `${size.xFt} ft x ${size.yFt} ft (ceiling ${heightFt} ft)` : 'Not measured',
      ],
      ['Floor Area (sq ft)', floorSqFt ? floorSqFt.toFixed(1) : ''],
      ['Perimeter (linear ft)', perimeterFt ? perimeterFt.toFixed(1) : ''],
      ['Net Paintable Walls (sq ft)', netWallSqFt ? netWallSqFt.toFixed(1) : ''],
      ['Estimated Paint (2 coats, gal)', netPaintGallons ?? ''],
      [],
      ['Section', 'Item', 'Quantity', 'Unit Price (USD)', 'Line Total (USD)', 'Supplier URL'],
      ...allLines.map((line) => [
        line.group,
        line.name,
        line.quantity,
        line.unitPriceMinor === null ? '' : (line.unitPriceMinor / 100).toFixed(2),
        line.totalMinor === null ? '' : (line.totalMinor / 100).toFixed(2),
        line.url ?? '',
      ]),
      [],
      ['Summary', 'Materials subtotal', '', '', (materialsMinor / 100).toFixed(2), ''],
      [
        'Summary',
        draft.laborMode === 'sqft' && floorSqFt
          ? `Labor ($${laborNum.toFixed(2)}/sq ft x ${floorSqFt.toFixed(0)} sq ft)`
          : 'Labor (flat)',
        '',
        '',
        (laborMinor / 100).toFixed(2),
        '',
      ],
      ['Summary', `Sales tax (${draft.taxPct}%)`, '', '', (taxMinor / 100).toFixed(2), ''],
      ['Summary', 'Delivery', '', '', (deliveryMinor / 100).toFixed(2), ''],
      [
        'Summary',
        `Contingency (${draft.contingencyPct}%)`,
        '',
        '',
        (contingencyMinor / 100).toFixed(2),
        '',
      ],
      ['Summary', 'Estimated Total', '', '', (grandTotalMinor / 100).toFixed(2), ''],
    ];
    const csv = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    const slug = roomTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    link.href = url;
    link.download = `renovagent-${slug || 'room'}-estimate.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const printBidSheet = () => {
    const win = window.open('', '_blank', 'noopener,noreferrer');
    if (!win) return;
    const rowsHtml = allLines
      .map(
        (l) => `<tr>
          <td>${escapeHtml(l.group)}</td>
          <td>${escapeHtml(l.name)}${
            l.url ? ` <a href="${escapeHtml(l.url)}">Listing</a>` : ''
          }</td>
          <td class="num">${escapeHtml(l.quantity)}</td>
          <td class="num">${l.unitPriceMinor === null ? 'TBD' : money(l.unitPriceMinor)}</td>
          <td class="num">${l.totalMinor === null ? 'TBD' : money(l.totalMinor)}</td>
        </tr>`,
      )
      .join('');
    win.document.write(`<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<title>Renovagent Estimate — ${escapeHtml(roomTitle)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Inter', sans-serif; color: #161614; margin: 36px; line-height: 1.45; }
  header { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid #1f3a2e; padding-bottom: 12px; margin-bottom: 20px; }
  h1 { margin: 0; font-size: 22px; }
  .meta { color: #5c5a54; font-size: 13px; }
  .takeoffs { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 22px; }
  .box { border: 1px solid #e2dfd7; border-radius: 8px; padding: 10px 12px; }
  .box span { display: block; font-size: 11px; color: #5c5a54; text-transform: uppercase; letter-spacing: 0.04em; }
  .box strong { font-size: 16px; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 22px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2dfd7; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; color: #5c5a54; letter-spacing: 0.04em; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .summary { max-width: 340px; margin-left: auto; }
  .summary tr.total td { font-weight: 700; font-size: 15px; border-top: 2px solid #161614; }
  footer { margin-top: 28px; font-size: 11px; color: #5c5a54; border-top: 1px solid #e2dfd7; padding-top: 10px; }
</style></head><body>
<header>
  <div><h1>${escapeHtml(roomTitle)} — Renovation Estimate</h1><div class="meta">${escapeHtml(projectAddress)} · Generated ${new Date().toISOString().slice(0, 10)}</div></div>
  <div class="meta">renovagent.app</div>
</header>
<div class="takeoffs">
  <div class="box"><span>Floor area</span><strong>${floorSqFt ? `${floorSqFt.toFixed(0)} sq ft` : 'Needs size'}</strong></div>
  <div class="box"><span>Perimeter</span><strong>${perimeterFt ? `${perimeterFt.toFixed(0)} lf` : 'Needs size'}</strong></div>
  <div class="box"><span>Net walls</span><strong>${netWallSqFt ? `${netWallSqFt.toFixed(0)} sq ft` : 'Needs size'}</strong></div>
  <div class="box"><span>Paint (2 coats)</span><strong>${netPaintGallons ? `${netPaintGallons} gal` : 'Needs size'}</strong></div>
</div>
<table>
  <thead><tr><th>Section</th><th>Item / SKU</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Total</th></tr></thead>
  <tbody>${rowsHtml || '<tr><td colspan="5">No items added yet.</td></tr>'}</tbody>
</table>
<table class="summary">
  <tr><td>Materials subtotal</td><td class="num">${money(materialsMinor)}</td></tr>
  <tr><td>Labor (owner-entered)</td><td class="num">${money(laborMinor)}</td></tr>
  <tr><td>Sales tax (${draft.taxPct}%)</td><td class="num">${money(taxMinor)}</td></tr>
  <tr><td>Delivery</td><td class="num">${money(deliveryMinor)}</td></tr>
  <tr><td>Contingency (${draft.contingencyPct}%)</td><td class="num">${money(contingencyMinor)}</td></tr>
  <tr class="total"><td>Estimated total</td><td class="num">${money(grandTotalMinor)}</td></tr>
</table>
<footer>Planning estimate prepared in Renovagent. Dated supplier prices and owner-entered labor assumptions are not binding quotes — confirm site measurements, stock, and contractor pricing before ordering or starting work.</footer>
</body></html>`);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 250);
  };

  return (
    <section className="pf-estimator" aria-label="Automated room takeoff and budget calculator">
      <div className="pf-estimator-head">
        <div>
          <h3>Automated takeoffs &amp; full estimate</h3>
          <p>
            Auto-calculated from room dimensions
            {demoFloorReplaced ? ' · demo floor replaced by your selected SKU' : ''}.
          </p>
        </div>
        <div className="pf-estimator-exports">
          <button type="button" className="pf-est-btn" onClick={exportCsv}>
            Export CSV
          </button>
          <button type="button" className="pf-est-btn is-primary" onClick={printBidSheet}>
            Print / Save PDF
          </button>
        </div>
      </div>

      <div className="pf-takeoff-grid">
        <div className="pf-takeoff-card">
          <span>Floor (+10% waste)</span>
          <strong>{floorSqFt ? `${Math.ceil(floorSqFt * 1.1)} sq ft` : 'Needs size'}</strong>
          <small>{floorSqFt ? `${floorSqFt.toFixed(0)} sq ft net` : 'Enter W × L above'}</small>
        </div>
        <div className="pf-takeoff-card">
          <span>Trim / perimeter</span>
          <strong>{perimeterFt ? `${Math.ceil(perimeterFt)} lf` : 'Needs size'}</strong>
          <small>
            {perimeterFt
              ? `~${Math.ceil((perimeterFt * 1.1) / 8)} × 8′ strips`
              : 'Baseboard & wire'}
          </small>
        </div>
        <div className="pf-takeoff-card">
          <span>Net walls (minus openings)</span>
          <strong>{netWallSqFt ? `${Math.round(netWallSqFt)} sq ft` : 'Needs size'}</strong>
          <small>
            {netPaintGallons
              ? `${netPaintGallons} gal for 2 coats (${draft.doors}d · ${draft.windows}w)`
              : '21 sf/door · 15 sf/window'}
          </small>
        </div>
        <div className="pf-takeoff-card">
          <span>Counter &amp; wall tile</span>
          <strong>
            {countertopSqFt || tileWallWithWaste
              ? [
                  countertopSqFt ? `${countertopSqFt} sf counter` : '',
                  tileWallWithWaste ? `${tileWallWithWaste} sf tile` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'Optional'}
          </strong>
          <small>Enter linear ft / tile sq ft below</small>
        </div>
      </div>

      <div className="pf-estimator-inputs">
        <label>
          Doors
          <input
            type="number"
            min={0}
            max={12}
            value={draft.doors}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                doors: Math.max(0, Math.min(12, Number(e.target.value) || 0)),
              }))
            }
          />
        </label>
        <label>
          Windows
          <input
            type="number"
            min={0}
            max={20}
            value={draft.windows}
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                windows: Math.max(0, Math.min(20, Number(e.target.value) || 0)),
              }))
            }
          />
        </label>
        <label>
          Countertop (lf)
          <input
            type="number"
            min={0}
            max={100}
            step={0.5}
            value={draft.countertopLf || ''}
            placeholder="0"
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                countertopLf: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
              }))
            }
          />
        </label>
        <label>
          Wall / backsplash tile (sq ft)
          <input
            type="number"
            min={0}
            max={1000}
            value={draft.tileWallSqFt || ''}
            placeholder="0"
            onChange={(e) =>
              setDraft((d) => ({
                ...d,
                tileWallSqFt: Math.max(0, Math.min(1000, Number(e.target.value) || 0)),
              }))
            }
          />
        </label>
      </div>

      <div className="pf-rough-section">
        <button
          type="button"
          className="pf-rough-toggle"
          aria-expanded={paintSpecOpen}
          onClick={() => setPaintSpecOpen((v) => !v)}
        >
          <span>
            {paintSpecOpen ? '▾' : '▸'} Paint style &amp; grade{' '}
            <small>
              ({draft.paintSheen} · {paintGradeSpec.label}
              {draft.includePrimer ? ' + primer' : ''}
              {draft.includeCeilingPaint ? ' + ceiling' : ''})
            </small>
          </span>
          <strong>
            {paintSpecTotalUsd > 0 ? money(Math.round(paintSpecTotalUsd * 100)) : 'Needs size'}
          </strong>
        </button>

        {paintSpecOpen && (
          <div className="pf-rough-body">
            <div className="pf-rough-panel">
              <div className="pf-soft-row">
                <span className="pf-soft-label">Finish / sheen</span>
                <div className="pf-pill-group" role="group" aria-label="Paint sheen">
                  {(['Flat', 'Eggshell', 'Satin', 'Semi-gloss'] as const).map((sheen) => (
                    <button
                      key={sheen}
                      type="button"
                      aria-pressed={draft.paintSheen === sheen}
                      onClick={() => setDraft((d) => ({ ...d, paintSheen: sheen }))}
                    >
                      {sheen}
                    </button>
                  ))}
                </div>
              </div>
              <div className="pf-soft-row">
                <span className="pf-soft-label">Paint grade</span>
                <div className="pf-pill-group" role="group" aria-label="Paint grade">
                  {(Object.keys(PAINT_GRADES) as PaintGrade[]).map((grade) => (
                    <button
                      key={grade}
                      type="button"
                      aria-pressed={draft.paintGrade === grade}
                      onClick={() => setDraft((d) => ({ ...d, paintGrade: grade }))}
                    >
                      {PAINT_GRADES[grade].label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="pf-rough-tabs">
                <label className="pf-rough-check">
                  <input
                    type="checkbox"
                    checked={draft.includePrimer}
                    onChange={(e) => setDraft((d) => ({ ...d, includePrimer: e.target.checked }))}
                  />
                  Include primer (1 coat, ~$32/gal)
                </label>
                <label className="pf-rough-check">
                  <input
                    type="checkbox"
                    checked={draft.includeCeilingPaint}
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, includeCeilingPaint: e.target.checked }))
                    }
                  />
                  Include flat ceiling paint (~$36/gal)
                </label>
              </div>
            </div>

            {netPaintGallons ? (
              <ul className="pf-rough-lines">
                <li>
                  <div>
                    <strong>
                      Interior wall paint — {draft.paintSheen} ({paintGradeSpec.note})
                    </strong>
                    <span>
                      {' '}
                      · {netPaintGallons} gal (2 coats) · Rough allowance (${paintGradeSpec.usdPerGal}
                      /gal)
                    </span>
                  </div>
                  <div className="pf-rough-line-cost">
                    <strong>{money(netPaintGallons * paintGradeSpec.usdPerGal * 100)}</strong>
                  </div>
                </li>
                {draft.includePrimer && primerGallons && (
                  <li>
                    <div>
                      <strong>Interior wall primer</strong>
                      <span> · {primerGallons} gal (1 coat) · Rough allowance ($32/gal)</span>
                    </div>
                    <div className="pf-rough-line-cost">
                      <strong>{money(primerGallons * 32 * 100)}</strong>
                    </div>
                  </li>
                )}
                {draft.includeCeilingPaint && ceilingGallons && (
                  <li>
                    <div>
                      <strong>Flat white ceiling paint</strong>
                      <span> · {ceilingGallons} gal (2 coats) · Rough allowance ($36/gal)</span>
                    </div>
                    <div className="pf-rough-line-cost">
                      <strong>{money(ceilingGallons * 36 * 100)}</strong>
                    </div>
                  </li>
                )}
              </ul>
            ) : (
              <p className="pf-rough-note">
                Enter room width and length above to auto-calculate paint gallons.
              </p>
            )}

            <div className="pf-rough-foot">
              <small>
                Rough paint grade allowances — choose sheen &amp; moisture grade for checkout
                pricing.
              </small>
              {onAddItems && netPaintGallons && (
                <button
                  type="button"
                  className="pf-est-btn is-primary"
                  onClick={() => {
                    const paintItems: StudioItem[] = [
                      {
                        id: crypto.randomUUID(),
                        name: `Interior wall paint — ${draft.paintSheen} (${paintGradeSpec.note}, 1 gal)`,
                        category: 'other',
                        action: 'add',
                        quantity: netPaintGallons,
                        unitAllowanceMinor: paintGradeSpec.usdPerGal * 100,
                        allowanceSource: 'owner',
                      },
                      ...(draft.includePrimer && primerGallons
                        ? [
                            {
                              id: crypto.randomUUID(),
                              name: 'Interior wall primer (1 gal)',
                              category: 'other' as const,
                              action: 'add' as const,
                              quantity: primerGallons,
                              unitAllowanceMinor: 3200,
                              allowanceSource: 'owner' as const,
                            },
                          ]
                        : []),
                      ...(draft.includeCeilingPaint && ceilingGallons
                        ? [
                            {
                              id: crypto.randomUUID(),
                              name: 'Flat white ceiling paint (1 gal)',
                              category: 'other' as const,
                              action: 'add' as const,
                              quantity: ceilingGallons,
                              unitAllowanceMinor: 3600,
                              allowanceSource: 'owner' as const,
                            },
                          ]
                        : []),
                    ];
                    onAddItems(paintItems);
                    setPaintAdded(true);
                    setTimeout(() => setPaintAdded(false), 3000);
                  }}
                >
                  {paintAdded ? 'Added to room budget ✓' : '+ Add paint to budget'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="pf-rough-section">
        <button
          type="button"
          className="pf-rough-toggle"
          aria-expanded={roughOpen}
          onClick={() => setRoughOpen((v) => !v)}
        >
          <span>
            {roughOpen ? '▾' : '▸'} Rough-in &amp; trade costs{' '}
            <small>(Plumbing · Electrical · Framing · Demo &amp; Permits)</small>
          </span>
          <strong>{money(Math.round(roughEstimate.totals.totalUsd * 100))}</strong>
        </button>

        {roughOpen && (
          <div className="pf-rough-body">
            <div className="pf-rough-tabs" role="tablist" aria-label="Rough-in trade">
              {(
                [
                  ['plumbing', `Plumbing (${money(Math.round(roughEstimate.totals.plumbingUsd * 100))})`],
                  ['electrical', `Electrical (${money(Math.round(roughEstimate.totals.electricalUsd * 100))})`],
                  ['framing', `Framing (${money(Math.round(roughEstimate.totals.framingUsd * 100))})`],
                  ['demo-permit', `Demo & Permits (${money(Math.round(roughEstimate.totals.demoPermitUsd * 100))})`],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={roughTab === id}
                  onClick={() => setRoughTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            {roughTab === 'plumbing' && (
              <div className="pf-rough-panel">
                <label className="pf-rough-check">
                  <input
                    type="checkbox"
                    checked={roughDraft.includePlumbing}
                    onChange={(e) =>
                      setRoughDraft((d) => ({ ...d, includePlumbing: e.target.checked }))
                    }
                  />
                  Include plumbing rough-in (drain/vent + PEX supply)
                </label>
                {roughDraft.includePlumbing && (
                  <>
                    <div className="pf-estimator-inputs">
                      <label>
                        Distance to plumbing stack (ft)
                        <input
                          type="number"
                          min={0}
                          max={120}
                          value={roughDraft.stackDistanceFt}
                          onChange={(e) =>
                            setRoughDraft((d) => ({
                              ...d,
                              stackDistanceFt: Math.max(0, Math.min(120, Number(e.target.value) || 0)),
                            }))
                          }
                        />
                      </label>
                      <label>
                        Main drain size
                        <div className="pf-pill-group" role="group" aria-label="Drain pipe size">
                          {([2, 3, 4] as const).map((sz) => (
                            <button
                              key={sz}
                              type="button"
                              aria-pressed={roughDraft.drainSizeIn === sz}
                              onClick={() => setRoughDraft((d) => ({ ...d, drainSizeIn: sz }))}
                            >
                              {sz}″
                            </button>
                          ))}
                        </div>
                      </label>
                      <label>
                        Shut-off valves &amp; supply lines
                        <input
                          type="number"
                          min={0}
                          max={12}
                          value={roughDraft.fixtureStops}
                          onChange={(e) =>
                            setRoughDraft((d) => ({
                              ...d,
                              fixtureStops: Math.max(0, Math.min(12, Number(e.target.value) || 0)),
                            }))
                          }
                        />
                      </label>
                    </div>
                    <label className="pf-rough-check">
                      <input
                        type="checkbox"
                        checked={roughDraft.includeToiletFlange}
                        onChange={(e) =>
                          setRoughDraft((d) => ({ ...d, includeToiletFlange: e.target.checked }))
                        }
                      />
                      Include closet flange &amp; wax ring kit (bathroom WC)
                    </label>
                    {roughEstimate.slopeNote && (
                      <p className="pf-rough-note">{roughEstimate.slopeNote}</p>
                    )}
                  </>
                )}
              </div>
            )}

            {roughTab === 'electrical' && (
              <div className="pf-rough-panel">
                <label className="pf-rough-check">
                  <input
                    type="checkbox"
                    checked={roughDraft.includeElectrical}
                    onChange={(e) =>
                      setRoughDraft((d) => ({ ...d, includeElectrical: e.target.checked }))
                    }
                  />
                  Include electrical rough-in (uses live D1 wire &amp; GFCI prices when available)
                </label>
                {roughDraft.includeElectrical && (
                  <>
                    <div className="pf-estimator-inputs">
                      <label>
                        Distance to breaker panel (ft)
                        <input
                          type="number"
                          min={0}
                          max={200}
                          value={roughDraft.panelDistanceFt}
                          onChange={(e) =>
                            setRoughDraft((d) => ({
                              ...d,
                              panelDistanceFt: Math.max(0, Math.min(200, Number(e.target.value) || 0)),
                            }))
                          }
                        />
                      </label>
                      <label>
                        20A circuits (12/2 NM-B)
                        <input
                          type="number"
                          min={0}
                          max={8}
                          value={roughDraft.circuits20A}
                          onChange={(e) =>
                            setRoughDraft((d) => ({
                              ...d,
                              circuits20A: Math.max(0, Math.min(8, Number(e.target.value) || 0)),
                            }))
                          }
                        />
                      </label>
                      <label>
                        15A lighting circuits (14/2)
                        <input
                          type="number"
                          min={0}
                          max={8}
                          value={roughDraft.circuits15A}
                          onChange={(e) =>
                            setRoughDraft((d) => ({
                              ...d,
                              circuits15A: Math.max(0, Math.min(8, Number(e.target.value) || 0)),
                            }))
                          }
                        />
                      </label>
                      <label>
                        GFCI outlets
                        <input
                          type="number"
                          min={0}
                          max={12}
                          value={roughDraft.gfciCount}
                          onChange={(e) =>
                            setRoughDraft((d) => ({
                              ...d,
                              gfciCount: Math.max(0, Math.min(12, Number(e.target.value) || 0)),
                            }))
                          }
                        />
                      </label>
                    </div>
                    <label className="pf-rough-check">
                      <input
                        type="checkbox"
                        checked={roughDraft.includeExhaustFan}
                        onChange={(e) =>
                          setRoughDraft((d) => ({ ...d, includeExhaustFan: e.target.checked }))
                        }
                      />
                      Include bath exhaust fan &amp; 4″ duct kit
                    </label>
                  </>
                )}
              </div>
            )}

            {roughTab === 'framing' && (
              <div className="pf-rough-panel">
                <label className="pf-rough-check">
                  <input
                    type="checkbox"
                    checked={roughDraft.includeFraming}
                    onChange={(e) =>
                      setRoughDraft((d) => ({ ...d, includeFraming: e.target.checked }))
                    }
                  />
                  Include substrate &amp; partition framing
                </label>
                {roughDraft.includeFraming && (
                  <div className="pf-estimator-inputs">
                    <label>
                      Moisture drywall / backer sheets
                      <input
                        type="number"
                        min={0}
                        max={80}
                        value={roughDraft.backerSheets}
                        onChange={(e) =>
                          setRoughDraft((d) => ({
                            ...d,
                            backerSheets: Math.max(0, Math.min(80, Number(e.target.value) || 0)),
                          }))
                        }
                      />
                    </label>
                    <label>
                      New/moved partition wall (lf)
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={roughDraft.newWallLf}
                        onChange={(e) =>
                          setRoughDraft((d) => ({
                            ...d,
                            newWallLf: Math.max(0, Math.min(100, Number(e.target.value) || 0)),
                          }))
                        }
                      />
                    </label>
                  </div>
                )}
              </div>
            )}

            {roughTab === 'demo-permit' && (
              <div className="pf-rough-panel">
                <label className="pf-rough-check">
                  <input
                    type="checkbox"
                    checked={roughDraft.includeDemoPermit}
                    onChange={(e) =>
                      setRoughDraft((d) => ({ ...d, includeDemoPermit: e.target.checked }))
                    }
                  />
                  Include demo, disposal &amp; permit allowances
                </label>
                {roughDraft.includeDemoPermit && (
                  <div className="pf-estimator-inputs">
                    <label>
                      Demo &amp; haul-away allowance ($)
                      <input
                        type="number"
                        min={0}
                        max={25000}
                        step={50}
                        value={roughDraft.demoDisposalUsd}
                        onChange={(e) =>
                          setRoughDraft((d) => ({
                            ...d,
                            demoDisposalUsd: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                      />
                    </label>
                    <label>
                      Permit &amp; inspection allowance ($)
                      <input
                        type="number"
                        min={0}
                        max={10000}
                        step={25}
                        value={roughDraft.permitFeeUsd}
                        onChange={(e) =>
                          setRoughDraft((d) => ({
                            ...d,
                            permitFeeUsd: Math.max(0, Number(e.target.value) || 0),
                          }))
                        }
                      />
                    </label>
                  </div>
                )}
              </div>
            )}

            {!!roughEstimate.lines.length && (
              <ul className="pf-rough-lines">
                {roughEstimate.lines.map((line) => (
                  <li key={`${line.trade}-${line.name}`}>
                    <div>
                      <strong>{line.name}</strong>
                      <span>
                        {' '}
                        · {line.quantity} {line.unitLabel} ·{' '}
                        {line.pricingSource === 'catalog' ? 'Dated SKU' : 'Rough allowance'} (
                        {line.sourceNote})
                      </span>
                    </div>
                    <div className="pf-rough-line-cost">
                      <strong>{money(Math.round(line.totalUsd * 100))}</strong>
                      {line.sourceUrl && (
                        <a href={line.sourceUrl} target="_blank" rel="noreferrer">
                          Source ↗
                        </a>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <div className="pf-rough-foot">
              <small>
                Rough planning estimate — confirm pipe/wire runs and code requirements with
                licensed trades.
              </small>
              {onAddItems && !!roughEstimate.lines.length && (
                <button
                  type="button"
                  className="pf-est-btn is-primary"
                  onClick={() => {
                    onAddItems(roughInLinesToStudioItems(roughEstimate.lines));
                    setRoughAdded(true);
                    setTimeout(() => setRoughAdded(false), 3000);
                  }}
                >
                  {roughAdded ? 'Added to room budget ✓' : '+ Add rough-in to budget'}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="pf-soft-costs">
        <div className="pf-soft-controls">
          <div className="pf-soft-row">
            <label>
              Labor ({draft.laborMode === 'sqft' ? '$/sq ft' : 'flat $'})
              <input
                type="text"
                inputMode="decimal"
                placeholder={draft.laborMode === 'sqft' ? 'e.g. 4.50' : 'e.g. 1500'}
                value={draft.laborValue}
                onChange={(e) => setDraft((d) => ({ ...d, laborValue: e.target.value }))}
              />
            </label>
            <div className="pf-pill-group" role="group" aria-label="Labor unit">
              <button
                type="button"
                aria-pressed={draft.laborMode === 'sqft'}
                onClick={() => setDraft((d) => ({ ...d, laborMode: 'sqft' }))}
              >
                $/sq ft
              </button>
              <button
                type="button"
                aria-pressed={draft.laborMode === 'flat'}
                onClick={() => setDraft((d) => ({ ...d, laborMode: 'flat' }))}
              >
                Flat $
              </button>
            </div>
          </div>

          <div className="pf-soft-row">
            <label>
              Delivery ($)
              <input
                type="text"
                inputMode="decimal"
                placeholder="0"
                value={draft.deliveryUsd}
                onChange={(e) => setDraft((d) => ({ ...d, deliveryUsd: e.target.value }))}
              />
            </label>
            <div className="pf-pill-group" role="group" aria-label="Sales tax">
              {TAX_PRESETS.map((t) => (
                <button
                  key={t.label}
                  type="button"
                  aria-pressed={draft.taxPct === t.value}
                  onClick={() => setDraft((d) => ({ ...d, taxPct: t.value }))}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="pf-soft-row">
            <span className="pf-soft-label">Contingency</span>
            <div className="pf-pill-group" role="group" aria-label="Contingency percentage">
              {CONTINGENCY_PRESETS.map((pct) => (
                <button
                  key={pct}
                  type="button"
                  aria-pressed={draft.contingencyPct === pct}
                  onClick={() => setDraft((d) => ({ ...d, contingencyPct: pct }))}
                >
                  {pct}%
                </button>
              ))}
            </div>
          </div>
        </div>

        <dl className="pf-grand-summary">
          <div>
            <dt>Materials</dt>
            <dd>{money(materialsMinor)}</dd>
          </div>
          <div>
            <dt>
              Labor
              {draft.laborMode === 'sqft' && floorSqFt && laborNum > 0
                ? ` ($${laborNum.toFixed(2)}/sf)`
                : ''}
            </dt>
            <dd>{money(laborMinor)}</dd>
          </div>
          <div>
            <dt>Sales tax ({draft.taxPct}%)</dt>
            <dd>{money(taxMinor)}</dd>
          </div>
          <div>
            <dt>Delivery</dt>
            <dd>{money(deliveryMinor)}</dd>
          </div>
          <div>
            <dt>Contingency ({draft.contingencyPct}%)</dt>
            <dd>{money(contingencyMinor)}</dd>
          </div>
          <div className="is-total">
            <dt>Estimated total</dt>
            <dd>{money(grandTotalMinor)}</dd>
          </div>
        </dl>
      </div>
    </section>
  );
}
