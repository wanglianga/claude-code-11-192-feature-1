// 双机位复核席验收脚本。
// 网络：e2e/serve.mjs 节流静态服务（4 Mbps + 100 ms RTT），空缓存 Chromium（每场景新开上下文）。
// 覆盖：
//  S1 首次选中前段核对点：两路正确画面 ≤2s 可签发；此刻每路录像传输范围 ≤ 全程一半
//  S2 相邻三点连核、远跳、返回：已核对点返回 ≤450ms 看到两路对应画面；逐点像素校验
//  S3 连续快速换点：刚离开的画面不得留在当前点；签发与凭证画面必须等于当前点
//  S4 凭证刷新后仍可重新打开签发时的两张实际画面
//  S5 流量核算：单点退出 vs 多点返回的“收到但未观看”录像；不得请求 whole/block 整段
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const DIST = path.join(ROOT, 'dist');
const LOG = path.join(HERE, 'traffic.jsonl');
const PORT = 8901;
const BASE = `http://127.0.0.1:${PORT}`;

const FPS = 24;
const HALF = { front: 96 / 2, side: 64 / 2 }; // 每路全程帧数的一半

// 注入页面侧的像素解码器：底边七格明暗条 → 帧号；左上色标 → 红/蓝。
const DECODE_SRC = `
window.__decodeCanvas = (canvas) => {
  const ctx = canvas.getContext('2d');
  let frame = 0;
  for (let k = 0; k < 7; k++) {
    const d = ctx.getImageData(13 + 16 * k - 2, 168, 5, 5).data;
    let s = 0;
    for (let i = 0; i < d.length; i += 4) s += (d[i] + d[i + 1] + d[i + 2]) / 3;
    if (s / (d.length / 4) > 128) frame += 1 << k;
  }
  const l = ctx.getImageData(6, 4, 8, 8).data;
  let r = 0, b = 0;
  for (let i = 0; i < l.length; i += 4) { r += l[i]; b += l[i + 2]; }
  r /= l.length / 4; b /= l.length / 4;
  return { frame, color: r > b + 40 ? 'red' : (b > r + 40 ? 'blue' : 'unknown') };
};
window.__decodeImg = (img) => {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 180;
  c.getContext('2d').drawImage(img, 0, 0, 320, 180);
  return window.__decodeCanvas(c);
};
window.__panel = (camera) => window.__decodeCanvas(document.querySelector('figure[data-camera="' + camera + '"] canvas'));
`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —— ' + detail : ''}`);
}

function readTraffic(fromOffset) {
  const size = fs.statSync(LOG).size;
  const fd = fs.openSync(LOG, 'r');
  const buf = Buffer.alloc(size - fromOffset);
  fs.readSync(fd, buf, 0, buf.length, fromOffset);
  fs.closeSync(fd);
  return buf
    .toString()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

// 把 .webm 请求路径折算成该机位覆盖的比赛帧区间
function clipRanges(requests, index) {
  const ranges = { front: [], side: [] };
  for (const req of requests) {
    const m = /\/match\/((front|side)-[^/]+\.webm)$/.exec(req.path);
    if (!m) continue;
    const [, file, cam] = m;
    const track = index[cam];
    const clip = [track.whole, ...track.block, ...track.short].find(c => c.source === file);
    if (clip) ranges[cam].push({ file, start: clip.start, end: clip.start + clip.length, bytes: req.bytes });
  }
  return ranges;
}

const unionSize = ranges => {
  const pts = new Set();
  for (const r of ranges) for (let f = Math.max(0, r.start); f < r.end; f++) pts.add(f);
  return pts.size;
};

async function waitSignable(page, timeout = 6000) {
  await page.waitForFunction(() => !document.querySelector('#approve').disabled, null, { timeout });
}

async function panelIs(page, camera, frame) {
  await page.waitForFunction(
    ({ camera, frame }) => {
      const el = document.querySelector(`figure[data-camera="${camera}"] canvas`);
      return el && window.__panel(camera).frame === frame;
    },
    { camera, frame },
    { timeout: 6000 },
  );
}

async function main() {
  console.log('构建应用…');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });

  fs.writeFileSync(LOG, '');
  const server = await startServer(DIST, PORT, LOG);
  const index = JSON.parse(fs.readFileSync(path.join(DIST, 'match/index.json'), 'utf8'));
  const browser = await chromium.launch();
  const waitReport = {};
  let logOffset = 0;

  try {
    // ---------- S1：首点 2 秒可签发 + 传输范围 ≤ 半程 ----------
    {
      const ctx = await browser.newContext();
      await ctx.addInitScript(DECODE_SRC);
      const page = await ctx.newPage();
      const t0 = Date.now();
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await waitSignable(page);
      const ms = Date.now() - t0;
      waitReport['首次可签发(点8)'] = ms;
      check('S1 首次选中前段核对点，2 秒内可签发', ms <= 2000, `${ms} ms`);

      const front = await page.evaluate(() => window.__panel('front'));
      const side = await page.evaluate(() => window.__panel('side'));
      check('S1 正面画面为比赛帧 8 且红标', front.frame === 8 && front.color === 'red', JSON.stringify(front));
      check('S1 侧面画面为比赛帧 8 且蓝标', side.frame === 8 && side.color === 'blue', JSON.stringify(side));

      const ranges = clipRanges(readTraffic(logOffset), index);
      const fN = unionSize(ranges.front);
      const sN = unionSize(ranges.side);
      check('S1 正面录像传输范围 ≤ 全程一半', fN <= HALF.front, `正面已传 ${fN}/96 帧`);
      check('S1 侧面录像传输范围 ≤ 全程一半', sN <= HALF.side, `侧面已传 ${sN}/64 帧`);
      check(
        'S1 未请求整段/大块录像',
        [...ranges.front, ...ranges.side].every(r => !r.file.includes('whole') && !r.file.includes('block')),
        [...ranges.front, ...ranges.side].map(r => r.file).join(', ') || '无',
      );
      logOffset = fs.statSync(LOG).size;
      await ctx.close();
    }

    // ---------- S2：相邻三点 + 远跳 + 返回 ----------
    {
      const ctx = await browser.newContext();
      await ctx.addInitScript(DECODE_SRC);
      const page = await ctx.newPage();
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await waitSignable(page);

      const clickPoint = async p => {
        const t = Date.now();
        await page.click(`nav button:text-is("${p}")`);
        return t;
      };

      // 相邻三点：8 → 10 → 12
      for (const p of [10, 12]) {
        const t = await clickPoint(p);
        await waitSignable(page);
        waitReport[`点${p}可签发`] = Date.now() - t;
        const f = await page.evaluate(() => window.__panel('front'));
        const s = await page.evaluate(() => window.__panel('side'));
        check(`S2 点${p}两路画面正确`, f.frame === p && f.color === 'red' && s.frame === p && s.color === 'blue', `front=${f.frame} side=${s.frame}`);
      }

      // 远跳到 70：侧面未覆盖，只能单看，不能签发
      {
        const t = await clickPoint(70);
        await panelIs(page, 'front', 70);
        await page.waitForFunction(() => document.querySelector('figure[data-camera="side"] figcaption').textContent.includes('未覆盖'), null, { timeout: 6000 });
        waitReport['点70正面可看(侧面无覆盖)'] = Date.now() - t;
        const disabled = await page.evaluate(() => document.querySelector('#approve').disabled);
        const hint = await page.evaluate(() => document.querySelector('.hint')?.textContent ?? '');
        check('S2 点70侧面未覆盖时禁止签发', disabled === true, '');
        check('S2 点70提示仅可单路查看', hint.includes('仅可单路查看'), hint);
      }

      // 再跳到 46：两路齐备，签发
      {
        const t = await clickPoint(46);
        await waitSignable(page);
        waitReport['点46可签发'] = Date.now() - t;
        const f = await page.evaluate(() => window.__panel('front'));
        const s = await page.evaluate(() => window.__panel('side'));
        check('S2 点46两路画面正确', f.frame === 46 && s.frame === 46, `front=${f.frame} side=${s.frame}`);
        await page.click('#approve');
        await page.waitForSelector('#receipt');
        const imgs = await page.evaluate(() => [...document.querySelectorAll('#receipt img')].map(i => window.__decodeImg(i)));
        check('S2 点46凭证两张画面均为比赛帧 46', imgs.length === 2 && imgs.every(d => d.frame === 46), JSON.stringify(imgs));
        await page.click('#receipt button');
      }

      // 返回已核对点：8 与 46，均须 ≤450ms 两路齐备
      for (const p of [8, 46]) {
        const t = await clickPoint(p);
        await panelIs(page, 'front', p);
        await panelIs(page, 'side', p);
        const ms = Date.now() - t;
        waitReport[`返回点${p}两路呈现`] = ms;
        check(`S2 返回已核对点${p} ≤450ms 两路呈现`, ms <= 450, `${ms} ms`);
        const f = await page.evaluate(() => window.__panel('front'));
        const s = await page.evaluate(() => window.__panel('side'));
        check(`S2 返回点${p}画面未被污染`, f.frame === p && s.frame === p, `front=${f.frame} side=${s.frame}`);
      }

      // 流量核算：多点返回场景
      const ranges = clipRanges(readTraffic(logOffset), index);
      const files = [...ranges.front.map(r => r.file), ...ranges.side.map(r => r.file)];
      const expected = ['front-short-8-16.webm', 'front-short-64-72.webm', 'front-short-40-48.webm', 'side-short-8-16.webm', 'side-short-40-48.webm'];
      check('S2 仅按需取复核片段（返回零新请求）', JSON.stringify([...files].sort()) === JSON.stringify([...expected].sort()), files.join(', '));
      check(
        'S2 侧面在点70未取任何片段',
        !files.some(f => f.includes('side-short-64')),
        '侧面无 64-72 段请求',
      );
      logOffset = fs.statSync(LOG).size;

      // 收到但未观看：正面收到 24 帧看过 {8,10,12,46,70}；侧面收到 16 帧看过 {8,10,12,46}
      const fRecv = unionSize(ranges.front);
      const sRecv = unionSize(ranges.side);
      console.log(`INFO  多点场景：正面收 ${fRecv} 帧看 5 帧（未看 ${fRecv - 5}），侧面收 ${sRecv} 帧看 4 帧（未看 ${sRecv - 4}）`);
      await ctx.close();
    }

    // ---------- S3：连续快速换点不残留 ----------
    {
      const ctx = await browser.newContext();
      await ctx.addInitScript(DECODE_SRC);
      const page = await ctx.newPage();
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await waitSignable(page);
      // 同一事件循环内连点 46、12：46 的异步取帧不得落入 12 的视图
      await page.evaluate(() => {
        const btn = p => [...document.querySelectorAll('nav button')].find(b => b.textContent.trim() === String(p));
        btn(46).click();
        btn(12).click();
      });
      await waitSignable(page);
      await panelIs(page, 'front', 12);
      await panelIs(page, 'side', 12);
      const f = await page.evaluate(() => window.__panel('front'));
      const s = await page.evaluate(() => window.__panel('side'));
      check('S3 快速换点后当前点为 12/12，无残留画面', f.frame === 12 && s.frame === 12, `front=${f.frame} side=${s.frame}`);
      await page.click('#approve');
      await page.waitForSelector('#receipt');
      const imgs = await page.evaluate(() => [...document.querySelectorAll('#receipt img')].map(i => window.__decodeImg(i)));
      check('S3 凭证两张画面均为比赛帧 12', imgs.length === 2 && imgs.every(d => d.frame === 12), JSON.stringify(imgs));

      // ---------- S4：刷新后凭证仍可重开 ----------
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !document.querySelector('#history').disabled, null, { timeout: 6000 });
      await page.click('#history');
      await page.waitForSelector('#receipt img');
      const again = await page.evaluate(() => [...document.querySelectorAll('#receipt img')].map(i => window.__decodeImg(i)));
      check('S4 刷新后重新打开凭证，画面仍为签发时的 12/12', again.length === 2 && again.every(d => d.frame === 12), JSON.stringify(again));
      logOffset = fs.statSync(LOG).size;
      await ctx.close();
    }

    // ---------- S5：单点退出场景的流量对照 ----------
    {
      const ctx = await browser.newContext();
      await ctx.addInitScript(DECODE_SRC);
      const page = await ctx.newPage();
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await waitSignable(page);
      const ranges = clipRanges(readTraffic(logOffset), index);
      const fRecv = unionSize(ranges.front);
      const sRecv = unionSize(ranges.side);
      console.log(`INFO  单点场景：正面收 ${fRecv} 帧看 1 帧（未看 ${fRecv - 1}），侧面收 ${sRecv} 帧看 1 帧（未看 ${sRecv - 1}）`);
      check('S5 单点退出只取两路各一段 8 帧片段', fRecv === 8 && sRecv === 8, `front=${fRecv} side=${sRecv}`);
      logOffset = fs.statSync(LOG).size;
      await ctx.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\n各核对点可签发前等待 / 返回呈现耗时：');
  for (const [k, v] of Object.entries(waitReport)) console.log(`  ${k}: ${v} ms`);
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
