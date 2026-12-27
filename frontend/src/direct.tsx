import { createRoot } from "react-dom/client";
import { DirectRoomPage } from "./pages/DirectRoomPage";
import "./styles/global.css";
import "./styles/direct.css";

const root = document.getElementById("root");
if (root) createRoot(root).render(<DirectRoomPage />);
