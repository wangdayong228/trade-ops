(async () => {
  const banner = document.getElementById('runtime-environment');
  if (!banner) return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch('/api/runtime-environment', { signal: controller.signal, cache: 'no-store' });
    if (!response.ok) throw new Error('environment unavailable');
    const data = await response.json();
    if (!['demo', 'production'].includes(data?.environment)
      || typeof data.fundingRateSyncEnabled !== 'boolean'
      || typeof data.externalNotificationsEnabled !== 'boolean'
      || !['bitget', 'okx'].every(id => typeof data.accountAliases?.[id] === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(data.accountAliases[id]))) throw new Error('environment response invalid');
    banner.dataset.environment = data.environment;
    banner.textContent = `${data.environment === 'demo' ? '模拟盘' : '正式盘'} · Bitget: ${data.accountAliases.bitget} · OKX: ${data.accountAliases.okx}${data.fundingRateSyncEnabled ? '' : ' · 资金费率采集已关闭'}${data.externalNotificationsEnabled ? '' : ' · 外部通知已关闭'}`;
  } catch {
    banner.dataset.environment = 'unknown';
    banner.textContent = '环境未知：环境信息读取失败，请先核实运行进程';
  } finally {
    clearTimeout(timeout);
  }
})();
