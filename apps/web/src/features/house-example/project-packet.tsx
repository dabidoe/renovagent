import { useMemo, useState } from 'react';
import type { StudioItem } from '@renovagent/contracts';
import { Modal } from '../../components/modal.js';
import { money, type HouseProject, type RoomPick, type RoomTakeoff } from './paint-floor.js';
import type { BidAuditReport } from './quote-xray-modal.js';
import './project-packet.css';

export type ProjectPacketRoom = {
  id: string;
  title: string;
  size?: { xFt: number; yFt: number };
  pick: RoomPick;
  takeoff: RoomTakeoff;
  items: StudioItem[];
  demoFloorReplaced: boolean;
  activeTierLabel?: string | null;
  quoteAudit?: BidAuditReport | null;
};

type ConsolidatedLine = {
  key: string;
  name: string;
  group: string;
  quantity: number | null;
  unitPriceMinor: number | null;
  totalMinor: number | null;
  rooms: string[];
  url?: string;
};

type SchedulePhase = {
  id: string;
  step: number;
  title: string;
  trade: string;
  days: number;
  rooms: string[];
  notes: string;
};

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

function buildConsolidatedLines(rooms: ProjectPacketRoom[]): ConsolidatedLine[] {
  const map = new Map<string, ConsolidatedLine>();

  const add = (
    group: string,
    name: string,
    qty: number | null,
    unitMinor: number | null,
    roomTitle: string,
    url?: string,
  ) => {
    const cleanName = name.trim();
    const key = `${group}::${cleanName.toLowerCase()}::${unitMinor ?? 'tbd'}`;
    const existing = map.get(key);
    if (existing) {
      if (qty !== null) {
        existing.quantity = (existing.quantity ?? 0) + qty;
      }
      if (existing.quantity !== null && existing.unitPriceMinor !== null) {
        existing.totalMinor = existing.quantity * existing.unitPriceMinor;
      }
      if (!existing.rooms.includes(roomTitle)) existing.rooms.push(roomTitle);
      if (!existing.url && url) existing.url = url;
      return;
    }
    map.set(key, {
      key,
      name: cleanName,
      group,
      quantity: qty,
      unitPriceMinor: unitMinor,
      totalMinor: qty !== null && unitMinor !== null ? qty * unitMinor : null,
      rooms: [roomTitle],
      url,
    });
  };

  for (const room of rooms) {
    for (const line of room.takeoff.lines) {
      add(
        'Paint & finishes',
        line.productName,
        line.purchaseUnits,
        line.unitPriceMinor,
        room.title,
      );
    }
    for (const item of room.items) {
      if (item.action === 'keep') continue;
      add(
        'Materials & swaps',
        item.name,
        item.quantity,
        item.unitAllowanceMinor,
        room.title,
        item.url,
      );
    }
  }

  return [...map.values()].sort((a, b) => {
    const aPriced = a.totalMinor !== null ? 0 : 1;
    const bPriced = b.totalMinor !== null ? 0 : 1;
    if (aPriced !== bPriced) return aPriced - bPriced;
    return (b.totalMinor ?? 0) - (a.totalMinor ?? 0);
  });
}

function buildTradeSequence(rooms: ProjectPacketRoom[]): SchedulePhase[] {
  const paintRooms = rooms.filter((r) => r.pick.color).map((r) => r.title);
  const floorRooms = rooms
    .filter(
      (r) =>
        r.pick.floor !== 'keep' ||
        r.demoFloorReplaced ||
        r.items.some(
          (i) => i.action !== 'keep' && /lvp|vinyl|plank|hardwood|laminate|floor/i.test(i.name),
        ),
    )
    .map((r) => r.title);
  const tileRooms = rooms
    .filter((r) =>
      r.items.some(
        (i) => i.action !== 'keep' && /porcelain|tile|thinset|grout|backer/i.test(i.name),
      ),
    )
    .map((r) => r.title);
  const plumbingRooms = rooms
    .filter((r) =>
      r.items.some(
        (i) => i.action !== 'keep' && /vanity|faucet|toilet|sink|shower|tub|plumb/i.test(i.name),
      ),
    )
    .map((r) => r.title);
  const lightingRooms = rooms
    .filter((r) =>
      r.items.some(
        (i) =>
          i.action !== 'keep' &&
          (i.category === 'lighting' || /light|recessed|wafer|sconce|pendant|wire/i.test(i.name)),
      ),
    )
    .map((r) => r.title);
  const counterRooms = rooms
    .filter((r) =>
      r.items.some((i) => i.action !== 'keep' && /counter|slab|quartz|granite/i.test(i.name)),
    )
    .map((r) => r.title);
  const doorRooms = rooms
    .filter((r) =>
      r.items.some((i) => i.action !== 'keep' && /door|window|prehung|jamb/i.test(i.name)),
    )
    .map((r) => r.title);

  const phases: Omit<SchedulePhase, 'step'>[] = [];

  if (floorRooms.length || tileRooms.length || plumbingRooms.length || counterRooms.length) {
    phases.push({
      id: 'demo',
      title: 'Site protection, demo & haul-away',
      trade: 'General / Demo',
      days: Math.max(1, Math.ceil(rooms.length / 3)),
      rooms: [...new Set([...floorRooms, ...tileRooms, ...plumbingRooms, ...counterRooms])],
      notes:
        'Protect adjacent floors, remove old flooring/fixtures, inspect subfloor and substrates.',
    });
  }

  if (plumbingRooms.length || lightingRooms.length || doorRooms.length) {
    phases.push({
      id: 'rough-in',
      title: 'Rough-in & framing adjustments',
      trade: 'Licensed Trade / Carpentry',
      days: Math.max(
        1,
        Math.ceil((plumbingRooms.length + lightingRooms.length + doorRooms.length) / 2),
      ),
      rooms: [...new Set([...plumbingRooms, ...lightingRooms, ...doorRooms])],
      notes:
        'Confirm shutoffs, box locations, rough openings, and any required local permit inspections.',
    });
  }

  if (tileRooms.length) {
    phases.push({
      id: 'tile',
      title: 'Substrate prep, tile setting & grout',
      trade: 'Tile Setter',
      days: Math.max(2, tileRooms.length * 2),
      rooms: tileRooms,
      notes:
        'Verify waterproofing/backer board, layout dry-fit, set tile, allow cure before grouting.',
    });
  }

  if (paintRooms.length) {
    phases.push({
      id: 'paint',
      title: 'Patch, prime & paint walls',
      trade: 'Painter',
      days: Math.max(1, Math.ceil(paintRooms.length * 0.75)),
      rooms: paintRooms,
      notes:
        'Repair nail holes/cracks, spot-prime, apply two finish coats before final flooring goes down.',
    });
  }

  if (floorRooms.length) {
    phases.push({
      id: 'flooring',
      title: 'Flooring install, transitions & trim',
      trade: 'Flooring Installer',
      days: Math.max(1, Math.ceil(floorRooms.length * 0.75)),
      rooms: floorRooms,
      notes:
        'Acclimate planks per manufacturer spec, lay underlayment, install flooring and quarter-round.',
    });
  }

  if (counterRooms.length || plumbingRooms.length || lightingRooms.length) {
    phases.push({
      id: 'trim-out',
      title: 'Countertops, fixtures & lighting trim-out',
      trade: 'Finish Trades',
      days: Math.max(
        1,
        Math.ceil((counterRooms.length + plumbingRooms.length + lightingRooms.length) / 2),
      ),
      rooms: [...new Set([...counterRooms, ...plumbingRooms, ...lightingRooms])],
      notes:
        'Template/set countertops, connect plumbing trim and lighting fixtures, test circuits and leaks.',
    });
  }

  phases.push({
    id: 'punch',
    title: 'Final punch list & clean handoff',
    trade: 'Owner / GC Walkthrough',
    days: 1,
    rooms: rooms.map((r) => r.title),
    notes: 'Touch-up paint, caulk seams, confirm material receipts and warranty registrations.',
  });

  return phases.map((p, idx) => ({ ...p, step: idx + 1 }));
}

export function ProjectPacketModal({
  project,
  rooms,
  onClose,
}: {
  project: HouseProject;
  rooms: ProjectPacketRoom[];
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'overview' | 'buylist' | 'schedule' | 'cashflow' | 'audits'>(
    'overview',
  );
  const [phaseDays, setPhaseDays] = useState<Record<string, number>>({});
  const [contingencyPct, setContingencyPct] = useState(10);
  const [laborBudgetUsd, setLaborBudgetUsd] = useState(0);

  const auditedRooms = useMemo(() => rooms.filter((r) => Boolean(r.quoteAudit)), [rooms]);

  const consolidated = useMemo(() => buildConsolidatedLines(rooms), [rooms]);
  const basePhases = useMemo(() => buildTradeSequence(rooms), [rooms]);
  const phases = basePhases.map((p) => ({
    ...p,
    days: phaseDays[p.id] ?? p.days,
  }));

  const totalSqFt = rooms.reduce((sum, r) => sum + (r.size ? r.size.xFt * r.size.yFt : 0), 0);
  const totalFinishesMinor = rooms.reduce((sum, r) => sum + r.takeoff.totalMinor, 0);
  const totalItemsMinor = rooms.reduce(
    (sum, r) =>
      sum +
      r.items.reduce((s, i) => {
        if (i.action === 'keep' || i.quantity === null || i.unitAllowanceMinor === null) return s;
        return s + i.quantity * i.unitAllowanceMinor;
      }, 0),
    0,
  );
  const grandMaterialsMinor = totalFinishesMinor + totalItemsMinor;
  const unpricedCount = consolidated.filter((l) => l.totalMinor === null).length;
  const totalDays = phases.reduce((sum, p) => sum + p.days, 0);

  const exportProjectCsv = () => {
    const rows: (string | number)[][] = [
      ['Renovagent Project Packet', project.address],
      ['Generated', new Date().toISOString().slice(0, 10)],
      ['Included Rooms', rooms.length],
      ['Total Sized Floor Area (sq ft)', totalSqFt ? totalSqFt.toFixed(1) : ''],
      ['Materials Subtotal (USD)', (grandMaterialsMinor / 100).toFixed(2)],
      [],
      ['--- ROOM SUMMARY ---'],
      [
        'Room',
        'Floor Area (sq ft)',
        'Finishes (USD)',
        'Swaps & Room List (USD)',
        'Room Total (USD)',
      ],
      ...rooms.map((r) => {
        const itemsMinor = r.items.reduce((s, i) => {
          if (i.action === 'keep' || i.quantity === null || i.unitAllowanceMinor === null) return s;
          return s + i.quantity * i.unitAllowanceMinor;
        }, 0);
        return [
          r.title,
          r.size ? (r.size.xFt * r.size.yFt).toFixed(1) : 'Needs size',
          (r.takeoff.totalMinor / 100).toFixed(2),
          (itemsMinor / 100).toFixed(2),
          ((r.takeoff.totalMinor + itemsMinor) / 100).toFixed(2),
        ];
      }),
      [],
      ['--- CONSOLIDATED MASTER BUY LIST ---'],
      [
        'Group',
        'Item / SKU',
        'Rooms',
        'Total Qty',
        'Unit Price (USD)',
        'Line Total (USD)',
        'Supplier URL',
      ],
      ...consolidated.map((l) => [
        l.group,
        l.name,
        l.rooms.join('; '),
        l.quantity === null ? 'TBD' : l.quantity,
        l.unitPriceMinor === null ? '' : (l.unitPriceMinor / 100).toFixed(2),
        l.totalMinor === null ? '' : (l.totalMinor / 100).toFixed(2),
        l.url ?? '',
      ]),
      [],
      ['--- TRADE SEQUENCE ---'],
      ['Step', 'Phase', 'Trade', 'Est. Days', 'Rooms', 'Notes'],
      ...phases.map((p) => [p.step, p.title, p.trade, p.days, p.rooms.join('; '), p.notes]),
      ...(auditedRooms.length
        ? [
            [],
            ['--- CONTRACTOR QUOTE X-RAY AUDITS ---'],
            [
              'Room',
              'Active Tier',
              'Quoted Total (USD)',
              'Benchmark Band (USD)',
              'Status',
              'Missing Scope / Flags',
            ],
            ...auditedRooms.map((r) => [
              r.title,
              r.activeTierLabel ?? '',
              r.quoteAudit!.totalQuotedUsd.toFixed(2),
              `${r.quoteAudit!.benchmarkLowUsd}-${r.quoteAudit!.benchmarkHighUsd}`,
              r.quoteAudit!.overallStatus,
              r.quoteAudit!.missingScopeFlags.join(' | '),
            ]),
          ]
        : []),
    ];
    const csv = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    const slug = project.address
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    link.href = url;
    link.download = `renovagent-${slug || 'project'}-packet.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const printBidPacket = () => {
    const win = window.open('', '_blank', 'noopener,noreferrer');
    if (!win) return;
    const roomRows = rooms
      .map((r) => {
        const itemsMinor = r.items.reduce((s, i) => {
          if (i.action === 'keep' || i.quantity === null || i.unitAllowanceMinor === null) return s;
          return s + i.quantity * i.unitAllowanceMinor;
        }, 0);
        return `<tr>
          <td><strong>${escapeHtml(r.title)}</strong></td>
          <td class="num">${r.size ? `${Math.round(r.size.xFt * r.size.yFt)} sq ft` : 'Needs size'}</td>
          <td class="num">${money(r.takeoff.totalMinor)}</td>
          <td class="num">${money(itemsMinor)}</td>
          <td class="num"><strong>${money(r.takeoff.totalMinor + itemsMinor)}</strong></td>
        </tr>`;
      })
      .join('');
    const buyRows = consolidated
      .map(
        (l) => `<tr>
          <td>${escapeHtml(l.name)}${l.url ? ` · <a href="${escapeHtml(l.url)}">Listing</a>` : ''}</td>
          <td>${escapeHtml(l.rooms.join(', '))}</td>
          <td class="num">${l.quantity === null ? 'TBD' : l.quantity}</td>
          <td class="num">${l.unitPriceMinor === null ? 'TBD' : money(l.unitPriceMinor)}</td>
          <td class="num">${l.totalMinor === null ? 'TBD' : money(l.totalMinor)}</td>
        </tr>`,
      )
      .join('');
    const phaseRows = phases
      .map(
        (p) => `<tr>
          <td class="num">${p.step}</td>
          <td><strong>${escapeHtml(p.title)}</strong><div class="sub">${escapeHtml(p.notes)}</div></td>
          <td>${escapeHtml(p.trade)}</td>
          <td>${escapeHtml(p.rooms.join(', '))}</td>
          <td class="num">${p.days}d</td>
        </tr>`,
      )
      .join('');
    const auditSection = auditedRooms.length
      ? `<h2>Contractor Quote X-Ray Audits (${auditedRooms.length})</h2>
<table>
  <thead><tr><th>Room</th><th class="num">Quoted</th><th class="num">Benchmark Band</th><th>Status &amp; Key Flags</th></tr></thead>
  <tbody>${auditedRooms
    .map((r) => {
      const a = r.quoteAudit!;
      const flags = [...a.missingScopeFlags, ...(a.studioComparison ? [a.studioComparison.summary] : [])]
        .slice(0, 3)
        .map((f) => escapeHtml(f))
        .join('<br/>');
      return `<tr>
        <td><strong>${escapeHtml(r.title)}</strong>${r.activeTierLabel ? `<div class="sub">${escapeHtml(r.activeTierLabel)}</div>` : ''}</td>
        <td class="num"><strong>$${Math.round(a.totalQuotedUsd).toLocaleString()}</strong></td>
        <td class="num">$${Math.round(a.benchmarkLowUsd).toLocaleString()}–$${Math.round(a.benchmarkHighUsd).toLocaleString()}</td>
        <td><strong>${escapeHtml(a.overallStatus)}</strong><div class="sub">${flags}</div></td>
      </tr>`;
    })
    .join('')}</tbody>
</table>`
      : '';
    win.document.write(`<!doctype html>
<html lang="en"><head><meta charset="utf-8" />
<title>Renovagent Bid Packet — ${escapeHtml(project.address)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Inter', sans-serif; color: #161614; margin: 40px; line-height: 1.5; }
  header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #1f3a2e; padding-bottom: 14px; margin-bottom: 24px; }
  h1 { margin: 0; font-size: 24px; letter-spacing: -0.02em; }
  h2 { margin: 28px 0 10px; font-size: 14px; text-transform: uppercase; letter-spacing: 0.06em; color: #1f3a2e; }
  .meta { color: #5c5a54; font-size: 12px; }
  .kpis { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 24px; }
  .kpi { border: 1px solid #e2dfd7; border-radius: 10px; padding: 12px 14px; }
  .kpi span { display: block; font-size: 11px; color: #5c5a54; text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi strong { font-size: 18px; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #e2dfd7; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; color: #5c5a54; letter-spacing: 0.04em; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .sub { font-size: 11px; color: #5c5a54; margin-top: 2px; }
  footer { margin-top: 32px; font-size: 11px; color: #5c5a54; border-top: 1px solid #e2dfd7; padding-top: 12px; }
</style></head><body>
<header>
  <div><h1>${escapeHtml(project.address)}</h1><div class="meta">Project Bid Packet · Prepared ${new Date().toISOString().slice(0, 10)}</div></div>
  <div class="meta">renovagent.app</div>
</header>
<div class="kpis">
  <div class="kpi"><span>Rooms</span><strong>${rooms.length}</strong></div>
  <div class="kpi"><span>Sized Area</span><strong>${totalSqFt ? `${Math.round(totalSqFt)} sq ft` : 'Pending'}</strong></div>
  <div class="kpi"><span>Materials Subtotal</span><strong>${money(grandMaterialsMinor)}</strong></div>
  <div class="kpi"><span>Est. Duration</span><strong>${totalDays} working days</strong></div>
</div>
<h2>Room-by-room summary</h2>
<table>
  <thead><tr><th>Room</th><th class="num">Area</th><th class="num">Finishes</th><th class="num">Swaps &amp; List</th><th class="num">Subtotal</th></tr></thead>
  <tbody>${roomRows}</tbody>
</table>
<h2>Consolidated master buy list (${consolidated.length} lines)</h2>
<table>
  <thead><tr><th>Item / SKU</th><th>Rooms</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Total</th></tr></thead>
  <tbody>${buyRows || '<tr><td colspan="5">No items in scope yet.</td></tr>'}</tbody>
</table>
<h2>Trade sequence &amp; schedule</h2>
<table>
  <thead><tr><th class="num">#</th><th>Phase</th><th>Trade</th><th>Rooms</th><th class="num">Days</th></tr></thead>
  <tbody>${phaseRows}</tbody>
</table>
${auditSection}
<footer>Planning bid packet prepared in Renovagent. Dated supplier prices, demo allowances, and working-day estimates are not binding contractor quotes. Confirm site measurements, local permits, stock, labor, tax, and delivery before ordering or starting work.</footer>
</body></html>`);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 250);
  };

  return (
    <Modal title="Project packet" className="pf-packet-modal" onClose={onClose}>
      <div className="pf-packet">
        <div className="pf-packet-top">
          <div className="pf-packet-heading">
            <p className="pf-packet-address">{project.address}</p>
            <p className="pf-packet-sub">
              Whole-project budget, consolidated shopping list &amp; trade schedule
            </p>
          </div>
          <div className="pf-packet-exports">
            <button type="button" className="pf-est-btn" onClick={exportProjectCsv}>
              Export CSV
            </button>
            <button type="button" className="pf-est-btn is-primary" onClick={printBidPacket}>
              Print / Save PDF
            </button>
          </div>
        </div>

        <div className="pf-packet-kpis">
          <div>
            <span>Included rooms</span>
            <strong>{rooms.length}</strong>
          </div>
          <div>
            <span>Sized floor area</span>
            <strong>{totalSqFt ? `${Math.round(totalSqFt)} sq ft` : 'Needs size'}</strong>
          </div>
          <div>
            <span>Materials subtotal</span>
            <strong>{money(grandMaterialsMinor)}</strong>
          </div>
          <div>
            <span>Est. schedule</span>
            <strong>{totalDays} working days</strong>
          </div>
        </div>

        <div className="pf-packet-tabs" role="tablist" aria-label="Project packet sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'overview'}
            onClick={() => setTab('overview')}
          >
            Room summary
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'buylist'}
            onClick={() => setTab('buylist')}
          >
            Master buy list <span>{consolidated.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'schedule'}
            onClick={() => setTab('schedule')}
          >
            Trade sequence <span>{phases.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'cashflow'}
            onClick={() => setTab('cashflow')}
          >
            Cashflow &amp; Gantt
          </button>
          {auditedRooms.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'audits'}
              onClick={() => setTab('audits')}
            >
              Quote audits <span>{auditedRooms.length}</span>
            </button>
          )}
        </div>

        {tab === 'overview' && (
          <div className="pf-packet-panel">
            <div className="pf-packet-table-wrap">
              <table className="pf-packet-table">
                <thead>
                  <tr>
                    <th>Room</th>
                    <th className="is-num">Area</th>
                    <th className="is-num">Finishes</th>
                    <th className="is-num">Swaps &amp; list</th>
                    <th className="is-num">Subtotal</th>
                  </tr>
                </thead>
                <tbody>
                  {rooms.map((r) => {
                    const itemsMinor = r.items.reduce((s, i) => {
                      if (
                        i.action === 'keep' ||
                        i.quantity === null ||
                        i.unitAllowanceMinor === null
                      )
                        return s;
                      return s + i.quantity * i.unitAllowanceMinor;
                    }, 0);
                    return (
                      <tr key={r.id}>
                        <td>
                          <strong>{r.title}</strong>
                          {r.demoFloorReplaced && (
                            <span className="pf-packet-badge">Real floor SKU</span>
                          )}
                        </td>
                        <td className="is-num">
                          {r.size ? `${Math.round(r.size.xFt * r.size.yFt)} sq ft` : 'Needs size'}
                        </td>
                        <td className="is-num">{money(r.takeoff.totalMinor)}</td>
                        <td className="is-num">{money(itemsMinor)}</td>
                        <td className="is-num">
                          <strong>{money(r.takeoff.totalMinor + itemsMinor)}</strong>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="pf-packet-note">
              Materials subtotal only ({unpricedCount ? `${unpricedCount} unpriced lines · ` : ''}
              labor, tax, delivery &amp; permits separate).
            </p>
          </div>
        )}

        {tab === 'buylist' && (
          <div className="pf-packet-panel">
            {!consolidated.length ? (
              <p className="pf-packet-empty">No materials or swaps added yet.</p>
            ) : (
              <div className="pf-packet-table-wrap">
                <table className="pf-packet-table">
                  <thead>
                    <tr>
                      <th>Item / SKU</th>
                      <th>Rooms</th>
                      <th className="is-num">Qty</th>
                      <th className="is-num">Unit</th>
                      <th className="is-num">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {consolidated.map((line) => (
                      <tr key={line.key}>
                        <td>
                          <div className="pf-packet-item-name">
                            <strong>{line.name}</strong>
                            {line.url && (
                              <a href={line.url} target="_blank" rel="noreferrer">
                                Listing ↗
                              </a>
                            )}
                          </div>
                        </td>
                        <td className="pf-packet-rooms">{line.rooms.join(', ')}</td>
                        <td className="is-num">{line.quantity === null ? 'TBD' : line.quantity}</td>
                        <td className="is-num">
                          {line.unitPriceMinor === null ? 'TBD' : money(line.unitPriceMinor)}
                        </td>
                        <td className="is-num">
                          <strong>
                            {line.totalMinor === null ? 'TBD' : money(line.totalMinor)}
                          </strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="pf-packet-note">
              Duplicate SKUs and finishes across rooms are combined automatically so you order once.
            </p>
          </div>
        )}

        {tab === 'schedule' && (
          <div className="pf-packet-panel">
            <ol className="pf-timeline">
              {phases.map((phase) => (
                <li key={phase.id} className="pf-timeline-item">
                  <span className="pf-timeline-step">{phase.step}</span>
                  <div className="pf-timeline-body">
                    <div className="pf-timeline-head">
                      <div>
                        <strong>{phase.title}</strong>
                        <span className="pf-timeline-trade">{phase.trade}</span>
                      </div>
                      <label className="pf-timeline-days">
                        <input
                          type="number"
                          min={1}
                          max={60}
                          value={phase.days}
                          aria-label={`Estimated days for ${phase.title}`}
                          onChange={(e) =>
                            setPhaseDays((all) => ({
                              ...all,
                              [phase.id]: Math.max(1, Math.min(60, Number(e.target.value) || 1)),
                            }))
                          }
                        />
                        <span>days</span>
                      </label>
                    </div>
                    <p>{phase.notes}</p>
                    <small>{phase.rooms.join(' · ')}</small>
                  </div>
                </li>
              ))}
            </ol>
            <p className="pf-packet-note">
              Auto-sequenced from your selected rooms and swaps. Adjust working days to match crew
              availability and lead times.
            </p>
          </div>
        )}

        {tab === 'cashflow' && (
          <div className="pf-packet-panel pf-cashflow">
            <div className="pf-cashflow-controls">
              <label>
                Estimated labor &amp; trades ($)
                <input
                  type="number"
                  min={0}
                  max={500000}
                  step={250}
                  value={laborBudgetUsd || ''}
                  placeholder="0"
                  onChange={(e) => setLaborBudgetUsd(Math.max(0, Number(e.target.value) || 0))}
                />
              </label>
              <label>
                Contingency ({contingencyPct}%)
                <input
                  type="range"
                  min={0}
                  max={20}
                  step={5}
                  value={contingencyPct}
                  onChange={(e) => setContingencyPct(Number(e.target.value))}
                />
              </label>
            </div>

            {(() => {
              const baseMinor = grandMaterialsMinor + Math.round(laborBudgetUsd * 100);
              const totalWithContMinor = Math.round(baseMinor * (1 + contingencyPct / 100));
              const milestones = [
                { label: '1. Contract deposit (cap ≤10%)', pct: 10, gate: 'Signed scope & insurance verified' },
                { label: '2. Material drop & rough-in start', pct: 30, gate: 'Materials on site + rough-in inspection' },
                { label: '3. Finishes, tile & cabinetry', pct: 35, gate: 'Surfaces installed & dry-fit checked' },
                { label: '4. Final walkthrough & punchlist', pct: 25, gate: 'All punchlist items + lien waiver signed' },
              ];
              let cursorDay = 0;
              return (
                <>
                  <div className="pf-draw-grid">
                    {milestones.map((m) => (
                      <div key={m.label} className="pf-draw-card">
                        <div className="pf-draw-head">
                          <strong>{m.label}</strong>
                          <span>{m.pct}%</span>
                        </div>
                        <div className="pf-draw-amount">
                          {money(Math.round((totalWithContMinor * m.pct) / 100))}
                        </div>
                        <small>{m.gate}</small>
                      </div>
                    ))}
                  </div>

                  <div className="pf-gantt">
                    <div className="pf-gantt-head">
                      <strong>Visual trade schedule ({totalDays} working days)</strong>
                      <small>≈ {Math.max(1, Math.ceil(totalDays / 5))} work weeks</small>
                    </div>
                    <div className="pf-gantt-rows">
                      {phases.map((p) => {
                        const startPct = totalDays > 0 ? (cursorDay / totalDays) * 100 : 0;
                        const widthPct = totalDays > 0 ? Math.max(4, (p.days / totalDays) * 100) : 100;
                        const dayRange = `Day ${cursorDay + 1}–${cursorDay + p.days}`;
                        cursorDay += p.days;
                        return (
                          <div key={`gantt-${p.id}`} className="pf-gantt-row">
                            <div className="pf-gantt-label">
                              <span>{p.title}</span>
                              <small>{dayRange}</small>
                            </div>
                            <div className="pf-gantt-track">
                              <div
                                className="pf-gantt-bar"
                                style={{ left: `${startPct}%`, width: `${widthPct}%` }}
                                title={`${p.title}: ${p.days} day(s)`}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              );
            })()}
          </div>
        )}

        {tab === 'audits' && (
          <div className="pf-packet-panel">
            {auditedRooms.map((r) => {
              const a = r.quoteAudit!;
              return (
                <article key={`audit-${r.id}`} className="nl-audit-box" style={{ marginBottom: 12 }}>
                  <div className="nl-audit-box-head">
                    <h4>
                      {r.title}
                      {r.activeTierLabel ? ` · ${r.activeTierLabel}` : ''}
                    </h4>
                    <strong>
                      Quoted ${Math.round(a.totalQuotedUsd).toLocaleString()} (Band $
                      {Math.round(a.benchmarkLowUsd).toLocaleString()}–$
                      {Math.round(a.benchmarkHighUsd).toLocaleString()})
                    </strong>
                  </div>
                  {a.studioComparison && <p style={{ margin: 0, fontSize: 12 }}>{a.studioComparison.summary}</p>}
                  {!!a.missingScopeFlags.length && (
                    <ul>
                      {a.missingScopeFlags.map((flag) => (
                        <li key={flag}>{flag}</li>
                      ))}
                    </ul>
                  )}
                  {!!a.negotiationQuestions.length && (
                    <ol>
                      {a.negotiationQuestions.map((q) => (
                        <li key={q}>{q}</li>
                      ))}
                    </ol>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
