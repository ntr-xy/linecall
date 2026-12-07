// The docs page: the cabinet's service manual, over the same live data as the landing page.
import "@/app/polyfills";
import "@/styles/theme.css";

void Promise.all([import("./boot"), import("./Docs")]).then(([b, d]) =>
  b.boot(document.getElementById("root")!, <d.Docs />),
);
