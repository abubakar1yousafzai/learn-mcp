// The two sample companies' data, for `npm run db:seed` and for the tests.
// Plain data and no imports, so Node (the seed script) and the Workers
// runtime (the tests) read the same rows.
//
//   company-a  Harbor Café Supply: packaging, cups and cold-chain supplies
//              for cafés and food delivery
//   company-b  Northgate Facilities: cleaning and safety supplies for
//              building maintenance crews
//
// Their names, SKUs and rules differ on purpose, so a test that finds one of
// B's SKUs or rules in A's answer has found a leak. Money is in cents of the
// company's currency.

export const SAMPLE_SETS = ["company-a", "company-b"] as const;
export type SampleSet = (typeof SAMPLE_SETS)[number];
export const isSampleSet = (value: string): value is SampleSet => (SAMPLE_SETS as readonly string[]).includes(value);

export type SampleSupplier = { key: string; name: string; contact_email: string; lead_time_days: number | null; note: string | null };

export type SampleProduct = {
  sku: string;
  name: string;
  description: string;
  unit: string;
  unit_cost_cents: number;
  reorder_point: number;
  reorder_quantity: number;
  supplier: string; // a SampleSupplier key
  opening_stock: number;
};

// Orders in each status a client sees on day one. days_ago and due_in_days
// are counted from the day the seed runs, so "late" stays late.
export type SampleOrder = {
  status: "submitted" | "approved" | "received";
  supplier: string;
  lines: { sku: string; quantity: number }[];
  days_ago: number;
  due_in_days: number; // negative: the expected date has passed
  note: string | null;
};

export type SampleCompany = {
  name: string;
  suppliers: SampleSupplier[];
  products: SampleProduct[];
  orders: SampleOrder[];
  rules: { document_id: string; text: string };
};

export const SAMPLE_DATA: Record<SampleSet, SampleCompany> = {
  "company-a": {
    name: "Harbor Café Supply",
    suppliers: [
      { key: "bluewave", name: "Bluewave Packaging", contact_email: "orders@bluewave.example", lead_time_days: 5, note: "Delivers Tuesdays and Fridays." },
      { key: "coldchain", name: "ColdChain Goods", contact_email: "sales@coldchain.example", lead_time_days: 10, note: null },
      { key: "harborpaper", name: "Harbor Paper Co", contact_email: "hello@harborpaper.example", lead_time_days: null, note: null },
    ],
    products: [
      { sku: "CUP-12", name: "12oz paper coffee cup", description: "Double-wall paper cup for hot drinks and takeaway coffee.", unit: "box", unit_cost_cents: 4200, reorder_point: 10, reorder_quantity: 20, supplier: "bluewave", opening_stock: 25 },
      { sku: "LID-12", name: "12oz cup lid", description: "Sip lid that fits the 12oz paper coffee cup.", unit: "box", unit_cost_cents: 1800, reorder_point: 10, reorder_quantity: 20, supplier: "bluewave", opening_stock: 8 },
      { sku: "NAP-01", name: "Paper napkins", description: "White paper napkins for takeaway meals.", unit: "pack", unit_cost_cents: 650, reorder_point: 20, reorder_quantity: 40, supplier: "harborpaper", opening_stock: 40 },
      { sku: "BOX-M", name: "Medium shipping carton", description: "Corrugated cardboard box for packing and shipping parcels.", unit: "each", unit_cost_cents: 120, reorder_point: 50, reorder_quantity: 200, supplier: "bluewave", opening_stock: 30 },
      { sku: "TAPE-48", name: "48mm packing tape", description: "Clear tape roll, 48mm by 50m, for sealing cartons.", unit: "roll", unit_cost_cents: 210, reorder_point: 24, reorder_quantity: 48, supplier: "bluewave", opening_stock: 60 },
      { sku: "ICE-PK", name: "Reusable ice pack", description: "Gel pack that keeps chilled and frozen food cold in transit.", unit: "each", unit_cost_cents: 95, reorder_point: 40, reorder_quantity: 100, supplier: "coldchain", opening_stock: 12 },
      { sku: "BAG-INS", name: "Insulated delivery bag", description: "Thermal bag that keeps meals hot or cold during delivery.", unit: "each", unit_cost_cents: 1450, reorder_point: 5, reorder_quantity: 10, supplier: "coldchain", opening_stock: 9 },
      { sku: "GLV-N100", name: "Nitrile gloves, box of 100", description: "Food-safe disposable gloves to protect hands while preparing food.", unit: "box", unit_cost_cents: 890, reorder_point: 15, reorder_quantity: 30, supplier: "harborpaper", opening_stock: 30 },
    ],
    orders: [
      { status: "received", supplier: "bluewave", lines: [{ sku: "CUP-12", quantity: 20 }, { sku: "TAPE-48", quantity: 48 }], days_ago: 20, due_in_days: -15, note: null },
      { status: "approved", supplier: "coldchain", lines: [{ sku: "ICE-PK", quantity: 100 }], days_ago: 14, due_in_days: -4, note: "Ask for the summer price." },
      { status: "submitted", supplier: "bluewave", lines: [{ sku: "LID-12", quantity: 20 }, { sku: "BOX-M", quantity: 200 }], days_ago: 1, due_in_days: 4, note: null },
    ],
    rules: {
      document_id: "returns",
      text: [
        "# Customer returns",
        "Owner: Harbor Café Supply stockroom",
        "",
        "1. Customers may return unopened items within 30 days of delivery for a full refund.",
        "2. Opened packaging can't be returned unless the item is faulty.",
        "3. Damaged or crushed cartons must be reported with a photo within 48 hours of delivery.",
        "4. If we sent the wrong item, we collect it and send the right one at no charge.",
        "5. Chilled and frozen goods can't be returned once they have left the cold chain,",
        "   because we can't check the temperature they were kept at.",
        "",
      ].join("\n"),
    },
  },
  "company-b": {
    name: "Northgate Facilities",
    suppliers: [
      { key: "safework", name: "SafeWork PPE", contact_email: "trade@safework.example", lead_time_days: 7, note: null },
      { key: "brightclean", name: "BrightClean Supply", contact_email: "orders@brightclean.example", lead_time_days: 3, note: "Minimum order 12 units." },
    ],
    products: [
      { sku: "MOP-MF", name: "Microfibre mop head", description: "Washable mop head for cleaning wet spills on hard floors.", unit: "each", unit_cost_cents: 650, reorder_point: 10, reorder_quantity: 24, supplier: "brightclean", opening_stock: 14 },
      { sku: "DIS-5L", name: "Disinfectant, 5 litre", description: "Concentrated cleaner to disinfect and scrub surfaces.", unit: "bottle", unit_cost_cents: 1900, reorder_point: 6, reorder_quantity: 12, supplier: "brightclean", opening_stock: 4 },
      { sku: "VEST-HV", name: "High-visibility vest", description: "Reflective safety vest so crews stay visible outdoors.", unit: "each", unit_cost_cents: 550, reorder_point: 20, reorder_quantity: 40, supplier: "safework", opening_stock: 35 },
      { sku: "HLM-01", name: "Safety helmet", description: "Hard hat to protect the head on site.", unit: "each", unit_cost_cents: 1700, reorder_point: 5, reorder_quantity: 10, supplier: "safework", opening_stock: 3 },
      { sku: "TRCH-LED", name: "LED torch", description: "Rechargeable flashlight for dark plant rooms.", unit: "each", unit_cost_cents: 1250, reorder_point: 4, reorder_quantity: 8, supplier: "safework", opening_stock: 10 },
      { sku: "PONCHO", name: "Rain poncho", description: "Waterproof poncho for outdoor work in wet weather.", unit: "each", unit_cost_cents: 400, reorder_point: 15, reorder_quantity: 30, supplier: "safework", opening_stock: 22 },
      { sku: "GLV-LTX", name: "Latex gloves, box of 100", description: "Disposable gloves to protect hands while cleaning.", unit: "box", unit_cost_cents: 760, reorder_point: 10, reorder_quantity: 20, supplier: "brightclean", opening_stock: 18 },
    ],
    orders: [
      { status: "received", supplier: "safework", lines: [{ sku: "VEST-HV", quantity: 40 }], days_ago: 30, due_in_days: -23, note: null },
      { status: "submitted", supplier: "brightclean", lines: [{ sku: "DIS-5L", quantity: 12 }], days_ago: 0, due_in_days: 3, note: "Urgent: two sites short." },
    ],
    rules: {
      document_id: "returns",
      text: [
        "# Returns and exchanges",
        "",
        "1. Unused items may be returned within 14 days, with a 10% restocking fee.",
        "2. Faulty or defective equipment is exchanged free of charge within 90 days.",
        "3. Returns worth more than 500 need a manager's approval before they are sent back.",
        "4. Safety equipment that has been used, such as helmets and vests, can't be returned.",
        "",
      ].join("\n"),
    },
  },
};
