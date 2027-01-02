import "./polyfills.js";
import { sendFrameDiagnostics } from "./lib/frame-diagnostics.js";
import { isFramedWindow } from "./lib/framed-window.js";

sendFrameDiagnostics();

const root = document.getElementById("root");
if (!root) {
  throw new Error("Gram could not find the #root element");
}

if (isFramedWindow()) {
  const [{ createRoot }, { StrictMode }, { FramedAppInterstitial }] = await Promise.all([
    import("react-dom/client"),
    import("react"),
    import("./components/FramedAppInterstitial.js"),
  ]);
  createRoot(root).render(
    <StrictMode>
      <FramedAppInterstitial />
    </StrictMode>,
  );
} else {
  const { bootSignedInApp } = await import("./boot-app.js");
  await bootSignedInApp(root);
}
