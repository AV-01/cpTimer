/**
 * The trainer: F2L, OLL and PLL cases as pictures, coloured by what you know;
 * a "needs work" list built from your solves and drills; and drills that
 * bring weak cases up more often.
 */
import { useMemo, useState, type CSSProperties } from 'react';
import { CASE_SETS, caseWarnings, casesOf, IGNORABLE, rankWeak, type CaseDef, type CaseSet } from '@cube/trainer';
import { Icon } from '../components/Modal.js';
import { ContextMenu, type ContextMenuEntry } from '../components/ContextMenu.js';
import { CaseDiagram } from './CaseDiagram.js';
import { CaseDetail, caseTitle, toggleIgnored } from './CaseDetail.js';
import { DrillPanel, type DrillMode } from './DrillPanel.js';
import { useTrainerData } from './useTrainerData.js';

const s2 = (ms: number) => (ms / 1000).toFixed(2);

/** Keeps "0.19 s" together so a unit never wraps onto its own line. */
const glue = (text: string) => text.replace(/(\d) s\b/g, '$1\u00a0s').replace(/(\d) moves\b/g, '$1\u00a0moves');

export function TrainerView() {
  const { loaded, solveCount, stats, sheet, setEntry, addDrill } = useTrainerData();
  const [set, setSet] = useState<CaseSet>('pll');
  const [open, setOpen] = useState<CaseDef | null>(null);
  const [pool, setPool] = useState<CaseDef[] | null>(null);
  const [mode, setMode] = useState<DrillMode>('virtual');
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuEntry[] } | null>(null);

  const cases = useMemo(() => casesOf(set), [set]);
  const weak = useMemo(() => rankWeak(set, stats, sheet), [set, stats, sheet]);
  const weakById = useMemo(() => new Map(weak.map((w) => [w.caseId, w])), [weak]);
  const slowestRec = useMemo(
    () =>
      cases
        .flatMap((def) => {
          const st = stats.get(def.id);
          return st && Number.isFinite(st.recognitionMs) ? [{ def, st }] : [];
        })
        .sort((a, b) => b.st.recognitionMs - a.st.recognitionMs)
        .slice(0, 5),
    [cases, stats],
  );
  const groups = useMemo(() => {
    const m = new Map<string, CaseDef[]>();
    for (const c of cases) m.set(c.group, [...(m.get(c.group) ?? []), c]);
    return [...m];
  }, [cases]);
  const learned = cases.filter((c) => sheet.get(c.id)?.status === 'learned').length;
  const seen = cases.filter((c) => stats.has(c.id)).length;
  const byId = useMemo(() => new Map(cases.map((c) => [c.id, c])), [cases]);

  const openWarnings = useMemo(
    () => (open ? caseWarnings(open.set, open.id, stats, sheet.get(open.id)) : []),
    [open, stats, sheet],
  );

  const drillWeak = () => {
    const fromWeak = weak.slice(0, 12).map((w) => byId.get(w.caseId)!);
    setPool(fromWeak.length ? fromWeak : cases);
  };

  return (
    <div className="trainer">
      <div className="trainer-head">
        <div className="segmented" role="radiogroup" aria-label="Case set">
          {CASE_SETS.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={set === s.id}
              onClick={() => {
                setSet(s.id);
                setPool(null);
              }}
            >
              {s.name}
            </button>
          ))}
        </div>
        <span className="muted trainer-counts">
          <span>
            {learned}/{cases.length} learned
          </span>
          <span aria-hidden="true"> · </span>
          <span>{seen} seen in your solves and drills</span>
        </span>
        {!pool && (
          <div className="trainer-actions">
            <button type="button" className="primary" onClick={drillWeak}>
              Drill weak cases
            </button>
            <button type="button" onClick={() => setPool(cases)}>
              Drill all {cases.length}
            </button>
          </div>
        )}
      </div>

      {pool ? (
        <DrillPanel
          pool={pool}
          weight={(c) => {
            const st = stats.get(c.id);
            const daysSince = st ? Math.min((Date.now() - st.lastAt) / 86_400_000, 14) : 7;
            const status = sheet.get(c.id)?.status;
            const statusBoost = status === 'learning' ? 4 : status === 'not-learned' ? 2 : 0;
            return 1 + (weakById.get(c.id)?.score ?? 0) + statusBoost + daysSince * 0.25;
          }}
          sheet={sheet}
          mode={mode}
          onMode={setMode}
          onRecord={addDrill}
          onMissed={(c) => setEntry(c.id, { status: 'learning' })}
          onExit={() => setPool(null)}
        />
      ) : (
        <div className="trainer-body">
          <section className="card needs-work" aria-label="Needs work">
            <h3>Needs work</h3>
            {weak.length === 0 ? (
              <div className="muted needs-empty">
                {loaded && solveCount === 0 ? (
                  <>
                    <p>
                      The trainer reads every case from solves that have moves (camera/video reconstructions, virtual cube, or smart cube), and from your drills. Mark cases you have not learned in the grid, or drill a set.
                    </p>
                  </>
                ) : (
                  <p>Nothing stands out in {set.toUpperCase()} yet. Drill a set to measure every case.</p>
                )}
              </div>
            ) : (
              <ul>
                {weak.slice(0, 8).map((w) => {
                  const def = byId.get(w.caseId)!;
                  const top = w.warnings[0]!;
                  const more = w.warnings.length - 1;
                  return (
                    <li key={w.caseId} className="weak-row">
                      <button type="button" className="weak-item" onClick={() => setOpen(def)}>
                        <CaseDiagram def={def} size={48} />
                        <span>
                          <strong>{caseTitle(def)}</strong>
                          <span className="muted">
                            {glue(top.message)
                              .split('; ')
                              .map((part, i) => (
                                <span key={i} className="weak-part">
                                  {part}
                                </span>
                              ))}
                            {more > 0 && <span className="weak-more"> · +{more} more</span>}
                          </span>
                        </span>
                      </button>
                      {IGNORABLE.has(top.kind) && (
                        <button
                          type="button"
                          className="icon-button weak-ignore"
                          aria-label={`Ignore this warning for ${caseTitle(def)}`}
                          title="Ignore this warning for this case"
                          onClick={() => setEntry(def.id, toggleIgnored(sheet.get(def.id), top.kind, true))}
                        >
                          <Icon name="close" size={14} />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {slowestRec.length > 0 && (
              <>
                <h4 style={{ marginTop: 16 }}>Slowest recognition ({set.toUpperCase()})</h4>
                <ul>
                  {slowestRec.map(({ def, st }) => (
                    <li key={`rec-${def.id}`} className="weak-row">
                      <button type="button" className="weak-item" onClick={() => setOpen(def)}>
                        <CaseDiagram def={def} size={42} />
                        <span>
                          <strong>{caseTitle(def)}</strong>
                          <span className="muted">
                            <span className="weak-part"><b>R</b> {s2(st.recognitionMs)}&nbsp;s</span>
                            <span className="weak-part"> · <b>E</b> {s2(st.executionMs)}&nbsp;s</span>
                            <span className="weak-part"> · {st.count}×</span>
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>

          <section className="case-groups" aria-label={`${set.toUpperCase()} cases`}>
            <ul className="case-legend" aria-label="Legend">
              <li>
                <span className="legend-dot status-learned" aria-hidden="true" /> Learned
              </li>
              <li>
                <span className="legend-dot status-learning" aria-hidden="true" /> Learning
              </li>
              <li>
                <span className="legend-dot status-not-learned" aria-hidden="true" /> Not learned
              </li>
              <li>
                <span className="legend-box" aria-hidden="true" /> Needs work
              </li>
              <li className="legend-note">
                <b>R</b> recognition · <b>E</b> execution, in seconds
              </li>
            </ul>
            {groups.map(([group, defs]) => (
              <div key={group} className="case-group">
                <h4>{group}</h4>
                <div
                  className="case-grid"
                  style={
                    {
                      '--m-cols': defs.length % 3 === 0 || defs.length % 2 ? 3 : 2,
                    } as CSSProperties
                  }
                >
                  {defs.map((def) => {
                    const st = stats.get(def.id);
                    const status = sheet.get(def.id)?.status;
                    const isWeak = weakById.has(def.id);
                    return (
                      <button
                        key={def.id}
                        type="button"
                        className={`case-card${status ? ` status-${status}` : ''}${isWeak ? ' weak' : ''}`}
                        onClick={() => setOpen(def)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          const mark = (to: 'learned' | 'learning' | 'not-learned', label: string): ContextMenuEntry => ({
                            label,
                            checked: status === to,
                            onSelect: () => setEntry(def.id, { status: status === to ? undefined : to }),
                          });
                          setMenu({
                            x: e.clientX,
                            y: e.clientY,
                            items: [
                              { kind: 'label', label: def.nickname ?? def.name },
                              { label: 'Drill this case', onSelect: () => setPool([def]) },
                              { label: 'Open…', onSelect: () => setOpen(def) },
                              { kind: 'separator' },
                              mark('learned', 'Learned'),
                              mark('learning', 'Learning'),
                              mark('not-learned', 'Not learned'),
                            ],
                          });
                        }}
                        title={
                          st && Number.isFinite(st.recognitionMs)
                            ? `${def.alg}\nRecognition ${s2(st.recognitionMs)} s · execution ${s2(st.executionMs)} s`
                            : def.alg
                        }
                      >
                        <CaseDiagram def={def} size={set === 'f2l' ? 76 : 70} />
                        <span className="case-name">{def.nickname ?? def.name}</span>
                        <span className="case-stat">
                          {!st ? (
                            ' '
                          ) : Number.isFinite(st.recognitionMs) ? (
                            <>
                              <span className="case-stat-part">
                                <b>R</b> {s2(st.recognitionMs)}
                              </span>
                              <span className="case-stat-part">
                                <b>E</b> {s2(st.executionMs)}
                              </span>
                            </>
                          ) : (
                            `seen ${st.count}×`
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </section>
        </div>
      )}

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      <CaseDetail
        def={open}
        stats={open ? stats.get(open.id) : undefined}
        entry={open ? sheet.get(open.id) : undefined}
        warnings={openWarnings}
        onClose={() => setOpen(null)}
        onEntry={(patch) => open && setEntry(open.id, patch)}
        onDrill={() => {
          if (open) setPool([open]);
          setOpen(null);
        }}
      />
    </div>
  );
}
