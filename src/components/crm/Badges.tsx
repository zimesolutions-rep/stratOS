import type { Lifecycle } from "@/lib/crm/types";

const pill = "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset";

const LIFECYCLE_STYLE: Record<Lifecycle, string> = {
  prospect: "bg-info-soft text-info ring-info/25",
  customer: "bg-ok-soft text-ok ring-ok/25",
  churned: "bg-bad-soft text-bad ring-bad/25",
  partner: "bg-brand-soft text-brand ring-brand/25",
};

export function LifecycleBadge({ stage }: { stage: Lifecycle }) {
  return <span className={`${pill} ${LIFECYCLE_STYLE[stage]}`}>{stage[0].toUpperCase() + stage.slice(1)}</span>;
}

const DEAL_STYLE = { open: "bg-info-soft text-info ring-info/25", won: "bg-ok-soft text-ok ring-ok/25", lost: "bg-surface-2 text-ink-3 ring-line-strong" };

export function DealStatusBadge({ status }: { status: "open" | "won" | "lost" }) {
  return <span className={`${pill} ${DEAL_STYLE[status]}`}>{status[0].toUpperCase() + status.slice(1)}</span>;
}

export const CATEGORY_LABEL: Record<string, string> = {
  nda: "NDA", proposal: "Proposal", contract: "Contract", sow: "Statement of work", collateral: "Collateral",
  invoice: "Invoice", other: "Other",
};

export function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
