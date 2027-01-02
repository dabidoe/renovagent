import { useState } from 'react';
import type { StudioItem } from '@renovagent/contracts';
import { Modal } from '../../components/modal.js';
import { imageUrl } from './own-project.js';
import type { MaterialSwapItem, MaterialSwapSlot } from './material-swaps.js';
import './next-level-modals.css';

export type TierShowdownTier = {
  tier: 'good' | 'better' | 'best';
  label: string;
  tagline: string;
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
    candidate: MaterialSwapItem;
  }[];
  totals: {
    materialsTotal: number;
    laborLow: number;
    laborHigh: number;
    grandTotalLow: number;
    grandTotalHigh: number;
  };
  preview: { sha256: string; cached: boolean; estimatedCostUsd: number; model: string } | null;
  previewError?: string | null;
};

export type TierShowdownResult = {
  room: { kind: string; confidence: number };
  scale: {
    approxWidthFt: number;
    approxLengthFt: number;
    approxFloorSqFt: number;
    anchor: { label: string };
  };
  tiers: TierShowdownTier[];
  prompt?: string;
  createdAt?: string;
};

const money = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);

export function TierShowdownModal({
  roomTitle,
  initialResult = null,
  activeTier = null,
  onRun,
  onResult,
  onApplyTier,
  onClose,
}: {
  roomTitle: string;
  initialResult?: TierShowdownResult | null;
  activeTier?: 'good' | 'better' | 'best' | null;
  onRun: (prompt: string) => Promise<TierShowdownResult>;
  onResult?: (result: TierShowdownResult | null) => void;
  onApplyTier: (tier: TierShowdownTier, items: StudioItem[]) => void;
  onClose: () => void;
}) {
  const [prompt, setPrompt] = useState(
    initialResult?.prompt ||
      `Full ${roomTitle.toLowerCase()} refresh — compare value, balanced, and architectural tiers`,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<TierShowdownResult | null>(initialResult);

  const run = async () => {
    setBusy(true);
    setError('');
    const effectivePrompt = prompt.trim() || `Refresh this ${roomTitle.toLowerCase()}`;
    try {
      const next = await onRun(effectivePrompt);
      const stamped: TierShowdownResult = {
        ...next,
        prompt: effectivePrompt,
        createdAt: new Date().toISOString(),
      };
      setResult(stamped);
      onResult?.(stamped);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not run 3-tier showdown.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`3-Tier Redo Showdown · ${roomTitle}`} onClose={onClose} className="nl-wide-modal">
      <div className="nl-modal">
        <p className="nl-lead">
          Generate <strong>Good · Better · Best</strong> visual previews in parallel using real
          dated SKUs from the live materials catalog (~$0.03 total, $0.00 when cached).
        </p>

        <div className="nl-bar">
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Describe the remodel goal (e.g., modern kitchen with matte counters and oak LVP)…"
            disabled={busy}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !busy) void run();
            }}
          />
          <button type="button" className="nl-btn is-primary" disabled={busy} onClick={() => void run()}>
            {busy ? 'Rendering 3 tiers…' : result ? 'Regenerate 3 tiers' : 'Run 3-tier showdown'}
          </button>
          {result && !busy && (
            <button
              type="button"
              className="nl-btn"
              onClick={() => {
                setResult(null);
                onResult?.(null);
              }}
            >
              Clear
            </button>
          )}
        </div>

        {error && (
          <p className="nl-error" role="alert">
            {error}
          </p>
        )}

        {result && (
          <>
            <div className="nl-scale-bar">
              Rough photo scale: ≈ {result.scale.approxWidthFt} × {result.scale.approxLengthFt} ft (
              {result.scale.approxFloorSqFt} sq ft) · {result.scale.anchor.label}
            </div>
            <div className="nl-tier-grid">
              {result.tiers.map((tier) => {
                const isActive = activeTier === tier.tier;
                return (
                  <article
                    key={tier.tier}
                    className={`nl-tier-card ${tier.tier === 'better' ? 'is-featured' : ''} ${
                      isActive ? 'is-active' : ''
                    }`}
                  >
                    <div className="nl-tier-head">
                      <div>
                        <h4>
                          {tier.label}
                          {isActive && <span className="nl-active-pill">Active in Studio</span>}
                        </h4>
                        <small>{tier.tagline}</small>
                      </div>
                      <div className="nl-tier-price">
                        <strong>{money(tier.totals.materialsTotal)}</strong>
                        <span>dated materials</span>
                      </div>
                    </div>

                    {tier.preview ? (
                      <div className="nl-tier-photo">
                        <img
                          src={imageUrl(tier.preview.sha256)}
                          alt={`${tier.label} preview of ${roomTitle}`}
                        />
                        <span className="nl-tier-badge">
                          {tier.preview.cached ? 'Cached · $0.00' : 'Muse 2.0 · $0.01'}
                        </span>
                      </div>
                    ) : (
                      <div className="nl-tier-photo is-empty">
                        <span>{tier.previewError || 'Preview unavailable for this tier'}</span>
                      </div>
                    )}

                    <ul className="nl-tier-lines">
                      {tier.lines.map((line) => (
                        <li key={`${tier.tier}-${line.slot}-${line.candidate.id}`}>
                          <div>
                            <strong>{line.slotLabel}:</strong>{' '}
                            {line.candidate.sourceUrl ? (
                              <a
                                href={line.candidate.sourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="nl-sku-link"
                              >
                                {line.candidate.title}
                              </a>
                            ) : (
                              line.candidate.title
                            )}
                            <small>
                              {line.packs} {line.packageUnit}
                              {line.packs === 1 ? '' : 's'} · {line.candidate.seller}
                              {line.candidate.observationDate
                                ? ` · obs. ${line.candidate.observationDate}`
                                : ''}
                            </small>
                          </div>
                          <span>{money(line.materialTotal)}</span>
                        </li>
                      ))}
                    </ul>

                    <div className="nl-tier-foot">
                      <small>
                        Rough install range: {money(tier.totals.laborLow)}–{money(tier.totals.laborHigh)}
                      </small>
                      <button
                        type="button"
                        className="nl-btn is-primary"
                        onClick={() => {
                          const studioItems: StudioItem[] = tier.lines.map((line) => ({
                            id: crypto.randomUUID(),
                            name: `${line.candidate.title} (${line.candidate.seller}${
                              line.candidate.sku ? ` · SKU ${line.candidate.sku}` : ''
                            })`.slice(0, 200),
                            category: line.slot === 'lighting' ? 'lighting' : 'other',
                            action: 'add',
                            quantity: line.packs,
                            unitAllowanceMinor: Math.round(line.candidate.packagePrice * 100),
                            allowanceSource: 'owner',
                            ...(line.candidate.sourceUrl ? { url: line.candidate.sourceUrl } : {}),
                          }));
                          onApplyTier(tier, studioItems);
                          onClose();
                        }}
                      >
                        {isActive ? 'Reload into Studio & Budget' : 'Load into Studio & Budget'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
