// Where Saltglass stands on Steam. Change this one word and the homepage,
// the portfolio and the cabin all follow:
//   "soon"      the Steam page isn't public yet: no link
//   "wishlist"  the Steam page is public, the game isn't out
//   "out"       the game is out
window.SALTGLASS_STEAM = (stage => {
  const page = "https://store.steampowered.com/app/6046430/Saltglass/";
  const soon = { label: "Coming January 2027", note: "Coming to Steam in January 2027" };
  return {
    soon:     { ...soon, link: null, linkText: "" },
    wishlist: { ...soon, link: page, linkText: "Wishlist on Steam" },
    out:      { label: "Out on Steam", note: "Out on Steam", link: page, linkText: "Get it on Steam" }
  }[stage];
})("soon");
