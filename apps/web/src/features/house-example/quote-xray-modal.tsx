import { useRef, useState } from 'react';
import type { StudioItem } from '@renovagent/contracts';
import { Modal } from '../../components/modal.js';
import { workspaceRequest } from '../../adapters/http/project-repository.js';
import './next-level-modals.css';

export type AuditedBidLine = {
  description: string;
  category: string;
  quotedUsd: number;
  quantity: number | null;
  unit: string | null;
  verdict: 'fair' | 'high' | 'low' | 'unverified';
  benchmarkLowUsd: number | null;
  benchmarkHighUsd: number | null;
  note: string;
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
  studioComparison?: StudioComparisonSummary | null;
  disclaimer: string;
  auditedAt?: string;
  floorSqFtUsed?: number;
};

export type QuoteStudioBudget = {
  materialsUsd: number;
  laborLowUsd?: number;
  laborHighUsd?: number;
  activeTierLabel?: string | null;
  itemCount?: number;
};

const money = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);

const VERDICT_LABEL: Record<AuditedBidLine['verdict'], string> = {
  fair: 'Fair / Market',
  high: 'Markup Alert',
  low: 'Unusually Low',
  unverified: 'Custom Scope',
};

/**
 * Lightweight zero-dependency PDF text extractor for uncompressed/simple text
 * PDFs. Returns empty string for scanned/compressed PDFs so the UI can guide
 * the user to upload a screenshot or paste text.
 */
function extractReadablePdfText(bytes: Uint8Array): string {
  const raw = new TextDecoder('latin1').decode(bytes);
  const chunks: string[] = [];
  const tjMatches = raw.match(/\((?:\\.|[^\\()])*\)\s*Tj/g) ?? [];
  for (const m of tjMatches) {
    const inner = m.slice(1, m.lastIndexOf(')'));
    chunks.push(inner.replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n'));
  }
  const tjArrayMatches = raw.match(/\[(?:[^\]]*)\]\s*TJ/g) ?? [];
  for (const arr of tjArrayMatches) {
    const parts = arr.match(/\((?:\\.|[^\\()])*\)/g) ?? [];
    const joined = parts
      .map((p) => p.slice(1, -1).replace(/\\([()\\])/g, '$1'))
      .join('');
    if (joined.trim()) chunks.push(joined);
  }
  const text = chunks
    .join('\n')
    .replace(/[^\x20-\x7E\n$.,:%/-]/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length >= 20 && /\$\s*\d|\d{2,}/.test(text) ? text.slice(0, 11000) : '';
}

export function QuoteXRayModal({
  roomTitle,
  floorSqFt,
  floorSqFtSource = 'assumed',
  studioBudget,
  initialReport = null,
  onReport,
  onImportToBudget,
  onClose,
}: {
  roomTitle: string;
  floorSqFt: number;
  floorSqFtSource?: 'measured' | 'photo-scale' | 'assumed';
  studioBudget?: QuoteStudioBudget;
  initialReport?: BidAuditReport | null;
  onReport?: (report: BidAuditReport | null) => void;
  onImportToBudget?: (items: StudioItem[]) => void;
  onClose: () => void;
}) {
  const [bidText, setBidText] = useState('');
  const [bidImageName, setBidImageName] = useState('');
  const [bidImageSha, setBidImageSha] = useState<string | null>(null);
  const [sqFtInput, setSqFtInput] = useState(
    String(Math.max(20, Math.round(initialReport?.floorSqFtUsed ?? floorSqFt ?? 120))),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<BidAuditReport | null>(initialReport);
  const [copied, setCopied] = useState(false);
  const [imported, setImported] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleFile = async (file: File) => {
    setError('');
    setBusy(true);
    try {
      const lower = file.name.toLowerCase();
      if (file.type === 'text/plain' || lower.endsWith('.txt')) {
        const text = (await file.text()).trim().slice(0, 11500);
        if (!text) throw new Error('That text file is empty.');
        setBidText(text);
        setBidImageSha(null);
        setBidImageName(`Loaded text: ${file.name}`);
        return;
      }
      if (file.type === 'application/pdf' || lower.endsWith('.pdf')) {
        const buf = new Uint8Array(await file.arrayBuffer());
        const extracted = extractReadablePdfText(buf);
        if (!extracted) {
          setError(
            'That PDF appears to be a scanned image or compressed stream. Upload a screenshot/photo of the quote page or copy-paste its lines above.',
          );
          return;
        }
        setBidText(extracted);
        setBidImageSha(null);
        setBidImageName(`Extracted PDF: ${file.name}`);
        return;
      }
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const stored = (await workspaceRequest('/studio/photo', {
        data,
        name: file.name,
        origin: 'owner',
      })) as { sha256: string };
      setBidImageSha(stored.sha256);
      setBidImageName(file.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load estimate file.');
    } finally {
      setBusy(false);
    }
  };

  const runAudit = async () => {
    if (!bidText.trim() && !bidImageSha) {
      setError('Paste contractor quote text or upload a photo/PDF of the estimate first.');
      return;
    }
    const parsedSqFt = Math.min(3000, Math.max(10, Math.round(Number(sqFtInput) || floorSqFt || 120)));
    setBusy(true);
    setError('');
    setImported(false);
    try {
      const res = (await workspaceRequest('/studio/audit-quote', {
        bidText: bidText.trim(),
        ...(bidImageSha ? { bidImageSha256: bidImageSha } : {}),
        roomKind: roomTitle,
        floorSqFt: parsedSqFt,
        ...(studioBudget && studioBudget.materialsUsd > 0 ? { studioBudget } : {}),
      })) as BidAuditReport;
      const stamped: BidAuditReport = {
        ...res,
        auditedAt: new Date().toISOString(),
        floorSqFtUsed: parsedSqFt,
      };
      setReport(stamped);
      onReport?.(stamped);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not audit contractor quote.');
    } finally {
      setBusy(false);
    }
  };

  const copyQuestions = () => {
    if (!report) return;
    const body = [
      `Hi — thanks for sending the ${roomTitle} estimate (${money(report.totalQuotedUsd)}). Before we finalize, could you clarify a few quick items?`,
      '',
      ...report.negotiationQuestions.map((q, i) => `${i + 1}. ${q}`),
      '',
      'Thanks!',
    ].join('\n');
    void navigator.clipboard?.writeText(body).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    });
  };

  const importLines = () => {
    if (!report || !onImportToBudget) return;
    const items: StudioItem[] = report.lines.map((line) => ({
      id: crypto.randomUUID(),
      name: `[Bid] ${line.description}`.slice(0, 200),
      category: line.category === 'lighting' ? 'lighting' : 'other',
      action: 'add',
      quantity: 1,
      unitAllowanceMinor: Math.round(line.quotedUsd * 100),
      allowanceSource: 'owner',
    }));
    onImportToBudget(items);
    setImported(true);
  };

  return (
    <Modal title={`Contractor Quote X-Ray · ${roomTitle}`} onClose={onClose} className="nl-wide-modal">
      <div className="nl-modal">
        <p className="nl-lead">
          Paste a contractor bid or upload a photo, screenshot, or text PDF of an estimate.
          RenovAgent benchmarks every line against trimmed live retail SKUs, rough trade bands, and
          your active Studio plan.
        </p>

        <div className="nl-sqft-row">
          <label htmlFor="nl-xray-sqft">
            Room area (sq ft)
            <span className="nl-sqft-source">
              {floorSqFtSource === 'measured'
                ? 'From entered room size'
                : floorSqFtSource === 'photo-scale'
                  ? 'From photo-scale estimate'
                  : 'Assumed 120 sq ft — adjust for accuracy'}
            </span>
          </label>
          <input
            id="nl-xray-sqft"
            type="number"
            min={10}
            max={3000}
            step={1}
            value={sqFtInput}
            onChange={(e) => setSqFtInput(e.target.value)}
            disabled={busy}
          />
          {studioBudget && studioBudget.materialsUsd > 0 && (
            <span className="nl-studio-pill">
              Comparing vs. Studio plan: {money(studioBudget.materialsUsd)} materials
              {studioBudget.activeTierLabel ? ` (${studioBudget.activeTierLabel})` : ''}
            </span>
          )}
        </div>

        <textarea
          className="nl-textarea"
          rows={5}
          placeholder={`Example:\nDemo & disposal: $900\nLVP flooring supply & install (140 sq ft): $3,800\nQuartz countertop & sink cutout: $3,200\nRecessed LED lights (4): $1,100`}
          value={bidText}
          onChange={(e) => setBidText(e.target.value)}
          disabled={busy}
        />

        <div className="nl-bar">
          <input
            ref={fileRef}
            type="file"
            accept="image/*,.pdf,.txt,application/pdf,text/plain"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleFile(f);
            }}
          />
          <button
            type="button"
            className="nl-btn"
            disabled={busy}
            onClick={() => fileRef.current?.click()}
          >
            {bidImageName ? bidImageName : 'Upload photo, PDF, or text bid'}
          </button>
          <button type="button" className="nl-btn is-primary" disabled={busy} onClick={() => void runAudit()}>
            {busy ? 'Auditing quote…' : report ? 'Re-run Quote X-Ray' : 'Run Quote X-Ray'}
          </button>
          {report && !busy && (
            <button
              type="button"
              className="nl-btn"
              onClick={() => {
                setReport(null);
                onReport?.(null);
              }}
            >
              Clear audit
            </button>
          )}
        </div>

        {error && (
          <p className="nl-error" role="alert">
            {error}
          </p>
        )}

        {report && (
          <div className="nl-audit-report">
            <div className="nl-audit-summary">
              <div>
                <small>Quoted total</small>
                <strong>{money(report.totalQuotedUsd)}</strong>
              </div>
              <div>
                <small>Trimmed benchmark band</small>
                <strong>
                  {money(report.benchmarkLowUsd)}–{money(report.benchmarkHighUsd)}
                </strong>
              </div>
              <div>
                <small>Verdict</small>
                <strong className={`nl-status is-${report.overallStatus}`}>
                  {report.overallStatus === 'looks-fair'
                    ? 'Within market band'
                    : report.overallStatus === 'review-markups'
                      ? 'Review flagged markups'
                      : 'Scope items missing'}
                </strong>
              </div>
            </div>

            {report.studioComparison && (
              <div className="nl-studio-compare">
                <div>
                  <strong>Your Studio Plan vs. Contractor Bid</strong>
                  <p>{report.studioComparison.summary}</p>
                </div>
                <div className="nl-studio-compare-nums">
                  <span>
                    Studio materials: <strong>{money(report.studioComparison.studioMaterialsUsd)}</strong>
                  </span>
                  <span>
                    Est. materials + install:{' '}
                    <strong>
                      {money(report.studioComparison.studioTotalLowUsd)}–
                      {money(report.studioComparison.studioTotalHighUsd)}
                    </strong>
                  </span>
                </div>
              </div>
            )}

            <ul className="nl-audit-lines">
              {report.lines.map((line, idx) => (
                <li key={`${idx}-${line.description}`}>
                  <div className="nl-audit-line-main">
                    <span className={`nl-verdict is-${line.verdict}`}>
                      {VERDICT_LABEL[line.verdict]}
                    </span>
                    <strong>{line.description}</strong>
                    <p>{line.note}</p>
                  </div>
                  <div className="nl-audit-line-price">
                    <strong>{money(line.quotedUsd)}</strong>
                    {line.benchmarkLowUsd !== null && line.benchmarkHighUsd !== null && (
                      <small>
                        Band: {money(line.benchmarkLowUsd)}–{money(line.benchmarkHighUsd)}
                      </small>
                    )}
                  </div>
                </li>
              ))}
            </ul>

            {!!report.missingScopeFlags.length && (
              <div className="nl-audit-box">
                <h4>Missing scope &amp; change-order risks</h4>
                <ul>
                  {report.missingScopeFlags.map((f) => (
                    <li key={f}>{f}</li>
                  ))}
                </ul>
              </div>
            )}

            {!!report.negotiationQuestions.length && (
              <div className="nl-audit-box">
                <div className="nl-audit-box-head">
                  <h4>Questions to send your contractor</h4>
                  <div className="nl-bar">
                    {onImportToBudget && (
                      <button type="button" className="nl-btn" onClick={importLines} disabled={imported}>
                        {imported ? 'Imported to Room Budget ✓' : 'Import lines to Room Budget'}
                      </button>
                    )}
                    <button type="button" className="nl-btn is-primary" onClick={copyQuestions}>
                      {copied ? 'Copied email ✓' : 'Copy negotiation email'}
                    </button>
                  </div>
                </div>
                <ol>
                  {report.negotiationQuestions.map((q) => (
                    <li key={q}>{q}</li>
                  ))}
                </ol>
              </div>
            )}

            <small className="nl-disclaimer">
              {report.disclaimer} Saved automatically to this room &amp; included in your Project Packet.
            </small>
          </div>
        )}
      </div>
    </Modal>
  );
}
