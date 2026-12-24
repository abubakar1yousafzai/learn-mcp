// Panel: the card every block of the library is drawn in, so they all take
// the same props and look alike.
//
//   title     what this block shows, in a few words
//   subtitle  the period, filters or totals it covers
//   aside     something small on the right of the title (a status, a date)
//   note      a line under the content (what is left out, how it was worked out)
//
// KpiCard, Table, Chart, Form and Report all take these four, plus their own
// data. A block with nothing to show takes `empty`, the sentence to show.

import type { FormEvent, ReactNode } from "react";

export type PanelProps = {
  title: string;
  subtitle?: ReactNode;
  aside?: ReactNode;
  note?: ReactNode;
};

export function Panel({
  title,
  subtitle,
  aside,
  note,
  children,
  onSubmit,
}: PanelProps & { children?: ReactNode; onSubmit?: (event: FormEvent<HTMLFormElement>) => void }) {
  const content = (
    <>
      <header className="w-panel-head">
        <div>
          <h2 className="w-title">{title}</h2>
          {subtitle && <div className="w-muted">{subtitle}</div>}
        </div>
        {aside}
      </header>
      {children}
      {note && <p className="w-muted w-note">{note}</p>}
    </>
  );
  // A form is the same card, submitted as a form.
  return onSubmit ? (
    <form className="w-card w-panel" aria-label={title} onSubmit={onSubmit}>
      {content}
    </form>
  ) : (
    <section className="w-card w-panel" aria-label={title}>
      {content}
    </section>
  );
}

/** A whole widget that has only a sentence to show: loading, empty or an error. */
export function Message({ kind, children }: { kind?: "error"; children: ReactNode }) {
  return (
    <p className={`w-card ${kind === "error" ? "w-error" : "w-muted"}`} role={kind === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

/** An error inside a block that still has something to show. */
export function InlineError({ children }: { children: ReactNode }) {
  return (
    <span className="w-error" role="alert">
      {children}
    </span>
  );
}

/** A status in words, in a quiet pill: never colour alone. */
export function Pill({ tone, children }: { tone?: "good" | "bad"; children: ReactNode }) {
  return <span className={`w-pill${tone ? ` is-${tone}` : ""}`}>{children}</span>;
}
