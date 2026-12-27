import { AppFrame, Brand } from "./AppFrame";
import { ShieldCheck } from "lucide-react";
import { Link, NavLink, Outlet } from "react-router-dom";

import { DesktopRuntimeStatusIndicator } from "./DesktopRuntimeStatus";

export function AppShell() {
  return (
    <AppFrame
      brand={
        <Link className="brand" to="/" aria-label="Spectemus Simul, by Delakroa, на главную">
          <Brand />
        </Link>
      }
      nav={
        <>
          <DesktopRuntimeStatusIndicator />
          <NavLink className="app-nav__link" to="/operator">
            <ShieldCheck size={16} aria-hidden="true" />
            Оператор
          </NavLink>
        </>
      }
    >
      <Outlet />
    </AppFrame>
  );
}
