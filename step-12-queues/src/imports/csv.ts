import { IMPORT_COLUMNS, IMPORT_LIMITS, type ImportRow } from "../schemas/imports";

// Reads the CSV text bulk_import_orders is given. It checks only what has to
// be right before anything is queued: the size, the header and the number of
// rows. Each row's values are checked later, by the queue consumer, so one
// bad row fails on its own with a reason instead of refusing the whole file.
//
// A small parser of our own (no dependency): values separated by commas,
// rows by line breaks (\n or \r\n), and a value may be in double quotes, with
// "" for a quote inside it (RFC 4180), as spreadsheets save it.

export type ParsedCsv = { ok: true; rows: ImportRow[] } | { ok: false; error: string };

const expectedHeader = IMPORT_COLUMNS.join(",");

export function parseImportCsv(text: string): ParsedCsv {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > IMPORT_LIMITS.maxBytes) {
    return {
      ok: false,
      error:
        `The CSV is ${bytes.toLocaleString("en-US")} bytes; the limit is ${IMPORT_LIMITS.maxBytes.toLocaleString("en-US")}. ` +
        "Split it into smaller files and import each one.",
    };
  }

  const lines = splitRows(text.replace(/^﻿/, "")); // a spreadsheet's byte-order mark is not part of the header
  if (lines === undefined) {
    return { ok: false, error: "The CSV has a quoted value that is never closed. Check the quotes, then try again." };
  }
  // Blank lines (a trailing newline, a gap) are not rows.
  const nonBlank = lines.filter((fields) => !(fields.length === 1 && fields[0]!.trim() === ""));
  const [header, ...data] = nonBlank;

  const got = (header ?? []).map((name) => name.trim().toLowerCase()).join(",");
  if (got !== expectedHeader) {
    return {
      ok: false,
      error:
        `The first line must be the header ${expectedHeader} (got ${JSON.stringify(got.slice(0, 80))}). ` +
        "One order of one product per row; order_date may be empty for today.",
    };
  }
  if (data.length === 0) {
    return { ok: false, error: "The CSV has a header but no rows to import." };
  }
  if (data.length > IMPORT_LIMITS.maxRows) {
    return {
      ok: false,
      error: `The CSV has ${data.length} rows; the limit is ${IMPORT_LIMITS.maxRows} per import. Split it and import each part.`,
    };
  }

  return {
    ok: true,
    rows: data.map((fields, index) => ({
      rowNo: index + 1,
      // At most one value more than the columns, each cut to a short length:
      // enough for the consumer to say what is wrong, never a big message.
      fields: fields
        .slice(0, IMPORT_LIMITS.fieldsPerRow)
        .map((value) => value.trim().slice(0, IMPORT_LIMITS.fieldChars)),
    })),
  };
}

// Splits CSV text into rows of values. Undefined if a quote is never closed.
function splitRows(text: string): string[][] | undefined {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        value += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        value += char;
      }
    } else if (char === '"' && value === "") {
      quoted = true;
    } else if (char === ",") {
      row.push(value);
      value = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      row.push(value);
      rows.push(row);
      row = [];
      value = "";
    } else {
      value += char;
    }
  }
  if (quoted) return undefined;
  row.push(value);
  rows.push(row);
  return rows;
}
