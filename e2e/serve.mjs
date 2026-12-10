// 节流静态服务器：模拟验收网络（4 Mbps 链路 + 100 ms 往返时延）。
// 用法：node serve.mjs [目录] [端口]
//  - 每个响应先延迟 100 ms（一个 RTT）再发_body；
//  - 所有响应共享 500_000 字节/秒（4 Mbps）的全局令牌桶；
//  - 文本资源按需 gzip；支持 Range 之外的普通 GET；
//  - 全部请求流量写入 traffic.jsonl（路径与字节数），供验收脚本核算
//    “每路传到浏览器的录像范围”和“收到但未观看”的字节。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const RTT_MS = 100;
export const RATE_BYTES_PER_SEC = 500_000; // 4 Mbps
const TICK_MS = 25;
const TICK_BYTES = (RATE_BYTES_PER_SEC * TICK_MS) / 1000;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webm': 'video/webm',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

export function startServer(rootDir, port, logFile) {
  const root = path.resolve(rootDir);
  const log = fs.createWriteStream(logFile, { flags: 'a' });
  const gzipCache = new Map();

  // 全局令牌桶：所有进行中的响应平分每 tick 的可发字节。
  const active = new Set();
  const pump = setInterval(() => {
    if (active.size === 0) return;
    let budget = TICK_BYTES;
    // 简单轮询均分，直到预算或数据耗尽
    let progressed = true;
    while (budget > 0 && progressed) {
      progressed = false;
      for (const job of active) {
        if (budget <= 0) break;
        const slice = Math.min(job.chunks[0]?.length ?? 0, Math.ceil(budget / active.size), 16384);
        if (slice <= 0) {
          active.delete(job);
          job.finish();
          progressed = true;
          continue;
        }
        const head = job.chunks[0];
        job.res.write(head.subarray(0, slice));
        job.sent += slice;
        budget -= slice;
        progressed = true;
        if (slice === head.length) job.chunks.shift();
        else job.chunks[0] = head.subarray(slice);
      }
    }
  }, TICK_MS);

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let filePath = path.join(root, decodeURIComponent(url.pathname));
    if (!filePath.startsWith(root)) {
      res.writeHead(403).end();
      return;
    }
    if (url.pathname === '/' || url.pathname.endsWith('/')) filePath = path.join(filePath, 'index.html');
    fs.stat(filePath, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404).end('not found');
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME[ext] ?? 'application/octet-stream';
      const acceptGzip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
      const compressible = mime.startsWith('text/') || mime.includes('json') || mime.includes('javascript');

      const send = (body, encoding) => {
        const started = Date.now();
        const headers = { 'Content-Type': mime, 'Content-Length': body.length, 'Cache-Control': 'no-cache' };
        if (encoding) headers['Content-Encoding'] = encoding;
        // 100 ms RTT：请求到达后延迟一个往返再开始发_body。
        setTimeout(() => {
          res.writeHead(200, headers);
          const chunks = [];
          for (let off = 0; off < body.length; off += 65536) chunks.push(body.subarray(off, off + 65536));
          if (chunks.length === 0) chunks.push(Buffer.alloc(0));
          const job = {
            res,
            chunks,
            sent: 0,
            finish: () => {
              res.end();
              log.write(JSON.stringify({ t: started, path: url.pathname, bytes: body.length }) + '\n');
            },
          };
          active.add(job);
        }, RTT_MS);
      };

      if (compressible && acceptGzip) {
        const cached = gzipCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs) return send(cached.body, 'gzip');
        const body = zlib.gzipSync(fs.readFileSync(filePath), { level: 6 });
        gzipCache.set(filePath, { mtimeMs: st.mtimeMs, body });
        send(body, 'gzip');
      } else {
        send(fs.readFileSync(filePath), null);
      }
    });
  });

  return new Promise(resolve => {
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port,
        close: () =>
          new Promise(done => {
            clearInterval(pump);
            server.close(() => log.end(done));
          }),
      });
    });
  });
}

// 独立运行：node serve.mjs [目录] [端口] [日志文件]
if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2] ?? 'dist';
  const port = Number(process.argv[3] ?? 8901);
  const logFile = process.argv[4] ?? 'traffic.jsonl';
  startServer(dir, port, logFile).then(s => {
    console.log(`节流静态服务已启动：http://127.0.0.1:${s.port} （4 Mbps / 100 ms RTT），目录 ${dir}，日志 ${logFile}`);
  });
}
