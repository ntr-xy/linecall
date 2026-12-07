// The landing page: the cabinet in attract mode. It reads live data (no wallet, no Solana signing); the app is one
// press away.
import "@/app/polyfills";
import "@/styles/theme.css";

void import("./boot").then((m) => m.boot(document.getElementById("root")!));
