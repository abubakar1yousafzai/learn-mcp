// Number formats shared by the widgets. The data is in dollars (see the
// tools' output schemas), shown in the browser's own locale.

const dollars = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" });
const whole = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

export const formatMoney = (value: number): string => dollars.format(value);
export const formatCount = (value: number): string => whole.format(value);
