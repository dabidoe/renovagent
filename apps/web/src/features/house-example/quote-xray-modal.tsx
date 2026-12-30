import { useRef, useState } from 'react';
import { Modal } from '../../components/modal.js';
import { workspaceRequest } from '../../adapters/http/project-repository.js';
import './next-level-modals.css';

type AuditedBidLine = {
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

type BidAuditReport = {
  totalQuotedUsd: number;
  benchmarkLowUsd: number;
  benchmarkHighUsd: number;
  overallStatus: 'looks-fair' | 'review-markups' | 'incomplete-scope';
  lines: AuditedBidLine[];
  missingScopeFlags: string[];
  negotiationQuestions: string[];
  disclaimer: string;
};

const money = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 }).format(n);

const VERDICT_LABEL: Record<AuditedBidLine['verdict'], string> = {
  fair: 'Fair / Market',
  high: 'Markup Alert',
  low: 'Unusually Low',
  unverified: 'Custom Scope',
};

export function QuoteXRayModal({
  roomTitle,
  floorSqFt,
  onClose,
}: {
  roomTitle: string;
  floorSqFt: number;
  onClose: () => void;
}) {
  const [bidText, setBidText] = useState('');
  const [bidImageName, setBidImageName] = useState('');
  const [bidImageSha, setBidImageSha] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [report, setReport] = useState<BidAuditReport | null>(null);
  const [copied, setCopied] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const handleFile = async (file: File) => {
    setError('');
    setBusy(true);
    try {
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
      setError(e instanceof Error ? e.message : 'Could not upload estimate photo.');
    } finally {
      setBusy(false);
    }
  };

  const runAudit = async () => {
    if (!bidText.trim() && !bidImageSha) {
      setError('Paste contractor quote text or upload a photo of the estimate first.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = (await workspaceRequest('/studio/audit-quote', {
        bidText: bidText.trim(),
        ...(bidImageSha ? { bidImageSha256: bidImageSha } : {}),
        roomKind: roomTitle,
        floorSqFt: Math.max(20, Math.round(floorSqFt || 120)),
      })) as BidAuditReport;
      setReport(res);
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

  return (
    <Modal title={`Contractor Quote X-Ray · ${roomTitle}`} onClose={onClose} className="nl-wide-modal">
      <div className="nl-modal">
        <p className="nl-lead">
          Paste a contractor bid or upload a screenshot/photo of a paper estimate. RenovAgent
          benchmarks every line against live dated retail SKUs + rough trade bands and spots missing
          scope.
        </p>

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
            accept="image/*"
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
            {bidImageName ? `Attached: ${bidImageName}` : 'Upload quote photo / screenshot'}
          </button>
          <button type="button" className="nl-btn is-primary" disabled={busy} onClick={() => void runAudit()}>
            {busy ? 'Auditing quote…' : 'Run Quote X-Ray'}
          </button>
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
                <small>Rough benchmark band</small>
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
                  <button type="button" className="nl-btn" onClick={copyQuestions}>
                    {copied ? 'Copied email ✓' : 'Copy negotiation email'}
                  </button>
                </div>
                <ol>
                  {report.negotiationQuestions.map((q) => (
                    <li key={q}>{q}</li>
                  ))}
                </ol>
              </div>
            )}

            <small className="nl-disclaimer">{report.disclaimer}</small>
          </div>
        )}
      </div>
    </Modal>
  );
}
