/*!
 * slider-js/thumbs — one slider steering another
 * Kenneth D'silva (Modracx), Copyright (c) 2026
 * Licensed under the MIT License – https://opensource.org/licenses/MIT
 */
import { restoreAttributes, saveAttributes } from "./core.js";

const THUMB_ATTRS = ["role", "tabindex", "aria-current"];

/**
 * Make the slides of `thumbs` pick the slide shown by `controller`, and keep
 * the matching thumbnail marked and in view. Both are slider controllers.
 * Returns a cleanup function, also registered with both controllers.
 */
export function attachThumbs(controller, thumbs) {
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
