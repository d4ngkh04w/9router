import { useMemo, useState } from "react";
import Card from "@/shared/components/Card";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { groupQuotaAccounts } from "./providerGroups";

const STATUS = {
  green: ["Healthy", "bg-emerald-500"],
  yellow: ["Moderate", "bg-amber-500"],
  red: ["Low", "bg-red-500"],
  error: ["Error", "bg-rose-500"],
  loading: ["Loading", "bg-text-muted animate-pulse"],
  unknown: ["No reading", "bg-text-muted"],
  off: ["Off", "bg-text-muted"],
};

function ProviderGroup({ group, label, renderAccount }) {
  const [open, setOpen] = useState(false);
  const { provider, accounts, counts } = group;

  return (
    <Card padding="none" className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 rounded-[18px] px-4 py-3 text-left hover:bg-black/5 dark:hover:bg-white/5"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-text-muted">
            {open ? "expand_more" : "chevron_right"}
          </span>
          <ProviderIcon providerId={provider} size={30} alt="" className="shrink-0 rounded-lg" />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-text-primary">{label}</span>
            <span className="block text-xs text-text-muted tabular-nums">
              {accounts.length - (counts.off || 0)} active / {accounts.length} {accounts.length === 1 ? "account" : "accounts"}
            </span>
          </span>
        </span>
        <span className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-muted sm:w-auto">
          {Object.entries(STATUS).map(([key, [name, color]]) => counts[key] && (
            <span key={key} className="inline-flex items-center gap-1.5">
              <span className={`size-2 rounded-full ${color}`} />
              {counts[key]} {name}
            </span>
          ))}
        </span>
      </button>
      {open && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,460px),1fr))] gap-3 border-t border-border-subtle p-3">
          {accounts.map(renderAccount)}
        </div>
      )}
    </Card>
  );
}

export default function ProviderQuotaGroups({ connections, quotaData, visibility, loading, errors, providerLabel, children }) {
  const groups = useMemo(
    () => groupQuotaAccounts(connections, quotaData, visibility, loading, errors),
    [connections, quotaData, visibility, loading, errors],
  );
  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <ProviderGroup key={group.provider} group={group} label={providerLabel(group.provider)} renderAccount={children} />
      ))}
    </div>
  );
}
