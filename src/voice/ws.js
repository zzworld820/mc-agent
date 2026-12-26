// 零依赖 RFC 6455 WebSocket 服务端实现，直接挂载到现有 3000 端口 http.Server 的 upgrade 事件上。
// 支持文本帧（JSON 信令）、二进制帧（PCM 音频流）、分片重组与 Ping/Pong 心跳。
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 16 * 1024 * 1024; // 单帧上限 16MB，防止异常帧打爆内存

/**
 * 将一个已升级的 TCP socket 包装为轻量 WebSocket 连接对象。
 * 事件：
 *   - 'text' (string)
 *   - 'binary' (Buffer)
 *   - 'close' (code, reason)
 *   - 'error' (Error)
 */
export class VoiceWebSocket extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.closed = false;
    this._buffer = Buffer.alloc(0);
    this._fragOpcode = 0;
    this._fragChunks = [];
    this._fragBytes = 0;

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('error', (err) => {
      if (!this.closed && this.listenerCount('error')) this.emit('error', err);
      this._finishClose(1006, err.message);
    });
    // HTTP 升级的连接可能停留在 CLOSE_WAIT，收到 FIN 就注销桥接。
    socket.on('end', () => {
      if (this.closed) return;
      this._finishClose(1006, 'peer ended stream');
      socket.end();
    });
    socket.on('close', () => this._finishClose(1006, 'connection closed'));
  }

  sendText(text) {
    return this._sendFrame(0x1, Buffer.from(String(text), 'utf8'));
  }

  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }

  sendBinary(buf) {
    return this._sendFrame(0x2, Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  }

  ping(payload = Buffer.alloc(0)) {
    return this._sendFrame(0x9, Buffer.isBuffer(payload) ? payload : Buffer.from(payload));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    const reasonBuf = Buffer.from(String(reason), 'utf8').subarray(0, 123);
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    try {
      this._sendFrame(0x8, payload);
    } catch {
      // 忽略关闭帧发送错误
    }
    try {
      this.socket.end();
    } catch {
      // 忽略
    }
    this._finishClose(code, reason);
  }

  _finishClose(code, reason) {
    if (this.closed) return;
    this.closed = true;
    this._buffer = Buffer.alloc(0);
    this._fragChunks = [];
    this.emit('close', code, reason);
  }

  _sendFrame(opcode, payload) {
    if (this.closed || this.socket.destroyed) return false;
    const len = payload.length;
    let header;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return this.socket.write(Buffer.concat([header, payload]));
  }

  _onData(chunk) {
    if (this.closed) return;
    this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;

    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      if (!masked || (b0 & 0x70) || ![0,1,2,8,9,10].includes(opcode) ||
          (opcode >= 8 && (!fin || payloadLen > 125)) || (opcode === 8 && payloadLen === 1) ||
          (opcode < 8 && (opcode === 0) !== Boolean(this._fragOpcode))) {
        return this.close(1002, 'invalid frame');
      }
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, 'frame too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        this.close(1009, 'frame too large');
        return;
      }

      const frameLen = offset + 4 + payloadLen;
      if (this._buffer.length < frameLen) return;
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = this._buffer[offset + 4 + i] ^ this._buffer[offset + (i & 3)];
      }
      this._buffer = this._buffer.subarray(frameLen);
      this._handleFrame(fin, opcode, payload);
      if (this.closed) return;
    }
  }

  _handleFrame(fin, opcode, payload) {
    // 控制帧（0x8 Close, 0x9 Ping, 0xA Pong）允许穿插在分片中
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      this.close(code, reason);
      return;
    }
    if (opcode === 0x9) {
      this._sendFrame(0x0a, payload);
      return;
    }
    if (opcode === 0x0a) {
      this.emit('pong', payload);
      return;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this._dispatchMessage(opcode, payload);
      } else {
        this._fragOpcode = opcode;
        this._fragChunks = [payload];
        this._fragBytes = payload.length;
      }
      return;
    }

    if (opcode === 0x0 && this._fragOpcode) {
      this._fragBytes += payload.length;
      if (this._fragBytes > MAX_FRAME_BYTES || this._fragChunks.length >= 4096) {
        this.close(1009, 'message too large');
        return;
      }
      this._fragChunks.push(payload);
      if (fin) {
        const full = Buffer.concat(this._fragChunks);
        const op = this._fragOpcode;
        this._fragOpcode = 0;
        this._fragChunks = [];
        this._fragBytes = 0;
        this._dispatchMessage(op, full);
      }
    }
  }

  _dispatchMessage(opcode, payload) {
    if (opcode === 0x1) {
      this.emit('text', payload.toString('utf8'));
    } else if (opcode === 0x2) {
      this.emit('binary', payload);
    }
  }
}

/**
 * 处理 HTTP Upgrade 请求，完成 RFC 6455 握手并返回 VoiceWebSocket 实例。
 * 若请求头不合法则写回 400 并返回 null。
 */
export function acceptWebSocket(req, socket, head = Buffer.alloc(0)) {
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  const key = String(req.headers['sec-websocket-key'] ?? '').trim();
  const version = String(req.headers['sec-websocket-version'] ?? '');
  if (upgrade !== 'websocket' || !/^[A-Za-z0-9+/]{22}==$/.test(key) || version !== '13') {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  const ws = new VoiceWebSocket(socket, req);
  if (head?.length) queueMicrotask(() => ws._onData(head));
  return ws;
}
