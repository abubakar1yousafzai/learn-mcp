// Table: rows the user reads one by one, sortable on the rows already loaded.
// For lists of things (orders, customers, products), not for a trend.
//
// Every cell is text drawn by React, never HTML, so a customer named
// <img onerror=...> shows as those characters.

import { type ReactNode, useMemo, useState } from "react";
import { Panel, type PanelProps } from "./panel";

type Cell = string | number | null;

export type Column<Row> = {
  key: string;
  label: string;
  /** The cell's value: what sorting compares. */
  value: (row: Row) => Cell;
  /** How to show it; without it, the value as it is. */
  format?: (row: Row) => string;
  /** Right-aligned digits. */
  numeric?: boolean;
  /** Long names: wrap instead of widening the table. */
  wrap?: boolean;
};

export type TableData<Row> = {
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string | number;
  /** Click a heading to sort. */
  sortable?: boolean;
  /** A last line with a sum. */
  total?: { label: string; value: string };
};

export function Table<Row>({ empty, footer, columns, rows, rowKey, sortable, total, ...panel }: PanelProps & TableData<Row> & { empty: string; footer?: ReactNode }) {
  return (
    <Panel {...panel}>
      {rows.length === 0 ? (
        <p className="w-muted">{empty}</p>
      ) : (
        <TableView columns={columns} rows={rows} rowKey={rowKey} sortable={sortable} total={total} />
      )}
      {footer}
    </Panel>
  );
}

type Sort = { key: string; direction: "ascending" | "descending" } | null;

function compare(x: Cell, y: Cell): number {
  if (x === null || y === null) return x === y ? 0 : x === null ? -1 : 1;
  return typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
}

/** The table without a card: also a chart's table view. */
export function TableView<Row>({ columns, rows, rowKey, sortable, total }: TableData<Row>) {
  const [sort, setSort] = useState<Sort>(null);

  const sorted = useMemo(() => {
    const column = columns.find((c) => c.key === sort?.key);
    if (!sort || !column) return rows; // as the server sent them
    const copy = [...rows].sort((a, b) => compare(column.value(a), column.value(b)));
    return sort.direction === "ascending" ? copy : copy.reverse();
  }, [columns, rows, sort]);

  const toggleSort = (key: string) =>
    setSort((current) =>
      current?.key !== key
        ? { key, direction: "ascending" }
        : current.direction === "ascending"
          ? { key, direction: "descending" }
          : null, // a third click goes back to the server's order
    );

  const classOf = (column: Column<Row>) => (column.numeric ? "w-num" : column.wrap ? "w-wrap" : undefined);
  return (
    <div className="w-table-scroll">
      <table className="w-table">
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.key}
                scope="col"
                className={classOf(column)}
                {...(sortable && { "aria-sort": sort?.key === column.key ? sort.direction : ("none" as const) })}
              >
                {sortable ? (
                  <button type="button" onClick={() => toggleSort(column.key)}>
                    {column.label}
                    <span aria-hidden="true">{sort?.key === column.key ? (sort.direction === "ascending" ? " ▲" : " ▼") : ""}</span>
                  </button>
                ) : (
                  column.label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((row) => (
            <tr key={rowKey(row)}>
              {columns.map((column) => (
                <td key={column.key} className={classOf(column)}>
                  {column.format ? column.format(row) : String(column.value(row) ?? "–")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
        {total && (
          <tfoot>
            <tr>
              <th scope="row" colSpan={columns.length - 1}>
                {total.label}
              </th>
              <td className="w-num">{total.value}</td>
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}
