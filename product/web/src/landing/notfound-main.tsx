// The 404 page: the site's chrome around the way back.
import "@/app/polyfills";
import "@/styles/theme.css";

void Promise.all([import("./boot"), import("./NotFoundPage")]).then(([b, p]) =>
  b.boot(document.getElementById("root")!, <p.NotFoundPage />),
);
