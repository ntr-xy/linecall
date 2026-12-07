import "./polyfills";
import "@/styles/theme.css";

void import("./boot").then((m) => m.boot(document.getElementById("root")!));
