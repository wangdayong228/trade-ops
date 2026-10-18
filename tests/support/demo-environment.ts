export const SYNTHETIC_DEMO_ENV: NodeJS.ProcessEnv = {
  TRADING_ENVIRONMENT: 'demo', TRADING_EXCHANGES: 'bitget,okx',
  TRADING_DATABASE_PATH: '/tmp/synthetic-demo.sqlite', PORT: '3100',
  TRADING_DEMO_BITGET_ACCOUNT_ALIAS: 'demo-bitget',
  TRADING_DEMO_OKX_ACCOUNT_ALIAS: 'demo-okx',
  TRADING_DEMO_BITGET_API_KEY: 'synthetic-demo-bitget-key',
  TRADING_DEMO_BITGET_SECRET: 'synthetic-demo-bitget-secret',
  TRADING_DEMO_BITGET_PASSWORD: 'synthetic-demo-bitget-password',
  TRADING_DEMO_OKX_API_KEY: 'synthetic-demo-okx-key',
  TRADING_DEMO_OKX_SECRET: 'synthetic-demo-okx-secret',
  TRADING_DEMO_OKX_PASSWORD: 'synthetic-demo-okx-password'
};
