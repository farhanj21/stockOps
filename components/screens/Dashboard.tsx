'use client';

import { Icon, type IconName } from '@/components/Icon';
import { LastUpdated } from '@/components/LastUpdated';
import { useGreeting } from '@/components/shell/AppShell';
import { SearchBox, SearchResultsPage } from '@/components/shell/Search';
import { useOpeners } from '@/components/sheets/openers';
import { ALERT_STYLE } from '@/lib/config';
import { fmt, fmtDate, money, num, plural, qu } from '@/lib/format';
import { useCurrentUser, useGo, useShowCost } from '@/lib/hooks';
import { requestStatus } from '@/components/sheets/PoSheet';
import { requestLabel } from '@/lib/requests';
import { useModel } from '@/lib/model';
import { isBuiltInRole, type Perms } from '@/lib/roles';
import type { Role } from '@/lib/types';
import { useUI } from '@/lib/ui';

type ActionKey = 'plan' | 'stock' | 'stockLow' | 'orders' | 'setup' | 'batch';

interface QuickAction {
  title: string;
  sub: string;
  icon: IconName;
  iconStroke?: number;
  to: ActionKey;
}

/** First action in each list is the role's primary job and renders dark. */
const QUICK_ACTIONS: Record<Role, QuickAction[]> = {
  Admin: [
    { title: 'Plan production', sub: 'Forecast batches', icon: 'calendar', to: 'plan' },
    { title: 'Log stock', sub: 'In-hand & pipeline', icon: 'clipboard', to: 'stock' },
    { title: 'Purchase Requests', sub: 'Review & generate', icon: 'receipt', to: 'orders' },
    { title: 'Recipes & par', sub: 'Admin setup', icon: 'sliders', to: 'setup' },
  ],
  Warehouse: [
    { title: 'Log stock count', sub: 'In-hand & pipeline', icon: 'clipboard', to: 'stock' },
    { title: 'Receive delivery', sub: 'Items awaiting delivery', icon: 'truck', to: 'orders' },
    { title: 'Below-par items', sub: 'Filtered stock list', icon: 'alert', to: 'stockLow' },
    { title: 'New request', sub: 'Rounded to packs', icon: 'receipt', to: 'orders' },
  ],
  Production: [
    { title: 'Plan batches', sub: 'Forecast & preview', icon: 'calendar', to: 'plan' },
    { title: 'Log a batch', sub: 'Batch no. · kg · cases', icon: 'check', iconStroke: 2.2, to: 'batch' },
    { title: 'Check stock', sub: 'View only', icon: 'box', to: 'stock' },
    { title: 'Purchase Requests', sub: 'View only', icon: 'receipt', to: 'orders' },
  ],
};

/** What a shortcut needs: nobody is offered a screen they can't open. */
const ACTION_NEEDS: Record<ActionKey, keyof Perms> = { plan: 'viewPlan', batch: 'plan', stock: 'viewStock', stockLow: 'viewStock', orders: 'viewOrders', setup: 'setup' };

/** Built-in roles have a fixed list; custom roles get the same kinds of shortcuts, picked from what the role is allowed to do. */
function quickActionsFor(roleId: string, perms: Perms): QuickAction[] {
  return allQuickActions(roleId, perms)
    .filter((a) => perms[ACTION_NEEDS[a.to]])
    .slice(0, 4);
}

function allQuickActions(roleId: string, perms: Perms): QuickAction[] {
  if (isBuiltInRole(roleId)) return QUICK_ACTIONS[roleId];
  const list: QuickAction[] = [];
  if (perms.plan) list.push({ title: 'Plan batches', sub: 'Forecast & preview', icon: 'calendar', to: 'plan' });
  if (perms.stock) list.push({ title: 'Log stock count', sub: 'In-hand & pipeline', icon: 'clipboard', to: 'stock' });
  if (perms.receive) list.push({ title: 'Receive delivery', sub: 'Items awaiting delivery', icon: 'truck', to: 'orders' });
  if (perms.plan) list.push({ title: 'Log a batch', sub: 'Batch no. · kg · cases', icon: 'check', iconStroke: 2.2, to: 'batch' });
  if (perms.setup) list.push({ title: 'Recipes & par', sub: 'Setup', icon: 'sliders', to: 'setup' });
  if (!perms.stock) list.push({ title: 'Check stock', sub: 'View only', icon: 'box', to: 'stock' });
  list.push({ title: 'Purchase Requests', sub: perms.request ? 'Review & generate' : 'View only', icon: 'receipt', to: 'orders' });
  list.push({ title: 'Below-par items', sub: 'Filtered stock list', icon: 'alert', to: 'stockLow' });
  return list;
}

export function Dashboard() {
  const SHOW_COST = useShowCost();
  const m = useModel();
  const { roleId, perms } = useCurrentUser();
  const go = useGo();
  const { openMat, openProd } = useOpeners();
  const { greeting, dateLabel } = useGreeting();
  const hasQuery = useUI((s) => !!s.query.trim());

  const run = (to: ActionKey) => {
    if (to === 'batch') {
      const ui = useUI.getState();
      ui.set({ runId: null });
      ui.openSheet('batch');
    } else if (to === 'stockLow') go('stock', { stockFilter: 'low' });
    else if (to === 'stock') go('stock', { stockFilter: 'all' });
    else go(to);
  };

  const suggestCost = m.suggestions.reduce((a, x) => a + x.cost, 0);
  const openLines = m.openPOs.reduce((a, p) => a + p.lines.filter((l) => !l.done).length, 0);
  const actions = quickActionsFor(roleId, perms);
  const alertLine = (i: (typeof m.alerts)[number]) =>
    `In-hand ${fmt(num(i.inHand))} + Pipeline ${fmt(num(i.pipeline))} = ${qu(m.total(i), i.unit)} · Par ${qu(num(i.par), i.unit)}`;

  return (
    <div className="col" style={{ gap: 22 }}>
      <div className="col n-only" style={{ gap: 22 }}>
        <div>
          <h1 className="page-title" style={{ margin: 0, fontWeight: 400 }}>
            {greeting}
          </h1>
          <div className="page-sub">{dateLabel}</div>
        </div>
        <SearchBox size="page" />
      </div>

      <LastUpdated />

      {hasQuery && (
        <div className="n-only">
          <SearchResultsPage />
        </div>
      )}

      <div className={`col${hasQuery ? ' w-only' : ''}`} style={{ gap: 24 }}>
        <div className="kpis w-only">
          {perms.viewStock && (
            <button type="button" className="kpi" onClick={() => go('stock', { stockFilter: 'low' })}>
              <span className="kpi-k">Below par</span>
              <span className="kpi-v" style={{ color: 'var(--danger)' }}>
                {m.alerts.length}
              </span>
              <span className="kpi-m">materials under par level</span>
            </button>
          )}
          {perms.viewOrders && (
            <button type="button" className="kpi" onClick={() => go('orders')}>
              <span className="kpi-k">Suggested requests</span>
              <span className="kpi-v" style={{ color: 'var(--warn)' }}>
                {m.suggestions.length}
              </span>
              <span className="kpi-m">{SHOW_COST ? `${money(suggestCost)} est. at pack sizes` : 'items ready to request'}</span>
            </button>
          )}
          {perms.viewOrders && (
            <button type="button" className="kpi" onClick={() => go('orders')}>
              <span className="kpi-k">Open requests</span>
              <span className="kpi-v" style={{ color: 'var(--info)' }}>
                {m.openPOs.length}
              </span>
              <span className="kpi-m">{m.openPOs.length ? `${plural(openLines, 'item')} awaiting delivery` : 'nothing awaiting delivery'}</span>
            </button>
          )}
          {perms.viewPlan && (
            <button type="button" className="kpi dark" onClick={() => go('plan')}>
              <span className="kpi-k">Committed batches</span>
              <span className="kpi-v">{m.committedBatches}</span>
              <span className="kpi-m">
                {plural(m.data.forecasts.length, 'plan')} · {fmt(m.committedCases)} cases
              </span>
            </button>
          )}
        </div>

        <GetStarted />
        <div className="home-grid">
          {perms.viewStock && (
          <section style={{ gridArea: 'alerts' }} className="min0">
            <div className="sec-head">
              <h2 className="eyebrow" style={{ margin: 0 }}>
                Below par
              </h2>
              <span className="sec-meta">{plural(m.alerts.length, 'item')}</span>
            </div>
            {m.alerts.length > 0 && ALERT_STYLE === 'grouped' && (
              <div className="card clip list">
                {m.alerts.map((i) => (
                  <button key={i.id} type="button" className="row" onClick={() => openMat(i.id)}>
                    <span className="alert-ico">
                      <Icon name="alert" size={18} />
                    </span>
                    <span className="row-main">
                      <span className="row-title">{i.name}</span>
                      <span className="row-sub tnum" style={{ lineHeight: 1.45 }}>
                        {alertLine(i)}
                      </span>
                    </span>
                    <span className="pill danger">−{qu(m.shortOf(i), i.unit)}</span>
                  </button>
                ))}
              </div>
            )}
            {m.alerts.length > 0 && ALERT_STYLE === 'tinted' && (
              <div className="col" style={{ gap: 8 }}>
                {m.alerts.map((i) => (
                  <button key={i.id} type="button" className="alert-tinted" onClick={() => openMat(i.id)}>
                    <span className="row-main">
                      <span className="row-title" style={{ color: 'var(--danger)' }}>
                        {i.name}
                      </span>
                      <span className="tnum" style={{ fontSize: 12, lineHeight: 1.45 }}>
                        {alertLine(i)}
                      </span>
                    </span>
                    <span className="serif tnum" style={{ fontSize: 20, color: 'var(--danger)', whiteSpace: 'nowrap' }}>
                      −{qu(m.shortOf(i), i.unit)}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {m.alerts.length === 0 && (
              <div className="ok-banner">
                <Icon name="check" size={14} stroke={2.5} />
                Every material is at or above par.
              </div>
            )}
          </section>
          )}

          {actions.length > 0 && (
          <section style={{ gridArea: 'actions' }} className="min0">
            <div className="sec-head">
              <h2 className="eyebrow" style={{ margin: 0 }}>
                Quick actions
              </h2>
            </div>
            <div className="actions">
              {actions.map((a, ix) => (
                <button key={a.title} type="button" className={`action${ix === 0 ? ' dark' : ''}`} onClick={() => run(a.to)}>
                  <span className="action-ico">
                    <Icon name={a.icon} size={18} stroke={a.iconStroke ?? 2} />
                  </span>
                  <span className="col" style={{ gap: 2 }}>
                    <span className="action-t">{a.title}</span>
                    <span className="action-s">{a.sub}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
          )}

          {(perms.viewStock || perms.viewPlan) && (
          <section style={{ gridArea: 'capacity' }} className="min0">
            <div className="sec-head">
              <h2 className="eyebrow" style={{ margin: 0 }}>
                Can produce now
              </h2>
              <span className="sec-meta">In-hand stock only</span>
            </div>
            <div className="card clip list">
              {!m.data.products.length && <div className="empty-inline">No products yet.</div>}
              {m.data.products.map((p) => {
                const c = m.capacity(p, m.inHand);
                return (
                  <button key={p.id} type="button" className="row" onClick={() => openProd(p.id)}>
                    <span className="row-main">
                      <span className="row-title">{p.name}</span>
                      <span className="row-sub">
                        {plural(c.batches, 'batch', 'batches')} · limited by {c.lim ? c.lim.name : '—'}
                      </span>
                    </span>
                    <span className="col" style={{ alignItems: 'flex-end' }}>
                      <span className="serif tnum" style={{ fontSize: 24, lineHeight: 1.1, color: 'var(--strong)' }}>
                        {fmt(c.cases)}
                      </span>
                      <span className="subtle" style={{ fontSize: 11 }}>
                        cases
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
          )}

          <section style={{ gridArea: 'side', gap: 24 }} className="col min0 w-only">
            {perms.viewPlan && (
            <div>
              <div className="sec-head">
                <h2 className="eyebrow" style={{ margin: 0 }}>
                  Committed plans
                </h2>
                <span className="sec-meta">{plural(m.forecastsSorted.length, 'plan')}</span>
              </div>
              <div className="card flat clip list">
                {m.forecastsSorted.map((f) => {
                  const p = m.prodById[f.productId];
                  return (
                    <div key={f.id} className="row compact">
                      <span className="num-badge">{num(f.batches)}</span>
                      <span className="row-main" style={{ gap: 1 }}>
                        <span className="row-title">{p?.name ?? '—'}</span>
                        <span className="row-sub">
                          {fmt(Math.floor(num(f.batches) * (p ? m.perCase(p) : 0)))} cases · due {fmtDate(f.date)}
                        </span>
                      </span>
                    </div>
                  );
                })}
                {!m.forecastsSorted.length && <div className="empty-inline">No committed plans.</div>}
              </div>
            </div>
            )}
            {perms.viewOrders && (
            <div>
              <div className="sec-head">
                <h2 className="eyebrow" style={{ margin: 0 }}>
                  Open purchase requests
                </h2>
                <button type="button" className="btn-link" style={{ fontSize: 12 }} onClick={() => go('orders')}>
                  View ›
                </button>
              </div>
              <div className="card flat clip list">
                {m.openPOs.map((po) => (
                  <div key={po.id} className="row compact">
                    <span className="row-main" style={{ gap: 1 }}>
                      <span className="row-title">{requestLabel(po)}</span>
                      <span className="row-sub">
                        Requested {fmtDate(po.date)} · {po.by}
                      </span>
                    </span>
                    <span className="pill xs info">
                      {po.pending || po.lines.some((l) => l.received || l.done) ? requestStatus(po).label : plural(po.lines.length, 'item')}
                    </span>
                  </div>
                ))}
                {!m.openPOs.length && <div className="empty-inline">No open purchase requests.</div>}
              </div>
            </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

/** Checklist for a new organization until it has materials, recipes and a team. */
function GetStarted() {
  const m = useModel();
  const { perms } = useCurrentUser();
  const go = useGo();
  const hasRecipe = m.data.products.some((p) => m.recipeOf(p.id).length > 0);
  const steps = [
    { done: m.ings.length > 0, title: 'Add your materials', sub: 'Type them in, or import your stock spreadsheet.', to: () => go('setup', { setupTab: 'materials' }) },
    { done: hasRecipe, title: 'Create products and recipes', sub: 'Batch size, units per case and what goes into each batch.', to: () => go('setup', { setupTab: 'recipes' }) },
    { done: m.data.users.length > 1, title: 'Add your team', sub: 'Accounts for warehouse, production and other admins.', to: () => go('team') },
  ];
  if (steps.every((s) => s.done) || !perms.setup) {
    if (m.ings.length || perms.setup) return null;
    return (
      <div className="empty">
        <div className="empty-t">Nothing set up yet</div>
        <div className="empty-s">Your Admin is still adding materials and recipes. Check back soon.</div>
      </div>
    );
  }
  return (
    <section className="card pad onboarding">
      <div style={{ fontSize: 17, fontWeight: 700, color: 'var(--strong)' }}>Set up your plant</div>
      <div className="muted" style={{ fontSize: 13, marginTop: 2 }}>
        Three steps and StockOps can work out capacity, alerts and orders for you.
      </div>
      <div className="col" style={{ gap: 8, marginTop: 14 }}>
        {steps.map((s, ix) => (
          <button key={s.title} type="button" className="step-row" data-done={s.done} onClick={s.to}>
            <span className="step-num">{s.done ? <Icon name="check" size={14} stroke={3} /> : ix + 1}</span>
            <span className="row-main">
              <span style={{ fontSize: 14, fontWeight: 700 }}>{s.title}</span>
              <span className="row-sub">{s.sub}</span>
            </span>
            {!s.done && <span className="chev">›</span>}
          </button>
        ))}
      </div>
    </section>
  );
}
