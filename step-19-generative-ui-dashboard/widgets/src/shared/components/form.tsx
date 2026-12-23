// Form: input the user must give or check before something is saved. The only
// block that leads to a write, and it only asks: the server checks the user,
// the role and every value again.

import type { ReactNode } from "react";
import { Panel, type PanelProps } from "./panel";

export function Form({
  onSubmit,
  summary,
  action,
  messages,
  children,
  ...panel
}: PanelProps & {
  onSubmit: () => void;
  /** Beside the button: what will be sent, such as the total. */
  summary?: ReactNode;
  /** The submit button. Left out when this chat can't submit the form. */
  action?: { label: string; disabled: boolean };
  /** Under the button: what is missing, or what happened. */
  messages?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Panel
      {...panel}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <div className="w-form">
        {children}
        <div className="w-form-foot">
          <span>{summary}</span>
          {action && (
            <button type="submit" className="w-button is-primary" disabled={action.disabled}>
              {action.label}
            </button>
          )}
        </div>
        {messages}
      </div>
    </Panel>
  );
}

/** One labelled input, with an optional hint under it. */
export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="w-field">
      <span className="w-field-label">{label}</span>
      {children}
      {hint && <span className="w-muted w-hint">{hint}</span>}
    </label>
  );
}

/** Several inputs under one heading, switched off together. */
export function FieldGroup({ label, disabled, children }: { label: string; disabled?: boolean; children: ReactNode }) {
  return (
    <fieldset className="w-field" disabled={disabled}>
      <legend className="w-field-label">{label}</legend>
      {children}
    </fieldset>
  );
}
