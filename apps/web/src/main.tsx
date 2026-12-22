import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { AuthProvider } from "./auth";
import { ConfirmDialogProvider } from "./components/ConfirmDialog";
import { ToastHost } from "./toast";
import { MotionConfig } from "motion/react";
import { applyAppearance, readAppearance } from "./accent-themes";
import { applyEffect, installTouchLight, readEffect } from "./material";
import "./styles.css";
import "./workspace.css";
import "./material.css";
import "./filter-bar.css";
import "./provider-settings.css";
import "./forms-settings.css";
import "./traffic-audit.css";
import "./knowledge-workspace.css";
import "./interactions.css";
import "./ux-hierarchy.css";
import "./components/delivery-automation/delivery-automation.css";
import "./components/goal-autopilot/goal-autopilot.css";

applyEffect(readEffect());
installTouchLight();

const system = matchMedia("(prefers-color-scheme: dark)");
const syncAppearance = () => applyAppearance(readAppearance(), system.matches);
syncAppearance();
system.addEventListener("change", syncAppearance);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user" transition={{ type: "spring", stiffness: 500, damping: 45 }}>
    <BrowserRouter>
      <AuthProvider>
        <ConfirmDialogProvider>
          <App />
          <ToastHost />
        </ConfirmDialogProvider>
      </AuthProvider>
    </BrowserRouter>
    </MotionConfig>
  </StrictMode>,
);

// probe(#836): sample marker 1
