import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { registerServiceWorker } from "./pushClient";
import { prefetchHref } from "./routeChunks";
import { watchForNewBuild } from "./buildUpdate";
import { guardFileDrops } from "./dropGuard";
import { watchScrollbarStyle } from "./scrollbars";
import "./theme.css";
import "./components/agent-name.css";
import "./phone.css";
import "./workspace-design.css";
import "./tablet.css";
watchScrollbarStyle();
guardFileDrops();
prefetchHref(window.location.hash);
createRoot(document.getElementById("root")!).render(<React.StrictMode>
    <App />
  </React.StrictMode>);
registerServiceWorker();
watchForNewBuild();
