"use client";

import { useActionState, useEffect, useRef } from "react";

type State = { error?: string; saved?: number };

/**
 * A form for a server action that returns `{ error?, saved? }`. Shows the error, disables the button while saving
 * and clears the fields after a successful save (pages that redirect never get there).
 */
export function ActionForm({ action, submit, pendingLabel = "Saving…", className = "space-y-4", buttonClass = "btn", children }: {
  action: (prev: State, form: FormData) => Promise<State>; submit: string; pendingLabel?: string; className?: string;
  buttonClass?: string; children: React.ReactNode;
}) {
  const [state, formAction, pending] = useActionState<State, FormData>(action, {});
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => { if (state.saved) ref.current?.reset(); }, [state.saved]);
  return (
    <form ref={ref} action={formAction} className={className}>
      {children}
      {state.error && <p className="field-error" role="alert">{state.error}</p>}
      <button className={buttonClass} disabled={pending}>{pending ? pendingLabel : submit}</button>
    </form>
  );
}
