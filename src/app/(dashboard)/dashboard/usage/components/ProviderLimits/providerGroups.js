import {
  ACCOUNT_PAGE_SIZE_MAX,
  filterQuotasByVisibility,
  getRemainingPercentage,
  getStatusColor,
} from "./utils";

// The shared connections API is paginated, but each provider must appear as one complete group.
export async function fetchQuotaConnections(providerFilter, accountFilter) {
  const params = new URLSearchParams({
    pageSize: String(ACCOUNT_PAGE_SIZE_MAX),
    accountStatus: accountFilter,
    sort: "priority",
  });
  if (providerFilter !== "all") params.set("provider", providerFilter);

  const connections = new Map();
  for (let page = 1; ; page++) {
    params.set("page", String(page));
    const response = await fetch(`/api/providers/client?${params}`);
    if (!response.ok) throw new Error("Failed to fetch connections");
    const data = await response.json();
    for (const conn of data.connections || []) connections.set(conn.id, conn);
    if (page >= (data.pagination?.totalPages || 1)) {
      return { connections: [...connections.values()], providerOptions: data.providerOptions || [] };
    }
  }
}

function accountStatus(conn, quotaData, visibility, loading, errors) {
  if (conn.isActive === false) return "off";
  if (errors[conn.id]) return "error";
  const rows = filterQuotasByVisibility(conn.provider, quotaData[conn.id]?.quotas, visibility);
  let lowest = Infinity;
  for (const row of rows) {
    if (row.unlimited || row.isCreditBalance || row.emptyMessage) continue;
    if (!(row.total > 0) && ![row.percentage, row.remaining, row.remainingPercentage].some(Number.isFinite)) continue;
    const value = row.colorPercentage ?? getRemainingPercentage(row);
    if (Number.isFinite(value)) lowest = Math.min(lowest, value);
  }
  if (Number.isFinite(lowest)) return getStatusColor(lowest);
  return loading[conn.id] ? "loading" : "unknown";
}

export function groupQuotaAccounts(connections, quotaData, visibility, loading, errors) {
  const groups = new Map();
  for (const conn of connections) {
    const { provider } = conn;
    if (!groups.has(provider)) groups.set(provider, { provider, accounts: [], counts: {} });
    const { accounts, counts } = groups.get(provider);
    accounts.push(conn);
    const status = accountStatus(conn, quotaData, visibility, loading, errors);
    counts[status] = (counts[status] || 0) + 1;
  }
  return [...groups.values()];
}
