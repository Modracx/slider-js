/*!
 * slider-js
 * Kenneth D'silva (Modracx), Copyright (c) 2026
 * Licensed under the MIT License – https://opensource.org/licenses/MIT
 */
import {
  createSlider,
  clearSlider,
  getSlider,
  definedOptions,
  sliderDefaults,
} from "./slider.js";
import { attachNavigation, navigationDefaults } from "./navigation.js";
import {
  attachControls,
  checkControlOptions,
  controlDefaults,
} from "./controls.js";
import { attachThumbs } from "./thumbs.js";
import {
  AUTO_SELECTOR,
  autoTargets,
  observeTargets,
  readSliderOptions,
} from "./autoinit.js";
import { prefersReducedMotion } from "./core.js";

export {
  createSlider,
  clearSlider,
  getSlider,
  attachNavigation,
  attachControls,
  attachThumbs,
  prefersReducedMotion,
  readSliderOptions,
  AUTO_SELECTOR,
  sliderDefaults,
  navigationDefaults,
  controlDefaults,
};

export const defaults = {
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
export function create(container, options = {}) {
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
export function clear(container) {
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
export function autoInit(root, { observe: watch = false } = {}) {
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
export function observe(root) {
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

const Slider = {
  create,
  clear,
  get: getSlider,
  autoInit,
  observe,
  defaults,
  // granular control
  createSlider,
  clearSlider,
  attachNavigation,
  attachControls,
  attachThumbs,
  // helpers
  prefersReducedMotion,
  readSliderOptions,
};

export default Slider;
