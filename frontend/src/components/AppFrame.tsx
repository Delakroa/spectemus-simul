import type { ReactNode } from "react";
export function Brand() {
  return (
    <>
      <span className="brand__mark" aria-hidden="true">
        S<sup>2</sup>
      </span>
      <span className="brand__identity">
        <span>Spectemus Simul</span>
        <span className="brand__byline">by Delakroa</span>
      </span>
    </>
  );
}
export function AppFrame({
  brand,
  nav,
  children,
}: {
  brand: ReactNode;
  nav: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="app-shell">
      <header className="app-header">
        {brand}

        <nav className="app-nav" aria-label="Основная навигация">
          {nav}
        </nav>
      </header>

      <main className="app-main">{children}</main>

      <footer className="app-footer">
        <span>
          Spectemus Simul <span className="app-footer__byline">by Delakroa</span>
        </span>
        <span>Смотри вместе</span>
      </footer>
    </div>
  );
}
