import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Download, X, ZoomIn, ZoomOut } from "lucide-react";
import type { GallerySlide } from "@/lib/ops/inspection-photos";
import { cn } from "@/lib/utils";

/**
 * Pre-inspection photos, one at a time, full screen (Chuy, 12/3: a tech on a phone looks over what the site needs).
 * Swipe or use the arrows to move through them; double-tap (or the zoom button) to look closer, then drag to pan.
 * Each photo says which machine and check it is for, Pass or Fail, and the notes. Close with Close, Esc or Back.
 */
export function PhotoGallery({ slides, index, onIndex, onClose }: { slides: readonly GallerySlide[]; index: number | null; onIndex: (i: number) => void; onClose: () => void }) {
  const open = index != null && slides.length > 0;
  const i = open ? Math.min(Math.max(index, 0), slides.length - 1) : 0;
  const slide = open ? slides[i]! : null;
  const [zoomed, setZoomed] = useState(false);
  const touch = useRef<{ x: number; y: number; t: number; fingers: number } | null>(null);
  const lastTap = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);

  // A new photo starts fitted to the screen.
  useEffect(() => setZoomed(false), [i, open]);

  const go = (d: number) => {
    if (!open || slides.length < 2) return;
    onIndex((i + d + slides.length) % slides.length);
  };

  function toggleZoom(at?: { x: number; y: number }) {
    setZoomed((z) => {
      const next = !z;
      // Zooming in: bring the spot that was tapped to the middle once the bigger picture is laid out.
      if (next && at) {
        requestAnimationFrame(() => {
          const el = scroller.current;
          if (!el) return;
          const r = el.getBoundingClientRect();
          const fx = (at.x - r.left) / r.width;
          const fy = (at.y - r.top) / r.height;
          el.scrollLeft = fx * el.scrollWidth - el.clientWidth / 2;
          el.scrollTop = fy * el.scrollHeight - el.clientHeight / 2;
        });
      }
      return next;
    });
  }

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[80] bg-black/90" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-[90] flex flex-col bg-black text-white focus:outline-none"
          data-testid="photo-gallery"
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") go(1);
            else if (e.key === "ArrowLeft") go(-1);
          }}
        >
          <DialogPrimitive.Title className="sr-only">{slide ? `${slide.machine}: ${slide.check}` : "Photos"}</DialogPrimitive.Title>
          {slide ? (
            <>
              <div className="flex items-center gap-2 px-3 pt-[max(0.75rem,env(safe-area-inset-top))] pb-2">
                <p className="min-w-0 flex-1 text-sm" data-testid="photo-gallery-counter">
                  {i + 1} of {slides.length}
                </p>
                <button
                  type="button"
                  className="grid size-11 place-items-center rounded-full bg-white/10 hover:bg-white/20"
                  aria-label={zoomed ? "Fit to screen" : "Zoom in"}
                  onClick={() => toggleZoom()}
                  data-testid="photo-gallery-zoom"
                >
                  {zoomed ? <ZoomOut className="size-5" /> : <ZoomIn className="size-5" />}
                </button>
                <a
                  href={slide.src}
                  download={slide.download}
                  className="grid size-11 place-items-center rounded-full bg-white/10 hover:bg-white/20"
                  aria-label="Download photo"
                  data-testid="photo-gallery-download"
                >
                  <Download className="size-5" />
                </a>
                <DialogPrimitive.Close className="inline-flex h-11 items-center gap-1.5 rounded-full bg-white px-4 text-sm font-medium text-black" data-testid="photo-gallery-close">
                  <X className="size-4" /> Close
                </DialogPrimitive.Close>
              </div>
              <div
                ref={scroller}
                className={cn("relative min-h-0 flex-1", zoomed ? "overflow-auto" : "flex items-center justify-center overflow-hidden px-2")}
                style={{ touchAction: zoomed ? "pan-x pan-y" : "pan-y" }}
                data-testid="photo-gallery-stage"
                data-zoomed={zoomed ? "true" : "false"}
                onTouchStart={(e) => {
                  const t = e.touches[0];
                  touch.current = t ? { x: t.clientX, y: t.clientY, t: Date.now(), fingers: e.touches.length } : null;
                }}
                onTouchEnd={(e) => {
                  const start = touch.current;
                  touch.current = null;
                  const t = e.changedTouches[0];
                  if (!start || !t || start.fingers > 1) return;
                  const dx = t.clientX - start.x;
                  const dy = t.clientY - start.y;
                  // A swipe across moves to the next or last photo (not while zoomed: then a drag pans).
                  if (!zoomed && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
                    go(dx < 0 ? 1 : -1);
                    lastTap.current = 0;
                    return;
                  }
                  // A double tap zooms in on that spot, or back out.
                  if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
                    const now = Date.now();
                    if (now - lastTap.current < 320) {
                      lastTap.current = 0;
                      e.preventDefault();
                      toggleZoom({ x: t.clientX, y: t.clientY });
                    } else lastTap.current = now;
                  }
                }}
                onDoubleClick={(e) => toggleZoom({ x: e.clientX, y: e.clientY })}
              >
                <img
                  key={slide.photoId}
                  src={slide.src}
                  alt={`${slide.machine}: ${slide.check}`}
                  draggable={false}
                  className={cn("rounded-md bg-white select-none", zoomed ? "block w-[250%] max-w-none" : "max-h-full max-w-full object-contain")}
                  data-testid="photo-gallery-image"
                />
              </div>
              <div className="flex items-start gap-2 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
                <button
                  type="button"
                  className="grid size-12 shrink-0 place-items-center rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-30"
                  aria-label="Last photo"
                  disabled={slides.length < 2}
                  onClick={() => go(-1)}
                  data-testid="photo-gallery-prev"
                >
                  <ChevronLeft className="size-6" />
                </button>
                <div className="min-w-0 flex-1 text-center" data-testid="photo-gallery-caption">
                  <p className="truncate text-sm font-medium">{slide.machine}</p>
                  <p className="text-sm">
                    {slide.check}
                    {" · "}
                    <span className={cn("font-medium", slide.status === "Fail" ? "text-red-300" : slide.status === "Pass" ? "text-green-300" : "text-white/70")}>
                      {slide.status}
                    </span>
                  </p>
                  {slide.notes ? <p className="mt-0.5 line-clamp-3 text-xs text-white/80">{slide.notes}</p> : null}
                  {slide.caption ? <p className="mt-0.5 truncate text-xs text-white/60">{slide.caption}</p> : null}
                </div>
                <button
                  type="button"
                  className="grid size-12 shrink-0 place-items-center rounded-full bg-white/10 hover:bg-white/20 disabled:opacity-30"
                  aria-label="Next photo"
                  disabled={slides.length < 2}
                  onClick={() => go(1)}
                  data-testid="photo-gallery-next"
                >
                  <ChevronRight className="size-6" />
                </button>
              </div>
            </>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
