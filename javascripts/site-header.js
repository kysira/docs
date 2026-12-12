// The merged header (overrides/main.html) lives outside the regions Material
// swaps on instant navigation, so its page-relative `docs:` links would keep
// the href computed for whichever page was loaded first. Re-resolve them
// against the site root (__md_scope) on every page view.
document$.subscribe(function () {
  document.querySelectorAll(".site-header [data-docs-path]").forEach(function (a) {
    a.href = new URL(a.getAttribute("data-docs-path"), __md_scope).href;
  });
});

// Header dropdowns: disclosure buttons. CSS handles hover; this adds click /
// Enter / Space toggling, Escape to close, and closing when focus or a click
// leaves the menu, so keyboard, touch and screen-reader users can open them.
(function () {
  var items = document.querySelectorAll(".site-header__item--menu");
  function setOpen(item, open) {
    item.querySelector("button").setAttribute("aria-expanded", open ? "true" : "false");
  }
  function closeAll(except) {
    items.forEach(function (item) { if (item !== except) setOpen(item, false); });
  }
  items.forEach(function (item) {
    var button = item.querySelector("button");
    button.addEventListener("click", function () {
      var open = button.getAttribute("aria-expanded") !== "true";
      closeAll(item);
      setOpen(item, open);
    });
    item.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { setOpen(item, false); button.focus(); }
    });
    item.addEventListener("focusout", function (e) {
      if (!item.contains(e.relatedTarget)) setOpen(item, false);
    });
  });
  document.addEventListener("click", function (e) {
    if (!e.target.closest(".site-header__item--menu")) closeAll(null);
  });
})();
