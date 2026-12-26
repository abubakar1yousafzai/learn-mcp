// Chart: revenue over time or as a ranking.
//
// - trend: columns, oldest to newest, because the job is change over time.
// - ranking: horizontal bars, largest first, because long names read best on
//   the left.
// One series (revenue), so one colour, and no legend unless some columns are
// estimates: those are outlined with dashes, not filled, and the legend says so.
// Every mark has a hover and keyboard tooltip, and "Table" shows the same
// numbers as a table, so nothing depends on seeing the colour or the shape.

import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatCompactMoney, formatCount, formatMoney } from "../format";
import { Panel, type PanelProps } from "./panel";
import { type Column, TableView } from "./table";

export type ChartPoint = {
  key: string;
  label: string;
  /** Dollars. */
  revenue: number;
  /** Shown in the tooltip and the table; null when the server didn't count them. */
  orders?: number | null;
  units?: number | null;
  /** Worked out, not measured (a forecast). */
  estimate?: boolean;
};

export function Chart({
  kind,
  points,
  groupLabel,
  controls,
  empty,
  aside,
  ...panel
}: PanelProps & {
  kind: "trend" | "ranking";
  points: ChartPoint[];
  /** What each point is, for the table's first heading: Month, Product, City. */
  groupLabel: string;
  /** Buttons in a row above the plot. The Table button joins them, or sits by the title when there are none. */
  controls?: ReactNode;
  empty: string;
}) {
  const [showTable, setShowTable] = useState(false);
  const toggle = points.length > 0 && (
    <button type="button" className="w-button" onClick={() => setShowTable(!showTable)}>
      {showTable ? "Chart" : "Table"}
    </button>
  );
  return (
    <Panel {...panel} aside={controls ? aside : (aside ?? toggle)}>
      {controls && (
        <div className="w-controls">
          {controls}
          {toggle}
        </div>
      )}
      {points.length === 0 ? (
        <p className="w-muted">{empty}</p>
      ) : showTable ? (
        <TableView columns={tableColumns(points, groupLabel)} rows={points} rowKey={(point) => point.key} />
      ) : kind === "trend" ? (
        <Columns points={points} label={panel.title} />
      ) : (
        <Bars points={points} label={panel.title} />
      )}
    </Panel>
  );
}

function tableColumns(points: ChartPoint[], groupLabel: string): Column<ChartPoint>[] {
  const has = (key: "orders" | "units") => points.some((point) => typeof point[key] === "number");
  const number = (key: "orders" | "units", label: string): Column<ChartPoint> => ({
    key,
    label,
    numeric: true,
    value: (point) => point[key] ?? null,
    format: (point) => (typeof point[key] === "number" ? formatCount(point[key]) : "–"),
  });
  return [
    { key: "group", label: groupLabel, wrap: true, value: (point) => point.label, format: (point) => point.label + (point.estimate ? " (estimate)" : "") },
    ...(has("orders") ? [number("orders", "Orders")] : []),
    ...(has("units") ? [number("units", "Units")] : []),
    { key: "revenue", label: "Revenue", numeric: true, value: (point) => point.revenue, format: (point) => formatMoney(point.revenue) },
  ];
}

// "12 orders · 340 units", as far as they are known.
function counts(point: ChartPoint): string {
  return [
    typeof point.orders === "number" ? `${formatCount(point.orders)} orders` : "",
    typeof point.units === "number" ? `${formatCount(point.units)} units` : "",
    point.estimate ? "estimate" : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

const spoken = (point: ChartPoint) => [`${point.label}: ${formatMoney(point.revenue)}`, counts(point)].filter(Boolean).join(", ");

// A round axis maximum and step (1, 2 or 5 times a power of ten), so the
// gridlines land on numbers people read at a glance.
function niceScale(max: number, ticks = 4): { top: number; step: number } {
  if (max <= 0) return { top: 1, step: 1 };
  const rough = max / ticks;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= rough) ?? 10 * power;
  return { top: Math.ceil(max / step) * step, step };
}

// The width the chart has, following the iframe as the host resizes it.
function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(480);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => entry && setWidth(Math.max(240, Math.floor(entry.contentRect.width))));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, width];
}

// A column with a 4px rounded top and a square foot on the baseline.
function columnPath(x: number, y: number, w: number, h: number): string {
  const r = Math.min(4, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function Columns({ points, label }: { points: ChartPoint[]; label: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);

  const height = 220;
  const margin = { top: 12, right: 8, bottom: 28, left: 52 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;
  const { top, step } = niceScale(Math.max(...points.map((point) => point.revenue)));
  const band = plotW / points.length;
  const barW = Math.max(1, Math.min(24, band - 2)); // thin, never filling the slot; at least a 2px gap
  const y = (value: number) => margin.top + plotH - (value / top) * plotH;
  // Label every k-th month, so labels never collide.
  const every = Math.max(1, Math.ceil(points.length / Math.max(1, Math.floor(plotW / 64))));
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const focused = active === null ? undefined : points[active];
  const hasEstimates = points.some((point) => point.estimate);

  return (
    <>
      {hasEstimates && (
        <div className="w-legend w-muted">
          <span>
            <i className="w-swatch" aria-hidden="true" /> Actual
          </span>
          <span>
            <i className="w-swatch is-estimate" aria-hidden="true" /> Estimate
          </span>
        </div>
      )}
      <div className="w-plot" ref={ref}>
        <svg width={width} height={height} role="group" aria-label={`${label}, ${points.length} months`}>
          {ticks.map((tick) => (
            <g key={tick}>
              <line className="w-grid-line" x1={margin.left} x2={width - margin.right} y1={y(tick)} y2={y(tick)} />
              <text className="w-axis" x={margin.left - 6} y={y(tick)} textAnchor="end" dominantBaseline="middle">
                {formatCompactMoney(tick)}
              </text>
            </g>
          ))}
          {points.map((point, i) => {
            const x = margin.left + i * band + (band - barW) / 2;
            const h = Math.max(1, margin.top + plotH - y(point.revenue));
            return (
              <g key={point.key}>
                {/* The hit target is the whole column slot, taller and wider than the bar. */}
                <rect
                  className="w-hit"
                  x={margin.left + i * band}
                  y={margin.top}
                  width={band}
                  height={plotH}
                  tabIndex={0}
                  role="img"
                  aria-label={spoken(point)}
                  onMouseEnter={() => setActive(i)}
                  onMouseLeave={() => setActive(null)}
                  onFocus={() => setActive(i)}
                  onBlur={() => setActive(null)}
                />
                <path
                  className={`w-mark${point.estimate ? " is-estimate" : ""}${active === i ? " is-active" : ""}`}
                  d={columnPath(x, margin.top + plotH - h, barW, h)}
                />
                {i % every === 0 && (
                  <text className="w-axis" x={x + barW / 2} y={height - 8} textAnchor="middle">
                    {point.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
        {focused && active !== null && (
          <Tooltip
            point={focused}
            style={{
              left: Math.min(width - 160, Math.max(0, margin.left + active * band + band / 2 - 80)),
              top: Math.max(0, y(focused.revenue) - 70),
            }}
          />
        )}
      </div>
    </>
  );
}

/** Horizontal bars. `compact` puts the bar under the name, for a narrow space. */
export function Bars({ points, label, compact }: { points: ChartPoint[]; label: string; compact?: boolean }) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(...points.map((point) => point.revenue));
  return (
    <div className={`w-bars${compact ? " is-compact" : ""}`} role="list" aria-label={`${label}, largest first`}>
      {points.map((point, i) => (
        <div
          key={point.key}
          className="w-bar-row"
          role="listitem"
          tabIndex={0}
          aria-label={spoken(point)}
          onMouseEnter={() => setActive(i)}
          onMouseLeave={() => setActive(null)}
          onFocus={() => setActive(i)}
          onBlur={() => setActive(null)}
        >
          <span className="w-bar-label" title={point.label}>
            {point.label}
          </span>
          <span className="w-bar-track">
            <span className={`w-bar w-mark${active === i ? " is-active" : ""}`} style={{ width: `${max > 0 ? (point.revenue / max) * 100 : 0}%` }} />
          </span>
          {/* One number at the bar's end; the rest is in the tooltip and table. */}
          <span className="w-bar-value">{formatMoney(point.revenue)}</span>
          {!compact && active === i && <Tooltip point={point} />}
        </div>
      ))}
    </div>
  );
}

function Tooltip({ point, style }: { point: ChartPoint; style?: { left: number; top: number } }) {
  const more = counts(point);
  return (
    <div className={`w-tooltip${style ? "" : " is-inline"}`} style={style} aria-hidden="true">
      <strong>{point.label}</strong>
      <div>{formatMoney(point.revenue)}</div>
      {more && <div className="w-muted">{more}</div>}
    </div>
  );
}
