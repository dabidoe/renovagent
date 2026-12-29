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

export function MaterialSwapsPanel({
  roomTitle,
  floorSqFt,
  perimeterFt = null,
  initialSlot = 'floor',
  addedNames,
  onAddSwap,
  onAddKit,
  onTryInPhoto,
}: {
  roomTitle: string;
  floorSqFt: number | null;
  perimeterFt?: number | null;
  initialSlot?: MaterialSwapSlot;
  addedNames: Set<string>;
  onAddSwap: (item: StudioItem, swap: MaterialSwapItem) => void;
  onAddKit?: (items: StudioItem[]) => void;
  onTryInPhoto?: (item: MaterialSwapItem) => void;
}) {
  const [slot, setSlot] = useState<MaterialSwapSlot>(initialSlot);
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

  return (
    <div className="pf-swaps">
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
