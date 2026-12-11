"use client";

import { useState, useTransition } from "react";
import { runJobAction, type JobState } from "./actions";

const LABELS: Record<string, string> = {
  all: "Run everything", cadences: "Cadence steps", send: "Send queue", sync: "Reply sync", automations: "Automations",
  engagement: "Engagement scores",
};

const KEY_LABEL: Record<string, string> = {
  emails_queued: "emails queued", tasks_created: "call tasks", stopped: "stopped", deferred: "waiting for send window",
  campaigns_started: "campaigns started", sent: "sent", failed: "failed", skipped: "skipped", campaigns_finished: "campaigns finished",
  mailboxes: "mailboxes read", replies: "replies", bounces: "bounces", ignored: "ignored", errors: "errors", runs: "runs",
  accounts_updated: "accounts updated",
};

function summary(r: Record<string, unknown>) {
  return Object.entries(r).map(([job, v]) => {
    const o = v as Record<string, unknown>;
    if (!o.ok) return `${LABELS[job] ?? job}: failed (${String(o.error ?? "error")})`;
    const parts = Object.entries(o).filter(([k, n]) => k !== "ok" && k !== "ms" && typeof n === "number" && n > 0)
      .map(([k, n]) => `${n} ${KEY_LABEL[k] ?? k}`);
    return `${LABELS[job] ?? job}: ${parts.length ? parts.join(", ") : "nothing to do"}`;
  });
}

/** Admin "Run now" buttons: on the Vercel Hobby plan the scheduled jobs run once a day. */
export function JobsPanel() {
  const [state, setState] = useState<JobState>({});
  const [running, setRunning] = useState<string | null>(null);
  const [, start] = useTransition();
  const run = (job: string) => {
    setRunning(job);
    start(async () => {
      setState(await runJobAction(job));
      setRunning(null);
    });
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {Object.keys(LABELS).map((job) => (
          <button key={job} type="button" className={job === "all" ? "btn" : "btn-secondary"} disabled={running !== null}
            onClick={() => run(job)}>
            {running === job ? "Running…" : LABELS[job]}
          </button>
        ))}
      </div>
      {state.error && <p className="field-error" role="alert">{state.error}</p>}
      {state.result && (
        <ul className="space-y-1 text-sm text-ink-2" aria-live="polite">
          {summary(state.result).map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
    </div>
  );
}
