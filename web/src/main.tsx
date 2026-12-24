import "@fontsource-variable/newsreader/wght.css";
import "@fontsource-variable/schibsted-grotesk/wght.css";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { connect } from "./api.ts";
import { App } from "./app.tsx";

const root = createRoot(document.getElementById("root")!);
connect().then(
  () => root.render(<StrictMode><App /></StrictMode>),
  () => root.render(<p className="fatal">The page couldn't load its settings. Reload it in a minute.</p>),
);
