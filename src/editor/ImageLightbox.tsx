import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useI18n } from '../i18n';

export interface LightboxImage {
  src: string;
  caption?: string;
  naturalWidth?: number;
  naturalHeight?: number;
}

interface ImageLightboxProps {
  images: LightboxImage[];
  currentIndex: number;
  onNavigate: (nextIndex: number) => void;
  onClose: () => void;
}

const MIN_SCALE = 0.25;
const MAX_SCALE = 5;

export function ImageLightbox({
  images,
  currentIndex,
  onNavigate,
  onClose,
}: ImageLightboxProps) {
  const { locale } = useI18n();
  const image = images.length > 0 && currentIndex >= 0 && currentIndex < images.length
    ? images[currentIndex]
    : null;
  const hasGallery = images.length > 1;
  const canPrev = hasGallery && currentIndex > 0;
  const canNext = hasGallery && currentIndex < images.length - 1;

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

  // 打开或切换图片时重置缩放与平移
  useEffect(() => {
    if (!image) return;
    setScale(1);
    setPan({ x: 0, y: 0 });
    setDragging(false);
    setNaturalSize({
      w: image.naturalWidth && image.naturalWidth > 0 ? image.naturalWidth : 960,
      h: image.naturalHeight && image.naturalHeight > 0 ? image.naturalHeight : 640,
    });
  }, [image?.src, currentIndex]);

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
      setScale((prev) => clampScale(prev + delta));
    },
    [clampScale],
  );

  const goPrev = useCallback(() => {
    if (canPrev) onNavigate(currentIndex - 1);
  }, [canPrev, currentIndex, onNavigate]);

  const goNext = useCallback(() => {
    if (canNext) onNavigate(currentIndex + 1);
  }, [canNext, currentIndex, onNavigate]);

  useEffect(() => {
    if (!image) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        goPrev();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        goNext();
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
  }, [image, onClose, zoomBy, resetView, goPrev, goNext]);

  useEffect(() => {
    const el = backdropRef.current;
    if (!image || !el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      setScale((prev) => clampScale(prev * factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [image, clampScale]);

  if (!image) return null;

  const isSvg =
    /\.svg(\?|$)/i.test(image.src) || image.src.startsWith('data:image/svg+xml');
  const maxW = Math.max(320, viewport.w * (hasGallery ? 0.84 : 0.9));
  const maxH = Math.max(240, viewport.h * 0.8);
  const baseRatio = isSvg
    ? Math.min(maxW / naturalSize.w, maxH / naturalSize.h, 2)
    : Math.min(maxW / naturalSize.w, maxH / naturalSize.h, 1);
  const displayW = Math.max(120, Math.round(naturalSize.w * baseRatio * scale));
  const displayH = Math.max(80, Math.round(naturalSize.h * baseRatio * scale));

  // 任意缩放比例下均可自由拖拽平移
  const handlePointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return;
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
    if (dragRef.current.moved) {
      window.setTimeout(() => {
        dragRef.current.moved = false;
      }, 0);
    }
  };

  const handleDoubleClickImage = (e: React.MouseEvent) => {
    e.stopPropagation();
    onClose();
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
        {hasGallery && (
          <span className="kerno-lightbox-counter">
            {currentIndex + 1} / {images.length}
          </span>
        )}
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

      {hasGallery && (
        <>
          <button
            type="button"
            className="kerno-lightbox-nav is-prev"
            disabled={!canPrev}
            title={locale === 'zh' ? '上一张 (←)' : 'Previous (←)'}
            aria-label={locale === 'zh' ? '上一张' : 'Previous image'}
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
          >
            <ChevronLeft size={22} />
          </button>
          <button
            type="button"
            className="kerno-lightbox-nav is-next"
            disabled={!canNext}
            title={locale === 'zh' ? '下一张 (→)' : 'Next (→)'}
            aria-label={locale === 'zh' ? '下一张' : 'Next image'}
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
          >
            <ChevronRight size={22} />
          </button>
        </>
      )}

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
        onDoubleClick={(e) => {
          if (e.target === e.currentTarget) {
            onClose();
          }
        }}
      >
        <img
          src={image.src}
          alt={image.caption || ''}
          draggable={false}
          className={`kerno-lightbox-img ${dragging ? 'dragging' : 'pannable'}`}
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
        {hasGallery
          ? locale === 'zh'
            ? '双击关闭 · 拖拽平移 · 滚轮缩放 · ← / → 切换图片 · Esc 关闭'
            : 'Double-click to close · Drag to pan · Scroll to zoom · ← / → navigate · Esc'
          : locale === 'zh'
            ? '双击关闭 · 拖拽平移 · 滚轮缩放 · Esc 关闭'
            : 'Double-click to close · Drag to pan · Scroll to zoom · Esc'}
      </div>
    </div>,
    document.body,
  );
}
