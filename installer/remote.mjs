import { configureRustDesk, findRustDesk, rustDeskPrivate, tailIP } from './rustdesk.mjs';

const port = 49374;
const target = '127.0.0.1:' + port;
const ipOf = node => node?.TailscaleIPs?.find(tailIP);

export function tailnet(status, serve) {
  const ip = ipOf(status.Self);
  if (!ip || status.BackendState !== 'Running' || !status.Self.Online) return {};
  const phones = Object.values(status.Peer || {}).filter(p => p.OS === 'iOS' && !p.Expired
    && p.UserID && p.UserID === status.Self.UserID && ipOf(p));
  const route = serve.TCP?.[port];
  const conflict = serve.AllowFunnel && Object.values(serve.AllowFunnel).some(Boolean)
    || route && (route.TCPForward !== target || Object.keys(route).length !== 1);
  return { ip, peerIP: phones.length === 1 ? ipOf(phones[0]) : undefined,
    access: conflict ? 'conflict' : route ? 'on' : 'off' };
}

// The CLI prints white modules as block characters. Never send its link or output to a job log.
export function pairingGrid(stdout, origin) {
  const lines = stdout.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').split(/\r?\n/);
  if (!lines.some(line => line.includes(origin + '/auth/connect/'))) return;
  const blocks = lines.map(s => s.trim()).filter(s => /^[█▀▄ ][█▀▄ ]{20,100}$/.test(s));
  const n = blocks[0]?.length;
  if (!n || blocks.length !== Math.ceil(n / 2) || blocks.some(s => s.length !== n)) return;
  return blocks.flatMap(row => ['█▀', '█▄'].map(white => [...row].map(c => white.includes(c) ? 0 : 1))).slice(0, n);
}

async function checkedJSON(probe, bin, args) {
  const r = await probe(bin, args);
  if (r.ok) return JSON.parse(r.stdout);
  throw new Error('Open Tailscale and sign in on this computer.');
}

export async function remoteStatus(probe, ts) {
  if (!ts) return {};
  try {
    const [status, serve] = await Promise.all([['status', '--json'], ['serve', 'status', '--json']]
      .map(args => checkedJSON(probe, ts, args)));
    return tailnet(status, serve);
  } catch { return {}; }
}

export async function remoteAction(action, probe, ts, oc) {
  const { ip, peerIP, access } = await remoteStatus(probe, ts);
  if (!ip) throw new Error('Open Tailscale and sign in on this computer.');
  if (action === 'rustdesk') {
    if (!findRustDesk() || !peerIP) throw new Error('Install RustDesk and connect one iPhone to your Tailscale account.');
    const [status, message] = configureRustDesk({ peerIP });
    if (!['ok', 'done'].includes(status) || !rustDeskPrivate({ peerIP })) throw new Error(message);
    return {};
  }
  if (access === 'conflict') throw new Error('Review existing Tailscale routes. No changes made.');
  if (action === 'off') {
    if (access === 'on') {
      const stopped = await probe(ts, ['serve', '--tcp=' + port, 'off']);
      if (!stopped.ok || (await remoteStatus(probe, ts)).access !== 'off') throw new Error('Check the OpenCode route in Tailscale Serve.');
    }
    return {};
  }
  if (action !== 'pair') throw new Error('Unknown remote action.');
  const service = await probe(oc, ['service', 'status']);
  if (!service.ok || service.stdout.trim() !== 'http://' + target) throw new Error('Open OpenCode Desktop using its default local service.');
  const response = await fetch('http://' + target + '/api/session', { redirect: 'manual', signal: AbortSignal.timeout(3000) });
  await response.body?.cancel();
  if (response.status !== 401) throw new Error('Check OpenCode server authentication before pairing.');
  const origin = 'http://' + ip + ':' + port;
  const r = await probe(oc, ['pair', '--url', origin], 10000);
  const grid = r.ok && pairingGrid(r.stdout, origin);
  if (!grid) throw new Error('OpenCode did not return a pairing code. Update OpenCode and try again.');
  if (access === 'off') {
    const enabled = await probe(ts, ['serve', '--bg', '--tcp=' + port, 'tcp://' + target], 10000);
    if (!enabled.ok || (await remoteStatus(probe, ts)).access !== 'on') throw new Error('Check Tailscale Serve and retry pairing.');
  }
  return { grid };
}
