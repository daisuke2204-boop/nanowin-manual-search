// Cloudflare Workers 中継プロキシのエンドポイント設定
export const WORKER_BASE_URL = "https://nanowin-embed-proxy.daisuke-2204.workers.dev";
export const CLAUDE_SEARCH_URL = `${WORKER_BASE_URL}/search`;
export const LOG_API_URL = `${WORKER_BASE_URL}/log`;
export const ADMIN_LOGS_URL = `${WORKER_BASE_URL}/admin/logs`;
export const ADMIN_EXPORT_URL = `${WORKER_BASE_URL}/admin/export.csv`;
