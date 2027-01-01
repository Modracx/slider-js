/*!
 * jQuery slider — content carousel / slideshow
 * Kenneth D'silva (Modracx), Copyright (c) 2026
 * Licensed under the MIT License – https://opensource.org/licenses/MIT
 *
 * Standalone file, needs jQuery. Registers $.fn.Slider.
 */
(function ($) {
  /* ---------------------------------------------------------------- *
   * core
   * ---------------------------------------------------------------- */

  /** Teardown handle stashed on the container element. */
  const SLIDER_KEY = Symbol.for("slider-js.slider");

  function createElement(tag, style = {}) {
    const el = document.createElement(tag);
    Object.assign(el.style, style);
    return el;
  }

  function clamp(value, min, max) {
    return value < min ? min : value > max ? max : value;
  }

  /** Wrap `i` into [0, length). Handles negatives, unlike a bare `%`. */
  function wrapIndex(i, length) {
    if (!(length > 0)) return 0;
    return ((i % length) + length) % length;
  }

  /**
   * True when `el` renders right-to-left. In an RTL flex row the first child is
   * the rightmost one, which inverts both the measurement and the transform.
   */
  function isRTL(el) {
    if (typeof getComputedStyle !== "function") return false;
    return getComputedStyle(el).direction === "rtl";
  }

  const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

  function prefersReducedMotion() {
    // matchMedia is missing in jsdom and old embedded webviews; assume motion is
    // fine there rather than silently refusing to animate.
    if (typeof window === "undefined" || !window.matchMedia) return false;
    return window.matchMedia(REDUCED_MOTION_QUERY).matches;
  }

  /** Subscribe to reduced-motion changes. Returns an unsubscribe function. */
  function watchReducedMotion(callback) {
    if (typeof window === "undefined" || !window.matchMedia) return function () {};
    const mq = window.matchMedia(REDUCED_MOTION_QUERY);
    const handler = function (e) {
      callback(e.matches);
    };
    // Safari < 14 only has the deprecated addListener form.
    if (mq.addEventListener) {
      mq.addEventListener("change", handler);
      return function () {
        mq.removeEventListener("change", handler);
      };
    }
    mq.addListener(handler);
    return function () {
      mq.removeListener(handler);
    };
  }

  /**
   * The smallest event emitter that does the job. The navigation and control
   * layers are built on top of the engine rather than inside it, so they need a
   * way to hear about index changes without polling.
   */
  function createEmitter() {
    const handlers = Object.create(null);

    return {
      on(name, fn) {
        (handlers[name] || (handlers[name] = [])).push(fn);
        return function off() {
          const list = handlers[name];
          if (!list) return;
          const i = list.indexOf(fn);
          if (i !== -1) list.splice(i, 1);
        };
      },
      /** Returns false when any handler did, which vetoes a "before" event. */
      emit(name, payload) {
        const list = handlers[name];
        if (!list) return true;
        let allowed = true;
        // Copy first: a handler is allowed to unsubscribe itself.
        list.slice().forEach((fn) => {
          if (fn(payload) === false) allowed = false;
        });
        return allowed;
      },
      clear() {
        Object.keys(handlers).forEach((k) => delete handlers[k]);
      },
    };
  }

  /** Snapshot attributes so they can be put back exactly as the author had them. */
  function saveAttributes(el, names) {
    const saved = {};
    names.forEach((name) => (saved[name] = el.getAttribute(name)));
    return saved;
  }

  /** Undo everything written to the attributes captured by saveAttributes(). */
  function restoreAttributes(el, saved) {
    Object.keys(saved).forEach((name) => {
      if (saved[name] !== null) el.setAttribute(name, saved[name]);
      // Chrome leaves `style=""` behind unless the attribute is read first.
      else if (el.hasAttribute(name)) el.removeAttribute(name);
    });
  }

  /** Run and drop the teardown stored under `key`, if any. */
  function teardown(container, key) {
    if (container && container[key]) {
      container[key]();
      delete container[key];
    }
  }

  /* ---------------------------------------------------------------- *
   * slider
   * ---------------------------------------------------------------- */

  const sliderDefaults = {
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
  function createSlider(container, options = {}) {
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
  function definedOptions(options) {
    const defined = {};
    Object.keys(options || {}).forEach((key) => {
      if (options[key] !== undefined) defined[key] = options[key];
    });
    return defined;
  }

  /** Get the controller for a container, or null if it has no slider. */
  function getSlider(container) {
    const handle = container && container[SLIDER_KEY];
    return handle ? handle.controller : null;
  }

  /** Tear down the slider on `container` and restore its original DOM. */
  function clearSlider(container) {
    teardown(container, SLIDER_KEY);
  }

  /* ---------------------------------------------------------------- *
   * navigation
   * ---------------------------------------------------------------- */

  const navigationDefaults = {
    /** Render previous/next buttons. */
    arrows: true,
    /** Render a dot per page. */
    dots: true,
    /** Accessible names for the arrows. */
    arrowLabels: { prev: "Previous slide", next: "Next slide" },
    /** Builds a dot's accessible name. */
    dotLabel: (page, pages) => `Go to slide ${page + 1} of ${pages}`,
    /**
     * Announce the active slide to screen readers as it changes. Off while
     * autoplay is running, since an unprompted announcement every few seconds
     * is hostile.
     */
    announce: true,
    /** Show a "2 / 6" counter. */
    counter: false,
    /** Builds its text. */
    counterFormat: (index, length) => `${index + 1} / ${length}`,
  };

  const ARROW_BASE = {
    position: "absolute",
    top: "50%",
    transform: "translateY(-50%)",
    zIndex: "10",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "36px",
    height: "36px",
    padding: "0",
    borderRadius: "50%",
    border: "1px solid rgba(127, 127, 127, 0.45)",
    background: "rgba(20, 20, 20, 0.62)",
    color: "#fff",
    font: "inherit",
    fontSize: "15px",
    lineHeight: "1",
    cursor: "pointer",
  };

  /**
   * Attach arrows and dots to an existing slider `controller`.
   * Returns a cleanup function, also registered with the controller so
   * `destroy()` removes this chrome too.
   */
  function attachNavigation(controller, options = {}) {
    if (!controller) throw new TypeError("attachNavigation: controller is required");
    const settings = { ...navigationDefaults, ...options };
    const container = controller.container;
    const nodes = [];
    const offs = [];

    let prevBtn = null;
    let nextBtn = null;
    let dotsBar = null;
    let live = null;
    let counter = null;
    const vertical = controller.vertical;

    function chrome(el) {
      // Marks our own UI so the drag layer and measurement ignore it.
      el.dataset.sliderChrome = "";
      container.appendChild(el);
      nodes.push(el);
      return el;
    }

    if (settings.arrows) {
      const rtl = getComputedStyle(container).direction === "rtl";
      const place = (end) => {
        if (!vertical) return { [end !== rtl ? "right" : "left"]: "8px" };
        return {
          top: end ? "" : "8px",
          bottom: end ? "8px" : "",
          left: "50%",
          transform: "translateX(-50%) rotate(90deg)",
        };
      };
      const glyph = (end) => (end !== (rtl && !vertical) ? "›" : "‹");

      prevBtn = createElement("button", { ...ARROW_BASE, ...place(false) });
      prevBtn.type = "button";
      prevBtn.textContent = glyph(false);
      prevBtn.setAttribute("aria-label", settings.arrowLabels.prev);
      prevBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        controller.prev();
      });
      chrome(prevBtn);

      nextBtn = createElement("button", { ...ARROW_BASE, ...place(true) });
      nextBtn.type = "button";
      nextBtn.textContent = glyph(true);
      nextBtn.setAttribute("aria-label", settings.arrowLabels.next);
      nextBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        controller.next();
      });
      chrome(nextBtn);
    }

    if (settings.dots) {
      dotsBar = createElement("div", {
        position: "absolute",
        ...(vertical
          ? { top: "0", bottom: "0", right: "8px", flexDirection: "column" }
          : { left: "0", right: "0", bottom: "8px" }),
        zIndex: "10",
        display: "flex",
        gap: "8px",
        justifyContent: "center",
        alignItems: "center",
      });
      dotsBar.setAttribute("role", "tablist");
      dotsBar.setAttribute("aria-label", "Choose slide");
      if (vertical) dotsBar.setAttribute("aria-orientation", "vertical");
      chrome(dotsBar);
    }

    if (settings.counter) {
      counter = createElement("div", {
        position: "absolute",
        bottom: "8px",
        left: "8px",
        zIndex: "10",
        padding: "3px 9px",
        borderRadius: "999px",
        background: "rgba(20, 20, 20, 0.62)",
        color: "#fff",
        fontSize: "12px",
        lineHeight: "1.5",
        fontVariantNumeric: "tabular-nums",
        pointerEvents: "none",
      });
      counter.dataset.sliderCounter = "";
      // Slides are labelled "2 of 6" already, and the live region says it too.
      counter.setAttribute("aria-hidden", "true");
      chrome(counter);
    }

    if (settings.announce) {
      // Visually hidden, but not display:none — that would silence it.
      live = createElement("div", {
        position: "absolute",
        width: "1px",
        height: "1px",
        margin: "-1px",
        padding: "0",
        border: "0",
        overflow: "hidden",
        clip: "rect(0 0 0 0)",
        clipPath: "inset(50%)",
        whiteSpace: "nowrap",
      });
      live.setAttribute("aria-live", "polite");
      live.setAttribute("aria-atomic", "true");
      chrome(live);
    }

    function buildDots() {
      if (!dotsBar) return;
      const pages = controller.pages;
      // Rebuild only when the count changed; otherwise reuse and just restyle.
      if (dotsBar.children.length !== pages) {
        dotsBar.textContent = "";
        for (let p = 0; p < pages; p++) {
          const dot = createElement("button", {
            width: "9px",
            height: "9px",
            padding: "0",
            borderRadius: "50%",
            border: "0",
            cursor: "pointer",
            background: "rgba(255, 255, 255, 0.4)",
            transition: "background 150ms, transform 150ms",
          });
          dot.type = "button";
          dot.dataset.sliderChrome = "";
          dot.dataset.page = String(p);
          dot.setAttribute("role", "tab");
          dot.setAttribute("aria-label", settings.dotLabel(p, pages));
          dot.addEventListener("click", (e) => {
            e.stopPropagation();
            controller.goToPage(p);
          });
          dotsBar.appendChild(dot);
        }
      }
      syncDots();
    }

    function syncDots() {
      if (!dotsBar) return;
      const active = controller.page;
      // Roving tabindex: focus has to move along with the one tabbable dot.
      const hadFocus = dotsBar.contains(document.activeElement);
      Array.prototype.slice.call(dotsBar.children).forEach((dot, p) => {
        const on = p === active;
        dot.setAttribute("aria-selected", String(on));
        dot.tabIndex = on ? 0 : -1;
        dot.style.background = on ? "#fff" : "rgba(255, 255, 255, 0.4)";
        dot.style.transform = on ? "scale(1.25)" : "scale(1)";
      });
      if (hadFocus && dotsBar.children[active]) {
        dotsBar.children[active].focus({ preventScroll: true });
      }
    }

    function syncArrows() {
      if (!prevBtn) return;
      const back = !controller.canGoPrev;
      const fwd = !controller.canGoNext;
      prevBtn.disabled = back;
      nextBtn.disabled = fwd;
      prevBtn.style.opacity = back ? "0.35" : "1";
      nextBtn.style.opacity = fwd ? "0.35" : "1";
      prevBtn.style.cursor = back ? "default" : "pointer";
      nextBtn.style.cursor = fwd ? "default" : "pointer";
    }

    function announce() {
      // Silent while autoplay drives the change: the user did not ask for it.
      if (!live || controller.autoplayRunning) return;
      live.textContent = `Slide ${controller.index + 1} of ${controller.length}`;
    }

    function syncCounter() {
      if (!counter) return;
      counter.textContent = controller.length
        ? settings.counterFormat(controller.index, controller.length)
        : "";
    }

    function syncAll() {
      syncCounter();
      syncArrows();
      syncDots();
    }

    offs.push(
      controller.on("change", () => {
        syncAll();
        announce();
      })
    );
    offs.push(
      controller.on("update", () => {
        buildDots();
        syncArrows();
        syncCounter();
      })
    );

    buildDots();
    syncArrows();
    syncCounter();

    const cleanup = function () {
      offs.forEach((off) => off());
      offs.length = 0;
      nodes.forEach((el) => el.remove());
      nodes.length = 0;
      controller.removeCleanup(cleanup);
    };

    controller.addCleanup(cleanup);
    return cleanup;
  }

  /* ---------------------------------------------------------------- *
   * controls
   * ---------------------------------------------------------------- */

  const controlDefaults = {
    /** Swipe/drag between slides with mouse, touch or pen. */
    draggable: true,
    /** Px dragged before it counts as a swipe rather than a click. */
    dragThreshold: 5,
    /**
     * Fraction of a slide that must be dragged to advance on release.
     * A fast flick advances regardless — see `flickVelocity`.
     */
    dragRatio: 0.25,
    /** Px/second above which a release advances no matter how short the drag. */
    flickVelocity: 400,
    /** Arrow keys move between slides once the carousel has focus. */
    keyboard: true,
    /** Move with a trackpad swipe or mouse wheel along the slider's axis. */
    wheel: false,
    /** Advance every N ms. `0` or `false` disables it. */
    autoplay: 0,
    /**
     * What autoplay does when it reaches the last slide of a non-looping
     * carousel: "stop" releases the timer, "rewind" returns to the first slide.
     * Ignored when `loop` is on, where there is no end to reach.
     */
    autoplayEndBehavior: "stop",
    /** Stop autoplay for good on the first real interaction. */
    autoplayStopOnInteraction: true,
    /**
     * Ms to wait before autoplay resumes after an interaction. Only consulted
     * when `autoplayStopOnInteraction` is false; `0` resumes on the next tick.
     */
    autoplayResumeDelay: 0,
    /** Render an accessible play/pause button for autoplay. */
    showPauseButton: false,
    /** Corner for that button. */
    pauseButtonPosition: "bottom-right",
    /** Accessible names for the two button states. */
    pauseButtonLabels: { pause: "Pause autoplay", play: "Resume autoplay" },
    /** Render a progress bar counting down to the next advance. */
    showProgress: false,
    /** Thickness of that bar, in px. */
    progressHeight: 3,
    /** Colour of that bar. */
    progressColor: "rgba(255, 255, 255, 0.85)",
    /** Hold autoplay while the pointer is over the carousel. */
    pauseOnHover: true,
    /** Hold autoplay while something inside has keyboard focus. */
    pauseOnFocus: true,
    /** Hold autoplay while the tab is hidden or the carousel is offscreen. */
    pauseOnHidden: true,
  };

  /** Velocity samples older than this are stale for the flick calculation. */
  const FLICK_WINDOW_MS = 120;

  /** Px of wheel travel that counts as a step. */
  const WHEEL_STEP = 30;
  /** Silence that ends a wheel gesture, inertia included. */
  const WHEEL_IDLE_MS = 150;

  /** Places where dragging and arrow keys already mean something. */
  const EDITABLE =
    'input, select, textarea, [contenteditable]:not([contenteditable="false"])';

  /** Pause reasons set by this layer. */
  const OWN_HOLDS = ["hover", "focus", "hidden", "offscreen", "drag"];

  const BUTTON_CORNERS = {
    "top-left": { top: "8px", left: "8px" },
    "top-right": { top: "8px", right: "8px" },
    "bottom-left": { bottom: "8px", left: "8px" },
    "bottom-right": { bottom: "8px", right: "8px" },
  };

  /** Throw on options that no control could act on. */
  function checkControlOptions(settings) {
    if (["stop", "rewind"].indexOf(settings.autoplayEndBehavior) === -1) {
      throw new TypeError(
        'attachControls: autoplayEndBehavior must be "stop" or "rewind"'
      );
    }
  }

  /**
   * Wire interaction onto an existing slider `controller`.
   * With `stopped`, autoplay waits for the play button instead of starting.
   * Returns a cleanup function, also registered with the controller.
   */
  function attachControls(controller, options = {}, { stopped = false } = {}) {
    if (!controller) throw new TypeError("attachControls: controller is required");
    const settings = { ...controlDefaults, ...options };
    checkControlOptions(settings);
    const container = controller.container;
    const listeners = [];

    function on(target, type, handler, opts) {
      target.addEventListener(type, handler, opts);
      listeners.push(() => target.removeEventListener(type, handler, opts));
    }

    const vertical = controller.vertical;
    /** True when "forward" runs toward the left. */
    const isRTLNow = () =>
      !vertical && getComputedStyle(container).direction === "rtl";
    const along = (e) => (vertical ? e.clientY : e.clientX);

    /* ---------------------------------------------------------------- *
     * Autoplay
     * ---------------------------------------------------------------- */

    let timer = null;
    let waitingForSettle = null; // unsubscribe fn while deferring to a transition
    let running = false;
    let stoppedForGood = false;
    let cycleStart = 0;
    let cycleLength = 0; // what was left of it when it last started counting
    let cycleTotal = 0;
    let pausedByButton = false;
    const offs = [];
    const interval = Number(settings.autoplay) || 0;

    /** Cancel any pending tick without changing whether autoplay is "running". */
    function clearPending() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (waitingForSettle) {
        waitingForSettle();
        waitingForSettle = null;
      }
    }

    /** Begin a fresh cycle. While paused it is only queued, for thaw() to run. */
    function schedule(ms) {
      clearPending();
      if (!interval || stoppedForGood) return;
      running = true;
      cycleTotal = ms == null ? interval : ms;
      cycleLength = cycleTotal;
      if (controller.paused) resetProgress();
      else run();
    }

    /** Count down whatever is left of the current cycle. */
    function run() {
      cycleStart = performance.now();
      startProgress(cycleLength, cycleTotal ? 1 - cycleLength / cycleTotal : 0);
      timer = setTimeout(fire, cycleLength);
    }

    function fire() {
      timer = null;
      // A transition still in flight means the interval is shorter than `speed`.
      // Advancing now would retarget a move nobody has seen finish, so wait.
      if (controller.transitioning) {
        waitingForSettle = controller.on("transitionEnd", () => {
          if (waitingForSettle) waitingForSettle();
          waitingForSettle = null;
          advance();
        });
        return;
      }
      advance();
    }

    function advance() {
      // A non-looping carousel runs out of slides; without this the timer ticks
      // forever against a next() that cannot move.
      if (!controller.settings.loop && !controller.canGoNext) {
        if (settings.autoplayEndBehavior === "rewind") {
          controller.goTo(0);
        } else {
          stopAutoplay();
          return;
        }
      } else {
        // Reduced motion still advances; the engine just skips the animation.
        controller.next();
      }
      schedule();
    }

    function startAutoplay() {
      if (!interval || stoppedForGood || running) return;
      schedule();
    }

    function stopAutoplay() {
      running = false;
      clearPending();
      resetProgress();
      syncButton();
    }

    /**
     * Hold, not stop: `running` stays true and the remaining time carries over,
     * so a hover does not hand the user a fresh full interval. Driven by the
     * controller's events, so a caller's own pause()/resume() works too.
     */
    function freeze() {
      // Already frozen: a second reason must not subtract the elapsed time again.
      if (timer === null && !waitingForSettle) return;
      cycleLength =
        timer === null ? 0 : Math.max(0, cycleLength - (performance.now() - cycleStart));
      clearPending();
      freezeProgress();
    }

    function thaw() {
      if (!running || stoppedForGood || timer !== null || waitingForSettle) return;
      run();
    }

    const holdAutoplay = (reason) => controller.pause(reason);
    const releaseAutoplay = (reason) => controller.resume(reason);

    /** A real interaction ends autoplay permanently, or pauses it for a while. */
    function noteInteraction() {
      if (!interval) return;
      if (settings.autoplayStopOnInteraction) {
        stoppedForGood = true;
        stopAutoplay();
        return;
      }
      // The user pressed pause; moving a slide is not a request to play again.
      if (pausedByButton) return;
      if (settings.autoplayResumeDelay > 0) {
        schedule(settings.autoplayResumeDelay);
      } else {
        schedule();
      }
    }

    // Exposed so the navigation layer can stay quiet while autoplay drives.
    Object.defineProperty(controller, "autoplayRunning", {
      configurable: true,
      get: () => running,
    });
    // For layers whose interaction happens outside this container.
    controller.noteInteraction = noteInteraction;

    /* ---------------------------------------------------------------- *
     * Autoplay chrome: play/pause button and progress bar
     * ---------------------------------------------------------------- */

    let pauseButton = null;
    let progressBar = null;

    function syncButton() {
      if (!pauseButton) return;
      // Reflects the user's intent, not the aggregate: a carousel resting
      // because it is hovered or offscreen still reads as playing, so the
      // control does not flip under the user's own cursor.
      const off = stoppedForGood || !running;
      pauseButton.textContent = off ? "▶" : "❚❚";
      pauseButton.setAttribute(
        "aria-label",
        off ? settings.pauseButtonLabels.play : settings.pauseButtonLabels.pause
      );
      pauseButton.setAttribute("aria-pressed", String(off));
    }

    function buildPauseButton() {
      pauseButton = createElement("button", {
        position: "absolute",
        zIndex: "11",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: "28px",
        height: "28px",
        padding: "0",
        borderRadius: "50%",
        border: "1px solid rgba(127, 127, 127, 0.45)",
        background: "rgba(20, 20, 20, 0.62)",
        color: "#fff",
        font: "inherit",
        fontSize: "10px",
        lineHeight: "1",
        cursor: "pointer",
        ...(BUTTON_CORNERS[settings.pauseButtonPosition] || BUTTON_CORNERS["bottom-right"]),
      });
      pauseButton.type = "button";
      pauseButton.dataset.sliderChrome = "";
      // Not "interaction" in the stop-on-interaction sense: this button *is* the
      // autoplay control, so it must not trip the handler that kills autoplay.
      pauseButton.dataset.sliderAutoplayToggle = "";
      pauseButton.addEventListener("click", (e) => {
        e.stopPropagation();
        if (stoppedForGood || !running) {
          // The button is an explicit request, so it also undoes a permanent
          // stop — otherwise "play" would be a dead control.
          stoppedForGood = false;
          pausedByButton = false;
          schedule();
        } else {
          pausedByButton = true;
          stopAutoplay();
        }
        syncButton();
      });
      container.appendChild(pauseButton);
      listeners.push(() => pauseButton.remove());
    }

    function buildProgressBar() {
      const rtl = getComputedStyle(container).direction === "rtl";
      progressBar = createElement("div", {
        position: "absolute",
        left: "0",
        right: "0",
        bottom: "0",
        height: settings.progressHeight + "px",
        background: settings.progressColor,
        transformOrigin: rtl ? "right center" : "left center",
        transform: "scaleX(0)",
        zIndex: "11",
        pointerEvents: "none",
      });
      progressBar.dataset.sliderChrome = "";
      progressBar.dataset.sliderProgress = "";
      container.appendChild(progressBar);
      listeners.push(() => progressBar.remove());
    }

    function startProgress(ms, from) {
      if (!progressBar) return;
      progressBar.style.transition = "none";
      progressBar.style.transform = `scaleX(${from})`;
      // Commit the reset before starting the run, or the browser coalesces both
      // into one style change and nothing animates.
      void progressBar.offsetWidth;
      progressBar.style.transition = `transform ${ms}ms linear`;
      progressBar.style.transform = "scaleX(1)";
    }

    function freezeProgress() {
      if (!progressBar) return;
      const current = getComputedStyle(progressBar).transform;
      progressBar.style.transition = "none";
      progressBar.style.transform = current === "none" ? "scaleX(0)" : current;
    }

    function resetProgress() {
      if (!progressBar) return;
      progressBar.style.transition = "none";
      progressBar.style.transform = "scaleX(0)";
    }

    if (interval) {
      if (settings.showPauseButton) buildPauseButton();
      if (settings.showProgress) buildProgressBar();

      offs.push(
        controller.on("change", syncButton),
        controller.on("pause", freeze),
        controller.on("resume", thaw)
      );

      if (settings.pauseOnHover) {
        on(container, "pointerenter", () => holdAutoplay("hover"));
        on(container, "pointerleave", () => releaseAutoplay("hover"));
      }
      if (settings.pauseOnFocus) {
        on(container, "focusin", () => holdAutoplay("focus"));
        on(container, "focusout", () => releaseAutoplay("focus"));
      }
      if (settings.pauseOnHidden) {
        const onVisibility = () =>
          document.hidden ? holdAutoplay("hidden") : releaseAutoplay("hidden");
        on(document, "visibilitychange", onVisibility);
        if (document.hidden) holdAutoplay("hidden");

        if (typeof IntersectionObserver !== "undefined") {
          const io = new IntersectionObserver((entries) => {
            entries.forEach((entry) =>
              entry.isIntersecting
                ? releaseAutoplay("offscreen")
                : holdAutoplay("offscreen")
            );
          });
          io.observe(container);
          listeners.push(() => io.disconnect());
        }
      }
      if (stopped) pausedByButton = true;
      else startAutoplay();
      syncButton();
    }

    /* ---------------------------------------------------------------- *
     * Swipe / drag
     * ---------------------------------------------------------------- */

    if (settings.draggable && controller.settings.effect !== "fade") {
      let drag = null;

      const touchAction = container.style.touchAction;
      container.style.touchAction = vertical ? "pan-x" : "pan-y";
      listeners.push(() => (container.style.touchAction = touchAction));

      on(container, "pointerdown", (e) => {
        if (!e.isPrimary || e.button !== 0) return;
        // Arrows and dots handle their own clicks.
        if (e.target.closest("[data-slider-chrome]")) return;
        // Dragging inside a field selects text or moves a range thumb.
        if (e.target.closest(EDITABLE)) return;
        // A slider nested in one of our slides handles its own drags.
        const track = e.target.closest("[data-slider-track]");
        if (track && track !== controller.track) return;
        drag = {
          id: e.pointerId,
          start: along(e),
          moved: false,
          samples: [{ t: e.timeStamp, p: along(e) }],
        };
        holdAutoplay("drag");
      });

      on(container, "pointermove", (e) => {
        if (!drag || e.pointerId !== drag.id) return;
        const delta = along(e) - drag.start;
        if (!drag.moved) {
          if (Math.abs(delta) < settings.dragThreshold) return;
          drag.moved = true;
          drag.userSelect = container.style.userSelect;
          container.style.userSelect = "none";
          // Only now: capturing on pointerdown would retarget a plain click to
          // the container, and links inside slides would stop working.
          container.setPointerCapture(e.pointerId);
          noteInteraction();
        }
        // Dragging right should reveal the previous slide, so the offset the
        // engine applies runs the other way — and inverts again under RTL.
        controller.setDragOffset(isRTLNow() ? -delta : delta);

        drag.samples.push({ t: e.timeStamp, p: along(e) });
        while (
          drag.samples.length > 2 &&
          e.timeStamp - drag.samples[0].t > FLICK_WINDOW_MS
        ) {
          drag.samples.shift();
        }
      });

      /** Px/second along the drag axis over the tail of the gesture. */
      function velocity(d, endTime) {
        if (d.samples.length < 2) return 0;
        const first = d.samples[0];
        const last = d.samples[d.samples.length - 1];
        const ms = (endTime || last.t) - first.t;
        if (ms <= 0) return 0;
        return ((last.p - first.p) / ms) * 1000;
      }

      const endDrag = function (e) {
        if (!drag || e.pointerId !== drag.id) return;
        const moved = drag.moved;
        const delta = along(e) - drag.start;
        const v = velocity(drag, e.timeStamp);
        const userSelect = drag.userSelect;
        drag = null;

        if (container.hasPointerCapture(e.pointerId)) {
          container.releasePointerCapture(e.pointerId);
        }

        if (moved) {
          container.style.userSelect = userSelect;
          // Signed in slide-advance space: positive means "go forward".
          const forward = isRTLNow() ? delta > 0 : delta < 0;
          const distance = Math.abs(delta);
          const speed = Math.abs(v);
          const far = distance > controller.stepSize * settings.dragRatio;
          const fast = speed > settings.flickVelocity;

          // The browser took the gesture over (a vertical scroll, say), and a
          // pointercancel carries no usable coordinates.
          const cancelled = e.type === "pointercancel";
          const possible = forward ? controller.canGoNext : controller.canGoPrev;

          // Each of these also animates the live drag offset back to zero.
          if (!cancelled && possible && (far || fast)) {
            forward ? controller.next() : controller.prev();
          } else {
            // Snap back to where we were.
            controller.goTo(controller.index);
          }

          // A swipe that ends on a link must not also activate it.
          const swallow = function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
          };
          container.addEventListener("click", swallow, { capture: true, once: true });
          requestAnimationFrame(() =>
            container.removeEventListener("click", swallow, { capture: true })
          );
        }

        releaseAutoplay("drag");
      };

      // On the document, since a press can end outside before it is captured.
      on(document, "pointerup", endDrag);
      on(document, "pointercancel", endDrag);
      on(container, "dragstart", (e) => e.preventDefault());
    }

    /* ---------------------------------------------------------------- *
     * Keyboard
     * ---------------------------------------------------------------- */

    if (settings.keyboard) {
      const hadTabIndex = container.hasAttribute("tabindex");
      if (!hadTabIndex) container.setAttribute("tabindex", "0");
      listeners.push(() => {
        if (!hadTabIndex) container.removeAttribute("tabindex");
      });

      on(container, "keydown", (e) => {
        // A nested slider got there first, or it is a browser shortcut.
        if (e.defaultPrevented) return;
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        // Never hijack keys meant for a control the user has focused, except our
        // own dots, where arrow keys are the expected way to move.
        const inControl = e.target.closest("a, button, " + EDITABLE);
        if (inControl && !inControl.hasAttribute("data-slider-chrome")) return;

        const rtl = isRTLNow();
        let handled = true;
        switch (e.key) {
          case vertical ? "ArrowUp" : "ArrowLeft":
            rtl ? controller.next() : controller.prev();
            break;
          case vertical ? "ArrowDown" : "ArrowRight":
            rtl ? controller.prev() : controller.next();
            break;
          case "Home":
            controller.goTo(0);
            break;
          case "End":
            controller.goTo(controller.lastIndex);
            break;
          default:
            handled = false;
        }
        if (handled) {
          e.preventDefault();
          noteInteraction();
        }
      });
    }

    /* ---------------------------------------------------------------- *
     * Wheel
     * ---------------------------------------------------------------- */

    if (settings.wheel) {
      let travel = 0;
      let stepped = false;
      let lastSize = 0;
      let lastTime = -Infinity;

      const onWheel = (e) => {
        if (e.defaultPrevented || e.ctrlKey) return; // ctrl+wheel is zoom
        const across = vertical ? e.deltaX : e.deltaY;
        let delta = vertical ? e.deltaY : e.deltaX;
        // Scrolling the page past a horizontal slider must keep working.
        if (Math.abs(delta) <= Math.abs(across)) return;
        if (e.deltaMode) delta *= WHEEL_STEP; // lines or pages, not px

        const forward = isRTLNow() ? delta < 0 : delta > 0;
        if (e.timeStamp - lastTime > WHEEL_IDLE_MS) {
          travel = 0;
          stepped = false;
          // At the ends a new gesture belongs to the page again.
          if (!(forward ? controller.canGoNext : controller.canGoPrev)) return;
        }
        lastTime = e.timeStamp;
        e.preventDefault();

        // A trackpad keeps sending ever smaller events after the fingers lift.
        // Only a delta that is not fading is a further notch of a real wheel.
        const size = Math.abs(delta);
        const notch = size >= WHEEL_STEP && size >= lastSize;
        lastSize = size;
        if (stepped && !(notch && !controller.transitioning)) return;

        travel += delta;
        if (Math.abs(travel) < WHEEL_STEP) return;
        travel = 0;
        stepped = true;
        noteInteraction();
        forward ? controller.next() : controller.prev();
      };
      on(container, "wheel", onWheel, { passive: false });
    }

    /* ---------------------------------------------------------------- *
     * Arrow and dot clicks also count as interaction
     * ---------------------------------------------------------------- */

    on(
      container,
      "click",
      (e) => {
        if (e.target.closest("[data-slider-autoplay-toggle]")) return;
        if (e.target.closest("[data-slider-chrome]")) noteInteraction();
      },
      true
    );

    const cleanup = function () {
      stopAutoplay();
      offs.forEach((off) => off());
      offs.length = 0;
      listeners.forEach((off) => off());
      listeners.length = 0;
      delete controller.autoplayRunning;
      delete controller.noteInteraction;
      // Our own holds would otherwise outlive the listeners that release them.
      controller.pausedBy
        .filter((reason) => OWN_HOLDS.indexOf(reason) !== -1)
        .forEach((reason) => controller.resume(reason));
      controller.removeCleanup(cleanup);
    };

    controller.addCleanup(cleanup);
    return cleanup;
  }

  /* ---------------------------------------------------------------- *
   * thumbs
   * ---------------------------------------------------------------- */

  const THUMB_ATTRS = ["role", "tabindex", "aria-current"];

  /**
   * Make the slides of `thumbs` pick the slide shown by `controller`, and keep
   * the matching thumbnail marked and in view. Both are slider controllers.
   * Returns a cleanup function, also registered with both controllers.
   */
  function attachThumbs(controller, thumbs) {
    if (!controller) throw new TypeError("attachThumbs: controller is required");
    if (!thumbs || !thumbs.container || thumbs === controller) {
      throw new TypeError("attachThumbs: a second slider controller is required");
    }
    const saved = new Map();

    function pick(index) {
      if (index < 0 || index >= controller.length) return;
      // Defined by the control layer: choosing a slide ends autoplay.
      if (controller.noteInteraction) controller.noteInteraction();
      controller.goTo(index);
    }

    function indexOf(target) {
      return thumbs.slides.findIndex((el) => el.contains(target));
    }

    function onClick(e) {
      pick(indexOf(e.target));
    }

    function onKeydown(e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      const index = thumbs.slides.indexOf(e.target);
      if (index === -1) return; // a link or button inside handles its own keys
      e.preventDefault();
      pick(index);
    }

    function mark() {
      thumbs.slides.forEach((el, i) => {
        if (!saved.has(el)) {
          saved.set(el, saveAttributes(el, THUMB_ATTRS));
          if (!el.querySelector("a, button, input, select, textarea")) {
            el.setAttribute("role", "button");
            el.tabIndex = 0;
          }
        }
        // "slide" would hide the fact that this one is a button.
        if (el.getAttribute("role") === "button") {
          el.removeAttribute("aria-roledescription");
        }
        if (i === controller.index) el.setAttribute("aria-current", "true");
        else el.removeAttribute("aria-current");
        el.style.cursor = "pointer";
        if (thumbs.settings.effect !== "fade") {
          el.style.opacity = i === controller.index ? "1" : "0.55";
        }
      });
    }

    /** Bring the active thumbnail to the middle of the strip. */
    function follow() {
      mark();
      if (controller.index >= thumbs.length) return;
      const visible = thumbs.slides.filter(
        (el) => el.getAttribute("aria-hidden") !== "true"
      ).length;
      const before = thumbs.settings.centered ? 0 : Math.floor((visible - 1) / 2);
      const target = controller.index - before;
      thumbs.goTo(thumbs.settings.loop ? target : Math.max(0, target));
    }

    thumbs.container.addEventListener("click", onClick);
    thumbs.container.addEventListener("keydown", onKeydown);
    const offs = [
      controller.on("change", follow),
      controller.on("update", mark),
      thumbs.on("update", mark),
    ];
    follow();

    const cleanup = function () {
      offs.forEach((off) => off());
      offs.length = 0;
      thumbs.container.removeEventListener("click", onClick);
      thumbs.container.removeEventListener("keydown", onKeydown);
      saved.forEach((attrs, el) => {
        restoreAttributes(el, attrs);
        el.style.cursor = "";
        if (thumbs.settings.effect !== "fade") el.style.opacity = "";
      });
      saved.clear();
      controller.removeCleanup(cleanup);
      thumbs.removeCleanup(cleanup);
    };
    controller.addCleanup(cleanup);
    thumbs.addCleanup(cleanup);
    return cleanup;
  }

  /* ---------------------------------------------------------------- *
   * autoinit
   * ---------------------------------------------------------------- */

  /** Elements carrying this attribute are picked up by autoInit(). */
  const AUTO_SELECTOR = "[data-slider]";

  /** Our own markers, which must never be read back as options. */
  const RESERVED = [
    "slider",
    "sliderTrack",
    "sliderClone",
    "sliderCloneOf",
    "sliderChrome",
  ];

  /** "3" -> 3, "false" -> false, "" -> true, JSON -> object, "auto" -> "auto". */
  function coerce(raw) {
    if (raw === "") return true; // bare `data-slider-loop` reads as on
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "null") return null;

    // Structured values such as breakpoints have to survive a data attribute.
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch (e) {
        throw new SyntaxError(`slider-js: expected JSON in a data attribute, got ${raw}`);
      }
    }

    const n = Number(raw);
    return trimmed !== "" && !Number.isNaN(n) ? n : raw;
  }

  /** sliderSlidesPerView -> slidesPerView */
  function optionName(datasetKey) {
    const rest = datasetKey.slice("slider".length);
    return rest.charAt(0).toLowerCase() + rest.slice(1);
  }

  /**
   * Read options off an element's data attributes.
   *
   * `data-slider` may hold a JSON object; individual `data-slider-*` attributes
   * are merged over it, which is easier to produce from a CMS field than
   * embedded JSON:
   *
   *   <div data-slider='{"speed":500}' data-slider-loop>
   *   <div data-slider data-slider-slides-per-view="3" data-slider-autoplay="4000">
   */
  function readSliderOptions(el) {
    const options = {};

    const json = el.getAttribute("data-slider");
    if (json && json.trim() && json.trim() !== "true") {
      try {
        Object.assign(options, JSON.parse(json));
      } catch (e) {
        throw new SyntaxError(
          `slider-js: data-slider is not valid JSON on <${el.tagName.toLowerCase()}> — ` +
            `received ${json}`
        );
      }
    }

    Object.keys(el.dataset).forEach((key) => {
      if (!key.startsWith("slider") || RESERVED.indexOf(key) !== -1) return;
      options[optionName(key)] = coerce(el.dataset[key]);
    });

    return options;
  }

  /** Elements under `root` that want a slider and do not already have one. */
  function autoTargets(root, hasSlider) {
    const scope = root || document;
    const found = [];
    if (scope.matches && scope.matches(AUTO_SELECTOR)) found.push(scope);
    if (scope.querySelectorAll) {
      Array.prototype.push.apply(
        found,
        Array.prototype.slice.call(scope.querySelectorAll(AUTO_SELECTOR))
      );
    }
    // Skip anything already initialised so autoInit is safe to call repeatedly.
    // Loop clones are copies for show, whatever attributes they carry.
    return found.filter((el) => !hasSlider(el) && !el.closest("[data-slider-clone]"));
  }

  /**
   * Watch `scope` and report `[data-slider]` elements that come, go or change.
   * One element with broken JSON must not stop the rest, so errors are logged.
   */
  function observeTargets(scope, { add, change, remove }) {
    const attempt = (fn, node) => {
      try {
        fn(node);
      } catch (e) {
        console.error(e);
      }
    };
    const each = (node, fn) => {
      if (node.nodeType !== 1) return;
      if (node.matches(AUTO_SELECTOR)) attempt(fn, node);
      node.querySelectorAll(AUTO_SELECTOR).forEach((el) => attempt(fn, el));
    };

    const observer = new MutationObserver((records) => {
      records.forEach((record) => {
        if (record.type === "attributes") {
          attempt(record.target.matches(AUTO_SELECTOR) ? change : remove, record.target);
          return;
        }
        // An element that was only moved is connected again by now.
        record.removedNodes.forEach((node) => {
          if (!node.isConnected) each(node, remove);
        });
        record.addedNodes.forEach((node) => {
          if (node.isConnected) each(node, add);
        });
      });
    });
    observer.observe(scope, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-slider"],
    });
    return () => observer.disconnect();
  }

  /* ---------------------------------------------------------------- *
   * index
   * ---------------------------------------------------------------- */

  const defaults = {
    ...sliderDefaults,
    ...navigationDefaults,
    ...controlDefaults,
    /** Another slider that picks slides: a controller, element or selector. */
    thumbs: null,
  };

  /** The controller behind a `thumbs` option. */
  function resolveThumbs(thumbs) {
    if (thumbs && thumbs.container) return thumbs;
    const el = typeof thumbs === "string" ? document.querySelector(thumbs) : thumbs;
    const existing = getSlider(el);
    if (existing) return existing;
    // Declared in markup, but further down the page than the slider using it.
    if (el && el.matches && el.matches(AUTO_SELECTOR)) return createDeclared(el);
    throw new TypeError("slider-js: thumbs must be another slider, created first");
  }

  /**
   * Build a carousel inside `container`, with navigation and interaction wired.
   * Any slider already on that container is torn down first.
   * Returns the controller: `.next()`, `.prev()`, `.goTo()`, `.destroy()`.
   */
  function create(container, options = {}) {
    const settings = { ...defaults, ...options };
    checkControlOptions(settings);
    const thumbs = settings.thumbs ? resolveThumbs(settings.thumbs) : null;

    // Navigation must be attached before controls: the arrows and dots read
    // `autoplayRunning`, which the control layer defines on the controller.
    const controller = createSlider(container, settings);
    let dropNavigation = attachNavigation(controller, controller.settings);
    let dropControls = attachControls(controller, controller.settings);
    let dropThumbs = thumbs ? attachThumbs(controller, thumbs) : null;

    const setEngineOptions = controller.setOptions;
    controller.setOptions = function (next) {
      const changes = definedOptions(next);
      const touches = (keys) => Object.keys(changes).some((k) => k in keys);
      const reshaped = "effect" in changes || "direction" in changes;
      checkControlOptions({ ...controller.settings, ...changes });
      const nextThumbs = changes.thumbs ? resolveThumbs(changes.thumbs) : null;
      if (getSlider(container) !== controller) return controller; // destroyed

      // Changing, say, the keyboard option must not restart a stopped autoplay.
      const stopped =
        !("autoplay" in changes) &&
        Number(controller.settings.autoplay) > 0 &&
        !controller.autoplayRunning;

      setEngineOptions(changes);
      if (reshaped || touches(navigationDefaults)) {
        dropNavigation();
        dropNavigation = attachNavigation(controller, controller.settings);
      }
      if (reshaped || touches(controlDefaults)) {
        dropControls();
        dropControls = attachControls(controller, controller.settings, { stopped });
      }
      if ("thumbs" in changes) {
        if (dropThumbs) dropThumbs();
        dropThumbs = nextThumbs ? attachThumbs(controller, nextThumbs) : null;
      }
      return controller;
    };
    return controller;
  }

  /** Tear down the slider on `container` and restore its original DOM. */
  function clear(container) {
    clearSlider(container);
  }

  /** Elements set up from their attributes, as opposed to by a create() call. */
  const declared = new WeakSet();

  function createDeclared(el) {
    const controller = create(el, readSliderOptions(el));
    declared.add(el);
    return controller;
  }

  /**
   * Build a carousel on every `[data-slider]` element under `root`, reading its
   * options from data attributes. Already-initialised elements are skipped, so
   * this is safe to call again after inserting content.
   * With `observe`, elements added later are picked up as well.
   *
   *   <div data-slider data-slider-slides-per-view="3" data-slider-loop>
   *
   * Returns the controllers it created.
   */
  function autoInit(root, { observe: watch = false } = {}) {
    // One may have been built along the way, as the thumbs of another.
    const made = autoTargets(root, getSlider).map(
      (el) => getSlider(el) || createDeclared(el)
    );
    if (watch) observe(root);
    return made;
  }

  /** root -> stop, so that observing twice does not do everything twice. */
  const observers = new WeakMap();

  /**
   * Keep `[data-slider]` elements under `root` in step with the DOM: set up new
   * ones, follow changes to the attribute, tear down removed ones. Returns a
   * function that stops watching and leaves existing sliders in place.
   */
  function observe(root) {
    const scope = root || document;
    if (observers.has(scope)) return observers.get(scope);

    const disconnect = observeTargets(scope, {
      add: (node) => autoInit(node),
      change: (el) => {
        const controller = getSlider(el);
        if (!controller) autoInit(el);
        else if (declared.has(el)) controller.setOptions(readSliderOptions(el));
      },
      remove: (el) => {
        if (declared.has(el)) clear(el);
      },
    });
    const stop = function () {
      disconnect();
      observers.delete(scope);
    };
    observers.set(scope, stop);
    autoInit(scope);
    return stop;
  }

  // Declarative setup: anything with [data-slider] starts on its own.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () {
      autoInit(document);
    });
  } else {
    autoInit(document);
  }

  const READERS = {
    get: function (el) {
      return getSlider(el);
    },
    index: function (el) {
      const c = getSlider(el);
      return c ? c.index : -1;
    },
    length: function (el) {
      const c = getSlider(el);
      return c ? c.length : 0;
    },
    page: function (el) {
      const c = getSlider(el);
      return c ? c.page : -1;
    },
  };

  const ACTIONS = {
    next: function (c) {
      c.next();
    },
    prev: function (c) {
      c.prev();
    },
    goTo: function (c, a) {
      c.goTo(a);
    },
    goToPage: function (c, a) {
      c.goToPage(a);
    },
    update: function (c) {
      c.update();
    },
    setOptions: function (c, a) {
      c.setOptions(a);
    },
  };

  $.fn.Slider = function (method, a) {
    if (READERS[method]) {
      return this.length ? READERS[method](this[0]) : null;
    }

    return this.each(function () {
      if (method === "create" || method === undefined) {
        create(this, a);
        return;
      }
      if (method === "clear" || method === "destroy") {
        clear(this);
        return;
      }
      if (ACTIONS[method]) {
        const controller = getSlider(this);
        if (!controller) {
          throw new Error(
            'slider-js: no slider on this element — call .Slider("create") first'
          );
        }
        ACTIONS[method](controller, a);
        return;
      }
      throw new Error(
        'slider-js: unknown method "' + method + '" — expected one of "create", ' +
          '"clear", ' +
          Object.keys(ACTIONS)
            .concat(Object.keys(READERS))
            .map(function (k) {
              return '"' + k + '"';
            })
            .join(", ")
      );
    });
  };

  // Also exposed as a plain object for callers that skip the plugin wrapper.
  $.Slider = {
    create: create,
    clear: clear,
    get: getSlider,
    autoInit: autoInit,
    observe: observe,
    defaults: defaults,
    createSlider: createSlider,
    clearSlider: clearSlider,
    attachNavigation: attachNavigation,
    attachControls: attachControls,
    attachThumbs: attachThumbs,
    prefersReducedMotion: prefersReducedMotion,
    readSliderOptions: readSliderOptions,
  };
})(jQuery);
