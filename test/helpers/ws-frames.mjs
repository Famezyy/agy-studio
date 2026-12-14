import { randomBytes } from 'node:crypto';
import http from 'node:http';

export function makeMaskedClientFrame(payload = '', opcode = 1, fin = true) {
  const bytes = Buffer.from(payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload);
  const len = bytes.length;
  const size = len < 126 ? 2 : len <= 0xffff ? 4 : 10;
  const header = Buffer.alloc(size);
  header[0] = (fin ? 0x80 : 0) | opcode;
  header[1] = 0x80 | (size === 2 ? len : size === 4 ? 126 : 127);
  if (size === 4) header.writeUInt16BE(len, 2);
  if (size === 10) header.writeBigUInt64BE(BigInt(len), 2);
  const mask = randomBytes(4);
  for (let i = 0; i < len; i++) bytes[i] ^= mask[i % 4];
  return Buffer.concat([header, mask, bytes]);
}

export function sendWsJson(socket, obj) {
  return socket.write(makeMaskedClientFrame(JSON.stringify(obj)));
}

/** Preserve any first frames that arrived with the HTTP upgrade. */
export function rawWsUpgrade(port, path = '/ws', headers = {}) {
  if (typeof path === 'object') {
    headers = path;
    path = '/ws';
  }
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1', port, path, agent: false,
      headers: {
        Connection: 'Upgrade', Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    req.once('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('upgrade_timeout')));
    req.once('upgrade', (res, socket, head) => {
      socket.setTimeout(0);
      resolve({ status: res.statusCode, socket, head });
    });
    req.once('response', res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
  });
}

/** Reads individual unmasked frames. nextFrame() returns null at clean EOF. */
export function readServerFrames(socket, opts = {}) {
  const { head = Buffer.alloc(0), timeoutMs = 3000 } = Buffer.isBuffer(opts) ? { head: opts } : opts;
  const frames = [];
  const waiters = [];
  let buffer = Buffer.alloc(0);
  let ended = false;
  let failure;

  function finish(error) {
    ended = true;
    failure = error;
    socket.off('data', onData);
    socket.off('end', onEnd);
    socket.off('close', onEnd);
    socket.off('error', finish);
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      if (error) waiter.reject(error);
      else waiter.resolve(null);
    }
  }
  function onEnd() {
    finish(buffer.length ? new Error('truncated_frame') : undefined);
  }
  function onData(chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      if (buffer[1] & 0x80) return finish(new Error('masked_server_frame'));
      const code = buffer[1];
      const offset = code < 126 ? 2 : code === 126 ? 4 : 10;
      if (buffer.length < offset) return;
      const len = code < 126 ? code : code === 126 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      if (!Number.isSafeInteger(len)) return finish(new Error('invalid_frame_length'));
      if (buffer.length < offset + len) return;
      const frame = { opcode: buffer[0] & 15, payload: buffer.subarray(offset, offset + len) };
      buffer = buffer.subarray(offset + len);
      const waiter = waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      } else frames.push(frame);
    }
  }
  socket.once('error', finish);
  socket.once('close', onEnd);
  socket.once('end', onEnd);
  onData(head);
  if (!ended) socket.on('data', onData);

  return {
    async nextFrame(ms = timeoutMs) {
      if (frames.length) return frames.shift();
      if (failure) throw failure;
      if (ended) return null;
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject };
        waiter.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error('frame_timeout'));
        }, ms);
        waiters.push(waiter);
      });
    },
  };
}
