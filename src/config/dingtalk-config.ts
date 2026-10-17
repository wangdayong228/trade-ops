export type DingtalkConfig =
  | {
      status: 'READY';
      accessToken: string;
      secret: string;
      atAllOnCritical: boolean;
    }
  | { status: 'NOT_CONFIGURED' | 'BLOCKED'; reason: string };
export function loadDingtalkConfig(env: NodeJS.ProcessEnv): DingtalkConfig {
  const token = env.TRADING_DINGTALK_ACCESS_TOKEN,
    secret = env.TRADING_DINGTALK_SECRET,
    at = env.TRADING_DINGTALK_AT_ALL_ON_CRITICAL;
  if (at !== undefined && at !== 'true' && at !== 'false')
    return {
      status: 'BLOCKED',
      reason:
        'TRADING_DINGTALK_AT_ALL_ON_CRITICAL：期望 true/false，实际为非法布尔值'
    };
  if (token === undefined && secret === undefined)
    return { status: 'NOT_CONFIGURED', reason: '钉钉未配置，外部报警不可用' };
  for (const [name, value] of [
    ['TRADING_DINGTALK_ACCESS_TOKEN', token],
    ['TRADING_DINGTALK_SECRET', secret]
  ] as const) {
    if (value === undefined)
      return {
        status: 'BLOCKED',
        reason: `${name} 缺失：机器人 token 与加签 secret 必须成对配置`
      };
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(value))
      return {
        status: 'BLOCKED',
        reason: `${name} 格式检查失败：期望 1—512 个字母、数字、下划线或连字符`
      };
  }
  return {
    status: 'READY',
    accessToken: token!,
    secret: secret!,
    atAllOnCritical: at === 'true'
  };
}
