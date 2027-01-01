/*!
 * slider-js — the carousel engine
 * Kenneth D'silva (Modracx), Copyright (c) 2026
 * Licensed under the MIT License – https://opensource.org/licenses/MIT
 */
import {
  SLIDER_KEY,
  clamp,
  createElement,
  createEmitter,
  isRTL,
  prefersReducedMotion,
  restoreAttributes,
  saveAttributes,
  teardown,
  watchReducedMotion,
  wrapIndex,
} from "./core.js";

export const sliderDefaults = {
  /** Slides visible at once. A number (fractional is fine) or "auto". */
  slidesPerView: 1,
  /** Slides advanced by next() / prev(). */
  slidesPerGroup: 1,
  /** Px between slides. */
  spaceBetween: 0,
  /** Slide index to open on. */
  initialSlide: 0,
  /** Wrap around past the ends by cloning slides at both edges. */
  loop: false,
  /** Transition duration in ms. */
  speed: 350,
  /** CSS timing function for the transition. */
  easing: "cubic-bezier(0.4, 0, 0.2, 1)",
  /** "slide" moves a track; "fade" cross-fades stacked slides. */
  effect: "slide",
  /** "vertical" moves slides up and down. Ignored by the fade effect. */
  direction: "horizontal",
  /** Keep the active slide in the middle instead of at the start edge. */
  centered: false,
  /** Follow the height of the slides in view. Horizontal and fade only. */
  autoHeight: false,
  /**
   * Layout overrides per minimum viewport width, mobile-first:
   *
   *   breakpoints: { 640: { slidesPerView: 2 }, 1024: { slidesPerView: 4 } }
   *
   * Only the keys in RESPONSIVE_KEYS can vary; anything structural (loop,
   * effect) stays fixed for the life of the slider.
   */
  breakpoints: null,
  /** Re-measure automatically when the container or its slides resize. */
  observeResize: true,
  /**
   * Under prefers-reduced-motion, jump between slides instead of animating.
   * The carousel still works; it just stops sliding.
   */
  respectReducedMotion: true,
};

const EFFECTS = ["slide", "fade"];
const DIRECTIONS = ["horizontal", "vertical"];

/** Throw on options that could only produce a broken layout. */
function checkSliderOptions(settings) {
  if (EFFECTS.indexOf(settings.effect) === -1) {
    throw new TypeError(
      `createSlider: effect must be one of ${EFFECTS.join(", ")}, got "${settings.effect}"`
    );
  }
  if (DIRECTIONS.indexOf(settings.direction) === -1) {
    throw new TypeError(
      `createSlider: direction must be one of ${DIRECTIONS.join(", ")}, got "${settings.direction}"`
    );
  }
  if (settings.slidesPerView !== "auto" && !(settings.slidesPerView > 0)) {
    throw new TypeError(
      'createSlider: slidesPerView must be a positive number or "auto"'
    );
  }
  if (!(settings.slidesPerGroup >= 1)) {
    throw new TypeError("createSlider: slidesPerGroup must be at least 1");
  }
  if (settings.breakpoints && !widthsOf(settings.breakpoints).length) {
    throw new TypeError(
      "createSlider: breakpoints keys must be numeric minimum widths"
    );
  }
}

/** Breakpoint keys as numbers, narrowest first. */
function widthsOf(breakpoints) {
  return Object.keys(breakpoints || {})
    .map(Number)
    .filter((n) => !Number.isNaN(n))
    .sort((a, b) => a - b);
}

/**
 * Options a breakpoint may override. Deliberately narrow: these are the ones
 * measure() re-reads, so changing them is just a re-layout. Letting `loop` or
 * `effect` vary would mean rebuilding the DOM on a resize.
 */
const RESPONSIVE_KEYS = [
  "slidesPerView",
  "slidesPerGroup",
  "spaceBetween",
  "speed",
];

/** Attributes the engine writes, and therefore has to put back. */
const CONTAINER_ATTRS = ["style", "role", "aria-roledescription"];
const SLIDE_ATTRS = [
  "style",
  "role",
  "aria-roledescription",
  "aria-label",
  "aria-hidden",
  "inert",
];

/** transitionend can be dropped; this backstop keeps the state machine honest. */
const TRANSITION_GRACE_MS = 60;

/**
 * Turn `container`'s children into a carousel.
 * Any slider already on that container is torn down first.
 * Returns a controller; it is also reachable via `getSlider(container)`.
 */
export function createSlider(container, options = {}) {
  if (!container) throw new TypeError("createSlider: container is required");
  clearSlider(container);

  const settings = { ...sliderDefaults, ...options };
  checkSliderOptions(settings);

  // Snapshot the un-overridden layout values: every breakpoint resolution
  // starts from these, so widening then narrowing the window comes back to
  // exactly where it began rather than accumulating overrides.
  const responsiveBase = {};
  RESPONSIVE_KEYS.forEach((k) => (responsiveBase[k] = settings[k]));
  let breakpointWidths = widthsOf(settings.breakpoints);
  let activeBreakpoint = null;

  const emitter = createEmitter();
  const savedContainer = saveAttributes(container, CONTAINER_ATTRS);
  let slides = Array.prototype.slice.call(container.children);
  const savedSlides = new Map();
  slides.forEach((el) => savedSlides.set(el, saveAttributes(el, SLIDE_ATTRS)));
  const autoLabels = new Map(); // labels we wrote, as opposed to the author's

  Object.assign(container.style, {
    overflow: "hidden",
    position: container.style.position || "relative",
  });

  const track = createElement("div");
  track.dataset.sliderTrack = "";
  container.appendChild(track);
  slides.forEach((el) => track.appendChild(el));

  /** Replaced with a real implementation when a ResizeObserver is in use. */
  let observeItem = function () {};
  let unobserveItem = function () {};

  let count = slides.length; // real slides
  let clonesPerSide = 0;
  let flow = []; // distance of each track child from the first, along the flow
  let sizes = []; // length of each track child along the same axis
  let tiles = []; // the track children those two describe
  let lastBox = "";
  const slideBoxes = new WeakMap(); // slide -> its size at the last measure
  let ownHeight = false; // did we give a vertical container its height?
  let maxScroll = 0;
  let maxPos = 0;
  let pos = 0; // logical position; may sit outside [0, count) mid-loop
  let rtl = false;
  let dragPx = 0; // live finger offset, outside the committed position
  let transitionTimer = null;
  let reduced = false;

  const pauseReasons = new Set(); // used by the autoplay layer

  /* ------------------------------------------------------------------ *
   * Geometry
   * ------------------------------------------------------------------ */

  function isVertical() {
    return settings.direction === "vertical" && !isFade();
  }

  /** Content box of the container. clientWidth/Height include the padding. */
  function innerSize(vertical) {
    const style = getComputedStyle(container);
    const padding = vertical
      ? [style.paddingTop, style.paddingBottom]
      : [style.paddingLeft, style.paddingRight];
    return Math.max(
      0,
      (vertical ? container.clientHeight : container.clientWidth) -
        (parseFloat(padding[0]) || 0) -
        (parseFloat(padding[1]) || 0)
    );
  }

  /** Room along the axis the slides move on. */
  function viewportSize() {
    return innerSize(isVertical());
  }

  /**
   * The container sizes a re-measure depends on. Height is left out for
   * horizontal sliders: autoHeight changes it mid-move, and re-measuring
   * then would cut the transition short.
   */
  function boxKey() {
    return isVertical() ? innerSize(false) + "x" + innerSize(true) : String(innerSize(false));
  }

  function slideKey(el) {
    return el.offsetWidth + "x" + el.offsetHeight;
  }

  /** Set the track up for the current effect and direction. */
  function shapeTrack() {
    const vertical = isVertical();
    Object.assign(track.style, {
      // Fade stacks the slides in a single grid cell instead of laying them
      // out in a row, so the track is still as tall as its tallest slide.
      display: isFade() ? "grid" : "flex",
      flexDirection: vertical ? "column" : "row",
      flexWrap: "nowrap",
      alignItems: settings.autoHeight && !vertical ? "flex-start" : "",
      height: isFade() ? "100%" : "",
      // Out of flow when vertical, or the slides would stretch the container
      // that their own height is computed from.
      position: vertical ? "absolute" : "",
      width: vertical ? innerSize(false) + "px" : "",
    });

    if (ownHeight) container.style.height = "";
    ownHeight = false;
    if (!vertical || innerSize(true) > 0) return;

    // No height to divide up, so make room for the tallest slide instead.
    slides.forEach((el) => (el.style.flex = "0 0 auto"));
    const tallest = Math.max.apply(null, slides.map((el) => el.offsetHeight));
    if (!tallest) return;
    const spv = settings.slidesPerView === "auto" ? 1 : settings.slidesPerView;
    const style = getComputedStyle(container);
    const edges =
      style.boxSizing === "border-box" ? container.offsetHeight : 0;
    container.style.height =
      tallest * spv + settings.spaceBetween * (spv - 1) + edges + "px";
    ownHeight = true;
  }

  function renderSign() {
    return rtl && !isVertical() ? 1 : -1;
  }

  function isFade() {
    return settings.effect === "fade";
  }

  function trackChildren() {
    return Array.prototype.slice.call(track.children);
  }

  function removeClones() {
    trackChildren().forEach((el) => {
      if (el.hasAttribute("data-slider-clone")) el.remove();
    });
  }

  function makeClone(source, label) {
    const copy = source.cloneNode(true);
    copy.dataset.sliderClone = "";
    // Duplicated slides must not be announced or tabbed into twice.
    copy.setAttribute("aria-hidden", "true");
    copy.removeAttribute("id");
    // The leading clones come first in the document, so a duplicated id would
    // make getElementById() return the copy.
    Array.prototype.slice
      .call(copy.querySelectorAll("[id]"))
      .forEach((el) => el.removeAttribute("id"));
    if ("inert" in copy) {
      copy.inert = true;
    } else {
      Array.prototype.slice
        .call(copy.querySelectorAll("a, button, input, select, textarea"))
        .forEach((f) => f.setAttribute("tabindex", "-1"));
    }
    if (label) copy.dataset.sliderCloneOf = label;
    return copy;
  }

  /** Re-read the real slides, so DOM edits since the last measure are seen. */
  function syncSlides() {
    slides = trackChildren().filter((el) => !el.hasAttribute("data-slider-clone"));
    count = slides.length;
    slides.forEach((el) => {
      if (!savedSlides.has(el)) {
        savedSlides.set(el, saveAttributes(el, SLIDE_ATTRS));
        observeItem(el);
      }
    });
  }

  function sizeSlides() {
    const gap = settings.spaceBetween;
    track.style.gap = isFade() ? "" : gap + "px";

    trackChildren().forEach((el) => {
      if (isFade()) {
        Object.assign(el.style, {
          gridArea: "1 / 1",
          minWidth: "0",
          width: "100%",
          opacity: "0",
          transition: transitionCSS("opacity"),
          // Hidden slides must not swallow clicks meant for the visible one.
          pointerEvents: "none",
        });
        return;
      }
      if (settings.slidesPerView === "auto") {
        el.style.flex = "0 0 auto";
      } else {
        const spv = settings.slidesPerView;
        const size = (viewportSize() - gap * (spv - 1)) / spv;
        el.style.flex = `0 0 ${Math.max(0, size)}px`;
        // Or a wide image would stretch its slide past that width.
        el.style[isVertical() ? "minHeight" : "minWidth"] = "0";
      }
      el.style.position = "";
      el.style.opacity = "";
      el.style.pointerEvents = "";
    });
  }

  /** How many clones each side needs so a step never runs off the tiles. */
  function cloneCount() {
    if (!settings.loop || !count) return 0;
    // With "auto" widths any number of slides may fit, so clone a full set.
    const spv =
      settings.slidesPerView === "auto" ? count : Math.ceil(settings.slidesPerView);
    return Math.max(1, settings.slidesPerGroup + spv);
  }

  function buildClones() {
    removeClones();
    clonesPerSide = isFade() ? 0 : cloneCount();
    if (!clonesPerSide) return;

    const before = document.createDocumentFragment();
    for (let j = clonesPerSide; j >= 1; j--) {
      const src = wrapIndex(count - j, count);
      before.appendChild(makeClone(slides[src], String(src)));
    }
    track.insertBefore(before, track.firstChild);

    const after = document.createDocumentFragment();
    for (let j = 0; j < clonesPerSide; j++) {
      const src = wrapIndex(j, count);
      after.appendChild(makeClone(slides[src], String(src)));
    }
    track.appendChild(after);
  }

  /**
   * Fold every breakpoint at or below the current width over the base values,
   * smallest first, so a wide viewport inherits the narrow rules it does not
   * override. Returns true when the active breakpoint changed.
   */
  function resolveBreakpoints() {
    if (!breakpointWidths.length) return false;
    const width = window.innerWidth;

    RESPONSIVE_KEYS.forEach((k) => (settings[k] = responsiveBase[k]));

    let active = null;
    breakpointWidths.forEach((w) => {
      if (width < w) return;
      active = w;
      const overrides = settings.breakpoints[w] || settings.breakpoints[String(w)];
      RESPONSIVE_KEYS.forEach((k) => {
        if (overrides && overrides[k] !== undefined) settings[k] = overrides[k];
      });
    });

    const changed = active !== activeBreakpoint;
    activeBreakpoint = active;
    return changed;
  }

  function measure() {
    const breakpointChanged = resolveBreakpoints();
    rtl = isRTL(container);
    syncSlides();
    if (!count) {
      removeClones();
      clonesPerSide = 0;
      flow = [];
      sizes = [];
      tiles = [];
      maxScroll = 0;
      maxPos = 0;
      pos = 0;
      emitter.emit("update", controller);
      return;
    }

    shapeTrack();
    buildClones();
    sizeSlides();
    lastBox = boxKey();

    const children = trackChildren();
    tiles = children;
    if (isFade()) {
      flow = children.map(() => 0);
      sizes = flow;
      maxScroll = 0;
      maxPos = count - 1;
    } else {
      // Measured, not computed: this survives fractional slidesPerView, "auto"
      // widths, and any margin the slides bring with them.
      const offset = isVertical() ? "offsetTop" : "offsetLeft";
      const size = isVertical() ? "offsetHeight" : "offsetWidth";
      const origin = children[0][offset];
      flow = children.map((el) => Math.abs(el[offset] - origin));
      sizes = children.map((el) => el[size]);

      const trackLength = flow[flow.length - 1] + sizes[sizes.length - 1];
      maxScroll = Math.max(0, trackLength - viewportSize());

      // Centred, every slide has a position of its own, the last included.
      if (settings.loop || settings.centered) {
        maxPos = count - 1;
      } else {
        // The last reachable position is the one that puts the track's end
        // flush with the viewport's end; anything past it renders identically.
        maxPos = count - 1;
        for (let i = 0; i < count; i++) {
          if (flowOf(i) >= maxScroll - 0.5) {
            maxPos = i;
            break;
          }
        }
      }
    }

    pos = settings.loop ? wrapIndex(pos, count) : clamp(pos, 0, maxPos);
    labelSlides();
    applyPosition(true);
    slides.forEach((el) => slideBoxes.set(el, slideKey(el)));
    emitter.emit("update", controller);
    if (breakpointChanged) {
      emitter.emit("breakpoint", { width: activeBreakpoint, controller });
    }
  }

  function translate(px) {
    return isVertical() ? `translate3d(0, ${px}px, 0)` : `translate3d(${px}px, 0, 0)`;
  }

  /** Flow distance for a logical position, in track-child space. */
  function flowOf(logical) {
    return flow[tileOf(logical)] || 0;
  }

  /** Index among the track's children for a logical position. */
  function tileOf(logical) {
    return clamp(logical + clonesPerSide, 0, Math.max(0, flow.length - 1));
  }

  function targetShift(logical) {
    let distance = flowOf(logical);
    if (settings.centered) {
      return distance - (viewportSize() - (sizes[tileOf(logical)] || 0)) / 2;
    }
    // Without loop the track stops flush with its end rather than scrolling
    // past into empty space.
    if (!settings.loop) distance = Math.min(distance, maxScroll);
    return distance;
  }

  function transitionCSS(property) {
    const ms = reduced ? 0 : settings.speed;
    return `${property} ${ms}ms ${settings.easing}`;
  }

  /** Track children inside the viewport once the current move has settled. */
  function visibleTiles() {
    if (isFade()) return [wrapIndex(pos, count)];
    const start = targetShift(pos);
    const end = start + viewportSize();
    const found = [tileOf(pos)];
    flow.forEach((from, i) => {
      if (i !== found[0] && from + sizes[i] > start + 1 && from < end - 1) found.push(i);
    });
    return found;
  }

  function applyHeight() {
    if (!settings.autoHeight || isVertical()) return;
    const heights = visibleTiles().map((i) => (tiles[i] ? tiles[i].offsetHeight : 0));
    track.style.height = Math.max.apply(null, heights) + "px";
  }

  function applyPosition(instant) {
    if (!count) return;
    track.style.transition = instant
      ? "none"
      : transitionCSS("transform") + ", " + transitionCSS("height");
    applyHeight();

    if (isFade()) {
      const active = wrapIndex(pos, count);
      trackChildren().forEach((el, i) => {
        el.style.transition = instant ? "none" : transitionCSS("opacity");
        el.style.opacity = i === active ? "1" : "0";
        el.style.pointerEvents = i === active ? "" : "none";
        el.style.zIndex = i === active ? "1" : "0";
      });
      return;
    }

    const shift = (targetShift(pos) - dragPx) * renderSign();
    track.style.transform = translate(shift);
  }

  /* ------------------------------------------------------------------ *
   * Accessibility labelling
   * ------------------------------------------------------------------ */

  function labelSlides() {
    slides.forEach((el, i) => {
      if (!el.hasAttribute("role")) el.setAttribute("role", "group");
      el.setAttribute("aria-roledescription", "slide");
      const label = el.getAttribute("aria-label");
      if (label === null || label === autoLabels.get(el)) {
        autoLabels.set(el, `${i + 1} of ${count}`);
        el.setAttribute("aria-label", autoLabels.get(el));
      }
    });
    markVisible();
  }

  /**
   * Slides scrolled out of view stay in the DOM, so they have to be hidden
   * from assistive tech explicitly or a screen reader walks straight past the
   * viewport edge into content the user cannot see.
   */
  function markVisible() {
    if (!count) return;
    const shown = {};
    // Measured against the viewport, clones included, so the clamped end of a
    // non-looping track and "auto" widths both come out right.
    visibleTiles().forEach((i) => (shown[wrapIndex(i - clonesPerSide, count)] = true));

    slides.forEach((el, i) => {
      if (shown[i]) {
        el.removeAttribute("aria-hidden");
        if ("inert" in el) el.inert = false;
      } else {
        el.setAttribute("aria-hidden", "true");
        if ("inert" in el) el.inert = true;
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * Movement
   * ------------------------------------------------------------------ */

  function clearTransitionTimer() {
    if (transitionTimer !== null) {
      clearTimeout(transitionTimer);
      transitionTimer = null;
    }
  }

  /** After a move that landed in the clone region, hop to the real slide. */
  function normalizeLoop() {
    if (!settings.loop || isFade() || !count) return;
    if (pos >= 0 && pos < count) return;
    pos = wrapIndex(pos, count);
    applyPosition(true);
    // Force the browser to commit the un-transitioned jump before anything
    // re-enables the transition, or the hop animates and the seam is visible.
    void track.offsetWidth;
  }

  /**
   * The same hop, but for a new move that starts before the last one settled.
   * Keeps the track visually where it is, one loop over, so repeated next()
   * calls never run off the end of the clones.
   */
  function rebaseLoop() {
    if (!settings.loop || isFade() || !count) return;
    if (pos >= 0 && pos < count) return;
    const matrix = new DOMMatrixReadOnly(getComputedStyle(track).transform);
    const before = flowOf(pos);
    pos = wrapIndex(pos, count);
    const distance = clamp(
      (isVertical() ? matrix.m42 : matrix.m41) * renderSign() + flowOf(pos) - before,
      0,
      maxScroll
    );
    track.style.transition = "none";
    track.style.transform = translate(distance * renderSign());
    void track.offsetWidth;
  }

  function settle() {
    clearTransitionTimer();
    normalizeLoop();
    markVisible();
    emitter.emit("transitionEnd", controller);
  }

  function moveTo(target, opts = {}) {
    if (!count) return controller;
    const instant = opts.instant || reduced;
    const previous = wrapIndex(pos, count);
    const next = settings.loop ? target : clamp(target, 0, maxPos);
    const upcoming = wrapIndex(next, count);

    // A veto still runs the rest, so a vetoed swipe slides back into place.
    if (
      upcoming === previous ||
      emitter.emit("beforeChange", { index: upcoming, previous, controller })
    ) {
      pos = next;
    }

    dragPx = 0;
    applyPosition(instant);

    const index = wrapIndex(pos, count);
    if (index !== previous || opts.force) {
      markVisible();
      emitter.emit("change", { index, previous, controller });
    }

    clearTransitionTimer();
    if (instant || !settings.speed) {
      settle();
    } else {
      // transitionend is unreliable when the transform resolves to no change,
      // so drive the state machine from a timer and treat the event as a hint.
      transitionTimer = setTimeout(settle, settings.speed + TRANSITION_GRACE_MS);
    }
    return controller;
  }

  /** Nearest representation of logical index `i` to the current position. */
  function nearestTarget(i) {
    const wrapped = wrapIndex(i, count);
    if (!settings.loop) return wrapped;
    const current = pos;
    // Only aim at a copy that exists: far targets have no clone to land on.
    const candidates = [wrapped - count, wrapped, wrapped + count].filter(
      (c) =>
        c === wrapped ||
        (c >= -clonesPerSide && c <= count + clonesPerSide && c <= count + settings.slidesPerGroup)
    );
    return candidates.reduce((best, c) =>
      Math.abs(c - current) < Math.abs(best - current) ? c : best
    );
  }

  function onTransitionEnd(e) {
    // Transitions on the slides' own content bubble through here too.
    if (transitionTimer === null) return;
    const ours = isFade()
      ? e.propertyName === "opacity" && e.target.parentNode === track
      : e.propertyName === "transform" && e.target === track;
    if (!ours) return;
    settle();
  }

  track.addEventListener("transitionend", onTransitionEnd);

  /* ------------------------------------------------------------------ *
   * Observers
   * ------------------------------------------------------------------ */

  const cleanups = [];
  let measureQueued = false;
  let destroyed = false;

  function queueMeasure() {
    if (measureQueued) return;
    measureQueued = true;
    requestAnimationFrame(() => {
      measureQueued = false;
      if (!destroyed) measure();
    });
  }

  if (settings.respectReducedMotion) {
    reduced = prefersReducedMotion();
    cleanups.push(
      watchReducedMotion((on) => {
        reduced = on;
        emitter.emit("reducedMotion", on);
      })
    );
  }

  // Breakpoints key off the viewport, which can cross a threshold without the
  // container itself changing size.
  function onWindowResize() {
    if (breakpointWidths.length) queueMeasure();
  }
  window.addEventListener("resize", onWindowResize);
  cleanups.push(() => window.removeEventListener("resize", onWindowResize));

  if (settings.observeResize && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver((entries) => {
      const relevant = entries.some(
        // Observing reports once straight away, before anything has changed.
        ({ target }) =>
          target === container
            ? boxKey() !== lastBox
            : slideKey(target) !== slideBoxes.get(target)
      );
      if (relevant) queueMeasure();
    });
    observeItem = function (el) {
      ro.observe(el);
    };
    unobserveItem = function (el) {
      ro.unobserve(el);
    };
    ro.observe(container);
    slides.forEach(observeItem);
    cleanups.push(() => ro.disconnect());
  }

  container.setAttribute("aria-roledescription", "carousel");
  if (!container.hasAttribute("role")) container.setAttribute("role", "region");

  /* ------------------------------------------------------------------ *
   * Controller
   * ------------------------------------------------------------------ */

  const controller = {
    container,
    track,
    settings,

    /** The real slides, in order, excluding loop clones. */
    get slides() {
      return slides.slice();
    },
    get length() {
      return count;
    },
    /** Active slide index, always within [0, length). */
    get index() {
      return wrapIndex(pos, count);
    },
    /** Raw position, which sits outside [0, length) mid-loop. */
    get rawPosition() {
      return pos;
    },
    get canGoPrev() {
      return settings.loop ? count > 0 : pos > 0;
    },
    get canGoNext() {
      return settings.loop ? count > 0 : pos < maxPos;
    },
    /** Highest reachable index. Below length-1 when several slides fit. */
    get lastIndex() {
      return maxPos;
    },
    /** True when slides move up and down. */
    get vertical() {
      return isVertical();
    },
    /** Number of dot pages. */
    get pages() {
      if (!count) return 0;
      return settings.loop
        ? Math.ceil(count / settings.slidesPerGroup)
        : Math.floor(maxPos / settings.slidesPerGroup) + 1;
    },
    get page() {
      return Math.min(
        controller.pages - 1,
        Math.floor(wrapIndex(pos, count) / settings.slidesPerGroup)
      );
    },

    next(opts) {
      if (!settings.loop && !controller.canGoNext) return controller;
      rebaseLoop();
      return moveTo(pos + settings.slidesPerGroup, opts);
    },
    prev(opts) {
      if (!settings.loop && !controller.canGoPrev) return controller;
      rebaseLoop();
      return moveTo(pos - settings.slidesPerGroup, opts);
    },
    goTo(i, opts) {
      if (typeof i !== "number" || !isFinite(i)) {
        throw new TypeError("goTo: expected a slide index");
      }
      rebaseLoop();
      return moveTo(nearestTarget(Math.round(i)), opts);
    },
    goToPage(p, opts) {
      return controller.goTo(p * settings.slidesPerGroup, opts);
    },

    /**
     * Change engine options in place, keeping the position and subscriptions.
     * `initialSlide`, `observeResize` and `respectReducedMotion` are only read
     * at creation. On a slider made by create(), this covers every layer.
     */
    setOptions(next) {
      const changes = definedOptions(next);
      checkSliderOptions({ ...settings, ...responsiveBase, ...changes });
      if (destroyed) return controller;

      const reshaped = ["effect", "direction"].some(
        (k) => k in changes && changes[k] !== settings[k]
      );
      const index = wrapIndex(pos, count);
      clearTransitionTimer();
      RESPONSIVE_KEYS.forEach((k) => {
        if (k in changes) responsiveBase[k] = changes[k];
      });
      Object.assign(settings, changes, responsiveBase);
      if ("breakpoints" in changes) {
        breakpointWidths = widthsOf(settings.breakpoints);
        activeBreakpoint = null;
      }
      if (reshaped) {
        // Each effect and direction sizes the slides through other properties.
        syncSlides();
        slides.forEach((el) =>
          restoreAttributes(el, { style: savedSlides.get(el).style })
        );
        track.removeAttribute("style");
      }
      pos = index;
      dragPx = 0;
      measure();
      emitter.emit("options", changes);
      return controller;
    },

    /** Re-measure after adding, removing or restyling slides. */
    update() {
      measure();
      return controller;
    },
    /** Append a slide ahead of the trailing clones and re-measure. */
    addSlide(el) {
      if (!(el instanceof Element)) throw new TypeError("addSlide: expected an Element");
      // Track order is [leading clones][real slides][trailing clones], so the
      // first trailing clone is where a new real slide belongs.
      const anchor = clonesPerSide ? trackChildren()[clonesPerSide + count] : null;
      track.insertBefore(el, anchor || null);
      return controller.update();
    },
    removeSlide(el) {
      if (slides.indexOf(el) === -1) return false;
      el.remove();
      unobserveItem(el);
      // Hand it back clean, or it stays sized, hidden and inert elsewhere.
      restoreAttributes(el, savedSlides.get(el));
      savedSlides.delete(el);
      autoLabels.delete(el);
      controller.update();
      return true;
    },

    /** Subscribe to an event. destroy() drops every subscription. */
    on(name, fn) {
      return emitter.on(name, fn);
    },

    /* Used by the drag layer to follow the finger without committing. */
    setDragOffset(px) {
      if (isFade()) return controller;
      dragPx = px;
      applyPosition(true);
      return controller;
    },
    get dragOffset() {
      return dragPx;
    },
    /** Width of one step, for turning a drag distance into slides. */
    get stepSize() {
      const a = flowOf(0);
      const b = flowOf(Math.min(1, Math.max(0, count - 1)));
      return Math.abs(b - a) || viewportSize();
    },

    /* Named pause reasons, shared with the autoplay layer. */
    pause(reason) {
      pauseReasons.add(reason || "manual");
      emitter.emit("pause", controller);
    },
    resume(reason) {
      pauseReasons.delete(reason || "manual");
      if (!pauseReasons.size) emitter.emit("resume", controller);
    },
    get paused() {
      return pauseReasons.size > 0;
    },
    get pausedBy() {
      return Array.from(pauseReasons);
    },

    /** True when transitions are being skipped for reduced motion. */
    get reducedMotion() {
      return reduced;
    },
    /** True between a move starting and its transition settling. */
    get transitioning() {
      return transitionTimer !== null;
    },
    /** Minimum width of the breakpoint in force, or null below them all. */
    get activeBreakpoint() {
      return activeBreakpoint;
    },

    addCleanup(fn) {
      cleanups.push(fn);
      return controller;
    },
    removeCleanup(fn) {
      const i = cleanups.indexOf(fn);
      if (i !== -1) cleanups.splice(i, 1);
      return controller;
    },

    destroy() {
      teardown(container, SLIDER_KEY);
    },
  };

  const cleanup = function () {
    destroyed = true;
    clearTransitionTimer();
    // Pick up slides added since the last measure, so none are dropped.
    syncSlides();
    track.removeEventListener("transitionend", onTransitionEnd);
    // Copy first: a layer's cleanup takes itself off the list.
    cleanups.slice().forEach((fn) => fn());
    emitter.clear();
    removeClones();
    slides.forEach((el) => {
      restoreAttributes(el, savedSlides.get(el));
      container.appendChild(el);
    });
    track.remove();
    restoreAttributes(container, savedContainer);
  };

  cleanup.controller = controller;
  container[SLIDER_KEY] = cleanup;

  // Only now that `controller` exists can measure() emit with it.
  pos = settings.initialSlide;
  measure();

  return controller;
}

/** A copy of `options` without the undefined entries. */
export function definedOptions(options) {
  const defined = {};
  Object.keys(options || {}).forEach((key) => {
    if (options[key] !== undefined) defined[key] = options[key];
  });
  return defined;
}

/** Get the controller for a container, or null if it has no slider. */
export function getSlider(container) {
  const handle = container && container[SLIDER_KEY];
  return handle ? handle.controller : null;
}

/** Tear down the slider on `container` and restore its original DOM. */
export function clearSlider(container) {
  teardown(container, SLIDER_KEY);
}
