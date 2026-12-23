import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useI18n } from '../i18n';

export interface LightboxImage {
  src: string;
  caption?: string;
  naturalWidth?: number;
  naturalHeight?: number;
}

interface ImageLightboxProps {
  image: LightboxImage | null;
  onClose: () => void;
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

export function ImageLightbox({ image, onClose }: ImageLightboxProps) {
  const { locale } = useI18n();
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({
    w: image?.naturalWidth || 960,
    h: image?.naturalHeight || 640,
  });
  const [viewport, setViewport] = useState(() => ({
    w: window.innerWidth,
    h: window.innerHeight,
  }));

  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    originX: 0,
    originY: 0,
  });

  // 打开新图时重置缩放与平移
  useEffect(() => {
    if (!image) return;
    setScale(1);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    setNaturalSize({
      w: image.naturalWidth && image.naturalWidth > 0 ? image.naturalWidth : 960,
      h: image.naturalHeight && image.naturalHeight > 0 ? image.naturalHeight : 640,
    });
  }, [image]);

  useEffect(() => {
    if (!image) return;
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [image]);

  const clampScale = useCallback((next: number) => {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.round(next * 100) / 100));
  }, []);

  const resetView = useCallback(() => {
    setScale(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const zoomBy = useCallback(
    (delta: number) => {
      setScale((prev) => {
        const next = clampScale(prev + delta);
        if (next <= 1) setPan({ x: 0, y: 0 });
        return next;
      });
    },
    [clampScale],
  );

  useEffect(() => {
    if (!image) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomBy(0.25);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomBy(-0.25);
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [image, onClose, zoomBy, resetView]);

  useEffect(() => {
    const el = backdropRef.current;
    if (!image || !el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      setScale((prev) => {
        const next = clampScale(prev * factor);
        if (next <= 1) setPan({ x: 0, y: 0 });
        return next;
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [image, clampScale]);

  if (!image) return null;

  const isSvg =
    /\.svg(\?|$)/i.test(image.src) || image.src.startsWith('data:image/svg+xml');
  const maxW = Math.max(320, viewport.w * 0.9);
  const maxH = Math.max(240, viewport.h * 0.8);
  const baseRatio = isSvg
    ? Math.min(maxW / naturalSize.w, maxH / naturalSize.h, 2)
    : Math.min(maxW / naturalSize.w, maxH / naturalSize.h, 1);
  const displayW = Math.max(120, Math.round(naturalSize.w * baseRatio * scale));
  const displayH = Math.max(80, Math.round(naturalSize.h * baseRatio * scale));
  const canPan = scale > 1 || displayW > viewport.w - 48 || displayH > viewport.h - 120;

  const handlePointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!canPan || e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setDragging(true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
      dragRef.current.moved = true;
    }
    setPan({
      x: dragRef.current.originX + dx,
      y: dragRef.current.originY + dy,
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
  };

  const handleDoubleClickImage = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (Math.abs(scale - 1) < 0.05) {
      setScale(2);
    } else {
      resetView();
    }
  };

  return createPortal(
    <div
      ref={backdropRef}
      className="kerno-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={image.caption || (locale === 'zh' ? '图片预览' : 'Image Preview')}
      onClick={(e) => {
        if (dragRef.current.moved) {
          dragRef.current.moved = false;
          return;
        }
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="kerno-lightbox-topbar" onClick={(e) => e.stopPropagation()}>
        <div className="kerno-lightbox-caption" title={image.caption || ''}>
          {image.caption || (locale === 'zh' ? '图片预览' : 'Image Preview')}
        </div>
        <div className="kerno-lightbox-controls">
          <button
            type="button"
            className="kerno-lightbox-btn"
            onClick={() => zoomBy(-0.25)}
            disabled={scale <= MIN_SCALE}
            title={locale === 'zh' ? '缩小 (-)' : 'Zoom out (-)'}
          >
            <ZoomOut size={15} />
          </button>
          <button
            type="button"
            className="kerno-lightbox-pct"
            onClick={resetView}
            title={locale === 'zh' ? '重置为适应屏幕 (0)' : 'Reset zoom (0)'}
          >
            {Math.round(scale * 100)}%
          </button>
          <button
            type="button"
            className="kerno-lightbox-btn"
            onClick={() => zoomBy(0.25)}
            disabled={scale >= MAX_SCALE}
            title={locale === 'zh' ? '放大 (+)' : 'Zoom in (+)'}
          >
            <ZoomIn size={15} />
          </button>
          <button
            type="button"
            className="kerno-lightbox-btn"
            onClick={resetView}
            disabled={scale === 1 && pan.x === 0 && pan.y === 0}
            title={locale === 'zh' ? '重置视图 (0)' : 'Reset view (0)'}
          >
            <RotateCcw size={14} />
          </button>
          <span className="kerno-lightbox-sep" />
          <button
            type="button"
            className="kerno-lightbox-btn"
            onClick={onClose}
            title={locale === 'zh' ? '关闭 (Esc)' : 'Close (Esc)'}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div
        className="kerno-lightbox-stage"
        onClick={(e) => {
          if (dragRef.current.moved) {
            dragRef.current.moved = false;
            return;
          }
          if (e.target === e.currentTarget) {
            onClose();
          }
        }}
      >
        <img
          src={image.src}
          alt={image.caption || ''}
          draggable={false}
          className={`kerno-lightbox-img ${canPan ? (dragging ? 'dragging' : 'pannable') : ''}`}
          style={{
            width: `${displayW}px`,
            height: `${displayH}px`,
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
          }}
          onLoad={(e) => {
            const el = e.currentTarget;
            if (el.naturalWidth > 0 && el.naturalHeight > 0) {
              setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
            }
          }}
          onDoubleClick={handleDoubleClickImage}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        />
      </div>

      <div className="kerno-lightbox-hint" onClick={(e) => e.stopPropagation()}>
        {locale === 'zh'
          ? '双击放大/还原 · 滚轮缩放 · 放大后拖拽平移 · Esc 关闭'
          : 'Double-click to zoom · Scroll to zoom · Drag to pan · Esc to close'}
      </div>
    </div>,
    document.body,
  );
}
