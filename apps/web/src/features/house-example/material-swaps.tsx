import { useEffect, useState } from 'react';
import type { StudioItem } from '@renovagent/contracts';
import './material-swaps.css';

export type MaterialSwapSlot =
  | 'floor'
  | 'tile'
  | 'countertop'
  | 'fixture'
  | 'lighting'
  | 'door-window';

export type MaterialVisualRole =
  | 'installed_scene'
  | 'product_photo'
  | 'swatch'
  | 'generated_preview'
  | 'generated_texture';

export type MaterialVisualAsset = {
  id: string;
  role: MaterialVisualRole;
  url: string;
  thumbUrl?: string | null;
  exactVariant?: boolean;
  rights?: string;
};

export type MaterialSwapItem = {
  id: string;
  variantId?: string | null;
  slot: MaterialSwapSlot;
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
  needsRecheck?: boolean;
  sourceUrl: string | null;
  imageUrl?: string | null;
  visualAssets?: MaterialVisualAsset[];
  specs: Record<string, unknown>;
};

// Card display order: official installed scene -> product photo -> swatch -> generated preview.
const CARD_VISUAL_ORDER: MaterialVisualRole[] = [
  'installed_scene',
  'product_photo',
  'swatch',
  'generated_preview',
];

export function pickCardVisual(item: MaterialSwapItem): MaterialVisualAsset | null {
  const assets = item.visualAssets ?? [];
  for (const role of CARD_VISUAL_ORDER) {
    const found = assets.find((a) => a.role === role && a.url);
    if (found) return found;
  }
  if (item.imageUrl) {
    return {
      id: `source-photo:${item.id}`,
      role: 'product_photo',
      url: item.imageUrl,
      exactVariant: true,
      rights: 'source-linked',
    };
  }
  return null;
}

// Generation texture reference: ONLY source swatch or actual product photo — never a generated room scene.
export function pickGenerationVisual(
  item: MaterialSwapItem,
): (MaterialVisualAsset & { role: 'swatch' | 'product_photo' }) | null {
  const assets = item.visualAssets ?? [];
  for (const role of ['swatch', 'product_photo'] as const) {
    const found = assets.find((a) => a.role === role && a.url);
    if (found) return { ...found, role };
  }
  if (item.imageUrl) {
    return {
      id: `source-photo:${item.id}`,
      role: 'product_photo',
      url: item.imageUrl,
      exactVariant: true,
      rights: 'source-linked',
    };
  }
  return null;
}

const SLOTS: { id: MaterialSwapSlot; label: string }[] = [
  { id: 'floor', label: 'Floors' },
  { id: 'tile', label: 'Tile' },
  { id: 'countertop', label: 'Countertops' },
  { id: 'fixture', label: 'Fixtures' },
  { id: 'lighting', label: 'Lighting' },
  { id: 'door-window', label: 'Doors & windows' },
];

const money = (amount: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(amount);

function swapEstimate(item: MaterialSwapItem, floorSqFt: number | null) {
  if (
    floorSqFt &&
    floorSqFt > 0 &&
    item.priceUnit === 'sqft' &&
    item.quantityPerPackage > 0 &&
    (item.slot === 'floor' || item.slot === 'tile')
  ) {
    const neededSqFt = floorSqFt * 1.1;
    const packs = Math.max(1, Math.ceil(neededSqFt / item.quantityPerPackage));
    return {
      packs,
      total: packs * item.packagePrice,
      note: `${packs} ${item.packageUnit}${packs === 1 ? '' : 's'} (incl. 10% waste)`,
    };
  }
  return null;
}

function itemCategoryForSlot(slot: MaterialSwapSlot): StudioItem['category'] {
  if (slot === 'lighting') return 'lighting';
  return 'other';
}

function isConcealedRoughIn(item: MaterialSwapItem) {
  return /\brough-?in\b|\bvalve body\b|\bunderlayment\b|\bthinset\b|\bbacker\b/i.test(
    `${item.title} ${String(item.specs.product_type || '')}`,
  );
}

export type QuickQuoteResult = {
  room: { kind: string; confidence: number };
  scale: {
    approxWidthFt: number;
    approxLengthFt: number;
    approxFloorSqFt: number;
    approxPerimeterFt: number;
    anchor: { kind: string; label: string; referenceInches: number; confidence: 'medium' | 'low' };
    disclaimer: string;
  };
  lines: {
    slot: MaterialSwapSlot;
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
    candidate: MaterialSwapItem;
    fitScore: number;
  }[];
  totals: {
    materialsTotal: number;
    laborLow: number;
    laborHigh: number;
    grandTotalLow: number;
    grandTotalHigh: number;
  };
  preview?: { sha256: string; cached: boolean; estimatedCostUsd: number; model: string } | null;
};

export function MaterialSwapsPanel({
  roomTitle,
  floorSqFt,
  perimeterFt = null,
  initialSlot = 'floor',
  addedNames,
  onAddSwap,
  onAddKit,
  onTryInPhoto,
  onRunQuickQuote,
  onApplyEstimatedSize,
}: {
  roomTitle: string;
  floorSqFt: number | null;
  perimeterFt?: number | null;
  initialSlot?: MaterialSwapSlot;
  addedNames: Set<string>;
  onAddSwap: (item: StudioItem, swap: MaterialSwapItem) => void;
  onAddKit?: (items: StudioItem[]) => void;
  onTryInPhoto?: (item: MaterialSwapItem) => void;
  onRunQuickQuote?: (
    prompt: string,
    renderPreview: boolean,
    overrideDims?: { widthFt: number; lengthFt: number },
  ) => Promise<QuickQuoteResult>;
  onApplyEstimatedSize?: (widthFt: number, lengthFt: number, label: string) => void;
}) {
  const [slot, setSlot] = useState<MaterialSwapSlot>(initialSlot);
  const [quotePrompt, setQuotePrompt] = useState('');
  const [quoteBusy, setQuoteBusy] = useState<'estimate' | 'preview' | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [quote, setQuote] = useState<QuickQuoteResult | null>(null);
  const [dimsOpen, setDimsOpen] = useState(false);
  const [dimW, setDimW] = useState('');
  const [dimL, setDimL] = useState('');
  const [laborOpen, setLaborOpen] = useState(false);
  useEffect(() => {
    setSlot(initialSlot);
  }, [initialSlot]);
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [swaps, setSwaps] = useState<MaterialSwapItem[]>([]);
  const [counts, setCounts] = useState<Partial<Record<MaterialSwapSlot, number>>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 200);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const params = new URLSearchParams({ slot, limit: '24' });
    if (debounced) params.set('q', debounced);
    fetch(`/api/materials/swaps?${params.toString()}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Materials catalog unavailable (${res.status})`);
        return (await res.json()) as {
          swaps: MaterialSwapItem[];
          counts: Partial<Record<MaterialSwapSlot, number>>;
        };
      })
      .then((data) => {
        if (!active) return;
        setSwaps(Array.isArray(data.swaps) ? data.swaps : []);
        if (data.counts) setCounts(data.counts);
        setLoading(false);
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : 'Could not load materials catalog.');
        setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [slot, debounced]);

  const runQuote = async (
    renderPreview: boolean,
    overrideDims?: { widthFt: number; lengthFt: number },
  ) => {
    if (!onRunQuickQuote) return;
    const text = quotePrompt.trim() || `How much to refresh this ${roomTitle.toLowerCase()}?`;
    setQuoteBusy(renderPreview ? 'preview' : 'estimate');
    setQuoteError(null);
    try {
      const res = await onRunQuickQuote(text, renderPreview, overrideDims);
      setQuote(res);
      setDimW(String(res.scale.approxWidthFt));
      setDimL(String(res.scale.approxLengthFt));
    } catch (err) {
      setQuoteError(err instanceof Error ? err.message : 'Could not run room estimate.');
    } finally {
      setQuoteBusy(null);
    }
  };

  return (
    <div className="pf-swaps">
      {onRunQuickQuote && (
        <div className="pf-quick-quote">
          <div className="pf-quick-quote-head">
            <strong>Rough estimate</strong>
            {quote && (
              <button
                type="button"
                className="pf-dims-trigger"
                aria-expanded={dimsOpen}
                onClick={() => setDimsOpen((v) => !v)}
              >
                {quote.scale.approxWidthFt} × {quote.scale.approxLengthFt} ft · Dimensions{' '}
                {dimsOpen ? '▴' : '▾'}
              </button>
            )}
          </div>
          <div className="pf-quick-quote-bar">
            <input
              type="text"
              className="pf-quick-quote-input"
              aria-label="Ask for a rough room redo estimate"
              placeholder={`Ask: "How much for a new ${roomTitle.toLowerCase()} with oak LVP and dark matte counters?"`}
              value={quotePrompt}
              onChange={(e) => setQuotePrompt(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !quoteBusy) void runQuote(false);
              }}
              disabled={!!quoteBusy}
            />
            <button
              type="button"
              className="pf-swap-try"
              disabled={!!quoteBusy}
              onClick={() => void runQuote(false)}
            >
              {quoteBusy === 'estimate' ? 'Pricing…' : 'Estimate'}
            </button>
            <button
              type="button"
              className="pf-swap-add"
              disabled={!!quoteBusy}
              onClick={() => void runQuote(true)}
              title="Estimate + generate photoreal preview (~$0.01 via Muse Image 2.0, $0.00 if cached)"
            >
              {quoteBusy === 'preview' ? 'Rendering…' : 'Estimate & preview'}
            </button>
          </div>
          {dimsOpen && quote && (
            <div className="pf-dims-popover" role="dialog" aria-label="Room dimensions">
              <p className="pf-dims-note">
                {quote.scale.anchor.label} ({quote.scale.approxFloorSqFt} sq ft). Enter exact
                dimensions to refine pack counts:
              </p>
              <div className="pf-dims-fields">
                <label>
                  <span>Width (ft)</span>
                  <input
                    type="number"
                    min={3}
                    max={60}
                    step={0.5}
                    value={dimW}
                    onChange={(e) => setDimW(e.target.value)}
                  />
                </label>
                <label>
                  <span>Length (ft)</span>
                  <input
                    type="number"
                    min={3}
                    max={60}
                    step={0.5}
                    value={dimL}
                    onChange={(e) => setDimL(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="pf-swap-add"
                  disabled={!!quoteBusy}
                  onClick={() => {
                    const w = Number(dimW);
                    const l = Number(dimL);
                    if (w >= 3 && l >= 3) {
                      onApplyEstimatedSize?.(w, l, `Entered ${w} × ${l} ft`);
                      setDimsOpen(false);
                      void runQuote(false, { widthFt: w, lengthFt: l });
                    }
                  }}
                >
                  Update
                </button>
              </div>
            </div>
          )}
          {quoteError && (
            <p className="pf-swaps-status" role="alert">
              {quoteError}
            </p>
          )}
          {quote && (
            <div className="pf-quick-quote-result">
              <div className="pf-quick-quote-headline">
                <div>
                  <small>Materials (dated SKUs)</small>
                  <strong>{money(quote.totals.materialsTotal)}</strong>
                </div>
                <button
                  type="button"
                  className="pf-labor-caret"
                  aria-expanded={laborOpen}
                  onClick={() => setLaborOpen((v) => !v)}
                >
                  <span>{laborOpen ? '▾' : '▸'} Install estimate</span>
                  <strong>
                    {money(quote.totals.laborLow)}–{money(quote.totals.laborHigh)}
                  </strong>
                </button>
              </div>
              {laborOpen && (
                <div className="pf-labor-drawer">
                  <div className="pf-labor-total-row">
                    <span>Rough total (materials + install)</span>
                    <strong>
                      {money(quote.totals.grandTotalLow)}–{money(quote.totals.grandTotalHigh)}
                    </strong>
                  </div>
                  <ul>
                    {quote.lines.map((line) => (
                      <li key={`labor-${line.slot}-${line.candidate.id}`}>
                        <span>
                          {line.slotLabel} ({line.laborBasis})
                        </span>
                        <span>
                          {money(line.laborLow)}–{money(line.laborHigh)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <small>
                    Install labor varies widely by region and site conditions; confirm with local
                    contractor bids.
                  </small>
                </div>
              )}
              {!!quote.lines.length && (
                <ul className="pf-quick-quote-lines">
                  {quote.lines.map((line) => (
                    <li key={`${line.slot}-${line.candidate.id}`}>
                      <div>
                        <strong>{line.slotLabel}:</strong> {line.candidate.title}
                        <span className="pf-swap-meta">
                          {' '}
                          · {line.packs} {line.packageUnit}
                          {line.packs === 1 ? '' : 's'} ({line.quantity} {line.quantityUnit}
                          {line.wasteFactor > 1 ? ' + 10% waste' : ''}) · {line.candidate.seller}
                        </span>
                      </div>
                      <div className="pf-quick-quote-line-cost">
                        <strong>{money(line.materialTotal)}</strong>
                        {line.candidate.sourceUrl && (
                          <a href={line.candidate.sourceUrl} target="_blank" rel="noreferrer">
                            Source ↗
                          </a>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <div className="pf-quick-quote-foot">
                <small>
                  Rough estimate — confirm dimensions with a tape measure before ordering.
                  {quote.preview
                    ? ` Preview: ${quote.preview.cached ? 'cached ($0.00)' : `Muse Image 2.0 (~$${quote.preview.estimatedCostUsd.toFixed(2)})`}.`
                    : ''}
                </small>
                {onAddKit && !!quote.lines.length && (
                  <button
                    type="button"
                    className="pf-swap-add"
                    onClick={() => {
                      const kit: StudioItem[] = quote.lines.map((line) => ({
                        id: crypto.randomUUID(),
                        name: `${line.candidate.title} (${line.candidate.seller}${
                          line.candidate.sku ? ` · SKU ${line.candidate.sku}` : ''
                        })`.slice(0, 200),
                        category: itemCategoryForSlot(line.slot),
                        action: 'add',
                        quantity: line.packs,
                        unitAllowanceMinor: Math.round(line.candidate.packagePrice * 100),
                        allowanceSource: 'owner' as const,
                        ...(line.candidate.sourceUrl ? { url: line.candidate.sourceUrl } : {}),
                      }));
                      onAddKit(kit);
                    }}
                  >
                    + Add all to budget
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      <div className="pf-swaps-head">
        <div>
          <h3>Real material swaps</h3>
          <p>
            Live dated SKUs from{' '}
            <a href="https://materials.renovagent.app" target="_blank" rel="noreferrer">
              materials.renovagent.app
            </a>
            {floorSqFt
              ? ` · sized for ${Math.round(floorSqFt)} sq ft (${roomTitle})`
              : ` · add room dimensions for pack counts`}
          </p>
        </div>
        <div className="pf-swaps-controls">
          <input
            type="search"
            className="pf-swaps-search"
            aria-label="Search real materials by brand, SKU, or seller"
            placeholder="Search brand, SKU, seller…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="pf-swaps-slots" role="tablist" aria-label="Material swap category">
        {SLOTS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={slot === s.id}
            onClick={() => setSlot(s.id)}
          >
            {s.label}
            {typeof counts[s.id] === 'number' && counts[s.id]! > 0 && <span>{counts[s.id]}</span>}
          </button>
        ))}
      </div>

      {onAddKit && floorSqFt && floorSqFt > 0 && (slot === 'floor' || slot === 'tile') && (
        <div className="pf-swaps-kit">
          <span>
            {slot === 'floor'
              ? `Auto-sized LVP install kit for ${Math.round(floorSqFt)} sq ft: ${Math.max(1, Math.ceil((floorSqFt * 1.1) / 100))} underlayment roll(s)${
                  perimeterFt
                    ? ` + ${Math.max(1, Math.ceil((perimeterFt * 1.1) / 8))} × 8′ quarter-round`
                    : ''
                } + transition strips`
              : `Auto-sized tile install kit for ${Math.round(floorSqFt)} sq ft: ${Math.max(1, Math.ceil((floorSqFt * 1.1) / 50))} thinset bag(s) + ${Math.max(1, Math.ceil((floorSqFt * 1.1) / 75))} grout bag(s) + ${Math.max(1, Math.ceil((floorSqFt * 1.1) / 15))} backer board(s)`}
          </span>
          <button
            type="button"
            className="pf-swap-try"
            onClick={() => {
              const area = floorSqFt * 1.1;
              const kit: StudioItem[] =
                slot === 'floor'
                  ? [
                      {
                        id: crypto.randomUUID(),
                        name: 'Flooring underlayment (100 sq ft roll)',
                        category: 'other',
                        action: 'add',
                        quantity: Math.max(1, Math.ceil(area / 100)),
                        unitAllowanceMinor: null,
                      },
                      ...(perimeterFt
                        ? [
                            {
                              id: crypto.randomUUID(),
                              name: 'Quarter-round / shoe molding (8 ft strip)',
                              category: 'other' as const,
                              action: 'add' as const,
                              quantity: Math.max(1, Math.ceil((perimeterFt * 1.1) / 8)),
                              unitAllowanceMinor: null,
                            },
                          ]
                        : []),
                      {
                        id: crypto.randomUUID(),
                        name: 'Floor transition strips (doorways)',
                        category: 'other',
                        action: 'add',
                        quantity: 2,
                        unitAllowanceMinor: null,
                      },
                    ]
                  : [
                      {
                        id: crypto.randomUUID(),
                        name: 'Modified thinset mortar (50 lb bag)',
                        category: 'other',
                        action: 'add',
                        quantity: Math.max(1, Math.ceil(area / 50)),
                        unitAllowanceMinor: null,
                      },
                      {
                        id: crypto.randomUUID(),
                        name: 'Sanded / unsanded grout (25 lb bag)',
                        category: 'other',
                        action: 'add',
                        quantity: Math.max(1, Math.ceil(area / 75)),
                        unitAllowanceMinor: null,
                      },
                      {
                        id: crypto.randomUUID(),
                        name: 'Cement backer board (3×5 ft sheet)',
                        category: 'other',
                        action: 'add',
                        quantity: Math.max(1, Math.ceil(area / 15)),
                        unitAllowanceMinor: null,
                      },
                    ];
              onAddKit(kit);
            }}
          >
            + Add install kit
          </button>
        </div>
      )}

      {loading ? (
        <p className="pf-swaps-status" role="status">
          Loading real material swaps…
        </p>
      ) : error ? (
        <p className="pf-swaps-status" role="alert">
          {error}
        </p>
      ) : !swaps.length ? (
        <p className="pf-swaps-status">No matching SKUs in this category yet.</p>
      ) : (
        <ul className="pf-swaps-list">
          {swaps.map((item) => {
            const est = swapEstimate(item, floorSqFt);
            const packNote =
              item.quantityPerPackage > 1 && item.packageUnit !== 'each'
                ? ` · ${item.packageUnit}`
                : '';
            const label =
              `${item.title}${packNote} (${item.seller}${item.sku ? ` · SKU ${item.sku}` : ''})`.slice(
                0,
                200,
              );
            const alreadyAdded = addedNames.has(label.toLowerCase());
            const canTryVisual = !!onTryInPhoto && !isConcealedRoughIn(item);
            const specBits = [
              item.specs.product_type,
              item.specs.material,
              item.specs.dimensions,
              item.specs.waterproof === 'Yes' ? 'Waterproof' : null,
            ]
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .slice(0, 3);

            const cardVisual = pickCardVisual(item);
            const isVisualization =
              cardVisual?.role === 'generated_preview' ||
              cardVisual?.role === 'generated_texture' ||
              cardVisual?.exactVariant === false;

            return (
              <li key={item.id} className="pf-swap-card">
                {cardVisual && (
                  <div className="pf-swap-thumb">
                    <img
                      src={cardVisual.thumbUrl || cardVisual.url}
                      alt={
                        isVisualization
                          ? `${item.title} (illustrative visualization)`
                          : `${item.title} product image`
                      }
                      loading="lazy"
                    />
                    {isVisualization && <span className="pf-swap-vis-tag">Visualization</span>}
                  </div>
                )}
                <div className="pf-swap-main">
                  <div className="pf-swap-title">
                    <strong>{item.title}</strong>
                    <span className="pf-swap-meta">
                      {item.seller}
                      {item.sku ? ` · SKU ${item.sku}` : ''}
                      {item.observationDate ? ` · observed ${item.observationDate}` : ''}
                      {item.needsRecheck || item.evidenceStatus === 'recheck'
                        ? ' · price needs recheck'
                        : ''}
                    </span>
                  </div>
                  {!!specBits.length && (
                    <div className="pf-swap-tags">
                      {specBits.map((bit) => (
                        <span key={bit}>{bit}</span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="pf-swap-pricing">
                  <div className="pf-swap-price">
                    <strong>
                      {money(item.unitPrice)} / {item.priceUnit}
                    </strong>
                    <span>
                      {money(item.packagePrice)} per {item.packageUnit}
                      {item.quantityPerPackage > 1
                        ? ` (${item.quantityPerPackage} ${item.priceUnit})`
                        : ''}
                    </span>
                    {est && (
                      <em className="pf-swap-room-total">
                        Est. {money(est.total)} · {est.note}
                      </em>
                    )}
                  </div>

                  <div className="pf-swap-actions">
                    {canTryVisual && (
                      <button
                        type="button"
                        className="pf-swap-try"
                        onClick={() => onTryInPhoto(item)}
                      >
                        Try in photo
                      </button>
                    )}
                    <button
                      type="button"
                      className="pf-swap-add"
                      disabled={alreadyAdded}
                      onClick={() =>
                        onAddSwap(
                          {
                            id: crypto.randomUUID(),
                            name: label,
                            category: itemCategoryForSlot(item.slot),
                            action: 'add',
                            quantity: est ? est.packs : 1,
                            unitAllowanceMinor: Math.round(item.packagePrice * 100),
                            allowanceSource: 'owner',
                            ...(item.sourceUrl ? { url: item.sourceUrl } : {}),
                          },
                          item,
                        )
                      }
                    >
                      {alreadyAdded ? 'In room list ✓' : 'Add to room list'}
                    </button>
                    {item.sourceUrl && (
                      <a
                        className="pf-swap-link"
                        href={item.sourceUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Listing ↗
                      </a>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="pf-swaps-disclaimer">
        Dated supplier observations from materials.renovagent.app — confirm exact product, stock,
        and current price before purchase. Excludes labor, tax, and delivery.
      </p>
    </div>
  );
}
