/**
 * Offline Demo Scene: the console ships `samples/demo_scene` under `./demo/` so the viewer can
 * be previewed when no Worker is reachable. Edits in demo mode stay in memory only.
 * 离线演示空间：Worker 不可用时也能预览 3D 查看器（修改仅保存在内存中）。
 */
import type { SpaceDetail, SpaceSummary } from "../api/types";

export const DEMO_ID_PREFIX = "demo";

function demoUrl(file: string): string {
  return new URL(`./demo/${file}`, window.location.href).href;
}

export async function loadDemoSpace(): Promise<SpaceDetail> {
  const res = await fetch(demoUrl("manifest.json"));
  if (!res.ok) throw new Error(`Demo manifest unavailable (HTTP ${res.status})`);
  const m = (await res.json()) as Omit<SpaceDetail, "urls" | "has_raw_video">;
  return {
    ...m,
    has_raw_video: false,
    urls: {
      splat: demoUrl(m.assets.splat),
      ambient_audio: m.assets.ambient_audio ? demoUrl(m.assets.ambient_audio) : null,
      cover: m.assets.cover ? demoUrl(m.assets.cover) : null,
      raw_video: null,
    },
  };
}

export function summaryFromDetail(d: SpaceDetail): SpaceSummary {
  return {
    id: d.id,
    title: d.title,
    captured_at: d.captured_at,
    location: d.location,
    cover_url: d.urls.cover,
    splat_url: d.urls.splat,
    ambient_audio_url: d.urls.ambient_audio,
    pin_count: d.pins.length,
    has_raw_video: d.has_raw_video,
    reconstruction: d.reconstruction,
  };
}
