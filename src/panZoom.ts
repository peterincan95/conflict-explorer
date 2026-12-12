import type { Camera } from "./renderer";

export const HOME: Camera = { zoom: 1, x: 0.5, y: 0.5 };
// How far past its edges the data can be panned, as a share of its size.
const PAN_MARGIN = 0.12;

// Zoom change per pixel of wheel movement. Trackpad pinches report far smaller steps.
const WHEEL_SPEED = 0.002;
const PINCH_WHEEL_SPEED = 0.012;
const LINE_HEIGHT_PIXELS = 16;
// Wheel zoom eases in rather than jumping: each frame closes this share of the gap
// per millisecond, as a time constant (63% of the way in this long, 95% in three times it).
const WHEEL_EASE_MS = 60;
// How long the map glides on after a drag, as a time constant. Visitors who prefer
// reduced motion get no glide.
const PAN_MOMENTUM_MS = 120;
// A drag's speed at release comes from its last stretch. Holding still for longer than
// this before letting go leaves the map where it is.
const THROW_WINDOW_MS = 80;
const THROW_HOLD_MS = 50;
// Slower than this (px per ms), a release doesn't drift, and a drift ends.
const THROW_MIN_SPEED = 0.1;
const DRIFT_END_SPEED = 0.02;
// How long the camera takes to fly to a new view.
const FLIGHT_MS = 700;

const prefersReducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

interface Pointer {
  x: number;
  y: number;
}

const isSame = (a: Camera, b: Camera) => a.zoom === b.zoom && a.x === b.x && a.y === b.y;

/** Bounds for the camera's center, as shares of the data. */
export interface CenterBounds {
  west: number;
  east: number;
  south: number;
  north: number;
}

const clamp = (value: number, low: number, high: number) =>
  Math.min(high, Math.max(low, value));

/**
 * A plot's camera, moved by the wheel, by dragging and by pinching. The camera's
 * `x` and `y` are the share of the data at the plot's center.
 */
export class PanZoom {
  camera = HOME;
  private width = 1;
  private height = 1;
  private fill: readonly [number, number] = [1, 1];
  private center: readonly [number, number] = [0.5, 0.5];
  /** The furthest-out view, which the camera can't zoom out past. */
  private home = HOME;
  private centerBounds: CenterBounds | null = null;
  private isEnabled = true;
  private isLocked = false;
  private pointers = new Map<number, Pointer>();
  /** The frame of a flight or a drift; only one runs at a time. */
  private flight = 0;
  /** Where a one-finger drag has just been, for its speed at release. */
  private trail: (Pointer & { time: number })[] = [];
  private wasPinched = false;
  /** Wheel zoom still to come, as a log of the zoom factor, and where it's centred. */
  private glide = { frame: 0, remaining: 0, shareX: 0.5, shareY: 0.5, last: 0 };

  /** `yDirection` is 1 if the data's y runs down the plot, and -1 if it runs up. */
  constructor(
    private plot: HTMLElement,
    private yDirection: 1 | -1,
    private maxZoom: number,
    private onChange: (camera: Camera) => void,
  ) {
    plot.addEventListener("wheel", this.onWheel, { passive: false });
    plot.addEventListener("pointerdown", this.onPointerDown);
    plot.addEventListener("pointermove", this.onPointerMove);
    plot.addEventListener("pointerup", this.onPointerEnd);
    plot.addEventListener("pointercancel", this.onPointerEnd);
  }

  destroy() {
    this.stopFlight();
    this.stopGlide();
    this.plot.removeEventListener("wheel", this.onWheel);
    this.plot.removeEventListener("pointerdown", this.onPointerDown);
    this.plot.removeEventListener("pointermove", this.onPointerMove);
    this.plot.removeEventListener("pointerup", this.onPointerEnd);
    this.plot.removeEventListener("pointercancel", this.onPointerEnd);
  }

  get isHome() {
    return isSame(this.camera, this.home);
  }

  /**
   * `fill` is how much of the plot's width and height the data covers at zoom 1, and
   * `center` is the share of the plot across and down where the camera's center sits.
   * `home` is the furthest-out view, and `centerBounds` keeps the camera's center in a
   * box rather than keeping the data's edges near the plot's. A camera at home stays there.
   */
  setLayout(
    width: number,
    height: number,
    fill: readonly [number, number],
    center: readonly [number, number] = [0.5, 0.5],
    home: Camera = HOME,
    centerBounds: CenterBounds | null = null,
  ) {
    const wasHome = this.isHome;
    this.width = width;
    this.height = height;
    this.fill = fill;
    this.center = center;
    this.home = home;
    this.centerBounds = centerBounds;
    this.moveTo(wasHome ? home : this.camera);
  }

  /** Panning gives way to drawing a box. */
  setPanEnabled(isEnabled: boolean) {
    this.isEnabled = isEnabled;
    this.pointers.clear();
    this.plot.classList.remove("panning");
  }

  /** A locked camera ignores the wheel, dragging and pinching, as for the week grid. */
  setLocked(isLocked: boolean) {
    this.isLocked = isLocked;
    this.pointers.clear();
    this.plot.classList.remove("panning");
  }

  reset() {
    this.stopFlight();
    this.stopGlide();
    this.moveTo(this.home);
  }

  /** Eases the camera back to its home view. */
  flyHome() {
    this.flyTo(this.home);
  }

  /** Eases the camera to a view. Zoom changes evenly in scale, so the move feels steady. */
  flyTo(target: Camera) {
    this.stopFlight();
    this.stopGlide();
    const end = this.limited({ ...target, zoom: clamp(target.zoom, this.home.zoom, this.maxZoom) });
    const start = this.camera;
    if (prefersReducedMotion()) {
      this.moveTo(end);
      return;
    }
    const began = performance.now();
    const logStart = Math.log(start.zoom);
    const logEnd = Math.log(end.zoom);
    const step = (now: number) => {
      const t = Math.min(1, (now - began) / FLIGHT_MS);
      const eased = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
      const zoom = Math.exp(logStart + (logEnd - logStart) * eased);
      // The center moves at the same pace across the screen at every zoom.
      const along = logEnd === logStart ? eased : (1 / start.zoom - 1 / zoom) / (1 / start.zoom - 1 / end.zoom);
      this.moveTo({
        zoom,
        x: start.x + (end.x - start.x) * along,
        y: start.y + (end.y - start.y) * along,
      });
      this.flight = t < 1 ? requestAnimationFrame(step) : 0;
    };
    this.flight = requestAnimationFrame(step);
  }

  private stopFlight() {
    cancelAnimationFrame(this.flight);
    this.flight = 0;
  }

  /** Moves the map on after a drag, slowing from the drag's speed (px per ms). */
  private drift(speedX: number, speedY: number) {
    const lasts = prefersReducedMotion() ? 0 : PAN_MOMENTUM_MS;
    if (!(lasts > 0) || Math.hypot(speedX, speedY) < THROW_MIN_SPEED) return;
    this.stopFlight();
    let last = performance.now();
    const step = (now: number) => {
      const elapsed = clamp(now - last, 0, 100);
      last = now;
      const slowed = Math.exp(-elapsed / lasts);
      const reach = lasts * (1 - slowed);
      const [moveX, moveY] = [speedX * reach, speedY * reach];
      speedX *= slowed;
      speedY *= slowed;
      if (Math.hypot(speedX, speedY) < DRIFT_END_SPEED) this.stopFlight();
      else this.flight = requestAnimationFrame(step);
      this.panBy(moveX, moveY);
    };
    this.flight = requestAnimationFrame(step);
  }

  private stopGlide() {
    cancelAnimationFrame(this.glide.frame);
    this.glide.frame = 0;
    this.glide.remaining = 0;
  }

  /** Adds wheel zoom to the glide: it eases in over the next few frames, around the pointer. */
  private glideZoom(shareX: number, shareY: number, logFactor: number) {
    const glide = this.glide;
    glide.remaining += logFactor;
    glide.shareX = shareX;
    glide.shareY = shareY;
    if (glide.frame) return;
    glide.last = performance.now();
    const step = (now: number) => {
      // A frame's timestamp can be a little before the glide began, so never count backwards.
      const elapsed = clamp(now - glide.last, 0, 100);
      glide.last = now;
      let part = glide.remaining * (1 - Math.exp(-elapsed / WHEEL_EASE_MS));
      // Finish once what's left is too small to see.
      if (Math.abs(glide.remaining - part) < 1e-3) part = glide.remaining;
      glide.remaining -= part;
      const before = this.camera.zoom;
      this.zoomAround(glide.shareX, glide.shareY, Math.exp(part));
      // At the zoom limits there's nowhere left to go.
      if (part !== 0 && this.camera.zoom === before) glide.remaining = 0;
      glide.frame = glide.remaining !== 0 ? requestAnimationFrame(step) : 0;
    };
    glide.frame = requestAnimationFrame(step);
  }

  /** The share of the data under a share of the plot's width. */
  dataX(share: number) {
    const { x, zoom } = this.camera;
    return x + (share - this.center[0]) / (this.fill[0] * zoom);
  }

  /** The share of the data under a share of the plot's height, from its top. */
  dataY(share: number) {
    const { y, zoom } = this.camera;
    return y + (this.yDirection * (share - this.center[1])) / (this.fill[1] * zoom);
  }

  /** Keeps the data in view: its edges can only move a little inside the plot's edges. */
  private limited({ zoom, x, y }: Camera): Camera {
    const bounds = this.centerBounds;
    if (bounds) {
      const safe = (value: number, fallback: number) => (Number.isFinite(value) ? value : fallback);
      return {
        zoom,
        x: clamp(safe(x, this.home.x), bounds.west, bounds.east),
        y: clamp(safe(y, this.home.y), bounds.south, bounds.north),
      };
    }
    const limit = (center: number, fill: number) => {
      const halfView = Math.min(0.5 / (fill * zoom), 0.5);
      // A plot laid out at no size (in a hidden window, say) mustn't lose the camera for good.
      if (!Number.isFinite(center) || !Number.isFinite(halfView)) return 0.5;
      return clamp(center, halfView - PAN_MARGIN, 1 - halfView + PAN_MARGIN);
    };
    return { zoom, x: limit(x, this.fill[0]), y: limit(y, this.fill[1]) };
  }

  private moveTo(camera: Camera) {
    this.camera = this.limited(camera);
    this.onChange(this.camera);
  }

  /** Moves the map by CSS px. */
  private panBy(moveX: number, moveY: number) {
    const { zoom, x, y } = this.camera;
    this.moveTo({
      zoom,
      x: x - moveX / (this.width * this.fill[0] * zoom),
      y: y - (this.yDirection * moveY) / (this.height * this.fill[1] * zoom),
    });
  }

  /** Zooms while keeping the data under a point on the plot still. */
  private zoomAround(shareX: number, shareY: number, factor: number) {
    const zoom = clamp(this.camera.zoom * factor, this.home.zoom, this.maxZoom);
    const dataX = this.dataX(shareX);
    const dataY = this.dataY(shareY);
    this.moveTo({
      zoom,
      x: dataX - (shareX - this.center[0]) / (this.fill[0] * zoom),
      y: dataY - (this.yDirection * (shareY - this.center[1])) / (this.fill[1] * zoom),
    });
  }

  private share(x: number, y: number) {
    const { left, top } = this.plot.getBoundingClientRect();
    return [(x - left) / this.width, (y - top) / this.height] as const;
  }

  private onWheel = (event: WheelEvent) => {
    if (this.isLocked) return;
    event.preventDefault();
    this.stopFlight();
    const pixels = event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? event.deltaY * LINE_HEIGHT_PIXELS
      : event.deltaY;
    const speed = event.ctrlKey ? PINCH_WHEEL_SPEED : WHEEL_SPEED;
    const [shareX, shareY] = this.share(event.clientX, event.clientY);
    // Trackpad pinches (ctrlKey) already move smoothly and should follow the fingers
    // exactly, as should everything for visitors who prefer reduced motion.
    if (event.ctrlKey || prefersReducedMotion()) {
      this.stopGlide();
      this.zoomAround(shareX, shareY, Math.exp(-pixels * speed));
    } else {
      this.glideZoom(shareX, shareY, -pixels * speed);
    }
  };

  private onPointerDown = (event: PointerEvent) => {
    if (!this.isEnabled || this.isLocked || event.button !== 0) return;
    // A plot's axis labels sit outside it but can be part of its element.
    const { left, right, top, bottom } = this.plot.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    if (x < left || x > right || y < top || y > bottom) return;
    event.preventDefault();
    this.stopFlight();
    this.stopGlide();
    this.plot.setPointerCapture(event.pointerId);
    this.pointers.set(event.pointerId, { x, y });
    this.wasPinched = this.pointers.size > 1;
    this.trail = [{ x, y, time: event.timeStamp }];
    this.plot.classList.add("panning");
  };

  private onPointerMove = (event: PointerEvent) => {
    const pointer = this.pointers.get(event.pointerId);
    if (!pointer) return;
    const next = { x: event.clientX, y: event.clientY };
    const other = [...this.pointers].find(([id]) => id !== event.pointerId)?.[1];

    if (other) {
      // Two fingers: follow the middle of the pinch and the distance between them.
      const before = Math.hypot(pointer.x - other.x, pointer.y - other.y);
      const after = Math.hypot(next.x - other.x, next.y - other.y);
      const [shareX, shareY] = this.share((next.x + other.x) / 2, (next.y + other.y) / 2);
      if (before > 0) this.zoomAround(shareX, shareY, after / before);
    }
    // Each finger moves the middle of a pinch by half its own movement.
    const weight = other ? 0.5 : 1;
    this.panBy((next.x - pointer.x) * weight, (next.y - pointer.y) * weight);
    this.pointers.set(event.pointerId, next);
    this.trail.push({ ...next, time: event.timeStamp });
    while (event.timeStamp - this.trail[0]!.time > THROW_WINDOW_MS) this.trail.shift();
  };

  private onPointerEnd = (event: PointerEvent) => {
    if (!this.pointers.delete(event.pointerId) || this.pointers.size > 0) return;
    this.plot.classList.remove("panning");
    const first = this.trail[0];
    const last = this.trail.at(-1);
    // Fingers leave a pinch unevenly, so only a plain drag carries on.
    if (event.type !== "pointerup" || this.wasPinched || !first || !last) return;
    const took = last.time - first.time;
    if (took <= 0 || event.timeStamp - last.time > THROW_HOLD_MS) return;
    this.drift((last.x - first.x) / took, (last.y - first.y) / took);
  };
}
