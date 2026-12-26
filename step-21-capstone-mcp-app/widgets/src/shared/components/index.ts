// The widget library: four blocks, one look, the same props (see panel.tsx).
//
//   Block     Use it for                                   Not for
//   KpiCard   headline numbers and how they moved          a list, or change over many months
//   Chart     a trend over time, or a ranking              reading individual records
//   Table     records the user reads, sorts or looks up    a trend
//   Form      input the user must give before a save       showing data
//
// The model never picks a block by file name: it picks a tool, whose
// description says the same as this table. Stockroom Inventory's widgets
// (stock table, reorder form, purchase-order card, KPI dashboard) are built
// from these blocks in instruction 5.

import "./components.css";

export { Chart, type ChartPoint } from "./chart";
export { Field, FieldGroup, Form } from "./form";
export { type Kpi, KpiCard } from "./kpi-card";
export { InlineError, Message, Panel, type PanelProps, Pill } from "./panel";
export { type Column, Table } from "./table";
