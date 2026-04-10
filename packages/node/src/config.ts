export interface NodeConfig {
  hubUrl:       string | null;
  nodeToken:    string | null;
  appiumPort:   number;
  isStandalone: boolean;
  maxFfmpeg:    number;
}

export function parseNodeConfig(env: Record<string, string | undefined> = process.env): NodeConfig {
  const hubUrl    = env.XENON_HUB_URL    || null;
  const nodeToken = env.XENON_NODE_TOKEN || null;

  if (hubUrl && !nodeToken) {
    throw new Error('XENON_NODE_TOKEN is required when XENON_HUB_URL is set');
  }

  return {
    hubUrl,
    nodeToken,
    appiumPort:   parseInt(env.XENON_APPIUM_PORT ?? '4724', 10),
    isStandalone: hubUrl === null,
    maxFfmpeg:    parseInt(env.XENON_MAX_FFMPEG  ?? '10',   10),
  };
}
