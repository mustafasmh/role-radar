import { useEffect, useRef, useState } from "react";

const STORAGE_KEY = "role-radar:cursor-effects:v1";

export const DEFAULT_CURSOR_PREFERENCES = {
  effect: "phosphor",
  enabled: true,
  glowIntensity: 100,
  trailLength: 55,
};

export const CURSOR_EFFECTS = [
  { id: "phosphor", name: "Phosphor Trail", description: "Soft green illumination with a slow afterglow." },
  { id: "radar", name: "Radar Sweep", description: "Expanding phosphor rings mark your position." },
  { id: "amber", name: "Amber Terminal", description: "A warm CRT glow with a pixel-fading tail." },
  { id: "oscilloscope", name: "Oscilloscope", description: "A cyan signal trace with a live waveform." },
  { id: "interference", name: "Signal Interference", description: "Brief, controlled bursts of signal noise." },
  { id: "vector", name: "Vector Trace", description: "Fine geometry follows your cursor path." },
];

function normalizePreferences(value) {
  const source = value && typeof value === "object" ? value : {};
  const validEffect = CURSOR_EFFECTS.some(({ id }) => id === source.effect);
  const validNumber = (number, fallback) => (
    Number.isFinite(number) ? Math.min(100, Math.max(0, number)) : fallback
  );
  return {
    effect: validEffect ? source.effect : DEFAULT_CURSOR_PREFERENCES.effect,
    enabled: typeof source.enabled === "boolean" ? source.enabled : DEFAULT_CURSOR_PREFERENCES.enabled,
    glowIntensity: validNumber(source.glowIntensity, DEFAULT_CURSOR_PREFERENCES.glowIntensity),
    trailLength: validNumber(source.trailLength, DEFAULT_CURSOR_PREFERENCES.trailLength),
  };
}

export function useCursorEffects() {
  const [preferences, setPreferences] = useState(DEFAULT_CURSOR_PREFERENCES);
  const [storageError, setStorageError] = useState("");
  const preferencesRef = useRef(preferences);
  preferencesRef.current = preferences;

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY);
      if (saved) setPreferences(normalizePreferences(JSON.parse(saved)));
    } catch (reason) {
      setStorageError(`Unable to load SIGNAL FX preferences: ${reason.message}`);
    }
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    const intensity = preferences.enabled ? preferences.glowIntensity / 100 : 0;
    const trail = preferences.trailLength / 100;
    root.dataset.cursorEffect = preferences.enabled ? preferences.effect : "off";
    root.style.setProperty("--cursor-effect-opacity", String(intensity));
    root.style.setProperty("--cursor-core-alpha", String(0.22 * intensity));
    root.style.setProperty("--cursor-trail-alpha", String(0.11 * intensity));
    root.style.setProperty("--cursor-panel-alpha", String(0.09 * intensity));
    root.style.setProperty("--cursor-radar-alpha", String(0.17 * intensity));
    root.style.setProperty("--cursor-card-strength", `${16 * intensity}%`);
    root.style.setProperty("--cursor-border-strength", `${62 * intensity}%`);
    root.style.setProperty("--cursor-metric-strength", `${10 * intensity}%`);
    root.style.setProperty("--cursor-trail-duration", `${450 + trail * 1500}ms`);
    root.style.setProperty("--cursor-radar-duration", `${900 + trail * 1600}ms`);
    root.style.setProperty("--cursor-radar-delay", `${450 + trail * 800}ms`);
    root.style.setProperty("--cursor-glitch-duration", `${800 + trail * 1200}ms`);
    root.style.setProperty("--cursor-wave-duration", `${350 + trail * 1000}ms`);
  }, [preferences]);

  useEffect(() => {
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const rootStyle = document.documentElement.style;
    const surfaceSelector = ".application-card, .metric-card, .console-panel, .auth-card, .radar-plot";
    let frame = 0;
    let activeSurface = null;
    let pointerX = window.innerWidth * 0.5;
    let pointerY = window.innerHeight * 0.3;
    let trailX = pointerX;
    let trailY = pointerY;
    let targetX = pointerX;
    let targetY = pointerY;

    const animatePointer = () => {
      frame = 0;
      pointerX += (targetX - pointerX) * 0.2;
      pointerY += (targetY - pointerY) * 0.2;
      const trailResponse = 0.18 - preferencesRef.current.trailLength / 100 * 0.15;
      trailX += (pointerX - trailX) * trailResponse;
      trailY += (pointerY - trailY) * trailResponse;
      rootStyle.setProperty("--pointer-x", `${pointerX}px`);
      rootStyle.setProperty("--pointer-y", `${pointerY}px`);
      rootStyle.setProperty("--pointer-trail-x", `${trailX}px`);
      rootStyle.setProperty("--pointer-trail-y", `${trailY}px`);
      const vectorX = pointerX - trailX;
      const vectorY = pointerY - trailY;
      rootStyle.setProperty("--cursor-vector-length", `${Math.hypot(vectorX, vectorY)}px`);
      rootStyle.setProperty("--cursor-vector-angle", `${Math.atan2(vectorY, vectorX)}rad`);

      if (activeSurface?.isConnected) {
        const bounds = activeSurface.getBoundingClientRect();
        activeSurface.style.setProperty("--spotlight-x", `${pointerX - bounds.left}px`);
        activeSurface.style.setProperty("--spotlight-y", `${pointerY - bounds.top}px`);
      }

      if (
        Math.abs(targetX - pointerX) > 0.25
        || Math.abs(targetY - pointerY) > 0.25
        || Math.abs(pointerX - trailX) > 0.25
        || Math.abs(pointerY - trailY) > 0.25
      ) {
        frame = window.requestAnimationFrame(animatePointer);
      }
    };

    const trackPointer = (event) => {
      if (event.pointerType === "touch") return;
      targetX = event.clientX;
      targetY = event.clientY;
      activeSurface = event.target instanceof Element ? event.target.closest(surfaceSelector) : null;
      if (!frame) frame = window.requestAnimationFrame(animatePointer);
    };

    const updatePointerTracking = () => {
      if (preferences.enabled && finePointer.matches && !reducedMotion.matches) {
        window.addEventListener("pointermove", trackPointer, { passive: true });
        return;
      }
      window.removeEventListener("pointermove", trackPointer);
      window.cancelAnimationFrame(frame);
      frame = 0;
      activeSurface = null;
      rootStyle.removeProperty("--pointer-x");
      rootStyle.removeProperty("--pointer-y");
      rootStyle.removeProperty("--pointer-trail-x");
      rootStyle.removeProperty("--pointer-trail-y");
      rootStyle.removeProperty("--cursor-vector-length");
      rootStyle.removeProperty("--cursor-vector-angle");
    };

    updatePointerTracking();
    finePointer.addEventListener("change", updatePointerTracking);
    reducedMotion.addEventListener("change", updatePointerTracking);
    return () => {
      window.removeEventListener("pointermove", trackPointer);
      finePointer.removeEventListener("change", updatePointerTracking);
      reducedMotion.removeEventListener("change", updatePointerTracking);
      window.cancelAnimationFrame(frame);
    };
  }, [preferences.enabled]);

  function updatePreferences(changes) {
    const next = normalizePreferences({ ...preferences, ...changes });
    setPreferences(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      setStorageError("");
    } catch (reason) {
      setStorageError(`Unable to save SIGNAL FX preferences: ${reason.message}`);
    }
  }

  function resetPreferences() {
    updatePreferences(DEFAULT_CURSOR_PREFERENCES);
  }

  return { preferences, updatePreferences, resetPreferences, storageError };
}

export function CursorEffectLayer({ effect, preview = false }) {
  if ((!preview && (effect === "off" || effect === "phosphor")) || !CURSOR_EFFECTS.some((item) => item.id === effect)) {
    return null;
  }

  return (
    <div className={`cursor-fx cursor-fx--${effect}${preview ? " cursor-fx--preview" : ""}`} aria-hidden="true">
      <span className="cursor-fx__trace" />
      <span className="cursor-fx__trail" />
      <span className="cursor-fx__origin">
        <i className="cursor-fx__ring cursor-fx__ring--first" />
        <i className="cursor-fx__ring cursor-fx__ring--second" />
        <i className="cursor-fx__core" />
      </span>
      <svg className="cursor-fx__wave" viewBox="0 0 84 26">
        <path d="M1 13h18l5-9 7 18 7-15 5 6h12l5-7 6 14 5-7h12" />
      </svg>
      <span className="cursor-fx__pixels">
        <i />
        <i />
        <i />
      </span>
    </div>
  );
}

export function CursorEffectsSettings({ preferences, onChange, onReset, error }) {
  return (
    <section className="console-panel cursor-settings-panel" aria-labelledby="cursor-settings-title">
      <div className="cursor-settings-heading">
        <div className="panel-heading">
          <div>
            <p className="eyebrow mono">DISPLAY CONFIGURATION / SIGNAL FX</p>
            <h2 id="cursor-settings-title">Cursor systems</h2>
          </div>
          <span className="panel-index mono">LOCAL / 06 PRESETS</span>
        </div>
        <label className="cursor-enable-control">
          <input
            type="checkbox"
            checked={preferences.enabled}
            onChange={(event) => onChange({ enabled: event.target.checked })}
          />
          <span className="cursor-enable-indicator" aria-hidden="true" />
          <span className="cursor-enable-copy">
            <strong>{preferences.enabled ? "SYSTEM ONLINE" : "SYSTEM OFFLINE"}</strong>
            <small>Enable cursor effects</small>
          </span>
        </label>
      </div>

      <div className="cursor-effects-grid" role="group" aria-label="Select a cursor effect">
        {CURSOR_EFFECTS.map((effect) => {
          const selected = preferences.effect === effect.id;
          return (
            <button
              className={`cursor-effect-card${selected ? " is-selected" : ""}`}
              key={effect.id}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange({ effect: effect.id })}
            >
              <CursorEffectLayer effect={effect.id} preview />
              <span className="cursor-effect-card-copy">
                <strong>{effect.name}</strong>
                <small>{effect.description}</small>
              </span>
              <span className="cursor-effect-state mono">{selected ? "SELECTED" : "PREVIEW"}</span>
            </button>
          );
        })}
      </div>

      <div className="cursor-tuning">
        <div className="cursor-tuning-heading">
          <div>
            <p className="eyebrow mono">FINE TUNING</p>
            <h3>Signal response</h3>
          </div>
          <button className="secondary-button cursor-reset-button mono" type="button" onClick={onReset}>
            Reset to default
          </button>
        </div>
        <div className="cursor-sliders">
          <div className="cursor-slider">
            <label htmlFor="cursor-glow-intensity">
              <span>Glow intensity</span>
              <output htmlFor="cursor-glow-intensity">{preferences.glowIntensity}%</output>
            </label>
            <input
              id="cursor-glow-intensity"
              type="range"
              min="0"
              max="100"
              step="1"
              value={preferences.glowIntensity}
              onChange={(event) => onChange({ glowIntensity: Number(event.target.value) })}
            />
            <small>Adjust illumination strength across the display.</small>
          </div>
          <div className="cursor-slider">
            <label htmlFor="cursor-trail-length">
              <span>Trail length</span>
              <output htmlFor="cursor-trail-length">{preferences.trailLength}%</output>
            </label>
            <input
              id="cursor-trail-length"
              type="range"
              min="0"
              max="100"
              step="1"
              value={preferences.trailLength}
              onChange={(event) => onChange({ trailLength: Number(event.target.value) })}
            />
            <small>Set how long each cursor trace remains visible.</small>
          </div>
        </div>
      </div>
      {error && <p className="cursor-storage-error" role="alert">{error}</p>}
    </section>
  );
}
