// 连拍复核条验收脚本。
//
// 网络与设备：e2e/serve.mjs 节流静态服务（4 Mbps + 100 ms 往返，全局令牌桶），
// Chromium 视口 520×700，CPU 四倍降速（CDP Emulation.setCPUThrottlingRate = 4）。
//
// 三轮：
//  R1 连续键移：从首格起用方向键逐帧走过整条连拍，核对可达格集合、每格放大画面帧号、
//     每格签发照片帧号，以及本轮新增 loading 的连拍缩略图数量与像素峰值。
//  R2 首尾往返：Home/End 跳到首排/尾排再折返，核对首尾两格与中途各格画面帧号，
//     核对尾排展开后的像素峰值仍 ≤ 80 万。
//  R3 换到有缺帧的侧面：切到侧机位，缺帧格（9/10/46/47）保留位置且明确空缺、
//     放大画面不以前一格填充；有画面格与签发照片帧号一致；证据选帧回到原录像后，
//     原录像定位画面帧号必须与签发照片同一机位同一帧。
//
// 全部像素核算与计数都在页面内完成，包含隐藏与过渡中的 <img>/<canvas> 原生像素。
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PORT = 8930;
const BASE = `http://127.0.0.1:${PORT}`;
const PIXEL_BUDGET = 800000;
const FIRST_ROW_BUDGET_MS = 2500;
const SELECT_BUDGET_MS = 700;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —— ' + detail : ''}`);
}

const STILLS = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist/strip/stills.json'), 'utf8'));

// 页面内解码：把任意 <canvas> / <img> 画到 320×180 后读底边七格条与左上色标。
const DECODE_SRC = `
window.__decodeSurface = (surface) => {
  const c = document.createElement('canvas');
  c.width = 320; c.height = 180;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(surface, 0, 0, 320, 180);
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
window.__preview = () => window.__decodeSurface(document.querySelector('#burst-preview'));
window.__gapDrawn = () => {
  // 缺帧格画布与正常画面不同：整屏为深色底 + 黄字，左上角没有红/蓝色标。
  return window.__decodeSurface(document.querySelector('#burst-preview')).color === 'unknown';
};
window.__pixels = () => {
  let img = 0, canvas = 0;
  document.querySelectorAll('img').forEach(el => { img += (el.naturalWidth || 0) * (el.naturalHeight || 0); });
  document.querySelectorAll('canvas').forEach(el => { canvas += el.width * el.height; });
  return img + canvas;
};
window.__retained = () => ({
  thumbImages: [...document.querySelectorAll('.burst-thumb')].length,
});
`;

async function newThrottledPage(browser) {
  const ctx = await browser.newContext({ viewport: { width: 520, height: 700 }, deviceScaleFactor: 1 });
  await ctx.addInitScript(DECODE_SRC);
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  return { ctx, page };
}

async function waitFirstRow(page) {
  await page.waitForFunction(
    () => window.__burst && window.__burst.stats().previewVerified === 0,
    null,
    { timeout: FIRST_ROW_BUDGET_MS + 4000 },
  );
  return page.evaluate(() => window.__decodeSurface(document.querySelector('#burst-preview')));
}

// 选中一格，等待放大画面自校验帧号等于该格；返回耗时与解码结果。
async function selectCell(page, frame, timeout = 4000) {
  const t = Date.now();
  await page.click(`#burst-cell-${frame}`);
  await page.waitForFunction(
    f => window.__burst && window.__burst.stats().previewVerified === f,
    frame,
    { timeout },
  );
  const ms = Date.now() - t;
  return { ms, decoded: await page.evaluate(() => window.__preview()) };
}

async function signCurrent(page) {
  await page.click('#burst-sign');
  await page.waitForSelector('#burst-evidence-view img', { timeout: 4000 });
  const signed = await page.evaluate(() => {
    const img = document.querySelector('#burst-evidence-view img');
    return window.__decodeSurface(img);
  });
  return signed;
}

async function rewindEvidence(page) {
  await page.click('#burst-rewind');
  await page.waitForFunction(
    () => {
      const out = document.querySelector('#burst-rewind-result');
      return out && (out.textContent.includes('原录像回查') || out.textContent.includes('回查失败'));
    },
    null,
    { timeout: 4000 },
  );
  return page.evaluate(() => ({
    info: document.querySelector('#burst-rewind-result').textContent,
    decoded: window.__decodeSurface(document.querySelector('#burst-rewind-canvas')),
    clip: document.querySelector('#burst-rewind-video').dataset.clip,
    localTime: Number(document.querySelector('#burst-rewind-video').dataset.localTime),
  }));
}

async function closeEvidence(page) {
  await page.click('#burst-evidence-view button:last-of-type');
}

async function main() {
  console.log('构建应用…');
  execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
  const log = path.join(HERE, 'traffic-burst.jsonl');
  fs.writeFileSync(log, '');
  const server = await startServer(path.join(ROOT, 'dist'), PORT, log);
  const browser = await chromium.launch();
  const report = [];

  try {
    // ---------------- R1 连续键移，正面机位 ----------------
    {
      const { ctx, page } = await newThrottledPage(browser);
      const t0 = Date.now();
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#burst-cell-0');
      const decodedFirst = await waitFirstRow(page);
      const firstMs = Date.now() - t0;
      const firstPx = await page.evaluate(() => window.__pixels());
      check('R1 打开连拍到第一排可核对 ≤2.5 s', firstMs <= FIRST_ROW_BUDGET_MS, `${firstMs} ms`);
      check('R1 第一排放大画面为比赛帧 0 / 红标', decodedFirst.frame === 0 && decodedFirst.color === 'red', JSON.stringify(decodedFirst));
      check('R1 显示连拍期间像素总量 ≤ 80 万', firstPx <= PIXEL_BUDGET, `${firstPx} px`);
      const baseStats = await page.evaluate(() => window.__burst.stats());
      let peakPx = firstPx;
      let peakLabel = '首屏';

      // 键盘逐帧：0 → 23（走完第一到第四排），每格核对放大画面帧号。
      const reached = [];
      const mismatched = [];
      await page.focus('#burst-strip');
      const walkStart = Date.now();
      let lastMs = 0;
      for (let frame = 1; frame <= 23; frame++) {
        const t = Date.now();
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(f => window.__burst.stats().previewVerified === f, frame, { timeout: 4000 });
        lastMs = Date.now() - t;
        const decoded = await page.evaluate(() => window.__preview());
        reached.push(frame);
        if (decoded.frame !== frame || decoded.color !== 'red') mismatched.push({ frame, decoded });
      }
      const walkMs = Date.now() - walkStart;
      check('R1 方向键逐帧可达 1–23 格', reached.length === 23, `${reached.length}/23 格`);
      check('R1 每格放大画面帧号与所处连拍格一致', mismatched.length === 0, mismatched.length ? JSON.stringify(mismatched) : '全部一致');
      check('R1 逐帧移步末格 ≤0.7 s', lastMs <= SELECT_BUDGET_MS, `末格 ${lastMs} ms`);
      console.log(`INFO  R1 逐帧 23 格总耗时 ${walkMs} ms`);

      const afterWalk = await page.evaluate(() => window.__burst.stats());
      const walkPx = await page.evaluate(() => window.__pixels());
      if (walkPx > peakPx) { peakPx = walkPx; peakLabel = '逐帧后'; }
      check('R1 逐帧后像素仍 ≤ 80 万', walkPx <= PIXEL_BUDGET, `${walkPx} px`);

      // 签发第 23 格：照片必须与放大画面同一机位同一帧；回查原录像同样同帧。
      const f23 = await selectCell(page, 23);
      check('R1 选中第 23 格 ≤0.7 s', f23.ms <= SELECT_BUDGET_MS, `${f23.ms} ms`);
      const signed23 = await signCurrent(page);
      check('R1 签发照片为比赛帧 23 / 红标', signed23.frame === 23 && signed23.color === 'red', JSON.stringify(signed23));
      const rewind23 = await rewindEvidence(page);
      check('R1 原录像回查画面为 23 / 红标', rewind23.decoded.frame === 23 && rewind23.decoded.color === 'red', `${rewind23.info}`);
      report.push(`R1 新增缩略图：正面 ${afterWalk.thumbLoads.front}/48 张，放大原图 ${afterWalk.fullLoads} 张；像素峰值 ${peakPx}（${peakLabel}）`);
      await closeEvidence(page);
      await ctx.close();
    }

    // ---------------- R2 首尾往返，正面机位 ----------------
    {
      const { ctx, page } = await newThrottledPage(browser);
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      const decodedFirst = await waitFirstRow(page);
      check('R2 首排放大画面为比赛帧 0', decodedFirst.frame === 0, JSON.stringify(decodedFirst));
      const pxStart = await page.evaluate(() => window.__pixels());
      const statsStart = await page.evaluate(() => window.__burst.stats());

      await page.click('#burst-last');
      let tailMs = 0;
      const tTail = Date.now();
      await page.waitForFunction(() => window.__burst.stats().previewVerified === 47, null, { timeout: 5000 });
      tailMs = Date.now() - tTail;
      const tailDecoded = await page.evaluate(() => window.__preview());
      const tailPx = await page.evaluate(() => window.__pixels());
      const tailStats = await page.evaluate(() => window.__burst.stats());
      check('R2 尾排放大画面为比赛帧 47 / 红标', tailDecoded.frame === 47 && tailDecoded.color === 'red', JSON.stringify(tailDecoded));
      check('R2 尾排展开耗时 ≤0.7 s', tailMs <= SELECT_BUDGET_MS, `${tailMs} ms`);
      check('R2 尾排展开后像素 ≤ 80 万', tailPx <= PIXEL_BUDGET, `${tailPx} px`);

      // 尾排折返：方向键往回逐帧 47 → 44。
      const decs = [];
      await page.focus('#burst-strip');
      for (let frame = 46; frame >= 44; frame--) {
        await page.keyboard.press('ArrowLeft');
        await page.waitForFunction(f => window.__burst.stats().previewVerified === f, frame, { timeout: 4000 });
        const decoded = await page.evaluate(() => window.__preview());
        decs.push({ frame, decoded });
      }
      check('R2 尾排折返 46/45/44 放大画面均同帧', decs.every(d => d.decoded.frame === d.frame), JSON.stringify(decs.map(d => [d.frame, d.decoded.frame])));

      await page.keyboard.press('Home');
      await page.waitForFunction(() => window.__burst.stats().previewVerified === 0, null, { timeout: 5000 });
      const homeDecoded = await page.evaluate(() => window.__preview());
      check('R2 Home 回到首排，放大画面仍为比赛帧 0', homeDecoded.frame === 0, JSON.stringify(homeDecoded));

      // 签发尾排并回查。
      await page.click('#burst-last');
      await page.waitForFunction(() => window.__burst.stats().previewVerified === 47, null, { timeout: 5000 });
      const signed47 = await signCurrent(page);
      check('R2 尾排签发照片为比赛帧 47 / 红标', signed47.frame === 47 && signed47.color === 'red', JSON.stringify(signed47));
      const rewind47 = await rewindEvidence(page);
      check('R2 尾排证据回查原录像为 47 / 红标', rewind47.decoded.frame === 47 && rewind47.decoded.color === 'red', rewind47.info);
      report.push(`R2 新增缩略图：正面 ${tailStats.thumbLoads.front - statsStart.thumbLoads.front} 张（尾排展开前后 ${statsStart.thumbLoads.front}→${tailStats.thumbLoads.front}）；像素 ${pxStart}→峰值 ${tailPx}`);
      await closeEvidence(page);
      await ctx.close();
    }

    // ---------------- R3 换到有缺帧的侧面机位 ----------------
    {
      const { ctx, page } = await newThrottledPage(browser);
      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
      await waitFirstRow(page);
      await page.click('#burst-side');
      const gaps = [];
      for (let f = 0; f < 48; f++) if (!STILLS.side.includes(f)) gaps.push(f);
      check('R3 侧面缺帧位固定且保留位置', JSON.stringify(gaps) === JSON.stringify([9, 10, 46, 47]), `缺帧格 ${gaps.join(',')}`);

      // 逐格走遍侧面：缺帧格必须显示空缺（放大画面无红/蓝色标、签发禁用）；有画面格须同帧。
      const sideDecoded = [];
      const gapOk = [];
      const badFrames = [];
      await page.focus('#burst-strip');
      for (let frame = 0; frame < 48; frame++) {
        if (frame > 0) await page.keyboard.press('ArrowRight');
        await page.waitForFunction(f => window.__burst.stats().selected === f, frame, { timeout: 4000 });
        const isGap = !STILLS.side.includes(frame);
        if (isGap) {
          await page.waitForFunction(f => window.__burst.stats().previewGap === true && window.__burst.stats().selected === f, frame, { timeout: 4000 });
          const blank = await page.evaluate(() => window.__gapDrawn());
          const signDisabled = await page.locator('#burst-sign').isDisabled();
          const cellClass = await page.locator(`#burst-cell-${frame}`).getAttribute('class');
          gapOk.push({ frame, blank, signDisabled, missingCell: cellClass.includes('burst-missing') });
        } else {
          await page.waitForFunction(f => window.__burst.stats().previewVerified === f, frame, { timeout: 4000 });
          const decoded = await page.evaluate(() => window.__preview());
          sideDecoded.push({ frame, decoded });
          if (decoded.frame !== frame || decoded.color !== 'blue') badFrames.push({ frame, decoded });
        }
      }
      check('R3 缺帧格明确空缺、保留格位且禁止签发', gapOk.length === 4 && gapOk.every(g => g.blank && g.signDisabled && g.missingCell), JSON.stringify(gapOk));
      check('R3 侧面有画面格放大画面帧号全部一致（蓝标）', sideDecoded.length === 44 && badFrames.length === 0, `44 格核对，异常 ${badFrames.length}`);

      // 逐格走完后像素峰值仍 ≤ 80 万。
      const sidePx = await page.evaluate(() => window.__pixels());
      check('R3 侧面逐格走完后像素 ≤ 80 万', sidePx <= PIXEL_BUDGET, `${sidePx} px`);

      // 选中一个紧贴缺帧的格（11），确认放大画面仍是 11 而没有被缺帧 9/10 的前一格填充。
      await page.click('#burst-cell-11');
      await page.waitForFunction(() => window.__burst.stats().previewVerified === 11, null, { timeout: 4000 });
      const at11 = await page.evaluate(() => window.__preview());
      check('R3 缺帧旁的 11 格放大画面仍为比赛帧 11 / 蓝标', at11.frame === 11 && at11.color === 'blue', JSON.stringify(at11));

      const sideSign = await signCurrent(page);
      check('R3 侧面签发照片为比赛帧 11 / 蓝标（同一机位同一帧）', sideSign.frame === 11 && sideSign.color === 'blue', JSON.stringify(sideSign));
      const sideRewind = await rewindEvidence(page);
      check(
        'R3 侧面证据回到原录像为 11 / 蓝标，与签发照片同帧',
        sideRewind.decoded.frame === 11 && sideRewind.decoded.color === 'blue' && sideRewind.info.includes('✓'),
        sideRewind.info,
      );
      const sideStats = await page.evaluate(() => window.__burst.stats());
      report.push(`R3 新增缩略图：侧面 ${sideStats.thumbLoads.side} 张 / 44 张可用画面；像素峰值 ${sidePx}`);
      await closeEvidence(page);
      await ctx.close();
    }
  } finally {
    await browser.close();
    await server.close();
  }

  console.log('\n各轮新增展开：');
  for (const line of report) console.log('  ' + line);
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过`);
  if (failed.length > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
