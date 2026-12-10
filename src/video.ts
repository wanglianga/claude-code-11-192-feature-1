// 双机位录像取帧核心。
//
// 设计要点（对应旧席位的缺陷修复）：
// 1. 两路录像各自有本机起点（whole 文件含引导帧，start 为负），同一“秒”不等于
//    同一比赛时点。取帧一律按片段索引里的 start 做偏移：本机时间 = (比赛帧 - 片段起点) / 24。
// 2. 只按 short 复核片段（8 帧一段）懒加载当前核对点所在的一段，绝不整段下载 whole，
//    也不预取未观看的片段；已取片段在本轮内复用。
// 3. 侧面机位提前停录（有效帧 0..count-1）。超出覆盖范围的核对点直接判“未覆盖”，
//    不用最后一帧凑对照。
// 4. 取到的画面立即读取底边七格明暗条与左上色标做自校验：帧号必须等于请求的比赛帧、
//    色标必须匹配机位，否则视为取帧失败，绝不把错画面交给签发。

export type Camera = 'front' | 'side';

export interface Clip {
  source: string;
  start: number; // 该片段本机时间 0 对应的比赛帧
  length: number; // 片段覆盖的帧数
  bytes: number;
}

export interface Track {
  leader: number;
  count: number; // 有效比赛帧数：帧号 0 .. count-1
  whole: Clip;
  block: Clip[];
  short: Clip[];
}

export type MatchIndex = Record<Camera, Track>;

export const CAMERAS: Camera[] = ['front', 'side'];

export const CAMERA_LABEL: Record<Camera, string> = {
  front: '正面机位 front（红标）',
  side: '侧面机位 side（蓝标）',
};

export type FrameResult =
  | { status: 'ok'; camera: Camera; point: number; frame: number; canvas: HTMLCanvasElement }
  | { status: 'uncovered'; camera: Camera; point: number }
  | { status: 'error'; camera: Camera; point: number; message: string };

const FRAME_W = 320;
const FRAME_H = 180;

let indexPromise: Promise<MatchIndex> | null = null;

export function loadIndex(): Promise<MatchIndex> {
  if (!indexPromise) {
    indexPromise = fetch('./match/index.json').then(res => {
      if (!res.ok) throw new Error(`index.json 加载失败：HTTP ${res.status}`);
      return res.json() as Promise<MatchIndex>;
    });
  }
  return indexPromise;
}

// ---- 片段级缓存（本轮内有效） ----

const clipCache = new Map<string, Promise<HTMLVideoElement>>();
const clipQueues = new Map<string, Promise<void>>();
const clipUrls = new Set<string>();

export function loadClip(source: string): Promise<HTMLVideoElement> {
  let cached = clipCache.get(source);
  if (!cached) {
    cached = (async () => {
      const response = await fetch('./match/' + source);
      if (!response.ok) throw new Error(`${source} 下载失败：HTTP ${response.status}`);
      const element = document.createElement('video');
      element.muted = true;
      element.preload = 'auto';
      const url = URL.createObjectURL(await response.blob());
      clipUrls.add(url);
      element.src = url;
      await new Promise<void>((resolve, reject) => {
        element.addEventListener('loadeddata', () => resolve(), { once: true });
        element.addEventListener('error', () => reject(element.error ?? new Error('视频解码失败')), { once: true });
      });
      return element;
    })();
    clipCache.set(source, cached);
    // 失败后清缓存，允许重试
    cached.catch(() => clipCache.delete(source));
  }
  return cached;
}

// ---- 画面自校验：底边七格明暗条 + 左上色标 ----

// 七格条：格 k（k=0..6）中心约在 (13+16k, 170)，亮表示比特 k 置位，解出 0..127 的帧号。
// 连拍条的缩小图同样保留这条编码（放大回 320×180 后逐格采样即可解码）。
export function decodeStripFrame(ctx: CanvasRenderingContext2D): number {
  let frame = 0;
  for (let k = 0; k < 7; k++) {
    const data = ctx.getImageData(13 + 16 * k - 2, 168, 5, 5).data;
    let sum = 0;
    const n = data.length / 4;
    for (let i = 0; i < data.length; i += 4) sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    if (sum / n > 128) frame += 1 << k;
  }
  return frame;
}

// 色标：正面红、侧面蓝，采样左上角标区域。
export function decodeLabelColor(ctx: CanvasRenderingContext2D): 'red' | 'blue' | 'unknown' {
  const data = ctx.getImageData(6, 4, 8, 8).data;
  let r = 0, b = 0;
  const n = data.length / 4;
  for (let i = 0; i < data.length; i += 4) {
    r += data[i];
    b += data[i + 2];
  }
  r /= n;
  b /= n;
  if (r > b + 40) return 'red';
  if (b > r + 40) return 'blue';
  return 'unknown';
}

export const EXPECTED_COLOR: Record<Camera, 'red' | 'blue'> = { front: 'red', side: 'blue' };

export const FPS = 24;

// 比赛帧在该机位录像中落在哪个复核片段、对应的本机时间。
// 证据回查（回到原录像）用这组信息把画面定位回实际录像。
export function clipAt(
  index: MatchIndex,
  camera: Camera,
  frame: number,
): { clip: Clip; localTime: number } | null {
  const clip = index[camera].short.find(c => frame >= c.start && frame < c.start + c.length);
  if (!clip) return null;
  return { clip, localTime: (frame - clip.start + 0.5) / FPS };
}

// ---- 对外主入口：取某个比赛帧在某机位的实际画面 ----

export async function extractFrame(index: MatchIndex, camera: Camera, point: number): Promise<FrameResult> {
  const track = index[camera];
  // 覆盖范围判定：该机位有效比赛帧为 0 .. count-1；范围外不取、不凑。
  if (!Number.isInteger(point) || point < 0 || point >= track.count) {
    return { status: 'uncovered', camera, point };
  }
  const clip = track.short.find(c => point >= c.start && point < c.start + c.length);
  if (!clip) return { status: 'uncovered', camera, point };

  let video: HTMLVideoElement;
  try {
    video = await loadClip(clip.source);
  } catch (err) {
    return { status: 'error', camera, point, message: err instanceof Error ? err.message : String(err) };
  }

  // 同一 <video> 元素的寻址必须串行，否则后一次 currentTime 会覆盖前一次。
  const seek = async (): Promise<FrameResult> => {
    try {
      // 比赛帧 point 在该片段内的本机时间；取帧中点避免边界舍入落到邻帧。
      video.currentTime = (point - clip.start + 0.5) / FPS;
      if (video.seeking) {
        await new Promise<void>(resolve => video.addEventListener('seeked', () => resolve(), { once: true }));
      }
      const canvas = document.createElement('canvas');
      canvas.width = FRAME_W;
      canvas.height = FRAME_H;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(video, 0, 0, FRAME_W, FRAME_H);
      const frame = decodeStripFrame(ctx);
      if (frame !== point) {
        return { status: 'error', camera, point, message: `画面帧号 ${frame} 与请求帧 ${point} 不符` };
      }
      if (decodeLabelColor(ctx) !== EXPECTED_COLOR[camera]) {
        return { status: 'error', camera, point, message: '画面色标与机位不符' };
      }
      return { status: 'ok', camera, point, frame, canvas };
    } catch (err) {
      return { status: 'error', camera, point, message: err instanceof Error ? err.message : String(err) };
    }
  };

  const previous = clipQueues.get(clip.source) ?? Promise.resolve();
  const task = previous.then(seek);
  clipQueues.set(clip.source, task.then(() => undefined, () => undefined));
  return task;
}

// 新一轮复核：释放本轮缓存的片段与对象 URL，保证下一轮重新核验。
export function resetClips(): void {
  clipCache.clear();
  clipQueues.clear();
  for (const url of clipUrls) URL.revokeObjectURL(url);
  clipUrls.clear();
}
