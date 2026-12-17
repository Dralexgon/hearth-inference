// The account menu's animation, the same as on Alex's portal (and the wiki, the models monitor, Fireside):
// the menu grows out of the round button, first sideways along its header row, then down; the picture slides
// from the button to its place in the header, the name fades in, and a cross takes the button's place.
// Closing plays it backwards, a click halfway turns it around. Also closes on a click elsewhere or Escape.
//
// A classic script: accountMotion is a global for app.js.
//
// `details`: a <summary> holding the picture (an <img> or .avatar), then the menu, whose first child is the
// header row (the picture, then the name). The menu is moved so the two pictures sit on the same row (its
// top / right are set here), the header keeps its right end free for the cross, and `is-open` is on `details`
// from the click on (the CSS shows the cross with it). The CSS puts the summary above the menu.

const SMOOTH = "cubic-bezier(0.22, 1, 0.36, 1)";
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

function accountMotion(details, ms = 340) {
  const summary = details.querySelector("summary");
  const menu = summary.nextElementSibling;
  const head = menu.firstElementChild;
  const pic = () => summary.querySelector("img, .avatar");
  // The cross: added here, unless the page has it already (React owns the wiki's summary)
  let cross = summary.querySelector(".menu-close");
  const added = !cross;
  if (!cross) {
    cross = document.createElement("span");
    cross.className = "menu-close";
    cross.setAttribute("aria-hidden", "true");
    cross.append(document.createElement("i"), document.createElement("i"));
    summary.append(cross);
  }

  let want = details.open;
  let anims = [];

  // The header's picture on the button's row, as far from the menu's right edge as from its top
  function place() {
    menu.style.top = menu.style.right = head.style.paddingRight = "";
    const p = pic().getBoundingClientRect(), hp = head.firstElementChild.getBoundingClientRect();
    const m = menu.getBoundingClientRect(), h = head.getBoundingClientRect(), cs = getComputedStyle(menu);
    const inset = hp.top + hp.height / 2 - m.top;
    menu.style.top = `${parseFloat(cs.top) + p.top + p.height / 2 - (hp.top + hp.height / 2)}px`;
    menu.style.right = `${parseFloat(cs.right) - (p.left + p.width / 2 + inset - m.right)}px`;
    head.style.paddingRight = `${inset + p.width / 2 + 6 - (m.right - h.right)}px`;
  }

  function animations() {
    place();
    const headPic = head.firstElementChild, who = head.children[1];
    const from = pic().getBoundingClientRect(), to = headPic.getBoundingClientRect();
    const m = menu.getBoundingClientRect(), h = head.getBoundingClientRect();
    const timing = { duration: ms, fill: "both" };
    const all = "inset(-60px round 0px)"; // -60px: room for the shadow
    return [
      // A circle on the button, the header row (sideways), then all of it (down)
      menu.animate([
        { offset: 0, easing: SMOOTH, clipPath: `inset(${from.top - m.top}px ${m.right - from.right}px ${m.bottom - from.bottom}px ${from.left - m.left}px round ${from.width / 2}px)` },
        { offset: 0.65, easing: SMOOTH, clipPath: `inset(-60px -60px ${m.bottom - h.bottom}px -60px round 0px)` },
        { offset: 1, clipPath: all },
      ], timing),
      // The picture, from the button to its place
      headPic.animate([
        { offset: 0, easing: "cubic-bezier(0.34, 1.3, 0.64, 1)", transformOrigin: "0 0",
          transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width})` },
        { offset: 0.6, transformOrigin: "0 0", transform: "none" },
        { offset: 1, transformOrigin: "0 0", transform: "none" },
      ], timing),
      // The name, once the picture is in place
      ...(who ? [who.animate([
        { offset: 0, opacity: 0, transform: "translateX(-8px)" },
        { offset: 0.4, opacity: 0, transform: "translateX(-8px)", easing: SMOOTH },
        { offset: 0.9, opacity: 1, transform: "none" },
        { offset: 1, opacity: 1, transform: "none" },
      ], timing)] : []),
      // The rest, while it unrolls
      ...[...menu.children].filter((c) => c !== head).map((c) => c.animate([
        { offset: 0, opacity: 0 }, { offset: 0.65, opacity: 0 }, { offset: 1, opacity: 1 },
      ], timing)),
    ];
  }

  /** Opens or closes it; `instant`: without the animation (e.g. a dialog opens from the menu). */
  function set(open, instant = false) {
    if (open === want && !instant) return;
    want = open;
    details.classList.toggle("is-open", open);
    if (instant || reduceMotion.matches) {
      anims.forEach((a) => a.cancel());
      anims = [];
      details.open = open;
      if (open) place();
      return;
    }
    if (anims.length) anims.forEach((a) => a.reverse()); // turned around halfway
    else {
      details.open = true;
      anims = animations();
      if (!open) anims.forEach((a) => a.reverse());
    }
    Promise.all(anims.map((a) => a.finished)).then(() => {
      if (want !== open) return;
      anims.forEach((a) => a.cancel());
      anims = [];
      details.open = open;
    }, () => {});
  }

  const onSummary = (e) => { e.preventDefault(); set(!want); };
  const onClick = (e) => { if (want && !details.contains(e.target)) set(false); };
  const onKey = (e) => {
    if (e.key !== "Escape" || !want) return;
    set(false);
    summary.focus();
  };
  summary.addEventListener("click", onSummary);
  document.addEventListener("click", onClick);
  document.addEventListener("keydown", onKey);
  return {
    set,
    isOpen: () => want,
    destroy() {
      summary.removeEventListener("click", onSummary);
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKey);
      anims.forEach((a) => a.cancel());
      if (added) cross.remove();
    },
  };
}

// Theme switch, as on Alex's portal: the new theme spreads in a circle from the clicked button over the page
// (a view transition; the CSS turns off its default cross-fade). `apply` changes the theme; without a button,
// support or motion, it just runs.
function revealTheme(button, apply) {
  if (!button || !document.startViewTransition || reduceMotion.matches) return apply();
  const b = button.getBoundingClientRect();
  const x = b.left + b.width / 2, y = b.top + b.height / 2;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  document.startViewTransition(apply).ready.then(() => document.documentElement.animate(
    { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
    { duration: 500, easing: SMOOTH, pseudoElement: "::view-transition-new(root)" }));
}
