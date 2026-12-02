'use client';

import { useState } from 'react';
import { Icon } from '@/components/Icon';
import { downloadWorkbook } from '@/lib/export';
import { fmt, inputVal, money, num, plural, qu, round } from '@/lib/format';
import { useCurrentUser, useGo, useHouses, useShowCost } from '@/lib/hooks';
import { packTxt, useModel } from '@/lib/model';
import { projectionLines } from '@/lib/projection';
import { PrNumberField } from '@/components/sheets/PoSheet';
import { requestLabel } from '@/lib/requests';
import { useStore } from '@/lib/store';
import { confirmDialog, toast, useUI } from '@/lib/ui';

/**
 * Raw material ordering for the production house being worked in: enter how many kg of each recipe
 * has to be produced, see the total requirement per material, and raise one purchase request for
 * what is left after in-hand stock, open purchase requests and pipeline stock.
 */
export function MaterialOrdering() {
  const SHOW_COST = useShowCost();
  const m = useModel();
  const go = useGo();
  const { perms } = useCurrentUser();
  const house = useHouses().current;
  const setProjection = useStore((s) => s.setProjection);
  const clearProjection = useStore((s) => s.clearProjection);
  const settle = useStore((s) => s.settle);
  const createPO = useStore((s) => s.createPO);
  const openSheet = useUI((s) => s.openSheet);
  const [busy, setBusy] = useState(false);
  const canGenerate = perms.request;
  // People who issue request numbers give this one its number now; null = the next in sequence.
  const [typedNo, setTypedNo] = useState<string | null>(null);
  const prNo = typedNo ?? m.nextPoId;

  const products = m.data.products;
  const lines = projectionLines(m.data);
  const toRequest = lines.filter((l) => l.packs > 0);
  const totalKg = products.reduce((a, p) => a + num(p.projKg), 0);
  const cost = toRequest.reduce((a, l) => a + l.cost, 0);
  const projected = products.filter((p) => num(p.projKg) > 0);

  async function generate() {
    if (busy || !toRequest.length) return;
    setBusy(true);
    // Kg typed a moment ago is saved first, and the request is worked out from what was saved.
    await settle();
    const final = projectionLines(useStore.getState().data).filter((l) => l.packs > 0);
    const po = final.length ? await createPO(final.map((l) => ({ ingredientId: l.i.id, packs: l.packs })), perms.issue && typedNo !== null ? typedNo : undefined) : null;
    setBusy(false);
    if (!po) return;
    setTypedNo(null);
    toast(po.pending ? `Request sent · ${plural(po.lines, 'item')} for the projection. Its number is still to be issued.` : `${po.id} created · ${plural(po.lines, 'item')} for the projection.`, { label: 'View', fn: () => openSheet('po', po.id) });
  }

  async function clear() {
    const ok = await confirmDialog({
      title: 'Clear the projection?',
      body: 'Every recipe goes back to 0 kg. Purchase requests already raised are not changed.',
      confirmLabel: 'Clear projection',
    });
    if (ok && (await clearProjection())) toast('Projection cleared.');
  }

  const exportIt = () => {
    downloadWorkbook('material-ordering', [
      { name: 'Projection', rows: products.map((p) => ({ Recipe: p.name, 'Batch size (kg)': num(p.batchKg), 'Projection (kg)': num(p.projKg), Batches: num(p.batchKg) > 0 ? round(num(p.projKg) / num(p.batchKg)) : 0 })) },
      {
        name: 'Requirement',
        rows: lines.map((l) => ({
          Material: l.i.name,
          Unit: l.i.unit,
          'Total requirement': l.need,
          'In-hand': round(l.inHand),
          'Purchase request': round(l.onRequest),
          'PR no.': (l.i.requests ?? []).map(requestLabel).join(', '),
          'Pipeline stock': l.pipeline,
          'Net to request': l.net,
          'Pack size': num(l.i.pack),
          Packs: l.packs,
          'Final purchase request': l.qty,
          'Value (Rs)': Math.round(l.cost * 100) / 100,
        })),
      },
    ]).catch(() => toast("Couldn't build the export."));
  };

  if (!products.length) {
    return (
      <div className="empty" style={{ padding: '28px 20px' }}>
        <div className="empty-t">No recipes yet</div>
        <div className="empty-s">The projection is entered per recipe. {perms.setup ? 'Add your products and their recipes first.' : 'Ask an Admin to add products and recipes.'}</div>
        {perms.setup && (
          <button type="button" className="btn btn-primary" style={{ marginTop: 14 }} onClick={() => go('setup', { setupTab: 'recipes' })}>
            Set up products
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="col" style={{ gap: 22 }}>
      {!canGenerate && (
        <div className="readonly-note">
          <Icon name="lock" size={14} />
          View only — an Admin decides who can enter the projection and generate purchase requests{house ? ` in ${house.name}` : ''}.
        </div>
      )}

      <section>
        <div className="sec-head">
          <h2 className="eyebrow" style={{ margin: 0 }}>
            1 · Projection{house ? ` · ${house.name}` : ''}
          </h2>
          {canGenerate && totalKg > 0 ? (
            <button type="button" className="btn-link" style={{ fontSize: 13 }} onClick={() => void clear()}>
              Clear
            </button>
          ) : (
            <span className="sec-meta">{qu(totalKg, 'kg')} in total</span>
          )}
        </div>
        <div className="card clip">
          <div className="po-intro">How many kg of each recipe has to be produced? The requirement of every ingredient is worked out from the recipe.</div>
          <div className="list">
            {products.map((p) => {
              const kg = num(p.projKg);
              const batchKg = num(p.batchKg);
              return (
                <div key={p.id} className="proj-row">
                  <span className="row-main min0">
                    <span className="row-title">{p.name}</span>
                    <span className="row-sub tnum">
                      {batchKg > 0 ? `Recipe batch ${qu(batchKg, 'kg')}${kg > 0 ? ` · ${fmt(round(kg / batchKg))} × the recipe` : ''}` : 'Set the batch size in Setup first'}
                    </span>
                  </span>
                  {canGenerate ? (
                    <span className="input-shell proj-input">
                      <input
                        type="number"
                        inputMode="decimal"
                        min={0}
                        placeholder="0"
                        disabled={!(batchKg > 0)}
                        value={p.projKg ?? ''}
                        onChange={(e) => setProjection(p.id, inputVal(e.target.value))}
                        aria-label={`Kg of ${p.name} to produce`}
                      />
                      <span className="subtle" style={{ paddingRight: 12, fontSize: 12 }}>
                        kg
                      </span>
                    </span>
                  ) : (
                    <span className="tnum" style={{ fontSize: 14, fontWeight: 700, color: kg > 0 ? 'var(--strong)' : 'var(--subtle)' }}>
                      {kg > 0 ? qu(kg, 'kg') : '—'}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section>
        <div className="sec-head">
          <h2 className="eyebrow" style={{ margin: 0 }}>
            2 · Requirement and final purchase request
          </h2>
          {lines.length > 0 && (
            <button type="button" className="btn-link" style={{ fontSize: 13 }} onClick={exportIt}>
              <Icon name="download" size={14} />
              Export
            </button>
          )}
        </div>
        {lines.length ? (
          <>
            <div className="card clip report-wrap">
              <table className="report-table">
                <thead>
                  <tr>
                    <th>Material</th>
                    <th className="num">Requirement</th>
                    <th className="num">− In-hand</th>
                    <th className="num">− Purchase request</th>
                    <th className="num">− Pipeline</th>
                    <th className="num">= To request</th>
                    <th className="num">Final purchase request</th>
                    {SHOW_COST && <th className="num">Value</th>}
                  </tr>
                </thead>
                <tbody className="tnum">
                  {lines.map((l) => (
                    <tr key={l.i.id} className={l.packs ? undefined : 'quiet'}>
                      <th scope="row">{l.i.name}</th>
                      <td className="num strong">{qu(l.need, l.i.unit)}</td>
                      <td className="num">{qu(l.inHand, l.i.unit)}</td>
                      <td className="num">
                        {l.onRequest > 0 ? (
                          <>
                            {qu(l.onRequest, l.i.unit)}
                            <span className="subtle" style={{ display: 'block', fontSize: 11 }}>
                              {(l.i.requests ?? []).map(requestLabel).join(', ')}
                            </span>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="num">{l.pipeline > 0 ? qu(l.pipeline, l.i.unit) : '—'}</td>
                      <td className={`num${l.net > 0 ? ' warn-text' : ''}`}>{l.net > 0 ? qu(l.net, l.i.unit) : 'Covered'}</td>
                      <td className="num strong">
                        {l.packs > 0 ? (
                          <>
                            {qu(l.qty, l.i.unit)}
                            <span className="subtle" style={{ display: 'block', fontSize: 11, fontWeight: 400 }}>
                              {packTxt(l.i, l.packs)}
                            </span>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      {SHOW_COST && <td className="num">{l.packs > 0 ? money(l.cost) : '—'}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="subtle" style={{ fontSize: 12, marginTop: 8 }}>
              To request = requirement − in-hand stock − open purchase requests − other pipeline stock, rounded up to full supplier packs. Once a request is raised it counts under Purchase
              request, so nothing is requested twice.
            </div>
            <div className="col" style={{ gap: 12, marginTop: 14, maxWidth: 440 }}>
              <div className="commit-summary tnum">
                <span>{toRequest.length ? `${plural(toRequest.length, 'item')} to request` : 'Everything is covered — nothing to request'}</span>
                {SHOW_COST && toRequest.length > 0 && <span style={{ color: 'var(--strong)' }}>{money(cost)}</span>}
              </div>
              {canGenerate && perms.issue && <PrNumberField value={prNo} onChange={setTypedNo} />}
              {canGenerate && (
                <button type="button" className="btn btn-primary btn-lg" disabled={!toRequest.length || busy || (perms.issue && !prNo.trim())} onClick={() => void generate()}>
                  {busy ? 'Creating…' : perms.issue ? `Generate ${prNo}` : 'Generate request'}
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="empty">
            <div className="empty-t">{projected.length ? 'These recipes have no materials yet' : 'No projection yet'}</div>
            <div className="empty-s">
              {projected.length
                ? 'Add ingredients to the recipes in Setup to see what they need.'
                : canGenerate
                  ? 'Enter the kg to produce for at least one recipe above.'
                  : 'The requirement shows here once someone enters the projection.'}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
