// @vitest-environment jsdom
import React, { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import HeroSnowfall from "../client/src/components/HeroSnowfall";
import Home from "../client/src/pages/Home";
import { LanguageProvider } from "../client/src/contexts/LanguageContext";

const mocks = vi.hoisted(() => ({ subscribe: vi.fn(), logout: vi.fn() }));
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: () => ({ user: null, loading: false, logout: mocks.logout }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    youtube: { list: { useQuery: () => ({ data: [], isLoading: false }) } },
    events: { upcoming: { useQuery: () => ({ data: [], isLoading: false }) } },
    newsletter: {
      subscribe: {
        useMutation: () => ({ mutate: mocks.subscribe, isPending: false, isError: false }),
      },
    },
  },
}));

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-28T03:00:00.000Z"));
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })));
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    disconnect() {}
    unobserve() {}
  });
  vi.stubGlobal("fetch", vi.fn());
  mocks.subscribe.mockClear();
  mocks.logout.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function particleSnapshot(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>(".hero-snowfall__particle"), element => ({
    style: element.getAttribute("style"),
    icon: element.innerHTML,
  }));
}

function renderHome() {
  return render(React.createElement(LanguageProvider, null, React.createElement(Home)));
}

describe("HeroSnowfall rendered decoration", () => {
  it("renders a bounded deterministic mix with slow negative phases, sizes and river-side bias", () => {
    const first = render(React.createElement(HeroSnowfall, { lang: "ko" }));
    const particles = Array.from(first.container.querySelectorAll<HTMLElement>(".hero-snowfall__particle"));
    expect(particles).toHaveLength(32);
    const sizes = new Set<number>();
    const durations = new Set<number>();
    const delays = new Set<number>();
    for (const particle of particles) {
      const size = Number(particle.querySelector("svg")?.getAttribute("width"));
      expect(size).toBeGreaterThanOrEqual(12);
      expect(size).toBeLessThanOrEqual(30);
      sizes.add(size);
      const duration = parseFloat(particle.style.getPropertyValue("--snow-duration"));
      expect(duration).toBeGreaterThanOrEqual(10);
      expect(duration).toBeLessThanOrEqual(22);
      durations.add(duration);
      const delay = parseFloat(particle.style.getPropertyValue("--snow-delay"));
      expect(delay).toBeLessThan(0);
      expect(delay).toBeGreaterThan(-duration);
      delays.add(delay);
      if (parseFloat(particle.style.left) < 50) {
        expect(Number(particle.style.getPropertyValue("--snow-opacity"))).toBeLessThanOrEqual(0.18);
      }
    }
    expect(sizes.size).toBeGreaterThan(8);
    expect(sizes.has(30)).toBe(true);
    expect(durations.size).toBeGreaterThan(8);
    expect(delays.size).toBeGreaterThan(20);
    expect(particles.filter(particle => parseFloat(particle.style.left) > 50).length).toBeGreaterThan(22);
    expect(new Set(particles.map(particle => particle.style.color)).size).toBe(2);
    const original = particleSnapshot(first.container);
    first.unmount();
    const second = render(React.createElement(HeroSnowfall, { lang: "en" }));
    expect(particleSnapshot(second.container)).toEqual(original);
  });

  it("keeps crisp Lucide SVGs nonfocusable in a hidden decorative layer, with the button outside it", () => {
    const { container } = render(React.createElement(HeroSnowfall, { lang: "ko" }));
    const layer = container.querySelector(".hero-snowfall")!;
    expect(layer.getAttribute("aria-hidden")).toBe("true");
    expect(layer.querySelectorAll("svg.lucide-snowflake")).toHaveLength(32);
    for (const icon of layer.querySelectorAll("svg")) {
      expect(icon.getAttribute("aria-hidden")).toBe("true");
      expect(icon.getAttribute("focusable")).toBe("false");
      expect(icon.querySelectorAll("path, line").length).toBeGreaterThan(2);
    }
    expect(layer.querySelector("button, a, input, [tabindex]")).toBeNull();
    const button = screen.getByRole("button", { name: "눈 효과 끄기" });
    expect(button.closest('[aria-hidden="true"]')).toBeNull();
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-pressed")).toBe("true");
  });

  it.each([
    ["ko", "눈 효과 끄기", "눈 효과 켜기"],
    ["en", "Turn snow off", "Turn snow on"],
  ] as const)("stops and explicitly resumes snow with the %s control", (lang, stopLabel, startLabel) => {
    const { container } = render(React.createElement(HeroSnowfall, { lang }));
    const original = particleSnapshot(container);
    fireEvent.click(screen.getByRole("button", { name: stopLabel }));
    expect(container.querySelector(".hero-snowfall")).toBeNull();
    expect(screen.getByRole("button", { name: startLabel }).getAttribute("aria-pressed")).toBe("false");
    act(() => vi.advanceTimersByTime(30_000));
    expect(container.querySelector(".hero-snowfall")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: startLabel }));
    expect(screen.getByRole("button", { name: stopLabel }).getAttribute("aria-pressed")).toBe("true");
    expect(particleSnapshot(container)).toEqual(original);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("retains the same particles and nodes on rerender, and keeps a stopped scene stopped across language changes", () => {
    const view = render(React.createElement(HeroSnowfall, { lang: "ko" }));
    const original = particleSnapshot(view.container);
    const nodes = Array.from(view.container.querySelectorAll(".hero-snowfall__particle"));
    for (let index = 0; index < 6; index++) {
      view.rerender(React.createElement(HeroSnowfall, { lang: index % 2 ? "ko" : "en" }));
      expect(particleSnapshot(view.container)).toEqual(original);
      expect(Array.from(view.container.querySelectorAll(".hero-snowfall__particle"))).toEqual(nodes);
    }
    fireEvent.click(screen.getByRole("button", { name: "눈 효과 끄기" }));
    view.rerender(React.createElement(HeroSnowfall, { lang: "en" }));
    expect(screen.getByRole("button", { name: "Turn snow on" }).getAttribute("aria-pressed")).toBe("false");
    expect(view.container.querySelector(".hero-snowfall")).toBeNull();
  });

  it("adds no duplicate decoration under React StrictMode", () => {
    const view = render(React.createElement(StrictMode, null, React.createElement(HeroSnowfall, { lang: "en" })));
    expect(view.container.querySelectorAll(".hero-snowfall")).toHaveLength(1);
    expect(view.container.querySelectorAll(".hero-snowfall__particle")).toHaveLength(32);
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });
});

describe("Home snowfall integration with the existing Christmas trim", () => {
  it("mounts snow only inside the clipped Hero, preserving trim, river, brand, copy and both CTAs", () => {
    const { container } = renderHome();
    act(() => vi.advanceTimersByTime(1_000));
    const hero = container.querySelector("section")!;
    expect(hero.style.clipPath).toBe("polygon(0 0, 100% 0, 100% 92%, 0 100%)");
    expect(hero.classList.contains("overflow-hidden")).toBe(true);
    expect(hero.querySelectorAll(".hero-snowfall")).toHaveLength(1);
    expect(container.querySelectorAll(".hero-snowfall")).toHaveLength(1);
    const trim = hero.querySelector<HTMLImageElement>('img[src^="data:image/svg+xml"]')!;
    expect(trim).toBeTruthy();
    expect(trim.getAttribute("aria-hidden")).toBe("true");
    expect(trim.style.pointerEvents).toBe("none");
    const video = hero.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("/manus-storage/hero_river_web_95c0082f.mp4");
    expect(video.getAttribute("poster")).toBe("/manus-storage/hero_river_poster_53c7cd5e.jpg");
    expect(video.autoplay && video.loop && video.muted && video.playsInline).toBe(true);
    expect(hero.querySelector('img[src="/manus-storage/graceway-logo-icon_344928c5.png"]')).toBeTruthy();
    expect(within(hero).getByRole("heading", { level: 1 }).textContent).toBe("그레이스웨이침례교회");
    expect(within(hero).getByRole("link", { name: "방문 안내" }).getAttribute("href")).toBe("/connect");
    expect(within(hero).getByRole("link", { name: "설교 보기" }).getAttribute("href")).toBe("/sermons");
    expect(hero.querySelector('.relative.z-10')).toBeTruthy();

    fireEvent.click(within(hero).getByRole("button", { name: "눈 효과 끄기" }));
    expect(hero.querySelector(".hero-snowfall")).toBeNull();
    expect(hero.contains(trim)).toBe(true);
    expect(hero.contains(video)).toBe(true);
    fireEvent.click(within(hero).getByRole("button", { name: "눈 효과 켜기" }));
    expect(hero.querySelectorAll(".hero-snowfall__particle")).toHaveLength(32);
    expect(mocks.subscribe).not.toHaveBeenCalled();
    expect(mocks.logout).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses the existing language context and navigation to switch the control and Hero CTAs to English", () => {
    const { container } = renderHome();
    const hero = container.querySelector("section")!;
    const languageButton = screen.getAllByRole("button", { name: "Toggle language" })[0];
    fireEvent.click(within(hero).getByRole("button", { name: "눈 효과 끄기" }));
    fireEvent.click(languageButton);
    expect(within(hero).getByRole("button", { name: "Turn snow on" }).getAttribute("aria-pressed")).toBe("false");
    expect(within(hero).getByRole("link", { name: "Plan a Visit" }).getAttribute("href")).toBe("/connect");
    expect(within(hero).getByRole("link", { name: "Watch Sermons" }).getAttribute("href")).toBe("/sermons");
    fireEvent.click(within(hero).getByRole("button", { name: "Turn snow on" }));
    expect(hero.querySelectorAll(".hero-snowfall__particle")).toHaveLength(32);
    expect(within(hero).getByRole("heading", { level: 1 }).textContent).toBe("GracewayBaptist Church");
  });

  it("preserves the January 4 Pacific trim cutoff without expiring the winter snow", () => {
    vi.setSystemTime(new Date("2027-01-05T07:59:59.000Z"));
    const { container } = renderHome();
    const hero = container.querySelector("section")!;
    expect(hero.querySelector('img[src^="data:image/svg+xml"]')).toBeTruthy();
    act(() => vi.advanceTimersByTime(1_000));
    expect(hero.querySelector('img[src^="data:image/svg+xml"]')).toBeNull();
    expect(hero.querySelectorAll(".hero-snowfall__particle")).toHaveLength(32);
    expect(within(hero).getByRole("button", { name: "눈 효과 끄기" })).toBeTruthy();
  });

  it("cleans up the existing trim and snow on route unmount, leaving no persistent preference", () => {
    const view = renderHome();
    const hero = view.container.querySelector("section")!;
    const trim = hero.querySelector('img[src^="data:image/svg+xml"]')!;
    fireEvent.click(within(hero).getByRole("button", { name: "눈 효과 끄기" }));
    view.unmount();
    expect(trim.parentElement).toBeNull();
    expect(view.container.children).toHaveLength(0);
    const remounted = renderHome();
    expect(remounted.container.querySelectorAll(".hero-snowfall__particle")).toHaveLength(32);
    expect(screen.getByRole("button", { name: "눈 효과 끄기" }).getAttribute("aria-pressed")).toBe("true");
  });
});
