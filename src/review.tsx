import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  CAMERAS,
  CAMERA_LABEL,
  extractFrame,
  loadIndex,
  type Camera,
  type FrameResult,
  type MatchIndex,
} from './video';

// 签发凭证：必须能重新打开签发时的两张实际画面，因此直接保存当时的像素（dataURL），
// 同时记录比赛帧、机位、自校验帧号与签发时间。
export interface ReceiptImage {
  camera: Camera;
  frame: number;
  image: string; // dataURL，签发时刻的实际画面
}

export interface Receipt {
  id: string;
  point: number;
  round: number;
  signedAt: string;
  images: ReceiptImage[];
}

interface ReviewProps {
  point: number;
  round: number;
  frameCache: MutableRefObject<Map<string, FrameResult>>;
  onSign: (receipt: Receipt) => void;
}

export function Review({ point, round, frameCache, onSign }: ReviewProps) {
  const canvases = useRef<Partial<Record<Camera, HTMLCanvasElement | null>>>({});
  const [view, setView] = useState<Partial<Record<Camera, FrameResult>>>({});
  const [index, setIndex] = useState<MatchIndex | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  // 换点/换轮令牌：只允许最新一次请求的结果进入当前视图，杜绝把刚离开的画面留在当前点。
  const token = useRef(0);

  useEffect(() => {
    let alive = true;
    loadIndex()
      .then(loaded => alive && setIndex(loaded))
      .catch(err => alive && setIndexError(err instanceof Error ? err.message : String(err)));
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!index) return;
    const my = ++token.current;
    setView({});
    for (const camera of CAMERAS) {
      const key = `${round}:${camera}:${point}`;
      const hit = frameCache.current.get(key);
      if (hit) {
        // 本轮已核对过：同步呈现，保证返回后立即可见。
        setView(current => (token.current === my ? { ...current, [camera]: hit } : current));
        continue;
      }
      extractFrame(index, camera, point).then(result => {
        frameCache.current.set(key, result);
        if (token.current === my) setView(current => ({ ...current, [camera]: result }));
      });
    }
  }, [index, point, round, retryNonce, frameCache]);

  useEffect(() => {
    for (const camera of CAMERAS) {
      const canvas = canvases.current[camera];
      const ctx = canvas?.getContext('2d');
      if (!canvas || !ctx) continue;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const result = view[camera];
      if (result?.status === 'ok') ctx.drawImage(result.canvas, 0, 0);
    }
  }, [view]);

  const front = view.front;
  const side = view.side;
  // 签发门槛：两路都必须已取到“本核对点”的实际画面且自校验通过。
  // 缺任一路只能单看，不能签成双机位复核。
  const canSign = front?.status === 'ok' && side?.status === 'ok';

  function sign() {
    if (!canSign) return;
    const ok = [front, side].filter((r): r is Extract<FrameResult, { status: 'ok' }> => r?.status === 'ok');
    onSign({
      id: `r${round}-p${point}-${Date.now()}`,
      point,
      round,
      signedAt: new Date().toISOString(),
      images: ok.map(r => ({ camera: r.camera, frame: r.frame, image: r.canvas.toDataURL('image/png') })),
    });
  }

  function retry(camera: Camera) {
    frameCache.current.delete(`${round}:${camera}:${point}`);
    setRetryNonce(n => n + 1);
  }

  // 证据选帧的入口：把复核席当前核对点带到连拍条，在连拍条内逐帧移步、放大核实并签发。
  function openInStrip(camera: Camera) {
    const surface = (window as unknown as { __burstSelect?: (cam: Camera, frame: number) => void }).__burstSelect;
    if (!surface) return;
    surface(camera, point);
    document.getElementById('burst-strip')?.scrollIntoView({ block: 'start' });
    document.getElementById('burst-strip')?.focus();
  }

  return (
    <section aria-label="复核画面">
      <output id="point">
        当前比赛帧 {point}（第 {(point / 24).toFixed(2)} 秒，24 帧/秒）· 第 {round} 轮复核
      </output>
      {indexError && <p role="alert">录像索引加载失败：{indexError}</p>}
      <div className="panels">
        {CAMERAS.map(camera => {
          const result = view[camera];
          return (
            <figure key={camera} data-camera={camera}>
              <canvas
                width={320}
                height={180}
                ref={el => {
                  canvases.current[camera] = el;
                }}
              />
              <figcaption>
                <strong>{CAMERA_LABEL[camera]}</strong>{' '}
                {!result && '取帧中…'}
                {result?.status === 'ok' && `比赛帧 ${result.frame} ✓ 已校验`}
                {result?.status === 'uncovered' && '该机位未覆盖此时点'}
                {result?.status === 'error' && (
                  <>
                    取帧失败：{result.message}{' '}
                    <button type="button" onClick={() => retry(camera)}>
                      重试
                    </button>
                  </>
                )}
                {result?.status === 'ok' && (
                  <>
                    {' '}
                    <button type="button" className="open-in-strip" onClick={() => openInStrip(camera)}>
                      在连拍条中核对这一帧
                    </button>
                  </>
                )}
              </figcaption>
            </figure>
          );
        })}
      </div>
      <button id="approve" type="button" disabled={!canSign} onClick={sign}>
        签发双机位复核凭证
      </button>
      {!canSign && (
        <span className="hint" role="status">
          {front?.status === 'uncovered' || side?.status === 'uncovered'
            ? '缺一路画面，仅可单路查看，不能签成双机位复核'
            : '等待两路画面齐备且校验通过后可签发'}
        </span>
      )}
    </section>
  );
}

export function ReceiptView({ receipt, onClose }: { receipt: Receipt; onClose: () => void }) {
  return (
    <section id="receipt" aria-label="复核凭证">
      <h2>
        凭证 {receipt.point}
        <small>
          （比赛帧 {receipt.point} · 第 {receipt.round} 轮复核 · 签发于 {new Date(receipt.signedAt).toLocaleString()}）
        </small>
      </h2>
      <div className="panels">
        {receipt.images.map(row => (
          <figure key={row.camera}>
            <img src={row.image} alt={`${row.camera} ${row.frame}`} width={320} height={180} />
            <figcaption>
              {CAMERA_LABEL[row.camera]} · 比赛帧 {row.frame}
            </figcaption>
          </figure>
        ))}
      </div>
      <button type="button" onClick={onClose}>
        关闭凭证
      </button>
    </section>
  );
}
