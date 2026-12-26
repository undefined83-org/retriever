// Optional browser telemetry configuration (Observatory).
// Both vars default to empty so self-hosted instances send zero telemetry.

export interface ObservatoryConfig {
  endpoint: string;
  appKey: string;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Returns the deferred collector script tag, or empty string when telemetry is off. */
export function renderObservatoryScriptTag(cfg: ObservatoryConfig): string {
  if (!cfg.endpoint || !cfg.appKey) return '';
  const key = escapeAttr(cfg.appKey);
  const endpoint = escapeAttr(cfg.endpoint);
  return (
    `<script src="/observatory/collector.iife.js" defer data-banner="off" ` +
    `data-app-key="${key}" data-endpoint="${endpoint}"></script>`
  );
}
