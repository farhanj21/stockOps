'use client';

import { useState } from 'react';
import { Icon } from '@/components/Icon';
import { poValue } from '@/lib/export';
import { fmt, fmtDate, money, num, plural, qu, today } from '@/lib/format';
import { useCurrentUser, useShowCost } from '@/lib/hooks';
import { lineBalance, lineReceipts, lineShort, requestLabel } from '@/lib/requests';
import { isAdminRole } from '@/lib/roles';
import { useModel } from '@/lib/model';
import { useStore } from '@/lib/store';
import type { Ingredient, PoLine, PurchaseOrder } from '@/lib/types';
import { confirmDialog, toast, useUI } from '@/lib/ui';
import { Cells, SheetHeader } from './Sheet';
import { useOpeners } from './openers';

/** "1 of 3 received", "Closed", … for a purchase request. */
export function requestStatus(po: PurchaseOrder): { label: string; tone: 'ok' | 'info' | 'warn' } {
  if (po.status === 'Received') return po.lines.some(lineShort) ? { label: 'Closed short', tone: 'warn' } : { label: 'Closed', tone: 'ok' };
  if (po.pending) return { label: 'Number not issued', tone: 'warn' };
  const done = po.lines.filter((l) => l.done).length;
  if (done) return { label: `${done} of ${po.lines.length} done`, tone: 'warn' };
  return po.lines.some((l) => l.received) ? { label: 'Partly received', tone: 'warn' } : { label: 'Awaiting delivery', tone: 'info' };
}

/** "Received 200 kg of 250 kg · 50 kg to come" for an item something has arrived for, or that was force closed. */
export function receivedText(l: PoLine, unit: string) {
  const got = l.received?.qty ?? 0;
  if (!l.done && !got) return '';
  const diff = got - l.qty;
  const gap = !l.done ? `${qu(lineBalance(l), unit)} to come` : Math.abs(diff) < 1e-9 ? 'in full' : diff < 0 ? `${qu(-diff, unit)} short` : `${qu(diff, unit)} extra`;
  return `Received ${qu(got, unit)} of ${qu(l.qty, unit)} · ${gap}${l.forceClosed ? ' · force closed' : ''}`;
}

/** Full detail of one purchase request: its number is issued, then each item is received in as many deliveries as it takes, or force closed. */
export function PoSheet({ id }: { id: string }) {
  const SHOW_COST = useShowCost();
  const m = useModel();
  const { perms, roleId } = useCurrentUser();
  const deletePO = useStore((s) => s.deletePO);
  const forceClosePO = useStore((s) => s.forceClosePO);
  const close = useUI((s) => s.closeSheet);
  const [busy, setBusy] = useState(false);
  const po = m.data.pos.find((p) => p.id === id || p.key === id);
  if (!po) return null;

  const closed = po.status === 'Received';
  const status = requestStatus(po);
  const pending = po.lines.filter((l) => !l.done);
  const label = requestLabel(po);
  // Cancelling an open request needs "Receive deliveries"; removing closed history needs "Setup".
  // Only an Admin cancels or deletes a purchase request.
  const canDelete = isAdminRole(roleId);
  const canReceive = !closed && !po.pending && perms.receive;

  async function remove() {
    if (busy) return;
    const ok = await confirmDialog({
      title: po!.pending ? 'Delete this request?' : `Delete ${label}?`,
      body: closed
        ? "The request is removed from the history. In-hand stock doesn't change. This can't be undone."
        : "The request is cancelled and quantities still to arrive come off pipeline. What was already received stays in in-hand stock. This can't be undone.",
      confirmLabel: 'Delete request',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    const done = await deletePO(po!.id);
    setBusy(false);
    if (!done) return;
    close();
    toast(po!.pending ? 'Request deleted.' : `${label} deleted.`);
  }

  async function forceCloseAll() {
    if (busy || !po) return;
    const ok = await confirmDialog({
      title: `Force close ${po.id}?`,
      body: "The quantities below haven't arrived and come off pipeline. What was already received stays in stock. The request closes and nothing more can be received on it.",
      lines: pending.map((l) => [m.byId[l.ing]?.name ?? 'Deleted material', qu(lineBalance(l), m.byId[l.ing]?.unit ?? '')]),
      confirmLabel: 'Force close',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    const done = await forceClosePO(po.id, null);
    setBusy(false);
    if (done) toast(`${po.id} force closed.`);
  }

  const cells: [string, string][] = [
    ['Requested', fmtDate(po.date)],
    ['Requested by', po.by],
    ['Number issued', po.pending ? 'Not yet' : po.issuedOn ? fmtDate(po.issuedOn) : '—'],
    ['Issued by', po.issuedBy ?? '—'],
    ['Closed', closed ? fmtDate(po.received) : 'Not yet'],
    ['Closed by', closed ? (po.receivedBy ?? '—') : '—'],
  ];

  return (
    <>
      <SheetHeader kicker="Purchase Request" title={label} />
      <div className="sheet-body">
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 12 }}>
          <div>
            <div className="muted" style={{ fontSize: 12 }}>
              {plural(po.lines.length, 'item')}
              {SHOW_COST && ' · value at current prices'}
            </div>
            {SHOW_COST && (
              <div className="serif tnum" style={{ fontSize: 34, lineHeight: 1.1, color: 'var(--strong)' }}>
                {money(poValue(m, po))}
              </div>
            )}
          </div>
          <span className={`pill ${status.tone}`}>{status.label}</span>
        </div>
        <Cells cells={cells} />
        {po.pending && (perms.issue ? <IssueNumber id={po.id} next={m.nextPoId} /> : <PendingNote />)}
        <div>
          <div className="eyebrow" style={{ marginBottom: 8 }}>
            Items
          </div>
          <div className="sheet-list list">
            {po.lines.map((l) => (
              <RequestItem key={l.ing} pending={!!po.pending} code={po.id} placed={po.date} line={l} i={m.byId[l.ing]} canReceive={canReceive} />
            ))}
          </div>
          {SHOW_COST && (
            <div className="subtle" style={{ fontSize: 12, marginTop: 8 }}>
              Values use today&apos;s material prices, not the price paid at the time.
            </div>
          )}
        </div>
        {canReceive && pending.length > 1 && <ReceiveAll code={po.id} placed={po.date} items={pending.length} />}
        {canReceive && (
          <button type="button" className="btn btn-outline danger-btn" style={{ width: '100%' }} disabled={busy} onClick={forceCloseAll}>
            <Icon name="x" size={14} />
            Force close request
          </button>
        )}
        {canDelete && (
          <button type="button" className="btn btn-outline danger-btn" style={{ width: '100%' }} disabled={busy} onClick={remove}>
            <Icon name="trash" size={14} />
            {busy ? 'Working…' : 'Delete request'}
          </button>
        )}
      </div>
    </>
  );
}

function PendingNote() {
  return (
    <div className="readonly-note">
      <Icon name="lock" size={14} />
      Waiting for its number. An Admin, or the person an Admin assigned, issues it; after that the items can be received.
    </div>
  );
}

/** Admin, or whoever an Admin assigned: give the request its number. Starts from the next one in sequence. */
function IssueNumber({ id, next }: { id: string; next: string }) {
  const issueRequestNo = useStore((s) => s.issueRequestNo);
  const [typed, setTyped] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const no = typed ?? next;

  return (
    <form
      className="req-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !no.trim()) return;
        setBusy(true);
        const res = await issueRequestNo(id, no);
        setBusy(false);
        if (!res) return;
        // The request is now known by its number.
        if (useUI.getState().sheet?.id === id) useUI.getState().openSheet('po', res.id);
        toast(`${res.id} issued. Its items can now be received.`);
      }}
    >
      <PrNumberField value={no} onChange={setTyped} />
      <button type="submit" className="btn btn-primary" disabled={busy || !no.trim()}>
        {busy ? 'Saving…' : 'Issue number'}
      </button>
    </form>
  );
}

export function PrNumberField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="col" style={{ gap: 4 }}>
      <span className="field-label sm">Purchase request number</span>
      <input className="input" style={{ height: 44 }} value={value} maxLength={40} autoComplete="off" autoCapitalize="characters" onChange={(e) => onChange(e.target.value.toUpperCase())} />
    </label>
  );
}

function GrnField({ value, onChange, label, autoFocus }: { value: string; onChange: (v: string) => void; label?: string; autoFocus?: boolean }) {
  return (
    <label className="col" style={{ gap: 4 }}>
      <span className="field-label sm">GRN #</span>
      <input className="input" style={{ height: 44 }} placeholder="Goods received note no." value={value} maxLength={60} autoComplete="off" autoFocus={autoFocus} required onChange={(e) => onChange(e.target.value)} aria-label={label} />
    </label>
  );
}

/** Everything still to arrive came in one delivery: one GRN number and date for all of it. */
function ReceiveAll({ code, placed, items }: { code: string; placed: string; items: number }) {
  const receivePO = useStore((s) => s.receivePO);
  const [open, setOpen] = useState(false);
  const [grn, setGrn] = useState('');
  const [date, setDate] = useState(today());
  const [busy, setBusy] = useState(false);

  if (!open) {
    return (
      <button type="button" className="btn btn-outline" style={{ width: '100%' }} onClick={() => setOpen(true)}>
        <Icon name="check" size={14} stroke={2.5} color="var(--ok)" />
        Receive all remaining in full
      </button>
    );
  }
  return (
    <form
      className="req-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy || !grn.trim() || !date) return;
        setBusy(true);
        const done = await receivePO(code, { grn, date: date === today() ? undefined : date });
        setBusy(false);
        if (done) toast(`${code} received in full and closed.`);
      }}
    >
      <div className="subtle" style={{ fontSize: 12 }}>
        The full balance of {plural(items, 'item')} moves from pipeline into in-hand, and the request closes.
      </div>
      <div className="grid2" style={{ gap: 8 }}>
        <GrnField value={grn} onChange={setGrn} autoFocus />
        <label className="col" style={{ gap: 4 }}>
          <span className="field-label sm">Date received</span>
          <input className="input" style={{ height: 44 }} type="date" min={placed} max={today()} value={date} onChange={(e) => setDate(e.target.value)} />
        </label>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={busy || !grn.trim() || !date}>
          {busy ? 'Saving…' : 'Receive all'}
        </button>
        <button type="button" className="btn btn-outline" disabled={busy} onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** One item: what was requested, every delivery so far, and the forms to receive the balance or force close it. */
function RequestItem({ code, placed, pending, line: l, i, canReceive }: { code: string; placed: string; pending: boolean; line: PoLine; i: Ingredient | undefined; canReceive: boolean }) {
  const SHOW_COST = useShowCost();
  const { openMat } = useOpeners();
  const [mode, setMode] = useState<'receive' | 'close' | null>(null);
  const unit = i?.unit ?? '';
  const receipts = lineReceipts(l);
  const status = receivedText(l, unit);
  const short = lineShort(l);
  const done = () => setMode(null);

  return (
    <div className="req-item">
      <div className="req-item-head">
        <span className="row-main min0">
          {i ? (
            <button type="button" className="btn-link" style={{ fontSize: 14, fontWeight: 700, textAlign: 'left', color: 'var(--strong)' }} onClick={() => openMat(i.id)}>
              {i.name}
            </button>
          ) : (
            <span style={{ fontSize: 14, fontWeight: 700 }}>Deleted material</span>
          )}
          <span className="row-sub">
            {i ? `${fmt(l.packs)} × ${qu(num(i.pack), unit)} ${l.packs === 1 ? i.packName : i.packName + 's'}` : `${fmt(l.packs)} packs`} requested
          </span>
        </span>
        <span className="tnum" style={{ textAlign: 'right', fontSize: 13 }}>
          <span style={{ fontWeight: 700, display: 'block' }}>{i ? qu(l.qty, unit) : fmt(l.qty)}</span>
          {SHOW_COST && i && <span className="subtle">{money(l.qty * num(i.cost))}</span>}
        </span>
      </div>

      {status && (
        <div className="req-received">
          <span className={!l.done || short ? 'warn-text' : 'ok-text'} style={{ fontWeight: 600 }}>
            {l.done && <Icon name="check" size={12} stroke={2.6} />} {status}
          </span>
        </div>
      )}
      {receipts.map((r, n) => (
        <div key={n} className="req-received">
          <span className="tnum" style={{ fontWeight: 700 }}>
            {qu(r.qty, unit)}
          </span>
          <span>{r.grn ? `GRN ${r.grn}` : 'No GRN recorded'}</span>
          <span className="req-date tnum">
            <Icon name="calendar" size={12} /> {r.date ? fmtDate(r.date) : 'Date not recorded'}
            {r.by ? ` · ${r.by}` : ''}
          </span>
          {r.note && <span className="req-note">“{r.note}”</span>}
        </div>
      ))}
      {l.forceClosed && (
        <div className="req-received">
          <span className="req-date tnum">
            Force closed {fmtDate(l.forceClosed.date)}
            {l.forceClosed.by ? ` by ${l.forceClosed.by}` : ''}
          </span>
          {l.forceClosed.note && <span className="req-note">“{l.forceClosed.note}”</span>}
        </div>
      )}

      {!l.done &&
        (!canReceive ? (
          !l.received && (
            <div className="subtle" style={{ fontSize: 12 }}>
              {pending ? 'Waiting for the request number' : 'Awaiting delivery'}
            </div>
          )
        ) : mode === 'receive' ? (
          <ReceiveForm code={code} placed={placed} line={l} name={i?.name ?? 'Item'} unit={unit} onDone={done} />
        ) : mode === 'close' ? (
          <ForceCloseForm code={code} line={l} name={i?.name ?? 'Item'} unit={unit} onDone={done} />
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button type="button" className="btn btn-outline req-receive" onClick={() => setMode('receive')}>
              <Icon name="check" size={14} stroke={2.5} color="var(--ok)" />
              {l.received ? `Receive next delivery · ${qu(lineBalance(l), unit)} to come` : 'Receive full or partial delivery'}
            </button>
            <button type="button" className="btn btn-outline req-receive" onClick={() => setMode('close')}>
              Force close
            </button>
          </div>
        ))}
    </div>
  );
}

/** One delivery of an item: how much came, its GRN number and when. Anything less than the balance stays open. */
function ReceiveForm({ code, placed, line: l, name, unit, onDone }: { code: string; placed: string; line: PoLine; name: string; unit: string; onDone: () => void }) {
  const receivePOLine = useStore((s) => s.receivePOLine);
  const balance = lineBalance(l);
  const [qty, setQty] = useState(String(balance));
  const [grn, setGrn] = useState('');
  const [note, setNote] = useState('');
  // The day it arrived: today unless the person picks an earlier day.
  const [date, setDate] = useState(today());
  const [busy, setBusy] = useState(false);
  const n = num(qty);
  const ready = n > 0 && !!grn.trim() && !!date;

  async function receive() {
    if (!ready || busy) return;
    setBusy(true);
    // Today is left for the server to stamp with the plant's own calendar date.
    const res = await receivePOLine(code, l.ing, n, { grn, note, date: date === today() ? undefined : date });
    setBusy(false);
    if (!res) return;
    onDone();
    toast(
      res.closed
        ? `${name} received. Nothing more is expected, so ${code} is closed.`
        : res.balance > 0
          ? `${qu(n, unit)} of ${name} received · ${qu(res.balance, unit)} still to come.`
          : `${name} received in full.`,
    );
  }

  return (
    <form
      className="req-form"
      onSubmit={(e) => {
        e.preventDefault();
        void receive();
      }}
    >
      <div className="grid2" style={{ gap: 8 }}>
        <label className="col" style={{ gap: 4 }}>
          <span className="field-label sm">Quantity received now</span>
          <span className="input-shell" style={{ height: 44 }}>
            <input type="number" inputMode="decimal" min={0} step="any" value={qty} onChange={(e) => setQty(e.target.value)} autoFocus aria-label={`${name} quantity received now`} />
            <span className="subtle" style={{ paddingRight: 12, fontSize: 12 }}>
              {unit}
            </span>
          </span>
        </label>
        <GrnField value={grn} onChange={setGrn} label={`${name} GRN number`} />
      </div>
      <div className="grid2" style={{ gap: 8 }}>
        <label className="col" style={{ gap: 4 }}>
          <span className="field-label sm">Date received</span>
          <input className="input" style={{ height: 44 }} type="date" min={placed} max={today()} value={date} onChange={(e) => setDate(e.target.value)} aria-label={`${name} date received`} />
        </label>
        <label className="col" style={{ gap: 4 }}>
          <span className="field-label sm">Note (optional)</span>
          <input className="input" style={{ height: 44 }} placeholder="e.g. 2 bags damaged" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
        </label>
      </div>
      <div className="subtle tnum" style={{ fontSize: 12 }}>
        {!(n > 0) || Math.abs(n - balance) <= 1e-9
          ? `${qu(balance, unit)} still to come. If only part of it arrived, enter that quantity: the rest stays open for the next delivery.`
          : n < balance
            ? `Partial delivery: ${qu(balance - n, unit)} stays in pipeline and can be received later.`
            : `${qu(n - balance, unit)} more than was still to come. All of it goes into in-hand and the item closes.`}
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" className="btn btn-primary" style={{ flex: 1 }} disabled={busy || !ready}>
          {busy ? 'Saving…' : `Receive ${n > 0 ? qu(n, unit) : ''}`}
        </button>
        <button type="button" className="btn btn-outline" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/** The balance isn't coming: close the item with what it has. */
function ForceCloseForm({ code, line: l, name, unit, onDone }: { code: string; line: PoLine; name: string; unit: string; onDone: () => void }) {
  const forceClosePO = useStore((s) => s.forceClosePO);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="req-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        const res = await forceClosePO(code, l.ing, note);
        setBusy(false);
        if (!res) return;
        onDone();
        toast(res.closed ? `${name} force closed. Nothing more is expected, so ${code} is closed.` : `${name} force closed.`);
      }}
    >
      <div className="subtle tnum" style={{ fontSize: 12 }}>
        {qu(lineBalance(l), unit)} hasn&apos;t arrived and comes off pipeline. Nothing more can be received for this item.
      </div>
      <label className="col" style={{ gap: 4 }}>
        <span className="field-label sm">Reason (optional)</span>
        <input className="input" style={{ height: 44 }} placeholder="e.g. supplier out of stock" value={note} maxLength={300} autoFocus onChange={(e) => setNote(e.target.value)} />
      </label>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" className="btn btn-outline danger-btn" style={{ flex: 1 }} disabled={busy}>
          {busy ? 'Saving…' : 'Force close item'}
        </button>
        <button type="button" className="btn btn-outline" disabled={busy} onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}
