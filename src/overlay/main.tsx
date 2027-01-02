import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initServices } from "../services";
import "../index.css";
import { OverlayWindowApp } from "./OverlayWindowApp";

const services = initServices();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OverlayWindowApp services={services} />
  </StrictMode>,
);
