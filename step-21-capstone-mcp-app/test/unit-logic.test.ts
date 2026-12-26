import { describe, expect, it } from "vitest";
import { isPlainLine, isPlainText } from "../src/schemas/plain-text";
import { changeFrom, dateRange, formatCount, formatMoney, monthLabel } from "../widgets/src/shared/format";

// Unit tests for the server's pure logic. No database, no network, no
// sign-in: each function is called directly with the exact input that
// matters, so a wrong edge case shows up in milliseconds with its input.
// The integration tests over MCP (test/two-users.test.ts and the rest) prove
// the same code works behind sign-in, validation and row-level security.
// Instruction 4 adds the inventory logic (stock levels, reorder amounts).

describe("plain text", () => {
  it("one plain line refuses line breaks, tabs and invisible characters", () => {
    expect(isPlainLine("Blue cold box, 20 L")).toBe(true);
    for (const bad of ["two\nlines", "tab\there", "zero\u200bwidth", "right\u202eto-left", "nul\u0000"]) {
      expect(isPlainLine(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it("plain text allows line breaks and tabs, but not other control or invisible characters", () => {
    expect(isPlainText("1. Returns within 30 days.\n2.\tKeep the receipt.")).toBe(true);
    for (const bad of ["bell\u0007", "zero\u200bwidth", "right\u202eto-left"]) {
      expect(isPlainText(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("widgets: number formats", () => {
  // The widgets format in the browser's locale; the Workers runtime uses
  // en-US, so these pin the shape (currency sign, two decimals, grouping).
  it("money has a dollar sign and two decimals", () => {
    expect(formatMoney(1234.5)).toBe("$1,234.50");
    expect(formatMoney(0)).toBe("$0.00");
  });

  it("counts are whole numbers with grouping", () => {
    expect(formatCount(1234.6)).toBe("1,235");
    expect(formatCount(7)).toBe("7");
  });

  it("months are named, and anything else comes back as it is", () => {
    expect(monthLabel("2026-03")).toBe("Mar 2026");
    expect(monthLabel("Acme")).toBe("Acme");
  });

  it("an open end of a date range is said in words", () => {
    expect(dateRange(null, null)).toBe("All dates");
    expect(dateRange("2026-07-01", "2026-09-30")).toBe("2026-07-01 to 2026-09-30");
    expect(dateRange(null, "2026-09-30")).toBe("First order to 2026-09-30");
  });

  it("a change is a whole percent, and never a percent of nothing", () => {
    expect(changeFrom(120, 100)).toEqual({ direction: "up", text: "Up 20%" });
    expect(changeFrom(75, 100)).toEqual({ direction: "down", text: "Down 25%" });
    expect(changeFrom(1001, 1000)).toEqual({ direction: "flat", text: "About the same" });
    expect(changeFrom(5, 0)).toEqual({ direction: "up", text: "None the period before" });
    expect(changeFrom(0, 0)).toEqual({ direction: "flat", text: "None in either period" });
  });
});
