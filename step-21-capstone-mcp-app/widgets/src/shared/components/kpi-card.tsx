// KpiCard: a few headline numbers, each with an optional change from an
// earlier period. For "how did we do?", where one number is the answer.

import type { Change } from "../format";
import { Panel, type PanelProps } from "./panel";

export type Kpi = {
  label: string;
  value: string;
  /** How it moved, already in words: "Up 12%". Say in the subtitle what it is compared with. */
  change?: Change;
};

export function KpiCard({ items, ...panel }: PanelProps & { items: Kpi[] }) {
  return (
    <Panel {...panel}>
      <KpiTiles items={items} />
    </Panel>
  );
}

const ARROW = { up: "▲", down: "▼", flat: "■" } as const;

/** The tiles without a card, for a block that shows them beside other things. */
export function KpiTiles({ items }: { items: Kpi[] }) {
  return (
    <dl className="w-kpis">
      {items.map((item) => (
        <div className="w-kpi" key={item.label}>
          <dt className="w-kpi-label">{item.label}</dt>
          <dd className="w-kpi-value">{item.value}</dd>
          {item.change && (
            <dd className={`w-kpi-change is-${item.change.direction}`}>
              {/* The arrow repeats what the text says, so neither it nor the colour is needed to read it. */}
              <span aria-hidden="true">{ARROW[item.change.direction]} </span>
              {item.change.text}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}
