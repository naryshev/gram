import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { EmbedApp } from "./EmbedApp.js";
import "./embed.css";

const root = document.getElementById("root");
if (!root) {
  throw new Error("Gram embed could not find the #root element");
}

createRoot(root).render(
  <StrictMode>
    <EmbedApp />
  </StrictMode>,
);
