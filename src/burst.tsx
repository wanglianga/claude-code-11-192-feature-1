import { useEffect, useRef, useState } from 'react';
import {
  clipAt,
  decodeLabelColor,
  decodeStripFrame,
  EXPECTED_COLOR,
  extractFrame,
  loadIndex,
  type Camera,
} from './video';

// 冲线连拍复核条。
//
// 修复旧连拍页的三类问题：
// 1. 选中标记必须停在“被选中的那一格”本身。旧页在缺帧格里用“不大于该帧的最后一张”
//    补画面，标记与画面因此错位到同列邻帧；这里每个格子的画面只来自它自己的比赛帧，
//    缺帧格保留位置、明确显示空缺，不用前一帧/邻帧填充。
// 2. 连拍格按 6 列展开，只加载进入视口的格子（96×54 缩略图，整条约 24 万像素）；
//    隐藏和过渡中的图片同样计入像素预算，因此绝不预置整排大图。
// 3. 放大画面分两步：先用该格缩略图立即呈现同一帧，再取同一机位同一帧的 320×180 原图
//    放大并解码帧号做自校验；签发时从原录像片段重新取帧，画面帧、机位必须与放大画面一致，
//    证据保存片段名与本机时间，可“回到原录像”定位回查。

const BURST_COUNT = 48; // 连拍条展示比赛帧 0 .. 47
const COLUMNS = 6;
const PREVIEW_W = 320;
const PREVIEW_H = 180;
const FRAME_W = 320;
const FRAME_H = 180;
const CAMERA_NAME: Record<Camera, string> = { front: '正面机位', side: '侧面机位' };
const CAMERA_COLOR: Record<Camera, string> = { front: '红标', side: '蓝标' };
const STORAGE_KEY = 'finish-burst-evidence-v1';
const MAX_EVIDENCE = 6;

type StillMap = Record<Camera, number[]>;

interface BurstEvidence {
  id: string;
  camera: Camera;
  frame: number;
  image: string; // 原录像取帧的 320×180 实际像素
  clip: string; // 原录像片段文件名
  localTime: number; // 片段本机时间（秒）
  signedAt: string;
}

interface PreviewInfo {
  caption: string;
  detail: string;
  gap: boolean;
  verified: number | null;
  ok: boolean;
}

function clampFrame(frame: number): number {
  return Math.max(0, Math.min(BURST_COUNT - 1, frame));
}

function loadEvidences(): BurstEvidence[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as BurstEvidence[]) : [];
  } catch {
    return [];
  }
}

function saveEvidences(list: BurstEvidence[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_EVIDENCE)));
  } catch {
    // 存储不可用时证据仍保留在页面状态中。
  }
}

// 按画布实际尺寸换算七格条与色标的采样位置（预览按 320×180 原生尺寸绘制）。
function decodePreview(canvas: HTMLCanvasElement): { frame: number; color: 'red' | 'blue' | 'unknown' } {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const sx = canvas.width / FRAME_W;
  const sy = canvas.height / FRAME_H;
  let frame = 0;
  for (let k = 0; k < 7; k++) {
    const cx = Math.round((13 + 16 * k) * sx);
    const cy = Math.round(170 * sy);
    const data = ctx.getImageData(cx - 2, cy - 2, 5, 5).data;
    let sum = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    if (sum / n > 128) frame += 1 << k;
  }
  const x0 = Math.round(6 * sx);
  const y0 = Math.round(4 * sy);
  const w = Math.max(8, Math.round(8 * sx));
  const h = Math.max(8, Math.round(8 * sy));
  const label = ctx.getImageData(x0, y0, w, h).data;
  let r = 0;
  let b = 0;
  const n = label.length / 4;
  for (let i = 0; i < label.length; i += 4) {
    r += label[i];
    b += label[i + 2];
  }
  r /= n;
  b /= n;
  return { frame, color: r > b + 40 ? 'red' : b > r + 40 ? 'blue' : 'unknown' };
}

function drawPreview(canvas: HTMLCanvasElement, source: CanvasImageSource): void {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#0b1622';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
}

function drawGap(canvas: HTMLCanvasElement, camera: Camera, frame: number): void {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#14212f';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffd166';
  ctx.font = '600 22px system-ui, sans-serif';
  ctx.fillText(`缺帧：${CAMERA_NAME[camera]}在比赛帧 ${frame} 没有画面`, 22, 64);
  ctx.fillStyle = '#a9b7c6';
  ctx.font = '15px system-ui, sans-serif';
  ctx.fillText('该格保留原位置，并明确标出空缺；不以前一帧或邻帧填充。', 22, 96);
  ctx.fillStyle = '#4c6177';
  ctx.fillText(`连拍格 ${frame} / ${BURST_COUNT - 1}`, 22, 128);
}

export function BurstStrip() {
  const [stills, setStills] = useState<StillMap | null>(null);
  // 首屏优先：选中格的放大画面校验通过后，才放开连拍缩略图的视口加载，避免缩略图抢占链路。
  const [thumbsReady, setThumbsReady] = useState(false);
  // 选中格放大原图取帧期间暂停其它缩略图请求，把 4 Mbps 链路先给放大画面。
  const [previewLoading, setPreviewLoading] = useState(false);
  const [stillsError, setStillsError] = useState<string | null>(null);
  const [camera, setCamera] = useState<Camera>('front');
  const [selected, setSelected] = useState(0);
  const [loadVersion, setLoadVersion] = useState(0);
  const [previewInfo, setPreviewInfo] = useState<PreviewInfo>({
    caption: '连拍条',
    detail: '载入连拍数据…',
    gap: false,
    verified: null,
    ok: false,
  });
  const [signing, setSigning] = useState(false);
  const [signError, setSignError] = useState<string | null>(null);
  const [evidences, setEvidences] = useState<BurstEvidence[]>(loadEvidences);
  const [openEvidenceId, setOpenEvidenceId] = useState<string | null>(null);
  const [rewindInfo, setRewindInfo] = useState<string | null>(null);
  const [rewinding, setRewinding] = useState(false);

  const cameraRef = useRef<Camera>('front');
  const stillsRef = useRef<StillMap | null>(null);
  const thumbsReadyRef = useRef(false);
  const previewLoadingRef = useRef(false);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const previewRef = useRef<HTMLCanvasElement | null>(null);
  const rewindRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cellRefs = useRef(new Map<number, HTMLButtonElement>());
  const loadedRef = useRef<Record<Camera, Set<number>>>({ front: new Set(), side: new Set() });
  const selectedRef = useRef(0);
  const previewSeq = useRef(0);
  const fullDrawnSeq = useRef(-1);
  const fullCache = useRef(new Map<string, { image: HTMLImageElement; url: string }>());
  const statsRef = useRef({ thumbLoads: { front: 0, side: 0 }, fullLoads: 0, previewDraws: 0 });
  const videoUrlRef = useRef<string | null>(null);

  // ---- 连拍数据（两机位各自的可用比赛帧；缺帧位置不动） ----
  useEffect(() => {
    let alive = true;
    fetch('./strip/stills.json')
      .then(res => {
        if (!res.ok) throw new Error(`stills.json 加载失败：HTTP ${res.status}`);
        return res.json() as Promise<StillMap>;
      })
      .then(data => {
        if (alive) setStills(data);
      })
      .catch(err => {
        if (alive) setStillsError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      alive = false;
    };
  }, []);

  // ---- 缩略图队列：视口内的格子按“离选中格由近到远”入队，最多 3 个请求在途；
  //      选中格放大原图取帧期间队列暂停，把链路让给放大画面；每个 96×54 缩略图整张保留
  //      （约 5k 像素），不预置大图，隐藏与过渡中的图片同样计入像素预算。 ----
  const queueRef = useRef({ visible: new Set<number>(), inflight: new Set<string>(), busy: 0 });

  // 队列泵：从可见且未加载的格子中，优先离选中格最近的，最多 3 个请求在途。
  // pumpRef 始终保存最新闭包，选中/加载/暂停状态变化时可直接调用，不必重建观察器。
  const pumpRef = useRef<() => void>(() => {});
  pumpRef.current = () => {
    if (!stillsRef.current || !thumbsReadyRef.current || previewLoadingRef.current) return;
    const q = queueRef.current;
    const cam = cameraRef.current;
    const available = stillsRef.current[cam] ?? [];
    while (q.busy < 3) {
      const pending = [...q.visible].filter(
        frame =>
          available.includes(frame) &&
          !loadedRef.current[cam].has(frame) &&
          !q.inflight.has(`${cam}:${frame}`),
      );
      if (pending.length === 0) return;
      const selectedNow = selectedRef.current;
      pending.sort((a, b) => Math.abs(a - selectedNow) - Math.abs(b - selectedNow));
      const frame = pending[0];
      q.visible.delete(frame);
      q.inflight.add(`${cam}:${frame}`);
      q.busy += 1;
      statsRef.current.thumbLoads[cam] += 1;
      const img = new Image();
      img.onload = img.onerror = () => {
        q.busy = Math.max(0, q.busy - 1);
        q.inflight.delete(`${cam}:${frame}`);
        if (img.naturalWidth > 0) {
          loadedRef.current[cam].add(frame);
          setLoadVersion(v => v + 1);
        }
        pumpRef.current();
      };
      img.src = `./strip/${cam}-${frame}-96.png`;
    }
  };

  // 视口观察器：进入视口入队、离开出队；只建一次，机位/数据变化由下一个 effect 重新同步。
  useEffect(() => {
    const root = stripRef.current;
    if (!root) return;
    const queue = queueRef.current;
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const frame = Number((entry.target as HTMLElement).dataset.frame);
          if (entry.isIntersecting) queue.visible.add(frame);
          else queue.visible.delete(frame);
        }
        pumpRef.current();
      },
      { root, rootMargin: '0px', threshold: 0 },
    );
    for (const element of cellRefs.current.values()) observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 换机位或连拍数据就绪后，清空可见集合并重新观察全部格子。
  useEffect(() => {
    if (!stills) return;
    queueRef.current.visible.clear();
    const root = stripRef.current;
    if (!root) return;
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          const frame = Number((entry.target as HTMLElement).dataset.frame);
          if (entry.isIntersecting) queueRef.current.visible.add(frame);
          else queueRef.current.visible.delete(frame);
        }
        pumpRef.current();
      },
      { root, rootMargin: '0px', threshold: 0 },
    );
    for (const element of cellRefs.current.values()) observer.observe(element);
    return () => observer.disconnect();
  }, [stills, camera]);

  // ---- 选中变化：缺帧格保持空缺；有画面格先呈现本格缩略图，再放大原图并自校验 ----
  useEffect(() => {
    cameraRef.current = camera;
  }, [camera]);

  useEffect(() => {
    stillsRef.current = stills;
  }, [stills]);

  useEffect(() => {
    thumbsReadyRef.current = thumbsReady;
    pumpRef.current();
  }, [thumbsReady]);

  useEffect(() => {
    previewLoadingRef.current = previewLoading;
    pumpRef.current();
  }, [previewLoading]);

  useEffect(() => {
    selectedRef.current = selected;
    pumpRef.current();
  }, [selected]);

  useEffect(() => {
    if (!stills) return;
    const frame = selected;
    const seq = ++previewSeq.current;
    fullDrawnSeq.current = -1;
    const canvas = previewRef.current;
    if (!canvas) return;

    setPreviewLoading(!fullCache.current.has(`${camera}:${frame}`));
    // 选中即刻清屏：放大画面要么是本格缩略图，要么是本格原图，绝不残留上一格的画面。
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#0b1622';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    const missing = !(stills[camera] ?? []).includes(frame);
    if (missing) {
      setPreviewLoading(false);
      drawGap(canvas, camera, frame);
      setPreviewInfo({
        caption: `${CAMERA_NAME[camera]} · 比赛帧 ${frame}`,
        detail: '该格无画面（缺帧），不以前一格填充',
        gap: true,
        verified: null,
        ok: false,
      });
      return;
    }

    setPreviewInfo(current =>
      current.gap || current.caption !== `${CAMERA_NAME[camera]} · 比赛帧 ${frame}`
        ? { caption: `${CAMERA_NAME[camera]} · 比赛帧 ${frame}`, detail: '取放大画面…', gap: false, verified: null, ok: false }
        : current,
    );

    // 已加载的本格缩略图可以立即给出同一帧的放大预览；原图随后覆盖。
    const thumb = document.querySelector<HTMLImageElement>(`#burst-img-${camera}-${frame}`);
    if (thumb && thumb.complete && thumb.naturalWidth > 0) {
      drawPreview(canvas, thumb);
      const decoded = decodePreview(canvas);
      if (decoded.frame === frame && decoded.color === EXPECTED_COLOR[camera]) {
        setPreviewInfo({
          caption: `${CAMERA_NAME[camera]} · 比赛帧 ${frame}`,
          detail: `放大画面帧 ${decoded.frame} ✓（缩略图预览，原图放大中）`,
          gap: false,
          verified: decoded.frame,
          ok: true,
        });
      }
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void (async () => {
        const key = `${camera}:${frame}`;
        try {
          let cached = fullCache.current.get(key);

          if (!cached) {
            const response = await fetch(`./strip/${camera}-${frame}.png`, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const blob = await response.blob();
            if (controller.signal.aborted) return;
            const url = URL.createObjectURL(blob);
            const created = new Image();
            created.src = url;
            await created.decode();
            if (fullCache.current.size >= 2) {
              const oldestKey = fullCache.current.keys().next().value;
              if (typeof oldestKey === 'string') {
                const evicted = fullCache.current.get(oldestKey);
                if (evicted) URL.revokeObjectURL(evicted.url);
                fullCache.current.delete(oldestKey);
              }
            }
            cached = { image: created, url };
            fullCache.current.set(key, cached);
            statsRef.current.fullLoads += 1;
          }
          if (previewSeq.current !== seq || controller.signal.aborted) return;
          const current = previewRef.current;
          if (!current) return;
          drawPreview(current, cached.image);
          const decoded = decodePreview(current);
          fullDrawnSeq.current = seq;
          statsRef.current.previewDraws += 1;
          const frameOk = decoded.frame === frame;
          const colorOk = decoded.color === EXPECTED_COLOR[camera];
          setPreviewInfo({
            caption: `${CAMERA_NAME[camera]} · 比赛帧 ${frame}（${CAMERA_COLOR[camera]}）`,
            detail: frameOk && colorOk
              ? `放大画面帧 ${decoded.frame} ✓ 已校验`
              : `放大画面帧 ${decoded.frame} 与所选帧/色标不符`,
            gap: false,
            verified: frameOk && colorOk ? decoded.frame : null,
            ok: frameOk && colorOk,
          });
          if (frameOk && colorOk) setThumbsReady(true);
          setPreviewLoading(false);
        } catch (err) {
          setPreviewLoading(false);
          if (controller.signal.aborted || previewSeq.current !== seq) return;
          setPreviewInfo({
            caption: `${CAMERA_NAME[camera]} · 比赛帧 ${frame}`,
            detail: `放大画面加载失败：${err instanceof Error ? err.message : String(err)}`,
            gap: false,
            verified: null,
            ok: false,
          });
        }
      })();
    }, 35);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [stills, camera, selected]);

  // 缩略图晚于选中到达时补一次预览（原图已画就不再降级）。
  useEffect(() => {
    if (!stills || loadVersion === 0) return;
    if (fullDrawnSeq.current === previewSeq.current) return;
    if (!(stills[camera] ?? []).includes(selected)) return;
    const canvas = previewRef.current;
    const thumb = document.querySelector<HTMLImageElement>(`#burst-img-${camera}-${selected}`);
    if (!canvas || !thumb || !thumb.complete || thumb.naturalWidth === 0) return;
    drawPreview(canvas, thumb);
    const decoded = decodePreview(canvas);
    if (decoded.frame === selected && decoded.color === EXPECTED_COLOR[camera]) {
      setPreviewInfo(current =>
        current.gap
          ? current
          : {
              caption: `${CAMERA_NAME[camera]} · 比赛帧 ${selected}`,
              detail: `放大画面帧 ${decoded.frame} ✓（缩略图预览，原图放大中）`,
              gap: false,
              verified: decoded.frame,
              ok: true,
            },
      );
    }
  }, [loadVersion, stills, camera, selected]);

  // ---- 选中格滚动到可见位置；标记只跟随 selected，不随滚动改变 ----
  useEffect(() => {
    const element = cellRefs.current.get(selected);
    element?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected, camera]);

  // ---- 键盘连续移步：同一排左右逐帧，上下换排，Home/End 首尾往返 ----
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement | null;
      if (target?.tagName === 'VIDEO') return; // 让原录像控件自己处理方向键
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (target?.closest('nav')) return; // 核对点导航聚焦时方向键留给导航
      let delta = 0;
      if (event.key === 'ArrowRight') delta = 1;
      else if (event.key === 'ArrowLeft') delta = -1;
      else if (event.key === 'ArrowDown') delta = COLUMNS;
      else if (event.key === 'ArrowUp') delta = -COLUMNS;
      else if (event.key === 'End') delta = BURST_COUNT;
      else if (event.key === 'Home') delta = -BURST_COUNT;
      else return;
      event.preventDefault();
      setSelected(current => (delta === BURST_COUNT ? BURST_COUNT - 1 : delta === -BURST_COUNT ? 0 : clampFrame(current + delta)));
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // 对外观测：连拍统计与像素核算（含隐藏元素）。
  useEffect(() => {
    const surface = {
      stats: () => ({
        camera,
        selected,
        thumbLoads: { ...statsRef.current.thumbLoads },
        fullLoads: statsRef.current.fullLoads,
        previewDraws: statsRef.current.previewDraws,
        previewVerified: previewInfo.verified,
        previewGap: previewInfo.gap,
      }),
      pixels: () => {
        let imgPixels = 0;
        let canvasPixels = 0;
        document.querySelectorAll('img').forEach(img => {
          imgPixels += (img.naturalWidth || 0) * (img.naturalHeight || 0);
        });
        document.querySelectorAll('canvas').forEach(canvas => {
          canvasPixels += canvas.width * canvas.height;
        });
        return { total: imgPixels + canvasPixels, imgPixels, canvasPixels };
      },
      retained: () => ({ thumbs: { front: loadedRef.current.front.size, side: loadedRef.current.side.size }, fullCache: fullCache.current.size }),
    };
    (window as unknown as Record<string, unknown>).__burst = surface;
  }, [camera, selected, previewInfo.verified, previewInfo.gap]);

  // 对外观测：连拍条当前选中的机位与比赛帧，供复核席一键“在连拍条中核对这一帧”。
  useEffect(() => {
    const win = window as unknown as Record<string, unknown>;
    win.__burstSelection = { camera, frame: selected };
    win.__burstSelect = (cam: Camera, frame: number) => {
      setSignError(null);
      setCamera(cam);
      setSelected(clampFrame(frame));
    };
  }, [camera, selected]);

  function selectFrame(frame: number): void {
    setSignError(null);
    setSelected(clampFrame(frame));
  }

  function switchCamera(next: Camera): void {
    setSignError(null);
    setCamera(next);
  }

  function jump(toStart: boolean): void {
    setSelected(toStart ? 0 : BURST_COUNT - 1);
    const container = stripRef.current;
    if (container) container.scrollTop = toStart ? 0 : container.scrollHeight;
  }

  // ---- 签发：从原录像片段取同一机位同一帧，校验后保存证据选帧 ----
  async function signSelected(): Promise<void> {
    setSignError(null);
    if (previewInfo.gap || previewInfo.verified !== selected) {
      setSignError('放大画面尚未通过同帧校验，不能签发');
      return;
    }
    setSigning(true);
    try {
      const index = await loadIndex();
      const result = await extractFrame(index, camera, selected);
      if (result.status === 'uncovered') throw new Error('该机位录像未覆盖此比赛帧');
      if (result.status === 'error') throw new Error(result.message);
      if (result.camera !== camera || result.frame !== selected) {
        throw new Error(`原录像取帧为 ${result.camera}/${result.frame}，与放大画面的 ${camera}/${selected} 不一致`);
      }
      const location = clipAt(index, camera, selected);
      if (!location) throw new Error('找不到该帧对应的原录像片段');
      const evidence: BurstEvidence = {
        id: `e-${camera}-${selected}-${Date.now()}`,
        camera,
        frame: selected,
        image: result.canvas.toDataURL('image/png'),
        clip: location.clip.source,
        localTime: location.localTime,
        signedAt: new Date().toISOString(),
      };
      const next = [evidence, ...evidences].slice(0, MAX_EVIDENCE);
      setEvidences(next);
      saveEvidences(next);
      setOpenEvidenceId(evidence.id);
      setRewindInfo(null);
    } catch (err) {
      setSignError(err instanceof Error ? err.message : String(err));
    } finally {
      setSigning(false);
    }
  }

  // ---- 回到原录像：载入证据所在片段，定位到同一本机时间并回查帧号 ----
  async function rewindToRecording(evidence: BurstEvidence): Promise<void> {
    setRewinding(true);
    setRewindInfo('载入原录像片段…');
    try {
      const response = await fetch(`./match/${evidence.clip}`);
      if (!response.ok) throw new Error(`原录像片段加载失败：HTTP ${response.status}`);
      const blob = await response.blob();
      const video = videoRef.current;
      const canvas = rewindRef.current;
      if (!video || !canvas) throw new Error('回查控件未就绪');
      if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
      const url = URL.createObjectURL(blob);
      videoUrlRef.current = url;
      video.src = url;
      await new Promise<void>((resolve, reject) => {
        video.addEventListener('loadeddata', () => resolve(), { once: true });
        video.addEventListener('error', () => reject(video.error ?? new Error('原录像解码失败')), { once: true });
      });
      video.pause();
      video.currentTime = evidence.localTime;
      if (video.seeking) {
        await new Promise<void>(resolve => video.addEventListener('seeked', () => resolve(), { once: true }));
      }
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const frame = decodeStripFrame(ctx);
      const color = decodeLabelColor(ctx);
      const expectedColor = EXPECTED_COLOR[evidence.camera];
      const ok = frame === evidence.frame && color === expectedColor;
      setRewindInfo(
        ok
          ? `原录像回查：比赛帧 ${frame} ✓（${evidence.clip} @ ${evidence.localTime.toFixed(3)} s，与签发照片同一机位同一帧）`
          : `原录像回查：帧 ${frame} / ${color}，与证据 ${evidence.frame} / ${expectedColor} 不符`,
      );
    } catch (err) {
      setRewindInfo(`原录像回查失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRewinding(false);
    }
  }

  const openEvidence = evidences.find(item => item.id === openEvidenceId) ?? null;
  const availableFrames = stills?.[camera] ?? [];
  const filled = loadedRef.current[camera];

  return (
    <section className="burst-section" aria-label="冲线连拍复核条">
      <h2>
        冲线连拍复核条 <small>比赛帧 0–47 · 6 列 · 方向键逐帧、Home/End 首尾</small>
      </h2>
      {stillsError && <p role="alert">连拍数据加载失败：{stillsError}</p>}
      <div className="burst-toolbar">
        <button id="burst-front" type="button" className={camera === 'front' ? 'current' : ''} aria-pressed={camera === 'front'} onClick={() => switchCamera('front')}>
          正面机位（红标）
        </button>
        <button id="burst-side" type="button" className={camera === 'side' ? 'current' : ''} aria-pressed={camera === 'side'} onClick={() => switchCamera('side')}>
          侧面机位（蓝标）
        </button>
        <button id="burst-first" type="button" onClick={() => jump(true)}>
          首排
        </button>
        <button id="burst-last" type="button" onClick={() => jump(false)}>
          尾排
        </button>
        <span className="burst-position" role="status">
          已选比赛帧 <strong>{selected}</strong>（第 {Math.floor(selected / COLUMNS) + 1} 排第 {(selected % COLUMNS) + 1} 格）
        </span>
      </div>
      <div
        id="burst-strip"
        className="burst-grid"
        role="listbox"
        aria-label="比赛帧连拍格（←/→ 逐帧，↑/↓ 换排，Home/End 首尾）"
        aria-activedescendant={`burst-cell-${selected}`}
        data-camera={camera}
        tabIndex={0}
        ref={stripRef}
      >
        {Array.from({ length: BURST_COUNT }, (_, frame) => {
          const available = availableFrames.includes(frame);
          const loaded = available && filled.has(frame);
          return (
            <button
              key={frame}
              id={`burst-cell-${frame}`}
              type="button"
              role="option"
              aria-selected={frame === selected}
              data-frame={frame}
              data-camera={camera}
              data-available={available ? 'true' : 'false'}
              className={`burst-cell${frame === selected ? ' chosen' : ''}${available ? '' : ' burst-missing'}`}
              ref={element => {
                if (element) cellRefs.current.set(frame, element);
                else cellRefs.current.delete(frame);
              }}
              onClick={() => selectFrame(frame)}
            >
              {available ? (
                loaded ? (
                  <img
                    id={`burst-img-${camera}-${frame}`}
                    className="burst-thumb"
                    src={`./strip/${camera}-${frame}-96.png`}
                    width={96}
                    height={54}
                    alt={`${CAMERA_NAME[camera]} 比赛帧 ${frame} 缩略图`}
                    draggable={false}
                  />
                ) : (
                  <span className="burst-slot" aria-hidden="true" />
                )
              ) : (
                <span className="burst-gap">缺帧</span>
              )}
              <span className="burst-frame-number">{frame}</span>
            </button>
          );
        })}
      </div>
      <div className="burst-preview-panel">
        <canvas ref={previewRef} id="burst-preview" width={PREVIEW_W} height={PREVIEW_H} aria-label="选中格的放大画面" />
        <div className="burst-preview-text">
          <output id="burst-caption">{previewInfo.caption}</output>
          <output id="burst-verified" role="status" className={previewInfo.ok ? 'verified' : previewInfo.gap ? 'gap' : ''}>
            {previewInfo.detail}
          </output>
          <button id="burst-sign" type="button" disabled={signing || previewInfo.gap || previewInfo.verified !== selected} onClick={() => void signSelected()}>
            {signing ? '从原录像取帧…' : '签发选中照片（证据选帧）'}
          </button>
          <span className="burst-hint">签发照片取自原录像同一机位同一帧，并保存片段位置供回查。</span>
          {signError && <output id="burst-sign-error" className="burst-error" role="alert">{signError}</output>}
        </div>
      </div>

      {evidences.length > 0 && (
        <section className="burst-evidence-list" aria-label="连拍证据选帧">
          <h3>已签证据选帧（{evidences.length}）</h3>
          <ul>
            {evidences.map(item => (
              <li key={item.id}>
                <button type="button" className="burst-open-evidence" onClick={() => { setOpenEvidenceId(item.id); setRewindInfo(null); }}>
                  打开证据
                </button>{' '}
                {CAMERA_NAME[item.camera]} · 比赛帧 {item.frame} · {item.clip} @ {item.localTime.toFixed(3)} s ·{' '}
                {new Date(item.signedAt).toLocaleString()}
              </li>
            ))}
          </ul>
        </section>
      )}

      {openEvidence && (
        <section id="burst-evidence-view" aria-label="证据选帧回查">
          <h3>
            证据选帧：{CAMERA_NAME[openEvidence.camera]} · 比赛帧 {openEvidence.frame}
            <small>（签发照片与放大画面同一机位同一帧）</small>
          </h3>
          <div className="burst-evidence-body">
            <img src={openEvidence.image} width={FRAME_W} height={FRAME_H} alt={`${CAMERA_NAME[openEvidence.camera]} 比赛帧 ${openEvidence.frame} 证据照片`} />
            <div className="burst-rewind">
              <button type="button" id="burst-rewind" disabled={rewinding} onClick={() => void rewindToRecording(openEvidence)}>
                回到原录像
              </button>
              <video ref={videoRef} id="burst-rewind-video" width={FRAME_W} height={FRAME_H} controls muted playsInline data-clip={openEvidence.clip} data-frame={openEvidence.frame} data-local-time={openEvidence.localTime} />
              <canvas ref={rewindRef} id="burst-rewind-canvas" width={FRAME_W} height={FRAME_H} aria-label="原录像回查画面" />
              <output id="burst-rewind-result" role="status">{rewindInfo ?? `原录像片段 ${openEvidence.clip} · 本机时间 ${openEvidence.localTime.toFixed(3)} s`}</output>
            </div>
          </div>
          <button type="button" onClick={() => setOpenEvidenceId(null)}>关闭证据</button>
        </section>
      )}
    </section>
  );
}
