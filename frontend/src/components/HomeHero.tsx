import { Clapperboard } from "lucide-react";
import type { ReactNode } from "react";
export function HomeHero({ children }: { children: ReactNode }) {
  return (
    <section className="hero" aria-labelledby="home-title">
      <div className="hero__content">
        <p className="eyebrow">Один вечер. Один экран.</p>
        <h1 id="home-title">Смотрите вместе, даже когда вы далеко</h1>
        <p className="hero__lead">
          Запускайте любимое видео и оставайтесь рядом с теми, кто важен.
        </p>

        {children}
      </div>

      <div className="watch-stage" aria-label="Экран совместного просмотра">
        <div className="watch-stage__topline">
          <span className="watch-stage__label">Приватная комната</span>
          <span className="watch-stage__state">Готова к началу</span>
        </div>

        <div className="watch-stage__empty">
          <span className="watch-stage__icon" aria-hidden="true">
            <Clapperboard size={34} />
          </span>
          <strong>Создайте комнату и выберите свой видеофайл</strong>
        </div>

        <div className="watch-stage__timeline" aria-hidden="true">
          <span style={{ width: "0%" }} />
        </div>
      </div>
    </section>
  );
}
