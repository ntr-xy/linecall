// The landing page: the cabinet in attract mode. It reads live data (no wallet, no Solana signing); the app is one
// press away.
import "@/app/polyfills";
import "@/styles/theme.css";

void Promise.all([import("./boot"), import("./Landing")]).then(([b, l]) =>
  b.boot(document.getElementById("root")!, <l.Landing />),
);
