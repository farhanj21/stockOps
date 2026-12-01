'use client';

import { useState } from 'react';
import { Icon } from '@/components/Icon';
import { PrNumberField, receivedText, requestStatus } from '@/components/sheets/PoSheet';
import { downloadWorkbook, poSheets } from '@/lib/export';
import { fmt, fmtDate, inputVal, money, num, plural, qu } from '@/lib/format';
import { useCurrentUser, useShowCost } from '@/lib/hooks';
import { useModel } from '@/lib/model';
import { lineReceipts, lineShort, requestLabel } from '@/lib/requests';
import { useStore } from '@/lib/store';
import type { Ingredient, Num, PoLine } from '@/lib/types';
import { toast, useUI, type OrdersTab } from '@/lib/ui';
import { MaterialOrdering } from './MaterialOrdering';
import { RequestSummary } from './RequestSummary';

const ORDER_TABS: [OrdersTab, string][] = [
  ['requests', 'Requests'],
  ['ordering', 'Material ordering'],
  ['summary', 'Summary'],
];

/** Purchase Requests: raise and receive requests, or see them summarised by day, month and year. */
export function Orders() {
  const tab = useUI((s) => s.ordersTab);
  const setUI = useUI((s) => s.set);
  return (
    <div className="col" style={{ gap: 18 }}>
      <div className="n-only">
        <h1 className="page-title" style={{ margin: 0, fontWeight: 400 }}>
          Purchase Requests
        </h1>
        <div className="page-sub">Quantities round up to full supplier packs.</div>
      </div>
      <div className="tabs" role="tablist" aria-label="Purchase request sections">
        {ORDER_TABS.map(([k, label]) => (
          <button
            key={k}
            type="button"
            role="tab"
            id={`tab-${k}`}
            aria-selected={tab === k}
            aria-controls={`panel-${k}`}
            className="tab"
            onClick={() => setUI({ ordersTab: k })}
          >
            {label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === 'summary' ? <RequestSummary /> : tab === 'ordering' ? <MaterialOrdering /> : <Requests />}
      </div>
    </div>
  );
}

function Requests() {
  const SHOW_COST = useShowCost();
  const m = useModel();
  const { perms } = useCurrentUser();
  const [busy, setBusy] = useState<string | null>(null);
  const excluded = useUI((s) => s.poExcluded);
  const packsOverride = useUI((s) => s.poPacks);
  const extra = useUI((s) => s.poExtra);
  const setUI = useUI((s) => s.set);
  const createPO = useStore((s) => s.createPO);
  // People who issue request numbers give this one its number now; null = the next in sequence.
  const [typedNo, setTypedNo] = useState<string | null>(null);
  const prNo = typedNo ?? m.nextPoId;

  // The draft order: every suggestion (tickable) plus anything added by hand, each with an editable pack count.
  const suggestedIds = new Set(m.suggestions.map((x) => x.i.id));
  const draft: DraftLine[] = [
    ...m.suggestions.map((x) => ({
      i: x.i,
      reason: x.forPlan ? ('plan' as const) : ('par' as const),
      deficit: x.deficit,
      packs: packsOverride[x.i.id] ?? x.packs,
      suggestedPacks: x.packs,
      included: !excluded[x.i.id],
    })),
    ...extra
      .filter((id) => m.byId[id] && !suggestedIds.has(id))
      .map((id) => ({ i: m.byId[id], reason: 'manual' as const, deficit: 0, packs: packsOverride[id] ?? 1, suggestedPacks: 0, included: true })),
  ];
  const toOrder = draft.filter((l) => l.included && num(l.packs) >= 1);
  const poCost = toOrder.reduce((a, l) => a + Math.floor(num(l.packs)) * num(l.i.pack) * num(l.i.cost), 0);
  const shown = draft.filter((l) => l.included);
  const removedSuggestions = draft.filter((l) => !l.included);
  const addable = m.ings.filter((i) => i.kind !== 'utility' && !shown.some((l) => l.i.id === i.id));
  const lineName = (l: PoLine) => m.byId[l.ing]?.name ?? l.ing;
  const lineQty = (l: PoLine) => (m.byId[l.ing] ? qu(l.qty, m.byId[l.ing].unit) : fmt(l.qty));
  const lineUnit = (l: PoLine) => m.byId[l.ing]?.unit ?? '';

  const setPacks = (id: string, v: Num) => setUI({ poPacks: { ...packsOverride, [id]: v } });
  const removeExtra = (id: string) => {
    const { [id]: _drop, ...rest } = packsOverride;
    void _drop;
    setUI({ poExtra: extra.filter((x) => x !== id), poPacks: rest });
  };

  /** The server re-reads pack sizes and prices; we only send which materials and how many packs. */
  async function create() {
    if (!toOrder.length || busy) return;
    setBusy('create');
    const po = await createPO(toOrder.map((l) => ({ ingredientId: l.i.id, packs: Math.floor(num(l.packs)) })), perms.issue && typedNo !== null ? typedNo : undefined);
    setBusy(null);
    if (!po) return;
    setUI({ poExcluded: {}, poPacks: {}, poExtra: [] });
    setTypedNo(null);
    toast(po.pending ? `Request sent · ${plural(po.lines, 'item')} added to pipeline. Its number is still to be issued.` : `${po.id} created · ${plural(po.lines, 'item')} added to pipeline.`);
  }

  return (
    <div className="col" style={{ gap: 22 }}>
      <div className="orders-grid">
        <section className="min0">
          <div className="sec-head">
            <h2 className="eyebrow" style={{ margin: 0 }}>
              New Purchase Request
            </h2>
            <span className="sec-meta">{m.suggestions.length ? `${m.suggestions.length} suggested` : 'Nothing suggested'}</span>
          </div>
          {!perms.request ? (
            <div className="empty">
              <div className="empty-t">View only</div>
              <div className="empty-s">An Admin decides who can generate purchase requests here. Ask them if a material is needed.</div>
            </div>
          ) : (
          <div className="col" style={{ gap: 12 }}>
            <div className="card clip">
              <div className="po-intro">
                {m.suggestions.length
                  ? 'Suggested items cover plans and par levels. Change the number of packs, remove what you don\'t need with ×, or add any other material.'
                  : 'Stock covers every plan and par level, so nothing is suggested. You can still request any material below.'}
              </div>
              <div className="list">
                {shown.map((l) => (
                  <PoDraftRow
                    key={l.i.id}
                    line={l}
                    onPacks={(v) => setPacks(l.i.id, v)}
                    onRemove={() => (l.reason === 'manual' ? removeExtra(l.i.id) : setUI({ poExcluded: { ...excluded, [l.i.id]: true } }))}
                  />
                ))}
                {!shown.length && <div className="empty-inline">No materials on this request yet. Add one below.</div>}
              </div>
              {removedSuggestions.length > 0 && (
                <div className="po-removed">
                  <span>
                    {plural(removedSuggestions.length, 'suggestion')} removed: {removedSuggestions.map((l) => l.i.name).join(', ')}
                  </span>
                  <button type="button" className="btn-link" style={{ fontSize: 12 }} onClick={() => setUI({ poExcluded: {} })}>
                    Restore
                  </button>
                </div>
              )}
              {addable.length > 0 && (
                <AddPoLine
                  materials={addable}
                  onAdd={(id) => {
                    // Re-adding a removed suggestion brings it back with its suggested quantity.
                    if (suggestedIds.has(id)) setUI({ poExcluded: { ...excluded, [id]: false } });
                    else setUI({ poExtra: [...extra, id], poPacks: { ...packsOverride, [id]: 1 } });
                  }}
                />
              )}
            </div>
            <div className="commit-summary tnum">
              <span>
                {plural(toOrder.length, 'item')} to request
              </span>
              {SHOW_COST && <span style={{ color: 'var(--strong)' }}>{money(poCost)}</span>}
            </div>
            {perms.issue ? (
              <PrNumberField value={prNo} onChange={setTypedNo} />
            ) : (
              <div className="subtle" style={{ fontSize: 12 }}>
                An Admin, or the person an Admin assigned, issues the request number.
              </div>
            )}
            <button type="button" className="btn btn-primary btn-lg" disabled={!toOrder.length || !!busy || (perms.issue && !prNo.trim())} onClick={create}>
              {busy === 'create' ? 'Creating…' : perms.issue ? `Create ${prNo}` : 'Submit request'}
            </button>
          </div>
          )}
        </section>

        <div className="col min0" style={{ gap: 22 }}>
          <section>
            <div className="sec-head">
              <h2 className="eyebrow" style={{ margin: 0 }}>
                Awaiting delivery
              </h2>
              <span className="sec-meta">
                {plural(m.openPOs.length, 'request')}
                {m.openPOs.some((po) => po.pending) && ` · ${m.openPOs.filter((po) => po.pending).length} without a number`}
              </span>
            </div>
            <div className="col" style={{ gap: 10 }}>
              {m.openPOs.map((po) => {
                const st = requestStatus(po);
                return (
                <div key={po.id} className="card pad">
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
                    <button type="button" className="btn-link serif" style={{ fontSize: 19, color: 'var(--strong)' }} onClick={() => openPo(po.id)} aria-label={`${requestLabel(po)}, view details`}>
                      {requestLabel(po)}
                      <Icon name="chevronRight" size={14} color="var(--subtle)" />
                    </button>
                    <span className={`pill xs ${st.tone}`}>{st.label}</span>
                  </div>
                  <div className="muted" style={{ marginTop: 2, fontSize: 12 }}>
                    Placed {fmtDate(po.date)} · {po.by}
                  </div>
                  <div style={{ marginTop: 10 }}>
                    {po.lines.map((l) => (
                      <div key={l.ing} className="po-line">
                        <span className="min0">
                          {lineName(l)}
                          {receivedText(l, lineUnit(l)) && (
                            <span className={`subtle tnum`} style={{ display: 'block', fontSize: 11 }}>
                              {l.done ? '✓ ' : ''}
                              {receivedText(l, lineUnit(l))}
                              {lineReceipts(l).some((r) => r.grn) && ` · GRN ${[...new Set(lineReceipts(l).map((r) => r.grn).filter(Boolean))].join(', ')}`}
                              {l.received?.date && ` · ${fmtDate(l.received.date)}`}
                              {l.received?.by && ` · ${l.received.by}`}
                            </span>
                          )}
                        </span>
                        <span className="tnum" style={{ fontWeight: 700, color: l.done ? 'var(--subtle)' : undefined }}>
                          {lineQty(l)}
                        </span>
                      </div>
                    ))}
                  </div>
                  <button type="button" className="btn btn-outline" style={{ width: '100%', height: 46, marginTop: 10 }} onClick={() => openPo(po.id)}>
                    {po.pending && perms.issue ? (
                      'Issue number'
                    ) : perms.receive && !po.pending ? (
                      <>
                        <Icon name="check" size={14} stroke={2.5} color="var(--ok)" />
                        {po.lines.some((l) => l.received) ? 'Receive balance' : 'Receive items'}
                      </>
                    ) : (
                      'View request'
                    )}
                  </button>
                </div>
                );
              })}
            </div>
            {!m.openPOs.length && (
              <div className="empty">
                <div className="empty-t">No open requests</div>
                <div className="empty-s">New purchase requests stay here until every item is fully received or force closed.</div>
              </div>
            )}
          </section>

          <ReceivedHistory />
        </div>
      </div>
    </div>
  );
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthName = (ym: string) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const PAGE = 8;

const openPo = (id: string) => useUI.getState().openSheet('po', id);

/** Every closed purchase request, newest first: search by number or material, filter by month, open for detail, export. */
function ReceivedHistory() {
  const m = useModel();
  const [q, setQ] = useState('');
  const [month, setMonth] = useState('');
  const [limit, setLimit] = useState(PAGE);

  const all = m.receivedPOs
    .slice()
    .sort((a, b) => String(b.received ?? b.date).localeCompare(String(a.received ?? a.date)) || b.id.localeCompare(a.id));
  const months = [...new Set(all.map((po) => (po.received ?? po.date).slice(0, 7)))];
  const needle = q.trim().toLowerCase();
  const rows = all.filter(
    (po) =>
      (!month || (po.received ?? po.date).startsWith(month)) &&
      (!needle || po.id.toLowerCase().includes(needle) || po.lines.some((l) => m.byId[l.ing]?.name.toLowerCase().includes(needle) || lineReceipts(l).some((r) => r.grn.toLowerCase().includes(needle)))),
  );
  const shownRows = rows.slice(0, limit);

  const exportRows = () => {
    const label = month ? `closed-requests-${month}` : 'closed-requests';
    downloadWorkbook(label, poSheets(m, rows)).catch(() => toast("Couldn't build the export."));
  };

  return (
    <section>
      <div className="sec-head">
        <h2 className="eyebrow" style={{ margin: 0 }}>
          Closed
        </h2>
        {all.length > 0 && (
          <button type="button" className="btn-link" style={{ fontSize: 13 }} onClick={exportRows}>
            <Icon name="download" size={14} />
            Export
          </button>
        )}
      </div>
      {all.length > 3 && (
        <div className="report-bar" style={{ marginBottom: 10 }}>
          <input
            className="input"
            type="search"
            placeholder="Request no., GRN # or material"
            aria-label="Search closed requests"
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setLimit(PAGE);
            }}
          />
          <select
            className="input"
            aria-label="Month closed"
            value={month}
            onChange={(e) => {
              setMonth(e.target.value);
              setLimit(PAGE);
            }}
          >
            <option value="">All months</option>
            {months.map((x) => (
              <option key={x} value={x}>
                {monthName(x)}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className="card flat clip list">
        {shownRows.map((po) => (
          <button key={po.id} type="button" className="row compact" onClick={() => openPo(po.id)} aria-label={`${po.id}, view details`}>
            <span className="row-main">
              <span className="row-title">{po.id}</span>
              <span className="row-sub">
                {plural(po.lines.length, 'item')} · closed {fmtDate(po.received)}
                {po.receivedBy ? ` by ${po.receivedBy}` : ''}
                {(() => {
                  const short = po.lines.filter(lineShort).length;
                  return short ? ` · ${short} short` : '';
                })()}
              </span>
            </span>
            <span className={`pill xs ${requestStatus(po).tone}`}>{requestStatus(po).label}</span>
            <Icon name="chevronRight" size={14} color="var(--subtle)" />
          </button>
        ))}
        {!all.length && <div className="empty-inline">No closed requests yet.</div>}
        {all.length > 0 && !rows.length && <div className="empty-inline">No closed requests match.</div>}
      </div>
      {rows.length > shownRows.length && (
        <button type="button" className="btn btn-outline" style={{ width: '100%', marginTop: 10 }} onClick={() => setLimit((n) => n + PAGE * 3)}>
          Show more · {rows.length - shownRows.length} older
        </button>
      )}
    </section>
  );
}

interface DraftLine {
  i: Ingredient;
  reason: 'plan' | 'par' | 'manual';
  deficit: number;
  packs: Num;
  suggestedPacks: number;
  included: boolean;
}

const REASON: Record<DraftLine['reason'], [string, string]> = {
  plan: ['Short for plans', 'warn'],
  par: ['Below par', 'danger'],
  manual: ['Added by you', 'info'],
};

/** One line of the draft order: tick, pack count (− n +), and what that comes to. */
function PoDraftRow({ line, onPacks, onRemove }: { line: DraftLine; onPacks: (v: Num) => void; onRemove: () => void }) {
  const SHOW_COST = useShowCost();
  const { i } = line;
  const packs = Math.max(0, Math.floor(num(line.packs)));
  const qty = packs * num(i.pack);
  const [label, tone] = REASON[line.reason];
  const changed = line.reason !== 'manual' && line.packs !== '' && packs !== line.suggestedPacks;

  return (
    <div className="po-row">
      {/* Name, reason and shortfall on one line; they wrap under the name only when space runs out. */}
      <div className="po-row-main min0" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 8px' }}>
        <span style={{ fontSize: 14, fontWeight: 700 }}>{i.name}</span>
        <span className={`pill sm ${tone}`} style={{ fontWeight: 600 }}>
          {label}
        </span>
        {line.deficit > 0 && (
          <span className="subtle tnum" style={{ fontSize: 11 }}>
            Short {qu(line.deficit, i.unit)}
            {changed && ` · suggested ${line.suggestedPacks}`}
          </span>
        )}
      </div>
      <div className="po-row-qty">
        <div className="po-stepper" aria-label={`${i.name} packs`}>
          <button type="button" aria-label={`One ${i.packName} fewer`} disabled={packs <= 1} onClick={() => onPacks(Math.max(1, packs - 1))}>
            <Icon name="minus" size={14} stroke={2.4} />
          </button>
          <input
            type="number"
            inputMode="numeric"
            min={1}
            placeholder="0"
            value={line.packs}
            onChange={(e) => onPacks(inputVal(e.target.value, true))}
            aria-label={`Number of ${i.packName}s of ${i.name}`}
          />
          <button type="button" aria-label={`One ${i.packName} more`} onClick={() => onPacks(packs + 1)}>
            <Icon name="plus" size={14} stroke={2.4} />
          </button>
        </div>
        <div className="po-row-total tnum">
          <span className="subtle">
            × {qu(num(i.pack), i.unit)} {i.packName}
          </span>
          <strong>{qu(qty, i.unit)}</strong>
          {SHOW_COST && <span className="muted">{money(qty * num(i.cost))}</span>}
        </div>
      </div>
      <button type="button" className="row-remove po-remove" aria-label={`Remove ${i.name} from the request`} onClick={onRemove}>
        <Icon name="x" size={15} stroke={2.2} />
      </button>
    </div>
  );
}

function AddPoLine({ materials, onAdd }: { materials: Ingredient[]; onAdd: (id: string) => void }) {
  const [id, setId] = useState('');
  return (
    <form
      className="po-add"
      onSubmit={(e) => {
        e.preventDefault();
        if (!id) return;
        onAdd(id);
        setId('');
      }}
    >
      <select className="input h44" value={id} onChange={(e) => setId(e.target.value)} aria-label="Material to add to the order">
        <option value="">Add another material…</option>
        {materials.map((i) => (
          <option key={i.id} value={i.id}>
            {i.name}
          </option>
        ))}
      </select>
      <button type="submit" className="btn btn-outline" disabled={!id}>
        <Icon name="plus" size={14} stroke={2.4} />
        Add
      </button>
    </form>
  );
}
