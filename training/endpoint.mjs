import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pathToFileURL } from 'node:url';

export const port = 25576;
export const spectatorSlots = 4;

function privateV4(ip) {
  return isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

// Bind only one local interface. Never publish the offline-mode server to a wildcard address.
export function endpoint(preferred, interfaces = networkInterfaces()) {
  const addresses = Object.entries(interfaces).flatMap(([name, rows]) =>
    rows.filter(r => !r.internal && privateV4(r.address)).map(r => ({ name, ip: r.address })));
  if (preferred && preferred !== '127.0.0.1' && !addresses.some(a => a.ip === preferred))
    throw Error('MG_TRAIN_HOST 必须是本机局域网 IPv4 或 127.0.0.1');
  const lan = addresses.find(a => !/^(docker|veth|br-|virbr|utun|tun|tap|tailscale|wg)/.test(a.name));
  return { host: preferred || lan?.ip || '127.0.0.1', port, spectatorSlots };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(endpoint(process.env.MG_TRAIN_HOST)));
