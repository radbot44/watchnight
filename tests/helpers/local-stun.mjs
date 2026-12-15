import dgram from 'node:dgram';

const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_SUCCESS = 0x0101;
const STUN_MAGIC_COOKIE = 0x2112a442;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;

function encodeXorMappedAddress(rinfo, txId) {
  if (rinfo.family === 'IPv4') {
    const attr = Buffer.alloc(12);
    attr.writeUInt16BE(ATTR_XOR_MAPPED_ADDRESS, 0);
    attr.writeUInt16BE(8, 2);
    attr[4] = 0;
    attr[5] = 0x01;
    attr.writeUInt16BE((rinfo.port ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff, 6);
    const parts = rinfo.address.split('.').map(Number);
    const ipVal = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
    attr.writeUInt32BE((ipVal ^ STUN_MAGIC_COOKIE) >>> 0, 8);
    return attr;
  }
  const expandIpv6 = addr => {
    const [left, right] = addr.split('::');
    const lParts = left ? left.split(':').filter(Boolean) : [];
    const rParts = right ? right.split(':').filter(Boolean) : [];
    const zeros = new Array(8 - lParts.length - rParts.length).fill('0');
    const full = [...lParts, ...zeros, ...rParts];
    const buf = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) buf.writeUInt16BE(parseInt(full[i], 16) || 0, i * 2);
    return buf;
  };
  const ipBuf = expandIpv6(rinfo.address);
  const mask = Buffer.alloc(16);
  mask.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  txId.copy(mask, 4);
  const attr = Buffer.alloc(24);
  attr.writeUInt16BE(ATTR_XOR_MAPPED_ADDRESS, 0);
  attr.writeUInt16BE(20, 2);
  attr[4] = 0;
  attr[5] = 0x02;
  attr.writeUInt16BE((rinfo.port ^ (STUN_MAGIC_COOKIE >>> 16)) & 0xffff, 6);
  for (let i = 0; i < 16; i++) attr[8 + i] = ipBuf[i] ^ mask[i];
  return attr;
}

/**
 * Start an isolated loopback-only RFC 5389 UDP STUN server for local automated testing.
 * Never binds to external interfaces or contacts external services.
 */
export async function startLocalStunServer({ host = '127.0.0.1', dropAll = false } = {}) {
  const isV6 = host.includes(':');
  const sock = dgram.createSocket(isV6 ? 'udp6' : 'udp4');
  let requests = 0;
  let responses = 0;
  sock.on('message', (msg, rinfo) => {
    if (msg.length < 20) return;
    const type = msg.readUInt16BE(0);
    const cookie = msg.readUInt32BE(4);
    if (type !== STUN_BINDING_REQUEST || cookie !== STUN_MAGIC_COOKIE) return;
    requests++;
    if (dropAll) return;
    const txId = msg.subarray(8, 20);
    const attr = encodeXorMappedAddress(rinfo, txId);
    const resp = Buffer.alloc(20 + attr.length);
    resp.writeUInt16BE(STUN_BINDING_SUCCESS, 0);
    resp.writeUInt16BE(attr.length, 2);
    resp.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
    txId.copy(resp, 8);
    attr.copy(resp, 20);
    responses++;
    sock.send(resp, rinfo.port, rinfo.address);
  });
  await new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(0, host, () => resolve());
  });
  const addr = sock.address();
  const hostFmt = isV6 ? `[${addr.address}]` : addr.address;
  return {
    url: `stun:${hostFmt}:${addr.port}`,
    port: addr.port,
    get requests() {
      return requests;
    },
    get responses() {
      return responses;
    },
    async close() {
      await new Promise(resolve => sock.close(() => resolve()));
    },
  };
}
