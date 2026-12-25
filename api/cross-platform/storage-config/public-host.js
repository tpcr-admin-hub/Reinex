/* eslint-env node */
// An org's own storage address must be on the public internet: the server connects to it, so it must
// not lead to the server's own machine or network. The address is checked when it is saved and tested,
// and every connection checks the address the name resolves to (publicOnlyLookup).
import dns from 'node:dns';
import net from 'node:net';

const BLOCKED_V4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED_V4.addSubnet(address, prefix, 'ipv4');

// Only global unicast (2000::/3) is public; 2002::/16 and 2001::/32 carry an IPv4 address inside.
const PUBLIC_V6 = new net.BlockList();
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6');
const TUNNEL_V6 = new net.BlockList();
TUNNEL_V6.addSubnet('2002::', 16, 'ipv6');
TUNNEL_V6.addSubnet('2001::', 32, 'ipv6');

const LOCAL_NAME = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|arpa)$/;

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, 'ipv4');
  if (family === 6) return PUBLIC_V6.check(address, 'ipv6') && !TUNNEL_V6.check(address, 'ipv6');
  return false;
}

/** Whether the URL is https, without sign-in details, on a public address or a full domain name. */
export function isPublicHttpsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host)) return isPublicAddress(host);
  return host.includes('.') && !LOCAL_NAME.test(host);
}

/** `dns.lookup` for an outgoing connection that gives no address when the name leads to a private one. */
export function publicOnlyLookup(hostname, options, callback) {
  const done = typeof options === 'function' ? options : callback;
  const settings = typeof options === 'function' ? {} : options;
  dns.lookup(hostname, settings, (error, address, family) => {
    if (error) return done(error);
    const addresses = Array.isArray(address) ? address.map((entry) => entry.address) : [address];
    if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
      return done(Object.assign(new Error('storage address is not public'), { code: 'ESTORAGEHOST' }));
    }
    return done(null, address, family);
  });
}
