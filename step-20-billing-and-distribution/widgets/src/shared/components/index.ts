// The widget library: five blocks, one look, the same props (see panel.tsx).
//
//   Block     Use it for                                   Not for
//   KpiCard   headline numbers and how they moved          a list, or change over many months
//   Chart     a trend over time, or a ranking              reading individual records
//   Table     records the user reads, sorts or looks up    a trend
//   Form      input the user must give before a save       showing data
//   Report    one sales report: its progress, then result  live figures
//
// The model never picks a block by file name: it picks a tool, or a panel
// type of the dashboard (src/schemas/dashboard.ts), whose descriptions say
// the same as this table.

import "./components.css";

export { Chart, type ChartPoint } from "./chart";
export { Field, FieldGroup, Form } from "./form";
export { type Kpi, KpiCard } from "./kpi-card";
export { InlineError, Message, Panel, type PanelProps, Pill } from "./panel";
export { isOpenReport, Report, reportStatus } from "./report";
export { type Column, Table } from "./table";
