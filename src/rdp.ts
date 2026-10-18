import { type Config, instanceId } from './config.ts';
import { Ecs } from './ecs.ts';
import { assertNoGateway, loopbackAddress, startMstsc } from './mstsc.ts';
import { forwardPort } from './session.ts';

export type RdpOptions = { launch: boolean; resolution?: string };

export async function rdp(cfg: Config, name: string, opts: RdpOptions): Promise<void> {
  const manual = process.platform !== 'win32' || !opts.launch;
  let size: { width: number; height: number } | undefined;
  if (opts.resolution) {
    const m = /^([1-9]\d{2,3})[xX]([1-9]\d{2,3})$/.exec(opts.resolution);
    if (!m) throw new Error('--resolution must be WIDTHxHEIGHT, like 1280x720');
    if (manual) throw new Error('--resolution only applies when aca starts mstsc; set the size in your RDP client with --no-launch');
    size = { width: Number(m[1]), height: Number(m[2]) };
  }
  // 别名打错时不要发到 API，否则 404 看不出是配置问题。
  if (!Object.hasOwn(cfg.instances, name) && !name.startsWith('i-') && !name.startsWith('mi-')) {
    const aliases = Object.keys(cfg.instances);
    throw new Error(`No instance "${name}" in the config${aliases.length ? `; configured aliases: ${aliases.join(', ')}` : ''}`);
  }
  if (!manual) await assertNoGateway();
  const id = instanceId(cfg.instances, name);
  const ecs = new Ecs(cfg);
  const assistant = (await ecs.assistantStatus([id])).get(id);
  if (!assistant) throw new Error(`Cloud Assistant has no status for ${name} (${id}) in ${cfg.region}`);
  if (!assistant.online) throw new Error(`Cloud Assistant is offline on ${name} (${id})${assistant.heartbeat ? ` since ${assistant.heartbeat}` : ''}`);
  if (!assistant.supportSessionManager) throw new Error(`The Cloud Assistant client on ${name} (${assistant.version || 'unknown version'}) does not support Session Manager`);
  if (assistant.osType !== 'Windows') throw new Error(`aca rdp is for Windows servers; ${name} runs ${assistant.osType || 'an unknown OS'}`);
  const address = process.platform === 'win32' ? await loopbackAddress(id) : '127.0.0.1';
  const tunnel = await forwardPort(() => ecs.startTerminalSession(name, 3389), address);
  let client: ReturnType<typeof startMstsc> | undefined;
  let resolveInterrupted!: () => void;
  const interrupted = new Promise<void>((resolve) => { resolveInterrupted = resolve; });
  const interrupt = () => { process.exitCode = 130; resolveInterrupted(); };
  const terminate = () => { process.exitCode = 143; resolveInterrupted(); };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    const target = `${address}:${tunnel.localPort}`;
    const instruction = manual ? 'Connect with an RDP client; press Ctrl+C to end the session.' : 'Close the mstsc window to end the session.';
    console.log(`Remote desktop for ${name} (${id}) is at ${target}. ${instruction}`);
    if (!manual) client = startMstsc(target, size, () => !tunnel.hasClient());
    const waiting = [
      interrupted.then(() => ({ by: 'signal' as const })),
      tunnel.closed.then((reason) => ({ by: 'tunnel' as const, reason })),
    ];
    const outcome = await Promise.race([
      ...waiting,
      ...(client ? [client.closed.then((code) => ({ by: 'client' as const, code }))] : []),
    ]);
    if (outcome.by === 'client' && outcome.code) process.exitCode = outcome.code;
    if (outcome.by === 'tunnel' && outcome.reason !== undefined) throw new Error(outcome.reason);
  } finally {
    try {
      await Promise.all([tunnel.close(), client?.close()]);
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    }
  }
}
